package com.sboxmarket.config

import groovy.util.logging.Slf4j
import jakarta.servlet.Filter
import jakarta.servlet.FilterChain
import jakarta.servlet.ServletRequest
import jakarta.servlet.ServletResponse
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.stereotype.Component

import java.nio.charset.StandardCharsets

/**
 * Last-resort filter that intercepts catastrophic, infrastructure-level
 * exceptions (Postgres outage, JDBC bind errors, integrity violations) and
 * serves a static branded HTML 500 panel WITHOUT touching the session,
 * the database, or the Spring MVC error pipeline.
 *
 * **Why this exists (the FOURTH NUL-byte session outage in 24h, 2026-05-03):**
 * When `spring_session` rows held a NUL byte at rest, every SELECT through
 * `SessionRepositoryFilter` threw `PSQLException` SQLSTATE 22021. The
 * Servlet container then dispatched to `/error` for an error page — but
 * `/error` ALSO ran through the same SessionRepositoryFilter, which threw
 * the same exception again. Tomcat fell through to its raw stub error
 * page, leaking framework strings to every visitor.
 *
 * **Fix shape:**
 * Register THIS filter at the highest precedence so it runs BEFORE
 * Spring Session's filter, anything Spring MVC, and the error dispatch.
 * Wrap `chain.doFilter` in try/catch. On any Postgres / DataAccess /
 * IntegrityViolation exception (matched by FQN so we don't have to import
 * Spring Data classes that may not be on the classpath), bypass the
 * normal error pipeline entirely and write a self-contained HTML 500
 * page directly to the response. Inline HTML — never a classpath
 * resource read — because resource loading itself can fail in
 * pathological JVM states.
 *
 * **What this is NOT:**
 *   - Not a replacement for `GlobalErrorController` — that handles
 *     normal 4xx/5xx with a richer page. This filter ONLY fires when
 *     the database/session subsystem itself is on fire.
 *   - Not a Spring Session sanitizer — `SessionCookieSanitizerFilter` +
 *     `SessionAttributeNulStripFilter` + V60 CHECK constraints handle
 *     the input/storage side. This filter is the read-side circuit
 *     breaker for when those defences fail.
 *
 * **Order:** Set explicitly via `CatastrophicErrorFilterConfig`
 * (`Ordered.HIGHEST_PRECEDENCE`).  The cookie sanitizer is bumped to
 * `HIGHEST_PRECEDENCE + 1` so this filter wraps EVERYTHING below
 * including the sanitizer's own work — if cookie sanitization itself
 * blows up (it shouldn't, it's pure string ops, but defence-in-depth),
 * the user still sees a branded 500 instead of a Tomcat stub.
 */
@Component
@Slf4j
class CatastrophicErrorFilter implements Filter {

    /** Exception class names treated as "DB/session subsystem on fire".
     *  Matched by FQN walked along the cause chain so a Spring-translated
     *  wrapper or a JDBC-driver-specific subclass still trips the catch.
     *  Add new classes here when a new outage flavour shows up. */
    private static final Set<String> CATASTROPHIC = [
        'org.postgresql.util.PSQLException',
        'org.springframework.dao.DataAccessResourceFailureException',
        'org.springframework.dao.DataIntegrityViolationException',
        'org.springframework.jdbc.CannotGetJdbcConnectionException',
        'org.springframework.jdbc.UncategorizedSQLException',
        'org.springframework.transaction.CannotCreateTransactionException'
    ] as Set

    @Override
    void doFilter(ServletRequest req, ServletResponse res, FilterChain chain) {
        if (!(req instanceof HttpServletRequest) || !(res instanceof HttpServletResponse)) {
            chain.doFilter(req, res)
            return
        }
        HttpServletRequest httpReq = (HttpServletRequest) req
        HttpServletResponse httpRes = (HttpServletResponse) res
        try {
            chain.doFilter(httpReq, httpRes)
        } catch (Throwable t) {
            if (!isCatastrophic(t)) {
                throw t
            }
            // Don't touch session here — that's exactly what's broken.
            // Reset the response so we don't fight a partial body the
            // downstream filter may have already started writing. If
            // committed (already streamed bytes), there's nothing we
            // can do — let the exception propagate to the container.
            if (httpRes.committed) {
                log.error("CATASTROPHIC-ERROR (response already committed, cannot rewrite) path=${httpReq.requestURI}", t)
                throw t
            }
            try { httpRes.resetBuffer() } catch (Throwable ignore) { /* not committed but resetBuffer threw — proceed */ }
            // Pre-read everything we need OFF the request before we touch the
            // response. A pathological request wrapper that throws from
            // `getHeader` / `getRequestURI` would otherwise short-circuit the
            // entire catch block and re-raise into the container — the exact
            // outage this filter exists to prevent. Default to safe values.
            String accept = ''
            String path = '/'
            try { accept = httpReq.getHeader('Accept') ?: '' } catch (Throwable ignore) { /* keep default */ }
            try { path = httpReq.requestURI ?: '/' } catch (Throwable ignore) { /* keep default */ }
            try { httpRes.setStatus(500) } catch (Throwable ignore) { /* keep going — body matters more than status */ }
            log.error("CATASTROPHIC-ERROR exception=${t.class.name} path=${path} — serving static panel (session-bypass)", t)
            // Panel write is the LAST line of defence. If even THIS throws
            // (writer + stream both refused, IOException on a dead socket,
            // a wrapper that bombs on setContentType), there is no further
            // recovery available — log it and swallow so the filter itself
            // does NOT bubble into Tomcat's raw stub page, which is the
            // exact failure mode the filter exists to prevent.
            try {
                if (path.startsWith('/api/') || accept.contains('application/json')) {
                    writeJson(httpRes)
                } else {
                    writeHtml(httpRes)
                }
            } catch (Throwable panelWriteFailed) {
                log.error("CATASTROPHIC-ERROR panel-write itself failed path=${path} — original cause was ${t.class.name}", panelWriteFailed)
                // Deliberately swallow — re-throwing here defeats the
                // last-resort guarantee. The client gets whatever the
                // container falls back to (likely a dropped connection),
                // but the server stays up and other requests continue.
            }
        }
    }

    /** True if the exception (or any cause within the first 16 frames of the
     *  chain) matches a name in {@link #CATASTROPHIC}. Bounded depth prevents
     *  a self-referential cause chain from looping. */
    private static boolean isCatastrophic(Throwable t) {
        Throwable cur = t
        int depth = 0
        while (cur != null && depth < 16) {
            if (CATASTROPHIC.contains(cur.class.name)) return true
            cur = cur.cause
            depth++
        }
        false
    }

    private static void writeHtml(HttpServletResponse res) {
        res.setContentType('text/html')
        res.setCharacterEncoding('UTF-8')
        writeBody(res, STATIC_HTML)
    }

    private static void writeJson(HttpServletResponse res) {
        res.setContentType('application/json')
        res.setCharacterEncoding('UTF-8')
        writeBody(res, STATIC_JSON)
    }

    /**
     * Write the panel body, surviving whichever output sink the failed
     * downstream handler had already selected.
     *
     * The catch in {@link #doFilter} can fire AFTER a downstream component
     * (a JSON {@code @RestController} via Jackson, the static-resource
     * handler, a file download) has already called
     * {@code response.getOutputStream()}. The Servlet contract makes the
     * writer and the output stream mutually exclusive: once one is taken,
     * asking for the other throws {@link IllegalStateException}.
     * {@code resetBuffer()} clears the buffered body but does NOT undo
     * that selection — so a plain {@code response.getWriter()} here would
     * itself throw, defeating the entire last-resort filter and dropping
     * the visitor onto the raw Tomcat stub page.
     *
     * Try the writer first (the normal, uncontended case). If the stream
     * was already claimed, fall back to the byte stream. Exactly one of
     * the two is always available, so the branded panel is delivered
     * either way.
     */
    private static void writeBody(HttpServletResponse res, String body) {
        // Two failure modes to survive:
        //  (1) getWriter() throws IllegalStateException because something
        //      downstream already called getOutputStream() (Servlet contract
        //      makes them mutually exclusive). We then fall through to the
        //      stream branch.
        //  (2) The actual write/flush throws IOException — usually a client
        //      that disconnected mid-render. There's no further recovery
        //      possible (we can't write a "sorry we failed" message to a
        //      socket that's already gone), so we fall through to the
        //      stream branch as a second attempt; if that ALSO fails we
        //      let the caller's outer try/catch swallow it.
        try {
            res.writer.write(body)
            res.writer.flush()
            return
        } catch (IllegalStateException streamAlreadyTaken) {
            // Writer refused — output stream was already selected downstream.
            // Fall through to the stream branch.
        } catch (IOException writerIoFailed) {
            // Writer accepted but the socket-level write blew up. Try the
            // stream as a Hail Mary in case the writer's internal state was
            // poisoned; if it fails too, the caller will log and swallow.
        }
        def out = res.outputStream
        out.write(body.getBytes(StandardCharsets.UTF_8))
        out.flush()
    }

    /** Self-contained HTML — no external CSS, no font fetches, nothing
     *  that could itself fail. Rendered identically whether design.css
     *  is reachable or not. */
    private static final String STATIC_HTML = '''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>500 · skinbox.market</title>
<style>
  html,body{margin:0;background:#0e0f11;color:#f5f6f7;font:400 14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,system-ui,sans-serif}
  .err-shell{display:grid;align-content:center;min-height:100vh;max-width:640px;margin:0 auto;padding:40px 24px;box-sizing:border-box}
  .err-mark{color:#9aa0a9;font-weight:600}
  .err-code{margin:20px 0 4px;font-size:72px;font-weight:700;letter-spacing:-.04em;line-height:1}
  .err-reason{font-size:22px;font-weight:650}
  .err-msg{max-width:56ch;margin:10px 0 24px;color:#c6cad0;font-size:16px}
  .err-actions{display:flex;flex-wrap:wrap;gap:10px}
  .err-btn{display:inline-flex;align-items:center;min-height:40px;padding:0 18px;border:1px solid #383e46;border-radius:9px;box-sizing:border-box;color:#c6cad0;font-weight:600;text-decoration:none}
  .err-btn.primary{background:#2b66f0;border-color:#2b66f0;color:#fff}
</style>
</head>
<body>
  <main class="err-shell">
    <div class="err-card">
      <div class="err-mark">skinbox.market</div>
      <h1 class="err-code">500</h1>
      <div class="err-reason">Service unavailable</div>
      <p class="err-msg">A background system is temporarily down. Refresh in a moment, or try again shortly. The team has been paged.</p>
      <div class="err-actions">
        <a href="/" class="err-btn primary">Back to home</a>
        <a href="/market" class="err-btn">Browse market</a>
      </div>
    </div>
  </main>
</body>
</html>'''

    private static final String STATIC_JSON =
        '{"status":500,"error":"Service Unavailable","message":"A background system is temporarily down. Retry in a moment.","catastrophic":true}'
}

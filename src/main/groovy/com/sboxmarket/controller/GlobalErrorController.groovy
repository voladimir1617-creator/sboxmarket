package com.sboxmarket.controller

import groovy.util.logging.Slf4j
import jakarta.servlet.RequestDispatcher
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.beans.factory.annotation.Value
import org.springframework.boot.web.servlet.error.ErrorController
import org.springframework.http.HttpStatus
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController

import java.time.Instant

/**
 * Replaces Spring's Whitelabel error page. Two response shapes:
 *   - text/html requests get a small branded HTML page that doesn't
 *     leak framework strings (no "Whitelabel", no "/error", no
 *     "this application has no explicit mapping").
 *   - everything else (Accept: application/json, missing accept,
 *     or any /api/** path) gets a clean JSON envelope.
 *
 * Whitelabel must be disabled (server.error.whitelabel.enabled: false)
 * in application.yml so Spring doesn't race us for /error.
 *
 * Inline HTML rather than a ModelAndView so we don't need to drag in
 * a Thymeleaf / Freemarker dependency just for one page.
 */
@RestController
@Slf4j
class GlobalErrorController implements ErrorController {

    /**
     * Mirrors GlobalExceptionHandler's gate: only echo the raw request URI
     * back to the client when explicitly opted in. In prod (flag false) the
     * path is omitted so /error-dispatched 404s and container errors don't
     * leak the scanned path. Same config key as GlobalExceptionHandler.
     */
    @Value('${security.verbose-errors:false}')
    boolean verboseErrors

    @RequestMapping(value = '/error', produces = MediaType.TEXT_HTML_VALUE)
    void handleHtmlError(HttpServletRequest req, HttpServletResponse res) {
        int status = resolveStatus(req)
        String path = (req.getAttribute(RequestDispatcher.ERROR_REQUEST_URI) as String) ?: ''
        // API paths should never render HTML even if a misbehaving client
        // sends Accept: text/html — they'd 200 a bot scanning /api/* with
        // a "page not found" page. Force JSON for API surfaces.
        if (path.startsWith('/api/')) {
            res.setStatus(status)
            res.setContentType(MediaType.APPLICATION_JSON_VALUE)
            // Same gate as handleJsonError: only echo the path when opted in.
            res.writer.write(toJson(status, verboseErrors ? path : null))
            res.writer.flush()
            return
        }
        res.setStatus(status)
        res.setContentType(MediaType.TEXT_HTML_VALUE)
        res.setCharacterEncoding('UTF-8')
        res.writer.write(renderHtml(status))
        res.writer.flush()
    }

    @RequestMapping('/error')
    ResponseEntity<Map> handleJsonError(HttpServletRequest req) {
        int status = resolveStatus(req)
        String path = (req.getAttribute(RequestDispatcher.ERROR_REQUEST_URI) as String) ?: ''
        Map body = [
            status   : status,
            error    : reasonFor(status),
            message  : safeMessage(status),
            timestamp: Instant.now().toString()
        ]
        // Gate the raw request URI behind the same flag GlobalExceptionHandler
        // uses (security.verbose-errors). In prod the path is omitted so
        // /error-dispatched 404s / container errors don't leak the path.
        if (verboseErrors) {
            body.path = path
        }
        return ResponseEntity.status(status).body(body)
    }

    private static int resolveStatus(HttpServletRequest req) {
        Object raw = req.getAttribute(RequestDispatcher.ERROR_STATUS_CODE)
        if (raw instanceof Integer) return (int) raw
        if (raw instanceof Number) return ((Number) raw).intValue()
        return HttpStatus.INTERNAL_SERVER_ERROR.value()
    }

    private static String reasonFor(int status) {
        try {
            HttpStatus s = HttpStatus.resolve(status)
            return s != null ? s.reasonPhrase : 'Error'
        } catch (Exception ignore) {
            return 'Error'
        }
    }

    /**
     * Never echo the raw exception message — that's how Spring's
     * Whitelabel page leaks stack-trace fragments and SQL bits to
     * unauthenticated visitors. Map status codes to user-readable copy.
     */
    private static String safeMessage(int status) {
        switch (status) {
            case 400: return 'The request was malformed.'
            case 401: return 'Sign in to continue.'
            case 403: return 'You do not have permission for that.'
            case 404: return 'The page or resource was not found.'
            case 405: return 'That method is not allowed here.'
            case 409: return 'The request conflicts with the current state.'
            case 410: return 'This resource is no longer available.'
            case 413: return 'The request body is too large.'
            case 415: return 'The request media type is not supported.'
            case 418: return "I'm a teapot."
            case 429: return 'You are sending requests too quickly. Slow down and retry.'
            case 500: return 'Something went wrong on our end. The team has been notified.'
            case 502: return 'Upstream service did not respond.'
            case 503: return 'Service is temporarily unavailable.'
            case 504: return 'Upstream service timed out.'
            default:
                if (status >= 500) return 'Something went wrong on our end.'
                if (status >= 400) return 'The request could not be processed.'
                return 'An unexpected error occurred.'
        }
    }

    private static String renderHtml(int status) {
        String reason = reasonFor(status)
        String message = safeMessage(status)
        return '''<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>''' + status + ' &middot; ' + escapeHtml(reason) + ''' &middot; skinbox.market</title>
<link rel="stylesheet" href="/css/fonts.css">
<link rel="stylesheet" href="/css/design.css">
<link rel="stylesheet" href="/css/info.css">
</head>
<body>
  <main class="err-shell">
    <div class="err-card">
      <div class="err-mark">skinbox.market</div>
      <h1 class="err-code">''' + status + '''</h1>
      <div class="err-reason">''' + escapeHtml(reason) + '''</div>
      <p class="err-msg">''' + escapeHtml(message) + '''</p>
      <div class="err-actions">
        <a href="/" class="btn btn-accent">Back to home</a>
        <a href="/market" class="btn btn-ghost">Browse market</a>
      </div>
    </div>
  </main>
</body>
</html>'''
    }

    private static String toJson(int status, String path) {
        // path is null in prod (verbose-errors off) — omit the field entirely
        // so the JSON envelope never leaks the scanned request URI.
        String pathPart = path != null ? ',"path":"' + escapeJson(path) + '"' : ''
        return '{"status":' + status +
            ',"error":"' + escapeJson(reasonFor(status)) + '"' +
            ',"message":"' + escapeJson(safeMessage(status)) + '"' +
            pathPart +
            ',"timestamp":"' + Instant.now().toString() + '"}'
    }

    private static String escapeJson(String s) {
        if (s == null) return ''
        return s.replace('\\', '\\\\').replace('"', '\\"').replace('\n', ' ').replace('\r', ' ')
    }

    private static String escapeHtml(String s) {
        if (s == null) return ''
        return s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')
    }
}

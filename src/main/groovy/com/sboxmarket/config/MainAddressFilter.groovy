package com.sboxmarket.config

import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.beans.factory.annotation.Value
import org.springframework.core.Ordered
import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.web.filter.OncePerRequestFilter

/**
 * Sends people who open a page on another name of this site to the same page
 * on its main one (APP_PUBLIC_URL). Cookies belong to one name, so a visitor
 * on `www.` or on the host's own `*.onrender.com` address would otherwise be
 * signed out there while signed in on the main one.
 *
 * The other names are only `www.` + the main one, and the address Render gave
 * the service (RENDER_EXTERNAL_URL). Until APP_PUBLIC_URL names a real https
 * site, that address IS the main one and nothing moves.
 *
 * Only opening a page is moved. Everything under /api (health checks,
 * webhooks, live updates, the sign-in return), files, and what a page already
 * open on the old name fetches are answered where they were asked. The bare
 * name is never sent to `www.`: Render itself does the reverse, and the two
 * would bounce a visitor forever.
 *
 * 302 and not 301: a browser keeps a 301, so a mistyped address could not be
 * taken back. The canonical links already tell search engines which is main.
 */
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 205)
class MainAddressFilter extends OncePerRequestFilter {

    private static final List<String> STAY_PREFIXES = ['/api/', '/.well-known/', '/actuator', '/h2-console']

    @Value('${app.public-url:}')
    String publicUrl
    @Value('${RENDER_EXTERNAL_URL:}')
    String hostAddress

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse resp, FilterChain chain) {
        String main = mainFor(PublicBaseUrl.askedHost(req))
        if (main != null && opensPage(req)) {
            resp.status = 302
            resp.setHeader('Cache-Control', 'no-store')
            resp.setHeader('Location', main + req.requestURI + (req.queryString ? '?' + req.queryString : ''))
            return
        }
        chain.doFilter(req, resp)
    }

    /** The main address when `host` is another name of this site, else null. */
    String mainFor(String host) {
        String main = PublicBaseUrl.originOf(publicUrl)
        if (host == null || main == null) return null
        String mainHost = PublicBaseUrl.hostOf(main)
        if (host == mainHost) return null
        host == 'www.' + mainHost || host == PublicBaseUrl.hostOf(hostAddress) ? main : null
    }

    private static boolean opensPage(HttpServletRequest req) {
        if (!(req.method in ['GET', 'HEAD'])) return false
        String mode = req.getHeader('Sec-Fetch-Mode')
        if (mode && mode != 'navigate') return false
        String path = req.requestURI ?: '/'
        if (STAY_PREFIXES.any { path.startsWith(it) } || path == '/api') return false
        String last = path.substring(path.lastIndexOf('/') + 1)
        !last.contains('.') || last.endsWith('.html')
    }
}

package com.sboxmarket.config

import jakarta.servlet.Filter
import jakarta.servlet.FilterChain
import jakarta.servlet.ServletRequest
import jakarta.servlet.ServletResponse
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletRequestWrapper
import jakarta.servlet.http.HttpSession
import org.springframework.boot.web.servlet.FilterRegistrationBean
import org.springframework.context.annotation.Bean
import org.springframework.context.annotation.Configuration
import org.springframework.core.Ordered

/**
 * A signed-out visitor gets no server session.
 *
 * Controllers ask for `HttpSession` to see who is signed in, and asking created
 * one: every signed-out read answered with a fresh, empty SBOX_SESSION cookie.
 * That did two things wrong:
 *   - a slow signed-out read in one tab could land just after a sign-in in
 *     another and replace the signed-in cookie with an empty one, so the
 *     sign-in was lost;
 *   - every visitor and crawler left a year-long session in memory.
 *
 * Without a live session the request carries one that ends with it, the same
 * way API-key requests do. So does one whose session is ended while it is being
 * answered: signing in replaces the session, and a read another tab had on its
 * way would answer with a new empty cookie over the signed-in one. Only the
 * sign-in endpoints, the one place that writes to a session, get a real one.
 */
class AnonymousSessionFilter implements Filter {

    static final Set<String> SIGN_IN_PATHS = [
            '/api/auth/steam/login', '/api/auth/steam/return', '/api/auth/steam/dev-login'
    ].toSet().asImmutable()

    @Override
    void doFilter(ServletRequest req, ServletResponse res, FilterChain chain) {
        if (!(req instanceof HttpServletRequest) || signsIn(req)) {
            chain.doFilter(req, res)
            return
        }
        def own = new ApiKeyAuthFilter.RequestScopedSession(req.servletContext)
        chain.doFilter(req.getSession(false) == null ? new ApiKeyAuthFilter.ApiKeyRequest(req, own)
                : new LiveSessionRequest(req, own), res)
    }

    /** The real session while it lives, then one that ends with the request. */
    private static class LiveSessionRequest extends HttpServletRequestWrapper {
        private final HttpSession own

        LiveSessionRequest(HttpServletRequest req, HttpSession own) {
            super(req)
            this.own = own
        }

        @Override HttpSession getSession() { getSession(true) }

        @Override HttpSession getSession(boolean create) { super.getSession(false) ?: (create ? own : null) }
    }

    private static boolean signsIn(HttpServletRequest req) {
        String uri = req.requestURI ?: ''
        String base = req.contextPath ?: ''
        SIGN_IN_PATHS.contains(ApiKeyAuthFilter.canonical(uri.startsWith(base) ? uri.substring(base.length()) : uri))
    }
}

/** Right after the filter that wraps the real session, ahead of every business filter. */
@Configuration
class AnonymousSessionConfig {

    @Bean
    FilterRegistrationBean<AnonymousSessionFilter> anonymousSessionRegistration() {
        def reg = new FilterRegistrationBean<AnonymousSessionFilter>(new AnonymousSessionFilter())
        reg.setOrder(Ordered.HIGHEST_PRECEDENCE + 101)
        reg.setName('anonymousSessionFilter')
        reg.addUrlPatterns('/*')
        reg
    }
}

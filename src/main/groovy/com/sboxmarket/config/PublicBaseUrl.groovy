package com.sboxmarket.config

import jakarta.servlet.http.HttpServletRequest

import java.util.regex.Pattern

/**
 * The one address search engines and link previews are told about:
 * canonical links, og:url, the sitemap and robots.txt.
 *
 * `APP_PUBLIC_URL` (app.public-url) decides it once it names a real https
 * site. Before, each page named whatever host the visitor had typed, so the
 * same deployment reached as skinbox.market and as *.onrender.com declared
 * two sets of originals and competed with itself in search.
 *
 * Two cases still follow the request:
 *   - the production domain itself, always as https (the tunnel's inner hop
 *     is plain http and stamps `X-Forwarded-Proto: http`);
 *   - a local address, or a server whose public URL is not configured.
 *
 * Host, X-Forwarded-Host and X-Forwarded-Proto are typed by the client:
 * anything that is not a bare `hostname[:port]` (or http/https) is ignored,
 * so markup or another URL can never reach a page or the sitemap.
 */
class PublicBaseUrl {

    /** The address index.html, robots.txt and opensearch.xml are written with. */
    static final String BUILT_IN = 'https://skinbox.market'

    private static final Pattern SAFE_HOST = ~/^[A-Za-z0-9]([A-Za-z0-9\-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9\-]{0,62}[A-Za-z0-9])?)*(:[0-9]{1,5})?$/
    private static final Pattern LOCAL_HOST = ~/(?i)^(localhost|127\.[0-9.]+|0\.0\.0\.0)(:[0-9]+)?$/

    static String resolve(String publicUrl, HttpServletRequest req) {
        String configured = trimSlash(publicUrl ?: '')
        if (req == null) return configured
        String proto = req.getHeader('X-Forwarded-Proto') ?: req.getHeader('X-Forwarded-Scheme') ?: req.scheme
        String host = req.getHeader('X-Forwarded-Host') ?: req.getHeader('Host') ?: req.serverName
        if (!host || !SAFE_HOST.matcher(host).matches()) return configured
        if (host.equalsIgnoreCase('skinbox.market')) return BUILT_IN
        boolean local = LOCAL_HOST.matcher(host).matches()
        if (!local && isRealSite(configured)) return configured
        if (host.equalsIgnoreCase('www.skinbox.market')) return BUILT_IN
        if (proto != 'http' && proto != 'https') return configured
        "${proto}://${host}".toString()
    }

    /** An https address other people can open, not a developer's machine. */
    static boolean isRealSite(String base) {
        base != null && base.startsWith('https://') &&
            !LOCAL_HOST.matcher(base.substring('https://'.length())).matches()
    }

    /** The name the visitor typed, without port, in small letters; null when unusable. */
    static String askedHost(HttpServletRequest req) {
        String host = req?.getHeader('X-Forwarded-Host') ?: req?.serverName
        host && SAFE_HOST.matcher(host).matches() ? host.toLowerCase(Locale.ROOT).replaceFirst(/:\d+$/, '') : null
    }

    /** `https://name` of a real site's address, or null for any other value. */
    static String originOf(String address) {
        if (!isRealSite(address)) return null
        String host = address.substring('https://'.length()).split('[/?#]', 2)[0]
        SAFE_HOST.matcher(host).matches() ? 'https://' + host.toLowerCase(Locale.ROOT) : null
    }

    static String hostOf(String address) {
        originOf(address)?.substring('https://'.length())?.replaceFirst(/:\d+$/, '')
    }

    /** Point a shipped file's built-in address at this site. Local servers
     *  keep the file as written. */
    static String rebase(String text, String base) {
        text == null || base == BUILT_IN || !isRealSite(base) ? text : text.replace(BUILT_IN, base)
    }

    private static String trimSlash(String s) {
        s.endsWith('/') ? s.substring(0, s.length() - 1) : s
    }
}

package com.sboxmarket.config

import org.springframework.core.env.ConfigurableEnvironment
import org.springframework.core.env.StandardEnvironment
import org.springframework.core.env.SystemEnvironmentPropertySource

/**
 * Takes stray spaces, line ends and one pair of quotes off the settings a
 * person pastes on launch day.
 *
 * A trailing space on STRIPE_WEBHOOK_SECRET used to pass every check and then
 * fail every signature: the card was charged and the wallet never credited.
 * An env file saved on Windows adds a carriage return to every line, and
 * hosting panels and `docker --env-file` keep quotes as part of the value.
 *
 * The cleaned values go in FRONT of the real environment, so the checks and
 * every bean read the same thing. Called by {@link ProdConfigValidator}: all
 * of them on `prod`, the site address alone on `demo`.
 */
class ProdSettingCleaner {

    /** Spring reads NAME_LIKE_THIS as name.like-this only from a source whose
     *  name ends in this, exactly as for the real environment. */
    static final String SOURCE_NAME = 'sboxmarketCleaned-' + StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME

    /** Settings that people paste by hand. */
    static final List<String> PASTED_VARS = (ProdConfigValidator.REQUIRED_VARS + [
        'DB_PASSWORD', 'SMTP_HOST', 'SMTP_PORT', 'SMTP_USERNAME', 'SMTP_PASSWORD',
        'EMAIL_FROM', 'APP_EMAIL_FROM', 'EMAIL_FROM_NAME', 'APP_EMAIL_FROM_NAME', 'APP_EMAIL_REPLYTO',
        'RESEND_WEBHOOK_SECRET', 'STEAM_API_KEY', 'SENTRY_DSN', 'STEAM_BOT_BASE_URL', 'BOT_API_TOKEN',
        'STRIPE_CONNECT_RETURN_URL', 'STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_COUNTRY',
    ]).asImmutable()

    private static final String QUOTES = '"\'\u201C\u201D\u2018\u2019'

    /** Spaces, tabs, line ends, no-break spaces and the invisible marks a
     *  copy from a web page can carry. */
    private static boolean blank(char c) {
        c <= (' ' as char) || Character.isWhitespace(c) || Character.isSpaceChar(c) ||
            c == ('\u200B' as char) || c == ('\uFEFF' as char)
    }

    private static String strip(String s) {
        int a = 0, b = s.length()
        while (a < b && blank(s.charAt(a))) a++
        while (b > a && blank(s.charAt(b - 1))) b--
        s.substring(a, b)
    }

    static String clean(String raw) {
        if (raw == null) return null
        String s = strip(raw)
        if (s.length() >= 2 && QUOTES.indexOf(s[0]) >= 0 && QUOTES.indexOf(s[-1]) >= 0) {
            s = strip(s.substring(1, s.length() - 1))
        }
        s
    }

    /** Puts the cleaned values in front; returns the names it changed. */
    static List<String> apply(ConfigurableEnvironment env) {
        Map<String, Object> real = env.systemEnvironment
        Map<String, Object> cleaned = [:]
        PASTED_VARS.each { String name ->
            String raw = real[name] as String
            if (raw != null && clean(raw) != raw) cleaned[name] = clean(raw)
        }
        putInFront(env, cleaned)
        cleaned.keySet().toList()
    }

    /** The demo's one pasted address. With a slash at its end Steam was given
     *  `https://site//api/...` to come back to, and nobody could sign in. */
    static void cleanAddress(ConfigurableEnvironment env) {
        String raw = env.systemEnvironment['APP_PUBLIC_URL'] as String
        String good = clean(raw)?.replaceFirst('/+$', '')
        if (good != raw) putInFront(env, [APP_PUBLIC_URL: good])
    }

    private static void putInFront(ConfigurableEnvironment env, Map<String, Object> cleaned) {
        if (cleaned) {
            def source = new SystemEnvironmentPropertySource(SOURCE_NAME, cleaned)
            String anchor = StandardEnvironment.SYSTEM_ENVIRONMENT_PROPERTY_SOURCE_NAME
            if (env.propertySources.contains(anchor)) env.propertySources.addBefore(anchor, source)
            else env.propertySources.addLast(source)
        }
    }
}

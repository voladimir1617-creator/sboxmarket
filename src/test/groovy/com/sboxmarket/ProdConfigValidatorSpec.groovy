package com.sboxmarket

import com.sboxmarket.config.H2CredentialGuard
import com.sboxmarket.config.ProdConfigValidator
import org.springframework.core.env.Environment
import spock.lang.Specification
import spock.lang.Subject

/**
 * Unit tests for the prod fail-fast config guard.
 *
 * The guard's detection logic lives in findViolations(), a pure function of
 * the Spring {@link Environment}, deliberately separated from the
 * ApplicationReadyEvent handler that calls System.exit(1). That separation is
 * what makes these tests possible: we exercise findViolations() against a
 * mock Environment and assert on the returned violation list — we never let
 * the real System.exit fire (which would kill the test JVM).
 *
 * Scenarios:
 *   1) all required vars present, no placeholders   → no violations
 *   2) one required var missing                     → one violation naming it
 *   3) STRIPE_SECRET_KEY is an sk_test_ key         → violation, refuse to start
 *   4) APP_UNSUBSCRIBE_SECRET is the dev placeholder → violation, refuse to start
 */
class ProdConfigValidatorSpec extends Specification {

    Environment environment = Mock()

    @Subject
    ProdConfigValidator validator = new ProdConfigValidator(environment: environment)

    /** A full set of plausible, production-shaped values for every required
     *  var. Tests mutate one entry to drive a specific failure. */
    private static Map<String, String> validEnv() {
        [
            SPRING_DATASOURCE_URL:      'jdbc:postgresql://db.host:5432/skinbox',
            SPRING_DATASOURCE_USERNAME: 'skinbox',
            SPRING_DATASOURCE_PASSWORD: 's3cr3t',
            CORS_ALLOWED_ORIGINS:       'https://skinbox.market',
            ADMIN_BOOTSTRAP_STEAM_IDS:  '76561197960287930',
            // Structurally live-shaped but transparently synthetic (all-zero
            // bodies). These are NOT credentials and cannot authenticate to
            // anything; they exist only to satisfy the shape checks below so
            // that a test driving one specific failure isn't also tripping the
            // others. Length matters: the guard rejects a truncated key.
            STRIPE_SECRET_KEY:          'sk_live_' + ('0' * 24),
            STRIPE_PUBLISHABLE_KEY:     'pk_live_' + ('0' * 24),
            STRIPE_WEBHOOK_SECRET:      'whsec_' + ('0' * 32),
            STRIPE_SUCCESS_URL:         'https://skinbox.market/?deposit=success',
            STRIPE_CANCEL_URL:          'https://skinbox.market/?deposit=cancel',
            STEAM_REALM:                'https://skinbox.market',
            STEAM_RETURN_URL:           'https://skinbox.market/api/auth/steam/return',
            APP_UNSUBSCRIBE_SECRET:     'a-real-random-prod-secret-9912ff',
            APP_PUBLIC_URL:             'https://skinbox.market',
            SMTP_HOST:                  'smtp.example.net',
        ]
    }

    /** Wire the mock Environment to answer getProperty(name) from a map. */
    private void stubEnv(Map<String, String> values) {
        environment.getProperty(_ as String) >> { String name -> values[name] }
    }

    def "a sender on an unverifiable domain (#from) is warned about, never refused"() {
        given:
        Map<String, String> env = validEnv()
        if (from != null) env['app.email.from'] = from
        stubEnv(env)

        expect:
        validator.findViolations().isEmpty()
        validator.findWarnings().size() == 1
        validator.findWarnings()[0].startsWith('EMAIL_FROM is ')

        where:
        from << [null, 'no-reply@skinbox.local', 'bot@localhost', 'noreply']
    }

    def "a real sender gives no warning; a Reply-To on another domain is warned about"() {
        given:
        Map<String, String> env = validEnv()
        env['app.email.from'] = 'no-reply@skinbox.market'
        if (replyTo) env['app.email.reply-to'] = replyTo
        stubEnv(env)

        expect:
        validator.findWarnings().size() == warnings

        where:
        replyTo                   | warnings
        null                      | 0
        'support@skinbox.market'  | 0
        'help@gmail.com'          | 1
    }

    def "a mail server without the bounce webhook secret is warned about, never refused"() {
        given:
        Map<String, String> env = validEnv()
        env['app.email.from'] = 'no-reply@skinbox.market'
        env['spring.mail.host'] = 'smtp.resend.com'
        if (secret) env['app.email.webhook-secret'] = secret
        stubEnv(env)

        expect:
        validator.findViolations().isEmpty()
        validator.findWarnings().size() == warnings
        warnings == 0 || validator.findWarnings()[0].startsWith('RESEND_WEBHOOK_SECRET is not set')

        where:
        secret         | warnings
        null           | 1
        'whsec_abc123' | 0
    }

    def "all required vars present and no dev placeholders → no violations"() {
        given:
        stubEnv(validEnv())

        expect:
        validator.findViolations().isEmpty()
    }

    def "a stripe.secret-key override that is not live (#override) is refused even with a live STRIPE_SECRET_KEY"() {
        given: 'the variable is clean, but an argument or SPRING_APPLICATION_JSON replaces the property the app reads'
        Map<String, String> env = validEnv()
        env['stripe.secret-key'] = override
        stubEnv(env)

        expect:
        validator.findViolations().any { it.startsWith('stripe.secret-key resolves to a value that is not a LIVE Stripe key') }

        where:
        override << ['sk_test_replace_me', 'sk_' + 'test_unit_fake_not_a_key', 'changeme']
    }

    def "a stripe.secret-key that resolves to the same live key passes"() {
        given:
        Map<String, String> env = validEnv()
        env['stripe.secret-key'] = env.STRIPE_SECRET_KEY
        stubEnv(env)

        expect:
        validator.findViolations().isEmpty()
    }

    def "a missing required var (#missing) → a single violation naming it"() {
        given: 'one required var blanked out'
        Map<String, String> env = validEnv()
        env.remove(missing)
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then: 'exactly that var is reported as missing'
        violations.size() == 1
        violations[0].contains(missing)
        violations[0].toLowerCase().contains('missing')

        where:
        missing << ['STRIPE_SECRET_KEY', 'SPRING_DATASOURCE_URL', 'STEAM_RETURN_URL']
    }

    def "a blank (whitespace-only) required var counts as missing"() {
        given:
        Map<String, String> env = validEnv()
        env.CORS_ALLOWED_ORIGINS = '   '
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then:
        violations.size() == 1
        violations[0].contains('CORS_ALLOWED_ORIGINS')
    }

    def "multiple missing vars are all aggregated, not just the first"() {
        given:
        Map<String, String> env = validEnv()
        env.remove('STRIPE_SECRET_KEY')
        env.remove('STRIPE_WEBHOOK_SECRET')
        env.remove('STEAM_REALM')
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then:
        violations.size() == 3
        violations.any { it.contains('STRIPE_SECRET_KEY') }
        violations.any { it.contains('STRIPE_WEBHOOK_SECRET') }
        violations.any { it.contains('STEAM_REALM') }
    }

    def "STRIPE_SECRET_KEY that is a test key (sk_test_) → refuse to start"() {
        given: 'a present-but-test Stripe key; everything else valid'
        Map<String, String> env = validEnv()
        env.STRIPE_SECRET_KEY = 'sk_test_51HxYzFAKEtestkey'
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then: 'flagged as a test key, refusing to start — and NOT as missing'
        violations.size() == 1
        violations[0].contains('STRIPE_SECRET_KEY')
        violations[0].contains('sk_test_')
        violations[0].toLowerCase().contains('refusing to start')
    }

    def "APP_UNSUBSCRIBE_SECRET equal to the committed dev placeholder → refuse to start"() {
        given:
        Map<String, String> env = validEnv()
        env.APP_UNSUBSCRIBE_SECRET = ProdConfigValidator.DEV_UNSUBSCRIBE_PLACEHOLDER
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then:
        violations.size() == 1
        violations[0].contains('APP_UNSUBSCRIBE_SECRET')
        violations[0].toLowerCase().contains('refusing to start')
    }

    def "APP_PUBLIC_URL pointing at localhost → refuse to start"() {
        given: 'a present-but-localhost public URL (copy-pasted from local-prod); everything else valid'
        Map<String, String> env = validEnv()
        env.APP_PUBLIC_URL = badUrl
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then: 'flagged as a localhost URL, refusing to start — and NOT as missing'
        violations.size() == 1
        violations[0].contains('APP_PUBLIC_URL')
        violations[0].toLowerCase().contains('refusing to start')

        where:
        badUrl << ['http://localhost:8080', 'http://127.0.0.1:8082', 'https://localhost']
    }

    def "STRIPE_WEBHOOK_SECRET equal to the committed placeholder → refuse to start"() {
        given: 'the webhook secret left at the published placeholder; everything else valid'
        Map<String, String> env = validEnv()
        env.STRIPE_WEBHOOK_SECRET = ProdConfigValidator.STRIPE_WEBHOOK_PLACEHOLDER
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then: 'flagged as the forgeable-webhook placeholder, refusing to start — not as missing'
        violations.size() == 1
        violations[0].contains('STRIPE_WEBHOOK_SECRET')
        violations[0].toLowerCase().contains('refusing to start')
    }

    def "the dev placeholder constant matches the value committed in EmailService"() {
        expect: 'guard against the constant drifting from EmailService.groovy:64'
        ProdConfigValidator.DEV_UNSUBSCRIBE_PLACEHOLDER == 'dev-only-do-not-use-in-production-7f3a9c'
    }

    /* ── The isLive() trap ────────────────────────────────────────────
     * StripeService.isLive() is only:
     *
     *     secretKey && !secretKey.contains("replace_me")
     *
     * so ANY non-blank value that doesn't contain that literal flips the
     * service into live mode. Before these guards, the sk_test_ check was
     * the ONLY structural check on the key — which left a whole family of
     * plausible-but-wrong values that boot "live" and fail at the FIRST
     * REAL CHARGE, i.e. in front of a paying customer:
     *
     *   - the publishable key pasted into the secret slot (easy to do:
     *     the dashboard shows both together, and only one is secret)
     *   - the webhook signing secret pasted into the secret slot
     *   - a truncated copy-paste (`sk_live_` + a few chars)
     *   - a human placeholder: "changeme", "TODO", "dummy"
     *
     * Failing at boot instead is the whole point of this class. */
    def "STRIPE_SECRET_KEY that is live-reading but structurally wrong (#badKey) → refuse to start"() {
        given: 'a non-blank secret key that isLive() would happily accept'
        Map<String, String> env = validEnv()
        env.STRIPE_SECRET_KEY = badKey
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then: 'rejected at boot, naming the var — never left to fail at the first charge'
        violations.size() == 1
        violations[0].contains('STRIPE_SECRET_KEY')
        violations[0].toLowerCase().contains('refusing to start')

        where:
        badKey << [
            'pk_live_' + ('0' * 24),   // publishable key in the secret slot
            'whsec_' + ('0' * 32),     // webhook secret in the secret slot
            'sk_live_abc',             // truncated copy-paste
            'sk_live_',                // prefix only
            'changeme',
            'TODO',
            'dummy',
            'your-secret-key-here',
        ]
    }

    /* The compose file's own default. ProdConfigValidator rejected
     * `whsec_replace_me` but NOT `whsec_dummy`, so the documented
     * `docker compose up` path booted a "live" app whose every webhook
     * failed signature verification — the card is charged and the wallet is
     * NEVER credited, because completeDeposit only ever runs off a verified
     * event. Silent, and on the money path. */
    def "STRIPE_WEBHOOK_SECRET that is a dummy or truncated value (#badSecret) → refuse to start"() {
        given:
        Map<String, String> env = validEnv()
        env.STRIPE_WEBHOOK_SECRET = badSecret
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then:
        violations.size() == 1
        violations[0].contains('STRIPE_WEBHOOK_SECRET')
        violations[0].toLowerCase().contains('refusing to start')

        where:
        badSecret << [
            'whsec_dummy',             // the docker-compose.yml default
            'whsec_',
            'sk_live_' + ('0' * 24),   // secret key in the webhook slot
            'changeme',
        ]
    }

    def "STRIPE_PUBLISHABLE_KEY that is a test or junk key (#badKey) → refuse to start"() {
        given:
        Map<String, String> env = validEnv()
        env.STRIPE_PUBLISHABLE_KEY = badKey
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then:
        violations.size() == 1
        violations[0].contains('STRIPE_PUBLISHABLE_KEY')
        violations[0].toLowerCase().contains('refusing to start')

        where:
        badKey << [
            'pk_test_dummy',           // the docker-compose.yml default
            'pk_live_abc',             // truncated
            'sk_live_' + ('0' * 24),   // SECRET key in the publishable slot
            'changeme',
        ]
    }

    /* A restricted key (rk_live_) is a legitimate production choice — it is
     * how you give a deployment only the scopes it needs. The guard must not
     * force the operator onto a full-access key. */
    def "a live restricted key (rk_live_) is accepted"() {
        given:
        Map<String, String> env = validEnv()
        env.STRIPE_SECRET_KEY = 'rk_live_' + ('0' * 24)
        stubEnv(env)

        expect:
        validator.findViolations().isEmpty()
    }

    /* Pins the exact docker-compose.yml defaults. If someone re-adds a
     * plausible default for the secret key, or relaxes these, this fails. */
    def "the docker-compose defaults cannot boot a prod instance"() {
        given: 'the compose defaults for the two Stripe vars that HAVE defaults'
        Map<String, String> env = validEnv()
        env.STRIPE_PUBLISHABLE_KEY = 'pk_test_dummy'
        env.STRIPE_WEBHOOK_SECRET = 'whsec_dummy'
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then: 'both are refused — neither silently reaches a real customer'
        violations.size() == 2
        violations.any { it.contains('STRIPE_PUBLISHABLE_KEY') }
        violations.any { it.contains('STRIPE_WEBHOOK_SECRET') }
    }


    // ── go-live audit 2026-10-29: mail, placeholders, other public URLs, bot token ──

    def "no SMTP_HOST → refuse to start (no seller could verify an email, so none could withdraw)"() {
        given:
        Map<String, String> env = validEnv()
        env.remove('SMTP_HOST')
        stubEnv(env)

        expect:
        validator.findViolations() == ['SMTP_HOST is missing — refusing to start (without a mail server no seller can verify ' +
            'their email, and withdrawals need a verified email)']
    }

    def "the resolved spring.mail.host also satisfies the mail check"() {
        given:
        Map<String, String> env = validEnv()
        env.remove('SMTP_HOST')
        env['spring.mail.host'] = 'smtp.example.net'
        stubEnv(env)

        expect:
        validator.findViolations().isEmpty()
    }

    @spock.lang.Unroll
    def "#name left at the template's CHANGE_ME → refuse to start, value not echoed"() {
        given:
        Map<String, String> env = validEnv()
        env[name] = value
        stubEnv(env)

        when:
        def violations = validator.findViolations()

        then:
        violations.any { it.startsWith("${name} still holds the template's CHANGE_ME placeholder") }
        violations.every { !it.contains(value) }

        where:
        name                         | value
        'APP_UNSUBSCRIBE_SECRET'     | 'CHANGE_ME_openssl_rand_base64_48'
        'SPRING_DATASOURCE_PASSWORD' | 'CHANGE_ME_db_pw'
        'DB_PASSWORD'                | 'change_me_please'
        'ADMIN_BOOTSTRAP_STEAM_IDS'  | 'CHANGE_ME_ids'
        'SMTP_PASSWORD'              | 're_CHANGE_ME'
    }

    @spock.lang.Unroll
    def "ADMIN_BOOTSTRAP_STEAM_IDS '#ids' is #verdict"() {
        given:
        Map<String, String> env = validEnv()
        env.ADMIN_BOOTSTRAP_STEAM_IDS = ids
        stubEnv(env)

        expect:
        validator.findViolations().any { it.startsWith('ADMIN_BOOTSTRAP_STEAM_IDS must be') } == refused

        where:
        ids                                       || refused
        '76561197960287930'                       || false
        '76561197960287930, 76561198000000001'    || false
        'vladimir'                                || true
        '7656119796028793'                        || true
        '76561197960287930,https://steam/x'       || true
        verdict = refused ? 'refused' : 'accepted'
    }

    @spock.lang.Unroll
    def "#name pointing at localhost → refuse to start"() {
        given:
        Map<String, String> env = validEnv()
        env[name] = value
        stubEnv(env)

        expect:
        validator.findViolations().any { it.startsWith("${name} points at localhost") }

        where:
        name                   | value
        'STEAM_REALM'          | 'http://localhost:8080/'
        'STEAM_RETURN_URL'     | 'http://127.0.0.1:8080/api/auth/steam/return'
        'STRIPE_SUCCESS_URL'   | 'http://localhost:8080/?deposit=success'
        'STRIPE_CANCEL_URL'    | 'http://localhost:8080/?deposit=cancel'
        'CORS_ALLOWED_ORIGINS' | 'https://skinbox.market,http://localhost:5173'
    }

    def "a bot address with no BOT_API_TOKEN → refuse to start; with a token, or with no bot, it boots"() {
        given:
        Map<String, String> env = validEnv()
        if (url) env.STEAM_BOT_BASE_URL = url
        if (token) env.BOT_API_TOKEN = token
        stubEnv(env)

        expect:
        validator.findViolations().any { it.startsWith('STEAM_BOT_BASE_URL is set but BOT_API_TOKEN is missing') } == refused

        where:
        url                     | token                || refused
        'http://127.0.0.1:4000' | null                 || true
        'http://127.0.0.1:4000' | 'a' * 64             || false
        null                    | null                 || false
    }

    // ── hardening switches (security review 2026-10-15, finding 5) ──

    @spock.lang.Unroll
    def "#name=#value in prod → refuse to start"() {
        given:
        Map<String, String> env = validEnv()
        env[name] = value
        stubEnv(env)

        when:
        List<String> violations = validator.findViolations()

        then:
        violations.size() == 1
        violations[0].contains(reported)

        where:
        name                                  | value                     || reported
        'SWAGGER_ENABLED'                     | 'true'                    || 'SWAGGER_ENABLED'
        'SWAGGER_ENABLED'                     | 'yes'                     || 'SWAGGER_ENABLED'
        'springdoc.swagger-ui.enabled'        | 'true'                    || 'SWAGGER_ENABLED'
        'COOKIE_SECURE'                       | 'false'                   || 'COOKIE_SECURE'
        'server.servlet.session.cookie.secure'| 'off'                     || 'COOKIE_SECURE'
        'CORS_ALLOWED_ORIGINS'                | '*'                       || 'CORS_ALLOWED_ORIGINS'
        'CORS_ALLOWED_ORIGINS'                | 'https://a.com, *'        || 'CORS_ALLOWED_ORIGINS'
        'security.cors-allowed-origins'       | 'https://*.skinbox.market'|| 'CORS_ALLOWED_ORIGINS'
        'SECURITY_CSRF'                       | 'false'                   || 'SECURITY_CSRF'
        'security.csrf-enabled'               | 'no'                      || 'SECURITY_CSRF'
    }

    def "the safe hardening values pass"() {
        given:
        Map<String, String> env = validEnv()
        env.SWAGGER_ENABLED = 'false'
        env.COOKIE_SECURE = 'true'
        env.SECURITY_CSRF = 'true'
        env.CORS_ALLOWED_ORIGINS = 'https://skinbox.market,https://www.skinbox.market'
        stubEnv(env)

        expect:
        validator.findViolations().isEmpty()
    }

    // ── runs before start-up, as an EnvironmentPostProcessor ──

    private static org.springframework.core.env.StandardEnvironment realEnv(List<String> profiles, Map<String, String> values) {
        def env = new org.springframework.core.env.StandardEnvironment()
        if (profiles) env.setActiveProfiles(profiles as String[])
        env.propertySources.addFirst(new org.springframework.core.env.MapPropertySource('spec', values as Map<String, Object>))
        env
    }

    def "#name on another address than APP_PUBLIC_URL (#value) → refuse to start"() {
        given: "a sign-in or payment that returns to another host arrives without the session cookie"
        Map<String, String> env = validEnv()
        env[name] = value
        stubEnv(env)

        when:
        def violations = validator.findViolations()

        then:
        violations.size() == 1
        violations[0].contains(name)

        where:
        name                   | value
        'STEAM_REALM'          | 'https://www.skinbox.market/'
        'STEAM_RETURN_URL'     | 'http://skinbox.market/api/auth/steam/return'
        'STRIPE_SUCCESS_URL'   | 'https://old.example/?deposit=success'
        'STRIPE_CANCEL_URL'    | '/?deposit=cancel'
        'CORS_ALLOWED_ORIGINS' | 'https://old.example'
    }

    def "APP_PUBLIC_URL must be a full https address (#value)"() {
        given:
        Map<String, String> env = validEnv()
        env.APP_PUBLIC_URL = value
        stubEnv(env)

        expect:
        validator.findViolations().any { it.startsWith('APP_PUBLIC_URL must be a full https address') } == refused

        where:
        value                     | refused
        'http://skinbox.market'   | true
        'skinbox.market'          | true
        'https://skinbox.market/' | false
        'https://SkinBox.market'  | false
    }

    def "with no database setting at all the whole list is still printed, not one unresolved placeholder"() {
        when: "Spring sorts the start-up checks"
        def checks = [new H2CredentialGuard(), new ProdConfigValidator()]
        org.springframework.core.annotation.AnnotationAwareOrderComparator.sort(checks)

        then: "the check that lists everything runs before the one that reads the datasource"
        checks[0] instanceof ProdConfigValidator
    }

    def "a misconfigured prod start is refused before the context exists"() {
        given:
        Map<String, String> env = validEnv()
        env.CORS_ALLOWED_ORIGINS = '*'

        when:
        new ProdConfigValidator().postProcessEnvironment(realEnv(['prod'], env), null)

        then:
        def e = thrown(IllegalStateException)
        e.message.contains('CORS_ALLOWED_ORIGINS')
    }

    def "a correct prod config starts"() {
        when:
        new ProdConfigValidator().postProcessEnvironment(realEnv(['prod'], validEnv()), null)

        then:
        noExceptionThrown()
    }

    def "outside the prod profile the guard does nothing, even on a dev config"() {
        when:
        new ProdConfigValidator().postProcessEnvironment(realEnv(['dev'], [CORS_ALLOWED_ORIGINS: '*']), null)

        then:
        noExceptionThrown()
    }

    def "the guard is registered to run before start-up"() {
        expect:
        getClass().getResourceAsStream('/META-INF/spring.factories').text
            .contains('com.sboxmarket.config.ProdConfigValidator')
    }

    // ── Launch-day slips (rehearsal 2026-12-27) ─────────────────────

    /** A StandardEnvironment whose real environment variables are `values`. */
    private static org.springframework.core.env.ConfigurableEnvironment osEnv(List<String> profiles, Map<String, String> values) {
        Map<String, Object> vars = [:]
        vars.putAll(values)
        def env = new org.springframework.core.env.StandardEnvironment() {
            @Override
            Map<String, Object> getSystemEnvironment() { vars == null ? [:] : vars }
        }
        env.propertySources.replace('systemEnvironment',
            new org.springframework.core.env.SystemEnvironmentPropertySource('systemEnvironment', vars))
        if (profiles) env.setActiveProfiles(profiles as String[])
        env
    }

    def "a stray #what around a pasted value is taken off for the checks and for the app"() {
        given: "every setting pasted the same wrong way"
        def env = osEnv(['prod'], validEnv().collectEntries { k, v -> [k, before + v + after] } as Map<String, String>)

        when:
        new ProdConfigValidator().postProcessEnvironment(env, null)

        then: "it starts, and both spellings read the clean value"
        noExceptionThrown()
        env.getProperty('STRIPE_WEBHOOK_SECRET') == validEnv().STRIPE_WEBHOOK_SECRET
        env.getProperty('stripe.webhook-secret') == validEnv().STRIPE_WEBHOOK_SECRET
        env.getProperty('spring.datasource.url') == validEnv().SPRING_DATASOURCE_URL
        env.resolvePlaceholders('${STEAM_RETURN_URL}') == validEnv().STEAM_RETURN_URL

        where:
        what                | before    | after
        'trailing space'    | ''        | ' '
        'leading space'     | '  '      | ''
        'Windows line end'  | ''        | '\r'
        'pair of quotes'    | '"'       | '"'
        'curly quotes'      | '\u201C'  | '\u201D '
        'no-break space'    | '\u00A0'  | '\u200B'
    }

    def "outside prod nothing is cleaned"() {
        given:
        def env = osEnv(['dev'], [SMTP_HOST: ' mail '])

        when:
        new ProdConfigValidator().postProcessEnvironment(env, null)

        then:
        env.getProperty('SMTP_HOST') == ' mail '
    }

    def "#name=#value → one refusal that names it"() {
        given:
        Map<String, String> env = validEnv()
        env[name] = value
        stubEnv(env)

        when:
        def violations = validator.findViolations()

        then:
        violations.size() == 1
        violations[0].startsWith(name)

        where:
        name                     | value
        'APP_PUBLIC_URL'         | 'https://skinbox.market/shop'
        'STEAM_REALM'            | 'https://skinbox.market/api'
        'STEAM_RETURN_URL'       | 'https://skinbox.market/'
        'STEAM_RETURN_URL'       | 'https://skinbox.market/api/auth/steam/retrun'
        'STEAM_RETURN_URL'       | 'https://skinbox.market/api/auth/steam/return/'
        'STRIPE_SUCCESS_URL'     | 'https://skinbox.market/'
        'STRIPE_SUCCESS_URL'     | 'https://skinbox.market/?deposit=cancel'
        'STRIPE_CANCEL_URL'      | 'https://skinbox.market/?deposit=success'
        'STRIPE_SECRET_KEY'      | 'sk_live_' + ('0' * 12) + ' ' + ('0' * 12)
        'SPRING_DATASOURCE_URL'  | 'postgres://u:hunter2@db.host:5432/skinbox'
        'SPRING_DATASOURCE_URL'  | 'jdbc:postgresql://u:hunter2@db.host:5432/skinbox'
        'APP_UNSUBSCRIBE_SECRET' | 'abc'
        'SMTP_HOST'              | 'https://smtp.resend.com'
        'SMTP_HOST'              | 'smtp.resend.com:587'
        'SMTP_PORT'              | 'abc'
        'SMTP_PORT'              | '465'
        'EMAIL_FROM'             | 'SkinBox <hi@skinbox.market>'
        'SENTRY_DSN'             | 'notadsn'
    }

    def "a refused database address never shows the password in it"() {
        given:
        Map<String, String> env = validEnv()
        env.SPRING_DATASOURCE_URL = 'postgres://u:hunter2@db.host:5432/skinbox'
        stubEnv(env)

        expect:
        !validator.findViolations().any { it.contains('hunter2') }
    }

    def "correct optional values pass"() {
        given:
        Map<String, String> env = validEnv() + [SMTP_PORT: '587', EMAIL_FROM: 'no-reply@skinbox.market',
            SENTRY_DSN: 'https://0123abc@o1.ingest.sentry.io/45', STEAM_API_KEY: '0123456789ABCDEF' * 2,
            SMTP_USERNAME: 'u', SMTP_PASSWORD: 'p',
            SPRING_DATASOURCE_URL: 'jdbc:postgresql://db.host/skinbox?user=a@b&sslmode=require']
        stubEnv(env)

        expect:
        validator.findViolations().isEmpty()
        validator.findMissingOptional().isEmpty()
    }

    def "no mail login and no Steam key are each named in the start-up warnings"() {
        given:
        stubEnv(validEnv())

        expect:
        validator.findMissingOptional()*.split(' ')*.first() == ['SMTP_USERNAME', 'STEAM_API_KEY']
    }

    def "SPRING_PROFILES_ACTIVE '#profile' is refused, not started on the developer settings"() {
        when:
        new ProdConfigValidator().postProcessEnvironment(osEnv([profile], [:]), null)

        then:
        def e = thrown(IllegalStateException)
        e.message.contains('SPRING_PROFILES_ACTIVE')

        where:
        profile << ['production', 'Prod', 'PROD', '"prod"', 'live']
    }

    def "warnings are kept until the log works"() {
        given: "the start-up check runs before logging is set up, so it hands them to a listener"
        def app = new org.springframework.boot.SpringApplication(Object)

        when:
        new ProdConfigValidator().postProcessEnvironment(osEnv(['prod'], validEnv() + [SMTP_HOST: 'smtp.resend.com ']), app)
        def report = app.listeners.find { it instanceof ProdConfigValidator.StartupReport }

        then:
        report.warnings.any { it.contains('removed from SMTP_HOST') }
        report.warnings.any { it.startsWith('EMAIL_FROM is ') }
    }

    def "a database error #state is explained as #setting"() {
        expect:
        com.sboxmarket.config.DatabaseSettingFailureAnalyzer.adviceFor(state)?.contains(setting) == (setting ? true : null)

        where:
        state   | setting
        '28P01' | 'SPRING_DATASOURCE_PASSWORD'
        '3D000' | 'SPRING_DATASOURCE_URL'
        '08001' | 'SPRING_DATASOURCE_URL'
        '23505' | null
        null    | null
    }
}

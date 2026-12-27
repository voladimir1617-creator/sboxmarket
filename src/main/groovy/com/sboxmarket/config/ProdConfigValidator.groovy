package com.sboxmarket.config

import groovy.util.logging.Slf4j
import org.springframework.boot.SpringApplication
import org.springframework.boot.context.event.ApplicationReadyEvent
import org.springframework.boot.env.EnvironmentPostProcessor
import org.springframework.context.ApplicationListener
import org.springframework.core.Ordered
import org.springframework.core.env.ConfigurableEnvironment
import org.springframework.core.env.Environment
import org.springframework.core.env.Profiles

/**
 * Fail-fast guard for the `prod` profile.
 *
 * Background: application-prod.yml templates every secret as a bare
 * `${VAR}` with NO default. Spring resolves those placeholders lazily —
 * the first bean that needs one (Stripe, the datasource, …) explodes with
 * a cryptic `Could not resolve placeholder 'STRIPE_SECRET_KEY'` buried in
 * a 60-line autoconfig stack trace. An operator who fat-fingered one env
 * var on a deploy gets an opaque crash instead of a clear "you forgot X".
 *
 * This guard (prod profile only) reads each mandatory secret straight off
 * the {@link Environment}, aggregates EVERY problem into one list, logs a
 * single FATAL line naming exactly which vars are missing / still set to a
 * known dev placeholder, and refuses to start. One readable failure, not a
 * stack trace treasure hunt.
 *
 * It runs as an {@link EnvironmentPostProcessor} (registered in
 * META-INF/spring.factories, like {@link H2CredentialGuard}), i.e. BEFORE any
 * bean exists, the database is opened or the web server listens. It used to
 * run on ApplicationReadyEvent, after the server was already taking requests
 * on the broken config (security review 2026-10-15, finding 5).
 *
 * Two classes of violation:
 *
 *   1) **Missing** — the env var is absent or blank, so the corresponding
 *      `${VAR}` would fail placeholder resolution (or silently run on a
 *      blank secret). Reported as "missing".
 *
 *   2) **Dangerous placeholder** — the var IS set but to a value that must
 *      never reach production:
 *        - APP_UNSUBSCRIBE_SECRET == the committed dev placeholder
 *          (`dev-only-do-not-use-in-production-7f3a9c`, see
 *          EmailService.groovy:64). Anyone reading the public source could
 *          forge one-click unsubscribe tokens for any user.
 *        - STRIPE_SECRET_KEY starting with `sk_test_` — a Stripe TEST key
 *          in prod means Checkout "succeeds" but no real money ever moves;
 *          every deposit is fake. Refuse to start.
 *        - Hardening switched off: Swagger/OpenAPI on, a non-Secure session
 *          cookie, CORS open to every origin (`*`), or the CSRF filter off.
 *
 * Why a separate method ({@link #findViolations}) instead of doing it all
 * in the event handler: the detection logic is a pure function of the
 * Environment and is unit-tested directly (ProdConfigValidatorSpec) with a
 * mock Environment. {@link #postProcessEnvironment} is the only place start-up
 * is refused.
 */
@Slf4j
class ProdConfigValidator implements EnvironmentPostProcessor, Ordered {

    /** The publicly-committed dev fallback for the unsubscribe HMAC secret.
     *  Mirrors the @Value default in EmailService.groovy:64. If this string
     *  is what's live in prod, unsubscribe tokens are forgeable by anyone
     *  with the source — refuse to start. */
    static final String DEV_UNSUBSCRIBE_PLACEHOLDER = 'dev-only-do-not-use-in-production-7f3a9c'

    /** Stripe test-mode secret keys start with this prefix. A test key in
     *  prod silently processes zero real charges. */
    static final String STRIPE_TEST_KEY_PREFIX = 'sk_test_'

    /** The publicly-committed dev fallback for the Stripe webhook signing
     *  secret (application.yml). If this is what's live in prod, anyone with
     *  the source can forge `checkout.session.completed` events that pass
     *  Webhook.constructEvent and credit wallets — refuse to start. Mirrors
     *  the sk_test_ / DEV_UNSUBSCRIBE_PLACEHOLDER guards. */
    static final String STRIPE_WEBHOOK_PLACEHOLDER = 'whsec_replace_me'

    /** Prefixes a *live* Stripe secret may carry. `rk_live_` (a restricted
     *  key, scoped to only the permissions this deployment needs) is a
     *  legitimate — arguably better — production choice than a full-access
     *  `sk_live_`, so both are accepted.
     *
     *  Taken FROM {@link MoneyMode} rather than restated here. This list used
     *  to be a second copy, and `LiveMoneyGuard` held a third that knew only
     *  `sk_live_` — so a deployment running on a restricted live key was
     *  blessed by this validator while the guard reported it as not-real-money
     *  and served dev-login to strangers. One list, one answer. */
    static final List<String> STRIPE_LIVE_SECRET_PREFIXES = MoneyMode.LIVE_PREFIXES

    /** Live publishable keys. This one is not secret (it ships to the browser),
     *  but a `pk_test_` here still means the Checkout the customer sees is a
     *  test-mode Checkout. */
    static final String STRIPE_LIVE_PUBLISHABLE_PREFIX = 'pk_live_'

    /** Stripe webhook signing secrets. */
    static final String STRIPE_WEBHOOK_PREFIX = 'whsec_'

    /** The substring {@code StripeService.isLive()} keys off:
     *  {@code secretKey && !secretKey.contains('replace_me')}.
     *
     *  The shape check above and isLive() ask different questions, and there
     *  is exactly one family of values where they DISAGREE — and it fails
     *  OPEN. `sk_live_replace_me…` starts with a live prefix and is long
     *  enough, so the shape check passes and prod boots reporting a clean
     *  config; but isLive() sees `replace_me` and returns FALSE, so
     *  createDepositSession falls straight through to devModeDeposit and the
     *  deployment credits wallets against no payment — the exact free-money
     *  path this validator exists to close, reached THROUGH a green boot.
     *
     *  No real Stripe key contains this marker, so rejecting it cannot lock
     *  out a legitimate deploy. Pinned by ProdScaffoldingUnreachableSpec,
     *  which asserts the two checks can never disagree.
     *
     *  Taken from {@link MoneyMode} for the same reason as the prefix list —
     *  and the disagreement it describes is now closed at the source too:
     *  a live prefix carrying this marker classifies
     *  {@link MoneyMode#INDETERMINATE}, so it opens no door on ANY profile,
     *  not just the one where this validator runs. */
    static final String STRIPE_DEV_KEY_MARKER = MoneyMode.DEV_MARKER

    /** Minimum number of characters AFTER the prefix. Real Stripe keys and
     *  signing secrets carry far more than this; the threshold exists to catch
     *  a truncated copy-paste (`sk_live_abc`) and short human placeholders
     *  (`whsec_dummy`), not to police Stripe's exact key length — which Stripe
     *  has changed before and may change again. */
    static final int STRIPE_MIN_BODY_CHARS = 16

    /**
     * True when {@code value} starts with one of {@code prefixes} AND carries at
     * least {@link #STRIPE_MIN_BODY_CHARS} characters after it.
     *
     * Deliberately a shape check, not a validity check: only Stripe can say
     * whether a well-formed key is a real one. The point is to convert the
     * failures we CAN detect locally from a first-charge failure into a boot
     * failure.
     */
    private static boolean wellFormedStripeValue(String value, List<String> prefixes, int minBody) {
        prefixes.any { String p -> value.startsWith(p) && (value.length() - p.length()) >= minBody }
    }

    /** Every env var that application-prod.yml templates as a bare `${VAR}`
     *  with no default and that the app cannot meaningfully run without.
     *  (STEAM_API_KEY, ACTUATOR_PORT, COOKIE_SECURE, SWAGGER_ENABLED, LOG_FILE,
     *  SPRING_DATASOURCE_DRIVER all HAVE defaults in the yaml, so they're not
     *  here.)
     *
     *  APP_PUBLIC_URL is the one exception that DOES have a default
     *  (`http://localhost:${server.port}` in application.yml). It's listed
     *  anyway because that default is actively dangerous in prod: EmailService
     *  absolutizes every email CTA against it and StripeService uses it for the
     *  Stripe Connect onboarding return/refresh URLs, so an unset value ships
     *  `http://localhost:8080` links in real mail and breaks seller onboarding.
     *  Better to fail-fast than to send customers broken localhost links. */
    static final List<String> REQUIRED_VARS = [
        'SPRING_DATASOURCE_URL',
        'SPRING_DATASOURCE_USERNAME',
        'SPRING_DATASOURCE_PASSWORD',
        'CORS_ALLOWED_ORIGINS',
        'ADMIN_BOOTSTRAP_STEAM_IDS',
        'STRIPE_SECRET_KEY',
        'STRIPE_PUBLISHABLE_KEY',
        'STRIPE_WEBHOOK_SECRET',
        'STRIPE_SUCCESS_URL',
        'STRIPE_CANCEL_URL',
        'STEAM_REALM',
        'STEAM_RETURN_URL',
        'APP_UNSUBSCRIBE_SECRET',
        'APP_PUBLIC_URL',
    ].asImmutable()

    /** Where SteamAuthController answers Steam. */
    static final String STEAM_RETURN_PATH = '/api/auth/steam/return'

    /** Below this a secret can be guessed. */
    static final int MIN_SECRET_CHARS = 24

    /** Profile names people type when they mean `prod`. Any of them starts the
     *  site on the developer defaults: no checks, no migrations. */
    static final Set<String> MISTYPED_PROD = ['production', 'prd', 'live', 'product', 'pro'] as Set

    /** Spring's relaxed boolean spellings, as its String-to-Boolean converter reads them. */
    static final Set<String> TRUE_WORDS  = ['true', 'on', 'yes', '1'] as Set
    static final Set<String> FALSE_WORDS = ['false', 'off', 'no', '0'] as Set

    Environment environment

    /** Read a property without letting an unresolvable `${VAR}` (a missing
     *  required var, already reported by the presence check) throw. */
    private String safeProperty(String name) {
        try { return environment.getProperty(name)?.trim() } catch (Exception ignored) { return null }
    }

    private boolean anyIs(Set<String> words, List<String> names) {
        names.any { String n -> safeProperty(n)?.toLowerCase() in words }
    }

    /** `https://Host/path` → `https://host`; null when it is not an address. */
    private static String originOf(String url) {
        try {
            URI u = new URI(url?.trim() ?: '')
            if (!u.scheme || !u.host) return null
            (u.scheme + '://' + u.host + (u.port > 0 && u.port != 443 ? ':' + u.port : '')).toLowerCase()
        } catch (URISyntaxException ignored) { null }
    }

    private static boolean isLocal(String v) { v.contains('localhost') || v.contains('127.0.0.1') }

    /** An address on the right host can still have the wrong end. The value is
     *  used exactly as typed, so a wrong path fails on the first sign-in or
     *  the first payment, not at boot. */
    private List<String> addressShapeViolations(String site) {
        List<String> out = []
        if (!site) return out
        // Path plus query, or null for a missing, local or other-host address (reported elsewhere).
        def tail = { String var ->
            String v = safeProperty(var)
            if (!v || isLocal(v) || originOf(v) != site) return null
            URI u = new URI(v)
            [path: u.rawPath ?: '', query: u.rawQuery ?: '', fragment: u.rawFragment]
        }
        for (String var : ['APP_PUBLIC_URL', 'STEAM_REALM']) {
            def t = tail(var)
            if (t != null && (!(t.path in ['', '/']) || t.query || t.fragment != null)) {
                out.add("${var} must be only the site address, ${site}${var == 'STEAM_REALM' ? '/' : ''} — refusing to start (nothing may follow the host name)".toString())
            }
        }
        def ret = tail('STEAM_RETURN_URL')
        if (ret != null && (ret.path != STEAM_RETURN_PATH || ret.query || ret.fragment != null)) {
            out.add("STEAM_RETURN_URL must be exactly ${site}${STEAM_RETURN_PATH} — refusing to start (nobody could finish signing in)".toString())
        }
        // StripeService appends "&session_id=..." to the success address.
        [STRIPE_SUCCESS_URL: 'success', STRIPE_CANCEL_URL: 'cancel'].each { String var, String word ->
            def t = tail(var)
            if (t != null && (!t.query.split('&').contains('deposit=' + word) || t.fragment != null)) {
                out.add("${var} must be ${site}/?deposit=${word} — refusing to start (a payer would come back to a page that does not know about the payment)".toString())
            }
        }
        out
    }

    /** Values that pass the presence check, start the site, and then break
     *  sign-in, payment or mail. Secrets are never echoed. */
    private List<String> valueShapeViolations() {
        List<String> out = []
        for (String var : ['STRIPE_SECRET_KEY', 'STRIPE_PUBLISHABLE_KEY', 'STRIPE_WEBHOOK_SECRET']) {
            if (safeProperty(var) =~ /[\s"']/) {
                out.add("${var} has a space, line break or quote in the middle — refusing to start (copy it again in one piece)".toString())
            }
        }
        String db = safeProperty('SPRING_DATASOURCE_URL')
        if (db && !db.startsWith('jdbc:')) {
            out.add('SPRING_DATASOURCE_URL must start with jdbc:postgresql:// — refusing to start (write ' +
                'jdbc:postgresql://host:5432/name; the user and password go in SPRING_DATASOURCE_USERNAME and ' +
                'SPRING_DATASOURCE_PASSWORD. The value is not shown because it may hold a password.)')
        } else if (db?.startsWith('jdbc:postgresql://') &&
                db.substring('jdbc:postgresql://'.length()).split('[/?]', 2)[0].contains('@')) {
            out.add('SPRING_DATASOURCE_URL has a user or password before the host name — refusing to start (write ' +
                'jdbc:postgresql://host:5432/name and put them in SPRING_DATASOURCE_USERNAME and SPRING_DATASOURCE_PASSWORD)')
        }
        String unsubscribe = safeProperty('APP_UNSUBSCRIBE_SECRET')
        if (unsubscribe && unsubscribe.length() < MIN_SECRET_CHARS) {
            out.add("APP_UNSUBSCRIBE_SECRET is shorter than ${MIN_SECRET_CHARS} characters — refusing to start (it could be guessed; make one with: openssl rand -base64 48)".toString())
        }
        String host = safeProperty('SMTP_HOST')
        if (host && !(host ==~ /[A-Za-z0-9._\-]+/)) {
            out.add("SMTP_HOST must be only the mail server name, such as smtp.resend.com (got '${host}') — refusing to start (no email could be sent)".toString())
        }
        String port = safeProperty('SMTP_PORT')
        boolean tlsFromStart = anyIs(TRUE_WORDS, ['spring.mail.properties.mail.smtp.ssl.enable']) ||
            safeProperty('spring.mail.protocol') == 'smtps'
        if (port && !(port ==~ /\d{1,5}/)) {
            out.add("SMTP_PORT must be a number, normally 587 (got '${port}') — refusing to start".toString())
        } else if (port == '465' && !tlsFromStart) {
            out.add('SMTP_PORT is 465, which this site does not speak — refusing to start (every email would fail; use 587)')
        }
        // The Sentry library stops the whole site on an address it cannot read.
        String sentry = safeProperty('SENTRY_DSN')
        if (sentry && !(sentry ==~ /https?:\/\/[^\s@\/]+@[^\s@\/]+\/(.+\/)?\d+/)) {
            out.add('SENTRY_DSN is not a Sentry address — refusing to start (copy the DSN from Sentry, Client Keys, or leave the setting out; it looks like https://key@host/number)')
        }
        // app.email.from is APP_EMAIL_FROM when that is set, else EMAIL_FROM.
        String from = safeProperty('app.email.from') ?: safeProperty('EMAIL_FROM')
        if (from =~ /[\s<>"',;]/) {
            out.add("EMAIL_FROM must be only an email address, such as no-reply@example.com (got '${from}') — refusing to start (every email would fail; the name goes in EMAIL_FROM_NAME)".toString())
        }
        out
    }

    /**
     * Pure check — returns a list of human-readable violation strings, one
     * per problem, in a stable order. Empty list == config is production-safe.
     *
     * Does NOT touch System.exit / throw — that's the event handler's job —
     * so it is trivially unit-testable against a mock Environment.
     */
    List<String> findViolations() {
        List<String> violations = []

        // 1) Presence — every required var must be set and non-blank.
        for (String var : REQUIRED_VARS) {
            String value = environment.getProperty(var)
            if (value == null || value.trim().isEmpty()) {
                violations.add("${var} is missing (set this environment variable)".toString())
            }
        }

        // 2) Dangerous-but-present placeholders. Only meaningful when the
        //    var is actually set; a missing var is already reported above,
        //    so guard on non-blank to avoid a duplicate/confusing message.
        String unsubscribe = environment.getProperty('APP_UNSUBSCRIBE_SECRET')
        if (unsubscribe != null && unsubscribe == DEV_UNSUBSCRIBE_PLACEHOLDER) {
            violations.add('APP_UNSUBSCRIBE_SECRET is the committed dev placeholder ' +
                "'${DEV_UNSUBSCRIBE_PLACEHOLDER}' — refusing to start (unsubscribe tokens would be forgeable)".toString())
        }

        String stripeKey = environment.getProperty('STRIPE_SECRET_KEY')
        if (stripeKey != null && stripeKey.startsWith(STRIPE_TEST_KEY_PREFIX)) {
            violations.add("STRIPE_SECRET_KEY is a Stripe TEST key (starts with '${STRIPE_TEST_KEY_PREFIX}') " +
                '— refusing to start (no real charges would be processed in production)'.toString())
        } else if (stripeKey != null && !stripeKey.trim().isEmpty() &&
                   !wellFormedStripeValue(stripeKey, STRIPE_LIVE_SECRET_PREFIXES, STRIPE_MIN_BODY_CHARS)) {
            // THE isLive() TRAP. StripeService.isLive() is only
            // `secretKey && !secretKey.contains("replace_me")`, so every value
            // caught here — the publishable key pasted into the secret slot, a
            // truncated key, "changeme" — reads as LIVE. Without this check the
            // app boots, reports itself live, and fails at the FIRST REAL
            // CHARGE, in front of a paying customer. Fail at boot instead.
            //
            // The value is never echoed: it may be a real secret. Only its
            // length is reported, which is what diagnoses a truncated paste.
            violations.add('STRIPE_SECRET_KEY is not a well-formed LIVE Stripe secret key — refusing to start. ' +
                "Expected a value starting with ${STRIPE_LIVE_SECRET_PREFIXES.join(' or ')} followed by at least " +
                "${STRIPE_MIN_BODY_CHARS} characters; got ${stripeKey.length()} characters total. " +
                '(The value is not shown here because it may be a real secret.) ' +
                'Note StripeService.isLive() would have accepted this and failed at the first real charge.'.toString())
        } else if (stripeKey != null && stripeKey.contains(STRIPE_DEV_KEY_MARKER)) {
            // The one input where the shape check and isLive() DISAGREE, and
            // it disagrees in the dangerous direction: live-shaped enough to
            // boot, but isLive() is false, so createDepositSession falls
            // through to devModeDeposit and credits wallets against no
            // payment — free money on a deployment that booted clean.
            violations.add("STRIPE_SECRET_KEY contains '${STRIPE_DEV_KEY_MARKER}' — refusing to start. " +
                'It is shaped like a live key, so this validator would otherwise pass it, but ' +
                'StripeService.isLive() tests for exactly this substring and would report the ' +
                'deployment as NOT live — routing every deposit into devModeDeposit, which credits ' +
                'the wallet against no payment.'.toString())
        } else if (stripeKey != null && !stripeKey.trim().isEmpty() &&
                   MoneyMode.ofKey(stripeKey) != MoneyMode.LIVE) {
            // BY-CONSTRUCTION BACKSTOP, and the reason the invariant is now a
            // property of the code rather than of two lists staying in sync.
            //
            // The branches above produce good, specific diagnostics — keep
            // them. But each of them is a RESTATEMENT of a rule that also lives
            // in MoneyMode, and every hole found so far was a restatement that
            // drifted. This clause asks the authority directly: if the app
            // would not classify this key LIVE, prod does not boot on it, no
            // matter which specific branch above happened to miss it.
            //
            // Unreachable today — every value MoneyMode rejects is also caught
            // above. That is the point: it is what makes "accepted here ⇒ LIVE
            // there" true even after someone adds a prefix to one place only.
            violations.add('STRIPE_SECRET_KEY does not classify as a LIVE deployment ' +
                "(MoneyMode.ofKey → ${MoneyMode.ofKey(stripeKey)}) — refusing to start. " +
                'A key this validator accepts MUST leave the app in live mode; otherwise the ' +
                'deployment boots reporting a clean config while the money path runs the ' +
                'simulated fallback. (The value is not shown here because it may be a real secret.)'.toString())
        }

        // The checks above read the STRIPE_SECRET_KEY variable, but StripeService
        // reads the resolved `stripe.secret-key` PROPERTY, and anything above
        // the yml in Spring's order (a --stripe.secret-key= argument,
        // SPRING_APPLICATION_JSON, a mounted config file) replaces it. A clean
        // live variable plus a placeholder override booted prod in simulated
        // mode, and with SBOX_DEV_CREDIT_ENABLED set it credited deposits
        // against no payment. Ask the value the app will actually use.
        String resolvedKey = safeProperty('stripe.secret-key')
        if (resolvedKey && MoneyMode.ofKey(resolvedKey) != MoneyMode.LIVE) {
            violations.add('stripe.secret-key resolves to a value that is not a LIVE Stripe key ' +
                "(MoneyMode.ofKey → ${MoneyMode.ofKey(resolvedKey)}) — refusing to start. Something overrides " +
                'STRIPE_SECRET_KEY (a --stripe.secret-key argument, SPRING_APPLICATION_JSON or a config file); ' +
                'the app would run on that value, not the variable. ' +
                '(The value is not shown here because it may be a real secret.)'.toString())
        }

        String publishableKey = environment.getProperty('STRIPE_PUBLISHABLE_KEY')
        if (publishableKey != null && !publishableKey.trim().isEmpty() &&
            !wellFormedStripeValue(publishableKey, [STRIPE_LIVE_PUBLISHABLE_PREFIX], STRIPE_MIN_BODY_CHARS)) {
            violations.add("STRIPE_PUBLISHABLE_KEY is not a well-formed LIVE publishable key (expected " +
                "'${STRIPE_LIVE_PUBLISHABLE_PREFIX}…') — refusing to start (the Checkout shown to customers " +
                'would be a test-mode Checkout, or the secret key has been pasted into the publishable slot)'.toString())
        }

        String webhookSecret = environment.getProperty('STRIPE_WEBHOOK_SECRET')
        if (webhookSecret != null && webhookSecret == STRIPE_WEBHOOK_PLACEHOLDER) {
            violations.add("STRIPE_WEBHOOK_SECRET is the committed placeholder " +
                "'${STRIPE_WEBHOOK_PLACEHOLDER}' — refusing to start (an attacker with the " +
                'source could forge Stripe webhook events and credit wallets)'.toString())
        } else if (webhookSecret != null && !webhookSecret.trim().isEmpty() &&
                   !wellFormedStripeValue(webhookSecret, [STRIPE_WEBHOOK_PREFIX], STRIPE_MIN_BODY_CHARS)) {
            // This is the one that bites SILENTLY, and docker-compose.yml's own
            // default (`whsec_dummy`) used to sail straight through: it is not
            // the `whsec_replace_me` placeholder, so nothing rejected it.
            //
            // A wrong signing secret does not stop a charge — it stops the
            // CREDIT. Webhook.constructEvent throws, handleWebhookEvent raises
            // SecurityException, the controller returns 400, and Stripe stops
            // retrying. The customer's card is charged and their wallet is
            // never credited, with no error anywhere the customer can see.
            violations.add("STRIPE_WEBHOOK_SECRET is not a well-formed Stripe signing secret (expected " +
                "'${STRIPE_WEBHOOK_PREFIX}…' plus at least ${STRIPE_MIN_BODY_CHARS} characters) — " +
                'refusing to start (signature verification would reject EVERY event, so a paid deposit ' +
                'would charge the card and never credit the wallet)'.toString())
        }

        // A present-but-localhost APP_PUBLIC_URL (e.g. copy-pasted from the
        // local-prod env file) passes the presence check above but is just as
        // broken in prod as an unset one — every absolutized email link and the
        // Stripe Connect onboarding URLs would point at the operator's box.
        String publicUrl = environment.getProperty('APP_PUBLIC_URL')
        if (publicUrl != null && (publicUrl.contains('localhost') || publicUrl.contains('127.0.0.1'))) {
            violations.add("APP_PUBLIC_URL points at localhost ('${publicUrl}') — refusing to start " +
                '(email CTAs and Stripe onboarding return URLs would be unreachable localhost links)'.toString())
        }

        // The same localhost mistake on the other public URLs: Steam sign-in
        // would send every user back to the operator's box, and Stripe would
        // return buyers there after paying. CORS to localhost locks the real
        // origin out of every signed-in write.
        for (String var : ['STEAM_REALM', 'STEAM_RETURN_URL', 'STRIPE_SUCCESS_URL', 'STRIPE_CANCEL_URL', 'CORS_ALLOWED_ORIGINS']) {
            String v = safeProperty(var)
            if (v != null && (v.contains('localhost') || v.contains('127.0.0.1'))) {
                violations.add("${var} points at localhost ('${v}') — refusing to start (set it to the public site address)".toString())
            }
        }

        // One site, one address. The session cookie belongs to one host, so a
        // sign-in or a payment that comes back to another one (a www. twin, the
        // domain before a move) arrives signed out; http drops the cookie.
        String site = originOf(publicUrl)
        if (publicUrl?.trim() && !publicUrl.contains('localhost') && !publicUrl.contains('127.0.0.1')) {
            if (!site?.startsWith('https://')) {
                violations.add("APP_PUBLIC_URL must be a full https address such as https://example.com (got '${publicUrl}') — refusing to start".toString())
            } else {
                for (String var : ['STEAM_REALM', 'STEAM_RETURN_URL', 'STRIPE_SUCCESS_URL', 'STRIPE_CANCEL_URL']) {
                    String v = safeProperty(var)
                    if (v && !v.contains('localhost') && !v.contains('127.0.0.1') && originOf(v) != site) {
                        violations.add("${var} ('${v}') is not on the site address ${site} (APP_PUBLIC_URL) — refusing to start (people would come back signed out)".toString())
                    }
                }
                String cors = safeProperty('CORS_ALLOWED_ORIGINS')
                if (cors && !cors.contains('*') && !cors.contains('localhost') && !cors.contains('127.0.0.1') &&
                        !cors.split(',').any { originOf(it) == site }) {
                    violations.add("CORS_ALLOWED_ORIGINS does not include the site address ${site} (APP_PUBLIC_URL) — refusing to start".toString())
                }
            }
        }

        violations.addAll(addressShapeViolations(site))
        violations.addAll(valueShapeViolations())
        violations.addAll(DatabaseKeeper.violations(environment))

        // Template placeholders (deploy/skinbox.env.example ships CHANGE_ME in
        // each of these). A forgeable unsubscribe secret also forges Steam
        // delivery codes, a CHANGE_ME admin list leaves the site with no admin,
        // and a CHANGE_ME password is a published password. Values are not echoed.
        for (String var : ['APP_UNSUBSCRIBE_SECRET', 'SPRING_DATASOURCE_PASSWORD', 'DB_PASSWORD',
                           'ADMIN_BOOTSTRAP_STEAM_IDS', 'SMTP_PASSWORD', 'BOT_API_TOKEN']) {
            String v = safeProperty(var)
            if (v != null && v.toUpperCase().contains('CHANGE_ME')) {
                violations.add("${var} still holds the template's CHANGE_ME placeholder — refusing to start (replace it with a real value)".toString())
            }
        }
        String adminIds = safeProperty('ADMIN_BOOTSTRAP_STEAM_IDS')
        if (adminIds && !adminIds.toUpperCase().contains('CHANGE_ME') &&
                !adminIds.split(',').collect { it.trim() }.findAll { it }.every { it ==~ /7656119\d{10}/ }) {
            violations.add('ADMIN_BOOTSTRAP_STEAM_IDS must be a comma-separated list of 17-digit Steam ID64s ' +
                '(7656119…) — refusing to start (nobody would be made admin)'.toString())
        }

        // No mail server means every email goes to the server log only, and a
        // seller cannot withdraw until their email is verified — so on prod no
        // seller could ever cash out.
        String smtpHost = safeProperty('spring.mail.host') ?: safeProperty('SMTP_HOST')
        if (!smtpHost) {
            violations.add('SMTP_HOST is missing — refusing to start (without a mail server no seller can verify ' +
                'their email, and withdrawals need a verified email)'.toString())
        }

        // A bot address with no token boots fine and then fails every deposit,
        // delivery and return at runtime: the bot refuses unauthenticated calls.
        String botUrl = safeProperty('steam.bot.base-url') ?: safeProperty('STEAM_BOT_BASE_URL')
        String botToken = safeProperty('steam.bot.api-token') ?: safeProperty('BOT_API_TOKEN')
        if (botUrl && !botToken) {
            violations.add('STEAM_BOT_BASE_URL is set but BOT_API_TOKEN is missing — refusing to start (every ' +
                'bot call would be refused; use the same token as steam-bot/.env)'.toString())
        }

        // 3) Hardening switches. application-prod.yml defaults each of these to
        //    the safe value; an env override can still turn one off. Each is
        //    checked both as the env var and as the resolved property, so a
        //    direct property override is caught too.
        if (anyIs(TRUE_WORDS, ['SWAGGER_ENABLED', 'springdoc.api-docs.enabled', 'springdoc.swagger-ui.enabled'])) {
            violations.add('SWAGGER_ENABLED is on — refusing to start (the OpenAPI spec lists every ' +
                'parameter of every endpoint; keep it off in production)'.toString())
        }
        if (anyIs(FALSE_WORDS, ['COOKIE_SECURE', 'server.servlet.session.cookie.secure'])) {
            violations.add('COOKIE_SECURE is false — refusing to start (the session cookie would also ' +
                'travel over plain http, where anyone on the path can read it)'.toString())
        }
        def corsValues = ['CORS_ALLOWED_ORIGINS', 'security.cors-allowed-origins'].collect { safeProperty(it) }
        if (corsValues.any { String v -> v != null && v.split(',').any { it.trim().contains('*') } }) {
            violations.add('CORS_ALLOWED_ORIGINS allows every origin (*) — refusing to start ' +
                '(set it to the site origin, e.g. https://skinbox.market)'.toString())
        }
        if (anyIs(FALSE_WORDS, ['SECURITY_CSRF', 'security.csrf-enabled'])) {
            violations.add('SECURITY_CSRF is off — refusing to start (every signed-in write, ' +
                'withdrawals included, would accept cross-site requests)'.toString())
        }

        return violations
    }

    @Override
    /** Before H2CredentialGuard: that one reads the datasource settings, and
     *  with one of them unset it died on "Could not resolve placeholder"
     *  before this class could list everything that is missing. */
    int getOrder() { Ordered.LOWEST_PRECEDENCE - 1 }

    /**
     * Runs once the configuration is loaded and profiles are known, before the
     * context or web server exists. Logs every violation in one FATAL block and
     * refuses to start; outside the `prod` profile it does nothing.
     */
    @Override
    void postProcessEnvironment(ConfigurableEnvironment env, SpringApplication application) {
        if (!env.acceptsProfiles(Profiles.of('prod'))) {
            String wrong = env.activeProfiles.find { String p -> ProdSettingCleaner.clean(p).toLowerCase() in (MISTYPED_PROD + 'prod') }
            if (wrong != null) {
                throw new IllegalStateException("FATAL: SPRING_PROFILES_ACTIVE is '${wrong}' — refusing to start: " +
                    'it must be exactly prod, in small letters and without quotes. With any other word the site ' +
                    'runs on the developer settings.')
            }
            if (env.acceptsProfiles(Profiles.of('demo'))) {
                ProdSettingCleaner.cleanAddress(env)
                // Here, not in PublicDemoGuard: by the time a bean runs the tables may be gone.
                List<String> faults = DatabaseKeeper.violations(env) + [DatabaseKeeper.addressFault(env)].findAll()
                if (faults) {
                    throw new IllegalStateException('Public demo refused to start:\n  - ' + faults.join('\n  - '))
                }
            }
            return
        }
        List<String> cleanedNames = ProdSettingCleaner.apply(env)
        this.environment = env
        List<String> violations = findViolations()
        if (!violations.isEmpty()) {
            String message = 'FATAL: production config validation failed — refusing to start:\n  - ' +
                violations.join('\n  - ')
            log.error(message)
            throw new IllegalStateException(message)
        }
        // Logging is not set up yet here, so a line logged now is lost. Say it
        // once the site is up instead.
        List<String> lines = findWarnings() + findMissingOptional()
        if (cleanedNames) {
            lines.add(0, "stray spaces, line ends or quotes were removed from ${cleanedNames.join(', ')}; correct them where you set them".toString())
        }
        application?.addListeners(new StartupReport(lines))
    }

    /** Writes the warnings to the log when the site is ready. */
    @Slf4j
    static class StartupReport implements ApplicationListener<ApplicationReadyEvent> {
        final List<String> warnings

        StartupReport(List<String> warnings) { this.warnings = warnings.asImmutable() }

        @Override
        void onApplicationEvent(ApplicationReadyEvent event) {
            log.info('Prod config validation passed: all {} required secrets present, no dev placeholders, hardening on.',
                     REQUIRED_VARS.size())
            warnings.each { log.warn('Prod config warning: {}', it) }
        }
    }

    /**
     * Settings that do not stop the boot but will hurt on prod. Logged once
     * at startup; never echoes a value that could be a secret.
     */
    List<String> findWarnings() {
        List<String> warnings = []
        // The default sender is on a domain nobody can publish SPF/DKIM/DMARC
        // for, so Gmail and Yahoo junk or reject every email from it,
        // including the verification mail withdrawals depend on.
        String from = safeProperty('app.email.from') ?: safeProperty('EMAIL_FROM') ?: 'no-reply@skinbox.local'
        String fromDomain = from.contains('@') ? from.substring(from.lastIndexOf('@') + 1).trim().toLowerCase() : ''
        if (!fromDomain || fromDomain == 'localhost' || fromDomain.endsWith('.local') || fromDomain.endsWith('.localhost')) {
            warnings.add("EMAIL_FROM is '${from}' — mail from that domain cannot pass SPF/DKIM/DMARC and will be " +
                'junked or rejected; set EMAIL_FROM to an address on a domain your mail provider has verified'.toString())
        } else {
            String replyTo = safeProperty('app.email.reply-to') ?: 'support@skinbox.market'
            String replyDomain = replyTo.contains('@') ? replyTo.substring(replyTo.lastIndexOf('@') + 1).trim().toLowerCase() : ''
            if (replyDomain && replyDomain != fromDomain) {
                warnings.add("the Reply-To domain (${replyDomain}) differs from the From domain (${fromDomain}) — " +
                    'replies may go to an inbox you do not read'.toString())
            }
        }
        // Resend's shared sender only delivers to the account owner's own inbox.
        if (fromDomain == 'resend.dev') {
            warnings.add('EMAIL_FROM is on resend.dev — Resend delivers from there only to your own address, so nobody ' +
                'else gets any email; set EMAIL_FROM to an address on your verified domain')
        }
        // Without the bounce webhook, mail keeps going to dead and spam-
        // reporting inboxes, which is what gets a sending domain blocked.
        if ((safeProperty('spring.mail.host') ?: '').trim() && !(safeProperty('app.email.webhook-secret') ?: '').trim()) {
            warnings.add('RESEND_WEBHOOK_SECRET is not set — bounces and spam reports are not recorded, so mail ' +
                'keeps going to dead inboxes; add the webhook /api/email/webhook in the mail provider and paste its secret')
        }
        warnings
    }

    /** Optional settings left out or odd: the site runs, but part of it will not work. */
    List<String> findMissingOptional() {
        List<String> warnings = []
        boolean mailUser = safeProperty('SMTP_USERNAME'), mailPassword = safeProperty('SMTP_PASSWORD')
        if (!mailUser || !mailPassword) {
            String missing = [mailUser ? null : 'SMTP_USERNAME', mailPassword ? null : 'SMTP_PASSWORD'].findAll().join(' and ')
            warnings.add("${missing} not set — the mail provider will refuse every email, so no seller can verify an email or withdraw".toString())
        }
        String steamKey = safeProperty('STEAM_API_KEY')
        if (!steamKey) {
            warnings.add('STEAM_API_KEY is not set — members\' Steam names and pictures may be missing')
        } else if (!(steamKey ==~ /[0-9A-Fa-f]{32}/)) {
            warnings.add('STEAM_API_KEY does not look like a Steam key (32 letters and digits) — members\' Steam names and pictures may be missing')
        }
        warnings
    }
}

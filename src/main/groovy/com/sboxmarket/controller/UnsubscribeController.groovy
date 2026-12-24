package com.sboxmarket.controller

import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.EmailService
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RequestParam
import org.springframework.web.bind.annotation.RestController

/**
 * One-click unsubscribe endpoint (batch 891). Linked from the footer
 * of every non-security email. Verifies a signed token against the
 * recipient email + HMAC secret, then flips the user's
 * `emailNotificationsEnabled` flag to false.
 *
 * Deliberately NOT under /api/ auth — unsubscribe must work without a
 * session (user reads the email on their phone but doesn't have login
 * cookies, or wants to opt out of an old account they no longer
 * remember the password for). The HMAC token is the auth proof.
 *
 * Idempotent: re-clicking the link when already unsubscribed returns
 * the same success page. No state to corrupt.
 *
 * Per-bucket opt-out (batch 1082, GDPR/PECR compliance): when the
 * caller supplies an optional `?kind=<bucket>` parameter matching one
 * of EmailService.MUTABLE_EMAIL_BUCKETS (TRADES, AUCTIONS, WATCHLIST,
 * FOLLOWS, MATCHES), only that bucket is added to the user's
 * `mutedEmailKinds` set — security alerts and other notification
 * types keep delivering. Without `kind`, the legacy behaviour
 * (global flag flip) is preserved so older footer URLs and ungated
 * emails keep working unchanged. EmailService.send() appends
 * `&kind=<BUCKET>` (upper-case) to the footer and List-Unsubscribe URL
 * of every email sent under a bucket, so a user who only wants to
 * silence outbid alerts isn't forced into all-or-nothing.
 */
@RestController
@RequestMapping('/api/unsubscribe')
@Slf4j
class UnsubscribeController {

    @Autowired EmailService emailService
    @Autowired SteamUserRepository steamUserRepository

    /**
     * POST handler for RFC 8058 "List-Unsubscribe-Post: One-Click"
     * (batch 892). Gmail / Outlook / Fastmail click the
     * List-Unsubscribe URL and POST with
     * `List-Unsubscribe=One-Click` in the body. Returns a plain 200
     * response — these clients don't render the HTML body, they just
     * check the status code. Delegates to the same validation + flip
     * logic as GET.
     */
    @PostMapping
    ResponseEntity<String> unsubscribePost(@RequestParam(required = false) String email,
                                           @RequestParam(required = false, name = 't') String token,
                                           @RequestParam(required = false) String kind,
                                           @RequestParam(required = false, name = 'List-Unsubscribe') String oneClick) {
        def r = doUnsubscribe(email, token, kind)
        // Mail clients expect 2xx + a bare body for the one-click handshake;
        // the confirm button on the GET page posts without it and gets the
        // HTML result card instead.
        if (oneClick != null && oneClick.trim().equalsIgnoreCase('One-Click')) {
            return ResponseEntity.status(r.statusCode).body('OK')
        }
        r
    }

    /** Test-only convenience overloads. The deployed mapping is on the
     *  4-arg `unsubscribePost` so Spring sees a single @PostMapping.
     *  These behave as a mail client's RFC 8058 one-click POST. */
    ResponseEntity<String> unsubscribePost(String email, String token) {
        unsubscribePost(email, token, (String) null, 'One-Click')
    }

    ResponseEntity<String> unsubscribePost(String email, String token, String kind) {
        unsubscribePost(email, token, kind, 'One-Click')
    }

    /** Test-only 2-arg convenience overload of the GET page. */
    ResponseEntity<String> unsubscribe(String email, String token) {
        unsubscribe(email, token, (String) null)
    }

    /**
     * The emailed link only shows a confirm button. Corporate link
     * scanners and mail prefetchers GET every URL in a message, so a GET
     * that changed state unsubscribed people who never clicked; the
     * change happens on the button's POST (or a mail client's RFC 8058
     * one-click POST) instead.
     */
    @GetMapping(produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> unsubscribe(@RequestParam(required = false) String email,
                                       @RequestParam(required = false, name = 't') String token,
                                       @RequestParam(required = false) String kind) {
        def lower = (email ?: '').trim().toLowerCase()
        if (!lower || !token) {
            return page('This unsubscribe link is incomplete or damaged. Open it again from the email.', false)
        }
        if (!emailService.verifyUnsubscribeToken(lower, token)) {
            log.warn("Unsubscribe: invalid token for email={}", EmailService.maskEmail(lower))
            return page('That unsubscribe link has expired or is malformed. Sign in and toggle email preferences from Profile → Personal Info.', false)
        }
        String bucket = null
        if (kind != null) {
            def candidate = kind.trim().toUpperCase()
            if (candidate && EmailService.MUTABLE_EMAIL_BUCKETS.contains(candidate)) bucket = candidate
        }
        def what = bucket ? bucketEmails(bucket) : 'email notifications'
        def form = """<form method="post" action="/api/unsubscribe" class="row">
      <input type="hidden" name="email" value="${esc(lower)}">
      <input type="hidden" name="t" value="${esc(token)}">${bucket ? """
      <input type="hidden" name="kind" value="${esc(bucket)}">""" : ''}
      <button type="submit" class="btn primary">Unsubscribe</button>
      <a class="btn ghost" href="/profile/personal">Manage preferences</a>
    </form>"""
        page("Stop ${what} to this address? Security notices still arrive.", true, form, 'Confirm unsubscribe')
    }

    /** The bucket in the words Profile → Personal Info uses for it, so the
     *  page never says "follows emails" or "matches emails". */
    private static final Map<String, String> BUCKET_EMAILS = [
        TRADES:    'trade activity emails',
        AUCTIONS:  'auction activity emails',
        WATCHLIST: 'watchlist alert emails',
        FOLLOWS:   'followed-seller emails',
        // Seller market alerts (SellerMarketPingService) share this bucket,
        // so a seller unsubscribing from one must see what they stop.
        MATCHES:   'saved-search match and seller market alert emails'
    ]

    private static String bucketEmails(String bucket) {
        BUCKET_EMAILS[bucket] ?: "${bucket.toLowerCase()} emails".toString()
    }

    private static String esc(String v) {
        (v ?: '').replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')
    }

    private ResponseEntity<String> doUnsubscribe(String email, String token, String kind) {
        def lower = (email ?: '').trim().toLowerCase()
        if (!lower || !token) {
            return page('This unsubscribe link is incomplete or damaged. Open it again from the email.', false)
        }
        if (!emailService.verifyUnsubscribeToken(lower, token)) {
            log.warn("Unsubscribe: invalid token for email={}", EmailService.maskEmail(lower))
            return page('That unsubscribe link has expired or is malformed. Sign in and toggle email preferences from Profile → Personal Info.', false)
        }
        // Normalize the optional per-bucket selector. Only honour values
        // that match the canonical MUTABLE_EMAIL_BUCKETS whitelist —
        // anything else falls through to the legacy global-flip
        // behaviour so a malformed/unknown kind doesn't 4xx the link.
        String bucket = null
        if (kind != null) {
            def candidate = kind.trim().toUpperCase()
            if (candidate && EmailService.MUTABLE_EMAIL_BUCKETS.contains(candidate)) {
                bucket = candidate
            } else if (candidate) {
                log.info("Unsubscribe: ignoring unknown kind='{}' (falling back to global opt-out)", candidate)
            }
        }
        // Lookup is case-insensitive on email to avoid false misses from
        // address variants (Gmail treats case as insignificant).
        // Batch 1017 — use the indexed `findByEmailIgnoreCase` query
        // instead of hydrating every SteamUser row just to filter one
        // address. Important because the unsubscribe endpoint is
        // token-gated but otherwise anonymous, and a scanner repeatedly
        // hitting it would have OOM'd the server on a full-table scan.
        def users = steamUserRepository.findByEmailIgnoreCase(lower)
        if (users.isEmpty()) {
            // No user matches — still succeed idempotently so we don't
            // leak whether an email is registered (enumeration guard).
            log.info("Unsubscribe: no account matches email={} (returning success)", EmailService.maskEmail(lower))
            return page(bucket
                ? "Preferences saved. You're unsubscribed from ${bucketEmails(bucket)}. Other notifications continue."
                : 'Preferences saved. You\'re unsubscribed from email notifications.', true)
        }
        // Flip the flag on every matched row (should be 1 in practice).
        boolean anyFailed = false
        users.each { u ->
            try {
                if (bucket != null) {
                    // Per-bucket opt-out: add `bucket` to the user's
                    // mutedEmailKinds CSV without touching the global
                    // flag. Idempotent — re-clicking the same bucket
                    // link doesn't dupe the entry. Other buckets and
                    // unrelated security alerts continue to deliver.
                    def existing = (u.mutedEmailKinds ?: '').split(/,/)
                        .collect { it?.trim() }
                        .findAll { it }
                        .collect { it.toUpperCase() } as Set
                    existing.add(bucket)
                    // Re-filter through the whitelist so a stale value
                    // from a deprecated bucket can't survive a save.
                    u.mutedEmailKinds = existing
                        .findAll { EmailService.MUTABLE_EMAIL_BUCKETS.contains(it) }
                        .toSorted()
                        .join(',')
                } else {
                    u.emailNotificationsEnabled = false
                }
                steamUserRepository.save(u)
                if (bucket != null) {
                    log.info("Unsubscribe: muted bucket={} for uid={} email={} (mutedEmailKinds='{}')",
                        bucket, u.id, EmailService.maskEmail(lower), u.mutedEmailKinds)
                } else {
                    log.info("Unsubscribe: flipped emailNotificationsEnabled=false for uid={} email={}", u.id, EmailService.maskEmail(lower))
                }
            } catch (Exception e) {
                log.warn("Unsubscribe: save failed for uid={}: {}", u?.id, e.message)
                anyFailed = true
            }
        }
        if (anyFailed) {
            // Never claim an unsubscribe that did not save: the user would
            // keep getting mail, and a one-click POST would answer 200 to
            // the mail client. A 5xx lets the client (or the user) retry.
            def failed = page("We couldn't save your email preferences just now. Please try the link again in a few minutes.", false)
            return ResponseEntity.status(500).headers(failed.headers).body(failed.body)
        }
        return page(bucket
            ? "Preferences saved. You're unsubscribed from ${bucketEmails(bucket)}. Other notifications continue."
            : 'Preferences saved. You\'re unsubscribed from email notifications.', true)
    }

    private static ResponseEntity<String> page(String message, boolean ok, String actionsHtml = null, String heading = null) {
        // Tiny self-contained HTML response — no SPA assets, no fonts,
        // just a styled card. The CSP on the main site doesn't cover
        // an inline <style> + <script>, so we keep this page dead
        // simple. Links back to the SPA for anyone who wants to revert.
        def escaped = message
            .replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
            .replace('"', '&quot;')
        def icon = ok ? '✓' : '⚠'
        // No web-font <link>: the site CSP (style-src 'self') blocked the
        // Google Fonts stylesheet with a console error on every visit, and
        // it told Google who opened an unsubscribe link. The font stacks
        // below fall back to system fonts. Entire page is stand-alone
        // (no design.css import — this endpoint must render even if the
        // SPA static bundle is unavailable) but mirrors the tokens.
        def body = """<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Unsubscribe · SkinBox</title>
  <meta name="robots" content="noindex, nofollow">
  <style>
    /* The values of the matching design.css tokens. */
    * { box-sizing: border-box; }
    body {
      display: grid; align-content: center; justify-content: center;
      min-height: 100vh; margin: 0; padding: 40px 24px;
      background: #0e0f11; color: #f5f6f7;
      font: 400 16px/1.6 'Archivo', system-ui, -apple-system, 'Segoe UI', sans-serif;
    }
    .card { width: min(560px, 100vw - 48px); }
    .kicker { color: #9aa0a9; font-size: 14px; font-weight: 600; }
    .icon { margin-top: 20px; color: ${ok ? '#4ccb8a' : '#f2b84b'}; font-size: 24px; line-height: 1; }
    h1 { margin: 10px 0; font-size: 36px; font-weight: 700; letter-spacing: -.028em; line-height: 1.1; }
    p { max-width: 56ch; margin: 0 0 24px; color: #c6cad0; }
    .row { display: flex; flex-wrap: wrap; gap: 10px; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center;
      min-height: 40px; padding: 0 18px; border: 1px solid transparent; border-radius: 9px;
      font: inherit; font-size: 14px; font-weight: 600; text-decoration: none; cursor: pointer;
    }
    .btn.primary { background: #2b66f0; color: #fff; }
    .btn.primary:hover { background: #1f55d6; }
    .btn.ghost { border-color: #383e46; color: #c6cad0; }
    .btn.ghost:hover { background: #1c1f23; color: #f5f6f7; }
    .btn:focus-visible { outline: 2px solid #86abff; outline-offset: 2px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="kicker">SkinBox · Email preferences</div>
    <div class="icon">${icon}</div>
    <h1>${heading ?: (ok ? "Unsubscribed" : "Couldn't process")}</h1>
    <p>${escaped}</p>
    ${actionsHtml ?: """<div class="row">
      <a class="btn primary" href="/">Back to SkinBox</a>
      <a class="btn ghost" href="/profile/personal">Manage preferences</a>
    </div>"""}
  </div>
</body>
</html>"""
        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            .header('Cache-Control', 'no-store, no-cache, must-revalidate, private')
            .body(body)
    }
}

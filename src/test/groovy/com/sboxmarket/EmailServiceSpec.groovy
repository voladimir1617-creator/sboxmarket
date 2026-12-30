package com.sboxmarket

import com.sboxmarket.service.EmailService
import jakarta.mail.Message
import jakarta.mail.internet.MimeMessage
import org.springframework.mail.SimpleMailMessage
import org.springframework.mail.javamail.JavaMailSender
import spock.lang.Specification
import spock.lang.Subject

/**
 * Two-mode email sender.
 *
 *   - log-sink mode: when no SMTP host is configured, writes the full body
 *     to the server log. smtpReady == false.
 *   - SMTP mode: when a host is set and a JavaMailSender bean is present,
 *     sends a real message. smtpReady == true.
 *
 * Behaviour under test: mode selection happens once at init(); sendVerification
 * never throws even if the underlying mailer blows up; short-circuit guards
 * for null inputs.
 */
class EmailServiceSpec extends Specification {

    JavaMailSender mailSender = Mock()

    private EmailService newService(Map args = [:]) {
        // Batch 892 — EmailService.send() now uses MimeMessage so it
        // can attach List-Unsubscribe headers. Stub createMimeMessage()
        // with a real MimeMessage instance; tests then assert on its
        // getters via `fields(msg)` below.
        if (args.mailSender != null) {
            args.mailSender.createMimeMessage() >> {
                new MimeMessage((jakarta.mail.Session) null)
            }
        }
        def svc = new EmailService(
            mailSender:   args.mailSender,
            smtpHost:     args.smtpHost ?: '',
            fromAddress:  args.fromAddress ?: 'no-reply@skinbox.local',
            fromName:     'SkinBox',
            // The @Value defaults on replyToAddress / unsubscribeSecret
            // only apply under Spring — the plain Groovy map constructor
            // leaves them null. Supply them here so the reply-to and
            // one-click-unsubscribe (HMAC) paths behave as in prod.
            // `replyToAddress` is only set when the caller passes it, so
            // the blank-reply-to case can still exercise a null/blank.
            replyToAddress: args.containsKey('replyToAddress')
                                ? args.replyToAddress
                                : 'support@skinbox.market',
            unsubscribeSecret: args.unsubscribeSecret ?: 'test-unsubscribe-secret',
            publicUrl:    args.publicUrl ?: 'http://localhost:8080'
        )
        svc.init()
        svc
    }

    /** Extract readable fields from a MimeMessage for Spock matcher
     *  closures. Kept simple — getContent() returns String for text/plain
     *  bodies which is what all current senders produce. */
    private static Map fields(MimeMessage msg) {
        def froms = (msg.getFrom() ?: [] as Object[]).collect { it.toString() }
        def replyTos = (msg.getReplyTo() ?: [] as Object[]).collect { it.toString() }
        [
            to:       (msg.getRecipients(Message.RecipientType.TO) ?: [] as Object[]).collect { it.toString() },
            // `from` exposed as a bare string so tests can compare to a
            // single address without wrapping in a list — SkinBox only
            // ever has one From.
            from:     froms.isEmpty() ? null : froms[0],
            replyTo:  replyTos.isEmpty() ? null : replyTos[0],
            subject:  msg.getSubject() ?: '',
            text:     (msg.getContent() ?: '').toString(),
            // contentType is asserted by the plain-text/XSS tests below:
            // every SkinBox email must stay text/plain so a user-supplied
            // display name / item name / dispute note cannot be parsed as
            // HTML by the recipient's mail client.
            contentType: msg.getContentType() ?: '',
            listUnsub: (msg.getHeader('List-Unsubscribe') ?: []).join(' ')
        ]
    }

    def "log-sink mode when SMTP_HOST is blank"() {
        when:
        def svc = newService()

        then:
        !svc.smtpReady
    }

    def "log-sink mode when JavaMailSender bean is null (no spring-boot-starter-mail)"() {
        when:
        def svc = newService(mailSender: null, smtpHost: 'smtp.example.com')

        then:
        !svc.smtpReady
    }

    def "SMTP mode activates when host is set AND a mail sender is present"() {
        when:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        then:
        svc.smtpReady
    }

    def "sendVerification in log-sink mode never calls the mail sender"() {
        given:
        def svc = newService()  // log-sink mode

        when:
        svc.sendVerification('user@example.com', 'abc123token')

        then:
        0 * mailSender.send(_)
    }

    def "sendVerification in SMTP mode builds and sends a SimpleMailMessage"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             publicUrl: 'https://skinbox.example')

        when:
        svc.sendVerification('user@example.com', 'abc123token')
        // Batch 508 moved SMTP send to a dedicated background executor
        // so a slow relay can't block the caller. Tests need to wait
        // for that executor to drain before asserting on the mock.
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['user@example.com'] &&
            // From: now carries the SkinBox display name + bare mailbox
            // — see "From header includes the configured display name"
            // spec below for the deliberate behaviour.
            f.from == 'SkinBox <no-reply@skinbox.local>' &&
            f.subject == 'Confirm your SkinBox email' &&
            f.text.contains('abc123token') &&
            f.text.contains('https://skinbox.example')
        })
    }

    def "From header includes the configured display name"() {
        // Inboxes (and reputation systems at Gmail/Outlook/Yahoo) penalise
        // bare-mailbox From: addresses — `no-reply@skinbox.local` looks like
        // spam to humans AND scores worse than `SkinBox <no-reply@…>`.
        // EmailService configures `fromName` from `app.email.from-name`
        // but for ~200 batches never passed it to MimeMessageHelper.setFrom;
        // this regression pins the display-name plumbing.
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendVerification('user@example.com', 'tok')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg ->
            fields(msg).from == 'SkinBox <no-reply@skinbox.local>'
        })
    }

    def "From header falls back to bare mailbox when fromName is blank"() {
        // A deploy that intentionally clears the display name (e.g. for a
        // throwaway dev instance or a relay that rejects RFC 5322 group
        // addresses) must still send mail rather than NPE at setFrom.
        given:
        def svc = new EmailService(
            mailSender: mailSender, smtpHost: 'smtp.example.com',
            fromAddress: 'no-reply@skinbox.local', fromName: '',
            replyToAddress: 'support@skinbox.market',
            unsubscribeSecret: 'test-unsubscribe-secret',
            publicUrl: 'http://localhost:8080')
        mailSender.createMimeMessage() >> { new MimeMessage((jakarta.mail.Session) null) }
        svc.init()

        when:
        svc.sendVerification('user@example.com', 'tok')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg ->
            fields(msg).from == 'no-reply@skinbox.local'
        })
    }

    def "sendVerification swallows a failing mailer so the caller isn't 500'd"() {
        given:
        mailSender.send(_) >> { throw new RuntimeException('SMTP relay is down') }
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendVerification('user@example.com', 'token')

        then:
        // No exception propagates
        noExceptionThrown()
    }

    def "sendVerification is a no-op for null email"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendVerification(null, 'token')

        then:
        0 * mailSender.send(_)
    }

    def "sendEmailChanged targets the OLD address with new + old in the body (batch 512)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendEmailChanged('old@example.com', 'Alice', 'new@example.com')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['old@example.com'] &&
            f.subject.contains('email changed') &&
            f.text.contains('old@example.com') &&
            f.text.contains('new@example.com')
        })
    }

    def "send2faDisabled includes the recovery playbook (batch 512)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.send2faDisabled('user@example.com', 'Alice')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['user@example.com'] &&
            f.subject.contains('2FA') &&
            f.text.contains('Steam password') &&
            f.text.contains('Re-enable 2FA')
        })
    }

    def "sendDisputeCleared announces withdrawals re-enabled (batch 520)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendDisputeCleared('user@example.com', 'Alice')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['user@example.com'] &&
            f.subject.toLowerCase().contains('withdrawals') &&
            f.text.contains('hold has been lifted')
        })
    }

    def "sendChargebackOpened gives the two-scenario recovery playbook (batch 521)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendChargebackOpened('user@example.com', 'Alice', new BigDecimal('50.00'))
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['user@example.com'] &&
            f.subject.toLowerCase().contains('disputed') &&
            f.text.contains('$50.00') &&
            f.text.contains("DID NOT file this") &&
            f.text.contains('Steam password')
        })
    }

    def "generic send() is a no-op for null/empty arguments"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.send(null,  'sub',  'body')
        svc.send('to@x', null,   'body')
        svc.send('to@x', 'sub',  null)

        then:
        0 * mailSender.send(_)
    }

    // ── Per-bucket mute preferences ─────────────────────────────────

    def "isBucketMuted returns true when the bucket is in the user's comma-separated set"() {
        given:
        def svc = newService()
        def user = new com.sboxmarket.model.SteamUser(mutedEmailKinds: 'TRADES,WATCHLIST')

        expect:
        svc.isBucketMuted(user, 'TRADES')
        svc.isBucketMuted(user, 'WATCHLIST')
        !svc.isBucketMuted(user, 'AUCTIONS')
        !svc.isBucketMuted(user, 'FOLLOWS')
    }

    def "isBucketMuted tolerates whitespace and empty entries in the stored string"() {
        given:
        def svc = newService()
        def user = new com.sboxmarket.model.SteamUser(mutedEmailKinds: '  AUCTIONS , , FOLLOWS ')

        expect:
        svc.isBucketMuted(user, 'AUCTIONS')
        svc.isBucketMuted(user, 'FOLLOWS')
    }

    def "isBucketMuted returns false for unknown buckets (fails open)"() {
        given:
        def svc = newService()
        // Even if someone crams a nonsense value into the DB somehow, the
        // service should not silently suppress an unknown new bucket — we
        // never want a future email kind to be invisibly dropped.
        def user = new com.sboxmarket.model.SteamUser(mutedEmailKinds: 'TRADES,MYSTERY_BUCKET')

        expect:
        !svc.isBucketMuted(user, 'MYSTERY_BUCKET')
        svc.isBucketMuted(user, 'TRADES')
    }

    def "isBucketMuted short-circuits on null/empty user or bucket"() {
        given:
        def svc = newService()

        expect:
        !svc.isBucketMuted(null, 'TRADES')
        !svc.isBucketMuted(new com.sboxmarket.model.SteamUser(mutedEmailKinds: null), 'TRADES')
        !svc.isBucketMuted(new com.sboxmarket.model.SteamUser(mutedEmailKinds: ''), 'TRADES')
        !svc.isBucketMuted(new com.sboxmarket.model.SteamUser(mutedEmailKinds: 'TRADES'), null)
    }

    def "MUTABLE_EMAIL_BUCKETS contains the documented buckets"() {
        // Pin the contract so adding a new bucket has to go through this
        // spec — otherwise the frontend's label map can drift from what
        // the server actually honours.
        expect:
        EmailService.MUTABLE_EMAIL_BUCKETS == ['TRADES','AUCTIONS','WATCHLIST','FOLLOWS','MATCHES'].toSet()
    }

    // ── canSendTo / canSendSecurityTo (batches 621/622/623) ─────────

    def "canSendTo returns true only for a fully-opted-in user"() {
        given:
        def svc = newService()
        def user = new com.sboxmarket.model.SteamUser(
            email: 'alice@example.com',
            emailVerified: true,
            emailNotificationsEnabled: true,
            mutedEmailKinds: null
        )

        expect:
        svc.canSendTo(user, 'TRADES')
        svc.canSendTo(user, 'AUCTIONS')
    }

    def "canSendTo closes the gate on every unhappy-path attribute"() {
        given:
        def svc = newService()

        expect:
        !svc.canSendTo(null, 'TRADES')
        !svc.canSendTo(new com.sboxmarket.model.SteamUser(email: null,                          emailVerified: true,  emailNotificationsEnabled: true), 'TRADES')
        !svc.canSendTo(new com.sboxmarket.model.SteamUser(email: '',                            emailVerified: true,  emailNotificationsEnabled: true), 'TRADES')
        !svc.canSendTo(new com.sboxmarket.model.SteamUser(email: 'a@x.test', emailVerified: false, emailNotificationsEnabled: true), 'TRADES')
        !svc.canSendTo(new com.sboxmarket.model.SteamUser(email: 'a@x.test', emailVerified: true,  emailNotificationsEnabled: false), 'TRADES')
        !svc.canSendTo(new com.sboxmarket.model.SteamUser(email: 'a@x.test', emailVerified: true,  emailNotificationsEnabled: true, mutedEmailKinds: 'TRADES'), 'TRADES')
    }

    def "canSendSecurityTo ignores emailNotificationsEnabled and bucket mute"() {
        given:
        def svc = newService()
        // User has disabled notifications AND muted every bucket — a
        // security alert must still fire. This is the whole reason the
        // helper exists.
        def user = new com.sboxmarket.model.SteamUser(
            email: 'alice@example.com',
            emailVerified: true,
            emailNotificationsEnabled: false,
            mutedEmailKinds: 'TRADES,AUCTIONS,WATCHLIST,FOLLOWS,MATCHES'
        )

        expect:
        svc.canSendSecurityTo(user)
    }

    def "canSendSecurityTo requires a verified email address"() {
        given:
        def svc = newService()

        expect:
        !svc.canSendSecurityTo(null)
        !svc.canSendSecurityTo(new com.sboxmarket.model.SteamUser(email: null, emailVerified: true))
        !svc.canSendSecurityTo(new com.sboxmarket.model.SteamUser(email: '', emailVerified: true))
        !svc.canSendSecurityTo(new com.sboxmarket.model.SteamUser(email: 'a@x.test', emailVerified: false))
        !svc.canSendSecurityTo(new com.sboxmarket.model.SteamUser(email: 'a@x.test', emailVerified: null))
    }

    // ── backfill coverage for security-alert send methods (batch 629) ──

    def "send2faDisabled flags the 'security alert' subject line"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.send2faDisabled('alice@example.com', 'Alice')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('security alert') &&
            f.subject.contains('2FA') &&
            f.text.contains('Change your Steam password')
        })
    }

    def "sendEmailChanged is sent to the OLD verified address, not the new one"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendEmailChanged('old@example.com', 'Alice', 'new@example.com')
        svc.awaitSmtpForTests()

        then:
        // Critical security property: the alert goes to the previous
        // recipient so an account-takeover attempt (attacker swapped
        // the email) is visible to the real owner.
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['old@example.com'] &&
            f.text.contains('new@example.com')
        })
    }

    def "sendRefundIssued surfaces the amount + new balance"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendRefundIssued('alice@example.com', 'Alice',
            new BigDecimal('25.00'), new BigDecimal('130.00'))
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('refund') &&
            f.text.contains('25.00') &&
            f.text.contains('130.00')
        })
    }

    def "sendSupportReply embeds the ticket number + reply snippet"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendSupportReply('alice@example.com', 'Alice', 42L,
            'Withdrawal stuck', 'We refunded the pending row.')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.contains('#42') &&
            f.subject.contains('Withdrawal stuck') &&
            f.text.contains('We refunded the pending row') &&
            // Deep-links the ticket itself, like the bell entry does;
            // bare /support landed on the ticket list.
            f.text.contains('http://localhost:8080/support?ticket=42\n')
        })
    }

    def "sendSupportReply short-circuits when ticketId is null"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendSupportReply('alice@example.com', 'Alice', null, 'Subject', 'Body')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    // ── recent batches (567/571/572/573/574/575/584) ─────────────────

    def "sendTradeOpened composes the new-sale subject + body (batch 564)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeOpened('bob@example.com', 'Bob', 'Wizard Hat', 'Alice', new BigDecimal('50.00'), 42L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['bob@example.com'] &&
            f.subject.contains('Wizard Hat') &&
            f.text.contains('Alice') &&
            f.text.contains('50.00') &&
            f.text.contains('You receive $49.00 (USD) after the 2% fee')
        })
    }

    def "the new-sale email names the automatic payout, unless our bot delivers"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        svc.autoReleaseDays = days

        when:
        svc.sendTradeOpened('bob@example.com', 'Bob', 'Wizard Hat', 'Alice', 50.00G, 42L, 3L, botHeld)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg ->
            def text = fields(msg).text.replaceAll(/\s+/, ' ')
            text.contains("or ${expected} pass after you mark it sent: then you're paid automatically") == !botHeld
        })

        where:
        days | botHeld | expected
        8L   | false   | '8 days'
        1L   | false   | '1 day'
        8L   | true    | '8 days'
    }

    def "the staff-release email tells the buyer who has the money and what is not certain"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeReleasedByStaff('al@example.com', 'Al', 'Wizard Hat', 50.00G, 7L, note, covered)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg ->
            def f = fields(msg)
            def text = f.text.replaceAll(/\s+/, ' ')
            f.subject == 'Staff decided for the seller · Wizard Hat · trade #7' &&
                text.contains('released $50.00 (USD) from escrow to the seller') &&
                text.contains('a refund is not certain') && text.contains('/support') &&
                text.contains('that refund is taken back') == covered &&
                text.contains('Staff note: Seen on Steam') == (note != null)
        })

        where:
        note            | covered
        'Seen on Steam' | true
        null            | false
    }

    def "the dispute email says the automatic refund stopped only for an item not sent"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeDisputed('al@example.com', 'Al', 'Wizard Hat', 'SELLER', 'No answer', 7L, unsent)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg ->
            fields(msg).text.contains('the automatic refund is stopped until staff decide') == unsent
        })

        where:
        unsent << [true, false]
    }

    def "sendTradeOpened quotes the seller response window it is given"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeOpened('bob@example.com', 'Bob', 'Wizard Hat', 'Alice', new BigDecimal('50.00'), 42L, days)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> fields(msg).text.contains(expected) })

        where:
        days | expected
        3L   | "doesn't respond within 3 days, so"
        5L   | "doesn't respond within 5 days, so"
        1L   | "doesn't respond within 1 day, so"
    }

    def "sendSaleCompleted only claims a buyer confirmation when there was one"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        String text = null

        when:
        svc.sendSaleCompleted('seller@example.com', 'Sam', 'Wizard Hat',
            new BigDecimal('49.00'), '/wallet', days, confirmed)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send(_) >> { MimeMessage msg -> text = fields(msg).text }
        text.contains(opening)
        text.contains('been released from escrow')
        text.contains('the date is in your wallet under Withdraw')
        text.contains('confirmed receipt') == (days == null && confirmed)
        !text.contains('business days')

        where:
        days | confirmed | opening
        null | true      | 'The buyer confirmed receipt of Wizard Hat and funds have'
        8L   | true      | "The buyer's 8-day window to confirm or dispute Wizard Hat ended, so funds have"
        null | false     | 'Your sale of Wizard Hat is complete, so funds have'
    }

    def "sendPurchaseReceipt surfaces the price + seller name (batch 571)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendPurchaseReceipt('alice@example.com', 'Alice', 'Wizard Hat', 'Bob', new BigDecimal('50.00'), 7L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('purchase') &&
            f.text.contains('Bob') &&
            f.text.contains('50.00')
        })
    }

    def "sendPurchaseReceipt quotes trade.seller-response-days, not a fixed 3"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        svc.sellerResponseDays = days

        when:
        svc.sendPurchaseReceipt('alice@example.com', 'Alice', 'Wizard Hat', 'Bob', new BigDecimal('50.00'), 7L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> fields(msg).text.contains(expected) })

        where:
        days | expected
        3L   | "doesn't respond within 3 days, the trade"
        5L   | "doesn't respond within 5 days, the trade"
        1L   | "doesn't respond within 1 day, the trade"
    }

    def "sendTradeDisputed surfaces the filer role + reason snippet (batch 567)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeDisputed('bob@example.com', 'Bob', 'Wizard Hat',
            'BUYER', 'Item not received', 42L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['bob@example.com'] &&
            f.subject.toLowerCase().contains('dispute') &&
            f.text.toLowerCase().contains('buyer') &&
            f.text.contains('Item not received')
        })
    }

    def "sendTwoFactorReset is a security-alert subject (batch 575)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTwoFactorReset('alice@example.com', 'Alice', 'Lost phone')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('security') &&
            f.subject.contains('2FA') &&
            f.text.contains('Lost phone')
        })
    }

    def "sendWalletFrozen flags the security alert with the reason (batch 584)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendWalletFrozen('alice@example.com', 'Alice', 'Suspicious chargeback pattern')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('frozen') &&
            f.text.contains('Suspicious chargeback pattern')
        })
    }

    def "sendWalletUnfrozen fires the good-news email (batch 584)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendWalletUnfrozen('alice@example.com', 'Alice')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.contains('unfrozen')
        })
    }

    def "sendOfferReceived surfaces buyer name + offer amount + asking price (batch 590)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferReceived('sally@example.com', 'Sally', 'Alice',
            'Wizard Hat', new BigDecimal('42.50'), new BigDecimal('50.00'),
            'fast pay, ready now')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['sally@example.com'] &&
            f.subject.contains('42.50') &&
            f.subject.contains('Wizard Hat') &&
            f.text.contains('Alice') &&
            f.text.contains('42.50') &&
            f.text.contains('50.00') &&
            f.text.contains('fast pay, ready now')
        })
    }

    def "sendOfferReceived omits the note block when buyer supplied no message (batch 590)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferReceived('sally@example.com', 'Sally', 'Alice',
            'Wizard Hat', new BigDecimal('42.50'), new BigDecimal('50.00'), null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['sally@example.com'] &&
            !f.text.toLowerCase().contains("buyer's note")
        })
    }

    def "sendOfferCountered surfaces the buyer's + seller's amounts (batch 591)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferCountered('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('25'), new BigDecimal('40'), 'final')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.contains('40') &&
            f.subject.contains('Wizard Hat') &&
            f.text.contains('25') &&
            f.text.contains('40') &&
            f.text.contains('final')
        })
    }

    def "offer emails to the buyer link the Outgoing tab, where their offer lives"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferCountered('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('25'), new BigDecimal('40'), null)
        svc.sendOfferRejected('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('30'), null)
        svc.awaitSmtpForTests()

        then:
        // /offers opens the Incoming tab (offers on your own listings), so
        // the buyer landed on a list without the counter or decline.
        2 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('http://localhost:8080/offers/outgoing')
        })
    }

    def "sendOfferRejected flags the decline and includes the seller reply (batch 591)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferRejected('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('30'), 'Firm at asking price')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('declined') &&
            f.text.contains('30') &&
            f.text.contains('Firm at asking price')
        })
    }

    def "sendOfferRejected links the item page it tells the buyer to head back to"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferRejected('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('30'), null, 42L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('head back to the listing') &&
            f.text.contains('/item/42') &&
            !f.text.contains('/offers')
        })
    }

    def "sendOfferRejected without an item id points at the Offers page and says so"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferRejected('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('30'), null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('your Offers page links back to the listing') &&
            f.text.contains('/offers') &&
            !f.text.contains('head back to the listing')
        })
    }

    def "sendOfferReceived says a counter-offer restarts the 7-day clock"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferReceived('sally@example.com', 'Sally', 'Alice',
            'Wizard Hat', new BigDecimal('30'), new BigDecimal('50'), null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            !f.text.contains('without the offer expiring') &&
            f.text.replaceAll(/\s+/, ' ').contains('A counter-offer restarts the 7-day clock.')
        })
    }

    def "sendAuctionExpired surfaces the reason + relist CTA (batch 607)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionExpired('alice@example.com', 'Alice', 'Wizard Hat',
            'No bids were placed before the timer ran out.', 42L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('ended without a sale') &&
            f.subject.contains('Wizard Hat') &&
            f.text.contains('No bids were placed') &&
            f.text.contains('/sell')
        })
    }

    def "sendNewSignIn surfaces the IP + device + revoke CTA (batch 606)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendNewSignIn('alice@example.com', 'Alice', '203.0.113.42',
            'Mozilla/5.0 (Windows NT 10.0)')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('security') &&
            f.subject.contains('sign-in') &&
            f.text.contains('203.0.113.42') &&
            f.text.contains('Mozilla/5.0') &&
            f.text.contains('Sign out everywhere')
        })
    }

    def "sendTradeAutoReleased surfaces item name + dispute CTA (batch 601)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeAutoReleased('alice@example.com', 'Alice', 'Wizard Hat', 42L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('auto-verified') &&
            f.subject.contains('Wizard Hat') &&
            f.text.contains('8 days') &&
            f.text.contains('/profile?tab=trades')
        })
    }

    def "sendBuyOrderExpired surfaces item name + cap (batch 596)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendBuyOrderExpired('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('50'), '/item/42')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to ==['alice@example.com'] &&
            f.subject.toLowerCase().contains('expired') &&
            f.subject.contains('Wizard Hat') &&
            f.text.contains('30 days') &&
            f.text.contains('50') &&
            f.text.contains('/item/42') &&
            // Buy orders never hold money, so the email must not claim
            // a wallet hold was released.
            !f.text.toLowerCase().contains('hold')
        })
    }

    def "sendAuctionWon states the seller's real send window, not the 8-day auto-release"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionWon('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('12.00'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('3 days to send') &&
            f.text.contains('refunded in full') &&
            !f.text.contains('8 days')
        })
    }

    def "sendAuctionWon follows trade.seller-response-days"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        svc.sellerResponseDays = 5

        when:
        svc.sendAuctionWon('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('12.00'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> fields(msg).text.contains('5 days to send') })
    }

    def "sendAuctionWon for SkinBox's own stock names no seller and no send window"() {
        given: 'an auction of a listing with no seller, which opens no trade'
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionWon('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('12.00'), '/item/1', false)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains("SkinBox's own stock, so there is no seller to wait on") &&
            f.text.contains('is in your Platform Inventory now') && f.text.contains('/sell?source=internal') &&
            !f.text.contains('Trades') &&
            !f.text.contains('seller has been notified') &&
            !f.text.contains('days to send')
        })
    }

    def "sendAuctionWon with a seller keeps the send window"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionWon('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('12.00'), '/item/1', true)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('seller has been notified') && f.text.contains('3 days to send') &&
            !f.text.contains('own stock')
        })
    }

    def "ops alerts get a staff footer, not the unsubscribe and help lines that do not stop them"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.send('admin@example.com', '[SkinBox ops] Bot offline', 'It is down.', EmailService.OPS_ALERT_KIND)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('Staff alert. To stop these, turn off ops.alerts.email-enabled on the server') &&
            !f.text.contains('One-click unsubscribe') &&
            !f.text.contains('Need help? Reply') &&
            !f.text.contains('Manage your email preferences') &&
            f.listUnsub == ''
        })
    }

    def "an ordinary ungated email keeps the generic footer"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.send('user@example.com', 'Hello', 'Body.')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('Need help? Reply') && !f.text.contains('Staff alert')
        })
    }

    def "trade timing emails quote the configured windows, not hard-coded days"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        svc.sellerResponseDays = 4
        svc.autoReleaseDays = 6

        when:
        svc.sendOfferAccepted('a@example.com', 'A', 'Wizard Hat', new BigDecimal('5.00'), 7L)
        svc.sendTradeSent('b@example.com', 'B', 'Wizard Hat', 'Bob', 7L)
        svc.sendTradeAutoReleased('c@example.com', 'C', 'Wizard Hat', 7L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['a@example.com'] && f.text.contains('within 4 days') && !f.text.contains('3 days') })
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['b@example.com'] && f.text.contains('6 days after it was marked sent') && !f.text.contains('8 days') })
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['c@example.com'] && f.text.contains('waited 6 days for you to confirm') &&
            !f.text.contains("haven't heard from you") })
    }

    def "the suspension email says the account is read-only, not that sign-in is blocked"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAccountBanned('a@example.com', 'A', 'spam', null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('You can still sign in, but your account is read-only') &&
            f.text.contains('cancelled and refunded') &&
            !f.text.contains("can't sign in") && !f.text.contains('rolled back')
        })
    }

    def "the withdrawal-approved email quotes no settlement time"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendWithdrawalApproved('a@example.com', 'A', new BigDecimal('20.00'), 'tr_1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            !f.text.contains('business day') && f.text.contains('Wallet → History')
        })
    }

    // ── plain-text / no-HTML-injection (the email-XSS property) ───────
    //
    // Every SkinBox email is built as plain text — send() calls
    // helper.setText(body, false). That `false` is the load-bearing
    // anti-XSS control: a user-supplied display name / item name /
    // dispute note that contains `<script>` is delivered verbatim and
    // the recipient's mail client renders it as literal text, never as
    // markup. These tests pin that contract so a future change to an
    // HTML body can't silently land without also adding escaping.

    def "emails are sent as text/plain, never text/html"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendVerification('user@example.com', 'tok')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            // MimeMessageHelper.setText(text, false) yields a text/plain
            // part; an accidental switch to setText(text, true) would
            // make this read text/html and the assertion would fail.
            f.contentType.toLowerCase().startsWith('text/plain') &&
            !f.contentType.toLowerCase().contains('text/html')
        })
    }

    def "a script-tag display name is delivered verbatim (no HTML to escape, no corruption)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        def evil = '<script>alert(1)</script>'

        when:
        svc.sendAuctionWon('user@example.com', evil, 'Wizard Hat',
            new BigDecimal('12.00'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            // Body stays text/plain, so the angle brackets are literal
            // characters in the recipient's client — they must NOT be
            // HTML-entity-escaped (that would corrupt a plain-text body
            // into showing `&lt;script&gt;`) and must NOT be stripped.
            f.contentType.toLowerCase().startsWith('text/plain') &&
            f.text.contains(evil) &&
            !f.text.contains('&lt;') &&
            !f.text.contains('&amp;')
        })
    }

    def "user-supplied item name + dispute note pass through unmodified"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        def itemName = 'AK-47 | <b>Redline</b>'
        def note = 'seller said "ship it" & never did — <img src=x>'

        when:
        svc.sendTradeDisputed('bob@example.com', 'Bob', itemName,
            'BUYER', note, 7L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.contentType.toLowerCase().startsWith('text/plain') &&
            f.subject.contains(itemName) &&
            f.text.contains(note)
        })
    }

    // ── exception isolation (a mail failure must not break the caller) ─

    def "a security-alert send swallows an SMTP failure"() {
        given:
        mailSender.send(_) >> { throw new RuntimeException('relay timeout') }
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendWalletFrozen('user@example.com', 'Alice', 'fraud review')
        svc.awaitSmtpForTests()

        then:
        // The async worker logs + swallows; nothing propagates to the
        // caller that triggered the security alert.
        noExceptionThrown()
    }

    def "a transactional send swallows an SMTP failure"() {
        given:
        mailSender.send(_) >> { throw new IllegalStateException('mailbox full') }
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendSaleCompleted('seller@example.com', 'Sam', 'Wizard Hat',
            new BigDecimal('48.00'), '/wallet')
        svc.awaitSmtpForTests()

        then:
        noExceptionThrown()
    }

    def "createMimeMessage blowing up does not break the caller"() {
        given:
        // Some JavaMailSender configs touch the session eagerly; if that
        // throws, the failure happens inside the async worker's try block
        // and must still be swallowed.
        def boomSender = Mock(JavaMailSender)
        boomSender.createMimeMessage() >> { throw new RuntimeException('no mail session') }
        def svc = new EmailService(
            mailSender: boomSender, smtpHost: 'smtp.example.com',
            fromAddress: 'no-reply@skinbox.local', fromName: 'SkinBox',
            publicUrl: 'http://localhost:8080')
        svc.init()

        when:
        svc.sendVerification('user@example.com', 'tok')
        svc.awaitSmtpForTests()

        then:
        noExceptionThrown()
    }

    // ── reply-to + footer + unsubscribe wiring ────────────────────────

    def "every email carries the support reply-to address"() {
        given:
        // newService() stubs createMimeMessage() — required now that
        // send() builds a MimeMessage — and supplies a non-Spring
        // unsubscribeSecret so the footer/header HMAC path doesn't abort.
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             replyToAddress: 'support@skinbox.market')

        when:
        svc.sendVerification('user@example.com', 'tok')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg ->
            // A real Reply-To header is set — and it differs from the
            // no-reply From, which is the whole point of the field.
            (msg.getHeader('Reply-To') ?: []).join(' ').contains('support@skinbox.market') &&
            fields(msg).from == 'SkinBox <no-reply@skinbox.local>'
        })
    }

    def "a blank reply-to config does not break the send and sets no Reply-To header"() {
        given:
        // Pass replyToAddress: '' explicitly — newService() only defaults
        // it when the key is absent, so this exercises the blank-config
        // branch (helper.setReplyTo is skipped, no Reply-To header).
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             replyToAddress: '')

        when:
        svc.sendVerification('user@example.com', 'tok')
        svc.awaitSmtpForTests()

        then:
        // No explicit Reply-To header written (getReplyTo() would fall
        // back to From per the JavaMail contract, so assert on the raw
        // header instead), but the email still goes out fine.
        1 * mailSender.send({ MimeMessage msg ->
            fields(msg).to == ['user@example.com'] &&
            (msg.getHeader('Reply-To') == null)
        })
    }

    def "the footer is attached to every email; an ungated email gets no List-Unsubscribe header"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             publicUrl: 'https://skinbox.example')

        when:
        svc.sendVerification('user@example.com', 'tok')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('Manage your email preferences') &&
            // The email switches live on Profile → Personal Info, not /settings.
            f.text.contains('/profile/personal') &&
            // Preferences do not stop account or security mail, so no link.
            !f.text.contains('/api/unsubscribe') &&
            // Anti-phishing line, on every email.
            f.text.contains('SkinBox will never ask for your Steam password, Steam Guard code or Web API key.') &&
            !f.text.contains('kind=') &&
            // No bucket → no RFC-8058 header: a one-click tap would have
            // switched off every notification email.
            msg.getHeader('List-Unsubscribe') == null &&
            msg.getHeader('List-Unsubscribe-Post') == null
        })
    }

    def "sign-in, email-change and two-step emails carry no unsubscribe link"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             publicUrl: 'https://skinbox.example')
        def texts = []

        when:
        svc.sendNewSignIn('user@example.com', 'U', '1.2.3.4', 'Some device')
        svc.sendEmailChanged('user@example.com', 'U', 'new@example.com')
        svc.send2faDisabled('user@example.com', 'U')
        svc.sendTwoFactorReset('user@example.com', 'U', null)
        svc.sendEmailAlreadyLinked('user@example.com')
        svc.awaitSmtpForTests()

        then:
        5 * mailSender.send(_ as MimeMessage) >> { MimeMessage msg -> texts << fields(msg).text }
        texts.every { !it.toLowerCase().contains('unsubscribe') }
    }

    def "a WATCHLIST email's List-Unsubscribe header and footer URL carry kind=WATCHLIST, with no mailto"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             publicUrl: 'https://skinbox.example')
        def expected = "https://skinbox.example/api/unsubscribe?email=user%40example.com&t=" +
                       svc.unsubscribeToken('user@example.com') + "&kind=WATCHLIST"

        when:
        svc.sendPriceDrop('User@Example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('20.00'), new BigDecimal('25.00'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            msg.getHeader('List-Unsubscribe') as List == ["<${expected}>".toString()] &&
            !f.listUnsub.contains('mailto') &&
            msg.getHeader('List-Unsubscribe-Post') as List == ['List-Unsubscribe=One-Click'] &&
            f.text.contains("One-click unsubscribe: ${expected}\n") &&
            f.text.contains('SkinBox will never ask for your Steam password, Steam Guard code or Web API key.')
        })
    }

    def "every gated template is sent under the bucket of its canSendTo gate"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             publicUrl: 'https://skinbox.example')
        def headers = []
        mailSender.send(_ as MimeMessage) >> { MimeMessage m ->
            headers << ((m.getHeader('List-Unsubscribe') ?: [null]) as List)[0]
        }

        when:
        sender.call(svc)
        svc.awaitSmtpForTests()

        then:
        headers.size() == 1
        headers[0] != null
        headers[0].endsWith("&kind=${bucket}>")

        where:
        bucket      | sender
        'WATCHLIST' | { EmailService s -> s.sendPriceDrop('u@x.com', 'A', 'Hat', 1.0G, 2.0G, '/item/1') }
        'FOLLOWS'   | { EmailService s -> s.sendNewListingFromSeller('u@x.com', 'A', 'Bob', 'Hat', 1.0G, '/item/1') }
        'MATCHES'   | { EmailService s -> s.sendSavedSearchMatch('u@x.com', 'A', 'Hats', 'Hat', 1.0G, '/item/1') }
        'MATCHES'   | { EmailService s -> s.sendBuyOrderOnYourItem('u@x.com', 'A', 'Hat', 1.0G, '/item/1') }
        'MATCHES'   | { EmailService s -> s.sendListingUndercut('u@x.com', 'A', 'Hat', 1.0G, '/item/1') }
        'AUCTIONS'  | { EmailService s -> s.sendAuctionOutbid('u@x.com', 'A', 'Hat', 1.0G, '/item/1') }
        'TRADES'    | { EmailService s -> s.sendTradeCancelled('u@x.com', 'A', 'Hat', 'timeout', 'buyer', 5L) }
    }

    def "the seller market-alert emails are short, link the item and never name the other party"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             publicUrl: 'https://skinbox.example')
        def sent = []
        mailSender.send(_ as MimeMessage) >> { MimeMessage m -> sent << fields(m) }

        when:
        svc.sendBuyOrderOnYourItem('s@x.com', 'Sam', 'Red Cap', new BigDecimal('10.00'), '/item/7')
        svc.sendListingUndercut('s@x.com', 'Sam', 'Red Cap', new BigDecimal('8.50'), '/item/7')
        svc.awaitSmtpForTests()

        then:
        sent.size() == 2
        with(sent.find { it.subject.startsWith('A buyer wants') }) {
            subject == 'A buyer wants Red Cap at $10.00'
            text.contains('Hi Sam,')
            text.contains('$10.00 (USD)')
            text.contains('https://skinbox.example/item/7')
            text.contains('at most one of these per item per day')
        }
        with(sent.find { it.subject.startsWith('A cheaper') }) {
            subject == 'A cheaper Red Cap just went on sale'
            text.contains('$8.50 (USD), below your price')
            text.contains('https://skinbox.example/item/7')
        }
    }

    def "the seller market-alert emails skip a missing price or address"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendBuyOrderOnYourItem('s@x.com', 'Sam', 'Red Cap', null, '/item/7')
        svc.sendListingUndercut(null, 'Sam', 'Red Cap', 1.0G, '/item/7')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "a security alert has no List-Unsubscribe header"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com',
                             publicUrl: 'https://skinbox.example')

        when:
        svc.sendNewSignIn('user@example.com', 'Alice', '1.2.3.4', 'Firefox')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg ->
            msg.getHeader('List-Unsubscribe') == null &&
            msg.getHeader('List-Unsubscribe-Post') == null &&
            fields(msg).subject.contains('Security alert')
        })
    }

    // ── currency formatting + null-safety on money methods ────────────

    def "usd() formats to two decimals with the (USD) suffix"() {
        expect:
        EmailService.usd(new BigDecimal('5'))      == '$5.00 (USD)'
        EmailService.usd(new BigDecimal('5.1'))    == '$5.10 (USD)'
        EmailService.usd(new BigDecimal('5.125'))  == '$5.13 (USD)'   // HALF_UP
        EmailService.usd(new BigDecimal('0'))      == '$0.00 (USD)'
    }

    def "usd() treats a null amount as zero rather than throwing"() {
        expect:
        EmailService.usd(null) == '$0.00 (USD)'
    }

    def "sendWithdrawalApproved short-circuits on a null amount"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendWithdrawalApproved('user@example.com', 'Alice', null, 'ref-1')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendWithdrawalRejected short-circuits on a null amount"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendWithdrawalRejected('user@example.com', 'Alice', null, 'reason')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendWithdrawalApproved surfaces the amount + payout reference"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendWithdrawalApproved('user@example.com', 'Alice',
            new BigDecimal('75.00'), 'PO-9931')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['user@example.com'] &&
            f.subject.toLowerCase().contains('approved') &&
            f.text.contains('75.00') &&
            f.text.contains('PO-9931')
        })
    }

    // ── null displayName / itemName fall back to safe defaults ────────

    def "a null displayName renders as 'there' instead of the literal null"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionWon('user@example.com', null, 'Wizard Hat',
            new BigDecimal('10.00'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('Hi there,') &&
            !f.text.contains('Hi null,')
        })
    }

    def "a null itemName falls back without printing 'null' in the body"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionWon('user@example.com', 'Alice', null,
            new BigDecimal('10.00'), null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['user@example.com'] &&
            !f.text.contains('won the auction for null')
        })
    }

    def "sendPriceDrop switches to restock wording when the target is the sentinel"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendPriceDrop('user@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('20.00'), new BigDecimal('99999'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.subject.startsWith('Restock') &&
            f.text.contains('back in stock') &&
            // must NOT leak the sentinel target as a literal price
            !f.text.contains('99999')
        })
    }

    def "sendPriceDrop short-circuits when itemName is null"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendPriceDrop('user@example.com', 'Alice', null,
            new BigDecimal('20.00'), new BigDecimal('10.00'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendAuctionExpired tolerates a null reason"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionExpired('user@example.com', 'Alice', 'Wizard Hat', null, 9L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['user@example.com'] &&
            f.text.contains('No valid winning bid was recorded')
        })
    }

    // ── unsubscribe HMAC token round-trip ─────────────────────────
    //
    // UnsubscribeControllerSpec mocks EmailService, so the real HMAC
    // token logic is only exercised here. These pin: determinism,
    // verification, tamper-rejection, and that the secret is part of
    // the MAC (rotating it invalidates outstanding links).

    def "unsubscribeToken is deterministic for the same email"() {
        given:
        def svc = newService()

        expect:
        svc.unsubscribeToken('alice@example.com') == svc.unsubscribeToken('alice@example.com')
        svc.unsubscribeToken('alice@example.com') != null
    }

    def "unsubscribeToken differs per email address"() {
        given:
        def svc = newService()

        expect:
        svc.unsubscribeToken('alice@example.com') != svc.unsubscribeToken('bob@example.com')
    }

    def "verifyUnsubscribeToken accepts a freshly minted token and rejects a tampered one"() {
        given:
        def svc = newService()
        def tok = svc.unsubscribeToken('alice@example.com')

        expect:
        svc.verifyUnsubscribeToken('alice@example.com', tok)
        // Wrong email for this token.
        !svc.verifyUnsubscribeToken('mallory@example.com', tok)
        // Mutated token.
        !svc.verifyUnsubscribeToken('alice@example.com', tok + 'x')
        // Null / empty inputs never throw, always false.
        !svc.verifyUnsubscribeToken(null, tok)
        !svc.verifyUnsubscribeToken('alice@example.com', null)
        !svc.verifyUnsubscribeToken('alice@example.com', '')
    }

    def "unsubscribeToken short-circuits to null for a null/empty email"() {
        given:
        def svc = newService()

        expect:
        svc.unsubscribeToken(null) == null
        svc.unsubscribeToken('') == null
    }

    def "a token minted under one secret does not validate under a rotated secret"() {
        given:
        def svcOld = newService(unsubscribeSecret: 'secret-A')
        def svcNew = newService(unsubscribeSecret: 'secret-B')
        def tok = svcOld.unsubscribeToken('alice@example.com')

        expect:
        // Same secret validates.
        svcOld.verifyUnsubscribeToken('alice@example.com', tok)
        // Rotated secret invalidates every outstanding link — the
        // documented revocation mechanism.
        !svcNew.verifyUnsubscribeToken('alice@example.com', tok)
    }

    // ── backfill coverage for untested template methods ───────────

    def "sendTradeUrlChanged flags the security alert and shows the new URL"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeUrlChanged('alice@example.com', 'Alice',
            'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.subject.toLowerCase().contains('trade url') &&
            f.text.contains('partner=1') &&
            f.text.contains('Change your Steam password')
        })
    }

    def "sendTradeUrlChanged switches wording when the URL was removed"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeUrlChanged('alice@example.com', 'Alice', null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.text.toLowerCase().contains('removed') &&
            // Must NOT print the literal 'null' for the missing URL.
            !f.text.contains('null')
        })
    }

    def "sendAccountBanned surfaces the reason and an optional appeal URL"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAccountBanned('alice@example.com', 'Alice',
            'Chargeback fraud', 'https://skinbox.market/appeal')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.subject.toLowerCase().contains('suspended') &&
            f.text.contains('Chargeback fraud') &&
            f.text.contains('https://skinbox.market/appeal')
        })
    }

    def "sendAccountBanned falls back to a default reason and omits the appeal URL clause"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAccountBanned('alice@example.com', 'Alice', null, null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.text.contains('Policy violation') &&
            !f.text.contains('null')
        })
    }

    def "sendApiKeyMinted distinguishes a read-only key from a full-access key"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendApiKeyMinted('alice@example.com', 'Alice', 'CI bot', 'RO', 'sk_live_ab')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.subject.contains('read-only') &&
            f.text.contains('CI bot') &&
            f.text.contains('sk_live_ab')
        })
    }

    def "sendApiKeyMinted reads as full-access when scope is RW"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendApiKeyMinted('alice@example.com', 'Alice', 'My key', 'RW', 'sk_live_zz')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.subject.contains('full access') &&
            f.text.contains('full access') &&
            // Personal Info has Disable 2FA and Enable 2FA, no "rotate" control.
            f.text.contains('disable 2FA and enable it again') &&
            !f.text.contains('Rotate your 2FA')
        })
    }

    def "sendChargebackOpened tolerates a null amount (renders a placeholder, no crash)"() {
        given:
        // sendChargebackOpened deliberately does NOT short-circuit on a
        // null amount — it null-coalesces to BigDecimal.ZERO, so the
        // body must render a '$0' placeholder rather than throw or print
        // the literal 'null'.
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendChargebackOpened('alice@example.com', 'Alice', null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.text.contains('$0 SkinBox') &&
            !f.text.contains('null')
        })
    }

    def "sendOfferAccepted surfaces the amount and the trade id"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferAccepted('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('33.00'), 88L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.subject.contains('#88') &&
            f.text.contains('33.00')
        })
    }

    def "sendOfferAccepted names what was charged when the price had dropped below the offer"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferAccepted('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('50.00'), 88L, new BigDecimal('40.00'))
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('Your $50.00 (USD) offer') && f.text.contains('$40.00 (USD) is now in escrow') &&
            f.text.contains('you paid the lower price')
        })
    }

    def "sendOfferAccepted short-circuits on a null amount"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendOfferAccepted('alice@example.com', 'Alice', 'Wizard Hat', null, 88L)
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendSavedSearchMatch embeds the preset name and short-circuits on a null preset"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendSavedSearchMatch('alice@example.com', 'Alice', 'cheap knives',
            'Karambit', new BigDecimal('120.00'), '/item/9')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.subject.contains('cheap knives') &&
            f.text.contains('Karambit')
        })

        when:
        svc.sendSavedSearchMatch('alice@example.com', 'Alice', null,
            'Karambit', new BigDecimal('120.00'), '/item/9')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendBuyOrderFilled tolerates null money fields without printing 'null'"() {
        given:
        // fillPrice + maxCap flow through usd(), which null-coalesces to
        // $0.00 — the body must never surface a literal 'null'.
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendBuyOrderFilled('alice@example.com', 'Alice', 'Wizard Hat', null, null, '/item/3')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.text.contains('0.00 (USD)') &&
            !f.text.contains('null')
        })
    }

    def "sendAuctionEnding pluralises the minute count correctly"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when: 'exactly one minute left — singular'
        svc.sendAuctionEnding('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('10.00'), 1L, '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('1 minute') &&
            !f.text.contains('1 minutes')
        })

        when: 'several minutes left — plural'
        svc.sendAuctionEnding('alice@example.com', 'Alice', 'Wizard Hat',
            new BigDecimal('10.00'), 5L, '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('5 minutes')
        })
    }

    def "sendTradeCancelled wording differs for buyer vs seller role"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when: 'buyer sees the refund message'
        svc.sendTradeCancelled('buyer@example.com', 'Bob', 'Wizard Hat',
            'Seller went silent', 'buyer', 5L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['buyer@example.com'] &&
            f.text.contains('refunded') &&
            f.text.contains('Seller went silent')
        })

        when: 'seller sees the relist message'
        svc.sendTradeCancelled('seller@example.com', 'Sam', 'Wizard Hat',
            null, 'seller', 5L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['seller@example.com'] &&
            f.text.contains('back in your Platform Inventory')
        })
    }

    def "buyer cancel email does not promise the full amount when a Trade Protection fee was kept"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeCancelled('buyer@example.com', 'Bob', 'Wizard Hat',
            'Cancelled by the buyer', 'buyer', 5L, new BigDecimal('0.50'), false)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('refunded the item price') &&
            f.text.contains('The Trade Protection fee of $0.50 (USD) is not refunded') &&
            !f.text.contains('full amount')
        })

        when: 'an unprotected buyer paid only the price, so the full amount is true'
        svc.sendTradeCancelled('buyer@example.com', 'Bob', 'Wizard Hat',
            'Cancelled by the buyer', 'buyer', 5L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('refunded the full amount') && !f.text.contains('Trade Protection')
        })
    }

    def "seller copy sends a Steam-sourced item to the Steam tab, not a Platform Inventory relist the bot refuses"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeCancelled('seller@example.com', 'Sam', 'Wizard Hat', null, 'seller', 5L, null, true)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('list it from the Steam tab') && !f.text.contains('Platform Inventory')
        })

        when:
        svc.sendAuctionExpired('seller@example.com', 'Sam', 'Wizard Hat', 'No bids.', 9L, true)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('Steam tab') && !f.text.contains('Platform Inventory')
        })

        when: 'a platform-held item keeps the Platform Inventory wording'
        svc.sendAuctionExpired('seller@example.com', 'Sam', 'Wizard Hat', 'No bids.', 9L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> fields(msg).text.contains('returned to your Platform Inventory') })
    }

    def "sendForceLogout is a non-opt-out security alert with the admin note"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendForceLogout('alice@example.com', 'Alice', 'Reported account')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['alice@example.com'] &&
            f.subject.toLowerCase().contains('security') &&
            f.text.contains('Reported account') &&
            f.text.contains('revoked')
        })
    }

    def "sendDeletionRequested + sendAccountUnbanned send without throwing"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendDeletionRequested('alice@example.com', 'Alice')
        svc.sendAccountUnbanned('alice@example.com', 'Alice')
        svc.awaitSmtpForTests()

        then:
        2 * mailSender.send(_)
        noExceptionThrown()
    }

    def "account emails say what really happened to keys, listings and money"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        def texts = [:].asSynchronized()
        mailSender.send(_ as MimeMessage) >> { MimeMessage m -> def f = fields(m); texts[f.to[0]] = f.text }

        when:
        svc.sendForceLogout('logout@example.com', 'Alice', null)
        svc.sendAccountUnbanned('unban@example.com', 'Alice')
        svc.sendDeletionRequested('delete@example.com', 'Alice')
        svc.sendTradeUrlChanged('url@example.com', 'Alice', null)
        svc.awaitSmtpForTests()

        then: 'staff sign-out also ends the API keys'
        texts['logout@example.com'].contains('revoked all of your API keys')
        and: 'the ban cancelled the listings, not the user'
        !texts['unban@example.com'].contains('you had cancelled')
        and: 'staff cannot finish a deletion while there is money in the wallet'
        texts['delete@example.com'].contains('/wallet/withdraw')
        and: 'nothing can be redirected to a URL that is gone'
        !texts['url@example.com'].contains('redirecting')
    }

    def "every backfilled template short-circuits on a null recipient"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeUrlChanged(null, 'Alice', 'url')
        svc.sendAccountBanned(null, 'Alice', 'reason', 'appeal')
        svc.sendApiKeyMinted(null, 'Alice', 'label', 'RO', 'prefix')
        svc.sendChargebackOpened(null, 'Alice', new BigDecimal('5'))
        svc.sendForceLogout(null, 'Alice', 'note')
        svc.sendTradeCancelled(null, 'Alice', 'item', 'reason', 'buyer', 1L)
        svc.sendBuyOrderFilled(null, 'Alice', 'item', new BigDecimal('1'), new BigDecimal('2'), '/item/1')
        svc.sendAuctionEnding(null, 'Alice', 'item', new BigDecimal('1'), 3L, '/item/1')
        svc.sendDeletionRequested(null, 'Alice')
        svc.sendAccountUnbanned(null, 'Alice')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    // ── Templates previously without coverage (audit gap) ─────────
    //
    // These four senders had no dedicated spec — added so a future
    // template refactor can't silently drop the subject line, the body
    // marker copy, or the null-recipient short-circuit on these
    // engagement / state-machine emails.

    def "sendAuctionOutbid carries the new top bid AND the listing URL in the body"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionOutbid('user@example.com', 'Alice',
            'AK-47 Redline', new BigDecimal('12.50'), '/item/42')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['user@example.com'] &&
            // Subject names the item so the auction is identifiable from the inbox list.
            f.subject.contains('AK-47 Redline') &&
            // Body must surface the new top bid in plain dollars so the user
            // can decide whether to re-bid without opening the listing.
            f.text.contains('$12.50') &&
            // The link to the listing must be present so the user can act in one click.
            f.text.contains('/item/42') &&
            // Only the leader's bid is ever raised, so an auto-bid that was
            // outbid has stopped: the mail must not say it may still act.
            f.text.contains('An auto-bid you set earlier on this auction has stopped.') &&
            !f.text.contains('re-raised')
        })
    }

    def "sendAuctionEnding calls a starting price a starting price, and states the real 30-second rule"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when: 'nobody has bid yet'
        svc.sendAuctionEnding('user@example.com', 'Alice', 'Skull Mask', new BigDecimal('2.00'), 6L, '/item/1', false)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('No bids yet. Starting bid: $2.00') &&
            !f.text.contains('top bid') && !f.text.contains('raise your bid') &&
            f.text.contains('moves the close to 30 seconds after that bid, up to 20 times')
        })

        when: 'there is a bid'
        svc.sendAuctionEnding('user@example.com', 'Alice', 'Skull Mask', new BigDecimal('5.00'), 6L, '/item/1')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> fields(msg).text.contains('Current top bid: $5.00') })
    }

    def "sendAuctionOutbid omits the URL clause when itemUrl is null but still sends"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionOutbid('user@example.com', 'Alice',
            'Skull Mask', new BigDecimal('5.00'), null)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.text.contains('$5.00') &&
            // The fall-through clause ends the sentence with a period
            // instead of leaking a bare ':' from a null URL.
            !f.text.contains('null') &&
            !f.text.contains(': /')
        })
    }

    def "sendAuctionOutbid short-circuits on null recipient"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendAuctionOutbid(null, 'Alice', 'Item', new BigDecimal('1'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendNewListingFromSeller includes seller name + item name in subject + body"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendNewListingFromSeller('follower@example.com', 'Alice',
            'NeonArc', 'Wizard Hat', new BigDecimal('3.50'), '/item/7')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['follower@example.com'] &&
            // Subject identifies BOTH the seller and the item — otherwise
            // "NeonArc just listed something" reads as spam and gets
            // auto-archived by power followers.
            f.subject.contains('NeonArc') &&
            f.subject.contains('Wizard Hat') &&
            f.text.contains('$3.50') &&
            // The unsubscribe nudge points the user at the right
            // affordance (the seller's stall page) instead of a vague
            // "go to settings" call to action.
            f.text.contains('stall page')
        })
    }

    def "sendNewListingFromSeller skips fanout when sellerName is null (caller guard)"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        // The caller side enforces sellerName non-null — this guard
        // documents that the email layer ALSO short-circuits so a
        // bad fanout invocation can't paste a literal "null just
        // listed Item Name" subject into a follower's inbox.
        svc.sendNewListingFromSeller('follower@example.com', 'Alice',
            null, 'Item', new BigDecimal('1'), '/item/1')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendTradeSent walks the buyer through the steamcommunity → confirm receipt flow"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeSent('buyer@example.com', 'Alice', 'Karambit Doppler',
            'BoneTender', 1234L)
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send({ MimeMessage msg -> def f = fields(msg)
            f.to == ['buyer@example.com'] &&
            f.subject.contains('Karambit Doppler') &&
            // The instructions must point at steamcommunity AND include
            // the "Confirm receipt" jargon so a confused buyer can pattern-
            // match it against the actual button on the trades page.
            f.text.contains('steamcommunity') &&
            f.text.contains('Confirm receipt') &&
            // The 8-day auto-release window is the load-bearing safety net —
            // dropping this copy means a buyer who delays accepting on
            // Steam thinks they've lost the money.
            f.text.contains('8 days') &&
            f.text.contains('BoneTender')
        })
    }

    def "send2faDisabled short-circuits on null recipient"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        // The two security alerts already covered (sendEmailChanged,
        // sendWalletFrozen) test their body shape; this round-trips the
        // null-recipient guard for the only security alert previously
        // uncovered for that case.
        svc.send2faDisabled(null, 'Alice')
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "sendTradeSent short-circuits on null recipient"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')

        when:
        svc.sendTradeSent(null, 'Alice', 'Item', 'Seller', 1L)
        svc.awaitSmtpForTests()

        then:
        0 * mailSender.send(_)
    }

    def "a bidder who could not be charged is told why, and that nothing was taken"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com', publicUrl: 'https://skinbox.market')
        String text = null

        when:
        svc.sendAuctionNotCharged('a@example.com', 'Alice', 'Wizard Hat', 42.00G, problem, '/item/12?listing=34')
        svc.awaitSmtpForTests()

        then:
        1 * mailSender.send(_) >> { MimeMessage msg -> text = fields(msg).text }
        text.contains("Reason: ${problem}")
        text.contains('$42.00 (USD)')
        text.contains('No money was taken')
        text.contains('https://skinbox.market/item/12?listing=34')
        text.contains('https://skinbox.market/wallet') == topUp
        text.contains('kind=AUCTIONS')

        where:
        problem                | topUp
        'insufficient balance' | true
        'wallet frozen'        | false
    }

    def "sale and purchase emails say what happens with a bot-held item and with house stock"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        def texts = []
        mailSender.send(_) >> { MimeMessage msg -> texts << fields(msg).text }

        when:
        svc.sendTradeOpened('a@example.com', 'A', 'Wizard Hat', 'Bob', 50.00G, 9L, 3L, true)
        svc.awaitSmtpForTests()
        svc.sendPurchaseReceipt('a@example.com', 'A', 'Wizard Hat', null, 50.00G, 34L, false)
        svc.awaitSmtpForTests()
        svc.sendBuyOrderFilled('a@example.com', 'A', 'Wizard Hat', 40.00G, 45.00G, null, false)
        svc.awaitSmtpForTests()

        then:
        texts[0].contains('nothing to send')
        !texts[0].contains('auto-cancel')
        texts[1..2].every { it.contains('Platform Inventory now') && !it.contains('trade offer') }
    }

    def "buyer emails for an item our bot holds say the bot sends it, not the seller"() {
        given:
        def svc = newService(mailSender: mailSender, smtpHost: 'smtp.example.com')
        def texts = []
        mailSender.send(_) >> { MimeMessage msg -> texts << fields(msg).text }

        when:
        svc.sendPurchaseReceipt('a@example.com', 'A', 'Wizard Hat', 'Bob', 50.00G, 34L, true, true)
        svc.awaitSmtpForTests()
        svc.sendBuyOrderFilled('a@example.com', 'A', 'Wizard Hat', 40.00G, 45.00G, null, true, true)
        svc.awaitSmtpForTests()
        svc.sendAuctionWon('a@example.com', 'A', 'Wizard Hat', 12.00G, '/item/1', true, true)
        svc.awaitSmtpForTests()
        svc.sendOfferAccepted('a@example.com', 'A', 'Wizard Hat', 5.00G, 7L, null, true)
        svc.awaitSmtpForTests()

        then:
        texts.size() == 4
        texts.every { it.contains('Our bot holds the item and sends you the Steam trade offer') }
        texts.every { it.contains('/profile?tab=trades') || it.contains('Profile → Trades') }
        texts.every { !(it =~ /(?i)seller (has been notified|sends|marks|doesn't)|within 3 days|3 days to send|Confirm receipt|refunded/) }
    }

    def "template line breaks are joined, lists, quotes and links are not"() {
        expect:
        EmailService.unwrap(body) == expected

        where:
        body                                                                             || expected
        'The buyer confirmed receipt of Wizard Hat and funds have\nbeen released.'       || 'The buyer confirmed receipt of Wizard Hat and funds have been released.'
        '  1. Open Profile, Personal and Sign out everywhere to revoke every\n     live session.\n  2. Next' || '  1. Open Profile, Personal and Sign out everywhere to revoke every live session.\n  2. Next'
        '> a quoted line that is long enough to look like a wrap\nnext'                   || '> a quoted line that is long enough to look like a wrap\nnext'
        'Follow the trade and answer the buyer from this page\nhttps://x.test/a'          || 'Follow the trade and answer the buyer from this page\nhttps://x.test/a'
        'Paid:  $40.00\nYour cap was: $45.00\n\nBye'                                       || 'Paid:  $40.00\nYour cap was: $45.00\n\nBye'
    }
}

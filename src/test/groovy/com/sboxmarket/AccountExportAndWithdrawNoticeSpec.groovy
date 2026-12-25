package com.sboxmarket

import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.controller.WalletController
import com.sboxmarket.dto.request.WithdrawRequest
import com.sboxmarket.model.AuditLog
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Transaction
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.AuditLogRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.service.EmailService
import com.sboxmarket.service.StripeService
import com.sboxmarket.service.TextSanitizer
import com.sboxmarket.service.TotpService
import groovy.json.JsonSlurper
import jakarta.mail.internet.MimeMessage
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mail.javamail.JavaMailSender
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import spock.lang.Specification

/** The data export shows only the owner's own address, and money leaving the
 *  wallet is always told by email. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class AccountExportAndWithdrawNoticeSpec extends Specification {

    @Autowired MockMvc mockMvc
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired AuditLogRepository auditRepo

    private SteamUser person(Map extra = [:]) {
        def n = String.valueOf(System.nanoTime())
        def u = userRepo.save(new SteamUser([steamId64: '76561199' + n.substring(n.length() - 9), displayName: 'Ann'] + extra))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 50G, currency: 'USD'))
        u
    }

    private MockHttpSession session(SteamUser u) {
        def s = new MockHttpSession()
        s.setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        s
    }

    def "the export leaves out the address of a buyer or staff member who acted on the account"() {
        given:
        def me = person()
        def buyer = person()
        [[me.id, '203.0.113.1', 'MyBrowser'], [buyer.id, '198.51.100.7', 'BuyerBrowser'], [null, '192.0.2.9', 'Sweeper']].each {
            auditRepo.save(new AuditLog(eventType: 'TRADE_DISPUTED', actorUserId: it[0], subjectUserId: me.id,
                summary: 'row', createdAt: System.currentTimeMillis(), ipAddress: it[1], userAgent: it[2]))
        }

        when:
        def text = mockMvc.perform(MockMvcRequestBuilders.get('/api/profile/export').session(session(me)))
            .andReturn().response.contentAsString
        def rows = new JsonSlurper().parseText(text).auditLog

        then:
        rows.size() == 3
        rows*.ipAddress.findAll() == ['203.0.113.1']
        rows*.userAgent.findAll() == ['MyBrowser']
        !text.contains('198.51.100.7')
        !text.contains('BuyerBrowser')
    }

    def "a withdrawal emails the owner even with notification emails switched off"() {
        given: 'the payout itself stands in: real EmailService, no Stripe'
        def sent = Collections.synchronizedList([])
        def email = new EmailService(smtpHost: 'smtp.example.test', fromAddress: 'no-reply@example.test',
            fromName: 'SkinBox', replyToAddress: 'help@example.test', publicUrl: 'https://skinbox.example',
            unsubscribeSecret: 's' * 32, mailSender: Stub(JavaMailSender) {
                createMimeMessage() >> { new MimeMessage((jakarta.mail.Session) null) }
                send(_ as MimeMessage) >> { MimeMessage m -> sent << m }
            })
        email.init()
        def user = new SteamUser(id: 10L, steamId64: '111', displayName: 'Ann', email: 'ann@example.test',
            emailVerified: true, emailNotificationsEnabled: false)
        def wallet = new Wallet(id: 500L, username: 'steam_111', balance: 50G, currency: 'USD')
        def controller = new WalletController(
            walletRepository: Stub(WalletRepository) { findByUsername('steam_111') >> wallet; findById(500L) >> Optional.of(wallet) },
            transactionRepository: Stub(TransactionRepository) { countActiveDisputedDeposits(_) >> 0L },
            steamUserRepository: Stub(SteamUserRepository) { findById(10L) >> Optional.of(user) },
            stripeService: Stub(StripeService) {
                requestWithdrawal(500L, _, _) >> new Transaction(id: 1L, type: 'WITHDRAW', status: 'COMPLETED',
                    amount: new BigDecimal('20.50'), feeAmount: new BigDecimal('0.31'))
            },
            totpService: Stub(TotpService), textSanitizer: new TextSanitizer(), dailyWithdrawalCap: null, emailService: email)
        def req = new MockHttpServletRequest(session: session(user))

        when:
        controller.withdraw(new WithdrawRequest(amount: new BigDecimal('20.50'), destination: 'acct_x'), req)
        email.awaitSmtpForTests()

        then:
        sent.size() == 1
        sent[0].allRecipients*.toString() == ['ann@example.test']
        sent[0].subject.contains('$20.50')
        def text = sent[0].content.toString()
        text.contains('You withdrew $20.50 (USD)')
        text.contains('You receive: $20.19 (USD)')
        text.contains('https://skinbox.example/wallet/history')
    }
}

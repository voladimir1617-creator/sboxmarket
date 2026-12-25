package com.sboxmarket

import com.sboxmarket.controller.ProfileController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.controller.WalletController
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

/** What staff are shown before a costly step, and what they write that users
 *  must not read. Real services and database. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:staff-screens;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class StaffScreensDbSpec extends Specification {

    static final String SECRET = 'serial complainer'
    static final AtomicLong SEQ = new AtomicLong(1)

    @Autowired AdminService adminService
    @Autowired CsrService csrService
    @Autowired SupportService supportService
    @Autowired StripeService stripeService
    @Autowired TotpService totpService
    @Autowired WalletController walletController
    @Autowired ProfileController profileController
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired TradeRepository tradeRepo
    @Autowired SupportTicketRepository ticketRepo
    @Autowired SupportMessageRepository messageRepo
    @Autowired NotificationRepository notificationRepo
    @Autowired AuditLogRepository auditRepo

    private SteamUser user(String role = 'USER', Map extra = [:]) {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser([steamId64: '7656113' + String.valueOf(n).padLeft(10, '0'),
            displayName: "s-${n}".toString(), role: role] + extra))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private MockHttpServletRequest as(SteamUser u) {
        def req = new MockHttpServletRequest()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        req
    }
    private List<Notification> bells(SteamUser u) { notificationRepo.findAll().findAll { it.userId == u.id } }
    private Trade trade(Map extra = [:]) {
        tradeRepo.save(new Trade([listingId: 900000L + SEQ.getAndIncrement(), itemId: 1L, itemName: 'Hat', buyerUserId: user().id,
            sellerUserId: user().id, price: 10G, feeAmount: 0.20G, state: 'PENDING_SELLER_ACCEPT'] + extra))
    }

    def "a goodwill or adjustment note reaches staff and the audit log, never the user"() {
        given:
        def (target, csr, admin) = [user(), user('CSR'), user('ADMIN')]
        def deposit = txRepo.save(new Transaction(walletId: wallet(target).id, type: 'DEPOSIT', status: 'DISPUTED',
            amount: 20G, currency: 'USD', description: 'Card deposit'))

        when:
        csrService.issueGoodwillCredit(csr.id, target.id, 5G, SECRET)
        adminService.creditWallet(admin.id, target.id, -1G, SECRET)
        adminService.clearDisputeHold(admin.id, deposit.id, SECRET)

        then: 'nothing the user opens carries it'
        def rows = walletController.getTransactions(as(target)).body
        rows.size() == 3
        !rows*.description.any { it.contains(SECRET) || it.contains(csr.displayName) }
        !walletController.exportTransactionsCsv(null, as(target)).body.contains(SECRET)
        !profileController.securityActivity(as(target)).body*.summary.any { it.contains(SECRET) }
        bells(target).size() == 3
        !bells(target)*.body.any { it?.contains(SECRET) }

        and: 'staff still read it, and the saved rows were not edited'
        adminService.listTransactionsFor(admin.id, target.id)*.description.count { it.contains(SECRET) } == 3
        auditRepo.findAll().findAll { it.subjectUserId == target.id && it.summary.contains(SECRET) }*.eventType.toSet() ==
            ['CSR_CREDIT', 'ADMIN_CREDIT', 'DISPUTE_CLEARED'] as Set
    }

    def "a staff two-step reset hides the note and lifts the wrong-code lock"() {
        given:
        def (target, admin) = [user('USER', [totpSecret: 'JBSWY3DPEHPK3PXP']), user('ADMIN')]
        def wrong = { try { profileController.disable2fa([code: '000000'], as(target)); null } catch (BadRequestException e) { e.code } }
        5.times { wrong() }
        assert wrong() == 'TWOFA_LOCKED'

        when:
        adminService.reset2faFor(admin.id, target.id, SECRET)

        then:
        totpService.lockoutRemainingMs(target.id) == 0
        !profileController.securityActivity(as(target)).body*.summary.any { it.contains(SECRET) }

        when: 'the user sets up a new authenticator'
        def u = userRepo.findById(target.id).get()
        u.totpSecret = 'JBSWY3DPEHPK3PXP'
        userRepo.save(u)

        then: 'they start with a fresh count'
        wrong() != 'TWOFA_LOCKED'
    }

    def "a ticket is not closed over a message staff have not seen"() {
        given:
        def (owner, csr, admin) = [user(), user('CSR'), user('ADMIN')]
        def t = supportService.create(owner.id, owner.displayName, 'Help', 'OTHER', 'first')
        def seen = messageRepo.findByTicket(t.id)*.id.max()
        supportService.reply(owner.id, owner.displayName, t.id, 'wait, one more thing')

        when:
        close(csrService, adminService, csr, admin, t.id, seen)

        then:
        def e = thrown(BadRequestException)
        e.code == 'TICKET_HAS_NEW_MESSAGE'
        ticketRepo.findById(t.id).get().status == 'WAITING_STAFF'

        when: 'they have read it'
        close(csrService, adminService, csr, admin, t.id, messageRepo.findByTicket(t.id)*.id.max())

        then:
        ticketRepo.findById(t.id).get().status == 'RESOLVED'

        where:
        close << [{ cs, ads, c, a, id, last -> cs.close(c.id, id, last) },
                  { cs, ads, c, a, id, last -> ads.closeTicket(a.id, id, last) }]
    }

    def "the waiting queue starts with whoever has waited longest"() {
        given:
        def owner = user()
        def ids = (1..3).collect { ticketRepo.save(new SupportTicket(userId: owner.id, username: 'o', subject: "wait ${it}",
            category: 'OTHER', status: 'WAITING_STAFF', updatedAt: 1000L * it)).id }

        expect:
        csrService.listTickets('WAITING_STAFF')*.id.findAll { it in ids } == ids
        adminService.listAllTickets('WAITING_STAFF')*.id.findAll { it in ids } == ids

        and: 'the full list stays newest first'
        adminService.listAllTickets('')*.id.findAll { it in ids } == ids.reverse()
    }

    def "the refund form is told what is left, and that amount is one the refund takes"() {
        given:
        def (owner, admin) = [user(), user('ADMIN')]
        def dep = txRepo.save(new Transaction(walletId: wallet(owner).id, type: 'DEPOSIT', status: 'COMPLETED',
            amount: 80G, currency: 'USD', stripeReference: 'dev_x', description: 'Card deposit'))
        stripeService.refundDeposit(dep.id, 30G, admin.id)

        when:
        def seen = adminService.depositForRefund(admin.id, dep.id)

        then:
        seen.userId == owner.id
        seen.refunded == 30G
        seen.remaining == 50G
        seen.walletBalance == 70G

        when:
        stripeService.refundDeposit(dep.id, seen.remaining, admin.id)

        then:
        adminService.depositForRefund(admin.id, dep.id).remaining == 0G
    }

    def "a deposit that is not completed offers nothing to refund"() {
        given:
        def dep = txRepo.save(new Transaction(walletId: wallet(user()).id, type: 'DEPOSIT', status: 'PENDING', amount: 80G, currency: 'USD'))

        expect:
        adminService.depositForRefund(user('ADMIN').id, dep.id).remaining == 0G
    }

    def "an audit row names its trade, and the trade and the user can be opened by id"() {
        given:
        def admin = user('ADMIN')
        def t = trade()

        when:
        adminService.forceReleaseTrade(admin.id, t.id, 'ok')

        then:
        auditRepo.findAll().find { it.eventType == 'TRADE_FORCE_RELEASED' && it.resourceId == t.id }.summary.contains("trade #${t.id}")
        adminService.findTradeRow(t.id)*.id == [t.id]
        adminService.findTradeRow(-1L) == []
        adminService.listUsers("#${t.sellerUserId}")*.id == [t.sellerUserId]
    }
}

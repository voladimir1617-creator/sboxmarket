package com.sboxmarket

import com.sboxmarket.exception.ApiException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import com.stripe.Stripe
import com.stripe.model.checkout.Session
import com.stripe.net.RequestOptions
import com.stripe.param.checkout.SessionCreateParams
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate

import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Money that ends up where its owner can't reach it is told to staff, and a
 *  paid deposit stays paid. Real services and database; Stripe is stubbed. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:money-notices;MODE=PostgreSQL;LOCK_TIMEOUT=15000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class MoneyNoticesDbSpec extends RefundCreatedSpecSupport {

    @Autowired AdminService adminService
    @Autowired SteamUserRepository userRepo
    @Autowired NotificationRepository bellRepo
    @Autowired AuditLogRepository auditRepo
    @Autowired PlatformTransactionManager tm

    SteamUser admin
    final Map<String, Map> paid = Collections.synchronizedMap([:])

    def setup() {
        admin = person('ADMIN').user
        stripeTarget.metaClass.moneyMode = { -> com.sboxmarket.config.MoneyMode.TEST }
        def sessions = paid
        Session.metaClass.static.retrieve = { String id ->
            def info = sessions[id]
            def s = new Session(); s.id = id; s.paymentIntent = "pi_${id}".toString(); s.currency = 'usd'
            s.paymentStatus = info ? 'paid' : 'unpaid'
            if (info) { s.metadata = [walletId: info.walletId.toString()]; s.amountTotal = info.cents as Long }
            s
        }
        Session.metaClass.static.create = { SessionCreateParams p, RequestOptions o ->
            def s = new Session(); s.id = "cs_new_${System.nanoTime()}".toString(); s.url = 'https://checkout.invalid'; s
        }
    }

    private Map person(String role = 'USER', BigDecimal balance = 0G) {
        def sid = "7656${System.nanoTime()}".take(17)
        def u = userRepo.save(new SteamUser(steamId64: sid, displayName: "mn-${sid}", role: role))
        [user: u, wallet: walletRepo.save(new Wallet(username: "steam_${sid}", balance: balance, currency: 'USD'))]
    }
    private void askDeletion(SteamUser u) {
        u = userRepo.findById(u.id).get(); u.deletionRequestedAt = System.currentTimeMillis(); userRepo.save(u)
    }
    private void closed(SteamUser u) {
        u = userRepo.findById(u.id).get(); u.banned = true; u.banReason = AdminService.DELETED_BAN_REASON; userRepo.save(u)
    }
    private Transaction pending(Wallet w, BigDecimal amount = 20G) {
        def sid = "cs_test_${System.nanoTime()}".toString()
        paid[sid] = [walletId: w.id, cents: (amount * 100).longValue()]
        txRepo.save(new Transaction(walletId: w.id, type: 'DEPOSIT', status: 'PENDING', amount: amount, currency: 'USD', stripeReference: sid))
    }
    private List<Notification> staffBells(String kind) {
        bellRepo.findForUser(admin.id, PageRequest.of(0, 500)).findAll { it.kind == kind }
    }
    private List<AuditLog> toSettle(Long txId) {
        auditRepo.byEvent('MANUAL_PAYOUT_REQUIRED', PageRequest.of(0, 500)).findAll { it.resourceId == txId }
    }
    private static String event(String type, String object) {
        """{"id":"evt_${UUID.randomUUID()}","object":"event","api_version":"${Stripe.API_VERSION}","created":1,"type":"${type}","livemode":false,"pending_webhooks":1,"data":{"object":${object}}}"""
    }
    private static String refundEvent(String type, String id, String status) {
        event(type, """{"id":"${id}","object":"refund","amount":3000,"currency":"usd","status":"${status}","failure_reason":"expired_or_canceled_card"}""")
    }
    private List<String> atOnce(List<Closure> work) {
        def gate = new CyclicBarrier(work.size())
        def pool = Executors.newFixedThreadPool(work.size())
        try {
            return pool.invokeAll(work.collect { c -> ({ gate.await(10, TimeUnit.SECONDS); attempt(c) } as Callable<String>) })*.get()
        } finally { pool.shutdownNow() }
    }
    /** `first` runs but holds its commit until `second` waits for it or is done. */
    private List<String> secondDuringFirst(Closure first, Closure second) {
        def done = new CountDownLatch(1), started = new CountDownLatch(1)
        def pool = Executors.newFixedThreadPool(2)
        try {
            def a = pool.submit({
                attempt {
                    new TransactionTemplate(tm).executeWithoutResult {
                        first(); started.countDown()
                        long until = System.currentTimeMillis() + 5000
                        while (done.count > 0 && System.currentTimeMillis() < until && !awaitBlockedSessions(1, 50)) { }
                    }
                }
            } as Callable<String>)
            assert started.await(10, TimeUnit.SECONDS)
            def b = pool.submit({ try { return attempt(second) } finally { done.countDown() } } as Callable<String>)
            return [a.get(20, TimeUnit.SECONDS), b.get(20, TimeUnit.SECONDS)]
        } finally { pool.shutdownNow() }
    }

    def "an account with an open card payment can't be finished deleting until that is over"() {
        given:
        def p = person()
        def tx = pending(p.wallet)
        askDeletion(p.user)

        expect:
        adminService.listDeletionRequests().find { it.id == p.user.id }.pendingDeposits == 1L

        when:
        adminService.finalizeDeletion(admin.id, p.user.id)

        then:
        def e = thrown(ApiException)
        e.code == 'PENDING_DEPOSIT'
        !userRepo.findById(p.user.id).get().banned

        when: 'the page expired unpaid'
        stripeService.failTransaction(tx.stripeReference, 'expired')
        adminService.finalizeDeletion(admin.id, p.user.id)

        then:
        userRepo.findById(p.user.id).get().banReason == AdminService.DELETED_BAN_REASON
    }

    def "a card payment opened while staff finalise is seen; one opened after is refused"() {
        given:
        def p = person()
        askDeletion(p.user)

        when:
        def r = secondDuringFirst({ stripeService.createDepositSession(p.wallet.id, 20G) },
                                  { adminService.finalizeDeletion(admin.id, p.user.id) })

        then:
        r == ['OK', 'BadRequestException']
        !userRepo.findById(p.user.id).get().banned

        when: 'the other way round'
        def q = person()
        askDeletion(q.user)
        r = secondDuringFirst({ adminService.finalizeDeletion(admin.id, q.user.id) },
                              { stripeService.createDepositSession(q.wallet.id, 20G) })

        then:
        r == ['OK', 'ForbiddenException']
        txRepo.findByWalletIdOrderByCreatedAtDesc(q.wallet.id).isEmpty()
    }

    def "money credited to a deleted account rings staff; to an open one it does not"() {
        given:
        def (gone, open) = [person(), person()]
        def (a, b) = [pending(gone.wallet), pending(open.wallet)]
        closed(gone.user)

        when:
        [a, a, b].each { stripeService.completeDeposit(it.stripeReference) }

        then:
        def bells = staffBells('CLOSED_ACCOUNT_MONEY')
        bells*.refId == [a.id]
        bells[0].title == 'Money on a closed account · $20.00'
        bells[0].body.contains("user #${gone.user.id}")
        toSettle(a.id).size() == 1
        toSettle(b.id).isEmpty()
        walletRepo.findById(gone.wallet.id).get().balance == 20G
    }

    def "a payout that comes back to a deleted account is credited once, told twice at once"() {
        given:
        def p = person()
        def ref = "tr_${System.nanoTime()}".toString()
        def tx = txRepo.save(new Transaction(walletId: p.wallet.id, type: 'WITHDRAW', status: 'COMPLETED', amount: 57.96G, currency: 'USD', stripeReference: ref))
        closed(p.user)
        def body = """{"id":"${ref}","object":"transfer","amount":5796,"amount_reversed":5796,"currency":"usd"}"""

        when:
        def r = atOnce([1, 2].collect { def e = event('transfer.reversed', body); return { deliver(e) } })

        then:
        'OK' in r
        walletRepo.findById(p.wallet.id).get().balance == 57.96G
    }

    def "a failed card refund rings staff once whatever Stripe calls it, and moves no money"() {
        given:
        def d = deposit("rf${System.nanoTime()}", 100G, 70G)
        def id = "re_${System.nanoTime()}".toString()
        def tx = txRepo.save(new Transaction(walletId: d.wallet.id, type: 'REFUND', status: 'COMPLETED', amount: 30G, currency: 'USD',
            stripeReference: id, description: "Refund of deposit #${d.tx.id}"))

        when: 'updates that are no failure'
        deliver(refundEvent('refund.updated', id, 'succeeded'))
        then:
        staffBells('REFUND_FAILED').isEmpty()

        when: 'three events for one failure, together'
        def r = atOnce(['refund.failed', 'refund.updated', 'charge.refund.updated'].collect {
            def e = refundEvent(it, id, 'failed'); return { deliver(e) } })

        then:
        r == ['OK'] * 3
        def bells = staffBells('REFUND_FAILED')
        bells*.title == ['Card refund failed · $30.00']
        bells[0].body.contains('expired_or_canceled_card')
        toSettle(tx.id).size() == 1

        and:
        balance(d) == 70G
        refundedTotal(d) == 30G
        txRepo.findById(tx.id).get().status == 'COMPLETED'
    }

    def "a failed refund we have no row for is told too"() {
        when:
        deliver(refundEvent('refund.failed', "re_x${System.nanoTime()}", 'failed'))

        then:
        staffBells('REFUND_FAILED').size() == 1
    }

    def "'expired' while the deposit is being credited leaves it credited"() {
        given:
        def p = person()
        def tx = pending(p.wallet)

        when:
        def r = secondDuringFirst({ stripeService.completeDeposit(tx.stripeReference) },
                                  { stripeService.failTransaction(tx.stripeReference, 'expired') })

        then:
        r == ['OK', 'OK']
        txRepo.findById(tx.id).get().status == 'COMPLETED'
        walletRepo.findById(p.wallet.id).get().balance == 20G
        bellRepo.findForUser(p.user.id, PageRequest.of(0, 50))*.kind == ['DEPOSIT_COMPLETE']
    }
}

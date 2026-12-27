package com.sboxmarket

import com.sboxmarket.controller.AdminController
import com.sboxmarket.controller.CsrController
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

/** Staff act on the screen they opened: what changed since must stop a step
 *  that can't be undone. Real services and database. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:staff-stale;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class StaffStaleScreenDbSpec extends Specification {

    static final AtomicLong SEQ = new AtomicLong(1)
    static final long HOUR = 3600_000L

    @Autowired AdminController adminController
    @Autowired CsrController csrController
    @Autowired WalletController walletController
    @Autowired ProfileController profileController
    @Autowired AdminService adminService
    @Autowired CsrService csrService
    @Autowired SupportService supportService
    @Autowired TradeService tradeService
    @Autowired ListingService listingService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired SupportTicketRepository ticketRepo
    @Autowired SupportMessageRepository messageRepo
    @Autowired AuditLogRepository auditRepo

    private SteamUser user(String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656114' + String.valueOf(n).padLeft(10, '0'),
            displayName: "st-${n}", role: role, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private MockHttpServletRequest as(SteamUser u) {
        def req = new MockHttpServletRequest()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        req
    }
    private Listing listing(SteamUser seller, String status = 'ACTIVE') {
        def item = itemRepo.save(new Item(name: "Stale ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: status, listingType: 'BUY_NOW'))
    }
    private Trade trade(SteamUser buyer, SteamUser seller, String state) {
        def l = listing(seller, 'SOLD')
        tradeRepo.save(new Trade(listingId: l.id, itemId: l.item.id, itemName: l.item.name, buyerUserId: buyer.id,
            sellerUserId: seller.id, buyerWalletId: wallet(buyer).id, sellerWalletId: wallet(seller).id,
            price: 10G, feeAmount: 0.20G, state: state))
    }
    private static String refusal(Closure c) { try { c(); null } catch (BadRequestException e) { e.code } }

    def "a trade that moved since staff opened it is not settled on the old screen (#action)"() {
        given:
        def (buyer, seller, admin) = [user(), user(), user('ADMIN')]
        def t = trade(buyer, seller, 'PENDING_SELLER_SEND')
        def seen = adminService.findTradeRow(t.id)[0].state
        tradeService.sellerMarkSent(seller.id, t.id)
        def settle = { Map body -> adminController."${action}"(t.id, [reason: 'Seller never sent it'] + body, as(admin)) }

        when:
        settle([seenState: seen])

        then:
        def e = thrown(BadRequestException)
        e.code == 'TRADE_CHANGED'
        e.message.contains('the seller marked the item sent')
        tradeRepo.findById(t.id).get().state == 'PENDING_BUYER_CONFIRM'
        [wallet(buyer).balance, wallet(seller).balance] == [100G, 100G]

        when: 'they decide again on what it is now'
        settle([seenState: adminService.findTradeRow(t.id)[0].state])

        then:
        tradeRepo.findById(t.id).get().state == end

        where:
        action         | end
        'cancelTrade'  | 'CANCELLED'
        'releaseTrade' | 'VERIFIED'
    }

    def "a caller that sends no state settles the trade as before"() {
        given:
        def t = trade(user(), user(), 'PENDING_BUYER_CONFIRM')

        when:
        adminController.cancelTrade(t.id, [reason: 'x'], as(user('ADMIN')))

        then:
        tradeRepo.findById(t.id).get().state == 'CANCELLED'
    }

    def "a reply is not sent over a message staff have not seen (#who)"() {
        given:
        def (owner, staff) = [user(), user(who)]
        def t = supportService.create(owner.id, owner.displayName, 'Help', 'OTHER', 'cancel it please')
        def newest = { messageRepo.findByTicket(t.id)*.id.max() }
        def seen = newest()
        supportService.reply(owner.id, owner.displayName, t.id, 'STOP, it arrived')
        def send = { Map extra -> (who == 'CSR' ? csrController : adminController).reply(t.id, [body: 'Will do'] + extra, as(staff)) }

        when:
        send([lastSeenMessageId: seen])

        then:
        def e = thrown(BadRequestException)
        e.code == 'TICKET_HAS_NEW_MESSAGE'
        e.message.startsWith('Not sent')
        ticketRepo.findById(t.id).get().status == 'WAITING_STAFF'
        !messageRepo.findByTicket(t.id)*.body.contains('Will do')

        when:
        send([lastSeenMessageId: newest()])

        then:
        ticketRepo.findById(t.id).get().status == 'WAITING_USER'

        when: 'an older tab sends no id'
        supportService.reply(owner.id, owner.displayName, t.id, 'and another')
        send([:])

        then:
        ticketRepo.findById(t.id).get().status == 'WAITING_USER'

        where:
        who << ['CSR', 'ADMIN']
    }

    def "two staff members do not both answer one message (#first, then #second)"() {
        given:
        def (owner, one, two) = [user(), user(first), user(second)]
        def t = supportService.create(owner.id, owner.displayName, 'Help', 'OTHER', 'can I have my money back?')
        def seen = messageRepo.findByTicket(t.id)*.id.max()
        def send = { staff, String text -> (staff.role == 'CSR' ? csrController : adminController).reply(t.id, [body: text, lastSeenMessageId: seen], as(staff)) }

        when:
        send(one, 'Yes, on its way')
        send(two, 'No, we cannot')

        then:
        def e = thrown(BadRequestException)
        e.code == 'TICKET_HAS_NEW_MESSAGE'
        e.message.contains('already answered')
        messageRepo.findByTicket(t.id)*.body.findAll { it in ['Yes, on its way', 'No, we cannot'] } == ['Yes, on its way']

        where:
        first   | second
        'ADMIN' | 'CSR'
        'CSR'   | 'ADMIN'
    }

    def "two staff pressing Send at the same moment answer once"() {
        given:
        def (owner, one, two) = [user(), user('ADMIN'), user('ADMIN')]
        def pool = java.util.concurrent.Executors.newFixedThreadPool(2)
        def together = { Closure act ->
            def t = supportService.create(owner.id, owner.displayName, 'Help', 'OTHER', 'hello')
            def seen = messageRepo.findByTicket(t.id)*.id.max()
            def gate = new java.util.concurrent.CyclicBarrier(2)
            def codes = [one, two].collect { u ->
                pool.submit({ gate.await(); refusal { act(u, t.id, seen) } } as java.util.concurrent.Callable)
            }*.get()
            [t.id, codes.count { it == null }]
        }

        expect:
        (1..5).every {
            def (id, passed) = together { u, tid, seen -> adminService.staffReply(u.id, tid, 'answer', seen) }
            passed == 1 && messageRepo.findByTicket(id).count { it.body == 'answer' } == 1
        }

        cleanup:
        pool.shutdownNow()
    }

    def "an opened ticket carries what staff decide on, for its owner and for the person it reports"() {
        given:
        def (owner, bad, admin, csr) = [user(), user(), user('ADMIN'), user('CSR')]
        def settledTrade = trade(owner, bad, 'VERIFIED')
        def open = trade(owner, bad, 'PENDING_BUYER_CONFIRM')
        def dep = txRepo.save(new Transaction(walletId: wallet(owner).id, type: 'DEPOSIT', status: 'COMPLETED', amount: 40G,
            currency: 'USD', stripeReference: 'cs_x', description: 'Card deposit'))
        def before = supportService.create(owner.id, owner.displayName, 'Earlier', 'OTHER', 'x')
        def report = supportService.create(owner.id, owner.displayName, 'Report', 'FRAUD',
            "Reporter: o (#${owner.id})\nTarget:   ${bad.displayName} (#${bad.id}) Steam ID ${bad.steamId64}\nReason:   Scam\n")
        adminService.banUser(admin.id, bad.id, 'sells what he does not have')

        when:
        def seen = adminService.getTicket(admin.id, report.id)

        then:
        seen.about.trades*.id.toSet() == [open.id, settledTrade.id] as Set
        seen.about.trades.every { it.buying }
        seen.about.deposits*.id == [dep.id]
        seen.about.tickets*.id == [before.id]
        !seen.about.banned
        seen.reported.id == bad.id
        seen.reported.banned
        seen.reported.banReason == 'sells what he does not have'

        and: 'an ordinary ticket reports nobody'
        adminService.getTicket(admin.id, before.id).reported == null

        and: 'support staff are told of the ban, not of the money'
        csrService.getTicket(csr.id, report.id).about == [banned: false]
    }

    private Long ticketAt(SteamUser owner, long at) {
        def t = supportService.create(owner.id, owner.displayName, 'Help', 'OTHER', 'first')
        messageRepo.findByTicket(t.id).each { it.createdAt = at + (it.author == 'STAFF' ? 1 : 0); messageRepo.save(it) }
        stamp(t.id, at)
        t.id
    }
    private void stamp(Long id, long at) { def t = ticketRepo.findById(id).get(); t.updatedAt = at; ticketRepo.save(t) }
    private Map row(Long id) { csrService.listTickets('WAITING_STAFF').find { it.id == id } }

    def "asking again keeps a user's place in the queue and their wait"() {
        given:
        def now = System.currentTimeMillis()
        def (owner, csr) = [user(), user('CSR')]
        def first = ticketAt(owner, now - 30 * HOUR)
        def second = ticketAt(user(), now - 3 * HOUR)
        def order = { svc -> svc()*.id.findAll { it in [first, second] } }

        when:
        supportService.reply(owner.id, owner.displayName, first, 'Anyone there?')

        then:
        order { csrService.listTickets('WAITING_STAFF') } == [first, second]
        order { adminService.listAllTickets('WAITING_STAFF') } == [first, second]
        row(first).waitingSince == now - 30 * HOUR
        csrService.dashboardStats().oldestWaitingAgeMs >= 30 * HOUR

        when: 'a person answers and the user writes back'
        csrService.reply(csr.id, first, 'On it')
        supportService.reply(owner.id, owner.displayName, first, 'Thanks, and?')

        then: 'the wait starts at that message'
        order { csrService.listTickets('WAITING_STAFF') } == [second, first]
        row(first).waitingSince >= now
    }

    def "a reopened ticket waits from the reopening, not from what was dealt with before"() {
        given:
        def now = System.currentTimeMillis()
        def (owner, other, csr) = [user(), user(), user('CSR')]
        def closed = ticketAt(owner, now - 700 * HOUR)
        def resolved = ticketAt(other, now - 700 * HOUR)

        when: 'staff closed one, its owner the other; both come back'
        csrService.close(csr.id, closed)
        supportService.reopen(owner.id, closed)
        supportService.reply(owner.id, owner.displayName, closed, 'It is back')
        supportService.resolve(other.id, resolved)
        supportService.reopen(other.id, resolved)

        then:
        row(closed).waitingSince >= now
        row(resolved).waitingSince >= now
    }

    def "the owner never reads which staff account changed their balance"() {
        given:
        def (target, csr, admin) = [user(), user('CSR'), user('ADMIN')]
        csrService.issueGoodwillCredit(csr.id, target.id, 5G, 'n')
        adminService.creditWallet(admin.id, target.id, 3G, 'n')
        txRepo.save(new Transaction(walletId: wallet(target).id, type: 'DEPOSIT', status: 'COMPLETED', amount: 1G,
            currency: 'USD', stripeReference: 'cs_live_1', description: 'Card deposit'))
        def ids = ["csr_${csr.id}".toString(), "admin_${admin.id}".toString()]

        expect:
        walletController.getTransactions(as(target)).body*.stripeReference.toSet() == [null, 'cs_live_1'] as Set
        def csv = walletController.exportTransactionsCsv(null, as(target)).body
        csv.contains('cs_live_1')
        !ids.any { csv.contains(it) }

        and: 'the daily caps still count the stored value'
        ids.collect { txRepo.sumByTypeReferenceSince('ADJUSTMENT_CREDIT', it, 0L) } == [5G, 3G]
        com.sboxmarket.util.StaffNotes.reference('WITHDRAWAL', 'admin_1') == 'admin_1'
    }

    def "the dispute queue says which side opened the dispute"() {
        given:
        def (buyer, seller, admin) = [user(), user(), user('ADMIN')]
        def byBuyer = trade(buyer, seller, 'PENDING_BUYER_CONFIRM')
        def bySeller = trade(buyer, seller, 'PENDING_BUYER_CONFIRM')
        def held = trade(buyer, seller, 'PENDING_BUYER_CONFIRM')
        tradeService.dispute(buyer.id, byBuyer.id, 'never arrived')
        tradeService.dispute(seller.id, bySeller.id, 'buyer lies')
        tradeService.holdBannedBuyerTrade(admin.id, held.id)

        expect:
        def rows = adminService.listTrades('DISPUTED').collectEntries { [(it.id): it.disputedBy] }
        [byBuyer, bySeller, held].collect { rows[it.id] } == ['BUYER', 'SELLER', null]
    }

    def "a second part refund is not made on top of one the admin has not seen"() {
        given:
        def (owner, admin) = [user(), user('ADMIN')]
        def dep = txRepo.save(new Transaction(walletId: wallet(owner).id, type: 'DEPOSIT', status: 'COMPLETED',
            amount: 80G, currency: 'USD', stripeReference: 'dev_x', description: 'Card deposit'))
        def refund = { left -> adminController.refundDeposit(dep.id, [amount: 30, seenRemaining: left], as(admin)) }

        when: 'two admins both opened it with $80 left'
        refund(80)
        def second = refusal { refund(80) }

        then:
        second == 'DEPOSIT_CHANGED'
        wallet(owner).balance == 70G

        when:
        refund(50)

        then:
        wallet(owner).balance == 40G
    }

    def "a report filed since the queue was opened is not dismissed unread"() {
        given:
        def admin = user('ADMIN')
        def l = listing(user())
        listingService.reportListing(l.id, user().id, 'Other', 'meh')
        def seen = adminService.findReportedListings(200).find { it.id == l.id }.lastReportedAt
        sleep(5)
        listingService.reportListing(l.id, user().id, 'Other', 'he took my money')
        def dismiss = { at -> adminController.dismissReports(l.id, [note: 'fine', seenLastReportedAt: at], as(admin)) }

        expect:
        refusal { dismiss(seen) } == 'REPORTS_CHANGED'
        listingRepo.findById(l.id).get().reportCount == 2

        and:
        dismiss(listingRepo.findById(l.id).get().lastReportedAt).body.dismissed == 2
        listingRepo.findById(l.id).get().reportCount == 0
    }
}

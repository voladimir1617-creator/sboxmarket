package com.sboxmarket

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

/** Reports and disputes must reach staff, with what they need to decide.
 *  Real services and database. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:staff-queues;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class StaffQueuesDbSpec extends Specification {

    @Autowired AdminService adminService
    @Autowired CsrService csrService
    @Autowired ListingService listingService
    @Autowired TradeService tradeService
    @Autowired TradeProtectionService protectionService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired SteamDeliveryAttemptRepository attemptRepo

    static final AtomicLong SEQ = new AtomicLong(1)

    private SteamUser user(String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656112' + String.valueOf(n).padLeft(10, '0'),
            displayName: "q-${n}", role: role, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }
    private BigDecimal balance(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()).balance }
    private Listing listing(SteamUser seller, String status = 'ACTIVE') {
        def item = itemRepo.save(new Item(name: "Queue ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: status, listingType: 'BUY_NOW'))
    }
    private Trade trade(SteamUser buyer, SteamUser seller, Listing l) {
        tradeRepo.save(new Trade(listingId: l.id, itemId: l.item.id, itemName: l.item.name,
            buyerUserId: buyer.id, sellerUserId: seller.id,
            buyerWalletId: walletRepo.findByUsername("steam_${buyer.steamId64}".toString()).id,
            sellerWalletId: walletRepo.findByUsername("steam_${seller.steamId64}".toString()).id,
            price: 10G, feeAmount: 0.20G, state: 'PENDING_SELLER_ACCEPT'))
    }
    private Map queued(Listing l) { adminService.findReportedListings(200).find { it.id == l.id } }

    def "flagging a listing again after a dismiss puts it back in front of admins"() {
        given:
        def (csr, admin, other) = [user('CSR'), user('ADMIN'), user()]
        def l = listing(user())
        listingService.reportListing(l.id, other.id, 'Other', 'first look')
        csrService.flagListing(csr.id, l.id, 'looks odd')
        adminService.dismissListingReports(admin.id, l.id, 'fine')
        assert queued(l) == null

        when:
        csrService.flagListing(csr.id, l.id, 'now a clear scam')

        then: 'one live report, and it is the new flag, not the dismissed one'
        def row = queued(l)
        row.reportCount == 1
        row.recentNotes*.note == ['Staff flag: now a clear scam']
    }

    def "a reported listing stays in the queue while its sale still holds a buyer's money"() {
        given:
        def (buyer, seller) = [user(), user()]
        def l = listing(seller)
        listingService.reportListing(l.id, user().id, 'Likely scam / duplicate', null)
        def before = adminService.dashboardStats().reportedListings
        def t = trade(buyer, seller, l)
        l = listingRepo.findById(l.id).get()
        l.status = 'SOLD'
        listingRepo.save(l)

        expect:
        queued(l)?.tradeId == t.id
        queued(l).tradeState == 'PENDING_SELLER_ACCEPT'
        adminService.dashboardStats().reportedListings == before

        when: 'the sale is over'
        t.state = 'CANCELLED'
        tradeRepo.save(t)

        then:
        queued(l) == null
        adminService.dashboardStats().reportedListings == before - 1
    }

    def "a report nobody would ever see is refused, and points at support"() {
        given:
        def (buyer, seller) = [user(), user()]
        def gone = listing(seller, 'SOLD')
        def bought = listing(seller, 'SOLD')
        trade(buyer, seller, bought)

        when: 'the buyer of an unfinished sale reports it'
        listingService.reportListing(bought.id, buyer.id, 'Other', 'never sent')

        then:
        queued(bought) != null

        when:
        listingService.reportListing(gone.id, buyer.id, 'Other', null)

        then:
        def e = thrown(BadRequestException)
        e.code == 'NOT_ACTIVE'
        e.message.contains('support ticket')
    }

    def "staff can flag a listing that has just sold, and the sale and its money stay as they were"() {
        given:
        def (csr, buyer, seller) = [user('CSR'), user(), user()]
        def l = listing(seller, 'SOLD')
        def t = trade(buyer, seller, l)
        def before = [balance(buyer), balance(seller)]

        when:
        def res = csrService.flagListing(csr.id, l.id, 'Suspicious pricing')

        then: 'it reaches the admins'
        res.flagged
        queued(l).tradeId == t.id
        queued(l).recentNotes*.note == ['Staff flag: Suspicious pricing']

        and: 'nothing about the sale moved'
        listingRepo.findById(l.id).get().status == 'SOLD'
        tradeRepo.findById(t.id).get().state == t.state
        [balance(buyer), balance(seller)] == before

        when: 'the trade is over, so no admin would see a flag'
        t = tradeRepo.findById(t.id).get()
        t.state = 'VERIFIED'
        tradeRepo.save(t)
        csrService.flagListing(csr.id, l.id, 'again')

        then:
        thrown(BadRequestException)
    }

    def "the dispute queue says when Trade Protection has already paid the buyer"() {
        given:
        def (buyer, seller, admin) = [user(), user(), user('ADMIN')]
        def l = listing(seller, 'SOLD')
        def covered = trade(buyer, seller, l)
        def plain = trade(user(), seller, listing(seller, 'SOLD'))
        protectionService.enable(buyer.id, covered.id)
        def paidIn = balance(buyer)
        tradeService.dispute(buyer.id, covered.id, 'never arrived')

        when:
        def rows = adminService.listTrades('DISPUTED')

        then:
        def row = rows.find { it.id == covered.id }
        row.protectionStatus == 'CLAIMED'
        row.protectionCover == 10G
        !row.buyerHasItem
        balance(buyer) == paidIn + 10G
        adminService.listTrades('PENDING_SELLER_ACCEPT').find { it.id == plain.id }.protectionStatus == null

        when: 'staff side with the buyer'
        adminService.forceCancelTrade(admin.id, covered.id, 'not sent')

        then: 'nothing is paid twice'
        balance(buyer) == paidIn + 10G
    }

    def "the dispute queue says when Steam recorded the buyer accepting the item"() {
        given:
        def (buyer, seller) = [user(), user()]
        def t = trade(buyer, seller, listing(seller, 'SOLD'))
        t.state = 'PENDING_BUYER_CONFIRM'
        tradeRepo.save(t)
        attemptRepo.save(new SteamDeliveryAttempt(tradeId: t.id, steamOfferId: '77', offerState: 'accepted', phase: 'POLL', success: true))
        tradeService.dispute(buyer.id, t.id, 'never arrived')

        expect:
        adminService.listTrades('DISPUTED').find { it.id == t.id }.buyerHasItem
    }
}

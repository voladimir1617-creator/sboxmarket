package com.sboxmarket

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Offer
import com.sboxmarket.model.SavedSearch
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Wallet
import com.sboxmarket.model.WatchlistAlert
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Auctions and buy orders end to end, with every wallet compared to the cent
 * after each ending: ties, last-second bids, no bids, Buy Now, a cancelled
 * auction, partial fills, and orders that are changed, paused or expired.
 */
@SpringBootTest
@ActiveProfiles("test")
class AuctionAndBuyOrderCentsDbSpec extends Specification {

    @Autowired PurchaseService purchaseService
    @Autowired OfferService offerService
    @Autowired BidService bidService
    @Autowired BuyOrderService buyOrderService
    @Autowired ListingService listingService
    @Autowired SellService sellService
    @Autowired AdminService adminService
    @Autowired SteamEscrowService steamEscrowService
    @Autowired UserBlockService userBlockService
    @Autowired WatchlistAlertService watchlistAlertService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired OfferRepository offerRepo
    @Autowired BidRepository bidRepo
    @Autowired BuyOrderRepository buyOrderRepo
    @Autowired TradeRepository tradeRepo
    @Autowired com.sboxmarket.service.ListingFloorRefreshService listingFloorRefreshService
    @Autowired NotificationRepository notificationRepo
    @Autowired org.springframework.transaction.PlatformTransactionManager txManager
    @Autowired WatchlistAlertRepository alertRepo
    @Autowired SavedSearchRepository savedSearchRepo

    static long seq = System.nanoTime() % 1_000_000_000L

    private SteamUser user(String tag, String balance = '1000.00', String role = 'USER') {
        def n = ++seq
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'),
            displayName: "${tag}-${n}", role: role,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: new BigDecimal(balance), currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private void setBalance(SteamUser u, String b) { def w = wallet(u); w.balance = new BigDecimal(b); walletRepo.save(w) }

    private final List<Long> itemIds = []

    /** The database is shared with other specs: take this one's stock and
     *  orders off the market again. */
    def cleanup() {
        def rows = listingRepo.findAll().findAll { x -> x.item?.id in itemIds && x.status == 'ACTIVE' }
        rows.each { x -> x.status = 'CANCELLED' }
        listingRepo.saveAll(rows)
        def orders = buyOrderRepo.findAll().findAll { x -> x.itemId in itemIds && x.status == 'ACTIVE' }
        orders.each { x -> x.status = 'CANCELLED' }
        buyOrderRepo.saveAll(orders)
    }

    private Item item() {
        def saved = itemRepo.save(new Item(name: "Cents ${++seq}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        itemIds << saved.id
        saved
    }
    private Listing row(Map m = [:], SteamUser seller, Item it, String price) {
        listingRepo.save(new Listing([item: it, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: new BigDecimal(price), status: 'ACTIVE', listingType: 'BUY_NOW'] + m))
    }
    private Listing auction(SteamUser seller, Item it, String price) {
        row(seller, it, price, listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L)
    }
    private Listing fresh(Listing l) { listingRepo.findById(l.id).get() }
    private String offerStatus(Offer o) { offerRepo.findById(o.id).get().status }
    private List bells(SteamUser u, String kind) {
        notificationRepo.findForUser(u.id, PageRequest.of(0, 100)).findAll { it.kind == kind }
    }
    private void endNow(Listing l) {
        def x = fresh(l); x.expiresAt = System.currentTimeMillis() - 1000L; listingRepo.save(x)
    }
    private static List race(List<Closure> work) {
        def pool = Executors.newFixedThreadPool(work.size()); def go = new CountDownLatch(1)
        def fs = work.collect { w -> pool.submit({ go.await(); try { w(); 'ok' } catch (Throwable t) { t } } as java.util.concurrent.Callable) }
        go.countDown()
        def out = fs.collect { it.get(60, TimeUnit.SECONDS) }
        pool.shutdown()
        out
    }


    private BigDecimal cash(SteamUser u) { wallet(u).balance }
    private void close(Listing l) { endNow(l); bidService.sweepExpired() }
    private Listing leftFor(Listing l, long ms) {
        def x = fresh(l); x.expiresAt = System.currentTimeMillis() + ms; listingRepo.save(x)
    }
    private int buysOf(SteamUser u, List<Listing> ls) { ls.count { fresh(it).buyerUserId == u.id && fresh(it).status == 'SOLD' } as int }

    def "two equal auto-bid caps: the first keeps the lead at the cap and only they pay"() {
        given:
        def (seller, first, second) = [user('s', '0.00'), user('a', '100.00'), user('b', '100.00')]
        def a = auction(seller, item(), '3.33')
        when:
        bidService.placeBid(first.id, 'a', a.id, 3.33G, 17.77G)
        def answer = bidService.placeBid(second.id, 'b', a.id, 3.43G, 17.77G)
        then:
        answer.status == 'OUTBID'
        answer.tied
        fresh(a).currentBid == 17.77G
        fresh(a).currentBidderId == first.id
        when:
        close(a)
        bidService.sweepExpired()
        then:
        cash(first) == 82.23G
        cash(second) == 100.00G
        tradeRepo.findByListingId(a.id).price == 17.77G
        tradeRepo.findByListingId(a.id).buyerUserId == first.id
        bidRepo.findByListing(a.id).count { it.status == 'WON' } == 1
    }

    def "a manual bid equal to the leader's cap does not take the lead"() {
        given:
        def (seller, first, second) = [user('s', '0.00'), user('a', '20.00'), user('b', '20.00')]
        def a = auction(seller, item(), '1.00')
        bidService.placeBid(first.id, 'a', a.id, 1G, 9.99G)
        when:
        bidService.placeBid(second.id, 'b', a.id, 9.99G)
        close(a)
        then:
        cash(first) == 10.01G
        cash(second) == 20.00G
    }

    def "simultaneous equal bids: one lands"() {
        given:
        def (seller, x, y) = [user('s', '0.00'), user('a', '20.00'), user('b', '20.00')]
        def a = auction(seller, item(), '5.00')
        when:
        def out = race([{ bidService.placeBid(x.id, 'a', a.id, 5G) }, { bidService.placeBid(y.id, 'b', a.id, 5G) }])
        close(a)
        then:
        out.count { it == 'ok' } == 1
        cash(x) + cash(y) == 35.00G
        bidRepo.findByListing(a.id).size() == 1
    }

    def "a bid in the last seconds extends the auction; one after the end is refused"() {
        given:
        def (seller, x, y) = [user('s', '0.00'), user('a', '20.00'), user('b', '20.00')]
        def a = auction(seller, item(), '5.00')
        leftFor(a, 4000L)
        when:
        bidService.placeBid(x.id, 'a', a.id, 5G)
        then:
        fresh(a).expiresAt > System.currentTimeMillis() + 25_000L
        when:
        bidService.sweepExpired()
        then:
        fresh(a).status == 'ACTIVE'
        when:
        endNow(a)
        bidService.placeBid(y.id, 'b', a.id, 6G)
        then:
        def e = thrown(BadRequestException)
        e.code == 'EXPIRED'
        when:
        bidService.sweepExpired()
        then:
        cash(x) == 15.00G
        cash(y) == 20.00G
    }

    def "no bids: the item goes back, nobody pays, and it can't be bid on or bought"() {
        given:
        def (seller, x) = [user('s', '7.00'), user('a', '20.00')]
        def a = row(seller, item(), '5.00', listingType: 'AUCTION', buyNowPrice: 9G, expiresAt: System.currentTimeMillis() + 3_600_000L)
        close(a)
        expect:
        fresh(a).buyerUserId == seller.id
        tradeRepo.findByListingId(a.id) == null
        when:
        bidService.buyNowAuction(x.id, 'a', a.id)
        then:
        thrown(BadRequestException)
        cash(seller) == 7.00G
        cash(x) == 20.00G
    }

    def "the leader can Buy Now with the money behind their own bid; rivals pay nothing"() {
        given:
        def (seller, x, y) = [user('s', '0.00'), user('a', '15.49'), user('b', '20.00')]
        def a = row(seller, item(), '5.00', listingType: 'AUCTION', buyNowPrice: 15.49G, expiresAt: System.currentTimeMillis() + 3_600_000L)
        bidService.placeBid(y.id, 'b', a.id, 5G)
        bidService.placeBid(x.id, 'a', a.id, 6G, 15G)
        when:
        bidService.buyNowAuction(x.id, 'a', a.id)
        bidService.sweepExpired()
        then:
        cash(x) == 0.00G
        cash(y) == 20.00G
        tradeRepo.findByListingId(a.id).price == 15.49G
        bidRepo.findByListing(a.id).every { it.status in ['WON', 'LOST', 'CANCELLED'] }
    }

    def "Buy Now racing a bid: one sale, one charge"() {
        given:
        def (seller, x, y) = [user('s', '0.00'), user('a', '50.00'), user('b', '50.00')]
        def a = row(seller, item(), '5.00', listingType: 'AUCTION', buyNowPrice: 20G, expiresAt: System.currentTimeMillis() + 3_600_000L)
        when:
        race([{ bidService.placeBid(x.id, 'a', a.id, 7G) }, { bidService.buyNowAuction(y.id, 'b', a.id) }])
        def sold = fresh(a).status == 'SOLD'
        if (!sold) close(a)
        then:
        sold ? (cash(x) == 50.00G && cash(y) == 30.00G) : (cash(x) == 43.00G && cash(y) == 50.00G)
        tradeRepo.findByListingId(a.id) != null
    }

    def "a seller can't cancel an auction with bids; emptying the stall frees the bidder's money"() {
        given:
        def (seller, x) = [user('s', '0.00'), user('a', '10.00')]
        def a = auction(seller, item(), '5.00')
        def other = auction(seller, item(), '5.00')
        bidService.placeBid(x.id, 'a', a.id, 8G)
        when:
        sellService.cancelListing(seller.id, a.id)
        then:
        thrown(com.sboxmarket.exception.ConflictException)
        when:
        sellService.cancelAllActive(seller.id, true)
        bidService.sweepExpired()
        then:
        fresh(a).status != 'ACTIVE'
        cash(x) == 10.00G
        bidService.liveBidsForUser(x.id).isEmpty()
        when: 'the freed money backs a new bid'
        def b = auction(seller, item(), '10.00')
        bidService.placeBid(x.id, 'a', b.id, 10G)
        then:
        fresh(b).currentBidderId == x.id
    }

    def "a cap withdrawn by a ban never raises a bid placed after the ban is lifted"() {
        given:
        def (seller, x, y, admin) = [user('s', '0.00'), user('a', '100.00'), user('b', '100.00'), user('adm', '0.00', 'ADMIN')]
        def a = auction(seller, item(), '5.00')
        bidService.placeBid(x.id, 'a', a.id, 20G, 80G)
        adminService.banUser(admin.id, x.id, 'mistake')
        adminService.unbanUser(admin.id, x.id)
        bidService.placeBid(x.id, 'a', a.id, 6G)
        when: 'a rival outbids the plain 6.00 bid'
        def answer = bidService.placeBid(y.id, 'b', a.id, 7G)
        close(a)
        then:
        answer.status in ['WINNING', 'WON']
        cash(x) == 100.00G
        cash(y) == 93.00G
    }

    def "an order for three takes the cheapest listings it can, then waits for the last"() {
        given:
        def (seller, seller2, buyer) = [user('s', '0.00'), user('t', '0.00'), user('b', '100.00')]
        def it = item()
        def ls = [row(seller, it, '5.01'), row(seller2, it, '4.49'), row(seller, it, '9.00')]
        when:
        def o = buyOrderService.create(buyer.id, 'b', it.id, null, null, 6G, 3)
        def now = buyOrderRepo.findById(o.id).get()
        then:
        now.quantity == 1
        now.status == 'ACTIVE'
        cash(buyer) == 90.50G
        fresh(ls[2]).status == 'ACTIVE'
        when: 'the last two sellers cross at once'
        def more = [row(seller, it, '5.50'), row(seller2, it, '5.60')]
        race(more.collect { l -> ({ buyOrderService.tryMatch(fresh(l)) } as Closure) })
        now = buyOrderRepo.findById(o.id).get()
        then:
        buysOf(buyer, more) == 1
        now.quantity == 0
        now.status == 'FILLED'
        cash(buyer) == 90.50G - more.find { fresh(it).status == 'SOLD' }.price
        when:
        buyOrderService.sweepCrossedOrders()
        then:
        buysOf(buyer, ls + more) == 3
    }

    def "an order stops where the free money stops, leaving money behind a bid alone"() {
        given:
        def (seller, buyer) = [user('s', '0.00'), user('b', '20.00')]
        def it = item()
        def a = auction(seller, item(), '9.00')
        bidService.placeBid(buyer.id, 'b', a.id, 9G)
        def ls = [row(seller, it, '6.00'), row(seller, it, '6.00')]
        when:
        def o = buyOrderService.create(buyer.id, 'b', it.id, null, null, 6G, 2)
        buyOrderService.sweepCrossedOrders()
        then:
        buyOrderRepo.findById(o.id).get().quantity == 1
        cash(buyer) == 14.00G
        when:
        close(a)
        then:
        cash(buyer) == 5.00G
        buysOf(buyer, ls) == 1
    }

    def "raising a price fills, lowering it does not, and paused, cancelled or expired orders never buy"() {
        given:
        def (seller, buyer) = [user('s', '0.00'), user('b', '100.00')]
        def it = item()
        def l = row(seller, it, '8.00')
        def o = buyOrderService.create(buyer.id, 'b', it.id, null, null, 7.99G, 2)
        expect:
        cash(buyer) == 100.00G
        when:
        buyOrderService.update(buyer.id, o.id, 8G, null)
        then:
        cash(buyer) == 92.00G
        buyOrderRepo.findById(o.id).get().quantity == 1
        when:
        buyOrderService.update(buyer.id, o.id, 5G, null)
        def l2 = row(seller, it, '6.00')
        buyOrderService.tryMatch(l2)
        buyOrderService.sweepCrossedOrders()
        then:
        cash(buyer) == 92.00G
        when: 'closed one way or another, then a listing under its price appears'
        def x = buyOrderRepo.findById(o.id).get(); x.status = status; x.maxPrice = 7G; buyOrderRepo.save(x)
        buyOrderService.tryMatch(fresh(l2))
        buyOrderService.sweepCrossedOrders()
        then:
        cash(buyer) == 92.00G
        fresh(l2).status == 'ACTIVE'
        where:
        status << ['PAUSED', 'CANCELLED', 'EXPIRED']
    }

    def "cancel-all waits for a fill in progress and leaves the filled order filled"() {
        given:
        def (seller, buyer) = [user('s', '0.00'), user('b', '100.00')]
        def it = item()
        def o = buyOrderService.create(buyer.id, 'b', it.id, null, null, 3G, 1)
        def filling = new CountDownLatch(1)
        def pool = Executors.newFixedThreadPool(2)
        when: 'the order row is held while its fill is being written'
        def fill = pool.submit({
            new org.springframework.transaction.support.TransactionTemplate(txManager).executeWithoutResult {
                def locked = buyOrderRepo.findByIdForUpdate(o.id)
                locked.quantity = 0; locked.status = 'FILLED'
                buyOrderRepo.saveAndFlush(locked)
                filling.countDown()
                Thread.sleep(600)
            }
        })
        filling.await(10, TimeUnit.SECONDS)
        int cancelled = pool.submit({ buyOrderService.cancelAllForUser(buyer.id) } as java.util.concurrent.Callable).get(30, TimeUnit.SECONDS)
        fill.get(30, TimeUnit.SECONDS)
        def now = buyOrderRepo.findById(o.id).get()
        then:
        now.status == 'FILLED'
        now.quantity == 0
        cancelled == 0
        cleanup:
        pool.shutdown()
    }
}

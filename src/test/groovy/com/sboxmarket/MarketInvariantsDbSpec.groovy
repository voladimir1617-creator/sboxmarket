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
 * The market's invariants, attacked through the real services and database:
 *
 *  - one Steam copy backs at most one live sale
 *  - no offer outlives its listing, whichever way the listing leaves
 *  - an away, blocked or banned seller never sells
 *  - a bid is money the bidder has, once, across all their auctions
 *  - a buy order that can be filled is filled, and public demand is real
 *  - the floor is a price somebody can buy at
 */
@SpringBootTest
@ActiveProfiles("test")
class MarketInvariantsDbSpec extends Specification {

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
        def saved = itemRepo.save(new Item(name: "Inv ${++seq}", category: 'Hats', rarity: 'Standard',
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

    // ── offers never outlive the listing ────────────────────────────────

    def "Buy Now closes every other buyer's offer on the listing at once, and tells them once"() {
        given:
        def seller = user('s'); def loser = user('l'); def buyer = user('b')
        def l = row(seller, item(), '20')
        def o = offerService.makeOffer(loser.id, 'l', l.id, 15G)

        when:
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)

        then:
        offerStatus(o) == 'EXPIRED'
        bells(loser, 'OFFER_REJECTED').size() == 1

        and: "neither side counts it as waiting"
        offerService.countPendingIncoming(seller.id) == 0
        offerService.countPendingOutgoing(loser.id) == 0
    }

    def "the buyer's own offer closes when they Buy Now instead, without a 'sold to another buyer' bell"() {
        given:
        def seller = user('s'); def buyer = user('b')
        def l = row(seller, item(), '20')
        def o = offerService.makeOffer(buyer.id, 'b', l.id, 15G)

        when:
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)

        then:
        !(offerStatus(o) in ['PENDING', 'COUNTERED'])
        bells(buyer, 'OFFER_REJECTED').isEmpty()
    }

    def "a buy-order fill closes offers, including a countered negotiation"() {
        given:
        def seller = user('s'); def loser = user('l'); def buyer = user('b')
        def it = item()
        def l = row(seller, it, '20')
        def o = offerService.makeOffer(loser.id, 'l', l.id, 10G)
        def counter = offerService.counterOffer(seller.id, o.id, 18G)

        when:
        buyOrderService.create(buyer.id, 'b', it.id, null, null, 25G, 1)

        then:
        fresh(l).buyerUserId == buyer.id
        offerStatus(counter) == 'EXPIRED'
        offerStatus(o) == 'CLOSED'
        offerService.liveOfferByBuyerForListing(loser.id, l.id) == null
    }

    def "accepting one offer closes the others once each"() {
        given:
        def seller = user('s'); def a = user('a'); def b = user('b')
        def l = row(seller, item(), '20')
        def oa = offerService.makeOffer(a.id, 'a', l.id, 15G)
        def ob = offerService.makeOffer(b.id, 'b', l.id, 16G)

        when:
        offerService.acceptOffer(seller.id, ob.id)

        then:
        offerStatus(ob) == 'ACCEPTED'
        offerStatus(oa) == 'EXPIRED'
        bells(a, 'OFFER_REJECTED').size() == 1
        bells(b, 'OFFER_REJECTED').isEmpty()
    }

    def "banning the seller closes a countered negotiation too"() {
        given:
        def admin = user('adm', '0', 'ADMIN'); def seller = user('s'); def buyer = user('b')
        def l = row(seller, item(), '20')
        def o = offerService.makeOffer(buyer.id, 'b', l.id, 10G)
        def counter = offerService.counterOffer(seller.id, o.id, 18G)

        when:
        adminService.banUser(admin.id, seller.id, 'test')

        then:
        !(offerStatus(o) in ['PENDING', 'COUNTERED'])
        !(offerStatus(counter) in ['PENDING', 'COUNTERED'])
    }

    def "a sale nobody answered in time does not count against the seller's response rate"() {
        given: "five answered offers from three buyers, then one listing sold by Buy Now with an offer waiting"
        def seller = user('s'); def buyer = user('b')
        def bidders = [buyer, user('b'), user('b')]
        5.times {
            def x = row(seller, item(), '20')
            def o = offerService.makeOffer(bidders[it % 3].id, 'b', x.id, 10G)
            offerService.rejectOffer(seller.id, o.id)
        }
        def l = row(seller, item(), '20'); def loser = user('l')
        offerService.makeOffer(loser.id, 'l', l.id, 10G)

        when:
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)

        then:
        offerService.responseRatePct(seller.id) == 100.0d
    }

    def "an offer that lands while the listing is being bought never stays pending"() {
        expect:
        (1..6).every {
            def seller = user('s'); def loser = user('l'); def buyer = user('b')
            def l = row(seller, item(), '20')
            race([{ offerService.makeOffer(loser.id, 'l', l.id, 15G) },
                  { purchaseService.buy(wallet(buyer).id, buyer.id, l.id) }])
            fresh(l).status != 'SOLD' || offerRepo.findLiveByBuyerAndListing(loser.id, l.id).isEmpty()
        }
    }

    // ── one copy, one sale ──────────────────────────────────────────────

    def "a Steam copy that is sold and still waiting to be sent can't be listed again"() {
        given:
        def seller = user('s'); def buyer = user('b')
        def asset = String.valueOf(++seq)
        def it = item()
        def l = row(seller, it, '20', assetId: asset)
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)

        when:
        listingService.createListing(new Listing(item: it, sellerUserId: seller.id, sellerName: 's', condition: '',
            price: 21G, status: 'ACTIVE', listingType: 'BUY_NOW', assetId: asset))

        then:
        def e = thrown(BadRequestException)
        e.code == 'ALREADY_SOLD'
        listingRepo.findAll().count { it.assetId == asset } == 1
    }

    def "once that sale is cancelled the copy can be listed again"() {
        given:
        def seller = user('s'); def buyer = user('b')
        def asset = String.valueOf(++seq)
        def it = item()
        def l = row(seller, it, '20', assetId: asset)
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
        def t = tradeRepo.findByListingId(l.id); t.state = 'CANCELLED'; tradeRepo.save(t)

        when:
        def again = listingService.createListing(new Listing(item: it, sellerUserId: seller.id, sellerName: 's',
            condition: '', price: 21G, status: 'ACTIVE', listingType: 'BUY_NOW', assetId: asset))

        then:
        again.id != null
    }

    def "two simultaneous listings of one copy leave one"() {
        given:
        def seller = user('s'); def asset = String.valueOf(++seq); def skin = item()
        def make = { listingService.createListing(new Listing(item: skin, sellerUserId: seller.id, sellerName: 's',
            condition: '', price: 21G, status: 'ACTIVE', listingType: 'BUY_NOW', assetId: asset)) }

        when:
        def out = race([make, make, make])

        then:
        out.count { it == 'ok' } == 1
        listingRepo.findAll().count { x -> x.assetId == asset && x.status == 'ACTIVE' } == 1
    }

    def "cancel racing Buy Now: the item is sold or withdrawn, and money moves only if sold"() {
        expect:
        (1..6).every {
            def seller = user('s'); def buyer = user('b', '50.00')
            def l = row(seller, item(), '20')
            race([{ sellService.cancelListing(seller.id, l.id) },
                  { purchaseService.buy(wallet(buyer).id, buyer.id, l.id) }])
            def end = fresh(l)
            end.status == 'SOLD' && ((end.buyerUserId == buyer.id && wallet(buyer).balance == 30G) ||
                (end.buyerUserId == seller.id && wallet(buyer).balance == 50G))
        }
    }

    // ── who may sell ────────────────────────────────────────────────────

    def "a listing created while the seller is away stays off the market until they return"() {
        given:
        def seller = user('s'); def it = item()
        row(seller, it, '30')
        listingService.setAwayMode(seller.id, true, System.currentTimeMillis() + 86_400_000L)

        when:
        def l = listingService.createListing(new Listing(item: it, sellerUserId: seller.id, sellerName: 's',
            condition: '', price: 21G, status: 'ACTIVE', listingType: 'BUY_NOW'))

        then:
        Boolean.TRUE.equals(fresh(l).hidden)

        when:
        listingService.setAwayMode(seller.id, false)

        then:
        !Boolean.TRUE.equals(fresh(l).hidden)
    }

    def "a bot deposit that lands while the seller is away does not go on sale"() {
        given:
        def seller = user('s'); def it = item()
        listingService.setAwayMode(seller.id, true, System.currentTimeMillis() + 86_400_000L)
        def l = row(seller, it, '21', status: 'PENDING_ESCROW')

        when:
        def escrow = org.springframework.test.util.AopTestUtils.getUltimateTargetObject(steamEscrowService)
        def activated = escrow.activateListing(l.id)

        then:
        fresh(l).status == 'ACTIVE'
        Boolean.TRUE.equals(fresh(l).hidden)

        and: "the seller is told it is hidden, not that it is live"
        escrow.liveMessage(activated, 'live').contains('Away Mode')
    }

    def "a banned seller's bot deposit never goes on sale"() {
        given:
        def admin = user('adm', '0', 'ADMIN'); def seller = user('s')
        def l = row(seller, item(), '21', status: 'PENDING_ESCROW')
        adminService.banUser(admin.id, seller.id, 'test')

        when:
        org.springframework.test.util.AopTestUtils.getUltimateTargetObject(steamEscrowService).activateListing(l.id)

        then:
        fresh(l).status != 'ACTIVE'
    }

    def "a buy order never buys from someone the buyer blocked, or who blocked the buyer"() {
        given:
        def seller = user('s'); def buyer = user('b'); def it = item()
        def l = row(seller, it, '10')
        sellerBlocks ? userBlockService.block(seller.id, buyer.id) : userBlockService.block(buyer.id, seller.id)

        when: "the order looks at existing listings, and a new listing looks at the order"
        buyOrderService.create(buyer.id, 'b', it.id, null, null, 15G, 2)
        buyOrderService.tryMatch(fresh(l))

        then:
        fresh(l).status == 'ACTIVE'
        wallet(buyer).balance == 1000G

        where:
        sellerBlocks << [true, false]
    }

    // ── buy orders ──────────────────────────────────────────────────────

    def "a buy order fills from a listing already on sale once the buyer adds money"() {
        given:
        def seller = user('s'); def buyer = user('b', '0'); def it = item()
        def l = row(seller, it, '10')
        def order = buyOrderService.create(buyer.id, 'b', it.id, null, null, 15G, 1)
        assert fresh(l).status == 'ACTIVE'

        when:
        setBalance(buyer, '50.00')
        buyOrderService.sweepCrossedOrders()

        then:
        fresh(l).buyerUserId == buyer.id
        buyOrderRepo.findById(order.id).get().status == 'FILLED'
        wallet(buyer).balance == 40G
    }

    def "bids nobody can pay are not shown as demand and don't queue ahead of real ones"() {
        given:
        def seller = user('s'); def it = item(); def real = user('real', '20')
        55.times { n -> buyOrderService.create(user('fake', '0').id, 'f', it.id, null, null, 500G, 1) }
        def order = buyOrderService.create(real.id, 'r', it.id, null, null, 12G, 1)

        expect:
        buyOrderService.bestBidForItem(it.id) == 12G
        buyOrderService.publicBookForItem(it.id, 50)*.price == [12G]
        buyOrderService.countActiveForItem(it.id) == 1
        buyOrderService.bulkDemandByItemIds([it.id])[it.id].bestBid == 12G
        buyOrderService.countAheadInQueue(it.id, 12G, buyOrderRepo.findById(order.id).get().createdAt) == 0

        when:
        def l = listingService.createListing(new Listing(item: it, sellerUserId: seller.id, sellerName: 's',
            condition: '', price: 11G, status: 'ACTIVE', listingType: 'BUY_NOW'))

        then:
        fresh(l).buyerUserId == real.id
    }

    // ── auctions ────────────────────────────────────────────────────────

    def "the same money can't lead two auctions"() {
        given:
        def s = user('s'); def b = user('b', '100')
        def a1 = auction(s, item(), '10'); def a2 = auction(s, item(), '10')
        bidService.placeBid(b.id, 'b', a1.id, 80G)

        when:
        bidService.placeBid(b.id, 'b', a2.id, 30G)

        then:
        def e = thrown(BadRequestException)
        e.code == 'INSUFFICIENT_BALANCE'

        when: "what is left over is still usable"
        bidService.placeBid(b.id, 'b', a2.id, 20G)

        then:
        fresh(a2).currentBidderId == b.id

        when: "being outbid frees the money"
        def rival = user('r', '500')
        bidService.placeBid(rival.id, 'r', a1.id, 90G)
        bidService.placeBid(b.id, 'b', a2.id, 60G)

        then:
        fresh(a2).currentBidderId == b.id
    }

    def "an auto-bid cap is money committed as well"() {
        given:
        def s = user('s'); def b = user('b', '100')
        def a1 = auction(s, item(), '10'); def a2 = auction(s, item(), '10')
        bidService.placeBid(b.id, 'b', a1.id, 10G, 90G)

        when:
        bidService.placeBid(b.id, 'b', a2.id, 11G)

        then:
        thrown(BadRequestException)

        when:
        bidService.cancelAutoBid(b.id, bidRepo.findByListing(a1.id).first().id)
        bidService.placeBid(b.id, 'b', a2.id, 90G)

        then:
        fresh(a2).currentBidderId == b.id
    }

    def "simultaneous bids with the same money on two auctions: one is refused"() {
        expect:
        (1..5).every { n ->
            def s = user('s'); def b = user('b', '100')
            def a1 = auction(s, item(), '10'); def a2 = auction(s, item(), '10')
            race([{ bidService.placeBid(b.id, 'b', a1.id, 80G) }, { bidService.placeBid(b.id, 'b', a2.id, 80G) }])
            [a1, a2].count { x -> fresh(x).currentBidderId == b.id } == 1
        }
    }

    def "banning the top bidder gives the auction back to the next bidder, at their own bid"() {
        given:
        def admin = user('adm', '0', 'ADMIN'); def s = user('s'); def honest = user('h'); def crook = user('c')
        def a = auction(s, item(), '10')
        bidService.placeBid(honest.id, 'h', a.id, 20G)
        bidService.placeBid(crook.id, 'c', a.id, 500G)

        when:
        adminService.banUser(admin.id, crook.id, 'shill')

        then:
        fresh(a).currentBidderId == honest.id
        fresh(a).currentBid == 20G
        bidRepo.findByListing(a.id).find { it.bidderUserId == honest.id }.status == 'WINNING'
        bidRepo.findByListing(a.id).find { it.bidderUserId == crook.id }.status == 'CANCELLED'

        when: "and it settles to them"
        endNow(a)
        bidService.sweepExpired()

        then:
        fresh(a).buyerUserId == honest.id
        wallet(honest).balance == 980G
    }

    def "banning the only bidder reopens the auction at its starting price"() {
        given:
        def admin = user('adm', '0', 'ADMIN'); def s = user('s'); def crook = user('c')
        def a = auction(s, item(), '10')
        bidService.placeBid(crook.id, 'c', a.id, 500G)

        when:
        adminService.banUser(admin.id, crook.id, 'shill')

        then:
        fresh(a).currentBidderId == null
        fresh(a).currentBid == null
        fresh(a).bidCount == 0
    }

    def "a bid racing the closing sweep never ends with a sold auction led by someone else"() {
        expect:
        (1..5).every {
            def s = user('s'); def b1 = user('b1'); def b2 = user('b2')
            def a = auction(s, item(), '10')
            bidService.placeBid(b1.id, 'b1', a.id, 10G)
            endNow(a)
            race([{ bidService.sweepExpired() }, { bidService.sweepExpired() }, { bidService.placeBid(b2.id, 'b2', a.id, 50G) }])
            bidService.sweepExpired()
            def end = fresh(a)
            end.buyerUserId == b1.id && wallet(b1).balance == 990G && wallet(b2).balance == 1000G &&
                tradeRepo.findAllByListingId(a.id).size() == 1
        }
    }

    // ── floor, alerts, saved searches ───────────────────────────────────

    def "a one-dollar auction is not the floor of an item that sells for twenty"() {
        given:
        def s = user('s'); def it = item()
        row(s, it, '20'); auction(s, it, '1')

        expect:
        listingRepo.minPriceForItem(it.id) == 20G
    }

    def "an item with only an auction still reads as listed, at the live bid"() {
        given:
        def s = user('s'); def b = user('b'); def it = item()
        def a = auction(s, it, '1')

        expect:
        listingRepo.minPriceForItem(it.id) == 1G

        when:
        bidService.placeBid(b.id, 'b', a.id, 7G)

        then:
        listingRepo.minPriceForItem(it.id) == 7G
    }

    def "a price alert is not used up by an auction's opening price"() {
        given:
        def s = user('s'); def w = user('w'); def it = item()
        auction(s, it, '1')
        it = itemRepo.findById(it.id).get(); it.lowestPrice = 1G; it.isListed = true; itemRepo.save(it)
        def alert = watchlistAlertService.upsertAlert(w.id, it.id, 5G)

        when:
        watchlistAlertService.sweep()

        then:
        alertRepo.findById(alert.id).get().status == 'ACTIVE'

        when: "someone really sells at that price"
        row(s, it, '4')
        listingFloorRefreshService.refreshItem(it.id)
        watchlistAlertService.sweep()

        then:
        alertRepo.findById(alert.id).get().status == 'FIRED'
        bells(w, 'WATCHLIST_PRICE_DROP').first().body.contains('4.00')
    }

    def "a price cut that brings a listing into a saved search tells its owner, once"() {
        given:
        def s = user('s'); def w = user('w'); def it = item()
        savedSearchRepo.save(new SavedSearch(userId: w.id, name: 'cheap', q: it.name, category: 'All', rarity: 'All',
            sort: 'price_asc', minPrice: '', maxPrice: '10', listingType: 'ALL'))
        def l = listingService.createListing(new Listing(item: it, sellerUserId: s.id, sellerName: 's', condition: '',
            price: 15G, status: 'ACTIVE', listingType: 'BUY_NOW'))
        assert bells(w, 'LISTING_MATCH').isEmpty()

        when:
        listingService.bulkAdjustPrices(s.id, -40G)
        listingService.bulkAdjustPrices(s.id, -10G)

        then:
        fresh(l).price == 8.1G
        bells(w, 'LISTING_MATCH').size() == 1
    }

    def "beside the watcher's own copy, an auction bid does not use up a price alert"() {
        given:
        def s = user('s'); def w = user('w'); def it = item()
        row(w, it, '1')
        auction(s, it, '1.50')
        listingFloorRefreshService.refreshItem(it.id)
        def alert = watchlistAlertService.upsertAlert(w.id, it.id, 2G)

        when: "the page says alerts follow other sellers' buy-now prices"
        watchlistAlertService.sweep()

        then:
        alertRepo.findById(alert.id).get().status == 'ACTIVE'

        when: "somebody else lists one to buy now"
        row(s, it, '1.80')
        watchlistAlertService.sweep()

        then:
        alertRepo.findById(alert.id).get().status == 'FIRED'
    }

    def "a price alert waits out a blocked seller's copy, then names the price the watcher can see"() {
        given:
        def bad = user('bad'); def s = user('s'); def w = user('w'); def it = item()
        userBlockService.block(w.id, bad.id)
        row(bad, it, '2')
        auction(s, it, '1')
        def alert = watchlistAlertService.upsertAlert(w.id, it.id, 5G)
        listingFloorRefreshService.refreshItem(it.id)

        when: "only the hidden-to-them copy and an auction's opening bid are under the target"
        watchlistAlertService.sweep()

        then:
        alertRepo.findById(alert.id).get().status == 'ACTIVE'
        bells(w, 'WATCHLIST_PRICE_DROP').isEmpty()

        when:
        row(s, it, '4')
        watchlistAlertService.sweep()
        watchlistAlertService.sweep()

        then:
        bells(w, 'WATCHLIST_PRICE_DROP')*.body == ['Floor price reached $4.00 (target $5.00)']
    }

    def "an ending auction calls only the watchers who can see it and bid on it"() {
        given:
        def s = user('s'); def w = user('w'); def blocker = user('x'); def bidder = user('b')
        def open = item(); def away = item()
        [s, w, blocker].each { u -> watchlistAlertService.upsertAlert(u.id, open.id, 0.5G) }
        watchlistAlertService.upsertAlert(w.id, away.id, 0.5G)
        userBlockService.block(blocker.id, s.id)
        def shown = auction(s, open, '5')
        def hidden = auction(s, away, '5')
        bidService.placeBid(bidder.id, 'b', shown.id, 5G, null)
        [shown, hidden].each { l ->
            def x = fresh(l); x.expiresAt = System.currentTimeMillis() + 300_000L; x.hidden = l.is(hidden); listingRepo.save(x)
        }

        when:
        bidService.sweepEndingSoon()

        then:
        bells(w, 'AUCTION_ENDING')*.refId == [shown.id]
        bells(bidder, 'AUCTION_ENDING')*.refId == [shown.id]
        bells(s, 'AUCTION_ENDING').isEmpty()
        bells(blocker, 'AUCTION_ENDING').isEmpty()

        when: "the seller shows the hidden one again before it ends"
        def x = fresh(hidden); x.hidden = false; listingRepo.save(x)
        bidService.sweepEndingSoon()

        then:
        bells(w, 'AUCTION_ENDING')*.refId as Set == [shown.id, hidden.id] as Set
    }

    def "standing listings do not ring an old saved search whose words now reach a category"() {
        given:
        def s = user('s'); def w = user('w'); def it = item()
        def l = row(s, it, '9')
        savedSearchRepo.save(new SavedSearch(userId: w.id, name: 'old', q: "hats ${it.name}", category: 'All', rarity: 'All',
            sort: 'price_asc', minPrice: '', maxPrice: '', listingType: 'ALL'))

        when:
        listingService.bulkAdjustPrices(s.id, -10G)

        then:
        bells(w, 'LISTING_MATCH').isEmpty()

        when:
        def n = listingService.createListing(new Listing(item: it, sellerUserId: s.id, sellerName: 's', condition: '',
            price: 20G, status: 'ACTIVE', listingType: 'BUY_NOW'))

        then: "a new one rings once and opens on that copy, not the cheapest"
        bells(w, 'LISTING_MATCH')*.path == ["/item/${it.id}?listing=${n.id}".toString()]
    }
}

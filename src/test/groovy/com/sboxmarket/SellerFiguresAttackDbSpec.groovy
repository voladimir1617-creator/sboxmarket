package com.sboxmarket

import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.ProfileController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification
import spock.lang.Unroll

/** A seller's public figures against someone with a few spare accounts, and
 *  the figures that stood next to each other and disagreed. */
@SpringBootTest
@ActiveProfiles("test")
class SellerFiguresAttackDbSpec extends Specification {

    private static final long HOUR = 3_600_000L

    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired OfferRepository offers
    @Autowired TradeRepository trades
    @Autowired PurchaseService purchaseService
    @Autowired OfferService offerService
    @Autowired TradeService tradeService
    @Autowired SellService sellService
    @Autowired ListingController listingController
    @Autowired ProfileController profileController

    static long seq = System.nanoTime() % 1_000_000_000L
    long now = System.currentTimeMillis()

    private SteamUser user() {
        def n = ++seq
        def u = userRepo.save(new SteamUser(steamId64: '7656117' + String.valueOf(n).padLeft(10, '0'),
            displayName: "fa-${n}", tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 1000.00G, currency: 'USD'))
        u
    }
    private Listing listing(SteamUser s) {
        def item = itemRepo.save(new Item(name: "Attack ${++seq}", category: 'Hats', rarity: 'Standard', lowestPrice: 0G))
        listingRepo.save(new Listing(item: item, sellerUserId: s.id, sellerName: 's', condition: '', price: 6.00G,
            status: 'ACTIVE', listingType: 'BUY_NOW'))
    }
    private Offer offer(Listing l, Long buyer, long hours, String status = 'PENDING', Long answeredAfter = null) {
        long at = now - hours * HOUR
        offers.save(new Offer(listingId: l.id, buyerUserId: buyer, sellerUserId: l.sellerUserId, amount: 5.00G,
            askingPrice: 6.00G, status: status, author: 'USER', createdAt: at, updatedAt: at + (answeredAfter ?: 0L)))
    }
    private Trade buy(SteamUser b, Listing l) {
        purchaseService.buy(walletRepo.findByUsername("steam_${b.steamId64}".toString()).id, b.id, l.id)
        trades.findByListingId(l.id)
    }
    private Trade finish(SteamUser b, Listing l) {
        def t = buy(b, l)
        tradeService.sellerAccept(l.sellerUserId, t.id)
        tradeService.sellerMarkSent(l.sellerUserId, t.id)
        tradeService.buyerConfirm(b.id, t.id)
        t
    }
    private MockHttpServletRequest as(SteamUser u) {
        def req = new MockHttpServletRequest()
        req.getSession(true).setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        req
    }
    private Map counts(SteamUser s) {
        offers.sellerResponsesByBuyer(s.id).collectEntries { [(it[0]): [it[1], it[2]]] }
    }

    @Unroll
    def "offers closed by a sale do not count as ignored when the #who then cancels it"() {
        given:
        def s = user(); def rival = user(); def l = listing(s)
        offer(l, 41L, 0)
        offer(l, 42L, 48)

        when:
        def t = buy(rival, l)
        then: 'closed by the sale, both as lapsed'
        offers.findByListingId(l.id)*.status == ['EXPIRED', 'EXPIRED']
        counts(s) == [:]

        when:
        tradeService.cancel(who == 'buyer' ? rival.id : s.id, t.id, 'changed my mind')
        then:
        counts(s) == [:]

        when: 'the seller lists the returned item again'
        sellService.relist(s.id, 's', l.id, 6G, 'BUY_NOW', null, null, null, null)
        then:
        counts(s) == [:]

        where:
        who << ['buyer', 'seller']
    }

    def "offers that lost to an accepted one stay out when that trade is cancelled"() {
        given:
        def s = user(); def winner = user(); def l = listing(s)
        def won = offer(l, winner.id, 1)
        offer(l, 42L, 1)

        when:
        offerService.acceptOffer(s.id, won.id)
        tradeService.cancel(winner.id, trades.findByListingId(l.id).id, 'changed my mind')

        then:
        counts(s) == [(winner.id): [1L, 1L]]
    }

    def "a sale that came after an offer had lapsed does not excuse it"() {
        given: 'one ignored to the end, then the item sells and the trade is cancelled'
        def s = user(); def b = user(); def l = listing(s)
        offer(l, 41L, 200, 'EXPIRED', 168 * HOUR)

        when:
        tradeService.cancel(b.id, buy(b, l).id, 'changed my mind')

        then:
        counts(s) == [(41L): [1L, 0L]]
    }

    def "the stall's recent sales, its sold count and My Stall agree while a sale is open"() {
        given:
        def s = user(); def b = user()
        def done = listing(s); finish(b, done)
        def doneAt = listingRepo.findById(done.id).get().soldAt
        Thread.sleep(5)
        buy(b, listing(s))

        when:
        def recent = listingController.publicStallSold(s.id, 200).body
        def seller = listingController.publicStall(s.id, new MockHttpServletRequest()).body.seller
        def mine = listingController.myStallEarnings(as(s)).body

        then: 'the public stall lists what it counts'
        recent*.listingId == [done.id]
        seller.soldCount == 1L
        seller.completedTrades == 1L
        seller.lastSoldAt == doneAt

        and: 'the seller sees both and is told how many are open'
        mine.soldLifetime == 2L
        mine.soldOpen == 1L
    }

    def "one account sending offers by the dozen does not push other buyers out of the response time"() {
        given:
        def s = user(); def l = listing(s)
        [41L, 42L, 43L].each { offer(l, it, 100, 'REJECTED', HOUR) }
        60.times { offer(l, 66L, 20, 'REJECTED', 9 * HOUR) }

        expect: 'the median of 1h, 1h, 1h and 9h'
        offerService.typicalResponseMs(s.id) == HOUR
    }

    def "one buyer confirming late does not set the seller's delivery or ship time alone"() {
        given: 'three buyers served in an hour, then one account buys five cheap items and sits on them'
        def s = user()
        def trade = { long buyer, long hours ->
            trades.save(new Trade(listingId: 900_000_000L + (++seq), itemId: 1L, itemName: 'x', buyerUserId: buyer,
                sellerUserId: s.id, price: 0.01G, state: 'VERIFIED', createdAt: now - 100 * HOUR,
                updatedAt: now, settledAt: now, sentAt: now - (100 - hours) * HOUR, deliveredAt: now - (100 - hours) * HOUR))
        }
        [41L, 42L, 43L].each { trade(it, 1) }
        5.times { trade(66L, 90) }

        expect:
        tradeService.typicalDeliveryMsBulk([s.id])[s.id] == HOUR
        tradeService.typicalShipMsBulk([s.id])[s.id] == HOUR
        tradeService.typicalShipMs(s.id) == HOUR
    }

    def "a buyer cannot take their trade link away while a seller still has to send"() {
        given: 'without it the seller can only cancel or time out, and both count against them'
        def s = user(); def b = user()
        def t = buy(b, listing(s))

        when:
        profileController.setTradeUrl([tradeUrl: ''], as(b))
        then:
        def e = thrown(BadRequestException)
        e.code == 'TRADE_URL_IN_USE'
        userRepo.findById(b.id).get().tradeUrl

        when: 'the trade is over'
        tradeService.cancel(b.id, t.id, 'changed my mind')
        profileController.setTradeUrl([tradeUrl: ''], as(b))
        then:
        userRepo.findById(b.id).get().tradeUrl == null
    }
}

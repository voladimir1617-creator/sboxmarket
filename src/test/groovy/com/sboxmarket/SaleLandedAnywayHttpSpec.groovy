package com.sboxmarket

import com.sboxmarket.config.LostReplyFilter
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.BidService
import com.sboxmarket.service.BuyOrderService
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.http.MediaType
import org.springframework.jdbc.datasource.DelegatingDataSource
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders as Req
import spock.lang.Specification
import spock.lang.Unroll

import javax.sql.DataSource
import java.lang.reflect.InvocationHandler
import java.lang.reflect.InvocationTargetException
import java.lang.reflect.Proxy
import java.sql.Connection
import java.sql.SQLException
import java.util.concurrent.atomic.AtomicLong

/**
 * The connection to the database is cut while a sale commits. The sale may be
 * saved or not, and the app sees the same error either way. The buyer must be
 * told which it was, and what waited for the commit must happen exactly once.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:sale-landed;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@AutoConfigureMockMvc
@ActiveProfiles("test")
class SaleLandedAnywayHttpSpec extends Specification {

    /** Cuts the connection at the next commit, on this thread, that holds a
     *  PURCHASE row: 'landed' saves it first, 'gone' does not, 'down' saves it
     *  and then lets nobody reach the database. */
    static class Cut {
        static final ThreadLocal<String> NEXT = new ThreadLocal<>()
        static final ThreadLocal<Boolean> DOWN = new ThreadLocal<>()

        static Connection wrap(Connection real) {
            boolean sale = false
            Proxy.newProxyInstance(Cut.classLoader, [Connection] as Class[], { p, m, args ->
                if (m.name == 'prepareStatement' && args[0].toString().toLowerCase().startsWith('insert into transactions')) sale = true
                if (m.name == 'commit' && sale && NEXT.get()) {
                    def how = NEXT.get()
                    NEXT.remove()
                    if (how == 'gone') real.rollback() else real.commit()
                    if (how == 'down') DOWN.set(true)
                    throw new SQLException('An I/O error occurred while sending to the backend.', '08006')
                }
                try { return m.invoke(real, args) } catch (InvocationTargetException e) { throw e.targetException }
            } as InvocationHandler) as Connection
        }
    }

    @TestConfiguration
    static class Config {
        @Bean static BeanPostProcessor cuttable() {
            new BeanPostProcessor() {
                @Override Object postProcessAfterInitialization(Object bean, String name) {
                    if (!(bean instanceof DataSource)) return bean
                    new DelegatingDataSource((DataSource) bean) {
                        @Override Connection getConnection() {
                            if (Cut.DOWN.get()) throw new SQLException('Connection refused', '08001')
                            Cut.wrap(super.getConnection())
                        }
                    }
                }
            }
        }
    }

    @Autowired MockMvc mvc
    @Autowired LostReplyFilter filter
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired CartItemRepository cartRepo
    @Autowired BuyOrderRepository orderRepo
    @Autowired OfferRepository offerRepo
    @Autowired NotificationRepository bellRepo
    @Autowired BidService bidService
    @Autowired BuyOrderService buyOrderService

    static final AtomicLong SEQ = new AtomicLong(1)

    SteamUser buyer, seller
    Listing copy

    def setup() {
        filter.startedAt = 0L
        buyer = user(); seller = user(); copy = listing()
    }

    def cleanup() { Cut.NEXT.remove(); Cut.DOWN.remove() }

    private SteamUser user() {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656117' + String.valueOf(n).padLeft(10, '0'), displayName: "cut-${n}".toString(),
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }
    private Listing listing(Map extra = [:]) {
        def it1 = itemRepo.save(new Item(name: "Cut ${SEQ.getAndIncrement()}".toString(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 5G, isListed: true, iconEmoji: 'H'))
        listingRepo.save(new Listing([item: it1, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 5G, status: 'ACTIVE', listingType: 'BUY_NOW'] + extra))
    }
    private Listing auction(Map extra) {
        listing([listingType: 'AUCTION', buyNowPrice: 5G, bidCount: 0] + extra)
    }
    private Map post(String path, Map body, String key = null, String cut = null, Long check = null, SteamUser by = buyer) {
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, by.id)
        def req = Req.post(path).session(session).contentType(MediaType.APPLICATION_JSON).content(JsonOutput.toJson(body))
        if (key) req.header('X-Request-Key', key)
        if (check != null) req.header('X-Request-Check', String.valueOf(check))
        if (cut) Cut.NEXT.set(cut)
        try {
            def r = mvc.perform(req).andReturn().response
            return [status: r.status, json: new JsonSlurper().parseText(r.contentAsString)]
        } finally {
            Cut.DOWN.remove()
        }
    }
    private Map buy(String cut, String key = null) { post("/api/listings/${copy.id}/buy", [expectedPrice: '5.00'], key, cut) }
    private Map checkout(String cut, List<Listing> all = [copy]) {
        post('/api/cart/checkout', [listingIds: all*.id, expectedPrices: all.collectEntries { [(it.id.toString()): '5.00'] }], null, cut)
    }

    private BigDecimal balance() { walletRepo.findByUsername("steam_${buyer.steamId64}".toString()).balance }
    private List<String> bells(SteamUser u) { bellRepo.findAll().findAll { it.userId == u.id }*.kind.sort() }
    private int sold(Listing l = copy) { itemRepo.findById(l.item.id).get().totalSold }
    private void soldOnce() {
        assert listingRepo.findById(copy.id).get().buyerUserId == buyer.id
        assert balance() == 95G
        assert txRepo.findAll().count { it.type == 'PURCHASE' && it.listingId == copy.id } == 1
        assert tradeRepo.findAll().count { it.listingId == copy.id } == 1
        assert bells(seller) == ['TRADE_REQUESTED']
        assert sold() == 1
    }
    private void nothingSold() {
        assert listingRepo.findById(copy.id).get().status == 'ACTIVE'
        assert balance() == 100G
        assert txRepo.findAll().every { it.listingId != copy.id }
        assert bells(seller) == [] && bells(buyer) == []
        assert sold() == 0
    }

    def "Buy Now that went through behind a cut connection says so, and is finished once"() {
        given:
        def other = user()
        [buyer, other].each { cartRepo.save(new CartItem(userId: it.id, listingId: copy.id)) }

        when:
        def r = buy('landed')

        then:
        r.status == 200
        r.json.listingId == copy.id
        (r.json.newBalance as BigDecimal) == 95G
        r.json.tradeOpened == true
        soldOnce()
        bells(buyer) == ['TRADE_OPENED']
        bells(other) == ['CART_ITEM_SOLD']
        cartRepo.findAll().every { it.listingId != copy.id }

        and: 'pressed again, it is sold and costs nothing'
        buy(null).status == 409
        soldOnce()
    }

    def "a cart row that went through behind a cut connection counts as bought"() {
        given:
        def second = listing()

        when:
        def r = checkout('landed', [copy, second])

        then:
        r.json.results*.status == ['OK', 'OK']
        r.json.successful == 2
        r.json.failed == 0
        (r.json.totalSpent as BigDecimal) == 10G
        balance() == 90G
        sold() == 1 && sold(second) == 1
        bells(seller) == ['TRADE_REQUESTED'] * 2
    }

    def "a house item that went through is in the inventory, with one bell"() {
        given:
        copy = listing(sellerUserId: null, sellerName: 'SkinBox')

        when:
        def r = buy('landed')

        then:
        r.status == 200
        r.json.tradeOpened == false
        bells(buyer) == ['ITEM_PURCHASED']
        sold() == 1
    }

    @Unroll
    def "an ordinary failure is still a failure: the #where commit saved nothing"() {
        when:
        def r = where == 'cart' ? checkout('gone') : buy('gone')

        then:
        if (where == 'cart') {
            assert r.json.results*.status == ['FAILED']
            assert r.json.results*.code == ['INTERNAL_ERROR']
            assert r.json.successful == 0 && r.json.failed == 1 && r.json.unknown == 0
        } else {
            assert r.status == 500
            assert r.json.code == 'INTERNAL_ERROR'
        }
        nothingSold()

        and: 'and the next try buys it'
        buy(null).status == 200
        soldOnce()

        where:
        where << ['Buy Now', 'cart']
    }

    def "when nobody can look it up the buyer is told it is not known, and where to check"() {
        given:
        def key = UUID.randomUUID().toString()

        when:
        def r = buy('down', key)

        then:
        r.status == 500
        r.json.code == 'REQUEST_UNKNOWN'
        r.json.message == 'We could not confirm this purchase, so you may have been charged. Check Trades before you try again.'

        and: 'the same press gets the same answer and is not run again'
        def again = post("/api/listings/${copy.id}/buy", [expectedPrice: '5.00'], key)
        again.status == 500 && again.json == r.json
        def check = post("/api/listings/${copy.id}/buy", [expectedPrice: '5.00'], key, null, 10L)
        check.status == 500 && check.json == r.json
        balance() == 95G
    }

    def "a cart row nobody can look up is neither bought nor failed"() {
        when:
        def r = checkout('down')

        then:
        r.json.results*.status == ['UNKNOWN']
        r.json.results*.code == ['REQUEST_UNKNOWN']
        r.json.results[0].error.contains('Check Trades')
        [r.json.successful, r.json.failed, r.json.unknown] == [0, 0, 1]
    }

    def "Buy Now on an auction answers with the truth too"() {
        given:
        copy = auction(expiresAt: System.currentTimeMillis() + 3600_000L)

        when:
        def r = post("/api/bids/listing/${copy.id}/buy-now", [expectedPrice: '5.00'], null, cut)

        then:
        r.status == status
        if (cut == 'landed') { assert r.json.buyerUserId == buyer.id; soldOnce() } else nothingSold()

        where:
        cut      | status
        'landed' | 200
        'gone'   | 500
    }

    def "an auction that closed behind a cut connection still tells both sides, once"() {
        given:
        copy = auction(expiresAt: System.currentTimeMillis() - 1000L, currentBid: 5G, currentBidderId: buyer.id,
            currentBidderName: buyer.displayName, bidCount: 1)

        when:
        Cut.NEXT.set('landed')
        bidService.sweepExpired()
        bidService.sweepExpired()

        then:
        soldOnce()
        bells(buyer) == ['TRADE_OPENED']
    }

    def "a buy order's fill rings and counts once"() {
        given:
        orderRepo.save(new BuyOrder(buyerUserId: buyer.id, itemId: copy.item.id, maxPrice: 5G, quantity: 1, originalQuantity: 1))

        when:
        Cut.NEXT.set('landed')
        buyOrderService.tryMatch(copy)

        then:
        soldOnce()
        bells(buyer) == ['BUY_ORDER_FILLED']
    }

    // ── Offers ──

    private Offer offer(String author = 'USER') {
        def first = author == 'USER' ? null : offerRepo.save(new Offer(offerFields() + [author: 'USER', status: 'COUNTERED', amount: 3G]))
        offerRepo.save(new Offer(offerFields() + [author: author, status: 'PENDING', amount: 4G, parentOfferId: first?.id]))
    }
    private Map offerFields() {
        [listingId: copy.id, itemId: copy.item.id, itemName: copy.item.name, buyerUserId: buyer.id, buyerName: buyer.displayName,
         sellerUserId: seller.id, askingPrice: 5G]
    }
    private Map accept(Offer o, String cut, String key = null) {
        post("/api/offers/${o.id}/accept", [:], key, cut, null, o.author == 'SELLER' ? buyer : seller)
    }
    private void soldForFour() {
        assert listingRepo.findById(copy.id).get().buyerUserId == buyer.id
        assert balance() == 96G
        assert txRepo.findAll().count { it.type == 'PURCHASE' && it.listingId == copy.id } == 1
        assert tradeRepo.findAll().count { it.listingId == copy.id } == 1
        assert sold() == 1
    }
    private List floor() { itemRepo.findById(copy.item.id).get().with { [it.lowestPrice as BigDecimal, it.supply] } }

    @Unroll
    def "accepting #what that went through behind a cut connection says so, like an uncut one"() {
        given: 'what an ordinary accept answers and rings'
        def plain = accept(offer(author), null)
        def plainBells = [bells(buyer), bells(seller)]
        buyer = user(); seller = user(); copy = listing()
        def o = offer(author)

        when:
        def r = accept(o, 'landed')

        then:
        plain.status == 200
        r.status == 200
        r.json == plain.json + [listingId: copy.id.intValue()]
        r.json.accepted == true && (r.json.finalPrice as BigDecimal) == 4G
        soldForFour()
        offerRepo.findById(o.id).get().status == 'ACCEPTED'
        [bells(buyer), bells(seller)] == plainBells
        floor() == [0G, 0]

        and: 'pressed again, it is refused and costs nothing'
        accept(o, null).status in [400, 409]
        soldForFour()

        where:
        author   | what
        'USER'   | 'an offer'
        'SELLER' | 'a counter'
    }

    @Unroll
    def "accepting #author's price that saved nothing is an ordinary failure, and the next press sells it"() {
        given:
        def o = offer(author)

        when:
        def r = accept(o, 'gone')

        then:
        r.status == 500
        r.json.code == 'INTERNAL_ERROR'
        nothingSold()
        floor() == [5G, 1]
        offerRepo.findById(o.id).get().status == 'PENDING'

        and:
        accept(o, null).status == 200
        soldForFour()

        where:
        author << ['USER', 'SELLER']
    }

    @Unroll
    def "accepting #author's price that nobody can look up says who may have been charged"() {
        when:
        def r = accept(offer(author), 'down')

        then:
        r.status == 500
        r.json.code == 'REQUEST_UNKNOWN'
        r.json.message == message
        balance() == 96G

        where:
        author   | message
        'USER'   | 'We could not confirm this sale, so the buyer may have been charged. Check Trades before you try again.'
        'SELLER' | 'We could not confirm this purchase, so you may have been charged. Check Trades before you try again.'
    }

    @Unroll
    def "an offer accepted by itself: the #cut commit is told as it is"() {
        given:
        copy.maxDiscount = 0.5G
        copy = listingRepo.save(copy)

        when:
        def r = post('/api/offers', [listingId: copy.id, amount: '4.00'], null, cut)

        then:
        r.status == 200
        r.json.status == status
        balance() == left
        sold() == count
        bells(seller) == [bell]

        where:
        cut      | status     | left | count | bell
        'landed' | 'ACCEPTED' | 96G  | 1     | 'TRADE_REQUESTED'
        'gone'   | 'PENDING'  | 100G | 0     | 'OFFER_RECEIVED'
    }

    // ── What else waits for the commit ──

    @Unroll
    def "the item's lowest price and copies are right at once after a cut #where"() {
        given:
        def dearer = listingRepo.save(new Listing(item: copy.item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 9G, status: 'ACTIVE', listingType: 'BUY_NOW'))

        when:
        def r = where == 'cart' ? checkout('landed') : buy('landed')

        then:
        r.status == 200
        dearer.id != null
        floor() == [9G, 1]

        where:
        where << ['cart', 'Buy Now']
    }

    @Unroll
    def "a trade cancel whose commit was #cut leaves the sold count and the money right"() {
        given:
        buy(null)
        def t = tradeRepo.findAll().find { it.listingId == copy.id }
        def before = bells(buyer).size()

        when:
        post("/api/trades/${t.id}/cancel", [reason: 'x'], null, cut, null, seller)

        then:
        tradeRepo.findById(t.id).get().state == state
        balance() == left
        sold() == count
        txRepo.findAll().count { it.type == 'REFUND' && it.listingId == copy.id } == refunds
        (bells(buyer).size() > before) == (refunds == 1)

        and: 'cancelled again, nothing moves twice'
        post("/api/trades/${t.id}/cancel", [reason: 'x'], null, null, null, seller)
        balance() == 100G
        sold() == 0

        where:
        cut      | state                   | left | count | refunds
        'landed' | 'CANCELLED'             | 100G | 0     | 1
        'gone'   | 'PENDING_SELLER_ACCEPT' | 95G  | 1     | 0
    }
}

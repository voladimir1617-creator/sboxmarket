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
     *  wallet row or moves a trade (or writes what ON says): 'landed' saves it first, 'gone' does not,
     *  'down' saves it and then lets nobody reach the database. */
    static class Cut {
        static final ThreadLocal<String> NEXT = new ThreadLocal<>()
        static final ThreadLocal<String> ON = new ThreadLocal<>()
        static final ThreadLocal<Boolean> DOWN = new ThreadLocal<>()
        /** How many such commits to let through first. */
        static final ThreadLocal<Integer> SKIP = new ThreadLocal<>()
        /** What another thread does between the cut and the first look. */
        static final ThreadLocal<Closure> THEN = new ThreadLocal<>()

        static Connection wrap(Connection real) {
            boolean sale = false
            Proxy.newProxyInstance(Cut.classLoader, [Connection] as Class[], { p, m, args ->
                if (m.name == 'prepareStatement' && args[0].toString().toLowerCase() =~ (ON.get() ?: /^(insert into transactions|update trades) /)) sale = true
                if (m.name == 'commit' && sale && NEXT.get() && SKIP.get()) {
                    SKIP.set(SKIP.get() - 1)
                } else if (m.name == 'commit' && sale && NEXT.get()) {
                    def how = NEXT.get()
                    NEXT.remove()
                    if (how == 'gone') real.rollback() else real.commit()
                    if (how == 'down') DOWN.set(true)
                    def then = THEN.get()
                    THEN.remove()
                    if (then) Thread.start(then).join(20_000)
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
    @Autowired AuditLogRepository auditRepo
    @Autowired SupportTicketRepository ticketRepo
    @Autowired SupportMessageRepository messageRepo
    @Autowired BidService bidService
    @Autowired BuyOrderService buyOrderService

    static final AtomicLong SEQ = new AtomicLong(1)

    SteamUser buyer, seller
    Listing copy

    def setup() {
        filter.startedAt = 0L
        buyer = user(); seller = user(); copy = listing()
    }

    def cleanup() { Cut.NEXT.remove(); Cut.DOWN.remove(); Cut.THEN.remove(); Cut.SKIP.remove(); Cut.ON.remove() }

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

    def "a buy order whose purchase was lost does not claim the one its buyer made by hand meanwhile"() {
        given:
        def order = orderRepo.save(new BuyOrder(buyerUserId: buyer.id, itemId: copy.item.id, maxPrice: 5G, quantity: 1, originalQuantity: 1))
        def byHand = null

        when:
        Cut.NEXT.set('gone')
        Cut.THEN.set({ byHand = buy(null) })
        buyOrderService.tryMatch(copy)

        then:
        byHand.status == 200
        soldOnce()
        bells(buyer) == ['TRADE_OPENED']
        orderRepo.findById(order.id).get().with { [it.status, it.quantity] } == ['ACTIVE', 1]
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

    @Unroll
    def "an offer that may have been accepted by itself is not called pending (raised: #raised)"() {
        given:
        copy.maxDiscount = 0.5G
        copy = listingRepo.save(copy)
        def first = raised ? offerRepo.save(new Offer(offerFields() + [author: 'USER', status: 'PENDING', amount: 1G])) : null

        when:
        def r = raised ? post("/api/offers/${first.id}/raise", [amount: '4.00'], null, 'down')
                       : post('/api/offers', [listingId: copy.id, amount: '4.00'], null, 'down')

        then:
        r.status == 500
        r.json.code == 'REQUEST_UNKNOWN'
        r.json.message == 'Your offer was high enough to be accepted at once, but we could not confirm the sale, so you may have been charged. Check Trades and Offers before you try again.'
        balance() == 96G
        txRepo.findAll().count { it.type == 'PURCHASE' && it.listingId == copy.id } == 1

        where:
        raised << [false, true]
    }

    // ── A new offer ──

    /** Writes an offer: a new one, a raise of the buyer's own, or the seller's counter. */
    private Map write(String what, Offer first, String amount, String cut) {
        Cut.ON.set(/^insert into offers /)
        def path = what == 'new' ? '/api/offers' : "/api/offers/${first.id}/${what}".toString()
        post(path, [listingId: copy.id, amount: amount], null, cut, null, what == 'counter' ? seller : buyer)
    }
    private Offer firstOffer(String what) {
        what == 'new' ? null : offerRepo.save(new Offer(offerFields() + [author: 'USER', status: 'PENDING', amount: 1G]))
    }
    private List<Offer> liveOffers() { offerRepo.findAll().findAll { it.listingId == copy.id && it.status == 'PENDING' } }

    @Unroll
    def "an offer (#what) that went through behind a cut connection says so, and rings once"() {
        given:
        def first = firstOffer(what)

        when:
        def r = write(what, first, '3.00', 'landed')

        then:
        r.status == 200
        r.json.status == 'PENDING'
        liveOffers()*.id == [r.json.id as Long]
        bells(what == 'counter' ? buyer : seller) == [bell]

        and: 'pressed again, it is refused and there is still one'
        write(what, first, '3.00', null).status in [400, 409]
        liveOffers().size() == 1

        where:
        what      | bell
        'new'     | 'OFFER_RECEIVED'
        'raise'   | 'OFFER_RECEIVED'
        'counter' | 'OFFER_COUNTERED'
    }

    @Unroll
    def "an offer (#what) that saved nothing is an ordinary failure, and the next press sends it"() {
        given:
        def first = firstOffer(what)

        when:
        def r = write(what, first, '3.00', 'gone')

        then:
        r.status == 500
        r.json.code == 'INTERNAL_ERROR'
        liveOffers()*.id == (first ? [first.id] : [])
        bells(seller) == [] && bells(buyer) == []

        and:
        write(what, first, '3.00', null).status == 200
        liveOffers().size() == 1

        where:
        what << ['new', 'raise', 'counter']
    }

    @Unroll
    def "an offer (#what) that nobody can look up says it may be there"() {
        when:
        def r = write(what, firstOffer(what), '3.00', 'down')

        then:
        r.status == 500
        r.json.code == 'REQUEST_UNKNOWN'
        r.json.message.contains(words)
        r.json.message.endsWith('Check Offers before you try again.')

        where:
        what      | words
        'new'     | 'it may already have been sent'
        'raise'   | 'your offer may already be raised'
        'counter' | 'it may already have been sent'
    }

    @Unroll
    def "an offer (#what) high enough to be accepted by itself still is, when its own commit was cut"() {
        given:
        copy.maxDiscount = 0.5G
        copy = listingRepo.save(copy)

        when:
        def r = write(what, firstOffer(what), '4.00', 'landed')

        then: 'and the answer is the offer, not the sale'
        r.status == 200
        r.json.status == 'ACCEPTED'
        offerRepo.findById(r.json.id as Long).get().status == 'ACCEPTED'
        soldForFour()
        bells(seller) == ['TRADE_REQUESTED']

        where:
        what << ['new', 'raise']
    }

    // ── A staff credit ──

    private SteamUser person(String role) { def u = user(); u.role = role; userRepo.save(u) }
    private Map credit(SteamUser by, String cut) {
        post(by.role == 'CSR' ? "/api/csr/users/${buyer.id}/goodwill" : "/api/admin/users/${buyer.id}/credit", [amount: '3.00', note: 'sorry'], null, cut, null, by)
    }
    private List credits() {
        def w = walletRepo.findByUsername("steam_${buyer.steamId64}".toString())
        [w.balance, txRepo.findAll().count { it.walletId == w.id }, bells(buyer).size(),
         auditRepo.findAll().count { it.subjectUserId == buyer.id }]
    }

    @Unroll
    def "a #role credit that went through behind a cut connection says so, and is not pressed twice"() {
        given: 'what an ordinary credit answers'
        def by = person(role)
        def plain = credit(by, null)
        buyer = user()

        when:
        def r = credit(by, 'landed')

        then:
        plain.status == 200
        r.status == 200
        r.json.keySet() == plain.json.keySet()
        (r.json.newBalance as BigDecimal) == 103G
        credits() == [103G, 1, 1, 1]

        where:
        role << ['ADMIN', 'CSR']
    }

    @Unroll
    def "a #role credit that saved nothing is an ordinary failure, and the next press pays it once"() {
        given:
        def by = person(role)

        when:
        def r = credit(by, 'gone')

        then:
        r.status == 500
        r.json.code == 'INTERNAL_ERROR'
        credits() == [100G, 0, 0, 0]

        and:
        credit(by, null).status == 200
        credits() == [103G, 1, 1, 1]

        where:
        role << ['ADMIN', 'CSR']
    }

    @Unroll
    def "a #role credit that nobody can look up says to check the balance first"() {
        when:
        def r = credit(person(role), 'down')

        then:
        r.status == 500
        r.json.code == 'REQUEST_UNKNOWN'
        r.json.message == 'We could not confirm this, so the wallet may already have been changed. Check the balance before you try again.'
        balance() == 103G

        where:
        role << ['ADMIN', 'CSR']
    }

    // ── A new buy order ──

    private Map placeOrder(String cut) {
        Cut.ON.set(/^insert into buy_orders /)
        post('/api/buy-orders', [itemId: copy.item.id, maxPrice: '5.00', quantity: 1], null, cut)
    }
    private List<BuyOrder> orders() { orderRepo.findAll().findAll { it.buyerUserId == buyer.id } }

    def "a buy order that went through behind a cut connection says so, and buys once"() {
        given: 'what an ordinary order rings'
        assert placeOrder(null).json.status == 'FILLED'
        def plainBells = bells(buyer)
        buyer = user(); seller = user(); copy = listing()

        when:
        def r = placeOrder('landed')

        then:
        r.status == 200
        r.json.status == 'FILLED'
        orders()*.id == [r.json.id as Long]
        soldOnce()
        bells(buyer) == plainBells
    }

    def "a buy order that saved nothing is an ordinary failure, and buys nothing"() {
        when:
        def r = placeOrder('gone')

        then:
        r.status == 500
        r.json.code == 'INTERNAL_ERROR'
        orders() == []
        nothingSold()

        and:
        placeOrder(null).status == 200
        soldOnce()
    }

    def "a buy order that nobody can look up says it may be there"() {
        when:
        def r = placeOrder('down')

        then:
        r.status == 500
        r.json.code == 'REQUEST_UNKNOWN'
        r.json.message == 'We could not confirm this, so your buy order may already be placed. Check Buy Orders before you try again.'
        orders().size() == 1
    }

    // ── The other steps of a trade ──

    private Trade openTrade(String state) {
        buy(null)
        def t = tradeRepo.findAll().find { it.listingId == copy.id }
        t.state = state
        tradeRepo.save(t)
    }
    private Map step(String what, Trade t, String cut) {
        what.startsWith('admin/') ? post("/api/admin/trades/${t.id}/${what - 'admin/'}", [reason: 'x'], null, cut, null, staff())
                                  : post("/api/trades/${t.id}/${what}", [reason: 'x'], null, cut, null, what in ['accept', 'sent'] ? seller : buyer)
    }
    private SteamUser staff() { def u = user(); u.role = 'ADMIN'; userRepo.save(u) }
    private List money() {
        [balance(), walletRepo.findByUsername("steam_${seller.steamId64}".toString()).balance,
         txRepo.findAll().findAll { it.listingId == copy.id }.collect { [it.type, it.amount] }.sort { it.toString() }]
    }

    @Unroll
    def "#what behind a cut connection is answered, paid and rung like an uncut one"() {
        given: 'what an ordinary press answers, moves and rings'
        def plain = step(what, openTrade(from), null)
        def was = [money(), bells(buyer), bells(seller)]
        buyer = user(); seller = user(); copy = listing()
        def t = openTrade(from)

        when:
        def r = step(what, t, 'landed')

        then:
        plain.status == 200
        r.status == 200
        r.json.keySet() == plain.json.keySet()
        r.json.state == plain.json.state && r.json.status == plain.json.status
        tradeRepo.findById(t.id).get().state == to
        [money(), bells(buyer), bells(seller)] == was

        and: 'pressed again, it is refused and nothing moves'
        step(what, t, null).status == 400
        [money(), bells(buyer), bells(seller)] == was

        where:
        what            | from                    | to
        'accept'        | 'PENDING_SELLER_ACCEPT' | 'PENDING_SELLER_SEND'
        'sent'          | 'PENDING_SELLER_SEND'   | 'PENDING_BUYER_CONFIRM'
        'cancel'        | 'PENDING_SELLER_ACCEPT' | 'CANCELLED'
        'confirm'       | 'PENDING_BUYER_CONFIRM' | 'VERIFIED'
        'dispute'       | 'PENDING_BUYER_CONFIRM' | 'DISPUTED'
        'protection'    | 'PENDING_SELLER_ACCEPT' | 'PENDING_SELLER_ACCEPT'
        'admin/release' | 'DISPUTED'              | 'VERIFIED'
        'admin/cancel'  | 'DISPUTED'              | 'CANCELLED'
    }

    @Unroll
    def "#what that saved nothing is an ordinary failure, and the next press does it"() {
        given:
        def t = openTrade(from)
        def was = [money(), bells(buyer), bells(seller)]

        when:
        def r = step(what, t, 'gone')

        then:
        r.status == 500
        r.json.code == 'INTERNAL_ERROR'
        [money(), bells(buyer), bells(seller)] == was
        tradeRepo.findById(t.id).get().state == from

        and:
        step(what, t, null).status == 200

        where:
        what            | from
        'accept'        | 'PENDING_SELLER_ACCEPT'
        'sent'          | 'PENDING_SELLER_SEND'
        'cancel'        | 'PENDING_SELLER_ACCEPT'
        'confirm'       | 'PENDING_BUYER_CONFIRM'
        'dispute'       | 'PENDING_BUYER_CONFIRM'
        'protection'    | 'PENDING_SELLER_ACCEPT'
        'admin/release' | 'DISPUTED'
        'admin/cancel'  | 'DISPUTED'
    }

    @Unroll
    def "#what that nobody can look up says what may have happened"() {
        given:
        def t = openTrade(from)

        when:
        def r = step(what, t, 'down')

        then:
        r.status == 500
        r.json.code == 'REQUEST_UNKNOWN'
        r.json.message.contains(words)
        r.json.message.endsWith('before you try again.')

        where:
        what            | from                    | words
        'accept'        | 'PENDING_SELLER_ACCEPT' | 'the sale may already be accepted'
        'sent'          | 'PENDING_SELLER_SEND'   | 'the item may already be marked as sent'
        'cancel'        | 'PENDING_SELLER_ACCEPT' | 'the trade may already be cancelled and the buyer refunded'
        'confirm'       | 'PENDING_BUYER_CONFIRM' | 'the seller may already have been paid'
        'dispute'       | 'PENDING_BUYER_CONFIRM' | 'it may already be open'
        'protection'    | 'PENDING_SELLER_ACCEPT' | 'you may have been charged for it'
        'admin/release' | 'DISPUTED'              | 'the seller may already have been paid'
        'admin/cancel'  | 'DISPUTED'              | 'the trade may already be cancelled and the buyer refunded'
    }

    @Unroll
    def "a dispute staff rule on (#ruling) before its lost commit is looked up is still filed, and rings"() {
        given:
        def admin = staff()
        def t = openTrade('PENDING_BUYER_CONFIRM')
        def ruled = null

        when:
        Cut.THEN.set({ ruled = post("/api/admin/trades/${t.id}/${ruling}", [reason: 'x'], null, null, null, admin) })
        def r = step('dispute', t, 'landed')

        then:
        ruled.status == 200
        tradeRepo.findById(t.id).get().state == state
        r.status == 200
        bells(seller).count('TRADE_DISPUTED') == 1
        bells(admin).count('TRADE_DISPUTED') == 1

        where:
        ruling    | state
        'cancel'  | 'CANCELLED'
        'release' | 'VERIFIED'
    }

    def "a dispute that was lost is not taken for the one the seller filed meanwhile"() {
        given:
        def t = openTrade('PENDING_BUYER_CONFIRM')
        def other = null

        when:
        Cut.THEN.set({ other = post("/api/trades/${t.id}/dispute", [reason: 'y'], null, null, null, seller) })
        def r = step('dispute', t, 'gone')

        then:
        other.status == 200
        r.status == 500
        r.json.code == 'INTERNAL_ERROR'
        bells(seller).count('TRADE_DISPUTED') == 0
        bells(buyer).count('TRADE_DISPUTED') == 1
    }

    private Trade covered() {
        buy(null)
        def t = tradeRepo.findAll().find { it.listingId == copy.id }
        assert step('protection', t, null).status == 200
        t = tradeRepo.findById(t.id).get()
        t.state = 'PENDING_BUYER_CONFIRM'
        tradeRepo.save(t)
    }

    def "a protected dispute that was lost after the cover was paid says so, and filing again pays nothing more"() {
        given:
        def t = covered()
        def before = balance()

        when: 'the cover is paid, then the dispute itself is lost'
        Cut.SKIP.set(1)
        def r = step('dispute', t, 'gone')

        then:
        balance() == before + 5G
        tradeRepo.findById(t.id).get().state == 'PENDING_BUYER_CONFIRM'
        r.status == 500
        r.json.code == 'DISPUTE_NOT_SAVED'
        r.json.message == 'Your Trade Protection cover of $5.00 was paid to your wallet, but your dispute was not saved. File it again so support can settle the trade. The cover is not paid twice.'
        bells(seller).count('TRADE_DISPUTED') == 0

        when:
        def again = step('dispute', t, null)

        then:
        again.status == 200
        again.json.state == 'DISPUTED'
        balance() == before + 5G
        bells(seller).count('TRADE_DISPUTED') == 1
    }

    @Unroll
    def "a protected dispute whose own commit was #cut tells about the cover only when needed"() {
        given:
        def t = covered()
        def before = balance()

        when:
        Cut.SKIP.set(1)
        def r = step('dispute', t, cut)

        then:
        balance() == before + 5G
        tradeRepo.findById(t.id).get().state == 'DISPUTED'
        r.status == status
        r.json.message == words

        where:
        cut      | status | words
        'landed' | 200    | null
        'down'   | 500    | 'Your Trade Protection cover of $5.00 was paid to your wallet, but we could not confirm your dispute, so it may already be open. Check Trades before you try again.'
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
    def "a #role ticket reply whose commit was #cut is answered as it is, and told to the user once"() {
        given:
        def staff = user(); staff.role = role; userRepo.save(staff)
        def t = ticketRepo.save(new SupportTicket(userId: buyer.id, username: buyer.displayName, subject: 'Where is it', status: 'WAITING_STAFF'))
        def asked = messageRepo.save(new SupportMessage(ticketId: t.id, author: 'USER', authorName: 'u', body: 'Where is it?'))
        def path = "/api/${role == 'ADMIN' ? 'admin' : 'csr'}/tickets/${t.id}/reply".toString()
        def body = [body: 'On its way', lastSeenMessageId: asked.id]
        def replies = { messageRepo.findByTicket(t.id).count { it.author == 'STAFF' } }
        Cut.ON.set(/^insert into support_messages /)

        when:
        def r = post(path, body, null, cut, null, staff)

        then:
        r.status == status
        replies() == saved
        bells(buyer).count('SUPPORT_REPLY') == rung
        if (cut == 'landed') assert r.json.body == 'On its way'
        if (cut == 'down') assert r.json.code == 'REQUEST_UNKNOWN' && r.json.toString().contains('may already have been sent')

        when: 'sent again'
        def again = post(path, body, null, null, null, staff)

        then:
        again.status == (saved ? 400 : 200)
        replies() == 1
        bells(buyer).count('SUPPORT_REPLY') == (cut == 'down' ? 0 : 1)

        where:
        role    | cut      | status | saved | rung
        'ADMIN' | 'landed' | 200    | 1     | 1
        'CSR'   | 'landed' | 200    | 1     | 1
        'ADMIN' | 'gone'   | 500    | 0     | 0
        'CSR'   | 'gone'   | 500    | 0     | 0
        'ADMIN' | 'down'   | 500    | 1     | 0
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

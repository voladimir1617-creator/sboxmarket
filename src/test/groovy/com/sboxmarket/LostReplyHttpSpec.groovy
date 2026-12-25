package com.sboxmarket

import com.sboxmarket.config.LostReplyFilter
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.AdminService
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.MediaType
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders as Req
import spock.lang.Specification
import spock.lang.Unroll

import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/** A money request whose reply was lost: asking again never does it twice and
 *  always tells the truth. Also the privacy and rounding gaps found with it. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:lost-reply;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@AutoConfigureMockMvc
@ActiveProfiles("test")
class LostReplyHttpSpec extends Specification {

    @Autowired MockMvc mvc
    @Autowired LostReplyFilter filter
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BuyOrderRepository orderRepo
    @Autowired TradeRepository tradeRepo
    @Autowired OfferRepository offerRepo
    @Autowired AdminService adminService

    static final AtomicLong SEQ = new AtomicLong(1)

    def setup() { filter.startedAt = 0L }

    private SteamUser user(Map extra = [:]) {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser([steamId64: '7656118' + String.valueOf(n).padLeft(10, '0'),
            displayName: "lost-${n}".toString(), email: "lost${n}@example.test".toString(), emailVerified: true,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'] + extra))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }
    private BigDecimal balance(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()).balance }
    private Item item() {
        itemRepo.save(new Item(name: "Lost ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 5G, isListed: true, iconEmoji: 'H'))
    }
    private Listing listing(SteamUser seller, BigDecimal price = 5G, Map extra = [:]) {
        listingRepo.save(new Listing([item: item(), sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'] + extra))
    }
    private Map post(SteamUser u, String path, Map body, String key, Long check = null, Long sender = null) {
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        def req = Req.post(path).session(session).contentType(MediaType.APPLICATION_JSON).content(JsonOutput.toJson(body))
        if (key) req.header('X-Request-Key', key)
        if (check != null) req.header('X-Request-Check', String.valueOf(check))
        if (sender != null) req.header('X-Request-User', String.valueOf(sender))
        def r = mvc.perform(req).andReturn().response
        [status: r.status, json: r.contentAsString ? new JsonSlurper().parseText(r.contentAsString) : null, text: r.contentAsString,
         settled: r.getHeader('X-Request-Answer') == '1']
    }
    private String get(SteamUser u, String path) {
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        mvc.perform(Req.get(path).session(session)).andReturn().response.contentAsString
    }
    private static String key() { UUID.randomUUID().toString() }

    def "asking again about a purchase gives the first answer and charges once"() {
        given:
        def buyer = user()
        def l = listing(user())
        def k = key()

        when:
        def first = post(buyer, "/api/listings/${l.id}/buy", [expectedPrice: '5.00'], k)
        def check = post(buyer, "/api/listings/${l.id}/buy", [expectedPrice: '5.00'], k, 1500L)
        def again = post(buyer, "/api/listings/${l.id}/buy", [expectedPrice: '5.00'], k)

        then:
        first.status == 200
        check.status == 200 && check.text == first.text
        again.status == 200 && again.text == first.text
        balance(buyer) == 95G
    }

    def "a repeated buy order is one order; a new key is a new one"() {
        given:
        def buyer = user()
        def body = [itemId: item().id, maxPrice: 1.18, quantity: 1]
        def k = key()

        when:
        2.times { assert post(buyer, '/api/buy-orders', body, k).status == 200 }

        then:
        orderRepo.findAll().count { it.buyerUserId == buyer.id } == 1

        when:
        post(buyer, '/api/buy-orders', body, key())

        then:
        orderRepo.findAll().count { it.buyerUserId == buyer.id } == 2
    }

    def "a check never buys, and a copy that lands after it is refused"() {
        given:
        def buyer = user()
        def l = listing(user())
        def k = key()

        when:
        def check = post(buyer, "/api/listings/${l.id}/buy", [expectedPrice: '5.00'], k, 1000L)
        def late = post(buyer, "/api/listings/${l.id}/buy", [expectedPrice: '5.00'], k)

        then:
        check.status == 409 && check.json.code == 'REQUEST_NOT_RECEIVED'
        late.status == 409 && late.json.code == 'REQUEST_CLOSED'
        balance(buyer) == 100G
        listingRepo.findById(l.id).get().status == 'ACTIVE'
    }

    def "after a restart a check does not claim the request was lost"() {
        given:
        filter.startedAt = System.currentTimeMillis()

        expect:
        post(user(), '/api/cart/checkout', [listingIds: [1]], key(), 60_000L).json.code == 'REQUEST_UNKNOWN'
    }

    def "a request sent while the copy before this one was still serving is not called lost"() {
        given: 'this copy started 90 seconds ago; the first try was 20 seconds ago'
        filter.startedAt = System.currentTimeMillis() - 90_000L

        expect:
        post(user(), '/api/cart/checkout', [listingIds: [1]], key(), 20_000L).json.code == 'REQUEST_UNKNOWN'

        when: 'well after any deploy'
        filter.startedAt = System.currentTimeMillis() - 10 * 60_000L

        then:
        post(user(), '/api/cart/checkout', [listingIds: [1]], key(), 20_000L).json.code == 'REQUEST_NOT_RECEIVED'
    }

    def "only a reply about the request itself is marked as settling it"() {
        given:
        def buyer = user()
        def body = [itemId: item().id, maxPrice: 1.18, quantity: 1]
        def k = key()

        expect: 'the first answer is plain, its repeat and a "never arrived" are marked'
        !post(buyer, '/api/buy-orders', body, k).settled
        post(buyer, '/api/buy-orders', body, k, 1000L).settled
        post(buyer, '/api/buy-orders', body, key(), 1000L).settled

        and: 'another account signed in since says nothing about it'
        def other = post(user(), '/api/buy-orders', body, k, 1000L, buyer.id)
        other.status == 409 && other.json.code == 'REQUEST_OTHER_USER' && !other.settled

        and: 'nor may a page that shows one account send for another'
        def mine = orderRepo.count()
        def switched = post(user(), '/api/buy-orders', body, key(), null, buyer.id)
        switched.status == 409 && switched.json.code == 'ACCOUNT_SWITCHED' && orderRepo.count() == mine

        and: 'nor does being signed out'
        def out = mvc.perform(Req.post('/api/buy-orders').header('X-Request-Key', k).header('X-Request-Check', '1000')
            .contentType(MediaType.APPLICATION_JSON).content('{}')).andReturn().response
        out.status >= 400 && out.getHeader('X-Request-Answer') == null
    }

    /** One request straight into a filter of its own; `ran` counts those carried out. */
    private Map direct(LostReplyFilter f, long uid, String key, Long check = null) {
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, uid)
        def req = new org.springframework.mock.web.MockHttpServletRequest('POST', '/api/buy-orders')
        req.session = session
        req.addHeader('X-Request-Key', key)
        if (check != null) req.addHeader('X-Request-Check', String.valueOf(check))
        def resp = new org.springframework.mock.web.MockHttpServletResponse()
        boolean ran = false
        f.doFilter(req, resp, { q, r -> ran = true; r.writer.write('{"id":7}') } as jakarta.servlet.FilterChain)
        [ran: ran, status: resp.status, json: new JsonSlurper().parseText(resp.contentAsString),
         settled: resp.getHeader('X-Request-Answer') == '1']
    }

    def "one user can't use up the room for everybody's answers"() {
        given:
        def f = new LostReplyFilter(startedAt: 0L)
        def k = key()

        when: 'one account asks about, and sends, far more than its share'
        25_000.times { direct(f, 99L, key(), it % 2 ? 1000L : null) }

        then: 'another is still told what became of its order'
        direct(f, 3L, k).ran
        def check = direct(f, 3L, k, 1000L)
        !check.ran && check.status == 200 && check.json.id == 7
        direct(f, 3L, key(), 1000L).json.code == 'REQUEST_NOT_RECEIVED'
    }

    @Unroll
    def "with no room left #whose, an order that ran is not called lost"() {
        given:
        def f = new LostReplyFilter(startedAt: 0L, maxKept: all, maxPerUser: each)
        def k = key()
        2.times { direct(f, filler, key()) }

        when:
        def sent = direct(f, 3L, k)
        def check = direct(f, 3L, k, 1000L)

        then:
        sent.ran
        !check.ran && check.settled && check.json.code == 'REQUEST_UNKNOWN'

        when: 'room comes free before the page asks'
        f.maxKept = 100
        f.maxPerUser = 100

        then:
        direct(f, 3L, k, 1000L).json.code == 'REQUEST_UNKNOWN'

        where:
        whose             | all | each | filler
        'for anybody'     | 2   | 100  | 5L
        'for this buyer'  | 100 | 2    | 3L
    }

    def "a refusal is repeated to a check, and pressing again tries again"() {
        given:
        def buyer = user()
        def l = listing(user(), 150G)
        def k = key()

        when:
        def first = post(buyer, "/api/listings/${l.id}/buy", [:], k)
        def check = post(buyer, "/api/listings/${l.id}/buy", [:], k, 1000L)

        then:
        first.status >= 400
        check.status == first.status && check.json.code == first.json.code

        when:
        def w = walletRepo.findByUsername("steam_${buyer.steamId64}".toString())
        w.balance = 200G
        walletRepo.save(w)

        then:
        post(buyer, "/api/listings/${l.id}/buy", [:], k).status == 200
        balance(buyer) == 50G
    }

    def "one user's key means nothing for another"() {
        given:
        def a = user()
        def b = user()
        def seller = user()
        def body = [itemId: item().id, maxPrice: 1.18, quantity: 1]
        def k = key()

        expect:
        post(a, '/api/buy-orders', body, k).json.id != post(b, '/api/buy-orders', body, k).json.id
    }

    def "copies sent at the same moment buy once and all get the answer"() {
        given:
        def buyer = user()
        def body = [itemId: item().id, maxPrice: 1.18, quantity: 1]
        def k = key()
        def pool = Executors.newFixedThreadPool(5)

        when:
        def all = pool.invokeAll((1..5).collect { { -> post(buyer, '/api/buy-orders', body, k) } as Callable })*.get()

        then:
        all*.status.unique() == [200]
        all*.text.unique().size() == 1
        orderRepo.findAll().count { it.buyerUserId == buyer.id } == 1

        cleanup:
        pool.shutdownNow()
    }

    def "a buyer never gets the seller's trade link by buying and cancelling"() {
        given:
        def buyer = user()
        def seller = user()
        def l = listing(seller)
        post(buyer, "/api/listings/${l.id}/buy", [:], null)
        def trade = tradeRepo.findAll().find { it.listingId == l.id }

        expect: 'the seller can see where to send it, the buyer has nothing yet'
        !get(buyer, '/api/trades').contains('token=abc')
        get(seller, '/api/trades').contains('token=abc')

        when:
        post(buyer, "/api/trades/${trade.id}/cancel", [:], null)

        then:
        tradeRepo.findById(trade.id).get().state == 'CANCELLED'
        !get(buyer, '/api/trades').contains('token=abc')
        !get(seller, '/api/trades').contains('token=abc')
    }

    def "an offer does not reveal an anonymous seller"() {
        given:
        def buyer = user()
        def seller = user(anonymousShop: true)
        def l = listing(seller)
        offerRepo.save(new Offer(listingId: l.id, itemName: 'Lost', buyerUserId: buyer.id, buyerName: 'b',
            sellerUserId: seller.id, amount: 4G, askingPrice: 5G, status: 'PENDING'))

        when:
        def mine = new JsonSlurper().parseText(get(buyer, "/api/offers/mine-for-listing/${l.id}")).offer
        def row = get(buyer, '/api/profile/offers.csv').readLines()[1].split(',')

        then:
        mine.sellerUserId == 0
        row[8] == 'Anonymous'
        get(seller, '/api/profile/offers.csv').readLines()[1].split(',')[8] == String.valueOf(buyer.id)
    }

    def "a listing still waiting for its item is not readable by id"() {
        given:
        def seller = user()
        def l = listing(seller, 5G, [status: 'PENDING_ESCROW'])

        expect:
        get(user(), "/api/listings/${l.id}").contains('NOT_FOUND')
        new JsonSlurper().parseText(get(seller, "/api/listings/${l.id}")).id == l.id
    }

    def "staff can't adjust a wallet by a fraction of a cent"() {
        given:
        def admin = user(role: 'ADMIN')
        def target = user()

        when:
        adminService.creditWallet(admin.id, target.id, -1.005G, 'x')

        then:
        def e = thrown(com.sboxmarket.exception.BadRequestException)
        e.code == 'INVALID_AMOUNT'
        balance(target) == 100G

        when:
        adminService.creditWallet(admin.id, target.id, -1.500G, 'x')

        then:
        balance(target) == 98.5G
    }
}

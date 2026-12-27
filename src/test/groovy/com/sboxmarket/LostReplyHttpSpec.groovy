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

    @Unroll
    def "a #role credit sent again under one key pays once, and a new key pays again"() {
        given:
        def staff = user(role: role)
        def target = user()
        def path = "/api/${where}".toString().replace('ID', String.valueOf(target.id))
        def k = key()

        when:
        def first = post(staff, path, [amount: '3.00', note: 'sorry'], k)
        def check = post(staff, path, [:], k, 1500L)
        def again = post(staff, path, [amount: '3.00', note: 'sorry'], k)

        then:
        first.status == 200
        check.settled && check.text == first.text
        again.settled && again.text == first.text
        balance(target) == 103G

        when: 'asked about before it arrived, then it arrives'
        def late = key()
        def asked = post(staff, path, [:], late, 1500L)
        def arrived = post(staff, path, [amount: '3.00', note: 'sorry'], late)

        then:
        asked.json.code == 'REQUEST_NOT_RECEIVED'
        arrived.json.code == 'REQUEST_CLOSED'
        balance(target) == 103G

        when:
        post(staff, path, [amount: '3.00', note: 'sorry'], key())

        then:
        balance(target) == 106G

        where:
        role    | where
        'ADMIN' | 'admin/users/ID/credit'
        'CSR'   | 'csr/users/ID/goodwill'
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

    def "a ticket, a reply and a chat message sent again under one key are each kept once"() {
        given:
        def buyer = user()
        def seller = user()
        def t = tradeRepo.save(new Trade(listingId: 1L, itemId: item().id, itemName: 'Talk Hat', buyerUserId: buyer.id,
            sellerUserId: seller.id, price: 5G, feeAmount: 0.1G, state: 'PENDING_SELLER_SEND'))
        def twice = { String path, Map body ->
            def k = key()
            def a = post(buyer, path, body, k)
            def b = post(buyer, path, body, k)
            def c = post(buyer, path, body, k, 1000L)
            assert a.status == 200 && b.text == a.text && c.text == a.text && c.settled
            a.json
        }

        when:
        def ticket = twice('/api/support/tickets', [subject: 'Lost', category: 'OTHER', body: 'one'])
        twice("/api/support/tickets/${ticket.id}/reply", [body: 'two'])
        twice("/api/trades/${t.id}/messages", [body: 'three'])
        def thread = new JsonSlurper().parseText(get(buyer, "/api/support/tickets/${ticket.id}"))
        def chat = new JsonSlurper().parseText(get(buyer, "/api/trades/${t.id}/messages"))

        then:
        new JsonSlurper().parseText(get(buyer, '/api/support/tickets')).size() == 1
        thread.messages.findAll { it.author == 'USER' }*.body == ['one', 'two']
        chat.findAll { it.body == 'three' }.size() == 1
    }

    def "a listing report whose reply was lost is known to have been filed, and counts once"() {
        given:
        def me = user()
        def l = listing(user())
        def path = "/api/listings/${l.id}/report".toString()

        when:
        def first = post(me, path, [reason: 'Other', note: 'x'], 'report-key-0000001')
        def asked = post(me, path, [:], 'report-key-0000001', 1000L)

        then:
        first.status == 200
        asked.status == 200
        asked.text == first.text
        listingRepo.findById(l.id).get().reportCount == 1
    }

    def "an order that buys at once says how many and what was charged"() {
        given:
        def buyer = user()
        def l = listing(user(), 4.25G)

        when:
        def r = post(buyer, '/api/buy-orders', [itemId: l.item.id, maxPrice: 5, quantity: 2], key())

        then:
        r.json.boughtNow == 1
        r.json.paidNow == 4.25G
        balance(buyer) == 95.75G

        when: 'nothing is bought: neither figure is there'
        def none = post(buyer, '/api/buy-orders', [itemId: item().id, maxPrice: 5, quantity: 1], key())

        then:
        !none.json.containsKey('boughtNow') && !none.json.containsKey('paidNow')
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
    private Map direct(LostReplyFilter f, long uid, String key, Long check = null, int answer = 200) {
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, uid)
        def req = new org.springframework.mock.web.MockHttpServletRequest('POST', '/api/buy-orders')
        req.session = session
        req.addHeader('X-Request-Key', key)
        if (check != null) req.addHeader('X-Request-Check', String.valueOf(check))
        def resp = new org.springframework.mock.web.MockHttpServletResponse()
        boolean ran = false
        f.doFilter(req, resp, { q, r ->
            ran = true
            if (answer < 0) throw new IllegalStateException('broke off')
            r.status = answer
            r.writer.write('{"id":7}')
        } as jakarta.servlet.FilterChain)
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
    def "with no room left #whose, a request is refused instead of run unrecorded"() {
        given:
        def f = new LostReplyFilter(startedAt: 0L, maxKept: all, maxPerUser: each)
        def k = key()
        2.times { assert direct(f, filler, key()).ran }

        when: 'four copies of one buy order land while nothing more can be remembered'
        def copies = (1..4).collect { direct(f, 3L, k) }
        def check = direct(f, 3L, k, 1000L)

        then: 'none runs, and the buyer is told so in plain words'
        !copies*.ran.any()
        copies.every { it.status == 429 && it.json.code == 'SLOW_DOWN' && it.json.message.contains('not carried out') }
        !check.ran && check.settled && check.json.code == 'REQUEST_UNKNOWN'

        when: 'room comes free'
        f.maxKept = 100
        f.maxPerUser = 100
        def later = (1..4).collect { direct(f, 3L, k) }

        then: 'it runs once'
        later*.ran == [true, false, false, false]
        later*.status.unique() == [200]

        where:
        whose             | all | each | filler
        'for anybody'     | 2   | 100  | 5L
        'for this buyer'  | 100 | 2    | 3L
    }

    def "refused requests and questions do not use up a buyer's room"() {
        given:
        def f = new LostReplyFilter(startedAt: 0L, maxPerUser: 200, maxRefusals: 50)
        def done = key()
        assert direct(f, 3L, done).ran

        when: 'far more refusals and checks than there is room for'
        def refusedKeys = (1..400).collect { key() }
        refusedKeys.each { assert direct(f, 3L, it, null, 400).ran }
        400.times { direct(f, 3L, key(), 1000L) }

        then: 'an order still goes through, once for its copies, and the old one is still known'
        def k = key()
        (1..4).collect { direct(f, 3L, k).ran } == [true, false, false, false]
        !direct(f, 3L, done).ran

        and: 'the newest refusal is still told, a forgotten one is truthfully "did not go through"'
        direct(f, 3L, refusedKeys.last(), 1000L).status == 400
        direct(f, 3L, refusedKeys.first(), 1000L).json.code in ['REQUEST_NOT_RECEIVED', 'REQUEST_UNKNOWN']
    }

    def "an honest seller listing hundreds of items is never slowed down"() {
        given:
        def f = new LostReplyFilter(startedAt: 0L)

        expect:
        (1..900).every { direct(f, 3L, key()).ran }
    }

    def "a group of accounts can't take all the room"() {
        given: '30 accounts that each send all they may, at no cost'
        def f = new LostReplyFilter(startedAt: 0L)
        int ran = 0
        (1L..30L).each { uid -> 1_000.times { if (direct(f, uid, key()).ran) ran++ } }

        expect: 'the rest is theirs in small shares only, and another buyer still gets through, once'
        ran < 17_000
        def k = key()
        (1..3).collect { direct(f, 99L, k).ran } == [true, false, false]
        (1..200).count { direct(f, 98L, key()).ran } == f.maxPerUserWhenBusy

        and: 'full is still full: nothing runs unrecorded'
        (100L..250L).each { uid -> 100.times { direct(f, uid, key()) } }
        def last = direct(f, 500L, key())
        !last.ran && last.status == 429
        f.kept.size() == f.maxKept
    }

    private int keptFor(SteamUser u) { filter.kept.keySet().count { it.startsWith("${u.id} ") } }

    def "checkouts that buy nothing are kept only as long as refusals"() {
        given:
        def buyer = user()
        def l = listing(user())
        def paid = key()
        def usual = filter.maxRefusals
        filter.maxRefusals = 5
        assert post(buyer, '/api/cart/checkout', [listingIds: [l.id]], paid).json.successful == 1

        when: 'the same sold copy over and over'
        def keys = (1..12).collect { key() }
        keys.each { assert post(buyer, '/api/cart/checkout', [listingIds: [l.id]], it).json.successful == 0 }

        then: 'they take the room of refusals, no more'
        keptFor(buyer) == 5 + 1

        and: 'a recent one is answered the same, the one that paid is still known'
        def again = post(buyer, '/api/cart/checkout', [listingIds: [l.id]], keys.last())
        again.settled && again.json.successful == 0
        def check = post(buyer, '/api/cart/checkout', [listingIds: [l.id]], paid, 1000L)
        check.settled && check.json.successful == 1
        balance(buyer) == 95G

        cleanup:
        filter.maxRefusals = usual
    }

    def "a checkout that broke inside may have bought something, so it keeps its place"() {
        given:
        def f = new LostReplyFilter(startedAt: 0L, maxRefusals: 0)
        def purchases = Stub(com.sboxmarket.service.PurchaseService) { buy(*_) >> { throw new IllegalStateException('connection lost') } }
        def buyer = user()
        def controller = new com.sboxmarket.controller.CartController(purchaseService: purchases, walletRepository: walletRepo,
            steamUserRepository: userRepo, listingRepository: listingRepo)
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, buyer.id)
        def req = new org.springframework.mock.web.MockHttpServletRequest('POST', '/api/cart/checkout')
        req.session = session
        req.addHeader('X-Request-Key', key())

        when:
        def body = null
        f.doFilter(req, new org.springframework.mock.web.MockHttpServletResponse(), { q, r ->
            body = controller.checkout([listingIds: [1]], q).body
        } as jakarta.servlet.FilterChain)

        then:
        body.results*.code == ['INTERNAL_ERROR']
        f.kept.size() == 1
    }

    @Unroll
    def "a request that ended in #how is not run again for the same key"() {
        given:
        def f = new LostReplyFilter(startedAt: 0L)
        def k = key()
        try { direct(f, 3L, k, null, status) } catch (IllegalStateException ignored) { }

        when:
        def again = direct(f, 3L, k)

        then:
        !again.ran

        where:
        how               | status
        'a server error'  | 500
        'a broken reply'  | -1
    }

    @Unroll
    def "#method #path from a page showing another account is refused, and runs without the header"() {
        given:
        def shown = user()
        def now = user()
        def send = { String header, String as = method ->
            def session = new MockHttpSession()
            session.setAttribute(SteamAuthController.SESSION_USER_ID, now.id)
            def req = Req.request(org.springframework.http.HttpMethod.valueOf(as), path).session(session)
                .contentType(MediaType.APPLICATION_JSON).content(body)
            if (header != null) req.header('X-Request-User', header)
            def r = mvc.perform(req).andReturn().response
            r.contentAsString.contains('ACCOUNT_SWITCHED')
        }

        expect:
        send(String.valueOf(shown.id))
        !send(String.valueOf(now.id))
        !send(null)
        !send(String.valueOf(shown.id), 'GET')

        where:
        method   | path                          | body
        'POST'   | '/api/wallet/deposit'         | '{"amount":0}'
        'POST'   | '/api/auth/steam/logout-all' | '{}'
        'POST'   | '/api/buy-orders/cancel-all'  | '{}'
        'DELETE' | '/api/buy-orders/999999'      | '{}'
        'PUT'    | '/api/listings/999999/stall'  | '{"price":0}'
        'PUT'    | '/api/listings/my-stall/bulk-adjust' | '{"percent":0}'
    }

    def "signing out still works from a page that shows another account"() {
        given:
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, user().id)

        expect:
        mvc.perform(Req.post('/api/auth/steam/logout').session(session).header('X-Request-User', '1'))
            .andReturn().response.status == 204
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

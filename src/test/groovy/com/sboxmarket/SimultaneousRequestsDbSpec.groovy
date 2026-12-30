package com.sboxmarket

import com.sboxmarket.config.GlobalExceptionHandler
import com.sboxmarket.exception.OfferNotPendingException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.dao.CannotAcquireLockException
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification
import spock.lang.Unroll

import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/** Requests that land at the same moment, found by racing the server on
 *  PostgreSQL 16. Real services and database.
 *
 *  OPTIMIZE_REUSE_RESULTS=FALSE: H2 answers a repeated query from its last result
 *  until a commit is noted on the table, and SessionLocal.commit notes it only
 *  after letting go of the row locks. A request waiting for that lock could then
 *  re-read the old answer and insert a second row, in about 1 race of 70 on
 *  two busy cores. PostgreSQL has no such cache. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:simultaneous;OPTIMIZE_REUSE_RESULTS=FALSE;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class SimultaneousRequestsDbSpec extends Specification {

    @Autowired PurchaseService purchaseService
    @Autowired OfferService offerService
    @Autowired WatchlistService watchlistService
    @Autowired CartService cartService
    @Autowired SellerFollowService followService
    @Autowired UserBlockService blockService
    @Autowired SavedSearchService savedSearchService
    @Autowired ReviewService reviewService
    @Autowired LoadoutService loadoutService
    @Autowired WatchlistAlertService alertService
    @Autowired ListingService listingService
    @Autowired CsrService csrService
    @Autowired com.sboxmarket.service.security.BanGuard banGuard
    @Autowired ReviewRepository reviewRepo
    @Autowired ReviewHelpfulVoteRepository voteRepo
    @Autowired LoadoutRepository loadoutRepo
    @Autowired LoadoutFavoriteRepository favoriteRepo
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired OfferRepository offerRepo
    @Autowired TradeRepository tradeRepo
    @Autowired PlatformTransactionManager tm
    @Autowired org.springframework.jdbc.core.JdbcTemplate jdbc
    @Autowired org.springframework.web.context.WebApplicationContext web

    static final AtomicLong SEQ = new AtomicLong(1)

    private SteamUser user(BigDecimal balance = 100G) {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656118' + String.valueOf(n).padLeft(10, '0'),
            displayName: "s-${n}", tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Listing listing(SteamUser seller, BigDecimal price = 12G) {
        def item = itemRepo.save(new Item(name: "Simul ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'))
    }
    /** Runs all at once; returns each result, or the exception it threw. */
    private List together(List<Closure> work) {
        def pool = Executors.newFixedThreadPool(work.size())
        def gate = new CyclicBarrier(work.size())
        try {
            return work.collect { w -> pool.submit({ gate.await(); try { w() } catch (Exception e) { e } } as java.util.concurrent.Callable) }*.get()
        } finally {
            pool.shutdownNow()
        }
    }

    @Unroll
    def "an offer that was #what while the seller's accept was running is not charged"() {
        given:
        def seller = user()
        def buyer = user()
        def l = listing(seller)
        def offer = offerService.makeOffer(buyer.id, buyer.displayName, l.id, 10G)

        when: 'the accept has read the offer as PENDING, then the other answer commits'
        new TransactionTemplate(tm).executeWithoutResult {
            offerRepo.findById(offer.id).get()
            Thread.start { answer(offerService, seller, buyer, offer) }.join()
            offerService.acceptOffer(seller.id, offer.id)
        }

        then:
        thrown(OfferNotPendingException)
        offerRepo.findById(offer.id).get().status == left
        listingRepo.findById(l.id).get().status == 'ACTIVE'
        tradeRepo.findAllByListingId(l.id).isEmpty()
        wallet(buyer).balance == 100G

        where:
        what        | left        | answer
        'withdrawn' | 'CANCELLED' | { s, sel, buy, o -> s.cancelOffer(buy.id, o.id) }
        'withdrawn with all others' | 'CANCELLED' | { s, sel, buy, o -> s.cancelAllForUser(buy.id) }
        'declined'  | 'REJECTED'  | { s, sel, buy, o -> s.rejectOffer(sel.id, o.id) }
        'countered' | 'COUNTERED' | { s, sel, buy, o -> s.counterOffer(sel.id, o.id, 11G) }
    }

    def "withdrawing all offers leaves one that was just accepted alone"() {
        given:
        def stale = new Offer(id: 5L, buyerUserId: 1L, status: 'PENDING', amount: 10G)
        def repo = Mock(OfferRepository) {
            findPendingByBuyer(1L) >> [stale]
            findByIdForUpdate(5L) >> new Offer(id: 5L, buyerUserId: 1L, status: 'ACCEPTED', amount: 10G)
        }

        when:
        int n = new OfferService(offerRepository: repo).cancelAllForUser(1L)

        then:
        n == 0
        0 * repo.save(_)
    }

    def "accepting an offer while the same buyer clicks Buy Now never deadlocks"() {
        expect:
        20.times {
            def seller = user()
            def buyer = user()
            def l = listing(seller)
            def offer = offerService.makeOffer(buyer.id, buyer.displayName, l.id, 10G)
            def got = together([
                { offerService.acceptOffer(seller.id, offer.id) },
                { purchaseService.buy(wallet(buyer).id, buyer.id, l.id, 12G) }
            ])
            assert !got.any { it instanceof CannotAcquireLockException }
            assert got.count { it instanceof Map } == 1
            assert tradeRepo.findAllByListingId(l.id).size() == 1
            assert wallet(buyer).balance == 100G - tradeRepo.findAllByListingId(l.id)[0].price
        }
    }

    @Unroll
    def "a double click on #what is not an error"() {
        expect:
        10.times {
            def seller = user()
            def me = user()
            def l = listing(seller)
            def got = together([{ click(this, me, seller, l) }] * 3)
            assert !got.any { it instanceof Exception }
        }

        where:
        what           | click
        'Watch'        | { t, me, s, l -> t.watchlistService.add(me.id, l.item.id) }
        'Add to cart'  | { t, me, s, l -> t.cartService.add(me.id, l.id) }
        'Follow'       | { t, me, s, l -> t.followService.follow(me.id, s.id) }
        'Block'        | { t, me, s, l -> t.blockService.block(me.id, s.id) }
        'Save search'  | { t, me, s, l -> t.savedSearchService.upsert(me.id, [name: 'mine', q: 'hat']) }
    }

    def "a double click on Unfollow is not an error"() {
        expect:
        10.times {
            def me = user()
            def seller = user()
            followService.follow(me.id, seller.id)
            assert !together([{ followService.unfollow(me.id, seller.id); 1 }] * 3).any { it instanceof Exception }
        }
    }

    /** Runs {@code first} in an open transaction while {@code late} is already
     *  under way; returns whether late waited for it, and late's outcome. */
    private Map queued(Closure first, Closure late) {
        def out = null
        Thread t = null
        boolean waited = false
        new TransactionTemplate(tm).executeWithoutResult {
            first()
            t = Thread.start { try { out = late() } catch (Exception e) { out = e } }
            t.join(700)
            waited = t.alive
        }
        t.join()
        [waited: waited, out: out]
    }

    @Unroll
    def "#what waits for the same user's other request, so neither inserts a duplicate"() {
        given:
        def seller = user()
        def me = user()
        def l = listing(seller)

        when:
        def r = queued({ click(this, me, l) }) { click(this, me, l) }

        then:
        r.waited
        !(r.out instanceof Exception)

        where:
        what                     | click
        'a price alert'          | { t, w, i -> t.alertService.upsertAlert(w.id, i.item.id, 5G) }
        'the watchlist sign-in merge' | { t, w, i -> t.watchlistService.bulkMerge(w.id, [i.item.id]) }
        'the cart sign-in merge' | { t, w, i -> t.cartService.bulkMerge(w.id, [i.id]) }
    }

    def "two people reporting one listing at the same moment are both counted, a double click once"() {
        given:
        def l = listing(user())
        def ann = user()
        def bob = user()

        when:
        def other = queued({ listingService.reportListing(l.id, ann.id, 'Other', 'n') }) {
            listingService.reportListing(l.id, bob.id, 'Other', 'n')
        }

        then:
        other.out instanceof Map
        listingRepo.findById(l.id).get().reportCount == 2

        when:
        def cat = user()
        def again = queued({ listingService.reportListing(l.id, cat.id, 'Other', 'n') }) {
            listingService.reportListing(l.id, cat.id, 'Other', 'n')
        }

        then:
        again.out.code == 'ALREADY_REPORTED'
        listingRepo.findById(l.id).get().reportCount == 3
    }

    def "a staff member's double click on Flag files one report"() {
        given:
        def staff = user()
        staff.role = 'CSR'
        userRepo.save(staff)
        def l = listing(user())

        when:
        def r = queued({ csrService.flagListing(staff.id, l.id, 'bad') }) { csrService.flagListing(staff.id, l.id, 'bad') }

        then:
        r.out instanceof Map
        listingRepo.findById(l.id).get().reportCount == 1
    }

    @Unroll
    def "a row the database refused with SQL state #state answers #status #code"() {
        when:
        def r = new GlobalExceptionHandler().handleDataIntegrity(
            new org.springframework.dao.DataIntegrityViolationException('x', new RuntimeException(new java.sql.SQLException('y', state))),
            new MockHttpServletRequest('PUT', '/api/profile/email'))

        then:
        r.statusCode.value() == status
        r.body.code == code

        where:
        state   | status | code
        '23505' | 409    | 'TRY_AGAIN'
        '22021' | 400    | 'INVALID_TEXT'
        '23502' | 500    | 'INTERNAL_ERROR'
    }

    def "a double click on a review's Helpful counts once and never fails"() {
        expect:
        10.times {
            def me = user()
            def review = reviewRepo.save(new Review(fromUserId: user().id, toUserId: user().id,
                tradeId: SEQ.getAndIncrement(), rating: 5, fromDisplayName: 'r', comment: 'good'))
            def got = together([{ reviewService.toggleHelpful(me.id, review.id) }] * 2)
            assert !got.any { it instanceof Exception }
            assert got*.viewerHasVoted.count(true) >= 1
            assert voteRepo.countByReview(review.id) <= 1
        }
    }

    def "a double click on a loadout's Favorite counts once and never fails"() {
        expect:
        10.times {
            def me = user()
            def lo = loadoutRepo.save(new Loadout(ownerUserId: user().id, ownerName: 'o', name: 'L', visibility: 'PUBLIC'))
            def got = together([{ loadoutService.toggleFavorite(me.id, lo.id) }] * 2)
            assert !got.any { it instanceof Exception }
            assert favoriteRepo.countByLoadout(lo.id) <= 1
            assert loadoutRepo.findById(lo.id).get().favorites == favoriteRepo.countByLoadout(lo.id)
        }
    }

    def "the second of two Helpful clicks waits, then leaves the first one's vote"() {
        given:
        def me = user()
        def review = reviewRepo.save(new Review(fromUserId: user().id, toUserId: user().id,
            tradeId: SEQ.getAndIncrement(), rating: 5, fromDisplayName: 'r', comment: 'good'))
        def second = null

        when:
        waitingBehind(me, { second = reviewService.toggleHelpful(me.id, review.id) }) {
            reviewService.toggleHelpful(me.id, review.id)
        }

        then:
        second == [helpfulCount: 1L, viewerHasVoted: true]
        voteRepo.countByReview(review.id) == 1
    }

    def "the second of two Favorite clicks waits, then leaves the first one's favorite"() {
        given:
        def me = user()
        def lo = loadoutRepo.save(new Loadout(ownerUserId: user().id, ownerName: 'o', name: 'L', visibility: 'PUBLIC'))
        def second = null

        when:
        waitingBehind(me, { second = loadoutService.toggleFavorite(me.id, lo.id) }) {
            loadoutService.toggleFavorite(me.id, lo.id)
        }

        then:
        second == [id: lo.id, favorites: 1, favorited: true]
        favoriteRepo.countByLoadout(lo.id) == 1
    }

    /** Holds the user's lock, lets {@code late} read and queue behind it, then
     *  runs {@code first} and commits. */
    private void waitingBehind(SteamUser u, Closure late, Closure first) {
        Thread t = null
        new TransactionTemplate(tm).executeWithoutResult {
            userRepo.findByIdForUpdate(u.id)
            t = Thread.start { late() }
            assert waitsForLock()
            first()
        }
        t.join()
    }

    /** True once another connection is queued behind a lock (up to 30 s). */
    private boolean waitsForLock() {
        for (int i = 0; i < 3000; i++) {
            if (jdbc.queryForObject('SELECT COUNT(*) FROM INFORMATION_SCHEMA.SESSIONS WHERE BLOCKER_ID IS NOT NULL', Long) > 0) return true
            Thread.sleep(10)
        }
        false
    }

    def "a request the database gave up on answers 409, not 500"() {
        when:
        def r = new GlobalExceptionHandler().handleLockConflict(
            new CannotAcquireLockException('deadlock detected'), new MockHttpServletRequest('POST', '/api/listings/1/buy'))

        then:
        r.statusCode.value() == 409
        r.body.code == 'TRY_AGAIN'
    }

    private int reprice(SteamUser u, String percent) {
        def session = new org.springframework.mock.web.MockHttpSession()
        session.setAttribute(com.sboxmarket.controller.SteamAuthController.SESSION_USER_ID, u.id)
        def r = org.springframework.test.web.servlet.setup.MockMvcBuilders.webAppContextSetup(web).build().perform(
            org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put('/api/listings/my-stall/bulk-adjust')
                .session(session).contentType('application/json').content("{\"percent\":\"${percent}\"}".toString())).andReturn().response
        if (r.status == 409) assert r.contentAsString.contains('PRICES_CHANGED')
        r.status
    }

    def "two price changes for a whole stall at once: one is saved in full, the other says to try again"() {
        given:
        def seller = user()
        def rows = (1..5).collect { listing(seller, 10G) }
        def late = null
        Thread t = null

        when: 'the second has read the old prices when the first commits'
        new TransactionTemplate(tm).executeWithoutResult {
            listingService.bulkAdjustPrices(seller.id, -10G)
            listingRepo.flush()
            t = Thread.start { late = reprice(seller, '-50') }
            assert waitsForLock()
        }
        t.join()

        then:
        late == 409
        rows.collect { listingRepo.findById(it.id).get().price }.unique() == [9.00G]
        rows.collect { itemRepo.findById(it.item.id).get().lowestPrice }.unique() == [9.00G]

        and: 'trying again works'
        reprice(seller, '-50') == 200
        rows.collect { listingRepo.findById(it.id).get().price }.unique() == [4.50G]
    }

    def "going away while prices change is not an error 500"() {
        given:
        def seller = user()
        def l = listing(seller, 10G)
        def late = null
        Thread t = null

        when:
        new TransactionTemplate(tm).executeWithoutResult {
            listingService.bulkAdjustPrices(seller.id, -10G)
            listingRepo.flush()
            t = Thread.start { try { late = listingService.setAwayMode(seller.id, true) } catch (Exception e) { late = e } }
            assert waitsForLock()
        }
        t.join()

        then:
        late instanceof org.springframework.orm.ObjectOptimisticLockingFailureException
        !listingRepo.findById(l.id).get().hidden
    }

    /** The buy button's request, as the browser sends it. */
    private int buyNow(SteamUser u, Listing l) {
        def mvc = org.springframework.test.web.servlet.setup.MockMvcBuilders.webAppContextSetup(web).build()
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post("/api/listings/${l.id}/buy")
            .sessionAttr('steamUserId', u.id).contentType('application/json').content("""{"expectedPrice":"${l.price}"}"""))
            .andReturn().response.status
    }

    def "three things bought at one moment are all bought, each paid once"() {
        given:
        def buyer = user()
        def seller = user()
        def rows = (1..3).collect { listing(seller, 10G) }

        when:
        def answers = together(rows.collect { l -> { -> buyNow(buyer, l) } })

        then:
        answers == [200, 200, 200]
        wallet(buyer).balance == 70G
        rows.every { listingRepo.findById(it.id).get().buyerUserId == buyer.id && tradeRepo.findAllByListingId(it.id).size() == 1 }
    }

    def "one thing bought three times at one moment is paid once"() {
        given:
        def buyer = user()
        def l = listing(user(), 10G)

        when:
        def answers = together((1..3).collect { { -> buyNow(buyer, l) } })

        then:
        answers.count(200) == 1
        wallet(buyer).balance == 90G
        tradeRepo.findAllByListingId(l.id).size() == 1
    }

    def "a second purchase that the wallet can no longer pay is refused, not charged"() {
        given:
        def buyer = user(15G)
        def seller = user()
        def rows = (1..2).collect { listing(seller, 10G) }

        when:
        def answers = together(rows.collect { l -> { -> buyNow(buyer, l) } })

        then:
        answers.count(200) == 1
        wallet(buyer).balance == 5G
    }

    private int post(SteamUser u, String path, Map body = [:]) {
        def mvc = org.springframework.test.web.servlet.setup.MockMvcBuilders.webAppContextSetup(web).build()
        mvc.perform(org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post(path)
            .sessionAttr(com.sboxmarket.controller.SteamAuthController.SESSION_USER_ID, u.id)
            .contentType('application/json').content(groovy.json.JsonOutput.toJson(body)))
            .andReturn().response.status
    }
    private Listing auctionWithBuyNow(SteamUser seller, BigDecimal price) {
        def l = listing(seller, 2G)
        l.listingType = 'AUCTION'; l.buyNowPrice = price; l.expiresAt = System.currentTimeMillis() + 3_600_000L
        listingRepo.save(l)
    }

    def "auction Buy Now, an accepted offer and a purchase at one moment are all made, each paid once"() {
        given:
        def buyer = user()
        def seller = user()
        def rows = [auctionWithBuyNow(seller, 10G), listing(seller, 12G), listing(seller, 10G)]
        def offer = offerService.makeOffer(buyer.id, buyer.displayName, rows[1].id, 10G)

        when:
        def answers = together([
            { -> post(buyer, "/api/bids/listing/${rows[0].id}/buy-now", [expectedPrice: '10.00']) },
            { -> post(seller, "/api/offers/${offer.id}/accept") },
            { -> buyNow(buyer, rows[2]) }])

        then:
        answers == [200, 200, 200]
        wallet(buyer).balance == 70G
        rows.every { tradeRepo.findAllByListingId(it.id).size() == 1 }
    }

    @Unroll
    def "losing a race on #uri says the listing changed, not that it was sold"() {
        when:
        def r = new GlobalExceptionHandler().handleOptimisticLock(
            new org.springframework.orm.ObjectOptimisticLockingFailureException(Listing, 1L), new MockHttpServletRequest('POST', uri))

        then:
        r.statusCode.value() == 409
        r.body.code == code

        where:
        uri                          | code
        '/api/bids/listing/1/buy-now' | 'LISTING_CHANGED'
        '/api/offers/1/accept'       | 'LISTING_CHANGED'
        '/api/listings/1/buy'        | 'LISTING_NOT_AVAILABLE'
        '/api/bids'                  | 'BID_CONFLICT'
        '/api/listings/my-stall/bulk-adjust' | 'PRICES_CHANGED'
        '/api/admin/users/5/wallet/freeze' | 'TRY_AGAIN'
        '/api/loadouts/7'            | 'TRY_AGAIN'
        '/api/listings/1/stall'      | 'TRY_AGAIN'
        '/api/listings/1'            | 'TRY_AGAIN'
        '/api/listings/sell'         | 'TRY_AGAIN'
        '/api/admin/listings/1/remove' | 'TRY_AGAIN'
        '/api/cart/checkout'         | 'LISTING_NOT_AVAILABLE'
    }
}

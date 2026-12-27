package com.sboxmarket

import com.sboxmarket.controller.SellerStatsController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.exception.UnauthorizedException
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.ReviewRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.TradeService
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpSession
import spock.lang.Specification
import spock.lang.Subject

/**
 * Coverage for the public seller-stats endpoints that drive the
 * homepage "Top Sellers" rail, per-card verified ✓ badge, and bulk
 * ship-time chips. The bulk parsers share the same contract as
 * WatchlistController.bulkCounts (malformed skip, 200-cap, omit
 * negatives, omit zero-data entries) — we pin it independently here
 * because these endpoints live in a separate controller with their
 * own `if (repo == null)` guards + data-source mixes.
 *
 * Also covers the newer `/me/verification-progress` endpoint that
 * tells signed-in sellers exactly what they need to hit for the ✓
 * badge — the threshold constants (10 sales, 4.0 rating) are load-
 * bearing for the seller-facing CTA copy.
 *
 * Batch 1068 — added to close the coverage gap identified by walking
 * the controller list vs. the test directory.
 */
class SellerStatsControllerSpec extends Specification {

    TradeRepository     tradeRepository    = Mock()
    SteamUserRepository steamUserRepository = Mock()
    ReviewRepository    reviewRepository   = Mock()
    ListingRepository   listingRepository  = Mock()
    TradeService        tradeService       = Mock()

    @Subject
    SellerStatsController controller = new SellerStatsController(
        tradeRepository    : tradeRepository,
        steamUserRepository: steamUserRepository,
        reviewRepository   : reviewRepository,
        listingRepository  : listingRepository,
        tradeService       : tradeService
    )

    HttpServletRequest req = Mock()
    HttpSession        ses = Mock()

    private void anonSession() {
        1 * req.session >> ses
        1 * ses.getAttribute(SteamAuthController.SESSION_USER_ID) >> null
    }
    private void authedSession(long uid = 100L) {
        1 * req.session >> ses
        1 * ses.getAttribute(SteamAuthController.SESSION_USER_ID) >> uid
    }

    /** A findTopSellersSince row — the JPQL projects a Map keyed by the
     *  SELECT aliases (sellerUserId, saleCount, buyerCount, totalRevenue). */
    private static Map topRow(long sellerId, long saleCount, BigDecimal revenue, long buyerCount = 5L) {
        [sellerUserId: sellerId, saleCount: saleCount, buyerCount: buyerCount, totalRevenue: revenue]
    }

    /** A deliveredTotalsBySeller row: enough buyers and value unless said otherwise. */
    private static Object[] sold(long sellerId, long trades, long buyers = 5L, BigDecimal value = 200.00G) {
        [sellerId, trades, buyers, value] as Object[]
    }

    // ── top ───────────────────────────────────────────────────────

    def "top() returns [] and caches the empty result when no sellers traded"() {
        given:
        1 * tradeRepository.findTopSellersSince(_, _) >> []

        when:
        def resp = controller.top(7, 5)

        then:
        resp.body == []
        resp.headers.getFirst('Cache-Control')?.contains('max-age=120')
    }

    def "top() projects seller rows with display name, sale count and revenue"() {
        given:
        1 * tradeRepository.findTopSellersSince(_, _) >> [
            topRow(1L, 12L, new BigDecimal('340.00'))
        ]
        1 * steamUserRepository.findAllById([1L]) >> [
            new com.sboxmarket.model.SteamUser(id: 1L, displayName: 'Bob',
                avatarUrl: 'https://cdn/b.jpg', banned: false)
        ]
        // Batch 1089 — single bulk aggregate replaces N+1 per-seller call.
        // Shape is [uid, count, avg] for every seller with at least one review.
        1 * reviewRepository.aggregateForUsers([1L]) >> [([1L, 3L, new BigDecimal('4.60')] as Object[])]

        when:
        def resp = controller.top(7, 5)

        then:
        resp.body.size() == 1
        resp.body[0].sellerUserId == 1L
        resp.body[0].displayName == 'Bob'
        resp.body[0].avatarUrl == 'https://cdn/b.jpg'
        resp.body[0].saleCount == 12L
        resp.body[0].totalRevenue == new BigDecimal('340.00')
        resp.body[0].rating == [average: new BigDecimal('4.60'), count: 3L]
    }

    def "top() filters banned sellers out of the public leaderboard (batch 352)"() {
        given: 'seller 2 is banned — must not surface even though they top the trade count'
        1 * tradeRepository.findTopSellersSince(_, _) >> [
            topRow(2L, 99L, new BigDecimal('9000.00')),
            topRow(1L, 10L, new BigDecimal('100.00'))
        ]
        1 * steamUserRepository.findAllById([2L, 1L]) >> [
            new com.sboxmarket.model.SteamUser(id: 2L, displayName: 'Banned', banned: true),
            new com.sboxmarket.model.SteamUser(id: 1L, displayName: 'Clean', banned: false)
        ]
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.top(7, 5)

        then: 'only the clean seller remains'
        resp.body*.sellerUserId == [1L]
    }

    def "top() leaves out a seller whose sales all went to a few buyers"() {
        given: 'ninety sales, all to one second account'
        1 * tradeRepository.findTopSellersSince(_, _) >> [
            topRow(1L, 9L, 100.00G, 8L), topRow(2L, 90L, 0.90G, 1L)
        ]
        1 * steamUserRepository.findAllById([1L]) >> [new com.sboxmarket.model.SteamUser(id: 1L, displayName: 'A', banned: false)]
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.top(7, 5)

        then:
        resp.body*.sellerUserId == [1L]
        resp.body[0].buyerCount == 8L
    }

    def "top() still fills the rail when a top seller is banned"() {
        given:
        org.springframework.data.domain.Pageable seen = null
        1 * tradeRepository.findTopSellersSince(_, _) >> { args ->
            seen = args[1]
            [topRow(2L, 99L, new BigDecimal('900.00')), topRow(1L, 10L, new BigDecimal('100.00')), topRow(3L, 5L, new BigDecimal('50.00'))]
        }
        steamUserRepository.findAllById(_) >> [
            new com.sboxmarket.model.SteamUser(id: 2L, displayName: 'Banned', banned: true),
            new com.sboxmarket.model.SteamUser(id: 1L, displayName: 'A', banned: false),
            new com.sboxmarket.model.SteamUser(id: 3L, displayName: 'C', banned: false)
        ]
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.top(7, 2)

        then:
        seen.pageSize > 2
        resp.body*.sellerUserId == [1L, 3L]
    }

    def "top() emits null rating for a seller with zero reviews"() {
        given:
        1 * tradeRepository.findTopSellersSince(_, _) >> [topRow(1L, 15L, new BigDecimal('50.00'))]
        1 * steamUserRepository.findAllById([1L]) >> [
            new com.sboxmarket.model.SteamUser(id: 1L, displayName: 'Bob', banned: false)
        ]
        1 * reviewRepository.aggregateForUsers([1L]) >> []

        when:
        def resp = controller.top(7, 5)

        then: 'no reviews → rating is null, not a misleading 0.00'
        resp.body[0].rating == null
    }

    def "top() defaults totalRevenue to zero when the aggregate sum is null"() {
        given: 'a SUM over zero priced rows can come back null'
        1 * tradeRepository.findTopSellersSince(_, _) >> [topRow(1L, 4L, null)]
        1 * steamUserRepository.findAllById([1L]) >> [
            new com.sboxmarket.model.SteamUser(id: 1L, displayName: 'Bob', banned: false)
        ]
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.top(7, 5)

        then:
        resp.body[0].totalRevenue == BigDecimal.ZERO
    }

    def "top() clamps an oversized limit to 20 rows"() {
        given: 'more clean sellers than the cap, fetched with headroom for banned ones'
        org.springframework.data.domain.Pageable seenPage = null
        1 * tradeRepository.findTopSellersSince(_, _) >> { args ->
            seenPage = args[1]
            (1L..25L).collect { topRow(it, 30L - it, new BigDecimal('10.00')) }
        }
        steamUserRepository.findAllById(_) >> (1L..25L).collect {
            new com.sboxmarket.model.SteamUser(id: it, displayName: 'S' + it, banned: false)
        }
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.top(7, 9999)

        then:
        seenPage.pageSize == 30
        resp.body.size() == 20
    }

    def "top() serves a second identical call from the 60-second cache"() {
        given: 'the underlying repo is hit exactly once across two identical calls'
        1 * tradeRepository.findTopSellersSince(_, _) >> [topRow(1L, 5L, new BigDecimal('10.00'))]
        1 * steamUserRepository.findAllById(_) >> [
            new com.sboxmarket.model.SteamUser(id: 1L, displayName: 'Bob', banned: false)
        ]
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def first  = controller.top(7, 5)
        def second = controller.top(7, 5)

        then: 'second call never re-queries — same payload served from cache'
        first.body == second.body
        first.body*.sellerUserId == [1L]
    }

    def "top() does not serve a different (days,limit) key from a stale cache entry"() {
        given: 'two distinct keys must each hit the repo — no cross-key bleed'
        2 * tradeRepository.findTopSellersSince(_, _) >> []

        when:
        controller.top(7, 5)
        controller.top(30, 10)

        then:
        noExceptionThrown()
    }

    // ── search ────────────────────────────────────────────────────

    def "search() returns [] for a query shorter than 2 chars"() {
        when:
        def resp = controller.search('a', null, null)

        then:
        0 * steamUserRepository.searchPublicSellers(_, _)
        resp.body == []
        resp.headers.getFirst('Cache-Control')?.contains('max-age=60')
    }

    def "search() returns [] for a null query"() {
        when:
        def resp = controller.search(null, null, null)

        then:
        0 * steamUserRepository.searchPublicSellers(_, _)
        resp.body == []
    }

    def "search() falls back to the `search` alias param when `q` is blank"() {
        given:
        1 * steamUserRepository.searchPublicSellers('bob', _) >> []

        when:
        controller.search('', 'bob', null)

        then:
        noExceptionThrown()
    }

    def "search() projects matched sellers with sold/active counts and verified flag"() {
        given:
        1 * steamUserRepository.searchPublicSellers('bob', _) >> [
            ([1L, 'Bobby', 'https://cdn/1.jpg'] as Object[])
        ]
        1 * listingRepository.countSoldByMultipleSellers([1L]) >> [([1L, 12L] as Object[])]
        1 * tradeRepository.deliveredTotalsBySeller([1L]) >> [sold(1L, 11L)]
        1 * listingRepository.countActiveByMultipleSellers([1L]) >> [([1L, 3L] as Object[])]
        reviewRepository.aggregateForUsers([1L]) >> [([1L, 4L, new BigDecimal('4.50')] as Object[])]

        when:
        def resp = controller.search('bob', null, null)

        then:
        resp.body.size() == 1
        resp.body[0].sellerUserId == 1L
        resp.body[0].displayName == 'Bobby'
        resp.body[0].soldCount == 12L
        resp.body[0].activeListings == 3L
        resp.body[0].verified == true       // 11 delivered trades, 4.5 rating
        resp.body[0].ratingCount == 4L
        resp.body[0].ratingAverage == new BigDecimal('4.50')
    }

    def "search() escapes LIKE wildcards so % and _ match literally"() {
        when:
        controller.search('a_b%c\\d', null, null)

        then:
        1 * steamUserRepository.searchPublicSellers('a\\_b\\%c\\\\d', _) >> []
    }

    def "search() ranks a wide candidate set before trimming to the limit"() {
        given: 'the query returns names A→Z; the busy verified seller sorts last alphabetically'
        1 * steamUserRepository.searchPublicSellers('an', { it.pageSize == SellerStatsController.SELLER_SEARCH_CANDIDATES }) >> [
            ([1L, 'Andy', null] as Object[]),
            ([2L, 'Anna', null] as Object[]),
            ([3L, 'Zane', null] as Object[])
        ]
        1 * listingRepository.countSoldByMultipleSellers(_) >> [([3L, 80L] as Object[])]
        1 * listingRepository.countActiveByMultipleSellers(_) >> []
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.search('an', null, 1)

        then: 'Zane is returned even though only one result was asked for'
        resp.body*.sellerUserId == [3L]
    }

    def "search() ranks verified sellers above unverified ones"() {
        given: 'two Bobs — only the second qualifies for the ✓ badge'
        1 * steamUserRepository.searchPublicSellers('bob', _) >> [
            ([1L, 'Bob A', null] as Object[]),
            ([2L, 'Bob B', null] as Object[])
        ]
        1 * listingRepository.countSoldByMultipleSellers(_) >> [
            ([1L, 60L] as Object[]),     // 60 listings marked SOLD...
            ([2L, 12L] as Object[])
        ]
        1 * tradeRepository.deliveredTotalsBySeller(_) >> [
            sold(1L, 2L),     // ...but only 2 delivered → not verified
            sold(2L, 12L)      // 12 delivered → verified
        ]
        1 * listingRepository.countActiveByMultipleSellers(_) >> []
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.search('bob', null, null)

        then: 'verified Bob B sorts first despite alphabetical order and more SOLD listings putting Bob A first'
        resp.body*.sellerUserId == [2L, 1L]
        resp.body.find { it.sellerUserId == 1L }.verified == false
    }

    def "search() emits null ratingAverage for a seller with no reviews"() {
        given:
        1 * steamUserRepository.searchPublicSellers('bob', _) >> [([1L, 'Bob', null] as Object[])]
        1 * listingRepository.countSoldByMultipleSellers(_) >> [([1L, 1L] as Object[])]
        1 * listingRepository.countActiveByMultipleSellers(_) >> []
        reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.search('bob', null, null)

        then: 'no reviews → null average so the UI shows "No reviews yet"'
        resp.body[0].ratingCount == 0L
        resp.body[0].ratingAverage == null
    }

    def "search() returns [] when the repo finds no matching sellers"() {
        given:
        1 * steamUserRepository.searchPublicSellers('zzz', _) >> []

        when:
        def resp = controller.search('zzz', null, null)

        then:
        resp.body == []
        resp.headers.getFirst('Cache-Control')?.contains('max-age=60')
    }

    // ── bulkShipTimes ─────────────────────────────────────────────

    def "bulkShipTimes() returns {} on null ids param"() {
        when:
        def resp = controller.bulkShipTimes(null)

        then: 'no parsing, no service round-trip'
        0 * tradeService.typicalShipMsBulk(_)
        resp.body == [:]
    }

    def "bulkShipTimes() returns {} on blank ids"() {
        when:
        def resp = controller.bulkShipTimes('   ')

        then:
        0 * tradeService.typicalShipMsBulk(_)
        resp.body == [:]
    }

    def "bulkShipTimes() skips malformed tokens and negatives"() {
        given: 'only positive Long values survive the parser, then the bulk aggregate runs once'
        List<Long> queried = null
        1 * tradeService.typicalShipMsBulk(_) >> { args ->
            queried = args[0] as List<Long>
            [7L: 3_600_000L]
        }

        when:
        def resp = controller.bulkShipTimes('abc,-5,7,,0')

        then: 'negatives + zero + non-numeric tokens never reach the bulk query'
        queried == [7L]
        resp.body == [7L: 3_600_000L]
    }

    def "bulkShipTimes() omits sellers below the noise floor (service returns null)"() {
        given: 'the bulk aggregate omits sub-noise-floor sellers from its result map'
        // typicalShipMsBulk already drops sellers below the 3-sample floor
        // (pinned by TradeServiceTypicalShipBulkSpec); the controller passes
        // the omission straight through.
        1 * tradeService.typicalShipMsBulk([1L, 2L]) >> [2L: 7_200_000L]

        when:
        def resp = controller.bulkShipTimes('1,2')

        then: 'only sellers with enough data appear in the response'
        resp.body == [2L: 7_200_000L]
    }

    def "bulkShipTimes() caps input at 200 ids"() {
        given:
        def lots = (1..250).collect { String.valueOf(it) }.join(',')
        List<Long> queried = null
        1 * tradeService.typicalShipMsBulk(_) >> { args ->
            queried = args[0] as List<Long>
            [:]
        }

        when:
        controller.bulkShipTimes(lots)

        then: 'at most 200 uids handed to the bulk query, never 250'
        queried.size() <= 200

        and: 'the bulk path replaces the old per-seller fan-out entirely'
        0 * tradeService.typicalShipMs(_)
    }

    def "bulkShipTimes() dedupes repeated ids before querying"() {
        given: 'the controller .unique()s before the single bulk call'
        List<Long> queried = null
        1 * tradeService.typicalShipMsBulk(_) >> { args ->
            queried = args[0] as List<Long>
            [5L: 1_000_000L]
        }

        when:
        def resp = controller.bulkShipTimes('5,5,5,5')

        then: 'the unique() collapses four 5s to a single id in one service call'
        queried == [5L]
        resp.body == [5L: 1_000_000L]
    }

    def "bulkShipTimes() carries the 2-minute public cache header"() {
        given:
        _ * tradeService.typicalShipMsBulk(_) >> [1L: 1_000L]

        when:
        def resp = controller.bulkShipTimes('1')

        then:
        def cc = resp.headers.getFirst('Cache-Control')
        cc?.contains('public')
        cc?.contains('max-age=120')
    }

    // ── verifiedBulk ─────────────────────────────────────────────

    def "verifiedBulk() returns {} on blank ids"() {
        when:
        def resp = controller.verifiedBulk('')

        then:
        0 * tradeRepository.deliveredTotalsBySeller(_)
        resp.body == [:]
    }

    def "verifiedBulk() omits sellers with <10 sales"() {
        given: 'seller 1 has 9 sales (below threshold), seller 2 has 10 (qualifies)'
        1 * tradeRepository.deliveredTotalsBySeller(_) >> [
            sold(1L, 9L),
            sold(2L, 10L)
        ]
        1 * reviewRepository.aggregateForUsers(_) >> [
            ([1L, 0L, null] as Object[]),
            ([2L, 0L, null] as Object[])
        ]

        when:
        def resp = controller.verifiedBulk('1,2')

        then: 'only seller 2 crosses the 10-sale threshold'
        resp.body == [2L: true]
    }

    def "verifiedBulk() omits sellers with avg rating < 4.0 even if sales qualify"() {
        given:
        1 * tradeRepository.deliveredTotalsBySeller(_) >> [
            sold(1L, 20L),
            sold(2L, 20L)
        ]
        // 1L is a 3.5-star seller (fails threshold); 2L is 4.2 (passes)
        1 * reviewRepository.aggregateForUsers(_) >> [
            ([1L, 4L, new BigDecimal('3.50')] as Object[]),
            ([2L, 5L, new BigDecimal('4.20')] as Object[])
        ]

        when:
        def resp = controller.verifiedBulk('1,2')

        then:
        resp.body == [2L: true]
    }

    def "verifiedBulk() verifies a zero-review but high-sales seller (no reviews OR >= 4.0)"() {
        given:
        1 * tradeRepository.deliveredTotalsBySeller(_) >> [sold(7L, 50L)]
        1 * reviewRepository.aggregateForUsers(_) >> []   // no review aggregate row

        when:
        def resp = controller.verifiedBulk('7')

        then: 'no reviews == treat as neutral, verify if sales qualify'
        resp.body == [7L: true]
    }

    def "verifiedBulk() skips malformed tokens"() {
        given:
        List<Long> capturedIds = null
        1 * tradeRepository.deliveredTotalsBySeller(_) >> { args ->
            capturedIds = args[0]
            [sold(5L, 20L)]
        }
        1 * reviewRepository.aggregateForUsers(_) >> []

        when:
        controller.verifiedBulk('abc,5,,xyz,-7')

        then:
        capturedIds == [5L]
    }

    def "verifiedBulk() carries the 2-minute public cache header"() {
        given:
        1 * tradeRepository.deliveredTotalsBySeller(_) >> []
        1 * reviewRepository.aggregateForUsers(_) >> []

        when:
        def resp = controller.verifiedBulk('1')

        then:
        def cc = resp.headers.getFirst('Cache-Control')
        cc?.contains('public')
        cc?.contains('max-age=120')
    }

    // ── myVerificationProgress ──────────────────────────────────

    def "myVerificationProgress() requires sign-in"() {
        given: anonSession()
        when:  controller.myVerificationProgress(req)
        then:  thrown(UnauthorizedException)
        0 * tradeRepository.deliveredTotalsBySeller(_)
    }

    def "myVerificationProgress() reports salesNeeded + thresholds for a new seller"() {
        given:
        authedSession(100L)
        1 * tradeRepository.deliveredTotalsBySeller([100L]) >> [sold(100L, 3L)]
        1 * reviewRepository.aggregateForUsers([100L]) >> []   // no reviews yet

        when:
        def resp = controller.myVerificationProgress(req)

        then:
        resp.body.verified == false
        resp.body.soldCount == 3L
        resp.body.salesNeeded == 7L     // 10 - 3
        resp.body.ratingCount == 0L
        resp.body.ratingAverage == null
        resp.body.ratingOk == true      // no reviews treated as neutral
        resp.body.buyersNeeded == 0L
        resp.body.valueNeeded == 0G
        resp.body.thresholdSales == 10L
        resp.body.thresholdBuyers == 5L
        resp.body.thresholdValue == 50G
        resp.body.thresholdRating == 4.0d
    }

    def "myVerificationProgress() returns verified:true when both thresholds met"() {
        given:
        authedSession(100L)
        1 * tradeRepository.deliveredTotalsBySeller([100L]) >> [sold(100L, 25L)]
        1 * reviewRepository.aggregateForUsers([100L]) >> [([100L, 4L, new BigDecimal('4.50')] as Object[])]

        when:
        def resp = controller.myVerificationProgress(req)

        then:
        resp.body.verified == true
        resp.body.soldCount == 25L
        resp.body.salesNeeded == 0L
        resp.body.ratingAverage == new BigDecimal('4.50')
        resp.body.ratingCount == 4L
        resp.body.ratingOk == true
    }

    def "myVerificationProgress() says how many buyers and how much value are missing"() {
        given: 'eleven one-cent sales to one account'
        authedSession(100L)
        1 * tradeRepository.deliveredTotalsBySeller([100L]) >> [sold(100L, 11L, 1L, 0.11G)]
        1 * reviewRepository.aggregateForUsers([100L]) >> [([100L, 11L, 5.0G] as Object[])]

        when:
        def resp = controller.myVerificationProgress(req)

        then:
        resp.body.verified == false
        resp.body.salesNeeded == 0L
        resp.body.buyerCount == 1L
        resp.body.buyersNeeded == 4L
        resp.body.totalValue == 0.11G
        resp.body.valueNeeded == 49.89G
    }

    def "myVerificationProgress() blocks verification on a low rating"() {
        given:
        authedSession(100L)
        1 * tradeRepository.deliveredTotalsBySeller([100L]) >> [sold(100L, 20L)]
        1 * reviewRepository.aggregateForUsers([100L]) >> [([100L, 5L, new BigDecimal('3.20')] as Object[])]

        when:
        def resp = controller.myVerificationProgress(req)

        then:
        resp.body.verified == false
        resp.body.salesNeeded == 0L
        resp.body.ratingOk == false
        resp.body.ratingAverage == new BigDecimal('3.20')
    }

    def "myVerificationProgress() shows an average under the bar rounded down, never lower than it is"() {
        given:
        authedSession(100L)
        1 * tradeRepository.deliveredTotalsBySeller([100L]) >> [sold(100L, 20L)]
        1 * reviewRepository.aggregateForUsers([100L]) >> [([100L, 5L, avg] as Object[])]

        when:
        def resp = controller.myVerificationProgress(req)

        then:
        resp.body.ratingOk == ok
        resp.body.ratingAverage == new BigDecimal(shown)

        where:
        avg     | ok    | shown
        3.996d  | false | '3.99'
        2.3d    | false | '2.30'
        11.5d/5 | false | '2.30'
        4.666d  | true  | '4.67'
    }

    def "myVerificationProgress() handles review aggregate exception (treats as zero)"() {
        given:
        authedSession(100L)
        1 * tradeRepository.deliveredTotalsBySeller([100L]) >> [sold(100L, 50L)]
        1 * reviewRepository.aggregateForUsers([100L]) >> { throw new RuntimeException('db pool empty') }

        when:
        def resp = controller.myVerificationProgress(req)

        then: 'defensive — logs debug, continues with ratingCount=0 (neutral)'
        resp.body.verified == true
        resp.body.ratingCount == 0L
        resp.body.ratingAverage == null
        resp.body.ratingOk == true
    }

    // ── /sellers/avatars bulk lookup ───────────────────────────

    def "avatarsBulk() returns {} on null ids (no round-trip)"() {
        when:
        def resp = controller.avatarsBulk(null)

        then:
        resp.body == [:]
        0 * steamUserRepository.findAllById(_)
    }

    def "avatarsBulk() returns {} on blank ids"() {
        when:
        def resp = controller.avatarsBulk('   ')

        then:
        resp.body == [:]
        0 * steamUserRepository.findAllById(_)
    }

    def "avatarsBulk() emits only sellers with a non-blank avatarUrl"() {
        given: 'user 100 has avatar, 200 is blank, 300 has a real URL'
        def u100 = new com.sboxmarket.model.SteamUser(id: 100L, avatarUrl: '')
        def u200 = new com.sboxmarket.model.SteamUser(id: 200L, avatarUrl: null)
        def u300 = new com.sboxmarket.model.SteamUser(
            id: 300L, avatarUrl: 'https://avatars.fastly.steamstatic.com/abc.jpg'
        )
        1 * steamUserRepository.findAllById([100L, 200L, 300L]) >> [u100, u200, u300]

        when:
        def resp = controller.avatarsBulk('100,200,300')

        then: 'blank + null URLs fall through to the frontend monogram fallback'
        resp.body.size() == 1
        resp.body[300L] == 'https://avatars.fastly.steamstatic.com/abc.jpg'
        resp.headers.getFirst('Cache-Control') == 'public, max-age=300'
    }

    def "avatarsBulk() drops malformed tokens (grid must keep rendering)"() {
        given:
        List<Long> captured = null
        1 * steamUserRepository.findAllById(_) >> { args ->
            captured = args[0] as List<Long>
            captured.collect { id ->
                new com.sboxmarket.model.SteamUser(id: id, avatarUrl: 'https://cdn/x.jpg')
            }
        }

        when: 'garbage mixed in with a real id — same policy as /verified'
        def resp = controller.avatarsBulk('42,abc,-5,0, ,not-a-number')

        then: 'only the legit positive id survives parsing'
        captured == [42L]
        resp.body[42L] == 'https://cdn/x.jpg'
    }

    def "avatarsBulk() caps at 200 input ids"() {
        given: 'client hands 250 ids — endpoint must truncate to 200'
        def ids = (1L..250L).collect { it.toString() }.join(',')
        List<Long> captured = null
        1 * steamUserRepository.findAllById(_) >> { args ->
            captured = args[0] as List<Long>
            []
        }

        when:
        controller.avatarsBulk(ids)

        then:
        captured.size() == 200
        captured.first() == 1L
        captured.last() == 200L
    }

    // ── /sellers/names bulk lookup ─────────────────────────────

    def "namesBulk() returns {} on null/blank ids (no round-trip)"() {
        when:
        def a = controller.namesBulk(null)
        def b = controller.namesBulk('   ')

        then:
        a.body == [:]
        b.body == [:]
        0 * steamUserRepository.findAllById(_)
    }

    def "namesBulk() emits only sellers with a non-blank displayName"() {
        given:
        def u100 = new com.sboxmarket.model.SteamUser(id: 100L, displayName: null)
        def u200 = new com.sboxmarket.model.SteamUser(id: 200L, displayName: '   ')
        def u300 = new com.sboxmarket.model.SteamUser(id: 300L, displayName: 'alice')
        1 * steamUserRepository.findAllById([100L, 200L, 300L]) >> [u100, u200, u300]

        when:
        def resp = controller.namesBulk('100,200,300')

        then: 'null + blank names drop; frontend falls back to "Steam user" placeholders'
        resp.body == [300L: 'alice']
        resp.headers.getFirst('Cache-Control') == 'public, max-age=300'
    }
}

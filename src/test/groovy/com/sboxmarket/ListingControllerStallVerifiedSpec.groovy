package com.sboxmarket

import com.sboxmarket.controller.ListingController
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ReviewRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.ReviewService
import spock.lang.Specification

/**
 * The public stall's ✓ Verified badge needs 10+ sales and an average of at
 * least 4.0. The stall read the one-decimal display average, so a 3.96★
 * seller rounded to 4.0 and showed Verified on their stall while seller
 * search and their own progress card (which use the raw average) did not.
 */
class ListingControllerStallVerifiedSpec extends Specification {

    SteamUserRepository steamUserRepository = Mock()
    ListingService      listingService      = Mock()
    ReviewService       reviewService       = Mock()
    TradeRepository     tradeRepository     = Mock()
    ReviewRepository    reviewRepository    = Mock()

    ListingController controller = new ListingController(
        steamUserRepository: steamUserRepository,
        listingService:      listingService,
        reviewService:       reviewService,
        tradeRepository:     tradeRepository,
        reviewRepository:    reviewRepository
    )

    private Map stallFor(Map summary, long delivered = 12L, long buyers = 5L, BigDecimal value = 50.00G) {
        tradeRepository.deliveredTotalsBySeller([5L]) >> [([5L, delivered, buyers, value] as Object[])]
        reviewRepository.aggregateForUsers([5L]) >> (summary.count ? [([5L, summary.count, summary.averageRaw] as Object[])] : [])
        steamUserRepository.findById(5L) >> Optional.of(new SteamUser(id: 5L, steamId64: '76561190000000005', displayName: 'Seller'))
        listingService.findActiveVisibleBySeller(5L, _) >> []
        listingService.countActiveBySeller(5L) >> 0L
        listingService.finishedSalesOf(5L) >> [total: 12L, last24h: 0L, last7d: 0L, last30d: 0L, lastSoldAt: null]
        reviewService.summaryForUser(5L) >> summary
        reviewService.summariesForUsers(_) >> [:]
        controller.publicStall(5L, null).body as Map
    }

    def "a 3.96 average shown as 4.0 does not earn the Verified badge"() {
        expect:
        stallFor([count: 25L, average: 4.0d, averageRaw: 3.96d, histogram: [0, 24, 1, 0, 0]]).seller.verified == false
    }

    def "a real 4.0 average with 10+ sales is Verified"() {
        expect:
        stallFor([count: 4L, average: 4.0d, averageRaw: 4.0d, histogram: [0, 4, 0, 0, 0]]).seller.verified == true
    }

    def "a seller with sales and no reviews yet is Verified"() {
        expect:
        stallFor([count: 0, average: null, histogram: [0, 0, 0, 0, 0]]).seller.verified == true
    }

    def "12 listings marked SOLD but only 9 delivered trades is not Verified"() {
        expect: 'a sale later cancelled or refunded no longer counts toward the badge'
        stallFor([count: 0, average: null, histogram: [0, 0, 0, 0, 0]], 9L).seller.verified == false
    }

    def "exactly 10 delivered trades crosses the threshold"() {
        expect:
        stallFor([count: 0, average: null, histogram: [0, 0, 0, 0, 0]], 10L).seller.verified == true
    }

    def "sales to four buyers, or worth under 50 dollars, are not enough"() {
        expect:
        stallFor([count: 0], 50L, buyers, value).seller.verified == expected

        where:
        buyers | value  || expected
        4L     | 900.0G || false
        5L     | 49.99G || false
        5L     | 50.00G || true
    }
}

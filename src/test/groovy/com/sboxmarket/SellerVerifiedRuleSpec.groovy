package com.sboxmarket

import com.sboxmarket.repository.ReviewRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.SellerVerifiedRule
import com.sboxmarket.service.SellerVerifiedRule.Standing
import spock.lang.Specification
import spock.lang.Unroll

/** The one Verified seller rule: 10+ delivered trades worth $50+ to 5+ buyers,
 *  AND (no reviews OR a raw average, each buyer counted once, of 4.0+). */
class SellerVerifiedRuleSpec extends Specification {

    TradeRepository tradeRepo = Mock()
    ReviewRepository reviewRepo = Mock()

    @Unroll
    def "trades=#trades buyers=#buyers value=#value reviews=#reviews avg=#avg -> #expected"() {
        expect:
        new Standing(trades, buyers, value, reviews, avg).verified == expected

        where:
        trades | buyers | value   | reviews | avg   || expected
        9L     | 9L     | 500.00G | 0L      | null  || false
        10L    | 5L     | 50.00G  | 0L      | null  || true
        10L    | 4L     | 500.00G | 0L      | null  || false
        10L    | 5L     | 49.99G  | 0L      | null  || false
        11L    | 1L     | 0.11G   | 11L     | 5.0d  || false
        10L    | 5L     | 50.00G  | 5L      | 4.0d  || true
        10L    | 5L     | 50.00G  | 5L      | 3.96d || false
        50L    | 9L     | 500.00G | 5L      | null  || false
        0L     | 0L     | 0.00G   | 0L      | null  || false
    }

    def "what is still needed never goes below zero"() {
        expect:
        with(new Standing(3L, 2L, 12.50G, 0L, null)) { tradesNeeded == 7L; buyersNeeded == 3L; valueNeeded == 37.50G }
        with(new Standing(25L, 8L, 90.00G, 0L, null)) { tradesNeeded == 0L; buyersNeeded == 0L; valueNeeded == 0G }
    }

    def "no query on empty input or when no repository is wired"() {
        when:
        def empty = SellerVerifiedRule.standings(tradeRepo, reviewRepo, [])
        def noRepo = SellerVerifiedRule.standings(null, reviewRepo, [1L])
        def single = SellerVerifiedRule.standing(null, null, 1L)

        then:
        0 * tradeRepo._
        0 * reviewRepo._
        empty == [:]
        noRepo == [:]
        single == SellerVerifiedRule.NONE
    }

    def "rows are matched by seller, and a seller with nothing is absent"() {
        given:
        tradeRepo.deliveredTotalsBySeller([1L, 2L, 3L]) >> [([1L, 12L, 6L, 80.00G] as Object[])]
        reviewRepo.aggregateForUsers([1L, 2L, 3L]) >> [([1L, 3L, 4.5d] as Object[]), ([2L, 1L, 5.0d] as Object[])]

        expect:
        SellerVerifiedRule.standings(tradeRepo, reviewRepo, [1L, 2L, 3L, 1L, null]) == [
            1L: new Standing(12L, 6L, 80.00G, 3L, 4.5d), 2L: new Standing(0L, 0L, 0.00G, 1L, 5.0d)]
    }
}

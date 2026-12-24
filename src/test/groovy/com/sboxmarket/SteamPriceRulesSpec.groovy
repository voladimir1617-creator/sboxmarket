package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.SteamPricePoint
import com.sboxmarket.service.SteamPriceRules
import spock.lang.Specification

/** What a Steam quote is worth, and when it stops counting. */
class SteamPriceRulesSpec extends Specification {

    static final long DAY = 86_400_000L
    static final long NOW = 20_000L * DAY + 5_000L

    private static BigDecimal bd(v) { v == null ? null : new BigDecimal(v as String) }

    private static SteamPricePoint day(long ago, reference, median = reference) {
        new SteamPricePoint(itemId: 1L, utcDay: 20_000L - ago, reference: bd(reference), median: bd(median))
    }

    def "the reference is the lower of ask #ask and median #median: #expected"() {
        expect:
        SteamPriceRules.reference(bd(ask), bd(median), 50, [], NOW) == bd(expected)

        where:
        ask    | median | expected | why
        '2.87' | '0.80' | '0.80'   | 'the thin-market ask is not the value'
        '1.50' | '2.00' | '1.50'   | 'anyone can pay the ask right now'
        null   | '0.80' | '0.80'   | 'sold out, but it did sell'
        '0.80' | '0.80' | '0.80'   | ''
    }

    def "an ask with no sale behind it is not a reference"() {
        expect:
        SteamPriceRules.reference(bd('999.00'), null, null, [], NOW) == null
        SteamPriceRules.reference(null, null, null, [], NOW) == null
    }

    def "with no sale in 24h the newest median of the last 30 days stands in"() {
        given:
        def past = [day(20, '3.00'), day(4, '1.10'), day(1, null, null)]

        expect:
        SteamPriceRules.reference(bd('9.00'), null, null, past, NOW) == bd('1.10')
        SteamPriceRules.reference(bd('1.00'), null, null, past, NOW) == bd('1.00')
        SteamPriceRules.reference(bd('9.00'), null, null, [day(31, '1.10')], NOW) == null
    }

    def "on a thin market one odd sale cannot more than double the reference"() {
        given:
        def past = [day(3, '0.80'), day(2, '0.82'), day(1, '0.78')]

        expect: "asked 50, one sale at 45: held at twice the usual"
        SteamPriceRules.reference(bd('50.00'), bd('45.00'), 1, past, NOW) == bd('1.60')

        and: "with real volume the jump is believed"
        SteamPriceRules.reference(bd('50.00'), bd('45.00'), 40, past, NOW) == bd('45.00')

        and: "falls are never held back"
        SteamPriceRules.reference(bd('0.10'), bd('0.12'), 1, past, NOW) == bd('0.10')
    }

    def "the 30-day change needs a quote from about 30 days ago"() {
        expect:
        SteamPriceRules.change30d(bd('1.20'), [day(30, '1.00'), day(1, '5.00')], NOW) == 20
        SteamPriceRules.change30d(bd('4.00'), [day(28, '3.00')], NOW) == 33
        SteamPriceRules.change30d(bd('0.50'), [day(33, '1.00')], NOW) == -50
        SteamPriceRules.change30d(bd('90.00'), [day(30, '1.00')], NOW) == 99
        SteamPriceRules.change30d(bd('1.20'), [day(10, '1.00')], NOW) == 0
        SteamPriceRules.change30d(null, [day(30, '1.00')], NOW) == 0
    }

    def "an item's Steam price disappears when the quote is out of date, and the last known one keeps its age"() {
        given:
        long at = System.currentTimeMillis() - age
        def item = new Item(steamPrice: bd('2.00'), steamUpdatedAt: at)

        expect:
        item.steamStale == stale
        item.steamPrice == (stale ? null : bd('2.00'))
        item.steamReference == bd('2.00')
        item.steamUpdatedAt == at

        where:
        age                                       | stale
        60_000L                                   | false
        SteamPriceRules.STALE_AFTER_MS - 60_000L  | false
        SteamPriceRules.STALE_AFTER_MS + 60_000L  | true
    }

    def "a price of unknown age is not shown at all"() {
        given: "a row from before the follower: a price with no fetch time"
        def item = new Item(steamPrice: bd('2.00'), steamUpdatedAt: null)

        expect:
        item.steamStale
        item.steamPrice == null
        item.steamReference == null
    }
}

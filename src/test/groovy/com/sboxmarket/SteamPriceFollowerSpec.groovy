package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.SteamPricePoint
import com.sboxmarket.model.SteamSyncState
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.SteamPricePointRepository
import com.sboxmarket.repository.SteamSyncStateRepository
import com.sboxmarket.service.SteamMarketPriceService
import com.sboxmarket.service.SteamPriceRules
import spock.lang.Specification

import java.util.zip.GZIPOutputStream

/** The follower: what it asks for next, how it waits, what it stores.
 *  Steam is replaced by a queue of canned answers; no network. */
class SteamPriceFollowerSpec extends Specification {

    static final long HOUR = 3_600_000L
    static final long T0 = 1_798_000_000_000L

    ItemRepository items = Mock()
    SteamPricePointRepository points = Mock()
    SteamSyncStateRepository states = Mock()

    /** The follower with a hand-moved clock and scripted answers. */
    static class Follower extends SteamMarketPriceService {
        long clock = T0
        List<Map> answers = []
        List<String> asked = []
        protected long now() { clock }
        Map fetchSteamPrice(String name) {
            asked << name
            def a = answers ? answers.remove(0) : [lowest: 1.00G, median: 1.00G, volume: 10]
            if (a.boom) throw new IOException('down')
            a
        }
    }

    Follower follower(List<Item> catalogue = []) {
        items.findAll() >> catalogue
        items.findById(_) >> { Long id -> Optional.ofNullable(catalogue.find { it.id == id }) }
        new Follower(itemRepository: items, pointRepository: points, stateRepository: states, steamSyncEnabled: true)
    }

    static Item item(Map m) {
        new Item([category: 'Hats', rarity: 'Standard', lowestPrice: 1.00G, isListed: false, name: "item ${m.id}".toString()] + m)
    }

    // ── what to ask for next ─────────────────────────────────────────

    def "visible and valuable items come round more often than dead ones"() {
        expect:
        SteamMarketPriceService.refreshInterval(item(spec), watched, viewed) == hours * HOUR

        where:
        spec                                                 | watched | viewed | hours
        [id: 1, isListed: true]                              | true    | false  | 0.5
        [id: 1, isListed: true]                              | false   | true   | 0.5
        [id: 1, isListed: true, lowestPrice: 40.00G]         | false   | false  | 0.5
        [id: 1, isListed: true]                              | false   | false  | 1
        [id: 1]                                              | true    | false  | 3
        [id: 1, lowestPrice: 0.00G]                          | false   | false  | 8
        [id: 1, isListed: true, steamStatus: 'NOT_LISTED']   | true    | true   | 12
        [id: 1, steamStatus: 'NOT_LISTED']                   | false   | false  | 24
    }

    def "after a long sleep the oldest visible prices go first and dead items last"() {
        given:
        def cat = [
            item(id: 1, steamCheckedAt: T0 - 30 * HOUR),                  // dead
            item(id: 2, steamCheckedAt: T0 - 20 * HOUR, isListed: true),
            item(id: 3, steamCheckedAt: T0 - 26 * HOUR, isListed: true),
            item(id: 4, steamCheckedAt: T0 - (long) (0.2 * HOUR), isListed: true)  // fresh: not due
        ]

        expect:
        follower().buildPlan(cat, [] as Set, T0) == [3L, 2L, 1L]
    }

    def "never-asked items lead, listed before unlisted; a page view moves an item up"() {
        given:
        def f = follower()
        def cat = [item(id: 1), item(id: 2, isListed: true), item(id: 3, isListed: true),
                   item(id: 4, isListed: true, steamCheckedAt: T0 - 5 * HOUR)]
        f.noteViewed(3L)

        expect:
        f.buildPlan(cat, [] as Set, T0) == [3L, 2L, 1L, 4L]
    }

    def "a restart carries on where it stopped instead of starting from the top"() {
        given: "items 1 and 2 were answered minutes before the restart"
        def f = follower([
            item(id: 1, isListed: true, steamCheckedAt: T0 - 60_000),
            item(id: 2, isListed: true, steamCheckedAt: T0 - 50_000),
            item(id: 3, isListed: true, steamCheckedAt: T0 - 2 * HOUR)])

        expect:
        f.syncNextItem() == 3L
        f.asked == ['item 3']
    }

    def "an admin refresh makes listed items due again, at the normal pace"() {
        given:
        def f = follower([item(id: 1, isListed: true, steamCheckedAt: T0 - 60_000), item(id: 2, steamCheckedAt: T0 - 60_000)])

        when:
        def before = f.syncNextItem()
        f.requestRefresh()
        def after = f.syncNextItem()
        def tooSoon = f.syncNextItem()

        then:
        before == null
        after == 1L
        tooSoon == null
        f.asked == ['item 1']
    }

    // ── pace and rate limit ──────────────────────────────────────────

    def "one request per gap, never faster than 10 seconds"() {
        given:
        def f = follower((1L..5L).collect { item(id: it, isListed: true) })

        when: "a minute of ticks, 3 seconds apart"
        20.times { f.syncPricesFromSteam(); f.clock += 3_000 }

        then:
        f.asked.size() in 4..6
    }

    def "a 429 pauses, is remembered across a restart, and resumes at the same item"() {
        given:
        def cat = (1L..3L).collect { item(id: it, isListed: true) }
        def f = follower(cat)
        f.answers = [[rateLimited: true, retryAfterMs: 2 * HOUR]]
        SteamSyncState saved = null
        states.save(_) >> { SteamSyncState s -> saved = s; s }
        states.findById(1L) >> { Optional.ofNullable(saved) }

        when:
        f.syncNextItem()

        then: "Retry-After is honoured in full, plus jitter"
        saved.blockedUntil - T0 in (2 * HOUR)..(long) (2.5 * HOUR)
        f.lastRunSummary.aborted
        f.lastRunSummary.rateLimited == 1

        when: "the server restarts during the pause"
        def g = follower(cat)
        g.clock = saved.blockedUntil - 1
        def during = g.syncNextItem()
        g.clock = saved.blockedUntil
        def afterwards = g.syncNextItem()

        then:
        during == null
        afterwards == 1L

        and: "the good answer clears the strikes"
        saved.consecutiveBlocks == 0
    }

    def "the pause doubles with each 429 in a row and is capped"() {
        expect:
        SteamMarketPriceService.blockDuration(n, asked, 0d) == expected

        and: "jitter only ever makes it longer"
        SteamMarketPriceService.blockDuration(n, asked, 1d) == (long) (expected * 1.25d)

        where:
        n  | asked       | expected
        1  | null        | (long) (0.25 * HOUR)
        2  | null        | (long) (0.5 * HOUR)
        3  | 60_000L     | 1 * HOUR
        40 | null        | 12 * HOUR
        1  | 24 * HOUR   | 24 * HOUR
    }

    def "a name that keeps failing does not hold up the rest"() {
        given:
        def f = follower((1L..2L).collect { item(id: it, isListed: true) })
        f.answers = [[boom: true]]

        when:
        def first = f.syncNextItem()
        f.clock += 60_000
        def second = f.syncNextItem()
        f.clock += 60_000
        def third = f.syncNextItem()

        then: "1 failed, so 2 is next, and 1 waits out its own pause"
        [first, second] == [1L, 2L]
        third != 1L
        f.lastRunSummary.failed == 1
    }

    // ── what is stored ───────────────────────────────────────────────

    def "a quote stores ask, median, volume and time apart, plus one reference; the SkinBox floor is never written"() {
        given: "the real 2026-12-24 answer for Grand Ball Gown"
        def gown = item(id: 38, name: 'Grand Ball Gown', isListed: listed, lowestPrice: 230.00G)
        def f = follower([gown])
        f.answers = [[lowest: 2.87G, median: 0.80G, volume: 3]]

        when:
        f.syncNextItem()

        then:
        1 * items.updateSteamQuote(38L, 0.80G, 2.87G, 0.80G, 3, 'PRICED', 0, T0)
        1 * points.save({ SteamPricePoint p ->
            p.itemId == 38L && p.utcDay == T0.intdiv(86_400_000L) && p.reference == 0.80G &&
                p.lowest == 2.87G && p.median == 0.80G && p.volume == 3 && p.recordedAt == T0 })
        0 * items.save(_)
        0 * items.updateFloor(*_)
        0 * items.updateFloorPrice(*_)
        gown.lowestPrice == 230.00G

        where:
        listed << [true, false]
    }

    def "a second quote the same day updates that day's point and keeps its last sale"() {
        given:
        def today = new SteamPricePoint(id: 9L, itemId: 1L, utcDay: T0.intdiv(86_400_000L), reference: 0.80G, median: 0.80G, lowest: 1.00G)
        points.findSince(1L, _) >> [today]
        def f = follower([item(id: 1)])
        f.answers = [[lowest: 3.00G, median: null, volume: null]]

        when:
        f.syncNextItem()

        then:
        1 * items.updateSteamQuote(1L, 0.80G, 3.00G, null, null, 'PRICED', _, T0)
        1 * points.save({ it.is(today) && it.lowest == 3.00G && it.median == 0.80G })
    }

    def "an ask with no known sale is stored as an ask, not as a price"() {
        given:
        def f = follower([item(id: 1)])
        f.answers = [[lowest: 144.74G, median: null, volume: null]]

        when:
        f.syncNextItem()

        then:
        1 * items.updateSteamQuote(1L, null, 144.74G, null, null, 'ASK_ONLY', 0, T0)
    }

    def "an item Steam does not sell says so, but one odd miss does not wipe a known price"() {
        given:
        def f = follower([it0])
        f.answers = [[lowest: null, median: null, volume: null]]

        when:
        f.syncNextItem()

        then:
        drops * items.updateSteamQuote(1L, null, null, null, null, 'NOT_LISTED', 0, T0)
        (1 - drops) * items.updateSteamMiss(1L, _, T0)
        0 * points.save(_)

        where:
        it0                                                                       | drops
        item(id: 1)                                                               | 1
        item(id: 1, steamPrice: 2.00G, steamUpdatedAt: T0 - 9 * HOUR)             | 0
        item(id: 1, steamPrice: 2.00G, steamUpdatedAt: T0 - 9 * HOUR, steamMisses: 2) | 1
    }

    // ── reading Steam's response ─────────────────────────────────────

    def "Steam's raw answers are read correctly: #why"() {
        expect:
        SteamMarketPriceService.interpret(status, body?.getBytes('UTF-8'), null, T0) == expected

        where:
        status | body                                                                               | expected
        200    | '{"success":true,"lowest_price":"$2.87","volume":"3","median_price":"$0.80"}'     | [lowest: 2.87G, median: 0.80G, volume: 3]
        200    | '{"success":true,"lowest_price":"$1,234.50","volume":"93,036"}'                    | [lowest: 1234.50G, median: null, volume: 93036]
        200    | '{"success":true}'                                                                 | [lowest: null, median: null, volume: null]
        500    | '{"success":false}'                                                                | [lowest: null, median: null, volume: null]
        200    | 'null'                                                                             | [error: true]
        200    | '<html>busy</html>'                                                                | [error: true]
        502    | null                                                                               | [error: true]
        503    | '{"success":false}'                                                                | [error: true]
        429    | 'null'                                                                             | [rateLimited: true, retryAfterMs: null]
        403    | null                                                                               | [rateLimited: true, retryAfterMs: null]
        why = "$status $body"
    }

    def "a gzip body is unpacked, which Steam sends without being asked"() {
        given:
        def out = new ByteArrayOutputStream()
        new GZIPOutputStream(out).withStream { it.write('{"success":true,"lowest_price":"$2.87"}'.getBytes('UTF-8')) }

        expect:
        SteamMarketPriceService.interpret(200, out.toByteArray(), null, T0).lowest == 2.87G
    }

    def "Retry-After is read as seconds or as a date"() {
        expect:
        SteamMarketPriceService.parseRetryAfter('120', T0) == 120_000L
        SteamMarketPriceService.parseRetryAfter('Thu, 01 Jan 2026 00:10:00 GMT', 1_767_225_600_000L) == 600_000L
        SteamMarketPriceService.parseRetryAfter('Thu, 01 Jan 1970 00:00:00 GMT', T0) == 0L
        SteamMarketPriceService.parseRetryAfter(null, T0) == null
        SteamMarketPriceService.parseRetryAfter('soon', T0) == null
    }
}

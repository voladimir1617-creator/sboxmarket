package com.sboxmarket

import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.OfferRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.OfferService
import com.sboxmarket.service.SellerTrustService
import com.sboxmarket.service.TradeService
import com.sboxmarket.util.SellerFigureCache
import spock.lang.Specification

/** Public figures of a seller with very many rows are remembered for some
 *  seconds; everybody else's are worked out on every read. */
class SellerFigureCacheSpec extends Specification {

    def "remembers a big seller for 30 seconds at most and a small one never"() {
        given:
        def cache = new SellerFigureCache<String>()

        when:
        cache.put(1L, 'small', 999L, 0L)
        cache.put(2L, 'big', 1_000L, 0L)

        then:
        cache.get(1L, 1L) == null
        cache.get(2L, 14_999L) == 'big'
        cache.get(2L, 15_000L) == null     // one reader works it out again
        cache.get(2L, 29_999L) == 'big'    // the others don't wait for it
        cache.get(2L, 30_000L) == null
    }

    def "never holds more than its limit of sellers"() {
        given:
        def cache = new SellerFigureCache<Integer>()

        when:
        (1..SellerFigureCache.MAX_KEYS + 1).each { cache.put(it, it, 5_000L, 0L) }

        then:
        (1..SellerFigureCache.MAX_KEYS + 1).count { cache.get(it, 1L) != null } == 1
    }

    def "the sold figures of a #sold-sale seller are read #reads time(s) for two views"() {
        given:
        ListingRepository repo = Mock()
        def service = new ListingService(listingRepository: repo)

        when:
        def views = [service.finishedSalesOf(7L), service.finishedSalesOf(7L)]

        then:
        reads * repo.finishedSalesSummary(7L, _, _, _) >> [[sold, 3L, 2L, 5L, 99L] as Object[]]
        views.every { it == [total: sold, last24h: 3L, last7d: 2L, last30d: 5L, lastSoldAt: 99L] }

        where:
        sold   || reads
        999L   || 2
        1_000L || 1
    }

    def "the response figures of a seller with #each offers per buyer are read #reads time(s) for two views"() {
        given:
        OfferRepository repo = Mock()
        def service = new OfferService(offerRepository: repo)

        when:
        def views = [service.responseFiguresOf(7L), service.responseFiguresOf(7L)]

        then:
        reads * repo.sellerResponsesByBuyer(7L) >> (1L..4L).collect { [it, each, each / 2] as Object[] }
        views.every { it == [ratePct: 50.0d, typicalMs: null] }

        where:
        each || reads
        2L   || 2
        250L || 1
    }

    def "ship time, sample count and trade record share one read for a big seller"() {
        given:
        TradeRepository repo = Mock()
        SteamUserRepository users = Mock()
        def trades = new TradeService(tradeRepository: repo)
        def trust = new SellerTrustService(tradeRepository: repo, steamUserRepository: users, tradeService: trades)
        users.findAllById(_) >> [new SteamUser(id: 7L)]
        def rows = (1..1_200).collect { [7L, 60_000L, it % 40] as Object[] }

        when:
        def first = trust.recordFor([7L])[7L]
        def again = trust.recordFor([7L])[7L]

        then:
        1 * repo.findRecentShipMsForSellers(_, _) >> rows
        1 * repo.findRecentDeliveryMsForSellers(_, _) >> rows
        1 * repo.tradeRecordForSellers([7L]) >> [[7L, 1_190L, 10L] as Object[]]
        first == again
        first.medianShipMs == 60_000L
        first.completionRate == 99
        trades.typicalShipMs(7L) == 60_000L
        trades.typicalShipSampleCount(7L) == 1_200
    }
}

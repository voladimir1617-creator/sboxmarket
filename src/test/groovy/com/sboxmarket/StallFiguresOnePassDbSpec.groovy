package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Trade
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.ListingService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/** The stall and My Stall read all their sold figures at once. They must be
 *  the ones the single queries give, whatever state the sales are in. */
@SpringBootTest
@ActiveProfiles("test")
class StallFiguresOnePassDbSpec extends Specification {

    private static final long DAY = 86_400_000L

    @Autowired ItemRepository items
    @Autowired ListingRepository listings
    @Autowired TradeRepository trades
    @Autowired ListingService service

    def "one pass gives what the single queries give"() {
        given:
        long seller = 880_000_000L + System.nanoTime() % 1_000_000L
        long now = System.currentTimeMillis()
        def rnd = new Random(7)
        def item = items.save(new Item(name: "Pass $seller", category: 'Hats', rarity: 'Standard', lowestPrice: 0G))
        150.times { n ->
            boolean auction = rnd.nextInt(4) == 0
            def l = listings.save(new Listing(item: item, sellerUserId: seller, sellerName: 's', condition: '',
                price: (1 + rnd.nextInt(900)) / 100G, currentBid: auction && rnd.nextBoolean() ? 12.34G : null,
                listingType: auction ? 'AUCTION' : 'BUY_NOW',
                status: ['SOLD', 'SOLD', 'RELISTED', 'CANCELLED'][rnd.nextInt(4)],
                buyerUserId: [null, seller, 5L, 6L, 7L][rnd.nextInt(5)],
                soldAt: rnd.nextInt(8) == 0 ? null : now - (long) (rnd.nextDouble() * 45 * DAY)))
            if (rnd.nextInt(3) > 0) {
                trades.save(new Trade(listingId: l.id, itemId: item.id, itemName: 'x', buyerUserId: 5L, sellerUserId: seller,
                    price: l.price, state: ['VERIFIED', 'CANCELLED', 'DISPUTED', 'PENDING_SELLER_SEND'][rnd.nextInt(4)]))
            }
        }
        long d = now - DAY, w = now - 7 * DAY, m = now - 30 * DAY

        when:
        def pub = listings.finishedSalesSummary(seller, d, w, m)[0]
        def own = listings.earningsSummary(seller, d, w, m)[0]

        then:
        pub[0..3] == [null, d, w, m].collect { listings.countFinishedSalesSince(seller, it) }
        pub[4] == service.findFinishedSalesBySeller(seller, org.springframework.data.domain.PageRequest.of(0, 1))[0].soldAt
        own[0..3] == [listings.countSoldBySeller(seller)] + [d, w, m].collect { listings.countSoldBySellerSince(seller, it) }
        (own[4] as BigDecimal) == listings.sumRevenueBySeller(seller)
        own[5..7].collect { (it ?: 0G) as BigDecimal } == [d, w, m].collect { listings.sumRevenueBySellerSince(seller, it) }

        and: 'an open trade and every window make a difference here'
        pub[0] < own[0]
        [0, 1, 2].every { own[[1, 2, 3][it]] < own[[2, 3, 0][it]] }
    }

    def "a seller without sales has zeros, and a first sale shows on the next read"() {
        given:
        long seller = 890_000_000L + System.nanoTime() % 1_000_000L

        expect:
        service.finishedSalesOf(seller) == [total: 0L, last24h: 0L, last7d: 0L, last30d: 0L, lastSoldAt: null]
        listings.earningsSummary(seller, 1L, 1L, 1L)[0].toList() == [0L, 0L, 0L, 0L, null, null, null, null]

        when:
        def item = items.save(new Item(name: "First $seller", category: 'Hats', rarity: 'Standard', lowestPrice: 0G))
        long at = System.currentTimeMillis()
        listings.save(new Listing(item: item, sellerUserId: seller, sellerName: 's', condition: '', price: 1G,
            status: 'SOLD', listingType: 'BUY_NOW', buyerUserId: 5L, soldAt: at))

        then:
        service.finishedSalesOf(seller) == [total: 1L, last24h: 1L, last7d: 1L, last30d: 1L, lastSoldAt: at]
    }
}

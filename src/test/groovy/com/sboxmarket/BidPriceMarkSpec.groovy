package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.service.BidPrices
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.ApplicationContext
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * An item for sale only by auction carries its lowest bid as `lowestPrice`.
 * The Database, search and Recently viewed printed it like a price anyone
 * could pay, while the Market showed another copy's bid for the same item.
 */
@SpringBootTest
@ActiveProfiles("test")
class BidPriceMarkSpec extends Specification {

    @Autowired ApplicationContext ctx

    private Item item(String price, boolean listed = true) {
        ctx.getBean(ItemRepository).save(new Item(name: "BidMark-" + System.nanoTime(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: new BigDecimal(price), isListed: listed, iconEmoji: 'H'))
    }

    private void listing(Item i, String type, String price, Map more = [:]) {
        ctx.getBean(ListingRepository).save(new Listing([item: i, price: new BigDecimal(price), listingType: type, status: 'ACTIVE',
            sellerName: 'BidMark', rarityScore: BigDecimal.ZERO] + more))
    }

    def "only an item with nothing but auctions has its price marked as a bid"() {
        given:
        def auctionOnly = item('0.75')
        listing(auctionOnly, 'AUCTION', '0.50', [currentBid: 0.75G, expiresAt: System.currentTimeMillis() + 86_400_000L])
        def both = item('4.13')
        listing(both, 'AUCTION', '3.26', [expiresAt: System.currentTimeMillis() + 86_400_000L])
        listing(both, 'BUY_NOW', '4.13')
        def hiddenBuyNow = item('2.00')
        listing(hiddenBuyNow, 'AUCTION', '2.00', [expiresAt: System.currentTimeMillis() + 86_400_000L])
        listing(hiddenBuyNow, 'BUY_NOW', '3.00', [hidden: true])
        def unlisted = item('9.00', false)

        when:
        def rows = BidPrices.mark(ctx.getBean(ListingRepository), [auctionOnly, both, hiddenBuyNow, unlisted])

        then:
        rows*.priceIsBid == [true, null, true, null]

        and: 'the answer names it only when it is a bid'
        def json = new com.fasterxml.jackson.databind.ObjectMapper()
        json.writeValueAsString(rows[0]).contains('"priceIsBid":true')
        !json.writeValueAsString(rows[1]).contains('priceIsBid')
    }

    def "nothing to mark asks the database nothing"() {
        given:
        def repo = Mock(ListingRepository)

        when:
        def rows = BidPrices.mark(repo, [])

        then:
        rows == []
        0 * repo._
    }
}

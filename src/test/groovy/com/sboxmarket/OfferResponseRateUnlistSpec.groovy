package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Offer
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.OfferRepository
import com.sboxmarket.service.SellService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * Unlisting an item and listing it again used to turn every ignored offer
 * into CANCELLED, which the public response rate leaves out: a seller who
 * never answered anyone could keep a clean figure. An offer that waited a full
 * day before the seller unlisted counts as unanswered; a younger one does not,
 * and neither does one closed because the item sold.
 */
@SpringBootTest
@ActiveProfiles("test")
class OfferResponseRateUnlistSpec extends Specification {

    private static final long HOUR = 3_600_000L

    @Autowired OfferRepository offers
    @Autowired ListingRepository listings
    @Autowired ItemRepository items
    @Autowired SellService sellService

    long seller = 9_000_000_000L + (System.nanoTime() % 1_000_000_000L)

    private Listing listing() {
        def item = items.save(new Item(name: "Unlist Hat ${System.nanoTime()}", category: 'Hats', rarity: 'Limited',
            iconEmoji: 'H', accentColor: '#1a0a3a', supply: 10, totalSold: 0, lowestPrice: 6.00G))
        listings.save(new Listing(item: item, price: 6.00G, status: 'ACTIVE', listingType: 'BUY_NOW',
            rarityScore: 0.50G,
            sellerUserId: seller, sellerName: 'Bob', sellerAvatar: 'B', listedAt: System.currentTimeMillis() - 300 * HOUR))
    }

    private Offer offer(Listing l, long buyer, long hours, String status = 'PENDING') {
        long at = System.currentTimeMillis() - hours * HOUR
        offers.save(new Offer(listingId: l.id, buyerUserId: buyer, sellerUserId: seller, amount: 5.00G,
            askingPrice: 6.00G, status: status, author: 'USER', createdAt: at, updatedAt: at))
    }

    private Map<Long, List> counts() {
        offers.sellerResponsesByBuyer(seller).collectEntries { [(it[0]): [it[1], it[2]]] }
    }

    def "unlisting hides neither ignored offers nor answered ones, and forgives new ones"() {
        given:
        def l = listing()
        offer(l, 41L, 48)
        offer(l, 42L, 2)
        offer(l, 43L, 48, 'COUNTERED')

        when:
        sellService.cancelListing(seller, l.id)

        then: 'ignored for two days counts, two hours does not, a countered one was answered'
        counts() == [(41L): [1L, 0L], (43L): [1L, 1L]]
    }

    def "an offer closed because the item sold is still left out"() {
        given:
        def l = listing()
        def o = offer(l, 41L, 48)
        long now = System.currentTimeMillis()
        l.status = 'SOLD'; l.buyerUserId = 77L; l.soldAt = now - 1000
        listings.save(l)
        o.status = 'EXPIRED'; o.updatedAt = now
        offers.save(o)

        expect:
        counts() == [:]
    }

    def "an offer made in the same moment the seller unlisted is left out"() {
        given: 'the sweep closes it after the listing has already gone'
        def l = listing()
        long now = System.currentTimeMillis()
        l.status = 'SOLD'; l.buyerUserId = seller; l.soldAt = now - 1000
        listings.save(l)
        def o = offer(l, 41L, 0)
        o.status = 'EXPIRED'; o.updatedAt = now + 1
        offers.save(o)

        expect:
        counts() == [:]
    }
}

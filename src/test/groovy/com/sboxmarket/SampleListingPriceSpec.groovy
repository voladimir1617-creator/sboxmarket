package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Offer
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.OfferRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.SampleListingPriceService
import com.sboxmarket.service.SteamMarketPriceService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.core.env.Environment
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/** Sample listings follow Steam; a person's listing never moves. Real schema. */
@SpringBootTest
@ActiveProfiles("test")
class SampleListingPriceSpec extends Specification {

    @Autowired SampleListingPriceService service
    @Autowired SteamMarketPriceService follower
    @Autowired ItemRepository items
    @Autowired ListingRepository listings
    @Autowired OfferRepository offers
    @Autowired SteamUserRepository users

    private Item hoodie() {
        items.save(new Item(name: "sample-${System.nanoTime()}".toString(), category: 'Jackets', rarity: 'Limited',
            lowestPrice: 6.18G, isListed: true))
    }

    private Listing sample(Item i, Map m = [:]) {
        listings.save(new Listing([item: i, price: 6.18G, status: 'ACTIVE', sellerName: 'BoneTender', sellerAvatar: 'BT'] + m))
    }

    private BigDecimal priceOf(Listing l) { listings.findById(l.id).get().price }

    def "a real Steam price moves far-off samples near it, and the floor with them"() {
        given: "the live demo: hoodies at 6.18 beside a Steam price of 16.67"
        def i = hoodie()
        def demoSeller = users.findBySteamId64('76561202255232729') ?:
            users.save(new SteamUser(steamId64: '76561202255232729', displayName: 'BoneTender'))
        def cheap = sample(i)
        def dear  = sample(i, [price: 40.00G, sellerUserId: demoSeller.id])
        def close = sample(i, [price: 15.00G])

        when: "through the follower, as in production"
        follower.applyQuote(items.findById(i.id).get(), [lowest: 16.67G, median: 16.69G, volume: 3], System.currentTimeMillis())

        then:
        [cheap, dear].every { priceOf(it) >= 16.67G * 0.83G && priceOf(it) <= 16.67G * 1.03G }
        priceOf(close) == 15.00G

        and:
        def after = items.findById(i.id).get()
        after.lowestPrice == [cheap, dear, close].collect { priceOf(it) }.min()
        after.steamPrice == 16.67G

        and: "the same quote again moves nothing"
        service.followSteam(i.id, 16.67G) == 0
    }

    def "a listing that is not an untouched sample never moves: #why"() {
        given:
        def i = hoodie()
        def person = users.save(new SteamUser(steamId64: "7656119${System.nanoTime() % 10_000_000_000L}".toString(), displayName: 'BoneTender'))
        def l = sample(i, m + (owned ? [sellerUserId: person.id] : [:]))
        if (offer) offers.save(new Offer(listingId: l.id, itemId: i.id, itemName: i.name, buyerUserId: person.id, buyerName: 'x',
            amount: 5.00G, askingPrice: 6.18G, status: 'PENDING'))

        expect:
        service.followSteam(i.id, 16.67G) == 0
        priceOf(l) == 6.18G

        where:
        why                               | owned | offer | m
        'a person named like a demo seller' | true  | false | [:]
        'backed by a Steam asset'         | false | false | [assetId: '123456']
        'a house listing'                 | false | false | [sellerName: 'SkinBox', sellerAvatar: 'SB']
        'an auction with a bid'           | false | false | [listingType: 'AUCTION', bidCount: 1, currentBid: 7.00G]
        'an open offer'                   | false | true  | [:]
        'already sold'                    | false | false | [status: 'SOLD']
    }

    def "an ask without a sale is not a real price and moves nothing"() {
        given:
        def i = hoodie()
        def l = sample(i)

        when:
        follower.applyQuote(items.findById(i.id).get(), [lowest: 79.99G, median: null, volume: null], System.currentTimeMillis())

        then:
        priceOf(l) == 6.18G
    }

    def "without the demo-data switch nothing is touched"() {
        given:
        def repo = Mock(ListingRepository)
        def off = new SampleListingPriceService(listingRepository: repo, environment: Stub(Environment) {
            getProperty('sbox.seed.demo-data') >> null
            getActiveProfiles() >> (['prod'] as String[])
        })

        when:
        off.followSteam(1L, 16.67G)

        then:
        0 * repo._
    }
}

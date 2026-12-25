package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.PriceHistory
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.PriceHistoryRepository
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.MarketListingPager.QuickFilters
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * The front page shows the market's dearest listings, so a $0.76 skin asked at
 * $76 used to become its big picture. With `showcase` a listing out of line
 * with its item comes after the rest, and is still there.
 */
@SpringBootTest
@ActiveProfiles("test")
class ShowcasePicksDbSpec extends Specification {

    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired PriceHistoryRepository historyRepo
    @Autowired ListingService listingService

    String tag = "Sc${System.nanoTime()}"
    List<Listing> listed = []
    List<PriceHistory> sales = []

    def cleanup() {
        listingRepo.deleteAll(listed)
        historyRepo.deleteAll(sales)
        itemRepo.deleteAll(listed*.item.unique { it.id })
    }

    private Item item(String name, BigDecimal steam = null) {
        itemRepo.save(new Item(name: "$tag $name", category: 'Hats', rarity: 'Standard', supply: 3, totalSold: 0,
            lowestPrice: 1G, isListed: true, iconEmoji: 'x', steamPrice: steam))
    }

    private Listing list(Item i, BigDecimal price, long seller, String type = 'BUY_NOW') {
        def l = listingRepo.save(new Listing(item: i, price: price, sellerUserId: seller, sellerName: 's',
            status: 'ACTIVE', listingType: type, listedAt: 1_700_000_000_000L))
        listed << l
        l
    }

    private List<Long> picks(boolean showcase, int limit = 50) {
        listingService.getActiveListingsPage('price_desc', 'All', 'All', null, null, tag, null, [], 0, limit,
            new QuickFilters(showcase: showcase)).items*.id
    }

    def "the front page picks each item's cheapest copy, absurd asks last"() {
        given:
        def steamWild = list(item('steam wild', 0.80G), 76G, 1)
        def steamOk   = list(item('steam ok', 9G), 10G, 1)
        def glasses   = item('glasses')
        def floorWild = list(glasses, 70G, 1)
        def floorOk   = list(glasses, 0.76G, 2)
        def soldItem  = item('sold')
        def soldWild  = list(soldItem, 60G, 1)
        long now = System.currentTimeMillis()
        sales << historyRepo.save(new PriceHistory(item: soldItem, price: 2G, volume: 1, dayLabel: 'x', recordedAt: now))
        // An old Steam price written into the history is not a sale, nor is a year-old one news.
        def alone     = item('alone')
        def alone1    = list(alone, 50G, 1)
        def aloneBid  = list(alone, 0.01G, 2, 'AUCTION')
        sales << historyRepo.save(new PriceHistory(item: alone, price: 1G, volume: 0, dayLabel: 'x', recordedAt: now))
        sales << historyRepo.save(new PriceHistory(item: alone, price: 1G, volume: 1, dayLabel: 'x', recordedAt: now - 365L * 86_400_000L))
        def bidOnly   = list(item('bid only'), 3G, 2, 'AUCTION')

        expect: "the market itself still lists all of them, dearest first"
        picks(false) == [steamWild, floorWild, soldWild, alone1, steamOk, bidOnly, floorOk, aloneBid]*.id

        and: "sensible first, then what nothing is known about, then the absurd; each by price"
        picks(true) == [steamOk, alone1, bidOnly, floorOk, steamWild, soldWild]*.id
        picks(true, 2) == [steamOk, alone1]*.id
        listingService.getActiveListingsPage('price_desc', 'All', 'All', null, null, tag, null, [], 0, 2,
            new QuickFilters(showcase: true)).total == 8
    }

    def "a blocked seller's copy is not picked"() {
        given:
        def i = item('hat', 9G)
        def cheap = list(i, 5G, 1)
        def other = list(i, 8G, 2)

        expect:
        listingService.getActiveListingsPage('price_desc', 'All', 'All', null, null, tag, null, blocked, 0, 8,
            new QuickFilters(showcase: true)).items*.price*.toString() == want

        where:
        blocked | want
        []      | ['5.00']
        [1L]    | ['8.00']
    }
}

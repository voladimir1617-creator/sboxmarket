package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.MarketListingPager.QuickFilters
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification
import spock.lang.Unroll

/**
 * The market's default page held the 100 dearest listings but shows one card
 * per item: an item asked at $50 and $5 stood there at $50, with Add to cart
 * for that copy, until Load more brought the $5 one.
 */
@SpringBootTest
@ActiveProfiles("test")
class MarketByItemDbSpec extends Specification {

    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired ListingService listingService

    String tag = "Bi${System.nanoTime()}"
    List<Listing> listed = []

    def cleanup() {
        listingRepo.deleteAll(listed)
        itemRepo.deleteAll(listed*.item.unique { it.id })
    }

    private void stock() {
        def items = (0..5).collect {
            itemRepo.save(new Item(name: "$tag $it", category: 'Hats', rarity: 'Standard', supply: 3, totalSold: 0,
                lowestPrice: 1G, isListed: true, iconEmoji: 'x'))
        }
        def prices = ['50', '5', '12.50', '5', '80', '3', '9', '20']*.toBigDecimal()
        (0..<40).each { i ->
            boolean auction = i % 7 == 0
            listed << listingRepo.save(new Listing(item: items[(i * i) % 6], price: prices[(i * 3) % 8], sellerName: 's',
                sellerUserId: 1 + i % 4, status: i % 11 == 10 ? 'SOLD' : 'ACTIVE', hidden: i % 13 == 12,
                listingType: auction ? 'AUCTION' : 'BUY_NOW', currentBid: i % 14 == 0 ? 33G : null,
                listedAt: 1_700_000_000_000L))
        }
    }

    @Unroll
    def "one row per item, its cheapest copy, dearest first, on pages of #limit (#label)"() {
        given:
        stock()
        def quick = new QuickFilters(byItem: true, hideSellerId: hide)
        def shown = { Listing l -> l.listingType == 'AUCTION' && l.currentBid != null ? l.currentBid : l.price }
        def open = listed.findAll {
            it.status == 'ACTIVE' && !it.hidden && it.sellerUserId != hide && (min == null || shown(it) >= min)
        }
        def want = open.groupBy { it.item.id }.values()
            .sort { a, b -> b.collect(shown).min() <=> a.collect(shown).min() ?: a[0].item.id <=> b[0].item.id }
            .collect { g -> [g.sort { a, b -> shown(a) <=> shown(b) ?: a.id <=> b.id }[0].id, g.size()] }

        when:
        def got = []
        def totals = [] as Set
        for (int at = 0; at <= want.size(); at += limit) {
            def page = listingService.getActiveListingsPage('price_desc', 'All', 'All', min, null, tag, null, [], at, limit, quick)
            got.addAll(page.items.collect { [it.id, it.copies] })
            totals << page.total
        }

        then:
        !want.empty
        got == want
        totals == [want.size() as long] as Set

        where:
        label         | limit | min  | hide
        'all'         | 100   | null | null
        'all'         | 4     | null | null
        'all'         | 1     | null | null
        'from $6'     | 2     | 6G   | null
        'hide mine'   | 5     | null | 2L
    }

    def "nothing matching is an empty page"() {
        expect:
        def page = listingService.getActiveListingsPage('price_desc', 'All', 'All', null, null, tag, null, [], 0, 10,
            new QuickFilters(byItem: true))
        page.items == []
        page.total == 0
    }
}

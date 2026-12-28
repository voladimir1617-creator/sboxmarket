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
 * for that copy, until Load more brought the $5 one. In the other orders 100
 * copies of the most traded skin were a whole page of one card.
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

    private Item item(String name, int sold, long views, BigDecimal steam = null) {
        def it = new Item(name: "$tag $name", category: 'Hats', rarity: 'Standard', supply: 1, totalSold: sold,
            viewCount: views, lowestPrice: 1G, isListed: true, iconEmoji: 'x')
        if (steam != null) it.steamPrice = steam
        itemRepo.save(it)
    }

    private Listing copy(Item item, BigDecimal price, long listedAt, Map more = [:]) {
        def row = listingRepo.save(new Listing([item: item, price: price, sellerName: 's', sellerUserId: 1L,
            status: 'ACTIVE', listedAt: listedAt] + more))
        listed << row
        row
    }

    @Unroll
    def "#sort places each item once, by the copy its card shows"() {
        given: 'a is much traded, b has the deal and the first auction to end, c is the newest and the rarest (supply is what is listed)'
        long now = System.currentTimeMillis()
        def a = item('a', 50, 10, 10G)
        def b = item('b', 5, 90, 10G)
        def c = item('c', 20, 40)
        def rows = [
            a1: copy(a, 9G, now - 9_000), a2: copy(a, 3G, now - 8_000), a3: copy(a, 9G, now - 7_000),
            aBid: copy(a, 1G, now - 6_000, [listingType: 'AUCTION', currentBid: 2G, bidCount: 1, expiresAt: now + 900_000]),
            b1: copy(b, 8G, now - 5_000), b2: copy(b, 1G, now - 9_500),
            bLate: copy(b, 7G, now - 9_600, [listingType: 'AUCTION', expiresAt: now + 800_000]),
            bSoon: copy(b, 7G, now - 9_700, [listingType: 'AUCTION', expiresAt: now + 100_000]),
            c1: copy(c, 6G, now - 1_000), c2: copy(c, 5G, now - 9_900)]

        when: 'read two to a page'
        def pages = [0, 2].collect {
            listingService.getActiveListingsPage(sort, 'All', 'All', null, null, tag, null, [], it, 2, new QuickFilters(byItem: true))
        }

        then:
        pages.collectMany { it.items*.id } == want.collect { rows[it].id }
        pages.collectMany { it.items*.copies } == want.collect { [a: 4, b: 4, c: 2][it[0]] }
        pages*.total == [3L, 3L]

        where:
        sort          | want
        'price_asc'   | ['b2', 'aBid', 'c2']
        'price_desc'  | ['c2', 'aBid', 'b2']
        'newest'      | ['c1', 'b1', 'aBid']
        'ending_soon' | ['bSoon', 'aBid', 'c2']
        'discount'    | ['b2', 'a2', 'c2']
        'popularity'  | ['aBid', 'c2', 'b2']
        'views'       | ['b2', 'c2', 'aBid']
        'rarity'      | ['c2', 'b2', 'aBid']
    }

    def "a kind under a price counts only the copies under it"() {
        given:
        def a = item('a', 1, 1)
        def b = item('b', 9, 1)
        def cheap = copy(a, 4G, 1L)
        copy(a, 5G, 2L)
        copy(a, 6G, 3L)
        copy(b, 7G, 4L)

        expect:
        def page = listingService.getActiveListingsPage('popularity', 'Hats', 'All', null, 5G, tag, 'BUY_NOW', [], 0, 100,
            new QuickFilters(byItem: true))
        page.items*.id == [cheap.id]
        page.items*.copies == [2]
        page.total == 1
    }

    private Item kind(String name, String category, String rarity) {
        itemRepo.save(new Item(name: "$tag $name", category: category, rarity: rarity, supply: 1, totalSold: 0,
            lowestPrice: 1G, isListed: true, iconEmoji: 'x'))
    }

    @Unroll
    def "the first page counts every matching listing by category and rarity, the same in every order (#label)"() {
        given: 'three pages of one item each'
        def hat = kind('hat', 'Hats', 'Standard')
        def limited = kind('limited hat', 'Hats', 'Limited')
        def coat = kind('coat', 'Jackets', 'Limited')
        5.times { copy(hat, 2G + it, 1L + it) }
        2.times { copy(limited, 20G + it, 1L + it, [sellerUserId: 9L]) }
        3.times { copy(coat, 50G, 1L + it) }
        copy(coat, 1G, 1L, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 900_000])
        copy(coat, 1G, 1L, [status: 'SOLD'])
        copy(hat, 1G, 1L, [hidden: true])

        expect:
        ['price_desc', 'price_asc', 'newest', 'rarity', 'discount', 'ending_soon', 'popularity', 'views'].each { sort ->
            [0, 1].each { at ->
                def page = listingService.getActiveListingsPage(sort, category, 'All', null, max, tag, type, blocked, at, 1,
                    new QuickFilters(byItem: true))
                assert page.counts.categories == categories
                assert page.counts.rarities == rarities
                assert page.counts.listings == categories.values().sum()
            }
        }

        where:
        label           | category | max  | type      | blocked || categories              | rarities
        'all'           | 'All'    | null | null      | []      || [Hats: 7L, Jackets: 4L] | [Standard: 5L, Limited: 6L]
        'hats'          | 'Hats'   | null | null      | []      || [Hats: 7L]              | [Standard: 5L, Limited: 2L]
        'up to $5'      | 'All'    | 5G   | null      | []      || [Hats: 4L, Jackets: 1L] | [Standard: 4L, Limited: 1L]
        'auctions'      | 'All'    | null | 'AUCTION' | []      || [Jackets: 1L]           | [Limited: 1L]
        'a shop hidden' | 'All'    | null | null      | [9L]    || [Hats: 5L, Jackets: 4L] | [Standard: 5L, Limited: 4L]
    }

    def "only a page that asks for the counts gets them; the rest keep their shape"() {
        given:
        copy(kind('hat', 'Hats', 'Standard'), 2G, 1L)
        def mvc = org.springframework.test.web.servlet.setup.MockMvcBuilders.standaloneSetup(
            new com.sboxmarket.controller.ListingController(listingService: listingService)).build()
        def read = { Map params ->
            def get = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get('/api/listings').param('search', tag)
            params.each { k, v -> get.param(k, v) }
            new groovy.json.JsonSlurper().parseText(mvc.perform(get).andReturn().response.contentAsString)
        }

        when:
        def counted = read(group: 'item', counts: '1')

        then:
        counted.items.size() == 1
        counted.subMap('total', 'listings', 'categories', 'rarities') ==
            [total: 1, listings: 1, categories: [Hats: 1], rarities: [Standard: 1]]
        read(group: 'item') instanceof List
        read(counts: '1') instanceof List
    }
}

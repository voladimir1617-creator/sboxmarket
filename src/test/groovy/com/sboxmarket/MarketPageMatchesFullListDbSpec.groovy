package com.sboxmarket

import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.SteamPriceRules
import com.sboxmarket.service.UserBlockService
import com.sboxmarket.service.ZeroResultSearchTracker
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification
import spock.lang.Unroll

/**
 * The market grid is filtered, sorted and cut by the database. It must show
 * the same listings in the same order, with the same total, as reading every
 * active listing and sorting it in memory (ListingService.getActiveListings).
 * The rows below are mostly ties, so a missing tie-break shows.
 */
@SpringBootTest
@ActiveProfiles("test")
class MarketPageMatchesFullListDbSpec extends Specification {

    static final List<String> SORTS = ['price_asc', 'price_desc', 'newest', 'rarity', 'discount',
                                       'ending_soon', 'popularity', 'views', null, 'nonsense']
    static final int ROWS = 180

    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired ListingService listingService
    @Autowired ListingController listingController
    @Autowired SteamUserRepository userRepo
    @Autowired UserBlockService userBlockService
    @Autowired ZeroResultSearchTracker tracker

    String tag = "Pg${System.nanoTime()}"

    /** Other specs share this database and read page one of the market, so
     *  nothing listed here may stay behind. */
    def cleanup() {
        def items = itemRepo.findAll().findAll { it.name.startsWith(tag) }
        listingRepo.deleteAll(items.collectMany { i ->
            ['ACTIVE', 'SOLD'].collectMany { listingRepo.findByItemIdAndStatus(i.id, it) }
        })
        itemRepo.deleteAll(items)
    }

    private Item item(String name, Map over = [:]) {
        itemRepo.save(new Item([name: name, category: 'Hats', rarity: 'Standard', supply: 3, totalSold: 0,
                                lowestPrice: 3G, isListed: true, iconEmoji: 'x'] + over))
    }

    private SteamUser user(String name) {
        userRepo.save(new SteamUser(steamId64: "7656${System.nanoTime()}".take(17), displayName: name))
    }

    /** Few distinct values everywhere: prices, dates, supplies, sales, views, discounts. */
    private void stock() {
        long now = System.currentTimeMillis()
        def items = [
            item("$tag Alpha hat",   [steamPrice: 9G,  supply: 1, totalSold: 5, viewCount: 9L]),
            item("$tag alpha 50%_x", [steamPrice: 9G,  supply: 1, totalSold: 5, viewCount: 2L, category: 'Clothing']),
            item("$tag Beta",        [steamPrice: 6G,  supply: 7, totalSold: 0, viewCount: 9L, rarity: 'Limited']),
            item("$tag Gamma",       [supply: 7, totalSold: 2]),                 // no Steam price
            item("$tag Delta",       [steamPrice: 0G,  supply: 1, totalSold: 2]),
            item("$tag Stale",       [steamPrice: 90G, supply: 4, totalSold: 5, viewCount: 2L]),
        ]
        items[5].steamUpdatedAt = now - SteamPriceRules.STALE_AFTER_MS - 3_600_000L
        items[5] = itemRepo.save(items[5])
        def prices = ['2.00', '3.00', '3.00', '5.99', '6.00', '9.00', '12.50']*.toBigDecimal()
        def rows = (0..<ROWS).collect { int i ->
            boolean auction = i % 4 == 0
            new Listing(item: items[i % items.size()], sellerName: 's',
                sellerUserId: i % 9 == 0 ? null : (long) (900_000_001 + i % 5),
                price: prices[(i * 5 + i.intdiv(7)) % prices.size()],
                status: i % 17 == 16 ? 'SOLD' : 'ACTIVE',
                hidden: i % 19 == 18 ? true : (i % 3 == 0 ? null : false),
                listingType: auction ? 'AUCTION' : (i % 13 == 1 ? null : 'BUY_NOW'),
                currentBid: auction && i % 8 == 0 ? prices[i % prices.size()] + 1G : null,
                // Some auctions have no deadline; some fixed-price rows carry one.
                expiresAt: (auction && i % 12 != 0) || i % 10 == 1 ? now + 86_400_000L * (1 + i % 3) : null,
                listedAt: 1_700_000_000_000L + 1000L * (i % 6))
        }
        listingRepo.saveAll(rows)
    }

    @Unroll
    def "every page of every sort is the same slice of the full list: #label"() {
        given:
        stock()
        def expectations = 0

        expect:
        SORTS.each { sort ->
            def full = listingService.getActiveListings(sort, category, rarity, min, max, q?.call(tag), type)
            def shown = blocked ? full.findAll { !(it.sellerUserId in blocked) } : full
            [[0, 1], [0, 7], [5, 7], [0, 100], [75, 100], [100, 100],
             [Math.max(0, shown.size() - 1), 10], [shown.size(), 10], [shown.size() + 50, 10],
             [Math.max(0, shown.size() - 10), 10]].each { offset, limit ->
                def got = listingService.getActiveListingsPage(sort, category, rarity, min, max,
                    q?.call(tag), type, blocked, offset, limit)
                assert got.items*.id == shown.drop(offset).take(limit)*.id : "$sort offset $offset limit $limit"
                assert got.total == shown.size() : "$sort offset $offset limit $limit"
                expectations++
            }
        }
        expectations == SORTS.size() * 10

        where:
        label               | q                          | category   | rarity    | type      | min    | max    | blocked
        'no filter'         | null                       | 'All'      | 'All'     | null      | null   | null   | []
        'search'            | { it }                     | null       | null      | null      | null   | null   | []
        'words any order'   | { "hats $it".toString() }  | null       | null      | null      | null   | null   | []
        'one of a category' | { "hat $it".toString() }   | null       | null      | null      | null   | null   | []
        'a rarity word'     | { "limited $it".toString() } | null     | null      | null      | null   | null   | []
        'search any case'   | { "$it ALPHA".toString() } | 'All'      | 'All'     | null      | null   | null   | []
        'escaped wildcards' | { '50\\%\\_X' }            | 'All'      | 'All'     | null      | null   | null   | []
        'no match'          | { "$it nope".toString() }  | 'All'      | 'All'     | null      | null   | null   | []
        'category'          | { it }                     | 'Clothing' | 'All'     | null      | null   | null   | []
        'rarity'            | { it }                     | 'All'      | 'Limited' | null      | null   | null   | []
        'auctions'          | { it }                     | 'All'      | 'All'     | 'AUCTION' | null   | null   | []
        'fixed price'       | { it }                     | 'All'      | 'All'     | 'BUY_NOW' | null   | null   | []
        'junk type'         | { it }                     | 'All'      | 'All'     | 'junk'    | null   | null   | []
        'price band edges'  | { it }                     | 'All'      | 'All'     | null      | 3G     | 6G     | []
        'minimum only'      | { it }                     | 'All'      | 'All'     | null      | 6.99G  | null   | []
        'maximum only'      | { it }                     | 'All'      | 'All'     | null      | null   | 3.00G  | []
        'blocked sellers'   | { it }                     | 'All'      | 'All'     | null      | null   | null   | [900_000_001L, 900_000_003L]
        'all together'      | { it }                     | 'Hats'     | 'Limited' | 'BUY_NOW' | 2G     | 9G     | [900_000_002L]
    }

    def "discounts that differ only past the sixth decimal tie, and are then ordered by price"() {
        given: "20.00000002% off and 20% off: the same six decimals"
        def dear  = item("$tag dear",  [steamPrice: 9999999.99G])
        def cheap = item("$tag cheap", [steamPrice: 5.00G])
        def third = item("$tag third", [steamPrice: 3.00G])
        def mk = { Item it, BigDecimal p -> listingRepo.save(new Listing(item: it, sellerName: 's', price: p, status: 'ACTIVE')) }
        def a = mk(dear, 7999999.99G)
        def b = mk(cheap, 4.00G)
        def c = mk(third, 2.00G)

        when:
        def page = listingService.getActiveListingsPage('discount', null, null, null, null, tag, null, [], 0, 10)

        then:
        page.items*.id == [c.id, b.id, a.id]
        page.items*.id == listingService.getActiveListings('discount', null, null, null, null, tag, null)*.id
    }

    def "Just listed is the head of the newest-first list"() {
        given:
        stock()
        def newest = listingRepo.save(new Listing(item: item("$tag new"), sellerName: 's', price: 3G,
            status: 'ACTIVE', listedAt: 9_000_000_000_000L))

        when:
        def rows = listingService.findNewestActive(20)

        then:
        rows.size() == 20
        rows[0].id == newest.id
        rows*.listedAt == listingRepo.findActiveOrderByNewest().take(20)*.listedAt
    }

    def "the endpoint hides blocked sellers, counts without them, and does not call the item unsold"() {
        given:
        def viewer = user('viewer')
        def blockedSeller = user('blocked')
        def other = user('other')
        def shared = item("$tag shared")
        def only = item("$tag lonely")
        def mk = { Item it, SteamUser u -> listingRepo.save(new Listing(item: it, sellerUserId: u.id, sellerName: 's', price: 3G, status: 'ACTIVE')) }
        mk(shared, blockedSeller)
        def kept = mk(shared, other)
        mk(only, blockedSeller)
        userBlockService.block(viewer.id, blockedSeller.id)
        def req = new MockHttpServletRequest()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, viewer.id)
        def get = { String q, int limit, MockHttpServletRequest r ->
            listingController.getListings('price_asc', 'All', 'All', null, null, q, null, 'All', limit, 0, false, 0, false, false, false, r).body
        }

        when:
        def wrapped = get("$tag shared", 10, req)
        def lonely = get("$tag lonely", 100, req)
        def missing = get("$tag missing", 100, req)

        then:
        wrapped.items*.id == [kept.id]
        wrapped.total == 1
        lonely == []
        missing == []
        def terms = tracker.top(ZeroResultSearchTracker.MAX_TERMS)*.term*.toLowerCase()
        !terms.contains("$tag lonely".toString().toLowerCase())
        terms.contains("$tag missing".toString().toLowerCase())
    }
}

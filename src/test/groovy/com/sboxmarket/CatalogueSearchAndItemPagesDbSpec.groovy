package com.sboxmarket

import com.sboxmarket.controller.DatabaseController
import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.ItemService
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.MarketListingPager.QuickFilters
import com.sboxmarket.service.UserBlockService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * The Database page finds a skin by the same words as the market grid, and an
 * item's listings come a page at a time without losing any.
 */
@SpringBootTest
@ActiveProfiles("test")
class CatalogueSearchAndItemPagesDbSpec extends Specification {

    @Autowired DatabaseController database
    @Autowired ListingController listings
    @Autowired ListingService listingService
    @Autowired ItemService itemService
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SteamUserRepository userRepo
    @Autowired UserBlockService blocks

    String tag = "Cs${System.nanoTime()}"

    /** Other specs share this database. */
    def cleanup() {
        def items = itemRepo.findAll().findAll { it.name.contains(tag) }
        listingRepo.deleteAll(items.collectMany { listingRepo.findByItemIdAndStatus(it.id, 'ACTIVE') })
        itemRepo.deleteAll(items)
    }

    private Item item(String name, Map over = [:]) {
        itemRepo.save(new Item([name: name, category: 'Hats', rarity: 'Standard', supply: 0, totalSold: 0,
                                lowestPrice: 3G, isListed: true, iconEmoji: 'x'] + over))
    }

    private Listing listing(Item item, BigDecimal price, Long seller = null) {
        listingRepo.save(new Listing(item: item, price: price, sellerName: 'S', sellerUserId: seller, status: 'ACTIVE',
            listingType: 'BUY_NOW', condition: '', listedAt: System.currentTimeMillis(), hidden: false))
    }

    private List<String> search(Map a) {
        def body = database.list(a.q as String, null, (a.category ?: 'All') as String, (a.rarity ?: 'All') as String,
            (a.sort ?: 'newest') as String, (a.listed ?: false) as Boolean,
            a.min as BigDecimal, a.max as BigDecimal, (a.limit ?: 60) as Integer, (a.offset ?: 0) as Integer).body
        assert body.total >= body.items.size()
        body.items*.name
    }

    def "words match in any order, plurals and category names count, as on the market"() {
        given:
        def hat = item("Wizard $tag Hat")
        def boot = item("Moon $tag Walker", [category: 'Boots'])

        expect:
        search(q: "hat $tag wizard") == [hat.name]
        search(q: "wizard-hat $tag") == [hat.name]
        search(q: "$tag boots") == [boot.name]
        search(q: "${tag} wizards") == [hat.name]
        search(q: "$tag wizard boots") == []
        and: 'a typed wildcard is still a plain character'
        search(q: "$tag w%d") == []
    }

    def "market and Database keep a search in the order of the sort, suggestions put names first: #q"() {
        given: 'the name match is the cheapest'
        [["Red $tag Hat", 'Hats', 'Standard', 2G], ["Red $tag Beanie", 'Hats', 'Limited', 9G], ["Blue $tag Cap", 'Hats', 'Limited', 8G],
         ["Red $tag Shirt", 'Shirts', 'Standard', 7G], ["Black $tag Jacket", 'Jackets', 'Standard', 3G],
         ["Black $tag Coat", 'Jackets', 'Off-Market', 6G]].each { name, category, rarity, price ->
            listing(item(name as String, [category: category, rarity: rarity, lowestPrice: price]), price as BigDecimal)
        }
        def text = "$q $tag".toString()
        def full = { List names -> names.collect { (it as String).replace('_', " $tag ").toString() } }
        def want = full(dearestFirst)
        def market = { String sort, QuickFilters quick -> listingService.getActiveListingsPage(sort, 'All', 'All', null, null, text, null, [], 0, 50, quick).items*.item*.name }

        expect:
        market('price_desc', null) == want
        market('price_desc', new QuickFilters(byItem: true)) == want
        market('price_asc', null) == want.reverse()
        listingService.getActiveListings('price_desc', 'All', 'All', null, null, text, null)*.item*.name == want
        itemService.search(text, 'All', 'All', 'price_desc', null, null)*.name == full(suggested)

        and:
        search(q: text, sort: 'price_desc') == want
        search(q: text, sort: 'price_asc') == want.reverse()
        search(q: text, sort: 'price_desc', listed: true) == want
        search(q: text, sort: 'price_asc', listed: true) == want.reverse()

        where:
        q              | dearestFirst                   | suggested
        'red hat'      | ['Red_Beanie', 'Red_Hat']      | ['Red_Hat', 'Red_Beanie']
        'hats red'     | ['Red_Beanie', 'Red_Hat']      | ['Red_Hat', 'Red_Beanie']
        'black jacket' | ['Black_Coat', 'Black_Jacket'] | ['Black_Jacket', 'Black_Coat']
        'limited hat'  | ['Red_Beanie', 'Blue_Cap']     | ['Red_Beanie', 'Blue_Cap']
        'scarce'       | ['Black_Coat']                 | ['Black_Coat']
        'green hat'    | []                             | []
    }

    def "fewest listings stays in that order for a search that names a category"() {
        given:
        def named = item("Red $tag Hat", [supply: 2])
        def other = item("Red $tag Beanie", [supply: 1])
        [named, named, other].each { listing(it, 3G) }

        expect:
        search(q: "red hat $tag", sort: 'rarest', listed: listed) == [other, named]*.name

        where:
        listed << [false, true]
    }

    def "filters, sorts and pages still apply to a search of several words"() {
        given:
        def dear  = item("Red $tag Cap", [lowestPrice: 9G])
        def none  = item("Blue $tag Cap", [lowestPrice: 0G, isListed: false])
        def cheap = item("Old $tag Cap", [lowestPrice: 2G, rarity: 'Limited'])
        listing(dear, 9G)

        expect: 'cheapest first puts the unpriced one last'
        search(q: "cap $tag", sort: 'price_asc') == [cheap, dear, none]*.name
        search(q: "cap $tag", sort: 'price_asc', limit: 1, offset: 1) == [dear.name]
        search(q: "cap $tag", sort: 'price_desc') == [dear, cheap, none]*.name
        search(q: "cap $tag", rarity: 'Limited') == [cheap.name]
        search(q: "cap $tag", max: 5G) == [cheap.name]
        search(q: "cap $tag", min: 5G) == [dear.name]
        search(q: "cap $tag", listed: true) == [dear.name]
    }

    def "fewest listings opens on what is for sale, with the unlisted ones last"() {
        given: 'added in an order that is wrong by id'
        def none = item("Blue $tag Cap", [supply: 0])
        def many = item("Red $tag Cap", [supply: 4])
        def one  = item("Old $tag Cap", [supply: 1])

        expect: 'the same for one word, several words, and the default'
        search(q: tag, sort: 'rarest') == [one, many, none]*.name
        search(q: "cap $tag", sort: 'rarest') == [one, many, none]*.name
        search(q: "cap $tag", sort: 'nonsense') == [one, many, none]*.name
        search(q: "cap $tag", sort: 'rarest', limit: 1, offset: 2) == [none.name]
    }

    def "an item's listings come in pages that together hold every one, without blocked sellers"() {
        given:
        int size = ListingService.ITEM_PAGE
        def popular = item("$tag Popular")
        def blocked = userRepo.save(new SteamUser(steamId64: "7656${System.nanoTime()}".take(17), displayName: 'B'))
        def viewer = userRepo.save(new SteamUser(steamId64: "7655${System.nanoTime()}".take(17), displayName: 'V'))
        def rows = (0..<size + 5).collect { listing(popular, 1G + (it % 7)) }
        def theirs = listing(popular, 0.5G, blocked.id)
        blocks.block(viewer.id, blocked.id)
        def req = new MockHttpServletRequest()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, viewer.id)

        when:
        def first = listings.getForItem(popular.id, 0, req).body
        def second = listings.getForItem(popular.id, 1, req).body

        then: 'the first page is full although a blocked row was cheapest'
        first.size() == size
        second.size() == 5
        (first + second)*.id == rows.sort { a, b -> a.price <=> b.price ?: a.id <=> b.id }*.id

        and: 'someone who blocked nobody sees that row first'
        listings.getForItem(popular.id, 0, new MockHttpServletRequest()).body[0].id == theirs.id
    }
}

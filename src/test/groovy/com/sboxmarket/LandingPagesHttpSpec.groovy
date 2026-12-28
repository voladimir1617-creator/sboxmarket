package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import spock.lang.Specification
import spock.lang.Unroll

/** Pages reached from an ad, a shared link or a search result. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class LandingPagesHttpSpec extends Specification {

    static final String AD = 'utm_source=google&utm_medium=cpc&gclid=abc&gad_source=1&igsh=x&ref=mail'

    @Autowired MockMvc mockMvc
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SteamUserRepository userRepo

    String uniq = String.valueOf(System.nanoTime())

    private Map get(String path) {
        // From a URI, so the query string arrives as a browser sends it.
        def r = mockMvc.perform(MockMvcRequestBuilders.get(URI.create(path)).accept('text/html,*/*')).andReturn().response
        [status: r.status, text: r.getContentAsString(java.nio.charset.StandardCharsets.UTF_8)]
    }

    private Item item(BigDecimal stored) {
        itemRepo.save(new Item(name: "Landing ${uniq}", category: 'Hats', rarity: 'Standard', supply: 1,
            totalSold: 0, lowestPrice: stored, isListed: true))
    }

    private Listing listing(Map m) {
        listingRepo.save(new Listing([sellerUserId: 1L, sellerName: 'seller', status: 'ACTIVE',
            listingType: 'BUY_NOW', listedAt: System.currentTimeMillis()] + m))
    }

    private static Map product(String body) {
        def tag = '<script type="application/ld+json">'
        body.split(java.util.regex.Pattern.quote(tag)).drop(1)
            .collect { new JsonSlurper().parseText(it.substring(0, it.indexOf('</script>'))) as Map }
            .find { it['@type'] == 'Product' }
    }

    def "an item whose last copy has just sold is not announced as in stock"() {
        given: 'the stored price has not caught up with the sale yet'
        def it = item(9.99G)
        listing(item: it, price: 9.99G, status: 'SOLD')

        when:
        def body = get('/item/' + it.id).text

        then:
        body.contains("<title>Landing ${uniq} · Out of stock · SkinBox</title>")
        product(body).offers.availability == 'https://schema.org/OutOfStock'
        !body.contains('9.99')
        !body.contains('"og:price:amount"')
        body.contains('content="oos"')
    }

    def "the price range and count are the copies anyone can buy, auctions left out"() {
        given:
        def it = item(1G)
        listing(item: it, price: 5G)
        listing(item: it, price: 7G)
        listing(item: it, price: 2G, listingType: 'AUCTION', currentBid: 40G)

        when:
        def body = get('/item/' + it.id).text
        def o = product(body).offers

        then:
        [o.lowPrice, o.highPrice, o.offerCount] == ['5.00', '7.00', 2]
        body.contains('<meta property="og:price:amount" content="5.00">')
        body.contains('Active listings: 3')
    }

    def "a bid is never given as a price to buy at"() {
        given:
        def it = item(1G)
        listing(item: it, price: 2G, listingType: 'AUCTION', currentBid: 3.5G)

        when:
        def body = get('/item/' + it.id).text

        then:
        body.contains("<title>Landing ${uniq} · Auction at \$3.50 · SkinBox</title>")
        body.contains('Auction, bidding at $3.50 USD')
        !product(body).containsKey('offers')
        !body.contains('price:amount')
        !body.contains('og:availability')
    }

    def "a link to one copy is announced at that copy's price, and only while it is for sale"() {
        given:
        def cap = item(5G)
        listing(item: cap, price: 5G)
        def dear = listing(item: cap, price: 7G)
        def auction = listing(item: cap, price: 2G, listingType: 'AUCTION', currentBid: 40G,
            expiresAt: System.currentTimeMillis() + 3_600_000L)
        def ended = listing(item: cap, price: 3G, listingType: 'AUCTION', expiresAt: System.currentTimeMillis() - 1000L)
        def hidden = listing(item: cap, price: 8G, hidden: true)
        def sold = listing(item: cap, price: 9G, status: 'SOLD')
        def other = listing(item: itemRepo.save(new Item(name: "Other ${uniq}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 6G, isListed: true)), price: 6G)
        def page = { l -> get("/item/${cap.id}?listing=${l instanceof Listing ? l.id : l}&fbclid=1".toString()).text }
        def bare = { get('/item/' + cap.id).text }
        // The sweep that closes ended auctions runs meanwhile and lowers the item's
        // copy count, so the plain page is read on both sides.
        def sameAsBare = { l -> def was = bare(); def got = page(l); got == was || got == bare() }

        expect:
        with(page(auction) as String) {
            contains("og:title\" content=\"Landing ${uniq} · Auction at \$40.00 · SkinBox\"")
            contains('bidding at $40.00')
            contains("/item/${cap.id}?listing=${auction.id}\">".toString())
            !contains('og:price:amount')
            // Search engines still file it under the item, with the item's own prices.
            contains("/item/${cap.id}\">".toString())
            product(it).offers.lowPrice == '5.00'
        }
        page(dear).contains("og:title\" content=\"Landing ${uniq} · \$7.00 · SkinBox\"")
        page(dear).contains('<meta property="og:price:amount" content="7.00">')
        [ended, hidden, sold, other, 0, 'x', '9' * 30].every(sameAsBare)
    }

    @Unroll
    def "an ad visit to #path opens the same page as the plain address"() {
        when:
        def plain = get(path).text
        def ad = get(path + '?' + AD).text

        then:
        plain == ad
        plain.contains('/api/listings?sort=price_desc"')
        !get(path + '?category=Hats&' + AD).text.contains('/api/listings?sort=price_desc"')

        where:
        path << ['/index.html', '/market']
    }

    @Unroll
    def "#path says what it is without scripts, with links onward"() {
        when:
        def body = get(path).text
        int at = body.indexOf('<noscript data-page-summary>')
        def summary = body.substring(at, body.indexOf('</noscript>', at))

        then:
        body.count('<noscript data-page-summary>') == 1
        at > body.indexOf('<div id="root"')
        summary.contains(">${heading}</h1>")
        summary.contains('href="/help"')

        where:
        path          | heading
        '/index.html' | 'Buy &amp; Sell s&amp;box Skins'
        '/market'     | 'Marketplace'
        '/help'       | 'Help Center'
        '/faq'        | 'FAQ'
        '/fees'       | 'Fees'
    }

    def "a stall lists what is for sale, escaped, and says when nothing is"() {
        given:
        def full = userRepo.save(new SteamUser(steamId64: "7${uniq}", displayName: '<b>Al</b>'))
        def empty = userRepo.save(new SteamUser(steamId64: "8${uniq}", displayName: 'Bo'))
        def it = item(4G)
        listing(item: it, price: 4G, sellerUserId: full.id)
        listing(item: it, price: 66G, sellerUserId: full.id, hidden: true)

        when:
        def a = get('/stall/' + full.id).text
        def b = get('/stall/' + empty.id).text

        then:
        a.contains("<a href=\"/item/${it.id}\" style=\"color:#1ea5ff;\">Landing ${uniq}</a> \$4.00")
        !a.contains('<b>Al')
        !a.contains('66.00')
        b.contains('Bo has nothing for sale on SkinBox right now.')
        !b.contains('is selling')
    }

    @Unroll
    def "a dead link #path is not called the front page"() {
        when:
        def r = get(path)

        then:
        r.text.contains("<title>${title} · SkinBox</title>")
        r.text.contains('content="noindex, nofollow"')
        !r.text.contains('property="og:url"')
        !r.text.contains('<link rel="canonical" href')

        where:
        path                  | title
        '/item/987654321'     | 'Item not found'
        '/stall/987654321'    | 'Stall not found'
        '/loadout/987654321'  | 'Loadout not found'
    }

    def "an address with no page is a 404 that does not ask to be indexed"() {
        when:
        def r = get('/spa-404?' + AD)

        then:
        r.status == 404
        r.text.contains('content="noindex, nofollow"')
        !r.text.contains('<link rel="canonical" href')
    }
}

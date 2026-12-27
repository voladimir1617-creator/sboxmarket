package com.sboxmarket

import com.sboxmarket.controller.OpenGraphController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Loadout
import com.sboxmarket.model.LoadoutSlot
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.LoadoutRepository
import com.sboxmarket.repository.LoadoutSlotRepository
import com.sboxmarket.repository.SteamUserRepository
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import org.springframework.transaction.annotation.Transactional
import spock.lang.Specification

/** What a search engine that runs no scripts reads, on the real schema. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
@Transactional
class FoundBySearchHttpSpec extends Specification {

    static final long DAY = 86_400_000L

    @Autowired MockMvc mockMvc
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SteamUserRepository userRepo
    @Autowired LoadoutRepository loadoutRepo
    @Autowired LoadoutSlotRepository slotRepo

    String uniq = String.valueOf(System.nanoTime())

    private String get(String path) {
        def r = mockMvc.perform(MockMvcRequestBuilders.get(URI.create(path))).andReturn().response
        assert r.status == 200
        r.getContentAsString(java.nio.charset.StandardCharsets.UTF_8)
    }

    private String summary(String path) {
        def body = get(path)
        int at = body.indexOf('<noscript data-')
        body.substring(at, body.indexOf('</noscript>', at))
    }

    private Item item(String name, String category) {
        // Sold more than anything seeded, so it is among the first sixty.
        itemRepo.save(new Item(name: "${name} ${uniq}", category: category, rarity: 'Standard', supply: 1,
            totalSold: 1_000_000, lowestPrice: 5G, isListed: true, createdAt: 1000L))
    }

    private Listing listing(Map m) {
        listingRepo.save(new Listing([sellerUserId: null, sellerName: 'SkinBox', status: 'ACTIVE', price: 5G,
            listingType: 'BUY_NOW', listedAt: 20 * DAY] + m))
    }

    private SteamUser user(Map m = [:]) {
        userRepo.save(new SteamUser([steamId64: String.valueOf(System.nanoTime()), displayName: 'Al', lastSyncedAt: 400 * DAY] + m))
    }

    def "a category page is its own page and lists only that category, at today's prices"() {
        given:
        def hat = item('Hat', 'Hats')
        def coat = item('Coat', 'Jackets')
        def gone = item('Gone', 'Hats')
        listing(item: hat, price: 5G)
        listing(item: hat, price: 7G)
        listing(item: hat, price: 1G, hidden: true)
        listing(item: coat, price: 6G, listingType: 'AUCTION', currentBid: 8G)
        listing(item: gone, status: 'SOLD')

        when:
        def page = get('/market?category=hats&sort=newest&utm_source=x')
        def words = summary('/market?category=Hats')

        then:
        page.contains('<link rel="canonical" href="http://localhost/market?category=Hats">')
        words.contains('>Marketplace: Hats</h1>')
        words.contains("Hat ${uniq}</a> from \$5.00, 2 for sale</li>")
        !words.contains("Coat ${uniq}")
        !words.contains("Gone ${uniq}")
        words.contains('href="/market?category=Jackets"')
        get('/sitemap.xml').contains('<loc>http://localhost/market?category=Hats</loc>')

        and: 'the whole market has both, and an auction is not called a price'
        def all = summary('/market')
        all.contains("Hat ${uniq}</a>")
        all.contains("Coat ${uniq}</a> auction at \$8.00, 1 for sale</li>")
        get('/market?q=hat&min=2').contains('<link rel="canonical" href="http://localhost/market">')
    }

    def "a category with nothing for sale says so and is not offered as a page"() {
        given:
        itemRepo.findAll().findAll { it.category == 'Boots' }.each { it.isListed = false; itemRepo.save(it) }

        when:
        def page = get('/market?category=Boots')

        then:
        page.contains('No s&amp;box boots are for sale on SkinBox right now.')
        page.contains('<link rel="canonical" href="http://localhost/market">')
        !get('/sitemap.xml').contains('category=Boots')
        !summary('/market').contains('category=Boots')
    }

    def "an item gives search engines the breadcrumb its page shows"() {
        given:
        def hat = item('Crumb "Hat" </script>', 'Hats')
        listing(item: hat)

        when:
        def body = get('/item/' + hat.id)
        def crumbs = body.split('<script type="application/ld\\+json">').drop(1)
            .collect { new JsonSlurper().parseText(it.substring(0, it.indexOf('</script>'))) as Map }
            .find { it['@type'] == 'BreadcrumbList' }.itemListElement

        then:
        crumbs*.position == [1, 2, 3]
        crumbs*.name == ['Market', 'Hats', hat.name]
        crumbs*.item == ['http://localhost/market', 'http://localhost/market?category=Hats', "http://localhost/item/${hat.id}".toString()]
        summary('/item/' + hat.id).contains('<a href="/market?category=Hats"')
        !body.contains('itemCondition')
    }

    def "the database page links every item, with none for sale said so"() {
        given:
        def hat = item('Kept', 'Hats')
        def none = item('Nowhere', 'Hats')
        listing(item: hat, price: 3G)

        when:
        def words = summary('/db')

        then:
        words.contains("<a href=\"/item/${hat.id}\" style=\"color:#1ea5ff;\">Kept ${uniq}</a> from \$3.00, 1 for sale")
        words.contains("<a href=\"/item/${none.id}\" style=\"color:#1ea5ff;\">Nowhere ${uniq}</a> none for sale")
    }

    def "the sitemap never says that an anonymous shop's owner sells here"() {
        given:
        def open = user()
        def anon = user(anonymousShop: true)
        def banned = user(banned: true)
        def hat = item('Hat', 'Hats')
        [open, anon, banned].each { listing(item: hat, sellerUserId: it.id) }
        listing(item: hat, sellerUserId: open.id, status: 'SOLD', soldAt: 31 * DAY)

        when:
        def map = get('/sitemap.xml')

        then: 'and dates a stall by its listings and sales, not by when its owner last signed in'
        map =~ "/stall/${open.id}</loc>\\s*<lastmod>1970-02-01</lastmod>"
        !map.contains("/stall/${anon.id}<")
        !map.contains("/stall/${banned.id}<")
    }

    def "the FAQ and the Help Center can be read without scripts"() {
        when:
        def faq = summary('/faq')
        def help = summary('/help')

        then:
        faq.count('<h2 ') == OpenGraphController.faqPairs(false).size()
        faq.contains('>What is SkinBox?</h2>')
        faq.contains('Sale money can be spent right away and withdrawn 8 days after')
        help.contains('>Set your price</h2>')
        help.contains('The 2% fee is taken only when it sells.')
    }

    def "the Help Center's steps are the page's own words"() {
        given:
        def js = new File('src/main/resources/static/js/help-modal.js').getText('UTF-8')

        expect:
        (OpenGraphController.HELP_BUY + OpenGraphController.HELP_SELL).every { js.contains("'${it[0]}'") && js.contains(it[1]) }
        OpenGraphController.helpSteps(true).every { !(it[1] =~ /press Confirm receipt|mark it sent/) }
    }

    def "a shared loadout can be read without scripts, a private or missing one says nothing"() {
        given:
        def hat = item('Hat', 'Hats')
        def mk = { String v -> loadoutRepo.save(new Loadout(name: "Look ${uniq}", ownerUserId: 1L, ownerName: 'Al', visibility: v)) }
        def open = mk('PUBLIC')
        def shut = mk('PRIVATE')
        [open, shut].each { slotRepo.save(new LoadoutSlot(loadoutId: it.id, slot: 'Hats', itemId: hat.id, itemName: hat.name)) }

        expect:
        summary('/loadout/' + open.id).contains("<a href=\"/item/${hat.id}\"")
        !get('/loadout/' + shut.id).contains(uniq)
        summary('/loadout/' + shut.id).contains('>Loadout not found</h1>')
        summary('/item/999999998').contains('>Item not found</h1>')
    }

    def "a page has one main heading, and the front page's is its opening's"() {
        when:
        def front = mockMvc.perform(MockMvcRequestBuilders.get('/index.html')
            .requestAttr('jakarta.servlet.forward.request_uri', '/')).andReturn().response.contentAsString

        then:
        front.contains('<h1 class="csfloat-home-hero-title">')
        [front, get('/index.html'), get('/market'), get('/db'), get('/faq')].every { it.count('<h1') == 1 }
    }
}

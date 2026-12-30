package com.sboxmarket

import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.OpenGraphController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.service.FrontPagePictures
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.MarketListingPager
import org.springframework.mock.web.MockHttpServletRequest
import spock.lang.Specification
import spock.lang.Unroll

/**
 * The front page's three pictures waited for all of the app's code and then
 * for its answer from the listings API. The page now carries its headline and
 * the pictures last picked: never a name, a price or a link that could be old.
 */
class FrontPageOpeningSpec extends Specification {

    static final String CDN = 'https://steamcommunity-a.akamaihd.net/economy/image/'

    FrontPagePictures pictures = new FrontPagePictures()
    OpenGraphController controller = new OpenGraphController(
        publicUrl: 'https://skinbox.test', frontPagePictures: pictures)

    private static Listing pick(String name, String type = 'BUY_NOW', String url = CDN + name) {
        new Listing(listingType: type, price: 77.31G, item: new Item(name: name, imageUrl: url))
    }

    private static MockHttpServletRequest req(String path) {
        def r = new MockHttpServletRequest('GET', '/index.html')
        r.setAttribute('jakarta.servlet.forward.request_uri', path)
        r
    }

    private String page(String path) { controller.homePage(req(path)).body }

    def "the three pictures are the ones app.js will pick: Buy Now copies before auctions"() {
        when:
        pictures.remember([pick('auc', 'AUCTION'), pick('a'), pick('b'), pick('c'), pick('d')])

        then:
        pictures.addresses() == [CDN + 'a', CDN + 'b', CDN + 'c']

        when: 'one of them has no usable picture'
        pictures.remember([pick('a'), pick('b', 'BUY_NOW', null), pick('c')])

        then: 'none, rather than the wrong picture on a plate'
        pictures.addresses() == []
    }

    def "the front page carries its headline and pictures, and nothing that can go out of date"() {
        given:
        pictures.remember([pick('Red-Hat'), pick('Blue-Hat'), pick('Boots')])

        when:
        def html = page('/')
        def root = html.substring(html.indexOf('<div id="root"'), html.indexOf('<noscript>', html.indexOf('<div id="root"')))

        then:
        root.contains('>Buy &amp; Sell s&amp;box Skins</h1>')
        root.count('<img class="item-img"') == 3
        root.contains(CDN + 'Red-Hat/512x512 512w')
        !root.contains('boot-skel-main')
        !root.contains('77.31')
        !root.contains('href="/item/')

        and: 'the markup still closes what it opens'
        root.count('<div') == root.count('</div>')
        root.count('<section') == root.count('</section>')
    }

    def "a picture address cannot break out of the page"() {
        given:
        pictures.remember([pick('x', 'BUY_NOW', 'https://cdn.test/a"onerror="alert(1)')])

        expect:
        !page('/').contains('"onerror="')
    }

    def "nothing picked yet: the headline and three empty plates"() {
        expect:
        page('/').contains('<h1 class="csfloat-home-hero-title">')
        page('/').count('<div class="plate"></div>') == 3
    }

    def "only the demo sends its notice with the page, where the first script draws it"() {
        when:
        def plain = page('/cart')
        controller.template = null
        controller.publicDemoFilter = new com.sboxmarket.config.PublicDemoFilter(enabled: true)
        def demo = page('/cart')
        def meta = (demo =~ /<meta name="demo-notice" content="([^"]+)">/)

        then:
        !plain.contains('demo-notice')
        meta.find()
        demo.indexOf('demo-notice') < demo.indexOf('</head>')
        def sent = new groovy.json.JsonSlurper().parseText(meta.group(1).replace('&quot;', '"').replace('&#39;', "'"))
        sent == com.sboxmarket.controller.AnnouncementController.DEMO_NOTICE

        and: 'the script and the app read it by the same name'
        ['boot-line.js', 'app.js'].every { new File('src/main/resources/static/js/' + it).text.contains('meta[name="demo-notice"]') }
    }

    def "a page forwarded to the same file keeps its own loading frame"() {
        given:
        pictures.remember([pick('a'), pick('b'), pick('c')])

        expect:
        page('/cart').contains('boot-skel-main')
        !page('/cart').contains(CDN)
    }

    def "the page and app.js write the same thing, or it jumps and loads twice"() {
        given:
        def app = new File('src/main/resources/static/js/app.js').text
        def utils = new File('src/main/resources/static/js/utils.js').text
        def form = '<form class="search-wrap hero-search" role="search" action="/market">'

        expect:
        app.contains("}, '${OpenGraphController.FRONT_TITLE}')")
        utils.contains("export const FRONT_SUB = '" + OpenGraphController.FRONT_SUB.replace("'", "\\'") + "';")
        app.contains("className: 'csfloat-home-hero-sub' }, FRONT_SUB)")
        page('/').contains(form)
        ['Search hats, jackets, shoes…', 'Search the market'].every { app.contains("'" + it + "'") && page('/').contains('"' + it + '"') }
        app.contains('const HERO_SIZES = [' + OpenGraphController.HERO_SIZES.collect { "'${it}'" }.join(', ') + '];')
    }

    def "what the first paint needs is named before the app's scripts, and nothing else holds it back"() {
        given:
        def html = new File('src/main/resources/static/index.html').text
        def sheets = (html =~ /<link rel="stylesheet" href="\/css\/(\w+)\.css/).collect { it[1] }
        int head = html.indexOf('</head>')
        int code = html.indexOf('<link rel="modulepreload"')
        int opening = html.indexOf('<div id="root">')

        expect: 'the sheets the openings are drawn from, then the one script inside the opening, its logo and its typeface'
        ['/css/fonts.css', '/css/design.css', '/css/item.css'].every { html.indexOf("href=\"${it}") in 0..<code }
        ['/js/boot-line.js', '/img/logo.svg', '/fonts/archivo-latin.woff2'].every {
            html =~ /<link rel="preload"[^>]* href="${it}"/ && html.indexOf("href=\"${it}\">") in 0..<code
        }
        code < head

        and: 'the other sheets after the opening and before the scripts that wait for them, in the same order as before'
        sheets == ['fonts', 'design', 'item', 'account', 'sell', 'info', 'staff']
        html.indexOf('href="/css/account.css') > opening
        html.lastIndexOf('<link rel="stylesheet"') < html.indexOf('<script src="/js/boot-check.js">')
    }

    @Unroll
    def "the listings read notes the pictures only for the front page's own request: #params"() {
        given:
        def service = Mock(ListingService)
        service.getActiveListingsPage(*_) >> new MarketListingPager.Page(items: [pick('a'), pick('b'), pick('c')], total: 3)
        def listings = new ListingController(listingService: service, frontPagePictures: pictures)
        def mvc = org.springframework.test.web.servlet.setup.MockMvcBuilders.standaloneSetup(listings).build()

        when:
        def get = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get('/api/listings')
        params.each { k, v -> get.param(k, v) }
        mvc.perform(get)

        then:
        pictures.addresses().size() == noted

        where:
        params                                                        || noted
        [sort: 'price_desc', limit: '9', showcase: 'true']            || 3
        [sort: 'price_desc', limit: '8']                              || 0
        [limit: '9', showcase: 'true', category: 'Hats']              || 0
        [limit: '9', showcase: 'true', q: 'hat']                      || 0
    }

    private static Listing copy(long item, String price, String bid = null) {
        new Listing(listingType: bid ? 'AUCTION' : 'BUY_NOW', price: new BigDecimal(price),
            currentBid: bid ? new BigDecimal(bid) : null, item: new Item(id: item, imageUrl: CDN + 'item' + item))
    }

    def "the market names the pictures of its first two cards, one card per item at its cheapest copy"() {
        when: 'the dearest copy belongs to an item with a cheap one, and an auction shows its bid'
        pictures.rememberMarket([copy(1, '90'), copy(2, '50'), copy(3, '40'), copy(4, '1', '60'), copy(1, '10')])
        def market = new MockHttpServletRequest('GET', '/market')
        def html = controller.marketPage(market).body as String

        then:
        pictures.marketAddresses() == [CDN + 'item4', CDN + 'item2']
        html.count('as="image" media="(max-width: 760px)"') == 2
        html.contains(CDN + 'item4/512x512 512w')

        when: 'a filtered address opens on other cards'
        market.queryString = 'category=Hats'

        then:
        !(controller.marketPage(market).body as String).contains('imagesrcset')
    }

    def "the first cards' picture sizes are written the same in the page and the app"() {
        expect:
        new File('src/main/resources/static/js/primitives.js').text.contains("export const CARD_SIZES = '${OpenGraphController.CARD_SIZES}';")
    }

    @Unroll
    def "only the market as it opens is noted: #params"() {
        given:
        def service = Mock(ListingService)
        service.getActiveListingsPage(*_) >> new MarketListingPager.Page(items: [copy(1, '9'), copy(2, '8')], total: 2)
        def mvc = org.springframework.test.web.servlet.setup.MockMvcBuilders.standaloneSetup(
            new ListingController(listingService: service, frontPagePictures: pictures)).build()

        when:
        def get = org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get('/api/listings')
        params.each { k, v -> get.param(k, v) }
        mvc.perform(get)

        then:
        pictures.marketAddresses().size() == noted

        where:
        params                                  || noted
        [sort: 'price_desc']                    || 2
        [sort: 'price_asc']                     || 0
        [sort: 'price_desc', category: 'Hats']  || 0
        [sort: 'price_desc', offset: '100']     || 0
        [sort: 'price_desc', group: 'item']     || 0
    }
}

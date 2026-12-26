package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.TestPropertySource
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import spock.lang.Specification
import spock.lang.Unroll

/** What a first-time visitor, a link preview and a search engine are sent. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
@TestPropertySource(properties = ['app.public-url=https://shop.example.com'])
class FirstVisitHttpSpec extends Specification {

    @Autowired MockMvc mockMvc
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo

    private static final String ART = 'https://steamcommunity-a.akamaihd.net/economy/image/firstVisitHash'

    private get(String path, Map<String, String> headers = [:]) {
        def req = MockMvcRequestBuilders.get(path).accept('text/html,*/*')
            .header('Host', 'another-name.example.net').header('X-Forwarded-Proto', 'https')
        headers.each { k, v -> req.header(k, v) }
        mockMvc.perform(req).andReturn().response
    }

    private Item item() {
        itemRepo.save(new Item(name: 'FirstVisit-' + System.nanoTime(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: new BigDecimal('4.00'), isListed: true, imageUrl: ART))
    }

    @Unroll
    def "#path names only the configured public address"() {
        when:
        def r = get(path)

        then:
        r.status == 200
        r.contentAsString.contains('https://shop.example.com')
        !r.contentAsString.contains('https://skinbox.market')
        !r.contentAsString.contains('another-name.example.net')

        where:
        path << ['/index.html', '/market', '/faq', '/sell', '/item/987654321', '/robots.txt', '/sitemap.xml', '/opensearch.xml',
                 '/api-reference.html', '/.well-known/security.txt']
    }

    def "a repeat visit to the front page is a 304"() {
        // `/` forwards to this file; MockMvc records forwards without running them.
        given:
        def tag = get('/index.html').getHeader('ETag')

        expect:
        tag.startsWith('W/')
        get('/index.html', ['If-None-Match': tag]).status == 304
    }

    def "how often a listing was reported is not public"() {
        given:
        def it = item()
        def l = listingRepo.save(new Listing(item: it, price: new BigDecimal('4.00'), sellerName: 'FirstVisit',
            status: 'ACTIVE', listedAt: System.currentTimeMillis(), reportCount: 2, lastReportedAt: 1234567890L))

        when:
        def one = get('/api/listings/' + l.id).contentAsString
        def many = get('/api/listings/item/' + it.id).contentAsString

        then:
        one.contains('"price"') && many.contains('"price"')
        [one, many].every { !it.contains('reportCount') && !it.contains('lastReportedAt') }
    }
}

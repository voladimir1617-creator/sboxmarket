package com.sboxmarket

import com.sboxmarket.config.WarmStart
import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.OpenGraphController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.service.FrontPagePictures
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.ApplicationContext
import org.springframework.http.ResponseEntity
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.context.TestPropertySource
import spock.lang.Specification

/** The first visitor after a restart does not wait for the first market read. */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT)
@ActiveProfiles("test")
@TestPropertySource(properties = ['spring.datasource.url=jdbc:h2:mem:warmstart;DB_CLOSE_DELAY=-1;MODE=PostgreSQL'])
class WarmStartHttpSpec extends Specification {

    @Autowired WarmStart warmStart
    @Autowired ApplicationContext context
    @Autowired FrontPagePictures pictures
    @Autowired ItemRepository items
    @Autowired ListingRepository listings

    def "it runs before the web server opens its port"() {
        given:
        def server = context.getBean('webServerStartStop')

        expect:
        warmStart.running
        warmStart.phase < server.phase
    }

    def "the reads work with no visitor behind them, and note the opening pictures of both pages"() {
        given:
        3.times { n ->
            def item = items.save(new Item(name: "Warm-$n", category: 'Hats', rarity: 'Standard', supply: 1, totalSold: 0,
                lowestPrice: 90000 + n, isListed: true, imageUrl: "https://steamcommunity-a.akamaihd.net/economy/image/warm$n"))
            listings.save(new Listing(item: item, price: 90000 + n, sellerName: 'SkinBox', status: 'ACTIVE',
                listingType: 'BUY_NOW', listedAt: System.currentTimeMillis()))
        }

        when:
        warmStart.start()

        then:
        pictures.addresses().size() == 3
        pictures.marketAddresses()[0].endsWith('/warm2')
    }

    def "a failure or a slow answer never keeps the site shut"() {
        given:
        def shop = Mock(ListingController)
        def pages = Mock(OpenGraphController)
        def warm = new WarmStart(listingController: shop, openGraphController: pages,
            objectMapper: new com.fasterxml.jackson.databind.ObjectMapper(), maxWaitMs: 300)

        when: 'every read fails'
        warm.start()

        then:
        2 * shop.getListings(*_) >> { throw new IllegalStateException('no database') }
        1 * pages.marketPage(null) >> { throw new IllegalStateException('no database') }

        when: 'the first one hangs'
        long from = System.currentTimeMillis()
        warm.start()

        then:
        shop.getListings(*_) >> { Thread.sleep(5000); ResponseEntity.ok([]) }
        System.currentTimeMillis() - from < 3000
    }
}

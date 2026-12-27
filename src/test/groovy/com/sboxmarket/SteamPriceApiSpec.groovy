package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.PriceHistory
import com.sboxmarket.model.SteamPricePoint
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.PriceHistoryRepository
import com.sboxmarket.repository.SteamPricePointRepository
import com.sboxmarket.service.SteamPriceRules
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import spock.lang.Specification

/** Steam price data as the browser gets it, through the real schema. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class SteamPriceApiSpec extends Specification {

    @Autowired MockMvc mvc
    @Autowired ItemRepository items
    @Autowired ListingRepository listings
    @Autowired com.sboxmarket.service.ListingService listingService
    @Autowired PriceHistoryRepository sales
    @Autowired SteamPricePointRepository points

    private get(String url) {
        new JsonSlurper().parseText(mvc.perform(MockMvcRequestBuilders.get(url)).andReturn().response.contentAsString)
    }

    private Item newItem(Map m = [:]) {
        items.save(new Item([name: "steam-api-${System.nanoTime()}".toString(), category: 'Hats', rarity: 'Standard',
                             lowestPrice: new BigDecimal('0.50'), isListed: true] + m))
    }

    private Listing listed(Item i, String price = '0.50') {
        listings.save(new Listing(item: i, price: new BigDecimal(price), status: 'ACTIVE', sellerName: 's', rarityScore: BigDecimal.ZERO))
    }

    private void quote(Item i, long at) {
        items.updateSteamQuote(i.id, new BigDecimal('0.80'), new BigDecimal('2.87'), new BigDecimal('0.80'), 3, 'PRICED', -5, at)
    }

    def "item and listing payloads carry the whole fresh quote"() {
        given:
        def i = newItem(totalSold: 4)
        listed(i)
        long at = System.currentTimeMillis() - 60_000L
        quote(i, at)
        // The rail holds twelve: a deal deeper than any other spec's is among them.
        def deal = newItem()
        def bargain = listed(deal, '0.01')
        items.updateSteamQuote(deal.id, new BigDecimal('90000.00'), new BigDecimal('90000.00'), new BigDecimal('90000.00'), 3, 'PRICED', 0, at)
        // Picks are kept for seconds: another spec may just have asked, before this row was there.
        org.springframework.test.util.AopTestUtils.<com.sboxmarket.service.ListingService>getUltimateTargetObject(listingService).@railPicks.clear()

        expect:
        [get("/api/items/${i.id}"), get("/api/listings/item/${i.id}")[0].item].every {
            it.steamPrice == 0.80 && it.steamReference == 0.80 && it.steamLowest == 2.87 && it.steamMedian == 0.80 &&
                it.steamVolume == 3 && it.steamUpdatedAt == at && it.steamStale == false && it.steamStatus == 'PRICED' &&
                it.trendPercent == -5 && it.lowestPrice == 0.50 && it.totalSold == 4 && !it.containsKey('steamMisses')
        }
        get('/api/listings/top-deals').any { it.item?.id == deal.id }

        cleanup:
        if (bargain) listings.delete(bargain)
    }

    def "an out-of-date quote keeps its figures and age but drops every comparison"() {
        given:
        def i = newItem()
        listed(i)
        quote(i, System.currentTimeMillis() - SteamPriceRules.STALE_AFTER_MS - 60_000L)

        when:
        def json = get("/api/items/${i.id}")

        then:
        json.steamPrice == null
        json.steamStale == true
        json.trendPercent == 0
        json.steamReference == 0.80
        !get('/api/listings/top-deals').any { it.item?.id == i.id }
    }

    def "Steam history and SkinBox sales are separate series"() {
        given:
        def i = newItem()
        long now = System.currentTimeMillis()
        points.save(new SteamPricePoint(itemId: i.id, utcDay: now.intdiv(86_400_000L), reference: new BigDecimal('0.80'),
            lowest: new BigDecimal('2.87'), median: new BigDecimal('0.80'), volume: 3, recordedAt: now))
        sales.save(new PriceHistory(item: i, price: new BigDecimal('9.99'), volume: 0, recordedAt: now, dayLabel: 'old sync'))
        sales.save(new PriceHistory(item: i, price: new BigDecimal('0.55'), volume: 1, recordedAt: now, dayLabel: 'sale'))

        expect:
        get("/api/items/${i.id}/steam-history")*.reference == [0.80]
        get("/api/items/${i.id}/history")*.price == [0.55]
    }
}

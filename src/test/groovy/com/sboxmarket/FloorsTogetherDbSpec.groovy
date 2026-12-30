package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.service.ListingFloorRefreshService
import jakarta.persistence.EntityManagerFactory
import org.hibernate.SessionFactory
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * The minute's floor refresh reads every item's lowest price and copies in one
 * go. It must write what asking item by item gave.
 */
@SpringBootTest
@ActiveProfiles("test")
class FloorsTogetherDbSpec extends Specification {

    @Autowired ItemRepository items
    @Autowired ListingRepository listings
    @Autowired ListingFloorRefreshService floors
    @Autowired JdbcTemplate jdbc
    @Autowired EntityManagerFactory emf

    List<Long> mine = []

    private Item item(String tag) {
        def i = items.save(new Item(name: "Floor ${tag} ${System.nanoTime()}", category: 'Hats', rarity: 'Standard',
            supply: 0, totalSold: 0, lowestPrice: BigDecimal.ZERO, isListed: false))
        mine << i.id
        i
    }

    private void listing(Item i, Map m) {
        listings.save(new Listing([item: i, status: 'ACTIVE', listingType: 'BUY_NOW', sellerName: 'x', hidden: false,
            listedAt: System.currentTimeMillis()] + m))
    }

    def cleanup() {
        jdbc.update("UPDATE listings SET status = 'CANCELLED' WHERE item_id IN (${mine.join(',')})".toString())
        jdbc.update("UPDATE items SET is_listed = false, supply = 0, lowest_price = 0 WHERE id IN (${mine.join(',')})".toString())
    }

    private Map stored(Long id) {
        def r = jdbc.queryForMap('SELECT lowest_price p, is_listed l, supply s FROM items WHERE id = ?', id)
        [price: (r.p as BigDecimal ?: 0.0G).setScale(2), listed: r.l, supply: r.s]
    }

    /** As the refresh worked them out before, one item at a time. */
    private Map oneByOne(Long id) {
        BigDecimal floor = listings.minPriceForItem(id)
        [price: (floor ?: 0.0G).setScale(2), listed: floor != null && floor > 0, supply: listings.countActiveForItem(id) as int]
    }

    def "one read for all gives each item the figures it got by itself"() {
        given: 'every kind of listing, alone and mixed'
        def kinds = [
            buyNow       : [[price: 5.00], [price: 3.25], [price: 9.99]],
            auctionOnly  : [[listingType: 'AUCTION', price: 1.00], [listingType: 'AUCTION', price: 2.00, currentBid: 7.50]],
            bidUnderPrice: [[listingType: 'AUCTION', price: 8.00, currentBid: 6.00]],
            both         : [[price: 20.00], [listingType: 'AUCTION', price: 1.00], [listingType: 'AUCTION', price: 1.00, currentBid: 4.00]],
            hiddenCheaper: [[price: 2.00, hidden: true], [price: 6.00], [price: 7.00, hidden: null]],
            allHidden    : [[price: 2.00, hidden: true]],
            hiddenAuction: [[listingType: 'AUCTION', price: 0.50, hidden: true], [listingType: 'AUCTION', price: 3.00, hidden: null]],
            soldCheaper  : [[price: 1.00, status: 'SOLD'], [price: 1.10, status: 'CANCELLED'], [price: 1.20, status: 'PENDING_ESCROW'], [price: 4.00]],
            allSold      : [[price: 1.00, status: 'SOLD']],
            cent         : [[price: 0.01], [price: 0.02]],
            nothing      : []
        ].collectEntries { tag, rows ->
            def i = item(tag)
            rows.each { listing(i, it) }
            [tag, i.id]
        }
        and: 'stored figures wrong in every way they can be, one right'
        jdbc.update("UPDATE items SET lowest_price = 77, is_listed = true, supply = 9 WHERE id IN (${kinds.values().join(',')})".toString())
        jdbc.update('UPDATE items SET is_listed = false WHERE id = ?', kinds.buyNow)
        jdbc.update('UPDATE items SET lowest_price = 3.25, supply = 2, is_listed = true WHERE id = ?', kinds.cent)
        jdbc.update('UPDATE items SET lowest_price = 20.00, supply = 2, is_listed = true WHERE id = ?', kinds.both)
        def expected = kinds.collectEntries { tag, id -> [tag, oneByOne(id)] }
        def grouped = listings.floorsOfAllItems().collectEntries { [it[0] as Long, it] }

        expect: 'the two reads agree, on every item in the database'
        items.findAll().every {
            def row = grouped[it.id], one = oneByOne(it.id)
            row == null ? (one.supply == 0 && !one.listed && one.price == 0) :
                (row[1] as BigDecimal).compareTo(one.price) == 0 && row[2] == one.supply
        }

        when:
        floors.refreshAllFloors()

        then: 'and so does what is stored'
        kinds.collectEntries { tag, id -> [tag, stored(id)] } == expected
        expected.both == [price: 20.00G, listed: true, supply: 3]
        expected.auctionOnly == [price: 1.00G, listed: true, supply: 2]
        expected.nothing == [price: 0.00G, listed: false, supply: 0]
        expected.hiddenCheaper == [price: 6.00G, listed: true, supply: 2]
    }

    def "with nothing to put right it asks twice, however many items there are"() {
        given:
        3.times { def i = item("still$it"); listing(i, [price: 5.00]) }
        floors.refreshAllFloors()
        def stats = emf.unwrap(SessionFactory).statistics
        def was = stats.statisticsEnabled
        stats.statisticsEnabled = true
        stats.clear()

        when:
        floors.refreshAllFloors()

        then:
        stats.prepareStatementCount <= 2
        floors.lastRunSummary.changed == 0
        floors.lastRunSummary.checked >= 3

        cleanup:
        stats.statisticsEnabled = was
    }
}

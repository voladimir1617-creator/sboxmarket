package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Trade
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.AnonymousShopService
import com.sboxmarket.service.SeedService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * Two things a buyer saw wrong after a mixed cart checkout: the Platform
 * Inventory counted items no seller had sent yet (and, once delivered, items
 * that are in the buyer's own Steam inventory), and items SkinBox holds
 * itself were attributed to a seller who does not exist.
 */
@SpringBootTest
@ActiveProfiles("test")
class WatchdogFixesDbSpec extends Specification {

    @Autowired ItemRepository itemRepository
    @Autowired ListingRepository listingRepository
    @Autowired TradeRepository tradeRepository
    @Autowired AnonymousShopService anonymousShopService

    long buyer = 800_000_000_000L + (System.nanoTime() % 1_000_000_000L)
    Item item
    List<Long> listingIds = []
    List<Long> tradeIds = []

    def setup() {
        item = itemRepository.save(new Item(name: "Owned Hat ${buyer}", category: 'Hats', rarity: 'Standard',
            supply: 1, lowestPrice: 2.00G, isListed: true))
        // The copy for sale that makes $2.00 the item's price.
        listingIds << listingRepository.save(new Listing(item: item, price: 2.00G, sellerName: 'Alice',
            sellerUserId: buyer + 2, status: 'ACTIVE')).id
    }

    def cleanup() {
        tradeRepository.deleteAllById(tradeIds)
        listingRepository.deleteAllById(listingIds)
        itemRepository.deleteById(item.id)
    }

    private Long bought(Long sellerId, String tradeState) {
        def l = listingRepository.save(new Listing(item: item, price: 2.00G, sellerName: 'FrostByte',
            sellerUserId: sellerId, buyerUserId: buyer, status: 'SOLD', soldAt: System.currentTimeMillis()))
        listingIds << l.id
        if (tradeState != null) {
            tradeIds << tradeRepository.save(new Trade(listingId: l.id, itemId: item.id, itemName: item.name,
                buyerUserId: buyer, sellerUserId: sellerId, price: 2.00G, state: tradeState)).id
        }
        l.id
    }

    def "only what SkinBox holds is in the inventory: not an item in escrow, nor one delivered to Steam"() {
        given:
        def house = bought(null, null)
        def handedBack = bought(buyer, 'CANCELLED')
        ['VERIFIED', 'PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND', 'PENDING_BUYER_CONFIRM', 'DISPUTED'].each { bought(buyer + 1, it) }

        expect:
        listingRepository.findOwnedBy(buyer)*.id as Set == [house, handedBack] as Set
        listingRepository.findOwnedByPaged(buyer, PageRequest.of(0, 50))*.id as Set == [house, handedBack] as Set
        listingRepository.countOwnedBy(buyer) == 2L
        listingRepository.sumOwnedInventoryValueBy(buyer) == 4.00G
    }

    def "a listing with no seller account is shown as SkinBox's own"() {
        given:
        def house = new Listing(sellerName: 'FrostByte', sellerAvatar: 'FB', sellerUserId: null)
        def person = new Listing(sellerName: 'Alice', sellerAvatar: 'AL', sellerUserId: buyer + 1)

        when:
        anonymousShopService.mask([house, person], null)
        def sales = anonymousShopService.maskSaleRows([[sellerName: 'NeonArc', sellerUserId: null],
                                                       [sellerName: 'Alice', sellerUserId: buyer + 1]], null)

        then:
        house.sellerName == 'SkinBox'
        house.sellerAvatar == null
        person.sellerName == 'Alice'
        person.sellerAvatar == 'AL'
        sales*.sellerName == ['SkinBox', 'Alice']
    }

    def "wear conditions left by an older demo seed are blanked"() {
        given:
        def id = bought(null, null)
        def l = listingRepository.findById(id).get()
        l.condition = 'Field-Tested'
        listingRepository.save(l)

        when:
        listingRepository.clearWearConditions()

        then:
        listingRepository.findById(id).get().condition == ''
        new Listing().condition == ''
    }

    def "a repeated half of an emoji is dropped, whole emoji and plain text are kept"() {
        expect:
        SeedService.wellFormed(input) == output

        where:
        input                              | output
        '\uD83D\uD83D\uDC55'               | '\uD83D\uDC55'
        '\uD83D\uDC55\uDC55'               | '\uD83D\uDC55'
        '\uD83D\uDC68\u200D\uD83C\uDF73'   | '\uD83D\uDC68\u200D\uD83C\uDF73'
        '\u231A'                           | '\u231A'
        null                               | null
    }
}

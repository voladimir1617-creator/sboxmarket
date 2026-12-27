package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Trade
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.TradeRepository
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import spock.lang.Specification

/** Checks from the pre-launch review: a number with a huge exponent is refused
 *  before it is written out in full, and unfinished purchases do not lift a
 *  seller in the rankings. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class LaunchGuardDbSpec extends Specification {

    @Autowired MockMvc mockMvc
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo

    private int status(String path, String price) {
        mockMvc.perform(MockMvcRequestBuilders.get(path).param('itemId', '1').param('maxPrice', price))
            .andReturn().response.status
    }

    def "the queue preview refuses a price with a huge exponent"() {
        expect: 'exponents small enough that the old code answers instead of hanging'
        status('/api/buy-orders/projected-position', '1e300') == 400
        status('/api/buy-orders/projected-position', '1e-300') == 400
        status('/api/buy-orders/projected-position', '12.50') == 200
    }

    def "the catalogue ignores a price bound with a huge exponent instead of failing"() {
        expect:
        status('/api/database', '1e-30000000') == 200
    }

    def "a sale counts for seller rankings only once its trade is finished"() {
        given:
        long seller = 900_000_000L + (System.nanoTime() % 1_000_000L)
        def item = itemRepo.save(new Item(name: "Guard ${System.nanoTime()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 1.00G, isListed: true, iconEmoji: 'x'))
        def sell = { String tradeState ->
            def l = listingRepo.save(new Listing(item: item, price: 1.00G, sellerName: 's', sellerAvatar: 'S', condition: '',
                rarityScore: 0G, status: 'SOLD', sellerUserId: seller, buyerUserId: seller + 1, soldAt: System.currentTimeMillis()))
            if (tradeState) tradeRepo.save(new Trade(listingId: l.id, itemId: item.id, itemName: item.name, buyerUserId: seller + 1,
                buyerWalletId: 1L, sellerUserId: seller, sellerWalletId: 2L, price: 1.00G, feeAmount: 0.02G, state: tradeState))
        }
        ['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND', 'PENDING_BUYER_CONFIRM', 'DISPUTED'].each { sell(it) }
        def bulk = { listingRepo.countSoldByMultipleSellers([seller]).find { it[0] == seller }?.getAt(1) ?: 0L }
        def rail = { listingRepo.topSellers(1L, PageRequest.of(0, 1000)).find { it[0] == seller }?.getAt(1) ?: 0L }

        expect: 'four purchases still open'
        bulk() == 0L
        rail() == 0L

        when: 'one delivered sale, and one older row without a trade'
        sell('VERIFIED')
        sell(null)

        then:
        bulk() == 2L
        rail() == 2L
    }
}

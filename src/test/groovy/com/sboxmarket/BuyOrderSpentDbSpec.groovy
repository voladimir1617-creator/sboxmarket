package com.sboxmarket

import com.sboxmarket.controller.BuyOrderController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.BuyOrderService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/** A buy order reports what its fills really cost, not its max price. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:order-spent;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class BuyOrderSpentDbSpec extends Specification {

    @Autowired BuyOrderController controller
    @Autowired BuyOrderService service
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BuyOrderRepository orderRepo
    @Autowired TransactionRepository txRepo

    private static int seq = 1

    private SteamUser user() {
        def n = seq++
        def u = userRepo.save(new SteamUser(steamId64: '7656117' + String.valueOf(n).padLeft(10, '0'), displayName: "s${n}".toString(),
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }

    private Listing listing(Item item, SteamUser seller, BigDecimal price) {
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'))
    }

    private Map row(SteamUser buyer, Long orderId) {
        def req = new MockHttpServletRequest()
        req.session = new MockHttpSession()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, buyer.id)
        controller.mine(req).body.find { it.id == orderId }
    }

    def "both ways an order fills count at the price paid, less refunds"() {
        given:
        def buyer = user()
        def seller = user()
        def item = itemRepo.save(new Item(name: "Spent ${seq}".toString(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 1G, isListed: true, iconEmoji: 'H'))
        listing(item, seller, 1.10G)

        when: 'one copy is bought on placing the order, one when it is listed later'
        def order = service.create(buyer.id, 'b', item.id, null, null, 5G, 3)
        service.tryMatch(listing(item, seller, 2.25G))

        then:
        orderRepo.findById(order.id).get().quantity == 1
        row(buyer, order.id).spent == 3.35G

        when: 'the first purchase is refunded'
        def wallet = walletRepo.findByUsername("steam_${buyer.steamId64}".toString())
        def bought = txRepo.findByWalletIdOrderByCreatedAtDesc(wallet.id).find { it.type == 'PURCHASE' && it.amount == 1.10G }
        txRepo.save(new Transaction(walletId: wallet.id, type: 'REFUND', status: 'COMPLETED', amount: 1.10G, listingId: bought.listingId))

        then:
        row(buyer, order.id).spent == 2.25G
    }

    def "an order that bought before purchases were noted does not claim a figure"() {
        given:
        def buyer = user()
        def old = orderRepo.save(new BuyOrder(buyerUserId: buyer.id, maxPrice: 5G, quantity: 0, originalQuantity: 2, status: 'FILLED'))
        def open = orderRepo.save(new BuyOrder(buyerUserId: buyer.id, maxPrice: 5G, quantity: 2, originalQuantity: 2))

        expect:
        row(buyer, old.id).spent == null
        row(buyer, open.id).spent == null
    }
}

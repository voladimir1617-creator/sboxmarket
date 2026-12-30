package com.sboxmarket

import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

/**
 * A buy order on an empty wallet was passed over in silence: a copy at its
 * price came and went and the buyer was told nothing. One bell, not one per
 * price change.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:order-no-money;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
    'spring.jpa.properties.hibernate.generate_statistics=true'
])
@ActiveProfiles("test")
class BuyOrderNoMoneyDbSpec extends Specification {

    @Autowired BuyOrderService buyOrderService
    @Autowired BidService bidService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BuyOrderRepository orderRepo
    @Autowired NotificationRepository notificationRepo
    @Autowired ListingService listingService
    @Autowired org.hibernate.SessionFactory sessions

    static final AtomicLong SEQ = new AtomicLong(1)

    private SteamUser user(BigDecimal balance, boolean frozen = false) {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656118' + String.valueOf(n).padLeft(10, '0'),
            displayName: "n-${n}", role: 'USER', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD', frozen: frozen))
        u
    }
    private Item item() {
        itemRepo.save(new Item(name: "Short ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
    }
    private Listing row(SteamUser seller, Item item, BigDecimal price, Map m = [:]) {
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'] + m))
    }
    private BuyOrder order(SteamUser u, Item item, BigDecimal max) {
        orderRepo.save(new BuyOrder(buyerUserId: u.id, buyerName: u.displayName, itemId: item.id, itemName: item.name,
            maxPrice: max, quantity: 1, originalQuantity: 1))
    }
    private List<Notification> bells(SteamUser u) {
        notificationRepo.findForUser(u.id, PageRequest.of(0, 100)).findAll { it.kind == BuyOrderService.NO_MONEY_KIND }
    }

    def "a match passed over for lack of money rings once, with what was missing"() {
        given:
        def (seller, buyer, it) = [user(0G), user(1.25G), item()]
        def o = order(buyer, it, 5.00G)

        when: 'one copy arrives and then moves its price again and again'
        def l = row(seller, it, 4.75G)
        5.times { buyOrderService.tryMatch(l) }

        then:
        def b = bells(buyer)
        b.size() == 1
        b[0].refId == o.id
        b[0].path == '/buy-orders'
        b[0].title.contains(it.name)
        b[0].body.contains('$4.75') && b[0].body.contains('$3.50 short')
        orderRepo.findById(o.id).get().status == 'ACTIVE'
        listingRepo.findById(l.id).get().status == 'ACTIVE'
    }

    def "many orders of one buyer ring once between them"() {
        given:
        def (seller, buyer) = [user(0G), user(0G)]
        def items = (1..4).collect { item() }
        items.each { order(buyer, it, 5G) }

        when:
        items.each { buyOrderService.tryMatch(row(seller, it, 4G)) }

        then:
        bells(buyer).size() == 1
    }

    def "an order that was already named rings again only after it was changed"() {
        given: 'the bell for it is older than a day'
        def (seller, buyer, it) = [user(0G), user(0G), item()]
        def o = order(buyer, it, 5G)
        def l = row(seller, it, 4G)
        buyOrderService.tryMatch(l)
        def b = bells(buyer)[0]
        b.createdAt = System.currentTimeMillis() - 26L * 3_600_000L
        notificationRepo.save(b)
        o = orderRepo.findById(o.id).get()
        o.updatedAt = b.createdAt - 1000L
        orderRepo.save(o)

        when:
        buyOrderService.tryMatch(l)

        then:
        bells(buyer).size() == 1

        when: 'raised since'
        o = orderRepo.findById(o.id).get()
        o.updatedAt = System.currentTimeMillis()
        orderRepo.save(o)
        buyOrderService.tryMatch(l)

        then:
        bells(buyer).size() == 2
    }

    /** SQL statements one price change of all these copies takes. */
    private long statements(SteamUser seller, List<Listing> copies) {
        sessions.statistics.clear()
        listingService.bulkAdjustPrices(seller.id, -1G, copies*.id)
        sessions.statistics.prepareStatementCount
    }

    def "a price change of many copies costs no more once the buyers without money were told"() {
        given: "a shelf nobody ordered, and one that buyers without money wait for, two of them tied up in a bid"
        def (seller, a, b) = [user(0G), item(), item()]
        def (quiet, wanted) = [a, b].collect { i -> (1..10).collect { row(seller, i, 4G) } }
        def buyers = (1..8).collect { user(0G) } + (1..2).collect { user(20G) }
        buyers.takeRight(2).each {
            def auction = row(seller, item(), 5G, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])
            bidService.placeBid(it.id, 'b', auction.id, 18G)
        }
        def orders = buyers.collect { order(it, b, 5G) }
        long plain = statements(seller, quiet)

        when: "first time"
        long first = statements(seller, wanted)

        then: "each heard once, not looked at again for every copy"
        buyers.every { bells(it).size() == 1 }

        when: "the orders were edited since, so only today's notice keeps them quiet"
        orders.each { def o = orderRepo.findById(it.id).get(); o.updatedAt = System.currentTimeMillis() + 1000L; orderRepo.save(o) }
        long again = statements(seller, wanted)
        println "[price change statements] plain=$plain first=$first again=$again"

        then:
        buyers.every { bells(it).size() == 1 }
        // Per copy: who was told, and for the two with a bid what the matcher itself reads.
        again - plain <= wanted.size() * 14
        first - again <= buyers.size() * 14
    }

    def "when another order buys, only those ahead of it are told"() {
        given:
        def (seller, ahead, winner, behind, it) = [user(0G), user(0G), user(50G), user(0G), item()]
        order(ahead, it, 6G)
        order(winner, it, 5G)
        order(behind, it, 4.50G)

        when:
        def l = row(seller, it, 4G)
        buyOrderService.tryMatch(l)

        then:
        listingRepo.findById(l.id).get().status != 'ACTIVE'
        bells(ahead).size() == 1
        bells(winner).empty
        bells(behind).empty
    }

    def "money held for an auction counts as missing, and nobody else is told"() {
        given:
        def (seller, tied, frozen, low, it) = [user(0G), user(20G), user(0G, true), user(0G), item()]
        def auction = row(seller, item(), 5G, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])
        bidService.placeBid(tied.id, 'b', auction.id, 18G)
        order(tied, it, 5G)
        order(frozen, it, 5G)
        order(low, it, 3G)
        order(seller, it, 5G)

        when:
        buyOrderService.tryMatch(row(seller, it, 4G))

        then:
        bells(tied)*.body.every { it.contains('$2.00 short') }
        bells(tied).size() == 1
        [frozen, low, seller].every { bells(it).empty }
    }
}

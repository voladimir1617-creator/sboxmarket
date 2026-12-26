package com.sboxmarket

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.BuyOrderService
import com.sboxmarket.service.TradeProtectionService
import com.sboxmarket.service.TradeService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors

/**
 * What a buy order bought and what the order says it bought are one fact. A
 * connection lost after the purchase is played here by a caller's transaction
 * that never commits: everything the purchase left to it is gone.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:order-durable;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class BuyOrderDurableFillDbSpec extends Specification {

    @Autowired BuyOrderService service
    @Autowired TradeProtectionService protectionService
    @Autowired TradeService tradeService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BuyOrderRepository orderRepo
    @Autowired TransactionRepository txRepo
    @Autowired TradeRepository tradeRepo
    @Autowired NotificationRepository notificationRepo
    @Autowired PlatformTransactionManager txm

    private static int seq = 1

    private SteamUser user(BigDecimal balance = 100G) {
        def n = seq++
        def u = userRepo.save(new SteamUser(steamId64: '7656116' + String.valueOf(n).padLeft(10, '0'), displayName: "d${n}".toString(),
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Item item() {
        itemRepo.save(new Item(name: "Durable ${seq++}".toString(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 1G, isListed: true, iconEmoji: 'H'))
    }
    private Listing listing(Item item, SteamUser seller, BigDecimal price) {
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'))
    }
    private BuyOrder standing(SteamUser buyer, Item item, Map extra = [:]) {
        orderRepo.save(new BuyOrder([buyerUserId: buyer.id, itemId: item.id, maxPrice: 5G, quantity: 1, originalQuantity: 1] + extra))
    }
    private List<Transaction> bought(SteamUser u) { txRepo.findByWalletIdOrderByCreatedAtDesc(wallet(u).id).findAll { it.type == 'PURCHASE' } }

    /** Runs the work in a caller's transaction whose connection is then lost. */
    private void lost(Closure work) {
        new TransactionTemplate(txm).executeWithoutResult { s -> work(); s.setRollbackOnly() }
    }

    def "an order that paid is counted down even when the caller's connection is lost"() {
        given:
        def buyer = user()
        def seller = user()
        def it1 = item()
        def order = standing(buyer, it1)
        def first = listing(it1, seller, 2G)

        when:
        lost { service.tryMatch(first) }

        then:
        listingRepo.findById(first.id).get().status == 'SOLD'
        with(orderRepo.findById(order.id).get()) { quantity == 0; status == 'FILLED' }

        when: 'the next copy comes up for sale'
        def second = listing(it1, seller, 2G)
        service.tryMatch(second)

        then: 'a one-copy order buys one copy'
        listingRepo.findById(second.id).get().status == 'ACTIVE'
        bought(buyer).size() == 1
        wallet(buyer).balance == 98G
    }

    def "an edited order keeps its counts right when a connection is lost after each fill"() {
        given: 'one of four was bought before purchases were noted on the wallet row'
        def buyer = user()
        def seller = user()
        def it1 = item()
        def order = standing(buyer, it1, [quantity: 3, originalQuantity: 4])
        def copies = (1..3).collect { listing(it1, seller, 2G) }

        when: 'one more fill, a cut from two left to one, and another fill'
        lost { service.tryMatch(copies[0]) }
        service.update(buyer.id, order.id, null, 1)
        lost { service.tryMatch(copies[1]) }
        service.tryMatch(copies[2])

        then: 'three in all, two of them noted'
        with(orderRepo.findById(order.id).get()) { quantity == 0; originalQuantity == 3; status == 'FILLED' }
        bought(buyer).size() == 2
    }

    def "a purchase that fails leaves the order as it was"() {
        given:
        def buyer = user()
        def seller = user()
        def it1 = item()
        def order = standing(buyer, it1)
        def gone = listing(it1, seller, 2G)
        def stale = listingRepo.findById(gone.id).get()
        listingRepo.save(gone.tap { status = 'CANCELLED' })

        when:
        service.tryMatch(stale)

        then:
        with(orderRepo.findById(order.id).get()) { quantity == 1; status == 'ACTIVE' }
        wallet(buyer).balance == 100G
    }

    def "a new order is on file before it buys anything"() {
        given:
        def buyer = user()
        def it1 = item()
        listing(it1, user(), 2G)

        when:
        Long id = null
        lost { id = service.create(buyer.id, 'b', it1.id, null, null, 5G, 2).id }

        then: 'the buyer paid for one copy and has the order that says so'
        bought(buyer)*.stripeReference == ["buy-order:${id}".toString()]
        with(orderRepo.findById(id).get()) { quantity == 1; originalQuantity == 2; status == 'ACTIVE' }
    }

    def "placing, raising and resuming an order all answer with what it bought"() {
        given:
        def buyer = user()
        def seller = user()
        def it1 = item()
        listing(it1, seller, 2G)

        expect:
        def o = service.create(buyer.id, 'b', it1.id, null, null, 3G, 3)
        o.quantity == 2

        and:
        listing(it1, seller, 4G)
        service.update(buyer.id, o.id, 4G, null).quantity == 1

        and:
        service.pause(buyer.id, o.id)
        listing(it1, seller, 3G)
        with(service.resume(buyer.id, o.id)) { quantity == 0; status == 'FILLED' }
        bought(buyer).size() == 3
    }

    def "parallel requests can't open more orders than the cap"() {
        given: 'room for one more, and one paused order that wants it too'
        def buyer = user()
        def it1 = item()
        orderRepo.saveAll((1..(BuyOrderService.MAX_ACTIVE_ORDERS_PER_BUYER - 1)).collect {
            new BuyOrder(buyerUserId: buyer.id, itemId: it1.id, maxPrice: 1G)
        })
        def paused = standing(buyer, it1, [status: 'PAUSED'])
        def go = new CountDownLatch(1)
        def pool = Executors.newFixedThreadPool(8)

        when:
        def all = (1..8).collect { n ->
            pool.submit({
                go.await()
                try {
                    n == 8 ? service.resume(buyer.id, paused.id) : service.create(buyer.id, 'b', it1.id, null, null, 1G, 1)
                    'ok'
                } catch (BadRequestException e) { e.code }
            } as Callable)
        }
        go.countDown()
        def answers = all*.get()

        then:
        answers.count { it == 'ok' } == 1
        answers.count { it == 'BUY_ORDER_CAP' } == 7
        orderRepo.countActiveByBuyer(buyer.id) == BuyOrderService.MAX_ACTIVE_ORDERS_PER_BUYER

        cleanup:
        pool.shutdownNow()
    }

    def "a wallet hold does not undo a fill or a cancel that came first"() {
        given: 'the matcher read the order, then the buyer cancelled it'
        def buyer = user()
        def it1 = item()
        def order = standing(buyer, it1)
        walletRepo.save(wallet(buyer).tap { frozen = true })
        def copy = listing(it1, user(), 2G)
        def stale = orderRepo.findById(order.id).get()
        service.cancel(buyer.id, order.id)

        when:
        // the bean itself: a private method called on its proxy sees no fields
        org.springframework.test.util.AopTestUtils.getUltimateTargetObject(service).expireOrderWithHold(stale, 'BUY_ORDER_EXPIRED', 'paused', 'frozen')

        then:
        orderRepo.findById(order.id).get().status == 'CANCELLED'
        !notificationRepo.findAll().any { it.userId == buyer.id && it.kind == 'BUY_ORDER_EXPIRED' }

        when: 'one still open is expired, and says so'
        def open = standing(buyer, it1)
        service.tryMatch(copy)

        then:
        orderRepo.findById(open.id).get().status == 'EXPIRED'
        notificationRepo.findAll().any { it.userId == buyer.id && it.kind == 'BUY_ORDER_EXPIRED' }
    }

    private Map protectedFill() {
        def buyer = user()
        def it1 = item()
        listing(it1, user(), 4G)
        def order = service.create(buyer.id, 'b', it1.id, null, null, 5G, 1)
        def trade = tradeRepo.findAll().find { it.buyerUserId == buyer.id }
        protectionService.enable(buyer.id, trade.id)
        [buyer: buyer, order: order, trade: trade]
    }
    private BigDecimal spent(Map f) { service.spentByOrder(f.buyer.id, [orderRepo.findById(f.order.id).get()])[f.order.id] }

    def "a protection fee does not hide the refund of a cancelled fill"() {
        given:
        def f = protectedFill()

        expect: 'the fee is not part of what the order spent'
        spent(f) == 4G

        when:
        tradeService.cancel(f.trade.sellerUserId, f.trade.id, 'x')

        then:
        spent(f) == 0G
    }

    def "a paid claim counts as a refund until staff take it back"() {
        given:
        def f = protectedFill()

        when:
        protectionService.autoClaim(f.trade.id, 'not received')

        then:
        spent(f) == 0G

        when: 'only 3.00 of the 4.00 is still there to take back'
        walletRepo.save(wallet(f.buyer).tap { balance = 3G })
        protectionService.reverseClaim(f.trade.id, 'delivered')

        then:
        spent(f) == 3G
        wallet(f.buyer).balance == 0G
    }
}

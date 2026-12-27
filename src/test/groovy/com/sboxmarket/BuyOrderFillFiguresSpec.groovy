package com.sboxmarket

import com.sboxmarket.model.BuyOrder
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.BuyOrderRepository
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.BuyOrderService
import com.sboxmarket.service.NotificationService
import com.sboxmarket.service.PurchaseService
import com.sboxmarket.service.TextSanitizer
import com.sboxmarket.service.TradeService
import com.sboxmarket.service.security.BanGuard
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionStatus
import org.springframework.transaction.TransactionSystemException
import spock.lang.Specification

/** What a buy order says it paid when the connection drops while a fill commits. */
class BuyOrderFillFiguresSpec extends Specification {

    BuyOrderRepository orders = Mock()
    ListingRepository listings = Mock()
    WalletRepository wallets = Mock()
    SteamUserRepository users = Mock()
    NotificationService bells = Mock()
    PurchaseService purchases = Mock()
    int commits = 0
    int dropAt = 0
    PlatformTransactionManager tm = Stub() {
        getTransaction(_) >> Stub(TransactionStatus)
        commit(_) >> { if (++commits == dropAt) throw new TransactionSystemException('connection lost') }
    }
    TradeService trades = Mock()
    TransactionRepository wallet = Mock()
    BuyOrderService service = new BuyOrderService(buyOrderRepository: orders, itemRepository: Mock(ItemRepository),
        walletRepository: wallets, steamUserRepository: users, notificationService: bells, listingRepository: listings,
        textSanitizer: Mock(TextSanitizer), purchaseService: purchases, banGuard: Mock(BanGuard), transactionManager: tm, tradeService: trades,
        transactionRepository: wallet)

    BuyOrder order = new BuyOrder(id: 7L, buyerUserId: 1L, itemId: 3L, maxPrice: 8.00G, quantity: 3, originalQuantity: 3)
    List<Listing> copies = [listing(10L, 7.42G), listing(11L, 7.50G)]

    private Listing listing(Long id, BigDecimal price) {
        new Listing(id: id, item: new Item(id: 3L, name: 'Wizard Hat'), price: price, sellerUserId: 99L,
            status: 'ACTIVE', listingType: 'BUY_NOW')
    }

    def setup() {
        orders.findById(7L) >> { Optional.of(new BuyOrder(id: 7L, buyerUserId: 1L, itemId: 3L, maxPrice: 8.00G, quantity: 3, originalQuantity: 3)) }
        listings.findMatchingForBuyOrder(*_) >> copies
        users.findById(1L) >> Optional.of(new SteamUser(id: 1L, steamId64: '1'))
        wallets.findByUsername(_) >> new Wallet(id: 5L, balance: 100G)
        // The first copy was repriced after the list was read.
        purchases.buy(5L, 1L, 10L, _) >> [transactionId: 70L, listing: listing(10L, 7.72G)]
        purchases.buy(5L, 1L, 11L, _) >> [transactionId: 71L, listing: listing(11L, 7.50G)]
    }

    def "a fill that went through behind a dropped connection is counted and rings once"() {
        given:
        dropAt = 1
        wallet.existsById(70L) >> true

        when:
        service.tryFillFromExisting(order)

        then:
        order.boughtNow == 2
        order.paidNow == 15.22G
        1 * bells.push(1L, 'BUY_ORDER_FILLED', _, 'Paid $7.72 (cap $8.00)', 10L, _)
        1 * bells.push(1L, 'BUY_ORDER_FILLED', _, 'Paid $7.50 (cap $8.00)', 11L, _)

        and: "the seller's own bell died with the commit of the first copy only"
        1 * trades.ringSaleAgain(10L)
        0 * trades.ringSaleAgain(11L)
    }

    def "a fill whose end can't be read leaves the total out instead of too low"() {
        given:
        dropAt = 1
        listings.findByIdForUpdate(10L) >> { throw new TransactionSystemException('still down') }

        when:
        service.tryFillFromExisting(order)

        then:
        order.boughtNow == null
        order.paidNow == null
        0 * bells.push(_, _, _, _, 10L, _)
        0 * trades.ringSaleAgain(10L)
    }

    def "a copy the same buyer bought by hand meanwhile is not this order's fill"() {
        given:
        dropAt = 1
        def theirs = new Listing(id: 10L, status: 'SOLD', buyerUserId: 1L)
        listings.findById(10L) >> Optional.of(theirs)
        listings.findByIdForUpdate(10L) >> theirs
        wallet.existsById(70L) >> false

        when:
        service.tryFillFromExisting(order)

        then:
        0 * bells.push(_, _, _, _, 10L, _)
        0 * trades.ringSaleAgain(10L)
        1 * bells.push(1L, 'BUY_ORDER_FILLED', _, 'Paid $7.50 (cap $8.00)', 11L, _)
    }
}

package com.sboxmarket

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification
import spock.lang.Unroll

import java.util.concurrent.atomic.AtomicLong

/**
 * Where money, items and messages end up when a flow ends badly: an account
 * deleted with open business, a release while the bot still has the skin, an
 * auction whose winner cannot pay. Real services and database; the Steam
 * sidecar is a stub.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:flow-end-states;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class FlowEndStatesDbSpec extends Specification {

    @Autowired SteamEscrowService escrow
    @Autowired AdminService adminService
    @Autowired BidService bidService
    @Autowired BuyOrderService buyOrderService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired EscrowedItemRepository custodyRepo
    @Autowired OfferRepository offerRepo
    @Autowired BidRepository bidRepo
    @Autowired BuyOrderRepository buyOrderRepo
    @Autowired NotificationRepository notificationRepo
    @Autowired JdbcTemplate jdbc

    static final AtomicLong SEQ = new AtomicLong(1)

    SteamTradeBotService realBot
    List<Map> botItems = []

    def setup() {
        realBot = escrow.steamTradeBotService
        escrow.steamTradeBotService = Stub(SteamTradeBotService) {
            isEnabled() >> true
            getOfferStatus(_) >> { new SteamBotResult(ok: true, status: 'accepted', raw: [ok: true, status: 'accepted']) }
            fetchBotInventory(*_) >> { new SteamBotResult(ok: true, raw: [items: botItems]) }
        }
    }

    def cleanup() { escrow.steamTradeBotService = realBot }

    private SteamUser person(BigDecimal balance = 100G, String role = 'USER') {
        def account = 920_000_000L + SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: String.valueOf(76561197960265728L + account),
            displayName: "f${account}", role: role,
            tradeUrl: "https://steamcommunity.com/tradeoffer/new/?partner=${account}&token=abcdefgh"))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }

    private BigDecimal balance(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}").balance }

    private Listing listing(SteamUser seller, Map extra = [:]) {
        def item = itemRepo.save(new Item(name: "Flow ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 50G, isListed: true, iconEmoji: 'x'))
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: 'f', price: 50G,
            status: 'ACTIVE', listingType: 'BUY_NOW', rarityScore: 0G] + extra))
    }

    private EscrowedItem custody(Listing l, String state, Map extra = [:]) {
        def n = SEQ.getAndIncrement()
        custodyRepo.save(new EscrowedItem([listingId: l.id, sellerUserId: l.sellerUserId, assetId: "a${n}",
            heldAssetId: "h${n}", marketHashName: l.item.name, custodyState: state] + extra))
    }

    private Bid bid(Listing l, SteamUser u, BigDecimal amount, String status) {
        bidRepo.save(new Bid(listingId: l.id, bidderUserId: u.id, bidderName: 'b', amount: amount, status: status))
    }

    private Offer offer(Listing l, SteamUser buyer) {
        offerRepo.save(new Offer(listingId: l.id, itemId: l.item.id, itemName: l.item.name, buyerUserId: buyer.id,
            buyerName: 'b', sellerUserId: l.sellerUserId, amount: 40G, askingPrice: 50G, status: 'PENDING'))
    }

    private void askDeletion(SteamUser u) {
        jdbc.update('UPDATE steam_users SET deletion_requested_at = ? WHERE id = ?', System.currentTimeMillis(), u.id)
    }

    private List<Notification> told(SteamUser u, String kind) {
        notificationRepo.findForUser(u.id, PageRequest.of(0, 50)).findAll { it.kind == kind }
    }

    @Unroll
    def "an account is not deleted while its skin is #state: the trade URL is the only way back"() {
        given:
        def admin = person(0G, 'ADMIN')
        def seller = person()
        custody(listing(seller, [status: state == 'PENDING_DEPOSIT' ? 'PENDING_ESCROW' : 'CANCELLED']), state,
            [returnRequestedAt: state == 'RETURNED' ? System.currentTimeMillis() : null])
        askDeletion(seller)

        when:
        adminService.finalizeDeletion(admin.id, seller.id)

        then:
        def e = thrown(BadRequestException)
        e.code == 'ITEMS_IN_CUSTODY'
        e.message.length() <= 140 // longer is cut to a generic line for the admin
        userRepo.findById(seller.id).get().tradeUrl != null

        where:
        state << ['PENDING_DEPOSIT', 'IN_ESCROW_HOLD', 'IN_TRADE_PROTECTION', 'IN_CUSTODY', 'RETURNED']
    }

    def "deleting an account closes its offers and auctions, and tells the other side once"() {
        given:
        def admin = person(0G, 'ADMIN')
        def seller = person(0G)
        def (offerer, leader, trailer, otherSeller) = (1..4).collect { person() }
        // finished custody does not block
        custody(listing(seller, [status: 'SOLD']), 'DELIVERED')
        custody(listing(seller, [status: 'CANCELLED']), 'RETURNED', [returnConfirmedAt: 1L, returnRequestedAt: 1L])
        def fixed = listing(seller)
        def auction = listing(seller, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L,
                                       currentBid: 60G, currentBidderId: leader.id])
        def incoming = offer(fixed, offerer)
        def outgoing = offer(listing(otherSeller), seller)
        def top = bid(auction, leader, 60G, 'WINNING')
        def low = bid(auction, trailer, 55G, 'OUTBID')
        askDeletion(seller)

        when:
        adminService.finalizeDeletion(admin.id, seller.id)

        then:
        listingRepo.findById(auction.id).get().status == 'CANCELLED'
        [incoming, outgoing].every { offerRepo.findById(it.id).get().status == 'CANCELLED' }
        [top, low].every { bidRepo.findById(it.id).get().status == 'CANCELLED' }
        told(offerer, 'OFFER_REJECTED').size() == 1
        told(otherSeller, 'OFFER_REJECTED').size() == 1
        told(leader, 'AUCTION_CANCELLED').size() == 1
        told(trailer, 'AUCTION_CANCELLED').size() == 1
    }

    def "an account with money in its wallet or a withdrawal on its way cannot be deleted"() {
        given:
        def admin = person(0G, 'ADMIN')
        def rich = person(12.5G)
        def waiting = person(0G)
        def walletId = walletRepo.findByUsername("steam_${waiting.steamId64}").id
        txRepo.save(new Transaction(walletId: walletId, type: 'WITHDRAW', status: 'PENDING', amount: 20G, currency: 'USD'))
        txRepo.save(new Transaction(walletId: walletId, type: 'WITHDRAW', status: 'COMPLETED', amount: 5G, currency: 'USD'))
        [rich, waiting].each { askDeletion(it) }

        expect: 'the staff list shows the withdrawal still open'
        adminService.listDeletionRequests().find { it.id == waiting.id }.pendingWithdrawals == 1L

        when:
        adminService.finalizeDeletion(admin.id, rich.id)
        then:
        def e = thrown(BadRequestException)
        e.code == 'WALLET_NOT_EMPTY'
        e.message.contains('$12.50')
        balance(rich) == 12.5G
        !userRepo.findById(rich.id).get().banned

        when:
        adminService.finalizeDeletion(admin.id, waiting.id)
        then:
        def e2 = thrown(BadRequestException)
        e2.code == 'PENDING_WITHDRAWAL'
    }

    def "staff cannot pay the seller while the bot still holds the skin and has sent no offer"() {
        given:
        def admin = person(0G, 'ADMIN')
        def (seller, buyer) = [person(0G), person()]
        def l = listing(seller, [status: 'SOLD', buyerUserId: buyer.id])
        custody(l, 'IN_CUSTODY')
        def t = tradeRepo.save(new Trade(listingId: l.id, itemId: l.item.id, itemName: l.item.name,
            buyerUserId: buyer.id, sellerUserId: seller.id, price: 50G, state: 'DISPUTED'))

        when:
        adminService.forceReleaseTrade(admin.id, t.id, 'mistake')

        then:
        def e = thrown(BadRequestException)
        e.code == 'BOT_OFFER_NOT_ACCEPTED'
        balance(seller) == 0G
        tradeRepo.findById(t.id).get().state == 'DISPUTED'
    }

    def "an auction nobody left can pay for tells every other bidder once"() {
        given:
        def (seller, winner, other) = [person(0G), person(1G), person(5G)]
        def a = listing(seller, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() - 1000L,
                                 currentBid: 60G, currentBidderId: winner.id, bidCount: 3])
        bid(a, other, 40G, 'OUTBID')
        bid(a, other, 55G, 'OUTBID')
        bid(a, winner, 60G, 'WINNING')

        when:
        bidService.sweepExpired()

        then:
        tradeRepo.findByListingId(a.id) == null
        balance(other) == 5G
        balance(winner) == 1G
        told(other, 'AUCTION_LOST')*.title == ["Auction closed without a sale · ${a.item.name}".toString()]
        told(winner, 'AUCTION_LOST').size() == 1
    }

    def "a deposit a buy order takes at once is a sale, not 'now live'"() {
        given:
        def (seller, buyer) = [person(0G), person()]
        def l = listing(seller, [status: 'PENDING_ESCROW', price: 20G])
        def row = custody(l, 'PENDING_DEPOSIT', [heldAssetId: null, depositOfferId: "d${l.id}".toString()])
        botItems = [[assetId: row.assetId, marketHashName: l.item.name, tradable: true]]
        buyOrderRepo.save(new BuyOrder(buyerUserId: buyer.id, buyerName: 'b', itemId: l.item.id,
            itemName: l.item.name, maxPrice: 25G))
        // Trade Protection already over
        escrow.pollDeposits()
        jdbc.update("UPDATE escrowed_items SET protected_until = 1 WHERE id = ? AND custody_state = 'IN_TRADE_PROTECTION'", row.id)
        escrow.releaseTradeProtection()

        expect:
        listingRepo.findById(l.id).get().status == 'SOLD'
        balance(buyer) == 80G
        !notificationRepo.findForUser(seller.id, PageRequest.of(0, 50)).any { it.body?.contains('listing is now live') }
    }

    def "a different skin arriving does not put the listing on sale"() {
        given:
        def seller = person(0G)
        def l = listing(seller, [status: 'PENDING_ESCROW'])
        def row = custody(l, 'PENDING_DEPOSIT', [heldAssetId: null, depositOfferId: "d${l.id}".toString()])
        botItems = [[assetId: 'other-1', marketHashName: 'Something Else', tradable: true]]

        when:
        escrow.pollDeposits()

        then:
        listingRepo.findById(l.id).get().status == 'PENDING_ESCROW'
        custodyRepo.findById(row.id).get().heldAssetId == null
    }

    def "a buy order idle for 30 days expires once, tells its owner once and no longer buys"() {
        given:
        def buyer = person()
        def l = listing(person(0G), [price: 20G])
        def (old, fresh) = (1..2).collect {
            buyOrderRepo.save(new BuyOrder(buyerUserId: buyer.id, buyerName: 'b', itemId: l.item.id,
                itemName: l.item.name, maxPrice: 25G))
        }
        jdbc.update('UPDATE buy_orders SET updated_at = ? WHERE id = ?', System.currentTimeMillis() - 31L * 86_400_000L, old.id)

        when:
        2.times { buyOrderService.sweepStaleBuyOrders() }

        then:
        buyOrderRepo.findById(old.id).get().status == 'EXPIRED'
        buyOrderRepo.findById(fresh.id).get().status == 'ACTIVE'
        told(buyer, 'BUY_ORDER_EXPIRED').size() == 1

        when:
        jdbc.update("UPDATE buy_orders SET status = 'CANCELLED' WHERE id = ?", fresh.id)
        buyOrderService.tryMatch(l)

        then:
        balance(buyer) == 100G
        listingRepo.findById(l.id).get().status == 'ACTIVE'
    }

    @Unroll
    def "a staff wallet change of #amount is titled #shown"() {
        given:
        def admin = person(0G, 'ADMIN')
        def u = person()

        when:
        adminService.creditWallet(admin.id, u.id, amount, 'checked by support')

        then:
        told(u, kind)*.title == ["Wallet adjusted by staff · ${shown}".toString()]

        where:
        amount  | kind           | shown
        25.00G  | 'ADMIN_CREDIT' | '+$25.00'
        -25.00G | 'ADMIN_DEBIT'  | '-$25.00'
    }
}

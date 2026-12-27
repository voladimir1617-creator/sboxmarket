package com.sboxmarket

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.InsufficientBalanceException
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
 * Money that is in the wallet but not free: sale proceeds Steam can still
 * reverse, and money backing an auction the user is winning. Real services
 * and database.
 */
@SpringBootTest(properties = [
    'wallet.new-withdrawal-rules=true',
    'spring.datasource.url=jdbc:h2:mem:promised-money;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class PromisedMoneyDbSpec extends Specification {

    @Autowired BidService bidService
    @Autowired PurchaseService purchaseService
    @Autowired OfferService offerService
    @Autowired BuyOrderService buyOrderService
    @Autowired TradeService tradeService
    @Autowired StripeService stripeService
    @Autowired SellerPayoutService sellerPayoutService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired BidRepository bidRepo
    @Autowired TransactionRepository txRepo
    @Autowired NotificationRepository notificationRepo

    static final AtomicLong SEQ = new AtomicLong(1)
    static final long DAY_MS = 24L * 60L * 60L * 1000L

    private SteamUser user(BigDecimal balance = 100G, String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'),
            displayName: "p-${n}", role: role, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private void setBalance(SteamUser u, BigDecimal b) { def w = wallet(u); w.balance = b; walletRepo.save(w) }
    private Listing row(SteamUser seller, BigDecimal price, Map m = [:]) {
        def item = itemRepo.save(new Item(name: "Promised ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'] + m))
    }
    private Listing auction(SteamUser seller, BigDecimal price) {
        row(seller, price, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])
    }
    private Listing fresh(Listing l) { listingRepo.findById(l.id).get() }
    private void end(Listing l) {
        def x = fresh(l); x.expiresAt = System.currentTimeMillis() - 1000L; listingRepo.save(x)
        bidService.sweepExpired()
    }
    private List bells(SteamUser u, String kind) {
        notificationRepo.findForUser(u.id, PageRequest.of(0, 100)).findAll { it.kind == kind }
    }

    // ── money behind a leading bid ──────────────────────────────────────

    def "the first refusal already asks for the money held on bids"() {
        given: 'too little even before the hold'
        def (seller, bidder) = [user(0G), user(30G)]
        bidService.placeBid(bidder.id, 'b', auction(seller, 5G).id, 20G)

        when:
        purchaseService.buy(wallet(bidder).id, bidder.id, row(seller, 50G).id)

        then: 'missing is 50 - (30 - 20), not 50 - 30 and the rest at the next try'
        def e = thrown(InsufficientBalanceException)
        e.required - e.available == 40G
        e.onBids == 20G
    }

    def "the wallet page is given the same shortfall as the refusal when bids are past the balance"() {
        given:
        def (seller, bidder) = [user(0G), user(100G)]
        bidService.placeBid(bidder.id, 'b', auction(seller, 5G).id, 60G)
        setBalance(bidder, 10G)

        when:
        def hold = stripeService.withdrawalHoldSummary(wallet(bidder))

        then:
        hold.onBids == 10G
        hold.onBidsOver == 50G
    }

    def "money backing a leading bid can't be spent, and is free again once outbid"() {
        given:
        def (seller, bidder, rival) = [user(0G), user(100G), user(500G)]
        def a = auction(seller, 10G)
        def shop = row(seller, 50G)
        bidService.placeBid(bidder.id, 'b', a.id, 80G)

        when: 'a purchase needs the promised money'
        purchaseService.buy(wallet(bidder).id, bidder.id, shop.id)

        then:
        def e = thrown(InsufficientBalanceException)
        e.available == 20G
        e.onBids == 80G
        wallet(bidder).balance == 100G
        fresh(shop).status == 'ACTIVE'

        when: 'so does a withdrawal'
        stripeService.assertBidsAllowWithdrawal(wallet(bidder), 50G)

        then:
        def w = thrown(BadRequestException)
        w.code == 'WITHDRAW_BID_HOLD'
        wallet(bidder).balance == 100G

        when: 'the rest is still usable'
        purchaseService.buy(wallet(bidder).id, bidder.id, row(seller, 20G).id)

        then:
        wallet(bidder).balance == 80G

        when: 'being outbid frees it'
        bidService.placeBid(rival.id, 'r', a.id, 90G)
        purchaseService.buy(wallet(bidder).id, bidder.id, shop.id)

        then:
        wallet(bidder).balance == 30G
    }

    def "a seller accepting an offer can't take money promised to an auction"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def l = row(seller, 60G)
        def offer = offerService.makeOffer(buyer.id, 'b', l.id, 50G)
        bidService.placeBid(buyer.id, 'b', auction(seller, 10G).id, 80G)

        when:
        offerService.acceptOffer(seller.id, offer.id)

        then:
        thrown(InsufficientBalanceException)
        wallet(buyer).balance == 100G
        fresh(l).status == 'ACTIVE'
    }

    // ── a winner who can't pay ──────────────────────────────────────────

    def "when the winner can't pay, the best bidder who can gets it at their own bid"() {
        given:
        def (seller, low, broke, winner) = [user(0G), user(100G), user(100G), user(100G)]
        def a = auction(seller, 10G)
        bidService.placeBid(low.id, 'l', a.id, 20G)
        bidService.placeBid(broke.id, 'k', a.id, 40G)
        bidService.placeBid(winner.id, 'w', a.id, 60G)
        def w = wallet(winner); w.frozen = true; walletRepo.save(w)
        setBalance(broke, 5G)

        when:
        end(a)

        then: 'the second bidder is short too, so the third takes it'
        def t = tradeRepo.findByListingId(a.id)
        t.buyerUserId == low.id
        t.price == 20G
        wallet(low).balance == 80G
        wallet(winner).balance == 100G
        wallet(broke).balance == 5G
        bidRepo.findByListing(a.id).find { it.bidderUserId == low.id }.status == 'WON'
        bidRepo.findByListing(a.id).findAll { it.bidderUserId != low.id }*.status.unique() == ['LOST']
        bells(winner, 'AUCTION_LOST').size() == 1
        bells(broke, 'AUCTION_LOST').size() == 1
    }

    // ── fresh sale money ────────────────────────────────────────────────

    def "sale money can be spent at once and withdrawn only after the hold"() {
        given:
        def (seller, buyer) = [user(10G), user(100G)]
        def l = row(seller, 50G)
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
        def t = tradeRepo.findByListingId(l.id)
        tradeService.adminRelease(user(0G, 'ADMIN').id, t.id, 'test')

        expect: 'the seller is credited 49 (2% fee) on top of 10'
        wallet(seller).balance == 59G
        with(stripeService.withdrawalHoldSummary(wallet(seller))) {
            it.withdrawable == 10G
            it.held == 49G
            it.nextFreeAt > System.currentTimeMillis() + 7L * PromisedMoneyDbSpec.DAY_MS
        }
        with(sellerPayoutService.summary(seller.id, wallet(seller))) {
            it.available == 10G
            it.held == 49G
        }

        when:
        stripeService.assertCardHoldAllowsWithdrawal(wallet(seller).id, wallet(seller).balance, 30G)

        then:
        def e = thrown(BadRequestException)
        e.code == 'WITHDRAW_SALE_HOLD'
        e.message.contains('up to $10.00 now')
        wallet(seller).balance == 59G

        when: 'it buys things straight away'
        purchaseService.buy(wallet(seller).id, seller.id, row(user(0G), 15G).id)

        then:
        wallet(seller).balance == 44G

        when: 'nine days later the money is free'
        def sale = txRepo.findCompletedSalesSince(wallet(seller).id, 0L).first()
        sale.createdAt = System.currentTimeMillis() - 9L * DAY_MS
        txRepo.save(sale)
        stripeService.assertCardHoldAllowsWithdrawal(wallet(seller).id, wallet(seller).balance, 44G)

        then:
        noExceptionThrown()
    }

    // ── disputes waiting for staff ──────────────────────────────────────

    def "staff are reminded once a day of a dispute left waiting, and nothing settles by itself"() {
        given:
        def (seller, buyer, admin) = [user(0G), user(100G), user(0G, 'ADMIN')]
        def l = row(seller, 50G)
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
        def t = tradeRepo.findByListingId(l.id)
        t.state = 'DISPUTED'; t.updatedAt = System.currentTimeMillis() - 20L * DAY_MS
        tradeRepo.save(t)

        when:
        tradeService.sweepWaitingDisputes()
        tradeService.sweepWaitingDisputes()

        then:
        def told = bells(admin, 'TRADE_DISPUTED')
        told.size() == 1
        told[0].body.contains('$50.00 is frozen')
        tradeRepo.findById(t.id).get().state == 'DISPUTED'
        wallet(buyer).balance == 50G
        wallet(seller).balance == 0G
    }
}

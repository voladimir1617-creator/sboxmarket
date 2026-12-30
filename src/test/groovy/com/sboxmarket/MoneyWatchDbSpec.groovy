package com.sboxmarket

import com.sboxmarket.exception.InsufficientBalanceException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.util.AopTestUtils
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicLong

/**
 * Holes found around money that is promised, held or contested. Real services
 * and database; the races run the second request while the first one's
 * transaction is still open.
 */
@SpringBootTest(properties = [
    'wallet.new-withdrawal-rules=true',
    'spring.datasource.url=jdbc:h2:mem:money-watch;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class MoneyWatchDbSpec extends Specification {

    @Autowired BidService bidService
    @Autowired PurchaseService purchaseService
    @Autowired OfferService offerService
    @Autowired TradeService tradeService
    @Autowired TradeProtectionService protectionService
    @Autowired AuctionFundsService auctionFundsService
    @Autowired StripeService stripeService
    @Autowired AdminService adminService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired BidRepository bidRepo
    @Autowired OfferRepository offerRepo
    @Autowired TransactionRepository txRepo
    @Autowired NotificationRepository notificationRepo
    @Autowired PlatformTransactionManager txManager

    static final AtomicLong SEQ = new AtomicLong(1)
    static final long DAY_MS = 24L * 60L * 60L * 1000L

    private SteamUser user(BigDecimal balance = 100G, String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'),
            displayName: "m-${n}", role: role, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Listing row(SteamUser seller, BigDecimal price, Map m = [:]) {
        def item = itemRepo.save(new Item(name: "Watch ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'] + m))
    }
    private Listing auction(SteamUser seller, BigDecimal price) {
        row(seller, price, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])
    }
    private Listing fresh(Listing l) { listingRepo.findById(l.id).get() }

    private static String attempt(Closure work) {
        try { work(); 'OK' } catch (Exception e) { e.class.simpleName }
    }
    /** Runs {@code second} on its own thread while {@code first}'s transaction is open, then commits first. */
    private List<String> overlap(Closure first, Closure second) {
        CompletableFuture<String> other = null
        def a = attempt {
            new TransactionTemplate(txManager).executeWithoutResult {
                first()
                other = CompletableFuture.supplyAsync { attempt(second) }
                // Finishes, or is waiting for a row this transaction holds.
                try { other.get(3, TimeUnit.SECONDS) } catch (TimeoutException ignored) { }
            }
        }
        [a, other.get(20, TimeUnit.SECONDS)]
    }

    // ── a bid and a spend at the same moment ────────────────────────────

    def "a purchase and a bid sent together can't both use the same money (#order)"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def shop = row(seller, 80G)
        def a = auction(seller, 10G)
        def buy = { purchaseService.buy(wallet(buyer).id, buyer.id, shop.id) }
        def bid = { bidService.placeBid(buyer.id, 'b', a.id, 80G) }

        when:
        def results = buyFirst ? overlap(buy, bid) : overlap(bid, buy)

        then: 'exactly one goes through, and what is promised is still in the wallet'
        results.count('OK') == 1
        auctionFundsService.committed(buyer.id) <= wallet(buyer).balance

        where:
        order            | buyFirst
        'purchase first' | true
        'bid first'      | false
    }

    def "a withdrawal and a bid sent together can't both use the same money (#order)"() {
        given:
        def (seller, u) = [user(0G), user(100G)]
        def a = auction(seller, 10G)
        def target = AopTestUtils.getUltimateTargetObject(stripeService) as StripeService
        def env = target.environment
        target.environment = SpecEnvs.creditOptedIn(['test'])
        def withdraw = { stripeService.requestWithdrawal(wallet(u).id, 80G, 'bank') }
        def bid = { bidService.placeBid(u.id, 'b', a.id, 80G) }

        when:
        def results = withdrawFirst ? overlap(withdraw, bid) : overlap(bid, withdraw)

        then:
        results.count('OK') == 1
        auctionFundsService.committed(u.id) <= wallet(u).balance

        cleanup:
        target.environment = env

        where:
        order              | withdrawFirst
        'withdrawal first' | true
        'bid first'        | false
    }

    def "Buy Now by the leading bidder needs only the Buy Now price"() {
        given:
        def (seller, u) = [user(0G), user(100G)]
        def a = row(seller, 10G, [listingType: 'AUCTION', buyNowPrice: 90G, expiresAt: System.currentTimeMillis() + 3_600_000L])
        bidService.placeBid(u.id, 'u', a.id, 50G, 80G)

        when:
        bidService.buyNowAuction(u.id, 'u', a.id)

        then:
        wallet(u).balance == 10G
        auctionFundsService.committed(u.id) == 0G
        tradeRepo.findAllByListingId(a.id).size() == 1
    }

    def "a bidder put back in the lead has only the bid held, and a cap set then can be cancelled to free the money"() {
        given: 'outbid, spent most of the balance, then the winner is banned'
        def (seller, low, top) = [user(0G), user(100G), user(200G)]
        def a = auction(seller, 10G)
        bidService.placeBid(low.id, 'l', a.id, 10G, 90G)
        bidService.placeBid(top.id, 't', a.id, 95G)
        purchaseService.buy(wallet(low).id, low.id, row(seller, 80G).id)
        def t = userRepo.findById(top.id).get(); t.banned = true; userRepo.save(t)
        bidService.withdrawBidsAfterCommit(top.id)

        expect: 'leading at 10 with 20 left; the old 90 cap stopped when they were outbid and holds nothing'
        fresh(a).currentBidderId == low.id
        fresh(a).currentBid == 10G
        auctionFundsService.free(wallet(low), low.id) == 10G

        when:
        bidService.changeCap(low.id, a.id, 15G)

        then:
        auctionFundsService.free(wallet(low), low.id) == 5G

        when:
        bidService.cancelAllAutoBidsForUser(low.id)

        then:
        auctionFundsService.free(wallet(low), low.id) == 10G
    }

    def "a cap skipped while the wallet was frozen stays stopped on later plain bids"() {
        given: 'a 90 cap that could not answer a rival'
        def (seller, b, rival) = [user(0G), user(200G), user(200G)]
        def a = auction(seller, 10G)
        bidService.placeBid(b.id, 'b', a.id, 10G, 90G)
        def w = wallet(b); w.frozen = true; walletRepo.save(w)
        bidService.placeBid(rival.id, 'r', a.id, 12G)
        w = wallet(b); w.frozen = false; walletRepo.save(w)

        when: 'two plain bids of his own, the second over himself, then the rival again'
        bidService.placeBid(b.id, 'b', a.id, 14G)
        bidService.placeBid(b.id, 'b', a.id, 16G)
        bidService.placeBid(rival.id, 'r', a.id, 40G)

        then:
        fresh(a).currentBidderId == rival.id
        fresh(a).currentBid == 40G
    }

    // ── cancelling an auto-bid while a rival bids ───────────────────────

    def "an auto-bid cancelled while a rival's bid is landing doesn't come back"() {
        given:
        def (seller, leader, rival) = [user(0G), user(200G), user(200G)]
        def a = auction(seller, 10G)
        def lead = bidService.placeBid(leader.id, 'l', a.id, 10G, 150G)

        when:
        def results = overlap(
            { bidService.placeBid(rival.id, 'r', a.id, 50G) },
            { bidService.cancelAutoBid(leader.id, lead.id) })

        then: 'told it was cancelled means no cap is left standing'
        results.count('OK') >= 1
        results[1] != 'OK' || bidRepo.findActiveAutoBidsForUser(leader.id).isEmpty()
    }

    // ── a leader whose wallet staff have locked ─────────────────────────

    def "an auto-bid doesn't outbid a rival from a frozen wallet"() {
        given:
        def (seller, leader, rival) = [user(0G), user(200G), user(200G)]
        def a = auction(seller, 10G)
        bidService.placeBid(leader.id, 'l', a.id, 10G, 150G)
        def w = wallet(leader); w.frozen = true; walletRepo.save(w)

        when:
        def bid = bidService.placeBid(rival.id, 'r', a.id, 50G)

        then:
        bid.status == 'WINNING'
        fresh(a).currentBidderId == rival.id
        fresh(a).currentBid == 50G
    }

    // ── card money hold ─────────────────────────────────────────────────

    private Transaction cardDeposit(SteamUser u, BigDecimal amount, long ageDays, Map m = [:]) {
        long at = System.currentTimeMillis() - ageDays * DAY_MS
        txRepo.save(new Transaction([walletId: wallet(u).id, type: 'DEPOSIT', status: 'COMPLETED', amount: amount, currency: 'USD',
            stripeReference: "cs_watch_${SEQ.getAndIncrement()}".toString(), description: 'Deposit', createdAt: at, updatedAt: at] + m))
    }

    def "winning a card dispute on an old deposit doesn't lock the money for another week"() {
        given: 'a 60-day-old deposit whose dispute is still open'
        def u = user(100G)
        def dep = cardDeposit(u, 100G, 60L, [status: 'DISPUTED'])

        when: 'staff clear it and tell the user they can withdraw again'
        adminService.clearDisputeHold(user(0G, 'ADMIN').id, dep.id, 'bank sided with us')

        then:
        stripeService.withdrawalHoldSummary(wallet(u)).withdrawable == 100G
        stripeService.withdrawalHoldSummary(wallet(u)).held == 0G
    }

    def "a refunded card deposit no longer holds back the user's other money"() {
        given: '100 of old money and a fresh 100 card deposit'
        def u = user(200G)
        def dep = cardDeposit(u, 100G, 1L)

        expect:
        stripeService.withdrawalHoldSummary(wallet(u)).withdrawable == 100G

        when: 'the deposit goes back to the card'
        stripeService.refundDeposit(dep.id, 100G, user(0G, 'ADMIN').id)

        then:
        wallet(u).balance == 100G
        stripeService.withdrawalHoldSummary(wallet(u)).withdrawable == 100G
    }

    def "a partly refunded card deposit holds only what is left of it"() {
        given:
        def u = user(200G)
        def dep = cardDeposit(u, 100G, 1L)
        stripeService.refundDeposit(dep.id, 40G, user(0G, 'ADMIN').id)

        expect: '160 in the wallet, 60 of it still fresh card money'
        stripeService.withdrawalHoldSummary(wallet(u)).withdrawable == 100G
        stripeService.withdrawalHoldSummary(wallet(u)).held == 60G
    }

    def "the amount shown as backing bids is never more than the wallet holds"() {
        given:
        def (seller, u) = [user(0G), user(100G)]
        bidService.placeBid(u.id, 'u', auction(seller, 10G).id, 80G)
        def w = wallet(u); w.balance = 50G; walletRepo.save(w)

        expect:
        with(stripeService.withdrawalHoldSummary(wallet(u))) {
            it.onBids == 50G
            it.withdrawable == 0G
        }
    }

    // ── offers ──────────────────────────────────────────────────────────

    def "a seller whose buyer can't pay isn't shown the buyer's balance"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def offer = offerService.makeOffer(buyer.id, 'b', row(seller, 60G).id, 50G)
        def w = wallet(buyer); w.balance = 12.34G; walletRepo.save(w)

        when:
        offerService.acceptOffer(seller.id, offer.id)

        then:
        def e = thrown(InsufficientBalanceException)
        e.available == null
        e.onBids == null
        !e.message.contains('12.34')
        offerRepo.findById(offer.id).get().status == 'CLOSED'
    }

    def "a seller whose buyer is frozen isn't told about a freeze, and the offer stays open"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def l = row(seller, 60G)
        def offer = offerService.makeOffer(buyer.id, 'b', l.id, 50G)
        def w = wallet(buyer); w.frozen = true; w.frozenReason = 'stolen card'; walletRepo.save(w)

        when:
        offerService.acceptOffer(seller.id, offer.id)

        then:
        def e = thrown(com.sboxmarket.exception.BadRequestException)
        e.code == 'BUYER_CANT_PAY'
        !e.message.contains('frozen')
        !e.message.contains('stolen card')
        offerRepo.findById(offer.id).get().status == 'PENDING'
        fresh(l).price == 60G
        fresh(l).status == 'ACTIVE'
    }

    def "an offer above a since-lowered price closes when the buyer can pay the lower price"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def l = row(seller, 60G)
        def offer = offerService.makeOffer(buyer.id, 'b', l.id, 50G)
        def x = fresh(l); x.price = 30G; listingRepo.save(x)
        def w = wallet(buyer); w.balance = 35G; walletRepo.save(w)

        when:
        def res = offerService.acceptOffer(seller.id, offer.id)

        then:
        res.finalPrice == 30G
        wallet(buyer).balance == 5G
    }

    // ── Trade Protection ────────────────────────────────────────────────

    def "a reversed claim tells the buyer what was really taken back"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def l = row(seller, 50G)
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
        def t = tradeRepo.findByListingId(l.id)
        protectionService.enable(buyer.id, t.id)
        tradeService.dispute(buyer.id, t.id, 'never arrived')
        def w = wallet(buyer); w.balance = 20G; walletRepo.save(w)

        when: 'staff rule for the seller; only 20 of the 50 cover is still there'
        tradeService.adminRelease(user(0G, 'ADMIN').id, t.id, 'delivered')

        then:
        wallet(buyer).balance == 0G
        notificationRepo.findForUser(buyer.id, org.springframework.data.domain.PageRequest.of(0, 50))
            .find { it.kind == 'TRADE_PROTECTION_REVERSED' }.body.contains('$20.00 was reclaimed')
    }

    def "a dispute pays the cover even when the buyer's wallet is busy"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def l = row(seller, 50G)
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
        def t = tradeRepo.findByListingId(l.id)
        protectionService.enable(buyer.id, t.id)
        t = tradeRepo.findById(t.id).get(); t.state = 'PENDING_BUYER_CONFIRM'; tradeRepo.save(t)
        def before = wallet(buyer).balance

        when: 'another credit to the same wallet is mid-flight'
        def results = overlap(
            { def w = wallet(buyer); w.balance = w.balance + 5G; walletRepo.saveAndFlush(w) },
            { tradeService.dispute(buyer.id, t.id, 'never arrived') })

        then:
        results == ['OK', 'OK']
        wallet(buyer).balance == before + 5G + 50G
    }
}

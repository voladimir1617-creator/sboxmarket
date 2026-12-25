package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.BuyOrder
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Trade
import com.sboxmarket.model.TradeProtection
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.AdminService
import com.sboxmarket.service.PlatformLedgerService
import com.sboxmarket.service.PurchaseService
import com.sboxmarket.service.SellService
import com.sboxmarket.service.TradeProtectionService
import com.sboxmarket.service.TradeService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification
import spock.lang.Timeout
import spock.lang.Unroll

import java.util.concurrent.Callable
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * Tries to break the money side of a trade, through the real Spring proxies, a
 * real database and real threads, on the 5-connection pool the demo host runs.
 *
 * The invariant every feature re-checks: user wallets + platform treasury +
 * the price of every unsettled trade never changes. Money only moves between
 * those three places; a transition that creates or loses a cent fails here.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:trade-money-invariants;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
    'spring.datasource.hikari.maximum-pool-size=5',
    'spring.datasource.hikari.connection-timeout=20000'
])
@ActiveProfiles("test")
class TradeMoneyInvariantsDbSpec extends Specification {

    @Autowired TradeService tradeService
    @Autowired TradeProtectionService protectionService
    @Autowired PurchaseService purchaseService
    @Autowired SellService sellService
    @Autowired AdminService adminService
    @Autowired PlatformLedgerService ledger
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired TradeProtectionRepository protectionRepo
    @Autowired TransactionRepository txRepo
    @Autowired BuyOrderRepository buyOrderRepo
    @Autowired NotificationRepository notificationRepo
    @Autowired JdbcTemplate jdbc
    @Autowired PlatformTransactionManager tm

    static final AtomicLong SEQ = new AtomicLong(1)
    static final BigDecimal PRICE = new BigDecimal('50.00')

    def setup() { ledger.treasury() }

    // ── fixture ────────────────────────────────────────────────────

    private Map person(BigDecimal balance, String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'),
            displayName: "p${n}", role: role,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        [user: u, id: u.id, wallet: walletRepo.save(
            new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))]
    }

    private Listing listed(Map seller, BigDecimal price = PRICE) {
        def item = itemRepo.save(new Item(name: "Inv ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: price, isListed: true, iconEmoji: 'x'))
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.user.displayName,
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW', rarityScore: BigDecimal.ZERO))
    }

    private Trade bought(Map buyer, Map seller) {
        def l = listed(seller)
        purchaseService.buy(buyer.wallet.id, buyer.id, l.id)
        tradeRepo.findByListingId(l.id)
    }

    private Trade sentTrade(Map buyer, Map seller) {
        def t = bought(buyer, seller)
        tradeService.sellerAccept(seller.id, t.id)
        tradeService.sellerMarkSentByHand(seller.id, t.id)
        trade(t)
    }

    private Trade trade(Trade t) { tradeRepo.findById(t.id).get() }
    private BigDecimal balance(Map p) { walletRepo.findById(p.wallet.id).get().balance }
    private BigDecimal treasury() { walletRepo.findByUsername(PlatformLedgerService.TREASURY_USERNAME).balance }

    /** Everything the platform holds: wallets, treasury and open escrow. A
     *  paid protection claim spent its trade's escrow, so it no longer counts. */
    private BigDecimal held() {
        def wallets = jdbc.queryForObject('SELECT COALESCE(SUM(balance),0) FROM wallets', BigDecimal)
        def escrow = jdbc.queryForObject(
            """SELECT COALESCE(SUM(price),0) FROM trades t WHERE state NOT IN ('VERIFIED','CANCELLED')
               AND NOT EXISTS (SELECT 1 FROM trade_protections p WHERE p.trade_id = t.id AND p.status = 'CLAIMED')""",
            BigDecimal)
        wallets + escrow
    }

    private void backdate(Trade t, int days) {
        long at = System.currentTimeMillis() - days * 86_400_000L
        jdbc.update('UPDATE trades SET created_at = ?, updated_at = ? WHERE id = ?', at, at, t.id)
    }

    /** Start every action at once; returns 'OK' or the exception's simple name. */
    private List<String> race(List<Closure> actions) {
        def barrier = new CyclicBarrier(actions.size())
        def pool = Executors.newFixedThreadPool(actions.size())
        try {
            pool.invokeAll(actions.collect { Closure a ->
                { ->
                    barrier.await(20, TimeUnit.SECONDS)
                    try { a.call(); 'OK' } catch (Exception e) { e.class.simpleName }
                } as Callable<String>
            }).collect { it.get(60, TimeUnit.SECONDS) }
        } finally {
            pool.shutdownNow()
        }
    }

    // ── every ending conserves money ───────────────────────────────

    @Unroll
    def "money is conserved and the trade settles once: #ending"() {
        given:
        def buyer = person(100G)
        def seller = person(0G)
        def admin = person(0G, 'ADMIN')
        def before = held()
        def t = bought(buyer, seller)

        when:
        steps.call(this, buyer, seller, admin, t)

        then:
        trade(t).state == state
        held() == before
        balance(buyer) == buyerEnds
        balance(seller) == sellerEnds

        where:
        ending                              | state       | buyerEnds | sellerEnds | steps
        'confirmed'                         | 'VERIFIED'  | 50.00G    | 49.00G     | { sp, by, sl, ad, tr -> sp.ship(sl, tr); sp.tradeService.buyerConfirm(by.id, tr.id) }
        'buyer cancels before accept'       | 'CANCELLED' | 100.00G   | 0.00G      | { sp, by, sl, ad, tr -> sp.tradeService.cancel(by.id, tr.id, 'x') }
        'seller cancels after accept'       | 'CANCELLED' | 100.00G   | 0.00G      | { sp, by, sl, ad, tr -> sp.tradeService.sellerAccept(sl.id, tr.id); sp.tradeService.cancel(sl.id, tr.id, 'x') }
        'seller never answers'              | 'CANCELLED' | 100.00G   | 0.00G      | { sp, by, sl, ad, tr -> sp.backdate(tr, 4); sp.tradeService.sweepStaleSellerResponse() }
        'buyer never confirms'              | 'VERIFIED'  | 50.00G    | 49.00G     | { sp, by, sl, ad, tr -> sp.ship(sl, tr); sp.backdate(tr, 9); sp.tradeService.sweepPendingConfirm() }
        'disputed, staff cancel'            | 'CANCELLED' | 100.00G   | 0.00G      | { sp, by, sl, ad, tr -> sp.ship(sl, tr); sp.tradeService.dispute(by.id, tr.id, 'x'); sp.adminService.forceCancelTrade(ad.id, tr.id, 'x') }
        'disputed, staff release'           | 'VERIFIED'  | 50.00G    | 49.00G     | { sp, by, sl, ad, tr -> sp.ship(sl, tr); sp.tradeService.dispute(by.id, tr.id, 'x'); sp.adminService.forceReleaseTrade(ad.id, tr.id, 'x') }
        'protected, claimed, staff cancel'  | 'CANCELLED' | 99.00G    | 0.00G      | { sp, by, sl, ad, tr -> sp.protectionService.enable(by.id, tr.id); sp.ship(sl, tr); sp.tradeService.dispute(by.id, tr.id, 'x'); sp.adminService.forceCancelTrade(ad.id, tr.id, 'x') }
        'protected, claimed, staff release' | 'VERIFIED'  | 49.00G    | 49.00G     | { sp, by, sl, ad, tr -> sp.protectionService.enable(by.id, tr.id); sp.ship(sl, tr); sp.tradeService.dispute(by.id, tr.id, 'x'); sp.adminService.forceReleaseTrade(ad.id, tr.id, 'x') }
        'protected, cancelled'              | 'CANCELLED' | 99.00G    | 0.00G      | { sp, by, sl, ad, tr -> sp.protectionService.enable(by.id, tr.id); sp.tradeService.cancel(by.id, tr.id, 'x') }
    }

    void ship(Map seller, Trade t) {
        tradeService.sellerAccept(seller.id, t.id)
        tradeService.sellerMarkSentByHand(seller.id, t.id)
    }

    @Unroll
    def "a protection claim never moves the treasury when the cover stays recoverable: #ruling"() {
        given:
        def buyer = person(100G)
        def seller = person(0G)
        def admin = person(0G, 'ADMIN')
        def t = bought(buyer, seller)
        protectionService.enable(buyer.id, t.id)
        ship(seller, t)
        def before = treasury()

        when: 'the buyer is paid the cover while staff have not ruled yet'
        tradeService.dispute(buyer.id, t.id, 'never arrived')

        then: "it came out of this trade's escrow, not out of the platform's account"
        balance(buyer) == 99G
        treasury() == before

        when:
        rule.call(this, admin, t)

        then: 'only the sale fee is ever added'
        treasury() == before + feeKept
        balance(buyer) == buyerEnds
        balance(seller) == sellerEnds

        where:
        ruling                | feeKept | buyerEnds | sellerEnds | rule
        'staff cancel'        | 0.00G   | 99.00G    | 0.00G      | { sp, ad, tr -> sp.adminService.forceCancelTrade(ad.id, tr.id, 'upheld') }
        'staff release'       | 1.00G   | 49.00G    | 49.00G     | { sp, ad, tr -> sp.adminService.forceReleaseTrade(ad.id, tr.id, 'delivered') }
    }

    def "cover the buyer can no longer return is booked once, as the platform's loss"() {
        given: 'a claimed trade whose buyer has only 12 of the 50 cover left'
        def buyer = person(100G)
        def seller = person(0G)
        def admin = person(0G, 'ADMIN')
        def t = bought(buyer, seller)
        protectionService.enable(buyer.id, t.id)
        ship(seller, t)
        tradeService.dispute(buyer.id, t.id, 'never arrived')
        jdbc.update('UPDATE wallets SET balance = 12 WHERE id = ?', buyer.wallet.id)
        def before = treasury()
        def heldBefore = held()

        when:
        adminService.forceReleaseTrade(admin.id, t.id, 'delivered')

        then: 'the seller is paid in full; 38 was lost and 1 sale fee earned'
        balance(seller) == 49G
        balance(buyer) == 0G
        treasury() == before - 38G + 1G

        and: 'no money appears or disappears'
        held() == heldBefore
    }

    // ── the send deadline ──────────────────────────────────────────

    @Unroll
    def "after the send deadline the seller's #step is refused and the job refunds the buyer once"() {
        given: 'the 3 days are over but the job has not run yet'
        def buyer = person(100G)
        def seller = person(0G)
        def t = bought(buyer, seller)
        if (step == 'mark sent') tradeService.sellerAccept(seller.id, t.id)
        backdate(t, 3)

        when:
        step == 'accept' ? tradeService.sellerAccept(seller.id, t.id)
                         : tradeService.sellerMarkSentByHand(seller.id, t.id)

        then: 'told so, and nothing moved: the refund stays the job\'s'
        def e = thrown(com.sboxmarket.exception.BadRequestException)
        e.code == 'TRADE_SEND_EXPIRED'
        trade(t).state == state
        trade(t).sentAt == null
        balance(buyer) == 50G

        when:
        2.times { tradeService.sweepStaleSellerResponse() }

        then:
        trade(t).state == 'CANCELLED'
        balance(buyer) == 100G
        balance(seller) == 0G

        where:
        step        | state
        'accept'    | 'PENDING_SELLER_ACCEPT'
        'mark sent' | 'PENDING_SELLER_SEND'
    }

    def "cover is not sold on a trade whose send deadline has passed"() {
        given:
        def buyer = person(100G)
        def t = bought(buyer, person(0G))
        backdate(t, 3)

        when:
        protectionService.enable(buyer.id, t.id)

        then:
        def e = thrown(com.sboxmarket.exception.BadRequestException)
        e.code == 'TRADE_NOT_PROTECTABLE'
        balance(buyer) == 50G
        protectionRepo.findByTradeId(t.id) == null
    }

    @Timeout(120)
    def "Mark Sent racing the send-deadline job either sends or refunds once, never both"() {
        expect:
        [0L, 30L, 60L, 90L].each { long early ->
            3.times {
                def buyer = person(100G)
                def seller = person(0G)
                def before = held()
                def t = bought(buyer, seller)
                tradeService.sellerAccept(seller.id, t.id)
                jdbc.update('UPDATE trades SET created_at = ? WHERE id = ?',
                    System.currentTimeMillis() - 3 * 86_400_000L + early, t.id)
                race([{ tradeService.sellerMarkSentByHand(seller.id, t.id) },
                      { sleep(early); tradeService.sweepStaleSellerResponse() },
                      { sleep(early); tradeService.sweepStaleSellerResponse() }])
                def now = trade(t)
                assert now.state in ['PENDING_BUYER_CONFIRM', 'PENDING_SELLER_SEND', 'CANCELLED']
                assert balance(buyer) == (now.state == 'CANCELLED' ? 100G : 50G)
                assert held() == before
            }
        }
    }

    def "a trade marked sent after the job read it is not refunded"() {
        given: 'the job holds a row from before the seller sent'
        def buyer = person(100G)
        def seller = person(0G)
        def t = bought(buyer, seller)
        tradeService.sellerAccept(seller.id, t.id)
        def stale = trade(t)
        tradeService.sellerMarkSentByHand(seller.id, t.id)

        when:
        new TransactionTemplate(tm).executeWithoutResult { tradeService.autoCancelStaleSellerTrade(stale) }

        then:
        thrown(org.springframework.dao.OptimisticLockingFailureException)
        trade(t).state == 'PENDING_BUYER_CONFIRM'
        balance(buyer) == 50G
    }

    // ── who may move a trade ───────────────────────────────────────

    @Unroll
    def "a settled trade (#settled) cannot be moved again by anyone"() {
        given:
        def buyer = person(100G)
        def seller = person(0G)
        def admin = person(0G, 'ADMIN')
        def t = sentTrade(buyer, seller)
        settled == 'VERIFIED' ? tradeService.buyerConfirm(buyer.id, t.id) : tradeService.cancel(seller.id, t.id, 'x')
        def before = [balance(buyer), balance(seller), treasury()]

        when:
        def results = [
            { tradeService.buyerConfirm(buyer.id, t.id) }, { tradeService.confirmDeliveryByBot(buyer.id, t.id) },
            { tradeService.cancel(buyer.id, t.id, 'x') }, { tradeService.cancel(seller.id, t.id, 'x') },
            { tradeService.cancel(admin.id, t.id, 'x') }, { tradeService.dispute(buyer.id, t.id, 'x') },
            { tradeService.dispute(seller.id, t.id, 'x') }, { tradeService.sellerAccept(seller.id, t.id) },
            { tradeService.sellerMarkSentByHand(seller.id, t.id) }, { tradeService.adminRelease(admin.id, t.id, 'x') },
            { protectionService.enable(buyer.id, t.id) }
        ].collect { Closure c -> try { c.call(); 'OK' } catch (Exception e) { e.class.simpleName } }
        backdate(t, 30)
        tradeService.sweepStaleSellerResponse()
        tradeService.sweepPendingConfirm()

        then:
        !results.contains('OK')
        trade(t).state == settled
        [balance(buyer), balance(seller), treasury()] == before

        where:
        settled << ['VERIFIED', 'CANCELLED']
    }

    def "a stranger, and each party on the other's step, is refused at every state"() {
        given:
        def buyer = person(100G)
        def seller = person(0G)
        def stranger = person(100G)
        def t = bought(buyer, seller)

        expect:
        ['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND', 'PENDING_BUYER_CONFIRM', 'DISPUTED'].each { state ->
            jdbc.update('UPDATE trades SET state = ? WHERE id = ?', state, t.id)
            [
                { tradeService.sellerAccept(stranger.id, t.id) }, { tradeService.sellerMarkSentByHand(stranger.id, t.id) },
                { tradeService.buyerConfirm(stranger.id, t.id) }, { tradeService.dispute(stranger.id, t.id, 'x') },
                { tradeService.cancel(stranger.id, t.id, 'x') }, { tradeService.adminRelease(stranger.id, t.id, 'x') },
                { protectionService.enable(stranger.id, t.id) }, { tradeService.adminRelease(seller.id, t.id, 'x') },
                { tradeService.buyerConfirm(seller.id, t.id) }, { tradeService.sellerAccept(buyer.id, t.id) },
                { tradeService.sellerMarkSentByHand(buyer.id, t.id) }
            ].eachWithIndex { Closure c, int i ->
                String got
                try { c.call(); got = 'OK' } catch (Exception e) { got = e.class.simpleName }
                assert got != 'OK': "call ${i} in ${state}"
                assert trade(t).state == state
            }
        }
    }

    // ── concurrency ────────────────────────────────────────────────

    @Timeout(180)
    def "confirm, dispute, seller cancel, staff cancel, staff release and both sweeps racing settle each trade once"() {
        given:
        def admin = person(0G, 'ADMIN')
        def before = held()

        expect:
        (1..12).each { round ->
            def buyer = person(100G)
            def seller = person(0G)
            before += 100G
            def t = bought(buyer, seller)
            if (round % 2) protectionService.enable(buyer.id, t.id)
            ship(seller, t)
            backdate(t, 9)
            long t0 = System.nanoTime()
            def outcomes = race([
                { tradeService.buyerConfirm(buyer.id, t.id) },
                { tradeService.dispute(buyer.id, t.id, 'x') },
                { tradeService.cancel(seller.id, t.id, 'x') },
                { tradeService.cancel(admin.id, t.id, 'x') },
                { tradeService.adminRelease(admin.id, t.id, 'x') },
                { tradeService.sweepPendingConfirm() },
            ])
            // Losers are told the trade moved on; nobody deadlocks or waits out a lock timeout.
            assert outcomes.every { it in ['OK', 'BadRequestException'] }: outcomes
            assert (System.nanoTime() - t0).intdiv(1_000_000L) < 8_000: outcomes
            def end = trade(t).state
            assert held() == before: "round ${round} ended ${end}"
            def sales = txRepo.findByWalletIdOrderByCreatedAtDesc(seller.wallet.id).count { it.type == 'SALE' }
            def refunds = txRepo.findByWalletIdOrderByCreatedAtDesc(buyer.wallet.id).count { it.type == 'REFUND' }
            assert sales == (end == 'VERIFIED' ? 1 : 0)
            assert refunds <= 1
            def claim = protectionRepo.findByTradeId(t.id)
            if (claim?.status == TradeProtection.CLAIMED) assert end in ['DISPUTED', 'CANCELLED']
        }
    }

    def "a dispute that loses the race for the trade pays no protection claim"() {
        given: 'a protected trade the buyer opened a dispute on, and a seller step that commits first'
        def buyer = person(100G)
        def seller = person(0G)
        def t = bought(buyer, seller)
        protectionService.enable(buyer.id, t.id)
        def funds = balance(buyer)

        when:
        String outcome
        try {
            new TransactionTemplate(tm).executeWithoutResult {
                tradeRepo.findById(t.id).get()          // the dispute request has read the trade
                def other = new Thread({ tradeService.sellerAccept(seller.id, t.id) })
                other.start(); other.join()
                tradeService.dispute(buyer.id, t.id, 'x')
            }
            outcome = 'OK'
        } catch (Exception e) { outcome = e.class.simpleName }

        then: 'the dispute did not happen, so neither did the payout'
        outcome != 'OK'
        trade(t).state == 'PENDING_SELLER_SEND'
        balance(buyer) == funds
        protectionRepo.findByTradeId(t.id).status == TradeProtection.ACTIVE
    }

    @Timeout(120)
    def "cover is never sold on a trade that is cancelled at the same moment"() {
        expect:
        (1..10).each {
            def buyer = person(100G)
            def seller = person(0G)
            def before = held()
            def t = bought(buyer, seller)
            def outcomes = race([{ protectionService.enable(buyer.id, t.id) }, { tradeService.cancel(seller.id, t.id, 'x') }])
            assert outcomes[1] == 'OK': outcomes
            assert outcomes[0] in ['OK', 'BadRequestException']: outcomes
            assert trade(t).state == 'CANCELLED'
            assert protectionRepo.findByTradeId(t.id)?.status in [null, TradeProtection.EXPIRED]
            assert balance(buyer) == (outcomes[0] == 'OK' ? 99G : 100G)
            assert held() == before
        }
    }

    @Timeout(120)
    def "buyers confirming unrelated trades at the same moment never fail each other over the treasury row"() {
        given:
        def pairs = (1..8).collect { [person(100G), person(0G)] }
        def trades = pairs.collect { b, s -> sentTrade(b, s) }
        def before = held()

        when:
        def outcomes = race((0..7).collect { int i -> { -> tradeService.buyerConfirm(pairs[i][0].id, trades[i].id) } })

        then:
        outcomes == ['OK'] * 8
        trades.every { trade(it).state == 'VERIFIED' }
        held() == before
    }

    @Timeout(120)
    def "buyers confirming with the same seller at the same moment all succeed and the seller is paid for each"() {
        given:
        def seller = person(0G)
        def buyers = (1..6).collect { person(100G) }
        def trades = buyers.collect { sentTrade(it, seller) }
        def before = held()

        when:
        def outcomes = race((0..5).collect { int i -> { -> tradeService.buyerConfirm(buyers[i].id, trades[i].id) } })

        then:
        outcomes == ['OK'] * 6
        balance(seller) == 49G * 6
        held() == before
    }

    @Timeout(120)
    def "buyers disputing unrelated protected trades at the same moment are all paid their cover"() {
        given:
        def pairs = (1..8).collect { [person(100G), person(0G)] }
        def trades = pairs.collect { b, s -> def t = bought(b, s); protectionService.enable(b.id, t.id); ship(s, t); t }
        def before = held()

        when:
        def outcomes = race((0..7).collect { int i -> { -> tradeService.dispute(pairs[i][0].id, trades[i].id, 'x') } })

        then:
        outcomes == ['OK'] * 8
        trades.every { protectionRepo.findByTradeId(it.id).status == TradeProtection.CLAIMED }
        held() == before
    }

    @Timeout(120)
    def "one wallet buying many listings at once never overspends and never pays for an item it did not get"() {
        given: 'money for three of ten'
        def buyer = person(150G)
        def sellers = (1..10).collect { person(0G) }
        def listings = sellers.collect { listed(it) }
        def before = held()

        when:
        race(listings.collect { l -> { -> purchaseService.buy(buyer.wallet.id, buyer.id, l.id) } })

        then:
        def won = listings.count { listingRepo.findById(it.id).get().status == 'SOLD' }
        won in 1..3
        balance(buyer) == 150G - won * PRICE
        listings.count { tradeRepo.findByListingId(it.id) != null } == won
        held() == before
    }

    @Timeout(120)
    def "a buy racing the seller's cancel ends as exactly one of the two"() {
        expect:
        (1..10).each {
            def buyer = person(100G)
            def seller = person(0G)
            def l = listed(seller)
            def before = held()
            race([{ purchaseService.buy(buyer.wallet.id, buyer.id, l.id) }, { sellService.cancelListing(seller.id, l.id) }])
            def end = listingRepo.findById(l.id).get()
            def t = tradeRepo.findByListingId(l.id)
            assert held() == before
            // A cancel that lands just after the buy cancels the trade too.
            boolean sold = t != null && t.state != 'CANCELLED'
            assert end.status == 'SOLD'
            assert end.buyerUserId == (sold ? buyer.id : seller.id)
            assert balance(buyer) == (sold ? 50G : 100G)
        }
    }

    @Timeout(60)
    def "purchases that each fill a pool's worth of side effects do not starve the pool or lose one"() {
        given: 'more simultaneous buyers than connections'
        def pairs = (1..12).collect { [person(100G), person(0G)] }
        def listings = pairs.collect { b, s -> listed(s) }
        def before = held()

        when:
        long t0 = System.nanoTime()
        def outcomes = race((0..11).collect { int i ->
            { -> purchaseService.buy(pairs[i][0].wallet.id, pairs[i][0].id, listings[i].id) } })
        long ms = (System.nanoTime() - t0).intdiv(1_000_000L)

        then: 'nobody waited for a connection timeout and every deferred write landed'
        outcomes == ['OK'] * 12
        ms < 15_000
        listings.every { itemRepo.findById(it.item.id).get().totalSold == 1 }
        pairs.every { b, s -> notificationRepo.findForUser(s.id, org.springframework.data.domain.PageRequest.of(0, 10)).any { it.kind == 'TRADE_REQUESTED' } }
        held() == before
    }

    @Timeout(60)
    def "relists that fill standing buy orders all complete at once on the same pool"() {
        given: 'each relist matches an order: listing tx, match tx, buy tx, side effects'
        def rows = (1..8).collect {
            def buyer = person(100G)
            def seller = person(0G)
            def l = listed(seller)
            l.status = 'SOLD'; l.buyerUserId = seller.id
            listingRepo.save(l)
            def o = buyOrderRepo.save(new BuyOrder(buyerUserId: buyer.id, buyerName: 'b', itemId: l.item.id,
                itemName: l.item.name, maxPrice: PRICE, quantity: 1, originalQuantity: 1, status: 'ACTIVE'))
            [buyer: buyer, seller: seller, listing: l, order: o]
        }
        def before = held()

        when:
        long t0 = System.nanoTime()
        def outcomes = race(rows.collect { r -> { -> sellService.relist(r.seller.id, 'p', r.listing.id, PRICE) } })
        long ms = (System.nanoTime() - t0).intdiv(1_000_000L)

        then:
        outcomes == ['OK'] * 8
        ms < 15_000
        rows.every { buyOrderRepo.findById(it.order.id).get().status == 'FILLED' }
        rows.every { balance(it.buyer) == 50G }
        held() == before
    }

    // ── bans ───────────────────────────────────────────────────────

    def "banning a buyer does not refund a trade the seller already sent; staff decide it"() {
        given:
        def buyer = person(100G)
        def seller = person(0G)
        def admin = person(0G, 'ADMIN')
        def sent = sentTrade(buyer, seller)
        def unsent = bought(buyer, seller)
        def before = held()

        when:
        adminService.banUser(admin.id, buyer.id, 'stolen card')

        then: 'the item has left the seller, so the money stays in escrow for a decision'
        trade(sent).state == 'DISPUTED'
        trade(unsent).state == 'CANCELLED'
        balance(buyer) == 50G
        held() == before
        userRepo.findById(buyer.id).get().banned

        and: 'it cannot settle on its own while it waits'
        backdate(sent, 30)
        tradeService.sweepPendingConfirm()
        trade(sent).state == 'DISPUTED'
    }

    def "a banned seller's listing cannot be bought by any path"() {
        given: 'a listing that went live after the ban (a deposit hold ended)'
        def buyer = person(100G)
        def seller = person(0G)
        def l = listed(seller)
        jdbc.update('UPDATE steam_users SET banned = TRUE WHERE id = ?', seller.id)

        when:
        purchaseService.buy(buyer.wallet.id, buyer.id, l.id)

        then:
        thrown(com.sboxmarket.exception.ListingNotAvailableException)
        balance(buyer) == 100G
    }
}

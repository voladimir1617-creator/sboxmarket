package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Trade
import com.sboxmarket.model.Transaction
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * What SkinBox earned, what it owes users and what is left over, after real
 * sales, refunds, cancelled trades, auctions and disputes. Every figure is
 * worked out by hand here; amounts are what the figure moved by.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:owner-money-figures;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class OwnerMoneyFiguresDbSpec extends Specification {

    @Autowired AdminService admin
    @Autowired TradeService trades
    @Autowired TradeProtectionService protection
    @Autowired PurchaseService purchases
    @Autowired BidService bids
    @Autowired BuyOrderService orders
    @Autowired com.sboxmarket.controller.CartController cart
    @Autowired StripeService stripe
    @Autowired PlatformLedgerService ledger
    @Autowired SteamUserRepository users
    @Autowired WalletRepository wallets
    @Autowired ItemRepository items
    @Autowired ListingRepository listings
    @Autowired TradeRepository tradeRows
    @Autowired TransactionRepository rows
    @Autowired JdbcTemplate jdbc

    static long seq = 1
    static final long DAY = 86_400_000L

    private Map person(BigDecimal deposit = 0G, String role = 'USER') {
        def n = seq++
        def u = users.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'), displayName: "p${n}", role: role,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        def w = wallets.save(new Wallet(username: "steam_${u.steamId64}", balance: deposit, currency: 'USD'))
        if (deposit > 0G) row(walletId: w.id, type: 'DEPOSIT', amount: deposit, stripeReference: "dev_${w.id}")
        [id: u.id, walletId: w.id, name: u.displayName]
    }
    private Listing listed(Long sellerId, BigDecimal price, Map o = [:]) {
        def item = items.save(new Item(name: "Money ${seq++}", category: 'Hats', rarity: 'Standard', supply: 1, totalSold: 0,
            lowestPrice: price, isListed: true, iconEmoji: 'x'))
        listings.save(new Listing([item: item, sellerUserId: sellerId, sellerName: 'x', price: price, status: 'ACTIVE',
            listingType: 'BUY_NOW', rarityScore: 0G] + o))
    }
    private Trade sold(Map buyer, Map seller, BigDecimal price = 50G) {
        def l = listed(seller.id, price)
        purchases.buy(buyer.walletId, buyer.id, l.id)
        tradeRows.findByListingId(l.id)
    }
    private void sent(Map seller, Trade t) { trades.sellerAccept(seller.id, t.id); trades.sellerMarkSentByHand(seller.id, t.id) }
    private Listing auctionWon(Map buyer, Long sellerId, BigDecimal price) {
        def l = listed(sellerId, price, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])
        bids.placeBid(buyer.id, buyer.name, l.id, price, price)
        jdbc.update('UPDATE listings SET expires_at = ? WHERE id = ?', System.currentTimeMillis() - 1000L, l.id)
        bids.sweepExpired()
        listings.findById(l.id).get()
    }
    private Transaction row(Map o) {
        rows.save(new Transaction([status: 'COMPLETED', currency: 'USD', stripeReference: 'x', walletId: ledger.treasury().id] + o))
    }
    private static Map moved(Map before, Map after) {
        after.findAll { k, v -> v instanceof BigDecimal }.collectEntries { k, v -> [k, v - ((before[k] ?: 0G) as BigDecimal)] }
    }
    private static BigDecimal days(Map stats, String what) { stats.earnedByDay.sum(0G) { it[what] } as BigDecimal }

    def "every money figure matches the rows after a mixed day of trading"() {
        given:
        def staff = person(0G, 'ADMIN')
        def seller = person()
        def before = admin.dashboardStats()

        when: 'confirmed: fee 1.00'
        def a = person(100G); def t = sold(a, seller); sent(seller, t); trades.buyerConfirm(a.id, t.id)
        and: 'confirmed with Trade Protection: fee 1.00, premium 1.00'
        def b = person(100G); t = sold(b, seller); protection.enable(b.id, t.id); sent(seller, t); trades.buyerConfirm(b.id, t.id)
        and: 'refunded before and after a dispute: nothing'
        def c = person(100G); t = sold(c, seller); trades.cancel(c.id, t.id, 'x')
        t = sold(c, seller); sent(seller, t); trades.dispute(c.id, t.id, 'x'); admin.forceCancelTrade(staff.id, t.id, 'x')
        and: 'dispute decided for the seller: fee 1.00'
        def d = person(100G); t = sold(d, seller); sent(seller, t); trades.dispute(d.id, t.id, 'x'); admin.forceReleaseTrade(staff.id, t.id, 'x')
        and: 'open dispute the claim already paid: premium 1.00, nothing held any more'
        def e = person(100G); t = sold(e, seller); protection.enable(e.id, t.id); sent(seller, t); trades.dispute(e.id, t.id, 'x')
        and: 'still open: 50.00 in dispute, 50.00 waiting for the seller, 20.00 from an auction'
        def f = person(200G); t = sold(f, seller); sent(seller, t); trades.dispute(f.id, t.id, 'x')
        sold(f, seller)
        auctionWon(f, seller.id, 20G)
        and: "SkinBox's own stock: 30.00 bought, 12.00 won at auction"
        def g = person(100G)
        purchases.buy(g.walletId, g.id, listed(null, 30G).id)
        def own = auctionWon(g, null, 12G)
        and: 'staff give 5.00; 40.00 of a deposit refunded; 10.00 paid out; 7.00 waiting to be paid out'
        admin.creditWallet(staff.id, g.id, 5G, 'sorry')
        def h = person(100G)
        stripe.refundDeposit(rows.findAll().find { it.walletId == h.walletId && it.type == 'DEPOSIT' }.id, 40G, staff.id)
        jdbc.update('UPDATE wallets SET balance = balance - 17 WHERE id = ?', h.walletId)
        row(walletId: h.walletId, type: 'WITHDRAW', amount: 10G)
        row(walletId: h.walletId, type: 'WITHDRAW', status: 'PENDING', amount: 7G)
        def now = admin.dashboardStats()
        def m = moved(before, now)

        then: 'earned'
        own.status == 'SOLD'
        m.fees24h == 5G
        m.ownStock24h == 42G
        [m.earned24h, m.earned7d, m.earned30d, m.earnedTotal] == [47G, 47G, 47G, 47G]
        days(now, 'saleFees') - days(before, 'saleFees') == 3G
        days(now, 'protection') - days(before, 'protection') == 2G
        days(now, 'ownStock') - days(before, 'ownStock') == 42G
        days(now, 'earned') - days(before, 'earned') == 47G
        m.staffCredits30d == 5G
        m.netMargin30d == 42G

        and: 'owed'
        m.heldInTrades == 120G
        now.heldTrades - before.heldTrades == 3L
        m.pendingWithdrawalsAmount == 7G
        m.totalEscrow == [a, b, c, d, e, f, g, h, seller, staff].sum { wallets.findById(it.walletId).get().balance }
        m.owedTotal == m.totalEscrow + 127G

        and: 'the payments: 900.00 in, 50.00 out. What is left is what was earned less the credit staff gave'
        m.moneyOnHand == 850G
        m.leftAfterOwed == 42G
    }

    /** Every way SkinBox's own stock can be sold. An offer on it can't be
     *  accepted: only its seller could, and it has none. */
    private void sellOwn(String how, Map buyer) {
        if (how.startsWith('auction')) {
            if (how == 'auction, highest bid') { auctionWon(buyer, null, 7G); return }
            def l = listed(null, 5G, [listingType: 'AUCTION', buyNowPrice: 7G, expiresAt: System.currentTimeMillis() + 3_600_000L])
            bids.buyNowAuction(buyer.id, buyer.name, l.id)
            return
        }
        def l = listed(null, 7G, how == 'order that was waiting' ? [status: 'CANCELLED'] : [:])
        switch (how) {
            case 'Buy Now': purchases.buy(buyer.walletId, buyer.id, l.id); break
            case 'cart':
                def req = new org.springframework.mock.web.MockHttpServletRequest()
                req.session.setAttribute(com.sboxmarket.controller.SteamAuthController.SESSION_USER_ID, buyer.id)
                cart.checkout([listingIds: [l.id]], req)
                break
            case 'new order': orders.create(buyer.id, buyer.name, l.item.id, null, null, 9G, 1); break
            case 'order that was waiting':
                orders.create(buyer.id, buyer.name, l.item.id, null, null, 9G, 1)
                l = listings.findById(l.id).get(); l.status = 'ACTIVE'; listings.save(l)
                orders.tryMatch(l)
        }
    }

    @spock.lang.Unroll
    def "own stock sold by #how counts in every figure that shows it"() {
        given:
        def buyer = person(100G)
        def before = admin.dashboardStats()

        when:
        sellOwn(how, buyer)
        def now = admin.dashboardStats()
        def m = moved(before, now)

        then:
        wallets.findById(buyer.walletId).get().balance == 93G
        [m.ownStock24h, m.ownStock7d, m.ownStock30d, m.ownStockTotal] == [7G, 7G, 7G, 7G]
        [m.earned24h, m.earned7d, m.earned30d, m.earnedTotal] == [7G, 7G, 7G, 7G]
        [m.netMargin30d, m.leftAfterOwed, m.fees24h] == [7G, 7G, 0G]
        ['ownStock', 'earned', 'saleFees'].collect { days(now, it) - days(before, it) } == [7G, 7G, 0G]

        where:
        how << ['Buy Now', 'cart', 'auction, highest bid', 'auction, Buy Now', 'new order', 'order that was waiting']
    }

    def "a user's item bought by a buy order is not own stock, nor is a Trade Protection row"() {
        given:
        def seller = person(); def buyer = person(100G)
        def l = listed(seller.id, 7G); def own = listed(null, 7G)
        def before = admin.dashboardStats()

        when:
        orders.create(buyer.id, buyer.name, l.item.id, null, null, 9G, 1)
        ['trade_protection', 'trade_protection_reversal'].each {
            row(walletId: buyer.walletId, type: 'PURCHASE', amount: 1G, listingId: own.id, stripeReference: it)
        }
        def now = admin.dashboardStats()

        then:
        tradeRows.findByListingId(l.id) != null
        moved(before, now).ownStockTotal == 0G
        days(now, 'ownStock') == days(before, 'ownStock')
    }

    def "the seed wallet's balance is not owed to anyone"() {
        given:
        def before = admin.dashboardStats()
        def demo = wallets.findByUsername('demo') ?: wallets.save(new Wallet(username: 'demo', balance: 0G, currency: 'USD'))

        when:
        jdbc.update('UPDATE wallets SET balance = balance + 250 WHERE id = ?', demo.id)
        def m = moved(before, admin.dashboardStats())

        then:
        m.totalEscrow == 0G
        m.leftAfterOwed == 0G

        cleanup:
        jdbc.update('UPDATE wallets SET balance = balance - 250 WHERE id = ?', demo.id)
    }

    def "card fees, a returned payout and a chargeback reach what is left once each"() {
        given:
        def u = person()
        def credit = { BigDecimal x -> jdbc.update('UPDATE wallets SET balance = balance + ? WHERE id = ?', x, u.walletId) }
        def step = { Closure c -> def was = admin.dashboardStats(); c(); moved(was, admin.dashboardStats()) }

        when: 'a card deposit: the user pays the card fee'
        def deposit = null
        def paidIn = step {
            deposit = row(walletId: u.walletId, type: 'DEPOSIT', amount: 100G, feeAmount: 3.20G); credit(96.80G)
            row(type: 'PROCESSING_COST', amount: 3.20G); row(type: 'PROCESSING_RECOVERY', amount: 3.20G)
        }
        and: 'a payout that came back: SkinBox is out its fee'
        def cameBack = step {
            row(walletId: u.walletId, type: 'WITHDRAW', status: 'REVERSED', amount: 50G, feeAmount: 0.37G)
            row(type: 'PROCESSING_COST', amount: 0.37G); row(type: 'PROCESSING_RECOVERY', amount: 0.37G); row(type: 'PROCESSING_COST', amount: 0.37G)
        }
        and: 'the bank takes the deposit back while the wallet still has it'
        def chargeback = step {
            jdbc.update("UPDATE transactions SET status = 'DISPUTED' WHERE id = ?", deposit.id); row(type: 'DISPUTE_COST', amount: 15G)
        }

        then:
        [paidIn.moneyOnHand, paidIn.leftAfterOwed, paidIn.netMargin30d] == [96.80G, 0G, 0G]
        [cameBack.leftAfterOwed, cameBack.netMargin30d] == [-0.37G, -0.37G]
        chargeback.leftAfterOwed == -115G
    }

    def "each day stands on its own row, and older sales count in the total only"() {
        given:
        def seller = person(); def buyer = person(200G)
        def today = System.currentTimeMillis().intdiv(DAY) * DAY   // the clock is read once: two reads can lie a millisecond apart
        def before = admin.dashboardStats()

        when: 'the last moment of one day, the first of the next, and 40 days ago'
        [today - 2 * DAY - 1, today - 2 * DAY, today - 40 * DAY].each { long at ->
            def t = sold(buyer, seller); sent(seller, t); trades.buyerConfirm(buyer.id, t.id)
            jdbc.update('UPDATE trades SET settled_at = ? WHERE id = ?', at, t.id)
        }
        def after = admin.dashboardStats()
        def fees = { int i -> after.earnedByDay[i].saleFees - before.earnedByDay[i].saleFees }

        then:
        after.earnedByDay*.day == (0..6).collect { today - it * DAY }
        (0..6).collect(fees) == [0G, 0G, 1G, 1G, 0G, 0G, 0G]
        moved(before, after).with { [earned7d, earned30d, earnedTotal] } == [2G, 2G, 3G]
    }
}

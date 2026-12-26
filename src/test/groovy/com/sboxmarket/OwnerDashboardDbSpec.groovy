package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.SupportTicket
import com.sboxmarket.model.Trade
import com.sboxmarket.model.Transaction
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.SupportTicketRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.service.AdminService
import com.sboxmarket.service.PlatformLedgerService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/** The figures one owner steers by, against real rows. Deltas, because specs share this database. */
@SpringBootTest
@ActiveProfiles("test")
class OwnerDashboardDbSpec extends Specification {

    @Autowired AdminService adminService
    @Autowired PlatformLedgerService ledger
    @Autowired TransactionRepository transactions
    @Autowired TradeRepository trades
    @Autowired ItemRepository items
    @Autowired SupportTicketRepository tickets

    static final long DAY = 86_400_000L
    List<Transaction> madeTx = []
    List<Trade> madeTrades = []
    List<Item> madeItems = []
    List<SupportTicket> madeTickets = []

    def cleanup() {
        transactions.deleteAll(madeTx); trades.deleteAll(madeTrades); items.deleteAll(madeItems); tickets.deleteAll(madeTickets)
    }

    private void book(String type, String amount, long ageDays) {
        madeTx << transactions.save(new Transaction(walletId: ledger.treasury().id, type: type, status: 'COMPLETED',
            amount: new BigDecimal(amount), currency: 'USD', stripeReference: 'x', createdAt: System.currentTimeMillis() - ageDays * DAY))
    }

    private Trade trade(String state, Map o = [:]) {
        def now = System.currentTimeMillis()
        def t = trades.save(new Trade(listingId: 990_000_000L + madeTrades.size(), itemId: 1L, itemName: 'Owner Hat', price: 10.00G,
            state: state, feeAmount: (o.fee ?: 0) as BigDecimal, settledAt: o.settledAt as Long,
            createdAt: (o.createdAt ?: now) as Long, updatedAt: (o.updatedAt ?: now) as Long))
        madeTrades << t
        t
    }

    def "fee income is trade fees plus protection premiums, the same as the ledger"() {
        given:
        def before = adminService.dashboardStats()

        when: 'one sale a day, 3, 20 and 40 days ago, each with a premium'
        [[0, '2.00', '0.50'], [3, '4.00', '0.25'], [20, '8.00', '0.30'], [40, '16.00', '0.90']].each { age, fee, premium ->
            trade('VERIFIED', [fee: fee, settledAt: System.currentTimeMillis() - (age as long) * DAY])
            book('FEE', fee as String, age as long)
            book('PROTECTION_FEE', premium as String, age as long)
        }
        def after = adminService.dashboardStats()

        then:
        after.fees24h - before.fees24h == 2.50G
        after.fees7d - before.fees7d == 6.75G
        after.fees30d - before.fees30d == 15.05G

        and: 'the ledger rows of the same 30 days add up to it'
        after.fees30d - before.fees30d ==
            (after.feeRevenue30d - before.feeRevenue30d) + (after.protectionRevenue30d - before.protectionRevenue30d)
    }

    def "a card fee the user paid back does not read as a loss"() {
        given:
        def before = adminService.dashboardStats().netMargin30d

        when:
        book('PROCESSING_COST', '3.20', 1)
        book('PROCESSING_RECOVERY', '3.20', 1)

        then:
        adminService.dashboardStats().netMargin30d == before
    }

    def "stuck trades are the ones past their deadline by a day, and the queue lists the same ones"() {
        given:
        def now = System.currentTimeMillis()
        def before = adminService.dashboardStats().stuckTrades

        when:
        def seller = trade('PENDING_SELLER_SEND', [createdAt: now - 5 * DAY])
        def buyer = trade('PENDING_BUYER_CONFIRM', [createdAt: now - 12 * DAY, updatedAt: now - 10 * DAY])
        def onTime = [trade('PENDING_SELLER_ACCEPT', [createdAt: now - 2 * DAY]),
                      trade('PENDING_BUYER_CONFIRM', [createdAt: now - 9 * DAY, updatedAt: now - 7 * DAY]),
                      trade('VERIFIED', [createdAt: now - 60 * DAY, updatedAt: now - 60 * DAY])]
        def queue = adminService.listTrades('STUCK')*.id

        then:
        adminService.dashboardStats().stuckTrades == before + 2
        queue.containsAll([seller.id, buyer.id])
        !queue.any { it in onTime*.id }
    }

    def "steam prices out of date counts listed items with no fresh price, not items Steam does not sell"() {
        given:
        def now = System.currentTimeMillis()
        def before = adminService.dashboardStats().steamPrices
        def item = { Map o ->
            def i = items.save(new Item(name: 'OwnerDash ' + System.nanoTime(), category: 'Hats', rarity: 'Standard', supply: 1,
                lowestPrice: 1.00G, isListed: o.listed))
            if (o.status) items.updateSteamQuote(i.id, 1.00G, 1.00G, 1.00G, 5, o.status as String, 0, o.at as Long)
            madeItems << i
        }

        when:
        item(listed: true)                                                   // never asked
        item(listed: true, status: 'PRICED', at: now - 13 * 3_600_000L)      // too old
        item(listed: true, status: 'PRICED', at: now - 3_600_000L)           // fresh
        item(listed: true, status: 'NOT_LISTED', at: now - 13 * 3_600_000L)  // not sold on Steam
        item(listed: false)
        def after = adminService.dashboardStats().steamPrices

        then:
        after.outOfDate == before.outOfDate + 2
        after.listed == before.listed + 3
        after.lastAnswerAt >= now - 3_600_000L
    }

    def "tickets waiting counts only those that need a staff reply"() {
        given:
        def before = adminService.dashboardStats()

        when:
        ['WAITING_STAFF', 'WAITING_USER', 'RESOLVED'].each {
            madeTickets << tickets.save(new SupportTicket(userId: 1L, username: 'x', subject: 's', category: 'OTHER', status: it))
        }
        def after = adminService.dashboardStats()

        then:
        after.ticketsWaiting == before.ticketsWaiting + 1
        after.openTickets == before.openTickets + 2
    }
}

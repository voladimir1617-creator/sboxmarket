package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Transaction
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import com.sun.net.httpserver.HttpServer
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

/** Figures shown beside each other must be the same figure, straight after the
 *  change that moved them: no sweep runs in any of these. */
@SpringBootTest
@ActiveProfiles("test")
class FiguresAgreeDbSpec extends Specification {

    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired PurchaseService purchaseService
    @Autowired BidService bidService
    @Autowired SellService sellService
    @Autowired AdminService adminService
    @Autowired CsrService csrService
    @Autowired PlatformTransactionManager txManager
    @Autowired SteamPricePointRepository pointRepo

    static long seq = System.nanoTime() % 1_000_000_000L

    private SteamUser user(String balance = '1000.00', String role = 'USER') {
        def n = ++seq
        def u = userRepo.save(new SteamUser(steamId64: '7656118' + String.valueOf(n).padLeft(10, '0'),
            displayName: "f-${n}", role: role, tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: new BigDecimal(balance), currency: 'USD'))
        u
    }
    private Long walletId(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()).id }
    private Item item() {
        itemRepo.save(new Item(name: "Figure ${++seq}", category: 'Hats', rarity: 'Standard', lowestPrice: 0G))
    }
    private Listing row(SteamUser s, Item i, String price, Map more = [:]) {
        listingRepo.save(new Listing([item: i, sellerUserId: s.id, sellerName: 's', condition: '', price: new BigDecimal(price),
            status: 'ACTIVE', listingType: 'BUY_NOW'] + more))
    }
    private List figures(Item i) {
        def x = itemRepo.findById(i.id).get()
        [x.lowestPrice.toPlainString(), x.supply, x.isListed]
    }

    def "an item's lowest price and count follow every change of its listings"() {
        given:
        def s = user(); def b = user(); def i = item()

        when: "two copies go on sale"
        def cheap = row(s, i, '3')
        row(s, i, '5')
        then:
        figures(i) == ['3.00', 2, true]

        when: "the cheap one is bought"
        purchaseService.buy(walletId(b), b.id, cheap.id)
        then:
        figures(i) == ['5.00', 1, true]
        itemRepo.findById(i.id).get().totalSold == 1

        when: "someone lists a copy they own, then takes it down"
        def owned = row(s, i, '4', [status: 'SOLD', buyerUserId: b.id, soldAt: System.currentTimeMillis(), sellerUserId: null])
        def again = sellService.relist(b.id, 'b', owned.id, 2G, 'BUY_NOW', null, null, null, null)
        then:
        figures(i) == ['2.00', 2, true]

        when:
        sellService.cancelListing(b.id, again.id)
        then:
        figures(i) == ['5.00', 1, true]
    }

    def "a bid moves the figure of an item that is only on auction"() {
        given:
        def s = user(); def b = user(); def i = item()
        def a = row(s, i, '1', [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 86_400_000L])

        when:
        bidService.placeBid(b.id, 'b', a.id, 7G)

        then:
        figures(i) == ['7.00', 1, true]
    }

    def "the withdrawals waiting on staff come longest wait first"() {
        given:
        def u = user()
        def ask = { long at -> txRepo.save(new Transaction(walletId: walletId(u), type: 'WITHDRAW', status: 'PENDING',
            amount: 5G, currency: 'USD', createdAt: at, updatedAt: at)).id }
        def today = ask(System.currentTimeMillis())
        def old = ask(System.currentTimeMillis() - 3 * 86_400_000L)

        expect:
        adminService.listWithdrawals(null).findAll { it.id in [today, old] }*.id == [old, today]

        cleanup:
        txRepo.deleteAllById([today, old])
    }

    def "a staff ban takes the seller's copies out of the figures at once"() {
        given:
        def admin = user('0', 'ADMIN'); def s = user(); def i = item()
        row(s, i, '3')

        when:
        adminService.banUser(admin.id, s.id, 'selling things that are not theirs')

        then:
        figures(i) == ['0.00', 0, false]
    }

    def "a change that is rolled back moves nothing"() {
        given:
        def s = user(); def i = item()
        row(s, i, '3')

        when:
        new TransactionTemplate(txManager).executeWithoutResult { st ->
            row(s, i, '1'); listingRepo.flush(); st.setRollbackOnly()
        }

        then:
        figures(i) == ['3.00', 1, true]
    }

    def "saving an item read earlier does not undo a Steam price or a sale since"() {
        given:
        def i = item()
        def tt = new TransactionTemplate(txManager)
        tt.propagationBehavior = org.springframework.transaction.TransactionDefinition.PROPAGATION_REQUIRES_NEW

        when:
        new TransactionTemplate(txManager).executeWithoutResult {
            def held = itemRepo.findById(i.id).get()
            tt.executeWithoutResult {
                itemRepo.updateSteamQuote(i.id, 4G, 4G, 4G, 9, 'PRICED', 0, System.currentTimeMillis())
                itemRepo.incrementTotalSold(i.id)
            }
            held.lowestPrice = 2G
            itemRepo.save(held)
        }
        def after = itemRepo.findById(i.id).get()

        then:
        after.lowestPrice == 2G
        after.steamPrice == 4G
        after.totalSold == 1
    }

    def "a chargeback older than 500 transactions still counts for staff"() {
        given:
        def staff = user('0', 'ADMIN'); def u = user(); def w = walletId(u)
        long t = System.currentTimeMillis() - 86_400_000L
        def tx = { String status, String note, long at ->
            new Transaction(walletId: w, type: 'DEPOSIT', status: status, amount: 5G, currency: 'USD', description: note, createdAt: at)
        }
        txRepo.saveAll([tx('DISPUTED', 'card', t), tx('COMPLETED', 'card — DISPUTE_CLEARED by admin (ok)', t + 1), tx('COMPLETED', 'DISPUTE CLEARED?', t + 2)])
        txRepo.saveAll((10..510).collect { tx('COMPLETED', 'card', t + it) })

        expect:
        csrService.lookupUser(u.steamId64).matches[0].lifetimeDisputes == 2
        WalletSignals.lifetimeDisputes(txRepo, w) == 2
    }

    def "the Steam follower comes back after every kind of bad answer"() {
        given: "a local stand-in for Steam, answering from a script"
        def answers = []
        def server = HttpServer.create(new InetSocketAddress('127.0.0.1', 0), 0)
        server.createContext('/') { ex ->
            def (int code, String body, Map headers) = answers.remove(0)
            if (code == 0) { ex.close(); return }   // hangs up without a word
            headers?.each { k, v -> ex.responseHeaders.add(k as String, v as String) }
            def b = body.getBytes('UTF-8')
            ex.sendResponseHeaders(code, b.length ?: -1)
            ex.responseBody.write(b); ex.close()
        }
        server.start()
        long clock = 0
        def i = item()
        def only = Stub(ItemRepository) {
            findAll() >> { [itemRepo.findById(i.id).get()] }
            findById(_) >> { Long id -> itemRepo.findById(id) }
            updateSteamQuote(*_) >> { List a -> itemRepo.updateSteamQuote(*a) }
            updateSteamMiss(*_) >> { List a -> itemRepo.updateSteamMiss(*a) }
        }
        def f = new LocalSteam(itemRepository: only, pointRepository: pointRepo, steamSyncEnabled: true,
            base: "http://127.0.0.1:${server.address.port}", clock: { System.currentTimeMillis() + clock })
        def ok = { String p -> [200, "{\"success\":true,\"lowest_price\":\"\$$p\",\"median_price\":\"\$$p\",\"volume\":\"9\"}".toString(), null] }
        def tick = { f.syncPricesFromSteam(); itemRepo.findById(i.id).get() }

        when: "a good answer"
        answers << ok('2.00')
        def x = tick()
        long firstAt = x.steamUpdatedAt
        then:
        x.steamPrice == 2.00G

        when: "then five bad ones in a row, each asked no sooner than it should be"
        [[500, 'oops', null], [0, '', null], [200, '<html>', null], [502, '', null], [302, '', [Location: 'http://127.0.0.1:1/']]].each {
            answers << it
            clock += 8 * 3_600_000L
            x = tick()
        }
        then: "the old price is kept with its own age, and is too old to compare with"
        answers.isEmpty()
        x.steamUpdatedAt == firstAt
        f.lastRunSummary.failed == 5

        when: "Steam asks for a rest"
        answers << [429, '', ['Retry-After': '7200']]
        clock += 8 * 3_600_000L
        tick()
        clock += 3_600_000L
        answers << ok('3.00')
        tick()
        then: "nothing is asked meanwhile"
        answers.size() == 1

        when:
        clock += 2 * 3_600_000L
        x = tick()
        then: "and the price is followed again"
        answers.isEmpty()
        x.steamReference == 3.00G
        x.steamUpdatedAt > firstAt

        when: "our own database fails while the list is being read"
        clock += 8 * 3_600_000L
        def real = f.itemRepository
        f.itemRepository = Stub(ItemRepository) { findAll() >> { throw new RuntimeException('db away') } }
        f.requestRefresh()
        tick()
        f.itemRepository = real
        answers << ok('4.00')
        clock += 90_000L
        x = tick()
        then: "it carries on a minute later"
        x.steamReference == 4.00G

        cleanup:
        server?.stop(0)
    }

    static class LocalSteam extends SteamMarketPriceService {
        String base
        Closure<Long> clock
        protected long now() { clock() }
        protected Map ask(String url) {
            assert url.startsWith('https://steamcommunity.com/')
            super.ask(url.replace('https://steamcommunity.com', base))
        }
    }
}

package com.sboxmarket

import com.sboxmarket.config.GlobalExceptionHandler
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

/** Defects found reviewing the money and bidding changes before release.
 *  Real services and database. */
@SpringBootTest(properties = [
    'wallet.new-withdrawal-rules=true',
    'spring.datasource.url=jdbc:h2:mem:ship-review;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class ShipReviewDbSpec extends Specification {

    @Autowired BidService bidService
    @Autowired StripeService stripeService
    @Autowired GlobalExceptionHandler handler
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TransactionRepository txRepo
    @Autowired JdbcTemplate jdbc
    @Autowired PlatformTransactionManager txManager

    static final AtomicLong SEQ = new AtomicLong(1)
    static final long DAY_MS = 24L * 60L * 60L * 1000L

    private SteamUser user(BigDecimal balance = 100G) {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'),
            displayName: "s-${n}", role: 'USER', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Listing row(SteamUser seller, BigDecimal price, Map m = [:]) {
        def item = itemRepo.save(new Item(name: "Ship ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'] + m))
    }
    private Listing auction(SteamUser seller, BigDecimal price) {
        row(seller, price, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])
    }
    private void inOwnTx(Closure work) {
        def tt = new TransactionTemplate(txManager)
        tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        tt.executeWithoutResult { work() }
    }
    private Exception failure(Closure work) {
        try { new TransactionTemplate(txManager).executeWithoutResult { work() }; null } catch (Exception e) { e }
    }
    private Map answer(Exception e, String method, String uri) {
        def req = new MockHttpServletRequest(method, uri)
        def m = handler.class.methods.findAll { it.isAnnotationPresent(org.springframework.web.bind.annotation.ExceptionHandler) }
        def resolver = new org.springframework.web.method.annotation.ExceptionHandlerMethodResolver(org.springframework.util.ClassUtils.getUserClass(handler))
        def r = resolver.resolveMethod(e).invoke(handler, e, req)
        [status: r.statusCode.value(), code: r.body.code, message: r.body.message]
    }

    def "cancelling an auto-bid as a rival bids is a conflict, not a crash or a sold listing"() {
        given:
        def (seller, leader) = [user(0G), user(200G)]
        def a = auction(seller, 10G)
        def lead = bidService.placeBid(leader.id, 'l', a.id, 10G, 150G)

        when: 'the auction changes after the cancel read it'
        def e = failure {
            listingRepo.findById(a.id).get()
            inOwnTx { jdbc.update('UPDATE listings SET version = version + 1 WHERE id = ?', a.id) }
            bidService.cancelAutoBid(leader.id, lead.id)
        }
        def told = answer(e, 'POST', "/api/bids/auto/${lead.id}/cancel")

        then:
        told.status == 409
        told.code == 'BID_CONFLICT'
        told.message.contains('not cancelled')
    }

    def "changing a cap as a rival bids is a conflict, and the cap stays"() {
        given:
        def (seller, leader) = [user(0G), user(200G)]
        def a = auction(seller, 10G)
        bidService.placeBid(leader.id, 'l', a.id, 10G, 150G)

        when:
        def e = failure {
            listingRepo.findById(a.id).get()
            inOwnTx { jdbc.update('UPDATE listings SET version = version + 1 WHERE id = ?', a.id) }
            bidService.changeCap(leader.id, a.id, 20G)
        }
        def told = answer(e, 'POST', "/api/bids/auto/listing/${a.id}")

        then:
        told.status == 409
        told.code == 'BID_CONFLICT'
        told.message.contains('your cap was not changed')
    }

    def "a bank payment that cleared days after checkout is held from the day it arrived"() {
        given: 'started 5 days ago, credited just now'
        def u = user(100G)
        long now = System.currentTimeMillis()
        txRepo.save(new Transaction(walletId: wallet(u).id, type: 'DEPOSIT', status: 'COMPLETED', amount: 100G, currency: 'USD',
            stripeReference: 'cs_live_late', description: 'Deposit', createdAt: now - 5L * DAY_MS, updatedAt: now))

        when:
        def s = stripeService.withdrawalHoldSummary(wallet(u))

        then:
        s.nextFreeAt >= now + 7L * DAY_MS
    }
}

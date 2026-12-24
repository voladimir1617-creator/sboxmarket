package com.sboxmarket

import com.sboxmarket.controller.AdminController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.PendingFeature
import spock.lang.Specification
import spock.lang.Timeout

import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit

/**
 * A ban has to stick even when the market moves under it. Each case holds
 * another user's transaction open on a row the ban needs, starts the ban, and
 * commits first, so the ban always loses that row's version check.
 *
 * Also run against Postgres: BAN_RACE_DB_URL (plus user "postgres").
 */
@SpringBootTest(properties = [
    'spring.datasource.url=${BAN_RACE_DB_URL:jdbc:h2:mem:ban-race;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE}',
    'spring.datasource.driver-class-name=${BAN_RACE_DB_DRIVER:org.h2.Driver}',
    'spring.datasource.username=${BAN_RACE_DB_USER:sa}',
    'spring.jpa.database-platform=${BAN_RACE_DB_DIALECT:org.hibernate.dialect.H2Dialect}',
    'spring.datasource.hikari.maximum-pool-size=5'
])
@ActiveProfiles("test")
@Timeout(value = 90, unit = TimeUnit.SECONDS)
class BanRaceDbSpec extends Specification {

    @Autowired AdminController adminController
    @Autowired PurchaseService purchaseService
    @Autowired BidService bidService
    @Autowired TradeService tradeService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BidRepository bidRepo
    @Autowired TradeRepository tradeRepo
    @Autowired PlatformTransactionManager tm

    static long seq = System.nanoTime() % 1_000_000_000L

    private SteamUser user(String balance = '1000.00', String role = 'USER') {
        def n = ++seq
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'),
            displayName: "ban-${n}", role: role,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: new BigDecimal(balance), currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Listing listed(Map m = [:], SteamUser seller) {
        def it = itemRepo.save(new Item(name: "Ban ${++seq}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 10G, isListed: true, iconEmoji: 'H'))
        listingRepo.save(new Listing([item: it, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: 'ACTIVE', listingType: 'BUY_NOW'] + m))
    }
    private Listing auction(SteamUser seller) {
        listed(seller, listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L)
    }
    private Listing fresh(Listing l) { listingRepo.findById(l.id).get() }

    private void ban(SteamUser admin, SteamUser target) {
        def req = new MockHttpServletRequest()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, admin.id)
        adminController.ban(target.id, [reason: 'fraud'], req)
    }

    /** Runs {@code work} in a transaction that commits only after the ban has
     *  read the rows it is about to change. */
    private void banWhileOpen(SteamUser admin, SteamUser target, Closure work) {
        CompletableFuture<Void> banning = null
        new TransactionTemplate(tm).executeWithoutResult {
            work()
            listingRepo.flush()
            banning = CompletableFuture.runAsync { ban(admin, target) }
            Thread.sleep(1500)
        }
        banning.get(60, TimeUnit.SECONDS)
    }

    def "an admin can ban a seller they are buying from, at every step of the trade"() {
        given:
        def admin = user('100', 'ADMIN'); def crook = user(); def buyer = user()
        def l = listed(crook); def other = listed(crook)
        purchaseService.buy(wallet(admin).id, admin.id, l.id)
        purchaseService.buy(wallet(buyer).id, buyer.id, other.id)
        def mine = tradeRepo.findByListingId(l.id)
        if (accepted) tradeService.sellerAccept(crook.id, mine.id)
        if (sent) tradeService.sellerMarkSentByHand(crook.id, mine.id)

        when:
        ban(admin, crook)

        then: "the ban holds and everyone else's trade is refunded"
        userRepo.findById(crook.id).get().banned
        wallet(buyer).balance == 1000G
        tradeRepo.findById(mine.id).get().state == state
        wallet(admin).balance == (state == 'CANCELLED' ? 100G : 90G)

        where:
        accepted | sent  || state
        false    | false || 'CANCELLED'
        true     | false || 'PENDING_SELLER_SEND'
        true     | true  || 'PENDING_BUYER_CONFIRM'
    }

    // Known defect, not fixed yet: the ban answers with an error and rolls back.
    @PendingFeature
    def "a seller whose item sells at the moment of the ban is still banned, and the buyer refunded"() {
        given:
        def admin = user('0', 'ADMIN'); def crook = user(); def buyer = user()
        def l = listed(crook); def other = listed(crook)

        when:
        banWhileOpen(admin, crook) { purchaseService.buy(wallet(buyer).id, buyer.id, l.id) }

        then:
        userRepo.findById(crook.id).get().banned
        fresh(other).status == 'CANCELLED'
        tradeRepo.findAllByListingId(l.id)*.state == ['CANCELLED']
        wallet(buyer).balance == 1000G
    }

    // Known defect, not fixed yet: one lost race undoes the withdrawal on every auction.
    @PendingFeature
    def "a rival's bid landing during the ban does not leave the banned bidder leading"() {
        given:
        def admin = user('0', 'ADMIN'); def s = user(); def rival = user(); def crook = user()
        def contested = auction(s); def quiet = auction(s)
        bidService.placeBid(rival.id, 'r', quiet.id, 11G)
        [contested, quiet].each { bidService.placeBid(crook.id, 'c', it.id, 20G) }

        when:
        banWhileOpen(admin, crook) { bidService.placeBid(rival.id, 'r', contested.id, 30G) }

        then:
        fresh(contested).currentBidderId == rival.id
        fresh(contested).currentBid == 30G
        fresh(contested).bidCount == 1
        fresh(quiet).currentBidderId == rival.id
        fresh(quiet).currentBid == 11G
        bidRepo.findLiveBidsForUser(crook.id).isEmpty()
    }
}

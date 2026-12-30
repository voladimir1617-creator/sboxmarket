package com.sboxmarket

import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import groovy.json.JsonSlurper
import org.spockframework.spring.SpringSpy
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get

/** What a buyer in doubt is told: where the money is, what a dispute before
 *  sending stops, and that staff paid the seller. Real services and database. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:buyer-doubts;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@AutoConfigureMockMvc
@ActiveProfiles("test")
class BuyerDoubtsDbSpec extends Specification {

    static final AtomicLong SEQ = new AtomicLong(1)
    static final long DAY = 86_400_000L

    @Autowired MockMvc mvc
    @Autowired TradeService tradeService
    @Autowired ProfileService profileService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired TradeProtectionRepository protectionRepo
    @Autowired NotificationRepository notificationRepo
    @SpringSpy EmailService emailService

    private SteamUser user(String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656114' + String.valueOf(n).padLeft(10, '0'), displayName: "bd-${n}",
            role: role, email: "bd${n}@example.com", emailVerified: true, emailNotificationsEnabled: true))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Trade trade(SteamUser buyer, SteamUser seller, String state, BigDecimal price = 10G, long ageDays = 0) {
        def item = itemRepo.save(new Item(name: "Doubt ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        def l = listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'SOLD', listingType: 'BUY_NOW'))
        long at = System.currentTimeMillis() - ageDays * DAY
        tradeRepo.save(new Trade(listingId: l.id, itemId: item.id, itemName: item.name, buyerUserId: buyer.id, sellerUserId: seller.id,
            buyerWalletId: wallet(buyer).id, sellerWalletId: wallet(seller).id, price: price, feeAmount: 0.20G, state: state,
            createdAt: at, updatedAt: at))
    }
    private String bell(SteamUser u, String kind) {
        notificationRepo.findAll().findAll { it.userId == u.id && it.kind == kind }.max { it.id }?.body
    }

    def "a buyer sees the money still in escrow in the wallet and the profile, once"() {
        given:
        def (buyer, seller) = [user(), user()]
        ['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND', 'PENDING_BUYER_CONFIRM', 'DISPUTED'].each { trade(buyer, seller, it, 2G) }
        ['VERIFIED', 'CANCELLED'].each { trade(buyer, seller, it, 50G) }
        and: 'this one came back already: Trade Protection paid it'
        def paid = trade(buyer, seller, 'DISPUTED', 30G)
        protectionRepo.save(new TradeProtection(tradeId: paid.id, buyerUserId: buyer.id, feeAmount: 0.60G, coverageAmount: 30G, status: 'CLAIMED'))

        when:
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, viewer == 'buyer' ? buyer.id : seller.id)
        def res = mvc.perform(get('/api/wallet').session(session)).andReturn().response

        then:
        res.status == 200
        (new JsonSlurper().parseText(res.contentAsString).escrowAmount as BigDecimal) == held
        (profileService.buildProfile(viewer == 'buyer' ? buyer.id : seller.id).stats.purchasesInEscrow as BigDecimal) == held

        where:
        viewer   | held
        'buyer'  | 8G
        'seller' | 0G
    }

    def "a dispute by the #by before sending tells the other side the automatic refund stopped, and it did"() {
        given:
        def (buyer, seller) = [user(), user()]
        def t = trade(buyer, seller, 'PENDING_SELLER_SEND', 10G, 4)
        def (filer, other) = by == 'BUYER' ? [buyer, seller] : [seller, buyer]

        when:
        tradeService.dispute(filer.id, t.id, 'No answer')
        tradeService.sweepStaleSellerResponse()

        then:
        tradeRepo.findById(t.id).get().state == 'DISPUTED'
        bell(other, 'TRADE_DISPUTED').contains('the automatic refund is stopped until staff decide')

        where:
        by << ['BUYER', 'SELLER']
    }

    def "the 24-hour bell does not send the buyer into a dispute"() {
        given:
        def (buyer, seller) = [user(), user()]
        trade(buyer, seller, 'PENDING_SELLER_ACCEPT', 10G, 1)

        when:
        tradeService.sweepSlowSellerWarning()

        then:
        def body = bell(buyer, 'TRADE_SLOW_SELLER')
        body.contains("refunds you, so you don't have to do anything")
        !body.toLowerCase().contains('dispute')
    }

    def "staff paying the seller emails the buyer once; the buyer confirming does not"() {
        given:
        def (buyer, seller, admin) = [user(), user(), user('ADMIN')]
        def ruled = trade(buyer, seller, 'DISPUTED')
        def confirmed = trade(buyer, seller, 'PENDING_BUYER_CONFIRM')
        if (covered) protectionRepo.save(new TradeProtection(tradeId: ruled.id, buyerUserId: buyer.id, feeAmount: 0.25G, coverageAmount: 10G, status: 'CLAIMED'))

        when:
        tradeService.adminRelease(admin.id, ruled.id, 'Seen on Steam')
        tradeService.buyerConfirm(buyer.id, confirmed.id)
        try { tradeService.adminRelease(admin.id, ruled.id, 'again') } catch (Exception ignored) { }

        then:
        1 * emailService.sendTradeReleasedByStaff(buyer.email, _, ruled.itemName, { it == 9.8G }, ruled.id, 'Seen on Steam', covered)
        0 * emailService.sendTradeReleasedByStaff(*_)

        where:
        covered << [false, true]
    }

    def "the cart's Steam-hold line quotes the days the site really waits"() {
        given:
        def days = (new File('src/main/resources/application.yml').text =~ /TRADE_AUTO_RELEASE_DAYS:(\d+)/)[0][1]

        expect:
        new File('src/main/resources/static/js/app.js').text.contains("h(DeliveryBrief, { days: 3, confirmDays: ${days},")
        new File('src/main/resources/static/js/primitives.js').text.contains('`within ${span(confirmDays)} of it being marked sent.')
    }
}

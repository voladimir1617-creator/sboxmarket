package com.sboxmarket

import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.MediaType
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders as Req
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

/** What the wallet, the payouts card and the withdraw form say about sale
 *  money, against what the server then does. Real services and database. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:sale-money-life;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@AutoConfigureMockMvc
@ActiveProfiles("test")
class SaleMoneyLifeHttpSpec extends Specification {

    @Autowired MockMvc mvc
    @Autowired PurchaseService purchaseService
    @Autowired TradeService tradeService
    @Autowired TradeProtectionService protectionService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired StripeService stripeService

    static final AtomicLong SEQ = new AtomicLong(1)

    /** The test-money opt-in a local server gets from its environment. */
    private StripeService target
    private Object env

    def setup() {
        target = org.springframework.test.util.AopTestUtils.getUltimateTargetObject(stripeService)
        env = target.environment
        target.environment = SpecEnvs.creditOptedIn(['test'])
    }

    def cleanup() { target.environment = env }

    private SteamUser user(BigDecimal balance = 100G, String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656117' + String.valueOf(n).padLeft(10, '0'), role: role,
            displayName: "life-${n}", email: "life${n}@example.test", emailVerified: true,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }
    private BigDecimal balance(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()).balance }
    private Listing listing(SteamUser seller, BigDecimal price) {
        def item = itemRepo.save(new Item(name: "Life ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'))
    }
    private Trade sold(SteamUser seller, SteamUser buyer, BigDecimal price) {
        def l = listing(seller, price)
        purchaseService.buy(walletRepo.findByUsername("steam_${buyer.steamId64}".toString()).id, buyer.id, l.id)
        tradeRepo.findByListingId(l.id)
    }
    private Object call(MockHttpServletRequestBuilder req, SteamUser u, Map body = null) {
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        req.session(session)
        if (body != null) {
            req.cookie(new jakarta.servlet.http.Cookie('sbox_csrf', 'x' * 32)).header('X-CSRF-Token', 'x' * 32)
                .contentType(MediaType.APPLICATION_JSON).content(JsonOutput.toJson(body))
        }
        new JsonSlurper().parseText(mvc.perform(req).andReturn().response.contentAsString)
    }

    def "sale money that is still waiting can back a bid: the wallet counts it in both, and says how much there is"() {
        given:
        def (seller, buyer, rival) = [user(0G), user(), user()]
        def t = sold(seller, buyer, 50G)
        tradeService.sellerAccept(seller.id, t.id)
        tradeService.sellerMarkSentByHand(seller.id, t.id)
        tradeService.buyerConfirm(buyer.id, t.id)
        def auction = listing(rival, 40G)
        auction.listingType = 'AUCTION'
        auction.expiresAt = System.currentTimeMillis() + 3_600_000L
        listingRepo.save(auction)

        when:
        def bid = call(Req.post('/api/bids'), seller, [listingId: auction.id, amount: 40])
        def wallet = call(Req.get('/api/wallet'), seller)
        def payouts = call(Req.get('/api/wallet/payouts'), seller)

        then:
        bid.status == 'WINNING'
        [wallet.balance, wallet.heldAmount, wallet.bidsAmount] == [49.00, 49.00, 40.00]
        payouts.balance == 49.00
    }

    def "the wallet, the payouts card, the withdraw form and the sell form agree on the sale hold"() {
        given:
        def (seller, buyer) = [user(10G), user()]
        def t = sold(seller, buyer, 50G)
        tradeService.sellerAccept(seller.id, t.id)
        tradeService.sellerMarkSentByHand(seller.id, t.id)
        tradeService.buyerConfirm(buyer.id, t.id)

        when:
        def wallet = call(Req.get('/api/wallet'), seller)
        def payouts = call(Req.get('/api/wallet/payouts'), seller)
        def policy = call(Req.get('/api/listings/delivery-policy'), seller)
        def refused = call(Req.post('/api/wallet/withdraw'), seller, [amount: 10.01])

        then:
        wallet.balance == 59.00
        [wallet.withdrawableNow, payouts.available] == [10.00, 10.00]
        [wallet.heldAmount, payouts.held] == [49.00, 49.00]
        wallet.heldNextFreeAt == payouts.heldNextFreeAt
        [wallet.saleHoldDays, policy.saleHoldDays] == [8, 8]
        refused.code == 'WITHDRAW_SALE_HOLD'
        refused.message.contains('up to $10.00 now')

        and: 'the moment it names is never before the money is free, nor over a minute after'
        def named = java.time.LocalDateTime.parse((refused.message =~ /withdrawable on (.+) UTC/)[0][1] as String,
            java.time.format.DateTimeFormatter.ofPattern('d MMM yyyy, HH:mm', Locale.ENGLISH))
            .toInstant(java.time.ZoneOffset.UTC).toEpochMilli()
        named > wallet.heldNextFreeAt
        named <= wallet.heldNextFreeAt + 60_000L

        when: 'the amount every screen offers'
        def ok = call(Req.post('/api/wallet/withdraw'), seller, [amount: 10])

        then:
        ok.newBalance as BigDecimal == 49G
        balance(seller) == 49G
    }

    def "while a claimed cover is in dispute the screens offer nothing, because the withdrawal is refused"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def t = sold(seller, buyer, 20G)
        protectionService.enable(buyer.id, t.id)
        tradeService.sellerAccept(seller.id, t.id)
        tradeService.sellerMarkSentByHand(seller.id, t.id)
        tradeService.dispute(buyer.id, t.id, 'never came')

        when:
        def wallet = call(Req.get('/api/wallet'), buyer)
        def payouts = call(Req.get('/api/wallet/payouts'), buyer)
        def refused = call(Req.post('/api/wallet/withdraw'), buyer, [amount: 1])

        then:
        refused.code == 'WITHDRAW_CLAIM_HOLD'
        wallet.claimHoldCount == 1
        wallet.withdrawableNow == 0
        payouts.available == 0
        payouts.paused
    }

    def "a price that moved in the cart comes back as a sentence, not an object"() {
        given:
        def l = listing(user(0G), 12G)

        when:
        def out = call(Req.post('/api/cart/checkout'), user(), [listingIds: [l.id], expectedPrices: [(l.id as String): '11.50']])

        then:
        out.results[0].code == 'PRICE_CHANGED'
        out.results[0].error instanceof String
        out.results[0].error.startsWith('The price moved from $11.50 to $12.00')
    }

    def "an admin can't pay themselves for their own disputed sale, but can refund the buyer"() {
        given:
        def (seller, buyer) = [user(0G, 'ADMIN'), user(100G)]
        def t = sold(seller, buyer, 40G)
        tradeService.sellerAccept(seller.id, t.id)
        tradeService.sellerMarkSentByHand(seller.id, t.id)
        tradeService.dispute(buyer.id, t.id, 'never came')

        when:
        tradeService.adminRelease(seller.id, t.id, 'mine')

        then:
        def e = thrown(BadRequestException)
        e.code == 'OWN_TRADE'
        balance(seller) == 0G
        tradeRepo.findById(t.id).get().state == 'DISPUTED'

        when:
        tradeService.cancel(seller.id, t.id, 'giving in')

        then:
        balance(buyer) == 100G
        balance(seller) == 0G
        tradeRepo.findById(t.id).get().state == 'CANCELLED'
    }

    def "a seller who is not staff still can't close a dispute"() {
        given:
        def (seller, buyer) = [user(0G), user(100G)]
        def t = sold(seller, buyer, 40G)
        tradeService.dispute(buyer.id, t.id, 'hm')

        when:
        tradeService.cancel(seller.id, t.id, 'x')

        then:
        def e = thrown(BadRequestException)
        e.code == 'TRADE_DISPUTED'
        balance(buyer) == 60G
    }

    def "every help page quotes the hold the server uses"() {
        expect:
        ['src/main/resources/static/js/help-modal.js', 'src/main/resources/static/js/modals.js',
         'src/main/groovy/com/sboxmarket/controller/OpenGraphController.groovy'].every {
            def text = new File(it).text
            text.contains("${stripeService.saleHoldDays} days after the sale completes, because Steam can reverse a trade for 7 days; card deposits wait ${stripeService.cardHoldDays} days".toString())
        }
    }

    def "help and the outbid email say an outbid bidder can still win"() {
        expect:
        ['src/main/resources/static/js/help-modal.js', 'src/main/resources/static/js/modals.js',
         'src/main/groovy/com/sboxmarket/controller/OpenGraphController.groovy',
         'src/main/groovy/com/sboxmarket/service/EmailService.groovy'].every {
            new File(it).text.replaceAll(/\s+/, ' ').contains('the next highest bidder who can pay wins at their own bid')
        }
    }
}

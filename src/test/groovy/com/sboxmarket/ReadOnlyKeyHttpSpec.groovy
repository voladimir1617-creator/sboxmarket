package com.sboxmarket

import com.sboxmarket.config.ApiKeyAuthFilter
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.ApiKeyService
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get

/** A read-only key reads what its owner was told it reads, and changes nothing. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:ro-key;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@AutoConfigureMockMvc
@ActiveProfiles("test")
class ReadOnlyKeyHttpSpec extends Specification {

    static final AtomicLong SEQ = new AtomicLong(1)

    @Autowired MockMvc mvc
    @Autowired ApiKeyService apiKeyService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired TradeMessageRepository messageRepo
    @Autowired NotificationRepository bellRepo

    SteamUser buyer, seller
    Trade trade

    def setup() {
        buyer = user(); seller = user()
        def item = itemRepo.save(new Item(name: "RO ${SEQ.getAndIncrement()}".toString(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        def copy = listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: 'SOLD', listingType: 'BUY_NOW'))
        trade = tradeRepo.save(new Trade(listingId: copy.id, itemId: item.id, itemName: 'Hat', buyerUserId: buyer.id, sellerUserId: seller.id,
            buyerWalletId: wallet(buyer).id, sellerWalletId: wallet(seller).id, price: 10G, feeAmount: 0.20G, state: 'PENDING_BUYER_CONFIRM',
            tradeOfferUrl: buyer.tradeUrl))
        messageRepo.save(new TradeMessage(tradeId: trade.id, senderUserId: buyer.id, body: 'Sent yet?'))
        bellRepo.save(new Notification(userId: seller.id, kind: 'TRADE_MESSAGE', title: 'New message', refId: trade.id))
    }

    private SteamUser user() {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656112' + String.valueOf(n).padLeft(10, '0'), displayName: "ro-${n}".toString(),
            role: 'USER', email: "ro${n}@example.com".toString(), emailVerified: true,
            tradeUrl: "https://steamcommunity.com/tradeoffer/new/?partner=${n}&token=SECRET${n}".toString()))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}".toString(), balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private String key(String scope) { apiKeyService.create(seller.id, 'k', scope).token as String }
    private def read(String path, String token) {
        def b = get(URI.create(path))
        mvc.perform(token ? b.header('Authorization', "Bearer ${token}".toString())
            : b.sessionAttr(SteamAuthController.SESSION_USER_ID, seller.id)).andReturn().response
    }
    private Long readAt() { messageRepo.findAll().find { it.tradeId == trade.id }.readAt }
    private boolean bellUnread() { !bellRepo.findAll().find { it.userId == seller.id && it.kind == 'TRADE_MESSAGE' }.read }

    def "a read-only key can't read #path; a full-access key can"() {
        when:
        def ro = read(path, key('RO'))

        then:
        ro.status == 403
        ro.contentAsString.contains('API_KEY_FORBIDDEN')
        !ro.contentAsString.contains('@example.com')
        read(path, key('RW')).status == 200

        where:
        path << ['/api/profile/export', '/api/profile/me', '/api/profile/sign-in-history', '/api/auth/steam/me',
                 '/api/support/tickets', '/api/api-keys']
    }

    def "another spelling of a closed address (#path) is closed too"() {
        expect:
        ApiKeyAuthFilter.privateToReadOnlyKey(path)

        where:
        path << ['/api/profile;x=1/export', '/api/%70rofile/export', '//api//profile/', '/API/Support/tickets/1']
    }

    def "what the key page promises still answers, without anyone's email or trade link"() {
        when:
        def r = read(path.replace('ID', String.valueOf(trade.id)), key('RO'))

        then:
        r.status == 200
        !r.contentAsString.contains('SECRET')
        !r.contentAsString.contains('@example.com')

        where:
        path << ['/api/wallet', '/api/wallet/transactions', '/api/trades', '/api/trades/ID', '/api/trades/ID/messages',
                 '/api/listings', '/api/listings/my-stall', '/api/offers/incoming', '/api/buy-orders', '/api/cart',
                 '/api/watchlist', '/api/notifications']
    }

    def "the seller and a full-access key still get the buyer's trade link"() {
        expect:
        read('/api/trades', scope ? key(scope) : null).contentAsString.contains('SECRET')

        where:
        scope << ['RW', null]
    }

    def "a script reading the chat with a #scope key leaves it unread; its owner reading it does not"() {
        when:
        def r = read("/api/trades/${trade.id}/messages", key(scope))

        then:
        r.status == 200
        new JsonSlurper().parseText(r.contentAsString)*.body == ['Sent yet?']
        readAt() == null
        bellUnread()

        when:
        read("/api/trades/${trade.id}/messages", null)

        then:
        readAt() != null
        !bellUnread()

        where:
        scope << ['RO', 'RW']
    }

    def "the reference names every address closed to a read-only key"() {
        given:
        def html = new File('src/main/resources/static/api-reference.html').getText('UTF-8')
        def row = (html =~ /(?s)<li data-forbidden="ro">(.*?)<\/li>/)[0][1] as String

        expect:
        (row =~ /<code>(\/api[^<]*)<\/code>/).collect { it[1] as String }.toSet() == ApiKeyAuthFilter.READ_ONLY_PRIVATE_PREFIXES.toSet()
    }
}

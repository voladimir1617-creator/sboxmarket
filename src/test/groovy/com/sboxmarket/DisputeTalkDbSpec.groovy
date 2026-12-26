package com.sboxmarket

import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import jakarta.mail.internet.MimeMessage
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mail.javamail.JavaMailSender
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

/** What a dispute tells both sides, and that staff deciding it does what they
 *  were told. Real services and database; the mail server is a local fake. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:dispute-talk;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class DisputeTalkDbSpec extends Specification {

    static final AtomicLong SEQ = new AtomicLong(1)

    @Autowired TradeService tradeService
    @Autowired AdminService adminService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired TradeProtectionRepository protectionRepo
    @Autowired NotificationRepository notificationRepo

    private SteamUser user(String role = 'USER', String muted = '') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656115' + String.valueOf(n).padLeft(10, '0'), displayName: "dt-${n}",
            role: role, email: "dt${n}@example.com", emailVerified: true, emailNotificationsEnabled: true, mutedEmailKinds: muted))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Trade trade(SteamUser buyer, SteamUser seller) {
        def item = itemRepo.save(new Item(name: "Talk ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        def l = listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: 'SOLD', listingType: 'BUY_NOW'))
        tradeRepo.save(new Trade(listingId: l.id, itemId: item.id, itemName: item.name, buyerUserId: buyer.id, sellerUserId: seller.id,
            buyerWalletId: wallet(buyer).id, sellerWalletId: wallet(seller).id, price: 10G, feeAmount: 0.20G, state: 'PENDING_BUYER_CONFIRM'))
    }
    private Map row(SteamUser u, Trade t) { tradeService.listForUserWithCounterparty(u.id).find { it.id == t.id } }
    private Notification bell(SteamUser u, String kind) {
        notificationRepo.findAll().findAll { it.userId == u.id && it.kind == kind }.max { it.id }
    }

    def "both sides see who opened the dispute, and the accused is sent to the chat support reads"() {
        given:
        def (buyer, seller, admin, csr) = [user(), user(), user('ADMIN'), user('CSR')]
        def t = trade(buyer, seller)
        def (filer, other) = by == 'BUYER' ? [buyer, seller] : [seller, buyer]

        when:
        tradeService.dispute(filer.id, t.id, 'Wrong item')

        then:
        [row(buyer, t).disputedBy, row(seller, t).disputedBy] == [by, by]
        bell(other, 'TRADE_DISPUTED').path == "/profile?tab=trades&openChat=${t.id}"
        bell(other, 'TRADE_DISPUTED').body == '"Wrong item" Answer in the trade chat, where support can read it.'

        when: 'the accused answers there'
        tradeService.postMessage(t.id, other.id, 'Here is the offer')

        then: 'the admins who decide can read it, and only read it'
        tradeService.listMessages(t.id, admin.id)*.body == ['Here is the offer']

        when:
        tradeService.postMessage(t.id, admin.id, 'hello')

        then:
        thrown(ForbiddenException)

        where:
        by << ['BUYER', 'SELLER']
    }

    def "support decides for the #winner, cover paid: #covered, and the money goes where both were told"() {
        given:
        def (buyer, seller, admin) = [user(), user(), user('ADMIN')]
        def t = trade(buyer, seller)
        if (covered) protectionRepo.save(new TradeProtection(tradeId: t.id, buyerUserId: buyer.id, feeAmount: 0.25G, coverageAmount: 10G))
        tradeService.dispute(buyer.id, t.id, 'Never came')

        expect: 'nothing has moved but a paid cover'
        row(seller, t).protectionStatus == (covered ? 'CLAIMED' : null)
        [wallet(buyer).balance, wallet(seller).balance] == [covered ? 110G : 100G, 100G]

        when:
        winner == 'seller' ? adminService.forceReleaseTrade(admin.id, t.id, 'Offer shows it arrived')
                           : adminService.forceCancelTrade(admin.id, t.id, 'Never sent')

        then:
        [wallet(buyer).balance, wallet(seller).balance] == end
        [row(buyer, t).state, row(seller, t).state] == [state, state]
        [buyer, seller].every { bell(it, "TRADE_${state}")?.refId == t.id }
        row(seller, t).disputedBy == null

        and: 'the side that lost is told where the money went, with the staff note'
        winner == 'seller'
            ? bell(buyer, 'TRADE_VERIFIED').body == 'Staff released $10.00 from escrow to the seller. Staff note: Offer shows it arrived'
            : bell(seller, 'TRADE_CANCELLED').body == 'The buyer was refunded, so you are not paid. Admin: Never sent'

        where:
        winner   | covered || end            | state
        'seller' | false   || [100G, 109.8G] | 'VERIFIED'
        'buyer'  | false   || [110G, 100G]   | 'CANCELLED'
        'seller' | true    || [100G, 109.8G] | 'VERIFIED'
        'buyer'  | true    || [110G, 100G]   | 'CANCELLED'
    }

    def "a muted email category is withheld through a whole dispute; other people still get theirs"() {
        given: 'the real email service in front of a mail server that only records'
        def sent = new CopyOnWriteArrayList<String>()
        def mail = Stub(JavaMailSender) {
            createMimeMessage() >> { new MimeMessage((jakarta.mail.Session) null) }
            send(_ as MimeMessage) >> { MimeMessage m -> sent << (m.allRecipients[0].toString() + ' ' + m.subject) }
        }
        def service = new EmailService(mailSender: mail, smtpHost: 'smtp.example.com', fromAddress: 'no-reply@example.com',
            unsubscribeSecret: 'test-secret', publicUrl: 'https://skinbox.example')
        service.init()
        def real = tradeService.emailService
        tradeService.emailService = service
        def (admin, buyer) = [user('ADMIN'), user()]
        def (quiet, other, open) = [user('USER', 'TRADES'), user('USER', 'AUCTIONS,WATCHLIST'), user()]

        when:
        [quiet, other, open].each {
            def t = trade(buyer, it)
            tradeService.dispute(buyer.id, t.id, 'Wrong item')
            adminService.forceCancelTrade(admin.id, t.id, 'Refunded')
        }
        service.awaitSmtpForTests()
        def to = { SteamUser u -> sent.findAll { it.startsWith(u.email + ' ') }.collect { it.substring(u.email.length() + 1) } }

        then:
        to(quiet) == []
        to(other).size() == 2
        to(open).size() == 2
        to(open)[0].startsWith('Trade dispute')

        cleanup:
        tradeService.emailService = real
    }
}

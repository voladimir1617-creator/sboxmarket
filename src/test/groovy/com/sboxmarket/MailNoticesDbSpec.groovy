package com.sboxmarket

import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import jakarta.mail.Session
import jakarta.mail.internet.MimeMessage
import org.spockframework.spring.SpringBean
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.mail.javamail.JavaMailSender
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

/** Emails that were lost, untrue or never written: two copies of one item,
 *  a ban's reason sent to strangers, deadlines and money told by a bell only. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:mail-notices;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
    'spring.mail.host=smtp.example.test', 'management.health.mail.enabled=false'
])
@ActiveProfiles("test")
class MailNoticesDbSpec extends Specification {

    static final AtomicLong SEQ = new AtomicLong(1)
    static final long DAY = 24L * 60L * 60L * 1000L

    List<MimeMessage> sent = Collections.synchronizedList([])
    @SpringBean JavaMailSender mailSender = Stub(JavaMailSender) {
        createMimeMessage() >> { new MimeMessage((Session) null) }
        send(_ as MimeMessage) >> { MimeMessage m -> sent << m }
    }
    @Autowired EmailService emailService
    @Autowired TradeService tradeService
    @Autowired PurchaseService purchaseService
    @Autowired AdminService adminService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired NotificationRepository noteRepo
    @Autowired JdbcTemplate jdbc

    private List<String> mails(SteamUser to, String subject) {
        emailService.awaitSmtpForTests()
        sent.findAll { it.allRecipients*.toString().contains(to.email) && it.subject.startsWith(subject) }*.content*.toString()
    }
    private List<Notification> bells(SteamUser u, String title) {
        noteRepo.findAll().findAll { it.userId == u.id && it.title.startsWith(title) }
    }
    private SteamUser user(String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656114' + String.valueOf(n).padLeft(10, '0'), displayName: "mn-${n}".toString(),
            role: role, email: "mn${n}@example.com".toString(), emailVerified: true, emailNotificationsEnabled: true,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abcdefgh'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}".toString(), balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Item item() {
        itemRepo.save(new Item(name: "Notice ${SEQ.getAndIncrement()}".toString(), category: 'Hats', rarity: 'Standard',
            supply: 9, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
    }
    private Listing listing(Item i, SteamUser seller, String status = 'ACTIVE') {
        listingRepo.save(new Listing(item: i, sellerUserId: seller?.id, sellerName: seller?.displayName ?: 'SkinBox', condition: '',
            price: 15G, status: status, listingType: 'BUY_NOW'))
    }
    private Trade trade(Item i, SteamUser buyer, SteamUser seller, String state) {
        tradeRepo.save(new Trade(listingId: listing(i, seller, 'SOLD').id, itemId: i.id, itemName: i.name, buyerUserId: buyer.id,
            sellerUserId: seller.id, buyerWalletId: wallet(buyer).id, sellerWalletId: wallet(seller).id, price: 15G, feeAmount: 0.30G, state: state))
    }
    private void age(Trade t, double days) {
        long at = System.currentTimeMillis() - (long) (days * DAY)
        jdbc.update('update trades set created_at = ?, updated_at = ? where id = ?', at, at, t.id)
    }

    def "two copies bought together send two receipts, #kind"() {
        given:
        def buyer = user()
        def seller = house ? null : user()
        def i = item()

        when:
        2.times { purchaseService.buy(wallet(buyer).id, buyer.id, listing(i, seller).id) }

        then:
        mails(buyer, 'Purchase confirmed').toSet().size() == 2

        where:
        house << [false, true]
        kind = house ? "SkinBox's own" : "a seller's"
    }

    def "two sales of one item that end together send two emails to each side, and a repeat none"() {
        given:
        def (buyer, seller) = [user(), user()]
        def i = item()

        when:
        2.times { tradeService.buyerConfirm(buyer.id, trade(i, buyer, seller, 'PENDING_BUYER_CONFIRM').id) }
        def cancelled = (1..2).collect { trade(i, buyer, seller, 'PENDING_SELLER_ACCEPT') }
        cancelled.each { tradeService.cancel(buyer.id, it.id, 'changed my mind') }
        emailService.sendTradeCancelled(buyer.email, buyer.displayName, i.name, 'changed my mind', 'buyer', cancelled[0].id)

        then:
        mails(seller, 'Sale completed').size() == 2
        mails(seller, 'Trade cancelled').size() == 2
        mails(buyer, 'Trade cancelled').size() == 2
        mails(buyer, 'Trade cancelled').any { it.contains("(trade #${cancelled[0].id})") }
    }

    def "a ban tells both sides of an open trade the truth and keeps staff's reason"() {
        given:
        def (admin, buyer, seller) = [user('ADMIN'), user(), user()]
        def t = trade(item(), buyer, seller, 'PENDING_SELLER_ACCEPT')
        def banned = sellerBanned ? seller : buyer
        def other = sellerBanned ? buyer : seller

        when:
        adminService.banUser(admin.id, banned.id, 'Fraud ring 7')
        def toOther = mails(other, 'Trade cancelled')
        def toBanned = mails(banned, 'Trade cancelled')

        then:
        tradeRepo.findById(t.id).get().state == 'CANCELLED'
        toOther.size() == 1
        toOther[0].contains("The ${sellerBanned ? 'seller' : 'buyer'}'s account was suspended by SkinBox staff.")
        toBanned.size() == 1
        toBanned[0].contains('Your account was suspended by SkinBox staff.')
        !toBanned[0].contains('Relist it')
        !(toOther + toBanned + bells(other, '')*.body).any { it?.contains('Fraud ring') }

        where:
        sellerBanned << [true, false]
    }

    def "the buyer is asked once, in the last day before the seller is paid"() {
        given:
        def (buyer, seller) = [user(), user()]
        def t = trade(item(), buyer, seller, 'PENDING_BUYER_CONFIRM')
        age(t, days)

        when:
        2.times { tradeService.sweepConfirmSoon() }

        then:
        mails(buyer, 'Did it arrive?').size() == told
        bells(buyer, 'Did it arrive?').size() == told
        tradeRepo.findById(t.id).get().state == 'PENDING_BUYER_CONFIRM'

        where:
        days | told
        6.5  | 0
        7.5  | 1
        8.5  | 0
    }

    def "a seller who has not sent after a day is emailed once"() {
        given:
        def (buyer, seller) = [user(), user()]
        def t = trade(item(), buyer, seller, 'PENDING_SELLER_SEND')
        age(t, 1.2)

        when:
        2.times { tradeService.sweepSlowSellerWarning() }

        then:
        mails(seller, 'Buyer is waiting').size() == 1
        mails(seller, 'Buyer is waiting')[0].contains('Send the Steam trade offer now')
    }

    def "money staff move by hand is emailed, without their note"() {
        given:
        def (admin, owner) = [user('ADMIN'), user()]

        when:
        adminService.creditWallet(admin.id, owner.id, -7.50G, 'internal: case 12')
        def got = mails(owner, 'Wallet adjusted by staff · -$7.50')

        then:
        got.size() == 1
        got[0].contains('took $7.50 (USD) from your wallet')
        got[0].contains('$92.50')
        !got[0].contains('case 12')
    }

    def "a seller whose listing staff remove is emailed why"() {
        given:
        def (admin, seller) = [user('ADMIN'), user()]
        def l = listing(item(), seller)

        when:
        adminService.forceCancelListing(admin.id, l.id, 'Wrong item')

        then:
        mails(seller, 'Listing removed by staff').size() == 1
        mails(seller, 'Listing removed by staff')[0].contains('Reason: Wrong item')
    }

    def "an outbid email speaks of an auto-bid only to somebody who had one"() {
        given:
        def u = user()

        when:
        emailService.sendAuctionOutbid(u.email, 'A', 'Hat', 9G, '/item/1', had)

        then:
        mails(u, 'Outbid')[0].contains('An auto-bid you set earlier') == had

        where:
        had << [true, false]
    }

    def "a part refund does not read as a small deposit"() {
        given:
        def u = user()

        when:
        emailService.sendRefundIssued(u.email, 'A', 5G, 45G)

        then:
        mails(u, 'Deposit refunded')[0].contains('$5.00 (USD) of your SkinBox deposit has been refunded')
    }
}

package com.sboxmarket

import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import jakarta.mail.Session
import jakarta.mail.internet.MimeMessage
import org.spockframework.spring.SpringBean
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.jdbc.datasource.DelegatingDataSource
import org.springframework.mail.javamail.JavaMailSender
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

import javax.sql.DataSource
import java.sql.Connection
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * A server stopped hard right after a trade step was saved never rang the
 * bells, sent the emails or counted the sale. The next one does, once.
 *
 * The stop is played by {@code Cut 'down'}: the save lands, its answer and every
 * connection after it are lost, so nothing that waited for the commit happens.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:owed-work;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
    'spring.mail.host=smtp.example.test', 'management.health.mail.enabled=false',
    'owed-work.initial-delay-ms=86400000'
])
@ActiveProfiles("test")
class OwedWorkDbSpec extends Specification {

    @TestConfiguration
    static class Config {
        @Bean static BeanPostProcessor cuttable() {
            new BeanPostProcessor() {
                @Override Object postProcessAfterInitialization(Object bean, String name) {
                    if (!(bean instanceof DataSource)) return bean
                    new DelegatingDataSource((DataSource) bean) {
                        @Override Connection getConnection() {
                            if (SaleLandedAnywayHttpSpec.Cut.DOWN.get()) throw new java.sql.SQLException('Connection refused', '08001')
                            SaleLandedAnywayHttpSpec.Cut.wrap(super.getConnection())
                        }
                    }
                }
            }
        }
    }

    static final AtomicLong SEQ = new AtomicLong(1)

    List<MimeMessage> sent = Collections.synchronizedList([])
    @SpringBean JavaMailSender mailSender = Stub(JavaMailSender) {
        createMimeMessage() >> { new MimeMessage((Session) null) }
        send(_ as MimeMessage) >> { MimeMessage m -> sent << m }
    }
    @Autowired OwedWork owedWork
    @Autowired OwedWorkSweep sweeper
    @Autowired EmailService emailService
    @Autowired NotificationService notificationService
    @Autowired PurchaseService purchaseService
    @Autowired TradeService tradeService
    @Autowired AdminService adminService
    @Autowired SeedService seedService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired JdbcTemplate jdbc
    @Autowired PlatformTransactionManager tm

    SteamUser buyer, seller, admin

    def setup() {
        jdbc.update('delete from fraud_signal_claims')
        jdbc.update("update steam_users set role='USER'")
        sweeper.minAgeMs = -1000L
        (buyer, seller, admin) = [user(), user(), user('ADMIN')]
    }
    def cleanup() { up() }

    private static void up() { SaleLandedAnywayHttpSpec.Cut.with { NEXT.remove(); ON.remove(); DOWN.remove() } }

    private SteamUser user(String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656114' + String.valueOf(n).padLeft(10, '0'), displayName: "ow-${n}".toString(),
            role: role, email: "ow${n}@example.com".toString(), emailVerified: true, emailNotificationsEnabled: true,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}".toString(), balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Listing listing() {
        def item = itemRepo.save(new Item(name: "Owed ${SEQ.getAndIncrement()} é".toString(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 5, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: 'ACTIVE', listingType: 'BUY_NOW', rarityScore: 0G))
    }
    private Trade buy() {
        def l = listing()
        purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
        tradeRepo.findByListingId(l.id)
    }
    private void killedAfter(Closure step) {
        SaleLandedAnywayHttpSpec.Cut.NEXT.set('down')
        try { step() } catch (Exception ignored) { }
        up()
    }
    private List<String> bells(SteamUser u, Long tradeId) {
        jdbc.queryForList('select kind from notifications where user_id=? and ref_id=? order by id', String, u.id, tradeId)
    }
    private List<String> mails(SteamUser u) {
        emailService.awaitSmtpForTests()
        sent.findAll { it.allRecipients*.toString().contains(u.email) }*.subject*.replaceAll(' ·.*', '')
    }
    private int sold(Trade t) { itemRepo.findById(t.itemId).get().totalSold }
    private int notes() { jdbc.queryForObject("select count(*) from fraud_signal_claims where signature like 'owed:%'", Integer) }
    private int staffLines(Trade t, String event) {
        jdbc.queryForObject('select count(*) from audit_log where resource_id=? and event_type=?', Integer, t.id, event)
    }

    def "a sale saved just before a hard stop is announced and counted by the next server, once"() {
        given:
        def l = listing()

        when:
        killedAfter { purchaseService.buy(wallet(buyer).id, buyer.id, l.id) }
        def t = tradeRepo.findByListingId(l.id)

        then: 'the sale is there and nobody knows'
        t.state == 'PENDING_SELLER_ACCEPT'
        bells(seller, t.id) == []
        sold(t) == 5

        when:
        3.times { sweeper.sweep() }

        then:
        bells(seller, t.id) == ['TRADE_REQUESTED']
        bells(buyer, t.id) == ['TRADE_OPENED']
        mails(seller).count { it.startsWith('New sale') } == 1
        mails(buyer).size() == 1
        sold(t) == 6
        notes() == 0

        and: 'in the words of the sale, whole'
        def bell = jdbc.queryForMap("select title, body from notifications where kind='TRADE_REQUESTED' and ref_id=?", t.id)
        bell.TITLE == "New sale · ${t.itemName}".toString()
        (bell.BODY as String).startsWith("${buyer.displayName} bought it for \$10.00")
    }

    def "a #step saved just before a hard stop still reaches both sides once"() {
        given:
        def t = buy()
        if (step != 'cancel') {
            tradeService.sellerAccept(seller.id, t.id)
            tradeService.sellerMarkSentByHand(seller.id, t.id)
        }
        if (step.startsWith('staff')) tradeService.dispute(buyer.id, t.id, 'Nothing arrived')
        jdbc.update('delete from notifications')
        emailService.awaitSmtpForTests(); sent.clear()

        when:
        killedAfter {
            switch (step) {
                case 'cancel':        tradeService.cancel(seller.id, t.id, 'Lost it'); break
                case 'payout':        tradeService.buyerConfirm(buyer.id, t.id); break
                case 'dispute':       tradeService.dispute(buyer.id, t.id, 'Nothing arrived'); break
                case 'staff release': adminService.forceReleaseTrade(admin.id, t.id, 'Seen on Steam'); break
                case 'staff cancel':  adminService.forceCancelTrade(admin.id, t.id, 'Not delivered'); break
            }
        }

        then:
        tradeRepo.findById(t.id).get().state == state
        [buyer, seller, admin].every { bells(it, t.id) == [] }
        staffLines(t, 'TRADE_FORCE_RELEASED') == (step == 'staff release' ? 1 : 0)
        staffLines(t, 'TRADE_FORCE_CANCELLED') == (step == 'staff cancel' ? 1 : 0)

        when:
        3.times { sweeper.sweep() }

        then:
        bells(buyer, t.id) == toBuyer
        bells(seller, t.id) == toSeller
        bells(admin, t.id) == toStaff
        mails(seller).size() == 1
        sold(t) == (state == 'CANCELLED' ? 5 : 6)
        notes() == 0

        where:
        step            | state       | toBuyer             | toSeller            | toStaff
        'cancel'        | 'CANCELLED' | ['TRADE_CANCELLED'] | ['TRADE_CANCELLED'] | []
        'payout'        | 'VERIFIED'  | []                  | ['TRADE_VERIFIED']  | []
        'dispute'       | 'DISPUTED'  | []                  | ['TRADE_DISPUTED']  | ['TRADE_DISPUTED']
        'staff release' | 'VERIFIED'  | ['TRADE_VERIFIED']  | ['TRADE_VERIFIED']  | []
        'staff cancel'  | 'CANCELLED' | ['TRADE_CANCELLED'] | ['TRADE_CANCELLED'] | []
    }

    def "a sale announced the normal way is not announced again, also when the bell was deleted"() {
        when:
        def t = buy()

        then:
        bells(seller, t.id) == ['TRADE_REQUESTED']
        notes() == 0

        when:
        jdbc.update('delete from notifications where user_id=?', seller.id)
        sweeper.sweep()

        then:
        bells(seller, t.id) == []
        mails(seller).size() == 1
        sold(t) == 6
    }

    def "a trade from before the notes is left alone"() {
        given:
        def l = listing()
        def t = tradeRepo.save(new Trade(listingId: l.id, itemId: l.item.id, itemName: 'Old', buyerUserId: buyer.id, sellerUserId: seller.id,
            buyerWalletId: wallet(buyer).id, sellerWalletId: wallet(seller).id, price: 10G, feeAmount: 0.20G))

        when:
        sweeper.sweep()

        then:
        bells(seller, t.id) == []
        mails(seller) == []
        sold(t) == 5
    }

    def "a step that is rolled back leaves no note"() {
        given:
        def l = listing()

        when:
        new TransactionTemplate(tm).executeWithoutResult {
            purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
            it.setRollbackOnly()
        }

        then:
        notes() == 0
    }

    def "the bell that is on its way while the sweep looks is rung by one of them"() {
        given: 'a note whose own bell is half way through its transaction'
        def note = null
        new TransactionTemplate(tm).executeWithoutResult {
            note = owedWork.owe('bell', 7L, [user: seller.id, about: 'TRADE_REQUESTED', title: 'New sale', body: 'é' * 180, ref: 7L, path: '/p'])
        }
        def taken = new CountDownLatch(1), finish = new CountDownLatch(1)
        def own = Thread.start {
            owedWork.doOnce(note) {
                notificationService.ringOwed(note.work)
                taken.countDown()
                finish.await(20, TimeUnit.SECONDS)
            }
        }
        taken.await(20, TimeUnit.SECONDS)

        when:
        def sweeps = (1..2).collect { Thread.start { sweeper.sweep() } }
        Thread.sleep(500)
        finish.countDown()
        (sweeps + own)*.join(20_000)

        then:
        note.rows.size() == 3
        bells(seller, 7L) == ['TRADE_REQUESTED']
        notes() == 0
    }

    def "ringing a sale again leaves the bell of a later step alone"() {
        given: "a sale nobody rang for yet, cancelled before the server rang it again"
        def t = buy()
        jdbc.update('delete from notifications')
        new TransactionTemplate(tm).executeWithoutResult {
            ['TRADE_REQUESTED', 'TRADE_OPENED', 'TRADE_CANCELLED'].each {
                owedWork.owe('bell', t.id, [user: seller.id, about: it, title: it, body: 'é' * 180, ref: t.id, path: '/p'])
            }
        }

        when:
        tradeService.ringSaleAgain(t.listingId)
        sweeper.sweep()

        then: "the sale is told once, by this call, and the cancel by the sweep"
        bells(seller, t.id) == ['TRADE_REQUESTED', 'TRADE_CANCELLED']
        notes() == 0
    }

    def "a bell that could not be saved is rung by the sweep"() {
        given:
        def l = listing()

        when: 'the database goes away between the sale and its bells'
        new TransactionTemplate(tm).executeWithoutResult {
            org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                new org.springframework.transaction.support.TransactionSynchronization() {
                    @Override int getOrder() { Integer.MIN_VALUE }
                    @Override void afterCommit() { SaleLandedAnywayHttpSpec.Cut.DOWN.set(true) }
                })
            purchaseService.buy(wallet(buyer).id, buyer.id, l.id)
        }
        up()
        def t = tradeRepo.findByListingId(l.id)
        sweeper.sweep()

        then:
        bells(seller, t.id) == ['TRADE_REQUESTED']
        mails(seller).size() == 1
        sold(t) == 6
    }

    def "old news is dropped, the count is not, and a muted email stays unsent"() {
        given:
        def l = listing()
        killedAfter { purchaseService.buy(wallet(buyer).id, buyer.id, l.id) }
        def t = tradeRepo.findByListingId(l.id)
        if (age) jdbc.update('update fraud_signal_claims set claimed_at = claimed_at - ?', age)
        seller.mutedEmailKinds = 'TRADES'
        userRepo.save(seller)

        when:
        sweeper.sweep()

        then:
        bells(seller, t.id).size() == rung
        mails(seller) == []
        sold(t) == 6
        notes() == 0

        where:
        age                | rung
        0L                 | 1
        13L * 3_600_000L   | 0
    }

    def "a sale the start-up recount already counted is not counted again"() {
        given:
        def l = listing()
        l.item.totalSold = 0
        itemRepo.save(l.item)
        killedAfter { purchaseService.buy(wallet(buyer).id, buyer.id, l.id) }

        when:
        seedService.reconcileSeededTotalSold()
        sweeper.sweep()

        then:
        itemRepo.findById(l.item.id).get().totalSold == 1
    }
}

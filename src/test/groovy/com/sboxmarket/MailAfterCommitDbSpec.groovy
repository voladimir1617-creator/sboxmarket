package com.sboxmarket

import com.sboxmarket.config.AfterCommitWork
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import jakarta.mail.Session
import jakarta.mail.internet.MimeMessage
import org.spockframework.spring.SpringBean
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.jdbc.datasource.DelegatingDataSource
import org.springframework.mail.javamail.JavaMailSender
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

import javax.sql.DataSource
import java.sql.Connection
import java.util.concurrent.atomic.AtomicLong

/** An email can't be taken back, so one about a payout, a refund or a sale
 *  goes out once it is saved, and not at all when it was not. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:mail-commit;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
    'spring.mail.host=smtp.example.test', 'management.health.mail.enabled=false'
])
@ActiveProfiles("test")
class MailAfterCommitDbSpec extends Specification {

    @TestConfiguration
    static class Config {
        @Bean static BeanPostProcessor cuttable() {
            new BeanPostProcessor() {
                @Override Object postProcessAfterInitialization(Object bean, String name) {
                    if (!(bean instanceof DataSource)) return bean
                    new DelegatingDataSource((DataSource) bean) {
                        @Override Connection getConnection() { SaleLandedAnywayHttpSpec.Cut.wrap(super.getConnection()) }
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
    @Autowired EmailService emailService
    @Autowired TradeService tradeService
    @Autowired PlatformTransactionManager tm
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired AdminService adminService
    @Autowired CsrService csrService
    @Autowired SupportTicketRepository ticketRepo

    def cleanup() { SaleLandedAnywayHttpSpec.Cut.NEXT.remove(); SaleLandedAnywayHttpSpec.Cut.ON.remove() }

    private List<String> mails(String to = null) {
        emailService.awaitSmtpForTests()
        sent.findAll { to == null || it.allRecipients*.toString().contains(to) }*.subject
    }
    private SteamUser user(String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656113' + String.valueOf(n).padLeft(10, '0'), displayName: "mc-${n}".toString(),
            role: role, email: "mc${n}@example.com".toString(), emailVerified: true, emailNotificationsEnabled: true))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}".toString(), balance: 100G, currency: 'USD'))
        u
    }
    private Wallet wallet(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}".toString()) }
    private Trade trade(SteamUser buyer, SteamUser seller, String state) {
        def item = itemRepo.save(new Item(name: "Mail ${SEQ.getAndIncrement()}".toString(), category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        def l = listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: 'SOLD', listingType: 'BUY_NOW'))
        tradeRepo.save(new Trade(listingId: l.id, itemId: item.id, itemName: item.name, buyerUserId: buyer.id, sellerUserId: seller.id,
            buyerWalletId: wallet(buyer).id, sellerWalletId: wallet(seller).id, price: 10G, feeAmount: 0.20G, state: state))
    }

    def "a staff #step whose save was lost emails nobody, and the one that is saved emails both once"() {
        given:
        def (buyer, seller, admin) = [user(), user(), user('ADMIN')]
        def t = trade(buyer, seller, 'DISPUTED')
        def act = { step == 'release' ? tradeService.adminRelease(admin.id, t.id, 'Seen on Steam')
                                      : tradeService.cancel(admin.id, t.id, 'Not delivered') }

        when:
        SaleLandedAnywayHttpSpec.Cut.NEXT.set('gone')
        act()

        then:
        thrown(Exception)
        tradeRepo.findById(t.id).get().state == 'DISPUTED'
        [wallet(buyer).balance, wallet(seller).balance] == [100.00G, 100.00G]
        mails() == []

        when: 'staff press again'
        act()

        then:
        tradeRepo.findById(t.id).get().state == after
        mails(buyer.email).size() == 1
        mails(seller.email).size() == 1

        where:
        step      | after
        'release' | 'VERIFIED'
        'cancel'  | 'CANCELLED'
    }

    def "a release that was saved behind a cut connection still emails both sides once"() {
        given:
        def (buyer, seller, admin) = [user(), user(), user('ADMIN')]
        def t = trade(buyer, seller, 'DISPUTED')

        when:
        SaleLandedAnywayHttpSpec.Cut.NEXT.set('landed')
        try { tradeService.adminRelease(admin.id, t.id, 'Seen on Steam') } catch (Exception ignored) { }

        then:
        tradeRepo.findById(t.id).get().state == 'VERIFIED'
        mails(buyer.email).size() == 1
        mails(seller.email).size() == 1
    }

    def "a #role ticket reply that was #cut behind a cut connection emails the user #mails time(s)"() {
        given:
        def (owner, staff) = [user(), user(role)]
        def t = ticketRepo.save(new SupportTicket(userId: owner.id, username: 'o', subject: 'Help', status: 'WAITING_STAFF'))
        SaleLandedAnywayHttpSpec.Cut.ON.set(/^insert into support_messages /)

        when:
        SaleLandedAnywayHttpSpec.Cut.NEXT.set(cut)
        try {
            role == 'ADMIN' ? adminService.staffReply(staff.id, t.id, 'Done') : csrService.reply(staff.id, t.id, 'Done')
        } catch (Exception ignored) { }

        then:
        this.mails(owner.email).size() == mails

        where:
        role    | cut      | mails
        'ADMIN' | 'landed' | 1
        'CSR'   | 'landed' | 1
        'ADMIN' | 'gone'   | 0
    }

    def "in a transaction the email waits for the commit"() {
        when:
        List<String> during = null
        new TransactionTemplate(tm).executeWithoutResult { status ->
            emailService.sendSaleCompleted('a@example.com', 'A', 'Hat', 9G, '/wallet')
            during = mails()
            if (undone) status.setRollbackOnly()
        }

        then:
        during == []
        mails().size() == (undone ? 0 : 1)

        where:
        undone << [false, true]
    }

    def "an email sent by work that itself runs after the commit is not lost"() {
        when:
        new TransactionTemplate(tm).executeWithoutResult {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override void afterCommit() { emailService.sendAuctionOutbid('b@example.com', 'B', 'Hat', 9G, null) }
            })
            AfterCommitWork.queue(tm, { emailService.sendAuctionOutbid('c@example.com', 'C', 'Hat', 9G, null) } as Runnable)
        }

        then:
        mails('b@example.com').size() == 1
        mails('c@example.com').size() == 1
    }

    def "an ops alert does not wait: it can be about the failure that undoes the work"() {
        when:
        new TransactionTemplate(tm).executeWithoutResult { status ->
            emailService.send('ops@example.com', 'Alert', 'Look at this', EmailService.OPS_ALERT_KIND)
            status.setRollbackOnly()
        }

        then:
        mails().size() == 1
    }
}

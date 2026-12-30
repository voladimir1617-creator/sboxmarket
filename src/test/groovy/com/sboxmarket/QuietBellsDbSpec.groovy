package com.sboxmarket

import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.hibernate.SessionFactory
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

import java.util.concurrent.CyclicBarrier
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/** One person can't fill another's bell, or push an unread sale out of it.
 *  Real services and database. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:quiet-bells;LOCK_TIMEOUT=5000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
    'spring.jpa.properties.hibernate.generate_statistics=true'
])
@ActiveProfiles("test")
class QuietBellsDbSpec extends Specification {

    static final AtomicLong SEQ = new AtomicLong(1)
    static final int CAP = NotificationService.MAX_NOTIFICATIONS_PER_USER
    static final long HOUR = NotificationService.REPEAT_WINDOW_MS

    @Autowired NotificationService bells
    @Autowired ReviewService reviewService
    @Autowired OfferService offerService
    @Autowired ListingService listingService
    @Autowired SupportService supportService
    @Autowired CsrService csrService
    @Autowired NotificationRepository repo
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired CartItemRepository cartRepo
    @Autowired PlatformTransactionManager tm
    @Autowired SessionFactory sessions

    private SteamUser user(String role = 'USER') {
        def n = SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: '7656116' + String.valueOf(n).padLeft(10, '0'),
            displayName: "qb-${n}", role: role,
            tradeUrl: "https://steamcommunity.com/tradeoffer/new/?partner=${n}&token=abcdefgh"))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 500G, currency: 'USD'))
        u
    }
    private Listing listing(SteamUser seller, String status = 'ACTIVE') {
        def item = itemRepo.save(new Item(name: "Quiet ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 10G, isListed: true, iconEmoji: 'H'))
        listingRepo.save(new Listing(item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 10G, status: status, listingType: 'BUY_NOW', hidden: false))
    }
    private Trade doneTrade(SteamUser buyer, SteamUser seller) {
        def l = listing(seller, 'SOLD')
        tradeRepo.save(new Trade(listingId: l.id, itemId: l.item.id, itemName: l.item.name, buyerUserId: buyer.id,
            sellerUserId: seller.id, price: 10G, feeAmount: 0.20G, state: 'VERIFIED', settledAt: System.currentTimeMillis()))
    }
    private List<Notification> bellsOf(SteamUser u, String kind = null) {
        repo.findForUser(u.id, PageRequest.of(0, 2000)).findAll { kind == null || it.kind == kind }
    }
    /** As if everything so far had happened that much earlier. */
    private void earlier(SteamUser u, long ms) {
        repo.saveAll(bellsOf(u).each { it.createdAt = it.createdAt - ms })
    }
    private void fill(SteamUser u, int count, String kind, boolean read, long firstAt) {
        repo.saveAll((0..<count).collect {
            new Notification(userId: u.id, kind: kind, title: "old ${it}", read: read, createdAt: firstAt + it)
        })
    }

    def "switching a rating rings once an hour, and the notice shows the last change"() {
        given:
        def (buyer, seller) = [user(), user()]
        def t = doneTrade(buyer, seller)
        reviewService.leaveReview(buyer.id, t.id, 5, 'Fast and friendly seller, thanks')

        when:
        [1, 5, 1, 5, 2].each { reviewService.leaveReview(buyer.id, t.id, it, 'Fast and friendly seller, thanks') }

        then:
        bellsOf(seller, 'REVIEW_UPDATED')*.title == ['Review updated · 5★ ↓ 2★']

        when: 'the seller has read it, and it changes again'
        bells.markAllRead(seller.id)
        reviewService.leaveReview(buyer.id, t.id, 4, 'Fast and friendly seller, thanks')

        then: 'new words, no new ring'
        bellsOf(seller, 'REVIEW_UPDATED')*.title == ['Review updated · 2★ ↑ 4★']
        bells.countUnread(seller.id) == 0

        when: 'an hour later'
        earlier(seller, HOUR + 1000)
        reviewService.leaveReview(buyer.id, t.id, 1, 'Fast and friendly seller, thanks')

        then:
        bellsOf(seller, 'REVIEW_UPDATED').size() == 2
        bells.countUnread(seller.id) == 1
    }

    def "deleting and rewriting a review rings once; a second buyer's review rings"() {
        given:
        def (buyer, other, seller) = [user(), user(), user()]
        def t = doneTrade(buyer, seller)

        when:
        4.times {
            def r = reviewService.leaveReview(buyer.id, t.id, 5, "Fast and friendly seller number ${it}")
            reviewService.deleteReview(buyer.id, r.id)
        }

        then:
        bellsOf(seller, 'REVIEW_RECEIVED').size() == 1
        bellsOf(seller, 'REVIEW_DELETED').size() == 1

        when:
        reviewService.leaveReview(other.id, doneTrade(other, seller).id, 5, 'Fast and friendly seller, thanks')
        2.times { reviewService.leaveReview(buyer.id, doneTrade(buyer, seller).id, 5, 'Fast and friendly seller, thanks') }

        then:
        bellsOf(seller, 'REVIEW_RECEIVED').size() == 4
    }

    def "editing a reply rings the buyer once with the last words"() {
        given:
        def (buyer, seller) = [user(), user()]
        def r = reviewService.leaveReview(buyer.id, doneTrade(buyer, seller).id, 5, 'Fast and friendly seller, thanks')

        when:
        5.times { reviewService.replyToReview(seller.id, r.id, "Thank you ${it}") }

        then:
        bellsOf(buyer, 'REVIEW_REPLIED')*.body == ['Thank you 4']
    }

    def "offer and withdraw over and over leaves two notices; other buyers and listings still ring"() {
        given:
        def (buyer, other, seller) = [user(), user(), user()]
        def l = listing(seller)

        when:
        (1..5).each { offerService.cancelOffer(buyer.id, offerService.makeOffer(buyer.id, 'B', l.id, it as BigDecimal).id) }

        then:
        bellsOf(seller, 'OFFER_RECEIVED')*.body == ['B offered $5.00 (asking $10.00)']
        bellsOf(seller, 'OFFER_REJECTED')*.body == ['They cancelled their $5.00 offer before you responded.']

        when:
        offerService.makeOffer(other.id, 'C', l.id, 3G)
        offerService.makeOffer(buyer.id, 'B', listing(seller).id, 3G)

        then:
        bellsOf(seller, 'OFFER_RECEIVED').size() == 3
    }

    def "a better offer is new again to a seller who read the first, and stands above an older withdrawal"() {
        given:
        def (buyer, seller) = [user(), user()]
        def l = listing(seller)
        def o = offerService.makeOffer(buyer.id, 'B', l.id, 2G)
        bells.markAllRead(seller.id)

        when:
        o = offerService.buyerRaise(buyer.id, o.id, 9G)

        then:
        bells.countUnread(seller.id) == 1
        bellsOf(seller, 'OFFER_RECEIVED')*.body == ['New offer: $9.00 (was $2.00)']

        when:
        offerService.cancelOffer(buyer.id, o.id)
        earlier(seller, 1000L)
        offerService.makeOffer(buyer.id, 'B', l.id, 8G)

        then: "the newest line is the offer that waits"
        bellsOf(seller)*.kind == ['OFFER_RECEIVED', 'OFFER_REJECTED']
        bellsOf(seller).first().body == 'B offered $8.00 (asking $10.00)'
    }

    def "raises are quiet until the seller answers, then the next one rings"() {
        given:
        def (buyer, seller) = [user(), user()]
        def l = listing(seller)
        def o = offerService.makeOffer(buyer.id, 'B', l.id, 2G)

        when:
        [3G, 4G].each { o = offerService.buyerRaise(buyer.id, o.id, it) }

        then:
        bellsOf(seller, 'OFFER_RECEIVED')*.body == ['New offer: $4.00 (was $3.00)']

        when: 'a counter, and the buyer answers it'
        def counter = offerService.counterOffer(seller.id, o.id, 8G)
        def answer = offerService.buyerRaise(buyer.id, counter.id, 9G)

        then:
        bellsOf(buyer, 'OFFER_COUNTERED').size() == 1
        bellsOf(seller, 'OFFER_RECEIVED').size() == 2

        when: 'a refusal, and a new offer'
        offerService.rejectOffer(seller.id, answer.id)
        offerService.makeOffer(buyer.id, 'B', l.id, 5G)

        then:
        bellsOf(buyer, 'OFFER_REJECTED').size() == 1
        bellsOf(seller, 'OFFER_RECEIVED').size() == 3
    }

    def "a price going up and down rings a cart holder once, with the last price"() {
        given:
        def (buyer, seller) = [user(), user()]
        def (a, b) = [listing(seller), listing(seller)]
        [a, b].each { cartRepo.save(new CartItem(userId: buyer.id, listingId: it.id)) }

        when:
        4.times {
            listingService.bulkAdjustPrices(seller.id, 25G, [a.id])
            listingService.bulkAdjustPrices(seller.id, -20G, [a.id])
        }

        then:
        bellsOf(buyer, 'PRICE_DROPPED').size() == 1

        when:
        listingService.bulkAdjustPrices(seller.id, -50G, [a.id])
        listingService.bulkAdjustPrices(seller.id, -50G, [b.id])

        then:
        bellsOf(buyer, 'PRICE_DROPPED')*.body.toSorted() ==
            [a, b].collect { "${it.item.name} dropped from \$10.00 to \$5.00 (−50%). Check out before it sells.".toString() }.toSorted()

        when: 'the price now meets an offer of theirs: other news about the same listing'
        bells.push(buyer.id, 'PRICE_DROPPED', "Your offer is now at or above the ask · ${a.item.name}", 'x', a.id, '/x')

        then:
        bellsOf(buyer, 'PRICE_DROPPED').size() == 3
    }

    def "one customer can't fill the support bell, but every reply after an answer rings"() {
        given:
        def (customer, second, csr) = [user(), user(), user('CSR')]

        when:
        8.times {
            def t = supportService.create(customer.id, 'Cus', "Question ${it}", 'OTHER', 'body')
            supportService.resolve(customer.id, t.id)
        }

        then:
        bellsOf(csr, 'SUPPORT_REPLY').size() == NotificationService.TICKETS_THAT_RING

        when: 'another customer opens one, writes on, closes and reopens it'
        def t = supportService.create(second.id, 'Sec', 'Where is my item', 'TRADE', 'body')
        6.times { supportService.reply(second.id, 'Sec', t.id, "more ${it}") }
        supportService.resolve(second.id, t.id)
        supportService.reopen(second.id, t.id)

        then:
        bellsOf(csr, 'SUPPORT_REPLY').findAll { it.refId == t.id }*.title == ["New support ticket · #${t.id}".toString()]

        when: 'staff answer, and the customer writes twice'
        csrService.reply(csr.id, t.id, 'Look now')
        2.times { supportService.reply(second.id, 'Sec', t.id, "thanks ${it}") }

        then:
        bellsOf(csr, 'SUPPORT_REPLY').count { it.refId == t.id } == 2

        when: 'staff close it, and the customer reopens'
        sleep(5)
        csrService.close(csr.id, t.id, null)
        supportService.reopen(second.id, t.id)

        then:
        bellsOf(csr, 'SUPPORT_REPLY').count { it.refId == t.id } == 3

        and: 'the customer heard each answer'
        2.times { bells.push(second.id, 'SUPPORT_REPLY', "New reply on ticket #${t.id}", 'x', t.id, "/support?ticket=${t.id}") }
        bellsOf(second, 'SUPPORT_REPLY').count { it.title.startsWith('New reply') } == 3
    }

    def "refund and account tickets ring past the limit for questions, on few lines that come back unread"() {
        given: 'three questions have used up the ordinary allowance'
        def (customer, csr) = [user(), user('CSR')]
        3.times { supportService.create(customer.id, 'Cus', "Question ${it}", 'OTHER', 'body') }

        when:
        def t = supportService.create(customer.id, 'Cus', 'My account was hacked', 'ACCOUNT', 'body')

        then:
        bellsOf(csr, 'SUPPORT_REPLY').count { it.refId == t.id } == 1

        when: 'staff have seen it, nobody answered, and the customer writes on'
        bells.markAllRead(csr.id)
        2.times { supportService.reply(customer.id, 'Cus', t.id, "they are selling my items ${it}") }

        then: 'the same line is new again'
        def own = bellsOf(csr, 'SUPPORT_REPLY').findAll { it.refId == t.id }
        own.size() == 1
        !own[0].read
        bells.countUnread(csr.id) == 1

        when: 'a flood under the urgent names'
        def last = null
        12.times {
            last = supportService.create(customer.id, 'Cus', "Refund me ${it}", 'REFUND', 'body')
            supportService.resolve(customer.id, last.id)
        }

        then: 'staff see the newest, on three lines in all'
        bellsOf(csr, 'SUPPORT_REPLY').size() == 6
        bellsOf(csr, 'SUPPORT_REPLY').any { it.refId == last.id && !it.read }

        when: 'the site files a question to a seller under ACCOUNT: not urgent'
        def ask = supportService.create(customer.id, 'Cus', 'Contact seller · @x', 'ACCOUNT', 'body')

        then:
        bellsOf(csr, 'SUPPORT_REPLY').every { it.refId != ask.id }
    }

    def "a batch told by twenty threads at once is one line that keeps its place under a sale"() {
        given:
        def u = user()
        def tell = { String name, Long id ->
            bells.safePushBatched(u.id, 'TRADE_DEPOSIT', "Received · ${name}", 'Your item is here, live 5 Jan.',
                'Received · %d items', 'Your items are here, live 5 Jan.', id, '/me/stall')
        }

        when:
        tell('Hat 7', 1L)
        then:
        bellsOf(u)*.title == ['Received · Hat 7']

        when:
        earlier(u, 1000L)
        bells.push(u.id, 'TRADE_REQUESTED', 'New sale', 'x', 9L, '/x')
        def gate = new CyclicBarrier(19)
        def pool = Executors.newFixedThreadPool(19)
        pool.invokeAll((2L..20L).collect { Long id -> ({ gate.await(); tell("Hat ${id}", id) } as java.util.concurrent.Callable) })*.get()
        pool.shutdown()

        then:
        bellsOf(u)*.title == ['New sale', 'Received · 20 items']
        bellsOf(u)[1].body == 'Your items are here, live 5 Jan.'

        when: 'it was read, and one more comes'
        bells.markAllRead(u.id)
        tell('Hat 21', 21L)

        then:
        bellsOf(u)*.title.contains('Received · Hat 21')
        bells.countUnread(u.id) == 1
    }

    def "#kind rings every time, with the very same words"() {
        given:
        def u = user()

        when:
        3.times { bells.push(u.id, kind, 'Same title', 'Same body', 7L, '/offers') }

        then:
        bellsOf(u, kind).size() == 3
        !(kind in NotificationService.QUIET_KINDS)
        !(kind in NotificationService.ORDINARY_KINDS)

        where:
        kind << ['TRADE_OPENED', 'TRADE_REQUESTED', 'TRADE_ACCEPTED', 'TRADE_SENT', 'TRADE_VERIFIED', 'TRADE_CANCELLED',
                 'TRADE_DISPUTED', 'TRADE_SLOW_SELLER', 'TRADE_SELLER_NUDGE', 'TRADE_PROTECTED', 'TRADE_PROTECTION_CLAIMED',
                 'TRADE_PROTECTION_REVERSED', 'ITEM_PURCHASED', 'OFFER_ACCEPTED', 'AUCTION_WON', 'AUCTION_SOLD',
                 'BUY_ORDER_FILLED', 'DEPOSIT_COMPLETE', 'DEPOSIT_EXPIRED', 'WITHDRAWAL_COMPLETE', 'WITHDRAWAL_REJECTED',
                 'REFUND_ISSUED', 'CHARGEBACK_OPENED', 'DISPUTE_CLEARED', 'CARD_TESTING_DETECTED', 'FRAUD_SIGNAL_HIGH',
                 'ADMIN_CREDIT', 'ADMIN_DEBIT', 'CSR_CREDIT', 'PAYOUTS_ENABLED', 'SECURITY_ALERT', 'TWOFA_RESET',
                 'ACCOUNT_BANNED', 'ACCOUNT_UNBANNED', 'ADMIN_GRANTED', 'ADMIN_REVOKED', 'CSR_GRANTED', 'CSR_REVOKED',
                 'ADMIN_MESSAGE', 'LISTING_REMOVED', 'EMAIL_UNDELIVERABLE', 'A_KIND_NOBODY_THOUGHT_OF']
    }

    def "an unread sale outlives any number of ordinary notices"() {
        given: 'the sale is the oldest of a full list'
        def u = user()
        long now = System.currentTimeMillis()
        fill(u, 1, 'TRADE_REQUESTED', false, now - 9 * HOUR)
        fill(u, CAP - 1, 'TRADE_MESSAGE', false, now - 8 * HOUR)

        when:
        5.times { bells.push(u.id, 'SELLER_FOLLOWED', "New follower ${it}", null, it as Long) }

        then: 'the oldest ordinary ones went'
        def left = bellsOf(u)
        left.size() == CAP
        left*.kind.count('TRADE_REQUESTED') == 1
        left*.kind.count('SELLER_FOLLOWED') == 5
        !(left*.title.contains('old 1') && left.findAll { it.kind == 'TRADE_MESSAGE' }*.title.contains('old 4'))
        left.findAll { it.kind == 'TRADE_MESSAGE' }*.title.contains('old 5')
    }

    def "a read money notice goes before an unread one, and an unread one only when nothing else is left"() {
        given:
        def u = user()
        long now = System.currentTimeMillis()
        fill(u, 498, 'DEPOSIT_COMPLETE', false, now - 9 * HOUR)
        fill(u, 2, 'TRADE_VERIFIED', true, now - HOUR)

        when:
        2.times { bells.push(u.id, 'TRADE_REQUESTED', "Sale ${it}", null, 1L) }

        then:
        bellsOf(u, 'TRADE_VERIFIED').empty
        bellsOf(u, 'DEPOSIT_COMPLETE').size() == 498

        when:
        bells.push(u.id, 'TRADE_REQUESTED', 'Sale 2', null, 1L)

        then: 'the cap holds, and the oldest went'
        bellsOf(u).size() == CAP
        bellsOf(u, 'TRADE_REQUESTED').size() == 3
        !bellsOf(u, 'DEPOSIT_COMPLETE')*.title.contains('old 0')
    }

    def "a push to a full list costs four statements and loads no old notices"() {
        given:
        def u = user()
        fill(u, CAP, 'TRADE_MESSAGE', false, System.currentTimeMillis() - HOUR)
        def stats = sessions.statistics
        stats.clear()

        when:
        bells.push(u.id, 'TRADE_REQUESTED', 'Sale', null, 1L)

        then: 'the insert, the count, the ids to drop, the delete'
        stats.prepareStatementCount == 4
        stats.getEntityStatistics(Notification.name).loadCount == 0
    }

    def "two at once ring once"() {
        given:
        def (seller, pool) = [user(), Executors.newFixedThreadPool(4)]

        when:
        (1..15).each { long ref ->
            def gate = new CyclicBarrier(4)
            (1..4).collect { i -> pool.submit({
                gate.await()
                new TransactionTemplate(tm).executeWithoutResult {
                    bells.push(seller.id, 'REVIEW_UPDATED', "Change ${i}", 'x', ref, '/profile?tab=reviews')
                }
            } as Runnable) }*.get()
        }

        then:
        bellsOf(seller).size() == 15

        cleanup:
        pool.shutdown()
    }

    def "nothing is silenced by a change that was rolled back"() {
        given:
        def u = user()

        when: 'the bell of a change that never happened, then a real one'
        new TransactionTemplate(tm).executeWithoutResult {
            bells.push(u.id, 'REVIEW_UPDATED', 'Never', 'x', 1L, '/x')
            it.setRollbackOnly()
        }
        bells.push(u.id, 'REVIEW_UPDATED', 'Real', 'x', 1L, '/x')

        then:
        bellsOf(u)*.title == ['Real']
    }

    def "a failing look-up still rings"() {
        given:
        def u = user()
        def broken = new NotificationService(notificationRepository: repo, transactionManager: tm,
            steamUserRepository: Stub(SteamUserRepository) { findByIdForUpdate(_) >> { throw new IllegalStateException('lock timeout') } })

        when:
        broken.push(u.id, 'REVIEW_UPDATED', 'Changed', 'x', 1L, '/x')

        then:
        bellsOf(u)*.title == ['Changed']
    }
}

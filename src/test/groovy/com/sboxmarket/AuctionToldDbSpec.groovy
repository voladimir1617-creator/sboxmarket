package com.sboxmarket

import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.spockframework.spring.SpringSpy
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.ConcurrentLinkedQueue

/** What the seller and the bidders are told when an auction does not go the
 *  way the bid list suggests. Real services and database; mail is caught. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:auction-told;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class AuctionToldDbSpec extends Specification {

    @Autowired BidService bidService
    @Autowired SellService sellService
    @Autowired ListingController listingController
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BidRepository bidRepo
    @Autowired TradeRepository tradeRepo
    @Autowired NotificationRepository notificationRepo
    @SpringSpy EmailService emailService

    static long seq = 0
    def mails = new ConcurrentLinkedQueue<Map>()

    def setup() {
        emailService.send(*_) >> { args -> mails << [to: args[0], subject: args[1], body: args[2]]; null }
    }

    private SteamUser user(BigDecimal balance = 200G) {
        def n = ++seq
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'), displayName: "told-${n}",
            email: "told${n}@x.test", emailVerified: true, emailNotificationsEnabled: true,
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }
    private void setBalance(SteamUser u, BigDecimal b) {
        def w = walletRepo.findByUsername("steam_${u.steamId64}".toString()); w.balance = b; walletRepo.save(w)
    }
    private Listing auction(SteamUser seller, Map m = [:]) {
        def item = itemRepo.save(new Item(name: "Told ${++seq}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 0G, isListed: false, iconEmoji: 'H'))
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: 4G, status: 'ACTIVE', listingType: 'AUCTION', description: 'As new',
            expiresAt: System.currentTimeMillis() + 3_600_000L] + m))
    }
    private Listing fresh(Listing l) { listingRepo.findById(l.id).get() }
    private void end(Listing l) {
        def x = fresh(l); x.expiresAt = System.currentTimeMillis() - 1000L; listingRepo.save(x)
        bidService.sweepExpired()
    }
    private List<Notification> bells(SteamUser u) { notificationRepo.findForUser(u.id, PageRequest.of(0, 100)) }
    private List<Map> mail(SteamUser u, String subject) {
        for (int i = 0; i < 30 && !mails.any { it.to == u.email && it.subject.contains(subject) }; i++) sleep(100)
        (mails as List).findAll { it.to == u.email && it.subject.contains(subject) }
    }
    private MockHttpServletRequest signedIn(SteamUser u) {
        def req = new MockHttpServletRequest(); req.session.setAttribute(SteamAuthController.SESSION_USER_ID, u.id); req
    }

    def "seller, winner and losers are told that the top bidder couldn't pay"() {
        given:
        def (seller, low, next, top) = [user(), user(), user(), user()]
        def a = auction(seller)
        bidService.placeBid(low.id, 'l', a.id, 4G)
        bidService.placeBid(next.id, 'n', a.id, 6G)
        bidService.placeBid(top.id, 't', a.id, 90G)
        setBalance(top, 1G)

        when:
        end(a)

        then: 'who wins and the price are as before'
        with(tradeRepo.findByListingId(a.id)) { buyerUserId == next.id; price == 6G }
        def why = "The \$90.00 bidder couldn't pay, so the next bidder who could pay won at \$6.00."
        bells(seller).find { it.title.startsWith('Auction sold') }.body.startsWith(why)
        mail(seller, 'New sale')[0].body.contains(why)
        bells(low).find { it.kind == 'AUCTION_LOST' }.body == why
        bells(next).find { it.title.startsWith('You won') }.body.startsWith("The higher bidder couldn't pay, so your \$6.00 bid won.")
        bells(top).findAll { it.kind == 'AUCTION_LOST' }*.title == ['Auction lost — insufficient balance']

        and: 'only the failed row is marked, for everybody'
        bidService.historyFor(a.id, seller.id).collect { [it.amount as int, it.mark] } == [[90, 'UNPAID'], [6, null], [4, null]]
        bidService.historyFor(a.id, top.id)[0].mark == 'UNPAID'
    }

    def "an ordinary sale says nothing of the kind"() {
        given:
        def (seller, low, top) = [user(), user(), user()]
        def a = auction(seller)
        bidService.placeBid(low.id, 'l', a.id, 4G)
        bidService.placeBid(top.id, 't', a.id, 6G)
        bidService.placeBid(top.id, 't', a.id, 9G)

        when:
        end(a)

        then:
        !bells(seller).any { it.body?.contains("couldn't pay") }
        bells(low).find { it.kind == 'AUCTION_LOST' }.body == 'Winning bid $9.00'
        bidService.historyFor(a.id, null)*.mark == [null, null, null]
    }

    def "a bidder who leads again after a ban has no cap, an email and a bid list that shows the withdrawn bid"() {
        given:
        def (seller, b, c, d) = [user(), user(), user(), user()]
        def a = auction(seller)
        bidService.placeBid(b.id, 'b', a.id, 4G, 9G)
        bidService.placeBid(c.id, 'c', a.id, 12G)

        when: 'the leader is banned'
        def x = userRepo.findById(c.id).get(); x.banned = true; userRepo.save(x)
        bidService.withdrawBidsAfterCommit(c.id)

        then:
        fresh(a).currentBidderId == b.id
        fresh(a).currentBid == 4G
        bidRepo.findByListing(a.id).findAll { it.bidderUserId == b.id }.every { it.maxAmount == null && it.kind == 'MANUAL' }
        bells(b).find { it.kind == 'AUCTION_LEADING' }.body.contains('Your $9.00 auto-bid cap stopped')
        with(mail(b, 'top bidder again')) { size() == 1; it[0].body.contains('$4.00'); it[0].body.contains('Your $9.00 auto-bid cap stopped') }
        bidService.historyFor(a.id, seller.id).collect { [it.amount as int, it.mark] } == [[12, 'WITHDRAWN'], [4, null]]

        when: 'a rival bids'
        bidService.placeBid(d.id, 'd', a.id, 5G)

        then: 'the old cap does not answer'
        fresh(a).currentBidderId == d.id
        fresh(a).currentBid == 5G
    }

    def "a bidder number stays with one person and is the same for every viewer"() {
        given:
        def (seller, b, c) = [user(), user(), user()]
        def a = auction(seller)
        def seen = []

        when:
        [[b, 5G], [c, 6G], [b, 7G]].each { who, bid ->
            bidService.placeBid(who.id, 'x', a.id, bid)
            seen << bidService.historyFor(a.id, seller.id).collectEntries { [(it.amount as int): it.bidderName] }
        }

        then:
        seen == [[5: 'Bidder #1'], [6: 'Bidder #2', 5: 'Bidder #1'], [7: 'Bidder #1', 6: 'Bidder #2', 5: 'Bidder #1']]
        bidService.historyFor(a.id, b.id).find { it.bidderUserId == null }.bidderName == 'Bidder #2'
    }

    def "the note is locked by the first bid"() {
        given:
        def (seller, b) = [user(), user()]
        def a = auction(seller)

        when: 'no bids yet'
        listingController.updateStall(a.id, [description: 'Small tear'], signedIn(seller))

        then:
        fresh(a).description == 'Small tear'

        when:
        bidService.placeBid(b.id, 'b', a.id, 4G)
        listingController.updateStall(a.id, [description: 'Changed after your bid'], signedIn(seller))

        then:
        def e = thrown(BadRequestException)
        e.code == 'AUCTION_HAS_BIDS'
        fresh(a).description == 'Small tear'

        when: 'the same note sent back is no change'
        listingController.updateStall(a.id, [description: 'Small tear'], signedIn(seller))

        then:
        noExceptionThrown()
    }

    def "the leader is emailed when the auction is cancelled or bought away, others are not"() {
        given:
        def (seller, low, top, buyer) = [user(), user(), user(), user()]
        def gone = auction(seller), bought = auction(seller, [buyNowPrice: 20G])
        [gone, bought].each { bidService.placeBid(low.id, 'l', it.id, 4G); bidService.placeBid(top.id, 't', it.id, 6G) }

        when:
        sellService.cancelListing(seller.id, gone.id, true)
        bidService.buyNowAuction(buyer.id, 'z', bought.id)

        then:
        with(mail(top, 'Auction cancelled')) { size() == 1; it[0].body.contains('The seller withdrew this auction.'); it[0].body.contains('$6.00') }
        with(mail(top, 'Auction ended')) { size() == 1; it[0].body.contains('Buy Now at $20.00') }
        !mails.any { it.to == low.email && it.subject =~ /Auction (cancelled|ended)/ }

        and: 'a cancelled auction has no withdrawn bidders, a bought one no unpaid bid'
        (bidService.historyFor(gone.id, seller.id) + bidService.historyFor(bought.id, seller.id))*.mark.every { it == null }
    }

    def "the leader who uses Buy Now himself gets no such email"() {
        given:
        def (seller, top) = [user(), user()]
        def a = auction(seller, [buyNowPrice: 20G])
        bidService.placeBid(top.id, 't', a.id, 6G)

        when:
        bidService.buyNowAuction(top.id, 't', a.id)
        mail(top, 'You won')

        then:
        !mails.any { it.to == top.email && it.subject.startsWith('Auction ended') }
        bells(top).find { it.title.startsWith('You won') }.body.startsWith('$20.00')
    }
}

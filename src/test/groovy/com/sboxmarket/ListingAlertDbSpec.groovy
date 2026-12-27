package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SavedSearch
import com.sboxmarket.model.SellerFollow
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.UserBlock
import com.sboxmarket.model.WatchlistAlert
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.NotificationRepository
import com.sboxmarket.repository.SavedSearchRepository
import com.sboxmarket.repository.SellerFollowRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.UserBlockRepository
import com.sboxmarket.repository.WatchlistAlertRepository
import com.sboxmarket.service.EmailService
import com.sboxmarket.service.ListingAlertService
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.SellerFollowService
import org.spockframework.spring.SpringSpy
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.data.domain.PageRequest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionTemplate
import spock.lang.Specification

/** One listing gives a buyer one bell and one email, whatever the reasons,
 *  and a shop listing a lot does not fill its followers' inbox. */
@SpringBootTest
@ActiveProfiles("test")
class ListingAlertDbSpec extends Specification {

    @Autowired ListingAlertService alerts
    @Autowired ListingService listingService
    @Autowired SellerFollowService followService
    @Autowired SteamUserRepository userRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SellerFollowRepository followRepo
    @Autowired SavedSearchRepository searchRepo
    @Autowired WatchlistAlertRepository alertRepo
    @Autowired UserBlockRepository blockRepo
    @Autowired NotificationRepository bellRepo
    @Autowired PlatformTransactionManager tm
    @Autowired JdbcTemplate jdbc
    @SpringSpy EmailService emails

    String uniq = String.valueOf(System.nanoTime())
    int seq = 0
    List<Map> sent = [].asSynchronized()
    SteamUser seller
    SteamUser buyer

    def setup() {
        emails.send(*_) >> { args -> sent << [to: args[0], subject: args[1], body: args[2], bucket: args[3]] }
        seller = user('Shop')
        buyer = user('Buyer')
    }

    private SteamUser user(String name) {
        def tail = (uniq + (seq++)).reverse().take(9).reverse()
        userRepo.save(new SteamUser(steamId64: '7656117' + tail.padLeft(10, '0'), displayName: "${name}${uniq}",
            role: 'USER', email: "${name}${uniq}${seq}@x.test".toLowerCase(), emailVerified: true, emailNotificationsEnabled: true))
    }

    private Item item(BigDecimal floor = 5.00G) {
        itemRepo.save(new Item(name: "Cap ${uniq} ${seq++}", category: 'Hats', rarity: 'Standard', supply: 1,
            totalSold: 0, lowestPrice: floor, isListed: true, iconEmoji: '🎩'))
    }

    private Listing listing(Item i, Map more = [:]) {
        listingRepo.save(new Listing([item: i, sellerUserId: seller.id, sellerName: seller.displayName, price: 5.00G,
            status: 'ACTIVE', listingType: 'BUY_NOW', hidden: false, listedAt: System.currentTimeMillis()] + more))
    }

    private void follows() { followRepo.save(new SellerFollow(followerUserId: buyer.id, sellerUserId: seller.id)) }

    private void searches(Map more = [:]) {
        searchRepo.save(new SavedSearch([userId: buyer.id, name: 'caps', q: "Cap ${uniq}".toString(), category: 'All',
            rarity: 'All', sort: 'newest', minPrice: '', maxPrice: '', listingType: 'ALL'] + more))
    }

    private void priceAlert(Item i, BigDecimal target = 6.00G) {
        alertRepo.save(new WatchlistAlert(userId: buyer.id, itemId: i.id, targetPrice: target, status: 'ACTIVE',
            createdAt: System.currentTimeMillis()))
    }

    private List bells() { bellRepo.findForUser(buyer.id, PageRequest.of(0, 100)) }
    private List<Map> mail() { sent.findAll { it.to == buyer.email } }

    def "a followed shop, a saved search and a price alert make one bell and one email naming all three"() {
        given:
        def i = item()
        follows(); searches(); priceAlert(i)
        def l = listing(i)

        when: 'as the sell path does it: inside the transaction that saves the listing'
        new TransactionTemplate(tm).executeWithoutResult { alerts.announce(l) }

        then:
        bells().size() == 1
        with(bells()[0]) {
            path == "/item/${i.id}?listing=${l.id}".toString()
            [seller.displayName, 'saved search "caps"', '$6.00 price alert'].every { body.contains(it) }
        }
        mail().size() == 1
        [seller.displayName, 'saved search "caps"', '$6.00 price alert', "?listing=${l.id}"].every { mail()[0].body.contains(it) }
        alertRepo.findAll().find { it.userId == buyer.id }.status == 'FIRED'
    }

    def "a price alert still rings when the read of #table fails (price cut: #cut)"() {
        given:
        def i = item()
        priceAlert(i)
        def l = listing(i)
        jdbc.execute("ALTER TABLE ${table} RENAME TO ${table}_away".toString())

        when:
        new TransactionTemplate(tm).executeWithoutResult { cut ? alerts.announcePriceCut(l, 9.00G) : alerts.announce(l) }

        then:
        bells()*.kind == ['WATCHLIST_PRICE_DROP']
        mail().size() == 1
        alertRepo.findAll().find { it.userId == buyer.id }.status == 'FIRED'

        cleanup:
        jdbc.execute("ALTER TABLE ${table}_away RENAME TO ${table}".toString())

        where:
        table            | cut
        'saved_searches' | false
        'seller_follows' | false
        'saved_searches' | true
    }

    def "one reason keeps its own bell and email"() {
        given:
        follows()

        when:
        alerts.announce(listing(item()))

        then:
        bells()*.kind == ['NEW_LISTING_FROM_SELLER']
        mail()*.bucket == ['FOLLOWS']
    }

    def "a muted email category is not named in the shared email"() {
        given:
        follows(); searches()
        buyer.mutedEmailKinds = 'FOLLOWS'
        userRepo.save(buyer)

        when:
        alerts.announce(listing(item()))

        then:
        mail().size() == 1
        mail()[0].bucket == 'MATCHES'
        !mail()[0].body.contains(seller.displayName)
    }

    def "a price alert met only by another seller's copy says nothing about the new listing"() {
        given: 'the buyer blocked the shop, and a second seller is within the target'
        def i = item()
        priceAlert(i)
        blockRepo.save(new UserBlock(blockerUserId: buyer.id, blockedUserId: seller.id, createdAt: 1L))
        listing(i, [sellerUserId: user('Other').id])

        when:
        alerts.announce(listing(i))

        then:
        bells()*.kind == ['WATCHLIST_PRICE_DROP']
        bells()[0].path == "/item/${i.id}".toString()
    }

    def "a listing a buy order already took is not announced"() {
        given:
        follows(); searches()

        when:
        alerts.announce(listing(item(), [status: 'SOLD']))

        then:
        bells().isEmpty()
        mail().isEmpty()
    }

    def "a price cut that meets a search and an alert rings once and says it is a cut"() {
        given:
        def i = item()
        searches(maxPrice: '6'); priceAlert(i)

        when:
        listingService.notifyBuyersOfPriceCut(listing(i), 9.00G)

        then:
        bells().size() == 1
        bells()[0].title.startsWith('Price cut')
        mail().size() == 1
        !mail()[0].body.contains('just listed')
    }

    def "an auction's opening bid is not called its price"() {
        given:
        follows()

        when:
        alerts.announce(listing(item(), [listingType: 'AUCTION']))

        then:
        bells()[0].body.contains('auction, bids from $5.00')
        mail()[0].body.contains('auction, bids from $5.00')
        !mail()[0].body.contains('for $5.00')
    }

    def "a shop listing 200 items sends one email now and one an hour later, with a bell each"() {
        given:
        follows()
        def i = item()
        def rows = (1..200).collect { listing(i) }

        when:
        rows.each { alerts.announce(it) }

        then:
        mail().size() == 1
        bellRepo.countByUser(buyer.id) == 200

        when: 'too early, then due; nine of them sold meanwhile'
        rows[1..9].each { it.status = 'SOLD'; listingRepo.save(it) }
        followService.sendHeldFollowEmails(System.currentTimeMillis())
        int early = mail().size()
        followService.sendHeldFollowEmails(System.currentTimeMillis() + SellerFollowService.FOLLOW_EMAIL_WINDOW_MS + 1000)
        followService.sendHeldFollowEmails(System.currentTimeMillis() + 3 * SellerFollowService.FOLLOW_EMAIL_WINDOW_MS)

        then:
        early == 1
        mail().size() == 2
        mail()[1].subject == "${seller.displayName} listed 190 new items"
        mail()[1].body.contains('and 185 more')
        mail()[1].body.contains("/stall/${seller.id}")
    }

    def "held listings are dropped when the buyer leaves or the shop goes anonymous"() {
        given:
        follows()
        2.times { alerts.announce(listing(item())) }

        when:
        if (leaves) followRepo.deleteAll(followRepo.findBySellerUserId(seller.id))
        else { seller.anonymousShop = true; userRepo.save(seller) }
        followService.sendHeldFollowEmails(System.currentTimeMillis() + SellerFollowService.FOLLOW_EMAIL_WINDOW_MS + 1000)

        then:
        mail().size() == 1

        where:
        leaves << [true, false]
    }

    def "the shared email reads right once wrapped"() {
        when:
        def text = EmailService.unwrap("Hi A,\n\nCap was just listed: \$5.00.\n\nWhy you get this:\n  · It matches your saved search \"caps\".\n  · It is from Shop, a seller you follow.\n\nSee the listing: x\n")

        then:
        text.contains('"caps".\n  · It is from Shop')
    }
}

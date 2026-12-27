package com.sboxmarket

import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.AuditLog
import com.sboxmarket.model.Bid
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Offer
import com.sboxmarket.model.Review
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Transaction
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.AuditLogRepository
import com.sboxmarket.repository.BidRepository
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.OfferRepository
import com.sboxmarket.repository.ReviewRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.MediaType
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import spock.lang.Specification

/** Answers that used to tell a visitor, a buyer or an account owner something
 *  the site keeps from them everywhere else. */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class PrivateAnswersHttpSpec extends Specification {

    @Autowired MockMvc mockMvc
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired AuditLogRepository auditRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BidRepository bidRepo
    @Autowired OfferRepository offerRepo
    @Autowired ReviewRepository reviewRepo

    static final String PRICE = '7.77'

    private SteamUser person(Map extra = [:]) {
        def n = String.valueOf(System.nanoTime())
        def u = userRepo.save(new SteamUser([steamId64: '76561197' + n.substring(n.length() - 9),
            displayName: 'P' + n, role: 'USER'] + extra))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 500G, currency: 'USD'))
        u
    }

    private Listing listing(SteamUser seller, Map extra = [:]) {
        def item = itemRepo.save(new Item(name: "Secret Hat ${System.nanoTime()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 5.00G, isListed: true))
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: seller.displayName, sellerAvatar: 'XY',
            price: new BigDecimal(PRICE), status: 'ACTIVE', listingType: 'BUY_NOW', hidden: false,
            listedAt: System.currentTimeMillis()] + extra))
    }

    private String text(String path, SteamUser as = null, Map post = null) {
        def b = post == null ? MockMvcRequestBuilders.get(path)
            : MockMvcRequestBuilders.post(path).contentType(MediaType.APPLICATION_JSON).content(JsonOutput.toJson(post))
        if (as != null) b = b.sessionAttr(SteamAuthController.SESSION_USER_ID, as.id)
        mockMvc.perform(b).andReturn().response.contentAsString
    }

    private Object json(String path, SteamUser as = null) { new JsonSlurper().parseText(text(path, as)) }

    def "the data export keeps staff notes and staff reviews with staff"() {
        given:
        def me = person()
        def staff = person()
        def wallet = walletRepo.findByUsername("steam_${me.steamId64}")
        txRepo.save(new Transaction(walletId: wallet.id, type: 'ADJUSTMENT_CREDIT', status: 'COMPLETED', amount: 1G,
            currency: 'USD', stripeReference: "csr_${staff.id}", description: 'CSR goodwill by Dana: STAFFONLY'))
        txRepo.save(new Transaction(walletId: wallet.id, type: 'ADJUSTMENT_CREDIT', status: 'COMPLETED', amount: 2G,
            currency: 'USD', stripeReference: "admin_${staff.id}", description: 'Admin adjustment: STAFFONLY'))
        ['TWOFA_RESET', 'DISPUTE_CLEARED', 'CSR_CREDIT', 'ADMIN_CREDIT', 'REVIEW_DELETED_STAFF', 'LISTING_FLAGGED',
         'LISTING_REPORTS_DISMISSED', 'ADMIN_NOTES_UPDATED', 'EARLY_FRAUD_WARNING'].each {
            auditRepo.save(new AuditLog(eventType: it, actorUserId: staff.id, subjectUserId: me.id,
                summary: "did it: STAFFONLY", createdAt: System.currentTimeMillis()))
        }
        auditRepo.save(new AuditLog(eventType: 'USER_SIGN_IN', actorUserId: me.id, subjectUserId: me.id,
            summary: 'Steam OpenID sign-in', createdAt: System.currentTimeMillis()))

        when:
        def raw = text('/api/profile/export', me)
        def out = new JsonSlurper().parseText(raw)

        then:
        !raw.contains('STAFFONLY')
        !raw.contains('Dana')
        out.transactions*.description as Set == ['Goodwill credit from SkinBox support', 'Wallet adjusted by SkinBox staff'] as Set
        out.auditLog*.eventType as Set == ['TWOFA_RESET', 'DISPUTE_CLEARED', 'CSR_CREDIT', 'ADMIN_CREDIT',
                                           'REVIEW_DELETED_STAFF', 'USER_SIGN_IN'] as Set
        out.auditLog.find { it.eventType == 'USER_SIGN_IN' }.summary == 'Steam OpenID sign-in'
    }

    def "an anonymous shop's stall, search row and reviews carry nothing that points at its listings"() {
        given:
        def seller = person(anonymousShop: true)
        def buyer = person()
        def admin = person(role: 'ADMIN')
        def csr = person(role: 'CSR')
        listing(seller)
        listing(seller, [status: 'SOLD', soldAt: System.currentTimeMillis(), buyerUserId: buyer.id])
        reviewRepo.save(new Review(fromUserId: buyer.id, toUserId: seller.id, tradeId: System.nanoTime(), rating: 5,
            comment: 'Quick and friendly', fromDisplayName: 'Buyer', itemName: 'Secret Hat'))
        def stall = { SteamUser u -> json("/api/listings/stall/${seller.id}", u) }
        def reviews = { SteamUser u -> json("/api/reviews/user/${seller.id}", u) }

        expect: 'a visitor and another member see neither times, counts nor item names'
        [null, buyer].every { u ->
            def s = stall(u)
            s.anonymousShop && s.listings == [] && s.count == null && s.awayCount == 0 &&
                s.seller.lastListedAt == null && s.seller.lastSoldAt == null
        }
        [null, buyer].every { u -> reviews(u).size() == 1 && reviews(u)[0].itemName == null && reviews(u)[0].comment == 'Quick and friendly' }
        def row = json("/api/sellers/search?q=${seller.displayName}").find { it.sellerUserId == seller.id }
        row != null && row.activeListings == null

        and: 'the seller and staff still do'
        [seller, admin, csr].every { u ->
            stall(u).count == 1 && stall(u).seller.lastListedAt != null && reviews(u)[0].itemName == 'Secret Hat'
        }
    }

    def "an anonymous shop that is away does not say how many listings went with it"() {
        given:
        def seller = person(anonymousShop: true, awayModeUntil: System.currentTimeMillis() + 86_400_000L)
        listing(seller, [hidden: true, tradeLink: com.sboxmarket.service.ListingService.AWAY_MARKER])

        expect:
        def seen = json("/api/listings/stall/${seller.id}")
        seen.away && seen.awayCount == 0
        json("/api/listings/stall/${seller.id}", seller).awayCount == 1
    }

    def "a seller who is not anonymous keeps their figures"() {
        given:
        def seller = person()
        listing(seller)

        expect:
        def s = json("/api/listings/stall/${seller.id}")
        s.count == 1 && s.seller.lastListedAt != null
        json("/api/sellers/search?q=${seller.displayName}").find { it.sellerUserId == seller.id }.activeListings == 1
    }

    def "a wrong expected price does not reveal what a #what listing costs"() {
        given:
        def buyer = person()
        def l = listing(person(), extra)
        def a = listing(person(), extra + [listingType: 'AUCTION', price: 1G, buyNowPrice: new BigDecimal(PRICE),
                                           expiresAt: System.currentTimeMillis() + 3_600_000L])

        when:
        def answers = [
            text("/api/listings/${l.id}/buy", buyer, [expectedPrice: '1.00']),
            text('/api/cart/checkout', buyer, [listingIds: [l.id], expectedPrices: [(l.id.toString()): '1.00']]),
            text("/api/bids/listing/${a.id}/buy-now", buyer, [expectedPrice: '1.00'])]

        then:
        answers.every { !it.contains(PRICE) && !it.contains('PRICE_CHANGED') }
        answers[0].contains('LISTING_NOT_AVAILABLE')
        answers[1].contains('LISTING_NOT_AVAILABLE')
        answers[2].contains('NOT_ACTIVE')
        walletRepo.findByUsername("steam_${buyer.steamId64}").balance == 500G

        where:
        what             | extra
        'hidden'         | [hidden: true]
        'not yet live'   | [status: 'PENDING_ESCROW']
    }

    def "a wrong expected price on a listing anyone can see still says the new price"() {
        given:
        def l = listing(person())

        expect:
        def said = text("/api/listings/${l.id}/buy", person(), [expectedPrice: '1.00'])
        said.contains('PRICE_CHANGED') && said.contains(PRICE)
    }

    def "bids and offers of a #what listing are for its seller, the people in them and staff"() {
        given:
        def seller = person()
        def inIt = person()
        def l = listing(seller, extra + [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])
        bidRepo.save(new Bid(listingId: l.id, bidderUserId: inIt.id, bidderName: 'B', amount: 8G, kind: 'MANUAL', status: 'WINNING'))
        offerRepo.save(new Offer(listingId: l.id, buyerUserId: inIt.id, sellerUserId: seller.id, amount: 6G,
            askingPrice: 7G, buyerName: 'B', itemName: 'Secret Hat', itemId: l.item.id))
        def seen = { SteamUser u -> [json("/api/bids/listing/${l.id}", u).size(), json("/api/offers/thread/${l.id}", u).size()] }

        expect:
        [null, person()].collect { seen(it) } == [strangers, strangers]
        [seller, inIt, person(role: 'ADMIN'), person(role: 'CSR')].every { seen(it) == [1, 1] }

        where:
        what           | extra                      || strangers
        'hidden'       | [hidden: true]             || [0, 0]
        'not yet live' | [status: 'PENDING_ESCROW'] || [0, 0]
        'visible'      | [:]                        || [1, 1]
    }

    def "reporting a listing does not say how many reports it has"() {
        given:
        def l = listing(person())

        when:
        def said = text("/api/listings/${l.id}/report", person(), [reason: 'Other', note: 'x'])

        then:
        said.contains('Report received')
        !said.contains('reportCount')
        listingRepo.findById(l.id).get().reportCount == 1
    }
}

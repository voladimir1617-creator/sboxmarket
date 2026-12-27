package com.sboxmarket

import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.SellerStatsController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Review
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Trade
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.ReviewRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.SellerVerifiedRule
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * The ✓ Verified seller badge counts DELIVERED trades (state VERIFIED) as the
 * seller, not listings marked SOLD. A listing flips to SOLD at purchase, so a
 * sale that was later cancelled or refunded used to keep counting forever.
 * Every surface reads the same rule (SellerVerifiedRule).
 */
@SpringBootTest
@ActiveProfiles("test")
class SellerVerifiedCountsDeliveredTradesSpec extends Specification {

    @Autowired ListingController listingController
    @Autowired SellerStatsController sellerStatsController
    @Autowired SteamUserRepository userRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired ReviewRepository reviewRepo

    static int seq = 0
    String uniq = String.valueOf(System.nanoTime())

    private SteamUser user() {
        seq++
        def tail = (uniq + seq).reverse().take(9).reverse()
        userRepo.save(new SteamUser(steamId64: '7656122' + tail.padLeft(10, '0'),
            displayName: "Verif-${seq}-${uniq}"))
    }

    private Item item() {
        itemRepo.save(new Item(name: "Verif ${uniq} ${++seq}", category: 'Accessories', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: new BigDecimal('1.00'), isListed: true, iconEmoji: '🎩'))
    }

    /** A SOLD listing plus its trade in the given state. */
    private void sale(SteamUser seller, SteamUser buyer, String tradeState, String cancelledBy = null, BigDecimal price = 10.00G) {
        def itm = item()
        def l = listingRepo.save(new Listing(item: itm, price: price, listingType: 'BUY_NOW',
            status: 'SOLD', sellerName: 'verif', rarityScore: BigDecimal.ZERO, sellerUserId: seller.id,
            buyerUserId: buyer.id, soldAt: System.currentTimeMillis()))
        tradeRepo.save(new Trade(buyerUserId: buyer.id, sellerUserId: seller.id, itemName: itm.name,
            itemId: itm.id, listingId: l.id, price: price, state: tradeState,
            cancelledBy: cancelledBy,
            settledAt: tradeState in ['VERIFIED', 'CANCELLED'] ? System.currentTimeMillis() : null))
    }

    /** `n` delivered sales, spread over `buyers`. */
    private void delivered(SteamUser seller, List<SteamUser> buyers, int n, BigDecimal price = 10.00G) {
        n.times { sale(seller, buyers[it % buyers.size()], 'VERIFIED', null, price) }
    }

    private long count(SteamUser seller) { SellerVerifiedRule.standing(tradeRepo, reviewRepo, seller.id).deliveredTrades }

    private void review(SteamUser seller, SteamUser from, int stars, Long tradeId) {
        reviewRepo.save(new Review(fromUserId: from.id, toUserId: seller.id, tradeId: tradeId ?: System.nanoTime(), rating: stars))
    }

    private MockHttpServletRequest signedIn(Long uid) {
        def req = new MockHttpServletRequest()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, uid)
        req
    }

    def "10 SOLD listings with one trade cancelled and one refunded by staff is not Verified anywhere"() {
        given:
        def seller = user(); def buyers = (1..5).collect { user() }; def buyer = buyers[0]
        delivered(seller, buyers, 8)
        sale(seller, buyer, 'CANCELLED', 'SELLER')
        sale(seller, buyer, 'CANCELLED', 'STAFF')

        expect: 'the listing table still says 10 sold'
        listingRepo.countSoldBySeller(seller.id) == 10L

        and: 'but only 8 trades were delivered, so no badge'
        count(seller) == 8L
        sellerStatsController.verifiedBulk("${seller.id}").body == [:]
        listingController.publicStall(seller.id, null).body.seller.verified == false
        with(sellerStatsController.myVerificationProgress(signedIn(seller.id)).body) {
            verified == false
            soldCount == 8L
            salesNeeded == 2L
        }
    }

    def "in-flight and disputed trades do not count until delivered"() {
        given:
        def seller = user(); def buyers = (1..5).collect { user() }; def buyer = buyers[0]
        delivered(seller, buyers, 9)
        sale(seller, buyer, 'PENDING_BUYER_CONFIRM')
        sale(seller, buyer, 'DISPUTED')

        expect:
        count(seller) == 9L
        sellerStatsController.verifiedBulk("${seller.id}").body == [:]
    }

    def "10 delivered trades earns the badge on the stall, the bulk lookup and the progress card"() {
        given:
        def seller = user(); def buyers = (1..5).collect { user() }; def buyer = buyers[0]
        delivered(seller, buyers, 10)

        expect:
        sellerStatsController.verifiedBulk("${seller.id}").body == [(seller.id): true]
        listingController.publicStall(seller.id, null).body.seller.verified == true
        with(sellerStatsController.myVerificationProgress(signedIn(seller.id)).body) {
            verified == true
            soldCount == 10L
            salesNeeded == 0L
            thresholdSales == SellerVerifiedRule.MIN_DELIVERED_TRADES
        }
    }

    def "a trade a seller makes with themselves never counts"() {
        given:
        def seller = user(); def buyers = (1..5).collect { user() }; def buyer = buyers[0]
        delivered(seller, buyers, 9)
        sale(seller, seller, 'VERIFIED')

        expect:
        count(seller) == 9L
    }

    def "one second account can't earn the badge, however many cheap sales and reviews it adds"() {
        given:
        def seller = user(); def second = user()
        delivered(seller, [second], 11, 0.01G)
        tradeRepo.findAll().findAll { it.sellerUserId == seller.id }.each { review(seller, second, 5, it.id) }

        expect:
        sellerStatsController.verifiedBulk("${seller.id}").body == [:]
        listingController.publicStall(seller.id, null).body.seller.verified == false
        with(sellerStatsController.myVerificationProgress(signedIn(seller.id)).body) {
            !verified
            buyersNeeded == 4L
            valueNeeded == 49.89G
        }
    }

    def "a buyer's many reviews count once towards the badge"() {
        given: 'five buyers; one leaves six five-star reviews, the others three stars each'
        def seller = user(); def buyers = (1..5).collect { user() }
        delivered(seller, buyers, 10)
        6.times { review(seller, buyers[0], 5, null) }
        buyers.drop(1).each { review(seller, it, 3, null) }

        expect: '(5 + 3 + 3 + 3 + 3) / 5, not the 4.2 of all ten reviews'
        SellerVerifiedRule.standing(tradeRepo, reviewRepo, seller.id).ratingAverage == 3.4d
        (reviewRepo.aggregateForUser(seller.id)[0] as List)*.doubleValue() == [10d, 3.4d]
        reviewRepo.aggregateForUser(user().id)[0].every { it == null }
        sellerStatsController.verifiedBulk("${seller.id}").body == [:]
    }
}

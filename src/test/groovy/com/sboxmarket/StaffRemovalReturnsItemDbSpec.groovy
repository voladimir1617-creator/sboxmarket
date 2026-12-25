package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import java.util.concurrent.atomic.AtomicLong

/** Staff taking a listing down must leave the seller holding the item, as the
 *  seller's own unlist does. It used to end CANCELLED with no owner: gone from
 *  the market, missing from inventory, and refused (403) on relist. */
@SpringBootTest
@ActiveProfiles("test")
class StaffRemovalReturnsItemDbSpec extends Specification {

    @Autowired AdminService adminService
    @Autowired SellService sellService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired NotificationRepository notificationRepo

    static final AtomicLong SEQ = new AtomicLong(System.nanoTime() % 1_000_000L)

    private SteamUser person(String role = 'USER') {
        def account = 930_000_000L + SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: String.valueOf(76561197960265728L + account),
            displayName: 'r', role: role,
            tradeUrl: "https://steamcommunity.com/tradeoffer/new/?partner=${account}&token=abcdefgh"))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 0G, currency: 'USD'))
        u
    }

    private Listing listed(Long sellerId, Map extra = [:]) {
        def item = itemRepo.save(new Item(name: "Removed ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 5G, isListed: true, iconEmoji: 'x'))
        listingRepo.save(new Listing([item: item, sellerUserId: sellerId, sellerName: 'r', price: 5G,
            status: 'ACTIVE', listingType: 'BUY_NOW', rarityScore: 0G] + extra))
    }

    def "an item staff take off the market is back with its seller, who can list it again"() {
        given:
        def admin = person('ADMIN')
        def seller = person()
        def l = listed(seller.id)

        when:
        adminService.forceCancelListing(admin.id, l.id, 'Wrong picture')

        then:
        listingRepo.findOwnedBy(seller.id)*.id == [l.id]
        listingRepo.findByItemIdAndStatus(l.item.id, 'ACTIVE').isEmpty()
        notificationRepo.findAll().find { it.userId == seller.id && it.kind == 'LISTING_REMOVED' }
            .body.endsWith('Wrong picture · The item is back in your inventory.')

        and: 'it is not counted as a sale'
        listingRepo.countSoldBySeller(seller.id) == 0

        when:
        def again = sellService.relist(seller.id, 'r', l.id, 6G)

        then:
        again.status == 'ACTIVE'
        listingRepo.findOwnedBy(seller.id).isEmpty()
    }

    def "a site listing with no seller is only closed"() {
        given:
        def l = listed(null)

        when:
        adminService.forceCancelListing(person('ADMIN').id, l.id, 'x')

        then:
        def after = listingRepo.findById(l.id).get()
        after.status == 'CANCELLED'
        after.buyerUserId == null
    }
}

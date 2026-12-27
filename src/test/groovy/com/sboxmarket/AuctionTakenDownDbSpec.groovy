package com.sboxmarket

import com.sboxmarket.event.AuctionBidPlacedEvent
import com.sboxmarket.model.Bid
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Import
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.event.TransactionPhase
import org.springframework.transaction.event.TransactionalEventListener
import spock.lang.Specification
import spock.lang.Unroll

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

/** An auction taken down before its end is told to the pages that have it
 *  open. They counted down to the old end, telling the leader they were on top
 *  of an auction that no longer existed. */
@SpringBootTest
@ActiveProfiles("test")
@Import(Heard)
class AuctionTakenDownDbSpec extends Specification {

    @TestConfiguration
    static class Heard {
        static final List<AuctionBidPlacedEvent> EVENTS = new CopyOnWriteArrayList<>()
        @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
        void on(AuctionBidPlacedEvent e) { EVENTS << e }
    }

    @Autowired AdminService adminService
    @Autowired SellService sellService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BidRepository bidRepo

    static final AtomicLong SEQ = new AtomicLong(System.nanoTime() % 1_000_000L)

    private SteamUser person(String role = 'USER') {
        def account = 940_000_000L + SEQ.getAndIncrement()
        def u = userRepo.save(new SteamUser(steamId64: String.valueOf(76561197960265728L + account), displayName: 'a', role: role))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 0G, currency: 'USD'))
        u
    }

    private Listing auction(Long sellerId, Long bidderId) {
        def item = itemRepo.save(new Item(name: "Taken down ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 5G, isListed: true, iconEmoji: 'x'))
        def l = listingRepo.save(new Listing(item: item, sellerUserId: sellerId, sellerName: 'a', price: 5G,
            status: 'ACTIVE', listingType: 'AUCTION', rarityScore: 0G, expiresAt: System.currentTimeMillis() + 3600_000L,
            currentBid: bidderId ? 6G : null, currentBidderId: bidderId, bidCount: bidderId ? 1 : 0))
        if (bidderId) bidRepo.save(new Bid(listingId: l.id, bidderUserId: bidderId, bidderName: 'b', amount: 6G, kind: 'MANUAL', status: 'WINNING'))
        l
    }

    @Unroll
    def "open pages hear that an auction ended when it is taken down by #who"() {
        given:
        def seller = person()
        def admin = person('ADMIN')
        def l = auction(seller.id, who == 'the seller' ? null : person().id)

        when:
        switch (who) {
            case 'the seller': sellService.cancelListing(seller.id, l.id); break
            case 'staff': adminService.forceCancelListing(admin.id, l.id, 'x'); break
            case 'a ban': adminService.banUser(admin.id, seller.id, 'x'); break
        }

        then:
        def heard = Heard.EVENTS.findAll { it.listingId == l.id }
        heard.size() == 1
        heard[0].status != 'ACTIVE'
        heard[0].status == listingRepo.findById(l.id).get().status

        where:
        who << ['the seller', 'staff', 'a ban']
    }
}

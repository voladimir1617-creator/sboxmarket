package com.sboxmarket

import com.sboxmarket.model.EscrowedItem
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Trade
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.*
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.jdbc.core.JdbcTemplate
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification
import spock.lang.Unroll

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

/**
 * The bot's custody of a real Steam item must always agree with the listing:
 * an item is on sale, owed to a buyer, or on its way back to its seller, and
 * never two of those or none. Real services and database; the Steam sidecar is
 * a stub that records what it was told to send.
 */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:bot-custody-consistency;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@ActiveProfiles("test")
class BotCustodyConsistencyDbSpec extends Specification {

    @Autowired SteamEscrowService escrow
    @Autowired SellService sellService
    @Autowired BidService bidService
    @Autowired PurchaseService purchaseService
    @Autowired AdminService adminService
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired TradeRepository tradeRepo
    @Autowired EscrowedItemRepository custodyRepo
    @Autowired NotificationRepository bellRepo
    @Autowired JdbcTemplate jdbc

    static final AtomicLong SEQ = new AtomicLong(1)

    List<String> sent = new CopyOnWriteArrayList<>()
    Closure onSend = { }
    SteamTradeBotService bot
    SteamTradeBotService realBot

    def setup() {
        realBot = escrow.steamTradeBotService
        bot = Stub(SteamTradeBotService) {
            isEnabled() >> true
            sendOffer(*_) >> { List args ->
                onSend.call()
                sent << (args[1][0] as String)
                new SteamBotResult(ok: true, offerId: 'ret-' + SEQ.getAndIncrement(), status: 'sent')
            }
        }
        escrow.steamTradeBotService = bot
    }

    def cleanup() { escrow.steamTradeBotService = realBot }

    private SteamUser person(String role = 'USER', BigDecimal balance = 100G) {
        def n = SEQ.getAndIncrement()
        def account = 910_000_000L + n
        def u = userRepo.save(new SteamUser(steamId64: String.valueOf(76561197960265728L + account),
            displayName: "c${n}", role: role,
            tradeUrl: "https://steamcommunity.com/tradeoffer/new/?partner=${account}&token=abcdefgh"))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance, currency: 'USD'))
        u
    }

    private Listing held(SteamUser seller, String status = 'ACTIVE', String custody = 'IN_CUSTODY', Map extra = [:]) {
        def n = SEQ.getAndIncrement()
        def item = itemRepo.save(new Item(name: "Held ${n}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: 50G, isListed: true, iconEmoji: 'x'))
        def l = listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: 'c', price: 50G,
            status: status, listingType: 'BUY_NOW', rarityScore: 0G] + extra))
        custodyRepo.save(new EscrowedItem(listingId: l.id, sellerUserId: seller.id, assetId: "a${n}",
            heldAssetId: "h${n}", marketHashName: item.name, custodyState: custody))
        l
    }

    private EscrowedItem custody(Listing l) { custodyRepo.findByListingId(l.id) }
    private String asset(Listing l) { custody(l).heldAssetId }
    private Long walletId(SteamUser u) { walletRepo.findByUsername("steam_${u.steamId64}").id }

    private void age(Listing l) {
        jdbc.update('UPDATE escrowed_items SET updated_at = ? WHERE listing_id = ?',
            System.currentTimeMillis() - 7_200_000L, l.id)
    }

    def "a seller cancel sends the item back only once the listing is off sale for everyone"() {
        given:
        def seller = person()
        def l = held(seller)
        String seenByOthers = null
        onSend = {
            // what any other request reads at the instant the item leaves
            Thread.start { seenByOthers = jdbc.queryForObject(
                'SELECT status FROM listings WHERE id = ?', String, l.id) }.join()
        }

        when:
        sellService.cancelListing(seller.id, l.id)

        then:
        sent == [asset(l)]
        seenByOthers == 'CANCELLED'
        custody(l).custodyState == 'RETURNED'
    }

    def "a buy that wins while the seller cancels keeps the item for the buyer"() {
        given: 'the buy commits after the cancel read the listing as ACTIVE'
        def seller = person()
        def buyer = person()
        def l = held(seller)
        def real = sellService.steamEscrowService
        def bought = false
        sellService.steamEscrowService = Spy(SteamEscrowService) {
            isEscrowEnabled() >> true
            hasCustodyRow(_) >> {
                if (!bought) {
                    bought = true
                    Thread.start { purchaseService.buy(walletId(buyer), buyer.id, l.id) }.join()
                }
                true
            }
            returnToSeller(*_) >> { List a -> real.returnToSeller(a[0] as Long, a[1] as String) }
        }

        when:
        try { sellService.cancelListing(seller.id, l.id) } catch (Exception ignore) { }

        then:
        bought
        listingRepo.findById(l.id).get().buyerUserId == buyer.id
        tradeRepo.findByListingId(l.id).state.startsWith('PENDING_')
        sent.isEmpty()
        custody(l).custodyState == 'IN_CUSTODY'

        cleanup:
        sellService.steamEscrowService = real
    }

    def "an unsold auction sends the item back only after the auction is closed for everyone"() {
        given:
        def seller = person()
        def l = held(seller, 'ACTIVE', 'IN_CUSTODY',
            [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() - 1000L])
        String seenByOthers = null
        onSend = {
            Thread.start { seenByOthers = jdbc.queryForObject(
                'SELECT status FROM listings WHERE id = ?', String, l.id) }.join()
        }

        when:
        bidService.sweepExpired()

        then:
        sent == [asset(l)]
        seenByOthers == 'SOLD'
    }

    @Unroll
    def "an item held for a listing staff closed (#how) goes back to its seller"() {
        given:
        def admin = person('ADMIN')
        def seller = person()
        def l = held(seller)

        when:
        close.call(adminService, admin.id, seller.id, l.id)
        age(l)
        escrow.sweepStrandedCustody()
        escrow.sweepPendingReturns()

        then:
        sent == [asset(l)]
        custody(l).custodyState == 'RETURNED'

        when: 'and only once'
        age(l)
        escrow.sweepStrandedCustody()
        escrow.sweepPendingReturns()

        then:
        sent.size() == 1

        where:
        how             | close
        'taken down'    | { svc, ad, sl, id -> svc.forceCancelListing(ad, id, 'x') }
        'seller banned' | { svc, ad, sl, id -> svc.banUser(ad, sl, 'x') }
    }

    def "the seller is told where an item our bot holds goes when staff take its listing down"() {
        given:
        def admin = person('ADMIN')
        def seller = person()
        def l = held(seller)

        when:
        adminService.forceCancelListing(admin.id, l.id, 'Wrong picture')

        then:
        bellRepo.findAll().find { it.userId == seller.id && it.kind == 'LISTING_REMOVED' }.body ==
            "${l.item.name}: Wrong picture · Our bot sends the item back to your Steam with a trade offer. My Stall shows where it is."
    }

    @Unroll
    def "the reconcile sweep never touches an item that is #what"() {
        given:
        def seller = person()
        def buyer = person()
        def l = held(seller)
        switch (what) {
            case 'on sale': break
            case 'owed to a buyer': purchaseService.buy(walletId(buyer), buyer.id, l.id); break
            case 'sold and settled':
                purchaseService.buy(walletId(buyer), buyer.id, l.id)
                jdbc.update("UPDATE trades SET state = 'VERIFIED' WHERE listing_id = ?", l.id)
                jdbc.update('UPDATE listings SET buyer_user_id = seller_user_id WHERE id = ?', l.id)
                break
            case 'frozen in a dispute':
                purchaseService.buy(walletId(buyer), buyer.id, l.id)
                jdbc.update("UPDATE trades SET state = 'DISPUTED' WHERE listing_id = ?", l.id)
                jdbc.update("UPDATE listings SET status = 'CANCELLED' WHERE id = ?", l.id)
        }
        age(l)

        when:
        escrow.sweepStrandedCustody()
        escrow.sweepPendingReturns()

        then:
        sent.isEmpty()
        custody(l).returnRequestedAt == null

        where:
        what << ['on sale', 'owed to a buyer', 'sold and settled', 'frozen in a dispute']
    }

    def "an item that landed but whose listing never went live is put on sale"() {
        given:
        def l = held(person(), 'PENDING_ESCROW')
        age(l)

        when:
        escrow.sweepStrandedCustody()

        then:
        listingRepo.findById(l.id).get().status == 'ACTIVE'
        sent.isEmpty()
    }

    def "a banned seller's item coming out of a hold is sent back, not put on sale"() {
        given:
        def seller = person()
        def l = held(seller, 'PENDING_ESCROW')
        jdbc.update('UPDATE steam_users SET banned = TRUE WHERE id = ?', seller.id)
        age(l)

        when:
        escrow.sweepStrandedCustody()
        escrow.sweepPendingReturns()

        then:
        listingRepo.findById(l.id).get().status == 'CANCELLED'
        sent == [asset(l)]
    }
}

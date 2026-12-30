package com.sboxmarket

import com.sboxmarket.exception.BadRequestException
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

/** The leader's cap can change without a new bid, and that never moves the price. */
@SpringBootTest
@ActiveProfiles("test")
class BidCapDbSpec extends Specification {

    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired BidRepository bidRepo
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired BidService bidService
    @Autowired AuctionFundsService funds

    static long seq = System.nanoTime() % 1_000_000_000L

    private SteamUser user(String balance = '100.00') {
        def n = ++seq
        def u = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'),
            displayName: "c-${n}", role: 'USER', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc'))
        walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: new BigDecimal(balance), currency: 'USD'))
        u
    }
    private Long auction(SteamUser s, Map more = [:]) {
        def i = itemRepo.save(new Item(name: "Cap ${++seq}", category: 'Hats', rarity: 'Standard', lowestPrice: 0G))
        listingRepo.save(new Listing([item: i, sellerUserId: s.id, sellerName: 's', condition: '', price: 4G, status: 'ACTIVE',
            listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 20_000L] + more)).id
    }
    private List now(Long id) {
        def l = listingRepo.findById(id).get()
        [l.currentBid?.toPlainString(), l.currentBidderId, l.bidCount, l.expiresAt, bidRepo.findByListing(id).size()]
    }
    private String refused(Closure c) {
        try { c(); null } catch (BadRequestException e) { e.code }
    }

    def "a leader sets, raises and lowers the cap; price, bids and clock stay, and the last cap counts"() {
        given:
        def s = user(); def a = user(); def b = user()
        def id = auction(s)
        bidService.placeBid(a.id, 'a', id, 4G, null)
        def before = now(id)

        when:
        bidService.changeCap(a.id, id, 12G)
        then:
        now(id) == before
        funds.committed(a.id) == 12G

        when:
        bidService.changeCap(a.id, id, 20G)
        bidService.changeCap(a.id, id, 11.60G)
        then:
        now(id) == before
        funds.committed(a.id) == 11.60G

        when: "a rival above the new cap, under the old ones"
        bidService.placeBid(b.id, 'b', id, 11.75G, null)
        then:
        now(id)[0..1] == ['11.75', b.id]
    }

    def "a rival under the changed cap is answered by it"() {
        given:
        def s = user(); def a = user(); def b = user()
        def id = auction(s)
        bidService.placeBid(a.id, 'a', id, 4G, null)
        bidService.changeCap(a.id, id, 9G)
        when:
        bidService.placeBid(b.id, 'b', id, 6G, null)
        then:
        now(id)[0..1] == ['6.10', a.id]
        when: "lowered after auto-bids left older rows with the old cap"
        bidService.changeCap(a.id, id, 7G)
        then:
        funds.committed(a.id) == 7G
        bidRepo.findByListing(id).findAll { it.bidderUserId == a.id }*.maxAmount.findAll()*.toPlainString() == ['7.00']
    }

    def "a raise with a lower cap keeps the cap as typed; a raise without one keeps the old cap"() {
        given:
        def s = user(); def a = user()
        def id = auction(s)
        bidService.placeBid(a.id, 'a', id, 4G, 12G)
        when:
        bidService.placeBid(a.id, 'a', id, 5G, null)
        then:
        funds.committed(a.id) == 12G
        when:
        bidService.placeBid(a.id, 'a', id, 6G, 8G)
        then:
        funds.committed(a.id) == 8G
        when:
        bidService.placeBid(a.id, 'a', id, 7G, null)
        then:
        funds.committed(a.id) == 8G
    }

    def "refused: not the leader, at or under the bid, more than is free, ended, hidden"() {
        given:
        def s = user(); def a = user('10.00'); def b = user()
        def id = auction(s)
        bidService.placeBid(b.id, 'b', id, 4G, null)
        bidService.placeBid(a.id, 'a', id, 5G, null)
        def other = auction(s)
        bidService.placeBid(a.id, 'a', other, 4G, null)
        def before = now(id)
        expect:
        refused { bidService.changeCap(b.id, id, 50G) } == 'NOT_LEADING'
        refused { bidService.changeCap(s.id, id, 50G) } == 'NOT_LEADING'
        refused { bidService.changeCap(a.id, id, 5G) } == 'INVALID_MAX_BID'
        refused { bidService.changeCap(a.id, id, null) } == 'INVALID_MAX_BID'
        refused { bidService.changeCap(a.id, id, 6.01G) } == 'INSUFFICIENT_BALANCE'
        refused { bidService.changeCap(a.id, id, 6G) } == null
        now(id) == before

        when:
        def l = listingRepo.findById(id).get(); l.hidden = true; listingRepo.save(l)
        def e = listingRepo.findById(other).get(); e.expiresAt = System.currentTimeMillis() - 1000; listingRepo.save(e)
        then:
        refused { bidService.changeCap(a.id, id, 5.50G) } == 'NOT_ACTIVE'
        refused { bidService.changeCap(a.id, other, 4.50G) } == 'EXPIRED'
    }

    def "a frozen wallet can lower the cap but not raise it"() {
        given:
        def s = user(); def a = user()
        def id = auction(s)
        bidService.placeBid(a.id, 'a', id, 4G, 12G)
        def w = walletRepo.findByUsername("steam_${a.steamId64}".toString()); w.frozen = true; walletRepo.save(w)
        expect:
        refused { bidService.changeCap(a.id, id, 13G) } == 'WALLET_FROZEN'
        refused { bidService.changeCap(a.id, id, 6G) } == null
    }
}

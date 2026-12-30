package com.sboxmarket

import com.fasterxml.jackson.databind.ObjectMapper
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.SteamPriceRules
import com.sboxmarket.service.ZeroResultSearchTracker
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.ApplicationContext
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import org.springframework.test.web.servlet.request.RequestPostProcessor
import spock.lang.Specification
import spock.lang.Unroll

/**
 * Deals, minimum discount, New, Affordable and Hide mine are filters of the market's
 * query. They used to run in the browser over the rows already loaded, so a
 * match on page 2 read as "nothing found".
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class MarketQuickFiltersDbSpec extends Specification {

    static final long HOUR = 3_600_000L

    @Autowired ApplicationContext ctx
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired ZeroResultSearchTracker tracker

    String tag = "Qf${System.nanoTime()}"
    static int ip = 0

    def cleanup() {
        def items = itemRepo.findAll().findAll { it.name.startsWith(tag) }
        listingRepo.deleteAll(items.collectMany { listingRepo.findByItemIdAndStatus(it.id, 'ACTIVE') })
        itemRepo.deleteAll(items)
    }

    private Item item(String name, BigDecimal steam = null) {
        itemRepo.save(new Item(name: "$tag $name", category: 'Hats', rarity: 'Standard', supply: 3, totalSold: 0,
            lowestPrice: 3G, isListed: true, iconEmoji: 'x', steamPrice: steam))
    }

    private Listing list(Item it, BigDecimal price, Map over = [:]) {
        listingRepo.save(new Listing([item: it, sellerName: 's', price: price, status: 'ACTIVE', listingType: 'BUY_NOW',
            listedAt: System.currentTimeMillis() - 48 * HOUR] + over))
    }

    private Long viewerWith(BigDecimal balance) {
        def u = userRepo.save(new SteamUser(steamId64: "7656${System.nanoTime()}".take(17), displayName: 'v'))
        if (balance != null) walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: balance))
        u.id
    }

    private def response(Map params, Long viewer = null) {
        def req = MockMvcRequestBuilders.get('/api/listings').param('search', tag)
        params.each { k, v -> req.param(k as String, v as String) }
        if (viewer != null) req.sessionAttr(SteamAuthController.SESSION_USER_ID, viewer)
        int n = ++ip
        req.with({ r -> r.remoteAddr = "10.88.${n >> 8}.${n & 255}"; r } as RequestPostProcessor)
        ctx.getBean(MockMvc).perform(req).andReturn().response
    }

    private Map get(Map params, Long viewer = null) {
        new ObjectMapper().readValue(response([limit: 50] + params, viewer).contentAsString, Map)
    }

    private static List<Long> ids(Map page) { page.items*.id*.longValue() }

    /** Every edge of the rules, one listing each. A starting bid (noBid) is no discount. */
    private Map<String, Listing> stock() {
        long now = System.currentTimeMillis()
        def steam10 = item('steam ten', 10G)
        def stale = item('stale', 10G)
        stale.steamUpdatedAt = now - SteamPriceRules.STALE_AFTER_MS - HOUR
        stale = itemRepo.save(stale)
        [
            off50     : list(steam10, 5G),
            off20     : list(steam10, 8G),
            off19     : list(steam10, 8.01G, [listedAt: now - 23 * HOUR]),
            off10     : list(steam10, 9G),
            justUnder : list(steam10, 9.99G, [listingType: null]),
            same      : list(steam10, 10G, [listedAt: now - 1000]),
            over      : list(steam10, 12G),
            dayOld    : list(steam10, 12.5G, [listedAt: now - 24 * HOUR - 60_000]),
            bidLow    : list(steam10, 1G, [listingType: 'AUCTION', currentBid: 7G]),
            bidOver   : list(steam10, 1.5G, [listingType: 'AUCTION', currentBid: 11G]),
            noBid     : list(steam10, 2G, [listingType: 'AUCTION']),
            noSteam   : list(item('no steam'), 1G),
            staleSteam: list(stale, 1.25G),
        ]
    }

    @Unroll
    def "#params keeps exactly #kept, in order, on every page and in the total"() {
        given:
        def rows = stock()
        def want = kept.collect { rows[it].id }

        when:
        def whole = get([sort: 'price_asc'] + params)
        def paged = (0..<kept.size()).collectMany { ids(get([sort: 'price_asc', limit: 1, offset: it] + params)) }
        def totals = (0..kept.size()).collect { get([sort: 'price_asc', limit: 1, offset: it] + params).total } as Set

        then:
        ids(whole) == want
        paged == want
        totals == [kept.size()] as Set

        and: "the discount sort, which reads the same Steam prices, keeps the same set"
        ids(get([sort: 'discount'] + params)) as Set == want as Set

        where:
        params                               || kept
        [deals: 1]                           || ['off50', 'bidLow', 'off20', 'off19', 'off10', 'justUnder']
        [discount: 10]                       || ['off50', 'bidLow', 'off20', 'off19', 'off10']
        [discount: 20]                       || ['off50', 'bidLow', 'off20']
        [discount: 50]                       || ['off50']
        [new: 1]                             || ['off19', 'same']
        [deals: 1, new: 1]                   || ['off19']
        [deals: 1, discount: 20, minPrice: 6] || ['bidLow', 'off20']
        [discount: 20, listingType: 'AUCTION'] || ['bidLow']
    }

    def "Affordable uses the signed-in balance, against the price a card shows"() {
        given:
        def rows = stock()
        def viewer = viewerWith(8G)
        int all = rows.size()

        expect: "8.00 buys what costs 8.00; the auction bid up to 11.00 is out"
        ids(get([sort: 'price_asc', aff: 1], viewer)) ==
            ['noSteam', 'staleSteam', 'noBid', 'off50', 'bidLow', 'off20'].collect { rows[it].id }

        and: "a minimum above the balance finds nothing: it is not read as a swapped price range"
        get([aff: 1, minPrice: 9], viewer).total == 0

        and: "no balance to compare with: no filter, as with no button"
        get([aff: 1]).total == all
        get([aff: 1], viewerWith(0G)).total == all
        get([aff: 1], viewerWith(null)).total == all

        and: "an answer that depends on the balance is not kept by the browser"
        response([aff: 1], viewer).getHeader('Cache-Control').contains('no-store')
        response([:], viewer).getHeader('Cache-Control').contains('max-age=10')
    }

    def "Affordable leaves out the money held for auctions the viewer is winning"() {
        given: "10.00 in the wallet, 3.00 of it on a leading bid"
        def viewer = viewerWith(10G)
        def it = item('held')
        def cheap = list(it, 7G)
        list(it, 8G)
        def led = list(it, 1G, [listingType: 'AUCTION', currentBid: 3G, currentBidderId: viewer, bidCount: 1,
            expiresAt: System.currentTimeMillis() + HOUR])

        expect: "7.00 is free: the 8.00 copy would be refused"
        ids(get([sort: 'price_asc', aff: 1], viewer)) == [led.id, cheap.id]

        when: "all of it is held"
        led.currentBid = 10G
        listingRepo.save(led)

        then: "nothing is affordable, rather than everything"
        get([aff: 1], viewer).total == 0
    }

    def "Hide mine leaves out the signed-in viewer's own listings, and nobody else's"() {
        given:
        def it = item('mine')
        def me = viewerWith(null)
        def other = viewerWith(null)
        list(it, 1G, [sellerUserId: me])
        def theirs = list(it, 2G, [sellerUserId: other])
        def system = list(it, 3G)
        list(it, 4G, [sellerUserId: me, listingType: 'AUCTION'])

        expect:
        ids(get([sort: 'price_asc', hideMine: 1], me)) == [theirs.id, system.id]
        (0..2).collect { n -> get([limit: 1, offset: n, hideMine: 1], me).total } == [2, 2, 2]

        and: "without the button, and signed out, everything shows"
        get([:], me).total == 4
        get([hideMine: 1]).total == 4
    }

    def "Goes to Steam leaves out the copies SkinBox sells itself, one row per item too"() {
        given:
        def seller = viewerWith(null)
        def both = item('both')
        def house = item('house')
        def ownCopy = list(both, 1G)
        def players = list(both, 2G, [sellerUserId: seller])
        def auction = list(both, 3G, [sellerUserId: seller, listingType: 'AUCTION'])
        def stays = list(house, 1.5G)

        expect: "in order, on every page and in the total"
        ids(get([sort: 'price_asc', steam: 1])) == [players.id, auction.id]
        (0..2).collect { n -> get([limit: 1, offset: n, steam: 1]).total } == [2, 2, 2]

        and: "an item's card shows its cheapest copy that goes to Steam; an item with none has no card"
        ids(get([sort: 'price_desc', group: 'item', steam: 1])) == [players.id]

        and: "without the filter all of them, as for a value that means nothing"
        [[:], [steam: 0], [steam: 'x']].every {
            ids(get([sort: 'price_asc'] + it)) == [ownCopy.id, stays.id, players.id, auction.id]
        }
    }

    def "a full page of the viewer's own listings doesn't hide the others behind it"() {
        given:
        def me = viewerWith(null)
        def it = item('stall')
        listingRepo.saveAll((1..120).collect { n ->
            new Listing(item: it, sellerName: 's', sellerUserId: me, price: 500G + n, status: 'ACTIVE', listingType: 'BUY_NOW', listedAt: 1000L)
        })
        def other = list(it, 4G)

        expect: "the grid's own first request"
        new ObjectMapper().readValue(response([sort: 'price_desc', hideMine: 1], me).contentAsString, List)*.id*.longValue() == [other.id]
    }

    def "matches behind a full page of dearer listings are on page one"() {
        given:
        def dear = item('dear', 10G)
        listingRepo.saveAll((1..120).collect {
            new Listing(item: dear, sellerName: 's', price: 500G + it, status: 'ACTIVE', listingType: 'BUY_NOW', listedAt: 1000L)
        })
        def deal = list(item('deal', 10G), 4G, [listedAt: System.currentTimeMillis()])

        expect: "the grid's own first request: a bare list of up to 100"
        [[deals: 1], [discount: 50], [new: 1], [aff: 1]].each { params ->
            def rows = new ObjectMapper().readValue(
                response([sort: 'price_desc'] + params, viewerWith(100G)).contentAsString, List)
            assert rows*.id*.longValue() == [deal.id] : "$params"
        }
    }

    def "a search emptied by a quick filter is not counted as an item nobody sells"() {
        given:
        list(item('owned', 10G), 20G)

        when:
        [[deals: 1], [discount: 5], [new: 1]].each { assert get(it).total == 0 }

        then:
        !tracker.top(ZeroResultSearchTracker.MAX_TERMS)*.term*.toLowerCase().contains(tag.toLowerCase())
    }

    def "a junk flag or percentage is refused, not a server error"() {
        expect:
        response([deals: "1' OR 1=1"]).status == 400
        response([discount: 'abc']).status == 400
        get([discount: -5]).total == 0
        get([discount: 5000]).total == 0
    }
}

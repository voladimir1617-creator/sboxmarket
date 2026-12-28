package com.sboxmarket

import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.*
import com.sboxmarket.repository.*
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.http.MediaType
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders as Req
import spock.lang.Specification
import spock.lang.Unroll

import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/** Taking down, or re-pricing, only the listings a seller picked in My Stall. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:picked-listings;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'
])
@AutoConfigureMockMvc
@ActiveProfiles("test")
class PickedListingsHttpSpec extends Specification {

    @Autowired MockMvc mvc
    @Autowired SteamUserRepository userRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired com.sboxmarket.service.SellService sellService

    static final AtomicLong SEQ = new AtomicLong(1)

    private SteamUser user() {
        def n = SEQ.getAndIncrement()
        userRepo.save(new SteamUser(steamId64: '7656129' + String.valueOf(n).padLeft(10, '0'), displayName: "picked-${n}".toString()))
    }
    private Listing listing(SteamUser seller, BigDecimal price, Map extra = [:]) {
        def item = itemRepo.save(new Item(name: "Picked ${SEQ.getAndIncrement()}", category: 'Hats', rarity: 'Standard',
            supply: 1, totalSold: 0, lowestPrice: price, steamPrice: price, isListed: true, iconEmoji: 'H'))
        listingRepo.save(new Listing([item: item, sellerUserId: seller.id, sellerName: seller.displayName, condition: '',
            price: price, status: 'ACTIVE', listingType: 'BUY_NOW'] + extra))
    }
    private Map send(SteamUser u, def req, Map body) {
        def session = new MockHttpSession()
        if (u) session.setAttribute(SteamAuthController.SESSION_USER_ID, u.id)
        def r = mvc.perform(req.session(session).contentType(MediaType.APPLICATION_JSON).content(JsonOutput.toJson(body))).andReturn().response
        [status: r.status, json: r.contentAsString ? new JsonSlurper().parseText(r.contentAsString) : null]
    }
    private Listing now(Listing l) { listingRepo.findById(l.id).get() }

    def "takes down the picked listings and says which one could not come down"() {
        given:
        def me = user()
        def other = user()
        def a = listing(me, 5G), b = listing(me, 6G), kept = listing(me, 7G)
        def bidOn = listing(me, 8G, [listingType: 'AUCTION', bidCount: 2, currentBid: 9G, expiresAt: System.currentTimeMillis() + 3_600_000L])
        def theirs = listing(other, 9G)

        when:
        def r = send(me, Req.post('/api/listings/my-stall/cancel'), [listingIds: [a.id, bidOn.id, theirs.id, b.id]])

        then:
        r.status == 200
        r.json.cancelled as Set == [a.id, b.id] as Set
        r.json.failed*.listingId as Set == [bidOn.id, theirs.id] as Set
        r.json.failed.find { it.listingId == bidOn.id }.code == 'AUCTION_HAS_BIDS'
        [a, b].every { now(it).status != 'ACTIVE' }
        [kept, bidOn, theirs].every { now(it).status == 'ACTIVE' }
    }

    def "re-prices only the picked listings, and never another seller's"() {
        given:
        def me = user()
        def other = user()
        def a = listing(me, 10G), kept = listing(me, 10G), theirs = listing(other, 10G)

        when:
        def r = send(me, Req.put('/api/listings/my-stall/bulk-adjust'), [percent: -10, listingIds: [a.id, theirs.id]])

        then:
        r.status == 200
        r.json.touched == 1
        now(a).price == 9G
        now(kept).price == 10G
        now(theirs).price == 10G
    }

    @Unroll
    def "a list of #ids is refused, never read as every listing"() {
        given:
        def me = user()
        def a = listing(me, 10G)

        expect:
        send(me, Req.put('/api/listings/my-stall/bulk-adjust'), [percent: -10, listingIds: ids]).status == 400
        send(me, Req.post('/api/listings/my-stall/cancel'), [listingIds: ids]).status == 400
        now(a).price == 10G
        now(a).status == 'ACTIVE'

        where:
        ids << [[], null, 'all', ['x'], (1..501).toList()]
    }

    def "the same listing taken down three times at once is down, and nobody is told of an internal error"() {
        given:
        def me = user()

        expect:
        (1..12).every {
            def l = listing(me, 5G)
            def pool = Executors.newFixedThreadPool(3)
            def go = new CountDownLatch(1)
            def answers = (1..3).collect {
                pool.submit({ go.await(); sellService.cancelPicked(me.id, [l.id]) } as Callable)   // past the request limit
            }
            go.countDown()
            def rows = answers.collect { it.get(60, TimeUnit.SECONDS) }
            pool.shutdown()
            def codes = rows.collectMany { it.failed*.code } as Set
            assert codes - ['LISTING_NOT_AVAILABLE'] as Set == [] as Set
            assert rows.collectMany { it.cancelled } == [l.id]
            now(l).status != 'ACTIVE'
        }
    }

    def "his own Steam item taken off sale is not also in the Platform Inventory, one bought here is"() {
        given:
        def me = user()
        def fromSteam = listing(me, 5G, [assetId: '4400' + SEQ.getAndIncrement()])
        def boughtHere = listing(me, 6G)

        when:
        send(me, Req.post('/api/listings/my-stall/cancel'), [listingIds: [fromSteam.id, boughtHere.id]])
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, me.id)
        def shown = mvc.perform(Req.get('/api/listings/inventory').session(session)).andReturn().response

        then:
        new JsonSlurper().parseText(shown.contentAsString)*.id == [boughtHere.id]
        shown.getHeader('X-Total-Count') == '1'
        listingRepo.sumOwnedInventoryValueBy(me.id) == 6G
        now(fromSteam).status == 'SOLD'
    }

    def "a price that can't move says why"() {
        given:
        def me = user()
        def cut = listing(me, 10G), low = listing(me, 0.01G), small = listing(me, 0.04G)
        def bidOn = listing(me, 8G, [listingType: 'AUCTION', expiresAt: System.currentTimeMillis() + 3_600_000L])

        when:
        def r = send(me, Req.put('/api/listings/my-stall/bulk-adjust'), [percent: -10, listingIds: [cut.id, low.id, small.id, bidOn.id]])

        then:
        r.json.touched == 1
        r.json.skipped == 3
        r.json.kept.collectEntries { [it.listingId, it.reason] } == [(low.id as int): 'LOWEST', (small.id as int): 'TOO_SMALL', (bidOn.id as int): 'AUCTION']
    }

    def "signed out, nothing comes down"() {
        expect:
        send(null, Req.post('/api/listings/my-stall/cancel'), [listingIds: [1]]).status == 401
    }
}

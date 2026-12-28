package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Transaction
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.MarketListingPager
import com.sboxmarket.service.MarketListingPager.QuickFilters
import com.sboxmarket.service.WalletSignals
import jakarta.persistence.EntityManager
import jakarta.persistence.PersistenceContext
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification
import spock.lang.Unroll

/**
 * A big market remembers for a few seconds which items come first. What it
 * must never do is show a price, a number of copies or a listing from then.
 */
@SpringBootTest
@ActiveProfiles("test")
class BigMarketRankingDbSpec extends Specification {

    @PersistenceContext EntityManager entityManager
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo

    List<Listing> listed = []

    def cleanup() {
        listingRepo.deleteAllById(listed*.id)
        itemRepo.deleteAllById(listed*.item*.id.unique())
    }

    private Listing list(BigDecimal price, Item item = null) {
        item = item ?: itemRepo.save(new Item(name: "Big ${System.nanoTime()}", category: 'Hats', rarity: 'Standard', supply: 1,
            totalSold: 0, lowestPrice: price, isListed: true, iconEmoji: 'x', steamPrice: price, steamUpdatedAt: System.currentTimeMillis()))
        def l = listingRepo.save(new Listing(item: item, price: price, sellerUserId: 77L, sellerName: 's',
            status: 'ACTIVE', listingType: 'BUY_NOW', listedAt: 1_700_000_000_000L))
        listed << l
        l
    }

    private void change(Listing l, Map to) {
        def row = listingRepo.findById(l.id).get()
        to.each { k, v -> row[k as String] = v }
        listingRepo.save(row)
    }

    @Unroll
    def "remembered picks are shown as they are now (#view)"() {
        given: 'three items dearer than anything else in the shared test database'
        def (a, b, c) = [9_000_000G, 8_000_000G, 7_000_000G].collect { list(it) }
        def pager = new MarketListingPager(entityManager: entityManager, bigMarket: 1L)
        def top = { -> pager.page('price_desc', 'All', 'All', null, null, null, null, [], 0, 2, new QuickFilters([(view): true])).items }

        expect:
        top()*.id == [a.id, b.id]

        when: 'a cheaper copy arrives'
        def cheaper = list(8_500_000G, a.item)

        then:
        top()*.id == [cheaper.id, b.id]
        view != 'byItem' || top()*.copies == [2, 1]

        when: 'a price changes'
        change(b, [price: 7_500_000G])

        then:
        top()*.price*.intValue() == [8_500_000, 7_500_000]

        when: 'an item sells out'
        change(b, [status: 'SOLD'])

        then: 'the next one takes its place'
        top()*.id == [cheaper.id, c.id]

        where:
        view << ['byItem', 'showcase']
    }

    def "the remembered order keeps its counts, and a filtered read never borrows them"() {
        given:
        def l = list(9_000_000G)
        def pager = new MarketListingPager(entityManager: entityManager, bigMarket: 1L)
        def read = { BigDecimal min -> pager.page('price_desc', 'All', 'All', min, null, null, null, [], 0, 1, new QuickFilters(byItem: true)).counts }

        when:
        def first = read(null)
        def again = read(null)
        def dear = read(9_000_000G)

        then:
        first.listings > 0
        first.categories.values().sum() <= first.listings
        again.is(first)
        dear.listings == 1
        dear.categories == [(l.item.category): 1L]
    }

    def "a remembered rail is read again, and chosen again when a pick no longer fits"() {
        given:
        def repo = Mock(ListingRepository)
        def service = new ListingService(listingRepository: repo)
        def deal = { long id, BigDecimal price -> new Listing(id: id, price: price, item: new Item(id: id, steamPrice: 10G)) }

        when:
        def first = service.findTopDeals(1)
        def second = service.findTopDeals(1)
        def third = service.findTopDeals(1)
        def fourth = service.findTopDeals(1)

        then:
        3 * repo.findTopDeals(_, _) >>> [[deal(1, 2G)], [deal(2, 3G)], [deal(3, 4G)]]
        3 * repo.findVisibleByIds(_) >>> [[deal(1, 5G)], [], [deal(2, 11G)]]
        first*.id == [1L]
        second*.price == [5G]   // same pick, today's price
        third*.id == [2L]       // sold: chosen again
        fourth*.id == [3L]      // no longer below Steam: chosen again
    }

    def "only users with a frozen wallet or a deposit once disputed are read in full"() {
        given:
        def users = (0..4).collect { userRepo.save(new SteamUser(steamId64: "7656${System.nanoTime()}".take(17), displayName: "U$it")) }
        def wallets = users.withIndex().collect { u, i -> walletRepo.save(new Wallet(username: "steam_${u.steamId64}", balance: 0G, frozen: i == 1)) }
        def tx = { int i, String type, String status, String text -> txRepo.save(new Transaction(walletId: wallets[i].id, type: type,
            status: status, amount: 5G, description: text)) }
        def txs = [tx(0, 'DEPOSIT', 'COMPLETED', 'Card'), tx(2, 'DEPOSIT', 'DISPUTED', null),
                   tx(3, 'DEPOSIT', 'COMPLETED', 'Card [DISPUTE_CLEARED by staff]'), tx(4, 'WITHDRAW', 'DISPUTED', null)]

        expect:
        WalletSignals.worthReading(users, walletRepo, txRepo) == [users[1].id, users[2].id, users[3].id] as Set

        cleanup:
        txRepo.deleteAll(txs)
        walletRepo.deleteAll(wallets)
        userRepo.deleteAll(users)
    }
}

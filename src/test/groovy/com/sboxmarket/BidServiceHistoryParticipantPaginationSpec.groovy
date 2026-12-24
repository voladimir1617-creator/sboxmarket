package com.sboxmarket

import com.sboxmarket.model.Bid
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.BidRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.BidService
import com.sboxmarket.service.NotificationService
import com.sboxmarket.service.TextSanitizer
import com.sboxmarket.service.security.BanGuard
import spock.lang.Specification
import spock.lang.Subject

/**
 * Pins what {@link BidService#historyFor} shows on a hot auction whose bid
 * count exceeds the {@link BidService#HISTORY_PAGE_SIZE} cap: a viewer keeps
 * their own rows that are on the page, and other bidders stay anonymous
 * whether or not the viewer has a bid (on the page or pushed off it).
 */
class BidServiceHistoryParticipantPaginationSpec extends Specification {

    ListingRepository     listingRepository     = Mock()
    BidRepository         bidRepository         = Mock()
    WalletRepository      walletRepository      = Mock()
    TransactionRepository transactionRepository = Mock()
    SteamUserRepository   steamUserRepository   = Mock()
    NotificationService   notificationService   = Mock()
    BanGuard              banGuard              = Mock()
    TextSanitizer         textSanitizer         = Mock() {
        cleanShort(_) >> { String s -> s }
    }

    @Subject
    BidService service = new BidService(
        listingRepository    : listingRepository,
        bidRepository        : bidRepository,
        walletRepository     : walletRepository,
        transactionRepository: transactionRepository,
        steamUserRepository  : steamUserRepository,
        notificationService  : notificationService,
        banGuard             : banGuard,
        textSanitizer        : textSanitizer
    )

    private Listing auctionListing(Long sellerId = 99L) {
        new Listing(
            id:           100L,
            item:         new Item(id: 1L, name: 'Wizard Hat'),
            price:        new BigDecimal('10'),
            sellerUserId: sellerId,
            status:       'ACTIVE',
            listingType:  'AUCTION',
            expiresAt:    System.currentTimeMillis() + 3_600_000L
        )
    }

    private Bid bid(Long id, Long bidderId, String name, BigDecimal amount, BigDecimal max = null) {
        new Bid(
            id:           id,
            listingId:    100L,
            bidderUserId: bidderId,
            bidderName:   name,
            amount:       amount,
            maxAmount:    max,
            kind:         max != null ? 'AUTO' : 'MANUAL',
            status:       'WINNING'
        )
    }

    def "a bidder whose own bid is off the page still sees the others as handles"() {
        given: 'Charlie (uid=30) bid early and his row is past the cap'
        def alice = bid(1L, 10L, 'Alice', new BigDecimal('60'), new BigDecimal('80'))
        def bob   = bid(2L, 20L, 'Bob',   new BigDecimal('55'))
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [alice, bob]
        listingRepository.findById(100L) >> Optional.of(auctionListing())

        when:
        def out = service.historyFor(100L, 30L)

        then:
        out*.bidderUserId == [null, null]
        out*.bidderName == ['Bidder #1', 'Bidder #2']
        out*.maxAmount == [null, null]
        // Original Hibernate-managed entities are not mutated.
        alice.bidderName == 'Alice'
        alice.maxAmount == new BigDecimal('80')
    }

    def "historyFor still scrubs identities for a true third party"() {
        given:
        def alice = bid(1L, 10L, 'Alice', new BigDecimal('60'), new BigDecimal('80'))
        def bob   = bid(2L, 20L, 'Bob',   new BigDecimal('55'))
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [alice, bob]
        listingRepository.findById(100L) >> Optional.of(auctionListing())

        when:
        def out = service.historyFor(100L, 40L)

        then: 'Dave gets the handle-aliased view — no real ids, no maxAmounts'
        out.size() == 2
        out*.bidderUserId == [null, null]
        out*.bidderName == ['Bidder #1', 'Bidder #2']
        out*.maxAmount == [null, null]
    }

    def "a viewer's own row on the page keeps their name and cap"() {
        given: 'Bob has a bid on the page'
        def alice = bid(1L, 10L, 'Alice', new BigDecimal('60'), new BigDecimal('80'))
        def bob   = bid(2L, 20L, 'Bob',   new BigDecimal('55'), new BigDecimal('70'))
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [alice, bob]
        listingRepository.findById(100L) >> Optional.of(auctionListing())

        when:
        def out = service.historyFor(100L, 20L)

        then:
        out*.bidderName == ['Bidder #1', 'Bob']
        out.size() == 2
        // Bob sees his own row's max…
        out[1].maxAmount == new BigDecimal('70')
        // …and Alice's max stays scrubbed.
        out[0].maxAmount == null
    }
}

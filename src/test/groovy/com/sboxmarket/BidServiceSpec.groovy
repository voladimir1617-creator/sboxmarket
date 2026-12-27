package com.sboxmarket

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.model.Bid
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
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
import spock.lang.Unroll

/**
 * Unit coverage for placeBid. The scheduled sweeper (sweepExpired/settle)
 * is integration-level territory and is better tested end-to-end when the
 * auction flow gets its own spec; here we focus on every guard rail for
 * the hot path every bid goes through.
 */
class BidServiceSpec extends Specification {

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
    com.sboxmarket.service.EmailService emailService = Mock() {
        // Mimic the real canSendTo gate (batch 622): return true only
        // when the user has a verified email, notifications enabled,
        // and a non-empty email. Lets existing "skip email when
        // unverified" tests keep working without per-test stub churn.
        canSendTo(_, _) >> { user, bucket ->
            user != null &&
            user.email && !user.email.isEmpty() &&
            Boolean.TRUE.equals(user.emailVerified) &&
            Boolean.TRUE.equals(user.emailNotificationsEnabled)
        }
    }
    com.sboxmarket.repository.WatchlistAlertRepository watchlistAlertRepository = Mock()

    @Subject
    BidService service = new BidService(
        listingRepository    : listingRepository,
        bidRepository        : bidRepository,
        walletRepository     : walletRepository,
        transactionRepository: transactionRepository,
        steamUserRepository  : steamUserRepository,
        notificationService  : notificationService,
        banGuard             : banGuard,
        textSanitizer        : textSanitizer,
        emailService         : emailService,
        watchlistAlertRepository: watchlistAlertRepository
    )

    private Listing auctionListing(Map args = [:]) {
        new Listing(
            id:                args.id ?: 100L,
            item:              new Item(id: 1L, name: 'Wizard Hat'),
            price:             args.price ?: new BigDecimal("10"),
            sellerUserId:      args.seller ?: 99L,
            status:            args.status ?: 'ACTIVE',
            listingType:       args.type ?: 'AUCTION',
            expiresAt:         args.expiresAt ?: (System.currentTimeMillis() + 3600_000L),
            currentBid:        args.currentBid,
            currentBidderId:   args.currentBidderId,
            bidCount:          args.bidCount ?: 0
        )
    }

    // ── happy path ────────────────────────────────────────────────

    def "placeBid succeeds when amount meets the floor"() {
        given:
        def listing = auctionListing()
        listingRepository.findById(100L) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b.id = 1L; b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def bid = service.placeBid(10L, 'Alice', 100L, new BigDecimal("15"), null)

        then:
        1 * banGuard.assertNotBanned(10L)
        bid.amount == new BigDecimal("15")
        bid.kind == 'MANUAL'
        bid.status == 'WINNING'
        listing.currentBid == new BigDecimal("15")
        listing.currentBidderId == 10L
        listing.bidCount == 1
    }

    @Unroll
    def "placeBid refuses #amount while Buy Now is open at 50 (current bid #currentBid)"() {
        given: 'the bid would cost the bidder at least as much as buying outright'
        def listing = auctionListing(currentBid: currentBid, currentBidderId: currentBid ? 77L : null)
        listing.buyNowPrice = new BigDecimal('50')
        listingRepository.findById(100L) >> Optional.of(listing)

        when:
        service.placeBid(10L, 'Alice', 100L, amount, null)

        then:
        def ex = thrown(BadRequestException)
        ex.code == 'BID_ABOVE_BUY_NOW'
        ex.message.contains('50')
        0 * bidRepository.save(_)

        where:
        currentBid             | amount
        null                   | new BigDecimal('50')
        null                   | new BigDecimal('75')
        new BigDecimal('49.9') | new BigDecimal('60')
    }

    @Unroll
    def "placeBid takes #amount with a 50 Buy Now price and current bid #currentBid"() {
        given: 'below Buy Now, or past it so Buy Now is already closed'
        def listing = auctionListing(currentBid: currentBid, currentBidderId: currentBid ? 10L : null)
        listing.buyNowPrice = new BigDecimal('50')
        listingRepository.findById(100L) >> Optional.of(listing)
        bidRepository.findByListing(_) >> []
        bidRepository.save(_) >> { Bid b -> b.id = 1L; b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def bid = service.placeBid(10L, 'Alice', 100L, amount, null)

        then:
        bid.amount == amount

        where:
        currentBid           | amount
        null                 | new BigDecimal('49.99')
        new BigDecimal('55') | new BigDecimal('70')
    }

    def "placeBid refuses a bidder whose wallet is frozen (batch 510)"() {
        given:
        def bidder = new SteamUser(id: 10L, steamId64: '7656117', displayName: 'Alice', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc')
        def frozenWallet = new com.sboxmarket.model.Wallet(
            id: 500L,
            username: 'steam_7656117',
            balance: new BigDecimal('100.00'),
            frozen: true,
            frozenReason: 'Staff freeze during investigation'
        )
        listingRepository.findById(100L) >> Optional.of(auctionListing())
        steamUserRepository.findById(10L) >> Optional.of(bidder)
        walletRepository.findByUsername('steam_7656117') >> frozenWallet

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('15'), null)

        then:
        def e = thrown(BadRequestException)
        e.code == 'WALLET_FROZEN'
    }

    def "placeBid refuses a bidder with an active deposit dispute (batch 511)"() {
        given:
        def bidder = new SteamUser(id: 10L, steamId64: '7656117', displayName: 'Alice', tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=1&token=abc')
        def wallet = new com.sboxmarket.model.Wallet(id: 500L, username: 'steam_7656117', balance: new BigDecimal('100.00'))
        listingRepository.findById(100L) >> Optional.of(auctionListing())
        steamUserRepository.findById(10L) >> Optional.of(bidder)
        walletRepository.findByUsername('steam_7656117') >> wallet
        transactionRepository.countActiveDisputedDeposits(500L) >> 1L

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('15'), null)

        then:
        def e = thrown(BadRequestException)
        e.code == 'PURCHASE_DISPUTE_HOLD'
    }

    def "placeBid with maxAmount > amount flags kind AUTO"() {
        given:
        listingRepository.findById(_) >> Optional.of(auctionListing())
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def bid = service.placeBid(10L, 'Alice', 100L, new BigDecimal("15"), new BigDecimal("50"))

        then:
        bid.kind == 'AUTO'
        bid.maxAmount == new BigDecimal("50")
    }

    def "placeBid notifies the previous top bidder when they're outbid"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal("20"), currentBidderId: 7L)
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("25"), null)

        then:
        1 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, 100L, _)
    }

    def "placeBid does NOT notify when the same user raises their own bid"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal("20"), currentBidderId: 10L)
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("25"), null)

        then:
        0 * notificationService.push(*_)
    }

    def "placeBid auto-raises the displaced top's bid when their AUTO cap covers the new bid + increment"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'Previous',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('50'), kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        // Batch 330: bot re-raise now verifies the previous top's wallet covers
        // the raise. Stub enough balance so the bot fires normally here.
        steamUserRepository.findById(7L) >> Optional.of(new SteamUser(id: 7L, steamId64: 'SID7'))
        walletRepository.findByUsername('steam_SID7') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID7', balance: new BigDecimal('100.00')
        )
        def savedBids = []
        bidRepository.save(_) >> { Bid b -> if (b.id == null) b.id = (100L + savedBids.size()); savedBids << b; b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), null)

        then:
        // Bot fires: currentBid = $25 + incrementFor($25)=$0.25 → $25.25
        // (the $25–$50 tier), bidder back to the auto-cap holder.
        listing.currentBid == new BigDecimal('25.25')
        listing.currentBidderId == 7L
        // Outbid notification goes to the new bidder (Alice), not the auto-cap holder
        1 * notificationService.push(10L, 'AUCTION_OUTBID', _, "Another bidder's auto-bid raised to \$25.25 to stay in front.", 100L, _)
        0 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, _, _)
        // The bot row carries the re-raise
        savedBids.any { it.bidderUserId == 7L && it.kind == 'AUTO' && it.amount == new BigDecimal('25.25') && it.status == 'WINNING' }
        // Alice gets her own bid back, marked OUTBID (it used to be the
        // other bidder's WINNING row, which the UI read as her success)
        result.bidderUserId == 10L
        result.amount == new BigDecimal('25')
        result.status == 'OUTBID'
    }

    def "placeBid with AUTO vs AUTO: higher-cap bidder wins at loser_cap + INC"() {
        given:
        // A has existing AUTO bid amount=$20 max=$40, currently winning.
        // B places amount=$25 with max=$50. B's cap is higher → B wins at
        // $40 + incrementFor($40)=$0.25 → $40.25 (the $25–$50 tier).
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('40'), kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'B', 100L, new BigDecimal('25'), new BigDecimal('50'))

        then:
        // B wins at $40.25 (A's cap + the $0.25 tier increment), not their original $25.
        listing.currentBid == new BigDecimal('40.25')
        listing.currentBidderId == 10L
        // A (previous top) gets the plain outbid notification.
        1 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, _, _)
    }

    def "placeBid skips the auto-raise when the previous top's wallet dropped below the required raise (batch 330)"() {
        given:
        // Alice has existing AUTO bid $20 with max=$50 — so aMax=$50. Bob outbids
        // at $25. The bot would normally re-raise Alice to $25.05. But Alice's
        // wallet has only $5 now (she withdrew between her original bid and this
        // moment), so the re-raise would win her an auction she can't pay for.
        // Batch 330: detect + skip the re-raise so Bob wins cleanly at $25.
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'Alice',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('50'), kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        // Alice's account exists but her balance is now only $5 — can't cover $25.05.
        steamUserRepository.findById(7L) >> Optional.of(new SteamUser(id: 7L, steamId64: 'SID7',
            displayName: 'Alice', email: 'alice@example.com', emailVerified: true))
        walletRepository.findByUsername('steam_SID7') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID7', balance: new BigDecimal('5.00')
        )
        bidRepository.save(_) >> { Bid b -> b.id = 999L; b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'Bob', 100L, new BigDecimal('25'), null)

        then:
        // Bob wins cleanly at his submitted amount — no bot re-raise fired.
        listing.currentBid == new BigDecimal('25')
        listing.currentBidderId == 10L
        result.bidderUserId == 10L
        result.amount == new BigDecimal('25')
        // Alice gets the explanatory push about her auto-bid being skipped so
        // she knows her cap didn't fire and why.
        1 * notificationService.push(7L, 'AUCTION_OUTBID',
            'Auto-bid skipped — balance too low', _, 100L, _)
        // She is outbid like anyone else, so the outbid email goes too.
        1 * emailService.sendAuctionOutbid('alice@example.com', 'Alice', _, new BigDecimal('25'), _)
        // No bot-bid saved — only Bob's bid.
        // (bidRepository.save is called once for Bob's bid)
    }

    def "placeBid does NOT auto-raise when the displaced top's max can't cover the new bid + increment"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        // Previous top's cap is only $24 — Alice's $25 clears it.
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'Previous',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('24'), kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), null)

        then:
        // No auto-raise: Alice wins
        listing.currentBid == new BigDecimal('25')
        listing.currentBidderId == 10L
        1 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, _, _)
    }

    def "placeBid AUTO bid that already clears the prior cap: no bot raise, no extra row"() {
        // Branch B no-raise sub-case. A (MANUAL) leads at $20. B places an
        // AUTO bid amount=$30 cap=$50. aMax = $20 (A's amount). B's submitted
        // amount ($30) already exceeds aMax + INC ($20.05), so the bot has
        // nothing to do — B's own bid stands and only ONE Bid row is saved.
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), kind: 'MANUAL', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        def saved = []
        bidRepository.save(_) >> { Bid b -> b.id = (700L + saved.size()); saved << b; b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'B', 100L, new BigDecimal('30'), new BigDecimal('50'))

        then:
        // B wins at their submitted amount — the bot did not re-raise.
        listing.currentBid == new BigDecimal('30')
        listing.currentBidderId == 10L
        result.amount == new BigDecimal('30')
        result.kind == 'AUTO'
        // Exactly one Bid row saved — no bot row.
        saved.size() == 1
        // A's prior WINNING row is still demoted to OUTBID.
        existing.status == 'OUTBID'
        // A gets the plain outbid push.
        1 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, 100L, _)
    }

    def "placeBid Branch B bot-raise: new bidder's auto-cap out-raises the prior top, second row saved"() {
        // Branch B raise sub-case (lines 372-395). A is AUTO leading at $20
        // with cap $30. B places amount=$25, cap=$50. B's cap beats A's, and
        // B's submitted $25 does NOT yet clear A's cap+increment ($30.25,
        // since incrementFor($30)=$0.25), so the bot raises B *on their own
        // behalf* to $30.25 and saves a SECOND Bid row. Auction lands on B at $30.25.
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('30'),
                               kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        // Mimic Hibernate flush-visibility: findByListing reflects rows
        // saved earlier in the SAME transaction, so markOthersOutbid sees
        // B's original row + the bot row. A fixed-list mock would mask the
        // production demotion the way the older specs accidentally did.
        def rows = [existing]
        bidRepository.findByListing(100L) >> { rows }
        bidRepository.save(_) >> { Bid b -> if (b.id == null) b.id = (700L + rows.size()); rows << b; b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'B', 100L, new BigDecimal('25'), new BigDecimal('50'))

        then:
        // B wins at A's cap + one increment.
        listing.currentBid == new BigDecimal('30.25')
        listing.currentBidderId == 10L
        // Two B rows were saved — the submitted $25 and the bot-raise $30.25.
        rows.count { it.bidderUserId == 10L } == 2
        // The bot-raise row is the one that reads WINNING.
        def botRow = rows.find { it.bidderUserId == 10L && it.amount == new BigDecimal('30.25') }
        botRow.status == 'WINNING'
        botRow.kind == 'AUTO'
        // B's original lower row was demoted to OUTBID by markOthersOutbid.
        def origRow = rows.find { it.bidderUserId == 10L && it.amount == new BigDecimal('25') }
        origRow.status == 'OUTBID'
        // A's prior WINNING row is demoted too.
        existing.status == 'OUTBID'
        // A (the displaced top) gets the plain outbid push.
        1 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, 100L, _)
    }

    def "placeBid Branch B bot-raise returns the WINNING bot row, not the demoted original (bug fix)"() {
        // Regression: when Branch B's bot raises the new bidder on their own
        // behalf, placeBid used to return the bidder's ORIGINAL submitted
        // row — which markOthersOutbid had just demoted to OUTBID. So the
        // API told a bidder who is actually WINNING "status: OUTBID".
        // placeBid must return the row that actually reads WINNING.
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('30'),
                               kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        def rows = [existing]
        bidRepository.findByListing(100L) >> { rows }
        bidRepository.save(_) >> { Bid b -> if (b.id == null) b.id = (700L + rows.size()); rows << b; b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'B', 100L, new BigDecimal('25'), new BigDecimal('50'))

        then:
        // The returned row is the winning bot-raise row — not OUTBID.
        result.status == 'WINNING'
        result.bidderUserId == 10L
        result.amount == new BigDecimal('30.25')
    }

    def "placeBid manual outbid still returns the bidder's own WINNING row"() {
        // Guard the bug-fix the other way: on a plain manual outbid (no bot)
        // winningRow == the just-placed bid, so the return value is the
        // bidder's own row reading WINNING — unchanged by the fix.
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), kind: 'MANUAL', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        def rows = [existing]
        bidRepository.findByListing(100L) >> { rows }
        bidRepository.save(_) >> { Bid b -> if (b.id == null) b.id = (700L + rows.size()); rows << b; b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'B', 100L, new BigDecimal('25'), null)

        then:
        result.status == 'WINNING'
        result.bidderUserId == 10L
        result.amount == new BigDecimal('25')
    }

    def "placeBid extends expiresAt when bid lands inside the 30s anti-snipe window"() {
        given:
        def now = System.currentTimeMillis()
        // 10 seconds left — well inside the soft-close window
        def listing = auctionListing(currentBid: new BigDecimal("20"),
                                     currentBidderId: 7L,
                                     expiresAt: now + 10_000L)
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("25"), null)

        then:
        // Anti-sniping: the close should be at least ~25s out now (we
        // extend by 30s, give a generous lower bound to avoid clock flakes)
        listing.expiresAt >= now + 25_000L
    }

    def "placeBid does NOT extend expiresAt when bid lands well before the anti-snipe window"() {
        given:
        def now = System.currentTimeMillis()
        def originalExpiry = now + 600_000L  // 10 minutes left
        def listing = auctionListing(currentBid: new BigDecimal("20"),
                                     currentBidderId: 7L,
                                     expiresAt: originalExpiry)
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("25"), null)

        then:
        // No extension when the auction isn't close to ending
        listing.expiresAt == originalExpiry
    }

    def "placeBid extends expiresAt for a bid that slips past expiry between the entry-time guard and the soft-close block (clock-drift race)"() {
        // Repro: the entry-time expiry guard (line 178) and the soft-close
        // block (line 315) used to each take their OWN System.currentTimeMillis()
        // snapshot. A bid accepted at the guard with a few ms of slack
        // (e.g. `expiresAt - now == 2ms`) could see wall-clock advance past
        // `expiresAt` during the wallet/solvency DB work in between — and
        // then the soft-close's `timeLeft >= 0` gate evaluated false and
        // the auction was NOT extended. The next sweep tick (≤ 30s) would
        // close it immediately, defeating anti-snipe for the bidder who
        // legitimately bid before close.
        //
        // We simulate the elapsed time by stubbing one of the calls that
        // happens between the two snapshots (the wallet solvency lookup) to
        // burn a few ms — enough to flip `now > expiresAt` true between the
        // entry guard and the soft-close.
        given:
        def t0 = System.currentTimeMillis()
        def listing = auctionListing(currentBid: new BigDecimal("20"),
                                     currentBidderId: 7L,
                                     // Slack at guard time: wide enough that a cold CI
                                     // runner reaches the entry guard before expiry
                                     // (5ms was not), still shorter than the stall below.
                                     expiresAt: t0 + 500L)
        listingRepository.findById(_) >> Optional.of(listing)
        steamUserRepository.findById(10L) >> {
            // Simulate slow DB / network work between the two
            // System.currentTimeMillis() reads — long enough to push
            // wall-clock past listing.expiresAt before the soft-close.
            Thread.sleep(1_000L)
            Optional.of(new SteamUser(id: 10L, steamId64: 'SID10',
                tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=10&token=abc'))
        }
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('1000.00')
        )
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("25"), null)

        then:
        // With the fix (single shared `now` snapshot), the bid that
        // passed the entry guard MUST also extend. Generous lower bound
        // to absorb clock jitter on slow CI runners.
        listing.expiresAt >= t0 + 25_000L
    }

    // ── guard rails ───────────────────────────────────────────────

    def "placeBid refuses a bidder whose wallet can't cover the bid (grief-guard)"() {
        given:
        def listing = auctionListing()
        listingRepository.findById(100L) >> Optional.of(listing)
        steamUserRepository.findById(10L) >> Optional.of(new SteamUser(id: 10L, steamId64: 'SID10',
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=10&token=abc'))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('5.00')
        )

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), null)

        then:
        def e = thrown(BadRequestException)
        e.code == 'INSUFFICIENT_BALANCE'
        0 * bidRepository.save(_)
    }

    def "placeBid checks balance against maxAmount when auto-bidding (the ceiling is what they actually commit to)"() {
        given:
        def listing = auctionListing()
        listingRepository.findById(100L) >> Optional.of(listing)
        steamUserRepository.findById(10L) >> Optional.of(new SteamUser(id: 10L, steamId64: 'SID10',
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=10&token=abc'))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('20.00')
        )

        when:
        // amount $15 fits, but maxAmount $50 exceeds the $20 balance — reject.
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('15'), new BigDecimal('50'))

        then:
        def e = thrown(BadRequestException)
        e.code == 'INSUFFICIENT_BALANCE'
    }

    def "placeBid passes the solvency check when wallet balance covers the bid"() {
        given:
        def listing = auctionListing()
        listingRepository.findById(100L) >> Optional.of(listing)
        steamUserRepository.findById(10L) >> Optional.of(new SteamUser(id: 10L, steamId64: 'SID10',
            tradeUrl: 'https://steamcommunity.com/tradeoffer/new/?partner=10&token=abc'))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('100.00')
        )
        bidRepository.save(_) >> { Bid b -> b.id = 1L; b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def bid = service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), null)

        then:
        bid.amount == new BigDecimal('25')
    }

    def "placeBid refuses zero/negative/null amounts"() {
        when:
        service.placeBid(10L, 'Alice', 100L, amount, null)

        then:
        thrown(BadRequestException)

        where:
        amount << [null, BigDecimal.ZERO, new BigDecimal("-1")]
    }

    def "placeBid 404s for unknown listing"() {
        given:
        listingRepository.findById(_) >> Optional.empty()

        when:
        service.placeBid(10L, 'Alice', 999L, new BigDecimal("10"), null)

        then:
        thrown(NotFoundException)
    }

    def "placeBid refuses non-ACTIVE listings"() {
        given:
        listingRepository.findById(_) >> Optional.of(auctionListing(status: 'SOLD'))

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("15"), null)

        then:
        thrown(BadRequestException)
    }

    def "placeBid refuses BUY_NOW listings"() {
        given:
        listingRepository.findById(_) >> Optional.of(auctionListing(type: 'BUY_NOW'))

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("15"), null)

        then:
        thrown(BadRequestException)
    }

    def "placeBid refuses hidden auctions (batch 308 bug fix)"() {
        // A seller who hides an auction after it's live (vacation-mode
        // or per-listing Hide) would otherwise keep receiving real
        // bids from cached clients. Must reject.
        given:
        def hidden = auctionListing()
        hidden.hidden = true
        listingRepository.findById(_) >> Optional.of(hidden)

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("15"), null)

        then:
        thrown(BadRequestException)
    }

    def "placeBid refuses expired auctions"() {
        given:
        listingRepository.findById(_) >> Optional.of(auctionListing(expiresAt: System.currentTimeMillis() - 1000L))

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("15"), null)

        then:
        thrown(BadRequestException)
    }

    def "placeBid forbids seller bidding on their own auction"() {
        given:
        listingRepository.findById(_) >> Optional.of(auctionListing(seller: 10L))

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("15"), null)

        then:
        thrown(ForbiddenException)
    }

    def "placeBid refuses bids below the floor (currentBid or starting price)"() {
        given:
        listingRepository.findById(_) >> Optional.of(auctionListing(currentBid: new BigDecimal("20"), currentBidderId: 7L))

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("19"), null)

        then:
        thrown(BadRequestException)
    }

    def "placeBid refuses a tied bid that would silently displace the current top bidder (bug #30)"() {
        given:
        // Current high bid is $20. Without the increment guard, a new
        // bidder could POST amount=$20 and become the new top bidder
        // even though they aren't actually outbidding anyone.
        listingRepository.findById(_) >> Optional.of(
            auctionListing(currentBid: new BigDecimal("20"), currentBidderId: 7L)
        )

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("20"), null)

        then:
        def ex = thrown(BadRequestException)
        ex.code == 'BID_TOO_LOW'
        ex.message.contains('increment')
        0 * bidRepository.save(_)
        0 * listingRepository.save(_)
    }

    def "placeBid refuses a bid that's the currentBid + a penny (below the 5c increment)"() {
        given:
        listingRepository.findById(_) >> Optional.of(
            auctionListing(currentBid: new BigDecimal("20.00"), currentBidderId: 7L)
        )

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal("20.01"), null)

        then:
        thrown(BadRequestException)
    }

    def "placeBid accepts exactly currentBid + the tiered increment"() {
        given: "a \$20 current bid → tier step is \$0.25 (the \$10–\$50 band)"
        listingRepository.findById(_) >> Optional.of(
            auctionListing(currentBid: new BigDecimal("20.00"), currentBidderId: 7L)
        )
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when: "Alice bids exactly the minimum — \$20.25"
        def result = service.placeBid(10L, 'Alice', 100L, new BigDecimal("20.25"), null)

        then:
        result != null
        result.amount == new BigDecimal("20.25")
    }

    def "placeBid rejects an auto-bid cap below the bid amount (INVALID_MAX_BID)"() {
        // A maxAmount strictly under `amount` is contradictory — the bot
        // could never raise to a ceiling beneath your own bid. Reject it
        // up front rather than persisting confusing dead data on the row.
        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), new BigDecimal('20'))

        then:
        def e = thrown(BadRequestException)
        e.code == 'INVALID_MAX_BID'
        0 * bidRepository.save(_)
    }

    def "placeBid allows a maxAmount equal to amount (treated as a plain manual bid)"() {
        given:
        listingRepository.findById(_) >> Optional.of(auctionListing())
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def bid = service.placeBid(10L, 'Alice', 100L, new BigDecimal('15'), new BigDecimal('15'))

        then:
        bid.kind == 'MANUAL'
    }

    def "placeBid auto-bid tie: the earlier bidder (standing top) keeps the lead"() {
        given:
        // A holds an AUTO bid amount=$20 max=$40. B places amount=$25 with
        // an identical cap max=$40. On a dead-heat the EARLIER bidder (A)
        // must win — eBay/CSFloat convention — so A re-wins at $40, not B.
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('40'),
                               kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        steamUserRepository.findById(7L) >> Optional.of(new SteamUser(id: 7L, steamId64: 'SID7'))
        walletRepository.findByUsername('steam_SID7') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID7', balance: new BigDecimal('100.00'))
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'B', 100L, new BigDecimal('25'), new BigDecimal('40'))

        then:
        // A wins the tie at their cap; B (latecomer) is outbid.
        listing.currentBidderId == 7L
        listing.currentBid == new BigDecimal('40')
        // B is told their own bid lost, not handed A's winning row.
        result.bidderUserId == 10L
        result.status == 'OUTBID'
        1 * notificationService.push(10L, 'AUCTION_OUTBID', _, _, 100L, _)
    }

    @Unroll
    def "auto-bid caps #capA and #capB stop under an open Buy Now price of 50 (leader #leader at #top)"() {
        given: 'A leads at 20 with a cap; B bids 25 with a cap'
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        listing.buyNowPrice = new BigDecimal('50')
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), maxAmount: capA, kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        steamUserRepository.findById(_) >> Optional.empty()
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'B', 100L, new BigDecimal('25'), capB)

        then:
        listing.currentBid == top
        listing.currentBid < listing.buyNowPrice
        listing.currentBidderId == leader
        result.tied == tied

        where: 'the higher cap wins under Buy Now; two caps over it tie and the earlier one leads'
        capA                    | capB                    || leader | top                      | tied
        new BigDecimal('80')    | new BigDecimal('120')   || 7L     | new BigDecimal('49.99')  | true
        new BigDecimal('120')   | new BigDecimal('80')    || 7L     | new BigDecimal('49.99')  | true
        new BigDecimal('49.90') | new BigDecimal('120')   || 10L    | new BigDecimal('49.99')  | false
        new BigDecimal('120')   | new BigDecimal('49.90') || 7L     | new BigDecimal('49.99')  | false
        new BigDecimal('30')    | new BigDecimal('80')    || 10L    | new BigDecimal('30.25')  | false
    }

    def "caps run free again once bidding is already past the Buy Now price"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('55'), currentBidderId: 7L, bidCount: 1)
        listing.buyNowPrice = new BigDecimal('50')
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('55'), maxAmount: new BigDecimal('80'), kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        steamUserRepository.findById(_) >> Optional.empty()
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.placeBid(10L, 'B', 100L, new BigDecimal('60'), new BigDecimal('70'))

        then:
        listing.currentBid == new BigDecimal('70.50')
        listing.currentBidderId == 7L
    }

    def "one step under an open Buy Now price, a low bid is pointed at Buy Now, not at an impossible minimum"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('49.99'), currentBidderId: 7L)
        listing.buyNowPrice = new BigDecimal('50')
        listingRepository.findById(100L) >> Optional.of(listing)

        when:
        service.placeBid(10L, 'B', 100L, new BigDecimal('49.99'), null)

        then:
        def ex = thrown(BadRequestException)
        ex.code == 'BID_ABOVE_BUY_NOW'
        ex.message.contains('Use Buy Now for $50')
    }

    def "a tie is described as a tie, not as being raised past"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        def existing = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L, bidderName: 'A',
                               amount: new BigDecimal('20'), maxAmount: new BigDecimal('40'), kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [existing]
        steamUserRepository.findById(_) >> Optional.empty()
        bidRepository.save(_) >> { Bid b -> b }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'B', 100L, new BigDecimal('40'), null)

        then:
        result.tied
        1 * notificationService.push(10L, 'AUCTION_OUTBID', _, { it.toString().contains('was there first') }, 100L, _)
    }

    // ── buyNowAuction ──────────────────────────────────────────────

    private Listing buyNowListing(Map args = [:]) {
        auctionListing(args).tap {
            buyNowPrice = args.buyNowPrice ?: new BigDecimal('50')
        }
    }

    def "buyNowAuction rejects when bidding has already reached the Buy Now price"() {
        // SellService enforces buyNowPrice > startingPrice at creation, but
        // a bid war can push currentBid up to / past buyNowPrice. Honouring
        // Buy-Now then would settle BELOW the standing top bid.
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('55'), currentBidderId: 7L)
        listingRepository.findById(100L) >> Optional.of(listing)

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'BUY_NOW_UNAVAILABLE'
    }

    def "buyNowAuction rejects when current bid exactly equals the Buy Now price"() {
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('50'), currentBidderId: 7L)
        listingRepository.findById(100L) >> Optional.of(listing)

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'BUY_NOW_UNAVAILABLE'
    }

    def "buyNowAuction 400s with NO_BUY_NOW when the auction has no Buy Now price"() {
        given:
        listingRepository.findById(100L) >> Optional.of(auctionListing())  // buyNowPrice null

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'NO_BUY_NOW'
    }

    def "buyNowAuction rejects a non-AUCTION listing with NOT_AUCTION"() {
        given:
        listingRepository.findById(100L) >> Optional.of(buyNowListing(type: 'BUY_NOW'))

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'NOT_AUCTION'
    }

    def "buyNowAuction rejects a hidden auction with NOT_ACTIVE"() {
        given:
        def hidden = buyNowListing()
        hidden.hidden = true
        listingRepository.findById(100L) >> Optional.of(hidden)

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'NOT_ACTIVE'
    }

    def "buyNowAuction rejects an already-expired auction with EXPIRED"() {
        given:
        listingRepository.findById(100L) >> Optional.of(
            buyNowListing(expiresAt: System.currentTimeMillis() - 1000L))

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'EXPIRED'
    }

    def "buyNowAuction forbids the seller buying out their own auction"() {
        given:
        listingRepository.findById(100L) >> Optional.of(buyNowListing(seller: 10L))

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        thrown(ForbiddenException)
    }

    def "buyNowAuction rejects a buyer who can't afford the Buy Now price"() {
        given:
        listingRepository.findById(100L) >> Optional.of(
            buyNowListing(buyNowPrice: new BigDecimal('50')))
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10'))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('5.00'))

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'INSUFFICIENT_BALANCE'
        0 * bidRepository.saveAll(_)
    }

    def "buyNowAuction rejects a buyer whose wallet is frozen by staff"() {
        // Bug: buyNowAuction only checked balance, missing the WALLET_FROZEN
        // gate that placeBid, PurchaseService.buy, BuyOrderService, and
        // OfferService all enforce. A frozen wallet (set by staff during
        // investigation, e.g. fraud / chargeback / abuse) must not be able
        // to circumvent the freeze via auction Buy-Now — money out is money
        // out, and settle() debits the buyer's wallet for the auction price
        // without re-checking frozen state.
        given:
        listingRepository.findById(100L) >> Optional.of(
            buyNowListing(buyNowPrice: new BigDecimal('50')))
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10'))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'),
            frozen: true, frozenReason: 'Staff freeze pending review')

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'WALLET_FROZEN'
        // No mutations on a rejected buy-now — the auction must stay open.
        0 * walletRepository.save(_)
        0 * listingRepository.save(_)
        0 * bidRepository.saveAll(_)
    }

    def "buyNowAuction rejects a buyer with an active deposit dispute"() {
        // Same bug class as the frozen-wallet gap: placeBid + PurchaseService.buy
        // refuse to spend funds while the user has unresolved chargebacks
        // (we can't tell which dollars in the balance are disputed vs clean),
        // but buyNowAuction silently allowed it. Closes the same dispute-hold
        // bypass via Buy-Now.
        given:
        listingRepository.findById(100L) >> Optional.of(
            buyNowListing(buyNowPrice: new BigDecimal('50')))
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10'))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        transactionRepository.countActiveDisputedDeposits(77L) >> 1L

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        def e = thrown(BadRequestException)
        e.code == 'PURCHASE_DISPUTE_HOLD'
        0 * walletRepository.save(_)
        0 * listingRepository.save(_)
        0 * bidRepository.saveAll(_)
    }

    def "buyNowAuction settles to the buyer and flips losing bidders to LOST"() {
        // Happy path: an auction with one losing bidder gets bought out.
        // settle() must mark the listing SOLD to the buyer at buyNowPrice,
        // debit the buyer's wallet, and the losing bidder's row must end LOST.
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        def loserBid = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L,
            bidderName: 'Bob', amount: new BigDecimal('20'), status: 'WINNING')
        bidRepository.findByListing(100L) >> [loserBid]
        // Buyer wallet covers the Buy Now price.
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10', displayName: 'Alice', banned: false))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        // Seller-side wiring for settle's fee/credit path.
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(
            id: 78L, username: 'steam_seller', balance: BigDecimal.ZERO)

        when:
        def result = service.buyNowAuction(10L, 'Alice', 100L)

        then:
        result.status == 'SOLD'
        result.buyerUserId == 10L
        result.currentBid == new BigDecimal('50')
        // The losing bidder's row is terminated.
        loserBid.status == 'LOST'
        // The displaced bidder is told it was a Buy Now, not an outbid.
        1 * notificationService.push(7L, 'AUCTION_LOST', _, _, 100L, _)
    }

    def "buyNowAuction leaves the buyer's own prior bid live so settle awards it WON (not LOST)"() {
        // A buyer who bid earlier and then hits Buy Now actually WINS the
        // item — their own bid row must NOT be branded LOST. settle()'s
        // happy path resolves the buyer's highest non-terminal row to WON.
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('20'), currentBidderId: 10L, bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        // The buyer (user 10) has an earlier bid on this same auction.
        def buyerOwnBid = new Bid(id: 5L, listingId: 100L, bidderUserId: 10L,
            bidderName: 'Alice', amount: new BigDecimal('20'), status: 'WINNING')
        bidRepository.findByListing(100L) >> [buyerOwnBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10', displayName: 'Alice', banned: false))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(
            id: 78L, username: 'steam_seller', balance: BigDecimal.ZERO)

        when:
        def result = service.buyNowAuction(10L, 'Alice', 100L)

        then:
        result.status == 'SOLD'
        result.buyerUserId == 10L
        // The buyer's own row is WON — never LOST.
        buyerOwnBid.status == 'WON'
    }

    def "the auction-won bell links a house auction's winner to their Platform Inventory, not the empty Trades tab"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('6'), currentBidderId: 10L, bidCount: 1)
        listing.sellerUserId = seller
        bidRepository.findByListing(100L) >> [new Bid(id: 5L, listingId: 100L, bidderUserId: 10L,
            bidderName: 'Alice', amount: new BigDecimal('6'), status: 'WINNING')]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10', displayName: 'Alice', banned: false))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(
            id: 78L, username: 'steam_seller', balance: BigDecimal.ZERO)

        when:
        service.settle(listing)

        then:
        listing.status == 'SOLD'
        1 * notificationService.push(10L, 'AUCTION_WON', 'You won · Wizard Hat',
            { it.contains('in your Platform Inventory now') == (seller == null) }, 100L, path)

        where:
        seller | path
        null   | '/sell?source=internal'
        99L    | '/profile?tab=trades'
    }

    def "buyNowAuction settles cleanly when the buyer never bid (no winner bid row)"() {
        // The common Buy-Now path: a buyer who hits Buy Now without ever
        // having placed a bid has no Bid row. settle() must still mark the
        // listing SOLD to the buyer and open the trade — winnersLive is
        // empty, so no row is flipped to WON and nothing throws.
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        // Only a losing bidder has a row — the buyer (user 10) has none.
        def loserBid = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L,
            bidderName: 'Bob', amount: new BigDecimal('20'), status: 'WINNING')
        bidRepository.findByListing(100L) >> [loserBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10', displayName: 'Alice', banned: false))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(
            id: 78L, username: 'steam_seller', balance: BigDecimal.ZERO)

        when:
        def result = service.buyNowAuction(10L, 'Alice', 100L)

        then:
        noExceptionThrown()
        result.status == 'SOLD'
        result.buyerUserId == 10L
        result.currentBid == new BigDecimal('50')
        // The losing bidder is still terminated.
        loserBid.status == 'LOST'
    }

    def "buyNowAuction with both a losing bidder and the buyer's own prior bid resolves each correctly"() {
        // Combined path: the buyer (user 10) bid earlier AND a rival (user 7)
        // also bid. Buy-Now must end the rival's row at LOST while the
        // buyer's own row resolves to WON — not LOST.
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('25'), currentBidderId: 10L, bidCount: 2)
        listingRepository.findById(100L) >> Optional.of(listing)
        def buyerOwnBid = new Bid(id: 5L, listingId: 100L, bidderUserId: 10L,
            bidderName: 'Alice', amount: new BigDecimal('25'), status: 'WINNING')
        def rivalBid = new Bid(id: 6L, listingId: 100L, bidderUserId: 7L,
            bidderName: 'Bob', amount: new BigDecimal('20'), status: 'OUTBID')
        bidRepository.findByListing(100L) >> [buyerOwnBid, rivalBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10', displayName: 'Alice', banned: false))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(
            id: 78L, username: 'steam_seller', balance: BigDecimal.ZERO)

        when:
        def result = service.buyNowAuction(10L, 'Alice', 100L)

        then:
        result.status == 'SOLD'
        result.buyerUserId == 10L
        // The buyer's own row wins — the rival's loses.
        buyerOwnBid.status == 'WON'
        rivalBid.status == 'LOST'
        // The rival gets the Buy-Now AUCTION_LOST push.
        1 * notificationService.push(7L, 'AUCTION_LOST', _, _, 100L, _)
    }

    def "buyNowAuction records the WON bid at buyNowPrice, not at the buyer's stale earlier bid"() {
        // Bug: when the buyer had an earlier (lower) bid on the auction,
        // buyNowAuction set listing.currentBid = buyNowPrice and let
        // settle() resolve the buyer's still-WINNING earlier row to WON.
        // settle() only flips `status`, never `amount` — so the bid
        // history recorded the win at $20 while the wallet was debited
        // $50 and the trade opened at $50. A second, symmetric bug: a
        // buyer who hits Buy Now WITHOUT ever having bid got no Bid row
        // at all, so the win never appeared on their Profile → Past
        // Bids tab. Fix saves a fresh WINNING row at buyNowPrice before
        // settle() runs, so the highest-amount row settle picks for WON
        // always carries the real settlement amount.
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('20'), currentBidderId: 10L, bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        // Buyer's stale earlier bid at $20 — still WINNING before buy-now.
        def buyerOldBid = new Bid(id: 5L, listingId: 100L, bidderUserId: 10L,
            bidderName: 'Alice', amount: new BigDecimal('20'), status: 'WINNING')
        def allBids = [buyerOldBid]
        // Capture each saved row so settle()'s fresh findByListing sees
        // the new buy-now row alongside the prior history — mirrors what
        // a real JPA repo would return on re-read after the save.
        bidRepository.save(_) >> { Bid b ->
            if (b.id == null) b.id = (long)(100 + allBids.size())
            if (!allBids.any { it.is(b) }) allBids << b
            b
        }
        bidRepository.findByListing(100L) >> { Long id -> allBids }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10', displayName: 'Alice', banned: false))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(
            id: 78L, username: 'steam_seller', balance: BigDecimal.ZERO)

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        // Listing settled at the buy-now price.
        listing.currentBid == new BigDecimal('50')
        // Exactly one of the buyer's rows reads WON, and its amount is
        // the buy-now price — NOT the stale $20.
        def buyerWon = allBids.findAll { it.bidderUserId == 10L && it.status == 'WON' }
        buyerWon.size() == 1
        buyerWon[0].amount == new BigDecimal('50')
        // The stale earlier row no longer reads WINNING — settle() marks
        // the buyer's non-top rows as CANCELLED (a terminal status that
        // surfaces under Past Bids; OUTBID would have left the closed
        // auction stuck in the live-bids tab via findLiveBidsForUser).
        buyerOldBid.status == 'CANCELLED'
    }

    def "buyNowAuction increments listing.bidCount for the buy-now bid row"() {
        // Bug: buyNowAuction persists a fresh Bid row at buyNowPrice (so
        // settle's `winnersLive.sort.first()` can pick it as WON at the
        // real price), but never bumps `listing.bidCount`. The bid_rows
        // count for the listing then goes from N → N+1 while the
        // denormalised counter stays at N, leaving every consumer of
        // `listing.bidCount` (cards/modals badges, /mystall CSV export,
        // the AuctionBidPlacedEvent SSE payload, "Most Traded" metrics)
        // off-by-one for the rest of the listing's life. placeBid bumps
        // the counter on every Bid row it saves (lines 298, 404, 453);
        // the Buy-Now path needs to mirror that for consistency.
        given:
        def listing = buyNowListing(buyNowPrice: new BigDecimal('50'),
            currentBid: new BigDecimal('20'), currentBidderId: 7L, bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        def loserBid = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L,
            bidderName: 'Bob', amount: new BigDecimal('20'), status: 'WINNING')
        bidRepository.findByListing(100L) >> [loserBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'SID10', displayName: 'Alice', banned: false))
        walletRepository.findByUsername('steam_SID10') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID10', balance: new BigDecimal('500.00'))
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(
            id: 78L, username: 'steam_seller', balance: BigDecimal.ZERO)

        when:
        service.buyNowAuction(10L, 'Alice', 100L)

        then:
        // One pre-existing rival bid + one freshly-saved buy-now bid row
        // → bidCount must read 2, not 1.
        listing.bidCount == 2
    }

    // ── cancelAutoBid ──────────────────────────────────────────────

    def "cancelAutoBid no-ops on a terminal (WON/LOST/CANCELLED) bid"() {
        given:
        // A closed-auction bid has no live bot to stop — cancelling it
        // would needlessly rewrite terminal history.
        def won = new Bid(id: 9L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal('40'), maxAmount: new BigDecimal('60'),
            kind: 'AUTO', status: 'WON')
        bidRepository.findById(9L) >> Optional.of(won)

        when:
        def n = service.cancelAutoBid(10L, 9L)

        then:
        n == 0
        won.maxAmount == new BigDecimal('60')  // untouched
        0 * bidRepository.save(_)
    }

    def "cancelAutoBid clears the cap on a live WINNING auto-bid"() {
        given:
        def live = new Bid(id: 9L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal('40'), maxAmount: new BigDecimal('60'),
            kind: 'AUTO', status: 'WINNING')
        bidRepository.findById(9L) >> Optional.of(live)
        bidRepository.save(_) >> { Bid b -> b }

        when:
        def n = service.cancelAutoBid(10L, 9L)

        then:
        n == 1
        live.maxAmount == null
        live.kind == 'MANUAL'
    }

    def "cancelAutoBid forbids cancelling another user's bid"() {
        given:
        bidRepository.findById(9L) >> Optional.of(new Bid(id: 9L, bidderUserId: 999L,
            kind: 'AUTO', status: 'WINNING'))

        when:
        service.cancelAutoBid(10L, 9L)

        then:
        thrown(ForbiddenException)
    }

    // ── historyFor (redaction) ─────────────────────────────────────

    private Bid bid(Map args) {
        new Bid(
            id:           args.id,
            listingId:    args.listingId ?: 100L,
            bidderUserId: args.bidderUserId,
            bidderName:   args.bidderName ?: 'Real',
            amount:       args.amount ?: new BigDecimal("20"),
            maxAmount:    args.maxAmount,
            kind:         args.kind ?: 'MANUAL',
            status:       args.status ?: 'WINNING'
        )
    }

    def "historyFor returns empty list when no bids exist"() {
        given:
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> []

        expect:
        service.historyFor(100L, 10L) == []
    }

    def "historyFor hides every bidder and every maxAmount from the listing seller"() {
        given:
        def a = bid(id: 1L, bidderUserId: 10L, bidderName: 'Alice', maxAmount: new BigDecimal("50"))
        def b = bid(id: 2L, bidderUserId: 20L, bidderName: 'Bob')
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [a, b]
        listingRepository.findById(100L) >> Optional.of(auctionListing(seller: 99L))

        when:
        def out = service.historyFor(100L, 99L)

        then:
        out.size() == 2
        out*.bidderName == ['Bidder #1', 'Bidder #2']
        out*.bidderUserId == [null, null]
        // Seller is not a bidder — they own zero bids, so every maxAmount
        // is scrubbed (shill-bid protection).
        out*.maxAmount == [null, null]
        // Original entity untouched (detached copy is returned).
        a.maxAmount == new BigDecimal("50")
    }

    def "historyFor shows a bidder their own rows and hides the other bidders and their maxAmount"() {
        given:
        def a = bid(id: 1L, bidderUserId: 10L, bidderName: 'Alice', maxAmount: new BigDecimal("50"))
        def b = bid(id: 2L, bidderUserId: 20L, bidderName: 'Bob',   maxAmount: new BigDecimal("80"))
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [a, b]
        listingRepository.findById(100L) >> Optional.of(auctionListing(seller: 99L))

        when:
        def out = service.historyFor(100L, 20L)  // Bob viewing

        then:
        out.size() == 2
        out[0].bidderName == 'Bidder #1'
        out[0].bidderUserId == null
        out[1].bidderName == 'Bob'
        out[1].bidderUserId == 20L
        // Bob sees his own ceiling intact…
        out[1].maxAmount == new BigDecimal("80")
        // …but Alice's ceiling is hidden so Bob can't snipe at $50.01.
        out[0].maxAmount == null
        // Original Alice entity untouched.
        a.maxAmount == new BigDecimal("50")
    }

    def "historyFor redacts bidder identities for anonymous viewers"() {
        given:
        def a = bid(id: 1L, bidderUserId: 10L, bidderName: 'Alice', maxAmount: new BigDecimal("50"))
        def b = bid(id: 2L, bidderUserId: 20L, bidderName: 'Bob')
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [a, b]
        listingRepository.findById(100L) >> Optional.of(auctionListing(seller: 99L))

        when:
        def out = service.historyFor(100L, null)

        then:
        out.size() == 2
        out*.bidderName == ['Bidder #1', 'Bidder #2']
        out*.bidderUserId == [null, null]
        // maxAmount is strategic — never leak it to third parties
        out*.maxAmount == [null, null]
        // Original entities untouched
        a.bidderName == 'Alice'
        a.maxAmount == new BigDecimal("50")
    }

    def "historyFor redacts bidder identities for a logged-in third party"() {
        given:
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [
            bid(id: 1L, bidderUserId: 10L, bidderName: 'Alice'),
            bid(id: 2L, bidderUserId: 20L, bidderName: 'Bob')
        ]
        listingRepository.findById(100L) >> Optional.of(auctionListing(seller: 99L))

        when:
        def out = service.historyFor(100L, 77L)  // unrelated user

        then:
        out*.bidderName == ['Bidder #1', 'Bidder #2']
        out*.bidderUserId == [null, null]
    }

    def "historyFor gives the same handle to repeat bids from the same bidder"() {
        given:
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [
            bid(id: 1L, bidderUserId: 10L, bidderName: 'Alice', amount: new BigDecimal("30")),
            bid(id: 2L, bidderUserId: 20L, bidderName: 'Bob',   amount: new BigDecimal("25")),
            bid(id: 3L, bidderUserId: 10L, bidderName: 'Alice', amount: new BigDecimal("20"))
        ]
        listingRepository.findById(100L) >> Optional.of(auctionListing(seller: 99L))

        when:
        def out = service.historyFor(100L, null)

        then:
        out*.bidderName == ['Bidder #1', 'Bidder #2', 'Bidder #1']
    }

    def "historyFor redacts even when the listing row has been deleted"() {
        given:
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> [bid(id: 1L, bidderUserId: 10L, bidderName: 'Alice')]
        listingRepository.findById(100L) >> Optional.empty()

        when:
        def out = service.historyFor(100L, 99L)

        then:
        out.size() == 1
        out[0].bidderName == 'Bidder #1'
        out[0].bidderUserId == null
    }

    def "historyFor uses the paged repository variant capped at HISTORY_PAGE_SIZE (no unbounded ship on hot auctions)"() {
        given: 'caller hits the public unauthenticated /api/bids/listing/{id} endpoint'
        org.springframework.data.domain.Pageable captured = null
        bidRepository.findByListing(100L, _ as org.springframework.data.domain.Pageable) >> { Long id, org.springframework.data.domain.Pageable p ->
            captured = p
            []
        }

        when:
        service.historyFor(100L, null)

        then: 'the service must NOT call the unbounded variant; the page request must clamp at HISTORY_PAGE_SIZE'
        captured != null
        captured.pageNumber == 0
        captured.pageSize == BidService.HISTORY_PAGE_SIZE
        BidService.HISTORY_PAGE_SIZE == 200
    }

    // ── outbid email hook ─────────────────────────────────────────

    def "placeBid emails the displaced top bidder when they have a verified email"() {
        given:
        // Listing already has a top bid of $15 by user 7 — new bidder
        // (user 10) posts $20 and displaces them.
        def listing = auctionListing(currentBid: new BigDecimal('15'),
            currentBidderId: 7L, currentBidderName: 'Bob', bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b.id = 2L; b }
        listingRepository.save(_) >> { Listing l -> l }
        steamUserRepository.findById(7L) >> Optional.of(
            new SteamUser(id: 7L, steamId64: '7', email: 'bob@example.com',
                emailVerified: true, displayName: 'Bob')
        )

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('20'), null)

        then:
        1 * emailService.sendAuctionOutbid('bob@example.com', 'Bob', 'Wizard Hat',
            new BigDecimal('20'), '/item/1?listing=100')
    }

    def "the outbid bell entry opens the auction the user was outbid on"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('15'),
            currentBidderId: 7L, currentBidderName: 'Bob', bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b.id = 2L; b }
        listingRepository.save(_) >> { Listing l -> l }
        steamUserRepository.findById(7L) >> Optional.of(new SteamUser(id: 7L, steamId64: '7', displayName: 'Bob'))

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('20'), null)

        then: 'the link names the listing, so an item with two auctions opens the right one'
        1 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, 100L, '/item/1?listing=100')
    }

    def "placeBid does NOT email when previous top bidder's email is unverified"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('15'),
            currentBidderId: 7L, currentBidderName: 'Bob', bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b.id = 2L; b }
        listingRepository.save(_) >> { Listing l -> l }
        steamUserRepository.findById(7L) >> Optional.of(
            new SteamUser(id: 7L, steamId64: '7', email: 'bob@example.com',
                emailVerified: false, displayName: 'Bob')
        )

        when:
        service.placeBid(10L, 'Alice', 100L, new BigDecimal('20'), null)

        then:
        0 * emailService.sendAuctionOutbid(_, _, _, _, _)
    }

    def "placeBid keeps going when the outbid email throws"() {
        given:
        def listing = auctionListing(currentBid: new BigDecimal('15'),
            currentBidderId: 7L, currentBidderName: 'Bob', bidCount: 1)
        listingRepository.findById(100L) >> Optional.of(listing)
        bidRepository.save(_) >> { Bid b -> b.id = 2L; b }
        listingRepository.save(_) >> { Listing l -> l }
        steamUserRepository.findById(7L) >> Optional.of(
            new SteamUser(id: 7L, steamId64: '7', email: 'bob@example.com',
                emailVerified: true, displayName: 'Bob')
        )
        emailService.sendAuctionOutbid(_, _, _, _, _) >> { throw new RuntimeException('SMTP down') }

        when:
        def bid = service.placeBid(10L, 'Alice', 100L, new BigDecimal('20'), null)

        then:
        // Bid still placed; the notification bell still fires; SMTP boom doesn't roll back.
        bid != null
        1 * notificationService.push(7L, 'AUCTION_OUTBID', _, _, 100L, _)
        noExceptionThrown()
    }

    // ── sweepEndingSoon ──────────────────────────────────────────

    def "sweepEndingSoon is a no-op when nothing is due"() {
        given:
        listingRepository.findEndingSoonUnnotified(_, _) >> []

        when:
        service.sweepEndingSoon()

        then:
        0 * notificationService.push(*_)
        0 * listingRepository.save(_)
    }

    def "sweepEndingSoon notifies every unique bidder plus watchers and flips the flag"() {
        given:
        def listing = auctionListing(id: 100L, currentBid: new BigDecimal("15"),
                                     expiresAt: System.currentTimeMillis() + 5 * 60 * 1000L)
        listingRepository.findEndingSoonUnnotified(_, _) >> [listing]
        // claimEndingSoonNotify (the atomic multi-pod claim, wave 124) is
        // stubbed-and-verified in the then: block below — this pod wins
        // the claim (returns 1) so the fan-out fires.
        // Three bids from two distinct users → two unique bidders
        bidRepository.findByListing(100L) >> [
            new Bid(id: 1L, listingId: 100L, bidderUserId: 10L, amount: new BigDecimal("15")),
            new Bid(id: 2L, listingId: 100L, bidderUserId: 20L, amount: new BigDecimal("13")),
            new Bid(id: 3L, listingId: 100L, bidderUserId: 10L, amount: new BigDecimal("12"))
        ]
        // One watcher (non-bidder) + one overlap (also a bidder — must not
        // duplicate).
        watchlistAlertRepository.findActiveUserIdsForItem(1L) >> [30L, 10L]
        // All three recipients clean (not banned) — the filter is a no-op.
        steamUserRepository.findAllById(_) >> [
            new SteamUser(id: 10L, steamId64: '1', banned: false),
            new SteamUser(id: 20L, steamId64: '2', banned: false),
            new SteamUser(id: 30L, steamId64: '3', banned: false)
        ]

        when:
        service.sweepEndingSoon()

        then:
        // 10, 20, 30 — one push each, no duplicate for 10.
        1 * notificationService.push(10L, 'AUCTION_ENDING', _, _, 100L, _)
        1 * notificationService.push(20L, 'AUCTION_ENDING', _, _, 100L, _)
        1 * notificationService.push(30L, 'AUCTION_ENDING', _, _, 100L, _)
        0 * notificationService.push(_, 'AUCTION_ENDING', _, _, 100L, _)
        // Dedup is now persisted atomically by the claim UPDATE
        // (claimEndingSoonNotify flips endingSoonNotified false→true) —
        // no entity save() and no in-memory flag mutation. Asserting the
        // claim fired once is the new dedup invariant.
        1 * listingRepository.claimEndingSoonNotify(100L) >> 1
        0 * listingRepository.save(_)
    }

    def "sweepEndingSoon fan-outs AUCTION_ENDING email to verified-email recipients (batch 572)"() {
        given:
        def listing = auctionListing(id: 100L, currentBid: new BigDecimal("15"),
                                     expiresAt: System.currentTimeMillis() + 5 * 60 * 1000L)
        listingRepository.findEndingSoonUnnotified(_, _) >> [listing]
        // Win the atomic ending-soon claim (wave 124) so the fan-out runs.
        listingRepository.claimEndingSoonNotify(100L) >> 1
        bidRepository.findByListing(100L) >> [
            new Bid(id: 1L, listingId: 100L, bidderUserId: 10L, amount: new BigDecimal("15"))
        ]
        watchlistAlertRepository.findActiveUserIdsForItem(1L) >> [20L]
        def optedIn = new SteamUser(id: 10L, steamId64: '1', banned: false,
            email: 'alice@example.com', emailVerified: true,
            emailNotificationsEnabled: true)
        def optedOut = new SteamUser(id: 20L, steamId64: '2', banned: false,
            email: 'bob@example.com', emailVerified: true,
            emailNotificationsEnabled: false)  // ← global notifications off
        steamUserRepository.findAllById(_) >>> [
            [optedIn, optedOut],  // banned-filter fetch
            [optedIn, optedOut]   // email fan-out fetch
        ]
        def emailSvc = Mock(com.sboxmarket.service.EmailService) {
            // Delegate to real-gate semantics so opted-out bob is filtered.
            canSendTo(_, _) >> { user, bucket ->
                user != null &&
                user.email && !user.email.isEmpty() &&
                Boolean.TRUE.equals(user.emailVerified) &&
                Boolean.TRUE.equals(user.emailNotificationsEnabled)
            }
        }
        service.emailService = emailSvc

        when:
        service.sweepEndingSoon()

        then:
        // Push still fires to both recipients (no filter on push path).
        1 * notificationService.push(10L, 'AUCTION_ENDING', _, _, 100L, _)
        1 * notificationService.push(20L, 'AUCTION_ENDING', _, _, 100L, _)
        // Email fires ONLY for the opted-in user.
        1 * emailSvc.sendAuctionEnding('alice@example.com', _, _, _, _, _)
        0 * emailSvc.sendAuctionEnding('bob@example.com', _, _, _, _, _)
    }

    def "settle flips the winner's bid from WINNING to WON (batch 324)"() {
        // Regression test for the stale Active-Bids row. Prior to 324,
        // settle flipped losers to LOST but left winners stuck in
        // WINNING forever, so Profile → Active Bids kept showing the
        // closed auction as live for the winner.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            expiresAt: now - 1000L  // already expired
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        def winnerBid = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')
        def loserBid = new Bid(id: 2L, listingId: 100L, bidderUserId: 20L,
            amount: new BigDecimal("45"), status: 'WINNING')
        bidRepository.findByListing(100L) >> [winnerBid, loserBid]
        // Winner setup: has a wallet with enough balance.
        def winner = new SteamUser(id: 10L, steamId64: 'winner', displayName: 'W', banned: false)
        steamUserRepository.findById(10L) >> Optional.of(winner)
        def winnerWallet = new com.sboxmarket.model.Wallet(id: 500L, username: 'steam_winner', balance: new BigDecimal("500"))
        walletRepository.findByUsername('steam_winner') >> winnerWallet
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        // Seller-side wiring used by settle for fee/credit — noop enough
        // mocks to let the flow complete.
        def seller = new SteamUser(id: 99L, steamId64: 'seller')
        steamUserRepository.findById(99L) >> Optional.of(seller)
        def sellerWallet = new com.sboxmarket.model.Wallet(id: 501L, username: 'steam_seller', balance: BigDecimal.ZERO)
        walletRepository.findByUsername('steam_seller') >> sellerWallet
        walletRepository.save(sellerWallet) >> sellerWallet

        when:
        service.sweepExpired()

        then:
        // Winner's bid is WON (not stuck in WINNING).
        winnerBid.status == 'WON'
        // Loser flipped to LOST.
        loserBid.status == 'LOST'
        // Listing marked SOLD with the winner as buyer.
        listing.status == 'SOLD'
        listing.buyerUserId == 10L
    }

    def "the winner of an item our bot holds is mailed that the bot delivers it"() {
        given:
        def listing = auctionListing(id: 100L, currentBid: 50.00G, currentBidderId: 10L,
            seller: 99L, expiresAt: System.currentTimeMillis() - 1000L)
        listingRepository.findExpiredAuctions(_) >> [listing]
        bidRepository.findByListing(100L) >> [new Bid(id: 1L, listingId: 100L, bidderUserId: 10L, amount: 50.00G, status: 'WINNING')]
        steamUserRepository.findById(10L) >> Optional.of(new SteamUser(id: 10L, steamId64: 'winner', displayName: 'W', email: 'w@example.com'))
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'seller'))
        walletRepository.findByUsername('steam_winner') >> new com.sboxmarket.model.Wallet(id: 500L, username: 'steam_winner', balance: 500.00G)
        walletRepository.findByUsername('steam_seller') >> new com.sboxmarket.model.Wallet(id: 501L, username: 'steam_seller', balance: 0.00G)
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        def emails = Mock(com.sboxmarket.service.EmailService) { canSendTo(_, _) >> true }
        service.emailService = emails
        service.steamEscrowService = Mock(com.sboxmarket.service.SteamEscrowService) { botDelivers(100L) >> true }

        when:
        service.sweepExpired()

        then:
        1 * emails.sendAuctionWon('w@example.com', 'W', 'Wizard Hat', 50.00G, _, true, true)
        1 * notificationService.push(99L, 'AUCTION_SOLD', _,
            { it.contains('Our bot holds the item and sends it to the winner') && !it.contains('send the Steam trade offer') }, 100L, _)

        cleanup:
        service.steamEscrowService = null
    }

    def "settle creates the seller wallet if missing so the auction-win trade opens with a real sellerWalletId (data-consistency audit)"() {
        // Invariant-1 fix: PurchaseService.buy GATES on SELLER_WALLET_MISSING, but
        // settle is sweep-invoked and the winner is ALREADY debited — rejecting
        // isn't an option. A seller who listed an item without ever creating a
        // wallet would open a trade with sellerWalletId=null → release() skips the
        // seller credit → the winner's payment is stranded. settle now
        // get-or-creates the seller wallet so the trade always carries a real id.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        def winnerBid = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')
        bidRepository.findByListing(100L) >> [winnerBid]
        def winner = new SteamUser(id: 10L, steamId64: 'winner', banned: false)
        steamUserRepository.findById(10L) >> Optional.of(winner)
        def winnerWallet = new com.sboxmarket.model.Wallet(id: 500L, username: 'steam_winner', balance: new BigDecimal("500"))
        walletRepository.findByUsername('steam_winner') >> winnerWallet
        def seller = new SteamUser(id: 99L, steamId64: 'seller')
        steamUserRepository.findById(99L) >> Optional.of(seller)
        // Seller has NO wallet yet — the exact bug condition.
        walletRepository.findByUsername('steam_seller') >> null
        // JPA-style: a freshly-saved wallet gets an id.
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> if (w.id == null) w.id = 777L; w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        def trade = Mock(com.sboxmarket.service.TradeService)
        service.tradeService = trade

        when:
        service.sweepExpired()

        then: "the missing seller wallet is created and the trade opens with a real (non-null) sellerWalletId — not the stranding null"
        1 * trade.open(100L, 1L, 'Wizard Hat', 10L, 500L, 99L, { it != null }, new BigDecimal("50"))

        cleanup:
        service.tradeService = null
    }

    def "the sweep pushes the settled result to open auction pages"() {
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        bidRepository.findByListing(100L) >> [new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'winner', banned: true))
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        def publisher = Mock(org.springframework.context.ApplicationEventPublisher)
        service.applicationEventPublisher = publisher

        when:
        service.sweepExpired()

        then:
        1 * publisher.publishEvent({ it instanceof com.sboxmarket.event.AuctionBidPlacedEvent && it.status == 'SOLD' })

        cleanup:
        service.applicationEventPublisher = null
    }

    def "settle closes out every live bid when the winner is banned (no orphaned WINNING rows)"() {
        // No-sale settle path: a winner banned between bid-time and
        // settle-time returns the item to the seller. Every bid on the
        // listing — the banned winner's AND every loser's — must flip to
        // LOST, else they linger in WINNING on a SOLD listing and the
        // bidders' Active Bids tab shows the dead auction as live forever.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        def winnerBid = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')
        def loserBid = new Bid(id: 2L, listingId: 100L, bidderUserId: 20L,
            amount: new BigDecimal("45"), status: 'WINNING')
        bidRepository.findByListing(100L) >> [winnerBid, loserBid]
        // Winner is banned → no-sale branch.
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'winner', banned: true))
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }

        when:
        service.sweepExpired()

        then:
        // Both the banned winner's bid and the loser's bid are closed.
        winnerBid.status == 'LOST'
        loserBid.status == 'LOST'
        // Item returned to the seller.
        listing.status == 'SOLD'
        listing.buyerUserId == 99L
    }

    def "settle closes out every live bid when the winner can't pay (no orphaned WINNING rows)"() {
        // No-sale settle path: winner's balance dropped below their bid
        // between bid-time and settle-time. The item goes back to the
        // seller and every bid must flip to LOST.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        def winnerBid = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')
        def loserBid = new Bid(id: 2L, listingId: 100L, bidderUserId: 20L,
            amount: new BigDecimal("45"), status: 'WINNING')
        bidRepository.findByListing(100L) >> [winnerBid, loserBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'winner', banned: false))
        // Winner's wallet now holds only $5 — can't cover the $50 bid.
        walletRepository.findByUsername('steam_winner') >> new com.sboxmarket.model.Wallet(
            id: 500L, username: 'steam_winner', balance: new BigDecimal("5"))
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }

        when:
        service.sweepExpired()

        then:
        winnerBid.status == 'LOST'
        loserBid.status == 'LOST'
        listing.status == 'SOLD'
        listing.buyerUserId == 99L
    }

    def "settle refuses to debit a winner whose wallet was frozen between bid and settle"() {
        // Bug: the bid-time freeze gate (line 215) claimed PurchaseService.buy
        // would catch a freeze that landed AFTER the bid. But settle()
        // does its OWN wallet debit and never routes through buy() — so
        // a wallet frozen mid-auction (admin freeze, fraud hold,
        // wallet.frozen flipped to true by AdminService.freezeWallet)
        // was silently debited at settle time, opening a trade the
        // seller is then expected to honor with no recourse. Settle
        // must mirror the bid-time freeze gate: no-sale, item back to
        // seller, ping both parties.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        def winnerBid = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')
        def loserBid = new Bid(id: 2L, listingId: 100L, bidderUserId: 20L,
            amount: new BigDecimal("45"), status: 'WINNING')
        bidRepository.findByListing(100L) >> [winnerBid, loserBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'winner', banned: false))
        // Winner has plenty of balance, but the wallet was frozen by
        // staff after the bid was placed.
        def frozenWallet = new com.sboxmarket.model.Wallet(
            id: 500L, username: 'steam_winner',
            balance: new BigDecimal("500"),
            frozen: true, frozenReason: 'fraud hold'
        )
        walletRepository.findByUsername('steam_winner') >> frozenWallet
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }

        when:
        service.sweepExpired()

        then:
        // Item returned to the seller — NOT sold to the frozen winner.
        listing.status == 'SOLD'
        listing.buyerUserId == 99L
        // Frozen wallet was NEVER debited (the bug previously would
        // have debited it: balance 500 - 50 = 450).
        frozenWallet.balance == new BigDecimal("500")
        // Every live bid is closed out — no stale Active-Bids rows.
        winnerBid.status == 'LOST'
        loserBid.status == 'LOST'
        // No PURCHASE transaction was written against the frozen wallet.
        0 * transactionRepository.save(_)
        // No trade was opened.
        0 * walletRepository.save({ com.sboxmarket.model.Wallet w -> w.id == 500L })
    }

    @spock.lang.Unroll
    def "a no-sale settle sends the escrowed item back to the seller (#why)"() {
        // Every branch that ends an auction with no sale tells the seller
        // the item is back; with bot escrow on it must also leave custody,
        // or the bot keeps it. Only the no-bids branch used to return it.
        given:
        def escrow = Mock(com.sboxmarket.service.SteamEscrowService)
        service.steamEscrowService = escrow
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        bidRepository.findByListing(100L) >> [new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')]
        steamUserRepository.findById(10L) >> (winnerGone ? Optional.empty()
            : Optional.of(new SteamUser(id: 10L, steamId64: 'winner', banned: false)))
        walletRepository.findByUsername('steam_winner') >> new com.sboxmarket.model.Wallet(
            id: 500L, username: 'steam_winner', balance: new BigDecimal(balance), frozen: frozen)
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }

        when:
        service.sweepExpired()

        then:
        listing.buyerUserId == 99L
        1 * escrow.returnToSeller(100L, _)

        where:
        why                  | winnerGone | frozen | balance
        'winner gone'        | true       | false  | '500'
        'wallet frozen'      | false      | true   | '500'
        'balance too low'    | false      | false  | '10'
    }

    def "settle refuses to debit a winner with an active deposit dispute hold"() {
        // Companion to the frozen-wallet settle gate. A buyer with an
        // active DISPUTED deposit must not have their wallet debited
        // for an auction win — same chargeback-via-purchase exploit
        // the bid-time dispute-hold gate (batch 511) blocks. Settle
        // re-checks because the dispute may land between bid and settle.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        def winnerBid = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')
        bidRepository.findByListing(100L) >> [winnerBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'winner', banned: false))
        def wallet = new com.sboxmarket.model.Wallet(
            id: 500L, username: 'steam_winner',
            balance: new BigDecimal("500")
        )
        walletRepository.findByUsername('steam_winner') >> wallet
        // Dispute landed after the bid was placed.
        transactionRepository.countActiveDisputedDeposits(500L) >> 1L
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }

        when:
        service.sweepExpired()

        then:
        listing.status == 'SOLD'
        listing.buyerUserId == 99L
        wallet.balance == new BigDecimal("500")
        winnerBid.status == 'LOST'
        0 * transactionRepository.save(_)
    }

    def "settle refuses to debit a winner with a protection claim waiting for staff"() {
        // A claim paid out after the bid landed: placeBid's claim hold
        // can't see it, so settle must, or the winner spends cover money
        // staff may still need to claw back.
        given:
        def protection = Mock(com.sboxmarket.repository.TradeProtectionRepository)
        service.tradeProtectionRepository = protection
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal("50"), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L
        )
        listingRepository.findExpiredAuctions(_) >> [listing]
        def winnerBid = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal("50"), status: 'WINNING')
        bidRepository.findByListing(100L) >> [winnerBid]
        steamUserRepository.findById(10L) >> Optional.of(
            new SteamUser(id: 10L, steamId64: 'winner', banned: false))
        def wallet = new com.sboxmarket.model.Wallet(
            id: 500L, username: 'steam_winner',
            balance: new BigDecimal("500")
        )
        walletRepository.findByUsername('steam_winner') >> wallet
        protection.countClaimedOnDisputedTrades(10L) >> 1L
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }

        when:
        service.sweepExpired()

        then:
        listing.status == 'SOLD'
        listing.buyerUserId == 99L
        wallet.balance == new BigDecimal("500")
        winnerBid.status == 'LOST'
        0 * transactionRepository.save(_)
    }

    def "sweepEndingSoon filters banned users out of the recipient set (batch 320)"() {
        given:
        def listing = auctionListing(id: 100L, currentBid: new BigDecimal("15"),
                                     expiresAt: System.currentTimeMillis() + 5 * 60 * 1000L)
        listingRepository.findEndingSoonUnnotified(_, _) >> [listing]
        // Win the atomic ending-soon claim (wave 124) so the fan-out runs.
        listingRepository.claimEndingSoonNotify(100L) >> 1
        bidRepository.findByListing(100L) >> [
            new Bid(id: 1L, listingId: 100L, bidderUserId: 10L, amount: new BigDecimal("15")),
            new Bid(id: 2L, listingId: 100L, bidderUserId: 20L, amount: new BigDecimal("13"))
        ]
        watchlistAlertRepository.findActiveUserIdsForItem(1L) >> []
        // User 20 is banned. User 10 is clean.
        steamUserRepository.findAllById(_) >> [
            new SteamUser(id: 10L, steamId64: '1', banned: false),
            new SteamUser(id: 20L, steamId64: '2', banned: true)
        ]

        when:
        service.sweepEndingSoon()

        then:
        1 * notificationService.push(10L, 'AUCTION_ENDING', _, _, 100L, _)
        0 * notificationService.push(20L, _, _, _, _, _)
    }

    // ── OUTBID status lifecycle (bug #1) ───────────────────────────

    def "placeBid flips the displaced top bidder's WINNING row to OUTBID (bug #1)"() {
        // The OUTBID status was dead code: placeBid saved every new bid as
        // WINNING and never demoted the prior leader, so bid history showed
        // every bidder as WINNING forever. A plain manual outbid must flip
        // the previous top bidder's WINNING row to OUTBID.
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'),
            currentBidderId: 7L, bidCount: 1)
        def previousTop = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L,
            bidderName: 'Bob', amount: new BigDecimal('20'),
            kind: 'MANUAL', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [previousTop]
        bidRepository.save(_) >> { Bid b -> b.id = 9L; b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), null)

        then:
        // Alice's new bid is the live WINNING row.
        result.status == 'WINNING'
        result.bidderUserId == 10L
        // Bob's previously-winning row was demoted — no longer WINNING.
        previousTop.status == 'OUTBID'
        // The demotion is persisted.
        1 * bidRepository.saveAll({ List<Bid> bs ->
            bs.size() == 1 && bs[0].is(previousTop) && bs[0].status == 'OUTBID'
        })
    }

    def "placeBid self-raise leaves only the newest row WINNING, older one OUTBID (bug #1)"() {
        // When a bidder who already leads the auction self-raises, their
        // own older WINNING row must flip to OUTBID so exactly one row —
        // the newest bid — reads WINNING.
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'),
            currentBidderId: 10L, bidCount: 1)
        def ownOldBid = new Bid(id: 5L, listingId: 100L, bidderUserId: 10L,
            bidderName: 'Alice', amount: new BigDecimal('20'),
            kind: 'MANUAL', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        // findByListing returns only the pre-existing row — the new bid is
        // created fresh inside placeBid and is excluded by object identity.
        bidRepository.findByListing(100L) >> [ownOldBid]
        bidRepository.save(_) >> { Bid b -> b.id = 9L; b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), null)

        then:
        // Newest bid is WINNING.
        result.status == 'WINNING'
        result.amount == new BigDecimal('25')
        // The bidder's own older row is demoted — only one WINNING remains.
        ownOldBid.status == 'OUTBID'
        // No outbid notification — a self-raise doesn't displace anyone else.
        0 * notificationService.push(*_)
    }

    def "placeBid auto-raise demotes the prior leader's stale WINNING row (bug #1)"() {
        // Branch A (previous top re-wins via bot re-raise). The bot saves a
        // fresh WINNING row for the previous top; that bidder's OWN earlier
        // WINNING row must flip to OUTBID so only the bot's re-raise row
        // reads WINNING for that user (the new bidder's losing row is
        // demoted too — not asserted here as the mock returns a fixed set).
        given:
        def listing = auctionListing(currentBid: new BigDecimal('20'),
            currentBidderId: 7L, bidCount: 1)
        def previousTop = new Bid(id: 5L, listingId: 100L, bidderUserId: 7L,
            bidderName: 'Bob', amount: new BigDecimal('20'),
            maxAmount: new BigDecimal('50'), kind: 'AUTO', status: 'WINNING')
        listingRepository.findById(_) >> Optional.of(listing)
        bidRepository.findByListing(100L) >> [previousTop]
        steamUserRepository.findById(7L) >> Optional.of(new SteamUser(id: 7L, steamId64: 'SID7'))
        walletRepository.findByUsername('steam_SID7') >> new com.sboxmarket.model.Wallet(
            id: 77L, username: 'steam_SID7', balance: new BigDecimal('100.00'))
        def saved = []
        bidRepository.save(_) >> { Bid b -> b.id = (200L + saved.size()); saved << b; b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        listingRepository.save(_) >> { Listing l -> l }

        when:
        def result = service.placeBid(10L, 'Alice', 100L, new BigDecimal('25'), null)

        then:
        // Bot re-raise fired — the saved AUTO row is the winner for Bob,
        // and Alice gets her own bid back as OUTBID.
        saved.any { it.bidderUserId == 7L && it.kind == 'AUTO' && it.status == 'WINNING' }
        result.bidderUserId == 10L
        result.status == 'OUTBID'
        // Bob's stale earlier row is demoted (the bot's new row is the
        // live WINNING one). previousTop is excluded from being kept since
        // it is not the bot-placed row.
        previousTop.status == 'OUTBID'
    }

    // ── settle: no orphaned WINNING rows (bug #2) ──────────────────

    def "settle flips ALL of the winner's non-terminal rows, only one WON (bug #2)"() {
        // The auto-bid bot saves a SECOND WINNING row for the same user on
        // a re-raise. Before the fix, settle's `bids.find { ... }` flipped
        // only one row to WON and the winner's other WINNING row stayed
        // live on the SOLD listing — so Profile → Active Bids showed the
        // closed auction as live forever. settle must now resolve EVERY
        // non-terminal row of the winner: the highest-amount one → WON,
        // the rest → OUTBID.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(
            id: 100L, currentBid: new BigDecimal('50'), currentBidderId: 10L,
            seller: 99L, expiresAt: now - 1000L)
        listingRepository.findExpiredAuctions(_) >> [listing]
        // Winner 10 has TWO live rows — the auto-bid double-row case:
        // an older manual WINNING bid and the newer bot AUTO WINNING bid.
        def winnerOld = new Bid(id: 1L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal('25'), kind: 'MANUAL', status: 'WINNING')
        def winnerTop = new Bid(id: 2L, listingId: 100L, bidderUserId: 10L,
            amount: new BigDecimal('50'), kind: 'AUTO', status: 'WINNING')
        // A losing bidder whose row was already demoted to OUTBID by an
        // earlier placeBid — it must still terminate at LOST.
        def loserBid = new Bid(id: 3L, listingId: 100L, bidderUserId: 20L,
            amount: new BigDecimal('30'), kind: 'MANUAL', status: 'OUTBID')
        bidRepository.findByListing(100L) >> [winnerTop, loserBid, winnerOld]
        def winner = new SteamUser(id: 10L, steamId64: 'winner', displayName: 'W', banned: false)
        steamUserRepository.findById(10L) >> Optional.of(winner)
        def winnerWallet = new com.sboxmarket.model.Wallet(
            id: 500L, username: 'steam_winner', balance: new BigDecimal('500'))
        walletRepository.findByUsername('steam_winner') >> winnerWallet
        walletRepository.save(_) >> { com.sboxmarket.model.Wallet w -> w }
        listingRepository.save(_) >> { Listing l -> l }
        bidRepository.save(_) >> { Bid b -> b }
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }
        def seller = new SteamUser(id: 99L, steamId64: 'seller')
        steamUserRepository.findById(99L) >> Optional.of(seller)
        def sellerWallet = new com.sboxmarket.model.Wallet(id: 501L, username: 'steam_seller', balance: BigDecimal.ZERO)
        walletRepository.findByUsername('steam_seller') >> sellerWallet

        when:
        service.sweepExpired()

        then:
        // Exactly one of the winner's rows is WON — the highest-amount one.
        winnerTop.status == 'WON'
        // The winner's other non-terminal row is resolved to CANCELLED
        // (a terminal status). OUTBID would have left the row in the
        // live-bids tab via findLiveBidsForUser on a now-SOLD listing.
        winnerOld.status == 'CANCELLED'
        // No winner row lingers as WINNING/OUTBID (the live-set filter).
        [winnerTop, winnerOld].count { it.status in ['WINNING', 'OUTBID'] } == 0
        [winnerTop, winnerOld].count { it.status == 'WON' } == 1
        // The losing bidder's already-OUTBID row terminates at LOST.
        loserBid.status == 'LOST'
        // Listing sold to the winner.
        listing.status == 'SOLD'
        listing.buyerUserId == 10L
        // Loser gets exactly one AUCTION_LOST push. It opens THIS auction: the
        // bare item page shows the item's next copy, still taking bids.
        1 * notificationService.push(20L, 'AUCTION_LOST', _, _, 100L, { it?.toString()?.endsWith('?listing=100') })
    }

    def "an unsold auction says where the item is: held by the bot #bot"() {
        given:
        service.steamEscrowService = Mock(com.sboxmarket.service.SteamEscrowService) {
            isEscrowEnabled() >> true
            hasCustodyRow(100L) >> bot
        }
        def listing = auctionListing(id: 100L, seller: 99L, expiresAt: System.currentTimeMillis() - 1000L)
        listingRepository.findExpiredAuctions(_) >> [listing]
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.sweepExpired()

        then:
        1 * notificationService.push(99L, 'AUCTION_EXPIRED_NO_BIDS', _, { it.toString().startsWith(says) }, 100L, _)

        where:
        bot   | says
        true  | 'Our bot sends the item back to your Steam'
        false | 'The item is back in your inventory'
    }

    def "settle returns a no-bid auction to the seller's inventory"() {
        // An auction whose timer runs out with zero bids must flip to SOLD
        // with buyerUserId = sellerUserId so the item lands back in the
        // seller's inventory (findOwnedBy) and they can relist it.
        given:
        def now = System.currentTimeMillis()
        def listing = auctionListing(id: 100L, seller: 99L, expiresAt: now - 1000L)
        // No currentBidderId → the no-bids branch.
        listingRepository.findExpiredAuctions(_) >> [listing]
        listingRepository.save(_) >> { Listing l -> l }

        when:
        service.sweepExpired()

        then:
        listing.status == 'SOLD'
        listing.buyerUserId == 99L
        listing.soldAt != null
        // Seller is told the auction expired with no bids.
        1 * notificationService.push(99L, 'AUCTION_EXPIRED_NO_BIDS', _, _, 100L, _)
        // No trade / wallet movement on a no-bid expiry.
        0 * walletRepository.save(_)
    }

    def "sweepExpired keeps going when one auction's settle throws"() {
        // The sweeper closes a batch of expired auctions on each tick; a
        // failure settling one must not abort the rest of the batch.
        given:
        def now = System.currentTimeMillis()
        def good = auctionListing(id: 100L, seller: 99L, expiresAt: now - 1000L)
        def bad  = auctionListing(id: 200L, seller: 99L, expiresAt: now - 1000L)
        // `bad` is processed first and blows up; `good` must still settle.
        listingRepository.findExpiredAuctions(_) >> [bad, good]
        listingRepository.save({ Listing l -> l.id == 200L }) >> {
            throw new RuntimeException('DB write failed')
        }
        listingRepository.save({ Listing l -> l.id == 100L }) >> { Listing l -> l }

        when:
        service.sweepExpired()

        then:
        // The healthy auction still closed despite the sibling failure.
        good.status == 'SOLD'
        noExceptionThrown()
    }

    // ── cancelAllAutoBidsForUser ───────────────────────────────────

    def "cancelAllAutoBidsForUser clears every active auto-raise the user owns"() {
        given:
        def a = new Bid(id: 1L, bidderUserId: 10L, kind: 'AUTO', status: 'WINNING',
            maxAmount: new BigDecimal('50'))
        def b = new Bid(id: 2L, bidderUserId: 10L, kind: 'AUTO', status: 'WINNING',
            maxAmount: new BigDecimal('80'))
        bidRepository.findActiveAutoBidsForUser(10L) >> [a, b]
        bidRepository.saveAll(_) >> { List<Bid> bs -> bs }

        when:
        def n = service.cancelAllAutoBidsForUser(10L)

        then:
        n == 2
        a.maxAmount == null && a.kind == 'MANUAL'
        b.maxAmount == null && b.kind == 'MANUAL'
        1 * bidRepository.saveAll(_)
    }

    def "cancelAllAutoBidsForUser is a no-op when the user has no active auto-bids"() {
        given:
        bidRepository.findActiveAutoBidsForUser(10L) >> []

        when:
        def n = service.cancelAllAutoBidsForUser(10L)

        then:
        n == 0
        0 * bidRepository.saveAll(_)
    }

    // ── tiered bid increment (csfloat parity) ────────────────────────
    @Unroll
    def "incrementFor(#price) == #expected"() {
        expect:
        BidService.incrementFor(new BigDecimal(price)) == new BigDecimal(expected)

        where:
        price     || expected
        "0"       || "0.05"
        "0.99"    || "0.05"
        "1"       || "0.10"
        "9.99"    || "0.10"
        "10"      || "0.25"
        "49.99"   || "0.25"
        "50"      || "0.50"
        "99.99"   || "0.50"
        "100"     || "1"
        "249.99"  || "1"
        "250"     || "5"
        "999.99"  || "5"
        "1000"    || "25"
        "4999.99" || "25"
        "5000"    || "100"
        "12000"   || "100"
    }

    def "incrementFor tolerates a null price (treats it as the entry tier)"() {
        expect:
        BidService.incrementFor(null) == new BigDecimal("0.05")
    }

    def "a live bid carries the item's name and picture for the Active Bids row"() {
        given:
        def item = new Item(id: 5L, name: 'Wizard Hat', imageUrl: 'https://img.test/hat.png')
        bidRepository.findLiveBidsForUser(7L) >> [new Bid(id: 1L, listingId: 9L, bidderUserId: 7L, amount: 2.00, status: 'WINNING')]
        listingRepository.findAllById([9L]) >> [new Listing(id: 9L, item: item)]

        when:
        def row = service.liveBidsForUser(7L)[0]

        then:
        row.itemName == 'Wizard Hat'
        row.itemImageUrl == 'https://img.test/hat.png'
    }

    @spock.lang.Unroll
    def "a top bidder who can't be charged gets one bell and one email, the seller no reason (#why)"() {
        given:
        def mail = Mock(com.sboxmarket.service.EmailService) { canSendTo(_, 'AUCTIONS') >> true }
        service.emailService = mail
        def listing = auctionListing(id: 100L, currentBid: 50G, currentBidderId: 10L,
            seller: 99L, expiresAt: System.currentTimeMillis() - 1000L)
        listingRepository.findExpiredAuctions(_) >> [listing]
        def rows = [new Bid(id: 1L, listingId: 100L, bidderUserId: 10L, amount: 50G, status: 'WINNING')]
        if (rival) rows << new Bid(id: 2L, listingId: 100L, bidderUserId: 20L, amount: 40G, status: 'OUTBID')
        bidRepository.findByListing(100L) >> rows
        steamUserRepository.findById(10L) >> Optional.of(new SteamUser(id: 10L, steamId64: 'top', email: 'top@x.test', displayName: 'Top'))
        steamUserRepository.findById(20L) >> Optional.of(new SteamUser(id: 20L, steamId64: 'next', email: 'next@x.test'))
        steamUserRepository.findById(99L) >> Optional.of(new SteamUser(id: 99L, steamId64: 'sell', email: 'sell@x.test'))
        walletRepository.findByUsername('steam_top') >> new com.sboxmarket.model.Wallet(id: 500L, balance: balance, frozen: frozen)
        walletRepository.findByUsername('steam_next') >> new com.sboxmarket.model.Wallet(id: 600L, balance: 500G)
        listingRepository.save(_) >> { Listing l -> l }
        def told = []

        when:
        service.sweepExpired()

        then:
        1 * notificationService.push(10L, 'AUCTION_LOST', "Auction lost — ${why}", *_)
        1 * mail.sendAuctionNotCharged('top@x.test', 'Top', _, 50G, why, _)
        (rival ? 0 : 1) * notificationService.push(99L, 'AUCTION_EXPIRED_NO_BIDS', _, _, _, '/sell') >> { told << it[3] }
        (rival ? 0 : 1) * mail.sendAuctionExpired('sell@x.test', _, _, _, 100L) >> { told << it[3] }
        told.every { !(it =~ /(?i)frozen|staff|balance|dispute|claim/) }

        where:
        why                    | balance | frozen | rival
        'wallet frozen'        | 500G    | true   | false
        'insufficient balance' | 10G     | false  | false
        'wallet frozen'        | 500G    | true   | true
    }
}

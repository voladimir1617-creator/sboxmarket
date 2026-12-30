package com.sboxmarket.service

import com.sboxmarket.util.MoneyText
import com.sboxmarket.event.AuctionBidPlacedEvent
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.model.Bid
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Transaction
import com.sboxmarket.repository.BidRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.security.BanGuard
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.ApplicationEventPublisher
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * Auction bidding + auto-bid bot + scheduled expiry sweep. The bot works exactly
 * like CSFloat's: each bidder sets a "maximum they'd pay"; the service only pushes
 * the *current* price up to one minimum-increment above the next-highest maximum.
 */
@Service
@Slf4j
class BidService {

    // Minimum bid increment in dollars — keeps a cheap floor so bid wars don't
    // spin. Retained as the entry-level step (and the unit-test anchor); the
    // live step scales with price via incrementFor() below.
    private static final BigDecimal INCREMENT = new BigDecimal("0.05")

    /**
     * Price-tiered minimum bid increment, csfloat/eBay-style. A flat $0.05 is
     * fine for a $3 hat but absurd for a $5,000 knife (100,000 distinct bid
     * levels, and a "bid war" that moves the price one nickel at a time). The
     * step scales with the value being raised so increments stay meaningful at
     * every price. The tier basis is whatever amount is being stepped over —
     * the current top bid for the min-next-bid check, or a bidder's proxy cap
     * for a bot re-raise — so a $0.05 step never gets applied to a $4,000 bid.
     *
     * Tiers (lower-bound inclusive):
     *   &lt; $1     → $0.05      $1–$10  → $0.10     $10–$50   → $0.25
     *   $50–$100  → $0.50      $100–$250 → $1       $250–$1k  → $5
     *   $1k–$5k   → $25        ≥ $5k     → $100
     */
    static BigDecimal incrementFor(BigDecimal price) {
        BigDecimal p = (price != null) ? price : BigDecimal.ZERO
        if (p < new BigDecimal("1"))     return new BigDecimal("0.05")
        if (p < new BigDecimal("10"))    return new BigDecimal("0.10")
        if (p < new BigDecimal("50"))    return new BigDecimal("0.25")
        if (p < new BigDecimal("100"))   return new BigDecimal("0.50")
        if (p < new BigDecimal("250"))   return new BigDecimal("1")
        if (p < new BigDecimal("1000"))  return new BigDecimal("5")
        if (p < new BigDecimal("5000"))  return new BigDecimal("25")
        return new BigDecimal("100")
    }

    /** Anti-snipe window. If a bid lands within this many ms of the auction
     *  close, push `expiresAt` out so the close is always a fair contest,
     *  not a "who can curl faster" latency race. CSFloat / eBay call this a
     *  "soft close". Default 30s, nudges auctions that would have closed
     *  in <30s to close at `now + SNIPE_EXTEND`. */
    private static final long SNIPE_WINDOW_MS = 30_000L
    private static final long SNIPE_EXTEND_MS = 30_000L
    /**
     * Hard cap on how many times soft-close can extend a single auction.
     * Each extension is {@link #SNIPE_EXTEND_MS} (30s), so 20 caps total
     * anti-snipe at ~10 minutes past the auction's original expiry —
     * generous enough that a legitimate bidding war runs to natural
     * exhaustion, but bounded enough that a griefer can't keep a seller's
     * auction open indefinitely by spamming sub-cent bids.
     *
     * Threat model: `placeBid` checks wallet balance >= bid amount but
     * does NOT debit. A user with $1000 balance can place 20,000 bids
     * incrementing $0.05 each — at 30s of extension per bid that's ~7
     * days of stalling for $0 of actual cost (unless they win, in which
     * case they only pay the final bid amount). With even a single rival
     * bidder absorbing the top spot occasionally to avoid winning the
     * griefer's own auction, the listing's natural close becomes
     * unreachable. CSFloat and eBay both cap the soft-close window for
     * exactly this reason.
     */
    static final int MAX_SOFT_CLOSE_EXTENSIONS = 20

    @Autowired(required = false) AuctionFundsService auctionFundsService
    /** Null when the service is built with `new` in a unit test. */
    @jakarta.persistence.PersistenceContext jakarta.persistence.EntityManager entityManager
    @Autowired ListingRepository listingRepository
    @Autowired BidRepository bidRepository
    @Autowired WalletRepository walletRepository
    @Autowired TransactionRepository transactionRepository
    @Autowired SteamUserRepository steamUserRepository
    @Autowired NotificationService notificationService
    @Autowired(required = false) EmailService emailService
    @Autowired(required = false) com.sboxmarket.repository.TradeProtectionRepository tradeProtectionRepository
    @Autowired(required = false) TradeService tradeService
    @Autowired(required = false) com.sboxmarket.repository.WatchlistAlertRepository watchlistAlertRepository
    @Autowired(required = false) com.sboxmarket.repository.UserBlockRepository userBlockRepository
    @Autowired(required = false) PriceHistoryService priceHistoryService
    @Autowired(required = false) com.sboxmarket.repository.ItemRepository itemRepository
    @Autowired(required = false) com.sboxmarket.service.security.AdminAuthorization adminAuthorization
    @Autowired BanGuard banGuard
    @Autowired TextSanitizer textSanitizer
    // Bot-escrow custody — on a no-bid auction expiry, return the bot-held
    // item to the seller. Optional/gated: no-op when the bot is unconfigured,
    // and required=false so Spock specs that build BidService via property map
    // don't need to stub it.
    @Autowired(required = false) SteamEscrowService steamEscrowService
    /** Lazy, optional: only asked which relist path an unsold item takes. */
    @Autowired(required = false) @org.springframework.context.annotation.Lazy SellService sellService
    @Autowired(required = false) @org.springframework.context.annotation.Lazy SteamBotReconcileService steamBotReconcileService
    /**
     * Spring event publisher — drives AuctionEventBus SSE fan-out after
     * the transaction commits. `required = false` so Spock specs that
     * construct this service via property map don't need to mock it.
     */
    @Autowired(required = false) ApplicationEventPublisher applicationEventPublisher

    /**
     * Per-listing transaction wrapper for the sweepers (batch 800).
     * Required = false so Spock specs that build the service via property
     * map without a Spring context still work: `runInIsolatedTx` falls
     * back to executing the closure inline when there is no transaction
     * manager, which is exactly what the tests need.
     *
     * Why this exists: `sweepExpired` and `sweepEndingSoon` used to be
     * `@Transactional`, wrapping the WHOLE batch in one outer tx. A single
     * failing settle (e.g. an OptimisticLockingFailureException from a
     * concurrent placeBid mutating the same listing) marked the shared
     * transaction rollback-only — the try/catch swallowed the exception
     * but every subsequent settle in the batch then either silently
     * failed at commit or rolled back its writes. The
     * "sweepExpired keeps going when one auction's settle throws" spec
     * passed only because the test instantiates BidService without a
     * Spring proxy, so @Transactional was a no-op; under real Spring the
     * batch atomicity was broken.
     *
     * Worse, `settle()` was also @Transactional but Spring's default
     * CGLIB-proxy mode does NOT intercept self-invocation, so
     * `sweepExpired { settle(it) }` ran settle INSIDE the outer batch tx,
     * not in its own. The annotation on settle was dead code.
     *
     * Fix mirrors the TradeService.sweepPendingConfirm pattern: the
     * outer sweep is unannotated, and each per-listing settle runs in a
     * REQUIRES_NEW transaction via TransactionTemplate so one failure
     * can't poison any sibling settle in the batch.
     */
    @Autowired(required = false) PlatformTransactionManager transactionManager

    /**
     * Fire an AuctionBidPlacedEvent for the current listing state. Call
     * this after every listing-state mutation in placeBid / buyNowAuction
     * that clients should see in real time. The AuctionEventBus listener
     * is wired for phase=AFTER_COMMIT, so this is safe to call mid-
     * transaction — the event only fans out once the DB write durably
     * lands.
     */
    private void publishBidEvent(Listing listing, String kind) {
        if (applicationEventPublisher == null || listing == null || listing.id == null) return
        try {
            applicationEventPublisher.publishEvent(new AuctionBidPlacedEvent(
                listing.id,
                kind,
                listing.currentBid,
                listing.currentBidderId,
                listing.currentBidderName,
                listing.bidCount,
                listing.expiresAt,
                listing.status
            ))
        } catch (Exception e) {
            log.warn("Auction bid event publish failed for listing ${listing.id}: ${e.message}")
        }
    }

    /** An auction taken down before its end (seller, staff or a ban): open
     *  pages kept counting down and telling the leader they were on top. */
    void announceCancelled(Listing listing, String reason = null) {
        if (listing?.listingType != 'AUCTION') return
        publishBidEvent(listing, 'cancelled')
        emailLeaderClosed(listing, listing.currentBidderId, listing.currentBid, reason ?: 'The auction was taken down.', true)
    }

    /** The leader may be counting on the item: a bell alone is easy to miss
     *  when the auction is cancelled or bought away before its end. */
    private void emailLeaderClosed(Listing listing, Long leaderId, BigDecimal bid, String reason, boolean cancelled) {
        if (emailService == null || leaderId == null || bid == null) return
        String itemName = listing.item?.name
        String url = listing.item?.id != null ? "/item/${listing.item.id}".toString() : null
        onceCommitted({
            try {
                def leader = steamUserRepository.findById(leaderId)?.orElse(null)
                if (emailService.canSendTo(leader, 'AUCTIONS')) {
                    emailService.sendAuctionClosedEarly(leader.email, leader.displayName, itemName, bid, reason, url, cancelled)
                }
            } catch (Exception e) {
                log.warn("Auction-closed-early email failed for user ${leaderId}: ${e.message}")
            }
        } as Runnable)
    }

    /**
     * Run {@code work} in a fresh REQUIRES_NEW transaction when a
     * PlatformTransactionManager is wired (production), otherwise run
     * it inline (Spock unit tests that build BidService without a
     * Spring context). Used by the sweepers so a failing settle/notify
     * for one listing can never roll back work already done for sibling
     * listings in the same batch — and so an OptimisticLockingFailure
     * from a concurrent last-second bid only torches THAT listing's
     * settle, not the entire 30-second sweep.
     */
    private void runInIsolatedTx(Closure work) {
        if (transactionManager == null) {
            work()
            return
        }
        def tt = new TransactionTemplate(transactionManager)
        tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        tt.executeWithoutResult { work() }
    }

    @Transactional
    Bid placeBid(Long bidderUserId, String bidderName, Long listingId,
                 BigDecimal amount, BigDecimal maxAmount = null) {
        // One bid at a time per bidder: two bids sent together on two
        // auctions would each see the whole balance as free. Taken before the
        // ban check so a bid either lands before a ban (which then withdraws
        // it) or is refused by it.
        steamUserRepository.findByIdForUpdate(bidderUserId)
        banGuard.assertNotBanned(bidderUserId)
        bidderName = textSanitizer.cleanShort(bidderName)
        if (amount == null || amount <= BigDecimal.ZERO) {
            throw new BadRequestException("INVALID_BID", "Bid amount must be positive")
        }
        // Normalize money inputs to 2dp (HALF_UP) up front — every other money
        // path does this (OfferService, WalletController). Without it a client
        // could POST sub-cent precision (e.g. 20.049) to nominally clear the
        // min-increment / out-rank a 2dp bid while the value persists rounded
        // to the same cent — a fairness gap. Rounding before all comparisons
        // makes the increment check, soft-close, and the eventual debit agree.
        amount = amount.setScale(2, java.math.RoundingMode.HALF_UP)
        if (maxAmount != null) maxAmount = maxAmount.setScale(2, java.math.RoundingMode.HALF_UP)
        // Auto-bid ceiling sanity. `PlaceBidRequest` bounds maxAmount above
        // ($100k) but not below — a negative or sub-`amount` cap is
        // contradictory (an auto-raise ceiling beneath your own bid can
        // never fire) and would otherwise persist as confusing dead data
        // on the Bid row. A cap that simply equals `amount` is fine — it's
        // just a plain manual bid, handled by the `> amount` AUTO test
        // below — so only reject a cap STRICTLY below the bid.
        if (maxAmount != null && maxAmount < amount) {
            throw new BadRequestException("INVALID_MAX_BID",
                "Auto-bid cap must be at least your bid amount")
        }
        def listing = listingRepository.findById(listingId)
            .orElseThrow { new NotFoundException("Listing", listingId) }
        if (listing.status != 'ACTIVE') {
            throw new BadRequestException("NOT_ACTIVE", "Listing is not active")
        }
        // Hidden auctions are invisible to the grid but the listing id
        // is stable. Reject bids on hidden rows so a cached client or a
        // crafted /api/bids POST can't inflate an auction the seller
        // has pulled off-market. Mirrors the same guard added to
        // PurchaseService.buy + OfferService.makeOffer in batch 308.
        if (Boolean.TRUE.equals(listing.hidden)) {
            throw new BadRequestException("NOT_ACTIVE", "Listing is not active")
        }
        if (listing.listingType != 'AUCTION') {
            throw new BadRequestException("NOT_AUCTION", "Listing is not an auction")
        }
        // Snapshot `now` ONCE for the whole placeBid call (batch fix). The
        // entry-time expiry guard and the soft-close block below used to
        // each take their own System.currentTimeMillis() reading. A bid
        // that passed the guard with only a few ms of slack
        // (`expiresAt - now1 == 2ms`) could see wall-clock advance past
        // `expiresAt` during the wallet/solvency DB lookups between the two
        // points — the soft-close's `timeLeft >= 0` gate then evaluated
        // false and the auction was NOT extended for a bid that legitimately
        // landed before close. The next sweep tick (≤30s) closed it
        // immediately, defeating anti-snipe for that bidder.
        long nowMs = System.currentTimeMillis()
        if (listing.expiresAt != null && nowMs > listing.expiresAt) {
            throw new BadRequestException("EXPIRED", "Auction has ended")
        }
        if (listing.sellerUserId != null && listing.sellerUserId == bidderUserId) {
            throw new ForbiddenException("Cannot bid on your own auction")
        }
        // Same buyer-trade-URL gate as PurchaseService + OfferService — when
        // an auction settles the winner's bid is auto-debited via the usual
        // P2P escrow flow; the seller needs the winner's Steam trade URL to
        // send the item. Enforce at bid time so the bidder fixes profile
        // now rather than winning an auction they can't receive. System
        // auctions (no sellerUserId) skip this — they resolve in-platform.
        if (listing.sellerUserId != null) {
            def traderOpt = steamUserRepository?.findById(bidderUserId)
            def trader = traderOpt != null ? traderOpt.orElse(null) : null
            if (trader != null && !trader.tradeUrl?.trim()) {
                throw new BadRequestException("TRADE_URL_MISSING",
                    "Set your Steam trade URL in Profile before bidding — the seller needs it to send the item if you win.")
            }
        }
        // Solvency check at bid time — close a grief loophole where a user
        // with $0 balance could spam high bids to scare real buyers away,
        // then lose the auction silently at settle-time. We don't lock the
        // funds (that would block cross-auction bidding), just verify the
        // bidder CURRENTLY has enough to honor the bid (or their auto-bid
        // ceiling if one is set). Settle-time still does its own balance
        // check as a belt-and-braces second pass.
        def bidderOpt = steamUserRepository.findById(bidderUserId)
        def bidderUser = (bidderOpt != null) ? bidderOpt.orElse(null) : null
        if (bidderUser != null && bidderUser.steamId64 != null) {
            def bidderWallet = walletRepository.findByUsername("steam_${bidderUser.steamId64}")
            if (bidderWallet != null) {
                // Wallet freeze gate (batch 510). Rejects at bid time so
                // a frozen bidder doesn't win an auction they can't pay
                // for. Bid-time is the FIRST line of defence — settle()
                // also re-checks frozen/disputed at settle-time as a
                // belt-and-braces second pass, since the freeze may land
                // between bid-time and settle-time. (Settle does its own
                // wallet debit and never calls PurchaseService.buy, so
                // the buy-path freeze gate doesn't apply to auction wins.)
                if (Boolean.TRUE.equals(bidderWallet.frozen)) {
                    throw new BadRequestException("WALLET_FROZEN",
                        "Your wallet is frozen by staff" +
                            (bidderWallet.frozenReason ? ": ${bidderWallet.frozenReason}" : '') +
                            ". Open a support ticket to resolve.")
                }
                // Dispute-hold fail-early (batch 511). Same rationale as
                // the wallet freeze check — an auction win that fails at
                // settle-time orphans the auction. Refuse the bid
                // upfront so the bidder knows to resolve the dispute
                // first.
                if (transactionRepository != null) {
                    long disputed = transactionRepository.countActiveDisputedDeposits(bidderWallet.id)
                    if (disputed > 0L) {
                        throw new BadRequestException("PURCHASE_DISPUTE_HOLD",
                            "Bidding is paused while you have ${disputed} unresolved deposit " +
                            "dispute${disputed == 1 ? '' : 's'} on file.")
                    }
                }
                // Trade Protection claim hold (see PurchaseService.buy).
                if ((tradeProtectionRepository?.countClaimedOnDisputedTrades(bidderUserId) ?: 0L) > 0L) {
                    throw new BadRequestException("PURCHASE_CLAIM_HOLD",
                        "Bidding is paused while a protection claim of yours is waiting for support to resolve it.")
                }
                def requiredBalance = (maxAmount != null && maxAmount > amount) ? maxAmount : amount
                def committed = auctionFundsService?.committed(bidderUserId, listingId) ?: BigDecimal.ZERO
                if (committed > BigDecimal.ZERO && bidderWallet.balance != null
                        && bidderWallet.balance >= requiredBalance
                        && bidderWallet.balance - committed < requiredBalance) {
                    throw new BadRequestException("INSUFFICIENT_BALANCE",
                        "You need ${MoneyText.usd(requiredBalance)} for this bid, but ${MoneyText.usd(committed.min(bidderWallet.balance))} " +
                        "of your ${MoneyText.usd(bidderWallet.balance)} is backing auctions you're winning. " +
                        "Deposit more or bid lower.")
                }
                if (bidderWallet.balance == null || bidderWallet.balance < requiredBalance) {
                    throw new BadRequestException("INSUFFICIENT_BALANCE",
                        "You need at least ${MoneyText.usd(requiredBalance)} in your wallet to place this bid — " +
                        "deposit first. Your current balance: ${MoneyText.usd(bidderWallet.balance ?: BigDecimal.ZERO)}")
                }
                auctionFundsService?.claimForBid(bidderWallet)
            }
        }
        // First bid floor = listing.price (matches starting price exactly).
        // Every subsequent bid must clear the current top bid by at least
        // one INCREMENT ($0.05) — without that, a new bid equal to the
        // current top silently displaces the real high bidder, since
        // `placeBid` overwrites `currentBidderId` on every save.
        BigDecimal minRequired
        if (listing.currentBid == null) {
            minRequired = listing.price
            if (amount < minRequired) {
                throw new BadRequestException("BID_TOO_LOW",
                    "Bid must be at least ${MoneyText.usd(minRequired)}")
            }
        } else {
            BigDecimal inc = incrementFor(listing.currentBid)
            minRequired = listing.currentBid + inc
            // Auto-bids stop a cent under an open Buy Now price, so the next
            // step can land on it: no bid is left to make, only Buy Now.
            if (listing.buyNowPrice != null && listing.currentBid < listing.buyNowPrice &&
                    minRequired >= listing.buyNowPrice) {
                throw new BadRequestException("BID_ABOVE_BUY_NOW",
                    "The next bid would reach the Buy Now price. Use Buy Now for ${MoneyText.usd(listing.buyNowPrice)} instead.")
            }
            if (amount < minRequired) {
                throw new BadRequestException("BID_TOO_LOW",
                    "Bid must be at least ${MoneyText.usd(minRequired)} " +
                    "(current bid + ${MoneyText.usd(inc)} increment)")
            }
        }
        // Buy Now is still on offer, so a bid at or above it can only cost
        // the bidder more than buying outright. The "+$5" quick chip on a
        // $2.50 auction with a $5 Buy Now placed exactly that bid.
        if (listing.buyNowPrice != null && listing.buyNowPrice > BigDecimal.ZERO &&
                (listing.currentBid == null || listing.currentBid < listing.buyNowPrice) &&
                amount >= listing.buyNowPrice) {
            throw new BadRequestException("BID_ABOVE_BUY_NOW",
                "You can Buy Now for ${MoneyText.usd(listing.buyNowPrice)}. Bid less than that, or use Buy Now.")
        }

        maxAmount = capForNewBid(listing, bidderUserId, amount, maxAmount)

        def kind = (maxAmount != null && maxAmount > amount) ? 'AUTO' : 'MANUAL'

        // Outbid the previous top bidder (if any). Look up their
        // most-recent bid on this listing so we can decide whether an
        // auto-bid bot re-raise should fire before we write out the
        // outbid notification.
        def previousTopId = listing.currentBidderId
        def previousAmount = listing.currentBid
        Bid previousTopBid = null
        if (previousTopId != null && previousTopId != bidderUserId) {
            previousTopBid = bidRepository.findByListing(listingId)
                // A bid withdrawn by a ban stays in the history with its cap:
                // it must not raise the bids they place once unbanned.
                .find { it.bidderUserId == previousTopId && it.status != 'CANCELLED' }
        }
        // Tracks the row that should read WINNING when control reaches
        // the final fall-through return. Starts as the bid we are about
        // to save; Branch B (the new bidder's own auto-raise) reassigns
        // it to the higher bot-placed row so only the newest WINNING row
        // survives the OUTBID demotion below.
        Bid winningRow = null

        def bid = new Bid(
            listingId:     listingId,
            bidderUserId:  bidderUserId,
            bidderName:    bidderName,
            amount:        amount,
            maxAmount:     maxAmount,
            kind:          kind,
            status:        'WINNING'
        )
        bidRepository.save(bid)
        winningRow = bid

        listing.currentBid        = amount
        listing.currentBidderId   = bidderUserId
        listing.currentBidderName = bidderName
        listing.bidCount          = (listing.bidCount ?: 0) + 1
        // Soft close — anti-sniping. A bid that lands inside the final
        // SNIPE_WINDOW_MS window extends the auction by SNIPE_EXTEND_MS so
        // every competing bidder gets a fair chance to react. Without this
        // the auction collapsed into a latency race in the final seconds,
        // a known failure mode on eBay-style marketplaces. We never shorten
        // the auction, only extend it.
        //
        // `timeLeft >= 0` (not `> 0`) — covers the boundary race where a
        // bid lands AT `expiresAt` exactly. The expiry guard above uses
        // `now > expiresAt`, so a bid at `now == expiresAt` is accepted;
        // without `>= 0` here the auction would not extend and the next
        // sweeper tick would close it immediately, defeating the
        // anti-sniping intent for the exact-boundary case.
        if (listing.expiresAt != null) {
            // Reuse the entry-guard `nowMs` snapshot — see comment on the
            // expiry guard above. A fresh System.currentTimeMillis() here
            // races with intervening DB work and can flip `timeLeft` negative
            // for a bid the entry guard already accepted, silently skipping
            // the extension.
            def timeLeft = listing.expiresAt - nowMs
            if (timeLeft >= 0 && timeLeft <= SNIPE_WINDOW_MS) {
                // Hard cap on extension count. See MAX_SOFT_CLOSE_EXTENSIONS
                // for the threat model — without this a griefer with a
                // funded wallet can keep an auction open for days at $0
                // actual cost by spamming sub-cent bids inside the
                // anti-snipe window. After the cap is reached, the bid is
                // STILL accepted (so a legit late bidder isn't silently
                // dropped) — only the expiresAt push-out stops firing, and
                // the next sweeper tick closes the auction normally. Null-
                // coalesce for legacy rows added before the column existed.
                int extensions = listing.softCloseExtensions ?: 0
                if (extensions >= MAX_SOFT_CLOSE_EXTENSIONS) {
                    log.info("Auction ${listingId} soft-close cap reached " +
                        "(${extensions}/${MAX_SOFT_CLOSE_EXTENSIONS}) — bid from " +
                        "${bidderUserId} accepted but no further extension")
                } else {
                    def newExpiresAt = nowMs + SNIPE_EXTEND_MS
                    if (newExpiresAt > listing.expiresAt) {
                        listing.expiresAt = newExpiresAt
                        listing.softCloseExtensions = extensions + 1
                        log.info("Auction ${listingId} soft-closed — extended to +${SNIPE_EXTEND_MS}ms by bid from ${bidderUserId} " +
                            "(extension ${listing.softCloseExtensions}/${MAX_SOFT_CLOSE_EXTENSIONS})")
                    }
                }
            }
        }
        listingRepository.save(listing)

        if (previousTopId != null && previousTopId != bidderUserId) {
            // Auto-bid bot resolution. eBay-style: each bidder has an
            // "effective max" (maxAmount if AUTO, otherwise their amount).
            // The winner is whoever has the higher max; the winning price
            // is one increment above the loser's max. Handles all four
            // cases in one pass:
            //   A AUTO, B AUTO  — higher cap wins at loser_cap + INC
            //   A AUTO, B MANUAL — if A_cap > B_amount, A bot-raises to
            //                      B_amount + INC and B is outbid
            //   A MANUAL, B AUTO — if B_cap > A_amount (which it must be
            //                      since amount >= A_amount + INC), B
            //                      auto-raises to A_amount + INC (no-op,
            //                      already landed above the floor)
            //   A MANUAL, B MANUAL — no bot fires, B wins at amount
            def aMax = (previousTopBid?.kind == 'AUTO' && previousTopBid?.kind == 'AUTO')
                ? previousTopBid.maxAmount
                : (previousAmount ?: BigDecimal.ZERO)
            def bMax = (maxAmount != null && maxAmount > amount) ? maxAmount : amount
            // While Buy Now is open nobody has to pay it by bidding, so a cap
            // at or above it counts as one cent under it. Two such caps tie
            // there and the earlier bidder leads. placeBid already refused an
            // `amount` that reaches an open Buy Now price.
            boolean buyNowOpen = listing.buyNowPrice != null && listing.buyNowPrice > amount
            if (buyNowOpen) {
                BigDecimal ceiling = listing.buyNowPrice - new BigDecimal("0.01")
                aMax = aMax.min(ceiling)
                bMax = bMax.min(ceiling)
            }

            // `>=` not `>`: on an exact max-cap tie the EARLIER bidder (A,
            // the standing top bid) keeps the lead. eBay / CSFloat
            // convention — whoever set the max first wins a dead heat,
            // so a latecomer can't snipe a tie by bidding the same cap a
            // moment later. With `>`, neither branch fired on a tie and
            // B silently kept the listing at their submitted `amount`.
            if (aMax >= bMax) {
                // Previous top wins via bot re-raise. Settle at one increment
                // above B's cap, capped at A's own max. On a tie this resolves
                // to `aMax` itself (raised would exceed aMax and gets clamped).
                // The step scales with B's cap — the amount being raised over.
                def raised = (bMax + incrementFor(bMax))
                if (raised > aMax) raised = aMax
                // Solvency re-check for the bot re-raise (batch 330). The
                // bid-time solvency check covered A's original bid, but A's
                // wallet can drop between their first AUTO bid and B's
                // outbid (e.g. A bought something else). If A can't cover
                // the raised amount right now, skip the bot re-raise — B
                // wins at their submitted amount. Without this guard the
                // auction re-settles at A's raised price and collapses at
                // settle-time (the winner can't pay → item returns to the
                // seller and B, who COULD pay, loses too).
                if (previousTopId != null) {
                    def prevOpt = steamUserRepository.findById(previousTopId)
                    def prevUser = (prevOpt != null) ? prevOpt.orElse(null) : null
                    def prevWallet = (prevUser?.steamId64 != null)
                        ? walletRepository.findByUsername("steam_${prevUser.steamId64}")
                        : null
                    // The holds placeBid refuses a bid for: a wallet settle()
                    // won't charge must not outbid someone who can pay.
                    List<String> hold = null
                    try {
                        if ((tradeProtectionRepository?.countClaimedOnDisputedTrades(previousTopId) ?: 0L) > 0L) {
                            hold = ['claim under review', 'a protection claim of yours is waiting for support']
                        } else if (Boolean.TRUE.equals(prevWallet?.frozen)) {
                            hold = ['wallet frozen', 'your wallet is frozen by staff']
                        } else if (prevWallet != null && (transactionRepository?.countActiveDisputedDeposits(prevWallet.id) ?: 0L) > 0L) {
                            hold = ['deposit dispute', 'you have an unresolved deposit dispute']
                        }
                    } catch (Exception ignore) { /* never block a bid on the count probe */ }
                    if (hold != null) {
                        log.info("Auto-bid skipped for ${previousTopId} on listing ${listingId}: ${hold[0]}")
                        try {
                            notificationService.push(previousTopId, 'AUCTION_OUTBID',
                                "Auto-bid paused — ${hold[0]}".toString(),
                                "You were outbid on ${listing.item?.name ?: 'an auction'} and your auto-bid couldn't fire while ${hold[1]}.".toString(),
                                listingId,
                                listing.item?.id != null ? "/item/${listing.item.id}?listing=${listingId}" : null)
                        } catch (Exception e) {
                            log.warn("Auto-bid hold notification failed for ${previousTopId}: ${e.message}")
                        }
                        emailOutbid(previousTopId, listing, previousTopBid?.kind == 'AUTO')
                        markOthersOutbid(listingId, bid)
                        publishBidEvent(listing, 'bid')
                        return bid
                    }
                    if (prevWallet != null && (prevWallet.balance == null || prevWallet.balance - (auctionFundsService?.committed(previousTopId, listingId) ?: BigDecimal.ZERO) < raised)) {
                        log.info("Auto-bid skipped for ${previousTopId} on listing ${listingId}: balance ${prevWallet?.balance} < raise \$${raised}")
                        try {
                            notificationService.push(previousTopId, 'AUCTION_OUTBID',
                                "Auto-bid skipped — balance too low",
                                "You were outbid on ${listing.item?.name ?: 'an auction'} and your auto-bid cap (${MoneyText.usd(previousTopBid?.maxAmount ?: BigDecimal.ZERO)}) couldn't fire because your wallet balance dropped below the next required bid (${MoneyText.usd(raised)}). Top up to keep bidding.",
                                listingId,
                                listing.item?.id != null ? "/item/${listing.item.id}?listing=${listingId}" : null)
                        } catch (Exception e) {
                            log.warn("Auto-bid skip notification failed for ${previousTopId}: ${e.message}")
                        }
                        emailOutbid(previousTopId, listing, previousTopBid?.kind == 'AUTO')
                        // Bot re-raise skipped — B's manual bid stands as
                        // the winner. Demote the prior leader (and any
                        // other still-live rows) to OUTBID so only B's
                        // new bid reads WINNING.
                        markOthersOutbid(listingId, bid)
                        publishBidEvent(listing, 'bid')
                        return bid
                    }
                }
                def botBid = new Bid(
                    listingId:     listingId,
                    bidderUserId:  previousTopId,
                    bidderName:    previousTopBid.bidderName,
                    amount:        raised,
                    maxAmount:     previousTopBid.maxAmount,
                    kind:          'AUTO',
                    status:        'WINNING'
                )
                bidRepository.save(botBid)
                listing.currentBid        = raised
                listing.currentBidderId   = previousTopId
                listing.currentBidderName = previousTopBid.bidderName
                listing.bidCount          = (listing.bidCount ?: 0) + 1
                listingRepository.save(listing)
                try {
                    notificationService.push(
                        bidderUserId,
                        'AUCTION_OUTBID',
                        "Outbid on ${listing.item?.name} by auto-bid",
                        bMax >= raised
                            ? "Another bidder's auto-bid goes just as high as yours and was there first, so it leads at ${MoneyText.usd(raised)}.".toString()
                            : "Another bidder's auto-bid raised to ${MoneyText.usd(raised)} to stay in front.".toString(),
                        listingId,
                        listing.item?.id != null ? "/item/${listing.item.id}?listing=${listingId}" : null
                    )
                } catch (Exception e) {
                    log.warn("Auto-bid outbid push failed for user ${bidderUserId}: ${e.message}")
                }
                log.info("Auto-bid: ${previousTopId} raised to \$${raised} (cap \$${previousTopBid.maxAmount}) on listing ${listingId}")
                // The bot's re-raise row is the new top bid. Demote every
                // other still-live row — B's just-placed bid AND the
                // previous top's own older WINNING row — to OUTBID so the
                // re-raise is the sole WINNING bid.
                markOthersOutbid(listingId, botBid)
                publishBidEvent(listing, 'bid')
                // Answer with the caller's own bid, now OUTBID. Returning the
                // re-raise row told the bidder they were WINNING (and showed
                // them the other bidder's amount) while they had just lost.
                bid.status = 'OUTBID'
                bid.tied = bMax >= raised
                return bid
            } else if (bMax > aMax && bMax > amount) {
                // New bidder's auto-cap beats the previous top's max. Bot
                // raises B on their own behalf to (aMax + INC) capped at bMax.
                // Only fires when B actually needs a raise beyond their
                // submitted amount — if B placed >= aMax already, their
                // original bid stands and we fall through to the plain
                // outbid notification below. Step scales with A's cap.
                def raised = (aMax + incrementFor(aMax))
                if (raised > bMax) raised = bMax
                if (raised > amount) {
                    // Save a second bid from B at the higher level so
                    // the history reflects the resolved win price.
                    def botBid = new Bid(
                        listingId:     listingId,
                        bidderUserId:  bidderUserId,
                        bidderName:    bidderName,
                        amount:        raised,
                        maxAmount:     maxAmount,
                        kind:          'AUTO',
                        status:        'WINNING'
                    )
                    bidRepository.save(botBid)
                    // B's own auto-raise row is now the live top bid —
                    // B's original lower row must be demoted alongside
                    // every rival row when we reach the fall-through.
                    winningRow = botBid
                    listing.currentBid        = raised
                    listing.bidCount          = (listing.bidCount ?: 0) + 1
                    listingRepository.save(listing)
                    log.info("Auto-bid: new bidder ${bidderUserId} raised to \$${raised} (cap \$${bMax}) on listing ${listingId}")
                }
                // A still gets the normal outbid ping — they lost cleanly.
            }
            notificationService.push(
                previousTopId,
                'AUCTION_OUTBID',
                "You were outbid on ${listing.item?.name}",
                "New top bid: ${MoneyText.usd(listing.currentBid)}",
                listingId,
                // ?listing= picks this auction when the item has several.
                listing.item?.id != null ? "/item/${listing.item.id}?listing=${listingId}" : null
            )
            emailOutbid(previousTopId, listing, previousTopBid?.kind == 'AUTO')
        }

        // Demote every other still-live bid on the listing to OUTBID so
        // only `winningRow` reads WINNING. Covers all paths that reach
        // here: a plain manual outbid (the prior leader's row flips), the
        // new bidder's own auto-raise (their older row flips), and a
        // self-raise where the bidder already led the auction (their
        // previous WINNING rows flip). Previously nothing demoted prior
        // rows, so OUTBID was never written and history showed every
        // bidder as WINNING forever.
        markOthersOutbid(listingId, winningRow)
        publishBidEvent(listing, 'bid')
        // Return `winningRow`, not the bare `bid`. When Branch B fired —
        // the new bidder's own auto-cap out-raised the prior top, so the
        // bot saved a SECOND higher row on their behalf — `winningRow` is
        // that bot row and `bid` (their original submitted row) was just
        // demoted to OUTBID by `markOthersOutbid` above. Returning `bid`
        // there handed the caller a row reading `status: OUTBID` even
        // though the bidder is in fact winning, so the API told a winning
        // auto-bidder "you were outbid". `winningRow` is always the row
        // that actually reads WINNING (it equals `bid` on every other
        // path), mirroring Branch A which already returns its bot row.
        winningRow
    }

    private void emailOutbid(Long prevId, Listing listing, boolean hadAutoBid) {
        // Email the displaced bidder — the notification bell may go
        // unchecked for hours; by the time they see it the auction
        // might be over. Gated on emailVerified, silent-fail.
        // Deferred to afterCommit: markOthersOutbid (AFTER this)
        // and the tx commit can still roll the new bid back; a synchronous
        // send would tell the prior leader they were outbid by a bid that
        // never durably landed. Inline fallback preserves the no-tx test
        // path. (audit P3)
        // listing.currentBid, not `amount`: the new bidder's own auto-raise
        // can have lifted the price above what they submitted.
        final BigDecimal newTop = listing.currentBid
        final String itemNameOb = listing.item?.name
        final String itemUrlOb = listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}".toString() : null
        def sendOutbid = {
            try {
                def prev = steamUserRepository.findById(prevId).orElse(null)
                if (emailService != null && emailService.canSendTo(prev, 'AUCTIONS')) {
                    emailService.sendAuctionOutbid(prev.email, prev.displayName,
                        itemNameOb, newTop, itemUrlOb, hadAutoBid)
                }
            } catch (Exception e) {
                log.warn("Outbid email failed for user ${prevId}: ${e.message}")
            }
        }
        if (org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
            org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                new org.springframework.transaction.support.TransactionSynchronization() {
                    @Override void afterCommit() { sendOutbid() }
                })
        } else {
            sendOutbid()
        }
    }

    /** Server-side cap on the public bid-history payload. A hot auction
     *  can attract hundreds of bid rows (snipe-bot territory — the
     *  BidRepository docs flag this directly). The unbounded variant
     *  hydrated every row on every call to the unauthenticated
     *  /api/bids/listing/{id} endpoint, so a power-bidder auction OR a
     *  hostile caller hammering the endpoint forced the DB to ship the
     *  full set repeatedly. The UI only renders the top-N anyway. 200
     *  is generous (matches the watchlist hard cap; covers any
     *  realistic auction's bid count) while bounding the worst-case. */
    static final int HISTORY_PAGE_SIZE = 200

    /** {@link #withdrawBidsOf} once the caller's transaction (a ban) has
     *  committed, or right away outside one. Best-effort: settle() still
     *  refuses a banned winner. */
    void withdrawBidsAfterCommit(Long userId) {
        Closure work = {
            try {
                runInIsolatedTx { withdrawBidsOf(userId) }
            } catch (Exception e) {
                log.warn("Bid withdrawal failed for user ${userId}: ${e.message}")
            }
        }
        if (transactionManager != null &&
                org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
            org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                new org.springframework.transaction.support.TransactionSynchronization() {
                    @Override void afterCommit() { work() }
                })
        } else {
            work()
        }
    }

    /** Take a banned or deleted user's bids out of every running auction.
     *  Where they led, the best remaining bid leads again at its own amount;
     *  with none left the auction is back at its starting price. */
    private void withdrawBidsOf(Long userId) {
        def live = bidRepository.findLiveBidsForUser(userId) ?: []
        live*.listingId.unique().each { lid ->
            def listing = listingRepository.findById(lid).orElse(null)
            if (listing == null || listing.status != 'ACTIVE') return
            def rows = bidRepository.findByListing(lid) ?: []
            def theirs = rows.findAll { it.bidderUserId == userId && it.status in ['WINNING', 'OUTBID'] }
            theirs.each { it.status = 'CANCELLED' }
            bidRepository.saveAll(theirs)
            def rest = rows.findAll {
                it.bidderUserId != userId && it.status in ['WINNING', 'OUTBID'] && !banGuard.isBanned(it.bidderUserId)
            }
            listing.bidCount = rest.size()
            if (listing.currentBidderId != userId) {
                listingRepository.save(listing)
                return
            }
            def top = rest.isEmpty() ? null : rest.first()   // amount DESC, earliest first
            listing.currentBid        = top?.amount
            listing.currentBidderId   = top?.bidderUserId
            listing.currentBidderName = top?.bidderName
            BigDecimal oldCap = null
            if (top != null) {
                // They were told their cap stopped when they were outbid, and
                // may have promised that money elsewhere since.
                def capped = rest.findAll { it.bidderUserId == top.bidderUserId && (it.maxAmount != null || it.kind == 'AUTO') }
                oldCap = capped*.maxAmount.findAll { it != null && it > top.amount }.max()
                capped.each { it.maxAmount = null; it.kind = 'MANUAL' }
                top.status = 'WINNING'
                bidRepository.saveAll((capped + [top]).unique())
            }
            listingRepository.save(listing)
            publishBidEvent(listing, 'bid')
            if (top != null) {
                String capNote = oldCap != null
                    ? " Your ${MoneyText.usd(oldCap)} auto-bid cap stopped when you were outbid and is not back on." : ''
                emailLeadingAgain(listing, top, capNote)
                notificationService.push(top.bidderUserId, 'AUCTION_LEADING',
                    "You're the top bidder again · ${listing.item?.name ?: 'an auction'}",
                    "A higher bid was withdrawn. Your ${MoneyText.usd(top.amount)} bid now leads.${capNote}".toString(),
                    lid, listing.item?.id != null ? "/item/${listing.item.id}?listing=${lid}" : null)
            }
        }
    }

    private void emailLeadingAgain(Listing listing, Bid top, String capNote) {
        if (emailService == null) return
        Long userId = top.bidderUserId
        BigDecimal amount = top.amount
        String itemName = listing.item?.name
        String url = listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}".toString() : null
        onceCommitted({
            try {
                def user = steamUserRepository.findById(userId)?.orElse(null)
                if (emailService.canSendTo(user, 'AUCTIONS')) {
                    emailService.sendAuctionLeadingAgain(user.email, user.displayName, itemName, amount, capNote.trim(), url)
                }
            } catch (Exception e) {
                log.warn("Leading-again email failed for user ${userId}: ${e.message}")
            }
        } as Runnable)
    }

    /**
     * Public bid history for a listing. A viewer sees their own rows as they
     * are; every other bidder is "Bidder #1", "Bidder #2", … with no user id
     * and no auto-bid cap, whoever is asking (a stranger, a rival bidder or
     * the seller). Real names here let anyone who placed one small bid, or a
     * seller looking for someone to shill against, read who was winning. The
     * Hibernate-managed entities are never mutated: these are detached copies.
     *
     * Capped at HISTORY_PAGE_SIZE via the paged repository variant — the
     * unbounded findByListing call could ship hundreds of rows per
     * request on a hot auction, and the endpoint is unauthenticated.
     *
     * A hidden or not yet live listing answers like one without bids, except
     * to its seller, its bidders and buyer, and staff.
     */
    List<Bid> historyFor(Long listingId, Long viewerUserId = null) {
        def listing = listingRepository.findById(listingId)?.orElse(null)
        if (com.sboxmarket.util.ListingSight.offMarket(listing) && (viewerUserId == null ||
                !(viewerUserId in [listing.sellerUserId, listing.buyerUserId] ||
                  bidRepository.existsByListingIdAndBidderUserId(listingId, viewerUserId) ||
                  adminAuthorization?.isStaff(viewerUserId)))) return []
        def all = bidRepository.findByListing(listingId,
            org.springframework.data.domain.PageRequest.of(0, HISTORY_PAGE_SIZE))
        // Numbered by first bid, the viewer included, so a number stays with
        // one person as the lead changes and is the same on every page.
        List<Long> order = bidRepository.findBiddersByFirstBid(listingId) ?: []
        order = (order + all.sort(false) { it.id }*.bidderUserId).unique()
        markFailedBids(listing, all)
        all.collect { b ->
            if (b.bidderUserId != null && b.bidderUserId == viewerUserId) return b
            def handle = "Bidder #${order.indexOf(b.bidderUserId) + 1}".toString()
            new Bid(
                id:           b.id,
                listingId:    b.listingId,
                bidderUserId: null,
                bidderName:   handle,
                amount:       b.amount,
                maxAmount:    null,
                kind:         b.kind,
                status:       b.status,
                createdAt:    b.createdAt,
                mark:         b.mark
            )
        }
    }

    /** Which rows of the bid list did not count in the end. Read off the
     *  statuses settle() and withdrawBidsOf() leave behind. */
    private static void markFailedBids(Listing listing, List<Bid> rows) {
        if (listing == null || rows.isEmpty()) return
        def won = rows.find { it.status == 'WON' }
        // With no winner, only the top bid was tried and failed for certain.
        def lost = rows.findAll { it.status == 'LOST' }
        def failed = won != null ? lost.findAll { it.amount > won.amount } : lost.take(1)
        failed.each { it.mark = 'UNPAID' }
        // A cancelled auction cancels every bid but keeps its last price; the
        // winner's own older bids read CANCELLED too.
        if (listing.currentBid != null && rows.every { it.status == 'CANCELLED' }) return
        rows.findAll { it.status == 'CANCELLED' && it.bidderUserId != won?.bidderUserId }
            .each { it.mark = 'WITHDRAWN' }
    }

    List<Bid> autoBidsForUser(Long userId) {
        bidRepository.findActiveAutoBidsForUser(userId)
    }

    /** All live (WINNING + OUTBID) bids for a user — drives the "Active Bids"
     *  profile tab so users can see every auction they're still in without
     *  having to remember each listing id. Enriches each row with itemId +
     *  itemName so the UI can render "Wizard Hat" with a deep link instead
     *  of a bare "Listing #N". Bulk-fetches the listings in one query to
     *  avoid N+1 when the user has many active bids. */
    List<Bid> liveBidsForUser(Long userId) {
        def bids = onePerAuction(bidRepository.findLiveBidsForUser(userId), 'WINNING')
        decorateWithListing(bids)
    }

    /** One row per auction for the My Bids tabs. Raising your own bid
     *  (or an auto-bid re-raise) flips your older rows to OUTBID, and
     *  settle turns them LOST or CANCELLED, so the raw rows listed a
     *  winning bidder as outbid against themself, counted one lost
     *  auction three times in the win rate, and summed every superseded
     *  amount into "lost". Keeps the `preferred`-status row, else the
     *  highest amount; order follows each auction's newest row. */
    private static List<Bid> onePerAuction(List<Bid> bids, String preferred) {
        if (bids == null || bids.isEmpty()) return bids
        def byListing = new LinkedHashMap<Long, List<Bid>>()
        bids.each { b -> byListing.computeIfAbsent(b.listingId) { new ArrayList<Bid>() }.add(b) }
        byListing.values().collect { rows ->
            rows.find { it.status == preferred } ?:
                rows.max { a, b -> (a.amount ?: BigDecimal.ZERO) <=> (b.amount ?: BigDecimal.ZERO) ?: ((a.createdAt ?: 0L) <=> (b.createdAt ?: 0L)) }
        }
    }

    /** Past bids — WON, LOST, CANCELLED. Drives Profile → Bids → Past
     *  sub-tab (batch 361). Capped at 100 most-recent so a power bidder
     *  doesn't ship thousands of rows on every tab open. Enriched with
     *  the same item fields as the live list so the UI is symmetric. */
    List<Bid> pastBidsForUser(Long userId) {
        def bids = onePerAuction(bidRepository.findPastBidsForUser(userId,
            org.springframework.data.domain.PageRequest.of(0, 100)), 'WON')
        decorateWithListing(bids)
    }

    /** Shared listing enrichment — bulk-fetches listing rows so the UI
     *  can render `itemName` + current state without an N+1 per bid. */
    private List<Bid> decorateWithListing(List<Bid> bids) {
        if (bids == null || bids.isEmpty()) return bids
        def listingIds = bids*.listingId.unique()
        def listingsById = listingRepository.findAllById(listingIds)
            .collectEntries { [(it.id): it] }
        bids.each { b ->
            def l = listingsById[b.listingId]
            if (l != null) {
                b.itemId            = l.item?.id
                b.itemName          = l.item?.name
                b.itemImageUrl      = l.item?.imageUrl
                b.listingExpiresAt  = l.expiresAt
                b.listingCurrentBid = l.currentBid
            }
        }
        bids
    }

    /**
     * Auction Buy-Now (batch 371). Closes the auction immediately at
     * `listing.buyNowPrice` and awards it to the caller. Reuses the
     * existing `settle()` path so wallet charge + SOLD transition +
     * trade-escrow open + losing-bidder notifications all go through
     * the same machinery as a timer-driven auction close.
     *
     * Existing bidders get flipped to LOST with a dedicated
     * AUCTION_LOST push explaining the buyer hit Buy Now (not an
     * outbid) so the UX makes sense.
     */
    @Transactional
    Listing buyNowAuction(Long buyerUserId, String buyerName, Long listingId) {
        banGuard.assertNotBanned(buyerUserId)
        buyerName = textSanitizer.cleanShort(buyerName)
        def listing = listingRepository.findById(listingId)
            .orElseThrow { new NotFoundException("Listing", listingId) }
        if (listing.status != 'ACTIVE') {
            throw new BadRequestException("NOT_ACTIVE", "Listing is not active")
        }
        if (Boolean.TRUE.equals(listing.hidden)) {
            throw new BadRequestException("NOT_ACTIVE", "Listing is not active")
        }
        if (listing.listingType != 'AUCTION') {
            throw new BadRequestException("NOT_AUCTION", "Listing is not an auction")
        }
        if (listing.buyNowPrice == null || listing.buyNowPrice <= BigDecimal.ZERO) {
            throw new BadRequestException("NO_BUY_NOW",
                "This auction doesn't have a Buy Now price set")
        }
        // Buy-Now ceiling can be overtaken by live bidding. SellService
        // enforces `buyNowPrice > startingPrice` at creation, but a bid
        // war can push `currentBid` to or past `buyNowPrice` over the
        // auction's life. Honouring a Buy-Now at that point would settle
        // BELOW the standing top bid — robbing the seller and the honest
        // high bidder. CSFloat hides the Buy-Now button once bids reach
        // it; we reject server-side as defence-in-depth. The buyer should
        // just outbid normally.
        if (listing.currentBid != null && listing.currentBid >= listing.buyNowPrice) {
            throw new BadRequestException("BUY_NOW_UNAVAILABLE",
                "Bidding has reached the Buy Now price — place a higher bid instead.")
        }
        if (listing.expiresAt != null && System.currentTimeMillis() > listing.expiresAt) {
            throw new BadRequestException("EXPIRED", "Auction has already ended")
        }
        if (listing.sellerUserId != null && listing.sellerUserId == buyerUserId) {
            throw new ForbiddenException("You can't Buy Now your own auction")
        }
        // Bot-held skin gone from the bot: same answer as a closed auction,
        // before anything below touches the listing or the wallet. settle()
        // is told the bot was already asked.
        if (steamBotReconcileService?.skinGoneFromBot(listingId)) {
            throw new BadRequestException("NOT_ACTIVE", "Listing is not active")
        }
        // Wallet solvency + integrity gates. settle() runs its own balance
        // check as a belt-and-braces second pass, but the freeze + dispute-
        // hold gates need to fire here — settle() does NOT re-check them,
        // so without these guards a frozen wallet or a wallet with active
        // chargebacks could circumvent staff freezes / dispute holds via
        // auction Buy-Now. Mirrors the equivalent gates on placeBid
        // (batches 510 / 511) and PurchaseService.buy (batches 509 / 511).
        def buyerUser = steamUserRepository.findById(buyerUserId).orElse(null)
        if (buyerUser != null && buyerUser.steamId64 != null) {
            def buyerWallet = walletRepository.findByUsername("steam_${buyerUser.steamId64}")
            if (buyerWallet != null) {
                // Wallet freeze gate. Frozen by staff (fraud / abuse /
                // chargeback investigation) ⇒ no outflows of any kind.
                if (Boolean.TRUE.equals(buyerWallet.frozen)) {
                    throw new BadRequestException("WALLET_FROZEN",
                        "Your wallet is frozen by staff" +
                            (buyerWallet.frozenReason ? ": ${buyerWallet.frozenReason}" : '') +
                            ". Open a support ticket to resolve.")
                }
                // Active-chargeback gate. We can't tell which dollars in
                // the balance are disputed vs clean, so block every
                // outflow path until the dispute closes — same rationale
                // as PurchaseService.buy / placeBid / withdraw.
                if (transactionRepository != null) {
                    long disputed = transactionRepository.countActiveDisputedDeposits(buyerWallet.id)
                    if (disputed > 0L) {
                        throw new BadRequestException("PURCHASE_DISPUTE_HOLD",
                            "Purchases are paused while you have ${disputed} unresolved deposit " +
                            "dispute${disputed == 1 ? '' : 's'} on file.")
                    }
                }
                // Trade Protection claim hold (see PurchaseService.buy).
                if ((tradeProtectionRepository?.countClaimedOnDisputedTrades(buyerUserId) ?: 0L) > 0L) {
                    throw new BadRequestException("PURCHASE_CLAIM_HOLD",
                        "Purchases are paused while a protection claim of yours is waiting for support to resolve it.")
                }
            }
            if (buyerWallet == null || buyerWallet.balance == null ||
                    buyerWallet.balance < listing.buyNowPrice) {
                throw new BadRequestException("INSUFFICIENT_BALANCE",
                    "You need ${MoneyText.usd(listing.buyNowPrice)} in your wallet for Buy Now. " +
                    "Current balance: ${MoneyText.usd(buyerWallet?.balance ?: BigDecimal.ZERO)}")
            }
            // The bid they may already lead here with is replaced, not added.
            BigDecimal onBids = auctionFundsService?.committed(buyerUserId, listingId) ?: BigDecimal.ZERO
            if (onBids > BigDecimal.ZERO && buyerWallet.balance - onBids < listing.buyNowPrice) {
                throw new BadRequestException("INSUFFICIENT_BALANCE",
                    "You need ${MoneyText.usd(listing.buyNowPrice)} for Buy Now, but ${MoneyText.usd(onBids.min(buyerWallet.balance))} of your " +
                    "${MoneyText.usd(buyerWallet.balance)} is backing other auctions you're winning.")
            }
        }

        // Snapshot existing bidders so we can notify them post-settle.
        Long leaderBefore = listing.currentBidderId
        BigDecimal leadBefore = listing.currentBid
        def existingBids = bidRepository.findByListing(listingId)
        def losingBidders = new LinkedHashSet<Long>()
        existingBids.each { b ->
            if (b.bidderUserId != null && b.bidderUserId != buyerUserId &&
                    b.status in ['WINNING', 'OUTBID']) {
                losingBidders.add(b.bidderUserId as Long)
            }
        }
        // Flip every *losing* bidder's live bid to LOST — buy-now closes
        // the auction so nobody else wins. The buyer's OWN prior bids
        // (unlikely path, but possible if they bid earlier AND then used
        // Buy Now) are deliberately left untouched: settle()'s happy path
        // resolves the buyer's highest non-terminal row to WON, the rest
        // to OUTBID. Flipping them to LOST here would brand the buyer's
        // history as a loss on an auction they actually won.
        def buyNowRowsToSave = existingBids.findAll {
            it.bidderUserId != buyerUserId && it.status in ['WINNING', 'OUTBID']
        }
        buyNowRowsToSave.each { it.status = 'LOST' }
        if (!buyNowRowsToSave.isEmpty()) bidRepository.saveAll(buyNowRowsToSave)

        // Override the listing so settle() awards it to the buyer at
        // buyNowPrice with immediate expiry.
        listing.currentBid        = listing.buyNowPrice
        listing.currentBidderId   = buyerUserId
        listing.currentBidderName = buyerName ?: ("Buyer_" + buyerUserId)
        listing.expiresAt         = System.currentTimeMillis()
        // Bump bidCount alongside the fresh Bid row we save below. placeBid
        // increments the counter on every persisted bid (lines 298 / 404 /
        // 453); the Buy-Now path was missing the equivalent bump, so the
        // bid_rows count for the listing went N → N+1 while the
        // denormalised `bidCount` stayed at N. Every reader of bidCount
        // (cards/modals badges, /mystall CSV export, AuctionBidPlacedEvent
        // SSE fan-out, "Most Traded" aggregates) was off-by-one for the
        // rest of the listing's life.
        listing.bidCount          = (listing.bidCount ?: 0) + 1

        // Persist a Bid row at the buy-now price so the buyer's history
        // records the real settlement amount. Two bugs this closes:
        //   1) Buyer never bid: settle()'s winnersLive was empty, no WON
        //      row was ever written — the win didn't show on the buyer's
        //      Profile → Past Bids tab.
        //   2) Buyer had a prior lower bid (e.g. $25 vs buy-now $50):
        //      settle() flipped that row's `status` to WON but never
        //      touched `amount`. The bid history then read "won at $25"
        //      while the wallet was debited $50 and the trade opened at
        //      $50 — a permanent reporting mismatch on the bidder side
        //      and a $25 hole in any aggregated bid-volume metric.
        // Saving the row here lets settle's existing
        // `winnersLive.sort { amount desc }.first()` pick this row as WON
        // (it's strictly higher than any prior buyer bid — buy-now is
        // gated above on `currentBid < buyNowPrice`), with any older
        // buyer rows correctly demoting to OUTBID.
        bidRepository.save(new Bid(
            listingId:     listingId,
            bidderUserId:  buyerUserId,
            bidderName:    listing.currentBidderName,
            amount:        listing.buyNowPrice,
            kind:          'MANUAL',
            status:        'WINNING'
        ))

        settle(listing, true)

        // Notify losing bidders — distinct AUCTION_LOST body so they
        // know it was Buy Now, not being outbid by a higher manual bid.
        losingBidders.each { uid ->
            try {
                notificationService?.push(uid, 'AUCTION_LOST',
                    "Auction ended · ${listing.item?.name ?: 'item'}",
                    "Another buyer used Buy Now at ${MoneyText.usd(listing.buyNowPrice)}.",
                    listingId,
                    listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}" : null)
            } catch (Exception e) {
                log.warn("AUCTION_LOST (buy-now) push failed for user ${uid}: ${e.message}")
            }
        }
        if (leaderBefore != buyerUserId) emailLeaderClosed(listing, leaderBefore, leadBefore,
            "Another buyer used Buy Now at ${MoneyText.usd(listing.buyNowPrice)}.".toString(), false)
        publishBidEvent(listing, 'buy-now')
        listing
    }

    /**
     * Cancel the auto-raise on a single bid. We DON'T retract the bid
     * itself — the user's current winning bid stands, we just null out
     * the ceiling so the auto-bid bot stops pushing the price up on
     * their behalf. Caller must own the bid or we throw ForbiddenException.
     */
    @Transactional
    int cancelAutoBid(Long userId, Long bidId) {
        def bid = bidRepository.findById(bidId).orElseThrow { new NotFoundException("Bid", bidId) }
        if (bid.bidderUserId != userId) {
            throw new ForbiddenException("Not your bid")
        }
        // Only live bids (WINNING / OUTBID) carry an actionable auto-raise.
        // A WON / LOST / CANCELLED bid belongs to a closed auction — there's
        // no bot left to stop, so silently no-op rather than rewriting
        // terminal history. Matches the `findActiveAutoBidsForUser` filter
        // the bulk-cancel path uses.
        if (!(bid.status in ['WINNING', 'OUTBID'])) return 0
        if (bid.maxAmount == null && bid.kind != 'AUTO') return 0
        claimAuction(bid.listingId)
        bid.maxAmount = null
        bid.kind = 'MANUAL'
        bidRepository.save(bid)
        clearOtherLiveCaps(userId, bid.listingId, [bid.id] as Set)
        1
    }

    /** A rival's bid landing while a cap is cancelled read the old cap and
     *  raised with it, bringing back a cap the user was told is gone. Bids
     *  always change the listing, so changing it here too makes the second of
     *  the two fail. JPA's own exception is turned into Spring's: thrown from a
     *  service it is not translated, and reached the user as a 500. */
    private void claimAuction(Long listingId) {
        if (entityManager == null || listingId == null) return
        def listing = entityManager.find(Listing, listingId)
        if (listing != null && listing.status == 'ACTIVE') {
            try {
                entityManager.lock(listing, jakarta.persistence.LockModeType.PESSIMISTIC_FORCE_INCREMENT)
            } catch (jakarta.persistence.OptimisticLockException e) {
                throw new org.springframework.orm.ObjectOptimisticLockingFailureException(Listing, (Object) listingId, e)
            }
        }
    }

    /** The user's older live rows on the same auction can still carry a
     *  cap from before a bot re-raise or a self-raise. Left in place, the
     *  bid panel kept showing "Your auto-bid cap" after a cancel and the
     *  next self-raise carried the cancelled cap forward again. */
    private void clearOtherLiveCaps(Long userId, Long listingId, Set<Long> alreadyCleared) {
        if (listingId == null) return
        def stale = (bidRepository.findByListing(listingId) ?: []).findAll {
            it.bidderUserId == userId && !(it.id in alreadyCleared) &&
                it.status in ['WINNING', 'OUTBID'] && (it.maxAmount != null || it.kind == 'AUTO')
        }
        stale.each { b -> b.maxAmount = null; b.kind = 'MANUAL' }
        if (!stale.isEmpty()) bidRepository.saveAll(stale)
    }

    /** The cap a new bid carries. A leader raising their own bid without
     *  naming one keeps the cap they already set: a $100 cap silently shrank
     *  to the raised amount and the next bidder won just above it. A cap that
     *  is named counts as typed, also when it is lower than the old one. Only
     *  the leading row's cap is live: one that stopped when they were outbid (a
     *  frozen or empty wallet skips it) must not come back with a plain raise. */
    private BigDecimal capForNewBid(Listing listing, Long userId, BigDecimal amount, BigDecimal cap) {
        if (listing.currentBidderId == null || listing.currentBidderId != userId) return cap
        def standing = (bidRepository.findByListing(listing.id) ?: [])
            .findAll { it.bidderUserId == userId && it.status == 'WINNING' &&
                       it.kind == 'AUTO' && it.maxAmount != null }
            .collect { it.maxAmount }
            .max()
        if (standing == null) return cap
        if (cap == null) return standing > amount ? standing : null
        if (standing > cap) clearOtherLiveCaps(userId, listing.id, [] as Set)
        cap
    }

    /**
     * The leader sets, raises or lowers their auto-bid cap and nothing else:
     * the price, the bid count and the clock stay as they are. Before, a cap
     * could only come with a higher bid, so a leader raised the price against
     * himself to change it.
     */
    @Transactional
    Bid changeCap(Long userId, Long listingId, BigDecimal cap) {
        // The same lock as placeBid, so two promises never both see the whole balance.
        steamUserRepository.findByIdForUpdate(userId)
        banGuard.assertNotBanned(userId)
        cap = cap?.setScale(2, java.math.RoundingMode.HALF_UP)
        if (cap == null || cap <= BigDecimal.ZERO || cap > new BigDecimal('100000')) {
            throw new BadRequestException("INVALID_MAX_BID", "Auto-bid cap must be between \$0.01 and \$100,000")
        }
        def listing = listingRepository.findById(listingId)
            .orElseThrow { new NotFoundException("Listing", listingId) }
        if (listing.status != 'ACTIVE' || Boolean.TRUE.equals(listing.hidden)) {
            throw new BadRequestException("NOT_ACTIVE", "Listing is not active")
        }
        if (listing.listingType != 'AUCTION') {
            throw new BadRequestException("NOT_AUCTION", "Listing is not an auction")
        }
        if (listing.expiresAt != null && System.currentTimeMillis() > listing.expiresAt) {
            throw new BadRequestException("EXPIRED", "Auction has ended")
        }
        claimAuction(listingId)
        def leading = listing.currentBidderId != userId ? null : (bidRepository.findByListing(listingId) ?: [])
            .find { it.bidderUserId == userId && it.status == 'WINNING' }
        if (leading == null) {
            throw new BadRequestException("NOT_LEADING",
                "You're not the top bidder, so there is no bid to put a cap on. Place a new bid with a cap.")
        }
        if (cap <= listing.currentBid) {
            throw new BadRequestException("INVALID_MAX_BID",
                "Your auto-bid cap must be above your current bid (${MoneyText.usd(listing.currentBid)})")
        }
        // Lowering a cap promises nothing new.
        if (cap > (leading.maxAmount ?: listing.currentBid)) assertCanPromise(userId, listingId, cap)
        leading.maxAmount = cap
        leading.kind = 'AUTO'
        bidRepository.save(leading)
        clearOtherLiveCaps(userId, listingId, [leading.id] as Set)
        leading
    }

    /** placeBid's wallet checks, for a cap raised without a bid. */
    private void assertCanPromise(Long userId, Long listingId, BigDecimal cap) {
        def user = steamUserRepository.findById(userId)?.orElse(null)
        def wallet = user?.steamId64 != null ? walletRepository.findByUsername("steam_${user.steamId64}") : null
        if (wallet == null) return
        if (Boolean.TRUE.equals(wallet.frozen)) {
            throw new BadRequestException("WALLET_FROZEN",
                "Your wallet is frozen by staff. Open a support ticket to resolve.")
        }
        if ((transactionRepository?.countActiveDisputedDeposits(wallet.id) ?: 0L) > 0L) {
            throw new BadRequestException("PURCHASE_DISPUTE_HOLD",
                "Bidding is paused while you have an unresolved deposit dispute on file.")
        }
        if ((tradeProtectionRepository?.countClaimedOnDisputedTrades(userId) ?: 0L) > 0L) {
            throw new BadRequestException("PURCHASE_CLAIM_HOLD",
                "Bidding is paused while a protection claim of yours is waiting for support to resolve it.")
        }
        def balance = wallet.balance ?: BigDecimal.ZERO
        def committed = auctionFundsService?.committed(userId, listingId) ?: BigDecimal.ZERO
        if (balance - committed < cap) {
            throw new BadRequestException("INSUFFICIENT_BALANCE",
                "You need ${MoneyText.usd(cap)} in your wallet for this cap. Your balance is ${MoneyText.usd(balance)}" +
                (committed > BigDecimal.ZERO ? ", and ${MoneyText.usd(committed.min(balance))} of it is backing other auctions you're winning." : '.'))
        }
        auctionFundsService?.claimForBid(wallet)
    }

    /** Bulk cancel of every active auto-raise the user owns. Returns the
     *  number of rows touched. Used by the Profile → Auto-Bids bulk
     *  cancel button. */
    @Transactional
    int cancelAllAutoBidsForUser(Long userId) {
        def rows = bidRepository.findActiveAutoBidsForUser(userId)
        rows*.listingId.unique().sort().each { claimAuction(it) }
        rows.each { b -> b.maxAmount = null; b.kind = 'MANUAL' }
        if (!rows.isEmpty()) bidRepository.saveAll(rows)
        def ids = rows*.id as Set
        rows*.listingId.unique().each { lid -> clearOtherLiveCaps(userId, lid, ids) }
        rows.size()
    }

    /**
     * Runs every 30s and closes any auctions whose expiresAt is in the past.
     * Winning bidder's wallet is charged (if they have the funds) and the listing
     * is marked SOLD. Anyone else who had a live bid gets a LOST notification.
     *
     * Deliberately NOT @Transactional — see `runInIsolatedTx` for the
     * full rationale. The outer sweep loops over a batch; each per-listing
     * settle runs in its own REQUIRES_NEW transaction so a failure (e.g.
     * an OptimisticLockingFailureException from a last-second placeBid
     * extending expiresAt concurrently) only rolls back THAT auction's
     * settle, not every sibling auction in the same 30-second tick.
     */
    @Scheduled(fixedDelay = 30_000L)
    void sweepExpired() {
        def now = System.currentTimeMillis()
        // Indexed query — pulls only the auction rows whose expiresAt has
        // passed. Old path did `findByStatus('ACTIVE').findAll { ... }`
        // which loaded every active marketplace listing into memory on
        // every 30-second tick.
        def expired = listingRepository.findExpiredAuctions(now)
        for (Listing listing : expired) {
            try {
                runInIsolatedTx {
                    def wasActive = listing.status == 'ACTIVE'
                    settle(listing)
                    // Push the result to open auction pages, or they sit
                    // on "settling" until their next slow poll.
                    if (wasActive && listing.status != 'ACTIVE') publishBidEvent(listing, 'settled')
                }
            } catch (Exception e) {
                // Even with REQUIRES_NEW the OUTER loop runs uncatched —
                // any per-listing failure is logged here and we continue
                // to the next auction so one bad row never blocks the
                // sweep.
                log.error("Failed to settle auction ${listing.id}: ${e.message}")
            }
        }
    }

    /** Window used by the sweeper below — fire the "ending soon" nudge
     *  when an auction is at most this close to its `expiresAt`. */
    private static final long ENDING_SOON_WINDOW_MS = 10L * 60L * 1000L

    /**
     * Runs every 2 minutes and pushes one AUCTION_ENDING notification to
     * every unique bidder AND every user watching the item whenever an
     * active auction is within the 10-minute close window. A per-listing
     * `ending_soon_notified` flag on `listings` dedups across ticks so
     * bidders and watchers see the nudge at most once. Anti-snipe soft-
     * close can still extend the auction after the nudge fires — that's
     * fine: the flag stays true and later bids re-trigger no further
     * notification, which matches the "one reminder, not a barrage"
     * intent.
     */
    @Scheduled(fixedDelay = 120_000L, initialDelay = 30_000L)
    void sweepEndingSoon() {
        def now = System.currentTimeMillis()
        def cutoff = now + ENDING_SOON_WINDOW_MS
        def due = listingRepository.findEndingSoonUnnotified(now, cutoff)
        if (due.isEmpty()) return
        java.util.concurrent.atomic.AtomicInteger fired = new java.util.concurrent.atomic.AtomicInteger(0)
        for (Listing listing : due) {
            try {
                // Per-listing REQUIRES_NEW transaction — same rationale as
                // sweepExpired. Without it, a notify-then-save failure on
                // one row marked the SHARED outer tx rollback-only and the
                // `endingSoonNotified=true` flag never persisted for any
                // sibling auction in the batch — so every bidder would be
                // re-pinged on the NEXT 2-minute tick. Per-row tx isolates
                // the failure and keeps the dedup flag honest.
                runInIsolatedTx {
                    if (notifyEndingSoon(listing)) fired.incrementAndGet()
                }
            } catch (Exception e) {
                log.warn("Ending-soon notify failed for listing ${listing.id}: ${e.message}")
            }
        }
        log.info("Ending-soon fanout: scanned ${due.size()} candidate auction${due.size() == 1 ? '' : 's'}, fired ${fired.get()}")
    }

    /**
     * Notify every bidder + watcher of an auction inside the ending-soon
     * window. Returns true iff THIS pod won the multi-pod claim race AND
     * fired the fan-out; false if a sibling pod already claimed the
     * listing (the claim UPDATE returned 0) or the listing has no
     * expiresAt to nudge against.
     *
     * Multi-pod race protection (wave 124). Same shape as wave 112
     * (WatchlistAlertService.claimForFiring) and wave 120
     * (FraudAnalysisService claim-and-bail): `findEndingSoonUnnotified`
     * is read by every pod's `sweepEndingSoon` on the same 2-minute
     * heartbeat, and both pods see the SAME `endingSoonNotified=false`
     * row. Without an atomic claim each pod independently runs the full
     * fan-out (bell push + email) before either pod's
     * `endingSoonNotified=true` save lands — so every bidder + watcher
     * receives AUCTION_ENDING TWICE (and the email TWICE), making the
     * "one reminder, not a barrage" promise the in-memory dedup flag
     * was meant to guarantee a multi-pod lie.
     *
     * The conditional UPDATE in {@code claimEndingSoonNotify} flips
     * false→true and returns the affected-row count: 1 = we own the
     * fan-out, 0 = a sibling pod already claimed it and we bail before
     * any recipient lookup or push.
     */
    @Transactional
    protected boolean notifyEndingSoon(Listing listing) {
        // Guard a null expiresAt — the ending-soon math below subtracts
        // from it and would NPE. findEndingSoonUnnotified should only
        // return rows with a deadline, but a legacy/mis-tagged row with
        // no expiresAt would otherwise be rescanned every sweep forever.
        if (listing == null || listing.expiresAt == null) return false
        // Multi-pod claim. Bail before any recipient lookup / push if a
        // sibling pod already won — see method-level doc above for the
        // full rationale. Returns 0 when the listing's endingSoonNotified
        // already flipped true (sibling pod beat us) or the listing was
        // deleted between sweeper read and claim.
        int claimed = listingRepository.claimEndingSoonNotify(listing.id)
        if (claimed == 0) {
            log.debug("Ending-soon claim lost for listing ${listing.id} — sibling pod or sweep already fired")
            return false
        }
        // Bidders first (they have explicit skin-in-the-game), watchers
        // second. Dedup via a Set so a user who both bid and watched is
        // only pinged once per auction.
        def recipients = new LinkedHashSet<Long>()
        bidRepository.findByListing(listing.id)
            .collect { it.bidderUserId }
            .findAll { it != null }
            .each { recipients.add(it as Long) }
        // Watchers hear only of an auction they can see and bid on: not a
        // hidden one, not their own, not one from a seller they blocked.
        if (watchlistAlertRepository != null && listing.item?.id != null && !Boolean.TRUE.equals(listing.hidden)) {
            def blockers = (listing.sellerUserId != null ? userBlockRepository?.findBlockerIdsForBlocked(listing.sellerUserId) : null) ?: []
            watchlistAlertRepository.findActiveUserIdsForItem(listing.item.id)
                .findAll { it != null && it != listing.sellerUserId && !blockers.contains(it) }
                .each { recipients.add(it as Long) }
        }
        // Filter banned accounts — same bug class as batches 314/315.
        // A banned user who had bid pre-ban or had a watchlist alert
        // set should stop receiving AUCTION_ENDING pings since they
        // can't act on them (banGuard rejects new bids). Bulk lookup
        // is cheap: one query for all recipients, lose the banned.
        if (!recipients.isEmpty()) {
            try {
                def users = steamUserRepository.findAllById(recipients)
                def banned = users.findAll { Boolean.TRUE.equals(it.banned) }
                    .collect { it.id }
                if (!banned.isEmpty()) recipients.removeAll(banned)
            } catch (Exception e) {
                log.warn("AUCTION_ENDING banned-filter lookup failed: ${e.message}")
            }
        }
        if (!recipients.isEmpty()) {
            def itemName = listing.item?.name ?: 'an auction'
            def priceStr = listing.currentBid != null
                ? "Current bid ${MoneyText.usd(listing.currentBid)}"
                : "Starting at \$${listing.price?.toPlainString() ?: '0'}"
            def mins = Math.max(1L, (long) Math.round(
                (listing.expiresAt - System.currentTimeMillis()) / 60000.0d))
            recipients.each { uid ->
                try {
                    notificationService.push(uid, 'AUCTION_ENDING',
                        "Ending in ~${mins}m · ${itemName}",
                        priceStr, listing.id,
                        "/item/${listing.item?.id ?: ''}?listing=${listing.id}".toString())
                } catch (Exception e) {
                    log.warn("AUCTION_ENDING push failed for uid=${uid}: ${e.message}")
                }
            }
            // Email fan-out (batch 572). Bell pushes only reach users
            // actively on the site during the 10-minute window; an
            // email ping catches bidders / watchers who aren't. Gated
            // on verified email + global notification pref + AUCTIONS
            // bucket unmuted (so a heavy auction watcher can opt out
            // without losing transactional trade emails). Uses the
            // same steamUserRepository lookup the banned-filter just
            // did, but re-fetched here to pick up email/verified fields.
            if (emailService != null && steamUserRepository != null) {
                // Defer the email fan-out to afterCommit. notifyEndingSoon runs
                // in a REQUIRES_NEW tx whose commit also persists the
                // endingSoonNotified dedup claim; if that tx rolls back at commit
                // (e.g. a concurrent placeBid extending expiresAt collides on the
                // same row, as the comment at 1135-1139 anticipates), a
                // synchronously-sent email has already left, and the next sweep
                // re-fires the "Ending in ~Nm" mail to EVERY bidder + watcher.
                // afterCommit sends only once the claim is durably committed —
                // mirroring WatchlistAlertService.fireRow (the bell push above
                // already tolerates rollback because it defers). Inline fallback
                // keeps the no-tx unit-test path unchanged. (audit P2)
                final def itemUrl = listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}".toString() : null
                final BigDecimal topBid = listing.currentBid ?: listing.price ?: BigDecimal.ZERO
                final def recipientIds = recipients
                final boolean hasBids = listing.currentBid != null
                final long minsLeft = (long) mins
                final String itemNameF = itemName
                def sendEmails = {
                    try {
                        def eligible = steamUserRepository.findAllById(recipientIds)
                        eligible.each { u ->
                            try {
                                if (emailService.canSendTo(u, 'AUCTIONS')) {
                                    if (hasBids) emailService.sendAuctionEnding(u.email, u.displayName,
                                        itemNameF, topBid, minsLeft, itemUrl)
                                    else emailService.sendAuctionEnding(u.email, u.displayName,
                                        itemNameF, topBid, minsLeft, itemUrl, false)
                                }
                            } catch (Exception inner) {
                                log.warn("AUCTION_ENDING email failed for uid=${u.id}: ${inner.message}")
                            }
                        }
                    } catch (Exception outer) {
                        log.warn("AUCTION_ENDING email fan-out failed: ${outer.message}")
                    }
                }
                if (org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
                    org.springframework.transaction.support.TransactionSynchronizationManager.registerSynchronization(
                        new org.springframework.transaction.support.TransactionSynchronization() {
                            @Override void afterCommit() { sendEmails() }
                        })
                } else {
                    sendEmails()
                }
            }
        }
        // No save() needed — claimEndingSoonNotify already persisted the
        // endingSoonNotified=true flag atomically via the UPDATE before any
        // fan-out ran. A redundant entity save() here would dirty-flush
        // every column on the Listing (and could collide with a concurrent
        // placeBid extending expiresAt for the same row).
        return true
    }

    @Transactional
    protected void settle(Listing listing) {
        settle(listing, false)
    }

    /** {@code botSkinChecked}: buyNowAuction already asked the bot. */
    @Transactional
    protected void settle(Listing listing, boolean botSkinChecked) {
        // Idempotency guard (batch 800). settle is called from
        // sweepExpired AND from buyNowAuction; under concurrent /
        // multi-node sweeper conditions, or if a manual replay ever
        // re-runs the sweep, the SAME listing could be presented twice.
        // Without this check the second call would charge the winner a
        // second time, open a duplicate trade, and double-fire the
        // AUCTION_WON push. The `findExpiredAuctions` query already
        // filters status='ACTIVE' so the in-DB row won't be re-found on a
        // normal tick, but a stale Listing reference held in memory across
        // ticks (race window) or a manual replay still needs this guard.
        if (listing == null) return
        if (listing.status != 'ACTIVE') {
            log.debug("settle skipped — listing ${listing.id} status=${listing.status} (already closed)")
            return
        }
        if (listing.currentBidderId == null) {
            // No bids — return the item to the seller's inventory (mirrors
            // SellService.cancelListing by flipping to SOLD + buyerUserId =
            // sellerUserId so findOwnedBy picks it up) and ping the seller
            // so they know the auction ran out silently. Without this the
            // item was stuck: not in seller's inventory (no SOLD row), not
            // on the marketplace (EXPIRED status), not listed under
            // MyStall Active. The seller had no way to relist it.
            // A house auction (no seller account) has no inventory to go
            // back to; SOLD with a null buyer passed every "real sale"
            // filter and showed up in recent sales and volume.
            listing.status = listing.sellerUserId == null ? 'EXPIRED' : 'SOLD'
            listing.buyerUserId = listing.sellerUserId
            listing.soldAt = System.currentTimeMillis()
            listingRepository.save(listing)
            // Bot-escrow RETURN leg — an unsold auction's item is still in bot
            // custody; send it back to the seller and flip custody → RETURNED.
            // No-op when the bot is unconfigured / the item was never deposited.
            // Best-effort so a return hiccup can't fail the settle.
            returnEscrowedItemToSeller(listing, "Auction expired unsold")
            if (listing.sellerUserId != null) {
                try {
                    notificationService.push(listing.sellerUserId,
                        'AUCTION_EXPIRED_NO_BIDS',
                        "Auction ended with no bids · ${listing.item?.name ?: 'your auction'}",
                        botHeld(listing) ? BACK_TO_STEAM : "The item is back in your inventory — relist it at a different price or as Buy Now.",
                        listing.id,
                        '/sell')
                } catch (Exception e) {
                    log.warn("AUCTION_EXPIRED_NO_BIDS push failed for seller ${listing.sellerUserId}: ${e.message}")
                }
                fireAuctionExpiredEmail(listing,
                    'No bids were placed before the timer ran out.')
            }
            return
        }
        // A Buy Now buyer was checked a moment ago and has no runner-up.
        if (!botSkinChecked) passToNextBidderWhoCanPay(listing)
        def winnerId = listing.currentBidderId
        def winnerUser = steamUserRepository.findById(winnerId).orElse(null)
        // Banned winners get the same treatment as a vanished account —
        // return the item to the seller rather than completing a trade
        // the buyer can't honor (the banGuard on PurchaseService.buy
        // would reject, leaving the auction stuck in a half-settled
        // state otherwise). Batch 316 bug fix.
        boolean winnerInvalid = (winnerUser == null) || Boolean.TRUE.equals(winnerUser.banned)
        if (winnerInvalid) {
            // A house auction (no seller account) has no inventory to go
            // back to; SOLD with a null buyer passed every "real sale"
            // filter and showed up in recent sales and volume.
            listing.status = listing.sellerUserId == null ? 'EXPIRED' : 'SOLD'
            listing.buyerUserId = listing.sellerUserId
            listing.soldAt = System.currentTimeMillis()
            listingRepository.save(listing)
            returnEscrowedItemToSeller(listing, "Auction winner unavailable")
            // Close out every live bid on the now-SOLD listing. Without
            // this, a banned/deleted winner leaves not just their own
            // bid but every other bidder's bid stuck in WINNING — so
            // Profile → Active Bids shows the closed auction as still
            // live forever for all of them, and it never appears under
            // Past Bids. Same stale-row class batch 324 fixed for the
            // happy path; the no-sale branches were missed.
            closeOutLiveBids(listing, winnerId)
            if (listing.sellerUserId != null) {
                try {
                    notificationService.push(listing.sellerUserId, 'AUCTION_EXPIRED_NO_BIDS',
                        "Auction closed without a valid winner · ${listing.item?.name ?: 'your auction'}",
                        "The top bidder's account is no longer available. ${itemIsWhere(listing)}".toString(),
                        listing.id, '/sell')
                } catch (Exception e) {
                    log.warn("AUCTION_EXPIRED_NO_BIDS push failed: ${e.message}")
                }
                fireAuctionExpiredEmail(listing,
                    "The top bidder's account is no longer available, so no trade was opened.")
            }
            return
        }
        def wallet = walletRepository.findByUsername("steam_${winnerUser.steamId64}")
        // Wallet-frozen / dispute-hold settle-time gate (companion to the
        // bid-time freeze gate at line 215, which assumed "settle would
        // fail on the WALLET_FROZEN check in PurchaseService.buy" — but
        // settle does its OWN direct wallet debit below and never calls
        // PurchaseService.buy, so the bid-time gate was the only barrier.
        // A wallet frozen AFTER the bid landed (admin freeze, fraud
        // hold, chargeback-derived dispute hold) would otherwise be
        // silently debited here, opening a trade the seller is then
        // expected to honor. Treat it as a no-sale: return the item to
        // the seller and ping both parties, same shape as the
        // can't-afford branch immediately below.
        boolean frozen = wallet != null && Boolean.TRUE.equals(wallet.frozen)
        boolean disputed = false
        if (wallet != null && transactionRepository != null) {
            try {
                disputed = transactionRepository.countActiveDisputedDeposits(wallet.id) > 0L
            } catch (Exception ignore) { /* never block settle on the count probe */ }
        }
        // Trade Protection claim hold (see PurchaseService.buy): placeBid
        // checks it, but a claim paid out AFTER the bid landed would let the
        // winner spend cover money that staff may still need to claw back.
        boolean claimHeld = false
        try {
            claimHeld = (tradeProtectionRepository?.countClaimedOnDisputedTrades(winnerId) ?: 0L) > 0L
        } catch (Exception ignore) { /* never block settle on the count probe */ }
        if (frozen || disputed || claimHeld) {
            // A house auction (no seller account) has no inventory to go
            // back to; SOLD with a null buyer passed every "real sale"
            // filter and showed up in recent sales and volume.
            listing.status = listing.sellerUserId == null ? 'EXPIRED' : 'SOLD'
            listing.buyerUserId = listing.sellerUserId
            listing.soldAt = System.currentTimeMillis()
            listingRepository.save(listing)
            returnEscrowedItemToSeller(listing, "Auction winner wallet held")
            closeOutLiveBids(listing, winnerId)
            String winnerReason = frozen
                ? "Auction lost — wallet frozen"
                : (disputed ? "Auction lost — deposit dispute on file"
                            : "Auction lost — protection claim under review")
            try {
                notificationService.push(winnerId, 'AUCTION_LOST',
                    winnerReason, listing.item?.name, listing.id,
                    listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}" : null)
            } catch (Exception e) {
                log.warn("AUCTION_LOST (frozen/disputed) push to winner failed: ${e.message}")
            }
            fireNotChargedEmail(listing, winnerId, listing.currentBid, winnerReason - 'Auction lost — ')
            if (listing.sellerUserId != null) {
                try {
                    notificationService.push(listing.sellerUserId, 'AUCTION_EXPIRED_NO_BIDS',
                        "Auction winner couldn't pay · ${listing.item?.name ?: 'your auction'}",
                        "${WINNER_COULD_NOT_PAY} ${itemIsWhere(listing)}".toString(),
                        listing.id, '/sell')
                } catch (Exception e) {
                    log.warn("AUCTION_EXPIRED_NO_BIDS (frozen/disputed) push to seller failed: ${e.message}")
                }
                fireAuctionExpiredEmail(listing, WINNER_COULD_NOT_PAY)
            }
            return
        }
        if (wallet == null || wallet.balance < listing.currentBid) {
            // Winner can't afford — return the item to the seller, ping
            // both parties. Bid-time solvency check (BidService.placeBid)
            // should make this near-impossible, but balance can drop
            // between bid and settle if the bidder spent the money on
            // another listing in the meantime.
            // A house auction (no seller account) has no inventory to go
            // back to; SOLD with a null buyer passed every "real sale"
            // filter and showed up in recent sales and volume.
            listing.status = listing.sellerUserId == null ? 'EXPIRED' : 'SOLD'
            listing.buyerUserId = listing.sellerUserId
            listing.soldAt = System.currentTimeMillis()
            listingRepository.save(listing)
            returnEscrowedItemToSeller(listing, "Auction winner short of funds")
            // Close out every live bid — the auction is over even
            // though no trade opened. Mirrors the winner-invalid branch
            // above; otherwise losing bidders' bids stay WINNING and
            // haunt their Active Bids tab indefinitely.
            closeOutLiveBids(listing, winnerId)
            try {
                notificationService.push(winnerId, 'AUCTION_LOST',
                    "Auction lost — insufficient balance", listing.item?.name, listing.id,
                    listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}" : null)
            } catch (Exception e) {
                log.warn("AUCTION_LOST push to winner failed: ${e.message}")
            }
            fireNotChargedEmail(listing, winnerId, listing.currentBid, 'insufficient balance')
            if (listing.sellerUserId != null) {
                try {
                    notificationService.push(listing.sellerUserId, 'AUCTION_EXPIRED_NO_BIDS',
                        "Auction winner couldn't pay · ${listing.item?.name ?: 'your auction'}",
                        "${WINNER_COULD_NOT_PAY} ${itemIsWhere(listing)}".toString(),
                        listing.id, '/sell')
                } catch (Exception e) {
                    log.warn("AUCTION_EXPIRED_NO_BIDS push to seller failed: ${e.message}")
                }
                fireAuctionExpiredEmail(listing, WINNER_COULD_NOT_PAY)
            }
            return
        }

        // Bot-held skin gone from the bot: do not charge the winner for a
        // skin that cannot be delivered. The check takes the listing off
        // sale (PENDING_ESCROW, as the hourly bot check does), so the sweep
        // leaves it alone; if the skin comes back the hourly check puts it
        // back ACTIVE and the next sweep settles it as normal.
        if (!botSkinChecked && steamBotReconcileService?.skinGoneFromBot(listing.id)) {
            log.warn("settle deferred — listing ${listing.id}: its skin is not in the bot")
            return
        }
        // Listing before wallet, as in PurchaseService.buy and placeBid: the
        // opposite order deadlocks on PostgreSQL when the leader raises his
        // bid while the auction settles.
        listing.status = 'SOLD'
        listing.soldAt = System.currentTimeMillis()
        listing.buyerUserId = winnerId
        listingRepository.save(listing)
        listingRepository.flush()
        wallet.balance = wallet.balance - listing.currentBid
        walletRepository.save(wallet)
        // A busy wallet must show here, not inside a best-effort write below
        // that swallows it (see PurchaseService.buy).
        walletRepository.flush()

        // Record the winning bid as the day's closing price so the item's
        // sparkline picks up real auction outcomes — otherwise only BUY_NOW
        // purchases and external SCMM sync fed the chart.
        try {
            priceHistoryService?.record(listing.item, listing.currentBid, 1)
        } catch (Exception e) {
            log.warn("price-history record failed for auction ${listing.id}: ${e.message}")
        }

        // Bump Item.totalSold on the auction-won branch (same reason as
        // PurchaseService.buy — keep "Most Traded" honest).
        try {
            if (listing.item?.id != null) {
                itemRepository?.incrementTotalSold(listing.item.id)
            }
        } catch (Exception e) {
            log.warn("totalSold bump failed for item ${listing.item?.id}: ${e.message}")
        }

        def saleTx = new Transaction(
            walletId:        wallet.id,
            type:            'PURCHASE',
            status:          'COMPLETED',
            amount:          listing.currentBid,
            currency:        wallet.currency,
            stripeReference: 'auction',
            description:     "Won auction · ${listing.item?.name}",
            listingId:       listing.id
        )
        final Long saleTxId = transactionRepository.save(saleTx)?.id ?: saleTx.id
        final Long soldId = listing.id
        // A sale whose commit gives no answer: see PurchaseService.buy.
        com.sboxmarket.config.SaleWatch.watch(transactionManager, listing, listing.sellerUserId != null, false) {
            listingRepository.findByIdForUpdate(soldId)
            transactionRepository.existsById(saleTxId)
        }

        // Bids above the price that could not be charged: without a word on
        // them the seller and the others saw only that the price had fallen.
        def bids = bidRepository.findByListing(listing.id)
        def unpaid = bids.findAll {
            it.bidderUserId != winnerId && it.status in ['WINNING', 'OUTBID', 'LOST'] && it.amount > listing.currentBid
        }
        BigDecimal unpaidTop = unpaid*.amount.max()
        String fellBack = unpaidTop == null ? null :
            "The ${MoneyText.usd(unpaidTop)} bidder couldn't pay, so the next bidder who could pay won at ${MoneyText.usd(listing.currentBid)}.".toString()

        Map winnerBell = null
        Map sellerBell = null
        // P2P escrow: auction wins go through the same trade flow as
        // BUY_NOW purchases so the seller must deliver before getting paid.
        // Without this, auction sellers were credited immediately with no
        // confirm/dispute/cancel flow for the buyer.
        if (listing.sellerUserId != null && tradeService != null) {
            def sellerUser = steamUserRepository.findById(listing.sellerUserId).orElse(null)
            // Get-or-create the seller's wallet (data-consistency audit). The
            // user-facing PurchaseService.buy GATES on SELLER_WALLET_MISSING, but
            // settle is sweep-invoked and the winner is ALREADY debited above —
            // rejecting isn't an option. If the seller listed an item but never
            // hit a wallet-creating path (login / cart / listing / wallet page),
            // sellerWallet was null → the trade opened with sellerWalletId=null →
            // release() skips the seller credit and the winner's payment is
            // stranded at the platform with only a "manual payout required" log.
            // Lazily create it (same pattern as CartController / ListingController
            // / SteamAuthService) so the trade always opens with a real
            // sellerWalletId and release credits the seller. A rare concurrent
            // create loses the unique race → this settle's REQUIRES_NEW tx rolls
            // back and the sweep retries next tick (by when the row exists).
            def sellerWallet = null
            if (sellerUser != null) {
                sellerWallet = walletRepository.findByUsername("steam_${sellerUser.steamId64}".toString())
                if (sellerWallet == null) {
                    sellerWallet = walletRepository.save(new com.sboxmarket.model.Wallet(
                        username: "steam_${sellerUser.steamId64}".toString(),
                        balance : BigDecimal.ZERO,
                        currency: 'USD'))
                }
            }
            // One bell per side for the close: the trade's own bells (trade
            // id + amount) carry the auction titles, so the winner no longer
            // gets "You won" + "Escrow opened" and the seller "Auction sold"
            // + "New sale".
            winnerBell = [title: "You won · ${listing.item?.name}".toString(),
                          lead: fellBack ? "The higher bidder couldn't pay, so your ${MoneyText.usd(listing.currentBid)} bid won.".toString() : null]
            sellerBell = [title: "Auction sold · ${listing.item?.name ?: 'your auction'}".toString(),
                          lead: fellBack, mailNote: fellBack]
            NotificationService.withActionBells([(winnerId): winnerBell, (listing.sellerUserId): sellerBell]) {
                tradeService.open(
                    listing.id,
                    listing.item?.id,
                    listing.item?.name,
                    winnerId,
                    wallet.id,
                    listing.sellerUserId,
                    sellerWallet?.id,
                    listing.currentBid
                )
            }
        }

        if (!winnerBell?.used) notificationService.push(winnerId, 'AUCTION_WON',
            "You won · ${listing.item?.name}",
            "Final bid ${MoneyText.usd(listing.currentBid)}${listing.sellerUserId == null ? '. It is in your Platform Inventory now' : ''}", listing.id,
            // A house auction (no seller) opens no trade: the item lands in
            // the winner's Platform Inventory, same as PurchaseService's
            // ITEM_PURCHASED for a house listing. The Trades tab was empty.
            listing.sellerUserId != null ? '/profile?tab=trades' : '/sell?source=internal')
        // Ping the seller too (batch 397). Previously the auction closing
        // successfully was a silent event on the seller side — they'd
        // discover it only by noticing a new row on their Trades tab. The
        // ending-soon push (AUCTION_ENDING) doesn't cover this since it
        // fires BEFORE the close. Deep-links to the trade so the seller
        // can immediately send the Steam offer.
        if (listing.sellerUserId != null && !sellerBell?.used) {
            try {
                notificationService.push(listing.sellerUserId, 'AUCTION_SOLD',
                    "Auction sold · ${listing.item?.name ?: 'your auction'}",
                    "Won for ${MoneyText.usd(listing.currentBid)}${steamEscrowService?.botDelivers(listing.id)
                        ? '. Our bot holds the item and sends it to the winner.' : ' — send the Steam trade offer to the winner.'}",
                    listing.id,
                    '/profile?tab=trades')
            } catch (Exception e) {
                log.warn("AUCTION_SOLD push to seller failed: ${e.message}")
            }
        }
        // Email the winner too — auctions settle on the 30s-poll
        // timer, not on a page they're watching, so a bell-only
        // notification is easy to miss for hours.
        try {
            def winner = steamUserRepository.findById(winnerId).orElse(null)
            if (emailService != null && emailService.canSendTo(winner, 'AUCTIONS')) {
                def itemUrl = listing.item?.id != null
                    ? "/item/${listing.item.id}?listing=${listing.id}".toString()
                    : null
                if (winnerBell?.lead) {   // a runner-up: say why a lower bid won
                    emailService.sendAuctionWon(winner.email, winner.displayName,
                        listing.item?.name, listing.currentBid, itemUrl, listing.sellerUserId != null,
                        steamEscrowService?.botDelivers(listing.id) ? true : false, winnerBell.lead as String)
                } else if (steamEscrowService?.botDelivers(listing.id)) {
                    emailService.sendAuctionWon(winner.email, winner.displayName,
                        listing.item?.name, listing.currentBid, itemUrl, true, true)
                } else {
                    emailService.sendAuctionWon(winner.email, winner.displayName,
                        listing.item?.name, listing.currentBid, itemUrl,
                        listing.sellerUserId != null)
                }
            }
        } catch (Exception e) {
            log.warn("Auction-won email failed for user ${winnerId}: ${e.message}")
        }

        // Close out every non-terminal bid on the listing (batch 324 +
        // the auto-bid orphan fix). Before this, settle flipped only ONE
        // of the winner's WINNING rows to WON via `bids.find { ... }`.
        // The auto-bid bot, however, saves a SECOND WINNING row for the
        // same user on a re-raise — so the winner's older row stayed
        // WINNING on a now-SOLD listing and Profile → Active Bids
        // (findLiveBidsForUser filters WINNING/OUTBID) showed the closed
        // auction as live for the winner forever.
        //
        // Now: ALL of the winner's non-terminal rows are resolved — the
        // single highest-amount one becomes WON, every other one becomes
        // OUTBID (a trailing row the bidder no longer holds the top with,
        // matching Trade History). Every losing bidder's non-terminal
        // rows — WINNING or OUTBID — all become LOST, so no stale row of
        // any kind survives on the SOLD listing.
        def winnersLive = bids.findAll {
            it.bidderUserId == winnerId && it.status in ['WINNING', 'OUTBID']
        }
        // Highest-amount row wins; sort descending so element 0 is the
        // WON row even if `findByListing`'s ordering ever changes. Ties
        // (equal amount) fall to the EARLIEST `createdAt` so the same-
        // amount tiebreaker is "who bid first", not "who happened to be
        // inserted first" — id and createdAt usually correlate, but
        // clock-skew on a clustered insert can make id ordering disagree
        // with bid time, and the fairness rule is "earlier bidder wins".
        // `id` is the final fallback so the pick stays deterministic
        // when two rows share a millisecond.
        def winnersTop = winnersLive.isEmpty() ? null : winnersLive.sort { a, b ->
            (b.amount <=> a.amount) ?:
                ((a.createdAt ?: 0L) <=> (b.createdAt ?: 0L)) ?:
                ((a.id ?: 0L) <=> (b.id ?: 0L))
        }.first()
        def winnerRowsToSave = []
        winnersLive.each { row ->
            // Winner's older auto-bid rows used to flip to OUTBID, but
            // findLiveBidsForUser filters WINNING/OUTBID as the "live"
            // set — so the winner's trailing rows haunted Profile →
            // Active Bids on a now-SOLD listing forever. They also
            // never surfaced under Past Bids (that query wants
            // WON/LOST/CANCELLED). CANCELLED is the honest signal: the
            // bidder didn't lose (they won), the older row was
            // superseded by their own higher bid, and CANCELLED
            // already participates in the Past Bids filter set so the
            // history view is correct.
            row.status = row.is(winnersTop) ? 'WON' : 'CANCELLED'
            winnerRowsToSave << row
        }
        if (!winnerRowsToSave.isEmpty()) bidRepository.saveAll(winnerRowsToSave)
        def losers = bids.findAll {
            it.bidderUserId != winnerId && it.status in ['WINNING', 'OUTBID']
        }
        losers.each { it.status = 'LOST' }
        if (!losers.isEmpty()) bidRepository.saveAll(losers)
        losers*.bidderUserId.unique().each { uid ->
            BigDecimal ownUnpaid = unpaid.findAll { it.bidderUserId == uid }*.amount.max()
            String why = ownUnpaid != null
                ? "Your ${MoneyText.usd(ownUnpaid)} bid couldn't be charged to your wallet, so the winning bid was ${MoneyText.usd(listing.currentBid)}.".toString()
                : fellBack ?: "Winning bid ${MoneyText.usd(listing.currentBid)}".toString()
            notificationService.push(uid, 'AUCTION_LOST',
                "Auction lost · ${listing.item?.name}",
                why, listing.id,
                listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}" : null)
        }

        log.info("Auction ${listing.id} settled — winner=${winnerId}, price=\$${listing.currentBid}")
    }

    /** Flip every still-live bid (WINNING / OUTBID) on a closed listing
     *  to LOST. Called by the two no-sale settle branches (banned /
     *  deleted winner, winner-can't-pay) so a settle that opens no
     *  trade still terminates every bidder's bid — otherwise those
     *  bids stay WINNING on a SOLD listing and the bidder's
     *  Profile → Active Bids tab shows the dead auction as live forever
     *  (findLiveBidsForUser filters on WINNING/OUTBID). The happy path
     *  already does its own winner→WON / loser→LOST flip inline.
     *  Best-effort and isolated: a save failure is logged, not fatal —
     *  the listing itself is already the authoritative SOLD record.
     *  Everyone but the failed winner (who gets their own message, or is
     *  banned) is told the auction ended without a sale. */

    /** An auction that ends without a sale leaves the item in bot custody
     *  when escrow is on. Every no-sale path (no bids, winner gone, winner's
     *  wallet held, winner short of funds) must send it back, or the seller
     *  is told the item is home while the bot keeps it. No-op without the
     *  bot; best-effort so a return hiccup can't fail the settle. */
    private void returnEscrowedItemToSeller(Listing listing, String reason) {
        if (steamEscrowService == null) return
        final Long listingId = listing.id
        Runnable send = {
            try {
                steamEscrowService.returnToSeller(listingId, reason)
            } catch (Exception e) {
                log.warn("Escrow return-to-seller failed for auction ${listingId}: ${e.message}")
            }
        } as Runnable
        onceCommitted(send)
    }

    /** A Steam offer or an email cannot be rolled back, so it goes out only
     *  once the auction's closed state has committed. */
    private void onceCommitted(Runnable send) {
        if (transactionManager != null && TransactionSynchronizationManager.isSynchronizationActive()) {
            com.sboxmarket.config.AfterCommitWork.queue(transactionManager, send)
        } else {
            send.run()
        }
    }

    /** Why this user can't be charged {@code amount} at settlement, or null
     *  when they can. The same tests settle() applies to the winner. */
    private String settlementProblem(Long userId, BigDecimal amount) {
        def user = userId == null ? null : steamUserRepository.findById(userId)?.orElse(null)
        if (user == null || Boolean.TRUE.equals(user.banned)) return 'account unavailable'
        def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
        if (wallet == null) return 'insufficient balance'
        if (Boolean.TRUE.equals(wallet.frozen)) return 'wallet frozen'
        if ((transactionRepository?.countActiveDisputedDeposits(wallet.id) ?: 0L) > 0L) return 'deposit dispute on file'
        if ((tradeProtectionRepository?.countClaimedOnDisputedTrades(userId) ?: 0L) > 0L) return 'protection claim under review'
        if (wallet.balance == null || amount == null || wallet.balance < amount) return 'insufficient balance'
        null
    }

    /**
     * When the leader can't be charged, the best remaining bid wins at its own
     * amount, the rule {@link #withdrawBidsOf} already applies to a bidder
     * banned mid-auction. Only a bidder who can pay it now, counting what
     * their other leading bids need, takes over. With nobody left the listing
     * is untouched and settle() closes it without a sale, as before.
     */
    private void passToNextBidderWhoCanPay(Listing listing) {
        Long failedId = listing.currentBidderId
        String problem = settlementProblem(failedId, listing.currentBid)
        if (problem == null) return
        def rows = bidRepository.findByListing(listing.id) ?: []
        // One row per rival, their highest: findByListing is amount DESC, earliest first.
        def rivals = rows.findAll {
            it.bidderUserId != null && it.bidderUserId != failedId && it.status in ['WINNING', 'OUTBID']
        }.unique(false) { it.bidderUserId }
        def next = rivals.find { b ->
            BigDecimal elsewhere = auctionFundsService?.committed(b.bidderUserId, listing.id) ?: BigDecimal.ZERO
            settlementProblem(b.bidderUserId, b.amount + elsewhere) == null
        }
        if (next == null) return
        def failedRows = rows.findAll { it.bidderUserId == failedId && it.status in ['WINNING', 'OUTBID'] }
        // A closed account's bid is withdrawn, as a ban does; it did not fail to pay.
        failedRows.each { it.status = problem == 'account unavailable' ? 'CANCELLED' : 'LOST' }
        bidRepository.saveAll(failedRows)
        next.status = 'WINNING'
        bidRepository.save(next)
        BigDecimal failedBid = listing.currentBid
        log.info("Auction ${listing.id}: bidder ${failedId} can't pay \$${listing.currentBid} (${problem}); " +
                 "passing to ${next.bidderUserId} at \$${next.amount}")
        listing.currentBid        = next.amount
        listing.currentBidderId   = next.bidderUserId
        listing.currentBidderName = next.bidderName
        listingRepository.save(listing)
        try {
            notificationService.push(failedId, 'AUCTION_LOST', "Auction lost — ${problem}".toString(),
                listing.item?.name, listing.id, listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}" : null)
        } catch (Exception e) {
            log.warn("AUCTION_LOST (passed to next bidder) push failed for user ${failedId}: ${e.message}")
        }
        fireNotChargedEmail(listing, failedId, failedBid, problem)
    }

    private void closeOutLiveBids(Listing listing, Long winnerId) {
        Long listingId = listing?.id
        if (listingId == null) return
        List<Long> others = []
        try {
            def live = bidRepository.findByListing(listingId)
                .findAll { it.status in ['WINNING', 'OUTBID'] }
            if (live.isEmpty()) return
            live.each { it.status = 'LOST' }
            bidRepository.saveAll(live)
            others = live*.bidderUserId.findAll { it != null && it != winnerId }.unique()
        } catch (Exception e) {
            log.warn("closeOutLiveBids failed for listing ${listingId}: ${e.message}")
        }
        others.each { uid ->
            try {
                notificationService.push(uid, 'AUCTION_LOST',
                    "Auction closed without a sale · ${listing.item?.name ?: 'an auction'}",
                    "The top bidder couldn't complete the purchase. You weren't charged.", listingId,
                    listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}" : null)
            } catch (Exception e) {
                log.warn("AUCTION_LOST (no sale) push failed for user ${uid}: ${e.message}")
            }
        }
    }

    /**
     * After a new top bid lands, demote every *other* still-live
     * (WINNING / OUTBID) bid row on the listing to OUTBID, leaving only
     * `keepWinningBid` — the row that should now read WINNING — untouched.
     *
     * Without this the `OUTBID` status was dead code: `placeBid` saved
     * every new bid as WINNING and never demoted the prior leader, so bid
     * history showed every bidder as "WINNING" forever and
     * `findLiveBidsForUser` could not tell a top bid from a trailing one.
     *
     * Identity-based exclusion: the kept row is matched by `id` (or by
     * object identity when the row has not been flushed yet) so it is
     * never accidentally demoted. Self-raises are handled naturally — a
     * bidder's own older WINNING rows are *other* rows and get demoted,
     * leaving only their newest bid WINNING.
     *
     * Best-effort and isolated, like `closeOutLiveBids` — a save failure
     * is logged, not fatal; the listing's denormalised top bid is the
     * authoritative record of who currently leads.
     */
    private void markOthersOutbid(Long listingId, Bid keepWinningBid) {
        if (listingId == null) return
        try {
            def all = bidRepository.findByListing(listingId)
            if (all == null || all.isEmpty()) return
            def demoted = all.findAll { b ->
                b.status in ['WINNING', 'OUTBID'] &&
                    !(keepWinningBid != null &&
                        (b.is(keepWinningBid) ||
                         (b.id != null && keepWinningBid.id != null && b.id == keepWinningBid.id)))
            }
            def changed = demoted.findAll { it.status != 'OUTBID' }
            if (changed.isEmpty()) return
            changed.each { it.status = 'OUTBID' }
            bidRepository.saveAll(changed)
        } catch (org.springframework.dao.ConcurrencyFailureException lost) {
            // The bid itself lost to another one: swallowed here, the commit
            // failed with a 500 instead of "another bid landed".
            throw lost
        } catch (Exception e) {
            log.warn("markOthersOutbid failed for listing ${listingId}: ${e.message}")
        }
    }

    /** What a seller is told whenever the top bidder can't be charged. Why
     *  (a freeze, a dispute, a claim, an empty wallet) is the bidder's own
     *  business, so every case reads the same. */
    private static final String WINNER_COULD_NOT_PAY = "The top bidder couldn't complete the payment, so no trade was opened."

    /** Email twin of the AUCTION_LOST bell of a top bidder who couldn't be
     *  charged. A banned or deleted account gets none: the ban has its own. */
    private void fireNotChargedEmail(Listing listing, Long bidderId, BigDecimal bid, String problem) {
        if (emailService == null || problem == 'account unavailable') return
        String itemName = listing.item?.name
        String url = listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}".toString() : null
        onceCommitted({
            try {
                def user = steamUserRepository.findById(bidderId)?.orElse(null)
                if (emailService.canSendTo(user, 'AUCTIONS')) {
                    emailService.sendAuctionNotCharged(user.email, user.displayName, itemName, bid, problem, url)
                }
            } catch (Exception e) {
                log.warn("Auction-not-charged email failed for user ${bidderId}: ${e.message}")
            }
        } as Runnable)
    }

    static final String BACK_TO_STEAM =
        'Our bot sends the item back to your Steam with a trade offer. My Stall shows where it is.'

    /** True when our bot took the item in, so it goes back by trade offer. */
    private boolean botHeld(Listing listing) {
        try {
            return steamEscrowService?.escrowEnabled && steamEscrowService.hasCustodyRow(listing.id)
        } catch (Exception ignore) { return false }
    }

    private String itemIsWhere(Listing listing) {
        botHeld(listing) ? BACK_TO_STEAM : 'The item is back in your inventory.'
    }

    /** Fire AUCTION_EXPIRED email to the seller (batch 607). Shared by
     *  the three no-sale settle paths (zero bids, banned winner,
     *  insufficient balance). TRADES-unrelated — gated on the AUCTIONS
     *  bucket because it's auction-activity. Silent-fail — the bell
     *  push already went out. */
    private void fireAuctionExpiredEmail(Listing listing, String reason) {
        if (listing?.sellerUserId == null) return
        try {
            if (emailService == null || steamUserRepository == null) return
            def seller = steamUserRepository.findById(listing.sellerUserId).orElse(null)
            if (!emailService.canSendTo(seller, 'AUCTIONS')) return
            // With the bot on, an item from the seller's Steam goes back there
            // and cannot be relisted from Platform Inventory.
            boolean fromSteam = false
            try {
                fromSteam = sellService?.relistNeedsSteamDeposit(listing.sellerUserId, listing.id) ?: false
            } catch (Exception ignore) { }
            if (fromSteam) {
                emailService.sendAuctionExpired(seller.email, seller.displayName,
                    listing.item?.name, reason, listing.id, true)
            } else {
                emailService.sendAuctionExpired(seller.email, seller.displayName,
                    listing.item?.name, reason, listing.id)
            }
        } catch (Exception e) {
            log.warn("AUCTION_EXPIRED email failed for seller ${listing?.sellerUserId}: ${e.message}")
        }
    }
}

package com.sboxmarket.service

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.ListingReport
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.ListingReportRepository
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Lazy
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate
import org.springframework.transaction.annotation.Transactional

@Service
@Slf4j
class ListingService {

    @Autowired ListingRepository listingRepository
    @Autowired ItemRepository itemRepository
    @Autowired(required = false) MarketListingPager marketListingPager
    @Autowired @Lazy BuyOrderService buyOrderService
    @Autowired(required = false) ListingReportRepository listingReportRepository
    @Autowired(required = false) TextSanitizer textSanitizer
    @Autowired(required = false) @Lazy ListingAlertService listingAlertService
    @Autowired(required = false) @Lazy SellerMarketPingService sellerMarketPingService
    @Autowired(required = false) com.sboxmarket.repository.SteamUserRepository steamUserRepository
    @Autowired(required = false) com.sboxmarket.repository.WatchlistItemRepository watchlistItemRepository
    @Autowired(required = false) com.sboxmarket.repository.CartItemRepository cartItemRepository
    @Autowired(required = false) @Lazy OfferService offerService
    @Autowired(required = false) NotificationService notificationService
    @Autowired(required = false) PlatformTransactionManager transactionManager
    // Optional so existing unit specs that wire ListingService field-by-field
    // (e.g. ListingServiceBulkAdjustGuardSpec) stay green without a stub.
    // Production wiring + the new ban spec inject a real BanGuard instance.
    @Autowired(required = false) com.sboxmarket.service.security.BanGuard banGuard
    @Autowired(required = false) com.sboxmarket.repository.TradeRepository tradeRepository

    /**
     * Run {@code work} after the caller's transaction commits — or
     * immediately (with swallow) when there is no active transaction
     * (unit tests). Mirrors the canonical pattern in AuditService /
     * PriceHistoryService / NotificationService / SellService.
     *
     * Why this exists for tryMatch: a join-the-caller-tx call to
     * buyOrderService.tryMatch can mark this save/createListing tx
     * rollback-only via purchaseService.buy's inner save throws —
     * UnexpectedRollbackException at commit then nukes the listing
     * INSERT silently while the HTTP response says 200. Same fix as
     * SellService.relist (4f55f92). REQUIRES_NEW alone won't work
     * because buy() reads the fresh listing by id and READ_COMMITTED
     * blinds a sibling tx to the uncommitted INSERT.
     */
    private void deferOrRun(Closure work) {
        if (transactionManager != null && TransactionSynchronizationManager.isSynchronizationActive()) {
            TransactionSynchronizationManager.registerSynchronization(new TransactionSynchronization() {
                @Override void afterCommit() {
                    com.sboxmarket.config.PooledTransactionManager.afterRelease(transactionManager) {
                        try {
                            def tt = new TransactionTemplate(transactionManager)
                            tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
                            tt.executeWithoutResult { work() }
                        } catch (Exception e) {
                            log.warn("Deferred best-effort work failed: ${e.message}")
                        }
                    }
                }
            })
        } else {
            try { work() } catch (Exception e) { log.warn("Inline best-effort work failed: ${e.message}") }
        }
    }

    /** Cap on user-submitted reports per hour — stops a single user from mass-flagging
     *  every listing on the platform to burn down admin moderation cycles. */
    private static final int REPORT_RATE_PER_HOUR = 20
    private static final List<String> REPORT_REASONS = [
        'Suspicious pricing',
        'Likely scam / duplicate',
        'Wrong description or photos',
        'Prohibited item',
        'Offensive content',
        'Other'
    ]

    /** The price a market card shows: the current bid for an auction
     *  that has bids, otherwise the listing price. Matches the CASE the
     *  findActivePublic price filter uses. */
    private static BigDecimal shownPrice(Listing l) {
        (l?.listingType == 'AUCTION' && l?.currentBid != null) ? l.currentBid : l?.price
    }

    /** One page of the public market, filtered, sorted and cut by the
     *  database. Same rows in the same order as a slice of
     *  {@link #getActiveListings}, which reads every active listing;
     *  MarketPageMatchesFullListDbSpec holds the two together. */
    MarketListingPager.Page getActiveListingsPage(String sort, String category, String rarity,
                                                  BigDecimal minPrice, BigDecimal maxPrice,
                                                  String search, String listingType,
                                                  Collection<Long> blockedSellerIds,
                                                  int offset, int limit,
                                                  MarketListingPager.QuickFilters quick = null,
                                                  boolean wantTotal = true) {
        marketListingPager.page(sort, category, rarity, minPrice, maxPrice, search, listingType,
            blockedSellerIds, offset, limit, quick, wantTotal)
    }

    /** The whole filtered market, sorted in memory. The definition of the
     *  market's order; requests go through {@link #getActiveListingsPage},
     *  so a change to a filter or sort here must be made there too. The
     *  quick filters (MarketListingPager.QuickFilters) exist only there. */
    List<Listing> getActiveListings(String sort, String category, String rarity,
                                    BigDecimal minPrice, BigDecimal maxPrice,
                                    String search, String listingType) {
        // Push every filter down into JPQL — status=ACTIVE, hidden flag,
        // search substring, category, rarity, price range, listing type
        // — so Postgres can use the idx_listings_status + idx_items_category
        // indexes instead of pulling the whole active set and filtering
        // in Groovy.
        // One plain word is the query's own LIKE; anything else is matched
        // below by the rule MarketListingPager runs in the database.
        def words = com.sboxmarket.util.SearchWords.parse(com.sboxmarket.util.SearchWords.unescapeLike(search))
        boolean plain = words.size() == 1 && !com.sboxmarket.util.SearchWords.reachPastNames(words) &&
            words[0].text == com.sboxmarket.util.SearchWords.unescapeLike(search)
        def q    = plain ? search : ''
        def cat  = (category != null && category != 'All')     ? category : ''
        def rar  = (rarity   != null && rarity   != 'All')     ? rarity   : ''
        // Whitelist the listingType — only BUY_NOW / AUCTION are valid
        // enum values. Anything else (including 'All') falls back to
        // the empty-string sentinel that disables the filter.
        def lt   = (listingType in ['BUY_NOW', 'AUCTION'])      ? listingType : ''
        def listings = listingRepository.findActivePublic(q, cat, rar, lt, minPrice, maxPrice)
        if (words && !plain) {
            listings = listings.findAll { com.sboxmarket.util.SearchWords.matches(words, it.item?.name, it.item?.category, it.item?.rarity) }
        }

        // JPQL returns price ASC; flip/sort in-memory for the non-default
        // cases. After the WHERE filter the result set is small so the
        // O(k log k) sort is cheap.
        def sorted = new ArrayList<Listing>(listings)
        switch (sort) {
            case 'price_asc':
                // The query orders by l.price, which for a bid-on auction
                // is its starting price; cards and the price filter use the
                // current bid. Sort on the price the card shows.
                sorted.sort { a, b -> (shownPrice(a) <=> shownPrice(b)) ?: ((a.id ?: 0L) <=> (b.id ?: 0L)) }
                break
            case 'price_desc':
                sorted.sort { a, b -> (shownPrice(b) <=> shownPrice(a)) ?: ((a.id ?: 0L) <=> (b.id ?: 0L)) }
                break
            case 'newest':
                sorted.sort { a, b -> b.listedAt <=> a.listedAt }
                break
            case 'rarity':
                sorted.sort { a, b -> a.item.supply <=> b.item.supply }
                break
            case 'ending_soon':
                // Auction rows with the nearest expiresAt first; BUY_NOW
                // rows (no expiresAt) and auctions missing the field sort
                // to the bottom. Ties break by price ASC so two auctions
                // ending the same minute still have the cheaper one
                // visible first. CSFloat surfaces this as "Ending soonest"
                // and it's the main way buyers find last-call auctions.
                sorted.sort { a, b ->
                    def aEnd = (a?.listingType == 'AUCTION' && a?.expiresAt != null) ? a.expiresAt : Long.MAX_VALUE
                    def bEnd = (b?.listingType == 'AUCTION' && b?.expiresAt != null) ? b.expiresAt : Long.MAX_VALUE
                    def cmp = aEnd <=> bEnd
                    cmp != 0 ? cmp : (a.price <=> b.price)
                }
                break
            case 'discount':
                // Deepest % discount vs catalogue steamPrice first. Items
                // with no steamPrice reference (or where price >= steamPrice)
                // get a 0% discount and sort to the bottom. Breaks ties by
                // ascending price so two identical-discount rows still have
                // the cheaper one visible first. Previously the backend had
                // no case here — the whitelisted sort=discount silently fell
                // through to the JPQL price-ASC default, so "Sort by deepest
                // discount" in the UI returned items ordered by price.
                sorted.sort { a, b ->
                    def cmp = discountRatio(b) <=> discountRatio(a)
                    cmp != 0 ? cmp : (a.price <=> b.price)
                }
                break
            case 'popularity':
                // Most-traded items first (batch 405). Uses the catalogue's
                // platform-wide totalSold counter bumped on every
                // PurchaseService.buy / BidService.settle, so it reflects
                // actual buyer activity rather than any static editorial
                // ranking. Items with zero sales fall to the bottom; ties
                // break by price ASC so the cheapest hot listing bubbles
                // up on a popular item with multiple listings.
                sorted.sort { a, b ->
                    def aSold = (a?.item?.totalSold ?: 0) as long
                    def bSold = (b?.item?.totalSold ?: 0) as long
                    def cmp = bSold <=> aSold
                    cmp != 0 ? cmp : (a.price <=> b.price)
                }
                break
            case 'views':
                // Most-viewed items first (batch 410). Uses the V46
                // `items.view_count` counter bumped on every
                // `GET /api/items/{id}` hit — reflects browser interest,
                // not buy volume. Complements `popularity` (completed
                // sales) by surfacing items people are CURIOUS about
                // even if they haven't converted yet. Zero-view items
                // fall to the bottom; ties break by price ASC.
                sorted.sort { a, b ->
                    def aView = (a?.item?.viewCount ?: 0) as long
                    def bView = (b?.item?.viewCount ?: 0) as long
                    def cmp = bView <=> aView
                    cmp != 0 ? cmp : (a.price <=> b.price)
                }
                break
            default:
                break
        }
        sorted
    }

    /** Discount ratio for a listing — 0..1 where 0 means no discount (or
     *  no Steam reference price) and 1 means free. Safe against null
     *  steamPrice / price and against price >= steamPrice (returns 0 in
     *  both cases so those rows don't outrank real discounts).
     *
     *  AUCTION rows return 0: an auction's `price` is the *starting bid*,
     *  not a binding sale price, so a $0.01-opener auction would otherwise
     *  read as ~100% off and dominate the discount sort even though its
     *  live bid may be at or above the Steam reference. This matches the
     *  `findTopDeals` repo query, which is already BUY_NOW-only. */
    private static BigDecimal discountRatio(Listing l) {
        if (l == null) return BigDecimal.ZERO
        if (l.listingType == 'AUCTION') return BigDecimal.ZERO
        def steam = l.item?.steamPrice
        def price = l.price
        if (steam == null || price == null) return BigDecimal.ZERO
        if (steam <= BigDecimal.ZERO || price <= BigDecimal.ZERO) return BigDecimal.ZERO
        if (price >= steam) return BigDecimal.ZERO
        // Use explicit-scale divide() — bare `/` on BigDecimal calls
        // divide(BigDecimal) with no scale, which throws ArithmeticException
        // ("Non-terminating decimal expansion") on quotients like 1/3.
        // setScale() after a throwing divide never gets a chance to run.
        (steam - price).divide(steam, 6, java.math.RoundingMode.HALF_UP)
    }

    /** Rows in one answer of /api/listings/item/{id}; api.js asks for the
     *  next page while it gets this many (ITEM_PAGE there). */
    static final int ITEM_PAGE = 200

    List<Listing> getListingsForItem(Long itemId, Collection<Long> blockedSellerIds, int page) {
        listingRepository.findPageForItem(itemId, blockedSellerIds ?: [-1L],
            org.springframework.data.domain.PageRequest.of(page, ITEM_PAGE))
    }

    Listing getById(Long id) {
        listingRepository.findById(id).orElseThrow { new NoSuchElementException("Listing not found: $id") }
    }

    /** Null-safe lookup for paths that want to probe without throwing —
     *  e.g. the single-buy price-match guard (batch 323) short-circuits
     *  to NotFoundException at PurchaseService if the listing is missing
     *  anyway. */
    Listing findById(Long id) {
        if (id == null) return null
        listingRepository.findById(id).orElse(null)
    }

    /** Batch lookup for the cart freshness probe. Returns only the
     *  rows that still exist; callers line up their own input list
     *  against the result to detect missing ids. */
    List<Listing> findByIds(Collection<Long> ids) {
        if (ids == null || ids.isEmpty()) return []
        listingRepository.findAllById(ids).toList()
    }

    @Transactional
    Listing save(Listing listing) {
        def saved = listingRepository.save(listing)
        updateItemFloorPrice(listing.item.id)
        // Deferred so a tryMatch → buy() failure can't rollback-poison
        // THIS save's tx. Same rationale as SellService.relist (4f55f92):
        // the per-row catch absorbs the throw but Spring Data's save proxy
        // has already marked the shared tx rollback-only; at commit
        // UnexpectedRollbackException then nukes the listing INSERT.
        deferOrRun { buyOrderService.tryMatch(saved) }
        saved
    }

    @Transactional
    int setAwayMode(Long sellerUserId, boolean hidden, Long awayUntil = null) {
        // Persist the optional resume timestamp so the scheduled sweep
        // knows when to flip listings back. Clear it when the seller
        // toggles back manually OR when they kick off a fresh
        // indefinite away (no `awayUntil` supplied).
        if (steamUserRepository != null) {
            try {
                def user = steamUserRepository.findById(sellerUserId).orElse(null)
                if (user != null) {
                    if (hidden) {
                        // Reject impossible "until" values — past or
                        // > 90 days into the future. The frontend
                        // already validates but defence in depth.
                        if (awayUntil != null) {
                            def now = System.currentTimeMillis()
                            def maxAhead = now + (90L * 24L * 60L * 60L * 1000L)
                            if (awayUntil <= now) {
                                throw new BadRequestException('AWAY_UNTIL_PAST',
                                    "'until' must be in the future")
                            }
                            // The date picker offers day 90 and the client
                            // snaps it to 23:59 local time, which lands up
                            // to two days past the limit depending on the
                            // time zone. Clamp that last day instead of
                            // rejecting the latest date the picker shows.
                            def graceMs = 2L * 24L * 60L * 60L * 1000L
                            if (awayUntil > maxAhead + graceMs) {
                                throw new BadRequestException('AWAY_UNTIL_TOO_FAR',
                                    "'until' must be within 90 days from now")
                            }
                            if (awayUntil > maxAhead) awayUntil = maxAhead
                        }
                        user.awayModeUntil = awayUntil
                    } else {
                        // Manual flip-back ⇒ clear any pending expiry.
                        user.awayModeUntil = null
                    }
                    steamUserRepository.save(user)
                }
            } catch (BadRequestException b) { throw b }
            catch (Exception e) {
                log.warn("setAwayMode user-row update failed for ${sellerUserId}: ${e.message}")
            }
        }
        // Away mode never hides an auction that already has bids: hidden
        // auctions reject new bids but still settle, so rivals would be
        // frozen out while the leader wins at today's price.
        // It also only touches its own rows: going away marks the rows it
        // hides, and coming back un-hides only those, so a listing the
        // seller hid by hand stays hidden (and doesn't read as "away").
        def active = listingRepository.findActiveBySeller(sellerUserId) ?: []
        // Listings waiting for their bot deposit are marked too, so they go on
        // sale hidden, and away mode stays on while nothing else is listed.
        def waiting = listingRepository.findPendingEscrowBySeller(sellerUserId) ?: []
        def listings = hidden
            ? active.findAll {
                !Boolean.TRUE.equals(it.hidden) &&
                !(it.listingType == 'AUCTION' && (it.bidCount ?: 0) > 0)
              }
            : awayHiddenRows(active)
        def held = hidden ? waiting.findAll { !Boolean.TRUE.equals(it.hidden) } : markedAway(waiting)
        // Away without a return date is stored on the rows it hides. With none
        // the switch turned itself off again, and what the seller listed next
        // went on sale in public.
        if (hidden && awayUntil == null && listings.isEmpty() && held.isEmpty() &&
                awayHiddenRows(active).isEmpty() && markedAway(waiting).isEmpty()) {
            throw new BadRequestException('AWAY_NEEDS_DATE',
                'You have nothing to hide right now, so Away Mode needs a return date to stay on.')
        }
        (listings + held).each {
            it.hidden = hidden
            it.tradeLink = hidden ? AWAY_MARKER : null
        }
        listingRepository.saveAll(listings + held)
        if (!hidden) rematchUnhidden(listings)
        // Re-compute the denormalised Item.lowestPrice for every item a
        // hidden-or-unhidden listing touches. Without this, an item
        // whose public floor WAS this seller's now-hidden listing keeps
        // showing the stale price on the marketplace grid card.
        def touched = new HashSet<Long>()
        listings.each { if (it.item?.id != null) touched.add(it.item.id) }
        touched.each { updateItemFloorPrice(it) }   // not caught: see bulkAdjustPrices
        listings.size() + held.size()
    }

    /**
     * Top-N most-watched items site-wide, projected to the cheapest
     * active listing per item. Drives the "Most watched" social-proof
     * rail on the marketplace homepage. Skips items that have zero
     * active listings — clicking "Most watched" should never land on
     * an out-of-stock item with no buy option.
     *
     * Padding strategy: pull 2× the requested rows from the watcher
     * aggregate so we have headroom to skip rows with no active
     * listing. Falls back to whatever count we found.
     */
    List<Listing> findMostWatched(int limit) {
        if (watchlistItemRepository == null) return []
        int lim = Math.min(Math.max(1, limit), 30)
        rail("watched $lim", lim) { chooseMostWatched(lim) }
    }

    private List<Listing> chooseMostWatched(int lim) {
        def rows = watchlistItemRepository.findTopWatchedItemIds(
            org.springframework.data.domain.PageRequest.of(0, lim * 2))
        if (rows == null || rows.isEmpty()) return []
        projectCheapestPerItem(rows.collect { it[0] as Long }, lim)
    }

    /**
     * Shared projection for the homepage rails: given an ORDERED list of
     * candidate item ids, return the cheapest active visible listing for
     * each (in the same order), skipping items with no active listing,
     * capped at `lim`. One bulk `findActiveForItemIds` round-trip instead
     * of one `findCheapestForItem` per id — the N+1 the homepage rails
     * were paying (batch 1089). Preserves the candidate order (the rail's
     * ranking) and de-dupes repeated item ids.
     */
    private List<Listing> projectCheapestPerItem(List<Long> candidateItemIds, int lim) {
        if (candidateItemIds == null) return []
        def ordered = []
        def seen = new HashSet<Long>()
        for (Long id : candidateItemIds) {
            if (id != null && seen.add(id)) ordered << id
        }
        if (ordered.isEmpty()) return []
        // Flat list ordered by (item.id, price) — first row seen per
        // item id is that item's cheapest active listing.
        def cheapestByItem = [:] as Map<Long, Listing>
        (listingRepository.findActiveForItemIds(ordered) ?: []).each { Listing l ->
            def iid = l?.item?.id
            if (iid != null && !cheapestByItem.containsKey(iid)) {
                cheapestByItem[iid] = l
            }
        }
        def out = []
        for (Long id : ordered) {
            if (out.size() >= lim) break
            def l = cheapestByItem[id]
            if (l != null) out << l
        }
        out
    }

    /**
     * Top-N items by lifetime viewCount (batch 412). Same shape contract
     * as `findMostWatched` — projects to the cheapest active listing per
     * item so clicking the rail always lands on something buyable. Skips
     * items without any active listing. Pulls 2× the requested rows from
     * the view aggregate so listing-less items don't short-change the
     * visible count.
     */
    List<Listing> findMostViewed(int limit) {
        if (itemRepository == null) return []
        int lim = Math.min(Math.max(1, limit), 30)
        rail("viewed $lim", lim) { chooseMostViewed(lim) }
    }

    private List<Listing> chooseMostViewed(int lim) {
        def rows = itemRepository.findTopViewedItemIds(
            org.springframework.data.domain.PageRequest.of(0, lim * 2))
        if (rows == null || rows.isEmpty()) return []
        projectCheapestPerItem(rows.collect { it[0] as Long }, lim)
    }

    /** Bulk recent-sales count per item — passes through to the repo's
     *  V1+ aggregate query (batch 288). Caller filters input + cutoff. */
    List<Object[]> countRecentSalesByItemIds(List<Long> itemIds, long since) {
        if (itemIds == null || itemIds.isEmpty()) return []
        listingRepository.countRecentSalesByItemIds(itemIds, since)
    }

    /**
     * Top-N hottest items over a rolling window, projected to the
     * cheapest active listing per item. Drives the "Hot right now"
     * homepage rail (batch 289). Skips items with no active listings —
     * clicking the rail should never land on a stockless item.
     *
     * Pads the candidate pool to 2× the requested rows to compensate
     * for items that sold but have no fresh listing. Mirrors the
     * `findMostWatched` strategy from batch 274.
     *
     * Batch 955 — fallback chain. On a cold-start marketplace with no
     * sales in the window, falling straight to `[]` hid the rail on
     * the homepage — visitors landed on a site that looked dead. Now
     * if no recent sales exist we fall back to (1) most-watched, then
     * (2) most-viewed, so the rail always has curated content. The
     * heading still says "Hot right now" because every fallback signal
     * is a real engagement proxy. De-duplicates by item id across the
     * fallback chain so the same item doesn't appear twice if it's
     * both most-watched and most-viewed.
     */
    List<Listing> findHottest(int limit, int days = 7) {
        int lim = Math.min(Math.max(1, limit), 30)
        int win = Math.min(Math.max(1, days), 30)
        rail("hottest $lim $win", lim) { chooseHottest(lim, win) }
    }

    private List<Listing> chooseHottest(int lim, int win) {
        long since = System.currentTimeMillis() - (win * 24L * 60L * 60L * 1000L)
        def rows = listingRepository.findTopSoldItemIds(
            since, org.springframework.data.domain.PageRequest.of(0, lim * 2))
        def out = []
        def seenItemIds = new HashSet<Long>()
        if (rows != null && !rows.isEmpty()) {
            // One bulk round-trip for the cheapest active listing per
            // sold-item id (was one findCheapestForItem per id).
            projectCheapestPerItem(rows.collect { it[0] as Long }, lim).each { Listing l ->
                def itemId = l?.item?.id
                if (itemId != null && seenItemIds.add(itemId)) out << l
            }
        }
        if (out.size() >= lim) return out
        // Fallback 1: most-watched items site-wide. Same projection
        // shape (cheapest active listing per item) so the rail renders
        // without any frontend branching.
        try {
            def watched = findMostWatched(lim * 2)
            for (Listing l : (watched ?: [])) {
                if (out.size() >= lim) break
                def itemId = l?.item?.id
                if (itemId == null || !seenItemIds.add(itemId)) continue
                out << l
            }
        } catch (Exception ignore) {}
        if (out.size() >= lim) return out
        // Fallback 2: most-viewed items. Last-resort signal so the rail
        // still paints on a brand-new install with zero sales + zero
        // watchlist activity.
        try {
            def viewed = findMostViewed(lim * 2)
            for (Listing l : (viewed ?: [])) {
                if (out.size() >= lim) break
                def itemId = l?.item?.id
                if (itemId == null || !seenItemIds.add(itemId)) continue
                out << l
            }
        } catch (Exception ignore) {}
        out
    }

    /** Marks a listing hidden by away mode, in the otherwise unused
     *  `trade_link` column (no schema change). Cleared whenever the
     *  seller sets `hidden` on that listing themselves. */
    static final String AWAY_MARKER = 'AWAY'

    /** The rows coming back from away mode. Rows hidden before the marker
     *  existed carry none: when nothing is marked and every active row is
     *  hidden, that is the old whole-stall away state, so all come back. */
    private static List<Listing> awayHiddenRows(List<Listing> active) {
        def marked = markedAway(active)
        if (!marked.isEmpty()) return marked
        if (isLegacyAwayStall(active)) return active
        []
    }

    private static List<Listing> markedAway(List<Listing> rows) {
        rows.findAll { Boolean.TRUE.equals(it.hidden) && it.tradeLink == AWAY_MARKER }
    }

    /** When the away marker started being written (2026-10-09 00:00 UTC).
     *  Away mode has marked every row it hid since then. */
    static final long AWAY_MARKER_SINCE = 1791504000000L

    /** The pre-marker whole-stall away state: every active row hidden and
     *  every one listed before the marker existed. A stall whose rows the
     *  seller hid by hand after that date is not "away"; reading it as away
     *  showed Away ON and coming back un-hid listings hidden on purpose. */
    static boolean isLegacyAwayStall(List<Listing> active) {
        !active.isEmpty() &&
            active.every { Boolean.TRUE.equals(it.hidden) } &&
            active.every { it.listedAt != null && it.listedAt < AWAY_MARKER_SINCE }
    }

    /** Legacy whole-stall away state for a seller (see isLegacyAwayStall). */
    boolean isLegacyAwayStallFor(Long sellerUserId) {
        if (sellerUserId == null) return false
        def active = listingRepository.findActiveBySeller(sellerUserId) ?: []
        active.every { !(Boolean.TRUE.equals(it.hidden) && it.tradeLink == AWAY_MARKER) } &&
            isLegacyAwayStall(active)
    }

    /** Listings that become visible again can now fill a standing buy
     *  order (matching skips hidden rows), so offer them to the engine
     *  the way a fresh listing is. Deferred like save(). */
    private void rematchUnhidden(List<Listing> rows) {
        rows.each { offerToBuyOrders(it) }
    }

    /** A cut can bring a listing under somebody's saved-search price or price
     *  alert for the first time. Deferred: never on the seller's transaction. */
    void notifyBuyersOfPriceCut(Listing l, BigDecimal oldPrice) {
        if (l?.price == null || oldPrice == null || l.price >= oldPrice) return
        listingAlertService?.announcePriceCut(l, oldPrice)
    }

    /** Lowest price and listed flag again, for a listing that became buyable
     *  outside this service. Deferred like save(). */
    void refreshFloor(Long itemId) {
        if (itemId != null) deferOrRun { updateItemFloorPrice(itemId) }
    }

    /** A listing that became buyable outside this service (a bot deposit
     *  going live) is offered to standing buy orders the way a fresh listing
     *  is. Deferred like save(). Auctions never fill buy orders. */
    void offerToBuyOrders(Listing l) {
        if (buyOrderService == null || l == null || l.listingType == 'AUCTION') return
        deferOrRun { buyOrderService.tryMatch(l) }
    }

    /** Away mode covers what goes on sale while the seller is away too (a new
     *  listing, a relist, a bot deposit landing): it waits hidden with the
     *  rest of the stall and comes back with it. Without this an away seller
     *  sold items nobody was there to send. */
    void hideIfSellerAway(Listing l) {
        if (l?.sellerUserId == null || !(l.status in ['ACTIVE', 'PENDING_ESCROW']) || Boolean.TRUE.equals(l.hidden)) return
        if (!isAway(l.sellerUserId)) return
        l.hidden = true
        l.tradeLink = AWAY_MARKER
    }

    boolean isAway(Long sellerUserId) {
        if (sellerUserId == null) return false
        Long until = steamUserRepository?.findById(sellerUserId)?.orElse(null)?.awayModeUntil
        (until != null && until > System.currentTimeMillis()) || countAwayHiddenActive(sellerUserId) > 0L
    }

    /** Listings away mode is currently hiding, waiting deposits included. */
    long countAwayHiddenActive(Long sellerUserId) {
        if (sellerUserId == null) return 0L
        listingRepository.countAwayHiddenActiveBySeller(sellerUserId)
    }

    /** Count of the seller's active listings that are currently hidden
     *  (away mode is on for them). Drives the My Stall "you're on
     *  vacation" indicator — derived from the rows themselves so it
     *  reflects the truth even after a manual mid-vacation un-hide of
     *  one row. */
    long countHiddenActive(Long sellerUserId) {
        // Batch 1013 — indexed COUNT instead of hydrating every
        // seller row just to filter .hidden in memory.
        if (sellerUserId == null) return 0L
        listingRepository.countHiddenActiveBySeller(sellerUserId)
    }

    /** Hourly sweep: any user with `away_mode_until <= now` gets every
     *  active listing flipped back to visible and the column cleared.
     *  Idempotent — the cleared column means a second sweep does
     *  nothing for the same user. Each user runs in its own transaction:
     *  one shared transaction meant a single optimistic-lock conflict
     *  (a seller editing a listing mid-sweep) rolled back every user in
     *  the tick, so nobody came back from away mode. */
    @org.springframework.scheduling.annotation.Scheduled(fixedDelay = 15L * 60L * 1000L,
                                                          initialDelay = 60_000L)
    void sweepExpiredAwayMode() {
        if (steamUserRepository == null) return
        def now = System.currentTimeMillis()
        def expired = steamUserRepository.findExpiredAwayMode(now)
        if (expired.isEmpty()) return
        log.info("Vacation-mode sweep: ${expired.size()} user(s) past their resume time, un-hiding")
        expired.each { user ->
            try {
              inOwnTransaction {
                // Only the rows away mode hid; hand-hidden ones stay hidden.
                def listings = awayHiddenRows(listingRepository.findActiveBySeller(user.id) ?: [])
                listings.each { it.hidden = false; it.tradeLink = null }
                if (!listings.isEmpty()) {
                    listingRepository.saveAll(listings)
                    rematchUnhidden(listings)
                }
                // Still waiting for their bot deposit: they go on sale in view again.
                def held = markedAway(listingRepository.findPendingEscrowBySeller(user.id) ?: [])
                held.each { it.hidden = false; it.tradeLink = null }
                if (!held.isEmpty()) listingRepository.saveAll(held)
                user.awayModeUntil = null
                steamUserRepository.save(user)
                // Re-compute the denormalised Item.lowestPrice / isListed
                // for every item these un-hidden listings touch — same
                // fix as the manual setAwayMode path (batch 306). Without
                // it, a listing that WAS the public floor before vacation
                // hid it stays excluded from the catalogue grid price
                // until some unrelated listing mutation happens to
                // re-trigger the aggregate. Best-effort per item.
                def touched = new HashSet<Long>()
                listings.each { if (it.item?.id != null) touched.add(it.item.id) }
                touched.each { itemId ->
                    try { updateItemFloorPrice(itemId) } catch (Exception ignore) {}
                }
              }
            } catch (Exception e) {
                log.warn("sweepExpiredAwayMode failed for user ${user.id}: ${e.message}")
            }
        }
    }

    /** REQUIRES_NEW when a transaction manager is wired (production), inline
     *  otherwise (unit specs). A throw rolls back only this unit of work. */
    private void inOwnTransaction(Closure work) {
        if (transactionManager == null) { work(); return }
        def tt = new TransactionTemplate(transactionManager)
        tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        tt.executeWithoutResult { work() }
    }

    @Transactional
    Listing createListing(Listing listing) {
        // Double-list TOCTOU guard. /api/steam/list[-bulk] do a check-then-
        // insert (existsBySellerUserIdAndAssetIdAndStatusIn → createListing)
        // with NO DB uniqueness backstop — V250's index is intentionally
        // non-unique (terminal / legacy rows legitimately share asset_id). So
        // two concurrent same-asset POSTs (two tabs / a scripted double-submit
        // that bypasses the client latch) could BOTH pass the controller's
        // exists-check before either INSERTed → one physical Steam asset listed
        // twice → both can sell → the seller is paid twice for one
        // undeliverable copy (or a buyer is stranded → refund/dispute). Close
        // it HERE at the shared INSERT choke point: pessimistically lock the
        // seller's row so their concurrent list attempts serialize, then
        // re-check the duplicate under the lock. Only Steam-asset listings
        // (assetId set) are guarded; system / non-Steam listings (null assetId)
        // skip it. Per-seller lock → no cross-seller contention; multi-pod-safe.
        // The controller's pre-check stays as a cheap friendly fast-path for the
        // common sequential-relist case; this is the atomic backstop for the race.
        if (listing.sellerUserId != null && listing.assetId != null && steamUserRepository != null) {
            steamUserRepository.findByIdForUpdate(listing.sellerUserId)
            if (listingRepository.existsBySellerUserIdAndAssetIdAndStatusIn(
                    listing.sellerUserId, listing.assetId,
                    ['ACTIVE', com.sboxmarket.service.SteamEscrowService.STATUS_PENDING_ESCROW])) {
                throw new BadRequestException("ALREADY_LISTED",
                    "You already have an active listing for this item. Cancel it before listing it again.")
            }
            // A sold copy stays in the seller's Steam inventory until they
            // send it. Listing it again would sell one skin to two buyers.
            if ((tradeRepository?.findUndeliveredAssetIdsBySeller(listing.sellerUserId) ?: []).contains(listing.assetId)) {
                throw new BadRequestException("ALREADY_SOLD",
                    "You already sold this item and still have to send it. Finish or cancel that sale in Profile → Trades first.")
            }
            // An earlier listing of this copy that was handed back must leave
            // the Platform Inventory, or it could be put on sale beside this one.
            (listingRepository.findHandedBack(listing.sellerUserId, listing.assetId) ?: []).each {
                it.status = 'RELISTED'
                listingRepository.save(it)
            }
        }
        hideIfSellerAway(listing)
        def saved = listingRepository.save(listing)
        updateItemFloorPrice(listing.item.id)
        // Deferred — same rationale as save() above and SellService.relist
        // (4f55f92). tryMatch's inner buy() reads the listing by id; under
        // READ_COMMITTED a sibling REQUIRES_NEW tx wouldn't see this
        // uncommitted INSERT, so we have to defer until afterCommit when
        // the row is durably visible and a buy() failure rolls back only
        // its own inner tx.
        deferOrRun { buyOrderService.tryMatch(saved) }
        // Tell other sellers of this item priced above it that they were
        // undercut. Skips itself while the listing waits on its deposit.
        // Deferred AFTER the tryMatch above (registered later, so it runs
        // later) and reads the row back, so a listing a standing buy order
        // just filled pings nobody about a copy that is already sold.
        final Long _pingListingId = saved.id
        if (sellerMarketPingService != null && _pingListingId != null) {
            deferOrRun {
                def current = listingRepository.findById(_pingListingId)?.orElse(null)
                if (current != null) sellerMarketPingService.notifyUndercut(current)
            }
        }
        // Followers, saved searches and price alerts, one message per buyer.
        listingAlertService?.announce(saved)
        saved
    }

    List<Listing> findActiveBySeller(Long sellerUserId) {
        listingRepository.findActiveBySeller(sellerUserId)
    }

    /** Paged variant — caps the hydrated set for the /my-stall endpoint
     *  so a prolific seller with thousands of active listings doesn't
     *  force the server to JOIN-FETCH every row. Clamped [1, 500]. */
    List<Listing> findActiveBySeller(Long sellerUserId, int limit) {
        if (sellerUserId == null) return []
        int cap = Math.max(1, Math.min(limit, 500))
        listingRepository.findActiveBySellerPaged(sellerUserId,
            org.springframework.data.domain.PageRequest.of(0, cap)) ?: []
    }

    /** Indexed COUNT — used by the public-stall controller for the
     *  away-mode derivation so we don't hydrate every Listing row just
     *  to call .size() on it. */
    long countActiveBySeller(Long sellerUserId) {
        if (sellerUserId == null) return 0L
        listingRepository.countActiveBySeller(sellerUserId)
    }

    /** Most-recent listedAt across the seller's ACTIVE listings. Null
     *  when they have none. Feeds the stall-hero "Last listed Xh ago"
     *  trust signal (batch 1045). */
    Long lastListedAtBySeller(Long sellerUserId) {
        if (sellerUserId == null) return null
        listingRepository.findLastListedAtBySeller(sellerUserId)
    }

    /** "More from this seller" feed for the item-detail modal — visible
     *  active listings from the same seller, excluding the item the
     *  user is currently looking at. Empty list for system listings
     *  (uid null) or zero-other-listings sellers. Caller-bounded cap,
     *  clamped to [1, 30] so a crafted query can't dump the whole
     *  stall. */
    List<Listing> findOtherActiveBySeller(Long sellerUserId, Long excludeItemId, int limit) {
        if (sellerUserId == null || excludeItemId == null) return []
        int cap = Math.max(1, Math.min(limit, 30))
        listingRepository.findOtherActiveBySeller(sellerUserId, excludeItemId,
            org.springframework.data.domain.PageRequest.of(0, cap))
    }

    List<Listing> findActiveVisibleBySeller(Long sellerUserId) {
        listingRepository.findActiveVisibleBySeller(sellerUserId)
    }

    /** Paged variant — the public /api/listings/stall/{userId} endpoint
     *  uses this to cap the hydrated set so a prolific seller's stall
     *  page doesn't ship thousands of rows to every visitor. Clamped
     *  [1, 500], matching the MyStall display cap (batch 1033). */
    List<Listing> findActiveVisibleBySeller(Long sellerUserId, int limit) {
        if (sellerUserId == null) return []
        int cap = Math.max(1, Math.min(limit, 500))
        listingRepository.findActiveVisibleBySellerPaged(sellerUserId,
            org.springframework.data.domain.PageRequest.of(0, cap)) ?: []
    }

    /** Auctions ending within a window. Thin pass-through to the repo so
     *  the controller stays test-friendly (can mock the service instead of
     *  wiring a full repository). */
    List<Listing> findAuctionsEndingBefore(Long now, Long deadline) {
        listingRepository.findAuctionsEndingBefore(now, deadline)
    }

    /** Newest active listings, capped. Drives the homepage "Just listed"
     *  rail. Hidden rows are excluded at the SQL layer now (batch 307),
     *  and the cap is the query's own limit. */
    List<Listing> findNewestActive(int cap) {
        listingRepository.findNewestActive(
            org.springframework.data.domain.PageRequest.of(0, cap))
    }

    private final com.sboxmarket.util.SellerFigureCache<Map> finishedSales = new com.sboxmarket.util.SellerFigureCache<>()

    /** Finished sales for the public stall: `total`, `last24h`, `last7d`,
     *  `last30d` and `lastSoldAt` (null without sales). Sales still in escrow
     *  are left out. A big seller's are up to 30 s old (SellerFigureCache). */
    Map finishedSalesOf(Long sellerUserId) {
        def known = finishedSales.get(sellerUserId)
        if (known != null) return known
        long now = System.currentTimeMillis(), day = 24L * 60L * 60L * 1000L
        def r = listingRepository.finishedSalesSummary(sellerUserId, now - day, now - 7L * day, now - 30L * day)[0]
        def out = [total: r[0] as Long, last24h: r[1] as Long, last7d: r[2] as Long, last30d: r[3] as Long,
                   lastSoldAt: r[4] as Long]
        finishedSales.put(sellerUserId, out, out.total)
        out
    }

    /** Lifetime sold count for the seller's own My Stall, escrow included. */
    long countSoldBySeller(Long sellerUserId) {
        listingRepository.countSoldBySeller(sellerUserId)
    }

    /** Page of finished sales for the public stall's "Recent sales". */
    List<Listing> findFinishedSalesBySeller(Long sellerUserId, org.springframework.data.domain.Pageable page) {
        listingRepository.findFinishedSalesBySeller(sellerUserId, page)
    }

    /** Page of recent sold listings for a seller. Drives the MyStall
     *  "Sold items" tab. Caller passes a Pageable with a hard cap. */
    List<Listing> findSoldBySeller(Long sellerUserId, org.springframework.data.domain.Pageable page) {
        listingRepository.findSoldBySeller(sellerUserId, page)
    }

    /** Top sellers — [{userId, soldCount, buyerCount}], most different buyers
     *  first. Rows arrive in that order, so dropping those under the buyer
     *  floor here loses nobody who should be in the page. Callers hydrate
     *  user + rating data. Once the page stands for many sales it is up to
     *  30 s old (SellerFigureCache): this reads every sale ever made. */
    List<Map> topSellers(long minSold, int limit) {
        String key = "$minSold/$limit"
        def known = topSellerRows.get(key)
        if (known != null) return known
        def rows = listingRepository.topSellers(
            minSold, org.springframework.data.domain.PageRequest.of(0, limit))
        def out = rows.findAll { r -> (r[2] as Long) >= SellerVerifiedRule.MIN_BUYERS }
            .collect { r -> [userId: r[0] as Long, soldCount: r[1] as Long, buyerCount: r[2] as Long] }
        topSellerRows.put(key, out, (out.sum { it.soldCount } ?: 0L) as long)
        out
    }

    private final com.sboxmarket.util.SellerFigureCache<List<Map>> topSellerRows = new com.sboxmarket.util.SellerFigureCache<>()

    /** Top deals — active BUY_NOW listings sorted by deepest %
     *  discount vs catalogue steamPrice. Caller gets a cap'd page. */
    List<Listing> findTopDeals(int limit) {
        rail("deals $limit", limit, { Listing l -> l.price < l.item?.steamPrice }) {
            listingRepository.findTopDeals(System.currentTimeMillis() - SteamPriceRules.STALE_AFTER_MS,
                org.springframework.data.domain.PageRequest.of(0, limit))
        }
    }

    // A few seconds inside the minute a browser keeps these answers anyway.
    private final com.sboxmarket.util.RankCache<List<Long>> railPicks = new com.sboxmarket.util.RankCache<>(15_000L)

    /** A home page rail. Choosing its few rows reads every listing or a week of
     *  sales, so a full rail's choice is remembered for some seconds. The rows,
     *  with their prices, are always read now, and chosen again when one has
     *  sold, been hidden or fails `stillFits`. */
    private List<Listing> rail(String key, int size, Closure<Boolean> stillFits = null, Closure<List<Listing>> choose) {
        def known = railPicks.get(key)
        if (known != null) {
            Map<Long, Listing> live = (listingRepository.findVisibleByIds(known) ?: []).collectEntries { [it.id, it] }
            def rows = known.findResults { live[it] } as List<Listing>
            if (rows.size() == known.size() && (stillFits == null || rows.every(stillFits))) return rows
        }
        def rows = choose()
        if (rows != null && rows.size() >= size) railPicks.put(key, rows*.id)
        rows
    }

    private final com.sboxmarket.util.RankCache<List<Long>> latestSales = new com.sboxmarket.util.RankCache<>(10_000L)

    /** The newest sales. Finding them sorts every sale ever made, so which ones
     *  they are is remembered for some seconds; a sale undone since is left out. */
    private List<Listing> recentlySold(int count) {
        String key = "sales $count"
        def known = latestSales.get(key)
        if (known != null) {
            Map<Long, Listing> live = (listingRepository.findSalesByIds(known) ?: []).collectEntries { [it.id, it] }
            return known.findResults { live[it] } as List<Listing>
        }
        def rows = listingRepository.findRecentlySold(org.springframework.data.domain.PageRequest.of(0, count))
        if (rows?.size() == count) latestSales.put(key, rows*.id)
        rows
    }

    /** Platform-wide "Just sold" feed — most-recent SOLD listings across
     *  every seller. Projected to a minimal map so the card renderer
     *  doesn't pull entire Listing entities into the response JSON.
     *  Includes `sellerUserId` alongside the display name so the ticker
     *  can render a clickable link to the seller's stall — previously
     *  the ticker showed the name as plain text with no way to navigate
     *  to the seller.
     *
     *  Over-fetches the raw rows and filters banned sellers out in
     *  Groovy before truncating back to `limit`, matching the Top
     *  Sellers rail's behaviour (batch 352). A banned seller's last
     *  sale dangling on the homepage ticker 30 minutes after the ban
     *  was a quiet gap — ticker IDs + stall link remained navigable
     *  even though the stall itself 404s post-ban.
     */
    List<Map> findRecentSales(int limit) {
        def lim = Math.min(Math.max(limit, 1), 30)
        // Over-fetch by 2x so banned-seller eviction doesn't undershoot.
        // With a 30-row cap and typical <5% ban rate, 60 raw rows almost
        // always yields at least `lim` visible rows.
        def raw = recentlySold(Math.min(lim * 2, 60))
        def bannedIds = new HashSet<Long>()
        if (steamUserRepository != null && !raw.isEmpty()) {
            // One batched probe — existence of a banned flag on the
            // seller. Skips anonymous `sellerUserId == null` rows.
            def uniq = raw*.sellerUserId.findAll { it != null } as Set<Long>
            if (!uniq.isEmpty()) {
                steamUserRepository.findAllById(uniq).each { u ->
                    if (Boolean.TRUE.equals(u.banned)) bannedIds << u.id
                }
            }
        }
        raw.findAll { l -> l.sellerUserId == null || !bannedIds.contains(l.sellerUserId) }
           .take(lim)
           .collect { l ->
            [
                listingId:    l.id,
                itemId:       l.item?.id,
                itemName:     l.item?.name,
                category:     l.item?.category,
                rarity:       l.item?.rarity,
                imageUrl:     l.item?.imageUrl,
                // A settled auction keeps its starting bid in `price`; the
                // hammer price is `currentBid`.
                price:        com.sboxmarket.controller.ItemController.salePrice(l),
                steamPrice:   l.item?.steamPrice,
                soldAt:       l.soldAt,
                sellerName:   l.sellerName,
                sellerUserId: l.sellerUserId
            ]
        }
    }

    /** Apply a percent adjustment to every active non-auction listing owned
     *  by the user. +10 = markup 10%, -5 = 5% discount. Auction listings
     *  are skipped (starting price ≠ current bid once a bid lands). Result
     *  returns the new minimum floor for each touched item so the caller
     *  can recompute displayed prices. With `onlyIds`, just those of the
     *  seller's listings; an id that is not one of his is ignored. */
    @Transactional
    Map bulkAdjustPrices(Long sellerUserId, BigDecimal percent, Collection<Long> onlyIds = null) {
        // Ban gate — ListingController autowires no BanGuard and the
        // PUT /my-stall/bulk-adjust handler hands the request straight to
        // this service, so a banned seller was previously free to mass-
        // discount every active row AND fan PRICE_DROPPED bells out to
        // every cart-holder in the process. SellService.relist /
        // .cancelAllActive (the sibling stall mutators) already gate
        // themselves at the service layer with `banGuard.assertNotBanned`
        // for exactly this reason — bulkAdjustPrices is the last seller-
        // mutation path on this service that wasn't symmetric. Null-safe
        // for unit specs that don't wire BanGuard.
        banGuard?.assertNotBanned(sellerUserId)
        // Defence-in-depth — the HTTP controller (ListingController#bulkAdjustStall)
        // already validates these, but bulkAdjustPrices is a public service
        // method, so scheduled jobs / admin scripts / future callers shouldn't
        // be able to NPE the service with a null percent or wipe every active
        // listing to $0.01 with an unbounded -100%. The cap mirrors the
        // controller's ±50% — single-call ceiling, split larger changes.
        if (percent == null) {
            throw new BadRequestException("INVALID_PERCENT",
                "percent is required (e.g. -5 for a 5% discount)")
        }
        if (percent.abs() > new BigDecimal('50')) {
            throw new BadRequestException("PERCENT_TOO_LARGE",
                "Single adjustment capped at ±50% — split larger changes across multiple passes")
        }
        def active = listingRepository.findActiveBySeller(sellerUserId)
        if (onlyIds != null) active = active.findAll { onlyIds.contains(it.id) }
        // Explicit-scale divide — bare `/` on BigDecimal throws
        // ArithmeticException on non-terminating quotients. A scale of
        // 10 keeps the factor precise enough that the subsequent
        // (l.price * factor).setScale(2) rounding is bit-stable.
        def factor = BigDecimal.ONE + percent.divide(new BigDecimal('100'), 10, java.math.RoundingMode.HALF_UP)
        def touchedItemIds = new HashSet<Long>()
        // Track (listingId, oldPrice, newPrice) so we can fire
        // PRICE_DROPPED pings after the save for listings that went
        // DOWN in price (batch 539).
        def priceDrops = []
        def cutFrom = [:] as Map<Long, BigDecimal>
        int touched = 0, skipped = 0
        // Why each untouched row kept its price, so the seller is not left guessing.
        def kept = []
        active.each { l ->
            if (l.listingType == 'AUCTION') { skipped++; kept << [listingId: l.id, reason: 'AUCTION']; return }
            def newPrice = (l.price * factor).setScale(2, BigDecimal.ROUND_HALF_UP)
            // Respect the same bounds as the single-listing editor.
            if (newPrice < new BigDecimal('0.01')) newPrice = new BigDecimal('0.01')
            if (newPrice > new BigDecimal('100000')) newPrice = new BigDecimal('100000')
            if (newPrice == l.price) {
                skipped++
                kept << [listingId: l.id, reason: percent < BigDecimal.ZERO && l.price <= new BigDecimal('0.01') ? 'LOWEST'
                    : percent > BigDecimal.ZERO && l.price >= new BigDecimal('100000') ? 'HIGHEST' : 'TOO_SMALL']
                return
            }
            // Suppress PRICE_DROPPED bells for HIDDEN rows: PurchaseService.buy
            // rejects every hidden listing with ListingNotAvailableException,
            // so pinging cart-holders to "check out before it sells" points
            // at a row they cannot buy — a misleading bell + dead-end click.
            // The bulk path amplifies this dramatically vs. the single-edit
            // path because a seller bulk-adjusting from away mode is the
            // common case: every active listing is hidden, every fan-out
            // is wasted. Drop them from the priceDrops capture so the
            // downstream fan-out skips them entirely.
            if (newPrice < l.price && !Boolean.TRUE.equals(l.hidden)) {
                priceDrops << [listingId: l.id, itemId: l.item?.id,
                               itemName: l.item?.name, oldPrice: l.price, newPrice: newPrice]
                cutFrom[l.id] = l.price
            }
            l.price = newPrice
            touched++
            if (l.item?.id != null) touchedItemIds.add(l.item.id)
        }
        if (touched > 0) {
            listingRepository.saveAll(active.findAll { it.listingType != 'AUCTION' })
            // Floor prices on touched items must be recomputed so the
            // marketplace grid picks up the new cheapest listing per item.
            // Its query is what writes the new prices, so this is where a second
            // change running at the same moment loses. Never catch that here:
            // the transaction is already lost, and hiding why made it a 500.
            touchedItemIds.each { updateItemFloorPrice(it) }
            // A cut can bring a visible listing under a standing buy
            // order's cap; the single-listing editor re-matches through
            // save(), so the bulk path must too.
            def cutIds = priceDrops.collect { it.listingId } as Set
            rematchUnhidden(active.findAll { cutIds.contains(it.id) })
            active.findAll { cutIds.contains(it.id) }.each { notifyBuyersOfPriceCut(it, cutFrom[it.id]) }
        }
        // PRICE_DROPPED fan-out for cart-holders (batch 539). Mirrors
        // the single-listing editor in ListingController. Cap the
        // fan-out per listing so a mass -50% on 100 listings doesn't
        // spam thousands of bells. Per-row try/catch.
        if (!priceDrops.isEmpty() && cartItemRepository != null && notificationService != null) {
            priceDrops.each { drop ->
                try {
                    def others = cartItemRepository.findOtherUsersWithListing(
                        drop.listingId as Long, sellerUserId) ?: []
                    // A buyer whose offer now meets the price gets that bell instead.
                    others = others - (offerService?.buyersWhoseOfferMeets(drop.listingId as Long, drop.newPrice as BigDecimal) ?: [])
                    if (others.isEmpty()) return
                    def itemName = drop.itemName ?: 'an item in your cart'
                    def itemId = drop.itemId as Long
                    def oldP = drop.oldPrice as BigDecimal
                    def newP = drop.newPrice as BigDecimal
                    def pct = oldP > BigDecimal.ZERO
                        ? ((oldP - newP).divide(oldP, 2, java.math.RoundingMode.HALF_UP)
                               .multiply(new BigDecimal('100'))).intValue()
                        : 0
                    // Drop banned recipients (batch 316/317).
                    def recipients = notificationService.filterActiveRecipients(others.take(50) as List<Long>)
                    recipients.each { uid ->
                        try {
                            notificationService.push(uid, 'PRICE_DROPPED',
                                "Cart item price drop · ${itemName}",
                                "${itemName} dropped from \$${oldP.toPlainString()} to \$${newP.toPlainString()}" +
                                    (pct > 0 ? " (−${pct}%)" : '') + ". Check out before it sells.",
                                drop.listingId as Long,
                                itemId != null ? "/item/${itemId}?listing=${drop.listingId}" : '/cart')
                        } catch (Exception e) {
                            log.warn("PRICE_DROPPED (bulk) push failed for uid=${uid}: ${e.message}")
                        }
                    }
                } catch (Exception e) {
                    log.warn("PRICE_DROPPED (bulk) fan-out failed for listing=${drop.listingId}: ${e.message}")
                }
            }
        }
        // Offer-holders whose pending offer now meets the new ask get the
        // same nudge the single-listing editor sends.
        if (!priceDrops.isEmpty() && offerService != null) {
            priceDrops.each { drop ->
                try {
                    offerService.notifyOfferHoldersOfPriceDrop(drop.listingId as Long,
                        drop.oldPrice as BigDecimal, drop.newPrice as BigDecimal,
                        drop.itemName as String, drop.itemId as Long)
                } catch (Exception e) {
                    log.warn("Offer-holder price-drop fan-out (bulk) failed for listing=${drop.listingId}: ${e.message}")
                }
            }
        }
        [touched: touched, skipped: skipped, kept: kept.take(500), percent: percent]
    }

    List<Listing> findOwnedBy(Long buyerUserId) {
        listingRepository.findOwnedBy(buyerUserId) ?: []
    }

    /** Paged variant — caps the hydrated set so the /inventory endpoint
     *  can't accidentally serialise 10k rows for a long-tenure user. */
    List<Listing> findOwnedBy(Long buyerUserId, int limit) {
        if (buyerUserId == null) return []
        int cap = Math.max(1, Math.min(limit, 500))
        listingRepository.findOwnedByPaged(buyerUserId,
            org.springframework.data.domain.PageRequest.of(0, cap)) ?: []
    }

    /** True row count across the user's inventory — used by the
     *  /inventory endpoint's X-Total-Count header so the modal can
     *  render "Showing most recent 500 of N" when the display cap
     *  is hit. */
    long countOwnedBy(Long buyerUserId) {
        if (buyerUserId == null) return 0L
        listingRepository.countOwnedBy(buyerUserId)
    }

    // Market-stats cache (batch 561). /api/listings/stats is called on
    // every homepage hit + polled by the hero ticker; four DB round-trips
    // per call on a busy site adds up fast. 30-second TTL is fresh
    // enough that the "LIVE SALES" claim isn't a lie but coarse enough
    // that one popular-item spike doesn't flatten Postgres. volatile
    // snapshot + millis timestamp = zero lock contention on the hot path.
    private volatile Map<String, Object> marketStatsCache = null
    private volatile long                marketStatsCacheAt = 0L
    private static final long MARKET_STATS_TTL_MS = 30_000L

    Map<String, Object> getMarketStats() {
        def cached = marketStatsCache
        long cachedAt = marketStatsCacheAt
        long now = System.currentTimeMillis()
        if (cached != null && (now - cachedAt) < MARKET_STATS_TTL_MS) {
            return cached
        }
        // One reader counts; the others wait for its answer instead of all
        // running the same nine aggregates at once.
        synchronized (marketStatsLock) {
            if (marketStatsCache == null || System.currentTimeMillis() - marketStatsCacheAt >= MARKET_STATS_TTL_MS) countMarketStats()
            return marketStatsCache
        }
    }

    private final Object marketStatsLock = new Object()

    private Map<String, Object> countMarketStats() {
        long now = System.currentTimeMillis()
        long since24h = now - 86_400_000L
        long since7d  = now - 7L * 86_400_000L
        def volume = listingRepository.sumVolumeAfter(since24h) ?: BigDecimal.ZERO
        // Batch 1054 — 24h sale count. Paired with volume24h this reads
        // as "N sales totalling $X today" — a richer liveness chip
        // than either figure alone.
        def sold24h = listingRepository.countSoldAfter(since24h) ?: 0L
        // Batch 1056 — 7-day sale count, same shape. Paired with
        // volume7d for the longer-window chip: "$5,000 · 80 sales"
        // reads as a weekly throughput indicator.
        def sold7d  = listingRepository.countSoldAfter(since7d) ?: 0L
        // Batch 1048 — also surface 7d volume as a longer-window trust
        // signal. 24h alone can look soft on a quiet day; a 7d figure
        // smooths the weekly cycle while still reflecting "real current
        // activity". Both share the same indexed sumVolumeAfter query.
        def volume7d = listingRepository.sumVolumeAfter(since7d) ?: BigDecimal.ZERO
        def activeCount = listingRepository.countActive()
        def activeAuctions = listingRepository.countActiveAuctions(now) ?: 0L
        def activeSellers = listingRepository.countActiveSellers() ?: 0L
        def floor = listingRepository.findMinActivePrice() ?: BigDecimal.ZERO
        // Batch 1052 — ceiling + most-recent sale, two more liveness
        // signals. `ceilingPrice` lets the strip render a price RANGE
        // ("from $1 to $1,600") instead of just a floor. `lastSaleAt`
        // drives a "Last sale 5m ago" chip — strongest possible "this
        // marketplace is alive right now" evidence for anon visitors.
        def ceiling = listingRepository.findMaxActivePrice() ?: BigDecimal.ZERO
        def lastSaleAt = listingRepository.findLastSaleAt()

        def snapshot = [
            volume24h    : volume.setScale(2, BigDecimal.ROUND_HALF_UP),
            sold24h      : sold24h,
            volume7d     : volume7d.setScale(2, BigDecimal.ROUND_HALF_UP),
            sold7d       : sold7d,
            activeListings: activeCount,
            activeAuctions: activeAuctions,
            // Batch 1050 — count of DISTINCT sellers with at least one
            // ACTIVE listing. "41 listings from 12 sellers" is a stronger
            // liquidity signal than raw listing count: it tells an anon
            // visitor the marketplace has counterparty diversity, not
            // just one prolific seller stacking rows.
            activeSellers: activeSellers,
            floorPrice   : floor.setScale(2, BigDecimal.ROUND_HALF_UP),
            ceilingPrice : ceiling.setScale(2, BigDecimal.ROUND_HALF_UP),
            lastSaleAt   : lastSaleAt,
        ] as Map<String, Object>
        // Publish order matters — set the map before the timestamp so a
        // concurrent reader can't observe a fresh timestamp with a stale
        // snapshot. volatile writes give us the happens-before guarantee.
        marketStatsCache   = snapshot
        marketStatsCacheAt = now
        snapshot
    }

    /**
     * Record a user report against a listing. One report per (listing, user)
     * pair — repeat clicks are rejected with a clear message so the user knows
     * the first report stuck. Per-user rate limit (20/hour) keeps abuse bounded.
     * Increments the aggregate counter on the listing row so the admin queue
     * can sort by report_count without reading the detail table.
     */
    @Transactional
    Map reportListing(Long listingId, Long reporterUserId, String reason, String note) {
        // Ban gate — the /api/listings/{id}/report endpoint hands the
        // request straight here with zero ban check at the controller
        // (ListingController autowires no BanGuard). Symmetric with
        // ReviewService.leaveReview / replyToReview / deleteReview /
        // voteHelpful and with bulkAdjustPrices above (batch 138/141-143
        // banGuard sweeps): every user-initiated write needs the actor
        // ban-checked at the service layer because controller-level
        // gates are routinely forgotten on new HTTP endpoints. Without
        // this a banned user can still mass-flag every listing on the
        // platform (the rate limit is 20/hour but they can stagger and
        // keep going), inflate report_count + last_reported_at on
        // innocent rows, and burn down admin moderation queue cycles
        // even though their actions are supposed to be neutered. Runs
        // before the listing read so a banned caller never even touches
        // the row. Null-safe for unit specs that don't wire BanGuard.
        banGuard?.assertNotBanned(reporterUserId)
        // Reports on one listing take turns. Unlocked, a double click was a
        // 500, and a second person reporting at the same moment lost the
        // report and was told someone else had bought the listing.
        listingRepository.findByIdForUpdate(listingId)
        def listing = listingRepository.findById(listingId)
            .orElseThrow { new NotFoundException("Listing", listingId) }
        if (listing.sellerUserId != null && listing.sellerUserId == reporterUserId) {
            throw new BadRequestException("SELF_REPORT",
                "You can't report your own listing. Cancel it from My Stall instead.")
        }
        if (listingReportRepository == null) {
            throw new BadRequestException("REPORT_UNAVAILABLE",
                "Reports are temporarily unavailable")
        }
        // The admin queue shows listings that are on the market or in an open
        // trade. Accepting a report on anything else answered "an admin will
        // review it" and no admin ever saw it.
        if (listing.status != 'ACTIVE' && !hasOpenTrade(listingId)) {
            throw new BadRequestException("NOT_ACTIVE",
                "This listing is no longer on the market. If something went wrong with a purchase or a seller, open a support ticket.")
        }
        // One report per (listing, user). Deliberate: we don't surface how
        // many reports a listing has to the reporter, so letting them click
        // again would either inflate the counter or silently no-op — neither
        // is what the button promises. Fail loud instead.
        def existing = listingReportRepository.findByListingIdAndReporterUserId(listingId, reporterUserId)
        if (existing.isPresent()) {
            // Zero live reports with this row on file: staff dismissed it.
            throw new BadRequestException("ALREADY_REPORTED", (listing.reportCount ?: 0) > 0
                ? "You've already reported this listing. Thanks — an admin will review it."
                : "You've already reported this listing, and staff have reviewed it. If there is something new, open a support ticket.")
        }
        def since = System.currentTimeMillis() - 3_600_000L
        def recent = listingReportRepository.countByReporterUserIdAndCreatedAtGreaterThan(reporterUserId, since)
        if (recent >= REPORT_RATE_PER_HOUR) {
            throw new BadRequestException("REPORT_RATE_LIMITED",
                "You've reported too many listings this hour. Try again later.")
        }
        def cleanReason = (reason != null && REPORT_REASONS.contains(reason))
            ? reason : 'Other'
        def cleanNote = textSanitizer != null ? textSanitizer.clean(note, 500) : (note?.take(500))

        def report = new ListingReport(
            listingId:       listingId,
            reporterUserId:  reporterUserId,
            reason:          cleanReason,
            note:            cleanNote,
            createdAt:       System.currentTimeMillis()
        )
        listingReportRepository.save(report)

        listing.reportCount = (listing.reportCount ?: 0) + 1
        listing.lastReportedAt = System.currentTimeMillis()
        listingRepository.save(listing)
        log.warn("User ${reporterUserId} reported listing ${listingId} (${cleanReason}); total reports=${listing.reportCount}")
        [
            id:           listing.id,
            thanks:       "Report received — an admin will review it shortly."
        ]
    }

    /** True while a sale of this listing still holds a buyer's money. */
    private boolean hasOpenTrade(Long listingId) {
        (tradeRepository?.findAllByListingId(listingId) ?: []).any { !(it.state in ['VERIFIED', 'CANCELLED']) }
    }

    List<String> getReportReasons() { REPORT_REASONS }

    private void updateItemFloorPrice(Long itemId) {
        def item = itemRepository.findById(itemId)?.orElse(null)
        if (item) {
            def floor = listingRepository.minPriceForItem(itemId)
            item.lowestPrice = floor ?: BigDecimal.ZERO
            // Keep `isListed` in sync with reality: true iff at least one
            // active non-hidden listing exists. The flag was default-true
            // at create time and never flipped back, so the Database
            // page's "Listed only" filter (batch 235) was effectively a
            // no-op — every item looked "listed" forever. Using the
            // `floor > 0` sentinel piggybacks on the same SQL the floor
            // update just ran, so no extra query.
            item.isListed = (floor != null && floor > BigDecimal.ZERO)
            itemRepository.save(item)
        }
    }
}

package com.sboxmarket.controller

import com.sboxmarket.dto.request.SellListingRequest
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.exception.UnauthorizedException
import com.sboxmarket.model.Listing
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.ListingService
import com.sboxmarket.service.SellerVerifiedRule
import com.sboxmarket.service.PurchaseService
import com.sboxmarket.service.SellService
import com.sboxmarket.util.ListingEnums
import groovy.util.logging.Slf4j
import jakarta.servlet.http.HttpServletRequest
import jakarta.validation.Valid
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.*

/**
 * Thin HTTP adapter for listings. All business logic lives in services:
 *   - ListingService — queries / filters
 *   - PurchaseService — buy flow
 *   - SellService — list-from-inventory / cancel
 */
@RestController
@RequestMapping("/api/listings")
@Slf4j
class ListingController {

    @Autowired ListingService listingService
    @Autowired PurchaseService purchaseService
    @Autowired SellService sellService
    @Autowired WalletRepository walletRepository
    @Autowired SteamUserRepository steamUserRepository
    @Autowired com.sboxmarket.service.TextSanitizer textSanitizer
    @Autowired(required = false) com.sboxmarket.service.ReviewService reviewService
    @Autowired(required = false) com.sboxmarket.service.SellerFollowService sellerFollowService
    @Autowired(required = false) com.sboxmarket.service.OfferService offerService
    @Autowired(required = false) com.sboxmarket.service.TradeService tradeService
    @Autowired(required = false) com.sboxmarket.service.UserBlockService userBlockService
    @Autowired(required = false) com.sboxmarket.service.NotificationService notificationService
    @Autowired(required = false) com.sboxmarket.repository.CartItemRepository cartItemRepository
    @Autowired(required = false) com.sboxmarket.repository.TradeRepository tradeRepository
    @Autowired(required = false) com.sboxmarket.repository.ReviewRepository reviewRepository
    @Autowired(required = false) com.sboxmarket.service.security.AdminAuthorization adminAuthorization
    @Autowired(required = false) com.sboxmarket.service.security.BanGuard banGuard
    // Bot-escrow custody, for explaining WHY a held listing is held (and when
    // it stops being held). Optional so existing specs that wire this
    // controller without it still construct; when absent or the bot is
    // unconfigured, /my-stall/pending-escrow degrades to the bare listing rows
    // it returned before.
    @Autowired(required = false) com.sboxmarket.service.SteamEscrowService steamEscrowService
    @Autowired(required = false) com.sboxmarket.service.SellerTrustService sellerTrustService
    @Autowired(required = false) com.sboxmarket.service.ZeroResultSearchTracker zeroResultSearchTracker
    /** Anonymous shop masking for public listing payloads; absent in unit
     *  specs that build the controller by hand, where nothing is masked. */
    @Autowired(required = false) com.sboxmarket.service.AnonymousShopService anonymousShopService
    @Autowired(required = false) com.sboxmarket.service.FrontPagePictures frontPagePictures
    @Autowired(required = false) com.sboxmarket.service.AuctionFundsService auctionFundsService
    @Autowired(required = false) com.sboxmarket.service.StripeService stripeService
    /** Only on the public demo, where no deposit can be made. */
    @Autowired(required = false) com.sboxmarket.config.PublicDemoFilter publicDemoFilter

    // Batch 659 — canonical enum lists + normaliser live in
    // `com.sboxmarket.util.ListingEnums` (shared with ItemController
    // and DatabaseController). Previous inline copies removed in
    // favour of the single source of truth.

    @GetMapping
    ResponseEntity<?> getListings(
            @RequestParam(required = false, defaultValue = "price_asc") String sort,
            @RequestParam(required = false, defaultValue = "All") String category,
            @RequestParam(required = false, defaultValue = "All") String rarity,
            // Take price bounds as strings and parse manually so a crafted
            // value like `1;SELECT 1` or `1'` becomes a 400 from us instead
            // of a Spring type-coercion 500. GlobalExceptionHandler also
            // traps MethodArgumentTypeMismatchException as a second line of
            // defence in case this parameter ever gets re-typed back to
            // BigDecimal by mistake.
            @RequestParam(required = false) String minPrice,
            @RequestParam(required = false) String maxPrice,
            @RequestParam(required = false) String search,
            // Batch 985 — accept `q` as an alias for `search`. Every
            // other search-capable endpoint (/api/database, /api/items,
            // /api/sellers/search, /api/notifications, /api/loadouts/public)
            // uses `q`; a user who copy-pastes `?q=Hat` from one of those
            // onto /api/listings got silently unfiltered results. Alias
            // preserves the existing `search` contract — only falls
            // through to `q` when `search` is null / blank.
            @RequestParam(required = false) String q,
            @RequestParam(required = false, defaultValue = "All") String listingType,
            @RequestParam(required = false, defaultValue = "100") Integer limit,
            @RequestParam(required = false, defaultValue = "0") Integer offset,
            // The quick filters, named as in the /market address.
            @RequestParam(name = "deals", required = false, defaultValue = "false") boolean dealsOnly,
            @RequestParam(name = "discount", required = false, defaultValue = "0") int minDiscountPct,
            @RequestParam(name = "new", required = false, defaultValue = "false") boolean newOnly,
            @RequestParam(name = "aff", required = false, defaultValue = "false") boolean affordableOnly,
            // "Hide mine": the signed-in viewer's own listings left out. Signed out, no filter.
            @RequestParam(name = "hideMine", required = false, defaultValue = "false") boolean hideMine,
            HttpServletRequest req
    ) {
        // Cap limit defensively — never let a client ask for the entire DB.
        // Cap is 100 (was 500): even once the catalogue grows, `size=99999`
        // can no longer dump every row in one shot.
        //
        // Null-check rather than the `?:` Elvis: `limit` / `offset` carry a
        // String defaultValue so Spring never hands us null, but `?limit=0`
        // arrives as a real Integer 0 — and 0 is Groovy-falsy, so `limit ?:
        // 100` would silently rewrite an explicit `?limit=0` into 100 and
        // hand back the full 100-row page instead of clamping to the
        // documented floor of 1. The same trap bit `?offset=0`, though
        // there the fallback happened to equal the floor so it was benign.
        int safeLimit = Math.min(Math.max(limit != null ? limit : 100, 1), 100)
        int safeOffset = Math.max(offset != null ? offset : 0, 0)
        // Batch 985 — fall through to `q` alias when `search` is null/
        // blank. Keeps the canonical param stable for the frontend + any
        // long-standing integrations, adds the common-convention fallback.
        if ((search == null || search.isBlank()) && q != null && !q.isBlank()) {
            search = q
        }
        // Cap search so a 100kB `search=AAAA…` can't turn into a full-table
        // LIKE scan. Whitelist sort / category / rarity so a crafted value
        // can't smuggle past the service-layer switch.
        if (search != null) {
            // Strip null bytes — Postgres rejects 0x00 in UTF-8 strings
            // with "invalid byte sequence for encoding UTF8". A crafted
            // `?search=%00` from a scanner triggers a 500 without this.
            search = search.replace('\u0000', '').trim()
            if (search.length() > 100) search = search.substring(0, 100)
        }
        // Batch 661 — normalise sort case-insensitively so a share URL
        // carrying `sort=PRICE_ASC` doesn't fall through to the default
        // price_asc fallback on a flipped intent.
        if (sort != null) sort = sort.toLowerCase()
        if (sort != null && !(sort in ['price_asc','price_desc','newest','rarity','discount','ending_soon','popularity','views'])) sort = 'price_asc'
        if (category != null) category = category.replace('\u0000', '')
        if (rarity   != null) rarity   = rarity.replace('\u0000', '')
        if (category != null && category.length() > 40) category = 'All'
        if (rarity   != null && rarity.length()   > 40) rarity   = 'All'
        // Batch 657 / 659 — case-insensitive canonicalisation of enum
        // filters. `?category=hats` or `?rarity=standard` (lowercase)
        // matches despite the DB column being stored as 'Hats' /
        // 'Standard'. Unknown values fall through to 'All' (no filter).
        category = ListingEnums.canonEnum(category, ListingEnums.CATEGORIES, 'All')
        rarity   = ListingEnums.canonEnum(rarity,   ListingEnums.RARITIES,   'All')

        BigDecimal min = parsePriceParam(minPrice, "minPrice")
        BigDecimal max = parsePriceParam(maxPrice, "maxPrice")
        // Tolerate an inverted range — a user dragging the price slider
        // past itself, or a copy-pasted share URL with the bounds the
        // wrong way round, would otherwise hit `price >= min AND price
        // <= max` with min > max and silently get zero results with no
        // explanation. Swap so the obvious intent (a band between the
        // two numbers) is honoured instead of returning an empty grid.
        if (min != null && max != null && min > max) {
            def tmp = min; min = max; max = tmp
        }

        // Batch 656 / 659 — case-insensitive listing-type normaliser.
        // `auction`, `Auction`, `AUCTION` all map to AUCTION. Junk
        // values return null (filter disabled).
        def typeParam = ListingEnums.canonListingType(listingType)
        // Escape SQL LIKE wildcards (% _ \) so a search for a literal `_`
        // or `%` matches that character instead of every listing — the
        // MarketListingPager query carries a matching `ESCAPE '\'` clause.
        def searchEscaped = (search != null && !search.isEmpty()) ? escapeLike(search) : search
        // Block-list filter (batch 345). Signed-in viewers don't see
        // listings from sellers they've blocked. Part of the query, so the
        // page stays full and the total counts what this viewer can see.
        def viewer = req?.session?.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        List<Long> blockedIds = (viewer != null && userBlockService != null) ?
            (userBlockService.blockedIdsFor(viewer) ?: []) : []
        def quick = new com.sboxmarket.service.MarketListingPager.QuickFilters(
            deals: dealsOnly, minDiscountPct: Math.min(Math.max(minDiscountPct, 0), 99), newOnly: newOnly,
            budget: affordableOnly ? spendableBalance(viewer) : null,
            hideSellerId: hideMine ? viewer : null,
            // "Goes to Steam": without the copies SkinBox sells itself, which stay on SkinBox.
            toSteam: req?.getParameter('steam') in ['1', 'true'],
            // The front page's picks: one copy per item, those priced out of line last.
            showcase: 'true' == req?.getParameter('showcase'),
            // The market grid's one card per item, in any sort.
            byItem: 'item' == req?.getParameter('group'))
        // Without paging parameters the answer is the bare rows, so no total is counted.
        boolean bareArray = limit == 100 && offset == 0
        def result = listingService.getActiveListingsPage(sort, category, rarity, min, max,
            searchEscaped, typeParam, blockedIds, safeOffset, safeLimit, quick, !bareArray)
        // A first-page search that finds nothing is a buyer wanting an item
        // nobody sells. Tallied in memory for the staff dashboard. Only a
        // bare search counts: with a category, rarity, price, type or quick filter
        // on, an empty page says nothing about whether anyone sells it.
        boolean narrowed = category != 'All' || rarity != 'All' || min != null || max != null || typeParam != null || quick.any()
        if (safeOffset == 0 && search && !narrowed && zeroResultSearchTracker != null) {
            try {
                // Asked again without the viewer's block list when that list
                // may be what emptied the page: a buyer who blocked the only
                // seller is not a sign that nobody sells it.
                boolean noneListed = result.items.isEmpty() && (blockedIds.isEmpty() ||
                    listingService.getActiveListingsPage(sort, category, rarity, min, max,
                        searchEscaped, typeParam, [], 0, 1).items.isEmpty())
                def requester = req?.getSession(false)?.id ?: req?.remoteAddr
                if (noneListed) zeroResultSearchTracker.record(search, requester)
                else zeroResultSearchTracker.noteFound(search, requester)
            } catch (Exception ignored) { }
        }
        def page = result.items
        // Nobody's block list, no filter: these are the front page's own picks.
        if (quick.showcase && safeOffset == 0 && blockedIds.isEmpty() && !narrowed && !search) {
            frontPagePictures?.remember(page)
        }
        // The market as it opens.
        else if (bareArray && sort == 'price_desc' && blockedIds.isEmpty() && !narrowed && !search && !quick.byItem) {
            frontPagePictures?.rememberMarket(page)
        }
        decorateWithSellerRating(page)
        anonymize(page, viewer)
        // Batch 807 — Cache-Control on the main marketplace list. The
        // response varies by viewer (blocked-seller filter at line 119
        // above) so shared caches would leak; `private` keeps it in the
        // browser only. 10s is a compromise — long enough that rapid
        // back-and-forth between an item modal and the grid skips a
        // round-trip, short enough that a newly-posted listing shows up
        // within the next refresh tick. The 30s soft-poll in app.js
        // already triggers a fresh fetch after the cache window, so the
        // effective staleness remains identical for users who stay on
        // the page.
        // Affordable depends on the balance, which the address doesn't carry: a
        // stored answer would outlive a purchase or a deposit.
        def cache = affordableOnly ? 'private, no-store' : 'private, max-age=10'
        // One row per item, with what the page can't count itself while more pages remain.
        if (result.counts != null && '1' == req?.getParameter('counts')) {
            return ResponseEntity.ok().header('Cache-Control', cache).body([
                items: page, total: result.total, limit: safeLimit, offset: safeOffset,
                listings: result.counts.listings, categories: result.counts.categories, rarities: result.counts.rarities])
        }
        // Return the array directly when no pagination params were used (back-compat with
        // existing frontend); when limit/offset are present, return a PageResponse.
        if (bareArray) {
            return ResponseEntity.ok().header('Cache-Control', cache).body(page)
        }
        ResponseEntity.ok()
            .header('Cache-Control', cache)
            .body([items: page, total: result.total, limit: safeLimit, offset: safeOffset])
    }

    /** What the signed-in viewer can spend, for the Affordable filter: the
     *  balance less the money held for auctions they lead (zero when all of it
     *  is). Read here so it never travels in an address or a log. Null (no
     *  filter) when signed out or with an empty wallet. */
    private BigDecimal spendableBalance(Long viewer) {
        def user = viewer != null ? steamUserRepository.findById(viewer).orElse(null) : null
        def wallet = user != null ? walletRepository.findByUsername("steam_" + user.steamId64) : null
        if (wallet?.balance == null || wallet.balance <= BigDecimal.ZERO) return null
        auctionFundsService != null ? auctionFundsService.free(wallet, viewer) : wallet.balance
    }

    /**
     * Safe parser for a price query param. Returns null for blank, throws a
     * BadRequestException (→ 400) for anything that isn't a non-negative
     * decimal within a reasonable range. This is the chokepoint that kills
     * the SQL-probe DoS reported in the security audit.
     */
    private BigDecimal parsePriceParam(String raw, String field) {
        if (raw == null || raw.isEmpty()) return null
        if (raw.length() > 16) {
            throw new com.sboxmarket.exception.BadRequestException("INVALID_PARAMETER",
                "Invalid value for parameter '${field}'")
        }
        // Must match a plain decimal — no semicolons, quotes, SQL keywords.
        if (!raw.matches(/^\d{1,10}(\.\d{1,2})?$/)) {
            throw new com.sboxmarket.exception.BadRequestException("INVALID_PARAMETER",
                "Invalid value for parameter '${field}'")
        }
        try {
            def bd = new BigDecimal(raw)
            if (bd < BigDecimal.ZERO || bd > new BigDecimal("10000000")) {
                throw new com.sboxmarket.exception.BadRequestException("INVALID_PARAMETER",
                    "Invalid value for parameter '${field}'")
            }
            return bd
        } catch (NumberFormatException ignored) {
            throw new com.sboxmarket.exception.BadRequestException("INVALID_PARAMETER",
                "Invalid value for parameter '${field}'")
        }
    }

    @GetMapping("/item/{itemId}")
    ResponseEntity<List<Listing>> getForItem(@PathVariable Long itemId,
                                             @RequestParam(required = false, defaultValue = "0") Integer page,
                                             HttpServletRequest req) {
        // Block-list filter applies here too (batch 347) — a buyer viewing
        // an item's listings panel shouldn't see the blocked seller's
        // row even though they got to the item via a catalog link. The
        // stall page itself (/listings/stall/{id}) stays unfiltered
        // because that's a direct visit — the user is actively choosing
        // to look at that seller's shop.
        // Batch 807 — `private, max-age=15`. Per-viewer (blocklist
        // filter) so shared caches would leak; 15s is tight because
        // the item modal's "live" feel depends on catching a sold-out
        // state promptly. Matches /api/listings cadence.
        // One page at a time: a popular item's every copy in one answer grew
        // without limit. Blocked sellers are left out by the query itself.
        def viewer = viewerOf(req)
        def blocked = (viewer != null && userBlockService != null) ? userBlockService.blockedIdsFor(viewer) : []
        def rows = listingService.getListingsForItem(itemId, blocked, Math.min(Math.max(page ?: 0, 0), 10_000))
        decorateWithSellerRating(rows)
        anonymize(rows, viewer)
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=15')
            .body(rows)
    }

    /** "More from this seller" rail — other visible active listings
     *  from the same seller, excluding the item the user is currently
     *  looking at. Public endpoint; caller passes the seller id + the
     *  currently-open item id. `limit` clamped to [1, 30] server-side. */
    @GetMapping("/seller/{sellerUserId}/other")
    ResponseEntity<List<Listing>> otherFromSeller(@PathVariable Long sellerUserId,
                                                  @RequestParam Long excludeItemId,
                                                  @RequestParam(required = false, defaultValue = "8") Integer limit) {
        // Explicit null-check, not Elvis — `?limit=0` is a legitimate
        // "no other listings please" request; `?: 8` treats 0 as falsy.
        // Same bug class as 0d15de2 / ccfe0b5 / 4e1a0d4 / 8224a9b.
        // An anonymous shop's listings are not grouped under their seller
        // anywhere public (this answer is shared-cached, so not even for
        // the seller).
        if (anonymousShopService?.isAnonymous(sellerUserId)) {
            return ResponseEntity.ok().header('Cache-Control', 'public, max-age=60').body([])
        }
        def rows = listingService.findOtherActiveBySeller(sellerUserId, excludeItemId,
            limit != null ? limit : 8)
        decorateWithSellerRating(rows)
        // Batch 807 — public cache: seller's own listings don't vary by
        // the viewer (no blocklist — if the viewer has blocked this
        // seller they wouldn't reach this rail). 60s matches the other
        // catalog-scoped aggregates.
        ResponseEntity.ok()
            .header('Cache-Control', 'public, max-age=60')
            .body(rows)
    }

    @GetMapping("/{id}")
    ResponseEntity<Listing> getById(@PathVariable Long id, HttpServletRequest req) {
        Listing listing
        try {
            listing = listingService.getById(id)
        } catch (NoSuchElementException ignored) {
            throw new NotFoundException("Listing", id)
        }
        // Hidden-listing leak guard. PurchaseService.buy, OfferService.makeOffer
        // and CartService.add all reject hidden rows so a scraped/cached id can't
        // round-trip a seller's pulled-off-market listing into a purchase. This
        // endpoint was the back door — anyone walking /api/listings/{1..N} could
        // pull a hidden listing's full payload (price, description, seller id,
        // maxDiscount, etc) even though it's deliberately invisible on every
        // grid / rail / stall surface. Treat as 404 for non-owners (and non-
        // admins): the resource may exist in the DB but it is not addressable
        // from outside. The seller themselves still sees their own row so the
        // MyStall edit path keeps working off this endpoint.
        // Same for one still waiting for its item to reach the bot.
        if (Boolean.TRUE.equals(listing.hidden) || listing.status == 'PENDING_ESCROW') {
            def viewer = req?.session?.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
            boolean isOwner = (viewer != null && viewer == listing.sellerUserId)
            // Short-circuit on owner BEFORE the admin probe so the owner-fetch
            // path doesn't burn an isAdmin() DB round-trip on every MyStall
            // edit-modal open (the common case). Also matters for the regression
            // spec, which pins `0 * adminAuthorization.isAdmin(_)` on the owner
            // path — if the owner branch unconditionally evaluated isAdmin in
            // the same boolean expression, Spock would see one too many calls.
            if (!isOwner) {
                boolean isAdmin = (viewer != null && adminAuthorization != null
                    && adminAuthorization.isAdmin(viewer))
                if (!isAdmin) {
                    throw new NotFoundException("Listing", id)
                }
            }
        }
        // Mirror the marketplace-list cache (line 176): same 10s private window
        // so the single-listing view and the grid stay CONSISTENT — previously
        // the list was cached 10s but this was uncached, so right after a bid
        // the grid showed a stale currentBid while this endpoint showed the
        // fresh one (a jarring divergence). `private` (varies by viewer via the
        // hidden-listing owner/admin gate above), and the live auction view is
        // kept fresh by the SSE bus + the buy-path PRICE_CHANGED re-validation,
        // so a ≤10s display lag here carries no money risk.
        anonymizeOne(listing, viewerOf(req))
        ResponseEntity.ok().header('Cache-Control', 'private, max-age=10').body(listing)
    }

    @GetMapping("/stats")
    ResponseEntity<Map> getMarketStats() {
        // 60-second browser cache — the homepage MarketStatsStrip polls
        // every 5 minutes, so a 60s browser cache is well under the
        // natural refetch cadence and cuts one round-trip per user open
        // the market hero within the poll window. Viewer-agnostic
        // (platform-wide aggregates only) so `public` is safe.
        ResponseEntity.ok()
            .header('Cache-Control', 'public, max-age=60')
            .body(listingService.getMarketStats())
    }

    /** Active listings owned by the current Steam user (= "My Stall"). */
    @GetMapping("/my-stall")
    ResponseEntity<List<Listing>> myStall(HttpServletRequest req) {
        def userId = requireUser(req)
        // Batch 1033 — display cap at 500 rows on the MyStall tab.
        // A prolific seller could otherwise force thousands of JOIN-
        // FETCHed listings over the wire on every MyStall open. 500
        // is generous — CSFloat caps active listings per seller at
        // 100, Steam at 500 — but still puts a hard ceiling on the
        // payload. X-Total-Count header feeds the overflow banner.
        def rows = listingService.findActiveBySeller(userId, 500)
        long total = listingService.countActiveBySeller(userId)
        ResponseEntity.ok()
            .header("X-Total-Count", String.valueOf(total))
            .body(rows)
    }

    /**
     * The current seller's listings HELD awaiting a bot-escrow deposit —
     * created, but not yet live because the bot does not hold the item yet.
     *
     * These exist in no other seller-facing response. `/my-stall` and every
     * aggregate beside it filter on {@code status = 'ACTIVE'}, so a listing
     * sitting in PENDING_ESCROW was invisible to the person who created it
     * while still being solid enough to block a re-list of the same asset
     * (the ALREADY_LISTED guard counts PENDING_ESCROW). The seller was told
     * they already had a listing for an item they could not find and could not
     * cancel, until the 24h deposit-timeout sweeper cleared it.
     *
     * Returned as its own list, not merged into `/my-stall`, so no existing
     * count, total, or export shifts meaning — see
     * {@code ListingRepository.findPendingEscrowBySeller}. Each row carries the
     * real listing id, which is all the seller needs: `SellService.cancelListing`
     * already accepts PENDING_ESCROW and returns the item.
     *
     * Empty whenever bot-escrow is unconfigured — nothing is ever created in
     * PENDING_ESCROW on the legacy path — so this is a no-op today and becomes
     * load-bearing the moment the bot goes live.
     *
     * ── Each row now says WHY it is held, and until when ──────────────────
     * Returning bare Listing rows was only half an answer. The single most
     * alarming thing that can happen to a first-time seller is a Steam
     * mobile-authenticator trade hold: the item vanishes from their own Steam
     * inventory, and the listing does not go live — for SEVEN TO FIFTEEN DAYS.
     * A response that shows a not-live listing with no reason and no end date
     * is indistinguishable from one that silently failed, which is exactly the
     * shape of defect this codebase keeps paying for.
     *
     * So each row carries an `escrow` block: the custody state, a plain-English
     * sentence, and — when Steam has told us one — the concrete release date
     * plus a machine-readable `holdReleasesAt` for a live countdown. The
     * listing fields are unchanged and still at the top level, so this is
     * additive for any existing client.
     */
    @GetMapping("/my-stall/pending-escrow")
    ResponseEntity<List<Map>> myStallPendingEscrow(HttpServletRequest req) {
        def userId = requireUser(req)
        List<Listing> rows = listingService.listingRepository.findPendingEscrowBySeller(userId)
        Map<Long, Map> custody = [:]
        try {
            custody = steamEscrowService?.custodyViewForListings(rows*.id) ?: [:]
        } catch (Exception e) {
            // Explaining a hold must never be the reason the seller cannot see
            // their held listings at all.
            log.warn("pending-escrow custody enrichment failed for user {}: {}", userId, e.message)
        }
        ResponseEntity.ok(rows.collect { Listing l ->
            [listing: l, escrow: custody[l.id]] as Map
        })
    }

    /**
     * The seller's skins in our bot, for My Stall: which active listings are
     * held by the bot (cancelling one sends the skin back), and which skins
     * are on their way back to the seller's Steam. Empty lists when the bot
     * is off, so a manual-trade deployment shows nothing new.
     */
    @GetMapping("/my-stall/bot-custody")
    ResponseEntity<Map> myStallBotCustody(HttpServletRequest req) {
        def userId = requireUser(req)
        Map view = [heldListingIds: [], returning: []]
        try {
            view = steamEscrowService?.custodyForSeller(userId) ?: view
        } catch (Exception e) {
            log.warn("bot-custody view failed for user {}: {}", userId, e.message)
        }
        ResponseEntity.ok(view)
    }

    /** Seller earnings summary for the MyStall header (batch 605).
     *  Returns gross revenue and sold counts for lifetime, 30d, and 7d
     *  windows. "Gross" = listing price the buyer paid; the net-of-fee
     *  figure is already visible via the wallet transaction ledger, so
     *  this endpoint deliberately shows the top-line number sellers
     *  think of as "revenue". Signed-in only. */
    @GetMapping("/my-stall/earnings")
    ResponseEntity<Map> myStallEarnings(HttpServletRequest req) {
        def userId = requireUser(req)
        def now = System.currentTimeMillis()
        def since24h = now - 24L * 60L * 60L * 1000L
        def since30d = now - 30L * 24L * 60L * 60L * 1000L
        def since7d  = now - 7L  * 24L * 60L * 60L * 1000L
        def repo = listingService.listingRepository
        // One read for every window; the seller's own figures are never remembered.
        def (sold, sold24, sold7, sold30, revenue, rev24, rev7, rev30) =
            repo.earningsSummary(userId, since24h, since7d, since30d)[0].toList()
        def money = { v -> ((v ?: 0.00G) as BigDecimal).setScale(2, java.math.RoundingMode.HALF_UP) }
        long soldLife = sold as Long
        // Counted here, not yet on the public stall: their trade is still open.
        def soldOpen = Math.max(0L, soldLife - repo.countFinishedSalesSince(userId, null))
        // Batch 709 — lifetime platform-fee total. Surfaces alongside
        // gross revenue so sellers see "you paid $X in fees across
        // your lifetime" for tax prep + fairness auditing. Only
        // VERIFIED (settled) trades count.
        def lifetimeFees = tradeRepository != null
            ? (tradeRepository.sumFeesBySeller(userId) ?: java.math.BigDecimal.ZERO)
            : java.math.BigDecimal.ZERO
        ResponseEntity.ok([
            lifetimeRevenue: money(revenue),
            revenue30d:      money(rev30),
            revenue7d:       money(rev7),
            revenue24h:      money(rev24),
            soldLifetime:    soldLife,
            soldOpen:        soldOpen,
            sold30d:         sold30,
            sold7d:          sold7,
            sold24h:         sold24,
            lifetimeFees:    lifetimeFees.setScale(2, java.math.RoundingMode.HALF_UP)
        ])
    }

    /**
     * Per-listing analytics for the seller's MyStall. Returns one row per
     * active listing with view-count, watchlist-stars, and a 30-day sales
     * count for the same item across the whole marketplace (so the seller
     * can see "this category is hot, my price is competitive"). Drives the
     * "Analytics" tab in the MyStall UI — operator gap from
     * `production_checklist.md` ("seller-stall analytics").
     *
     * Hard-cap at 500 listings (matches `/my-stall`) so a prolific seller
     * doesn't dump every row on every render. Cheap because viewCount +
     * starredCount come straight from the listing/item rows; the 30-day
     * sales count is one GROUP BY against an indexed soldAt range.
     */
    @GetMapping("/my-stall/analytics")
    ResponseEntity<List<Map>> myStallAnalytics(HttpServletRequest req) {
        def userId = requireUser(req)
        def rows = listingService.findActiveBySeller(userId, 500)
        if (rows == null || rows.isEmpty()) {
            // Cache-Control owned by CorrelationIdFilter (isMyStall predicate).
            // Pre-fix the controller emitted `private, max-age=30` here, but
            // once the filter recognised /api/listings/my-stall as private
            // the two headers stacked. Filter's no-store wins anyway because
            // ResponseEntity.header() APPENDS rather than replaces.
            return ResponseEntity.ok().body([] as List<Map>)
        }
        long since30d = System.currentTimeMillis() - 30L * 24L * 60L * 60L * 1000L
        // Bulk fetch 30-day item-level sales so we don't N+1 across
        // every listing row. Group by itemId, count sold rows since.
        def itemIds = rows.collect { it.item?.id }.findAll { it != null }.unique()
        Map<Long, Long> sales30d = [:]
        if (!itemIds.isEmpty()) {
            try {
                def soldRows = listingService.listingRepository.countSoldByItemsSince(itemIds, since30d)
                soldRows?.each { r -> sales30d[(r[0] as Long)] = (r[1] ?: 0L) as Long }
            } catch (Exception e) {
                log.debug("countSoldByItemsSince failed: ${e.message}")
            }
        }
        def out = rows.collect { l ->
            def item = l.item
            long itemSales30d = sales30d[(item?.id as Long)] ?: 0L
            BigDecimal floorPrice = item?.lowestPrice
            // An auction's price is its live bid; `price` is only where it opened.
            BigDecimal myPrice = l.currentBid ?: l.price ?: BigDecimal.ZERO
            // Competitiveness chip: how many cents above the marketplace floor?
            BigDecimal floorDelta = (floorPrice != null && floorPrice > BigDecimal.ZERO)
                ? (myPrice - floorPrice).setScale(2, java.math.RoundingMode.HALF_UP)
                : null
            [
                listingId:    l.id,
                itemId:       item?.id,
                itemName:     item?.name,
                itemRarity:   item?.rarity,
                category:     item?.category,
                imageUrl:     item?.imageUrl,
                price:        myPrice.setScale(2, java.math.RoundingMode.HALF_UP),
                floorPrice:   floorPrice,
                floorDelta:   floorDelta,
                viewCount:    item?.viewCount ?: 0,
                supply:       item?.supply ?: 0,
                // Two missing-property bugs were paired here pre-fix:
                // `l.kind` (no such field; the actual column is
                // `listingType`) and `l.createdAt` (no such field;
                // listing timestamps live in `listedAt`). Either one
                // threw MissingPropertyException, which the global
                // error handler surfaced as a 500 on the analytics tab
                // for any seller with ≥1 active listing. Frontend
                // doesn't read these today but they're documented in
                // the response contract — keep them, fix the access.
                listingType:  l.listingType,
                listedAt:     l.listedAt,
                itemSales30d: itemSales30d
            ]
        }
        // Cache-Control owned by CorrelationIdFilter (isMyStall predicate).
        // Pre-fix the controller emitted `private, max-age=30` here. Once
        // the filter recognised /api/listings/my-stall as private the two
        // headers stacked. Filter's no-store wins anyway because
        // ResponseEntity.header() APPENDS rather than replaces.
        ResponseEntity.ok().body(out)
    }

    /** Sale history for the current user — drives the "Sold" tab in the
     *  MyStall UI. Hard-capped at 200 rows so a prolific seller doesn't
     *  dump their entire history on every page render. */
    @GetMapping("/my-stall/sold")
    ResponseEntity<List<Listing>> myStallSold(HttpServletRequest req) {
        def userId = requireUser(req)
        def rows = listingService.findSoldBySeller(
            userId, org.springframework.data.domain.PageRequest.of(0, 200))
        // Batch 1032 — X-Total-Count header so the MyStall Sold tab
        // can render the same "Showing most recent 200 of N" banner
        // the Trades / Buy Orders tabs use once a seller crosses
        // the cap. Counted via the existing indexed countSoldBySeller
        // query — no extra scan.
        long total = listingService.countSoldBySeller(userId)
        try {
            def disputed = (tradeRepository?.findDisputedListingIds(userId) ?: []) as Set
            rows.each { if (it.id in disputed) it.inDispute = true }
        } catch (Exception e) {
            log.warn("sold list: dispute marks failed for user {}: {}", userId, e.message)
        }
        ResponseEntity.ok()
            .header("X-Total-Count", String.valueOf(total))
            .body(rows)
    }

    /** CSV dump of the seller's sale history — one row per settled
     *  listing. Complements the wallet-transactions CSV: that one
     *  shows the money-movement ledger, this one shows "which of my
     *  listings sold, and when". Capped at 1000 rows so an extremely
     *  prolific seller gets a reasonable file; buyers are redacted
     *  to just the truncated buyer id so sellers can reconcile
     *  against their own records without leaking contact-level PII. */
    @GetMapping(value = "/my-stall/sold.csv", produces = "text/csv")
    ResponseEntity<String> myStallSoldCsv(
            @RequestParam(required = false) Long from,
            @RequestParam(required = false) Long to,
            HttpServletRequest req) {
        def userId = requireUser(req)
        def rows = listingService.findSoldBySeller(
            userId, org.springframework.data.domain.PageRequest.of(0, 1000))
        // Date-range filter (epoch ms, inclusive). Filters by `soldAt` since
        // this is the sold-stall export — a seller pulling Q1 sales for tax
        // wants the slice "sold between Jan 1 and Mar 31", not "listed in".
        if (from != null) rows = rows.findAll { (it.soldAt ?: 0L) >= from }
        if (to   != null) rows = rows.findAll { (it.soldAt ?: 0L) <= to   }
        // Batch 979 — switch to CsvUtil.safeCell so item names containing
        // formula-trigger first chars (=, +, -, @, \t, \r) don't run as
        // spreadsheet formulas when the seller opens their export. Item
        // names come from Steam Workshop uploads — not sboxmarket-
        // controlled input, so defence-in-depth matters.
        def esc = com.sboxmarket.util.CsvUtil.&safeCell
        def sb = new StringBuilder()
        sb.append("listing_id,item_id,item_name,category,rarity,listing_type,price,sold_at,buyer_hint,fee,you_receive\n")
        rows.each { l ->
            def sold = ItemController.salePrice(l)
            def fee  = sold == null ? null : (sold * com.sboxmarket.service.TradeService.FEE_RATE).setScale(2, java.math.RoundingMode.HALF_UP)
            sb.append(l.id).append(',')
              .append(l.item?.id ?: '').append(',')
              .append(esc(l.item?.name ?: '')).append(',')
              .append(esc(l.item?.category ?: '')).append(',')
              .append(esc(l.item?.rarity ?: '')).append(',')
              .append(esc(l.listingType ?: 'BUY_NOW')).append(',')
              .append(ItemController.salePrice(l)?.toPlainString() ?: '').append(',')
              .append(csvDate(l.soldAt)).append(',')
              .append(l.buyerUserId != null ? ("user_" + l.buyerUserId) : '')
              .append(',').append(fee?.toPlainString() ?: '')
              .append(',').append(fee == null ? '' : (sold - fee).toPlainString())
              .append('\n')
        }
        // Cache-Control: applied by CorrelationIdFilter via the
        // isMyStall predicate (filter line ~146). Setting it here would
        // emit two conflicting Cache-Control values.
        ResponseEntity.ok()
            .header("Content-Disposition", "attachment; filename=\"mystall-sold.csv\"")
            .header("Content-Type", "text/csv; charset=utf-8")
            .body(sb.toString())
    }

    /** CSV dump of the seller's per-listing analytics — one row per
     *  ACTIVE listing with viewCount / floor delta / 30-day demand /
     *  supply. Complements the in-app Analytics tab so a seller running
     *  >50 listings can rank-sort offline in Excel, build pivot tables
     *  on category-level demand, or feed the data into a re-pricing
     *  pipeline. Same 500-row cap as the /my-stall/analytics JSON
     *  endpoint above — the underlying `findActiveBySeller(userId,
     *  500)` query is the bound for both surfaces. */
    @GetMapping(value = "/my-stall/analytics.csv", produces = "text/csv")
    ResponseEntity<String> myStallAnalyticsCsv(HttpServletRequest req) {
        def userId = requireUser(req)
        def rows = listingService.findActiveBySeller(userId, 500)
        // Same bulk demand probe as the JSON endpoint — one indexed
        // GROUP BY on `soldAt`, NEVER per-row. Stays cheap as the seller's
        // active count grows toward the 500 cap.
        long since30d = System.currentTimeMillis() - 30L * 24L * 60L * 60L * 1000L
        Map<Long, Long> sales30d = [:]
        if (rows && !rows.isEmpty()) {
            def itemIds = rows.collect { it.item?.id }.findAll { it != null }.unique()
            if (!itemIds.isEmpty()) {
                try {
                    def soldRows = listingService.listingRepository.countSoldByItemsSince(itemIds, since30d)
                    soldRows?.each { r -> sales30d[(r[0] as Long)] = (r[1] ?: 0L) as Long }
                } catch (Exception e) {
                    log.debug("countSoldByItemsSince failed in analytics.csv: ${e.message}")
                }
            }
        }
        // Batch 979 — shared csv-safe escape so item names with =/+/-/@
        // don't run as Excel formulas when the seller opens the file.
        def esc = com.sboxmarket.util.CsvUtil.&safeCell
        def sb = new StringBuilder()
        sb.append("listing_id,item_id,item_name,category,rarity,listing_type,my_price,floor_price,floor_delta,view_count,supply,item_sales_30d,listed_at\n")
        rows?.each { l ->
            def item = l.item
            // An auction's price is its live bid; `price` is only where it opened.
            BigDecimal myPrice = l.currentBid ?: l.price ?: BigDecimal.ZERO
            BigDecimal floorPrice = item?.lowestPrice
            BigDecimal floorDelta = (floorPrice != null && floorPrice > BigDecimal.ZERO)
                ? (myPrice - floorPrice).setScale(2, java.math.RoundingMode.HALF_UP)
                : null
            long itemSales30d = sales30d[(item?.id as Long)] ?: 0L
            sb.append(l.id).append(',')
              .append(item?.id ?: '').append(',')
              .append(esc(item?.name ?: '')).append(',')
              .append(esc(item?.category ?: '')).append(',')
              .append(esc(item?.rarity ?: '')).append(',')
              .append(esc(l.listingType ?: 'BUY_NOW')).append(',')
              .append(myPrice.setScale(2, java.math.RoundingMode.HALF_UP).toPlainString()).append(',')
              .append(floorPrice != null ? floorPrice.toPlainString() : '').append(',')
              .append(floorDelta != null ? floorDelta.toPlainString() : '').append(',')
              .append(item?.viewCount ?: 0).append(',')
              .append(item?.supply ?: 0).append(',')
              .append(itemSales30d).append(',')
              .append(csvDate(l.listedAt))
              .append('\n')
        }
        // Cache-Control: applied by CorrelationIdFilter via isMyStall.
        ResponseEntity.ok()
            .header("Content-Disposition", "attachment; filename=\"mystall-analytics.csv\"")
            .header("Content-Type", "text/csv; charset=utf-8")
            .body(sb.toString())
    }

    /** CSV dump of the seller's ACTIVE listings (batch 681). Complements
     *  the sold.csv export — this one's the current-state inventory
     *  manifest ("here's what I have on the market right now"), useful
     *  for sellers exporting to a spreadsheet to bulk-reprice offline
     *  or reconcile against their own inventory system. Capped at 1000
     *  rows like the sold variant so a prolific seller's file stays
     *  sane. Hidden listings included (the seller owns them) but clearly
     *  marked in the CSV via the `hidden` column. */
    @GetMapping(value = "/my-stall/active.csv", produces = "text/csv")
    ResponseEntity<String> myStallActiveCsv(HttpServletRequest req) {
        def userId = requireUser(req)
        def rows = listingService.findActiveBySeller(userId).take(1000)
        // Batch 979 — shared csv-safe escape; see CsvUtil.safeCell.
        def esc = com.sboxmarket.util.CsvUtil.&safeCell
        def sb = new StringBuilder()
        sb.append("listing_id,item_id,item_name,category,rarity,listing_type,price,listed_at,expires_at,hidden,bid_count,description\n")
        rows.each { l ->
            sb.append(l.id).append(',')
              .append(l.item?.id ?: '').append(',')
              .append(esc(l.item?.name ?: '')).append(',')
              .append(esc(l.item?.category ?: '')).append(',')
              .append(esc(l.item?.rarity ?: '')).append(',')
              .append(esc(l.listingType ?: 'BUY_NOW')).append(',')
              .append(l.price?.toPlainString() ?: '').append(',')
              .append(csvDate(l.listedAt)).append(',')
              .append(csvDate(l.expiresAt)).append(',')
              .append(Boolean.TRUE.equals(l.hidden) ? 'true' : 'false').append(',')
              .append(l.bidCount ?: 0).append(',')
              .append(esc(l.description ?: ''))
              .append('\n')
        }
        // Cache-Control: applied by CorrelationIdFilter via isMyStall.
        ResponseEntity.ok()
            .header("Content-Disposition", "attachment; filename=\"mystall-active.csv\"")
            .header("Content-Type", "text/csv; charset=utf-8")
            .body(sb.toString())
    }

    /** Public recent sales for a seller — drives the "Recent sales" strip
     *  below the stall grid. Buyer-privacy safe: returns price + soldAt
     *  + item fields only, with no buyer identities. Capped at 10 to
     *  match the item-modal recent-sales strip. */
    @GetMapping("/stall/{userId}/recent-sales")
    ResponseEntity<List<Map>> publicStallSold(@PathVariable Long userId,
                                              @RequestParam(required = false) Integer limit) {
        // Default 10 for the existing strip. Callers wanting a richer
        // sample (e.g. the 30-day sparkline on the stall page, batch 362)
        // can request up to 200 rows. Clamped server-side so a crafted
        // ?limit=10000 can't sweep the seller's full sale history.
        int lim = Math.min(Math.max(limit ?: 10, 1), 200)
        // An anonymous shop's sales are not listed under its stall (this
        // answer is shared-cached, so not even for the seller).
        if (anonymousShopService?.isAnonymous(userId)) {
            return ResponseEntity.ok().header('Cache-Control', 'public, max-age=60').body([])
        }
        def rows = listingService.findFinishedSalesBySeller(userId,
            org.springframework.data.domain.PageRequest.of(0, lim))
        def out = rows.collect { l ->
            [
                listingId: l.id,
                // Winning bid for an auction — l.price is its starting bid.
                price:     ItemController.salePrice(l),
                soldAt:    l.soldAt,
                listingType: l.listingType,
                item: l.item == null ? null : [
                    id:         l.item.id,
                    name:       l.item.name,
                    category:   l.item.category,
                    rarity:     l.item.rarity,
                    imageUrl:   l.item.imageUrl,
                    iconEmoji:  l.item.iconEmoji
                ]
            ]
        }
        // Per-seller sold list is viewer-agnostic — sold rows are
        // stable and no per-user filter applies. 60s browser cache
        // on the stall-page open-close flow.
        ResponseEntity.ok()
            .header('Cache-Control', 'public, max-age=60')
            .body(out)
    }

    /** Bulk-adjust the user's active listings by a percentage. Positive
     *  percent = markup, negative = discount. Auction listings are skipped
     *  — changing an auction's starting price mid-auction is confusing UX
     *  and also opens a bid-fairness question, so we stay conservative.
     *  Hard-clamps the resulting price to > $0 and ≤ $100k like the
     *  single-listing editor. Returns the new total active count + the
     *  number of rows actually touched. */
    @PutMapping("/my-stall/bulk-adjust")
    ResponseEntity<Map> bulkAdjustStall(@RequestBody Map body, HttpServletRequest req) {
        def userId = requireUser(req)
        // Don't fall through `?:` to '' — Groovy treats numeric 0 as
        // falsy, so a legitimate `{"percent": 0}` (no-op bulk adjust)
        // collapsed to empty-string → NumberFormatException → 400
        // INVALID_PERCENT, while `{"percent": "0"}` (string) worked.
        // Same Elvis-on-zero class as ccfe0b5 / 4e1a0d4 / 0d15de2.
        // Explicit null check so 0 reaches BigDecimal cleanly.
        def rawPct = body?.percent
        if (rawPct == null) {
            throw new com.sboxmarket.exception.BadRequestException("INVALID_PERCENT",
                "percent is required (e.g. -5 for a 5% discount)")
        }
        // Bounded parse: bulkAdjustPrices multiplies every listing price by
        // this and rounds to cents — an unbounded exponent would pin a thread.
        BigDecimal pct = com.sboxmarket.util.MoneyParse.parse(rawPct, 'percent', 'INVALID_PERCENT')
        if (pct.abs() > new BigDecimal('50')) {
            throw new com.sboxmarket.exception.BadRequestException("PERCENT_TOO_LARGE",
                "Single adjustment capped at ±50% — split larger changes across multiple passes")
        }
        // `listingIds`: only the listings he picked. Absent means all of them,
        // so an empty or unreadable list is refused rather than read as "all".
        def result = body.containsKey('listingIds')
            ? listingService.bulkAdjustPrices(userId, pct, pickedIds(body.listingIds))
            : listingService.bulkAdjustPrices(userId, pct)
        ResponseEntity.ok(result)
    }

    /** Take down the listings the seller picked in My Stall. Returns
     *  `{cancelled: [id], failed: [{listingId, code, message}]}`. */
    @PostMapping("/my-stall/cancel")
    ResponseEntity<Map> cancelPicked(@RequestBody Map body, HttpServletRequest req) {
        def userId = requireUser(req)
        ResponseEntity.ok(sellService.cancelPicked(userId, pickedIds(body?.listingIds)))
    }

    /** 1 to 500 listing ids, the most My Stall shows. */
    private static List<Long> pickedIds(Object raw) {
        def ids = raw instanceof List ? (raw as List) : []
        if (ids.isEmpty() || ids.size() > 500 || !ids.every { it instanceof Integer || it instanceof Long }) {
            throw new com.sboxmarket.exception.BadRequestException("INVALID_LISTINGS",
                "Pick between 1 and 500 listings")
        }
        ids.collect { (it as Number).longValue() }.unique()
    }

    /** Bulk-cancel every active listing the caller owns (batch 375).
     *  Auctions with live bids are skipped by default — pass
     *  `?includeAuctions=true` to cancel those too (fans out AUCTION_CANCELLED
     *  to every bidder). Returns `{cancelled, skippedAuctions, failed}`. */
    @DeleteMapping("/my-stall")
    ResponseEntity<Map> bulkCancelStall(@RequestParam(required = false, defaultValue = "false") Boolean includeAuctions,
                                        HttpServletRequest req) {
        def userId = requireUser(req)
        ResponseEntity.ok(sellService.cancelAllActive(userId, Boolean.TRUE.equals(includeAuctions)))
    }

    /** Newest active listings — drives the homepage "Just listed" rail.
     *  Public, excludes hidden listings via the service's visible-seller
     *  filter where applicable, capped at 20 rows. Buyers love fresh
     *  inventory; this is the "what just dropped" surface. */
    @GetMapping("/just-listed")
    ResponseEntity<List<Listing>> justListed(HttpServletRequest req) {
        def rows = filterBlocked(listingService.findNewestActive(20), req)
        decorateWithSellerRating(rows)
        anonymize(rows, viewerOf(req))
        // `private` — filterBlocked varies by viewer. 30s cache because
        // "just listed" is a freshness surface; longer caches would
        // defeat the "just" part.
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=30')
            .body(rows)
    }

    /** Top deals rail — active BUY_NOW listings priced furthest below
     *  the catalogue steamPrice, sorted by deepest %. Public endpoint,
     *  capped at 12 rows. Drives the homepage deal-hunter surface. */
    @GetMapping("/top-deals")
    ResponseEntity<List<Listing>> topDeals(HttpServletRequest req) {
        def rows = filterBlocked(listingService.findTopDeals(12), req)
        decorateWithSellerRating(rows)
        anonymize(rows, viewerOf(req))
        // `private` not `public` — filterBlocked varies by viewer
        // (per-session block list). 60s is under the homepage rail's
        // refetch cadence while still catching a just-listed steal.
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=60')
            .body(rows)
    }

    /**
     * Block-filter helper (batch 345/346). Every listing-returning
     * endpoint that the grid or a homepage rail calls should run its
     * result through this so a blocked seller's rows never reach the
     * blocker's UI. Anonymous callers + callers who haven't blocked
     * anyone skip the filter entirely — a single session lookup +
     * one repo probe per request.
     */
    /** A My Stall CSV date cell: UTC ISO-8601 to the second, the same shape
     *  as the trades and wallet exports, so a spreadsheet reads a date
     *  instead of a 13-digit epoch-millis number. Empty when unset. */
    static String csvDate(Long ms) {
        ms == null ? '' : java.time.Instant.ofEpochMilli(ms)
            .truncatedTo(java.time.temporal.ChronoUnit.SECONDS).toString()
    }

    /** Escape SQL LIKE special characters so a user-typed `_` / `%` / `\`
     *  is matched literally instead of as a wildcard. Backslash first so
     *  the escapes we add aren't themselves re-escaped. Pairs with the
     *  `ESCAPE '\'` clause on `ListingRepository.findActivePublic`. */
    private static String escapeLike(String s) {
        if (s == null) return null
        s.replace('\\', '\\\\')
         .replace('%', '\\%')
         .replace('_', '\\_')
    }

    // Known trade-off: a blocked seller's rows go even when they list
    // anonymously, so someone who blocks an anonymous shop and compares the
    // market before and after can tell which masked listings were its. Showing
    // them instead would break the block, which matters more.
    private List<Listing> filterBlocked(List<Listing> rows, HttpServletRequest req) {
        if (rows == null || rows.isEmpty()) return rows
        def viewer = req?.session?.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        if (viewer == null || userBlockService == null) return rows
        def blocked = userBlockService.blockedIdsFor(viewer)
        if (blocked.isEmpty()) return rows
        def set = new HashSet<>(blocked)
        rows.findAll { l -> l.sellerUserId == null || !set.contains(l.sellerUserId) }
    }

    /**
     * Bulk-attach seller review summary (avg rating + review count) onto
     * every listing in the given list. Single GROUP BY across all unique
     * sellerUserId values — never per-row. Csfloat-parity: every listing
     * row should show "★ 4.7 (23)" next to the seller name without a
     * follow-up API call.
     *
     * Silent no-op when reviewService is unavailable (test contexts where
     * the bean isn't registered).
     */
    private static Long viewerOf(HttpServletRequest req) {
        req?.session?.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
    }

    /** Anonymous shop: masks the seller on public payloads (the seller
     *  sees their own unmasked). Last step before serialising. */
    private void anonymize(List<Listing> rows, Long viewer) {
        anonymousShopService?.mask(rows, viewer)
    }

    private void anonymizeOne(Listing listing, Long viewer) {
        anonymousShopService?.mask(listing, viewer)
    }

    private void decorateWithSellerRating(List<Listing> rows) {
        if (rows == null || rows.isEmpty()) return
        def sellerIds = rows.collect { it.sellerUserId }.findAll { it != null }.toSet()
        if (sellerIds.isEmpty()) return
        // V61 — same single-pass decoration for `sellerLastSeenAt`. Bulk
        // SELECT covers every distinct seller in this list so the whole
        // marketplace grid lights up real "Online now" presence dots
        // without a per-row hit. Null sellerUserId rows (house listings)
        // stay Offline on the client.
        //
        // Runs FIRST, and independently of reviews. It used to sit after
        // `if (summaries.isEmpty()) return`, so on a marketplace where no
        // seller in the page had a review yet (every new marketplace, and
        // every page of new sellers) presence was never attached and every
        // card read "Offline" while its seller was on the site.
        decorateWithSellerLastSeen(rows, sellerIds)
        def summaries = reviewService != null ? (reviewService.summariesForUsers(sellerIds) ?: [:]) : [:]
        rows.each { l ->
            def s = l.sellerUserId == null ? null : summaries[l.sellerUserId]
            if (s != null) {
                l.sellerRating       = s.average == null ? null : (s.average as Double)
                l.sellerReviewCount  = (s.count as Number)?.intValue()
            }
        }
        decorateWithSellerVerified(rows, sellerIds)
    }

    /** Same ✓ rule as the stall and /api/sellers/verified
     *  (SellerVerifiedRule), two GROUP BY queries for the whole page. */
    private void decorateWithSellerVerified(List<Listing> rows, Set<Long> sellerIds) {
        if (tradeRepository == null || sellerIds == null || sellerIds.isEmpty()) return
        Map<Long, SellerVerifiedRule.Standing> standings
        try {
            standings = SellerVerifiedRule.standings(tradeRepository, reviewRepository, sellerIds)
        } catch (Exception e) {
            log.debug("seller delivered-trade decoration failed: ${e.message}")
            return
        }
        rows.each { l ->
            if (l.sellerUserId == null) return
            l.sellerVerified = (standings[l.sellerUserId] ?: SellerVerifiedRule.NONE).verified
        }
    }

    /** V61 — bulk-attach `sellerLastSeenAt` (epoch ms) onto every listing
     *  that has a non-null sellerUserId. Single SELECT against
     *  steam_users by PK. Silent no-op on empty input or when the
     *  steamUserRepository bean isn't registered (test contexts). The
     *  ~private overload accepts the already-computed sellerIds set so
     *  decorateWithSellerRating doesn't recompute it. */
    private void decorateWithSellerLastSeen(List<Listing> rows, Set<Long> sellerIds = null) {
        if (rows == null || rows.isEmpty() || steamUserRepository == null) return
        def ids = sellerIds ?: rows.collect { it.sellerUserId }.findAll { it != null }.toSet()
        if (ids.isEmpty()) return
        def pairs = steamUserRepository.findLastSeenAtByIds(ids as Collection<Long>)
        if (pairs == null || pairs.isEmpty()) return
        Map<Long, Long> byId = [:]
        pairs.each { Object[] p ->
            if (p?.length >= 2 && p[0] != null) {
                byId[(Long) p[0]] = p[1] == null ? null : ((Number) p[1]).longValue()
            }
        }
        rows.each { l ->
            if (l.sellerUserId != null) {
                l.sellerLastSeenAt = byId[l.sellerUserId]
            }
        }
    }

    /** Top sellers rail — aggregates sold counts and surfaces the most
     *  active sellers for homepage social proof. Public, capped at 8
     *  rows so the payload stays tiny. Response includes enough data for
     *  the UI to link to /stall/:id and render an avatar + name + stats. */
    @GetMapping("/top-sellers")
    ResponseEntity<List<Map>> topSellers() {
        def rows = listingService.topSellers(5L, 8)
        // Bulk-hydrate every seller user + rating summary in two queries
        // instead of one findById + one summaryForUser per row (was ~2N
        // round-trips). steam_users by PK + the aggregate GROUP BY.
        def sellerIds = rows.collect { it.userId }.findAll { it != null }.toSet()
        def usersById = sellerIds.isEmpty() ? [:]
            : steamUserRepository.findAllById(sellerIds).collectEntries { [(it.id): it] }
        def summariesById = (reviewService != null && !sellerIds.isEmpty())
            ? (reviewService.summariesForUsers(sellerIds) ?: [:]) : [:]
        Map<Long, SellerVerifiedRule.Standing> standings = [:]
        try {
            standings = SellerVerifiedRule.standings(tradeRepository, reviewRepository, sellerIds)
        } catch (Exception e) {
            log.debug("top-sellers delivered-trade lookup failed: ${e.message}")
        }
        def out = rows.collect { r ->
            def user = usersById[r.userId]
            if (user == null) return null
            // Batch 352 — banned sellers shouldn't appear on the homepage
            // "Top Sellers" rail. Filter at render time so a staff ban
            // immediately removes them from the leaderboard without
            // needing to recompute the underlying aggregate.
            if (Boolean.TRUE.equals(user.banned)) return null
            def ratingSummary = summariesById[user.id] ?: [count: 0, average: null]
            [
                id:          user.id,
                displayName: user.displayName,
                avatarUrl:   user.avatarUrl,
                soldCount:   r.soldCount,
                buyerCount:  r.buyerCount,
                joinedAt:    user.createdAt,
                rating:      ratingSummary,
                verified:    (standings[user.id] ?: SellerVerifiedRule.NONE).verified
            ]
        }.findAll { it != null }
        // Public aggregate — no viewer-specific data. 2-min cache:
        // the top-sellers ranking is driven by lifetime sold counts
        // which shift slowly, so this is generous stale tolerance.
        ResponseEntity.ok()
            .header('Cache-Control', 'public, max-age=120')
            .body(out)
    }

    /** Auctions ending within the next hour (or custom window). Powers the
     *  homepage "Ending soon" rail — high-signal surface for the buying
     *  audience since the bid pressure is about to peak. Public endpoint,
     *  returns at most 20 rows, excludes hidden listings. */
    @GetMapping("/ending-soon")
    ResponseEntity<List<Listing>> endingSoon(@RequestParam(required = false) Long withinMs,
                                             HttpServletRequest req) {
        def now = System.currentTimeMillis()
        // Default: 60 minutes. Caller can shrink (e.g. to 15 min) to pull
        // the "hottest" few. Cap at 24 h so a malicious caller can't sweep
        // the whole auction inventory by passing a huge window.
        def window = withinMs != null ? Math.min(withinMs, 24L * 60 * 60 * 1000) : 60L * 60 * 1000
        def deadline = now + window
        def rows = filterBlocked(listingService.findAuctionsEndingBefore(now, deadline).take(20), req)
        decorateWithSellerRating(rows)
        anonymize(rows, viewerOf(req))
        // `private` — filterBlocked varies by viewer. 30s cap because
        // auctions ending soon change state fast (outbid, extended by
        // anti-snipe, closed on sale) — a longer cache would show
        // "ending in 2m" for a listing that just closed.
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=30')
            .body(rows)
    }

    /**
     * Public stall view — everyone can see a seller's active listings. Hidden
     * listings (stall-privacy mode) are excluded by the service-level filter.
     *
     * Public contract: returns display name + avatar + sold count +
     * response/ship stats + rating summary + blocked flag (for the
     * viewer) + steamId64 + profileUrl. `steamId64` and `profileUrl`
     * are EXPOSED on purpose (batch 726) — CSFloat-style trust signal
     * so buyers can click through to the seller's Steam profile and
     * vet account age + badges + friends before committing. They are
     * NULL'd out for banned accounts so a suspended seller's Steam
     * page doesn't keep receiving traffic from our UI.
     * URL: GET /api/listings/stall/{userId}
     */
    @GetMapping("/stall/{userId}")
    ResponseEntity<Map> publicStall(@PathVariable Long userId, HttpServletRequest req) {
        def user = steamUserRepository.findById(userId).orElse(null)
        // 200 + `{notFound: true}` sentinel for unknown user id instead
        // of a hard 404. Chrome auto-logs every fetch 404 to console
        // regardless of how the SPA handles it, so a dead /stall/{id}
        // share link spammed the console with a phantom error that
        // read as a bug. The SPA's `fetchPublicStall` maps the sentinel
        // back to null and renders the branded "Stall not found" empty
        // state. Cache-Control is no-cache so a later signup with this
        // user id isn't masked by a stale cached sentinel.
        if (user == null) {
            return ResponseEntity.ok()
                .header('Cache-Control', 'no-cache, must-revalidate')
                .body([notFound: true, id: userId])
        }
        // Batch 1043 — cap the public stall at 500 visible listings
        // so visiting a prolific seller's /stall/{id} page doesn't
        // force the server to JOIN-FETCH every active row every time.
        // Mirrors the MyStall display cap (batch 1033). Older rows
        // stay in the DB, queryable via item-specific endpoints.
        def visible = listingService.findActiveVisibleBySeller(userId, 500)
        // Anonymous shop: the stall would tie the hidden-name listings back
        // to this seller, so other viewers get none of them here (they are
        // still on the market grid and item pages under the neutral label).
        boolean anonymousStall = anonymousShopService?.isAnonymous(userId) &&
            viewerOf(req) != userId
        if (anonymousStall) visible = []
        // The times and counts of those listings would tie them back just the same.
        boolean tiesHidden = anonymousStall && anonymousShopService.hidesFrom(userId, viewerOf(req))
        decorateWithSellerRating(visible)
        // Derive away-mode: seller has active listings but all of them are
        // hidden. Lets the UI show "This seller is away" instead of an
        // indistinguishable "no active listings" empty state.
        // Batch 1013 — COUNT query instead of the prior findActiveBySeller.size()
        // that hydrated every listing row (with JOIN FETCH l.item) just
        // to call .size() on it.
        long totalActive = listingService.countActiveBySeller(userId)
        long hiddenActive = listingService.countHiddenActive(userId)
        // Same rule as the owner's /away check: away mode is hiding rows or
        // a return date is set. Listings hidden by hand don't make a seller
        // "away", and a bid-on auction away mode left up doesn't hide it.
        long awayHidden = listingService.countAwayHiddenActive(userId)
        boolean legacyAllHidden = awayHidden == 0L && totalActive > 0 && hiddenActive == totalActive &&
            (user.awayModeUntil == null || user.awayModeUntil <= System.currentTimeMillis()) &&
            listingService.isLegacyAwayStallFor(userId)
        def away = awayHidden > 0L ||
            (user.awayModeUntil != null && user.awayModeUntil > System.currentTimeMillis()) ||
            legacyAllHidden
        long awayCount = legacyAllHidden ? totalActive : awayHidden
        def ratingSummary = reviewService?.summaryForUser(userId) ?: [count: 0, average: null]
        // Lifetime / last-24h / 7d / 30d sold counts. Batch 534 shipped 30d; batch
        // 875 extends to 24h + 7d so the stall hero can render a
        // graduated freshness indicator: "just made a sale" >
        // "active this week" > "30d-activity" > "dormant."
        def sales = listingService.finishedSalesOf(userId)
        // decorateWithSellerRating already asked the rule for the rows above.
        boolean verified = visible.isEmpty() || visible[0].sellerVerified == null
            ? SellerVerifiedRule.standing(tradeRepository, reviewRepository, userId).verified
            : visible[0].sellerVerified
        // Public follower count — cheap indexed COUNT. Silently zero
        // when the feature isn't wired in the current profile.
        def followerCount = sellerFollowService?.countFollowers(userId) ?: 0L
        // Typical response time (median ms) across the most recent
        // resolved offers on this seller's listings. Null until the
        // seller has at least 3 data points so we don't mislead a
        // buyer with a one-offer noisy read.
        // Response rate (0–100, or null under the 5-offer noise floor)
        // — complements typicalResponseMs. Together they render as
        // "Typically responds in X · 92% response rate" in the stall
        // hero and distinguish active sellers from cherry-pickers.
        def response = offerService?.responseFiguresOf(userId)
        // Typical ship-time (median ms) across VERIFIED trades in the
        // last 90d (batch 550). Null until the seller has 3+ samples
        // so a lucky fast first trade doesn't lie to buyers. Renders
        // as "Typically ships in ~N hours" on the stall hero, giving
        // buyers a concrete "will I actually get the item?" signal.
        def typicalShipMs       = tradeService?.typicalShipMs(userId)
        def typicalShipSamples  = tradeService?.typicalShipSampleCount(userId) ?: 0
        // Viewer-relative "have I blocked this seller?" flag (batch 347)
        // so the stall page can render a "You've blocked this seller"
        // banner with a one-click Unblock button. Anonymous viewers and
        // unblocked pairs see `blockedByViewer: false`. Self-visits are
        // trivially never blocked (the CHECK constraint would reject a
        // self-block write anyway).
        def viewer = req?.session?.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        boolean blockedByViewer = (viewer != null && viewer != userId && userBlockService != null)
            ? userBlockService.isBlocked(viewer, userId)
            : false
        // Batch 364 — expose a public `banned` flag so stall viewers
        // see a clear "This account has been suspended" banner instead
        // of a mysterious "0 active listings" empty state (banUser
        // cancels all the seller's listings, so their stall looks
        // dormant rather than disabled). We deliberately DO NOT return
        // banReason — that's staff-only context.
        boolean isBanned = Boolean.TRUE.equals(user.banned)
        // Trade record (completed / seller-caused failures / completion
        // rate), counted from TRADES. `soldCount` above counts listings that
        // went SOLD at the moment of purchase, before anyone knew whether the
        // item would be delivered, so it cannot answer "does this seller
        // deliver?". Null when banned or when the record could not be read.
        def tradeRecord = isBanned ? null : sellerTrustService?.recordFor([userId])?.get(userId)
        def body = [
            seller: [
                id:                user.id,
                // Batch 982 — steamId64 was leaking on banned accounts.
                // profileUrl was already null'd for banned but the id
                // right next to it wasn't — a scraper harvesting banned-
                // user Steam IDs could walk stall/1 … stall/N with
                // ?banned=true and still pull the 17-digit community id.
                // Symmetric null-out now applies to both fields: the
                // stall page for a banned seller exposes display name +
                // avatar (so the UI can render the suspension banner
                // with identity) but nothing that enables further
                // off-platform contact.
                steamId64:         isBanned ? null : user.steamId64,
                // Public Steam profile URL (batch 726). Lets buyers
                // click through to the seller's community profile to
                // check account age / badge count / friends list as a
                // trust signal. Hidden for banned accounts so their
                // Steam profile doesn't keep getting traffic from our
                // stall page after staff suspends.
                profileUrl:        isBanned ? null : user.profileUrl,
                displayName:       user.displayName,
                avatarUrl:         user.avatarUrl,
                joinedAt:          user.createdAt,
                // Last time we observed this account via the Steam sync
                // loop — the closest approximation of "online". Only
                // surfaces recency signal, not PII. Null for accounts we
                // haven't re-synced since they signed in.
                lastSyncedAt:      user.lastSyncedAt,
                // Real presence: bumped by PresenceFilter on every signed-in
                // request, the same field the Online/Offline dot on every
                // card reads. The stall's "Last seen" used lastSyncedAt (the
                // Steam sync loop) and called anything under 24h "Just now",
                // next to cards that said Offline. Hidden when banned.
                lastSeenAt:        isBanned ? null : user.lastSeenAt,
                verified:          verified && !isBanned,
                soldCount:         sales.total,
                soldLast24h:       sales.last24h,
                soldLast7d:        sales.last7d,
                soldLast30d:       sales.last30d,
                followerCount:     followerCount,
                typicalResponseMs: response?.typicalMs,
                responseRatePct:   response?.ratePct,
                typicalShipMs:     typicalShipMs,
                typicalShipSamples: typicalShipSamples,
                completedTrades:   tradeRecord?.completedTrades,
                failedTrades:      tradeRecord?.failedTrades,
                completionRate:    tradeRecord?.completionRate,
                medianDeliveryMs:  tradeRecord?.medianDeliveryMs,
                // Batch 1045 — most-recent listedAt across the seller's
                // ACTIVE listings. Gives buyers a sharper activity signal
                // than lastSyncedAt (Steam sync, updates on any login)
                // because it reflects real marketplace action: "listed 2h
                // ago" vs "last seen 6d ago" is the difference between a
                // live seller and a dormant one. Null when they have no
                // active listings or when banned (same privacy posture
                // as the rest of the seller block).
                lastListedAt:      isBanned || tiesHidden ? null : listingService.lastListedAtBySeller(userId),
                // Batch 1047 — complement to lastListedAt: most-recent
                // soldAt across the seller's SOLD listings. Listing
                // activity and sales activity tell different stories —
                // a seller who lists often but never sells is different
                // from one who trades routinely. Buyers want both signals.
                lastSoldAt:        isBanned || tiesHidden ? null : sales.lastSoldAt,
                // Optional self-written bio, sanitised + capped at 500
                // chars on write. Null when the seller hasn't set one.
                // Hidden for banned accounts — we don't want the
                // banned user's marketing copy to keep greeting visitors.
                stallBio:          isBanned ? null : user.stallBio,
                banned:            isBanned
            ],
            listings:         visible,
            // True when the seller lists anonymously and the viewer is not
            // them: `listings` is empty on purpose, so the stall can say so
            // instead of "no active listings".
            anonymousShop:    anonymousStall,
            // A COUNT, not the grid's size: the grid stops at 500 rows.
            // Null (not 0, which would be untrue) when it must not be told.
            count:            tiesHidden ? null : Math.max(0L, totalActive - hiddenActive),
            away:             away && !isBanned,
            awayCount:        (away && !isBanned && !tiesHidden) ? awayCount : 0,
            // Scheduled "back on X" timestamp when the seller explicitly
            // set an until-date on the away toggle (batch 628). Null when
            // the seller just flipped away without a schedule. Future
            // until-dates render as "Back on <date>"; past/null renders
            // as the generic "away" banner.
            awayUntil:        (away && !isBanned && user.awayModeUntil != null &&
                               user.awayModeUntil > System.currentTimeMillis())
                               ? user.awayModeUntil : null,
            rating:           ratingSummary,
            blockedByViewer:  blockedByViewer
        ] as Map<String, Object>
        // `private` — the blockedByViewer flag is viewer-specific and
        // we don't want a shared cache to cross-contaminate. 30s cap
        // keeps typical stall re-visits fast while staying responsive
        // to seller edits (new listing, price drop, away toggle).
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=30')
            .body(body)
    }

    /** Items the user has purchased and still owns (= inventory).
     *  Hard-capped at the most recent 500 rows so a prolific collector
     *  doesn't force the server to serialise thousands of Listings on
     *  every SellItemsModal open. `X-Total-Count` header carries the
     *  true row count so the frontend can render "Showing most recent
     *  500 of N" when the cap is hit. Items sold off the inventory
     *  stop counting; this is purely a display cap. */
    @GetMapping("/inventory")
    ResponseEntity<List<Listing>> inventory(HttpServletRequest req) {
        def userId = requireUser(req)
        def rows = listingService.findOwnedBy(userId, 500)
        // The sell form takes a starting price from the item's floor, never from a bid.
        com.sboxmarket.service.BidPrices.mark(listingService.listingRepository, rows*.item.unique(false))
        long total = listingService.countOwnedBy(userId)
        ResponseEntity.ok()
            .header("X-Total-Count", String.valueOf(total))
            .body(rows)
    }

    /** Buy a listing using the current user's wallet balance.
     *  Accepts an optional `{expectedPrice: "9.99"}` body — when
     *  present, rejects with 409 PRICE_CHANGED if the server-side
     *  price has drifted (seller edit between modal render and Buy
     *  click). Same contract as the cart checkout guard from batch
     *  321. Body-less requests stay back-compat with older clients. */
    @PostMapping("/{id}/buy")
    ResponseEntity<Map> buy(@PathVariable Long id,
                            @RequestBody(required = false) Map body,
                            HttpServletRequest req) {
        def userId = requireUser(req)
        def user = steamUserRepository.findById(userId)
                .orElseThrow { new UnauthorizedException("Unknown user") }

        def wallet = walletRepository.findByUsername("steam_" + user.steamId64)
        if (wallet == null) {
            wallet = walletRepository.save(new Wallet(username: "steam_" + user.steamId64, balance: BigDecimal.ZERO))
        }

        // Optional price-match guard (batch 323). Match cart's
        // PRICE_CHANGED semantics: reject BEFORE the service call so
        // the wallet isn't debited at a surprise price.
        BigDecimal expected = null
        if (body?.expectedPrice != null) {
            expected = com.sboxmarket.util.MoneyParse.parse(body.expectedPrice, 'expectedPrice', 'INVALID_PRICE')
            def lOpt = listingService.findById(id)
            // A hidden or not yet live listing gets buy()'s own refusal, without its price.
            if (lOpt != null && !com.sboxmarket.util.ListingSight.offMarket(lOpt) && lOpt.price != null && lOpt.price.compareTo(expected) != 0) {
                throw new com.sboxmarket.exception.BadRequestException("PRICE_CHANGED",
                    "The price moved from \$${expected} to \$${lOpt.price}. You were not charged.")
            }
        }

        // The early check above gives a fast, friendly refusal; the ceiling
        // passed here is the authoritative one, checked against the row the
        // purchase transaction actually charges (2026-09-28 review).
        def result
        try {
            result = com.sboxmarket.config.WalletRace.again(expected, {
                def now = listingService.findById(id)
                now?.status != 'ACTIVE' || com.sboxmarket.util.ListingSight.offMarket(now) ? null : now.price
            }) {
                com.sboxmarket.config.SaleWatch.confirm {
                    expected != null
                        ? purchaseService.buy(wallet.id, userId, id, expected)
                        : purchaseService.buy(wallet.id, userId, id)
                }
            }
        } catch (org.springframework.orm.ObjectOptimisticLockingFailureException lost) {
            throw lostPurchaseRace(id, expected, lost)
        }
        // Batch 880 — include itemName + price in the response so the
        // frontend can render a personalised success toast ("Bought
        // 'Wizard Hat' for $15.95") instead of a generic "Purchase
        // complete". Pulls from the Listing returned by the service.
        def boughtListing = result.listing
        ResponseEntity.ok([
            transactionId: result.transactionId,
            newBalance   : result.newBalance,
            listingId    : id,
            itemName     : boughtListing?.item?.name,
            price        : boughtListing?.price,
            // P2P listings (real seller) open an escrow Trade; system/house
            // listings (sellerUserId == null) don't — the item is delivered
            // straight to the buyer's Platform Inventory. The frontend uses
            // this to point the success toast at the right place (Trades vs
            // the Sell page) instead of always saying "see Trades".
            tradeOpened  : (boughtListing?.sellerUserId != null)
        ])
    }

    /** A purchase that lost an optimistic-lock race was rolled back (nothing
     *  charged). The generic handler calls every such loss "someone else
     *  bought it first", but the row that moved may be the seller's price
     *  edit or the buyer's own wallet (a second purchase in another tab):
     *  the listing is still for sale. Re-read it and say what happened. */
    private RuntimeException lostPurchaseRace(Long id, BigDecimal expected, RuntimeException lost) {
        def now = listingService.findById(id)
        if (now == null || now.status != 'ACTIVE' || Boolean.TRUE.equals(now.hidden)) return lost
        if (expected != null && now.price != null && now.price.compareTo(expected) != 0) {
            return new com.sboxmarket.exception.BadRequestException("PRICE_CHANGED",
                "The price moved from \$${expected} to \$${now.price}. You were not charged.")
        }
        if (com.sboxmarket.config.WalletRace.lostWallet(lost)) {
            return new com.sboxmarket.exception.ConflictException("WALLET_BUSY", com.sboxmarket.config.WalletRace.BUSY)
        }
        new com.sboxmarket.exception.ConflictException("LISTING_CHANGED",
            "This listing changed while you were buying it. You were not charged. Check it and try again.")
    }

    /** List an owned item back on the market (from inventory). */
    @PostMapping("/sell")
    ResponseEntity<Map> sell(@Valid @RequestBody SellListingRequest body, HttpServletRequest req) {
        def userId = requireUser(req)
        def user = steamUserRepository.findById(userId)
                .orElseThrow { new UnauthorizedException("Unknown user") }

        def created = sellService.relist(userId, user.displayName ?: "Player",
            body.listingId, body.price, body.listingType, body.durationHours, body.description,
            body.buyNowPrice, body.maxDiscount)
        ResponseEntity.ok([
            listingId:    created.id,
            hidden:       Boolean.TRUE.equals(created.hidden),
            price:        created.price,
            status:       created.status,
            listingType:  created.listingType,
            expiresAt:    created.expiresAt,
            buyNowPrice:  created.buyNowPrice
        ])
    }

    @DeleteMapping("/{id}")
    ResponseEntity<Map> cancel(@PathVariable Long id, HttpServletRequest req) {
        def userId = requireUser(req)
        sellService.cancelListing(userId, id)
        ResponseEntity.ok([ok: true])
    }

    /** Stall management — edit your own listing's price / description / hidden flag / discount cap. */
    @PutMapping("/{id}/stall")
    ResponseEntity<Map> updateStall(@PathVariable Long id, @RequestBody Map body, HttpServletRequest req) {
        def userId = requireUser(req)
        // Banned/frozen sellers can't reprice or re-describe their listings —
        // brings this path to parity with every other seller-mutation
        // (SellService.relist/cancelAllActive, ListingService.bulkAdjustPrices,
        // reportListing, the Steam-list endpoints), which all ban-gate the
        // actor. Null-safe so envs that don't wire the guard (unit tests) are
        // unaffected.
        banGuard?.assertNotBanned(userId)
        def listing = listingService.getById(id)
        if (listing.sellerUserId != userId) {
            throw new com.sboxmarket.exception.ForbiddenException("Not your listing")
        }
        // Only a live listing is the seller's to edit. A SOLD row is the sale
        // record (and, once bought, the buyer's inventory row), so editing it
        // let the old seller rewrite a recorded sale price or description.
        if (listing.status != 'ACTIVE') {
            throw new com.sboxmarket.exception.BadRequestException("LISTING_NOT_ACTIVE",
                "Only active listings can be edited.")
        }
        // Capture the prior price so we can fire PRICE_DROPPED pings to
        // cart-holders after the save (batch 538). A drop from $50 to
        // $45 is a buy signal the cart-holder was waiting for — pushing
        // it converts abandoned carts into completed purchases.
        BigDecimal oldPrice = listing.price
        if (body.containsKey('price')) {
            def raw = body.price
            if (raw == null) {
                throw new com.sboxmarket.exception.BadRequestException("INVALID_PRICE", "Price is required")
            }
            // Bounded parse before the setScale below (exponent DoS).
            BigDecimal p = com.sboxmarket.util.MoneyParse.parse(raw, 'price', 'INVALID_PRICE')
            // Normalize to cents up-front, then floor at $0.01 — mirrors the
            // list-creation paths (SellService.relist + the Steam-list
            // endpoints). Without setScale, a sub-cent price like 0.004 cleared
            // the old ">0" check and Postgres ROUNDED it to 0.00 on the
            // NUMERIC(10,2) column → a live, instantly-buyable $0.00 listing
            // (grief the discount/top-deals sort, or wash-trade volume at zero
            // cost). setScale-then-floor makes 0.004→0.00→rejected while a
            // genuine 0.01 still passes, and stores every price at exactly 2dp.
            p = p.setScale(2, java.math.RoundingMode.HALF_UP)
            if (p < new BigDecimal("0.01")) throw new com.sboxmarket.exception.BadRequestException("INVALID_PRICE", "Price must be at least \$0.01")
            if (p > new BigDecimal("100000")) throw new com.sboxmarket.exception.BadRequestException("PRICE_TOO_HIGH", "Price must not exceed \$100,000")
            // Fairness guard: once a bid lands on an auction, the starting
            // price becomes binding — bidders pegged their offer to the
            // original ask. Letting the seller edit it mid-run would
            // either invalidate bids (confusing) or lock bids in against
            // a new number they never agreed to (unfair). Cancel + relist
            // is the intended escape hatch.
            if (listing.listingType == 'AUCTION' && (listing.bidCount ?: 0) > 0) {
                throw new com.sboxmarket.exception.BadRequestException("AUCTION_HAS_BIDS",
                    "Can't change the price on an auction that already has bids — it's locked and settles when it ends.")
            }
            // Keep the auction's Buy Now above its starting bid, the same
            // rule listing creation enforces. Raising the start past Buy Now
            // left bids required at $30 while Buy Now still sold at $20.
            if (listing.listingType == 'AUCTION' && listing.buyNowPrice != null && p >= listing.buyNowPrice) {
                throw new com.sboxmarket.exception.BadRequestException("INVALID_BUY_NOW",
                    "Starting bid must stay below this auction's Buy Now price (\$${listing.buyNowPrice.toPlainString()}).")
            }
            listing.price = p
        }
        // parseHiddenFlag (defined below for the /away endpoint) — bare
        // `body.hidden as Boolean` is unsafe because Jackson maps a JSON
        // string to String, and Groovy-truth makes every non-empty string
        // truthy → `{"hidden":"false"}` flipped the listing hidden=true
        // (seller un-hiding their listing actually re-hid it). Same bug
        // class as 692506e + 9913875.
        if (body.containsKey('hidden')) {
            def hide = parseHiddenFlag(body.hidden)
            // A hidden auction rejects new bids but still settles, so
            // hiding one that has bids froze the rivals out and let the
            // leader win at today's price — the same manipulation the
            // AUCTION_HAS_BIDS price lock above exists to stop.
            if (Boolean.TRUE.equals(hide) && !Boolean.TRUE.equals(listing.hidden) &&
                    listing.listingType == 'AUCTION' && (listing.bidCount ?: 0) > 0) {
                throw new com.sboxmarket.exception.BadRequestException("AUCTION_HAS_BIDS",
                    "Can't hide an auction that already has bids — it stays visible until it ends.")
            }
            listing.hidden = hide
            // The seller now owns this row's visibility: away mode's
            // return must not flip it back.
            listing.tradeLink = null
        }
        if (body.containsKey('description')) {
            // HTML-strip + cap at 500 chars — matches the column size
            // (V39), the SellService.relist cap, and the sell-form
            // textarea maxLength.
            String note = textSanitizer.clean(body.description as String, 500)
            // Bidders read the note before they bid. Sent back unchanged it passes.
            if (listing.listingType == 'AUCTION' && (listing.bidCount ?: 0) > 0 &&
                    (note ?: '') != (listing.description ?: '')) {
                throw new com.sboxmarket.exception.BadRequestException("AUCTION_HAS_BIDS",
                    "Can't change the note on an auction that already has bids. Bidders relied on it.")
            }
            listing.description = note
        }
        if (body.containsKey('maxDiscount')) {
            def raw = body.maxDiscount
            if (raw == null) {
                listing.maxDiscount = null
            } else {
                BigDecimal md = com.sboxmarket.util.MoneyParse.parse(raw, 'maxDiscount', 'INVALID_DISCOUNT')
                // Reject maxDiscount >= 1.0 — a 100%-off auto-accept would
                // let a $0.01 offer instantly buy the item. Matches
                // SellService.relist's `>= ONE` guard so the edit path is
                // no looser than listing creation (the old `> ONE` check
                // wrongly let exactly 1.0 through).
                if (md < BigDecimal.ZERO || md >= BigDecimal.ONE) {
                    throw new com.sboxmarket.exception.BadRequestException("INVALID_DISCOUNT",
                        "maxDiscount must be between 0 (no auto-accept) and 1 (100% off) exclusive")
                }
                listing.maxDiscount = md
            }
        }
        def saved = listingService.save(listing)
        if (!Boolean.TRUE.equals(saved.hidden)) listingService.notifyBuyersOfPriceCut(saved, oldPrice)
        // PRICE_DROPPED fan-out (batch 538). Fire when the seller
        // lowered the price — cart-holders who queued this exact
        // listing see a ping and can capture the cheaper price.
        // Capped at 50 recipients to bound fan-out cost on a listing
        // that sat in many carts.
        // A hidden listing can't be bought, so a cut on one must not tell
        // cart or offer holders to act on it (the bulk path skips them too).
        if (oldPrice != null && saved.price != null && saved.price < oldPrice
                && !Boolean.TRUE.equals(saved.hidden)
                && cartItemRepository != null && notificationService != null) {
            try {
                def others = cartItemRepository.findOtherUsersWithListing(saved.id, userId) ?: []
                // A buyer whose offer now meets the price gets that bell instead.
                others = others - (offerService?.buyersWhoseOfferMeets(saved.id, saved.price) ?: [])
                if (!others.isEmpty()) {
                    def itemName = saved.item?.name ?: 'an item in your cart'
                    def itemId = saved.item?.id
                    def dropAmount = oldPrice - saved.price
                    def dropPct = oldPrice > BigDecimal.ZERO
                        ? (dropAmount.divide(oldPrice, 2, java.math.RoundingMode.HALF_UP).multiply(new BigDecimal('100'))).intValue()
                        : 0
                    // Drop banned recipients (batch 316/317) — bell entry
                    // on a banned account is dead-end noise; banGuard
                    // rejects any re-shop attempt anyway.
                    def recipients = notificationService.filterActiveRecipients(others.take(50) as List<Long>)
                    recipients.each { uid ->
                        try {
                            notificationService.push(uid, 'PRICE_DROPPED',
                                "Cart item price drop · ${itemName}",
                                "${itemName} dropped from \$${oldPrice.toPlainString()} to \$${saved.price.toPlainString()}" +
                                    (dropPct > 0 ? " (−${dropPct}%)" : '') + ". Check out before it sells.",
                                saved.id,
                                itemId != null ? "/item/${itemId}?listing=${saved.id}" : '/cart')
                        } catch (Exception e) {
                            log.warn("PRICE_DROPPED push failed for uid=${uid}: ${e.message}")
                        }
                    }
                }
            } catch (Exception e) {
                log.warn("PRICE_DROPPED fan-out failed for listing=${saved.id}: ${e.message}")
            }
        }
        // Batch 699 — ping buyers whose pending offer would now execute
        // at the ask. Separate from the cart fan-out above because the
        // audience is tighter (offer amount ≥ new price) and the
        // messaging is more actionable ("your offer could buy outright
        // now"). Only fires on real drops.
        if (oldPrice != null && saved.price != null && saved.price < oldPrice
                && !Boolean.TRUE.equals(saved.hidden)
                && offerService != null) {
            try {
                offerService.notifyOfferHoldersOfPriceDrop(saved.id, oldPrice, saved.price,
                    saved.item?.name, saved.item?.id)
            } catch (Exception e) {
                log.warn("Offer-holder price-drop fan-out failed for listing=${saved.id}: ${e.message}")
            }
        }
        ResponseEntity.ok([id: saved.id, price: saved.price, hidden: saved.hidden, description: saved.description, maxDiscount: saved.maxDiscount])
    }

    /** User-facing report endpoint. Body: { reason: string, note?: string }. Returns
     *  the listing's new aggregate report_count + a thanks message. */
    @PostMapping("/{id}/report")
    ResponseEntity<Map> report(@PathVariable Long id,
                               @RequestBody(required = false) Map body,
                               HttpServletRequest req) {
        def userId = requireUser(req)
        String reason = body?.reason as String
        String note = body?.note as String
        ResponseEntity.ok(listingService.reportListing(id, userId, reason, note))
    }

    /** Reasons dropdown — served so the UI matches the backend's whitelist. */
    @GetMapping("/report-reasons")
    ResponseEntity<List<String>> reportReasons() {
        ResponseEntity.ok(listingService.getReportReasons())
    }

    /**
     * The seller-response deadline, served so the buy surfaces can state it
     * instead of guessing it.
     *
     * <b>Why this endpoint exists.</b> A buyer on /item/:id is told his wallet
     * is charged instantly. For a listing owned by another user, what he gets
     * back is not the item — it is a wait for a human being to send a Steam
     * trade offer by hand. The only bound on that wait lives here, in
     * {@code trade.seller-response-days}, read by
     * TradeService.autoCancelStaleSellerTrade; nothing served it to the
     * client, so every buy surface either said nothing about the deadline or
     * would have had to hard-code a copy of a tunable number. A number copied
     * into the SPA is a number that drifts silently the first time ops changes
     * the property — and a wrong deadline shown at the moment money moves is
     * how a dispute starts. This is the same value the auto-cancel sweep, the
     * seller nudge and the refund notification all quote.
     *
     * Public and unauthenticated on purpose: it is a published policy figure,
     * carries no user data, and the buyer who most needs it has not signed in
     * yet. The literal path is matched ahead of {@code /{id}} by Spring's
     * pattern comparator, so it does not collide with a listing lookup.
     */
    @GetMapping("/delivery-policy")
    ResponseEntity<Map> deliveryPolicy() {
        ResponseEntity.ok([
            sellerResponseDays: sellerResponseDays,
            // How long after the seller marks it sent the escrow releases to
            // the seller if the buyer never confirms. The sell form quotes it
            // ("you're paid when the buyer confirms, or automatically N days
            // after you mark it sent") so a seller knows when money arrives
            // without a support ticket. Same property and default as
            // TradeService.autoReleaseDays, for the reason given below.
            buyerConfirmDays:   buyerConfirmDays,
            // How long sale money waits before it can be withdrawn. Same
            // property and default as StripeService.saleHoldDays.
            saleHoldDays:       saleHoldDays,
            // What a card payment costs, so the price can be told before
            // sign-in. Null where no card can be charged.
            cardTerms:          publicDemoFilter?.enabled ? null : stripeService?.cardTerms()
        ] as Map)
    }

    /** Days after "marked sent" before an unconfirmed trade auto-releases to
     *  the seller. Property name and default are IDENTICAL to TradeService's
     *  `autoReleaseDays`, so the sell form cannot quote a window the release
     *  sweep does not honour. */
    @org.springframework.beans.factory.annotation.Value('${trade.auto-release-days:8}')
    long buyerConfirmDays

    @org.springframework.beans.factory.annotation.Value('${wallet.sale-withdrawal-hold-days:8}')
    long saleHoldDays = 8L

    /**
     * Days a seller has to send the Steam trade offer before the platform
     * cancels the trade and refunds the buyer in full. Default and property
     * name are deliberately IDENTICAL to TradeService's — two declarations of
     * one policy would be two policies the day one of them is changed.
     */
    @org.springframework.beans.factory.annotation.Value('${trade.seller-response-days:3}')
    long sellerResponseDays

    /**
     * Bulk freshness probe for the cart. The cart is persisted
     * client-side, so by the time a buyer opens /cart one or more
     * rows may have been bought by someone else (status != ACTIVE)
     * or had their price edited by the seller. Returns one row per
     * requested id — `active` false when the listing is no longer
     * purchasable, and the current `price` so the cart UI can flag
     * movement without the buyer being surprised at checkout.
     *
     * Capped at 50 ids per call so a crafted request can't fan out.
     * No auth needed: every field returned is already public on the
     * existing single-listing endpoint.
     */
    @PostMapping("/check-active")
    ResponseEntity<List<Map>> checkActive(@RequestBody Map body) {
        def raw = (body?.ids instanceof List) ? body.ids : []
        // Coerce each id defensively. A non-numeric string ({"ids":["abc"]}),
        // a boolean, or any other JSON value that Jackson maps to a non-numeric
        // Object used to bubble out of the bare `(it as Long)` cast as a
        // GroovyCastException — caught only by the catch-all handler and
        // surfaced as a 500 INTERNAL_ERROR on what is really a malformed-body
        // client mistake. Silently drop bad tokens so the freshness probe
        // degrades to a partial response (matches the bulkMerge / bulkCounts
        // family — WatchlistController#bulkMerge, BuyOrderController#countBulk,
        // ListingController#salesVelocity all use the same try/catch pattern).
        def ids = raw.take(50)
            .collect {
                if (it == null) return null
                try { Long.valueOf(it.toString()) } catch (Exception ignored) { null }
            }
            .findAll { it != null }
            .unique()
        if (ids.isEmpty()) return ResponseEntity.ok([])
        def rows = listingService.findByIds(ids)
        def byId = [:]
        rows.each { byId[it.id] = it }
        def out = ids.collect { id ->
            def l = byId[id]
            boolean active = l != null && l.status == 'ACTIVE' && !Boolean.TRUE.equals(l.hidden)
            // Price only for live, visible rows: getById 404s a hidden listing
            // to non-owners, and this probe used to hand its price out anyway.
            [
                id:     id,
                active: active,
                price:  active ? l.price : null
            ]
        }
        ResponseEntity.ok(out)
    }

    /** Platform-wide "Just sold" feed. Anonymous-friendly social-proof
     *  ticker on the homepage. Hard-capped at 30 rows; `soldAt` is
     *  indexed. Returns just the fields the card renderer needs so the
     *  payload stays small.
     *
     *  Signed-in viewers get the block-list filter applied so a blocked
     *  seller's last sale doesn't dangle on the ticker (batch 432) —
     *  parity with every other listing surface. Service-level filter
     *  already strips banned sellers for all audiences. */
    @GetMapping("/recent-sales")
    ResponseEntity<List<Map>> recentSales(@RequestParam(required = false) Integer limit,
                                          HttpServletRequest req) {
        def lim = Math.min(Math.max(limit ?: 10, 1), 30)
        def rows = listingService.findRecentSales(lim)
        def viewer = req?.session?.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        // The live tape names the seller of each sale; an anonymous shop's
        // sales go out under the neutral label.
        if (anonymousShopService != null) rows = anonymousShopService.maskSaleRows(rows, viewer)
        if (viewer != null && userBlockService != null) {
            def blocked = userBlockService.blockedIdsFor(viewer)
            if (!blocked.isEmpty()) {
                def set = new HashSet<>(blocked)
                rows = rows.findAll { r ->
                    r.sellerUserId == null || !set.contains(r.sellerUserId as Long)
                }
            }
        }
        // `private` because the viewer's block list filters rows out.
        // 30s matches the JustSoldRail's poll cadence so in-page polls
        // still hit the server on every cycle; the cache fires only for
        // cross-navigation reloads (modal open/close, route switches)
        // where the same data is re-requested inside the poll window.
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=30')
            .body(rows)
    }

    /** Top-N most-watched items site-wide, returned as the cheapest
     *  active listing per item. Drives the homepage "Most watched"
     *  social-proof rail (batch 273). Public — same audience as
     *  /api/listings/just-listed and the other rails. */
    @GetMapping("/most-watched")
    ResponseEntity<List<Listing>> mostWatched(@RequestParam(required = false) Integer limit,
                                              HttpServletRequest req) {
        def lim = Math.min(Math.max(limit ?: 8, 1), 30)
        def rows = filterBlocked(listingService.findMostWatched(lim), req)
        decorateWithSellerRating(rows)
        anonymize(rows, viewerOf(req))
        // Batch 811 — private cache: blocklist filter varies by viewer.
        // 60s matches the rail's client-side poll cadence; TopDealsRail
        // already caches at the same rate.
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=60')
            .body(rows)
    }

    /** Top-N most-viewed items site-wide, returned as the cheapest active
     *  listing per item. Drives the homepage "Most viewed" rail (batch
     *  412). Public — same audience as /api/listings/most-watched. */
    @GetMapping("/most-viewed")
    ResponseEntity<List<Listing>> mostViewed(@RequestParam(required = false) Integer limit,
                                             HttpServletRequest req) {
        def lim = Math.min(Math.max(limit ?: 8, 1), 30)
        def rows = filterBlocked(listingService.findMostViewed(lim), req)
        decorateWithSellerRating(rows)
        anonymize(rows, viewerOf(req))
        // Batch 811 — private cache (blocklist filter).
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=60')
            .body(rows)
    }

    /** Top-N hottest items over the last `days` days (default 7),
     *  returned as the cheapest active listing per item. Drives the
     *  "Hot right now" homepage rail (batch 289). Public — same
     *  audience as /api/listings/most-watched. */
    @GetMapping("/hottest")
    ResponseEntity<List<Listing>> hottest(@RequestParam(required = false) Integer limit,
                                          @RequestParam(required = false) Integer days,
                                          HttpServletRequest req) {
        def lim = Math.min(Math.max(limit ?: 8, 1), 30)
        def win = Math.min(Math.max(days ?: 7, 1), 30)
        def rows = filterBlocked(listingService.findHottest(lim, win), req)
        decorateWithSellerRating(rows)
        anonymize(rows, viewerOf(req))
        // Batch 811 — private cache (blocklist filter).
        ResponseEntity.ok()
            .header('Cache-Control', 'private, max-age=60')
            .body(rows)
    }

    /** Bulk recent-sales count per item over the rolling window
     *  (default 7 days, max 30) — drives the "🔥 N sold 7d" chip on
     *  marketplace cards (batch 288). Public, omits zero-count items
     *  to keep the JSON tight on a sparsely-traded grid. Tolerates
     *  malformed token in the comma-separated `ids` (silently drops
     *  bad entries) and caps the input list at 200 ids. */
    @GetMapping("/sales-velocity")
    ResponseEntity<Map<Long, Long>> salesVelocity(
            @RequestParam(required = false) String ids,
            @RequestParam(required = false) Integer days) {
        if (ids == null || ids.isBlank()) {
            return ResponseEntity.ok([:] as Map<Long, Long>)
        }
        List<Long> parsed = []
        for (String chunk : ids.split(',')) {
            try {
                def n = Long.valueOf(chunk.trim())
                if (n > 0L) parsed << n
            } catch (Exception ignored) { /* skip bad token */ }
        }
        if (parsed.isEmpty()) return ResponseEntity.ok([:] as Map<Long, Long>)
        if (parsed.size() > 200) parsed = parsed.take(200)
        int win = Math.min(Math.max(days ?: 7, 1), 30)
        long since = System.currentTimeMillis() - (win * 24L * 60L * 60L * 1000L)
        def rows = listingService.countRecentSalesByItemIds(parsed, since)
        Map<Long, Long> out = [:]
        rows.each { row ->
            def id    = row[0] as Long
            def count = (row[1] ?: 0L) as Long
            if (count > 0L) out[id] = count
        }
        // Public aggregate — viewer-agnostic item-id → sale-count.
        // 60s cache matches the grid's useMemo key stability so
        // scroll + filter changes on the same items don't re-fetch.
        ResponseEntity.ok()
            .header('Cache-Control', 'public, max-age=60')
            .body(out)
    }

    /** Toggle "Away mode" — hides ALL of the user's active listings in
     *  one shot. Optional `until` (epoch ms) schedules an automatic
     *  return: the hourly sweep flips visibility back on at that time
     *  and clears the field. Omitted / null = indefinite away mode
     *  (manual flip-back required). */
    @PostMapping("/away")
    ResponseEntity<Map> awayMode(@RequestBody Map body, HttpServletRequest req) {
        def userId = requireUser(req)
        if (body?.hidden == null) {
            throw new com.sboxmarket.exception.BadRequestException("MISSING_FIELD", "'hidden' field is required (true or false)")
        }
        // Bare `body.hidden as Boolean` is unsafe — Jackson maps
        // `{"hidden":"false"}` to the String "false", and Groovy-truth
        // makes EVERY non-empty string truthy, so the seller would
        // ENTER away-mode when they meant to leave it. Mirror the
        // SellerFollowController.parseMutedFlag pattern: accept a real
        // Boolean OR the explicit string forms; anything else is 400.
        def hidden = parseHiddenFlag(body.hidden)
        Long until = null
        if (body.until != null) {
            try {
                until = Long.valueOf(body.until.toString())
            } catch (NumberFormatException ignored) {
                throw new com.sboxmarket.exception.BadRequestException("INVALID_UNTIL",
                    "'until' must be an epoch-ms timestamp")
            }
        }
        def affected = listingService.setAwayMode(userId, hidden, until)
        ResponseEntity.ok([hidden: hidden, affected: affected, until: until])
    }

    /** Read the seller's current vacation-mode state — drives the
     *  "Return on …" chip in the My Stall toolbar so a returning user
     *  sees their scheduled resume time without flipping the toggle. */
    @GetMapping("/away")
    ResponseEntity<Map> awayState(HttpServletRequest req) {
        def userId = requireUser(req)
        Long until = null
        try {
            def user = steamUserRepository.findById(userId).orElse(null)
            until = user?.awayModeUntil
        } catch (Exception ignored) {}
        // "Hidden" is derived from the listing rows themselves — a stall
        // can be all-hidden without a return timer (manual indefinite
        // away). Cheap COUNT-flag derivation.
        // Away is on when away mode is hiding rows, or a return date is
        // set (a stall of only bid-on auctions has nothing to hide). A
        // listing the seller hid by hand doesn't count. Rows hidden
        // before the away marker existed: a fully hidden stall still
        // reads as away.
        boolean away = listingService.countAwayHiddenActive(userId) > 0 ||
            (until != null && until > System.currentTimeMillis())
        if (!away) {
            // Pre-marker away stalls only; hand-hidden rows are not away.
            away = listingService.isLegacyAwayStallFor(userId)
        }
        ResponseEntity.ok([
            hidden: away,
            until:  until
        ])
    }

    private Long requireUser(HttpServletRequest req) {
        def userId = req.session.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        if (userId == null) throw new UnauthorizedException()
        userId
    }

    /** Coerce a JSON `hidden` field to a real boolean. A bare
     *  `value as Boolean` is unsafe because Jackson maps a JSON string
     *  to `String`, and Groovy-truth makes every non-empty string
     *  truthy — so `{"hidden":"false"}` coerces to `true`. Handle the
     *  real `Boolean` + the string-encoded forms explicitly; anything
     *  else is a 400. Mirrors SellerFollowController.parseMutedFlag. */
    private static boolean parseHiddenFlag(Object raw) {
        if (raw instanceof Boolean) return raw
        if (raw instanceof String) {
            def s = raw.trim().toLowerCase()
            if (s == 'true')  return true
            if (s == 'false') return false
        }
        throw new com.sboxmarket.exception.BadRequestException('INVALID_FIELD',
            "'hidden' must be a boolean (true/false)")
    }
}

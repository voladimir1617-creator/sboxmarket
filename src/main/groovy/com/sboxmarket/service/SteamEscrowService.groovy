package com.sboxmarket.service

import com.sboxmarket.model.EscrowedItem
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.EscrowedItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.data.domain.PageRequest
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional

/**
 * Seller → bot DEPOSIT / custody orchestrator (the missing escrow leg).
 *
 * Closes the bot-escrow loop so a real item actually moves seller → bot →
 * buyer. The DELIVERY leg ({@link SteamDeliveryService}) already sends a
 * bot-held asset to the buyer and credits the seller through the frozen
 * TradeService release path; it was missing a concrete bot-held asset id.
 * This service provides it:
 *
 *   1. DEPOSIT — when a seller lists a Steam item, the bot sends the seller a
 *      trade offer that REQUESTS (receives, gives nothing) that specific
 *      590830 asset. The listing is created in status PENDING_ESCROW so it is
 *      NOT yet public and NOT buyable (every public query + PurchaseService.buy
 *      already gate on status='ACTIVE').
 *   2. CONFIRM — a scheduled poller checks each pending deposit's offer state
 *      AND the bot's own inventory; once the asset is genuinely held the
 *      custody row flips PENDING_DEPOSIT → IN_CUSTODY and the listing flips
 *      PENDING_ESCROW → ACTIVE (now buyable).
 *   2a. TIMEOUT — a scheduled safety sweeper gives up on deposits the seller
 *      never completes: a PENDING_DEPOSIT row older than
 *      {@code steam.escrow.deposit-timeout-hours} flips custody → FAILED and
 *      its held listing PENDING_ESCROW → CANCELLED, so the seller's item is
 *      never locked out of the market forever. The bot-escrow analogue of
 *      StripeService.sweepStalePendingDeposits.
 *   3. DELIVER — handled by SteamDeliveryService, which resolves the held
 *      assetId from the custody row keyed by the trade's listingId.
 *   4. RETURN — when a listing is cancelled / expires / goes unsold, the bot
 *      sends the held asset back to the seller and custody → RETURNED.
 *
 * ── Disabled-mode safe ────────────────────────────────────────────────────
 * EVERYTHING here is gated on {@code steamTradeBotService.enabled} (true only
 * when STEAM_BOT_BASE_URL is set). When the bot is unconfigured (dev / test /
 * CI, or prod before the bot host is live), {@link #isEscrowEnabled()} is
 * false: {@link #requestDepositForListing} is a no-op (listings stay ACTIVE
 * and buyable the legacy way, no deposit required), the scheduled pollers +
 * the timeout sweeper short-circuit, and the return path no-ops. So the entire
 * escrow path is inert and the marketplace keeps working exactly as before.
 */
@Service
@Slf4j
class SteamEscrowService {

    /** Listing status while the seller's item is being deposited into bot
     *  custody. NOT 'ACTIVE', so the listing is invisible to every public
     *  query and rejected by PurchaseService.buy until custody confirms. */
    static final String STATUS_PENDING_ESCROW = 'PENDING_ESCROW'
    static final String STATUS_ACTIVE = 'ACTIVE'
    /** Terminal listing state for a held listing whose deposit never completed
     *  — the timeout sweeper reverts PENDING_ESCROW → CANCELLED so the seller's
     *  item is no longer locked out of the market in a never-resolving hold.
     *  Matches the {ACTIVE, SOLD, CANCELLED} listing state machine. */
    static final String STATUS_CANCELLED = 'CANCELLED'

    @Autowired SteamTradeBotService steamTradeBotService
    @Autowired EscrowedItemRepository escrowRepository
    @Autowired ListingRepository listingRepository
    @Autowired(required = false) SteamUserRepository steamUserRepository
    @Autowired(required = false) NotificationService notificationService
    @Autowired(required = false) @org.springframework.context.annotation.Lazy ListingAlertService listingAlertService
    @Autowired(required = false) @org.springframework.context.annotation.Lazy SellerMarketPingService sellerMarketPingService
    @Autowired(required = false) @org.springframework.context.annotation.Lazy ListingService listingService
    @Autowired(required = false) @org.springframework.context.annotation.Lazy SteamInventoryService steamInventoryService
    @Autowired(required = false) AuditService auditService
    @Autowired(required = false) @org.springframework.context.annotation.Lazy EmailService emailService
    /** Staff alert for deposits stuck past their Steam hold. Optional. */
    @Autowired(required = false) @org.springframework.context.annotation.Lazy OpsAlertService opsAlertService

    /** Master switch for the escrow pollers, independent of the bot's own
     *  enabled flag — lets ops freeze deposit/return sweeps without unsetting
     *  the bot. Mirrors steam.delivery.enabled on the delivery side. */
    @Value('${steam.escrow.enabled:true}')
    boolean escrowSweepEnabled = true

    /** Message attached to deposit-request + return offers. */
    @Value('${steam.escrow.offer-message:SkinBox deposit}')
    String offerMessage

    /** Per-tick deposit-confirm candidate cap. */
    @Value('${steam.escrow.batch-size:50}')
    int batchSize = 50

    /** Hours an UNACCEPTED deposit may sit in PENDING_DEPOSIT before the
     *  timeout sweeper gives up on it: marks custody FAILED and reverts the
     *  held listing out of PENDING_ESCROW so the seller's item is no longer
     *  locked out of the market. 24h gives a seller a full day to accept the
     *  bot's deposit offer. Mirrors the Stripe stale-deposit sweeper's
     *  bounded-window posture.
     *
     *  ── This is the UNHELD deadline only ──────────────────────────────────
     *  It applies to a deposit the seller has not accepted, where the item is
     *  still in their own inventory and giving up costs nobody anything. It is
     *  explicitly NOT the deadline for a deposit sitting in a Steam trade hold
     *  — see {@link #depositDeadlineFor}, which is the single place that
     *  decides lateness. A constant cannot be the answer for a window Steam
     *  varies between 7 and 15 days. */
    @Value('${steam.escrow.deposit-timeout-hours:24}')
    int depositTimeoutHours = 24

    /** Grace window added to a Steam trade hold's OWN release time before the
     *  deposit is treated as overdue.
     *
     *  Steam releases a held item at {@code escrowEndsUnix}, but the asset does
     *  not appear in the bot's inventory at that instant — the release, Steam's
     *  own inventory propagation, and our next poll all add latency, and the
     *  published release time is itself approximate. 48h absorbs all of that
     *  without ever being the reason a genuinely-arrived item is called late.
     *
     *  This grace only affects when we start SHOUTING about a hold. It is not a
     *  give-up threshold: nothing in this service ever fails a deposit whose
     *  item has left the seller, at any age. */
    @Value('${steam.escrow.hold-grace-hours:48}')
    int holdGraceHours = 48

    /** Minimum gap between two escalations for the SAME overdue hold. Every
     *  escalation stamps updatedAt and the sweep's query is
     *  {@code updatedAt < cutoff}, so this is what stops one stuck item
     *  producing an ERROR line and a seller notification on every tick for the
     *  rest of the container's life. 6h keeps it visible without becoming noise
     *  an operator learns to scroll past. */
    @Value('${steam.escrow.hold-escalation-backoff-ms:21600000}')
    long holdEscalationBackoffMs = 21600000L

    /** Minimum gap between two return attempts for the SAME item. Every
     *  attempt stamps updatedAt, and the retry query is {@code updatedAt <
     *  cutoff}, so this is what stops a rate-limited bot from being retried on
     *  every tick — and stops a stranded item generating a log line every ten
     *  minutes forever. 10 minutes is well inside Steam's rate-limit window. */
    @Value('${steam.escrow.return-retry-backoff-ms:600000}')
    long returnRetryBackoffMs = 600000L

    /** Attempt count past which a still-held item is logged at ERROR rather
     *  than WARN. NOT a give-up threshold — the sweep keeps trying forever,
     *  because the thing it is trying to hand back is a real user's item and
     *  the platform is the one holding it. This only changes the volume. */
    @Value('${steam.escrow.return-alert-attempts:5}')
    int returnAlertAttempts = 5

    /** How long an item may sit in custody with no live listing or open trade
     *  before the reconcile sweep acts; longer than any deferred return takes. */
    @Value('${steam.escrow.stranded-grace-ms:1800000}')
    long strandedGraceMs = 1800000L

    /** Minimum gap between two deposit re-requests for the same listing.
     *  Shorter than the return backoff because the whole window is bounded by
     *  {@code deposit-timeout-hours} anyway: a seller who pastes a missing
     *  trade URL should get their bot offer within minutes, not hours, or the
     *  24h timeout arrives before the retry does any good. */
    @Value('${steam.escrow.deposit-retry-backoff-ms:300000}')
    long depositRetryBackoffMs = 300000L

    /** Hours a deposited skin is held before its listing goes live, counted
     *  from when the deposit trade completed (after any Steam trade hold).
     *
     *  Steam's Trade Protection lets the sender reverse a trade for 7 days and
     *  stops the receiver moving the item on. Skin.Club holds skin deposits for
     *  8 days before crediting them for that reason, and 192 (8 days) copies
     *  that: 7 days of protection plus a day of slack. Steam's protection is
     *  confirmed for CS2 and not confirmed for s&box (590830); set this to 0
     *  once the first real deposit shows s&box skins arriving tradable, and the
     *  hold then follows Steam's own tradable flag alone. Whatever this says,
     *  a skin Steam reports non-tradable is never put on sale. */
    @Value('${steam.escrow.trade-protection-hours:192}')
    int tradeProtectionHours = 192

    /** When a deposited listing goes on sale, in words, from the setting
     *  above. Sellers read it before they hand the skin over. */
    String goesLiveText() {
        int h = tradeProtectionHours
        if (h <= 0) return 'as soon as we have your item and Steam lets it move'
        int n = h % 24 == 0 ? h.intdiv(24) : h
        "${n} ${h % 24 == 0 ? 'day' : 'hour'}${n == 1 ? '' : 's'} after we receive your item".toString()
    }

    /** "24 hours": the time a seller has to accept a deposit offer. */
    String acceptWithinText() { hoursText(Math.max(1, depositTimeoutHours)) }

    private static String hoursText(long h) { "${h} hour${h == 1 ? '' : 's'}".toString() }

    /** How long a skin may be missing from the bot's inventory, across two
     *  successful reads, before the protection release sweep calls the
     *  deposit reversed. One read alone is never trusted: Steam's inventory
     *  can lag a trade by minutes. */
    @Value('${steam.escrow.missing-confirm-ms:1800000}')
    long missingConfirmMs = 1800000L

    /** Appended to the "offer declined" notices (deposit here, delivery in
     *  SteamDeliveryService): an offer declined by a script on a stolen Steam
     *  Web API key is the usual opening of a lookalike-offer scam. */
    static final String DECLINE_API_KEY_ADVICE =
            "If you didn't decline an offer yourself, revoke any Steam Web API key you didn't create at " +
            "steamcommunity.com/dev/apikey and change your Steam password."

    /** How long after a deposit offer comes back `declined` the seller's
     *  Steam inventory is re-read, once, to see whether the asset left them.
     *  Long enough for a lookalike offer from a scammer to have been accepted,
     *  short enough that staff hear about it the same hour. */
    @Value('${steam.escrow.decline-recheck-delay-ms:600000}')
    long declineRecheckDelayMs = 600000L

    /**
     * True only when the bot sidecar is configured. The whole escrow leg is
     * inert when this is false — listings are created ACTIVE the legacy way
     * and nothing is scheduled. Public so callers (the listing flow) can
     * decide whether to hold a Steam listing for deposit.
     */
    boolean isEscrowEnabled() {
        return steamTradeBotService != null && steamTradeBotService.enabled
    }

    // -----------------------------------------------------------------------
    // Steam trade holds — reading them, and what they do to the deadline
    // -----------------------------------------------------------------------

    /**
     * Read a Steam trade-hold release time out of a sidecar offer-status
     * response and return it in epoch MILLIS, or null when the offer carries no
     * hold.
     *
     * ── The units conversion is the whole method ──────────────────────────
     * The sidecar reports {@code escrowEndsUnix} in SECONDS (it is
     * {@code Math.floor(offer.escrowEnds.getTime() / 1000)} in
     * steam-bot/index.js). Every timestamp on {@code escrowed_items} is epoch
     * MILLIS. Storing the raw value would put the release date in January 1970
     * — a hold that expired 56 years ago — so every held deposit would read as
     * instantly overdue and the sweeper would fail and cancel it on the first
     * tick. That is the identical outcome to having no hold support at all,
     * except now with a populated column that makes it look handled. Hence a
     * named method with a test on it rather than an inline {@code * 1000}.
     *
     * Defensive about the shape because this crosses a process boundary: the
     * value arrives as whatever Jackson made of the JSON (Integer for small
     * values, Long, or a String), and a hold 15 days out is ~1.7e9 seconds,
     * which overflows nothing but does arrive as an Integer often enough to
     * matter. Non-positive and unparseable values read as "no hold" rather than
     * as an epoch at the dawn of 1970.
     */
    static Long readEscrowEndsMillis(SteamBotResult res) {
        if (res == null || res.raw == null) return null
        def raw = res.raw['escrowEndsUnix']
        if (raw == null) return null
        long seconds
        try {
            seconds = (raw instanceof Number) ? ((Number) raw).longValue()
                                              : Long.parseLong(String.valueOf(raw).trim())
        } catch (Exception ignore) {
            return null
        }
        if (seconds <= 0L) return null
        return seconds * 1000L
    }

    /**
     * The instant after which a deposit is genuinely late — the single place
     * that decides it, and the reason the timeout is a function of the hold
     * rather than a constant.
     *
     * Three cases, in the order they are checked, because the later ones are
     * only safe once the earlier ones are ruled out:
     *
     *   1. A KNOWN hold ({@code escrowEndsAt} set) — late only once Steam's own
     *      release time has passed plus {@link #holdGraceHours}. This is the
     *      case that the flat 24h constant got catastrophically wrong: Steam
     *      holds for 7-15 days, so hour 24 of a hold is not late, it is early.
     *
     *   2. Accepted, hold unknown ({@code depositAcceptedAt} set) — NEVER late,
     *      returns {@link Long#MAX_VALUE}. The item has left the seller's
     *      inventory and this row is the only record of where it went. There is
     *      no deadline at which throwing that record away becomes the right
     *      move, so there is no deadline. The overdue-hold sweep escalates
     *      these instead; it never fails them.
     *
     *   3. Neither ({@code createdAt} only) — the ordinary unheld deadline,
     *      {@link #depositTimeoutHours} after the deposit was requested. The
     *      seller still holds the item, so giving up costs nothing but a
     *      listing, and the pre-existing 24h behaviour is exactly right.
     */
    long depositDeadlineFor(EscrowedItem e) {
        if (e == null) return Long.MAX_VALUE
        if (e.escrowEndsAt != null) {
            return e.escrowEndsAt + Math.max(0L, (long) holdGraceHours) * 60L * 60L * 1000L
        }
        if (e.depositAcceptedAt != null) return Long.MAX_VALUE
        long created = e.createdAt != null ? e.createdAt : System.currentTimeMillis()
        return created + Math.max(1L, (long) depositTimeoutHours) * 60L * 60L * 1000L
    }

    /** True when {@code now} is past {@link #depositDeadlineFor}. The sweeps'
     *  SQL does the coarse selection; this is the authoritative per-row gate
     *  applied before anything irreversible happens to the row. */
    boolean isDepositOverdue(EscrowedItem e, long now = System.currentTimeMillis()) {
        return now > depositDeadlineFor(e)
    }

    /** Human-readable release date for a hold, for seller-facing copy. UTC so
     *  the sentence is unambiguous rather than rendered in the server's
     *  incidental timezone. */
    static String formatHoldRelease(Long escrowEndsAtMillis) {
        if (escrowEndsAtMillis == null) return null
        return java.time.Instant.ofEpochMilli(escrowEndsAtMillis)
                .atZone(java.time.ZoneOffset.UTC)
                .format(java.time.format.DateTimeFormatter.ofPattern('EEE, MMM d', Locale.ENGLISH)) + ' (UTC)'
    }

    // -----------------------------------------------------------------------
    // 1. DEPOSIT — bot requests the seller's asset on list
    // -----------------------------------------------------------------------

    /**
     * Kick off a deposit for a freshly-created Steam listing: the bot sends the
     * seller a trade offer REQUESTING {@code assetId}. Persists a
     * PENDING_DEPOSIT custody row and (if the bot accepted the request) flips
     * the listing to PENDING_ESCROW so it isn't buyable until custody confirms.
     *
     * No-op (returns null) when escrow is disabled — the caller keeps the
     * listing ACTIVE the legacy way.
     *
     * @return the persisted {@link EscrowedItem}, or null when escrow is
     *         disabled / inputs are unusable / the seller has no trade URL.
     */
    @Transactional
    EscrowedItem requestDepositForListing(Listing listing, String assetId, String marketHashName) {
        if (!escrowEnabled) return null
        if (listing == null || listing.id == null) return null
        if (assetId == null || assetId.trim().isEmpty()) {
            log.warn("SteamEscrow: listing ${listing?.id} has no assetId; cannot deposit")
            return null
        }
        // Idempotency — never create a second deposit for the same listing.
        def existing = escrowRepository.findByListingId(listing.id)
        if (existing != null) return existing

        String tradeUrl = resolveSellerTradeUrl(listing.sellerUserId)
        if (tradeUrl == null || tradeUrl.trim().isEmpty()) {
            // Surface a clear, actionable custody row so the seller/staff can
            // see WHY the listing never went live. The listing is held in
            // PENDING_ESCROW (not buyable) rather than silently ACTIVE — a
            // listing we can't escrow must not be sold.
            def row = persist(new EscrowedItem(
                    listingId: listing.id,
                    sellerUserId: listing.sellerUserId,
                    assetId: assetId.trim(),
                    marketHashName: marketHashName,
                    custodyState: EscrowedItem.PENDING_DEPOSIT,
                    lastError: 'seller has no Steam trade URL — set one in Profile to deposit'))
            holdListing(listing.id)
            log.warn("SteamEscrow: seller ${listing.sellerUserId} has no trade URL; listing ${listing.id} held PENDING_ESCROW")
            notifyBatch(row, 'Add your Steam trade URL', "Your listing can't go live until you add a Steam trade URL in Profile so our bot can receive the item.",
                    "Your listings can't go live until you add a Steam trade URL in Profile so our bot can receive the items.")
            return row
        }

        // Hold the listing FIRST (PENDING_ESCROW) so there is never a window in
        // which it is ACTIVE-and-buyable without the item being in custody.
        holdListing(listing.id)

        def row = new EscrowedItem(
                listingId: listing.id,
                sellerUserId: listing.sellerUserId,
                assetId: assetId.trim(),
                marketHashName: marketHashName,
                custodyState: EscrowedItem.PENDING_DEPOSIT)

        SteamBotResult res = steamTradeBotService.requestItems(tradeUrl, [assetId.trim()], messageFor(row))
        if (res.ok) {
            row.depositOfferId = res.offerId
            row.depositOfferSentAt = System.currentTimeMillis()
            row.lastError = null
            persist(row)
            log.info("SteamEscrow: deposit offer ${res.offerId} requested for listing ${listing.id} asset ${assetId}")
            notifyAcceptOffer(row)
        } else {
            // Persist the row WITHOUT an offer id so a later retry can
            // re-request. Listing stays held (PENDING_ESCROW) — not buyable.
            // A refusal the sidecar marks retryable:false is not re-sent
            // until the seller's trade URL or the asset changes.
            String why = "${res.errorCode}: ${res.message}".toString()
            row.lastError = res.retryable ? why
                    : SteamBotResult.haltNote(SteamBotResult.inputKey(tradeUrl, [assetId.trim()]), why)
            persist(row)
            log.warn("SteamEscrow: deposit request failed for listing ${listing.id}: ${res.errorCode} ${res.message}")
        }
        return row
    }

    // -----------------------------------------------------------------------
    // 2. CONFIRM — scheduled poll of pending deposits
    // -----------------------------------------------------------------------

    /**
     * Poll deposits awaiting custody. For each PENDING_DEPOSIT row with a
     * deposit offer: check the offer state; once Steam reports it accepted AND
     * the bot inventory actually holds the asset, flip custody → IN_CUSTODY and
     * the listing PENDING_ESCROW → ACTIVE (buyable).
     */
    @Scheduled(initialDelayString = '${steam.escrow.initial-delay-ms:25000}',
               fixedDelayString = '${steam.escrow.poll-interval-ms:30000}')
    void pollDeposits() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        List<EscrowedItem> pending
        try {
            pending = escrowRepository.findPendingDeposits(PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception e) {
            log.warn("SteamEscrow: failed to load pending deposits: ${e.message}")
            return
        }
        if (pending.isEmpty()) return
        // Fetch the bot inventory ONCE per tick and reuse it for every row's
        // custody confirmation (avoids one /inventory call per pending row).
        Map botInventory = fetchBotInventoryIndex()
        for (EscrowedItem e : pending) {
            try { confirmDeposit(e.id, botInventory) } catch (Exception ex) {
                log.warn("SteamEscrow: error confirming deposit ${e?.id}: ${ex.message}")
            }
        }
    }

    /**
     * Confirm one pending deposit. Re-loads the row (it may have advanced),
     * polls the deposit offer, and — when accepted and the asset is held —
     * promotes custody + listing. {@code botInventory} is the per-tick
     * inventory index (assetId/marketHashName → held assetId); null forces a
     * fresh fetch (direct-call path).
     */
    @Transactional
    void confirmDeposit(Long escrowId, Map botInventory = null) {
        EscrowedItem e = escrowRepository.findById(escrowId).orElse(null)
        if (e == null) return
        if (e.custodyState != EscrowedItem.PENDING_DEPOSIT
                && e.custodyState != EscrowedItem.IN_ESCROW_HOLD) return
        if (e.depositOfferId == null || e.depositOfferId.trim().isEmpty()) return

        SteamBotResult res = steamTradeBotService.getOfferStatus(e.depositOfferId)
        if (!res.ok) {
            touchError(e, "poll ${res.errorCode}: ${res.message}")
            return
        }

        // Record the hold BEFORE branching on anything else. Steam attaches
        // escrowEnds to the offer as soon as the hold exists, which can be
        // while the offer still reads `in_escrow` rather than `accepted` — so
        // reading it only on the accepted branch would miss the entire window
        // the value is most needed in. Persisting it here is also what stops
        // the timeout sweeper from failing the row (findStalePendingDeposits
        // requires escrowEndsAt IS NULL), so this assignment is the actual
        // mechanism that prevents the orphaning, not merely a record of it.
        Long holdEnds = readEscrowEndsMillis(res)
        boolean newHold = holdEnds != null && e.escrowEndsAt == null
        if (holdEnds != null) e.escrowEndsAt = holdEnds

        if (res.terminalFailure) {
            // Seller declined / let the deposit offer expire.
            //
            // Only safe to fail this row while the item is still the seller's.
            // Once depositAcceptedAt is set the asset has left their inventory,
            // and a terminal status arriving after that is a contradiction we
            // must not resolve by throwing away the only pointer to a real
            // item. Keep the row, shout, and let the overdue-hold sweep and an
            // operator work out where it went.
            if (e.depositAcceptedAt != null) {
                touchError(e, "offer reported ${res.status} AFTER acceptance — item location unconfirmed")
                log.error("SteamEscrow: deposit offer ${e.depositOfferId} for listing ${e.listingId} " +
                        "reported terminal (${res.status}) AFTER it was accepted — the item has already left " +
                        "seller ${e.sellerUserId}. Row deliberately NOT failed: custody=${e.custodyState} " +
                        "escrow=${e.id} asset=${e.assetId}. Manual reconciliation required.")
                return
            }
            // The item never moved — cancelling costs the seller a listing and
            // nothing else. Mark FAILED and cancel the held listing too: left
            // PENDING_ESCROW it still counted as live, so the "Re-list to try
            // again" below was refused with ALREADY_LISTED and the seller was
            // stuck until they found Cancel in My Stall.
            e.custodyState = EscrowedItem.FAILED
            e.lastError = "deposit offer ${res.status}"
            // A decline can be a script on a stolen Steam Web API key that
            // then sends the seller a lookalike offer. Stamp it so
            // sweepDeclinedDepositRechecks reads the seller's inventory once,
            // a few minutes from now, and so the fraud rollup can see how
            // fast it came. Expired / canceled are ours or Steam's, not this.
            if (res.status == 'declined' && e.depositDeclinedAt == null) {
                e.depositDeclinedAt = System.currentTimeMillis()
            }
            touch(e)
            cancelHeldListing(e.listingId)
            log.warn("SteamEscrow: deposit offer ${e.depositOfferId} for listing ${e.listingId} is terminal (${res.status}); listing cancelled")
            if (e.returnRequestedAt == null) {
                String notice = "Your deposit trade offer was ${res.status}, so your listing didn't go live. Re-list to try again."
                String notices = "Your deposit trade offers were ${res.status}, so these listings didn't go live. Re-list to try again."
                // A decline the seller didn't make can be a script on a
                // stolen Steam Web API key; tell them how to shut it out.
                if (res.status == 'declined') {
                    notice += ' ' + DECLINE_API_KEY_ADVICE
                    notices += ' ' + DECLINE_API_KEY_ADVICE
                }
                notifyBatch(e, "Steam offer ${res.status}", notice, notices)
            }
            return
        }

        // `in_escrow` — Steam has the item and is holding it. The seller has
        // already parted with it, so this row must never again be a candidate
        // for the give-up path, and the seller must be told what is happening
        // rather than watching a listing sit "pending" for a fortnight.
        if (res.inEscrow || (holdEnds != null && !res.accepted)) {
            enterEscrowHold(e, holdEnds, newHold)
            return
        }

        if (!res.accepted) {
            // active / pending — the seller has not acted yet. Item is still
            // theirs; the ordinary 24h unheld deadline applies.
            if (newHold) touch(e)
            return
        }

        // From here the offer is ACCEPTED: the item is out of the seller's
        // inventory for good. Stamp that fact before anything else can fail,
        // because it is what disqualifies this row from ever being timed out.
        if (e.depositAcceptedAt == null) e.depositAcceptedAt = System.currentTimeMillis()

        // Offer accepted. Confirm the bot ACTUALLY holds the asset before we
        // make the listing buyable — the offer being "accepted" plus the asset
        // appearing in the bot inventory is the platform's proof of custody.
        Map index = botInventory != null ? botInventory : fetchBotInventoryIndex()
        String held = resolveHeldAssetId(e, index)
        if (held == null) {
            // Accepted, but the asset is not in the bot's inventory: a Steam
            // trade hold, ordinary propagation lag, or a transient inventory
            // fetch failure. All three mean the same thing about custody — the
            // item has left the seller and the bot cannot yet touch it — so all
            // three go to IN_ESCROW_HOLD.
            //
            // Parking it here rather than leaving it PENDING_DEPOSIT is what
            // gives it a watcher: PENDING_DEPOSIT rows with the item already
            // gone are excluded from the timeout sweep (correctly — failing
            // them orphans the item) but were then in NO sweep's candidate set
            // at all, which is the same silence one state to the left.
            // IN_ESCROW_HOLD is polled until the asset lands and escalated if
            // it never does.
            enterEscrowHold(e, holdEnds, newHold)
            return
        }

        e.heldAssetId = held

        // The skin is in the bot. Before it can be sold, Steam's Trade
        // Protection has to be over: until then the seller can reverse the
        // deposit and the bot cannot send the skin to a buyer.
        Long protectedUntil = protectionEndFor(e)
        if (isProtected(e, protectedUntil, index)) {
            enterTradeProtection(e, protectedUntil)
            return
        }

        e.custodyState = EscrowedItem.IN_CUSTODY
        e.lastError = null
        touch(e)
        if (e.returnRequestedAt != null) {
            // The seller cancelled the listing before accepting the deposit
            // offer (returnToSeller). IN_CUSTODY plus returnRequestedAt is the
            // return sweep's queue, which sends the skin straight back; the
            // listing stays cancelled and the seller is not told it is live.
            log.info("SteamEscrow: listing ${e.listingId} deposit arrived after the seller cancelled; " +
                    "IN_CUSTODY (held ${held}), queued for return")
            notifyBatch(e, 'On its way back',
                    "We received your item after you cancelled this listing, so our bot is sending it back to you. " +
                    "Accept the Steam offer from our bot to receive it.",
                    "We received these items after you cancelled their listings, so our bot is sending them back to you. " +
                    "Accept each Steam offer from our bot to receive them.")
            return
        }
        // Make the listing buyable: PENDING_ESCROW -> ACTIVE.
        def activated = activateListing(e.listingId)
        if (closed(activated)) {
            queueReturnOfClosedListing(e)
            return
        }
        log.info("SteamEscrow: listing ${e.listingId} item now IN_CUSTODY (held asset ${held}); listing activated")
        notifyLive(e, activated, "We've received your item — your listing is now live on the marketplace.",
                "We've received your items — your listings are now live on the marketplace.")
    }

    /**
     * Move a deposit into {@link EscrowedItem#IN_ESCROW_HOLD}: the seller has
     * parted with the item and the bot cannot use it yet.
     *
     * Stamps {@code depositAcceptedAt} if it is not already set — that stamp,
     * not the state, is what permanently disqualifies the row from the give-up
     * path, so it must survive even if the state is later changed by hand.
     *
     * The seller is notified ONCE per hold, and only when there is a real
     * release date to tell them. A hold is the single most alarming thing that
     * can happen to a first-time seller — their item has vanished from their
     * inventory and their listing is not live — and the difference between
     * "pending" and "in a Steam trade hold until 14 March, then it goes live
     * automatically" is the difference between a support ticket and a shrug.
     * When there is no known release date we stay quiet rather than inventing
     * one: an ordinary few-second inventory propagation lag also lands here,
     * and notifying on that would train the seller to ignore the message that
     * matters.
     */
    private void enterEscrowHold(EscrowedItem e, Long holdEnds, boolean newHold) {
        boolean firstEntry = e.custodyState != EscrowedItem.IN_ESCROW_HOLD
        if (e.depositAcceptedAt == null) e.depositAcceptedAt = System.currentTimeMillis()
        e.custodyState = EscrowedItem.IN_ESCROW_HOLD
        String release = formatHoldRelease(e.escrowEndsAt)
        e.lastError = release != null
                ? "Steam trade hold — item releases ${release}".toString()
                : 'item accepted by Steam; awaiting arrival in bot inventory'
        touch(e)
        if (firstEntry || newHold) {
            log.info("SteamEscrow: listing ${e.listingId} deposit is IN_ESCROW_HOLD " +
                    "(escrow=${e.id} seller=${e.sellerUserId} releases=${release ?: 'unknown'})")
        }
        if (release != null && (firstEntry || newHold)) {
            notifyBatch(e, 'Held by Steam',
                    "Steam is holding your item until ${release} — this is Steam's trade hold, not us. " +
                    "We already have the trade; your listing goes live automatically the moment the hold ends. " +
                    "Adding the Steam Mobile Authenticator removes this delay on future trades.",
                    "Steam is holding these items until ${release} — this is Steam's trade hold, not us. " +
                    "We already have the trades; your listings go live automatically the moment the hold ends. " +
                    "Adding the Steam Mobile Authenticator removes this delay on future trades.")
        }
    }

    // -----------------------------------------------------------------------
    // 3. TIMEOUT — give up on deposits the seller never completed
    // -----------------------------------------------------------------------

    /**
     * Production-safety sweeper for STUCK deposits. {@link #pollDeposits} only
     * ever ADVANCES a row that has a depositOfferId AND whose offer Steam
     * reports accepted; it has no give-up path. So a deposit the seller never
     * accepts (offer sits {@code active} forever) — or a row whose offer never
     * got created at all ({@code depositOfferId} null after a transient bot
     * failure, which {@code findPendingDeposits} won't even return) — sits in
     * PENDING_DEPOSIT / listing PENDING_ESCROW FOREVER, locking the seller's
     * item out of the market with no auto-resolution.
     *
     * This is the missing timeout leg, the bot-escrow analogue of
     * {@link com.sboxmarket.service.StripeService#sweepStalePendingDeposits}.
     * For each PENDING_DEPOSIT row older than {@code deposit-timeout-hours}:
     *   - custody PENDING_DEPOSIT → FAILED (atomic, status-guarded claim), and
     *   - listing PENDING_ESCROW → CANCELLED (frees the item — a listing whose
     *     deposit never landed must NOT become buyable, so we cancel rather
     *     than re-activate), and
     *   - the seller is notified to re-list.
     *
     * ── Disabled-mode safe ────────────────────────────────────────────────
     * Gated on {@link #escrowSweepEnabled} AND {@link #isEscrowEnabled} exactly
     * like {@link #pollDeposits}, so it is a complete no-op when the Steam bot
     * is unconfigured (STEAM_BOT_BASE_URL unset — dev / test / CI, or prod
     * before the bot host is live). Its one bot call cancels the row's Steam
     * deposit offer before the row is failed (see {@link #depositOfferDead}):
     * the row is failed only once Steam says the offer can no longer be
     * accepted, and an offer the seller already accepted is confirmed as a
     * deposit instead.
     *
     * NOT @Transactional — like StripeService.sweepStalePendingDeposits this
     * runs per-row atomic conditional UPDATEs (multi-pod claim) rather than a
     * shared outer tx, with a batch cap and per-row try/catch so one bad row
     * can't abort the sweep.
     */
    @Scheduled(initialDelayString = '${steam.escrow.timeout-initial-delay-ms:60000}',
               fixedDelayString = '${steam.escrow.timeout-interval-ms:3600000}')
    void sweepStalePendingDeposits() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        long timeoutMs = Math.max(1L, (long) depositTimeoutHours) * 60L * 60L * 1000L
        long cutoff = System.currentTimeMillis() - timeoutMs
        List<EscrowedItem> stale
        try {
            stale = escrowRepository.findStalePendingDeposits(cutoff,
                    PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception e) {
            log.warn("SteamEscrow: failed to load stale pending deposits: ${e.message}")
            return
        }
        if (stale.isEmpty()) return
        log.info("SteamEscrow: ${stale.size()} candidate stale PENDING_DEPOSIT row(s) past ${depositTimeoutHours}h; racing for claims")

        int failed = 0
        Map<Long, List<EscrowedItem>> givenUp = [:]
        long now = System.currentTimeMillis()
        for (EscrowedItem e : stale) {
            try {
                // Authoritative per-row gate. The SQL above already excludes
                // accepted / held rows, but this is the money question — "is
                // giving up on this row safe?" — and it is answered here, in
                // one place, by the same helper the tests pin. A row that
                // slipped through the query (an escrowEndsAt written between
                // the read and now, a hand-edited row) is dropped rather than
                // failed. Cheap, and the failure mode it guards is losing a
                // real item.
                if (!isDepositOverdue(e, now)) {
                    log.debug("SteamEscrow: escrow=${e.id} matched the stale query but is not overdue " +
                            "(deadline=${depositDeadlineFor(e)}) — skipping")
                    continue
                }
                if (e.depositAcceptedAt != null || e.escrowEndsAt != null) {
                    // Belt and braces on the one mistake that costs an item.
                    log.warn("SteamEscrow: refusing to time out escrow=${e.id} listing=${e.listingId} — " +
                            "the item has already left the seller (accepted=${e.depositAcceptedAt} " +
                            "holdEnds=${e.escrowEndsAt}). Handled by the escrow-hold sweep instead.")
                    continue
                }
                // Kill the Steam offer BEFORE giving up on the row. The bot's
                // offers stay acceptable for 14 days, so a row failed while its
                // offer was still open let the seller accept on day 2 and
                // hand the skin to the bot with nothing tracking it.
                if (!depositOfferDead(e)) continue
                // Multi-pod / out-of-band claim. Flips custody
                // PENDING_DEPOSIT→FAILED only if the row is still
                // PENDING_DEPOSIT — a sibling pod, or a last-second
                // confirmDeposit that promoted the row to IN_CUSTODY, makes
                // this UPDATE miss (0 rows) and we bail WITHOUT reverting the
                // listing, so a just-deposited item is never wrongly failed.
                int claimed = escrowRepository.claimTimeoutPendingDeposit(
                        e.id,
                        "deposit not completed within ${depositTimeoutHours}h — timed out".toString(),
                        System.currentTimeMillis())
                if (claimed == 0) {
                    log.debug("SteamEscrow: timeout claim lost for escrow=${e.id} — sibling pod or last-second deposit")
                    continue
                }
                failed++
                // Free the seller's item: revert the held listing out of
                // PENDING_ESCROW. Own try/catch (already inside the per-row
                // one) — even if the listing flip hiccups the custody row is
                // already FAILED, so the row won't be re-swept.
                cancelHeldListing(e.listingId)
                if (e.sellerUserId != null) givenUp.computeIfAbsent(e.sellerUserId, { [] }) << e
            } catch (Exception ex) {
                log.warn("SteamEscrow: stale-deposit sweep failed on escrow=${e?.id}: ${ex.message}")
            }
        }
        givenUp.each { seller, rows -> tellTimedOut(seller, rows) }
        log.info("SteamEscrow: stale-deposit sweep failed ${failed} of ${stale.size()} candidate(s) (rest claimed by sibling pods or deposited last-second)")
    }

    /** One bell and one email for everything a sweep cancelled for a seller,
     *  naming the items: they have left My Stall, so nothing else says which
     *  ones he has to list again. */
    private void tellTimedOut(Long sellerUserId, List<EscrowedItem> rows) {
        List<String> names = rows.collect { itemName(it) }
        int n = names.size()
        boolean one = n == 1
        String named = one ? names[0] : n <= 5 ? names[0..-2].join(', ') + ' and ' + names[-1]
                : names.take(4).join(', ') + " and ${n - 4} more"
        try {
            notificationService?.safePush(sellerUserId, 'TRADE_DEPOSIT',
                    (one ? "Listing cancelled · ${named}" : "Listings cancelled · ${n} items").toString(),
                    ("We did not receive ${named} within ${acceptWithinText()}, so the listing${one ? ' was' : 's were'} cancelled. " +
                     "Any Steam offer our bot had sent is withdrawn. To try again, list ${one ? 'it' : 'them'} again and accept the new " +
                     "Steam offer${one ? '' : 's'} in time.").toString(),
                    rows[0].listingId, '/sell')
        } catch (Exception ignore) { /* best-effort */ }
        try {
            def seller = steamUserRepository?.findById(sellerUserId)?.orElse(null)
            if (emailService?.canSendTo(seller, 'TRADES')) {
                emailService.sendDepositsTimedOut(seller.email, seller.displayName, names, acceptWithinText())
            }
        } catch (Exception ex) {
            log.warn("SteamEscrow: timed-out email to seller ${sellerUserId} failed: ${ex.message}")
        }
    }

    /**
     * Before a pending deposit is given up on: make sure its Steam offer can
     * no longer be accepted. True when there is no offer, or Steam says it is
     * cancelled (now or already: declined / expired / canceled). False, with
     * the row left PENDING_DEPOSIT for a later tick, when the cancel failed,
     * or when the seller had already accepted it: that row is routed down the
     * ordinary accept path ({@link #confirmDeposit}) instead of being failed.
     */
    private boolean depositOfferDead(EscrowedItem e) {
        String offerId = e.depositOfferId?.trim()
        if (!offerId) return true
        SteamBotResult c = steamTradeBotService.cancelOffer(offerId)
        if (c.offerCancelled) return true
        if (c.offerAlreadyAccepted) {
            log.warn("SteamEscrow: escrow=${e.id} listing=${e.listingId} deposit offer ${offerId} was already " +
                    "${c.status ?: 'accepted'} when we went to cancel it — treating it as received")
            confirmDeposit(e.id)
            return false
        }
        touchError(e, "deposit offer ${offerId} not cancelled (${c.errorCode}: ${c.message}); retrying")
        log.warn("SteamEscrow: could not cancel deposit offer ${offerId} for escrow=${e.id} listing=${e.listingId}: " +
                "${c.errorCode} ${c.message}; row left PENDING_DEPOSIT and retried next sweep")
        return false
    }

    // -----------------------------------------------------------------------
    // 3a. ESCROW HOLDS — watch them, escalate them, never give up on them
    // -----------------------------------------------------------------------

    /**
     * Escalation sweep for deposits stuck inside a Steam trade hold that has
     * run past its own release time plus {@link #holdGraceHours}.
     *
     * ── This sweep has no give-up state, on purpose ───────────────────────
     * Every row it touches has {@code depositAcceptedAt} set, which means the
     * seller no longer has the item. The custody row is therefore the only
     * record of where a real person's real item went. There is no state this
     * sweep could move the row to that would improve the seller's position, and
     * exactly one that would destroy it — FAILED, which is precisely how the
     * pointer got lost in the bug this wave closes. So it logs, tells the
     * seller the truth, and leaves the row exactly where it is, for an operator
     * to act on. Same posture, for the same reason, as
     * {@link #sweepPendingReturns}.
     *
     * The confirm poller keeps polling these rows the whole time
     * ({@code findPendingDeposits} includes IN_ESCROW_HOLD), so the ordinary
     * happy ending — the hold expires, the asset appears, custody flips
     * IN_CUSTODY and the listing goes live — needs nothing from this sweep at
     * all. This only fires when that did NOT happen, which is exactly when a
     * human needs to know.
     *
     * NOT @Transactional — per-row atomic claims + per-row try/catch, the same
     * posture as the other sweeps.
     */
    @Scheduled(initialDelayString = '${steam.escrow.hold-escalation-initial-delay-ms:120000}',
               fixedDelayString = '${steam.escrow.hold-escalation-interval-ms:3600000}')
    void sweepOverdueEscrowHolds() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        long now = System.currentTimeMillis()
        long releasedBefore = now - Math.max(0L, (long) holdGraceHours) * 60L * 60L * 1000L
        long backoffCutoff = now - Math.max(0L, holdEscalationBackoffMs)
        List<EscrowedItem> overdue
        try {
            overdue = escrowRepository.findOverdueEscrowHolds(releasedBefore, backoffCutoff,
                    PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: failed to load overdue escrow holds: ${ex.message}")
            return
        }
        if (overdue.isEmpty()) return
        log.warn("SteamEscrow: ${overdue.size()} deposit(s) past their Steam trade-hold release and still not in the bot inventory")

        List<EscrowedItem> escalated = []
        for (EscrowedItem e : overdue) {
            try {
                String release = formatHoldRelease(e.escrowEndsAt)
                String reason = release != null
                        ? "Steam hold ended ${release} but the item has not arrived — under investigation".toString()
                        : 'item accepted but never arrived in the bot inventory — under investigation'
                int claimed = escrowRepository.claimOverdueHoldEscalation(
                        e.id, reason, e.updatedAt, now)
                if (claimed == 0) {
                    log.debug("SteamEscrow: hold-escalation claim lost for escrow=${e.id} — sibling pod, or the row just advanced")
                    continue
                }
                // ERROR, with every id an operator needs to chase it by hand.
                // The row is deliberately left IN_ESCROW_HOLD — see the method
                // javadoc; this is a real user's item and the platform is the
                // party that has it.
                log.error("SteamEscrow: deposit STILL not received past its Steam trade hold — " +
                        "escrow=${e.id} listing=${e.listingId} seller=${e.sellerUserId} " +
                        "asset=${e.assetId} offer=${e.depositOfferId} " +
                        "holdEnded=${release ?: 'unknown'} acceptedAt=${e.depositAcceptedAt}. " +
                        "The seller no longer has this item. Custody row left IN_ESCROW_HOLD on purpose " +
                        "(failing it would delete the only pointer to the item); manual reconciliation required.")
                notifyOne(e, 'Not received yet',
                        "Your item's Steam trade hold has ended but we haven't received it yet. " +
                        "We're looking into it — your listing is still reserved and we have a record of the trade. " +
                        "Nothing is lost; contact support if you'd like an update.")
                escalated << e
            } catch (Exception ex) {
                log.warn("SteamEscrow: hold escalation failed on escrow=${e?.id}: ${ex.message}")
            }
        }
        alertStaffOfOverdueHolds(escalated)
    }

    /** One staff alert per sweep for the holds this pod just escalated (the
     *  per-row claim already limits each row to once per backoff window), so
     *  a human hears about an item the platform holds without waiting for the
     *  seller to complain. Observe only: no state changes. */
    private void alertStaffOfOverdueHolds(List<EscrowedItem> escalated) {
        if (opsAlertService == null || escalated == null || escalated.isEmpty()) return
        try {
            String ids = escalated.take(10).collect { "escrow ${it.id} (listing ${it.listingId}, offer ${it.depositOfferId ?: '-'})" }.join('; ')
            String more = escalated.size() > 10 ? " and ${escalated.size() - 10} more".toString() : ''
            opsAlertService.alertAdmins(OpsAlertService.STUCK_ESCROW, OpsAlertService.STUCK_ESCROW,
                    "Stuck deposit${escalated.size() == 1 ? '' : 's'}: ${escalated.size()} past Steam hold".toString(),
                    ("${escalated.size()} deposit(s) were accepted by the seller and are past their Steam hold, " +
                     "but the item is not in the bot inventory: ${ids}${more}. " +
                     'The rows are left as they are; reconcile by hand.').toString(),
                    '/admin?tab=health', true)
        } catch (Exception ex) {
            log.warn("SteamEscrow: overdue-hold staff alert failed: ${ex.message}")
        }
    }

    /** Staff-view counts of custody rows that need a human, for the admin
     *  Health tile. Read-only; reuses existing state. Null on failure. */
    Map stuckEscrowCounts() {
        try {
            long now = System.currentTimeMillis()
            long grace = Math.max(0L, (long) holdGraceHours) * 60L * 60L * 1000L
            // A hold we could not read is overdue once even Steam's longest
            // hold (15 days) plus the grace has passed since acceptance.
            long unknownHoldBefore = now - 15L * 24L * 60L * 60L * 1000L - grace
            return [
                overdueEscrowHolds:      escrowRepository.countOverdueEscrowHolds(now - grace, unknownHoldBefore),
                missingFromBotInventory: escrowRepository.countMissingFromBotInventory(),
                holdGraceHours:          holdGraceHours
            ]
        } catch (Exception ex) {
            log.warn("SteamEscrow: stuck counts failed: ${ex.message}")
            return null
        }
    }

    // -----------------------------------------------------------------------
    // 3a'. DECLINED DEPOSITS — did the item leave the seller anyway?
    // -----------------------------------------------------------------------

    /**
     * One-time re-check of declined deposits, {@link #declineRecheckDelayMs}
     * after the decline.
     *
     * The Steam Web API key scam: malware holding the seller's API key
     * declines our deposit offer and sends a lookalike from the scammer's own
     * account. If the seller accepts that one, the asset is gone from their
     * inventory and the bot never got it. For each due row this reads the
     * seller's inventory once:
     *   - asset still there: PRESENT, nothing happens;
     *   - asset gone and the bot does not hold it: GONE, and a
     *     {@code DEPOSIT_DECLINED_ITEM_GONE} audit row is written, which
     *     FraudAnalysisService raises as a HIGH signal to every admin's bell;
     *   - the bot does hold it: BOT_HELD, logged at ERROR for an operator;
     *   - inventory unreadable (private, rate-limited, truncated, any failure):
     *     UNKNOWN, no alert.
     * The claim UPDATE is the once-only gate: a row is never checked twice,
     * whatever the outcome. Nothing the seller sees changes.
     *
     * NOT @Transactional, per-row try/catch, same posture as the other sweeps.
     */
    @Scheduled(initialDelayString = '${steam.escrow.decline-recheck-initial-delay-ms:90000}',
               fixedDelayString = '${steam.escrow.decline-recheck-interval-ms:60000}')
    void sweepDeclinedDepositRechecks() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        long cutoff = System.currentTimeMillis() - Math.max(0L, declineRecheckDelayMs)
        List<EscrowedItem> due
        try {
            due = escrowRepository.findDeclineRechecksDue(cutoff, PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: failed to load declined deposits to re-check: ${ex.message}")
            return
        }
        if (due.isEmpty()) return
        Map botIndex = null
        for (EscrowedItem e : due) {
            try {
                if (escrowRepository.claimDeclineRecheck(e.id) == 0) continue
                if (botIndex == null) botIndex = fetchBotInventoryIndex()
                String result = recheckDeclinedDeposit(e, botIndex)
                escrowRepository.recordDeclineRecheck(e.id, result)
            } catch (Exception ex) {
                log.warn("SteamEscrow: declined-deposit re-check failed on escrow=${e?.id}: ${ex.message}")
            }
        }
    }

    /** Read the seller's inventory for one declined deposit and return the
     *  DECLINE_* outcome, writing the audit row when the asset is gone. */
    String recheckDeclinedDeposit(EscrowedItem e, Map botIndex) {
        String asset = e.assetId?.trim()
        String steamId = resolveSellerSteamId(e.sellerUserId)
        if (!asset || !steamId || steamInventoryService == null) {
            return unknownDecline(e, "not re-checkable (asset=${asset} steamId=${steamId})".toString())
        }
        // A negative-cache hit returns [] without asking Steam; that is not
        // an answer about this asset.
        if (steamInventoryService.blockedUntilMs(steamId) != null) return unknownDecline(e, 'inventory backed off')
        List<Map> items = steamInventoryService.fetchInventory(steamId) ?: []
        String outcome = steamInventoryService.lastOutcomeFor(steamId)?.outcome as String
        if (outcome != SteamInventoryService.OUTCOME_OK && outcome != SteamInventoryService.OUTCOME_EMPTY) {
            return unknownDecline(e, outcome ?: 'no outcome')
        }
        if (items.any { it?.assetId?.toString() == asset }) return EscrowedItem.DECLINE_PRESENT
        // Absence from a truncated page proves nothing.
        if (steamInventoryService.truncationFor(steamId) != null) return unknownDecline(e, 'inventory truncated')
        if (botIndex == null || !botIndex.ok) return unknownDecline(e, 'bot inventory unreadable')
        String held = resolveHeldAssetId(e, botIndex)
        if (held != null) {
            log.error("SteamEscrow: declined deposit escrow=${e.id} listing=${e.listingId} seller=${e.sellerUserId} " +
                    "asset=${asset} is in the bot inventory as ${held} although the offer was declined; check by hand")
            return EscrowedItem.DECLINE_BOT_HELD
        }
        long declined = e.depositDeclinedAt ?: 0L
        String summary = ("Deposit offer ${e.depositOfferId ?: '?'} for listing ${e.listingId} was declined at " +
                "${java.time.Instant.ofEpochMilli(declined)}; asset ${asset} (${e.marketHashName ?: 'unknown item'}) " +
                "is no longer in seller ${e.sellerUserId}'s Steam inventory and the bot does not have it. " +
                "Possible Steam API key scam.").toString()
        log.warn("SteamEscrow: DEPOSIT_DECLINED_ITEM_GONE escrow=${e.id} listing=${e.listingId} " +
                "seller=${e.sellerUserId} asset=${asset}")
        try {
            auditService?.log(AuditService.DEPOSIT_DECLINED_ITEM_GONE, null, e.sellerUserId, e.id, summary)
        } catch (Exception ex) {
            log.warn("SteamEscrow: DEPOSIT_DECLINED_ITEM_GONE audit failed for escrow=${e.id}: ${ex.message}")
        }
        return EscrowedItem.DECLINE_GONE
    }

    private String unknownDecline(EscrowedItem e, String why) {
        log.info("SteamEscrow: declined deposit escrow=${e.id} seller=${e.sellerUserId} re-check unknown: ${why}")
        return EscrowedItem.DECLINE_UNKNOWN
    }

    private String resolveSellerSteamId(Long sellerUserId) {
        if (sellerUserId == null || steamUserRepository == null) return null
        try {
            return steamUserRepository.findById(sellerUserId).orElse(null)?.steamId64
        } catch (Exception ex) {
            log.debug("SteamEscrow: seller steamId lookup failed for ${sellerUserId}: ${ex.message}")
            return null
        }
    }

    // -----------------------------------------------------------------------
    // 3b. TRADE PROTECTION — the skin is in the bot but cannot be sold yet
    // -----------------------------------------------------------------------

    /** When Trade Protection on this deposit can have ended at the earliest:
     *  the moment the trade completed (the later of acceptance and any Steam
     *  trade hold's release) plus {@link #tradeProtectionHours}. Null when no
     *  window is configured. */
    Long protectionEndFor(EscrowedItem e) {
        if (e == null || tradeProtectionHours <= 0) return null
        long now = System.currentTimeMillis()
        long completed = Math.max(e.depositAcceptedAt ?: now, e.escrowEndsAt ?: 0L)
        return completed + (long) tradeProtectionHours * 60L * 60L * 1000L
    }

    /** True while a held skin must not go on sale: the configured window has
     *  not passed, or Steam itself still reports the skin non-tradable. */
    boolean isProtected(EscrowedItem e, Long protectedUntil, Map index, long now = System.currentTimeMillis()) {
        if (protectedUntil != null && now < protectedUntil) return true
        Set nonTradable = (index?.get('nonTradable') ?: [] as Set) as Set
        String held = e?.heldAssetId ?: e?.assetId
        return held != null && nonTradable.contains(held)
    }

    private void enterTradeProtection(EscrowedItem e, Long protectedUntil) {
        boolean firstEntry = e.custodyState != EscrowedItem.IN_TRADE_PROTECTION
        e.custodyState = EscrowedItem.IN_TRADE_PROTECTION
        e.protectedUntil = protectedUntil
        String until = formatHoldRelease(protectedUntil)
        e.lastError = until != null
                ? "in Steam Trade Protection; goes on sale ${until}".toString()
                : 'in Steam Trade Protection; goes on sale when Steam marks it tradable'
        touch(e)
        if (!firstEntry) return
        log.info("SteamEscrow: listing ${e.listingId} skin received, IN_TRADE_PROTECTION " +
                "(escrow=${e.id} held=${e.heldAssetId} until=${until ?: 'tradable'})")
        if (e.returnRequestedAt != null) {
            // Cancelled before the deposit was accepted: the release sweep
            // hands it to the return sweep, so do not promise a live listing.
            notifyBatch(e, 'Coming back to you', until != null
                    ? "We received your item after you cancelled this listing. Our safety hold " +
                      "ends on ${until}; it comes straight back to you then."
                    : "We received your item after you cancelled this listing. It comes straight back to you as soon " +
                      "as Steam lets our bot send it.", until != null
                    ? "We received these items after you cancelled their listings. Our safety hold " +
                      "ends on ${until}; they come straight back to you then."
                    : "We received these items after you cancelled their listings. They come straight back to you as soon " +
                      "as Steam lets our bot send them.")
            return
        }
        notifyBatch(e, 'Received', until != null
                ? "We've received your item. We hold new deposits for a safety period in case the trade is reversed " +
                  "in Steam, so your listing goes live " +
                  "on ${until}, automatically."
                : "We've received your item. Steam still marks it as trade-protected, so your listing goes live " +
                  "automatically as soon as Steam lets it move.", until != null
                ? "We've received your items. We hold new deposits for a safety period in case the trades are reversed " +
                  "in Steam, so these listings go live " +
                  "on ${until}, automatically."
                : "We've received your items. Steam still marks them as trade-protected, so these listings go live " +
                  "automatically as soon as Steam lets them move.")
    }

    /**
     * Ends Trade Protection for deposits whose window has passed.
     *
     * For each due row it reads the bot's inventory once:
     *   - skin there and tradable: custody becomes IN_CUSTODY and the listing
     *     goes live, or, if the seller cancelled meanwhile, the return sweep
     *     sends it back;
     *   - skin there but Steam still says non-tradable: wait;
     *   - skin absent on two successful reads {@link #missingConfirmMs} apart:
     *     the seller reversed the deposit in Steam, so the skin is theirs
     *     again. Custody becomes REVERSED and the listing is cancelled.
     * A failed inventory read changes nothing.
     *
     * NOT @Transactional, per-row try/catch, same posture as the other sweeps.
     * Two pods racing are harmless: the state write is guarded by re-reading
     * the row, and activateListing only touches PENDING_ESCROW listings.
     */
    @Scheduled(initialDelayString = '${steam.escrow.protection-initial-delay-ms:110000}',
               fixedDelayString = '${steam.escrow.protection-interval-ms:600000}')
    void releaseTradeProtection() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        long now = System.currentTimeMillis()
        List<EscrowedItem> due
        try {
            due = escrowRepository.findTradeProtectionDue(now, PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: failed to load trade-protection rows: ${ex.message}")
            return
        }
        if (due.isEmpty()) return
        Map index = fetchBotInventoryIndex()
        if (!index.ok) {
            log.warn("SteamEscrow: bot inventory unreadable; ${due.size()} trade-protection release(s) wait for the next tick")
            return
        }
        for (EscrowedItem row : due) {
            try {
                EscrowedItem e = escrowRepository.findById(row.id).orElse(null)
                if (e == null || e.custodyState != EscrowedItem.IN_TRADE_PROTECTION) continue
                releaseOne(e, index, now)
            } catch (Exception ex) {
                log.warn("SteamEscrow: trade-protection release failed on escrow=${row?.id}: ${ex.message}")
            }
        }
    }

    /** Our own hold is over and Steam itself still says no. */
    static final String STEAM_STILL_LOCKS = 'Steam still marks the skin trade-protected; waiting'

    /** The end of our own hold, in words; null when Steam is what we wait for. */
    private static String safetyHoldEnd(EscrowedItem e) {
        e.lastError == STEAM_STILL_LOCKS ? null : formatHoldRelease(e.protectedUntil)
    }

    private void releaseOne(EscrowedItem e, Map index, long now) {
        String held = e.heldAssetId ?: e.assetId
        boolean present = held != null && ((index.byAsset ?: [:]) as Map).containsKey(held)
        if (!present) {
            if (e.missingSince == null) {
                e.missingSince = now
                touchError(e, 'skin not in bot inventory at protection end; re-checking')
                log.warn("SteamEscrow: escrow=${e.id} listing=${e.listingId} skin ${held} missing from bot " +
                        "at Trade Protection end; confirming on a later read")
                return
            }
            if (now - e.missingSince < missingConfirmMs) return
            e.custodyState = EscrowedItem.REVERSED
            touchError(e, 'deposit reversed in Steam during Trade Protection; skin back with seller')
            cancelHeldListing(e.listingId)
            log.error("SteamEscrow: deposit REVERSED — escrow=${e.id} listing=${e.listingId} seller=${e.sellerUserId} " +
                    "asset=${held}: skin left the bot during Trade Protection. Listing cancelled; nothing was sold.")
            notifyOne(e, 'Deposit reversed',
                    'Your deposit trade was reversed in Steam, so the item is back with you and this listing was cancelled.')
            return
        }
        if (e.missingSince != null) e.missingSince = null
        if (isProtected(e, e.protectedUntil, index, now)) {
            touchError(e, STEAM_STILL_LOCKS)
            return
        }
        e.custodyState = EscrowedItem.IN_CUSTODY
        e.lastError = null
        touch(e)
        if (e.returnRequestedAt != null) {
            log.info("SteamEscrow: listing ${e.listingId} Trade Protection over; seller cancelled meanwhile, return sweep sends it back")
            return
        }
        def activated = activateListing(e.listingId)
        if (closed(activated)) {
            queueReturnOfClosedListing(e)
            return
        }
        log.info("SteamEscrow: listing ${e.listingId} Trade Protection over; IN_CUSTODY (held ${held}), listing activated")
        notifyLive(e, activated, 'Your item is out of its safety hold, and your listing is now live.',
                'Your items are out of their safety hold, and your listings are now live.')
    }

    // -----------------------------------------------------------------------
    // 4. RETURN — send the held asset back to the seller
    // -----------------------------------------------------------------------

    /**
     * Return a held asset to its seller (listing cancelled / expired / unsold).
     * No-op when escrow is disabled or there is no IN_CUSTODY row for the
     * listing. Idempotent: a row already DELIVERED/RETURNED is left alone.
     *
     * @return true when a return offer was sent (custody → RETURNED).
     */
    @Transactional
    /** True when this listing's item went through bot custody (a custody row
     *  exists), so the real item lives in Steam, not in platform inventory. */
    boolean hasCustodyRow(Long listingId) {
        if (!escrowEnabled || listingId == null) return false
        escrowRepository.findByListingId(listingId) != null
    }

    boolean returnToSeller(Long listingId, String reason = 'listing cancelled') {
        if (!escrowEnabled) return false
        EscrowedItem e = escrowRepository.findByListingId(listingId)
        if (e == null) return false

        // Cancelled before the deposit landed. Doing nothing here left the
        // bot's offer open in the seller's Steam: accepting it later moved the
        // skin into the bot against a cancelled listing, told the seller the
        // listing was live, and nothing ever sent it back.
        if (e.custodyState == EscrowedItem.PENDING_DEPOSIT) {
            return abandonPendingDeposit(e, listingId, reason)
        }

        // A deposit inside a Steam trade hold cannot be handed back yet — the
        // bot does not have the item, Steam does, and no trade offer the bot
        // sends can move it before the hold expires. But the seller has asked
        // for it back, and that ask must not evaporate just because it arrived
        // during the one window where it cannot be actioned.
        //
        // Stamping returnRequestedAt now makes the existing return machinery do
        // the rest for free: when the hold expires, confirmDeposit promotes the
        // row IN_ESCROW_HOLD -> IN_CUSTODY, at which point it matches
        // findPendingReturns (IN_CUSTODY AND returnRequestedAt IS NOT NULL) and
        // sweepPendingReturns mails it straight back out to the seller.
        // activateListing only touches PENDING_ESCROW rows, so the listing the
        // seller just cancelled is not resurrected on the way through.
        if (e.custodyState == EscrowedItem.IN_ESCROW_HOLD) {
            if (e.returnRequestedAt == null) {
                e.returnRequestedAt = System.currentTimeMillis()
                touch(e)
            }
            String release = formatHoldRelease(e.escrowEndsAt)
            log.info("SteamEscrow: return requested for listing ${listingId} while its deposit is in a Steam " +
                    "trade hold (escrow=${e.id} releases=${release ?: 'unknown'}) — queued; the item goes back " +
                    "to seller ${e.sellerUserId} automatically once the hold clears (${reason})")
            notifyBatch(e, 'Listing cancelled', release != null
                    ? "Your listing is cancelled. Steam is still holding the item until ${release}; we'll send it " +
                      "straight back to you as soon as the hold ends — you don't need to do anything."
                    : "Your listing is cancelled. Steam is still holding the item; we'll send it straight back to " +
                      "you as soon as the hold ends — you don't need to do anything.", release != null
                    ? "Your listings are cancelled. Steam is still holding the items until ${release}; we'll send them " +
                      "straight back to you as soon as the hold ends — you don't need to do anything."
                    : "Your listings are cancelled. Steam is still holding the items; we'll send them straight back to " +
                      "you as soon as the hold ends — you don't need to do anything.")
            return false
        }

        // Trade Protection: the bot holds the skin but Steam will not let it
        // send it anywhere yet. Same answer as a trade hold: record the ask,
        // and the release sweep promotes the row to IN_CUSTODY when the window
        // ends, where sweepPendingReturns sends it back. If the seller reverses
        // the deposit in Steam instead, the skin is already theirs.
        if (e.custodyState == EscrowedItem.IN_TRADE_PROTECTION) {
            if (e.returnRequestedAt == null) {
                e.returnRequestedAt = System.currentTimeMillis()
                touch(e)
            }
            String until = safetyHoldEnd(e)
            log.info("SteamEscrow: return requested for listing ${listingId} during Trade Protection " +
                    "(escrow=${e.id} until=${until ?: 'Steam says tradable'}) — queued (${reason})")
            notifyBatch(e, 'Listing cancelled', until != null
                    ? "Your listing is cancelled. Our safety hold on the item ends on ${until}; " +
                      "it comes straight back to you then, and you don't need to do anything."
                    : "Your listing is cancelled. Steam still marks the item as trade-protected; " +
                      "it comes straight back to you as soon as Steam allows, and you don't need to do anything.", until != null
                    ? "Your listings are cancelled. Our safety hold on the items ends on ${until}; " +
                      "they come straight back to you then, and you don't need to do anything."
                    : "Your listings are cancelled. Steam still marks the items as trade-protected; " +
                      "they come straight back to you as soon as Steam allows, and you don't need to do anything.")
            return false
        }

        // Only items the bot actually holds can be returned. DELIVERED (sent to
        // a buyer) and already-RETURNED rows are terminal.
        if (e.custodyState != EscrowedItem.IN_CUSTODY) return false

        // Record that a return was ASKED FOR, before attempting it — this is
        // what makes a failure recoverable. Every call site of this method is
        // best-effort and discards the boolean, so if the attempt below fails
        // (or throws) the ONLY durable trace that the seller is owed their item
        // back is this stamp. Without it the row reverts to looking exactly
        // like a live for-sale listing and no sweep can distinguish the two.
        // Stamped once — a retry must not keep pushing the "first asked" time
        // forward, or the age of a stranded item would be permanently understated.
        if (e.returnRequestedAt == null) {
            e.returnRequestedAt = System.currentTimeMillis()
            touch(e)
        }
        return attemptReturn(e, reason)
    }

    /**
     * The seller cancelled a listing whose deposit has not landed.
     *
     * The return intent ({@code returnRequestedAt}) is stamped first, so
     * whatever happens next the skin is owed back: if the offer was (or gets)
     * accepted, confirmDeposit and the Trade Protection release put the row
     * IN_CUSTODY, where {@link #sweepPendingReturns} sends it back. Then:
     *   - accepted already ({@code depositAcceptedAt}): nothing more to do;
     *   - an offer is out: cancel it in Steam. Dead -> FAILED, done. Already
     *     accepted -> stays PENDING_DEPOSIT for the confirm poller. Cancel
     *     failed -> stays PENDING_DEPOSIT; the 24h timeout sweep cancels it;
     *   - no offer yet: FAILED, so the unsent-deposit sweep never sends one.
     */
    private boolean abandonPendingDeposit(EscrowedItem e, Long listingId, String reason) {
        if (e.returnRequestedAt == null) {
            e.returnRequestedAt = System.currentTimeMillis()
            touch(e)
        }
        if (e.depositAcceptedAt != null) {
            log.info("SteamEscrow: return requested for listing ${listingId} after its deposit was accepted " +
                    "(escrow=${e.id}) — queued; it goes back once it lands (${reason})")
            return false
        }
        String offerId = e.depositOfferId?.trim()
        if (offerId) {
            SteamBotResult c = steamTradeBotService.cancelOffer(offerId)
            if (c.offerAlreadyAccepted) {
                log.info("SteamEscrow: listing ${listingId} cancelled but deposit offer ${offerId} was already " +
                        "${c.status ?: 'accepted'} — the skin goes back to seller ${e.sellerUserId} once it lands (${reason})")
                notifyBatch(e, 'Listing cancelled',
                        "Your listing is cancelled. You had already accepted our bot's trade offer, so we'll send " +
                        "the item straight back to you once it reaches us — you don't need to do anything.",
                        "Your listings are cancelled. You had already accepted our bot's trade offers, so we'll send " +
                        "the items straight back to you once they reach us — you don't need to do anything.")
                return false
            }
            if (!c.offerCancelled) {
                touchError(e, "listing cancelled; deposit offer ${offerId} not cancelled yet (${c.errorCode}: ${c.message})")
                log.warn("SteamEscrow: listing ${listingId} cancelled but deposit offer ${offerId} could not be " +
                        "cancelled (${c.errorCode} ${c.message}); the timeout sweep retries, and an accept is sent back")
                return false
            }
        }
        // The offer is dead (or never existed), so no accept can race this.
        e.custodyState = EscrowedItem.FAILED
        touchError(e, "listing cancelled before the deposit (${reason})".toString())
        log.info("SteamEscrow: listing ${listingId} cancelled before deposit; " +
                "${offerId ? "offer ${offerId} cancelled, " : ''}custody FAILED (escrow=${e.id})")
        return false
    }

    /**
     * Send the actual return offer for a custody row whose return intent is
     * already recorded. Shared by the first attempt ({@link #returnToSeller})
     * and every retry ({@link #sweepPendingReturns}) so the two can never drift
     * — the retry path must send the same offer, to the same freshly-resolved
     * trade URL, and apply the same terminal RETURNED flip.
     *
     * Re-resolves the seller's trade URL on every attempt rather than caching
     * it: the single most likely reason a first attempt failed is that the
     * seller had no trade URL, and the fix for that is the seller pasting one
     * in. A retry that reused the stale answer could never observe the fix.
     */
    private boolean attemptReturn(EscrowedItem e, String reason) {
        Long listingId = e.listingId
        String tradeUrl = resolveSellerTradeUrl(e.sellerUserId)
        if (tradeUrl == null || tradeUrl.trim().isEmpty()) {
            touchError(e, 'cannot return — seller has no trade URL')
            log.warn("SteamEscrow: cannot return listing ${listingId} asset — seller ${e.sellerUserId} has no trade URL")
            return false
        }
        String assetToSend = e.heldAssetId ?: e.assetId
        SteamBotResult res = steamTradeBotService.sendOffer(tradeUrl, [assetToSend], messageFor(e))
        if (res.ok) {
            // A second offer for the same skin is not one more skin coming back.
            boolean again = e.lastError?.startsWith('return offer ')
            e.returnOfferId = res.offerId
            e.custodyState = EscrowedItem.RETURNED
            e.lastError = null
            touch(e)
            log.info("SteamEscrow: returned asset ${assetToSend} to seller ${e.sellerUserId} for listing ${listingId} (offer ${res.offerId}; ${reason})")
            if (again) {
                notifyBatch(e, 'New Steam offer',
                        'Our bot has sent your item back to you in a new Steam offer. Accept it to receive the item.',
                        'Our bot has sent your items back to you in new Steam offers. Accept each one to receive them.')
            } else {
                notifyBatch(e, 'Sent back to you',
                        "Your listing closed without a sale — our bot has sent your item back to you. Accept the Steam offer to receive it.",
                        "Your listings closed without a sale — our bot has sent your items back to you. Accept each Steam offer to receive them.")
            }
            return true
        } else {
            // Leave IN_CUSTODY. returnRequestedAt (stamped by returnToSeller
            // before the first attempt) keeps the row in the retry sweep's
            // candidate set, so "a later tick" is now a real thing rather than
            // an aspiration in a comment.
            touchError(e, "return failed ${res.errorCode}: ${res.message}")
            log.warn("SteamEscrow: return offer failed for listing ${listingId}: ${res.errorCode} ${res.message}")
            return false
        }
    }

    /**
     * Reconcile custody with the listing. Staff takedowns and bans close a
     * listing without a return, and a crash between two commits can lose one,
     * which left a seller's real item in the bot with nothing ever sending it
     * back; the same crash window on deposit left a held item never listed.
     */
    @Scheduled(initialDelayString = '${steam.escrow.stranded-initial-delay-ms:150000}',
               fixedDelayString = '${steam.escrow.stranded-interval-ms:900000}')
    void sweepStrandedCustody() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        long cutoff = System.currentTimeMillis() - Math.max(0L, strandedGraceMs)
        def page = PageRequest.of(0, Math.max(1, batchSize))
        try {
            (escrowRepository.findStrandedInCustody(cutoff, page) ?: []).each { EscrowedItem e ->
                if (escrowRepository.queueReturn(e.id, System.currentTimeMillis()) > 0) {
                    log.warn("SteamEscrow: escrow=${e.id} listing=${e.listingId} was held with no open sale; queued for return to seller ${e.sellerUserId}")
                }
            }
            (escrowRepository.findLandedNotLive(cutoff, page) ?: []).each { EscrowedItem e ->
                log.warn("SteamEscrow: escrow=${e.id} listing=${e.listingId} is in custody but never went live; activating")
                if (closed(activateListing(e.listingId))) escrowRepository.queueReturn(e.id, System.currentTimeMillis())
            }
        } catch (Exception ex) {
            log.warn("SteamEscrow: stranded-custody sweep failed: ${ex.message}")
        }
    }

    /**
     * Retry sweep for returns that were asked for and did not happen — the
     * safety net that stops a transient bot failure from permanently keeping a
     * real user's real item.
     *
     * The candidate set is {@code IN_CUSTODY AND returnRequestedAt IS NOT NULL}.
     * That second clause is load-bearing, not decorative: IN_CUSTODY is the
     * healthy state of every live for-sale listing, so sweeping IN_CUSTODY
     * alone would mail every seller's item back out from under their own active
     * listing. On a healthy marketplace this query returns nothing.
     *
     * Unlike the deposit-timeout sweep there is no give-up state. A deposit
     * that never lands costs the seller a cancelled listing; a return that
     * never lands costs them the ITEM, and the platform is holding it. So the
     * sweep keeps trying, and past {@code return-alert-attempts} it escalates
     * the log to ERROR with the ids an operator needs — it never silently
     * stops.
     *
     * NOT @Transactional — per-row atomic claims + per-row try/catch, the same
     * posture as {@link #sweepStalePendingDeposits}, so one bad row can't abort
     * the sweep or roll back its siblings' attempt counters.
     */
    @Scheduled(initialDelayString = '${steam.escrow.return-retry-initial-delay-ms:90000}',
               fixedDelayString = '${steam.escrow.return-retry-interval-ms:600000}')
    void sweepPendingReturns() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        long cutoff = System.currentTimeMillis() - Math.max(0L, returnRetryBackoffMs)
        List<EscrowedItem> pending
        try {
            pending = escrowRepository.findPendingReturns(cutoff,
                    PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: failed to load pending returns: ${ex.message}")
            return
        }
        if (pending.isEmpty()) return
        log.info("SteamEscrow: ${pending.size()} item(s) owed back to sellers and still held; retrying returns")

        for (EscrowedItem e : pending) {
            try {
                // Multi-pod claim. The row stays IN_CUSTODY across a retry, so
                // there is no state transition to claim on — the attempt
                // counter is the compare-and-swap token instead. A lost claim
                // means a sibling pod is sending this return right now; sending
                // a second offer for the same asset is a real, user-visible
                // mess, so we bail rather than double-send.
                int claimed = escrowRepository.claimReturnRetry(
                        e.id, e.returnAttempts ?: 0, System.currentTimeMillis())
                if (claimed == 0) {
                    log.debug("SteamEscrow: return-retry claim lost for escrow=${e.id} — sibling pod, or the row just RETURNED")
                    continue
                }
                // Re-load after the claim. claimReturnRetry is a @Modifying
                // bulk UPDATE, which writes straight past the persistence
                // context — the `e` we are holding still carries the OLD
                // returnAttempts, and attemptReturn ends in a save(). Saving
                // the stale instance would silently roll the counter back to
                // its pre-claim value, so the next tick would re-claim with the
                // same expected value and the CAS would never advance: an
                // infinite retry loop that also defeats the escalation
                // threshold, since attempts would never climb.
                EscrowedItem fresh = escrowRepository.findById(e.id).orElse(null)
                if (fresh == null || fresh.custodyState != EscrowedItem.IN_CUSTODY) continue

                boolean sent = attemptReturn(fresh,
                        "retry ${fresh.returnAttempts} — item owed back to seller".toString())
                if (!sent && (fresh.returnAttempts ?: 0) >= returnAlertAttempts) {
                    // Escalate rather than give up. An operator can read this
                    // line and act on it by hand; the row stays in the sweep.
                    log.error("SteamEscrow: item STILL HELD after ${fresh.returnAttempts} return attempts — " +
                            "escrow=${fresh.id} listing=${fresh.listingId} seller=${fresh.sellerUserId} " +
                            "asset=${fresh.heldAssetId ?: fresh.assetId} lastError=${fresh.lastError}. " +
                            "This is a real user's item held by the platform; manual intervention required.")
                }
            } catch (Exception ex) {
                log.warn("SteamEscrow: return retry failed on escrow=${e?.id}: ${ex.message}")
            }
        }
    }

    /**
     * Watches return offers until Steam says the seller took the item back.
     *
     * {@link #attemptReturn} marks a row RETURNED as soon as the offer is SENT.
     * A seller who declines it, or lets it expire, leaves the item in the bot,
     * and before this sweep the row still read RETURNED with nothing ever
     * looking again: a real user's item, held by the platform, recorded as
     * given back. Now an accepted offer stamps {@code returnConfirmedAt}, and a
     * failed one puts the row back IN_CUSTODY with {@code returnRequestedAt}
     * set, which is exactly what {@link #sweepPendingReturns} re-sends. A still
     * open offer is left alone.
     *
     * NOT @Transactional, per-row try/catch, same posture as the other sweeps.
     */
    @Scheduled(initialDelayString = '${steam.escrow.return-confirm-initial-delay-ms:100000}',
               fixedDelayString = '${steam.escrow.return-confirm-interval-ms:300000}')
    void pollReturnOffers() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        List<EscrowedItem> sent
        try {
            sent = escrowRepository.findUnconfirmedReturns(PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: failed to load unconfirmed returns: ${ex.message}")
            return
        }
        for (EscrowedItem e : sent) {
            try {
                SteamBotResult res = steamTradeBotService.getOfferStatus(e.returnOfferId)
                if (!res.ok) continue // bot unreachable: ask again next tick
                if (res.accepted) {
                    e.returnConfirmedAt = System.currentTimeMillis()
                    e.lastError = null
                    touch(e)
                    log.info("SteamEscrow: seller ${e.sellerUserId} accepted return offer ${e.returnOfferId} for listing ${e.listingId}")
                } else if (res.terminalFailure) {
                    String failed = e.returnOfferId
                    e.custodyState = EscrowedItem.IN_CUSTODY
                    e.returnOfferId = null
                    if (e.returnRequestedAt == null) e.returnRequestedAt = System.currentTimeMillis()
                    touchError(e, "return offer ${failed} ${res.status}; item still held, re-sending")
                    log.warn("SteamEscrow: return offer ${failed} for listing ${e.listingId} ended ${res.status}; item back IN_CUSTODY for re-send")
                    notifyBatch(e, 'Return not accepted',
                            "The Steam offer returning your item was not accepted, so our bot still holds it. We will send you a new offer shortly.",
                            "The Steam offers returning your items were not accepted, so our bot still holds them. We will send you new offers shortly.")
                }
            } catch (Exception ex) {
                log.warn("SteamEscrow: return confirm failed on escrow=${e?.id}: ${ex.message}")
            }
        }
    }

    /**
     * Re-request sweep for deposits whose trade offer never got created.
     *
     * {@link #pollDeposits} filters on {@code depositOfferId IS NOT NULL}, so a
     * row whose bot call failed at list time — or whose seller had no trade URL
     * to send a request to — was returned by NO poller. The only thing that
     * ever happened to it was {@link #sweepStalePendingDeposits} cancelling the
     * listing 24 hours later. A seller who pasted their trade URL a minute
     * after listing still lost the listing, because nothing was watching for
     * the fix.
     *
     * This sweep re-resolves the trade URL and re-sends the deposit request, so
     * both failure shapes self-heal: the bot recovers, or the seller does. The
     * 24h timeout stays as the backstop for a deposit nobody ever fixes.
     *
     * NOT @Transactional — per-row claims + per-row try/catch, same posture as
     * the other two sweeps.
     */
    @Scheduled(initialDelayString = '${steam.escrow.deposit-retry-initial-delay-ms:75000}',
               fixedDelayString = '${steam.escrow.deposit-retry-interval-ms:300000}')
    void sweepUnsentDeposits() {
        if (!escrowSweepEnabled) return
        if (!escrowEnabled) return
        long cutoff = System.currentTimeMillis() - Math.max(0L, depositRetryBackoffMs)
        List<EscrowedItem> unsent
        try {
            unsent = escrowRepository.findUnsentDeposits(cutoff,
                    PageRequest.of(0, Math.max(1, batchSize))) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: failed to load unsent deposits: ${ex.message}")
            return
        }
        if (unsent.isEmpty()) return
        log.info("SteamEscrow: ${unsent.size()} deposit(s) with no trade offer yet; re-requesting")

        for (EscrowedItem e : unsent) {
            try {
                String tradeUrl = resolveSellerTradeUrl(e.sellerUserId)
                if (tradeUrl == null || tradeUrl.trim().isEmpty()) {
                    // Still no address to send to. Touch the row so the backoff
                    // window applies and this doesn't spin every tick; the 24h
                    // timeout sweeper remains the give-up path.
                    touchError(e, 'seller has no Steam trade URL — set one in Profile to deposit')
                    continue
                }
                // Refused for good last time with this same trade URL and
                // asset: don't ask Steam again. Touch only, so the row moves
                // behind the rest of the queue instead of blocking it.
                String inputKey = SteamBotResult.inputKey(tradeUrl, [(e.assetId ?: '').trim()])
                if (SteamBotResult.isHaltedFor(e.lastError, inputKey)) {
                    touch(e)
                    continue
                }
                // Multi-pod claim, CAS on updatedAt. The side effect is a real
                // Steam trade offer landing in a seller's client — two pods
                // racing here would send the seller two identical deposit
                // requests for one listing, and accepting both is impossible,
                // so one of them would sit in their offer list as garbage.
                int claimed = escrowRepository.claimDepositRetry(
                        e.id, e.updatedAt, System.currentTimeMillis())
                if (claimed == 0) {
                    log.debug("SteamEscrow: deposit re-request claim lost for escrow=${e.id} — sibling pod")
                    continue
                }
                EscrowedItem fresh = escrowRepository.findById(e.id).orElse(null)
                if (fresh == null
                        || fresh.custodyState != EscrowedItem.PENDING_DEPOSIT
                        || fresh.depositOfferId != null) continue

                SteamBotResult res = steamTradeBotService.requestItems(
                        tradeUrl, [(fresh.assetId ?: '').trim()], messageFor(fresh))
                if (res.ok) {
                    // The listing may have been cancelled (row FAILED) while
                    // the bot was sending. Saving `fresh` would put it back to
                    // PENDING_DEPOSIT; withdraw the offer just sent instead.
                    EscrowedItem current = escrowRepository.findById(fresh.id).orElse(null)
                    if (current != null && current.custodyState != EscrowedItem.PENDING_DEPOSIT) {
                        SteamBotResult c = steamTradeBotService.cancelOffer(res.offerId)
                        log.warn("SteamEscrow: escrow=${fresh.id} became ${current.custodyState} while its deposit was " +
                                "re-requested; offer ${res.offerId} cancel: ${c.offerCancelled ? 'cancelled' : (c.status ?: c.errorCode)}")
                        if (c.offerAlreadyAccepted) {
                            log.error("SteamEscrow: escrow=${fresh.id} listing=${fresh.listingId} deposit offer " +
                                    "${res.offerId} was accepted although the listing is gone; check the bot inventory")
                        }
                        continue
                    }
                    fresh.depositOfferId = res.offerId
                    fresh.depositOfferSentAt = System.currentTimeMillis()
                    fresh.lastError = null
                    touch(fresh)
                    log.info("SteamEscrow: deposit re-requested for listing ${fresh.listingId} (offer ${res.offerId})")
                    notifyAcceptOffer(fresh)
                } else {
                    String why = "re-request ${res.errorCode}: ${res.message}".toString()
                    touchError(fresh, res.retryable ? why : SteamBotResult.haltNote(inputKey, why))
                    log.warn("SteamEscrow: deposit re-request failed for listing ${fresh.listingId}: ${res.errorCode} ${res.message}")
                }
            } catch (Exception ex) {
                log.warn("SteamEscrow: deposit re-request failed on escrow=${e?.id}: ${ex.message}")
            }
        }
    }

    /**
     * Mark a listing's held asset DELIVERED (it was sent to a buyer).
     * Called by SteamDeliveryService once it sends the bot-held asset onward,
     * so the return-to-seller path never tries to claw it back. No-op when
     * escrow is disabled or no custody row exists.
     */
    @Transactional
    void markDelivered(Long listingId) {
        if (!escrowEnabled) return
        EscrowedItem e = escrowRepository.findByListingId(listingId)
        if (e == null) return
        if (e.custodyState == EscrowedItem.IN_CUSTODY) {
            e.custodyState = EscrowedItem.DELIVERED
            touch(e)
        }
    }

    /**
     * Which of these listings' sales the BOT is delivering: the item was in
     * bot custody when it sold (IN_CUSTODY while the offer is out, DELIVERED
     * once the buyer accepted). The trades list uses it to stop telling a
     * seller to send a Steam offer by hand for an item the bot holds. Empty
     * when escrow is off, so manual trades read exactly as before. Never throws.
     */
    Set<Long> botDeliveredListingIds(Collection<Long> listingIds) {
        if (!escrowEnabled || listingIds == null || listingIds.isEmpty()) return [] as Set<Long>
        try {
            return (escrowRepository.findByListingIds(listingIds) ?: [])
                    .findAll { it.custodyState in [EscrowedItem.IN_CUSTODY, EscrowedItem.DELIVERED] }
                    .collect { it.listingId } as Set<Long>
        } catch (Exception ex) {
            log.warn("SteamEscrow: bot-delivery lookup failed: ${ex.message}")
            return [] as Set<Long>
        }
    }

    /** True when our bot, not the seller, sends this listing's item to its
     *  buyer. The buyer's purchase emails ask it. Never throws. */
    boolean botDelivers(Long listingId) {
        listingId != null && botDeliveredListingIds([listingId]).contains(listingId)
    }

    /**
     * Seller-facing custody explanation for a set of held listings, keyed by
     * listing id — what is actually happening to their item, and when it ends.
     *
     * ── Why this exists ──────────────────────────────────────────────────
     * A PENDING_ESCROW listing is invisible to every other seller-facing query,
     * and the one endpoint that does return them
     * ({@code GET /api/listings/my-stall/pending-escrow}) returned bare Listing
     * rows carrying no custody information at all. So a seller in a 15-day
     * Steam trade hold saw, at best, a listing that was not live, with no
     * reason and no end date — indistinguishable from one that had silently
     * failed. Their item was gone from their Steam inventory at the same time.
     *
     * That is this operator's most expensive recurring defect (absence rendered
     * as success, or here as an unexplained nothing), on the single most
     * alarming event in the sell flow. Every row below carries a state, a
     * human-readable sentence, and — when Steam has told us one — a concrete
     * release date.
     *
     * Never throws: a failure to explain a listing must not take down the
     * seller's stall view. Returns an empty map when escrow is disabled, which
     * is correct — nothing is ever created in PENDING_ESCROW on the legacy path.
     */
    Map<Long, Map> custodyViewForListings(Collection<Long> listingIds) {
        Map<Long, Map> out = [:]
        if (!escrowEnabled || listingIds == null || listingIds.isEmpty()) return out
        List<EscrowedItem> rows
        try {
            rows = escrowRepository.findByListingIds(listingIds) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: custody view lookup failed: ${ex.message}")
            return out
        }
        long now = System.currentTimeMillis()
        for (EscrowedItem e : rows) {
            if (e?.listingId == null) continue
            String release = formatHoldRelease(e.escrowEndsAt)
            boolean holding = e.custodyState == EscrowedItem.IN_ESCROW_HOLD
            boolean protecting = e.custodyState == EscrowedItem.IN_TRADE_PROTECTION
            String protectedOn = safetyHoldEnd(e)
            String message
            switch (e.custodyState) {
                case EscrowedItem.IN_ESCROW_HOLD:
                    message = release != null
                        ? "Steam is holding this item until ${release}. This is Steam's own trade hold, not a " +
                          "problem with your listing — it goes live automatically when the hold ends."
                        : "We've received your trade and are waiting for Steam to release the item. Your listing " +
                          "goes live automatically once it arrives."
                    break
                case EscrowedItem.PENDING_DEPOSIT:
                    // With no offer out, say why from the bot's own refusal.
                    // Every unsent deposit used to blame the trade URL, so a
                    // seller whose skin had left his Steam inventory (listed
                    // from a minute-old inventory read) was sent to check a
                    // trade URL that was already set.
                    String err = e.lastError ?: ''
                    message = e.depositOfferId != null
                        ? "Waiting for you to accept our bot's Steam trade offer — your listing goes live automatically ${goesLiveText()}.".toString()
                        : err.contains('INVENTORY_ERROR')
                        ? 'Our bot couldn\'t find this item in your Steam inventory, so no trade offer was sent. If you traded or moved it, cancel this listing; otherwise we\'ll keep trying.'
                        : err.contains('BAD_TRADE_URL')
                        ? 'Steam did not accept your trade URL, so no trade offer was sent. Copy it again from Steam and save it in Profile; we then try again by ourselves.'
                        : (!err || err.contains('trade URL'))
                        ? 'We haven\'t been able to send you a trade offer yet. Check that your Steam trade URL is set in Profile.'
                        : 'Our bot couldn\'t send you a trade offer yet. We\'ll keep trying; there is nothing for you to accept until it does.'
                    break
                case EscrowedItem.IN_TRADE_PROTECTION:
                    message = protectedOn != null
                        ? "We have your item. We hold new deposits for a safety period in case the trade is reversed in " +
                          "Steam, so your " +
                          "listing goes live on ${protectedOn}, automatically."
                        : "We have your item. Steam still marks it as trade-protected, so your listing goes live " +
                          "automatically as soon as Steam lets it move."
                    break
                case EscrowedItem.FAILED:
                    message = 'This deposit didn\'t complete, so the listing never went live. You still have the item — re-list to try again.'
                    break
                case EscrowedItem.REVERSED:
                    message = 'The deposit trade was reversed in Steam, so the item went back to you and this listing was cancelled.'
                    break
                case EscrowedItem.IN_CUSTODY:
                    message = e.missingSince != null
                        ? 'We paused this listing while we check our bot still holds your item. Nothing is lost; it goes back on sale once confirmed.'
                        : 'We have your item; this listing should be live.'
                    break
                default:
                    message = "Custody state: ${e.custodyState}".toString()
            }
            out[e.listingId] = [
                custodyState:    e.custodyState,
                inSteamHold:     holding,
                inTradeProtection: protecting,
                protectedUntil:  e.protectedUntil,
                protectedUntilOn: protectedOn,
                // Machine-readable release instant alongside the sentence, so a
                // client can render a live countdown rather than re-parsing prose.
                holdReleasesAt:  e.escrowEndsAt,
                holdReleasesOn:  release,
                holdOverdue:     holding && e.escrowEndsAt != null && now > depositDeadlineFor(e),
                itemLeftSeller:  e.depositAcceptedAt != null,
                returnQueued:    e.returnRequestedAt != null,
                offerSent:       e.depositOfferId != null,
                // While the offer waits for the seller: when the listing is given up.
                acceptBy:        e.custodyState == EscrowedItem.PENDING_DEPOSIT && e.depositOfferId != null &&
                                 e.depositAcceptedAt == null && e.escrowEndsAt == null ? depositDeadlineFor(e) : null,
                // No offer can go out until the seller sets another trade URL.
                tradeUrlRefused: e.custodyState == EscrowedItem.PENDING_DEPOSIT && e.depositOfferId == null &&
                                 (e.lastError ?: '').contains('BAD_TRADE_URL'),
                securityCode:    e.securityCode,
                message:         message
            ]
            if (e.securityCode) addBotIdentity(out[e.listingId] as Map)
        }
        return out
    }

    /** Adds the bot's SteamID64 (and persona name, when the sidecar reports
     *  it) beside an offer code, so the seller can check the offer comes from
     *  our bot's profile. Adds nothing when the account is not known yet. */
    private void addBotIdentity(Map row) {
        Map bot
        try { bot = steamTradeBotService?.botIdentity() } catch (Exception ignored) { return }
        if (row == null || !bot?.steamId) return
        row.botSteamId = bot.steamId
        if (bot.name) row.botName = bot.name
    }

    /** The trade-offer message for a custody row: the configured text plus
     *  the row's security code, which the seller sees on the site too. */
    String messageFor(EscrowedItem e) {
        String base = offerMessage ?: ''
        e?.securityCode ? "${base} · code ${e.securityCode}".toString() : base
    }

    /** How long a confirmed return stays on the seller's view as "back in
     *  your Steam" before it drops off. */
    static final long RETURN_SHOWN_FOR_MS = 24L * 60L * 60L * 1000L

    /**
     * What the bot holds for one seller, for the My Stall withdraw view:
     * {@code heldListingIds} are listings whose skin sits in the bot right now
     * (cancelling one is a withdrawal), and {@code returning} lists skins on
     * their way back to the seller's Steam, plus ones that arrived in the last
     * day. Empty when escrow is off. Never throws.
     */
    Map custodyForSeller(Long sellerUserId) {
        Map out = [heldListingIds: [], returning: []]
        if (!escrowEnabled || sellerUserId == null) return out
        List<EscrowedItem> rows
        try {
            // Hold and Trade Protection rows are read too: a seller who cancels
            // during either has a return queued, and must see it coming back.
            rows = escrowRepository.findBySellerUserIdAndCustodyStateIn(sellerUserId,
                    [EscrowedItem.IN_CUSTODY, EscrowedItem.RETURNED,
                     EscrowedItem.IN_ESCROW_HOLD, EscrowedItem.IN_TRADE_PROTECTION]) ?: []
        } catch (Exception ex) {
            log.warn("SteamEscrow: seller custody lookup failed: ${ex.message}")
            return out
        }
        long now = System.currentTimeMillis()
        List<Map> returning = []
        for (EscrowedItem e : rows) {
            if (e.custodyState == EscrowedItem.IN_CUSTODY && e.returnRequestedAt == null) {
                out.heldListingIds << e.listingId
                continue
            }
            boolean steamHolding = e.custodyState == EscrowedItem.IN_ESCROW_HOLD ||
                    e.custodyState == EscrowedItem.IN_TRADE_PROTECTION
            // Still in a hold with no return asked for: an ordinary pending deposit.
            if (steamHolding && e.returnRequestedAt == null) continue
            String state
            String message
            String freeOn = null
            Long freeAt = null
            if (steamHolding) {
                state = 'WAITING_FOR_STEAM'
                boolean ours = e.custodyState == EscrowedItem.IN_TRADE_PROTECTION
                String until = ours ? safetyHoldEnd(e) : formatHoldRelease(e.escrowEndsAt)
                freeOn = until
                if (until) freeAt = ours ? e.protectedUntil : e.escrowEndsAt
                message = until != null
                    ? "${ours ? 'Our safety hold ends' : "Steam's trade hold on this item ends"} on ${until}. Our bot sends it back to you then, automatically.".toString()
                    : "Steam won't let this item move yet. Our bot sends it back to you as soon as Steam allows, automatically."
            } else if (e.custodyState == EscrowedItem.IN_CUSTODY) {
                state = 'RESENDING'
                message = 'Our bot is sending this back to you. If you have no Steam trade URL saved in Profile, add one and it goes out on the next try.'
            } else if (e.returnConfirmedAt == null) {
                state = 'OFFER_SENT'
                message = 'Our bot sent you a Steam trade offer with this item. Accept it in Steam to get it back.'
            } else if (now - e.returnConfirmedAt <= RETURN_SHOWN_FOR_MS) {
                state = 'BACK'
                message = 'Back in your Steam inventory.'
            } else {
                continue
            }
            def item = null
            try { item = listingRepository.findById(e.listingId).orElse(null)?.item } catch (Exception ignored) { }
            Map back = [listingId: e.listingId, name: e.marketHashName, state: state,
                        returnOfferId: e.returnOfferId, securityCode: e.securityCode,
                        item: item, message: message, freeOn: freeOn, freeAt: freeAt,
                        at: e.returnConfirmedAt ?: e.returnRequestedAt]
            if (e.securityCode) addBotIdentity(back)
            returning << back
        }
        out.returning = returning.sort { a, b -> (b.at ?: 0L) <=> (a.at ?: 0L) }
        return out
    }

    /** Resolve the bot-held asset id for a listing's confirmed custody, or
     *  null when the item isn't IN_CUSTODY. Used by the delivery leg to send
     *  the REAL asset to the buyer. */
    String heldAssetIdForListing(Long listingId) {
        if (!escrowEnabled || listingId == null) return null
        def e = escrowRepository.findByListingId(listingId)
        if (e == null || e.custodyState != EscrowedItem.IN_CUSTODY) return null
        return e.heldAssetId ?: e.assetId
    }

    // -----------------------------------------------------------------------
    // Helpers
    // -----------------------------------------------------------------------

    /** Build an index of the bot's inventory keyed by both assetId and
     *  marketHashName → held assetId, so custody-confirm can match an asset
     *  even when Steam reassigns the asset id on receipt. Empty on failure.
     *  {@code timeoutMs} overrides the bot client's request timeout. */
    Map fetchBotInventoryIndex(Long timeoutMs = null) {
        def byAsset = [:]
        def byName = [:]
        Set<String> nonTradable = [] as Set
        List<Map> items = []
        boolean ok = false
        try {
            SteamBotResult inv = timeoutMs == null ? steamTradeBotService.fetchBotInventory()
                    : steamTradeBotService.fetchBotInventory(timeoutMs as long)
            if (inv.ok && inv.raw != null && inv.raw['items'] instanceof List) {
                ok = true
                (inv.raw['items'] as List).each { it ->
                    if (!(it instanceof Map)) return
                    def aid = it['assetId'] != null ? String.valueOf(it['assetId']) : null
                    def name = it['marketHashName'] != null ? String.valueOf(it['marketHashName']) : null
                    if (aid != null) {
                        byAsset[aid] = aid
                        if (name != null && !byName.containsKey(name)) byName[name] = aid
                        // Only an explicit false counts: an older sidecar that
                        // sends no flag listed tradable items only.
                        boolean tradable = it['tradable'] != Boolean.FALSE && String.valueOf(it['tradable']) != 'false'
                        if (!tradable) nonTradable << aid
                        items << [assetId: aid, marketHashName: name, tradable: tradable]
                    }
                }
            }
        } catch (Exception e) {
            log.debug("SteamEscrow: bot inventory fetch failed: ${e.message}")
        }
        // `ok` separates "the bot holds nothing" from "we could not ask": only
        // the first may ever be read as a skin having left the bot.
        return [ok: ok, byAsset: byAsset, byName: byName, nonTradable: nonTradable, items: items]
    }

    /** Find the held asset id for a deposit using the inventory index: prefer
     *  the original asset id (Steam usually preserves it), else fall back to a
     *  same-item match by market_hash_name. Null when neither matches. */
    private String resolveHeldAssetId(EscrowedItem e, Map index) {
        if (index == null) return null
        def byAsset = (index['byAsset'] ?: [:]) as Map
        def byName = (index['byName'] ?: [:]) as Map
        if (e.assetId != null && byAsset.containsKey(e.assetId)) {
            return e.assetId
        }
        if (e.marketHashName == null) return null
        // Same-item match by name: skip any asset another custody row already
        // holds, or the second copy of a skin would back two listings with one
        // asset and the second sale would have nothing to deliver.
        Set<String> claimed = ((escrowRepository.findHeldAssetIdsClaimedByOthers(e.marketHashName, e.id) ?: []) as List)
                .collect { it as String } as Set
        def items = index['items'] instanceof List ? (index['items'] as List) : null
        if (items != null) {
            def free = items.find { it instanceof Map && it['marketHashName'] == e.marketHashName &&
                    it['assetId'] != null && !claimed.contains(it['assetId'] as String) }
            return free != null ? (free['assetId'] as String) : null
        }
        def byNameHit = byName[e.marketHashName] as String
        return byNameHit != null && !claimed.contains(byNameHit) ? byNameHit : null
    }

    private String resolveSellerTradeUrl(Long sellerUserId) {
        if (sellerUserId == null || steamUserRepository == null) return null
        try {
            def seller = steamUserRepository.findById(sellerUserId).orElse(null)
            // Re-checked here (ProfileController checks on save): a URL of
            // another account is treated as no URL, so no request is sent.
            if (seller?.tradeUrl && !com.sboxmarket.util.TradeUrlOwnership.ownedBy(seller.tradeUrl, seller.steamId64)) {
                log.error("SteamEscrow: seller ${sellerUserId}'s saved trade URL is another Steam account's; not using it")
                return null
            }
            return seller?.tradeUrl
        } catch (Exception e) {
            log.debug("SteamEscrow: seller trade-url lookup failed for ${sellerUserId}: ${e.message}")
            return null
        }
    }

    /** Flip a listing PENDING_ESCROW -> ACTIVE (now buyable). A result that is
     *  {@link #closed} means the item has to go back instead: staff took the
     *  listing down, or the seller was banned while the deposit was on hold. */
    private Listing activateListing(Long listingId) {
        Listing l = null
        try {
            l = listingRepository.findById(listingId).orElse(null)
            if (l != null && l.status == STATUS_PENDING_ESCROW && sellerBanned(l.sellerUserId)) {
                // Banned while the deposit was on its way. The ban cancels
                // live listings, but this one was not live yet. The held
                // item goes back to its owner.
                l.status = STATUS_CANCELLED
                listingRepository.save(l)
                log.warn("SteamEscrow: listing ${listingId} not activated: seller ${l.sellerUserId} is banned; item goes back")
                return l
            }
            if (l != null && l.status == STATUS_PENDING_ESCROW) {
                l.status = STATUS_ACTIVE
                listingService?.hideIfSellerAway(l)
                // An auction's clock starts when it becomes biddable. The
                // deposit wait (up to a day, or a Steam hold of a week or
                // more) used to come out of its duration, so a slow deposit
                // went live already expired and the sweep closed it unsold.
                long now = System.currentTimeMillis()
                if (l.listingType == 'AUCTION' && l.expiresAt != null && l.listedAt != null && now > l.listedAt) {
                    l.expiresAt = l.expiresAt + (now - l.listedAt)
                }
                // On sale from now on: with the date of the deposit request it
                // went live "8d old", under a week of others in Newest and out
                // of "New in 24 hours". Once per deposit: a listing put back
                // after a check of the bot's items, shown again or repriced
                // keeps its date.
                l.listedAt = now
                def saved = listingRepository.save(l)
                // Everything a new listing sets off was skipped while it
                // waited on the deposit. Standing buy orders first: a copy one
                // of them takes is not announced as on sale.
                try { listingService?.refreshFloor(saved.item?.id) }
                catch (Exception e) { log.warn("SteamEscrow: floor refresh failed for listing ${listingId}: ${e.message}") }
                try { listingService?.offerToBuyOrders(saved) }
                catch (Exception e) { log.warn("SteamEscrow: buy-order match failed for listing ${listingId}: ${e.message}") }
                // Sellers of the same item priced above this one hear it now too.
                try {
                    if (sellerMarketPingService != null) {
                        sellerMarketPingService.notifyUndercut(listingRepository.findById(listingId).orElse(null) ?: saved)
                    }
                }
                catch (Exception e) { log.warn("SteamEscrow: undercut ping failed for listing ${listingId}: ${e.message}") }
                try { listingAlertService?.announce(saved) }
                catch (Exception e) { log.warn("SteamEscrow: buyer alerts failed for listing ${listingId}: ${e.message}") }
            }
        } catch (Exception e) {
            log.warn("SteamEscrow: could not activate listing ${listingId}: ${e.message}")
        }
        l
    }

    private static boolean closed(Listing l) { l?.status == STATUS_CANCELLED }

    /** The item landed for a listing that is already closed: the return sweep
     *  sends it back. */
    private void queueReturnOfClosedListing(EscrowedItem e) {
        e.returnRequestedAt = System.currentTimeMillis()
        touch(e)
        log.info("SteamEscrow: listing ${e.listingId} is closed; IN_CUSTODY item queued for return (escrow=${e.id})")
        notifyBatch(e, 'On its way back',
                'Your listing was closed before it went live, so our bot is sending your item back to you.',
                'Your listings were closed before they went live, so our bot is sending your items back to you.')
    }

    /** Tell the seller their deposit is on sale, unless a standing buy order
     *  bought it the moment it went live: the sale has its own message, and
     *  "now live" after it was wrong. */
    private void notifyLive(EscrowedItem e, Listing activated, String live, String manyLive) {
        if (listingRepository.existsByIdAndStatus(e.listingId, 'SOLD')) return
        String body = liveMessage(activated, live)
        if (body == live) notifyBatch(e, 'Now live', live, manyLive)
        else notifyBatch(e, 'Received', body,
                "We have your items. You're in Away Mode, so the listings stay hidden until you turn Away Mode off in My Stall.")
    }

    /** What the seller is told when their deposit lands: away mode keeps the
     *  listing hidden, so it is not live yet. */
    private static String liveMessage(Listing l, String live) {
        if (l != null && Boolean.TRUE.equals(l.hidden)) {
            return "We have your item. You're in Away Mode, so the listing stays hidden until you turn Away Mode off in My Stall."
        }
        live
    }

    private boolean sellerBanned(Long sellerUserId) {
        if (sellerUserId == null) return false
        Boolean.TRUE.equals(steamUserRepository?.findById(sellerUserId)?.orElse(null)?.banned)
    }

    /** Flip a held listing PENDING_ESCROW -> CANCELLED (deposit timed out).
     *  Only touches PENDING_ESCROW rows so a benign race (seller cancelled the
     *  listing themselves, or a last-second activate flipped it ACTIVE) can't
     *  be stomped — same status-guarded posture as holdListing/activateListing.
     *  Runs in its own implicit auto-commit tx (the sweeper is NOT
     *  @Transactional) so a failure here can't poison the per-row claim. */
    private void cancelHeldListing(Long listingId) {
        try {
            def l = listingRepository.findById(listingId).orElse(null)
            if (l != null && l.status == STATUS_PENDING_ESCROW) {
                l.status = STATUS_CANCELLED
                listingRepository.save(l)
                log.info("SteamEscrow: listing ${listingId} reverted PENDING_ESCROW -> CANCELLED (deposit never landed)")
            }
        } catch (Exception e) {
            log.warn("SteamEscrow: could not cancel held listing ${listingId}: ${e.message}")
        }
    }

    /** Flip a freshly-created listing ACTIVE -> PENDING_ESCROW (hold until
     *  custody). Only touches ACTIVE rows so it can't disturb a sold/cancelled
     *  listing in a benign race. */
    private void holdListing(Long listingId) {
        try {
            def l = listingRepository.findById(listingId).orElse(null)
            if (l != null && l.status == STATUS_ACTIVE) {
                l.status = STATUS_PENDING_ESCROW
                listingRepository.save(l)
            }
        } catch (Exception e) {
            log.warn("SteamEscrow: could not hold listing ${listingId}: ${e.message}")
        }
    }

    private EscrowedItem persist(EscrowedItem e) {
        e.updatedAt = System.currentTimeMillis()
        return escrowRepository.save(e)
    }

    private void touch(EscrowedItem e) {
        e.updatedAt = System.currentTimeMillis()
        escrowRepository.save(e)
    }

    private void touchError(EscrowedItem e, String err) {
        e.lastError = err != null && err.length() > 500 ? err.substring(0, 500) : err
        touch(e)
    }

    private void notifyAcceptOffer(EscrowedItem e) {
        // Counted from the listing, so an offer re-sent later has less time left.
        long left = ((depositDeadlineFor(e) - System.currentTimeMillis() + 300_000L) as long).intdiv(3_600_000L)
        String within = left < 1 ? 'the hour' : hoursText(left)
        notifyBatch(e, 'Accept our Steam offer',
                "Accept the Steam trade offer from our bot within ${within}, or the listing is cancelled. Your listing goes live automatically ${goesLiveText()}.".toString(),
                "Accept each Steam trade offer from our bot within ${within}, or its listing is cancelled. Your listings go live automatically ${goesLiveText().replace('your item', 'each item')}.".toString())
    }

    // Both link to My Stall, not the Trades tab: they are about a listing's skin
    // (deposit, live, coming back), and refId is a listing id.

    /** A step of a deposit. A bulk listing takes every step many times over, so
     *  the same step of several items is one bell with their number. */
    private void notifyBatch(EscrowedItem e, String step, String body, String manyBody) {
        if (e.sellerUserId == null) return
        try {
            notificationService?.safePushBatched(e.sellerUserId, 'TRADE_DEPOSIT', "${step} · ${itemName(e)}".toString(), body,
                    "${step} · %d items".toString(), manyBody, e.listingId, '/me/stall')
        } catch (Exception ignore) { /* best-effort */ }
    }

    /** Something went wrong with this one skin: always its own bell. */
    private void notifyOne(EscrowedItem e, String step, String body) {
        if (e.sellerUserId == null) return
        try {
            notificationService?.safePush(e.sellerUserId, 'TRADE_SENT', "${step} · ${itemName(e)}".toString(), body, e.listingId, '/me/stall')
        } catch (Exception ignore) { /* best-effort */ }
    }

    private static String itemName(EscrowedItem e) { e.marketHashName?.trim() ?: 'your item' }
}

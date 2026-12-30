package com.sboxmarket.service

import com.sboxmarket.model.SteamDeliveryAttempt
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Trade
import com.sboxmarket.repository.SteamDeliveryAttemptRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.util.TradeUrlOwnership
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.data.domain.PageRequest
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate

/**
 * Automated Steam trade-offer delivery orchestrator (bot-escrow model).
 *
 * Replaces the honor-system "Mark Sent" button: instead of trusting a seller's
 * click, the bot sidecar actually SENDS the Steam trade offer to the buyer and
 * the platform VERIFIES (via the Steam Web API, surfaced through the sidecar)
 * that the buyer ACCEPTED it before crediting the seller.
 *
 * Per poll tick, for every trade in {@code PENDING_SELLER_SEND} (seller has
 * accepted, owes a Steam offer):
 *   (a) if the bot hasn't sent an offer for this trade yet, ask the sidecar to
 *       SEND a trade offer giving the item to the BUYER's trade URL, recording
 *       the resulting Steam offer id + state in {@link SteamDeliveryAttempt}
 *       (the authoritative offer store — no new column on Trade);
 *   (b) if an offer is outstanding, POLL its status;
 *   (c) when the Steam offer is verified ACCEPTED, advance the trade and credit
 *       the seller by driving the EXISTING public TradeService transitions —
 *       it never reimplements escrow/fee/release math.
 *
 * ── How crediting works WITHOUT editing TradeService ──────────────────────
 * TradeService's only non-buyer/non-admin path to VERIFIED is `release()`,
 * which is `protected`. The public transitions are:
 *     sellerMarkSent(sellerUserId, tradeId, tradeOfferUrl)  // SELLER_SEND -> BUYER_CONFIRM
 *     confirmDeliveryByBot(buyerUserId, tradeId)            // BUYER_CONFIRM -> VERIFIED (+credit)
 * The bot acts on the seller's behalf to mark sent, and — once the Steam Web
 * API proves the buyer accepted — confirms receipt on the BUYER's behalf. Both
 * are existing public methods; buyerConfirm runs the frozen fee/escrow math in
 * release(). No TradeService edit is required for the happy path.
 *
 * If you would rather the system NOT impersonate the buyer for the confirm
 * step, see DELIVERY-INTEGRATION-NOTES.md for the single optional one-line hook
 * (`systemConfirmDelivery`) that would let the orchestrator release without the
 * buyer-id/ban-guard semantics. The code here works today without it.
 *
 * ── Disabled-mode safe ────────────────────────────────────────────────────
 * When SteamTradeBotService is disabled (no STEAM_BOT_BASE_URL), or this poller
 * is turned off via steam.delivery.enabled=false, the scheduled tick is a
 * no-op, so dev/test environments need no bot. Scheduling is already enabled
 * app-wide by @EnableScheduling on SboxMarketApplication.
 */
@Service
@Slf4j
class SteamDeliveryService {

    /** Trade state in which the seller owes a Steam offer — our send trigger. */
    static final String STATE_AWAITING_SEND = 'PENDING_SELLER_SEND'
    /** Trade state after the bot marks sent — we poll until the buyer accepts. */
    static final String STATE_AWAITING_CONFIRM = 'PENDING_BUYER_CONFIRM'
    /** A buyer can still accept a live bot offer after opening a dispute. */
    static final String STATE_DISPUTED = 'DISPUTED'

    /** offerState of the row written just before the bot is asked to send.
     *  While it is the trade's latest row, a send may be in flight, so the
     *  refund guard refuses to cancel the trade until the send's own row
     *  lands (or the claim is older than SEND_CLAIM_TTL_MS, e.g. a crash). */
    static final String STATE_SENDING = 'SENDING'
    static final long SEND_CLAIM_TTL_MS = 2L * 60 * 1000

    /** Offer states after which a disputed trade's offer needs no more polls. */
    static final Set<String> SETTLED_OFFER_STATES =
            (SteamBotResult.TERMINAL_FAILURE_STATES + TradeService.ACCEPTED_OFFER_STATES).asImmutable()

    @Autowired SteamTradeBotService steamTradeBotService
    @Autowired TradeService tradeService
    @Autowired TradeRepository tradeRepository
    @Autowired SteamDeliveryAttemptRepository attemptRepository
    @Autowired(required = false) SteamUserRepository steamUserRepository
    @Autowired(required = false) NotificationService notificationService
    @Autowired(required = false) @org.springframework.context.annotation.Lazy EmailService emailService
    /** Custody store — the REAL bot-held asset id for a sold listing comes from
     *  here (the deposit/escrow leg). Optional so existing unit specs that wire
     *  this service field-by-field stay green without a stub; when absent (and
     *  no test override), delivery records NO_ASSET_ID exactly as before. */
    @Autowired(required = false) SteamEscrowService steamEscrowService
    /** Commits the pre-send claim row on its own, even under a caller's tx. */
    @Autowired(required = false) PlatformTransactionManager transactionManager

    /** Master switch for the scheduled poller (independent of the bot's own
     *  enabled flag). Lets ops freeze auto-delivery without unsetting the bot. */
    @Value('${steam.delivery.enabled:true}')
    boolean pollerEnabled = true

    /** Default trade-offer message attached to outgoing offers. */
    @Value('${steam.delivery.offer-message:SkinBox delivery}')
    String offerMessage

    /** Key for the buyer's delivery code. Falls back to the unsubscribe
     *  secret, which prod already requires; blank means no code. */
    @Value('${steam.delivery.code-secret:${app.unsubscribe.secret:}}')
    String deliveryCodeSecret

    /** Same alphabet as the custody code: no 0/O, 1/I/L. */
    private static final String CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'

    /** The code our bot writes on the delivery offer for this trade, shown
     *  only to the buyer on the site, so they can tell our offer from an
     *  impersonator's. Keyed by a server secret, so neither the trade id
     *  nor the seller's custody code gives it away. Null with no secret. */
    String deliveryCodeFor(Trade trade) {
        if (trade?.id == null || !deliveryCodeSecret?.trim()) return null
        def mac = javax.crypto.Mac.getInstance('HmacSHA256')
        mac.init(new javax.crypto.spec.SecretKeySpec(deliveryCodeSecret.getBytes('UTF-8'), 'HmacSHA256'))
        byte[] d = mac.doFinal("delivery:${trade.id}".toString().getBytes('UTF-8'))
        def sb = new StringBuilder(4)
        4.times { int i -> sb.append(CODE_ALPHABET.charAt((d[i] & 0xff) % CODE_ALPHABET.length())) }
        sb.toString()
    }

    /** The delivery offer message: the configured text plus the buyer's code,
     *  matching the deposit and return offers. */
    String messageFor(Trade trade) {
        String base = offerMessage ?: ''
        String code = deliveryCodeFor(trade)
        code ? "${base} · code ${code}".toString() : base
    }

    /** Per-tick candidate cap so a backlog can't blow the poll budget. */
    @Value('${steam.delivery.batch-size:50}')
    int batchSize = 50

    // -----------------------------------------------------------------------
    // Scheduled entry point
    // -----------------------------------------------------------------------

    /**
     * Polls trades awaiting send/confirm. Interval configurable via
     * steam.delivery.poll-interval-ms (default 30s) with a short initial delay.
     */
    @Scheduled(initialDelayString = '${steam.delivery.initial-delay-ms:20000}',
               fixedDelayString = '${steam.delivery.poll-interval-ms:30000}')
    void pollDeliveries() {
        if (!pollerEnabled) return
        if (steamTradeBotService == null || !steamTradeBotService.enabled) {
            // Bot not configured (dev/test) — nothing to do.
            return
        }
        List<Trade> sendQ, confirmQ, disputedQ = []
        try {
            def page = PageRequest.of(0, Math.max(1, batchSize))
            // The bot delivers from the SELLER_SEND state onward; we also poll
            // any trade we previously advanced to BUYER_CONFIRM whose offer
            // we're still tracking.
            // Only trades the bot can deliver: P2P trades share these states
            // and, oldest first, used to fill the whole batch. The staging
            // override can send any trade, so it keeps the unfiltered pick.
            if (testAssetIdOverride?.trim()) {
                sendQ = tradeRepository.findByStateIn([STATE_AWAITING_SEND], page) ?: []
                confirmQ = tradeRepository.findByStateIn([STATE_AWAITING_CONFIRM], page) ?: []
            } else {
                sendQ = tradeRepository.findBotDeliveryCandidates(STATE_AWAITING_SEND, page) ?: []
                confirmQ = tradeRepository.findBotDeliveryCandidates(STATE_AWAITING_CONFIRM, page) ?: []
            }
            disputedQ = tradeRepository.findDisputedWithOpenBotOffer(SETTLED_OFFER_STATES, page) ?: []
        } catch (Exception e) {
            log.warn("SteamDelivery: failed to load candidate trades: ${e.message}")
            return
        }
        for (Trade t : sendQ) {
            try { processTrade(t.id) } catch (Exception e) {
                log.warn("SteamDelivery: error processing send-trade ${t?.id}: ${e.message}")
            }
        }
        for (Trade t : confirmQ) {
            // Only poll BUYER_CONFIRM trades the BOT is actually driving (an
            // offer row exists) — manual/legacy trades in this state are left
            // entirely to the existing buyerConfirm + auto-release sweeper.
            try { processTrade(t.id) } catch (Exception e) {
                log.warn("SteamDelivery: error processing confirm-trade ${t?.id}: ${e.message}")
            }
        }
        for (Trade t : disputedQ) {
            try { processTrade(t.id) } catch (Exception e) {
                log.warn("SteamDelivery: error processing disputed trade ${t?.id}: ${e.message}")
            }
        }
    }

    // -----------------------------------------------------------------------
    // Per-trade processing
    // -----------------------------------------------------------------------

    /**
     * Process one trade. NOTE: when invoked from the scheduled pollDeliveries()
     * this is a self-invocation, so Spring's CGLIB proxy is bypassed and this
     * method's @Transactional does NOT open a transaction — that is intentional
     * and safe here: the only money mutation is delegated to
     * tradeService.buyerConfirm()/sellerMarkSent(), which are calls to the
     * separately-proxied TradeService bean and therefore run in their OWN
     * (frozen, correct) transactions. The attempt-row writes are independent
     * audit inserts that are fine to auto-commit. The @Transactional is kept so
     * direct callers (tests / future external callers) still get a boundary.
     */
    @Transactional
    void processTrade(Long tradeId) {
        Trade trade = tradeRepository.findById(tradeId).orElse(null)
        if (trade == null) return
        SteamDeliveryAttempt existingOffer = latestOfferAttempt(tradeId)
        // A declined / expired / canceled offer was already reported once.
        // Re-polling it every tick re-sent the same "offer was declined"
        // notification to both sides every 30 seconds until the day-8 park.
        if (existingOffer != null && existingOffer.phase == 'POLL' && existingOffer.success &&
                SteamBotResult.TERMINAL_FAILURE_STATES.contains(existingOffer.offerState)) {
            return
        }

        if (trade.state == STATE_AWAITING_SEND) {
            if (existingOffer == null) {
                sendOfferForTrade(trade)
            } else {
                // Offer already sent but the trade is still SELLER_SEND — the
                // sellerMarkSent transition must not have landed; poll, and on a
                // live/accepted offer drive the state forward.
                pollOfferForTrade(trade, existingOffer)
            }
        } else if (trade.state == STATE_AWAITING_CONFIRM) {
            if (existingOffer != null) {
                pollOfferForTrade(trade, existingOffer)
            }
            // else: not a bot-driven trade — leave to manual confirm / sweeper.
        } else if (trade.state == STATE_DISPUTED) {
            if (existingOffer != null && !SETTLED_OFFER_STATES.contains(existingOffer.offerState?.toLowerCase())) {
                pollDisputedOffer(trade, existingOffer)
            }
        }
        // Any other state (VERIFIED / CANCELLED / SELLER_ACCEPT):
        // out of scope for the bot — ignore.
    }

    /**
     * A disputed trade whose bot offer was still open: the buyer can accept it
     * after opening the dispute. Record what Steam says, and on an accept move
     * custody to DELIVERED so staff (and the refund guard, without a network
     * call) see the buyer has the item. Money stays with the dispute: nothing
     * is released or refunded here.
     */
    private void pollDisputedOffer(Trade trade, SteamDeliveryAttempt offer) {
        SteamBotResult res = steamTradeBotService.getOfferStatus(offer.steamOfferId)
        if (!res.ok) {
            log.warn("SteamDelivery: poll failed for disputed trade ${trade.id} offer ${offer.steamOfferId}: ${res.errorCode} ${res.message}")
            return
        }
        String status = res.status
        if (status == offer.offerState) return
        if (res.accepted) {
            recordAttempt(trade.id, offer.steamOfferId, status, 'POLL', true,
                    'buyer accepted the bot offer while the trade was disputed')
            try { steamEscrowService?.markDelivered(trade.listingId) } catch (Exception ignore) {}
            log.warn("SteamDelivery: buyer accepted offer ${offer.steamOfferId} on DISPUTED trade ${trade.id}; " +
                    "the buyer has the item — staff must not refund it")
            safeNotifySeller(trade, 'Buyer accepted the offer',
                "The buyer accepted the Steam trade offer for ${named(trade)} after opening a dispute. Staff will take this into account.")
        } else {
            recordAttempt(trade.id, offer.steamOfferId, status, 'POLL', true, 'trade is disputed')
        }
    }

    /** Most-recent attempt row of any kind, or null. */
    private SteamDeliveryAttempt latestAttempt(Long tradeId) {
        def rows = attemptRepository.findByTrade(tradeId, PageRequest.of(0, 1))
        return (rows == null || rows.isEmpty()) ? null : rows.get(0)
    }

    /** Most-recent attempt row that carries a Steam offer id, or null. */
    private SteamDeliveryAttempt latestOfferAttempt(Long tradeId) {
        def rows = attemptRepository.findLatestWithOffer(tradeId, PageRequest.of(0, 1))
        return (rows == null || rows.isEmpty()) ? null : rows.get(0)
    }

    /** (a) Ask the bot to send the offer; persist the offer id/state. */
    private void sendOfferForTrade(Trade trade) {
        SteamUser buyer = resolveBuyer(trade)
        String tradeUrl = buyer?.tradeUrl
        String assetId = resolveAssetId(trade)
        // A send refused for good (no trade URL, no asset, or the sidecar's
        // retryable:false) is not tried again until its input changes, e.g.
        // the buyer saves a new trade URL. It used to be re-sent, and a new
        // attempt row written, every 30 seconds.
        String inputKey = SteamBotResult.inputKey(tradeUrl, assetId ? [assetId] : [])
        if (SteamBotResult.isHaltedFor(latestAttempt(trade.id)?.errorMessage, inputKey)) return
        if (tradeUrl == null || tradeUrl.trim().isEmpty()) {
            log.warn("SteamDelivery: trade ${trade.id} buyer ${trade.buyerUserId} has no Steam trade URL; cannot auto-deliver")
            recordAttempt(trade.id, null, 'NO_TRADE_URL', 'SEND', false,
                    SteamBotResult.haltNote(inputKey, 'buyer has no Steam trade URL'))
            return
        }
        if (!TradeUrlOwnership.ownedBy(tradeUrl, buyer?.steamId64)) {
            log.error("SteamDelivery: trade ${trade.id} buyer ${trade.buyerUserId}'s saved trade URL is another Steam account's; not sending")
            recordAttempt(trade.id, null, 'TRADE_URL_NOT_OWNED', 'SEND', false,
                    SteamBotResult.haltNote(inputKey, "buyer's saved trade URL belongs to a different Steam account"))
            return
        }
        if (assetId == null || assetId.trim().isEmpty()) {
            log.warn("SteamDelivery: trade ${trade.id} has no resolvable Steam asset id; cannot auto-deliver (see DELIVERY-INTEGRATION-NOTES.md)")
            recordAttempt(trade.id, null, 'NO_ASSET_ID', 'SEND', false,
                    SteamBotResult.haltNote(inputKey, 'no Steam asset id available for the sold item'))
            return
        }

        // Claim the send before the slow call, committed on its own: a cancel
        // that runs meanwhile sees a send in flight and is refused for a
        // moment, instead of refunding while the offer is still on its way.
        claimSend(trade.id)
        SteamBotResult res = steamTradeBotService.sendOffer(tradeUrl, [assetId], messageFor(trade))
        if (res.ok) {
            recordAttempt(trade.id, res.offerId, res.status ?: 'sent', 'SEND', true, null)
            log.info("SteamDelivery: sent offer ${res.offerId} for trade ${trade.id} (status ${res.status})")
            // The trade was read before the (slow) send. A cancel that landed
            // meanwhile saw no offer row, refunded the buyer and closed the
            // trade, and the poller never looks at a CANCELLED trade again:
            // the buyer could take the item on top of the refund. Re-read now
            // that the offer row is written, and withdraw the offer if so.
            if (withdrawIfClosedDuringSend(trade, res.offerId)) return
            // NOTE: custody is deliberately NOT marked DELIVERED here.
            // `res.ok` means the offer was SENT, not that the buyer took it —
            // the item is still sitting in the bot's inventory and stays
            // IN_CUSTODY until Steam reports the offer accepted (see
            // pollOfferForTrade). Marking it DELIVERED on send took the item
            // out of reach of the return-to-seller sweep while we still
            // physically held it, so a buyer who simply never clicked accept
            // left the item stranded in the bot account, flagged as handed
            // over, with nothing able to give it back.
            // Mark the trade as sent on the SELLER's behalf — drives
            // PENDING_SELLER_SEND -> PENDING_BUYER_CONFIRM via the EXISTING
            // public transition. Reuse the already-resolved partner trade URL as
            // the offer URL (it satisfies the steamcommunity.com/tradeoffer
            // validation and gives the buyer a one-click link).
            // Link the buyer to the bot's actual offer; their own partner
            // trade URL opened a new-trade page addressed to themselves.
            advanceMarkSent(trade, res.offerId ? "https://steamcommunity.com/tradeoffer/${res.offerId}/".toString() : tradeUrl)
            safeNotifyBuyer(trade, 'Accept our Steam offer',
                "Our bot has sent you a Steam trade offer for ${named(trade)}. Accept it in Steam to complete delivery.")
            mailBuyer(trade) { u ->
                emailService.sendBotOfferSent(u.email, u.displayName, trade.itemName, trade.id,
                    res.offerId ? "https://steamcommunity.com/tradeoffer/${res.offerId}/".toString() : null)
            }
        } else {
            // No offer id is persisted. A transient failure (rate limit / not
            // ready / transport) is retried next tick; one the sidecar marks
            // retryable:false waits for a different trade URL or asset.
            recordAttempt(trade.id, null, res.errorCode, 'SEND', false,
                    res.retryable ? res.message : SteamBotResult.haltNote(inputKey, res.message))
            log.warn("SteamDelivery: send failed for trade ${trade.id}: ${res.errorCode} ${res.message}${res.retryable ? '' : ' (not retrying until the trade URL or item changes)'}")
        }
    }

    /** True (and the just-sent offer cancelled in Steam) when the trade left
     *  PENDING_SELLER_SEND while the bot was sending, e.g. cancelled. */
    private boolean withdrawIfClosedDuringSend(Trade trade, String offerId) {
        Trade now
        try {
            now = tradeRepository.findById(trade.id).orElse(null)
        } catch (Exception e) {
            return false
        }
        if (now == null || now.state == STATE_AWAITING_SEND) return false
        SteamBotResult c = offerId ? steamTradeBotService.cancelOffer(offerId) : null
        if (c?.offerCancelled) {
            recordAttempt(trade.id, offerId, c.status ?: 'canceled', 'POLL', true,
                    "trade became ${now.state} while the offer was being sent; offer cancelled".toString())
            log.warn("SteamDelivery: trade ${trade.id} became ${now.state} during the send; offer ${offerId} cancelled")
        } else if (c?.offerAlreadyAccepted) {
            recordAttempt(trade.id, offerId, c.status ?: 'accepted', 'POLL', true,
                    "trade became ${now.state} while the offer was being sent; buyer already accepted".toString())
            log.error("SteamDelivery: trade ${trade.id} is ${now.state} but the buyer already accepted offer ${offerId}: " +
                    "the buyer may have the item AND a refund — staff must review")
        } else {
            log.error("SteamDelivery: trade ${trade.id} became ${now.state} during the send and offer ${offerId} " +
                    "could not be cancelled (${c?.errorCode} ${c?.message}) — staff must cancel it in Steam")
        }
        return true
    }

    /** (b)+(c) Poll the outstanding offer and advance on ACCEPTED. */
    private void pollOfferForTrade(Trade trade, SteamDeliveryAttempt offer) {
        SteamBotResult res = steamTradeBotService.getOfferStatus(offer.steamOfferId)
        if (!res.ok) {
            recordAttempt(trade.id, offer.steamOfferId, res.errorCode, 'POLL', false, res.message)
            log.warn("SteamDelivery: poll failed for trade ${trade.id} offer ${offer.steamOfferId}: ${res.errorCode} ${res.message}")
            return
        }

        String status = res.status
        recordAttempt(trade.id, offer.steamOfferId, status, 'POLL', true, null)

        if (res.accepted) {
            // THE buyer actually has the item now — Steam says the offer was
            // accepted. This, and only this, is delivery: custody moves
            // IN_CUSTODY -> DELIVERED here rather than when we merely sent the
            // offer, so up until this moment the return-to-seller sweep can
            // still recover an item the buyer never took.
            try { steamEscrowService?.markDelivered(trade.listingId) } catch (Exception ignore) {}
            // If the trade is still SELLER_SEND (mark-sent never landed),
            // advance it first so buyerConfirm's state gate is satisfied.
            if (trade.state == STATE_AWAITING_SEND) {
                advanceMarkSent(trade, offer.steamOfferId ? "https://steamcommunity.com/tradeoffer/${offer.steamOfferId}/".toString() : null)
                // Re-load: advanceMarkSent saved through TradeService.
                trade = tradeRepository.findById(trade.id).orElse(trade)
            }
            advanceToVerified(trade)
        } else if (res.terminalFailure) {
            // Offer declined/expired/canceled. We do NOT touch escrow/money —
            // that is TradeService's domain. Notify so the buyer can be re-sent
            // or the seller/staff can act; the existing seller-timeout / dispute
            // paths remain the money authority.
            log.warn("SteamDelivery: offer ${offer.steamOfferId} for trade ${trade.id} is terminal (${status}); leaving money state to TradeService")
            safeNotifySeller(trade, status == 'declined' ? 'Buyer declined' : 'Not delivered', SteamBotResult.sellerNoticeFor(status, trade.itemName))
            String buyerNotice = status == 'invalid_items' ? "Our bot's Steam trade offer for ${named(trade)} ended without delivery."
                    : "Your Steam trade offer for ${named(trade)} was ${status}."
            if (status == 'declined') buyerNotice += ' ' + SteamEscrowService.DECLINE_API_KEY_ADVICE
            safeNotifyBuyer(trade, status == 'declined' ? 'Steam offer declined' : 'Not delivered', buyerNotice)
            mailBuyer(trade) { u ->
                emailService.sendBotOfferEnded(u.email, u.displayName, trade.itemName, trade.id, buyerNotice)
            }
        } else if (res.inEscrow) {
            log.info("SteamDelivery: offer ${offer.steamOfferId} for trade ${trade.id} is in Steam escrow/hold; will keep polling until it clears")
        } else {
            // active / pending / needs_confirmation / unknown -> keep polling.
            log.debug("SteamDelivery: offer ${offer.steamOfferId} for trade ${trade.id} status ${status} — waiting")
        }
    }

    /**
     * Drive PENDING_SELLER_SEND -> PENDING_BUYER_CONFIRM via the EXISTING
     * public {@code sellerMarkSent}. Tolerates a benign state race.
     * {@code preResolvedUrl} avoids a redundant buyer lookup when the caller
     * already has the URL (the send path); null falls back to a fresh resolve.
     */
    private void advanceMarkSent(Trade trade, String preResolvedUrl = null) {
        if (trade.state != STATE_AWAITING_SEND) return
        String offerUrl = preResolvedUrl ?: resolveBuyerTradeUrl(trade)
        try {
            // Pass the buyer's trade URL as the offer URL so the buyer's Trades
            // tab gets a one-click Steam link. sellerMarkSent validates it is a
            // steamcommunity.com/tradeoffer/... URL; the partner trade URL is.
            tradeService.sellerMarkSent(trade.sellerUserId, trade.id, offerUrl)
            log.info("SteamDelivery: trade ${trade.id} marked sent (SELLER_SEND -> BUYER_CONFIRM) via bot")
        } catch (Exception e) {
            // BadRequest (URL validation / state) or Forbidden — log and let the
            // next tick re-evaluate. Never throw out of the poller.
            log.info("SteamDelivery: sellerMarkSent for trade ${trade.id} did not apply: ${e.message}")
        }
    }

    /**
     * (c) Advance PENDING_BUYER_CONFIRM -> VERIFIED + credit seller via the
     * EXISTING public {@code buyerConfirm}. Does not reimplement fee/escrow math.
     */
    private void advanceToVerified(Trade trade) {
        if (trade.state != STATE_AWAITING_CONFIRM) {
            log.info("SteamDelivery: trade ${trade.id} not in ${STATE_AWAITING_CONFIRM} (is ${trade.state}); skipping credit")
            return
        }
        try {
            // The Steam Web API has verified the buyer accepted the bot's
            // offer, which is the platform's proof of delivery.
            // confirmDeliveryByBot runs the same guards and frozen
            // release()/fee math as buyerConfirm and credits the seller
            // wallet, but records no buyer action (audit actor null) and
            // tells the seller the bot verified the delivery.
            tradeService.confirmDeliveryByBot(trade.buyerUserId, trade.id)
            log.info("SteamDelivery: trade ${trade.id} auto-verified via accepted Steam offer; seller credited through existing release path")
            recordAttempt(trade.id, null, 'verified', 'POLL', true, 'auto-confirmed via Steam Web API')
        } catch (Exception e) {
            // Benign race (already confirmed / advanced), banned buyer, or
            // missing wallet — log and move on. The existing auto-release
            // sweeper remains the safety net for stuck BUYER_CONFIRM trades.
            log.info("SteamDelivery: buyerConfirm for trade ${trade.id} did not apply (likely already progressed / banned buyer): ${e.message}")
        }
    }

    // -----------------------------------------------------------------------
    // Resolution helpers
    // -----------------------------------------------------------------------

    /** The buyer's Steam trade URL (SteamUser.tradeUrl). Null when unknown. */
    private String resolveBuyerTradeUrl(Trade trade) {
        return resolveBuyer(trade)?.tradeUrl
    }

    /** The buyer row; the send re-checks its trade URL is the buyer's own
     *  account (ProfileController checks it on save). */
    private SteamUser resolveBuyer(Trade trade) {
        if (trade.buyerUserId == null || steamUserRepository == null) return null
        try {
            return steamUserRepository.findById(trade.buyerUserId).orElse(null)
        } catch (Exception e) {
            log.debug("SteamDelivery: buyer trade-url lookup failed for trade ${trade.id}: ${e.message}")
            return null
        }
    }

    /**
     * Resolve the Steam ASSET id of the item the bot must give the buyer.
     *
     * Primary source (REAL, end-to-end): the bot-held asset from the custody
     * store ({@link SteamEscrowService#heldAssetIdForListing}). The deposit/
     * escrow leg has the bot RECEIVE the seller's specific 590830 asset before
     * the listing ever becomes buyable, so by the time a trade exists the bot
     * genuinely holds an asset id it can send onward. This is what makes
     * auto-delivery real rather than mocked.
     *
     * Fallback (explicit staging ONLY): {@code steam.delivery.test-asset-id}
     * — a demo item the bot already holds, for staging an end-to-end run
     * without a real deposit. Left in deliberately and only as an override.
     *
     * When neither yields an id, sendOfferForTrade records a NO_ASSET_ID
     * attempt and the trade falls through to the existing manual / sweeper
     * flow. See DELIVERY-INTEGRATION-NOTES.md.
     */
    @Value('${steam.delivery.test-asset-id:}')
    String testAssetIdOverride

    private String resolveAssetId(Trade trade) {
        // 1. Real custody-held asset for this sold listing.
        try {
            String held = steamEscrowService?.heldAssetIdForListing(trade?.listingId)
            if (held != null && !held.trim().isEmpty()) return held.trim()
        } catch (Exception e) {
            log.debug("SteamDelivery: custody asset lookup failed for trade ${trade?.id}: ${e.message}")
        }
        // 2. Explicit staging override.
        return (testAssetIdOverride != null && !testAssetIdOverride.trim().isEmpty())
                ? testAssetIdOverride.trim()
                : null
    }

    // -----------------------------------------------------------------------
    // Audit + notifications (best-effort)
    // -----------------------------------------------------------------------

    /** The SENDING row; see STATE_SENDING. Best-effort like recordAttempt. */
    private void claimSend(Long tradeId) {
        Closure work = { recordAttempt(tradeId, null, STATE_SENDING, 'SEND', false, 'asking the bot to send the offer') }
        if (transactionManager == null) { work.call(); return }
        try {
            def tt = new TransactionTemplate(transactionManager)
            tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
            tt.executeWithoutResult { work.call() }
        } catch (Exception e) {
            log.debug("SteamDelivery: could not commit send claim for trade ${tradeId}: ${e.message}")
        }
    }

    /** Append an audit/offer-tracking row. Never blocks delivery. */
    private void recordAttempt(Long tradeId, String offerId, String state, String phase,
                               boolean ok, String error) {
        try {
            def a = new SteamDeliveryAttempt(
                    tradeId: tradeId,
                    steamOfferId: offerId,
                    offerState: state,
                    phase: phase,
                    success: ok,
                    errorMessage: error != null && error.length() > 500 ? error.substring(0, 500) : error,
                    createdAt: System.currentTimeMillis()
            )
            attemptRepository.save(a)
        } catch (Exception e) {
            log.debug("SteamDelivery: could not persist attempt for trade ${tradeId}: ${e.message}")
        }
    }

    private static String named(Trade t) { t.itemName ? "\"${t.itemName}\"" : "trade #${t.id}" }

    /** What happened, then the item: "Buyer declined · Wizard Hat". */
    private static String titled(String step, Trade t) { "${step} · ${t.itemName ?: "trade #${t.id}"}" }

    private void safeNotifyBuyer(Trade trade, String step, String body) {
        if (trade?.buyerUserId == null) return
        try {
            notificationService?.safePush(trade.buyerUserId, 'TRADE_SENT',
                    titled(step, trade), body, trade.id, '/profile?tab=trades')
        } catch (Exception ignore) { /* best-effort */ }
    }

    private void mailBuyer(Trade trade, Closure send) {
        if (emailService == null) return
        try {
            def buyer = resolveBuyer(trade)
            if (emailService?.canSendTo(buyer, 'TRADES')) send(buyer)
        } catch (Exception e) {
            log.warn("SteamDelivery: email about trade ${trade?.id} failed: ${e.message}")
        }
    }

    private void safeNotifySeller(Trade trade, String step, String body) {
        if (trade?.sellerUserId == null) return
        try {
            notificationService?.safePush(trade.sellerUserId, 'TRADE_SENT',
                    titled(step, trade), body, trade.id, '/profile?tab=trades')
        } catch (Exception ignore) { /* best-effort */ }
    }
}

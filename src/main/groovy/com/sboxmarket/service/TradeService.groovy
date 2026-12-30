package com.sboxmarket.service

import com.sboxmarket.util.MoneyText
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.model.Trade
import com.sboxmarket.model.Transaction
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.security.AdminAuthorization
import com.sboxmarket.service.security.BanGuard
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * Escrow state machine for Steam-style trades. Wraps the four legal
 * transitions plus the dispute / cancel exits.
 *
 *   open(listing, buyer, seller)   → PENDING_SELLER_ACCEPT
 *   sellerAccept(trade, seller)    → PENDING_SELLER_SEND
 *   sellerMarkSent(trade, seller)  → PENDING_BUYER_CONFIRM
 *   buyerConfirm(trade, buyer)     → VERIFIED   (credits seller wallet)
 *   dispute(trade, actor)          → DISPUTED   (CSR/Admin routes)
 *   cancel(trade, actor)           → CANCELLED  (refunds buyer wallet)
 *
 * Each transition is a single @Transactional method so a crash mid-way
 * leaves the database consistent. `requireParticipant` checks that the
 * caller is the right side of the trade for the transition they're asking
 * for — staff routes use AdminService/CsrService to bypass when needed.
 */
@Service
@Slf4j
class TradeService {

    /**
     * Platform fee taken from the seller on a VERIFIED release. 2% by default.
     *
     * Deliberately NOT private. This is the platform's take rate, and
     * {@link PlatformLedgerService} divides the per-account processor charge
     * by it to derive the payout break-even — the GMV an account has to
     * produce before the commission has paid for the charge its existence
     * triggers. A second copy of this number elsewhere would leave that
     * threshold silently wrong the day the rate moved, so there is one.
     *
     * <h4>It has NO floor, and that is the deliberate half of a pair</h4>
     *
     * {@code TradeProtectionService.PROTECTION_RATE} is also {@code 0.02}
     * and IS floored, at {@code MIN_FEE = $0.25}. Reviewed 2026-09-20 on a
     * report that this was "the same rate implemented two ways". It is not.
     * They are two different charges that happen to share a headline number:
     *
     * <ul>
     *   <li>THIS one is the platform's commission, taken from the SELLER on
     *       every release, unavoidable, and the divisor of the payout
     *       break-even. A floor on it would be a price rise on every trade
     *       and would break that derivation.</li>
     *   <li>The other is an OPTIONAL premium the BUYER pays to opt in to
     *       cover. A floor is coherent on an opt-in product — nobody is
     *       forced to buy $0.25 of insurance — and incoherent on a
     *       commission nobody can decline.</li>
     * </ul>
     *
     * The two are free to diverge and must not be merged. What IS worth
     * knowing is the consequence of this one being unfloored: at the
     * HALF_UP rounding used below, any trade priced under $0.25 yields a
     * fee of {@code $0.00} (2% of $0.249 is $0.00498, which rounds to zero;
     * $0.25 is the first price that yields a cent). The platform runs those
     * trades for nothing. That is a PRICING decision, not a defect, and it
     * is left as it is deliberately.
     *
     * <h4>The reason given for leaving it was wrong; the decision survives</h4>
     *
     * This javadoc used to say "this market's median trade sits below the
     * rounding floor, so a floor would reprice essentially the whole book".
     * That sentence had no source and it is false on every measurement in
     * the repo. Measured 2026-09-20 against the s&box Steam Community
     * Market book already checked into
     * {@code market-research/2026-09-19-sbox-resize/books/rows_590830_pd.jsonl}
     * (214 items) and {@code .../2026-09-01-steam-market-sizing/books/vol_590830.jsonl}:
     *
     * <ul>
     *   <li>median listed item price <b>$1.65</b> — 6.6x the floor, not below it;</li>
     *   <li>by listing depth (11,209 listings) only <b>12.0%</b> sit under $0.25;</li>
     *   <li>by 24h units sold the volume-weighted median trade is <b>$0.64</b>
     *       and <b>11.4%</b> of units are under $0.25 — though that cut is
     *       n=35 and should be re-measured before anything is built on it.</li>
     * </ul>
     *
     * So the sub-$0.25 band is roughly an eighth of the book, not most of it.
     *
     * <h4>What the band is actually worth, which is why it stays</h4>
     *
     * A sub-$0.25 trade is not "pure cost": a trade is an internal wallet
     * transfer and costs the platform nothing at the processor. Stripe
     * charges on DEPOSIT and PAYOUT, and both legs are already floored far
     * above this band ($4.23 and $2.57/$23.08, {@code PlatformLedgerService}).
     * The band is zero-REVENUE, not loss-making.
     *
     * Sizing the prize: switching this rounding to CEILING — a one-cent
     * floor, the cheapest instrument available — would earn <b>$44.52 in
     * total</b> if every one of the 11,209 s&box listings in existence
     * traded here exactly once. Against that, it charges the cheapest
     * sellers up to <b>4x the headline rate</b> (a $0.12 item pays $0.01 =
     * 8.3%), and the alternative of a $0.25 minimum LISTING price would
     * exclude 14.5% of the catalogue outright and demand a 108% markup on
     * the cheapest item. Neither is worth $44.52. Left unfloored on the
     * arithmetic, not on the vibe.
     *
     * {@code SellerCommissionIsUnflooredSpec} pins both halves so neither
     * can be "fixed" into the other by accident.
     */
    static final BigDecimal FEE_RATE = new BigDecimal('0.02')

    /** Auto-release window — trades that have been sitting in PENDING_BUYER_CONFIRM
     *  for longer than this are released to the seller automatically by a
     *  scheduled sweeper. Mirrors CSFloat's 8-day trade-hold window. Configurable
     *  via `trade.auto-release-days` so ops can shorten it during incidents. */
    @Value('${trade.auto-release-days:8}') long autoReleaseDays

    /** Seller-response window — a trade sitting in PENDING_SELLER_ACCEPT
     *  or PENDING_SELLER_SEND for longer than this gets auto-cancelled
     *  with a buyer refund. Without this, an unresponsive seller could
     *  freeze buyer funds in escrow indefinitely. Default 3 days so the
     *  seller has ample time; tunable via `trade.seller-response-days`. */
    @Value('${trade.seller-response-days:3}') long sellerResponseDays

    @Autowired TradeRepository tradeRepository
    @Autowired WalletRepository walletRepository
    @Autowired TransactionRepository transactionRepository
    @Autowired(required = false) com.sboxmarket.repository.ListingRepository listingRepository
    @Autowired(required = false) PriceHistoryService priceHistoryService
    @Autowired(required = false) com.sboxmarket.repository.SteamUserRepository steamUserRepository
    // Optional — decorates trade rows with itemImageUrl + itemAccentColor
    // so the Profile → Trades tab can render an item thumbnail next to the
    // name (parity with LoadoutService.getWithSlots / Cart row pattern).
    // `required = false` so older test contexts still wire without the
    // catalogue tier.
    @Autowired(required = false) com.sboxmarket.repository.ItemRepository itemRepository
    @Autowired(required = false) NotificationService notificationService
    @Autowired(required = false) OwedWork owedWork
    @Autowired(required = false) com.sboxmarket.repository.NotificationRepository notificationRepository
    /** Things only one server may do, once; see {@link #sweepConfirmSoon}. */
    @Autowired(required = false) com.sboxmarket.repository.FraudSignalClaimRepository confirmSoonClaims
    @Autowired(required = false) AuditService auditService
    @Autowired(required = false) com.sboxmarket.repository.AuditLogRepository auditLogRepository
    @Autowired(required = false) EmailService emailService
    /** Platform's own ledger account — the counterparty for the fee taken
     *  on release. `required = false` so the ~200 existing unit specs that
     *  build TradeService via the property-map constructor still wire; the
     *  null-safe call in release() then no-ops for them. Production wiring
     *  is unconditional (PlatformLedgerService is a plain @Service), and
     *  TradeServiceFeeLedgerSpec pins that a real one is actually called. */
    @Autowired(required = false) PlatformLedgerService platformLedgerService
    @Autowired TextSanitizer textSanitizer
    @Autowired(required = false) com.sboxmarket.repository.TradeMessageRepository tradeMessageRepository
    @Autowired(required = false) ReviewService reviewService
    // Narrow security dependencies — we only need the ban check and admin
    // role check, not the full AdminService graph. This is what breaks the
    // old TradeService ↔ AdminService cycle that forced @Lazy injection.
    @Autowired BanGuard banGuard
    @Autowired AdminAuthorization adminAuthorization
    // PlatformTransactionManager for per-trade isolated transactions in
    // the scheduled sweepers. The sweeps loop over candidate trades and
    // self-invoke the per-trade helpers (release, autoCancelStaleSellerTrade,
    // autoCancelBannedSellerTrade) — Spring's CGLIB proxy is BYPASSED on
    // self-invocation, so the @Transactional annotation on those helpers
    // is a no-op when entered via the sweeps. Without a real per-trade tx,
    // a refundBuyer wallet save that succeeds followed by a transitionTo
    // save that fails (concurrent dispute → optimistic-lock) leaves the
    // buyer credited but the trade still in PENDING_SELLER_* — the next
    // 30-min sweep tick re-finds it and refunds AGAIN. Mirrors the
    // BidService.runInIsolatedTx pattern (commit on settle isolation).
    // Required = false so unit-test contexts that build TradeService via
    // the property-map constructor (no Spring context) still wire — the
    // helper falls back to inline execution when the manager is null.
    @Autowired(required = false) PlatformTransactionManager transactionManager
    // Optional — the automated Steam-delivery orchestrator's attempt log, and
    // the bot that writes it. Together they are the ONLY record of whether a
    // bot-driven trade's Steam offer was merely SENT or actually ACCEPTED by
    // the buyer. sweepPendingConfirm consults them before releasing money; see
    // botOfferAwaitingAcceptance. `required = false` so the ~200 unit specs
    // that build TradeService via the property-map constructor still wire, and
    // so a deployment with no bot behaves exactly as it did before.
    @Autowired(required = false) com.sboxmarket.repository.SteamDeliveryAttemptRepository steamDeliveryAttemptRepository
    @Autowired(required = false) SteamTradeBotService steamTradeBotService
    // Optional — cancels the bot's live Steam delivery offer before any refund,
    // and refuses the refund when the buyer already accepted it.
    @Autowired(required = false) BotDeliveryOfferGuard botDeliveryOfferGuard
    // Optional — the Trade Protection add-on. When a trade carries a
    // protection record, the dispute / timeout-loss paths auto-claim it
    // (full item-price refund to the buyer, no support ticket) and the
    // normal-release / cancel paths expire it (cover consumed, fee
    // kept). `required = false` so older test contexts still wire.
    @Autowired(required = false) TradeProtectionService tradeProtectionService

    /** Bot-escrow custody (data-consistency audit). When escrow is enabled the
     *  seller's real Steam asset is held by the bot (IN_CUSTODY) from list-time
     *  until it's either delivered to a buyer or returned to the seller. Every
     *  unhappy-path trade exit (cancel / stale-seller / banned-seller
     *  auto-cancel) must release that custody back to the seller, else the
     *  physical item is stranded in the bot forever. `required = false` so unit
     *  specs and the escrow-disabled (dev/CI) path still wire. */
    @Autowired(required = false) com.sboxmarket.service.SteamEscrowService steamEscrowService
    /** Lazy: SellService depends on TradeService. Only asked which relist
     *  path a cancelled item takes, for the seller's cancel copy. */
    @Autowired(required = false) @org.springframework.context.annotation.Lazy SellService sellService

    /** Cap on in-trade messages per sender per 10 min. Anti-spam — a
     *  compromised account trying to DM every counterparty will trip this
     *  long before the chat becomes unusable for legitimate users. */
    private static final int MESSAGE_RATE_PER_10MIN = 30

    // ── Queries ──────────────────────────────────────────────────────

    Trade get(Long id) {
        tradeRepository.findById(id).orElseThrow { new NotFoundException("Trade", id) }
    }

    // ── Trade chat (counterparty thread) ───────────────────────────

    /**
     * Post a message in the trade's private chat thread. Only the buyer
     * and seller on the parent trade can post; admins can read via
     * listMessages but not post (they have their own support channels).
     * 2000-char cap, HTML sanitised. Rate-limited to 30/10min per user.
     */
    @Transactional
    com.sboxmarket.model.TradeMessage postMessage(Long tradeId, Long senderUserId, String body) {
        banGuard.assertNotBanned(senderUserId)
        if (tradeMessageRepository == null) {
            throw new BadRequestException('CHAT_UNAVAILABLE', 'Trade chat is temporarily unavailable')
        }
        def trade = get(tradeId)
        if (trade.buyerUserId != senderUserId && trade.sellerUserId != senderUserId) {
            throw new ForbiddenException('Only trade participants can post messages')
        }
        if (trade.state in ['VERIFIED','CANCELLED']) {
            throw new BadRequestException('TRADE_CLOSED',
                "Can't post to a ${trade.state.toLowerCase()} trade")
        }
        def cleanBody = textSanitizer.clean(body, 2000)
        if (cleanBody == null || cleanBody.trim().isEmpty()) {
            throw new BadRequestException('EMPTY_MESSAGE', 'Message body is required')
        }
        def since = System.currentTimeMillis() - 10 * 60_000L
        long recent = tradeMessageRepository.countBySenderUserIdAndCreatedAtGreaterThan(senderUserId, since)
        if (recent >= MESSAGE_RATE_PER_10MIN) {
            throw new BadRequestException('CHAT_RATE_LIMITED',
                "You've posted too many messages. Slow down.")
        }
        def msg = new com.sboxmarket.model.TradeMessage(
            tradeId:      tradeId,
            senderUserId: senderUserId,
            body:         cleanBody,
            createdAt:    System.currentTimeMillis()
        )
        tradeMessageRepository.save(msg)

        // Notify the counterparty. Use the trade's itemName as preview so
        // they know which trade the message is about when they see the bell.
        def counterpartyId = (trade.buyerUserId == senderUserId) ? trade.sellerUserId : trade.buyerUserId
        if (counterpartyId != null) {
            try {
                def preview = cleanBody.length() > 80 ? TextSanitizer.cap(cleanBody, 77) + '…' : cleanBody
                // Deep-link includes the tradeId so the Profile Trades tab can
                // auto-open the chat panel for this specific trade. Without
                // this a user with N pending trades lands on the tab and has
                // to click the chat toggle to find which row pinged them.
                notificationService?.push(counterpartyId, 'TRADE_MESSAGE',
                    "New message on trade #${tradeId}",
                    preview, tradeId, "/profile?tab=trades&openChat=${tradeId}".toString())
            } catch (Exception e) {
                log.warn("Trade-message notification failed for user ${counterpartyId}: ${e.message}")
            }
        }
        msg
    }

    /**
     * Full message thread for a trade. Only participants and admins can
     * see it — buyer-seller messaging is private by design.
     */
    @Transactional
    List<com.sboxmarket.model.TradeMessage> listMessages(Long tradeId, Long viewerUserId, boolean seen = true) {
        if (tradeMessageRepository == null) return []
        def trade = get(tradeId)
        boolean isParticipant = trade.buyerUserId == viewerUserId || trade.sellerUserId == viewerUserId
        boolean isAdmin = adminAuthorization?.isAdmin(viewerUserId) ?: false
        if (!isParticipant && !isAdmin) {
            throw new ForbiddenException('Only trade participants can read this thread')
        }
        // Mark every unread message NOT sent by the viewer as read
        // (V37 / batch 280) — drives the "✓✓ read" indicator the
        // sender will see on their own messages next time their thread
        // re-fetches. A non-participant admin reading for forensics does
        // NOT mark as read, so the original unread state survives; an admin
        // who is the buyer or seller is just a participant here. Best-
        // effort: failure here doesn't block the thread fetch. `seen` is
        // false for a script's API key: nobody has looked at the thread.
        if (isParticipant && seen) {
            try {
                tradeMessageRepository.markIncomingRead(tradeId, viewerUserId,
                    System.currentTimeMillis())
            } catch (Exception e) {
                log.warn("markIncomingRead failed for trade ${tradeId} viewer ${viewerUserId}: ${e.message}")
            }
            // Reading the thread also clears its bell entries, so one chat
            // message isn't left unread in two places.
            try {
                notificationService?.markReadForRef(viewerUserId, 'TRADE_MESSAGE', tradeId)
            } catch (Exception e) {
                log.warn("TRADE_MESSAGE bell clear failed for trade ${tradeId} viewer ${viewerUserId}: ${e.message}")
            }
        }
        // Batch 1028 — cap the thread at the most-recent 200 messages.
        // Chat-thread size is unbounded in principle (escrow lasts up
        // to 8 days, could see dozens of back-and-forth messages per
        // trade), but the UI panel only needs the tail. Pull DESC,
        // reverse to ASC so the chat renderer (oldest → newest) keeps
        // its existing ordering. Older history still sits in the DB
        // for staff forensics via the unbounded findByTrade.
        def recent = tradeMessageRepository.findByTradeRecent(tradeId,
            org.springframework.data.domain.PageRequest.of(0, TRADE_MESSAGES_CAP))
        recent.reverse()
    }

    /** Display cap on per-trade chat thread fetch. 200 messages covers
     *  even the longest escrow negotiation; older messages remain in
     *  the DB for staff / audit access. */
    static final int TRADE_MESSAGES_CAP = 200

    /**
     * Soft-redact a trade-chat message (V41 / batch 349). Staff-only.
     * The row stays in the DB but `body` is cleared and `redactedAt`
     * is stamped so consumers render a placeholder in its place. This
     * preserves chat continuity (vs the previous hard-delete which
     * left silent gaps) and makes "did staff intervene here?"
     * answerable from a simple DB query without trawling audit logs.
     *
     * Idempotent — re-redacting an already-redacted message is a
     * no-op (the second audit entry still writes, so staff have a
     * record of the repeat action, but the row itself doesn't change).
     */
    @Transactional
    void deleteMessage(Long adminUserId, Long messageId) {
        adminAuthorization?.requireAdmin(adminUserId)
        if (tradeMessageRepository == null) return
        def msg = tradeMessageRepository.findById(messageId)
            .orElseThrow { new NotFoundException('TradeMessage', messageId) }
        if (msg.redactedAt == null) {
            String oldBody = msg.body ?: ''
            msg.body = ''
            msg.redactedAt = System.currentTimeMillis()
            tradeMessageRepository.save(msg)
            // The counterparty's bell row carries the same text as its
            // preview; scrub it too or a redacted phishing link stays live.
            try {
                def trade = tradeRepository.findById(msg.tradeId).orElse(null)
                Long recipient = trade == null ? null
                    : (trade.buyerUserId == msg.senderUserId ? trade.sellerUserId : trade.buyerUserId)
                String preview = oldBody.length() > 80 ? TextSanitizer.cap(oldBody, 77) + '…' : oldBody
                notificationService?.replaceBodyForRef(recipient, 'TRADE_MESSAGE', msg.tradeId,
                    preview, 'Message removed by moderators')
            } catch (Exception e) {
                log.warn("Redaction bell scrub failed for message ${messageId}: ${e.message}")
            }
        }
        auditService?.log(AuditService.TRADE_MESSAGE_DELETED, adminUserId, msg.senderUserId, msg.id,
            "Redacted message in trade ${msg.tradeId}")
        log.warn("Admin ${adminUserId} redacted trade message ${messageId} in trade ${msg.tradeId}")
    }

    List<Trade> listForUser(Long userId) {
        // Pagination cap (bug class #9). Previously this called
        // `findByParticipant` UNBOUNDED — a power-user with thousands
        // of historical trades would force the server to serialise the
        // entire history on every call, blowing memory + latency on
        // the JSON marshal step. The sibling `listForUserWithCounterparty`
        // already caps via `findByParticipantPaged` + TRADE_LIST_CAP=200;
        // this method is the public Trade-entity entry point on the
        // service and was the matching outlier. Older trades remain
        // queryable by id via /api/trades/{id}.
        tradeRepository.findByParticipantPaged(userId,
            org.springframework.data.domain.PageRequest.of(0, TRADE_LIST_CAP))
    }

    /**
     * Enriched trade-list payload. Each row is the Trade entity fields plus
     * the counterparty's Steam trade URL and display name. Lets the Profile
     * → Trades tab show "Send Steam offer to @SellerX · copy URL" without
     * the frontend having to fan out one /api/auth lookup per row.
     *
     * Only the counterparty's URL is attached — the viewer's own URL is
     * already in their profile payload. Rows whose counterparty doesn't
     * have a URL set carry null fields.
     */
    /** Display cap on the Profile → Trades tab. A power-user with
     *  thousands of historical trades otherwise forces the server to
     *  serialise them all, with per-row counterparty + unread-chat
     *  + last-message joins, on every tab open. Older rows stay
     *  queryable by id via /api/trades/{id}. */
    static final int TRADE_LIST_CAP = 200

    /** True row count across the user's trades — feeds the
     *  `X-Total-Count` header on `/api/trades`. Null-safe. */
    long countForUser(Long userId) {
        if (userId == null) return 0L
        tradeRepository.countByParticipant(userId)
    }

    List<Map> listForUserWithCounterparty(Long userId) {
        def trades = tradeRepository.findByParticipantPaged(userId,
            org.springframework.data.domain.PageRequest.of(0, TRADE_LIST_CAP))
        if (trades.isEmpty() || steamUserRepository == null) {
            return trades.collect { tradeToMap(it, null, null, null, null, null, 0L) }
        }
        def ids = trades.collect { t -> t.buyerUserId == userId ? t.sellerUserId : t.buyerUserId }
            .findAll { it != null }.unique()
        def users = ids.isEmpty() ? []
            : steamUserRepository.findAllById(ids)
        def byId = users.collectEntries { [(it.id): it] }
        // Bulk per-trade unread chat-message count for the viewing user
        // (V37 / batch 281). One query, one map back. Skipped when the
        // tradeMessageRepository isn't wired (older test contexts).
        Map<Long, Long> unreadCounts = [:]
        Map<Long, com.sboxmarket.model.TradeMessage> lastMessages = [:]
        if (tradeMessageRepository != null) {
            def tradeIds = trades.collect { it.id }.findAll { it != null }
            if (!tradeIds.isEmpty()) {
                try {
                    tradeMessageRepository.countUnreadBulk(tradeIds, userId).each { row ->
                        unreadCounts[row[0] as Long] = (row[1] ?: 0L) as Long
                    }
                } catch (Exception e) {
                    log.warn("countUnreadBulk failed for user ${userId}: ${e.message}")
                }
                // Last-message preview per trade (batch 283). Lets the
                // collapsed trade row show "buyer: did you ship?" inline
                // so the user knows the chat content without opening it.
                try {
                    tradeMessageRepository.findNewestPerTrade(tradeIds).each { msg ->
                        lastMessages[msg.tradeId] = msg
                    }
                } catch (Exception e) {
                    log.warn("findNewestPerTrade failed for user ${userId}: ${e.message}")
                }
            }
        }
        // Item-thumb decoration — bulk findAllById over the unique item
        // ids referenced in this user's trades, then index by id. One
        // round-trip vs N (or zero, if itemRepository isn't wired in
        // legacy test contexts). Mirrors the LoadoutService.getWithSlots
        // pattern (commit 9fab32f). Legacy trades whose itemId no longer
        // resolves fall through to null and the frontend renders the
        // generic gift-box icon.
        Map<Long, Map> itemDecorById = [:]
        if (itemRepository != null) {
            def itemIds = trades*.itemId.findAll { it != null }.unique()
            if (!itemIds.isEmpty()) {
                try {
                    itemRepository.findAllById(itemIds).each { it ->
                        itemDecorById[it.id] = [imageUrl: it.imageUrl, accentColor: it.accentColor]
                    }
                } catch (Exception e) {
                    log.warn("Trade item-thumb lookup failed for user ${userId}: ${e.message}")
                }
            }
        }
        // Counterparty review summaries (batch 402). One bulk GROUP BY
        // query across every unique counterparty id, instead of N
        // single-row aggregates inside a loop. Even at <10 unique
        // counterparties the round-trip savings are worth it on a
        // tab-open hot path. Review service is optional in test contexts.
        Map<Long, Map> ratingByUser = [:]
        if (reviewService != null && !ids.isEmpty()) {
            try {
                ratingByUser = reviewService.summariesForUsers(ids) ?: [:]
            } catch (Exception e) {
                log.warn("Counterparty rating bulk lookup failed: ${e.message}")
            }
        }
        // Bot-delivered sales. The Trades tab already swaps the manual
        // "send the Steam offer / Mark Sent" steps for a "delivering
        // automatically" banner when a row carries botManaged, but nothing
        // ever set it, so with the bot live a seller was told to hand-send an
        // item the bot was holding. One bulk custody lookup; the latest offer
        // state is read only for the few bot trades still in flight.
        Set<Long> botListings = steamEscrowService == null ? ([] as Set<Long>)
            : steamEscrowService.botDeliveredListingIds(trades*.listingId.findAll { it != null })
        def openers = disputeOpeners(auditLogRepository, trades)
        trades.collect { t ->
            def cpId = t.buyerUserId == userId ? t.sellerUserId : t.buyerUserId
            def cp = cpId == null ? null : byId[cpId]
            def cpRating = cpId == null ? null : ratingByUser[cpId]
            def itemDecor = t.itemId == null ? null : itemDecorById[t.itemId]
            def row = tradeToMap(t, cp?.tradeUrl, cp?.displayName, cp?.steamId64, cp?.avatarUrl,
                cpRating,
                unreadCounts[t.id] ?: 0L, lastMessages[t.id], itemDecor, userId)
            if (t.listingId != null && botListings.contains(t.listingId)) {
                row.botManaged = true
                row.botDeliveryState = t.state in ['PENDING_SELLER_SEND', 'PENDING_BUYER_CONFIRM', 'DISPUTED']
                    ? latestBotOfferState(t) : null
            }
            if (t.state == 'DISPUTED') {
                row.disputedBy = openers[t.id]
                row.protectionStatus = tradeProtectionService?.findForTrade(t.id)?.status
            }
            row
        }
    }

    /** Trade id to BUYER or SELLER for the disputed trades one of them opened.
     *  The trade row does not say who did, its audit row does; a hold placed by
     *  staff or a sweep has another summary and no entry here. */
    static Map<Long, String> disputeOpeners(com.sboxmarket.repository.AuditLogRepository audit, List<Trade> trades) {
        def disputed = trades.findAll { it.state == 'DISPUTED' }.collectEntries { [(it.id): it] }
        if (disputed.isEmpty() || audit == null) return [:]
        Map<Long, String> by = [:]
        (audit.byEventAndResources(AuditService.TRADE_DISPUTED, disputed.keySet()) ?: [])
            .findAll { it.summary?.startsWith('Disputed: ') }.each {
                def t = disputed[it.resourceId]
                by[it.resourceId] = it.actorUserId == t.buyerUserId ? 'BUYER' : it.actorUserId == t.sellerUserId ? 'SELLER' : null
            }
        by
    }

    /** Latest Steam offer state the bot recorded for this trade (sent,
     *  active, accepted, declined, ...), or null before the first offer. */
    private String latestBotOfferState(Trade t) {
        try {
            if (steamDeliveryAttemptRepository == null) return null
            def rows = steamDeliveryAttemptRepository.findLatestWithOffer(
                    t.id, org.springframework.data.domain.PageRequest.of(0, 1))
            return rows ? rows.get(0)?.offerState : null
        } catch (Exception e) {
            log.warn("Trade #{}: delivery log unreadable ({}) for the trades list", t?.id, e.message)
            return null
        }
    }

    private Map tradeToMap(Trade t, String counterpartyTradeUrl, String counterpartyName,
                           String counterpartySteamId = null,
                           String counterpartyAvatarUrl = null,
                           Map counterpartyRatingSummary = null,
                           long unreadCount = 0L,
                           com.sboxmarket.model.TradeMessage lastMessage = null,
                           Map itemDecor = null,
                           Long viewerUserId = null) {
        // Truncated last-message preview — collapsed-row inline preview
        // (batch 283). 80-char cap matches the TRADE_MESSAGE notification
        // body so a notification + the inline preview read identically.
        Map preview = null
        if (lastMessage != null) {
            // A redacted message has an empty body; say so rather than show "them: ".
            def body = lastMessage.redactedAt != null ? 'Message removed by moderators' : (lastMessage.body ?: '')
            // `fromMe` reflects "was this message sent by the viewer of
            // the list?". The old expression collapsed to a tautology
            // (`senderUserId == (buyerUserId == senderUserId ? buyerUserId
            // : sellerUserId)`) that always evaluated `true` regardless of
            // who actually sent the message, because the viewer's id was
            // never threaded through. Compare directly against the viewer
            // now; null `viewerUserId` (legacy single-arg callers) falls
            // back to `false` so callers without viewer context don't
            // falsely claim ownership.
            preview = [
                body:         body.length() > 80 ? TextSanitizer.cap(body, 77) + '…' : body,
                senderUserId: lastMessage.senderUserId,
                createdAt:    lastMessage.createdAt,
                fromMe:       viewerUserId != null && lastMessage.senderUserId == viewerUserId
            ]
        }
        [
            id:             t.id,
            listingId:      t.listingId,
            itemId:         t.itemId,
            itemName:       t.itemName,
            buyerUserId:    t.buyerUserId,
            sellerUserId:   t.sellerUserId,
            price:          t.price,
            feeAmount:      t.feeAmount,
            state:          t.state,
            note:           t.note,
            // Who ended a cancelled trade (BUYER / SELLER / STAFF /
            // SELLER_TIMEOUT / SELLER_BANNED; null on older rows). Lets the
            // row say "cancelled by the seller · refunded" instead of a bare
            // "Trade cancelled" both parties have to interpret.
            cancelledBy:    t.cancelledBy,
            createdAt:      t.createdAt,
            updatedAt:      t.updatedAt,
            settledAt:      t.settledAt,
            // Seller "mark sent" timestamp (batch 550). Surfaced on the
            // /profile?tab=trades row so the buyer sees "📨 sent 2h ago"
            // at a glance and knows the Steam trade offer is live.
            sentAt:         t.sentAt,
            // Seller-provided Steam trade-offer URL (batch 773). Lets
            // the buyer jump directly to the offer from the Trades tab.
            // Null when the seller skipped the field or on legacy rows.
            tradeOfferUrl:  t.tradeOfferUrl,
            // Pre-computed deadline for the current state so the Profile →
            // Trades tab can render an "Expires in Xh" chip without having
            // to know the server-side timeout config. Null once the trade
            // settles. Seller-pending states expire on seller silence;
            // buyer-confirm expires on auto-release to seller.
            expiresAt:      computeExpiresAt(t),
            // Bulk-counted unread chat messages from the counterparty
            // (V37 / batch 281). Drives the "💬 N" chip on the trade row.
            unreadCount:    unreadCount,
            // Last-message preview (batch 283) — null when the trade
            // has no chat history yet. Frontend renders inline when
            // chat panel is closed.
            lastMessage:    preview,
            // Only while there is something to send: a buyer who bought and
            // cancelled kept the seller's private trade link for good.
            counterpartyTradeUrl: (t.state in ['VERIFIED', 'CANCELLED'] ||
                (t.state == 'PENDING_SELLER_ACCEPT' && viewerUserId != null && viewerUserId == t.buyerUserId))
                ? null : counterpartyTradeUrl,
            counterpartyName:     counterpartyName,
            // Direct link to the counterparty's public Steam profile
            // (batch 399). Sellers use this to sanity-check the account
            // before sending a Steam trade offer — a fresh account with
            // no games/friends is a red flag. Null when the counterparty
            // is the system / no Steam id resolved.
            //
            // .toString() is load-bearing: this value drops into an UNTYPED
            // Map slot, so the GString is NOT coerced to String the way a
            // String-typed field/return would be. Without it Jackson
            // serialises the GStringImpl itself — {values,strings,bytes,…} —
            // and the client set href to that object, rendering the literal
            // "[object Object]" on the trade-safety "verify ↗" / profile
            // links (every trade). A dead verify link on the exact surface
            // that tells sellers to vet the counterparty before sending.
            counterpartySteamProfileUrl: counterpartySteamId
                ? "https://steamcommunity.com/profiles/${counterpartySteamId}".toString()
                : null,
            // Counterparty avatar URL (batch 400). Lets the trade row
            // render a thumbnail-style identity chip next to the name so
            // buyers + sellers instantly recognise who they're dealing
            // with in a list of multiple trades. Null for system trades.
            counterpartyAvatarUrl: counterpartyAvatarUrl,
            // Item thumbnail + accent — bulk-decorated above. Frontend
            // renders a 44px contain-fit thumbnail next to the item
            // name on each trade row; null falls back to the generic
            // gift-box MaterialIcon ('inventory_2'). Both fields are
            // null on legacy trades whose itemId no longer resolves
            // in the catalogue.
            itemImageUrl:    itemDecor?.imageUrl,
            itemAccentColor: itemDecor?.accentColor,
            // Counterparty review stats (batch 402). Trust signal shown
            // inline next to the identity chip — a seller about to send
            // a $500 skin to a 2★ / 1-review buyer can choose to dispute
            // or cancel instead. Null when reviewService isn't wired or
            // the counterparty has no reviews yet.
            counterpartyRating: counterpartyRatingSummary?.average,
            counterpartyReviewCount: counterpartyRatingSummary?.count
        ]
    }

    /** Absolute epoch-ms at which the current state auto-resolves (cancel or
     *  release). Null for settled + disputed trades — disputes pause every
     *  timer until staff acts. */
    private Long computeExpiresAt(Trade t) {
        if (t == null || t.updatedAt == null) return null
        switch (t.state) {
            case 'PENDING_SELLER_ACCEPT':
            case 'PENDING_SELLER_SEND':
                // From the purchase, same clock as findStaleSellerPending:
                // accepting does not buy the seller another full window.
                return sellerDeadline(t)
            case 'PENDING_BUYER_CONFIRM':
                return t.updatedAt + (autoReleaseDays * 24L * 60L * 60L * 1000L)
            default:
                return null
        }
    }

    /** When findStaleSellerPending starts cancelling and refunding this trade. */
    private Long sellerDeadline(Trade t) {
        Long from = t.createdAt ?: t.updatedAt
        from == null ? null : from + (sellerResponseDays * 24L * 60L * 60L * 1000L)
    }

    /**
     * Past the deadline the trade belongs to sweepStaleSellerResponse, which
     * runs only every 30 minutes. An Accept or Mark Sent in that gap used to
     * take a late trade out of the sweep's reach, so the buyer was not
     * refunded. Only refuses: the refund stays the sweep's, so it is paid once.
     * Not for the bot's own sellerMarkSent, whose Steam offer is already out.
     */
    private void requireBeforeSellerDeadline(Trade t) {
        Long deadline = sellerDeadline(t)
        if (deadline == null || System.currentTimeMillis() < deadline) return
        String days = "${sellerResponseDays} ${sellerResponseDays == 1 ? 'day' : 'days'}"
        throw new BadRequestException('TRADE_SEND_EXPIRED',
            "The ${days} to send this item ran out, so the sale is being cancelled and the buyer refunded. " +
            "If you sent a Steam offer, cancel it there. If the buyer already has the item, open a dispute now.")
    }

    Trade findForListing(Long listingId) {
        tradeRepository.findByListingId(listingId)
    }

    // ── Open ─────────────────────────────────────────────────────────

    @Transactional
    Trade open(Long listingId, Long itemId, String itemName,
               Long buyerUserId, Long buyerWalletId,
               Long sellerUserId, Long sellerWalletId,
               BigDecimal price) {
        banGuard.assertNotBanned(buyerUserId)
        require(price != null && price > BigDecimal.ZERO, "Trade price must be positive")
        require(price <= new BigDecimal("100000"), "Trade price exceeds maximum (\$100,000)")
        // When the bot already holds the seller's item (IN_CUSTODY) the seller
        // committed to the sale at deposit time, and there is nothing left for
        // them to accept or send: the bot delivers. Opening at SELLER_ACCEPT
        // instead parked every bot-held sale until the seller happened to click
        // Accept, and auto-cancelled it at the 3-day mark if they never did.
        boolean botHeld = sellerUserId != null && listingId != null &&
                steamEscrowService != null && steamEscrowService.heldAssetIdForListing(listingId) != null
        def trade = new Trade(
            listingId:      listingId,
            itemId:         itemId,
            itemName:       itemName,
            buyerUserId:    buyerUserId,
            buyerWalletId:  buyerWalletId,
            sellerUserId:   sellerUserId,
            sellerWalletId: sellerWalletId,
            price:          price,
            feeAmount:      (price * FEE_RATE).setScale(2, BigDecimal.ROUND_HALF_UP),
            state:          sellerUserId == null ? 'PENDING_BUYER_CONFIRM'
                            : (botHeld ? 'PENDING_SELLER_SEND' : 'PENDING_SELLER_ACCEPT')
        )
        // Keep the saved row: Trade's @Version starts at 0, so Spring Data
        // treats it as existing and merges into a copy. The `trade` built
        // above never got its id, so both bells below carried a null refId
        // (no highlighted row on the Trades tab) and the new-sale email
        // dropped its "(trade #N)".
        def savedTrade = tradeRepository.save(trade)
        if (savedTrade != null) trade = savedTrade

        // Notification bodies enriched with counterparty name + price
        // (batch 421). Previously the buyer just saw "Waiting for seller
        // to accept" with no info on how much they paid or who the
        // seller is; the seller saw "Accept the trade" with no buyer
        // name or sale amount. Both names + prices come from the same
        // SteamUser repo lookup the listing-card row already does.
        // Null-guarded so a test using a mocked repository (Spock returns
        // null from unstubbed findById) doesn't NPE.
        def buyerOpt  = (steamUserRepository != null) ? steamUserRepository.findById(buyerUserId) : null
        def sellerOpt = (sellerUserId != null && steamUserRepository != null)
                ? steamUserRepository.findById(sellerUserId) : null
        def buyer  = (buyerOpt  != null) ? buyerOpt.orElse(null)  : null
        def seller = (sellerOpt != null) ? sellerOpt.orElse(null) : null
        def buyerName  = buyer?.displayName  ?: 'a buyer'
        def sellerName = seller?.displayName ?: 'the seller'
        def priceStr   = "${MoneyText.usd(price)}"
        // Batch 631: safePush — a bell failure must not roll back the
        // escrow + money-held step. Both sides get the bell via safePush.
        // A caller (offer accept, buy-order fill, auction close) may hand in
        // its own title / lead sentence so each side gets ONE bell for the
        // action: this one, which carries the trade id and the amount.
        def buyerBell = notificationService != null ? NotificationService.claimActionBell(buyerUserId, price) : null
        notificationService?.safePush(buyerUserId, 'TRADE_OPENED',
            (buyerBell?.title ?: "Escrow opened · ${itemName}") as String,
            NotificationService.joinActionBody(buyerBell, (botHeld
                ? "${priceStr} held in escrow. Our bot is sending you the Steam offer."
                : sellerUserId != null
                ? "${priceStr} held in escrow. ${sellerName} has ${sellerResponseDays} days to send the Steam offer, and is paid once you confirm you have the item."
                : "${priceStr} held in escrow until the trade settles.") as String),
            trade.id, '/profile?tab=trades')
        if (sellerUserId != null) {
            pushSaleBell(trade, buyerName, botHeld)
            // New-sale email (batch 564). The in-app bell push is great for
            // users actively on the site, but most sellers aren't in-app
            // when a sale lands — they check email. A single transactional
            // email when a sale opens closes the "seller never saw it →
            // auto-cancel at day 3" loop. Gated on verified email +
            // global notification preference + per-bucket TRADES mute, so
            // an engaged seller who opted out stays quiet. Silent-fail so
            // an SMTP hiccup never rolls back the trade open.
            try {
                if (emailService != null && emailService.canSendTo(seller, 'TRADES')) {
                    String note = NotificationService.actionMailNote(sellerUserId)
                    if (note) {
                        emailService.sendTradeOpened(seller.email, seller.displayName,
                            itemName, buyerName, price, trade.id, sellerResponseDays, botHeld, note)
                    } else if (botHeld) {
                        emailService.sendTradeOpened(seller.email, seller.displayName,
                            itemName, buyerName, price, trade.id, sellerResponseDays, true)
                    } else {
                        emailService.sendTradeOpened(seller.email, seller.displayName,
                            itemName, buyerName, price, trade.id, sellerResponseDays)
                    }
                }
            } catch (Exception e) {
                log.warn("Trade-opened email failed for seller ${sellerUserId}: ${e.message}")
            }
        }
        trade
    }

    private void pushSaleBell(Trade t, String buyerName, boolean botHeld) {
        def sellerBell = notificationService != null ? NotificationService.claimActionBell(t.sellerUserId) : null
        String priceStr = MoneyText.usd(t.price)
        String netStr = MoneyText.usd(t.price - t.feeAmount)
        notificationService?.safePush(t.sellerUserId, 'TRADE_REQUESTED',
            (sellerBell?.title ?: "New sale · ${t.itemName}") as String,
            NotificationService.joinActionBody(sellerBell, (botHeld
                ? "${buyerName} bought it for ${priceStr}. Our bot holds your item and is delivering it; you're paid ${netStr} after the fee when the buyer accepts."
                : "${buyerName} bought it for ${priceStr}. Accept and send the Steam offer within ${sellerResponseDays} days. You're paid ${netStr} after the fee when the buyer confirms, or automatically ${autoReleaseDays} days after you mark it sent.") as String),
            t.id, '/profile?tab=trades')
    }

    private static final List<String> SALE_BELLS = ['TRADE_REQUESTED', 'TRADE_OPENED']

    /** The seller's sale bell for a purchase that is in the database but whose
     *  commit never answered: the bell waited for that answer and was dropped. */
    void ringSaleAgain(Long listingId) {
        def t = tradeRepository.findByListingId(listingId)
        if (t?.sellerUserId == null) return
        // Both sides are told here and by the caller, not by the sweep as well.
        // Only the sale's own bells: the trade may have moved on meanwhile, and
        // whoever cancelled or accepted it still has to ring theirs.
        owedWork?.forgetBells(t.id, SALE_BELLS)
        def buyer = steamUserRepository?.findById(t.buyerUserId)?.orElse(null)
        pushSaleBell(t, buyer?.displayName ?: 'a buyer', t.state == 'PENDING_SELLER_SEND')
    }

    // ── Transitions ──────────────────────────────────────────────────

    @Transactional
    Trade sellerAccept(Long sellerUserId, Long tradeId) {
        banGuard.assertNotBanned(sellerUserId)
        def t = getLocked(tradeId)
        requireParticipant(t, sellerUserId, 'seller')
        require(t.state == 'PENDING_SELLER_ACCEPT', wrongState(t))
        requireBeforeSellerDeadline(t)
        transitionTo(t, 'PENDING_SELLER_SEND')
        notificationService?.safePush(t.buyerUserId, 'TRADE_ACCEPTED',
            "Seller accepted ${t.itemName}",
            "The seller now has to send the Steam trade offer. If it isn't sent within ${sellerResponseDays} days of your purchase, the trade cancels and ${MoneyText.usd(t.price)} goes back to your wallet.".toString(),
            t.id, '/profile?tab=trades')
        watchStep(t)
        com.sboxmarket.config.SaleWatch.answerWith(t,
            'We could not confirm this, so the sale may already be accepted. Check Trades before you try again.')
        t
    }

    /** The seller's own "I sent it" click (POST /api/trades/{id}/sent).
     *  Refused while the bot holds the item: on those trades the bot sends
     *  the offer itself (SteamDeliveryService calls sellerMarkSent directly).
     *  A seller who clicked first would move the trade to
     *  PENDING_BUYER_CONFIRM with no bot offer behind it, the delivery poll
     *  would skip it, and the auto-release sweep would pay the seller at
     *  day 8 while the item sat undelivered in the bot. */
    @Transactional
    Trade sellerMarkSentByHand(Long sellerUserId, Long tradeId, String tradeOfferUrl = null) {
        def t = getLocked(tradeId)
        requireParticipant(t, sellerUserId, 'seller')
        if (t.listingId != null && steamEscrowService?.heldAssetIdForListing(t.listingId) != null) {
            throw new BadRequestException("TRADE_BOT_DELIVERS",
                "SkinBox's trade bot is holding this item and will send the Steam offer itself. Nothing to send by hand.")
        }
        if (t.state == 'PENDING_SELLER_SEND') requireBeforeSellerDeadline(t)
        t = sellerMarkSent(sellerUserId, tradeId, tradeOfferUrl)
        watchStep(t)
        com.sboxmarket.config.SaleWatch.answerWith(t,
            'We could not confirm this, so the item may already be marked as sent. Check Trades before you try again.')
        t
    }

    @Transactional
    Trade sellerMarkSent(Long sellerUserId, Long tradeId, String tradeOfferUrl = null) {
        banGuard.assertNotBanned(sellerUserId)
        def t = getLocked(tradeId)
        requireParticipant(t, sellerUserId, 'seller')
        require(t.state == 'PENDING_SELLER_SEND', wrongState(t))
        // Stamp the ship-time before the state flip (batch 550). Powers the
        // "Typically ships in ~N hours" stall metric — measured from trade
        // creation to this seller click. Set once and kept across future
        // state transitions so the metric stays honest even if the trade
        // later bounces through DISPUTED / CANCELLED.
        if (t.sentAt == null) t.sentAt = System.currentTimeMillis()
        // Batch 773 — optional Steam trade-offer URL. Gives the buyer a
        // one-click link to the Steam offer from their Trades tab and
        // gives staff a concrete reference when triaging a dispute.
        // Validated to be a real `https://steamcommunity.com/tradeoffer/...`
        // URL. Empty string / null skips (optional field); non-empty but
        // malformed raises BadRequest so the UI can surface the error
        // instead of silently dropping what the seller thought was a
        // valid link (batch 860). Prior behaviour was to silently drop —
        // sellers had no signal their URL was invalid until a buyer
        // opened a dispute asking where the offer was.
        if (tradeOfferUrl != null) {
            def clean = tradeOfferUrl.trim()
            if (clean.length() > 0) {
                if (clean.length() > 200) {
                    throw new BadRequestException("TRADE_OFFER_URL_TOO_LONG",
                        "Steam trade offer URL must be 200 characters or fewer.")
                }
                if (!clean.matches("^https://steamcommunity\\.com/tradeoffer/[A-Za-z0-9_?&=/\\-]+\$")) {
                    throw new BadRequestException("TRADE_OFFER_URL_INVALID",
                        "Trade offer URL must start with https://steamcommunity.com/tradeoffer/… — copy the full link from Steam.")
                }
                t.tradeOfferUrl = clean
            }
        }
        // On a bot-delivered sale the offer comes from SkinBox's bot, and
        // SteamDeliveryService tells the buyer so itself. The seller-sent bell
        // and email below would add a second notice telling them to accept an
        // offer "from" the seller and to click Confirm Receipt by hand.
        boolean botDelivered = t.listingId != null && steamEscrowService != null &&
                steamEscrowService.botDeliveredListingIds([t.listingId]).contains(t.listingId)
        transitionTo(t, 'PENDING_BUYER_CONFIRM')
        if (botDelivered) return t
        notificationService?.safePush(t.buyerUserId, 'TRADE_SENT',
            "Steam trade offer sent · ${t.itemName}",
            // The deadline too: silence pays the seller, and only the email said so.
            "Accept the offer in Steam, then click Confirm Receipt. If you do nothing, ${MoneyText.usd(t.price)} goes to the seller automatically after ${autoReleaseDays} days, so open a dispute before then if something is wrong.".toString(),
            t.id, '/profile?tab=trades')
        // Trade-sent email to the buyer (batch 565). Pairs with the new
        // TRADE_OPENED email (batch 564) so the full "sale → shipped →
        // confirmed" loop has an email touchpoint at each stage. Same
        // verified-email + opt-in + bucket-mute gating as the rest of
        // the trade email path. Silent-fail on any error.
        try {
            if (emailService != null && steamUserRepository != null && t.buyerUserId != null) {
                def buyer = steamUserRepository.findById(t.buyerUserId).orElse(null)
                def seller = t.sellerUserId != null
                    ? steamUserRepository.findById(t.sellerUserId).orElse(null)
                    : null
                if (emailService.canSendTo(buyer, 'TRADES')) {
                    emailService.sendTradeSent(buyer.email, buyer.displayName,
                        t.itemName, seller?.displayName, t.id)
                }
            }
        } catch (Exception e) {
            log.warn("Trade-sent email failed for buyer ${t.buyerUserId}: ${e.message}")
        }
        t
    }

    @Transactional
    Trade buyerConfirm(Long buyerUserId, Long tradeId) {
        banGuard.assertNotBanned(buyerUserId)
        def t = getLocked(tradeId)
        requireParticipant(t, buyerUserId, 'buyer')
        require(t.state == 'PENDING_BUYER_CONFIRM', wrongState(t))
        // A bot-delivered trade whose latest Steam offer ended without
        // delivery (declined, expired, canceled, ...) never reached the
        // buyer. Confirming it would pay the seller for an item the buyer
        // does not have.
        String offerState = latestBotOfferState(t)?.toLowerCase()
        if (offerState != null && SteamBotResult.TERMINAL_FAILURE_STATES.contains(offerState)) {
            throw new BadRequestException('BOT_OFFER_NOT_DELIVERED',
                "The Steam trade offer for this item was ${offerState}, so the item was not delivered. " +
                "Receipt cannot be confirmed for this trade.")
        }
        // The bot's offer is still open (sent, not yet accepted in Steam).
        // Confirming now would pay the seller before the item has moved, and
        // a later decline would leave the buyer with nothing. Bot trades are
        // confirmed automatically the moment Steam reports the offer accepted.
        if (offerState != null && offerState != 'accepted') {
            throw new BadRequestException('BOT_OFFER_NOT_ACCEPTED_YET',
                "Accept the Steam trade offer for this item first. " +
                "Receipt is confirmed automatically once Steam reports it accepted.")
        }
        // The moment the item is known to have arrived; release() saves it.
        t.deliveredAt = System.currentTimeMillis()
        release(t)
        com.sboxmarket.config.SaleWatch.answerWith(t,
            'We could not confirm this, so the seller may already have been paid. Check Trades before you try again.')
        t
    }

    /**
     * The Steam bot's delivery offer was accepted: release the sale exactly
     * as {@link #buyerConfirm} does (same guards, same release() money path),
     * but record it as what it is. The buyer pressed nothing, so the
     * TRADE_VERIFIED audit row has no actor (like the 8-day auto-release) and
     * the seller is told the Steam bot verified the delivery, not that "the
     * buyer confirmed receipt". Called only by SteamDeliveryService.
     */
    @Transactional
    Trade confirmDeliveryByBot(Long buyerUserId, Long tradeId) {
        banGuard.assertNotBanned(buyerUserId)
        def t = getLocked(tradeId)
        requireParticipant(t, buyerUserId, 'buyer')
        require(t.state == 'PENDING_BUYER_CONFIRM', wrongState(t))
        t.deliveredAt = System.currentTimeMillis()
        release(t, false, false, null, true)
        t
    }

    /**
     * Admin-path release. Skips the ban-guard on the buyer (admin may need
     * to release a trade even when the buyer was banned since the sale)
     * and the PENDING_BUYER_CONFIRM state gate (admin is releasing from a
     * DISPUTED or other non-terminal state). Still refuses to operate on
     * terminal states. Caller is responsible for the admin-auth check;
     * this method is package-private-ish via the force-release path.
     */
    @Transactional
    Trade adminRelease(Long adminUserId, Long tradeId, String reason) {
        adminAuthorization?.requireAdmin(adminUserId)
        def t = getLocked(tradeId)
        require(!(t.state in ['VERIFIED','CANCELLED']), wrongState(t))
        // Staff also trade here. Paying yourself the buyer's money, often over
        // the buyer's dispute, is another admin's call.
        if (adminUserId != null && adminUserId == t.sellerUserId) {
            throw new BadRequestException("OWN_TRADE",
                "This is your own sale, so another admin has to release it. You can cancel it to refund the buyer.")
        }
        String staffNote = null
        if (reason != null && !reason.trim().isEmpty()) {
            t.note = textSanitizer.medium(reason)
            staffNote = t.note
        }
        release(t, false, true, staffNote)
        auditService?.log(AuditService.TRADE_FORCE_RELEASED, adminUserId, t.sellerUserId, t.id,
            "Force-released trade #${t.id}: ${reason ?: '(no reason)'}")
        t
    }

    /**
     * Transition → VERIFIED. Credits the seller wallet with (price - fee) and
     * records matching SALE transactions on both sides. Called by
     * `buyerConfirm` and by the auto-release sweep after the trade-hold window.
     * `forced` marks adminRelease, where no buyer confirmed anything.
     * `botVerified` marks confirmDeliveryByBot: Steam reported the bot's
     * offer accepted, and again no buyer confirmed anything.
     */
    @Transactional
    protected void release(Trade t, boolean autoRelease = false, boolean forced = false, String staffNote = null,
                           boolean botVerified = false) {
        transitionTo(t, 'VERIFIED')
        t.settledAt = System.currentTimeMillis()
        tradeRepository.save(t)
        Long paidId = null

        if (t.sellerWalletId == null) {
            log.warn("Trade #{} VERIFIED but sellerWalletId is null — seller credit skipped. " +
                     "Manual payout required for \${}", t.id, t.price - t.feeAmount)
            // Surface this to ops in the admin audit panel — a log.warn alone
            // is easy to miss, and a skipped seller credit means the platform
            // is holding the buyer's money with no automated payout.
            auditService?.log(AuditService.MANUAL_PAYOUT_REQUIRED, null, t.sellerUserId, t.id,
                "Seller credit skipped on VERIFIED trade #${t.id} — sellerWalletId is null. " +
                "Manual payout owed: \$${t.price - t.feeAmount} for '${t.itemName}'.")
        }
        if (t.sellerWalletId != null) {
            def sellerWallet = lockWallet(t.sellerWalletId)
            if (sellerWallet == null) {
                log.warn("Trade #{} VERIFIED but seller wallet {} not found — credit skipped. " +
                         "Manual payout required for \${}", t.id, t.sellerWalletId, t.price - t.feeAmount)
                auditService?.log(AuditService.MANUAL_PAYOUT_REQUIRED, null, t.sellerUserId, t.id,
                    "Seller credit skipped on VERIFIED trade #${t.id} — seller wallet ${t.sellerWalletId} " +
                    "not found. Manual payout owed: \$${t.price - t.feeAmount} for '${t.itemName}'.")
            }
            if (sellerWallet != null) {
                def credit = (t.price - t.feeAmount)
                sellerWallet.balance = sellerWallet.balance + credit
                walletRepository.save(sellerWallet)
                def sale = new Transaction(
                    walletId:        sellerWallet.id,
                    type:            'SALE',
                    status:          'COMPLETED',
                    amount:          credit,
                    currency:        sellerWallet.currency,
                    stripeReference: 'trade',
                    description:     "Sold ${t.itemName} (-\$${t.feeAmount} fee)",
                    listingId:       t.listingId
                )
                paidId = transactionRepository.save(sale)?.id ?: sale.id
            }
        }
        watchStep(t, paidId)
        // Book the platform's cut to a real account.
        //
        // Until this line existed the 2% was subtracted from the seller and
        // credited to NOBODY — no platform wallet, no treasury, no FEE row.
        // Revenue was a residual you could only reconstruct by summing
        // Trade.feeAmount after the fact, which meant the business could not
        // observe its own margin against the Stripe processing cost it pays
        // on every deposit. See PlatformLedgerService.
        //
        // Posted on EVERY VERIFIED release, including the two seller-credit
        // failure branches above: the fee is earned when the trade verifies,
        // and the residual figure this replaces (TradeRepository.sumFeesSince,
        // `WHERE state = 'VERIFIED'`) counts those same rows. Booking on a
        // narrower condition would put two disagreeing revenue numbers on the
        // same admin dashboard.
        //
        // NOT wrapped in try/catch, unlike the notification / email / audit
        // side-effects below it. This is money, in the same commit as the
        // seller credit: if the fee cannot be booked, the release must roll
        // back and be retried rather than pay the seller and lose the fee —
        // that silent leak is the whole defect being closed. Idempotent by
        // the state machine (release() refuses a VERIFIED trade) plus Trade's
        // @Version, which is what already stops the seller double-credit.
        platformLedgerService?.postTradeFee(t.feeAmount, t.id, t.listingId, t.itemName)
        // A staff force-release (usually a dispute ruling) is not the buyer
        // confirming: say staff closed it and pass on the staff note, the
        // way a staff cancel's "Admin: <reason>" reaches the buyer. (Not
        // t.note: with no staff reason it still holds the buyer's own
        // dispute text.)
        // A buyer who pressed Confirm gets the review bell below instead: it
        // says the money moved, and a second bell here had nothing to add.
        boolean buyerConfirmed = !autoRelease && !forced && !botVerified
        if (!buyerConfirmed || t.sellerUserId == null) notificationService?.safePush(t.buyerUserId, 'TRADE_VERIFIED',
            forced ? "Trade closed by staff · ${t.itemName}" : "Trade verified · ${t.itemName}",
            // Nobody pressed Confirm on these two, so say why the money moved.
            forced ? "Staff released ${MoneyText.usd(t.price - (t.feeAmount ?: 0))} from escrow to the seller.${staffNote ? " Staff note: ${staffNote}" : ''}".toString()
                : autoRelease ? "You didn't confirm or open a dispute within ${autoReleaseDays} days, so ${MoneyText.usd(t.price - (t.feeAmount ?: 0))} was released from escrow to the seller.".toString()
                : botVerified ? "Steam shows you accepted the offer, so ${MoneyText.usd(t.price - (t.feeAmount ?: 0))} was released from escrow to the seller.".toString()
                : null,
            t.id, '/profile?tab=trades')
        // Auto-release email to the buyer (batch 601). Only fires when
        // the 8-day sweeper triggered this release — the manual-confirm
        // path means the buyer is actively on the site and doesn't need
        // a "trade verified" email. Gated on TRADES bucket + verified
        // email like every other transactional send.
        if (autoRelease && t.buyerUserId != null) {
            try {
                if (emailService != null && steamUserRepository != null) {
                    def buyer = steamUserRepository.findById(t.buyerUserId).orElse(null)
                    if (emailService.canSendTo(buyer, 'TRADES')) {
                        emailService.sendTradeAutoReleased(buyer.email, buyer.displayName,
                            t.itemName, t.id)
                    }
                }
            } catch (Exception e) {
                log.warn("Auto-release email to buyer ${t.buyerUserId} failed: ${e.message}")
            }
        }
        if (t.sellerUserId != null) {
            notificationService?.safePush(t.sellerUserId, 'TRADE_VERIFIED',
                "Funds released · ${t.itemName}",
                "${MoneyText.usd(t.price - t.feeAmount)} credited to your wallet.${saleHoldLine()}".toString(), t.id, '/wallet')
            // Email the seller too — the auto-release path fires 8 days
            // after the buyer went quiet, which is plenty of time for a
            // seller to stop checking the in-app bell. A simple
            // transactional email closes the loop so they know the
            // money actually arrived. Gated on verified email +
            // emailNotificationsEnabled like every other transactional
            // send. Null / non-verified email silently skips.
            try {
                if (emailService != null && steamUserRepository != null) {
                    def seller = steamUserRepository.findById(t.sellerUserId).orElse(null)
                    if (emailService.canSendTo(seller, 'TRADES')) {
                        if (botVerified) {
                            emailService.sendSaleCompleted(seller.email, seller.displayName,
                                t.itemName, (t.price - t.feeAmount), '/wallet/withdraw', null, false, true, t.id)
                        } else {
                            emailService.sendSaleCompleted(seller.email, seller.displayName,
                                t.itemName, (t.price - t.feeAmount), '/wallet/withdraw',
                                autoRelease ? autoReleaseDays : null, !forced, false, t.id)
                        }
                    }
                }
            } catch (Exception e) {
                log.warn("Sale-completed email failed for seller ${t.sellerUserId}: ${e.message}")
            }
            // Review nudge — deep-links the buyer to the seller's
            // stall, where the "Leave a review" CTA already surfaces
            // every verified trade (eligibleTrades from ReviewService).
            // Distinct kind from TRADE_VERIFIED so a user who muted
            // wallet notifications still gets this one, and the bell
            // icon maps it to a star glyph.
            // Name the item: a buyer with two finished trades got two identical
            // "How did the trade go?" rows and could not tell them apart.
            // Not right after staff decided against them.
            if (!forced) notificationService?.safePush(t.buyerUserId, 'REVIEW_REMINDER',
                "How did the trade go? · ${t.itemName ?: 'your purchase'}".toString(),
                buyerConfirmed
                    ? "${MoneyText.usd(t.price - (t.feeAmount ?: 0))} was released to the seller. Leave them a review, it takes 10 seconds.".toString()
                    : "Leave a review for the seller — takes 10 seconds.",
                // ?leaveReview opens the stall's review form on this trade; the
                // bare stall URL left the form below the seller's whole grid.
                t.id, "/stall/${t.sellerUserId}?leaveReview=${t.id}".toString())
        }
        // Audit actor: on the MANUAL buyer-confirm path the buyer is the
        // actor (they clicked Confirm Receipt). On the AUTO-release sweep
        // path the buyer did NOTHING — the system released the funds after
        // `autoReleaseDays` of buyer silence — so the actor is the system
        // (null), matching the sibling TRADE_AUTO_RELEASED /
        // TRADE_AUTO_CANCELLED rows (actor=null, subject=sellerUserId).
        // Attributing the auto-release to `t.buyerUserId` falsely records
        // a privileged money-moving action as something the buyer did,
        // corrupting the actor-keyed audit trail (`byActor`) and the
        // buyer's own security-activity view. The subject stays
        // sellerUserId either way — the seller is the party who got paid.
        // A staff force-release is not the buyer either: it named the buyer
        // as having confirmed a trade they never touched. The staff member
        // is recorded on the TRADE_FORCE_RELEASED row adminRelease writes.
        // The bot path is the same: Steam reported the offer accepted, the
        // buyer clicked nothing, so it is not recorded as the buyer's action.
        auditService?.log(AuditService.TRADE_VERIFIED,
            (autoRelease || forced || botVerified) ? null : t.buyerUserId, t.sellerUserId, t.id,
            "Verified trade #${t.id} for \$${t.price}" + (forced ? ' (force-released by staff)' :
                botVerified ? ' (delivery verified by the Steam bot)' : ''))
        // Trade Protection resolution. Normally the trade completed
        // cleanly, so any ACTIVE cover lapses (ACTIVE → EXPIRED) and the
        // fee is kept as revenue. BUT a disputed protected trade was
        // already auto-claimed at dispute time — the buyer was refunded
        // the full item price. If staff then force-releases that trade
        // (ruling the seller delivered), crediting the seller above
        // while leaving the buyer's claim standing double-pays the
        // buyer (keeps the item AND the refund). So a CLAIMED protection
        // is reversed here, reclaiming the payout — the release-path
        // twin of cancel()'s `alreadyPaidByProtection` guard. Best-
        // effort: a protection hiccup must not roll back the seller
        // credit + VERIFIED transition above.
        //
        // The pre-fix unlocked `findForTrade(t.id)` raced with a concurrent
        // dispute → autoClaim REQUIRES_NEW. Order of operations on a
        // protected PENDING_BUYER_CONFIRM trade:
        //   • Thread B (dispute) acquires the protection row lock via
        //     autoClaim, credits the buyer, flips ACTIVE → CLAIMED, commits.
        //   • Thread A (release) reads `findForTrade` UNLOCKED, but TIMING
        //     decides whether READ_COMMITTED shows ACTIVE or CLAIMED. If
        //     Thread A reads BEFORE autoClaim's REQUIRES_NEW commit lands,
        //     it sees ACTIVE → falls through to `expire()`. expire() then
        //     does its own unlocked read in REQUIRES_NEW — by the time it
        //     runs, autoClaim has committed CLAIMED, so expire's `status !=
        //     ACTIVE` gate bails. NO reverseClaim ever runs.
        //   • Thread A's outer commit succeeds (or wins the optimistic-lock
        //     race vs Thread B). Seller is credited price-fee.
        //   • Thread B's outer commit fails @Version → DISPUTED rolls back,
        //     but autoClaim's REQUIRES_NEW commit is durable. Buyer keeps
        //     the protection payout.
        //   • Net: seller paid AND buyer paid the cover. Platform eats the
        //     full item price. Symmetric to the cancel × autoClaim race
        //     wave 105 closed.
        //
        // Fix: route through `lockAndExpireIfActiveOrReportClaimed` — the
        // same arbiter cancel() uses. It acquires the protection row's
        // pessimistic write lock inside release's outer tx (REQUIRED
        // propagation), atomically reports CLAIMED-or-flips-ACTIVE-to-
        // EXPIRED, and the lock is held until release commits. A
        // concurrent autoClaim either runs FIRST (we see CLAIMED, call
        // reverseClaim to claw back) or BLOCKS on the lock and re-reads
        // EXPIRED after we commit (its `status != ACTIVE` gate bails).
        // No double payout window remains.
        boolean coverTakenBack = false
        try {
            boolean alreadyClaimed = tradeProtectionService
                    ?.lockAndExpireIfActiveOrReportClaimed(t.id) ?: false
            if (alreadyClaimed) {
                // autoClaim already paid the buyer the full cover — reverse
                // the claim to claw it back, otherwise the seller credit
                // above PLUS the standing buyer payout double-pays the buyer.
                tradeProtectionService.reverseClaim(t.id, 'Trade released as valid')
                coverTakenBack = true
            }
            // The false branch is already handled: ACTIVE was consumed
            // ACTIVE → EXPIRED inline under the lock by
            // lockAndExpireIfActiveOrReportClaimed, and a null protection
            // (unprotected trade) is a no-op there as well.
        } catch (Exception e) {
            log.warn("Protection resolve-on-release failed for trade ${t.id}: ${e.message}")
        }
        // The buyer pressed nothing here, and often lost a dispute over it. A
        // bell was all they got, while the seller also had an email. Once: a
        // VERIFIED trade is never released again.
        if (forced && t.buyerUserId != null) {
            try {
                if (emailService != null && steamUserRepository != null) {
                    def buyer = steamUserRepository.findById(t.buyerUserId)?.orElse(null)
                    if (emailService.canSendTo(buyer, 'TRADES')) {
                        emailService.sendTradeReleasedByStaff(buyer.email, buyer.displayName,
                            t.itemName, t.price - (t.feeAmount ?: 0G), t.id, staffNote, coverTakenBack)
                    }
                }
            } catch (Exception e) {
                log.warn("Staff-release email to buyer ${t.buyerUserId} failed: ${e.message}")
            }
        }
    }

    @Transactional
    Trade dispute(Long actorUserId, Long tradeId, String reason) {
        banGuard.assertNotBanned(actorUserId)
        def t = getLocked(tradeId)
        if (actorUserId != t.buyerUserId && actorUserId != t.sellerUserId) {
            throw new ForbiddenException("Only participants can dispute a trade")
        }
        require(t.state in ['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM'],
            wrongState(t))
        // HTML-strip the user-supplied reason before it lands in the DB
        // and later shows up in the admin dispute queue. The old
        // `(reason ?: '').take(500)` only truncated — an attacker could
        // slip `<img src=x onerror=...>` into a trade note that an admin
        // would render on the dispute review page.
        t.note = textSanitizer.medium(reason)
        // From here sweepStaleSellerResponse no longer refunds it by itself.
        boolean unsent = t.state != 'PENDING_BUYER_CONFIRM'
        transitionTo(t, 'DISPUTED')
        // Write it out before any money moves. The protection claim below commits
        // in its own transaction; left to our commit, a failing version check
        // rolled the dispute back after the buyer had been paid the cover.
        tradeRepository.flush()
        // Log the counterparty as the audit subject so admins can search by either side
        def disputeSubject = (actorUserId == t.buyerUserId) ? t.sellerUserId : t.buyerUserId
        def filed = auditService?.log(AuditService.TRADE_DISPUTED, actorUserId, disputeSubject, t.id, "Disputed: ${t.note ?: '(none)'}")
        // By that row, not by the trade: staff may have ruled before we look.
        watchStep(t, null, filed?.id)
        com.sboxmarket.config.SaleWatch.answerWith(t,
            'We could not confirm your dispute, so it may already be open. Check Trades before you try again.')
        // Notify the counterparty so they know a dispute is live against
        // them — otherwise the only signal was a staff follow-up hours
        // later. Both sides also get it if a staff member escalates,
        // since disputeSubject is the "other party" in both cases. The
        // filer doesn't get a self-notification — they just clicked the
        // button, they know. Note-length capped at 140 chars so long
        // complaints don't blow out the notification row.
        def itemName = t.itemName ?: 'your trade'
        def bodySnippet = TextSanitizer.cap(t.note ?: '', 140)
        if (disputeSubject != null) {
            try {
                notificationService?.push(disputeSubject, 'TRADE_DISPUTED',
                    "Trade disputed · ${itemName}",
                    // Opens the chat: it is what support reads and the only place to answer.
                    ((bodySnippet.isEmpty() ? '' : "\"${bodySnippet}\" ") + 'Answer in the trade chat, where support can read it.' +
                        (unsent ? ' The item was not marked as sent; the automatic refund is stopped until staff decide.' : '')).toString(),
                    t.id, "/profile?tab=trades&openChat=${t.id}".toString())
            } catch (Exception e) {
                log.warn("TRADE_DISPUTED push to counterparty ${disputeSubject} failed: ${e.message}")
            }
            // Counterparty email (batch 567). Frozen escrow + silent
            // staff review means the counterparty needs to respond
            // fast; a push alone is easy to miss across timezones.
            // Same opt-in + bucket-mute gate as the trade-open /
            // trade-sent emails. Silent-fail via try/catch.
            try {
                if (emailService != null && steamUserRepository != null) {
                    def cp = steamUserRepository.findById(disputeSubject).orElse(null)
                    if (emailService.canSendTo(cp, 'TRADES')) {
                        def filerRole = (actorUserId == t.buyerUserId) ? 'BUYER' : 'SELLER'
                        if (unsent) emailService.sendTradeDisputed(cp.email, cp.displayName,
                            itemName, filerRole, t.note, t.id, true)
                        else emailService.sendTradeDisputed(cp.email, cp.displayName,
                            itemName, filerRole, t.note, t.id)
                    }
                }
            } catch (Exception e) {
                log.warn("TRADE_DISPUTED email to counterparty ${disputeSubject} failed: ${e.message}")
            }
        }
        // Trade Protection auto-claim. A protected buyer who disputes
        // is made whole IMMEDIATELY — the protection pays out the full
        // item price to their wallet without waiting on a staff
        // verdict, which is the feature's "no support ticket needed"
        // promise. autoClaim is idempotent + a no-op for unprotected
        // trades, so this is safe to call on every BUYER-filed dispute.
        // Best-effort: a protection failure must not roll back the
        // DISPUTED flip. The trade stays DISPUTED for staff to settle
        // the seller side.
        //
        // CRITICAL: gate on actor == buyer. A SELLER-filed dispute means
        // the seller suspects buyer wrongdoing (e.g., buyer accepted the
        // Steam offer then ghosted buyerConfirm to grief). Auto-paying
        // the protection to the buyer in that case would hand a scammer
        // the item AND a full refund — net loss to the platform equal to
        // the entire item price, minus the 2% protection fee the buyer
        // paid. Seller-filed disputes must wait for staff resolution and
        // only pay out the protection if staff actually rule for the
        // buyer (via the cancel path's alreadyPaidByProtection logic, or
        // via a direct admin claim). See the symmetric reverseClaim
        // logic in release() for the case where staff overturn an
        // already-paid buyer claim.
        //
        // SECOND gate, same family, buyer side: `actor == buyer` asks WHO
        // filed, never WHETHER the complaint can already be disproved. The
        // seller-side reasoning above names the exact scam it does not stop —
        // "buyer accepted the Steam offer then ghosted buyerConfirm" — and
        // only catches it when the SELLER is awake enough to file first. If
        // the buyer files first, the same buyer keeps the item and is paid
        // the full cover, out of platform funds, in the same second.
        //
        // We own the disproving signal. SteamDeliveryService writes the
        // accepted POLL row to the delivery log BEFORE it attempts
        // buyerConfirm, so a trade can sit in PENDING_BUYER_CONFIRM with
        // `offerState = 'accepted'` already recorded against it — the buyer
        // demonstrably has the item and the dispute window is still open.
        // That row, and only that row, refuses the payout.
        //
        // THREE states, not two. "Received" is the only one that refuses:
        //   received     — an accepted/delivered/verified offer row exists.
        //   not received — a real offer row in any other state.   PAYS.
        //   cannot tell  — no bot, no offer row, no repository, or a read
        //                  that threw.                            PAYS.
        // The middle and the last must not collapse into each other. The
        // escrow fix three methods down makes "I cannot tell whether the
        // buyer got the item" HOLD the seller's money; its mirror is that
        // "I CAN tell they got it" refuses the buyer's claim. It is NOT
        // that an unanswered question refuses the claim — there the
        // unproven proposition is "the buyer is lying", and the loser of a
        // wrong guess is a defrauded customer, which is the entire thing
        // the cover is sold to prevent. Absent evidence must keep paying.
        String receivedState = null
        if (actorUserId == t.buyerUserId) {
            receivedState = acceptedDeliveryStateFor(t)
            if (receivedState != null) {
                // Refused, not denied. The cover stays ACTIVE and escrow
                // stays frozen: the trade is DISPUTED, both parties and every
                // admin are pinged below, and the auto-release sweep skips
                // DISPUTED deliberately. Staff resolve it either way —
                // forceCancelTrade refunds this buyer in full through
                // cancel()'s refundBuyer, forceReleaseTrade pays the seller.
                // All this gate removes is the INSTANT, unreviewed payout on
                // a claim we can already contradict.
                log.warn("Trade #{}: buyer {} filed a dispute but the delivery log records the " +
                        "Steam offer as '{}' — protection auto-claim REFUSED, routed to staff",
                        t.id, actorUserId, receivedState)
                // A privilege/payout change that writes no audit row makes
                // two very different histories look identical: "unprotected
                // trade, nothing to claim" and "protected trade, claim
                // refused on evidence" are both silence otherwise. Name the
                // evidence in the row so the refusal is reviewable.
                auditService?.log(AuditService.TRADE_PROTECTION_CLAIM_REFUSED, null, t.buyerUserId, t.id,
                    "Auto-claim refused on buyer-filed dispute: Steam delivery log records " +
                    "offerState='${receivedState}' for trade #${t.id}, i.e. the buyer received the " +
                    "item. Cover left ACTIVE and escrow frozen for staff resolution.")
            } else if (!deliveryOfferDeadBeforeClaim(t)) {
                // The bot's offer could still be (or was just) accepted:
                // paying the cover now would hand the buyer item and money.
                auditService?.log(AuditService.TRADE_PROTECTION_CLAIM_REFUSED, null, t.buyerUserId, t.id,
                    "Auto-claim withheld on buyer-filed dispute: our bot's Steam delivery offer for trade " +
                    "#${t.id} was accepted or could not be cancelled. Cover left ACTIVE for staff resolution.")
            } else {
                try {
                    tradeProtectionService?.autoClaim(t.id, 'Trade disputed by buyer')
                } catch (Exception e) {
                    log.warn("Protection auto-claim failed for disputed trade ${t.id}: ${e.message}")
                }
                // The cover stays paid whatever becomes of our own commit.
                def paid = tradeProtectionService?.coverPaid(t)
                if (paid) {
                    def cover = "Your Trade Protection cover of ${MoneyText.usd(paid)} was paid to your wallet, but "
                    com.sboxmarket.config.SaleWatch.answerWith(t,
                        "${cover}we could not confirm your dispute, so it may already be open. Check Trades before you try again.".toString())
                    com.sboxmarket.config.SaleWatch.ifNotSaved('DISPUTE_NOT_SAVED',
                        "${cover}your dispute was not saved. File it again so support can settle the trade. The cover is not paid twice.".toString())
                }
            }
        }
        // Admin fan-out (batch 500). Disputes used to land silently in
        // the admin /admin?tab=trades queue — staff had to manually
        // refresh to spot a new one. Now every admin gets a bell ping
        // the moment the dispute is filed, deep-linked to the trades
        // tab filtered to DISPUTED. Same fan-out shape as
        // StripeService.handleChargebackOpened (batch 461) so the role-
        // indexed `findByRole('ADMIN')` keeps the query O(admin count).
        if (notificationService != null && steamUserRepository != null) {
            try {
                def filerLabel = (actorUserId == t.buyerUserId) ? 'Buyer' : 'Seller'
                // The evidence has to reach the human at the moment of
                // decision, not only the audit tab. The default staff remedy
                // for a buyer dispute is forceCancelTrade, which refunds the
                // buyer in full — on THIS trade that would hand over the item
                // and the money, the same hole the auto-claim gate just
                // closed, merely routed through a person. So say what we know.
                def evidenceNote = receivedState == null ? '' :
                    " ⚠ Our Steam delivery log records this offer as '${receivedState}'" +
                    " — the buyer appears to HAVE the item. Protection auto-payout was refused;" +
                    " check before refunding."
                steamUserRepository.findByRole('ADMIN').each { admin ->
                    try {
                        notificationService.push(admin.id, 'TRADE_DISPUTED',
                            "⚠ New trade dispute · ${itemName}",
                            "${filerLabel} filed a dispute on trade #${t.id}" +
                                (bodySnippet.isEmpty() ? '.' : ": ${bodySnippet}") + evidenceNote,
                            t.id, '/admin?tab=trades&filter=DISPUTED')
                    } catch (Exception e) {
                        log.warn("TRADE_DISPUTED admin-push failed for uid=${admin.id}: ${e.message}")
                    }
                }
            } catch (Exception e) {
                log.warn("TRADE_DISPUTED admin fan-out failed: ${e.message}")
            }
        }
        t
    }

    @Transactional
    Trade cancel(Long actorUserId, Long tradeId, String reason) {
        def t = getLocked(tradeId)
        boolean isAdmin = false
        // Either participant OR an admin/CSR may cancel.
        if (actorUserId != t.buyerUserId && actorUserId != t.sellerUserId) {
            adminAuthorization.requireAdmin(actorUserId)
            isAdmin = true
        } else {
            // Participant path — banned users can't cancel trades themselves.
            // Admins calling cancel bypass this (they already passed the admin check).
            banGuard.assertNotBanned(actorUserId)
        }
        require(t.state != 'VERIFIED' && t.state != 'CANCELLED',
            wrongState(t))
        // Anti-theft guard #2 — a DISPUTED trade is frozen for staff.
        // Without this a buyer sitting in PENDING_BUYER_CONFIRM could
        // call dispute() (state → DISPUTED), then cancel(): the
        // PENDING_BUYER_CONFIRM guard below would no longer match, so
        // refundBuyer() runs and the buyer keeps the item AND is
        // refunded. A losing seller could likewise cancel out of
        // DISPUTED to dodge a fraud ruling. Once a trade is in dispute,
        // only staff may resolve it — admins keep access via the
        // isAdmin branch (and forceCancelTrade for CSR cleanup).
        // A seller who is also staff may give in and refund the buyer; they
        // can't release their own sale (adminRelease), so without this a
        // site with one admin could never close the dispute.
        boolean staffSellerRefunds = actorUserId == t.sellerUserId && t.state == 'DISPUTED' &&
            adminAuthorization?.isAdmin(actorUserId)
        if (!isAdmin && !staffSellerRefunds && t.state == 'DISPUTED') {
            throw new BadRequestException("TRADE_DISPUTED",
                "This trade is in dispute — only SkinBox support can resolve it.")
        }
        // Anti-theft guard (batch 326). Once the seller marks the Steam
        // trade offer as sent (state = PENDING_BUYER_CONFIRM), the buyer
        // must not be able to unilaterally cancel — they could accept
        // the Steam offer on their side (taking the item) and then
        // flip the trade to CANCELLED to get their money refunded too.
        // At this state the only buyer-available path is DISPUTE, which
        // routes to staff. Admins can still force-cancel for CSR cases
        // (stuck-trade cleanup, confirmed seller fraud, etc).
        if (!isAdmin && actorUserId == t.buyerUserId && t.state == 'PENDING_BUYER_CONFIRM') {
            throw new BadRequestException("BUYER_CANT_CANCEL_AFTER_SENT",
                "Seller has already marked the Steam trade offer as sent. " +
                "If you didn't receive the item or the wrong item arrived, open a dispute instead.")
        }
        // Same theft one step earlier: the seller is told to send the Steam
        // offer first and click Mark Sent after, so once the seller has
        // accepted (PENDING_SELLER_SEND) the offer may already be on Steam.
        // A buyer could accept it there and cancel here before Mark Sent,
        // keeping the item and the refund. After acceptance the buyer goes
        // through dispute; the seller-timeout sweep still refunds the buyer
        // when the seller never sends. Staff can still force-cancel.
        // Bot-delivered trades are covered by OFFER_IN_FLIGHT below (the bot
        // only sends once, so a declined/expired bot offer may still be
        // cancelled).
        if (!isAdmin && actorUserId == t.buyerUserId && t.state == 'PENDING_SELLER_SEND'
                && !botDelivered(t)) {
            throw new BadRequestException("BUYER_CANT_CANCEL_AFTER_ACCEPT",
                "The seller has accepted and may already have sent the Steam trade offer. " +
                "If it doesn't arrive, wait for the automatic refund or open a dispute instead.")
        }
        // Same hole on a bot-delivered trade: the bot can send the Steam offer
        // before the trade leaves PENDING_SELLER_SEND (mark-sent failed or is
        // pending). A cancel then refunded the buyer while the offer was still
        // open for them to accept. Staff can still force-cancel.
        if (!isAdmin && t.state == 'PENDING_SELLER_SEND' && botOfferInFlight(t)) {
            throw new BadRequestException("OFFER_IN_FLIGHT",
                "Our bot has already sent the Steam trade offer for this trade. " +
                "If something is wrong, open a dispute instead.")
        }
        // Any actor, any state: a refund must not leave our bot's Steam
        // delivery offer open for the buyer to accept afterwards. Cancels it
        // first; throws OFFER_ALREADY_ACCEPTED / OFFER_CANCEL_FAILED instead
        // of refunding when it was accepted or cannot be cancelled.
        botDeliveryOfferGuard?.requireNoLiveOfferBeforeRefund(t)

        // Anti-double-payout guard. If this trade was disputed first,
        // dispute() already fired Trade Protection's autoClaim — which
        // refunds the buyer the FULL item price the moment the dispute
        // is filed. The standard staff resolution for a buyer-favour
        // dispute is forceCancelTrade → cancel() (admin branch). If we
        // also ran refundBuyer() here the buyer would be paid the item
        // price TWICE for a single escrowed sale: once by the protection
        // claim, once by this cancel refund. Escrow only ever held the
        // price once, so the platform would eat the second payout.
        //
        // The pre-fix `findForTrade(t.id)` was an UNLOCKED read. It races
        // with a concurrent dispute → autoClaim (REQUIRES_NEW): cancel
        // could see status=ACTIVE while autoClaim's commit was still in
        // flight, refundBuyer would credit the wallet, then autoClaim's
        // commit would land a SECOND credit for the same trade.
        // Reproducible against the seller-timeout sweeper (every 30 min)
        // firing on a stale trade at the exact instant the buyer files
        // their dispute — both run concurrently, both credit the buyer.
        //
        // lockAndExpireIfActiveOrReportClaimed runs in cancel's outer tx
        // and acquires a pessimistic write lock on the protection row.
        // CLAIMED → returns true → we skip refund. ACTIVE → flipped to
        // EXPIRED inline (under the lock) → returns false → we refund;
        // a concurrent autoClaim then blocks on the lock, re-reads after
        // cancel commits, sees EXPIRED on its locked re-read and bails
        // via its existing idempotency gate. Null protection → returns
        // false, ordinary refund. Best-effort: a protection-service
        // hiccup must not block the cancel, so on any error we
        // conservatively fall through to refundBuyer() — a missed skip
        // is recoverable (staff claw-back), a missed refund on a
        // genuinely unrefunded buyer is not.
        boolean alreadyPaidByProtection = false
        try {
            alreadyPaidByProtection =
                tradeProtectionService?.lockAndExpireIfActiveOrReportClaimed(t.id) ?: false
        } catch (Exception e) {
            log.warn("Protection lock/check failed for cancelling trade ${t.id} — " +
                "falling through to escrow refund: ${e.message}")
        }
        if (alreadyPaidByProtection) {
            // The claim was paid out of this trade's escrow, so the escrow is
            // already spent: no refund and nothing to book.
            log.info("Trade #{} cancel — protection already CLAIMED, skipping escrow refund " +
                "to avoid a double payout to the buyer", t.id)
        } else {
            refundBuyer(t)
        }
        returnListingToSeller(t)
        // Sanitize the user-supplied reason before it lands in the trade
        // note AND the notification body. React auto-escapes, but defense
        // in depth stops a crafted payload from riding through every UI
        // surface that might later render a cancel reason.
        def cleanReason = textSanitizer.medium(reason)
        t.note = cleanReason
        t.settledAt = System.currentTimeMillis()
        // Who ended it — feeds the seller's public completion rate, which
        // must not count a buyer backing out against the seller.
        t.cancelledBy = isAdmin ? 'STAFF' : (actorUserId == t.sellerUserId ? 'SELLER' : 'BUYER')
        transitionTo(t, 'CANCELLED')
        // Buyer notification — only claim "refund issued" when this
        // cancel actually issued one. A protection-claimed trade was
        // already refunded at dispute time, so the cancel ping just
        // confirms closure rather than (falsely) a second refund.
        // Name the item in both titles: with several trades open, a bare
        // "Trade cancelled" didn't say which one ended.
        def cancelledItem = t.itemName ?: 'item'
        notificationService?.safePush(t.buyerUserId, 'TRADE_CANCELLED',
            alreadyPaidByProtection ? "Trade cancelled · ${cancelledItem}".toString()
                                    : "Trade cancelled · refund issued · ${cancelledItem}".toString(),
            // Money first: the body is capped at 500 and the reason can fill it.
            [refundLine(t, alreadyPaidByProtection), cleanReason].findAll().join(' '),
            t.id, '/profile?tab=trades')
        if (t.sellerUserId != null) {
            notificationService?.safePush(t.sellerUserId, 'TRADE_CANCELLED',
                "Trade cancelled · ${cancelledItem}".toString(),
                // A staff ruling must say what it meant for the seller's money.
                [isAdmin ? 'The buyer was refunded, so you are not paid.' : null, cleanReason].findAll().join(' ') ?: null,
                t.id, '/profile?tab=trades')
        }
        // Log the counterparty as the audit subject
        def cancelSubject = (actorUserId == t.buyerUserId) ? t.sellerUserId :
                            (actorUserId == t.sellerUserId) ? t.buyerUserId : t.buyerUserId
        auditService?.log(AuditService.TRADE_CANCELLED, actorUserId, cancelSubject, t.id, "Cancelled: ${cleanReason ?: '(none)'}")
        // Email both sides (batch 573). Buyer side especially matters
        // — their money was just refunded from escrow and the bell
        // push is easy to miss over hours. Gated the same as every
        // other transactional trade email. Single helper handles
        // both sides via role param so the recipient's body reads
        // from THEIR perspective.
        fireTradeCancelledEmail(t, cleanReason, 'buyer')
        fireTradeCancelledEmail(t, cleanReason, 'seller')
        // Trade Protection cover is consumed by the arbiter at the top of
        // this method (ACTIVE → EXPIRED under the row lock), exactly like
        // the two auto-cancel paths. No separate expire() here: it runs in
        // REQUIRES_NEW and would block forever on the row lock this tx holds.
        watchStep(t)   // no refund to go by: the cover had already paid the buyer
        com.sboxmarket.config.SaleWatch.answerWith(t,
            'We could not confirm this, so the trade may already be cancelled and the buyer refunded. Check Trades before you try again.')
        t
    }

    /** Shared trade-cancel email helper (batch 573). Fires a single
     *  sendTradeCancelled to the given side if they have a verified
     *  email + notification opt-in + TRADES bucket unmuted. Silent-
     *  fail on any error. Called from the manual-cancel path AND the
     *  day-3 auto-cancel sweeper so both paths have identical
     *  notification shape. */
    private void fireTradeCancelledEmail(Trade t, String reason, String role) {
        def targetUid = role == 'buyer' ? t.buyerUserId : t.sellerUserId
        if (targetUid == null || emailService == null || steamUserRepository == null) return
        try {
            def u = steamUserRepository.findById(targetUid).orElse(null)
            if (emailService.canSendTo(u, 'TRADES')) {
                // A cancel refunds the item price only; a Trade Protection
                // fee the buyer paid is kept, so the buyer email must not
                // promise "the full amount" when there was one.
                BigDecimal feeKept = role == 'buyer' ? protectionFeeKept(t) : null
                // With the bot on, an item from the seller's Steam cannot be
                // relisted from Platform Inventory; point them at the Steam tab.
                boolean fromSteam = role == 'seller' && relistNeedsSteamDeposit(t)
                if (feeKept != null || fromSteam) {
                    emailService.sendTradeCancelled(u.email, u.displayName,
                        t.itemName, reason, role, t.id, feeKept, fromSteam)
                } else {
                    emailService.sendTradeCancelled(u.email, u.displayName,
                        t.itemName, reason, role, t.id)
                }
            }
        } catch (Exception e) {
            log.warn("Trade-cancelled email failed for ${role} ${targetUid}: ${e.message}")
        }
    }

    /** See SellService.relistNeedsSteamDeposit. False without the bean. */
    private boolean relistNeedsSteamDeposit(Trade t) {
        try {
            return sellService != null && t?.listingId != null &&
                sellService.relistNeedsSteamDeposit(t.sellerUserId, t.listingId)
        } catch (Exception e) {
            log.warn("Trade #${t?.id}: relist-path lookup failed: ${e.message}")
            return false
        }
    }

    /** Where the buyer's money went on a cancelled trade, for the bell. */
    /** Sale money can be spent at once but withdrawn only after the hold. */
    private String saleHoldLine() {
        saleHoldDays > 0
            ? " You can spend it now and withdraw it after ${saleHoldDays} ${saleHoldDays == 1 ? 'day' : 'days'}."
            : ''
    }

    private static String refundLine(Trade t, boolean paidByProtection) {
        (paidByProtection ? "Trade Protection had already refunded your ${MoneyText.usd(t.price)}."
                          : "${MoneyText.usd(t.price)} is back in your wallet.").toString()
    }

    /** The Trade Protection fee the buyer paid on {@code t}, or null. */
    private BigDecimal protectionFeeKept(Trade t) {
        try {
            def fee = tradeProtectionService?.findForTrade(t.id)?.feeAmount
            return (fee != null && fee > 0) ? fee : null
        } catch (Exception e) {
            log.warn("Trade #${t.id}: protection lookup for the cancel email failed: ${e.message}")
            return null
        }
    }

    // ── Helpers ──────────────────────────────────────────────────────

    /**
     * The trade, row-locked for the rest of this transaction. Every transition
     * starts here, so two of them on one trade run one after the other and the
     * second sees the first one's result. It also fixes the lock order to trade,
     * then protection, then wallets: cancel took the protection row first and
     * confirm/dispute the trade first, which deadlocked in Postgres.
     */
    private Trade getLocked(Long id) {
        tradeRepository.findByIdForUpdate(id) ?: get(id)
    }

    /** Same lock for the sweeps, which carry a row read before their own
     *  transaction: if it moved since, their save fails on its version. */
    private void lockTrade(Trade t) {
        if (t?.id != null) tradeRepository.findByIdForUpdate(t.id)
    }

    /** Wallet about to be credited, row-locked: two buyers confirming with the
     *  same seller at once wait for each other instead of one failing. */
    private com.sboxmarket.model.Wallet lockWallet(Long walletId) {
        if (walletId == null) return null
        (walletRepository.findByIdForUpdate(walletId) ?: walletRepository.findById(walletId))?.orElse(null)
    }

    private void transitionTo(Trade t, String nextState) {
        t.state = nextState
        t.updatedAt = System.currentTimeMillis()
        tradeRepository.save(t)
    }

    private void requireParticipant(Trade t, Long userId, String role) {
        if (role == 'seller' && t.sellerUserId != userId) {
            throw new ForbiddenException("You are not the seller on this trade")
        }
        if (role == 'buyer'  && t.buyerUserId  != userId) {
            throw new ForbiddenException("You are not the buyer on this trade")
        }
    }

    /** Why an action no longer fits the trade, in the words its page uses. The
     *  other side usually moved it while this page was open, and the raw state
     *  name ("in state PENDING_BUYER_CONFIRM") told nobody what happened. */
    private static String wrongState(Trade t) {
        switch (t.state) {
            case 'PENDING_SELLER_ACCEPT': return "This trade is still waiting for the seller to accept it."
            case 'PENDING_SELLER_SEND':   return "This trade is already accepted and waiting for the seller to send the item."
            case 'PENDING_BUYER_CONFIRM': return "The item is already marked as sent and waiting for the buyer to confirm."
            case 'DISPUTED':              return "This trade is in dispute. Support has to settle it."
            case 'CANCELLED':             return "This trade was already cancelled and the buyer refunded."
            case 'VERIFIED':              return "This trade is already complete."
            default:                      return "This trade has already moved on."
        }
    }

    private static void require(boolean cond, String msg) {
        if (!cond) throw new BadRequestException("INVALID_STATE", msg)
    }

    /**
     * Return the cancelled trade's listing to the seller's inventory so
     * they can relist it. Without this, a cancel refunds the buyer but
     * leaves `listing.buyerUserId` pointing at the (refunded) buyer —
     * the buyer sees a phantom item in Platform Inventory and the
     * seller can never get their item back. Mirrors the
     * SellService.cancelListing / BidService no-bids pattern:
     * `status = SOLD + buyerUserId = sellerUserId + soldAt = now` so
     * `findOwnedBy` surfaces the row in the seller's inventory.
     *
     * System listings (sellerUserId == null) are left untouched — no
     * one to return to.
     */
    private void returnListingToSeller(Trade t) {
        if (t.sellerUserId == null || t.listingId == null || listingRepository == null) return
        // Spock mocks return null (not Optional.empty) when no stub is
        // defined, so guard against both. Production JPA always yields
        // a non-null Optional.
        def opt = listingRepository.findById(t.listingId)
        def listing = (opt != null) ? opt.orElse(null) : null
        if (listing == null) return
        // Skip no-op — if the listing was already returned (double-
        // cancel after admin override) don't re-stamp soldAt.
        if (listing.status == 'SOLD' && listing.buyerUserId == t.sellerUserId) return
        final Long saleSoldAt = listing.soldAt ?: t.createdAt
        listing.status      = 'SOLD'
        listing.buyerUserId = t.sellerUserId
        listing.soldAt      = System.currentTimeMillis()
        listingRepository.save(listing)
        // The sale was charted when it was bought; take it back off.
        if (listing.item != null) {
            try {
                // The price record() wrote at purchase: the listing's price,
                // or the winning bid for an auction.
                def chartedPrice = listing.listingType == 'AUCTION' && listing.currentBid != null
                    ? listing.currentBid : listing.price
                priceHistoryService?.reverseSale(listing.item, chartedPrice, saleSoldAt)
            } catch (Exception e) {
                log.warn("price-history reversal failed for trade ${t.id}: ${e.message}")
            }
        }

        // Reverse the totalSold bump that PurchaseService.buy /
        // BidService.settleAuction applied when this trade first opened.
        // Without this, a buy → dispute/cancel loop inflates Item.totalSold
        // forever and pollutes the Database page's "Most Traded" sort.
        // Same null-guard + GREATEST-clamp shape as incrementTotalSold.
        //
        // Wave 113 — deferred to afterCommit via deferOrRun. The previous
        // try/catch wrapper swallowed the throw LOCALLY, but
        // ItemRepository.decrementTotalSold is `@Modifying @Query` — Spring's
        // transactional proxy ran the UPDATE inside the SHARED cancel /
        // auto-cancel tx, so any failure (constraint, dialect quirk, lock-
        // wait timeout) marked the tx rollback-only on the way out. The
        // outer try/catch then absorbed the exception and the caller
        // "succeeded", but the cancel's commit blew up with
        // UnexpectedRollbackException — refundBuyer's wallet credit, the
        // returnListingToSeller listing flip, the CANCELLED transition,
        // and the buyer's TRADE_CANCELLED notification were ALL rolled
        // back while the API returned 200. Pinned by
        // SideEffectTransactionIsolationIntegrationSpec /
        // "a failing totalSold decrement does NOT roll back the parent
        // trade cancel". The counter bump is cosmetic ("Most Traded"
        // sort) and can safely run post-commit; the refund correctness
        // is now isolated from any catalogue-side hiccup.
        if (itemRepository != null && listing.item?.id != null) {
            final Long _itemIdForDecrement = listing.item.id
            final Long _tradeIdForLog = t.id
            def owed = owedWork?.owe('sold', _itemIdForDecrement, [item: _itemIdForDecrement, back: true])
            deferOrRun {
                try {
                    if (owed != null && !owedWork.mine(owed)) return
                    itemRepository.decrementTotalSold(_itemIdForDecrement)
                } catch (Exception e) {
                    log.warn("totalSold decrement failed for item ${_itemIdForDecrement} (trade ${_tradeIdForLog}): ${e.message}")
                }
            }
        }

        // Bot-escrow RETURN leg (data-consistency audit). When escrow is enabled
        // the seller's real Steam asset is held by the bot (IN_CUSTODY) from
        // list-time. Flipping the DB listing row back to the seller above WITHOUT
        // releasing bot custody stranded the physical item in the bot forever on
        // every unhappy-path trade exit (cancel / stale-seller / banned-seller
        // auto-cancel) — the item was neither in the seller's Steam inventory nor
        // on the market, while the DB told them it was relistable, and a relist
        // would double-list an asset the bot still held. `returnToSeller` is
        // idempotent + custody-guarded (no-op unless IN_CUSTODY, so an
        // already-DELIVERED item is never clawed back from a buyer) and self-gates
        // when escrow is off. Deferred to afterCommit (REQUIRES_NEW) like the
        // totalSold decrement above, so the Steam-bot offer + its own tx run ONLY
        // after the cancel + buyer-refund durably commit — the item is never
        // returned if the cancel rolls back. Gated on escrowEnabled outside the
        // defer so the disabled/CI path never registers an empty afterCommit hook.
        // Mirrors SellService.cancelListing's return leg (this is the trade-exit
        // twin that block's comment refers to).
        if (steamEscrowService?.escrowEnabled && t.listingId != null) {
            final Long _listingIdForReturn = t.listingId
            final Long _tradeIdForReturnLog = t.id
            deferOrRun {
                try {
                    steamEscrowService.returnToSeller(_listingIdForReturn,
                        "Trade #${_tradeIdForReturnLog} cancelled — returning held item to seller".toString())
                } catch (Exception e) {
                    log.warn("Escrow return-to-seller failed for listing ${_listingIdForReturn} " +
                        "(trade ${_tradeIdForReturnLog}): ${e.message}")
                }
            }
        }
    }

    /**
     * Ban cascade, buyer side: the seller has already sent the item by hand, so
     * a refund here would take the item from an innocent seller and hand the
     * money back to the banned account. Freeze the trade for staff instead.
     */
    @Transactional
    Trade holdBannedBuyerTrade(Long adminUserId, Long tradeId) {
        adminAuthorization.requireAdmin(adminUserId)
        def t = getLocked(tradeId)
        require(t.state == 'PENDING_BUYER_CONFIRM', wrongState(t))
        t.note = 'Buyer account banned after the seller sent the item. Escrow held for staff review.'
        transitionTo(t, 'DISPUTED')
        auditService?.log(AuditService.TRADE_DISPUTED, adminUserId, t.buyerUserId, t.id,
            'Buyer banned after the item was sent: escrow held, not refunded')
        if (t.sellerUserId != null) {
            notificationService?.safePush(t.sellerUserId, 'TRADE_DISPUTED',
                "On hold · ${t.itemName ?: 'your trade'}".toString(),
                "The buyer's account was suspended after you sent this item. Your sale is on hold while staff review it.",
                t.id, '/profile?tab=trades')
            emailSaleOnHold(t, "The buyer's account was suspended after you sent this item.")
        }
        t
    }

    /** The seller's money now waits for staff, with no dispute filed by anyone:
     *  the email that goes with the "On hold" bell. */
    private void emailSaleOnHold(Trade t, String why) {
        try {
            def seller = t.sellerUserId == null ? null : steamUserRepository?.findById(t.sellerUserId)?.orElse(null)
            if (emailService?.canSendTo(seller, 'TRADES')) {
                emailService.sendSaleOnHold(seller.email, seller.displayName, t.itemName, why,
                    t.price - (t.feeAmount ?: BigDecimal.ZERO), t.id)
            }
        } catch (Exception e) {
            log.warn("On-hold email for trade ${t.id} failed: ${e.message}")
        }
    }

    /** A commit that gives no answer: the bells and the rest are still done if
     *  this step is there. {@code paidId}: the wallet row it wrote, if any;
     *  {@code auditId}: the audit row it saved with itself, if any.
     *  Does nothing when the refund is watched already. */
    private void watchStep(Trade t, Long paidId = null, Long auditId = null) {
        final Long tradeId = t.id
        final String state = t.state
        final Long at = t.updatedAt
        com.sboxmarket.config.SaleWatch.watch(transactionManager, t, true, false) {
            // The lock first, as in PurchaseService.buy.
            tradeRepository.findByIdForUpdate(tradeId)
            if (paidId != null) return transactionRepository.existsById(paidId)
            if (auditId != null) return auditLogRepository.existsById(auditId)
            tradeRepository.existsByIdAndStateAndUpdatedAt(tradeId, state, at)
        }
    }

    /** Refund the buyer wallet — shared by cancel() and the sweeper's banned-seller path. */
    private void refundBuyer(Trade t) {
        def buyerWallet = lockWallet(t.buyerWalletId)
        if (buyerWallet == null) {
            log.error("Trade #{} cancelled but buyer wallet {} does not exist: {} owed to user {} was NOT refunded",
                t.id, t.buyerWalletId, t.price, t.buyerUserId)
            auditService?.log(AuditService.MANUAL_PAYOUT_REQUIRED, null, t.buyerUserId, t.id,
                "Refund of \$${t.price} on trade #${t.id} not paid: buyer wallet ${t.buyerWalletId} not found")
            return
        }
        buyerWallet.balance = buyerWallet.balance + t.price
        walletRepository.save(buyerWallet)
        def refund = new Transaction(
            walletId:        buyerWallet.id,
            type:            'REFUND',
            status:          'COMPLETED',
            amount:          t.price,
            currency:        buyerWallet.currency,
            stripeReference: 'trade_cancel',
            description:     "Trade cancelled — refunded ${t.itemName}",
            listingId:       t.listingId
        )
        final Long refundId = transactionRepository.save(refund)?.id ?: refund.id
        final Long tradeId = t.id
        // A commit that gives no answer: the sold count, the bells and the bot's
        // return are still done if the refund is there. See PurchaseService.buy.
        com.sboxmarket.config.SaleWatch.watch(transactionManager, null, true, false) {
            tradeRepository.findByIdForUpdate(tradeId)
            transactionRepository.existsById(refundId)
        }
    }

    // ── Scheduled sweeper ────────────────────────────────────────────

    /**
     * Run {@code work} in a fresh REQUIRES_NEW transaction when a
     * PlatformTransactionManager is wired (production), otherwise run
     * it inline (Spock unit tests that build TradeService via the
     * property-map constructor without a Spring context).
     *
     * Used by the per-trade sweep helpers (release, autoCancelStaleSellerTrade,
     * autoCancelBannedSellerTrade) so a failing refundBuyer / wallet save /
     * transitionTo for ONE trade can't leave the row in a half-applied
     * state that the NEXT sweep tick would re-process — concretely, a
     * concurrent dispute on a stale-seller trade can cause the in-memory
     * Trade to fail optimistic-lock on transitionTo, AFTER refundBuyer has
     * already credited the buyer wallet. Without a real transaction the
     * wallet credit is committed in its own auto-commit tx and the next
     * sweep tick refunds the buyer a SECOND time. With this helper each
     * per-trade run is atomic — the refundBuyer rolls back with the
     * transitionTo failure, so the next sweep re-attempts cleanly.
     *
     * Mirrors BidService.runInIsolatedTx — the same self-invocation
     * gotcha that motivated batch 800's auction-settle isolation. The
     * @Transactional annotations on the protected helpers below were
     * dead code because every caller is `this.helper(...)` from the
     * outer @Scheduled sweep, which bypasses Spring's CGLIB proxy.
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

    /**
     * Run {@code work} after the caller's transaction commits — or
     * immediately when there is no active transaction (unit-test path,
     * or a non-transactional caller). Mirrors the helper of the same
     * name in NotificationService / AuditService / PriceHistoryService.
     *
     * Used for best-effort writes that LIVE INSIDE a @Transactional
     * trade method (cancel / autoCancelStaleSellerTrade /
     * autoCancelBannedSellerTrade) but must NEVER fail the parent.
     * `returnListingToSeller`'s `itemRepository.decrementTotalSold` is
     * the canonical case: the call mutates the catalogue counter for
     * the "Most Traded" sort — cosmetic, never load-bearing for the
     * cancel's correctness. The pre-fix try/catch swallowed the throw
     * locally, but Spring's @Modifying @Query proxy had already marked
     * the SHARED trade tx rollback-only on the way out — the cancel's
     * commit then exploded with UnexpectedRollbackException and the
     * refundBuyer wallet credit + listing return + CANCELLED transition
     * were ALL rolled back while the buyer's HTTP response said 200.
     * Catastrophic for a money-path call: the buyer "received" their
     * refund (per the API), then never actually got it.
     *
     * Deferring to afterCommit means the deferred UPDATE runs AFTER
     * the parent has durably committed: a failing counter bump can no
     * longer poison the parent, and the parent's row locks are
     * already released so the new tx extends no lock-hold window.
     * Runs in a fresh REQUIRES_NEW transaction (load-bearing — inside
     * afterCommit the original tx is committed with "no commit
     * following", so a plain REQUIRED save would join a spent tx and
     * never persist).
     */
    private void deferOrRun(Closure work) {
        if (transactionManager != null && TransactionSynchronizationManager.isSynchronizationActive()) {
            com.sboxmarket.config.AfterCommitWork.queueWrite(transactionManager, work)
        } else {
            try {
                work()
            } catch (Exception e) {
                log.warn("Best-effort write failed (no active tx): ${e.message}")
            }
        }
    }


    /**
     * Runs every 15 minutes. Any trade still sitting in PENDING_BUYER_CONFIRM
     * after `autoReleaseDays` gets auto-released to the seller. Buyers have
     * that window to click Confirm Receipt or open a dispute; after that we
     * treat silence as delivery.
     *
     * Safe to run concurrently — each trade is released inside its own
     * transaction, so one slow release doesn't delay the rest. Disputed
     * trades are skipped here and routed to staff via the admin panel.
     */
    /**
     * Auto-cancel sweeper for PENDING_SELLER_ACCEPT / PENDING_SELLER_SEND
     * trades where the seller has been silent past the response window.
     * Without this, an unresponsive seller can hold buyer funds in
     * escrow indefinitely — the confirm sweeper below only handles the
     * post-send tail. Refunds the buyer wallet, transitions to CANCELLED,
     * and pings both sides.
     *
     * Runs every 30 minutes, offset from the confirm sweeper so the two
     * don't contend on the trades table at the same tick.
     */
    @Scheduled(fixedDelay = 30L * 60L * 1000L, initialDelay = 10L * 60L * 1000L)
    void sweepStaleSellerResponse() {
        def cutoff = System.currentTimeMillis() - (sellerResponseDays * 24L * 60L * 60L * 1000L)
        def candidates = tradeRepository.findStaleSellerPending(cutoff)
        if (candidates.isEmpty()) return
        log.info("Trade sweeper (seller): ${candidates.size()} stale seller-pending trades found, auto-cancelling")
        candidates.each { trade ->
            try {
                // runInIsolatedTx so the per-trade @Transactional actually
                // takes effect — `this.autoCancelStaleSellerTrade(trade)`
                // is a self-invocation that bypasses Spring's CGLIB proxy,
                // so the annotation alone was a no-op (mirrors the
                // BidService.sweepExpired fix in batch 800). Without a
                // real tx, a refundBuyer wallet credit followed by a
                // transitionTo optimistic-lock failure left the buyer
                // credited but the trade still PENDING_SELLER_* — the
                // next sweep tick re-found it and DOUBLE-REFUNDED.
                runInIsolatedTx { autoCancelStaleSellerTrade(trade) }
            } catch (Exception e) {
                log.warn("Seller-response sweeper failed on ${trade.id}: ${e.message}")
            }
        }
    }

    /**
     * Slow-seller WARNING sweep — runs hourly, finds trades sitting
     * in PENDING_SELLER_ACCEPT / PENDING_SELLER_SEND for >24h that
     * haven't yet received a TRADE_SLOW_SELLER push (V35 column +
     * partial index). Pings the buyer with a heads-up so they have
     * time to chat with the seller / file a dispute / decide to wait
     * before the auto-cancel sweep kicks in at the 3-day mark.
     *
     * Idempotent — the partial index limits the work to un-warned
     * rows; setting `slowSellerWarnedAt` removes the row from the
     * candidate set on subsequent ticks.
     */
    /**
     * 48h-after-verification review nudge sweep. The initial REVIEW_REMINDER
     * push (TradeService.release) fires inline at verification time but a
     * buyer who walked away from the bell often misses it. This sweep
     * sends a SECOND nudge ~48h later — one-shot per trade, gated by the
     * V38 `review_nudge_sent_at` column + partial index, and only for
     * trades the buyer hasn't already reviewed (LEFT JOIN exclusion in the
     * repo query).
     *
     * Runs daily at offset to avoid contending with the other sweepers.
     */
    // Deliberately NOT @Transactional on the outer sweep. Mirrors the
    // fix BidService.sweepExpired adopted (batch 800): a per-row
    // `tradeRepository.save(trade)` that throws (e.g. an
    // OptimisticLockingFailureException from a concurrent
    // tradeRepository write touching the same row) would mark the
    // SHARED outer tx rollback-only — the per-row try/catch below
    // swallows the exception, but every reviewNudgeSentAt stamp the
    // sweep had already applied to SIBLING rows then silently reverts
    // on commit. Result: the next 24h tick re-finds those rows and
    // re-fires REVIEW_REMINDER pushes to buyers we already nudged — a
    // duplicate-notification leak the partial-index dedup was meant to
    // prevent. With the outer tx removed each per-row save commits in
    // its own auto-commit, so one bad row never poisons sibling stamps.
    @Scheduled(fixedDelay = 24L * 60L * 60L * 1000L, initialDelay = 30L * 60L * 1000L)
    void sweepReviewNudge() {
        // 48-hour threshold — gives a buyer two days after the trade
        // verifies before pinging again, but soon enough that the
        // experience is still fresh enough to write a useful review.
        def cutoff = System.currentTimeMillis() - (48L * 60L * 60L * 1000L)
        def candidates = tradeRepository.findReviewNudgeCandidates(cutoff)
        if (candidates.isEmpty()) return
        log.info("Review-nudge sweep: ${candidates.size()} verified-unreviewed trade(s) past 48h, re-nudging buyers")
        // Bulk lookup buyers once + filter banned (batch 329). Same
        // pattern as batch 320 for AUCTION_ENDING. A banned user can't
        // leave a review anyway (banGuard on leaveReview), so the nudge
        // is pure noise. Also still flip `reviewNudgeSentAt` for
        // banned-buyer trades so the sweep doesn't re-scan them.
        def buyerIds = candidates*.buyerUserId.findAll { it != null }.unique()
        def bannedBuyers = new HashSet<Long>()
        if (!buyerIds.isEmpty() && steamUserRepository != null) {
            try {
                steamUserRepository.findAllById(buyerIds).each {
                    if (Boolean.TRUE.equals(it.banned)) bannedBuyers.add(it.id)
                }
            } catch (Exception e) {
                log.warn("Review-nudge banned-filter lookup failed: ${e.message}")
            }
        }
        candidates.each { trade ->
            try {
                // Multi-pod claim (wave 129). Without it both pods fire
                // REVIEW_REMINDER + save() before either save lands — the
                // 48h "leave a review" nudge fires TWICE per trade,
                // defeating the per-trade "one nudge total" guarantee.
                // The conditional UPDATE stamps reviewNudgeSentAt only
                // WHERE it's still NULL and returns 1 to the winning
                // pod / 0 to the losing pod (also 0 if a buyer reviewed
                // out-of-band between sweeper read and claim — the
                // findReviewNudgeCandidates filter would have excluded
                // them next tick, but the claim closes the in-flight
                // window). Stamps even for banned buyers so the sweep
                // doesn't re-scan them every 24h.
                int claimed = tradeRepository.claimReviewNudge(trade.id, System.currentTimeMillis())
                if (claimed == 0) {
                    log.debug("Review-nudge claim lost for trade ${trade.id} — sibling pod or status change")
                    return
                }
                if (bannedBuyers.contains(trade.buyerUserId)) return
                notificationService?.push(trade.buyerUserId, 'REVIEW_REMINDER',
                    // Item, not seller: "your trade with Black Modern Watch" named the item as the trader.
                    "How did the trade go? · ${trade.itemName ?: 'your purchase'}".toString(),
                    "Two days since it cleared — leave a quick review while it's fresh. Takes 10 seconds.",
                    trade.id, "/stall/${trade.sellerUserId}?leaveReview=${trade.id}".toString())
            } catch (Exception e) {
                log.warn("Review-nudge push failed on trade ${trade.id}: ${e.message}")
            }
        }
    }

    /** Days a dispute may wait before staff are reminded, every day until it
     *  is settled. The money stays frozen meanwhile: only a person decides
     *  who gets it, so waiting longer must never settle it by itself. */
    @Value('${trade.dispute-reminder-days:3}') long disputeReminderDays = 3L

    /** Same setting StripeService holds sale money by. */
    @Value('${wallet.sale-withdrawal-hold-days:8}') long saleHoldDays = 8L

    @Scheduled(fixedDelay = 24L * 60L * 60L * 1000L, initialDelay = 40L * 60L * 1000L)
    void sweepWaitingDisputes() {
        long now = System.currentTimeMillis()
        long dayMs = 24L * 60L * 60L * 1000L
        def waiting = (tradeRepository.findByStateIn(['DISPUTED']) ?: [])
            .findAll { it.updatedAt != null && it.updatedAt <= now - disputeReminderDays * dayMs }
        if (waiting.isEmpty()) return
        def oldest = waiting.min { it.updatedAt }
        long days = (now - oldest.updatedAt).intdiv(dayMs)
        def frozen = waiting.inject(BigDecimal.ZERO) { BigDecimal a, t -> a + (t.price ?: BigDecimal.ZERO) }
        log.warn("{} dispute(s) waiting {}+ days for staff, oldest trade #{} ({} days)",
            waiting.size(), disputeReminderDays, oldest.id, days)
        steamUserRepository?.findByRole('ADMIN')?.each { admin ->
            // A restart runs this again within the day: one reminder is enough.
            if ((notificationRepository?.countRecentByKindAndRef(admin.id, 'TRADE_DISPUTED', oldest.id, now - 20L * 60L * 60L * 1000L) ?: 0L) > 0L) return
            notificationService?.safePush(admin.id, 'TRADE_DISPUTED',
                (waiting.size() == 1 ? '1 dispute is waiting for you' : "${waiting.size()} disputes are waiting for you").toString(),
                "${MoneyText.usd(frozen)} is frozen until they are settled. The oldest, trade #${oldest.id}, has waited ${days} days.".toString(),
                oldest.id, '/admin?tab=trades&filter=DISPUTED')
        }
    }

    // Deliberately NOT @Transactional — same per-batch poisoning
    // concern as sweepReviewNudge above. One per-row
    // `tradeRepository.save(trade)` that throws (concurrent
    // postMessage / dispute / sellerMarkSent mutating the same trade
    // → optimistic-lock failure) would mark the shared outer tx
    // rollback-only; the slowSellerWarnedAt stamp on every previously
    // processed sibling row would silently revert at commit time, and
    // the next hourly tick would re-fire TRADE_SLOW_SELLER +
    // TRADE_SELLER_NUDGE pushes to every buyer/seller in the batch.
    // Per-row auto-commit isolates the failure.
    @Scheduled(fixedDelay = 60L * 60L * 1000L, initialDelay = 5L * 60L * 1000L)
    void sweepSlowSellerWarning() {
        // 24-hour silence threshold — half of the seller-response
        // auto-cancel window so the buyer always gets >=1 ping before
        // the trade evaporates.
        def cutoff = System.currentTimeMillis() - (24L * 60L * 60L * 1000L)
        def candidates = tradeRepository.findSlowSellerUnwarned(cutoff)
        if (candidates.isEmpty()) return
        log.info("Slow-seller warning sweep: ${candidates.size()} trade(s) past 24h with no warning yet")
        // Batch 329 ban filter — banned buyers can't dispute or chat
        // anyway (banGuard on postMessage + dispute). Skip their pings
        // but still stamp the warning marker so the sweep doesn't
        // re-scan the same trade indefinitely.
        def buyerIds = candidates*.buyerUserId.findAll { it != null }.unique()
        def bannedBuyers = new HashSet<Long>()
        if (!buyerIds.isEmpty() && steamUserRepository != null) {
            try {
                steamUserRepository.findAllById(buyerIds).each {
                    if (Boolean.TRUE.equals(it.banned)) bannedBuyers.add(it.id)
                }
            } catch (Exception e) {
                log.warn("Slow-seller banned-filter lookup failed: ${e.message}")
            }
        }
        candidates.each { trade ->
            try {
                // Multi-pod claim (wave 129). Without it both pods stamp
                // slowSellerWarnedAt + fire TRADE_SLOW_SELLER (buyer) +
                // TRADE_SELLER_NUDGE (seller) — buyer AND seller both
                // receive the heads-up TWICE for one trade, defeating the
                // per-trade "one warning total" promise the partial index
                // dedup was meant to provide. The conditional UPDATE
                // stamps slowSellerWarnedAt only WHERE it's still NULL
                // and returns 1 to the winning pod / 0 to the losing pod.
                int claimed = tradeRepository.claimSlowSellerWarning(trade.id, System.currentTimeMillis())
                if (claimed == 0) {
                    log.debug("Slow-seller-warning claim lost for trade ${trade.id} — sibling pod or status change")
                    return
                }
                // Our bot holds the item: the wait is on it, not on the seller,
                // who has nothing to send.
                boolean botHeld = botDelivered(trade)
                def hoursIdle = Math.max(24L, (long) ((System.currentTimeMillis() - (trade.createdAt ?: trade.updatedAt ?: 0L)) / 3_600_000L))
                if (!bannedBuyers.contains(trade.buyerUserId)) {
                    notificationService?.push(trade.buyerUserId, 'TRADE_SLOW_SELLER',
                        // A seller who accepted has responded; the item is what's missing.
                        (botHeld ? "Trade #${trade.id} — the item hasn't been sent yet"
                            : "Trade #${trade.id} — seller hasn't ${trade.state == 'PENDING_SELLER_SEND' ? 'sent the item yet' : 'responded'}").toString(),
                        botHeld ? "Our bot holds ${trade.itemName ?: 'your item'} and sends you the Steam offer itself; it hasn't gone out in ${hoursIdle}h. If that doesn't change, the trade auto-cancels at the ${sellerResponseDays}-day mark and refunds you.".toString()
                            : "Idle ${hoursIdle}h on ${trade.itemName ?: 'your trade'}. Auto-cancels at the ${sellerResponseDays}-day mark and refunds you, so you don't have to do anything. You can ask the seller in the trade chat.",
                        trade.id, "/profile?tab=trades&openChat=${trade.id}".toString())
                }
                // Seller-side nudge (batch 563). The existing warning only
                // pings the BUYER ("your seller is slow") — the seller
                // themselves might have genuinely forgotten. One push at
                // the 24h mark, keyed on the same sweeper so both sides
                // see the "your turn to act" prompt simultaneously. The
                // `slowSellerWarnedAt` stamp above guards against repeat
                // nudges on every sweep tick. Skipped when the seller is
                // banned (banned users can't accept / send anyway).
                if (trade.sellerUserId != null && !botHeld) {
                    def sellerBanned = false
                    try {
                        def seller = steamUserRepository?.findById(trade.sellerUserId)?.orElse(null)
                        sellerBanned = seller != null && Boolean.TRUE.equals(seller.banned)
                    } catch (Exception ignore) { /* conservatively push */ }
                    if (!sellerBanned) {
                        try {
                            notificationService?.push(trade.sellerUserId, 'TRADE_SELLER_NUDGE',
                                "Buyer is waiting · ${trade.itemName ?: 'Trade ' + trade.id}",
                                "You've had this trade for ${hoursIdle}h. ${trade.state == 'PENDING_SELLER_ACCEPT' ? 'Accept & send a Steam trade offer' : 'Send the Steam trade offer'} now, or it auto-cancels at the ${sellerResponseDays}-day mark and refunds the buyer.",
                                trade.id, "/profile?tab=trades&openChat=${trade.id}".toString())
                        } catch (Exception e) {
                            log.warn("Seller-nudge push failed on trade ${trade.id}: ${e.message}")
                        }
                        mailAbout(trade, trade.sellerUserId) { u ->
                            emailService.sendSellerNudge(u.email, u.displayName, trade.itemName, trade.price,
                                trade.state == 'PENDING_SELLER_SEND', trade.id)
                        }
                    }
                }
            } catch (Exception e) {
                log.warn("Slow-seller warning push failed on trade ${trade.id}: ${e.message}")
            }
        }
    }

    /** An email that goes with a bell about {@code trade}; never breaks the caller. */
    private void mailAbout(Trade trade, Long userId, Closure send) {
        try {
            def u = userId == null ? null : steamUserRepository?.findById(userId)?.orElse(null)
            if (u != null && emailService?.canSendTo(u, 'TRADES')) send(u)
        } catch (Exception e) {
            log.warn("Email about trade ${trade?.id} to user ${userId} failed: ${e.message}")
        }
    }

    /**
     * The last day before {@link #sweepPendingConfirm} pays the seller: the
     * buyer is told once, by bell and email. Bot deliveries are left out, silence
     * never pays those. The claim, unique in the database and saved together with
     * the bell, keeps it to once; a claim outlives that day (kept 48h).
     */
    @Scheduled(fixedDelay = 30L * 60L * 1000L, initialDelay = 7L * 60L * 1000L)
    void sweepConfirmSoon() {
        if (autoReleaseDays < 2 || confirmSoonClaims == null) return
        long dayMs = 24L * 60L * 60L * 1000L
        long end = System.currentTimeMillis() - autoReleaseDays * dayMs
        (tradeRepository.findPendingConfirmOlderThan(end + dayMs) ?: []).each { Trade trade ->
            if (trade.updatedAt <= end || botDelivered(trade) || botOfferAwaitingAcceptance(trade)) return
            // Of a banned seller's sale nothing is released: it is refunded.
            if (trade.sellerUserId != null && banGuard.isBanned(trade.sellerUserId)) return
            String claim = "confirm_soon:${trade.id}:${trade.updatedAt}".toString()
            try {
                if (confirmSoonClaims.existsBySignature(claim)) return
                runInIsolatedTx {
                    confirmSoonClaims.saveAndFlush(new com.sboxmarket.model.FraudSignalClaim(
                        signature: claim, claimedAt: System.currentTimeMillis()))
                    notificationService?.safePush(trade.buyerUserId, 'TRADE_SENT',
                        "Did it arrive? · ${trade.itemName ?: "trade #${trade.id}"}".toString(),
                        "In less than a day ${MoneyText.usd(trade.price)} is released to the seller automatically. If the item is missing or wrong, open a dispute before then.".toString(),
                        trade.id, '/profile?tab=trades')
                    mailAbout(trade, trade.buyerUserId) { u ->
                        emailService.sendConfirmSoon(u.email, u.displayName, trade.itemName, trade.price, trade.id)
                    }
                }
            } catch (org.springframework.dao.DataIntegrityViolationException ignore) {
                // Another server told them.
            } catch (Exception e) {
                log.warn("Confirm-soon reminder failed on trade ${trade.id}: ${e.message}")
            }
        }
    }

    /** Per-trade body for the seller-timeout sweep. Invoked from
     *  sweepStaleSellerResponse via runInIsolatedTx, which provides
     *  the REQUIRES_NEW transaction that the @Transactional annotation
     *  on this protected method previously promised but never delivered
     *  (Spring's CGLIB proxy is bypassed on self-invocation, so the
     *  annotation alone was a no-op). With the per-trade tx in place,
     *  the refundBuyer + returnListingToSeller + CANCELLED transition
     *  are atomic — a transitionTo failure (e.g., optimistic-lock from
     *  a concurrent dispute) rolls back the buyer wallet credit, so the
     *  next sweep tick cannot DOUBLE-REFUND. The @Transactional stays
     *  for any future external caller that would actually go through
     *  the proxy. */
    @Transactional
    protected void autoCancelStaleSellerTrade(Trade trade) {
        lockTrade(trade)
        // A bot offer is out (or was accepted): refunding now could leave the
        // buyer with the item and the money. Hold it for staff instead.
        if (botOfferInFlight(trade)) {
            parkUndeliveredTrade(trade)
            return
        }
        // Trade Protection arbiter (batch 1083) — mirror cancel(): hold the
        // protection row lock while deciding refund-vs-skip so a concurrent
        // dispute autoClaim (its own committed REQUIRES_NEW credit, which the
        // Trade @Version does NOT cover) can't double-refund the buyer. The
        // arbiter runs in THIS sweeper's runInIsolatedTx tx (REQUIRED joins
        // it), so the lock spans refundBuyer + transitionTo. true = autoClaim
        // already paid → skip; false = cover was ACTIVE (now consumed→EXPIRED
        // under the lock) or unprotected → ordinary escrow refund. Best-effort:
        // a protection hiccup falls through to refund (a missed skip is staff-
        // clawback-recoverable; a missed refund on an unrefunded buyer is not).
        boolean alreadyPaidByProtection = false
        try {
            alreadyPaidByProtection =
                tradeProtectionService?.lockAndExpireIfActiveOrReportClaimed(trade.id) ?: false
        } catch (Exception e) {
            log.warn("Protection lock/check failed for auto-cancelling stale trade ${trade.id} — " +
                "falling through to escrow refund: ${e.message}")
        }
        if (!alreadyPaidByProtection) refundBuyer(trade)
        returnListingToSeller(trade)
        trade.note = "Automatically cancelled — not sent within ${sellerResponseDays} days"
        trade.settledAt = System.currentTimeMillis()
        trade.cancelledBy = 'SELLER_TIMEOUT'
        transitionTo(trade, 'CANCELLED')
        // Batch 631: both sides migrated to safePush — a bell failure
        // must not roll back the refundBuyer + returnListingToSeller
        // steps above. The helper handles the swallow + log internally.
        if (trade.buyerUserId != null) {
            notificationService?.safePush(trade.buyerUserId, 'TRADE_CANCELLED',
                "Trade auto-cancelled · refund issued · ${trade.itemName ?: 'item'}".toString(),
                "The item was not sent within ${sellerResponseDays} days. ${refundLine(trade, alreadyPaidByProtection)}".toString(),
                trade.id, '/profile?tab=trades')
        }
        if (trade.sellerUserId != null) {
            notificationService?.safePush(trade.sellerUserId, 'TRADE_CANCELLED',
                "Trade auto-cancelled · ${trade.itemName ?: 'item'}",
                "We cancelled this trade because it wasn't sent within ${sellerResponseDays} days, and refunded the buyer.",
                trade.id, '/profile?tab=trades')
        }
        // Auto-cancel email fan-out (batch 573). Buyer gets "your
        // refund is back"; seller gets the cancel reason. The seller's
        // where-to-relist line is added by EmailService.sendTradeCancelled
        // itself (Steam tab or Platform Inventory), so the reason does not
        // repeat it. "Wasn't sent" covers a seller who never accepted, one
        // who accepted but never sent, and a bot that failed to deliver.
        fireTradeCancelledEmail(trade,
            "The item was not sent within ${sellerResponseDays} days — your wallet has been refunded.",
            'buyer')
        fireTradeCancelledEmail(trade,
            "This trade was cancelled because it wasn't sent within ${sellerResponseDays} days, and the buyer was refunded.",
            'seller')
        auditService?.log(AuditService.TRADE_AUTO_CANCELLED, null, trade.sellerUserId, trade.id,
            "Seller-response timeout after ${sellerResponseDays}d")
        // Trade Protection cover is consumed by the arbiter at the TOP of
        // this method (lockAndExpireIfActiveOrReportClaimed flips ACTIVE→
        // EXPIRED under the lock, or reports CLAIMED so we skipped the double
        // refund) — no separate expire() needed.
    }

    /**
     * Median ship-time (ms) for a seller across VERIFIED trades in the
     * last {@code lookbackDays} days (batch 550). Drives the
     * "Typically ships in ~N hours" stat on the public stall page.
     *
     * Returns null if fewer than 3 samples are available — one lucky fast
     * ship shouldn't advertise a misleading headline. Median instead of
     * mean because a single day-long wait from the one seller who went on
     * holiday would skew the mean badly.
     */
    Long typicalShipMs(Long sellerUserId, int lookbackDays = 90) {
        if (sellerUserId == null) return null
        typicalShipMsBulk([sellerUserId], lookbackDays)[sellerUserId]
    }

    /**
     * Bulk companion to {@link #typicalShipMs} — collapses N per-seller
     * SQL round-trips into a single IN-clause query. Drives
     * {@code /api/sellers/ship-times?ids=...}: the controller used to
     * loop {@code parsed.each { uid -> typicalShipMs(uid) }}, which at
     * the 200-id cap fired up to 200 separate queries on every
     * marketplace-grid load.
     *
     * Same per-seller semantics: median over verified trades in the
     * lookback window, omitted when fewer than 3 samples (the noise
     * floor that {@code typicalShipMs} enforces). Sellers with no
     * qualifying trades are absent from the returned map so callers
     * can render "unknown" the same way the per-seller path does.
     */
    Map<Long, Long> typicalShipMsBulk(Collection<Long> sellerUserIds, int lookbackDays = 90) {
        Map<Long, Long> out = [:]
        if (sellerUserIds == null || sellerUserIds.isEmpty()) return out
        def ids = sellerUserIds.findAll { it != null }.toSet()
        if (ids.isEmpty()) return out
        try {
            shipFiguresOf(ids, lookbackDays).each { uid, f -> if (f.median != null) out[uid] = f.median }
        } catch (Exception e) {
            log.debug("typicalShipMsBulk lookup failed: ${e.message}")
        }
        out
    }

    private final com.sboxmarket.util.SellerFigureCache<Map> shipFigures = new com.sboxmarket.util.SellerFigureCache<>()
    private final com.sboxmarket.util.SellerFigureCache<Map> deliveryFigures = new com.sboxmarket.util.SellerFigureCache<>()

    private Map<Long, Map> shipFiguresOf(Collection<Long> ids, int days) {
        timeFigures(shipFigures, ids, days) { ask, since -> tradeRepository.findRecentShipMsForSellers(ask, since) }
    }

    /** `median` (null under 3 samples) and `samples` per seller with any, from
     *  `[seller, ms, buyer]` rows. A big seller's are up to 30 s old
     *  (SellerFigureCache). */
    private static Map<Long, Map> timeFigures(com.sboxmarket.util.SellerFigureCache<Map> cache, Collection<Long> ids,
                                              int days, Closure<List<Object[]>> read) {
        Map<Long, Map> out = [:]
        Set<Long> ask = [] as Set
        ids.each { id ->
            def known = cache.get("$id/$days")
            if (known != null) out[id] = known else ask << id
        }
        if (ask.isEmpty()) return out
        def rows = (read(ask, System.currentTimeMillis() - (days * 24L * 60L * 60L * 1000L)) ?: []) as List<Object[]>
        def medians = medianPerSeller(rows)
        rows.countBy { it[0] as Long }.each { uid, n ->
            if (uid == null) return
            def f = [median: medians[uid], samples: n]
            cache.put("$uid/$days", f, n as long)
            out[uid] = f
        }
        out
    }

    /**
     * Median delivery time (ms) per seller: from the sale to the moment the
     * buyer had the item (deliveredAt, set by buyerConfirm), over VERIFIED
     * trades in the last {@code lookbackDays} days. Same rules as
     * {@link #typicalShipMsBulk}: median, omitted under 3 samples, sellers
     * with nothing measured are absent so the UI shows "-".
     */
    Map<Long, Long> typicalDeliveryMsBulk(Collection<Long> sellerUserIds, int lookbackDays = 90) {
        Map<Long, Long> out = [:]
        if (sellerUserIds == null || sellerUserIds.isEmpty()) return out
        def ids = sellerUserIds.findAll { it != null }.toSet()
        if (ids.isEmpty()) return out
        try {
            timeFigures(deliveryFigures, ids, lookbackDays) { ask, since ->
                tradeRepository.findRecentDeliveryMsForSellers(ask, since)
            }.each { uid, f -> if (f.median != null) out[uid] = f.median }
        } catch (Exception e) {
            log.debug("typicalDeliveryMsBulk lookup failed: ${e.message}")
        }
        out
    }

    /** {@code [seller, ms, buyer]} rows to one median per seller, absent under
     *  3 samples. Each buyer counts once (the median of theirs): one account
     *  buying cheap items and confirming days late set the figure alone. */
    @groovy.transform.CompileStatic
    private static Map<Long, Long> medianPerSeller(List<Object[]> rows) {
        Map<Long, Integer> samples = [:]
        Map<Long, Map<Object, List<Long>>> perBuyer = [:]
        for (Object[] r : rows) {   // a big seller has tens of thousands of these
            if (r[0] == null || r[1] == null) continue
            Long uid = ((Number) r[0]).longValue(), ms = ((Number) r[1]).longValue()
            if (ms < 0L) continue
            samples.merge(uid, 1, Integer.&sum)
            perBuyer.computeIfAbsent(uid) { [:] as Map<Object, List<Long>> }
                    .computeIfAbsent(r[2]) { [] as List<Long> }.add(ms)
        }
        Map<Long, Long> out = [:]
        perBuyer.each { Long uid, Map<Object, List<Long>> buyers ->
            if (samples[uid] >= 3) out[uid] = median(buyers.values().collect { List<Long> mine -> median(mine) })
        }
        out
    }

    @groovy.transform.CompileStatic
    private static Long median(List<Long> values) {
        def v = values.sort(false)
        int mid = v.size().intdiv(2)
        v.size() % 2 == 1 ? v[mid] : (v[mid - 1] + v[mid]).intdiv(2) as Long
    }

    /** Sample count backing {@link #typicalShipMs} — so the UI can render
     *  "based on N trades" for transparency. Returns 0 for an unknown or
     *  zero-volume seller. */
    int typicalShipSampleCount(Long sellerUserId, int lookbackDays = 90) {
        if (sellerUserId == null) return 0
        try {
            return (shipFiguresOf([sellerUserId], lookbackDays)[sellerUserId]?.samples ?: 0) as int
        } catch (Exception ignored) {
            return 0
        }
    }

    /** Steam offer states that mean the buyer actually took the item. Anything
     *  else — active, sent, needs_confirmation, in escrow, declined, expired —
     *  means they have not. */
    static final List<String> ACCEPTED_OFFER_STATES =
            ['accepted', 'delivered', 'verified'].asImmutable()

    /**
     * POSITIVE evidence only: the Steam offer state recorded against this
     * trade when — and only when — that state means the buyer took the item.
     * Returns the state itself ({@code 'accepted'} / {@code 'delivered'} /
     * {@code 'verified'}) so callers can name the evidence in an audit row,
     * and {@code null} for every other answer.
     *
     * ── Why this is NOT {@code !botOfferAwaitingAcceptance(t)} ────────────
     * There are THREE epistemic states here and negating a two-valued
     * predicate collapses two of them:
     *
     *   received      an offer row in an ACCEPTED_OFFER_STATES state.
     *   not received  an offer row in any other state.
     *   cannot tell   no offer row, no repository, or a read that threw.
     *
     * {@code botOfferAwaitingAcceptance} answers a different question —
     * "may I release the SELLER's money?" — and there both "not received"
     * and "cannot tell" must HOLD, so it folds them together and returns
     * true for both. Negating it would therefore return "received" for
     * "cannot tell", and the caller that refuses a protection payout on
     * "received" would refuse it for every manual trade, every deployment
     * with no delivery log wired, and every transient database blip. That
     * is the opposite mistake to the one the escrow fix corrected, and it is
     * the worse one: holding a seller's money for review inconveniences a
     * seller, while refusing the cover strands a defrauded buyer with
     * nothing, which is the exact event the cover is sold against.
     *
     * So this method fails OPEN. Every unknown returns null and the claim
     * proceeds.
     *
     * Deliberately NOT gated on {@code steamTradeBotService.enabled}: the
     * evidence is the recorded acceptance, not the current configuration.
     * An accepted offer row means Steam told us this buyer took this item,
     * and unsetting STEAM_BOT_BASE_URL afterwards does not un-receive it —
     * gating on the flag would put a money control behind an env var, which
     * is how the delivery defect above stayed invisible in the first place.
     * With no bot there are no offer rows anyway, so this costs nothing.
     */
    /** True when the bot has sent a Steam offer for this trade that has not
     *  failed (declined / expired / canceled): the buyer can still take, or
     *  has taken, the item. False with no delivery log or no offer row. */
    /** True when our bot holds this trade's skin and delivers it. Unreadable
     *  custody counts as manual, so the stricter buyer-cancel rule applies. */
    protected boolean botDelivered(Trade t) {
        try {
            // The bot has already tried an offer for this trade.
            if (t?.id != null && steamDeliveryAttemptRepository != null) {
                def rows = steamDeliveryAttemptRepository.findLatestWithOffer(
                        t.id, org.springframework.data.domain.PageRequest.of(0, 1))
                if (rows != null && !rows.isEmpty()) return true
            }
            if (t?.listingId == null || steamEscrowService == null) return false
            def ids = steamEscrowService.botDeliveredListingIds([t.listingId])
            return ids != null && ids.contains(t.listingId)
        } catch (Exception e) {
            log.warn("Trade #{}: bot custody unreadable ({}) while checking buyer cancel", t?.id, e.message)
            return false
        }
    }

    protected boolean botOfferInFlight(Trade t) {
        try {
            if (t?.id == null || steamDeliveryAttemptRepository == null) return false
            def rows = steamDeliveryAttemptRepository.findLatestWithOffer(
                    t.id, org.springframework.data.domain.PageRequest.of(0, 1))
            if (rows == null || rows.isEmpty()) return false
            String state = rows.get(0)?.offerState?.toLowerCase()
            return !(state in SteamBotResult.TERMINAL_FAILURE_STATES)
        } catch (Exception e) {
            log.warn("Trade #{}: delivery log unreadable ({}) while checking for a live bot offer", t?.id, e.message)
            return false
        }
    }

    /** Before a protection auto-claim pays a disputing buyer: true unless the
     *  trade has an ACTIVE cover and our bot's delivery offer is accepted or
     *  could not be cancelled. An unprotected trade's offer is left alone. */
    private boolean deliveryOfferDeadBeforeClaim(Trade t) {
        if (botDeliveryOfferGuard == null || tradeProtectionService == null) return true
        try {
            if (tradeProtectionService.findForTrade(t.id)?.status != com.sboxmarket.model.TradeProtection.ACTIVE) return true
        } catch (Exception e) {
            return true
        }
        def r = botDeliveryOfferGuard.cancelLiveOffer(t)
        if (!r.safeToRefund) log.warn("Trade #{}: protection auto-claim withheld, bot delivery offer {}", t.id, r)
        return r.safeToRefund
    }

    protected String acceptedDeliveryStateFor(Trade t) {
        try {
            if (t?.id == null) return null
            // Not wired => cannot tell => pay. (Contrast the sweep, where the
            // same absence HOLDS: opposite question, opposite safe default.)
            if (steamDeliveryAttemptRepository == null) return null
            def rows = steamDeliveryAttemptRepository.findLatestWithOffer(
                    t.id, org.springframework.data.domain.PageRequest.of(0, 1))
            // No offer row => the bot never shipped this one => a manual trade
            // we cannot check => cannot tell => pay.
            if (rows == null || rows.isEmpty()) return null
            String state = rows.get(0)?.offerState?.toLowerCase()
            return (state in ACCEPTED_OFFER_STATES) ? state : null
        } catch (Exception e) {
            log.warn("Trade #{}: delivery log unreadable ({}) — receipt UNKNOWN, so the " +
                    "protection claim proceeds rather than being refused on an unknown",
                    t?.id, e.message)
            return null
        }
    }

    /**
     * True when the BOT sent this trade's Steam offer and Steam has never
     * reported the buyer accepting it.
     *
     * ── Why the auto-release sweep has to ask ─────────────────────────────
     * {@code sweepPendingConfirm} released funds purely on the buyer being
     * silent for {@code autoReleaseDays}. That is a sound rule for a manual
     * trade — the seller says they sent it, we have no way to check, and a
     * silent buyer cannot hold the seller's money hostage forever.
     *
     * It is NOT a sound rule for a bot-driven trade, because there we CAN
     * check. {@code SteamDeliveryService} polls the Steam offer and knows
     * whether the buyer accepted; if the trade is still sitting in
     * PENDING_BUYER_CONFIRM at the deadline, we affirmatively know they did
     * not. Releasing then paid the seller in full for an item still sitting in
     * our own bot's inventory, took the buyer's money, and delivered nothing —
     * with the Steam offer quietly expiring at day 14, six days after the
     * money was gone.
     *
     * "We sent an offer" and "the buyer has the item" are different facts.
     * Only the second one may release money.
     *
     * Fails CLOSED: if the delivery log cannot be read while the bot is live,
     * we hold rather than pay out on an unknown. When no bot is configured at
     * all (the launch configuration) no trade can be bot-driven, so this is
     * always false and the sweep behaves exactly as it always has.
     */
    protected boolean botOfferAwaitingAcceptance(Trade t) {
        if (t?.id == null) return false
        // No bot => no bot-driven trades => legacy behaviour, untouched.
        if (steamTradeBotService == null || !steamTradeBotService.enabled) return false
        // Bot live, delivery log NOT WIRED. This used to `return false` — pay
        // the seller — three lines above a catch block that returns true for
        // the same question. Unreadable-because-it-threw and
        // unreadable-because-it-is-absent are one epistemic state ("I cannot
        // tell whether the buyer got the item") and they had opposite money
        // outcomes; the docstring's "Fails CLOSED" was true of only one of
        // them. The bot being enabled is exactly what makes releasing wrong
        // here: we have already established that this deployment has
        // bot-driven trades whose acceptance we are meant to positively
        // observe, and we have just lost the only place that records it.
        if (steamDeliveryAttemptRepository == null) {
            log.warn("Trade #{}: bot escrow is live but the delivery log is not wired — holding " +
                    "escrow rather than auto-releasing on an unverified delivery", t.id)
            return true
        }
        List rows
        try {
            rows = steamDeliveryAttemptRepository.findLatestWithOffer(
                    t.id, org.springframework.data.domain.PageRequest.of(0, 1))
        } catch (Exception e) {
            log.warn("Trade #{}: delivery log unreadable ({}) — holding escrow rather than " +
                    "auto-releasing on an unverified delivery", t.id, e.message)
            return true
        }
        // No offer row => the bot never sent one => this is a manual trade the
        // seller shipped themselves. The silence rule still applies to it.
        if (rows == null || rows.isEmpty()) return false
        String state = rows.get(0)?.offerState?.toLowerCase()
        return !(state in ACCEPTED_OFFER_STATES)
    }

    /**
     * The bot sent an offer, the buyer never accepted it, and the auto-release
     * deadline has passed. Do NOT pay the seller — park the trade in DISPUTED
     * so the money stays in escrow and a human decides.
     *
     * DISPUTED specifically because it is (a) an existing state with an
     * existing staff adjudication queue, (b) money-neutral, and (c) outside
     * this sweep's candidate query — so the trade is handled once rather than
     * re-notified every 15 minutes forever.
     */
    @Transactional
    protected void parkUndeliveredTrade(Trade trade) {
        lockTrade(trade)
        trade.note = "Delivery unverified — our bot sent the Steam trade offer but the buyer " +
                "never accepted it within ${autoReleaseDays} days. Escrow held for review."
        transitionTo(trade, 'DISPUTED')
        auditService?.log(AuditService.TRADE_DISPUTED, null, trade.sellerUserId, trade.id,
                "Auto-held after ${autoReleaseDays}d: Steam offer sent but never accepted — " +
                "funds NOT released, item still in bot custody")
        notificationService?.safePush(trade.buyerUserId, 'TRADE_DISPUTED',
                "Action needed · ${trade.itemName ?: 'your trade'}",
                "You never accepted the Steam trade offer for this purchase, so we have not paid " +
                "the seller. Your funds are still held. Contact support to complete or refund it.",
                trade.id, '/profile?tab=trades')
        notificationService?.safePush(trade.sellerUserId, 'TRADE_DISPUTED',
                "On hold · ${trade.itemName ?: 'your trade'}",
                "The buyer never accepted the Steam trade offer, so this sale is on hold for " +
                "review rather than being auto-released. Your item has not left our escrow.",
                trade.id, '/profile?tab=trades')
        emailSaleOnHold(trade, "The buyer never accepted our bot's Steam trade offer. Your item is safe with our bot.")
        mailAbout(trade, trade.buyerUserId) { u ->
            emailService.sendPurchaseOnHold(u.email, u.displayName, trade.itemName, trade.price, trade.id)
        }
        // The seller is told staff will review it, so staff have to hear of it.
        steamUserRepository?.findByRole('ADMIN')?.each { admin ->
            notificationService?.safePush(admin.id, 'TRADE_DISPUTED',
                "Trade on hold · ${trade.itemName ?: "trade #${trade.id}"}".toString(),
                "The buyer never accepted our bot's Steam offer on trade #${trade.id}. ${MoneyText.usd(trade.price)} is held until staff refund or release it.".toString(),
                trade.id, '/admin?tab=trades&filter=DISPUTED')
        }
        log.warn("Trade #{} held at auto-release: bot offer never accepted by buyer {} — " +
                "seller NOT credited, item still in custody", trade.id, trade.buyerUserId)
    }

    @Scheduled(fixedDelay = 15L * 60L * 1000L, initialDelay = 5L * 60L * 1000L)
    void sweepPendingConfirm() {
        def cutoff = System.currentTimeMillis() - (autoReleaseDays * 24L * 60L * 60L * 1000L)
        // Narrow the candidate set in the query itself so the sweeper
        // doesn't pull every PENDING_BUYER_CONFIRM trade into memory on
        // each 15-minute tick. `findPendingConfirmOlderThan` uses the
        // existing idx_trades_state index + a cheap updatedAt filter.
        def candidates = tradeRepository.findPendingConfirmOlderThan(cutoff)
        if (candidates.isEmpty()) return
        log.info("Trade sweeper: ${candidates.size()} stale trades found, auto-releasing")
        candidates.each { trade ->
            try {
                // If the seller was banned mid-trade, refund the buyer instead
                // of releasing funds to a sanctioned account.
                if (trade.sellerUserId != null && banGuard.isBanned(trade.sellerUserId)) {
                    log.info("Trade #{} seller is banned — auto-cancelling with buyer refund instead of release", trade.id)
                    // runInIsolatedTx so the per-trade @Transactional on
                    // autoCancelBannedSellerTrade actually takes effect —
                    // self-invocation bypasses Spring's CGLIB proxy, so
                    // the annotation alone was a no-op. Without a real
                    // tx, the refundBuyer + returnListingToSeller saves
                    // committed in their own auto-commit transactions
                    // even when the trailing transitionTo failed (e.g.,
                    // optimistic-lock from a concurrent dispute), leaving
                    // the buyer credited but the trade still
                    // PENDING_BUYER_CONFIRM — the next sweep tick
                    // re-found it and DOUBLE-REFUNDED.
                    runInIsolatedTx { autoCancelBannedSellerTrade(trade) }
                } else if (botOfferAwaitingAcceptance(trade)) {
                    // The bot SENT a Steam offer and the buyer never accepted
                    // it. Silence is not evidence of delivery here — it is
                    // evidence of NON-delivery, because for a bot-driven trade
                    // acceptance is something we positively observe. Releasing
                    // would pay the seller in full for an item still sitting in
                    // our own bot's inventory.
                    runInIsolatedTx { parkUndeliveredTrade(trade) }
                } else {
                    // autoRelease=true fires the buyer-side email
                    // (batch 601) — the 8-day-silent buyer probably
                    // isn't checking the bell.
                    // runInIsolatedTx so the @Transactional on
                    // release() actually engages — without it,
                    // transitionTo's trade.save (committing VERIFIED)
                    // and the seller wallet credit each ran in their
                    // own auto-commit, so a crash between them left
                    // the trade VERIFIED but the seller uncredited
                    // (or vice versa on the very next attempt).
                    runInIsolatedTx { lockTrade(trade); release(trade, true) }
                    // actor=null (the sweeper is the system, no human
                    // acted), subject=sellerUserId (the party most
                    // affected by the action — they got paid). Pre-fix
                    // the subject was also null, so the row was invisible
                    // to ProfileController /security-activity (filters
                    // via auditLogRepository.bySubject on subjectUserId
                    // = uid). Same null/null bug class WITHDRAW_REQUESTED
                    // (StripeService:547) + DEPOSIT_COMPLETE (line 1326)
                    // were closed for in commit de40340 / this commit;
                    // TRADE_AUTO_RELEASED was the matching outlier on the
                    // trade-sweep path. Mirrors the sibling
                    // TRADE_AUTO_CANCELLED's actor=null, subject=
                    // sellerUserId pattern (line 1573).
                    auditService?.log(AuditService.TRADE_AUTO_RELEASED, null, trade.sellerUserId, trade.id,
                        "Auto-released after ${autoReleaseDays}d no-confirm window")
                }
            } catch (Exception e) {
                log.warn("Trade sweeper failed on ${trade.id}: ${e.message}")
            }
        }
    }

    /** Per-trade body for the banned-seller branch of the auto-release
     *  sweep. Invoked from sweepPendingConfirm via runInIsolatedTx, which
     *  provides the REQUIRES_NEW transaction this needs. The @Transactional
     *  annotation alone was previously dead code: the sweep loop calls
     *  `this.autoCancelBannedSellerTrade(trade)`, and Spring's CGLIB proxy
     *  is bypassed on self-invocation — see the runInIsolatedTx docstring.
     *  With the per-trade tx in place, the refundBuyer + returnListingToSeller +
     *  CANCELLED transition are atomic, so a transitionTo failure
     *  (optimistic-lock) cannot leave the buyer credited while the trade
     *  stays in PENDING_BUYER_CONFIRM for the next tick to refund again. */
    @Transactional
    protected void autoCancelBannedSellerTrade(Trade trade) {
        lockTrade(trade)
        // Same rule as cancel(): no refund while the bot's Steam offer could
        // still be (or was) accepted. Held for staff instead.
        def offer = botDeliveryOfferGuard?.cancelLiveOffer(trade)
        if (offer != null && !offer.safeToRefund) {
            log.warn("Trade #{}: banned-seller refund withheld, bot delivery offer {}", trade.id, offer)
            parkUndeliveredTrade(trade)
            return
        }
        // Trade Protection arbiter (batch 1083) — same fix as
        // autoCancelStaleSellerTrade: hold the protection row lock while
        // deciding refund-vs-skip so a concurrent dispute autoClaim can't
        // double-refund the buyer. Mirrors cancel(); see it for full rationale.
        boolean alreadyPaidByProtection = false
        try {
            alreadyPaidByProtection =
                tradeProtectionService?.lockAndExpireIfActiveOrReportClaimed(trade.id) ?: false
        } catch (Exception e) {
            log.warn("Protection lock/check failed for auto-cancelling banned-seller trade ${trade.id} — " +
                "falling through to escrow refund: ${e.message}")
        }
        if (!alreadyPaidByProtection) refundBuyer(trade)
        returnListingToSeller(trade)
        trade.note = "Automatically cancelled — seller account banned"
        trade.settledAt = System.currentTimeMillis()
        trade.cancelledBy = 'SELLER_BANNED'
        transitionTo(trade, 'CANCELLED')
        notificationService?.safePush(trade.buyerUserId, 'TRADE_CANCELLED',
            "Trade cancelled · refund issued · ${trade.itemName ?: 'item'}".toString(),
            "${refundLine(trade, alreadyPaidByProtection)} ${trade.note}".toString(), trade.id, '/profile?tab=trades')
        auditService?.log(AuditService.TRADE_AUTO_CANCELLED, null, trade.sellerUserId, trade.id,
            "Seller banned — auto-cancelled after ${autoReleaseDays}d window")
        // Trade Protection cover is consumed by the arbiter at the top of
        // this method (see autoCancelStaleSellerTrade) — no separate expire().
    }
}

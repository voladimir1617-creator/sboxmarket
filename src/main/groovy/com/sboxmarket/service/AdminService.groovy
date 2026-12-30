package com.sboxmarket.service

import com.sboxmarket.util.MoneyText
import com.sboxmarket.util.StaffNotes
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.SupportMessage
import com.sboxmarket.model.SupportTicket
import com.sboxmarket.model.Transaction
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.BidRepository
import com.sboxmarket.repository.BuyOrderRepository
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.OfferRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.SupportMessageRepository
import com.sboxmarket.repository.SupportTicketRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.security.AdminAuthorization
import com.sboxmarket.service.security.BanGuard
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.context.annotation.Lazy
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional

/**
 * Central service for every privileged operation. AdminController is a thin
 * HTTP adapter that delegates to one method per endpoint here.
 *
 * Admin elevation:
 * - Users start as role="USER".
 * - First user whose steamId64 matches the `admin.bootstrap-steam-ids` env var
 *   (comma-separated) is auto-promoted on login — see `promoteBootstrapAdmin`.
 * - Any existing admin can grant/revoke via `grantAdmin` / `revokeAdmin`.
 *
 * Ban semantics: a banned user can still log in (so they can read the ban
 * reason and open a support ticket to appeal) but every state-changing
 * endpoint in the app MUST call `assertNotBanned(userId)` first.
 */
@Service
@Slf4j
class AdminService {

    /** Ban reason stamped on an account erased at the user's request. Sign-in
     *  checks it so a deleted account is not revived by logging in again. */
    static final String DELETED_BAN_REASON = 'Account deleted at user request'


    @Value('${admin.bootstrap-steam-ids:}') String bootstrapIds

    /** Per-admin cumulative wallet-CREDIT cap over a rolling 24h window.
     *  The per-call cap inside creditWallet bounds ONE adjustment at
     *  $10,000; it says nothing about how many. With /api/admin rate-limited
     *  at 20 requests / 10 seconds the arithmetic ceiling was 20 x $10,000
     *  every 10 seconds into a second wallet -- CANT_CREDIT_SELF only forces
     *  the attacker to credit a confederate rather than themselves.
     *  CsrService.issueGoodwillCredit closes exactly this loop one level down
     *  and reasons about it out loud ("$25 x the 20/10s rate limit ~ $180k/hr");
     *  the same reasoning was never applied here, where the per-call figure is
     *  400x larger. Default $25,000/day per admin -- about two max-size
     *  adjustments, or fifty $500 ones, so the common goodwill case that the
     *  per-call cap's own comment describes never meets it. */
    @Value('${admin.daily-credit-cap:25000.00}') String dailyCreditCapStr
    // The same deadlines TradeService's sweeps use.
    @Value('${trade.seller-response-days:3}') long sellerResponseDays = 3L
    @Value('${trade.auto-release-days:8}') long autoReleaseDays = 8L

    @Autowired SteamUserRepository steamUserRepository
    @Autowired WalletRepository walletRepository
    @Autowired TransactionRepository transactionRepository
    /** Null when the service is built with `new` in a unit test. */
    @Autowired(required = false) org.springframework.transaction.PlatformTransactionManager transactionManager
    @Autowired ListingRepository listingRepository
    @Autowired(required = false) com.sboxmarket.repository.ListingReportRepository listingReportRepository
    @Autowired ItemRepository itemRepository
    @Autowired OfferRepository offerRepository
    @Autowired BuyOrderRepository buyOrderRepository
    @Autowired BidRepository bidRepository
    @Autowired SupportTicketRepository supportTicketRepository
    @Autowired SupportMessageRepository supportMessageRepository
    @Autowired NotificationService notificationService
    @Autowired(required = false) AuditService auditService
    /** Platform's own ledger account — supplies the margin figures on the
     *  admin dashboard. `required = false` so the specs that build
     *  AdminService via the property-map constructor still wire; the
     *  dashboard then reports a zero margin rather than throwing. */
    @Autowired(required = false) PlatformLedgerService platformLedgerService
    @Autowired TextSanitizer textSanitizer
    // AdminService used to be a dependency of TradeService (for the ban guard)
    // AND TradeService used to be a dependency of AdminService (for moderation
    // helpers). That cycle forced a @Lazy injection. The cycle is now broken
    // by extracting BanGuard into its own bean — TradeService depends only on
    // BanGuard, so AdminService can depend on TradeService eagerly.
    @Autowired(required = false) TradeService tradeService
    @Autowired(required = false) com.sboxmarket.repository.TradeProtectionRepository tradeProtectionRepository
    @Autowired(required = false) BotDeliveryOfferGuard botDeliveryOfferGuard
    @Autowired(required = false) com.sboxmarket.repository.EscrowedItemRepository escrowedItemRepository
    @Autowired(required = false) com.sboxmarket.repository.TradeRepository tradeRepository
    @Autowired(required = false) com.sboxmarket.repository.CartItemRepository cartItemRepository
    @Autowired(required = false) com.sboxmarket.repository.WatchlistAlertRepository watchlistAlertRepository
    @Autowired(required = false) BuyOrderService buyOrderService
    @Autowired(required = false) @Lazy BidService bidService
    @Autowired(required = false) com.sboxmarket.repository.AuditLogRepository auditLogRepository
    @Autowired(required = false) com.sboxmarket.repository.UserBlockRepository userBlockRepository
    @Autowired(required = false) com.sboxmarket.repository.SellerFollowRepository sellerFollowRepository
    @Autowired(required = false) com.sboxmarket.repository.SavedSearchRepository savedSearchRepository
    @Autowired(required = false) ZeroResultSearchTracker zeroResultSearchTracker
    // GDPR PII scrub on account deletion — blank user-authored free text
    // (review comments, trade chat bodies) while keeping the row skeletons. (audit P2)
    @Autowired(required = false) com.sboxmarket.repository.ReviewRepository reviewRepository
    @Autowired(required = false) com.sboxmarket.repository.LoadoutRepository loadoutRepository
    @Autowired(required = false) com.sboxmarket.repository.TradeMessageRepository tradeMessageRepository
    @Autowired(required = false) javax.sql.DataSource dataSource
    @Autowired BanGuard banGuard
    @Autowired AdminAuthorization adminAuthorization
    @Autowired(required = false) EmailService emailService
    @Autowired(required = false) com.sboxmarket.repository.ApiKeyRepository apiKeyRepository
    @Autowired(required = false) ApiKeyService apiKeyService
    @Autowired(required = false) TotpService totpService
    @Autowired(required = false) SteamMarketPriceService steamMarketPriceService
    @Autowired(required = false) com.sboxmarket.config.BackupFreshnessReporter backupFreshnessReporter
    @Autowired(required = false) @Lazy StripeService stripeService
    @Autowired(required = false) @Lazy SteamBotHealthMonitor steamBotHealthMonitor
    @Autowired(required = false) @Lazy StripeWebhookFailureMonitor stripeWebhookFailureMonitor
    @Autowired(required = false) @Lazy SteamEscrowService steamEscrowService

    // ── Auth guard helpers (delegated to dedicated components) ──────
    // Kept as thin pass-throughs so existing AdminController code and Spock
    // tests that use adminService.requireAdmin / adminService.assertNotBanned
    // still compile without a sweeping rename. New code should inject
    // AdminAuthorization / BanGuard directly.

    void requireAdmin(Long userId) {
        adminAuthorization.requireAdmin(userId)
    }

    void assertNotBanned(Long userId) {
        banGuard.assertNotBanned(userId)
    }

    /** Called by SteamAuthService.upsertUser when a session is established —
     *  on EVERY login, not only the first. That is deliberate (it is the
     *  no-database-access recovery path for an operator who has locked
     *  themselves out) but it has a consequence worth stating plainly: while
     *  a Steam ID is in `admin.bootstrap-steam-ids`, it is a STANDING grant,
     *  not a one-time bootstrap. `revokeAdmin` on such a user is undone at
     *  their next login.
     *
     *  That used to happen with no trace at all: this is the one path that
     *  can flip STEAM_USERS.ROLE to ADMIN with no admin in the loop, and it
     *  wrote only a log line — so a persisted ADMIN role could not be told
     *  apart from one an admin deliberately granted. It now writes the same
     *  ADMIN_GRANTED audit row `grantAdmin` writes, with a NULL actor to mean
     *  "granted by configuration, not by a person". Only on the transition,
     *  so a bootstrap admin logging in daily does not spam the audit log.
     *
     *  The audit write is best-effort and swallowed: AuditService.log runs
     *  reads on the caller's transaction, and a transient failure there must
     *  not roll back a login. */
    @Transactional
    void promoteBootstrapAdmin(SteamUser user) {
        if (!bootstrapIds || !user?.steamId64) return
        def ids = bootstrapIds.split(',').collect { it.trim() }.findAll { it }
        if (user.steamId64 in ids && user.role != 'ADMIN') {
            user.role = 'ADMIN'
            steamUserRepository.save(user)
            log.warn("Bootstrapped admin: ${user.steamId64} promoted to ADMIN by admin.bootstrap-steam-ids " +
                     '(no admin approved this — it is a config grant). If this user was deliberately ' +
                     'revoked, remove the ID from ADMIN_BOOTSTRAP_STEAM_IDS or it will re-promote on every login.')
            try {
                auditService?.log(AuditService.ADMIN_GRANTED, null, user.id, null,
                    "Auto-promoted to ADMIN by admin.bootstrap-steam-ids (config grant, no acting admin): ${user.steamId64}")
            } catch (Exception e) {
                log.warn("ADMIN_GRANTED audit-log failed for bootstrap promotion of ${user.steamId64}: ${e.message}")
            }
        }
    }

    // ── Dashboard stats ─────────────────────────────────────────────

    /** Percent (1 dp) of `total` that the `totalRevenue` of `rows` makes up; null when total is not positive. */
    static BigDecimal sharePercent(BigDecimal total, List<Map<String, Object>> rows) {
        if (total == null || total <= BigDecimal.ZERO) return null
        BigDecimal part = BigDecimal.ZERO
        (rows ?: []).each { part += ((it?.totalRevenue ?: BigDecimal.ZERO) as BigDecimal) }
        (part * 100G).divide(total, 1, java.math.RoundingMode.HALF_UP).min(100G)
    }

    @Transactional(readOnly = true)
    Map dashboardStats() {
        // Every row in this block is a single SQL aggregate instead of the
        // old `findAll().findAll { ... }` full-table scan. The admin
        // dashboard used to load every wallet, transaction, ticket, and
        // user row over the wire just to count them; now each figure is
        // one indexed COUNT or SUM.
        def now = System.currentTimeMillis()
        def since24h = now - 86_400_000L
        def since48h = now - 2L * 86_400_000L
        def totalEscrow  = walletRepository.sumAllBalances() ?: BigDecimal.ZERO
        def deposits24h  = transactionRepository.sumByTypeSinceCompleted('DEPOSIT', 'COMPLETED', since24h) ?: BigDecimal.ZERO
        def sales24h     = transactionRepository.sumByTypeSinceCompleted('SALE',    'COMPLETED', since24h) ?: BigDecimal.ZERO
        // Prior 24h window [now-48h, now-24h) — lets the dashboard render
        // a "+N% vs yesterday" delta per volume stat. One extra SQL
        // aggregate per stat; still cheap vs the old scan.
        def depositsPrior24h = transactionRepository.sumByTypeInRange('DEPOSIT', 'COMPLETED', since48h, since24h) ?: BigDecimal.ZERO
        def salesPrior24h    = transactionRepository.sumByTypeInRange('SALE',    'COMPLETED', since48h, since24h) ?: BigDecimal.ZERO
        def pendingCount = transactionRepository.countByTypeStatus('WITHDRAW', 'PENDING')
        def pendingAmt   = transactionRepository.sumByTypeStatus('WITHDRAW', 'PENDING') ?: BigDecimal.ZERO
        def newUsers24h  = steamUserRepository.countCreatedSince(since24h)
        // Everything the platform charged: the cut of each verified trade plus
        // the Trade Protection premiums. Trade fees alone hid the premiums, so
        // the tiles showed less than the treasury ledger had taken in.
        def feeIncome = { long since ->
            BigDecimal tradeFees = tradeRepository?.sumFeesSince(since) ?: BigDecimal.ZERO
            tradeFees + ((transactionRepository.sumByTypeSinceCompleted(
                PlatformLedgerService.TYPE_PROTECTION_FEE, 'COMPLETED', since) ?: BigDecimal.ZERO) as BigDecimal)
        }
        def fees24h      = feeIncome(since24h)
        def since7d      = now - 7L * 86_400_000L
        def since30d     = now - 30L * 86_400_000L
        def fees7d       = feeIncome(since7d)
        def fees30d      = feeIncome(since30d)
        def feesTotal    = feeIncome(0L)
        // SkinBox's own stock opens no trade and posts no fee, so the fee
        // figures alone showed nothing for it.
        def ownStock     = { long since -> (transactionRepository.sumOwnStockSoldSince(since) ?: BigDecimal.ZERO) as BigDecimal }
        def ownStock24h  = ownStock(since24h)
        def ownStock7d   = ownStock(since7d)
        def ownStock30d  = ownStock(since30d)
        def ownStockTotal = ownStock(0L)
        // Owed to users: their wallets, the money held for open trades, and
        // withdrawals already taken off a wallet but not paid yet.
        def held         = tradeRepository?.heldInOpenTrades()?.getAt(0)
        def heldInTrades = (held?.getAt(0) ?: BigDecimal.ZERO) as BigDecimal
        def owedTotal    = (totalEscrow as BigDecimal) + heldInTrades + (pendingAmt as BigDecimal)
        def moneyOnHand  = (transactionRepository.sumMoneyOnHand() ?: BigDecimal.ZERO) as BigDecimal
        // Trade-state probes for the dashboard action cards. DISPUTED
        // is the one that most urgently wants admin attention; PENDING_*
        // counts are there so the dashboard can surface "N trades are
        // sitting in escrow" without clicking into the trades tab.
        def disputedTrades    = tradeRepository ? tradeRepository.countByState('DISPUTED') : 0L
        def pendingSellerAct  = tradeRepository ? tradeRepository.countByState('PENDING_SELLER_ACCEPT') : 0L
        def pendingSellerSend = tradeRepository ? tradeRepository.countByState('PENDING_SELLER_SEND') : 0L
        def pendingBuyerConf  = tradeRepository ? tradeRepository.countByState('PENDING_BUYER_CONFIRM') : 0L
        // Chargeback counters (batch 486) — drive the admin dashboard
        // cards for money-at-risk visibility. activeChargebacks is the
        // count of DISPUTED deposits currently open (each drives a
        // user's withdrawal hold); chargebacks30d is the lifetime
        // rolling 30-day volume for trend spotting.
        def activeChargebacks = transactionRepository.countByTypeStatus('DEPOSIT', 'DISPUTED')
        // Batch 685 — rolling 30-day chargeback count fills the gap the
        // dashboardStats comment has promised since batch 486. Trend
        // signal for ops: a spike here is a card-fraud surge even when
        // activeChargebacks stays low (because staff clear them fast).
        // Counted from the CHARGEBACK_OPENED audit rows (one per dispute, by
        // when it was opened). Counting deposits still DISPUTED dropped every
        // dispute staff had cleared, and keyed off the deposit's own date, so
        // a dispute opened today on an older deposit never showed.
        long chargebacks30d = auditLogRepository != null
            ? auditLogRepository.countByEventTypeSince(AuditService.CHARGEBACK_OPENED, since30d)
            : transactionRepository.countByTypeStatusSince('DEPOSIT', 'DISPUTED', since30d)

        // MARGIN, not revenue. `fees24h/7d/30d` above are gross fee income
        // reconstructed from Trade.feeAmount — they say nothing about what
        // the fees COST to earn. Deposits credit the user the gross amount
        // while the payment processor keeps ~2.9% + $0.30, so a platform can
        // post rising fee revenue while every deposited dollar loses money
        // (see UNIT-ECONOMICS.md: break-even needs 1.6-4.3 trades per
        // deposited dollar). The treasury balance is revenue MINUS booked
        // cost, so a negative figure here is the signal that was previously
        // unobservable — it is expected to start negative and the operator's
        // question is whether it trends up. Null-safe: the service is a
        // plain @Service in prod, but AdminService is constructed bare in
        // several specs.
        def platformMargin      = platformLedgerService ? platformLedgerService.margin() : BigDecimal.ZERO
        def feeRevenue30d       = transactionRepository.sumByTypeSinceCompleted(
                com.sboxmarket.service.PlatformLedgerService.TYPE_FEE, 'COMPLETED', since30d) ?: BigDecimal.ZERO
        def protectionRevenue30d = transactionRepository.sumByTypeSinceCompleted(
                com.sboxmarket.service.PlatformLedgerService.TYPE_PROTECTION_FEE, 'COMPLETED', since30d) ?: BigDecimal.ZERO
        def processingCost30d   = transactionRepository.sumByTypeSinceCompleted(
                com.sboxmarket.service.PlatformLedgerService.TYPE_PROCESSING_COST, 'COMPLETED', since30d) ?: BigDecimal.ZERO
        // The part of the processor's cut the user paid. Left out, every card
        // deposit read as a loss although the two legs cancel.
        def processingRecovery30d = transactionRepository.sumByTypeSinceCompleted(
                com.sboxmarket.service.PlatformLedgerService.TYPE_PROCESSING_RECOVERY, 'COMPLETED', since30d) ?: BigDecimal.ZERO
        def protectionCost30d   = transactionRepository.sumByTypeSinceCompleted(
                com.sboxmarket.service.PlatformLedgerService.TYPE_PROTECTION_PAYOUT, 'COMPLETED', since30d) ?: BigDecimal.ZERO
        def protectionReversal30d = transactionRepository.sumByTypeSinceCompleted(
                com.sboxmarket.service.PlatformLedgerService.TYPE_PROTECTION_REVERSAL, 'COMPLETED', since30d) ?: BigDecimal.ZERO
        // The dispute fee. Its own line because it is the largest single
        // per-event cost in the model (USD 15 — more than the commission on
        // USD 750 of GMV at a 2% take rate) and because it has no offsetting
        // recovery: unlike PROCESSING_COST, nobody reimburses it. Summed
        // here as well as classified in COST_TYPES — a cost that reaches the
        // treasury balance but not this panel is a cost the operator never
        // sees, which is how it went unbooked for as long as it did.
        def disputeCost30d      = transactionRepository.sumByTypeSinceCompleted(
                com.sboxmarket.service.PlatformLedgerService.TYPE_DISPUTE_COST, 'COMPLETED', since30d) ?: BigDecimal.ZERO
        // Credit staff gave users for nothing, less what they took back.
        def staffCredits30d     = ((transactionRepository.sumByTypeSinceCompleted('ADJUSTMENT_CREDIT', 'COMPLETED', since30d) ?: BigDecimal.ZERO) as BigDecimal) -
                                  ((transactionRepository.sumByTypeSinceCompleted('ADJUSTMENT_DEBIT', 'COMPLETED', since30d) ?: BigDecimal.ZERO) as BigDecimal)
        // Share of the last 30 days' VERIFIED sale volume that the top 5
        // sellers made. Null when nothing sold, so the tile shows a dash.
        BigDecimal top5Share30d = null
        if (tradeRepository != null) {
            try {
                def total = tradeRepository.sumVerifiedRevenueSince(since30d)
                if (total != null && total > BigDecimal.ZERO) {
                    top5Share30d = sharePercent(total, tradeRepository.findSellerRevenueSince(since30d,
                        org.springframework.data.domain.PageRequest.of(0, 5)))
                }
            } catch (Exception e) {
                log.warn("Top-seller share failed: ${e.message}")
            }
        }
        def zeroResultSearches = zeroResultSearchTracker != null ? zeroResultSearchTracker.top(10) : []

        def netMargin30d = ((feeRevenue30d as BigDecimal) + (protectionRevenue30d as BigDecimal)
                          + (protectionReversal30d as BigDecimal) + (processingRecovery30d as BigDecimal)
                          - (processingCost30d as BigDecimal) - (protectionCost30d as BigDecimal)
                          - (disputeCost30d as BigDecimal)
                          + ownStock30d - staffCredits30d)

        [
            users:                    steamUserRepository.count(),
            items:                    itemRepository.count(),
            activeListings:           listingRepository.countActive(),
            totalEscrow:              (totalEscrow as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            deposits24h:              (deposits24h as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            depositsPrior24h:         (depositsPrior24h as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            sales24h:                 (sales24h as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            salesPrior24h:            (salesPrior24h as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            pendingWithdrawals:       pendingCount,
            pendingWithdrawalsAmount: (pendingAmt as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            openTickets:              supportTicketRepository.countOpen(),
            ticketsWaiting:           supportTicketRepository.countByStatus('WAITING_STAFF'),
            stuckTrades:              tradeRepository ? tradeRepository.countStuck(stuckCutoff(sellerResponseDays), stuckCutoff(autoReleaseDays)) : 0L,
            deletionRequests:         steamUserRepository.countByDeletionRequestedAtIsNotNull(),
            steamPrices:              steamPriceFreshness(now),
            opsAlerts:                opsAlertsSnapshot(),
            bannedUsers:              steamUserRepository.countBanned(),
            newUsers24h:              newUsers24h,
            fees24h:                  (fees24h as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            fees7d:                   (fees7d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            fees30d:                  (fees30d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            feesTotal:                (feesTotal as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            ownStock24h:              ownStock24h.setScale(2, BigDecimal.ROUND_HALF_UP),
            ownStock7d:               ownStock7d.setScale(2, BigDecimal.ROUND_HALF_UP),
            ownStock30d:              ownStock30d.setScale(2, BigDecimal.ROUND_HALF_UP),
            ownStockTotal:            ownStockTotal.setScale(2, BigDecimal.ROUND_HALF_UP),
            earned24h:                (fees24h + ownStock24h).setScale(2, BigDecimal.ROUND_HALF_UP),
            earned7d:                 (fees7d + ownStock7d).setScale(2, BigDecimal.ROUND_HALF_UP),
            earned30d:                (fees30d + ownStock30d).setScale(2, BigDecimal.ROUND_HALF_UP),
            earnedTotal:              (feesTotal + ownStockTotal).setScale(2, BigDecimal.ROUND_HALF_UP),
            earnedByDay:              earnedByDay(now),
            heldInTrades:             heldInTrades.setScale(2, BigDecimal.ROUND_HALF_UP),
            heldTrades:               (held?.getAt(1) ?: 0L) as Long,
            owedTotal:                owedTotal.setScale(2, BigDecimal.ROUND_HALF_UP),
            moneyOnHand:              moneyOnHand.setScale(2, BigDecimal.ROUND_HALF_UP),
            leftAfterOwed:            (moneyOnHand - owedTotal).setScale(2, BigDecimal.ROUND_HALF_UP),
            staffCredits30d:          staffCredits30d.setScale(2, BigDecimal.ROUND_HALF_UP),
            disputedTrades:           disputedTrades,
            reportedListings:         listingRepository.countReportedOpen(),
            pendingSellerAccept:      pendingSellerAct,
            pendingSellerSend:        pendingSellerSend,
            pendingBuyerConfirm:      pendingBuyerConf,
            activeChargebacks:        activeChargebacks,
            chargebacks30d:           chargebacks30d,
            platformMargin:           (platformMargin as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            feeRevenue30d:            (feeRevenue30d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            protectionRevenue30d:     (protectionRevenue30d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            processingCost30d:        (processingCost30d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            protectionCost30d:        (protectionCost30d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            disputeCost30d:           (disputeCost30d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            netMargin30d:             (netMargin30d as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP),
            top5Share30d:             top5Share30d,
            zeroResultSearches:       zeroResultSearches
        ]
    }

    /** What each of the last seven UTC days earned, today first. */
    private List<Map> earnedByDay(long now) {
        long today = now - now % 86_400_000L
        long since = today - 6L * 86_400_000L
        def byDay = { List<Object[]> rows -> (rows ?: []).collectEntries { [((it[0] as Number).longValue()): it[1] as BigDecimal] } }
        def sale  = byDay(tradeRepository?.feesByDaySince(since))
        def cover = byDay(transactionRepository.sumByTypeByDaySince(PlatformLedgerService.TYPE_PROTECTION_FEE, since))
        def stock = byDay(transactionRepository.ownStockSoldByDaySince(since))
        (0..6).collect { int i ->
            long day = today - i * 86_400_000L
            def at = { Map m -> ((m[day] ?: BigDecimal.ZERO) as BigDecimal).setScale(2, BigDecimal.ROUND_HALF_UP) }
            [day: day, saleFees: at(sale), protection: at(cover), ownStock: at(stock), earned: at(sale) + at(cover) + at(stock)]
        }
    }

    /** A trade the hourly sweeps should have closed a day ago. */
    private static long stuckCutoff(long days) { System.currentTimeMillis() - (days + 1L) * 86_400_000L }

    /** How many listed items show no current Steam price, read from the rows
     *  themselves: the follower's own counters start at zero on every restart. */
    private Map steamPriceFreshness(long now) {
        def sync = steamMarketPriceService?.lastRunSummary
        [
            outOfDate:    itemRepository.countListedWithoutFreshSteamPrice(now - SteamPriceRules.STALE_AFTER_MS),
            listed:       itemRepository.countListedOnSteam(),
            lastAnswerAt: itemRepository.newestSteamAnswerAt(),
            enabled:      sync == null ? null : sync.enabled,
            blockedUntil: sync?.blockedUntil ?: 0L
        ]
    }

    /**
     * System-health snapshot pulled from live JVM + Hikari instrumentation.
     * Admin-only — callers already hit requireAdmin upstream. No DB queries
     * here; the figures come from Java MXBeans + the injected DataSource.
     * Cheap enough to poll every few seconds if the admin panel wants to.
     */
    Map systemHealth() {
        def runtime = Runtime.getRuntime()
        def rtMx = java.lang.management.ManagementFactory.runtimeMXBean
        def osMx = java.lang.management.ManagementFactory.operatingSystemMXBean
        def memMx = java.lang.management.ManagementFactory.memoryMXBean
        def heap = memMx.heapMemoryUsage
        def nonHeap = memMx.nonHeapMemoryUsage
        def threadMx = java.lang.management.ManagementFactory.threadMXBean

        // Hikari exposes its live pool gauges on the injected DataSource
        // via HikariPoolMXBean. We guard the cast so a non-Hikari pool in
        // tests doesn't throw.
        def pool = null
        try {
            if (dataSource instanceof com.zaxxer.hikari.HikariDataSource) {
                def hds = (com.zaxxer.hikari.HikariDataSource) dataSource
                def bean = hds.hikariPoolMXBean
                if (bean != null) {
                    pool = [
                        active:   bean.activeConnections,
                        idle:     bean.idleConnections,
                        total:    bean.totalConnections,
                        waiting:  bean.threadsAwaitingConnection,
                        max:      hds.maximumPoolSize
                    ]
                }
            }
        } catch (Exception ignore) {}

        // Live schema version (batch 399). Previously hard-coded to 16 and
        // drifted from reality on every new Flyway migration. Reads the
        // current max version from flyway_schema_history directly so the
        // admin Health tile never lies again. Safe fallback to null on
        // any JDBC error — the tab renders "V—" in that case.
        Integer schemaVersion = null
        try {
            if (dataSource != null) {
                dataSource.connection.withCloseable { conn ->
                    conn.createStatement().withCloseable { stmt ->
                        stmt.executeQuery("SELECT MAX(CAST(version AS INTEGER)) FROM flyway_schema_history WHERE success = true AND version ~ '^[0-9]+\$'").withCloseable { rs ->
                            if (rs.next()) {
                                def raw = rs.getObject(1)
                                if (raw != null) schemaVersion = ((Number) raw).intValue()
                            }
                        }
                    }
                }
            }
        } catch (Exception ignore) { /* keep null — UI shows dash */ }

        [
            uptimeMs:       rtMx.uptime,
            startedAt:      rtMx.startTime,
            jvm: [
                vendor:  rtMx.vmVendor,
                name:    rtMx.vmName,
                version: rtMx.vmVersion
            ],
            memory: [
                heapUsedMb:     (heap.used    / (1024L * 1024L)) as long,
                heapMaxMb:      (heap.max     / (1024L * 1024L)) as long,
                heapCommittedMb:(heap.committed / (1024L * 1024L)) as long,
                nonHeapUsedMb:  (nonHeap.used / (1024L * 1024L)) as long,
                processorCount: runtime.availableProcessors()
            ],
            threads: [
                live:    threadMx.threadCount,
                peak:    threadMx.peakThreadCount,
                daemon:  threadMx.daemonThreadCount
            ],
            pool:           pool,
            systemLoad:     osMx.systemLoadAverage,
            db: [
                schemaVersion: schemaVersion
            ],
            // Steam Market sync last-run telemetry (batch 396). Null-safe —
            // the collaborator is optional so unit tests that don't wire
            // the price service don't break. Zero-filled until the first
            // sync pass completes after boot.
            priceSync:      (steamMarketPriceService != null
                                ? steamMarketPriceService.lastRunSummary
                                : null),
            // Stripe webhook telemetry (batch 471). Lets ops spot silent
            // outages — e.g. webhook secret rotated, Stripe dashboard
            // pointed at the wrong URL. lastReceivedAt = 0 until the
            // first event lands; UI renders "No events yet" when zero.
            stripeWebhook:  (stripeService != null
                                ? stripeService.webhookTelemetry
                                : null),
            // H2 backup freshness. On the tile the operator ALREADY reads,
            // because a report that needs him to know a new URL exists is
            // most of the way back to a status file nobody opens.
            //
            // Four states, kept apart: `ok` (ran, the read-back verified, and a
            // verified copy reached a second physical disk), `ok-no-offsite`
            // (the archive verified and there is only ONE copy of it, on the
            // drive the database is on), `failed` (ran and did not verify),
            // `stale` (we cannot establish that it ran at all — scheduler
            // stopped, machine slept, task deleted, or the file was never
            // written). A MISSING file is `stale`, not an error: no amount of
            // logging inside a scheduled job can report that the job stopped
            // being scheduled. And `ok-no-offsite` is neither of its neighbours
            // — folding it into `ok` restores the one-disk hole, folding it into
            // `stale` cries wolf over an archive that verified an hour ago.
            //
            // Detail (archive path, row counts, machine, the whole offsite
            // block: destination, volume label, SHA-256, free space) rides along here
            // because this endpoint is already admin-authed; the public probe
            // at /api/health/backup gets the state word alone. Null-safe like
            // the two collaborators above so unit tests that don't wire the
            // reporter keep passing.
            backup:         backupFreshnessSnapshot(),
            // Staff ops alerts (bot health, webhook failure counters, stuck
            // deposits). Each part null-safe so specs without the
            // collaborators keep passing and one failing part hides nothing else.
            opsAlerts:      opsAlertsSnapshot()
        ]
    }

    private Map opsAlertsSnapshot() {
        def part = { Closure c ->
            try { return c.call() } catch (Exception e) {
                log.warn("ops alert snapshot part failed: ${e.message}")
                return null
            }
        }
        [
            steamBot:      part { steamBotHealthMonitor?.snapshot() },
            stripeWebhook: part { stripeWebhookFailureMonitor?.snapshot() },
            stuckEscrow:   part { steamEscrowService?.stuckEscrowCounts() }
        ]
    }

    /**
     * The H2 backup freshness report for the Health tile, or null.
     *
     * <p>Wrapped exactly like the Hikari-pool and schema-version reads above:
     * a diagnostic that can throw is a diagnostic that takes the staff panel
     * down with it, and this repo has already been bitten by a control that
     * turned into an outage. The UI renders a missing report as "Reporter not
     * wired", which is honest — a report that could not be produced is not a
     * pass.</p>
     */
    private Map backupFreshnessSnapshot() {
        if (backupFreshnessReporter == null) return null
        try {
            return backupFreshnessReporter.currentReport()
        } catch (Exception e) {
            log.warn("Backup freshness report could not be read for the Health tile: " +
                     "${e.class.name}: ${e.message}")
            return null
        }
    }

    // ── Withdrawals ─────────────────────────────────────────────────

    /** Clear a DISPUTED deposit back to COMPLETED (batch 467). Used
     *  when a chargeback resolves in our favour, or staff verify the
     *  dispute is a false positive. Audited as DISPUTE_CLEARED so
     *  every admin override is traceable. */
    @Transactional
    Map clearDisputeHold(Long adminUserId, Long txId, String reason) {
        requireAdmin(adminUserId)
        def tx = transactionRepository.findById(txId).orElseThrow {
            new NotFoundException("Transaction", txId)
        }
        if (tx.status != 'DISPUTED') {
            throw new BadRequestException("NOT_DISPUTED",
                "Transaction is not in DISPUTED state (currently ${tx.status})")
        }
        def cleanReason = textSanitizer.medium(reason) ?: 'admin override'
        // Risk signal — if the wallet balance has already fallen below the
        // disputed deposit amount the funds are (partly) spent. Clearing
        // the hold re-enables withdrawals, and if the chargeback is later
        // upheld the platform eats the gap. We don't block the admin (a
        // false-positive dispute is a legitimate clear), but log it loudly
        // so a risky clear stays reconcilable after the fact.
        try {
            def disputeWallet = walletRepository.findById(tx.walletId).orElse(null)
            if (disputeWallet?.balance != null && tx.amount != null && disputeWallet.balance < tx.amount) {
                log.warn("clearDisputeHold tx={} — wallet {} balance \${} is below the disputed \${}; " +
                    "clearing the hold exposes a \${} shortfall if the chargeback is upheld",
                    txId, disputeWallet.id, disputeWallet.balance, tx.amount, (tx.amount - disputeWallet.balance))
            }
        } catch (Exception ignore) { /* advisory only — never block the clear */ }
        tx.status = 'COMPLETED'
        tx.description = (tx.description ?: '') + " — DISPUTE_CLEARED by admin (${cleanReason})"
        tx.updatedAt = System.currentTimeMillis()
        transactionRepository.save(tx)
        // Resolve the affected wallet owner up-front so the audit row
        // records WHO the dispute-clear touched. Previously the subject
        // was hard-coded null — unlike approveWithdrawal / rejectWithdrawal
        // which both pass walletOwnerId(...) — so DISPUTE_CLEARED rows were
        // invisible to the audit-by-subject filter and shipped a blank
        // subjectUserId / subjectName column in the CSV export.
        def ownerId = walletOwnerId(tx.walletId)
        try {
            auditService?.log('DISPUTE_CLEARED', adminUserId, ownerId, txId,
                "Cleared chargeback hold on deposit tx=${txId}: ${cleanReason}")
        } catch (Exception e) {
            log.warn("DISPUTE_CLEARED audit failed: ${e.message}")
        }
        // User-facing notification (batch 496). The user was blocked
        // from withdrawing while the dispute was open (batch 465's
        // WITHDRAW_DISPUTE_HOLD); now that it's cleared they need to
        // know they can withdraw again. Only fires when this was the
        // LAST active dispute on their wallet — otherwise they still
        // have a hold, so no "you're unblocked" message yet.
        try {
            long stillHeld = transactionRepository.countActiveDisputedDeposits(tx.walletId)
            if (stillHeld == 0L) {
                if (ownerId != null) {
                    notificationService?.push(ownerId, 'DISPUTE_CLEARED',
                        "Withdrawals re-enabled",
                        "The bank dispute on your deposit is closed. You can withdraw, buy, bid and make offers again.",
                        txId, '/wallet')
                }
                // Email the user too (batch 520). The push + bell catch
                // active users; email catches folks who filed a
                // chargeback weeks ago and gave up checking the site.
                // Money-gate events like "you can withdraw again" are
                // email-worthy on the same tier as withdrawal approvals.
                if (emailService != null && ownerId != null) {
                    try {
                        def ownerUser = walletOwnerUser(tx.walletId)
                        if (emailService.canSendSecurityTo(ownerUser)) {
                            emailService.sendDisputeCleared(ownerUser.email, ownerUser.displayName)
                        }
                    } catch (Exception e) {
                        log.warn("DISPUTE_CLEARED email failed for tx ${txId}: ${e.message}")
                    }
                }
            }
        } catch (Exception e) {
            log.warn("DISPUTE_CLEARED user-notify failed: ${e.message}")
        }
        log.info("Admin ${adminUserId} cleared dispute on tx=${txId}: ${cleanReason}")
        [transactionId: txId, status: tx.status]
    }

    /** All deposit transactions in DISPUTED state — flagged by Stripe
     *  chargebacks (batch 461). Mirrors `listWithdrawals` shape so the
     *  admin UI can reuse the same row renderer. Capped at 200 rows;
     *  past that the audit log + CSV export are the better surface. */
    List<Map> listDisputedDeposits() {
        def all = transactionRepository.findByTypeAndStatusPaged('DEPOSIT', 'DISPUTED',
            org.springframework.data.domain.PageRequest.of(0, 200)) ?: []
        if (all.isEmpty()) return []
        // Batch wallet + user lookup so we can show the admin who's
        // disputing without N+1 round-trips.
        def walletIds = all*.walletId.findAll { it != null }.unique()
        def walletById = walletIds.isEmpty() ? [:] :
            walletRepository.findAllById(walletIds).collectEntries { [(it.id): it] }
        // Resolve each wallet's owning steam user in one go.
        def steamIds = walletById.values()
            .collect { (it.username ?: '').startsWith('steam_') ? it.username.substring(6) : null }
            .findAll { it != null }
            .unique()
        def userBySteamId = [:]
        steamIds.each { sid ->
            def u = steamUserRepository.findBySteamId64(sid as String)
            if (u != null) userBySteamId[sid] = u
        }
        all.collect { tx ->
            def wallet = walletById[tx.walletId]
            def steamId = wallet?.username?.startsWith('steam_') ? wallet.username.substring(6) : null
            def user = steamId ? userBySteamId[steamId] : null
            // Fraud-signal enrichment (batch 515). Mirrors batch 514's
            // withdrawal-queue treatment: lifetime chargeback count,
            // wallet balance, email-verified, frozen state all help
            // staff spot a repeat-offender pattern without opening
            // every user detail drawer. Active-dispute count is
            // trivially "1 for this row" so we don't re-compute it.
            long lifetimeDisputes = 0L
            if (wallet != null) {
                try {
                    lifetimeDisputes = WalletSignals.lifetimeDisputes(transactionRepository, wallet.id)
                } catch (Exception ignored) { /* fall through */ }
            }
            [
                id:             tx.id,
                walletId:       tx.walletId,
                walletUsername: wallet?.username,
                amount:         tx.amount,
                currency:       tx.currency,
                status:         tx.status,
                description:    tx.description,
                createdAt:      tx.createdAt,
                updatedAt:      tx.updatedAt,
                userId:         user?.id,
                userDisplayName: user?.displayName,
                userBanned:     user?.banned,
                // Fraud signals (batch 515).
                userEmailVerified: user?.emailVerified,
                userCreatedAt:  user?.createdAt,
                walletFrozen:   Boolean.TRUE.equals(wallet?.frozen),
                walletBalance:  wallet?.balance,
                lifetimeDisputes: lifetimeDisputes
            ]
        }
    }

    List<Map> listWithdrawals(String statusFilter) {
        // Query by (type, status) via the indexed `idx_tx_type_status` lookup
        // instead of scanning every transaction row. Default filter is
        // 'PENDING' so the admin panel always sees a manageable list.
        // ORDER BY is now pushed into SQL instead of Groovy .sort.
        def status = (statusFilter ?: 'PENDING').toUpperCase()
        // Hard-cap at 500 rows — prevents a degenerate case (several
        // thousand pending withdrawals backed up during an incident)
        // from blowing up the admin page render. 500 is plenty for a
        // single admin session; older rows surface via the audit log /
        // CSV export instead.
        def page = org.springframework.data.domain.PageRequest.of(0, 500)
        // Pending ones wait on us, so the longest wait comes first, as in tickets.
        def all = (status == 'PENDING'
            ? transactionRepository.findByTypeAndStatusOldestFirst('WITHDRAW', status, page)
            : transactionRepository.findByTypeAndStatusPaged('WITHDRAW', status, page)) ?: []
        if (all.isEmpty()) return []

        // Batch-resolve every wallet in one SQL call instead of per-row
        // `walletRepository.findById(...)` — that was an N+1 on the admin
        // withdrawal queue, firing 1 + N queries per page view.
        def walletIds = all*.walletId.findAll { it != null }.unique()
        def walletById = walletIds.isEmpty() ? [:] :
            walletRepository.findAllById(walletIds).collectEntries { [(it.id): it] }

        // Fraud-signal enrichment (batch 514). Resolve each wallet's owner
        // and enrich the row with the three fraud signals admins need
        // at-a-glance when approving a payout: active chargeback count,
        // lifetime chargeback count, and account age. Saves staff from
        // having to open the user detail drawer on every withdrawal.
        // Batch-resolves users via steamId64 lookup from wallet.username,
        // so this stays O(N) queries total (one per distinct user).
        def userBySteamId = [:]
        walletById.values().each { w ->
            def uname = w?.username ?: ''
            if (uname.startsWith('steam_')) {
                def sid = uname.substring('steam_'.length())
                def u = steamUserRepository.findBySteamId64(sid)
                if (u != null) userBySteamId[sid] = u
            }
        }

        // Dispute counts once per wallet, not once per row: a user with many
        // queued withdrawals re-ran the same two queries (one hydrating up to
        // 500 transactions) for every row of the 500-row queue.
        Map<Long, List<Long>> disputesByWallet = [:]
        all.collect { tx ->
            def wallet = walletById[tx.walletId]
            def uname = wallet?.username ?: ''
            def user = uname.startsWith('steam_') ? userBySteamId[uname.substring('steam_'.length())] : null
            def counts = wallet == null ? [0L, 0L] : disputesByWallet.computeIfAbsent(wallet.id) { Long wid ->
                long active = transactionRepository.countActiveDisputedDeposits(wid)
                long lifetime = 0L
                try {
                    lifetime = WalletSignals.lifetimeDisputes(transactionRepository, wid)
                } catch (Exception ignored) { /* fall through */ }
                [active, lifetime]
            }
            long activeDisputes = counts[0]
            long lifetimeDisputes = counts[1]
            [
                id:                tx.id,
                walletId:          tx.walletId,
                walletUsername:    wallet?.username,
                amount:            tx.amount,
                currency:          tx.currency,
                status:            tx.status,
                destination:       tx.stripeReference,
                description:       tx.description,
                createdAt:         tx.createdAt,
                updatedAt:         tx.updatedAt,
                // Fraud signals (batch 514).
                ownerUserId:       user?.id,
                ownerDisplayName:  user?.displayName,
                ownerEmailVerified: user?.emailVerified,
                ownerCreatedAt:    user?.createdAt,
                ownerBanned:       user?.banned,
                walletFrozen:      Boolean.TRUE.equals(wallet?.frozen),
                activeDisputes:    activeDisputes,
                lifetimeDisputes:  lifetimeDisputes,
                walletBalance:     wallet?.balance
            ]
        }
    }

    @Transactional
    Map approveWithdrawal(Long adminUserId, Long txId, String payoutRef) {
        requireAdmin(adminUserId)
        def tx = transactionRepository.findById(txId).orElseThrow { new NotFoundException("Transaction", txId) }
        // Accept both spellings — legacy rows persisted as 'WITHDRAWAL' (the
        // canonical form recognised everywhere else: cap query, cancel path,
        // wallet hero) would otherwise be UN-approvable through the queue,
        // stranding the funds in PENDING with the wallet already debited and
        // no admin escape valve (only the user could self-cancel). Mirrors
        // the dual-type filter in TransactionRepository.sumWithdrawalsSince
        // and StripeService.cancelPendingWithdrawal.
        def txType = (tx.type ?: '').toUpperCase()
        if (txType != 'WITHDRAW' && txType != 'WITHDRAWAL') throw new BadRequestException("NOT_WITHDRAWAL", "Transaction is not a withdrawal")
        if (tx.status != 'PENDING') throw new BadRequestException("NOT_PENDING", "Withdrawal is not pending (status=${tx.status})")
        // Wallet-freeze gate. freezeWallet's contract is "all money-in /
        // money-out paths refuse" — used for regulatory holds, fraud
        // investigations, or user-requested security lockouts. The user-
        // initiated /api/wallet/withdraw endpoint already enforces this
        // (WalletController:385), but the admin path was bypassing it:
        // staff would freeze a suspicious wallet, then another admin
        // (or the same admin on a stale queue) could click Approve on
        // the still-PENDING row from BEFORE the freeze and release the
        // payout — a silent bypass of the freeze, with money walking
        // out the door of an under-investigation account. The withdraw
        // queue already surfaces walletFrozen (listWithdrawals:509) so
        // staff can see it; this gate makes the action match the visual.
        // The escape hatch is rejectWithdrawal — which refunds the wallet
        // and is the correct disposition for a frozen account anyway.
        // Safe-navigated lookup — JpaRepository always wraps in Optional in
        // production, but defensive `?.` guards against any future caller
        // path or test mock that surfaces a bare null. A missing wallet is
        // treated as "not frozen" so this gate is purely additive: it never
        // turns a previously-OK approval into a 500 due to data shape drift.
        def disputeWallet = walletRepository.findById(tx.walletId)?.orElse(null)
        if (disputeWallet != null && Boolean.TRUE.equals(disputeWallet.frozen)) {
            throw new BadRequestException("WALLET_FROZEN",
                "Cannot approve withdrawal — wallet is frozen" +
                    (disputeWallet.frozenReason ? ": ${disputeWallet.frozenReason}" : '') +
                    ". Unfreeze the wallet first, or reject this withdrawal to refund the user.")
        }
        // Active-chargeback gate (batch 468). Even with admin override
        // privilege, refuse to approve a withdrawal while the wallet has
        // an unresolved DISPUTED deposit. The reasoning:
        //   1. Admin pressed Approve before realizing a dispute fired
        //      seconds earlier (race between bell notification and queue).
        //   2. The dispute might be valid — releasing funds compounds
        //      the loss because we'd owe the cardholder back PLUS lose
        //      the payout we just sent.
        // Admin can still proceed by clearing the dispute first
        // (clearDisputeHold) — which audits the override.
        long disputed = transactionRepository.countActiveDisputedDeposits(tx.walletId)
        if (disputed > 0) {
            throw new BadRequestException("DISPUTE_HOLD",
                "Cannot approve withdrawal — wallet has ${disputed} unresolved deposit dispute${disputed == 1 ? '' : 's'}. Clear the dispute(s) first via the Disputes tab.")
        }
        // Atomic claim (batch 1082) — flip PENDING→COMPLETED in ONE conditional
        // UPDATE so the approval (+ its money-out notification/email/audit)
        // fires exactly once and can't overwrite an already-refunded
        // FAILED/CANCELLED row back to COMPLETED when racing a reject/cancel.
        // Mirrors claimRejectWithdrawal / claimCancelPendingWithdrawal; the
        // freeze + dispute gates above stay as pre-claim fast-fails. Approve
        // moves no money (the Stripe Transfer fired at request time).
        def finalRef = payoutRef ?: tx.stripeReference
        int claimed = transactionRepository.claimApproveWithdrawal(tx.id, payoutRef, System.currentTimeMillis())
        if (claimed != 1) {
            throw new BadRequestException("NOT_PENDING",
                "Withdrawal is no longer pending — it was already resolved.")
        }

        notifyWalletOwner(tx.walletId, 'WITHDRAWAL_COMPLETE',
            "Withdrawal approved — ${MoneyText.usd(tx.amount)}",
            "Your payout has been released. Reference: ${finalRef}", tx.id)

        // Email the user too — money-out events should never rely on the
        // notification bell alone. Silent-fail to keep the approval path
        // resilient against SMTP outages.
        if (emailService != null) {
            try {
                def ownerUser = walletOwnerUser(tx.walletId)
                if (emailService.canSendSecurityTo(ownerUser)) {
                    emailService.sendWithdrawalApproved(ownerUser.email,
                        ownerUser.displayName, tx.amount, finalRef)
                }
            } catch (Exception e) {
                log.warn("Withdrawal-approved email failed for tx ${tx.id}: ${e.message}")
            }
        }

        auditService?.log(AuditService.WITHDRAW_APPROVED, adminUserId,
            walletOwnerId(tx.walletId), tx.id,
            "Approved withdrawal #${tx.id} of \$${tx.amount} (ref=${finalRef})")
        log.info("Admin ${adminUserId} approved withdrawal ${tx.id} for wallet ${tx.walletId}")
        [id: tx.id, status: 'COMPLETED']
    }

    @Transactional
    Map rejectWithdrawal(Long adminUserId, Long txId, String reason) {
        requireAdmin(adminUserId)
        def tx = transactionRepository.findById(txId).orElseThrow { new NotFoundException("Transaction", txId) }
        // Dual-spelling tolerance — see approveWithdrawal. Without it, a
        // PENDING row with type='WITHDRAWAL' could not be rejected either,
        // so the wallet stayed debited forever (the rejection path is the
        // only way for staff to refund a problematic withdrawal request).
        def txType = (tx.type ?: '').toUpperCase()
        if (txType != 'WITHDRAW' && txType != 'WITHDRAWAL') throw new BadRequestException("NOT_WITHDRAWAL", "Transaction is not a withdrawal")
        if (tx.status != 'PENDING') throw new BadRequestException("NOT_PENDING", "Withdrawal is not pending")

        // Atomic claim (batch 1082) — flip PENDING→FAILED in ONE conditional
        // UPDATE BEFORE crediting the refund, so this reject can't double-
        // refund the wallet when it races the user's atomic self-cancel
        // (claimCancelPendingWithdrawal, wave 127), a concurrent reject, or an
        // approve. The pre-read status check above is a friendly fast-fail;
        // THIS is the race-safe gate — only the caller that wins the flip
        // (returns 1) issues the wallet credit. Reason + updatedAt are stamped
        // inside the same atomic UPDATE. (Wave 127 hardened the user-side
        // cancel but missed this symmetric admin-reject half — the cancel
        // path's own comment names rejectWithdrawal as the racing party.)
        int claimed = transactionRepository.claimRejectWithdrawal(
            tx.id, System.currentTimeMillis(), " — REJECTED: " + (reason ?: 'no reason given'))
        if (claimed != 1) {
            // Lost the race — a concurrent cancel/reject already resolved (and
            // refunded) this row. Do NOT credit the wallet a second time.
            throw new BadRequestException("NOT_PENDING",
                "Withdrawal is no longer pending — it was already resolved.")
        }

        // Refund the wallet — withdrawal was debited optimistically on request.
        def wallet = walletRepository.findById(tx.walletId).orElse(null)
        if (wallet != null) {
            wallet.balance = wallet.balance + tx.amount
            walletRepository.save(wallet)
        }

        notifyWalletOwner(tx.walletId, 'WITHDRAWAL_REJECTED',
            "Withdrawal rejected — funds returned",
            reason ?: 'See Wallet → History for details', tx.id)

        if (emailService != null) {
            try {
                def ownerUser = walletOwnerUser(tx.walletId)
                if (emailService.canSendSecurityTo(ownerUser)) {
                    emailService.sendWithdrawalRejected(ownerUser.email,
                        ownerUser.displayName, tx.amount, reason)
                }
            } catch (Exception e) {
                log.warn("Withdrawal-rejected email failed for tx ${tx.id}: ${e.message}")
            }
        }

        auditService?.log(AuditService.WITHDRAW_REJECTED, adminUserId,
            walletOwnerId(tx.walletId), tx.id,
            "Rejected withdrawal #${tx.id} of \$${tx.amount}: ${reason ?: '(no reason)'}")
        log.info("Admin ${adminUserId} rejected withdrawal ${tx.id} for wallet ${tx.walletId}, refunded \$${tx.amount}")
        [id: tx.id, status: 'FAILED', refunded: tx.amount]
    }

    // ── User management ─────────────────────────────────────────────

    /**
     * Consolidated per-user summary for the admin detail drawer
     * (batch 549). Aggregates the fraud/wallet signals staff already
     * see on the withdrawals + disputes + tickets queues so the
     * detail drawer doesn't need to bounce between tabs.
     */
    Map userSummary(Long targetUserId) {
        def user = steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
        long activeDisputes = wallet ? transactionRepository.countActiveDisputedDeposits(wallet.id) : 0L
        long lifetimeDisputes = 0L
        BigDecimal pendingWithdraw = BigDecimal.ZERO
        if (wallet != null) {
            try {
                def tx = transactionRepository.findByWalletIdOrderByCreatedAtDesc(wallet.id,
                    org.springframework.data.domain.PageRequest.of(0, WalletSignals.SCAN))
                lifetimeDisputes = WalletSignals.lifetimeDisputes(transactionRepository, wallet.id, tx)
                pendingWithdraw = tx.findAll { t ->
                    (t.type == 'WITHDRAW' || t.type == 'WITHDRAWAL') && t.status == 'PENDING'
                }.inject(BigDecimal.ZERO) { acc, t -> acc + (t.amount ?: BigDecimal.ZERO) }
            } catch (Exception ignored) { /* fall through */ }
        }
        long openTrades = tradeRepository ? tradeRepository.countOpenByParticipant(targetUserId) : 0L
        // Ship-time signal (batch 550 / 552). Same median-over-90d metric
        // exposed on the public stall — but surfaced to staff so fraud
        // triage can tell at-a-glance whether this account delivers or
        // ghosts. Null under the 3-sample noise floor (same semantics).
        Long typicalShipMs = tradeService ? tradeService.typicalShipMs(targetUserId) : null
        int  typicalShipSamples = tradeService ? tradeService.typicalShipSampleCount(targetUserId) : 0
        // Distinct sign-in IPs over the last 30 days (batch 603). One
        // number tells fraud triage whether this account has been
        // roamed — legit users have 1-3 typical IPs; a compromised /
        // shared account lights up at 10+ distinct IPs in a month.
        long distinctSignInIps30d = 0L
        if (auditLogRepository != null) {
            try {
                def since = System.currentTimeMillis() - (30L * 24L * 60L * 60L * 1000L)
                distinctSignInIps30d = auditLogRepository.countDistinctSignInIpsSince(targetUserId, since)
            } catch (Exception ignored) { /* fall through — 0L is fine */ }
        }
        // Active API key count (batch 703). Fraud signal: a user with
        // 10+ active keys is unusual — either a power-user running a
        // legit bot fleet, or a compromised session silently minting
        // persistence tokens. Staff can pivot to the user's /api/
        // api-keys list (via the lookup tool in batch 700/701) if the
        // count is suspiciously high.
        long activeApiKeys = 0L
        if (apiKeyRepository != null) {
            try { activeApiKeys = apiKeyRepository.countActiveByUser(targetUserId) }
            catch (Exception ignored) { /* 0 is fine */ }
        }
        [
            userId:             user.id,
            steamId64:          user.steamId64,
            displayName:        user.displayName,
            role:               user.role,
            banned:             user.banned,
            banReason:          user.banReason,
            emailVerified:      user.emailVerified,
            emailNotificationsEnabled: user.emailNotificationsEnabled,
            email:              user.email,
            twoFactorEnabled:   user.totpSecret != null,
            tradeUrl:           user.tradeUrl,
            awayModeUntil:      user.awayModeUntil,
            createdAt:          user.createdAt,
            lastSyncedAt:       user.lastSyncedAt,
            walletBalance:      wallet?.balance,
            walletFrozen:       Boolean.TRUE.equals(wallet?.frozen),
            walletFrozenReason: wallet?.frozenReason,
            walletFrozenAt:     wallet?.frozenAt,
            activeDisputes:     activeDisputes,
            lifetimeDisputes:   lifetimeDisputes,
            pendingWithdrawAmt: pendingWithdraw,
            openTrades:         openTrades,
            typicalShipMs:      typicalShipMs,
            typicalShipSamples: typicalShipSamples,
            distinctSignInIps30d: distinctSignInIps30d,
            activeApiKeys:      activeApiKeys
        ]
    }

    List<SteamUser> listUsers(String search) {
        listUsers(search, null, null)
    }

    /** Batch 765 — listUsers with role + banned filters. `role` is one
     *  of "USER", "ADMIN", "CSR", or null/blank for any. `banned` is
     *  TRUE / FALSE / null (any). With a `search` the role / banned
     *  filters narrow the search hits, matching the chip on screen. */
    List<SteamUser> listUsers(String search, String role, Boolean banned) {
        def sort = org.springframework.data.domain.Sort.by(
            org.springframework.data.domain.Sort.Direction.DESC, 'createdAt')
        def page = org.springframework.data.domain.PageRequest.of(0, 200, sort)
        // "#42" is how user ids are written on these screens.
        def byId = search?.trim() =~ /^#(\d{1,18})$/
        if (byId) {
            def u = steamUserRepository.findById(byId[0][1] as Long).orElse(null)
            return u == null ? [] : [u]
        }
        if (search) {
            // Escape LIKE wildcards to match the query's ESCAPE '\\' clause.
            def likeQ = search.trim().replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
            def hits = steamUserRepository.searchByNameOrSteamId(likeQ, page)
            // A bare number is a user id too, and hides among the Steam ids that contain it.
            if (search.trim() ==~ /\d{1,15}/) {
                def byNumber = steamUserRepository.findById(search.trim() as Long)?.orElse(null)
                if (byNumber != null) hits = [byNumber] + hits.findAll { it.id != byNumber.id }
            }
            // Apply the role / banned chips to search hits too, so the CSV
            // export of a filtered search matches what the screen shows.
            def wantRole = (role == null || role.isBlank()) ? null : role.trim().toUpperCase()
            return hits.findAll { u ->
                (wantRole == null || (u.role ?: 'USER').toUpperCase() == wantRole) &&
                (banned == null || ((u.banned ?: false) as boolean) == banned)
            }
        }
        def roleFilter = (role == null || role.isBlank()) ? 'ANY' : role.trim().toUpperCase()
        // Drop the filter path + hit findAll(page) when no filters are
        // set so the plain "admin opens Users tab" path stays on the
        // fast LIMIT-only query.
        if (roleFilter == 'ANY' && banned == null) {
            return steamUserRepository.findAll(page).content
        }
        steamUserRepository.listByRoleAndBanned(roleFilter, banned, page)
    }

    @Transactional
    SteamUser banUser(Long adminUserId, Long targetUserId, String reason) {
        requireAdmin(adminUserId)
        if (adminUserId == targetUserId) {
            throw new BadRequestException("CANT_BAN_SELF", "You cannot ban yourself")
        }
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        if (user.role == 'ADMIN') {
            throw new BadRequestException("CANT_BAN_ADMIN", "Cannot ban another admin. Revoke admin role first.")
        }
        user.banned   = true
        user.banReason = textSanitizer.medium(reason ?: 'No reason provided')
        // Bump sessionEpoch so every live session the banned user holds is
        // invalidated on their next /api/* request. Without this the
        // BanGuard blocks writes but reads + navigation still work,
        // letting the banned user continue browsing + poking at the site
        // until their cookie naturally expires.
        user.sessionEpoch = System.currentTimeMillis()
        steamUserRepository.save(user)

        // Revoke every live API key the banned user holds. sessionEpoch only
        // invalidates COOKIE sessions; an outstanding sbx_live_… key keeps
        // authenticating (ApiKeyAuthFilter stamps SESSION_USER_ID) and behaves
        // like a live session, so a banned (or leaked-key) account would keep
        // full programmatic access — listing, buying, offers, wallet flows.
        // Silent-fail like the cleanup blocks below. (audit P2)
        try {
            apiKeyService?.revokeAll(targetUserId, adminUserId)
        } catch (Exception e) {
            log.warn("API-key revoke on ban failed for user ${targetUserId}: ${e.message}")
        }

        // Cancel all the user's active listings so the marketplace stays clean
        def active = listingRepository.findActiveBySeller(targetUserId)
        active.each { it.status = 'CANCELLED' }
        listingRepository.saveAll(active)

        // Pending-offer cleanup across all the banned seller's listings —
        // without this, buyers saw orphaned PENDING offers that could never
        // be accepted. One SQL call per listing; the typical banned user
        // has < 10 active listings, so the total volume stays bounded.
        active.each { listing ->
            try {
                def pending = offerRepository.findPendingForListing(listing.id)
                def itemName = listing.item?.name ?: 'this item'
                def itemId = listing.item?.id
                pending.each { o ->
                    o.status = 'CANCELLED'
                    o.updatedAt = System.currentTimeMillis()
                }
                if (!pending.isEmpty()) offerRepository.saveAll(pending)
                closeCounteredParents(pending)
                pending.each { o ->
                    if (o.buyerUserId == null) return
                    try {
                        notificationService?.push(o.buyerUserId, 'OFFER_REJECTED',
                            "Offer cancelled · ${itemName}",
                            "The seller was banned by staff.",
                            o.id,
                            itemId != null ? "/item/${itemId}" : '/offers')
                    } catch (Exception e) {
                        log.warn("Ban offer-cancel push failed for buyer ${o.buyerUserId}: ${e.message}")
                    }
                }
            } catch (Exception e) {
                log.warn("Ban offer cleanup failed for listing ${listing.id}: ${e.message}")
            }
        }

        // Auction bidder fan-out — same treatment as SellService.cancelListing
        // and AdminService.forceCancelListing. Without this, every bidder on
        // a banned seller's auction had their bid silently invalidated with
        // no signal. Dedup by bidder so one bidder who bid on multiple of
        // the banned seller's auctions only gets one ping per auction.
        def auctionListings = active.findAll { it.listingType == 'AUCTION' }
        auctionListings.each { listing ->
            bidService?.announceCancelled(listing, 'The seller was banned by staff.')
            try {
                def bids = bidRepository.findByListing(listing.id)
                def uniqueBidders = new LinkedHashSet<Long>()
                bids.each { b ->
                    if (b.status == 'WINNING' || b.status == 'OUTBID') {
                        b.status = 'CANCELLED'
                    }
                    if (b.bidderUserId != null) uniqueBidders.add(b.bidderUserId as Long)
                }
                if (!bids.isEmpty()) bidRepository.saveAll(bids)
                def itemName = listing.item?.name ?: 'an auction'
                uniqueBidders.each { uid ->
                    try {
                        notificationService?.push(uid, 'AUCTION_CANCELLED',
                            "Auction cancelled · ${itemName}",
                            'The seller was banned by staff. No charge was made.',
                            listing.id,
                            listing.item?.id != null ? "/item/${listing.item.id}" : null)
                    } catch (Exception e) {
                        log.warn("AUCTION_CANCELLED (ban) push failed for uid=${uid}: ${e.message}")
                    }
                }
            } catch (Exception e) {
                log.warn("Auction bidder fan-out (ban path) failed for listing ${listing.id}: ${e.message}")
            }
        }

        // Open-trade cascade (batch 502). Without this, an in-flight
        // escrowed trade where the banned user is the seller traps the
        // buyer's funds until the slow-seller auto-cancel sweep fires
        // (up to 3 days). And a banned BUYER mid-trade leaves the
        // seller wondering whether to send the item to a now-banned
        // account. tradeService.cancel handles the refund/inventory-
        // restore atomically + notifies the counterparty per its own
        // notification path. Per-trade try/catch so one failure doesn't
        // block the rest. DISPUTED trades are deliberately skipped —
        // they need human resolution.
        if (tradeService != null && tradeRepository != null) {
            try {
                def openTrades = tradeRepository.findOpenByParticipant(targetUserId)
                openTrades.each { trade ->
                    // The banning admin is the buyer here, and the seller has
                    // accepted: cancel() applies the buyer rules to them and
                    // refuses, which rolled the whole ban back, every time.
                    // The seller-timeout and banned-seller sweeps refund it.
                    if (trade.buyerUserId == adminUserId && trade.state != 'PENDING_SELLER_ACCEPT') {
                        log.warn("Ban-cascade left trade ${trade.id} to the sweeps: admin ${adminUserId} is its buyer")
                        return
                    }
                    try {
                        // Cancel the bot's live Steam delivery offer first; an
                        // accepted one, or one we cannot cancel, is left for
                        // staff instead of refunded (and a throw from cancel()
                        // here would poison the whole ban transaction).
                        def offer = botDeliveryOfferGuard?.cancelLiveOffer(trade)
                        if (offer != null && !offer.safeToRefund) {
                            log.warn("Ban-cascade left trade ${trade.id} open for staff: bot delivery offer ${offer}")
                            return
                        }
                        // A banned buyer whose seller already sent the item by
                        // hand: refunding would give them both, so staff decide.
                        if (trade.buyerUserId == targetUserId && trade.state == 'PENDING_BUYER_CONFIRM'
                                && offer?.offerId == null) {
                            tradeService.holdBannedBuyerTrade(adminUserId, trade.id)
                            return
                        }
                        tradeService.cancel(adminUserId, trade.id,
                            // Both sides read this: say which of them it was, never why.
                            trade.sellerUserId == targetUserId ? EmailService.SELLER_SUSPENDED : EmailService.BUYER_SUSPENDED)
                    } catch (Exception e) {
                        log.warn("Ban-cascade trade cancel failed for trade ${trade.id} (banned uid=${targetUserId}): ${e.message}")
                    }
                }
                if (!openTrades.isEmpty()) {
                    log.info("Ban-cascade cancelled ${openTrades.size()} open trade(s) for banned user ${targetUserId}")
                }
            } catch (Exception e) {
                log.warn("Ban-cascade open-trade lookup failed for ${targetUserId}: ${e.message}")
            }
        }

        // Buyer-side offer cleanup (batch 598). Before this patch the ban
        // cascade only swept offers WHERE the banned user was the seller.
        // If a banned user had 5 outgoing PENDING offers on other
        // sellers' listings, those offers stayed alive — confusing
        // innocent sellers who might accept and then hit a BanGuard
        // failure at acceptOffer time. Clean them up here + ping the
        // other-side seller so their incoming-offer queue reflects
        // reality.
        try {
            // Batch 1030 — indexed PENDING-only query instead of fetching
            // every historical offer the banned user ever made just to
            // filter down to the 100-or-fewer live rows.
            def pendingOutgoing = offerRepository.findPendingByBuyer(targetUserId)
            if (!pendingOutgoing.isEmpty()) {
                pendingOutgoing.each { o ->
                    o.status = 'CANCELLED'
                    o.updatedAt = System.currentTimeMillis()
                }
                offerRepository.saveAll(pendingOutgoing)
                closeCounteredParents(pendingOutgoing)
                pendingOutgoing.each { o ->
                    if (o.sellerUserId == null) return
                    try {
                        notificationService?.push(o.sellerUserId, 'OFFER_REJECTED',
                            "Offer cancelled · ${o.itemName ?: 'listing'}",
                            "The bidder's account was banned by staff.",
                            o.id, '/offers')
                    } catch (Exception e) {
                        log.warn("Ban outgoing-offer push failed for seller ${o.sellerUserId}: ${e.message}")
                    }
                }
                log.info("Ban-cascade cancelled ${pendingOutgoing.size()} outgoing offer(s) by banned user ${targetUserId}")
            }
        } catch (Exception e) {
            log.warn("Ban-cascade outgoing-offer cleanup failed for ${targetUserId}: ${e.message}")
        }

        // Buyer-side buy-order cleanup (batch 598). A banned buyer's
        // standing orders shouldn't keep matching against fresh
        // listings — BuyOrderService's own ban-check would skip the
        // match but the order row stays ACTIVE and wastes scan work
        // on every new listing. Flush them here. Silent-fail.
        try {
            if (buyOrderService != null) {
                int n = buyOrderService.cancelAllForUser(targetUserId)
                if (n > 0) log.info("Ban-cascade cancelled ${n} buy order(s) for banned user ${targetUserId}")
            }
        } catch (Exception e) {
            log.warn("Ban-cascade buy-order cleanup failed for ${targetUserId}: ${e.message}")
        }

        // safePush (batch 630): if the bell-push throws (Hibernate
        // cache miss, notification table lock, whatever) we MUST NOT
        // roll back the ban itself. Before safePush an unguarded push
        // failure here would bubble out of the @Transactional method
        // and undo the ban + every cascade step above.
        // Their bids on other people's live auctions go too: a banned leader
        // kept every honest bidder below them until the auction closed with
        // no sale at all.
        bidService?.withdrawBidsAfterCommit(targetUserId)

        notificationService?.safePush(targetUserId, 'ACCOUNT_BANNED',
            "Your account has been banned",
            user.banReason, null, '/profile')

        // Email the user too if they've confirmed an address. Ban is a
        // significant account change — the notification bell may go
        // unchecked for days, but the email lands in their inbox.
        // Silent-fail: a broken mail relay mustn't roll back the ban.
        if (emailService != null && emailService.canSendSecurityTo(user)) {
            try {
                emailService.sendAccountBanned(user.email, user.displayName, user.banReason, null)
            } catch (Exception e) {
                log.warn("Ban-notification email failed for user ${targetUserId}: ${e.message}")
            }
        }

        auditService?.log(AuditService.USER_BANNED, adminUserId, targetUserId, null,
            "Banned user ${user.steamId64}: ${reason ?: '(no reason)'}")
        log.warn("Admin ${adminUserId} banned user ${targetUserId} (${user.steamId64}): ${reason}")
        user
    }

    /**
     * Revoke every active session the target holds without banning the
     * account. Staff use this when an account looks compromised or a
     * user reports their session was hijacked — the user has to sign in
     * again on every device but is otherwise unaffected. Bumps the
     * user's `sessionEpoch`; SessionEpochFilter then 401s every still-
     * live cookie on its next /api/* request.
     *
     * Audit-logged as a distinct event so the forensic record
     * distinguishes it from a ban. Returns the affected user.
     */
    @Transactional
    SteamUser forceLogout(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        if (adminUserId == targetUserId) {
            throw new BadRequestException("CANT_FORCE_LOGOUT_SELF",
                "Use the logout-all button on your own profile")
        }
        def user = steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        user.sessionEpoch = System.currentTimeMillis()
        steamUserRepository.save(user)
        // API keys are sessions too: one minted from a hijacked cookie kept
        // working after "Sessions revoked". Same step ban and deletion take.
        try {
            apiKeyService?.revokeAll(targetUserId, adminUserId)
        } catch (Exception e) {
            log.warn("API key revoke on force-logout failed for user ${targetUserId}: ${e.message}")
        }
        notificationService?.safePush(targetUserId, 'SECURITY_ALERT',
            "Signed out by staff",
            "Support signed you out of every device and revoked your API keys. Sign in again with Steam to continue.",
            null, '/profile/personal')
        auditService?.log(AuditService.USER_FORCE_LOGOUT, adminUserId, targetUserId, null,
            "Revoked all live sessions")
        log.warn("Admin ${adminUserId} force-logged-out user ${targetUserId} (${user.steamId64})")
        // Batch 702 — security-alert email. Out-of-band so a compromised
        // session can't hide the forced logout. Non-fatal: an SMTP
        // outage or missing email shouldn't abort the admin action.
        //
        // Gated on `canSendSecurityTo` (verified email) rather than the
        // bare `user.email` truthiness check this used to do — otherwise
        // an attacker who registered an unverified third-party address on
        // a victim's account would receive the victim's displayName + a
        // staff-initiated security notice (PII leak + spam-amplification
        // surface). Mirrors the policy applied to every other security
        // email in this service (ban, 2FA reset, wallet freeze, etc.).
        try {
            if (emailService != null && emailService.canSendSecurityTo(user)) {
                emailService.sendForceLogout(user.email, user.displayName, null)
            }
        } catch (Exception e) {
            log.warn("Force-logout alert email failed for uid=${targetUserId}: ${e.message}")
        }
        user
    }

    /** A counter that just died leaves the buyer's original parked in
     *  COUNTERED; close it so neither side sees a live negotiation. */
    private void closeCounteredParents(List offers) {
        offers.findAll { it.parentOfferId != null }.each { o ->
            def parent = offerRepository.findById(o.parentOfferId).orElse(null)
            if (parent?.status != 'COUNTERED') return
            parent.status = 'CLOSED'
            parent.updatedAt = System.currentTimeMillis()
            offerRepository.save(parent)
        }
    }

    @Transactional
    SteamUser unbanUser(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        // Unbanning someone who isn't banned emailed them "your account has
        // been reinstated" and logged an unban that never happened.
        if (!Boolean.TRUE.equals(user.banned)) {
            throw new BadRequestException("NOT_BANNED", "This user is not banned")
        }
        user.banned = false
        user.banReason = null
        steamUserRepository.save(user)
        notificationService?.safePush(targetUserId, 'ACCOUNT_UNBANNED',
            "Your account has been reinstated", null, null)
        if (emailService != null && emailService.canSendSecurityTo(user)) {
            try {
                emailService.sendAccountUnbanned(user.email, user.displayName)
            } catch (Exception e) {
                log.warn("Unban-notification email failed for user ${targetUserId}: ${e.message}")
            }
        }
        auditService?.log(AuditService.USER_UNBANNED, adminUserId, targetUserId, null,
            "Unbanned user ${user.steamId64}")
        log.info("Admin ${adminUserId} unbanned user ${targetUserId}")
        user
    }

    @Transactional
    SteamUser grantAdmin(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        // Self-target guard — symmetric with banUser / revokeAdmin /
        // forceLogout. Granting yourself admin is a no-op (the caller
        // already passed requireAdmin), but it writes a misleading
        // ADMIN_GRANTED audit row implying a privilege escalation that
        // never happened. Reject it so the audit trail stays honest.
        if (adminUserId == targetUserId) {
            throw new BadRequestException("CANT_GRANT_SELF", "You are already an admin")
        }
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        // Don't hand admin privileges to a banned account — either the
        // admin meant to unban first, or it's a mistake that would
        // silently reinstate access despite the ban still sitting on
        // the row. Force the explicit unban-then-grant flow.
        if (Boolean.TRUE.equals(user.banned)) {
            throw new BadRequestException("USER_BANNED",
                "Cannot grant admin to a banned user — unban first")
        }
        user.role = 'ADMIN'
        steamUserRepository.save(user)
        notificationService?.safePush(targetUserId, 'ADMIN_GRANTED',
            'You are now an admin',
            'You have been promoted to ADMIN on SkinBox — the Admin Panel is now available from your user menu.',
            null, '/admin')
        // Security alert email (batch 320). Same threat model as 2FA-
        // reset / wallet-freeze / force-logout: an attacker with a stolen
        // staff session could otherwise silently hand ADMIN to a
        // confederate. The in-app bell push reaches active users; an
        // out-of-band email reaches a target who isn't on-site, so the
        // legit account holder spots the unexpected promotion before
        // the confederate uses the role. Verified-email gate +
        // silent-fail wrap match the established pattern.
        try {
            if (emailService != null && emailService.canSendSecurityTo(user)) {
                emailService.sendRoleGranted(user.email, user.displayName, 'ADMIN')
            }
        } catch (Exception e) {
            log.warn("Role-granted email failed for user ${targetUserId}: ${e.message}")
        }
        auditService?.log(AuditService.ADMIN_GRANTED, adminUserId, targetUserId, null,
            "Granted ADMIN to ${user.steamId64}")
        log.info("Admin ${adminUserId} granted ADMIN to ${targetUserId}")
        user
    }

    @Transactional
    SteamUser revokeAdmin(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        if (adminUserId == targetUserId) {
            throw new BadRequestException("CANT_REVOKE_SELF", "You cannot revoke your own admin role")
        }
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        // Same shape as revokeCsr's NOT_CSR: on a CSR this silently demoted
        // them to USER, logged ADMIN_REVOKED and emailed "admin role revoked".
        if (user.role != 'ADMIN') {
            throw new BadRequestException("NOT_ADMIN", "This user is not an admin")
        }
        // Last-admin lockout guard: refuse to demote the final remaining admin,
        // else two admins can mutually demote each other (or one demotes the
        // rest) -> zero admins -> the entire /api/admin surface (withdrawals,
        // disputes, refunds, role grants) is unreachable until an env-var change
        // + redeploy. (audit P2)
        if (user.role == 'ADMIN' && steamUserRepository.countByRole('ADMIN') <= 1) {
            throw new BadRequestException("LAST_ADMIN",
                "Cannot revoke the last remaining admin — promote another admin first")
        }
        user.role = 'USER'
        steamUserRepository.save(user)
        notificationService?.safePush(targetUserId, 'ADMIN_REVOKED',
            'Admin role revoked',
            'Your admin privileges have been removed. You can still use SkinBox normally as a regular user.',
            null, '/profile')
        // Security alert email (batch 320). Mirrors grantAdmin — a
        // compromised admin session could strip another admin's role to
        // lock them out of an investigation. Out-of-band notice lets the
        // victim catch the unauthorised demotion before the attacker
        // finishes their pivot.
        try {
            if (emailService != null && emailService.canSendSecurityTo(user)) {
                emailService.sendRoleRevoked(user.email, user.displayName, 'ADMIN')
            }
        } catch (Exception e) {
            log.warn("Role-revoked email failed for user ${targetUserId}: ${e.message}")
        }
        auditService?.log(AuditService.ADMIN_REVOKED, adminUserId, targetUserId, null,
            "Revoked ADMIN from ${user.steamId64}")
        log.info("Admin ${adminUserId} revoked ADMIN from ${targetUserId}")
        user
    }

    @Transactional
    SteamUser grantCsr(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        // Self-target guard — an admin demoting themselves to CSR would
        // silently strand their own admin access (CSR is strictly less
        // privileged). Force the explicit revokeAdmin flow instead.
        if (adminUserId == targetUserId) {
            throw new BadRequestException("CANT_GRANT_SELF",
                "You cannot change your own role — ask another admin")
        }
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        if (Boolean.TRUE.equals(user.banned)) {
            throw new BadRequestException("USER_BANNED",
                "Cannot grant CSR to a banned user — unban first")
        }
        if (user.role == 'ADMIN') {
            throw new BadRequestException("ALREADY_ADMIN",
                "User is already ADMIN — downgrade by revoking admin first")
        }
        user.role = 'CSR'
        steamUserRepository.save(user)
        notificationService?.safePush(targetUserId, 'CSR_GRANTED',
            'You are now a customer service rep',
            'You have been granted the CSR role on SkinBox. The 🎧 Customer Service panel is now available from your user menu.',
            null, '/csr')
        // Security alert email (batch 320). CSR can read tickets +
        // see PII; silently handing it to a confederate is the same
        // attack vector as silent ADMIN promotion, just lower-yield.
        // Same non-opt-out security policy as the ADMIN twin.
        try {
            if (emailService != null && emailService.canSendSecurityTo(user)) {
                emailService.sendRoleGranted(user.email, user.displayName, 'CSR')
            }
        } catch (Exception e) {
            log.warn("Role-granted email failed for user ${targetUserId}: ${e.message}")
        }
        auditService?.log(AuditService.CSR_GRANTED, adminUserId, targetUserId, null,
            "Granted CSR to ${user.steamId64}")
        log.info("Admin ${adminUserId} granted CSR to ${targetUserId}")
        user
    }

    /**
     * Fire a test email through the real SMTP pipeline. Admins use this
     * to validate SMTP config after changing SMTP_HOST / SMTP_PASSWORD
     * in prod — without having to wait for a live trade event to hit
     * the send path. Audit-logged, capped at 200-char subject + 2000-
     * char body. Returns a { sent, smtpEnabled } map so the caller
     * can distinguish real send vs log-sink mode.
     */
    @Transactional(readOnly = true)
    Map sendTestEmail(Long adminUserId, String to, String subject, String body) {
        requireAdmin(adminUserId)
        if (emailService == null) {
            throw new BadRequestException('EMAIL_UNAVAILABLE', 'Email service is not wired')
        }
        if (to == null || to.trim().isEmpty() || !(to.contains('@'))) {
            throw new BadRequestException('INVALID_ADDRESS', 'Provide a valid email address')
        }
        def cleanSubject = TextSanitizer.cap(textSanitizer.medium(subject ?: 'SkinBox SMTP test'), 200)
        def cleanBody    = TextSanitizer.cap(body ?: 'If you received this, the SkinBox SMTP pipeline is healthy.', 2000)
        try {
            emailService.send(to.trim(), cleanSubject, cleanBody)
            // Distinct event type — was mislogged as ADMIN_GRANTED, which
            // polluted the audit-by-event filter (a test email showed up
            // as a privilege grant) and inflated the ADMIN_GRANTED count.
            auditService?.log('ADMIN_TEST_EMAIL', adminUserId, null, null,
                "SMTP test email sent to ${to.trim()}")
            log.info("Admin ${adminUserId} fired SMTP test email to ${to}")
            [sent: true, to: to.trim()]
        } catch (Exception e) {
            log.error("SMTP test email failed: ${e.message}", e)
            throw new BadRequestException('SEND_FAILED', "SMTP send failed: ${e.message}")
        }
    }

    /**
     * Admin-scoped view of a target user's wallet transaction history
     * (batch 568). Returns the 100 most-recent rows — same cap as the
     * user's own `/api/wallet/transactions` endpoint. Meant for fraud
     * triage: staff clicking a user row in the Users tab needs to see
     * who funded the wallet, when, and how the money left, without
     * bouncing to a separate SQL query path.
     */
    List<Map> listTransactionsFor(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        def user = steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
        if (wallet == null) return []
        // A failed read is an error, never an empty money trail.
        def page = org.springframework.data.domain.PageRequest.of(0, 100)
        transactionRepository.findByWalletIdOrderByCreatedAtDesc(wallet.id, page).collect { tx ->
            [
                id:              tx.id,
                type:            tx.type,
                status:          tx.status,
                amount:          tx.amount,
                currency:        tx.currency,
                description:     tx.description,
                stripeReference: tx.stripeReference,
                // Tells a refunded purchase (money in) from a refunded deposit (money out).
                listingId:       tx.listingId,
                createdAt:       tx.createdAt,
                updatedAt:       tx.updatedAt
            ]
        }
    }

    /**
     * One deposit as the refund form needs it. `remaining` is computed as
     * StripeService.refundDeposit computes it, so the amount the form offers
     * is one the refund accepts. Reads only.
     */
    Map depositForRefund(Long adminUserId, Long depositTxId) {
        requireAdmin(adminUserId)
        def tx = transactionRepository.findById(depositTxId).orElseThrow { new NotFoundException("Transaction", depositTxId) }
        def refunded = (transactionRepository.sumRefundsByDeposit(tx.id) ?: BigDecimal.ZERO)
            .setScale(2, java.math.RoundingMode.HALF_UP)
        def left = (tx.amount - refunded).max(BigDecimal.ZERO)
        def owner = walletOwnerUser(tx.walletId)
        [
            id:            tx.id,
            type:          tx.type,
            status:        tx.status,
            amount:        tx.amount,
            refunded:      refunded,
            remaining:     tx.type == 'DEPOSIT' && tx.status == 'COMPLETED' ? left : BigDecimal.ZERO,
            createdAt:     tx.createdAt,
            userId:        owner?.id,
            userName:      owner?.displayName,
            walletBalance: walletRepository.findById(tx.walletId).orElse(null)?.balance
        ]
    }

    /**
     * Admin-to-user direct message (batch 580). Pushes one
     * ADMIN_MESSAGE notification to a single target user. Useful for
     * one-off heads-ups ("we noticed you haven't verified your email
     * — please do so soon") without opening a full support ticket.
     * Rejects banned users (no point notifying a locked account) and
     * validates title + body lengths.
     */
    Map sendDirectMessage(Long adminUserId, Long targetUserId, String title, String body, String path) {
        requireAdmin(adminUserId)
        if (notificationService == null) {
            throw new BadRequestException('MESSAGE_UNAVAILABLE', 'Notification service is not wired')
        }
        def target = steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        if (Boolean.TRUE.equals(target.banned)) {
            throw new BadRequestException('USER_BANNED',
                'Cannot message a banned user — unban them first or reply via their support ticket')
        }
        def cleanTitle = (title ?: '').trim()
        if (cleanTitle.isEmpty()) {
            throw new BadRequestException('EMPTY_TITLE', 'Message title is required')
        }
        if (cleanTitle.length() > 120) cleanTitle = TextSanitizer.cap(cleanTitle, 120)
        def cleanBody = (body ?: '').trim()
        if (cleanBody.length() > 500) cleanBody = TextSanitizer.cap(cleanBody, 500)
        def cleanPath = (path ?: '').trim()
        if (cleanPath.length() > 200) cleanPath = null
        if (cleanPath != null && !cleanPath.isEmpty() && !cleanPath.startsWith('/')) {
            throw new BadRequestException('INVALID_PATH',
                'Message path must be an in-site URL starting with "/" (or blank)')
        }
        try {
            notificationService.push(targetUserId, 'ADMIN_MESSAGE',
                cleanTitle,
                cleanBody.isEmpty() ? null : cleanBody,
                null,
                cleanPath.isEmpty() ? null : cleanPath)
        } catch (Exception e) {
            // Two bugs here previously:
            //   1) `e` was dropped — the new BadRequestException carried no
            //      chained cause, so the global handler logged the wrapper
            //      with no root-cause trace. Use the cause-preserving 3-arg
            //      ctor so MDC + logs keep the full chain.
            //   2) `${e.message}` was interpolated into the user-facing
            //      response. NotificationService failures come from JPA /
            //      JDBC / Jackson — their messages routinely carry SQL
            //      fragments, constraint names ("notification_pkey"), and
            //      table names. Echoing them lets an admin probe internals.
            //      Fixed message; root cause stays in the log line.
            log.error("Direct message push failed for admin=${adminUserId} target=${targetUserId}: ${e.message}", e)
            throw new BadRequestException('SEND_FAILED',
                'Failed to deliver direct message', e)
        }
        auditService?.log('ADMIN_MESSAGE_SENT', adminUserId, targetUserId, null,
            "Message: '${cleanTitle}'")
        log.info("Admin ${adminUserId} sent direct message to user ${targetUserId}: '${cleanTitle}'")
        [sent: true, to: targetUserId]
    }

    /**
     * Broadcast a single notification row to every non-banned,
     * non-deletion-pending user (batch 566). Inserts in 500-user
     * batches keyed on `id ASC` so a 100k-user table doesn't
     * produce one 30-second transaction — each batch commits on its
     * own. Banned/deletion-pending users are excluded server-side
     * (they can't / shouldn't act on it). Kind is always
     * `ADMIN_BROADCAST` so the bell UI's icon map knows how to
     * render it.
     *
     * Hard cap of 10k users per call as a belt-and-braces guard;
     * ops with bigger audiences should queue a background job.
     * Returns `{sent, batches}` so the admin form can show "sent
     * to 3,421 users".
     */
    Map broadcastNotification(Long adminUserId, String title, String body, String path) {
        requireAdmin(adminUserId)
        if (notificationService == null) {
            throw new BadRequestException('BROADCAST_UNAVAILABLE', 'Notification service is not wired')
        }
        def cleanTitle = (title ?: '').trim()
        if (cleanTitle.isEmpty()) {
            throw new BadRequestException('EMPTY_TITLE', 'Broadcast title is required')
        }
        if (cleanTitle.length() > 120) cleanTitle = TextSanitizer.cap(cleanTitle, 120)
        def cleanBody = (body ?: '').trim()
        if (cleanBody.length() > 500) cleanBody = TextSanitizer.cap(cleanBody, 500)
        def cleanPath = (path ?: '').trim()
        if (cleanPath.length() > 200) cleanPath = null
        if (cleanPath != null && !cleanPath.isEmpty() && !cleanPath.startsWith('/')) {
            throw new BadRequestException('INVALID_PATH',
                'Broadcast path must be an in-site URL starting with "/" (or blank)')
        }

        int BATCH = 500
        int HARD_CAP = 10_000
        int sent = 0
        int batches = 0
        for (int page = 0; page < (HARD_CAP / BATCH); page++) {
            def ids = steamUserRepository.findActiveUserIds(
                org.springframework.data.domain.PageRequest.of(page, BATCH))
            if (ids == null || ids.isEmpty()) break
            batches++
            ids.each { uid ->
                try {
                    notificationService.push(uid, 'ADMIN_BROADCAST',
                        cleanTitle,
                        cleanBody.isEmpty() ? null : cleanBody,
                        null,
                        cleanPath.isEmpty() ? null : cleanPath)
                    sent++
                } catch (Exception e) {
                    log.warn("Broadcast push failed for uid=${uid}: ${e.message}")
                }
            }
            if (ids.size() < BATCH) break  // last page
        }
        auditService?.log(AuditService.ANNOUNCEMENT_CREATED, adminUserId, null, null,
            "Broadcast: '${cleanTitle}' → ${sent} user(s)")
        log.info("Admin ${adminUserId} broadcast notification '${cleanTitle}' to ${sent} user(s) in ${batches} batch(es)")
        [sent: sent, batches: batches]
    }

    /**
     * Users who have requested self-service deletion (GDPR/DSAR).
     * Returned oldest-request-first so the admin queue picks up the
     * tail of the backlog. Admin reviews each, confirms outstanding
     * obligations are clear, then either cancels (keeps account) or
     * bans (effective delete marker — the user can't log back in).
     */
    List<Map> listDeletionRequests() {
        steamUserRepository.findDeletionRequested().collect { u ->
            def wallet = walletRepository.findByUsername("steam_${u.steamId64}")
            def walletId = wallet?.id ?: -1L
            long pendingWithdrawals = wallet == null ? 0L :
                transactionRepository.countPendingWithdrawals(walletId)
            // Open trades as either buyer or seller — admin must clear these before finalising.
            int openTrades = (tradeRepository?.findByParticipant(u.id) ?: [])
                .count { t -> !(t.state in ['VERIFIED','CANCELLED']) } as int
            [
                id:                   u.id,
                steamId64:            u.steamId64,
                displayName:          u.displayName,
                email:                u.email,
                deletionRequestedAt:  u.deletionRequestedAt,
                banned:               u.banned ?: false,
                walletBalance:        wallet?.balance ?: BigDecimal.ZERO,
                pendingWithdrawals:   pendingWithdrawals,
                pendingDeposits:      wallet == null ? 0L : transactionRepository.countPendingDeposits(walletId),
                openTrades:           openTrades
            ]
        }
    }

    /** A Steam trade offer dies after two weeks, so a return offer older than
     *  this is over whatever our row says. */
    private static final long RETURN_OFFER_LIFE_MS = 30L * 24L * 60L * 60L * 1000L

    /** Deleting the account wipes its trade URL, and the bot needs that to send
     *  a skin back, so nothing of theirs may still be in the bot or on its way. */
    private void requireNothingHeldByBot(Long userId) {
        def E = com.sboxmarket.model.EscrowedItem
        long now = System.currentTimeMillis()
        def held = (escrowedItemRepository?.findBySellerUserIdAndCustodyStateIn(userId,
            [E.PENDING_DEPOSIT, E.IN_ESCROW_HOLD, E.IN_TRADE_PROTECTION, E.IN_CUSTODY, E.RETURNED]) ?: []).findAll {
            it.custodyState != E.RETURNED || (it.returnConfirmedAt == null && it.returnRequestedAt != null
                && now - it.returnRequestedAt < RETURN_OFFER_LIFE_MS)
        }
        if (!held.isEmpty()) {
            throw new BadRequestException('ITEMS_IN_CUSTODY',
                "Our bot still has ${held.size()} of this user's items. Cancel their listings, then finalise " +
                "once they accept the return offers")
        }
    }

    /** Offers and bids on a deleted seller's listings, and the offers the
     *  deleted user made, end here, and the other side is told. */
    private void closeDealsOfDeletedUser(Long userId, List<com.sboxmarket.model.Listing> closedListings) {
        long now = System.currentTimeMillis()
        def incoming = closedListings.collectMany { offerRepository.findPendingForListing(it.id) ?: [] }
        def outgoing = offerRepository.findPendingByBuyer(userId) ?: []
        def offers = incoming + outgoing
        offers.each { it.status = 'CANCELLED'; it.updatedAt = now }
        if (!offers.isEmpty()) offerRepository.saveAll(offers)
        closeCounteredParents(offers)
        incoming.each {
            if (it.buyerUserId != null) notificationService?.safePush(it.buyerUserId, 'OFFER_REJECTED',
                "Offer cancelled · ${it.itemName ?: 'listing'}", 'The seller closed their account.', it.id, '/offers')
        }
        outgoing.each {
            if (it.sellerUserId != null) notificationService?.safePush(it.sellerUserId, 'OFFER_REJECTED',
                "Offer cancelled · ${it.itemName ?: 'listing'}", 'The buyer closed their account.', it.id, '/offers')
        }
        closedListings.findAll { it.listingType == 'AUCTION' }.each { listing ->
            bidService?.announceCancelled(listing, 'The seller closed their account.')
            def live = (bidRepository.findByListing(listing.id) ?: []).findAll { it.status in ['WINNING', 'OUTBID'] }
            if (live.isEmpty()) return
            live.each { it.status = 'CANCELLED' }
            bidRepository.saveAll(live)
            live*.bidderUserId.findAll { it != null }.unique().each { uid ->
                notificationService?.safePush(uid, 'AUCTION_CANCELLED',
                    "Auction cancelled · ${listing.item?.name ?: 'an auction'}",
                    'The seller closed their account. No charge was made.', listing.id,
                    listing.item?.id != null ? "/item/${listing.item.id}" : null)
            }
        }
    }

    /**
     * Finalise a user's self-service deletion request. Scrubs PII
     * (display name, avatar, email, trade URL) to empty placeholders,
     * wipes admin notes + 2FA secret, and marks the account banned so
     * the user can't sign back in. Does NOT delete rows — listings,
     * trades, transactions stay intact for audit/chargeback defence.
     *
     * Refuses if there's money in the wallet, a PENDING withdrawal or card payment, or an open
     * (not VERIFIED / CANCELLED) trade the admin should resolve first.
     */
    @Transactional
    Map finalizeDeletion(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        def user = steamUserRepository.findByIdForUpdate(targetUserId) ?: steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException('SteamUser', targetUserId) }
        if (user.deletionRequestedAt == null) {
            throw new BadRequestException('NO_REQUEST', 'User has no pending deletion request')
        }
        // The only admin could lock everyone out of the staff pages.
        if (user.role == 'ADMIN') {
            throw new BadRequestException('CANT_DELETE_ADMIN', 'This is an admin account. Take the admin role away first, then finalise the deletion')
        }
        // Outstanding-obligation checks — don't want to finalise an
        // account whose payout hasn't cleared or who still has a trade
        // in escrow. Admin has to resolve those first.
        // Locked until this commits, as in createDepositSession: a card payment
        // is either there to be seen below, or is refused as the account is closed.
        String walletName = "steam_${user.steamId64}"
        def wallet = walletRepository.findByUsernameForUpdate(walletName) ?: walletRepository.findByUsername(walletName)
        if (wallet != null) {
            def walletId = wallet.id
            long pendingWithdrawals = transactionRepository.countPendingWithdrawals(walletId)
            if (pendingWithdrawals > 0L) {
                throw new BadRequestException('PENDING_WITHDRAWAL',
                    "User has ${pendingWithdrawals} pending withdrawal(s) — approve or reject first")
            }
            long pendingDeposits = transactionRepository.countPendingDeposits(walletId)
            if (pendingDeposits > 0L) {
                throw new BadRequestException('PENDING_DEPOSIT',
                    "User has ${pendingDeposits} card payment(s) still open, and the money would land on a closed account. " +
                    "Each is credited or expires by itself, usually within 2 days. Finalise after that")
            }
        }
        if (tradeRepository != null) {
            def openTrades = tradeRepository.findByParticipant(targetUserId).findAll {
                !(it.state in ['VERIFIED','CANCELLED'])
            }
            if (!openTrades.isEmpty()) {
                throw new BadRequestException('OPEN_TRADES',
                    "User has ${openTrades.size()} open trade(s) — release or cancel first")
            }
        }
        requireNothingHeldByBot(targetUserId)
        // Finalising locks the account for good, so money left in the wallet
        // could never be taken out. The help page promises this check.
        if (wallet?.balance != null && wallet.balance > BigDecimal.ZERO) {
            throw new BadRequestException('WALLET_NOT_EMPTY',
                "User still has ${MoneyText.usd(wallet.balance)} in their wallet — it must be withdrawn or debited first")
        }
        // Scrub PII. The row stays (soft-delete) for audit + chargeback
        // records — rows referencing this user id (listings, trades,
        // transactions) keep their foreign keys intact. Steam ID stays
        // so admin can still trace the account; display name is
        // replaced with a deterministic "Deleted user #N" handle.
        user.displayName = "Deleted user #${targetUserId}".toString()
        user.avatarUrl = null
        user.profileUrl = null
        user.email = null
        // V63 — clear canonical_email alongside the raw email so the
        // deleted account no longer occupies its mailbox's slot in the
        // partial UNIQUE index on canonical_email. Without this clear, a
        // legitimate user whose original Gmail mailbox got swept into a
        // deletion would be unable to reuse that same mailbox on a fresh
        // SkinBox account ever again — the soft-deleted row would keep
        // holding the unique slot.
        user.canonicalEmail = null
        user.emailVerified = false
        user.emailVerificationToken = null
        user.tradeUrl = null
        user.totpSecret = null
        user.lastTotpStep = null
        // Wipe stored recovery-code hashes alongside the secret. The PII
        // scrub above zeroes the user's identifying columns; leaving the
        // hashed backup codes on a row whose totpSecret is null violates
        // the "2FA enabled ↔ recovery codes exist" invariant that
        // reset2faFor explicitly enforces (with the same rationale: a
        // future code path that consumes codes without the totpSecret
        // gate would see orphan hashes from a deleted account). The
        // hashes are not catastrophic on their own (SHA-256 of high-
        // entropy 12-char codes is not brute-forceable) but the docstring
        // promises a PII scrub and recovery-code hashes are user-bound
        // secrets — match the user-initiated /2fa/disable + reset2faFor
        // behaviour that clears all three TOTP columns atomically.
        user.totpRecoveryCodes = null
        user.adminNotes = (user.adminNotes ?: '') +
            "\n[DELETION finalised by admin ${adminUserId} on ${new Date()}]"
        user.banned = true
        user.banReason = DELETED_BAN_REASON
        user.deletionRequestedAt = null  // request is now fulfilled
        // Bump sessionEpoch so any still-live session (legit owner OR
        // attacker) is kicked on next /api/* request. Same rationale as
        // batch 592's banUser fix: the PII is gone but until the cookie
        // dies, the session still passes auth. Match the behaviour.
        user.sessionEpoch = System.currentTimeMillis()
        steamUserRepository.save(user)

        // Cancel any active listings so the marketplace stays clean —
        // same behaviour as banUser.
        def active = listingRepository.findActiveBySeller(targetUserId)
        active.each { it.status = 'CANCELLED' }
        if (!active.isEmpty()) listingRepository.saveAll(active)
        closeDealsOfDeletedUser(targetUserId, active)
        bidService?.withdrawBidsAfterCommit(targetUserId)

        // Sweeper-load cleanup (batch 313). Without these, background
        // jobs keep processing orphan rows for a deleted user forever:
        //   - WatchlistAlertService sweeper scans ACTIVE alerts every
        //     5 minutes.
        //   - BuyOrderService.tryMatch walks ACTIVE orders on every
        //     new listing (bonGuard rejects the actual purchase, but
        //     each match-attempt still burns wallet + steam-user
        //     lookups).
        // Each wrapped in try/catch so one repo blip doesn't block the
        // deletion; admin can run the ban command again to re-run.
        try {
            if (watchlistAlertRepository != null) {
                def wiped = watchlistAlertRepository.deleteByUser(targetUserId)
                if (wiped > 0) log.info("finalizeDeletion: wiped ${wiped} watchlist alert(s) for user ${targetUserId}")
            }
        } catch (Exception e) {
            log.warn("finalizeDeletion: watchlist-alert cleanup failed for ${targetUserId}: ${e.message}")
        }
        try {
            if (buyOrderService != null) {
                int n = buyOrderService.cancelAllForUser(targetUserId)
                if (n > 0) log.info("finalizeDeletion: cancelled ${n} buy order(s) for user ${targetUserId}")
            }
        } catch (Exception e) {
            log.warn("finalizeDeletion: buy-order cleanup failed for ${targetUserId}: ${e.message}")
        }
        // Preference-row cleanup (batch 351). User_blocks, seller_follows,
        // and saved_searches are pure personal state — no third-party
        // interest in preserving them past the user's account deletion.
        // Per-repo try/catch so one blip doesn't poison the loop; the
        // deletion is already committed above, these are just cleanup.
        //
        // UserBlock: wipe both directions. When Alice deletes her
        // account, her block list (blocker=Alice) AND every row where
        // she was the target (blocked=Alice) both get removed so no
        // dead FKs linger on other users' block lists either.
        try {
            if (userBlockRepository != null) {
                int a = userBlockRepository.deleteByBlocker(targetUserId)
                int b = userBlockRepository.deleteByBlocked(targetUserId)
                if (a + b > 0) log.info("finalizeDeletion: wiped ${a + b} user_block row(s) for user ${targetUserId}")
            }
        } catch (Exception e) {
            log.warn("finalizeDeletion: user-block cleanup failed for ${targetUserId}: ${e.message}")
        }
        // SellerFollow: wipe both directions — as follower (the user's
        // follow list) and as seller target (incoming follower rows
        // pointing at the deleted account).
        try {
            if (sellerFollowRepository != null) {
                int a = sellerFollowRepository.deleteByFollower(targetUserId)
                int b = sellerFollowRepository.deleteBySeller(targetUserId)
                if (a + b > 0) log.info("finalizeDeletion: wiped ${a + b} seller_follow row(s) for user ${targetUserId}")
            }
        } catch (Exception e) {
            log.warn("finalizeDeletion: seller-follow cleanup failed for ${targetUserId}: ${e.message}")
        }
        try {
            if (savedSearchRepository != null) {
                int n = savedSearchRepository.deleteByUser(targetUserId)
                if (n > 0) log.info("finalizeDeletion: wiped ${n} saved_search row(s) for user ${targetUserId}")
            }
        } catch (Exception e) {
            log.warn("finalizeDeletion: saved-search cleanup failed for ${targetUserId}: ${e.message}")
        }
        // GDPR PII scrub of user-authored free text (audit P2). The deletion
        // docstring promises a PII scrub, but the user's review comments + trade
        // chat bodies survived as plain text on rows keyed by other entities.
        // Blank them while keeping the row skeletons (rating + FK, thread
        // structure + read-receipts) so the counterparty's aggregate review
        // score and the audit trail stay intact. Per-repo try/catch — the
        // (support_messages.author is a ROLE, not a user id, so support-ticket
        // bodies need a ticket-join scrub — tracked separately, not done here.)
        //
        // NOT wrapped in try/catch on purpose. These are @Modifying bulk UPDATEs
        // running in finalizeDeletion's own @Transactional context: a failure
        // here ALREADY marks the transaction rollback-only, so swallowing the
        // exception would let the method return "finalised: true" while Spring
        // silently rolls the WHOLE deletion back (user left unbanned, PII
        // intact) — a silent GDPR-compliance failure. Letting it propagate makes
        // the scrub ATOMIC with the deletion: either the account is banned AND
        // its PII is gone, or the admin gets a visible error and retries. That
        // is the correct semantics for an erasure request. (self-review fix)
        if (reviewRepository != null) {
            int n = reviewRepository.blankCommentsByAuthor(targetUserId)
            if (n > 0) log.info("finalizeDeletion: scrubbed ${n} review comment(s) for user ${targetUserId}")
            // The comment went but the author name on the review stayed, so
            // other sellers' stalls kept showing who wrote it.
            reviewRepository.renameAuthor(targetUserId, "Deleted user #${targetUserId}".toString())
        }
        // Public loadouts kept the old owner name in Discover and on share
        // cards. Make them private under the placeholder handle.
        if (loadoutRepository != null) {
            loadoutRepository.hideAndRenameForOwner(targetUserId, "Deleted user #${targetUserId}".toString())
        }
        if (tradeMessageRepository != null) {
            int n = tradeMessageRepository.blankBodiesBySender(targetUserId)
            if (n > 0) log.info("finalizeDeletion: scrubbed ${n} trade message(s) for user ${targetUserId}")
        }
        // Revoke all the deleted user's API keys — a GDPR-finalised ("deleted")
        // account must not retain programmatic access; an outstanding sbx_live_…
        // key otherwise keeps authenticating as the erased account. (audit P2)
        try {
            int revoked = apiKeyService?.revokeAll(targetUserId, adminUserId) ?: 0
            if (revoked > 0) log.info("finalizeDeletion: revoked ${revoked} API key(s) for user ${targetUserId}")
        } catch (Exception e) {
            log.warn("finalizeDeletion: API-key revoke failed for ${targetUserId}: ${e.message}")
        }

        auditService?.log(AuditService.USER_BANNED, adminUserId, targetUserId, null,
            "Deletion finalised for user #${targetUserId}")
        log.warn("Admin ${adminUserId} finalised deletion of user ${targetUserId}")
        [id: user.id, finalised: true]
    }

    /**
     * Read + update staff-only internal notes attached to a user. Never
     * visible to the user themselves — stored in admin_notes which is
     * @JsonIgnore'd on SteamUser. Audit-logged so abuse is traceable.
     */
    Map readAdminNotes(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        def user = steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException('SteamUser', targetUserId) }
        [userId: user.id, adminNotes: user.adminNotes ?: '']
    }

    @Transactional
    Map writeAdminNotes(Long adminUserId, Long targetUserId, String notes) {
        requireAdmin(adminUserId)
        def user = steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException('SteamUser', targetUserId) }
        // Cap at 4000 chars — matches the TEXT column but keeps the
        // payload reasonable + prevents admins from accidentally dumping
        // a log file into the field.
        def clean = textSanitizer?.clean(notes, 4000) ?: (notes?.take(4000))
        user.adminNotes = clean
        steamUserRepository.save(user)
        auditService?.log(AuditService.ADMIN_NOTES_UPDATED, adminUserId, targetUserId, null,
            "Updated admin notes (${(clean ?: '').length()} chars)")
        log.info("Admin ${adminUserId} updated admin notes on user ${targetUserId}")
        [userId: user.id, adminNotes: user.adminNotes ?: '']
    }

    /**
     * Wipe a user's TOTP secret — support path for locked-out users who
     * have lost access to their authenticator app. The user can then re-
     * enrol from Profile → Personal Info. Deliberately high-privilege: admin-only
     * (not CSR) because it disables a second factor. Every call lands in
     * the audit log so abuse is visible.
     */
    @Transactional
    Map reset2faFor(Long adminUserId, Long targetUserId, String note) {
        requireAdmin(adminUserId)
        def target = steamUserRepository.findById(targetUserId)
            .orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        if (target.totpSecret == null || target.totpSecret.isEmpty()) {
            throw new BadRequestException("NO_TOTP",
                "User does not have 2FA enabled — nothing to reset")
        }
        target.totpSecret = null
        target.lastTotpStep = null
        // Wipe stored recovery-code hashes alongside the secret. Leaving
        // them on a row that has totpSecret == null violates the
        // confirm2fa invariant "2FA enabled ↔ recovery codes exist" and
        // creates a stale-state landmine: if the user later re-enrols and
        // confirm2fa misfires (e.g. a future refactor splits secret /
        // codes into separate writes) the row could end up with orphaned
        // hashes someone else minted, indistinguishable from fresh ones.
        // Matches the user-initiated /2fa/disable flow which clears all
        // three columns atomically.
        target.totpRecoveryCodes = null
        // Bump sessionEpoch — 2FA reset is almost always a compromise-
        // recovery action (user lost phone / account got hijacked).
        // Revoking live sessions kicks any attacker currently signed in
        // with the old second-factor-less cookie. The legitimate user
        // just re-signs in via Steam, so no user-facing breakage.
        target.sessionEpoch = System.currentTimeMillis()
        steamUserRepository.save(target)
        // A compromise recovery: keys minted by whoever held the account go too.
        try {
            apiKeyService?.revokeAll(targetUserId, adminUserId)
        } catch (Exception e) {
            log.warn("API key revoke on 2FA reset failed for user ${targetUserId}: ${e.message}")
        }
        def cleanNote = textSanitizer.medium(note) ?: '(no note)'
        notificationService?.safePush(targetUserId, 'TWOFA_RESET',
            "Your 2FA was reset by staff",
            "Two-factor authentication has been disabled on your account. Please re-enrol from Profile → Personal Info next time you sign in.",
            null, '/profile')
        // The wrong codes typed before asking for help keep both locks shut
        // for 15 minutes, on the authenticator they are about to set up too.
        totpService?.clearFails(targetUserId)
        com.sboxmarket.controller.ProfileController.forgetFailedCodes(targetUserId)
        // Security alert email (batch 575), without the staff note: that is
        // for the audit log. Admin-reset-2FA is a
        // high-impact action — an attacker with stolen staff creds
        // could disable a user's second factor silently unless the
        // user sees an out-of-band notification. Fire to the
        // verified email regardless of notification prefs — security
        // alerts are intentionally not opt-out-able (same policy
        // as batches 503 / 513 for email-change + trade-url-change).
        try {
            if (emailService != null && emailService.canSendSecurityTo(target)) {
                emailService.sendTwoFactorReset(target.email, target.displayName, null)
            }
        } catch (Exception e) {
            log.warn("2FA-reset email failed for user ${targetUserId}: ${e.message}")
        }
        auditService?.log(AuditService.TWOFA_RESET, adminUserId, targetUserId, null,
            "Reset 2FA for ${target.steamId64}: ${cleanNote}")
        log.info("Admin ${adminUserId} reset 2FA for user ${targetUserId}: ${cleanNote}")
        [id: target.id, totpEnabled: false]
    }

    @Transactional
    SteamUser revokeCsr(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        if (user.role != 'CSR') {
            throw new BadRequestException("NOT_CSR",
                "User is not a CSR — nothing to revoke")
        }
        user.role = 'USER'
        steamUserRepository.save(user)
        notificationService?.safePush(targetUserId, 'CSR_REVOKED',
            'CSR role revoked',
            'Your customer service role has been removed. You can still use SkinBox normally as a regular user.',
            null, '/profile')
        // Security alert email (batch 320). Mirror of CSR_GRANTED —
        // unauthorised revoke is part of the same attack pattern.
        try {
            if (emailService != null && emailService.canSendSecurityTo(user)) {
                emailService.sendRoleRevoked(user.email, user.displayName, 'CSR')
            }
        } catch (Exception e) {
            log.warn("Role-revoked email failed for user ${targetUserId}: ${e.message}")
        }
        auditService?.log(AuditService.CSR_REVOKED, adminUserId, targetUserId, null,
            "Revoked CSR from ${user.steamId64}")
        log.info("Admin ${adminUserId} revoked CSR from ${targetUserId}")
        user
    }

    @Transactional
    Map creditWallet(Long adminUserId, Long targetUserId, BigDecimal amount, String note) {
        requireAdmin(adminUserId)
        // Self-target guard — mirrors banUser / grantAdmin / forceLogout /
        // grantCsr. creditWallet was the last admin mutation missing the
        // check, and was the most exploitable one: an admin could push
        // up to the $10k cap into their OWN wallet in a single click,
        // with an operator-written "audit trail" note attributing the
        // grant to themselves. The audit row's subjectUserId = admin's
        // own id meant the action would not appear under the usual
        // "show me admin actions taken against user X" filter for any
        // OTHER user — the only forensic trail was an ADMIN_CREDIT row
        // whose actor and subject collapse to one id. The hard cap +
        // note requirement do nothing to deter a corrupt admin from
        // walking $10k home every day. Force the explicit "ask another
        // admin to credit your wallet" flow so the audit row's actor
        // and subject diverge, exactly like every other privileged
        // mutation. Symmetric for debit too — an admin shouldn't be
        // able to debit themselves either (would silently wipe a
        // mistakenly-large credit before another admin notices).
        if (adminUserId == targetUserId) {
            throw new BadRequestException("CANT_CREDIT_SELF",
                "You cannot adjust your own wallet — ask another admin")
        }
        // `signum() == 0` — semantic "is zero" — works regardless of
        // BigDecimal scale. `amount == BigDecimal.ZERO` was a sloppy
        // guard: BigDecimal's `equals()` is SCALE-SENSITIVE, so
        // `new BigDecimal("0.00").equals(BigDecimal.ZERO)` returns
        // FALSE (different scale). An admin sending `{"amount": 0.00}`
        // would have slipped past this gate and into the credit path
        // for a no-op $0 adjustment — not a money leak, but a tx row +
        // audit log + user notification for nothing, polluting the
        // user's wallet history. signum() reports -1/0/+1 by value, not
        // by encoded form.
        if (amount == null || amount.signum() == 0) {
            throw new BadRequestException("INVALID_AMOUNT", "Amount must be non-zero")
        }
        // A third decimal rounded one way in the wallet and the other way in the
        // ledger, a cent apart each time.
        if (amount.stripTrailingZeros().scale() > 2) {
            throw new BadRequestException("INVALID_AMOUNT", "Amount can't have fractions of a cent")
        }
        // Hard sanity cap on the per-call adjustment size — without this
        // a typo like "1000000" (instead of "100") walks $1M out of the
        // platform wallet or into a user's account in one click. Large
        // adjustments go through the same "manual payout" path as big
        // withdrawals so they hit a second set of eyes. Keeps the admin
        // tool useful for the common $5-$500 goodwill-credit case.
        BigDecimal abs = amount.abs()
        if (abs > new BigDecimal("10000")) {
            throw new BadRequestException("ADJUSTMENT_TOO_LARGE",
                "Single admin adjustment must not exceed \$10,000 — split into smaller credits or route through manual payout")
        }
        // Rolling per-admin 24h cumulative CREDIT cap. The per-call cap above
        // bounds ONE adjustment; this bounds the LOOP. Mirrors
        // CsrService.issueGoodwillCredit deliberately - same rolling window,
        // same repository query, keyed on the same kind of per-actor
        // reference - because it is the same threat, only 400x bigger.
        //
        // CREDITS ONLY, and deliberately NOT netted against debits. A debit
        // destroys balance rather than minting it, so bounding it protects
        // nothing; worse, netting would hand an attacker a reset button -
        // credit $10,000 to a confederate, then debit $10,000 out of some
        // OTHER funded wallet, and the running total returns to zero while
        // the confederate keeps the money. The `type` discriminator on the
        // sum ('ADJUSTMENT_CREDIT') already excludes debits, and the signum
        // guard here makes that intent explicit instead of incidental.
        //
        // ACTOR IDENTITY. This is only computable because the transaction row
        // written below now records WHICH admin acted - `admin_<id>` - exactly
        // as CSR stamps `csr_<id>`, and for exactly that reason. Until now the
        // row carried a constant 'admin' and the actor existed only in the
        // audit log, whose sole amount-bearing field is a 500-char free-text
        // summary assembled from operator-supplied note text. Parsing a dollar
        // figure back out of a string the actor helps write is not a money
        // control, so the identity was put where the arithmetic already lives.
        //
        // REACH, written down so the next reader inherits it instead of
        // re-deriving it as a discovery: this bounds ONE admin identity. An
        // attacker who also calls grantAdmin obtains a second identity with a
        // fresh budget. That path writes an ADMIN_GRANTED audit row, pushes a
        // bell notification and sends a security email, so it trades a silent
        // loop for a noisy privilege escalation. A platform-WIDE cap would
        // close that too and is deliberately NOT taken: one rogue actor would
        // then lock every honest admin out of the refund tool, and the
        // availability of the refund path is itself a money control.
        // CONCURRENCY: the admin's own user row is locked before the sum, so
        // parallel credits from one admin take turns and each sees the ones
        // before it; a burst can no longer pass the cap together.
        if (amount.signum() > 0) {
            steamUserRepository.findByIdForUpdate(adminUserId)
            def dailyCreditCap = new BigDecimal(dailyCreditCapStr)
            def creditWindowStart = System.currentTimeMillis() - (24L * 60L * 60L * 1000L)
            def usedToday = transactionRepository.sumByTypeReferenceSince(
                'ADJUSTMENT_CREDIT', "admin_${adminUserId}".toString(), creditWindowStart) ?: BigDecimal.ZERO
            if (usedToday + amount > dailyCreditCap) {
                throw new BadRequestException("ADMIN_DAILY_CAP",
                    "Admin daily wallet-credit cap is \$${dailyCreditCap.toPlainString()} - " +
                    "\$${usedToday.toPlainString()} already credited by this admin in the last 24h. " +
                    "Route the remainder through the manual payout path so it hits a second set of eyes.")
            }
        }
        // Note is required for audit trail — operator must leave a paper
        // trail on every adjustment, even small ones.
        if (note == null || note.trim().isEmpty()) {
            throw new BadRequestException("NOTE_REQUIRED",
                "Admin adjustments require a note for the audit trail")
        }
        // Sanitize + length-cap before persisting — note ends up in
        // Transaction.description, which staff read; the owner's screens
        // show StaffNotes.ADJUSTED instead. Every other admin reason field
        // (freezeWallet, banUser, forceCancelListing, etc.) runs through
        // textSanitizer.medium(); this path was the only one writing raw
        // operator input into a user-facing record. Uncapped raw text
        // also let a 10MB paste crash the row insert.
        def cleanNote = textSanitizer?.medium(note) ?: note.take(1000)
        if (cleanNote == null || cleanNote.trim().isEmpty()) {
            throw new BadRequestException("NOTE_REQUIRED",
                "Admin adjustments require a note for the audit trail")
        }
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
        if (wallet == null) throw new NotFoundException("Wallet", targetUserId)
        // Wallet-freeze gate. freezeWallet's contract (line 1736-1737 below) is
        // "all money-in / money-out paths refuse" — used for regulatory holds,
        // fraud investigations, or user-requested security lockouts. Every
        // OTHER money-path on the platform enforces this — WalletController.
        // deposit:365, WalletController.withdraw:385, AdminService.
        // approveWithdrawal:551, CsrService.issueGoodwillCredit:406 — but
        // creditWallet was the last hole: a compromised admin (or a second
        // admin clicking Credit on a stale Users tab) could push money into
        // or pull money out of a wallet staff deliberately locked, silently
        // bypassing the freeze. The Users-tab UI already surfaces walletFrozen
        // (line 723 above); this gate makes the action match the visual.
        // Unfreeze first if the credit is truly intended. Mirrors the gate
        // shape of approveWithdrawal (same WALLET_FROZEN code so the SPA
        // renders the same banner). Applies to BOTH credit (positive amount)
        // and debit (negative amount) — both are wallet mutations that the
        // freeze is meant to suspend.
        if (Boolean.TRUE.equals(wallet.frozen)) {
            throw new BadRequestException("WALLET_FROZEN",
                "Cannot adjust wallet — it is frozen" +
                    (wallet.frozenReason ? ": ${wallet.frozenReason}" : '') +
                    ". Unfreeze the wallet first, then re-issue the adjustment.")
        }
        wallet.balance = wallet.balance + amount
        if (wallet.balance < BigDecimal.ZERO) {
            throw new BadRequestException("WOULD_GO_NEGATIVE", "Adjustment would leave wallet negative")
        }
        walletRepository.save(wallet)

        final Long paidId = transactionRepository.save(new Transaction(
            walletId:        wallet.id,
            type:            amount > BigDecimal.ZERO ? 'ADJUSTMENT_CREDIT' : 'ADJUSTMENT_DEBIT',
            status:          'COMPLETED',
            amount:          amount.abs(),
            currency:        wallet.currency,
            // `admin_<id>`, not the bare constant 'admin' this carried until
            // now. The constant made every admin adjustment indistinguishable
            // from every other one, which is exactly why the rolling cap above
            // could not be built from this table. Same shape as CSR's
            // `csr_<id>`, same reason. Rows written BEFORE this change keep the
            // bare 'admin' and are therefore not counted by the rolling sum:
            // the window is fully accurate 24h after deploy and under-counts
            // (errs toward letting a credit through) until then.
            stripeReference: "admin_${adminUserId}",
            description:     "Admin adjustment: " + cleanNote
        ))?.id

        notificationService?.push(targetUserId,
            amount > BigDecimal.ZERO ? 'ADMIN_CREDIT' : 'ADMIN_DEBIT',
            "Wallet adjusted by staff · ${amount > 0 ? '+' : '-'}${MoneyText.usd(amount.abs())}",
            "${StaffNotes.ADJUSTED}. ${StaffNotes.CONTACT}".toString(), null, '/wallet')
        try {
            if (emailService?.canSendSecurityTo(user)) {
                emailService.sendWalletAdjusted(user.email, user.displayName, amount, wallet.balance, paidId)
            }
        } catch (Exception e) {
            log.warn("Wallet-adjusted email failed for user ${targetUserId}: ${e.message}")
        }

        auditService?.log(AuditService.ADMIN_CREDIT, adminUserId, targetUserId, wallet.id,
            "Adjusted wallet ${wallet.username} by \$${amount}: ${cleanNote}")
        log.info("Admin ${adminUserId} adjusted wallet ${wallet.id} by \$${amount}")
        // A commit that gives no answer: a second press would credit again.
        final Long walletId = wallet.id
        def answer = [walletId: wallet.id, newBalance: wallet.balance]
        com.sboxmarket.config.SaleWatch.watch(transactionManager, answer, false, false) {
            // The lock first, as in PurchaseService.buy.
            walletRepository.findByIdForUpdate(walletId)
            transactionRepository.existsById(paidId)
        }
        com.sboxmarket.config.SaleWatch.answerWith(answer,
            'We could not confirm this, so the wallet may already have been changed. Check the balance before you try again.')
        answer
    }

    /**
     * Freeze a user's wallet (batch 509). Softer than a ban — the user
     * can still sign in and browse, but all money-in / money-out paths
     * refuse. Use for regulatory holds, fraud-investigation pauses, or
     * a user-requested security lockout. A ban still cascades
     * everything (listings, offers, trades); this freezes just the
     * wallet. Reason is required for the audit trail.
     */
    @Transactional
    Map freezeWallet(Long adminUserId, Long targetUserId, String reason) {
        requireAdmin(adminUserId)
        if (reason == null || reason.trim().isEmpty()) {
            throw new BadRequestException("NOTE_REQUIRED",
                "Freeze reason is required for the audit trail")
        }
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
        if (wallet == null) throw new NotFoundException("Wallet", targetUserId)
        if (Boolean.TRUE.equals(wallet.frozen)) {
            return [walletId: wallet.id, frozen: true, noChange: true]
        }
        wallet.frozen = true
        wallet.frozenReason = textSanitizer.medium(reason)
        wallet.frozenAt = System.currentTimeMillis()
        walletRepository.save(wallet)

        notificationService?.push(targetUserId, 'ADMIN_DEBIT',
            "Your wallet has been frozen",
            wallet.frozenReason ?: 'Contact support for details.',
            wallet.id, '/wallet')

        // Security email (batch 584). Freezing a wallet blocks
        // deposits/withdrawals/purchases — high enough impact that
        // users need to see it out-of-band even if notifications
        // are globally off. Falls into the "security alert" bucket
        // (same policy as email-change / 2FA-reset): we fire
        // regardless of emailNotificationsEnabled so an attacker
        // with a stolen session can't silence the alarm.
        try {
            if (emailService != null && emailService.canSendSecurityTo(user)) {
                emailService.sendWalletFrozen(user.email, user.displayName, wallet.frozenReason)
            }
        } catch (Exception e) {
            log.warn("Wallet-frozen email failed for user ${targetUserId}: ${e.message}")
        }

        auditService?.log('WALLET_FROZEN', adminUserId, targetUserId, wallet.id,
            "Froze wallet ${wallet.username}: ${wallet.frozenReason}")
        log.warn("Admin ${adminUserId} froze wallet ${wallet.id}: ${wallet.frozenReason}")
        [walletId: wallet.id, frozen: true, reason: wallet.frozenReason]
    }

    @Transactional
    Map unfreezeWallet(Long adminUserId, Long targetUserId) {
        requireAdmin(adminUserId)
        // Same separation of duties as CANT_CREDIT_SELF: a freeze another
        // admin put on your wallet is not yours to lift.
        if (adminUserId == targetUserId) {
            throw new BadRequestException("CANT_UNFREEZE_SELF",
                "You cannot unfreeze your own wallet — ask another admin")
        }
        def user = steamUserRepository.findById(targetUserId).orElseThrow { new NotFoundException("SteamUser", targetUserId) }
        def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
        if (wallet == null) throw new NotFoundException("Wallet", targetUserId)
        if (!Boolean.TRUE.equals(wallet.frozen)) {
            return [walletId: wallet.id, frozen: false, noChange: true]
        }
        wallet.frozen = false
        wallet.frozenReason = null
        wallet.frozenAt = null
        walletRepository.save(wallet)

        notificationService?.push(targetUserId, 'ADMIN_CREDIT',
            "Your wallet has been unfrozen",
            "You can deposit, withdraw, and trade again.",
            wallet.id, '/wallet')

        // Unfreeze email (batch 584) — good-news counterpart to the
        // freeze alert. Closes the loop: user knows they're free to
        // transact again without opening the site.
        try {
            if (emailService != null && emailService.canSendSecurityTo(user)) {
                emailService.sendWalletUnfrozen(user.email, user.displayName)
            }
        } catch (Exception e) {
            log.warn("Wallet-unfrozen email failed for user ${targetUserId}: ${e.message}")
        }

        auditService?.log('WALLET_UNFROZEN', adminUserId, targetUserId, wallet.id,
            "Unfroze wallet ${wallet.username}")
        log.info("Admin ${adminUserId} unfroze wallet ${wallet.id}")
        [walletId: wallet.id, frozen: false]
    }

    // ── Listing moderation ──────────────────────────────────────────

    /**
     * Returns listings with at least one user report that are on the market
     * or in an unfinished trade (a reported listing that has just been bought
     * is the urgent one: a buyer's money is in it), ordered by
     * report_count DESC so the admin triages the loudest complaints first.
     * Each row includes the top 5 recent reasons + total distinct reporters
     * so the admin sees *what* is being flagged without opening a drill-down.
     */
    List<Map> findReportedListings(int limit = 50) {
        def lim = Math.min(Math.max(limit, 1), 200)
        def rows = listingRepository.selectReportedActive()?.take(lim)
        if (rows == null || rows.isEmpty()) return []
        def out = []
        rows.each { l ->
            // Only the live reports: a dismiss zeroes reportCount but keeps
            // the rows, and each new report adds one newest-first row.
            def reports = (listingReportRepository?.findByListingIdOrderByCreatedAtDesc(l.id) ?: [])
                .take((l.reportCount ?: 0) as int)
            def reasons = reports.take(5).collect { it.reason }
            def distinctReporters = reports.collect { it.reporterUserId }.unique().size()
            // Sold: "remove" no longer applies, the sale itself is the remedy.
            def openTrade = l.status == 'ACTIVE' ? null :
                (tradeRepository?.findAllByListingId(l.id) ?: []).find { !(it.state in ['VERIFIED', 'CANCELLED']) }
            out << [
                id:               l.id,
                itemName:         l.item?.name,
                itemId:           l.item?.id,
                price:            l.price,
                sellerName:       l.sellerName,
                sellerUserId:     l.sellerUserId,
                listedAt:         l.listedAt,
                status:           l.status,
                tradeId:          openTrade?.id,
                tradeState:       openTrade?.state,
                reportCount:      l.reportCount ?: 0,
                lastReportedAt:   l.lastReportedAt,
                distinctReporters: distinctReporters,
                topReasons:       reasons,
                recentNotes:      reports.take(3).collect { [reason: it.reason, note: it.note, at: it.createdAt] }
            ]
        }
        out
    }

    @Transactional
    Map forceCancelListing(Long adminUserId, Long listingId, String reason) {
        requireAdmin(adminUserId)
        def listing = listingRepository.findById(listingId).orElseThrow { new NotFoundException("Listing", listingId) }
        if (listing.status != 'ACTIVE') {
            throw new BadRequestException("NOT_ACTIVE", "Listing is not active")
        }
        def cleanReason = textSanitizer.medium(reason) ?: 'policy violation'
        // The seller keeps the item unless it is in Steam bot custody (the
        // custody sweep sends that one back on Steam) or a buyer's trade on it
        // could not be cancelled below.
        boolean returnItem = listing.sellerUserId != null &&
            escrowedItemRepository?.findByListingId(listingId) == null
        String itemIsWhere = returnItem ? 'The item is back in your inventory.'
            : steamEscrowService?.hasCustodyRow(listingId) ? BidService.BACK_TO_STEAM : null
        // Trade-in-escrow guard — must run BEFORE we flip the listing to
        // CANCELLED. If a buyer has already been escrowed against this
        // listing, tradeService.cancel refunds them and returns the item
        // to inventory. Without this, admin force-cancel traps the
        // buyer's funds and orphans the trade row. Mirrors the same
        // guard on SellService.cancelListing (batch 69 / trade-v1).
        if (tradeRepository != null && tradeService != null) {
            try {
                def openTrade = tradeRepository.findByListingId(listingId)
                if (openTrade != null && openTrade.state != 'VERIFIED' && openTrade.state != 'CANCELLED') {
                    tradeService.cancel(adminUserId, openTrade.id,
                        "Staff removed listing: ${cleanReason}")
                }
            } catch (Exception e) {
                returnItem = false
                itemIsWhere = null
                log.warn("Admin force-cancel trade refund failed for listing ${listingId}: ${e.message}")
            }
        }
        // Same row a seller's own unlist leaves (SellService.cancelListing):
        // owned by the seller, so it is back in inventory and can be relisted.
        // CANCELLED with no owner lost the item for good.
        if (returnItem) {
            listing.status = 'SOLD'
            listing.buyerUserId = listing.sellerUserId
            listing.soldAt = System.currentTimeMillis()
        } else {
            listing.status = 'CANCELLED'
        }
        listingRepository.save(listing)
        if (listing.sellerUserId != null) {
            notificationService?.push(listing.sellerUserId, 'LISTING_REMOVED',
                "Your listing was removed by staff",
                "${listing.item?.name}: ${cleanReason}" + (itemIsWhere ? " · ${itemIsWhere}" : ''), listing.id,
                // Not the item page: the listing is gone from it.
                itemIsWhere ? '/sell' : '/me/stall')
            try {
                def seller = steamUserRepository.findById(listing.sellerUserId)?.orElse(null)
                if (emailService?.canSendTo(seller, 'TRADES')) {
                    emailService.sendListingRemoved(seller.email, seller.displayName, listing.item?.name,
                        listing.price, cleanReason, itemIsWhere, listing.id)
                }
            } catch (Exception e) {
                log.warn("Listing-removed email failed for seller ${listing.sellerUserId}: ${e.message}")
            }
        }
        // Live-offer cleanup — same pattern as SellService.cancelListing.
        // Offer rows whose listing got force-cancelled should flip to
        // CANCELLED so the buyer's Offers tab reflects reality.
        //
        // "Live" is PENDING *or* COUNTERED — both are negotiation states
        // the buyer can still act on. The old findPendingForListing swept
        // PENDING-only: a COUNTERED buyer original was left dangling (its
        // child SELLER counter got cancelled but the COUNTERED parent
        // never reached a terminal state), so the buyer kept seeing a live
        // offer on a removed listing. findByListingId returns every offer
        // in one indexed query; we filter to the live pair here. (2026-05-20)
        try {
            def live = offerRepository.findByListingId(listingId)
                .findAll { it.status == 'PENDING' || it.status == 'COUNTERED' }
            def itemName = listing.item?.name ?: 'this item'
            def itemId = listing.item?.id
            live.each { o ->
                o.status = 'CANCELLED'
                o.updatedAt = System.currentTimeMillis()
            }
            if (!live.isEmpty()) offerRepository.saveAll(live)
            // Dedup per buyer — a buyer holding both a COUNTERED original
            // and its PENDING child counter has two rows on this listing
            // but should get one "offer cancelled" ping, not two.
            def notified = new HashSet<Long>()
            live.each { o ->
                if (o.buyerUserId == null || !notified.add(o.buyerUserId as Long)) return
                try {
                    notificationService?.push(o.buyerUserId, 'OFFER_REJECTED',
                        "Offer cancelled · ${itemName}",
                        "Staff removed the listing your offer was tied to.",
                        o.id,
                        itemId != null ? "/item/${itemId}" : '/offers')
                } catch (Exception e) {
                    log.warn("Admin offer-cancel push failed for buyer ${o.buyerUserId}: ${e.message}")
                }
            }
        } catch (Exception e) {
            log.warn("Admin force-cancel offer cleanup failed for listing ${listingId}: ${e.message}")
        }
        bidService?.announceCancelled(listing, 'Staff removed this listing.')
        // Mirror of SellService.cancelListing's auction-bidder fanout —
        // admin force-cancels should surface the same courtesy notification
        // so bidders aren't left wondering why their bid disappeared.
        if (listing.listingType == 'AUCTION' && bidRepository != null) {
            try {
                def bids = bidRepository.findByListing(listingId)
                def uniqueBidders = new LinkedHashSet<Long>()
                bids.each { b ->
                    if (b.status == 'WINNING' || b.status == 'OUTBID') {
                        b.status = 'CANCELLED'
                    }
                    if (b.bidderUserId != null) uniqueBidders.add(b.bidderUserId as Long)
                }
                if (!bids.isEmpty()) bidRepository.saveAll(bids)
                def itemName = listing.item?.name ?: 'an auction'
                uniqueBidders.each { uid ->
                    try {
                        notificationService?.push(uid, 'AUCTION_CANCELLED',
                            "Auction cancelled · ${itemName}",
                            'Staff removed this listing. No charge was made.',
                            listing.id,
                            listing.item?.id != null ? "/item/${listing.item.id}" : null)
                    } catch (Exception e) {
                        log.warn("AUCTION_CANCELLED (admin) push failed for uid=${uid}: ${e.message}")
                    }
                }
            } catch (Exception e) {
                log.warn("Auction bidder fan-out (admin force-cancel) failed for listing {}: {}", listingId, e.message)
            }
        }
        // Cart-holder fan-out (batch 504). Same pattern as SellService
        // self-cancel: tell every user with this listing queued in
        // their cart that the listing is gone, and scrub the rows so
        // the next /api/cart fetch is clean. Passes null for
        // excludeUserId via the seller's id (or 0L for system listings)
        // so admins don't get spammed about their own carts.
        if (cartItemRepository != null && notificationService != null) {
            try {
                def excludeUid = listing.sellerUserId ?: 0L
                def others = cartItemRepository.findOtherUsersWithListing(listingId, excludeUid) ?: []
                if (!others.isEmpty()) {
                    def itemName = listing.item?.name ?: 'an item'
                    def itemId = listing.item?.id
                    // Drop banned recipients (batch 316/317) — same bug
                    // class as the PurchaseService.buy fan-out.
                    def recipients = notificationService.filterActiveRecipients(others.take(50) as List<Long>)
                    recipients.each { uid ->
                        try {
                            notificationService.push(uid, 'CART_ITEM_SOLD',
                                "Cart item removed · ${itemName}",
                                "${itemName} was removed by staff. Other listings may still be available — find a similar one in the marketplace.",
                                listingId,
                                itemId != null ? "/item/${itemId}" : '/cart')
                        } catch (Exception e) {
                            log.warn("CART_ITEM_SOLD (admin-cancel) push failed for uid=${uid}: ${e.message}")
                        }
                    }
                }
                try {
                    cartItemRepository.deleteAllByListing(listingId)
                } catch (Exception e) {
                    log.warn("CART scrub failed for listing=${listingId} on admin-cancel: ${e.message}")
                }
            } catch (Exception e) {
                log.warn("CART fan-out failed for listing=${listingId} on admin-cancel: ${e.message}")
            }
        }

        // Close the loop for every user who reported this listing — they
        // filed a report and deserve to know their signal got action. Dedup
        // by reporter so two reports from the same user only trigger one
        // notification. Fire-and-forget; an exception here shouldn't roll
        // back the force-cancel itself (the listing is already gone and the
        // audit row is already written a few lines down).
        try {
            def reports = listingReportRepository?.findByListingIdOrderByCreatedAtDesc(listingId) ?: []
            def distinct = reports.collect { it.reporterUserId }.unique()
            distinct.each { uid ->
                if (uid == null) return
                try {
                    notificationService?.push(uid, 'REPORT_ACTIONED',
                        "Thanks — your report was actioned",
                        "The listing you flagged (${listing.item?.name ?: 'item'}) has been removed.",
                        listing.id, null)
                } catch (Exception inner) {
                    log.warn("Report-closed notification failed for user ${uid}: ${inner.message}")
                }
            }
        } catch (Exception outer) {
            log.warn("Failed to close report loop for listing ${listingId}: ${outer.message}")
        }
        auditService?.log(AuditService.LISTING_FORCE_CANCELLED, adminUserId, listing.sellerUserId, listing.id,
            "Force-cancelled listing ${listing.item?.name}: ${cleanReason}")
        log.info("Admin ${adminUserId} force-cancelled listing ${listingId}: ${cleanReason}")
        [id: listing.id, status: listing.status]
    }

    /**
     * Dismiss a listing's user reports without cancelling it — for when an
     * admin reviews and decides the reports were unfounded. Clears the
     * aggregate counter so the listing drops off the queue, and notifies
     * each distinct reporter that their report was reviewed (without
     * implying a bad faith on the reporter's part).
     */
    @Transactional
    Map dismissListingReports(Long adminUserId, Long listingId, String note, Long seenLastReportedAt = null) {
        requireAdmin(adminUserId)
        // Same turn-taking as ListingService.reportListing.
        if (seenLastReportedAt != null) listingRepository.findByIdForUpdate(listingId)
        def listing = listingRepository.findById(listingId).orElseThrow { new NotFoundException("Listing", listingId) }
        // Dismissing clears every live report, so one filed since the admin
        // looked would leave the queue without anyone having read it.
        if (seenLastReportedAt != null && (listing.lastReportedAt ?: 0L) > seenLastReportedAt) {
            throw new BadRequestException("REPORTS_CHANGED",
                "Not dismissed: this listing was reported again since you opened the queue.")
        }
        // Reports already dismissed once don't get a second "reviewed" ping.
        def reports = (listingReportRepository?.findByListingIdOrderByCreatedAtDesc(listingId) ?: [])
            .take((listing.reportCount ?: 0) as int)
        def cleanNote = textSanitizer.medium(note) ?: 'no policy violation found'
        def distinct = reports.collect { it.reporterUserId }.unique()
        distinct.each { uid ->
            if (uid == null) return
            try {
                notificationService?.push(uid, 'REPORT_REVIEWED',
                    "Your report was reviewed",
                    "Admins looked at the listing (${listing.item?.name ?: 'item'}) and decided not to take action.",
                    listing.id, listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}".toString() : null)
            } catch (Exception inner) {
                log.warn("Report-reviewed notification failed for user ${uid}: ${inner.message}")
            }
        }
        // Null out the aggregate so the reports queue drops this listing. The
        // detail rows in listing_reports stay — admins can still read them
        // later if a pattern emerges, and keeping history avoids the case
        // where the same listing gets re-reported and the prior context is
        // gone.
        listing.reportCount = 0
        listing.lastReportedAt = null
        listingRepository.save(listing)
        // Audit-log the dismissal — every other listing-moderation
        // mutation (force-cancel) writes an audit row; clearing a
        // listing's report counter is a staff judgement call that
        // belongs in the trail too, so an unfounded-vs-missed dismissal
        // is reviewable after the fact.
        try {
            auditService?.log('LISTING_REPORTS_DISMISSED', adminUserId, listing.sellerUserId, listing.id,
                "Dismissed ${reports.size()} report(s) on listing ${listing.item?.name ?: listingId}: ${cleanNote}")
        } catch (Exception e) {
            log.warn("LISTING_REPORTS_DISMISSED audit failed for listing ${listingId}: ${e.message}")
        }
        log.info("Admin ${adminUserId} dismissed ${reports.size()} reports on listing ${listingId}: ${cleanNote}")
        [id: listing.id, dismissed: reports.size(), distinctReporters: distinct.size()]
    }

    // ── Support ─────────────────────────────────────────────────────

    List<Map> listAllTickets(String statusFilter, String search = null) {
        def status = statusFilter ? statusFilter.toUpperCase() : ''
        def q = (search ?: '').trim()
        // Cap the free-text search (batch 576) — anything longer is abuse.
        // Strip null bytes so a crafted input can't poison Postgres.
        if (q.length() > 100) q = q.substring(0, 100)
        q = q.replace('\u0000', '')
        // The ticket search query declares ESCAPE '\\': match `_` / `%` literally.
        q = q.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
        // 500-row cap — consistent with listWithdrawals / listTrades.
        def all = q.isEmpty()
            ? (supportTicketRepository.findForAdmin(status) ?: [])
            : (supportTicketRepository.searchForAdmin(status, q) ?: [])
        // Newest first, but the waiting queue keeps its OLDEST 500, longest
        // wait on top, so the next ticket to answer is the first one.
        def since = all.any { it.status == 'WAITING_STAFF' } ? SupportService.waitingSince(supportMessageRepository) : [:]
        def rows = status in ['OPEN', 'WAITING_STAFF'] ? SupportService.longestWaitFirst(all, since) : all.take(500)
        if (rows.isEmpty()) return []
        // Fraud-signal enrichment (batch 525). Same pattern as batch 514
        // (withdrawals) and 515 (disputes) — give staff triage context
        // at the list level so they don't bounce into the user detail
        // drawer for every ticket. Batches user lookups by id (unique
        // set) to keep this O(N + K).
        def userIds = rows*.userId.findAll { it != null }.unique()
        def userById = userIds.isEmpty() ? [:] :
            steamUserRepository.findAllById(userIds).collectEntries { [(it.id): it] }
        // Wallet signals once per user, not once per ticket: a user with
        // several tickets re-ran the wallet lookup and a 500-transaction scan
        // for each of them.
        def worthReading = WalletSignals.worthReading(userById.values(), walletRepository, transactionRepository)
        Map<Long, List> walletSignalsByUser = [:]
        rows.collect { t ->
            def user = userById[t.userId]
            // lifetimeDisputes: see WalletSignals. Null-safe for users without a
            // wallet yet (shouldn't happen post-signup but belt-and-braces).
            def signals = user == null || !(user.id in worthReading) ? [0L, false] : walletSignalsByUser.computeIfAbsent(user.id) { Long uid ->
                long lifetimeDisputes = 0L
                boolean walletFrozen = false
                try {
                    def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
                    if (wallet != null) {
                        walletFrozen = Boolean.TRUE.equals(wallet.frozen)
                        lifetimeDisputes = WalletSignals.lifetimeDisputes(transactionRepository, wallet.id)
                    }
                } catch (Exception ignored) { /* fall through */ }
                [lifetimeDisputes, walletFrozen]
            }
            [
                id:             t.id,
                subject:        t.subject,
                category:       t.category,
                status:         t.status,
                userId:         t.userId,
                username:       t.username,
                createdAt:      t.createdAt,
                updatedAt:      t.updatedAt,
                waitingSince:   t.status == 'WAITING_STAFF' ? (since[t.id] ?: t.updatedAt) : null,
                // Fraud signals (batch 525).
                userCreatedAt:  user?.createdAt,
                userEmailVerified: user?.emailVerified,
                userBanned:     user?.banned,
                walletFrozen:   signals[1] as boolean,
                lifetimeDisputes: signals[0] as long
            ]
        }
    }

    Map getTicket(Long adminUserId, Long ticketId) {
        requireAdmin(adminUserId)
        def t = supportTicketRepository.findById(ticketId).orElseThrow { new NotFoundException("SupportTicket", ticketId) }
        def messages = supportMessageRepository.findByTicket(ticketId)
        def reported = reportedUserId(t, messages)
        [ticket: t, messages: messages, about: ticketPerson(t.userId, t.id),
         reported: reported == null || reported == t.userId ? null : ticketPerson(reported, t.id)]
    }

    /** The person a "report user" ticket is about: its first message names them
     *  on a "Target:" line (SupportController.reportUser). */
    private static Long reportedUserId(SupportTicket t, List messages) {
        if (t.category != 'FRAUD') return null
        def m = (messages ? messages[0].body ?: '' : '') =~ /(?m)^Target:.*\(#(\d{1,18})\) Steam ID \d{17}\s*$/
        m.find() ? m.group(1) as Long : null
    }

    /** What staff look up before answering: the ban, the money, the trades and
     *  deposits a ticket is usually about, and what was asked before. Null
     *  when the account is gone. */
    private Map ticketPerson(Long userId, Long ticketId) {
        def user = steamUserRepository.findById(userId)?.orElse(null)
        if (user == null) return null
        def few = org.springframework.data.domain.PageRequest.of(0, 50)
        def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
        def trades = tradeRepository?.findByParticipantPaged(userId, few) ?: []
        def settled = { it.state in ['VERIFIED', 'CANCELLED'] }
        def deposits = wallet == null ? [] : (transactionRepository.findByWalletIdOrderByCreatedAtDesc(wallet.id, few) ?: [])
            .findAll { it.type == 'DEPOSIT' }
        [
            id:           user.id,
            name:         user.displayName,
            banned:       Boolean.TRUE.equals(user.banned),
            banReason:    user.banReason,
            createdAt:    user.createdAt,
            walletBalance: wallet?.balance,
            walletFrozen: Boolean.TRUE.equals(wallet?.frozen),
            // Open trades first: those are the ones staff can still settle.
            trades:       (trades.findAll { !settled(it) } + trades.findAll(settled)).take(5).collect {
                [id: it.id, itemName: it.itemName, price: it.price, state: it.state, buying: it.buyerUserId == userId,
                 createdAt: it.createdAt, sentAt: it.sentAt]
            },
            deposits:     deposits.take(3).collect { [id: it.id, amount: it.amount, status: it.status, createdAt: it.createdAt] },
            tickets:      (supportTicketRepository.findByUser(userId, few) ?: []).findAll { it.id != ticketId }.take(5).collect {
                [id: it.id, subject: it.subject, status: it.status, updatedAt: it.updatedAt]
            }
        ]
    }

    @Transactional
    SupportMessage staffReply(Long adminUserId, Long ticketId, String body, Long lastSeenMessageId = null) {
        requireAdmin(adminUserId)
        def admin = steamUserRepository.findById(adminUserId).orElseThrow { new ForbiddenException("Unknown admin") }
        def t = SupportService.lockTicket(supportTicketRepository, ticketId)
        // Same state-machine guard as CsrService.reply: a stale admin tab must
        // not silently un-close a resolved ticket and ping the user about it.
        if (t.status == 'RESOLVED') {
            throw new BadRequestException("ALREADY_RESOLVED",
                "Ticket is resolved — ask the user to reopen it from their support page before replying")
        }
        // Keep line breaks, same as the user's side of the thread.
        def cleanBody = TextSanitizer.multiline(textSanitizer, body)
        if (!cleanBody || cleanBody.isEmpty()) {
            throw new BadRequestException("INVALID_BODY", "Reply body required")
        }
        SupportService.requireNothingUnread(supportMessageRepository, ticketId, lastSeenMessageId, 'Not sent')
        def msg = supportMessageRepository.save(new SupportMessage(
            ticketId:   ticketId,
            author:     'STAFF',
            authorName: textSanitizer.cleanShort(admin.displayName ?: 'Staff'),
            body:       cleanBody
        ))
        t.status = 'WAITING_USER'
        t.updatedAt = System.currentTimeMillis()
        supportTicketRepository.save(t)

        // Same delivery suppression as CsrService.reply: a banned owner
        // gets no bell or email about staff activity on a frozen ticket.
        def owner = null
        try {
            def lookup = steamUserRepository.findById(t.userId)
            owner = (lookup != null) ? lookup.orElse(null) : null
        } catch (Exception ignored) { /* treat as unknown */ }
        boolean ownerBanned = (owner != null && Boolean.TRUE.equals(owner.banned))
        if (!ownerBanned) {
            notificationService?.safePush(t.userId, 'SUPPORT_REPLY',
                "New reply on ticket #${t.id}",
                t.subject, t.id, "/support?ticket=${t.id}".toString())
        }
        // Email the user (batch 475 — same path as CsrService.reply).
        if (emailService != null && !ownerBanned) {
            try {
                def user = owner
                if (emailService.canSendSecurityTo(user)) {
                    emailService.sendSupportReply(user.email, user.displayName,
                        t.id, t.subject, cleanBody)
                }
            } catch (Exception e) {
                log.warn("Support-reply email failed for ticket ${t.id} (admin path): ${e.message}")
            }
        }
        // Audit-log the staff reply — every other staff mutation (bans,
        // credits, force-cancels) leaves an audit row; ticket actions
        // were the gap. Without this a staff member could read and reply
        // to a user's ticket with no forensic trail.
        auditService?.log(AuditService.TICKET_REPLIED, adminUserId, t.userId, ticketId,
            "Replied to ticket #${ticketId}: ${t.subject}")
        SupportService.watchReply(transactionManager, supportTicketRepository, supportMessageRepository, msg)
        msg
    }

    @Transactional
    SupportTicket closeTicket(Long adminUserId, Long ticketId, Long lastSeenMessageId = null) {
        requireAdmin(adminUserId)
        def t = SupportService.lockTicket(supportTicketRepository, ticketId)
        // State-machine guard — mirror SupportService.resolve. Re-resolving
        // an already-RESOLVED ticket silently bumped updatedAt for no
        // reason; a stale admin tab / double-click now gets a clean 400.
        if (t.status == 'RESOLVED') {
            throw new BadRequestException("ALREADY_RESOLVED", "Ticket is already resolved")
        }
        SupportService.requireNothingUnread(supportMessageRepository, ticketId, lastSeenMessageId)
        t.status = 'RESOLVED'
        t.updatedAt = System.currentTimeMillis()
        supportTicketRepository.save(t)
        // Tell the owner, as CsrService.close does (the admin toast says the
        // user can reopen, which they can't know about without a ping).
        def owner = null
        try {
            def lookup = steamUserRepository.findById(t.userId)
            owner = (lookup != null) ? lookup.orElse(null) : null
        } catch (Exception ignored) { /* treat as unknown */ }
        if (!(owner != null && Boolean.TRUE.equals(owner.banned))) {
            notificationService?.safePush(t.userId, 'TICKET_CLOSED',
                "Support ticket resolved · #${t.id}",
                t.subject, t.id, "/support?ticket=${t.id}".toString())
        }
        auditService?.log(AuditService.TICKET_CLOSED, adminUserId, t.userId, ticketId,
            "Closed ticket #${ticketId}: ${t.subject}")
        t
    }

    // ── Trade moderation ───────────────────────────────────────────

    /**
     * Admin view of all open or disputed trades. Ops uses this to clear
     * the queue when a buyer never confirms OR when a dispute fires.
     * Previously `findAll()` + Groovy filter + Groovy sort — now pushed
     * down to a single indexed JPQL query.
     */
    List<Map> listTrades(String stateFilter) {
        if (tradeRepository == null) return []
        if (stateFilter == 'STUCK') {
            return tradeRows(tradeRepository.findStuck(stuckCutoff(sellerResponseDays), stuckCutoff(autoReleaseDays),
                org.springframework.data.domain.PageRequest.of(0, 500)) ?: [])
        }
        def state = (stateFilter && stateFilter != 'ALL') ? stateFilter : ''
        // Hard-cap at 500 — matches the admin withdrawals queue cap. Past
        // that, ops should use the audit log / CSV for historical digging
        // rather than hydrating a mega-list into memory on every page.
        // LIMIT in SQL: the unpaged query hydrated every trade ever made
        // (thousands on "all") just to keep 500 of them.
        def trades = tradeRepository.findForAdmin(state,
            org.springframework.data.domain.PageRequest.of(0, 500)) ?: []
        tradeRows(trades)
    }

    /** The queue row of one trade, however old: an audit row links here. */
    List<Map> findTradeRow(Long tradeId) {
        def t = tradeRepository?.findById(tradeId)?.orElse(null)
        t == null ? [] : tradeRows([t])
    }

    private List<Map> tradeRows(List<com.sboxmarket.model.Trade> trades) {
        if (trades.isEmpty()) return []
        // Fraud-signal enrichment (batch 526). Batches buyer + seller
        // user lookups so dispute triage has the context inline: who's
        // the repeat-chargeback offender, whose account is fresh,
        // which side is banned. Tally user ids from BOTH sides into
        // one unique set so the join is O(distinct participants).
        def userIds = (trades*.buyerUserId + trades*.sellerUserId).findAll { it != null }.unique()
        def userById = userIds.isEmpty() ? [:] :
            steamUserRepository.findAllById(userIds).collectEntries { [(it.id): it] }
        // Lifetime chargeback cache per user id — computed once per
        // distinct id, reused for both sides of every trade where
        // they participate. Same pattern as batches 514 / 515 / 525.
        def worthReading = WalletSignals.worthReading(userById.values(), walletRepository, transactionRepository)
        Map<Long, Long> lifetimeCache = [:]
        Closure<Long> computeLifetimeDisputes = { Long uid ->
            if (!(uid in worthReading)) return 0L
            if (lifetimeCache.containsKey(uid)) return lifetimeCache[uid]
            long total = 0L
            try {
                def u = userById[uid]
                if (u != null) {
                    def w = walletRepository.findByUsername("steam_${u.steamId64}")
                    if (w != null) {
                        total = WalletSignals.lifetimeDisputes(transactionRepository, w.id)
                    }
                }
            } catch (Exception ignored) { /* fall through */ }
            lifetimeCache[uid] = total
            return total
        }
        // Trade rows carry no image; look it up from the catalogue item. Reading
        // `t.itemImageUrl` threw MissingPropertyException, so the queue 500'd
        // for every filter that had at least one trade in it.
        def itemIds = trades*.itemId.findAll { it != null }.unique()
        def imageByItemId = (itemIds.isEmpty() || itemRepository == null) ? [:] :
            itemRepository.findAllById(itemIds).collectEntries { [(it.id): it.imageUrl] }
        // Whether Trade Protection already paid the buyer decides what both
        // staff buttons do (cancel refunds nothing more, release takes it back).
        def protectionByTradeId = (tradeProtectionRepository == null ? [] :
            (tradeProtectionRepository.findByTradeIdIn(trades*.id) ?: [])).collectEntries { [(it.tradeId): it] }
        // Who opened each dispute: the trade row does not say, its audit row
        // does. A hold placed by staff or a sweep has another summary.
        def openers = TradeService.disputeOpeners(auditLogRepository, trades)
        def botListings = steamEscrowService?.botDeliveredListingIds(trades*.listingId.findAll { it != null }) ?: ([] as Set)
        trades.collect { t ->
            def buyer = userById[t.buyerUserId]
            def seller = userById[t.sellerUserId]
            [
                id:           t.id,
                listingId:    t.listingId,
                itemId:       t.itemId,
                itemName:     t.itemName,
                itemImageUrl: imageByItemId[t.itemId],
                buyerUserId:  t.buyerUserId,
                sellerUserId: t.sellerUserId,
                buyerWalletId:  t.buyerWalletId,
                sellerWalletId: t.sellerWalletId,
                price:        t.price,
                feeAmount:    t.feeAmount,
                state:        t.state,
                note:         t.note,
                disputedBy:   openers[t.id],
                createdAt:    t.createdAt,
                updatedAt:    t.updatedAt,
                settledAt:    t.settledAt,
                sentAt:       t.sentAt,
                // Batch 781 — surface the seller-captured Steam trade-offer
                // URL so admin trades-tab + dispute triage can link straight
                // to the exact offer without digging through Steam inboxes.
                tradeOfferUrl: t.tradeOfferUrl,
                // Our bot holds or delivered the item, so "the seller has not sent" is not the story.
                botHeld:      botListings.contains(t.listingId),
                protectionStatus: protectionByTradeId[t.id]?.status,
                protectionCover:  protectionByTradeId[t.id]?.coverageAmount,
                // Steam says the buyer has the item. Until now only the bell
                // sent when the dispute opened said so, not the queue.
                buyerHasItem: t.state == 'DISPUTED' && tradeService?.acceptedDeliveryStateFor(t) != null,
                // Fraud signals (batch 526) — two halves per row.
                buyerName:             buyer?.displayName,
                buyerCreatedAt:        buyer?.createdAt,
                buyerBanned:           buyer?.banned,
                buyerEmailVerified:    buyer?.emailVerified,
                buyerLifetimeDisputes: computeLifetimeDisputes(t.buyerUserId),
                sellerName:            seller?.displayName,
                sellerCreatedAt:       seller?.createdAt,
                sellerBanned:          seller?.banned,
                sellerEmailVerified:   seller?.emailVerified,
                sellerLifetimeDisputes: computeLifetimeDisputes(t.sellerUserId)
            ]
        }
    }

    /** Force-release a trade regardless of its current state. Delegates
     *  to `TradeService.adminRelease` (batch 327) which skips the
     *  buyer-side ban-guard — admin may need to release a trade even
     *  when the buyer was banned in the window between purchase and
     *  release. The prior implementation routed through
     *  `tradeService.buyerConfirm` which DID assert-not-banned on the
     *  buyer, making force-release fail exactly when it was most
     *  needed (banned-account cleanup). */
    @Transactional
    Map forceReleaseTrade(Long adminUserId, Long tradeId, String reason, String seenState = null) {
        requireAdmin(adminUserId)
        if (tradeService == null || tradeRepository == null) {
            throw new BadRequestException("UNSUPPORTED", "Trade system not available")
        }
        requireTradeAsSeen(tradeId, seenState, 'Not released')
        def t = tradeRepository.findById(tradeId).orElseThrow { new NotFoundException("Trade", tradeId) }
        if (t.state in ['VERIFIED','CANCELLED']) {
            throw new BadRequestException("ALREADY_SETTLED", "Trade is already settled")
        }
        // Paying the seller for a bot trade the buyer never accepted leaves
        // the buyer with nothing and the item in our bot, with no sweep to
        // send it anywhere. Cancel (refund + return) is the remedy there.
        String undelivered = botDeliveryOfferGuard?.undeliveredReason(t)
        if (undelivered != null) {
            throw new BadRequestException("BOT_OFFER_NOT_ACCEPTED",
                "Not released: ${undelivered}, so the item is still in our bot. Cancel the trade to refund " +
                "the buyer and return the item to the seller instead.")
        }
        def released = tradeService.adminRelease(adminUserId, tradeId, reason)
        // Audit row is written inside TradeService.adminRelease (line ~633)
        // so this wrapper deliberately does NOT log a second one — a
        // duplicate audit row used to land on every force-release, doubling
        // the TRADE_FORCE_RELEASED count and polluting the per-actor audit
        // filter. forceCancelTrade is symmetric: its audit row stays here
        // because TradeService.cancel doesn't write TRADE_FORCE_CANCELLED
        // (cancel is the shared user/admin path).
        def answer = [id: released.id, state: released.state]
        com.sboxmarket.config.SaleWatch.answerWith(answer,
            'We could not confirm this, so the seller may already have been paid. Reload the trade before you try again.')
        answer
    }

    /**
     * Settling a trade can't be undone, and it moves while staff read it: a
     * cancel decided on "not sent" went through after the seller had sent the
     * item, so the buyer got the item and the refund. Given the state the
     * screen shows, refuse when the trade has left it. The row lock is held
     * until the caller's money has moved. No state (an older tab, a script)
     * goes through as before.
     */
    private void requireTradeAsSeen(Long tradeId, String seenState, String refused) {
        if (seenState == null) return
        def t = tradeRepository?.findByIdForUpdate(tradeId)
        if (t == null || t.state == seenState) return
        def moved = [
            PENDING_SELLER_SEND:   'the seller accepted the sale',
            PENDING_BUYER_CONFIRM: 'the seller marked the item sent',
            DISPUTED:              'it went into dispute',
            VERIFIED:              'it was completed and the seller was paid',
            CANCELLED:             'it was cancelled'
        ][t.state] ?: 'it changed'
        throw new BadRequestException("TRADE_CHANGED",
            "${refused}: ${moved} since you opened this trade. Read where it stands now before you decide.")
    }

    /** Force-cancel a trade and refund the buyer. */
    @Transactional
    Map forceCancelTrade(Long adminUserId, Long tradeId, String reason, String seenState = null) {
        requireAdmin(adminUserId)
        if (tradeService == null) {
            throw new BadRequestException("UNSUPPORTED", "Trade system not available")
        }
        requireTradeAsSeen(tradeId, seenState, 'Not cancelled')
        def cancelled = tradeService.cancel(adminUserId, tradeId, "Admin: ${reason ?: '(no reason)'}")
        // Audit subject = SELLER, mirroring TRADE_FORCE_RELEASED (which subjects
        // the seller — the side losing the goods). Force-cancel is the CSR
        // remedy when the seller didn't deliver / is suspected of fraud, so the
        // forensic record must attach the row to the seller. Tagging the buyer
        // (the victim being made whole) buried genuine seller-misconduct trails
        // under the wrong account's audit filter.
        auditService?.log(AuditService.TRADE_FORCE_CANCELLED, adminUserId, cancelled.sellerUserId, cancelled.id,
            "Force-cancelled trade #${cancelled.id}: ${reason ?: '(no reason)'}")
        def answer = [id: cancelled.id, state: cancelled.state]
        com.sboxmarket.config.SaleWatch.answerWith(answer,
            'We could not confirm this, so the trade may already be cancelled and the buyer refunded. Reload the trade before you try again.')
        answer
    }

    private void notifyWalletOwner(Long walletId, String kind, String title, String body, Long refId, String path = '/wallet') {
        def id = walletOwnerId(walletId)
        if (id != null) notificationService?.push(id, kind, title, body, refId, path)
    }

    /** Resolve the SteamUser.id that owns a given wallet, or null for non-steam wallets. */
    private Long walletOwnerId(Long walletId) {
        def wallet = walletRepository.findById(walletId).orElse(null)
        if (wallet?.username?.startsWith('steam_')) {
            def steamId = wallet.username.substring('steam_'.size())
            def user = steamUserRepository.findBySteamId64(steamId)
            return user?.id
        }
        null
    }

    /** Resolve the SteamUser row owning a wallet; returns null if the wallet
     *  isn't steam-backed or the user has no row. */
    private com.sboxmarket.model.SteamUser walletOwnerUser(Long walletId) {
        def wallet = walletRepository.findById(walletId).orElse(null)
        if (wallet?.username?.startsWith('steam_')) {
            def steamId = wallet.username.substring('steam_'.size())
            return steamUserRepository.findBySteamId64(steamId)
        }
        null
    }
}

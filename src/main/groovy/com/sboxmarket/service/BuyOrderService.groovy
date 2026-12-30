package com.sboxmarket.service

import com.sboxmarket.util.MoneyText
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.model.BuyOrder
import com.sboxmarket.model.Listing
import com.sboxmarket.repository.BuyOrderRepository
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.security.BanGuard
import groovy.util.logging.Slf4j
import jakarta.persistence.EntityManager
import jakarta.persistence.PersistenceContext
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Lazy
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionTemplate

/**
 * Standing buy orders — when a new listing is created (or an existing one has its
 * price lowered) this service finds all matching active orders and attempts an
 * auto-purchase using the first buyer who can afford it. Ordered by maxPrice DESC
 * then createdAt ASC so the buyer offering most and queued longest wins ties.
 */
@Service
@Slf4j
class BuyOrderService {

    @Autowired(required = false) AuctionFundsService auctionFundsService
    @Autowired BuyOrderRepository buyOrderRepository
    @Autowired ItemRepository itemRepository
    @Autowired WalletRepository walletRepository
    @Autowired SteamUserRepository steamUserRepository
    @Autowired NotificationService notificationService
    @Autowired TextSanitizer textSanitizer
    @Autowired BanGuard banGuard
    @Autowired(required = false) com.sboxmarket.repository.TransactionRepository transactionRepository
    @Autowired(required = false) com.sboxmarket.repository.ListingRepository listingRepository
    @Autowired(required = false) com.sboxmarket.repository.TradeRepository tradeRepository
    @Autowired(required = false) EmailService emailService

    // Lazy to break the circular dependency: PurchaseService has no inbound
    // references here, but we are *called from* ListingService which in turn
    // calls PurchaseService. Using @Lazy keeps Spring's graph happy.
    @Autowired @Lazy PurchaseService purchaseService
    @Autowired(required = false) @Lazy SellerMarketPingService sellerMarketPingService
    @Autowired(required = false) @Lazy TradeService tradeService
    @Autowired(required = false) @Lazy SteamEscrowService steamEscrowService

    /** Optional so unit tests that build the service with `new
     *  BuyOrderService(...)` (no Spring context) still work — in that case
     *  there is never an active transaction and {@link #runInIsolatedTx}
     *  runs the work inline so the mocked-repo assertions still fire. */
    @Autowired(required = false) PlatformTransactionManager transactionManager
    @Autowired(required = false) UserBlockService userBlockService

    /** Neither side's block list may be bypassed by an automatic purchase:
     *  the buyer never sees this seller's listings, or this seller refused
     *  to deal with the buyer. */
    private boolean blockedPair(Long sellerId, Long buyerId) {
        if (userBlockService == null || sellerId == null || buyerId == null) return false
        userBlockService.isBlocked(sellerId, buyerId) || userBlockService.isBlocked(buyerId, sellerId)
    }

    /** Fill standing orders that cross a listing already on sale, for buyers
     *  who have since added the money. See BuyOrderRepository.findCrossed. */
    @Scheduled(fixedDelayString = '${buy-order.crossed-sweep-ms:60000}',
               initialDelayString = '${buy-order.crossed-initial-delay-ms:90000}')
    void sweepCrossedOrders() {
        def crossed = buyOrderRepository.findCrossed(org.springframework.data.domain.PageRequest.of(0, 100)) ?: []
        crossed.each { order ->
            try {
                tryFillFromExisting(order)
            } catch (Exception e) {
                log.warn("Crossed buy-order sweep failed on order ${order.id}: ${e.message}")
            }
        }
    }

    /** Null when the service is built with `new` in a unit test. */
    @PersistenceContext EntityManager entityManager

    /**
     * Take the BuyOrder row lock and return the row's CURRENT state.
     * findByIdForUpdate alone hands back the instance already managed in
     * this persistence context (loaded by findMatching / a probe read)
     * without re-reading it, so the ACTIVE / quantity re-check ran on
     * stale values and a quantity-1 order could fill several times.
     * Refreshing after the lock is held reads the committed row.
     */
    private BuyOrder findFreshForUpdate(Long orderId) {
        if (orderId == null) return null
        def locked = buyOrderRepository.findByIdForUpdate(orderId)
        if (locked != null && entityManager != null && entityManager.contains(locked)) {
            entityManager.refresh(locked)
        }
        locked
    }

    /**
     * Run {@code work} in a fresh REQUIRES_NEW transaction when a
     * PlatformTransactionManager is wired (production), otherwise run
     * inline (Spock unit tests that build BuyOrderService without a
     * Spring context).
     *
     * Each fill is one of these: order lock, purchase and order count commit
     * together (see {@link #fillOne}). A failed purchase rolls back only
     * itself; joined to a caller's transaction it would mark that one
     * rollback-only and undo the listing or the order around it.
     * Never call it while holding the lock on an order's row: the work takes
     * that lock itself, on another connection, and would wait for ever.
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

    // Per-buyer ACTIVE buy-order cap. Prevents a single account from
    // queueing 100k+ standing orders that tie up the matcher (the matcher
    // scans all ACTIVE orders when a listing lands, so a large backlog
    // from one buyer would slow every listing creation). 200 is generous
    // — a serious collector might want 50-100 open orders across
    // different items, rarities, and price ceilings — while still
    // capping the attack surface. CANCELLED / FILLED / EXPIRED orders
    // don't count, so the cap is pressure to manage the active set.
    static final long MAX_ACTIVE_ORDERS_PER_BUYER = 200L

    /** Places the order, then tries to fill it. The order is committed before
     *  anything is bought, so a purchase always has an order to show for it. */
    BuyOrder create(Long buyerUserId, String buyerName, Long itemId, String category,
                    String rarity, BigDecimal maxPrice, Integer quantity) {
        // A commit that gives no answer: told it failed, the buyer places the
        // order again and buys twice.
        BuyOrder saved = com.sboxmarket.config.SaleWatch.confirm {
            BuyOrder placed = null
            runInIsolatedTx { placed = place(buyerUserId, buyerName, itemId, category, rarity, maxPrice, quantity) }
            placed
        }
        // Best-effort: a failed fill leaves the order standing.
        try {
            tryFillFromExisting(saved)
        } catch (Exception e) {
            log.warn("Buy order ${saved.id} initial fill attempt failed: ${e.message}")
        }
        def current = readBack(saved)
        // Whatever is still open on an item order is news to the sellers
        // priced above it.
        try {
            sellerMarketPingService?.notifyBuyOrderPlaced(current)
        } catch (Exception e) {
            log.warn("Buy order ${saved.id} seller ping failed: ${e.message}")
        }
        current
    }

    /** The order as it is after a fill attempt; the copy in hand when it can't be read. */
    private BuyOrder readBack(BuyOrder saved) {
        if (saved?.id == null) return saved
        try {
            def now = buyOrderRepository.findById(saved.id)?.orElse(saved) ?: saved
            // Not stored, so a copy read again doesn't have them.
            now.boughtNow = saved.boughtNow
            now.paidNow = saved.paidNow
            return now
        } catch (Exception e) {
            log.warn("Buy order ${saved.id} could not be read back: ${e.message}")
            return saved
        }
    }

    /** Requests of one buyer that open an order wait for each other here, so
     *  the count of open orders is right when it is compared with the cap.
     *  The wallet and not the user row: a fill holds the order and then takes
     *  the wallet, and resume() takes them in the same order. */
    private void lockOpenOrders(Long buyerUserId) {
        def buyer = buyerUserId == null ? null : steamUserRepository?.findById(buyerUserId)?.orElse(null)
        if (buyer != null) walletRepository.findByUsernameForUpdate("steam_${buyer.steamId64}".toString())
    }

    private BuyOrder place(Long buyerUserId, String buyerName, Long itemId, String category,
                           String rarity, BigDecimal maxPrice, Integer quantity) {
        banGuard.assertNotBanned(buyerUserId)
        lockOpenOrders(buyerUserId)
        if (buyerUserId != null
                && buyOrderRepository.countActiveByBuyer(buyerUserId) >= MAX_ACTIVE_ORDERS_PER_BUYER) {
            throw new BadRequestException("BUY_ORDER_CAP",
                "You've reached the ${MAX_ACTIVE_ORDERS_PER_BUYER}-active-order cap. " +
                "Cancel one from Profile → Buy Orders before placing another.")
        }
        // Upfront trade-URL gate (batch 388). When a matching listing comes
        // along the matcher calls PurchaseService.buy, which (since batch
        // 380) refuses a buyer without a Steam trade URL. Without this
        // pre-check the buy order silently sits ACTIVE while every match
        // attempt throws and is swallowed — the buyer never sees why
        // nothing fills. Reject at creation time so the buyer fixes their
        // profile before committing to a standing order.
        def buyer = steamUserRepository?.findById(buyerUserId)?.orElse(null)
        if (buyer != null && !buyer.tradeUrl?.trim()) {
            throw new BadRequestException("TRADE_URL_MISSING",
                "Set your Steam trade URL in Profile before placing a buy order — sellers need it to send you the item when a match fills.")
        }
        // Wallet freeze gate (batch 511). A frozen buyer's buy order
        // would sit ACTIVE forever because every match attempt throws
        // WALLET_FROZEN in PurchaseService.buy and the matcher swallows
        // the exception — invisible failure. Reject at creation so the
        // buyer knows why nothing fills.
        if (buyer != null) {
            def buyerWallet = walletRepository.findByUsername("steam_${buyer.steamId64}")
            if (buyerWallet != null && Boolean.TRUE.equals(buyerWallet.frozen)) {
                throw new BadRequestException("WALLET_FROZEN",
                    "Your wallet is frozen by staff" +
                        (buyerWallet.frozenReason ? ": ${buyerWallet.frozenReason}" : '') +
                        ". Open a support ticket to resolve.")
            }
            // Dispute-hold fail-early (batch 511). Same rationale as
            // the WALLET_FROZEN check above: a buy order from a user
            // with an active chargeback would silently never fill
            // because the matcher's PurchaseService.buy rejects with
            // PURCHASE_DISPUTE_HOLD. Refuse at creation time.
            if (buyerWallet != null && transactionRepository != null) {
                long disputed = transactionRepository.countActiveDisputedDeposits(buyerWallet.id)
                if (disputed > 0L) {
                    throw new BadRequestException("PURCHASE_DISPUTE_HOLD",
                        "Buy orders are paused while you have ${disputed} unresolved deposit " +
                        "dispute${disputed == 1 ? '' : 's'} on file.")
                }
            }
        }
        if (maxPrice == null || maxPrice <= BigDecimal.ZERO) {
            throw new BadRequestException("INVALID_PRICE", "Max price must be positive")
        }
        maxPrice = centsOrReject(maxPrice)
        // Defense-in-depth upper cap. The DTO layer already enforces this
        // (@DecimalMax 100000), but services can be called without going
        // through a controller (scheduled jobs, other services, tests).
        if (maxPrice > new BigDecimal("100000")) {
            throw new BadRequestException("PRICE_TOO_HIGH", "Max price must not exceed \$100,000")
        }
        // Cap quantity at a defensive maximum so a buyer can't queue a
        // 1_000_000-item order that ties up the matching engine.
        int q = Math.min(Math.max(1, quantity ?: 1), 100)
        String snapName = null
        if (itemId != null) {
            def item = itemRepository.findById(itemId).orElse(null)
            if (item != null) snapName = item.name
        }
        // Whitelist the free-text fields so attacker input never lands in
        // the DB. We only use these for display — never for filtering — so
        // they can be plain-text-only.
        def safeCategory = (category in ['Hats','Jackets','Shirts','Pants','Gloves','Boots','Accessories']) ? category : null
        def safeRarity   = (rarity in ['Limited','Off-Market','Standard']) ? rarity : null
        // An order with no item matches on category / rarity alone, and a
        // null there means "any". Nulling an unknown value turned a typo
        // like "hats" into an order that auto-buys every listing under
        // the cap, so refuse it instead.
        if (itemId == null) {
            if (isSpecified(category) && safeCategory == null) {
                throw new BadRequestException("INVALID_CATEGORY", "Unknown category: ${textSanitizer.cleanShort(category)}")
            }
            if (isSpecified(rarity) && safeRarity == null) {
                throw new BadRequestException("INVALID_RARITY", "Unknown rarity: ${textSanitizer.cleanShort(rarity)}")
            }
        }

        def order = new BuyOrder(
            buyerUserId:      buyerUserId,
            buyerName:        textSanitizer.cleanShort(buyerName),
            itemId:           itemId,
            itemName:         textSanitizer.cleanShort(snapName),
            category:         safeCategory,
            rarity:           safeRarity,
            maxPrice:         maxPrice,
            quantity:         q,
            originalQuantity: q
        )
        def placed = buyOrderRepository.save(order)
        final Long orderId = placed?.id
        com.sboxmarket.config.SaleWatch.watch(transactionManager, placed, false, false) {
            // The lock first, as in PurchaseService.buy.
            lockOpenOrders(buyerUserId)
            buyOrderRepository.existsById(orderId)
        }
        com.sboxmarket.config.SaleWatch.answerWith(placed,
            'We could not confirm this, so your buy order may already be placed. Check Buy Orders before you try again.')
        placed
    }

    /**
     * Walk the cheapest-first ACTIVE listings that match the buy
     * order's filter and price ceiling, attempting an auto-purchase
     * with the buyer's wallet. Re-uses every gate `tryMatch` already
     * applies (skip self, balance check, swallow per-row failures).
     *
     * Stops as soon as the order's quantity hits zero or no more
     * candidates remain. Capped at 50 listing probes to bound cost on
     * a hot category.
     */
    void tryFillFromExisting(BuyOrder order) {
        if (order == null || listingRepository == null) return
        def asked = order
        // Only a first look: every fill reads the order again under its lock.
        if (order.id != null) order = readBack(order)
        if (order.status != 'ACTIVE' || order.quantity <= 0 || pastIdleLimit(order)) return
        def candidates = listingRepository.findMatchingForBuyOrder(
            order.itemId, order.category, order.rarity, order.maxPrice,
            org.springframework.data.domain.PageRequest.of(0, 50)
        )
        // What this loop may still spend: read once, then lowered by each fill.
        // buy() checks the real balance; this only ends the loop early.
        def available = null
        // A fill whose end is not known: no figure then, rather than one that
        // is too low. The page goes by the order itself.
        boolean unsure = false
        for (Listing listing : candidates) {
            if (order.quantity <= 0 || order.status != 'ACTIVE') break
            if (listing.sellerUserId != null && listing.sellerUserId == order.buyerUserId) continue
            // Banned-seller skip (wave 141 parity with
            // OfferService.tryAutoAccept). PurchaseService.buy gates
            // the buyer's ban state but not the seller's, so without
            // this skip the matcher could route the buyer's wallet
            // into a banned seller's escrow. Walk to the next
            // candidate so we still try unfilled inventory from
            // legitimate sellers at the same price tier. System
            // listings (sellerUserId == null) bypass.
            if (listing.sellerUserId != null && banGuard.isBanned(listing.sellerUserId)) continue
            if (blockedPair(listing.sellerUserId, order.buyerUserId)) continue

            def user = steamUserRepository.findById(order.buyerUserId).orElse(null)
            if (user == null) break
            def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
            if (wallet == null) break
            if (available == null) available = wallet.balance   // first read is fresh
            if (available < listing.price) {
                // Out of money — no point checking the next listing,
                // they all cost > the cheapest unaffordable one. The
                // candidate set is sorted ASC. `available` reflects this
                // loop's prior fills (the cached wallet.balance would not).
                break
            }
            try {
                def fill = fillOne(order, wallet.id, listing)
                order = fill.order as BuyOrder
                if (fill.unsure) unsure = true
                if (!fill.bought) continue
                available = available - (fill.paid as BigDecimal)
                asked.boughtNow = (asked.boughtNow ?: 0) + 1
                asked.paidNow = (asked.paidNow ?: BigDecimal.ZERO) + (fill.paid as BigDecimal)
                announceFill(order, listing, fill)
                log.info("Buy order ${order.id} auto-filled by EXISTING listing ${listing.id}")
            } catch (Exception e) {
                log.warn("Buy order ${order.id} initial-fill attempt against listing ${listing.id} failed: ${e.message}")
            }
        }
        if (unsure) asked.boughtNow = asked.paidNow = null
    }

    /**
     * Buy one listing for one order, in one transaction: the order's row
     * lock, the purchase and the order's lower count commit together or not
     * at all. The count used to be written by the caller afterwards, so a
     * connection lost in between left a paid order open to buy again.
     *
     * Returns the order as read under the lock, whether it bought, what was
     * paid and the wording of the buyer's bell; `unsure` when the connection
     * dropped at the commit and the purchase can't be seen either. Must not
     * be called with the order's row locked by the caller.
     */
    private Map fillOne(BuyOrder order, Long walletId, Listing listing) {
        def result = [order: order, bought: false]
        try {
            runInIsolatedTx {
                // The order in hand when the lock query is unconfigured (a Mock
                // repo in a unit test).
                def locked = findFreshForUpdate(order.id) ?: order
                result.order = locked
                if (locked.status != 'ACTIVE' || locked.quantity <= 0 || pastIdleLimit(locked)) return
                // Never above the ceiling, which the buyer may just have lowered.
                if (listing.price == null || listing.price > locked.maxPrice) return
                // One bell for the fill: the purchase's own trade bell
                // (trade id + amount) carries the buy-order wording.
                // It words the price when it is claimed inside buy(), which reads
                // the listing again: the seller may just have changed it.
                Map bell = fillBellFor(listing, locked.maxPrice)
                def bought = null
                NotificationService.withActionBells([(locked.buyerUserId): bell]) {
                    bought = purchaseService.buy(walletId, locked.buyerUserId, listing.id, locked.maxPrice)
                    result.saleTxId = bought instanceof Map ? bought.transactionId as Long : null
                    markFill(locked.id, bought)
                }
                // The price buy() read: the seller may have changed it since the
                // candidates were listed.
                result.paid = (bought instanceof Map ? bought.listing?.price as BigDecimal : null) ?: listing.price
                locked.quantity = Math.max(0, locked.quantity - 1)
                locked.updatedAt = System.currentTimeMillis()
                if (locked.quantity == 0) locked.status = 'FILLED'
                buyOrderRepository.save(locked)
                result.bell = bell
                result.bought = true
            }
        } catch (Exception e) {
            if (!result.bought) throw e
            // Everything was written and only the commit failed: it may have
            // gone through. The bells wait for a good commit, so none was sent.
            log.warn("Buy order ${order.id}: no answer to the commit of listing ${listing.id}: ${e.message}")
            result.bought = fillLanded(order, listing.id, result.saleTxId as Long)
            result.unsure = !result.bought
            if (result.unsure) result.order = order   // the other copy counts a fill that may be undone
            (result.bell as Map).used = false
            if (result.bought) {
                try { tradeService?.ringSaleAgain(listing.id) }
                catch (Exception ex) {
                    // Both bells are still noted, and OwedWorkSweep rings them.
                    (result.bell as Map).used = true
                    log.warn("Sale bell for listing ${listing.id} failed: ${ex.message}")
                }
            }
        }
        result
    }

    /** Whether this very purchase is in the database. That the buyer owns the
     *  listing says nothing: they may have pressed Buy Now on it meanwhile. */
    private boolean fillLanded(BuyOrder order, Long listingId, Long saleTxId) {
        if (saleTxId == null || transactionRepository == null) return false
        boolean landed = false
        try {
            runInIsolatedTx {
                // The lock first, as in PurchaseService.buy.
                listingRepository?.findByIdForUpdate(listingId)
                landed = transactionRepository.existsById(saleTxId)
            }
        } catch (Exception e) {
            log.warn("Buy order ${order.id}: could not check listing ${listingId}: ${e.message}")
        }
        landed
    }

    private void announceFill(BuyOrder order, Listing listing, Map fill) {
        Map bell = fill.bell as Map
        BigDecimal paid = fill.paid as BigDecimal
        if (!bell.used) notificationService.push(
            order.buyerUserId,
            'BUY_ORDER_FILLED',
            bell.title as String,
            (bell.lead instanceof Closure ? (bell.lead as Closure).call(paid) : bell.lead) as String,
            listing.id,
            '/profile?tab=buyorders'
        )
        fireBuyOrderFilledEmail(order, listing, paid)
    }

    /** Display cap on the Profile → Buy Orders tab. 300 matches the
     *  Offers tab (OFFER_LIST_CAP, batch 1008) since buy orders have
     *  similar lifecycle churn — ACTIVE ones stay capped at 200 via
     *  MAX_ACTIVE_ORDERS_PER_BUYER (batch 1000), but CANCELLED / FILLED /
     *  EXPIRED accumulate unbounded. Display-only. */
    static final int BUY_ORDER_LIST_CAP = 300

    List<BuyOrder> listForBuyer(Long buyerUserId) {
        if (buyerUserId == null) return []
        buyOrderRepository.findByBuyerPaged(buyerUserId,
            org.springframework.data.domain.PageRequest.of(0, BUY_ORDER_LIST_CAP))
    }

    /** Export cap for the buy-order CSV — the list's 300-row display
     *  cap must not cut the "full history" download. Same ceiling as
     *  the trades CSV. */
    static final int BUY_ORDER_EXPORT_CAP = 5000

    List<BuyOrder> listHistoryForBuyer(Long buyerUserId) {
        if (buyerUserId == null) return []
        buyOrderRepository.findByBuyerPaged(buyerUserId,
            org.springframework.data.domain.PageRequest.of(0, BUY_ORDER_EXPORT_CAP))
    }

    /** Total buy-order count for the X-Total-Count header on
     *  /api/buy-orders. */
    long countForBuyer(Long buyerUserId) {
        if (buyerUserId == null) return 0L
        buyOrderRepository.countByBuyer(buyerUserId)
    }

    /** Top-of-book for an item — highest maxPrice among ACTIVE buy
     *  orders pinned to the item. Returns 0 when no demand. */
    BigDecimal bestBidForItem(Long itemId) {
        if (itemId == null) return BigDecimal.ZERO
        buyOrderRepository.findBestBidForItem(itemId) ?: BigDecimal.ZERO
    }

    /** Top-N active buy orders site-wide, sorted by maxPrice — drives
     *  the homepage "Top buy orders" rail (batch 369). Decorates each
     *  row with item name + image so the frontend can render without
     *  a second round-trip. Buyer identity is deliberately omitted
     *  (aggregate demand signal only). */
    List<Map> listTopActive(int limit) {
        int lim = Math.min(Math.max(limit, 1), 20)
        def rows = buyOrderRepository.findTopActive(
            org.springframework.data.domain.PageRequest.of(0, lim))
        if (rows.isEmpty()) return []
        def itemIds = rows*.itemId.findAll { it != null }.unique()
        def itemsById = [:]
        if (!itemIds.isEmpty()) {
            itemRepository.findAllById(itemIds).each { itemsById[it.id] = it }
        }
        rows.collect { b ->
            def item = itemsById[b.itemId]
            [
                id:           b.id,
                itemId:       b.itemId,
                itemName:     item?.name ?: b.itemName,
                itemImageUrl: item?.imageUrl,
                category:     b.category ?: item?.category,
                rarity:       b.rarity   ?: item?.rarity,
                maxPrice:     b.maxPrice,
                createdAt:    b.createdAt
            ]
        }
    }

    /** Public demand-count for an item — used by the item detail modal
     *  to render a "N buyers want this" chip. Aggregate only; no
     *  counterparty identities are exposed. */
    long countActiveForItem(Long itemId) {
        if (itemId == null) return 0L
        buyOrderRepository.countActiveForItem(itemId)
    }

    /**
     * Top-N active buy orders pinned to an item (batch 639). Drives the
     * "Buy Orders" table on the item detail modal — buyers see the
     * demand curve (top 10 bids sorted highest first), sellers can size
     * their asking price to what the market is actually paying.
     *
     * Counterparty identity is NOT surfaced (no buyer handle, no
     * avatar) — this mirrors the policy on every other aggregate buy-
     * order endpoint (topActive, countForItem, bulkDemand). Exposing
     * "user X wants this at $Y" would let scrapers target high-bid
     * buyers for private trade pitches. Only price + quantity + age
     * leak; those are what sellers need to size their listing.
     */
    List<Map> listActiveForItem(Long itemId, int limit) {
        if (itemId == null) return []
        int lim = Math.min(Math.max(limit, 1), 20)
        def rows = buyOrderRepository.findActiveForItem(itemId,
            org.springframework.data.domain.PageRequest.of(0, lim))
        if (rows.isEmpty()) return []
        rows.collect { b ->
            [
                id:        b.id,
                maxPrice:  b.maxPrice,
                quantity:  b.quantity,
                createdAt: b.createdAt
            ]
        }
    }

    /**
     * Public buy-order price levels, the one read the item page's "Buy
     * offers" block and the market's "Buy orders" tab share. `itemId`
     * null reads every item. Each row is `[itemId, price, orders,
     * quantity]`, best price first; no buyer identity of any kind.
     */
    List<Map> publicPriceLevels(Long itemId) {
        def rows = buyOrderRepository.publicPriceLevels(itemId == null, itemId == null ? -1L : itemId) ?: []
        rows.collect { Object[] r ->
            [
                itemId:   r[0] as Long,
                price:    r[1] as BigDecimal,
                orders:   ((r[2] as Number)?.longValue() ?: 0L),
                quantity: ((r[3] as Number)?.longValue() ?: 0L)
            ]
        }.findAll { it.price != null && it.price > BigDecimal.ZERO }
    }

    /** One item's public book: up to `limit` price levels, each
     *  `{price, orders, quantity}`, best first. */
    List<Map> publicBookForItem(Long itemId, int limit) {
        if (itemId == null) return []
        int lim = Math.min(Math.max(limit, 1), 50)
        publicPriceLevels(itemId).take(lim).collect { l ->
            [price: l.price, orders: l.orders, quantity: l.quantity]
        }
    }

    /**
     * The market's public "Buy orders" tab: what buyers will pay, one row
     * per item, rolled up from the same price levels as the item page's
     * book. `{itemId, itemName, itemImageUrl, iconEmoji, accentColor,
     * category, rarity, bestPrice, orders, quantity, lowestListing}`,
     * highest best price first, at most `limit` (1-200) items. No buyer
     * identity: the rows are built from aggregates only. `lowestListing`
     * is the item's Buy Now floor (null when nothing is listed), so a
     * seller sees the gap between asks and bids.
     */
    List<Map> publicDemandByItem(int limit) {
        int lim = Math.min(Math.max(limit, 1), 200)
        def byItem = new LinkedHashMap<Long, Map>()
        // Levels arrive best price first, so an item's first level is its best.
        publicPriceLevels(null).each { l ->
            def row = byItem[l.itemId]
            if (row == null) {
                byItem[l.itemId] = [itemId: l.itemId, bestPrice: l.price, orders: l.orders, quantity: l.quantity]
            } else {
                row.orders = (row.orders as long) + (l.orders as long)
                row.quantity = (row.quantity as long) + (l.quantity as long)
            }
        }
        def rows = byItem.values().toList()
            .sort { a, b -> (b.bestPrice <=> a.bestPrice) ?: ((b.orders as long) <=> (a.orders as long)) }
            .take(lim)
        if (rows.isEmpty()) return []
        def ids = rows*.itemId
        def items = [:]
        itemRepository.findAllById(ids).each { items[it.id] = it }
        def floors = [:]
        (listingRepository?.buyNowFloorsForItems(ids) ?: []).each { Object[] r -> floors[(Long) r[0]] = (BigDecimal) r[1] }
        rows.findAll { items[it.itemId] != null }.collect { r ->
            def item = items[r.itemId]
            def floor = floors[r.itemId]
            [
                itemId:        r.itemId,
                itemName:      item.name,
                itemImageUrl:  item.imageUrl,
                iconEmoji:     item.iconEmoji,
                accentColor:   item.accentColor,
                category:      item.category,
                rarity:        item.rarity,
                bestPrice:     r.bestPrice,
                orders:        r.orders,
                quantity:      r.quantity,
                lowestListing: (floor != null && floor > BigDecimal.ZERO) ? floor : null
            ]
        }
    }

    /** Bulk {count, bestBid} per item (batch 415). Powers the MyStall
     *  "N want · best $X" chip without N+1 per-row queries. Returns a
     *  map keyed on itemId; missing keys mean no active buy orders. */
    Map<Long, Map> bulkDemandByItemIds(List<Long> itemIds) {
        if (itemIds == null || itemIds.isEmpty()) return [:]
        def rows = buyOrderRepository.countAndBestBidByItemIds(itemIds.findAll { it != null })
        def out = [:]
        rows.each { row ->
            def id    = row[0] as Long
            def count = (row[1] as Number)?.longValue() ?: 0L
            def best  = (row[2] as BigDecimal) ?: BigDecimal.ZERO
            out[id] = [count: count, bestBid: best > BigDecimal.ZERO ? best : null]
        }
        out
    }

    /** Number of buy orders ahead of the given (itemId, maxPrice,
     *  createdAt) under the matching engine's priority. Add 1 at the
     *  call site to get the user-facing queue position (#1, #2, …).
     *  Returns 0 when the key is null so the controller can render
     *  no chip for basket orders (category-only, null itemId). */
    long countAheadInQueue(Long itemId, BigDecimal maxPrice, Long createdAt) {
        if (itemId == null || maxPrice == null) return 0L
        long ts = createdAt ?: 0L
        long ahead = buyOrderRepository.countAheadInQueue(itemId, maxPrice, ts)
        // The matcher also fills category/rarity basket orders that fit this
        // item, ranked by the same price-then-age priority; count them too.
        def item = itemRepository?.findById(itemId)?.orElse(null)
        if (item != null) {
            ahead += buyOrderRepository.countBasketAheadInQueue(item.category, item.rarity, maxPrice, ts)
        }
        ahead
    }

    /** [category, rarity, maxPrice, createdAt] of every ACTIVE basket order,
     *  so the "My Buy Orders" tab can rank item orders against the basket
     *  orders the matcher would fill first. */
    List<Object[]> activeBasketQueueRows() {
        buyOrderRepository.activeBasketQueueRows() ?: []
    }

    /** Batched queue-rank source for the "My Buy Orders" tab — one query for
     *  all the buyer's item ids instead of a per-row countAheadInQueue (N+1).
     *  Returns [itemId, maxPrice, createdAt] for every ACTIVE non-banned order
     *  on those items; the caller ranks each of its own orders in memory with
     *  the same maxPrice DESC, createdAt ASC priority. Empty in → empty out
     *  (avoids an `IN ()` query). */
    List<Object[]> activeQueueRowsForItems(Collection<Long> itemIds) {
        if (itemIds == null || itemIds.isEmpty()) return []
        buyOrderRepository.activeQueueRowsForItems(itemIds)
    }

    @Transactional
    BuyOrder cancel(Long buyerUserId, Long orderId) {
        // Authorisation pre-check on an unlocked read — we need to verify
        // ownership BEFORE acquiring the pessimistic row lock so a stranger
        // probing /api/buy-orders/{id} can't park on a contention-hot row
        // (cheap DoS vector on a popular item).
        def probe = buyOrderRepository.findById(orderId)
            .orElseThrow { new NotFoundException("BuyOrder", orderId) }
        if (probe.buyerUserId != buyerUserId) {
            throw new ForbiddenException("Not your buy order")
        }
        // Pessimistic re-load — serialise cancel against concurrent fills
        // (tryMatch / tryFillFromExisting both acquire the same lock via
        // findByIdForUpdate). Without this, cancel's plain-read entity races
        // a concurrent fill: fill X-locks the row, sees ACTIVE qty=1, buys
        // the listing, decrements to qty=0, sets status=FILLED, commits;
        // cancel then writes status=CANCELLED on its stale snapshot,
        // overwriting the FILLED flag. The buyer has paid and received the
        // item, but their order shows CANCELLED in the Profile tab and CSV
        // — the audit trail lies, and a paranoid buyer reading "CANCELLED"
        // on a wallet debit they didn't expect rightly opens a support
        // ticket claiming fraud. Falls back to the probe row when the lock
        // query is unconfigured (Mock repo in unit tests).
        def o = findFreshForUpdate(orderId) ?: probe
        // Re-verify ownership on the locked row — defence-in-depth in the
        // (impossible-in-practice) case the id-to-owner mapping changed
        // between the probe read and the lock acquisition.
        if (o.buyerUserId != buyerUserId) {
            throw new ForbiddenException("Not your buy order")
        }
        // Already cancelled — idempotent no-op so a double-click / retry
        // doesn't error. Return the row untouched.
        if (o.status == 'CANCELLED') {
            return o
        }
        // FILLED / EXPIRED are terminal. Blindly stamping CANCELLED here
        // would rewrite history — a fulfilled order (buyer paid, items
        // delivered) would masquerade as cancelled in the Profile tab and
        // CSV export, and an auto-expired order would lose its EXPIRED
        // reason. Only an open (ACTIVE or PAUSED) order can be cancelled,
        // mirroring update()'s NOT_ACTIVE guard and OfferService.withdrawOffer.
        if (!(o.status in OPEN_STATUSES)) {
            throw new BadRequestException("NOT_ACTIVE",
                "Only active or paused buy orders can be cancelled")
        }
        o.status = "CANCELLED"
        o.updatedAt = System.currentTimeMillis()
        buyOrderRepository.save(o)
    }

    /**
     * Bulk-cancel every ACTIVE buy order belonging to the user. Mirrors
     * `BidService.cancelAllAutoBidsForUser` so a user with a long-tail
     * of forgotten orders can liquidate their queue in one click rather
     * than N separate API calls (batch 290).
     *
     * Returns the count of rows flipped to CANCELLED. Per-row save
     * failures fall through to the next row — best-effort.
     *
     * NOT @Transactional — the per-row try/catch + repository.save() pattern
     * is the same Spring rollback-only leak wave 23 closed for fan-outs.
     * Spring Data's save() proxy marks the SHARED outer tx as rollback-only
     * the moment one inner save throws — the user's catch absorbs the throw
     * but the tx is already poisoned, so on method return the commit throws
     * UnexpectedRollbackException and every "successfully" cancelled row in
     * the batch is rolled back too. Zero cross-row invariant here — each
     * cancel is independent. Drop the outer tx so each save() runs in its
     * own implicit tx and a single bad row only loses that row, matching
     * the docstring's "Per-row save failures fall through" promise.
     */
    int cancelAllForUser(Long buyerUserId) {
        if (buyerUserId == null) return 0
        // PAUSED orders are cancelled too: staff ban / account-close call
        // this to clear everything the user still has open.
        def active = buyOrderRepository.findByBuyer(buyerUserId)
            .findAll { it.status in OPEN_STATUSES }
        if (active.isEmpty()) return 0
        int n = 0
        def now = System.currentTimeMillis()
        active.each { stale ->
            try {
                // Re-read just before writing: a fill can land between the
                // list read and this save, and writing the stale ACTIVE copy
                // turned a FILLED order back into CANCELLED.
                // The row lock makes that hold for a fill still in progress:
                // it is waited for, then read. A ban calls this inside its own
                // transaction and keeps the plain re-read, so it never waits
                // on a fill while holding the user's row.
                boolean inTx = org.springframework.transaction.support.TransactionSynchronizationManager.isActualTransactionActive()
                Closure cancelOne = {
                    def o = inTx ? null : findFreshForUpdate(stale.id)
                    if (o == null) {
                        def fresh = buyOrderRepository.findById(stale.id)
                        o = fresh != null ? fresh.orElse(null) : stale
                    }
                    if (o == null || !(o.status in OPEN_STATUSES)) return false
                    o.status = 'CANCELLED'
                    o.updatedAt = now
                    buyOrderRepository.save(o)
                    true
                }
                boolean done = false
                if (inTx) done = cancelOne()
                else runInIsolatedTx { done = cancelOne() }
                if (done) n++
            } catch (Exception e) {
                log.warn("Bulk cancel failed for order ${stale.id}: ${e.message}")
            }
        }
        log.info("Bulk-cancelled ${n} buy order(s) for user ${buyerUserId}")
        n
    }

    /**
     * Edit a still-ACTIVE buy order: change the max price and/or the
     * quantity. Price validation mirrors create() (positive, capped at
     * $100k, DTO-bounded) and quantity mirrors the 1..100 floor/ceiling.
     * Only the owner can edit. Non-ACTIVE rows are frozen — once filled
     * or cancelled, editing would let a buyer retroactively lower a
     * cap they've already paid at.
     *
     * Raising the cap is the common case (the order hasn't matched yet,
     * buyer wants to be more competitive). Lowering the cap is also
     * allowed — worst case the order simply stops matching at the old
     * price, which is the user's call.
     *
     * When the cap is RAISED we re-run the existing-listing fill probe
     * (same as create() does on a fresh order). Without this a buyer who
     * edits a $20 order up to $30 while a $25 listing is already on the
     * market would see the order sit un-fired until some future relist
     * triggers tryMatch — the exact "standing order doesn't fire against
     * listings already present" bug that batch 268 fixed for create().
     */
    BuyOrder update(Long buyerUserId, Long orderId, BigDecimal newMaxPrice, Integer newQuantity) {
        BuyOrder saved = null
        boolean raised = false
        runInIsolatedTx {
            def done = edit(buyerUserId, orderId, newMaxPrice, newQuantity)
            saved = done.order as BuyOrder
            raised = done.raised
        }
        // Look at existing listings only when the cap was RAISED: a lower or
        // unchanged one can't newly match. Best-effort, as in create().
        if (!raised || saved.status != 'ACTIVE') return saved
        try {
            tryFillFromExisting(saved)
        } catch (Exception e) {
            log.warn("Buy order ${saved.id} re-fill after price raise failed: ${e.message}")
        }
        readBack(saved)
    }

    private Map edit(Long buyerUserId, Long orderId, BigDecimal newMaxPrice, Integer newQuantity) {
        banGuard.assertNotBanned(buyerUserId)
        def probe = buyOrderRepository.findById(orderId)
            .orElseThrow { new NotFoundException("BuyOrder", orderId) }
        // Lock the row the same way cancel() and the matcher do. A plain
        // read let a fill that committed mid-edit be overwritten by this
        // stale ACTIVE copy, so the order filled again past its quantity.
        def o = findFreshForUpdate(orderId) ?: probe
        if (o.buyerUserId != buyerUserId) {
            throw new ForbiddenException("Not your buy order")
        }
        // A PAUSED order can be edited too (lower the price while it is
        // paused, then resume); the re-fill probe below only runs for ACTIVE.
        if (!(o.status in OPEN_STATUSES)) {
            throw new BadRequestException("NOT_ACTIVE",
                "Only active or paused buy orders can be edited")
        }
        // Wallet-frozen + dispute-hold gate (parity with create(), batch 511).
        // Without this, a buyer frozen / disputed AFTER they placed an order
        // can edit it (e.g. raise the cap) and the subsequent
        // tryFillFromExisting probe attempts a purchase that PurchaseService.buy
        // refuses inside the swallowed catch block — invisible failure, the
        // exact bug the create-time gate exists to prevent. Symmetric guard
        // here so a held buyer is told *why* before they bother editing.
        assertWalletCanBuy(buyerUserId)
        BigDecimal priceBefore = o.maxPrice
        if (newMaxPrice != null) {
            if (newMaxPrice <= BigDecimal.ZERO) {
                throw new BadRequestException("INVALID_PRICE", "Max price must be positive")
            }
            newMaxPrice = centsOrReject(newMaxPrice)
            if (newMaxPrice > new BigDecimal("100000")) {
                throw new BadRequestException("PRICE_TOO_HIGH",
                    "Max price must not exceed \$100,000")
            }
            o.maxPrice = newMaxPrice
        }
        if (newQuantity != null) {
            int q = Math.min(Math.max(1, newQuantity), 100)
            // Cap at the order's CURRENT remaining quantity — never the
            // original. For a partially-filled order, fills already
            // consumed (originalQuantity − quantity) are locked in, so
            // the most the buyer may still receive is the remaining
            // `o.quantity`. Capping at originalQuantity instead would let
            // a buyer who placed qty 5, took 3 fills, then edited back up
            // to 5 receive 3 + 5 = 8 items total — past the original cap
            // they committed to. Shrinking is always fine (drops the
            // remaining fills); for an untouched order quantity ==
            // originalQuantity so the ceiling is unchanged.
            int cap = (o.quantity != null && o.quantity > 0) ? o.quantity : 1
            q = Math.min(q, cap)
            // Every screen reads originalQuantity − quantity as "units
            // filled", so dropping unfilled units must drop them from
            // the placed count too, or a 5 → 2 edit reads as 3 fills.
            if (o.quantity != null && q < o.quantity && o.originalQuantity != null) {
                o.originalQuantity = Math.max(q, o.originalQuantity - (o.quantity - q))
            }
            o.quantity = q
        }
        o.updatedAt = System.currentTimeMillis()
        def saved = buyOrderRepository.save(o)
        [order: saved, raised: priceBefore != null && saved.maxPrice != null && saved.maxPrice > priceBefore]
    }

    /** Wallet-frozen + dispute-hold gate shared by update() and resume(). */
    private void assertWalletCanBuy(Long buyerUserId) {
        def buyer = steamUserRepository?.findById(buyerUserId)?.orElse(null)
        if (buyer != null) {
            def buyerWallet = walletRepository.findByUsername("steam_${buyer.steamId64}")
            if (buyerWallet != null && Boolean.TRUE.equals(buyerWallet.frozen)) {
                throw new BadRequestException("WALLET_FROZEN",
                    "Your wallet is frozen by staff" +
                        (buyerWallet.frozenReason ? ": ${buyerWallet.frozenReason}" : '') +
                        ". Open a support ticket to resolve.")
            }
            if (buyerWallet != null && transactionRepository != null) {
                long disputed = transactionRepository.countActiveDisputedDeposits(buyerWallet.id)
                if (disputed > 0L) {
                    throw new BadRequestException("PURCHASE_DISPUTE_HOLD",
                        "Buy orders are paused while you have ${disputed} unresolved deposit " +
                        "dispute${disputed == 1 ? '' : 's'} on file.")
                }
            }
        }
    }

    /** Statuses a buyer can still act on: ACTIVE matches listings, PAUSED
     *  is kept on file but skipped by every ACTIVE-only matcher query. */
    static final List<String> OPEN_STATUSES = ['ACTIVE', 'PAUSED'].asImmutable()

    /**
     * Pause an ACTIVE buy order without deleting it. Every matcher, order
     * book, queue and auto-expire query filters on status = 'ACTIVE', so a
     * PAUSED row never fills, never shows as demand and never expires.
     * Idempotent on an already-paused order.
     */
    @Transactional
    BuyOrder pause(Long buyerUserId, Long orderId) {
        def o = lockOwned(buyerUserId, orderId)
        if (o.status == 'PAUSED') return o
        if (o.status != 'ACTIVE') {
            throw new BadRequestException("NOT_ACTIVE",
                "Only active buy orders can be paused")
        }
        o.status = 'PAUSED'
        o.updatedAt = System.currentTimeMillis()
        buyOrderRepository.save(o)
    }

    /**
     * Resume a PAUSED buy order. Re-applies the gates create() uses (ban,
     * frozen wallet, dispute hold, the per-buyer ACTIVE cap), restarts the
     * 30-day idle clock, then probes listings already on the market exactly
     * as create() does. Idempotent on an already-active order.
     */
    BuyOrder resume(Long buyerUserId, Long orderId) {
        BuyOrder saved = null
        boolean reopened = false
        runInIsolatedTx {
            def r = reopen(buyerUserId, orderId)
            saved = r.order as BuyOrder
            reopened = r.reopened
        }
        if (!reopened) return saved
        try {
            tryFillFromExisting(saved)
        } catch (Exception e) {
            log.warn("Buy order ${saved.id} fill probe after resume failed: ${e.message}")
        }
        readBack(saved)
    }

    private Map reopen(Long buyerUserId, Long orderId) {
        banGuard.assertNotBanned(buyerUserId)
        def o = lockOwned(buyerUserId, orderId)
        if (o.status == 'ACTIVE') return [order: o, reopened: false]
        if (o.status != 'PAUSED') {
            throw new BadRequestException("NOT_PAUSED",
                "Only paused buy orders can be resumed")
        }
        lockOpenOrders(buyerUserId)
        if (buyOrderRepository.countActiveByBuyer(buyerUserId) >= MAX_ACTIVE_ORDERS_PER_BUYER) {
            throw new BadRequestException("BUY_ORDER_CAP",
                "You've reached the ${MAX_ACTIVE_ORDERS_PER_BUYER}-active-order cap. " +
                "Cancel or pause another order before resuming this one.")
        }
        assertWalletCanBuy(buyerUserId)
        o.status = 'ACTIVE'
        o.updatedAt = System.currentTimeMillis()
        [order: buyOrderRepository.save(o), reopened: true]
    }

    /** Ownership check on a plain read, then the same pessimistic row lock
     *  cancel() and the matcher take, so a pause never overwrites a fill. */
    private BuyOrder lockOwned(Long buyerUserId, Long orderId) {
        def probe = buyOrderRepository.findById(orderId)
            .orElseThrow { new NotFoundException("BuyOrder", orderId) }
        if (probe.buyerUserId != buyerUserId) {
            throw new ForbiddenException("Not your buy order")
        }
        def o = findFreshForUpdate(orderId) ?: probe
        if (o.buyerUserId != buyerUserId) {
            throw new ForbiddenException("Not your buy order")
        }
        o
    }

    /**
     * Called by ListingService whenever a listing becomes visible. Walks matching
     * active orders and tries to fill them. Any exception during a single match is
     * swallowed so one failed auto-purchase never blocks the listing from going live.
     */
    void tryMatch(Listing listing) {
        if (listing == null || listing.status != 'ACTIVE' || listing.listingType != 'BUY_NOW') return
        if (Boolean.TRUE.equals(listing.hidden)) return
        // Banned-seller short-circuit (wave 141 parity with
        // OfferService.tryAutoAccept). PurchaseService.buy only
        // asserts the BUYER isn't banned — it does not gate on the
        // seller. Without this check, a seller banned AFTER posting
        // a listing can still get their listing auto-purchased via
        // a matching buy order: buyer's wallet drains, listing flips
        // SOLD, and the banned seller's wallet would be credited
        // through the escrow Trade row. The matching engine MUST
        // refuse to route any new sale to a banned seller — the
        // listing should sit until the ListingService sweeper takes
        // it down. System listings (sellerUserId == null) skip.
        if (listing.sellerUserId != null && banGuard.isBanned(listing.sellerUserId)) return

        // Cap the candidate list at 50 — the first matching order with
        // enough balance wins, so iterating every single matching order
        // for a hot item wastes wallet lookups. 50 is plenty of headroom
        // for skipping insolvent candidates.
        def candidates = buyOrderRepository.findMatching(
            listing.item?.id, listing.item?.category, listing.item?.rarity, listing.price,
            org.springframework.data.domain.PageRequest.of(0, 50)
        )
        // Has the money, but it is promised to an auction.
        List<BuyOrder> tiedUp = []
        for (BuyOrder order : candidates) {
            if (order.quantity <= 0 || order.status != 'ACTIVE') continue
            if (listing.sellerUserId != null && listing.sellerUserId == order.buyerUserId) continue

            if (blockedPair(listing.sellerUserId, order.buyerUserId)) continue
            def user = steamUserRepository.findById(order.buyerUserId).orElse(null)
            if (user == null) continue
            // Batch 331 ban filter — a user banned after they placed a buy
            // order would otherwise have their wallet surprise-drained by
            // tryMatch on the next matching listing, AND purchaseService.buy
            // would throw (its own banGuard catches the real write), so the
            // order would just sit spinning its wheels every listing event.
            // Flip to EXPIRED + notify so the order doesn't keep firing and
            // the buyer has a record of why it stopped if/when they're unbanned.
            if (Boolean.TRUE.equals(user.banned)) {
                try {
                    order.status = 'EXPIRED'
                    order.updatedAt = System.currentTimeMillis()
                    buyOrderRepository.save(order)
                } catch (Exception e) {
                    log.warn("Failed to expire banned buy order ${order.id}: ${e.message}")
                }
                continue
            }
            def wallet = walletRepository.findByUsername("steam_${user.steamId64}")
            if (wallet == null || wallet.balance < listing.price) continue
            // Money backing an auction they're winning is not the order's to spend.
            if (auctionFundsService != null && auctionFundsService.free(wallet, user.id) < listing.price) {
                tiedUp << order
                continue
            }

            // Wallet-freeze / dispute-hold fast path (batch 517). Without
            // this, a frozen or disputed wallet's order sits ACTIVE
            // forever — every match fails silently inside the catch
            // block below. Expire + notify so the user gets told why
            // nothing fills, symmetric with the banned-user branch
            // above.
            if (Boolean.TRUE.equals(wallet.frozen)) {
                expireOrderWithHold(order, 'BUY_ORDER_EXPIRED',
                    "Buy order paused · wallet frozen",
                    "Your wallet is frozen (${wallet.frozenReason ?: 'staff action'}). Re-place the order once the hold is cleared.")
                continue
            }
            if (transactionRepository != null &&
                    transactionRepository.countActiveDisputedDeposits(wallet.id) > 0L) {
                expireOrderWithHold(order, 'BUY_ORDER_EXPIRED',
                    "Buy order paused · deposit dispute",
                    "A deposit dispute on your wallet has paused outflows. Re-place the order once the dispute closes.")
                continue
            }

            try {
                // Reads the order again under its lock, so a quantity-1 order
                // can't be filled twice.
                def fill = fillOne(order, wallet.id, listing)
                if (!fill.bought) continue
                announceFill(fill.order as BuyOrder, listing, fill)
                log.info("Buy order ${order.id} auto-filled by listing ${listing.id}")
                tellPassedOver(listing, tiedUp, order)
                return // listing is now sold; stop iterating
            } catch (Exception e) {
                log.warn("Buy order ${order.id} match attempt failed: ${e.message}")
            }
        }
        tellPassedOver(listing, tiedUp, null)
    }

    static final String NO_MONEY_KIND = 'BUY_ORDER_NO_FUNDS'

    /**
     * Tells buyers whose order this listing matched, but who can't pay for it.
     * With a `winner`, only those who stood ahead of it: the rest lost nothing.
     * One bell per order until it is changed, and one a day per buyer
     * (NotificationService.repeatOf), however often sellers move their prices.
     * Who was told is left out by the query: a seller changing 400 prices comes
     * here 400 times. For the same reason it runs after the match, outside any
     * transaction: each bell is saved at once, so the next copy sees it. Rung
     * within the match they all waited until the last copy was done.
     */
    private void tellPassedOver(Listing listing, List<BuyOrder> tiedUp, BuyOrder winner) {
        if (transactionManager != null &&
                org.springframework.transaction.support.TransactionSynchronizationManager.isSynchronizationActive()) {
            com.sboxmarket.config.AfterCommitWork.queue(transactionManager, { tellPassedOverNow(listing, tiedUp, winner) } as Runnable)
        } else {
            tellPassedOverNow(listing, tiedUp, winner)
        }
    }

    private void tellPassedOverNow(Listing listing, List<BuyOrder> tiedUp, BuyOrder winner) {
        try {
            def broke = buyOrderRepository.findMatchingWithoutMoney(
                listing.item?.id, listing.item?.category, listing.item?.rarity, listing.price,
                System.currentTimeMillis() - NotificationService.NO_FUNDS_WINDOW_MS,
                org.springframework.data.domain.PageRequest.of(0, 50)) ?: []
            Set<Long> told = tiedUp ? new HashSet<Long>(notificationService.toldOfNoFunds(tiedUp*.buyerUserId.unique()) ?: []) : []
            (tiedUp + broke).sort { a, b -> b.maxPrice <=> a.maxPrice ?: a.createdAt <=> b.createdAt }.each { order ->
                if (winner != null && !(order.maxPrice > winner.maxPrice ||
                        (order.maxPrice == winner.maxPrice && order.createdAt < winner.createdAt))) return
                if (order.buyerUserId == listing.sellerUserId || pastIdleLimit(order)) return
                if (order.buyerUserId in told || blockedPair(listing.sellerUserId, order.buyerUserId)) return
                if (notificationService.saidSince(order.buyerUserId, NO_MONEY_KIND, order.id, order.updatedAt)) return
                def user = steamUserRepository.findById(order.buyerUserId).orElse(null)
                def wallet = user == null ? null : walletRepository.findByUsername("steam_${user.steamId64}")
                // More money would not help an order that a dispute holds back.
                if (user == null || (wallet != null && transactionRepository != null
                        && transactionRepository.countActiveDisputedDeposits(wallet.id) > 0L)) return
                // Bids past the balance count too, as on the wallet page.
                BigDecimal free = (wallet?.balance ?: BigDecimal.ZERO) - (auctionFundsService?.committed(user.id) ?: BigDecimal.ZERO)
                told << order.buyerUserId
                notificationService.safePush(order.buyerUserId, NO_MONEY_KIND,
                    "Buy order needs money · ${listing.item?.name ?: order.itemName ?: 'item'}".take(200),
                    "A copy was listed for ${MoneyText.usd(listing.price)}, within your max of ${MoneyText.usd(order.maxPrice)}, " +
                        "but your wallet was ${MoneyText.usd(listing.price - free)} short, so the order did not buy it. Add money to keep it working.",
                    order.id, '/buy-orders')
            }
        } catch (Exception e) {
            log.warn("Could not tell buyers passed over by listing ${listing.id}: ${e.message}")
        }
    }

    private static final String FILL_REF = 'buy-order:'

    /** Notes on the wallet row which order bought it, in the purchase's own
     *  transaction, so an order can say what it really spent. */
    private void markFill(Long orderId, Object bought) {
        def txId = bought instanceof Map ? bought.transactionId as Long : null
        if (orderId == null || txId == null || transactionRepository == null) return
        def tx = transactionRepository.findById(txId)?.orElse(null)
        if (tx == null) return
        tx.stripeReference = FILL_REF + orderId
        transactionRepository.save(tx)
    }

    /** What each of these orders of one buyer spent, refunds taken off, by
     *  order id. An order with a fill from before fills were noted is left
     *  out: its true figure isn't known. */
    Map<Long, BigDecimal> spentByOrder(Long buyerUserId, List<BuyOrder> orders) {
        def filled = (orders ?: []).findAll { it.id != null && (it.originalQuantity ?: 0) > (it.quantity ?: 0) }
        if (filled.isEmpty() || transactionRepository == null) return [:]
        def user = steamUserRepository.findById(buyerUserId).orElse(null)
        def wallet = user == null ? null : walletRepository.findByUsername("steam_${user.steamId64}")
        if (wallet == null) return [:]
        def refs = filled.collect { FILL_REF + it.id }
        def rows = (transactionRepository.sumPurchasesByReference(wallet.id, refs) ?: []).collectEntries { [it[0], it] }
        def back = (transactionRepository.sumRefundsByPurchaseReference(wallet.id, refs) ?: []).collectEntries { [it[0], it[1]] }
        def out = [:]
        filled.each { o ->
            def row = rows[FILL_REF + o.id]
            if (row != null && (row[1] as Long) >= o.originalQuantity - o.quantity) {
                out[o.id] = (row[2] as BigDecimal) - ((back[FILL_REF + o.id] ?: BigDecimal.ZERO) as BigDecimal)
            }
        }
        out
    }

    /** Wording for the buyer's one fill bell. PurchaseService / TradeService
     *  claim it for the purchase bell; if neither does, the caller pushes
     *  BUY_ORDER_FILLED with it. Mutable: claiming sets `used`. */
    private static Map fillBellFor(com.sboxmarket.model.Listing listing, BigDecimal cap) {
        [
            ownEmail: true,   // sendBuyOrderFilled, so no purchase receipt as well
            ringsAgain: true, // fillOne looks the fill up and rings both sides
            title: "Buy order auto-filled · ${listing.item?.name}".toString(),
            lead : { BigDecimal paid -> "Paid ${MoneyText.usd(paid ?: listing.price)} (cap ${MoneyText.usd(cap)})".toString() }
        ]
    }

    /** Fire BUY_ORDER_FILLED email to the buyer (batch 574). Shared by
     *  both auto-fill paths (new-listing match + existing-listing
     *  tryMatch on order create). Same opt-in + bucket-mute gate as
     *  every other transactional email. Silent-fail so a flaky SMTP
     *  relay doesn't roll back the auto-fill. */
    private void fireBuyOrderFilledEmail(BuyOrder order, com.sboxmarket.model.Listing listing, BigDecimal paid) {
        if (emailService == null || order?.buyerUserId == null) return
        try {
            def buyer = steamUserRepository.findById(order.buyerUserId).orElse(null)
            if (emailService.canSendTo(buyer, 'TRADES')) {
                def itemUrl = listing?.item?.id != null ? "/item/${listing.item.id}".toString() : null
                // Two fills of one order can read the same: name the trade, or
                // the copy when SkinBox sold it and no trade opened.
                Long tradeId = listing?.sellerUserId == null ? null : tradeRepository?.findByListingId(listing.id)?.id
                String ref = tradeId ? "trade #${tradeId}" : listing?.id ? "copy #${listing.id}" : null
                if (listing?.sellerUserId == null) {
                    emailService.sendBuyOrderFilled(buyer.email, buyer.displayName,
                        listing?.item?.name, paid, order.maxPrice, itemUrl, false, false, ref)
                } else if (steamEscrowService?.botDelivers(listing.id)) {
                    emailService.sendBuyOrderFilled(buyer.email, buyer.displayName,
                        listing.item?.name, paid, order.maxPrice, itemUrl, true, true, ref)
                } else {
                    emailService.sendBuyOrderFilled(buyer.email, buyer.displayName,
                        listing.item?.name, paid, order.maxPrice, itemUrl, true, false, ref)
                }
            }
        } catch (Exception e) {
            log.warn("BUY_ORDER_FILLED email failed for buyer ${order?.buyerUserId}: ${e.message}")
        }
    }

    /** Flip a buy order to EXPIRED with a user-facing explanation push.
     *  Used by the wallet-hold fast path (batch 517) so a frozen /
     *  disputed buyer knows their order stopped because of a wallet
     *  state they can fix, not because the market has nothing for them. */
    private void expireOrderWithHold(BuyOrder order, String kind, String title, String bodyText) {
        try {
            // Under the row lock: the copy in hand may be older than a fill,
            // a cancel or an edit, and saving it would undo that.
            boolean expired = false
            runInIsolatedTx {
                def locked = findFreshForUpdate(order.id) ?: order
                if (locked.status != 'ACTIVE') return
                locked.status = 'EXPIRED'
                locked.updatedAt = System.currentTimeMillis()
                buyOrderRepository.save(locked)
                expired = true
            }
            if (!expired) return
            notificationService?.push(order.buyerUserId, kind, title, bodyText,
                order.id, '/profile?tab=buyorders')
            log.info("Buy order ${order.id} expired on wallet-hold: ${title}")
        } catch (Exception e) {
            log.warn("Failed to expire held buy order ${order.id}: ${e.message}")
        }
    }

    /** How long an ACTIVE buy order can sit idle (no fills, no edits)
     *  before the auto-expire sweep flips it to EXPIRED. 30 days is
     *  the CSFloat default — long enough that legitimate "wait for
     *  the right one" patience is respected, short enough that
     *  abandoned orders don't snipe a buyer's wallet months later. */
    private static final long IDLE_EXPIRE_MS = 30L * 24L * 60L * 60L * 1000L

    /** The sweep below runs once a day, so an order can stay ACTIVE after the
     *  expiry time its owner was shown. It must not buy in between. */
    private static boolean pastIdleLimit(BuyOrder order) {
        order.updatedAt != null && order.updatedAt < System.currentTimeMillis() - IDLE_EXPIRE_MS
    }

    /**
     * Daily sweep that auto-expires ACTIVE buy orders idle for >30
     * days. Without this an abandoned order at, say, $50 for a Wizard
     * Hat could surprise-fire months after the buyer forgot it
     * existed — drains their wallet on something they no longer want.
     *
     * Pushes a `BUY_ORDER_EXPIRED` notification so the user knows
     * what happened. Per-row try/catch so one failure doesn't poison
     * the loop.
     *
     * Deliberately NOT @Transactional on the outer sweep. Mirrors the
     * fix BidService.sweepExpired adopted (batch 800) and
     * TradeService.sweepReviewNudge / sweepSlowSellerWarning adopted:
     * a per-row `buyOrderRepository.save(order)` that throws (e.g. an
     * OptimisticLockingFailureException from a concurrent
     * tryFillFromExisting / tryMatch hitting the same order, or a DB
     * blip on a single row) would mark the SHARED outer tx
     * rollback-only — the per-row try/catch below swallows the
     * exception, but every `EXPIRED` flip + push the sweep had
     * already applied to SIBLING rows then silently reverts on
     * commit. Result: the next 24h tick re-finds those rows and
     * re-fires BUY_ORDER_EXPIRED pushes to buyers we already pinged
     * (and the actual EXPIRED flip never landed, so an idle order
     * could surprise-fire on a future match anyway — the exact bug
     * this sweep exists to prevent). With the outer tx removed each
     * per-row save commits in its own auto-commit, so one bad row
     * never poisons sibling flips.
     */
    @Scheduled(fixedDelay = 24L * 60L * 60L * 1000L, initialDelay = 60L * 60L * 1000L)
    void sweepStaleBuyOrders() {
        def cutoff = System.currentTimeMillis() - IDLE_EXPIRE_MS
        def stale = buyOrderRepository.findStaleActive(cutoff)
        if (stale.isEmpty()) return
        log.info("Buy-order auto-expire sweep: ${stale.size()} candidate idle order(s) past ${IDLE_EXPIRE_MS / 86_400_000L}d")
        int fired = 0
        stale.each { order ->
            try {
                // Multi-pod claim (wave 125). Same shape as wave 112
                // (WatchlistAlertService.claimForFiring), wave 120
                // (FraudAnalysisService cluster claim), and wave 124
                // (BidService.sweepEndingSoon). Without an atomic claim
                // both pods running the daily sweeper would see the same
                // ACTIVE rows, both flip status=EXPIRED, AND both fire
                // BUY_ORDER_EXPIRED email + bell push — buyer received
                // the auto-expire reminder TWICE. The conditional UPDATE
                // flips ACTIVE→EXPIRED only if status is still ACTIVE at
                // UPDATE time and returns 1 to the winning pod / 0 to the
                // losing pod (or 0 if a concurrent buyer cancel / fill
                // landed between sweeper read and claim). Losing pod
                // bails before any notify or email runs.
                int claimed = buyOrderRepository.claimExpire(order.id, System.currentTimeMillis())
                if (claimed == 0) {
                    log.debug("Buy-order expire claim lost for ${order.id} — sibling pod or status change")
                    return
                }
                fired++
                // Mirror the bell to email (batch 596). A user idle for
                // 30 days almost certainly hasn't checked the bell; the
                // email is how they actually hear about the expire.
                // Best-effort, TRADES-bucketed, verified-only.
                try {
                    if (emailService != null && order.buyerUserId != null) {
                        def buyer = steamUserRepository.findById(order.buyerUserId).orElse(null)
                        if (emailService.canSendTo(buyer, 'TRADES')) {
                            def itemUrl = order.itemId != null ? "/item/${order.itemId}".toString() : null
                            emailService.sendBuyOrderExpired(buyer.email, buyer.displayName,
                                order.itemName, order.maxPrice, itemUrl)
                        }
                    }
                } catch (Exception ee) {
                    log.warn("BUY_ORDER_EXPIRED email failed for order ${order.id}: ${ee.message}")
                }
                notificationService?.push(
                    order.buyerUserId,
                    'BUY_ORDER_EXPIRED',
                    "Buy order auto-expired",
                    "${order.itemName ?: 'Your buy order'} (\$${order.maxPrice}) sat idle for 30 days and was auto-expired. Re-create it from the Buy Orders tab if you still want it.",
                    order.id,
                    '/profile?tab=buyorders'
                )
            } catch (Exception e) {
                log.warn("Buy-order expire sweep failed on ${order.id}: ${e.message}")
            }
        }
        log.info("Buy-order auto-expire sweep: fired ${fired} of ${stale.size()} candidates (rest claimed by sibling pods or status-changed)")
    }

    /** Buy-order prices are stored at 2dp (NUMERIC(19,2)). Round up front
     *  so the create response, the first fill probe and later fills all
     *  agree, and refuse anything that rounds below one cent. */
    private static BigDecimal centsOrReject(BigDecimal price) {
        // Scale/precision guard before setScale: "1e-100000000" is positive
        // and tiny, passes every range check, and setScale(2) on it pins
        // the thread computing 10^1e8 (see MoneyParse).
        com.sboxmarket.util.MoneyParse.requireSane(price, 'maxPrice', 'INVALID_PRICE')
        def p = price.setScale(2, java.math.RoundingMode.HALF_UP)
        if (p < new BigDecimal("0.01")) {
            throw new BadRequestException("INVALID_PRICE", "Max price must be at least \$0.01")
        }
        p
    }

    private static boolean isSpecified(String v) {
        v != null && !v.trim().isEmpty() && v != 'All'
    }
}

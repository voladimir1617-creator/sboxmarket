package com.sboxmarket.repository

import com.sboxmarket.model.BuyOrder
import jakarta.persistence.LockModeType
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Lock
import org.springframework.data.jpa.repository.Modifying
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.springframework.stereotype.Repository

/**
 * Public demand (book, best bid, counts, queue position) only counts orders
 * whose buyer has the money: no funds are held, so anyone could post a $500
 * bid from an empty wallet and sellers would price against it.
 */
@Repository
interface BuyOrderRepository extends JpaRepository<BuyOrder, Long> {

    @Query("SELECT b FROM BuyOrder b WHERE b.buyerUserId = :uid ORDER BY b.createdAt DESC")
    List<BuyOrder> findByBuyer(@Param("uid") Long uid)

    /** Paged variant — caps the Profile → Buy Orders tab so a power-
     *  buyer with thousands of CANCELLED/FILLED/EXPIRED orders in
     *  history doesn't force the server to serialise them all on
     *  every tab open. Display-only; the ACTIVE cap (MAX_ACTIVE_ORDERS_PER_BUYER
     *  = 200, batch 1000) is enforced separately at create time.
     *  ACTIVE rows sort first so an old live order can't fall off the
     *  page behind newer filled or cancelled history. */
    @Query("SELECT b FROM BuyOrder b WHERE b.buyerUserId = :uid ORDER BY CASE WHEN b.status = 'ACTIVE' THEN 0 WHEN b.status = 'PAUSED' THEN 1 ELSE 2 END, b.createdAt DESC")
    List<BuyOrder> findByBuyerPaged(@Param("uid") Long uid,
                                     org.springframework.data.domain.Pageable pageable)

    /** Total buy-order count for the buyer — feeds X-Total-Count. */
    @Query("SELECT COUNT(b) FROM BuyOrder b WHERE b.buyerUserId = :uid")
    long countByBuyer(@Param("uid") Long uid)

    @Query("SELECT COUNT(b) FROM BuyOrder b WHERE b.buyerUserId = :uid AND b.status = 'ACTIVE'")
    long countActiveByBuyer(@Param("uid") Long uid)

    @Query("SELECT b FROM BuyOrder b WHERE b.status = 'ACTIVE' ORDER BY b.maxPrice DESC")
    List<BuyOrder> findAllActive()

    /** Paged companion — the platform-wide ACTIVE buy-order set grows
     *  with adoption; cap to keep batched scans bounded per call. */
    @Query("SELECT b FROM BuyOrder b WHERE b.status = 'ACTIVE' ORDER BY b.maxPrice DESC")
    List<BuyOrder> findAllActive(org.springframework.data.domain.Pageable page)

    /** Top-N active buy orders by maxPrice — drives the homepage "Top
     *  buy orders" rail (batch 369). Banned buyers filtered out so the
     *  social-proof signal isn't inflated by accounts that can't
     *  transact. Returns typed rows so the controller can render
     *  item-name + avatar + buyer handle alongside the price. */
    @Query("""
        SELECT b FROM BuyOrder b
        WHERE b.status = 'ACTIVE'
          AND b.itemId IS NOT NULL
          AND EXISTS (SELECT u FROM SteamUser u
              WHERE u.id = b.buyerUserId AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice))
        ORDER BY b.maxPrice DESC
    """)
    List<BuyOrder> findTopActive(org.springframework.data.domain.Pageable page)

    /** Count of standing buy orders pinned to a specific item id. Drives
     *  the "N buyers want this" chip on the item detail modal —
     *  social-proof signal that there's active demand. Joins
     *  SteamUser + filters banned buyers so the public demand signal
     *  isn't inflated by accounts that can't actually transact
     *  (batch 317, matches the `findMatching` filter). Counts buyers,
     *  not orders: one buyer with three orders is one buyer. */
    @Query("""
        SELECT COUNT(DISTINCT b.buyerUserId) FROM BuyOrder b, SteamUser u
        WHERE b.status = 'ACTIVE'
          AND b.itemId = :itemId
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
    """)
    long countActiveForItem(@Param("itemId") Long itemId)

    /** Top-of-book: highest maxPrice among ACTIVE buy orders pinned to
     *  this item. Powers the "Best bid \$X" chip on item detail — a
     *  sell-side signal showing the cheapest way to auto-match.
     *  Banned buyers filtered so a locked account's ceiling doesn't
     *  set a misleading anchor. */
    @Query("""
        SELECT COALESCE(MAX(b.maxPrice), 0) FROM BuyOrder b, SteamUser u
        WHERE b.status = 'ACTIVE'
          AND b.quantity > 0
          AND b.itemId = :itemId
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
    """)
    BigDecimal findBestBidForItem(@Param("itemId") Long itemId)

    /** Bulk variant of the count + best-bid pair (batch 415). Returns
     *  `[itemId, count, bestMax]` rows for a list of item ids so the
     *  MyStall page can render a "N want · best $X" chip per listing
     *  without N+1 round-trips. Banned buyers filtered on the join. */
    @Query("""
        SELECT b.itemId, COUNT(DISTINCT b.buyerUserId), COALESCE(MAX(b.maxPrice), 0)
          FROM BuyOrder b, SteamUser u
         WHERE b.status = 'ACTIVE'
           AND b.quantity > 0
           AND b.itemId IN :itemIds
           AND b.buyerUserId = u.id
           AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
         GROUP BY b.itemId
    """)
    List<Object[]> countAndBestBidByItemIds(@Param('itemIds') List<Long> itemIds)

    /**
     * The public buy-order book: ACTIVE item orders grouped into price
     * levels, `[itemId, maxPrice, orderCount, quantitySum]`, best price
     * first. One read behind both public surfaces: the item page's "Buy
     * offers" block (`all = false`, one item) and the market's "Buy
     * orders" tab (`all = true`, every item, rolled up per item in
     * BuyOrderService). Aggregates only: no buyer id or name leaves this
     * query. Banned buyers are filtered on the join and empty orders
     * skipped, like findActiveForItem; basket orders (no itemId) are not
     * an item's demand and stay out.
     */
    @Query("""
        SELECT b.itemId, b.maxPrice, COUNT(b), SUM(b.quantity)
          FROM BuyOrder b, SteamUser u
         WHERE b.status = 'ACTIVE'
           AND b.quantity > 0
           AND b.itemId IS NOT NULL
           AND (:all = true OR b.itemId = :itemId)
           AND b.buyerUserId = u.id
           AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
         GROUP BY b.itemId, b.maxPrice
         ORDER BY b.maxPrice DESC
    """)
    List<Object[]> publicPriceLevels(@Param('all') boolean all, @Param('itemId') Long itemId)

    /** Matches candidates for `BuyOrderService.tryMatch`. Joins the
     *  buyer's SteamUser row so banned buyers are filtered at scan
     *  time — without this, every new listing still walks the banned
     *  user's ACTIVE orders, does the wallet lookup, then `banGuard`
     *  rejects the actual purchase, but the per-iteration waste
     *  accumulates. A later unban re-includes the buy orders in
     *  future scans (rows stay ACTIVE — the filter is non-destructive). */
    @Query("""
        SELECT b FROM BuyOrder b, SteamUser u
        WHERE b.status = 'ACTIVE'
          AND b.quantity > 0
          AND b.maxPrice >= :price
          AND (b.itemId   IS NULL OR b.itemId   = :itemId)
          AND (b.category IS NULL OR b.category = :category)
          AND (b.rarity   IS NULL OR b.rarity   = :rarity)
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.balance >= :price)
        ORDER BY b.maxPrice DESC, b.createdAt ASC
    """)
    List<BuyOrder> findMatching(
        @Param("itemId")   Long itemId,
        @Param("category") String category,
        @Param("rarity")   String rarity,
        @Param("price")    BigDecimal price,
        org.springframework.data.domain.Pageable page
    )

    /** The orders findMatching leaves out for want of money alone, in the
     *  same order: they would have matched, but the buyer can't pay :price. */
    @Query("""
        SELECT b FROM BuyOrder b, SteamUser u
        WHERE b.status = 'ACTIVE'
          AND b.quantity > 0
          AND b.maxPrice >= :price
          AND (b.itemId   IS NULL OR b.itemId   = :itemId)
          AND (b.category IS NULL OR b.category = :category)
          AND (b.rarity   IS NULL OR b.rarity   = :rarity)
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND NOT EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND (w.balance >= :price OR w.frozen = true))
          AND NOT EXISTS (SELECT n.id FROM Notification n WHERE n.userId = b.buyerUserId AND n.kind = 'BUY_ORDER_NO_FUNDS'
                      AND (n.createdAt >= :toldSince OR (n.refId = b.id AND n.createdAt >= b.updatedAt)))
        ORDER BY b.maxPrice DESC, b.createdAt ASC
    """)
    List<BuyOrder> findMatchingWithoutMoney(
        @Param("itemId")   Long itemId,
        @Param("category") String category,
        @Param("rarity")   String rarity,
        @Param("price")    BigDecimal price,
        @Param("toldSince") Long toldSince,
        org.springframework.data.domain.Pageable page
    )

    /** How many other ACTIVE buy orders pinned to the same item would
     *  match a seller's listing before this one. Mirrors the ordering
     *  the matching engine uses (`maxPrice DESC, createdAt ASC`) so
     *  the returned value is exactly "your queue position minus 1".
     *  Filters banned buyers to match `findMatching` — otherwise the
     *  "you'd be #N in queue" projection counts ghost positions that
     *  will never fire. */
    @Query("""
        SELECT COUNT(b) FROM BuyOrder b, SteamUser u
        WHERE b.status = 'ACTIVE'
          AND b.quantity > 0
          AND b.itemId = :itemId
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
          AND (
            b.maxPrice > :maxPrice
            OR (b.maxPrice = :maxPrice AND b.createdAt < :createdAt)
          )
    """)
    long countAheadInQueue(
        @Param("itemId")    Long itemId,
        @Param("maxPrice")  BigDecimal maxPrice,
        @Param("createdAt") Long createdAt
    )

    /** Basket (category/rarity, no item) orders that would fill BEFORE a
     *  given item order. `findMatching` takes `b.itemId IS NULL` orders whose
     *  category and rarity fit the listing, under the same
     *  `maxPrice DESC, createdAt ASC` priority, so the "#N in queue" figure
     *  has to count them too or it promises #1 to a buyer who is not. */
    @Query("""
        SELECT COUNT(b) FROM BuyOrder b, SteamUser u
        WHERE b.status = 'ACTIVE'
          AND b.quantity > 0
          AND b.itemId IS NULL
          AND (b.category IS NULL OR b.category = :category)
          AND (b.rarity   IS NULL OR b.rarity   = :rarity)
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
          AND (
            b.maxPrice > :maxPrice
            OR (b.maxPrice = :maxPrice AND b.createdAt < :createdAt)
          )
    """)
    long countBasketAheadInQueue(
        @Param("category")  String category,
        @Param("rarity")    String rarity,
        @Param("maxPrice")  BigDecimal maxPrice,
        @Param("createdAt") Long createdAt
    )

    /** Every ACTIVE basket order (non-banned buyer) as
     *  [category, rarity, maxPrice, createdAt], for ranking the "My Buy
     *  Orders" tab in memory without a per-row COUNT. */
    @Query("""
        SELECT b.category, b.rarity, b.maxPrice, b.createdAt
          FROM BuyOrder b, SteamUser u
         WHERE b.status = 'ACTIVE'
           AND b.quantity > 0
           AND b.itemId IS NULL
           AND b.buyerUserId = u.id
           AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
    """)
    List<Object[]> activeBasketQueueRows()

    /** Batched queue-rank source: every ACTIVE, quantity>0 buy order
     *  (non-banned buyer) on the given item ids, as [itemId, maxPrice,
     *  createdAt] rows. Lets the "My Buy Orders" tab compute every order's
     *  queue position in ONE query + in-memory rank instead of a per-row
     *  countAheadInQueue (which was an N+1 — up to ~200 COUNT-with-join
     *  queries for a buyer at the 200-active-order cap). Same non-banned
     *  filter as countAheadInQueue / findMatching so the ranks agree. */
    @Query("""
        SELECT b.itemId, b.maxPrice, b.createdAt
          FROM BuyOrder b, SteamUser u
         WHERE b.status = 'ACTIVE'
           AND b.quantity > 0
           AND b.itemId IN :itemIds
           AND b.buyerUserId = u.id
           AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
    """)
    List<Object[]> activeQueueRowsForItems(@Param("itemIds") Collection<Long> itemIds)

    /** ACTIVE buy orders idle since the cutoff — drives the 30-day
     *  auto-expire sweep (batch 286). Sorted by updatedAt ASC so the
     *  oldest get processed first if the candidate set is large. */
    @Query("""
        SELECT b FROM BuyOrder b
        WHERE b.status = 'ACTIVE'
          AND b.updatedAt <= :cutoff
        ORDER BY b.updatedAt ASC
    """)
    List<BuyOrder> findStaleActive(@Param('cutoff') Long cutoff)

    /** Paged companion — sweeper input; same chunked-processing pattern
     *  as the trade/offer sweepers. */
    @Query("""
        SELECT b FROM BuyOrder b
        WHERE b.status = 'ACTIVE'
          AND b.updatedAt <= :cutoff
        ORDER BY b.updatedAt ASC
    """)
    List<BuyOrder> findStaleActive(@Param('cutoff') Long cutoff,
                                    org.springframework.data.domain.Pageable page)

    /**
     * Atomic claim for the stale-buy-order auto-expire sweep (wave 125).
     * Flips `status` from ACTIVE→EXPIRED ONLY if it's still ACTIVE at
     * UPDATE time. Returns the number of rows touched: 1 = this pod owns
     * the fan-out (email + bell push), 0 = a sibling pod already
     * claimed it (or a concurrent buyer cancelled, fill happened, etc.)
     * and we bail before any notify path runs.
     *
     * Multi-pod race protection. Same shape as wave 112
     * (WatchlistAlertRepository.claimForFiring), wave 120
     * (FraudAnalysisService cluster claim), and wave 124
     * (ListingRepository.claimEndingSoonNotify): `findStaleActive` is
     * read concurrently by every pod's daily sweeper on the same
     * 24h heartbeat, and both pods would see the SAME `status=ACTIVE`
     * row. Without an atomic claim each pod independently fires
     * BUY_ORDER_EXPIRED email + bell push before either pod's
     * `save()` lands — buyer receives the auto-expire reminder TWICE
     * (email + push), making the "we waited 30 days, here's one polite
     * reminder" the sweeper was meant to provide a multi-pod lie.
     *
     * Also persists `updatedAt` so the row sorts correctly under any
     * future sweep that filters on `updatedAt <= :cutoff` again.
     */
    @org.springframework.transaction.annotation.Transactional
    @Modifying
    @Query("""
        UPDATE BuyOrder b
           SET b.status    = 'EXPIRED',
               b.updatedAt = :now
         WHERE b.id     = :id
           AND b.status = 'ACTIVE'
    """)
    int claimExpire(@Param('id') Long id, @Param('now') Long now)

    /** Top-N active buy orders for a specific item (batch 639). Drives
     *  the CSFloat-style "Buy Orders" table on the item detail modal:
     *  buyers see who's willing to pay what, and sellers can size their
     *  asking price to the demand curve. Banned buyers filtered at
     *  scan-time — same policy as `findMatching` / `findBestBidForItem`.
     *  Sort matches the matching engine (`maxPrice DESC, createdAt ASC`)
     *  so the top row is literally the next to fill on a new listing. */
    @Query("""
        SELECT b FROM BuyOrder b, SteamUser u
        WHERE b.status = 'ACTIVE'
          AND b.quantity > 0
          AND b.itemId = :itemId
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND EXISTS (SELECT w.id FROM Wallet w WHERE w.username = CONCAT('steam_', u.steamId64)
                      AND w.frozen = false AND w.balance >= b.maxPrice)
        ORDER BY b.maxPrice DESC, b.createdAt ASC
    """)
    List<BuyOrder> findActiveForItem(@Param("itemId") Long itemId, org.springframework.data.domain.Pageable page)

    /** Pessimistic-write lock on a single buy order — serialises the
     *  auto-fill of one order across concurrent matching events. Without
     *  it, two listings that match the same quantity-1 order at the same
     *  instant both read quantity=1, both decrement, and the order
     *  over-fills — the buyer is charged for more items than they
     *  committed to. Holding the row lock for the fill transaction makes
     *  the check-quantity → buy → decrement sequence atomic per order.
     *  Returns null when the row is absent (and, with a Mock in a unit
     *  test, when the stub is unconfigured — the service falls back to
     *  the in-hand order so non-concurrent unit tests stay simple). */
    @Lock(LockModeType.PESSIMISTIC_WRITE)
    @Query("SELECT b FROM BuyOrder b WHERE b.id = :id")
    BuyOrder findByIdForUpdate(@Param("id") Long id)

    /**
     * Active orders that a listing already on sale could fill and whose buyer
     * can pay for it. An order is matched when it is placed and when a listing
     * appears; one placed on an empty wallet crossed the book for good once
     * the buyer topped up, because nothing looked again.
     */
    @Query("""
        SELECT b FROM BuyOrder b, SteamUser u, Wallet w
        WHERE b.status = 'ACTIVE'
          AND b.quantity > 0
          AND b.buyerUserId = u.id
          AND (u.banned IS NULL OR u.banned = false)
          AND w.username = CONCAT('steam_', u.steamId64)
          AND w.frozen = false
          AND EXISTS (SELECT l.id FROM Listing l
                       WHERE l.status = 'ACTIVE'
                         AND l.listingType = 'BUY_NOW'
                         AND (l.hidden IS NULL OR l.hidden = false)
                         AND l.price <= b.maxPrice
                         AND l.price <= w.balance
                         AND (b.itemId   IS NULL OR l.item.id = b.itemId)
                         AND (b.category IS NULL OR l.item.category = b.category)
                         AND (b.rarity   IS NULL OR l.item.rarity = b.rarity)
                         AND (l.sellerUserId IS NULL OR l.sellerUserId <> b.buyerUserId))
        ORDER BY b.maxPrice DESC, b.createdAt ASC
    """)
    List<BuyOrder> findCrossed(org.springframework.data.domain.Pageable page)
}

package com.sboxmarket.service

import com.sboxmarket.model.Listing
import com.sboxmarket.util.SearchWords
import jakarta.persistence.EntityManager
import jakarta.persistence.PersistenceContext
import jakarta.persistence.Query
import org.springframework.stereotype.Component
import org.springframework.transaction.annotation.Transactional

/**
 * One page of the public market grid, with the filters, the sort and the
 * page cut all done by the database. Loading every active listing to sort
 * and slice it in memory took over half a second a request at 60,000
 * listings.
 *
 * The order is exactly ListingService.getActiveListings' order: its base
 * query sorts by price then id, and its in-memory sorts are stable, so
 * every sort here ends in the same price-then-id tie-break.
 *
 * The query text is built only from the fixed strings below; every value a
 * visitor sends is a bound parameter.
 */
@Component
class MarketListingPager {

    @PersistenceContext EntityManager entityManager

    static class Page {
        List<Listing> items
        /** Matching listings across all pages. */
        long total
    }

    /** The market's quick filters. Each rule is the one its button states;
     *  a null or false field filters nothing. */
    static class QuickFilters {
        /** Shown price below a fresh Steam price (auctions included). */
        boolean deals
        /** At least this many percent below a fresh Steam price; 0 = off. */
        int minDiscountPct
        /** Listed in the last 24 hours. */
        boolean newOnly
        /** Shown price at most this much: the viewer's balance. */
        BigDecimal budget
        /** Leave out this seller's listings: the viewer's own ("Hide mine"). */
        Long hideSellerId
        /** Not a filter: the front page's picks instead of a page (see showcase()). */
        boolean showcase

        boolean any() { deals || minDiscountPct > 0 || newOnly || budget != null || hideSellerId != null }
    }

    static final long NEW_FOR_MS = 24L * 60L * 60L * 1000L

    /** What a card shows: the current bid for a bid-on auction, else the price. */
    private static final String SHOWN_PRICE =
        "CASE WHEN l.listingType = 'AUCTION' AND l.currentBid IS NOT NULL THEN l.currentBid ELSE l.price END"

    /** ListingService.discountRatio: nothing for auctions, for items without
     *  a fresh Steam price, or for a price at or above it. */
    private static final String DISCOUNT = """
        CASE WHEN (l.listingType IS NULL OR l.listingType <> 'AUCTION')
                  AND i.steamUpdatedAt >= :freshSince
                  AND i.steamPrice > 0 AND l.price > 0 AND l.price < i.steamPrice
             THEN ROUND((i.steamPrice - l.price) / i.steamPrice, 6)
             ELSE 0 END"""

    private static final String TIE = 'l.price ASC, l.id ASC'

    private static final Map<String, String> ORDER = [
        price_asc  : "$SHOWN_PRICE ASC, l.id ASC".toString(),
        price_desc : "$SHOWN_PRICE DESC, l.id ASC".toString(),
        newest     : "l.listedAt DESC, $TIE".toString(),
        rarity     : "i.supply ASC, $TIE".toString(),
        ending_soon: "CASE WHEN l.listingType = 'AUCTION' AND l.expiresAt IS NOT NULL THEN l.expiresAt ELSE ${Long.MAX_VALUE}L END ASC, $TIE".toString(),
        discount   : "$DISCOUNT DESC, $TIE".toString(),
        popularity : "i.totalSold DESC, $TIE".toString(),
        views      : "i.viewCount DESC, $TIE".toString()
    ].asImmutable()

    /** @param search already escaped for LIKE (see ListingController.escapeLike) */
    @Transactional(readOnly = true)
    Page page(String sort, String category, String rarity,
              BigDecimal minPrice, BigDecimal maxPrice,
              String search, String listingType,
              Collection<Long> blockedSellerIds, int offset, int limit,
              QuickFilters quick = null) {
        def where = new StringBuilder("l.status = 'ACTIVE' AND (l.hidden IS NULL OR l.hidden = false)")
        Map<String, Object> params = [:]
        long now = System.currentTimeMillis()
        long freshSince = now - SteamPriceRules.STALE_AFTER_MS
        def words = SearchWords.parse(search)
        words.eachWithIndex { word, n ->
            where << " AND (LOWER(i.name) LIKE LOWER(CONCAT('%', :q$n, '%')) ESCAPE '\\'"
            params["q$n".toString()] = word.text
            if (word.category != null) {
                where << " OR i.category = :qc$n"
                params["qc$n".toString()] = word.category
            }
            where << ')'
        }
        if (category && category != 'All') { where << ' AND i.category = :category'; params.category = category }
        if (rarity && rarity != 'All')     { where << ' AND i.rarity = :rarity';     params.rarity = rarity }
        if (listingType in ['BUY_NOW', 'AUCTION']) {
            where << ' AND l.listingType = :listingType'
            params.listingType = listingType
        }
        if (minPrice != null) { where << " AND ($SHOWN_PRICE) >= :minPrice"; params.minPrice = minPrice }
        if (maxPrice != null) { where << " AND ($SHOWN_PRICE) <= :maxPrice"; params.maxPrice = maxPrice }
        if (blockedSellerIds) {
            where << ' AND (l.sellerUserId IS NULL OR l.sellerUserId NOT IN :blocked)'
            params.blocked = blockedSellerIds
        }
        boolean vsSteam = quick != null && (quick.deals || quick.minDiscountPct > 0)
        if (vsSteam) {
            where << ' AND i.steamUpdatedAt >= :freshSince AND i.steamPrice > 0'
            params.freshSince = freshSince
        }
        if (quick?.deals) where << " AND ($SHOWN_PRICE) < i.steamPrice"
        if (quick != null && quick.minDiscountPct > 0) {
            // price <= steam * (100 - pct)%, multiplied out so exactly 20% off counts as 20%.
            where << " AND ($SHOWN_PRICE) > 0 AND ($SHOWN_PRICE) * 100 <= i.steamPrice * :keepPct"
            params.keepPct = new BigDecimal(100 - quick.minDiscountPct)
        }
        if (quick?.newOnly) { where << ' AND l.listedAt >= :newSince'; params.newSince = now - NEW_FOR_MS }
        if (quick?.budget != null) { where << " AND ($SHOWN_PRICE) <= :budget"; params.budget = quick.budget }
        if (quick?.hideSellerId != null) {
            where << ' AND (l.sellerUserId IS NULL OR l.sellerUserId <> :hideSeller)'
            params.hideSeller = quick.hideSellerId
        }

        if (quick?.showcase) return showcase(where.toString(), params, limit)

        def select = entityManager.createQuery(
            "SELECT l FROM Listing l JOIN FETCH l.item i WHERE $where ORDER BY ${ORDER[sort] ?: TIE}".toString(),
            Listing)
        bind(select, params)
        if (sort == 'discount' && !vsSteam) select.setParameter('freshSince', freshSince)
        def items = select.setFirstResult(offset).setMaxResults(limit).resultList as List<Listing>

        // A short page that isn't past the end already says where the end is.
        long total
        if (items.size() < limit && (offset == 0 || !items.isEmpty())) {
            total = offset + items.size()
        } else {
            boolean usesItem = words || params.category || params.rarity || vsSteam
            def count = entityManager.createQuery(
                "SELECT COUNT(l) FROM Listing l ${usesItem ? 'JOIN l.item i ' : ''}WHERE $where".toString(), Long)
            bind(count, params)
            total = count.singleResult as long
        }
        new Page(items: items, total: total)
    }

    /** A sale older than this says little about today's price. */
    static final long SALES_FOR_MS = 90L * 24L * 60L * 60L * 1000L

    /**
     * The front page's picks: the dearest items, each by its cheapest copy
     * (Buy Now before auctions). It used to be the dearest listings, so one
     * $0.76 skin asked at $76 took the big picture. Items asking more than
     * twice their last known Steam price, or twice what they sold for here
     * when Steam has none, come last, behind items nothing is known about.
     *
     * One grouped read, then one row per pick: its cost follows the number of
     * items, not of listings.
     */
    private Page showcase(String where, Map<String, Object> params, int limit) {
        def grouped = entityManager.createQuery("""
            SELECT i.id, i.steamPrice, i.steamUpdatedAt, COUNT(l), MIN($SHOWN_PRICE),
                   MIN(CASE WHEN l.listingType = 'AUCTION' THEN NULL ELSE l.price END)
            FROM Listing l JOIN l.item i WHERE $where GROUP BY i.id, i.steamPrice, i.steamUpdatedAt""".toString(), Object[])
        bind(grouped, params)
        def rows = (grouped.resultList as List<Object[]>).collect { r ->
            BigDecimal steam = r[1] as BigDecimal
            [id: r[0] as Long, worth: r[2] != null && steam > 0G ? steam : null, copies: r[3] as long,
             fixed: r[5] != null, price: (r[5] ?: r[4]) as BigDecimal]
        }
        def unpriced = rows.findAll { it.worth == null }*.id
        if (unpriced) {
            Map<Long, BigDecimal> sold = [:]
            entityManager.createQuery(
                'SELECT h.item.id, AVG(h.price) FROM PriceHistory h WHERE h.item.id IN :ids AND h.volume > 0 AND h.recordedAt >= :since GROUP BY h.item.id', Object[])
                .setParameter('ids', unpriced)
                .setParameter('since', System.currentTimeMillis() - SALES_FOR_MS)
                .resultList.each { Object[] r -> sold[r[0] as Long] = r[1] as BigDecimal }
            rows.each { if (it.worth == null) it.worth = sold[it.id] }
        }
        def rank = { it.worth == null ? 1 : it.price <= it.worth * 2 ? 0 : 2 }
        def picks = rows.sort { x, y -> rank(x) <=> rank(y) ?: y.price <=> x.price ?: x.id <=> y.id }.take(limit)
        def items = picks.collectMany { pick ->
            def one = entityManager.createQuery(
                """SELECT l FROM Listing l JOIN FETCH l.item i WHERE $where AND i.id = :pick
                   ${pick.fixed ? "AND (l.listingType IS NULL OR l.listingType <> 'AUCTION')" : ''}
                   ORDER BY $SHOWN_PRICE ASC, l.id ASC""".toString(), Listing)
            bind(one, params)
            one.setParameter('pick', pick.id).setMaxResults(1).resultList as List<Listing>
        }
        new Page(items: items, total: (rows.sum { it.copies } ?: 0L) as long)
    }

    private static void bind(Query query, Map<String, Object> params) {
        params.each { name, value -> query.setParameter(name, value) }
    }
}

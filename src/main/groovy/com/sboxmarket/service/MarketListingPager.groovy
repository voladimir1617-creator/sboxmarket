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
              Collection<Long> blockedSellerIds, int offset, int limit) {
        def where = new StringBuilder("l.status = 'ACTIVE' AND (l.hidden IS NULL OR l.hidden = false)")
        Map<String, Object> params = [:]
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

        def select = entityManager.createQuery(
            "SELECT l FROM Listing l JOIN FETCH l.item i WHERE $where ORDER BY ${ORDER[sort] ?: TIE}".toString(),
            Listing)
        bind(select, params)
        if (sort == 'discount') {
            select.setParameter('freshSince', System.currentTimeMillis() - SteamPriceRules.STALE_AFTER_MS)
        }
        def items = select.setFirstResult(offset).setMaxResults(limit).resultList as List<Listing>

        // A short page that isn't past the end already says where the end is.
        long total
        if (items.size() < limit && (offset == 0 || !items.isEmpty())) {
            total = offset + items.size()
        } else {
            boolean usesItem = words || params.category || params.rarity
            def count = entityManager.createQuery(
                "SELECT COUNT(l) FROM Listing l ${usesItem ? 'JOIN l.item i ' : ''}WHERE $where".toString(), Long)
            bind(count, params)
            total = count.singleResult as long
        }
        new Page(items: items, total: total)
    }

    private static void bind(Query query, Map<String, Object> params) {
        params.each { name, value -> query.setParameter(name, value) }
    }
}

package com.sboxmarket.service

import com.sboxmarket.model.Listing
import com.sboxmarket.util.RankCache
import com.sboxmarket.util.SearchWords
import groovy.transform.CompileStatic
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
 * every sort here ends in the same price-then-id tie-break. A sort that
 * names a price is in price order, for a search too.
 *
 * The query text is built only from the fixed strings below; every value a
 * visitor sends is a bound parameter.
 */
@Component
class MarketListingPager {

    @PersistenceContext EntityManager entityManager

    static class Page {
        List<Listing> items
        /** Matching listings across all pages; -1 when it wasn't asked for. */
        long total
        /** byItem only: every matching listing, counted over all pages. */
        Counts counts
    }

    /** How many listings match, in all and by their item's category and rarity. */
    static class Counts {
        long listings
        Map<String, Long> categories = [:]
        Map<String, Long> rarities = [:]
    }

    private static class Ranking {
        List<Long> ids
        Counts counts
    }

    /** The market's quick filters. Each rule is the one its button states;
     *  a null or false field filters nothing. */
    static class QuickFilters {
        /** Shown price below a fresh Steam price (an auction once it has a bid). */
        boolean deals
        /** At least this many percent below, by the same rule; 0 = off. */
        int minDiscountPct
        /** Listed in the last 24 hours. */
        boolean newOnly
        /** Shown price at most this much: the viewer's balance. */
        BigDecimal budget
        /** Leave out this seller's listings: the viewer's own ("Hide mine"). */
        Long hideSellerId
        /** Only copies that go to the buyer's Steam account ("Goes to Steam"):
         *  a player's. One SkinBox sells itself stays on SkinBox. */
        boolean toSteam
        /** Not a filter: the front page's picks instead of a page (see showcase()). */
        boolean showcase
        /** Not a filter: one row per item, in the asked order (see byItem()). */
        boolean byItem

        boolean any() { deals || minDiscountPct > 0 || newOnly || budget != null || hideSellerId != null || toSteam }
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
              QuickFilters quick = null, boolean wantTotal = true) {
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
            if (word.rarity != null) {
                where << " OR i.rarity = :qr$n"
                params["qr$n".toString()] = word.rarity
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
            // A starting bid is not a price anyone can pay yet, so it is no
            // discount: a card shows none for it.
            where << " AND (l.listingType IS NULL OR l.listingType <> 'AUCTION' OR l.currentBid IS NOT NULL)"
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

        // "Has a seller", with a bound value: a query without one is taken for the
        // whole market by byItem and showcase, which remember its order.
        if (quick?.toSteam) { where << ' AND l.sellerUserId >= :anySeller'; params.anySeller = 0L }

        if (quick?.showcase) return showcase(where.toString(), params, limit)
        if (quick?.byItem) return byItem(ITEM_ORDER[sort] ? sort : 'price_asc', where.toString(), params, freshSince, offset, limit)

        boolean usesItem = words || params.category || params.rarity || vsSteam
        // The page is cut on ids alone and only its own rows are read in full:
        // sorting every matching listing with all its columns and its item's
        // cost Postgres two to three times as much. One statement, so a sale
        // between the two reads can't slip in.
        String order = ORDER[sort] ?: TIE
        String from = usesItem || order.contains('i.') ? 'Listing l JOIN l.item i' : 'Listing l'
        def select = entityManager.createQuery(
            """SELECT o FROM Listing o JOIN FETCH o.item oi WHERE o.id IN (
                 SELECT l.id FROM $from WHERE $where ORDER BY $order LIMIT :pageRows OFFSET :pageStart)
               ORDER BY ${order.replaceAll(/\bl\./, 'o.').replaceAll(/\bi\./, 'oi.')}""".toString(),
            Listing)
        bind(select, params)
        if (sort == 'discount' && !vsSteam) select.setParameter('freshSince', freshSince)
        def items = select.setParameter('pageRows', limit).setParameter('pageStart', offset).resultList as List<Listing>

        // A short page that isn't past the end already says where the end is.
        long total = -1
        if (items.size() < limit && (offset == 0 || !items.isEmpty())) {
            total = offset + items.size()
        } else if (wantTotal) {
            def count = entityManager.createQuery(
                "SELECT COUNT(l) FROM Listing l ${usesItem ? 'JOIN l.item i ' : ''}WHERE $where".toString(), Long)
            bind(count, params)
            total = count.singleResult as long
        }
        new Page(items: items, total: total)
    }

    /** Its auction's end; an item or a copy without one comes last. */
    private static final String ENDS =
        "CASE WHEN l.listingType = 'AUCTION' AND l.expiresAt IS NOT NULL THEN l.expiresAt ELSE ${Long.MAX_VALUE}L END".toString()

    private static final String CHEAPEST = "$SHOWN_PRICE ASC, l.id ASC".toString()

    /** For one row per item: what an item is placed by, which way, and the
     *  copy its card shows (the soonest auction, the newest listing, the
     *  best deal, else the cheapest). */
    private static final Map<String, Map> ITEM_ORDER = [
        price_asc  : [key: "MIN($SHOWN_PRICE)".toString(), down: false, copy: CHEAPEST],
        price_desc : [key: "MIN($SHOWN_PRICE)".toString(), down: true,  copy: CHEAPEST],
        newest     : [key: 'MAX(l.listedAt)', down: true, copy: "l.listedAt DESC, $TIE".toString()],
        rarity     : [key: 'MIN(i.supply)', down: false, copy: CHEAPEST],
        ending_soon: [key: "MIN($ENDS)".toString(), down: false, copy: "$ENDS ASC, $CHEAPEST".toString()],
        discount   : [key: "MAX($DISCOUNT)".toString(), down: true, copy: "$DISCOUNT DESC, $CHEAPEST".toString()],
        popularity : [key: 'MAX(i.totalSold)', down: true, copy: CHEAPEST],
        views      : [key: 'MAX(i.viewCount)', down: true, copy: CHEAPEST]
    ].asImmutable()

    /**
     * One row per item, the copy its card shows with the number of its copies.
     * The market shows one card per item: the 100 dearest listings could hold
     * an item's $50 copy and not its $5 one, and the 100 first listings of the
     * most traded item were a page of one card.
     *
     * One grouped read, then two for the rows of this page. `offset`, `limit`
     * and the total count items; the same read counts the listings by category
     * and rarity. A big market's opening order is remembered for
     * a few seconds; the prices, the copies and the rows are always read now.
     */
    private Page byItem(String sort, String where, Map<String, Object> params, long freshSince, int offset, int limit) {
        boolean opening = params.isEmpty() && sort == 'price_desc'
        if (sort == 'discount') params.freshSince = freshSince
        Ranking known = opening ? itemRanking.get('all') : null
        if (known != null) {
            def page = itemPage(sort, known, where, params, offset, limit)
            // An item that sold out in between left a gap: rank again.
            if (page.items.size() == known.ids.drop(offset).take(limit).size()) return page
        }
        def order = ITEM_ORDER[sort]
        def grouped = entityManager.createQuery(
            "SELECT i.id, $order.key, MIN($SHOWN_PRICE), COUNT(l), i.category, i.rarity FROM Listing l JOIN l.item i WHERE $where GROUP BY i.id, i.category, i.rarity".toString(), Object[])
        bind(grouped, params)
        int way = order.down ? -1 : 1
        def rows = grouped.resultList as List<Object[]>
        def counts = count(rows)
        def groups = rows
            .collect { r -> [id: r[0] as Long, key: r[1] as Comparable, floor: r[2] as BigDecimal, copies: r[3] as long] }
            .sort { x, y -> way * (x.key <=> y.key) ?: x.floor <=> y.floor ?: x.id <=> y.id }
        def ranked = new Ranking(ids: groups*.id, counts: counts)
        if (opening && counts.listings >= bigMarket) itemRanking.put('all', ranked)
        itemPage(sort, ranked, where, params, offset, limit)
    }

    /** Compiled statically: it runs over every item of the market on each read. */
    @CompileStatic
    private static Counts count(List<Object[]> rows) {
        def counts = new Counts()
        for (Object[] r : rows) {
            long copies = ((Number) r[3]).longValue()
            counts.listings += copies
            add(counts.categories, (String) r[4], copies)
            add(counts.rarities, (String) r[5], copies)
        }
        counts
    }

    @CompileStatic
    private static void add(Map<String, Long> to, String name, long copies) {
        if (name == null) return
        Long had = to.get(name)
        to.put(name, had == null ? copies : had.longValue() + copies)
    }

    /** The rows of one page of ranked items; dearest first follows this moment's prices. */
    private Page itemPage(String sort, Ranking ranked, String where, Map<String, Object> params, int offset, int limit) {
        def ids = ranked.ids.drop(offset).take(limit)
        def page = new Page(items: [], total: ranked.ids.size(), counts: ranked.counts)
        if (ids.isEmpty()) return page
        def picked = entityManager.createQuery("""
            SELECT i.id, (SELECT l.id FROM Listing l WHERE l.item.id = i.id AND $where ORDER BY ${ITEM_ORDER[sort].copy} LIMIT 1),
                   (SELECT COUNT(l) FROM Listing l WHERE l.item.id = i.id AND $where)
            FROM Item i WHERE i.id IN :ids""".toString(), Object[])
        bind(picked, params)
        Map<Long, Object[]> picks = (picked.setParameter('ids', ids).resultList as List<Object[]>)
            .findAll { it[1] != null }.collectEntries { [it[0] as Long, it] }
        if (picks.isEmpty()) return page
        Map<Long, Listing> rows = (entityManager.createQuery(
            'SELECT l FROM Listing l JOIN FETCH l.item i WHERE l.id IN :ids', Listing)
            .setParameter('ids', picks.values().collect { it[1] as Long }).resultList as List<Listing>).collectEntries { [it.item.id, it] }
        def items = ids.findResults { id ->
            def row = rows[id]
            if (row != null) row.copies = picks[id][2] as Integer
            row
        }
        if (sort == 'price_desc') {
            def shown = { Listing l -> l.listingType == 'AUCTION' && l.currentBid != null ? l.currentBid : l.price }
            items.sort { x, y -> shown(y) <=> shown(x) ?: x.item.id <=> y.item.id }
        }
        page.items = items
        page
    }

    /** Only a market this large is worth remembering an order for; in a small
     *  one the ranking is cheap and every new listing shows at once. */
    long bigMarket = 5_000L

    private boolean isBig(List<Map> groups) { ((groups.sum { it.copies as long } ?: 0L) as long) >= bigMarket }

    // Shorter than the 10 s a browser keeps these answers anyway.
    private final RankCache<Ranking> itemRanking = new RankCache<>(5_000L)
    private final RankCache<Map> showcasePicks = new RankCache<>(10_000L)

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
     * items, not of listings. A big market's picks are remembered for a few
     * seconds; the row of each is always read now.
     */
    private Page showcase(String where, Map<String, Object> params, int limit) {
        boolean everything = params.isEmpty()
        def known = everything ? showcasePicks.get('all') : null
        if (known != null) {
            def picks = (known.picks as List<Map>).take(limit)
            def items = showcaseRows(picks, where, params)
            if (items.size() == picks.size()) return new Page(items: items, total: known.total as long)
        }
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
        def picks = rows.sort { x, y -> rank(x) <=> rank(y) ?: y.price <=> x.price ?: x.id <=> y.id }
            .take(everything ? Math.max(limit, 100) : limit)
        long total = (rows.sum { it.copies } ?: 0L) as long
        if (everything && isBig(rows)) {
            showcasePicks.put('all', [total: total, picks: picks.collect { [id: it.id, fixed: it.fixed] }])
        }
        new Page(items: showcaseRows(picks.take(limit), where, params), total: total)
    }

    private List<Listing> showcaseRows(List<Map> picks, String where, Map<String, Object> params) {
        picks.collectMany { pick ->
            def one = entityManager.createQuery(
                """SELECT l FROM Listing l JOIN FETCH l.item i WHERE $where AND i.id = :pick
                   ${pick.fixed ? "AND (l.listingType IS NULL OR l.listingType <> 'AUCTION')" : ''}
                   ORDER BY $SHOWN_PRICE ASC, l.id ASC""".toString(), Listing)
            bind(one, params)
            one.setParameter('pick', pick.id).setMaxResults(1).resultList as List<Listing>
        } as List<Listing>
    }

    private static void bind(Query query, Map<String, Object> params) {
        params.each { name, value -> query.setParameter(name, value) }
    }
}

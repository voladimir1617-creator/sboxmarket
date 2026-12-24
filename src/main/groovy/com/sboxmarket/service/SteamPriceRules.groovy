package com.sboxmarket.service

import com.sboxmarket.model.SteamPricePoint

import java.math.RoundingMode

/**
 * What a Steam quote is worth. Pure functions, no I/O.
 *
 * THE REFERENCE PRICE is the lower of Steam's lowest ask and Steam's median
 * sale over the last 24 hours.
 *
 *   - An ask alone is not a value: on a thin market the only seller can ask
 *     anything ($2.87 asked, $0.80 actually paid, 3 sales). The median caps it.
 *   - The median alone can lag a falling market. A cheaper ask is a price
 *     anyone can pay on Steam right now, so it caps the median.
 *
 * Taking the lower one never overstates a "% below Steam" claim. When nothing
 * sold in 24 hours the last median seen within {@link #LAST_SALE_MAX_DAYS} days
 * stands in; with no sale to go on there is NO reference, only an ask.
 */
class SteamPriceRules {

    static final String PRICED     = 'PRICED'
    /** Someone is asking a price, but we have no Steam sale to back it. */
    static final String ASK_ONLY   = 'ASK_ONLY'
    static final String NOT_LISTED = 'NOT_LISTED'

    /** Past this age a quote is out of date and no comparison may use it. */
    static final long STALE_AFTER_MS = 12L * 60L * 60L * 1000L

    static final int LAST_SALE_MAX_DAYS = 30

    /** Fewer sales than this in 24h is a thin market: one odd sale moves the
     *  median, so the reference may at most double against the recent past. */
    static final int THIN_VOLUME = 5
    static final int THIN_HISTORY_DAYS = 14
    static final int THIN_HISTORY_MIN_POINTS = 3

    static boolean isStale(Long updatedAt, long now) {
        updatedAt == null || now - updatedAt > STALE_AFTER_MS
    }

    /**
     * @param past this item's earlier daily points, oldest first (may be empty)
     * @return the reference, or null when no sale backs one
     */
    static BigDecimal reference(BigDecimal lowest, BigDecimal median, Integer volume,
                                List<SteamPricePoint> past, long now) {
        long today = Math.floorDiv(now, SteamPricePoint.DAY_MS)
        BigDecimal sale = positive(median)
        if (sale == null) {
            sale = past?.findAll { positive(it.median) != null && it.utcDay >= today - LAST_SALE_MAX_DAYS }
                       ?.max { it.utcDay }?.median
        }
        if (sale == null) return null
        BigDecimal ask = positive(lowest)
        BigDecimal ref = ask == null ? sale : ask.min(sale)

        if ((volume ?: 0) < THIN_VOLUME) {
            def recent = (past ?: []).findAll {
                positive(it.reference) != null && it.utcDay < today && it.utcDay >= today - THIN_HISTORY_DAYS
            }*.reference.sort()
            if (recent.size() >= THIN_HISTORY_MIN_POINTS) {
                BigDecimal usual = recent[recent.size().intdiv(2)]
                ref = ref.min(usual * 2)
            }
        }
        ref.setScale(2, RoundingMode.HALF_UP)
    }

    /**
     * Whole-percent change against the Steam reference about 30 days ago
     * (the point nearest 30 days old, between 25 and 35). 0 when we were not
     * watching then: no change is claimed that we did not see.
     */
    static int change30d(BigDecimal reference, List<SteamPricePoint> past, long now) {
        if (positive(reference) == null) return 0
        long target = Math.floorDiv(now, SteamPricePoint.DAY_MS) - 30
        def base = (past ?: []).findAll { positive(it.reference) != null && Math.abs(it.utcDay - target) <= 5 }
                               .min { Math.abs(it.utcDay - target) }?.reference
        if (base == null) return 0
        def pct = ((reference - base) * 100).divide(base, 0, RoundingMode.HALF_UP)
        Math.max(-99, Math.min(99, pct.intValue()))
    }

    private static BigDecimal positive(BigDecimal v) { v != null && v > BigDecimal.ZERO ? v : null }
}

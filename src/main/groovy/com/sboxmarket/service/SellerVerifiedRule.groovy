package com.sboxmarket.service

import com.sboxmarket.repository.ReviewRepository
import com.sboxmarket.repository.TradeRepository
import groovy.transform.Immutable
import groovy.util.logging.Slf4j

/**
 * The one rule behind the ✓ Verified seller badge, used by every surface
 * that shows it: marketplace cards, the stall hero, the top-sellers rail,
 * seller search, the bulk /api/sellers/verified lookup and the seller's own
 * verification-progress card. Callers ask {@link #standings} and read
 * {@link Standing#isVerified}; none of them decides anything itself.
 *
 * A seller is verified with all of:
 *   - {@link #MIN_DELIVERED_TRADES}+ delivered trades as the seller,
 *   - to {@link #MIN_BUYERS}+ different buyers,
 *   - worth {@link #MIN_TOTAL_VALUE}+ together,
 *   - and no reviews yet, or a raw (unrounded) average of {@link #MIN_RATING}+
 *     in which each buyer counts once, however many reviews they left.
 *
 * The buyer and value floors exist because ten one-cent sales to a single
 * second account, each with a five-star review, used to earn the badge.
 *
 * "Delivered" means a Trade in state VERIFIED: the buyer confirmed receipt,
 * or the release timer ran out after the seller marked it sent. Cancelled and
 * refunded trades are never VERIFIED, and self-trades never count.
 */
@Slf4j
final class SellerVerifiedRule {

    static final long       MIN_DELIVERED_TRADES = 10L
    static final long       MIN_BUYERS           = 5L
    static final BigDecimal MIN_TOTAL_VALUE      = 50.00G
    static final double     MIN_RATING           = 4.0d

    private SellerVerifiedRule() {}

    /** What the rule knows about one seller. */
    @Immutable
    static class Standing {
        long       deliveredTrades
        long       buyers
        BigDecimal totalValue
        /** Reviews received, and their average with each buyer counted once (raw). */
        long       reviewCount
        Double     ratingAverage

        boolean isRatingOk() {
            reviewCount <= 0L || (ratingAverage != null && ratingAverage >= MIN_RATING)
        }
        boolean isVerified() { salesOk && ratingOk }
        boolean isSalesOk() {
            deliveredTrades >= MIN_DELIVERED_TRADES && buyers >= MIN_BUYERS && totalValue >= MIN_TOTAL_VALUE
        }
        long getTradesNeeded() { Math.max(0L, MIN_DELIVERED_TRADES - deliveredTrades) }
        long getBuyersNeeded() { Math.max(0L, MIN_BUYERS - buyers) }
        BigDecimal getValueNeeded() { (MIN_TOTAL_VALUE - totalValue).max(0.00G) }
    }

    static final Standing NONE = new Standing(0L, 0L, 0.00G, 0L, null)

    /** Standing of each seller, in two GROUP BY queries whatever the number
     *  of sellers. Sellers with no delivered trade and no review are absent;
     *  read missing as {@link #NONE}. */
    static Map<Long, Standing> standings(TradeRepository trades, ReviewRepository reviews,
                                         Collection<Long> sellerUserIds) {
        Map<Long, Standing> out = [:]
        def ids = (sellerUserIds ?: []).findAll { it != null }.unique(false) as List<Long>
        if (trades == null || ids.isEmpty()) return out
        Map<Long, Object[]> sales = [:]
        (trades.deliveredTotalsBySeller(ids) ?: []).each { Object[] r -> sales[r[0] as Long] = r }
        Map<Long, Object[]> ratings = [:]
        if (reviews != null) {
            try {
                (reviews.aggregateForUsers(ids) ?: []).each { Object[] r -> ratings[r[0] as Long] = r }
            } catch (Exception e) {
                log.warn("Rating lookup for the Verified rule failed: ${e.message}")
            }
        }
        (sales.keySet() + ratings.keySet()).each { Long id ->
            def s = sales[id]; def r = ratings[id]
            out[id] = new Standing(
                s ? (s[1] as Number).longValue() : 0L,
                s ? (s[2] as Number).longValue() : 0L,
                s ? (s[3] ?: 0.00G) as BigDecimal : 0.00G,
                r ? (r[1] as Number).longValue() : 0L,
                r?.getAt(2) == null ? null : (r[2] as Number).doubleValue())
        }
        out
    }

    static Standing standing(TradeRepository trades, ReviewRepository reviews, Long sellerUserId) {
        standings(trades, reviews, [sellerUserId])[sellerUserId] ?: NONE
    }
}

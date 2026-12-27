package com.sboxmarket.util

/**
 * Remembers a public figure (or a set of them) of a BIG seller, one whose
 * figure is worked out from {@link #MIN_ROWS}+ rows. Everybody else is always
 * worked out afresh, which is quick, so their new sale or review shows on the
 * next read.
 *
 * A big seller's figure is at most 30 seconds old: after {@link #TTL_MS} one
 * reader works it out again while the others keep the old one for at most as
 * long again (see {@link RankCache}).
 *
 * Only for figures shown to other people. Never for money, or for anything
 * that decides whether an action is allowed.
 */
class SellerFigureCache<T> {

    static final long MIN_ROWS = 1_000L
    static final long TTL_MS   = 15_000L
    /** Sellers remembered at once; past it all are forgotten and relearned. */
    static final int  MAX_KEYS = 500

    private final RankCache<T> known = new RankCache<>(TTL_MS)

    T get(Object key, long now = System.currentTimeMillis()) { known.get(key.toString(), now) }

    /** @param rows how many rows the figure was worked out from */
    void put(Object key, T value, long rows, long now = System.currentTimeMillis()) {
        if (rows < MIN_ROWS) return
        if (known.size() >= MAX_KEYS) known.clear()
        known.put(key.toString(), value, now)
    }
}

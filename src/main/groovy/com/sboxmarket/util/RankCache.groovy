package com.sboxmarket.util

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Remembers for a few seconds WHICH rows an expensive ranking picked: ids and
 * order. Never a row or a price: whoever uses it reads the rows again and
 * ranks afresh when one of them is no longer for sale.
 *
 * Keys come from a small fixed set, never from a visitor's input; a caller
 * with more of them bounds the number itself ({@link SellerFigureCache}).
 */
class RankCache<T> {

    private static class Entry<T> {
        T value
        long at
        final AtomicBoolean refreshing = new AtomicBoolean()
    }

    private final Map<String, Entry<T>> entries = new ConcurrentHashMap<>()
    private final long ttlMs

    RankCache(long ttlMs) { this.ttlMs = ttlMs }

    /** The remembered ranking, or null when the caller has to rank afresh and
     *  {@link #put} it. When it has just run out only one caller gets null; the
     *  others keep the old one meanwhile, for at most one more ttl. */
    T get(String key, long now = System.currentTimeMillis()) {
        def e = entries[key]
        if (e == null || now - e.at >= 2 * ttlMs) return null
        if (now - e.at < ttlMs) return e.value
        e.refreshing.compareAndSet(false, true) ? null : e.value
    }

    void put(String key, T value, long now = System.currentTimeMillis()) {
        entries[key] = new Entry<T>(value: value, at: now)
    }

    int size() { entries.size() }

    void clear() { entries.clear() }
}

package com.sboxmarket.service

import com.sboxmarket.event.AuctionBidPlacedEvent
import groovy.util.logging.Slf4j
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.event.TransactionPhase
import org.springframework.transaction.event.TransactionalEventListener
import org.springframework.web.servlet.mvc.method.annotation.SseEmitter

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Per-listing SSE fan-out for auction bid updates.
 *
 * Subscribers call {@link #subscribe(Long)} from AuctionStreamController.
 * BidService publishes AuctionBidPlacedEvent via ApplicationEventPublisher;
 * Spring's transactional event listener forwards it to {@link #onBid} in
 * the AFTER_COMMIT phase so clients never see a bid that later rolled
 * back. A scheduled heartbeat keeps the connection alive through idle
 * proxies (nginx default is 60s).
 *
 * Capacity — each listing caps at MAX_PER_LISTING concurrent subscribers
 * so a popular auction can't exhaust process memory. Over cap, new
 * subscriptions complete immediately; clients will fall back to polling.
 *
 * Each visitor also has a share of those places, so one visitor cannot take
 * them all. Past it the visitor's OLDEST stream is closed, not the new one
 * refused: after a few quick reloads the oldest are pages already left, whose
 * lost connection the server only notices at the next heartbeat. The closed
 * stream is sent `replaced` first, which tells the page to poll instead of
 * reconnecting and pushing out the next one.
 */
@Service
@Slf4j
class AuctionEventBus {

    private static final int MAX_PER_LISTING = 200
    /** Open streams one signed-in account keeps per auction. */
    static final int MAX_PER_USER = 6
    /** The same for an address nobody signed in from. Higher, because a
     *  household, campus or phone network shares one. */
    static final int MAX_PER_ADDRESS = 20

    /** A stream that remembers whose it is. */
    private static class VisitorEmitter extends SseEmitter {
        final String visitor
        VisitorEmitter(long timeout, String visitor) { super(timeout); this.visitor = visitor }
    }

    /** Who a stream counts against. An IPv6 visitor is given a whole /64 and
     *  can change address at will, so that network is one visitor. */
    static String visitorKey(Long userId, String ip) {
        if (userId != null) return 'u:' + userId
        String addr = (ip ?: '').take(64)
        // Only a literal reaches getByName, so it never asks DNS.
        if (addr.contains(':') && addr ==~ /[0-9a-fA-F:.]+/) {
            try {
                byte[] b = InetAddress.getByName(addr).address
                if (b.length == 16) return 'ip6:' + b[0..7].collect { String.format('%02x', it) }.join('')
            } catch (Exception ignored) { /* not an address: use it as sent */ }
        }
        'ip:' + addr
    }
    /**
     * Wall-clock cap on a single SSE connection. A non-zero timeout is a
     * load-bearing leak guard: when a TCP socket half-closes silently
     * (mobile network drop, NAT rebalance, proxy idle reap) neither
     * onCompletion nor onError fires on the server side, so an "alive"
     * emitter can sit in the per-listing list indefinitely. Spring fires
     * onTimeout when the wall-clock elapses, which triggers our `remove`
     * runnable and prevents zombie accumulation. Clients re-open the
     * stream transparently via EventSource's auto-reconnect.
     */
    private static final long EMITTER_TIMEOUT_MS = 10L * 60_000L  // 10 minutes

    /** Equality probe for {@code ConcurrentHashMap.remove(key, value)} — a
     *  CopyOnWriteArrayList's equals() is list-content equality, so passing
     *  an empty list evicts the mapping iff it is currently empty. Used
     *  ONLY as a probe; never stored in {@link #subs} or added to. */
    private static final List<SseEmitter> EMPTY_LIST = new CopyOnWriteArrayList<>()

    private final Map<Long, CopyOnWriteArrayList<SseEmitter>> subs = new ConcurrentHashMap<>()

    /**
     * Register a new SSE subscriber for a listing. The returned emitter
     * self-cleans on completion, timeout, or error. Caller (controller)
     * returns it directly to Spring MVC. `visitor` is a {@link #visitorKey};
     * null has no share limit.
     */
    SseEmitter subscribe(Long listingId, String visitor = null) {
        def emitter = new VisitorEmitter(EMITTER_TIMEOUT_MS, visitor)
        // computeIfAbsent + a re-check after add: a concurrently-reaped
        // listing list could be evicted from `subs` between our lookup and
        // our add, which would orphan this emitter (no bids, no heartbeat,
        // no cleanup). Loop until the list we added to is the one still
        // mapped — the window is tiny and contention here is low.
        CopyOnWriteArrayList<SseEmitter> list
        while (true) {
            list = subs.computeIfAbsent(listingId, { k -> new CopyOnWriteArrayList<SseEmitter>() })
            if (list.size() >= MAX_PER_LISTING) {
                log.warn("AuctionEventBus subscribe cap hit for listing ${listingId} (${list.size()}/${MAX_PER_LISTING})")
                // At cap the list is full (never empty), so it stays mapped
                // and keeps serving its existing subscribers — nothing to
                // clean up here; this emitter is just completed immediately.
                try { emitter.complete() } catch (Exception ignored) {}
                return emitter
            }
            list.add(emitter)
            // Null-safe identity compare: if heartbeat()'s empty-list
            // pruner evicted `list` between our computeIfAbsent and our
            // add, subs.get returns null and Groovy's null.is(list)
            // NPEs out of subscribe(), bubbling a 500 to the SSE client
            // AND leaking `emitter` (no onCompletion/onError ever
            // fires — only the 10-minute wall-clock cap reaps it).
            // Pull the current mapping once and compare via ==/`is` on
            // a non-null path.
            def current = subs.get(listingId)
            if (current != null && current.is(list)) break
            // Lost a race with a reaper that evicted `list`; undo and retry.
            list.remove(emitter)
        }
        if (visitor != null) closeOldestOver(list, visitor)
        // Evict the per-listing list from the map once it goes empty so a
        // process that serves many distinct auctions over its lifetime does
        // not accumulate an unbounded set of empty CopyOnWriteArrayLists.
        // `subs.remove(key, value)` only evicts when the mapping is still
        // this exact (empty) list, so it cannot drop a list another thread
        // has since repopulated.
        final CopyOnWriteArrayList<SseEmitter> bound = list
        Runnable remove = {
            bound.remove(emitter)
            if (bound.isEmpty()) subs.remove(listingId, EMPTY_LIST)
        }
        emitter.onCompletion(remove)
        // The time limit is ours and the browser reconnects, so end the answer
        // normally. Left open, Spring raised a timeout error for every viewer
        // who stayed ten minutes.
        emitter.onTimeout({ remove.run(); emitter.complete() })
        emitter.onError({ Throwable t -> remove.run() })
        try {
            // Send a hello so the client knows the stream is open; lets
            // EventSource's onopen fire without waiting for the first bid.
            emitter.send(SseEmitter.event()
                .name('hello')
                .data([listingId: listingId, now: System.currentTimeMillis()]))
        } catch (Exception ignored) {
            remove.run()
        }
        emitter
    }

    /** Runs after the new stream is in the list, so of several opened at once
     *  the last one counts them all and the share holds without a lock. */
    private static void closeOldestOver(CopyOnWriteArrayList<SseEmitter> list, String visitor) {
        int share = visitor.startsWith('u:') ? MAX_PER_USER : MAX_PER_ADDRESS
        def mine = list.findAll { it instanceof VisitorEmitter && ((VisitorEmitter) it).visitor == visitor }
        for (em in mine.take(Math.max(0, mine.size() - share))) {
            if (!list.remove(em)) continue
            try {
                // Browsers drop an event whose data is empty.
                em.send(SseEmitter.event().name('replaced').data('poll'))
                em.complete()
            } catch (Exception ignored) { /* that page is already gone */ }
        }
    }

    /**
     * Fan an AuctionBidPlacedEvent out to every subscriber of its listing.
     * Runs in AFTER_COMMIT so we never leak an un-committed bid to clients.
     */
    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    void onBid(AuctionBidPlacedEvent ev) {
        def list = subs.get(ev.listingId)
        if (list == null || list.isEmpty()) return
        // NOTE: the public SSE payload deliberately omits currentBidderId
        // and currentBidderName.
        // The stream is fanned out to every subscriber including anonymous
        // viewers, so it must not say who the top bidder is — that would
        // bypass the redaction BidService.historyFor applies to third
        // parties. Clients read the viewer's own top-bidder state from the
        // bid history, which is computed per-viewer.
        Map payload = [
            listingId        : ev.listingId,
            kind             : ev.kind,
            currentBid       : ev.currentBid?.toPlainString(),
            bidCount         : ev.bidCount,
            expiresAt        : ev.expiresAt,
            status           : ev.status,
            now              : ev.now
        ]
        def event = SseEmitter.event().name('bid').data(payload)
        def dead = [] as List<SseEmitter>
        for (em in list) {
            try {
                em.send(event)
            } catch (Exception ignored) {
                dead.add(em)
            }
        }
        if (!dead.isEmpty()) list.removeAll(dead)
    }

    /**
     * Periodic heartbeat — keeps idle proxies from timing out long-lived
     * SSE connections. Clients ignore `heartbeat` events; their presence
     * is enough to reset proxy idle timers.
     */
    @Scheduled(fixedDelay = 20_000L)
    void heartbeat() {
        long now = System.currentTimeMillis()
        def event = SseEmitter.event().name('heartbeat').data(now)
        subs.each { listingId, list ->
            def dead = [] as List<SseEmitter>
            for (em in list) {
                try { em.send(event) }
                catch (Exception ignored) { dead.add(em) }
            }
            if (!dead.isEmpty()) list.removeAll(dead)
            // Backstop for the per-emitter cleanup: drop any list that has
            // gone empty so `subs` cannot accumulate stale entries even if
            // an onCompletion/onError callback was never fired. Atomic —
            // only evicts while the mapping is still this empty list.
            if (list.isEmpty()) subs.remove(listingId, EMPTY_LIST)
        }
    }

    /** Test / debug hook — active subscriber count for a listing. */
    int subscriberCount(Long listingId) {
        subs.get(listingId)?.size() ?: 0
    }
}

package com.sboxmarket.service

import com.sboxmarket.model.Notification
import com.sboxmarket.repository.NotificationRepository
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.data.domain.PageRequest
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.annotation.Transactional
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * Persists user-facing notifications. Every non-trivial business event in the
 * system (sale, purchase, bid, offer, buy-order fill, deposit, withdrawal) calls
 * into this service so the bell in the top-nav and the Notifications tab in the
 * profile stay in sync with reality.
 */
@Service
@Slf4j
class NotificationService {

    @Autowired NotificationRepository notificationRepository

    /** Optional so unit tests that build the service with `new
     *  NotificationService(...)` (no Spring context) still work — in that
     *  case there is never an active transaction and the deferred work
     *  runs immediately anyway. */
    @Autowired(required = false) PlatformTransactionManager transactionManager

    /** Optional so unit tests with `new NotificationService(...)` keep
     *  building. When present we use it to drop banned recipients from
     *  multi-target fan-outs (PRICE_DROPPED to cart-holders,
     *  CART_ITEM_SOLD to other cart-holders, AUCTION_ENDING to
     *  watchers/bidders). Banned users can't act on the ping — banGuard
     *  rejects every re-shop attempt — so the bell entry is dead-end
     *  noise. PurchaseService.buy got the inline version of this filter
     *  in batch 316; this lifts it to a shared helper so the 4 sister
     *  fan-outs (ListingController price edit, ListingService.bulkAdjust,
     *  OfferService.notifyOfferHoldersOfPriceDrop, AdminService.buy +
     *  AUCTION_ENDING in BidService) share one implementation. */
    @Autowired(required = false) com.sboxmarket.repository.SteamUserRepository steamUserRepository

    @Autowired(required = false) OwedWork owedWork

    /** The steps of a trade: money or a deadline hangs on hearing of them, so
     *  their bells are written down with the step and survive a hard stop. */
    private static final Set<String> OWED_KINDS = ['TRADE_OPENED', 'TRADE_REQUESTED', 'TRADE_ACCEPTED', 'TRADE_SENT',
                                                   'TRADE_VERIFIED', 'TRADE_CANCELLED', 'TRADE_DISPUTED'] as Set

    /**
     * Drop banned recipients from a fan-out list. Safe defaults: if the
     * repo isn't wired, or the lookup fails, return the input list
     * unchanged — matches the prior behaviour at every call site.
     *
     * Bulk single-query lookup (`findAllById`) so the fan-out stays O(1)
     * round-trips instead of O(N).
     */
    List<Long> filterActiveRecipients(Collection<Long> userIds) {
        if (userIds == null || userIds.isEmpty()) return [] as List<Long>
        List<Long> list = userIds.findAll { it != null } as List<Long>
        if (list.isEmpty()) return list
        if (steamUserRepository == null) return list
        try {
            def users = steamUserRepository.findAllById(list)
            if (users == null) return list
            Set<Long> bannedIds = users
                .findAll { Boolean.TRUE.equals(it.banned) }
                .collect { it.id } as Set<Long>
            if (bannedIds.isEmpty()) return list
            return list.findAll { !bannedIds.contains(it) } as List<Long>
        } catch (Exception e) {
            log.warn("filterActiveRecipients lookup failed (n=${list.size()}): ${e.message}")
            return list
        }
    }

    /**
     * Run {@code work} after the caller's transaction commits — or
     * immediately when there is no active transaction (e.g. a unit test
     * with no Spring proxy, or a non-transactional caller).
     *
     * The bell push is a best-effort side-effect: every one of the ~40
     * call sites wraps it expecting "a notification hiccup must NEVER
     * fail the parent purchase/trade/offer". With a plain @Transactional
     * the save() joined the caller's transaction, so a failing
     * repository.save() marked the SHARED transaction rollback-only — the
     * swallowing try/catch let the caller "succeed", then its commit blew
     * up with UnexpectedRollbackException and the real operation was
     * rolled back.
     *
     * Deferring to afterCommit means the deferred write runs AFTER the
     * parent has already durably committed: it can no longer poison the
     * parent, and because the parent's row locks are released post-commit
     * it doesn't extend the lock-hold window either.
     *
     * The deferred write runs in a FRESH REQUIRES_NEW transaction. This is
     * load-bearing: inside an afterCommit callback the original
     * transaction is already committed with "no commit following" — a
     * plain REQUIRED save() would join that spent transaction and never
     * actually commit its INSERT. A new transaction gives the deferred
     * write its own commit. This is safe (unlike REQUIRES_NEW on the
     * service method itself, the rejected prior fix): post-commit the
     * caller holds no row locks, so the new transaction extends no lock
     * window.
     */
    private void deferOrRun(Closure work) {
        if (transactionManager != null && TransactionSynchronizationManager.isSynchronizationActive()) {
            com.sboxmarket.config.AfterCommitWork.queueWrite(transactionManager, work, true)
        } else {
            work()
        }
    }

    /**
     * One action, one bell per recipient. A purchase, offer acceptance,
     * buy-order fill or auction close runs through PurchaseService.buy and
     * TradeService.open, which each ring their own bell, and the calling
     * service then rang a third ("Offer accepted", "Buy order auto-filled",
     * "You won", "Auction sold"). The buyer got 2-3 bells for one purchase.
     *
     * The caller now hands its wording in here around the inner call; the
     * inner trade / purchase bell (the one carrying the trade id and the
     * amount) takes the caller's title and puts the caller's lead sentence
     * in front of its own body. Each map is marked `used` once claimed, so
     * the caller still rings its own bell when no inner bell went out.
     *
     * Static + ThreadLocal so it also works when the service is a Spock
     * Mock in unit specs (the closure still runs; nothing is claimed).
     */
    private static final ThreadLocal<Map<Long, Map>> ACTION_BELLS = new ThreadLocal<>()

    static <T> T withActionBells(Map<Long, Map> bells, Closure<T> work) {
        def prev = ACTION_BELLS.get()
        Map<Long, Map> merged = new HashMap<Long, Map>(prev ?: [:])
        bells?.each { Long uid, Map bell -> if (uid != null && bell != null) merged.put(uid, bell) }
        ACTION_BELLS.set(merged)
        try {
            return work()
        } finally {
            if (prev == null) ACTION_BELLS.remove() else ACTION_BELLS.set(prev)
        }
    }

    /** The caller's wording for this recipient's bell, or null. One-shot.
     *  `price` is what was really charged: a `lead` given as a closure is
     *  worded from it. */
    static boolean actionHasOwnEmail(Long userId) {
        ACTION_BELLS.get()?.get(userId)?.ownEmail == true
    }

    /** The caller finds out by itself when a commit gave no answer, and rings
     *  the bells that were dropped with it. */
    static boolean actionRingsAgain(Long userId) {
        ACTION_BELLS.get()?.get(userId)?.ringsAgain == true
    }

    /** A sentence the caller wants in this recipient's email too, or null. */
    static String actionMailNote(Long userId) {
        ACTION_BELLS.get()?.get(userId)?.mailNote as String
    }

    static Map claimActionBell(Long userId, BigDecimal price = null) {
        if (userId == null) return null
        def bell = ACTION_BELLS.get()?.get(userId)
        if (bell == null || bell.used) return null
        bell.used = true
        if (bell.lead instanceof Closure) bell.lead = (bell.lead as Closure).call(price)
        bell
    }

    static String joinActionBody(Map bell, String body) {
        String lead = bell?.lead as String
        if (!lead) return body
        if (!body) return lead
        (lead ==~ /.*[.!?]$/ ? "${lead} ${body}" : "${lead} · ${body}").toString()
    }

    Notification push(Long userId, String kind, String title, String body = null, Long refId = null, String path = null) {
        if (userId == null) return null
        def n = new Notification(
            userId: userId,
            kind:   kind,
            // Truncate to the column caps (Notification.title VARCHAR(200),
            // body VARCHAR(500)). An over-length title/body — e.g. a long
            // interpolated item name or a verbose fraud summary — would
            // otherwise throw a DataException at save() time. The deferral
            // below means such a failure can no longer poison the parent
            // transaction, but truncating still avoids losing the row.
            // (2026-05-20)
            title:  TextSanitizer.cap(title, 200),
            body:   TextSanitizer.cap(body, 500),
            refId:  refId,
            path:   path
        )
        def owed = kind in OWED_KINDS ? owedWork?.owe('bell', refId,
            [user: userId, about: kind, title: n.title, body: n.body, ref: refId, path: path]) : null
        // Defer the save until after the caller's transaction commits, so a
        // failing save() can't mark the caller's transaction rollback-only.
        if (kind in QUIET_KINDS && refId != null) {
            ringUnlessRepeated(n)
            return n
        }
        // The post-commit trim bounds per-user growth (the retention sweep
        // only removes READ rows >180d and never caps UNREAD, so an attacker
        // who can trigger notifications to a victim could grow the table
        // without limit).
        deferOrRun {
            if (owed != null && !owedWork.mine(owed)) return
            notificationRepository.save(n)
            trimToCapForUser(userId)
        }
        n
    }

    /** Kinds one person can cause again and again for another at no cost. Money,
     *  trades, disputes and security are never in here: each of those rings. */
    static final Set<String> QUIET_KINDS = ['REVIEW_UPDATED', 'REVIEW_REPLIED', 'REVIEW_RECEIVED', 'REVIEW_DELETED',
                                            'OFFER_RECEIVED', 'OFFER_REJECTED', 'PRICE_DROPPED', 'SUPPORT_REPLY',
                                            'BUY_ORDER_NO_FUNDS'] as Set

    static final long REPEAT_WINDOW_MS = 60L * 60L * 1000L

    /** Tickets of one person that may ring within the window while staff have
     *  answered none of them. The rest wait in the queue without a bell. */
    static final int TICKETS_THAT_RING = 3

    private static final PageRequest LAST_ONE = PageRequest.of(0, 1)

    /**
     * Rings, unless the same person caused the same kind of notice about the
     * same thing within the hour: then the notice already there takes the new
     * words, and stays read or unread as it was (an offer becomes unread again).
     *
     * It looks at what is saved, after the caller's commit, so a bell lost to a
     * crash silences nothing. The recipient's row is held while it looks and
     * writes, so of two at once the second finds the first. If looking fails
     * the bell rings: one too many is better than one missing.
     */
    private void ringUnlessRepeated(Notification n) {
        Closure ring = {
            notificationRepository.save(n)
            trimToCapForUser(n.userId)
        }
        Closure look = {
            steamUserRepository?.findByIdForUpdate(n.userId)
            def last = repeatOf(n)
            if (last == null) ring()
            else if (n.kind == 'SUPPORT_REPLY' && isUrgent(n.refId)) {
                // Never silent, and never one more line: unless this very ticket
                // still stands unread, the line there comes back with these words.
                if (last.read || last.refId != n.refId) {
                    notificationRepository.reword(last.id, n.title, n.body, n.refId, n.path)
                    notificationRepository.moveUp(last.id, n.createdAt)
                    notificationRepository.markUnread(last.id)
                }
            }
            // A new ticket's subject says more to staff than the last reply.
            // The order named first is still the one that was passed over.
            else if (!(n.kind in ['SUPPORT_REPLY', 'BUY_ORDER_NO_FUNDS'])) {
                notificationRepository.reword(last.id, n.title, n.body, n.refId, n.path)
                // An offer and its withdrawal are two notices: the later one has
                // to stand on top, and a raise is news to who read the first offer.
                if (n.kind in ['OFFER_RECEIVED', 'OFFER_REJECTED']) notificationRepository.moveUp(last.id, n.createdAt)
                if (n.kind == 'OFFER_RECEIVED') notificationRepository.markUnread(last.id)
            }
        }
        lookThenRing(n, look, ring)
    }

    /**
     * One notice for a whole batch: twenty listings deposited together are one
     * thing to the seller. The first rings with `title` and `body`; the next
     * ones, while it is unread and within the hour, only change it to
     * `manyTitle` (its %d becomes the count) and `manyBody`. It keeps its place
     * in the list, so it never pushes a sale down. Once read, the next one rings.
     *
     * `body` says which step it is, date included, so it must not name the item,
     * and `manyBody` must differ from it. `manyTitle` must hold no other number
     * before the %d.
     */
    void safePushBatched(Long userId, String kind, String title, String body, String manyTitle, String manyBody,
                         Long refId = null, String path = null) {
        if (userId == null) return
        try {
            def n = new Notification(userId: userId, kind: kind, title: TextSanitizer.cap(title, 200),
                body: TextSanitizer.cap(body, 500), refId: refId, path: path)
            String many = TextSanitizer.cap(manyBody, 500)
            Closure ring = {
                notificationRepository.save(n)
                trimToCapForUser(userId)
            }
            Closure look = {
                steamUserRepository?.findByIdForUpdate(userId)
                def last = first(notificationRepository.findUnreadSaying(userId, kind, [n.body, many],
                    System.currentTimeMillis() - REPEAT_WINDOW_MS, LAST_ONE))
                // The same item again is a new event, not one more of a batch.
                if (last == null || (last.body == n.body && last.refId == refId)) {
                    ring()
                    return
                }
                int before = last.body == many ? ((last.title =~ /\d+/).with { it.find() ? it.group() as Integer : 1 }) : 1
                notificationRepository.reword(last.id, manyTitle.replace('%d', "${before + 1}"), many, last.refId, path)
            }
            lookThenRing(n, look, ring)
        } catch (Exception e) {
            log.warn("Batched notification failed for user ${userId} kind=${kind}: ${e.message}")
        }
    }

    /** Runs `look` after the caller's commit, in a transaction of its own; if it
     *  fails the bell rings. */
    private void lookThenRing(Notification n, Closure look, Closure ring) {
        if (transactionManager == null) {
            look()
            return
        }
        Runnable work = {
            try {
                inOwnTx(look)
            } catch (Exception e) {
                log.warn("Repeat check failed for user ${n.userId} kind=${n.kind}, ringing: ${e.message}")
                n.id = null
                try { inOwnTx(ring) } catch (Exception again) { log.warn("Bell failed for user ${n.userId}: ${again.message}") }
            }
        } as Runnable
        if (TransactionSynchronizationManager.isSynchronizationActive()) {
            com.sboxmarket.config.AfterCommitWork.queue(transactionManager, work, true)
        } else {
            work.run()
        }
    }

    private void inOwnTx(Closure work) {
        def tt = new TransactionTemplate(transactionManager)
        tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        tt.executeWithoutResult { work() }
    }

    /** The recent notice that `n` would only repeat, or null when it must ring. */
    private Notification repeatOf(Notification n) {
        long since = System.currentTimeMillis() - REPEAT_WINDOW_MS
        switch (n.kind) {
            case 'REVIEW_UPDATED':
            case 'REVIEW_REPLIED':
                return first(notificationRepository.findRecentAbout(n.userId, n.kind, n.refId, n.title, true, since, LAST_ONE))
            case 'PRICE_DROPPED':
                // The title too: "your offer now meets the price" is other news
                // than a cheaper item in the cart.
                return first(notificationRepository.findRecentAbout(n.userId, n.kind, n.refId, n.title, false, since, LAST_ONE))
            case 'BUY_ORDER_NO_FUNDS':
                // One a day for all of a buyer's orders: the page it opens marks each.
                return first(notificationRepository.findRecentOfKind(n.userId, n.kind,
                    System.currentTimeMillis() - NO_FUNDS_WINDOW_MS, LAST_ONE))
            case 'REVIEW_RECEIVED':
            case 'REVIEW_DELETED':
                return first(notificationRepository.findRecentAboutGoneReview(n.userId, n.kind, n.title, n.body, since, LAST_ONE))
            case 'OFFER_RECEIVED':
            case 'OFFER_REJECTED':
                // Only what a buyer does to a seller, which links to /offers. A
                // seller's answer and an offer about to lapse always ring.
                if (n.path != '/offers') return null
                return first(notificationRepository.findRecentAboutOffer(n.userId, n.kind, n.path, n.refId, since, LAST_ONE))
            case 'SUPPORT_REPLY':
                // Staff only: an answer to the customer always rings.
                if (n.path == null || n.path.startsWith('/support')) return null
                def open = notificationRepository.findUnansweredTicketNotices(n.userId, n.refId,
                    SupportService.AUTO_REPLY_NAME, since, PageRequest.of(0, 50)) ?: []
                def own = open.find { it.refId == n.refId }
                if (own != null || open.isEmpty()) return own
                // Refund and account tickets have an allowance of their own, so
                // three questions don't silence "my account was hacked".
                if (isUrgent(n.refId)) {
                    def ids = notificationRepository.urgentTickets(open*.refId.unique()) ?: []
                    open = open.findAll { it.refId in ids }
                }
                return open*.refId.unique().size() >= TICKETS_THAT_RING ? open.first() : null
        }
        null
    }

    private boolean isUrgent(Long ticketId) {
        ticketId != null && !(notificationRepository.urgentTickets([ticketId]) ?: []).isEmpty()
    }

    /** Whether this was already said about `refId` since `since`. */
    boolean saidSince(Long userId, String kind, Long refId, Long since) {
        notificationRepository.countRecentByKindAndRef(userId, kind, refId, since ?: 0L) > 0L
    }

    /** One a day for all of a buyer's orders. */
    static final long NO_FUNDS_WINDOW_MS = 24L * REPEAT_WINDOW_MS

    /** Those of `userIds` who had such a notice within its window already. */
    Set<Long> toldOfNoFunds(Collection<Long> userIds) {
        if (!userIds) return [] as Set
        (notificationRepository.usersToldSince(userIds, 'BUY_ORDER_NO_FUNDS',
            System.currentTimeMillis() - NO_FUNDS_WINDOW_MS) ?: []) as Set<Long>
    }

    private static Notification first(List<Notification> found) { found ? found.first() : null }

    /** A bell from its note, in the transaction that takes the note away. */
    void ringOwed(Map w) {
        notificationRepository.save(new Notification(userId: w.user as Long, kind: w.about as String,
            title: w.title as String, body: w.body as String, refId: w.ref as Long, path: w.path as String))
        trimToCapForUser(w.user as Long)
    }

    /** Hard cap on notifications retained per user. The bell renders at most
     *  100 (listFor), so 500 is generous history headroom while bounding the
     *  table on heavy / attacked accounts. Static (not @Value) so unit specs
     *  that build the service without a Spring context never see a 0 cap that
     *  would make PageRequest.of(0, 0) throw. */
    static final int MAX_NOTIFICATIONS_PER_USER = 500

    /** Unread notices of these kinds make room before any other unread one. A
     *  kind that is not listed counts as important, so a new one is safe. */
    static final Set<String> ORDINARY_KINDS = (QUIET_KINDS + [
        'OFFER_COUNTERED', 'REVIEW_REMINDER', 'TRADE_MESSAGE',
        'WATCHLIST_PRICE_DROP', 'LISTING_MATCH', 'NEW_LISTING_FROM_SELLER', 'SELLER_FOLLOWED', 'CART_ITEM_SOLD',
        'BUY_ORDER_ON_YOUR_ITEM', 'LISTING_UNDERCUT', 'AUCTION_OUTBID', 'AUCTION_LEADING', 'AUCTION_ENDING',
        'TICKET_CLOSED', 'TICKET_AUTO_RESOLVED', 'REPORT_REVIEWED', 'REPORT_ACTIONED',
        'LOADOUT_DELETED', 'STEAM_INVENTORY', 'WELCOME', 'TRADE_DEPOSIT']) as Set

    /** Most rows one push removes. Only an account from before the cap has more. */
    private static final int TRIM_BATCH = 500

    /** Trim a user's notifications back to MAX_NOTIFICATIONS_PER_USER after a
     *  push: read and ordinary ones first, oldest first, and an unread notice
     *  about money, a trade or the account only when nothing else is left.
     *  Under the cap it costs one indexed COUNT; at the cap, usually one id read
     *  and one delete by id. Best-effort: never throws into the push. */
    private void trimToCapForUser(Long userId) {
        if (userId == null) return
        try {
            long over = notificationRepository.countByUser(userId) - MAX_NOTIFICATIONS_PER_USER
            if (over <= 0) return
            int want = (int) Math.min(over, (long) TRIM_BATCH)
            List<Long> ids = notificationRepository.findSpareIds(userId, ORDINARY_KINDS, PageRequest.of(0, want)) ?: []
            if (ids.size() < want) {
                // Everything spare is in `ids`, so what is new here is important.
                def oldest = notificationRepository.findOldestIds(userId, PageRequest.of(0, want)) ?: []
                ids = ids + (oldest - ids).take(want - ids.size())
            }
            if (ids.isEmpty()) return
            notificationRepository.deleteAllByIdInBatch(ids)
            log.debug("Trimmed {} over-cap notifications for user {}", ids.size(), userId)
        } catch (Exception e) {
            log.warn("Notification trim failed for user ${userId}: ${e.message}")
        }
    }

    /**
     * DRY helper (batch 625): swallow + log any exception thrown by
     * `push`. Replaces the 40+ repeated `try { push(...) } catch
     * (Exception e) { log.warn("X push failed for user ${uid}") }`
     * blocks across the service layer. Call sites now write one-liner
     * `safePush(uid, kind, title, body, refId, path)` and forget about
     * the try/catch entirely. Non-transactional so the wrapping
     * transaction's success/failure is decoupled from the notification
     * side-effect — matches the intent of every existing try/catch
     * (don't fail the parent op because of a bell-push hiccup).
     *
     * Returns the saved notification, or null if the push failed.
     */
    Notification safePush(Long userId, String kind, String title, String body = null, Long refId = null, String path = null) {
        if (userId == null) return null
        try {
            return push(userId, kind, title, body, refId, path)
        } catch (Exception e) {
            log.warn("Notification push failed for user ${userId} kind=${kind}: ${e.message}")
            return null
        }
    }

    /** Up to 100 most-recent notifications. The bell UI only shows 12
     *  but admin debugging wants more history. Hard cap prevents a
     *  long-lived account from dumping its entire notification log. */
    List<Notification> listFor(Long userId) {
        listFor(userId, 100)
    }

    /** Variant with explicit limit — nav bell dropdown requests 12, the
     *  full NotificationsModal uses the 100 default. Limit is clamped
     *  at the server boundary too. */
    List<Notification> listFor(Long userId, int limit) {
        int cap = Math.max(1, Math.min(limit, 100))
        notificationRepository.findForUser(userId, PageRequest.of(0, cap))
    }

    Long countUnread(Long userId) {
        notificationRepository.countUnread(userId) ?: 0L
    }

    /** What an API key gets instead of listFor / countUnread: no staff alerts,
     *  and support-ticket alerts only when the key may read tickets. */
    List<Notification> listForApiKey(Long userId, int limit, boolean mayReadTickets) {
        int cap = Math.max(1, Math.min(limit, 100))
        notificationRepository.findForApiKey(userId, mayReadTickets, PageRequest.of(0, cap))
    }

    Long countUnreadForApiKey(Long userId, boolean mayReadTickets) {
        notificationRepository.countUnreadForApiKey(userId, mayReadTickets) ?: 0L
    }

    @Transactional
    void markRead(Long userId, Long id) {
        def n = notificationRepository.findById(id).orElse(null)
        if (n && n.userId == userId) {
            n.read = true
            notificationRepository.save(n)
        }
    }

    /** Flip a notification back to unread — lets a user defer handling
     *  ("I'll come back to this") without losing the row. Scoped to the
     *  caller so a hostile user can't reset someone else's inbox. */
    @Transactional
    void markUnread(Long userId, Long id) {
        def n = notificationRepository.findById(id).orElse(null)
        if (n && n.userId == userId) {
            n.read = false
            notificationRepository.save(n)
        }
    }

    /** Mark the user's unread notifications of `kind` about `refId` read. */
    @Transactional
    int markReadForRef(Long userId, String kind, Long refId) {
        if (userId == null || kind == null || refId == null) return 0
        notificationRepository.markReadForUserKindRef(userId, kind, refId)
    }

    /** Replace the body of the user's `kind`/`refId` notifications that
     *  read exactly `oldBody` (scrubs a redacted chat message's preview). */
    @Transactional
    int replaceBodyForRef(Long userId, String kind, Long refId, String oldBody, String newBody) {
        if (userId == null || kind == null || refId == null || oldBody == null) return 0
        notificationRepository.replaceBodyForUserKindRef(userId, kind, refId, oldBody, newBody)
    }

    @Transactional
    void markAllRead(Long userId) {
        // Bulk set-based UPDATE — no cap, no row hydration. The earlier
        // row-hydration sweep only swept the 500 most-recent rows, but
        // the bell badge's `unread` count comes from the *uncapped*
        // `countUnread`. A user with >500 unread would clear the badge
        // optimistically client-side, then the next poll re-read a
        // non-zero count and the badge reappeared forever. A single
        // UPDATE flips every unread row so the badge always clears.
        if (userId == null) return
        notificationRepository.markAllReadForUser(userId)
    }

    /**
     * Mark a caller-scoped *subset* of notification ids as read (batch
     * 635). Drives the filter-aware "Mark visible read" flow on the
     * notifications page — the client knows which rows are actually
     * showing (after mute, type-filter, search) and passes only those
     * ids so an accidental click doesn't silently clear the 47 unread
     * rows the user had deliberately filtered out of view.
     *
     * Ownership-scoped: rows whose `userId` doesn't match the caller
     * are silently skipped (same policy as `markRead` / `deleteOne` —
     * no existence leak). Already-read rows are no-ops. Returns the
     * count actually flipped so the client can surface "Marked N read".
     *
     * Hard-cap the input at 500 ids to cap the Hibernate load — the
     * client UI lists at most 100 per page, so 500 is more than enough
     * headroom even for power users who open the page to a filter that
     * matches their full history.
     */
    @Transactional
    int markReadByIds(Long userId, Collection<Long> ids) {
        if (userId == null || ids == null || ids.isEmpty()) return 0
        def capped = ids.findAll { it != null }.unique().take(500)
        if (capped.isEmpty()) return 0
        def rows = notificationRepository.findAllById(capped)
        def mine = rows.findAll { it.userId == userId && !it.read }
        if (mine.isEmpty()) return 0
        mine.each { it.read = true }
        notificationRepository.saveAll(mine)
        return mine.size()
    }

    /** Delete every READ notification belonging to the user. Lets users
     *  tidy an accumulating inbox after marking-all-read. Unread rows
     *  stay untouched so nothing actionable gets hidden.
     *
     *  Set-based DELETE — no cap, no row hydration. The earlier
     *  implementation hydrated the 500 most-recent rows of *any*
     *  read-state and filtered to the read ones, so a user with 500+
     *  recent UNREAD rows had their whole window consumed by unread and
     *  the "Clear read" button silently deleted nothing even though
     *  older read rows were eligible. Mirrors the markAllRead fix. */
    @Transactional
    int deleteAllRead(Long userId) {
        if (userId == null) return 0
        notificationRepository.deleteAllReadForUser(userId)
    }

    /**
     * Scoped bulk delete (batch 636). Mirrors `markReadByIds` for the
     * "Clear visible read" flow on the notifications page — the client
     * sends the visible-and-read ids, the server confirms ownership +
     * read state and deletes in one round-trip. Un-read rows are
     * silently skipped (deleting an unread row by accident would hide
     * something actionable — no thanks). Foreign / bad ids silently
     * skipped too for the same no-existence-leak policy as `deleteOne`.
     *
     * Same 500-id cap as `markReadByIds` — client pagination never
     * surfaces more than a hundred anyway, but the cap caps Hibernate
     * load if a malicious caller crafts a huge payload.
     */
    @Transactional
    int deleteReadByIds(Long userId, Collection<Long> ids) {
        if (userId == null || ids == null || ids.isEmpty()) return 0
        def capped = ids.findAll { it != null }.unique().take(500)
        if (capped.isEmpty()) return 0
        def rows = notificationRepository.findAllById(capped)
        def mine = rows.findAll { it.userId == userId && it.read }
        if (mine.isEmpty()) return 0
        notificationRepository.deleteAll(mine)
        return mine.size()
    }

    /** Delete a single notification. Silent no-op when the id doesn't
     *  exist or belongs to another user — we don't leak which is which,
     *  and the caller just sees "deleted" either way so a hostile user
     *  walking ids can't confirm existence of sibling rows. */
    @Transactional
    void deleteOne(Long userId, Long id) {
        if (userId == null || id == null) return
        def n = notificationRepository.findById(id).orElse(null)
        if (n != null && n.userId == userId) {
            notificationRepository.delete(n)
        }
    }

    /** Days after which a READ notification is eligible for automatic
     *  deletion. Unread rows never expire — they're still actionable.
     *  Env-configurable so ops can tune; 180d default gives users six
     *  months to export notification history for records before rows
     *  vanish, matches CSFloat and Discord retention for read chat. */
    @Value('${notifications.retain-read-days:180}')
    long retainReadDays

    /** Hard cap on rows deleted per sweep tick. Same shape as
     *  {@code SupportService.SWEEP_BATCH_LIMIT}, {@code
     *  WatchlistAlertService} batch clamps, etc. Without this the
     *  daily sweep is an unbounded `DELETE FROM notifications WHERE
     *  read = true AND created_at < :cutoff`. On a heavy DB (years of
     *  accumulated history) — or after an ops misconfiguration that
     *  drops `notifications.retain-read-days` from 180 to 1 — a single
     *  tick would lock the table, balloon the undo log, and risk
     *  rollback on commit-log overflow. 50k per pass keeps each tick
     *  inside a sane lock window; remaining rows drain across
     *  subsequent ticks (the rolling cutoff still includes them). */
    static final int SWEEP_BATCH_LIMIT = 50000

    /**
     * Daily sweep — deletes READ notifications older than
     * `retainReadDays`. Without this the notifications table grows
     * unbounded (1 bell-worthy event per trade, times 10k+ trades
     * per active user, times years of history). Unread rows stay
     * regardless of age because a long-unread row is a signal the
     * user hasn't attended to it yet.
     *
     * Per-tick row count is clamped at {@link #SWEEP_BATCH_LIMIT} to
     * cap mass deletion: the previous unbounded `deleteReadOlderThan`
     * could match millions of rows in a single statement on a heavy
     * DB or after a `notifications.retain-read-days` cut — locking
     * the table, blowing the undo log, and risking commit-log overflow.
     * The capped version fetches the oldest N matching ids in a single
     * indexed scan and deletes that bounded set; remaining backlog
     * drains across subsequent daily ticks.
     *
     * Runs once a day at a 30-minute offset so it doesn't collide
     * with the other sweepers on container start. Logs the row
     * count for ops visibility.
     */
    @Scheduled(fixedDelay = 24L * 60L * 60L * 1000L,
               initialDelay = 30L * 60L * 1000L)
    @Transactional
    void sweepOldReadNotifications() {
        if (retainReadDays <= 0L) return
        def cutoff = System.currentTimeMillis() - (retainReadDays * 24L * 60L * 60L * 1000L)
        def ids = notificationRepository.findReadIdsOlderThan(
            cutoff, PageRequest.of(0, SWEEP_BATCH_LIMIT))
        if (ids == null || ids.isEmpty()) return
        notificationRepository.deleteAllByIdInBatch(ids)
        int n = ids.size()
        log.info("Notification retention sweep: deleted ${n} read row(s) older than ${retainReadDays}d" +
            (n >= SWEEP_BATCH_LIMIT ? " (capped at ${SWEEP_BATCH_LIMIT} — backlog will drain across subsequent ticks)" : ''))
    }
}

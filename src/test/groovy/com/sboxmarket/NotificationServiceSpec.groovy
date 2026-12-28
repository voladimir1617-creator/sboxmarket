package com.sboxmarket

import com.sboxmarket.model.Notification
import com.sboxmarket.repository.NotificationRepository
import com.sboxmarket.service.NotificationService
import org.springframework.transaction.annotation.Transactional
import spock.lang.Specification
import spock.lang.Subject

import java.lang.reflect.Method

/**
 * NotificationService is thin glue over the repository, so the spec is
 * thin too. The things worth asserting: userId=null is a no-op (we call
 * `push` from services that may have a null counterparty), read-state
 * updates are owner-scoped, markAllRead touches only unread rows.
 */
class NotificationServiceSpec extends Specification {

    NotificationRepository notificationRepository = Mock()

    @Subject
    NotificationService service = new NotificationService(
        notificationRepository: notificationRepository
    )

    def "push persists a row and returns it"() {
        given:
        notificationRepository.save(_) >> { Notification n -> n.id = 1L; n }

        when:
        def n = service.push(10L, 'SALE', 'You sold a thing', 'for $50', 100L)

        then:
        n != null
        n.userId == 10L
        n.kind == 'SALE'
        n.title == 'You sold a thing'
        n.body == 'for $50'
        n.refId == 100L
    }

    def "push is a no-op when userId is null"() {
        when:
        def result = service.push(null, 'SALE', 'x')

        then:
        result == null
        0 * notificationRepository.save(_)
    }

    def "markRead flips read on the owner's row"() {
        given:
        def n = new Notification(id: 1L, userId: 10L, read: false, title: 'x')
        notificationRepository.findById(1L) >> Optional.of(n)

        when:
        service.markRead(10L, 1L)

        then:
        n.read == true
        1 * notificationRepository.save(n)
    }

    def "markRead does nothing when the owner doesn't match"() {
        given:
        def n = new Notification(id: 1L, userId: 10L, read: false, title: 'x')
        notificationRepository.findById(1L) >> Optional.of(n)

        when:
        service.markRead(99L, 1L)

        then:
        n.read == false
        0 * notificationRepository.save(_)
    }

    def "markRead does nothing when the id is unknown"() {
        given:
        notificationRepository.findById(_) >> Optional.empty()

        when:
        service.markRead(10L, 999L)

        then:
        0 * notificationRepository.save(_)
    }

    def "markAllRead delegates to the bulk UPDATE scoped to the caller"() {
        when:
        service.markAllRead(10L)

        then:
        // One set-based UPDATE — no row hydration, no saveAll. The repo
        // method's @Query already scopes to userId AND read = false.
        1 * notificationRepository.markAllReadForUser(10L)
        0 * notificationRepository.findForUser(_, _)
        0 * notificationRepository.saveAll(_)
    }

    def "markAllRead is a no-op for a null userId"() {
        when:
        service.markAllRead(null)

        then:
        0 * notificationRepository.markAllReadForUser(_)
    }

    def "markAllRead clears EVERY unread row even past the old 500-row sweep cap (BUG 1)"() {
        given:
        // Regression guard for BUG 1: the old implementation hydrated and
        // swept only the 500 most-recent rows, but the bell badge's
        // `unread` count comes from the *uncapped* countUnread. A user
        // with >500 unread cleared the badge optimistically client-side,
        // then the next poll re-read a non-zero count and the badge
        // reappeared forever. The fix is a single set-based UPDATE with
        // no cap. We model an 850-unread backlog: the service must NOT
        // do a paged hydration, and the post-sweep countUnread must be 0.
        notificationRepository.markAllReadForUser(10L) >> 850
        // After the bulk UPDATE the unread count drops to zero — the
        // badge clears for good instead of resurrecting on the next poll.
        notificationRepository.countUnread(10L) >> 0L

        when:
        service.markAllRead(10L)
        def remaining = service.countUnread(10L)

        then:
        // No paged read / saveAll path can silently miss rows beyond a cap.
        0 * notificationRepository.findForUser(_, _)
        0 * notificationRepository.saveAll(_)
        // The badge source agrees: nothing unread is left behind.
        remaining == 0L
    }

    def "markUnread flips an own read row back to unread"() {
        given:
        def n = new Notification(id: 1L, userId: 10L, read: true, title: 'x')
        notificationRepository.findById(1L) >> Optional.of(n)

        when:
        service.markUnread(10L, 1L)

        then:
        n.read == false
        1 * notificationRepository.save(n)
    }

    def "markUnread ignores a row owned by another user"() {
        given:
        def n = new Notification(id: 1L, userId: 99L, read: true, title: 'x')
        notificationRepository.findById(1L) >> Optional.of(n)

        when:
        service.markUnread(10L, 1L)

        then:
        n.read == true
        0 * notificationRepository.save(_)
    }

    def "listFor clamps the requested limit into the 1..100 page-size band"() {
        when:
        service.listFor(10L, requested)

        then:
        1 * notificationRepository.findForUser(10L, { it.pageSize == expected }) >> []

        where:
        requested || expected
        12        || 12
        0         || 1
        -7        || 1
        5000      || 100
    }

    def "sweepOldReadNotifications is a no-op when retention is disabled"() {
        given:
        service.retainReadDays = 0L

        when:
        service.sweepOldReadNotifications()

        then:
        0 * notificationRepository.findReadIdsOlderThan(_, _)
        0 * notificationRepository.deleteAllByIdInBatch(_)
    }

    def "sweepOldReadNotifications purges read rows older than the retention cutoff"() {
        given:
        service.retainReadDays = 180L

        when:
        service.sweepOldReadNotifications()

        then:
        1 * notificationRepository.findReadIdsOlderThan(
            { it < System.currentTimeMillis() },
            { it.pageSize > 0 }) >> [1L, 2L, 3L]
        1 * notificationRepository.deleteAllByIdInBatch([1L, 2L, 3L])
        noExceptionThrown()
    }

    def "countUnread returns 0 when the repository returns null"() {
        given:
        notificationRepository.countUnread(10L) >> null

        when:
        def n = service.countUnread(10L)

        then:
        n == 0L
    }

    def "countUnread passes through the repository value otherwise"() {
        given:
        notificationRepository.countUnread(10L) >> 7L

        when:
        def n = service.countUnread(10L)

        then:
        n == 7L
    }

    // ── deleteAllRead ───────────────────────────────────────────

    def "deleteAllRead delegates to the set-based DELETE scoped to the caller"() {
        given:
        notificationRepository.deleteAllReadForUser(10L) >> 3

        when:
        def n = service.deleteAllRead(10L)

        then:
        n == 3
        // One set-based DELETE — no row hydration, no findForUser, no
        // deleteAll(collection). The repo @Query already scopes to
        // userId AND read = true.
        0 * notificationRepository.findForUser(_, _)
        0 * notificationRepository.deleteAll(_)
    }

    def "deleteAllRead passes through a zero count when nothing is read"() {
        given:
        notificationRepository.deleteAllReadForUser(10L) >> 0

        when:
        def n = service.deleteAllRead(10L)

        then:
        n == 0
    }

    def "deleteAllRead is a no-op for a null userId"() {
        when:
        def n = service.deleteAllRead(null)

        then:
        n == 0
        0 * notificationRepository.deleteAllReadForUser(_)
        0 * notificationRepository.findForUser(_, _)
    }

    def "deleteAllRead clears EVERY read row even past the old 500-row window (BUG 2)"() {
        given:
        // Regression guard for BUG 2: the old implementation hydrated the
        // 500 most-recent rows of *any* read-state, then filtered to the
        // read ones. A user with 500+ recent UNREAD rows had the whole
        // window consumed by unread, so `toDelete` was empty and "Clear
        // read" silently deleted nothing — even though thousands of
        // older READ rows were eligible. The fix is a single set-based
        // DELETE scoped to (userId, read = true) with no window.
        notificationRepository.deleteAllReadForUser(10L) >> 1200

        when:
        def n = service.deleteAllRead(10L)

        then:
        // No paged hydration path that a 500+ unread backlog could mask.
        0 * notificationRepository.findForUser(_, _)
        0 * notificationRepository.deleteAll(_)
        // Every eligible read row is reported deleted, well past 500.
        n == 1200
    }

    // ── deleteOne ─────────────────────────────────────────────────

    def "deleteOne removes the user's own notification"() {
        given:
        def row = new Notification(id: 42L, userId: 10L, read: true)
        notificationRepository.findById(42L) >> Optional.of(row)

        when:
        service.deleteOne(10L, 42L)

        then:
        1 * notificationRepository.delete(row)
    }

    def "deleteOne silently ignores notifications belonging to another user (no leak)"() {
        given:
        def row = new Notification(id: 42L, userId: 99L, read: true)
        notificationRepository.findById(42L) >> Optional.of(row)

        when:
        service.deleteOne(10L, 42L)

        then:
        // Same response shape whether the row exists or doesn't — we
        // don't leak ownership to a walker iterating ids.
        0 * notificationRepository.delete(_)
    }

    def "deleteOne silently ignores unknown ids"() {
        given:
        notificationRepository.findById(999L) >> Optional.empty()

        when:
        service.deleteOne(10L, 999L)

        then:
        0 * notificationRepository.delete(_)
    }

    def "deleteOne short-circuits on null inputs"() {
        when:
        service.deleteOne(null, 42L)
        service.deleteOne(10L, null)

        then:
        0 * notificationRepository.findById(_)
        0 * notificationRepository.delete(_)
    }

    // ── safePush (batch 625) ────────────────────────────────────────

    def "safePush saves the notification on the happy path"() {
        given:
        notificationRepository.save(_) >> { Notification n -> n.id = 7L; n }

        when:
        def n = service.safePush(10L, 'OFFER_RECEIVED', 'Title', 'Body', 5L, '/offers')

        then:
        n != null
        n.id == 7L
        n.kind == 'OFFER_RECEIVED'
    }

    def "safePush returns null when userId is null without touching the repo"() {
        when:
        def n = service.safePush(null, 'WHATEVER', 'Title')

        then:
        n == null
        0 * notificationRepository.save(_)
    }

    def "safePush swallows repo exceptions and returns null"() {
        given:
        notificationRepository.save(_) >> { throw new RuntimeException('DB down') }

        when:
        def n = service.safePush(10L, 'OFFER_RECEIVED', 'Title')

        then:
        // The parent operation (accepted offer, purchase, etc.) must
        // not fail because of a notification-push hiccup. safePush
        // eats the exception + logs a warning.
        n == null
        noExceptionThrown()
    }

    // ── markReadByIds (batch 635) ─────────────────────────────────────

    def "markReadByIds flips only unread rows the caller owns + returns the count"() {
        given:
        def rows = [
            new Notification(id: 1L, userId: 10L, read: false, title: 'a'),
            new Notification(id: 2L, userId: 10L, read: true,  title: 'b'),  // already read
            new Notification(id: 3L, userId: 99L, read: false, title: 'c'),  // someone else's row
            new Notification(id: 4L, userId: 10L, read: false, title: 'd')
        ]
        notificationRepository.findAllById(_) >> rows

        when:
        def n = service.markReadByIds(10L, [1L, 2L, 3L, 4L])

        then:
        n == 2
        1 * notificationRepository.saveAll({ List<Notification> saved ->
            saved.size() == 2 &&
            saved.every { it.read == true } &&
            saved*.id.containsAll([1L, 4L])
        })
        // Another user's row stayed unread
        rows.find { it.id == 3L }.read == false
    }

    def "markReadByIds short-circuits on null user, null ids, or empty ids"() {
        when:
        def a = service.markReadByIds(null, [1L])
        def b = service.markReadByIds(10L, null)
        def c = service.markReadByIds(10L, [])

        then:
        a == 0 && b == 0 && c == 0
        0 * notificationRepository.findAllById(_)
    }

    def "markReadByIds dedupes + caps the input so a huge id list can't drown the repo"() {
        given:
        // Feed a 600-id list with duplicates. Cap is 500; dedupe first,
        // then take 500. We assert the repo is called with <= 500 ids.
        def ids = (1..600).collect { (long) it } + [1L, 2L, 3L]  // 603 with dupes
        def passedToRepo = null
        notificationRepository.findAllById(_) >> { args -> passedToRepo = args[0]; [] }

        when:
        service.markReadByIds(10L, ids)

        then:
        passedToRepo != null
        passedToRepo.size() <= 500
        // Dedup happened — no duplicate of 1L inside the capped slice.
        passedToRepo.count(1L) <= 1
    }

    // ── deleteReadByIds (batch 636) ───────────────────────────────────

    def "deleteReadByIds removes only read rows the caller owns + returns the count"() {
        given:
        def rows = [
            new Notification(id: 1L, userId: 10L, read: true,  title: 'a'),
            new Notification(id: 2L, userId: 10L, read: false, title: 'b'),  // unread — skip
            new Notification(id: 3L, userId: 99L, read: true,  title: 'c'),  // foreign — skip
            new Notification(id: 4L, userId: 10L, read: true,  title: 'd')
        ]
        notificationRepository.findAllById(_) >> rows

        when:
        def n = service.deleteReadByIds(10L, [1L, 2L, 3L, 4L])

        then:
        n == 2
        1 * notificationRepository.deleteAll({ List<Notification> toDelete ->
            toDelete.size() == 2 &&
            toDelete.every { it.read == true && it.userId == 10L } &&
            toDelete*.id.containsAll([1L, 4L])
        })
    }

    def "deleteReadByIds refuses to touch UNREAD rows even when the caller owns them"() {
        given:
        // Safety-critical: accidentally deleting an unread row would hide
        // something actionable from the user. Spec pins the invariant.
        def rows = [
            new Notification(id: 1L, userId: 10L, read: false, title: 'a')
        ]
        notificationRepository.findAllById(_) >> rows

        when:
        def n = service.deleteReadByIds(10L, [1L])

        then:
        n == 0
        0 * notificationRepository.deleteAll(_)
    }

    def "deleteReadByIds short-circuits on null user, null ids, or empty ids"() {
        when:
        def a = service.deleteReadByIds(null, [1L])
        def b = service.deleteReadByIds(10L, null)
        def c = service.deleteReadByIds(10L, [])

        then:
        a == 0 && b == 0 && c == 0
        0 * notificationRepository.findAllById(_)
    }

    def "deleteReadByIds dedupes + caps the input so a huge id list can't drown the repo"() {
        given:
        // Mirror of the markReadByIds cap test — 603 ids with dupes, the
        // 500-cap must apply after dedup so the repo never sees > 500.
        def ids = (1..600).collect { (long) it } + [1L, 2L, 3L]
        def passedToRepo = null
        notificationRepository.findAllById(_) >> { args -> passedToRepo = args[0]; [] }

        when:
        service.deleteReadByIds(10L, ids)

        then:
        passedToRepo != null
        passedToRepo.size() <= 500
        passedToRepo.count(1L) <= 1
    }

    def "deleteReadByIds drops null ids inside the list without NPEing"() {
        given:
        // Controller pre-filters nulls, but the service must be safe on
        // its own — a null id in the collection must not blow up the
        // unique()/take() pipeline or the ownership filter.
        def rows = [new Notification(id: 5L, userId: 10L, read: true, title: 'a')]
        notificationRepository.findAllById(_) >> rows

        when:
        def n = service.deleteReadByIds(10L, [null, 5L, null])

        then:
        n == 1
        noExceptionThrown()
        1 * notificationRepository.deleteAll({ List<Notification> d -> d*.id == [5L] })
    }

    def "markReadByIds drops null ids inside the list without NPEing"() {
        given:
        def rows = [new Notification(id: 5L, userId: 10L, read: false, title: 'a')]
        notificationRepository.findAllById(_) >> rows

        when:
        def n = service.markReadByIds(10L, [null, 5L, null])

        then:
        n == 1
        noExceptionThrown()
    }

    // ── ownership scoping — no existence leak across users ───────────

    def "markReadByIds ignores a foreign row even when it is the only id"() {
        given:
        // A hostile caller passing someone else's id gets flipped == 0,
        // identical to passing a non-existent id — no existence leak.
        def rows = [new Notification(id: 1L, userId: 99L, read: false, title: 'x')]
        notificationRepository.findAllById(_) >> rows

        when:
        def n = service.markReadByIds(10L, [1L])

        then:
        n == 0
        0 * notificationRepository.saveAll(_)
        rows[0].read == false
    }

    def "deleteReadByIds ignores a foreign read row even when it is the only id"() {
        given:
        def rows = [new Notification(id: 1L, userId: 99L, read: true, title: 'x')]
        notificationRepository.findAllById(_) >> rows

        when:
        def n = service.deleteReadByIds(10L, [1L])

        then:
        n == 0
        0 * notificationRepository.deleteAll(_)
    }

    def "markUnread does nothing when the id is unknown"() {
        given:
        notificationRepository.findById(_) >> Optional.empty()

        when:
        service.markUnread(10L, 999L)

        then:
        0 * notificationRepository.save(_)
    }

    // ── afterCommit deferral (P1 transaction-poisoning fix) ──────────

    def "push is NOT @Transactional — it must not join the caller's transaction"() {
        when:
        // Regression pin for the P1 bug: push() used to be
        // @Transactional(REQUIRED), so a failing save() inside it marked
        // the CALLER's shared transaction rollback-only and the swallowing
        // try/catch at the ~40 call sites let the caller "succeed" — then
        // the caller's commit threw UnexpectedRollbackException and the
        // real purchase/trade/offer was rolled back. The fix defers the
        // save to afterCommit, so push() itself carries no @Transactional.
        Method m = NotificationService.getMethod('push',
            Long, String, String, String, Long, String)

        then:
        m.getAnnotation(Transactional) == null
    }

    def "NotificationService has the deferOrRun afterCommit helper"() {
        expect:
        // The deferral helper is the mechanism that moves the best-effort
        // save out of the caller's transaction. Pin its presence so a
        // future refactor can't silently drop it.
        NotificationService.getDeclaredMethods().any { it.name == 'deferOrRun' }
    }

    def "push returns the built notification even when the save is deferred"() {
        given:
        // With no active transaction (unit test, no Spring proxy)
        // deferOrRun runs the save immediately — but the contract is that
        // push() returns the populated entity on every path, because the
        // ~40 call sites are fire-and-forget and a deferred save can't
        // hand back a persisted id synchronously.
        notificationRepository.save(_) >> { Notification n -> n.id = 99L; n }

        when:
        def n = service.push(5L, 'SALE', 'Title', 'Body', 7L, '/x')

        then:
        n != null
        n.userId == 5L
        n.kind == 'SALE'
    }

    // ── per-user row cap (write-path trim) ──────────────────────────

    def "push trims a user back to the cap, read and ordinary notices first"() {
        given:
        notificationRepository.save(_) >> { Notification n -> n.id = 1L; n }
        notificationRepository.countByUser(10L) >> (NotificationService.MAX_NOTIFICATIONS_PER_USER + 3L)

        when:
        service.push(10L, 'SALE', 'over cap')

        then: "just the number over the cap is asked for and deleted"
        1 * notificationRepository.findSpareIds(10L, NotificationService.ORDINARY_KINDS, { it.pageSize == 3 }) >> [4L, 5L, 6L]
        1 * notificationRepository.deleteAllByIdInBatch([4L, 5L, 6L])
        0 * notificationRepository.findOldestIds(_, _)
        0 * notificationRepository.findForUser(_, _)
    }

    def "push still keeps the cap when too few notices are read or ordinary"() {
        given:
        notificationRepository.save(_) >> { Notification n -> n.id = 1L; n }
        notificationRepository.countByUser(10L) >> (NotificationService.MAX_NOTIFICATIONS_PER_USER + 3L)
        notificationRepository.findSpareIds(10L, _, _) >> [2L]
        notificationRepository.findOldestIds(10L, { it.pageSize == 3 }) >> [1L, 2L, 3L]

        when:
        service.push(10L, 'SALE', 'over cap')

        then:
        1 * notificationRepository.deleteAllByIdInBatch([2L, 1L, 3L])
    }

    def "push does NOT trim a user under the cap (cheap COUNT, no fetch/delete)"() {
        given:
        notificationRepository.save(_) >> { Notification n -> n.id = 1L; n }
        notificationRepository.countByUser(10L) >> 10L

        when:
        service.push(10L, 'SALE', 'under cap')

        then: "under the cap → no read of old rows and no delete"
        0 * notificationRepository.findForUser(_, _)
        0 * notificationRepository.findSpareIds(_, _, _)
        0 * notificationRepository.findOldestIds(_, _)
        0 * notificationRepository.deleteAllByIdInBatch(_)
    }
}

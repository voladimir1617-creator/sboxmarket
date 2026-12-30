package com.sboxmarket.repository

import com.sboxmarket.model.Notification
import org.springframework.data.domain.Pageable
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.springframework.stereotype.Repository

@Repository
interface NotificationRepository extends JpaRepository<Notification, Long> {

    /**
     * Paged recent-first notifications for a user. The bell UI only
     * renders the first 12, but we return up to `PageRequest.of(0, 100)`
     * so an admin can see a deeper history when debugging. The hard cap
     * here prevents a long-lived account with 100k notifications from
     * dumping them all on every bell refresh.
     */
    @Query("SELECT n FROM Notification n WHERE n.userId = :uid ORDER BY n.createdAt DESC")
    List<Notification> findForUser(@Param("uid") Long uid, Pageable page)

    @Query("SELECT COUNT(n) FROM Notification n WHERE n.userId = :uid AND n.read = false")
    Long countUnread(@Param("uid") Long uid)

    /** The rows an API key may see. Keys never reach the staff tools, and a
     *  read-only key never reaches support tickets, but the alerts about both
     *  carry the same words (a ticket's subject, a dispute's reason). */
    @Query("""SELECT n FROM Notification n WHERE n.userId = :uid
              AND (n.path IS NULL OR (n.path NOT LIKE '/admin%' AND n.path NOT LIKE '/csr%'
                   AND (:support = true OR n.path NOT LIKE '/support%')))
              ORDER BY n.createdAt DESC""")
    List<Notification> findForApiKey(@Param("uid") Long uid, @Param("support") boolean support, Pageable page)

    @Query("""SELECT COUNT(n) FROM Notification n WHERE n.userId = :uid AND n.read = false
              AND (n.path IS NULL OR (n.path NOT LIKE '/admin%' AND n.path NOT LIKE '/csr%'
                   AND (:support = true OR n.path NOT LIKE '/support%')))""")
    Long countUnreadForApiKey(@Param("uid") Long uid, @Param("support") boolean support)

    /** Total notifications a user owns (read + unread) — the cap gate for
     *  the per-user write-path trim (NotificationService.trimToCapForUser).
     *  Indexed on user_id, so cheap to call per push. */
    @Query("SELECT COUNT(n) FROM Notification n WHERE n.userId = :uid")
    long countByUser(@Param("uid") Long uid)

    /** How many `kind` notifications about `refId` the user got since
     *  `since`. Lets one-per-actor pings (a new follower) dedupe repeats. */
    @Query("SELECT COUNT(n) FROM Notification n WHERE n.userId = :uid AND n.kind = :kind AND n.refId = :refId AND n.createdAt >= :since")
    long countRecentByKindAndRef(@Param("uid") Long uid, @Param("kind") String kind,
                                 @Param("refId") Long refId, @Param("since") Long since)

    /** What goes first when a user is over the row cap: read notices and the
     *  `ordinary` kinds, oldest first. Walks (user_id, created_at) from its old
     *  end and stops at the page size. */
    @Query("""SELECT n.id FROM Notification n WHERE n.userId = :uid
              AND (n.read = true OR n.kind IN (:ordinary)) ORDER BY n.createdAt ASC, n.id ASC""")
    List<Long> findSpareIds(@Param("uid") Long uid, @Param("ordinary") Collection<String> ordinary, Pageable page)

    @Query("SELECT n.id FROM Notification n WHERE n.userId = :uid ORDER BY n.createdAt ASC, n.id ASC")
    List<Long> findOldestIds(@Param("uid") Long uid, Pageable page)

    // Each of the four below finds the notice that a new one would only repeat,
    // newest first. See NotificationService.repeatOf.

    @Query("""SELECT n FROM Notification n WHERE n.userId = :uid AND n.kind = :kind AND n.refId = :refId
              AND n.createdAt >= :since AND (:anyTitle = true OR n.title = :title)
              ORDER BY n.createdAt DESC, n.id DESC""")
    List<Notification> findRecentAbout(@Param("uid") Long uid, @Param("kind") String kind, @Param("refId") Long refId,
                                       @Param("title") String title, @Param("anyTitle") boolean anyTitle,
                                       @Param("since") Long since, Pageable page)

    @Query("""SELECT n FROM Notification n WHERE n.userId = :uid AND n.kind = :kind AND n.createdAt >= :since
              ORDER BY n.createdAt DESC, n.id DESC""")
    List<Notification> findRecentOfKind(@Param("uid") Long uid, @Param("kind") String kind,
                                        @Param("since") Long since, Pageable page)

    /** The same words about a review that is gone: written, deleted, written again. */
    @Query("""SELECT n FROM Notification n WHERE n.userId = :uid AND n.kind = :kind AND n.title = :title AND n.body = :body
              AND n.createdAt >= :since AND NOT EXISTS (SELECT r.id FROM Review r WHERE r.id = n.refId)
              ORDER BY n.createdAt DESC, n.id DESC""")
    List<Notification> findRecentAboutGoneReview(@Param("uid") Long uid, @Param("kind") String kind, @Param("title") String title,
                                                 @Param("body") String body, @Param("since") Long since, Pageable page)

    /** To the seller, about an offer by the same buyer on the same listing as
     *  offer `offerId`, unless the seller countered or refused one since. */
    @Query("""SELECT n FROM Notification n, Offer o, Offer mine
              WHERE mine.id = :offerId AND mine.sellerUserId = :uid
                AND o.listingId = mine.listingId AND o.buyerUserId = mine.buyerUserId
                AND n.userId = :uid AND n.kind = :kind AND n.path = :path AND n.refId = o.id AND n.createdAt >= :since
                AND NOT EXISTS (SELECT a.id FROM Offer a
                                WHERE a.listingId = mine.listingId AND a.buyerUserId = mine.buyerUserId
                                  AND ((a.author = 'SELLER' AND a.createdAt >= n.createdAt)
                                       OR (a.status = 'REJECTED' AND a.updatedAt >= n.createdAt)))
              ORDER BY n.createdAt DESC, n.id DESC""")
    List<Notification> findRecentAboutOffer(@Param("uid") Long uid, @Param("kind") String kind, @Param("path") String path,
                                            @Param("offerId") Long offerId, @Param("since") Long since, Pageable page)

    /** Staff notices about any ticket of the person who owns `ticketId` that no
     *  member of staff has answered or closed since. */
    @Query("""SELECT n FROM Notification n, SupportTicket t, SupportTicket mine
              WHERE mine.id = :ticketId AND t.userId = mine.userId
                AND n.userId = :uid AND n.kind = 'SUPPORT_REPLY' AND n.path NOT LIKE '/support%'
                AND n.refId = t.id AND n.createdAt >= :since
                AND NOT EXISTS (SELECT s.id FROM SupportMessage s
                                WHERE s.ticketId = t.id AND s.author = 'STAFF' AND s.createdAt >= n.createdAt
                                  AND (s.authorName IS NULL OR s.authorName <> :autoName))
                AND NOT EXISTS (SELECT a.id FROM AuditLog a
                                WHERE a.eventType = 'TICKET_CLOSED' AND a.resourceId = t.id AND a.createdAt >= n.createdAt)
              ORDER BY n.createdAt DESC, n.id DESC""")
    List<Notification> findUnansweredTicketNotices(@Param("uid") Long uid, @Param("ticketId") Long ticketId,
                                                   @Param("autoName") String autoName, @Param("since") Long since, Pageable page)

    /** Which of these users had a notice of this kind since then. */
    @Query("SELECT DISTINCT n.userId FROM Notification n WHERE n.userId IN (:uids) AND n.kind = :kind AND n.createdAt >= :since")
    List<Long> usersToldSince(@Param("uids") Collection<Long> uids, @Param("kind") String kind, @Param("since") Long since)

    /** The unread notice that already speaks of the same step of a batch. */
    @Query("""SELECT n FROM Notification n WHERE n.userId = :uid AND n.kind = :kind AND n.read = false
              AND n.body IN (:bodies) AND n.createdAt >= :since ORDER BY n.createdAt DESC, n.id DESC""")
    List<Notification> findUnreadSaying(@Param("uid") Long uid, @Param("kind") String kind, @Param("bodies") Collection<String> bodies,
                                        @Param("since") Long since, Pageable page)

    /** Those of `ids` that ask for money back or say something is wrong with
     *  the account. The site files "contact this seller" and "report this
     *  review" under ACCOUNT too; those are neither. */
    @Query("""SELECT t.id FROM SupportTicket t WHERE t.id IN (:ids)
              AND (t.category = 'REFUND' OR (t.category = 'PAYMENT' AND t.subject LIKE 'Refund request%')
                   OR (t.category = 'ACCOUNT' AND t.subject NOT LIKE 'Contact seller %' AND t.subject NOT LIKE 'Report review %'))""")
    List<Long> urgentTickets(@Param("ids") Collection<Long> ids)

    /** The newest words in a notice that is already there. Sets only these, so
     *  the owner marking it read at the same moment is not undone. */
    @org.springframework.data.jpa.repository.Modifying
    @Query("UPDATE Notification n SET n.title = :title, n.body = :body, n.refId = :refId, n.path = :path WHERE n.id = :id")
    int reword(@Param("id") Long id, @Param("title") String title, @Param("body") String body,
               @Param("refId") Long refId, @Param("path") String path)

    /** Moves a notice to the top of the list with the time it now speaks of. */
    @org.springframework.data.jpa.repository.Modifying
    @Query("UPDATE Notification n SET n.createdAt = :at WHERE n.id = :id")
    int moveUp(@Param("id") Long id, @Param("at") Long at)

    @org.springframework.data.jpa.repository.Modifying
    @Query("UPDATE Notification n SET n.read = false WHERE n.id = :id")
    int markUnread(@Param("id") Long id)

    /** Bulk-flip every UNREAD notification for a user to read in a
     *  single UPDATE. Drives "Mark all read" from the bell.
     *
     *  The previous row-hydration sweep only touched the 500
     *  most-recent rows, so a user with >500 unread cleared the bell
     *  badge optimistically client-side, then the next poll re-read a
     *  non-zero `countUnread` (which is uncapped) and the badge
     *  reappeared forever. A set-based UPDATE has no cap and no
     *  Hibernate session pressure, so it always agrees with
     *  `countUnread`. Returns the row count flipped. */
    @org.springframework.data.jpa.repository.Modifying
    @Query("UPDATE Notification n SET n.read = true WHERE n.userId = :uid AND n.read = false")
    int markAllReadForUser(@Param("uid") Long uid)

    /** Mark one user's unread notifications of one kind about one thing
     *  (e.g. TRADE_MESSAGE for a trade) read: reading the thread itself
     *  should clear the bell for it too. */
    @org.springframework.data.jpa.repository.Modifying
    @Query("UPDATE Notification n SET n.read = true WHERE n.userId = :uid AND n.kind = :kind AND n.refId = :refId AND n.read = false")
    int markReadForUserKindRef(@Param("uid") Long uid, @Param("kind") String kind, @Param("refId") Long refId)

    /** Swap the body of a user's notifications of one kind about one thing
     *  that carry exactly `oldBody` (used to scrub a redacted chat preview). */
    @org.springframework.data.jpa.repository.Modifying
    @Query("UPDATE Notification n SET n.body = :newBody WHERE n.userId = :uid AND n.kind = :kind AND n.refId = :refId AND n.body = :oldBody")
    int replaceBodyForUserKindRef(@Param("uid") Long uid, @Param("kind") String kind, @Param("refId") Long refId,
                                  @Param("oldBody") String oldBody, @Param("newBody") String newBody)

    /** Bulk-delete every READ notification older than the given cutoff.
     *  Drives the daily purge sweeper (batch 359) that keeps the
     *  notifications table bounded on heavy accounts. Unread rows are
     *  preserved regardless of age — they're still actionable. Returns
     *  the row count removed. */
    @org.springframework.data.jpa.repository.Modifying
    @Query("DELETE FROM Notification n WHERE n.read = true AND n.createdAt < :cutoff")
    int deleteReadOlderThan(@Param("cutoff") Long cutoff)

    /** Paged companion — ids of READ rows older than `cutoff`, ordered
     *  oldest-first so the sweeper drains the longest-stale rows
     *  before newer ones. Drives the per-tick row cap in
     *  {@code NotificationService.sweepOldReadNotifications}: without
     *  a cap the bulk DELETE on a years-old DB (or a freshly-lowered
     *  `notifications.retain-read-days`) could match millions of rows
     *  in a single statement, locking the table for the duration of
     *  the undo-log write, blocking every concurrent read, and
     *  generating a transaction-log spike large enough to fail the
     *  prod commit. Capping at SWEEP_BATCH_LIMIT per tick keeps each
     *  pass bounded; remaining rows drain across subsequent daily
     *  ticks (the rolling cutoff naturally re-includes them). */
    @Query("SELECT n.id FROM Notification n WHERE n.read = true AND n.createdAt < :cutoff ORDER BY n.createdAt ASC")
    List<Long> findReadIdsOlderThan(@Param("cutoff") Long cutoff,
                                     org.springframework.data.domain.Pageable pageable)

    /** Bulk-delete every READ notification a user owns in a single
     *  DELETE. Drives "Clear read" from the bell.
     *
     *  The previous implementation hydrated the 500 most-recent rows of
     *  *any* read-state and filtered to the read ones — so a user with
     *  500+ recent UNREAD rows had their entire window taken up by
     *  unread, leaving `toDelete` empty and the button a silent no-op
     *  even though thousands of older read rows were eligible. A
     *  set-based DELETE has no window and no Hibernate session
     *  pressure, so it always honours the "every READ notification"
     *  contract. Returns the row count removed. */
    @org.springframework.data.jpa.repository.Modifying
    @Query("DELETE FROM Notification n WHERE n.userId = :uid AND n.read = true")
    int deleteAllReadForUser(@Param("uid") Long uid)
}

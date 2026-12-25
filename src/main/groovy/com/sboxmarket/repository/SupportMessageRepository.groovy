package com.sboxmarket.repository

import com.sboxmarket.model.SupportMessage
import org.springframework.data.jpa.repository.JpaRepository
import org.springframework.data.jpa.repository.Query
import org.springframework.data.repository.query.Param
import org.springframework.stereotype.Repository

@Repository
interface SupportMessageRepository extends JpaRepository<SupportMessage, Long> {

    @Query("SELECT m FROM SupportMessage m WHERE m.ticketId = :tid ORDER BY m.createdAt ASC, m.id ASC")
    List<SupportMessage> findByTicket(@Param("tid") Long ticketId)

    /** Paged companion — a long-running ticket can accumulate many
     *  messages; cap to keep the ticket-thread render bounded. */
    @Query("SELECT m FROM SupportMessage m WHERE m.ticketId = :tid ORDER BY m.createdAt ASC, m.id ASC")
    List<SupportMessage> findByTicket(@Param("tid") Long ticketId,
                                       org.springframework.data.domain.Pageable pageable)

    /** [ticket id, ticket updatedAt, first, last] of the user messages no
     *  person has answered, per ticket waiting on staff. A staff close counts
     *  as an answer: what a reopened ticket said before it is dealt with. */
    @Query("""
        SELECT t.id, t.updatedAt, MIN(m.createdAt), MAX(m.createdAt)
        FROM SupportMessage m, SupportTicket t
        WHERE t.id = m.ticketId AND t.status = 'WAITING_STAFF' AND m.author = 'USER'
          AND NOT EXISTS (SELECT s.id FROM SupportMessage s
                          WHERE s.ticketId = m.ticketId AND s.author = 'STAFF' AND s.id > m.id
                            AND (s.authorName IS NULL OR s.authorName <> :autoName))
          AND NOT EXISTS (SELECT a.id FROM AuditLog a
                          WHERE a.eventType = 'TICKET_CLOSED' AND a.resourceId = m.ticketId
                            AND a.createdAt >= m.createdAt)
        GROUP BY t.id, t.updatedAt
    """)
    List<Object[]> findUnansweredWaits(@Param("autoName") String autoName)
}

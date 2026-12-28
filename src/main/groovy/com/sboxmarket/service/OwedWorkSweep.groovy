package com.sboxmarket.service

import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.SteamUserRepository
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service

/** Does what a hard stop left undone after a trade step was saved. See {@link OwedWork}. */
@Service
@Slf4j
class OwedWorkSweep {

    private static final int BATCH_ROWS = 1000
    /** News older than this is no longer news: by then the trade's own page and
     *  the slow-seller warning have spoken, and "within 3 days" has worn off. */
    static final long NEWS_WINDOW_MS = 12L * 60L * 60L * 1000L

    /** A step does its own work right after its commit; a younger note is its. */
    @Value('${owed-work.min-age-ms:60000}') long minAgeMs = 60_000L

    @Autowired OwedWork owedWork
    @Autowired NotificationService notificationService
    @Autowired EmailService emailService
    @Autowired ItemRepository itemRepository
    @Autowired SteamUserRepository steamUserRepository

    @Scheduled(fixedDelayString = '${owed-work.sweep-ms:60000}', initialDelayString = '${owed-work.initial-delay-ms:45000}')
    void sweep() {
        long now = System.currentTimeMillis()
        int done = 0
        owedWork.openSince(now - minAgeMs, BATCH_ROWS).each { note ->
            try {
                if (finish(note, now)) done++
            } catch (Exception e) {
                log.warn("Owed ${note.work.kind} not done, tried again on the next sweep: ${e.message}")
            }
        }
        if (done > 0) log.warn("Did ${done} piece(s) of work a stopped server had left undone after a trade step")
    }

    private boolean finish(OwedWork.Note note, long now) {
        def w = note.work
        if (w.kind == 'sold') {
            return owedWork.doOnce(note) {
                Long item = w.item as Long
                w.back ? itemRepository.decrementTotalSold(item) : itemRepository.incrementTotalSold(item)
            }
        }
        if (now - note.since > NEWS_WINDOW_MS) {
            owedWork.mineNow(note)
            return false
        }
        if (w.kind == 'bell') return owedWork.doOnce(note) { notificationService.ringOwed(w) }
        // They may have muted these emails since.
        if (!owedWork.mineNow(note) || !steamUserRepository.findByEmailIgnoreCase(w.to as String)
                .any { emailService.canSendTo(it, w.bucket as String) }) return false
        emailService.send(w.to as String, w.subject as String, w.body as String, w.bucket as String)
        true
    }
}

package com.sboxmarket.service

import com.sboxmarket.model.FraudSignalClaim
import com.sboxmarket.repository.FraudSignalClaimRepository
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.data.domain.PageRequest
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * What a trade step still has to do once it is saved: ring a bell, send an
 * email, count the sale. That work waits for the commit, so a server stopped
 * hard between the two forgot it, and the seller never heard of the sale.
 *
 * {@link #owe} writes the work down in the step's own transaction: it is there
 * exactly when the step is. Whoever does the work first takes the note away
 * ({@link #mine}), in the same transaction as the bell or the count, so it is
 * done once: by the step itself a moment later, or by {@link OwedWorkSweep}
 * after a stop. Whether a bell is still in the list says nothing (its owner may
 * have deleted it), so nobody looks there; and a trade from before these notes
 * has none and is never announced again.
 *
 * The notes live in {@code fraud_signal_claims}, the table for things only one
 * server may do, under signatures that begin with {@link #PREFIX}. A text too
 * long for one signature takes several rows; taking the first one takes all.
 */
@Service
class OwedWork {

    static final String PREFIX = 'owed:'
    /** Signature is VARCHAR(512); the head needs under 100. The text is plain
     *  ASCII (JsonOutput escapes the rest), so it can be cut anywhere. */
    private static final int CHUNK = 400

    @Autowired(required = false) FraudSignalClaimRepository claims
    @Autowired(required = false) PlatformTransactionManager transactionManager

    /** One piece of work. No row ids: it was never written down (no transaction,
     *  or too late in it), and there is nobody else who could do it. */
    static class Note {
        Map work
        Long since
        List<Long> rows = []
    }

    private static class Notes implements TransactionSynchronization {
        FraudSignalClaimRepository claims
        Map<String, Note> open = [:]

        @Override
        void beforeCommit(boolean readOnly) {
            if (readOnly) return
            open.each { String head, Note note ->
                def parts = JsonOutput.toJson(note.work).toList().collate(CHUNK)*.join('')
                parts.eachWithIndex { String part, int i ->
                    note.rows << claims.save(new FraudSignalClaim(
                        signature: "${head}${i}/${parts.size()}:${part}".toString(), claimedAt: note.since)).id
                }
            }
            open = [:]
        }
    }

    /** Notes down {@code work} with the running transaction. {@code ref} is what
     *  {@link #forget} finds it by. Null when no transaction is running. */
    Note owe(String kind, Long ref, Map work) {
        if (claims == null || !TransactionSynchronizationManager.isActualTransactionActive() ||
            !TransactionSynchronizationManager.isSynchronizationActive()) return null
        def notes = TransactionSynchronizationManager.synchronizations.find { it instanceof Notes } as Notes
        if (notes == null) {
            notes = new Notes(claims: claims)
            TransactionSynchronizationManager.registerSynchronization(notes)
        }
        def note = new Note(work: work + [kind: kind], since: System.currentTimeMillis())
        notes.open["${PREFIX}${kind}:${ref ?: 0}:${UUID.randomUUID()}:".toString()] = note
        note
    }

    /** Takes the note away: true for the one caller who then does the work, in
     *  this same transaction. A second caller waits here for the first. */
    boolean mine(Note note) {
        if (note == null || note.rows.isEmpty()) return true
        if (claims.deleteRow(note.rows.first()) == 0) return false
        if (note.rows.size() > 1) claims.deleteAllByIdInBatch(note.rows.tail())
        true
    }

    /** The same in a transaction of its own, for an email: it can't be taken
     *  back, so the note goes first. False too when that fails: the note is
     *  still there and the sweep sends it. */
    boolean mineNow(Note note) {
        if (note == null || note.rows.isEmpty()) return true
        inOwnTx { mine(note) }
    }

    /** Runs {@code work} if the note is still there, both or neither. */
    boolean doOnce(Note note, Closure work) {
        inOwnTx {
            if (!mine(note)) return false
            work()
            true
        }
    }

    /** Somebody has done this work in another way. */
    void forget(String kind, Long ref) {
        claims?.deleteSignaturesLike("${PREFIX}${kind}:${ref ?: 0}:%".toString())
    }

    /** The same for only those bells of {@code ref} that are about one of {@code kinds}. */
    void forgetBells(Long ref, Collection<String> kinds) {
        def bells = openUnder("${PREFIX}bell:${ref}:".toString(), Long.MAX_VALUE, 200).findAll { it.work.about in kinds }
        if (bells) inOwnTx { bells.each { mine(it) }; true }
    }

    /** Whole notes made before {@code before}, oldest first. */
    List<Note> openSince(long before, int maxRows) { openUnder(PREFIX, before, maxRows) }

    private List<Note> openUnder(String head, long before, int maxRows) {
        if (claims == null) return []
        def rows = claims.findBySignatureStartingWithAndClaimedAtLessThanOrderByIdAsc(head, before, PageRequest.of(0, maxRows))
        rows.groupBy { it.signature.split(':', 5)[0..3].join(':') }.values().findResults { List<FraudSignalClaim> parts ->
            def cut = parts.collect { it.signature.split(':', 6) }
            if (cut[0][4].split('/')[1].toInteger() != parts.size()) return null   // the rest is on the next page
            new Note(work: new JsonSlurper().parseText(cut.collect { it[5] }.join('')) as Map,
                since: parts[0].claimedAt, rows: parts*.id)
        }
    }

    private boolean inOwnTx(Closure<Boolean> work) {
        def tt = new TransactionTemplate(transactionManager)
        tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
        tt.execute { work() }
    }
}

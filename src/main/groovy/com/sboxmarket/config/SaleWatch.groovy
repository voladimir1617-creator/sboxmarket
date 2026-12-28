package com.sboxmarket.config

import com.sboxmarket.exception.ApiException
import com.sboxmarket.exception.SaleUnconfirmedException
import com.sboxmarket.service.ListingFloorListener
import groovy.util.logging.Slf4j
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * What became of a sale whose commit gave no answer.
 *
 * A connection cut while a sale commits throws, but the sale may be in the
 * database: the buyer is charged, is told it failed, and everything waiting for
 * the commit (the seller's bell, the sold count, the cart clean-up) is dropped.
 *
 * A sale calls {@link #watch} once everything is written. If the commit then
 * fails, the database is asked for this sale's own PURCHASE row. The row is
 * there: the waiting work is done now, once, as the commit never ran it. It is
 * not: nothing happened and the failure stands. Asking failed too: nobody knows.
 *
 * The steps of a trade that move money (refund, payout, dispute, cover), a
 * staff credit, a staff ticket reply, a new offer, a new buy order, a card
 * deposit and what a Stripe webhook saved are watched the same way.
 *
 * {@link #confirm} is for whoever has to answer the buyer.
 */
@Slf4j
class SaleWatch implements TransactionSynchronization {

    private static class Outcome {
        boolean landed = false
        boolean unknown = false
        Object result
        boolean trade
        boolean sellerAsks
        String words
        List<String> ifNot
    }
    private static final ThreadLocal<Outcome> ASKING = new ThreadLocal<>()

    private final PlatformTransactionManager tm
    private final Closure<Boolean> isThere
    private Object result
    private final boolean trade
    private final boolean ownBells
    private boolean sellerAsks
    private String words
    private final Outcome asking = ASKING.get()
    private boolean committing = false
    private boolean collected = false
    private List<TransactionSynchronization> waiting = []

    private SaleWatch(PlatformTransactionManager tm, Object result, boolean trade, boolean ownBells, Closure<Boolean> isThere) {
        this.tm = tm
        this.result = result
        this.trade = trade
        this.ownBells = ownBells
        this.isThere = isThere
    }

    /**
     * @param result   what the call answers when the sale went through
     * @param trade    it opened a trade; otherwise the item is already in the buyer's inventory
     * @param ownBells the caller rings its bells again itself
     * @param isThere  asks the database for this very sale, in a transaction of its own
     */
    static void watch(PlatformTransactionManager tm, Object result, boolean trade, boolean ownBells, Closure<Boolean> isThere) {
        if (tm == null || !TransactionSynchronizationManager.isSynchronizationActive()) return
        // One transaction, one fate: a second watch would do the waiting work twice.
        if (current() != null) return
        TransactionSynchronizationManager.registerSynchronization(new SaleWatch(tm, result, trade, ownBells, isThere))
    }

    private static SaleWatch current() {
        TransactionSynchronizationManager.synchronizations.find { it instanceof SaleWatch } as SaleWatch
    }

    /** For a caller around the sale, in the same transaction, that answers with
     *  something else. {@code sellerAsks}: it is the seller who gets the answer. */
    static void answerWith(Object result, boolean sellerAsks) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) return
        def watch = current()
        if (watch == null) return
        watch.result = result
        watch.sellerAsks = sellerAsks
    }

    /** The same for what is not a purchase. {@code words}: what the caller is
     *  told when it can't be seen whether it went through. */
    static void answerWith(Object result, String words) {
        if (!TransactionSynchronizationManager.isSynchronizationActive()) return
        def watch = current()
        if (watch == null) return
        watch.result = result
        watch.words = words
    }

    /** For a step that has already moved money in a transaction of its own: what
     *  the caller is told when the step itself turns out not to be saved. */
    static void ifNotSaved(String code, String words) {
        ASKING.get()?.ifNot = [code, words]
    }

    /** Work first queued while the commit itself writes the last rows out, too
     *  late for {@link #beforeCompletion} to see. */
    static void queuedLate(TransactionSynchronization work) {
        def watch = current()
        if (watch?.collected) watch.waiting << work
    }

    /** Runs a sale and answers with what really happened. Throws what the sale
     *  threw when nothing was sold, SaleUnconfirmedException when that can't be told. */
    static <T> T confirm(Closure<T> sale) {
        def outcome = new Outcome()
        ASKING.set(outcome)
        try {
            return sale()
        } catch (ApiException e) {
            throw e
        } catch (Exception e) {
            if (outcome.landed) return (T) outcome.result
            if (outcome.unknown && outcome.words) throw new SaleUnconfirmedException(outcome.words, e)
            if (outcome.unknown) throw new SaleUnconfirmedException(outcome.trade, e, outcome.sellerAsks)
            if (outcome.ifNot) throw new SaleUnconfirmedException(outcome.ifNot[0], outcome.ifNot[1], e)
            throw e
        } finally {
            ASKING.remove()
        }
    }

    // Asked only when a commit is tried: a rolled-back sale is known not to be there.
    @Override
    void beforeCommit(boolean readOnly) { committing = true }

    @Override
    void beforeCompletion() {
        if (!committing) return
        waiting = TransactionSynchronizationManager.synchronizations.findAll {
            it instanceof AfterCommitWork || it instanceof ListingFloorListener.Touched
        } as List<TransactionSynchronization>
        collected = true
    }

    @Override
    void afterCompletion(int status) {
        if (!committing) return
        if (status == STATUS_COMMITTED) {
            settle(true)
            return
        }
        if (asking != null) {
            asking.unknown = true
            asking.trade = trade
            asking.sellerAsks = sellerAsks
            asking.words = words
        }
        PooledTransactionManager.afterRelease(tm, { check() } as Runnable)
    }

    private void check() {
        boolean there
        try {
            def tt = new TransactionTemplate(tm)
            tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
            tt.timeout = 10
            there = tt.execute { isThere() }
        } catch (Exception e) {
            log.error("The commit of a sale or trade step gave no answer and it could not be looked up: ${e.message}")
            return
        }
        settle(there)
        if (!there) return
        log.warn('A sale or trade step went through although its commit gave no answer; doing what waited for it')
        // The answer stands. A sale among the waiting work (an offer accepted by
        // itself) must not put its own in the place of it.
        def answered = ASKING.get()
        ASKING.remove()
        try {
            waiting.findAll { !(ownBells && it instanceof AfterCommitWork && it.bell) }.each {
                // Nothing holds a connection here, so what waits for its release runs at once.
                try { it.afterCommit() } catch (Exception e) { log.warn("Work after a sale failed: ${e.message}") }
            }
        } finally {
            if (answered != null) ASKING.set(answered)
        }
    }

    private void settle(boolean there) {
        if (asking == null) return
        asking.landed = there
        asking.unknown = false
        asking.result = result
    }
}

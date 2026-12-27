package com.sboxmarket.config

import groovy.util.logging.Slf4j
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * Work that waits for the caller's transaction to commit. A named class, so
 * that {@link SaleWatch} can find what a sale left waiting and still do it when
 * the sale is in the database but its commit never answered.
 */
@Slf4j
class AfterCommitWork implements TransactionSynchronization {

    private final PlatformTransactionManager tm
    private final Runnable work
    /** A bell, which some callers ring again themselves. */
    final boolean bell

    private AfterCommitWork(PlatformTransactionManager tm, Runnable work, boolean bell) {
        this.tm = tm
        this.work = work
        this.bell = bell
    }

    /** Queues {@code work}, to run without a transaction. Needs an active one now. */
    static void queue(PlatformTransactionManager tm, Runnable work) {
        TransactionSynchronizationManager.registerSynchronization(new AfterCommitWork(tm, work, false))
    }

    /** Queues best-effort {@code work}, to run in a transaction of its own. */
    static void queueWrite(PlatformTransactionManager tm, Closure work, boolean bell = false) {
        Runnable own = {
            try {
                def tt = new TransactionTemplate(tm)
                tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
                tt.executeWithoutResult { work() }
            } catch (Exception e) {
                log.warn("Deferred best-effort write failed: ${e.message}")
            }
        } as Runnable
        TransactionSynchronizationManager.registerSynchronization(new AfterCommitWork(tm, own, bell))
    }

    @Override
    void afterCommit() { PooledTransactionManager.afterRelease(tm, work) }
}

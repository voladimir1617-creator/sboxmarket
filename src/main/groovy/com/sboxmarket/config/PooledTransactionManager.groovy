package com.sboxmarket.config

import com.zaxxer.hikari.HikariDataSource
import groovy.transform.CompileStatic
import groovy.util.logging.Slf4j
import org.springframework.orm.jpa.JpaTransactionManager
import org.springframework.transaction.CannotCreateTransactionException
import org.springframework.transaction.TransactionDefinition

import javax.sql.DataSource
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/**
 * The JPA transaction manager, made unable to starve its own connection pool.
 *
 * <h3>The deadlock this closes</h3>
 *
 * Two shapes in this codebase make one thread hold several connections:
 *
 * <ol>
 *   <li>Side effects (bells, audit rows, price history, ledger cost rows,
 *       escrow returns, buy-order matching) run in {@code afterCommit}, each in
 *       a REQUIRES_NEW transaction. Spring calls {@code afterCommit} BEFORE it
 *       releases the committed transaction's connection, so each one needed a
 *       second connection, and a side effect that itself queued a side effect
 *       a third. A relist that filled a buy order needed five, the whole pool
 *       on the demo host.</li>
 *   <li>A synchronous REQUIRES_NEW inside a transaction (buy-order fill,
 *       protection claim, first treasury row) needs a second connection while
 *       the caller keeps the first.</li>
 * </ol>
 *
 * With every connection held by a thread waiting for one more, nothing moves
 * until the pool timeout, and then the side effects are dropped.
 *
 * <h3>What it does</h3>
 *
 * <ul>
 *   <li>{@link #afterRelease} queues post-commit work and runs it on the same
 *       thread once the OUTERMOST transaction has given its connection back,
 *       still before the caller's {@code @Transactional} method returns.</li>
 *   <li>Outermost transactions may take all but a reserve of the pool; the
 *       reserve is only for transactions nested inside one, and one connection
 *       of it only for the third level. Whoever holds a connection and wants
 *       another can therefore always get it.</li>
 * </ul>
 */
@Slf4j
@CompileStatic
class PooledTransactionManager extends JpaTransactionManager {

    private static class Held {
        final Deque<Semaphore> permits = new ArrayDeque<>()   // LIFO, NONE where unlimited
        final Deque<Runnable> queue = new ArrayDeque<>()
        boolean draining
    }

    private static final Semaphore NONE = new Semaphore(0)

    private final ThreadLocal<Held> held = new ThreadLocal<>()

    private Semaphore outer
    private Semaphore nested
    private long permitTimeoutMs = 30_000L

    @Override
    void afterPropertiesSet() {
        super.afterPropertiesSet()
        limitTo(dataSource)
    }

    private void limitTo(DataSource ds) {
        HikariDataSource pool = null
        try {
            if (ds instanceof HikariDataSource) pool = (HikariDataSource) ds
            else if (ds != null && ds.isWrapperFor(HikariDataSource)) pool = ds.unwrap(HikariDataSource)
        } catch (Exception e) {
            log.warn("Connection pool not recognised (${e.message}); nested-transaction reserve is off")
        }
        int max = pool == null ? 0 : pool.maximumPoolSize
        if (max < 2) return
        int reserve = max < 4 ? 1 : Math.max(2, max.intdiv(4) as int)
        outer  = new Semaphore(max - reserve, true)
        nested = new Semaphore(Math.max(1, reserve - 1), true)
        permitTimeoutMs = pool.connectionTimeout
        log.info("Transaction manager: pool ${max}, ${max - reserve} for outermost transactions, ${reserve} reserved for nested ones")
    }

    /** Open transactions on this thread, suspended ones included. */
    int depth() { held.get()?.permits?.size() ?: 0 }

    /**
     * Run {@code work} once this thread holds no connection; at once if it
     * holds none already or {@code txManager} is another kind (unit tests).
     * The work opens its own transaction and handles its own exceptions.
     */
    static void afterRelease(Object txManager, Runnable work) {
        if (txManager instanceof PooledTransactionManager) {
            Held h = ((PooledTransactionManager) txManager).held.get()
            if (h != null && !h.permits.isEmpty()) {
                h.queue.addLast(work)
                return
            }
        }
        work.run()
    }

    @Override
    protected void doBegin(Object transaction, TransactionDefinition definition) {
        Held h = held.get()
        int level = h == null ? 0 : h.permits.size()
        Semaphore limit = level == 0 ? outer : (level == 1 ? nested : null)
        if (limit != null && !acquire(limit)) {
            throw new CannotCreateTransactionException(
                "No database connection free within ${permitTimeoutMs}ms (transaction level ${level})".toString())
        }
        try {
            super.doBegin(transaction, definition)
        } catch (Throwable t) {
            limit?.release()
            throw t
        }
        if (h == null) {
            h = new Held()
            held.set(h)
        }
        h.permits.push(limit ?: NONE)
    }

    private boolean acquire(Semaphore limit) {
        try {
            return limit.tryAcquire(permitTimeoutMs, TimeUnit.MILLISECONDS)
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt()
            throw new CannotCreateTransactionException('Interrupted while waiting for a database connection', e)
        }
    }

    @Override
    protected void doCleanupAfterCompletion(Object transaction) {
        try {
            super.doCleanupAfterCompletion(transaction)
        } finally {
            Held h = held.get()
            if (h != null) {
                if (!h.permits.isEmpty()) {
                    Semaphore limit = h.permits.pop()
                    if (!limit.is(NONE)) limit.release()
                }
                if (h.permits.isEmpty() && !h.draining) drain(h)
            }
        }
    }

    /** Work queued by the work itself joins the end of the same queue. */
    private void drain(Held h) {
        h.draining = true
        try {
            Runnable next
            while ((next = h.queue.pollFirst()) != null) {
                try {
                    next.run()
                } catch (Exception e) {
                    log.warn("Post-commit work failed: ${e.message}")
                }
            }
        } finally {
            held.remove()
        }
    }
}

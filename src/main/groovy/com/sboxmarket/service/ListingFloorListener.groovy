package com.sboxmarket.service

import com.sboxmarket.config.PooledTransactionManager
import com.sboxmarket.config.SaleWatch
import com.sboxmarket.model.Listing
import groovy.util.logging.Slf4j
import jakarta.persistence.PostPersist
import jakarta.persistence.PostRemove
import jakarta.persistence.PostUpdate
import org.springframework.beans.factory.ObjectProvider
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.TransactionDefinition
import org.springframework.transaction.support.TransactionSynchronization
import org.springframework.transaction.support.TransactionSynchronizationManager
import org.springframework.transaction.support.TransactionTemplate

/**
 * Keeps an item's stored lowest price and listing count true to its listings.
 *
 * Some twenty places save a listing (buy, bid, settle, staff removal, ban,
 * hide, bot escrow) and only a few remembered the item, so the Database page,
 * the watchlist and loadouts quoted the old figures until the next sweep. This
 * hears every saved listing instead: the items a transaction touched are
 * re-read once each, after it has committed.
 *
 * A bulk UPDATE query goes past it: such a caller asks
 * {@link ListingFloorRefreshService#refreshItem} itself.
 */
@Slf4j
class ListingFloorListener {

    private final ObjectProvider<ListingFloorRefreshService> floors
    private final ObjectProvider<PlatformTransactionManager> txManager

    /** Providers: this is built while the database layer both need is starting. */
    ListingFloorListener(ObjectProvider<ListingFloorRefreshService> floors,
                         ObjectProvider<PlatformTransactionManager> txManager) {
        this.floors = floors
        this.txManager = txManager
    }

    @PostPersist
    @PostUpdate
    @PostRemove
    void changed(Listing listing) {
        Long itemId = listing?.item?.id
        if (itemId == null || !TransactionSynchronizationManager.isSynchronizationActive()) return
        def mine = this
        def queued = TransactionSynchronizationManager.synchronizations.find {
            it instanceof Touched && ((Touched) it).owner.is(mine)
        } as Touched
        if (queued == null) {
            queued = new Touched(this)
            TransactionSynchronizationManager.registerSynchronization(queued)
            SaleWatch.queuedLate(queued)
        }
        queued.itemIds << itemId
    }

    void refresh(Collection<Long> itemIds) {
        PooledTransactionManager.afterRelease(txManager.getIfAvailable()) {
            def service = floors.getIfAvailable()
            def tt = new TransactionTemplate(txManager.getIfAvailable())
            tt.propagationBehavior = TransactionDefinition.PROPAGATION_REQUIRES_NEW
            itemIds.each { Long id ->
                try {
                    tt.executeWithoutResult { service?.refreshItem(id) }
                } catch (Exception e) {
                    log.warn("Floor of item ${id} not refreshed, the next sweep will: ${e.message}")
                }
            }
        }
    }

    /** The items one transaction touched. */
    static class Touched implements TransactionSynchronization {
        final ListingFloorListener owner
        final Set<Long> itemIds = new LinkedHashSet<>()
        Touched(ListingFloorListener owner) { this.owner = owner }
        @Override void afterCommit() { owner.refresh(itemIds) }
    }
}

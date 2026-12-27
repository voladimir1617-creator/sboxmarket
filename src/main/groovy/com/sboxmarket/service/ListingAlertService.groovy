package com.sboxmarket.service

import com.sboxmarket.config.AfterCommitWork
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.WatchlistAlert
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.util.MoneyText
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.context.annotation.Lazy
import org.springframework.stereotype.Service
import org.springframework.transaction.PlatformTransactionManager
import org.springframework.transaction.support.TransactionSynchronizationManager

/**
 * One listing, one bell and one email per buyer.
 *
 * A listing can reach the same buyer three ways: a shop they follow, a saved
 * search, a price alert. Each service rang on its own, so one listing gave up
 * to three bells and three emails. While {@link #gather} runs, the services
 * put their buyers in the open {@link Round} instead. A buyer with one reason
 * is told by that service, exactly as before. A buyer with more gets a single
 * message that names every reason.
 */
@Service
@Slf4j
class ListingAlertService {

    /** Why a buyer hears about a listing. */
    static class Reason {
        /** Email category (EmailService.MUTABLE_EMAIL_BUCKETS). */
        String bucket
        /** A whole sentence, for the bell and the email. */
        String text
        /** Tells this buyer the service's own way, bell and email. */
        Closure alone
        /** True when this service's email limit lets one more out now. */
        Closure<Boolean> emailTurn
        /** Keeps the listing for a later email; null when there is none. */
        Closure holdEmail
    }

    static class Round {
        final Listing listing
        final Map<Long, List<Reason>> buyers = new LinkedHashMap<>()

        Round(Listing listing) { this.listing = listing }

        void add(Long userId, Reason reason) { buyers.computeIfAbsent(userId) { [] } << reason }

        /** Does the listing itself meet this price alert? The alert looks at
         *  the item, so it can also fire for another seller's copy. */
        boolean meets(WatchlistAlert a, Collection<Long> blockedSellers) {
            if (listing.item?.id != a.itemId || listing.price == null || a.targetPrice == null) return false
            if (listing.sellerUserId == a.userId || blockedSellers?.contains(listing.sellerUserId)) return false
            a.targetPrice >= 99999G || (listing.listingType != 'AUCTION' && listing.price <= a.targetPrice)
        }
    }

    private static final ThreadLocal<Round> ROUND = new ThreadLocal<>()

    /** The round open on this thread, or null. */
    static Round round() { ROUND.get() }

    @Autowired(required = false) @Lazy SellerFollowService sellerFollowService
    @Autowired(required = false) @Lazy SavedSearchService savedSearchService
    @Autowired(required = false) @Lazy WatchlistAlertService watchlistAlertService
    @Autowired(required = false) NotificationService notificationService
    @Autowired(required = false) EmailService emailService
    @Autowired(required = false) SteamUserRepository steamUserRepository
    @Autowired(required = false) ListingRepository listingRepository
    @Autowired(required = false) PlatformTransactionManager transactionManager

    /** Tell buyers about a listing that just went on sale. Waits for the
     *  caller's commit, so call it after buy orders had their turn: a copy
     *  one of them took is not announced. */
    void announce(Listing listing) {
        later(listing) { Listing now ->
            gather(now, false) {
                step(now) { sellerFollowService?.notifyFollowersOfNewListing(now) }
                step(now) { savedSearchService?.notifyMatchingForListing(now) }
                watchlistAlertService?.sweepForItem(now.item?.id)
            }
        }
    }

    /** Tell buyers a listing is now cheaper than {@code oldPrice}. */
    void announcePriceCut(Listing listing, BigDecimal oldPrice) {
        later(listing) { Listing now ->
            gather(now, true) {
                step(now) { savedSearchService?.notifyMatchingForListing(now, oldPrice) }
                watchlistAlertService?.sweepForItem(now.item?.id)
            }
        }
    }

    /** One way to find buyers failing must not cost the others theirs. */
    private void step(Listing listing, Closure find) {
        try { find() } catch (Exception e) { log.warn("Listing fan-out failed for listing ${listing.id}: ${e.message}") }
    }

    private void later(Listing listing, Closure tell) {
        if (listing == null) return
        def work = {
            // Read back: a buy order may have bought it a moment ago.
            Listing now = (listing.id != null ? listingRepository?.findById(listing.id)?.orElse(null) : null) ?: listing
            if (now.status == 'ACTIVE' && !Boolean.TRUE.equals(now.hidden)) tell(now)
        }
        Runnable safely = {
            try { work() } catch (Exception e) { log.warn("Listing alerts failed for listing ${listing.id}: ${e.message}") }
        } as Runnable
        if (transactionManager != null && TransactionSynchronizationManager.isSynchronizationActive()) {
            // Without a transaction round it all: a price alert is marked as
            // fired in its own, so one lost here would never ring again.
            AfterCommitWork.queue(transactionManager, safely)
        } else {
            safely.run()
        }
    }

    void gather(Listing listing, boolean cut, Closure fanouts) {
        def round = new Round(listing)
        def before = ROUND.get()
        ROUND.set(round)
        try {
            fanouts()
        } catch (Exception e) {
            log.warn("Listing fan-out failed for listing ${listing.id}: ${e.message}")
        } finally {
            if (before == null) ROUND.remove() else ROUND.set(before)
        }
        round.buyers.each { Long userId, List<Reason> reasons ->
            try {
                if (reasons.size() == 1) reasons[0].alone()
                else tellOnce(listing, cut, userId, reasons)
            } catch (Exception e) {
                log.warn("Listing alert failed for user ${userId}: ${e.message}")
            }
        }
    }

    private void tellOnce(Listing listing, boolean cut, Long userId, List<Reason> reasons) {
        def itemName = listing.item?.name ?: 'An item'
        def url = "/item/${listing.item?.id}?listing=${listing.id}".toString()
        // A search bell carries the listing id, which is what stops a second
        // one when the price goes up and down again.
        boolean search = reasons.any { it.bucket == 'MATCHES' }
        notificationService?.push(userId, search ? 'LISTING_MATCH' : 'WATCHLIST_PRICE_DROP',
            "${cut ? 'Price cut' : 'Just listed'} · ${TextSanitizer.cap(itemName, 120)} · ${asks(listing)}".toString(),
            reasons*.text.join(' '),
            search ? listing.id : listing.item?.id, url)

        if (emailService == null) return
        SteamUser user = steamUserRepository?.findById(userId)?.orElse(null)
        def wanted = reasons.findAll { emailService.canSendTo(user, it.bucket) }
        if (wanted.isEmpty()) return
        // Every limit is asked, not just the first: this email uses them all.
        if (wanted.collect { it.emailTurn() }.any { it }) {
            emailService.sendListingAlert(user.email, user.displayName, itemName, asks(listing), cut,
                wanted*.text, url, wanted[0].bucket)
        } else {
            wanted.each { it.holdEmail?.call() }
        }
    }

    /** "$5.00", or for an auction what it opens at: that is not its price. */
    static String asks(Listing l) {
        if (l?.price == null) return ''
        l.listingType == 'AUCTION' ? "auction, bids from ${MoneyText.usd(l.price)}".toString() : MoneyText.usd(l.price)
    }
}

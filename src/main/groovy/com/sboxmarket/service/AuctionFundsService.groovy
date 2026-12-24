package com.sboxmarket.service

import com.sboxmarket.exception.InsufficientBalanceException
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.BidRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import jakarta.persistence.EntityManager
import jakarta.persistence.LockModeType
import jakarta.persistence.PersistenceContext
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.stereotype.Service

/**
 * Money a user has promised to auctions they are winning.
 *
 * A leading bid charges the wallet when the auction ends, not when it is
 * placed. Bidding already refused to promise the same dollar to two auctions,
 * but buying, buy orders, accepted offers, Trade Protection and withdrawals
 * could still spend it, and the auction then ended with a winner who could not
 * pay. Every one of those paths asks here first.
 *
 * Computed from the live listings and bids: being outbid frees the money at
 * once, with no reservation row to release.
 */
@Service
class AuctionFundsService {

    @Autowired ListingRepository listingRepository
    @Autowired BidRepository bidRepository
    @Autowired SteamUserRepository steamUserRepository
    /** Null when the service is built with `new` in a unit test. */
    @PersistenceContext EntityManager entityManager

    /** What the user owes if every auction they lead (bar one) ends now: each
     *  at its current bid, or at their auto-bid cap when one is set. */
    BigDecimal committed(Long userId, Long exceptListingId = null) {
        if (userId == null) return BigDecimal.ZERO
        def led = (listingRepository.findAuctionsLedBy(userId) ?: []).findAll { it.id != exceptListingId }
        if (led.isEmpty()) return BigDecimal.ZERO
        Map<Long, BigDecimal> caps = [:]
        (bidRepository.findActiveAutoBidsForUser(userId) ?: []).each { b ->
            if (b.maxAmount != null && b.maxAmount > (caps[b.listingId] ?: BigDecimal.ZERO)) caps[b.listingId] = b.maxAmount
        }
        BigDecimal total = BigDecimal.ZERO
        led.each { l ->
            BigDecimal bid = l.currentBid ?: BigDecimal.ZERO
            BigDecimal cap = caps[l.id] ?: BigDecimal.ZERO
            total = total + (cap > bid ? cap : bid)
        }
        total
    }

    /** {@link #committed} for the owner of a {@code steam_<id>} wallet. */
    BigDecimal committedFor(Wallet wallet) {
        String name = wallet?.username
        if (!name?.startsWith('steam_')) return BigDecimal.ZERO
        committed(steamUserRepository.findBySteamId64(name.substring('steam_'.length()))?.id)
    }

    /** The part of the balance not promised to an auction, never below zero. */
    BigDecimal free(Wallet wallet, Long userId, Long exceptListingId = null) {
        BigDecimal left = (wallet?.balance ?: BigDecimal.ZERO) - committed(userId, exceptListingId)
        left < BigDecimal.ZERO ? BigDecimal.ZERO : left
    }

    /** Marks the wallet a bid was checked against as changed. A bid promises
     *  its money without writing the wallet, so a purchase or withdrawal
     *  running at the same moment saw none of it and both went through. With
     *  this, whichever of the two commits second fails and is retried. */
    void claimForBid(Wallet wallet) {
        if (wallet != null && entityManager?.contains(wallet)) {
            entityManager.lock(wallet, LockModeType.OPTIMISTIC_FORCE_INCREMENT)
        }
    }

    /** Refuses a spend the wallet covers only with money backing a leading bid. */
    void assertFree(Wallet wallet, Long userId, BigDecimal amount) {
        BigDecimal promised = committed(userId)
        if (promised <= BigDecimal.ZERO) return
        BigDecimal left = (wallet.balance ?: BigDecimal.ZERO) - promised
        if (left < BigDecimal.ZERO) left = BigDecimal.ZERO
        if (left < amount) throw new InsufficientBalanceException(amount, left, promised)
    }
}

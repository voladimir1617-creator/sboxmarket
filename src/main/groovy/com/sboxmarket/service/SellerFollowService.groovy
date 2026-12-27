package com.sboxmarket.service

import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.NotFoundException
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SellerFollow
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.NotificationRepository
import com.sboxmarket.repository.SellerFollowRepository
import com.sboxmarket.repository.SteamUserRepository
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.dao.DataIntegrityViolationException
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.transaction.annotation.Transactional

/**
 * "Follow a seller" subscription. When a followed seller posts a new
 * listing, every follower gets a NEW_LISTING_FROM_SELLER notification.
 * Separate from the item-level watchlist alerts (those fire on price
 * drops for a specific item, not on seller activity).
 *
 * Follower count is exposed on the public stall page for trust signal.
 * Followers list lives in Profile so users can unfollow without
 * hunting for each stall.
 */
@Service
@Slf4j
class SellerFollowService {

    @Autowired SellerFollowRepository repo
    @Autowired SteamUserRepository steamUserRepository
    @Autowired ListingRepository listingRepository
    @Autowired(required = false) NotificationService notificationService
    @Autowired(required = false) NotificationRepository notificationRepository
    @Autowired(required = false) EmailService emailService
    @Autowired(required = false) UserBlockService userBlockService
    /** Anonymous shop: a follow must not tie the hidden-name listings back
     *  to their seller (the stall doesn't either). Absent in unit specs. */
    @Autowired(required = false) AnonymousShopService anonymousShopService
    @Autowired(required = false) com.sboxmarket.service.security.BanGuard banGuard

    /** 200-follow cap per user — protects the fanout and keeps the
     *  profile tab scannable. */
    private static final int PER_USER_LIMIT = 200

    /** Hard cap on the per-listing fanout. A popular seller can have
     *  thousands of followers but a single listing-creation request
     *  shouldn't issue an unbounded burst of pushes/emails inline.
     *  500 covers realistic cases without letting one viral seller
     *  block the request thread; the overflow stays in the follower
     *  count + "From sellers you follow" rail, just doesn't get the
     *  bell/email ping for that one listing. */
    private static final int FANOUT_MAX = 500

    // noRollbackFor — same rollback-only leak as wave 136 closed for
    // UserBlockService.block. The catch (DataIntegrityViolationException)
    // recovery path below runs INSIDE the @Transactional, but Spring's
    // DIVE handler marks the shared outer tx rollback-only BEFORE the
    // catch fires. The recovery's findByFollower lookup commits nothing
    // — the next request in the same worker thread reads inconsistent
    // state, and at commit time the outer "successful" response is
    // followed by an UnexpectedRollbackException. noRollbackFor on the
    // exact exception class the catch handles tells Spring "this is a
    // benign duplicate, leave the tx alive". Identical fix shape to
    // wave 136 UserBlockService and the sibling SavedSearchService /
    // WatchlistService noRollbackFor postures.
    @Transactional(noRollbackFor = [DataIntegrityViolationException])
    SellerFollow follow(Long followerUserId, Long sellerUserId) {
        banGuard?.assertNotBanned(followerUserId)
        if (followerUserId == sellerUserId) {
            throw new BadRequestException('SELF_FOLLOW', "You can't follow yourself")
        }
        def seller = steamUserRepository.findById(sellerUserId)
            .orElseThrow { new NotFoundException('SteamUser', sellerUserId) }
        if (Boolean.TRUE.equals(seller.banned)) {
            throw new BadRequestException('SELLER_BANNED', 'This seller is banned')
        }
        // Bidirectional block guard. Either party blocking the other
        // breaks the follow relationship — a follower who blocked the
        // seller can't see their listings (so the engagement pings
        // would be cruel), and a seller who blocked the follower
        // shouldn't have to see the follower count tick up or get the
        // SELLER_FOLLOWED ping. Symmetric with OfferService's block
        // gate. Block service is optional — when wiring is missing the
        // guard falls through and the existing follow flow proceeds.
        if (userBlockService != null) {
            try {
                if (userBlockService.isBlocked(followerUserId, sellerUserId)) {
                    throw new BadRequestException('BLOCKED_SELLER',
                        "You can't follow a seller you've blocked")
                }
                if (userBlockService.isBlocked(sellerUserId, followerUserId)) {
                    // Don't say "this seller blocked you" — but don't say
                    // "banned" either: the stall right behind the toast shows
                    // an active, online seller, and the claim maligns them.
                    throw new BadRequestException('FOLLOW_UNAVAILABLE', "You can't follow this seller.")
                }
            } catch (BadRequestException brex) {
                throw brex
            } catch (Exception ignore) {
                // Fail-open on a block-service outage — follow proceeds,
                // mirrors the fanout-side fail-open behavior.
            }
        }
        // Two clicks at once: the second waits here and then finds the row the
        // first one wrote. Catching the unique-index error below is not enough,
        // because that error has already doomed the transaction (a 500).
        steamUserRepository.findByIdForUpdate(followerUserId)
        def existing = repo.findByFollowerUserIdAndSellerUserId(followerUserId, sellerUserId)
        if (existing.isPresent()) return existing.get()

        def count = repo.countByFollowerUserId(followerUserId)
        if (count >= PER_USER_LIMIT) {
            throw new BadRequestException('FOLLOW_LIMIT',
                "Follow limit reached (${PER_USER_LIMIT}). Unfollow a seller before adding more.")
        }
        def row = new SellerFollow(
            followerUserId: followerUserId,
            sellerUserId:   sellerUserId,
            createdAt:      System.currentTimeMillis()
        )
        // findByFollowerUserIdAndSellerUserId + save is a non-atomic
        // read-modify-write — same TOCTOU race UserBlockService.block
        // closed in 6418f56. A user double-tapping the Follow button (or
        // two devices firing simultaneously) both observe existing=empty
        // and both attempt INSERT; V19's UNIQUE(follower_user_id,
        // seller_user_id) constraint then rejects the loser with
        // DataIntegrityViolationException. Uncaught, it bubbles to the
        // catch-all as a 500 INTERNAL_ERROR — even though the end-state
        // ("user 20 follows seller 5") is exactly what the user wanted.
        // Catch the dup, treat as a benign no-op, and return the row
        // the winning request committed via a fresh lookup.
        try {
            repo.save(row)
        } catch (DataIntegrityViolationException dup) {
            log.debug("follow race on follower=${followerUserId} seller=${sellerUserId} — already following, treating as no-op")
            def winner = repo.findByFollowerUserIdAndSellerUserId(followerUserId, sellerUserId)
            if (winner.isPresent()) return winner.get()
            // Vanishingly unlikely: the winner row exists per the
            // UNIQUE-violation we just caught but the second read couldn't
            // find it (read-after-write replica lag? row was deleted
            // between violation and re-read?). Surface the original
            // throw — better than silently returning a half-built row.
            throw dup
        }
        // Notify the seller (batch 536). Before this, a new follow
        // was invisible until the seller happened to open their
        // stall and notice the count tick up. The ping is engagement
        // fuel for active sellers AND a subtle fraud signal — a stall
        // getting rapid follower growth from fresh accounts is a
        // targeting pattern staff can investigate.
        if (notificationService != null && !followPingedRecently(sellerUserId, followerUserId)) {
            try {
                def follower = steamUserRepository.findById(followerUserId).orElse(null)
                def followerName = follower?.displayName ?: "user #${followerUserId}"
                long totalNow = repo.countBySeller(sellerUserId)
                notificationService.push(sellerUserId, 'SELLER_FOLLOWED',
                    "New follower · ${followerName}",
                    "${followerName} is now following your stall. You have ${totalNow} follower${totalNow == 1 ? '' : 's'}.",
                    followerUserId,
                    "/stall/${sellerUserId}".toString())
            } catch (Exception e) {
                log.warn("SELLER_FOLLOWED push failed for seller ${sellerUserId}: ${e.message}")
            }
        }
        log.info("User ${followerUserId} followed seller ${sellerUserId}")
        row
    }

    @Transactional
    void unfollow(Long followerUserId, Long sellerUserId) {
        repo.deleteByFollowerUserIdAndSellerUserId(followerUserId, sellerUserId)
    }

    /**
     * Bulk-flip `notificationsMuted` to `muted` for every follow the
     * user owns. Returns the count touched. Idempotent — running it
     * twice with the same value is a no-op beyond a single UPDATE.
     * Keeps the follow rows alive (the mute is a quiet signal, not a
     * removal) so the seller's follower count doesn't change.
     */
    @Transactional
    int setAllMuted(Long followerUserId, boolean muted) {
        if (followerUserId == null) return 0
        int n = repo.updateMutedForFollower(followerUserId, muted)
        if (n > 0) log.info("Bulk-${muted ? 'muted' : 'unmuted'} ${n} follow(s) for user ${followerUserId}")
        n
    }

    /**
     * Bulk-unfollow every seller the user follows in a single DELETE.
     * Returns the count wiped. Parallels the bulk-clear family:
     * auto-bids, buy-orders, outgoing offers, watchlist. Idempotent:
     * a zero-follow caller gets 0, never a 404. Mutes are wiped
     * alongside the rows (the mute flag lives on the SellerFollow
     * entity — deleting the row removes the flag with it).
     */
    @Transactional
    int unfollowAll(Long followerUserId) {
        if (followerUserId == null) return 0
        int n = repo.deleteByFollower(followerUserId)
        if (n > 0) log.info("Unfollowed all ${n} seller(s) for user ${followerUserId}")
        n
    }

    boolean isFollowing(Long followerUserId, Long sellerUserId) {
        if (followerUserId == null || sellerUserId == null) return false
        repo.findByFollowerUserIdAndSellerUserId(followerUserId, sellerUserId).isPresent()
    }

    long countFollowers(Long sellerUserId) {
        repo.countBySeller(sellerUserId)
    }

    List<SellerFollow> listFollowing(Long followerUserId) {
        repo.findByFollowerUserIdOrderByCreatedAtDesc(followerUserId)
    }

    /**
     * Toggle "mute new-listing pings" for a single follow relationship
     * (V36 / batch 279). Keeps the follower row alive so the public
     * follower count + discovery-feed inclusion don't change — only the
     * NEW_LISTING_FROM_SELLER bell/email fan-out is suppressed.
     *
     * Returns the updated SellerFollow row, or throws NotFoundException
     * when the user doesn't currently follow the seller.
     */
    @org.springframework.transaction.annotation.Transactional
    SellerFollow setNotificationsMuted(Long followerUserId, Long sellerUserId, boolean muted) {
        def row = repo.findByFollowerUserIdAndSellerUserId(followerUserId, sellerUserId)
            .orElseThrow { new com.sboxmarket.exception.NotFoundException('SellerFollow', sellerUserId) }
        row.notificationsMuted = muted
        repo.save(row)
    }

    /**
     * Home-page "From sellers you follow" rail — recent visible active
     * listings from every seller the given user follows. Returns an
     * empty list when the user follows nobody (signed-out or zero-
     * follows). Bounded to `limit` rows so a power follower with 200
     * sellers active doesn't ship a 10k-row payload on every home
     * render.
     */
    List<Listing> feedForFollower(Long followerUserId, int limit = 20) {
        if (followerUserId == null) return []
        def sellerIds = repo.findSellerIdsByFollower(followerUserId)
        if (sellerIds == null || sellerIds.isEmpty()) return []
        // An anonymous shop's listings aren't grouped under it anywhere
        // public; following it mustn't list them by name either.
        if (anonymousShopService != null) {
            def anon = anonymousShopService.anonymousAmong(sellerIds)
            if (!anon.isEmpty()) sellerIds = sellerIds.findAll { !anon.contains(it) }
            if (sellerIds.isEmpty()) return []
        }
        int cap = Math.max(1, Math.min(limit, 50))
        listingRepository.findActiveVisibleBySellerIds(
            sellerIds,
            org.springframework.data.domain.PageRequest.of(0, cap))
    }

    /**
     * Fanout called by SellService when a new listing is created.
     * Pushes one NEW_LISTING_FROM_SELLER notification per follower,
     * tolerating per-row push failures. No-op when the seller has no
     * followers yet.
     */
    /** Unfollow deletes the row, so unfollow/follow toggling pushed a fresh
     *  "New follower" every time. Hundreds of those filled the seller's bell
     *  and the per-user cap then trimmed their real unread notifications.
     *  One ping per follower per day. */
    static final long FOLLOW_PING_WINDOW_MS = 24L * 60L * 60L * 1000L

    private boolean followPingedRecently(Long sellerUserId, Long followerUserId) {
        if (notificationRepository == null) return false
        try {
            return notificationRepository.countRecentByKindAndRef(sellerUserId, 'SELLER_FOLLOWED',
                followerUserId, System.currentTimeMillis() - FOLLOW_PING_WINDOW_MS) > 0L
        } catch (Exception e) {
            log.debug("Follow-ping dedupe lookup failed: ${e.message}")
            return false
        }
    }

    void notifyFollowersOfNewListing(Listing listing) {
        if (listing?.sellerUserId == null) return
        // A listing waiting on its escrow deposit (PENDING_ESCROW) or a
        // hidden one can't be bought yet. SteamEscrowService calls this
        // again when the deposit lands and the listing goes ACTIVE.
        if (listing.status != 'ACTIVE' || Boolean.TRUE.equals(listing.hidden)) return
        // "<seller> just listed <item>" would name an anonymous shop's listing.
        if (anonymousShopService?.isAnonymous(listing.sellerUserId)) return
        def followers = repo.findBySellerUserId(listing.sellerUserId)
        if (followers.isEmpty()) return
        def sellerName = listing.sellerName ?: 'A seller you follow'
        def itemName = listing.item?.name ?: 'a new item'
        def body = "${itemName} · ${ListingAlertService.asks(listing)}".toString()
        // ?listing= outlines this seller's copy: the bare item page leads
        // with the cheapest one, often another seller's.
        def itemUrl = listing.item?.id != null ? "/item/${listing.item.id}?listing=${listing.id}".toString() : null
        // Filter out followers who muted this seller's listing pings
        // (V36 / batch 279). They stay in the follower count + the
        // discovery-feed inclusion, just don't get the bell + email.
        followers = followers.findAll { !Boolean.TRUE.equals(it.notificationsMuted) }
        if (followers.isEmpty()) return

        // Bulk fetch every non-muted follower's SteamUser row once so
        // both the push + email paths share the lookup AND we can skip
        // banned accounts (batch 314). Without this filter, a banned
        // user who had followed a hot seller pre-ban kept getting
        // "new listing" bell + email pings with no way to act on them.
        def followerIds = followers*.followerUserId.findAll { it != null }
        def usersById = [:]
        if (!followerIds.isEmpty()) {
            try {
                steamUserRepository.findAllById(followerIds).each { usersById[it.id] = it }
            } catch (Exception e) {
                log.warn("Follower bulk lookup failed; degrading to push-without-ban-check: ${e.message}")
            }
        }

        // Batch 345 — also skip followers who have blocked this seller.
        // A blocked follower can happen when a user follows a seller,
        // then later blocks them without unfollowing (blocking hides
        // listings, unfollowing stops pings; the two aren't the same).
        // Bulk-fetch the block set once; small per-fanout cost, O(1)
        // per-follower check afterwards.
        def blockedByFollower = [:] as Map<Long, Boolean>
        if (userBlockService != null && listing.sellerUserId != null) {
            followerIds.each { fid ->
                if (fid != null) {
                    try {
                        // Either direction: a seller who blocked a follower must stop
                        // pinging them too, just as follow() refuses them a new follow.
                        blockedByFollower[fid] = userBlockService.isBlocked(fid, listing.sellerUserId) ||
                            userBlockService.isBlocked(listing.sellerUserId, fid)
                    } catch (Exception e) {
                        // Fail-open — a block-check error shouldn't drop the fanout.
                        blockedByFollower[fid] = false
                    }
                }
            }
        }

        int sent = 0
        for (f in followers) {
            if (sent >= FANOUT_MAX) {
                log.info("Follower fanout capped at ${FANOUT_MAX} for seller ${listing.sellerUserId} (listing ${listing.id})")
                break
            }
            def follower = usersById[f.followerUserId]
            // Skip banned follower accounts entirely — no push, no email.
            if (follower != null && Boolean.TRUE.equals(follower.banned)) continue
            // Skip followers who have blocked this seller (batch 345).
            if (Boolean.TRUE.equals(blockedByFollower[f.followerUserId])) continue

            sent++
            Long uid = f.followerUserId
            def tell = { tellFollower(uid, follower, listing, sellerName, body, itemUrl) }
            def round = ListingAlertService.round()
            if (round == null) tell()
            else round.add(uid, new ListingAlertService.Reason(bucket: 'FOLLOWS',
                text: listing.sellerName ? "It is from ${sellerName}, a seller you follow.".toString() : 'It is from a seller you follow.',
                alone: tell,
                emailTurn: { takeEmailTurn(uid) },
                holdEmail: { holdForEmail(uid, listing.id) }))
        }
    }

    private void tellFollower(Long followerId, SteamUser follower, Listing listing, String sellerName,
                              String body, String itemUrl) {
        try {
            notificationService?.push(followerId, 'NEW_LISTING_FROM_SELLER',
                "${sellerName} just listed something", body, listing.id, itemUrl)
        } catch (Exception e) {
            log.warn("Follower notification failed for user ${followerId}: ${e.message}")
        }
        // Gated on the email preference: this is an engagement email.
        try {
            if (emailService == null || !emailService.canSendTo(follower, 'FOLLOWS')) return
            if (!takeEmailTurn(followerId)) {
                holdForEmail(followerId, listing.id)
                return
            }
            boolean auction = listing.listingType == 'AUCTION'
            emailService.sendNewListingFromSeller(follower.email, follower.displayName, sellerName,
                auction ? "${listing.item?.name} (${ListingAlertService.asks(listing)})".toString() : listing.item?.name,
                auction ? null : listing.price, itemUrl)
        } catch (Exception e) {
            log.warn("Follower listing email failed for user ${followerId}: ${e.message}")
        }
    }

    // ── Emails about followed shops, at most one an hour per buyer ──────
    // The first listing is emailed at once. What follows within the hour is
    // held and goes out as one email; a shop listing 200 items sent 200. The
    // bell still gets each one. Kept in memory: a restart drops the held list.

    static final long FOLLOW_EMAIL_WINDOW_MS = 60L * 60_000L
    private static final int MAX_HELD = 500

    private static class FollowMail {
        long sentAt
        Set<Long> held = new LinkedHashSet<>()
    }

    private final Map<Long, FollowMail> followMail = new LinkedHashMap<Long, FollowMail>(256, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<Long, FollowMail> e) { size() > 8192 }
    }

    private boolean takeEmailTurn(Long userId) {
        long now = System.currentTimeMillis()
        synchronized (followMail) {
            def m = followMail.get(userId)
            if (m != null && (now - m.sentAt < FOLLOW_EMAIL_WINDOW_MS || !m.held.isEmpty())) return false
            followMail.put(userId, new FollowMail(sentAt: now))
            return true
        }
    }

    private void holdForEmail(Long userId, Long listingId) {
        if (listingId == null) return
        synchronized (followMail) {
            def m = followMail.computeIfAbsent(userId) { new FollowMail(sentAt: System.currentTimeMillis()) }
            if (m.held.size() < MAX_HELD) m.held << listingId
        }
    }

    @Scheduled(fixedDelay = 300_000L, initialDelay = 300_000L)
    void sendHeldFollowEmails() { sendHeldFollowEmails(System.currentTimeMillis()) }

    void sendHeldFollowEmails(long now) {
        Map<Long, List<Long>> due = [:]
        synchronized (followMail) {
            followMail.entrySet().removeIf { now - it.value.sentAt >= FOLLOW_EMAIL_WINDOW_MS && it.value.held.isEmpty() }
            followMail.each { uid, m ->
                if (now - m.sentAt < FOLLOW_EMAIL_WINDOW_MS) return
                due[uid] = m.held as List<Long>
                m.held = new LinkedHashSet<>()
                m.sentAt = now
            }
        }
        due.each { uid, ids ->
            try { sendHeld(uid, ids) }
            catch (Exception e) { log.warn("Held follow email failed for user ${uid}: ${e.message}") }
        }
    }

    /** An hour has passed, so everything is checked again: what sold, who was
     *  unfollowed, muted or blocked, and which shop went anonymous. */
    private void sendHeld(Long userId, List<Long> listingIds) {
        def user = steamUserRepository.findById(userId).orElse(null)
        if (emailService == null || user == null || Boolean.TRUE.equals(user.banned) ||
            !emailService.canSendTo(user, 'FOLLOWS')) return
        def live = listingRepository.findAllById(listingIds).findAll {
            it.status == 'ACTIVE' && !Boolean.TRUE.equals(it.hidden) && it.sellerUserId != null
        }
        def shops = live.groupBy { it.sellerUserId }.findAll { Long sellerId, rows ->
            def follow = repo.findByFollowerUserIdAndSellerUserId(userId, sellerId).orElse(null)
            follow != null && !Boolean.TRUE.equals(follow.notificationsMuted) &&
                !anonymousShopService?.isAnonymous(sellerId) &&
                !userBlockService?.isBlocked(userId, sellerId) && !userBlockService?.isBlocked(sellerId, userId)
        }
        if (shops.isEmpty()) return
        emailService.sendFollowedShopsNews(user.email, user.displayName, shops.collect { Long sellerId, rows ->
            [seller: rows[0].sellerName ?: 'A seller you follow', url: "/stall/${sellerId}".toString(),
             items: rows.collect { "${it.item?.name ?: 'New item'} — ${ListingAlertService.asks(it)}".toString() }]
        })
    }
}

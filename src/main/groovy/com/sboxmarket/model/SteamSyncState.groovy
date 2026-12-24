package com.sboxmarket.model

import jakarta.persistence.*

/** Single row (id 1): how long Steam's rate limit keeps the price follower
 *  away. Persisted so a restart does not go straight back and ask again. */
@Entity
@Table(name = "steam_sync_state")
class SteamSyncState {

    static final Long SINGLETON_ID = 1L

    @Id
    Long id = SINGLETON_ID

    @Column(name = "blocked_until", nullable = false)
    Long blockedUntil = 0L

    @Column(name = "consecutive_blocks", nullable = false)
    Integer consecutiveBlocks = 0

    @Column(name = "updated_at", nullable = false)
    Long updatedAt = 0L
}

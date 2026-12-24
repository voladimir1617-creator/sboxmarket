package com.sboxmarket.model

import com.fasterxml.jackson.annotation.JsonIgnore
import jakarta.persistence.*

/**
 * What Steam quoted for an item on one UTC day (the last answer of that day).
 * Kept apart from {@link PriceHistory}, which is SkinBox sales only, so neither
 * chart can pass one market's numbers off as the other's.
 */
@Entity
@Table(name = "steam_price_history",
       uniqueConstraints = @UniqueConstraint(name = "uq_steam_price_history_item_day",
                                             columnNames = ["item_id", "utc_day"]))
class SteamPricePoint {

    static final long DAY_MS = 86_400_000L

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    @JsonIgnore
    Long id

    @JsonIgnore
    @Column(name = "item_id", nullable = false)
    Long itemId

    /** Days since 1970-01-01 UTC. */
    @Column(name = "utc_day", nullable = false)
    Long utcDay

    /** The reference price that day; null when Steam showed only an ask. */
    @Column(precision = 19, scale = 2)
    BigDecimal reference

    @Column(precision = 19, scale = 2)
    BigDecimal lowest

    @Column(precision = 19, scale = 2)
    BigDecimal median

    @Column
    Integer volume

    @Column(name = "recorded_at", nullable = false)
    Long recordedAt
}

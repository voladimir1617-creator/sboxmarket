package com.sboxmarket.model

import jakarta.persistence.*
import jakarta.validation.constraints.*
import com.fasterxml.jackson.annotation.JsonIgnore
import com.fasterxml.jackson.annotation.JsonInclude
import com.fasterxml.jackson.annotation.JsonIgnoreProperties
import com.sboxmarket.service.SteamPriceRules

// Only the changed columns are written: a listing save updating the floor must
// not write back an older Steam quote, sold count or view count.
@org.hibernate.annotations.DynamicUpdate
@Entity
@Table(name = "items")
@JsonIgnoreProperties(["hibernateLazyInitializer", "handler"])
class Item {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    Long id

    @NotBlank
    @Column(nullable = false)
    String name

    @NotBlank
    @Column(nullable = false)
    String category  // Clothing, Hats, Accessories, Workshop

    @NotBlank
    @Column(nullable = false)
    String rarity    // Limited, Off-Market, Standard

    @Column(length = 500)
    String imageUrl

    @Column(nullable = false)
    String iconEmoji = "👕"

    @Column(nullable = false)
    String accentColor = "#1a1a2a"

    @Column(nullable = false)
    Integer supply = 0

    @Column(nullable = false)
    Integer totalSold = 0

    /** Per-item view counter — bumped atomically on every GET /api/items/{id}
     *  read. Drives the "👁 N views" social-proof chip on ItemModal alongside
     *  watcher-count + buy-order-count. Null-default 0 so pre-V46 rows still
     *  hydrate cleanly. Added in V46 / batch 409. */
    @Column(name = 'view_count', nullable = false)
    Long viewCount = 0L

    // Explicit precision = 19, scale = 2 matches every other money column
    // in the project (Wallet.balance, Listing.price, Transaction.amount,
    // Offer.amount, Trade.price, Bid.amount, BuyOrder.maxPrice,
    // TradeProtection.feeAmount, etc.). The DB column is NUMERIC(19,2)
    // via V1__baseline.sql so the live impact is already zero (Postgres
    // clamps on write), but the annotation drift was a code-smell the
    // Hibernate DDL exporter or a future `ddl-auto=update` would
    // surface. Pinned by ItemBigDecimalPrecisionSpec.
    @Column(nullable = false, precision = 19, scale = 2)
    BigDecimal lowestPrice = BigDecimal.ZERO

    /** True when {@code lowestPrice} is an auction's bid, because no copy is for
     *  sale at a fixed price. Worked out per response, never stored; absent
     *  otherwise. Pages label such a price "Bid". */
    @Transient
    @JsonInclude(JsonInclude.Include.NON_NULL)
    Boolean priceIsBid

    // ── Steam Community Market ──────────────────────────────────────
    // Written by SteamMarketPriceService only (see SteamPriceRules for how
    // the reference is chosen). Never a SkinBox price, never invented.

    /** The Steam reference price. READ THROUGH {@link #getSteamPrice}: it is
     *  null unless the quote is fresh, so every "% below Steam" computed from
     *  it, here or in the browser, disappears when the quote goes out of date.
     *  {@link #getSteamReference} gives the last known one with its age. */
    @Column(precision = 19, scale = 2)
    BigDecimal steamPrice

    /** Cheapest ask on Steam at {@code steamUpdatedAt}. */
    @Column(name = "steam_lowest", precision = 19, scale = 2)
    BigDecimal steamLowest

    /** Median Steam sale over the 24h before {@code steamUpdatedAt}. */
    @Column(name = "steam_median", precision = 19, scale = 2)
    BigDecimal steamMedian

    /** Steam sales over the 24h before {@code steamUpdatedAt}. */
    @Column(name = "steam_volume")
    Integer steamVolume

    /** When Steam gave us the figures above (epoch ms). */
    @Column(name = "steam_updated_at")
    Long steamUpdatedAt

    /** When Steam last gave any clear answer, "not listed" included. */
    @JsonIgnore
    @Column(name = "steam_checked_at")
    Long steamCheckedAt

    /** PRICED, ASK_ONLY, NOT_LISTED, or null when Steam was never asked. */
    @Column(name = "steam_status", length = 16)
    String steamStatus

    /** "Not listed" answers in a row; one alone does not wipe a price. */
    @JsonIgnore
    @Column(name = "steam_misses")
    Integer steamMisses

    @Column(nullable = false)
    Integer trendPercent = 0  // +/- percent change 30d

    @Column(nullable = false)
    Boolean isListed = false

    @Column(name = "created_at", nullable = false)
    Long createdAt = System.currentTimeMillis()

    /** The Steam reference if it is fresh enough to compare with, else null. */
    BigDecimal getSteamPrice() { isSteamStale() ? null : this.@steamPrice }

    /** 30-day change of the Steam reference. Like the price itself, it says
     *  nothing once the quote is out of date. */
    Integer getTrendPercent() { isSteamStale() ? 0 : this.@trendPercent }

    /** A price set by hand (admin override) is current as of now. */
    void setSteamPrice(BigDecimal value) {
        this.@steamPrice = value
        this.@steamUpdatedAt = value == null ? null : System.currentTimeMillis()
        this.@steamStatus = value == null ? null : SteamPriceRules.PRICED
    }

    /** The last known Steam reference, however old; pair it with
     *  {@code steamUpdatedAt}. Null when its age is unknown. */
    BigDecimal getSteamReference() { this.@steamUpdatedAt == null ? null : this.@steamPrice }

    /** True when there is no quote, or it is too old to compare with. */
    boolean isSteamStale() { SteamPriceRules.isStale(this.@steamUpdatedAt, System.currentTimeMillis()) }
}

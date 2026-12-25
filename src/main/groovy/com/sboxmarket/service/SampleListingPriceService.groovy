package com.sboxmarket.service

import com.sboxmarket.SboxMarketApplication
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.core.env.Environment
import org.springframework.stereotype.Service

import java.math.RoundingMode

/**
 * Keeps the demo seed's sample listings near the live Steam price. They start
 * from a recorded snapshot, and a hoodie "on sale" at $6 beside a $17 Steam
 * price makes the whole site look made up.
 *
 * Only where demo data was asked for, and only listings
 * {@link SeedService#isSampleListing} recognises: never a person's listing,
 * and never one with a bid or an open offer. A sample already in a believable
 * range stays where it is, so prices do not jump with every quote.
 */
@Service
@Slf4j
class SampleListingPriceService {

    static final BigDecimal LOWEST_SHARE  = new BigDecimal('0.75')
    static final BigDecimal HIGHEST_SHARE = new BigDecimal('1.25')

    @Autowired ListingRepository listingRepository
    @Autowired SteamUserRepository steamUserRepository
    @Autowired(required = false) ListingFloorRefreshService listingFloorRefreshService
    @Autowired Environment environment

    /** 0.84 to 1.02 of Steam, fixed per listing so an item keeps a spread. */
    static BigDecimal target(Long listingId, BigDecimal steam) {
        def share = new BigDecimal('0.84') + new BigDecimal((int) (listingId * 7 % 19)).movePointLeft(2)
        (steam * share).setScale(2, RoundingMode.HALF_UP).max(new BigDecimal('0.01'))
    }

    /** @return how many sample listings moved */
    int followSteam(Long itemId, BigDecimal steam) {
        if (itemId == null || steam == null || steam <= BigDecimal.ZERO) return 0
        if (!SboxMarketApplication.demoSeedRequested(environment)) return 0
        try {
            int moved = 0
            listingRepository.findUntouchedActive(itemId).each { l ->
                if (l.price >= steam * LOWEST_SHARE && l.price <= steam * HIGHEST_SHARE) return
                def owner = l.sellerUserId == null ? null : steamUserRepository.findById(l.sellerUserId).orElse(null)
                if (!SeedService.isSampleListing(l, owner?.steamId64)) return
                def price = target(l.id, steam)
                if (price != l.price) moved += listingRepository.repriceSample(l.id, l.price, price)
            }
            if (moved > 0) listingFloorRefreshService?.refreshItem(itemId)
            return moved
        } catch (Exception e) {
            log.warn("Sample listings of item ${itemId} not repriced: ${e.message}")
            return 0
        }
    }
}

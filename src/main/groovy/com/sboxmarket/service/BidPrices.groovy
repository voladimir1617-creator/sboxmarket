package com.sboxmarket.service

import com.sboxmarket.model.Item
import com.sboxmarket.repository.ListingRepository

/**
 * An item with nothing but auctions carries its lowest bid as `lowestPrice`.
 * Shown bare, that figure read as a price anyone could pay. This marks those
 * items so the page can write "Bid" beside it.
 */
class BidPrices {

    static List<Item> mark(ListingRepository listings, List<Item> items) {
        def priced = (items ?: []).findAll { it?.id != null && it.isListed && it.lowestPrice != null && it.lowestPrice > 0 }
        if (priced) {
            def bids = (listings?.auctionOnlyItemIds(priced*.id) ?: []) as Set
            priced.each { it.priceIsBid = bids.contains(it.id) ? true : null }
        }
        items
    }
}

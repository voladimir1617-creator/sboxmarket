package com.sboxmarket.util

import com.sboxmarket.model.Listing

/** Listings only their seller, the people already in them and staff may see. */
class ListingSight {

    /** Pulled by the seller, or still waiting for its item to reach the bot:
     *  GET /api/listings/{id} answers 404 for these, so no other public answer
     *  may give away their price, bids or offers. */
    static boolean offMarket(Listing l) {
        l != null && (Boolean.TRUE.equals(l.hidden) || l.status == 'PENDING_ESCROW')
    }
}

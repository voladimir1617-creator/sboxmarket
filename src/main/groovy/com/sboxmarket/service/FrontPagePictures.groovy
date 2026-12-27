package com.sboxmarket.service

import com.sboxmarket.model.Listing
import org.springframework.stereotype.Component

/**
 * Picture addresses of the listings last picked for the front page, noted each
 * time the listings API answers that read, so the page can name its pictures
 * without a query of its own. Addresses only: a pick that has sold since costs
 * one picture swapped a moment later, never an old price or a dead link.
 * Empty after a restart until the first visitor's read.
 */
@Component
class FrontPagePictures {

    private volatile List<String> last = [].asImmutable()

    /** Same choice as the shop window in app.js: Buy Now copies before auctions, three. */
    void remember(List<Listing> picks) {
        def withItem = (picks ?: []).findAll { it?.item }
        def (auctions, buyNow) = withItem.split { it.listingType == 'AUCTION' }
        def urls = (buyNow + auctions).take(3)*.item*.imageUrl
        // One without a usable picture would shift the others onto the wrong plate.
        last = (urls.every { it ==~ /(?i)https:\/\/\S+/ } ? urls : []).asImmutable()
    }

    List<String> addresses() { last }

    private volatile List<String> market = [].asImmutable()

    /** The first cards of the unfiltered market, dearest first, chosen like
     *  dedupedListings in app.js: one card per item, its cheapest copy. */
    void rememberMarket(List<Listing> rows) {
        def cheapest = (rows ?: []).findAll { it?.item }.groupBy { it.item.id }.values()
            .collect { copies -> copies.min { shownPrice(it) } }
        market = cheapest.sort { -shownPrice(it) }.take(2)*.item*.imageUrl.findAll().asImmutable()
    }

    List<String> marketAddresses() { market }

    /** What a card shows: an auction's top bid once there is one, else the price. */
    static BigDecimal shownPrice(Listing l) {
        (l.listingType == 'AUCTION' && l.currentBid ? l.currentBid : l.price) ?: BigDecimal.ZERO
    }
}

package com.sboxmarket.exception

import com.sboxmarket.util.MoneyText
import org.springframework.http.HttpStatus

/** Resource state prevents the requested action (e.g. listing already sold). */
class ConflictException extends ApiException {
    ConflictException(String code, String message) {
        super(HttpStatus.CONFLICT, code, message)
    }
}

class InsufficientBalanceException extends ApiException {
    final BigDecimal required
    final BigDecimal available
    /** Part of the balance backing auctions the user is winning, if any. */
    final BigDecimal onBids

    InsufficientBalanceException(BigDecimal required, BigDecimal available, BigDecimal onBids = null) {
        super(HttpStatus.PAYMENT_REQUIRED, "INSUFFICIENT_BALANCE",
              onBids != null
                  ? "Insufficient balance: need ${MoneyText.usd(required)}, have ${MoneyText.usd(available)} free. ${MoneyText.usd(onBids)} is backing auctions you're winning."
                  : "Insufficient balance: need ${MoneyText.usd(required)}, have ${MoneyText.usd(available)}")
        this.required = required
        this.available = available
        this.onBids = onBids
    }

    /** For someone other than the wallet's owner: no amounts. */
    protected InsufficientBalanceException(String message) {
        super(HttpStatus.PAYMENT_REQUIRED, "INSUFFICIENT_BALANCE", message)
        this.required = null
        this.available = null
        this.onBids = null
    }
}

class ListingNotAvailableException extends ApiException {
    ListingNotAvailableException(Long listingId) {
        super(HttpStatus.CONFLICT, "LISTING_NOT_AVAILABLE",
              "Listing ${listingId} is no longer available")
    }
}

class OfferNotPendingException extends ApiException {
    OfferNotPendingException(Long offerId, String status) {
        super(HttpStatus.CONFLICT, "OFFER_NOT_PENDING",
              REASON[status] ?: 'This offer is closed.')
    }

    /** Shown as it stands to whoever pressed the button too late. */
    private static final Map<String, String> REASON = [
        ACCEPTED : 'This offer was already accepted.',
        REJECTED : 'This offer was already declined.',
        COUNTERED: 'This offer already has a counter-offer.',
        CANCELLED: 'This offer was cancelled.',
        EXPIRED  : 'This offer is closed. It ran out of time or the item is no longer for sale.'
    ]
}

/** A seller accepted an offer the buyer can't cover. The seller learns that,
 *  not what is in the buyer's wallet. */
class BuyerCannotPayException extends InsufficientBalanceException {
    BuyerCannotPayException() {
        super("The buyer can't cover this offer right now, so it was closed. We told them to top up and offer again.")
    }
}

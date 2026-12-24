package com.sboxmarket.exception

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
                  ? "Insufficient balance: need \$${required}, have \$${available} free. \$${onBids} is backing auctions you're winning."
                  : "Insufficient balance: need \$${required}, have \$${available}")
        this.required = required
        this.available = available
        this.onBids = onBids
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
              "Offer ${offerId} is no longer pending (status: ${status})")
    }
}

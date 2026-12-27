package com.sboxmarket.exception

import org.springframework.http.HttpStatus

/** The connection was lost while a purchase was being saved, and it can't be
 *  seen whether it was. A 500, not a 4xx: LostReplyFilter takes a 4xx for
 *  "nothing was changed". The page knows REQUEST_UNKNOWN as "can't tell". */
class SaleUnconfirmedException extends ApiException {
    SaleUnconfirmedException(boolean trade, Throwable cause, boolean sellerAsks = false) {
        super(HttpStatus.INTERNAL_SERVER_ERROR, 'REQUEST_UNKNOWN',
              sellerAsks
              ? 'We could not confirm this sale, so the buyer may have been charged. Check Trades before you try again.'
              : "We could not confirm this purchase, so you may have been charged. Check ${trade ? 'Trades' : 'your Platform Inventory (Sell page)'} before you try again.".toString(), cause)
    }

    /** Anything but a plain purchase says in its own words what may have happened. */
    SaleUnconfirmedException(String words, Throwable cause) {
        super(HttpStatus.INTERNAL_SERVER_ERROR, 'REQUEST_UNKNOWN', words, cause)
    }

    /** Known not to be saved, but not without effect: {@code words} say what stays. */
    SaleUnconfirmedException(String code, String words, Throwable cause) {
        super(HttpStatus.INTERNAL_SERVER_ERROR, code, words, cause)
    }
}

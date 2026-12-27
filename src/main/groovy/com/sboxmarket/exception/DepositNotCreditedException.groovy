package com.sboxmarket.exception

/**
 * A deposit that cannot be credited, with what to tell the customer about
 * their money. Still an IllegalStateException: the Stripe webhook answers 200
 * to those, because sending the same event again changes nothing.
 */
class DepositNotCreditedException extends IllegalStateException {
    /** Left the checkout, or the card was refused. */
    static final String NOT_PAID   = 'DEPOSIT_NOT_PAID'
    /** Paid with a method the bank takes days to confirm. */
    static final String PROCESSING = 'DEPOSIT_PROCESSING'
    /** Paid, but not what this deposit was for: a person has to look. */
    static final String REVIEW     = 'DEPOSIT_NEEDS_REVIEW'

    final String code

    DepositNotCreditedException(String code, String message) {
        super(message)
        this.code = code
    }

    String customerMessage(Long txId) {
        switch (code) {
            case PROCESSING: return 'Your bank is still processing this payment. It is added to your balance as soon as it clears. ' +
                'You do not need to pay again.'
            case REVIEW: return 'We have not added this payment to your balance because it does not match the deposit you started. ' +
                "Open a support ticket${txId ? " and quote deposit #${txId}" : ''}, and we will sort it out."
            default: return 'This deposit was not paid, so nothing was added to your balance.'
        }
    }
}

package com.sboxmarket.util

import com.sboxmarket.model.Transaction

/**
 * What the account owner reads in place of a note staff wrote for each other.
 *
 * The stored rows keep the note: staff read it on the user's transactions and
 * in the audit log. The owner's own screens (wallet history, its CSV, the
 * security feed and the data export) go through here, so rows written before this existed are
 * covered too.
 */
class StaffNotes {

    static final String GOODWILL = 'Goodwill credit from SkinBox support'
    static final String ADJUSTED = 'Wallet adjusted by SkinBox staff'
    static final String CONTACT  = 'Open a support ticket if you have a question about it.'

    private static final String CLEARED = ' — DISPUTE_CLEARED by admin ('

    /** The row as its owner should see it: a copy when the text differs, never an edit of the saved row. */
    static Transaction forOwner(Transaction tx) {
        def text = description(tx?.type, tx?.description)
        def ref = reference(tx?.type, tx?.stripeReference)
        if (tx == null || (text == tx.description && ref == tx.stripeReference)) return tx
        new Transaction(id: tx.id, walletId: tx.walletId, type: tx.type, status: tx.status, amount: tx.amount,
            feeAmount: tx.feeAmount, currency: tx.currency, stripeReference: ref, description: text,
            listingId: tx.listingId, createdAt: tx.createdAt, updatedAt: tx.updatedAt)
    }

    /** The same list back when no row needs rewording. */
    static List<Transaction> forOwner(List<Transaction> rows) {
        def shown = rows.collect { forOwner(it) }
        (0..<rows.size()).every { shown[it].is(rows[it]) } ? rows : shown
    }

    static String description(String type, String stored) {
        if (stored == null) return null
        if (type in ['ADJUSTMENT_CREDIT', 'ADJUSTMENT_DEBIT']) {
            if (stored.startsWith('CSR goodwill by ')) return GOODWILL
            if (stored.startsWith('Admin adjustment')) return ADJUSTED
        }
        if (type == 'DEPOSIT') {
            stored = stored.replaceAll(/ \[pi:[^\]]*\]/, '')
                .replaceFirst(/ — expired$/, ' — not paid in time')
                .replaceFirst(/ — async_payment_failed$/, ' — your bank did not complete the payment')
        }
        int at = stored.indexOf(CLEARED)
        at < 0 ? stored : stored.substring(0, at) + ' — dispute cleared by staff'
    }

    /** Staff adjustments store who made them (`csr_2`, `admin_1`), which the daily caps add up by. */
    static String reference(String type, String stored) {
        type in ['ADJUSTMENT_CREDIT', 'ADJUSTMENT_DEBIT'] && stored ==~ /(csr|admin)(_\d+)?/ ? null : stored
    }

    /** Events that only tell the owner staff reviewed, flagged or noted something. */
    static boolean staffOnly(String eventType) {
        eventType in ['LISTING_FLAGGED', 'LISTING_REPORTS_DISMISSED', 'ADMIN_NOTES_UPDATED', 'EARLY_FRAUD_WARNING']
    }

    /** Audit summaries as the owner reads them, for the events whose text ends in a staff note. */
    static String auditSummary(String eventType, String summary) {
        switch (eventType) {
            case 'TWOFA_RESET':     return 'SkinBox staff turned off two-step sign-in on your account'
            case 'DISPUTE_CLEARED': return 'SkinBox staff lifted the chargeback hold on a deposit'
            case 'CSR_CREDIT':      return GOODWILL
            case 'ADMIN_CREDIT':    return ADJUSTED
            case 'REVIEW_DELETED_STAFF': return 'SkinBox staff removed a review from your stall'
            default:                return summary
        }
    }
}

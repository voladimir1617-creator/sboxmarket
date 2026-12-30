package com.sboxmarket.config

import com.sboxmarket.model.Wallet
import org.springframework.orm.ObjectOptimisticLockingFailureException

/**
 * A buyer who buys two things at once pays twice from one wallet row, and the
 * second purchase loses that row to the first. Nothing was sold or charged and
 * the listing has not changed, so the purchase is simply made again.
 *
 * Only for a purchase known to be rolled back, at a price the buyer agreed to
 * and that still stands: anything else keeps the loss and is told to the buyer.
 * The new try reads the listing and the wallet afresh and runs every check, so
 * a listing that was sold meanwhile, to this buyer or another, is refused.
 */
class WalletRace {

    static final int TRIES = 5
    static final String BUSY =
        'Another payment from your wallet was going through at the same moment. You were not charged for this one. Try again.'

    static final String BUYER_BUSY =
        "Another payment from the buyer's wallet was going through at the same moment. Nobody was charged and the offer is still open. Try again."

    static boolean lostWallet(Throwable e) {
        e instanceof ObjectOptimisticLockingFailureException && e.persistentClassName == Wallet.name
    }

    /** @param agreed   the price the buyer saw, or null when he sent none: then one try only
     *  @param priceNow the listing's price, or null when it is no longer for sale */
    static <T> T again(BigDecimal agreed, Closure<BigDecimal> priceNow, Closure<T> sale) {
        for (int i = 1; ; i++) {
            try {
                return sale()
            } catch (ObjectOptimisticLockingFailureException lost) {
                if (agreed == null || i >= TRIES || !lostWallet(lost)) throw lost
                Thread.sleep(20L * i + new Random().nextInt(30))
                def now = priceNow()
                if (now == null || now.compareTo(agreed) != 0) throw lost
            }
        }
    }
}

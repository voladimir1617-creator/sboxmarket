package com.sboxmarket.service

import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Transaction
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import org.springframework.data.domain.PageRequest

/**
 * Staff queues show each user's past chargebacks and a frozen wallet. Reading
 * a wallet and up to 500 transactions for every user of a 500-row queue took
 * thousands of queries, to say "none" for nearly all of them.
 */
class WalletSignals {

    /** Of these users, the ids with a frozen wallet or a deposit that was ever
     *  disputed: the only ones worth reading in full. All of them when the
     *  database couldn't say. */
    static Set<Long> worthReading(Collection<SteamUser> users, WalletRepository wallets, TransactionRepository transactions) {
        Map<String, Long> idByWallet = (users ?: []).collectEntries { [("steam_" + it.steamId64): it.id] }
        if (idByWallet.isEmpty()) return [] as Set<Long>
        def names = idByWallet.keySet()
        def disputed = transactions.walletsWithDisputedDeposits(names)
        def frozen = wallets.frozenAmong(names)
        if (disputed == null || frozen == null) return idByWallet.values() as Set<Long>
        (disputed + frozen).collect { idByWallet[it] } as Set<Long>
    }

    /** How many rows the staff screens read back per wallet. */
    static final int SCAN = 500

    /** Deposits of this wallet that are or once were disputed, over its whole
     *  life. The newest rows answer for nearly every wallet; one with more is
     *  counted in the database, or an old chargeback dropped out of the figure
     *  after 500 newer transactions. */
    static long lifetimeDisputes(TransactionRepository transactions, Long walletId) {
        lifetimeDisputes(transactions, walletId,
            transactions.findByWalletIdOrderByCreatedAtDesc(walletId, PageRequest.of(0, SCAN)))
    }

    /** @param newest the wallet's newest {@link #SCAN} rows, already read */
    static long lifetimeDisputes(TransactionRepository transactions, Long walletId, List<Transaction> newest) {
        if (newest != null && newest.size() >= SCAN) return transactions.countEverDisputedDeposits(walletId)
        (newest ?: []).count { t ->
            t.type == 'DEPOSIT' && (t.status == 'DISPUTED' || (t.description ?: '').contains('DISPUTE_CLEARED'))
        } as long
    }
}

package com.sboxmarket.service

import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository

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
}

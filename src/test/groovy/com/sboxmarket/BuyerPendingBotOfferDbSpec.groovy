package com.sboxmarket

import com.sboxmarket.model.SteamDeliveryAttempt
import com.sboxmarket.model.Trade
import com.sboxmarket.repository.SteamDeliveryAttemptRepository
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.service.SteamBotResult
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * The avatar menu counted a purchase whose bot offer was declined as waiting
 * on the buyer; the Trades tab did not, since there is nothing to confirm.
 */
@SpringBootTest
@ActiveProfiles("test")
class BuyerPendingBotOfferDbSpec extends Specification {

    @Autowired TradeRepository tradeRepository
    @Autowired SteamDeliveryAttemptRepository attemptRepository

    List<Long> tradeIds = []
    List<Long> attemptIds = []
    long buyer = 710_000_000_000L + System.nanoTime() % 1_000_000_000L

    def cleanup() {
        attemptRepository.deleteAllById(attemptIds)
        tradeRepository.deleteAllById(tradeIds)
    }

    /** A trade waiting on the buyer, with these bot offer states, oldest first. */
    private void trade(String... offerStates) {
        def id = tradeRepository.save(new Trade(listingId: buyer + tradeIds.size(), itemId: 1L, itemName: 'Badge Hat',
                buyerUserId: buyer, sellerUserId: buyer + 1, price: 5.00G, state: 'PENDING_BUYER_CONFIRM')).id
        tradeIds << id
        offerStates.eachWithIndex { st, i ->
            attemptIds << attemptRepository.save(new SteamDeliveryAttempt(tradeId: id, steamOfferId: "o$id-$i",
                    offerState: st, phase: 'POLL', success: true, createdAt: 1000L + i)).id
        }
    }

    def "only a purchase the buyer can confirm counts"() {
        given:
        trade()                        // sent by hand
        trade('accepted')
        trade('declined', 'active')    // a new offer replaced the declined one
        SteamBotResult.TERMINAL_FAILURE_STATES.each { trade('active', it) }

        expect:
        tradeRepository.countBuyerPending(buyer) == 3L
    }
}

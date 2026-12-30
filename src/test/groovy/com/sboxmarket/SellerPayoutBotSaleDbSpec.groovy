package com.sboxmarket

import com.sboxmarket.model.EscrowedItem
import com.sboxmarket.model.SteamDeliveryAttempt
import com.sboxmarket.model.Trade
import com.sboxmarket.repository.EscrowedItemRepository
import com.sboxmarket.repository.SteamDeliveryAttemptRepository
import com.sboxmarket.repository.TradeRepository
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * My Stall promised "paid into your wallet by" a date for a bot sale the buyer
 * had declined. The sweep pays nobody then: it hands the trade to staff.
 */
@SpringBootTest
@ActiveProfiles("test")
class SellerPayoutBotSaleDbSpec extends Specification {

    @Autowired TradeRepository tradeRepository
    @Autowired SteamDeliveryAttemptRepository attemptRepository
    @Autowired EscrowedItemRepository escrowRepository

    List<Long> tradeIds = []
    List<Long> attemptIds = []
    List<Long> escrowIds = []
    long seller = 720_000_000_000L + System.nanoTime() % 1_000_000_000L

    def cleanup() {
        attemptRepository.deleteAllById(attemptIds)
        tradeRepository.deleteAllById(tradeIds)
        escrowRepository.deleteAllById(escrowIds)
    }

    private Trade sale(String state, boolean bot, String... offerStates) {
        long listing = seller + tradeIds.size()
        def t = tradeRepository.save(new Trade(listingId: listing, itemId: 1L, itemName: 'Payout Hat',
                buyerUserId: seller + 1, sellerUserId: seller, price: 5.00G, state: state))
        tradeIds << t.id
        if (bot) escrowIds << escrowRepository.save(new EscrowedItem(listingId: listing, sellerUserId: seller,
                assetId: "a$listing", marketHashName: 'Payout Hat', custodyState: EscrowedItem.IN_CUSTODY)).id
        offerStates.eachWithIndex { st, i ->
            attemptIds << attemptRepository.save(new SteamDeliveryAttempt(tradeId: t.id, steamOfferId: "p${t.id}-$i",
                    offerState: st, phase: 'POLL', success: true, createdAt: 1000L + i)).id
        }
        tradeRepository.findById(t.id).get()
    }

    def "a bot offer nobody accepted gives no payout date (#offers)"() {
        when:
        sale('PENDING_BUYER_CONFIRM', true, *offers)

        then:
        (tradeRepository.earliestPendingConfirmForSeller(seller) != null) == dated

        where:
        offers               || dated
        ['active']           || false
        ['active', 'declined'] || false
        ['active', 'accepted'] || true
    }

    def "a sale sent by hand keeps its date, and only the bot's sales are counted as the bot's"() {
        given:
        sale('PENDING_BUYER_CONFIRM', true, 'declined')
        def byHand = sale('PENDING_BUYER_CONFIRM', false)
        sale('PENDING_SELLER_SEND', true)
        sale('VERIFIED', true, 'accepted')

        expect:
        tradeRepository.earliestPendingConfirmForSeller(seller) == byHand.updatedAt
        tradeRepository.countBotSalesOpen(seller) == 2L
    }
}

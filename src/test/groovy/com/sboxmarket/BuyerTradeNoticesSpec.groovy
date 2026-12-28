package com.sboxmarket

import com.sboxmarket.model.Trade
import com.sboxmarket.model.Transaction
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.TradeRepository
import com.sboxmarket.repository.TransactionRepository
import com.sboxmarket.repository.WalletRepository
import com.sboxmarket.service.NotificationService
import com.sboxmarket.service.TextSanitizer
import com.sboxmarket.service.TradeProtectionService
import com.sboxmarket.service.TradeService
import com.sboxmarket.service.security.AdminAuthorization
import com.sboxmarket.service.security.BanGuard
import spock.lang.Specification

/**
 * Every buyer bell after a purchase says where the money is and what happens
 * if nobody acts. Found by walking the states on 2026-12-25: a purchase paid
 * out to the seller after 8 silent days rang "Trade verified" with no text,
 * and the "offer sent" bell never mentioned that silence pays the seller.
 */
class BuyerTradeNoticesSpec extends Specification {

    TradeRepository        tradeRepository        = Mock()
    WalletRepository       walletRepository       = Mock()
    TransactionRepository  transactionRepository  = Mock()
    NotificationService    notificationService    = Mock()
    TradeProtectionService tradeProtectionService = Mock()
    TextSanitizer          textSanitizer          = Mock() { medium(_) >> { String s -> s } }

    TradeService service = new TradeService(
        tradeRepository: tradeRepository, walletRepository: walletRepository,
        transactionRepository: transactionRepository, notificationService: notificationService,
        tradeProtectionService: tradeProtectionService, banGuard: Mock(BanGuard),
        adminAuthorization: Mock(AdminAuthorization), textSanitizer: textSanitizer,
        autoReleaseDays: 8L, sellerResponseDays: 3L)

    def setup() {
        tradeRepository.save(_) >> { Trade x -> x }
        walletRepository.findById(_) >> { Long id -> Optional.of(new Wallet(id: id, balance: 0.00G, currency: 'USD')) }
        walletRepository.save(_) >> { Wallet w -> w }
        transactionRepository.save(_) >> { Transaction tx -> tx }
    }

    private Trade trade(String state) {
        def t = new Trade(id: 7L, listingId: 100L, itemId: 1L, itemName: 'Wizard Hat', buyerUserId: 10L,
            buyerWalletId: 500L, sellerUserId: 20L, sellerWalletId: 600L, price: 50.00G, feeAmount: 1.00G, state: state)
        tradeRepository.findById(7L) >> Optional.of(t)
        t
    }

    def "a payment released because the buyer stayed silent says so"() {
        given:
        def t = trade('PENDING_BUYER_CONFIRM')
        tradeRepository.findPendingConfirmOlderThan(_) >> [t]

        when:
        service.sweepPendingConfirm()

        then:
        1 * notificationService.safePush(10L, 'TRADE_VERIFIED', 'Trade verified · Wizard Hat',
            "You didn't confirm or open a dispute within 8 days, so \$49.00 was released from escrow to the seller.", 7L, _)
    }

    def "the offer-sent bell gives the automatic release"() {
        given:
        trade('PENDING_SELLER_SEND')

        when:
        service.sellerMarkSent(20L, 7L)

        then:
        1 * notificationService.safePush(10L, 'TRADE_SENT', _,
            { it.contains('$50.00 goes to the seller automatically after 8 days') }, 7L, _)
    }

    def "the accepted bell gives the send deadline and the refund"() {
        given:
        trade('PENDING_SELLER_ACCEPT')

        when:
        service.sellerAccept(20L, 7L)

        then:
        1 * notificationService.safePush(10L, 'TRADE_ACCEPTED', _,
            { it.contains('within 3 days of your purchase') && it.contains('$50.00 goes back to your wallet') }, 7L, _)
    }

    def "a cancel says what came back"() {
        given:
        trade('PENDING_SELLER_SEND')
        tradeProtectionService.lockAndExpireIfActiveOrReportClaimed(7L) >> paidOut

        when:
        service.cancel(20L, 7L, 'Cancelled by the seller')

        then:
        1 * notificationService.safePush(10L, 'TRADE_CANCELLED', _, body, 7L, _)

        where:
        paidOut | body
        false   | '$50.00 is back in your wallet. Cancelled by the seller'
        true    | 'Trade Protection had already refunded your $50.00. Cancelled by the seller'
    }

    def "the slow-seller bell doesn't say a seller who accepted never responded"() {
        given:
        def t = trade(state)
        t.createdAt = System.currentTimeMillis() - 30L * 3_600_000L
        tradeRepository.findSlowSellerUnwarned(_) >> [t]
        tradeRepository.claimSlowSellerWarning(7L, _) >> 1

        when:
        service.sweepSlowSellerWarning()

        then:
        1 * notificationService.push(10L, 'TRADE_SLOW_SELLER', title, { it.contains('and refunds you') }, 7L, _)

        where:
        state                   | title
        'PENDING_SELLER_ACCEPT' | "Trade #7 — seller hasn't responded"
        'PENDING_SELLER_SEND'   | "Trade #7 — seller hasn't sent the item yet"
    }

    def "the seller's payout bell says when the money can be withdrawn"() {
        given:
        trade('PENDING_BUYER_CONFIRM')

        when:
        service.buyerConfirm(10L, 7L)

        then:
        1 * notificationService.safePush(20L, 'TRADE_VERIFIED', _,
            '$49.00 credited to your wallet. You can spend it now and withdraw it after 8 days.', 7L, '/wallet')
    }

    def "a buyer who presses Confirm gets one bell, and it says what happened"() {
        given:
        trade('PENDING_BUYER_CONFIRM')
        def bells = []

        when:
        service.buyerConfirm(10L, 7L)

        then:
        _ * notificationService.safePush(10L, *_) >> { args -> bells << args.flatten(); null }
        bells.size() == 1
        bells[0][1] == 'REVIEW_REMINDER'
        bells[0][2] == 'How did the trade go? · Wizard Hat'
        bells[0][3] == '$49.00 was released to the seller. Leave them a review, it takes 10 seconds.'
        bells[0][5] == '/stall/20?leaveReview=7'
    }

    def "a sale the Steam bot closed still explains itself"() {
        given:
        trade('PENDING_BUYER_CONFIRM')

        when:
        service.confirmDeliveryByBot(10L, 7L)

        then:
        1 * notificationService.safePush(10L, 'TRADE_VERIFIED', 'Trade verified · Wizard Hat',
            'Steam shows you accepted the offer, so $49.00 was released from escrow to the seller.', 7L, _)
    }

    @spock.lang.Unroll
    def "a button pressed on a page the other side moved on explains a #state trade in plain words"() {
        given:
        trade(state)

        when:
        action == 'accept' ? service.sellerAccept(20L, 7L) : service.buyerConfirm(10L, 7L)

        then:
        def e = thrown(com.sboxmarket.exception.BadRequestException)
        e.code == 'INVALID_STATE'
        e.message == says

        where:
        action    | state                   || says
        'accept'  | 'CANCELLED'             || 'This trade was already cancelled and the buyer refunded.'
        'accept'  | 'PENDING_BUYER_CONFIRM' || 'The item is already marked as sent and waiting for the buyer to confirm.'
        'confirm' | 'VERIFIED'              || 'This trade is already complete.'
        'confirm' | 'DISPUTED'              || 'This trade is in dispute. Support has to settle it.'
    }

    def "a slow trade whose item our bot holds blames no seller and asks none to send"() {
        given:
        def t = trade('PENDING_SELLER_SEND')
        t.createdAt = System.currentTimeMillis() - 30L * 3_600_000L
        tradeRepository.findSlowSellerUnwarned(_) >> [t]
        tradeRepository.claimSlowSellerWarning(7L, _) >> 1
        service.steamEscrowService = Mock(com.sboxmarket.service.SteamEscrowService) {
            botDeliveredListingIds(_) >> ([100L] as Set)
        }

        when:
        service.sweepSlowSellerWarning()

        then:
        1 * notificationService.push(10L, 'TRADE_SLOW_SELLER', "Trade #7 — the item hasn't been sent yet",
            { it.contains('Our bot holds') && it.contains('refunds you') && !it.contains('seller') }, 7L, _)
        0 * notificationService.push(20L, _, _, _, _, _)
    }
}

package com.sboxmarket

import com.sboxmarket.controller.OpenGraphController
import com.sboxmarket.controller.WalletController
import com.sboxmarket.service.ApiKeyService
import com.sboxmarket.service.BidService
import com.sboxmarket.service.BuyOrderService
import com.sboxmarket.service.LoadoutService
import com.sboxmarket.service.OfferService
import com.sboxmarket.service.StripeService
import com.sboxmarket.service.SupportService
import com.sboxmarket.service.TradeProtectionService
import com.sboxmarket.service.TradeService
import org.springframework.beans.factory.annotation.Value
import spock.lang.Specification
import spock.lang.Unroll

/**
 * Every figure the Help Center, the FAQ page, the search answers and the automatic
 * support replies quote, read from the constant or the setting's default in the code.
 * Change the rule and this names the text that still says the old one.
 */
class HelpFiguresMatchCodeSpec extends Specification {

    static String js(String name) { new File('src/main/resources/static/js/' + name).getText('UTF-8') }

    /** The default written in a field's Value annotation, "key:default" in a placeholder. */
    static String dflt(Class type, String field) {
        def text = type.getDeclaredField(field).getAnnotation(Value).value()
        text.substring(text.lastIndexOf(':') + 1, text.length() - 1)
    }

    static final String HELP = js('help-modal.js')
    static final String FAQ = js('modals.js')
    static final String SEND = dflt(TradeService, 'sellerResponseDays')
    static final String PAYOUT = dflt(TradeService, 'autoReleaseDays')
    static final String SALE_HOLD = dflt(TradeService, 'saleHoldDays')
    static final String OFFER = dflt(OfferService, 'autoDeclineDays')

    static String answer(String question) {
        def at = HELP.indexOf("q: '" + question + "'")
        assert at > 0: question
        HELP.substring(at, HELP.indexOf('\n  }', at))
    }

    static String pct(BigDecimal rate) { (rate * 100).stripTrailingZeros().toPlainString() + '%' }
    static String money(String whole) { '$' + String.format('%,d', whole as long) }

    @Unroll
    def "the Help answer to '#question' quotes the code's figures"() {
        given:
        def text = answer(question)

        expect:
        figures.findAll { !text.contains(it as String) } == []

        where:
        question                                 | figures
        'My item sold. What do I do now?'        | ["within ${SEND} days of the sale", "${PAYOUT} days after you mark it sent", "withdraw that money ${SALE_HOLD} days later", "minus ${pct(TradeService.FEE_RATE)}"]
        'Can I cancel a purchase or a sale?'     | ["within ${SEND} days of the purchase"]
        'What are Offers?'                       | ["expires after ${OFFER} days"]
        'How do withdrawals work?'               | ["only ${SALE_HOLD} days after the sale", "card deposits wait ${dflt(StripeService, 'cardHoldDays')} days", "A rolling ${money(dflt(WalletController, 'dailyWithdrawalCap'))} cap"]
        'How does depositing money work?'        | ["up to ${money(dflt(StripeService, 'dailyDepositCap'))} in any 24 hours"]
        'Is my money safe?'                      | ["within ${SEND} days", "you have ${PAYOUT} days"]
        'Is SkinBox cheaper than Steam?'         | ["flat ${pct(TradeService.FEE_RATE)}", "for ${pct(TradeProtectionService.PROTECTION_RATE)} of the price", '$' + TradeProtectionService.MIN_FEE + ' minimum']
        'How do buy orders work?'                | ["for ${BuyOrderService.IDLE_EXPIRE_MS.intdiv(86_400_000L)} days expires"]
        'How do I run an auction (as a seller)?' | ["final ${BidService.SNIPE_WINDOW_MS.intdiv(1000L)} seconds", "up to ${BidService.MAX_SOFT_CLOSE_EXTENSIONS} times"]
        'How do I use the API from a bot or browser extension?' | ["cap is ${ApiKeyService.MAX_ACTIVE_PER_USER} per user"]
    }

    def "the FAQ page quotes the code's figures"() {
        expect:
        ["Cap: ${BuyOrderService.MAX_ACTIVE_ORDERS_PER_BUYER} active orders per account",
         "Cap: ${LoadoutService.MAX_LOADOUTS_PER_USER} loadouts per account",
         "An offer nobody answers expires after ${OFFER} days.",
         "send the buyer a Steam trade offer within ${SEND} days"].findAll { !FAQ.contains(it as String) } == []
    }

    @Unroll
    def "Help, the FAQ page and the search answers say the same to '#question'"() {
        given:
        def text = OpenGraphController.faqPairs(false).find { it[0] == question }[1]

        expect:
        answer(question).contains(text)
        FAQ.contains(text.replace('SkinBox', '${BRAND.name}'))

        where:
        question << ['What do I need before I buy?', 'Can I cancel a purchase or a sale?']
    }

    @Unroll
    def "the automatic #category reply says a ticket alone does not stop the payout"() {
        given:
        def reply = SupportService.autoReply(category)

        expect:
        reply.contains(PAYOUT + ' days after')
        reply.contains('press Dispute on the trade under Profile → Trades')
        category != 'TRADE' || reply.contains('within ' + SEND + ' days')

        where:
        category << ['TRADE', 'REFUND']
    }

    def "no text names a Transactions tab, or calls a closed bank dispute a win for the user"() {
        given: 'the wallet tab is called History'
        def texts = [HELP] + ['EmailService', 'AdminService', 'StripeService', 'SupportService'].collect {
            new File('src/main/groovy/com/sboxmarket/service/' + it + '.groovy').getText('UTF-8')
        }

        expect:
        texts.every { !it.contains('Wallet → Transactions') && !it.contains('the Transactions tab') && !(it =~ /in\s+your favour/) }
    }
}

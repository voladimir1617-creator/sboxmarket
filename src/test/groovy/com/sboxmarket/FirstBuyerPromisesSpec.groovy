package com.sboxmarket

import com.sboxmarket.controller.OpenGraphController
import com.sboxmarket.service.SupportService
import spock.lang.Specification
import spock.lang.Unroll

/**
 * What a first-time buyer is promised has to be what the code does:
 *  - the seller is also paid 8 days after marking the item sent when the buyer
 *    does nothing (TradeService.sweepPendingConfirm), so "only after delivery" is false;
 *  - an item bought from SkinBox itself stays in the Platform Inventory: no
 *    code sends it to Steam (SellService.isPlatformHeld);
 *  - deposits are capped at $5,000 in 24 hours, and the smallest one follows
 *    Stripe's rates (StripeService.minDeposit), so neither is a fixed "$1";
 *  - no code sets or measures an answer time for support.
 */
class FirstBuyerPromisesSpec extends Specification {

    static String js(String name) { new File("src/main/resources/static/js/${name}.js").getText('UTF-8') }
    static final String OG = new File('src/main/groovy/com/sboxmarket/controller/OpenGraphController.groovy').getText('UTF-8')
    static final String EMAIL = new File('src/main/groovy/com/sboxmarket/service/EmailService.groovy').getText('UTF-8')

    def "no page says the seller is paid only after delivery"() {
        expect:
        [js('utils'), js('app'), js('modals'), js('item-modal'), js('help-modal'), OG].every { !it.contains('paid only after delivery') }
        js('utils').contains(OpenGraphController.FRONT_SUB.replace(' Sellers pay a flat 2% fee when an item sells.', ''))
    }

    @Unroll
    def "#place says an item bought from SkinBox itself does not move to Steam"() {
        expect:
        text =~ /(can.t be moved to|not move .* to) your Steam inventory/

        where:
        place            | text
        'the item page'  | js('item-modal')
        'the cart'       | js('app')
        'the Help page'  | js('help-modal')
        'the search FAQ' | OG
        'the receipt'    | EMAIL
    }

    @Unroll
    def "the search FAQ and the FAQ page both answer: #question"() {
        given:
        def pairs = OpenGraphController.faqPairs(bot).collectEntries { [it[0], it[1]] }

        expect:
        pairs[question]?.contains(says)
        js('modals').contains(says)

        where:
        [question, says, bot] << [[
            ['What if the item never comes, or is the wrong one?', 'You have 8 days from when it was marked sent'],
            ['Where does a refund go?', 'Money added by card can be withdrawn 7 days after you added it'],
            ['How do I reach a person?', 'Email support@skinbox.market'],
            ['Is my money safe?', 'until 8 days after it was marked sent if you do nothing'],
            ['How does depositing work?', '$5,000 in any 24 hours']
        ], [false, true]].combinations().collect { it[0] + [it[1]] }
    }

    def "support promises no answer time"() {
        expect:
        ['PAYMENT', 'TRADE', 'REFUND', 'ACCOUNT', 'BUG', 'OTHER'].every {
            !(SupportService.autoReply(it) =~ /(?i)24 hours|shortly|specialist/)
        }
    }

    def "the chargeback words match StripeService: a lost dispute keeps the hold"() {
        expect:
        !EMAIL.contains('clears\nautomatically once your bank')
        [js('modals'), js('item-modal')].every { !it.contains('keep the items / balance') }
    }
}

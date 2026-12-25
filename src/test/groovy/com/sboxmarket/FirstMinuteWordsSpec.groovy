package com.sboxmarket

import com.sboxmarket.controller.OpenGraphController
import spock.lang.Specification

/**
 * What a newcomer reads first must be what the code does: delivery takes up to
 * the seller's 3 days (TradeService.sellerResponseDays), money is released on
 * confirmation or after 8 days, and the affiliate page describes no payouts or
 * review times that nothing in the code provides.
 */
class FirstMinuteWordsSpec extends Specification {

    static String js(String name) { new File("src/main/resources/static/js/${name}.js").getText('UTF-8') }

    def "the home page promises no delivery time the site cannot keep"() {
        given:
        def app = js('app')

        expect:
        !app.contains('clears in under a minute')
        !app.contains('20–40 seconds')
        !app.contains('the moment Steam confirms the asset transfer')
        app.contains('has to be sent to you within 3 days')
    }

    def "help steps that need our bot are shown only when the server says there is one"() {
        given:
        def help = js('help-modal')

        expect: 'the first-listing steps are picked by the mode /api/custody reports'
        help.contains("{ mode: 'bot', icon: 'verified',     title: 'Send the item to our bot'")
        help.contains("{ mode: 'p2p', icon: 'verified',     title: 'Send the item when it sells'")
        help.contains('SELL_STEPS.filter(s => !s.mode || s.mode === mode)')

        and: 'no answer shown in both modes tells a buyer to accept only our bot'
        !(help =~ /(?m)^\s*a: ".*our bot's Steam profile/)
    }

    def "the affiliate page and its search description say the same and promise nothing automatic"() {
        given:
        def page = js('modals')
        def og = new File('src/main/groovy/com/sboxmarket/controller/OpenGraphController.groovy').getText('UTF-8')

        expect:
        !page.contains('Earnings are credited to your')
        !page.contains('within a week.')
        !og.contains('5K+ YouTube')
    }

    def "the FAQ search data matches the FAQ on withdrawals and offers"() {
        given:
        def pairs = OpenGraphController.FAQ_PAIRS.collectEntries { [it[0], it[1]] }

        expect:
        !pairs['Is my money safe?'].contains('reviewed before payout')
        !pairs['What are Offers?'].contains('non-binding')
        pairs['What are Offers?'].contains('An accepted offer is a purchase')
    }
}

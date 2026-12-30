package com.sboxmarket

import com.sboxmarket.controller.OpenGraphController
import com.sboxmarket.controller.TradeSafetyController
import com.sboxmarket.service.SteamBotResult
import com.sboxmarket.service.SteamEscrowService
import com.sboxmarket.service.SteamTradeBotService
import spock.lang.Specification

/** What a seller is told about a skin he hands to our bot, from the setting. */
class SellerToldTruthSpec extends Specification {

    private SteamEscrowService escrow(boolean on, int hours) {
        new SteamEscrowService(steamTradeBotService: Stub(SteamTradeBotService) { isEnabled() >> on; getEnabled() >> on },
                tradeProtectionHours: hours)
    }

    def "the wait before a listing goes live is said from the setting (#hours h)"() {
        expect:
        escrow(true, hours).goesLiveText() == words

        where:
        hours || words
        192   || '8 days after we receive your item'
        24    || '1 day after we receive your item'
        36    || '36 hours after we receive your item'
        0     || 'as soon as we have your item and Steam lets it move'
    }

    def "/api/custody names the wait only while the bot takes items"() {
        expect:
        new TradeSafetyController(steamEscrowService: escrow(true, 192)).custody().holdHours == 192
        !new TradeSafetyController(steamEscrowService: escrow(false, 192)).custody().containsKey('holdHours')
        !new TradeSafetyController().custody().containsKey('holdHours')
    }

    def "/api/custody names the hours a seller has to accept the bot's offer"() {
        given:
        def svc = escrow(true, 192)
        svc.depositTimeoutHours = 36

        expect:
        new TradeSafetyController(steamEscrowService: svc).custody().acceptHours == 36
        svc.acceptWithinText() == '36 hours'
        !new TradeSafetyController(steamEscrowService: escrow(false, 192)).custody().containsKey('acceptHours')
    }

    def "a hold date reads like the money dates on the site"() {
        expect:
        SteamEscrowService.formatHoldRelease(java.time.Instant.parse('2027-01-07T13:10:00Z').toEpochMilli()) == 'Thu, Jan 7 (UTC)'
    }

    def "a bot offer that ended #status tells the seller there is nothing to do"() {
        when:
        def text = SteamBotResult.sellerNoticeFor(status, 'Wizard Hat')

        then:
        text.contains('Wizard Hat')
        text.contains('nothing for you to do')
        text.contains('declined') == (status == 'declined')
        text.contains('safe with our bot') == (status != 'invalid_items')

        where:
        status << SteamBotResult.TERMINAL_FAILURE_STATES
    }

    def "the FAQ for search engines says who sends what while the bot holds items"() {
        when:
        def answer = { boolean bot -> OpenGraphController.faqPairs(bot).find { it[0] == 'Can I sell the items I own?' }[1] }

        then:
        answer(true).contains('goes live after our bot has received and held it')
        answer(true).contains('you send it yourself when it sells')
        answer(false).contains('it goes live in your stall')
    }
}

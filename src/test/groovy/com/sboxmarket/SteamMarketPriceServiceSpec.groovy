package com.sboxmarket

import com.sboxmarket.service.SteamMarketPriceService
import spock.lang.Specification
import spock.lang.Subject

/**
 * Unit tests for the Steam Community Market price parser and the telemetry
 * shape. The follower itself is in SteamPriceFollowerSpec. No network calls.
 */
class SteamMarketPriceServiceSpec extends Specification {

    @Subject
    SteamMarketPriceService service = new SteamMarketPriceService()

    // ── parseSteamPrice ──────────────────────────────────────────

    def "parseSteamPrice extracts USD dollar amounts"() {
        expect:
        invoke('$1.23') == new BigDecimal('1.23')
    }

    def "parseSteamPrice extracts amounts without currency symbol"() {
        expect:
        invoke('4.56') == new BigDecimal('4.56')
    }

    def "parseSteamPrice extracts amounts from euro format with trailing comma decimal"() {
        // EUR / RUB / BRL / most non-US locales use ',' as the decimal
        // separator and write currency-symbol last: "1,23€", "1,23 ₽".
        // Pre-fix the regex stripped the comma silently and "1,23€" parsed
        // to BigDecimal("123") — a 100× overprice on every euro/locale
        // format. The hardcoded currency=1 (USD) in the fetch URL meant
        // it never fired today, but the parser is now correct so the
        // moment someone changes the currency param the feed doesn't lie.
        expect:
        invoke('1,23€') == new BigDecimal('1.23')
    }

    def "parseSteamPrice handles German EUR format with dot-as-thousands and comma-as-decimal"() {
        // German + Dutch + most EU locales: "1.234,56€" = 1234.56.
        // The rightmost-separator-is-decimal rule keeps this correct
        // without locale awareness.
        expect:
        invoke('1.234,56€') == new BigDecimal('1234.56')
    }

    def "parseSteamPrice handles US format with comma-as-thousands"() {
        // US format on a high-priced item: "$1,234.56" = 1234.56.
        // Rightmost separator = decimal → '.' is decimal here, ',' is
        // thousands (stripped).
        expect:
        invoke('$1,234.56') == new BigDecimal('1234.56')
    }

    def "parseSteamPrice handles RUB-style trailing-currency comma decimal"() {
        // Russian RUB returns "1,23 ₽" or "1,23 руб." — same comma-decimal
        // shape as EUR. Match.
        expect:
        invoke('1,23 ₽') == new BigDecimal('1.23')
    }

    def "parseSteamPrice handles BRL-style leading-currency comma decimal"() {
        // Brazilian BRL: "R$ 1,23" — leading currency, comma decimal.
        expect:
        invoke('R$ 1,23') == new BigDecimal('1.23')
    }

    def "parseSteamPrice handles JPY-style no-decimal currency"() {
        // Japanese yen prices have no decimals at all: "¥150".
        expect:
        invoke('¥150') == new BigDecimal('150')
    }

    def "a dot that belongs to the currency is not a decimal point"() {
        expect:
        service.parseSteamPrice(raw) == expected

        where:
        raw                          | expected
        '1 234,56 p\u0443\u0431.'      | 1234.56G
        'S/.1.50'                    | 1.50G
    }

    def "parseSteamPrice returns null for null input"() {
        expect:
        invoke(null) == null
    }

    def "parseSteamPrice returns null for empty string"() {
        expect:
        invoke('') == null
    }

    def "parseSteamPrice returns null for non-numeric strings"() {
        expect:
        invoke('free') == null
    }

    def "parseSteamPrice returns null for zero-value prices"() {
        expect:
        invoke('$0.00') == null
    }

    def "parseSteamPrice handles large dollar amounts"() {
        expect:
        invoke('$1234.56') == new BigDecimal('1234.56')
    }

    def "parseSteamPrice handles amounts with extra symbols"() {
        // "USD $12.99" → "12.99"
        expect:
        invoke('USD $12.99') == new BigDecimal('12.99')
    }

    // ── Constants ────────────────────────────────────────────────

    def "SBOX_APP_ID is 590830 (the s&box Steam appid)"() {
        expect:
        SteamMarketPriceService.SBOX_APP_ID == '590830'
    }

    def "the hottest items refresh every 30 minutes"() {
        expect:
        SteamMarketPriceService.SYNC_INTERVAL_MS == 30L * 60L * 1000L
    }

    // ── getLastRunSummary ────────────────────────────────────────

    def "getLastRunSummary exposes a rateLimited count distinct from skipped/failed"() {
        // Regression: a 429 must surface as its own telemetry bucket so
        // ops can tell "Steam IP-banned us" apart from "item not on the
        // Steam market". Before the fix, 429s were folded into `skipped`.
        when:
        def summary = service.getLastRunSummary()

        then:
        summary.containsKey('rateLimited')
        summary.containsKey('skipped')
        summary.containsKey('failed')
        // All zero until the first sync completes since boot.
        summary.rateLimited == 0
        summary.skipped == 0
        summary.failed == 0
        summary.aborted == false
    }

    def "getLastRunSummary reports a zeroed snapshot before the first sync"() {
        expect:
        with(service.getLastRunSummary()) {
            startedAt == 0L
            finishedAt == 0L
            durationMs == 0L
            updated == 0
            total == 0
            nextRunAt == 0L
            intervalMs == SteamMarketPriceService.SYNC_INTERVAL_MS
        }
    }

    // ── Helper to invoke the private method ─────────────────────

    private BigDecimal invoke(String raw) {
        // parseSteamPrice is private static — use Groovy's meta to call it
        def method = SteamMarketPriceService.getDeclaredMethod('parseSteamPrice', String)
        method.accessible = true
        method.invoke(null, (Object) raw) as BigDecimal
    }
}

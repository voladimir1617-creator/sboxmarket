package com.sboxmarket

import spock.lang.Specification

/**
 * The stylesheets are render-blocking: every page waits for all of them before
 * the first paint, so on a phone their weight IS the blank-screen time.
 *
 * design.css once reached 4.8 MB, most of it rules fighting other rules. It was
 * rewritten from nothing in December 2026 at about 75 KB, with one small sheet
 * per group of pages beside it. These ceilings keep it that way.
 *
 * IF THIS FAILS because you added real styles: first look for rules your change
 * made dead and delete them; if the new size is genuine, raise the ceiling to
 * the new size plus a little headroom, in the same commit.
 *
 * Read from the CLASSPATH, like DesignTokenContractSpec, so it measures the
 * files the server actually ships.
 */
class DesignCssWeightSpec extends Specification {

    static final long BASE_CEILING_BYTES = 85_000L
    static final long TOTAL_CEILING_BYTES = 235_000L

    private static long bytesOf(String sheet) {
        def url = DesignCssWeightSpec.getResource("/static/css/${sheet}.css")
        assert url != null: "${sheet}.css is not shipped"
        url.bytes.length
    }

    def "the stylesheets stay under their byte ceilings"() {
        given:
        long base = bytesOf('design')
        long total = base + ['item', 'account', 'sell', 'info', 'staff'].sum { bytesOf(it as String) }

        expect:
        base > 30_000L      // positive control: this is the real stylesheet, not a stub
        base <= BASE_CEILING_BYTES ||
                { throw new AssertionError("design.css is ${base} bytes, over its ${BASE_CEILING_BYTES}-byte ceiling; see the note at the top of this spec.") }()
        total <= TOTAL_CEILING_BYTES ||
                { throw new AssertionError("the stylesheets are ${total} bytes together, over ${TOTAL_CEILING_BYTES}; see the note at the top of this spec.") }()
    }

    def "the old habit of forcing styles does not come back"() {
        expect: "a handful of !important at most, for reduced motion and print"
        ['design', 'item', 'account', 'sell', 'info', 'staff'].sum { String s ->
            DesignCssWeightSpec.getResource("/static/css/${s}.css").text.replaceAll(/(?s)\/\*.*?\*\//, '').count('!important')
        } <= 6
    }
}

package com.sboxmarket

import com.sboxmarket.controller.OpenGraphController
import spock.lang.Specification
import spock.lang.Unroll

/**
 * What a phone downloads before a page opens. The item page once waited for the
 * wallet, sell and account pages' code, and every page for font shapes nothing uses.
 */
class FirstVisitWeightSpec extends Specification {

    static final File ROOT = new File('src/main/resources/static')
    static final Set<String> OTHER_PAGES = ['modals.js', 'csfloat-modals.js', 'staff-modals.js', 'seller-payouts.js']

    /** A file and everything it imports before it can run (not import(...)). */
    private static Set<String> waitsFor(String file) {
        Set<String> seen = []
        List<String> todo = [file]
        while (todo) {
            String f = todo.remove(0)
            if (!seen.add(f)) continue
            def m = new File(ROOT, 'js/' + f).getText('UTF-8') =~ /(?m)^(?:import|export)\b[^;'"]*['"]\.\/([\w-]+\.js)/
            while (m.find()) todo << m.group(1)
        }
        seen
    }

    @Unroll
    def "#file does not wait for another page's code"() {
        expect: 'the walk finds imports at all'
        waitsFor(file).contains('utils.js')

        and:
        waitsFor(file).intersect(OTHER_PAGES).isEmpty()

        where:
        file << ['main.js', 'item-modal.js', 'auction-panel.js', 'help-modal.js']
    }

    def "every script the first screen waits for is named in the page head, and no other"() {
        given:
        def head = new File(ROOT, 'index.html').getText('UTF-8')
        def named = (head =~ /<link rel="modulepreload" href="\/js\/([\w-]+\.js)/).collect { it[1] } as Set

        expect:
        named == waitsFor('main.js')
        // The item page's own, named by the server, add nothing the head leaves out.
        waitsFor('item-modal.js') - named == OpenGraphController.PAGE_CODE as Set
    }

    def "the account pages' code named by the server is what modals.js waits for, no more and no less"() {
        given:
        def named = (new File(ROOT, 'index.html').getText('UTF-8') =~ /<link rel="modulepreload" href="\/js\/([\w-]+\.js)/).collect { it[1] } as Set

        expect:
        waitsFor('modals.js') + waitsFor('csfloat-modals.js') - named == OpenGraphController.ACCOUNT_CODE as Set
    }

    def "the typefaces carry only the widths and weights the site uses"() {
        given:
        def css = new File(ROOT, 'css').listFiles().findAll { it.name.endsWith('.css') && it.name != 'fonts.css' }*.text.join('\n')
        def widths = (css =~ /font-stretch:\s*([\d.]+)%/).collect { it[1] as BigDecimal }

        expect:
        new File(ROOT, 'fonts/archivo-latin.woff2').length() < 66_000
        new File(ROOT, 'fonts/material-symbols.woff2').length() < 25_000
        widths && widths.every { it >= 100 }
        !(css =~ /font-stretch:\s*\w*condensed/)
    }
}

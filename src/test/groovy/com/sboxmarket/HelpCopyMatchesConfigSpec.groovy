package com.sboxmarket

import spock.lang.Specification

/**
 * Pass 44 copy checks.
 *  - Production sets the session cookie SameSite=Lax (Strict breaks the Steam
 *    and Stripe redirects); the help answers name no cookie settings at all.
 *  - The "Mine hidden" chip's tooltip said the user's listings were showing.
 */
class HelpCopyMatchesConfigSpec extends Specification {

    def "production keeps SameSite=Lax and the help answers carry no server jargon"() {
        given:
        def prod = new File('src/main/resources/application-prod.yml').text
        def help = new File('src/main/resources/static/js/help-modal.js').text

        expect:
        prod =~ /(?m)^\s*same-site:\s*lax\s*$/
        !(help =~ /(?i)a: ".*(SameSite|HttpOnly|correlation id|webhook)/)
    }

    def "the Mine hidden chip's tooltip says the listings are hidden"() {
        given:
        def app = new File('src/main/resources/static/js/app.js').text

        expect:
        !app.contains("'Showing your own listings — click to hide them from the grid'")
        app.contains("'Your listings are hidden — click to show them again'")
    }
}

package com.sboxmarket

import com.sboxmarket.config.MainAddressFilter
import org.springframework.mock.web.MockFilterChain
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpServletResponse
import spock.lang.Specification
import spock.lang.Unroll

/** www and the host's own address lead to the main one, once that is set. */
class MainAddressFilterSpec extends Specification {

    static final String MAIN = 'https://skinbox.market'
    static final String RENDER = 'https://skinbox-demo.example.com'

    private static String sentTo(Map m) {
        def filter = new MainAddressFilter(publicUrl: m.main ?: MAIN, hostAddress: RENDER)
        def req = new MockHttpServletRequest(m.method ?: 'GET', m.path ?: '/item/7')
        req.serverName = m.host ?: 'www.skinbox.market'
        req.queryString = m.query
        (m.headers ?: [:]).each { k, v -> req.addHeader(k, v) }
        def resp = new MockHttpServletResponse()
        def chain = new MockFilterChain()
        filter.doFilter(req, resp, chain)
        assert (chain.request == null) == (resp.status == 302)
        if (resp.status == 302) assert resp.getHeader('Cache-Control') == 'no-store'
        resp.getHeader('Location')
    }

    def "the other names open the same page on the main one"() {
        expect:
        sentTo(host: 'www.skinbox.market', query: 'listing=4&a=%20b') == MAIN + '/item/7?listing=4&a=%20b'
        sentTo(host: 'WWW.skinbox.market', path: '/') == MAIN + '/'
        sentTo(host: 'skinbox-demo.example.com', path: '/legal/terms.html') == MAIN + '/legal/terms.html'
        sentTo(host: 'skinbox-demo.example.com', method: 'HEAD') == MAIN + '/item/7'
        sentTo(host: 'inner', headers: ['X-Forwarded-Host': 'www.skinbox.market']) == MAIN + '/item/7'
        sentTo(headers: ['Sec-Fetch-Mode': 'navigate']) == MAIN + '/item/7'
    }

    @Unroll
    def "off until the main address is set: #main"() {
        expect:
        ['skinbox.market', 'www.skinbox.market', 'skinbox-demo.example.com'].every { sentTo(host: it, main: main) == null }

        where:
        main << [RENDER, 'http://localhost:8082', 'skinbox.market']
    }

    @Unroll
    def "never moved: #m"() {
        expect:
        sentTo(m) == null

        where:
        m << [
            [host: 'skinbox.market'],
            [host: 'phishing.com'],
            [host: '127.0.0.1'],
            [host: 'skinbox.market', main: 'https://www.skinbox.market'],
            [path: '/api/health'],
            [path: '/api/ready'],
            [path: '/api/bids/stream/5'],
            [path: '/api/auth/steam/return'],
            [path: '/api/stripe/webhook', method: 'POST'],
            [path: '/api/email/webhook', method: 'POST'],
            [path: '/.well-known/acme-challenge/abc'],
            [path: '/actuator/health'],
            [path: '/js/app.js'],
            [path: '/robots.txt'],
            [path: '/item/7', method: 'POST'],
            [path: '/item/7', headers: ['Sec-Fetch-Mode': 'cors']],
        ]
    }
}

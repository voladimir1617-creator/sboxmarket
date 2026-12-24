package com.sboxmarket

import com.sboxmarket.config.PublicBaseUrl
import org.springframework.mock.web.MockHttpServletRequest
import spock.lang.Specification
import spock.lang.Unroll

/** One deployment is reachable under several names (skinbox.market, www, the
 *  host's own address). Search engines must be given one of them. */
class PublicBaseUrlSpec extends Specification {

    private static MockHttpServletRequest from(String host, String proto = 'https') {
        def r = new MockHttpServletRequest('GET', '/item/7')
        r.addHeader('Host', host)
        r.addHeader('X-Forwarded-Proto', proto)
        r
    }

    @Unroll
    def "public URL #configured, visited at #host, is announced as #expected"() {
        expect:
        PublicBaseUrl.resolve(configured, from(host, proto)) == expected

        where:
        configured                          | host                       | proto   || expected
        'https://skinbox.market'            | 'skinbox-demo.example.com' | 'https' || 'https://skinbox.market'
        'https://skinbox.market/'           | 'skinbox-demo.example.com' | 'https' || 'https://skinbox.market'
        'https://skinbox.market'            | 'www.skinbox.market'       | 'https' || 'https://skinbox.market'
        'https://skinbox.market'            | 'phishing.com'             | 'https' || 'https://skinbox.market'
        'https://skinbox-demo.example.com'  | 'skinbox-demo.example.com' | 'http'  || 'https://skinbox-demo.example.com'
        'https://skinbox-demo.example.com'  | 'skinbox.market'           | 'http'  || 'https://skinbox.market'
        'http://localhost:8082'             | 'localhost:8082'           | 'http'  || 'http://localhost:8082'
        'https://skinbox.market'            | 'localhost:8082'           | 'http'  || 'http://localhost:8082'
        'http://localhost:8082'             | 'shop.example.com'         | 'https' || 'https://shop.example.com'
    }

    def "shipped files are rewritten for a real site and left alone on a local one"() {
        given:
        def line = 'Sitemap: https://skinbox.market/sitemap.xml'

        expect:
        PublicBaseUrl.rebase(line, 'https://shop.example.com') == 'Sitemap: https://shop.example.com/sitemap.xml'
        PublicBaseUrl.rebase(line, 'https://skinbox.market') == line
        PublicBaseUrl.rebase(line, 'http://localhost:8082') == line
    }
}

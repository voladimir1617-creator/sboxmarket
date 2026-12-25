package com.sboxmarket

import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders
import spock.lang.Specification
import spock.lang.Unroll

/**
 * Pins WebConfig.addResourceHandlers so the static asset directories actually
 * serve their files. Regression guard for f6f7548 ("perf(static): browser-cache
 * static assets 7d"), which registered ONE shared `classpath:/static/` location
 * across `/css/**`, `/js/**`, `/img/**`, `/fonts/**`.
 *
 * Spring strips a handler's literal prefix (`/css/`) and resolves only the `**`
 * remainder (`design.css`) against the location — so the shared location made
 * `/css/design.css` look for `static/design.css` (wrong dir) and 404. EVERY
 * CSS / JS / img on the site was dead, yet the SPA shell still 200'd via the
 * `/**` handler, so a `curl /` smoke-test passed while the live site served a
 * styleless, script-less skeleton to every visitor. There was no test over
 * static-asset serving, so it shipped silently — this spec closes that gap.
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class StaticAssetServingSpec extends Specification {

    @Autowired MockMvc mockMvc

    @Unroll
    def "GET #path serves 200#ctNote (real file under its asset dir)"() {
        when:
        def res = mockMvc.perform(MockMvcRequestBuilders.get(path)).andReturn().response

        then:
        res.status == 200
        ct == null || res.contentType?.toLowerCase()?.contains(ct)

        where:
        path              | ct
        '/css/design.css' | 'text/css'
        '/js/main.js'     | 'javascript'
        '/js/app.js'      | 'javascript'
        '/img/logo.svg'   | 'svg'
        '/favicon.ico'    | null        // static-root file, served via the '/**' handler

        ctNote = ct ? " ($ct)" : ""
    }

    def "the f6f7548 prefix-loss is gone: /css/<root-file> must NOT resolve to the static root"() {
        // Before the fix, '/css/index.html' stripped '/css/' and resolved
        // 'index.html' against 'classpath:/static/', serving the SPA shell as a
        // stylesheet (200 text/html). With a per-directory location it correctly
        // resolves to static/css/index.html, which does not exist → 404. If this
        // ever 200s again, the shared-location regression is back.
        when:
        def res = mockMvc.perform(MockMvcRequestBuilders.get('/css/index.html')).andReturn().response

        then:
        res.status == 404
    }

    def "a ready gzip copy is sent as it is, and only to a browser that takes gzip"() {
        given: 'a script with its .gz beside it, as the boot jar has'
        def dir = new File(new File(getClass().getResource('/').toURI()), 'static/js')
        dir.mkdirs()
        def js = new File(dir, 'gzip-probe.js')
        js.text = 'export const plain = 1;'
        def packed = new ByteArrayOutputStream()
        new java.util.zip.GZIPOutputStream(packed).withCloseable { it << js.bytes }
        def gz = new File(dir, 'gzip-probe.js.gz')
        gz.bytes = packed.toByteArray()
        def ask = { String coding ->
            def r = MockMvcRequestBuilders.get('/js/gzip-probe.js?v=1')
            if (coding) r.header('Accept-Encoding', coding)
            mockMvc.perform(r).andReturn().response
        }

        when:
        def small = ask('gzip, deflate, br')
        def plain = ask(null)

        then:
        small.status == 200
        small.getHeader('Content-Encoding') == 'gzip'
        small.contentAsByteArray == packed.toByteArray()
        small.contentType.contains('javascript')
        small.getHeaders('Vary').any { it.contains('Accept-Encoding') }
        small.getHeader('Cache-Control').contains('immutable')

        and:
        plain.getHeader('Content-Encoding') == null
        plain.contentAsString == js.text

        cleanup:
        js?.delete()
        gz?.delete()
    }
}

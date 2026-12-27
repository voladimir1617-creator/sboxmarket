package com.sboxmarket

import com.sboxmarket.config.AnonymousSessionFilter
import com.sboxmarket.controller.SteamAuthController
import jakarta.servlet.FilterChain
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.mock.web.MockHttpServletResponse
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.web.servlet.MockMvc
import spock.lang.Specification
import spock.lang.Unroll

import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get

/**
 * A signed-out read must not open a session: its empty cookie could land after
 * a sign-in in another tab and wipe that sign-in out.
 */
@SpringBootTest
@AutoConfigureMockMvc
@ActiveProfiles("test")
class AnonymousSessionFilterSpec extends Specification {

    @Autowired MockMvc mockMvc

    @Unroll
    def "a signed-out GET #path answers #status and opens no session"() {
        when:
        def result = mockMvc.perform(get(path)).andReturn()

        then:
        result.response.status == status
        result.request.getSession(false) == null

        where:
        path                   | status
        '/api/auth/steam/me'   | 200
        '/api/listings'        | 200
        '/api/wallet'          | 200
        '/api/notifications'   | 401
        '/api/trades'          | 401
        '/api/admin/check'     | 200
    }

    def "starting a Steam sign-in still opens a real session, which carries its state"() {
        when:
        def result = mockMvc.perform(get('/api/auth/steam/login')).andReturn()

        then:
        result.response.status == 302
        result.request.getSession(false) != null
        result.request.getSession(false).attributeNames.hasMoreElements()
    }

    def "a live session is left alone"() {
        given:
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, -1L)

        when:
        def result = mockMvc.perform(get('/api/auth/steam/me').session(session)).andReturn()

        then:
        result.request.getSession(false).is(session) || session.invalid
    }

    def "a read whose session is ended by a sign-in elsewhere opens no new one"() {
        given:
        def session = new MockHttpSession()
        def request = new MockHttpServletRequest('GET', '/api/wallet')
        request.session = session
        def during = null, after = null, kept = null

        when:
        new AnonymousSessionFilter().doFilter(request, new MockHttpServletResponse(), { req, res ->
            during = req.getSession(false)
            session.invalidate()
            after = req.getSession(false)
            req.session.setAttribute('x', 1)
            kept = req.getSession(true).getAttribute('x')
        } as FilterChain)

        then:
        during.is(session)
        after == null
        kept == 1
        request.getSession(false) == null
    }
}

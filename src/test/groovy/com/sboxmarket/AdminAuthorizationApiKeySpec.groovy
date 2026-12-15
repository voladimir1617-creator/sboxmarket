package com.sboxmarket

import com.sboxmarket.exception.ForbiddenException
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.security.AdminAuthorization
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.web.context.request.RequestContextHolder
import org.springframework.web.context.request.ServletRequestAttributes
import spock.lang.Specification

/**
 * Staff powers never ride an API key: shared routes with admin branches
 * (trade cancel, trade chat, hidden listings) sit outside the /api/admin
 * and /api/csr prefixes that ApiKeyAuthFilter blocks for keys.
 */
class AdminAuthorizationApiKeySpec extends Specification {

    SteamUserRepository repo = Mock()
    AdminAuthorization auth = new AdminAuthorization(steamUserRepository: repo)

    def setup() {
        repo.findById(1L) >> Optional.of(new SteamUser(id: 1L, role: 'ADMIN', banned: false))
    }

    def cleanup() {
        RequestContextHolder.resetRequestAttributes()
    }

    private void request(boolean viaKey) {
        def req = new MockHttpServletRequest()
        if (viaKey) req.setAttribute('sbox.apiAuth', Boolean.TRUE)
        RequestContextHolder.setRequestAttributes(new ServletRequestAttributes(req))
    }

    def "an admin signed in by session keeps admin powers"() {
        given:
        request(false)

        expect:
        auth.isAdmin(1L)

        when:
        auth.requireAdmin(1L)

        then:
        noExceptionThrown()
    }

    def "an admin's API key does not carry admin powers"() {
        given:
        request(true)

        expect:
        !auth.isAdmin(1L)

        when:
        auth.requireAdmin(1L)

        then:
        thrown(ForbiddenException)
    }

    def "background jobs with no request still see the admin role"() {
        expect:
        auth.isAdmin(1L)
    }
}

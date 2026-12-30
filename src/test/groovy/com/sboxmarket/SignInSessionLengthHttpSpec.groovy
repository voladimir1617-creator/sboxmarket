package com.sboxmarket

import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.SteamAuthService
import org.apache.catalina.Context
import org.apache.catalina.Manager
import org.spockframework.spring.SpringSpy
import org.spockframework.spring.UnwrapAopProxy
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.web.server.LocalServerPort
import org.springframework.boot.web.embedded.tomcat.TomcatWebServer
import org.springframework.boot.web.servlet.context.ServletWebServerApplicationContext
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

import static org.springframework.boot.test.context.SpringBootTest.WebEnvironment.RANDOM_PORT

/**
 * How long a session lasts, asked of the real server. Every sign-in started
 * kept one for 30 days, finished or not. An unfinished one now ends after an
 * hour; a finished one lasts exactly as long as before.
 */
@SpringBootTest(webEnvironment = RANDOM_PORT)
@ActiveProfiles("test")
class SignInSessionLengthHttpSpec extends Specification {

    static final int THIRTY_DAYS = 30 * 24 * 60 * 60

    @Autowired ServletWebServerApplicationContext ctx
    @Autowired SteamUserRepository userRepo
    @SpringSpy @UnwrapAopProxy SteamAuthService steamAuthService
    @LocalServerPort int port

    private HttpURLConnection ask(String path, String session = null) {
        def c = new URL("http://localhost:${port}${path}").openConnection() as HttpURLConnection
        c.instanceFollowRedirects = false
        if (session) c.setRequestProperty('Cookie', "SBOX_SESSION=${session}")
        c.responseCode
        c
    }

    private static String sessionOf(HttpURLConnection c) {
        (c.headerFields.find { it.key?.equalsIgnoreCase('Set-Cookie') }?.value ?: [])
            .findResults { (it =~ /SBOX_SESSION=([^;]+)/).with { m -> m.find() ? m.group(1) : null } }.with { it ? it.last() : null }
    }

    private Manager sessions() {
        def host = (ctx.webServer as TomcatWebServer).tomcat.host
        (host.findChildren().find { it instanceof Context } as Context).manager
    }

    private String startSignIn(String session = null) {
        def c = ask('/api/auth/steam/login?moved=1&next=/sell', session)
        assert c.responseCode == 302
        assert c.getHeaderField('Location').startsWith('https://steamcommunity.com/openid/login')
        sessionOf(c) ?: session
    }

    private SteamUser user() {
        def n = System.nanoTime() % 10_000_000_000L
        userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(n).padLeft(10, '0'), displayName: "len-${n}"))
    }

    def "a sign-in that is started and left ends after an hour"() {
        when:
        def id = startSignIn()

        then:
        sessions().findSession(id).maxInactiveInterval == 60 * 60

        when: 'looking around meanwhile does not make it a long one'
        ask('/api/auth/steam/me', id)

        then:
        sessions().findSession(id).maxInactiveInterval == 60 * 60
    }

    def "a finished sign-in lasts 30 days, in a session of its own, and goes where it was meant to"() {
        given:
        def u = user()
        steamAuthService.verifyReturn(*_) >> u.steamId64
        steamAuthService.upsertUser(u.steamId64) >> u
        def started = startSignIn()

        when:
        def back = ask('/api/auth/steam/return?openid.mode=id_res', started)
        def signedIn = sessionOf(back)

        then:
        back.getHeaderField('Location').contains('/sell?login=success')
        signedIn && signedIn != started
        sessions().findSession(started) == null
        sessions().findSession(signedIn).maxInactiveInterval == THIRTY_DAYS
        new groovy.json.JsonSlurper().parse(ask('/api/auth/steam/me', signedIn).inputStream).id == u.id

        when: 'the same person presses Sign in again and leaves it there'
        startSignIn(signedIn)

        then: 'the session they are signed in with keeps its length'
        sessions().findSession(signedIn).maxInactiveInterval == THIRTY_DAYS
        sessions().findSession(signedIn).session.getAttribute(SteamAuthController.SESSION_USER_ID) == u.id
    }

    def "a refused sign-in is no longer than an unfinished one"() {
        given:
        steamAuthService.verifyReturn(*_) >> null
        def started = startSignIn()

        when:
        def back = ask('/api/auth/steam/return?openid.mode=id_res', started)

        then:
        back.getHeaderField('Location').contains('login=failed')
        sessionOf(back) == null
        sessions().findSession(started).maxInactiveInterval == 60 * 60
    }
}

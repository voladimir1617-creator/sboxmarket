package com.sboxmarket

import com.sboxmarket.controller.ProfileController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.EmailService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * Defect pass 15: email verification.
 */
@SpringBootTest
@ActiveProfiles("test")
class DefectPassFifteenSpec extends Specification {

    @Autowired ProfileController profileController
    @Autowired SteamUserRepository userRepo

    String uniq = String.valueOf(System.nanoTime())

    private MockHttpServletRequest signedIn(Long uid) {
        def req = new MockHttpServletRequest()
        req.session.setAttribute(SteamAuthController.SESSION_USER_ID, uid)
        req
    }

    private SteamUser user(String tag, Map extra = [:]) {
        userRepo.save(new SteamUser([steamId64: "765${tag}${uniq}".take(17), displayName: tag] + extra))
    }

    def "saving the already-verified address again keeps it verified"() {
        given:
        def email = "same${uniq}@example.com"
        def u = user('11', [email: email, canonicalEmail: email, emailVerified: true])

        when:
        def body = profileController.setEmail([email: email.toUpperCase()], signedIn(u.id)).body

        then:
        body.verified == true
        with(userRepo.findById(u.id).get()) {
            emailVerified == true
            emailVerificationToken == null
        }
    }

    def "an address another account typed in and never verified does not block its real owner"() {
        given:
        def email = "victim${uniq}@example.com"
        def squatter = user('12', [email: email, canonicalEmail: email, emailVerified: false,
            emailVerificationToken: 'abc', emailVerificationTokenExpiresAt: System.currentTimeMillis() - 1000L])
        def owner = user('13')

        when:
        def body = profileController.setEmail([email: email], signedIn(owner.id)).body

        then:
        body.email == email
        userRepo.findById(owner.id).get().canonicalEmail == email
        userRepo.findById(squatter.id).get().email == null
    }

    def "a taken address answers exactly like a free one, tells its inbox, and can never be verified"() {
        given:
        def email = "taken${uniq}@example.com".toString()
        ProfileController.clearEmailCooldowns()
        def mail = Mock(EmailService)
        def realMail = profileController.emailService
        profileController.emailService = mail
        def holder = user('14', [email: email, canonicalEmail: email, emailVerified: verified,
            emailVerificationToken: token, emailVerificationTokenExpiresAt: System.currentTimeMillis() + 3_600_000L])
        def (other, control) = [user('15'), user('17')]
        def free = "free${uniq}@example.com".toString()
        def shape = { Map b -> b.findAll { !(it.key in ['email', 'token']) } + [hasToken: b.token != null] }

        when:
        def taken = profileController.setEmail([email: email], signedIn(other.id))
        def ok = profileController.setEmail([email: free], signedIn(control.id))

        then: 'same answer, and the inbox gets a notice, never a link'
        taken.statusCode == ok.statusCode
        taken.body.email == email
        shape(taken.body) == shape(ok.body)
        1 * mail.sendEmailAlreadyLinked(email)
        1 * mail.sendVerification(free, _)
        0 * mail.sendVerification(email, _)

        when: 'a second try meets the cooldown the same way'
        def codes = [[other, email], [control, free]].collect { u, addr ->
            try { profileController.setEmail([email: addr], signedIn(u.id)); 'none' }
            catch (BadRequestException e) { e.code }
        }

        then:
        codes == ['RESEND_COOLDOWN', 'RESEND_COOLDOWN']

        when: 'Resend sends no link either'
        ProfileController.clearEmailCooldowns()
        def again = profileController.resendVerification(signedIn(other.id)).body

        then:
        again.resent == true
        1 * mail.sendEmailAlreadyLinked(email)
        0 * mail.sendVerification(_, _)

        when: 'even the right token does not verify it'
        profileController.verifyEmail(
            [token: userRepo.findById(other.id).get().emailVerificationToken], signedIn(other.id))

        then:
        thrown(BadRequestException)
        !userRepo.findById(other.id).get().emailVerified
        userRepo.findById(holder.id).get().canonicalEmail == email
        userRepo.findById(holder.id).get().emailVerified == verified

        cleanup:
        profileController.emailService = realMail
        ProfileController.clearEmailCooldowns()

        where:
        verified | token
        true     | null
        false    | 'live-token'
    }

    def "opening the verification link again after verifying says verified, not 'token does not match'"() {
        given:
        def email = "done${uniq}@example.com"
        def u = user('16', [email: email, canonicalEmail: email, emailVerified: true])

        when:
        def body = profileController.verifyEmail([token: 'whatever-was-in-the-link'], signedIn(u.id)).body

        then:
        body.verified == true
    }
}

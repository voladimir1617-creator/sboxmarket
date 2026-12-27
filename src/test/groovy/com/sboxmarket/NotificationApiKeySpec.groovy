package com.sboxmarket

import com.sboxmarket.controller.NotificationController
import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.Notification
import com.sboxmarket.repository.NotificationRepository
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.mock.web.MockHttpServletRequest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.annotation.Transactional
import spock.lang.Specification
import spock.lang.Unroll

/**
 * API keys are shut out of the staff tools, and read-only keys out of support
 * tickets. The bell's alerts repeat what those pages say, so a key must not
 * read them through /api/notifications either.
 */
@SpringBootTest
@ActiveProfiles("test")
@Transactional
class NotificationApiKeySpec extends Specification {

    @Autowired NotificationRepository notificationRepository
    @Autowired NotificationController controller

    static final long UID = 987_654L

    def setup() {
        [sale: '/profile?tab=trades', ticket: '/support?ticket=7', staffTicket: '/csr?tab=tickets&ticket=8',
         dispute: '/admin?tab=trades&filter=DISPUTED', plain: null].each { title, path ->
            notificationRepository.save(new Notification(userId: UID, kind: 'TEST', title: title, path: path))
        }
        notificationRepository.flush()
    }

    private static MockHttpServletRequest request(String scope) {
        def req = new MockHttpServletRequest('GET', '/api/notifications')
        req.getSession(true).setAttribute(SteamAuthController.SESSION_USER_ID, UID)
        if (scope) {
            req.setAttribute('sbox.apiAuth', Boolean.TRUE)
            req.setAttribute('sbox.apiScope', scope)
        }
        req
    }

    @Unroll
    def "a #who reads #titles, and its unread count agrees"() {
        when:
        def list = controller.list(request(scope), null).body
        def count = controller.unreadCount(request(scope)).body

        then:
        list.items*.title as Set == titles as Set
        list.unread == titles.size()
        count.unread == titles.size()

        where:
        who               | scope | titles
        'signed-in owner' | null  | ['sale', 'ticket', 'staffTicket', 'dispute', 'plain']
        'full-access key' | 'RW'  | ['sale', 'ticket', 'plain']
        'read-only key'   | 'RO'  | ['sale', 'plain']
    }
}

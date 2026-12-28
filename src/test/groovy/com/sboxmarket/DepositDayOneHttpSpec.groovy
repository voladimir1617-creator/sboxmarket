package com.sboxmarket

import com.sboxmarket.controller.SteamAuthController
import com.sboxmarket.model.SteamUser
import com.sboxmarket.model.Wallet
import com.sboxmarket.repository.*
import com.sboxmarket.service.StripeService
import com.stripe.Stripe
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc
import org.springframework.beans.factory.config.BeanPostProcessor
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.boot.test.context.TestConfiguration
import org.springframework.context.annotation.Bean
import org.springframework.http.MediaType
import org.springframework.jdbc.datasource.DelegatingDataSource
import org.springframework.mock.web.MockHttpSession
import org.springframework.test.context.ActiveProfiles
import org.springframework.test.util.AopTestUtils
import org.springframework.test.web.servlet.MockMvc
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders as Req
import spock.lang.Shared
import spock.lang.Specification

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.sql.DataSource
import java.sql.Connection
import java.util.concurrent.atomic.AtomicLong

/** Card deposits as they run once payments are on: the real endpoints, webhook
 *  signature check and database, with a small Stripe on localhost. */
@SpringBootTest(properties = [
    'spring.datasource.url=jdbc:h2:mem:deposit-day-one;LOCK_TIMEOUT=10000;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE',
    'security.verbose-errors=false'
])
@AutoConfigureMockMvc
@ActiveProfiles("test")
class DepositDayOneHttpSpec extends Specification {

    @TestConfiguration
    static class Config {
        @Bean static BeanPostProcessor cuttable() {
            new BeanPostProcessor() {
                @Override Object postProcessAfterInitialization(Object bean, String name) {
                    if (!(bean instanceof DataSource)) return bean
                    new DelegatingDataSource((DataSource) bean) {
                        @Override Connection getConnection() { SaleLandedAnywayHttpSpec.Cut.wrap(super.getConnection()) }
                    }
                }
            }
        }
    }

    static final String SECRET = 'whsec_local_spec'
    static final AtomicLong SEQ = new AtomicLong(1)

    @Autowired MockMvc mvc
    @Autowired SteamUserRepository userRepo
    @Autowired WalletRepository walletRepo
    @Autowired TransactionRepository txRepo
    @Autowired NotificationRepository bellRepo
    @Autowired StripeService stripeService

    @Shared HttpServer stripe
    @Shared Map<String, Map> sessions = [:]
    @Shared Map<String, String> replays = [:]
    StripeService target
    Map<String, Object> was
    SteamUser user

    def setupSpec() {
        stripe = HttpServer.create(new InetSocketAddress('127.0.0.1', 0), 0)
        stripe.createContext('/v1/checkout/sessions') { HttpExchange x ->
            def form = x.requestBody.text.split('&').findAll().collectEntries {
                def kv = it.split('=', 2); [(URLDecoder.decode(kv[0], 'UTF-8')): URLDecoder.decode(kv[1], 'UTF-8')]
            }
            def parts = x.requestURI.path.split('/')
            String key = x.requestHeaders.getFirst('Idempotency-Key')
            int status = 200
            String out
            if (x.requestMethod == 'GET') out = JsonOutput.toJson(sessions[parts[4]])
            else if (parts.length == 6) {
                def s = sessions[parts[4]]
                if (s.status == 'open') s.status = 'expired'
                else status = 400
                out = status == 200 ? JsonOutput.toJson(s) : '{"error":{"type":"invalid_request_error","message":"not open"}}'
            } else if (key in replays) out = replays[key]
            else {
                def id = "cs_test_spec${SEQ.getAndIncrement()}".toString()
                sessions[id] = [id: id, object: 'checkout.session', url: "http://localhost/pay/$id".toString(), status: 'open',
                    payment_status: 'unpaid', currency: 'usd', payment_intent: "pi_$id".toString(),
                    amount_total: form['line_items[0][price_data][unit_amount]'] as Long,
                    metadata: [walletId: form['metadata[walletId]']]]
                out = JsonOutput.toJson(sessions[id])
                replays[key] = out
            }
            byte[] b = out.getBytes('UTF-8')
            x.sendResponseHeaders(status, b.length)
            x.responseBody.withStream { it.write(b) }
        }
        stripe.start()
        Stripe.overrideApiBase("http://127.0.0.1:${stripe.address.port}")
    }

    def cleanupSpec() {
        Stripe.overrideApiBase(Stripe.LIVE_API_BASE)
        stripe.stop(0)
    }

    def setup() {
        target = AopTestUtils.getUltimateTargetObject(stripeService)
        was = [secretKey: target.secretKey, webhookSecret: target.webhookSecret]
        target.secretKey = 'sk_test_local_spec_only'
        target.webhookSecret = SECRET
        def n = SEQ.getAndIncrement()
        user = userRepo.save(new SteamUser(steamId64: '7656118' + String.valueOf(n).padLeft(10, '0'), role: 'USER', displayName: "dep-$n"))
        walletRepo.save(new Wallet(username: "steam_${user.steamId64}", balance: 0G, currency: 'USD'))
    }

    def cleanup() {
        SaleLandedAnywayHttpSpec.Cut.NEXT.remove()
        SaleLandedAnywayHttpSpec.Cut.ON.remove()
        was.each { k, v -> target."$k" = v }
    }
    /** The next save of a deposit: 'landed' = saved, its answer lost; 'gone' = not saved. */
    private static void cut(String how) {
        SaleLandedAnywayHttpSpec.Cut.ON.set(/^update transactions /)
        SaleLandedAnywayHttpSpec.Cut.NEXT.set(how)
    }

    private Object call(String method, String path, Map body = null, SteamUser as = user) {
        def session = new MockHttpSession()
        session.setAttribute(SteamAuthController.SESSION_USER_ID, as.id)
        def req = (method == 'GET' ? Req.get(path) : Req.post(path)).session(session)
        if (body != null) req.contentType(MediaType.APPLICATION_JSON).content(JsonOutput.toJson(body))
            .cookie(new jakarta.servlet.http.Cookie('sbox_csrf', 'x' * 32)).header('X-CSRF-Token', 'x' * 32)
        new JsonSlurper().parseText(mvc.perform(req).andReturn().response.contentAsString)
    }
    private String start(amount) { call('POST', '/api/wallet/deposit', [amount: amount]).sessionId }
    private void at(String id, Map set) { sessions[id].putAll(set) }
    private void pay(String id) { at(id, [status: 'complete', payment_status: 'paid']) }
    private String webhook(String type, String id, String event = "evt_spec${SEQ.getAndIncrement()}", Map object = sessions[id]) {
        def json = JsonOutput.toJson([id: event, object: 'event', api_version: Stripe.API_VERSION, type: type,
            created: System.currentTimeMillis().intdiv(1000), data: [object: object]])
        long ts = System.currentTimeMillis().intdiv(1000)
        def mac = Mac.getInstance('HmacSHA256')
        mac.init(new SecretKeySpec(SECRET.bytes, 'HmacSHA256'))
        def sig = mac.doFinal("${ts}.${json}".getBytes('UTF-8')).encodeHex()
        mvc.perform(Req.post('/api/stripe/webhook').contentType(MediaType.APPLICATION_JSON).content(json)
            .header('Stripe-Signature', "t=${ts},v1=${sig}".toString())).andReturn().response.contentAsString
    }
    private String dispute(String type, String id, String event, String status = 'needs_response') {
        webhook("charge.dispute.$type", id, event, [id: "dp_$id".toString(), object: 'dispute', amount: 6000, charge: 'ch_1',
            payment_intent: sessions[id].payment_intent, reason: 'fraudulent', status: status])
    }
    private List costs(String ref) { txRepo.findAll().findAll { it.stripeReference == ref && it.type != 'DEPOSIT' }*.type.sort() }
    private Object confirm(String id) { call('POST', '/api/wallet/confirm-deposit', [sessionId: id]) }
    private Object wallet() { call('GET', '/api/wallet') }
    private Object row(String id) { call('GET', '/api/wallet/transactions').find { it.stripeReference == id } }
    private List bells() { bellRepo.findAll().findAll { it.userId == user.id }.sort { it.id } }

    def "a paid deposit is credited once whatever order Stripe and the browser come back in (#order)"() {
        given:
        def id = start(100)

        expect: 'on its way: what will arrive, not what the card is charged'
        [wallet().balance, wallet().pendingDepositAmt] == [0, 96.80]

        when:
        pay(id)
        if (order == 'late') txRepo.findByStripeReference(id).with { it.createdAt -= 86_400_000L; txRepo.save(it) }
        if (order == 'return first') confirm(id)
        webhook('checkout.session.completed', id, "evt_twice_${id}")
        webhook('checkout.session.completed', id, "evt_twice_${id}")
        webhook('checkout.session.completed', id)
        def back = confirm(id)

        then:
        [back.status, back.newBalance] == ['COMPLETED', 96.80]
        [wallet().balance, wallet().pendingDepositAmt] == [96.80, 0]

        and: 'the tile, the row and the one bell all say what the balance gained'
        call('GET', '/api/wallet/activity').windows.all.deposits == [amount: 96.80, count: 1]
        row(id).description == 'Card deposit of $100.00, less the $3.20 payment fee'
        bells()*.title == ['Deposit complete · +$96.80']
        bells()[0].body == 'You paid $100.00, less the $3.20 payment fee. New balance: $96.80'

        where:
        order << ['webhook first', 'return first', 'late']
    }

    def "leaving Stripe's page without paying closes the deposit there and here, and gives the limit back"() {
        given:
        def id = start(4000)

        when:
        def answer = call('POST', '/api/wallet/deposit/cancel', [sessionId: id])
        webhook('checkout.session.expired', id)

        then:
        answer.status == 'CANCELLED'
        sessions[id].status == 'expired'
        row(id).status == 'CANCELLED'
        [wallet().pendingDepositAmt, wallet().dailyDepositUsed] == [0, 0]
        bells().empty

        when: 'the same amount again at once'
        def next = start(4000)

        then: 'a page that can still be paid'
        next != id
        sessions[next].status == 'open'
    }

    def "a deposit that was paid is never cancelled, and nobody else can cancel one"() {
        given:
        def id = start(50)
        def other = userRepo.save(new SteamUser(steamId64: '7656119' + String.valueOf(SEQ.getAndIncrement()).padLeft(10, '0'), role: 'USER', displayName: 'other'))

        expect:
        call('POST', '/api/wallet/deposit/cancel', [sessionId: id], other).code == 'NOT_FOUND'
        sessions[id].status == 'open'

        when:
        pay(id)
        def answer = call('POST', '/api/wallet/deposit/cancel', [sessionId: id])

        then:
        answer.code == 'DEPOSIT_NOT_CANCELLED'
        row(id).status == 'PENDING'
        confirm(id).newBalance == 48.25
        call('POST', '/api/wallet/deposit/cancel', [sessionId: id]).status == 'COMPLETED'
    }

    def "a deposit that is not credited says where the money is (#code)"() {
        given:
        def id = start(30)
        at(id, set)

        when:
        def reply = webhook('checkout.session.completed', id)
        def answer = confirm(id)

        then:
        reply == hook
        answer.code == code
        answer.message.contains(says)
        !answer.message.contains('#') || answer.message.contains("#${row(id).id}")
        [wallet().balance, row(id).status] == [0, 'PENDING']

        where:
        set                                                               || code                   | hook           | says
        [:]                                                               || 'DEPOSIT_NOT_PAID'     | 'ok'           | 'nothing was added'
        [status: 'complete']                                              || 'DEPOSIT_PROCESSING'   | 'ok'           | 'You do not need to pay again'
        [status: 'complete', payment_status: 'paid', amount_total: 2000]  || 'DEPOSIT_NEEDS_REVIEW' | 'acknowledged' | 'quote deposit #'
        [status: 'complete', payment_status: 'paid', currency: 'eur']     || 'DEPOSIT_NEEDS_REVIEW' | 'acknowledged' | 'quote deposit #'
    }

    def "a deposit that ended unpaid is told in plain words, and coming back to it is no success (#event)"() {
        given:
        def id = start(20)

        when:
        webhook(event, id)

        then:
        [row(id).status, confirm(id).status, wallet().pendingDepositAmt] == ['FAILED', 'FAILED', 0]
        row(id).description.endsWith(note)
        bells()*.title == ["Deposit didn't go through · \$20.00"]
        bells()[0].body == body + ' You can try again from the Wallet page.'

        where:
        event                                   || note                                      | body
        'checkout.session.expired'              || ' — not paid in time'                     | 'The payment page closed before you paid, so you were not charged.'
        'checkout.session.async_payment_failed' || ' — your bank did not complete the payment' | 'Your bank did not complete the payment, so nothing was added to your balance.'
    }

    def "a credit whose save gave no answer still rings once and books its fee, by #way (#how)"() {
        given:
        def id = start(100)
        pay(id)
        def event = "evt_cut_${id}".toString()

        when:
        cut(how)
        def first = way == 'webhook' ? webhook('checkout.session.completed', id, event) : confirm(id)

        then: 'nothing was cut by accident elsewhere'
        SaleLandedAnywayHttpSpec.Cut.NEXT.get() == null
        way == 'webhook' ? first == answer : first.status == answer

        when: 'Stripe and the browser come again'
        webhook('checkout.session.completed', id, event)
        webhook('checkout.session.completed', id)
        def back = confirm(id)

        then:
        [back.status, back.newBalance] == ['COMPLETED', 96.80]
        bells()*.title == ['Deposit complete · +$96.80']
        costs(id) == ['PROCESSING_COST', 'PROCESSING_RECOVERY']

        where:
        way       | how      || answer
        'webhook' | 'landed' || 'ok'
        'webhook' | 'gone'   || 'error'
        'return'  | 'landed' || 'COMPLETED'
        'return'  | 'gone'   || null
    }

    def "a chargeback whose save gave no answer is still told to staff and the customer, once (#how)"() {
        given:
        def staff = userRepo.save(new SteamUser(steamId64: '7656117' + String.valueOf(SEQ.getAndIncrement()).padLeft(10, '0'), role: 'ADMIN', displayName: 'staff'))
        def id = start(60)
        pay(id)
        confirm(id)
        def event = "evt_dp_${id}".toString()

        when:
        cut(how)
        def first = dispute('created', id, event)
        def again = dispute('created', id, event)

        then:
        [first, again] == [answer, 'ok']
        row(id).status == 'DISPUTED'
        bells()*.kind == ['DEPOSIT_COMPLETE', 'CHARGEBACK_OPENED']
        bellRepo.findAll().count { it.userId == staff.id && it.kind == 'CHARGEBACK_OPENED' } == 1
        costs("dp_$id") == ['DISPUTE_COST']

        cleanup:
        staff.role = 'USER'
        userRepo.save(staff)

        where:
        how      || answer
        'landed' || 'ok'
        'gone'   || 'error'
    }

    def "a chargeback won before we hear it was opened holds nothing, and its cost is booked once"() {
        given:
        def staff = userRepo.save(new SteamUser(steamId64: '7656117' + String.valueOf(SEQ.getAndIncrement()).padLeft(10, '0'), role: 'ADMIN', displayName: 'staff'))
        def id = start(60)
        pay(id)
        confirm(id)
        def heldFrom = txRepo.findByStripeReference(id).updatedAt

        when:
        dispute('closed', id, "evt_won_$id", 'won')
        dispute('created', id, "evt_open_$id")
        dispute('created', id, "evt_open_$id")
        dispute('created', id, "evt_open2_$id")
        def saved = txRepo.findByStripeReference(id)

        then: 'the row reads as if they had come in order, and the card hold is not started again'
        saved.status == 'COMPLETED'
        saved.updatedAt == heldFrom
        saved.description.endsWith(" — DISPUTED via Stripe (dp_$id) — dispute WON via Stripe (dp_$id)")
        wallet().balance == 57.96
        costs("dp_$id") == ['DISPUTE_COST']

        and: 'the customer was never on hold, and staff read that it is over'
        bells()*.kind == ['DEPOSIT_COMPLETE']
        bellRepo.findAll().findAll { it.userId == staff.id && it.kind == 'CHARGEBACK_OPENED' }*.title == ['Chargeback won · $60.00']

        when: 'another dispute on the same deposit'
        webhook('charge.dispute.created', id, "evt_other_$id", [id: "dp_other_$id".toString(), object: 'dispute', amount: 6000, charge: 'ch_1',
            payment_intent: sessions[id].payment_intent, reason: 'fraudulent', status: 'needs_response'])

        then: 'holds as before'
        row(id).status == 'DISPUTED'

        cleanup:
        staff.role = 'USER'
        userRepo.save(staff)
    }
}

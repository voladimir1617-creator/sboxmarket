package com.sboxmarket.config

import com.sboxmarket.controller.SteamAuthController
import groovy.util.logging.Slf4j
import jakarta.servlet.FilterChain
import jakarta.servlet.http.HttpServletRequest
import jakarta.servlet.http.HttpServletResponse
import org.springframework.core.annotation.Order
import org.springframework.stereotype.Component
import org.springframework.web.filter.OncePerRequestFilter
import org.springframework.web.util.ContentCachingResponseWrapper

import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.regex.Pattern

/**
 * Answers a money request whose reply never reached the buyer.
 *
 * A phone that loses signal after pressing Buy has paid, but the page only sees
 * a failed request. It used to say "Network error, please try again", and a
 * second press bought the next copy or placed a second buy order.
 *
 * The page now names each such request with a random key (X-Request-Key):
 *  - the same key again gets the first answer, and nothing is done twice;
 *  - with X-Request-Check (the milliseconds since the first try) it only asks.
 *    A request that never arrived is answered REQUEST_NOT_RECEIVED and its key
 *    is closed, so a copy still on its way is refused when it lands.
 *
 * A refusal changed nothing: a check is told it, and pressing again tries again.
 * Answers are held in this process, per signed-in user. After a restart a check
 * for an older request says REQUEST_UNKNOWN rather than claiming it was lost.
 * During a deploy the old copy still takes requests after this one has started,
 * so the same goes for a request sent within OVERLAP_MS of the start.
 *
 * X-Request-Answer marks a reply that settles the question; any other reply to
 * a check (a 401, a 429, "still working") leaves it open. X-Request-User is who
 * the page shows as signed in: when the browser has since switched accounts, a
 * first try is refused (it would spend the other account's money), and a check
 * is not answered.
 *
 * Room is limited, in all and per user, so nobody can fill it for others. A
 * request that finds none is still carried out, but its user's checks about that
 * time then say REQUEST_UNKNOWN: "did not go through" could be false.
 * Runs after the session, CSRF and rate-limit filters.
 */
@Component
@Order(7)
@Slf4j
class LostReplyFilter extends OncePerRequestFilter {

    static final String KEY = 'X-Request-Key'
    static final String CHECK = 'X-Request-Check'
    static final String USER = 'X-Request-User'
    static final String ANSWER = 'X-Request-Answer'
    /** Longer than a new copy's start-up plus the old one's last requests. */
    static final long OVERLAP_MS = 5 * 60_000L
    static final long KEEP_MS = 30 * 60_000L
    static final int MAX_BODY = 256 * 1024
    private static final String UNKNOWN = 'We could not confirm this. Check whether it is there before you try again.'
    long waitMs = 20_000L
    int maxKept = 20_000
    int maxPerUser = 300

    private static final Pattern KEY_SHAPE = Pattern.compile('[A-Za-z0-9-]{16,64}')
    private static final Pattern PATHS = Pattern.compile(
        '/api/(listings/\\d+/buy|listings/sell|cart/checkout|buy-orders|offers|offers/\\d+/accept' +
        '|bids|bids/listing/\\d+/buy-now|wallet/withdraw)')

    private static class Answer {
        int status
        String type
        byte[] body
    }
    /** `reply` completes with the answer, or null when there is none to repeat. */
    private static class Entry {
        final long at = System.currentTimeMillis()
        final CompletableFuture<Answer> reply = new CompletableFuture<>()
        volatile boolean closed = false
    }

    /** Changed only inside users.compute, so it is never counted wrong. */
    private static class Room {
        int used = 0
        /** When a request of this user last ran without being kept. */
        long unkeptAt = 0L
    }

    private final ConcurrentHashMap<String, Entry> kept = new ConcurrentHashMap<>()
    private final ConcurrentHashMap<Long, Room> users = new ConcurrentHashMap<>()
    long startedAt = System.currentTimeMillis()
    private volatile long sweptAt = 0L

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse resp, FilterChain chain) {
        def key = req.getHeader(KEY)
        def path = req.requestURI ?: ''
        Long uid = null
        if (key != null && req.method == 'POST' && KEY_SHAPE.matcher(key).matches() && PATHS.matcher(path).matches()) {
            uid = req.getSession(false)?.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        }
        if (uid == null) {
            chain.doFilter(req, resp)
            return
        }
        def sender = req.getHeader(USER)
        def check = req.getHeader(CHECK)
        if (sender != null && sender != String.valueOf(uid)) {
            if (check != null) refuse(resp, 'REQUEST_OTHER_USER', 'That was sent from another account. Sign in to it to see what happened.')
            else refuse(resp, 'ACCOUNT_SWITCHED', 'This browser is now signed in to another account, so nothing was sent. Refresh the page and try again.')
            return
        }
        sweep()
        def id = "${uid} ${path} ${key}".toString()
        def mine = new Entry()
        if (check != null) mine.closed = true
        def first = kept.get(id)
        if (first == null) {
            if (!takeRoom(uid, check == null)) {
                if (check == null) {
                    chain.doFilter(req, resp)
                } else {
                    // Its key can't be closed, so a copy still on its way would run.
                    resp.setHeader(ANSWER, '1')
                    refuse(resp, 'REQUEST_UNKNOWN', UNKNOWN)
                }
                return
            }
            first = kept.putIfAbsent(id, mine)
            if (first != null) giveRoom(uid)
        }
        if (first == null) {
            if (check != null) {
                mine.reply.complete(null)
                notReceived(resp, check, uid)
            } else {
                run(id, mine, req, resp, chain)
            }
            return
        }
        if (first.closed) {
            if (check != null) notReceived(resp, check, uid)
            else refuse(resp, 'REQUEST_CLOSED', 'That request arrived too late and was not carried out. Please try again.')
            return
        }
        Answer answer
        try {
            answer = first.reply.get(waitMs, TimeUnit.MILLISECONDS)
        } catch (TimeoutException ignored) {
            refuse(resp, 'REQUEST_IN_PROGRESS', 'Still working on this. Check again in a moment.')
            return
        }
        if (answer != null && (check != null || answer.status < 300)) {
            resp.status = answer.status
            if (answer.type) resp.contentType = answer.type
            resp.setHeader('Cache-Control', 'no-store')
            resp.setHeader(ANSWER, '1')
            resp.outputStream.write(answer.body)
            return
        }
        if (check != null) {
            resp.setHeader(ANSWER, '1')
            refuse(resp, 'REQUEST_UNKNOWN', UNKNOWN)
            return
        }
        if (kept.remove(id, first)) giveRoom(uid)
        doFilterInternal(req, resp, chain)
    }

    private void run(String id, Entry mine, HttpServletRequest req, HttpServletResponse resp, FilterChain chain) {
        def held = new ContentCachingResponseWrapper(resp)
        Answer answer = null
        try {
            chain.doFilter(req, held)
            // Kept before it is sent: sending is the step that fails when the buyer has gone.
            if (held.contentSize <= MAX_BODY) {
                answer = new Answer(status: held.status, type: held.contentType, body: held.contentAsByteArray)
            }
        } finally {
            mine.reply.complete(answer)
        }
        held.copyBodyToResponse()
    }

    /** False when there is no room; a request then runs unkept, which is noted. */
    private boolean takeRoom(Long uid, boolean request) {
        boolean ok = false
        users.compute(uid) { k, r ->
            r = r ?: new Room()
            ok = r.used < maxPerUser && kept.size() < maxKept
            if (ok) r.used++
            else if (request) r.unkeptAt = System.currentTimeMillis()
            r.used == 0 && r.unkeptAt == 0L ? null : r
        }
        ok
    }

    private void giveRoom(Long uid) {
        users.computeIfPresent(uid) { k, r ->
            r.used--
            r.used <= 0 && System.currentTimeMillis() - r.unkeptAt > KEEP_MS ? null : r
        }
    }

    private void notReceived(HttpServletResponse resp, String check, Long uid) {
        resp.setHeader(ANSWER, '1')
        long age
        try { age = Long.parseLong(check.trim()) } catch (NumberFormatException ignored) { age = Long.MAX_VALUE }
        long now = System.currentTimeMillis()
        // A request of theirs ran unkept after this one was sent: it may be this one.
        def room = users.get(uid)
        boolean unkept = room != null && room.unkeptAt >= now - Math.min(age, KEEP_MS) - 5_000L
        if (age < 0 || now - startedAt - OVERLAP_MS < age || age > KEEP_MS || unkept) {
            refuse(resp, 'REQUEST_UNKNOWN', UNKNOWN)
        } else {
            refuse(resp, 'REQUEST_NOT_RECEIVED', 'That did not go through. Please try again.')
        }
    }

    private static void refuse(HttpServletResponse resp, String code, String message) {
        resp.status = 409
        resp.contentType = 'application/json;charset=UTF-8'
        resp.setHeader('Cache-Control', 'no-store')
        resp.outputStream.write("{\"code\":\"${code}\",\"message\":\"${message}\"}".toString().getBytes('UTF-8'))
    }

    private void sweep() {
        long now = System.currentTimeMillis()
        if (now - sweptAt < 60_000L) return
        sweptAt = now
        for (e in kept.entrySet()) {
            if (e.value.reply.isDone() && now - e.value.at > KEEP_MS && kept.remove(e.key, e.value)) {
                giveRoom(e.key.substring(0, e.key.indexOf(' ')) as Long)
            }
        }
        for (uid in users.keySet()) {
            users.computeIfPresent(uid) { k, r -> r.used <= 0 && now - r.unkeptAt > KEEP_MS ? null : r }
        }
    }
}

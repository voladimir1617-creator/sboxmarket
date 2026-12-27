package com.sboxmarket.config

import com.fasterxml.jackson.databind.ObjectMapper
import com.sboxmarket.controller.ListingController
import com.sboxmarket.controller.OpenGraphController
import groovy.util.logging.Slf4j
import jakarta.servlet.http.HttpServletRequest
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.web.context.WebServerGracefulShutdownLifecycle
import org.springframework.context.SmartLifecycle
import org.springframework.stereotype.Component

import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * Asks for the first two pages' data once before the site takes visitors.
 *
 * The first market read after a restart loads and prepares a lot of code: 1.0 s
 * on half a CPU, 0.3 s after this (medians of five), and the first visitor
 * waited for it. It also notes the front page's pictures
 * (FrontPagePictures), which that visitor's page did without.
 *
 * It runs in the last step before the web server opens its port, reads only,
 * and never stops a start: a failure is logged, and after {@link #MAX_WAIT_MS}
 * the port opens anyway.
 */
@Component
@Slf4j
class WarmStart implements SmartLifecycle {

    static final long MAX_WAIT_MS = 20_000L

    @Autowired ListingController listingController
    @Autowired OpenGraphController openGraphController
    @Autowired ObjectMapper objectMapper

    long maxWaitMs = MAX_WAIT_MS
    private volatile boolean running = false

    /** Just before the web server's own step, which is 1024 below that one. */
    @Override
    int getPhase() { WebServerGracefulShutdownLifecycle.SMART_LIFECYCLE_PHASE - 2048 }

    @Override
    void start() {
        running = true
        long from = System.currentTimeMillis()
        def work = new FutureTask<Void>({ warm() } as Runnable, null)
        def thread = new Thread(work, 'warm-start')
        thread.daemon = true
        thread.start()
        try {
            work.get(maxWaitMs, TimeUnit.MILLISECONDS)
            log.info("Warm start took ${System.currentTimeMillis() - from} ms")
        } catch (TimeoutException ignored) {
            log.warn("Warm start is still going after ${maxWaitMs} ms; opening the site without it")
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt()
        }
    }

    /** The reads the front page and the market name in their heads, then the market page. */
    private void warm() {
        attempt('front page listings') { read(8, true) }
        attempt('market listings') { read(100, false) }
        attempt('market page') { openGraphController.marketPage(null) }
    }

    private void read(int limit, boolean showcase) {
        // What the controller asks a request for: no visitor behind it, one parameter.
        def request = [getSession: { Object[] a -> null },
                       getParameter: { String name -> showcase && name == 'showcase' ? 'true' : null }] as HttpServletRequest
        def answer = listingController.getListings('price_desc', 'All', 'All', null, null, null, null, 'All',
            limit, 0, false, 0, false, false, false, request)
        objectMapper.writeValueAsBytes(answer.body)
    }

    private void attempt(String what, Closure<?> job) {
        try {
            job.call()
        } catch (Throwable t) {
            log.warn("Warm start: ${what} failed: ${t.message}")
        }
    }

    @Override
    void stop() { running = false }

    @Override
    boolean isRunning() { running }
}

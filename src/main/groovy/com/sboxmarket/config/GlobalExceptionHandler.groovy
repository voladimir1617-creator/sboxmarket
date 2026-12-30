package com.sboxmarket.config

import com.sboxmarket.dto.ErrorResponse
import com.sboxmarket.exception.ApiException
import com.sboxmarket.exception.NotFoundException
import groovy.util.logging.Slf4j
import jakarta.servlet.http.HttpServletRequest
import org.apache.catalina.connector.ClientAbortException
import org.slf4j.MDC
import org.springframework.beans.factory.annotation.Value
import org.springframework.http.HttpStatus
import org.springframework.http.ResponseEntity
import org.springframework.http.converter.HttpMessageNotReadableException
import org.springframework.orm.ObjectOptimisticLockingFailureException
import org.springframework.web.HttpMediaTypeNotAcceptableException
import org.springframework.web.HttpMediaTypeNotSupportedException
import org.springframework.web.HttpRequestMethodNotSupportedException
import org.springframework.web.bind.MethodArgumentNotValidException
import org.springframework.web.bind.MissingPathVariableException
import org.springframework.web.bind.MissingServletRequestParameterException
import org.springframework.web.bind.annotation.ControllerAdvice
import org.springframework.web.bind.annotation.ExceptionHandler
import org.springframework.web.context.request.async.AsyncRequestNotUsableException
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException
import org.springframework.web.multipart.MaxUploadSizeExceededException
import org.springframework.web.servlet.ModelAndView
import org.springframework.web.servlet.resource.NoResourceFoundException

/**
 * Single source of truth for mapping exceptions to HTTP responses.
 * Every 4xx/5xx returns the same {@link ErrorResponse} shape.
 *
 * Safety: the `path` field is NEVER returned to the client in production
 * because it helps attackers enumerate resources (the previous version
 * echoed `/api/listings/99999999` — free enumeration hint). The server-
 * side log line still carries the full path and correlation id so ops
 * can trace any request through MDC without leaking anything to clients.
 *
 * NotFound errors explicitly get a generic message in production too, so
 * "Listing not found: 99999999" becomes just "Not found" — probing the
 * API for valid ids returns an identical response whether the id exists.
 */
@ControllerAdvice
@Slf4j
class GlobalExceptionHandler {

    @Value('${security.verbose-errors:false}') boolean verboseErrors

    @ExceptionHandler(ApiException)
    ResponseEntity<ErrorResponse> handleApi(ApiException ex, HttpServletRequest req) {
        // Pass `ex` as the trailing throwable so Slf4j prints the cause chain.
        // Several ApiException subclasses (notably BadRequestException's
        // cause-preserving ctor) wrap a JDK/JPA exception to preserve the
        // original stack — without `, ex` here that chain was silently dropped
        // and ops had no way to diagnose the underlying parse/lookup failure.
        if (ex.cause != null) {
            log.debug("Domain exception at ${req.method} ${req.requestURI}: ${ex.code} ${ex.message}", ex)
        } else {
            log.debug("Domain exception at ${req.method} ${req.requestURI}: ${ex.code} ${ex.message}")
        }
        def message = verboseErrors ? ex.message : genericMessage(ex)
        // Batch 963 — surface structured amounts for INSUFFICIENT_BALANCE
        // so the frontend can render a precise "Top up $X" CTA instead
        // of string-parsing the human-readable message. Shape mirrors
        // the existing `details` field the validation path uses. Both
        // fields are plain BigDecimals — no internal info leaks.
        Map details = null
        if (ex instanceof com.sboxmarket.exception.InsufficientBalanceException) {
            details = [
                required : ex.required,
                available: ex.available,
                shortfall: ex.required != null && ex.available != null
                               ? (ex.required - ex.available) : null
            ]
            if (ex.onBids != null) details.onBids = ex.onBids
        }
        def body = new ErrorResponse(
            code         : ex.code,
            message      : message,
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid"),
            details      : details
        )
        ResponseEntity.status(ex.status).body(body)
    }

    @ExceptionHandler(MethodArgumentNotValidException)
    ResponseEntity<ErrorResponse> handleValidation(MethodArgumentNotValidException ex, HttpServletRequest req) {
        // Field errors are safe to return — they point at request fields the
        // client already knows about, not at database internals.
        def fieldErrors = [:]
        ex.bindingResult.fieldErrors.each { fe -> fieldErrors[fe.field] = fe.defaultMessage }
        def body = new ErrorResponse(
            code         : "VALIDATION_FAILED",
            message      : "Request body failed validation",
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid"),
            details      : [fields: fieldErrors]
        )
        ResponseEntity.status(HttpStatus.BAD_REQUEST).body(body)
    }

    @ExceptionHandler(HttpMessageNotReadableException)
    ResponseEntity<ErrorResponse> handleUnreadable(HttpMessageNotReadableException ex, HttpServletRequest req) {
        def body = new ErrorResponse(
            code         : "MALFORMED_JSON",
            message      : "Request body is not valid JSON",
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.BAD_REQUEST).body(body)
    }

    /**
     * Query-string type coercion failures. Previously the controller took
     * BigDecimal minPrice/maxPrice directly, and a value like `1;SELECT 1`
     * or `1'` crashed Spring's type converter with a NumberFormatException,
     * which bubbled up as a 500 and was trivially weaponised as a DoS.
     * Now: the converter exception is trapped here and the client sees a
     * 400 with the field name and no server internals.
     */
    @ExceptionHandler(MethodArgumentTypeMismatchException)
    ResponseEntity<ErrorResponse> handleTypeMismatch(MethodArgumentTypeMismatchException ex, HttpServletRequest req) {
        log.debug("Type mismatch at ${req.method} ${req.requestURI}: param=${ex.name} value=${ex.value}")
        def body = new ErrorResponse(
            code         : "INVALID_PARAMETER",
            message      : "Invalid value for parameter '${ex.name}'",
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid"),
            details      : [field: ex.name]
        )
        ResponseEntity.status(HttpStatus.BAD_REQUEST).body(body)
    }

    @ExceptionHandler(MissingServletRequestParameterException)
    ResponseEntity<ErrorResponse> handleMissingParam(MissingServletRequestParameterException ex, HttpServletRequest req) {
        def body = new ErrorResponse(
            code         : "MISSING_PARAMETER",
            message      : "Missing required parameter '${ex.parameterName}'",
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.BAD_REQUEST).body(body)
    }

    /**
     * Path variable converted to null — e.g. `GET /api/items/%20` where the
     * encoded space decodes to a Long-incompatible value and Spring hands
     * us an ex with `value=null`. Previously bubbled up as 500
     * INTERNAL_ERROR (batch 863), trivial to weaponise as a DoS by
     * walking invalid inputs. Maps to 400 with the failing variable name
     * so legitimate clients can self-correct.
     */
    @ExceptionHandler(MissingPathVariableException)
    ResponseEntity<ErrorResponse> handleMissingPathVar(MissingPathVariableException ex, HttpServletRequest req) {
        log.debug("Missing path variable at ${req.method} ${req.requestURI}: name=${ex.variableName}")
        def body = new ErrorResponse(
            code         : "INVALID_PATH_VARIABLE",
            message      : "Invalid value for path variable '${ex.variableName}'",
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid"),
            details      : [field: ex.variableName]
        )
        ResponseEntity.status(HttpStatus.BAD_REQUEST).body(body)
    }

    @ExceptionHandler(NoResourceFoundException)
    ResponseEntity<Void> handleStaticMiss(NoResourceFoundException ignored) {
        ResponseEntity.status(HttpStatus.NOT_FOUND).build()
    }

    /**
     * Wrong HTTP verb for the route — e.g. POST to a GET-only endpoint, or
     * DELETE on a read surface. Spring throws this from the dispatcher
     * before the controller method runs. Previously it fell through to the
     * catch-all and surfaced as a 500 INTERNAL_ERROR — wrong (it is a
     * client mistake, not a server fault) and noisy: the catch-all logs
     * every 500 at ERROR with a full stack trace, so verb-probing scanners
     * spammed the error log and any PagerDuty wired to ERROR. Map to a
     * proper 405 and echo the `Allow` header so well-behaved clients can
     * self-correct (the set of verbs a route accepts is not sensitive).
     */
    @ExceptionHandler(HttpRequestMethodNotSupportedException)
    ResponseEntity<ErrorResponse> handleMethodNotSupported(HttpRequestMethodNotSupportedException ex,
                                                          HttpServletRequest req) {
        log.debug("Method not allowed at ${req.method} ${req.requestURI}: ${ex.message}")
        def body = new ErrorResponse(
            code         : 'METHOD_NOT_ALLOWED',
            message      : 'HTTP method not allowed for this endpoint',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        def builder = ResponseEntity.status(HttpStatus.METHOD_NOT_ALLOWED)
        // RFC 9110 §15.5.6 — a 405 SHOULD carry an Allow header.
        def allowed = ex.supportedHttpMethods
        if (allowed) builder.allow(allowed as org.springframework.http.HttpMethod[])
        builder.body(body)
    }

    /**
     * Request body declared an unsupported Content-Type — e.g. a client
     * POSTs `text/plain` or `application/xml` to a JSON-only endpoint.
     * Previously bubbled to the catch-all as a 500. Maps to 415, the
     * correct status, with no server internals leaked.
     */
    @ExceptionHandler(HttpMediaTypeNotSupportedException)
    ResponseEntity<ErrorResponse> handleMediaTypeNotSupported(HttpMediaTypeNotSupportedException ex,
                                                             HttpServletRequest req) {
        log.debug("Unsupported media type at ${req.method} ${req.requestURI}: ${ex.contentType}")
        def body = new ErrorResponse(
            code         : 'UNSUPPORTED_MEDIA_TYPE',
            message      : 'Request media type is not supported',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.UNSUPPORTED_MEDIA_TYPE).body(body)
    }

    /**
     * The route cannot produce any media type the client's Accept header
     * will take. Previously bubbled to the catch-all as a 500. Maps to the
     * correct 406 Not Acceptable.
     */
    @ExceptionHandler(HttpMediaTypeNotAcceptableException)
    ResponseEntity<ErrorResponse> handleMediaTypeNotAcceptable(HttpMediaTypeNotAcceptableException ex,
                                                              HttpServletRequest req) {
        log.debug("Not acceptable at ${req.method} ${req.requestURI}: ${ex.message}")
        def body = new ErrorResponse(
            code         : 'NOT_ACCEPTABLE',
            message      : 'No acceptable representation for the requested media type',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.NOT_ACCEPTABLE).body(body)
    }

    /**
     * Multipart upload exceeded `spring.servlet.multipart.max-*` (2MB).
     * BodySizeLimitFilter rejects oversize raw bodies up front by their
     * Content-Length header, but Spring's multipart parser enforces its
     * own ceiling while streaming a `multipart/form-data` body and throws
     * this — which previously bubbled to the catch-all as a 500. Map to
     * 413, matching the filter's own response for the raw-body case.
     */
    @ExceptionHandler(MaxUploadSizeExceededException)
    ResponseEntity<ErrorResponse> handleMaxUpload(MaxUploadSizeExceededException ex,
                                                  HttpServletRequest req) {
        log.warn("Upload too large at ${req.method} ${req.requestURI}: ${ex.message}")
        def body = new ErrorResponse(
            code         : 'PAYLOAD_TOO_LARGE',
            message      : 'Request body is too large',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.PAYLOAD_TOO_LARGE).body(body)
    }

    /**
     * Hibernate optimistic-lock failure. Two concurrent transactions raced
     * the same row (typically a Listing being bought by two users at once);
     * the second one's @Version check fails here. We map it to 409 CONFLICT
     * with a LISTING_NOT_AVAILABLE code so the loser's frontend treats it
     * the same as "listing already sold" — which is exactly what happened.
     */
    @ExceptionHandler(ObjectOptimisticLockingFailureException)
    ResponseEntity<ErrorResponse> handleOptimisticLock(ObjectOptimisticLockingFailureException ex,
                                                       HttpServletRequest req) {
        log.info("Optimistic lock conflict at ${req.method} ${req.requestURI}: ${ex.message}")
        // A trade action (cancel, dispute, accept, staff release/cancel) that
        // loses the race to another action on the same trade is not a sold
        // listing: "someone else bought it first" told a buyer cancelling
        // while the seller accepted that their purchase had vanished.
        if ((req?.requestURI ?: '') ==~ /^\/api\/(admin\/)?trades\/.*/) {
            def tradeBody = new ErrorResponse(
                code         : 'TRADE_CHANGED',
                message      : 'This trade was just updated — refresh to see where it stands.',
                path         : verboseErrors ? req.requestURI : null,
                correlationId: MDC.get("cid")
            )
            return ResponseEntity.status(HttpStatus.CONFLICT).body(tradeBody)
        }
        // Two bids on one auction at the same instant: the loser's bid is
        // rolled back but the auction is still live. "Someone else bought
        // it first" made bidders think the auction was gone.
        if ((req?.requestURI ?: '') ==~ /^\/api\/bids\/?$/) {
            // Or the bidder's own wallet moved: a purchase, or a bid elsewhere.
            boolean wallet = WalletRace.lostWallet(ex)
            def bidBody = new ErrorResponse(
                code         : wallet ? 'WALLET_BUSY' : 'BID_CONFLICT',
                message      : wallet
                    ? 'Your wallet changed at the same moment, so your bid was not placed. Try again.'
                    : 'Another bid landed at the same moment. Check the new high bid and try again.',
                path         : verboseErrors ? req.requestURI : null,
                correlationId: MDC.get("cid")
            )
            return ResponseEntity.status(HttpStatus.CONFLICT).body(bidBody)
        }
        // Auction Buy Now and offer accept lose this race to a bid, a price
        // edit or the buyer's own other purchase far more often than to a
        // sale, and the listing is then still up.
        if ((req?.requestURI ?: '') ==~ /^\/api\/(bids\/listing\/\d+\/buy-now|offers\/\d+\/accept)\/?$/) {
            def changedBody = new ErrorResponse(
                code         : 'LISTING_CHANGED',
                message      : 'This listing changed at the same moment. Nothing was charged. Refresh and try again.',
                path         : verboseErrors ? req.requestURI : null,
                correlationId: MDC.get("cid")
            )
            return ResponseEntity.status(HttpStatus.CONFLICT).body(changedBody)
        }
        // Cancelling an auto-bid as a bid lands on the same auction: nothing
        // was cancelled, and the user must know the cap still stands.
        if ((req?.requestURI ?: '') ==~ /^\/api\/bids\/auto\/.*/) {
            def capBody = new ErrorResponse(
                code         : 'BID_CONFLICT',
                message      : req.requestURI.contains('/listing/')
                    ? 'The auction or your wallet changed at the same moment, so your cap was not changed. Try again.'
                    : 'A bid landed at the same moment, so your auto-bid was not cancelled. Try again.',
                path         : verboseErrors ? req.requestURI : null,
                correlationId: MDC.get("cid")
            )
            return ResponseEntity.status(HttpStatus.CONFLICT).body(capBody)
        }
        // Two changes to a whole stall at once (prices, away mode): the first
        // is saved, this one changed nothing, and nobody bought anything.
        if ((req?.requestURI ?: '') ==~ /^\/api\/listings\/(my-stall\/.*|away)$/) {
            def stallBody = new ErrorResponse(
                code         : 'PRICES_CHANGED',
                message      : 'Your prices or listings just changed, so this change was not saved. Check them and try again.',
                path         : verboseErrors ? req.requestURI : null,
                correlationId: MDC.get("cid")
            )
            return ResponseEntity.status(HttpStatus.CONFLICT).body(stallBody)
        }
        // Only a purchase is lost to another buyer. A seller editing or
        // cancelling in two tabs was told that somebody had bought the item.
        if (!((req?.requestURI ?: '') ==~ /^\/api\/(listings\/\d+\/buy|cart(\/.*)?)\/?$/)) {
            return tryAgain(req)
        }
        def body = new ErrorResponse(
            code         : 'LISTING_NOT_AVAILABLE',
            message      : 'This listing is no longer available — someone else bought it first',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.CONFLICT).body(body)
    }

    /** The database gave up on this request because another one held the same
     *  rows (deadlock or lock timeout). Everything was rolled back, so the
     *  right answer is "try again", not a 500. */
    @ExceptionHandler(org.springframework.dao.PessimisticLockingFailureException)
    ResponseEntity<ErrorResponse> handleLockConflict(org.springframework.dao.PessimisticLockingFailureException ex,
                                                     HttpServletRequest req) {
        log.warn("Lock conflict at ${req.method} ${req.requestURI}: ${ex.message}")
        tryAgain(req)
    }

    /** The database is away (restarting, moving, out of connections). A 503 makes
     *  the page say the site is having trouble; a 500 with a reference number
     *  read as a fault of this one button.
     *  A change cut off while it was being saved is not that: SaleWatch and
     *  LostReplyFilter have looked up whether it landed, and answer 500. */
    @ExceptionHandler([org.springframework.transaction.CannotCreateTransactionException,
                       org.springframework.dao.DataAccessResourceFailureException])
    ResponseEntity<ErrorResponse> handleDatabaseAway(Exception ex, HttpServletRequest req) {
        if (ex instanceof org.springframework.dao.DataAccessResourceFailureException && !(req.method in ['GET', 'HEAD'])) {
            return handleAny(ex, req)
        }
        log.warn("Database away at ${req.method} ${req.requestURI}: ${ex.message}")
        def body = new ErrorResponse(
            code         : 'DATABASE_AWAY',
            message      : 'SkinBox is having trouble right now. Wait a minute, check whether this went through, and then try again.',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).header('Retry-After', '30').body(body)
    }

    /** What the database refused to store. PostgreSQL and H2 report the same
     *  SQL states. Anything else (a missing required value, a broken
     *  reference) is our bug and stays a 500. */
    @ExceptionHandler(org.springframework.dao.DataIntegrityViolationException)
    ResponseEntity<ErrorResponse> handleDataIntegrity(org.springframework.dao.DataIntegrityViolationException ex,
                                                      HttpServletRequest req) {
        String state = null
        for (Throwable t = ex; t != null && state == null; t = t.cause) {
            if (t instanceof java.sql.SQLException) state = t.SQLState
        }
        // 23505: another request saved the same thing first (two people
        // claiming one email address). All rolled back; a retry gets the
        // proper answer.
        if (state == '23505') {
            log.warn("Duplicate row at ${req.method} ${req.requestURI}: ${ex.message}")
            return tryAgain(req)
        }
        // 22021: PostgreSQL cannot store a NUL character in text; H2 can.
        if (state == '22021') {
            log.info("Unstorable text at ${req.method} ${req.requestURI}")
            return ResponseEntity.badRequest().body(new ErrorResponse(
                code         : 'INVALID_TEXT',
                message      : 'That text has a character we cannot save. Remove it and try again.',
                path         : verboseErrors ? req.requestURI : null,
                correlationId: MDC.get("cid")
            ))
        }
        handleAny(ex, req)
    }

    private ResponseEntity<ErrorResponse> tryAgain(HttpServletRequest req) {
        def body = new ErrorResponse(
            code         : 'TRY_AGAIN',
            message      : 'Something else changed at the same moment. Nothing was saved. Refresh and try again.',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.CONFLICT).body(body)
    }

    /** Services throw these for "client asked for something impossible". Map to 400. */
    @ExceptionHandler([IllegalArgumentException, IllegalStateException])
    ResponseEntity<ErrorResponse> handleClientState(RuntimeException ex, HttpServletRequest req) {
        log.debug("Client state error at ${req.method} ${req.requestURI}: ${ex.message}")
        def body = new ErrorResponse(
            code         : 'BAD_REQUEST',
            message      : verboseErrors ? ex.message : 'Request could not be completed',
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.BAD_REQUEST).body(body)
    }

    /** The visitor left before the answer was written: a closed auction page,
     *  a cancelled download. Nothing failed and nobody is there to answer, so
     *  no error line and no body. Matched by the types the server raises for
     *  its OWN response only: a "Broken pipe" from Steam, Stripe or the
     *  database is a plain IOException and still reaches handleAny. */
    @ExceptionHandler([AsyncRequestNotUsableException, ClientAbortException])
    ModelAndView handleClientGone(Exception ex, HttpServletRequest req) {
        log.debug("Client left during ${req.method} ${req.requestURI}: ${ex.message}")
        null   // a null ModelAndView means "handled, write nothing"
    }

    @ExceptionHandler(Exception)
    ResponseEntity<ErrorResponse> handleAny(Exception ex, HttpServletRequest req) {
        log.error("Unhandled ${ex.class.simpleName} at ${req.method} ${req.requestURI}", ex)
        def body = new ErrorResponse(
            code         : "INTERNAL_ERROR",
            message      : "An unexpected error occurred. Reference: ${MDC.get('cid') ?: 'n/a'}",
            path         : verboseErrors ? req.requestURI : null,
            correlationId: MDC.get("cid")
        )
        ResponseEntity.status(HttpStatus.INTERNAL_SERVER_ERROR).body(body)
    }

    /**
     * Maps specific exceptions onto generic messages so attackers can't tell
     * a "missing id" from a "wrong id format" from a "valid id but forbidden".
     * The original message still ends up in the server logs via the MDC.
     */
    private String genericMessage(ApiException ex) {
        switch (ex.code) {
            case 'NOT_FOUND':            return 'Not found'
            case 'FORBIDDEN':            return 'Forbidden'
            case 'UNAUTHORIZED':         return 'Sign in required'
            case 'CONFLICT':             return 'Conflict'
            case 'INSUFFICIENT_BALANCE': return ex.message  // safe — no internal info
            case 'RATE_LIMITED':         return 'Too many requests'
            // Money-path refusals. These carry copy WE wrote for a customer, so the
            // length rule below must not reach them -- it exists to catch an internal
            // string leaking out by accident, not to censor deliberate wording.
            //
            // This was not theoretical. Every one of these was over the 140-char limit
            // and rendered as 'Request could not be completed', so the reassuring half
            // -- 'you have not been charged and nothing was added to your balance' --
            // was exactly the part the customer never saw. CONNECT_ONBOARDING_REQUIRED
            // missed the cutoff by THREE characters and left a seller with no next step.
            //
            // The messages are also now short enough to survive without this list. Both
            // are deliberate: the list states the intent, the length keeps it true if
            // someone later edits the copy.
            case 'DEV_CREDIT_NOT_AUTHORIZED':
            case 'STRIPE_MODE_INDETERMINATE':
            case 'ADMIN_DAILY_CAP':
            case 'CONNECT_ONBOARDING_REQUIRED':
            // Daily cap refusals name only the customer's own cap figures and what
            // is left today; over 140 chars they collapsed to the generic line.
            case 'DEPOSIT_DAILY_CAP':
            case 'WITHDRAW_DAILY_CAP':
            // Fresh-card and fresh-sale holds: name the date the money becomes
            // withdrawable, which is the whole point of the message.
            case 'WITHDRAW_CARD_HOLD':
            case 'WITHDRAW_SALE_HOLD':
            case 'WITHDRAW_BID_HOLD':
            // A purchase nobody can confirm: says where to look before buying again.
            case 'REQUEST_UNKNOWN':
            // A dispute that was not saved after its cover was paid.
            case 'DISPUTE_NOT_SAVED':
            // Late Accept / Mark Sent: says what to do with an offer already out.
            case 'TRADE_SEND_EXPIRED':
            // Trade-URL refusals (ProfileController.setTradeUrl). Each tells the
            // buyer exactly what to paste instead, and each is over 140 chars,
            // so a buyer who pasted a friend's trade URL, or the wrong link,
            // was told only "Request could not be completed" -- at the moment
            // of saving the URL the seller needs to deliver his purchase.
            case 'INVALID_TRADE_URL':
            case 'TRADE_URL_TAKEN':
            case 'TRADE_URL_NOT_YOURS':
            // Bot-delivery refusals on cancel / force-release
            // (BotDeliveryOfferGuard, TradeService.cancel, AdminService
            // .forceReleaseTrade). Each says whether the buyer has the item and
            // that nothing was refunded; cut to the generic line, a buyer or
            // staff member could not tell "already delivered" from "try again".
            case 'OFFER_ALREADY_ACCEPTED':
            case 'OFFER_CANCEL_FAILED':
            case 'OFFER_IN_FLIGHT':
            case 'BOT_OFFER_NOT_ACCEPTED':
            case 'BUYER_CANT_CANCEL_AFTER_SENT':
            case 'BUYER_CANT_CANCEL_AFTER_ACCEPT':
            // Why buying is paused, and what lifts it.
            case 'PURCHASE_DISPUTE_HOLD':
            case 'WALLET_FROZEN':
            case 'BUYER_CANT_PAY':
            // Seller payout refusals (StripeService / WalletController). They
            // say the balance was not charged and when to try again; the
            // generic line sent sellers into a retry loop.
            case 'PAYOUT_FUNDS_PENDING':
            case 'WITHDRAW_DISPUTE_HOLD':
            case 'WITHDRAW_CLAIM_HOLD':
            // Where a card payment is, when it is not in the balance.
            case 'DEPOSIT_NOT_PAID':
            case 'DEPOSIT_PROCESSING':
            case 'DEPOSIT_NEEDS_REVIEW':
            case 'DEPOSIT_NOT_CANCELLED':
                return ex.message
            default:
                // For explicit validation-style errors the message is usually
                // user-actionable and safe ("Amount must be positive"), so we
                // keep it. Anything longer than 140 chars or mentioning an
                // entity name gets swallowed.
                def m = ex.message ?: ''
                if (m.length() > 140 || m =~ /(?i)(entity|table|column|listing|wallet|transaction|steam ?user|offer|bid|loadout|ticket) not found/) {
                    return 'Request could not be completed'
                }
                return m
        }
    }
}

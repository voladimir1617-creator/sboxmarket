package com.sboxmarket.controller

import com.sboxmarket.config.SaleWatch
import com.sboxmarket.exception.BadRequestException
import com.sboxmarket.exception.UnauthorizedException
import com.sboxmarket.model.Trade
import com.sboxmarket.service.SteamDeliveryService
import com.sboxmarket.service.SteamTradeBotService
import com.sboxmarket.service.TradeProtectionService
import com.sboxmarket.service.TradeService
import groovy.util.logging.Slf4j
import jakarta.servlet.http.HttpServletRequest
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.ResponseEntity
import org.springframework.web.bind.annotation.*

/**
 * Trade escrow endpoints — every route is gated to the signed-in user,
 * and TradeService enforces "only the buyer / seller on this specific
 * trade can push the state forward" per method.
 */
@RestController
@RequestMapping("/api/trades")
@Slf4j
class TradeController {

    @Autowired TradeService tradeService

    /** Optional — surfaces the Trade Protection (`protected` flag +
     *  protection summary) on the single-trade payload. `required =
     *  false` so older test contexts that construct TradeController
     *  with only a TradeService still wire; `get()` null-guards it. */
    @Autowired(required = false) TradeProtectionService tradeProtectionService

    /** Optional — supplies the buyer's delivery offer code. */
    @Autowired(required = false) SteamDeliveryService steamDeliveryService

    /** Optional — the bot's own Steam account, shown beside the offer code. */
    @Autowired(required = false) SteamTradeBotService steamTradeBotService

    /** Adds the bot's SteamID64 (and persona name, when known) next to an
     *  offer code, so the buyer can check who the offer comes from. Adds
     *  nothing when the bot's account is unknown. */
    private void addBotIdentity(Map payload) {
        Map bot = steamTradeBotService?.botIdentity()
        if (bot?.steamId) {
            payload.botSteamId = bot.steamId
            if (bot.name) payload.botName = bot.name
        }
    }

    /** The buyer's delivery code, only for the buyer; null for anyone else. */
    private String deliveryCodeForViewer(Trade t, Long uid) {
        (t != null && t.buyerUserId == uid) ? steamDeliveryService?.deliveryCodeFor(t) : null
    }

    private Long requireUser(HttpServletRequest req) {
        def uid = req.session.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        if (uid == null) throw new UnauthorizedException()
        uid
    }

    private static boolean readOnlyKey(HttpServletRequest req) { req.getAttribute('sbox.apiScope') == 'RO' }

    /** A Steam trade link carries the token that lets anyone send its owner
     *  offers. A read-only key has no use for one. The bot can record the
     *  buyer's own link as the offer link, so that one is checked as well. */
    private static Map withoutTradeLinks(Map row) {
        Map out = new LinkedHashMap(row)
        out.remove('counterpartyTradeUrl')
        if ((out.tradeOfferUrl as String)?.contains('token=')) out.tradeOfferUrl = null
        out
    }

    @GetMapping
    ResponseEntity<List<Map>> mine(HttpServletRequest req) {
        // Enriched list — each row carries counterpartyTradeUrl +
        // counterpartyName so the Profile → Trades tab can show a
        // "Copy seller trade URL" button without the client having to
        // fan out /api/auth lookups per row. Capped at TRADE_LIST_CAP
        // (200); X-Total-Count header carries the true row count so
        // the Trades tab can render "Showing most recent 200 of N"
        // for power-users.
        def uid = requireUser(req)
        def rows = tradeService.listForUserWithCounterparty(uid)
        if (steamDeliveryService != null) {
            rows?.each { Map r ->
                if (r.buyerUserId == uid && r.id != null) {
                    def code = steamDeliveryService.deliveryCodeFor(new Trade(id: r.id as Long, buyerUserId: uid))
                    if (code) {
                        r.deliveryCode = code
                        addBotIdentity(r)
                    }
                }
            }
        }
        if (readOnlyKey(req)) rows = rows?.collect { withoutTradeLinks(it) }
        long total = tradeService.countForUser(uid)
        ResponseEntity.ok()
            .header("X-Total-Count", String.valueOf(total))
            .body(rows)
    }

    @GetMapping("/{id}")
    ResponseEntity<Map> get(@PathVariable Long id, HttpServletRequest req) {
        def uid = requireUser(req)
        def t = tradeService.get(id)
        // Enforce participant visibility at the controller too so a plain
        // GET can't enumerate trades by id.
        if (t.buyerUserId != uid && t.sellerUserId != uid) {
            throw new com.sboxmarket.exception.ForbiddenException("Not your trade")
        }
        // The single-trade payload is the Trade entity's fields plus the
        // Trade Protection surface: a `protected` boolean and, when the
        // trade is protected, a compact `protection` summary (status,
        // fee, coverage). Lets the trade UI render the "Protected" badge
        // without a second round-trip. tradeProtectionService is optional
        // (older wiring) — falls back to protected:false when absent.
        def protection = tradeProtectionService?.summary(id)
        def payload = tradePayload(t, protection)
        def code = deliveryCodeForViewer(t, uid)
        if (code) {
            payload.deliveryCode = code
            addBotIdentity(payload)
        }
        ResponseEntity.ok(readOnlyKey(req) ? withoutTradeLinks(payload) : payload)
    }

    /** Trade entity fields + the Trade Protection surface, as a Map so
     *  the `protected` flag can ride alongside the trade without a
     *  schema change to the Trade entity. */
    private static Map tradePayload(Trade t, Map protection) {
        [
            id:             t.id,
            listingId:      t.listingId,
            itemId:         t.itemId,
            itemName:       t.itemName,
            buyerUserId:    t.buyerUserId,
            sellerUserId:   t.sellerUserId,
            price:          t.price,
            feeAmount:      t.feeAmount,
            state:          t.state,
            note:           t.note,
            createdAt:      t.createdAt,
            updatedAt:      t.updatedAt,
            settledAt:      t.settledAt,
            sentAt:         t.sentAt,
            tradeOfferUrl:  t.tradeOfferUrl,
            // Trade Protection surface.
            protected:      protection != null,
            protection:     protection
        ]
    }

    @PostMapping("/{id}/accept")
    ResponseEntity<Trade> accept(@PathVariable Long id, HttpServletRequest req) {
        def uid = requireUser(req)
        ResponseEntity.ok(SaleWatch.confirm { tradeService.sellerAccept(uid, id) })
    }

    @PostMapping("/{id}/sent")
    ResponseEntity<Trade> markSent(@PathVariable Long id,
                                   @RequestBody(required = false) Map body,
                                   HttpServletRequest req) {
        // Batch 773 — optional `tradeOfferUrl` body param lets the seller
        // attach the Steam trade-offer link at Mark-Sent time. Legacy
        // clients posting no body still work (url falls through to null
        // and the service just skips the update).
        def url = body?.tradeOfferUrl as String
        def uid = requireUser(req)
        ResponseEntity.ok(SaleWatch.confirm { tradeService.sellerMarkSentByHand(uid, id, url) })
    }

    @PostMapping("/{id}/confirm")
    ResponseEntity<Trade> confirm(@PathVariable Long id, HttpServletRequest req) {
        def uid = requireUser(req)
        ResponseEntity.ok(SaleWatch.confirm { tradeService.buyerConfirm(uid, id) })
    }

    @PostMapping("/{id}/dispute")
    ResponseEntity<Trade> dispute(@PathVariable Long id, @RequestBody(required = false) Map body, HttpServletRequest req) {
        def reason = capReason(body?.reason as String)
        def uid = requireUser(req)
        ResponseEntity.ok(SaleWatch.confirm { tradeService.dispute(uid, id, reason) })
    }

    // ── Trade chat ───────────────────────────────────────────────────

    @GetMapping('/{id}/messages')
    ResponseEntity<List<com.sboxmarket.model.TradeMessage>> messages(@PathVariable Long id, HttpServletRequest req) {
        def uid = requireUser(req)
        // A script reading the thread with an API key is not its owner reading
        // it: no read receipt for the other side, and the badge stays.
        ResponseEntity.ok(req.getAttribute('sbox.apiAuth') ? tradeService.listMessages(id, uid, false)
            : tradeService.listMessages(id, uid))
    }

    @PostMapping('/{id}/messages')
    ResponseEntity<com.sboxmarket.model.TradeMessage> postMessage(@PathVariable Long id,
                                                                   @RequestBody Map body,
                                                                   HttpServletRequest req) {
        def text = body?.body as String
        if (text == null || text.trim().isEmpty()) {
            throw new com.sboxmarket.exception.BadRequestException('EMPTY_MESSAGE', 'Message body is required')
        }
        if (text.length() > 2000) {
            throw new com.sboxmarket.exception.BadRequestException('TOO_LONG', 'Messages must be under 2000 characters')
        }
        ResponseEntity.ok(tradeService.postMessage(id, requireUser(req), text))
    }

    @PostMapping("/{id}/cancel")
    ResponseEntity<Trade> cancel(@PathVariable Long id, @RequestBody(required = false) Map body, HttpServletRequest req) {
        def reason = capReason(body?.reason as String)
        def uid = requireUser(req)
        ResponseEntity.ok(SaleWatch.confirm { tradeService.cancel(uid, id, reason) })
    }

    private static String capReason(String raw) {
        if (raw != null && raw.length() > 2000) {
            throw new BadRequestException("REASON_TOO_LONG", "Reason must be under 2000 characters")
        }
        raw
    }
}

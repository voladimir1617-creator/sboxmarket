package com.sboxmarket.controller

import com.sboxmarket.config.WalletRace
import com.sboxmarket.dto.request.PlaceBidRequest
import com.sboxmarket.exception.ConflictException
import com.sboxmarket.exception.UnauthorizedException
import com.sboxmarket.model.Bid
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.BidService
import groovy.util.logging.Slf4j
import jakarta.servlet.http.HttpServletRequest
import jakarta.validation.Valid
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.http.ResponseEntity
import org.springframework.orm.ObjectOptimisticLockingFailureException
import org.springframework.web.bind.annotation.*

@RestController
@RequestMapping("/api/bids")
@Slf4j
class BidController {

    @Autowired BidService bidService
    @Autowired SteamUserRepository steamUserRepository
    @Autowired(required = false) com.sboxmarket.repository.ListingRepository listingRepository

    private Long requireUser(HttpServletRequest req) {
        def uid = req.session.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        if (uid == null) throw new UnauthorizedException()
        uid
    }

    @PostMapping
    ResponseEntity<Map> place(@Valid @RequestBody PlaceBidRequest body, HttpServletRequest req) {
        def uid = requireUser(req)
        def user = steamUserRepository.findById(uid).orElseThrow { new UnauthorizedException("Unknown user") }
        def bid = bidService.placeBid(uid, user.displayName ?: "Player",
            body.listingId, body.amount, body.maxAmount)
        def answer = [id: bid.id, amount: bid.amount, kind: bid.kind, status: bid.status]
        // The bid panel words a tie differently from a higher cap. Left out,
        // it told the bidder a rival "raised past" a cap that was matched.
        if (bid.tied) answer.tied = true
        ResponseEntity.ok(answer)
    }

    @GetMapping("/listing/{id}")
    ResponseEntity<List<Bid>> history(@PathVariable Long id, HttpServletRequest req) {
        def viewer = req.session.getAttribute(SteamAuthController.SESSION_USER_ID) as Long
        ResponseEntity.ok(bidService.historyFor(id, viewer))
    }

    /** Auction Buy-Now (batch 371). Closes the auction immediately at
     *  the seller's `buyNowPrice` and awards it to the caller. Only
     *  valid when `listing.buyNowPrice` is set and the auction hasn't
     *  already expired. 400 with `NO_BUY_NOW` if the auction doesn't
     *  support it.
     *
     *  Batch 961 — accepts an optional `{expectedPrice: "9.99"}` body.
     *  When present, rejects with 400 PRICE_CHANGED if the server-side
     *  buyNowPrice has drifted since the buyer loaded the modal. Same
     *  defence-in-depth pattern as POST /api/listings/{id}/buy. */
    @PostMapping("/listing/{id}/buy-now")
    ResponseEntity<Map> buyNowAuction(@PathVariable Long id,
                                      @RequestBody(required = false) Map body,
                                      HttpServletRequest req) {
        def uid = requireUser(req)
        def user = steamUserRepository.findById(uid).orElseThrow { new UnauthorizedException("Unknown user") }
        BigDecimal expected = null
        // Optional price-match guard. Runs BEFORE buyNowAuction() so the
        // transactional path isn't entered at a surprise price — mirrors
        // the buy-listing and cart-checkout guards.
        if (body?.expectedPrice != null) {
            expected = com.sboxmarket.util.MoneyParse.parse(body.expectedPrice, 'expectedPrice', 'INVALID_PRICE')
            def lOpt = listingRepository?.findById(id)?.orElse(null)
            if (lOpt != null && !com.sboxmarket.util.ListingSight.offMarket(lOpt) && lOpt.buyNowPrice != null &&
                    lOpt.buyNowPrice.compareTo(expected) != 0) {
                throw new com.sboxmarket.exception.BadRequestException("PRICE_CHANGED",
                    "The Buy Now price moved from \$${expected} to \$${lOpt.buyNowPrice}. You were not charged.")
            }
        }
        // Only the buyer's own wallet was busy: tried again, as a purchase is.
        def priceNow = {
            def now = listingRepository?.findById(id)?.orElse(null)
            now?.status != 'ACTIVE' || com.sboxmarket.util.ListingSight.offMarket(now) ? null : now.buyNowPrice
        }
        def listing
        try {
            listing = WalletRace.again(expected, priceNow) {
                com.sboxmarket.config.SaleWatch.confirm { bidService.buyNowAuction(uid, user.displayName ?: "Player", id) }
            }
        } catch (ObjectOptimisticLockingFailureException lost) {
            def now = WalletRace.lostWallet(lost) ? priceNow() : null
            if (now == null || (expected != null && now.compareTo(expected) != 0)) throw lost
            throw new ConflictException('WALLET_BUSY', WalletRace.BUSY)
        }
        ResponseEntity.ok([
            listingId: listing.id,
            status:    listing.status,
            price:     listing.currentBid,
            buyerUserId: listing.buyerUserId
        ])
    }

    @GetMapping("/auto")
    ResponseEntity<List<Bid>> autoBids(HttpServletRequest req) {
        ResponseEntity.ok(bidService.autoBidsForUser(requireUser(req)))
    }

    /** Every bid the caller currently has live (WINNING + OUTBID). Drives
     *  the Profile → Active Bids tab — lets users see every auction they're
     *  still in without walking each listing individually. */
    @GetMapping("/my-active")
    ResponseEntity<List<Bid>> myActive(HttpServletRequest req) {
        ResponseEntity.ok(bidService.liveBidsForUser(requireUser(req)))
    }

    /** Past bids (WON/LOST/CANCELLED) — drives Profile → Bids → Past
     *  sub-tab (batch 361). Capped at 100 most-recent server-side. */
    @GetMapping("/my-past")
    ResponseEntity<List<Bid>> myPast(HttpServletRequest req) {
        ResponseEntity.ok(bidService.pastBidsForUser(requireUser(req)))
    }

    /** Cancel auto-raise on a single bid. Doesn't retract the bid itself
     *  (CSFloat-style semantics — current winning bid stands), just
     *  clears the ceiling so the auto-bid bot stops raising on the user's
     *  behalf. Only the bid's own owner can call this. */
    @PostMapping("/auto/{bidId}/cancel")
    ResponseEntity<Map> cancelAutoBid(@PathVariable Long bidId, HttpServletRequest req) {
        def n = bidService.cancelAutoBid(requireUser(req), bidId)
        ResponseEntity.ok([id: bidId, cancelled: n])
    }

    /** The leader's cap on one auction, set or changed without a new bid. */
    @PostMapping("/auto/listing/{listingId}")
    ResponseEntity<Map> changeCap(@PathVariable Long listingId, @RequestBody Map body, HttpServletRequest req) {
        def uid = requireUser(req)
        def cap = com.sboxmarket.util.MoneyParse.parse(body?.maxAmount, 'maxAmount', 'INVALID_MAX_BID')
        def bid = bidService.changeCap(uid, listingId, cap)
        ResponseEntity.ok([id: bid.id, amount: bid.amount, maxAmount: bid.maxAmount, status: bid.status])
    }

    /** Bulk cancel all of the viewer's active auto-raises. Returns the
     *  number of rows touched. */
    @PostMapping("/auto/cancel-all")
    ResponseEntity<Map> cancelAllAutoBids(HttpServletRequest req) {
        def n = bidService.cancelAllAutoBidsForUser(requireUser(req))
        ResponseEntity.ok([cancelled: n])
    }
}

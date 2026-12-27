package com.sboxmarket

import com.sboxmarket.model.Offer
import com.sboxmarket.repository.OfferRepository
import com.sboxmarket.service.OfferService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.context.ApplicationContext
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/**
 * A seller who counters an offer answers it; once the counter thread ends
 * (buyer accepts or declines the counter, it lapses, the buyer raises) the
 * buyer's original goes COUNTERED -> CLOSED. The response-rate counts only
 * knew ACCEPTED / REJECTED / COUNTERED / EXPIRED, so every finished counter
 * thread dropped out of the stall's "% offer response rate", and a seller
 * who bargained a lot read as if they had ignored most offers.
 */
@SpringBootTest
@ActiveProfiles("test")
class OfferResponseRateClosedCounterSpec extends Specification {

    @Autowired ApplicationContext ctx

    def "a CLOSED counter thread counts as a seller response"() {
        given:
        def repo = ctx.getBean(OfferRepository)
        long seller = 8_000_000_000L + (System.nanoTime() % 1_000_000_000L)
        // The seller's number is no listing's: another spec's sale of a real one would drop the lapsed offer.
        def seed = { String status, long buyer ->
            repo.save(new Offer(listingId: seller, buyerUserId: buyer, sellerUserId: seller,
                amount: new BigDecimal('5.00'), askingPrice: new BigDecimal('6.00'),
                status: status, author: 'USER'))
        }
        // Four countered threads that finished, and one buyer's second offer left to expire.
        (41L..44L).each { seed('CLOSED', it) }
        seed('EXPIRED', 44L)
        def service = new OfferService(offerRepository: repo)

        expect:
        repo.sellerResponsesByBuyer(seller).collect { it as List }.sort { it[0] } ==
            [[41L, 1L, 1L], [42L, 1L, 1L], [43L, 1L, 1L], [44L, 2L, 1L]]
        service.responseRatePct(seller) == 87.5d
    }
}

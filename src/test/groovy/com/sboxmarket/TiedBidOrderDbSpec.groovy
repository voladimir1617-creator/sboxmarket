package com.sboxmarket

import com.sboxmarket.model.Bid
import com.sboxmarket.repository.BidRepository
import com.sboxmarket.service.BidService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import org.springframework.transaction.annotation.Transactional
import spock.lang.Specification

/** The leader's auto-raise is saved after the bid it tied, so ordering a tie
 *  by time alone put the losing bid at the top of the history. */
@SpringBootTest
@ActiveProfiles("test")
@Transactional
class TiedBidOrderDbSpec extends Specification {

    @Autowired BidRepository bidRepo
    @Autowired BidService bidService

    def "a tied auction lists the leading bid above the bid it tied"() {
        given:
        long lid = 900_000_000L + (System.nanoTime() % 1_000_000L)
        long t = System.currentTimeMillis()
        def row = { long who, String amt, String status, long at ->
            bidRepo.save(new Bid(listingId: lid, bidderUserId: who, bidderName: 'x', amount: new BigDecimal(amt),
                kind: 'AUTO', status: status, createdAt: at))
        }
        row(7L, '20', 'OUTBID', t)
        row(10L, '40', leader == 'WON' ? 'LOST' : 'OUTBID', t + 1)
        def lead = row(7L, '40', leader, t + 2)
        bidRepo.flush()

        expect:
        bidRepo.findByListing(lid).first().id == lead.id
        bidService.historyFor(lid)*.status.first() == leader
        bidService.historyFor(lid)*.amount == [40, 40, 20]

        where:
        leader << ['WINNING', 'WON']
    }
}

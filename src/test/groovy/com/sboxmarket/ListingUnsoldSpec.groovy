package com.sboxmarket

import com.fasterxml.jackson.databind.ObjectMapper
import com.sboxmarket.model.Listing
import spock.lang.Specification

/** An auction nobody paid for goes back to its seller as SOLD to themselves. */
class ListingUnsoldSpec extends Specification {

    def "only a listing that left without a sale says so, and never who bought it"() {
        when:
        def json = new ObjectMapper().writeValueAsString(
            new Listing(status: status, sellerUserId: seller, buyerUserId: buyer))

        then:
        json.contains('"unsold":true') == unsold
        json.contains('"unsold"') == unsold
        !json.contains('buyerUserId')

        where:
        status      | seller | buyer || unsold
        'SOLD'      | 7L     | 7L    || true
        'EXPIRED'   | null   | null  || true
        'SOLD'      | 7L     | 8L    || false
        'SOLD'      | null   | 8L    || false
        'ACTIVE'    | 7L     | null  || false
        'CANCELLED' | 7L     | null  || false
    }
}

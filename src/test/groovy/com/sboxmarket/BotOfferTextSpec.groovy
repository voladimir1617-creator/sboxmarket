package com.sboxmarket

import com.sboxmarket.service.SteamDeliveryService
import com.sboxmarket.service.SteamEscrowService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/** The offer in Steam carries the name the site carries, or a careful seller takes it for a fake. */
@SpringBootTest(properties = 'steam.delivery.offer-message=My own words')
@ActiveProfiles("test")
class BotOfferTextSpec extends Specification {

    @Autowired SteamEscrowService escrow
    @Autowired SteamDeliveryService delivery

    def "the default text says SkinBox, and a setting still wins"() {
        expect:
        escrow.offerMessage == 'SkinBox deposit'
        delivery.offerMessage == 'My own words'
        SteamDeliveryService.getDeclaredField('offerMessage')
            .getAnnotation(org.springframework.beans.factory.annotation.Value).value() == '${steam.delivery.offer-message:SkinBox delivery}'
    }
}

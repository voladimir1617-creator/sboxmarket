package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.ListingRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.LoadoutService
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.boot.test.context.SpringBootTest
import org.springframework.test.context.ActiveProfiles
import spock.lang.Specification

/** A loadout can be put in the cart as a set, so it must know which of its
 *  items can be bought outright: an auction's top bid is not a price to buy at. */
@SpringBootTest(properties = ['spring.datasource.url=jdbc:h2:mem:loadoutset;DB_CLOSE_DELAY=-1;DB_CLOSE_ON_EXIT=FALSE'])
@ActiveProfiles("test")
class LoadoutBuyableSetDbSpec extends Specification {

    @Autowired LoadoutService loadoutService
    @Autowired SteamUserRepository userRepo
    @Autowired ItemRepository itemRepo
    @Autowired ListingRepository listingRepo

    private Item hat(String name, BigDecimal price, String type, boolean hidden = false) {
        def item = itemRepo.save(new Item(name: name, category: 'Hats', rarity: 'Standard', supply: 1, totalSold: 0,
            lowestPrice: price, isListed: true, iconEmoji: 'H'))
        listingRepo.save(new Listing(item: item, sellerName: 'S', condition: '', price: price,
            status: 'ACTIVE', listingType: type, hidden: hidden))
        item
    }

    def "Generate and the slots tell an item to buy from one that is only in an auction"() {
        given:
        def owner = userRepo.save(new SteamUser(steamId64: '76561190000000077', displayName: 'lab'))
        def auction = hat('Auction hat', 0.01G, 'AUCTION')
        def hidden = hat('Hidden hat', 0.02G, 'BUY_NOW', true)
        def fixed = hat('Fixed hat', 0.03G, 'BUY_NOW')
        def loadout = loadoutService.create(owner.id, 'lab', 'Set', '', 'PUBLIC')

        when: 'Generate picks the cheapest hat'
        def slots = loadoutService.autoGenerate(owner.id, loadout.id, 1G)

        then: 'neither the auction nor the hidden listing is offered'
        slots.find { it.slot == 'Hats' }.itemId == fixed.id
        !slots*.itemId.contains(auction.id)
        !slots*.itemId.contains(hidden.id)

        when: 'the owner adds the auction hat by hand'
        loadoutService.setSlot(owner.id, loadout.id, 'Wild', auction.id)
        def view = loadoutService.getWithSlots(loadout.id).slots.collectEntries { [it.slot, it] }

        then:
        view['Hats'].buyNow
        !view['Wild'].buyNow
        !view['Boots'].buyNow
    }
}

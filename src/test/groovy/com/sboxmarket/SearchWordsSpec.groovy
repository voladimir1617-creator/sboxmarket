package com.sboxmarket

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.model.SavedSearch
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.service.ItemService
import com.sboxmarket.service.SavedSearchService
import com.sboxmarket.util.SearchWords
import spock.lang.Specification
import spock.lang.Unroll

/**
 * "hats", "hat wizard" and "wizard hats" each said nobody was selling that,
 * with Wizard Hat for sale: the whole text had to appear in the name as typed.
 */
class SearchWordsSpec extends Specification {

    @Unroll
    def "'#q' #verb #name (#category)"() {
        expect:
        SearchWords.matches(q, name, category, 'Limited') == found

        and: 'a saved search alerts on what the grid shows'
        SavedSearchService.matches(new SavedSearch(q: q),
            new Listing(item: new Item(name: name, category: category, rarity: 'Limited'), price: 1G)) == found

        where:
        q                | name                    | category      | found
        'wizard hats'    | 'Wizard Hat'            | 'Hats'        | true
        'HAT wizard'     | 'Wizard Hat'            | 'Hats'        | true
        'wizard-hat'     | 'Wizard Hat'            | 'Hats'        | true
        'wiz ha'         | 'Wizard Hat'            | 'Hats'        | true
        'hoodies'        | 'Halloween Hoodie 2025' | 'Jackets'     | true
        'watches'        | 'Black Modern Watch'    | 'Accessories' | true
        'glasses'        | 'Safety Glasses'        | 'Accessories' | true
        'mob boss'       | 'Mob Boss Shoes'        | 'Boots'       | true
        'boots'          | 'Mob Boss Shoes'        | 'Boots'       | true
        'pants'          | 'Denim Jeans'           | 'Pants'       | true
        'brn-101'        | 'Brainy BRN-101'        | 'Accessories' | true
        'wizard, hat'    | 'Wizard Hat'            | 'Hats'        | true
        '"wizard hat"'   | 'Wizard Hat'            | 'Hats'        | true
        '\u201Cwizard hat\u201D' | 'Wizard Hat'   | 'Hats'        | true
        'wizard hat!'    | 'Wizard Hat'            | 'Hats'        | true
        'wizard & (hats)' | 'Wizard Hat'           | 'Hats'        | true
        'santa\u2019s'  | "Santa's Hat"           | 'Hats'        | true
        '"'              | 'Wizard Hat'            | 'Hats'        | false
        '&'              | 'Wizard Hat'            | 'Hats'        | false
        '100%'           | 'Wizard Hat'            | 'Hats'        | false
        // One hat or many: both name the category.
        'hat'            | 'Faux hawk Hair'        | 'Hats'        | true
        'red hat'        | 'Red Beanie'            | 'Hats'        | true
        'Black Jacket'   | 'Black Leather Coat'    | 'Jackets'     | true
        'gold accessory' | 'Gold Earrings'         | 'Accessories' | true
        'limited boot'   | 'Banana Slippers'       | 'Boots'       | true
        'limited lunar jacket' | 'Lunar Jacket 2026' | 'Jackets'   | true
        // Its picture may be red; no field says so.
        'red hat'        | 'Santa Cap'             | 'Hats'        | false
        'red hat'        | 'Red Shirt'             | 'Shirts'      | false
        'scarce hat'     | 'Wizard Hat'            | 'Hats'        | false
        'all'            | 'Wizard Hat'            | 'Hats'        | false
        'wizard hats'    | 'Wizard Gown'           | 'Jackets'     | false
        'wizard hats'    | 'Chef Hat'              | 'Workshop'    | false
        '-'              | 'Wizard Hat'            | 'Hats'        | false
        '%'              | 'Wizard Hat'            | 'Hats'        | false
        // The game's and the site's own names say nothing about the skin.
        'sbox hoodie'    | 'Halloween Hoodie 2025' | 'Jackets'     | true
        's&box hoodie'   | 'Halloween Hoodie 2025' | 'Jackets'     | true
        'S & Box hats'   | 'Wizard Hat'            | 'Hats'        | true
        'wizard hat sbox' | 'Wizard Hat'           | 'Hats'        | true
        'SkinBox s-box wizard' | 'Wizard Hat'      | 'Hats'        | true
        'sbox hoodie'    | 'Wizard Hat'            | 'Hats'        | false
        // Nothing else typed: looked for as it is.
        'sbox'           | 'Wizard Hat'            | 'Hats'        | false
        's&box'          | 'Wizard Hat'            | 'Hats'        | false
        // Part of another word, it is that word.
        "santa's box"    | 'Santa Cap'             | 'Hats'        | false
        'jukebox hat'    | 'Wizard Hat'            | 'Hats'        | false
        verb = found ? 'finds' : 'does not find'
    }

    @Unroll
    def "the typo '#q' is close to '#near' only"() {
        expect:
        ['Wizard Hat', 'Halloween Hoodie 2025', 'Fisherman Cap', 'Bag'].findAll {
            SearchWords.typoDistance(q, it) >= 0
        } == near

        where:
        q                | near
        'wizzard'        | ['Wizard Hat']
        'wziard hat'     | ['Wizard Hat']
        'wizardhat'      | ['Wizard Hat']
        'hallowen hoody' | ['Halloween Hoodie 2025']
        'fishermans cap' | ['Fisherman Cap']
        'sbox wizzard'   | ['Wizard Hat']
        'bqg'            | []
        'zzzzzz'         | []
        '%%%%'           | []
    }

    @Unroll
    def "'#q' forgives a typo in a category or rarity too"() {
        expect:
        [['Red Beanie', 'Hats', 'Standard'], ['Leather Coat', 'Jackets', 'Limited'], ['Gold Earrings', 'Accessories', 'Standard']].findAll {
            SearchWords.typoDistance(q, it[0], it[1], it[2]) >= 0
        }*.first() == near

        where:
        q               | near
        'lether jaket'  | ['Leather Coat']
        'limted coat'   | ['Leather Coat']
        'gold accesory' | ['Gold Earrings']
        'baenie hat'    | ['Red Beanie']
        'blue hat'      | []
    }

    def "suggestions match word by word, and names near a typo put skins for sale first"() {
        given:
        def hat  = new Item(id: 1L, name: 'Wizard Hat',  category: 'Hats',    lowestPrice: 7G, isListed: false)
        def gown = new Item(id: 2L, name: 'Wizard Gown', category: 'Jackets', lowestPrice: 6G, isListed: true)
        def shoe = new Item(id: 3L, name: 'Mob Shoes',   category: 'Boots',   lowestPrice: 1G, isListed: true)
        List<Object[]> names = [hat, gown, shoe].collect { [it.id, it.name, it.isListed, it.category, it.rarity] as Object[] }
        def repo = Stub(ItemRepository) {
            searchByName('wizard') >> [hat, gown]
            searchByName('boot')   >> []
            findByCategory('Boots') >> [shoe]
            searchNames() >> names
            findAllById(_) >> [hat, gown, shoe]
        }
        def service = new ItemService(itemRepository: repo)

        expect:
        service.search('hats wizard', 'All', 'All', 'price_desc', null, null)*.name == ['Wizard Hat']
        service.search('boots', 'All', 'All', 'price_desc', null, null)*.name == ['Mob Shoes']
        service.search('boot', 'All', 'All', 'price_desc', null, null)*.name == ['Mob Shoes']
        service.closestByName('wizzard', 5)*.name == ['Wizard Gown', 'Wizard Hat']
    }
}

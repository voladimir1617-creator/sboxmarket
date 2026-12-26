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
        SearchWords.matches(q, name, category) == found

        and: 'a saved search alerts on what the grid shows'
        SavedSearchService.matches(new SavedSearch(q: q),
            new Listing(item: new Item(name: name, category: category), price: 1G)) == found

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
        'hat'            | 'Faux hawk Hair'        | 'Hats'        | false
        'wizard hats'    | 'Wizard Gown'           | 'Jackets'     | false
        'wizard hats'    | 'Chef Hat'              | 'Workshop'    | false
        '-'              | 'Wizard Hat'            | 'Hats'        | false
        '%'              | 'Wizard Hat'            | 'Hats'        | false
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
        'bqg'            | []
        'zzzzzz'         | []
        '%%%%'           | []
    }

    def "suggestions match word by word, and names near a typo put skins for sale first"() {
        given:
        def hat  = new Item(id: 1L, name: 'Wizard Hat',  category: 'Hats',    lowestPrice: 7G, isListed: false)
        def gown = new Item(id: 2L, name: 'Wizard Gown', category: 'Jackets', lowestPrice: 6G, isListed: true)
        def shoe = new Item(id: 3L, name: 'Mob Shoes',   category: 'Boots',   lowestPrice: 1G, isListed: true)
        List<Object[]> names = [hat, gown, shoe].collect { [it.id, it.name, it.isListed] as Object[] }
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
        service.closestByName('wizzard', 5)*.name == ['Wizard Gown', 'Wizard Hat']
    }
}

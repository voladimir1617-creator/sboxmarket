package com.sboxmarket.repository

import com.sboxmarket.model.Item
import com.sboxmarket.model.Listing
import com.sboxmarket.util.SearchWords
import jakarta.persistence.criteria.Predicate
import org.springframework.data.jpa.domain.Specification

/**
 * The Database page's search when the typed text is more than one plain word:
 * the same rules as the market grid (see SearchWords), with the same filters
 * as ItemRepository.searchCatalogue / searchListedCatalogue.
 */
final class CatalogueSearch {

    private CatalogueSearch() { /* static-only */ }

    /** Whether one plain LIKE on the text answers the same as its words do. */
    static boolean isPlain(String escaped, List<SearchWords.Word> words) {
        words.isEmpty() || (words.size() == 1 && !SearchWords.reachPastNames(words) && words[0].text == escaped)
    }

    /**
     * @param words    from LIKE-escaped text
     * @param category '' for any, like searchCatalogue
     * @param zeroLast the figure to sort by, lowest first with the zeros last
     *        (null for none); the page request then carries no sort of its own
     */
    static Specification<Item> of(List<SearchWords.Word> words, String category, String rarity,
                                  BigDecimal minPrice, BigDecimal maxPrice,
                                  boolean listedOnly, String zeroLast) {
        { root, query, cb ->
            List<Predicate> where = words.collect { w ->
                def any = [cb.like(cb.lower(root.get('name')), '%' + w.text.toLowerCase() + '%', '\\' as char)]
                if (w.category != null) any << cb.equal(root.get('category'), w.category)
                if (w.rarity != null)   any << cb.equal(root.get('rarity'), w.rarity)
                cb.or(any as Predicate[])
            }
            if (category) where << cb.equal(root.get('category'), category)
            if (rarity)   where << cb.equal(root.get('rarity'), rarity)
            def price = root.<BigDecimal> get('lowestPrice')
            if (minPrice != null || maxPrice != null) where << cb.greaterThan(price, BigDecimal.ZERO)
            if (minPrice != null) where << cb.greaterThanOrEqualTo(price, minPrice)
            if (maxPrice != null) where << cb.lessThanOrEqualTo(price, maxPrice)
            if (listedOnly) {
                def live = query.subquery(Long)
                def l = live.from(Listing)
                live.select(l.get('id')).where(
                    cb.equal(l.get('item'), root),
                    cb.equal(l.get('status'), 'ACTIVE'),
                    cb.or(cb.isNull(l.get('hidden')), cb.isFalse(l.get('hidden'))))
                where << cb.exists(live)
            }
            // The count query takes no order.
            if (zeroLast && query.resultType == Item) {
                query.orderBy(
                    cb.asc(cb.selectCase().when(cb.gt(root.<Number> get(zeroLast), 0), 0).otherwise(1)),
                    cb.asc(root.get(zeroLast)), cb.asc(root.get('id')))
            }
            cb.and(where as Predicate[])
        } as Specification<Item>
    }
}

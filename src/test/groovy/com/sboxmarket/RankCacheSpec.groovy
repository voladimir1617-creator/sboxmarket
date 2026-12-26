package com.sboxmarket

import com.sboxmarket.util.RankCache
import spock.lang.Specification

class RankCacheSpec extends Specification {

    def "hands out the ranking until it runs out, then sends one caller to rank again"() {
        given:
        def cache = new RankCache<List<Long>>(1_000L)

        expect: 'nothing known yet'
        cache.get('k', 0L) == null

        when:
        cache.put('k', [3L, 1L], 0L)

        then:
        cache.get('k', 999L) == [3L, 1L]
        cache.get('other', 999L) == null
        cache.get('k', 1_000L) == null          // this one ranks
        cache.get('k', 1_001L) == [3L, 1L]      // the rest don't wait for it
        cache.get('k', 2_000L) == null          // and never for long, even if it failed

        when:
        cache.put('k', [9L], 1_500L)

        then:
        cache.get('k', 2_400L) == [9L]
    }
}

package com.sboxmarket.util

/**
 * How typed search text matches a skin, for the market grid, the search
 * suggestions and saved-search alerts alike.
 *
 * Every word must appear in the skin's name, in any order, so "hat wizard"
 * and "wizard-hat" find Wizard Hat. A plural finds the singular ("hoodies"
 * finds Halloween Hoodie). A word that names a category, one or many ("boot",
 * "boots"), or a rarity ("limited") also finds that category's or rarity's
 * skins, so "red hat" finds a Red Beanie. A colour counts only where the name
 * says it: SkinBox holds no colour of a skin. Quotes, brackets and stops
 * around a word are not part of it: "wizard, hat" and "(hat)". The game's or the
 * site's own name beside other words says nothing about the skin: "s&box hoodie"
 * is "hoodie". The search page's copy for the Buy orders
 * board is nameMatchesSearch in app.js.
 */
final class SearchWords {

    private SearchWords() { /* static-only */ }

    static final int MAX_WORDS = 8

    /** Punctuation at either end of a word. Not % _ or the backslash, which carry the LIKE escaping. */
    private static final String AROUND = /^["'\u2018\u201C\u201D\u00AB\u00BB()\[\]{}.:;!?]+|["'\u2018\u201C\u201D\u00AB\u00BB()\[\]{}.:;!?]+$/

    /** "sbox", "s&box", "s-box", "s box" and "SkinBox", as whole words. */
    private static final String OUR_NAMES = /(?i)(?<![\p{L}\p{N}'])(s\s*&\s*box|s[\s\-]?box|skinbox)(?![\p{L}\p{N}])/

    private static List<String> split(String text) {
        text.split(/[\s\-\u2013\u2014,&]+/).collect { it.replaceAll(AROUND, '') }.findAll { !it.isEmpty() }
    }

    static class Word {
        /** Looked for inside the name; keeps the caller's LIKE escaping. */
        String text
        /** The category this word names, or null. */
        String category
        /** The rarity this word names, or null. */
        String rarity

        boolean inName(String lowerName) { lowerName.contains(text.toLowerCase()) }
        boolean isFact(String itemCategory, String itemRarity) {
            (category != null && category == itemCategory) || (rarity != null && rarity == itemRarity)
        }
    }

    /** Off-Market goes by "Scarce" on every page. */
    private static final Map<String, String> RARITY_WORDS = [limited: 'Limited', standard: 'Standard', scarce: 'Off-Market'].asImmutable()

    static List<Word> parse(String raw) {
        // A phone types a curly apostrophe; skin names carry the straight one.
        def text = (raw ?: '').trim().replace('\u2019', "'")
        if (text.isEmpty()) return []
        def parts = split(text.replaceAll(OUR_NAMES, ' ')) ?: split(text)
        // Only punctuation: look for it as typed rather than match everything.
        if (parts.isEmpty()) parts = [text]
        parts.take(MAX_WORDS).collect { String part ->
            new Word(text: singular(part), category: categoryOf(part), rarity: RARITY_WORDS[part.toLowerCase()])
        }
    }

    /** "hat" and "hats" are Hats, "accessory" and "accessories" Accessories. */
    private static String categoryOf(String word) {
        def low = word.toLowerCase()
        def many = low.endsWith('y') ? low[0..-2] + 'ies' : low + 's'
        ListingEnums.CATEGORIES.find { it != 'All' && it.toLowerCase() in [low, many] }
    }

    /** Whether some word can match without being in the name. Suggestions then
     *  put skins with every word in the name first (see allInName). */
    static boolean reachPastNames(List<Word> words) {
        words.any { it.category != null || it.rarity != null }
    }

    static boolean allInName(List<Word> words, String name) {
        def low = (name ?: '').toLowerCase()
        words.every { it.inName(low) }
    }

    /** Always a prefix of the word, so nothing the plural matched is lost. */
    private static String singular(String word) {
        if (word.length() < 4) return word
        if (word ==~ /(?i).*(ch|sh|ss|x)es/) return word.substring(0, word.length() - 2)
        word ==~ /(?i).*[^s]s/ ? word.substring(0, word.length() - 1) : word
    }

    /** @param raw plain text, not LIKE-escaped */
    static boolean matches(String raw, String name, String category, String rarity) {
        matches(parse(raw), name, category, rarity)
    }

    static boolean matches(List<Word> words, String name, String category, String rarity) {
        def low = (name ?: '').toLowerCase()
        words.every { it.inName(low) || it.isFact(category, rarity) }
    }

    static String unescapeLike(String escaped) {
        escaped?.replaceAll(/\\(.)/, '$1')
    }

    /** Whether a typo or two could turn every typed word into part of this
     *  name, or into its category or rarity. Lower is closer; -1 is not close. */
    static int typoDistance(String raw, String name, String category = null, String rarity = null) {
        typoDistance(parse(raw.toLowerCase()), name, category, rarity)
    }

    /** @param words from lower-case text: one parse for a whole catalogue */
    static int typoDistance(List<Word> words, String name, String category, String rarity) {
        def typed = words*.text
        def named = (name ?: '').toLowerCase().split(/[\s\-]+/).findAll { !it.isEmpty() }
        if (typed.isEmpty() || named.isEmpty()) return -1
        // "wizardhat"
        if (named.join('').contains(typed.join(''))) return 0
        def kind = singular(category ?: '').toLowerCase()
        def facts = [kind, kind.endsWith('ie') ? kind[0..-3] + 'y' : null, RARITY_WORDS.find { it.value == rarity }?.key].findAll()
        int total = 0
        for (Word w : words) {
            String t = w.text
            int allowed = t.length() < 4 ? 0 : t.length() < 6 ? 1 : 2
            int best = named.collect { String n ->
                n.contains(t) ? 0 : Math.min(edits(t, n), edits(t, n.take(t.length())))
            }.min()
            if (best > allowed) {
                // One worse than the same typo in a name, so names come first.
                best = w.isFact(category, rarity) ? 1 : facts.collect { edits(t, it) }.findAll { it <= allowed }.min()?.plus(1) ?: -1
                if (best < 0) return -1
            }
            total += best
        }
        total
    }

    /** Letters added, dropped, changed, or swapped with their neighbour. */
    @groovy.transform.CompileStatic
    private static int edits(String a, String b) {
        int[][] d = new int[a.length() + 1][b.length() + 1]
        for (int i = 0; i <= a.length(); i++) d[i][0] = i
        for (int j = 0; j <= b.length(); j++) d[0][j] = j
        for (int i = 1; i <= a.length(); i++) {
            for (int j = 1; j <= b.length(); j++) {
                int cost = a.charAt(i - 1) == b.charAt(j - 1) ? 0 : 1
                d[i][j] = Math.min(Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1), d[i - 1][j - 1] + cost)
                if (i > 1 && j > 1 && a.charAt(i - 1) == b.charAt(j - 2) && a.charAt(i - 2) == b.charAt(j - 1)) {
                    d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1)
                }
            }
        }
        d[a.length()][b.length()]
    }
}

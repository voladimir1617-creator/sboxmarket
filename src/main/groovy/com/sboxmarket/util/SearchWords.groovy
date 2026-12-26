package com.sboxmarket.util

/**
 * How typed search text matches a skin, for the market grid, the search
 * suggestions and saved-search alerts alike.
 *
 * Every word must appear in the skin's name, in any order, so "hat wizard"
 * and "wizard-hat" find Wizard Hat. A plural finds the singular ("hoodies"
 * finds Halloween Hoodie), and a category's own name ("boots", "pants") also
 * finds that category's skins. Quotes, brackets and stops around a word are
 * not part of it: "wizard, hat" and "(hat)". The search page's copy for the Buy orders
 * board is nameMatchesSearch in app.js.
 */
final class SearchWords {

    private SearchWords() { /* static-only */ }

    static final int MAX_WORDS = 8

    /** Punctuation at either end of a word. Not % _ or the backslash, which carry the LIKE escaping. */
    private static final String AROUND = /^["'\u2018\u201C\u201D\u00AB\u00BB()\[\]{}.:;!?]+|["'\u2018\u201C\u201D\u00AB\u00BB()\[\]{}.:;!?]+$/

    static class Word {
        /** Looked for inside the name; keeps the caller's LIKE escaping. */
        String text
        /** The category this word names, or null. */
        String category
    }

    static List<Word> parse(String raw) {
        // A phone types a curly apostrophe; skin names carry the straight one.
        def text = (raw ?: '').trim().replace('\u2019', "'")
        if (text.isEmpty()) return []
        def parts = text.split(/[\s\-\u2013\u2014,&]+/).collect { it.replaceAll(AROUND, '') }.findAll { !it.isEmpty() }
        // Only punctuation: look for it as typed rather than match everything.
        if (parts.isEmpty()) parts = [text]
        parts.take(MAX_WORDS).collect { String part ->
            def category = ListingEnums.canonEnum(part, ListingEnums.CATEGORIES, null)
            new Word(text: singular(part), category: category == 'All' ? null : category)
        }
    }

    /** Always a prefix of the word, so nothing the plural matched is lost. */
    private static String singular(String word) {
        if (word.length() < 4) return word
        if (word ==~ /(?i).*(ch|sh|ss|x)es/) return word.substring(0, word.length() - 2)
        word ==~ /(?i).*[^s]s/ ? word.substring(0, word.length() - 1) : word
    }

    /** @param raw plain text, not LIKE-escaped */
    static boolean matches(String raw, String name, String category) {
        matches(parse(raw), name, category)
    }

    static boolean matches(List<Word> words, String name, String category) {
        def low = (name ?: '').toLowerCase()
        words.every { low.contains(it.text.toLowerCase()) || (it.category != null && it.category == category) }
    }

    static String unescapeLike(String escaped) {
        escaped?.replaceAll(/\\(.)/, '$1')
    }

    /** Whether a typo or two could turn every typed word into part of this
     *  name. Lower is closer; -1 is not close. */
    static int typoDistance(String raw, String name) {
        def typed = parse(raw.toLowerCase())*.text
        def named = (name ?: '').toLowerCase().split(/[\s\-]+/).findAll { !it.isEmpty() }
        if (typed.isEmpty() || named.isEmpty()) return -1
        // "wizardhat"
        if (named.join('').contains(typed.join(''))) return 0
        int total = 0
        for (String t : typed) {
            int allowed = t.length() < 4 ? 0 : t.length() < 6 ? 1 : 2
            int best = named.collect { String n ->
                n.contains(t) ? 0 : Math.min(edits(t, n), edits(t, n.take(t.length())))
            }.min()
            if (best > allowed) return -1
            total += best
        }
        total
    }

    /** Letters added, dropped, changed, or swapped with their neighbour. */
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

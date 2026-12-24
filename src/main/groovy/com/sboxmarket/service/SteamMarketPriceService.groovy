package com.sboxmarket.service

import com.sboxmarket.model.Item
import com.sboxmarket.model.SteamPricePoint
import com.sboxmarket.model.SteamSyncState
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.SteamPricePointRepository
import com.sboxmarket.repository.SteamSyncStateRepository
import com.sboxmarket.repository.WatchlistItemRepository
import groovy.json.JsonSlurper
import groovy.util.logging.Slf4j
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.data.domain.PageRequest
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service

import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ThreadLocalRandom
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.GZIPInputStream

/**
 * Follows live Steam Community Market prices, one item at a time.
 *
 * Steam only answers one item per request (market/priceoverview) and blocks an
 * address that asks too fast, so requests are the scarce thing. Every tick asks
 * for the single item that is most overdue for its own refresh interval:
 * listed, watched, recently viewed and pricey items come round every 30 to 60
 * minutes, dead ones a few times a day (see {@link #refreshInterval}).
 *
 * Progress lives in the item rows (steam_checked_at) and the rate-limit pause
 * in steam_sync_state, so a restart, a sleeping host or a 429 resumes at the
 * most overdue item instead of starting over.
 *
 * It writes the Steam columns of an item and steam_price_history. It never
 * writes a listing's price or Item.lowestPrice, which are SkinBox's own.
 * {@link SteamPriceRules} decides what a quote is worth.
 */
@Service
@Slf4j
class SteamMarketPriceService {

    static final String SBOX_APP_ID = '590830'

    static final long MINUTE_MS = 60_000L
    static final long HOUR_MS   = 60L * MINUTE_MS

    /** Refresh interval of the hottest items. */
    static final long SYNC_INTERVAL_MS = 30L * MINUTE_MS

    /** Steam 429'd every pace faster than one request per 8s. */
    static final long REQUEST_GAP_MS    = 10_000L
    static final long REQUEST_JITTER_MS = 4_000L

    /** First pause after a 429; doubles for each one in a row. */
    static final long BLOCK_BASE_MS = 15L * MINUTE_MS
    static final long BLOCK_MAX_MS  = 12L * HOUR_MS
    /** Retry-After is honoured in full up to this. */
    static final long RETRY_AFTER_MAX_MS = 48L * HOUR_MS

    /** The queue is rebuilt this often so new listings and views count, and at
     *  most once a minute while nothing is due. */
    static final long PLAN_TTL_MS   = 5L * MINUTE_MS
    static final long PLAN_IDLE_MS  = MINUTE_MS

    static final long VIEW_WINDOW_MS   = 24L * HOUR_MS
    static final int  VIEW_MAX_KEYS    = 5_000
    static final BigDecimal HIGH_VALUE = new BigDecimal('10.00')

    /** "Not listed" answers in a row before a known price is dropped. */
    static final int MISSES_BEFORE_DROP = 3

    static final int HISTORY_DAYS = 400

    @Autowired ItemRepository itemRepository
    @Autowired(required = false) SteamPricePointRepository pointRepository
    @Autowired(required = false) SteamSyncStateRepository stateRepository
    @Autowired(required = false) WatchlistItemRepository watchlistItemRepository
    @Autowired(required = false) SampleListingPriceService sampleListingPriceService

    /** On in the prod and demo profiles, off for local runs and CI
     *  (STEAM_PRICE_SYNC_ENABLED, app.steam-price-sync.enabled). */
    @Value('${app.steam-price-sync.enabled:false}')
    boolean steamSyncEnabled = false

    /** One request in flight, ever: the scheduler and the admin button share it. */
    private final AtomicBoolean syncRunning = new AtomicBoolean(false)

    /** Item ids still to ask for, most overdue first. */
    private final Deque<Long> plan = new ArrayDeque<>()
    private long planBuiltAt = 0L
    private volatile boolean refreshAllListed = false
    /** Something was viewed that the current plan did not know about. */
    private volatile boolean viewedSincePlan = false

    private volatile long nextRequestAt = 0L
    private volatile SteamSyncState state = null

    private final ConcurrentHashMap<Long, Long> lastViewedAt = new ConcurrentHashMap<>()
    /** itemId -> [failures in a row, not before]. Keeps one bad name from
     *  sitting at the head of the queue. */
    private final Map<Long, List<Long>> failures = [:]
    private int consecutiveErrors = 0
    /** Items we had a price for that Steam just called "not listed", since its
     *  last real quote. Several different ones together is Steam having
     *  trouble, not several items leaving the market. */
    private final Set<Long> knownMisses = new HashSet<>()
    static final int OUTAGE_MISSES = 3
    /** First-time "not listed" answers, asked again after an hour: Steam says
     *  no now and then for items it does sell. */
    private final Set<Long> unconfirmedMisses = new HashSet<>()

    // Counters since boot for the admin Health tab.
    private volatile long startedAt = 0L
    private volatile long lastAnswerAt = 0L
    private volatile int updated = 0, skipped = 0, failed = 0, rateLimited = 0, total = 0

    /** Replaced in specs. */
    protected long now() { System.currentTimeMillis() }

    /** An item page was opened: for a day it is refreshed more often. */
    void noteViewed(Long itemId) {
        if (!steamSyncEnabled || itemId == null) return
        if (lastViewedAt.put(itemId, now()) == null) viewedSincePlan = true
        if (lastViewedAt.size() > VIEW_MAX_KEYS) {
            long cutoff = lastViewedAt.values().sort()[lastViewedAt.size().intdiv(2)]
            lastViewedAt.entrySet().removeIf { it.value < cutoff }
        }
    }

    /** Admin "Run sync now": every listed item is due again, at the normal pace. */
    void requestRefresh() { refreshAllListed = true }

    /**
     * Wakes every 3 seconds; asks Steam for at most one item, and only when the
     * request gap has passed and no rate-limit pause is running.
     */
    @Scheduled(fixedDelay = 3_000L, initialDelay = 20_000L)
    void syncPricesFromSteam() {
        if (!steamSyncEnabled) return
        if (!syncRunning.compareAndSet(false, true)) return
        try {
            syncNextItem()
        } catch (Exception e) {
            nextRequestAt = now() + MINUTE_MS
            log.warn("Steam price sync tick failed: ${e.message}")
        } finally {
            syncRunning.set(false)
        }
    }

    /** One step of the follower. Returns the item asked for, or null. */
    Long syncNextItem() {
        long at = now()
        if (at < nextRequestAt || at < readState().blockedUntil) return null
        // Two servers (a deploy overlaps the old one) share one address and one
        // pace: the row's updated_at is when either of them last asked.
        long sinceAnyRequest = at - (state.updatedAt ?: 0L)
        if (sinceAnyRequest >= 0 && sinceAnyRequest < REQUEST_GAP_MS) return null

        Long itemId
        Item item
        do {
            itemId = nextDueItem(at)
            if (itemId == null) return null
            item = itemRepository.findById(itemId).orElse(null)
            // Gone, or the other server answered it after this plan was made.
        } while (!item?.name || (item.steamCheckedAt ?: 0L) > planBuiltAt)

        if (startedAt == 0L) startedAt = at
        saveState(state.blockedUntil ?: 0L, state.consecutiveBlocks ?: 0, at)
        nextRequestAt = at + REQUEST_GAP_MS + ThreadLocalRandom.current().nextLong(REQUEST_JITTER_MS)
        Map quote
        try {
            quote = fetchSteamPrice(item.name)
        } catch (Exception e) {
            log.debug("Steam price fetch failed for '${item.name}': ${e.message}")
            quote = [error: true]
        }
        at = now()

        if (quote.rateLimited) {
            // This item goes first again once the pause is over.
            plan.addFirst(itemId)
            pauseForRateLimit(quote.retryAfterMs as Long, at)
            return itemId
        }
        if (quote.error) {
            noteFailure(itemId, at)
            return itemId
        }
        boolean miss = quote.lowest == null && quote.median == null
        if (!miss) knownMisses.clear()
        else if (hasSteamPrice(item)) knownMisses << itemId
        if (miss && knownMisses.size() >= OUTAGE_MISSES) {
            noteFailure(itemId, at)
            return itemId
        }
        failures.remove(itemId)
        consecutiveErrors = 0
        if (state.consecutiveBlocks > 0) saveState(0L, 0, at)
        lastAnswerAt = at
        applyQuote(item, quote, at)
        itemId
    }

    private static boolean hasSteamPrice(Item item) {
        item.steamReference != null || (item.steamStatus == SteamPriceRules.ASK_ONLY && item.steamLowest != null)
    }

    // ── What to ask for next ─────────────────────────────────────────

    /** How often this item deserves one of our requests. */
    static long refreshInterval(Item item, boolean watched, boolean viewed) {
        // Steam had nothing for it: look again twice a day if it is on sale here.
        if (item.steamStatus == SteamPriceRules.NOT_LISTED) return (item.isListed ? 12L : 24L) * HOUR_MS
        def value = [item.lowestPrice, item.steamReference].findAll { it != null }.max()
        int points = (item.isListed ? 3 : 0) + (watched ? 2 : 0) + (viewed ? 2 : 0) +
                     (value != null && value >= HIGH_VALUE ? 1 : 0)
        if (points >= 4) return SYNC_INTERVAL_MS
        if (points >= 3) return HOUR_MS
        if (points >= 1) return 3L * HOUR_MS
        8L * HOUR_MS
    }

    /**
     * Due items, most overdue first, measured in units of each item's own
     * interval. After a long sleep everything is overdue, and the short
     * intervals of what visitors can see put exactly those first, oldest ahead.
     */
    List<Long> buildPlan(Collection<Item> items, Set<Long> watched, long at, boolean forceListed = false) {
        // Locals: a closure cannot see a private field from a subclass (a Spy).
        def viewedAt = lastViewedAt
        def failed = failures
        def unconfirmed = unconfirmedMisses
        items.findAll { it?.id != null && it.name }
            .collect { item ->
                boolean viewed = (viewedAt.get(item.id) ?: 0L) > at - VIEW_WINDOW_MS
                long interval = refreshInterval(item, watched.contains(item.id), viewed)
                if (unconfirmed.contains(item.id)) interval = Math.min(interval, HOUR_MS)
                // Never asked: as if last asked at the epoch, so the shortest
                // interval still wins between two of them.
                long age = at - (item.steamCheckedAt ?: 0L)
                boolean forced = forceListed && item.isListed && age > REQUEST_GAP_MS
                [id: item.id, overdue: (double) age / interval, forced: forced]
            }
            .findAll { (it.forced || it.overdue >= 1.0d) && at >= (failed[it.id]?.get(1) ?: 0L) }
            .sort { a, b -> b.overdue <=> a.overdue ?: a.id <=> b.id }
            *.id
    }

    private Long nextDueItem(long at) {
        boolean force = refreshAllListed
        // An item someone just opened should not wait for the whole old plan.
        if (force || at - planBuiltAt >= (plan.isEmpty() || viewedSincePlan ? PLAN_IDLE_MS : PLAN_TTL_MS)) {
            refreshAllListed = false
            viewedSincePlan = false
            planBuiltAt = at
            def items = itemRepository.findAll()
            total = items.size()
            def watched = new HashSet<Long>()
            watchlistItemRepository?.findTopWatchedItemIds(PageRequest.of(0, 1000))?.each { watched << (it[0] as Long) }
            plan.clear()
            plan.addAll(buildPlan(items, watched, at, force))
        }
        plan.pollFirst()
    }

    // ── What to do with the answer ───────────────────────────────────

    void applyQuote(Item item, Map quote, long at) {
        BigDecimal lowest = quote.lowest as BigDecimal
        BigDecimal median = quote.median as BigDecimal
        Integer volume = quote.volume as Integer
        if (lowest == null && median == null) {
            // Steam answers "no" now and then for items it does sell, so a known
            // price survives a few of those. It is not re-stamped, so it still
            // goes out of date on time.
            int misses = (item.steamMisses ?: 0) + 1
            if (hasSteamPrice(item) && misses < MISSES_BEFORE_DROP) {
                itemRepository.updateSteamMiss(item.id, misses, at)
            } else {
                if (item.steamStatus != SteamPriceRules.NOT_LISTED) unconfirmedMisses << item.id
                else unconfirmedMisses.remove(item.id)
                itemRepository.updateSteamQuote(item.id, null, null, null, null, SteamPriceRules.NOT_LISTED, 0, at)
            }
            skipped++
            return
        }

        unconfirmedMisses.remove(item.id)
        long today = Math.floorDiv(at, SteamPricePoint.DAY_MS)
        def past = pointRepository?.findSince(item.id, today - 40) ?: []
        BigDecimal reference = SteamPriceRules.reference(lowest, median, volume, past, at)
        itemRepository.updateSteamQuote(item.id, reference, lowest, median, volume,
            reference == null ? SteamPriceRules.ASK_ONLY : SteamPriceRules.PRICED,
            SteamPriceRules.change30d(reference, past, at), at)

        if (pointRepository != null) {
            try {
                def point = past.find { it.utcDay == today } ?: new SteamPricePoint(itemId: item.id, utcDay: today)
                point.reference = reference
                point.lowest = lowest
                // Keep the day's last real sale figures if this answer had none.
                point.median = median ?: point.median
                point.volume = volume
                point.recordedAt = at
                pointRepository.save(point)
            } catch (Exception e) {
                log.warn("Steam price history not saved for item ${item.id}: ${e.message}")
            }
        }
        updated++
        if (reference != null) sampleListingPriceService?.followSteam(item.id, reference)
    }

    private void noteFailure(Long itemId, long at) {
        failed++
        long n = (failures[itemId]?.get(0) ?: 0L) + 1L
        failures[itemId] = [n, at + Math.min(6L * HOUR_MS, 10L * MINUTE_MS * (1L << Math.min(6L, n - 1L)))]
        // Steam itself is down or we cannot reach it: stop burning through the list.
        if (++consecutiveErrors >= 5) {
            consecutiveErrors = 0
            nextRequestAt = at + 15L * MINUTE_MS
        }
    }

    // ── Rate limit ───────────────────────────────────────────────────

    /** Doubling pause, or Steam's own Retry-After when that is longer, plus up
     *  to 25% so restarts and neighbours do not line up. */
    static long blockDuration(int consecutive, Long retryAfterMs, double jitter) {
        long backoff = Math.min(BLOCK_MAX_MS, BLOCK_BASE_MS * (1L << Math.min(10, Math.max(0, consecutive - 1))))
        long asked = Math.min(RETRY_AFTER_MAX_MS, Math.max(0L, retryAfterMs ?: 0L))
        long base = Math.max(backoff, asked)
        base + (long) (base * 0.25d * jitter)
    }

    private void pauseForRateLimit(Long retryAfterMs, long at) {
        rateLimited++
        int n = (loadState().consecutiveBlocks ?: 0) + 1
        long pause = blockDuration(n, retryAfterMs, ThreadLocalRandom.current().nextDouble())
        saveState(at + pause, n, at)
        log.warn("Steam Market rate-limited us (${n} in a row), pausing ${pause.intdiv(MINUTE_MS)} min")
    }

    private SteamSyncState loadState() { state ?: readState() }

    /** The row as it is now: another server may have been told to back off. */
    private SteamSyncState readState() {
        state = stateRepository?.findById(SteamSyncState.SINGLETON_ID)?.orElse(null) ?: state ?: new SteamSyncState()
    }

    private void saveState(long blockedUntil, int consecutive, long at) {
        state = new SteamSyncState(blockedUntil: blockedUntil, consecutiveBlocks: consecutive, updatedAt: at)
        try { stateRepository?.save(state) }
        catch (Exception e) { log.warn("Steam sync pause not saved: ${e.message}") }
    }

    /** Counters since boot, in the shape the admin Health tab and the
     *  price-refresh-status endpoint read. `finishedAt` is Steam's last answer. */
    Map getLastRunSummary() {
        long blockedUntil = (state?.blockedUntil ?: 0L) as long
        boolean blocked = blockedUntil > now()
        [
            enabled:      steamSyncEnabled,
            startedAt:    startedAt,
            finishedAt:   lastAnswerAt,
            durationMs:   0L,
            updated:      updated,
            skipped:      skipped,
            failed:       failed,
            rateLimited:  rateLimited,
            total:        total,
            aborted:      blocked,
            blockedUntil: blocked ? blockedUntil : 0L,
            nextRunAt:    startedAt == 0L ? 0L : Math.max(nextRequestAt, blockedUntil),
            intervalMs:   SYNC_INTERVAL_MS
        ]
    }

    @Scheduled(fixedDelay = 86_400_000L, initialDelay = 600_000L)
    void pruneOldHistory() {
        if (!steamSyncEnabled) return
        try { pointRepository?.deleteBeforeDay(Math.floorDiv(now(), SteamPricePoint.DAY_MS) - HISTORY_DAYS) }
        catch (Exception e) { log.warn("Steam price history prune failed: ${e.message}") }
    }

    // ── Talking to Steam ─────────────────────────────────────────────

    /**
     * Ask Steam for one item. Returns one of:
     *   [lowest:, median:, volume:]            a clear answer; all null = not listed
     *   [rateLimited: true, retryAfterMs:]     429 or 403: stop asking
     *   [error: true]                          no usable answer; try later
     */
    Map fetchSteamPrice(String marketHashName) {
        // %20, not '+': the canonical form, and what the extension sends.
        def encoded = URLEncoder.encode(marketHashName, 'UTF-8').replace('+', '%20')
        ask("https://steamcommunity.com/market/priceoverview/?country=US&currency=1&appid=${SBOX_APP_ID}&market_hash_name=${encoded}")
    }

    /** Replaced in specs. */
    protected Map ask(String url) {
        HttpURLConnection conn = null
        try {
            conn = (HttpURLConnection) new URL(url).openConnection()
            conn.setRequestProperty('User-Agent', 'SkinBox/1.0 (+https://skinbox.market)')
            conn.setRequestProperty('Accept', 'application/json')
            conn.setRequestProperty('Accept-Encoding', 'gzip')
            conn.connectTimeout = 8000
            conn.readTimeout = 10000
            conn.instanceFollowRedirects = false
            int status = conn.responseCode
            def stream = status >= 400 ? conn.errorStream : conn.inputStream
            return interpret(status, stream?.readNBytes(65_536), conn.getHeaderField('Retry-After'), now())
        } finally {
            conn?.disconnect()
        }
    }

    private static final String USD = /\$\s?\d[\d,]*(\.\d+)?(\sUSD)?/

    /** Turns a raw Steam response into the map {@link #fetchSteamPrice} returns. */
    static Map interpret(int status, byte[] raw, String retryAfter, long at) {
        if (status == 429 || status == 403) {
            return [rateLimited: true, retryAfterMs: parseRetryAfter(retryAfter, at)]
        }
        def json = null
        try { json = new JsonSlurper().parseText(decode(raw)) } catch (Exception ignored) { }
        if (!(json instanceof Map)) return [error: true]
        // An item name Steam does not sell answers {"success":false}, with a
        // 200 or a 500 depending on the day.
        if (json.success == false && (status == 200 || status == 500)) return [lowest: null, median: null, volume: null]
        if (status != 200 || json.success != true) return [error: true]
        // We ask for US dollars. Any other currency stored as dollars would be a
        // false price, so an answer in one is no answer.
        if ([json.lowest_price, json.median_price].any { it != null && !(it.toString().trim() ==~ USD) }) return [error: true]
        def digits = json.volume?.toString()?.replaceAll(/\D/, '')
        [
            lowest: parseSteamPrice(json.lowest_price as String),
            median: parseSteamPrice(json.median_price as String),
            volume: digits && digits.length() < 10 ? digits as Integer : null
        ]
    }

    /** Steam sends gzip bodies even to clients that never asked for one. */
    private static String decode(byte[] raw) {
        if (raw == null) return ''
        if (raw.length > 2 && raw[0] == (byte) 0x1f && raw[1] == (byte) 0x8b) {
            raw = new GZIPInputStream(new ByteArrayInputStream(raw)).readNBytes(65_536)
        }
        new String(raw, 'UTF-8')
    }

    /** Seconds or an HTTP date; null when absent or unreadable. */
    static Long parseRetryAfter(String header, long at) {
        def v = header?.trim()
        if (!v) return null
        if (v ==~ /\d{1,9}/) return v.toLong() * 1000L
        try {
            return Math.max(0L, ZonedDateTime.parse(v, DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli() - at)
        } catch (Exception ignored) { null }
    }

    private static BigDecimal parseSteamPrice(String raw) {
        if (!raw) return null
        // Steam priceoverview returns the currency-formatted string,
        // so the parse has to cope with BOTH locales:
        //   • USD / GBP / JPY:  "$1.23" / "£1.23" / "¥1"          — `.` is decimal
        //   • EUR / RUB / BRL:  "1,23€" / "1,23 ₽" / "R$ 1,23"   — `,` is decimal
        //   • Thousands-separated (German EUR): "1.234,56€"      — `.` thousands, `,` decimal
        //   • Thousands-separated (US):         "$1,234.56"      — `,` thousands, `.` decimal
        //
        // Pre-fix the regex `[^\d.]` kept ONLY digits + dots, so the
        // claimed-supported "1,23€" silently produced "123" → 123.00
        // (a 100x overprice). The hardcoded currency=1 (USD) in the
        // fetch URL meant this never fired in production, but the
        // comment promised an invariant the code didn't hold — the
        // moment someone changes the currency param the price feed
        // lies by two orders of magnitude.
        //
        // Strategy: keep digits + both separators, then identify the
        // RIGHTMOST separator as the decimal point and treat any
        // earlier separators as thousands (strip them). The rightmost
        // marker rule works regardless of which character convention
        // the locale uses.
        //
        // EXCEPT for no-decimal currencies whose values still carry
        // thousand-separators (JPY "¥1,500" / KRW "₩1,500" / IDR
        // "Rp1.500" / VND "₫1.500" / CLP "$1.500"). The rightmost
        // separator there is THOUSANDS, not decimal — treating it as
        // decimal silently divides the price by 1000. Pre-fix, a
        // sub-$2 catalogue item on a JPY rollout would have round-
        // tripped as ¥1,500 → 1.5 → BigDecimal("1.5"), a 1000× under-
        // price; once persisted, every later sync would see a "trend"
        // collapse to -99% and clamp there. The hardcoded currency=1
        // (USD) in the fetch URL means this is latent today, but the
        // docstring above explicitly claims JPY support and the
        // existing spec covers "¥150" — so the moment a thousand-
        // separator JPY value lands the price feed lies by three
        // orders of magnitude.
        //
        // Rule: if the rightmost separator has EXACTLY 3 trailing
        // digits, it is a thousands separator. Every fractional
        // currency on Steam uses 2-digit minor units; the only way to
        // see exactly 3 trailing digits past the rightmost separator
        // is a thousands grouping. USD "$1,234" (no cents shown) also
        // collapses to 1234 under this rule, which is the correct
        // dollar amount — Steam ordinarily ships "$1,234.00" but the
        // pure-thousands form is parsed correctly either way.
        // Dots and commas outside the digits belong to the currency ("1,50 pуб.",
        // "S/.1.50"), not to the number.
        def cleaned = raw.replaceAll(/[^\d.,]/, '').replaceAll(/^[.,]+|[.,]+$/, '')
        if (cleaned.isEmpty()) return null
        // Find the last separator (',' or '.') — that's the decimal.
        // String overload (not the char one) — Groovy's `as char` boxes
        // to a Character object and String.lastIndexOf has no overload
        // for that (only `int` codepoint or `String`).
        int lastDot = cleaned.lastIndexOf('.')
        int lastComma = cleaned.lastIndexOf(',')
        int decimalIdx = Math.max(lastDot, lastComma)
        String normalised
        if (decimalIdx < 0) {
            // No separator at all — pure integer like "123".
            normalised = cleaned
        } else {
            int trailing = cleaned.length() - decimalIdx - 1
            if (trailing == 3) {
                // Rightmost separator is a THOUSANDS marker, not a
                // decimal — JPY/KRW/IDR/VND/CLP "1,500" / "1.500" /
                // multi-group "1,234,567". Strip every separator.
                normalised = cleaned.replaceAll(/[.,]/, '')
            } else {
                String intPart = cleaned.substring(0, decimalIdx).replaceAll(/[.,]/, '')
                String fracPart = cleaned.substring(decimalIdx + 1).replaceAll(/[.,]/, '')
                normalised = intPart + '.' + fracPart
            }
        }
        if (normalised.isEmpty() || normalised == '.') return null
        try {
            def bd = new BigDecimal(normalised)
            return bd > BigDecimal.ZERO ? bd : null
        } catch (NumberFormatException ignored) {
            return null
        }
    }
}

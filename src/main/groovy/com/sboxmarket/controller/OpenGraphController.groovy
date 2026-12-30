package com.sboxmarket.controller

import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.LoadoutRepository
import com.sboxmarket.repository.SteamUserRepository
import com.sboxmarket.service.FrontPagePictures
import com.sboxmarket.service.ListingService
import groovy.util.logging.Slf4j
import jakarta.annotation.PostConstruct
import jakarta.servlet.http.HttpServletRequest
import org.springframework.beans.factory.annotation.Autowired
import org.springframework.beans.factory.annotation.Value
import org.springframework.core.io.ClassPathResource
import org.springframework.http.MediaType
import org.springframework.http.ResponseEntity
import com.sboxmarket.config.CorrelationIdFilter
import com.sboxmarket.config.PublicBaseUrl
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.RestController

import java.nio.charset.StandardCharsets

/**
 * Dynamic OG-tag injection for /item/{id} URLs.
 *
 * Every SPA route used to forward to the static index.html, which meant
 * a link posted into Discord / Twitter / Slack rendered the generic
 * "SkinBox — s&box Skin Marketplace" preview regardless of which item
 * was actually shared. This controller intercepts /item/{id}, fetches
 * the item, and rewrites the OG tags so the rich preview shows the
 * item's name + price + image. The client-side SPA picks up from
 * there once the page loads — no behavioural change for the user.
 *
 * Falls back to the original static HTML if the item id is unknown or
 * anything goes wrong reading the template, so bots always get a
 * 200 with at least the default preview.
 */
@RestController
@Slf4j
class OpenGraphController {

    @Autowired ItemRepository itemRepository
    @Autowired SteamUserRepository steamUserRepository
    @Autowired LoadoutRepository loadoutRepository
    @Autowired(required = false) ListingService listingService
    @Autowired(required = false) com.sboxmarket.repository.ListingRepository listingRepository
    @Autowired(required = false) com.sboxmarket.service.LoadoutService loadoutService
    @Autowired(required = false) FrontPagePictures frontPagePictures
    @Autowired(required = false) com.sboxmarket.service.SteamEscrowService steamEscrowService
    @Autowired(required = false) com.sboxmarket.service.AnonymousShopService anonymousShopService

    @Value('${app.public-url:http://localhost:8080}')
    String publicUrl

    /** Contents of /static/index.html. Cached, but re-read whenever the
     *  underlying file's mtime changes so a cache-busted asset version
     *  (index.html's `?v=` bump) reaches OG-rendered routes WITHOUT a server
     *  restart. Previously the template was frozen at @PostConstruct, so
     *  every OG route (/market, /item, /db, /faq, /wallet, …) served whatever
     *  index.html existed at boot — i.e. a STALE `?v=` that made browsers
     *  load an OLD cached design.css/main.js on every page except the
     *  SPA-fallback home route, which reads the file live. In a packaged jar
     *  the resource mtime is constant (the jar's), so this loads exactly once
     *  there — a redeploy ships a new jar anyway. */
    private volatile String template = null

    /** Only on the public demo. */
    @Autowired(required = false) com.sboxmarket.config.PublicDemoFilter publicDemoFilter
    private volatile long templateMtime = -1L

    /** Test seam: when true, refreshTemplate() leaves `template` untouched.
     *  A pure unit test injects a controlled fixture via `controller.template
     *  = ...`; without this pin the per-handler refreshTemplate() (which now
     *  runs on every request so a `?v=` bump reaches all routes without a
     *  restart) finds the real `static/index.html` on the test classpath and
     *  clobbers the fixture. Production never sets this — it always wants the
     *  live on-disk template. */
    boolean templatePinned = false

    @PostConstruct
    void loadTemplate() {
        refreshTemplate()
    }

    /** Reload the template if index.html changed on disk. Steady-state cost
     *  is a single stat (mtime check) with no lock; the file is only re-read
     *  + the monitor only entered when the mtime actually changes. */
    private void refreshTemplate() {
        if (templatePinned) return
        try {
            def res = new ClassPathResource('static/index.html')
            long mtime
            try { mtime = res.lastModified() } catch (Exception ignore) { mtime = -1L }
            // Unchanged (or mtime unavailable inside a jar AND already loaded) → nothing to do.
            if (template != null && (mtime <= 0L || mtime == templateMtime)) {
                return
            }
            synchronized (this) {
                if (template == null || (mtime > 0L && mtime != templateMtime)) {
                    template = withDemoNotice(res.inputStream.getText(StandardCharsets.UTF_8.name()))
                    templateMtime = mtime
                }
            }
        } catch (Exception e) {
            log.warn("Could not (re)load index.html template for OG tag injection: ${e.message}")
        }
    }

    /** On the demo the page brings the notice with it: asked for afterwards, it
     *  pushed everything down under the visitor's finger. boot-line.js draws it
     *  before the first paint, AnnouncementBanner in app.js takes it over. */
    private String withDemoNotice(String html) {
        if (!publicDemoFilter?.enabled) return html
        injectHeadLink(html, '<meta name="demo-notice" content="' +
            escape(groovy.json.JsonOutput.toJson(AnnouncementController.DEMO_NOTICE)) + '">')
    }

    /** See {@link PublicBaseUrl}: APP_PUBLIC_URL, not whatever host was typed. */
    String resolveBaseUrl(HttpServletRequest req) {
        PublicBaseUrl.resolve(publicUrl, req)
    }

    // Batch 968 — register both `/item/{id}` and `/item/{id}/` so a
    // trailing-slash URL (crawler inbound link, copy-paste, old-school
    // site convention) doesn't 404. Spring MVC's path-pattern parser
    // (default in Spring Boot 3) no longer auto-matches the trailing
    // slash variant. Same treatment on stall + loadout below.
    // `{id:[0-9]+}`, matching router.js's own `/^\/item\/(\d+)\/?$/`. Before
    // this, `/item/abc` reached the handler, failed Long.parseLong and was
    // answered by notFoundSpaShell() — which returns 200 ON PURPOSE for a
    // MISSING ENTITY. A malformed id is not a missing entity: it is a path
    // this app has no route for, and the client router already treats it that
    // way. Constraining the pattern lets it fall through to the SPA-404
    // handler and get a real 404, while `/item/999999` (well-formed, absent)
    // keeps the documented 200 + noindex behaviour untouched.
    @GetMapping(value = ['/item/{id:[0-9]+}', '/item/{id:[0-9]+}/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> itemPage(@PathVariable String id, HttpServletRequest req) {
        refreshTemplate()
        if (template == null) {
            // Template never loaded — let the SPA fallback handler serve it.
            return ResponseEntity.status(404).body('')
        }
        Long itemId
        try { itemId = Long.parseLong(id) }
        catch (NumberFormatException ignored) {
            // Non-numeric id → noindex shell. Crawlers honour the meta
            // tag and drop the URL; users see the SPA's branded "Item
            // not found" panel without a console-level document 404.
            return notFoundSpaShell(req, 'Item not found')
        }
        def item = itemRepository.findById(itemId).orElse(null)
        if (item == null) {
            return notFoundSpaShell(req, 'Item not found')
        }
        def base = resolveBaseUrl(req)
        def shell = PublicBaseUrl.rebase(template, base)
        def url = base + '/item/' + itemId
        def name = escape(item.name ?: 'Item')
        def stock = liveStock(item)
        BigDecimal lowest = stock.lowest as BigDecimal
        boolean inStock = lowest != null && lowest > BigDecimal.ZERO
        boolean auctionOnly = inStock && stock.auctionOnly
        def priceStr = inStock ? '$' + lowest.setScale(2, BigDecimal.ROUND_HALF_UP).toPlainString() : 'Out of stock'
        // "floor price Out of stock" read as broken copy in search results.
        // With nothing but auctions the price is a bid, not one to buy at.
        def stockLine = !inStock ? 'out of stock on SkinBox right now.'
            : auctionOnly ? "s&box skin up for auction on SkinBox, bidding at ${priceStr}."
            : "s&box skin from ${priceStr} on SkinBox."
        // A link to one copy (My Stall's Link button) opens on that copy: it
        // was announced at the price of the cheapest one.
        def asked = askedCopy(item, req)
        String shareUrl = url
        BigDecimal cardPrice = lowest
        boolean cardAuction = auctionOnly
        if (asked != null) {
            cardAuction = asked.listingType == 'AUCTION'
            cardPrice = FrontPagePictures.shownPrice(asked)
            priceStr = '$' + cardPrice.setScale(2, BigDecimal.ROUND_HALF_UP).toPlainString()
            stockLine = cardAuction ? "s&box skin up for auction on SkinBox, bidding at ${priceStr}."
                : "s&box skin for ${priceStr} on SkinBox."
            shareUrl = url + '?listing=' + asked.id
        }
        def desc = "${name} — ${stockLine}" +
                   (inStock ? ' Your payment is held until the item is yours.'
                            : ' Set an alert for this s&box skin and hear when it is listed again.')
        def image = item.imageUrl ?: (base + '/img/favicon-512.png')
        def title = "${name} · ${cardAuction ? 'Auction at ' : ''}${priceStr} · SkinBox"

        // String-replace the static OG + Twitter tags + <title>. Cheap
        // text substitution — avoids pulling in a full templating engine
        // for what's essentially a head-section patch.
        //
        // IMPORTANT: Matcher.quoteReplacement every replacement that
        // might contain `$` — Groovy/Java String.replaceFirst treats
        // `$N` in the replacement as a capture-group backreference, so
        // an unescaped "$4.00" item price throws IndexOutOfBoundsException.
        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = shell
            .replaceFirst(/<title>[^<]*<\/title>/, Q("<title>${escape(title)}</title>"))
            .replaceFirst(/<meta property="og:title"[^>]*>/,       Q("<meta property=\"og:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta property="og:description"[^>]*>/, Q("<meta property=\"og:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta property="og:image"[^>]*>/,       Q("<meta property=\"og:image\" content=\"${escape(image)}\">"))
            // Strip the home share card's og:image:width/height/type (from
            // index.html) — the item image is a 184x184 JPEG
            // avatar / arbitrary economy PNG, so declaring the banner's makes
            // Facebook/Discord/LinkedIn render the share card distorted or reject
            // the content-type mismatch. Real dims aren't known at request time;
            // drop the hints and let the platform measure the image. (audit P2)
            .replaceFirst(/\s*<meta property="og:image:width"[^>]*>/,  '')
            .replaceFirst(/\s*<meta property="og:image:height"[^>]*>/, '')
            .replaceFirst(/\s*<meta property="og:image:type"[^>]*>/,   '')
            // The home card is a wide banner; this picture is square.
            .replaceFirst(/<meta name="twitter:card"[^>]*>/, '<meta name="twitter:card" content="summary">')
            .replaceFirst(/<meta property="og:url"[^>]*>/,         Q("<meta property=\"og:url\" content=\"${escape(shareUrl)}\">"))
            .replaceFirst(/<meta property="og:type"[^>]*>/,        Q("<meta property=\"og:type\" content=\"product\">"))
            // Batch 783 — per-item canonical URL. Google collapses
            // duplicate URLs (e.g. /item/42?utm_source=twitter) onto
            // the canonical link, so every item has exactly one
            // indexable page rather than a long tail of query-param
            // variants splitting link equity.
            .replaceFirst(/<link rel="canonical"[^>]*>/,           Q("<link rel=\"canonical\" href=\"${escape(url)}\">"))
            .replaceFirst(/<meta name="twitter:title"[^>]*>/,      Q("<meta name=\"twitter:title\" content=\"${escape(title)}\">"))
            // Batch 650 — sync twitter:description + twitter:image with
            // the og:* values so X / Twitter cards no longer fall back
            // to the brand favicon + generic blurb from index.html.
            .replaceFirst(/<meta name="twitter:description"[^>]*>/, Q("<meta name=\"twitter:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta name="twitter:image"[^>]*>/,       Q("<meta name=\"twitter:image\" content=\"${escape(image)}\">"))
            .replaceFirst(/<meta name="description"[^>]*>/,        Q("<meta name=\"description\" content=\"${escape(desc)}\">"))

        // Inject schema.org Product JSON-LD before </head> so Google's
        // rich-results parser can surface price + availability directly
        // in search. Intentionally conservative — no rating aggregate
        // (per-item reviews don't exist yet, aggregating by seller would
        // be misleading), no SKU (item ids are not treated as merchant
        // SKUs). Out-of-stock items drop the price block and mark
        // availability=OutOfStock so Google doesn't show stale pricing.
        // Many sellers, one item: an AggregateOffer with the price range and
        // the live copy count when the listing queries answer.
        def jsonLd = itemJsonLd(item, url, image, lowest, auctionOnly, stock.offers as Long, stock.highest as BigDecimal)

        // og:price:amount + og:price:currency — Facebook's Open Graph
        // Product object spec recommends both for rich shopping
        // previews. The static template doesn't ship placeholders for
        // these (every other route would render an empty meta), so we
        // inject them inline only on in-stock items. og:availability
        // mirrors the JSON-LD signal so Discord / FB / Pinterest can
        // display "in stock" badges without parsing schema.org. og:image:alt
        // gives the screen-reader story for the social-card image.
        def ogProductTags = new StringBuilder()
        ogProductTags.append('  <meta property="og:image:alt" content="').append(escape(name)).append(' on SkinBox">\n')
        // A bid is not a price anyone can buy at: an item with nothing but
        // auctions gets no shopping tags at all.
        if (cardAuction) {
            // nothing to claim
        } else if (inStock) {
            def priceAmt = cardPrice.setScale(2, BigDecimal.ROUND_HALF_UP).toPlainString()
            ogProductTags.append('  <meta property="og:price:amount" content="').append(priceAmt).append('">\n')
            ogProductTags.append('  <meta property="og:price:currency" content="USD">\n')
            ogProductTags.append('  <meta property="product:price:amount" content="').append(priceAmt).append('">\n')
            ogProductTags.append('  <meta property="product:price:currency" content="USD">\n')
            ogProductTags.append('  <meta property="og:availability" content="instock">\n')
        } else {
            ogProductTags.append('  <meta property="og:availability" content="oos">\n')
        }
        out = out.replace('</head>',
            "${ogProductTags}  <script type=\"application/ld+json\">${jsonLd}</script>\n" +
            "  <script type=\"application/ld+json\">${breadcrumbJsonLd(item, base)}</script>\n</head>")
        out = injectPageCode(injectItemOpening(injectPicturePreload(out, itemId, item.imageUrl), item.imageUrl, name, cardPrice, cardAuction))
        // What the page opens on, so it is there when the code is: asked for
        // only once the app ran, price and Buy came a round trip later.
        ['/api/listings/item/' + itemId, '/api/items/' + itemId + '/history'].each { out = injectHeadLink(out, preloadFetch(it)) }
        out = injectItemSummary(out, itemSummaryHtml(name, lowest, stock.copies as Long, url, auctionOnly, item.category))

        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            // Revalidate on every visit, never stored by a shared cache:
            // see CorrelationIdFilter.HTML_CACHE_CONTROL.
            .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
            .body(out)
    }

    /** The copy an item address names (?listing=), while it is still for sale. */
    private com.sboxmarket.model.Listing askedCopy(com.sboxmarket.model.Item item, HttpServletRequest req) {
        String id = addressFilters(req).listing
        if (listingRepository == null || !(id ==~ /\d{1,18}/)) return null
        try {
            def l = listingRepository.findById(id as Long).orElse(null)
            boolean live = l != null && l.item?.id == item.id && l.status == 'ACTIVE' && !l.hidden &&
                (l.listingType != 'AUCTION' || l.expiresAt == null || l.expiresAt > System.currentTimeMillis())
            return live && FrontPagePictures.shownPrice(l) > BigDecimal.ZERO ? l : null
        } catch (Exception e) {
            log.debug("OG copy lookup failed for listing ${id}: ${e.message}")
            return null
        }
    }

    /** What is for sale right now: lowest, highest, offers (copies at a fixed
     *  price), copies (auctions too) and auctionOnly. The item's stored price
     *  is refreshed once a minute, so a skin that had just sold was still
     *  announced as in stock; it is only used when the listings can't answer. */
    private Map liveStock(com.sboxmarket.model.Item item) {
        if (listingRepository != null && item.id != null) {
            try {
                def rows = listingRepository.liveStockForItem(item.id)
                Object[] r = rows ? rows.get(0) : null
                if (r != null) {
                    boolean auctionOnly = r[0] == null && r[3] != null
                    return [lowest: (r[0] ?: r[3]) as BigDecimal, highest: r[1] as BigDecimal,
                            offers: (r[2] ?: 0L) as Long, copies: r[4] as Long, auctionOnly: auctionOnly]
                }
            } catch (Exception e) {
                log.debug("OG live stock lookup failed for item ${item.id}: ${e.message}")
            }
        }
        Long count = null
        BigDecimal highest = null
        if (listingRepository != null && item.id != null) {
            try {
                count = listingRepository.countActiveForItem(item.id)
                highest = listingRepository.maxPriceForItem(item.id)
            } catch (Exception e) {
                log.debug("OG offer lookup failed for item ${item.id}: ${e.message}")
                count = null
            }
        }
        // The item's stored price counts bids too, so "from" takes the Buy Now
        // floor; an empty answer means there is nothing but auctions.
        def floors = buyNowFloors(item.id)
        [lowest: floors ? floors.get(0)[1] as BigDecimal : item.lowestPrice, highest: highest, offers: count, copies: count,
         auctionOnly: floors != null && floors.isEmpty() && item.lowestPrice != null && item.lowestPrice > BigDecimal.ZERO]
    }

    /** [itemId, cheapest Buy Now price] rows, or null when the lookup can't
     *  answer, which keeps the stored price and the plain "from" wording. */
    private List<Object[]> buyNowFloors(Long itemId) {
        if (listingRepository == null) return null
        try {
            return listingRepository.buyNowFloorsForItems([itemId])
        } catch (Exception e) {
            log.debug("OG buy-now lookup failed for item ${itemId}: ${e.message}")
            return null
        }
    }

    /** Same rule as upscaleSteamImage() in primitives.js for the item page's
     *  big picture. The two must agree, or the browser fetches it twice. */
    static String heroImageUrl(String url) {
        if (!url || !(url ==~ /(?i)https:\/\/.+/)) return null
        steamSize(url, '1024x768')
    }

    private static String steamSize(String url, String size) {
        if (!url.contains('steamcommunity-a.akamaihd.net/economy/image/')) return url
        int q = url.indexOf('?')
        String path = q < 0 ? url : url.substring(0, q)
        String query = q < 0 ? '' : url.substring(q)
        path.replaceFirst(/\/\d+x\d+$/, '').replaceFirst(/\/$/, '') + '/' + size + query
    }

    /**
     * Tell the browser about the item's picture in the page head. It is the
     * largest thing on the page, and the app could only ask for it after its
     * code and the item's data had arrived. app.js reads the same link to draw
     * the picture in the loading frame. {@code no-referrer} because Steam's
     * CDN can refuse requests that carry our address (see ItemImage).
     */
    static String injectPicturePreload(String html, Long itemId, String imageUrl) {
        String hero = heroImageUrl(imageUrl)
        if (html == null || hero == null) return html
        String link = "<link rel=\"preload\" as=\"image\" href=\"${escape(hero)}\" " +
                      "referrerpolicy=\"no-referrer\" data-item-image=\"${itemId}\">\n"
        int at = html.indexOf('<link rel="modulepreload"')
        if (at < 0) at = html.indexOf('</head>')
        at < 0 ? html : html.substring(0, at) + link + '  ' + html.substring(at)
    }

    /**
     * Put the item page's own frame, with its picture, where the grey lines
     * were: the picture used to wait for all of the app's code to run. The same
     * markup as itemPageSkeleton in app.js, which then takes over in place. The
     * name and the price are the ones the link preview gives, read for this
     * visit; the page is never stored. {@code name} is already escaped.
     */
    static String injectItemOpening(String html, String imageUrl, String name = null, BigDecimal price = null, boolean auction = false) {
        String hero = heroImageUrl(imageUrl)
        if (html == null || hero == null) return html
        def skel = { String k ->
            k == 'name' && name ? "<div class=\"modal-name\">${name}</div>"
                : k == 'price' && price != null && price > BigDecimal.ZERO ? '<div class="item-price"><div class="modal-stat-label">' +
                    (auction ? 'Auction, bidding at' : 'Listing price') + '</div><div class="modal-stat-val accent">$' +
                    String.format(Locale.US, '%,.2f', price) + '</div></div>'
                : "<div class=\"item-skel item-skel-${k}\"></div>"
        }
        String img = "<img class=\"item-img\" alt=\"\" decoding=\"async\" referrerpolicy=\"no-referrer\" src=\"${escape(hero)}\">"
        replaceBootLines(html, '<div class="full-page-mode"><div class="modal-backdrop page-mode"><div class="modal item-page">' +
            skel('crumb') + "<div class=\"item-layout\"><div class=\"plate modal-preview\">${img}</div>" +
            '<div class="item-panel">' + ['tag', 'name', 'price', 'button', 'block', 'block'].collect(skel).join('') +
            '</div></div></div></div></div>')
    }

    /** Same as CARD_SIZES in primitives.js, or a phone fetches these twice. */
    static final String CARD_SIZES = '(max-width: 760px) calc(50vw - 22px), 256px'

    /**
     * Name the pictures of the first two cards of a grid in the page head. On a
     * phone they were only asked for once all of the app's code had run, and
     * then together with a dozen below the screen. boot-line.js turns these into
     * preloads when app.js is in. A wrong guess costs a picture, nothing is drawn from it.
     */
    static String injectCardPictures(String html, List<String> pictures) {
        def links = (pictures ?: []).take(2).findAll { it?.contains('steamcommunity-a.akamaihd.net/economy/image/') }.collect { url ->
            String set = [192, 256, 384, 512].collect { "${escape(steamSize(url, "${it}x${it}"))} ${it}w" }.join(', ')
            '<link rel="card-picture" as="image" media="(max-width: 760px)" referrerpolicy="no-referrer" ' +
                "imagesizes=\"${CARD_SIZES}\" imagesrcset=\"${set}\">"
        }
        links.inject(html) { String page, link -> injectHeadLink(page, link.toString()) }
    }

    /** The boot skeleton's grey lines give way to {@code opening}. */
    private static String replaceBootLines(String html, String opening) {
        int from = html.indexOf('<div class="boot-skel-main">')
        int to = from < 0 ? -1 : html.indexOf('</div>\n    </div>\n  </div>', from)
        if (to < 0) return html
        (html.substring(0, from) + opening + html.substring(to + '</div>'.length()))
            .replace('<div id="root">', '<div id="root" class="boot-front">')
    }

    /** The files app.js loads for an item page (loadItemMods). Left to app.js
     *  they were only asked for once all of it had arrived and run. Their
     *  addresses are read from app.js as shipped (minified: other quotes), so
     *  they are always the ones it uses. */
    static final List<String> PAGE_CODE = ['item-modal.js', 'auction-panel.js'].asImmutable()
    @Lazy
    static volatile String pageCodeLinks = codeLinks(PAGE_CODE)

    /** The same for the pages drawn from modals.js: fees, sell and the signed-in
     *  ones (loadRouteMods, and what modals.js imports itself). */
    static final List<String> ACCOUNT_CODE = (['modals.js', 'csfloat-modals.js', 'account-nav.js', 'trade-protection.js',
        'seller-payouts.js'] + PAGE_CODE + ['qr.js']).asImmutable()
    @Lazy
    static volatile String accountCodeLinks = codeLinks(ACCOUNT_CODE)

    private static String codeLinks(List<String> files) {
        String code = ['app.js', 'modals.js'].collect { OpenGraphController.getResource('/static/js/' + it)?.getText('UTF-8') ?: '' }.join('\n')
        files.collect { f ->
            def m = code =~ /["'`]\.\/(${java.util.regex.Pattern.quote(f)}(?:\?v=\w+)?)["'`]/
            m.find() ? "  <link rel=\"modulepreload\" fetchpriority=\"low\" href=\"/js/${m.group(1)}\">\n" : ''
        }.join('')
    }

    static String injectPageCode(String html, String links = pageCodeLinks) {
        int at = html == null ? -1 : html.indexOf('</head>')
        at < 0 ? html : html.substring(0, at) + links + html.substring(at)
    }

    /** The first page of the market, asked for from the page head: app.js reads
     *  exactly this address when nothing is filtered, but only after all of its
     *  code has arrived. A visit with filters in its address asks for something
     *  else, so it gets no preload. {@code crossorigin} is what makes the
     *  browser hand the answer to fetch() instead of asking twice. */
    static final String FIRST_LISTINGS_LINK =
        '<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/listings?sort=price_desc">'

    /** The front page's opening pictures come from this shorter read. Asked for
     *  only once the app ran, they started a whole round trip later. */
    static final String FRONT_PAGE_LINK =
        '<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/listings?sort=price_desc&amp;limit=9&amp;showcase=true">'

    /** Everything app.js reads from the address of a public page. Whatever else
     *  is there was added by an ad or by the app a link was shared in, and each
     *  of those has its own names, so the page is told by these and not by them. */
    static final List<String> PAGE_PARAMS = [
        'q', 'search', 'query', 'category', 'rarity', 'min', 'max', 'minPrice', 'maxPrice', 'type', 'listingType',
        'deals', 'new', 'aff', 'steam', 'discount', 'sort', 'view',           // market
        'filter', 'order', 'name', 'stars', 'leaveReview',           // stall
        'listing',                                                   // item
        'login', 'deposit', 'session_id'].asImmutable()              // back from Steam or Stripe

    /** True when the address asks for nothing beyond the page itself. */
    static boolean plainVisit(HttpServletRequest req) { addressFilters(req).isEmpty() }


    /** The front page's headline and opening line, as app.js writes them (FRONT_SUB in utils.js). */
    static final String FRONT_TITLE = 'Buy & Sell s&box Skins'
    static final String FRONT_SUB = 'Skins for your character in s&box, the game from the makers of Garry\'s Mod. Your payment is held until the item is yours. Not sent within 3 days? You get your money back in your SkinBox wallet.'
    /** Same as HERO_SIZES in app.js, or the browser fetches each picture twice. */
    static final List<String> HERO_SIZES = ['(max-width: 860px) 100vw, 50vw', '(max-width: 860px) 34vw, 25vw', '(max-width: 860px) 34vw, 25vw'].asImmutable()

    /**
     * Put the front page's real opening where the grey lines were: headline,
     * two links and the pictures last picked for it. They used to wait for all
     * of the app's code, then for its answer from the listings API. Pictures
     * only, no name and no price: a price shown here could be out of date, so
     * those come with the listings. app.js draws the same markup over it.
     */
    static String injectFrontPageOpening(String html, List<String> pictures) {
        if (html == null) return html
        def tiles = (0..2).collect { i ->
            String img = i < pictures.size() ? heroTileImage(pictures[i], HERO_SIZES[i]) : ''
            // On a phone the two small ones sit below the first screen. Fetched
            // this early they held the app's own code back by over a second.
            if (img && i > 0) img = '<picture><source media="(max-width: 860px)" srcset="' + BLANK_PICTURE + '">' + img + '</picture>'
            "<div class=\"csfloat-home-hero-feature\" aria-hidden=\"true\"><div class=\"plate\">${img}</div></div>"
        }.join('')
        // Icons are left to the app; an empty box keeps their place.
        String icon = '<span style="flex:none;width:18px;height:18px" aria-hidden="true"></span> '
        String opening = '<section id="main" role="main" class="csfloat-home-hero"><div class="csfloat-home-hero-inner">' +
            '<div class="csfloat-home-hero-copy">' +
            "<h1 class=\"csfloat-home-hero-title\">${escape(FRONT_TITLE)}</h1>" +
            "<p class=\"csfloat-home-hero-sub\">${escape(FRONT_SUB)}</p>" +
            // A plain form: it searches before the app is there. HeroSearch in app.js takes it over.
            '<form class="search-wrap hero-search" role="search" action="/market"><input class="search-input" type="search" name="q" ' +
            'maxlength="120" enterkeyhint="search" autocomplete="off" placeholder="Search hats, jackets, shoes…" aria-label="Search the market"></form>' +
            '<div class="csfloat-home-hero-actions">' +
            "<a class=\"csfloat-home-hero-cta primary\" href=\"/market\">${icon}Marketplace</a>" +
            "<a class=\"csfloat-home-hero-cta secondary\" href=\"/sell\">${icon}Sell skins</a>" +
            "</div></div><div class=\"csfloat-home-hero-art\"><div class=\"hero-window\">${tiles}</div></div></div></section>"
        if (!html.contains('<div class="boot-skel-main">')) return html
        replaceBootLines(html, opening)
            .replace('<div class="boot-skel" aria-hidden="true">', '<div class="boot-skel">')
            .replace('<div class="nav"><div class="nav-inner">', '<div class="nav" aria-hidden="true"><div class="nav-inner">')
    }

    private static final String BLANK_PICTURE = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'

    /** One picture exactly as ItemImage in primitives.js asks for it. */
    private static String heroTileImage(String url, String sizes) {
        def sized = { String size -> escape(steamSize(url, size)) }
        String src = sized('512x384')
        String set = steamSize(url, '512x384') == url ? '' :
            " sizes=\"${sizes}\" srcset=\"${[192, 256, 384, 512].collect { sized("${it}x${it}") + " ${it}w" }.join(', ')}\""
        "<img class=\"item-img\" alt=\"\" decoding=\"async\" referrerpolicy=\"no-referrer\"${set} src=\"${src}\">"
    }

    private static String injectFirstListings(String html, HttpServletRequest req) {
        plainVisit(req) ? injectHeadLink(html, FIRST_LISTINGS_LINK) : html
    }

    private static String injectHeadLink(String html, String link) {
        int at = html == null || link == null ? -1 : html.indexOf('</head>')
        at < 0 ? html : html.substring(0, at) + '  ' + link + '\n' + html.substring(at)
    }

    private static String preloadFetch(String path) {
        "<link rel=\"preload\" as=\"fetch\" crossorigin=\"anonymous\" href=\"${escape(path)}\">"
    }

    /** The filters app.js reads from a market address (its ALLOWED_ lists). */
    static final List<String> MARKET_CATEGORIES = ['Hats', 'Jackets', 'Shirts', 'Pants', 'Gloves', 'Boots', 'Accessories'].asImmutable()
    static final List<String> MARKET_RARITIES = ['Limited', 'Off-Market', 'Standard'].asImmutable()
    static final List<String> MARKET_SORTS = ['price_desc', 'price_asc', 'newest', 'rarity', 'discount', 'ending_soon', 'popularity', 'views'].asImmutable()

    /** The address's own filters, without what an ad added. The first of a
     *  repeated name, as URLSearchParams.get gives it. */
    private static Map<String, String> addressFilters(HttpServletRequest req) {
        Map<String, String> found = [:]
        for (String pair in (req?.queryString ?: '').split('&')) {
            def (key, value) = (pair + '=').split('=', -1)
            if (!PAGE_PARAMS.contains(key) || found.containsKey(key)) continue
            try { found[key] = URLDecoder.decode(value, 'UTF-8') }
            catch (IllegalArgumentException ignored) { found[key] = '%' } // unreadable: matches nothing below
        }
        found
    }

    /** The category a market address is filtered to, spelled as the page spells it, or null. */
    static String marketCategory(HttpServletRequest req) {
        String asked = addressFilters(req).category
        MARKET_CATEGORIES.find { it.equalsIgnoreCase(asked) }
    }

    /**
     * The listings read app.js makes for this market address, filter for filter
     * in the order marketQuery there puts them, so a search or category link
     * from an ad has its answer on the way before the app's code is in. Null
     * for anything not certain to match: a guess would be a wasted request.
     */
    static String marketReadFor(HttpServletRequest req) {
        def given = addressFilters(req)
        if (!['q', 'category', 'rarity', 'sort', 'type', 'min', 'max'].containsAll(given.keySet())) return null
        def oneOf = { List<String> all, String key -> all.find { it.equalsIgnoreCase(given[key] as String) } }
        def ask = [sort: 'price_desc']
        if (given.sort) ask.sort = oneOf(MARKET_SORTS, 'sort')
        if (given.category) ask.category = oneOf(MARKET_CATEGORIES, 'category')
        if (given.rarity) ask.rarity = oneOf(MARKET_RARITIES, 'rarity')
        if (given.type) ask.listingType = oneOf(['BUY_NOW', 'AUCTION'], 'type')
        for (bound in [['min', 'minPrice'], ['max', 'maxPrice']]) {
            String raw = given[bound[0]]
            if (!raw) continue
            ask[bound[1]] = raw ==~ /\d{1,6}(\.\d{1,2})?/ ? new BigDecimal(raw).stripTrailingZeros().toPlainString() : null
        }
        if (given.q) {
            String words = (given.q as String).replaceAll(/ +/, ' ').trim()
            ask.search = words ==~ /[\p{L}\p{N}'&. \-]{1,80}/ ? words : null
        }
        if (ask.values().any { it == null }) return null
        '/api/listings?' + ask.collect { k, v -> k + '=' + URLEncoder.encode(v as String, 'UTF-8') }.join('&')
    }

    /**
     * Server-built, crawler-readable item summary (name, lowest price, active
     * listing count) for the /item/{id} shell. Wrapped in a {@code <noscript>}
     * that sits OUTSIDE {@code #root}, next to the shell's existing
     * "JavaScript required" noscript: a browser running the React app never
     * renders noscript content, so the page looks exactly the same for people,
     * while an HTML-only crawler (or a no-JS visitor) reads real text instead
     * of an empty boot skeleton. {@code escapedName} is already HTML-escaped by
     * the caller; the price and count are numbers and the URL goes through
     * {@link #escape}. The listing-count line is left out when the count query
     * could not answer, rather than printing a made-up zero.
     */
    static String itemSummaryHtml(String escapedName, BigDecimal lowestPrice, Long activeListings, String url,
                                  boolean auctionOnly = false, String category = null) {
        boolean inStock = lowestPrice != null && lowestPrice > BigDecimal.ZERO
        def sb = new StringBuilder()
        sb.append('<noscript data-item-summary>\n')
        sb.append('    <section style="max-width:560px;margin:24px auto 0;padding:20px 32px;font-family:system-ui,-apple-system,\'Segoe UI\',sans-serif;color:#e2e7f5;">\n')
        sb.append('      <h1 style="margin:0 0 8px;font-size:20px;">').append(escapedName).append('</h1>\n')
        if (inStock) {
            sb.append('      <p style="margin:0 0 4px;">').append(auctionOnly ? 'Auction, bidding at $' : 'Lowest price: $')
              .append(lowestPrice.setScale(2, BigDecimal.ROUND_HALF_UP).toPlainString()).append(' USD</p>\n')
        } else {
            sb.append('      <p style="margin:0 0 4px;">Lowest price: out of stock</p>\n')
        }
        if (activeListings != null) {
            sb.append('      <p style="margin:0 0 4px;">Active listings: ').append(activeListings.longValue()).append('</p>\n')
        }
        sb.append('      <p style="margin:0;"><a href="').append(escape(url)).append('" style="color:#1ea5ff;">')
          .append(escapedName).append(' on SkinBox</a></p>\n')
        // The way back up, as the page's own breadcrumb.
        sb.append('      <p style="margin:8px 0 0;"><a href="/market" style="color:#1ea5ff;">Market</a>')
        if (category) {
            sb.append(' › <a href="').append(escape(categoryPath(category))).append('" style="color:#1ea5ff;">')
              .append(escape(category)).append('</a>')
        }
        sb.append('</p>\n')
        sb.append('    </section>\n')
        sb.append('  </noscript>\n  ')
        sb.toString()
    }

    /** The same for the other public pages: what the page is, and plain links
     *  onward. A reader without scripts (many crawlers, link checkers, AI
     *  readers) found only "JavaScript required" there. Takes raw text;
     *  {@code links} are [address, words, optional note] rows and
     *  {@code answers} are [heading, text] rows read before them. The front
     *  page passes h2: its own opening already holds the h1. */
    static String pageSummaryHtml(String heading, String text, List<List<String>> links,
                                  List<List<String>> answers = [], String tag = 'h1') {
        def sb = new StringBuilder('<noscript data-page-summary>\n')
        sb.append('    <section style="max-width:560px;margin:24px auto 0;padding:20px 32px;font-family:system-ui,-apple-system,\'Segoe UI\',sans-serif;color:#e2e7f5;">\n')
        sb.append("      <${tag} style=\"margin:0 0 8px;font-size:20px;\">").append(escape(heading)).append("</${tag}>\n")
        sb.append('      <p style="margin:0 0 8px;">').append(escape(text)).append('</p>\n')
        answers.each { a ->
            sb.append('      <h2 style="margin:16px 0 4px;font-size:16px;">').append(escape(a[0])).append('</h2>\n')
              .append('      <p style="margin:0 0 8px;">').append(escape(a[1])).append('</p>\n')
        }
        sb.append('      <ul>\n')
        links.each { l ->
            sb.append('        <li><a href="').append(escape(l[0])).append('" style="color:#1ea5ff;">')
              .append(escape(l[1])).append('</a>').append(l.size() > 2 && l[2] ? ' ' + escape(l[2]) : '').append('</li>\n')
        }
        sb.append('      </ul>\n    </section>\n  </noscript>\n  ')
        sb.toString()
    }

    private static final List<List<String>> SITE_LINKS = [
        ['/market', 'Marketplace'], ['/db', 'Item database'], ['/help', 'Help Center'], ['/faq', 'FAQ'],
        ['/legal/trade-safety.html', 'Trade safety'], ['/legal/refunds.html', 'Refund policy']]

    /** A category's own address, as the item page's breadcrumb links it. */
    static String categoryPath(String category) {
        '/market?category=' + URLEncoder.encode(category, 'UTF-8').replace('+', '%20')
    }

    /** What each of these items costs right now and how many there are, as
     *  words by item id, read from the listings themselves. Null when that
     *  can't answer: a list then gives names only. */
    private Map<Long, String> stockNotes(List<com.sboxmarket.model.Item> items) {
        if (listingRepository == null || !items) return null
        try {
            def rows = listingRepository.liveStockForItems(items*.id)
            if (rows == null) return null
            return rows.collectEntries { Object[] r ->
                BigDecimal price = (r[1] ?: r[2]) as BigDecimal
                String words = price == null ? '' : (r[1] == null ? 'auction at $' : 'from $') +
                    price.setScale(2, BigDecimal.ROUND_HALF_UP).toPlainString() + ', '
                [(r[0] as Long): words + r[3] + ' for sale']
            } as Map<Long, String>
        } catch (Exception e) {
            log.debug("OG stock lookup failed for a list of items: ${e.message}")
            return null
        }
    }

    /** Place the summary right after {@code #root}: in front of the first
     *  {@code <noscript>} that follows the root div (the shell's "JavaScript
     *  required" block), else just before {@code </body>}. Never into
     *  {@code <head>}, where a noscript may only hold link/style/meta. The
     *  template is returned unchanged when neither anchor exists. */
    static String injectItemSummary(String html, String summary) {
        if (html == null || !summary) return html
        int root = html.indexOf('<div id="root"')
        if (root >= 0) {
            int ns = html.indexOf('<noscript>', root)
            if (ns >= 0) {
                return html.substring(0, ns) + summary + html.substring(ns)
            }
        }
        int body = html.lastIndexOf('</body>')
        if (body >= 0) {
            return html.substring(0, body) + summary + html.substring(body)
        }
        html
    }

    /**
     * Build a schema.org Product JSON-LD string for an item.
     * Lives as a private method so the test suite can exercise the
     * edge cases without needing the full itemPage round-trip.
     */
    private static String itemJsonLd(com.sboxmarket.model.Item item, String url, String image,
                                     BigDecimal lowest, boolean auctionOnly, Long offerCount, BigDecimal highPrice) {
        def inStock = lowest != null && lowest > BigDecimal.ZERO
        def sb = new StringBuilder()
        sb.append('{"@context":"https://schema.org","@type":"Product"')
        sb.append(',"name":"').append(jsonEscape(item.name ?: 'Item')).append('"')
        sb.append(',"url":"').append(jsonEscape(url)).append('"')
        // Google requires `image` on Product — emit the resolved absolute URL
        // (caller has already fallen back to the brand logo when the item
        // has no imageUrl), never the raw `item.imageUrl` which could be
        // null or a relative path. Without this, Search Console flagged
        // out-of-stock items as "Missing field 'image'" structured-data
        // errors.
        if (image) {
            sb.append(',"image":"').append(jsonEscape(image)).append('"')
        }
        if (item.category) {
            sb.append(',"category":"').append(jsonEscape(item.category)).append('"')
        }
        // The item belongs to the game; SkinBox is only where it is sold.
        sb.append(',"brand":{"@type":"Brand","name":"s&box"}')
        // Bids are not an offer to sell at that price.
        if (auctionOnly) return sb.append('}').toString()
        // AggregateOffer needs lowPrice, so an out-of-stock item (or one the
        // count query could not answer for) keeps the single Offer.
        if (inStock && offerCount != null && offerCount > 0L) {
            def low = lowest.setScale(2, BigDecimal.ROUND_HALF_UP)
            def high = (highPrice != null && highPrice > low ? highPrice : low).setScale(2, BigDecimal.ROUND_HALF_UP)
            sb.append(',"offers":{"@type":"AggregateOffer"')
            sb.append(',"url":"').append(jsonEscape(url)).append('"')
            sb.append(',"priceCurrency":"USD"')
            sb.append(',"lowPrice":"').append(low.toPlainString()).append('"')
            sb.append(',"highPrice":"').append(high.toPlainString()).append('"')
            sb.append(',"offerCount":').append(offerCount)
            sb.append(',"availability":"https://schema.org/InStock"')
            sb.append('}}')
            return sb.toString()
        }
        sb.append(',"offers":{"@type":"Offer"')
        sb.append(',"url":"').append(jsonEscape(url)).append('"')
        sb.append(',"priceCurrency":"USD"')
        if (inStock) {
            sb.append(',"price":"').append(lowest.setScale(2, BigDecimal.ROUND_HALF_UP).toPlainString()).append('"')
            sb.append(',"availability":"https://schema.org/InStock"')
        } else {
            sb.append(',"availability":"https://schema.org/OutOfStock"')
        }
        sb.append('}}')
        sb.toString()
    }

    /** The item page's breadcrumb (Market, category, item) for search results. */
    private static String breadcrumbJsonLd(com.sboxmarket.model.Item item, String base) {
        List<List<String>> steps = [['Market', base + '/market']]
        if (item.category) steps << [item.category, base + categoryPath(item.category)]
        steps << [item.name ?: 'Item', base + '/item/' + item.id]
        def rows = steps.withIndex().collect { List<String> s, int i ->
            '{"@type":"ListItem","position":' + (i + 1) + ',"name":"' + jsonEscape(s[0]) + '","item":"' + jsonEscape(s[1]) + '"}'
        }
        '{"@context":"https://schema.org","@type":"BreadcrumbList","itemListElement":[' + rows.join(',') + ']}'
    }

    /**
     * Escape JSON-string control chars + the quote/backslash that would
     * otherwise break out of the literal. No unicode-escape for BMP
     * characters — browsers accept UTF-8 JSON-LD natively — but control
     * chars (0x00–0x1f) get \uXXXX so they can't smuggle a newline that
     * breaks the <script> block. Null-safe.
     */
    private static String jsonEscape(String s) {
        if (s == null) return ''
        def sb = new StringBuilder(s.length() + 16)
        s.each { String c ->
            switch (c) {
                case '"':   sb.append('\\"');   break
                case '\\':  sb.append('\\\\'); break
                case '\n':  sb.append('\\n');  break
                case '\r':  sb.append('\\r');  break
                case '\t':  sb.append('\\t');  break
                case '<':   sb.append('\\u003c'); break   // defense-in-depth vs </script> break-out
                case '>':   sb.append('\\u003e'); break
                default:
                    int ch = c.charAt(0)
                    if (ch < 0x20) {
                        sb.append(String.format('\\u%04x', ch))
                    } else {
                        sb.append(c)
                    }
            }
        }
        sb.toString()
    }

    /** Same treatment for /stall/{id} — seller stall shares. Digits-only for
     *  the same reason as itemPage above: `/stall/abc` is a routing miss, not
     *  a missing seller, and router.js already refuses it. */
    @GetMapping(value = ['/stall/{id:[0-9]+}', '/stall/{id:[0-9]+}/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> stallPage(@PathVariable String id, HttpServletRequest req) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        Long userId
        try { userId = Long.parseLong(id) }
        catch (NumberFormatException ignored) {
            return notFoundSpaShell(req, 'Stall not found')
        }
        def user = steamUserRepository.findById(userId).orElse(null)
        if (user == null) {
            return notFoundSpaShell(req, 'Stall not found')
        }
        // A banned seller's stall renders only a "suspended" banner — no
        // listings, no real content. SitemapController already excludes
        // banned sellers from /sitemap.xml for exactly this reason; serve
        // the noindex shell here too so a crawler reaching /stall/{id} via
        // any other inbound link doesn't index an empty page (or attach a
        // Store rich-result + canonical to it). Same shell as an unknown
        // id, so a banned-vs-missing distinction can't be probed by status.
        if (Boolean.TRUE.equals(user.banned)) {
            return notFoundSpaShell(req, 'Stall not found')
        }
        def base = resolveBaseUrl(req)
        def shell = PublicBaseUrl.rebase(template, base)
        def url = base + '/stall/' + userId
        def name = escape(user.displayName ?: 'Seller')
        def title = "${name}'s Stall · SkinBox"
        // An anonymous shop's listings are never tied to its owner in public, so
        // the page neither lists them nor says whether there are any.
        boolean anonymousStall = anonymousShopService?.isAnonymous(userId)
        List<com.sboxmarket.model.Listing> forSale = null
        if (listingRepository != null && !anonymousStall) {
            try {
                forSale = listingRepository.findActiveVisibleBySellerPaged(userId,
                    org.springframework.data.domain.PageRequest.of(0, 24))
            } catch (Exception e) {
                log.debug("OG stall listings lookup failed for ${userId}: ${e.message}")
            }
        }
        def desc = anonymousStall
            ? "${name}'s profile and reviews on SkinBox, the s&box skin marketplace."
            : forSale != null && forSale.isEmpty()
            ? "${name} has nothing for sale on SkinBox right now."
            : "See the s&box skins ${name} is selling on SkinBox. Your payment is held until the item is yours."
        def image = user.avatarUrl ?: (base + '/img/favicon-512.png')

        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = shell
            .replaceFirst(/<title>[^<]*<\/title>/, Q("<title>${escape(title)}</title>"))
            .replaceFirst(/<meta property="og:title"[^>]*>/,       Q("<meta property=\"og:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta property="og:description"[^>]*>/, Q("<meta property=\"og:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta property="og:image"[^>]*>/,       Q("<meta property=\"og:image\" content=\"${escape(image)}\">"))
            // Strip stale og:image:width/height/type (the home share card) —
            // the stall avatar is a 184x184 JPEG, so the dims/type lie. (audit P2)
            .replaceFirst(/\s*<meta property="og:image:width"[^>]*>/,  '')
            .replaceFirst(/\s*<meta property="og:image:height"[^>]*>/, '')
            .replaceFirst(/\s*<meta property="og:image:type"[^>]*>/,   '')
            // The home card is a wide banner; this picture is square.
            .replaceFirst(/<meta name="twitter:card"[^>]*>/, '<meta name="twitter:card" content="summary">')
            .replaceFirst(/<meta property="og:url"[^>]*>/,         Q("<meta property=\"og:url\" content=\"${escape(url)}\">"))
            .replaceFirst(/<meta property="og:type"[^>]*>/,        Q("<meta property=\"og:type\" content=\"profile\">"))
            // Batch 783 — per-stall canonical URL (same reasoning as item).
            .replaceFirst(/<link rel="canonical"[^>]*>/,           Q("<link rel=\"canonical\" href=\"${escape(url)}\">"))
            .replaceFirst(/<meta name="twitter:title"[^>]*>/,      Q("<meta name=\"twitter:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta name="twitter:description"[^>]*>/, Q("<meta name=\"twitter:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta name="twitter:image"[^>]*>/,       Q("<meta name=\"twitter:image\" content=\"${escape(image)}\">"))
            .replaceFirst(/<meta name="description"[^>]*>/,        Q("<meta name=\"description\" content=\"${escape(desc)}\">"))

        // A player's page on SkinBox: schema.org's ProfilePage. It was a
        // Store, which is a business with a street address.
        def sb = new StringBuilder()
        sb.append('{"@context":"https://schema.org","@type":"ProfilePage"')
        sb.append(',"name":"').append(jsonEscape((user.displayName ?: 'Seller') + "'s Stall")).append('"')
        sb.append(',"url":"').append(jsonEscape(url)).append('"')
        sb.append(',"mainEntity":{"@type":"Person","name":"').append(jsonEscape(user.displayName ?: 'Seller')).append('"')
        sb.append(',"url":"').append(jsonEscape(url)).append('"')
        // Their own picture only: the site's logo is not a picture of them.
        if (user.avatarUrl) sb.append(',"image":"').append(jsonEscape(user.avatarUrl)).append('"')
        sb.append('}}')
        out = out.replace('</head>', "  <script type=\"application/ld+json\">${sb}</script>\n</head>")
        // What the stall page draws, asked for before its code is in (fetchPublicStall).
        out = injectHeadLink(out, preloadFetch('/api/listings/stall/' + userId))
        // The first cards, cheapest first as the stall opens. Not when there may
        // be cheaper ones than those read here.
        if (forSale && forSale.size() < 24 && plainVisit(req)) {
            out = injectCardPictures(out, forSale.toSorted { FrontPagePictures.shownPrice(it) }*.item*.imageUrl)
        }
        out = injectItemSummary(out, pageSummaryHtml("${name}'s Stall", desc, (forSale ?: []).findAll { it.item }.collect { l ->
            boolean auction = l.listingType == 'AUCTION'
            def price = (auction ? (l.currentBid ?: l.price) : l.price)?.setScale(2, BigDecimal.ROUND_HALF_UP)?.toPlainString()
            ['/item/' + l.item.id, l.item.name ?: 'Item', price ? (auction ? 'auction at $' : '$') + price : '']
        } + [['/market', 'Marketplace']]))

        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            // Revalidate on every visit, never stored by a shared cache:
            // see CorrelationIdFilter.HTML_CACHE_CONTROL.
            .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
            .body(out)
    }

    /**
     * FAQPage JSON-LD for /faq so Google can render inline FAQ accordions
     * in search results. The Q&A pairs are kept in sync with `FaqModal`
     * in `modals.js` — both surfaces are authoritative, edit both when
     * either changes. Trade-off: a little duplication for significant
     * SEO value (FAQ rich results often double CTR versus a plain link).
     */
    private static final List<List<String>> FAQ_PAIRS = [
        ['What is SkinBox?',
         "SkinBox is a peer-to-peer marketplace for s&box cosmetic items. Players set their own prices, and SkinBox sells some items itself. Your payment is held until the item is yours."],
        ['What does SkinBox charge?',
         "Sellers pay a 2% platform fee, taken from the price when the item sells. Buyers pay the listed price; Trade Protection is an optional extra. Card deposits and withdrawals also carry Stripe’s own charge, shown before you confirm."],
        ['How do I sign in?',
         "Click the 'Sign in through Steam' button in the top-right. You approve the login on steamcommunity.com and come back here signed in. Your Steam password never touches our servers."],
        ['How do I buy something?',
         "Top up your wallet, open an item and hit Buy now. Your balance is charged straight away and held in escrow. When you buy from another player, the item comes to you as a Steam trade offer; accept it on Steam, then press Confirm receipt on the trade (Profile → Trades) and the seller is paid. If it is not sent within 3 days, the purchase cancels and the price goes back to your wallet. Items sold by SkinBox itself go to your Platform Inventory at once: you can sell them again here, but they can't be moved to your Steam inventory."],
        ['What if the item never comes, or is the wrong one?',
         "If it is not sent within 3 days, the purchase cancels itself and you get the price back. Opening a dispute before the item is sent stops the automatic refund: staff then decide. If it was marked sent but is missing or wrong, don't press Confirm receipt: open Profile → Trades and press Dispute. Your money then stays held while staff decide. You have 8 days from when it was marked sent; after that the seller is paid automatically."],
        ['What do I need before I buy?',
         "Sign in through Steam, save your Steam trade URL in Profile → Personal Info, and have enough in your wallet. Money behind an auction bid you are winning can't be spent on something else. Your Steam account must be able to trade: Steam Guard mobile authenticator on, no trade ban. The trade URL is where a seller sends the item, so you need it to buy from another player, bid, make an offer or place a buy order. Items sold by SkinBox itself don't need one."],
        ['Can I cancel a purchase or a sale?',
         "As the buyer, you can cancel until the seller accepts: go to Profile → Trades, open Details and press Cancel. The price goes back to your SkinBox wallet. After that you can't cancel, but if the item is not sent within 3 days of the purchase you are refunded automatically. As the seller, you can cancel until you mark the item sent; the buyer is refunded. Once a trade is in dispute, only staff can end it. A Trade Protection fee is not refunded."],
        ['Where does a refund go?',
         "A cancelled purchase is refunded to your SkinBox wallet, not to your card. You can spend it, or withdraw it to a bank account or debit card linked through Stripe. Money added by card can be withdrawn 7 days after you added it. A Trade Protection fee is not refunded."],
        ['Is SkinBox part of Steam or s&box?',
         "No. SkinBox is an independent site. It is not affiliated with Valve, which runs Steam, or with Facepunch Studios, which makes s&box. Sign-in and trade offers happen on Steam itself."],
        ['How do I reach a person?',
         "Email support@skinbox.market, or sign in and open a ticket under Profile → Support. A ticket gets an automatic reply first; staff answer as soon as they can."],
        ['How does depositing work?',
         "Open your Wallet, pick Deposit, enter an amount (up to \$5,000 in any 24 hours), and you'll be handed to Stripe's checkout page. The form tells you if an amount is too small, and shows Stripe's card fee and what will reach your wallet. Once the payment clears, your balance is credited automatically."],
        ['How do withdrawals work?',
         "From your Wallet, pick Withdraw and the amount. The first time, Set up cash-out links your bank or debit card through Stripe; after that every payout goes there. Your balance is debited and the payout is sent to that account right away; Stripe then pays your bank on its own payout schedule. Any payout processing fee is shown as \"You receive\" before you confirm. Sale money can be spent right away and withdrawn 8 days after the sale completes, because Steam can reverse a trade for 7 days; card deposits wait 7 days."],
        ['Is SkinBox cheaper than Steam?',
         "It isn't always, so compare before you buy. On the Steam Community Market the buyer's price includes a 5% Steam fee plus a fee set by the game, 10% in many games. On SkinBox the fee on a sale is a flat 2%, so a seller can ask less and still receive the same."],
        ['Do s&box items have wear levels?',
         "No. That's a Counter-Strike thing. s&box cosmetics are single items without Factory-New / Field-Tested / Battle-Scarred variants — closer to how Rust skins work."],
        ['Can I sell the items I own?',
         "Yes. Sell Items shows the s&box items in your Steam inventory and anything you've bought on SkinBox. Pick an item, choose Buy Now or Auction, set a price (or starting bid + duration), and it goes live in your stall. When it sells, the buyer's payment (minus a 2% platform fee) reaches your wallet once the buyer has the item. You can spend it at once and withdraw it 8 days later."],
        ['How do auctions work?',
         "Auction listings show a countdown + current-bid input. The first bid must meet the starting price; each bid after that must beat the current top by one increment, which scales with price, from \$0.05 on cheap items up to \$100 from \$5,000. Bidders can set an auto-bid cap so the bot keeps raising for them. Anti-snipe: a bid in the final 30 seconds moves the close to 30 seconds after that bid, up to 20 times per auction. When the timer runs out the winner's wallet is charged automatically. If the leader can't pay, the next highest bidder who can pay wins at their own bid."],
        ['How do I run an auction as a seller?',
         "In the Sell Items flow, toggle the Listing type to Auction. Pick a duration (6h through 7 days), set a starting bid, and hit List. Anti-snipe: a bid in the final 30 seconds moves the close to 30 seconds after that bid, up to 20 times per auction. You can cancel it, or change its price or note, until the first bid lands; after that it's locked and settles when it ends. One exception: an API request that removes all your listings at once, with auctions included, also cancels auctions with bids. Every bidder is told and nobody is charged. No bids by the end? The item returns to your inventory automatically."],
        ['What is a Stall?',
         "Your Stall is your personal storefront — the list of items you currently have up for sale. Other users can browse it via your profile. You can cancel any listing from My Stall and the item returns to your inventory."],
        ['What are Offers?',
         "A buyer can offer less than your asking price; you get a notification and can accept, counter or reject it from the Offers tab. An accepted offer is a purchase: the buyer's wallet is charged the offer price at that moment. An offer nobody answers expires after 7 days."],
        ['Is my money safe?',
         "Deposits go through Stripe. We never store your card details. When you buy from another player your payment is held in escrow until you confirm the item arrived, or until 8 days after it was marked sent if you do nothing. A trade that is not sent within 3 days is refunded automatically. If something is wrong, open a dispute before the 8 days end. Every withdrawal is logged and paid to the Stripe cash-out account you set up. All balances are held in USD."]
    ]

    /** What differs while our bot holds players' items (the same words FaqModal
     *  uses, utils.js custodyCopy): question to [words above, words instead]. */
    private static final Map<String, List<String>> FAQ_BOT = [
        'How do I buy something?': [
         'as a Steam trade offer; accept it on Steam, then press Confirm receipt on the trade (Profile → Trades) and the seller is paid.',
         'as a Steam trade offer from the seller or from our escrow bot; accept it on Steam. If the seller sent it, press Confirm receipt on the trade (Profile → Trades) and the seller is paid; if our bot sent it, the trade completes on its own.'],
        'How do I run an auction as a seller?': [
         'The item returns to your inventory automatically.',
         'If our bot holds the item, it sends it back to your Steam with a trade offer; otherwise the item returns to your inventory automatically.'],
        'Can I sell the items I own?': [
         'and it goes live in your stall. When',
         'and list it. A Steam item goes live after our bot has received and held it; an item you bought from SkinBox goes live at once, and you send it yourself when it sells. When'],
        'Is my money safe?': [
         'until you confirm the item arrived, or until',
         'until you confirm the item arrived, or our bot sees its Steam offer accepted, or until']
    ]

    static List<List<String>> faqPairs(boolean bot) {
        bot ? FAQ_PAIRS.collect { p -> FAQ_BOT[p[0]] ? [p[0], p[1].replace(FAQ_BOT[p[0]][0], FAQ_BOT[p[0]][1])] : p } : FAQ_PAIRS
    }

    /**
     * /market is the canonical marketplace route — `/search` is a back-compat
     * alias the SPA routes to the same component. Without this handler, both
     * URLs served the static index.html with `<link rel="canonical" href="/">`
     * which collapsed /market into the marketing landing for SEO + social
     * shares. This handler emits per-route canonical + OG so Google indexes
     * /market as a distinct surface and Discord/Twitter shares of /market
     * preview as the marketplace, not the home hero.
     */
    /**
     * Helper: emit a static-content SPA route page with a per-route
     * canonical URL + OG bundle. Used for every public SPA route that
     * has no dynamic data (database/help/loadout-index/affiliate). Without
     * this, every route fell through to the static index.html with
     * `<link rel="canonical" href="/">` which collapsed all of them
     * into the home page in search-engine indexes.
     */
    private ResponseEntity<String> spaStaticPage(HttpServletRequest req, String path, String title, String desc, String ogType = 'website',
                                                 List<List<String>> links = [], List<List<String>> answers = []) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        def base = resolveBaseUrl(req)
        def shell = PublicBaseUrl.rebase(template, base)
        def url = base + path

        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = shell
            .replaceFirst(/<title>[^<]*<\/title>/, Q("<title>${escape(title)}</title>"))
            .replaceFirst(/<meta property="og:title"[^>]*>/,        Q("<meta property=\"og:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta property="og:description"[^>]*>/,  Q("<meta property=\"og:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta property="og:url"[^>]*>/,          Q("<meta property=\"og:url\" content=\"${escape(url)}\">"))
            .replaceFirst(/<meta property="og:type"[^>]*>/,         Q("<meta property=\"og:type\" content=\"${escape(ogType)}\">"))
            .replaceFirst(/<link rel="canonical"[^>]*>/,            Q("<link rel=\"canonical\" href=\"${escape(url)}\">"))
            .replaceFirst(/<meta name="twitter:title"[^>]*>/,       Q("<meta name=\"twitter:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta name="twitter:description"[^>]*>/, Q("<meta name=\"twitter:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta name="description"[^>]*>/,         Q("<meta name=\"description\" content=\"${escape(desc)}\">"))
        out = injectItemSummary(out, pageSummaryHtml(title.replace(' · SkinBox', ''), desc,
            links + SITE_LINKS, answers))
        // The help centre's own file, or it is only asked for once app.js has run.
        if (path == '/help') out = injectHeadLink(out, '<link rel="modulepreload" href="/js/help-modal.js">')
        if (path == '/fees') out = injectPageCode(out, accountCodeLinks)

        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            // Revalidate on every visit, never stored by a shared cache:
            // see CorrelationIdFilter.HTML_CACHE_CONTROL.
            .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
            .body(out)
    }

    /** The front page. index.html as written, with its absolute addresses
     *  (canonical, preview image, structured data) pointed at this site: they
     *  were fixed to skinbox.market, so a link shared from any other address
     *  previewed with a picture and an "original" on a different host.
     *  Mapped on the file, which `/` forwards to (WebConfig.SPA_ROUTES);
     *  CorrelationIdFilter stamps Cache-Control for both. */
    @GetMapping(value = '/index.html', produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> homePage(HttpServletRequest req) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        String out = injectFirstListings(PublicBaseUrl.rebase(template, resolveBaseUrl(req)), req)
        // Only for the front page itself: other routes are forwarded here too.
        String asked = req.getAttribute('jakarta.servlet.forward.request_uri') ?: req.requestURI
        out = injectItemSummary(out, pageSummaryHtml(FRONT_TITLE, FRONT_SUB, categoryLinks() + SITE_LINKS, [], asked == '/' ? 'h2' : 'h1'))
        if (plainVisit(req)) out = out.replace('</head>', '  ' + FRONT_PAGE_LINK + '\n</head>')
        if (asked == '/') out = injectFrontPageOpening(out, frontPagePictures?.addresses() ?: [])
        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            // Weak, so the server may still gzip it; a repeat visit is a 304.
            .eTag('W/"' + org.springframework.util.DigestUtils.md5DigestAsHex(out.getBytes(StandardCharsets.UTF_8)) + '"')
            .body(out)
    }

    /** The standalone public pages, with their absolute addresses pointed
     *  at this site like every other page: the sitemap lists them under it. */
    @GetMapping(value = '/changelog.html', produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> changelogPage(HttpServletRequest req) { standalonePage('changelog.html', req) }

    @GetMapping(value = '/status.html', produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> statusPage(HttpServletRequest req) { standalonePage('status.html', req) }

    @GetMapping(value = '/api-reference.html', produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> apiReferencePage(HttpServletRequest req) { standalonePage('api-reference.html', req) }

    private ResponseEntity<String> standalonePage(String file, HttpServletRequest req) {
        String html = new ClassPathResource('static/' + file).inputStream.getText(StandardCharsets.UTF_8.name())
        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            .body(PublicBaseUrl.rebase(html, resolveBaseUrl(req)))
    }

    @GetMapping(value = ['/db', '/db/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> dbPage(HttpServletRequest req) {
        // Every skin by name, so one with no copy for sale is still reached by a link.
        List<List<String>> links = []
        try {
            def items = itemRepository.findAllForSitemap(org.springframework.data.domain.PageRequest.of(0, DB_LINKS)) ?: []
            def notes = stockNotes(items)
            links = items.collect { ['/item/' + it.id, it.name ?: 'Item', notes == null ? null : notes[it.id] ?: 'none for sale'] }
        } catch (Exception e) {
            log.debug("Database link list failed: ${e.message}")
        }
        return spaStaticPage(req, '/db',
            'Item Database · SkinBox',
            "Every s&box skin SkinBox tracks, with its lowest price, copies for sale and copies sold here. Filter by category and rarity.",
            'website', links)
    }

    private static final int DB_LINKS = 300

    /** Links to the categories with something for sale, in the page's own order. */
    private List<List<String>> categoryLinks() {
        try {
            def live = itemRepository.findListedCategories() ?: []
            return MARKET_CATEGORIES.findAll { live.contains(it) }.collect { [categoryPath(it), it] }
        } catch (Exception e) {
            log.debug("Category link list failed: ${e.message}")
            return []
        }
    }

    /** The Help Center's walkthroughs, word for word from STEPS and SELL_STEPS
     *  in help-modal.js (HelpWalkthroughSpec compares them). */
    static final List<List<String>> HELP_BUY = [
        ['Sign in through Steam', 'You sign in on steamcommunity.com. SkinBox never sees your password.'],
        ['Top up your wallet', 'Pay by card through Stripe Checkout. The balance is credited as soon as Stripe confirms the payment.'],
        ['Browse the marketplace', 'Filter by category, rarity, price. Tap an item to see every listing of it.'],
        ['Buy Now or Place a Buy Order', 'Buy a listing now, or set the most you would pay and we buy the next one at or under it.'],
        ['Receive the item', 'From another player: they send you a Steam trade offer. Accept it on Steam, then press Confirm receipt on the trade to release payment. From SkinBox itself: it lands in your Platform Inventory at once. You can sell it again here, but it can’t be moved to your Steam inventory.'],
        ['Trade safely', 'Only accept offers that show up on your Trades page, and check the item before you confirm. If something looks wrong, open a dispute or a support ticket.']]
    static final List<List<String>> HELP_SELL = [
        ['Verify your email', 'Add and verify an email address in Profile → Personal Info. You need it to withdraw what you earn.'],
        ['Pick an item in Sell', 'Open Sell Items from the user menu. The Steam Inventory tab lists your s&box items; your Steam inventory must be public.'],
        ['Set your price', 'Choose Buy Now or Auction, set the price, and press List for Sale. The 2% fee is taken only when it sells.'],
        ['Send the item when it sells', 'You are told as soon as it sells. Accept the sale and send the buyer a Steam trade offer within 3 days, then mark it sent. Miss that and the sale cancels and the buyer is refunded.'],
        ['Get paid', 'Your price minus the 2% fee goes to your SkinBox wallet when the buyer confirms the item arrived, or 8 days after you mark it sent.']]

    /** While our bot holds players' items, the steps that differ are left out
     *  rather than told wrongly. */
    static List<List<String>> helpSteps(boolean bot) {
        bot ? HELP_BUY.findAll { it[0] != 'Receive the item' } + HELP_SELL.take(3) : HELP_BUY + HELP_SELL
    }

    @GetMapping(value = ['/help', '/help/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> helpPage(HttpServletRequest req) {
        return spaStaticPage(req, '/help',
            'Help Center · SkinBox',
            "How to buy and sell s&box skins on SkinBox, step by step: sign in with Steam, add money, buy, list your own items and withdraw what you earn.",
            'website', [], helpSteps(steamEscrowService?.escrowEnabled ? true : false))
    }

    @GetMapping(value = ['/loadout', '/loadout/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> loadoutIndexPage(HttpServletRequest req) {
        return spaStaticPage(req, '/loadout',
            'Loadout Lab · SkinBox',
            "Put together an s&box outfit from skins on SkinBox. Browse looks other players share, or let a budget pick one for you.")
    }

    @GetMapping(value = ['/affiliate', '/affiliate/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> affiliatePage(HttpServletRequest req) {
        return spaStaticPage(req, '/affiliate',
            'Affiliate Program · SkinBox',
            "For s&box creators: earn a share of the platform fees from the people you bring to SkinBox. See the audience you need and apply by email.")
    }

    @GetMapping(value = ['/market', '/market/', '/search', '/search/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> marketPage(HttpServletRequest req) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        def base = resolveBaseUrl(req)
        def shell = PublicBaseUrl.rebase(template, base)
        // A category is a page of its own, named as the page names it (app.js).
        // Every other filter is filed under it, or under /market.
        def category = marketCategory(req)
        def firstSixty = org.springframework.data.domain.PageRequest.of(0, 60)
        List<com.sboxmarket.model.Item> listed = null
        try {
            listed = category ? itemRepository.findListedForCrawlers(category, firstSixty) : itemRepository.findListedForCrawlers(firstSixty)
        } catch (Exception e) {
            log.debug("Market link list failed: ${e.message}")
        }
        // The item's own "listed" mark can trail a sale by a minute: what has no
        // copy left is not for sale.
        def notes = stockNotes(listed)
        if (notes != null) listed = listed.findAll { notes[it.id] }
        boolean emptyCategory = category && listed != null && listed.isEmpty()
        def title = category ? "Marketplace: ${category} · SkinBox" : 'Marketplace · SkinBox'
        def desc = emptyCategory
            ? "No s&box ${category.toLowerCase()} are for sale on SkinBox right now."
            : category
            ? "s&box ${category.toLowerCase()} for sale on SkinBox — filter by rarity and price. Buy now, bid or make an offer. Your payment is held until the item is yours."
            : 'Browse every active s&box skin listing — filter by category, rarity, and price. Buy now, bid or make an offer. Your payment is held until the item is yours.'
        // With nothing in it, a category is no page to find.
        def url = base + (category && !emptyCategory ? categoryPath(category) : '/market')

        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = shell
            .replaceFirst(/<title>[^<]*<\/title>/, Q("<title>${escape(title)}</title>"))
            .replaceFirst(/<meta property="og:title"[^>]*>/,        Q("<meta property=\"og:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta property="og:description"[^>]*>/,  Q("<meta property=\"og:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta property="og:url"[^>]*>/,          Q("<meta property=\"og:url\" content=\"${escape(base + (category ? categoryPath(category) : '/market'))}\">"))
            .replaceFirst(/<meta property="og:type"[^>]*>/,         Q("<meta property=\"og:type\" content=\"website\">"))
            .replaceFirst(/<link rel="canonical"[^>]*>/,            Q("<link rel=\"canonical\" href=\"${escape(url)}\">"))
            .replaceFirst(/<meta name="twitter:title"[^>]*>/,       Q("<meta name=\"twitter:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta name="twitter:description"[^>]*>/, Q("<meta name=\"twitter:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta name="description"[^>]*>/,         Q("<meta name=\"description\" content=\"${escape(desc)}\">"))

        String read = marketReadFor(req)
        if (read) out = injectHeadLink(out, preloadFetch(read))
        if (read == '/api/listings?sort=price_desc') out = injectCardPictures(out, frontPagePictures?.marketAddresses())
        List<List<String>> links = (listed ?: []).collect { ['/item/' + it.id, it.name ?: 'Item', notes == null ? null : notes[it.id]] }
        out = injectItemSummary(out, pageSummaryHtml(category ? "Marketplace: ${category}" : 'Marketplace', desc,
            links + categoryLinks().findAll { it[1] != category } + (category ? SITE_LINKS : SITE_LINKS.drop(1))))

        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            // Revalidate on every visit, never stored by a shared cache:
            // see CorrelationIdFilter.HTML_CACHE_CONTROL.
            .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
            .body(out)
    }

    @GetMapping(value = ['/fees', '/fees/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> feesPage(HttpServletRequest req) {
        return spaStaticPage(req, '/fees', 'Fees · SkinBox',
            'What SkinBox charges: sellers pay a flat 2% when an item sells, buyers pay the listed price. Card deposits and withdrawals carry the processing fee of Stripe, shown before you confirm.')
    }

    @GetMapping(value = ['/faq', '/faq/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> faqPage(HttpServletRequest req) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        def base = resolveBaseUrl(req)
        def shell = PublicBaseUrl.rebase(template, base)
        def title = 'FAQ · SkinBox'
        def desc = 'Answers to the most common SkinBox questions — signing in, depositing, buying, selling, withdrawing, and how s&box items differ from CS skins.'
        def url = base + '/faq'

        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = shell
            .replaceFirst(/<title>[^<]*<\/title>/, Q("<title>${escape(title)}</title>"))
            .replaceFirst(/<meta property="og:title"[^>]*>/,       Q("<meta property=\"og:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta property="og:description"[^>]*>/, Q("<meta property=\"og:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta property="og:url"[^>]*>/,         Q("<meta property=\"og:url\" content=\"${escape(url)}\">"))
            .replaceFirst(/<meta property="og:type"[^>]*>/,        Q("<meta property=\"og:type\" content=\"website\">"))
            // Batch 783 — per-FAQ canonical URL.
            .replaceFirst(/<link rel="canonical"[^>]*>/,           Q("<link rel=\"canonical\" href=\"${escape(url)}\">"))
            .replaceFirst(/<meta name="twitter:title"[^>]*>/,      Q("<meta name=\"twitter:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta name="twitter:description"[^>]*>/, Q("<meta name=\"twitter:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta name="description"[^>]*>/,        Q("<meta name=\"description\" content=\"${escape(desc)}\">"))

        // Build FAQPage JSON-LD. Each Q&A becomes a `Question` node with
        // a nested `Answer`. Google needs at least one Q&A but there's
        // no upper bound — we ship all of them.
        def sb = new StringBuilder()
        sb.append('{"@context":"https://schema.org","@type":"FAQPage","mainEntity":[')
        def pairs = faqPairs(steamEscrowService?.escrowEnabled ? true : false)
        pairs.eachWithIndex { pair, i ->
            if (i > 0) sb.append(',')
            sb.append('{"@type":"Question","name":"').append(jsonEscape(pair[0])).append('"')
            sb.append(',"acceptedAnswer":{"@type":"Answer","text":"').append(jsonEscape(pair[1])).append('"}}')
        }
        sb.append(']}')
        out = out.replace('</head>', "  <script type=\"application/ld+json\">${sb}</script>\n</head>")
        out = injectItemSummary(out, pageSummaryHtml('FAQ', desc, SITE_LINKS, pairs))

        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            // Revalidate on every visit, never stored by a shared cache:
            // see CorrelationIdFilter.HTML_CACHE_CONTROL.
            .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
            .body(out)
    }

    /**
     * Same treatment for /loadout/{id} — the Loadout Lab "Copy link" button
     * surfaces this URL on Discord / Twitter / Steam groups, and until now
     * the preview was the generic site card. Private loadouts fall through
     * to the default preview so we never leak the owner's name / value from
     * a protected resource.
     */
    // Digits-only, same reasoning as itemPage / stallPage: `/loadout/abc` is
    // a path with no route, not a loadout that is missing.
    @GetMapping(value = ['/loadout/{id:[0-9]+}', '/loadout/{id:[0-9]+}/'], produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> loadoutPage(@PathVariable String id, HttpServletRequest req) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        Long loadoutId
        try { loadoutId = Long.parseLong(id) }
        catch (NumberFormatException ignored) {
            return notFoundSpaShell(req, 'Loadout not found')
        }
        def loadout = loadoutRepository.findById(loadoutId).orElse(null)
        if (loadout == null || loadout.visibility != 'PUBLIC') {
            // Unknown or PRIVATE → noindex shell, never leak loadout details.
            // PRIVATE loadouts intentionally get the same shell as unknown
            // ones so an attacker can't enumerate private loadout ids by
            // HTTP status difference.
            return notFoundSpaShell(req, 'Loadout not found')
        }
        def base = resolveBaseUrl(req)
        def shell = PublicBaseUrl.rebase(template, base)
        def url = base + '/loadout/' + loadoutId
        def name = escape(loadout.name ?: 'Loadout')
        def ownerName = escape(loadout.ownerName ?: 'a SkinBox user')
        // Price the set at today's floors, as the loadout page does: the
        // stored totalValue keeps each item's price from when it was added,
        // so a share card went on quoting items that have since sold out.
        BigDecimal total = loadout.totalValue
        if (loadoutService != null) {
            try { total = loadoutService.currentTotal(loadoutId) }
            catch (Exception e) { log.debug("OG loadout total failed for ${loadoutId}: ${e.message}") }
        }
        def valueStr = (total != null && total > BigDecimal.ZERO)
            ? '$' + total.setScale(2, BigDecimal.ROUND_HALF_UP).toPlainString()
            : null
        def title = "${name} · SkinBox Loadout"
        def desc = valueStr
            ? "${name} by ${ownerName} — ${valueStr} total value. Pick any slot to shop the listing on SkinBox."
            : "${name} by ${ownerName} — browse this loadout on SkinBox."
        // No slot image pipeline for preview yet; default to the site logo
        // so the embed card still renders on Discord / Twitter.
        def image = base + '/img/share-card.jpg'

        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = shell
            .replaceFirst(/<title>[^<]*<\/title>/, Q("<title>${escape(title)}</title>"))
            .replaceFirst(/<meta property="og:title"[^>]*>/,       Q("<meta property=\"og:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta property="og:description"[^>]*>/, Q("<meta property=\"og:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta property="og:image"[^>]*>/,       Q("<meta property=\"og:image\" content=\"${escape(image)}\">"))
            .replaceFirst(/<meta property="og:url"[^>]*>/,         Q("<meta property=\"og:url\" content=\"${escape(url)}\">"))
            .replaceFirst(/<meta property="og:type"[^>]*>/,        Q("<meta property=\"og:type\" content=\"article\">"))
            // Batch 783 — per-loadout canonical URL.
            .replaceFirst(/<link rel="canonical"[^>]*>/,           Q("<link rel=\"canonical\" href=\"${escape(url)}\">"))
            .replaceFirst(/<meta name="twitter:title"[^>]*>/,      Q("<meta name=\"twitter:title\" content=\"${escape(title)}\">"))
            .replaceFirst(/<meta name="twitter:description"[^>]*>/, Q("<meta name=\"twitter:description\" content=\"${escape(desc)}\">"))
            .replaceFirst(/<meta name="twitter:image"[^>]*>/,       Q("<meta name=\"twitter:image\" content=\"${escape(image)}\">"))
            .replaceFirst(/<meta name="description"[^>]*>/,        Q("<meta name=\"description\" content=\"${escape(desc)}\">"))

        // og:image:alt — screen-reader story for the social-card image,
        // mirroring the item + stall paths. The static template ships no
        // placeholder for it (every other route would render an empty
        // meta), so inject it inline before </head> alongside the JSON-LD.
        def ogLoadoutTags = new StringBuilder()
        ogLoadoutTags.append('  <meta property="og:image:alt" content="').append(escape(name)).append(' loadout on SkinBox">\n')

        // schema.org CreativeWork JSON-LD — gives Google / Bing a
        // structured snapshot of the loadout so loadout URLs can surface
        // as rich results. Kept minimal (same spirit as the Store JSON-LD
        // on /stall): name, URL, image, author, and a brand pointer back
        // to SkinBox. No per-slot ItemList — the slot image pipeline for
        // previews doesn't exist yet, so an ItemList would have no items.
        def jsonLd = loadoutJsonLd(loadout, url, image)
        out = out.replace('</head>',
            "${ogLoadoutTags}  <script type=\"application/ld+json\">${jsonLd}</script>\n</head>")
        List<List<String>> links = []
        if (loadoutService != null) {
            try {
                links = (loadoutService.getWithSlots(loadoutId)?.slots ?: []).findAll { it.itemId != null }
                    .collect { ['/item/' + it.itemId, (it.itemName ?: 'Item') as String] }
            } catch (Exception e) { log.debug("OG loadout items failed for ${loadoutId}: ${e.message}") }
        }
        out = injectItemSummary(out, pageSummaryHtml(name, desc, links + [['/loadout', 'Loadout Lab'], ['/market', 'Marketplace']]))

        ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            // Revalidate on every visit, never stored by a shared cache:
            // see CorrelationIdFilter.HTML_CACHE_CONTROL.
            .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
            .body(out)
    }

    /**
     * Build a schema.org CreativeWork JSON-LD string for a loadout.
     * Lives as a private method so the test suite can exercise the
     * edge cases without needing the full loadoutPage round-trip.
     */
    private static String loadoutJsonLd(com.sboxmarket.model.Loadout loadout, String url, String image) {
        def sb = new StringBuilder()
        sb.append('{"@context":"https://schema.org","@type":"CreativeWork"')
        sb.append(',"name":"').append(jsonEscape(loadout.name ?: 'Loadout')).append('"')
        sb.append(',"url":"').append(jsonEscape(url)).append('"')
        sb.append(',"image":"').append(jsonEscape(image)).append('"')
        if (loadout.ownerName) {
            sb.append(',"author":{"@type":"Person","name":"').append(jsonEscape(loadout.ownerName)).append('"}')
        }
        sb.append(',"brand":{"@type":"Brand","name":"SkinBox"}')
        sb.append('}')
        sb.toString()
    }

    /**
     * Batch 808 — rewrite the shell template to emit `noindex, nofollow`
     * on authenticated / personal routes. robots.txt already disallows
     * these paths, but defense-in-depth says the shipped HTML should
     * also carry a proper meta directive so a misbehaving crawler
     * (ignoring robots.txt) still doesn't index the empty shell. The
     * shell is personalised client-side by the SPA, so indexing any of
     * these URLs would capture a signed-out empty-state anyway.
     *
     * Covered routes: /profile, /wallet, /cart, /sell, /me/stall,
     * /offers, /buy-orders, /notifications, /watchlist, /support,
     * /settings, /admin, /csr. Also /loadout list view (but NOT the
     * individual /loadout/{id} which has its own indexable OG page).
     */
    @GetMapping(value = ['/profile', '/profile/',
                         '/wallet', '/wallet/',
                         '/cart', '/cart/',
                         '/sell', '/sell/',
                         '/me/stall', '/me/stall/',
                         '/offers', '/offers/',
                         '/buy-orders', '/buy-orders/',
                         '/notifications', '/notifications/',
                         '/watchlist', '/watchlist/',
                         '/support', '/support/',
                         '/settings', '/settings/',
                         '/admin', '/admin/',
                         '/csr', '/csr/',
                         // The tabbed private pages (router.js / WebConfig
                         // SPA_ROUTES) were served the plain shell, i.e.
                         // `index, follow` with the home canonical, so
                         // /wallet/history or /profile/trades was indexable
                         // while /wallet and /profile were not.
                         '/profile/{tab:personal|listings|transactions|buyorders|autobids|trades|offers|reviews|support|developers}',
                         '/profile/{tab:personal|listings|transactions|buyorders|autobids|trades|offers|reviews|support|developers}/',
                         '/wallet/{tab:deposit|withdraw|history}', '/wallet/{tab:deposit|withdraw|history}/',
                         '/watchlist/{tab:all|drops}', '/watchlist/{tab:all|drops}/',
                         '/offers/{tab:incoming|outgoing}', '/offers/{tab:incoming|outgoing}/',
                         '/me/stall/{tab:active|sold|analytics}', '/me/stall/{tab:active|sold|analytics}/'],
                produces = MediaType.TEXT_HTML_VALUE)
    ResponseEntity<String> privateShell(HttpServletRequest req) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = PublicBaseUrl.rebase(template, resolveBaseUrl(req))
            .replaceFirst(/<meta name="robots"[^>]*>/,
                          Q('<meta name="robots" content="noindex, nofollow">'))
            // A page kept out of search must not also call itself the home page.
            .replaceFirst(/\s*<link rel="canonical" href[^>]*>/, '')
        // Not the cart, which app.js draws itself, nor the staff panels.
        if (!(req.requestURI ==~ '/(cart|admin|csr)/?')) out = injectPageCode(out, accountCodeLinks)
        return ResponseEntity.ok()
            .contentType(MediaType.TEXT_HTML)
            .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
            .body(out)
    }

    /**
     * Serve the SPA shell for a missing entity URL with a 200 status and
     * a `noindex, nofollow` robots meta. The SPA's client-side 404 panel
     * still renders the branded "stall/loadout/item not found" empty
     * state. Why 200 instead of 404: the browser console logs every
     * document-level non-2xx as "Failed to load resource", which read
     * as a real bug to anyone tailing the console on a routine dead-link
     * landing. SEO impact is preserved because `robots="noindex"` is a
     * sufficient de-indexing signal for crawlers; we no longer need the
     * 404 status as a secondary signal. Cache-Control is no-cache so a
     * later sync that resurrects the entity isn't masked by a stale 404
     * preview in the CDN.
     */
    private ResponseEntity<String> notFoundSpaShell(HttpServletRequest req, String what) {
        refreshTemplate()
        if (template == null) return ResponseEntity.status(404).body('')
        def gone = 'It was removed or the link is wrong. See what is for sale on SkinBox.'
        def Q = java.util.regex.Matcher.&quoteReplacement
        def out = PublicBaseUrl.rebase(template, resolveBaseUrl(req))
            .replaceFirst(/<meta name="robots"[^>]*>/,
                          Q('<meta name="robots" content="noindex, nofollow">'))
            // A page kept out of search must not also call itself the home page.
            .replaceFirst(/\s*<link rel="canonical" href[^>]*>/, '')
            // Nor be named, described or addressed as it.
            .replaceFirst(/\s*<meta property="og:url"[^>]*>/, '')
            .replaceFirst(/<title>[^<]*<\/title>/, Q("<title>${what} · SkinBox</title>"))
            .replaceFirst(/<meta name="description"[^>]*>/, Q("<meta name=\"description\" content=\"${gone}\">"))
            // A dead link pasted in a chat previewed as the front page.
            .replaceFirst(/<meta property="og:title"[^>]*>/, Q("<meta property=\"og:title\" content=\"${what} · SkinBox\">"))
            .replaceFirst(/<meta property="og:description"[^>]*>/, Q("<meta property=\"og:description\" content=\"${gone}\">"))
            .replaceFirst(/<meta name="twitter:title"[^>]*>/, Q("<meta name=\"twitter:title\" content=\"${what} · SkinBox\">"))
            .replaceFirst(/<meta name="twitter:description"[^>]*>/, Q("<meta name=\"twitter:description\" content=\"${gone}\">"))
        out = injectItemSummary(out, pageSummaryHtml(what, gone, SITE_LINKS))
        return ResponseEntity.ok()
                .contentType(MediaType.TEXT_HTML)
                .header('Cache-Control', CorrelationIdFilter.HTML_CACHE_CONTROL)
                .body(out)
    }

    /**
     * Escape HTML-meaningful characters for use inside an attribute
     * value. Regex also drops control chars so a crafted item name with
     * null bytes can't break the template. Null-safe.
     */
    private static String escape(String s) {
        if (s == null) return ''
        // Escape & ONLY when it isn't already part of a valid HTML entity.
        // Item names can round-trip through storage carrying existing
        // entities ("Mob Boss Waistcoat &amp; Shirt"); re-escaping
        // doubles them ("&amp;amp;"). The negative lookahead matches
        // the common numeric/named entity shapes.
        s.replaceAll(/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/, '&amp;')
         .replace('<', '&lt;')
         .replace('>', '&gt;')
         .replace('"', '&quot;')
         .replace("'", '&#39;')
         .replaceAll(/[\x00-\x1f]/, '')
    }
}

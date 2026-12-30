package com.sboxmarket

import com.sboxmarket.controller.OpenGraphController
import com.sboxmarket.model.Item
import com.sboxmarket.model.Loadout
import com.sboxmarket.model.SteamUser
import com.sboxmarket.repository.ItemRepository
import com.sboxmarket.repository.LoadoutRepository
import com.sboxmarket.repository.SteamUserRepository
import spock.lang.Specification
import spock.lang.Subject

/**
 * Unit-level coverage for the OG-tag injector. Exercises the happy path
 * (real item/user → rewritten tags), the fallback paths (unknown id,
 * unparseable id), and the escape() corner cases that have bit us
 * before (item prices containing `$`, names with HTML entities).
 */
class OpenGraphControllerSpec extends Specification {

    ItemRepository       itemRepository       = Mock()
    SteamUserRepository  steamUserRepository  = Mock()
    LoadoutRepository    loadoutRepository    = Mock()

    @Subject
    OpenGraphController controller = new OpenGraphController(
        itemRepository:      itemRepository,
        steamUserRepository: steamUserRepository,
        loadoutRepository:   loadoutRepository,
        publicUrl:           'https://skinbox.test'
    )

    /** Minimal valid SPA template — matches the shape the real
     *  index.html has, which is all the regex replacer cares about.
     *  Includes a `<meta name="robots">` so notFoundSpaShell() can flip
     *  it to `noindex, nofollow` (batch 968). */
    private static final String TEMPLATE = '''<!DOCTYPE html>
<html>
<head>
  <title>SkinBox — s&box Skin Marketplace</title>
  <meta name="description" content="Generic marketplace tagline">
  <meta name="robots" content="index, follow">
  <meta property="og:title" content="SkinBox">
  <meta property="og:description" content="Generic marketplace tagline">
  <meta property="og:image" content="https://skinbox.test/img/favicon-512.png">
  <meta property="og:url" content="https://skinbox.test">
  <meta property="og:type" content="website">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="SkinBox">
</head>
<body></body>
</html>'''

    def setup() {
        // Inject the template directly — PostConstruct's classpath read
        // isn't available in a pure unit test. Template load is mocked.
        // PIN it: the per-handler refreshTemplate() (added so a `?v=` bump
        // reaches every route without a restart) reads the real
        // static/index.html off the test classpath and would otherwise
        // clobber this fixture with the live marketing title.
        controller.template = TEMPLATE
        controller.templatePinned = true
    }

    /**
     * Default request fixture matching the publicUrl host so the
     * existing assertions ("og:url contains https://skinbox.test/...")
     * keep working after the controller switched to deriving the base
     * from the request rather than the env var.
     */
    private org.springframework.mock.web.MockHttpServletRequest req() {
        def r = new org.springframework.mock.web.MockHttpServletRequest('GET', '/item/1')
        r.scheme = 'https'
        r.serverName = 'skinbox.test'
        r.addHeader('Host', 'skinbox.test')
        return r
    }

    // ── /item/{id} ───────────────────────────────────────────────

    def "itemPage rewrites OG tags with the item's name + floor price"() {
        given:
        def item = new Item(id: 7L, name: 'Wizard Hat', lowestPrice: new BigDecimal('4.98'),
            imageUrl: 'https://example.com/wizard.png')
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def response = controller.itemPage('7', req())
        def body = response.body as String

        then:
        response.statusCode.value() == 200
        body.contains('<title>Wizard Hat · $4.98 · SkinBox</title>')
        body.contains('og:title" content="Wizard Hat · $4.98 · SkinBox"')
        body.contains('og:url" content="https://skinbox.test/item/7"')
        body.contains('og:type" content="product"')
        body.contains('twitter:title" content="Wizard Hat · $4.98 · SkinBox"')
        body.contains('og:image" content="https://example.com/wizard.png"')
    }

    def "itemPage shows 'Out of stock' when the item has no floor price"() {
        given:
        def item = new Item(id: 7L, name: 'Wizard Hat', lowestPrice: null, imageUrl: null)
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        body.contains('Out of stock')
        body.contains('og:image" content="https://skinbox.test/img/favicon-512.png"')
        body.contains('name="description" content="Wizard Hat — out of stock on SkinBox right now. ')
        !body.contains('floor price Out of stock')
    }

    def "itemPage returns 200 noindex shell when item id is unknown (batch 968)"() {
        given:
        itemRepository.findById(999L) >> Optional.empty()

        when:
        def resp = controller.itemPage('999', req())

        then:
        // Batch 968 — 200 + noindex/nofollow shell. Browser console no
        // longer logs a document-level 404 for routine dead links;
        // crawlers honour the robots meta and drop the URL anyway.
        resp.statusCodeValue == 200
        def body = resp.body as String
        body.contains('<meta name="robots" content="noindex, nofollow">')
        // Named as missing, like the page: no item's own details.
        body.contains('og:title" content="Item not found · SkinBox"')
    }

    def "itemPage returns 200 noindex shell when id is not numeric (batch 968)"() {
        when:
        def resp = controller.itemPage('not-a-number', req())

        then:
        // No repo call — the NumberFormatException short-circuits.
        0 * itemRepository.findById(_)
        resp.statusCodeValue == 200
        def body = resp.body as String
        body.contains('<meta name="robots" content="noindex, nofollow">')
        body.contains('og:title" content="Item not found · SkinBox"')
    }

    // ── JSON-LD Product schema injection ────────────────────────

    def "itemPage injects schema.org Product JSON-LD with price + availability for in-stock items"() {
        given:
        def item = new Item(id: 7L, name: 'Wizard Hat', category: 'Hats',
            lowestPrice: new BigDecimal('4.98'), imageUrl: 'https://example.com/wizard.png')
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        body.contains('<script type="application/ld+json">')
        body.contains('"@context":"https://schema.org"')
        body.contains('"@type":"Product"')
        body.contains('"name":"Wizard Hat"')
        body.contains('"category":"Hats"')
        body.contains('"price":"4.98"')
        body.contains('"priceCurrency":"USD"')
        body.contains('"availability":"https://schema.org/InStock"')
        // Injected INSIDE the head, not after.
        body.indexOf('application/ld+json') < body.indexOf('</head>')
    }

    def "itemPage marks OutOfStock availability and omits price for items without a floor"() {
        given:
        def item = new Item(id: 7L, name: 'Rare Hat', lowestPrice: null, imageUrl: null)
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        body.contains('"availability":"https://schema.org/OutOfStock"')
        !body.contains('"price":')
    }

    // ── og:price + og:availability + og:image:alt injection ────

    def "itemPage injects og:price:amount + og:price:currency + og:availability for in-stock items"() {
        given:
        // Facebook's Open Graph Product spec recommends both og:price:* and
        // product:price:* tags. Pinterest reads product:price:*; Discord +
        // Slack key off og:price:*. Without these, share previews showed
        // a title + image but no price chip — buyers had to click through
        // to know the floor.
        def item = new Item(id: 7L, name: 'Wizard Hat', lowestPrice: new BigDecimal('4.98'),
            imageUrl: 'https://example.com/wizard.png')
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        body.contains('<meta property="og:price:amount" content="4.98">')
        body.contains('<meta property="og:price:currency" content="USD">')
        body.contains('<meta property="product:price:amount" content="4.98">')
        body.contains('<meta property="product:price:currency" content="USD">')
        body.contains('<meta property="og:availability" content="instock">')
        body.contains('<meta property="og:image:alt" content="Wizard Hat on SkinBox">')
    }

    def "itemPage drops og:price tags but keeps og:availability=oos for out-of-stock items"() {
        given:
        def item = new Item(id: 7L, name: 'Rare Hat', lowestPrice: null, imageUrl: null)
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        // No price tags when there's nothing to quote — leaving them at
        // "0.00" would mislead crawlers into showing a free-item card.
        !body.contains('og:price:amount')
        !body.contains('og:price:currency')
        body.contains('<meta property="og:availability" content="oos">')
    }

    // ── Production-host scheme upgrade ──────────────────────────

    def "resolveBaseUrl forces https when host is the production domain even if X-Forwarded-Proto is http"() {
        given:
        // Reproduces the bug: nginx hop overwrites X-Forwarded-Proto with
        // its own $scheme (`http`) because cloudflared → nginx is plain.
        // Production share previews leaked `http://skinbox.market/...`
        // even though the actual user TLS is enforced upstream.
        def r = new org.springframework.mock.web.MockHttpServletRequest('GET', '/item/3')
        r.addHeader('Host', 'skinbox.market')
        r.addHeader('X-Forwarded-Proto', 'http')
        r.scheme = 'http'

        when:
        def base = controller.resolveBaseUrl(r)

        then:
        base == 'https://skinbox.market'
    }

    def "resolveBaseUrl preserves http for local dev hosts"() {
        given:
        def r = new org.springframework.mock.web.MockHttpServletRequest('GET', '/item/3')
        r.addHeader('Host', 'localhost:8082')
        r.scheme = 'http'

        when:
        def base = controller.resolveBaseUrl(r)

        then:
        base == 'http://localhost:8082'
    }

    def "resolveBaseUrl rejects malformed X-Forwarded-Host (host-injection guard) and falls back to publicUrl"() {
        // Mirror of SitemapHostInjectionSpec for the OG surface. An
        // attacker who sets X-Forwarded-Host to a non-bare-hostname
        // value would (pre-fix) get that value spliced into og:url +
        // canonical via `${proto}://${host}`. The page-content
        // `escape()` neuters XML breakouts, but a plain `phishing.com`
        // hostname survives escape() and lands in the URL verbatim —
        // Google honours the canonical it sees, and the attacker's
        // domain gets credited as the source-of-truth for SkinBox
        // pages. Strict allowlist regex falls back to publicUrl when
        // the inbound Host fails the bare-hostname shape.
        given:
        controller.publicUrl = 'https://skinbox.market'
        def r = new org.springframework.mock.web.MockHttpServletRequest('GET', '/item/3')
        r.addHeader('X-Forwarded-Host', badHost)
        r.addHeader('X-Forwarded-Proto', 'https')
        r.scheme = 'http'

        when:
        def base = controller.resolveBaseUrl(r)

        then: 'no part of the hostile header survives — base resolves to the trusted publicUrl'
        base == 'https://skinbox.market'
        !base.contains('<')
        !base.contains('>')
        !base.contains('phishing')
        !base.contains('javascript')

        where:
        badHost << [
            'a.com</loc><loc>https://phishing.com',
            'phishing.com#@skinbox.market',
            'evil.com">attacker',
            'javascript:alert(1)',
            'skinbox.market/extra/path',
            'skinbox.market?evil=1',
            '<script>alert(1)</script>',
            'a.com\r\nX-Injected: 1',
            '  skinbox.market'
        ]
    }

    def "resolveBaseUrl rejects X-Forwarded-Proto values that aren't http or https"() {
        given:
        controller.publicUrl = 'https://skinbox.market'
        def r = new org.springframework.mock.web.MockHttpServletRequest('GET', '/item/3')
        r.addHeader('Host', 'localhost:8082')
        // Attacker-controlled. Pre-fix this would land verbatim as the
        // scheme half of `${proto}://${host}/`.
        r.addHeader('X-Forwarded-Proto', 'javascript')
        r.scheme = 'http'

        when:
        def base = controller.resolveBaseUrl(r)

        then: 'invalid proto is nulled — the proto+host branch skips → publicUrl fallback'
        // Per resolveBaseUrl: the falsy-coalesce picks up X-Forwarded-
        // Proto = 'javascript', validation nulls it, the proto+host
        // branch is skipped (proto is null), and we drop to the
        // publicUrl fallback. The important assertion is that
        // `javascript` never lands in the base URL.
        base == 'https://skinbox.market'
        !base.contains('javascript')
    }

    def "JSON-LD escapes HTML-breaking characters in item names so </script> can't be smuggled in"() {
        given:
        // Adversarial item name that would otherwise close the <script>
        // block and inject arbitrary HTML via DOM.innerHTML-ish parsing.
        def item = new Item(id: 7L, name: '</script><img src=x>', imageUrl: null,
            lowestPrice: new BigDecimal('1.00'))
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        // Extract just the payload INSIDE the <script>…</script> block
        // (the closing </script> tag is supposed to exist — we're checking
        // that no *extra* </script> appears inside the JSON payload,
        // which would let an adversarial item name break out of the
        // <script> context and inject HTML).
        def startTag = '<script type="application/ld+json">'
        def ldStart = body.indexOf(startTag) + startTag.length()
        def ldEnd   = body.indexOf('</script>', ldStart)
        def ld      = body.substring(ldStart, ldEnd)
        !ld.contains('</script>')
        !ld.contains('<img')
        // The characters survive as unicode-escaped forms.
        ld.contains('\\u003c')
    }

    // ── What a stranger's link preview says ──────────────────────

    def "an item preview names the game, and calls an auction's price a bid"() {
        given:
        def listings = Mock(com.sboxmarket.repository.ListingRepository)
        controller.listingRepository = listings
        itemRepository.findById(7L) >> Optional.of(new Item(id: 7L, name: 'Wizard Hat', category: 'Hats', lowestPrice: 4.00G))
        listings.buyNowFloorsForItems([7L]) >> floors

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        body.contains('og:description" content="Wizard Hat — ' + line)
        body.contains('"brand":{"@type":"Brand","name":"s&box"}')

        where:
        floors                           | line
        [[7L, 4.00G] as Object[]]        | 's&amp;box skin from $4.00 on SkinBox. Your payment is held'
        []                               | 's&amp;box skin up for auction on SkinBox, bidding at $4.00. Your payment is held'
    }

    def "a preview never says from at a bid below the cheapest Buy Now copy"() {
        given: "the live stock query can't answer; the item's stored price is an auction's bid"
        def listings = Mock(com.sboxmarket.repository.ListingRepository)
        controller.listingRepository = listings
        itemRepository.findById(7L) >> Optional.of(new Item(id: 7L, name: 'Wizard Hat', category: 'Hats', lowestPrice: 4.00G))
        listings.liveStockForItem(7L) >> { throw new RuntimeException('db') }
        listings.buyNowFloorsForItems([7L]) >> [[7L, 9.00G] as Object[]]

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        body.contains('from $9.00 on SkinBox')
        !body.contains('$4.00')
    }

    def "a page kept out of search does not also claim to be the home page"() {
        given:
        controller.template = TEMPLATE.replace('</head>', '  <link rel="canonical" href="https://skinbox.market/">\n</head>')
        itemRepository.findById(9L) >> Optional.empty()

        expect:
        !(controller.itemPage('9', req()).body as String).contains('rel="canonical"')
        !(controller.privateShell(req()).body as String).contains('rel="canonical"')
    }

    def "the changelog and status pages name this site's address, and keep the support mailbox"() {
        when:
        def changelog = controller.changelogPage(req()).body as String
        def status = controller.statusPage(req()).body as String

        then:
        changelog.contains('<link rel="canonical" href="https://skinbox.test/changelog.html">')
        changelog.contains('og:image" content="https://skinbox.test/img/share-card.jpg"')
        status.contains('<link rel="canonical" href="https://skinbox.test/status.html">')
        status.contains('mailto:support@skinbox.market')
    }

    // ── /stall/{id} ──────────────────────────────────────────────

    def "stall and market link previews promise no Stripe payouts or Stripe checkout (pass 35)"() {
        given:
        steamUserRepository.findById(42L) >> Optional.of(new SteamUser(id: 42L, displayName: 'AliceBob', steamId64: '76561001'))

        when:
        def stall = controller.stallPage('42', req()).body as String
        def market = controller.marketPage(req()).body as String

        then:
        stall.contains("See the s&amp;box skins AliceBob is selling on SkinBox. Your payment is held until the item is yours.")
        !stall.contains('Stripe payouts')
        market.contains('Your payment is held until the item is yours.')
        !market.contains('Stripe checkout')
    }

    def "an anonymous shop's stall page names none of its listings, and does not say whether it has any"() {
        given:
        steamUserRepository.findById(42L) >> Optional.of(new SteamUser(id: 42L, displayName: 'AliceBob'))
        controller.listingRepository = Mock(com.sboxmarket.repository.ListingRepository)
        controller.anonymousShopService = Mock(com.sboxmarket.service.AnonymousShopService) { isAnonymous(42L) >> true }

        when:
        def body = controller.stallPage('42', req()).body as String

        then:
        0 * controller.listingRepository._
        !body.contains('/item/')
        !body.contains('nothing for sale')
        !body.contains('is selling')
        body.contains('profile and reviews on SkinBox')
    }

    def "stallPage rewrites OG tags with the seller's display name + avatar"() {
        given:
        def user = new SteamUser(id: 42L, displayName: 'AliceBob',
            avatarUrl: 'https://steamcdn.example/ab.jpg', steamId64: '76561001')
        steamUserRepository.findById(42L) >> Optional.of(user)

        when:
        def body = controller.stallPage('42', req()).body as String

        then:
        body.contains('<title>AliceBob&#39;s Stall · SkinBox</title>')
        body.contains('og:title" content="AliceBob&#39;s Stall · SkinBox"')
        body.contains('og:url" content="https://skinbox.test/stall/42"')
        body.contains('og:type" content="profile"')
        body.contains('og:image" content="https://steamcdn.example/ab.jpg"')
        // A square avatar must not be cropped into the home page's wide banner.
        body.contains('twitter:card" content="summary"')
    }

    def "stallPage describes the stall as a player's page, not a business with an address"() {
        given:
        def user = new SteamUser(id: 42L, displayName: 'AliceBob',
            avatarUrl: 'https://steamcdn.example/ab.jpg', steamId64: '76561001')
        steamUserRepository.findById(42L) >> Optional.of(user)

        when:
        def body = controller.stallPage('42', req()).body as String

        then:
        body.contains('"@type":"ProfilePage"')
        body.contains('"mainEntity":{"@type":"Person","name":"AliceBob"')
        !body.contains('"@type":"Store"')
        body.contains('"name":"AliceBob\'s Stall"')
        body.contains('"url":"https://skinbox.test/stall/42"')
        body.contains('"image":"https://steamcdn.example/ab.jpg"')
    }

    def "stallPage returns 200 noindex shell for a banned seller — parity with SitemapController's banned-seller exclusion"() {
        given:
        // A banned seller's stall renders only a "suspended" banner; the
        // sitemap already drops banned sellers, so the page itself must
        // also be noindex — and must not emit a Store JSON-LD / canonical
        // for an effectively empty page.
        def user = new SteamUser(id: 42L, displayName: 'BadActor',
            avatarUrl: 'https://steamcdn.example/ba.jpg', steamId64: '76561002', banned: true)
        steamUserRepository.findById(42L) >> Optional.of(user)

        when:
        def resp = controller.stallPage('42', req())
        def body = resp.body as String

        then:
        resp.statusCodeValue == 200
        body.contains('<meta name="robots" content="noindex, nofollow">')
        // The same words as an unknown stall: nothing of this seller's.
        body.contains('og:title" content="Stall not found · SkinBox"')
        !body.contains('"@type":"Store"')
        // The banned seller's display name must not be promoted into OG tags.
        !body.contains('BadActor')
    }

    def "stallPage returns 200 noindex shell when user is unknown (batch 968)"() {
        given:
        steamUserRepository.findById(999L) >> Optional.empty()

        when:
        def resp = controller.stallPage('999', req())

        then:
        resp.statusCodeValue == 200
        def body = resp.body as String
        body.contains('<meta name="robots" content="noindex, nofollow">')
        body.contains('og:title" content="Stall not found · SkinBox"')
    }

    def "stallPage returns 200 noindex shell for non-numeric id (batch 968)"() {
        when:
        def resp = controller.stallPage('notanumber', req())

        then:
        0 * steamUserRepository.findById(_)
        resp.statusCodeValue == 200
        def body = resp.body as String
        body.contains('<meta name="robots" content="noindex, nofollow">')
    }

    def "loadoutPage returns 200 noindex shell when id is unknown OR loadout is PRIVATE (batch 968)"() {
        given:
        loadoutRepository.findById(100L) >> Optional.empty()
        loadoutRepository.findById(101L) >> Optional.of(
            new com.sboxmarket.model.Loadout(id: 101L, name: 'Secret', visibility: 'PRIVATE'))

        when:
        def missingResp = controller.loadoutPage('100', req())
        def privateResp = controller.loadoutPage('101', req())

        then:
        // Enumeration-defence: unknown and PRIVATE both return the same
        // 200 noindex shell so an attacker can't distinguish "id exists
        // but private" from "id doesn't exist" by HTTP status or body.
        missingResp.statusCodeValue == 200
        privateResp.statusCodeValue == 200
        def missingBody = missingResp.body as String
        def privateBody = privateResp.body as String
        missingBody.contains('<meta name="robots" content="noindex, nofollow">')
        privateBody.contains('<meta name="robots" content="noindex, nofollow">')
        // Private loadout name must not leak.
        !privateBody.contains('Secret')
    }

    // ── /faq ─────────────────────────────────────────────────────

    def "faqPage injects FAQPage JSON-LD with all Q&A pairs"() {
        when:
        def body = controller.faqPage(req()).body as String

        then:
        body.contains('<title>FAQ · SkinBox</title>')
        body.contains('"@type":"FAQPage"')
        body.contains('"@type":"Question"')
        body.contains('"@type":"Answer"')
        // Includes the most prominent marketing question as a smoke-test.
        body.contains('What is SkinBox?')
        body.contains('How do I buy something?')
    }

    def "faqPage describes anti-snipe as the server applies it: 30s from the bid, capped at 20 (pass 36)"() {
        when:
        def body = controller.faqPage(req()).body as String

        then:
        body.contains('moves the close to 30 seconds after that bid, up to 20 times per auction')
        !body.contains('extends the auction by 30 seconds')
        !body.contains('extends the close by 30 seconds')
    }

    def "the FAQ search data tells a buyer to press Confirm only when the seller sent the item"() {
        given:
        controller.steamEscrowService = bot == null ? null : Stub(com.sboxmarket.service.SteamEscrowService) { isEscrowEnabled() >> bot }

        when:
        def body = controller.faqPage(req()).body as String

        then:
        body.contains('accept it on Steam, then press Confirm receipt on the trade') == !bot
        body.contains('If the seller sent it, press Confirm receipt on the trade') == (bot == true)
        body.contains('if our bot sent it, the trade completes on its own') == (bot == true)
        body.contains('it sends it back to your Steam with a trade offer') == (bot == true)
        body.contains('or our bot sees its Steam offer accepted') == (bot == true)

        where:
        bot << [null, false, true]
    }

    // ── /loadout/{id} ────────────────────────────────────────────

    def "loadoutPage rewrites OG tags with the loadout's name, owner, and total value"() {
        given:
        def loadout = new Loadout(id: 11L, name: 'Street Runner', ownerName: 'Neo',
            visibility: 'PUBLIC', totalValue: new BigDecimal('123.45'))
        loadoutRepository.findById(11L) >> Optional.of(loadout)

        when:
        def body = controller.loadoutPage('11', req()).body as String

        then:
        body.contains('<title>Street Runner · SkinBox Loadout</title>')
        body.contains('og:title" content="Street Runner · SkinBox Loadout"')
        body.contains('og:url" content="https://skinbox.test/loadout/11"')
        body.contains('og:type" content="article"')
        body.contains('$123.45')
        body.contains('by Neo')
        body.contains('og:image" content="https://skinbox.test/img/share-card.jpg"')
        body.contains('twitter:card" content="summary_large_image"')
    }

    def "the home page's share card is the 1200x630 image its tags promise, under 200 KB"() {
        given:
        def html = getClass().getResource('/static/index.html').getText('UTF-8')
        def bytes = getClass().getResource('/static/img/share-card.jpg').bytes
        def img = javax.imageio.ImageIO.read(new ByteArrayInputStream(bytes))

        expect:
        html.contains('og:image" content="https://skinbox.market/img/share-card.jpg"')
        html.contains("og:image:width\" content=\"${img.width}\"")
        html.contains("og:image:height\" content=\"${img.height}\"")
        [img.width, img.height] == [1200, 630]
        bytes.length < 200_000
    }

    def "loadoutPage injects og:image:alt + CreativeWork JSON-LD for SEO parity with item + stall"() {
        given:
        // Parity gap: /item emits og:image:alt + Product JSON-LD and
        // /stall emits Store JSON-LD, but /loadout shipped neither —
        // so loadout shares had no screen-reader alt and Google had no
        // structured snapshot to surface as a rich result.
        def loadout = new Loadout(id: 11L, name: 'Street Runner', ownerName: 'Neo',
            visibility: 'PUBLIC', totalValue: new BigDecimal('123.45'))
        loadoutRepository.findById(11L) >> Optional.of(loadout)

        when:
        def body = controller.loadoutPage('11', req()).body as String

        then:
        body.contains('<meta property="og:image:alt" content="Street Runner loadout on SkinBox">')
        body.contains('"@type":"CreativeWork"')
        body.contains('"name":"Street Runner"')
        body.contains('"url":"https://skinbox.test/loadout/11"')
        body.contains('"author":{"@type":"Person","name":"Neo"}')
        body.contains('"brand":{"@type":"Brand","name":"SkinBox"}')
        body.contains('<script type="application/ld+json">')
    }

    def "loadoutPage quotes the loadout at today's floors, not the stored add-time total"() {
        given:
        def loadout = new Loadout(id: 12L, name: 'Drifter', ownerName: 'Neo',
            visibility: 'PUBLIC', totalValue: new BigDecimal('535.42'))
        loadoutRepository.findById(12L) >> Optional.of(loadout)
        def svc = Mock(com.sboxmarket.service.LoadoutService)
        svc.currentTotal(12L) >> new BigDecimal('385.5')
        controller.loadoutService = svc

        when:
        def body = controller.loadoutPage('12', req()).body as String

        then:
        body.contains('$385.50 total value')
        !body.contains('535.42')
    }

    def "loadoutPage omits value line when the loadout has zero total"() {
        given:
        def loadout = new Loadout(id: 11L, name: 'Empty Rack', ownerName: 'Alice',
            visibility: 'PUBLIC', totalValue: BigDecimal.ZERO)
        loadoutRepository.findById(11L) >> Optional.of(loadout)

        when:
        def body = controller.loadoutPage('11', req()).body as String

        then:
        !body.contains('$0.00')
        body.contains('by Alice')
    }

    def "loadoutPage never leaks details for a PRIVATE loadout"() {
        given:
        def loadout = new Loadout(id: 11L, name: 'Secret Build', ownerName: 'Neo',
            visibility: 'PRIVATE', totalValue: new BigDecimal('9999.99'))
        loadoutRepository.findById(11L) >> Optional.of(loadout)

        when:
        def resp = controller.loadoutPage('11', req())
        def body = resp.body as String

        then:
        // Returns 200 + noindex shell — none of the private data appears.
        resp.statusCodeValue == 200
        body.contains('<meta name="robots" content="noindex, nofollow">')
        !body.contains('Secret Build')
        !body.contains('9999.99')
        !body.contains('Neo')
    }

    def "loadoutPage returns 200 noindex shell when loadout is unknown (batch 968)"() {
        given:
        loadoutRepository.findById(999L) >> Optional.empty()

        when:
        def resp = controller.loadoutPage('999', req())
        def body = resp.body as String

        then:
        resp.statusCodeValue == 200
        body.contains('<meta name="robots" content="noindex, nofollow">')
        body.contains('og:title" content="Loadout not found · SkinBox"')
    }

    // ── escape() regression cases ────────────────────────────────

    def "item name containing existing HTML entity doesn't double-escape"() {
        given:
        // Real-world source had "Mob Boss Waistcoat &amp; Shirt"
        def item = new Item(id: 7L, name: 'Mob Boss Waistcoat &amp; Shirt',
            lowestPrice: new BigDecimal('4.98'), imageUrl: null)
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        // Single-escaped, not double-escaped ("&amp;amp;" would be the bug).
        body.contains('Mob Boss Waistcoat &amp; Shirt')
        !body.contains('&amp;amp;')
    }

    def 'item price with dollar-sign character does not break the regex replacement (was IndexOutOfBoundsException)'() {
        given:
        def item = new Item(id: 7L, name: 'Luxury Hat',
            lowestPrice: new BigDecimal('4.00'), imageUrl: null)
        itemRepository.findById(7L) >> Optional.of(item)

        when:
        def body = controller.itemPage('7', req()).body as String

        then:
        // Pre-fix this threw "No group 4" because $4.00 in the replacement
        // string was interpreted as a capture-group backreference.
        noExceptionThrown()
        body.contains('$4.00')
    }

    def "Cloudflare X-Forwarded-Host overrides plain Host so social shares get the prod URL (2026-05-01)"() {
        // Same root cause as the SitemapController fix — pre-fix, OG/Twitter
        // tags emitted `og:url" content="http://localhost:8082/item/7"`
        // because APP_PUBLIC_URL was the only signal. Now we honour
        // X-Forwarded-{Proto,Host} from Cloudflare's tunnel hop.
        given:
        def item = new Item(id: 7L, name: 'Wizard Hat', lowestPrice: new BigDecimal('4.98'),
            imageUrl: 'https://example.com/wizard.png')
        itemRepository.findById(7L) >> Optional.of(item)
        def r = new org.springframework.mock.web.MockHttpServletRequest('GET', '/item/7')
        r.scheme = 'http'
        r.addHeader('Host', 'localhost:8082')
        r.addHeader('X-Forwarded-Proto', 'https')
        r.addHeader('X-Forwarded-Host', 'skinbox.market')

        when:
        def body = controller.itemPage('7', r).body as String

        then:
        body.contains('og:url" content="https://skinbox.market/item/7"')
        // Critical regression: must NOT leak localhost into a social share preview
        !body.contains('localhost:8082')
        !body.contains('http://localhost')
    }

    // ── the item's picture, asked for from the page head ────────────

    def "the item page head preloads the same big picture ItemImage draws"() {
        given:
        def raw = 'https://steamcommunity-a.akamaihd.net/economy/image/abc'
        itemRepository.findById(7L) >> Optional.of(new Item(id: 7L, name: 'Hat', lowestPrice: 4.00G, imageUrl: raw + suffix))

        when:
        def html = controller.itemPage('7', req()).body

        then: 'the hero size, with no referrer, named for this item'
        html.contains("""<link rel="preload" as="image" href="${raw}/1024x768${query}" referrerpolicy="no-referrer" data-item-image="7">""")
        html.indexOf('data-item-image') < html.indexOf('</head>')

        where:
        suffix        | query
        ''            | ''
        '/'           | ''
        '/330x192'    | ''
        '/62x62?a=1'  | '?a=1'
    }

    def "a picture on another host is preloaded as it is, and markup in it stays inside the attribute"() {
        expect:
        OpenGraphController.heroImageUrl('https://cdn.example/x.png') == 'https://cdn.example/x.png'
        OpenGraphController.injectPicturePreload('<head></head>', 1L, 'https://cdn.example/x"><script>')
            .contains('href="https://cdn.example/x&quot;&gt;&lt;script&gt;"')
    }

    def "no preload without a usable picture address"() {
        given:
        itemRepository.findById(7L) >> Optional.of(new Item(id: 7L, name: 'Hat', lowestPrice: 4.00G, imageUrl: url))

        expect:
        !controller.itemPage('7', req()).body.contains('data-item-image')

        where:
        url << [null, '', '/img/x.png', 'javascript:alert(1)', 'http://cdn.example/x.png']
    }

    def "the item page opens with its picture in the app's own loading frame, with its name and price, escaped"() {
        given:
        itemRepository.findById(7L) >> Optional.of(new Item(id: 7L, name: 'Odd <b>Hat', lowestPrice: 1077.31G,
            imageUrl: 'https://cdn.example/x"><script>'))
        def js = new File('src/main/resources/static/js/app.js').getText('UTF-8')
        controller.template = new File('src/main/resources/static/index.html').getText('UTF-8')

        when:
        def html = controller.itemPage('7', req()).body
        def root = html.substring(html.indexOf('<div id="root"'), html.indexOf('<noscript', html.indexOf('<div id="root"')))

        then:
        root.startsWith('<div id="root" class="boot-front">')
        root.contains('src="https://cdn.example/x&quot;&gt;&lt;script&gt;"')
        !root.contains('boot-skel-main')
        root.contains('<div class="modal-name">Odd &lt;b&gt;Hat</div>')
        root.contains('<div class="modal-stat-label">Listing price</div><div class="modal-stat-val accent">$1,077.31</div>')
        root.count('<div') == root.count('</div>')

        and: 'the same grey shapes app.js draws, so nothing moves when it takes over'
        js.contains("['tag', 'name', 'price', 'button', 'block', 'block'].map(")
        (root =~ /item-skel-(\w+)/).collect { it[1] } == ['crumb', 'tag', 'button', 'block', 'block']
        js.contains("k === 'name' && name ? h('div', { key: i, className: 'modal-name' }, name)")
    }

    def "the item page asks for its own code from the head, at the addresses app.js uses"() {
        given:
        itemRepository.findById(7L) >> Optional.of(new Item(id: 7L, name: 'Hat', lowestPrice: 4.00G))

        when:
        def html = controller.itemPage('7', req()).body

        then:
        html.contains('<link rel="modulepreload" fetchpriority="low" href="/js/item-modal.js">')
        !html.contains('/modals.js')
        html.count('<link rel="modulepreload" fetchpriority="low"') == OpenGraphController.PAGE_CODE.size()

        and: 'and for the copies on sale and the price history it opens on'
        html.contains('<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/listings/item/7">')
        html.contains('<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/items/7/history">')
    }

    def "fees, sell and the signed-in pages ask for the code they are drawn from in the head"() {
        given:
        def low = '<link rel="modulepreload" fetchpriority="low" href="/js/'
        def shell = { String path -> def r = req(); r.requestURI = path; controller.privateShell(r).body as String }
        def app = new File('src/main/resources/static/js/app.js').getText('UTF-8')
        def address = (app =~ /pagePart\('\.\/(modals\.js\?v=\w+)'\)/).with { it.find(); it.group(1) }

        expect: 'each file once, at the very address the app asks for'
        [controller.feesPage(req()).body as String] .plus(['/sell', '/wallet', '/wallet/history', '/offers', '/profile/trades', '/me/stall/'].collect(shell)).every {
            it.count(low) == OpenGraphController.ACCOUNT_CODE.size() && it.contains(low + address + '">')
        }

        and: 'pages drawn by app.js or by the staff file do not'
        ['/cart', '/admin', '/csr/'].collect(shell).every { it.count(low) == 0 }
        (controller.faqPage(req()).body as String).count(low) == 0
    }

    def "the help page alone asks for the help centre's file from the head"() {
        given:
        def link = '<link rel="modulepreload" href="/js/help-modal.js">'

        expect:
        controller.helpPage(req()).body.contains(link)
        !controller.dbPage(req()).body.contains(link)
    }

    def "the server and the app agree on the big picture's size"() {
        given:
        def js = new File('src/main/resources/static/js/primitives.js').getText('UTF-8')

        expect: 'a different size here would download the picture twice'
        js.contains("variant === 'hero'  ? '1024x768'")
        OpenGraphController.heroImageUrl('https://steamcommunity-a.akamaihd.net/economy/image/abc').endsWith('/1024x768')
    }

    def "home and an unfiltered market ask for their first listings from the page head"() {
        given:
        def link = '<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/listings?sort=price_desc">'
        def filtered = req()
        filtered.queryString = 'category=Hats'

        when:
        def pages = [controller.homePage(req()), controller.marketPage(req())]*.body

        then:
        pages.every { it.count(link) == 1 && it.indexOf(link) < it.indexOf('</head>') }

        and: 'an address with filters wants other listings: the market asks for those, and nothing is fetched for nothing'
        !controller.homePage(filtered).body.contains('as="fetch"')
        !controller.marketPage(filtered).body.contains(link)
        controller.marketPage(filtered).body.count('as="fetch"') == 1
        controller.marketPage(filtered).body.contains('href="/api/listings?sort=price_desc&amp;category=Hats"')
    }

    def "a market link asks early for exactly the listings app.js will read"() {
        given:
        def r = req()
        r.queryString = query

        expect:
        OpenGraphController.marketReadFor(r) == read

        where:
        query                                            | read
        null                                             | '/api/listings?sort=price_desc'
        'utm_source=ad&gclid=1'                          | '/api/listings?sort=price_desc'
        'q=hat&utm_source=ad'                            | '/api/listings?sort=price_desc&search=hat'
        // Names no list of ad parameters had: Instagram's, Facebook's, a newsletter's own.
        'igsh=MzRl&mibextid=wwXI'                        | '/api/listings?sort=price_desc'
        'category=Hats&ref=newsletter&li_fat_id=1'       | '/api/listings?sort=price_desc&category=Hats'
        'q=wizard+hat'                                   | '/api/listings?sort=price_desc&search=wizard+hat'
        'q=wizard%20%20hat&category=hats'                | '/api/listings?sort=price_desc&category=Hats&search=wizard+hat'
        'max=5.50&min=1&type=auction&sort=PRICE_ASC'     | '/api/listings?sort=price_asc&listingType=AUCTION&minPrice=1&maxPrice=5.5'
        'rarity=limited'                                 | '/api/listings?sort=price_desc&rarity=Limited'
        // Not certain to match what the page asks for: ask for nothing.
        'category=Workshop'                              | null
        'max=5,50'                                       | null
        'view=buyorders'                                 | null
        'deals=1'                                        | null
        'q=%3Cscript%3E'                                 | null
        'q=%zz'                                          | null
    }

    def "every filter name the market reads from its address is one the server knows"() {
        given:
        def js = new File('src/main/resources/static/js/app.js').text
        def keys = (js =~ /(?s)const FILTER_KEYS = \[([^\]]*)\]/)[0][1].replaceAll(/['\s]/, '').split(',').toList()

        expect: 'or an address with filters would be taken for the plain page'
        keys.size() > 10
        OpenGraphController.PAGE_PARAMS.containsAll(keys)
    }

    def "the filter lists the server reads a market address with are the page's own"() {
        given:
        def js = new File('src/main/resources/static/js/app.js').text
        def list = { String name -> (js =~ /const ${name}\s*= \[([^\]]*)\]/)[0][1].replaceAll(/['\s]/, '').split(',').toList() - 'All' }

        expect:
        list('ALLOWED_CATEGORIES') == OpenGraphController.MARKET_CATEGORIES
        list('ALLOWED_RARITIES') == OpenGraphController.MARKET_RARITIES
        list('ALLOWED_SORTS') == OpenGraphController.MARKET_SORTS
    }

    def "a category link previews as that category, a made-up one as the market"() {
        given:
        def hats = req()
        hats.queryString = 'category=hats&utm_source=ad'
        def odd = req()
        odd.queryString = 'category=%22%3E%3Cscript%3E'

        when:
        def body = controller.marketPage(hats).body as String
        def plain = controller.marketPage(odd).body as String

        then:
        body.contains('<title>Marketplace: Hats · SkinBox</title>')
        body.contains('og:title" content="Marketplace: Hats · SkinBox"')
        body.contains('og:url" content="https://skinbox.test/market?category=Hats"')
        body.contains('s&amp;box hats for sale on SkinBox')
        plain.contains('<title>Marketplace · SkinBox</title>')
        plain.contains('og:url" content="https://skinbox.test/market"')
        !plain.contains('<script>')
    }

    def "a stall link asks early for the stall it draws"() {
        given:
        steamUserRepository.findById(3L) >> Optional.of(new SteamUser(id: 3L, displayName: 'Ann'))

        expect:
        controller.stallPage('3', req()).body.count('<link rel="preload" as="fetch" crossorigin="anonymous" href="/api/listings/stall/3">') == 1
    }

    def "a stall link names its two cheapest cards' pictures, as the stall opens, and none for a hidden name"() {
        given:
        def cdn = 'https://steamcommunity-a.akamaihd.net/economy/image/'
        steamUserRepository.findById(3L) >> Optional.of(new SteamUser(id: 3L, displayName: 'Ann'))
        def row = { String n, BigDecimal p, String type = 'BUY_NOW', BigDecimal bid = null ->
            new com.sboxmarket.model.Listing(price: p, currentBid: bid, listingType: type, item: new Item(id: 1L, name: n, imageUrl: cdn + n)) }
        controller.listingRepository = Stub(com.sboxmarket.repository.ListingRepository) {
            findActiveVisibleBySellerPaged(3L, _) >> [row('dear', 9.00G), row('bid', 1.00G, 'AUCTION', 20.00G), row('cheap', 2.00G), row('mid', 5.00G)]
        }
        def pictures = { (controller.stallPage('3', req()).body =~ /imagesrcset="[^" ]*image\/(\w+)\//).collect { it[1] } as Set }

        expect:
        pictures() == ['cheap', 'mid'] as Set

        when:
        controller.anonymousShopService = Stub(com.sboxmarket.service.AnonymousShopService) { isAnonymous(3L) >> true }

        then:
        pictures().isEmpty()
    }

    def "a link to a removed item previews as that, not as the front page"() {
        given:
        itemRepository.findById(9L) >> Optional.empty()

        when:
        def body = controller.itemPage('9', req()).body as String

        then:
        body.contains('og:title" content="Item not found · SkinBox"')
        body.contains('og:description" content="It was removed or the link is wrong.')
        body.contains('twitter:title" content="Item not found · SkinBox"')
        !body.contains('og:url')
    }

    def "the front page also asks early for the read its opening pictures come from"() {
        given:
        def link = OpenGraphController.FRONT_PAGE_LINK
        def filtered = req()
        filtered.queryString = 'category=Hats'
        def js = new File('src/main/resources/static/js/app.js').text

        expect: 'the very address app.js reads, or it would be fetched twice'
        js.contains("fetch('/api/listings?sort=price_desc&limit=9&showcase=true')")
        link.contains('href="/api/listings?sort=price_desc&amp;limit=9&amp;showcase=true"')
        controller.homePage(req()).body.count(link) == 1
        !controller.homePage(filtered).body.contains(link)
        !controller.marketPage(req()).body.contains(link)
    }
}

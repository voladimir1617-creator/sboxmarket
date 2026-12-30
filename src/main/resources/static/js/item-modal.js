// The item page (/item/:id). In a file of its own: it used to sit in modals.js, so
// a first visit on an item link waited for the wallet, sell and account pages too.
import { BRAND } from './brand.js';
import { askConfirm, askCopy } from './ask.js';
import {
  h, useState, useEffect, useCallback, useMemo, useRef, fmt, timeAgo, steamPriceNote, discountPct,
  guestGate, toast, focusPastOnUnmount, ReactDOM, approxNote, useCustodyCopy, parseMoneyInput,
  moneyInputError, missingFor, orderMoneyNote, promised, depositFor, depositWhy, depositsClosedText, purchasesPausedText, bidWord, bidTag, itemBidTag,
  keptUnsent, dropUnsent, sendKept, useMoneySettled, serverNow
} from './utils.js';
import {
  ItemImage, Sparkline, SteamMarketLink, MaterialIcon, LineIcon, Money, LoadFailedNote, TradeUrlField, CardPrice, DeliveryBrief, Destination, destinationWord
} from './primitives.js';
import { BidButton, VERIFIED_SELLER_RULE } from './cards.js?v=50';
import { followInternalLink } from './router.js';
import { AuctionBidPanel, AuctionCopies, EscrowLine } from './auction-panel.js';
import { useDialogA11y, closeX, useBackToClose, useReturnFocus, fmtDelay } from './dialog-a11y.js';
import {
  fetchOfferThread, fetchSimilar, fetchItemVelocity, reportListing,
  fetchReportReasons, setTradeUrl, fetchItemsByIds, fetchReviewSummary, fetchRecentSales,
  fetchBuyOrderCountForItem, fetchBuyOrderBook, fetchDeliveryPolicy, fetchSellerTrust, fetchListingById, fetchBidHistory
} from './api.js';

// Where a pause is explained: a disputed deposit on the Wallet page, a claim on its trade.
export const pausedLink = (wallet) => wallet.disputeHoldCount > 0
  ? h('a', { href: '/wallet', className: 'btn btn-sm' }, 'Open Wallet')
  : h('a', { href: '/profile/trades', className: 'btn btn-sm' }, 'Open Trades');
// An accepted offer whose payment failed ends CLOSED. So does a countered one,
// but that one has the seller's counter under it. Lists come newest first, so
// a counter is always in the list its offer is in. The seller is not told why.
export const closedOfferWhy = (offer, rows, isIncoming) => {
  if (offer.status !== 'CLOSED' || offer.author === 'SELLER'
    || (rows || []).some(o => o.author === 'SELLER' && o.parentOfferId === offer.id)) return null;
  return isIncoming ? "You accepted, but the buyer's payment didn't go through, so nothing was sold."
    : "The offer was accepted, but your payment didn't go through, so nothing was bought. Check your free balance, then make a new offer.";
};
// How an offer stands, to its buyer, its seller or (no side) anyone. A counter
// is the seller's: REJECTED means he took it back, DECLINED that the buyer said
// no. A CANCELLED one ended some other way, or before DECLINED was kept.
// `rows` is the list the offer is in: an offer the buyer raised is closed as
// CANCELLED, with the higher one pointing back at it.
const raisedTo = (o, rows) => o.author !== 'SELLER' && o.status === 'CANCELLED'
  && (rows || []).find(x => x.author !== 'SELLER' && x.parentOfferId === o.id);
export const offerStatus = (o, side, rows) => (raisedTo(o, rows) && `Raised to ${fmt(raisedTo(o, rows).amount)}`) || (o.author === 'SELLER' && {
  DECLINED: side === 'buyer' ? 'You declined' : 'Buyer declined',
  REJECTED: side === 'seller' ? 'You withdrew' : 'Seller withdrew',
  CANCELLED: 'Closed' }[o.status]) ||
  { PENDING: 'Pending', ACCEPTED: 'Accepted', REJECTED: 'Rejected', CANCELLED: 'Cancelled',
    EXPIRED: 'Expired', COUNTERED: 'Countered', CLOSED: 'Closed', DECLINED: 'Declined' }[o.status] || o.status;
/** The status filter that offer is under, and its colour. */
export const offerBucket = (o, rows) => (raisedTo(o, rows) && 'CLOSED') || (o.author === 'SELLER' && { REJECTED: 'CANCELLED', CANCELLED: 'CLOSED' }[o.status]) || o.status;
export const fmtUsd = (v) => {
  const n = Math.round((Number(v) || 0) * 100) / 100;
  return (n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export function DeliveryExpectation({ sellerUserId, days, confirmDays, compact, auction }) {
  const custody = useCustodyCopy();
  // THREE states, not two. `null` is the platform's own inventory — a real
  // answer. `undefined` means we never resolved the listing row, and
  // collapsing that into the platform branch would print "Delivered
  // in-platform. There is no seller to wait on" about a purchase that may
  // well be waiting on a person. That is this codebase's whole defect family
  // in one line of copy, on the money path, so it gets its own branch.
  const unknown = sellerUserId === undefined;
  const fromSeller = !unknown && sellerUserId != null;
  if (unknown) {
    return h('div', {
      className: 'delivery-expectation' + (compact ? ' compact' : ''),
      'data-testid': 'delivery-expectation-unknown',
      'data-delivery-deadline': 'unknown'
    },
      h(MaterialIcon, { name: 'help', size: 20 }),
      h('span', null,
        h('strong', null, 'We could not confirm how this one is delivered. '),
        'Treat it as a seller listing: your wallet is charged straight away and the item may have to be sent to you by hand. ',
        'Reload the page before buying if you want the exact answer.')
    );
  }
  return h('div', {
    className: 'delivery-expectation' + (compact ? ' compact' : ''),
    'data-testid': fromSeller ? 'delivery-expectation-seller' : 'delivery-expectation-platform',
    'data-delivery-deadline': fromSeller ? (days == null ? 'unknown' : String(days)) : 'n/a'
  },
    h(MaterialIcon, { name: fromSeller ? 'schedule' : 'bolt', size: 20 }),
    // The dialog that takes the money says it short.
    fromSeller && compact ? h(DeliveryBrief, { days, confirmDays, offerFrom: custody.offerFrom })
    : fromSeller
      ? h('span', null,
          h('strong', null, destinationWord(sellerUserId), '. '),
          // A bid takes nothing from the wallet: only the winner pays, at the close.
          `Delivery is not instant: ${auction ? 'if you win, your wallet is charged when the auction ends' : 'your wallet is charged straight away'} and the item comes to you as a Steam trade offer${custody.offerFrom}. `,
          'Your money stays in escrow until the item is yours',
          days == null
            // We could not read the policy. Say what always holds and stop —
            // a deadline invented here would be a promise the server has not
            // made.
            ? h('span', null, ', and if it is never sent the purchase cancels itself and you are refunded in full.')
            : h('span', null, ', and if it has not been sent within ',
                h('strong', null, days, days === 1 ? ' day' : ' days'),
                ' the purchase cancels itself and you are refunded in full.')
        )
      : h('span', null,
          h('strong', null, destinationWord(null), '. '),
          `${BRAND.name} holds this item itself, so there is no seller to wait on and no Steam trade offer to accept. You can sell it again here, but it can't be moved to your Steam inventory.`)
  );
}

/** The trade policy: `{ sellerResponseDays, buyerConfirmDays }`, or null
 *  until it lands and forever if the lookup fails: a missing figure is left
 *  out of the copy, never guessed. */
export function useTradePolicy() {
  const [policy, setPolicy] = useState(null);
  useEffect(() => {
    let alive = true;
    fetchDeliveryPolicy()
      .then(p => { if (alive && p) setPolicy(p); })
      .catch(() => { /* stays null */ });
    return () => { alive = false; };
  }, []);
  return policy;
}

// ── Item detail ──────────────────────────────────────────────────
/** "3h" / "25m" / "2d" — a median delay, rounded the way a person says it. */
// Price-history rows from the last `days` calendar days (rows are oldest
// first). With `withAnchor`, the last row before the window is kept in
// front so a chart line and a "change since" both start from the price
// that was in force at the cutoff. Rows without recordedAt fall back to
// the old one-row-per-day count.
function historyWithinDays(rows, days, withAnchor) {
  if (!Array.isArray(rows) || rows.length === 0) return [];
  if (!rows.every(r => Number.isFinite(r?.recordedAt))) return rows.slice(-days);
  const cutoff = Date.now() - days * 86_400_000;
  const idx = rows.findIndex(r => r.recordedAt >= cutoff);
  if (idx === -1) return withAnchor ? rows.slice(-1) : [];
  return rows.slice(withAnchor && idx > 0 ? idx - 1 : idx);
}

/** The rows a range draws. The last price from before the range only stands in
 *  when the range has a single day of its own: it can be months older. */
function historyForChart(rows, days) {
  const own = historyWithinDays(rows, days, false);
  return own.length >= 2 ? own : historyWithinDays(rows, days, true);
}

// Chart range buttons (7D / 1M / 3M / 1Y / ALL). A range is worth offering
// only when the history spans longer than the range below it (`needs` days)
// and its window holds at least two points to draw. History gets a row only
// on days something happened, so this goes by recordedAt, not row count: a
// quiet item with 5 rows over 120 days has a real 3M view, not "need 8 days".
const CHART_RANGES = [
  { id: '7D',   label: '7D',  days: 7,    needs: 0  },
  { id: '30D',  label: '1M',  days: 30,   needs: 7  },
  { id: '90D',  label: '3M',  days: 90,   needs: 30 },
  { id: '365D', label: '1Y',  days: 365,  needs: 90 },
  { id: 'ALL',  label: 'ALL', days: null, needs: 0  }
];
// Distinct sellers among listings. Listing rows carry `sellerUserId`; a null
// one is a house listing and counts as one seller.
function sellerCount(listings) {
  return new Set((listings || []).map(l => l.sellerUserId ?? 'house')).size;
}
function historySpanDays(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return 0;
  const first = rows[0]?.recordedAt;
  if (!Number.isFinite(first)) return rows.length;
  return (Date.now() - first) / 86_400_000;
}
function chartRangeUsable(rows, range) {
  if (range.id === 'ALL') return true;
  // No sales yet: no range draws anything, so only ALL is offered.
  if (!Array.isArray(rows) || rows.length === 0) return false;
  if (range.needs > 0 && historySpanDays(rows) <= range.needs) return false;
  return historyWithinDays(rows, range.days, true).length >= 2;
}


/**
 * "Sold by": the seller of the listing the Buy button targets, with their
 * trade record. csfloat shows who you are buying from, how fast they send and
 * what share of their trades completed right beside the price; here the item
 * page named nobody, so a buyer about to send money to a stranger had to leave
 * the page to find out whether that stranger delivers.
 *
 * `trust` is the /api/sellers/trust map: `undefined` while it loads, `null`
 * when the lookup FAILED (said plainly, never shown as a clean record), and a
 * map in which a missing seller has no public record. Nothing here is
 * computed on the client; see SellerTrustService for how each figure counts.
 * House listings (no seller) render nothing: DeliveryExpectation above already
 * says the platform delivers them.
 */
export function SellerTrustCard({ listing, trust, avatarUrl, verified, days }) {
  if (!listing || listing.sellerUserId == null) return null;
  // Anonymous shop (sellerUserId 0, sellerAnonymous): no public record to show.
  if (listing.sellerAnonymous) return null;
  const id = listing.sellerUserId;
  const rec = trust ? trust[id] : undefined;
  // A Steam name of only filler characters (U+3164) drew "Sold by" over nothing.
  const name = shownName(listing.sellerName, 'Seller');
  const PRESENCE_WINDOW_MS = 15 * 60 * 1000;
  const online = !!(rec && rec.lastSeenAt && (serverNow() - Number(rec.lastSeenAt)) < PRESENCE_WINDOW_MS);
  const since = rec && rec.memberSince
    ? new Date(rec.memberSince).toLocaleDateString(undefined, { month: 'short', year: 'numeric' })
    : null;
  const completed = rec ? Number(rec.completedTrades || 0) : 0;
  const failed = rec ? Number(rec.failedTrades || 0) : 0;
  const decided = completed + failed;
  const ship = rec ? fmtDelay(rec.medianShipMs) : null;
  const delivery = rec ? fmtDelay(rec.medianDeliveryMs) : null;
  const reviews = rec ? Number(rec.reviewCount || 0) : 0;

  let body;
  if (trust === undefined) {
    // Drawn at the loaded card's size (figures row plus a note line), so
    // the price and buttons below don't drop when the record arrives.
    body = h(React.Fragment, null,
      h('div', { className: 'seller-trust-stats', 'aria-hidden': 'true' },
        h('div', { className: 'seller-trust-stat', 'data-stat': 'completed' },
          h('span', { className: 'seller-trust-val' }, '\u00a0'),
          h('span', { className: 'seller-trust-label' }, 'trades completed')),
        h('div', { className: 'seller-trust-note', 'aria-busy': 'true' }, 'Checking trade record…')));
  } else if (trust === null) {
    body = h('div', { className: 'seller-trust-note', 'data-state': 'unavailable' },
      'Trade record unavailable right now. Your payment is held in escrow either way.');
  } else if (!rec) {
    body = h('div', { className: 'seller-trust-note', 'data-state': 'none' }, 'No public trade record.');
  } else {
    // One row of figures for every seller with a record
    // (White.market shows "1 Success deals · 100%"). A
    // figure we do not have is left out: the success rate only exists once a
    // trade has been decided, and both times only from 3 timed trades.
    const cells = [
      { key: 'completed', val: completed.toLocaleString(), label: completed === 1 ? 'trade completed' : 'trades completed',
        tip: 'Trades this seller completed: the buyer confirmed the item, or the release timer ran out after it was marked sent.' },
    ];
    if (decided > 0) cells.push({ key: 'rate', val: rec.completionRate + '%', label: `completed (${completed} of ${decided})`,
      tip: 'Share of this seller\'s decided trades they completed. Only trades the seller cancelled or let time out count against it; a buyer backing out does not.' });
    if (ship) cells.push({ key: 'ship', val: '~' + ship, label: 'median time to send',
      tip: 'Median time from sale to the seller marking the Steam trade offer sent, over their last 90 days (shown from 3 trades).' });
    // Delivery time: sale to the buyer HAVING the item (they confirmed it, or
    // the escrow bot saw its Steam offer accepted). Shown from 3 such trades
    // in 90 days; a trade released by the timer or by staff never counts,
    // because nobody saw the item arrive.
    if (delivery) cells.push({ key: 'delivery', val: '~' + delivery, label: 'delivery time',
      tip: 'Median time from sale to the buyer having the item (they confirmed it, or the escrow bot saw its Steam offer accepted), over the seller\'s last 90 days (shown from 3 trades).' });
    if (reviews > 0 && rec.rating != null) cells.push({ key: 'rating', val: Number(rec.rating).toFixed(1),
      label: `rating (${reviews} review${reviews === 1 ? '' : 's'})`, icon: 'star',
      tip: 'Average of the reviews buyers left after completed trades.' });
    const stats = h('div', { className: 'seller-trust-stats' },
      cells.map(c => h('div', { key: c.key, className: 'seller-trust-stat', 'data-stat': c.key, title: c.tip },
        h('span', { className: 'seller-trust-val' }, c.icon && h(LineIcon, { name: c.icon, size: 12 }), c.val),
        h('span', { className: 'seller-trust-label' }, c.label))),
      decided === 0 && h('div', { className: 'seller-trust-note is-new', 'data-state': 'new' },
        h('strong', null, 'New seller.'), ' Paid once you confirm it arrived, or 8 days after it is marked sent.',
        days != null && ` Not sent in ${days} ${days === 1 ? 'day' : 'days'}: money back.`));
    body = stats;
  }

  return h('section', { className: 'seller-trust', 'data-testid': 'seller-trust', 'aria-label': 'Seller' },
    h('a', {
      className: 'seller-trust-head',
      href: '/stall/' + id,
      title: `View ${name}'s stall`
    },
      h('span', { className: 'seller-trust-av', 'aria-hidden': true },
        avatarUrl
          ? h('img', { src: avatarUrl, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer',
              onError: (e) => { e.currentTarget.style.display = 'none'; } })
          : null,
        // Two characters, not two UTF-16 units: "B💀b" gave "B" and half an emoji.
        h('span', { className: 'seller-trust-initials' }, Array.from(name.replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim()).slice(0, 2).join('').toUpperCase())),
      h('span', { className: 'seller-trust-id' },
        h('span', { className: 'seller-trust-eyebrow' }, 'Sold by' + (since ? ' · since ' + since : '')),
        verified
          // The same chip the Active Listings row gives this seller below;
          // a long name gives way to it rather than clipping it.
          ? h('span', { className: 'seller-trust-name has-chip' },
              h('span', null, name),
              h('span', { className: 'verified-chip', title: VERIFIED_SELLER_RULE }, 'Verified'))
          : h('span', { className: 'seller-trust-name' }, name)),
      h('span', {
        className: 'seller-trust-presence' + (online ? ' is-online' : ''),
        title: online ? 'Active on the site in the last 15 minutes' : 'Not active on the site in the last 15 minutes'
      }, h('span', { className: 'seller-trust-dot' }), online ? 'Online' : 'Offline')
    ),
    body
  );
}

/**
 * What Steam quoted, drawn apart from SkinBox's own sales: its own line, its
 * own heading, and only days the server really asked Steam. An ask nobody
 * paid is not a price: days with only an ask are left out of the price line,
 * and an item that never had more is drawn as asking prices and says so.
 * Nothing is drawn below two days.
 */
function SteamHistory({ item, chartRange, narrow }) {
  const [rows, setRows] = useState(null);
  useEffect(() => {
    if (!item?.id) return;
    let alive = true;
    setRows(null);
    fetch(`/api/items/${item.id}/steam-history`, { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : null)
      .then(d => { if (alive) setRows(Array.isArray(d) ? d : null); })
      .catch(() => { /* the section just stays out */ });
    return () => { alive = false; };
  }, [item?.id]);
  const asksOnly = !(rows || []).some(r => r.reference != null);
  const points = useMemo(() => (rows || [])
    .map(r => ({
      price: asksOnly ? r.lowest : r.reference,
      recordedAt: Number(r.recordedAt),
      dayLabel: new Date(Number(r.recordedAt)).toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' })
    }))
    .filter(r => r.price != null), [rows]);
  const range = CHART_RANGES.find(r => r.id === chartRange);
  const shown = range?.days ? historyForChart(points, range.days) : points;
  if (points.length < 2) return null;
  return h('div', { className: 'steam-history', 'data-testid': 'steam-history' },
    h('h3', null, asksOnly ? 'Steam asking price' : 'Steam Market price'),
    h('div', { className: 'item-sub' }, `${asksOnly ? 'The lowest ask on each day we checked Steam; no sale seen.' : 'One point for each day we checked Steam.'}${/^No Steam/.test(steamPriceNote(item)) ? '' : ` ${steamPriceNote(item)}.`}`),
    shown.length >= 2
      ? h(Sparkline, { data: shown, color: 'var(--ink-3)', showAxes: true, height: narrow ? 240 : 130 })
      : h('div', { className: 'chart-empty' }, 'Steam was checked fewer than two times in this range.'));
}

// Item ids the catalogue answered for on this page load, and when.
const inCatalogueAt = new Map();
// The copy the address names (?listing=), or null.
const linkedCopy = () => {
  const id = Number(new URLSearchParams(window.location.search).get('listing'));
  return Number.isFinite(id) && id > 0 ? id : null;
};
const IN_CATALOGUE_MS = 10 * 60_000;

export function ItemModal({ item, listings, history, historyFailed, bids, onClose, onBuy, onMakeOffer, me, meCheck = 'done', onRetryMe, wallet, onRefresh, onMeChanged, onCreateBuyOrder, onAddToCart, cartHas, watchlist, onToggleStar, isPageMode, onTopUp, confirmAgain, onConfirmAgain, bought }) {
  // CSFloat-1:1 — the buy / offer surfaces must target the cheapest
  // BUY_NOW listing, not listings[0]. Listings come back sorted
  // price-ascending, so an auction sitting on a low current bid can
  // occupy listings[0] while a perfectly buyable BUY_NOW listing sits
  // behind it. Keying Buy Now / Make Offer / the offer form off
  // listings[0] then collapsed the whole action bar to a single
  // "Place Bid" CTA and hid the buy path entirely. `auctionOnly`
  // (below) is true only when there is genuinely no buy-now option at all.
  const cheapestBuyNow = listings.find(l => l && l.listingType === 'BUY_NOW' && l.id) || null;
  // What a buyer pays today. item.lowestPrice also counts an auction's
  // current bid, so it can sit far below anything buyable.
  // With no live listing at all (the last copy just sold or was
  // cancelled) lowestPrice still holds that copy's price until the floor
  // sweep runs, so it counts as no price, as the Listing price box does.
  // A link to one copy opens with that copy in front, not the cheapest one.
  const [leadId, setLeadId] = useState(linkedCopy);
  const leadRow = leadId == null ? null : listings.find(l => l && l.id === leadId) || null;
  const leadBuy = leadRow?.listingType === 'BUY_NOW' ? leadRow : cheapestBuyNow;
  const floorPrice = leadBuy ? parseFloat(leadBuy.price)
    : (listings.length > 0 ? parseFloat(item?.lowestPrice) : 0);
  // What the price can be judged by: a running bid is not a price yet, and
  // "below its 30-day low" would be true of nearly every young auction.
  const askPrice = leadBuy && leadRow?.listingType !== 'AUCTION' ? floorPrice : 0;
  const [offerOpen, setOfferOpen] = useState(false);
  useReturnFocus(offerOpen);
  // The listing the offer drawer bargains on. null = the buy-now listing in
  // front (the rail Bargain and action-bar Make Offer); an Active
  // Listings row's Make offer sets its own id so a buyer can bargain with
  // any seller, not only the cheapest one.
  const [offerListingId, setOfferListingId] = useState(null);
  const offerTarget = (offerListingId != null
    && listings.find(l => l && l.id === offerListingId && l.listingType === 'BUY_NOW')) || leadBuy;
  // Which auction the bid panel bids on. An item can have several
  // auctions from different sellers. The visitor picks one by its button, by
  // a link, or by using the panel; until then it is the first one shown. The
  // panel never moves to another copy by itself: the list is sorted by price,
  // so a winning bid used to put a different copy, and its "You were outbid",
  // under the bidder's eyes. The choice is kept in the address, for reload,
  // Back and the return from signing in.
  const [selectedAuctionId, setSelectedAuctionId] = useState(linkedCopy);
  const firstAuctionRef = useRef({});   // { item, id } the copy shown before any choice
  const ownPickRef = useRef(null);      // chosen here, not by a link: don't jump to its row
  const lastSeenRef = useRef(new Map());   // auctions this page has listed, by id
  const pinAuction = (id) => {
    if (!id) return;
    setSelectedAuctionId(id);
    // Another auction takes the place of the one in front; it never pushes a
    // fixed-price copy from its place.
    if (leadAuction) setLeadId(id);
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('listing') === String(id)) return;
      ownPickRef.current = id;
      url.searchParams.set('listing', id);
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    } catch (_) { /* the choice still holds on this page */ }
  };
  // Bids the panel has read since the page loaded, by auction. The note in
  // the buy panel and the listing row kept quoting the price from page load
  // ("starting at $2.00") under a panel already at $6.00.
  const [liveBids, setLiveBids] = useState({});
  const noteLiveBid = useCallback(({ id, currentBid, bidCount, status, expiresAt }) =>
    setLiveBids(prev => ({ ...prev, [id]: { currentBid, bidCount, status, expiresAt } })), []);
  const withLiveBid = l => {
    const bid = l && liveBids[l.id];
    if (!bid) return l;
    const newer = (bid.bidCount || 0) > (l.bidCount || 0);
    return { ...l, ...(newer ? { currentBid: bid.currentBid, bidCount: bid.bidCount } : {}),
      status: bid.status || l.status, expiresAt: Math.max(bid.expiresAt || 0, l.expiresAt || 0) || null };
  };
  // The listing a stall, profile or bid link pointed at; its Active
  // Listings row is outlined.
  const [deepLinkListingId, setDeepLinkListingId] = useState(linkedCopy);
  // `/item/<id>?listing=<auctionId>` from an outbid or ending-soon bell
  // entry: show that auction, not the first one on the item.
  useEffect(() => {
    try {
      const lid = linkedCopy();
      const own = lid != null && lid === ownPickRef.current;
      if (lid != null) setSelectedAuctionId(lid);
      setDeepLinkListingId(own ? null : lid);
      if (!own) setLeadId(lid);   // a copy picked on the page: see pinAuction
    } catch (_) { /* no listing in the URL */ }
  }, [item?.id, window.location.search]);
  // Phone item pages: while the Buy button is not wholly on screen (under
  // the picture on arrival, scrolled away later), a slim bar pinned above
  // the bottom navigation keeps the price and Buy in reach. Desktop already keeps the whole right rail sticky, so the bar
  // is hidden there by CSS.
  const [buyRailEl, setBuyRailEl] = useState(null);
  const [buyRailOut, setBuyRailOut] = useState(false);
  useEffect(() => {
    if (!buyRailEl || typeof IntersectionObserver === 'undefined') { setBuyRailOut(false); return; }
    const io = new IntersectionObserver((seen) => setBuyRailOut(seen[seen.length - 1].intersectionRatio < .98), // the latest of a batch
      // The header and the tab bar cover the screen's first and last 60px.
      { rootMargin: '-58px 0px -61px 0px', threshold: .98 });
    io.observe(buyRailEl.firstElementChild || buyRailEl);
    return () => io.disconnect();
  }, [buyRailEl]);
  // Not while a bid is being filled in: "Buy now" under it is for another copy.
  const [bidFormEl, setBidFormEl] = useState(null);
  const [bidding, setBidding] = useState(false);
  useEffect(() => {
    if (!bidFormEl || typeof IntersectionObserver === 'undefined') { setBidding(false); return; }
    const io = new IntersectionObserver((seen) => setBidding(seen[seen.length - 1].isIntersecting),
      // The header above; the tab bar and this bar below.
      { rootMargin: '-58px 0px -154px 0px' });
    io.observe(bidFormEl);
    return () => io.disconnect();
  }, [bidFormEl]);
  // Desktop: the buy panel sticks under the header. Taller than the window,
  // it sticks by its foot instead, so its last line can always be reached.
  const [panelEl, setPanelEl] = useState(null);
  useEffect(() => {
    if (!panelEl || typeof ResizeObserver === 'undefined') return;
    const place = () => panelEl.style.setProperty('--panel-h', panelEl.offsetHeight + 'px');
    const ro = new ResizeObserver(place);
    ro.observe(panelEl);
    return () => ro.disconnect();
  }, [panelEl]);
  // CSFloat-1:1 — single-listing "Buy Now" is a two-step flow on csfloat:
  // the click opens a confirm dialog showing the item + price breakdown,
  // and only the "Confirm purchase" button actually fires the purchase.
  // Our three direct buy buttons (top rail, Active Listings row, sticky
  // action bar) all used to call onBuy() straight away — too direct.
  // `buyConfirm` holds the pending { listingId, price, item } while the
  // dialog is open; null = closed. Confirm calls the SAME onBuy() the
  // direct buttons used, so nothing about what executes changes — we are
  // only inserting a review step in front of it.
  const [buyConfirm, setBuyConfirm] = useState(null);
  const [buyConfirmBusy, setBuyConfirmBusy] = useState(false);
  const triedRef = useRef(null);   // the copy just paid for here: the message about that says how it went
  // A buyer with no Steam trade URL used to confirm the purchase and only then
  // get "Set your Steam trade URL in Profile before buying": sent to another
  // page mid-purchase, to come back and start over. The confirm now asks for
  // it in place, saves it to the profile, and completes the purchase.
  const [confirmTradeUrl, setConfirmTradeUrl] = useState('');
  const [confirmTradeUrlErr, setConfirmTradeUrlErr] = useState('');
  const [urlBusy, setUrlBusy] = useState(false);
  const urlBusyRef = useRef(false);
  /** True once the server took it; its reason stands in the dialog otherwise. */
  const saveConfirmUrl = async () => {
    const res = await setTradeUrl(confirmTradeUrl.trim());
    if (!res || res.error || res.code) {
      setConfirmTradeUrlErr((res && (res.message || res.error)) || 'That trade URL was not accepted. Check it and try again.');
      return false;
    }
    try { if (onMeChanged) await onMeChanged(); } catch (_) { /* the purchase does not depend on it */ }
    return true;
  };
  // The seller-response deadline, fetched once and shared by the rail's
  // delivery line and the Buy Now confirm — one number, so the page and the
  // dialog it opens cannot quote different deadlines. Null until it lands,
  // and null forever if the lookup fails; see DeliveryExpectation.
  const tradePolicy = useTradePolicy();
  const deliveryDays = tradePolicy?.sellerResponseDays ?? null;
  // Open the confirm dialog instead of buying immediately. `listingItem`
  // is the listing's own item when present (Active Listings rows carry
  // l.item); falls back to the modal's main `item` so the dialog always
  // has an image + name to render.
  const requestBuy = (listingId, price, listingItem) => {
    if (!listingId) return;
    setBuyConfirm({ listingId, price, item: listingItem || item });
  };
  // Back from the top-up made for this copy: the confirm opens again, at
  // today's price, and still asks.
  useEffect(() => {
    if (!confirmAgain || !me || !wallet || Date.now() - confirmAgain.at > 60_000) return;
    const l = listings.find(x => x && x.id === confirmAgain.listingId && x.listingType === 'BUY_NOW');
    if (!l) return;
    onConfirmAgain();
    requestBuy(l.id, l.price, l.item);
  }, [confirmAgain, !!me, !!wallet, listings]);
  const [thread, setThread] = useState(null);
  const [chartRange, setChartRange] = useState('30D');
  // Auto-clamp the active range to what the data can actually support.
  // Default '30D' is a no-op when history has 11 rows (1M / 3M / 1Y / ALL
  // all collapse to the same 11 points). Snap back to 7D so the user sees
  // a label that matches the rendered slice.
  useEffect(() => {
    // null = still loading: demoting to 7D before the rows arrive would stick
    // on items that DO have rich history. [] means no sales.
    if (!history) return;
    const cur = CHART_RANGES.find(r => r.id === chartRange);
    if (!cur || chartRangeUsable(history, cur)) return;
    // Shortest range that draws something, else ALL.
    const next = CHART_RANGES.find(r => chartRangeUsable(history, r));
    setChartRange(next ? next.id : 'ALL');
  }, [history, chartRange]);
  const [similar, setSimilar] = useState(null);  // null = loading, false = the load failed
  const [similarRetry, setSimilarRetry] = useState(0);
  // Batch 836 — expand/collapse the Active Listings list. Default
  // surfaces the cheapest 6 (matches the previous hard-coded slice);
  // "Show all N" swaps in every listing when a popular item has 10+
  // sellers at different prices.
  const [showAllListings, setShowAllListings] = useState(false);
  // Back to an item page from another page: the router puts the scroll back
  // while only the loading skeleton shows, so the page was cut short and
  // then landed at its foot (or, with ?listing=, jumped to that row again).
  // The page keeps its own place in this history entry when a link leaves
  // it, and goes back there once its rails have been drawn.
  const [restoreTop] = useState(() => {
    if (!isPageMode) return null;
    try { const v = window.history.state && window.history.state.itemScroll; return Number.isFinite(v) && v > 0 ? v : null; }
    catch (_) { return null; }
  });
  // Where on the screen that link was.
  const [restoreLinkTop] = useState(() => {
    try { const v = window.history.state.itemLinkTop; return restoreTop != null && Number.isFinite(v) ? v : null; } catch (_) { return null; }
  });
  const itemRestoredRef = useRef(restoreTop == null);
  useEffect(() => {
    if (!isPageMode) return;
    const keep = (e) => {
      const a = e.target instanceof Element ? e.target.closest('a[href]') : null;
      if (!a || a.target === '_blank' || !(a.getAttribute('href') || '').startsWith('/')) return;
      // A new-tab click leaves this page where it is.
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const layout = document.querySelector('.layout');
      const top = Math.max(layout ? layout.scrollTop : 0, window.scrollY || 0);
      // A Recently viewed card, the "Sold by" card or the "Visit stall" link
      // also keeps which link it was, for Back.
      // Both seller links lead to the same stall, so which one it was is kept too.
      // So does a Similar offers card, a breadcrumb or the rarity link.
      const zone = a.closest('section.recently-viewed') ? 'rv'
        : a.closest('[data-more-from], [data-more-from] + .similar-strip') ? 'more'
        : a.closest('section.seller-trust') ? 'seller'
        : a.closest('.similar-strip') ? 'similar'
        : a.closest('nav.modal-breadcrumb, a.modal-name-rarity') ? 'head'
        : null;
      const rvCard = zone ? a.getAttribute('href') : undefined;
      const backIn = zone && zone !== 'rv' ? zone : undefined;
      const linkTop = zone ? a.getBoundingClientRect().top : undefined;
      try { window.history.replaceState({ ...(window.history.state || {}), itemScroll: top, itemRvCard: rvCard, itemBackIn: backIn, itemLinkTop: linkTop }, ''); } catch (_) {}
    };
    document.addEventListener('click', keep, true);
    return () => document.removeEventListener('click', keep, true);
  }, [isPageMode]);
  useEffect(() => {
    if (itemRestoredRef.current || similar === null) return;
    itemRestoredRef.current = true;
    try { const { itemScroll, itemLinkTop, ...rest } = window.history.state; window.history.replaceState(rest, ''); } catch (_) {}
    // The rails, the buy orders and the recent sales arrive in any order. A
    // rail drawn before what goes above it made the page tall enough for the
    // old scroll figure while its contents were still up to 188 px too high,
    // so the place is held by the link itself, for as long as the page draws
    // or until the reader moves it.
    const inputs = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    const until = Date.now() + 5000;
    let timer = 0;
    const stop = () => {
      clearInterval(timer);
      inputs.forEach(n => window.removeEventListener(n, stop, true));
    };
    const place = () => {
      const layout = document.querySelector('.layout');
      const at = Math.max(layout ? layout.scrollTop : 0, window.scrollY || 0);
      const link = restoreLinkTop == null ? null : findBackLink();
      const to = link ? at + link.getBoundingClientRect().top - restoreLinkTop : restoreTop;
      if (Math.abs(to - at) > 1) {
        if (layout) layout.scrollTop = to;
        window.scrollTo({ top: to, behavior: 'instant' });
      }
      if (Date.now() > until) stop();
    };
    inputs.forEach(n => window.addEventListener(n, stop, { capture: true, passive: true }));
    timer = setInterval(place, 100);
    requestAnimationFrame(place);
    return stop;
  }, [similar]);
  // Back from a Recently viewed card left focus on <body>, so a keyboard
  // user started over from the top of the page. Focus the card they opened.
  const [rvBackCard] = useState(() => {
    if (!isPageMode) return null;
    try { const v = window.history.state && window.history.state.itemRvCard; return typeof v === 'string' && v.startsWith('/') ? v : null; }
    catch (_) { return null; }
  });
  const [backIn] = useState(() => {
    try { return (isPageMode && window.history.state && window.history.state.itemBackIn) || null; } catch (_) { return null; }
  });
  const rvFocusedRef = useRef(rvBackCard == null);
  // The "More from" heading's Visit stall link and the cards under it.
  const MORE_FROM_LINKS = '[data-more-from] a, [data-more-from] + .similar-strip a';
  const findBackLink = () => {
    const scope = backIn === 'more' ? MORE_FROM_LINKS
      : backIn === 'seller' ? 'section.seller-trust a.seller-trust-head'
      : backIn === 'similar' ? '.similar-strip a.similar-card'
      : backIn === 'head' ? 'nav.modal-breadcrumb a, a.modal-name-rarity'
      : 'section.recently-viewed a.recently-viewed-card';
    return [...document.querySelectorAll(scope)].find(el => el.getAttribute('href') === rvBackCard);
  };
  // The rails arrive in any order. Focus the link as soon as it is drawn, not
  // once every rail has answered: a slow Similar offers read lost the place.
  const focusBackLink = () => {
    if (rvFocusedRef.current) return;
    requestAnimationFrame(() => {
      if (rvFocusedRef.current) return;
      const link = findBackLink();
      if (!link) return;
      rvFocusedRef.current = true;
      try { const { itemRvCard, itemBackIn, ...rest } = window.history.state || {}; window.history.replaceState(rest, ''); } catch (_) {}
      // Only while nothing else has taken focus since.
      if (document.activeElement && document.activeElement !== document.body) return;
      link.focus({ preventScroll: restoreTop != null });
    });
  };
  useEffect(focusBackLink, [similar]);
  useEffect(() => {
    if (deepLinkListingId == null) return;
    const idx = listings.findIndex(l => l && l.id === deepLinkListingId);
    if (idx < 0) return;
    if (idx >= 6) setShowAllListings(true);
    // Coming Back to the page keeps the reader's own place instead.
    if (restoreTop != null) return;
    const t = setTimeout(() => {
      // The copy is at the top of the page; on a phone a bid panel can start below the screen.
      const panel = listings[idx].listingType === 'AUCTION' && document.querySelector('[data-auction-panel]');
      if (panel && panel.getBoundingClientRect().top > window.innerHeight / 2) panel.scrollIntoView({ block: 'nearest' });
    }, 50);
    return () => clearTimeout(t);
  }, [deepLinkListingId, listings]);
  // The auction chosen above, once it is not in the list any more. Its panel
  // stays, now with the result; the page used to put the item's next auction
  // in its place. `row` is null when the server does not show it at all.
  const [goneAuction, setGoneAuction] = useState(null);
  const shownAuctionId = selectedAuctionId ?? (firstAuctionRef.current.item === item?.id ? firstAuctionRef.current.id : null);
  useEffect(() => {
    if (shownAuctionId == null || listings.some(l => l && l.id === shownAuctionId)) { setGoneAuction(null); return; }
    let alive = true;
    fetchListingById(shownAuctionId, { fresh: true }).then(async l => {
      const row = l && l.item?.id === item?.id ? l : null;
      // The listing does not say who won; the viewer's own bid row does.
      const bidRows = me?.id != null && row?.listingType === 'AUCTION' && row.status === 'SOLD' && !row.unsold && row.bidCount > 0
        ? await fetchBidHistory(row.id).catch(() => null) : null;
      const won = (bidRows || []).find(b => b.status === 'WON' && b.bidderUserId === me.id);
      if (alive) setGoneAuction({ id: shownAuctionId, row, paid: won ? won.amount : null });
    });
    return () => { alive = false; };
  }, [shownAuctionId, listings, item?.id, me?.id]);
  // Seller rating cache — { sellerUserId → { count, average } }. Populated
  // in parallel when the modal opens so every row in the Active Listings
  // section can show an inline reputation chip next to the seller name.
  const [sellerRatings, setSellerRatings] = useState({});
  // Bulk verified-seller flag ({userId → true}) for every seller in the
  // listings list. Powers the ✓ Verified chip next to the seller name
  // on the Active Listings row (batch 296). Missing ids = not verified.
  const [sellerVerified, setSellerVerified] = useState({});
  // Batch 710 — bulk-fetched typical ship time per seller (median over
  // 90d, null when < 3 samples). Decorates each Active Listing row.
  const [sellerShipTimes, setSellerShipTimes] = useState({});
  // Bulk-fetched Steam avatar URLs per seller. Replaces the all-caps
  // 2-letter monogram on the Active Listings row with the seller's
  // real Steam profile photo when available. Sellers without a photo
  // on file (brand-new accounts, private profiles) are absent from
  // the response and fall through to the monogram fallback.
  const [sellerAvatars, setSellerAvatars] = useState({});
  // Sellers' public trade records (/api/sellers/trust) for the "Sold by" card
  // and each Active Listings row. undefined = loading, null = lookup failed,
  // otherwise {sellerUserId: record}.
  const [sellerTrust, setSellerTrust] = useState(undefined);
  // "More from this seller" rail — pulled for the cheapest listing's
  // seller (the most likely trade target). `{sellerId, sellerName,
  // listings}` or null when: no listings, system-listed (no seller id),
  // or seller has no other active items (batch 312).
  const [otherFromSeller, setOtherFromSeller] = useState(null);
  useEffect(focusBackLink, [otherFromSeller, sellerTrust, listings]);
  // Pull the offer thread for the cheapest listing so buyers can see any
  // existing counter conversation before they bargain themselves. The
  // `alive` guard prevents a stale fetch from an earlier item/listing
  // resolving last and painting the wrong thread when the user navigates
  // between /item/:id pages quickly — same pattern as the velocity /
  // recent-sales / buy-order effects below.
  useEffect(() => {
    // Offer threads live on the buy-now listing offers are made against,
    // not listings[0] — which may be a cheaper auction with no offers.
    if (!leadBuy) return;
    let alive = true;
    fetchOfferThread(leadBuy.id)
      .then(t => { if (alive) setThread(t); })
      .catch(() => { if (alive) setThread(null); });
    return () => { alive = false; };
  }, [leadBuy?.id]);
  useEffect(() => {
    if (!item) return;
    let alive = true;
    fetchSimilar(item.id).then(s => { if (alive) setSimilar(s || false); });
    return () => { alive = false; };
  }, [item?.id, similarRetry]);
  // Recently viewed strip: an item taken out of the catalogue since it was
  // viewed kept a card here that only ever led to "Item not found". Check the
  // remembered ids once and drop the ones the catalogue no longer has.
  const [, setRecentPruned] = useState(0);
  useEffect(() => {
    if (!isPageMode || !item) return;
    let ids = [];
    try {
      const r = JSON.parse(localStorage.getItem('sb_recently_viewed') || '[]');
      if (Array.isArray(r)) ids = r.map(x => x && x.id).filter(x => x != null && x !== '').map(String);
    } catch (_) { return; }
    // Ids seen in the catalogue a moment ago are not asked about again: this
    // read ran on every item opened and spent the same allowance as the page's
    // own reads. The open item goes along, so "all the others are gone" does
    // not look like a failed lookup.
    const now = Date.now();
    inCatalogueAt.set(String(item.id), now);
    ids = ids.filter(x => !(now - inCatalogueAt.get(x) < IN_CATALOGUE_MS));
    if (ids.length === 0) return;
    ids.push(String(item.id));
    let alive = true;
    fetchItemsByIds(ids).then(fresh => {
      if (Array.isArray(fresh)) fresh.forEach(x => { if (x && x.id != null) inCatalogueAt.set(String(x.id), Date.now()); });
      // Nothing back: the lookup failed (or every id is gone) — keep the cards.
      if (!alive || !Array.isArray(fresh) || fresh.length === 0) return;
      const have = new Set(fresh.filter(x => x && x.id != null).map(x => String(x.id)));
      try {
        const now = JSON.parse(localStorage.getItem('sb_recently_viewed') || '[]');
        if (!Array.isArray(now)) return;
        const kept = now.filter(x => !(x && ids.includes(String(x.id)) && !have.has(String(x.id))));
        if (kept.length === now.length) return;
        localStorage.setItem('sb_recently_viewed', JSON.stringify(kept));
        setRecentPruned(n => n + 1);
      } catch (_) {}
    }).catch(() => {});
    return () => { alive = false; };
  }, [item?.id]);
  // Report-listing drawer state. `reportTarget` holds the listing the user
  // clicked 🚩 on; null = drawer closed. Reasons whitelist is fetched once on
  // first-open and reused.
  const [reportTarget, setReportTarget] = useState(null);
  const [reportReasons, setReportReasons] = useState([]);
  // A report filed on an expired session reopens after signing back in.
  useEffect(() => {
    if (!me) return;
    const kept = keptUnsent('sb_report_listing_unsent', v => v.uid === me.id);
    const l = kept && (listings || []).find(x => x.id === kept.listingId);
    if (l) setReportTarget({ ...l, __keptReason: kept.reason, __keptNote: kept.note });
  }, [me?.id, listings]);
  const dropKeptReport = () => dropUnsent('sb_report_listing_unsent');
  // Image lightbox open state (clickable magnifier, /item page-mode only).
  const [zoomOpen, setZoomOpen] = useState(false);
  const [zoomNear, setZoomNear] = useState(false);   // twice the size, moved around in its frame
  const zoomFrame = useRef(null);
  useEffect(() => { if (!zoomOpen) setZoomNear(false); }, [zoomOpen]);
  // Lightbox a11y: the trap/Escape/initial+restore-focus is handled by the
  // shared useDialogA11y hook (called below near the other dialog traps) so the
  // aria-modal image dialog no longer lets Tab escape to the page behind it.
  // (audit P3 — replaced a bare document Escape listener.)
  const lightboxRef = useRef(null);
  useEffect(() => {
    if (reportTarget && reportReasons.length === 0) {
      fetchReportReasons().then(r => setReportReasons(r.length ? r : [
        'Suspicious pricing', 'Likely scam / duplicate',
        'Wrong description or photos', 'Prohibited item',
        'Offensive content', 'Other'
      ]));
    }
  }, [reportTarget, reportReasons.length]);

  // Recent sale rows — 10 most-recent SOLD listings for this item. Drives
  // the "Recent sales" strip just below the price history chart. Empty
  // array when no sales yet (freshly indexed item). `recentSalesLimit`
  // starts at the default 10 and bumps to 50 when the user clicks
  // "Show more" below the strip — one extra round-trip on demand,
  // stable median anchor when they expand.
  const [recentSales, setRecentSales] = useState([]);
  const [recentSalesLimit, setRecentSalesLimit] = useState(10);
  useEffect(() => {
    if (!item?.id) return;
    let alive = true;
    fetchRecentSales(item.id, recentSalesLimit).then(rows => {
      if (!alive) return;
      // A failed load keeps the rows already shown instead of wiping the section.
      if (Array.isArray(rows)) setRecentSales(rows);
      // ...and puts Show more back, so "try again" has something to press.
      else if (recentSalesLimit > 10) { toast('Could not load more sales — try again.', 'err'); setRecentSalesLimit(10);
        // Focus was on the count line, which goes with the reset.
        const wasNote = !!document.activeElement?.hasAttribute?.('data-recent-sales-note');
        if (wasNote) setTimeout(() => document.querySelector('[data-recent-sales-more]')?.focus(), 0); }
    });
    return () => { alive = false; };
    // totalSold: a sale made while the page is open belongs in here too.
  }, [item?.id, item?.totalSold, recentSalesLimit]);
  // Reset the expansion when the modal swaps to a different item so
  // the next item doesn't inherit the previous item's expanded view.
  useEffect(() => { setRecentSalesLimit(10); }, [item?.id]);
  // Active buy-orders count — social-proof chip in the header. Tells
  // sellers there's live demand for this exact item at ≥ $X. Pure
  // aggregate, no counterparty identities exposed.
  const [buyOrderInfo, setBuyOrderInfo] = useState({ count: 0, bestBid: null });
  useEffect(() => {
    if (!item?.id) return;
    let alive = true;
    fetchBuyOrderCountForItem(item.id).then(info => {
      if (alive) setBuyOrderInfo(info || { count: 0, bestBid: null });
    });
    return () => { alive = false; };
  }, [item?.id]);
  const buyOrderCount = buyOrderInfo.count;
  const bestBid = buyOrderInfo.bestBid;
  // The item's public buy-order book, grouped by price (aggregate only, no
  // order ids, no counterparty identity). Drives the "Buy offers" section.
  // null = loading, false = the load failed.
  const [buyOrderRows, setBuyOrderRows]   = useState(null);
  const [buyOrderRetry, setBuyOrderRetry] = useState(0);
  useEffect(() => {
    if (!item?.id || buyOrderRows !== null) return;
    let alive = true;
    fetchBuyOrderBook(item.id, 10).then(rows => {
      if (alive) setBuyOrderRows(Array.isArray(rows) ? rows : false);
    });
    return () => { alive = false; };
  }, [item?.id, buyOrderRetry]);
  // Viewer's own buy order on THIS item, if any. Lets the user see
  // their queue position + cancel without hopping to the Profile →
  // Buy Orders tab (batch 287). Signed-in only.
  const [myBuyOrder, setMyBuyOrder] = useState(null);
  const reloadMyBuyOrder = useCallback(async () => {
    if (!me?.id || !item?.id) { setMyBuyOrder(null); return; }
    try {
      const { fetchBuyOrders } = await import('./api.js');
      const rows = await fetchBuyOrders();
      // Failed read: keep this item's order if it is shown, never another's.
      if (!Array.isArray(rows)) { setMyBuyOrder(o => (o && o.itemId === item.id ? o : null)); return; }
      // A buyer can hold several orders on one item; show the one next in
      // line (highest max), not whichever was placed last.
      const mine = rows
        .filter(o => o.itemId === item.id && o.status === 'ACTIVE')
        .sort((a, b) => parseFloat(b.maxPrice) - parseFloat(a.maxPrice) || (a.createdAt || 0) - (b.createdAt || 0))[0];
      setMyBuyOrder(mine || null);
    } catch (_) { setMyBuyOrder(null); }
  }, [me?.id, item?.id]);
  useEffect(() => { reloadMyBuyOrder(); }, [reloadMyBuyOrder]);
  // Viewer's live (PENDING/COUNTERED) offer per listing (batch 368).
  // Fetched once via /api/offers/outgoing and keyed by listingId so the
  // per-listing row can render "You offered $X" without N round-trips.
  // Anon viewers skip the fetch. Refreshed on pick-change so a just-made
  // offer surfaces without a modal reload.
  const [myOffersByListing, setMyOffersByListing] = useState({});
  const [offersReload, setOffersReload] = useState(0);
  useEffect(() => {
    if (!me?.id) { setMyOffersByListing({}); return; }
    let alive = true;
    (async () => {
      try {
        const { fetchOutgoingOffers } = await import('./api.js');
        const rows = await fetchOutgoingOffers();
        if (!alive || !Array.isArray(rows)) return;
        const live = rows.filter(o => o.status === 'PENDING' || o.status === 'COUNTERED');
        const map = {};
        // Rows arrive newest first: keep the newest live row per listing, so a
        // seller's PENDING counter wins over the buyer's COUNTERED original.
        live.forEach(o => { if (o.listingId != null && !map[o.listingId]) map[o.listingId] = o; });
        setMyOffersByListing(map);
      } catch (_) { if (alive) setMyOffersByListing({}); }
    })();
    return () => { alive = false; };
  }, [me?.id, item?.id, offersReload]);
  const cancelMyBuyOrder = async () => {
    if (!myBuyOrder) return;
    if (!await askConfirm({
      title: `Cancel your buy order at ${fmt(myBuyOrder.maxPrice)}?`,
      confirmLabel: 'Cancel buy order', cancelLabel: 'Keep buy order', danger: true
    })) return;
    try {
      const { deleteBuyOrder } = await import('./api.js');
      const res = await deleteBuyOrder(myBuyOrder.id);
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || 'Could not cancel buy order', 'err');
        return;
      }
      const cancelledPrice = parseFloat(myBuyOrder.maxPrice);
      const cancelledQty = Number(myBuyOrder.quantity) || 1;
      // The book is grouped by price: take one order (and its remaining
      // quantity) off the cancelled order's level, dropping a level left
      // with no orders.
      const withoutMyOrder = (levels) => levels
        .map(l => parseFloat(l.price) === cancelledPrice
          ? { ...l, orders: (Number(l.orders) || 0) - 1, quantity: Math.max(0, (Number(l.quantity) || 0) - cancelledQty) }
          : l)
        .filter(l => (Number(l.orders) || 0) > 0);
      setMyBuyOrder(null);
      // Take the cancelled order out of the demand chips now; the count
      // endpoint is cached, so a refetch would still show it.
      setBuyOrderInfo(info => {
        const count = Math.max(0, (info?.count || 0) - 1);
        if (count === 0) return { loaded: info?.loaded, count: 0, bestBid: null };
        // Another order may sit at the same price, so the best bid is only
        // known to be gone when the cancelled row was the only one at it.
        const best = parseFloat(info?.bestBid);
        const others = Array.isArray(buyOrderRows) ? withoutMyOrder(buyOrderRows) : null;
        if (best !== cancelledPrice) return { loaded: info?.loaded, count, bestBid: info.bestBid };
        // Without the table loaded we cannot tell, so hide rather than guess.
        if (!others) return { loaded: info?.loaded, count, bestBid: null };
        const next = others.reduce((m, r) => Math.max(m, parseFloat(r.price) || 0), 0);
        return { loaded: info?.loaded, count, bestBid: next > 0 ? next : null };
      });
      // The book must not keep counting the cancelled order.
      setBuyOrderRows(rows => Array.isArray(rows) ? withoutMyOrder(rows) : rows);
      // Batch 910 — personalised toast. Naming the item + the max price +
      // the fact that locked wallet funds are freed gives the user the
      // three things they might want to verify after a cancel, without
      // opening /buy-orders to check.
      toast(item?.name
        ? `Buy order cancelled for "${item.name}" at ${fmt(cancelledPrice)}.`
        : `Buy order cancelled at ${fmt(cancelledPrice)}.`,
        'ok');
    } catch (_) {
      toast('Network error cancelling buy order', 'err');
    }
  };
  // Watcher count — number of users who have STARRED this item on
  // their watchlist. Pure social-proof chip; aggregate only, no
  // watcher identities exposed.
  //
  // Uses the SAME source as the marketplace-card "👁 N watching" badge
  // and the My-Stall view: the public `/api/watchlist/counts` endpoint
  // (backed by WatchlistItemRepository.countByItemIds). Previously this
  // chip called `/api/watchlist/alerts/count/item/{id}`, which counts
  // active PRICE ALERTS — a different number, so the same "N watching"
  // label showed two contradictory values across the app. Response is
  // a `{itemId: count}` map with zero-watcher items omitted.
  const [watcherCount, setWatcherCount] = useState(0);
  useEffect(() => {
    if (!item?.id) return;
    let alive = true;
    fetch(`/api/watchlist/counts?ids=${item.id}`, { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : {})
      .then(map => {
        if (!alive) return;
        const n = (map && typeof map === 'object') ? Number(map[item.id] || 0) : 0;
        setWatcherCount(Number.isFinite(n) ? n : 0);
      })
      .catch(() => { if (alive) setWatcherCount(0); });
    return () => { alive = false; };
  }, [item?.id]);
  // Trade velocity — "N sold · 7d" activity chip in the header. Social
  // proof via realised sales (complement to the buy-order count which
  // shows demand without transactions). Payload also includes the
  // most recent SOLD listing's price + timestamp for the "last sold"
  // chip — different data point from current floor.
  const [velocity, setVelocity] = useState({ soldLast24h: 0, soldLast7d: 0, soldLast30d: 0, volumeLast30d: 0, lastSoldPrice: null, lastSoldAt: null });
  const [velocityLoaded, setVelocityLoaded] = useState(false);
  const velocityOf = useRef(null);   // the item the figures shown are about
  useEffect(() => {
    if (!item?.id) return;
    let alive = true;
    if (velocityOf.current !== item.id) setVelocityLoaded(false);
    fetchItemVelocity(item.id).then(v => {
      if (!alive || (v == null && velocityOf.current === item.id)) return;
      velocityOf.current = v == null ? null : item.id;
      setVelocity(v || { soldLast24h: 0, soldLast7d: 0, soldLast30d: 0, volumeLast30d: 0, lastSoldPrice: null, lastSoldAt: null });
      // A failed call also ends in zeros; only a real answer may say "no sales".
      setVelocityLoaded(v != null);
    });
    return () => { alive = false; };
  }, [item?.id, item?.totalSold]);
  useEffect(() => {
    const ids = [...new Set(listings.map(l => l.sellerUserId).filter(Boolean))];
    if (ids.length === 0) return;
    let alive = true;
    Promise.all(ids.map(id =>
      fetchReviewSummary(id).then(s => ({ id, summary: s })).catch(() => ({ id, summary: null }))
    )).then(results => {
      if (!alive) return;
      const next = {};
      results.forEach(r => { if (r.summary) next[r.id] = r.summary; });
      setSellerRatings(next);
    });
    // Bulk verified-seller lookup — single round-trip keyed on the same
    // sellerUserId set we just fetched ratings for. Decorates each
    // Active Listings row with a ✓ Verified chip when the seller cleared
    // the trust threshold (SellerVerifiedRule).
    (async () => {
      try {
        const { fetchVerifiedSellers } = await import('./api.js');
        const v = await fetchVerifiedSellers(ids);
        if (!alive) return;
        setSellerVerified(v || {});
      } catch (_) { /* best-effort — chip just doesn't render */ }
    })();
    // Batch 710 — bulk ship-time lookup. Decorates each row with a
    // "⚡ ships in ~Xh" chip so buyers comparing 10 listings of the
    // same item can pick a fast shipper. Sellers below the 3-sample
    // noise floor are absent from the response — the chip just
    // doesn't render for them.
    (async () => {
      try {
        const { fetchSellerShipTimes } = await import('./api.js');
        const t = await fetchSellerShipTimes(ids);
        if (!alive) return;
        setSellerShipTimes(t || {});
      } catch (_) { /* best-effort */ }
    })();
    // Trade records for every seller on the page — one round trip.
    setSellerTrust(undefined);
    fetchSellerTrust(ids)
      .then(r => { if (alive) setSellerTrust(r); })
      .catch(() => { if (alive) setSellerTrust(null); });
    // Steam avatar bulk lookup — replaces the monogram with the real
    // Steam profile photo on rows where the seller has one on file.
    (async () => {
      try {
        const { fetchSellerAvatars } = await import('./api.js');
        const a = await fetchSellerAvatars(ids);
        if (!alive) return;
        setSellerAvatars(a || {});
      } catch (_) { /* best-effort — monogram remains */ }
    })();
    // "More from this seller" rail — fetched for the cheapest listing's
    // seller. Multi-seller items just pick the cheapest (most likely
    // trade target); single-seller items get the obvious behaviour.
    // Skip entirely for system listings (sellerUserId null).
    const cheapest = [...listings]
      .filter(l => l.sellerUserId)
      .sort((a, b) => (parseFloat(a.price) || 0) - (parseFloat(b.price) || 0))[0];
    if (cheapest && item?.id) {
      (async () => {
        try {
          const { fetchOtherFromSeller } = await import('./api.js');
          const rows = await fetchOtherFromSeller(cheapest.sellerUserId, item.id, 8);
          if (!alive) return;
          setOtherFromSeller(rows && rows.length > 0
            ? { sellerId: cheapest.sellerUserId, sellerName: shownName(cheapest.sellerName, ''), listings: rows }
            : null);
        } catch (_) { /* quiet fail — rail just doesn't render */ }
      })();
    } else {
      setOtherFromSeller(null);
    }
    return () => { alive = false; };
  }, [listings.map(l => l.id).join(',')]);

  // Filter the history for the selected chart range (batch 640 — added
  // 3M / 1Y for CSFloat Visual Manual §15 parity). Ranges are calendar
  // days on recordedAt, not row counts: history only gets a row on days
  // something happened, so "last 30 rows" on a quiet item spanned months.
  // The last row before the window is kept as the line's starting point.
  const slicedHistory = useMemo(() => {
    if (!history || history.length === 0) return history;
    const days = { '7D': 7, '30D': 30, '90D': 90, '365D': 365 }[chartRange];
    return days ? historyForChart(history, days) : history;
  }, [history, chartRange]);
  const [offerAmt, setOfferAmt]   = useState('');
  const [offerErr, setOfferErr]   = useState('');
  const [offerBusy, setOfferBusy] = useState(false);
  const [offerUrlErr, setOfferUrlErr] = useState('');
  // Synchronous re-entrancy latch for the offer POST. A ref (not state) so a
  // fast double-click on "Send Offer" can't fire two POST /api/offers before
  // React commits setOfferBusy(true) and disables the button. Every other money
  // submit already has this (buyingRef / checkoutRef / submittingRef / busyRef);
  // make-offer was the lone gap.
  const offerBusyRef = useRef(false);
  // Optional buyer-supplied note alongside the offer ("brand new acct,
  // fast pay") — gives the seller context before they accept/reject. Capped
  // at 280 chars to match the V43 column width and the server-side guard.
  const [offerMsg, setOfferMsg]   = useState('');
  // Inline price-alert drawer (batch 385). Replaces the older window.prompt
  // flow — same endpoint, same cap, but renders a proper dialog with a
  // prefilled target, quick ±% adjusters, and a live preview sentence.
  const [alertOpen, setAlertOpen] = useState(false);
  useReturnFocus(alertOpen);
  const [alertTarget, setAlertTarget] = useState('');
  const [alertBusy, setAlertBusy] = useState(false);
  const [alertErr, setAlertErr]   = useState('');
  // Existing-alert awareness (batch 386). When the signed-in viewer
  // already has an ACTIVE watchlist alert on this item, the "Set Price
  // Alert" CTA flips to "Alert set at $X · Edit" so they don't think the
  // button does nothing / isn't recording. Clicking still opens the
  // drawer; submitting upserts the same alert row server-side.
  const [myAlert, setMyAlert] = useState(null);
  useEffect(() => {
    if (!me?.id || !item?.id) { setMyAlert(null); return; }
    let alive = true;
    (async () => {
      try {
        const { fetchWatchlistAlerts } = await import('./api.js');
        const rows = await fetchWatchlistAlerts();
        if (!alive || !Array.isArray(rows)) return;
        const mine = rows.find(a => a.itemId === item.id && a.status === 'ACTIVE');
        setMyAlert(mine || null);
      } catch (_) { if (alive) setMyAlert(null); }
    })();
    return () => { alive = false; };
  }, [me?.id, item?.id]);
  // The "30-day price change" stat must anchor on the point ~30 rows
  // back — NOT history[0]. With one row per day the series can carry a
  // full year of data (the 1Y chart range), so history[0] is up to 365
  // days old; reading the delta off it mislabels a 1-year move as a
  // 30-day one. Slice the last 30 rows and compare the current floor to
  // that window's first point (or the whole series when it's shorter).
  const change30dBase = (() => {
    if (!history || history.length < 2) return null;
    // Price as of 30 calendar days ago: the last row at or before the
    // cutoff, else the first row inside the window.
    const window = historyWithinDays(history, 30, true);
    const base = parseFloat(window[0]?.price);
    return Number.isFinite(base) && base > 0 ? base : null;
  })();
  // True only when there's enough history to compute a real 30-day
  // delta. Without it the pill below fabricated a "+$0.00 (0.0%)" that
  // read as a confident "no change" on brand-new, zero-history items.
  // Require a finite CURRENT floor too: a recently sold-out item can have
  // 30-day history (change30dBase) but no live lowestPrice, which made
  // change30d/changePct compute to the literal "NaN" → the pill rendered
  // "▼ $0.00 (NaN%)". No current price means no real delta, so hide the pill.
  // NOTE: must be `> 0`, not just `Number.isFinite(...)`. A sold-out / delisted
  // item comes back with lowestPrice 0.00 (finite!), which slipped past the
  // finite check and computed (0 - base)/base = a fake "-100.0%" crash pill.
  // Require a positive live floor so the pill hides (→ "no data") when nothing
  // is currently listed, matching the Listing-price "Not listed" treatment.
  const hasChange30dData = change30dBase != null && askPrice > 0;
  const change30d = change30dBase != null
    ? (askPrice - change30dBase).toFixed(2)
    : '0.00';
  const changePct = change30dBase != null
    ? ((change30d / change30dBase) * 100).toFixed(1)
    : '0.0';
  /* Derive trend from the LOCAL change30d so the +/-/color signal
     matches the value the user sees. Was using item.trendPercent (an API
     field that doesn't always match the displayed delta), which produced
     positive deltas rendered without a "+" prefix and in default color. */
  const change30dNum = parseFloat(change30d);
  const trendUp = change30dNum > 0, trendFlat = change30dNum === 0;
  // Price-range extremes across the full loaded history. Buyers anchor
  // fairness on "how low has this been?" — the ATL chip surfaces the
  // answer in one glance alongside the current floor. We also expose
  // the 30D high so shoppers can tell whether the current ask is near
  // the recent ceiling or the recent floor.
  const priceExtremes = useMemo(() => {
    if (!history || history.length < 2) return null;
    // The chip reads "1Y low" but the server sends ~400 days of rows.
    const nums = historyWithinDays(history, 365, false)
      .map(r => parseFloat(r.price)).filter(n => Number.isFinite(n) && n > 0);
    if (nums.length < 2) return null;
    const last30 = historyWithinDays(history, 30, false)
      .map(r => parseFloat(r.price)).filter(n => Number.isFinite(n) && n > 0);
    return {
      allTimeLow:  Math.min.apply(null, nums),
      high30d:     last30.length ? Math.max.apply(null, last30) : null,
      low30d:      last30.length ? Math.min.apply(null, last30) : null
    };
  }, [history]);

  // a11y: in MODAL mode (other surfaces still using ItemModal as overlay),
  // role=dialog + aria-modal + Escape-closes apply. In PAGE mode (/item/:id
  // — feedback_pages_not_popups.md), all of those are stripped: the page is
  // a destination, not a dialog. Browser back / nav anchors handle close.
  //
  // Batch 1167 — useDialogA11y mounts once for the lifetime of the
  // ItemModal (in non-page mode) so the focus trap + restore-focus
  // contract stays continuous. We route the inner-drawer Escape
  // suppression through a ref so flipping `offerOpen` / `reportTarget`
  // / `alertOpen` doesn't tear down and rebuild the trap (a rebuild
  // would prematurely restore focus to the original trigger and stomp
  // on the inner drawer's own focus management).
  const panelRef = useRef(null);
  const innerOpenRef = useRef(false);
  // Include buyConfirm so the item panel's Escape / backdrop close is
  // suppressed while the buy-confirm dialog is the topmost surface — the
  // dialog owns its own Escape via its useDialogA11y trap.
  innerOpenRef.current = !!(offerOpen || reportTarget || alertOpen || buyConfirm);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const dialogClose = useCallback(() => {
    if (innerOpenRef.current) return;
    if (typeof onCloseRef.current === 'function') onCloseRef.current();
  }, []);
  useDialogA11y(panelRef, dialogClose, !isPageMode);
  // Image lightbox a11y — trap focus + Escape + restore-focus while the
  // full-size zoom dialog is open (item page-mode only). (audit P3)
  useDialogA11y(lightboxRef, () => setZoomOpen(false), isPageMode && zoomOpen);
  // Put the spot under (x, y) in view: the frame's edges reach the picture's.
  const lookAt = (x, y) => {
    const f = zoomFrame.current;
    if (!f) return;
    const r = f.getBoundingClientRect();
    f.scrollLeft = (f.scrollWidth - f.clientWidth) * (x - r.left) / r.width;
    f.scrollTop = (f.scrollHeight - f.clientHeight) * (y - r.top) / r.height;
  };
  const toggleNear = (e) => {
    const r = zoomFrame.current.getBoundingClientRect();
    const x = e ? e.clientX : r.left + r.width / 2, y = e ? e.clientY : r.top + r.height / 2;
    setZoomNear(v => !v);
    requestAnimationFrame(() => lookAt(x, y));
  };
  // Buy-confirm dialog a11y — its own ref + close callback so Escape,
  // focus-trap and restore-focus work independently of the item panel's
  // trap. Busy-guarded so a click during the purchase POST can't tear
  // the dialog down mid-flight. Only armed while the dialog is open.
  const buyConfirmRef = useRef(null);
  const buyConfirmBusyRef = useRef(false);
  buyConfirmBusyRef.current = buyConfirmBusy;
  const closeBuyConfirm = useCallback(() => {
    // Always close — even mid-purchase (customer-readiness BLOCKER). The old
    // busyRef guard trapped the user in a non-dismissable dialog when a buy
    // request hung; the Confirm handler's own `if (busy) return` still blocks
    // a real double-submit, and the fetch timeout bounds any in-flight POST.
    if (buyConfirmBusyRef.current) toast("Your purchase was already sent and can't be stopped here. We'll tell you how it ends.", 'warn');
    setBuyConfirm(null);
  }, []);
  useBackToClose(offerOpen, () => setOfferOpen(false));
  useDialogA11y(buyConfirmRef, closeBuyConfirm, !!buyConfirm);
  // Session over with the confirm open: it offered a purchase that can only be refused.
  useEffect(() => { if (!me) setBuyConfirm(null); }, [me]);
  const handleBackdropClick = (e) => {
     if (isPageMode) return;
     // Don't dismiss the item panel when the buy-confirm dialog is open —
     // a click on its backdrop should close the dialog, not the page.
     if (innerOpenRef.current) return;
     if (document.querySelector('.site-root.full-page-mode')) return;
     onClose && onClose();
  };
  const renderListOneLink = () => {
    // Hidden when the viewer is the only seller of every active listing
    // (no point telling them to compete with themselves).
    const allMine = listings && listings.length > 0 &&
      listings.every(l => l.sellerUserId === me.id);
    if (allMine) return null;
    return h('a', {
      className: 'item-tool',
      href: '/sell?q=' + encodeURIComponent(item.name || ''),
      title: 'Jump to Sell with this item pre-filtered in your inventory'
    },
      h(MaterialIcon, { name: 'sell', size: 18 }), ' List one of these');
  };
  const renderWatchButton = () => {
    const starred = Array.isArray(watchlist) && item?.id != null && watchlist.includes(item.id);
    return h('button', {
      className: 'item-tool btn-wishlist' + (starred ? ' on' : ''),
      onClick: () => {
        if (!onToggleStar || item?.id == null) return;
        onToggleStar(item.id);
        // Unwatching cancels the item's price alert server-side
        // (WatchlistService.remove), so stop showing it as set and say so.
        if (starred && myAlert && me?.id) {
          setMyAlert(null);
          toast(`Your price alert on ${item.name || 'this item'} was cancelled too.`, 'ok');
        }
      },
      title: starred ? 'Remove from watchlist' : 'Add to watchlist',
      'aria-label': starred ? `Remove ${item.name} from watchlist` : `Add ${item.name} to watchlist`,
      'aria-pressed': starred
    }, h('span', { className: 'item-tool-heart', 'aria-hidden': 'true' }, starred ? '♥' : '♡'), starred ? ' Watching' : ' Watch');
  };
  const renderAlertButton = (className) => {
    // When the item has zero active listings, the floor price is 0
    // and "drop to target" is meaningless. Swap to a restock-style
    // alert — uses the $100k cap as the target so any future
    // listing at any price trips the sweeper.
    const outOfStock = !listings || listings.length === 0;
    // Restock-mode alerts are encoded as targetPrice ≥ 99999 (the
    // $100k cap). Detect it so the label/tooltip don't read
    // "Alert at $100,000.00" — that would confuse the user into
    // thinking they'd set a real threshold near the cap.
    const isRestock = myAlert && parseFloat(myAlert.targetPrice) >= 99999;
    // A price-target alert stays a price-target alert while the item
    // is sold out: the restock button used to read "Restock Alert · On"
    // over it and, when clicked, replaced the target with $100,000.
    const restockMode = outOfStock && (!myAlert || isRestock);
    const alertLabel = restockMode
      ? (myAlert ? ' Restock Alert · On' : ' Notify When Listed')
      : myAlert
        ? (isRestock ? ' Restock Alert · Edit' : ` Alert at ${fmtUsd(myAlert.targetPrice)} · Edit`)
        : ' Set Price Alert';
    return h('button', {
      className: className + (myAlert ? ' on' : ''),
      title: restockMode
        ? (myAlert ? 'Restock alert is on. We tell you within a few minutes of a listing appearing.' : 'Get notified when this item is listed again')
        : myAlert
          ? (isRestock
              ? 'Restock alert is on. We tell you when this item is listed, at any price. Click to set a price target.'
              : `Alert is on. We tell you when a listing is at ${fmt(myAlert.targetPrice)} or lower. Click to edit.`)
          : 'Get notified when the lowest price drops to your target',
      onClick: async () => {
        if (restockMode) {
          // Restock alerts stay one-tap — there's no amount to adjust,
          // the sweeper just needs any future listing to exist.
          if (!await askConfirm({ title: `Notify me when ${item.name} is listed again?`, confirmLabel: 'Notify me', cancelLabel: 'Not now' })) return;
          const { createWatchlistAlert } = await import('./api.js');
          const res = await createWatchlistAlert(item.id, 100000);
          if (res && (res.error || res.code)) {
            toast(res.message || res.error || 'Could not save alert', 'err');
          } else {
            toast(`Restock alert set — you'll be notified when ${item.name} is listed again.`, 'ok');
            // Flip the button to "on" now, like the price-alert save
            // does; it used to keep offering the same alert again.
            setMyAlert({ itemId: item.id, targetPrice: 100000, status: 'ACTIVE' });
          }
          return;
        }
        // In-stock: open the inline price-alert drawer. If the user
        // already has an active *threshold* alert, seed the current
        // target so "Edit" actually reflects what they set.
        // Restock-mode alerts (targetPrice ≥ 99999) used to seed
        // the input with $100,000 — meaningless once the item is
        // back in stock. Treat those like a fresh alert and default
        // to 15% below the current floor instead, so the user
        // gets a sensible starting point either way.
        const existingTarget = myAlert ? parseFloat(myAlert.targetPrice) : null;
        const isRestockSeed = existingTarget != null && existingTarget >= 99999;
        const seed = (existingTarget != null && !isRestockSeed)
          ? existingTarget.toFixed(2)
          : ((parseFloat(item.lowestPrice) || 0) * 0.85).toFixed(2);
        setAlertTarget(seed);
        setAlertErr('');
        setAlertOpen(o => !o);
      }
    },
      h(MaterialIcon, {
        // The bundled icon subset has "notifications" but not
        // "notifications_active", which drew as raw text.
        name: 'notifications',
        fill: !!myAlert,
        size: 18
      }),
      alertLabel
    );
  };
  // Price-alert drawer: under the header on the item page, at the bottom
  // of the modal otherwise.
  const renderAlertPanel = () => {
    // Inline price-alert drawer (batch 385). Replaces the legacy
    // window.prompt with a proper dialog — ± quick-adjust chips,
    // $ currency affordance, and a live preview sentence so the
    // buyer knows exactly what they're signing up for.
    // What the alert compares with: buy-now copies of someone else, no auction and not the viewer's own.
    const floor = Math.min(...listings.filter(l => l && l.listingType !== 'AUCTION' && !mine(l)).map(l => parseFloat(l.price)).filter(p => p > 0));
    const typed = parseMoneyInput(alertTarget);
    const valid = Number.isFinite(typed) && typed > 0 && typed <= 100000;
    // The sweep fires when floor <= target, so a target equal to the
    // floor fires right away too.
    const aboveFloor = valid && typed >= floor;
    return h('div', {
      className: 'item-alert-panel',
      // Escape closes the panel, not the page (app.js skips its
      // Escape-to-market while this panel is open).
      onKeyDown: (e) => { if (e.key === 'Escape') { e.stopPropagation(); setAlertOpen(false); } }
    },
      h('div', {
        className: 'offer-drawer-label'
      }, 'Notify me when the lowest price drops to…'),
      // Percent-off preset chips — csfloat-parity quick-set for "10%
      // drop / 20% drop / etc." patterns. Computes
      //   target = floor × (1 - pct/100)
      // and seeds the input. Only renders when there's a real floor
      // to discount from; out-of-stock items use the restock flow
      // instead (handled at the Notify-When-Listed branch above).
      floor > 0 && h('div', { className: 'price-suggest-row' },
        [5, 10, 20, 30, 50].map(pct => {
          const next = Math.max(0.01, floor * (1 - pct / 100));
          const isActive = Number.isFinite(typed) && Math.abs(typed - next) < 0.005;
          return h('button', {
            key: 'pct-' + pct,
            type: 'button',
            className: 'price-suggest-chip' + (isActive ? ' active' : ''),
            'aria-pressed': isActive,
            onClick: () => setAlertTarget(next.toFixed(2)),
            title: `Notify me when the lowest price drops ${pct}% from current — that's ${fmtUsd(next)}`
          }, '−', pct, '%');
        })
      ),
      h('div', { className: 'item-alert-row' },
        h('div', { className: 'money-field' },
          h('span', { 'aria-hidden': 'true' }, '$'),
          h('input', {
            className: 'wallet-amount-input',
            type: 'text', step: '0.01', min: '0.01', max: '100000',
            inputMode: 'decimal',
            enterKeyHint: 'done',
            'aria-label': 'Price alert target (USD)',
            value: alertTarget,
            onChange: e => setAlertTarget(e.target.value),
            // Enter saves — same as the Make Offer input (Escape is
            // handled by the drawer).
            onKeyDown: e => {
              if (e.key !== 'Enter') return;
              e.preventDefault();
              e.currentTarget.parentElement?.parentElement?.querySelector('[data-alert-save]')?.click();
            },
            autoFocus: true
          })
        ),
        h('button', {
          className: 'btn btn-accent',
          disabled: alertBusy || !valid,
          'data-alert-save': '',
          onClick: async () => {
            setAlertErr('');
            if (!valid) { setAlertErr(moneyInputError(alertTarget) || 'Enter a positive dollar amount (≤ $100,000)'); return; }
            if (bulkInFlight.has('alert-save:' + item.id)) return;
            bulkInFlight.add('alert-save:' + item.id);
            setAlertBusy(true);
            try {
              const { createWatchlistAlert } = await import('./api.js');
              const res = await createWatchlistAlert(item.id, typed);
              if (res && (res.error || res.code)) {
                setAlertErr(res.message || res.error || 'Could not save alert');
                return;
              }
              toast(aboveFloor
                ? `Price alert set. ${item.name} is already at ${fmtUsd(floor)}, within your ${fmtUsd(typed)} target, so the alert will come within a few minutes.`
                : `Price alert set — you'll be notified when ${item.name} drops to ${fmtUsd(typed)}.`, 'ok');
              // Sync the "Alert at $X" chip immediately — refetch would
              // also work but we already know the target we just saved.
              setMyAlert({ itemId: item.id, targetPrice: typed, status: 'ACTIVE' });
              setAlertOpen(false);
            } finally { bulkInFlight.delete('alert-save:' + item.id); setAlertBusy(false); }
          }
        }, alertBusy ? 'Saving…' : 'Save'),
        h('button', {
          className: 'btn btn-ghost',
          onClick: () => setAlertOpen(false),
          'aria-label': 'Close alert editor'
        }, '✕')
      ),
      h('div', { className: 'item-sub' + (aboveFloor ? ' is-warn' : '') },
        isFinite(floor) && h('span', null, 'Cheapest now ', h('strong', null, fmtUsd(floor)), ' · '),
        valid
          ? (aboveFloor
              ? 'The lowest price is already at or below this target, so the alert will come within a few minutes.'
              : `We'll ping you when someone else's buy-now listing drops to ${fmtUsd(typed)} or lower.`)
          : (moneyInputError(alertTarget) || 'Enter a positive dollar amount.')
      ),
      alertErr && h('div', { className: 'wallet-error', role: 'alert' }, alertErr)
    );
  };
  const auctions = listings.filter(l => l && l.listingType === 'AUCTION').map(withLiveBid);
  auctions.forEach(l => lastSeenRef.current.set(l.id, l));
  const mine = (l) => !!(me && l && l.sellerUserId === me.id);
  const first = firstAuctionRef.current;
  // Picked again if it turns out to be the visitor's own: who is signed in can
  // arrive after the listings.
  if (auctions.length > 0 && (first.item !== item.id || (!first.linked && mine(auctions.find(l => l.id === first.id)) && !auctions.every(mine)))) {
    // A market card opens on the copy it showed, not only on the cheapest. The
    // seller's own copy has no bid form, so another one comes first.
    const from = window.history.state && window.history.state.auction;
    const linked = auctions.find(l => l.id === from);
    firstAuctionRef.current = { item: item.id, id: (linked || auctions.find(l => !mine(l)) || auctions[0]).id, linked: !!linked };
  }
  const gone = goneAuction && goneAuction.id === shownAuctionId ? goneAuction : null;
  // A link can also name a fixed-price copy, live or sold: no choice of auction.
  const pickedFixed = selectedAuctionId != null &&
    (gone?.row || listings.find(l => l && l.id === selectedAuctionId))?.listingType === 'BUY_NOW';
  const panelAuctionId = pickedFixed || selectedAuctionId == null ? firstAuctionRef.current.id : selectedAuctionId;
  const liveAuction = auctions.find(l => l.id === panelAuctionId);
  const auctionListing = liveAuction ||
    (gone ? gone.row?.listingType === 'AUCTION' ? gone.row : null : lastSeenRef.current.get(panelAuctionId)) || null;
  // The auction a link named leads, also once it is over; the Buy Now copies are named under it.
  const leadAuction = leadId != null && shownAuctionId === leadId && auctionListing?.id === leadId;
  const auctionOnly = (leadAuction || !cheapestBuyNow) && !!(auctionListing || auctions[0]);
  // The linked copy is not in the list and nobody has said why yet: no other
  // copy's price and Buy button in its place meanwhile.
  const leadPending = leadId != null && !leadRow && !leadAuction && shownAuctionId === leadId && !gone && listings.length > 0;
  // The cheapest copy of somebody else that is not the one in front.
  const otherBuy = listings.find(l => l && l.listingType === 'BUY_NOW' && l.id && !mine(l) && (auctionOnly || l !== leadBuy));
  // What the market asks this viewer: their own copy is no price to judge or wait for.
  const othersAsk = !mine(leadBuy) ? askPrice : otherBuy ? parseFloat(otherBuy.price) : 0;
  // None left, and one did sell here: an item nobody ever sold is only not listed.
  const soldOut = listings.length === 0 && (velocity.lastSoldPrice != null || Number(item.totalSold) > 0);
  const otherAuctions = auctions.some(l => l.id !== panelAuctionId);
  // With a Buy Now copy in the side panel too, the two panels quote prices of
  // two different copies. Each one says so and names the other.
  const twoCopies = !!(auctionListing && cheapestBuyNow) && !auctionOnly;
  const auctionBid = auctionListing && (auctionListing.currentBid || auctionListing.price);
  const copyName = auctionListing && otherAuctions ? `#${auctionListing.id}` : null;
  // The cheapest other copy this viewer could buy outright, fixed price or an
  // auction's own open Buy Now.
  const buyNowElsewhere = listings.map(l => {
    if (!l || l.id === panelAuctionId || (me && l.sellerUserId === me.id)) return null;
    const price = parseFloat(l.listingType === 'BUY_NOW' ? l.price : l.buyNowPrice);
    return price > 0 && !(l.listingType === 'AUCTION' && parseFloat(l.currentBid) >= price) ? { id: l.id, price } : null;
  }).filter(Boolean).sort((a, b) => a.price - b.price)[0];
  // Using the panel (typing a bid, signing in from it) is choosing its copy.
  const keepCopy = () => { if (liveAuction) pinAuction(liveAuction.id); };
  // A link to an auction that ended still shows it: nothing to bid on there.
  const auctionOver = !!auctionListing && gone?.row?.id === auctionListing.id && !!gone.row.status && gone.row.status !== 'ACTIVE';
  const bidPanel = (auctionListing || otherAuctions) && h('div', { 'data-auction-panel': 'true', onFocusCapture: keepCopy, onClickCapture: keepCopy },
    (twoCopies || (auctionOver && cheapestBuyNow)) && h('div', { className: 'auction-copy-head' },
      h('h2', { className: 'modal-section-title' }, auctionOver ? 'The auction you opened' : 'Another copy, up for auction'),
      h('p', { className: 'item-sub' }, auctionOver
        ? 'Bidding on this copy is over.' + (auctionOnly ? '' : ` The ${fmt(leadBuy.price)} copy above is still for sale.`)
        : `${copyName ? `Copy ${copyName}, sold` : 'Sold'} by ${auctionListing.sellerUserId == null ? BRAND.name : auctionListing.sellerName || 'another seller'}. Bids here do not change ${!mine(leadBuy) ? `the ${fmt(leadBuy.price)} copy you can buy now` : otherBuy ? `the ${fmt(otherBuy.price)} copy you can buy now` : `your own ${fmt(leadBuy.price)} copy`}.`)),
    otherAuctions && h(AuctionCopies, { auctions, shownId: panelAuctionId, me, onPick: pinAuction }),
    auctionListing && h(AuctionBidPanel, { key: auctionListing.id, listing: auctionListing, me, meCheck, onRetryMe, wallet, onTopUp,
      onMeChanged, onPlaced: onRefresh, onLive: noteLiveBid, copyName, buyNow: buyNowElsewhere, phoneBar: auctionOnly, onForm: setBidFormEl, bids }));
  const endedRow = gone?.row;
  // Taken down before its end; with no bids it reads SOLD back to the seller.
  const endedCancelled = !!endedRow && (endedRow.status === 'CANCELLED' ||
    (endedRow.unsold && endedRow.listingType === 'AUCTION' && !endedRow.bidCount && endedRow.soldAt < endedRow.expiresAt));
  // The winner is back: that goes first, above another copy's price and Buy.
  const wonNote = gone?.paid != null && listings.length > 0 &&
    h('div', { className: 'item-note', role: 'status', 'data-testid': 'ended-link-note' },
      h('span', null, h('strong', null, 'You won this auction! '), `You paid ${fmt(gone.paid)}. The listings here are other copies.`),
      h('a', { className: 'btn btn-sm', href: endedRow.sellerUserId == null ? '/sell?source=internal' : '/profile/trades' },
        endedRow.sellerUserId == null ? 'See your item' : 'Follow the trade'));
  // A copy a link named that is hidden or waiting (only its seller and staff
  // can read that), or a fixed-price one that is not on sale any more.
  const offMarket = !!endedRow && (endedRow.status === 'PENDING_ESCROW' || (endedRow.hidden && endedRow.status === 'ACTIVE'));
  const goneFixed = gone && !wonNote && triedRef.current !== gone.id && (pickedFixed || offMarket) && h('div', { className: 'item-note', role: 'status', 'data-testid': 'ended-link-note' },
    h('span', null, h('strong', null, endedRow.status === 'PENDING_ESCROW' ? 'The copy you opened is not on sale yet'
      : offMarket ? 'The copy you opened is hidden from buyers'
      : endedRow.status === 'ACTIVE' ? 'The listing you opened is not available'
      : endedRow.status === 'SOLD' && !endedRow.unsold ? 'The copy you opened has been sold'
      : 'The copy you opened is no longer for sale'), '. ',
      listings.length > 0 && 'The listings here are other copies.'),
    offMarket && mine(endedRow) && h('a', { className: 'btn btn-sm', href: '/me/stall' }, 'My Stall'));
  // With no other copy to tell apart, the panel's own result says it once.
  const endedNote = !wonNote && gone && !pickedFixed && !(auctionOver && listings.length === 0) && (!endedRow || (endedRow.status && endedRow.status !== 'ACTIVE')) &&
    h('div', { className: 'item-note', role: 'status', 'data-testid': 'ended-link-note' },
      // A cancelled or unpaid auction has a last bid too, but no price it ended at.
      h('span', null, h('strong', null, !endedRow ? 'The listing you opened is not available'
        : endedCancelled ? 'The auction you opened was cancelled' : 'The auction you opened has ended'),
        endedRow?.status === 'SOLD' && !endedRow.unsold && endedRow.currentBid != null ? ` at ${fmt(endedRow.currentBid)}. ` : endedRow?.unsold && !endedCancelled ? ' without a sale. ' : '. ',
        listings.length > 0 && 'The listings here are other copies.'));
  // The listing the buy panel is about: the one its button buys, or the
  // auction on show when nothing can be bought outright.
  const panelListing = leadPending ? null : auctionOnly ? liveAuction : leadBuy;
  const needsUrlNote = !!me && !auctionOnly && !(me.tradeUrl && String(me.tradeUrl).trim()) &&
    // A copy SkinBox holds needs no trade URL; the other copies ask for it on their own buttons.
    !(panelListing && panelListing.sellerUserId == null) &&
    listings.some(l => l && l.sellerUserId != null && l.sellerUserId !== me.id);
  const paused = me ? purchasesPausedText(wallet) : null;
  const guest = guestGate(me ? 'done' : meCheck, onRetryMe);
  const rarityLabel = item.rarity === 'Off-Market' ? 'Scarce' : (item.rarity || 'Standard');
  // Only against a price someone can buy at: an auction's bid is not one.
  const saving = auctionOnly || leadPending ? 0 : discountPct(askPrice, item.steamPrice);
  const hasVolume = !!slicedHistory && slicedHistory.some(p => (parseInt(p && p.volume, 10) || 0) > 0);
  const narrow = typeof window !== 'undefined' && window.innerWidth < 760;

  return h('div', { className: 'modal-backdrop' + (isPageMode ? ' page-mode' : ''), onClick: handleBackdropClick },
    h(isPageMode ? 'main' : 'div', {
      ref: isPageMode ? undefined : panelRef,
      className: 'modal item-page',
      onClick: isPageMode ? undefined : (e => e.stopPropagation()),
      // id="main": the "Skip to main content" link's target.
      ...(isPageMode ? { id: 'main', role: 'main', 'aria-label': item?.name ? `${item.name} — item details page` : 'Item details page' } : {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': item?.name ? `${item.name} — item details` : 'Item details'
      })
    },
      !isPageMode && h('button', { className: 'modal-close', onClick: onClose, 'aria-label': 'Close item details' }, '✕'),
      h('nav', {
        className: 'modal-breadcrumb',
        // a11y: <nav aria-label="Breadcrumb"> is the landmark screen
        // readers use to identify breadcrumb navigation. Without it
        // assistive tech can't distinguish breadcrumbs from any other
        // styled link group.
        'aria-label': 'Breadcrumb'
      },
        h('a', {
          className: 'modal-breadcrumb-link',
          href: '/market',
          onClick: (e) => { if (isPageMode) return; e.stopPropagation(); onClose && onClose(); },
          title: 'Browse the marketplace'
        }, 'Market'),
        h('span', { className: 'modal-breadcrumb-sep', 'aria-hidden': true }, '›'),
        h('a', {
          className: 'modal-breadcrumb-link',
          href: '/market?category=' + encodeURIComponent(item.category || ''),
          onClick: (e) => { if (isPageMode) return; e.stopPropagation(); onClose && onClose(); },
          title: `Browse every ${item.category || 'item'} listing`
        }, item.category || 'Items'),
        h('span', { className: 'modal-breadcrumb-sep', 'aria-hidden': true }, '›'),
        // The current page in a breadcrumb gets aria-current="page" so
        // screen readers announce "current page" when reading it.
        h('span', { className: 'modal-breadcrumb-cur', 'aria-current': 'page' }, item.name || 'Item')
      ),
      h('div', { className: 'item-layout' },
        h('div', { className: 'plate modal-preview', onClick: () => setZoomOpen(true) },
          h(ItemImage, { item, variant: 'hero' }),
          h('button', {
            type: 'button',
            className: 'modal-preview-zoom',
            'aria-label': 'Open item image at full size',
            onClick: (e) => { e.stopPropagation(); setZoomOpen(true); }
          }, h(MaterialIcon, { name: 'search', size: 20 }))
        ),

        // ── Buy panel: name, price, the one action, who and when ──
        h('div', { className: 'item-panel', ref: setPanelEl },
          wonNote,
          goneFixed || endedNote,
          h('a', {
            className: 'modal-name-rarity rarity-' + (item.rarity || 'Standard').replace(/\s+/g, '-'),
            href: '/market?rarity=' + encodeURIComponent(item.rarity || 'Standard'),
            title: `Browse all ${rarityLabel} items`,
            // "Standard" alone did not say the link opens the market.
            'aria-label': `Browse all ${rarityLabel} items`
          }, rarityLabel),
          // Focusable by script only: focus lands here after a purchase.
          h('h1', { className: 'modal-name', tabIndex: -1 }, item.name),
          // The page moves on to the next copy, so what was just bought is said
          // here for as long as the tab lives.
          bought && h('div', { className: 'item-note is-ok', 'data-testid': 'bought-note' },
            h('span', null, h('strong', null, 'You bought this', bought.price > 0 ? ` for ${fmt(bought.price)}` : '', '.'),
              listings.length > 0 && ' What you see below is another copy.'),
            h('a', { href: bought.house ? '/sell?source=internal' : '/profile/trades', className: 'btn btn-sm' }, bought.house ? 'Open your items' : 'Open the trade')),
          h('div', { className: 'modal-stats' },
            // An auction's own panel below carries the bid as its big number.
            leadPending ? h('div', { className: 'item-skel item-skel-price' })
            : !auctionOnly && (soldOut ? h('div', { className: 'modal-stat-box item-price item-sold' },
              h('div', { className: 'modal-stat-val' }, 'Sold out'),
              velocity.lastSoldPrice != null && velocity.lastSoldAt != null && h('div', { className: 'modal-stat-label' },
                'Last sold ', h('strong', null, fmt(velocity.lastSoldPrice)), ' · ', timeAgo(velocity.lastSoldAt)))
            : h('div', { className: 'modal-stat-box item-price' },
              h('div', { className: 'modal-stat-label' }, 'Listing price'),
              // floorPrice is the live cheapest copy; item.lowestPrice lags
              // a sale until the sweep, and is 0.00 for a sold-out item.
              floorPrice > 0
                ? h('div', { className: 'modal-stat-val accent' }, h(Money, { value: floorPrice }))
                : h('div', { className: 'modal-stat-val' }, 'Not listed'),
              floorPrice > 0 && approxNote(floorPrice) && h('div', { className: 'modal-stat-label', 'data-testid': 'item-price-approx' }, approxNote(floorPrice)),
              floorPrice > 0 && !me && h(CardPrice, { meCheck, price: floorPrice, className: 'modal-stat-label' }))),
            h('div', { className: 'modal-stat-box item-steam' },
              h('div', { className: 'visually-hidden' }, 'Steam reference'),
              h('div', { className: 'modal-stat-val' }, steamPriceNote(item)),
              saving > 0 && h('span', { className: 'grid-discount' }, `Save ${saving}%`),
              item.steamStatus !== 'NOT_LISTED' && h(SteamMarketLink, { item, compact: true }))
          ),
          auctionOnly && bidPanel,
          // The cheaper copy beside the one in front (any Buy Now copy beside an auction).
          !leadPending && otherBuy && (auctionOnly || (!mine(leadBuy) && parseFloat(otherBuy.price) < floorPrice)) &&
            h('div', { className: 'item-note', 'data-testid': 'cheaper-copy-note' },
              h('span', null, auctionOnly ? 'Another copy is for sale at ' : 'Another copy is cheaper: ', h('strong', null, fmt(otherBuy.price)), '. ', destinationWord(otherBuy.sellerUserId), '.'),
              h('button', {
                type: 'button', className: 'btn btn-sm', 'aria-disabled': me ? undefined : guest.wait, title: guest.title,
                onClick: () => { if (!me) guest.press(); else requestBuy(otherBuy.id, otherBuy.price, otherBuy.item); }
              }, me ? 'Buy that one' : guest.say('Sign in to buy', true))),
          (() => {
            const cheap = leadBuy;
            if (!cheap || auctionOnly || leadPending) return null;
            const youOwn = me && cheap.sellerUserId === me.id;
            const other = youOwn && otherBuy;
            // Low-balance pre-check (batch 391): the shortfall is said here,
            // before the click, instead of bouncing off a 402.
            // Money held for auctions the viewer is winning can't be spent.
            const gap = me && wallet && !youOwn && !paused ? missingFor(wallet, cheap.price) : 0;
            const held = promised(wallet);
            const cheapInCart = !!(cartHas && cartHas(cheap.id));
            return h(React.Fragment, null,
              /* Phone Buy bar: same handlers as the row below, so Buy opens
                 the usual confirm step and nothing about buying changes.
                 Portalled to <body> because this rail is a containing block
                 for fixed elements (will-change: transform). */
              buyRailOut && !offerOpen && !bidding && ReactDOM.createPortal(h('div', {
                className: 'item-buy-bar',
                role: 'region',
                'aria-label': youOwn ? 'Your listing' : 'Buy this item'
              },
                h('div', { className: 'item-buy-bar-info' },
                  h('span', { className: 'item-buy-bar-name' }, youOwn ? 'This is your listing' : item.name),
                  h('span', { className: 'item-buy-bar-price' }, fmt(cheap.price))
                ),
                youOwn ? h('a', { href: '/me/stall', className: 'btn btn-accent' }, 'Manage') : h(React.Fragment, null,
                h(EscrowLine, { sellerUserId: cheap.sellerUserId }),
                h('button', {
                  className: 'item-buy-bar-cart',
                  // aria-disabled, not disabled: disabling the button the
                  // moment the add lands dropped keyboard focus to <body>.
                  onClick: () => { if (!cheapInCart && onAddToCart) onAddToCart(cheap); },
                  'aria-disabled': cheapInCart || undefined,
                  'aria-label': cheapInCart ? 'Already in your cart' : 'Add this listing to your cart',
                  title: cheapInCart ? 'Already in your cart' : 'Add this listing to your cart'
                }, h(MaterialIcon, { name: cheapInCart ? 'check' : 'shopping_cart', size: 18 })),
                h('button', {
                  className: 'item-buy-bar-buy',
                  'aria-disabled': guest.wait,
                  title: guest.title,
                  onClick: () => {
                    if (!me) { guest.press(); return; }
                    requestBuy(cheap.id, cheap.price, cheap.item);
                  }
                }, me ? 'Buy now' : guest.say('Sign in to buy', true)))
              ), document.body),
              !youOwn && h(EscrowLine, { sellerUserId: cheap.sellerUserId }),
              // Not a dead Buy button: the owner is told whose listing this is,
              // where to change it, and what the next copy costs.
              youOwn ? h('div', { className: 'item-rail-actions', ref: setBuyRailEl, 'data-testid': 'own-listing' },
                h('strong', { className: 'item-rail-actions-own' }, 'This is your listing'),
                h('a', { href: '/me/stall', className: 'btn btn-accent' }, 'Manage in My Stall'),
                other && h('button', {
                  className: 'btn btn-ghost',
                  onClick: () => requestBuy(other.id, other.price, other.item)
                }, parseFloat(other.price) < floorPrice ? 'Buy the cheaper copy · ' : 'Buy the next copy · ', fmt(other.price)))
              : h('div', { className: 'item-rail-actions', ref: setBuyRailEl },
                h('button', {
                  className: 'item-rail-actions-buy',
                  onClick: () => {
                    // Anon → redirect to Steam OpenID (matches the
                    // inline `.buy-btn` pattern in the Active Listings
                    // section). Pre-fix this called `onBuy()` which
                    // fires a 401 toast — the toast works, but the API
                    // round-trip was wasteful, and the toast text
                    // ("Sign in required") was less actionable than a
                    // direct redirect to the OpenID handshake.
                    if (!me) { guest.press(); return; }
                    requestBuy(cheap.id, cheap.price, cheap.item);
                  },
                  'aria-disabled': guest.wait,
                  title: guest.title
                },
                  me
                    ? h('span', null, 'Buy now · ', fmt(cheap.price))
                    : h('span', null, guest.say(`Sign in to buy · ${fmt(cheap.price)}`))
                ),
                h('button', {
                  className: 'item-rail-actions-cart',
                  onClick: () => { if (!(cartHas && cartHas(cheap.id)) && onAddToCart) onAddToCart(cheap); },
                  // Already in cart: aria-disabled, not disabled, so the
                  // keyboard focus that just added it stays on the button.
                  'aria-disabled': (cartHas && cartHas(cheap.id)) || undefined,
                  title: cartHas && cartHas(cheap.id) ? 'Already in your cart' : 'Add this listing to your cart'
                },
                  h(MaterialIcon, { name: 'shopping_cart', size: 18 }),
                  cartHas && cartHas(cheap.id) ? 'In Cart' : 'Add to cart'
                ),
                h('button', {
                  className: 'item-rail-actions-bargain',
                  'aria-expanded': me ? offerOpen : undefined,
                  'aria-disabled': guest.wait,
                  title: guest.title,
                  onClick: () => {
                    if (!me) { guest.press(); return; }
                    setOfferListingId(null);
                    setOfferOpen(o => !o);
                  }
                },
                  h(MaterialIcon, { name: 'forum', size: 18 }),
                  me ? (offerOpen ? 'Close' : 'Make an offer') : guest.say('Sign in to offer', true)
                )
              ),
              twoCopies && liveAuction && liveAuction.status === 'ACTIVE' && h('div', { className: 'item-note', 'data-testid': 'other-copy-note' },
                h('span', null, `Another copy is up for auction, ${auctionListing.currentBid ? 'bid at' : 'starting at'} `, h('strong', null, fmt(auctionBid)), auctions.length > 1 ? `, and ${auctions.length - 1} more.` : '.'),
                h('button', {
                  type: 'button', className: 'btn btn-sm',
                  onClick: () => {
                    const el = document.querySelector('[data-auction-panel]');
                    if (!el) return;
                    el.scrollIntoView({ block: 'start' });
                    el.querySelector('input')?.focus({ preventScroll: true });
                  }
                }, 'See auction')),
              // Right after a purchase nobody is short of anything.
              gap > 0 && !bought && h('div', { className: 'item-note is-bad' },
                h('span', null, 'Balance ', h('strong', null, fmt(wallet.balance)),
                  held > 0 ? ` (${fmt(held)} held for auctions you're winning), ` : ', ',
                  h('strong', null, fmt(gap)), ' short of this price.',
                  h(CardPrice, { me, wallet, price: cheap.price })),
                h('a', { href: '/wallet', className: 'btn btn-sm' }, 'Deposit'))
            );
          })(),
          // Nothing for sale: the two things a buyer can still do.
          listings.length === 0 && h('div', { className: 'item-rail-actions' },
            me
              ? h(React.Fragment, null,
                  onCreateBuyOrder && h('button', { className: 'btn btn-accent', onClick: () => onCreateBuyOrder(item) }, 'Place Buy Order'),
                  renderAlertButton('btn btn-ghost'))
              : h(React.Fragment, null,
                  h('button', { className: 'btn btn-accent', 'aria-disabled': guest.wait, title: guest.title, onClick: guest.press }, guest.say('Sign in for a restock alert')),
                  // Someone who came for this skin and is not signed in: a way on, not only a sign-in.
                  h('a', { className: 'btn btn-ghost', href: '/market' }, 'See what is for sale'))),
          // Without a trade URL the server refuses a purchase, bid or offer
          // on a person's listing, so say it before the click.
          paused && listings.some(l => l && !mine(l)) && h('div', { className: 'item-note is-bad', 'data-testid': 'purchases-paused' },
            h('span', null, paused),
            pausedLink(wallet)),
          needsUrlNote && h('div', { className: 'item-note is-warn' },
            h('span', null, h('strong', null, 'Steam trade URL needed.'),
              ' Sellers can\'t send you the item without it. You can paste it when you buy, bid or make an offer.'),
            h('a', { href: '/profile?set=trade-url', className: 'btn btn-sm' }, 'Add it now')),
          // The buying decision is made HERE, next to the price. Keyed off
          // the listing the button targets, so the lines always describe the
          // purchase the button would make.
          panelListing && !mine(panelListing) && h(DeliveryExpectation, { sellerUserId: panelListing.sellerUserId, days: deliveryDays, auction: panelListing === liveAuction }),
          panelListing && !mine(panelListing) && h(SellerTrustCard, {
            listing: panelListing,
            days: deliveryDays,
            trust: sellerTrust,
            avatarUrl: panelListing.sellerUserId != null ? sellerAvatars[panelListing.sellerUserId] : null,
            verified: panelListing.sellerUserId != null && !!sellerVerified[panelListing.sellerUserId]
          }),
          h('div', { className: 'item-tools' },
            renderWatchButton(),
            me && listings.length > 0 && renderAlertButton('item-tool'),
            h('button', {
              className: 'item-tool',
              title: 'Share this item',
              onClick: async (e) => {
                e.stopPropagation();
                const url = window.location.origin + '/item/' + item.id;
                const title = item.name + ` · ${BRAND.name}`;
                // The price on this page. item.lowestPrice also counts an
                // auction's bid, which nobody can buy at.
                const auction = liveAuction || auctions[0];
                // This address is the item's, not one copy's: the lowest price.
                const text = cheapestBuyNow
                  ? `${item.name} — listed from ${fmt(cheapestBuyNow.price)} on ${BRAND.name}`
                  : auction
                  ? `${item.name} — up for auction on ${BRAND.name}, ${bidWord(auction).toLowerCase()} ${fmt(auction.currentBid || auction.price)}`
                  : `${item.name} on ${BRAND.name}`;
                const btn = e.currentTarget;
                const flashCopied = () => {
                  /* Use innerHTML so the Material icon span survives the
                     "Copied" flash. Otherwise textContent overwrites the
                     icon and only the literal word "Copied" remains. */
                  // A second copy restarts the flash: the first copy's timer
                  // used to cut the second "Copied" short.
                  if (btn.dataset.flashing) clearTimeout(btn._copiedTimer);
                  else {
                    btn.dataset.flashing = '1';
                    btn._copiedPrev = btn.innerHTML;
                    btn.textContent = 'Copied';
                    btn.style.color = 'var(--green)';
                  }
                  btn._copiedTimer = setTimeout(() => { btn.innerHTML = btn._copiedPrev; btn.style.color = ''; delete btn.dataset.flashing; }, 1400);
                };
                // Native share sheet: Discord, Twitter/X, Messages,
                // AirDrop, etc. — the standard mobile experience and
                // the one Chrome desktop now supports. User-dismissed
                // sheet throws AbortError which we deliberately swallow.
                if (typeof navigator.share === 'function') {
                  try {
                    await navigator.share({ title, text, url });
                    return;
                  } catch (err) {
                    if (err && err.name === 'AbortError') return;
                    // Fall through to clipboard on other failures.
                  }
                }
                try {
                  if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(url);
                    flashCopied();
                    // The flash alone is not read out.
                    toast('Link copied to clipboard.', 'ok');
                  } else {
                    askCopy('Copy this link', url);
                  }
                } catch (_) {
                  askCopy('Copy this link', url);
                }
              }
            }, h(MaterialIcon, { name: 'share', size: 18 }), 'Share'),
            me && renderListOneLink()
          ),
          alertOpen && renderAlertPanel()
        ),

        h('div', { className: 'modal-body' },
          h('div', { className: 'item-facts item-facts-top' },
            listings && h('button', {
              className: 'modal-demand-chip',
              title: `${listings.length} listing${listings.length === 1 ? '' : 's'} from ${sellerCount(listings)} seller${sellerCount(listings) === 1 ? '' : 's'} — click to scroll to the active listings section`,
              onClick: () => {
                const section = document.querySelector('.active-listings-anchor, .listings-section');
                const reduce = (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || document.documentElement.classList.contains('reduce-motion'));
                if (section) section.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' });
                // Keyboard focus follows, so Tab goes on into the listings.
                section?.focus({ preventScroll: true });
              }
            },
              h('span', { className: 'modal-demand-chip-num' }, listings.length),
              ' listing' + (listings.length === 1 ? '' : 's')
            ),
            buyOrderCount > 0 && h('div', { className: 'modal-demand-chip' },
              h('span', { className: 'modal-demand-chip-num' }, buyOrderCount),
              ' buyer', buyOrderCount === 1 ? '' : 's',
              ' want', buyOrderCount === 1 ? 's' : '', ' this right now'
            ),
            watcherCount > 0 && h('div', { className: 'modal-demand-chip' },
              h('span', { className: 'modal-demand-chip-num' }, watcherCount),
              ' watching'
            ),
            item && Number(item.viewCount) >= 10 && h('div', {
              className: 'modal-demand-chip',
              title: `${Number(item.viewCount).toLocaleString()} lifetime item-detail opens`
            },
              h('span', { className: 'modal-demand-chip-num' }, Number(item.viewCount).toLocaleString()),
              ' views'
            ),
            item && Number(item.totalSold) >= 3 && h('div', {
              className: 'modal-demand-chip',
              title: `${Number(item.totalSold).toLocaleString()} lifetime sales on ${BRAND.name}`
            },
              h('span', { className: 'modal-demand-chip-num' }, Number(item.totalSold).toLocaleString()),
              ' sold'
            )
          ),
          !auctionOnly && !leadPending && bidPanel,

          h('section', { className: 'item-section' },
          h('h2', { className: 'modal-section-title active-listings-anchor', id: 'active-listings', tabIndex: -1 }, `Active listings (${listings.length})`),
          h('div', { className: 'modal-listings' },
            listings.length === 0
              ? h('div', { className: 'item-empty' },
                  h('h3', null, 'No active listings'),
                  h('p', null,
                    me ? 'Set a buy order at your max price and the next matching listing is bought for you. '
                       : 'Sign in to set a restock alert or place a standing buy order. ',
                    'Or see ',
                    h('a', { href: item?.category ? '/market?category=' + encodeURIComponent(item.category) : '/market' },
                      item?.category ? `${item.category} for sale now` : 'what is for sale now'),
                    ', or find it in the ',
                    h('a', { href: '/db?q=' + encodeURIComponent(item?.name || '') + '&listed=0' }, 'Database'),
                    '. Have one to sell? ',
                    h('a', { href: '/sell' }, 'List yours'),
                    ': it would be the only one here.'))
              : (showAllListings ? listings : listings.slice(0, 6)).map(withLiveBid).map(l => {
                // Prefer the inline sellerRating attached by ListingController
                // (single GROUP BY for all sellers in the request) over the
                // legacy per-seller fetchReviewSummary loop. Fall back to the
                // map for backward compat — both routes resolve to the same
                // {count, average} shape downstream.
                const rating = (l.sellerRating != null && l.sellerReviewCount != null)
                  ? { average: l.sellerRating, count: l.sellerReviewCount }
                  : (l.sellerUserId ? sellerRatings[l.sellerUserId] : null);
                const isMine = me && l.sellerUserId === me.id;
                return h('div', {
                    key: l.id,
                    'data-listing-id': l.id,
                    className: 'modal-listing-row' + (l.id === deepLinkListingId ? ' is-deeplinked' : '') + (isMine ? ' is-mine' : ''),
                    title: isMine ? 'This is your listing' : null
                  },
                  (() => {
                    // Prefer the live Steam avatar (bulk-fetched above).
                    // Falls back to the stored monogram — which is either
                    // a legit 2-letter initial or (historical listings) an
                    // uppercased URL; `.toUpperCase()` on a monogram is a
                    // no-op, on a URL the letters are unreadable but the
                    // legacy path is unchanged for sellers without avatars.
                    const url = l.sellerUserId && sellerAvatars[l.sellerUserId];
                    if (url) {
                      // Decorative: the seller's name link follows (read as "TR TradeHaven").
                      return h('div', {
                        className: 'modal-seller-av',
                        'aria-hidden': 'true'
                      },
                        h('img', {
                          src: url,
                          alt: '',
                          loading: 'lazy',
                          decoding: 'async',
                          referrerPolicy: 'no-referrer',
                          onError: (e) => { e.currentTarget.parentNode.textContent = (l.sellerName?.substring(0,2) || 'US').toUpperCase(); }
                        })
                      );
                    }
                    return h('div', { className: 'modal-seller-av', 'aria-hidden': 'true' },
                      (l.sellerAvatar || l.sellerName?.substring(0,2) || 'US').toUpperCase());
                  })(),
                  h('div', { className: 'modal-seller-info' },
                    h('div', { className: 'listing-seller-line' },
                      l.sellerUserId
                        ? h('a', {
                            className: 'modal-seller-name',
                            href: '/stall/' + l.sellerUserId,
                            onClick: (e) => { e.stopPropagation(); followInternalLink(e); },
                            title: `View ${l.sellerName}'s stall`
                          }, l.sellerName)
                        : h('span', { className: 'modal-seller-name' }, l.sellerName),
                      // Computed server-side by SellerVerifiedRule (/api/sellers/verified).
                      !!l.sellerUserId && sellerVerified[l.sellerUserId]
                        && h('span', { className: 'verified-chip', title: VERIFIED_SELLER_RULE }, 'Verified'),
                      // Read "Rated 4.5 out of 5 from 3 reviews", not "black star 4.5 (3)".
                      rating && rating.count > 0 && h('span', { className: 'modal-seller-rating', role: 'img', 'aria-label': `Rated ${rating.average.toFixed(1)} out of 5 from ${rating.count} review${rating.count === 1 ? '' : 's'}`, title: `${rating.count} review${rating.count === 1 ? '' : 's'}` },
                        '★ ', rating.average.toFixed(1),
                        h('span', { className: 'modal-seller-rating-count' }, ` (${rating.count.toLocaleString()})`)
                      )
                    ),
                    h('div', { className: 'listing-meta' },
                      h(Destination, { sellerUserId: l.sellerUserId }),
                      // Trade record chip — every row, not only sellers with
                      // reviews: "12 trades" or "New seller". A row with no chip
                      // used to look the same for a seller with 200 completed
                      // trades and one with none. Hidden while loading and when
                      // the lookup failed (the "Sold by" card says so).
                      (() => {
                        if (!l.sellerUserId || !sellerTrust) return null;
                        const rec = sellerTrust[l.sellerUserId];
                        if (!rec) return null;
                        const done = Number(rec.completedTrades || 0);
                        const decided = done + Number(rec.failedTrades || 0);
                        return h('span', {
                          className: 'listing-trade-chip' + (decided === 0 ? ' is-new' : ''),
                          'data-testid': 'listing-trade-chip',
                          title: decided === 0
                            ? `No completed trades yet on ${BRAND.name}`
                            : `${done} completed trade${done === 1 ? '' : 's'} · ${rec.completionRate}% of ${decided} decided trades completed`
                        }, decided === 0 ? 'New seller' : `${done} trade${done === 1 ? '' : 's'} · ${rec.completionRate}%`);
                      })(),
                      // Typical ship time: only from 3 samples in 90 days.
                      (() => {
                        const ms = l.sellerUserId ? sellerShipTimes[l.sellerUserId] : null;
                        if (!ms || ms <= 0) return null;
                        const hours = ms / 3600000;
                        const label = hours < 1 ? Math.max(1, Math.round(ms / 60000)) + 'm'
                          : hours < 24 ? Math.round(hours) + 'h' : Math.round(hours / 24) + 'd';
                        return h('span', { title: `Typical ship time · median over this seller's last 90 days of trades` }, 'ships in ~' + label);
                      })(),
                      l.listedAt && h('span', { title: 'Listed ' + new Date(l.listedAt).toLocaleString() },
                        'listed ', timeAgo(l.listedAt).replace(/^Just now$/, 'just now')),
                      h('span', { className: 'modal-listing-condition' }, '#' + l.id)
                    ),
                    // Seller's optional note (server-sanitised, 500 chars).
                    l.description && l.description.trim() && h('div', { className: 'listing-note', dir: 'auto', title: l.description },
                      '"' + (l.description.length > 100 ? Array.from(l.description).slice(0, 97).join('') + '…' : l.description) + '"')
                  ),
                  h('div', { className: 'listing-cost' },
                    h('span', { className: 'modal-listing-price' },
                      fmt(l.listingType === 'AUCTION' && l.currentBid ? l.currentBid : l.price)),
                    // An auction row shows the top bid, or the opening bid when
                    // nobody has bid; unlabelled, both read as a Buy Now price.
                    l.listingType === 'AUCTION' && h('span', { className: 'listing-cost-note' },
                      (l.bidCount ?? 0) > 0 ? 'top bid' : 'opening bid'),
                    (() => {
                      const ref = parseFloat(item.steamPrice) || 0;
                      // A bid is not a price to buy at, so an auction claims no saving.
                      const p = l.listingType === 'AUCTION' ? 0 : parseFloat(l.price) || 0;
                      if (ref <= 0 || p <= 0 || p >= ref) return null;
                      const pct = discountPct(p, ref);
                      if (pct < 5) return null;
                      return h('span', { className: 'listing-cost-note is-up', title: `Listed at ${pct}% below Steam market (${fmt(ref)})` }, '−' + pct + '% vs Steam');
                    })(),
                    // The viewer's own live offer on this listing (batch 368).
                    (() => {
                      const mine = me && !isMine ? myOffersByListing[l.id] : null;
                      if (!mine) return null;
                      // The seller's own counter row (PENDING, author SELLER) is the live one.
                      const isCountered = mine.status === 'COUNTERED' || mine.author === 'SELLER';
                      return h('span', {
                        className: 'listing-cost-note' + (isCountered ? ' is-warn' : ' is-blue'),
                        title: isCountered
                          ? 'The seller countered your offer. Check Profile → Offers to accept or decline.'
                          : 'Your offer is pending. Seller has not responded yet.'
                      }, isCountered ? 'Countered ' : 'Offered ', fmt(parseFloat(mine.amount || 0)));
                    })()
                  ),
                  h('div', { className: 'listing-actions' },
                    // Make offer on THIS listing. The drawer used to bargain only
                    // with the cheapest seller; a buyer who preferred a faster
                    // shipper or a better-rated seller a few cents up had no way
                    // to offer on their row. Same drawer, same checks, aimed at
                    // this row's listing id. Buy-now rows only (auctions bid),
                    // never the viewer's own listing.
                    l.listingType === 'BUY_NOW' && !isMine && h('button', {
                      className: 'listing-offer-btn' + (offerOpen && offerTarget && offerTarget.id === l.id ? ' is-open' : ''),
                      type: 'button',
                      'data-testid': 'listing-offer-btn',
                      'aria-label': me ? `Make an offer on listing #${l.id}` : `Sign in through Steam to make an offer on listing #${l.id}`,
                      'aria-expanded': me ? !!(offerOpen && offerTarget && offerTarget.id === l.id) : undefined,
                      title: me ? `Make an offer to ${l.sellerName || 'this seller'} below ${fmt(l.price)}` : guest.title || 'Sign in through Steam to make an offer',
                      'aria-disabled': guest.wait,
                      onClick: () => {
                        if (!me) { guest.press(); return; }
                        if (offerOpen && offerTarget && offerTarget.id === l.id) { setOfferOpen(false); return; }
                        setOfferListingId(l.id);
                        setOfferAmt('');
                        setOfferErr('');
                        setOfferOpen(true);
                        requestAnimationFrame(() => {
                          const el = document.querySelector('.item-offer-drawer');
                          // No explicit 'smooth': the CSS smooth scroll honours reduced motion.
                          if (el) el.scrollIntoView({ block: 'center' });
                        });
                      }
                    }, h(MaterialIcon, { name: 'forum', size: 16 }), h('span', { className: 'listing-offer-btn-label' }, 'Make offer')),
                    // Anon users get a sign-in CTA — bouncing into the API would
                    // fail with a generic auth error that reads as a bug. Own
                    // listings disable the button so sellers don't accidentally
                    // try to buy themselves (the server also rejects but the UI
                    // should surface it up front).
                    l.listingType === 'AUCTION' && !isMine
                      ? h(BidButton, {
                          expiresAt: l.expiresAt,
                          className: 'buy-btn',
                          onClick: () => {
                            // Point the bid panel at THIS auction, then scroll
                            // it into view. The main AuctionBidPanel mounts at
                            // the top of the modal — data-auction-panel lets us
                            // find it without wiring refs through the tree.
                            pinAuction(l.id);
                            const el = document.querySelector('[data-auction-panel]');
                            if (el) el.scrollIntoView({ block: 'start' });
                            // Keyboard focus follows to the bid box (after the panel
                            // switches auction), not left on this row below.
                            requestAnimationFrame(() => document.querySelector('[data-auction-panel] input')?.focus({ preventScroll: true }));
                          },
                          title: 'Place or update your bid in the auction panel above'
                        })
                      : !me
                        ? h('button', {
                            className: 'buy-btn',
                            onClick: guest.press,
                            'aria-disabled': guest.wait,
                            title: guest.title || 'Sign in through Steam to buy'
                          }, guest.say('Sign in to buy', true))
                        : me.id === l.sellerUserId
                          ? h('a', {
                              className: 'buy-btn is-own',
                              href: '/me/stall',
                              title: 'Your listing — manage it in My Stall'
                            }, 'Manage')
                          // Without a trade URL the confirm dialog asks for it.
                          : h('button', { className: 'buy-btn', onClick: () => requestBuy(l.id, l.price, l.item) }, 'Buy'),
                    // Report — a quiet flag. It was labelled "—" (an emoji
                    // stripped to a dash) and picked up the row's blue button
                    // styling, so the second-largest control on every row was a
                    // blank blue box with no meaning.
                    me && me.id !== l.sellerUserId && h('button', {
                      className: 'listing-report-btn',
                      type: 'button',
                      onClick: () => setReportTarget(l),
                      title: 'Report this listing to the moderation team',
                      'aria-label': `Report listing ${l.id}`
                    }, h(LineIcon, { name: 'flag', size: 14 }))
                  )
                );
              })
          ),
          // The cheapest 6 first; the button opens the rest.
          listings.length > 6 && h('button', {
            className: 'btn btn-ghost item-more',
            'aria-expanded': showAllListings,
            onClick: () => setShowAllListings(v => !v)
          }, showAllListings ? 'Collapse to top 6' : `Show all ${listings.length} listings`)
          ),

          h('section', { className: 'item-section' },
            // The range buttons sit inside the heading; name it by its text alone.
            h('h2', { className: 'modal-section-title', 'aria-label': 'Price history' },
              'Price history',
              // Five buttons over no chart said nothing. While it loads, sales are what tells.
              (history && !historyFailed ? history.length : Number(item.totalSold)) >= 2 && h('div', { className: 'chart-range' },
                // Disable ranges that don't add information — if history has 11 rows,
                // 1M/3M/1Y/ALL all return the same 11 points and clicking them
                // produces no visible change. CSFloat parity: only enable ranges
                // whose window is shorter than the available history (so they'd
                // actually clamp the series to fewer points).
                CHART_RANGES.map(r => {
                  const insufficient = !chartRangeUsable(history, r);
                  // Off because the history is shorter than the range before it,
                  // not because there is too little to draw: it would show ALL.
                  const sameAsAll = insufficient && history && !historyFailed && r.needs > 0
                    && historyWithinDays(history, r.days, true).length >= 2;
                  return h('button', {
                    key: r.id,
                    className: `chart-range-btn ${chartRange === r.id ? 'active' : ''}${insufficient ? ' is-disabled' : ''}`,
                    'aria-pressed': chartRange === r.id,
                    onClick: () => { if (!insufficient) setChartRange(r.id); },
                    disabled: insufficient,
                    // A failed load is not "not enough history".
                    title: sameAsAll
                      ? `Price history covers less than ${CHART_RANGES.find(x => x.days === r.needs)?.label || r.label}, so ${r.label} would show the same chart as ALL.`
                      : insufficient
                      ? (historyFailed ? 'Price history could not be loaded.' : !history ? 'Price history is loading.' : `Not enough price history in the last ${r.label} to draw a chart${history.length >= 2 ? ' — try ALL' : ''}.`)
                      : null,
                    'aria-label': sameAsAll
                      ? `${r.label} (same as ALL)`
                      : insufficient
                      ? `${r.label} (${historyFailed ? 'price history unavailable' : !history ? 'loading' : 'insufficient history'})`
                      : `Show ${r.label} price history`
                  }, r.label);
                })
              )
            ),
            h('div', { className: 'item-facts' },
              // Only with a real 30-day-old price AND a live one to compare.
              hasChange30dData && h('div', { className: 'modal-demand-chip ' + (trendFlat ? '' : trendUp ? 'signal-up' : 'signal-down') },
                h('span', { className: 'modal-demand-chip-num' },
                  `${trendUp ? '+' : ''}${fmt(change30d)} (${trendUp ? '+' : ''}${changePct}%)`),
                ' in 30 days'),
              priceExtremes && priceExtremes.low30d != null && othersAsk > 0 && (priceExtremes.high30d - priceExtremes.low30d) >= 0.02 && (() => {
                const floor = othersAsk;
                const { low30d, high30d } = priceExtremes;
                const span = high30d - low30d;
                if (floor < low30d) {
                  return h('div', { className: 'modal-demand-chip signal-up', title: `The lowest price now, ${fmt(floor)}, is below the 30-day low of ${fmt(low30d)}.` },
                    'Below its 30-day low');
                }
                const pct = (floor - low30d) / span;
                if (pct <= 0.25) {
                  return h('div', { className: 'modal-demand-chip signal-up', title: `The lowest price now is in the bottom ${Math.round(pct * 100)}% of the 30-day range.` },
                    'Good deal');
                }
                if (pct >= 0.75) {
                  return h('div', { className: 'modal-demand-chip signal-down', title: `The lowest price now is in the top ${Math.round((1 - pct) * 100)}% of the 30-day range — consider waiting.` },
                    'High price');
                }
                return null;
              })(),
              velocity.lastSoldPrice != null && velocity.lastSoldAt != null &&
                h('div', { className: 'modal-demand-chip' },
                  'Last sold · ',
                  h('span', { className: 'modal-demand-chip-num' },
                    fmt(velocity.lastSoldPrice)),
                  ' · ', timeAgo(velocity.lastSoldAt)
                ),
              (velocity.soldLast24h > 0 || velocity.soldLast7d > 0 || velocity.soldLast30d > 0) &&
                h('div', { className: 'modal-demand-chip' },
                  // Grouped like the views and sold chips beside it.
                  h('span', { className: 'modal-demand-chip-num' },
                    Number(velocity.soldLast24h > 0 ? velocity.soldLast24h
                      : velocity.soldLast7d > 0 ? velocity.soldLast7d
                      : velocity.soldLast30d).toLocaleString()),
                  velocity.soldLast24h > 0 ? ' sold in 24h'
                    : velocity.soldLast7d > 0 ? ' sold this week'
                    : ' sold this month'
                ),
              velocityLoaded && Number(velocity.soldLast30d) === 0 &&
                h('div', { className: 'modal-demand-chip' },
                  'No sales on SkinBox in 30 days'
                ),
              velocity.soldLast30d > 1 && parseFloat(velocity.volumeLast30d) > 0 &&
                h('div', { className: 'modal-demand-chip' },
                  h('span', { className: 'modal-demand-chip-num' }, fmt(velocity.volumeLast30d)),
                  ' spent in 30 days'
                ),
              priceExtremes && priceExtremes.low30d != null &&
                h('div', { className: 'modal-demand-chip' },
                  '30-day range · ',
                  h('span', { className: 'modal-demand-chip-num' },
                    `${fmt(priceExtremes.low30d)} – ${fmt(priceExtremes.high30d)}`)
                ),
              priceExtremes && priceExtremes.low30d != null && priceExtremes.allTimeLow < priceExtremes.low30d &&
                h('div', { className: 'modal-demand-chip signal-up' },
                  // The history endpoint returns about a year, so "all-time" overstated it.
                  'Lowest in a year · ',
                  h('span', { className: 'modal-demand-chip-num' }, fmt(priceExtremes.allTimeLow))
                )
            ),
            h('div', { className: 'chart-wrap' },
              slicedHistory && slicedHistory.length >= 2
                // Bars under the line count each day's SkinBox sales (the
                // history rows' `volume`); the strip only appears when the
                // range holds at least one sale, so the chart grows to fit it.
                ? h(Sparkline, { data: slicedHistory, color: 'var(--blue-t)', showAxes: true, showVolume: true,
                    height: narrow ? 300 : hasVolume ? 210 : 170 })
                : h('div', { className: 'chart-empty' },
                    // Listed items only gain history from sales, so "next sync" never came.
                    historyFailed ? 'Price history could not be loaded. Reload the page to try again.'
                      : !history ? 'Loading price history…'
                      : 'Not enough sales to chart yet.')
            ),
            // The series is SkinBox sales only; Steam's figure is stated beside it.
            item.steamPrice != null && h('div', { className: 'chart-source' },
              `Prices: sales on SkinBox. ${steamPriceNote(item)}.`),
            slicedHistory && slicedHistory.length >= 2 && hasVolume
              && h('div', { className: 'chart-volume-legend' }, 'Bars: number of sales on SkinBox each day.'),
            h(SteamHistory, { item, chartRange, narrow })
          ),

          h('div', { className: 'item-pair' },
            h('section', { 'data-testid': 'buy-offers', className: 'item-section' },
                h('h2', { className: 'modal-section-title' }, 'Buy orders'),
                h('div', { className: 'item-facts' },
                  bestBid != null && bestBid > 0 &&
                    h('div', { className: 'modal-demand-chip' },
                      'Best bid · ',
                      h('span', { className: 'modal-demand-chip-num' }, fmt(bestBid))
                    ),
                  myBuyOrder && h('div', {
                    className: 'modal-demand-chip item-my-order'
                  },
                    'Your buy order · ',
                    h('span', { className: 'modal-demand-chip-num' }, fmt(myBuyOrder.maxPrice)),
                    wallet && (orderMoneyNote(myBuyOrder, wallet, onTopUp) ? [' · ', h('span', { key: 'money' }, orderMoneyNote(myBuyOrder, wallet, onTopUp))]
                      : myBuyOrder.queuePosition != null && h('span', null, ' · #' + myBuyOrder.queuePosition + ' in queue')),
                    h('button', {
                      className: 'btn btn-danger btn-sm',
                      onClick: cancelMyBuyOrder,
                      title: 'Cancel this buy order'
                    }, 'Cancel')
                  )
                ),
                h('div', { className: 'item-sub' },
                  Array.isArray(buyOrderRows) && buyOrderRows.length > 0
                    ? (() => {
                        const orders = buyOrderRows.reduce((n, l) => n + (Number(l.orders) || 0), 0);
                        const wanted = buyOrderRows.reduce((n, l) => n + (Number(l.quantity) || 0), 0);
                        return `${orders.toLocaleString()} ${orders === 1 ? 'order' : 'orders'} · ${wanted.toLocaleString()} wanted · buyers not shown`;
                      })()
                    : null),
              buyOrderRows === null
                ? h('div', { className: 'item-sub', role: 'status' }, 'Loading…')
                : buyOrderRows === false
                  ? h('div', { role: 'alert', className: 'item-note' },
                      h('span', null, "Couldn't load buy orders."),
                      h('button', {
                        className: 'btn btn-sm',
                        onClick: (e) => { focusPastOnUnmount(e.currentTarget); setBuyOrderRows(null); setBuyOrderRetry(n => n + 1); }
                      }, 'Retry'))
                : buyOrderRows.length === 0
                  // White.market's empty Buy offers panel puts the action on the
                  // same line as the "no orders" sentence.
                  ? h('div', { 'data-testid': 'buy-orders-empty', className: 'item-note' },
                      h('span', null, 'There are no active buy orders for this item.'),
                      me
                        ? (!myBuyOrder && onCreateBuyOrder && h('button', {
                            className: 'btn btn-sm',
                            onClick: () => onCreateBuyOrder(item)
                          }, 'Create a new order'))
                        : h('button', {
                            className: 'btn btn-sm',
                            onClick: guest.press, 'aria-disabled': guest.wait, title: guest.title
                          }, guest.say('Sign in to place one', true)))
                  : h('table', { 'data-testid': 'buy-offers-book', className: 'item-book' },
                      h('caption', { className: 'visually-hidden' }, 'Open buy orders for this item, grouped by price'),
                      h('thead', null,
                        h('tr', null,
                          h('th', { scope: 'col' }, 'Price'),
                          h('th', { scope: 'col' }, 'Quantity'),
                          h('th', { scope: 'col' }, 'Orders')
                        )
                      ),
                      h('tbody', null,
                        buyOrderRows.map(r => {
                          const mine = myBuyOrder && parseFloat(myBuyOrder.maxPrice) === parseFloat(r.price);
                          return h('tr', { key: String(r.price) },
                            h('td', null, fmt(r.price)),
                            h('td', null, (Number(r.quantity) || 0).toLocaleString()),
                            h('td', null,
                              (Number(r.orders) || 0).toLocaleString(),
                              mine && h('span', { className: 'is-blue' }, ' · incl. yours'))
                          );
                        })
                      )
                    ),
              me && !myBuyOrder && buyOrderRows && buyOrderRows.length > 0 && h('button', {
                className: 'btn btn-ghost item-more',
                onClick: () => onCreateBuyOrder && onCreateBuyOrder(item),
                title: 'Place your own buy order for this item'
              }, 'Create a new order'),
              // A visitor sees the book too; the same action, behind sign-in.
              !me && buyOrderRows && buyOrderRows.length > 0 && h('button', {
                className: 'btn btn-ghost item-more',
                onClick: guest.press, 'aria-disabled': guest.wait, title: guest.title
              }, guest.say('Sign in to place a buy order'))
            ),
            recentSales && recentSales.length > 0 && h('section', { className: 'item-section' },
              h('h2', { className: 'modal-section-title' },
                `Recent sales on SkinBox (${recentSales.length})`
              ),
              // Median summary chip — buyers want an at-a-glance "what is this
              // item actually clearing at?" number without squinting at the row
              // list. Median not mean so one outlier (auction spike, typo'd
              // 0.01 sale) doesn't drag the signal. Only shown with 3+ sales
              // so a noisy single data point doesn't read as an anchor.
              (() => {
                const prices = recentSales
                  .map(s => parseFloat(s.price))
                  .filter(n => Number.isFinite(n) && n > 0)
                  .sort((a, b) => a - b);
                if (prices.length < 3) return null;
                const mid = Math.floor(prices.length / 2);
                const median = prices.length % 2 === 0
                  ? (prices[mid - 1] + prices[mid]) / 2
                  : prices[mid];
                const lo = prices[0];
                const hi = prices[prices.length - 1];
                const floor = othersAsk;
                let deltaChip = null;
                if (floor > 0 && median > 0) {
                  const pct = Math.round(((floor - median) / median) * 100);
                  if (pct <= -5) {
                    deltaChip = h('span', {
                      className: 'is-up',
                      title: `The cheapest listing (${fmt(floor)}) is ${-pct}% below the median sale.`
                    }, ` · cheapest now ${-pct}% below median`);
                  } else if (pct >= 5) {
                    deltaChip = h('span', {
                      className: 'is-down',
                      title: `The cheapest listing (${fmt(floor)}) is ${pct}% above the median sale. You can make an offer or wait.`
                    }, ` · cheapest now ${pct}% above median`);
                  }
                }
                return h('div', { className: 'item-sub' },
                  'Median ', h('strong', null, fmt(median)),
                  ' · range ', fmt(lo), '–', fmt(hi),
                  deltaChip
                );
              })(),
              h('div', {
                className: 'recent-sales-list' + (recentSalesLimit > 10 ? ' is-long' : '')
              },
                recentSales.map(s => h('div', { key: s.listingId, className: 'recent-sales-row' },
                  h('span', { className: 'recent-sales-type' },
                    s.listingType === 'AUCTION' ? 'Auction' : 'Buy now'),
                  h('span', { className: 'recent-sales-price' }, fmt(s.price)),
                  h('span', { className: 'recent-sales-time' }, timeAgo(s.soldAt))
                ))
              ),
              // "Show more" expander — bumps the fetch to limit=50 when the
              // viewer wants a deeper sample. Only appears when the current
              // payload is at the 10-row default AND already full (fewer
              // than 10 sales means there's nothing more to show). Once
              // expanded, replaced with a row count so the user knows the
              // view is at the server cap.
              recentSalesLimit === 10 && recentSales.length >= 10 && h('button', {
                className: 'btn btn-ghost item-more', 'data-recent-sales-more': '',
                // The count line below takes this button's place; move focus there.
                onClick: () => { setRecentSalesLimit(50); requestAnimationFrame(() => document.querySelector('[data-recent-sales-note]')?.focus()); },
                title: 'Load up to 50 of the most-recent sales for a deeper price anchor'
              }, 'Show more sales', h('span', { 'aria-hidden': 'true' }, ' ↓')),
              recentSalesLimit > 10 && h('div', {
                'data-recent-sales-note': '', tabIndex: -1, className: 'item-sub'
              }, `Showing ${recentSales.length} most recent sales`)
            )
          ),

          thread && thread.length > 0 && h('section', { className: 'item-section' },
            h('h2', { className: 'modal-section-title' }, `Offer thread (${thread.length})`),
            h('div', { className: 'item-offer-thread' },
              // The thread arrives newest first: keep the 8 newest (the live offer
              // and its counters) and show them oldest to newest.
              thread.slice(0, 8).reverse().map(o => h('div', {
                key: o.id,
                className: `item-offer-bubble ${o.author === 'SELLER' ? 'seller' : 'buyer'} ${o.status !== 'PENDING' ? 'past' : ''}`
              },
                h('div', { className: 'item-offer-head' },
                  o.author === 'SELLER' ? 'Seller counter' : (o.buyerName || 'buyer'),
                  ' · ', timeAgo(o.createdAt)
                ),
                h('div', { className: 'item-offer-amt' }, fmt(o.amount)),
                // Buyer/seller note attached to this thread entry (V43 / V45).
                // Italic + truncated so the bubble stays tight. Title attribute
                // carries the full text for hover reveal on long messages.
                o.message && h('div', {
                  className: 'item-offer-note', dir: 'auto',
                  title: o.message
                }, '“', o.message, '”'),
                o.status === 'REJECTED' && o.sellerReply && h('div', {
                  className: 'item-offer-note is-down',
                  title: o.sellerReply
                }, '“', h('span', { dir: 'auto' }, o.sellerReply), '”'),
                h('div', { className: 'item-offer-status' },
                  offerStatus(o, !me ? null : o.buyerUserId === me.id ? 'buyer' : o.sellerUserId === me.id ? 'seller' : null, thread)),
                // Only its two sides: everyone else gets the thread without names.
                (() => {
                  const mine = me && o.buyerUserId === me.id;
                  const why = me && (mine || o.sellerUserId === me.id) && closedOfferWhy(o, thread, !mine);
                  return why && h('div', { className: 'item-offer-note', 'data-testid': 'offer-closed-why' }, why);
                })()
              ))
            )
          ),

          h('section', { className: 'item-section' },
            h('h2', { className: 'modal-section-title' }, 'Details'),
            h('dl', { className: 'item-details' },
              [['Category', h('a', { href: '/market?category=' + encodeURIComponent(item.category || '') }, item.category || 'Items')],
               ['Rarity', rarityLabel],
               // `supply` counts ACTIVE listings here, not Workshop mints: no
               // source for a mint count exists.
               [`Listed on ${BRAND.name}`, listings.length.toLocaleString()],
               ['Steam', steamPriceNote(item)]
              ].map(([k, v]) => h('div', { key: k }, h('dt', null, k), h('dd', null, v)))))
        )
      ),

      h('div', { className: 'item-rails' },
        otherFromSeller && otherFromSeller.listings.length > 0 && h('div', null,
          // Named without its "Visit stall →" link, like Price History.
          h('h2', { className: 'modal-section-title', 'data-more-from': '', 'aria-label': `More from ${otherFromSeller.sellerName || 'this seller'}` },
            `More from ${otherFromSeller.sellerName || 'this seller'}`,
            otherFromSeller.sellerId && h('a', {
              href: '/stall/' + otherFromSeller.sellerId,
              className: 'item-more-link'
            }, 'Visit stall', h('span', { 'aria-hidden': 'true' }, ' →'))),
          h('div', { className: 'similar-strip' },
            otherFromSeller.listings.map(l => h('a', {
              key: l.id,
              className: 'similar-card',
              href: '/item/' + (l.item?.id || '') + '?listing=' + l.id,
              title: l.item?.name,
              // The image alt repeated the name; say name and price once.
              'aria-label': `${l.item?.name || 'Item'}, ${bidWord(l) ? bidWord(l).toLowerCase() + ' ' : ''}${fmt(l.listingType === 'AUCTION' && l.currentBid != null ? l.currentBid : l.price)}, ${destinationWord(l.sellerUserId)}`,
              onClick: (e) => { if (!l.item?.id) e.preventDefault(); }
            },
              h('div', { className: 'similar-thumb' },
                h(ItemImage, { item: l.item, variant: 'thumb' })),
              h('div', { className: 'similar-name' }, l.item?.name || 'Item'),
              h('div', { className: 'similar-price' }, bidTag(l), h(Money, { value: l.listingType === 'AUCTION' && l.currentBid != null ? l.currentBid : l.price })),
              h('div', { className: 'item-sub' }, h(Destination, { sellerUserId: l.sellerUserId }))
            ))
          )
        ),

        similar === false && h('div', null,
          h('h2', { className: 'modal-section-title' }, 'Similar items'),
          h(LoadFailedNote, {
            testId: 'similar-failed', text: "Couldn't load similar items.",
            onRetry: (e) => { focusPastOnUnmount(e.currentTarget); setSimilar(null); setSimilarRetry(n => n + 1); }
          })),
        similar && similar.length > 0 && (() => {
          const offered = similar.filter(it => it.isListed && parseFloat(it.lowestPrice) > 0);
          const rest = similar.filter(it => !(it.isListed && parseFloat(it.lowestPrice) > 0));
          const card = (it, live) => h('a', {
            key: it.id,
            className: 'similar-card',
            href: '/item/' + it.id,
            title: live && Number(it.supply) > 0
              ? `${it.name}: ${Number(it.supply)} listing${Number(it.supply) === 1 ? '' : 's'}, cheapest shown`
              : it.name,
            // Read "$0.59, 4 listings", not the glued "$0.594 listings" (or the name twice).
            'aria-label': live
              ? `${it.name}, ${it.priceIsBid ? 'bid ' : ''}${fmt(it.lowestPrice)}` + (Number(it.supply) > 0 ? `, ${Number(it.supply).toLocaleString()} listing${Number(it.supply) === 1 ? '' : 's'}` : '')
              : it.name
          },
            h('div', { className: 'similar-thumb' }, h(ItemImage, { item: it, variant: 'thumb' })),
            h('div', { className: 'similar-name' }, it.name),
            // Only a listed item has a SkinBox price: unlisted ones carry 0, or
            // the Steam price the price sync writes there. Show "—" for both.
            h('div', { className: 'similar-price' }, live ? [itemBidTag(it), h(Money, { key: 'p', value: it.lowestPrice })] : '—',
              // supply is the active-listing count the floor sweep keeps.
              live && Number(it.supply) > 0 && h('span', {
                'data-testid': 'similar-offer-count', className: 'similar-count'
              }, Number(it.supply).toLocaleString() + (Number(it.supply) === 1 ? ' listing' : ' listings')))
          );
          return h(React.Fragment, null,
            offered.length > 0 && h('div', { 'data-testid': 'similar-offers' },
              h('h2', { className: 'modal-section-title' },
                'Similar items'),
              h('div', { className: 'similar-strip' }, offered.map(it => card(it, true)))),
            rest.length > 0 && h('div', null,
              h('h2', { className: 'modal-section-title' },
                'You might also like'),
              h('div', { className: 'similar-strip' }, rest.map(it => card(it, false)))));
        })()
      ),

      offerOpen && (() => {
        // Live preview math (batch 407). Updates as the buyer types so
        // they see the % below ask, the $ they're saving, and an
        // optimistic "likely accept" / "below floor / won't match"
        // guidance without submitting. Anchored on the cheapest BUY_NOW
        // listing — that's the listing the offer targets and what the
        // server will charge if accepted.
        const ask = offerTarget ? parseFloat(offerTarget.price) || 0 : 0;
        const amtErr = moneyInputError(offerAmt);
        const amt = parseMoneyInput(offerAmt) || 0;
        const maxDisc = offerTarget ? parseFloat(offerTarget.maxDiscount) || 0 : 0;
        const belowAskPct = (ask > 0 && amt > 0) ? ((ask - amt) / ask * 100) : null;
        const savings     = (ask > 0 && amt > 0 && amt < ask) ? (ask - amt) : 0;
        // Whole cents, rounded half-up like OfferService.tryAutoAccept and the
        // seller's own preview; the raw product could sit a cent under it.
        const autoThreshold = (ask > 0 && maxDisc > 0)
          ? Math.round(Math.round(ask * 100) * (100 - Math.round(maxDisc * 100)) / 100) / 100 : 0;
        const autoAccept = (autoThreshold > 0 && amt >= autoThreshold);
        const atOrAboveAsk = amt >= ask;
        // Live-offer pre-check (batch 438). When the viewer already has a
        // PENDING/COUNTERED offer on this exact listing, the server will
        // refuse a new one with OFFER_ALREADY_PENDING. Surface that state
        // upfront with a clear "View / raise it instead" route so the
        // user doesn't type a price, hit Send, and bounce off a 400.
        const myLive = offerTarget ? myOffersByListing[offerTarget.id] : null;
        // SkinBox's own copies (sellerUserId null) need no trade URL.
        const needsOfferUrl = !!me && !!offerTarget && offerTarget.sellerUserId !== null && !(me.tradeUrl && String(me.tradeUrl).trim());
        return h('div', { className: 'item-offer-drawer', role: 'dialog', 'aria-labelledby': 'offer-drawer-title' },
        h('div', { className: 'offer-drawer-head' },
          h('h2', { id: 'offer-drawer-title' }, 'Make an offer'),
          h('button', { type: 'button', className: 'modal-close', 'aria-label': 'Close offer', onClick: () => setOfferOpen(false) }, '✕')),
        myLive && h('div', { className: 'item-note' },
          // A live seller counter is the buyer's to accept or decline, not raise.
          myLive.author === 'SELLER'
            ? h('span', null,
                'The seller countered your offer at ',
                h('strong', null, fmtUsd(parseFloat(myLive.amount || 0))),
                '. Accept or decline it from your Offers tab.'
              )
            : h('span', null,
                'You already have a ',
                h('strong', null, myLive.status === 'COUNTERED' ? 'COUNTERED' : 'PENDING'),
                ' offer on this listing at ',
                h('strong', null, fmtUsd(parseFloat(myLive.amount || 0))),
                '. Raise it from your Offers tab instead of creating a new one.'
              ),
          h('a', {
            href: '/offers/outgoing',
            className: 'btn btn-sm',
            // No onClose: on the item page it is history.back(), which
            // undid this push and landed on the market.
            onClick: (e) => { e.stopPropagation(); followInternalLink(e); }
          }, 'View offer')
        ),
        h('div', { className: 'offer-drawer-label' },
          'Your offer (USD)',
          // Name the seller when the offer is not on the cheapest listing, so
          // the buyer can see which row they are bargaining on.
          offerTarget && cheapestBuyNow && offerTarget.id !== cheapestBuyNow.id && h('span', { className: 'offer-drawer-target', 'data-testid': 'offer-drawer-target' },
            ' to ' + (offerTarget.sellerName || 'this seller') + ' (listing #' + offerTarget.id + ')'),
          ask > 0 && h('span', { className: 'offer-drawer-ask' }, ' · must be below the ' + fmtUsd(ask) + ' asking price')),
        h('input', {
          className: 'wallet-amount-input',
          type: 'text', min: '0.01', step: '0.01',
          // Batch 923 — mobile decimal keyboard hint (see wallet-amount
          // input elsewhere). Matches iOS/Android's expected keypad for
          // price-entry fields.
          inputMode: 'decimal',
          enterKeyHint: 'send',
          'aria-label': 'Offer amount in USD',
          'aria-invalid': offerErr ? 'true' : undefined,
          'aria-describedby': offerErr ? 'offer-error-msg' : undefined,
          // "e.g." so the suggestion cannot be mistaken for a typed amount:
          // it rendered as a bare "0.46" beside a disabled Send button that
          // never said why it was disabled.
          placeholder: 'e.g. ' + (ask > 0 ? ask * 0.85 : 0).toFixed(2),
          value: offerAmt,
          onChange: e => setOfferAmt(e.target.value),
          // Esc closes the offer drawer. Enter (the phone's Send key, from
          // enterKeyHint) presses Send Offer itself, so its checks and its
          // disabled state still decide; a disabled button ignores click().
          onKeyDown: (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.currentTarget.closest('.item-offer-drawer')?.querySelector('[data-offer-send]')?.click();
              return;
            }
            if (e.key === 'Escape') {
              e.stopPropagation(); e.preventDefault();
              setOfferOpen(false);
              setOfferAmt('');
              setOfferMsg('');
              setOfferErr('');
            }
          },
          autoFocus: true
        }),
        // Batch 764 — quick-fill chips below the offer input, mirror
        // of the Sell form's price-suggest row. Gives bargain-hunting
        // buyers a one-click way to try -5/-10/-15/-20% vs ask. At the
        // seller's auto-accept threshold we also inject a "Auto-accept"
        // chip so the buyer can instantly settle without waiting.
        (() => {
          const ask = parseFloat(offerTarget?.price || 0);
          if (!(ask > 0)) return null;
          const chips = [
            { label: '−5%',  v: +(ask * 0.95).toFixed(2) },
            { label: '−10%', v: +(ask * 0.90).toFixed(2) },
            { label: '−15%', v: +(ask * 0.85).toFixed(2) },
            { label: '−20%', v: +(ask * 0.80).toFixed(2) }
          ];
          // When the listing has a published auto-accept threshold
          // (computed upstream from `listing.maxDiscount`), surface
          // it as a green chip so a buyer can skip the wait.
          if (autoThreshold > 0 && autoThreshold < ask) {
            chips.push({
              label: 'Auto-accept',
              v: +autoThreshold.toFixed(2),
              hint: `Exactly at the seller's auto-accept threshold — your offer would be accepted instantly.`,
              accept: true
            });
          }
          return h('div', { className: 'price-suggest-row' },
            chips.map((c, i) => h('button', {
              key: i,
              type: 'button',
              className: 'price-suggest-chip' + (c.accept ? ' accept' : ''),
              title: c.hint || `Fill in ${c.label} below ask (${fmtUsd(c.v)})`,
              onClick: () => setOfferAmt(c.v.toFixed(2))
            },
              h('span', { className: 'price-suggest-chip-label' }, c.label),
              h('span', { className: 'price-suggest-chip-amt' }, fmtUsd(c.v))
            ))
          );
        })(),
        // Optional 280-char note. Sellers anchor on context — "first
        // purchase, will pay fast" lands very differently from a silent
        // 30%-off offer. Char counter goes red past the cap so the buyer
        // notices before the server bounces them.
        h('div', { className: 'offer-drawer-note' },
          h('textarea', {
            rows: 2,
            'aria-label': 'Optional note to seller (max 280 characters)',
            placeholder: 'Optional note to the seller (e.g. "brand new account, fast pay")',
            maxLength: 280,
            value: offerMsg,
            onChange: e => setOfferMsg(e.target.value)
          }),
          h('div', { className: 'offer-drawer-count' }, `${offerMsg.length}/280`)
        ),
        needsOfferUrl && !myLive && h(TradeUrlField, { id: 'offer-tradeurl', value: confirmTradeUrl, error: offerUrlErr,
          onChange: (v) => { setConfirmTradeUrl(v); setOfferUrlErr(''); } }),
        h('div', { className: 'offer-drawer-send' },
          (() => {
            // Batch 791 — gate Send Offer on trade-URL presence. If the
            // seller's auto-accept fires and PurchaseService hits
            // TRADE_URL_MISSING, the offer silently stays PENDING and
            // the buyer is left wondering why their offer didn't
            // auto-accept. Blocking up front matches the preflight on
            // the cart (batches 788-790) + the ItemModal banner at the
            // top of the modal.
            // It is asked for right above, so the typed offer is not lost on
            // the way to Profile and back.
            const urlTyped = !needsOfferUrl || !!confirmTradeUrl.trim();
            // One reason, shown under the button as well as on hover: a
            // disabled Send with no explanation read as broken.
            const whyDisabled = myLive
                ? 'You already have an active offer on this listing.'
                : !offerAmt
                  ? 'Enter an amount below ' + fmtUsd(ask) + '.'
                  : amtErr ? amtErr
                  : atOrAboveAsk
                    ? 'Offers must be below the asking price.'
                    : !urlTyped ? 'Paste your Steam trade URL above.'
                    : undefined;
            return h(React.Fragment, null, h('button', {
              className: 'btn btn-accent',
              'data-offer-send': '',
              disabled: offerBusy || !offerAmt || atOrAboveAsk || !!myLive || !urlTyped,
              title: whyDisabled,
              onClick: async () => {
                setOfferErr('');
                // Validate the typed amount before the POST. `min="0.01"` on the
                // input does NOT block free-typed/pasted values like -5, and the
                // disabled-state covers atOrAboveAsk only — so guard both bounds
                // here (a sub-cent offer would also round to $0.00 server-side).
                if (amtErr) { setOfferErr(amtErr); return; }
                if (!Number.isFinite(amt) || amt < 0.01) { setOfferErr('Enter an offer of at least $0.01.'); return; }
                if (amt >= ask) { setOfferErr('Offer must be below the asking price.'); return; }
                if (offerBusyRef.current) return;   // synchronous double-submit guard
                offerBusyRef.current = true;
                setOfferBusy(true);
                try {
                  // Saved first: a refused URL keeps the drawer open with the reason.
                  if (needsOfferUrl) {
                    const saved = await setTradeUrl(confirmTradeUrl.trim());
                    if (!saved || saved.error || saved.code) {
                      setOfferUrlErr((saved && (saved.message || saved.error)) || 'That trade URL was not accepted. Check it and try again.');
                      return;
                    }
                    try { if (onMeChanged) await onMeChanged(); } catch (_) { /* the offer does not depend on it */ }
                  }
                  const res = await onMakeOffer(offerTarget?.id, amt, offerMsg);
                  if (res && res.error) { setOfferErr(res.message || res.error); return; }
                  setOfferOpen(false);
                  setOfferAmt('');
                  setOfferMsg('');
                  // On the item page, stay put and show the "You offered"
                  // state (and, for an offer accepted on the spot, the
                  // updated listings); closing here used to navigate away.
                  if (isPageMode) {
                    setOffersReload(n => n + 1);
                    onRefresh && onRefresh();
                  } else {
                    onClose();
                  }
                } finally { offerBusyRef.current = false; setOfferBusy(false); }
              }
            }, offerBusy ? 'Sending…' : needsOfferUrl && !myLive ? 'Save trade URL & send offer' : 'Send Offer'),
              whyDisabled && !offerBusy && h('span', { className: 'offer-drawer-why', 'data-testid': 'offer-why-disabled' }, whyDisabled));
          })()
        ),
        // What an accepted offer does. It is not a reservation: the seller's
        // accept runs the purchase at the offer price on the spot (the
        // wallet is charged and the escrow trade opens), and an offer whose
        // buyer no longer has the balance at that moment just lapses. The
        // drawer used to say none of this, so a buyer could not know an
        // offer commits money.
        h('div', { className: 'offer-drawer-terms', 'data-testid': 'offer-terms' },
          'If the seller accepts, ', h('strong', null, amt > 0 && !atOrAboveAsk ? fmtUsd(amt) : 'your offer'),
          ' is charged from your wallet at once and an escrow trade opens, the same as Buy now. Keep that much in your balance until they answer.',
          (() => {
            const bal = parseFloat(wallet && wallet.balance);
            if (!me || !Number.isFinite(bal)) return null;
            const short = amt > 0 && !atOrAboveAsk ? missingFor(wallet, amt) : 0;
            const held = promised(wallet);
            return h('span', { className: 'offer-drawer-balance' + (short > 0 ? ' is-short' : '') },
              short > 0
                ? ` Your balance is ${fmtUsd(bal)}${held > 0 ? `, but ${fmtUsd(held)} is held for auctions you're winning` : ''}. You are ${fmtUsd(short)} short: top up before they accept, or the offer lapses.`
                : ` Your balance: ${fmtUsd(bal)}${held > 0 ? ` (${fmtUsd(held)} held for auctions you're winning)` : ''}.`);
          })()),
        // Live math preview chip. Green when auto-accept would fire,
        // amber when the offer is under the seller's maxDiscount or
        // the amount is blank/invalid, red when at/above ask.
        belowAskPct != null && h('div', { className: 'offer-drawer-math ' + (atOrAboveAsk ? 'is-down' : autoAccept ? 'is-up' : '') },
          atOrAboveAsk
            ? `${fmtUsd(amt)} is at or above the asking price (${fmtUsd(ask)}) — use Buy Now instead.`
            : (
                autoAccept
                  ? `${belowAskPct.toFixed(1)}% below ask · save ${fmtUsd(savings)} · at or above seller's auto-accept threshold (${fmtUsd(autoThreshold)}) — may accept instantly.`
                  : `${belowAskPct.toFixed(1)}% below ask · save ${fmtUsd(savings)}${autoThreshold > 0 ? ` · auto-accept at ${fmtUsd(autoThreshold)}` : ''}`
              )
        ),
        offerErr && h('div', { id: 'offer-error-msg', role: 'alert', className: 'wallet-error' }, offerErr)
      );
      })(),
      reportTarget && h(ReportListingDrawer, {
        listing: reportTarget,
        meId: me?.id,
        reasons: reportReasons,
        onCancel: () => { dropKeptReport(); setReportTarget(null); },
        onSubmitted: () => { dropKeptReport(); setReportTarget(null); onRefresh && onRefresh(); }
      }),
      // CSFloat parity — Recently Viewed strip as the last section in
      // the item modal, so a buyer who's been browsing 4+ items can hop
      // back to a recent one without leaving the page. Inlined (rather
      // than imported from app.js) to avoid a circular module import.
      // Reads the same `sb_recently_viewed` localStorage key the home
      // rail uses; hides the active item so the strip points outward.
      (() => {
        let recent = [];
        try { recent = JSON.parse(localStorage.getItem('sb_recently_viewed') || '[]'); } catch (_) {}
        const visible = (recent || []).filter(r => !item?.id || String(r.id) !== String(item.id));
        if (visible.length < 4) return null;
        return h('section', { className: 'recently-viewed' },
          h('h2', { className: 'recently-viewed-head' },
            'Recently viewed'
          ),
          h('div', { className: 'recently-viewed-rail' },
            visible.slice(0, 12).map(it => h('a', {
              key: it.id,
              href: '/item/' + it.id,
              className: 'recently-viewed-card',
              onClick: followInternalLink
            },
              // Hidden from screen readers: the card's name text follows. ItemImage
              // shows the category glyph when the image fails to load.
              h('div', { className: 'recently-viewed-thumb', 'aria-hidden': 'true' },
                it.imageUrl
                  ? h(ItemImage, { item: it, variant: 'thumb' })
                  : h('div', { className: 'recently-viewed-glyph' },
                      ({Hats:'◈',Jackets:'▲',Shirts:'■',Pants:'▮',Gloves:'◉',Boots:'▼',Accessories:'◆',Workshop:'❖'})[it.category] || '—')
              ),
              h('div', { className: 'recently-viewed-name' }, it.name),
              h('div', { className: 'recently-viewed-price' },
                // lowestPrice 0.00 (not null) for unlisted items rendered "$0.00"
                // (reads as free) — require > 0, else "—".
                (it.lowestPrice != null && parseFloat(it.lowestPrice) > 0) ? [itemBidTag(it), fmt(it.lowestPrice)] : '—')
            ))
          )
        );
      })()
    ),
    /* Image lightbox — full-viewport overlay opened by the magnifier
       button on the item-detail image. Click backdrop or the close X to
       dismiss; Escape + Tab focus-trap handled by useDialogA11y(lightboxRef). */
    isPageMode && zoomOpen && h('div', {
      ref: lightboxRef,
      className: 'item-lightbox',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': item?.name ? `${item.name} — full size image` : 'Item image at full size',
      onClick: () => setZoomOpen(false)
    },
      h('button', {
        type: 'button',
        className: 'item-lightbox-close',
        onClick: (e) => { e.stopPropagation(); setZoomOpen(false); },
        'aria-label': 'Close full-size image'
      }, '✕'),
      h('div', { className: 'item-lightbox-frame' + (zoomNear ? ' is-near' : ''), ref: zoomFrame,
        onClick: (e) => { e.stopPropagation(); toggleNear(e); },
        // A mouse moves the picture by moving over it; a finger drags it.
        onMouseMove: (e) => { if (zoomNear) lookAt(e.clientX, e.clientY); } },
        h(ItemImage, { item, variant: 'hero' })
      ),
      h('div', { className: 'item-lightbox-cap' }, item?.name || 'Item'),
      h('button', { type: 'button', className: 'btn btn-sm',
        onClick: (e) => { e.stopPropagation(); toggleNear(null); } }, zoomNear ? 'Zoom out' : 'Zoom in')
    ),
    // CSFloat-1:1 — Buy Now confirm step. Reuses the cart checkout's
    // `cart-confirm-*` styling so the single-item dialog matches the
    // cart confirm dialog 1:1. Renders only while `buyConfirm` is set;
    // the three buy buttons open it via requestBuy(), and "Confirm
    // purchase" calls the SAME onBuy() the direct buttons used to call —
    // the fee model is untouched, this only inserts a review step.
    buyConfirm && (() => {
      const bc = buyConfirm;
      const price = parseFloat(bc.price) || 0;
      const confirmItem = bc.item || item;
      const buyConfirmRow = (listings || []).find(l => l && l.id === bc.listingId) || cheapestBuyNow;
      const buyConfirmIsHouse = !!buyConfirmRow && buyConfirmRow.sellerUserId === null;
      // A person's listing is delivered by Steam trade offer to the buyer's
      // trade URL, and the server refuses the purchase without one
      // (TRADE_URL_MISSING). House listings are delivered in-platform.
      const needsTradeUrl = !!me && !buyConfirmIsHouse && !!buyConfirmRow
        && buyConfirmRow.sellerUserId != null
        && !(me.tradeUrl && String(me.tradeUrl).trim());
      // Said before the press, not after it.
      const missing = me && !paused ? missingFor(wallet, price) : 0;
      const held = promised(wallet);
      const closed = depositsClosedText(wallet);
      return h('div', {
        className: 'cart-confirm-backdrop',
        onClick: () => closeBuyConfirm()
      },
        h('div', {
          ref: buyConfirmRef,
          className: 'cart-confirm-panel',
          onClick: (e) => e.stopPropagation(),
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': 'buy-confirm-title'
        },
          h('div', { className: 'cart-confirm-title', id: 'buy-confirm-title' }, 'Confirm purchase'),
          // A person's listing says it all under the item (DeliveryBrief).
          buyConfirmIsHouse && h('div', { className: 'cart-confirm-sub' },
            'Review your purchase. Your wallet is charged the listing price and the item is added to your Platform Inventory.'),
          // Item row — image + name, mirroring csfloat's confirm dialog
          // which shows what you're about to buy at the top.
          h('div', { className: 'buy-confirm-item' },
            h('div', { className: 'plate' },
              h(ItemImage, { item: confirmItem, variant: 'thumb' })),
            h('div', null,
              h('div', { className: 'buy-confirm-name' }, confirmItem?.name || 'Item'),
              confirmItem?.category && h('div', { className: 'item-sub' }, confirmItem.category)
            )
          ),
          // "An escrow trade opens with the seller" names a mechanism and
          // answers neither question a buyer has at this moment: what do I
          // get, and when. The multi-item cart confirm has said so since the
          // delivery-expectation fix; this single-item path — the common one
          // — did not, so the same purchase made two ways described itself
          // two different ways. Resolve the listing so the line reflects the
          // row actually being bought (an Active Listings row may not be the
          // cheapest one), and fall back to the cheapest BUY_NOW the rail
          // targets when the id is not in the array.
          (() => {
            const row = (listings || []).find(l => l && l.id === bc.listingId) || cheapestBuyNow;
            return h(DeliveryExpectation, {
              // `undefined` when no row resolved — NOT null. Null is the
              // platform's own inventory and would print a confident
              // "nothing to wait on" about a listing we failed to look up.
              sellerUserId: row ? row.sellerUserId : undefined,
              days: deliveryDays,
              confirmDays: tradePolicy?.buyerConfirmDays,
              compact: true
            });
          })(),
          missing > 0 && h('div', { className: 'item-note is-bad', 'data-testid': 'buy-confirm-short' },
            h('span', null, h('strong', null, 'Not enough balance. '),
              `You have ${fmt(wallet.balance)}. ${held > 0 ? `${fmt(held)} is held for auctions you're winning. ` : ''}`,
              closed || `${fmt(missing)} is missing. ${depositWhy(wallet, missing) ? depositWhy(wallet, missing) + ' ' : ''}Add it, then come back here to finish. Nothing is bought until you confirm.`)),
          paused && h('div', { className: 'item-note is-bad', 'data-testid': 'buy-confirm-paused' }, paused),
          // Asked before the money is paid in, not after.
          !(missing > 0 && closed) && !paused && needsTradeUrl && h(TradeUrlField, { value: confirmTradeUrl, error: confirmTradeUrlErr,
            onChange: (v) => { setConfirmTradeUrl(v); setConfirmTradeUrlErr(''); } }),
          // Only what this click charges. Trade Protection is offered on the trade
          // afterwards, with its terms (trade-protection.js): it can't be chosen here.
          h('div', { className: 'cart-confirm-row' },
            h('div', null, 'Item price'),
            h('div', { className: 'cart-confirm-amt' }, fmt(price))),
          h('div', { className: 'cart-confirm-total' },
            h('div', null,
              h('div', { className: 'cart-confirm-total-label' }, 'Total charged to wallet'),
              !buyConfirmIsHouse && h('div', { className: 'cart-confirm-total-hint' }, 'Seller receives price minus 2% platform fee after confirmed delivery.'),
              me && wallet && !paused && !(missing > 0) && h('div', { className: 'cart-confirm-total-hint', 'data-testid': 'buy-confirm-balance' },
                'Your balance: ', h('strong', null, fmt(wallet.balance)),
                held > 0 ? ` (${fmt(held)} held for auctions you're winning)` : '',
                '. After this: ', h('strong', null, fmt((Math.round(wallet.balance * 100) - Math.round(price * 100)) / 100)), '.')
            ),
            h('div', { className: 'cart-confirm-total-amt' }, fmt(price))
          ),
          approxNote(price) && h('div', { className: 'cart-confirm-total-hint', 'data-testid': 'buy-confirm-approx' }, approxNote(price)),
          h('div', { className: 'cart-confirm-actions' },
            h('button', {
              className: 'btn btn-ghost',
              // Always allow back-out, even mid-purchase (customer-readiness
              // BLOCKER): disabling Cancel on busy trapped the user when a
              // request hung. The Confirm guard below still blocks double-submit.
              onClick: () => closeBuyConfirm()
            }, buyConfirmBusy || paused || (missing > 0 && closed) ? 'Close' : 'Cancel'),
            paused ? null : missing > 0 ? !closed && h('button', {
              className: 'btn btn-accent',
              disabled: urlBusy || (needsTradeUrl && !confirmTradeUrl.trim()),
              title: needsTradeUrl && !confirmTradeUrl.trim() ? 'Paste your Steam trade URL first' : undefined,
              onClick: async () => {
                if (urlBusyRef.current) return;
                urlBusyRef.current = true; setUrlBusy(true);
                try {
                  // Refused, or the dialog closed meanwhile: stay here.
                  if (needsTradeUrl && (!await saveConfirmUrl() || !buyConfirmRef.current)) return;
                } finally { urlBusyRef.current = false; setUrlBusy(false); }
                setBuyConfirm(null);
                const row = bc.listingId === cheapestBuyNow?.id ? '' : `?listing=${bc.listingId}`;
                onTopUp({ href: `/item/${confirmItem?.id}${row}`, label: confirmItem?.name || 'the item', listingId: bc.listingId, price });
              }
            }, `${needsTradeUrl ? 'Save trade URL & add' : 'Add'} ${fmt(depositFor(wallet, missing))}`) : h('button', {
              className: 'btn btn-accent',
              disabled: buyConfirmBusy || (needsTradeUrl && !confirmTradeUrl.trim()),
              title: needsTradeUrl && !confirmTradeUrl.trim() ? 'Paste your Steam trade URL first' : undefined,
              onClick: async () => {
                // SYNCHRONOUS re-entrancy latch on a MONEY action. Checking the
                // async `buyConfirmBusy` STATE left a double-click window: both
                // clicks fire in one React batch before the setBuyConfirmBusy(true)
                // re-render lands, both see false, both POST the purchase ->
                // DOUBLE CHARGE. The ref flips immediately, so the 2nd click is
                // blocked at once. Mirrors the Make Offer button's offerBusyRef.
                // (frontend-audit fix — CRITICAL)
                if (buyConfirmBusyRef.current) return;
                buyConfirmBusyRef.current = true;
                setBuyConfirmBusy(true);
                let keepOpen = false;
                try {
                  // Save the trade URL first. If the server refuses it (not a
                  // trade URL, or not this Steam account's), stay in the
                  // dialog with its reason: nothing has been charged yet.
                  if (needsTradeUrl && !await saveConfirmUrl()) { keepOpen = true; return; }
                  // Fire the EXISTING purchase function the direct buy
                  // buttons used. We only inserted a confirm step in
                  // front — nothing about what executes is changed.
                  triedRef.current = bc.listingId;
                  await onBuy(bc.listingId, bc.price);
                } finally {
                  buyConfirmBusyRef.current = false;
                  setBuyConfirmBusy(false);
                  if (!keepOpen) setBuyConfirm(null);
                }
              }
            }, buyConfirmBusy ? 'Confirming…'
               : needsTradeUrl ? `Save trade URL & buy · ${fmt(price)}`
               : `Confirm purchase · ${fmt(price)}`)
          ),
          closeX(() => closeBuyConfirm())
        )
      );
    })()
  );
}


function ReportListingDrawer({ listing, reasons, onCancel, onSubmitted, meId }) {
  // Batch 1167 — Escape + focus trap + restore-focus via useDialogA11y.
  // The drawer's `selectRef.current.focus()` below still grabs initial
  // focus on the reason picker (useDialogA11y's autofocus is a no-op
  // when something else already owns focus), but useDialogA11y keeps
  // Tab inside the drawer and restores focus to the row's Report
  // button on close. Replaces the old useEscapeToClose call.
  //
  // Parents pass `onCancel: () => setX(null)` — a fresh closure on
  // every render. Wrapping the prop in a ref-backed stable callback
  // keeps useDialogA11y mounted continuously through parent re-renders
  // (otherwise the focus trap would tear down + rebuild on every
  // re-render and prematurely steal focus back to the trigger).
  const panelRef = useRef(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  // Escape must not close the drawer mid-submit, same as the Cancel button.
  const busyRef = useRef(false);
  const stableCancel = useCallback(() => { if (!busyRef.current) onCancelRef.current && onCancelRef.current(); }, []);
  useDialogA11y(panelRef, stableCancel);
  // 2026-05-20 — seed `reason` from the first server-supplied reason
  // rather than a hard-coded string. The <select> options come from the
  // fetched `reasons` list; if that list doesn't contain the literal
  // 'Suspicious pricing' the select rendered its own first option while
  // `reason` state still held the stale hard-coded value — so submit
  // sent a reason the reporter never saw selected. Effect below also
  // corrects the value if `reasons` resolves after this first render.
  const [reason, setReason] = useState(() => listing.__keptReason ||
    ((Array.isArray(reasons) && reasons.length > 0) ? reasons[0] : 'Suspicious pricing'));
  const [note, setNote]     = useState(listing.__keptNote || '');
  const [busy, setBusy]     = useState(false);
  busyRef.current = busy;
  const [err, setErr]       = useState('');
  const [done, setDone]     = useState('');
  const MAX_NOTE = 500;
  // Keep `reason` consistent with the available options. Runs when the
  // reasons list changes (e.g. arrives async); leaves a valid current
  // selection untouched so the user's pick isn't clobbered.
  useEffect(() => {
    if (Array.isArray(reasons) && reasons.length > 0 && !reasons.includes(reason)) {
      setReason(reasons[0]);
    }
  }, [reasons]);
  // Batch 909 — autofocus the Reason select on mount so the reporter
  // can arrow-key + Enter or just Tab straight into the details box
  // without fishing for the first control.
  const selectRef = useRef(null);
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      try { selectRef.current?.focus({ preventScroll: true }); } catch (_) {}
    });
    return () => cancelAnimationFrame(id);
  }, []);
  // Track the success-toast → onSubmitted handoff timer so we can cancel
  // it on unmount. Pre-fix, if a user closed the drawer (or navigated
  // away) inside the 1.5s "Report received" delay, the timeout still
  // fired onSubmitted on an unmounted drawer — re-opening the parent's
  // ReportTarget state from a stale callback and stomping focus.
  const submittedTimerRef = useRef(null);
  useEffect(() => () => {
    if (submittedTimerRef.current) {
      clearTimeout(submittedTimerRef.current);
      submittedTimerRef.current = null;
    }
  }, []);
  const submit = async () => {
    if (!reason) { setErr('Pick a reason first'); return; }
    if (busyRef.current) return;
    setErr(''); setBusy(true); busyRef.current = true;
    try {
      const res = await sendKept('sb_report_listing_unsent', { listingId: listing.id, uid: meId, reason, note },
        () => reportListing(listing.id, reason, note));
      if (res && (res.error || res.code)) {
        setErr(res.message || res.error);
        return;
      }
      setDone(res.thanks || 'Report received. Thanks — an admin will review it.');
      submittedTimerRef.current = setTimeout(() => {
        submittedTimerRef.current = null;
        onSubmitted();
      }, 1500);
    } catch (e) {
      setErr('Something went wrong. Try again.');
    } finally { setBusy(false); }
  };
  // One whose answer was lost turned out to be filed.
  useMoneySettled((_, { sb_report_listing_unsent: sent }) => {
    if (sent?.listingId === listing.id && sent.reason === reason && sent.note === note) onSubmitted();
  });
  return h('div', {
    className: 'cart-confirm-backdrop',
    onClick: () => !busy && onCancel()
  },
    h('div', {
      ref: panelRef,
      className: 'cart-confirm-panel',
      onClick: e => e.stopPropagation(),
      role: 'dialog',
      'aria-modal': true,
      'aria-labelledby': 'report-listing-title-' + listing.id
    },
      h('div', { id: 'report-listing-title-' + listing.id, className: 'cart-confirm-title' }, 'Report listing'),
      h('div', { className: 'cart-confirm-sub' },
        `Listing #${listing.id} · ${listing.sellerName || 'Seller'} · ${fmt(listing.price)}`),
      // Inset like the form it replaces, and announced: the Submit button
      // that had focus is gone, so nothing else said the report went in.
      done
        ? h('div', { className: 'dlg-body' }, h('div', { role: 'status', className: 'acct-note ok', style: { textAlign: 'center' } }, done))
        : h('div', { className: 'dlg-body' },
            h('div', { className: 'dlg-label' }, 'Reason'),
            h('select', {
              ref: selectRef,
              className: 'price-input',
              'aria-label': 'Reason',
              value: reason,
              onChange: e => setReason(e.target.value),
              disabled: busy
            }, reasons.map(r => h('option', { key: r, value: r }, r))),
            h('div', { className: 'dlg-label dlg-label-row' },
              h('span', null, 'Details (optional)'),
              h('span', { className: 'dlg-count' }, `${note.length}/${MAX_NOTE}`)
            ),
            h('textarea', {
              className: 'price-input',
              'aria-label': 'Optional moderator note',
              placeholder: 'Add any extra context that would help moderators. Ctrl+Enter submits.',
              value: note,
              maxLength: MAX_NOTE,
              onChange: e => setNote(e.target.value),
              onKeyDown: (e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !busy) {
                  e.preventDefault(); submit();
                }
              },
              // Read-only, not disabled: Ctrl+Enter sends from here, and a
              // disabled box dropped focus to the page when the send failed.
              readOnly: busy
            }),
            err && h('div', { className: 'wallet-error', role: 'alert' }, err),
            h('div', { className: 'dlg-actions' },
              h('button', { className: 'btn btn-ghost', disabled: busy, onClick: onCancel }, 'Cancel'),
              h('button', { className: 'btn btn-accent', 'aria-disabled': busy || undefined, onClick: submit },
                busy ? 'Submitting…' : 'Submit report')
            )
          ),
      closeX(onCancel, busy)
    )
  );
}

// A Steam name of only zero-width or filler characters (U+3164 is the usual
// "blank name") drew an empty heading; show it as no name instead.
export const shownName = (name, fallback) =>
  String(name || '').replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim() ? name : fallback;

// Keys of the bulk and per-row toggles in flight (unfollow/unblock all,
// My Stall hide and cancel all).
export const bulkInFlight = new Set();

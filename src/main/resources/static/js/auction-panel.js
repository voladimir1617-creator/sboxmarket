// The bid panel of an item page and its other copies up for auction. In a file
// of its own so the item page does not wait for csfloat-modals.js.
import { askConfirm } from './ask.js';
import {
  h, useState, useEffect, useCallback, useRef, fmt, timeAgo, guestGate, promised, walletChanged, toast, currencySymbol,
  approxNote, parseMoneyInput, moneyInputError, noteServerClock, serverNow, bidTag, biddingShown, depositsClosedText, TopUpLink, ReactDOM
} from './utils.js';
import { Sparkline, MaterialIcon, LineIcon, TradeUrlField, destinationWord } from './primitives.js';
import {
  fetchListingsForItem, fetchBidHistory, placeBid, changeCap, fetchActiveBids, fetchMyBotCustody, setTradeUrl
} from './api.js';

// Literal USD for amounts that sit beside a USD-only input (the buy-order
// max price); fmt() converts to the display currency.
export const fmtUsd = (v) => '$' + (Math.round((Number(v) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// What an order at `max` would buy at once: `floor`, the cheapest Buy Now copy
// that is not the buyer's own, and `prices`, every copy at or under `max`,
// cheapest first. Null when it can't be read. Creating, editing and resuming
// all ask this, so none of them spends money the buyer was not told about.
// Not `lowestPrice`: that also counts auctions, which an order never buys.
export async function buyableNow(itemId, meId, max) {
  if (itemId == null) return null;
  try {
    const asks = (await fetchListingsForItem(itemId))
      .filter(l => l && l.listingType !== 'AUCTION' && l.sellerUserId !== meId)
      .map(l => parseFloat(l.price))
      .filter(n => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
    return { floor: asks.length ? asks[0] : NaN, prices: asks.filter(n => n <= max) };
  } catch (_) { return null; }
}
/** Why a max at or over the cheapest copy is refused, or null when it is under it. */
export const maxOverFloor = (max, floor) => (Number.isFinite(floor) && floor > 0 && max >= floor
  ? `Your max (${fmtUsd(max)}) is at or above the cheapest copy (${fmtUsd(floor)}) — just buy now instead.` : null);

/** Where the copy goes and what covers the buyer, in one line with the price and
 *  the button. A copy SkinBox holds is handed over on payment, so nothing waits
 *  in escrow; that it can't be moved to Steam is what its buyer must know. */
export function EscrowLine({ sellerUserId }) {
  if (sellerUserId === undefined) return null;
  return h('a', { className: 'trust-badge item-escrow', 'data-testid': 'escrow-line', href: '/faq' },
    h(LineIcon, { name: sellerUserId === null ? 'home' : 'out', size: 14 }),
    destinationWord(sellerUserId), ' · ', sellerUserId === null ? "Can't be moved to Steam" : 'Payment held in escrow');
}

export function dayLabel(d) {
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  const same = (a, b) => a.getFullYear() === b.getFullYear() &&
                         a.getMonth() === b.getMonth() &&
                         a.getDate() === b.getDate();
  if (same(d, today)) return 'Today';
  if (same(d, yest))  return 'Yesterday';
  // An older year is named: last December's rows read as days still to come.
  return d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
}

const fmtTime = (ms) => {
  if (ms <= 0) return 'Ended';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400);
  const h_ = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d${h_ ? ` ${h_}h` : ''}${m ? ` ${m}m` : ''}`;
  return `${String(h_).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
};

/**
 * Which copy of the item the bid panel is on, when several are up for auction.
 * Only a press here (or on a listing row) moves the panel to another copy.
 * A copy the viewer has a live bid on says how that bid stands; the one on
 * show leaves that to its own panel, which follows the auction live.
 */
export function AuctionCopies({ auctions, shownId, me, onPick }) {
  const [now, setNow] = useState(serverNow());
  const [mine, setMine] = useState([]);
  useEffect(() => {
    const id = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    if (!me?.id) { setMine([]); return; }
    let alive = true;
    const read = () => {
      if (document.hidden) return;
      fetchActiveBids().then(rows => { if (alive && rows) setMine(rows); }).catch(() => {});
    };
    read();
    const id = setInterval(read, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, [me?.id, shownId]);
  const bidOn = Object.fromEntries(mine.map(b => [b.listingId, b]));
  // Soonest to end first: by price they would change places with every bid.
  const rows = [...auctions].sort((a, b) => (a.expiresAt || 0) - (b.expiresAt || 0) || a.id - b.id);
  const shown = rows.filter((l, i) => i < 6 || l.id === shownId || bidOn[l.id]);
  return h('div', { className: 'auction-copies', role: 'group', 'aria-label': 'Copies up for auction', 'data-testid': 'auction-copies' },
    h('p', { className: 'item-sub' },
      rows.length === 1 ? '1 copy is up for auction.' : `${rows.length} copies are up for auction. Each has its own bids and end time.`),
    h('div', { className: 'dk-chips' }, shown.map(l => {
      const bid = l.id === shownId ? null : bidOn[l.id];
      return h('button', {
        key: l.id, type: 'button',
        className: 'price-suggest-chip' + (l.id === shownId ? ' active' : ''),
        'aria-pressed': l.id === shownId,
        onClick: () => onPick(l.id)
      },
        h('span', { className: 'price-suggest-chip-label' }, `#${l.id}`),
        h('span', { className: 'price-suggest-chip-amt' }, bidTag(l), fmt(l.currentBid || l.price)),
        h('span', { className: 'price-suggest-chip-label' }, fmtTime((l.expiresAt || 0) - now)),
        h('span', { className: 'price-suggest-chip-label' }, destinationWord(l.sellerUserId)),
        bid && h('span', { className: 'price-suggest-chip-amt' }, bid.status === 'WINNING' ? "You're winning" : 'Outbid'));
    })),
    shown.length < rows.length && h('p', { className: 'item-sub' },
      `${rows.length - shown.length} more in Active listings below.`));
}

// One-tap raises that fit the price: +$5 on a $0.75 item was no quick step.
export const bidSteps = (p) =>
  p < 5 ? [0.10, 0.25] : p < 10 ? [0.50, 1] : p < 50 ? [1, 2.50] : p < 100 ? [2.50, 5] :
  p < 250 ? [5, 10] : p < 1000 ? [10, 25] : p < 5000 ? [50, 100] : [100, 500];

// ── Auction bid panel — embeds inside ItemModal for AUCTION listings ──
// `copyName` ("#42") is given when the item has several auctions: what the
// panel says about the viewer's bid then names the copy it is about.
// `buyNow` is the cheapest other copy the viewer could buy outright.
// `bids` is this auction's bid list when the page has just read it: the
// viewer's "top bidder" or "outbid" line is then there from the first paint
// instead of pushing the bid form down a moment later.
export function AuctionBidPanel({ listing, me, meCheck = 'done', onRetryMe, wallet, onTopUp, onMeChanged, onPlaced, onLive, copyName, buyNow, phoneBar, onForm, bids }) {
  const known = bids && bids.id === listing?.id && Date.now() - bids.at < 5000 ? bids.rows : null;
  const [history, setHistory] = useState(known || []);
  // The first answer is in, good or bad: until then the bids' place is kept.
  const [histRead, setHistRead] = useState(!!known);
  const [amount, setAmount]   = useState('');
  const [maxAmount, setMax]   = useState('');
  const [busy, setBusy]       = useState(false);
  // Sync re-entrancy latch — submit() calls setBusy AFTER its await(placeBid),
  // so a rapid double-click fires the bid twice before the disable lands.
  // Auto-resets via the per-render busyRef sync after setBusy(false).
  const busyRef = useRef(busy); busyRef.current = busy;
  const [err, setErr]         = useState('');
  const [shortRefused, setShortRefused] = useState(false);  // `err` is about the balance
  const [urlDraft, setUrlDraft] = useState('');
  const [urlErr, setUrlErr]   = useState('');
  const [now, setNow]         = useState(serverNow());
  // Mirror of the server-side listing state. Refreshed every 8s so
  // remote bids + anti-snipe expiresAt extensions show up for viewers
  // who didn't place the last bid. Falls back to the prop on first
  // render; once we've seen a refresh the live copy wins.
  const [live, setLive]       = useState(listing);
  // Mirror `live` into a ref so the SSE effect's isTerminal() can read the
  // freshest listing WITHOUT live?.status/live?.expiresAt in its dep array —
  // those deps tore the EventSource down + reopened it on every soft-close
  // bid, dropping events in the hottest window (audit P2). Same pattern as
  // busyRef above.
  const liveRef = useRef(live); liveRef.current = live;
  // The closing event beat the final bid list: keep asking until it is read.
  const unsettledRef = useRef(false);
  // Audit fix — `live` was seeded from `listing` only on first mount, so
  // if the parent swapped the prop to a different auction (e.g. user
  // navigated /item/A → /item/B without remounting the panel) the panel
  // kept rendering A's expiresAt/currentBid until the SSE/polling cycle
  // refreshed it ~50ms–8s later. Re-seed when the listing id changes so
  // a prop change is reflected immediately instead of showing the wrong
  // auction for a beat.
  useEffect(() => {
    setLive(listing);
    setExtendedUntil(0);
  }, [listing?.id]);
  // Transient "Auction extended by ~30s" banner shown when we detect a
  // positive jump in expiresAt relative to the last observed value.
  // Set to a UTC ms "show until" target; unset once the clock passes.
  const [extendedUntil, setExtendedUntil] = useState(0);
  // Bid-history "show all" toggle. Default-collapsed to 8 rows so a
  // long-running auction doesn't flood the panel; any row count above 8
  // gets a "Show all N bids" expand button.
  const [showAllHistory, setShowAllHistory] = useState(false);
  // Busy flag for the "cancel auto-bid" action. Declared up here with
  // the other hooks — it must run on EVERY render. It previously sat
  // below the `if (!listing ...) return null` early-return, so a render
  // for a non-AUCTION / null listing skipped this useState while an
  // auction render ran it, tripping React's "rendered fewer hooks than
  // expected" crash (Rules of Hooks).
  const [cancellingCap, setCancellingCap] = useState(false);
  // Phones: the bid form starts more than a screen down. A slim bar keeps the
  // bid, the clock and a way to the form in reach until the form shows.
  const [formEl, setFormEl] = useState(null);
  const [formOut, setFormOut] = useState(false);
  useEffect(() => { onForm?.(formEl); }, [formEl]);
  useEffect(() => {
    if (!phoneBar || !formEl || typeof IntersectionObserver === 'undefined') { setFormOut(false); return; }
    const io = new IntersectionObserver((seen) => setFormOut(!seen[seen.length - 1].isIntersecting), // the latest of a batch
      // The header above; the tab bar, this bar and one field below.
      { rootMargin: '-58px 0px -214px 0px' });
    io.observe(formEl);
    return () => io.disconnect();
  }, [formEl, phoneBar]);

  // Mounted guard for the two-await load() chain below. The SSE handler
  // + 8-60s polling fallback call load() throughout the panel's life,
  // and closing the ItemModal mid-fetch used to fire setHistory/setLive
  // on an unmounted component (React's "state update on unmounted"
  // warning, and the stale fetch result was wasted anyway). Ref instead
  // of `let alive` because load is a useCallback shared across multiple
  // call sites — we need one liveness signal that all of them honour.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Reads overlap (a poll, the stream, the viewer's own bid). One that started
  // before a bid but answered after it told the new leader "You were outbid".
  const histSeq = useRef({ asked: 0, shown: 0 });
  // While it is open this panel tells the viewer of a rival's bid; afterwards
  // the bell does, from the last bid shown here on.
  const newestBid = useRef(0);
  useEffect(() => {
    const id = listing?.id;
    if (!id) return;
    newestBid.current = 0;
    biddingShown.set(id, Infinity);
    return () => { biddingShown.set(id, newestBid.current); };
  }, [listing?.id]);
  const readHistory = useCallback(async () => {
    const seq = ++histSeq.current.asked;
    const hist = await fetchBidHistory(listing.id);
    if (mountedRef.current) setHistRead(true);
    // A failed poll keeps the bids already read: emptied, the leader lost
    // the "You're the top bidder" banner until the next good one.
    if (!mountedRef.current || !Array.isArray(hist) || seq < histSeq.current.shown) return;
    histSeq.current.shown = seq;
    setHistory(hist);
    newestBid.current = Math.max(0, ...hist.map(b => b.createdAt || 0));
  }, [listing?.id]);
  const load = useCallback(async () => {
    if (!listing?.id) return;
    await readHistory();
    if (!mountedRef.current) return;
    // Poll the listing itself — its expiresAt and currentBid both
    // change server-side without a placeBid on this tab (remote
    // bidders, sweeper). Without this the panel showed stale data
    // until the user placed their own bid.
    try {
      const fresh = await (await import('./api.js')).fetchListingById(listing.id, { fresh: true });
      if (!mountedRef.current) return;
      if (fresh && fresh.id === listing.id) {
        setLive(prev => {
          // An ended auction never runs again. This answer was on its way when
          // the closing event came, and put the old clock back on the page.
          if (fresh.status === 'ACTIVE' && ['SOLD', 'EXPIRED', 'CANCELLED'].includes(prev?.status)) return prev;
          const prevExpires = prev?.expiresAt ?? listing.expiresAt;
          if (fresh.expiresAt != null && prevExpires != null &&
              fresh.expiresAt > prevExpires + 500) {
            // Soft-close extension detected. Flash the banner for 8s.
            setExtendedUntil(serverNow() + 8000);
          }
          // Monotonic merge: this REST poll may have STARTED before a newer SSE
          // 'bid' event already merged a higher bid. Blindly returning `fresh`
          // would regress currentBid/expiresAt/bidCount to the pre-bid snapshot
          // right at auction close. If fresh is older (lower bidCount), keep the
          // live bid fields and take only the non-bid columns from fresh. (audit P2)
          const pBid = prev?.bidCount ?? -1;
          const fBid = fresh.bidCount ?? -1;
          // expiresAt is monotonic FORWARD within a listing (soft-close only
          // extends it). A stale REST poll that started before an SSE soft-close
          // carries the SAME bidCount but a LOWER expiresAt — so guarding only on
          // bidCount (fBid < pBid) let such a poll clobber the extension when the
          // counts were equal. Protect expiresAt independently: never regress it
          // backward, regardless of bidCount. (self-review fix)
          const keepExpires = (prev && prev.expiresAt != null &&
            (fresh.expiresAt == null || prev.expiresAt > fresh.expiresAt)) ? prev.expiresAt : fresh.expiresAt;
          if (prev && fBid < pBid) {
            return {
              ...fresh,
              currentBid:        prev.currentBid,
              bidCount:          prev.bidCount,
              expiresAt:         keepExpires,
              status:            prev.status ?? fresh.status,
            };
          }
          return { ...fresh, expiresAt: keepExpires };
        });
      }
    } catch (_) { /* stay on the old copy */ }
  }, [listing?.id]);
  useEffect(() => { load(); }, [load]);

  // Live bid stream via SSE — replaces the previous 8-second polling
  // loop for the hot path. The backend fires AuctionBidPlacedEvent on
  // every placeBid/buyNowAuction after commit; AuctionEventBus fans it
  // out to /api/bids/stream/<listingId>. Clients merge the payload into
  // the `live` listing mirror instantly (typical latency ~50ms) instead
  // of waiting up to 8s for the next poll — critical near auction close
  // and for soft-close "Auction extended +30s" banners to appear in real
  // time for every viewer, not just the bidder.
  //
  // A slow polling fallback (60s) still runs so a browser / proxy that
  // blocks EventSource (rare but real: some corporate networks, older
  // Safari-in-iframe) still gets fresh bid history + the surrounding
  // listing state. Fallback also covers the case where the SSE endpoint
  // returns a completed stream at over-capacity (>200 subs/listing).
  //
  // Auto-stops once the auction is unambiguously terminal (batch 749):
  // listing.status !== ACTIVE AND expiresAt has elapsed by ~15s.
  useEffect(() => {
    if (!listing?.id) return;
    const lid = listing.id;
    let alive = true;
    const isTerminal = () => {
      const view = liveRef.current || listing;
      const terminal = view && view.status && view.status !== 'ACTIVE';
      const wellPastEnd = view?.expiresAt && (serverNow() > view.expiresAt + 15_000);
      return terminal && wellPastEnd && !unsettledRef.current;
    };

    // --- SSE stream ---------------------------------------------------
    let es = null;
    let sseAlive = false;
    let missedBids = false;
    let lastSeen = 0;      // last word from the stream; it beats every 20 s
    let lastLoad = Date.now();
    let errCount = 0;
    let lastErrAt = 0;
    try {
      if (typeof window !== 'undefined' && 'EventSource' in window) {
        es = new window.EventSource(`/api/bids/stream/${encodeURIComponent(lid)}`);
        es.addEventListener('open', () => {
          sseAlive = true;
          lastSeen = Date.now();
          // The stream doesn't replay: read what was bid while it was down.
          if (missedBids) { missedBids = false; lastLoad = Date.now(); load(); }
        });
        // This visitor has the auction open in more tabs than the server
        // streams to, and a newer one took this place. Reconnecting would
        // push out the next tab, so this one polls from here on.
        es.addEventListener('replaced', () => {
          sseAlive = false;
          try { es.close(); } catch (_) {}
          es = null;
        });
        es.addEventListener('heartbeat', () => { lastSeen = Date.now(); });
        es.addEventListener('hello', (ev) => {
          try { noteServerClock(JSON.parse(ev.data).now); } catch (_) { /* keep the clock we have */ }
        });
        es.addEventListener('bid', (ev) => {
          if (!alive) return;
          try {
            const data = JSON.parse(ev.data);
            if (!data || data.listingId !== lid) return;
            // Merge event payload into the live listing mirror. Refresh
            // bid history in parallel — the event carries the summary
            // state (currentBid, count, expiresAt) but not the row list.
            setLive(prev => {
              const base = prev || listing;
              const prevExpires = base?.expiresAt ?? null;
              const nextExpires = data.expiresAt != null ? Number(data.expiresAt) : prevExpires;
              if (nextExpires != null && prevExpires != null && nextExpires > prevExpires + 500) {
                setExtendedUntil(serverNow() + 8000);
              }
              return {
                ...base,
                currentBid:        data.currentBid != null ? data.currentBid : base?.currentBid,
                bidCount:          data.bidCount          ?? base?.bidCount,
                expiresAt:         nextExpires,
                status:            data.status            ?? base?.status,
              };
            });
            // Bid-history list refresh — cheap and keeps the panel rows
            // in sync with the summary tick we just applied.
            readHistory().catch(() => {});
          } catch (_) { /* malformed event — ignore */ }
        });
        es.addEventListener('error', () => {
          sseAlive = false;
          missedBids = true;
          // Over-capacity streams (>200 subs/listing) complete server-side
          // immediately, so the browser's auto-reconnect would retry every
          // ~3s forever. After a few RAPID failures, give up on SSE and lean
          // on the polling fallback (which drops to 8s once sseAlive is
          // false). A slow/occasional error still auto-reconnects. (audit P3)
          const now = Date.now();
          errCount = (now - lastErrAt < 5000) ? errCount + 1 : 1;
          lastErrAt = now;
          if (errCount >= 4 && es) { try { es.close(); } catch (_) {} es = null; }
        });
      }
    } catch (_) {
      es = null; sseAlive = false;
    }

    // --- Polling fallback --------------------------------------------
    // Slow interval (60s) when SSE is alive; faster (8s) otherwise so
    // networks that silently block EventSource still get live-ish data.
    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (isTerminal()) return;
      load();
    };
    // One timer that asks whether a read is due. It used to be restarted
    // every 30 s to change pace, so the 60 s read never came round. A stream
    // silent for 50 s (two missed beats) counts as down.
    const intervalId = setInterval(() => {
      const streaming = sseAlive && Date.now() - lastSeen < 50_000;
      if (streaming && Date.now() - lastLoad < 60_000) return;
      lastLoad = Date.now();
      tick();
    }, 8_000);
    const onVis = () => { if (!document.hidden) tick(); };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      alive = false;
      if (es) { try { es.close(); } catch (_) {} }
      clearInterval(intervalId);
      document.removeEventListener('visibilitychange', onVis);
    };
    // NOTE: deliberately NOT depending on live?.status/live?.expiresAt — the
    // EventSource is opened once per listing and lives the whole auction;
    // isTerminal() reads liveRef.current for the freshest state without a
    // teardown+reopen on every soft-close bid. (audit P2)
  }, [load, listing?.id]);

  // The item page quotes this auction outside the panel too (the "another
  // copy" note and its listing row): pass on what the stream or a poll read.
  useEffect(() => {
    if (onLive && live?.id != null) onLive(live);
  }, [onLive, live?.id, live?.currentBid, live?.bidCount, live?.status, live?.expiresAt]);

  // It closed while on screen: the winner's balance and the other copies on
  // the page are read again. The panel itself stays on this auction.
  const wasOpen = useRef(false);
  useEffect(() => {
    if (live?.status === 'ACTIVE') wasOpen.current = true;
    else if (live?.status && wasOpen.current) { wasOpen.current = false; onPlaced && onPlaced(); }
  }, [live?.status]);

  // Tick every second for the countdown timer
  useEffect(() => {
    const id = setInterval(() => setNow(serverNow()), 1000);
    return () => clearInterval(id);
  }, []);

  if (!listing || listing.listingType !== 'AUCTION') return null;

  // Prefer the live-polled copy, but fall back to props for first paint.
  const view = live || listing;
  const remaining = view.expiresAt - now;
  // A seller-cancelled auction keeps its future end time but is no
  // longer ACTIVE; treat it as over so the bid form closes.
  const ended = remaining <= 0 || (!!view.status && view.status !== 'ACTIVE');
  const floor = parseFloat(view.currentBid || view.price);
  // 2026-05-20 audit fix — off-by-one against BidService. The backend's
  // FIRST-bid floor is the starting price EXACTLY (BidService: when
  // `currentBid == null`, minRequired = listing.price); only SUBSEQUENT
  // bids must clear `currentBid + $0.05`. The old unconditional
  // `floor + 0.05` told a buyer on a 0-bid auction the minimum was
  // price+$0.05 and the submit guard below then rejected a perfectly
  // valid first bid placed at the starting price. Split the two cases.
  const hasBid = view.currentBid != null;
  // Price-tiered minimum increment — mirrors BidService.incrementFor exactly
  // so the hint and the submit guard agree with the server (a flat $0.05 hint
  // on a $4,000 bid would let a buyer submit a too-low bid and eat a server
  // rejection). Tiers: <$1 $0.05 / <$10 $0.10 / <$50 $0.25 / <$100 $0.50 /
  // <$250 $1 / <$1k $5 / <$5k $25 / else $100.
  const bidIncrementFor = (p) => {
    p = p || 0;
    if (p < 1)    return 0.05;
    if (p < 10)   return 0.10;
    if (p < 50)   return 0.25;
    if (p < 100)  return 0.50;
    if (p < 250)  return 1;
    if (p < 1000) return 5;
    if (p < 5000) return 25;
    return 100;
  };
  const minNext = (hasBid ? (floor + bidIncrementFor(floor)) : floor).toFixed(2);

  // Auto-bids stop a cent under an open Buy Now price. When the next bid
  // would reach it the server takes no more bids, only Buy Now.
  const buyNowAt = parseFloat(view.buyNowPrice) || 0;
  const onlyBuyNow = buyNowAt > 0 && hasBid && floor < buyNowAt && parseFloat(minNext) >= buyNowAt;

  const onCopy = copyName ? ` on ${copyName}` : '';
  // A SkinBox auction delivers in-platform: no Steam trade, no trade URL.
  const house = view.sellerUserId == null;
  const hasTradeUrl = house || !!(me && me.tradeUrl && String(me.tradeUrl).trim());
  const needsUrl = !!me && !hasTradeUrl && me.id !== view.sellerUserId;
  // The first bid or Buy Now takes the trade URL here, as the Buy dialog does.
  // Both answer true when there is nothing left to ask for.
  const urlTyped = () => {
    if (!needsUrl || urlDraft.trim()) return true;
    setUrlErr('Paste your Steam trade URL first.');
    document.getElementById('bid-tradeurl-input')?.focus();
    return false;
  };
  const saveUrl = async () => {
    if (!needsUrl) return true;
    const res = await setTradeUrl(urlDraft.trim());
    if (!res || res.error || res.code) {
      setUrlErr((res && (res.message || res.error)) || 'That trade URL was not accepted. Check it and try again.');
      return false;
    }
    try { if (onMeChanged) await onMeChanged(); } catch (_) { /* the bid does not depend on it */ }
    return true;
  };
  const urlField = needsUrl && !ended && h(TradeUrlField, { id: 'bid-tradeurl', value: urlDraft, error: urlErr,
    onChange: (v) => { setUrlDraft(v); setUrlErr(''); } });
  const submit = async () => {
    setErr(''); setShortRefused(false);
    if (!me) { setErr('Sign in to bid'); return; }
    const typedCap = !!String(maxAmount || '').trim();
    if (capOnly) {
      if (!typedCap) { setErr(yourAutoCap != null ? 'Type a new auto-bid cap, or a higher bid.' : 'Type an auto-bid cap, or a higher bid.'); return; }
      return submitCap();
    }
    if (moneyInputError(amount)) { setErr(moneyInputError(amount)); return; }
    const a = parseMoneyInput(amount);
    // Bids are typed and sent in USD (the inputs say so); the converted
    // figure is shown alongside for a viewer browsing in another currency.
    if (!a || a < parseFloat(minNext)) {
      setErr(`Minimum bid is ${fmtUsd(minNext)} USD` + (currencySymbol() !== '$' ? ` (≈ ${fmt(minNext)})` : ''));
      return;
    }
    // Auto-bid cap guard. The server only treats maxAmount as an AUTO cap
    // when it's strictly above the bid amount (BidService line 198) —
    // otherwise it silently downgrades to a plain MANUAL bid and the
    // typed cap is discarded. Catch the nonsensical "cap ≤ bid" here so
    // the bidder isn't surprised their proxy-bidder never engages.
    const capNum = typedCap ? parseMoneyInput(maxAmount) : null;
    if (typedCap) {
      if (moneyInputError(maxAmount)) { setErr(moneyInputError(maxAmount)); return; }
      const cap = capNum;
      if (!(cap > 0)) { setErr('Auto-bid cap must be a positive amount, or leave it blank.'); return; }
      if (cap <= a) { setErr(`Your auto-bid cap (${fmtUsd(cap)}) must be above your bid (${fmtUsd(a)}). It is the most we will bid for you.`); return; }
    }
    if (!urlTyped()) return;
    if (busyRef.current) return;
    // $30 on a copy whose twin sells for $0.46 is a slip more often than a plan.
    const top = Math.max(a, capNum || 0);
    if (viewerIsTop) {
      // Nobody is bidding against them: only their own price goes up.
      const lead = fmtUsd(view.currentBid), kept = capNum || (yourAutoCap > a ? yourAutoCap : 0);
      if (!await askConfirm({
        title: 'Raise your own bid?',
        body: `You're already the top bidder at ${lead}. This raises your own price to ${fmtUsd(a)}, though nobody has bid more. ` +
          (yourAutoCap != null ? `Your auto-bid cap of ${fmtUsd(yourAutoCap)} already answers other bids for you.`
            : 'To answer other bids without raising it now, set an auto-bid cap instead.') +
          (buyNow && top > buyNow.price ? ` Another copy can be bought right now for ${fmtUsd(buyNow.price)}.` : ''),
        amount: { label: 'Your bid', value: `${lead} → ${fmtUsd(a)}`, note: kept ? `Auto-bid cap ${fmtUsd(kept)}` : undefined },
        confirmLabel: `Raise to ${fmtUsd(a)}`, cancelLabel: `Stay at ${lead}`
      })) return;
      if (busyRef.current || !mountedRef.current) return;
    } else if (buyNow && top > buyNow.price) {
      if (!await askConfirm({
        title: 'Bid more than the Buy Now price?',
        body: `Another copy${listing.item?.name ? ` of "${listing.item.name}"` : ''} can be bought right now for ${fmtUsd(buyNow.price)}. ` +
          (a > buyNow.price ? `Your bid is ${fmtUsd(a)}${top > a ? `, and your auto-bid can go up to ${fmtUsd(top)}` : ''}.`
            : `Your auto-bid can go up to ${fmtUsd(top)}.`),
        amount: { label: 'Buy Now price of the other copy', value: fmtUsd(buyNow.price) },
        confirmLabel: `Bid ${fmtUsd(a)} anyway`, cancelLabel: 'Go back'
      })) return;
      if (busyRef.current || !mountedRef.current) return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      if (!await saveUrl()) return;
      const res = await placeBid(listing.id, a, capNum);
      if (res.code || res.error) {
        setErr(res.message || res.error);
        setShortRefused(res.code === 'INSUFFICIENT_BALANCE');
        // Lost a same-instant race, or the seller has since taken the
        // auction down: show what is true now, not a form that can't work.
        if (res.code === 'BID_CONFLICT' || res.code === 'NOT_ACTIVE') load();
        return;
      }
      setAmount(''); setMax('');
      // Another bidder's auto-bid cap out-raised this bid on the spot.
      if (res.status === 'OUTBID') {
        toast(res.tied
          ? `Bid ${fmt(a)}${onCopy} placed, but another bidder's auto-bid goes just as high and was there first, so it stays in front. You're outbid.`
          : `Bid ${fmt(a)}${onCopy} placed, but another bidder's auto-bid raised past it. You're outbid.`, 'warn');
        load();
        onPlaced && onPlaced();
        return;
      }
      // Batch 882 — silent bid-placed was disorienting. A buyer
      // clicking "Place bid" and getting no feedback beyond the panel
      // state change couldn't tell the click actually landed. Now a
      // toast confirms with the exact amount + auto-bid cap if set,
      // matching the buy-success personalisation pattern.
      // A leader's earlier cap outlives a blank one (BidService.capForNewBid),
      // so name the cap that really stands.
      const cap = capNum || (viewerIsTop && yourAutoCap) || 0;
      const name = listing?.item?.name;
      const parts = [`Bid ${fmtUsd(a)}`];
      if (name) parts.push(`on "${name}"${copyName ? ` ${copyName}` : ''}`);
      if (cap && cap > a) parts.push(`(auto-bid cap ${fmtUsd(cap)})`);
      // Your own auto-bid can out-raise the previous leader's cap on the
      // spot; the server answers with that higher row. Say where you stand.
      const standing = parseFloat(res.amount);
      const raised = standing > a ? ` Your auto-bid raised you to ${fmtUsd(standing)} to stay on top.` : '';
      toast(parts.join(' ') + ' placed.' + raised, 'ok');
      load();
      onPlaced && onPlaced();
    } finally { setBusy(false); }
  };

  // The leader's cap by itself: the bid stays where it is.
  const submitCap = async () => {
    if (moneyInputError(maxAmount)) { setErr(moneyInputError(maxAmount)); return; }
    const cap = parseMoneyInput(maxAmount), lead = parseFloat(view.currentBid) || 0;
    if (!(cap > lead)) {
      setErr(`Your auto-bid cap must be above your current bid (${fmtUsd(lead)}).` + (yourAutoCap != null ? ' To stop auto-bidding, use "cancel" next to your cap.' : ''));
      return;
    }
    if (busyRef.current) return;
    if (buyNow && cap > buyNow.price && !(cap <= yourAutoCap)) {
      if (!await askConfirm({
        title: 'Set a cap above the Buy Now price?',
        body: `Another copy${listing.item?.name ? ` of "${listing.item.name}"` : ''} can be bought right now for ${fmtUsd(buyNow.price)}. Your auto-bid can go up to ${fmtUsd(cap)}.`,
        amount: { label: 'Buy Now price of the other copy', value: fmtUsd(buyNow.price) },
        confirmLabel: `Set cap ${fmtUsd(cap)} anyway`, cancelLabel: 'Go back'
      })) return;
      if (busyRef.current || !mountedRef.current) return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await changeCap(listing.id, cap);
      if (res.code || res.error) {
        setErr(res.message || res.error);
        setShortRefused(res.code === 'INSUFFICIENT_BALANCE');
        load();
        return;
      }
      setMax('');
      walletChanged(); // what the cap holds
      toast(`Auto-bid cap${onCopy} is now ${fmtUsd(cap)}. Your bid stays at ${fmtUsd(res.amount)}.`, 'ok');
      await load();
    } finally { setBusy(false); }
  };

  // Self-bid awareness — flip the header accent and drop in a status
  // banner so the bidder knows whether they're currently winning, losing,
  // or yet to bid. Anti-sniping soft-close is server-side; this panel
  // just surfaces the state.
  // The listing payload never says who is on top (redacted
  // server-side), so read "am I on top" from the viewer's own bid rows:
  // the leader's live row is WINNING, and the winner's row reads WON.
  const viewerIsTop = !!me && history.some(b =>
    b.bidderUserId === me.id && (b.status === 'WINNING' || b.status === 'WON'));
  // Leading with the bid field empty, the form is about the cap alone.
  const capOnly = viewerIsTop && !String(amount || '').trim();
  const viewerHasBid = history.some(b => b.bidderUserId && me && b.bidderUserId === me.id);
  const viewerIsLosing = viewerHasBid && !viewerIsTop && !ended;
  // A poll reads the bids before the listing, so its current bid can lag them.
  const outbidAt = Math.max(floor, ...history.filter(b => b.mark !== 'WITHDRAWN').map(b => parseFloat(b.amount) || 0));
  // Outbid here: that money is free again, and the wallet read before says it is not.
  const wasTop = useRef(false);
  const outbidRef = useRef(null);
  useEffect(() => {
    if (wasTop.current && !viewerIsTop) {
      walletChanged();
      // The panel's own line says it. Where that is off the screen (a phone at
      // the bid field) or behind something, a message does.
      const line = outbidRef.current, box = line && line.getBoundingClientRect();
      const seen = line && [box.top + 2, box.bottom - 2].every(y => line.contains(document.elementFromPoint(box.left + box.width / 2, y)));
      if (viewerIsLosing && !seen) toast(`You were outbid${listing.item?.name ? ` on "${listing.item.name}"` : ''}${copyName ? ` ${copyName}` : ''}, now ${fmt(outbidAt)}.`, 'warn');
    }
    wasTop.current = viewerIsTop;
  }, [viewerIsTop]);
  // Viewer's own effective auto-bid cap on this auction — the highest
  // maxAmount across any of their own AUTO bids still in the book.
  // Only populated when the viewer is signed in, has bid here, and
  // actually set a cap (manual bids have null maxAmount). Surfaces the
  // value back to the user so they're not guessing "did my $50 cap go
  // through?" — the server-side history already carries their own
  // maxAmount (the redaction only nulls it out for third parties).
  const yourAutoCap = (() => {
    if (!me) return null;
    let best = 0;
    history.forEach(b => {
      // A cap stops when its bidder is outbid, and stays stopped when they lead again.
      if (b.bidderUserId === me.id && b.maxAmount != null && !(viewerIsTop && b.status === 'OUTBID')) {
        const v = parseFloat(b.maxAmount);
        if (Number.isFinite(v) && v > best) best = v;
      }
    });
    // A cap the bidding has reached is spent, for the leader too: the next
    // bid passes them, so "we'll keep you on top up to this amount" misleads.
    const cur = view.currentBid != null ? parseFloat(view.currentBid) : null;
    if (cur != null && best <= cur) return null;
    return best > 0 ? best : null;
  })();
  // What the wallet lacks for the typed bid (or cap), or null.
  const shortOf = (() => {
    if (!me || !wallet) return null;
    // A lower cap promises nothing new.
    if (capOnly && parseMoneyInput(maxAmount) <= yourAutoCap) return null;
    const commit = Math.max(parseMoneyInput(amount) || 0, parseMoneyInput(maxAmount) || 0);
    const bal = parseFloat(wallet.balance) || 0;
    // As the server counts: what backs the viewer's other leading bids is
    // spoken for, the bid they lead here with is replaced.
    const here = viewerIsTop ? Math.max(parseFloat(view.currentBid) || 0, ...history
      .filter(b => b.bidderUserId === me.id && b.kind === 'AUTO' && b.status === 'WINNING').map(b => parseFloat(b.maxAmount) || 0)) : 0;
    const others = histRead ? Math.max(0, promised(wallet) - here) : 0;
    const short = Math.round((commit - bal + others) * 100) / 100;
    return commit > 0 && short > 0 ? { commit, bal, others, short } : null;
  })();
  // The server refused for that same shortage: the note already says it, with the way to add money.
  const shortNote = !!err && shortRefused && !!shortOf;
  const guest = guestGate(me ? 'done' : meCheck, onRetryMe);
  const auctionHadBids = (view.bidCount || 0) > 0 || view.currentBid != null;
  // The ended banner reads the settled outcome, not the clock: until the
  // sweep settles (status still ACTIVE) nothing is won yet, and a settle
  // that fails (winner can't pay, frozen, banned) leaves no WON row.
  const wonRow = history.find(b => b.status === 'WON') || null;
  // Closed, but the bids read so far are from before that (the read failed or
  // is still under way): claiming "no sale" from them told a winner they lost.
  const auctionClosed = !!view.status && view.status !== 'ACTIVE';
  const bidsStale = auctionClosed && auctionHadBids && !wonRow &&
    (histSeq.current.shown === 0 || history.some(b => b.status === 'WINNING' || b.status === 'OUTBID'));
  unsettledRef.current = bidsStale && view.status !== 'CANCELLED';
  const settling = unsettledRef.current || (remaining <= 0 && view.status === 'ACTIVE');
  // Taken down by the seller or staff: its bids read CANCELLED, never LOST.
  // With no bids it reads SOLD back to the seller, as an unsold one does, but
  // it was closed before its end time.
  const cancelled = view.status === 'CANCELLED' ||
    (auctionClosed && !auctionHadBids && (view.soldAt ? view.soldAt < view.expiresAt : remaining > 0)) ||
    (auctionClosed && auctionHadBids && !wonRow && history.length > 0 && history.every(b => b.status === 'CANCELLED'));
  const isSeller = !!me && view.sellerUserId != null && me.id === view.sellerUserId;
  // An unsold item our bot held goes back by Steam trade offer; any other is in
  // the seller's inventory. Nothing is said until the server has answered.
  const unsold = ended && !settling && !cancelled && isSeller && !wonRow;
  const [wentBack, setWentBack] = useState('');
  useEffect(() => {
    setWentBack('');
    if (!unsold) return;
    let alive = true;
    fetchMyBotCustody().then(c => {
      if (!alive || !c) return;
      const back = c.returning.find(r => r.listingId === listing.id);
      setWentBack(back ? back.message
        : c.heldListingIds.includes(listing.id) ? 'Our bot sends the item back to your Steam with a trade offer.'
        : 'The item is back in your inventory.');
    });
    return () => { alive = false; };
  }, [unsold, listing.id]);
  // The viewer led but could not be charged, so a lower bid won, or nobody.
  const ownLost = Math.max(0, ...history.filter(b => me && b.bidderUserId === me.id && b.status === 'LOST').map(b => parseFloat(b.amount) || 0));
  const ownBidFailed = auctionClosed && !cancelled && ownLost > 0 &&
    (wonRow ? ownLost > parseFloat(wonRow.amount) : ownLost >= floor);
  const viewerWon = !!me && !!wonRow && wonRow.bidderUserId === me.id;
  const extensionActive = extendedUntil > now;
  // Distinct bidder count — lets the header read "12 bids · 4 bidders"
  // instead of just "12 bids". One person spamming 12 bids reads very
  // differently to the 4-bidder signal. Redaction preserves stable
  // handles (Bug #14 fix) so anonymous viewers still count correctly.
  const distinctBidders = (() => {
    const set = new Set();
    history.forEach(b => {
      if (b.bidderUserId != null) set.add('u:' + b.bidderUserId);
      else if (b.bidderName)      set.add('n:' + b.bidderName);
    });
    return set.size;
  })();
  // Active AUTO bid row for the viewer — needed so we can cancel the
  // auto-raise in place (vs. forcing them to navigate to the Active
  // Bids tab in the profile). Prefer a row with status=WINNING so the
  // cancel targets whatever the bot is currently defending.
  const yourActiveAutoBidId = (() => {
    if (!me) return null;
    const auto = history.filter(b =>
      b.bidderUserId === me.id && b.kind === 'AUTO' && b.maxAmount != null &&
      (b.status === 'WINNING' || b.status === 'OUTBID')
    );
    if (auto.length === 0) return null;
    const winning = auto.find(b => b.status === 'WINNING');
    return (winning || auto[0]).id;
  })();
  const stopAutoBid = async () => {
    if (!yourActiveAutoBidId || cancellingCap) return;
    if (!await askConfirm({
      title: 'Stop auto-raising on this auction?',
      body: viewerIsTop
        ? `Your current bid (${fmt(view.currentBid || view.price)}) stays live.`
        : 'Bids you already placed stay as they are.',
      confirmLabel: 'Stop auto-raising', cancelLabel: 'Keep auto-raising', danger: true
    })) return;
    setCancellingCap(true);
    try {
      const { cancelAutoBid } = await import('./api.js');
      const res = await cancelAutoBid(yourActiveAutoBidId);
      if (res && (res.error || res.code)) {
        // Mirror the "surface-failure-as-toast" pattern from the Buy
        // Now banner above — setErr only paints below the bid form, but
        // the cancel button lives in a separate auto-bid status row, so
        // a surface-level toast guarantees the failure is visible.
        toast(res.message || res.error || 'Could not cancel auto-bid.', 'err');
        setErr(res.message || res.error || 'Could not cancel auto-bid'); return;
      }
      walletChanged(); // the money up to the cap is free again
      await load();
      // Pre-fix: silent on success — the auto-bid status row simply
      // disappeared on the next load(). A bidder hitting "stop" got
      // zero confirmation that the proxy-bidder actually disengaged,
      // and would re-click expecting feedback. Toast names the
      // standing-bid amount so the bidder knows their floor stays live.
      // The viewer's own highest bid: outbid, the current one is a rival's.
      const standingBid = Math.max(...history.filter(b => b.bidderUserId === me.id).map(b => parseFloat(b.amount)));
      toast(`Auto-raise stopped — your standing bid${isFinite(standingBid) ? ` of ${fmt(standingBid)}` : ''} is still in.`, 'ok');
    } finally { setCancellingCap(false); }
  };

  const unpaid = history.find(b => b.mark === 'UNPAID');
  // The bids arrive after the panel: hold their rows' height, so the delivery
  // and seller lines under it do not jump down.
  const bidsToCome = !histRead && history.length === 0 ? (view.bidCount || 0) : 0;

  return h('div', { className: `auction-panel${viewerIsTop ? ' winning' : ''}${viewerIsLosing ? ' losing' : ''}` },
    // Batch 904 — aria-live on viewer status changes. A sighted user
    // sees the banner flip from "you're top" → "you were outbid" at a
    // glance; a screen-reader user needs an announcement. Both are
    // transient state, so `aria-live=polite` is right (not assertive —
    // neither banner requires interrupting an ongoing utterance).
    viewerIsTop && !(ended && !settling) && h('div', {
      className: 'auction-status-banner winning',
      role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'
    },
            h('span', null,
        h('strong', null, `You're the top bidder${onCopy} — `),
        settling
          ? 'bidding has closed.'
          : yourAutoCap != null
            ? 'your auto-bid cap is set.'
            : 'set an auto-bid cap above the current bid to stay on top automatically. Your bid does not change.'
      )
    ),
    viewerIsLosing && h('div', {
      ref: outbidRef,
      className: 'auction-status-banner losing',
      role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'
    },
            h('span', null,
        h('strong', null, `You were outbid${onCopy} — `),
        `the bid is now ${fmt(outbidAt)}, min next bid is ${fmt(minNext)}.`
      )
    ),
    // Soft-close extension banner — fires when we detect a positive
    // jump in expiresAt vs. the last polled value (someone's last-
    // second bid triggered anti-snipe). Flashes for ~8s then
    // auto-hides.
    extensionActive && h('div', {
      className: 'auction-status-banner losing',
      // Batch 904 — aria-live announcement. A bidder using a screen
      // reader who is camping the last 30s needs to hear that the
      // anti-snipe rule fired and the auction just got extended —
      // otherwise they keep waiting on a timer that silently moved.
      // `role=status` (aria-live: polite by default) won't interrupt
      // whatever the reader is mid-way through, which matches the
      // severity: the extension is informational, not urgent.
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true'
    },
            h('span', null,
        h('strong', null, 'Auction extended — '),
        'a bid in the last 30 seconds moved the end. The clock below shows the new time.'
      )
    ),
    // Auction-ended outcome banner (batch 363). Once the timer hits
    // zero the server settles the auction; the polled `view` reflects
    // the final state (SOLD, buyerUserId = winner or seller-on-
    // no-bids). This banner makes the outcome human-readable so the
    // bidder doesn't have to parse the mute "Ended" label.
    ended && h('div', {
      className: 'auction-status-banner' + (viewerWon && !settling ? ' winning' : '')
    },
            h('span', null,
        settling
          ? h('span', null,
              h('strong', null, 'Auction ended — settling. '),
              'The result shows here within a minute.')
          : cancelled
          ? h('span', null, h('strong', null, 'This auction was cancelled. '), auctionHadBids ? 'Nobody was charged.' : '')
          : !auctionHadBids
          ? h('span', null,
              h('strong', null, 'Auction ended with no bids'),
              house ? '.' : isSeller ? '. ' + wentBack : ' — the item goes back to the seller.')
          : !wonRow
            ? h('span', null,
                h('strong', null, 'Auction closed without a sale'),
                ownBidFailed ? ` — your ${fmt(ownLost)} bid couldn't be charged to your wallet.`
                  : ' — the top bid couldn\'t be completed, so ' + (house || isSeller ? 'nobody was charged. ' + wentBack : 'the item goes back to the seller.'))
          : viewerWon
            ? h('span', null,
                h('strong', null, 'You won this auction! '),
                'Paid ', fmt(wonRow.amount), house ? '. The item is in your ' : '. The item comes as a Steam trade offer. Follow it in ',
                h('a', { className: 'dk-link', href: house ? '/sell?source=internal' : '/profile/trades' }, house ? 'Platform Inventory' : 'Profile → Trades'), '.')
          : ownBidFailed
            ? h('span', null,
                h('strong', null, 'You didn\'t win. '),
                `Your ${fmt(ownLost)} bid couldn't be charged to your wallet, so the next bidder won at ${fmt(wonRow.amount)}.`)
          : isSeller
            ? h('span', null,
                h('strong', null, 'Your auction sold for ', fmt(wonRow.amount), '. '),
                'Profile → Trades shows what happens next.')
            : h('span', null,
                h('strong', null, 'Auction ended. '),
                'Another bidder won at ' + fmt(wonRow.amount) + '.')
      )
    ),
    h('div', { className: 'auction-header' },
      h('div', null,
        // Pre-fix the header read "CURRENT BID · $X" even when no bids
        // had been placed — but `X` was the seller's reserve, not a real
        // bid. CSFloat distinguishes "STARTING BID" (no bids yet) from
        // "CURRENT BID" (≥1 placed). Without the split, a 0-bid auction
        // looked like someone had already bid the reserve and a buyer
        // had to outbid it, when in reality the first bid only has to
        // MEET the starting price (BidService: first-bid floor = price
        // exactly; the $0.05 increment applies to subsequent bids only —
        // see the minNext fix dated 2026-05-20).
        h('div', { className: 'auction-label' },
          (view.bidCount > 0 || view.currentBid != null) ? (cancelled ? 'Last bid' : ended && !settling ? 'Final bid' : 'Current bid') : 'Starting bid'),
        h('div', { className: 'auction-bid' }, fmt(view.currentBid || view.price)),
        // The leader is never named: only the viewer's own lead is theirs to see.
        viewerIsTop && h('div', { className: 'auction-bidder' }, 'by you'),
        // 0-bid hint — explicit "be the first to bid" so the bidder
        // understands the displayed amount is the seller's reserve, not
        // an existing bid to beat.
        !ended && (view.bidCount === 0 && view.currentBid == null) && h('div', {
          className: 'auction-bidder',
          // Display copy — convert through fmt() so a CAD/EUR/etc. viewer
          // sees the minimum-next-bid in their selected currency. The bid
          // input below still takes USD (matches deposit-preset pattern),
          // so this header label is a pure display read.
          title: `No bids yet — be the first to bid. Minimum is ${fmt(parseFloat(minNext))}.`
        }, 'No bids yet · minimum ', fmt(parseFloat(minNext))),
        // Batch 643 — "Last bid Xm ago" activity chip. Surfaces the
        // temperature of the auction without forcing the viewer to
        // scroll to the Bid History section. `history[0]` is the most
        // recent bid (bidRepository returns newest-first). Hidden on
        // first render (history still loading) and when no bids
        // exist. Dim coloured when the last bid was >30 min ago so
        // the eye doesn't over-weight a quiet auction.
        bidsToCome > 0 && h('div', { className: 'auction-bidder', 'aria-hidden': true }, '\u00a0'),
        history.length > 0 && history[0]?.createdAt && (() => {
          const since = now - history[0].createdAt;
          const quiet = since > 30 * 60_000;
          return h('div', {
            className: 'auction-bidder' + (quiet ? '' : ' is-up'),
            title: quiet
              ? 'No recent bidding activity — this auction may be sleeping.'
              : 'Bidding active — someone placed a bid recently.'
          }, 'Last bid ', timeAgo(history[0].createdAt));
        })()
      ),
      h('div', { className: 'auction-clock' },
        h('div', { className: 'auction-label' }, ended ? 'Status' : 'Time left'),
        h('div', { className: `auction-timer ${remaining < 60_000 ? 'urgent' : ''}` }, fmtTime(ended ? 0 : remaining))
      )
    ),
    // Your-auto-cap chip — CSFloat shows the bidder's own max-bid cap so
    // they remember the ceiling they committed to. Without this the user
    // sets a $50 max and then has no way to verify the cap stuck (the
    // current bid moves, so the displayed value won't match their cap).
    yourAutoCap != null && !ended && h('div', {
      className: 'auction-status-banner',
      title: viewerIsLosing ? undefined : 'When someone outbids you, we raise your bid for you, up to this cap.'
    },
            h('span', null,
        h('strong', null, 'Your auto-bid cap · '),
        fmt(yourAutoCap),
        // The server raises only for the leader: one it had to skip stays out.
        viewerIsLosing
          ? ' — it stopped when you were outbid. To use it again, place a new bid with a cap.'
          : ' — we\'ll keep you on top up to this amount while your wallet covers it.',
        // Inline text link — CSFloat keeps auto-bid controls quiet and
        // inline, not a button. Only present when there's a live AUTO
        // row to cancel. Retracts the cap only; the standing bid stays.
        yourActiveAutoBidId && h('span', null,
          ' · ',
          h('a', {
            href: '#',
            className: 'is-quiet-link',
            onClick: (e) => { e.preventDefault(); if (!cancellingCap) stopAutoBid(); },
            title: 'Stop raising this bid for you. Your current bid stays.'
          }, cancellingCap ? 'stopping…' : 'cancel')
        )
      )
    ),
    // Buy-Now on auction (batch 371). When the seller set a buyNowPrice,
    // a bidder can skip the auction at that price. Rendered between the
    // current-bid header and the bid form so it's visually separate from
    // the normal bid path. Hidden once the auction has ended or when the
    // viewer is the seller (can't buy-now your own auction).
    // Hidden once bidding reaches the Buy Now price: the server refuses
    // Buy Now from then on (BUY_NOW_UNAVAILABLE).
    !ended && view.buyNowPrice != null && parseFloat(view.buyNowPrice) > 0 &&
      !(view.currentBid != null && parseFloat(view.currentBid) >= parseFloat(view.buyNowPrice)) &&
      (!me || me.id !== view.sellerUserId) && h('div', {
        className: 'auction-status-banner'
      },
                h('span', null,
          h('strong', null, 'Buy Now · ', fmt(view.buyNowPrice)),
          ' — skip the auction and settle instantly.'),
        // Anonymous viewers see the Buy Now price + a sign-in CTA rather
        // than nothing — previously the whole banner was gated on `me`,
        // so a logged-out shopper couldn't tell the auction even HAD a
        // buy-now option. CSFloat surfaces the price to everyone and
        // gates only the action behind auth.
        !me
          ? h('button', {
              className: 'buy-btn',
              'aria-disabled': guest.wait,
              title: guest.title,
              onClick: guest.press
            }, guest.say('Sign in to buy', true))
          : (() => {
          return h('button', {
            className: 'buy-btn',
            disabled: busy,
            onClick: async () => {
              if (!urlTyped()) return;
              if (busyRef.current) return;
              if (!await askConfirm({
                title: `Buy Now at ${fmt(view.buyNowPrice)}?`, body: view.sellerUserId != null
                  // Not a hand-over: a seller's item still has to be sent.
                  ? 'Ends the auction now and opens an escrow trade. Your money is held until the item reaches you.'
                  : "Ends the auction now and adds the item to your Platform Inventory. It stays on SkinBox and can't be moved to Steam.",
                amount: { label: 'Charged to your wallet', value: fmt(view.buyNowPrice), note: approxNote(view.buyNowPrice) },
                confirmLabel: `Buy for ${fmt(view.buyNowPrice)}`, cancelLabel: 'Not now'
              })) return;
              // Synchronous re-entrancy latch — mirror the bid submit (line ~2805).
              // Checked after the question too: a bid may have started since.
              // busyRef auto-resets via the per-render sync after setBusy(false).
              if (busyRef.current) return;
              busyRef.current = true;
              setBusy(true);
              try {
                if (!await saveUrl()) return;
                const { buyNowAuction } = await import('./api.js');
                // Batch 961 — pass the rendered buyNowPrice as the
                // expectation. Server rejects with PRICE_CHANGED if the
                // seller edited the buy-now price since this modal
                // loaded, so the buyer is never silently debited at a
                // higher amount.
                const res = await buyNowAuction(listing.id, view.buyNowPrice);
                if (res && (res.error || res.code)) {
                  // Pre-fix: setErr only renders below the bid form,
                  // 200+ pixels below the Buy Now banner — a buyer who
                  // clicks Buy Now and fails could miss the err line.
                  // Mirror the placeBid toast pattern so the error is
                  // surfaced page-level too.
                  toast(res.message || res.error || 'Buy Now failed.', 'err');
                  setErr(res.message || res.error || 'Buy Now failed'); return;
                }
                // Pre-fix: silent on success. A buyer paying $X via
                // Buy Now saw only the auction panel re-render to ENDED
                // — no toast confirming the trade opened. Mirror the
                // normal handleBuy toast (app.js:4807) and the placeBid
                // toast (line 2182) so the success path is symmetric
                // across all three auction-completion buttons.
                const name = listing?.item?.name;
                const paid = res?.price != null ? parseFloat(res.price) : parseFloat(view.buyNowPrice);
                const copy = name
                  ? `Bought "${name}" via Buy Now${isFinite(paid) ? ` for ${fmt(paid)}` : ''} — trade opened, see Profile › Trades`
                  : `Buy Now complete${isFinite(paid) ? ` (${fmt(paid)})` : ''} — trade opened, see Profile › Trades`;
                toast(copy, 'ok');
                load();
                onPlaced && onPlaced();
              } finally { setBusy(false); }
            }
          }, 'Buy Now');
        })()
      ),
    // The form asks for the trade URL by its button; here only when there is none.
    onlyBuyNow && urlField,
    // No bid form on your own auction — the server refuses seller bids.
    !ended && isSeller && h('div', { className: 'item-note', 'data-testid': 'own-auction' },
      h('span', null, h('strong', null, 'This is your auction. '),
        'You can\'t bid on it. If it sells, the winner is charged when it ends and you send the item from Profile → Trades.'),
      h('a', { href: '/me/stall', className: 'btn btn-sm' }, 'Manage in My Stall')),
    !ended && onlyBuyNow && !isSeller && h('div', { className: 'item-note', 'data-testid': 'only-buy-now' },
      h('span', null, 'The next bid would reach the Buy Now price, so bidding stops here. Use Buy Now for ',
        h('strong', null, fmt(buyNowAt)), ', or wait for the auction to end.')),
    // It lives in this panel, so it always quotes the copy the page is on, and
    // it goes with the form: none once ended, none on your own auction.
    formOut && !ended && !onlyBuyNow && (!me || me.id !== view.sellerUserId) && ReactDOM.createPortal(h('div', {
      className: 'item-buy-bar', role: 'region', 'aria-label': `Bid on this item${onCopy}`
    },
      h('div', { className: 'item-buy-bar-info' },
        h('span', { className: 'item-buy-bar-name' },
          `${copyName ? `${copyName}: ` : ''}${hasBid ? 'Current bid' : 'Starting bid'} · ${fmtTime(remaining)} left`),
        h('span', { className: 'item-buy-bar-price' }, fmt(view.currentBid || view.price))),
      h(EscrowLine, { sellerUserId: view.sellerUserId }),
      h('button', {
        className: 'item-buy-bar-buy',
        onClick: () => {
          // No 'smooth' here: the CSS one honours reduced motion.
          formEl.scrollIntoView({ block: 'center' });
          formEl.querySelector(me ? 'input' : '.btn-accent')?.focus({ preventScroll: true });
        }
      }, 'Go to bid')
    ), document.body),
    !ended && (!me || me.id !== view.sellerUserId) && h(EscrowLine, { sellerUserId: view.sellerUserId }),
    !ended && !onlyBuyNow && (!me || me.id !== view.sellerUserId) && h('div', { className: 'auction-bid-form', ref: setFormEl },
      h('input', { className: 'wallet-amount-input', type: 'text', step: '0.05', min: minNext,
        inputMode: 'decimal', enterKeyHint: 'send',
        'aria-label': 'Bid amount in US dollars', 'aria-describedby': err ? 'bid-err' : undefined,
        // The field takes USD. It showed the converted minimum ("Min ¥2,980")
        // and then sent the typed number as dollars.
        placeholder: viewerIsTop ? `Raise bid (min ${fmtUsd(minNext)})` : `Min ${fmtUsd(minNext)} USD`, value: amount, onChange: e => { setAmount(e.target.value); setErr(''); },
        // The button's own steps, with every check and question they have.
        onKeyDown: (e) => {
          if (e.key !== 'Enter' || e.nativeEvent?.isComposing) return;
          e.preventDefault();
          if (e.repeat) return;
          if (me) submit(); else guest.press();
        } }),
      h('input', { className: 'wallet-amount-input', type: 'text', step: '0.05',
        inputMode: 'decimal', enterKeyHint: 'done',
        'aria-label': 'Auto-bid maximum cap in US dollars', 'aria-describedby': err ? 'bid-err' : undefined,
        placeholder: !viewerIsTop ? 'Auto-bid cap (optional)' : yourAutoCap != null ? 'New auto-bid cap' : 'Auto-bid cap', value: maxAmount, onChange: e => { setMax(e.target.value); setErr(''); },
        onKeyDown: (e) => {
          if (!capOnly || e.key !== 'Enter' || e.repeat || e.nativeEvent?.isComposing) return;
          e.preventDefault();
          submit();
        } }),
      // Quick-bid chips — one-click increments from the minimum next
      // bid: the minimum itself, two steps that fit the price (bidSteps) and
      // +10%, smallest first. All pre-fill the amount input so the user can
      // still tweak before hitting Place Bid.
      h('div', { className: 'price-suggest-row' },
        (() => {
          const base = parseFloat(minNext) || 0;
          if (!(base > 0)) return null;
          // A chip at or above an open Buy Now price offers to pay more than
          // buying outright; the server refuses that bid.
          const bn = parseFloat(view.buyNowPrice) || 0;
          const buyNowOpen = view.currentBid != null && parseFloat(view.currentBid) >= bn ? 0 : bn;
          // The chips fill the USD bid field, so they read in dollars: a
          // "+€0.50" chip that added $0.50 and showed a converted total
          // put a different number on the chip than in the field.
          const chips = [
            { label: 'Min',           v: base },
            ...bidSteps(base).map(s => ({ label: '+$' + (s % 1 ? s.toFixed(2) : s), v: +(base + s).toFixed(2) })),
            { label: '+10%',          v: +(base * 1.10).toFixed(2) }
          ].filter(c => !(buyNowOpen > 0 && c.v >= buyNowOpen))
            .sort((a, b) => a.v - b.v).filter((c, i, all) => !i || c.v > all[i - 1].v);
          return chips.map((c, i) => h('button', {
            key: i,
            type: 'button',
            className: 'price-suggest-chip',
            onClick: () => { setAmount(c.v.toFixed(2)); setErr(''); },
            title: `Set bid to ${fmtUsd(c.v)} USD`
          },
            h('span', { className: 'price-suggest-chip-label' }, c.label),
            h('span', { className: 'price-suggest-chip-amt' }, fmtUsd(c.v))
          ));
        })()
      ),
      err && !shortNote && h('div', { id: 'bid-err', className: 'wallet-error', role: 'alert' }, err),
      // Balance pre-check (batch 430). The server's solvency guard fires
      // on submit; this chip surfaces the same math up front so the
      // bidder can add funds before wasting a round-trip. Bid amount is
      // compared against wallet balance, preferring `maxAmount` when the
      // auto-bid cap is set (server checks whichever is higher).
      (() => {
        if (!shortOf) return null;
        const { commit, bal, others, short } = shortOf;
        return h('div', {
          className: 'item-note is-bad', id: shortNote ? 'bid-err' : undefined, role: shortNote ? 'alert' : undefined,
          title: 'Your wallet must cover your bid, or your auto-bid cap if you set one.'
        },
          h('span', null, h('strong', null, 'Wallet short. '),
          `You need ${fmt(commit)} to honor this bid and have ${fmt(bal)}${others > 0 ? `, but ${fmt(others)} is held for other auctions you're winning` : ''}.`),
          // `short` leaves out the bid led with here, which this one replaces.
          !depositsClosedText(wallet) && h(TopUpLink, { wallet, onTopUp, className: 'btn btn-sm', text: (sum) => `Deposit ${sum}`,
            want: { kind: 'bid', href: `/item/${listing.item?.id}?listing=${listing.id}`, label: `your bid on ${listing.item?.name || 'the item'}`,
              listingId: listing.id, price: Math.round((short + bal - promised(wallet)) * 100) / 100 } })
        );
      })(),
      urlField,
      // Same anon-aware pattern as batches 144/145: swap the submit for
      // a Steam-OpenID redirect so the bidder lands back on the item
      // URL with the auction panel restored and ready for a real bid.
      !me
        ? h('button', {
            className: 'btn btn-accent',
            'aria-disabled': guest.wait,
            title: guest.title,
            onClick: guest.press
          }, guest.say('Sign in to bid'))
        : (() => {
            return h('button', {
              className: 'btn btn-accent',
              disabled: busy,
              onClick: submit
            }, busy ? (capOnly ? 'Saving…' : 'Placing…') : capOnly ? (yourAutoCap != null ? 'Change cap' : 'Set cap')
              : needsUrl ? 'Save trade URL & bid' : viewerIsTop ? 'Raise my bid' : 'Place Bid');
          })()
    ),
    bidsToCome > 0 && h('div', { style: { visibility: 'hidden' }, 'aria-hidden': true, 'data-testid': 'bids-to-come' },
      h('h3', { className: 'auction-history-title' }, '\u00a0'),
      Array.from({ length: Math.min(4, bidsToCome) }, (_, i) => h('div', { key: i, className: 'auction-history-row' }, '\u00a0')),
      bidsToCome > 4 && h('div', { className: 'btn btn-ghost item-more' }, '\u00a0')),
    history.length > 0 && h('div', { className: 'auction-history' },
      h('h3', { className: 'auction-history-title' },
        `Bid history (${history.length}${distinctBidders > 1 ? ` · ${distinctBidders} bidders` : ''})`),
      wonRow && unpaid && !ownBidFailed &&
        h('p', { className: 'item-sub' }, `The ${fmt(unpaid.amount)} bidder couldn't pay, so the next bidder who could pay won at ${fmt(wonRow.amount)}.`),
      // Progression sparkline — lets a viewer see the climb at a glance.
      // The history list is amount-DESC; rebuild a time-ordered copy for
      // the chart so the line reads left-to-right from first bid to last.
      // Only render with 3+ bids; 2 points is just a diagonal line.
      (() => {
        if (history.length < 3 || !showAllHistory) return null;
        const timeOrdered = [...history].sort((a, b) => a.createdAt - b.createdAt);
        const chartData = timeOrdered.map(b => ({
          price: parseFloat(b.amount),
          dayLabel: new Date(b.createdAt).toLocaleDateString(undefined,
            { month: 'short', day: 'numeric' }) + ' · ' + timeAgo(b.createdAt)
        }));
        // <section>, not <div>: `.auction-history > div` is the bidder-row
        // grid, which squeezed this chart into a 56px column.
        return h('section', { className: 'auction-progress' },
          h('div', { className: 'item-sub' },
            'Bid progression'),
          h(Sparkline, { data: chartData, color: 'var(--up)', height: 90 })
        );
      })(),
      (showAllHistory ? history : history.slice(0, 4)).map(b => {
        const isMine = me && b.bidderUserId && b.bidderUserId === me.id;
        return h('div', { key: b.id, className: `auction-history-row${isMine ? ' you' : ''}` },
          h('div', { className: 'auction-history-bidder' },
            isMine ? 'You' : (b.bidderName || 'anon'),
            isMine && h('span', { className: 'auction-history-you-tag' }, 'YOU')
          ),
          h('div', { className: 'auction-history-kind' }, b.mark === 'UNPAID' ? 'not paid' : b.mark === 'WITHDRAWN' ? 'withdrawn' : b.kind === 'AUTO' ? 'auto-bid' : ''),
          h('div', { className: 'auction-history-amt' }, fmt(b.amount)),
          h('div', { className: 'auction-history-time' }, timeAgo(b.createdAt))
        );
      }),
      history.length > 4 && h('button', {
        className: 'btn btn-ghost item-more',
        onClick: () => setShowAllHistory(v => !v)
      }, showAllHistory ? 'Collapse' : `Show all ${history.length} bids`)
    )
  );
}

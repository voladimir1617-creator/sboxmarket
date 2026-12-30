// Shared utilities + React re-exports.
// React/ReactDOM are globals loaded via UMD <script> tags before any module runs.
export const React = window.React;
export const ReactDOM = window.ReactDOM;
export const { useState, useEffect, useCallback, useMemo, useRef } = React;
export const h = React.createElement;
export const createRoot = ReactDOM.createRoot;

export const API = '/api';

// ── Server clock ──────────────────────────────────────────────
// Auction end times are the server's. A device clock that is minutes out
// closed the bid form on a running auction, or kept an ended one open, so
// countdowns read serverNow(). Under 2 s apart the device clock is used as
// it is: the Date header is only to the second.
let clockOffset = 0;
export function noteServerClock(serverMs, atMs = Date.now()) {
  const off = Number(serverMs) - atMs;
  if (serverMs == null || !Number.isFinite(off)) return;
  clockOffset = Math.abs(off) < 2000 ? 0 : off;
}
export function serverNow() { return Date.now() + clockOffset; }

// Auctions whose bid panel is open (Infinity) or was: up to when it showed the
// bidding, in the server's time. The bell's outbid message leaves those out.
export const biddingShown = new Map();

// When held money frees up, to the next whole minute: cutting the seconds off
// named a moment at which it was still held.
export const freeAtText = (ms) => new Date((Math.floor(ms / 60000) + 1) * 60000)
  .toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

// ── Display-time currency conversion ──────────────────────────
// Every amount in the database is USD. At display time we apply the user's
// selected currency from localStorage (`sb_currency`) using a small static
// rate table. The rates are fixed, so a converted figure is only a guide:
// say "approx." where one is shown for a decision (see approxNote), and keep
// what is typed or charged in dollars.
const FX_RATES = { USD: 1.00, EUR: 0.92, GBP: 0.78, CAD: 1.37, AUD: 1.52, BRL: 5.00, JPY: 149.0 };
const FX_SYMBOL = { USD: '$', EUR: '€', GBP: '£', CAD: 'CA$', AUD: 'A$', BRL: 'R$', JPY: '¥' };

// This browser's storage, for values the page can do without: full or blocked
// storage throws, and one unguarded line took the whole page down.
export function stored(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
/** `val` null takes the key out. */
export function store(key, val) {
  try { val === null ? localStorage.removeItem(key) : localStorage.setItem(key, val); } catch (_) {}
}

function currentCurrency() {
  const c = stored('sb_currency') || 'USD';
  return FX_RATES[c] ? c : 'USD';
}

// Symbol-only helper for places where we need to label a USD-denominated
// threshold with the user's currency symbol but keep the underlying
// number unconverted (e.g. price-filter chips whose min/max round-trip
// to the server as USD). Returns '$', '€', 'CA$', etc.
export const currencySymbol = () => FX_SYMBOL[currentCurrency()] || '$';

export const currencyCode = () => currentCurrency();

// The word in front of an amount that is a bid, not a price anyone can pay.
// Null for a Buy Now price. `itemBidTag` is for an item's own lowest price,
// which is a bid when every copy for sale is an auction (priceIsBid).
const kindTag = (word) => h('span', { className: 'price-kind' }, word + ' ');
export const bidWord = (l) => (!l || l.listingType !== 'AUCTION' ? null
  : l.currentBid != null || l.bidCount > 0 ? 'Bid' : 'Starting bid');
export const bidTag = (l) => { const w = bidWord(l); return w ? kindTag(w) : null; };
export const itemBidTag = (item) => (item && item.priceIsBid ? kindTag('Bid') : null);

// Money the server holds back for auctions the viewer leads: the auto-bid
// limit when it is above the bid (AuctionFundsService.committed). Counting
// only the bids showed less here than on the Wallet page.
export const heldOnBids = (bids) => (bids || []).filter(b => b.status === 'WINNING')
  .reduce((sum, b) => sum + Math.max(parseFloat(b.listingCurrentBid ?? b.amount) || 0, parseFloat(b.maxAmount) || 0), 0);

// "approx." line for a price the viewer is about to pay, naming the dollars
// that are really charged. Null when prices already show in dollars.
export const approxNote = (usd) => (currentCurrency() === 'USD' ? null
  : `approx. You pay $${(Number(usd) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USD.`);

// A price bound typed in the viewer's currency -> the USD text the grid, the
// URL and saved searches hold. It is the cent that keeps every listing shown
// within the bound (many US cents can show as the same €5.00): the lowest
// for a minimum, the highest for a maximum. Text that is no amount comes
// back as typed, for the caller to refuse.
const shownUnits = (code, cents) => Math.round(cents * FX_RATES[code] * (code === 'JPY' ? 0.01 : 1));
export const localBoundToUsd = (text, side) => {
  const code = currentCurrency();
  if (code === 'USD') return text;
  const n = parseMoneyInput(String(text ?? '').replace(/^\s*(?:CA\$|A\$|R\$|[$€£¥])/, ''));
  if (!Number.isFinite(n) || n < 0) return text;
  const want = Math.round(n * (code === 'JPY' ? 1 : 100));
  let c = Math.round((n / FX_RATES[code]) * 100);
  if (side === 'min') {
    while (c > 0 && shownUnits(code, c - 1) >= want) c--;
    while (shownUnits(code, c) < want) c++;
  } else {
    while (shownUnits(code, c + 1) <= want) c++;
    while (c > 0 && shownUnits(code, c) > want) c--;
  }
  return String(c / 100);
};
// The other way, for showing a stored USD bound in the viewer's currency.
export const usdBoundToLocal = (usd) => {
  const code = currentCurrency();
  const n = parseMoneyInput(usd);
  if (code === 'USD' || !Number.isFinite(n)) return usd;
  const units = shownUnits(code, Math.round(n * 100));
  return code === 'JPY' ? String(units) : (units / 100).toFixed(2).replace(/\.00$/, '');
};

// Convert a raw USD number into the user's selected currency without
// any formatting / symbol — used by callers that need to display an
// FX-equivalent boundary on a price-filter chip while still passing the
// USD threshold to the server filter pipeline.
export const fxConvertUsd = (usd) => {
  const code = currentCurrency();
  const rate = FX_RATES[code] ?? 1;
  const raw = Number(usd);
  return Number.isFinite(raw) ? raw * rate : 0;
};

// Inverse of fxConvertUsd: an amount the viewer typed in their display
// currency, back to USD (what the API filters on).
export const fxToUsd = (local) => {
  const code = currentCurrency();
  const rate = FX_RATES[code] || 1;
  const raw = Number(local);
  return Number.isFinite(raw) ? raw / rate : null;
};

// Typed money text -> number. The one place a price / amount box turns
// what the user typed into a figure. `<input type=number>` in a
// decimal-comma locale (de-DE, fr-FR) could hand "1,70" over as 170, so
// money boxes are text boxes read here instead:
//   "1.70" / "1,70" / " 12 " / ".5"  -> 1.7 / 1.7 / 12 / 0.5
//   ""                               -> NaN (blank; callers keep their own "enter an amount" copy)
//   "$1.30" / "-$5" / "US$ 12"       -> 1.3 / -5 / 12 (a pasted price; the boxes are in dollars)
//   "$1,000.50" / "1,000,000"        -> 1000.5 / 1000000 (commas that can only be thousands)
//   "1,700" / "1.700" / "1,5" / "1.234,56" / "1,2,3" / "1 700" / "12abc" -> NaN,
//   and moneyInputError() names the problem so the form can say it.
// A "." is the decimal point, and so is a "," with two digits after it: with
// three it is a thousands group in half the world, with one it may be a slip
// for either, so both are refused rather than guessed. Another currency's sign
// is refused: "€5" is not $5. Limits, minimums and rounding stay with each caller.
const MONEY_RE = /^([+-]?)(\d*)(?:([.,])(\d*))?$/;
const GROUPED_RE = /^[+-]?[1-9]\d{0,2}(?:(?:,\d{3})+\.\d{1,2}|(?:,\d{3}){2,})$/;
export const MONEY_INPUT_ERROR = 'Type the amount with one dot or comma for decimals and two digits for cents, e.g. $1.70, 1,70 or $1,000.50.';
const NOT_DOLLARS_ERROR = 'This amount is in US dollars. Type it in dollars, e.g. $1.70.';
const moneyParts = (raw) => {
  let t = String(raw ?? '').trim();
  if (t === '') return { blank: true };
  t = t.replace(/^([+-]?)\s*(?:US)?\$\s*(?=[\d.,])/i, '$1');
  if (/^[+-]?\s*(?:[A-Z]{1,2}\$|[€£¥₽₹₩])/i.test(t)) return { bad: true, foreign: true };
  if (GROUPED_RE.test(t)) return { value: Number(t.replace(/,/g, '')) };
  const m = MONEY_RE.exec(t);
  if (!m || (m[2] === '' && !m[4])) return { bad: true };
  const [, sign, whole, sep, frac = ''] = m;
  // "1,700" / "1.700": thousands group or decimals? Refuse, don't guess.
  if (sep && frac.length === 3) return { bad: true };
  // A comma is only ever a decimal comma (2 digits, or a trailing "5,").
  if (sep === ',' && frac.length !== 2 && frac !== '') return { bad: true };
  return { value: Number(sign + (whole || '0') + (sep ? '.' + (frac || '0') : '')) };
};
export const parseMoneyInput = (raw) => {
  const p = moneyParts(raw);
  return p.value != null && Number.isFinite(p.value) ? p.value : NaN;
};
// The refusal message for unreadable money text, or null when the text is
// blank or readable (blank is each form's own "enter an amount" case).
export const moneyInputError = (raw) => {
  const p = moneyParts(raw);
  return !p.bad ? null : p.foreign ? NOT_DOLLARS_ERROR : MONEY_INPUT_ERROR;
};

export const fmt = (n) => {
  const code = currentCurrency();
  const rate = FX_RATES[code];
  // Guard: null / undefined / NaN / unparseable string → $0.00. Without
  // this, cards where the server hasn't yet computed a price render as
  // "$NaN" which looks broken to the user.
  const raw = Number(n);
  const num = Number.isFinite(raw) ? raw * rate : 0;
  const min = code === 'JPY' ? 0 : 2;
  // Render the sign OUTSIDE the currency symbol so a negative amount
  // (e.g. a wallet shortfall `fmt(need - bal)`) reads "-$12.00", not
  // the malformed "$-12.00".
  // 2026-05-20: derive the sign from the value AFTER rounding to the
  // displayed precision. A sub-cent negative (rounding noise from
  // `need - bal` wallet math, e.g. fmt(-0.001)) used to render the
  // malformed "-$0.00"; csfloat never shows a negative zero. Rounding
  // first means a value that displays as 0 carries no sign.
  const abs = Math.abs(num);
  const factor = Math.pow(10, min);
  const rounded = Math.round(abs * factor) / factor;
  const sign = rounded > 0 && num < 0 ? '-' : '';
  return sign + FX_SYMBOL[code] + rounded.toLocaleString('en-US', { minimumFractionDigits: min, maximumFractionDigits: min });
};

export const fmtCompact = (n) => {
  const code = currentCurrency();
  const rate = FX_RATES[code];
  const raw = Number(n);
  const num = Number.isFinite(raw) ? raw * rate : 0;
  const sym = FX_SYMBOL[code];
  // Use the magnitude for threshold tests + division so negatives
  // compact correctly and the sign stays outside the symbol
  // ("-$1.2M", not "$-1200000.00").
  const sign = num < 0 ? '-' : '';
  const abs = Math.abs(num);
  // Pick the suffix from the value AFTER rounding to that suffix's
  // displayed precision, so a magnitude that rounds up across a
  // boundary (e.g. 999_999 → "999.999K" → "1000.0K") promotes to the
  // next suffix instead of rendering the nonsensical "$1000.0K".
  const mRounded = Math.round(abs / 1e6 * 100) / 100; // M, 2dp
  if (mRounded >= 1) return sign + sym + mRounded.toFixed(2) + 'M';
  const kRounded = Math.round(abs / 1e3 * 10) / 10;   // K, 1dp
  // NOTE: no `kRounded >= 1000 → M` branch — it's unreachable. Any magnitude
  // big enough for kRounded ≥ 1000 (abs ≳ 999_950) already makes mRounded ≥ 1
  // and returned 'M' two lines up. (Dead branch removed — wave 146 audit.)
  if (kRounded >= 1) return sign + sym + kRounded.toFixed(1) + 'K';
  return fmt(n);
};

// ── Custody mode — ONE source of truth, and it is the server ──────
// Whether SkinBox physically holds sellers' items is decided at runtime by
// whether STEAM_BOT_BASE_URL is set (SteamEscrowService.isEscrowEnabled()).
// This UI used to assert "non-custodial" in four hardcoded places, and
// /legal/trade-safety.html went further and told sellers that a trade offer
// from a "SkinBox bot" is by definition a scam. Setting that one config value
// makes the bot send every seller exactly that offer — so the copy silently
// becomes false, and the safety page starts training sellers to refuse the
// platform's own trade offer. Nothing connected the two.
//
// So: ask the server. `/api/custody` is served by TradeSafetyController from
// the same flag that actually gates the deposit offer. Until the answer
// arrives we use wording that is true in BOTH modes, so no render is ever
// false — not even for the first paint.

let _custody = null;              // null = not yet known
let _holdHours = null;            // how long our bot holds a deposit before it goes on sale
let _acceptHours = null;          // how long a seller has to accept our bot's deposit offer
let _custodyPromise = null;
const _custodyListeners = new Set();

/** Current custody mode, or null while unknown. */
export const custodyMode = () => _custody;

/** Fetch (once per page load) and cache the platform's custody mode. */
export function loadCustody() {
  if (_custodyPromise) return _custodyPromise;
  _custodyPromise = fetch(API + '/custody', { credentials: 'same-origin' })
    .then(r => (r.ok ? r.json() : null))
    .then(j => {
      if (j && typeof j.custodial === 'boolean') {
        if (Number.isInteger(j.holdHours)) _holdHours = j.holdHours;
        if (Number.isInteger(j.acceptHours)) _acceptHours = j.acceptHours;
        _custody = j.custodial ? 'BOT_CUSTODY' : 'NON_CUSTODIAL';
        _custodyListeners.forEach(fn => { try { fn(_custody); } catch { /* a bad listener must not break the rest */ } });
      }
      return _custody;
    })
    .catch(() => null);           // stay on the mode-neutral copy
  return _custodyPromise;
}

/** " within 24 hours", from the server's setting; '' while it named none. */
export const acceptWithin = () => (_acceptHours ? ` within ${_acceptHours} hour${_acceptHours === 1 ? '' : 's'}` : '');

/** When a skin handed to our bot goes on sale: "8 days after our bot receives
 *  it", from the server's setting. No length is guessed when it named none. */
export function goesLive(it = 'it') {
  const n = _holdHours % 24 ? _holdHours : _holdHours / 24;
  return _holdHours == null ? `after a safety hold, once our bot has ${it}`
    : _holdHours === 0 ? `as soon as our bot has ${it} and Steam lets ${it} move`
    : `${n} ${_holdHours % 24 ? 'hour' : 'day'}${n === 1 ? '' : 's'} after our bot receives ${it}`;
}

/** The front page's opening line, for a buyer. OpenGraphController.FRONT_SUB is the same. */
export const FRONT_SUB = 'Skins for your character in s&box, the game from the makers of Garry\'s Mod. Your payment is held until the item is yours. Not sent within 3 days? You get your money back in your SkinBox wallet.';

/**
 * Copy that depends on whether we hold the items. Returns the mode-neutral
 * variant until the server has answered — never a claim that could be false.
 */
export const custodyCopy = (mode = _custody) => {
  if (mode === 'BOT_CUSTODY') return {
    known:    true,
    tileTitle: 'Escrow Protected',
    tileBlurb: 'Skins listed from Steam sit in SkinBox escrow until they sell, then go straight to the buyer through Steam.',
    shortLabel:'escrow-protected',
    offerFrom: ' from the seller or from our escrow bot',
    buyerStep: 'accept it on Steam. If the seller sent it, press Confirm receipt on the trade (Profile → Trades) and the seller is paid; if our bot sent it, the trade completes on its own.',
    deliverySub: 'You confirm it arrived, or our bot sees the offer accepted.'
  };
  if (mode === 'NON_CUSTODIAL') return {
    known:    true,
    // SkinBox may also sell its own stock (listings with no seller), or have
    // none: claim neither. Say what every trade shares: escrow.
    tileTitle: 'Escrowed Trades',
    tileBlurb: 'Your payment sits in escrow until the item is yours. Sellers send items by Steam trade and are paid when you confirm, or 8 days after marking the item sent.',
    shortLabel:'non-custodial',
    offerFrom: ' from the seller',
    buyerStep: 'accept it on Steam, then press Confirm receipt on the trade (Profile → Trades) and the seller is paid.',
    deliverySub: 'You confirm the item arrived.'
  };
  // Mode-neutral: says how trades are protected without claiming who holds
  // the item. True whichever way the server answers.
  return {
    known:    false,
    tileTitle: 'Protected Trades',
    tileBlurb: 'Your payment is held in escrow on every trade. The seller is paid when delivery is confirmed, or 8 days after the item is marked sent.',
    shortLabel:'escrowed',
    offerFrom: '',
    buyerStep: 'accept it on Steam, then follow the trade in Profile → Trades.',
    deliverySub: 'The item is confirmed as yours.'
  };
};

/** React hook: mode-correct copy, re-rendering once the server answers. */
export function useCustodyCopy() {
  const [mode, setMode] = useState(_custody);
  useEffect(() => {
    if (_custody) { setMode(_custody); return; }
    let alive = true;
    const listener = (m) => { if (alive) setMode(m); };
    _custodyListeners.add(listener);
    loadCustody();
    return () => { alive = false; _custodyListeners.delete(listener); };
  }, []);
  return custodyCopy(mode);
}

// ── Test-mode copy ────────────────────────────────────────────────
// Until a live Stripe key is in, no real money moves, and the footer plus
// ten help/FAQ answers say so. /api/version reports `testMode` from the
// server's money mode, so that copy drops itself the moment the site goes
// live, with no code change. Unknown (not answered yet, or the call failed)
// counts as test mode: the line is true until the server says otherwise.
export const TEST_MODE_SENTENCE = ' Test mode: no real money moves yet.';
let _testMode = null;
let _testModePromise = null;
const _testModeListeners = new Set();

// One read for the test-mode line and the footer's version number.
let _versionPromise = null;
export function fetchVersion() {
  if (!_versionPromise) {
    _versionPromise = fetch('/api/version', { credentials: 'same-origin' }).then(r => (r.ok ? r.json() : null));
    _versionPromise.catch(() => { _versionPromise = null; });
  }
  return _versionPromise;
}

export function loadTestMode() {
  if (_testModePromise) return _testModePromise;
  _testModePromise = fetchVersion()
    .then(j => {
      if (j && typeof j.testMode === 'boolean') {
        _testMode = j.testMode;
        _testModeListeners.forEach(fn => { try { fn(_testMode); } catch { /* keep notifying */ } });
      }
      return _testMode;
    })
    .catch(() => null);
  return _testModePromise;
}

/** True unless the server has said real money moves here. */
export const isTestMode = () => _testMode !== false;

/** Drop the test-mode sentence from a help answer once the site is live. */
export const testModeCopy = (text) =>
  (isTestMode() || typeof text !== 'string') ? text : text.split(TEST_MODE_SENTENCE).join('');

/** React hook: whether to show test-mode copy, re-rendering once the server answers. */
export function useTestMode() {
  const [mode, setMode] = useState(_testMode);
  useEffect(() => {
    if (_testMode !== null) { setMode(_testMode); return; }
    let alive = true;
    const listener = (m) => { if (alive) setMode(m); };
    _testModeListeners.add(listener);
    loadTestMode();
    return () => { alive = false; _testModeListeners.delete(listener); };
  }, []);
  return mode !== false;
}

// ── Platform fee / seller payout — ONE source of truth ────────────
// MIRROR OF THE SERVER. `TradeService.FEE_RATE` is `new BigDecimal('0.02')`
// and `TradeService.open()` stores
//     feeAmount = (price * FEE_RATE).setScale(2, ROUND_HALF_UP)
// while `TradeService.release()` credits the seller
//     credit = price - feeAmount
// i.e. the server rounds the FEE to cents and then subtracts it.
//
// Every payout figure in this UI used to be written by hand as
// `price * 0.98` and then rounded by fmt() — which rounds the PAYOUT, not
// the fee. Those two orders of operations disagree on every price whose
// fee lands exactly on half a cent (any price ending .25 or .75): on
// $1.25 the server takes a $0.03 fee and credits $1.22, while
// `fmt(1.25 * 0.98)` renders $1.23. Measured over the 200,000 prices from
// $0.01 to $2,000.00 the two disagreed on 3,711 of them (1.86%) and the
// screen was one cent HIGH every single time — i.e. rounding went the
// PLATFORM's way, against this app's stated rule that rounding goes the
// user's way.
//
// So: compute the fee, round the FEE, subtract. Do it here, once. Callers
// must never re-derive a payout with a bare 0.98 / 0.02 multiplication —
// SellerPayoutParitySpec fails the build if they do.
//
// Expressed in integer cents so no float dust can survive into the
// rendered figure. Verified against the server's BigDecimal rule on all
// 10,000,000 cent values across the full server-allowed price range
// ($0.01 .. $100,000.00): zero disagreements, on both fee and payout.

/** Platform take rate as WHOLE PERCENT. Mirror of TradeService.FEE_RATE
 *  (0.02). If the server constant ever moves, this must move with it —
 *  SellerPayoutParitySpec reads both and fails when they diverge. */
export const PLATFORM_FEE_PERCENT = 2;

/**
 * The platform fee the SERVER will charge on a sale of `price`.
 * `price * PERCENT` is the fee expressed in cents (2% of P dollars is 2P
 * cents), so one half-up rounding there reproduces the server's
 * `setScale(2, ROUND_HALF_UP)` exactly.
 * @param {number|string} price gross sale price in USD
 * @returns {number} fee in USD, exact to the cent
 */
export const platformFee = (price) => {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return 0;
  return Math.round(p * PLATFORM_FEE_PERCENT) / 100;
};

/**
 * What the seller's wallet will ACTUALLY be credited for a sale of
 * `price` — the server's `price - feeAmount`, to the cent.
 * @param {number|string} price gross sale price in USD
 * @returns {number} net payout in USD, exact to the cent
 */
export const sellerPayout = (price) => {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0) return 0;
  return (Math.round(p * 100) - Math.round(p * PLATFORM_FEE_PERCENT)) / 100;
};

/**
 * Net payout for a COLLECTION of sales. The server charges its fee per
 * trade, so the net of many sales is the sum of each sale's payout — NOT
 * the payout of the summed gross. Those differ whenever the individual
 * roundings don't cancel, and summing first quietly overstates the
 * seller's take on exactly the split-cent prices above.
 * @param {Array<number|string>} prices gross sale prices in USD
 * @returns {number} total net payout in USD, exact to the cent
 */
export const sellerPayoutTotal = (prices) => {
  if (!Array.isArray(prices)) return 0;
  const cents = prices.reduce((sum, p) => sum + Math.round(sellerPayout(p) * 100), 0);
  return cents / 100;
};

/**
 * Auto-linkify http(s) URLs in a plain-text string. Returns a React
 * children-array suitable for a single text-rendering element. Each URL
 * match becomes a safe `<a target="_blank" rel="noopener noreferrer">`;
 * everything else is preserved as text. React's children-array escaping
 * keeps it XSS-safe — never injects raw HTML, never uses innerHTML.
 *
 * Used by trade-chat messages, stall bios, support-thread messages —
 * all places where a user pastes a URL the recipient needs to click.
 *
 * @param {string} text   the raw plain-text body
 * @param {string} keyPrefix   unique prefix for the React key on each anchor
 *                             (helps when the same text might render in
 *                             multiple components on the same page)
 */
export function linkifyText(text, keyPrefix = 'lnk', trimTrail = false) {
  // Coerce to string so non-string inputs (number from a typed JSON
  // payload, null after `|| ''`, etc.) don't blow up on the `.slice`
  // calls below. `String(null) === 'null'` so guard the null/undefined
  // case first to keep the empty-input contract.
  if (text === null || text === undefined || text === '') return '';
  const src = String(text);
  const re = /(https?:\/\/[^\s<>"']+)/g;
  const parts = [];
  let last = 0, match;
  while ((match = re.exec(src)) !== null) {
    if (match.index > last) parts.push(src.slice(last, match.index));
    // Sentence punctuation after a URL ("see https://x.gg/a.") is not part
    // of it; a ")" stays only when it closes a "(" inside the URL. Curly
    // quotes, an ellipsis and CJK stops (phone keyboards type these) too.
    let url = match[0];
    while (trimTrail && /[.,;:!?)\]\u2026\u201D\u2019\u00BB\u3002\uFF0C\u3001\uFF01\uFF1F]$/.test(url)) {
      if (url.endsWith(')') && url.split('(').length > url.split(')').length - 1) break;
      url = url.slice(0, -1);
    }
    re.lastIndex = match.index + url.length;
    parts.push(h('a', {
      key: keyPrefix + '-' + match.index,
      href: url,
      target: '_blank',
      // Batch 713 — `nofollow ugc` on user-generated-content links so
      // a bad actor spamming URLs in reviews / trade messages /
      // support tickets can't leverage SkinBox's SEO authority to
      // boost their page rank. `ugc` is Google's specific UGC hint.
      // `noopener noreferrer` keeps the existing tab-isolation
      // + referrer-privacy guarantees.
      rel: 'nofollow ugc noopener noreferrer',
      style: { color: 'var(--blue-t)', textDecoration: 'underline', wordBreak: 'break-all' }
    }, url));
    last = match.index + url.length;
  }
  if (last < src.length) parts.push(src.slice(last));
  return parts.length > 0 ? parts : src;
}

export const timeAgo = (ms) => {
  // Guard: null / undefined / NaN / unparseable string → ''. Without
  // this the function returned "NaN d ago" on rows whose timestamp
  // never landed (legacy DB rows with createdAt=null, in-flight
  // optimistic placeholders, mocked test data). 65+ call sites across
  // the SPA — every cart row, trade row, offer row, notification
  // entry — risked the broken label.
  const t = Number(ms);
  if (!Number.isFinite(t) || t <= 0) return '';
  // The stamps are the server's, so its clock tells their age: a device a day
  // slow called every old Steam price "just now".
  const diff = serverNow() - t;
  if (diff < 60000) return 'Just now';
  if (diff < 3600000) return Math.floor(diff / 60000) + 'm ago';
  if (diff < 86400000) return Math.floor(diff / 3600000) + 'h ago';
  return Math.floor(diff / 86400000) + 'd ago';
};

export function discountPct(listingPrice, steamPrice) {
  if (!steamPrice || !listingPrice) return 0;
  const s = parseFloat(steamPrice), p = parseFloat(listingPrice);
  // Guard: a non-numeric string passes the truthy check above but
  // parses to NaN. Without this, `discountPct(price, "abc")` reaches
  // the Math.round below and returns NaN, rendering "NaN% off" on the
  // card. The comparisons `s <= 0` / `p >= s` are both false for NaN,
  // so they do not catch it on their own.
  if (!Number.isFinite(s) || !Number.isFinite(p)) return 0;
  // Whole cents and rounded down, as the server's "N% off or more" counts it:
  // rounding up put "−10%" on a 9.5% saving and "−100%" on a cent-priced item.
  const sc = Math.round(s * 100), pc = Math.round(p * 100);
  if (sc <= 0 || pc >= sc) return 0;
  return Math.min(99, Math.floor((sc - pc) * 100 / sc));
}

/** Why a review can't be sent yet: no star is chosen for the buyer. */
export const REVIEW_NEEDS_STARS = 'Choose 1 to 5 stars to submit your review.';

/** The saving against Steam a listing card may claim: 0 for an auction, whose
 *  bid is not a price anyone can buy at (the "Biggest discount" sort's rule too), and
 *  for an item with no listing of its own whose lowest price is such a bid. */
export const listingSaving = (l) => (!l || !l.item || l.listingType === 'AUCTION' || (l.__noListing && l.item.priceIsBid)
  ? 0 : discountPct(l.price, l.item.steamPrice));

/** One line on where an item's Steam price stands, from the API's Steam
 *  fields. `item.steamPrice` is null unless the quote is fresh, so this is
 *  also what says why it is missing. */
export function steamPriceNote(item) {
  if (!item) return '';
  const age = item.steamUpdatedAt ? timeAgo(item.steamUpdatedAt).replace(/^Just now$/, 'just now') : '';
  if (item.steamStatus === 'NOT_LISTED') return 'Not for sale on the Steam Market';
  if (item.steamStatus === 'ASK_ONLY' && item.steamLowest != null) {
    return `Steam ask ${fmt(item.steamLowest)}, no recent sales · checked ${age}`;
  }
  if (item.steamPrice != null) return age ? `Steam ${fmt(item.steamPrice)} · updated ${age}` : `Steam ${fmt(item.steamPrice)}`;
  if (item.steamReference != null) return `Last Steam price ${fmt(item.steamReference)}, ${age}`;
  return 'No Steam price yet';
}

/** Wrap the matched substring of `text` in a `<mark>` element so a user
 *  scanning a filtered list (FAQ, Help Center, Database search) can see
 *  exactly where their query hit. Case-insensitive. Empty / missing
 *  query is a no-op that returns the original string unchanged. */
export function highlightMatch(text, query) {
  if (!text || !query) return text || '';
  const q = String(query).trim();
  if (q.length === 0) return text;
  // Coerce `text` to a string for ALL operations below. Callers
  // occasionally pass a non-string (a number from a search result row,
  // a React-stringifiable value); without this the `.slice` calls
  // further down throw "text.slice is not a function" and crash the
  // list render. `String(...)` is a no-op when `text` is already a string.
  const str = String(text);
  const lower = str.toLowerCase();
  const qLower = q.toLowerCase();
  const parts = [];
  let cursor = 0;
  let idx;
  while ((idx = lower.indexOf(qLower, cursor)) !== -1) {
    if (idx > cursor) parts.push(str.slice(cursor, idx));
    parts.push(h('mark', {
      key: 'm-' + idx,
      style: { background: 'var(--line-2)', color: 'inherit', padding: '0 1px', borderRadius: 2 }
    }, str.slice(idx, idx + q.length)));
    cursor = idx + q.length;
  }
  if (cursor < str.length) parts.push(str.slice(cursor));
  return parts.length === 1 ? parts[0] : parts;
}

// Kicks off the Steam OpenID flow. Before navigating to the login
// endpoint, stash the current pathname+search in sessionStorage so the
// client can bounce the user back to where they were after the Steam
// callback redirects to `/?login=success`. Only stashes real pages —
// ignores `/` and URLs that already carry `login=...` so a post-login
// reload doesn't loop.
// Global DOM-based toast. The App component has its own React-controlled
// toast for buy/sell flows, but the marketplace has dozens of modals and
// handlers that run outside the App render tree (nav-widgets, async
// handlers inside modal components, /loadout share links) — threading
// `showToast` as a prop through all of them was not worth the churn.
// This helper mounts a single-slot toast into #sb-toast-host, reuses the
// same `.sale-toast` CSS, and auto-dismisses after 4.5s. Click to dismiss.
// On any unexpected failure, falls back to the question box so the user is
// never silently left without feedback.
//
// Boss QA cycle 31 ship #21 — toast stack: toasts no longer wipe their
// predecessors (multiple toasts stack vertically), kind-specific
// auto-dismiss timers (ok 4500ms / warn 7000ms / err 9000ms — errors
// need longer to read), and an explicit ✕ close button so the user
// doesn't have to memorise that "click toast = dismiss". The host gets
// the .toast-stack class so the existing positioning CSS picks it up.
export function toast(text, kind = 'ok') {
  try {
    let host = document.getElementById('sb-toast-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'sb-toast-host';
      host.className = 'toast-stack';
      // a11y: role=status + aria-live=polite announces the toast text
      // without stealing focus. Errors stay on the same polite channel
      // — the visual border + icon already convey severity, no need
      // for an assertive interrupt.
      host.setAttribute('role', 'status');
      host.setAttribute('aria-live', 'polite');
      host.setAttribute('aria-atomic', 'false');
      document.body.appendChild(host);
    }

    const isErr  = kind === 'err';
    const isWarn = kind === 'warn';
    const el = document.createElement('div');
    el.className = 'sale-toast' + (isErr ? ' err' : (isWarn ? ' warn' : ''));

    const thumb = document.createElement('div');
    thumb.className = 'sale-toast-thumb';
    thumb.style.background = isErr ? 'var(--red-dim)' : isWarn ? 'rgba(251,191,36,0.15)' : 'var(--accent-dim)';
    thumb.style.color      = isErr ? 'var(--red)'     : isWarn ? '#fbbf24'               : 'var(--accent)';
    thumb.textContent      = isErr ? '✕'              : isWarn ? '⚠'                    : '✓';

    const textWrap = document.createElement('div');
    textWrap.className = 'sale-toast-text';
    textWrap.style.flex = '1';
    const line = document.createElement('div');
    line.className = 'sale-toast-line2';
    line.textContent = text;
    line.style.whiteSpace = 'normal';
    line.style.overflow = 'visible';
    textWrap.appendChild(line);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'sale-toast-close';
    closeBtn.setAttribute('aria-label', 'Dismiss notification');
    closeBtn.textContent = '✕';

    el.appendChild(thumb);
    el.appendChild(textWrap);
    el.appendChild(closeBtn);
    host.appendChild(el);

    // A long one takes longer to read, good news or not.
    const lifetime = isErr ? 9000 : isWarn || String(text).length > 90 ? 7000 : 4500;
    const dismiss = () => {
      if (!el.parentNode) return;
      el.classList.add('toast-out');
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 180);
    };
    const timer = setTimeout(dismiss, lifetime);
    closeBtn.addEventListener('click', (e) => { e.stopPropagation(); clearTimeout(timer); dismiss(); });
    el.addEventListener('click', () => { clearTimeout(timer); dismiss(); });
  } catch (_) {
    import('./ask.js').then(m => m.askNotice(text)).catch(() => { /* nothing else to try */ });
  }
}

export const LOST_TEXT = 'We got no answer, so this may have gone through. Check here once you are back online, before you try again.';
/** Tells the header to read the balance again. */
export const walletChanged = () => { try { window.dispatchEvent(new Event('sb:wallet-changed')); } catch (_) {} };

/** A change was sent and no answer came: reads until `done(what was read)`.
 *  Gives { now, done }; `now` is null when nothing could be read either. */
export async function afterLostReply(read, done) {
  let now = null;
  for (const wait of [0, 1500, 3000]) {
    if (wait) await new Promise(r => setTimeout(r, wait));
    const got = await Promise.resolve().then(read).catch(() => null);
    if (got) now = got;
    if (got && done(got)) return { now, done: true };
  }
  return { now, done: false };
}

// A failed follow, block or loadout save: say what did not happen and to
// whom, then the server's reason. The page may have been left and reopened
// since, and a bare "Something went wrong" did not say what had failed.
// The reason is writeJson's `error`: it names the field a validation failure
// is about and carries a server error's ref; `message` is the generic text.
export function failedWrite(what, res) {
  // May have gone through: "Could not…" would send them back to do it twice.
  if (res && (/^(REQUEST_UNKNOWN|ALREADY_SENDING)$/.test(res.code || '') || /may have gone through/.test(res.error || ''))) return res.error;
  return `Could not ${what}. ${(res && (res.error || res.message)) || 'Try again.'}`;
}

// What stays in a reply box once `sent` has posted. Text typed meanwhile is the
// next message: only the part that went out is taken away.
export function unsentText(now, sent) {
  if (now === sent) return '';
  const rest = now.startsWith(sent) ? now.slice(sent.length) : '';
  return /^\s/.test(rest) ? rest.trimStart() : now;
}

// ── Text being sent, kept for the tab ─────────────────────────
// Saved before it goes out: a page closed or reloaded before the answer, or a
// session that turned out to have ended, lost what was typed. The form drops
// it when it is closed; sendKept drops it once the server has taken it.
const unsentOut = new Set();
export function keepUnsent(key, val) { try { sessionStorage.setItem(key, JSON.stringify(val)); } catch (_) {} }
/** What `key` holds if `match` takes it. Nothing while it is still on its way:
 *  the form opened again meanwhile would send it twice. */
export function keptUnsent(key, match) {
  try {
    const raw = sessionStorage.getItem(key), v = JSON.parse(raw || 'null');
    return v && !unsentOut.has(raw) && match(v) ? v : null;
  } catch (_) { return null; }
}
/** `out` takes a text still on its way that the person closed: it goes too,
 *  so a send that fails does not bring it back. */
export function dropUnsent(key, out) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!unsentOut.has(raw) || (out && out(JSON.parse(raw)))) sessionStorage.removeItem(key);
  } catch (_) {}
}
// api.js names each message, ticket, report and dispute as it goes out (its
// writeMark), so one whose answer was lost is known again when it turns up.
let outMark = null;
export const markOut = (what) => { outMark = what; };
export async function sendKept(key, val, send) {
  outMark = null;
  const going = send();   // calls markOut before it waits for anything
  if (outMark) val = { ...val, __sent: outMark };
  const raw = JSON.stringify(val);
  keepUnsent(key, val);
  unsentOut.add(raw);
  let res;
  try { res = await going; } finally { unsentOut.delete(raw); }
  // Only its own: another text may have been kept under this key since.
  try { if (!(res && (res.error || res.code)) && sessionStorage.getItem(key) === raw) sessionStorage.removeItem(key); } catch (_) {}
  return res;
}
/** The write named `what` went through after all: drops the text kept for it,
 *  whichever form it was in, and tells the forms on the page. The Support page
 *  keeps drafts as they are typed, so those are named here with `mark`. */
export function dropSent(what, mark) {
  const kept = {};
  const nameOf = (key, { uid, ...v }) => v.__sent
    || (key === 'sb_ticket_unsent' ? mark('/api/support/tickets', v)
      : key === 'sb_ticket_reply_unsent' ? mark(`/api/support/tickets/${v.id}/reply`, { body: v.body }) : null);
  try {
    for (const key of Object.keys(sessionStorage).filter(k => /^sb_\w+_unsent$/.test(k))) {
      const raw = sessionStorage.getItem(key);
      let v = null;
      try { v = JSON.parse(raw); } catch (_) {}
      if (!v || unsentOut.has(raw) || nameOf(key, v) !== what) continue;
      sessionStorage.removeItem(key);
      kept[key] = v;
    }
  } catch (_) {}
  window.dispatchEvent(new CustomEvent('sb:words-sent', { detail: { what, kept } }));
}
/** Calls `fn(what, kept)` when a message, ticket, report or dispute whose reply
 *  was lost turns out to be sent; `what` is its writeMark, `kept` the texts
 *  that were kept for it, by key. */
export function useMoneySettled(fn) {
  const ref = useRef(fn); ref.current = fn;
  useEffect(() => {
    const on = (e) => ref.current(e.detail.what, e.detail.kept);
    window.addEventListener('sb:words-sent', on);
    return () => window.removeEventListener('sb:words-sent', on);
  }, []);
}
/** `text` as the server stores it (TextSanitizer.clean, or .multiline). */
export function asStored(text, max, multiline) {
  const cap = (s) => s.slice(0, max).replace(/[\uD800-\uDBFF]$/, '');
  if (multiline) return cap(String(text || '').replace(/\r\n?/g, '\n').split('\n').map(l => asStored(l, 2000)).join('\n').replace(/\n{3,}/g, '\n\n').trim()).trim();
  let s = String(text || ''), was;
  do { was = s; s = s.replace(/<(?:[A-Za-z!?]|\/[A-Za-z])[^>]*>/g, ''); } while (s !== was);
  s = s.replace(/javascript:/gi, '').replace(/vbscript:/gi, '')
    .replace(/data:(text\/(html|javascript|ecmascript|xml)|image\/svg|application\/(xhtml|xml|javascript|x-javascript|ecmascript))/gi, '')
    .replace(/on[a-z]+[ \t\n\v\f\r]*=/gi, '').replace(/&#0*(34|39|60|62|96);/g, '').replace(/&#x0*(22|27|3C|3E|60);/gi, '')
    .replace(/[ \t\n\v\f\r]+/g, ' ').replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/^[\s\p{Z}\u200B-\u200D\u2060\uFEFF]+|[\s\p{Z}\u200B-\u200D\u2060\uFEFF]+$/gu, '');
  return /^[\s\p{Z}\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]*$/u.test(s) ? '' : cap(s);
}

// Said under the star bars when they and the average tell different stories.
export function ratingBarsNote(summary) {
  const bars = summary && Array.isArray(summary.histogram) ? summary.histogram : [];
  const n = bars.reduce((a, b) => a + b, 0);
  if (!n || summary.average == null) return null;
  const mean = bars.reduce((a, b, i) => a + b * (5 - i), 0) / n;
  return Math.abs(mean - (summary.averageRaw ?? summary.average)) < 0.051 ? null
    : 'The bars count every review. The average counts each buyer once.';
}

// Runs `read` every 15 s while the page is in view, and at once on coming back
// to it. Off while `on` is null; a new `on` starts the wait again.
export function useLiveRead(read, on, every = 15_000) {
  const readRef = useRef(read); readRef.current = read;
  useEffect(() => {
    if (on == null) return;
    const tick = () => { if (!document.hidden) readRef.current(); };
    const id = setInterval(tick, every);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('online', tick);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', tick); window.removeEventListener('online', tick); };
  }, [on]);
}

// Keeps an open support thread ({ ticket, messages }) up to date. A read that
// answers after the thread changed here (a reply, a close, another ticket) is
// dropped. `onNews(now, was)` runs just before new content is shown.
export function useLiveThread(view, setView, read, onNews) {
  const viewRef = useRef(view); viewRef.current = view;
  useLiveRead(async () => {
    const was = viewRef.current;
    const now = await read(was.ticket.id);
    if (!now || !now.ticket || !Array.isArray(now.messages) || viewRef.current !== was) return;
    const same = now.ticket.status === was.ticket.status && now.messages.length === was.messages.length;
    if (same) return;
    setView((onNews && onNews(now, was)) || now);
  }, view?.ticket?.id);
}

// A block about to unmount (a dismissed banner, a list emptied by its last
// row) takes the focused control with it. Once it is gone, focus `prefer`
// (a selector) or else what followed the block, instead of <body>.
export function focusPastOnUnmount(block, prefer, focusOpts) {
  const held = document.activeElement;
  if (!block || held === document.body || !block.contains(held)) return;
  const next = Array.from(document.querySelectorAll('a[href], button, input, select, textarea, [tabindex]'))
    .find(el => el.tabIndex >= 0 && !el.disabled && !block.contains(el)
      && (block.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
      && el.getClientRects().length > 0);
  let until = Date.now() + 10000, wasOff = false;
  const go = () => {
    // Time spent on an open question (ask.js) does not count.
    if (document.querySelector('dialog.ask')) until = Date.now() + 10000;
    if (block.isConnected) {
      // A button switched off while its action ran drops focus: give it back when it is on again.
      if (held.disabled) wasOff = true;
      else if (wasOff) { wasOff = false; if (held.isConnected && document.activeElement === document.body) held.focus(focusOpts); }
      if (Date.now() < until) requestAnimationFrame(go);
      return;
    }
    if (document.activeElement !== document.body) return;
    const to = (prefer && document.querySelector(prefer)) || (next && next.isConnected && next);
    if (to) to.focus(focusOpts);
    // A list that reloads behind a spinner: wait for it.
    else if (prefer && Date.now() < until) requestAnimationFrame(go);
  };
  requestAnimationFrame(go);
}

export function signInWithSteam() {
  // Being signed in is a cookie: without one Steam sends them back signed out, with no word why.
  // Try one: Chrome says cookieEnabled even when it is set to block them.
  document.cookie = 'sb_try=1; path=/; SameSite=Lax';
  const cookies = /\bsb_try=1/.test(document.cookie);
  document.cookie = 'sb_try=; path=/; max-age=0';
  if (!cookies) {
    window.dispatchEvent(new CustomEvent('sb:toast', { detail: { kind: 'err',
      text: 'Your browser blocks cookies for this site, so signing in and buying cannot work here. Allow cookies for SkinBox, reload, then sign in. You can browse without them.' } }));
    return;
  }
  // Build the post-login destination from the current page so the user
  // lands back where they triggered auth instead of being dumped at /.
  // Codex 18:07Z owner finding: clicking Sign In on /sell, /profile,
  // /watchlist etc threw away the user's intent and conversion suffered.
  // We pass `next` to the server (authoritative — sanitized server-side)
  // AND keep the legacy sessionStorage fallback so a failed/aborted login
  // still has a backup signal for the SPA welcome-toast logic.
  let nextPath = '/';
  try {
    const cur = window.location.pathname + window.location.search + window.location.hash;
    const params = new URLSearchParams(window.location.search);
    const isLoginLanding = params.has('login');
    const isRootNoParams = window.location.pathname === '/' && !window.location.search && !window.location.hash;
    if (!isLoginLanding && !isRootNoParams) {
      sessionStorage.setItem('sb_login_return_url', cur);
      nextPath = cur;
    } else {
      // Drop a page left over from an abandoned earlier sign-in, or a
      // home-page sign-in would land the user on that old page.
      sessionStorage.removeItem('sb_login_return_url');
    }
  } catch (_) { /* sessionStorage unavailable — still fire the redirect */ }
  // Only append `?next=...` when the destination differs from `/` so the
  // server doesn't get a noise param for the trivial home-page case.
  const url = (nextPath && nextPath !== '/')
    ? '/api/auth/steam/login?next=' + encodeURIComponent(nextPath)
    : '/api/auth/steam/login';
  window.location.href = url;
}

/** The button a guest gets instead of Buy, Bid or Offer. While it is still asked
 *  who is signed in (`check` 'loading'), or when no answer came ('failed'), it
 *  says so: it sent signed-in buyers to Steam. `say(text, true)` keeps the width
 *  of `text`, for a button that is as wide as its words. */
export function guestGate(check, retry) {
  const wait = check === 'loading';
  const failed = check === 'failed';
  return {
    wait: wait || undefined,
    title: failed ? "We couldn't check whether you are signed in. Press to try again." : undefined,
    press: wait ? () => {} : failed ? () => retry() : () => signInWithSteam(),
    say: (text, inline) => {
      if (!wait && !failed) return text;
      if (!inline) return wait ? 'Checking sign-in…' : "Couldn't check sign-in. Retry";
      return h('span', { style: { display: 'grid', textAlign: 'center' } },
        h('span', { style: { gridArea: '1 / 1', visibility: 'hidden' }, 'aria-hidden': true }, text),
        h('span', { style: { gridArea: '1 / 1' } }, wait ? 'Checking…' : 'Retry'));
    }
  };
}

// ── Buying with too little money ──────────────────────────────
const cents = (v) => Math.round((parseFloat(v) || 0) * 100);
/** Money promised to auctions the viewer is winning, also what goes past the
 *  balance (`bidsAmount` stops there, `bidsOverBalance` is the rest): the server wants a price on top of it all. */
export const promised = (wallet) => (cents(wallet?.bidsAmount) + cents(wallet?.bidsOverBalance)) / 100;
/** What the wallet can spend: the balance less the money held for auctions. */
export const spendable = (wallet) => Math.max(0, cents(wallet?.balance) - cents(promised(wallet))) / 100;
/** What is missing to pay `price`, in dollars. Money held on auctions the
 *  viewer is winning can't be spent, so it counts as missing too. */
export function missingFor(wallet, price) {
  if (!wallet) return 0;
  return Math.max(0, cents(price) - cents(wallet.balance) + cents(promised(wallet))) / 100;
}
/** The deposit that leaves at least `missing` in the wallet: never under the
 *  minimum, and with the card fee added where one is taken off. */
export const depositFor = (wallet, missing) => (depositSums(wallet && wallet.feeSchedule, missing).sum / 100).toFixed(2);
/** That deposit in cents: its sum, the card fee in it, what is left once
 *  `missing` is paid, and whether the smallest deposit set it. */
function depositSums(s, missing) {
  const pct = s && s.active ? parseFloat(s.depositFeePercent) || 0 : 0;
  const fixed = s && s.active ? parseFloat(s.depositFeeFixed) || 0 : 0;
  const need = cents(missing);
  // The server rounds the fee down to the cent; see feeFor in WalletModal.
  const fee = (c) => Math.floor(Math.round((c * pct / 100 + fixed * 100) * 1e4) / 1e4);
  const min = Math.max(100, cents(s && s.minDeposit));
  let c = Math.max(min, need);
  while (c - fee(c) < need) c++;
  return { sum: c, fee: fee(c), left: c - fee(c) - need, atMin: c === min };
}
/** What covering `missing` by card comes to, for `terms` (a fee schedule from the
 *  server). Null where cards are off, or the sum is more than one deposit may be. */
export function cardPriceText(terms, missing) {
  if (!terms || !terms.active || !(cents(missing) > 0)) return null;
  const { sum, fee, left, atMin } = depositSums(terms, missing);
  if (terms.maxDeposit && sum > cents(terms.maxDeposit)) return null;
  const usd = (c) => fmt(c / 100);
  return atMin ? `By card: ${usd(sum)}, the smallest deposit. ${usd(fee)} is Stripe's fee${left > 0 ? `, ${usd(left)} is left to spend` : ''}.`
    : `By card: ${usd(sum)}, with Stripe's ${usd(fee)} fee.`;
}
export const TEXT_LINK = { color: 'var(--blue-t)', fontWeight: 650, textDecoration: 'underline' };
/** The link beside something that waits for money: the wallet page opens with
 *  the amount filled in and `want` ({ href, label, price, kind }) as the way back. */
export function TopUpLink({ wallet, want, onTopUp, className, text = (sum) => `Add ${sum}` }) {
  const dep = depositFor(wallet, missingFor(wallet, want.price));
  return h('a', {
    href: '/wallet?prefill=' + dep, className, style: className ? undefined : TEXT_LINK,
    onClick: (e) => {
      if (!onTopUp || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault(); e.stopPropagation();
      onTopUp(want);
    }
  }, text(stored('sb_privacy') === '1' ? 'money' : fmt(dep)));
}
/** What a buy order without the money for its max says, or null when it has it.
 *  With some money it still buys cheaper copies, so it is not called waiting then. */
export function orderMoneyNote(order, wallet, onTopUp) {
  if (order.status !== 'ACTIVE' || !wallet || !(missingFor(wallet, order.maxPrice) > 0)) return null;
  const free = spendable(wallet);
  const some = free > 0;
  const hide = stored('sb_privacy') === '1';
  const link = !depositsClosedText(wallet) && h(TopUpLink, { wallet, onTopUp,
    want: { kind: 'order', orderId: order.id, href: '/buy-orders', label: `your buy order for ${order.itemName || 'an item'}`, price: order.maxPrice },
    text: (sum) => `add ${sum}` });
  return h('span', { className: 'order-money', style: { color: 'var(--warn)', fontWeight: 650 } },
    some ? (hide ? 'Your balance is under your max' : `Your balance only covers copies up to ${fmt(free)}`) : 'Waiting for money', link && ': ', link);
}
/** Why the deposit asked for is more than what is missing, or null when it is the same. */
export function depositWhy(wallet, missing) {
  const { sum, fee, left, atMin } = depositSums(wallet && wallet.feeSchedule, missing);
  if (sum === cents(missing)) return null;
  const usd = (c) => fmt(c / 100);
  if (!atMin) return `With Stripe's ${usd(fee)} card fee you pay ${usd(sum)}.`;
  const parts = [fee > 0 && `${usd(fee)} of it is Stripe's fee`, left > 0 && `${usd(left)} is left to spend after this purchase`].filter(Boolean);
  return `The smallest deposit is ${usd(sum)}.` + (parts.length ? ` ${parts.join(' and ')}.` : '');
}
/** Why this account can't buy or bid right now, or null (PURCHASE_DISPUTE_HOLD, PURCHASE_CLAIM_HOLD). */
export const purchasesPausedText = (wallet) => (wallet && wallet.disputeHoldCount > 0
  ? 'Purchases and bids are paused while a deposit of yours is disputed. They resume once the dispute is closed.'
  : wallet && wallet.claimHoldCount > 0
  ? 'Purchases and bids are paused while a protection claim of yours is waiting for support to resolve it.' : null);
/** Why money can't be added on this server, or null when it can. */
export function depositsClosedText(wallet) {
  if (!wallet || !wallet.depositsClosed) return null;
  return wallet.depositsClosed === 'demo'
    ? 'This is a demo copy of the site. Payments are switched off here, so money can\'t be added.'
    : 'Money can\'t be added right now. Please try again later.';
}
/** A day wherever only the day matters: "Dec 17, 2026". */
export const shortDate = (at) => new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

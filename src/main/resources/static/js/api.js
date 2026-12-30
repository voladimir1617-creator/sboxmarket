// Centralised fetch helpers. Every call the frontend makes lives here so
// request shaping, error handling and the API base path are in one spot.
import { API, noteServerClock, markOut, dropSent } from './utils.js';

// ── Service-health broadcast ──────────────────────────────────
// `sb:service-unavailable` / `sb:service-restored` drive the top-of-app
// "SkinBox is temporarily unavailable" banner (app.js ~5291 listener,
// ~5684 render). Two separate things stopped it ever appearing.
//
//  1. THE STATUS LIST WAS AN ENUMERATION. `safeJson` fired the event for
//     503, 502 and 504 only — and 500, the single most common way a Spring
//     app fails, was not on it. MEASURED with every /api/ call forced:
//     at 503 the banner rendered and the listener counted 3 events; at 500
//     it rendered nothing and counted ZERO. An allowlist of failure codes
//     is the same defect as an allowlist of success codes — whatever it
//     forgets reads as healthy.
//
//  2. ONLY `safeJson` FIRED THEM. ~30 helpers in this file and 9 call
//     sites in app.js call `fetch` directly, so the home page, the market
//     grid and the catalogue could each fail end-to-end without the banner
//     ever being asked to appear.
//
// (1) is fixed by taking the whole 5xx CLASS rather than a longer list.
// Every 5xx is the server stating that IT failed — not that the request
// was wrong — and there is no 5xx that means "carry on": 500/502/503/504
// are the outage codes in practice, and 501/505/507/508/511 are equally
// "this server cannot serve you right now". 4xx deliberately stays out and
// stays per-endpoint, because a 401/403/404/409 is a specific, true answer
// about THIS request that only the calling code can interpret.
//
// (2) is fixed by broadcasting from the one place every call already goes
// through — the fetch interceptor below — instead of asking 40 call sites
// to remember.
export function isOutageStatus(status) {
  return Number.isFinite(status) && status >= 500 && status <= 599;
}
function sbDispatch(name, detail) {
  try { window.dispatchEvent(new CustomEvent(name, { detail })); } catch (_) {}
}
function noteApiStatus(status) {
  if (isOutageStatus(status)) sbDispatch('sb:service-unavailable');
  else if (status >= 200 && status < 400) sbDispatch('sb:service-restored');
}

// ── Refused reads (429) ───────────────────────────────────────
// On a busy page the server can refuse one read of many ("too many requests,
// come back in N s"). Most sections treat any failure as "nothing here" and
// just vanish, so ask once more when the server says to, here where every
// read passes. Once only, and never for longer than the limiter's own 10 s
// window (it answers 1 to 11). A 5xx is not retried: the server is already
// struggling, and the page says so. `retryRefused: false` in the call's options
// opts out, for a lookup that is worthless seconds later.
const REFUSED_READ_MAX_WAIT_S = 11;
function retryRefusedRead(r, signal, again) {
  if (r.status !== 429) return r;
  const wait = parseInt(r.headers.get('Retry-After'), 10);
  if (!(wait >= 0 && wait <= REFUSED_READ_MAX_WAIT_S)) return r;
  return new Promise((resolve) => {
    // Up to half a second of spread, so a page's refused reads don't all
    // land in the first instant of the new window.
    const id = setTimeout(() => resolve(again()), wait * 1000 + Math.random() * 500);
    if (signal) signal.addEventListener('abort', () => { clearTimeout(id); resolve(r); }, { once: true });
  });
}

// ── Shared reads ──────────────────────────────────────────────
// A signed-in page opening asked for the same trades and counts from two or
// three places within a second or two. Those now share one answer, at most a
// few seconds old. It is let go the moment it could be out of date or someone
// else's: a press or a key, a write (when sent and when answered), an account
// change, and coming back to the tab, or the
// connection going or returning.
const SHARED_READ_MS = 5000;
const sharedReads = new Map();
const forgetSharedReads = () => sharedReads.clear();
if (typeof window !== 'undefined') {
  // Asked for before anything on the page hears the same event.
  // (The window itself: a field taking focus says nothing.)
  ['focus', 'online', 'offline', 'sb:trades-changed'].forEach(t => window.addEventListener(t, e => { if (e.target === window) forgetSharedReads(); }, true));
  // Another tab. The page's own such events only tell of a display setting.
  window.addEventListener('storage', e => { if (e.isTrusted) forgetSharedReads(); }, true);
  ['click', 'keydown', 'visibilitychange'].forEach(t => document.addEventListener(t, forgetSharedReads, true));
  window.addEventListener('pageshow', e => { if (e.persisted) forgetSharedReads(); }, true);
  // The Offers page also says so when it has only just opened: nothing changed then.
  window.addEventListener('sb:offers-changed', e => { if (e.detail !== 'opening') forgetSharedReads(); }, true);
}
/** GET `url`, or the answer another part of the page has just asked for.
 *  `fresh` asks again, for the others too. Rejects like fetch. */
export async function sharedRead(url, fresh = false) {
  let s = sharedReads.get(url);
  if (fresh || !s || Math.abs(Date.now() - s.at) > SHARED_READ_MS) {
    s = { at: Date.now(), p: fetchT(url, { credentials: 'same-origin' }, READ_TIMEOUT_MS) };
    sharedReads.set(url, s);
    // A failure is nobody else's answer.
    const drop = () => { if (sharedReads.get(url) === s) sharedReads.delete(url); };
    s.p.then(r => { if (!r.ok) drop(); }, drop);
  }
  return (await s.p).clone();
}

// ── Dropped reads ─────────────────────────────────────────────
// On a weak phone signal one request in many is simply lost, and the page then
// asked the visitor to press Retry. Ask once more first. Reads only: a lost
// write may have gone through. Not when the page gave up on it itself (abort,
// timeout), nor offline, where the banner speaks and the page catches up.
const DROPPED_READ_WAIT_MS = 700;
function askAgainIfDropped(e, signal, again) {
  if (e?.name === 'AbortError' || signal?.aborted || navigator.onLine === false) throw e;
  return new Promise((ok) => setTimeout(ok, DROPPED_READ_WAIT_MS)).then(again);
}

// POSTs the page sends by itself to draw hearts, carts and saved searches.
const LOOKUP_POST = /\/api\/(?:watchlist|cart|saved-searches)\/bulk$/;
/** Set while the page starts over because the browser changed accounts, until
 *  it has said so: 'press' when something pressed was refused, else 'lookup'. */
export const ACCOUNT_SWITCHED_KEY = 'sb_account_switched';

// ── CSRF interceptor ──────────────────────────────────────────
// The server plants an `sbox_csrf` double-submit cookie on every response.
// For any non-GET request to /api/** we have to echo it back in the
// X-CSRF-Token header. Rather than thread this through every helper, we
// monkey-patch the global fetch once so every existing call picks it up.
(function installCsrfInterceptor() {
  if (typeof window === 'undefined' || window.__sboxFetchPatched) return;
  window.__sboxFetchPatched = true;
  const native = window.fetch.bind(window);
  const csrfToken = () => {
    try {
      const m = document.cookie.match(/(?:^|; )sbox_csrf=([^;]+)/);
      return m ? decodeURIComponent(m[1]) : '';
    } catch { return ''; }
  };
  window.fetch = function patchedFetch(input, init) {
    const req = init || {};
    const method = (req.method || (typeof input === 'object' && input?.method) || 'GET').toUpperCase();
    const url = typeof input === 'string' ? input : input?.url || '';
    const isApi = url.includes('/api/');
    const isWrite = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
    if (isApi && isWrite) {
      req.credentials = req.credentials || 'same-origin';
      req.headers = Object.assign({}, req.headers || {}, { 'X-CSRF-Token': csrfToken() });
      // Who this page shows as signed in. The server refuses the write when
      // another tab has since switched this browser to another account.
      if (moneyUser !== null) req.headers['X-Request-User'] ??= String(moneyUser);
    }
    // Cookies cleared while the page was open: the server refuses the write
    // before any of it runs, and its answer plants a new token. Send it once
    // more with that token.
    const sent = isApi && isWrite ? req.headers['X-CSRF-Token'] : null;
    const newToken = async (r) => {
      if (r.status === 409) {
        // Nothing was sent: everything on screen belongs to the other account.
        if ((await r.clone().json().catch(() => null))?.code === 'ACCOUNT_SWITCHED') sbDispatch('sb:account-switched', LOOKUP_POST.test(url) && !pressing.size ? 'lookup' : 'press');
        return r;
      }
      if (r.status !== 403) return r;
      const body = await r.clone().json().catch(() => null);
      const token = csrfToken();
      if (body?.code !== 'CSRF_MISMATCH' || !token || token === sent) return r;
      req.headers['X-CSRF-Token'] = token;
      return native(input, req);
    };
    const changes = isApi && isWrite && !LOOKUP_POST.test(url);
    if (changes) forgetSharedReads();
    const p = !isApi ? native(input, req)
      : isWrite ? native(input, req).then(newToken).finally(() => { if (changes) forgetSharedReads(); })
        : req.retryRefused === false ? native(input, req)
          : native(input, req).catch((e) => askAgainIfDropped(e, req.signal, () => native(input, req)))
            .then((r) => retryRefusedRead(r, req.signal, () => native(input, req)));
    // Health broadcast for EVERY /api/ call — including the ~30 helpers in
    // this file and the 9 in app.js that never touch `safeJson`, which is
    // why a blanket 5xx used to leave the home page, the market grid and
    // the catalogue silently empty with no banner.
    //
    // Two deliberate exclusions:
    //  · `/api/client-errors` — the client-error reporter. Its own failure
    //    must not be able to raise an outage banner about itself.
    //  · `sb:session-expired` is NOT dispatched here. A 401 is the NORMAL
    //    answer for an anonymous visitor on /api/watchlist, /api/cart and
    //    /api/profile/me, so broadcasting it from a blanket interceptor
    //    would toast "sign in again" on every signed-out page load.
    //    `safeJson` keeps its own, debounced, read-path 401 dispatch.
    if (!isApi || url.indexOf('/api/client-errors') >= 0) return p;
    return p.then(
      (r) => { noteApiStatus(r && r.status); return r; },
      (e) => { sbDispatch('sb:service-unavailable'); throw e; }
    );
  };
})();

// ── Fetch timeout (customer-readiness BLOCKER fix) ────────────────
// Browsers apply NO default timeout to fetch(), so on flaky mobile/wifi a
// socket can stay open with no bytes and `await fetch` hangs forever. That
// previously trapped a customer in the non-dismissable "Placing order…"
// confirm dialog with money possibly in transit (the busy latch's `finally`
// never ran). Wrapping every call in an AbortController + timeout means a
// stalled request ABORTS → throws → falls into the existing catch blocks
// below → the busy latch clears and the user gets a real "network error"
// instead of an eternal spinner. Reads get a tight ceiling; writes (money
// POSTs can be legitimately slow) get a generous one.
const READ_TIMEOUT_MS = 20_000;
const WRITE_TIMEOUT_MS = 45_000;
async function fetchT(url, opts, ms) {
  const ctrl = new AbortController();
  const id = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, Object.assign({}, opts, { signal: ctrl.signal }));
  } finally {
    clearTimeout(id);
  }
}

/**
 * "We could not read the server" — thrown by `safeJson` ONLY for callers that
 * opted in with `meta.throwOnFailure`.
 *
 * <b>Why this type exists.</b> `safeJson` returns `null` for every kind of
 * failure, and its list-shaped callers all collapsed that `null` into `[]`.
 * An empty array is a POSITIVE claim — "the server answered, and the answer is
 * nothing" — so a 500 on `/api/listings` rendered the marketplace's
 * "Marketplace is empty · Be the first to list an item" empty-state, and a 500
 * on `/api/items/{id}` rendered "Item not found · has been removed or never
 * existed". Both are confident, specific, FALSE statements made at the exact
 * moment the platform is broken, and neither offered a Retry.
 *
 * That is this codebase's recurring defect: a missing signal rendered as a
 * healthy one. The stall page already got this right (`__notFound` vs
 * `__error` → "Couldn't load this stall" + Retry); the market grid and the
 * item page did not. `status` is 0 for a transport-level failure (offline,
 * DNS, TLS, abort/timeout) and the HTTP status otherwise.
 *
 * Statuses a caller listed in `meta.expect` are NOT failures — `expect` means
 * "this status is a normal outcome for this endpoint" (a 404 from
 * `/listings/item/{id}` is genuinely "no listings"), so those still return
 * `null` and never throw.
 */
export class ApiUnavailableError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiUnavailableError';
    this.status = status || 0;
  }
}

async function safeJson(url, opts, meta) {
  // Opt-in only. Every existing caller passes no meta (or only `expect`) and
  // keeps the exact null-on-failure contract it was written against.
  const strict = !!(meta && meta.throwOnFailure);
  // The throw CANNOT happen inside the try below: this function's own
  // catch would swallow it and hand back the very null we are trying to
  // stop returning. So the fault is RECORDED here and raised once, after
  // the try/catch, at the single exit at the bottom.
  let failure = null;
  let body = null;
  try {
    const r = await (meta?.shared ? sharedRead(url) : fetchT(url, opts, READ_TIMEOUT_MS));
    if (!r.ok) {
      // Session-revoked broadcast (batch 604). Before this, a 401 on
      // a read operation (e.g. /api/profile/me after an admin force-
      // logout) silently returned null — the user saw empty states
      // without knowing their session died. Now reads dispatch the
      // same `sb:session-expired` event that write-ops already fire,
      // so the App flips `me` back to null + shows the friendly
      // toast. Debounced inside the app listener (10s) so a burst of
      // stale reads doesn't flash the toast repeatedly.
      if (r.status === 401) {
        try { window.dispatchEvent(new CustomEvent('sb:session-expired')); } catch (_) {}
      }
      // Maintenance / outage broadcast (batch 711). Any 5xx on a read
      // means the server is telling us IT failed — /api/ready's DB probe
      // failing over, maintenance mode, an unhandled exception, or an
      // edge nginx reporting the upstream pod as crashing/timing out.
      // Flip the SPA into a "SkinBox is temporarily unavailable" banner
      // instead of flashing empty-state cards across the UI. Debounced
      // inside the App listener.
      //
      // This used to enumerate 503/502/504 and MISSED 500 — measured, a
      // hard 500 on every endpoint produced no banner at all. See the
      // isOutageStatus() note at the top of this file for why the whole
      // 5xx class is the right unit. The interceptor above now fires the
      // same event for every /api/ call; this stays as the read-path's
      // own guarantee so the signal does not depend on window.fetch
      // still being ours.
      if (isOutageStatus(r.status)) {
        try { window.dispatchEvent(new CustomEvent('sb:service-unavailable')); } catch (_) {}
      }
      // Suppress the warn for callers that have explicitly opted into
      // expected non-2xx (read-by-id endpoints where the SPA already
      // surfaces a branded "not found" empty state — stall/loadout/item
      // dead links). Without this opt-out, every dead-link landing fired
      // 3-4 console.warns that read as a bug to anyone tailing the tab.
      // 401 is already handled above via sb:session-expired (friendly toast +
      // me→null), so its console.warn was pure noise — a stale read after a
      // session expiry painted a red "HTTP 401" line per poll. Mute it like the
      // opt-in expected statuses. (wave-146 audit)
      // A status the caller declared EXPECTED is a real answer, not a
      // fault — `/listings/item/{id}` 404s for an item nobody has listed,
      // and that genuinely means "no listings". Those never throw.
      const expected = !!(meta && Array.isArray(meta.expect) && meta.expect.indexOf(r.status) >= 0);
      const muted = r.status === 401 || expected;
      if (!muted) console.warn(`[${url}] HTTP ${r.status}`);
      if (strict && !expected) failure = new ApiUnavailableError(`HTTP ${r.status} from ${url}`, r.status);
      // `body` stays null — falls through to the tail, which returns null
      // for a non-strict caller exactly as before.
    } else {
      // Clear the maintenance banner as soon as a real response lands —
      // lets the UI auto-recover without a manual refresh when the pod
      // comes back.
      try { window.dispatchEvent(new CustomEvent('sb:service-restored')); } catch (_) {}
      body = await r.json();
    }
  } catch (e) {
    // Network-level failure (offline, DNS, TLS, timeout, CORS abort) — and
    // also a 200 whose body is not JSON, which is just as unreadable.
    // Pre-fix this swallowed silently — every dependent fetch returned
    // null, every consumer rendered "no listings / no items / no orders"
    // empty states, and the user had no signal that the network was
    // actually down. Now we fire the same service-unavailable event the
    // 503/502/504 branches use so the existing top-of-app banner says
    // "SkinBox is temporarily unavailable. Refreshed data will appear
    // once service is restored." The banner self-clears on the next 2xx
    // (sb:service-restored) so the UI auto-recovers without a refresh.
    try { window.dispatchEvent(new CustomEvent('sb:service-unavailable')); } catch (_) {}
    console.error(`[${url}] fetch failed:`, e);
    if (strict) {
      failure = new ApiUnavailableError(
        (e && e.name === 'AbortError')
          ? `request to ${url} timed out after ${READ_TIMEOUT_MS}ms`
          : `network failure on ${url}: ${e && e.message ? e.message : e}`,
        0);
    }
  }
  // One exit, one decision. A strict caller gets the fault; every other
  // caller gets the null it has always got.
  if (failure) throw failure;
  return body;
}

/**
 * Safe wrapper for write operations (POST/PUT/DELETE). Unlike safeJson
 * (which returns null on error), write ops need to surface the server's
 * error message so the UI can show it. Returns the parsed JSON on success,
 * or { error: "...", code: "..." } on failure — never throws.
 */
async function writeJson(url, opts) {
  const group = WRITE_GROUPS.find(([, re]) => re.test(url));
  if (!group) return MONEY_WRITE.test(url) ? writeMoney(url, opts) : writeJsonOnce(url, opts);
  const out = writesOut[group[0]];
  // The seller or loadout written to; null for a whole-list write (Unfollow all).
  const m = url.match(group[1]);
  const w = { id: m && /^\d+$/.test(m[1] || '') ? m[1] : null, p: writeJsonOnce(url, opts) };
  out.add(w);
  w.p.finally(() => out.delete(w));
  return w.p;
}
// Follow, block and loadout writes still on the wire. A page left and
// reopened while one was out re-read the old state ("Follow", the blocked
// row, "Private"), then the write's toast said otherwise; those reads wait.
// The Personal tab's email and Anonymous shop switches too: reopened mid-save,
// it showed the old setting and kept it after the save landed.
const WRITE_GROUPS = [['follows', /\/api\/follows(?:\/([^/?]*))?(?:[/?]|$)/], ['blocks', /\/api\/profile\/blocks(?:\/([^/?]*))?(?:[/?]|$)/], ['loadouts', /\/api\/loadouts(?:\/([^/?]*))?(?:[/?]|$)/],
  ['prefs', /\/api\/profile\/(?:email-notifications|anonymous-shop|email-mutes)()(?:[/?]|$)/],
  // Mark all read, read-batch, clear read: the Notifications page reopened
  // mid-write showed the rows unread under the write's "Marked N read" toast.
  ['notifications', /\/api\/notifications(?:\/([^/?]*))?(?:[/?]|$)/]];
const writesOut = { follows: new Set(), blocks: new Set(), loadouts: new Set(), prefs: new Set(), notifications: new Set() };
// With an id, only writes to that seller or loadout (and, for follows, the
// whole-list ones) are waited for: another stall or loadout opens at once.
function writesLanded(group, id) {
  const ws = [...writesOut[group]].filter(w => id == null || w.id === String(id) || (group === 'follows' && w.id === null));
  return ws.length ? Promise.allSettled(ws.map(w => w.p)) : null;
}
// A buy, bid, order, listing or withdrawal whose reply is lost (a phone out of
// signal) may well have gone through. Each is named with a key, so the server
// can be asked what became of it instead of the page guessing "try again".
// Asking never carries out the request. Until the answer is known the question
// stays open, for every tab of this browser and after a reload or a closed tab:
// it is asked again when the connection returns, and before any other money
// request is sent. The answer is told once, in the tab the buyer is looking at.
const MONEY_WRITE = /\/api\/(?:listings\/(?:\d+\/(?:buy|report)|sell)|cart\/checkout|buy-orders|offers(?:\/\d+\/accept)?|bids(?:\/listing\/\d+\/buy-now)?|wallet\/withdraw|admin\/users\/\d+\/credit|csr\/users\/\d+\/goodwill|support\/(?:tickets(?:\/\d+\/reply)?|report-user\/\d+)|trades\/\d+\/(?:messages|dispute))$/;
// Words sent, not money: sent twice they are a second ticket or message. They
// use the same questions, but neither they nor a payment wait for each other.
const TALK_WRITE = /\/(?:support\/.+|messages|dispute|report)$/;
// Of those, the ones nobody files twice on purpose (a chat "ok" may be).
const FILING = /\/(?:tickets|report-user\/\d+|dispute|report)$/;
// Staff paying into (or taking from) a user's wallet.
const STAFF_MONEY = /\/users\/(\d+)\/(?:credit|goodwill)$/;
const ASK_AGAIN_MS = [1000, 3000, 8000];
// What each is called, and the page that shows whether it happened.
const MONEY_KINDS = [
  [/tickets$/, 'support ticket', 'Support', '/support'],
  [/reply$/, 'reply to support', 'the ticket', '/support'],
  [/report-user/, 'report', 'Support', '/support'],
  // No page lists these, and the server takes one per listing and person.
  [/\/report$/, 'report'],
  [/messages$/, 'trade message', 'the trade chat', '/profile/trades'],
  [/dispute$/, 'dispute', 'Profile › Trades', '/profile/trades'],
  [/credit$/, 'wallet adjustment', 'the balance in Admin › Users', '/admin?tab=users'],
  [/goodwill$/, 'goodwill credit', 'the balance in User Lookup', '/csr?tab=lookup'],
  [/withdraw$/, 'withdrawal', 'Wallet › History', '/wallet/history'],
  [/sell$/, 'listing', 'My Stall', '/me/stall'],
  [/buy-orders$/, 'buy order', 'Buy Orders', '/buy-orders'],
  [/accept$/, 'acceptance of the offer', 'Profile › Trades', '/profile/trades'],
  [/offers$/, 'offer', 'Offers', '/offers'],
  [/bids$/, 'bid', 'Profile › Active Bids', '/profile/autobids'],
  [/checkout$/, 'cart checkout', 'Profile › Trades and your Platform Inventory (Sell page)', '/profile/trades'],
  [/./, 'purchase', 'Profile › Trades and your Platform Inventory (Sell page)', '/profile/trades']
];
const kindOf = (q) => {
  const [re, name, ...rest] = MONEY_KINDS.find(([r]) => r.test(q.url));
  const user = STAFF_MONEY.exec(q.url);
  return [re, user ? `${name} for user #${user[1]}` : name, ...rest];
};
const lookFirst = (q) => (kindOf(q)[2] ? `Check ${kindOf(q)[2]} before you try again.` : 'You can send it again: it only counts once.');
let moneyUser = null;
let shownUser = null;   // the last account this page showed
// One localStorage entry per question, so two tabs never overwrite each other's.
// It says what was sent, never the two-step code, and moves on in this order:
//   on its way -> `lost` (the reply never came) -> `news` (the answer, not yet
//   told) -> `told` (when; gone a moment later).
const MONEY_KEY = 'sb_money_open:';
const SERVER_KEEPS_MS = 30 * 60_000;   // LostReplyFilter.KEEP_MS
const TOLD_MS = 3000;
// No page works on one question for longer; past this its tab is suspended or gone.
const PRESS_MAX_MS = 150_000;
const unstored = new Map();   // when the browser won't store anything
function keepMoney(q) {
  try { localStorage.setItem(MONEY_KEY + q.key, JSON.stringify(q)); unstored.delete(q.key); } catch (_) { unstored.set(q.key, q); }
}
function dropMoney(q) {
  unstored.delete(q.key);
  try { localStorage.removeItem(MONEY_KEY + q.key); } catch (_) {}
}
function readMoney(key) {
  try { return JSON.parse(localStorage.getItem(MONEY_KEY + key)) || unstored.get(key) || null; } catch (_) { return unstored.get(key) || null; }
}
/** This account's questions, oldest first. Clears out what nobody will ask about any more. */
function openMoney(uid) {
  let keys = [];
  try { keys = Object.keys(localStorage).filter(k => k.startsWith(MONEY_KEY)).map(k => k.slice(MONEY_KEY.length)); } catch (_) {}
  const out = [];
  for (const key of new Set([...keys, ...unstored.keys()])) {
    const q = readMoney(key), age = q ? Date.now() - q.at : 0;
    // Another account's is worth keeping only while the server can answer it.
    if (!q || !q.url || age > (q.uid === uid ? 48 : 1) * SERVER_KEEPS_MS || (q.told && Date.now() - q.told > TOLD_MS)) dropMoney({ key });
    else if (q.uid === uid) out.push(q);
  }
  return out.sort((x, y) => x.at - y.at);
}
// A tab holds a lock named after a question while a press of its own waits for
// the answer (the one that sent it, or a later one). A lock ends with its tab,
// so a closed one can't keep a question to itself. A browser without locks
// goes by the time instead.
const locks = typeof navigator !== 'undefined' ? navigator.locks : null;
const pressing = new Set();
async function withLock(name, fn, ifFree) {
  if (!locks) return fn();
  if (ifFree) return locks.request(name, { ifAvailable: true }, l => (l ? fn() : null));
  // Another tab may be suspended with the lock: don't wait for it for ever.
  const stop = new AbortController();
  const id = setTimeout(() => stop.abort(), 30_000);
  let started = false;
  try {
    return await locks.request(name, { signal: stop.signal }, () => { started = true; clearTimeout(id); return fn(); });
  } catch (e) {
    if (started) throw e;
    return fn();
  } finally { clearTimeout(id); }
}
/** Runs `fn` for a press that will itself report on question `key`: no tab
 *  asks about it or tells its answer on the side meanwhile. */
async function holdMoney(key, fn) {
  if (pressing.has(key)) return fn();
  pressing.add(key);
  try {
    return await (locks ? locks.request(MONEY_KEY + key, { ifAvailable: true }, fn) : fn());
  } finally { pressing.delete(key); }
}
/** Keys whose press is still being worked on, in any tab. */
async function heldMoney(qs) {
  let names = null;
  try { names = locks && (await locks.query()).held.map(l => l.name); } catch (_) {}
  return new Set(qs.filter(q => pressing.has(q.key) || (Date.now() - q.at < PRESS_MAX_MS
    && (names ? names.includes(MONEY_KEY + q.key) : !q.lost && Date.now() - q.at < WRITE_TIMEOUT_MS))).map(q => q.key));
}
const unsure = (q) => ({ code: 'NETWORK_ERROR',
  error: `The connection dropped before we got an answer, so your ${kindOf(q)[1]} may have gone through. We'll keep asking and tell you here.${kindOf(q)[2] ? ` Until then, check ${kindOf(q)[2]} before you try again.` : ''}` });
// No answer from our own server: nothing at all, a 5xx or 408 without one of
// our codes (a proxy's page), or a 2xx that isn't ours (a Wi-Fi sign-in page).
const unclear = (r) => !r || r.code === 'NETWORK_ERROR' || (r.code === 'SERVER_ERROR' && (r.httpStatus >= 500 || r.httpStatus === 408));
/** The same for a change the page itself checks up on, where our server saying
 *  in words that it failed is an answer. */
export const noAnswer = (r) => unclear(r) && !r?.said;
let lastAsked = 0;
const answers = new Map();   // what this page has been told, by key
/** The answer to an open question, or null while it is still not known. The
 *  server gives the same answer however often, and from whichever tab, it is asked. */
async function askMoney(q) {
  if (answers.has(q.key)) return answers.get(q.key);
  let r = { code: 'REQUEST_UNKNOWN', answered: true };
  const age = Date.now() - q.at;
  if (age < SERVER_KEEPS_MS) {
    lastAsked = Date.now();
    r = await writeJsonOnce(q.url, { method: 'POST', credentials: 'same-origin',
      headers: { 'X-Request-Key': q.key, 'X-Request-Check': String(age), 'X-Request-User': String(q.uid) } }, 25_000);
  }
  // A refusal counts only when it is about the request asked for (`answered`):
  // a 401, 429 or 503 met on the way says nothing about it.
  if (!r || (r.error && !r.answered)) return null;
  if (r.code === 'REQUEST_UNKNOWN') {
    r = { ...r, message: undefined, error: `We could not confirm your ${kindOf(q)[1]}. ${lookFirst(q)}` };
  }
  answers.set(q.key, r);
  return r;
}
const askLock = (q) => 'sb_money_ask:' + q.key;
function moneyNews(q, res) {
  const [, name, , href] = kindOf(q);
  if (res.code === 'REQUEST_UNKNOWN') return { text: res.error, kind: 'err', href };
  if (res.code === 'REQUEST_NOT_RECEIVED') return { text: `Your ${name} did not go through. You can try again.`, kind: 'err' };
  if (res.error) return { text: `Your ${name} did not go through: ${res.message || res.error}`, kind: 'err' };
  if (TALK_WRITE.test(q.url)) return { text: `Your ${name} was sent. No need to send it again.`, kind: 'ok', href };
  const price = parseFloat(res.price ?? q.amount);
  const what = res.results ? `${res.successful || 0} bought${res.failed ? `, ${res.failed} not bought` : ''}${res.unknown ? `, ${res.unknown} not confirmed: check ${kindOf(q)[2]} before you try again` : ''}`
    : [res.itemName && `"${res.itemName}"`, price > 0 && `$${price.toFixed(2)}`].filter(Boolean).join(', ');
  return { text: `Your ${name} went through${what ? `: ${what}` : ''}.${res.status === 'OUTBID' ? " You've since been outbid." : ''}`,
    kind: res.failed || res.unknown || res.status === 'OUTBID' ? 'warn' : 'ok', href: res.tradeOpened === false ? '/sell?source=internal' : href };
}
function tellMoney(news) {
  if (news.what) dropSent(news.what, writeMark);
  try { window.dispatchEvent(new CustomEvent('sb:money-settled', { detail: news })); } catch (_) {}
}
const newsOf = (q, res) => ({ ...moneyNews(q, res),
  // What was sent, for the form that still holds the same words.
  what: TALK_WRITE.test(q.url) && !res.error ? q.what : undefined,
  // What the page needs to empty the cart of what was bought.
  res: TALK_WRITE.test(q.url) ? { id: res.id } : res.results ? { results: res.results.map(({ listingId, status }) => ({ listingId, status })) } : {} });
/** Tells answers nobody has been told yet, once: in the tab in front, or when one next is. */
async function tellNews() {
  const mine = () => (moneyUser === null || document.visibilityState === 'hidden' ? [] : openMoney(moneyUser).filter(q => q.news));
  if (!mine().length) return;
  // Two windows in view: the one being used goes first.
  if (!document.hasFocus()) await new Promise(r => setTimeout(r, 400));
  await withLock('sb_money_tell', async () => {
    const held = await heldMoney(mine());
    for (const { news, ...q } of mine().filter(x => !held.has(x.key))) {
      keepMoney({ ...q, told: Date.now() });
      if (news.what && FILING.test(q.url)) filedLate.set(news.what, { at: Date.now(), res: news.res });
      tellMoney(news);
      setTimeout(() => openMoney(q.uid), TOLD_MS + 100);   // clears it away
    }
  });
}
let recheckTimer = 0, recheckMs = 5000;
/** Asks about lost requests no press is waiting on. One tab asks at a time. */
async function recheckMoney() {
  clearTimeout(recheckTimer);
  if (moneyUser === null) return;
  const uid = moneyUser, all = openMoney(uid).filter(q => !q.news && !q.told);
  const held = await heldMoney(all);
  for (const { key } of all.filter(q => !held.has(q.key))) {
    await withLock(askLock({ key }), async () => {
      const q = readMoney(key);
      if (!q || q.news || q.told) return;
      const res = await askMoney(q);
      const now = readMoney(key);   // a press may have told it meanwhile
      if (res && now && !now.news && !now.told) keepMoney({ ...now, news: newsOf(q, res) });
    }, true);
  }
  tellNews();
  clearTimeout(recheckTimer);
  if (moneyUser !== uid || !openMoney(uid).some(q => !q.news && !q.told)) { recheckMs = 5000; return; }
  recheckTimer = setTimeout(recheckMoney, recheckMs);
  recheckMs = Math.min(recheckMs * 2, 60_000);
}
window.addEventListener('online', () => { recheckMs = 5000; recheckMoney(); });
window.addEventListener('sb:service-restored', () => { if (Date.now() - lastAsked > 3000) recheckMoney(); });
window.addEventListener('storage', (e) => {
  if (!e.key || !e.key.startsWith(MONEY_KEY) || !e.newValue) return;
  // Told in another tab: this one may be the one that kept the text.
  try {
    const was = JSON.parse(e.oldValue || 'null')?.news;
    if (was?.what && JSON.parse(e.newValue).told) dropSent(was.what, writeMark);
  } catch (_) {}
  tellNews();
  // Another tab has lost one: be ready to take over if that tab is closed.
  clearTimeout(recheckTimer);
  recheckTimer = setTimeout(recheckMoney, recheckMs);
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { recheckMs = 5000; recheckMoney(); } });
/** Who this page shows as signed in: a question is only ever asked for the account that sent it. */
export function setMoneyUser(id) {
  if (moneyUser !== (id ?? null)) filedLate.clear();
  if (shownUser !== null && shownUser !== (id ?? null)) forgetSharedReads();
  moneyUser = id ?? null;
  shownUser = moneyUser ?? shownUser;
  recheckMoney();
}
// Tickets, reports and disputes this page was told were filed after all: the
// form may still be open, and the same words sent again are the same one.
const filedLate = new Map();
/** Names a write by what it sends. The words themselves are not kept in the browser. */
export function writeMark(url, body) {
  const text = JSON.stringify(body);
  // A staff note is about somebody: not kept either.
  if (!TALK_WRITE.test(url) && !STAFF_MONEY.test(url)) return url + ' ' + text;
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761); b = Math.imul(b ^ c, 1597334677);
  }
  return `${url} ${text.length} ${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}
async function writeMoney(url, opts) {
  if ((opts?.method || '').toUpperCase() !== 'POST') return writeJsonOnce(url, opts);
  let body = {};
  try { body = JSON.parse(opts.body || '{}'); } catch (_) {}
  // The two-step code changes every 30 s; the withdrawal is the same one.
  delete body.totpCode;
  const what = writeMark(url, body);
  markOut(what);
  const talk = TALK_WRITE.test(url);
  // The page is starting over as another account and hasn't said so yet: a
  // press now was meant for the one it showed before.
  const otherAccount = { code: 'ACCOUNT_SWITCHED', error: 'This browser is now signed in to another account, so nothing was sent.' };
  try {
    if (sessionStorage.getItem(ACCOUNT_SWITCHED_KEY)) {
      sessionStorage.setItem(ACCOUNT_SWITCHED_KEY, 'press');
      return otherAccount;
    }
  } catch (_) {}
  const late = filedLate.get(what);
  if (late && Date.now() - late.at < SERVER_KEEPS_MS) { filedLate.delete(what); return late.res; }
  // Pressed before the page knew who is signed in: find out, don't guess.
  let uid = moneyUser;
  try { uid ??= (await fetchMe({ throwOnFailure: true }))?.id ?? null; } catch (_) {
    return { code: 'NETWORK_ERROR', error: "We can't reach SkinBox right now, so nothing was sent. Try again in a moment." };
  }
  if (uid === null) return writeJsonOnce(url, opts);
  if (shownUser !== null && uid !== shownUser) {
    sbDispatch('sb:account-switched', 'press');
    return otherAccount;
  }
  // The same thing still on its way from another tab isn't lost, and asking now
  // could stop it. Wait to see how it ends.
  for (let i = 0; ; i++) {
    const sent = openMoney(uid).filter(q => q.what === what && !q.lost && !q.news && !q.told && !pressing.has(q.key));
    if (!sent.length || !(await heldMoney(sent)).size) break;
    if (i === 50) {
      return { code: 'ALREADY_SENDING', error: `The same ${kindOf(sent[0])[1]} is still being sent from another tab, so nothing was sent from here. ${lookFirst(sent[0])}` };
    }
    await new Promise(r => setTimeout(r, 300));
  }
  // An answer given a moment ago counts too: pressed before the buyer could read it.
  const before = openMoney(uid);
  const held = await heldMoney(before);
  for (const old of before.filter(q => q.lost || q.news || q.told || !held.has(q.key))) {
    const same = old.what === what;
    // Listing another item can't repeat anything, so it need not wait.
    if (!same && (/sell$/.test(url) || talk || TALK_WRITE.test(old.url))) continue;
    const res = await holdMoney(old.key, async () => {
      const got = await withLock(askLock(old), () => askMoney(old));
      if (got) dropMoney(old);
      return got;
    });
    if (!res) { recheckMoney(); return unsure(old); }
    if (res.code === 'REQUEST_UNKNOWN') return res;
    if (res.error) continue;
    if (same) return res;
    const news = newsOf(old, res);
    if (!old.told) tellMoney(news);
    return { code: 'EARLIER_REQUEST_DONE', error: `${news.text} Nothing else was sent. Press again if you still want this one too.` };
  }
  const key = crypto.randomUUID ? crypto.randomUUID()
    : Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const q = { key, url, what, amount: body.amount ?? body.maxPrice ?? body.price ?? body.expectedPrice, uid, at: Date.now() };
  const res = await holdMoney(key, () => sendMoney(q, opts));
  if (res) return res;
  recheckMoney();
  return unsure(q);
}
/** Sends it, and asks what became of it when no reply comes; null when that isn't known yet. */
async function sendMoney(q, opts) {
  keepMoney(q);
  const first = await writeJsonOnce(q.url, { ...opts, headers: { ...(opts.headers || {}), 'X-Request-Key': q.key, 'X-Request-User': String(q.uid) } });
  // Our server saying in words that it failed: for a message that is the answer.
  if (!(TALK_WRITE.test(q.url) ? noAnswer : unclear)(first)) {
    dropMoney(q);
    return first;
  }
  keepMoney({ ...q, lost: true });
  for (const wait of ASK_AGAIN_MS) {
    await new Promise(r => setTimeout(r, wait));
    const res = await withLock(askLock(q), () => askMoney(q));
    if (res) { dropMoney(q); return res; }
  }
  return null;
}
async function writeJsonOnce(url, opts, ms = WRITE_TIMEOUT_MS) {
  try {
    const r = await fetchT(url, opts, ms);
    let body;
    try { body = await r.json(); } catch { body = null; }
    if (!r.ok) {
      // Session-expired special case — 401 on a write operation means the
      // cookie went stale (server restart, explicit sign-out in another
      // tab, Steam session timeout). Surface a friendly code the UI can
      // map to a "Sign in again" toast + button rather than the generic
      // "Request failed (HTTP 401)" string which reads as a bug.
      if (r.status === 401) {
        // Broadcast so the App can flip `me` back to null (the nav avatar
        // becomes "Sign in through Steam" again) without waiting for a
        // page refresh. Listeners are optional — the returned error
        // object is still the primary failure signal.
        try { window.dispatchEvent(new CustomEvent('sb:session-expired')); } catch (_) {}
        return {
          error: body?.error || body?.message || 'Your session expired — sign in again to continue.',
          code:  'SESSION_EXPIRED', answered: r.headers.get('X-Request-Answer') === '1'
        };
      }
      // 429 friendly message (batch 423). The server emits a Retry-After
      // header (seconds); surface it so the toast says "wait Ns" instead
      // of a generic "Too many requests" — saves the user from
      // reflexively re-clicking and burning their next bucket window.
      if (r.status === 429) {
        const retry = parseInt(r.headers.get('Retry-After'), 10);
        const wait  = Number.isFinite(retry) && retry > 0 ? retry : 0;
        const tail  = wait > 0 ? ` Try again in ${wait}s.` : ' Slow down a moment.';
        return {
          error: (body?.message || 'Too many requests.') + tail,
          code:  'RATE_LIMITED',
          retryAfter: wait, answered: r.headers.get('X-Request-Answer') === '1'
        };
      }
      // Batch 711 — 503 on write mirrors the 503-on-read broadcast.
      // Lets the service-unavailable banner fire regardless of which
      // op triggered the degraded state. 502/504 from the edge nginx
      // get the same banner — same root cause, same recovery.
      if (r.status === 503 || r.status === 502 || r.status === 504) {
        try { window.dispatchEvent(new CustomEvent('sb:service-unavailable')); } catch (_) {}
      }
      // Batch 989 — VALIDATION_FAILED responses carry `details.fields`
      // mapping field name → human error ("price must be at least $0.01").
      // The generic message "Request body failed validation" is useless
      // to a user — they don't know which field to fix. Pull the first
      // field error into the surfaced message so the toast reads
      // "Price must be at least $0.01" instead. Callers that want the
      // full per-field map still get it via `res.details.fields`.
      let msg = body?.error || body?.message || `Request failed (HTTP ${r.status})`;
      if (body?.code === 'VALIDATION_FAILED' && body?.details?.fields) {
        const entries = Object.values(body.details.fields);
        if (entries.length > 0) {
          const first = entries[0];
          if (typeof first === 'string' && first) {
            // Capitalise leading char so "price must be..." reads as a
            // real sentence. No deeper grammar munging — server-side
            // messages are already well-formed.
            msg = first.charAt(0).toUpperCase() + first.slice(1);
          }
        }
      }
      const code = body?.code || 'SERVER_ERROR';
      // Correlation-id suffix for 5xx responses (batch 738). The server
      // emits one per request via CorrelationIdFilter; returning it to
      // the UI lets the default toast read "Error · ref AB12CD" which
      // the user can paste directly into a support ticket. Only applied
      // for 500-class errors — 4xx user-actionable messages (validation,
      // permission, rate-limit) don't benefit from a trace id and the
      // suffix would just be noise.
      const cid = body?.correlationId || r.headers.get('X-Correlation-Id');
      const messageWithRef = (r.status >= 500 && cid)
        ? `${msg} · ref ${String(cid).slice(0, 8)}`
        : msg;
      // Batch 983 — forward `details` from the server. GlobalExceptionHandler
      // attaches structured `{required, available, shortfall}` on
      // INSUFFICIENT_BALANCE (batch 963) and field-error maps on
      // VALIDATION_FAILED. Pre-fix, writeJson dropped it on the floor
      // so the frontend's "Top up $X" precise-shortfall toast (batch
      // 963 handleBuy) never had data to render.  `message` is also
      // passed through so callers that read `res.message` (pre-refactor
      // mixed-shape code in app.js + modals.js) keep working.
      return { error: messageWithRef, code, httpStatus: r.status, correlationId: cid, said: !!(body?.error || body?.message),
               answered: r.headers.get('X-Request-Answer') === '1',
               message: body?.message, details: body?.details };
    }
    // Any 2xx clears the banner (service-restored), same as reads.
    try { window.dispatchEvent(new CustomEvent('sb:service-restored')); } catch (_) {}
    return body;
  } catch (e) {
    // Network-level failure on a write op (offline, DNS, TLS, timeout).
    // Mirror the read-side fix — fire the service-unavailable event so
    // the banner appears even when the action that surfaced the failure
    // was a POST/PUT/DELETE, not a GET. Caller still receives the
    // structured { error, code: 'NETWORK_ERROR' } so the toast renders.
    try { window.dispatchEvent(new CustomEvent('sb:service-unavailable')); } catch (_) {}
    console.error(`[${url}] write failed:`, e);
    return { error: 'Network error — please try again', code: 'NETWORK_ERROR' };
  }
}

// Prime the CSRF cookie on first module load by hitting a cheap GET. If
// a first-time visitor's first click is a POST we otherwise race the
// server's cookie-plant.
sharedRead(`${API}/wallet`).then(readServerClock).catch(() => {});

// /api/wallet is never cached, so its Date header is the server's clock now.
function readServerClock(r) {
  const at = Date.parse(r.headers.get('Date') || '');
  if (at) noteServerClock(at + 500);
}

// ── Listings ───────────────────────────────────────────────────
export async function fetchListings(params = {}) {
  return (await fetchListingsPage(params)).items;
}

/** The same rows with what the server counted over all pages, where it says so:
 *  `total` (rows), and for `group: 'item', counts: 1` also `listings`,
 *  `categories` and `rarities`. */
export async function fetchListingsPage(params = {}) {
  const q = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== null && v !== undefined && v !== '') q.append(k, v);
  });
  // THROWS on failure — see ApiUnavailableError. "The market is empty" and
  // "we could not read the market" are different facts and the shop window
  // must not state the first when the second is true. Every caller of this
  // function already had a catch/`.catch()` written for a rejection that
  // could never happen (the market grid's `setLoadError`, the buy-order and
  // loadout pickers' `setPoolErr(true)`); this is what makes them live.
  const data = await safeJson(`${API}/listings?${q}`, blocksJustChanged() ? { cache: 'reload' } : undefined, { throwOnFailure: true });
  // ListingController returns a bare array when limit==100 && offset==0,
  // and a { items, total, limit, offset } wrapper otherwise. Unwrap so
  // every caller sees the same shape regardless of which branch fired.
  if (Array.isArray(data)) return { items: data };
  if (data && Array.isArray(data.items)) return data;
  // A 200 we cannot parse into a list is also "we could not read the
  // market" — NOT an empty market. Falling through to `return []` here is
  // the same lie by a different route.
  throw new ApiUnavailableError(
    `listings response from ${API}/listings was not a list`, 0);
}

export async function fetchHistory(itemId) {
  // The endpoint always returns 200 with a (possibly empty) list for any
  // id, so there's no 404 to mute here.
  const data = await safeJson(`${API}/items/${itemId}/history`, { cache: 'no-cache' });
  // null = load failed, so the chart can say so instead of "not enough sales".
  return Array.isArray(data) ? data : null;
}

/** Public marketplace rollup — { volume24h, activeListings, floorPrice }.
 *  Drives the public trust-signal strip under the homepage hero. */
export async function fetchMarketStats() {
  return (await safeJson(`${API}/listings/stats`, { cache: 'no-cache' })) || null;
}

/** Single item lookup used by WatchlistModal to surface starred items
 *  even when there are no active listings in the marketplace. */
export async function fetchItem(itemId) {
  // The endpoint now returns 200 with `{notFound: true}` for missing ids
  // (so Chrome doesn't auto-log a fetch 404 to console). Translate the
  // sentinel back to null so every existing caller's truthy/null check
  // keeps working without changes.
  // THROWS on failure, not on absence. `null` from here now means exactly
  // one thing — "the catalogue answered, and this id is not in it" (a 404,
  // or the 200 `{notFound:true}` sentinel). A 500 or a dead socket raises
  // instead, so the item page can tell "removed" from "unreachable".
  // 400 too: an id too long for the server's Long (`/item/99999999999999999999`
  // matches the route) is an id that cannot exist, not an outage to retry.
  const data = await safeJson(`${API}/items/${itemId}`,
    undefined, { expect: [400, 404], throwOnFailure: true });
  if (data && data.notFound) return null;
  return data || null;
}

/** Bulk item lookup — one round-trip for a list of ids instead of one
 *  `GET /api/items/{id}` per id. Drives the recently-viewed rail/pills
 *  refetch-and-validate pass (kills the ~18-GET N+1 on navigation).
 *  The batch endpoint OMITS ids that no longer resolve (no
 *  `{notFound:true}` sentinel — that's the per-id contract), so the
 *  returned array can be shorter than `ids`. Callers diff against
 *  their input to detect dropped ids. Returns [] on any failure or
 *  empty input. Server caps the id count at 50. */
export async function fetchItemsByIds(ids) {
  const list = Array.isArray(ids)
    ? ids.map(x => x).filter(x => x != null && x !== '')
    : [];
  if (list.length === 0) return [];
  const csv = list.map(x => encodeURIComponent(x)).join(',');
  const data = await safeJson(`${API}/items/batch?ids=${csv}`, { cache: 'no-cache' });
  return Array.isArray(data) ? data : [];
}

export async function fetchSimilar(itemId) {
  const data = await safeJson(`${API}/items/${itemId}/similar`, { cache: 'no-cache' });
  return Array.isArray(data) ? data : null;  // null = load failed
}

/** Indexed counts of SOLD listings over rolling 24h/7d/30d windows,
 *  plus 30d volume and the most-recent sold price + timestamp. The
 *  failure fallback returns the COMPLETE shape (numeric fields 0,
 *  nullable fields null) so the ItemModal velocity consumer never sees
 *  `undefined` for soldLast24h / volumeLast30d / lastSoldPrice /
 *  lastSoldAt on a failed fetch. */
/** Null when the call fails, so the item page can tell "no sales" from
 *  "could not ask"; the page supplies its own zeros for display. */
export async function fetchItemVelocity(itemId) {
  return safeJson(`${API}/items/${itemId}/velocity`, { cache: 'no-cache' });
}

/** Buy a listing by id. Optional `expectedPrice` pins what the user
 *  saw in the modal; server rejects with `PRICE_CHANGED` if the price
 *  has drifted (seller edit between modal render and Buy click). */
export async function buyListing(id, expectedPrice) {
  const body = expectedPrice != null ? { expectedPrice: String(expectedPrice) } : null;
  return writeJson(`${API}/listings/${id}/buy`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
}

/** GET a single listing by id. Returns null on 404 (listing sold / cancelled).
 *  The 404 is an expected outcome here — the cart-stub refresh flow probes
 *  ids that may have been bought/cancelled since they were carted — so it's
 *  muted to keep the console clean (same opt-out as the other read-by-id
 *  endpoints: item / stall / loadout). */
export async function fetchListingById(id, { fresh = false } = {}) {
  // The browser may reuse this answer for 10 s; a live auction can't.
  return safeJson(`${API}/listings/${id}`, fresh ? { cache: 'no-store' } : undefined, { expect: [404] });
}

/** User-facing report. Returns { id, thanks } on success, or
 *  { error / code, message } on refusal (self-report, duplicate, rate-limit). */
export async function reportListing(id, reason, note) {
  return writeJson(`${API}/listings/${id}/report`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason, note })
  });
}
/** Open a FRAUD-category support ticket reporting another user. */
export async function reportUser(targetUserId, reason, context) {
  return writeJson(`${API}/support/report-user/${targetUserId}`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason, context })
  });
}

export async function fetchReportReasons() {
  const data = await safeJson(`${API}/listings/report-reasons`);
  return Array.isArray(data) ? data : [];
}

// ── Server-side watchlist price alerts ──────────────────────────
export async function fetchWatchlistAlerts() {
  const data = await safeJson(`${API}/watchlist/alerts`);
  return Array.isArray(data) ? data : null;  // null = load failed, not "no alerts"
}
export async function createWatchlistAlert(itemId, targetPrice) {
  return writeJson(`${API}/watchlist/alerts`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId, targetPrice })
  });
}
export async function cancelWatchlistAlert(id) {
  return writeJson(`${API}/watchlist/alerts/${id}`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
export async function setEmailNotifications(enabled) {
  return writeJson(`${API}/profile/email-notifications`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: !!enabled })
  });
}
/** "Anonymous shop" seller setting: hide your name, avatar and stall link
 *  on your public listings. */
export async function setAnonymousShop(enabled) {
  return writeJson(`${API}/profile/anonymous-shop`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: !!enabled })
  });
}
/** Per-bucket email-mute preferences (layered on top of the global
 *  emailNotificationsEnabled kill switch). Buckets that can be muted:
 *  TRADES / AUCTIONS / WATCHLIST / FOLLOWS. Transactional emails
 *  (verification, withdrawal approval, ban) cannot be muted. */
export async function fetchEmailMutes() {
  await writesLanded('prefs');
  try {
    const r = await fetch(`${API}/profile/email-mutes`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}
export async function setEmailMutes(muted) {
  return writeJson(`${API}/profile/email-mutes`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ muted: Array.isArray(muted) ? muted : [] })
  });
}

export async function requestAccountDeletion() {
  return writeJson(`${API}/profile/delete-account`, {
    method: 'POST', credentials: 'same-origin'
  });
}
export async function cancelAccountDeletion() {
  return writeJson(`${API}/profile/delete-account/cancel`, {
    method: 'POST', credentials: 'same-origin'
  });
}
/** Batch 697 — force-invalidate every live session on the caller's
 *  account by bumping the server-side sessionEpoch. Includes the
 *  current session; caller should redirect to `/` immediately after. */
export async function signOutEverywhere() {
  return writeJson(`${API}/profile/sign-out-everywhere`, {
    method: 'POST', credentials: 'same-origin'
  });
}
export async function clearFiredWatchlistAlerts() {
  return writeJson(`${API}/watchlist/alerts/clear-fired`, {
    method: 'POST', credentials: 'same-origin'
  });
}

// ── Follow seller ────────────────────────────────────────────────
/** Anonymous-friendly: returns { following: false, followerCount: N } for
 *  signed-out viewers. Fires once on every stall-page load. */
export async function fetchFollowStatus(sellerId) {
  await writesLanded('follows', sellerId);
  return safeJson(`${API}/follows/status/${sellerId}`);
}
export async function followSeller(sellerId) {
  return writeJson(`${API}/follows/${sellerId}`, { method: 'POST', credentials: 'same-origin' });
}
export async function unfollowSeller(sellerId) {
  return writeJson(`${API}/follows/${sellerId}`, { method: 'DELETE', credentials: 'same-origin' });
}
export async function fetchFollowing() {
  // The server defaults to 50 rows but lets a user follow 200; ask for
  // all of them so sellers past #50 can still be unfollowed or muted.
  await writesLanded('follows');
  const data = await safeJson(`${API}/follows?limit=200`);
  return Array.isArray(data) ? data : null;  // null = load failed, not "follows nobody"
}
/** Unfollow every seller in one call. Returns `{unfollowed:N}`. */
export async function unfollowAllSellers() {
  return writeJson(`${API}/follows`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
/** Bulk mute / unmute new-listing pings across every seller the user
 *  follows (batch 295). Follow rows stay — only the bell + email fan-
 *  out is suppressed when muted. Returns `{touched:N, muted:bool}`. */
export async function setAllSellerMuted(muted) {
  return writeJson(`${API}/follows/mute-all`, {
    method: 'PATCH', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ muted: !!muted })
  });
}
/** Mute / un-mute the new-listing pings for one followed seller (V36
 *  / batch 279). Keeps the follow row alive — only the bell + email
 *  fan-out is suppressed for that seller. */
export async function setSellerMuted(sellerId, muted) {
  return writeJson(`${API}/follows/${sellerId}/mute`, {
    method: 'PATCH', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ muted: !!muted })
  });
}

const ITEM_PAGE = 200;  // ListingService.ITEM_PAGE
/** Fetch all listings for a specific item by its item ID.
 *  Uses the dedicated /api/listings/item/{id} endpoint instead of the
 *  general /api/listings query which doesn't support itemId filtering. */
export async function fetchListingsForItem(itemId) {
  // THROWS on failure, but NOT on 404: `expect: [404]` says a 404 here is a
  // real answer ("nobody has this item listed"), which is exactly the case
  // the item page must keep rendering. Anything else — 500, offline,
  // timeout — is unreadable, and the item page now says so instead of
  // claiming the item "has been removed or never existed".
  // no-cache: the server sends `max-age=15`, so the re-read right after a
  // bid otherwise came back from the browser cache with the old price.
  // The server answers ITEM_PAGE rows at a time; a full page may have more after it.
  const rows = new Map();
  for (let page = 0; ; page++) {
    const data = await safeJson(`${API}/listings/item/${itemId}${page ? `?page=${page}` : ''}`,
      { cache: 'no-cache' }, { expect: [400, 404], throwOnFailure: true });
    if (!Array.isArray(data)) break;
    data.forEach(l => rows.set(l.id, l));
    if (data.length < ITEM_PAGE) break;
  }
  return [...rows.values()];
}

/**
 * How long a seller has to send the Steam trade offer before the purchase
 * cancels itself and refunds the buyer — the ONLY bound on the wait a buyer
 * accepts when he pays for someone else's listing.
 *
 * Returns `{ sellerResponseDays: <number> }` or **null** when we could not
 * find out. Null is deliberate and load-bearing: the caller must render the
 * mechanism WITHOUT a deadline rather than substitute a plausible-looking
 * number, because a wrong deadline quoted at the moment money moves is worse
 * than no deadline at all. The server owns this value
 * (`trade.seller-response-days`, read by TradeService's auto-cancel sweep);
 * a copy hard-coded in this file would be a second policy the day ops edits
 * the first.
 *
 * Deliberately does NOT use `throwOnFailure`. The delivery line is an
 * enhancement to a page that must still render when a policy lookup fails;
 * the honest degraded state is "no number", and the caller marks it as such.
 */
let policyRead = null;  // { at, p }: shared while in flight and for 10 minutes after a good answer
export function fetchDeliveryPolicy() {
  if (policyRead && Date.now() - policyRead.at < 600_000) return policyRead.p;
  const mine = policyRead = { at: Date.now(), p: readDeliveryPolicy() };
  // A failed or unusable answer is asked for again next time.
  const drop = () => { if (policyRead === mine) policyRead = null; };
  mine.p.then(v => { if (!v) drop(); }, drop);
  return mine.p;
}
async function readDeliveryPolicy() {
  const data = await safeJson(`${API}/listings/delivery-policy`);
  const days = data && Number(data.sellerResponseDays);
  // A non-positive or unparseable deadline is not a deadline — treat it the
  // same as no answer rather than telling a buyer "cancels after 0 days".
  if (!Number.isFinite(days) || days <= 0) return null;
  // The release window rides along when the server sent a usable one; the
  // sell form leaves the "paid automatically after N days" clause out
  // rather than guess when it is missing.
  const release = Number(data.buyerConfirmDays);
  const hold = Number(data.saleHoldDays);
  return {
    sellerResponseDays: days,
    ...(Number.isFinite(release) && release > 0 ? { buyerConfirmDays: release } : {}),
    ...(Number.isFinite(hold) && hold > 0 ? { saleHoldDays: hold } : {}),
    // What a card payment costs here; absent where none can be made.
    ...(data.cardTerms ? { cardTerms: data.cardTerms } : {})
  };
}

/** "More from this seller" rail on the ItemModal. Returns up to 8
 *  other active visible listings from the same seller, excluding
 *  the item the modal is currently showing. Null-guarded: returns
 *  [] for system listings where sellerUserId is missing. */
export async function fetchOtherFromSeller(sellerUserId, excludeItemId, limit = 8) {
  if (!sellerUserId || !excludeItemId) return [];
  const data = await safeJson(
    `${API}/listings/seller/${sellerUserId}/other?excludeItemId=${excludeItemId}&limit=${limit}`);
  return Array.isArray(data) ? data : null;  // null = load failed
}

export async function fetchInventory() {
  const data = await safeJson(`${API}/listings/inventory`);
  return Array.isArray(data) ? data : [];
}

/** Variant that also returns the true inventory row count (from the
 *  server's `X-Total-Count` header) so the SellItemsModal can render
 *  "Showing most recent 500 of N" when the 500-row display cap is
 *  hit. Keeps the plain `fetchInventory()` array contract stable for
 *  every other caller. */
export async function fetchInventoryWithTotal() {
  try {
    const res = await fetch(`${API}/listings/inventory`, { credentials: 'same-origin' });
    // error:true so the SellItemsModal "Platform inventory" tab can show a retry
    // affordance instead of a permanent spinner / false "Platform inventory
    // empty" when the load fails. Steam inventory is a separate fetch, so only
    // this secondary source is affected. (fetch-swallow bug class)
    if (!res.ok) return { items: [], total: 0, error: true };
    const items = await res.json();
    const totalHeader = res.headers.get('X-Total-Count');
    const parsed = totalHeader != null ? parseInt(totalHeader, 10) : NaN;
    const fallback = Array.isArray(items) ? items.length : 0;
    return {
      items: Array.isArray(items) ? items : [],
      total: Number.isFinite(parsed) ? parsed : fallback
    };
  } catch {
    return { items: [], total: 0, error: true };
  }
}

/** Sale history for the signed-in seller — last 200 SOLD listings,
 *  newest first. Drives the MyStall "Sold" tab. */
export async function fetchMyStallSold() {
  const data = await safeJson(`${API}/listings/my-stall/sold`);
  return Array.isArray(data) ? data : [];
}

/** Variant with `X-Total-Count` — enables the MyStall Sold tab's
 *  "Showing most recent 200 of N" overflow banner for power-sellers
 *  with 200+ closed sales. Mirrors the inventory / trades / buy-orders
 *  end-to-end pattern. */
export async function fetchMyStallSoldWithTotal() {
  try {
    const res = await fetch(`${API}/listings/my-stall/sold`, { credentials: 'same-origin' });
    // `error:true` lets the MyStall "Sold" tab distinguish a real fetch failure
    // (show a retry card) from a genuinely-empty sales history ("No sales yet").
    // Without it a 500/network drop showed a seller their payout history had
    // vanished. (audit P2)
    if (!res.ok) return { items: [], total: 0, error: true };
    const items = await res.json();
    const totalHeader = res.headers.get('X-Total-Count');
    const parsed = totalHeader != null ? parseInt(totalHeader, 10) : NaN;
    const fallback = Array.isArray(items) ? items.length : 0;
    return {
      items: Array.isArray(items) ? items : [],
      total: Number.isFinite(parsed) ? parsed : fallback
    };
  } catch {
    return { items: [], total: 0, error: true };
  }
}
/** Apply a percent adjustment (±50 max) to every active non-auction
 *  listing in the signed-in user's stall. Returns { touched, skipped }. */
/** `listingIds`: only these; left out, every active Buy Now listing. */
export async function bulkAdjustStall(percent, listingIds) {
  return writeJson(`${API}/listings/my-stall/bulk-adjust`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ percent, listingIds })
  });
}
export async function cancelPickedListings(listingIds) {
  return writeJson(`${API}/listings/my-stall/cancel`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ listingIds })
  });
}
export async function fetchMyStall() {
  const data = await safeJson(`${API}/listings/my-stall`);
  return Array.isArray(data) ? data : [];
}

/** Listings held while the seller's skin is being deposited into the bot
 *  (PENDING_ESCROW), each with an `escrow` block saying what is happening
 *  and until when. Always empty while the bot is off. Never throws. */
export async function fetchMyPendingEscrow() {
  const data = await safeJson(`${API}/listings/my-stall/pending-escrow`);
  return Array.isArray(data) ? data : null;  // null = load failed
}

/** The seller's skins in our bot: listing ids the bot holds (cancelling one
 *  withdraws the skin to Steam) and skins on their way back. Empty when the
 *  bot is off. */
export async function fetchMyBotCustody() {
  const data = await safeJson(`${API}/listings/my-stall/bot-custody`);
  if (!data) return null;  // load failed
  return {
    heldListingIds: Array.isArray(data?.heldListingIds) ? data.heldListingIds : [],
    returning: Array.isArray(data?.returning) ? data.returning : []
  };
}

/** Variant with `X-Total-Count` — drives the "Showing most recent 500
 *  of N" banner on the MyStall Active tab when a prolific seller
 *  crosses the display cap (batch 1033). Keeps plain `fetchMyStall()`
 *  array contract stable for existing callers. */
export async function fetchMyStallWithTotal() {
  try {
    const res = await fetch(`${API}/listings/my-stall`, { credentials: 'same-origin' });
    // error:true distinguishes a real fetch failure (retry card) from a
    // genuinely-empty active stall — mirrors the Sold-tab fix so a transient
    // 500/network drop doesn't tell a seller their live listings vanished. (audit P2)
    if (!res.ok) return { items: [], total: 0, error: true };
    const items = await res.json();
    const totalHeader = res.headers.get('X-Total-Count');
    const parsed = totalHeader != null ? parseInt(totalHeader, 10) : NaN;
    const fallback = Array.isArray(items) ? items.length : 0;
    return {
      items: Array.isArray(items) ? items : [],
      total: Number.isFinite(parsed) ? parsed : fallback
    };
  } catch {
    return { items: [], total: 0, error: true };
  }
}

/** Public recent-sales strip for a stall — last 10 sold listings,
 *  price + soldAt + item only. No buyer identities. Pass a limit up
 *  to 200 when you want enough samples for a sales sparkline. */
export async function fetchPublicStallSold(userId, limit) {
  const qs = (Number.isFinite(+limit) && limit > 0) ? `?limit=${Math.min(+limit, 200)}` : '';
  const data = await safeJson(`${API}/listings/stall/${userId}/recent-sales${qs}`, undefined, { expect: [404] });
  return Array.isArray(data) ? data : null;  // null = load failed
}
export async function fetchPublicStall(userId, { fresh = false } = {}) {
  // Endpoint returns 200 with `{notFound: true}` for missing ids (keeps
  // Chrome's auto-logged fetch 404 out of the console). Translate the
  // sentinel to null so the SPA's existing `__notFound` branch still
  // fires from the standard `stall || { __notFound: true }` fallback.
  // `fresh` skips the browser's 30s cached copy — used right after the
  // owner changes the stall, so the page shows the save, not the old one.
  // 'reload', not 'no-store': no-store left the old copy in the cache, so
  // coming back to the stall within 30s showed it again.
  // 400 too, as fetchItem does: an id too long for the server's Long
  // (`/stall/99999999999999999999` matches the route) cannot exist, so it
  // is "not found", not a connection problem to Retry.
  if (blocksJustChanged()) fresh = true;
  let data;
  try {
    data = await safeJson(`${API}/listings/stall/${userId}`,
      fresh ? { cache: 'reload' } : undefined, { expect: [400, 404], throwOnFailure: true });
  } catch (_) {
    // A GENUINE error (5xx, offline, unreadable body), not "not found".
    // Return a distinct sentinel so the SPA shows a recoverable error (Retry)
    // instead of a misleading "this seller doesn't exist" dead-end.
    return { __error: true };
  }
  if (data == null || data.notFound) return null;
  return data;
}

export async function relistItem(listingId, price, opts = {}) {
  const body = { listingId, price };
  if (opts.listingType)   body.listingType = opts.listingType;
  if (opts.durationHours) body.durationHours = opts.durationHours;
  if (opts.description)   body.description = opts.description;
  if (opts.buyNowPrice != null) body.buyNowPrice = opts.buyNowPrice;
  // Batch 646 — optional auto-accept threshold (0..1). Client sends
  // the fraction form; SellItemsModal converts from the percent input.
  if (opts.maxDiscount != null) body.maxDiscount = opts.maxDiscount;
  return writeJson(`${API}/listings/sell`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

export async function cancelListing(listingId) {
  return writeJson(`${API}/listings/${listingId}`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}

// ── Wallet ──────────────────────────────────────────────────────
/** `opening`: the page's first read may be the one sent above. Anything that
 *  decides about money asks afresh. */
export async function fetchWallet({ opening = false } = {}) {
  try {
    const r = await (opening ? sharedRead(`${API}/wallet`) : fetch(`${API}/wallet`, { credentials: 'same-origin' }));
    if (!opening) readServerClock(r);
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}

/** Sibling of the fetchDatabase defect — a non-2xx returned a bare `[]`,
 *  which is "you have no transactions", said while the ledger is
 *  unreachable. This function's contract is an ARRAY (the caller does
 *  `Array.isArray(tx) ? tx : []`), so switching to an object shape would
 *  have collapsed into the same false empty; the failure flag rides on
 *  the empty array instead. Consumers that only iterate are unaffected;
 *  a consumer that wants to tell the two apart reads `.error`, the same
 *  key fetchNotifications / fetchSteamInventory / fetchBuyOrdersWithTotal
 *  already use. */
function failedList() {
  const out = [];
  out.error = true;
  return out;
}
// Test money used to be recorded with the server's own notes and a dev_
// reference. Older rows still carry them: say it plainly, drop the reference.
const plainTx = (t) => (!/^dev_/.test(t?.stripeReference || '') ? t : {
  ...t, stripeReference: null,
  description: t.type === 'DEPOSIT' ? 'Test deposit. No card was charged.' : 'Test withdrawal. No real money was sent.'
});
export async function fetchTransactions() {
  try {
    const r = await fetch(`${API}/wallet/transactions`, { credentials: 'same-origin' });
    if (!r.ok) return failedList();
    const data = await r.json();
    return Array.isArray(data) ? data.map(plainTx) : failedList();
  } catch (_) { return failedList(); }
}

// Buyer-side spending summary (batch 846). Shape:
//   { spentLifetime, spent30d, spent7d, purchasesLifetime, purchases30d, purchases7d }
// Returns null on any non-2xx so the caller can hide the strip silently
// instead of rendering a broken empty state.
export async function fetchWalletSpend() {
  try {
    const r = await fetch(`${API}/wallet/spend`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return r.json();
  } catch (_) { return null; }
}

// Money in and out of the wallet, per kind, for three windows. Shape:
//   { windows: { '7d'|'30d'|'all': { deposits|sales|purchases|withdrawals|refunds:
//       { amount, count } } } }
// Sales are the amounts CREDITED (after the 2% fee). null on any failure, so
// the wallet page can leave the tiles out rather than show zeros it never read.
export async function fetchWalletActivity() {
  try {
    const r = await fetch(`${API}/wallet/activity`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    const j = await r.json();
    return j && j.windows ? j : null;
  } catch (_) { return null; }
}

// Seller payouts card (My Stall). Shape:
//   { available, pending: {amount, count}, onHold: {amount, count},
//     inFlight: {amount, count}, paidOut: {amount, count}, nextReleaseAt,
//     autoReleaseDays, arrivalIfRequestedNow, live, cashoutReady, frozen,
//     history: [{ id, amount, feeAmount, status, createdAt, expectedAt }] }
// null on any failure, so the card shows a retry line instead of zeros.
export async function fetchSellerPayouts() {
  try {
    const r = await fetch(`${API}/wallet/payouts`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}

export async function depositFunds(amount) {
  return writeJson(`${API}/wallet/deposit`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount })
  });
}

/** Cancel a PENDING withdrawal the user requested. Credits the wallet
 *  back; only works before the withdrawal has been approved + paid out. */
export async function cancelPendingWithdrawal(txId) {
  return writeJson(`${API}/wallet/withdraw/${txId}/cancel`, {
    method: 'POST', credentials: 'same-origin'
  });
}
export async function withdrawFunds(amount, destination, totpCode) {
  return writeJson(`${API}/wallet/withdraw`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    // Omit an empty 2FA code rather than sending "": the server treats a
    // blank code as absent, but older builds rejected "" outright and every
    // non-2FA withdrawal failed validation.
    body: JSON.stringify({ amount, destination, totpCode: (totpCode || '').trim() || undefined })
  });
}

/** Close a deposit left on Stripe's page. Answers { status }: CANCELLED, or
 *  what the deposit already was (a paid one is never cancelled). */
export async function cancelDeposit(sessionId) {
  return writeJson(`${API}/wallet/deposit/cancel`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId })
  });
}

export async function confirmDeposit(sessionId) {
  // sessionId in the BODY, not the query string, so the Stripe session id stops
  // landing in server access logs / the Referer header / proxy caches.
  // (frontend-audit fix)
  return writeJson(`${API}/wallet/confirm-deposit`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId })
  });
}

// ── Cash-out / payouts (Stripe Connect) ─────────────────────────
/** Payout-account status for the signed-in seller.
 *  Shape: { payoutsEnabled: bool, onboardingNeeded: bool }.
 *  Returns null on any non-2xx (anon, endpoint disabled, dev with no
 *  Stripe keys) so the WalletModal can fall back to "setup needed"
 *  gracefully instead of throwing. */
export async function fetchConnectStatus() {
  try {
    const r = await fetch(`${API}/wallet/connect/status`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}

/** Begin (or resume) Stripe-hosted Connect onboarding / KYC. Returns
 *  the parsed body — `{ url }` on success (the client should redirect
 *  the browser there) or `{ error, code }` on failure. Goes through
 *  writeJson so a refusal surfaces a message the UI can show. */
export async function connectOnboard() {
  return writeJson(`${API}/wallet/connect/onboard`, {
    method: 'POST', credentials: 'same-origin'
  });
}

// ── Steam auth ──────────────────────────────────────────────────
// `throwOnFailure`: a 5xx, 429, timeout or dropped connection THROWS instead
// of returning null, so the session heartbeat can tell "signed out" from
// "could not ask". Without it a deploy blip or a flaky phone connection
// signed the user out of the UI with a false "Session expired" toast.
export async function fetchMe(opts) {
  const strict = !!(opts && opts.throwOnFailure);
  let r;
  try {
    r = await fetchT(`${API}/auth/steam/me`, { credentials: 'same-origin' }, READ_TIMEOUT_MS);
  } catch (e) {
    if (strict) throw new ApiUnavailableError(`network failure on /auth/steam/me`, 0);
    return null;
  }
  // 401 is the legacy anonymous response, retained as a fallback. Newer
  // backends return 200 with `{ signedIn: false }` for anon to keep the
  // browser DevTools console clean (no red "401" line on every page load).
  if (r.status === 401) return null;
  if (!r.ok) {
    if (strict) throw new ApiUnavailableError(`HTTP ${r.status} from /auth/steam/me`, r.status);
    return null;
  }
  try {
    const data = await r.json();
    if (data && data.signedIn === false) return null;
    return data;
  } catch {
    if (strict) throw new ApiUnavailableError('unreadable /auth/steam/me response', r.status);
    return null;
  }
}

// True once the server session is gone (a 401 means it already was);
// false when the request failed, so the page does not claim a sign-out.
export async function logoutSteam() {
  try {
    const res = await fetch(`${API}/auth/steam/logout`, { method: 'POST', credentials: 'same-origin' });
    return res.ok || res.status === 401;
  } catch (_) { return false; }
}

// ── Offers ──────────────────────────────────────────────────────
/** A PENDING offer past its expiresAt is already refused by the server;
 *  the expiry sweep just hasn't rewritten it yet. Show it as Expired so
 *  nobody is offered Accept / Counter on a dead row. */
export function markLapsedOffers(list, now = Date.now()) {
  if (!Array.isArray(list)) return list;
  return list.map(o => (o && o.status === 'PENDING' && o.expiresAt && Number(o.expiresAt) <= now)
    ? { ...o, status: 'EXPIRED' } : o);
}

export async function fetchIncomingOffers() {
  const data = await safeJson(`${API}/offers/incoming`);
  // null = the load failed; the inbox must not read that as no offers.
  return Array.isArray(data) ? markLapsedOffers(data) : null;
}

export async function fetchOutgoingOffers() {
  const data = await safeJson(`${API}/offers/outgoing`);
  // null = the load failed; the inbox must not read that as no offers.
  return Array.isArray(data) ? markLapsedOffers(data) : null;
}

/** { listingId: { bestAmount, count, newestAt } } for every active
 *  listing of the caller that has at least one PENDING buyer offer.
 *  Drives the MyStall "Best offer $X · N pending" chip. */
export async function fetchBestOfferPerListing() {
  const data = await safeJson(`${API}/offers/best-per-listing`);
  return data && typeof data === 'object' ? data : null;  // null = load failed
}

export async function makeOffer(listingId, amount, message) {
  const body = { listingId, amount };
  // Optional 280-char buyer note. Empty / whitespace-only collapses out
  // of the payload so the server stores null instead of an empty row.
  const trimmed = (message || '').trim();
  if (trimmed) body.message = trimmed;
  return writeJson(`${API}/offers`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

export async function acceptOffer(offerId) {
  return writeJson(`${API}/offers/${offerId}/accept`, { method: 'POST', credentials: 'same-origin' });
}

export async function rejectOffer(offerId, reply) {
  const body = {};
  const trimmed = (reply || '').trim();
  if (trimmed) body.reply = trimmed;
  return writeJson(`${API}/offers/${offerId}/reject`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

export async function cancelOffer(offerId) {
  return writeJson(`${API}/offers/${offerId}`, { method: 'DELETE', credentials: 'same-origin' });
}

/** Bulk-cancel every PENDING outgoing offer for the caller. Returns
 *  `{cancelled:N}` — zero-row callers get `{cancelled:0}`, not a 404. */
export async function cancelAllOutgoingOffers() {
  return writeJson(`${API}/offers/outgoing/cancel-all`, {
    method: 'POST', credentials: 'same-origin'
  });
}

export async function counterOffer(offerId, amount, message) {
  const body = { amount };
  const trimmed = (message || '').trim();
  if (trimmed) body.message = trimmed;
  return writeJson(`${API}/offers/${offerId}/counter`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

/** Buyer-side raise — lets a buyer escalate their own pending offer
 *  without waiting for the seller. Backend cancels the original and
 *  creates a new PENDING offer threaded via parentOfferId. */
export async function raiseOffer(offerId, amount, message) {
  const body = { amount };
  const trimmed = (message || '').trim();
  if (trimmed) body.message = trimmed;
  return writeJson(`${API}/offers/${offerId}/raise`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

export async function fetchOfferThread(listingId) {
  const data = await safeJson(`${API}/offers/thread/${listingId}`);
  return Array.isArray(data) ? data : [];
}

// ── Buy Orders ──────────────────────────────────────────────────
export async function fetchBuyOrders() {
  const data = await safeJson(`${API}/buy-orders`);
  return Array.isArray(data) ? data : null;  // null = load failed
}

/** Variant that also returns the server's true buy-order count via
 *  the `X-Total-Count` header — feeds the "Showing most recent 300 of
 *  N" banner once a user crosses BUY_ORDER_LIST_CAP (batch 1009).
 *  Leaves the plain `fetchBuyOrders()` array contract intact. */
export async function fetchBuyOrdersWithTotal() {
  try {
    const res = await fetch(`${API}/buy-orders`, { credentials: 'same-origin' });
    // error:true lets the consumer show its Retry panel instead of a false
    // "No buy orders" empty state — these are escrow-bearing standing orders, so
    // a 500/network drop must not read as "they vanished". The consumer's
    // try/catch never fired because this function swallowed instead of throwing.
    // (frontend-audit fix)
    if (!res.ok) return { items: [], total: 0, error: true };
    const items = await res.json();
    const totalHeader = res.headers.get('X-Total-Count');
    const parsed = totalHeader != null ? parseInt(totalHeader, 10) : NaN;
    const fallback = Array.isArray(items) ? items.length : 0;
    return {
      items: Array.isArray(items) ? items : [],
      total: Number.isFinite(parsed) ? parsed : fallback
    };
  } catch {
    return { items: [], total: 0, error: true };
  }
}

export async function createBuyOrder(payload) {
  return writeJson(`${API}/buy-orders`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function deleteBuyOrder(id) {
  return writeJson(`${API}/buy-orders/${id}`, { method: 'DELETE', credentials: 'same-origin' });
}

/** Bulk-cancel every ACTIVE buy order the caller owns. Returns
 *  `{cancelled:N}` on success — zero-row callers get `{cancelled:0}`
 *  rather than a 404, so the UI can always render the count. */
export async function cancelAllBuyOrders() {
  return writeJson(`${API}/buy-orders/cancel-all`, {
    method: 'POST', credentials: 'same-origin'
  });
}

/** Edit an ACTIVE buy order in place. Either field can be null to
 *  leave it unchanged; the backend applies the 100k cap / quantity
 *  bounds on its own. Shrinks remaining fills when `quantity` is
 *  lower; refuses to grow past the original. */
export async function updateBuyOrder(id, { maxPrice, quantity }) {
  return writeJson(`${API}/buy-orders/${id}`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxPrice, quantity })
  });
}

/** Pause an ACTIVE buy order without deleting it (POST /{id}/pause).
 *  A paused order never fills and is not counted as demand. */
export async function pauseBuyOrder(id) {
  return writeJson(`${API}/buy-orders/${id}/pause`, { method: 'POST', credentials: 'same-origin' });
}

/** Resume a PAUSED buy order. It may fill at once from a listing already
 *  at or under its max, so the returned row can come back FILLED. */
export async function resumeBuyOrder(id) {
  return writeJson(`${API}/buy-orders/${id}/resume`, { method: 'POST', credentials: 'same-origin' });
}

// Bump a buy order's updatedAt so the 30-day auto-expire sweep resets
// without the user having to open the edit flow and re-submit
// unchanged values. The existing update endpoint already bumps
// updatedAt on any PUT so an empty body is sufficient (batch 857).
export async function bumpBuyOrder(id) {
  return writeJson(`${API}/buy-orders/${id}`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: '{}'
  });
}

// ── Bids / Auctions ─────────────────────────────────────────────
export async function placeBid(listingId, amount, maxAmount) {
  return writeJson(`${API}/bids`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ listingId, amount, maxAmount })
  });
}

export async function fetchBidHistory(listingId) {
  const data = await safeJson(`${API}/bids/listing/${listingId}`);
  return Array.isArray(data) ? data : null;  // null = load failed
}

export async function fetchAutoBids() {
  const data = await safeJson(`${API}/bids/auto`);
  return Array.isArray(data) ? data : [];
}
/** All bids the user currently has LIVE (WINNING or OUTBID) — includes both
 *  MANUAL and AUTO rows so the Profile Active-Bids tab can show every auction
 *  they're still in. */
export async function fetchActiveBids() {
  const data = await safeJson(`${API}/bids/my-active`);
  return Array.isArray(data) ? data : null;  // null = load failed
}
/** Past bids — WON, LOST, CANCELLED. Drives the Profile → Bids → Past
 *  sub-tab (batch 361). Capped at 100 most-recent server-side. */
export async function fetchPastBids() {
  const data = await safeJson(`${API}/bids/my-past`);
  return Array.isArray(data) ? data : null;  // null = load failed
}
/** Cancel the auto-raise on one specific bid (winning bid stays put). */
export async function cancelAutoBid(bidId) {
  return writeJson(`${API}/bids/auto/${bidId}/cancel`, {
    method: 'POST', credentials: 'same-origin'
  });
}
/** The leader's cap on one auction, set or changed without a new bid. */
export async function changeCap(listingId, maxAmount) {
  return writeJson(`${API}/bids/auto/listing/${listingId}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ maxAmount })
  });
}
/** Bulk cancel every active auto-raise the user owns. */
export async function cancelAllAutoBids() {
  return writeJson(`${API}/bids/auto/cancel-all`, {
    method: 'POST', credentials: 'same-origin'
  });
}

// ── Notifications ───────────────────────────────────────────────
/** Default: up to 100 rows (full NotificationsModal view). Callers
 *  that only need the 12 newest (nav bell dropdown) pass `limit=12`
 *  to shave ~85% off the payload. */
export async function fetchNotifications(limit) {
  const qs = (limit != null && Number.isFinite(limit)) ? `?limit=${limit}` : '';
  await writesLanded('notifications');
  try {
    const r = await fetch(`${API}/notifications${qs}`, { credentials: 'same-origin' });
    // `error: true` lets the full NotificationsModal distinguish a real failure
    // (show error + Retry) from a genuinely-empty inbox (show "all caught up").
    // The nav-bell consumer only reads .items/.unread, so the extra key is inert.
    if (!r.ok) return { items: [], unread: 0, error: true };
    const data = await r.json();
    return (data && typeof data === 'object') ? data : { items: [], unread: 0 };
  } catch (_) { return { items: [], unread: 0, error: true }; }
}

/** Cheap unread-count for the nav bell's 25-second poll — avoids
 *  shipping 100 notification rows on every tick just to compute a
 *  single integer. Returns null on any error so the caller keeps the
 *  last known count: returning 0 blanked the badge on a network blip
 *  and the next good poll then re-played the ding for old rows. */
export async function fetchUnreadNotificationCount() {
  await writesLanded('notifications');
  try {
    const r = await fetch(`${API}/notifications/unread-count`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    const data = await r.json();
    const n = parseInt(data?.unread, 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// Raw fetch (callers read res.ok), but a 401 takes the same signed-out path
// writeJson does: the session ended, so the page must stop acting signed in
// instead of toasting "try again" for a request that can never succeed.
function notificationWrite(url, method) {
  // Tracked like writeJson's writes, so a feed read waits for it.
  const m = url.match(/\/api\/notifications\/(\d+)/);
  const w = { id: m ? m[1] : null, p: notificationWriteOnce(url, method) };
  writesOut.notifications.add(w);
  const done = () => writesOut.notifications.delete(w);
  w.p.then(done, done);
  return w.p;
}
async function notificationWriteOnce(url, method) {
  const r = await fetch(url, { method, credentials: 'same-origin' });
  if (r.status === 401) {
    try { window.dispatchEvent(new CustomEvent('sb:session-expired')); } catch (_) {}
  }
  return r;
}

export async function markNotificationRead(id) {
  return notificationWrite(`${API}/notifications/${id}/read`, 'POST');
}

/** Flip a notification back to unread (batch 365) — lets a user
 *  defer handling without losing the row. */
export async function markNotificationUnread(id) {
  return notificationWrite(`${API}/notifications/${id}/unread`, 'POST');
}

export async function clearReadNotifications() {
  return writeJson(`${API}/notifications/clear-read`, {
    method: 'POST', credentials: 'same-origin'
  });
}

/** Delete a single notification. Silent no-op when the id doesn't
 *  exist or isn't yours. */
export async function deleteNotification(id) {
  return notificationWrite(`${API}/notifications/${id}`, 'DELETE');
}
export async function markAllNotificationsRead() {
  return notificationWrite(`${API}/notifications/read-all`, 'POST');
}

/** Batch 636 — scoped counterpart to clearReadNotifications(). Sends
 *  the visible-and-read ids so deletion only touches rows the user
 *  can actually see. Returns `{deleted: N}`. */
export async function deleteNotificationsBatch(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return { deleted: 0 };
  return writeJson(`${API}/notifications/delete-batch`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids })
  });
}

/** Batch 635 — filter-scoped "Mark visible read". Sends the current
 *  visible-unread ids so the server flip only touches rows the user
 *  is actually seeing on the page. Returns `{flipped: N}`. */
export async function markNotificationsReadBatch(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return { flipped: 0 };
  return writeJson(`${API}/notifications/read-batch`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids })
  });
}

// ── Database ────────────────────────────────────────────────────
export async function fetchDatabase(params = {}) {
  const q = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => {
    if (v !== null && v !== undefined && v !== '') q.append(k, v);
  });
  try {
    // Checked with the server each time, like the item page's figures below: a
    // kept answer still counted a copy the reader had just bought.
    const r = await fetch(`${API}/database?${q}`, { cache: 'no-cache' });
    // `error: true` — the same contract fetchNotifications() above already
    // uses, and its consumer already reads (`if (res && res.error)`).
    //
    // Without it, `{items:[],total:0,indexed:0}` is a POSITIVE CLAIM — "the
    // server answered, and the catalogue is empty" — returned at the exact
    // moment the catalogue is unreachable. MEASURED with /api/database
    // forced to 500 and to 503: /db rendered "Database · 0 indexed",
    // "0 results" and "Catalogue is empty — The item catalogue is still
    // syncing. Check back in a minute.", with no banner and no retry, and
    // byte-for-byte identically to a genuinely-empty 200. Unpatched the
    // same page reads "39 indexed".
    //
    // The consumer's try/catch could never help: this function does not
    // throw, so `loadErr` could not flip and its error branch was dead code.
    if (!r.ok) return { items: [], total: 0, indexed: 0, error: true };
    const data = await r.json();
    // A 200 whose body is not an object is just as unreadable as a 500.
    return (data && typeof data === 'object') ? data : { items: [], total: 0, indexed: 0, error: true };
  } catch (_) { return { items: [], total: 0, indexed: 0, error: true }; }
}

// ── Loadouts ────────────────────────────────────────────────────
export async function fetchPublicLoadouts(search) {
  // The endpoint sends max-age=60; revalidate so a loadout just deleted,
  // made private or favourited doesn't linger on Discover for a minute.
  // Throws on failure so the Loadout Lab shows its error + Retry panel
  // instead of "No public loadouts yet".
  await writesLanded('loadouts');
  const data = await safeJson(`${API}/loadouts/discover${search ? '?search=' + encodeURIComponent(search) : ''}`, { cache: 'no-cache' }, { throwOnFailure: true });
  return Array.isArray(data) ? data : [];
}

export async function fetchMyLoadouts() {
  await writesLanded('loadouts');
  const data = await safeJson(`${API}/loadouts/mine`, undefined, { throwOnFailure: true });
  return Array.isArray(data) ? data : [];
}

/** Loadouts the signed-in user has favorited, newest-favorite first.
 *  Empty array for anon viewers (401 on the underlying endpoint). */
export async function fetchFavoriteLoadouts() {
  await writesLanded('loadouts');
  const data = await safeJson(`${API}/loadouts/favorites`, undefined, { throwOnFailure: true });
  return Array.isArray(data) ? data : [];
}

export async function fetchLoadout(id, { strict = false } = {}) {
  // Endpoint returns 200 with `{notFound: true}` for missing OR private-
  // from-this-viewer loadouts (keeps Chrome's fetch 404 out of console).
  // Translate to null so the LoadoutLabModal's existing `__notFound`
  // sentinel branch still fires from `data || { __notFound: true }`.
  // strict: a 404 still returns null, any other failure throws, so the
  // page can tell "doesn't exist" from "couldn't load". A 400 is an id too
  // long for the server's Long: it cannot exist either (as in fetchItem).
  await writesLanded('loadouts', id);
  const data = await safeJson(`${API}/loadouts/${id}`, undefined, { expect: [400, 404], throwOnFailure: strict });
  if (data && data.notFound) return null;
  return data;
}

export async function createLoadout(payload) {
  return writeJson(`${API}/loadouts`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function setLoadoutSlot(id, slot, itemId) {
  return writeJson(`${API}/loadouts/${id}/slot/${encodeURIComponent(slot)}`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ itemId })
  });
}

/** Toggle the lock on a single loadout slot. Locked slots are preserved
 *  by the /generate autopicker; unlocked slots get overwritten with the
 *  cheapest-within-budget candidate. Returns { slot, locked } on success. */
export async function lockLoadoutSlot(id, slot) {
  return writeJson(`${API}/loadouts/${id}/slot/${encodeURIComponent(slot)}/lock`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' }
  });
}

export async function generateLoadout(id, budget) {
  return writeJson(`${API}/loadouts/${id}/generate`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ budget })
  });
}

/** Toggle the favorite flag on a loadout. Returns the parsed body —
 *  `{favorited, favorites}` on success, or `{error, code}` on failure
 *  (FORBIDDEN / 404 / rate-limit). The sole consumer (LoadoutLabModal)
 *  branches on `res.error || res.code` and reads `res.favorited` /
 *  `res.favorites`, so this must go through writeJson — a raw fetch
 *  Response carries none of those fields and a failed toggle would
 *  silently read as success. */
export async function favoriteLoadout(id) {
  return writeJson(`${API}/loadouts/${id}/favorite`, { method: 'POST', credentials: 'same-origin' });
}

/** Duplicate a PUBLIC loadout (or the viewer's own private one) into the
 *  viewer's stable. The copy starts PRIVATE and unlocked — they can retune
 *  freely before republishing. Returns the new Loadout body so the caller
 *  can navigate straight to the new id. */
export async function cloneLoadout(id) {
  return writeJson(`${API}/loadouts/${id}/clone`, {
    method: 'POST',
    credentials: 'same-origin'
  });
}

/** Owner-only metadata update. Any subset of { name, description, visibility }.
 *  Used for rename + switching a cloned PRIVATE loadout to PUBLIC. */
export async function updateLoadout(id, patch) {
  return writeJson(`${API}/loadouts/${id}`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch || {})
  });
}

/** Delete a loadout the caller owns. Returns the parsed body, or
 *  `{error, code}` on refusal (FORBIDDEN when the caller isn't the
 *  owner, rate-limit). The consumer branches on `res.error || res.code`,
 *  so this goes through writeJson — a raw fetch Response has neither
 *  field and a rejected delete would silently look successful. */
export async function deleteLoadout(id) {
  return writeJson(`${API}/loadouts/${id}`, { method: 'DELETE', credentials: 'same-origin' });
}

// ── Admin ───────────────────────────────────────────────────────
/** A check that did not answer never opens the panel, but it is not a "no"
 *  either: `failed` lets the page say so and offer Retry, where staff used to
 *  read that they need a staff role. The server answers guests and members
 *  with a plain 200 `false`. */
async function roleCheck(path, role) {
  try {
    const r = await fetchT(`${API}/${path}/check`, { credentials: 'same-origin' }, READ_TIMEOUT_MS);
    if (!r.ok) return { [role]: false, failed: r.status !== 401 && r.status !== 403 };
    const data = await r.json();
    return (data && typeof data === 'object') ? data : { [role]: false, failed: true };
  } catch (_) { return { [role]: false, failed: true }; }
}
export const adminCheck = () => roleCheck('admin', 'admin');
export const csrCheck = () => roleCheck('csr', 'csr');
// null on failure: a failed poll must not zero every tile and badge.
export async function adminStats() {
  const data = await safeJson(`${API}/admin/stats`);
  return data && typeof data === 'object' ? data : null;
}
export async function adminWithdrawals(status = 'PENDING') {
  const data = await safeJson(`${API}/admin/withdrawals?status=${encodeURIComponent(status)}`);
  // null = the load failed; the queue must not read that as empty.
  return Array.isArray(data) ? data : null;
}
export async function adminApproveWithdrawal(id, payoutRef) {
  return writeJson(`${API}/admin/withdrawals/${id}/approve`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ payoutRef })
  });
}
export async function adminRejectWithdrawal(id, reason) {
  return writeJson(`${API}/admin/withdrawals/${id}/reject`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
}
/** Admin users listing (batch 765). `opts` can carry `search`, `role`,
 *  and `banned`. `search` takes precedence (same as the service). */
export async function adminUsers(opts) {
  // Legacy call-shape: `adminUsers("some query string")`. Normalise to
  // the options-bag shape so we keep one fetch path.
  if (typeof opts === 'string' || opts == null) {
    opts = opts ? { search: opts } : {};
  }
  const params = new URLSearchParams();
  if (opts.search) params.set('search', opts.search);
  if (opts.role && opts.role !== 'ANY') params.set('role', opts.role);
  if (opts.banned === true)  params.set('banned', 'true');
  if (opts.banned === false) params.set('banned', 'false');
  const qs = params.toString();
  const data = await safeJson(`${API}/admin/users${qs ? '?' + qs : ''}`);
  // null = the load failed; the Users tab must not read that as "no users".
  return Array.isArray(data) ? data : null;
}
/** Consolidated per-user staff summary (batch 549) — wallet + dispute
 *  + 2FA + email-verified state in one round-trip. Returns null if the
 *  endpoint fails so the drawer can still render basic SteamUser fields. */
export async function adminUserSummary(id) {
  try {
    return await safeJson(`${API}/admin/users/${id}/summary`);
  } catch (_) {
    return null;
  }
}
/** Sign-in history for the caller — 20 most-recent USER_SIGN_IN
 *  audit rows (batch 569). Returns null on error, so a failed load is not
 *  shown as "no history". */
export async function fetchSignInHistory() {
  const data = await safeJson(`${API}/profile/sign-in-history`);
  return Array.isArray(data) ? data : null;
}

/** Batch 714 — security-relevant audit events (2FA resets, API key
 *  mints/revocations, admin actions, withdrawals, disputes). Up to 50
 *  rows, newest-first, whitelisted event types only. 401 for anon. */
export async function fetchSecurityActivity() {
  const data = await safeJson(`${API}/profile/security-activity`);
  return Array.isArray(data) ? data : null;
}
/** Admin drill-down: 100 most-recent wallet transactions for a user
 *  (batch 568). null = the load failed; it must not read as "no money moved". */
export async function adminUserTransactions(id) {
  const data = await safeJson(`${API}/admin/users/${id}/transactions`);
  return Array.isArray(data) ? data : null;
}
export async function adminBanUser(id, reason) {
  return writeJson(`${API}/admin/users/${id}/ban`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
}
export async function adminUnbanUser(id) {
  return writeJson(`${API}/admin/users/${id}/unban`, { method: 'POST', credentials: 'same-origin' });
}
export async function adminForceLogout(id) {
  return writeJson(`${API}/admin/users/${id}/force-logout`, { method: 'POST', credentials: 'same-origin' });
}
export async function adminGrant(id) {
  return writeJson(`${API}/admin/users/${id}/grant-admin`, { method: 'POST', credentials: 'same-origin' });
}
export async function adminRevoke(id) {
  return writeJson(`${API}/admin/users/${id}/revoke-admin`, { method: 'POST', credentials: 'same-origin' });
}
export async function adminGrantCsr(id) {
  return writeJson(`${API}/admin/users/${id}/grant-csr`, { method: 'POST', credentials: 'same-origin' });
}
export async function adminRevokeCsr(id) {
  return writeJson(`${API}/admin/users/${id}/revoke-csr`, { method: 'POST', credentials: 'same-origin' });
}
export async function adminReset2fa(id, note) {
  return writeJson(`${API}/admin/users/${id}/reset-2fa`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note })
  });
}
export async function adminDeletionRequests() {
  const data = await safeJson(`${API}/admin/users/deletion-requests`);
  // null = the load failed; the queue must not read that as empty.
  return Array.isArray(data) ? data : null;
}
export async function adminFinalizeDeletion(id) {
  return writeJson(`${API}/admin/users/${id}/finalize-deletion`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: '{"confirm":true}'
  });
}
export async function adminReadNotes(id) {
  return safeJson(`${API}/admin/users/${id}/notes`);
}
export async function adminWriteNotes(id, notes) {
  return writeJson(`${API}/admin/users/${id}/notes`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ notes })
  });
}
export async function adminCreditWallet(id, amount, note) {
  return writeJson(`${API}/admin/users/${id}/credit`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount, note })
  });
}
/** Freeze a user's wallet (batch 509). Softer than a ban — refuses
 *  money-in/out but keeps the account usable otherwise. Reason required. */
export async function adminFreezeWallet(id, reason) {
  return writeJson(`${API}/admin/users/${id}/wallet/freeze`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
}
/** Lift a wallet freeze. Idempotent — no-op if already unfrozen. */
export async function adminUnfreezeWallet(id) {
  return writeJson(`${API}/admin/users/${id}/wallet/unfreeze`, {
    method: 'POST', credentials: 'same-origin'
  });
}
/** Admin direct message to a single user (batch 580). Rejected for
 *  banned targets server-side. title required, body + path optional. */
export async function adminMessageUser(id, title, body, path) {
  return writeJson(`${API}/admin/users/${id}/message`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body, path })
  });
}
/** Admin broadcast notification to every non-banned user (batch 566).
 *  Returns {sent, batches} on success. title is required; body + path
 *  optional. 120/500/200-char server-side caps. */
export async function adminBroadcast(title, body, path) {
  return writeJson(`${API}/admin/broadcast`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, body, path })
  });
}
export async function adminRemoveListing(id, reason) {
  return writeJson(`${API}/admin/listings/${id}/remove`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
}
export async function adminReportedListings() {
  // The server defaults to 50 rows; ask for its 200-row maximum so the queue
  // past the 50th listing is not silently hidden.
  const data = await safeJson(`${API}/admin/listings/reported?limit=200`);
  // null = the load failed; the queue must not read that as empty.
  return Array.isArray(data) ? data : null;
}
export async function adminDismissReports(id, note, seenLastReportedAt) {
  return writeJson(`${API}/admin/listings/${id}/dismiss-reports`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note, seenLastReportedAt })
  });
}
export async function adminTickets(status, search) {
  // Batch 576 — optional free-text narrows the triage queue by
  // subject / username / category. Both params encode safely; neither
  // widens the response shape.
  const qp = new URLSearchParams();
  if (status) qp.set('status', status);
  if (search) qp.set('search', search);
  const suffix = qp.toString() ? '?' + qp.toString() : '';
  const data = await safeJson(`${API}/admin/tickets${suffix}`);
  // A failed load must not read as an empty queue.
  return Array.isArray(data) ? data : { error: true };
}
export async function adminTicket(id) { return safeJson(`${API}/admin/tickets/${id}`); }
export async function adminTicketReply(id, body, lastSeenMessageId) {
  return writeJson(`${API}/admin/tickets/${id}/reply`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body, lastSeenMessageId })
  });
}
// `seen` is the newest message on the screen: the server refuses the close or
// reply (TICKET_HAS_NEW_MESSAGE) when the user has written since.
export async function adminCloseTicket(id, seen) {
  return writeJson(`${API}/admin/tickets/${id}/close${seen ? '?lastSeenMessageId=' + seen : ''}`, { method: 'POST', credentials: 'same-origin' });
}
export async function adminTrades(state = 'ALL', id = null) {
  const data = await safeJson(`${API}/admin/trades?state=${encodeURIComponent(state)}${id ? '&id=' + id : ''}`);
  // null = the load failed; the Trades tab must not read that as an empty queue.
  return Array.isArray(data) ? data : null;
}
// `seenState` is the trade state on the screen: the server refuses
// (TRADE_CHANGED) when the trade has moved since.
export async function adminReleaseTrade(id, reason, seenState) {
  return writeJson(`${API}/admin/trades/${id}/release`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason, seenState })
  });
}
export async function adminDeleteTradeMessage(id) {
  return writeJson(`${API}/admin/trade-messages/${id}`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}

export async function adminCancelTrade(id, reason, seenState) {
  return writeJson(`${API}/admin/trades/${id}/cancel`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason, seenState })
  });
}
export async function adminAudit(params = {}) {
  const q = new URLSearchParams();
  Object.entries(params).forEach(([k, v]) => { if (v) q.append(k, v); });
  const data = await safeJson(`${API}/admin/audit?${q}`);
  // null = the load failed; the Audit tab must not read that as "no entries".
  return Array.isArray(data) ? data : null;
}
/** Fraud-signal rollup — multiple IPs per user, shared IPs across accounts,
 *  rapid withdraw-after-deposit, high-velocity purchases. Rolls up the
 *  last 24h of AuditLog into a prioritized triage list. */
export async function adminFraudSignals() {
  const data = await safeJson(`${API}/admin/fraud`);
  // null = the load failed; the tab must not read that as "nothing suspicious".
  return Array.isArray(data) ? data : null;
}

/** Batch 700 — admin fraud-triage helper. Paste a prefix fragment
 *  from a log line (e.g. `sbx_live_abc12`) and get back every matching
 *  key with owner id + label + scope + revoked-flag + last-used. */
export async function adminApiKeyLookup(prefix) {
  const p = (prefix || '').trim();
  if (p.length < 3) return [];
  const data = await safeJson(`${API}/admin/api-keys/lookup?prefix=${encodeURIComponent(p)}`);
  // null = the lookup failed; it must not read as "no matching keys".
  return Array.isArray(data) ? data : null;
}

/** Admin chargeback queue (batch 462) — every DEPOSIT transaction in
 *  DISPUTED state, flagged via Stripe's charge.dispute.created webhook.
 *  Returns the user info inline so the table can render without an N+1
 *  lookup loop. */
export async function adminDisputes() {
  const data = await safeJson(`${API}/admin/disputes`);
  // null = the load failed; the queue must not read that as empty.
  return Array.isArray(data) ? data : null;
}

/** Clear a DISPUTED deposit (batch 467) — flips it back to COMPLETED so
 *  the user's withdrawal hold lifts. Used when the chargeback resolves
 *  in our favour, or staff verify the dispute is a false positive. */
export async function adminClearDispute(txId, reason) {
  return writeJson(`${API}/admin/transactions/${txId}/clear-dispute`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: reason || '' })
  });
}
export async function adminDeposit(id) { return safeJson(`${API}/admin/deposits/${id}`); }
export async function adminRefundDeposit(id, amount, seenRemaining) {
  return writeJson(`${API}/admin/deposits/${id}/refund`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount, seenRemaining })
  });
}
export async function adminSimulateListings(count = 20) {
  return writeJson(`${API}/admin/simulate/listings`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ count })
  });
}
export async function adminClearSimulated() {
  return writeJson(`${API}/admin/simulate/clear?confirm=true`, {
    method: 'POST', credentials: 'same-origin'
  });
}
export async function adminCountSimulated() {
  // null = the count failed to load; it must not read as "0 simulated".
  return safeJson(`${API}/admin/simulate/count`);
}
export async function adminSyncScmm() {
  try {
    const r = await fetch(`${API}/admin/sync-scmm`, {
      method: 'POST', credentials: 'same-origin'
    });
    if (!r.ok) return { error: `HTTP ${r.status}` };
    const data = await r.json();
    return (data && typeof data === 'object') ? data : {};
  } catch (_) {
    // Consumer (SimulatorPanel.runSync) has no catch — without this a
    // network blip throws past its try/finally and the busy spinner
    // never clears with no error toast. Return the { error } shape it
    // already branches on.
    return { error: 'Network error — try again' };
  }
}
/** Kicks off the Steam Community Market priceoverview sync in a background
 *  thread server-side (returns immediately — full sync takes ~11 min for 80
 *  items × 8s throttle). Caller polls /api/items afterwards to see the
 *  updated lowestPrice + trendPercent. Admin-gated. */
export async function adminSyncSteamPrices() {
  return writeJson(`${API}/admin/sync-prices`, {
    method: 'POST', credentials: 'same-origin'
  });
}
// ── Reviews ─────────────────────────────────────────────────────
export async function leaveReview(tradeId, rating, comment) {
  return writeJson(`${API}/reviews`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tradeId, rating, comment })
  });
}
export async function fetchReviewsForUser(userId, { fresh = false } = {}) {
  // 404 = unknown user (paired with a dead stall landing); not a bug.
  // `fresh` skips the 60s browser cache, so a refetch right after posting,
  // replying to or deleting a review shows the change.
  // null on failure so a refetch can keep the list already shown.
  // 'reload' refreshes the cached copy too; no-store left the pre-post list
  // in the cache, so a visitor coming back saw their review gone.
  const data = await safeJson(`${API}/reviews/user/${userId}`, fresh ? { cache: 'reload' } : undefined, { expect: [404] });
  return Array.isArray(data) ? data : null;
}
/** Reviews the signed-in user has authored (as a buyer). Auth-gated —
 *  returns [] when anonymous. Drives the Profile → Reviews → Given tab. */
export async function fetchMyAuthoredReviews() {
  const data = await safeJson(`${API}/reviews/mine`);
  return Array.isArray(data) ? data : null;  // null = load failed
}
export async function fetchReviewSummary(userId) {
  return safeJson(`${API}/reviews/user/${userId}/summary`);  // null = load failed, not "no reviews"
}
/** Verified trades between the viewer and this seller, each tagged with
 *  whether the viewer has already reviewed it. Drives the "Leave a review"
 *  CTA on the public stall page. Returns [] for anonymous viewers. */
export async function fetchEligibleReviews(sellerUserId) {
  const data = await safeJson(`${API}/reviews/eligible/${sellerUserId}`, undefined, { expect: [404] });
  return Array.isArray(data) ? data : [];
}
/** Every unreviewed verified trade for the signed-in user, across every
 *  seller. Drives the Profile → Reviews "N trades to review" chip + list.
 *  Returns { count: 0, items: [] } for anonymous viewers. */
export async function fetchPendingReviews() {
  const data = await safeJson(`${API}/reviews/pending`);
  // null = the load failed, so it is never read as "nothing to review".
  return (data && typeof data === 'object') ? data : null;
}

/** Users the signed-in caller has blocked. Auth-gated — returns
 *  { count: 0, items: [] } for anonymous callers. Drives Profile →
 *  Personal → Blocked list. */
export async function fetchBlockedUsers() {
  // The server caps blocks at 100 but lists 50 unless asked; without the
  // limit, Profile undercounted and a stall's Block button read "Block"
  // for a seller already blocked past the 50th.
  await writesLanded('blocks');
  const data = await safeJson(`${API}/profile/blocks?limit=200`);
  // null on failure, so Profile can say so instead of hiding the list.
  return (data && typeof data === 'object') ? data : null;
}
/** Block another user — non-destructive, silent to the blocked user. */
// The market grid refetches on this. Left to its 30s poll, it dropped the
// blocked seller's rows as "N listings just sold".
// True for 30s after a block or unblock: the stall (30s) and market (10s)
// reads in the browser cache still say who is blocked, so the next ones
// skip it (unblocking from Profile showed the "You've blocked this seller"
// banner again on that stall).
function blocksJustChanged() {
  try { return Date.now() - Number(sessionStorage.getItem('sb_blocks_changed_at') || 0) < 30_000; } catch (_) { return false; }
}
function blocksChanged(res) {
  if (!(res && (res.error || res.code))) {
    try { sessionStorage.setItem('sb_blocks_changed_at', String(Date.now())); } catch (_) {}
    window.dispatchEvent(new Event('sb:blocks-changed'));
  }
  return res;
}
export async function blockUser(userId) {
  return blocksChanged(await writeJson(`${API}/profile/blocks/${userId}`, {
    method: 'POST', credentials: 'same-origin'
  }));
}
/** Reverse: remove a block. Idempotent — 0 rows deleted for an
 *  already-unblocked pair is not an error. */
export async function unblockUser(userId) {
  return blocksChanged(await writeJson(`${API}/profile/blocks/${userId}`, {
    method: 'DELETE', credentials: 'same-origin'
  }));
}
/** Bulk-unblock — clears the caller's entire block list. Batch 355. */
export async function unblockAllUsers() {
  return blocksChanged(await writeJson(`${API}/profile/blocks`, {
    method: 'DELETE', credentials: 'same-origin'
  }));
}
/** Seller posts a public reply (or clears with empty string) on one of
 *  their own received reviews. Only the review's toUserId can call this. */
export async function replyToReview(reviewId, reply) {
  return writeJson(`${API}/reviews/${reviewId}/reply`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reply })
  });
}
/** Remove a review the signed-in user authored. Server enforces
 *  fromUserId == caller — nobody else can delete a review. */
export async function deleteReview(reviewId) {
  return writeJson(`${API}/reviews/${reviewId}`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
/** Top sellers over the last N days (default 7) — powers the "This
 *  week" homepage rail per CSFloat Manual §4. Rolling window is more
 *  honest social proof than the all-time leaderboard (which is frozen
 *  in a few veteran sellers forever). Response is a list of
 *  { sellerUserId, displayName, avatarUrl, saleCount, buyerCount, totalRevenue,
 *    rating: {average, count} | null }. Capped server-side. */
export async function fetchTopSellers(days = 7, limit = 8) {
  const d = Math.max(1, Math.min(parseInt(days, 10) || 7, 90));
  const l = Math.max(1, Math.min(parseInt(limit, 10) || 8, 20));
  const data = await safeJson(`${API}/sellers/top?days=${d}&limit=${l}`);
  return Array.isArray(data) ? data : [];
}
/** Signed-in seller's progress toward the Verified Seller badge.
 *  Returns {verified, soldCount, salesNeeded, ratingAverage, ratingCount,
 *  ratingOk, buyerCount, buyersNeeded, totalValue, valueNeeded, threshold*}. 401 for anon. */
export async function fetchMyVerificationProgress() {
  return safeJson(`${API}/sellers/me/verification-progress`);
}

/** Public seller search by display name (batch 666). Returns an array of
 *  {sellerUserId, displayName, avatarUrl, activeListings, soldCount}.
 *  Empty-query and <2-char queries short-circuit to [] without a round-trip.
 *  Backend caps response size at 25 rows; we cap `limit` at 25 client-side
 *  to match. */
export async function searchSellers(q, limit = 10) {
  const trimmed = (q || '').trim();
  if (trimmed.length < 2) return [];
  const l = Math.max(1, Math.min(parseInt(limit, 10) || 10, 25));
  const url = `${API}/sellers/search?q=${encodeURIComponent(trimmed)}&limit=${l}`;
  const data = await safeJson(url);
  return Array.isArray(data) ? data : [];
}

/** Signed-in seller's revenue + sold counts across lifetime / 30d / 7d
 *  windows. Drives the MyStall header summary chips. 401 for anon. */
export async function fetchMyStallEarnings() {
  return safeJson(`${API}/listings/my-stall/earnings`);
}

/** Bulk verified-seller lookup — drives the ✓ badge on marketplace
 *  cards next to the seller name. Returns `{userId: true}` (only
 *  verified ids emitted; missing ids = false). Public endpoint, cap
 *  200 input ids. Empty input → empty map without a round-trip. */
export async function fetchVerifiedSellers(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return {};
  const ids = [...new Set(userIds.filter(Boolean))].join(',');
  if (!ids) return {};
  const data = await safeJson(`${API}/sellers/verified?ids=${encodeURIComponent(ids)}`);
  return (data && typeof data === 'object') ? data : {};
}

/** Bulk Steam-avatar-URL lookup for the marketplace grid + ItemModal
 *  Active Listings rows. Returns `{sellerUserId: avatarUrl}` — sellers
 *  without a Steam profile photo on file are absent so the frontend
 *  falls through to the monogram. Public endpoint, cap 200 ids. */
export async function fetchSellerAvatars(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return {};
  const ids = [...new Set(userIds.filter(Boolean))].join(',');
  if (!ids) return {};
  const data = await safeJson(`${API}/sellers/avatars?ids=${encodeURIComponent(ids)}`);
  return (data && typeof data === 'object') ? data : {};
}

/** Bulk displayName lookup. Replaces per-seller `/api/listings/stall/{id}`
 *  fan-out in surfaces that only need the name. Public endpoint, cap 200 ids. */
export async function fetchSellerNames(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return {};
  const ids = [...new Set(userIds.filter(Boolean))].join(',');
  if (!ids) return {};
  const data = await safeJson(`${API}/sellers/names?ids=${encodeURIComponent(ids)}`);
  return (data && typeof data === 'object') ? data : {};
}

/** Batch 710 — bulk typical-ship-time lookup. Median over 90d per
 *  seller. Returns `{sellerUserId: msNumber}` with sellers below the
 *  3-sample noise floor absent. Public endpoint, cap 200 ids. */
export async function fetchSellerShipTimes(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return {};
  const ids = [...new Set(userIds.filter(Boolean))].join(',');
  if (!ids) return {};
  const data = await safeJson(`${API}/sellers/ship-times?ids=${encodeURIComponent(ids)}`);
  return (data && typeof data === 'object') ? data : {};
}
/** Sellers' public trade records — `{sellerUserId: {completedTrades,
 *  failedTrades, completionRate, medianShipMs, memberSince, lastSeenAt,
 *  rating, reviewCount}}`. Returns `null` when the lookup FAILED, so the item
 *  page can say the record is unavailable instead of rendering an absent
 *  record as a brand-new seller. A seller missing from a successful answer
 *  has no public record (banned / unknown). */
export async function fetchSellerTrust(userIds) {
  if (!Array.isArray(userIds) || userIds.length === 0) return {};
  const ids = [...new Set(userIds.filter(Boolean))].slice(0, 50).join(',');
  if (!ids) return {};
  try {
    const r = await fetch(`${API}/sellers/trust?ids=${encodeURIComponent(ids)}`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    const data = await r.json();
    return (data && typeof data === 'object' && !Array.isArray(data)) ? data : null;
  } catch (_) { return null; }
}
/** Newest active listings — powers the "Just listed" rail on the
 *  marketplace home. 20-row cap server-side, excludes hidden rows. */
export async function fetchJustListed() {
  const data = await safeJson(`${API}/listings/just-listed`);
  return Array.isArray(data) ? data : [];
}
/** Active BUY_NOW listings sorted by deepest % discount vs Steam. */
export async function fetchTopDeals() {
  const data = await safeJson(`${API}/listings/top-deals`);
  return Array.isArray(data) ? data : [];
}
/** Platform-wide "just sold" feed — social-proof ticker on the homepage.
 *  Named `fetchPlatformRecentSales` to keep the per-item `fetchRecentSales`
 *  unambiguous — they're structurally different payloads. */
export async function fetchPlatformRecentSales(limit) {
  const qs = limit ? `?limit=${limit}` : '';
  const data = await safeJson(`${API}/listings/recent-sales${qs}`);
  return Array.isArray(data) ? data : null;  // null = load failed
}
/** Auctions ending within the next hour — powers the "Ending soon" rail
 *  on the marketplace home. Public endpoint, 20-row cap server-side. */
export async function fetchAuctionsEndingSoon(withinMs) {
  const qs = withinMs ? `?withinMs=${withinMs}` : '';
  const data = await safeJson(`${API}/listings/ending-soon${qs}`);
  return Array.isArray(data) ? data : [];
}
/** Last N actual sale rows for an item — powers the "Recent sales" strip
 *  on the ItemModal. Counterparties are NOT returned (privacy). `limit`
 *  defaults to 10 (CSFloat parity); pass up to 50 when the user clicks
 *  "Show more" on the strip for a deeper-history view. */
export async function fetchRecentSales(itemId, limit) {
  const qs = limit ? `?limit=${limit}` : '';
  const data = await safeJson(`${API}/items/${itemId}/recent-sales${qs}`, { cache: 'no-cache' });
  return Array.isArray(data) ? data : null;  // null = load failed; callers keep what they show
}
/** Aggregate buy-order signals for an item: count of ACTIVE orders
 *  plus top-of-book (highest maxPrice). Drives the "N buyers want
 *  this" + "Best bid $X" chips on item detail. Aggregate only — no
 *  counterparty identities leaked. */
export async function fetchBuyOrderCountForItem(itemId) {
  // no-cache: the endpoint's max-age=60 hid a buyer's own new order here.
  const data = await safeJson(`${API}/buy-orders/count/item/${itemId}`, { cache: 'no-cache' });
  return {
    // false when the lookup failed: a count of 0 then means "unknown", and
    // the item page must not tell anyone there are no buy orders.
    loaded:  data != null && typeof data === 'object',
    count:   Number(data?.count || 0),
    bestBid: data?.bestBid != null ? Number(data.bestBid) : null
  };
}

/** Batch 639 — top-N ACTIVE buy orders for this item (aggregate only,
 *  no counterparty identity). Drives the CSFloat-style Buy Orders
 *  table on the item detail modal. Returns an array of
 *  `{id, maxPrice, quantity, createdAt}`. */
export async function fetchBuyOrdersForItem(itemId, limit = 10) {
  if (!itemId) return [];
  const data = await safeJson(`${API}/buy-orders/for-item/${itemId}?limit=${limit}`, { cache: 'no-cache' });
  // null on failure, so the panel can say so instead of "no buy orders".
  return Array.isArray(data) ? data : null;
}

/** The item's public buy-order book grouped by price: `[{price, orders,
 *  quantity}]`, best first (no order ids, no buyer identity). The same
 *  server read as the market's Buy orders tab. Null when the load failed,
 *  so the block can say so instead of "no buy orders". */
export async function fetchBuyOrderBook(itemId, limit = 10) {
  if (!itemId) return [];
  const data = await safeJson(`${API}/buy-orders/book/${itemId}?limit=${limit}`, { cache: 'no-cache' });
  return Array.isArray(data) ? data : null;
}

/** The market's public Buy orders board: one row per item with what
 *  buyers will pay (`bestPrice`), `orders`, `quantity` wanted and the Buy
 *  Now floor (`lowestListing`). Aggregates only. Null when the load failed. */
export async function fetchPublicBuyOrders(limit = 100) {
  const data = await safeJson(`${API}/buy-orders/public?limit=${limit}`, { cache: 'no-cache' });
  return Array.isArray(data) ? data : null;
}

/** Projected queue position for a hypothetical buy order at (itemId,
 *  maxPrice). Drives the "#N in queue" preview on the create form.
 *  Returns null when inputs are missing or invalid. */
export async function fetchBuyOrderProjectedPosition(itemId, maxPrice) {
  if (!itemId || !(parseFloat(maxPrice) > 0)) return null;
  const qs = `?itemId=${encodeURIComponent(itemId)}&maxPrice=${encodeURIComponent(maxPrice)}`;
  const data = await safeJson(`${API}/buy-orders/projected-position${qs}`);
  return data?.position != null ? Number(data.position) : null;
}
/** Recent visible active listings from sellers the signed-in user
 *  follows — drives the home-page "From sellers you follow" rail.
 *  Empty array for signed-out users or users who follow nobody. */
export async function fetchFollowingFeed() {
  const data = await safeJson(`${API}/follows/feed`);
  return Array.isArray(data) ? data : null;  // null = load failed; callers keep what they have
}

/** Bulk cart-row freshness probe. The cart is persisted client-side
 *  so a row can go stale between "add" and "checkout" — someone else
 *  buys it, the seller pulls it, or the seller re-prices it. This
 *  endpoint returns one record per requested id with `active` and the
 *  current `price`. Max 50 ids per call (server-capped). */
export async function checkListingsActive(ids) {
  if (!Array.isArray(ids) || ids.length === 0) return [];
  const rows = await writeJson(`${API}/listings/check-active`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids })
  });
  return Array.isArray(rows) ? rows : [];
}
/** Pending offer counts keyed by role — backs the nav offers badge.
 *  Returns { incomingPending, outgoingPending } — the nav surfaces
 *  incoming (actionable for the seller) as the primary count. */
export async function fetchOfferCounts() {
  const data = await safeJson(`${API}/offers/counts`, undefined, { shared: true });
  return data && typeof data === 'object' ? data : null;  // null = load failed
}
/** Current sitewide announcement banner or null. Polled every 2 minutes
 *  so a freshly posted ops message reaches browsers already on the page. */
export async function fetchAnnouncement(fresh) {
  // `fresh` skips the 30s HTTP cache: right after staff post or stop a
  // banner, the cached answer still carried the old one.
  const data = await safeJson(`${API}/announcement`, fresh ? { cache: 'no-store' } : undefined);
  return data?.announcement ?? null;
}

// ── CSR ─────────────────────────────────────────────────────────
// Throws on failure so the dashboard shows its error panel instead of
// rendering an outage as an empty queue.
export async function csrStats() {
  const s = await safeJson(`${API}/csr/stats`);
  if (!s || typeof s !== 'object') throw new Error('Failed to load queue stats');
  return s;
}
export async function csrLookup(q) {
  try {
    const r = await fetch(`${API}/csr/users/lookup?q=${encodeURIComponent(q)}`, { credentials: 'same-origin' });
    // Sibling of the fetchDatabase defect: `{matches:[]}` on a 5xx tells a
    // CSR agent "no such user" while the lookup is down — the one answer
    // that must never be fabricated on a support desk.
    if (!r.ok) return { matches: [], error: true };
    const data = await r.json();
    return (data && typeof data === 'object') ? data : { matches: [], error: true };
  } catch (_) { return { matches: [], error: true }; }
}
export async function csrTickets(status, search) {
  // Batch 581 — mirror admin ticket search: free-text narrows the
  // CSR queue by subject / username / category.
  const qp = new URLSearchParams();
  if (status) qp.set('status', status);
  if (search) qp.set('search', search);
  const suffix = qp.toString() ? '?' + qp.toString() : '';
  const data = await safeJson(`${API}/csr/tickets${suffix}`);
  // A failed load must not read as an empty queue.
  return Array.isArray(data) ? data : { error: true };
}
export async function csrTicket(id) { return safeJson(`${API}/csr/tickets/${id}`); }
export async function csrTicketReply(id, body, lastSeenMessageId) {
  return writeJson(`${API}/csr/tickets/${id}/reply`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body, lastSeenMessageId })
  });
}
export async function csrCloseTicket(id, seen) {
  return writeJson(`${API}/csr/tickets/${id}/close${seen ? '?lastSeenMessageId=' + seen : ''}`, { method: 'POST', credentials: 'same-origin' });
}
export async function csrGoodwill(userId, amount, note) {
  return writeJson(`${API}/csr/users/${userId}/goodwill`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ amount, note })
  });
}
export async function csrFlagListing(id, reason) {
  return writeJson(`${API}/csr/listings/${id}/flag`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
}

// ── Cart (bulk checkout) ────────────────────────────────────────
/** Bulk-buy the listings in `listingIds`. Optional `expectedPrices`
 *  map (`{listingId: price}`) pins what the client saw in the cart
 *  confirm dialog — server rejects rows where the live price has
 *  drifted (seller edit mid-click) with code `PRICE_CHANGED` instead
 *  of debiting at the surprise amount. */
export async function checkoutCart(listingIds, expectedPrices) {
  const body = { listingIds };
  if (expectedPrices && typeof expectedPrices === 'object') {
    body.expectedPrices = expectedPrices;
  }
  return writeJson(`${API}/cart/checkout`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// ── Trades (escrow state machine) ───────────────────────────────
export async function fetchTrades() {
  const data = await safeJson(`${API}/trades`);
  return Array.isArray(data) ? data : [];
}

/** Variant that also returns the server's true trade count via the
 *  `X-Total-Count` header — feeds the "Showing most recent 200 of N"
 *  overflow banner in the Profile → Trades tab. Leaves the array
 *  contract of plain `fetchTrades()` intact for other callers. */
export async function fetchTradesWithTotal() {
  try {
    const res = await fetch(`${API}/trades`, { credentials: 'same-origin' });
    // Sibling of the fetchDatabase defect. `{items:[],total:0}` is "you have
    // no trades" — a false statement made while the trade list is down. The
    // Profile → Trades consumer had already routed AROUND this helper with a
    // raw fetch precisely because of it (modals.js ~7308); the flag makes the
    // helper itself safe to use again.
    if (!res.ok) return { items: [], total: 0, error: true };
    const items = await res.json();
    const totalHeader = res.headers.get('X-Total-Count');
    const parsed = totalHeader != null ? parseInt(totalHeader, 10) : NaN;
    const fallback = Array.isArray(items) ? items.length : 0;
    return {
      items: Array.isArray(items) ? items : [],
      total: Number.isFinite(parsed) ? parsed : fallback
    };
  } catch {
    return { items: [], total: 0, error: true };
  }
}
// A trade step changes the header's pending-actions badge; tell it to
// refetch instead of showing the old count until its 60s poll.
async function tradeWrite(url, opts) {
  const res = await writeJson(url, opts);
  try { window.dispatchEvent(new Event('sb:trades-changed')); } catch (_) {}
  return res;
}
export async function tradeAccept(id) {
  return tradeWrite(`${API}/trades/${id}/accept`, { method: 'POST', credentials: 'same-origin' });
}
/** Mark the seller's side of a trade as sent (batch 773). Optionally
 *  attaches the Steam trade-offer URL so the buyer can open it in one
 *  click from their Trades tab. Omit the URL to preserve the legacy
 *  no-body POST contract. */
export async function tradeMarkSent(id, tradeOfferUrl) {
  const body = (tradeOfferUrl && tradeOfferUrl.trim())
    ? JSON.stringify({ tradeOfferUrl: tradeOfferUrl.trim() })
    : null;
  return tradeWrite(`${API}/trades/${id}/sent`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body
  });
}
export async function tradeConfirm(id) {
  return tradeWrite(`${API}/trades/${id}/confirm`, { method: 'POST', credentials: 'same-origin' });
}
export async function fetchTradeMessages(tradeId) {
  const data = await safeJson(`${API}/trades/${tradeId}/messages`);
  return Array.isArray(data) ? data : [];
}
// Same as fetchTradeMessages but null on failure, so a failed load is
// never shown as an empty thread.
export async function fetchTradeMessagesOrNull(tradeId) {
  const data = await safeJson(`${API}/trades/${tradeId}/messages`);
  return Array.isArray(data) ? data : null;
}
export async function postTradeMessage(tradeId, body) {
  return writeJson(`${API}/trades/${tradeId}/messages`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body })
  });
}

export async function tradeDispute(id, reason) {
  return tradeWrite(`${API}/trades/${id}/dispute`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
}
export async function tradeCancel(id, reason) {
  return tradeWrite(`${API}/trades/${id}/cancel`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason })
  });
}

// ── Trade Protection (optional paid buyer add-on) ───────────────
/** Public quote for the Trade Protection fee on a given trade price.
 *  Returns `{ price, fee, ratePercent, minFee, coverageAmount }` so the
 *  opt-in panel can render the exact fee before the buyer commits.
 *  Read-only — uses safeJson, which returns null on any non-2xx so the
 *  panel can fall back to a client-side 2% / $0.25-floor compute. */
export async function fetchTradeProtectionQuote(price) {
  return safeJson(`${API}/trade-protection/quote?price=${encodeURIComponent(price)}`);
}
/** Current protection state for a trade — `{ tradeId, protected, protection }`.
 *  Participant-only; safeJson returns null on 401/403/404 so the caller
 *  treats "couldn't read" as "not protected" without throwing. */
export async function fetchTradeProtection(tradeId) {
  return safeJson(`${API}/trades/${tradeId}/protection`);
}
/** Enable Trade Protection on a trade (buyer-only). Returns the created
 *  TradeProtection on success, or `{ error, code }` on failure — the
 *  panel maps codes (INSUFFICIENT_BALANCE, NO_WALLET, WALLET_FROZEN,
 *  PROTECTION_EXISTS, TRADE_NOT_PROTECTABLE) to friendly inline copy. */
export async function enableTradeProtection(tradeId) {
  return writeJson(`${API}/trades/${tradeId}/protection`, {
    method: 'POST', credentials: 'same-origin'
  });
}

// ── 2FA + email (profile-level hardening) ──────────────────────
export async function setEmail(email) {
  return writeJson(`${API}/profile/email`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email })
  });
}
/** Set or clear the user's Steam trade offer URL. Validated server-side;
 *  pass '' to clear. Used by Profile → Personal Info and nudged on any
 *  active trade row where the counterparty has no URL yet. */
export async function setTradeUrl(tradeUrl) {
  return writeJson(`${API}/profile/trade-url`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tradeUrl })
  });
}
/** Set or clear the seller's self-written public stall bio. Passing
 *  empty string / null clears it. Sanitised server-side (HTML-stripped,
 *  500-char cap). Surfaces on the public /stall/{id} page. */
export async function setStallBio(bio) {
  return writeJson(`${API}/profile/stall-bio`, {
    method: 'PUT', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bio: bio ?? '' })
  });
}
export async function verifyEmail(token) {
  return writeJson(`${API}/profile/email/verify`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token })
  });
}
/** Regenerate + resend the email-verification token. */
export async function resendEmailVerification() {
  return writeJson(`${API}/profile/email/resend`, {
    method: 'POST', credentials: 'same-origin'
  });
}
export async function enroll2fa() {
  return writeJson(`${API}/profile/2fa/enroll`, { method: 'POST', credentials: 'same-origin' });
}
export async function cancel2fa() {
  // Drops a staged-but-unconfirmed TOTP secret (totp_pending token). Without it,
  // abandoning enrollment wedges email verify/resend with TWOFA_IN_PROGRESS.
  return writeJson(`${API}/profile/2fa/cancel`, { method: 'POST', credentials: 'same-origin' });
}
export async function confirm2fa(code) {
  return writeJson(`${API}/profile/2fa/confirm`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code })
  });
}
export async function disable2fa(code) {
  return writeJson(`${API}/profile/2fa/disable`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code })
  });
}
/** Regenerate the user's 2FA backup codes — requires a current TOTP
 *  code. Returns a plaintext list shown once, never retrievable again. */
export async function regenerate2faBackupCodes(code) {
  return writeJson(`${API}/profile/2fa/regenerate-codes`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code })
  });
}
/** How many unused backup codes the user has left. Opaque count — the
 *  codes themselves are never returned by this endpoint. */
export async function fetch2faRecoveryStatus() {
  try {
    const r = await fetch(`${API}/profile/2fa/recovery-status`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}

// ── Profile aggregate ───────────────────────────────────────────
export async function fetchProfile() {
  await writesLanded('prefs');
  try {
    const r = await fetch(`${API}/profile/me`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}
/** Count of things that need the user's attention — unanswered trades,
 *  offers waiting on them, disputed trades. Drives the nav-avatar red
 *  dot. Returns null on 401 (anonymous) so the caller can short-circuit
 *  without rendering a badge. */
export async function fetchPendingActions() {
  try {
    const r = await sharedRead(`${API}/profile/pending-actions`);
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}
/** Toggle a "helpful" upvote on a review. Single POST — the server
 *  inserts the vote if it doesn't exist, deletes it if it does.
 *  Returns `{helpfulCount, viewerHasVoted}` — the authoritative post-
 *  toggle state so the UI can replace its optimistic figures. */
export async function toggleReviewHelpful(reviewId) {
  return writeJson(`${API}/reviews/${reviewId}/helpful`, {
    method: 'POST', credentials: 'same-origin'
  });
}
/** Server-side watchlist (cross-device sync). The localStorage cache
 *  is still maintained by the App, but these helpers let the signed-in
 *  session persist + read the authoritative set from the server. */
export async function fetchWatchlist() {
  try {
    const r = await fetch(`${API}/watchlist`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}
export async function starItem(itemId) {
  return writeJson(`${API}/watchlist/${itemId}`, {
    method: 'POST', credentials: 'same-origin'
  });
}
export async function unstarItem(itemId) {
  return writeJson(`${API}/watchlist/${itemId}`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
/** Clear every starred row in one call. Returns `{cleared:N}`. */
export async function clearWatchlist() {
  return writeJson(`${API}/watchlist`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
/** One-shot bridge — POST the localStorage ids to merge into the
 *  server set on first sign-in after this feature ships. Returns the
 *  authoritative post-merge list. */
export async function bulkMergeWatchlist(ids) {
  return writeJson(`${API}/watchlist/bulk`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: Array.isArray(ids) ? ids : [] })
  });
}
/** Server-side cart (cross-device sync) — listing-id only. The
 *  localStorage `sb_cart` cache stays as the offline source for the
 *  per-row metadata (name, price snapshot, thumb), but the set of
 *  listing ids in it is shadowed by the server. */
export async function fetchCartIds() {
  try {
    const r = await fetch(`${API}/cart`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}
export async function addCartItem(listingId) {
  return writeJson(`${API}/cart/${listingId}`, {
    method: 'POST', credentials: 'same-origin'
  });
}
export async function removeCartItem(listingId) {
  return writeJson(`${API}/cart/${listingId}`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
export async function clearServerCart() {
  return writeJson(`${API}/cart`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
export async function bulkMergeCart(ids) {
  return writeJson(`${API}/cart/bulk`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids: Array.isArray(ids) ? ids : [] })
  });
}
/** Server-side saved-search persistence (cross-device sync). The
 *  localStorage `sb_saved_searches` array is still kept as the
 *  offline cache; the server set is the source of truth for
 *  signed-in users. */
export async function fetchSavedSearches() {
  try {
    const r = await fetch(`${API}/saved-searches`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}
export async function upsertSavedSearch(entry) {
  return writeJson(`${API}/saved-searches`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry || {})
  });
}
export async function deleteSavedSearchById(id) {
  return writeJson(`${API}/saved-searches/${id}`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
/** Bulk-delete — wipes every saved search the user owns. Parity with
 *  the watchlist "Clear all" + follow "Unfollow all" affordances. */
export async function deleteAllSavedSearches() {
  return writeJson(`${API}/saved-searches`, {
    method: 'DELETE', credentials: 'same-origin'
  });
}
export async function bulkMergeSavedSearches(entries) {
  return writeJson(`${API}/saved-searches/bulk`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entries: Array.isArray(entries) ? entries : [] })
  });
}

// ── Steam inventory + sync ──────────────────────────────────────
export async function fetchSteamInventory() {
  try {
    const r = await fetch(`${API}/steam/inventory`, { credentials: 'same-origin' });
    // `error: true` distinguishes a genuine fetch failure from a truly
    // empty inventory — the Sell modal shows a retry state instead of
    // falsely telling the seller they own nothing. `items`/`count` stay
    // present so callers that don't check `error` simply see an empty list.
    if (!r.ok) return { items: [], count: 0, error: true };
    const data = await r.json();
    return (data && typeof data === 'object') ? data : { items: [], count: 0, error: true };
  } catch (_) { return { items: [], count: 0, error: true }; }
}

export async function syncSteam() {
  try {
    const r = await fetch(`${API}/steam/sync`, { method: 'POST', credentials: 'same-origin' });
    // Keep the server's reason (session ended, refresh for a new CSRF token,
    // too many requests) as `message`: Profile's Sync Now said "try again in
    // a minute" for all of them.
    if (!r.ok) {
      let body = null;
      try { body = await r.json(); } catch (_) { /* no body */ }
      return { ok: false, status: r.status, message: body && typeof body.message === 'string' ? body.message : undefined };
    }
    const data = await r.json();
    return (data && typeof data === 'object') ? data : { ok: false };
  } catch (_) { return { ok: false }; }
}

export async function listFromSteam(assetId, price, opts = {}) {
  const body = { assetId, price };
  if (opts.listingType)   body.listingType = opts.listingType;
  if (opts.durationHours) body.durationHours = opts.durationHours;
  if (opts.description)   body.description = opts.description;
  if (opts.buyNowPrice != null) body.buyNowPrice = opts.buyNowPrice;
  // Batch 646 — auto-accept threshold on first-list (matches relistItem).
  if (opts.maxDiscount != null) body.maxDiscount = opts.maxDiscount;
  return writeJson(`${API}/steam/list`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

/** Auction Buy-Now — closes the auction instantly at the seller's
 *  pre-set `buyNowPrice` and awards the listing to the caller. Only
 *  valid on AUCTION listings that have a buyNowPrice set. Returns
 *  400 with `NO_BUY_NOW` if the auction doesn't support Buy Now.
 *  Optional `expectedPrice` pins what the user saw; server rejects
 *  with `PRICE_CHANGED` if the seller edited the Buy-Now price
 *  between modal render and click (batch 961). */
export async function buyNowAuction(listingId, expectedPrice) {
  const body = expectedPrice != null ? { expectedPrice: String(expectedPrice) } : null;
  return writeJson(`${API}/bids/listing/${listingId}/buy-now`, {
    method: 'POST', credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined
  });
}

/** Bulk-list multiple Steam inventory items at a single flat price
 *  (batch 370). Per-asset failures are returned in the `failed` array
 *  without aborting the batch. BUY_NOW only — auction duration semantics
 *  on a batch get weird (single expiry for 8 auctions?).
 *  Batch 648 — optional `maxDiscount` (0..1) applies uniformly to
 *  every listing in the batch. Null = no auto-accept. */
export async function bulkListFromSteam(assetIds, price, opts = {}) {
  const body = { assetIds: Array.isArray(assetIds) ? assetIds : [] };
  // `opts.prices` ({assetId: price}) lists each item at its own price.
  if (opts.prices) body.prices = opts.prices; else body.price = price;
  if (opts.maxDiscount != null) body.maxDiscount = opts.maxDiscount;
  return writeJson(`${API}/steam/list-bulk`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// ── Support tickets ─────────────────────────────────────────────
export async function fetchSupportTickets() {
  const data = await safeJson(`${API}/support/tickets`);
  // null = load failed, so the page can say so instead of "No tickets yet".
  return Array.isArray(data) ? data : null;
}

// `{ notFound: true }` when the server says there is no such ticket for this
// account (404); null when the read failed and is worth trying again.
export async function fetchSupportTicket(id) {
  try {
    const data = await safeJson(`${API}/support/tickets/${id}`, undefined, { expect: [404], throwOnFailure: true });
    return data || { notFound: true };
  } catch (_) { return null; }
}

export async function createSupportTicket(payload) {
  return writeJson(`${API}/support/tickets`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

export async function replySupportTicket(id, body) {
  return writeJson(`${API}/support/tickets/${id}/reply`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body })
  });
}

export async function resolveSupportTicket(id) {
  return writeJson(`${API}/support/tickets/${id}/resolve`, {
    method: 'POST', credentials: 'same-origin'
  });
}

// Reopen a RESOLVED ticket (batch 858) — flips status to WAITING_STAFF
// so the same thread continues instead of forcing the user to open a
// brand-new ticket with no context.
export async function reopenSupportTicket(id) {
  return writeJson(`${API}/support/tickets/${id}/reopen`, {
    method: 'POST', credentials: 'same-origin'
  });
}

// ── API keys ────────────────────────────────────────────────────
export async function fetchApiKeys() {
  const data = await safeJson(`${API}/api-keys`);
  // null on failure, so the page can say the load failed instead of
  // claiming the user has no keys (and hiding Revoke).
  return Array.isArray(data) ? data : null;
}

export async function createApiKey(label, scope) {
  const body = { label };
  if (scope === 'RO' || scope === 'RW') body.scope = scope;
  return writeJson(`${API}/api-keys`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

export async function revokeApiKey(id) {
  return writeJson(`${API}/api-keys/${id}`, { method: 'DELETE', credentials: 'same-origin' });
}

/** Batch 705 — security panic button. Revokes every non-revoked key
 *  on the caller's account in one round-trip. Idempotent — zero-key
 *  callers get `{revoked: 0}` rather than a 404. */
export async function revokeAllApiKeys() {
  return writeJson(`${API}/api-keys`, { method: 'DELETE', credentials: 'same-origin' });
}

// ── My Stall ────────────────────────────────────────────────────
export async function updateStallListing(id, patch) {
  return writeJson(`${API}/listings/${id}/stall`, {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch)
  });
}

/** {id: value} from a bulk read that takes 200 ids per call and drops the
 *  rest, so a seller with 300 skins asks in parts. null when a part failed. */
export async function fetchByIds(path, ids) {
  const all = [...new Set(ids)];
  const parts = [];
  for (let i = 0; i < all.length; i += 200) parts.push(all.slice(i, i + 200));
  try {
    const maps = await Promise.all(parts.map(async part => {
      const r = await fetch(`${API}${path}?ids=${part.join(',')}`, { credentials: 'same-origin' });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }));
    return Object.assign({}, ...maps);
  } catch (_) { return null; }
}

export async function setAwayMode(hidden, untilEpochMs) {
  const body = { hidden };
  if (untilEpochMs != null && Number.isFinite(Number(untilEpochMs))) {
    body.until = Number(untilEpochMs);
  }
  return writeJson(`${API}/listings/away`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}
/** Read the current vacation-mode state — `{hidden, until}`. Drives
 *  the My Stall toolbar's "scheduled return" chip on first paint so a
 *  returning seller sees their resume time without flipping the toggle. */
export async function fetchAwayMode() {
  try {
    const r = await fetch(`${API}/listings/away`, { credentials: 'same-origin' });
    if (!r.ok) return null;
    return await r.json();
  } catch (_) { return null; }
}

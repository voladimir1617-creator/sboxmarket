// Top-right nav icons: notification bell + theme picker.
import { h, React, useState, useEffect, useCallback, timeAgo, signInWithSteam, toast, failedWrite, walletChanged, biddingShown } from './utils.js';
import { fetchNotifications, fetchUnreadNotificationCount, markAllNotificationsRead, markNotificationRead, markNotificationsReadBatch } from './api.js';
import { navigate, paths } from './router.js';
import { useBackToClose } from './dialog-a11y.js';
import { LineIcon, MaterialIcon } from './primitives.js';

// Route a notification to the right page when the server didn't supply one.
// Kept in sync with kindFallbackPath in csfloat-modals.js — any new event kind
// should be handled in both places or (better) carry a server-side `path`.
function fallbackPath(kind, refId) {
  if (!kind) return '/profile';
  const k = kind.toUpperCase();
  if (k === 'DEPOSIT_COMPLETE' || k === 'DEPOSIT_EXPIRED' || k.startsWith('WITHDRAWAL_') ||
      k === 'ADMIN_CREDIT' || k === 'ADMIN_DEBIT' || k === 'CSR_CREDIT' ||
      k === 'DISPUTE_CLEARED' || k === 'REFUND_ISSUED') return paths.wallet();
  if (k === 'CHARGEBACK_OPENED') return '/admin?tab=disputes';
  if (k === 'CARD_TESTING_DETECTED') return '/admin?tab=users';
  if (k === 'CART_ITEM_SOLD') return paths.cart();
  // Same homes as kindFallbackPath: the services send a null path for
  // these when the item id doesn't resolve, and the bell used to drop
  // them all on the profile page while the feed routed them properly.
  if (k === 'PRICE_DROPPED') return paths.cart();
  if (k === 'WATCHLIST_PRICE_DROP') return refId ? ('/item/' + refId) : paths.watchlist();
  if (k === 'NEW_LISTING_FROM_SELLER' || k === 'LISTING_MATCH') return paths.market();
  if (k === 'FRAUD_SIGNAL_HIGH') return '/admin?tab=fraud';
  if (k.startsWith('BUY_ORDER_') && k !== 'BUY_ORDER_ON_YOUR_ITEM') return paths.buyorders();
  if (k === 'OFFER_RECEIVED' || k === 'OFFER_ACCEPTED' || k === 'OFFER_REJECTED' || k === 'OFFER_COUNTERED') return paths.offers();
  if (k === 'SUPPORT_REPLY' || k === 'TICKET_AUTO_RESOLVED') return paths.support();
  if (k === 'STEAM_INVENTORY') return paths.sell();
  if (k === 'LISTING_REMOVED') return paths.mystall();
  if (k === 'REVIEW_RECEIVED' || k === 'REVIEW_REPLIED' || k === 'REVIEW_UPDATED' || k === 'REVIEW_DELETED') return '/profile/reviews';
  if (k === 'SELLER_FOLLOWED') return paths.mystall();
  if (k === 'BUY_ORDER_ON_YOUR_ITEM' || k === 'LISTING_UNDERCUT') return paths.mystall();
  // Anything trade-ish (auction/trade/purchase) lands on the trades tab.
  if (k.startsWith('TRADE_') || k.startsWith('AUCTION_') || k === 'ITEM_PURCHASED') {
    return '/profile/trades';
  }
  return paths.profile();
}

// Bucket classifier matching the Settings mute list + the Notifications
// modal filter. Kept in lockstep so a muted category is invisible from
// both the bell dropdown and the /notifications page.
function kindBucket(kind) {
  const k = (kind || '').toUpperCase();
  if (k.startsWith('TRADE_') || k === 'ITEM_PURCHASED') return 'TRADES';
  if (k.startsWith('AUCTION_')) return 'AUCTIONS';
  if (k.startsWith('OFFER_') || k.startsWith('BUY_ORDER_') && k !== 'BUY_ORDER_ON_YOUR_ITEM') return 'OFFERS';
  if (k === 'DEPOSIT_COMPLETE' || k === 'DEPOSIT_EXPIRED' || k.startsWith('WITHDRAWAL_') ||
      k === 'ADMIN_CREDIT' || k === 'ADMIN_DEBIT' || k === 'CSR_CREDIT' ||
      k === 'DISPUTE_CLEARED' || k === 'REFUND_ISSUED' ||
      k === 'CHARGEBACK_OPENED') return 'WALLET';
  // "We found something for you" signals — saved-search hits,
  // watchlist drops, follower-listing pings, generic price drops.
  // Grouped so a buyer can filter / mute discovery noise without
  // losing operational notifications (TRADES/AUCTIONS/OFFERS/WALLET).
  if (k === 'LISTING_MATCH' || k === 'WATCHLIST_PRICE_DROP' ||
      k === 'NEW_LISTING_FROM_SELLER' || k === 'PRICE_DROPPED') return 'MATCHES';
  // CART_ITEM_SOLD ("an item in your cart sold to someone else") is an
  // operational "you lost it" alert, not discovery noise — keep it OUT
  // of MATCHES so muting discovery notifications can't silently hide it.
  return 'OTHER';
}
function readMuted() {
  try { return new Set(JSON.parse(localStorage.getItem('sb_mute_kinds') || '[]')); }
  catch { return new Set(); }
}

// Map server `kind` → icon glyph for the dropdown.
// Batch 1068 — editorial text markers only. The bell and the Notifications
// page both read this one map.
const KIND_ICONS = {
  // Trades
  ITEM_PURCHASED:    '⇄',
  TRADE_VERIFIED:    '✓',
  TRADE_CANCELLED:   '✕',
  TRADE_DISPUTED:    '⚠',
  TRADE_REQUESTED:   '⇄',
  TRADE_MESSAGE:     '✉',
  TRADE_ACCEPTED:    '✓',
  TRADE_SENT:        '→',
  TRADE_DEPOSIT:     '→',
  TRADE_OPENED:      '⇄',
  TRADE_SLOW_SELLER: '…',
  TRADE_SELLER_NUDGE: '!',
  TRADE_PROTECTED:   '✓',
  TRADE_PROTECTION_CLAIMED: '↩',
  TRADE_PROTECTION_REVERSED: '−',
  // Wallet
  WITHDRAWAL_REJECTED: '✕',
  WITHDRAWAL_COMPLETE: '$',
  PAYOUTS_ENABLED:   '✓',
  DEPOSIT_COMPLETE:  '$',
  DEPOSIT_EXPIRED:   '—',
  REFUND_ISSUED:     '↩',
  CHARGEBACK_OPENED: '⚠',
  DISPUTE_CLEARED:   '✓',
  CARD_TESTING_DETECTED: '⚠',
  REFUND_FAILED:     '⚠',
  CLOSED_ACCOUNT_MONEY: '⚠',
  OPS_BOT_OFFLINE:   '⚠',
  OPS_BOT_ONLINE:    '✓',
  OPS_STRIPE_WEBHOOK: '⚠',
  OPS_STUCK_ESCROW:  '⚠',
  ADMIN_CREDIT:      '+',
  ADMIN_DEBIT:       '−',
  CSR_CREDIT:        '+',
  // Account
  ACCOUNT_BANNED:    '⚠',
  ACCOUNT_UNBANNED:  '↩',
  TWOFA_RESET:       '!',
  SECURITY_ALERT:    '⚠',
  // Staff
  SUPPORT_REPLY:     '✉',
  TICKET_AUTO_RESOLVED: '—',
  TICKET_CLOSED:     '—',
  LISTING_REMOVED:   '⚠',
  REPORT_ACTIONED:   '⚠',
  REPORT_REVIEWED:   '◦',
  ADMIN_GRANTED:     '+',
  ADMIN_REVOKED:     '↓',
  CSR_GRANTED:       '+',
  CSR_REVOKED:       '↓',
  STEAM_INVENTORY:   '⇄',
  // Reviews
  REVIEW_REMINDER:   '★',
  REVIEW_RECEIVED:   '★',
  REVIEW_UPDATED:    '★',
  REVIEW_DELETED:    '✕',
  REVIEW_REPLIED:    '✉',
  // Auctions
  AUCTION_WON:       '✓',
  AUCTION_SOLD:      '$',
  AUCTION_OUTBID:    '↑',
  AUCTION_LEADING:   '✓',
  AUCTION_ENDING:    '◐',
  AUCTION_CANCELLED: '✕',
  AUCTION_EXPIRED_NO_BIDS: '—',
  // Offers
  OFFER_RECEIVED:    '⇆',
  OFFER_ACCEPTED:    '✓',
  OFFER_REJECTED:    '✕',
  OFFER_COUNTERED:   '⇄',
  // Buy orders
  BUY_ORDER_FILLED:  '↗',
  BUY_ORDER_EXPIRED: '—',
  BUY_ORDER_NO_FUNDS: '$',
  LISTING_MATCH:     '↗',
  // Catalogue + misc
  CART_ITEM_SOLD:    '$',
  FRAUD_SIGNAL_HIGH: '⚠',
  SELLER_FOLLOWED:   '+',
  BUY_ORDER_ON_YOUR_ITEM: '↗',
  LISTING_UNDERCUT:  '↓',
  WELCOME:           '★',
  ADMIN_BROADCAST:   '!',
  ADMIN_MESSAGE:     '✉',
  LOADOUT_DELETED:   '✕',
  PRICE_DROPPED:     '↓',
  NEW_LISTING_FROM_SELLER: '+',
  WATCHLIST_PRICE_DROP: '↓',
};
// Lost: a hammer, not the cross that clears the row.
export const kindIcon = (kind) => kind === 'AUCTION_LOST' ? h(LineIcon, { name: 'gavel', size: 16 }) : KIND_ICONS[kind] || '•';

// Notices that come with a change of the reader's own balance or of the money
// held on their bids.
const MOVES_MONEY = /^(ITEM_PURCHASED|BUY_ORDER_FILLED|OFFER_ACCEPTED|TRADE_(OPENED|VERIFIED|CANCELLED|PROTECTED|PROTECTION_\w+)|AUCTION_(WON|SOLD|LOST|OUTBID|LEADING|CANCELLED)|DEPOSIT_(COMPLETE|EXPIRED)|WITHDRAWAL_\w+|REFUND_ISSUED|CHARGEBACK_OPENED|DISPUTE_CLEARED|ADMIN_CREDIT|ADMIN_DEBIT|CSR_CREDIT)$/;

// Autoplay-policy gesture gate (batch 1079). Chrome refuses to start or
// resume an AudioContext before the document has received a user-
// activation gesture, and calling resume() pre-gesture logs a console
// warning ("The AudioContext was not allowed to start...") on every
// auto-ding fired by an incoming-notification poll before the user has
// clicked anything. Track the first gesture with a passive one-shot
// capture listener (stored on window so a re-import can't desync it);
// the auto-ding path bails quietly until then — it could not have
// produced sound anyway. The Settings "Test sound" button passes
// force=true and is itself a gesture, so it stays exempt.
if (typeof window !== 'undefined' && !window.__sbAudioGestureHooked) {
  window.__sbAudioGestureHooked = true;
  const _markAudioGesture = () => {
    window.__sbAudioGestured = true;
    ['pointerdown', 'keydown', 'touchstart'].forEach(ev =>
      window.removeEventListener(ev, _markAudioGesture, true));
  };
  ['pointerdown', 'keydown', 'touchstart'].forEach(ev =>
    window.addEventListener(ev, _markAudioGesture, true));
}

// Short, subtle two-tone ding triggered by the Settings "Notification
// sounds" toggle. Pure Web Audio — no external asset shipped. Guards:
//   - first call primes a single AudioContext and reuses it;
//   - bail cleanly if the browser blocks autoplay (user hasn't
//     interacted yet) or if Web Audio isn't available;
//   - bail when the user has muted sounds via Settings.
// Exported (batch 819) so the Settings modal can offer a one-click
// "Test sound" button next to the Sound effects toggle. The function
// is idempotent and reuses its own AudioContext across calls.
// `force=true` bypasses the sb_sounds mute so the Settings preview
// can always play — the setting is about incoming-notification dings,
// not a manual audition.
export async function playNotifyDing(opts) {
  const force = opts === true || (opts && opts.force === true);
  try {
    if (!force && localStorage.getItem('sb_sounds') === 'false') return { ok: false, reason: 'muted' };
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return { ok: false, reason: 'no-audio-api' };
    // Autoplay gate (batch 1079). Don't create OR resume the context before
    // a user gesture — both are blocked by Chrome's autoplay policy and
    // resume() logs a console warning. The auto-ding can't make sound
    // pre-gesture anyway, so bail quietly; force=true (Settings "Test
    // sound") is itself a click gesture and stays exempt.
    if (!force && window.__sbAudioGestured !== true) return { ok: false, reason: 'no-gesture' };
    const ctx = (playNotifyDing._ctx = playNotifyDing._ctx || new Ctx());
    // AudioContext.resume() returns a Promise — the previous fire-and-
    // forget call returned synchronously and immediately checked state,
    // which is still 'suspended' for a microtask or two after resume.
    // That made the Settings "Send test notification" button report
    // "audio-blocked" the FIRST time it was clicked even though the
    // click itself is a valid user gesture that resumes the context.
    // Awaiting the resume promise lets the state settle before the
    // gate below decides whether to proceed.
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch (_) {}
    }
    // Detect autoplay-blocked audio: when the user hasn't interacted with the
    // tab yet, AudioContext stays suspended and ping() emits silence. Codex
    // 17:28Z asked for visible feedback when audio can't actually play; this
    // post-resume state check is the canonical signal.
    if (ctx.state !== 'running') {
      return { ok: false, reason: 'audio-blocked' };
    }
    const now = ctx.currentTime;
    const ping = (freq, offset, dur) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(freq, now + offset);
      gain.gain.setValueAtTime(0.0001, now + offset);
      gain.gain.exponentialRampToValueAtTime(0.15, now + offset + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + dur);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + offset);
      osc.stop(now + offset + dur);
    };
    ping(880, 0,    0.12);
    ping(1320, 0.08, 0.18);
    return { ok: true };
  } catch (e) { return { ok: false, reason: 'exception', error: String(e).slice(0,80) }; }
}

// Read state changed from the bell: the open /notifications page re-reads.
// Tagged so the page can tell it from its own event and not reload itself
// in a loop.
// Outbid on another page: only the bell's number said so. Told once, in one tab
// (ids only grow), and not where the auction's own panel says it.
const OUTBID_TOLD = 'sb_outbid_told';
function tellOutbid(rows, listOpen) {
  const muted = readMuted();
  let told = 0;
  try { told = Number(localStorage.getItem(OUTBID_TOLD)) || 0; } catch (_) {}
  const fresh = rows.filter(n => n.kind === 'AUCTION_OUTBID' && !n.read && n.id > told);
  if (!fresh.length) return;
  try { localStorage.setItem(OUTBID_TOLD, String(Math.max(...fresh.map(n => n.id)))); } catch (_) {}
  if (listOpen || muted.has(kindBucket('AUCTION_OUTBID'))) return;
  const last = new Map();   // one per auction, the newest (rows come newest first)
  // The notice is written just after the bid it is about.
  for (const n of fresh) if (!last.has(n.refId) && !(n.createdAt <= (biddingShown.get(n.refId) || 0) + 1500)) last.set(n.refId, n);
  const [first, more] = last.values();
  if (!first) return;
  window.dispatchEvent(new CustomEvent('sb:toast', { detail: more
    ? { kind: 'warn', text: `You were outbid on ${last.size} auctions.`, link: { href: '/profile/autobids', label: 'See your bids' } }
    : { kind: 'warn', text: `${first.title}. ${first.body || ''}`, link: first.path ? { href: first.path, label: 'See the auction' } : null } }));
}
function tellNotificationsPage(unread) {
  try { window.dispatchEvent(new CustomEvent('sb:notifications-changed', { detail: { from: 'bell', unread } })); } catch (_) {}
}

// Mark all read is a raw fetch: read the server's reason as the
// Notifications page does, so a rate-limited press says how long to wait.
async function bellWriteError(r) {
  let body = null;
  try { body = await r.json(); } catch (_) {}
  let msg = body && (body.error || body.message);
  if (r.status === 401) return { error: msg || 'Your session expired — sign in again to continue.' };
  if (r.status === 429) {
    const wait = parseInt(r.headers.get('Retry-After'), 10);
    msg = (msg || 'Too many requests.') + (wait > 0 ? ` Try again in ${wait}s.` : ' Slow down a moment.');
  }
  return msg ? { error: msg } : null;
}

export function NotificationBell({ me }) {
  const [open, setOpen]     = useState(false);
  const [items, setItems]   = useState([]);
  const [unread, setUnread] = useState(0);
  // Whether the rows have ever loaded ('ok') or the last load failed
  // ('error'), so an empty list doesn't read "all caught up" before the
  // first fetch lands or after it fails.
  const [fullState, setFullState] = useState('idle');
  // Every loaded row is a muted type: the list is empty but the user is not
  // "all caught up" (the Notifications page says the same).
  const [mutedOnly, setMutedOnly] = useState(false);
  const wrapRef = React.useRef(null);
  const openRef = React.useRef(open); openRef.current = open;
  // Bumped on scroll/resize while open so the phone panel re-reads the
  // nav's bottom edge (see --notif-top below).
  const [, setNavTick] = useState(0);
  // Sentinel: -1 until the first poll lands, so the initial "you have
  // N unread already" render doesn't trigger a ding for every unread
  // row a user already had before they loaded the page.
  const lastUnreadRef = React.useRef(-1);
  // Ids this open already marked read on the server (rows keep their unread
  // accent for the open). A click on one must not count the badge down again.
  const markedOnOpenRef = React.useRef(new Set());
  // Retry re-runs the open load below, so the rows it shows are marked
  // read and leave the badge as a normal open's rows do.
  const [openTick, setOpenTick] = useState(0);

  // Full fetch — 100 notification rows + unread count. Called on first
  // mount and whenever the user opens the dropdown (so the flyout
  // renders fresh rows). Derives `visibleUnread` from the filtered set
  // so muted kinds don't count toward the badge.
  // Only the latest full read may land: an older, slower one (a poll) put
  // back rows and a badge that a newer read had already moved past.
  const loadSeqRef = React.useRef(0);
  // What the server had at the last read: its unread count and, once rows were
  // read, the newest id. A new row that moved money (a standing buy order that
  // filled, a refund) refreshes the balance and the pages that follow it.
  const seenRef = React.useRef({ unread: null, id: null });
  useEffect(() => { seenRef.current = { unread: null, id: null }; }, [me?.id]);
  const noteNews = useCallback((rows, count) => {
    const { unread: before, id } = seenRef.current;
    const news = id != null ? rows.filter(n => n.id > id)
      : before != null && count > before ? rows.slice(0, count - before) : [];
    seenRef.current = { unread: count, id: rows.reduce((top, n) => Math.max(top, n.id), id || 0) };
    if (news.some(n => MOVES_MONEY.test(n.kind || ''))) walletChanged();
    tellOutbid(news, openRef.current);
  }, []);
  // quiet: the count changed because of a mute, not a new notification, so
  // it becomes the ding's new baseline (un-muting a type dinged for old rows).
  const loadFull = useCallback(async (quiet) => {
    const seq = ++loadSeqRef.current;
    if (!me) { setItems([]); setUnread(0); return; }
    // Batch 1026 — bell dropdown only ever renders 12 rows, so request
    // 12 from the server instead of the default 100. Shaves ~85% off
    // the payload on every first-open + on every dropdown refresh.
    // With mutes the badge is counted client-side from this slice, so 12
    // rows weren't enough: a dozen muted pings hid an older unread trade
    // notice entirely (badge 0, "all caught up", no View all link).
    const muted = readMuted();
    const data = await fetchNotifications(muted.size > 0 ? 100 : 12);
    // A failed fetch keeps what's already shown instead of blanking the
    // badge and flashing "all caught up".
    if (data?.error) { if (seq === loadSeqRef.current) setFullState('error'); return null; }
    const all = Array.isArray(data?.items) ? data.items : [];
    // Muted rows count here: a muted type still moves money.
    noteNews(all, Number.isFinite(data?.unread) ? data.unread : all.filter(n => !n.read).length);
    const visible = muted.size > 0 ? all.filter(n => !muted.has(kindBucket(n.kind))) : all;
    // Superseded: the newer read sets the rows and badge (the caller may still use these).
    if (seq !== loadSeqRef.current) return visible;
    const visibleUnread = visible.filter(n => !n.read).length;
    setFullState('ok');
    setMutedOnly(all.length > 0 && visible.length === 0);
    setItems(visible);
    // The badge needs the TRUE unread count. Deriving it from the 12-row
    // dropdown slice caps the badge at 12 for any user with more unread.
    // Use the server's count when there are no mutes (the common case);
    // with mutes the server count includes muted kinds, so the muted-
    // aware visibleUnread is the best available without pulling every
    // unread row.
    const serverUnread = Number.isFinite(data?.unread) ? data.unread : visibleUnread;
    const next = muted.size > 0 ? visibleUnread : serverUnread;
    if (quiet === true && lastUnreadRef.current !== -1) lastUnreadRef.current = next;
    setUnread(next);
    return visible;
  }, [me, noteNews]);

  // Cheap unread-only poll (batch 1011) — hits `/api/notifications/unread-count`
  // instead of pulling 100 rows every 25 seconds. Falls through to the
  // full fetch when the user has any muted kinds (so the badge stays
  // muted-aware), since the cheap endpoint returns server-raw unread
  // without knowledge of the client's local mute list. Bulk of signed-in
  // users have no mutes, so the fast path is the default.
  const loadCount = useCallback(async (quiet) => {
    if (!me) { setUnread(0); return; }
    const muted = readMuted();
    if (muted.size > 0) { await loadFull(quiet); return; }
    const n = await fetchUnreadNotificationCount();
    if (n == null) return;
    // More than last time: read the rows once to see what they are.
    const { unread: before } = seenRef.current;
    if (before != null && n > before) {
      fetchNotifications(12).then(d => { if (!d?.error && Array.isArray(d?.items)) noteNews(d.items, n); });
    } else seenRef.current.unread = n;
    if (quiet === true && lastUnreadRef.current !== -1) lastUnreadRef.current = n;
    setUnread(n);
  }, [me, loadFull, noteNews]);

  // Kept for backwards-compat with the close-handler + mark-read paths
  // below — `load` historically meant "refresh everything". Route it
  // to the full fetch so those code paths keep working unchanged.
  const load = loadFull;

  // Batch 1024 — mount-time fetch is now the cheap count-only endpoint,
  // not the 100-row full list. The vast majority of signed-in users
  // never click the bell during a session — shipping the full list on
  // every page load was waste. We fetch items lazily the first time the
  // user actually opens the dropdown. Mutes still force a full fetch
  // (see `loadCount`) so the badge stays muted-aware.
  useEffect(() => { loadCount(); }, [loadCount]);

  // Refresh the full item list whenever the dropdown opens — covers
  // both the first-open hydration AND the mid-session re-open refresh
  // so the flyout never renders rows stale from an earlier view.
  //
  // Opening the bell also clears the badge for what the dropdown shows
  // (CSFloat/Slack/GitHub pattern) — but only the rows actually on
  // screen. A blanket read-all also flipped unread rows past the 12
  // shown and rows hidden by mutes, so /notifications then said "all
  // caught up" about pings the user never saw. Rows keep their unread
  // accent for this open; the badge re-reads the server count.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      const visible = await loadFull();
      if (cancelled || !me || !Array.isArray(visible)) return;
      const ids = visible.slice(0, 12).filter(n => !n.read).map(n => n.id);
      if (ids.length === 0) return;
      try {
        // writeJson reports failure as {error}, not a throw; only rows the
        // server really flipped may skip the per-click mark-read later.
        const r = await markNotificationsReadBatch(ids);
        if (!r || r.error || r.code) return;
      } catch (_) { return; }
      ids.forEach(id => markedOnOpenRef.current.add(id));
      tellNotificationsPage();
      if (cancelled) return;
      const muted = readMuted();
      if (muted.size > 0) {
        // The badge is counted from the loaded rows when mutes are on.
        const left = visible.filter(n => !n.read).length - ids.length;
        setUnread(Math.max(0, left));
      } else {
        const n = await fetchUnreadNotificationCount();
        if (!cancelled && n != null) setUnread(n);
      }
    })();
    return () => { cancelled = true; };
  }, [open, loadFull, openTick]);

  // Play the notify ding when the unread count *grows* between polls.
  // Sentinel -1 on first render means "don't ding yet"; we just set
  // the baseline to the current value. After that, any strict
  // increase fires the ding.
  useEffect(() => {
    const prev = lastUnreadRef.current;
    lastUnreadRef.current = unread;
    if (prev !== -1 && unread > prev) playNotifyDing();
    // Read in another tab or while the phone slept: the open page follows.
    if (prev !== -1 && unread !== prev) tellNotificationsPage(unread);
  }, [unread]);

  // Poll every 25s while signed in so the bell stays fresh without sockets.
  // Batch 757 — skip the fetch when the tab is hidden. Saves a network
  // round-trip per 25s on every backgrounded tab; users pick up fresh
  // data when they return (visibilitychange listener below also triggers
  // an immediate refresh so the stale bell doesn't linger).
  useEffect(() => {
    if (!me) return;
    // Batch 1011 — if the dropdown is open, refresh the full list so the
    // flyout picks up fresh rows mid-poll. Closed state polls only the
    // cheap count endpoint so an idle tab doesn't ship 100 rows every 25s.
    const tick = () => {
      if (document.hidden) return;
      if (open) loadFull(); else loadCount();
    };
    const id = setInterval(tick, 25000);
    const onVisible = () => {
      if (document.hidden) return;
      if (open) loadFull(); else loadCount();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', onVisible);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', onVisible);
    };
  }, [me, loadCount, loadFull, open]);

  // Listen for sb_mute_kinds changes (dispatched synthetically by the
  // Settings modal's mute-toggle, or by another tab via the native
  // storage event). Without this, muting a category from Settings
  // doesn't repaint the bell badge or the dropdown rows until the next
  // 25s poll lands, so wallet/trade rows the user just muted stay
  // visible. Fires a full reload so the muted-aware visibleUnread is
  // re-derived from the latest server payload.
  useEffect(() => {
    if (!me) return;
    const onStorage = (e) => {
      if (e.key !== 'sb_mute_kinds') return;
      // Honour the same hidden-tab guard the poll uses so a backgrounded
      // tab doesn't fire a fetch just because another tab changed mutes.
      if (document.hidden) return;
      if (open) loadFull(true); else loadCount(true);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [me, open, loadFull, loadCount]);

  // The full /notifications page marks rows read or deletes them without
  // going through the bell; it fires this event so the badge, tab title
  // and favicon follow at once.
  useEffect(() => {
    if (!me) return;
    const onChanged = () => { if (open) loadFull(); else loadCount(); };
    window.addEventListener('sb:notifications-changed', onChanged);
    return () => window.removeEventListener('sb:notifications-changed', onChanged);
  }, [me, open, loadFull, loadCount]);

  // Mirror unread count into the browser tab title so users glancing at a
  // background tab see "(3) SkinBox …" when something needs attention.
  // CSFloat does the same; Slack, GitHub, Gmail all use this convention.
  // Restored on unmount so the base title isn't leaked to downstream pages.
  useEffect(() => {
    // Strip any prior `(…) ` prefix — `\d+` alone fails on the `99+`
    // overflow label, leaving "(99+) (99+) Title" accumulating after
    // every state change once the user crosses 100 unread.
    const base = document.title.replace(/^\([^)]+\)\s+/, '');
    document.title = unread > 0 ? `(${unread > 99 ? '99+' : unread}) ${base}` : base;
    return () => {
      document.title = document.title.replace(/^\([^)]+\)\s+/, '');
    };
  }, [unread]);

  // Favicon badge — red circle with the unread count stamped on top of
  // the base favicon so background-tab users see the signal even with
  // the tab title truncated. Same convention as Slack / Discord /
  // Gmail. Pure canvas overlay, no new asset shipped. Base image is
  // cached after the first successful load; if it fails (blocked,
  // offline) we silently skip the badge so the unread prefix in the
  // title is still the primary signal.
  useEffect(() => {
    let cancelled = false;
    const applyBadge = (count) => {
      if (cancelled) return;
      try {
        const link = document.querySelector('link[rel="icon"][sizes="32x32"]')
                  || document.querySelector('link[rel="icon"]');
        if (!link) return;
        // Remember the baseline href so we can restore it when unread
        // goes back to zero. Stored on the link element so repeated
        // mounts share the same source of truth.
        if (!link.dataset.sbBaseHref) link.dataset.sbBaseHref = link.href;
        if (count === 0) { link.href = link.dataset.sbBaseHref; return; }
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          if (cancelled) return;
          const size = 32;
          const cv = document.createElement('canvas');
          cv.width = size; cv.height = size;
          const ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0, size, size);
          const label = count > 9 ? '9+' : String(count);
          // Red circle, top-right, ~14px diameter — big enough to be
          // legible at 16px favicon scale without swallowing the crate.
          ctx.fillStyle = '#ef4444';
          ctx.beginPath(); ctx.arc(size - 7, 7, 7, 0, Math.PI * 2); ctx.fill();
          ctx.strokeStyle = '#0d1320'; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.arc(size - 7, 7, 7, 0, Math.PI * 2); ctx.stroke();
          ctx.fillStyle = '#fff';
          ctx.font = 'bold 10px -apple-system, "Segoe UI", system-ui, sans-serif';
          ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
          ctx.fillText(label, size - 7, 7.5);
          link.href = cv.toDataURL('image/png');
        };
        img.onerror = () => { /* silent — title prefix still fires */ };
        img.src = link.dataset.sbBaseHref;
      } catch (_) { /* canvas blocked or no link — silent */ }
    };
    applyBadge(unread);
    return () => {
      cancelled = true;
      try {
        const link = document.querySelector('link[rel="icon"][sizes="32x32"]')
                  || document.querySelector('link[rel="icon"]');
        if (link && link.dataset.sbBaseHref) link.href = link.dataset.sbBaseHref;
      } catch (_) { /* silent */ }
    };
  }, [unread]);

  // 2026-05-20 — close on outside click AND Escape. Previously this only
  // bound a 'click' listener (no Escape), so the bell dropdown was the one
  // nav widget that ignored the keyboard dismiss the sibling NavPicker
  // currency/language chips honour. Gate both listeners on `open` to match
  // NavPicker's pattern — no point listening while the panel is closed.
  useEffect(() => {
    if (!open) return;
    const onMove = () => setNavTick(t => t + 1);
    window.addEventListener('scroll', onMove, { passive: true, capture: true });
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, { capture: true });
      window.removeEventListener('resize', onMove);
    };
  }, [open]);
  useBackToClose(open, () => setOpen(false));
  useEffect(() => {
    if (!open) return;
    const onDoc = e => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false); };
    const onKey = e => {
      if (e.key !== 'Escape') return;
      // Focus was inside the panel that is about to unmount; hand it
      // back to the bell instead of dropping it on <body>.
      const inPanel = wrapRef.current && wrapRef.current.contains(document.activeElement);
      setOpen(false);
      if (inPanel) { const b = wrapRef.current.querySelector('button'); if (b) b.focus(); }
    };
    // Browser Back/Forward changes the page under the panel; close it
    // like any other navigation instead of leaving it over the new page.
    const onPop = () => setOpen(false);
    // Capture: the Profile, Settings, Support and other panel pages stop
    // clicks inside their panel, so a click on the page never reached the
    // document and the dropdown stayed open over it.
    document.addEventListener('click', onDoc, true);
    document.addEventListener('keydown', onKey);
    window.addEventListener('popstate', onPop);
    return () => {
      document.removeEventListener('click', onDoc, true);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('popstate', onPop);
    };
  }, [open]);

  // Double-click latch: each click posted read-all and toasted again.
  const clearBusyRef = React.useRef(false);
  const clearAll = async () => {
    if (!me || clearBusyRef.current) return;
    clearBusyRef.current = true;
    try { await clearAllOnce(); } finally { clearBusyRef.current = false; }
  };
  const clearAllOnce = async () => {
    // Pre-fix: the bell-dropdown "Mark all read" called the API with
    // zero error handling and zero success feedback — a network blip
    // or backend rejection would surface only as an unhandled promise
    // rejection in the console, with the dropdown frozen in its prior
    // state and the user no clue why nothing changed. Mirror the
    // pattern used by NotificationsModal's filter-aware bulk handler:
    // snapshot the unread count, branch on the response, surface a
    // counted toast either way.
    const before = unread;
    try {
      // With mutes on, the dropdown and its badge show only unmuted rows,
      // so "Mark all read" marks those (the Notifications page's "Mark
      // visible read"). Read-all also flipped the hidden muted pings, so
      // unmuting later showed them already read, and the toast undercounted.
      const visibleUnreadIds = readMuted().size > 0
        ? items.filter(n => !n.read).map(n => n.id)
        : null;
      const res = visibleUnreadIds
        ? await markNotificationsReadBatch(visibleUnreadIds)
        : await markAllNotificationsRead();
      if (visibleUnreadIds && res && (res.error || res.code)) {
        toast(failedWrite(`mark ${visibleUnreadIds.length} notification${visibleUnreadIds.length === 1 ? '' : 's'} read`, res), 'err');
        return;
      }
      // markAllNotificationsRead returns the raw fetch Response (not
      // parsed JSON), so check `res.ok === false` — same pattern used
      // by NotificationsModal's filter-aware bulk handler at
      // csfloat-modals.js:1548. A 401/4xx/5xx surfaces as a toast
      // instead of silently leaving the dropdown stale.
      if (res && res.ok === false) {
        toast(failedWrite('mark all notifications read', await bellWriteError(res)), 'err');
        return;
      }
      await load();
      tellNotificationsPage();
      if (before > 0) {
        toast(`Marked ${before} notification${before === 1 ? '' : 's'} read.`, 'ok');
      }
    } catch (_) {
      toast(failedWrite('mark all notifications read', { error: 'Check your connection and try again.' }), 'err');
    }
  };

  // A target that is the page already open goes nowhere, and the closing
  // panel took the focused row with it: focus fell to <body>. Hand it back
  // to the bell, as the account menu does.
  const go = (target) => {
    let here = false;
    try {
      const u = new URL(target, window.location.href);
      here = u.pathname + u.search === window.location.pathname + window.location.search;
    } catch (_) {}
    navigate(target);
    if (here) wrapRef.current?.querySelector('button')?.focus();
  };

  const onItemClick = async (n, newTab) => {
    let marked = null;
    if (!n.read && markedOnOpenRef.current.has(n.id)) {
      setItems(prev => prev.map(row => row.id === n.id ? { ...row, read: true } : row));
    } else if (!n.read) {
      // Batch 775 — optimistic local bump-down of the unread count so
      // the bell badge ticks down the moment the user clicks a row,
      // not 25s later when the next poll lands. Also flip the row's
      // .read flag in-place so the visual accent on the row drops
      // without waiting for load(). Server-side persistence still
      // fires; any failure will self-correct on the next poll.
      setUnread(u => Math.max(0, u - 1));
      setItems(prev => prev.map(row => row.id === n.id ? { ...row, read: true } : row));
      // Go at once, as the Notifications page does: waiting on the write
      // held the click, and an answer that came after the user had moved
      // on pulled them to this row's page anyway.
      marked = markNotificationRead(n.id).catch(() => {}).then(() => tellNotificationsPage());
    }
    let target = n.path || fallbackPath(n.kind, n.refId);
    // Batch 744 — mirror of the NotificationsModal logic: append
    // `?highlight=<tradeId>` for TRADE_* so the trades tab scrolls the
    // right row into view. TRADE_MESSAGE already carries its own
    // `?openChat=<id>` param so we skip it.
    if (target && n.kind && typeof n.kind === 'string'
        && n.kind.toUpperCase().startsWith('TRADE_')
        && n.kind.toUpperCase() !== 'TRADE_MESSAGE'
        && n.refId && !target.includes('highlight=')
        && target.includes('tab=trades')) {
      target += (target.includes('?') ? '&' : '?') + 'highlight=' + n.refId;
    }
    // Ctrl/Cmd/Shift-click (or with Enter) opens it in a new tab, as the
    // Notifications page rows do; it replaced the page under the bell.
    // The dropdown stays open here for the next row.
    if (target && newTab) { window.open(target, '_blank', 'noopener'); return; }
    setOpen(false);
    if (target) go(target);
    else { await marked; load(); }
  };

  return h('div', {
    ref: wrapRef, style: { position: 'relative' },
    // Tabbing out of the dropdown closes it instead of leaving it open
    // over the page while focus moves on beneath it.
    onBlur: (e) => {
      if (open && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
    }
  },
    h('button', {
      className: 'nav-icon-btn',
      onClick: () => {
        // A reopen after a failed load showed "Couldn't load" (and announced
        // it) while the new read was still out; it is loading again.
        if (!open && fullState === 'error') setFullState('idle');
        setOpen(v => !v);
      },
      title: 'Notifications',
      'aria-label': unread > 0 ? `Notifications (${unread} unread)` : 'Notifications',
      // Batch 948 — aria-haspopup="menu" lets screen readers announce
      // the trigger as "menu button" and promises a popup appears on
      // activation. aria-expanded was already bound; paired they tell
      // the whole story to assistive tech.
      // WCAG 4.1.2 — pair aria-expanded with aria-controls pointing at
      // the menu panel so SRs can resolve "what does activating this
      // reveal". Stable id on the dropdown div below.
      'aria-haspopup': 'menu',
      'aria-expanded': open,
      'aria-controls': 'notif-dropdown-panel',
      // Arrow keys from the open bell enter its menu, like the user menu.
      onKeyDown: (e) => {
        if (!open || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        const items = wrapRef.current ? wrapRef.current.querySelectorAll('[role="menuitem"]') : [];
        if (!items.length) return;
        e.preventDefault();
        items[e.key === 'ArrowDown' || e.key === 'Home' ? 0 : items.length - 1].focus();
      }
    },
      h(MaterialIcon, { name: 'notifications', size: 20, fill: unread > 0 }),
      // Cap the visible badge at `99+` — `.nav-icon-badge` is a fixed
      // 16px pill, so a raw 3-4 digit count overflows and distorts it.
      // Matches NavOffersBadge (app.js) and the document.title prefix,
      // and CSFloat's own nav bell. aria-label keeps the true count.
      unread > 0 && h('div', { className: 'nav-icon-badge' }, unread > 99 ? '99+' : unread)
    ),
    open && h('div', {
      id: 'notif-dropdown-panel',
      className: 'notif-dropdown',
      // Batch 1071 — the trigger advertises aria-haspopup="menu", so the
      // panel it reveals must actually be a menu for assistive tech to
      // resolve the relationship. role=menu + aria-orientation=vertical
      // pairs with the role=menuitem rows below; aria-label gives the SR
      // an accessible name when focus enters the panel.
      role: 'menu',
      'aria-orientation': 'vertical',
      'aria-label': 'Notifications',
      // Phones pin the panel (position: fixed) just under the nav. With a
      // sitewide banner above the nav, a fixed 64px put it over the banner
      // and the bell itself; hand the CSS the nav's real bottom edge.
      style: (() => {
        const nav = wrapRef.current && wrapRef.current.closest('nav');
        if (!nav) return undefined;
        const bottom = Math.max(0, Math.round(nav.getBoundingClientRect().bottom));
        return { '--notif-top': (bottom + 8) + 'px' };
      })(),
      // A short window ran the list past the screen bottom and under the
      // phone tab bar; the stylesheet's max-height is !important, so cap it
      // here the same way and let the panel scroll inside.
      ref: el => {
        if (!el) return;
        const bar = document.querySelector('.csfloat-mobile-nav');
        const barTop = bar && bar.getBoundingClientRect().height > 0 ? bar.getBoundingClientRect().top : window.innerHeight;
        const room = Math.round(Math.min(window.innerHeight, barTop) - el.getBoundingClientRect().top - 8);
        el.style.setProperty('max-height', Math.max(160, Math.min(480, room)) + 'px', 'important');
      },
      onClick: e => e.stopPropagation(),
      // A role=menu promises arrow-key movement between its items:
      // Up/Down step through the rows, Home/End jump to the ends.
      onKeyDown: e => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        const items = Array.from(e.currentTarget.querySelectorAll('[role="menuitem"]'));
        if (!items.length) return;
        e.preventDefault();
        const i = items.indexOf(document.activeElement);
        const next = e.key === 'Home' ? 0
          : e.key === 'End' ? items.length - 1
          : e.key === 'ArrowDown' ? (i + 1) % items.length
          : (i <= 0 ? items.length - 1 : i - 1);
        items[next].focus();
      }
    },
      h('div', { className: 'notif-header' },
        'Notifications',
        // Batch 948 — was a clickable <span>; not keyboard-focusable,
        // not announced as a button. Now a real <button> with an explicit
        // aria-label so the SR hears "Mark all N unread notifications
        // read" instead of raw text.
        items.length > 0 && h('button', {
          className: 'notif-clear',
          onClick: clearAll,
          'aria-label': unread === 1 ? 'Mark 1 unread notification read' : unread > 0 ? `Mark all ${unread} unread notifications read` : 'Mark all notifications read'
        }, 'Mark all read')
      ),
      items.length === 0
        ? (me
            ? h('div', { className: 'notif-empty', role: fullState === 'error' ? 'alert' : undefined },
                fullState === 'ok' ? (mutedOnly ? 'Only muted notifications. Unmute types in Settings to see them here.' : "You're all caught up.") : fullState === 'error' ? "Couldn't load notifications." : 'Loading…',
                // Retry leaves with the error; focus goes back to the bell.
                fullState === 'error' && h('div', null, h('button', {
                  className: 'btn btn-ghost btn-sm',
                  onClick: () => { wrapRef.current?.querySelector('button')?.focus(); setFullState('idle'); setOpenTick(t => t + 1); }
                }, 'Retry')))
            : h('div', { className: 'notif-empty' },
                h('div', null,
                  'Sign in through Steam to see your notifications.'),
                // The panel is a menu: as its one item, the arrow keys from the
                // bell reach it (they did nothing while it was a plain button).
                h('button', {
                  className: 'btn btn-accent',
                  role: 'menuitem',
                  onClick: () => { signInWithSteam(); }
                }, 'Sign in through Steam')
              ))
        : [
            ...items.slice(0, 12).map(n => h('div', {
              key: n.id,
              className: `notif-item ${n.read ? '' : 'unread'}`,
              // Batch 834 — keyboard-accessible notification rows.
              // Previously plain div onClick — mouse-only. Now accepts
              // Enter/Space and focuses via Tab.
              // Batch 1071 — role is menuitem (not button): the panel is
              // now role=menu, and a menu's actionable children must be
              // menuitem for SRs to count/announce them correctly.
              role: 'menuitem',
              tabIndex: 0,
              // The name replaces the row's text, so it carries the body too
              // (that is where "click Confirm Receipt", "$1.08 credited" and
              // the item live), and the time shown under it, as the page rows do.
              // A plain press opens the page in this tab (Ctrl/Cmd/Shift: a new one).
              'aria-label': `${n.read ? '' : 'Unread: '}${n.title}${n.body ? '. ' + n.body : ''} — ${timeAgo(n.createdAt)}`,
              onClick: (e) => onItemClick(n, e.metaKey || e.ctrlKey || e.shiftKey),
              onKeyDown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onItemClick(n, e.key === 'Enter' && (e.metaKey || e.ctrlKey || e.shiftKey));
                }
              }
            },
              h('div', { className: 'notif-icon' }, kindIcon(n.kind)),
              // A long link or code in the text wraps instead of running past the row's edge.
              h('div', { className: 'notif-text' },
                h('div', { className: 'notif-title' }, n.title),
                n.body && h('div', { dir: 'auto', className: 'notif-body' }, n.body),
                // The exact time on hover, as in the support thread: "3d ago" alone could not be checked.
                h('div', { className: 'notif-time' }, Number(n.createdAt) > 0
                  ? h('time', { dateTime: new Date(Number(n.createdAt)).toISOString(), title: new Date(Number(n.createdAt)).toLocaleString() }, timeAgo(n.createdAt))
                  : timeAgo(n.createdAt))
              )
            )),
            // View-all footer (batch 366) — navigates to the full
            // /notifications page which has filters + group-by-day +
            // search + bulk clear. Bell dropdown shows the most-recent
            // 12 so a power user with hundreds of events has a clear
            // escape hatch to the richer view.
            h('a', {
              key: '__viewAll',
              className: 'notif-item notif-all',
              // Batch 1071 — keep the real href so middle-click / open-in-
              // new-tab still work, but intercept the plain click to route
              // through the SPA router instead of triggering a full page
              // reload (every other in-app link does this). preventDefault
              // only on an unmodified left click so modified clicks keep
              // their native browser behaviour.
              href: paths.notifications(),
              role: 'menuitem',
              tabIndex: 0,
              onClick: (e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return;
                e.preventDefault();
                setOpen(false);
                go(paths.notifications());
              },
              onKeyDown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setOpen(false);
                  go(paths.notifications());
                }
              }
              // No count: the bell loads at most 12 rows (100 with mutes,
              // the server's cap), so any number here understated the total.
            }, 'View all notifications')
          ]
    )
  );
}

// Accent theme system deleted per operator directive: the editorial
// template (design.css) is the single source of truth for colours.
// Operator directive tightened 2026-04-20: default palette is MONO
// (near-white on warm near-black); --cta (#3b82f6 blue) shows up only
// on primary CTA buttons, live LEDs, and active-tab underlines.
// Previously this bootstrap hard-locked data-accent="blue", which
// painted every `var(--accent)` site-wide — icons, borders, hover
// tints — with SkinBox blue. That contradicted the mono-primary
// direction, so we now set data-accent="mono".
(function purgeLegacyTheme() {
  try {
    const r = document.documentElement;
    ['--accent','--accent-2','--accent-dim','--accent-strong','--accent-border']
      .forEach(k => r.style.removeProperty(k));
    // Mono-primary: --accent resolves to near-white; --cta stays blue
    // and is the only blue signal on the page (CTAs + LEDs + active
    // underlines). design.css owns the rest of the cascade.
    r.setAttribute('data-accent', 'mono');
    localStorage.removeItem('sb_theme');
  } catch (_) { /* private mode / SSR */ }
})();

// Kept as a no-op export so any straggler import compiles. Safe to
// remove once no module references it.
export function ThemePicker() {
  return null;
}

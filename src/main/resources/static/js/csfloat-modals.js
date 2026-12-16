// CSFloat-style feature modals: Database, Buy Orders, Loadout Lab,
// Trade-Up Calculator, Notifications feed, Auction bid panel.
//
// Every modal follows the same pattern as ./modals.js — narrow prop surface,
// uses InfoModal as the shell, calls into ./api.js for I/O.
import { BRAND } from './brand.js';
import { h, useState, useEffect, useCallback, useMemo, useRef, fmt, timeAgo, signInWithSteam, toast, focusPastOnUnmount, failedWrite, highlightMatch, currencySymbol, fxToUsd, parseMoneyInput, moneyInputError } from './utils.js';
import { ItemImage, RarityBadge, MaterialIcon, Sparkline, ReasonDrawer } from './primitives.js';
import { InfoModal, SignInNeededEmptyState } from './info-modal.js';
import { navigate, paths, followInternalLink } from './router.js';
import {
  fetchDatabase, fetchBuyOrders, fetchBuyOrdersWithTotal, createBuyOrder, deleteBuyOrder, pauseBuyOrder, resumeBuyOrder, fetchBuyOrderProjectedPosition,
  fetchPublicLoadouts, fetchMyLoadouts, fetchLoadout, createLoadout,
  setLoadoutSlot, lockLoadoutSlot, generateLoadout, deleteLoadout, favoriteLoadout, cloneLoadout, updateLoadout,
  fetchListingsForItem,
  fetchNotifications, markAllNotificationsRead, markNotificationsReadBatch, markNotificationRead, clearReadNotifications, deleteNotificationsBatch,
  deleteNotification,
  fetchBidHistory, placeBid,
  fetchWatchlist, starItem, unstarItem
} from './api.js';

// Literal USD for amounts that sit beside a USD-only input (the buy-order
// max price); fmt() converts to the display currency.
const fmtUsd = (v) => '$' + (Math.round((Number(v) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// An unlisted item has no floor to start below, so the field stays empty.
const suggestedMax = (it) => { const f = parseFloat(it?.lowestPrice) || 0; return f > 0 ? (f * 0.9).toFixed(2) : ''; };

// ── Database ────────────────────────────────────────────────────
// Search-box text -> the catalogue query: zero-width and filler characters
// (a name pasted with a trailing U+200B) drop out, as on the market, so a
// pasted name finds its item and an invisible-only search is no search.
const cleanDbQ = (v) => String(v || '').replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim().replace(/\s+/g, ' ');

export function DatabaseModal({ onClose, onPickItem, me, onWatchlistIds }) {
  const [data, setData]       = useState({ items: [], total: 0, indexed: 0 });
  // False until the first page lands, so the heading and result line don't
  // print the placeholder zeros as if they were real counts.
  const [loaded, setLoaded]   = useState(false);
  // Starred item ids — populated once on open for signed-in users so the
  // db-table can render a ★ toggle in each row without a per-row fetch.
  // Anon viewers see the outline star and get redirected to sign-in on
  // click. The live set is kept in sync via optimistic update on each
  // toggle so a user starring 20 items in a row doesn't re-fetch.
  const [starred, setStarred] = useState(null);
  useEffect(() => {
    if (!me) { setStarred(new Set()); return; }
    let alive = true;
    fetchWatchlist().then(data => {
      if (!alive) return;
      const ids = Array.isArray(data)
        // /api/watchlist returns plain item ids; accept row objects too.
        ? data.map(r => Number(r != null && typeof r === 'object' ? (r.item?.id ?? r.itemId) : r))
              .filter(Number.isFinite)
        : [];
      setStarred(new Set(ids));
    }).catch(() => setStarred(new Set()));
    return () => { alive = false; };
  }, [me]);
  // A double-click read the same not-yet-updated `starred` twice and sent
  // two writes for one row; ignore clicks while that row's write is out.
  const starBusy = useRef(new Set());
  const toggleStar = async (item, e) => {
    e.stopPropagation();
    if (!me) { signInWithSteam(); return; }
    const id = item.id;
    if (starBusy.current.has(id)) return;
    starBusy.current.add(id);
    const isStarred = starred && starred.has(id);
    // Optimistic update — revert on error.
    setStarred(prev => {
      const next = new Set(prev || []);
      if (isStarred) next.delete(id); else next.add(id);
      return next;
    });
    try {
      const res = isStarred ? await unstarItem(id) : await starItem(id);
      if (res && (res.code || res.error)) {
        setStarred(prev => {
          const next = new Set(prev || []);
          if (isStarred) next.add(id); else next.delete(id);
          return next;
        });
        toast(res.message || res.error || 'Could not update watchlist', 'err');
      } else {
        // Hand the server's list to App so /watchlist and the nav badge agree.
        if (Array.isArray(res?.ids)) onWatchlistIds && onWatchlistIds(res.ids);
        toast(isStarred ? 'Removed from watchlist' : 'Added to watchlist', 'ok');
      }
    } catch (_) {
      setStarred(prev => {
        const next = new Set(prev || []);
        if (isStarred) next.add(id); else next.delete(id);
        return next;
      });
      // Pre-fix: a network failure here reverted the optimistic ★ but
      // showed nothing — the star silently snapped back with no reason,
      // reading as a dead toggle. The API-error branch above already
      // toasts; mirror that on the exception path.
      toast('Could not update watchlist — check your connection and retry.', 'err');
    } finally {
      starBusy.current.delete(id);
    }
  };
  const [loading, setLoading] = useState(true);
  // THE PREVIOUS COMMENT HERE WAS FALSE AND IS DELETED. It claimed an
  // audit had fixed this by flipping `loadErr` "on a throw" — but
  // fetchDatabase() does not throw. It caught everything and returned
  // {items:[],total:0,indexed:0}, so the catch below never ran, `loadErr`
  // could never become true, and the error branch at ~line 308 was
  // unreachable code sitting under a comment that said it worked.
  // MEASURED: /api/database forced to 500 and to 503 both rendered
  // "Database · 0 indexed", "0 results" and "Catalogue is empty — The item
  // catalogue is still syncing. Check back in a minute." — no banner, no
  // retry, indistinguishable from a healthy empty catalogue.
  //
  // `loadErr` now flips on the `error: true` key fetchDatabase returns
  // (the fetchNotifications contract, see load() below), AND still on a
  // throw. A false reassurance above broken code is worse than silence.
  const [loadErr, setLoadErr] = useState(false);
  // Batch 972 — search debounce. `searchInput` is the raw text in the
  // field (updates per-keystroke); `search` is the debounced value
  // used to actually fetch. Previously every keystroke fired a full
  // `/api/database` round-trip (LIKE '%q%' scan + rate-limit token
  // burn). Same pattern as the marketplace search (app.js ~line 2507).
  // Seed from /db?q=… so links like the item page's "look it up in the
  // Database" open on that item instead of the whole catalogue.
  const initialQ = (() => {
    try {
      // /database is a route alias for the same page.
      if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return '';
      return cleanDbQ((new URLSearchParams(window.location.search).get('q') || '').slice(0, 100));
    } catch (_) { return ''; }
  })();
  const [searchInput, setSearchInput] = useState(initialQ);
  const [search, setSearch]   = useState(initialQ);
  // The text the catalogue is searched for: zero-width and filler characters
  // (a name pasted with a trailing U+200B) drop out, as on the market, so a
  // pasted name finds its item and an invisible-only search is no search.
  const dbQ = cleanDbQ(search);
  const searchRef = useRef(null);
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput), 300);
    return () => clearTimeout(t);
  }, [searchInput]);
  // Keep ?q= in step with the search, so a refresh or a shared link shows
  // what's on screen (clearing the box used to bring the old q back).
  useEffect(() => {
    try {
      if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return;
      const params = new URLSearchParams(window.location.search);
      // The search as it runs, as the market writes its ?q=: an invisible-only
      // search left "?q=%E2%80%8B" in the address and in a copied link.
      const q = dbQ;
      if ((params.get('q') || '') === q) return;
      if (q) params.set('q', q); else params.delete('q');
      const qs = params.toString();
      window.history.replaceState(window.history.state, '', window.location.pathname + (qs ? '?' + qs : ''));
    } catch (_) { /* history unavailable */ }
  }, [dbQ]);
  // A link to this page (the nav Database link, a /db?q= link) pushes a new
  // URL while the page stays mounted: follow its ?q= instead of the old search.
  // The other filters and the page follow it too: the nav link on a filtered
  // page left them on under a bare /db, so a refresh showed something else.
  const popPageRef = useRef(null);
  const qsListedOff = () => { try { return new URLSearchParams(window.location.search).get('listed') === '0'; } catch (_) { return false; } };
  useEffect(() => {
    const onPop = () => {
      if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return;
      let next = '';
      try { next = cleanDbQ((new URLSearchParams(window.location.search).get('q') || '').slice(0, 100)); } catch (_) {}
      setSearchInput(cur => (cleanDbQ(cur) === next ? cur : next));
      setSearch(cur => (cleanDbQ(cur) === next ? cur : next));
      setCat(urlParam('category', DB_CATS, 'All'));
      setRar(urlParam('rarity', DB_RARS, 'All'));
      setSort(urlParam('sort', DB_SORTS, 'rarest'));
      setMinPrice(urlPrice('min'));
      setMaxPrice(urlPrice('max'));
      if (qsListedOff()) { listedFromUrlRef.current = true; setListedOnly(false); }
      else if (listedFromUrlRef.current) {
        listedFromUrlRef.current = false;
        try { setListedOnly(localStorage.getItem('sb_db_listed_only') === '1'); } catch (_) {}
      }
      popPageRef.current = urlPage();
      setPage(popPageRef.current);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // Seeded from the URL (kept in step below) so Back from an item page
  // lands on the same category, rarity, sort and page.
  const urlParam = (k, allowed, dflt) => {
    try {
      if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return dflt;
      // In any case, as the market reads its links: /db?category=hats is Hats.
      const v = String(new URLSearchParams(window.location.search).get(k) || '').toLowerCase();
      return allowed.find(a => a.toLowerCase() === v) || dflt;
    } catch (_) { return dflt; }
  };
  const DB_CATS = ['Hats','Jackets','Shirts','Pants','Gloves','Boots','Accessories'];
  const DB_RARS = ['Limited','Off-Market','Standard'];
  const DB_SORTS = ['most_traded','most_viewed','price_desc','price_asc','newest'];
  const [category, setCat]    = useState(() => urlParam('category', DB_CATS, 'All'));
  const [rarity, setRar]      = useState(() => urlParam('rarity', DB_RARS, 'All'));
  const [sort, setSort]       = useState(() => urlParam('sort', DB_SORTS, 'rarest'));
  // "Listed only" — hides catalogue rows with no active listings. CSFloat
  // parity: browsing the database, a buyer usually only cares about
  // items they can actually buy right now. Persisted in localStorage so
  // a user's preference sticks across sessions.
  // A link with ?listed=0 (the item page's "look it up" link for an item
  // with no listings) shows unlisted rows for this visit; the saved choice
  // stays for the next one until the box itself is changed.
  const listedFromUrlRef = useRef(false);
  const [listedOnly, setListedOnly] = useState(() => {
    try {
      if (/^\/(db|database)\/?$/.test(window.location.pathname) && new URLSearchParams(window.location.search).get('listed') === '0') { listedFromUrlRef.current = true; return false; }
      return localStorage.getItem('sb_db_listed_only') === '1';
    }
    catch { return false; }
  });
  // Batch 558 — price-range filter. Backed by the new minPrice/maxPrice
  // params on /api/database. Strings so the input stays stable across
  // partial typing ("1.2" → "1.25"); parsed before send. Blank means
  // "no bound" — the server null-guards both sides.
  // Seeded from ?min= / ?max= (as on the market) so Back keeps the range.
  const urlPrice = (k) => {
    try {
      if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return '';
      const v = (new URLSearchParams(window.location.search).get(k) || '').slice(0, 12);
      return /^\d*[.,]?\d*$/.test(v) ? v : '';
    } catch (_) { return ''; }
  };
  const [minPrice, setMinPrice] = useState(() => urlPrice('min'));
  const [maxPrice, setMaxPrice] = useState(() => urlPrice('max'));
  useEffect(() => {
    if (listedFromUrlRef.current) return;
    try { localStorage.setItem('sb_db_listed_only', listedOnly ? '1' : '0'); } catch (_) {}
  }, [listedOnly]);
  const urlPage = () => {
    try {
      if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return 0;
      const n = parseInt(new URLSearchParams(window.location.search).get('page') || '1', 10);
      return Number.isFinite(n) && n > 1 && n <= 1000 ? n - 1 : 0;
    } catch (_) { return 0; }
  };
  const [page, setPage]       = useState(urlPage);
  const PAGE_SIZE = 30;

  // Race-condition guard — bump a monotonic request id on every load()
  // so out-of-order responses (e.g. user types "abc" then quickly types
  // "abcd" before the first request lands) don't overwrite a newer
  // result with stale data. Only the latest call's response commits
  // setData / setLoadErr / setLoading.
  const loadReqId = useRef(0);
  // A page that fails to load takes the pager (and the focused Prev / Next)
  // away with it; focus then lands on the error panel's Retry, not <body>.
  const pagerRef = useRef(null);
  const dbRetryRef = useRef(null);
  const retryFocusRef = useRef(false);
  // A Retry that fails again: its panel gave way to the loading rows, which
  // sent focus on to the search box; bring it back to the new Retry.
  const failFocus = (retry) => {
    const ae = document.activeElement;
    if ((pagerRef.current && pagerRef.current.contains(ae)) ||
        (retry && (ae === document.body || ae === searchRef.current))) retryFocusRef.current = true;
  };
  useEffect(() => {
    if (!loadErr || !retryFocusRef.current) return;
    retryFocusRef.current = false;
    dbRetryRef.current?.focus();
  }, [loadErr]);
  const load = useCallback(async (retry = false) => {
    const reqId = ++loadReqId.current;
    setLoading(true);
    setLoadErr(false);
    try {
      // Parse price bounds lazily at fetch time so partial-typed values
      // (trailing dot, empty) don't thrash the query while the user
      // types. Blank / NaN / negative / > $100k is dropped.
      // The boxes are labelled in the viewer's currency; the API takes USD.
      const parseB = (s) => {
        const n = fxToUsd(parseMoneyInput(s));
        return (n != null && Number.isFinite(n) && n >= 0 && n <= 100000) ? Math.round(n * 100) / 100 : null;
      };
      const res = await fetchDatabase({
        // Inner runs of spaces as one, as the market search does: "wizard  hat" found nothing.
        q: dbQ || null, category, rarity, sort,
        listedOnly: listedOnly ? 'true' : null,
        minPrice: parseB(minPrice),
        maxPrice: parseB(maxPrice),
        limit: PAGE_SIZE, offset: page * PAGE_SIZE
      });
      if (reqId !== loadReqId.current) return;
      // fetchDatabase never throws — it returns `{error:true}` on an HTTP
      // error / network drop, exactly like fetchNotifications (api.js) and
      // exactly as the NotificationsModal consumer below reads it. Detect
      // that explicitly: the catch beneath is a backstop, not the mechanism.
      if (res && res.error) { failFocus(retry); setLoadErr(true); }
      else {
        setData(res); setLoaded(true);
        // A ?page= past the end (an old link, or rows that sold since) came
        // back empty under "N results"; go to the last page that has rows.
        const last = Math.ceil(Number(res?.total || 0) / PAGE_SIZE) - 1;
        // No rows at all: page 1, so the line doesn't read "0 results · page 3 / 1".
        if (page > 0 && page > Math.max(0, last)) setPage(Math.max(0, last));
      }
    } catch (_) {
      // Backstop only — an unexpected throw (a future refactor, a bug in
      // the helper) must not fall through to the "Catalogue is empty" copy.
      if (reqId === loadReqId.current) { failFocus(retry); setLoadErr(true); }
    } finally {
      if (reqId === loadReqId.current) setLoading(false);
    }
  }, [dbQ, category, rarity, sort, listedOnly, minPrice, maxPrice, page]);
  useEffect(() => { load(); }, [load]);
  // Back to page 1 when a filter changes — not on mount, which would drop
  // the page the URL asked for.
  const filterKey = [dbQ, category, rarity, sort, listedOnly, minPrice, maxPrice].join('|');
  const filterKeyRef = useRef(filterKey);
  useEffect(() => {
    if (filterKeyRef.current === filterKey) return;
    filterKeyRef.current = filterKey;
    // Filters that came with a new URL bring that URL's page.
    if (popPageRef.current != null) return;
    setPage(0);
  }, [filterKey]);
  useEffect(() => { popPageRef.current = null; });
  // Keep category / rarity / sort / page in the URL (replaceState, like ?q=).
  useEffect(() => {
    try {
      if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return;
      const params = new URLSearchParams(window.location.search);
      const put = (k, v, dflt) => { if (v !== dflt) params.set(k, String(v)); else params.delete(k); };
      put('category', category, 'All');
      put('rarity', rarity, 'All');
      put('sort', sort, 'rarest');
      put('page', page + 1, 1);
      put('min', minPrice.trim(), '');
      put('max', maxPrice.trim(), '');
      // The box was changed since a ?listed=0 link: a reload shows what is ticked now.
      if (!listedFromUrlRef.current) params.delete('listed');
      const qs = params.toString();
      if (qs === window.location.search.replace(/^\?/, '')) return;
      window.history.replaceState(window.history.state, '', window.location.pathname + (qs ? '?' + qs : ''));
    } catch (_) { /* history unavailable */ }
  }, [category, rarity, sort, page, minPrice, maxPrice, listedOnly]);

  const CATS = ['All','Hats','Jackets','Shirts','Pants','Gloves','Boots','Accessories'];
  const RARS = ['All','Limited','Off-Market','Standard'];
  // Boss QA D2 — sort labels ditched the "Generic"/"Rarest (lowest …)"
  // wording. Each option now uses the same `Sort: <criteria>` shape so
  // the closed dropdown reads decisively (`Sort: Lowest supply ▾`) and
  // the open list mirrors the same prefix so the active option is
  // unambiguous.
  const SORTS = [
    { v: 'rarest',      l: 'Sort: Lowest supply' },
    { v: 'most_traded', l: 'Sort: Most traded' },
    { v: 'most_viewed', l: 'Sort: Most viewed' },
    { v: 'price_desc',  l: 'Sort: Price high to low' },
    { v: 'price_asc',   l: 'Sort: Price low to high' },
    { v: 'newest',      l: 'Sort: Newest indexed' },
  ];

  const totalPages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  // Reaching the first or last page disables the arrow that was pressed,
  // which drops keyboard focus to <body>; move it to the other arrow.
  const pagerEdgeRef = useRef(null);
  useEffect(() => {
    const which = pagerEdgeRef.current;
    if (!which) return;
    pagerEdgeRef.current = null;
    pagerRef.current?.querySelectorAll('button')[which === 'prev' ? 0 : 1]?.focus();
  }, [page]);
  // Prev / Next sit under the rows: once the new page lands, bring its
  // first rows into view (a phone was left on the footer of a short page).
  const metaRef = useRef(null);
  const pagerScrollRef = useRef(false);
  // The filters stay in view beside the rows on a desktop: a pick made with
  // the results line scrolled off (as the rarity legend does) brings the new
  // rows' top into view instead of leaving the page at the foot of the list.
  const topOnLoad = () => { if ((metaRef.current?.getBoundingClientRect().top ?? 0) < 0) pagerScrollRef.current = true; };
  useEffect(() => {
    if (loading || !pagerScrollRef.current) return;
    pagerScrollRef.current = false;
    const el = metaRef.current;
    if (!el) return;
    el.scrollIntoView({ block: 'start' });
    // The sticky site header sits over the page's top edge: move the line out from under it.
    const gap = (document.querySelector('nav.nav')?.getBoundingClientRect().bottom || 0) + 8 - el.getBoundingClientRect().top;
    if (gap <= 0) return;
    const sc = el.closest('.modal-backdrop');
    (sc && sc.scrollTop > 0 ? sc : window).scrollBy({ top: -gap, behavior: 'instant' });
  }, [loading]);

  // Back from an item: the router puts the scroll back a frame after the
  // route renders, while only the ten loading rows show, so the page was cut
  // short and then landed at its foot once the rows came. The list keeps its
  // own scroll in this history entry and puts it back once the rows render.
  const [restoreTop] = useState(() => {
    try { const v = window.history.state && window.history.state.dbScrollTop; return Number.isFinite(v) && v > 0 ? v : null; }
    catch (_) { return null; }
  });
  const restoredRef = useRef(restoreTop == null);
  useEffect(() => {
    if (restoredRef.current || loading || !loaded) return;
    restoredRef.current = true;
    requestAnimationFrame(() => {
      const layout = document.querySelector('.layout');
      if (layout) layout.scrollTop = restoreTop;
      // A desktop scrolls the page inside its panel, not the window.
      const panel = searchRef.current && searchRef.current.closest('.modal-backdrop');
      if (panel) panel.scrollTop = restoreTop;
      window.scrollTo({ top: restoreTop, behavior: 'instant' });
    });
  }, [loading, loaded]);
  // Back from an item also left focus on <body>, so a keyboard user started
  // again from the top of the page: focus the opened item's name link.
  const backItemRef = useRef((() => {
    try { const v = window.history.state && window.history.state.dbBackItem; return v != null ? String(v) : null; }
    catch (_) { return null; }
  })());
  useEffect(() => {
    const id = backItemRef.current;
    if (id == null || loading || !loaded) return;
    backItemRef.current = null;
    try { const { dbBackItem, ...rest } = window.history.state || {}; window.history.replaceState(rest, '', window.location.href); } catch (_) {}
    requestAnimationFrame(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      [...document.querySelectorAll('.db-table a.db-name')].find(a => a.getAttribute('href') === '/item/' + id)?.focus({ preventScroll: true });
    });
  }, [loading, loaded]);
  // Keep that place up to date while the list is scrolled: a stale one from
  // an earlier item pick put the list back there after leaving by another link.
  useEffect(() => {
    let t = null;
    const onScroll = () => {
      if (!restoredRef.current) return;
      clearTimeout(t);
      t = setTimeout(() => {
        try {
          if (!/^\/(db|database)\/?$/.test(window.location.pathname)) return;
          const layout = document.querySelector('.layout');
          const panel = searchRef.current && searchRef.current.closest('.modal-backdrop');
          const top = Math.max(layout ? layout.scrollTop : 0, panel ? panel.scrollTop : 0, window.scrollY || 0);
          const st = window.history.state || {};
          if ((st.dbScrollTop || 0) === top) return;
          window.history.replaceState({ ...st, dbScrollTop: top }, '', window.location.href);
        } catch (_) {}
      }, 150);
    };
    document.addEventListener('scroll', onScroll, true);
    return () => { clearTimeout(t); document.removeEventListener('scroll', onScroll, true); };
  }, []);
  // The selected text when a row was last pressed (see the row's onClick).
  const rowSelRef = useRef('');
  const pickItem = (item) => {
    try {
      const layout = document.querySelector('.layout');
      const panel = searchRef.current && searchRef.current.closest('.modal-backdrop');
      const top = Math.max(layout ? layout.scrollTop : 0, panel ? panel.scrollTop : 0, window.scrollY || 0);
      window.history.replaceState({ ...(window.history.state || {}), dbScrollTop: top, dbBackItem: item.id }, '', window.location.href);
    } catch (_) {}
    if (typeof onPickItem === 'function') onPickItem(item);
  };

  // The header must not assert a catalogue size we could not read.
  // "Database · 0 indexed" was the FIRST thing the walk saw under a forced
  // 500, and it survived the fix below it — the table told the truth while
  // the title above it still stated a count of zero. A number we never
  // received is not zero; it is unknown, and the honest render omits it.
  return h(InfoModal, {
    title: (loadErr || !loaded)
      ? 'Database'
      : `Database · ${Number(data.indexed || 0).toLocaleString()} indexed`,
    onClose },
    /* Boss QA D1 — the in-row "addbar Database 80" pill (formerly the
       csfloat-db-hero block) duplicated the page header that already
       reads "Database · N indexed" at the top, so it was killed. The
       page now goes straight from header into the search controls. */
    h('div', { className: 'db-controls' },
      h('input', {
        className: 'price-input', style: { flex: 1, minWidth: 180 },
        placeholder: 'Search items…', value: searchInput,
        ref: searchRef,
        onChange: e => { if (cleanDbQ(e.target.value) !== dbQ) topOnLoad(); setSearchInput(e.target.value); },
        type: 'search', enterKeyHint: 'search',
        'aria-label': 'Search items in catalogue'
      }),
      h('select', { className: 'sort-select', value: category, onChange: e => { topOnLoad(); setCat(e.target.value); }, 'aria-label': 'Filter catalogue by category' },
        CATS.map(c => h('option', { key: c, value: c }, c === 'All' ? 'All categories' : c))),
      h('select', { className: 'sort-select', value: rarity, onChange: e => { topOnLoad(); setRar(e.target.value); }, 'aria-label': 'Filter catalogue by rarity' },
        RARS.map(r => h('option', { key: r, value: r }, r === 'All' ? 'All rarities' : r === 'Off-Market' ? 'Scarce' : r))),
      h('select', { className: 'sort-select', value: sort, onChange: e => { topOnLoad(); setSort(e.target.value); }, 'aria-label': 'Sort catalogue by' },
        SORTS.map(s => h('option', { key: s.v, value: s.v }, s.l))),
      h('label', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6,
          padding: '6px 12px', borderRadius: 8,
          border: '1px solid var(--border)',
          background: listedOnly ? 'var(--accent-dim)' : 'transparent',
          color: listedOnly ? 'var(--accent)' : 'var(--text-secondary)',
          fontSize: 12, fontWeight: 600, cursor: 'pointer', userSelect: 'none'
        },
        title: 'Only show items that have at least one active listing right now'
      },
        h('input', {
          type: 'checkbox',
          checked: listedOnly,
          onChange: e => { topOnLoad(); listedFromUrlRef.current = false; setListedOnly(e.target.checked); },
          style: { margin: 0 }
        }),
        'Listed only'
      ),
      // Batch 558 — price range inputs. Backed by the new
      // minPrice/maxPrice query params. Sized narrow so they sit
      // alongside the other filters without stealing row width.
      h('input', {
        className: 'price-input', style: { width: 90 },
        type: 'text', min: '0', max: '100000', step: '0.01',
        inputMode: 'decimal',
        // Currency-aware placeholder so a CAD/EUR/etc. user sees
        // "CA$ Min" / "€ Min" — matches the marketplace price-range
        // chips sweep (commit 9038358).
        placeholder: `${currencySymbol()} Min`, value: minPrice,
        onChange: e => setMinPrice(e.target.value),
        'aria-label': 'Minimum floor price',
        title: 'Minimum floor price (blank = no lower bound)'
      }),
      h('input', {
        className: 'price-input', style: { width: 90 },
        type: 'text', min: '0', max: '100000', step: '0.01',
        inputMode: 'decimal',
        placeholder: `${currencySymbol()} Max`, value: maxPrice,
        onChange: e => setMaxPrice(e.target.value),
        'aria-label': 'Maximum floor price',
        title: 'Maximum floor price (blank = no upper bound)'
      })
    ),
    /* Hide the "N results · page X / Y" line on the error path — with a
       failed fetch `data.total` is still its 0 initial value, so the meta
       read "0 results · page 1 / 1" sitting above the error panel, which
       looks like a contradictory healthy-but-empty result. */
    // role=status so a filter, search or page change reads the new count out.
    !loadErr && loaded && h('div', { className: 'db-meta', role: 'status', 'aria-atomic': 'true', ref: metaRef },
      h('strong', null, Number(data.total).toLocaleString()), Number(data.total) === 1 ? ' result · page ' : ' results · page ',
      h('strong', null, page + 1), ' / ', totalPages
    ),
    loading
      /* Boss QA cycle 11 micro-polish — was a generic .spinner pulse, which
         left the database surface as a single dot in the middle of dark
         space for the entire loading window. Replaced with a 10-row
         shimmer-table skeleton that matches the post-load layout
         (#, item, category, rarity, supply, sold, views, floor, watch
         star) so the page stays composed during the wait and the perceived
         load time drops. Each .skeleton-line uses the existing
         shimmer keyframe defined in design.css. */
      ? h('div', { className: 'db-table-scroll', 'aria-label': 'Loading database', role: 'status' },
          h('table', { className: 'db-table' },
            h('tbody', null,
              Array.from({ length: 10 }).map((_, i) => h('tr', { key: 'skl-' + i, className: 'db-row' },
                h('td', { className: 'db-rank' }, h('div', { className: 'skeleton-line', style: { width: 28, height: 12 } })),
                h('td', null,
                  h('div', { className: 'db-item-cell' },
                    h('div', { className: 'db-thumb skeleton-thumb', style: { width: 48, height: 48 } }),
                    h('div', { style: { flex: 1 } },
                      h('div', { className: 'skeleton-line', style: { width: '60%', height: 14, marginBottom: 6 } }),
                      h('div', { className: 'skeleton-line', style: { width: '30%', height: 10 } })
                    )
                  )
                ),
                h('td', null, h('div', { className: 'skeleton-line', style: { width: 60, height: 12 } })),
                h('td', null, h('div', { className: 'skeleton-line', style: { width: 70, height: 18, borderRadius: 8 } })),
                h('td', { className: 'right' }, h('div', { className: 'skeleton-line', style: { width: 40, height: 12, marginLeft: 'auto' } })),
                h('td', { className: 'right' }, h('div', { className: 'skeleton-line', style: { width: 36, height: 12, marginLeft: 'auto' } })),
                h('td', { className: 'right' }, h('div', { className: 'skeleton-line', style: { width: 36, height: 12, marginLeft: 'auto' } })),
                h('td', { className: 'right' }, h('div', { className: 'skeleton-line', style: { width: 60, height: 12, marginLeft: 'auto' } })),
                h('td', { className: 'center' }, h('div', { className: 'skeleton-line', style: { width: 24, height: 24, borderRadius: 8, margin: '0 auto' } }))
              ))
            )
          )
        )
      : loadErr
      ? h('div', {
          className: 'empty-state',
          style: { padding: '32px 16px', textAlign: 'center' },
          role: 'alert'
        },
          h('div', { className: 'empty-state-icon', 'aria-hidden': 'true' },
            h(MaterialIcon, { name: 'error_outline', size: 26 })),
          h('div', { className: 'empty-state-title', role: 'heading', 'aria-level': 2 }, "Couldn't load catalogue"),
          h('div', { className: 'empty-state-sub' },
            'The item database failed to load. Check your connection and try again.'),
          h('div', { className: 'empty-state-actions' },
            h('button', {
              className: 'btn btn-accent',
              ref: dbRetryRef,
              // The panel gives way to the table; land on the search box, not <body>.
              onClick: (e) => { focusPastOnUnmount(e.currentTarget, '.db-controls input[type="search"]'); load(true); }
            }, 'Retry'))
        )
      : (data.items.length === 0 && data.total === 0)
      ? (() => {
          // Batch 867 — empty state for filter combinations that return
          // nothing. Previously the table just rendered an empty tbody
          // below the "0 results" meta line, leaving users staring at
          // blank space wondering if the page was broken. Now they get
          // a clear explanation + one-click Clear Filters.
          const hasFilters = !!dbQ || category !== 'All' || rarity !== 'All' ||
                             listedOnly || minPrice || maxPrice;
          return h('div', {
            className: 'empty-state',
            style: { padding: '32px 16px', textAlign: 'center' }
          },
            /* Boss QA cycle 11 micro-polish — replaced bare "—" glyph with
               a branded line-art illustration of a magnifying glass over
               three database rows. Tied to the database topic (rows + a
               search lens) and feels intentional vs the placeholder dash.
               Sized 26 inside the existing 56×56 .empty-state-icon chip. */
            h('div', { className: 'empty-state-icon', 'aria-hidden': 'true' },
              h('svg', { width: 26, height: 26, viewBox: '0 0 26 26', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
                h('rect', { x: 3, y: 4, width: 14, height: 2, rx: 1 }),
                h('rect', { x: 3, y: 9, width: 10, height: 2, rx: 1 }),
                h('rect', { x: 3, y: 14, width: 12, height: 2, rx: 1 }),
                h('circle', { cx: 18, cy: 18, r: 4 }),
                h('line', { x1: 21, y1: 21, x2: 24, y2: 24 })
              )
            ),
            h('div', { className: 'empty-state-title', role: 'heading', 'aria-level': 2 },
              hasFilters ? 'No items match your filters' : 'Catalogue is empty'),
            h('div', { className: 'empty-state-sub' },
              hasFilters
                ? (dbQ && category === 'All' && rarity === 'All' && !listedOnly && !minPrice && !maxPrice
                    ? 'No catalogue item names match your search. Check the spelling or clear the search.'
                    : (() => {
                        // Name only the filters that are on.
                        const on = [dbQ && 'search', category !== 'All' && 'category', rarity !== 'All' && 'rarity',
                          (minPrice || maxPrice) && 'price range', listedOnly && 'Listed only'].filter(Boolean);
                        const named = on.length > 1 ? on.slice(0, -1).join(', ') + ' or ' + on[on.length - 1] : on[0];
                        return `Try clearing the ${named} to broaden the view.`;
                      })())
                : 'The item catalogue is still syncing. Check back in a minute.'),
            hasFilters && h('div', { className: 'empty-state-actions' },
              h('button', {
                className: 'btn btn-ghost',
                style: { border: '1px solid var(--border)' },
                onClick: () => {
                  // Batch 972 — clear both input (visible) + debounced
                  // value so the text field also empties instantly.
                  setSearchInput(''); setSearch('');
                  setCat('All'); setRar('All');
                  listedFromUrlRef.current = false;
                  setListedOnly(false); setMinPrice(''); setMaxPrice('');
                  // The button goes away with the empty state; keep focus in the search box.
                  searchRef.current?.focus();
                }
              }, 'Clear Filters')
            )
          );
        })()
      : h('div', { className: 'db-table-scroll' },
        h('table', { className: 'db-table' },
          // Visually-hidden caption gives screen readers a real
          // description of the table — without it, NVDA / JAWS
          // announce "table with 9 columns and N rows" with no
          // semantic anchor.
          h('caption', { className: 'visually-hidden' },
            `s&box item database — ${data?.items?.length || 0} item${(data?.items?.length || 0) === 1 ? '' : 's'}, columns: rank, item, category, rarity, supply, sold, views, floor price, watchlist toggle.`),
          h('thead', null, h('tr', { className: 'db-row db-head' },
            h('th', { scope: 'col' }, '#'),
            h('th', { scope: 'col' }, 'Item'),
            h('th', { scope: 'col' }, 'Category'),
            h('th', { scope: 'col' }, 'Rarity'),
            // aria-sort names the column the Sort select orders by.
            h('th', { scope: 'col', className: 'right', 'aria-sort': sort === 'rarest' ? 'ascending' : undefined }, 'Supply'),
            h('th', { scope: 'col', className: 'right', 'aria-sort': sort === 'most_traded' ? 'descending' : undefined }, 'Sold'),
            h('th', { scope: 'col', className: 'right', title: 'Times the item page was viewed', 'aria-sort': sort === 'most_viewed' ? 'descending' : undefined }, 'Views'),
            h('th', { scope: 'col', className: 'right', 'aria-sort': sort === 'price_asc' ? 'ascending' : sort === 'price_desc' ? 'descending' : undefined }, 'Floor'),
            // Boss QA D5 — last column was just a glyph (★ / ☆) which
            // read like a stray chevron at viewport scale. Rename the
            // header to "Watch" so users know what the toggle does and
            // there's no mistaking it for an "Open detail" arrow column
            // (the entire row is already clickable for that purpose).
            h('th', { scope: 'col', title: 'Add / remove from watchlist' }, 'Watch')
          )),
          h('tbody', null,
            data.items.map((item, i) => h('tr', {
              key: item.id,
              className: 'db-row',
              /* Boss QA cycle 11 — dropped role="button" + tabIndex from <tr>
                 because the row contained an interactive watchlist <button>,
                 which axe flagged as nested-interactive (serious). The row's
                 mouse-click is preserved via onClick, and keyboard a11y now
                 lives on a real <a> wrapping the item name (focusable, named).
                 Watchlist button stops propagation so cell clicks don't
                 double-fire. */
              // Dragging across the row to copy its text ended in a click
              // that opened the item: a selection made by this press stays put.
              onMouseDown: () => { rowSelRef.current = String(window.getSelection?.() || ''); },
              onClick: (e) => {
                const sel = window.getSelection && window.getSelection();
                if (sel && !sel.isCollapsed && String(sel) !== rowSelRef.current &&
                    (e.currentTarget.contains(sel.anchorNode) || e.currentTarget.contains(sel.focusNode))) return;
                // A row has no new-tab default: Ctrl/Cmd/Shift-click opens the item like its name link.
                if (e.metaKey || e.ctrlKey || e.shiftKey) { window.open('/item/' + item.id, '_blank', 'noopener'); return; }
                pickItem(item);
              },
              // A middle-click opens it in a new tab too, as on the name link
              // (the link and the star keep their own middle-click).
              onAuxClick: (e) => {
                if (e.button !== 1 || (e.target.closest && e.target.closest('a, button, .db-row-star-cell'))) return;
                e.preventDefault();
                window.open('/item/' + item.id, '_blank', 'noopener');
              }
            },
              h('td', { className: 'db-rank' }, '#' + (page * PAGE_SIZE + i + 1)),
              h('td', null,
                h('div', { className: 'db-item-cell' },
                  // alt '': the link beside it names the item; the row read the name twice.
                  h('div', { className: 'db-thumb' }, h(ItemImage, { item, alt: '', variant: 'mini' })),
                  h('div', null,
                    h('a', {
                      className: 'db-name',
                      href: '/item/' + item.id,
                      // A phone cuts a long name with an ellipsis.
                      title: item.name,
                      'aria-label': `Open ${item.name} detail · ${item.category} · ${(parseFloat(item.lowestPrice) || 0) > 0 ? 'floor ' + fmt(item.lowestPrice) : 'no listings yet'}`,
                      onClick: (e) => {
                        // Ctrl/Cmd/Shift-click opens the item in a new tab; leave it to the browser.
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) { e.stopPropagation(); return; }
                        e.preventDefault();
                        e.stopPropagation();
                        pickItem(item);
                      }
                    }, highlightMatch(item.name || '', dbQ)),
                  )
                )
              ),
              h('td', { className: 'db-cat' }, item.category),
              h('td', null, h(RarityBadge, { rarity: item.rarity })),
              h('td', { className: 'right db-mono' }, Number(item.supply).toLocaleString()),
              h('td', { className: 'right db-mono' }, Number(item.totalSold).toLocaleString()),
              h('td', { className: 'right db-mono' }, Number(item.viewCount || 0).toLocaleString()),
              /* When supply > 0 but no live listing exists yet, lowestPrice
                 comes back as 0 and used to render "$0.00" — read as a free
                 item. Show an em dash for "no floor yet" instead. */
              h('td', { className: 'right db-mono accent' },
                (parseFloat(item.lowestPrice) || 0) > 0
                  ? fmt(item.lowestPrice)
                  : h('span', { style: { color: 'var(--ink-4)' }, title: 'No listings right now' },
                      h('span', { 'aria-hidden': true }, '—'),
                      h('span', { className: 'visually-hidden' }, 'No listings right now'))),
              (() => {
                const isStarred = starred && starred.has(item.id);
                const label = !me
                  ? 'Sign in to add to watchlist'
                  : isStarred
                    ? `Remove ${item.name} from watchlist`
                    : `Add ${item.name} to watchlist`;
                /* Boss QA cycle 11 — db-row star bumped from 30×30 to 36×36
                   (desktop) and 44×44 (mobile) so the watchlist-toggle
                   target clears Apple HIG. The icon glyph stays 15px so
                   density doesn't change. */
                return h('td', { className: 'center db-row-star-cell', onClick: (e) => e.stopPropagation() },
                  h('button', {
                    className: 'btn btn-ghost db-row-star',
                    style: {
                      padding: 0, fontSize: 15, lineHeight: 1, borderRadius: 8,
                      color: isStarred ? '#fbbf24' : 'var(--text-muted)',
                      background: 'transparent',
                      border: '1px solid var(--border)',
                      transition: 'transform 100ms ease, color 140ms ease, border-color 140ms ease'
                    },
                    title: label,
                    'aria-label': label,
                    onClick: (e) => toggleStar(item, e)
                  }, isStarred ? '★' : '☆')
                );
              })()
            ))
          )
        )),
    // After the table in the DOM, where the grid draws it (under the filters,
    // beside the pager): Tab went from the price boxes to the bottom of the
    // page and back up to the first row.
    /* CSFLOAT-1:1 ship #10302 — rarity legend / key. Three tier swatches
       laid out in csfloat's filter-row style. Each swatch carries a
       title attr that drives the native tooltip explaining what that
       tier means in s&box. Click filters the table to that rarity. */
    h('div', {
      className: 'cf-rarity-legend',
      role: 'group',
      'aria-label': 'Rarity tier legend'
    },
      h('span', { className: 'cf-rarity-legend-label' }, 'Rarity:'),
      [
        // `v` is the data value used for filtering; `label` is the display
        // name. 'Off-Market' shows as "Scarce" so the legend matches the
        // table's RarityBadge, which relabels that tier the same way.
        { v: 'Standard',   label: 'Standard', t: 'Standard — common items everyone can craft.' },
        { v: 'Off-Market', label: 'Scarce',   t: 'Scarce — limited-supply items Steam still sells.' },
        { v: 'Limited',    label: 'Limited',  t: 'Limited — Steam no longer sells these.' }
      ].map(r => h('button', {
        key: r.v,
        type: 'button',
        className: `cf-rarity-legend-item rarity-${r.v}` + (rarity === r.v ? ' active' : ''),
        title: r.t,
        // The tooltip is drawn from title by CSS ::after, which also leaked
        // into the name ("Scarce Scarce — limited-supply items…").
        'aria-label': r.label,
        'aria-pressed': rarity === r.v,
        // It sits under the table: once the new rows land, bring their top
        // into view, as Prev / Next do, when the results line is scrolled off.
        onClick: () => {
          topOnLoad();
          setRar(rarity === r.v ? 'All' : r.v);
        }
      },
        h('span', { className: `cf-rarity-swatch rarity-${r.v}`, 'aria-hidden': 'true' }),
        h('span', { className: 'cf-rarity-legend-name' }, r.label)
      ))
    ),
    /* Pager only when there's genuine multi-page data. Previously it
       rendered even on the error / empty / single-page paths as a dead
       "1 of 1" control with both arrows disabled — CSFloat hides
       pagination entirely when the result set fits one page. `loading`
       is intentionally NOT a condition here: keeping the pager mounted
       through a page-to-page fetch avoids it flickering out and back on
       every Next/Prev click (totalPages stays stable across the fetch). */
    !loadErr && totalPages > 1 && h('div', { className: 'db-pager', ref: pagerRef },
      h('button', { className: 'btn btn-ghost', disabled: page === 0, onClick: () => { if (page <= 1) pagerEdgeRef.current = 'next'; pagerScrollRef.current = true; setPage(p => Math.max(0, p - 1)); } }, '← Prev'),
      h('span', { style: { fontSize: 12, color: 'var(--text-muted)' } }, `${page + 1} of ${totalPages}`),
      h('button', { className: 'btn btn-ghost', disabled: page + 1 >= totalPages, onClick: () => { if (page + 2 >= totalPages) pagerEdgeRef.current = 'prev'; pagerScrollRef.current = true; setPage(p => p + 1); } }, 'Next →')
    )
  );
}

// ── Buy Orders — per-specific-item, CSFloat-style ──────────────
//
// CSFloat buy orders are ALWAYS attached to a specific item ("I'll pay up to
// $X for a Wizard Hat"). The buyer does NOT set category/rarity filters.
// The creation flow supports two entry points:
//
//   1) The user clicks "+ Create Buy Order" inside this modal and searches
//      the item catalogue via an autocomplete picker.
//   2) The user clicks "+ Create Buy Order" INSIDE an ItemModal, in which
//      case we open this modal pre-seeded with that item and skip the search.
//
// Both paths hit POST /api/buy-orders with an explicit itemId. The buyer
// then sees every active buy order grouped by item, with live status.
/** Buy-order ids with a pause/resume request in flight (double-click latch). */
const pauseInFlight = new Set();
/** Buy-order ids with a cancel in flight (double-click latch), module-level
 *  for the same reason: the hooks sit below the signed-out early return. */
const cancelInFlight = new Set();
// Loadout slot lock toggles and loadout deletes in flight.
const lockInFlight = new Set();
const deleteInFlight = new Set();

export function BuyOrdersModal({ onClose, me, wallet, preselectedItem }) {
  const [orders, setOrders]   = useState(null);
  // True row count via X-Total-Count header — feeds the "Showing most
  // recent 300 of N" overflow banner when BUY_ORDER_LIST_CAP (300,
  // batch 1009) trims the payload. Null until the first fetch lands.
  const [ordersTotal, setOrdersTotal] = useState(null);
  const [creating, setCreating] = useState(!!preselectedItem);
  const [picked, setPicked]   = useState(preselectedItem || null);
  const [search, setSearch]   = useState('');
  const [pool, setPool]       = useState([]);
  // Seed the max-price suggestion (0.9× floor) for a preselected item so
  // the deep-link path (ItemModal → "Create Buy Order") matches the
  // in-modal search-picker path, which sets the same suggestion on pick.
  // Previously a preselected item dropped the buyer into an empty price
  // field with only a placeholder hint.
  const [maxPrice, setMaxPrice] = useState(() => {
    const floor = parseFloat(preselectedItem?.lowestPrice || 0);
    return floor > 0 ? (floor * 0.9).toFixed(2) : '';
  });
  const [qty, setQty]         = useState('1');
  const [busy, setBusy]       = useState(false);
  // Sync re-entrancy latch — submit() calls setBusy AFTER its await(createBuyOrder),
  // so a double-click escrows funds into TWO standing orders. Auto-resets via the
  // per-render busyRef sync after setBusy(false).
  const busyRef = useRef(busy); busyRef.current = busy;
  const [err, setErr]         = useState('');
  // Audit fix — `load()` awaited fetchBuyOrdersWithTotal() with no
  // catch, so a rejected fetch left `orders` at `null` forever and the
  // skeleton shimmered indefinitely with no way out. `ordersErr` flips
  // on a throw so the render shows an error + Retry instead of the
  // infinite skeleton. `poolErr` does the same for the autocomplete
  // catalogue pool, whose .then() had no .catch().
  const [ordersErr, setOrdersErr] = useState(false);
  const [poolErr, setPoolErr]     = useState(false);
  // Status filter chip (batch 735). The order list returns every status
  // (ACTIVE / FILLED / CANCELLED / EXPIRED). Buyers with a deep history
  // want to see "did order #12 ever fill?" without scrolling past 30
  // ACTIVE rows. ACTIVE is the default so fresh users see the familiar
  // "my live orders" view unchanged.
  const [orderStatusFilter, setOrderStatusFilter] = useState('ACTIVE');
  // Projected queue position for the current (picked.id, maxPrice)
  // pair. Refreshed with a 400ms debounce whenever the user edits the
  // max price so the chip updates as they tune the number.
  const [projectedPos, setProjectedPos] = useState(null);
  useEffect(() => {
    const maxNum = parseMoneyInput(maxPrice);
    if (!picked?.id || !(maxNum > 0)) { setProjectedPos(null); return; }
    let alive = true;
    const t = setTimeout(async () => {
      const n = await fetchBuyOrderProjectedPosition(picked.id, maxNum);
      if (alive) setProjectedPos(n);
    }, 400);
    return () => { alive = false; clearTimeout(t); };
  }, [picked?.id, maxPrice]);

  const load = useCallback(async () => {
    setOrdersErr(false);
    try {
      const { items, total, error } = await fetchBuyOrdersWithTotal();
      // fetchBuyOrdersWithTotal swallows non-2xx/network into an empty list +
      // error:true (it never throws), so branch on the sentinel — otherwise the
      // catch below never fires and a backend failure renders a false "No buy
      // orders" instead of the Retry panel. (frontend-audit fix)
      if (error) { setOrdersErr(true); return; }
      setOrders(items);
      setOrdersTotal(total);
    } catch (_) {
      // Network / 5xx — flag so the render swaps the infinite skeleton
      // for an error panel whose Retry button re-runs this load().
      setOrdersErr(true);
    }
  }, []);
  useEffect(() => { if (me) load(); }, [me, load]);

  // Catalogue pool for the autocomplete search
  useEffect(() => {
    // Cleanup guard — closing the BuyOrders modal mid-fetch used to
    // call setPool on an unmounted component. Alive flag short-circuits.
    let alive = true;
    // The whole catalogue, not just what is on sale right now. The pool used
    // to be built from the live listings, so an item whose last copy had
    // just sold answered "No matches." -- and that is exactly the item a
    // buyer wants a standing order on (see the "not-yet-listed" note in
    // submit below).
    fetchDatabase({ limit: 500, sort: 'most_traded' }).then(res => {
      if (!alive) return;
      if (!res || res.error) { setPoolErr(true); return; }
      setPool((res.items || []).filter(it => it && it.id != null && it.name));
    }).catch(() => {
      // Audit fix — without a .catch() a rejected listings fetch left
      // the autocomplete pool permanently empty with no feedback, so
      // the picker read as "No matches." for every query. Flag it so
      // the picker shows a "couldn't load items" hint instead.
      if (alive) setPoolErr(true);
    });
    return () => { alive = false; };
  }, []);

  const filteredPool = useMemo(() => {
    if (!search) return pool.slice(0, 30);
    const s = search.toLowerCase();
    return pool.filter(p => p.name.toLowerCase().includes(s)).slice(0, 30);
  }, [pool, search]);

  // A signed-out visitor was told only to sign in, with nothing saying
  // what a buy order does. One line, every clause true of BuyOrderService:
  // it fills Buy Now listings only, at the listing's price, and charges
  // the wallet at fill time.
  if (!me) return h(InfoModal, { title: 'Buy Orders', onClose },
    h('p', { className: 'buy-orders-explainer', style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 420, margin: '0 auto 14px', textAlign: 'center' } },
      'Set a standing "pay up to $X" on any item and SkinBox buys the next matching Buy Now listing from your wallet. No money is held while it waits.'),
    h(SignInNeededEmptyState, { what: 'and manage your buy orders' }));

  const submit = async () => {
    setErr('');
    if (!picked) { setErr('Pick an item first'); return; }
    if (moneyInputError(maxPrice)) { setErr(moneyInputError(maxPrice)); return; }
    const max = parseMoneyInput(maxPrice);
    if (!max || max <= 0) { setErr('Enter a max price above zero'); return; }
    // Parse the floor BEFORE truthiness-testing it. lowestPrice can come
    // back as the string "0" for an item with no live listings — a
    // truthy string — so the old `picked.lowestPrice && …` let a 0-floor
    // through into `max >= 0`, which is always true and wrongly blocked
    // every buy order with a bogus "at or above floor ($0.00)" error.
    // A standing buy order on a not-yet-listed item is perfectly valid.
    // Buy orders only ever fill Buy Now listings, but `lowestPrice` also
    // counts auction start prices and bids, so an auction-only item could
    // not get an order above its auction price ("just buy now" with
    // nothing to buy now). Read the item's live Buy Now floor instead,
    // falling back to the catalogue floor when that lookup fails.
    let floor = parseFloat(picked.lowestPrice);
    try {
      const rows = await fetchListingsForItem(picked.id);
      const asks = rows
        .filter(l => l && l.listingType !== 'AUCTION' && l.sellerUserId !== me.id)
        .map(l => parseFloat(l.price))
        .filter(n => Number.isFinite(n) && n > 0);
      floor = asks.length ? Math.min(...asks) : NaN;
    } catch (_) { /* keep the catalogue floor */ }
    if (Number.isFinite(floor) && floor > 0 && max >= floor) {
      setErr(`Your max (${fmtUsd(max)}) is at or above the current floor (${fmtUsd(floor)}) — just buy now instead.`);
      return;
    }
    // Quantity guard. The backend enforces @Positive + @Max(100) on
    // CreateBuyOrderRequest.quantity, so a typed `-3` / `0` / `250` / a
    // bare `2.5` would bounce back as a generic HTTP 400. Validate here
    // for a friendly inline message instead. A typed 1.5 is refused, not
    // floored to 1 behind the buyer's back.
    const qtyN = Number(String(qty || '1').trim());
    if (!Number.isInteger(qtyN) || qtyN < 1) {
      setErr('Quantity must be a whole number of 1 or more.');
      return;
    }
    if (qtyN > 100) {
      setErr('Quantity is capped at 100 per buy order.');
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const itemName = picked.name;
    try {
      const res = await createBuyOrder({
        itemId:   picked.id,
        category: picked.category,   // snapshot the category for display only
        rarity:   picked.rarity,     // snapshot the rarity for display only
        maxPrice: max,
        quantity: qtyN
      });
      if (res.code || res.error) { setErr(res.message || res.error); return; }
      setPicked(null); setMaxPrice(''); setQty('1'); setSearch('');
      setCreating(false);
      load();
      // Pre-fix: create was silent on success — the new row appeared at
      // the top of the list but the form-collapse felt the same as the
      // error path's no-op. The ProfileBuyOrdersTab cancel pair already
      // toasts richly; pairing the create with a matching named toast
      // closes the loop. Buy orders don't hold funds (BuyOrderService
      // checks the balance at match time), so say that rather than
      // "escrowed" — a buyer who thought the money was reserved could
      // spend it and the order would then silently fail to fill. An
      // order that matched an existing listing on create is already done.
      const qtyStr = qtyN > 1 ? ` × ${qtyN}` : '';
      if (res && res.status === 'FILLED') {
        toast(`Buy order for "${itemName}" filled right away from an existing listing. Check Profile → Trades.`, 'ok');
      } else if (res && Number.isFinite(Number(res.quantity)) && Number(res.quantity) < qtyN) {
        // Some units matched live listings on create (and were charged);
        // the rest stay open. Saying "charged only when a listing
        // matches" here would hide the charge that already happened.
        const left = Number(res.quantity);
        const got = qtyN - left;
        toast(`Buy order for "${itemName}": ${got} filled right away from existing listings, ${left} still open at max ${fmt(max)}. Check Profile → Trades.`, 'ok');
      } else {
        toast(`Buy order placed for "${itemName}" at max ${fmt(max)}${qtyStr}. Your wallet is charged only when a listing matches — keep enough balance for it.`,
          'ok');
      }
    } finally { setBusy(false); }
  };

  const cancel = async (id) => {
    // Pre-fix: confirm + toast were both generic ("Cancel this buy order?"
    // / "Buy order cancelled."). The ProfileBuyOrdersTab equivalent already
    // names the item + remaining qty + reminds the user that wallet funds
    // are freed. This modal is the more public entry point (toolbar →
    // /buyorders), so keeping it generic was the inconsistent outlier.
    const o = (orders || []).find(x => x.id === id);
    const itemLabel = o?.itemName || 'item';
    if (cancelInFlight.has(id)) return;
    if (!confirm(`Cancel buy order for "${itemLabel}"? Any remaining quantity is freed.`)) return;
    cancelInFlight.add(id);
    try {
      const res = await deleteBuyOrder(id);
      if (res && res.error) { toast(res.error, 'err'); load(); return; }
      load();
      const priceStr = o?.maxPrice != null ? fmt(parseFloat(o.maxPrice)) : '';
      // BuyOrder.quantity is ALREADY the remaining (un-filled) count — it's
      // decremented per auto-fill. There is no `filledQuantity` field on
      // the model, so the old `- (filledQuantity||0)` was a dead no-op.
      const remaining = o?.quantity || 0;
      const qtyStr = remaining > 1 ? ` (${remaining} units)` : '';
      toast(`Buy order cancelled for "${itemLabel}"${priceStr ? ' at ' + priceStr : ''}${qtyStr}.`,
        'ok');
    } finally { cancelInFlight.delete(id); }
  };

  // Pause keeps the order on file but stops it buying; resume can fill
  // on the spot from a listing already at or under the max.
  // Plain module-level latch, not a hook: this sits below the signed-out
  // early return, where a hook would change the hook order.
  const togglePause = async (o) => {
    if (pauseInFlight.has(o.id)) return;
    pauseInFlight.add(o.id);
    const resuming = o.status === 'PAUSED';
    const name = o.itemName || 'item';
    try {
      const res = resuming ? await resumeBuyOrder(o.id) : await pauseBuyOrder(o.id);
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || (resuming ? 'Could not resume buy order' : 'Could not pause buy order'), 'err');
        load();
        return;
      }
      load();
      if (!resuming) { toast(`Buy order for "${name}" paused. It won't buy anything until you resume it.`, 'ok'); return; }
      const before = Number.isFinite(o.quantity) ? o.quantity : 0;
      const bought = res?.status === 'FILLED' ? before
        : (Number.isFinite(res?.quantity) ? Math.max(0, before - res.quantity) : 0);
      toast(bought > 0
        ? `Buy order resumed: bought ${bought} × "${name}" right away. Check your trades.`
        : `Buy order for "${name}" resumed. 30-day clock restarted.`, 'ok');
    } finally { pauseInFlight.delete(o.id); }
  };

  // Trade-URL nag (batch 388). A buy order that matches a listing fires
  // PurchaseService.buy, which refuses without a Steam trade URL — the
  // server also rejects buy-order creation itself. Surface the blocker
  // upfront so the buyer fixes Profile before committing to a standing
  // order. Only renders when the viewer actually has no URL set.
  const tradeUrlMissing = me && !(me.tradeUrl && String(me.tradeUrl).trim());
  // Title count must mirror the list shown below, which is filtered by
  // orderStatusFilter (default ACTIVE). Counting raw orders.length would
  // include FILLED/CANCELLED/EXPIRED rows the user can't see — header
  // and list would disagree. Apply the same filter used at render time.
  const visibleOrderCount = orderStatusFilter === 'ALL'
    ? ((orders && orders.length) || 0)
    : ((orders || []).filter(o => (o.status || '').toUpperCase() === orderStatusFilter).length);
  return h(InfoModal, { title: (orders === null || ordersErr) ? 'Buy Orders' : `Buy Orders · ${visibleOrderCount}`, onClose },
    tradeUrlMissing && h('div', {
      style: {
        margin: '0 0 14px', padding: '10px 14px',
        background: 'rgba(250,204,21,0.08)',
        border: '1px solid rgba(250,204,21,0.35)',
        borderRadius: 8, color: '#fde68a',
        fontSize: 13, lineHeight: 1.5,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between',
        gap: 12, flexWrap: 'wrap'
      }
    },
      h('span', null,
        h('strong', null, 'Steam trade URL needed'),
        ' — a buy order auto-purchases on match; sellers can\'t ship without your URL.'),
      h('a', {
        href: '/profile',
        className: 'btn btn-accent',
        style: { padding: '6px 14px', fontSize: 12, textDecoration: 'none' },
        onClick: (e) => { e.stopPropagation(); onClose && onClose(); followInternalLink(e); }
      }, 'Open Profile')
    ),
    h('div', { style: { display: 'flex', gap: 10, marginBottom: 16 } },
      h('button', {
        // Once the form is open this button only closes it, so it steps
        // down to the ghost style every other Cancel uses; as a solid
        // accent button it out-shouted "Place Buy Order" below it.
        className: creating ? 'btn btn-ghost' : 'btn btn-accent',
        style: creating ? { border: '1px solid var(--border)' } : undefined,
        disabled: tradeUrlMissing,
        title: tradeUrlMissing ? 'Set your Steam trade URL in Profile first' : null,
        onClick: () => { setCreating(c => !c); setErr(''); }
      }, creating ? 'Cancel' : '+ Create Buy Order')
    ),
    creating && h('div', { className: 'buyorder-form' },
      // STEP 1 — item picker (skipped if a preselected item is already set)
      !picked && h('div', null,
        h('div', { className: 'wallet-input-label' }, 'Item'),
        h('input', {
          className: 'price-input', style: { width: '100%' }, autoFocus: true,
          'aria-label': 'Search catalogue for buy order target',
          placeholder: 'Search catalogue…',
          value: search,
          onChange: e => setSearch(e.target.value)
        }),
        h('div', { className: 'buyorder-picker' },
          filteredPool.length === 0
            ? h('div', { style: { padding: 12, fontSize: 12, color: poolErr ? 'var(--red)' : 'var(--text-muted)' } },
                poolErr
                  ? "Couldn't load items — check your connection and reopen this form."
                  : 'No matches.')
            : filteredPool.map(it => h('div', {
                key: it.id, className: 'buyorder-picker-row',
                onClick: () => { setPicked(it); setMaxPrice(suggestedMax(it)); },
                role: 'button',
                tabIndex: 0,
                'aria-label': `Pick ${it.name} — ${it.category} · ${it.rarity} · floor ${fmt(it.lowestPrice)}`,
                onKeyDown: (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    setPicked(it);
                    setMaxPrice(suggestedMax(it));
                  }
                }
              },
                h('div', { className: 'db-thumb', style: { width: 36, height: 36 } }, h(ItemImage, { item: it, variant: 'mini' })),
                h('div', { style: { flex: 1, minWidth: 0 } },
                  h('div', { style: { fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' } }, it.name),
                  h('div', { style: { fontSize: 10, color: 'var(--text-muted)' } }, it.category + ' · ' + it.rarity)
                ),
                h('div', { style: { fontSize: 12, fontWeight: 700, color: (parseFloat(it.lowestPrice) > 0 ? 'var(--accent)' : 'var(--text-muted)'), fontFamily: "'Roboto Mono', 'JetBrains Mono', monospace" } },
                  parseFloat(it.lowestPrice) > 0 ? fmt(it.lowestPrice) : '—')
              ))
        )
      ),

      // STEP 2 — price + quantity with the selected item locked in
      picked && h('div', null,
        h('div', { className: 'buyorder-picked' },
          h('div', { className: 'db-thumb', style: { width: 48, height: 48 } }, h(ItemImage, { item: picked, variant: 'mini' })),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h('div', { style: { fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' } }, picked.name),
            h('div', { style: { fontSize: 11, color: 'var(--text-muted)' } }, 'Floor · ', parseFloat(picked.lowestPrice) > 0
              ? h('strong', { style: { color: 'var(--accent)' } }, fmtUsd(picked.lowestPrice))
              : h('strong', { style: { color: 'var(--text-muted)' } }, 'no active listings'))
          ),
          !preselectedItem && h('button', {
            className: 'btn btn-ghost',
            style: { padding: '6px 10px', fontSize: 11, border: '1px solid var(--border)' },
            onClick: () => { setPicked(null); setMaxPrice(''); }
          }, 'Change')
        ),
        h('div', { className: 'wallet-input-label' }, 'Maximum Price per Item (USD)'),
        h('input', { className: 'wallet-amount-input', type: 'text', step: '0.01', min: '0.01',
          inputMode: 'decimal', enterKeyHint: 'done',
          'aria-label': 'Maximum price per item',
          value: maxPrice, onChange: e => setMaxPrice(e.target.value),
          placeholder: picked.lowestPrice ? (parseFloat(picked.lowestPrice) * 0.9).toFixed(2) : '0.00' }),
        h('div', { style: { fontSize: 11, color: 'var(--text-muted)', marginTop: 4 } },
          'When a listing for this item drops to or below your max, it is auto-purchased from your wallet.'),
        // White.market sells orders on not-yet-listed skins as a feature;
        // ours already allow it, so say so where the buyer sees "no
        // active listings" above and might think the order is pointless.
        !(parseFloat(picked.lowestPrice) > 0) && h('div', {
          'data-testid': 'buyorder-unlisted-note',
          style: { fontSize: 11, color: 'var(--text-secondary)', marginTop: 4 }
        }, 'Nobody is selling this yet. Your order waits and fills the moment a Buy Now listing at or under your max appears.'),
        // Projected queue-position chip. Previews where this order
        // would land under the engine's priority (maxPrice DESC,
        // createdAt ASC) so the buyer can tune their max price before
        // committing. Green at #1 (next to fill), amber #2–#3, muted
        // deeper. Silent while the request is in flight or inputs
        // are invalid.
        projectedPos != null && (() => {
          const cls = projectedPos <= 1 ? 'var(--green)'
                   :  projectedPos <= 3 ? '#fbbf24'
                   :                      'var(--text-muted)';
          const tip = projectedPos === 1
            ? 'At this price you would be first in line — the next matching listing fills your order.'
            : `${projectedPos - 1} other buyer${projectedPos - 1 === 1 ? ' is' : 's are'} already bidding at least this much for this item. Raise your max to jump the queue.`;
          return h('div', {
            style: {
              marginTop: 8, padding: '6px 10px', borderRadius: 6, fontSize: 11,
              fontWeight: 700, color: cls,
              background: 'var(--bg-elevated)', border: '1px solid var(--border)',
              display: 'inline-block'
            },
            title: tip
          }, 'At this price · #' + projectedPos + ' in queue');
        })(),
        h('div', { className: 'wallet-input-label' }, 'Quantity'),
        // max:100 mirrors the backend @Max(100) on quantity so the
        // native number-spinner clamps and the field hints the ceiling.
        h('input', { className: 'wallet-amount-input', type: 'number', min: '1', max: '100', step: '1',
          inputMode: 'numeric', enterKeyHint: 'done',
          'aria-label': 'Quantity to buy (1–100)',
          title: 'How many of this item to auto-buy — up to 100 per order.',
          value: qty, onChange: e => setQty(e.target.value) }),
        // Wallet-balance check (batch 417). When the user types a
        // maxPrice × qty that exceeds their current wallet balance,
        // surface an amber warning — the match engine silently skips
        // orders whose buyer can't cover, so without this the buyer
        // wouldn't know their order is dead-weight until it never
        // fills. Hidden when wallet or price is unavailable.
        (() => {
          if (!wallet) return null;
          const max = parseMoneyInput(maxPrice);
          const q   = parseInt(qty, 10);
          if (!(max > 0) || !(q > 0)) return null;
          const need = max * q;
          const bal  = parseFloat(wallet.balance) || 0;
          if (bal >= need) return null;
          return h('div', {
            style: {
              marginTop: 8, padding: '8px 12px', borderRadius: 6,
              fontSize: 11, lineHeight: 1.5,
              color: 'var(--red)',
              background: 'var(--red-dim)',
              border: '1px solid rgba(248,113,113,0.35)'
            },
            title: 'The buy-order match engine skips orders whose buyer can\'t cover the max × qty at match time.'
          },
            h('strong', null, 'Wallet short · '),
            `This order could charge up to ${fmt(need)} (${fmt(max)} × ${q}), but your wallet has ${fmt(bal)}. `,
            h('a', {
              href: '/wallet',
              style: { color: 'var(--accent)', fontWeight: 700, textDecoration: 'underline' },
              onClick: (e) => { e.stopPropagation(); onClose && onClose(); }
            }, `Deposit ${fmt(need - bal)} →`)
          );
        })(),
        err && h('div', { className: 'wallet-error' }, err),
        h('button', { className: 'btn btn-accent wallet-submit', disabled: busy, onClick: submit },
          busy ? 'Creating…' : 'Place Buy Order')
      )
    ),

    ordersErr
      /* Audit fix — fetchBuyOrdersWithTotal() rejected. Without this
         branch `orders` stayed null and the skeleton below shimmered
         forever. Surface a real error with a Retry that re-runs load(). */
      ? h('div', { className: 'empty-inline', style: { padding: '32px 16px' }, role: 'alert' },
          h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'error_outline', size: 26 })),
          h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
            "Couldn't load buy orders"),
          h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 360, margin: '0 auto 16px' } },
            'Your buy orders failed to load. Check your connection and try again.'),
          // The error goes away once the orders load; move on past it.
          h('button', { className: 'btn btn-accent', onClick: (e) => { focusPastOnUnmount(e.currentTarget); load(); } }, 'Retry')
        )
      : orders === null
      /* Boss QA cycle 11 micro-polish — was a centered .spinner pulse,
         leaving the modal as a single dot for the entire wait. Replaced
         with a 4-row .buyorder-row shimmer skeleton that mirrors the
         post-load row layout (title, sub, cap+status, cancel button) so
         the modal stays composed during the round-trip. */
      ? h('div', { className: 'buyorder-list', 'aria-label': 'Loading buy orders', role: 'status' },
          Array.from({ length: 4 }).map((_, i) => h('div', { key: 'skl-' + i, className: 'buyorder-row' },
            h('div', { style: { flex: 1, minWidth: 0 } },
              h('div', { className: 'skeleton-line', style: { width: '55%', height: 14, marginBottom: 6 } }),
              h('div', { className: 'skeleton-line', style: { width: '40%', height: 11 } })
            ),
            h('div', { style: { textAlign: 'right', marginRight: 14 } },
              h('div', { className: 'skeleton-line', style: { width: 70, height: 14, marginBottom: 6, marginLeft: 'auto' } }),
              h('div', { className: 'skeleton-line', style: { width: 50, height: 11, marginLeft: 'auto' } })
            ),
            h('div', { className: 'skeleton-line', style: { width: 70, height: 30, borderRadius: 6 } })
          ))
        )
      : orders.length === 0
        ? h('div', { className: 'empty-inline' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'bolt', size: 26 })),
            h('div', { style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
              'No buy orders yet'),
            h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 400, margin: '0 auto 16px' } },
              'Set a standing "pay up to $X for this item" order and the matching engine auto-buys the next listing that drops to your max. Great for items you keep missing the drop on, and it works on items nobody is selling yet.'),
            // Batch 901 — inline CTA. Previous copy instructed users to
            // click an item and use "+ Create Buy Order" — buried in
            // the item-detail modal. Now the Buy Orders modal itself
            // drives the flow via the existing search-picker path
            // (`creating === true` opens the autocomplete).
            h('div', { style: { display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' } },
              h('button', {
                className: 'btn btn-accent',
                style: { padding: '8px 18px', fontSize: 13 },
                onClick: () => setCreating(true)
              }, '+ Create your first buy order'),
              h('a', {
                className: 'btn btn-ghost',
                style: { border: '1px solid var(--border)', padding: '8px 18px', fontSize: 13, textDecoration: 'none' },
                href: '/'
              }, 'Browse items →')
            ))
        : h('div', null,
          // Batch 1019 — overflow banner when the server's 300-row
          // buy-order cap (BUY_ORDER_LIST_CAP, batch 1009) trims the
          // payload. Silent for ordinary users (ordersTotal ==
          // orders.length); only surfaces for power-buyers with 300+
          // historical orders so they know older rows still exist
          // server-side (queryable via CSV export).
          ordersTotal != null && orders.length > 0 && ordersTotal > orders.length && h('div', {
            style: {
              margin: '0 0 12px', padding: '10px 14px', fontSize: 12,
              background: 'rgba(30,165,255,0.08)',
              border: '1px solid var(--accent-border)',
              borderRadius: 8, color: 'var(--text-secondary)',
              display: 'flex', alignItems: 'center', gap: 10
            },
            title: 'Server caps the list at 300 rows. Older orders stay on file — use ⇣ CSV for the full history.'
          },
            h('span', null,
              'Showing most recent ',
              h('strong', { style: { color: 'var(--text-primary)' } }, orders.length),
              ' of ',
              h('strong', { style: { color: 'var(--accent)' } }, ordersTotal),
              ' buy orders.')
          ),
          // Status filter chips — only shown when there's something
          // other than pure ACTIVE to look at. Fresh users with only
          // live orders never see the chips, keeping the UX clean.
          orders.length > 0 && orders.some(o => o.status !== 'ACTIVE') && h('div', { role: 'group', 'aria-label': 'Order status',
            style: { display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 12 }
          },
            ['ACTIVE','PAUSED','FILLED','CANCELLED','EXPIRED','ALL'].map(opt => {
              const count = opt === 'ALL'
                ? orders.length
                : orders.filter(o => (o.status || '').toUpperCase() === opt).length;
              return h('button', {
                key: opt,
                className: `wallet-tx-filter-chip ${orderStatusFilter === opt ? 'active' : ''}`,
                'aria-pressed': orderStatusFilter === opt,
                onClick: () => setOrderStatusFilter(opt),
                disabled: count === 0 && opt !== 'ALL'
              }, `${opt === 'ALL' ? 'All' : opt.charAt(0) + opt.slice(1).toLowerCase()} · ${count}`);
            })
          ),
          (() => {
            const filtered = orderStatusFilter === 'ALL'
              ? orders
              : orders.filter(o => (o.status || '').toUpperCase() === orderStatusFilter);
            if (filtered.length === 0) {
              return h('div', { className: 'empty-inline' },
                h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'filter_list', size: 26 })),
                h('div', { style: { fontSize: 14, color: 'var(--text-secondary)', marginBottom: 10 } },
                  `No ${orderStatusFilter.toLowerCase()} orders`),
                h('button', {
                  className: 'btn btn-accent',
                  onClick: () => setOrderStatusFilter('ALL')
                }, 'Show all orders')
              );
            }
            return h('div', { className: 'buyorder-list' },
              filtered.map(o => h('div', { key: o.id, className: `buyorder-row ${(o.status || '').toLowerCase()}` },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { className: 'buyorder-title' },
                  o.itemName || ('Any ' + (o.category || 'item'))
                ),
                h('div', { className: 'buyorder-sub' },
                  'Created ', timeAgo(o.createdAt).replace(/^Just now$/, 'just now'),
                  ' · Qty ', h('strong', null, o.quantity), ' / ', o.originalQuantity
                )
              ),
              h('div', { style: { textAlign: 'right', marginRight: 14 } },
                h('div', { className: 'buyorder-cap' }, '≤ ' + fmt(o.maxPrice)),
                h('div', { className: `buyorder-status ${o.status}` },
                  o.status === 'ACTIVE'    ? 'Active'
                  : o.status === 'PAUSED'    ? 'Paused'
                  : o.status === 'FILLED'    ? 'Filled'
                  : o.status === 'CANCELLED' ? 'Cancelled'
                  : o.status === 'EXPIRED'   ? 'Expired'
                  // Title-case any unknown status rather than leaking
                  // the raw all-caps token next to its title-cased
                  // siblings — EXPIRED was the visible offender (it has
                  // its own .buyorder-status.EXPIRED CSS + filter chip).
                  : ((o.status || '').charAt(0) + (o.status || '').slice(1).toLowerCase()))
              ),
              (o.status === 'ACTIVE' || o.status === 'PAUSED') && h('button', {
                className: 'btn btn-ghost',
                style: { border: '1px solid var(--border)', padding: '7px 14px', fontSize: 12, marginRight: 6 },
                onClick: () => togglePause(o),
                // Every row's buttons otherwise read the same to a screen reader.
                'aria-label': `${o.status === 'PAUSED' ? 'Resume' : 'Pause'} buy order for ${o.itemName || 'item'}`,
                title: o.status === 'PAUSED'
                  ? 'Turn this order back on. It can buy right away if a listing is already at or under your max.'
                  : 'Stop this order from buying without deleting it. Resume it any time.'
              }, o.status === 'PAUSED' ? 'Resume' : 'Pause'),
              (o.status === 'ACTIVE' || o.status === 'PAUSED') && h('button', {
                className: 'btn btn-ghost',
                style: { border: '1px solid rgba(248,113,113,0.3)', color: 'var(--red)', padding: '7px 14px', fontSize: 12 },
                'aria-label': `Cancel buy order for ${o.itemName || 'item'}`,
                onClick: () => cancel(o.id)
              }, 'Cancel')
            )));
          })()
        )
  );
}

// Trade-Up Calculator intentionally removed — s&box has no trade-up contract
// mechanic. See memory/sbox_vs_csfloat.md for the full list of CS-only
// features we don't port over.

// ── Loadout Lab ─────────────────────────────────────────────────
// /loadout and /loadout/:id mount separate instances, so the list tab a
// loadout was opened from, and the card to refocus on Back, live here.
let loadoutListTab = null;
let loadoutReturn = null;
// A loadout just made from + Create: the page opens on it anew, so focus its
// first + Add once it shows instead of leaving focus on <body>.
let loadoutCreatedFocus = null;
// The Discover search, so leaving a loadout opened at /loadout/:id gets it back.
let loadoutListQ = '';
// A name of only zero-width or filler characters (the "invisible name"
// trick) shows as nothing and the server refuses it as blank.
const looksBlank = (name) => !String(name || '').replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim();
// A Discover card's owner: a blank (U+3164-only) Steam name read "by ㅤ"; say anon, as the loadout page does.
const cardOwner = (name) => (name && looksBlank(name) ? 'anon' : name);
// The Discover query: those characters dropped too, so a name pasted with a
// trailing U+200B still finds its loadout and an invisible-only search is none.
const loadoutQuery = (s) => String(s || '').replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim().replace(/\s+/g, ' ');
// The name a rename saves: the server drops bidi controls, collapses spaces
// and trims zero-width characters off the ends, so "Kit" + U+200B is "Kit".
const savedLoadoutName = (s) => String(s || '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ')
  .replace(/^[\s\p{Z}\u200B-\u200D\u2060\uFEFF]+|[\s\p{Z}\u200B-\u200D\u2060\uFEFF]+$/gu, '');
const loadoutsDiscoverPath = () => paths.loadouts() + (loadoutListQ ? '?q=' + encodeURIComponent(loadoutListQ) : '');
export function LoadoutLabModal({ onClose, me, loadoutId, meLoaded = true }) {
  // A shared /loadout/:id opens straight on its view (spinner until it
  // loads) instead of flashing the Discover list first.
  // /loadout?view=mine|favorites&q=… (kept in step below) so a reload stays put.
  const [urlState] = useState(() => {
    try {
      if (loadoutId || !/^\/loadout\/?$/.test(window.location.pathname)) return {};
      const u = new URLSearchParams(window.location.search), v = u.get('view');
      return { view: v === 'mine' || v === 'favorites' ? v : null, q: (u.get('q') || '').slice(0, 100) };
    } catch (_) { return {}; }
  });
  const [tab, setTab]         = useState(() => loadoutId ? 'view' : urlState.view
    || (loadoutReturn && (me || loadoutReturn.tab === 'discover') ? loadoutReturn.tab : 'discover')); // discover | mine | view
  useEffect(() => { if (tab !== 'view') loadoutListTab = tab; }, [tab]);
  const [list, setList]       = useState(null);
  // Audit fix — `load()` did `setList(null)` then awaited
  // fetchPublicLoadouts/fetchMyLoadouts with no catch, so a rejected
  // fetch left `list` at `null` and the spinner spun forever. `listErr`
  // flips on a throw so the list region shows an error + Retry.
  // `poolErr` does the same for the slot-picker item pool whose
  // .then() had no .catch().
  const [listErr, setListErr] = useState(false);
  const [poolErr, setPoolErr] = useState(false);
  // The picker says "Loading items…", not "No items match.", until the pool answers.
  const [poolLoaded, setPoolLoaded] = useState(false);
  // Image URLs that failed to load: their slot or card tile shows the item's
  // emoji instead of an empty box.
  const [brokenImgs, setBrokenImgs] = useState(() => new Set());
  const markBrokenImg = (url) => setBrokenImgs(prev => (prev.has(url) ? prev : new Set(prev).add(url)));
  // Batch 973 — debounced search. `searchInput` tracks the visible
  // field; a 300ms setTimeout copies it to `search`, which is the
  // only value that actually triggers the /api/loadouts/discover fetch.
  // Same pattern as the marketplace grid (app.js ~2507) and the
  // Database modal (batch 972). Prevents a 10-char query from firing
  // 10 round-trips — each one does a LIKE '%q%' against the loadouts
  // table + burns a READ-budget rate-limit token.
  const [searchInput, setSearchInput] = useState(urlState.q || '');
  const [search, setSearch]   = useState(urlState.q || '');
  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput), 300);
    return () => clearTimeout(t);
  }, [searchInput]);
  // Signed out: My Loadouts and Favorites are not tabs (a ?view= from a reload after sign-out).
  useEffect(() => { if (meLoaded && !me && (tab === 'mine' || tab === 'favorites')) setTab('discover'); }, [meLoaded, me, tab]);
  useEffect(() => {
    try {
      if (tab === 'view' || !/^\/loadout\/?$/.test(window.location.pathname)) return;
      const params = new URLSearchParams(window.location.search);
      if (tab === 'discover') params.delete('view'); else params.set('view', tab);
      // The search box is on Discover only.
      const q = tab === 'discover' ? loadoutQuery(search) : '';
      if (tab === 'discover') loadoutListQ = q;
      if (q) params.set('q', q); else params.delete('q');
      const qs = params.toString();
      window.history.replaceState(window.history.state, '', window.location.pathname + (qs ? '?' + qs : ''));
    } catch (_) { /* history unavailable */ }
  }, [tab, search]);
  // A link to /loadout (the nav Loadout Lab link) while Discover is searched
  // keeps the page mounted: follow the new ?q= instead of the old search.
  useEffect(() => {
    const onPop = () => {
      if (!/^\/loadout\/?$/.test(window.location.pathname)) return;
      let next = '';
      try { next = (new URLSearchParams(window.location.search).get('q') || '').slice(0, 100); } catch (_) {}
      setSearchInput(cur => (cur.trim() === next.trim() ? cur : next));
      setSearch(cur => (cur.trim() === next.trim() ? cur : next));
      // Follow its ?view= too: the nav link from My Loadouts left that tab under a bare /loadout.
      let view = null;
      try { view = new URLSearchParams(window.location.search).get('view'); } catch (_) {}
      setTab(cur => (cur === 'view' ? cur : view === 'mine' || view === 'favorites' ? view : 'discover'));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const discoverSearchRef = useRef(null);
  // The empty-state "Browse" buttons go away with the tab they sit on; move
  // focus to the Discover tab they switch to instead of dropping it.
  const focusDiscoverTab = () => {
    setTab('discover');
    document.querySelector('.loadout-tabs [role="tab"]')?.focus();
  };
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  // `null` = not loaded yet (spinner), `{ __notFound }` = real 404 so
  // we can surface a friendly empty-state instead of spinning forever.
  const [viewing, setViewing] = useState(null);
  // A save answers for the loadout it was made on: after Back / Forward to
  // another one, its reply must not paint that loadout's name, slots,
  // favorite or visibility over the one on screen now.
  const viewingIdRef = useRef(null);
  viewingIdRef.current = viewing && viewing.loadout ? viewing.loadout.id : null;
  // A create, clone or delete that answers after the user left this page (or
  // opened another loadout) must not navigate them away from where they are now.
  const labMountedRef = useRef(true);
  useEffect(() => { labMountedRef.current = true; return () => { labMountedRef.current = false; }; }, []);
  // Left the page meanwhile: nothing is on screen to update, and a slot or
  // Generate toast would land over the market or an item page.
  const stillViewing = (id) => labMountedRef.current && viewingIdRef.current != null && String(viewingIdRef.current) === String(id);
  // Slot picks, locks and Generate each re-read the loadout; only the newest
  // read may land, or a slow earlier one blanked a slot saved after it.
  const reloadSeqRef = useRef(0);
  const [allItems, setAllItems] = useState([]);
  const [budget, setBudget]   = useState('');
  // Batch 833 — inline rename state. Replaces the window.prompt on the
  // loadout view's ✎ Rename button with an in-page input + Save/Cancel.
  const [renaming, setRenaming]         = useState(false);
  const [renameDraft, setRenameDraft]   = useState('');
  // Batch 852 — inline admin-takedown reason drawer. `null` = closed;
  // string = open with that draft text. Replaces a `window.prompt`.
  const [adminRemoveDraft, setAdminRemoveDraft] = useState(null);
  const [adminRemoveBusy, setAdminRemoveBusy]   = useState(false);
  const [renameBusy, setRenameBusy]     = useState(false);
  // The box's text now: text typed while a rename saved is newer than what
  // was sent, and closing the box on success threw it away.
  const renameDraftRef = useRef('');
  renameDraftRef.current = renameDraft;
  const renameTypedSince = (sent) => (renameDraftRef.current || '').replace(/\s+/g, ' ').trim() !== sent;
  // Shared by the rename button and Enter: the busy state lags a
  // re-render, so a quick second press sent the rename twice.
  const renameBusyRef = useRef(false);
  // The rename and create boxes unmount on close (Escape, Cancel, Save),
  // which dropped keyboard focus to <body>; hand it back to the button
  // that opened them.
  const renameBtnRef = useRef(null);
  const renameInputRef = useRef(null);
  const createBtnRef = useRef(null);
  // The empty state's Create button can open the name box too: closing it
  // goes back there, not up to the toolbar's + Create.
  const createOpenerRef = useRef(null);
  const newNameRef = useRef(null);
  const wasRenamingRef = useRef(false);
  const wasCreatingRef = useRef(false);
  useEffect(() => {
    if (wasRenamingRef.current && !renaming) {
      renameBtnRef.current?.focus();
      try { sessionStorage.removeItem('sb_loadout_rename_unsent'); } catch (_) {}
    }
    wasRenamingRef.current = renaming;
  }, [renaming]);
  // Back / Forward to another loadout keeps this page mounted: the rename
  // box opened on the last one showed its name here, and Save renamed this one.
  const renameForIdRef = useRef(loadoutId);
  useEffect(() => {
    if (renameForIdRef.current === loadoutId) return;
    renameForIdRef.current = loadoutId;
    wasRenamingRef.current = false;
    setRenaming(false); setRenameDraft('');
  }, [loadoutId]);
  // A rename sent on an expired session reopens here after signing back in.
  const keepRenameIfExpired = (res) => {
    if (res && res.code === 'SESSION_EXPIRED') {
      try { sessionStorage.setItem('sb_loadout_rename_unsent', JSON.stringify({ id: viewing?.loadout?.id, name: renameDraft })); } catch (_) {}
    }
  };
  useEffect(() => {
    const l = viewing && viewing.loadout;
    if (!l || !me || l.ownerUserId !== me.id) return;
    let kept = null;
    try { kept = JSON.parse(sessionStorage.getItem('sb_loadout_rename_unsent') || 'null'); } catch (_) {}
    if (kept && kept.id === l.id) { setRenameDraft(kept.name || ''); setRenaming(true); }
  }, [viewing?.loadout?.id, me?.id]);
  useEffect(() => {
    if (wasCreatingRef.current && !creating) {
      const opener = createOpenerRef.current;
      createOpenerRef.current = null;
      (opener && opener.isConnected ? opener : createBtnRef.current)?.focus();
      try { sessionStorage.removeItem('sb_loadout_create_unsent'); } catch (_) {}
    }
    wasCreatingRef.current = creating;
  }, [creating]);
  // A new loadout's name sent on an expired session reopens after signing back in.
  useEffect(() => {
    if (!me) return;
    let kept = null;
    try { kept = JSON.parse(sessionStorage.getItem('sb_loadout_create_unsent') || 'null'); } catch (_) {}
    if (kept && kept.name) { setNewName(kept.name); setCreating(true); }
  }, [me?.id]);

  // Deep-link: /loadout/:id lands here with `loadoutId` set. Jump
  // straight to the view tab with the right row loaded instead of
  // dumping the user on discover. Ignored when id is missing.
  // B1 Boss-QA — when the requested id doesn't exist, fall through
  // to the lowest available public loadout instead of a dead-end
  // "not found" panel. Boss test path /loadout/1 always renders
  // SOMETHING valuable now, even on an installation where ids 1
  // and 2 were taken by deleted user loadouts.
  const [deepRetry, setDeepRetry] = useState(0);
  // Back / Forward (or Clone) to another loadout keeps this page mounted:
  // drop the last one so its name, favorites and buttons don't stand in
  // for the new id while it loads. A sign-in re-read of the same id keeps it.
  const viewingForIdRef = useRef(loadoutId);
  // Who the open loadout was read for (null = a guest).
  const viewingForMeRef = useRef(me?.id ?? null);
  useEffect(() => {
    if (!loadoutId) return;
    if (String(viewingForIdRef.current) !== String(loadoutId)) setViewing(null);
    // Another viewer (a sign-out or sign-in, in another tab too): the last
    // one's Favorited is not theirs while their own read is out.
    else if (viewingForMeRef.current !== (me?.id ?? null)) setViewing(v => (v && v.favorited ? { ...v, favorited: false } : v));
    viewingForIdRef.current = loadoutId;
    viewingForMeRef.current = me?.id ?? null;
    let alive = true;
    (async () => {
     // Audit fix — the first fetchLoadout() below was un-caught: a
     // network reject escaped this IIFE and left `viewing` at null,
     // spinning forever. Wrap the whole body so any throw falls
     // through to the __notFound sentinel, which renders a friendly
     // panel with a "Browse public loadouts" escape.
     try {
      const data = await fetchLoadout(loadoutId, { strict: true });
      if (!alive) return;
      if (data) {
        // Backend now serves a server-side fallback for missing/private
        // ids: the response carries `redirectedFrom: <originalId>` plus
        // the resolved fallback loadout. Normalise to the same
        // `__redirectedFrom` flag the JS-side recovery uses (line ~810)
        // so the "Loadout #N doesn't exist" banner renders. Without
        // this, the user lands on a different loadout silently — the
        // URL still says /loadout/9999999 but the page shows id=3 with
        // no explanation. Presence of `redirectedFrom` in the payload
        // is itself the signal that a redirect happened (the API only
        // sets it on the fallback path).
        const apiRedirected = data.redirectedFrom != null
          ? Number(data.redirectedFrom)
          : null;
        setViewing(apiRedirected != null
          ? { ...data, __redirectedFrom: apiRedirected }
          : data);
        setTab('view');
        return;
      }
      // Try a recovery fallback to the lowest-id public loadout so
      // the page renders something useful instead of bouncing the
      // user out to Discover.
      try {
        const pub = await fetchPublicLoadouts('');
        const fallback = Array.isArray(pub) && pub.length > 0
          ? pub.slice().sort((a, b) => (a.id || 0) - (b.id || 0))[0]
          : null;
        if (!alive) return;
        if (fallback?.id) {
          const fresh = await fetchLoadout(fallback.id);
          if (!alive) return;
          if (fresh) {
            setViewing({ ...fresh, __redirectedFrom: String(loadoutId) });
            setTab('view');
            return;
          }
        }
      } catch (_) {}
      setViewing({ __notFound: true });
      setTab('view');
     } catch (_) {
      // The first fetchLoadout throws only when the load failed (a real
      // 404 returns null), so say that rather than "doesn't exist".
      if (alive) { setViewing({ __error: true }); setTab('view'); }
     }
    })();
    return () => { alive = false; };
    // A sign-in or sign-out without a reload re-reads it: Favorited and a
    // private loadout belong to whoever is viewing.
  }, [loadoutId, deepRetry, me?.id]);
  // Retry swaps the error panel for a spinner, which dropped focus to <body>:
  // once the loadout answers, focus its Back button (or the new Retry or
  // Browse button if it failed again or is gone).
  const deepRetryFocusRef = useRef(false);
  useEffect(() => {
    if (!viewing || !deepRetryFocusRef.current) return;
    deepRetryFocusRef.current = false;
    document.querySelector('.loadout-action-row button, [data-loadout-retry], .empty-inline button')?.focus();
  }, [viewing]);
  // Back from a slot's item: the page is a short spinner until the loadout
  // answers, so the router's scroll fell short and the grid then pushed the
  // slot off the top of the screen. Put it back once the loadout shows, with
  // focus on the item link that was followed.
  const slotBackRef = useRef((() => {
    try { const b = window.history.state && window.history.state.loadoutSlotBack; return b && Number.isFinite(b.top) ? b : null; }
    catch (_) { return null; }
  })());
  useEffect(() => {
    const back = slotBackRef.current;
    if (!back || !viewing || !viewing.loadout || viewing.__redirectedFrom != null) return;
    slotBackRef.current = null;
    // Used up, as the list's card place is: a reload, or Back here from the
    // list later, jumped down to that slot again and focused its item.
    try { const { loadoutSlotBack, ...rest } = window.history.state || {}; window.history.replaceState(rest, '', window.location.href); } catch (_) {}
    requestAnimationFrame(() => {
      const layout = document.querySelector('.layout');
      const panel = document.querySelector('.loadout-grid')?.closest('.modal-backdrop');
      if (layout) layout.scrollTop = back.top;
      if (panel) panel.scrollTop = back.top;
      window.scrollTo({ top: back.top, behavior: 'instant' });
      document.getElementById('loadout-slot-' + back.slot)?.parentElement?.querySelector('.loadout-slot-name a')?.focus({ preventScroll: true });
    });
  }, [viewing]);
  // Name the browser tab after the open loadout, like item and stall pages
  // do. The route-level title is a generic "Loadout · SkinBox", which
  // replaced the loadout's name the server put in the page title.
  // `== null`: /loadout/0 redirects too, and 0 is falsy.
  const viewingName = tab === 'view' && viewing && viewing.__redirectedFrom == null ? viewing.loadout?.name : null;
  // Re-read in place (it went private or was deleted, or the re-read failed):
  // the tab still named the loadout that is no longer on screen.
  const viewTitle = tab !== 'view' || !viewing ? null
    : viewing.__error ? `Couldn't load loadout · ${BRAND.name}`
    : viewingName ? `${viewingName} · ${BRAND.name} Loadout`
    : viewing.__redirectedFrom != null ? `Loadout · ${BRAND.name}` : null;
  useEffect(() => {
    if (!viewTitle) return;
    const currentPrefix = (document.title.match(/^(\([^)]+\)\s+)/) || [, ''])[1];
    document.title = currentPrefix + viewTitle;
  }, [viewTitle]);

  // Race-condition guard — rapid tab switches (discover → mine →
  // favorites) used to fire overlapping requests with no ordering; a
  // slow `mine` response could overwrite a fresh `favorites` payload
  // because both completions called setList directly. Bump a request
  // id so only the most-recent in-flight load commits its result.
  const listReqId = useRef(0);
  // The selection already on the page when a card was pressed (see the card's onClick).
  const cardSelRef = useRef('');
  const load = useCallback(async () => {
    const reqId = ++listReqId.current;
    setList(null);
    setListErr(false);
    try {
      let next = null;
      // Trimmed, as the URL's ?q= is: the server matched "Plague " literally and found nothing.
      if (tab === 'discover') next = await fetchPublicLoadouts(loadoutQuery(search));
      else if (tab === 'mine' && me) next = await fetchMyLoadouts();
      else if (tab === 'favorites' && me) {
        const { fetchFavoriteLoadouts } = await import('./api.js');
        next = await fetchFavoriteLoadouts();
      }
      if (reqId === listReqId.current && next !== null) setList(next);
    } catch (_) {
      // Network / 5xx — flag so the list region swaps the infinite
      // spinner for an error panel whose Retry re-runs this load().
      if (reqId === listReqId.current) setListErr(true);
    }
  }, [tab, search, me]);
  useEffect(() => { load(); }, [load]);
  // A Retry that fails again: focus the new Retry, not the tab bar its
  // spinner handed focus to, so Enter tries once more. Keyed to the read the
  // Retry started: a tab switch or search since keeps focus where it went.
  const listRetryRef = useRef(null);
  const listRetryReqRef = useRef(0);
  useEffect(() => {
    if (!listRetryReqRef.current || (list === null && !listErr)) return;
    const mine = listRetryReqRef.current === listReqId.current;
    listRetryReqRef.current = 0;
    if (!mine || !listErr) return;
    const a = document.activeElement;
    if (!a || a === document.body || (a.matches && a.matches('.loadout-tabs [role="tab"][aria-selected="true"]'))) listRetryRef.current?.focus();
  }, [list, listErr]);
  // A create that answers after Cancel re-reads the tab on screen now, not
  // the one it was pressed on (My Loadouts listed Discover's loadouts).
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (loadoutCreatedFocus == null || !viewing) return;
    const id = loadoutCreatedFocus;
    loadoutCreatedFocus = null;
    if (!viewing.loadout || String(viewing.loadout.id) !== id) return;
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    (document.querySelector('.loadout-add-btn') || document.querySelector('.loadout-action-row button'))?.focus();
  }, [viewing]);
  // Back from a loadout: focus its card once the list has loaded (or the
  // selected tab when the card is gone), not <body>.
  useEffect(() => {
    if (!loadoutReturn || tab === 'view' || (list === null && !listErr)) return;
    const id = loadoutReturn.id;
    loadoutReturn = null;
    (document.querySelector(`.loadout-card-name a[href="/loadout/${id}"]`)
      || document.querySelector('.loadout-tabs [role="tab"][aria-selected="true"]'))?.focus();
  }, [list, listErr, tab]);
  // Browser Back from a loadout opened off this list: the list is a spinner
  // while it re-reads, so the router's scroll fell short and focus was left on
  // <body>. The card's place is kept in this history entry; put it back and
  // focus the card once the list shows.
  const cardBackRef = useRef((() => {
    try { const b = !loadoutId && window.history.state && window.history.state.loadoutCardBack; return b && Number.isFinite(b.top) ? b : null; }
    catch (_) { return null; }
  })());
  useEffect(() => {
    const back = cardBackRef.current;
    if (!back || tab === 'view' || list === null) return;
    cardBackRef.current = null;
    try { const { loadoutCardBack, ...rest } = window.history.state || {}; window.history.replaceState(rest, '', window.location.href); } catch (_) {}
    requestAnimationFrame(() => {
      const layout = document.querySelector('.layout');
      const panel = document.getElementById('loadout-results')?.closest('.modal-backdrop');
      if (layout) layout.scrollTop = back.top;
      if (panel) panel.scrollTop = back.top;
      window.scrollTo({ top: back.top, behavior: 'instant' });
      document.querySelector(`.loadout-card-name a[href="/loadout/${back.id}"]`)?.focus({ preventScroll: true });
    });
  }, [list, tab]);

  // Cache item pool for slot picker
  useEffect(() => {
    // Cleanup guard — if the loadout modal unmounts before the listings
    // fetch resolves (user closes the modal mid-load), calling
    // setAllItems / setPoolErr on the unmounted component logs a React
    // warning and wastes a render. Alive flag short-circuits both.
    let alive = true;
    // The whole catalogue, like the buy-order picker. It used to be one
    // page of live listings in price order, so only the ~40 cheapest items
    // ever showed and a search for a pricier hat said "No items match."
    fetchDatabase({ limit: 500, sort: 'most_traded' }).then(res => {
      if (!alive) return;
      if (!res || res.error) { setPoolErr(true); return; }
      setAllItems((res.items || []).filter(it => it && it.id != null && it.name));
      setPoolLoaded(true);
    }).catch(() => {
      // Audit fix — without a .catch() a rejected listings fetch left
      // the slot picker's item pool permanently empty with no feedback.
      // Flag it so SlotPicker shows a "couldn't load items" hint.
      if (alive) setPoolErr(true);
    });
    return () => { alive = false; };
  }, []);

  const openLoadout = async (id) => {
    // strict: fetchLoadout returns null on a 404 and throws on any other
    // failure, which is not "not found", so stay put and say so.
    let data;
    try {
      data = await fetchLoadout(id, { strict: true });
    } catch (_) {
      toast("Couldn't load that loadout. Try again.", 'err');
      return;
    }
    setViewing(data || { __notFound: true });
    setTab('view');
  };
  // A card opens its own /loadout/:id URL so Back returns to the list;
  // navigate() is a no-op on the current path, so reopen in place then.
  const goLoadout = (id) => (String(loadoutId) === String(id) ? openLoadout(id) : navigate(paths.loadout(id)));
  // A card keeps its place in the list's history entry for Back.
  const openCard = (id) => {
    try {
      const layout = document.querySelector('.layout');
      const panel = document.getElementById('loadout-results')?.closest('.modal-backdrop');
      const top = Math.max(layout ? layout.scrollTop : 0, panel ? panel.scrollTop : 0, window.scrollY || 0);
      window.history.replaceState({ ...(window.history.state || {}), loadoutCardBack: { id, top } }, '', window.location.href);
    } catch (_) {}
    goLoadout(id);
  };
  // A Favorite or Clone refused as not found: its owner made it private (or
  // deleted it) since it loaded. Say so, and read it again so the page shows
  // what a reload would instead of still offering it.
  const goneWrite = (id, res) => {
    if (!res || res.code !== 'NOT_FOUND') return res;
    if (stillViewing(id) && loadoutId != null && String(loadoutId) === String(id)) setDeepRetry(n => n + 1);
    return { error: 'It is private now or was deleted.' };
  };

  // A double click used to create two loadouts with the same name.
  const createBusyRef = useRef(false);
  // Bumped when the name box closes or opens: a create that answers after
  // Cancel must not close or empty a name typed since, or open the loadout.
  const createSeqRef = useRef(0);
  useEffect(() => { createSeqRef.current++; }, [creating]);
  const handleCreate = async () => {
    if (looksBlank(newName) || createBusyRef.current) return;
    const trimmed = newName.trim();
    const seq = createSeqRef.current;
    createBusyRef.current = true;
    let created;
    try { created = await createLoadout({ name: trimmed, visibility: 'PUBLIC' }); }
    finally { createBusyRef.current = false; }
    // Pre-fix: error check only matched `error`, not `code` — backend
    // returns INVALID_PARAMETER / RATE_LIMITED via `code` so a rate-
    // limited create looked silent. Aligned with handleLockSlot pattern.
    if (created && (created.error || created.code)) {
      if (created.code === 'SESSION_EXPIRED') { try { sessionStorage.setItem('sb_loadout_create_unsent', JSON.stringify({ name: newName })); } catch (_) {} }
      toast(failedWrite(`create loadout "${savedLoadoutName(trimmed)}"`, created), 'err');
      return;
    }
    if (seq === createSeqRef.current) {
      setNewName('');
      setCreating(false);
      // openCard: browser Back to this list focuses the new loadout's card.
      if (created && created.id && labMountedRef.current) { loadoutCreatedFocus = String(created.id); openCard(created.id); }
    }
    // Cancelled meanwhile: the loadout was still made, so the list shows it.
    else if (labMountedRef.current) loadRef.current();
    // Pre-fix: success path was silent — the modal switched to the new
    // loadout view but a screen-reader user got no announcement, and
    // even sighted users seeing a slot grid full of "Empty slot" rows
    // couldn't tell at a glance whether their loadout was actually
    // saved. Mirror handleDelete's named-success toast at line 952.
    // The name as saved: the server drops tags and bidi controls the box kept.
    const savedName = (created && typeof created.name === 'string' && created.name.trim()) ? created.name : savedLoadoutName(trimmed);
    toast(`Created loadout "${savedName}". Generate items or add them slot by slot to fill it.`, 'ok');
  };

  const handleSlot = async (slot, itemId) => {
    if (!viewing) return;
    const id = viewing.loadout.id;
    const lname = viewing.loadout.name || 'this loadout';
    const res = await setLoadoutSlot(id, slot, itemId);
    // Pre-fix: error check only matched `res.error`, missing the
    // `code`-shaped errors (INVALID_PARAMETER, RATE_LIMITED, FORBIDDEN
    // when the user isn't the owner of the loadout). A rate-limited
    // pin-slot click looked silent — slot didn't update, no toast, no
    // hint why. Same fix-pattern handleCreate (line 890) and
    // handleLockSlot (line 916) already use.
    // false: the slot picker stays open with its search for another try.
    if (res && (res.error || res.code)) {
      // Deleted in another tab: say so and show what a reload would, as Favorite does.
      toast(failedWrite(`${itemId == null ? 'clear' : 'fill'} the ${slot} slot of "${lname}"`, goneWrite(id, res)), 'err');
      return false;
    }
    const seq = ++reloadSeqRef.current;
    const fresh = await fetchLoadout(id);
    if (!stillViewing(id) || seq !== reloadSeqRef.current) return true;
    // A failed reload must not blank the open loadout into a spinner.
    if (!fresh) { toast('Saved, but the loadout did not reload. Refresh to see the change.', 'err'); return true; }
    // Clearing a slot unmounts its ✕ button; hand focus to the slot's + Add.
    // Picking an item unmounts the picker and its + Add; hand it to the ✕.
    clearedSlotRef.current = { slot, cleared: itemId == null };
    setViewing(fresh);
    return true;
  };
  const clearedSlotRef = useRef(null);
  useEffect(() => {
    const t = clearedSlotRef.current;
    if (t == null) return;
    clearedSlotRef.current = null;
    // Only focus that fell with the picker or ✕: a slow save must not take it
    // from the next slot's filter the user is already typing in.
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    document.querySelector(t.cleared ? `.loadout-add-btn[aria-label="Add an item to the ${t.slot} slot"]` : `.loadout-slot-clear[aria-label="Clear ${t.slot} slot"]`)?.focus();
  }, [viewing]);

  const handleLockSlot = async (slot) => {
    if (!viewing) return;
    // A second click would toggle the lock straight back.
    const key = viewing.loadout.id + ':' + slot;
    if (lockInFlight.has(key)) return;
    lockInFlight.add(key);
    try { await lockSlotOnce(slot); } finally { lockInFlight.delete(key); }
  };
  const lockSlotOnce = async (slot) => {
    const id = viewing.loadout.id;
    const lname = viewing.loadout.name || 'this loadout';
    // Name the press made: "lock or unlock" left the user guessing which failed.
    const wasLocked = !!(Array.isArray(viewing.slots) && viewing.slots.find(s => s && s.slot === slot)?.locked);
    const res = await lockLoadoutSlot(id, slot);
    if (res && (res.error || res.code)) {
      toast(failedWrite(`${wasLocked ? 'unlock' : 'lock'} the ${slot} slot of "${lname}"`, goneWrite(id, res)), 'err');
      return;
    }
    const seq = ++reloadSeqRef.current;
    const fresh = await fetchLoadout(id);
    if (!stillViewing(id)) return;
    // A failed reload must not blank the open loadout into a spinner.
    if (!fresh) { toast('Saved, but the loadout did not reload. Refresh to see the change.', 'err'); return; }
    if (seq === reloadSeqRef.current) setViewing(fresh);
    toast(res.locked ? `${slot} slot locked — Generate will skip it.` : `${slot} slot unlocked.`, 'ok');
  };

  // Batch 839 — busy state + success feedback on Generate. Previously
  // no spinner or toast; a user clicking the button saw nothing until
  // the loadout reloaded (which could be a second or two on a cold DB
  // query). Silent runs read as "did my click register?".
  // Busy for the loadout pressed on: after Back / Forward to another one,
  // its Generate, Favorite and Public buttons are not stuck on that save.
  const busyRef = useRef(new Set());
  const [busyKeys, setBusyKeys] = useState(() => new Set());
  const takeBusy = (k) => {
    if (busyRef.current.has(k)) return false;
    busyRef.current.add(k); setBusyKeys(new Set(busyRef.current)); return true;
  };
  const dropBusy = (k) => { busyRef.current.delete(k); setBusyKeys(new Set(busyRef.current)); };
  const shownLoadoutId = viewing && viewing.loadout ? viewing.loadout.id : null;
  const generatingLoadout = busyKeys.has('gen:' + shownLoadoutId);
  const favBusy = busyKeys.has('fav:' + shownLoadoutId);
  const visBusy = busyKeys.has('vis:' + shownLoadoutId);
  const handleGenerate = async () => {
    if (!viewing || !viewing.loadout || busyRef.current.has('gen:' + viewing.loadout.id)) return;
    // Tolerant of `$50` / `USD 75`: currency signs and codes are dropped,
    // then the shared money reader takes "12,50" as a decimal comma and
    // refuses "1,200" / "1.200,00" (thousands or cents?) instead of
    // stripping the comma and generating against a budget 100x too big.
    const cleaned = String(budget || '').replace(/[^0-9.,\-]/g, '');
    if (moneyInputError(cleaned)) { toast(moneyInputError(cleaned), 'err'); return; }
    const parsed = cleaned ? parseMoneyInput(cleaned) : NaN;
    // The box shows its default via `fmt` (the display currency), so a
    // typed figure is in that currency too; the API takes USD.
    const b = Number.isFinite(parsed) && parsed > 0 ? (fxToUsd(parsed) || parsed) : 10000;
    const id = viewing.loadout.id;
    if (!takeBusy('gen:' + id)) return;
    try {
      const lname = viewing.loadout.name || 'this loadout';
      const res = await generateLoadout(id, b);
      // Pre-fix: missed `code`-shaped errors (RATE_LIMITED on rapid
      // re-roll, FORBIDDEN if the user lost ownership, INVALID_PARAMETER
      // for a malformed budget). Same baseline as handleSlot/handleDelete.
      if (res && (res.error || res.code)) {
        toast(failedWrite(`generate "${lname}"`, res), 'err');
        return;
      }
      const seq = ++reloadSeqRef.current;
      const fresh = await fetchLoadout(id);
      if (!stillViewing(id)) return;
      if (!fresh) { toast('Saved, but the loadout did not reload. Refresh to see the change.', 'err'); return; }
      if (seq === reloadSeqRef.current) setViewing(fresh);
      // Count how many slots were actually filled for the success
      // toast — if everything was locked or the budget was impossibly
      // low, the user gets "Generated 0 slots — raise the budget" as
      // a concrete nudge instead of a silent no-op. When some slots
      // got filled but others didn't (budget ran out partway), surface
      // the empty slot names explicitly so the user knows where the
      // shortfall landed instead of squinting at an 8-tile grid.
      const slotsAfter = Array.isArray(fresh?.slots) ? fresh.slots : [];
      // Count slots Generate actually changed — diff item ids against the
      // pre-generate state. Counting only `!locked && itemId` (a) under-
      // counted a run that filled around locked slots and (b) false-
      // alarmed "filled 0 slots" when every slot was already locked-and-
      // filled. Diffing by item id also counts a re-roll correctly.
      const slotsBefore = Array.isArray(viewing?.slots) ? viewing.slots : [];
      const beforeById = new Map(slotsBefore.map(s => [s.slot, s.itemId]));
      const changed = slotsAfter.filter(s => s.itemId != null && beforeById.get(s.slot) !== s.itemId).length;
      const emptyNames = slotsAfter
        .filter(s => s.itemId == null && !s.locked)
        .map(s => s.slot);
      const totalFilled = slotsAfter.filter(s => s.itemId != null).length;
      // An unlocked slot nothing fits the budget for is emptied, so name the
      // items Generate took out; and only a locked slot can be unlocked.
      const clearedNames = slotsAfter.filter(s => s.itemId == null && beforeById.get(s.slot) != null).map(s => s.slot);
      const stillEmpty = emptyNames.filter(n => !clearedNames.includes(n));
      const shortfall = [
        clearedNames.length > 0 ? `removed the ${clearedNames.join(', ')} item${clearedNames.length === 1 ? '' : 's'} to stay within the budget` : '',
        stillEmpty.length > 0 ? `not enough budget to fill ${stillEmpty.join(', ')}` : ''
      ].filter(Boolean).join('; ');
      const retry = `Raise the budget${slotsAfter.some(s => s.locked) ? ' or unlock a slot' : ''} to retry.`;
      if (changed === 0 && emptyNames.length > 0) {
        toast(`Generate ran but filled no new slots — ${shortfall}. ${retry}`, 'err');
      } else if (emptyNames.length > 0) {
        toast(`Generated ${changed} slot${changed === 1 ? '' : 's'} — ${shortfall}. ${retry}`, 'ok');
      } else if (changed === 0) {
        toast(`Loadout already complete — all ${totalFilled} slots filled.`, 'ok');
      } else {
        toast(`Generated ${changed} slot${changed === 1 ? '' : 's'} — loadout complete (${totalFilled}/${slotsAfter.length} filled).`, 'ok');
      }
    } finally { dropBusy('gen:' + id); }
  };

  const handleDelete = async () => {
    if (!viewing) return;
    const name = viewing.loadout?.name || 'this loadout';
    const id = viewing.loadout.id;
    if (deleteInFlight.has(id)) return;
    // Say only what this loadout has: a private one has no share link to
    // lose (it opens for the owner only), nor an empty one slots.
    const filled = (Array.isArray(viewing.slots) ? viewing.slots : []).filter(s => s && s.itemId != null).length;
    const favs = Number(viewing.loadout?.favorites || 0);
    const losses = [
      filled > 0 ? `its ${filled} filled slot${filled === 1 ? '' : 's'}` : '',
      favs > 0 ? `its ${favs.toLocaleString()} favorite${favs === 1 ? '' : 's'}` : '',
      viewing.loadout?.visibility !== 'PRIVATE' ? 'its share link' : ''
    ].filter(Boolean);
    const gone = losses.length === 0 ? ''
      : ' Deleting it removes ' + (losses.length === 1 ? losses[0] : losses.slice(0, -1).join(', ') + ' and ' + losses[losses.length - 1]) + '.';
    if (!confirm(`Delete "${name}"?\n\nThis can't be undone.${gone}`)) return;
    deleteInFlight.add(id);
    try { await deleteOnce(id, name); } finally { deleteInFlight.delete(id); }
  };
  const deleteOnce = async (id, name) => {
    const res = await deleteLoadout(id);
    // Pre-fix: missed `code`-shaped errors (FORBIDDEN if the user isn't
    // the owner, RATE_LIMITED, etc). Same baseline gap fixed in
    // handleSlot + handleCreate this lap.
    // Not found: deleted already (in another tab), which is what was asked;
    // "Could not delete… Not found" left the page offering a gone loadout.
    const already = !!(res && res.code === 'NOT_FOUND');
    if (res && (res.error || res.code) && !already) {
      toast(failedWrite(`delete "${name}"`, res), 'err');
      return;
    }
    const done = already ? `Loadout "${name}" was already deleted.` : `Loadout "${name}" deleted.`;
    // Left for another page or loadout meanwhile: say so, but stay there.
    if (!labMountedRef.current || !stillViewing(id)) { toast(done, 'ok'); return; }
    // Back to My Loadouts with its tab focused (the /loadout list mounts anew).
    loadoutReturn = { tab: 'mine', id };
    setViewing(null);
    setTab('mine');
    // Opened at /loadout/:id: leave that URL, or a reload lands on a deleted
    // loadout. In its place: browser Back went to the deleted one's URL and
    // showed "Loadout #N doesn't exist" over someone else's loadout.
    if (loadoutId) navigate(paths.loadouts(), true);
    load();
    // Batch 920 — name the deleted loadout in the toast so a user
    // deleting multiple in a row sees which one just went.
    toast(done, 'ok');
  };

  // 404 branch — deep-link to a missing or private loadout. Kept above
  // the normal view so the rendered tab doesn't try to dereference
  // viewing.loadout.ownerUserId on the sentinel object.
  if (tab === 'view' && !viewing) {
    return h(InfoModal, { title: 'Loadout Lab', onClose }, h('div', { className: 'spinner' }));
  }
  if (tab === 'view' && viewing && viewing.__error) {
    return h(InfoModal, { title: 'Loadout', onClose },
      h('div', { className: 'empty-inline', role: 'alert', style: { padding: '32px 16px' } },
        h('h2', { style: { fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', margin: '0 0 6px' } }, "Couldn't load this loadout"),
        h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 360, margin: '0 auto 16px' } },
          'Check your connection and try again.'),
        h('button', { className: 'btn btn-accent', 'data-loadout-retry': '', onClick: () => { deepRetryFocusRef.current = true; setViewing(null); setDeepRetry(n => n + 1); } }, 'Retry')
      )
    );
  }
  if (tab === 'view' && viewing && viewing.__notFound) {
    // Reflect the not-found state in the page title too so browser tab +
    // history don't read as a generic "Loadout · SkinBox" placeholder.
    try {
      const currentPrefix = (document.title.match(/^(\([^)]+\)\s+)/) || [, ''])[1];
      document.title = currentPrefix + `Loadout not found · ${BRAND.name}`;
    } catch (_) {}
    return h(InfoModal, { title: 'Loadout', onClose },
      h('div', { className: 'empty-inline', style: { padding: '32px 16px' } },
        h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'search_off', size: 26 })),
        h('h2', { style: { fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', margin: '0 0 6px' } }, 'Loadout not found'),
        h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 360, margin: '0 auto 16px' } },
          "This loadout doesn't exist, was deleted, or is private. Try Discover to browse public sets."),
        h('button', { className: 'btn btn-accent', onClick: () => {
          // Discover with its tab focused; opened at /loadout/:id, leave that
          // URL too, as Back does, or the address bar and the browser tab
          // still said "not found" and a reload or sign-in reopened it.
          loadoutReturn = { tab: 'discover', id: null };
          setViewing(null); setTab('discover');
          if (loadoutId) navigate(loadoutsDiscoverPath());
        } },
          'Browse public loadouts')
      )
    );
  }
  if (tab === 'view' && viewing) {
    const isOwner = me && viewing.loadout?.ownerUserId === me.id;
    const SLOT_NAMES = ['Hats','Jackets','Shirts','Pants','Gloves','Boots','Accessories','Wild'];
    // Defensive: every live path supplies `slots`, but a slots-less body that
    // isn't flagged __notFound must not crash the page with `.map of undefined`.
    // Mirrors the Array.isArray(viewing?.slots) guards used elsewhere here.
    const slotsBySlot = Object.fromEntries((Array.isArray(viewing.slots) ? viewing.slots : []).map(s => [s.slot, s]));
    const redirectedFrom = viewing.__redirectedFrom;

    return h(InfoModal, { title: viewing.loadout.name, onClose },
      // B1 Boss-QA — when /loadout/{missingId} silently redirected to
      // a real public loadout, surface the redirect so the URL bar
      // doesn't lie about what's on screen.
      // != null: /loadout/0 redirects too; `0 && …` rendered a bare "0" and no notice.
      redirectedFrom != null && h('div', {
        style: {
          padding: '10px 14px', marginBottom: 14, borderRadius: 8,
          background: 'rgba(30,165,255,0.08)',
          border: '1px solid rgba(30,165,255,0.30)',
          color: 'var(--text-secondary)',
          fontSize: 12, lineHeight: 1.5
        }
      },
        // The server answers a private id the same way as a missing one, so
        // say both: an owner who signed out was told their loadout was gone.
        h('strong', { style: { color: 'var(--text-primary)' } },
          `Loadout #${redirectedFrom} doesn't exist or is private`),
        ' — showing the lowest-id public loadout instead. ',
        h('a', {
          href: '/loadout',
          // Lands on Discover with its tab focused, as "Browse public loadouts" does, not <body>.
          onClick: (e) => { if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button)) loadoutReturn = { tab: 'discover', id: null }; },
          style: { color: 'var(--accent)', textDecoration: 'none', fontWeight: 700 }
        }, 'Browse all public loadouts', h('span', { 'aria-hidden': 'true' }, ' →'))
      ),
      h('div', { className: 'loadout-action-row', style: { display: 'flex', gap: 10, marginBottom: 14, flexWrap: 'wrap', alignItems: 'center' } },
        h('button', { className: 'btn btn-ghost', onClick: () => {
          // Back to the tab the loadout was opened from, focused on its card.
          const backTab = (me && loadoutListTab) || (isOwner ? 'mine' : 'discover');
          loadoutReturn = { tab: backTab, id: viewing.loadout.id };
          setViewing(null); setTab(backTab);
          // A loadout opened at /loadout/:id: leave its URL too, or a reload reopens it.
          if (loadoutId) navigate(backTab === 'discover' ? loadoutsDiscoverPath() : paths.loadouts());
        } }, '← Back'),
        h('div', { className: 'loadout-action-spacer', style: { flex: 1, minWidth: 0 } }),
        h('div', { style: { color: 'var(--text-muted)', fontSize: 12, alignSelf: 'center', whiteSpace: 'nowrap', minWidth: 0 } },
          // A blank (U+3164-only) Steam name read "By ㅤ"; name no one then.
          'By ', h('strong', { style: { color: 'var(--text-secondary)', whiteSpace: 'normal', overflowWrap: 'anywhere' } }, looksBlank(viewing.loadout.ownerName) ? 'anon' : viewing.loadout.ownerName),
          // "6 favorites", not "red heart 6".
          ' · ', h('span', { 'aria-hidden': 'true' }, '❤ '), Number(viewing.loadout.favorites || 0).toLocaleString(),
          h('span', { className: 'visually-hidden' }, Number(viewing.loadout.favorites || 0) === 1 ? ' favorite' : ' favorites')
        ),
        !isOwner && me && h('button', {
          className: 'btn btn-ghost',
          title: 'Copy this loadout to your own stable — starts as PRIVATE + unlocked so you can retune before publishing',
          onClick: async () => {
            // A double click used to make two copies.
            if (createBusyRef.current) return;
            createBusyRef.current = true;
            let res;
            const srcId = viewing.loadout.id;
            try { res = await cloneLoadout(srcId); }
            finally { createBusyRef.current = false; }
            if (res && (res.error || res.code)) { toast(failedWrite(`clone "${viewing.loadout.name || 'this loadout'}"`, goneWrite(srcId, res)), 'err'); return; }
            toast(`Cloned to "${res?.name || 'your loadouts'}".`, 'ok');
            // Left that loadout (another page or loadout) meanwhile: stay where the user is.
            if (!labMountedRef.current || !stillViewing(srcId)) return;
            // Re-open the copy so the user lands directly on the new loadout,
            // with focus on it as after Create (Clone is gone there: not <body>).
            if (res?.id) { loadoutCreatedFocus = String(res.id); goLoadout(res.id); }
            else load();
          }
        }, '⎘ Clone'),
        !isOwner && !me && h('button', {
          className: 'btn btn-ghost',
          // Boss QA cycle 3 C3-6 — shorter label so the loadout-header
          // button row doesn't word-wrap to two lines on a 390px viewport.
          title: 'Sign in with Steam to clone this loadout',
          onClick: () => signInWithSteam(),
          style: { whiteSpace: 'nowrap' }
        }, 'Sign in to clone'),
        !isOwner && me && h('button', {
          className: `btn ${viewing.favorited ? 'btn-accent' : 'btn-ghost'}`,
          'aria-pressed': !!viewing.favorited,
          // aria-disabled keeps keyboard focus here while it saves; the latch ignores clicks.
          'aria-disabled': favBusy || undefined,
          title: viewing.favorited
            ? 'Remove from your Favorites tab'
            : 'Save to your Favorites tab so you can re-find it later',
          onClick: async () => {
            // Batch 917 — use the returned `favorited` + `favorites`
            // to refresh the viewing state in place (optimistic + toast)
            // instead of re-fetching the full list. Matches the star-
            // button pattern on item cards.
            const id = viewing.loadout.id;
            if (!takeBusy('fav:' + id)) return;
            const wasFavorited = !!viewing.favorited;
            const lname = viewing.loadout.name || 'this loadout';
            let res;
            try { res = await favoriteLoadout(id); }
            finally { dropBusy('fav:' + id); }
            if (res && (res.error || res.code)) {
              toast(failedWrite(wasFavorited ? `remove "${lname}" from Favorites` : `save "${lname}" to Favorites`, goneWrite(id, res)), 'err');
              return;
            }
            if (stillViewing(id)) setViewing(prev => prev ? {
              ...prev,
              favorited: res?.favorited ?? !wasFavorited,
              loadout: { ...prev.loadout, favorites: res?.favorites ?? prev.loadout?.favorites ?? 0 }
            } : prev);
            const name = viewing.loadout?.name || 'loadout';
            toast(res?.favorited
              ? `Saved "${name}" to your Favorites tab.`
              : `Removed "${name}" from Favorites.`,
              'ok');
          }
        }, viewing.favorited ? '♥ Favorited' : '♡ Favorite'),
        // Says it signs in, as Clone's does: "♡ Favorite" left for Steam's sign-in page.
        !isOwner && !me && h('button', {
          className: 'btn btn-ghost',
          title: 'Sign in with Steam to favorite this loadout',
          onClick: () => signInWithSteam(),
          style: { whiteSpace: 'nowrap' }
        }, 'Sign in to favorite'),
        isOwner && h('button', {
          className: 'btn btn-ghost',
          ref: renameBtnRef,
          title: 'Rename this loadout',
          // Batch 833 — open the inline rename drawer instead of
          // window.prompt. The drawer renders below the toolbar and
          // focuses the input; Enter saves, Esc cancels, the in-
          // flight save is busy-guarded.
          onClick: () => {
            // Already open: go to the box, not back to the old name over what was typed.
            if (renaming) { renameInputRef.current?.focus(); return; }
            setRenameDraft(viewing.loadout.name || '');
            setRenaming(true);
          }
        }, '✎ Rename'),
        isOwner && h('button', {
          className: 'btn btn-ghost',
          title: viewing.loadout.visibility === 'PUBLIC'
            ? 'Make PRIVATE — hide from Discover. Only you can view it; its link stops working for everyone else.'
            : 'Make PUBLIC — show in Discover so others can favorite + clone.',
          // aria-disabled keeps keyboard focus here while it saves; the latch ignores clicks.
          'aria-disabled': visBusy || undefined,
          onClick: async () => {
            // Double-click latch, as on Favorite: two clicks sent two PUTs
            // and stacked two "Loadout is now X" toasts.
            const id = viewing.loadout.id;
            if (!takeBusy('vis:' + id)) return;
            try {
              const nextVis = viewing.loadout.visibility === 'PUBLIC' ? 'PRIVATE' : 'PUBLIC';
              // Named: after Back / Forward the toast lands over another loadout.
              const name = viewing.loadout.name || '';
              const res = await updateLoadout(id, { visibility: nextVis });
              if (res && (res.error || res.code)) { toast(failedWrite(`make ${name ? '"' + name + '"' : 'this loadout'} ${nextVis.toLowerCase()}`, res), 'err'); return; }
              toast(name ? `Loadout "${name}" is now ${nextVis}.` : `Loadout is now ${nextVis}.`, 'ok');
              // 2026-05-20 audit fix — `load()` refetches the Discover/Mine
              // *list*, not the open `viewing` loadout, so the toggle's own
              // label + tooltip stayed stale and a second click recomputed
              // nextVis from the old value (sending the wrong target).
              // Reflect the new visibility in `viewing` in place, matching
              // the favorite handler's optimistic-update pattern above.
              if (stillViewing(id)) setViewing(prev => prev ? {
                ...prev,
                loadout: { ...prev.loadout, visibility: nextVis }
              } : prev);
              await load();
            } finally { dropBusy('vis:' + id); }
          }
        }, viewing.loadout.visibility === 'PUBLIC' ? 'Public' : 'Private'),
        isOwner && h('button', { className: 'btn btn-ghost', style: { color: 'var(--red)', border: '1px solid rgba(248,113,113,0.3)' }, onClick: handleDelete }, 'Delete'),
        // Admin takedown — wires /api/admin/loadouts/{id} DELETE for TOS
        // violations (PII in descriptions, harassment in names, etc). The
        // owner is notified + the action is audited server-side. Hidden
        // from the owner themselves (they already have a Delete button)
        // and from non-staff viewers.
        !isOwner && me && me.role === 'ADMIN' && h('button', {
          className: 'btn btn-ghost',
          style: { color: 'var(--red)', border: '1px solid rgba(248,113,113,0.4)' },
          'aria-haspopup': 'dialog',
          'aria-expanded': adminRemoveDraft !== null,
          title: 'Admin override — remove this loadout for TOS violation. Owner is notified.',
          onClick: () => setAdminRemoveDraft(adminRemoveDraft === null ? 'Violates the community guidelines' : null)
        }, 'Admin remove')
      ),
      adminRemoveDraft !== null && h('div', { style: { marginTop: 10 } },
        h(ReasonDrawer, {
          title: 'Remove this loadout',
          hint: 'Reason is sent to the owner and logged in the audit trail.',
          initial: adminRemoveDraft,
          cta: 'Remove loadout',
          busy: adminRemoveBusy,
          onCancel: () => setAdminRemoveDraft(null),
          onSubmit: async (reason) => {
            if (!reason) return;
            setAdminRemoveBusy(true);
            try {
              const r = await fetch(`/api/admin/loadouts/${viewing.loadout.id}`, {
                method: 'DELETE',
                credentials: 'same-origin',
                headers: {
                  'Content-Type': 'application/json',
                  'X-CSRF-Token': (document.cookie.match(/sbox_csrf=([^;]+)/) || [])[1] || ''
                },
                body: JSON.stringify({ reason })
              });
              if (!r.ok) { toast(`Admin remove failed (HTTP ${r.status})`, 'err'); return; }
              toast('Loadout removed. Owner has been notified.', 'ok');
              setAdminRemoveDraft(null);
              loadoutReturn = { tab: 'discover', id: viewing.loadout.id };
              setViewing(null);
              setTab('discover');
              if (loadoutId) navigate(loadoutsDiscoverPath());
              load();
            } catch (_) {
              toast('Network error removing loadout', 'err');
            } finally { setAdminRemoveBusy(false); }
          }
        })
      ),
      isOwner && h('div', { className: 'loadout-tools' },
        h('input', {
          className: 'price-input',
          placeholder: `Max budget · ${fmt(10000)}`,
          value: budget,
          onChange: e => setBudget(e.target.value),
          style: { width: 170 },
          // inputMode/title clarifies the currency — a typed `$` is stripped
          // before parse so the user can paste a price chip from /wallet.
          inputMode: 'decimal',
          title: `Cap on Generate, in ${currencySymbol()}. Defaults to ${fmt(10000)} if blank. Currency signs are accepted; use one dot or comma for cents.`,
          'aria-label': 'Max budget for Generate',
          onKeyDown: e => { if (e.key === 'Enter' && !generatingLoadout) { e.preventDefault(); handleGenerate(); } }
        }),
        h('button', {
          className: 'btn btn-accent',
          onClick: handleGenerate,
          // aria-disabled, not disabled, so keyboard focus stays on the button
          // while it runs; handleGenerate already returns early mid-run.
          'aria-disabled': generatingLoadout ? 'true' : undefined,
          title: 'Auto-fill unlocked slots with the cheapest active listing per category, capped at the budget. Locked slots are preserved.'
        }, generatingLoadout ? 'Generating…' : 'Generate'),
        h('div', { style: { color: 'var(--text-muted)', fontSize: 12, marginLeft: 'auto' } },
          'Total Value · ',
          h('strong', { style: { color: 'var(--accent)' } }, fmt(viewing.currentTotal ?? viewing.loadout.totalValue))
        )
      ),
      // Batch 833 — inline rename panel. Replaces window.prompt.
      isOwner && renaming && h('div', {
        // Escape backs out from Save and Cancel as it does from the box.
        onKeyDown: e => { if (e.key === 'Escape' && !renameBusyRef.current) setRenaming(false); },
        style: {
          display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap',
          padding: '10px 14px', marginBottom: 10, borderRadius: 8,
          background: 'rgba(30,165,255,0.06)',
          border: '1px solid var(--accent-border)'
        }
      },
        h('span', { style: { fontSize: 11, color: 'var(--text-muted)' } }, 'Rename:'),
        h('input', {
          ref: renameInputRef,
          className: 'price-input',
          'aria-label': 'New loadout name',
          value: renameDraft,
          // The server keeps 80 characters (TextSanitizer.LIMIT_SHORT).
          maxLength: 80,
          onChange: e => setRenameDraft(e.target.value),
          onKeyDown: async (e) => {
            // Enter that ends an IME composition picks the word; it must not save the half-typed name.
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && !renameBusy && !renameBusyRef.current) {
              e.preventDefault();
              // The server collapses runs of spaces too, so "My  kit" is the name "My kit".
              const trimmed = (renameDraft || '').replace(/\s+/g, ' ').trim();
              if (looksBlank(trimmed) || savedLoadoutName(trimmed) === viewing.loadout.name) {
                setRenaming(false); return;
              }
              renameBusyRef.current = true;
              setRenameBusy(true);
              try {
                const id = viewing.loadout.id;
                const res = await updateLoadout(id, { name: trimmed });
                if (res && (res.error || res.code)) {
                  keepRenameIfExpired(res);
                  toast(failedWrite(`rename "${viewing.loadout.name || 'this loadout'}"`, goneWrite(id, res)), 'err');
                  return;
                }
                // A rename box opened on the loadout shown since stays open,
                // and so does one holding text typed while this saved.
                if (stillViewing(id) && !renameTypedSince(trimmed)) setRenaming(false);
                // 2026-05-20 audit fix — `load()` refetches the list, not
                // the open loadout, so the modal title (viewing.loadout.name)
                // and the Save-disabled comparison stayed on the old name
                // despite the "renamed" toast. Update `viewing` in place.
                if (stillViewing(id)) setViewing(prev => prev ? {
                  ...prev,
                  loadout: { ...prev.loadout, name: (res && res.name) || trimmed }
                } : prev);
                toast(`Loadout renamed to "${(res && res.name) || trimmed}".`, 'ok');
                await load();
              } finally { renameBusyRef.current = false; setRenameBusy(false); }
            } else if (e.key === 'Escape') {
              e.preventDefault();
              // Cancel is disabled while saving; Escape waits too, so a failed
              // rename leaves the draft in the box.
              if (!renameBusyRef.current) setRenaming(false);
            }
          },
          style: { flex: 1, minWidth: 200 },
          autoFocus: true,
          placeholder: 'Loadout name…'
        }),
        h('button', {
          className: 'btn btn-accent',
          style: { padding: '4px 12px', fontSize: 11 },
          // aria-disabled while saving keeps focus here on a refusal; the latch ignores clicks.
          // An invisible-only change saves the same name: nothing to save.
          disabled: looksBlank(renameDraft) || savedLoadoutName(renameDraft) === viewing.loadout.name,
          'aria-disabled': renameBusy || undefined,
          onClick: async () => {
            const trimmed = (renameDraft || '').replace(/\s+/g, ' ').trim();
            if (looksBlank(trimmed) || savedLoadoutName(trimmed) === viewing.loadout.name || renameBusyRef.current) return;
            renameBusyRef.current = true;
            setRenameBusy(true);
            try {
              const id = viewing.loadout.id;
              const res = await updateLoadout(id, { name: trimmed });
              if (res && (res.error || res.code)) {
                keepRenameIfExpired(res);
                toast(failedWrite(`rename "${viewing.loadout.name || 'this loadout'}"`, goneWrite(id, res)), 'err');
                return;
              }
              // A rename box opened on the loadout shown since stays open,
              // and so does one holding text typed while this saved.
              if (stillViewing(id) && !renameTypedSince(trimmed)) setRenaming(false);
              // 2026-05-20 audit fix — see the Enter-key handler above:
              // `load()` doesn't refresh the open loadout, so the title
              // stayed stale. Update `viewing` in place.
              if (stillViewing(id)) setViewing(prev => prev ? {
                ...prev,
                loadout: { ...prev.loadout, name: (res && res.name) || trimmed }
              } : prev);
              toast(`Loadout renamed to "${(res && res.name) || trimmed}".`, 'ok');
              await load();
            } finally { renameBusyRef.current = false; setRenameBusy(false); }
          }
        }, renameBusy ? 'Saving…' : 'Save'),
        h('button', {
          className: 'btn btn-ghost',
          style: { border: '1px solid var(--border)', padding: '4px 10px', fontSize: 11 },
          disabled: renameBusy,
          onClick: () => setRenaming(false)
        }, 'Cancel')
      ),
      h('div', { className: 'loadout-grid' },
        SLOT_NAMES.map(slotName => {
          const s = slotsBySlot[slotName];
          // A named group per slot: its item, price and buttons read under
          // the slot's name instead of running into the next slot's label.
          return h('div', { key: slotName, className: 'loadout-slot', role: 'group', 'aria-labelledby': 'loadout-slot-' + slotName },
            h('div', { className: 'loadout-slot-label', id: 'loadout-slot-' + slotName }, slotName),
            s && s.itemId
              ? h('div', {
                  className: 'loadout-slot-filled',
                  // position: relative anchors the slot's absolute lock button
                  // here; without it every slot's lock stacked in one spot at
                  // the top of the page.
                  style: s.locked ? {
                    position: 'relative',
                    borderColor: 'var(--accent)',
                    boxShadow: 'inset 0 0 0 1px rgba(30,165,255,0.35)'
                  } : { position: 'relative' }
                },
                  // Real product thumbnail when the backend has one,
                  // emoji glyph as fallback. Backend now decorates each
                  // slot with itemImageUrl + itemAccentColor by joining
                  // through to the Item table at read time.
                  s.itemImageUrl && !brokenImgs.has(s.itemImageUrl)
                    ? h('img', {
                        src: s.itemImageUrl,
                        // The item's name link sits right under it.
                        alt: '',
                        className: 'loadout-slot-img',
                        loading: 'lazy',
                        // Steam CDN 403s hotlinked (cross-origin Referer) requests —
                        // strip the referrer so the thumbnail loads; hide a genuinely
                        // broken img rather than show the broken-image glyph.
                        referrerPolicy: 'no-referrer',
                        onError: () => markBrokenImg(s.itemImageUrl),
                        style: {
                          width: 96, height: 96, objectFit: 'contain',
                          background: s.itemAccentColor ? `${s.itemAccentColor}33` : 'rgba(255,255,255,0.04)',
                          borderRadius: 8,
                          padding: 6,
                          margin: '0 auto 6px',
                          display: 'block'
                        }
                      })
                    : h('div', { className: 'loadout-slot-emoji', 'aria-hidden': 'true' }, s.itemEmoji || '—'),
                  // The name opens the item, so a visitor can go and buy
                  // what the loadout wears (the share card promises it).
                  h('div', { className: 'loadout-slot-name', style: { overflowWrap: 'anywhere' } },
                    h('a', {
                      href: paths.item(s.itemId),
                      style: { color: 'inherit', textDecoration: 'none' },
                      onClick: (e) => {
                        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
                        e.preventDefault();
                        // Back from the item comes back to this slot (see slotBackRef).
                        try {
                          const layout = document.querySelector('.layout');
                          const panel = e.currentTarget.closest('.modal-backdrop');
                          const top = Math.max(layout ? layout.scrollTop : 0, panel ? panel.scrollTop : 0, window.scrollY || 0);
                          window.history.replaceState({ ...(window.history.state || {}), loadoutSlotBack: { slot: slotName, top } }, '', window.location.href);
                        } catch (_) {}
                        navigate(paths.item(s.itemId));
                      }
                    }, s.itemName)),
                  // Today's floor, not the price when the item was added;
                  // an item with no live listing says so instead of keeping
                  // its old price. Older payloads only carry snapshotPrice.
                  h('div', { className: 'loadout-slot-price' },
                    s.currentPrice == null ? fmt(s.snapshotPrice)
                      : parseFloat(s.currentPrice) > 0 ? fmt(s.currentPrice) : 'Not listed'),
                  // Lock toggle (owner-only). Locked slots survive the
                  // Generate autopicker — CSFloat-parity behaviour for a
                  // user who wants a specific item but is happy to
                  // autofill the rest around it. Styled to co-exist
                  // with the ✕ clear button already living in the
                  // corner: lock sits just left of the clear, one
                  // shared row.
                  isOwner && h('button', {
                    className: 'loadout-slot-lock',
                    onClick: () => handleLockSlot(slotName),
                    title: s.locked
                      ? 'Locked — Generate will skip this slot. Click to unlock.'
                      : 'Lock this slot so Generate keeps it.',
                    'aria-label': s.locked ? `Unlock ${slotName} slot` : `Lock ${slotName} slot`,
                    style: {
                      position: 'absolute', top: 4, right: 26,
                      width: 18, height: 18, padding: 0,
                      border: 'none', background: 'transparent',
                      cursor: 'pointer', fontSize: 11, lineHeight: 1,
                      color: s.locked ? 'var(--accent)' : 'var(--text-muted)',
                      opacity: s.locked ? 1 : 0.55
                    }
                  }, h(MaterialIcon, { name: s.locked ? 'lock' : 'lock_open', size: 14 })),
                  isOwner && h('button', { className: 'loadout-slot-clear', onClick: () => handleSlot(slotName, null), title: 'Clear', 'aria-label': `Clear ${slotName} slot` }, '✕')
                )
              : h('div', { className: 'loadout-slot-empty' },
                  isOwner
                    ? h(SlotPicker, { key: `${viewing.loadout.id}:${slotName}`, slot: slotName, allItems, poolErr, poolLoaded, onPick: (id) => handleSlot(slotName, id) })
                    : h('span', { style: { color: 'var(--text-muted)', fontSize: 11 } }, 'empty')
                )
          );
        })
      )
    );
  }

  // Until the sign-in check answers, draw only the frame: the signed-out
  // tab row redrew as the signed-in one (wrapping to two lines on a phone)
  // and pushed the search box and list down.
  if (!meLoaded) return h(InfoModal, { title: 'Loadout Lab', onClose });
  return h(InfoModal, { title: 'Loadout Lab', onClose },
    // CSFloat-1:1 + WAI-ARIA tabs pattern: role=tablist on the container,
    // role=tab + aria-selected + roving tabindex on each tab. Arrow / Home /
    // End navigation matches the WalletModal pattern (modals.js:12906) so
    // /loadout's tabs feel identical to /wallet's for keyboard users.
    (() => {
      const TABS = me ? ['discover', 'mine', 'favorites'] : ['discover'];
      const labels = { discover: 'Discover', mine: 'My Loadouts', favorites: 'Favorites' };
      const onKey = (e) => {
        if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
        // Alt+Left / Alt+Right are the browser's Back and Forward.
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        const idx = TABS.indexOf(tab);
        let n = idx;
        if (e.key === 'ArrowRight') n = (idx + 1) % TABS.length;
        else if (e.key === 'ArrowLeft') n = (idx - 1 + TABS.length) % TABS.length;
        else if (e.key === 'Home') n = 0;
        else if (e.key === 'End') n = TABS.length - 1;
        setTab(TABS[n]);
        e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
      };
      // Only the tabs sit in the tablist; + Create is a plain button beside them.
      return h('div', { className: 'loadout-tabs' },
        h('div', { role: 'tablist', 'aria-label': 'Loadout sections', style: { display: 'contents' } },
        TABS.map(id => h('button', {
          key: id,
          id: 'loadout-tab-' + id,
          className: `offer-tab ${tab === id ? 'active' : ''}`,
          role: 'tab',
          'aria-selected': tab === id,
          // WCAG 4.1.2 — aria-controls points at the result-region wrapper
          // around the list ternary below. All three tabs share the same
          // panel since the active tab swaps the source list (mine /
          // favorites / discover) but renders into the same area.
          'aria-controls': 'loadout-results',
          tabIndex: tab === id ? 0 : -1,
          onClick: () => setTab(id),
          onKeyDown: onKey
        }, labels[id]))),
        h('div', { style: { flex: 1 } }),
        // Cancel drops the typed name, as Escape does; + Create reopened it still filled in.
        me && h('button', { className: 'btn btn-accent', ref: createBtnRef, onClick: () => { createOpenerRef.current = null; if (creating) setNewName(''); setCreating(c => !c); } }, creating ? 'Cancel' : '+ Create')
      );
    })(),
    // Signed out (in another tab too): + Create is gone, so is its box.
    // Wraps like the rename box: on a phone the full-width Create button
    // squeezed the name box to a sliver.
    me && creating && h('div', { style: { marginBottom: 14, display: 'flex', gap: 10, flexWrap: 'wrap' },
      // Escape from the Create button backs out as it does from the box.
      onKeyDown: e => { if (e.key === 'Escape') { setCreating(false); setNewName(''); } } },
      // Same 80-character cap as rename (the server cuts longer names), and
      // Enter creates like it renames.
      h('input', { ref: newNameRef, className: 'price-input', 'aria-label': 'New loadout name', placeholder: 'Loadout name…', value: newName, maxLength: 80, autoFocus: true,
        onChange: e => setNewName(e.target.value),
        // Escape backs out like the rename box does; stopPropagation keeps the
        // page-level Escape from closing the whole loadout view.
        onKeyDown: e => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); handleCreate(); }
          else if (e.key === 'Escape') { e.stopPropagation(); setCreating(false); setNewName(''); }
        },
        style: { flex: 1, minWidth: 200 } }),
      h('button', { className: 'btn btn-accent', onClick: handleCreate, disabled: looksBlank(newName) }, 'Create')
    ),
    tab === 'discover' && h('input', {
      ref: discoverSearchRef,
      className: 'price-input',
      placeholder: 'Search loadouts…',
      'aria-label': 'Search public loadouts',
      style: { width: '100%', marginBottom: 14 },
      value: searchInput,
      onChange: e => setSearchInput(e.target.value),
      // Escape clears the search, as it does in the Database, Help and FAQ boxes.
      onKeyDown: e => { if (e.key === 'Escape' && searchInput) { e.preventDefault(); setSearchInput(''); setSearch(''); } }
    }),
    // Wrap the result-region ternary so the role=tab buttons above can
    // resolve their aria-controls="loadout-results" pointer (WCAG 4.1.2).
    // role=tabpanel, named by the selected tab, so the tabs' aria-controls
    // lands on a panel a screen reader announces.
    h('div', { id: 'loadout-results', role: 'tabpanel', 'aria-labelledby': 'loadout-tab-' + tab },
    listErr
      /* Audit fix — fetchPublicLoadouts/fetchMyLoadouts rejected. Without
         this branch `list` stayed null and the spinner below spun
         forever. Surface an error with a Retry that re-runs load(). */
      ? h('div', { className: 'empty-inline', role: 'alert' },
          h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'error_outline', size: 26 })),
          h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
            "Couldn't load loadouts"),
          h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 360, margin: '0 auto 14px' } },
            'This list failed to load. Check your connection and try again.'),
          h('button', { ref: listRetryRef, className: 'btn btn-accent', onClick: (e) => {
            listRetryReqRef.current = e.currentTarget.contains(document.activeElement) ? listReqId.current + 1 : 0;
            focusPastOnUnmount(e.currentTarget, '.loadout-tabs [role="tab"][aria-selected="true"]'); load();
          } }, 'Retry'))
      : list === null
      ? h('div', { className: 'spinner' })
      : list.length === 0
        ? (() => {
            // Batch 868 — distinguish "search matched nothing" from
            // "tab is genuinely empty" so a typo doesn't look like a
            // dead feature. Same pattern as the marketplace grid's
            // empty state.
            // The search box and its filter belong to Discover only.
            const searching = tab === 'discover' && loadoutQuery(search).length > 0;
            if (searching) {
              return h('div', { className: 'empty-inline' },
                h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'search_off', size: 26 })),
                h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)', marginBottom: 10, overflowWrap: 'anywhere' } },
                  'No loadouts match "', h('strong', null, loadoutQuery(search)), '".'),
                h('button', {
                  className: 'btn btn-ghost',
                  style: { border: '1px solid var(--border)' },
                  // The button goes away with the no-match state; keep focus in the search box.
                  onClick: () => { setSearchInput(''); setSearch(''); discoverSearchRef.current?.focus(); }
                }, 'Clear search'));
            }
            // Batch 915 — per-tab empty state with concrete CTAs.
            // Prior copy told the user what to do ("Create one to get
            // started") but had no button, so users had to scroll back
            // up to the toolbar. Matches the empty-state pattern from
            // batches 900-902 / 914 across the app.
            if (tab === 'mine') {
              return h('div', { className: 'empty-inline' },
                h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'checkroom', size: 26 })),
                h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
                  'No loadouts yet'),
                h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 400, margin: '0 auto 14px', lineHeight: 1.55 } },
                  "Build a named head-to-toe set from the catalogue — try mixing a hat + shirt + shoes — and publish it so other s&box players can copy-buy."),
                h('div', { style: { display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' } },
                  h('button', {
                    className: 'btn btn-accent',
                    style: { padding: '10px 18px', fontWeight: 700 },
                    // Already open: go to the name box instead of doing nothing.
                    onClick: (e) => { createOpenerRef.current = e.currentTarget; if (creating) newNameRef.current?.focus(); else setCreating(true); }
                  }, '＋ Create my first loadout'),
                  h('button', {
                    className: 'btn btn-ghost',
                    style: { border: '1px solid var(--border)', padding: '10px 18px' },
                    onClick: focusDiscoverTab,
                    title: 'See what other builders have shared — good inspiration for your first loadout.'
                  }, 'Browse Discover')
                )
              );
            }
            if (tab === 'favorites') {
              return h('div', { className: 'empty-inline' },
                h('div', { className: 'empty-icon', 'aria-hidden': 'true' }, '❤'),
                h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
                  'No favorites yet'),
                h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 400, margin: '0 auto 14px', lineHeight: 1.55 } },
                  "Hit the ❤ on any public loadout and it shows up here. Great for bookmarking sets you want to copy-buy later."),
                h('button', {
                  className: 'btn btn-accent',
                  style: { padding: '10px 18px', fontWeight: 700 },
                  onClick: focusDiscoverTab
                }, 'Browse public loadouts', h('span', { 'aria-hidden': 'true' }, ' →'))
              );
            }
            // Default: Discover tab with zero public loadouts — rare path
            // (only fires on an empty platform) but worth an explicit CTA
            // for signed-in users so the first mover has a clear jump-in.
            return h('div', { className: 'empty-inline' },
              h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'public', size: 26 })),
              h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
                'No public loadouts yet'),
              h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 400, margin: '0 auto 14px', lineHeight: 1.55 } },
                "Be the first to share. Build a set, flip it public, and it'll land here for every visitor to browse."),
              me
                ? h('button', {
                    className: 'btn btn-accent',
                    style: { padding: '10px 18px', fontWeight: 700 },
                    // + Create's box already open: go to its name box, as
                    // "Create my first loadout" does, not drop focus to <body>.
                    onClick: () => { setTab('mine'); if (creating) newNameRef.current?.focus(); else setCreating(true); }
                  }, 'Create the first loadout')
                /* Anon empty state used to dead-end with copy and no CTA.
                   Send them to Steam OpenID so they can become the first
                   mover instead of bouncing. */
                : h('button', {
                    className: 'btn btn-accent',
                    style: { padding: '10px 18px', fontWeight: 700 },
                    onClick: () => signInWithSteam()
                  }, 'Sign in to create a loadout')
            );
          })()
        // A list, so a screen reader hears how many loadouts the tab holds.
        : h('div', { className: 'loadout-list', role: 'list' },
            list.map(l => h('div', {
              key: l.id, className: 'loadout-card', role: 'listitem',
              // Mouse convenience only. Keyboard and screen readers open the
              // card through the name link below; a role=button card could
              // not contain the Copy link button as a separate control.
              // Dragging across the card to copy its text ended in a click
              // that opened the loadout: a selection made by this press stays put.
              onMouseDown: () => { cardSelRef.current = String(window.getSelection?.() || ''); },
              onClick: (e) => {
                const sel = window.getSelection && window.getSelection();
                if (sel && !sel.isCollapsed && String(sel) !== cardSelRef.current &&
                    (e.currentTarget.contains(sel.anchorNode) || e.currentTarget.contains(sel.focusNode))) return;
                // Ctrl/Cmd/Shift-click opens the loadout in a new tab, as its name link does.
                if (e.metaKey || e.ctrlKey || e.shiftKey) { window.open('/loadout/' + l.id, '_blank', 'noopener'); return; }
                openCard(l.id);
              },
              // A middle-click opens it in a new tab too, as on the name link
              // (the link and Copy link keep their own middle-click).
              onAuxClick: (e) => {
                if (e.button !== 1 || (e.target.closest && e.target.closest('a, button'))) return;
                e.preventDefault();
                window.open('/loadout/' + l.id, '_blank', 'noopener');
              }
            },
              // title: a long name is cut with an ellipsis (phone width).
              h('div', { className: 'loadout-card-name', title: l.name || undefined },
                h('a', {
                  href: '/loadout/' + l.id,
                  style: { color: 'inherit', textDecoration: 'none' },
                  'aria-label': `Open loadout ${l.name}${l.ownerName ? ' by ' + cardOwner(l.ownerName) : ''} (${l.favorites} favorite${l.favorites === 1 ? '' : 's'}, ${fmt(l.totalValue)})`,
                  onClick: (e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) { e.stopPropagation(); return; }
                    e.preventDefault();
                    e.stopPropagation();
                    openCard(l.id);
                  }
                }, highlightMatch(l.name || '', loadoutQuery(search)))),
              h('div', { className: 'loadout-card-meta' },
                h('span', null, h('span', { 'aria-hidden': 'true' }, '❤ '), Number(l.favorites || 0).toLocaleString(),
                  h('span', { className: 'visually-hidden' }, Number(l.favorites || 0) === 1 ? ' favorite' : ' favorites')),
                h('span', null, fmt(l.totalValue)),
                l.filledSlots != null && h('span', null, l.filledSlots, l.filledSlots === 1 ? ' item' : ' items')
              ),
              // Item-preview strip (csfloat app-overview-entry pattern) — a
              // row of the loadout's equipped items so the card shows its
              // contents at a glance instead of rendering as an empty block.
              // previewItems is decorated server-side; absent on any legacy
              // payload, in which case the strip self-hides.
              Array.isArray(l.previewItems) && l.previewItems.length > 0 && h('div', { className: 'loadout-card-preview' },
                l.previewItems.slice(0, 8).map((pi, idx) => h('div', {
                  key: 'lcp-' + l.id + '-' + idx,
                  className: 'loadout-card-preview-tile',
                  title: (pi.itemName || pi.slot || '') + (pi.currentPrice != null
                    ? ' · ' + (parseFloat(pi.currentPrice) > 0 ? fmt(pi.currentPrice) : 'Not listed')
                    : (pi.snapshotPrice != null ? ' · ' + fmt(pi.snapshotPrice) : '')),
                  style: pi.accentColor ? { borderColor: pi.accentColor } : null
                },
                  pi.imageUrl && !brokenImgs.has(pi.imageUrl)
                    ? h('img', { className: 'loadout-card-preview-img', src: pi.imageUrl, alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', onError: () => markBrokenImg(pi.imageUrl) })
                    : h('span', { className: 'loadout-card-preview-emoji', 'aria-hidden': 'true' }, pi.itemEmoji || '◆')
                ))
              ),
              l.ownerName && h('div', { className: 'loadout-card-owner' },
                'by ', highlightMatch(cardOwner(l.ownerName), loadoutQuery(search))),
              // Share / copy-link — stops the card-open click, grabs the
              // canonical /loadout/:id URL, and drops it on the clipboard.
              // Sellers / loadout curators paste this into Discord / Steam
              // groups; same affordance as the stall share button. Hidden on
              // PRIVATE loadouts: the link 404s for anyone but the owner.
              l.visibility !== 'PRIVATE' && h('button', {
                className: 'loadout-card-share',
                title: 'Copy link to this loadout',
                'aria-label': `Copy link to ${l.name || 'this loadout'}`,
                onClick: async (e) => {
                  e.stopPropagation();
                  // A double click copied twice and stacked two "copied" toasts.
                  if (e.detail > 1) return;
                  const url = `${window.location.origin}/loadout/${l.id}`;
                  // Batch 879 — personalise the share payload so a
                  // Discord/X preview reads "Wizard cosplay loadout on
                  // SkinBox · by @Bob · $47" instead of the raw name
                  // alone. Matches the stall-share improvement in
                  // batches 877–878.
                  const title = l.name
                    ? `${l.name} · ${BRAND.name} loadout`
                    : `${BRAND.name} loadout`;
                  const text = [
                    l.name ? `"${l.name}"` : 'Loadout',
                    l.ownerName && !looksBlank(l.ownerName) ? `by @${l.ownerName}` : null,
                    l.totalValue != null && parseFloat(l.totalValue) > 0
                      ? `${fmt(l.totalValue)} total`
                      : null
                  ].filter(Boolean).join(' · ') +
                    ` — clone or favorite it on ${BRAND.name}.`;
                  if (typeof navigator.share === 'function') {
                    try { await navigator.share({ title, text, url }); return; }
                    catch (e) {
                      // Closing the phone share sheet rejects with AbortError;
                      // that is the user saying no, not a reason for a pop-up.
                      if (e && e.name === 'AbortError') return;
                      // Any other refusal (the site's Permissions-Policy turns
                      // web-share off, so it always refuses) falls through to
                      // the clipboard, as the item page's Share does, instead
                      // of a "Copy this link" pop-up on every phone.
                    }
                  }
                  try {
                    if (navigator.clipboard?.writeText) {
                      await navigator.clipboard.writeText(url);
                      toast('Loadout link copied.', 'ok');
                    } else {
                      window.prompt('Copy this loadout link:', url);
                    }
                  } catch (_) {
                    window.prompt('Copy this loadout link:', url);
                  }
                }
              }, h(MaterialIcon, { name: 'content_copy', size: 16 }))
            ))
          )
    )
  );
}

function SlotPicker({ slot, allItems, poolErr, poolLoaded = true, onPick }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  // Cancel and Escape unmount the picker; hand focus back to its + Add
  // button instead of dropping it to <body>.
  const addBtnRef = useRef(null);
  const wasOpenRef = useRef(false);
  // A pick that closes the picker after focus moved on leaves focus there.
  const keepFocusRef = useRef(false);
  const openSeqRef = useRef(0);
  useEffect(() => {
    // Cancel and Escape abandon the search too: + Add reopened the list
    // still filtered by it.
    if (wasOpenRef.current && !open) { if (!keepFocusRef.current) addBtnRef.current?.focus(); setQ(''); }
    if (open && !wasOpenRef.current) openSeqRef.current++;
    keepFocusRef.current = false;
    wasOpenRef.current = open;
  }, [open]);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const boxRef = useRef(null);
  // The picker closes once the pick is saved, not before: a failed save threw
  // away the search typed, and the second click of a double click landed on
  // the slot that moved up under the pointer and opened its picker.
  const pick = async (id) => {
    const at = openSeqRef.current;
    const ok = await onPick(id);
    if (ok === false || !mountedRef.current || at !== openSeqRef.current) return;
    const a = document.activeElement;
    keepFocusRef.current = !!(a && a !== document.body && a.isConnected && !(boxRef.current && boxRef.current.contains(a)));
    setOpen(false);
  };
  const filtered = useMemo(() => {
    let pool = allItems;
    if (slot !== 'Wild') pool = pool.filter(i => i.category === slot);
    // Trimmed: "coat " or a stray space listed nothing.
    // Zero-width characters dropped too: a name pasted with a trailing U+200B matched nothing.
    const t = loadoutQuery(q).toLowerCase();
    if (t) pool = pool.filter(i => i.name.toLowerCase().includes(t));
    // The list scrolls; a 20-row cap hid the rest of the catalogue (Wild
    // showed 20 of 39 items) with nothing saying more existed.
    return pool;
  }, [allItems, slot, q]);

  if (!open) {
    // Every empty slot has one; name the slot so they don't all read "+ Add".
    return h('button', { className: 'loadout-add-btn', ref: addBtnRef, 'aria-label': `Add an item to the ${slot} slot`, onClick: () => setOpen(true) }, '+ Add');
  }
  // Escape closes the picker from its items and Cancel too, not only the filter box.
  return h('div', { className: 'loadout-picker', ref: boxRef, onKeyDown: e => {
    if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); return; }
    // Up / Down step through the filter box and the items (Home / End from an
    // item): Down from the filter did nothing and, on an item, scrolled the
    // list away from the focused row instead of moving to the next one.
    if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const box = e.currentTarget;
    const stops = [box.querySelector('input'), ...box.querySelectorAll('.loadout-picker-item')];
    const at = stops.indexOf(document.activeElement);
    if (at < 0) return;
    let to = null;
    if (e.key === 'ArrowDown') to = Math.min(at + 1, stops.length - 1);
    else if (e.key === 'ArrowUp') to = Math.max(at - 1, 0);
    else if ((e.key === 'Home' || e.key === 'End') && at > 0) to = e.key === 'Home' ? 1 : stops.length - 1;
    if (to == null) return;
    e.preventDefault();
    stops[to].focus();
  } },
    // Audit fix — aria-label was a stale "Filter loadouts" copy-paste
    // from the Discover search box. This input filters the ITEM pool for
    // a specific clothing slot, so a screen-reader user heard the wrong
    // thing. Name it after what it actually does.
    h('input', { className: 'price-input', autoFocus: true, 'aria-label': `Filter ${slot} items`, placeholder: 'Filter…', value: q,
      onChange: e => setQ(e.target.value),
      // Escape closes JUST the picker (matches the rename drawer). stopPropagation
      // keeps the InfoModal's document-level Escape from closing the whole
      // /loadout page when the user only meant to back out of item-pick.
      onKeyDown: e => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); } },
      style: { width: '100%', marginBottom: 6 } }),
    h('div', { className: 'loadout-picker-list' },
      // Audit fix — when the catalogue pool fetch failed, `allItems` is
      // empty for every slot. Without a hint the list rendered blank and
      // read as "no items exist". Surface the load failure instead.
      // Kept mounted as a status region so "No items match." is read out
      // when the filter empties the list; it holds nothing (and takes no
      // space) while items show.
      h('div', { role: 'status' }, filtered.length === 0 && h('div', {
        style: { padding: 10, fontSize: 11, color: poolErr ? 'var(--red)' : 'var(--text-muted)' }
      },
        poolErr
          ? "Couldn't load items — check your connection and reopen the loadout."
          : poolLoaded ? 'No items match.' : 'Loading items…')),
      filtered.map(it => h('div', {
        key: it.id, className: 'loadout-picker-item',
        // The second click of a double click is not another pick.
        onClick: (e) => { if (e.detail > 1) return; pick(it.id); },
        role: 'button',
        tabIndex: 0,
        // Same no-listing rule as the visible price cell, which shows a dash.
        'aria-label': `Add ${it.name} to the ${slot} slot (${parseFloat(it.lowestPrice) > 0 ? fmt(it.lowestPrice) : 'no listings'})`,
        onKeyDown: (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (!e.repeat) pick(it.id);
          }
        }
      },
        h('span', { style: { fontSize: 16 } }, ({Hats:'◈',Jackets:'▲',Shirts:'■',Pants:'▮',Gloves:'◉',Boots:'▼',Accessories:'◆',Workshop:'❖'})[it.category] || '—'),
        h('span', { style: { fontSize: 12, flex: 1, minWidth: 0 } }, it.name),
        h('span', { style: { fontSize: 11, color: (parseFloat(it.lowestPrice) > 0 ? 'var(--accent)' : 'var(--text-muted)'), fontFamily: "'Roboto Mono', 'JetBrains Mono', monospace" } },
          parseFloat(it.lowestPrice) > 0 ? fmt(it.lowestPrice) : '—')
      ))
    ),
    // Every open picker has one; name the slot so they don't all read "Cancel".
    h('button', { className: 'loadout-add-btn', style: { marginTop: 6 }, 'aria-label': `Cancel adding to the ${slot} slot`, onClick: () => setOpen(false) }, 'Cancel')
  );
}

// ── Notifications (full feed) ───────────────────────────────────
// Mark all read, Mark as unread and Delete are raw fetches: read the server's
// reason the way writeJson does, so a rate-limited press says how long to wait
// instead of "try again" (which failed again), as Mark visible read already did.
async function notifWriteError(r) {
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
const NOTIF_OFFLINE = { error: 'Check your connection and try again.' };
export function NotificationsModal({ onClose, me }) {
  // Grouped-by-day rendering with a Today / Yesterday / date-label header per
  // section and an unread-only filter. Mirrors the way CSFloat (and Slack)
  // organise high-volume feeds so scanning a week of notifications is fast.
  const [data, setData] = useState({ items: [], unread: 0 });
  // The filters live in the URL too (effect below), so Back from a
  // notification's target lands on the list as it was left.
  const initQs = (() => { try { return new URLSearchParams(window.location.search); } catch (_) { return new URLSearchParams(); } })();
  const kindFromQs = (qs) => {
    const t = (qs.get('kind') || '').toUpperCase();
    return ['TRADES', 'AUCTIONS', 'OFFERS', 'MATCHES', 'WALLET', 'OTHER'].includes(t) ? t : 'ALL';
  };
  const [filter, setFilter] = useState(initQs.get('show') === 'unread' ? 'UNREAD' : 'ALL');
  const [typeFilter, setTypeFilter] = useState(() => kindFromQs(initQs));
  const [search, setSearch] = useState(() => (initQs.get('find') || '').slice(0, 100));
  // What the list is searched for: inner runs of spaces as one, and zero-width
  // characters dropped, as in the market search. A title pasted with a
  // trailing U+200B matched nothing, and one alone read "No notifications match".
  const searchQ = search.replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim().replace(/\s+/g, ' ');
  // A link to this page (the bell's View all, the account menu, the footer)
  // keeps it mounted: follow the new URL's filters instead of keeping the old
  // ones under a bare /notifications.
  useEffect(() => {
    const onPop = () => {
      if (!/^\/notifications\/?$/.test(window.location.pathname)) return;
      let qs;
      try { qs = new URLSearchParams(window.location.search); } catch (_) { return; }
      setFilter(qs.get('show') === 'unread' ? 'UNREAD' : 'ALL');
      setTypeFilter(kindFromQs(qs));
      setSearch((qs.get('find') || '').slice(0, 100));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const put = (k, v) => { if (v) qs.set(k, v); else qs.delete(k); };
      put('show', filter === 'UNREAD' ? 'unread' : '');
      put('kind', typeFilter !== 'ALL' ? typeFilter.toLowerCase() : '');
      put('find', search.trim() ? search : '');
      const next = qs.toString();
      const url = window.location.pathname + (next ? '?' + next : '');
      if (url !== window.location.pathname + window.location.search) window.history.replaceState(window.history.state, '', url);
    } catch (_) { /* no URL API: the filters just are not kept */ }
  }, [filter, typeFilter, search]);
  // Where focus goes when the control that had it unmounts (the empty
  // states' buttons, Clear read once nothing read is left).
  const searchRef = useRef(null);
  // Once used, the search box and type chips stay: they were shown only while
  // a search or type was on (or the list was long enough), so clearing the
  // box or picking All under a short list took them away with focus in them.
  const [searchKept, setSearchKept] = useState(false);
  const [chipsKept, setChipsKept] = useState(false);
  const allBtnRef = useRef(null);
  const allChipRef = useRef(null);
  const markAllRef = useRef(null);
  // Audit fix — `load()` had no try/catch, and `data` starts as an
  // empty {items:[],unread:0}, so a rejected fetchNotifications() left
  // the modal showing the "You're all caught up / Quiet so far" empty
  // state — a failure disguised as success. `loading` gates a spinner
  // on first load; `loadErr` flips on a throw so the render shows an
  // error + Retry instead of the deceptive empty state.
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState(false);
  // Retry unmounts with the error panel: focus the All filter, or the new
  // Retry if the reload fails again, instead of <body>.
  const retryRef = useRef(null);
  const retryFocusRef = useRef(false);
  useEffect(() => {
    if (loading || !retryFocusRef.current) return;
    retryFocusRef.current = false;
    (loadErr ? retryRef : allBtnRef).current?.focus();
  }, [loading, loadErr]);
  // Only the latest reload may land: a slow one started before a delete or
  // mark-read (the bell's reload) brought the old rows back after it.
  const loadSeqRef = useRef(0);
  // A reload that fails under a row action (Delete, Mark as unread, a new-tab
  // open under Unread) or with focus in the list swaps the list for the error
  // panel: focus fell to the page. Set here, read once the panel is drawn.
  const errFocusRef = useRef(false);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoadErr(false);
    const failed = () => {
      const a = document.activeElement;
      errFocusRef.current = !!pendingFocusRef.current || !!(a && a.closest && a.closest('.notif-feed'));
      setLoadErr(true);
    };
    try {
      // fetchNotifications never throws — it returns {error:true} on an HTTP
      // error / network drop. Detect that explicitly so the error + Retry UI
      // shows instead of a deceptive "all caught up" empty state.
      const res = await fetchNotifications();
      if (seq !== loadSeqRef.current) return;
      if (res && res.error) failed();
      else {
        setData(res);
        // Every mutation on this page reloads through here: let the nav
        // bell, tab title and favicon re-read the count now, not 25s later.
        try { window.dispatchEvent(new Event('sb:notifications-changed')); } catch (_) {}
      }
    } catch (_) {
      if (seq === loadSeqRef.current) failed();
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, []);
  // Rows marked read from the nav bell (opening it, Mark all read, a
  // click) used to stay unread here until a reload.
  useEffect(() => {
    const onBell = e => { if (e && e.detail && e.detail.from === 'bell') load(); };
    window.addEventListener('sb:notifications-changed', onBell);
    return () => window.removeEventListener('sb:notifications-changed', onBell);
  }, [load]);
  // Signed out (in another tab too): drop this account's rows and count, so
  // the next account to sign in here sees its own feed load, not these.
  useEffect(() => {
    if (me) { load(); return; }
    loadSeqRef.current++;
    setData({ items: [], unread: 0 }); setLoadErr(false); setLoading(true);
  }, [me, load]);

  // Batch 635 — filter-aware "Mark all read". When the user has
  // narrowed the list via type-filter / unread-only / search, the
  // click should only mark the rows they can actually see — otherwise
  // a user filtering to "Trades" and clicking "Mark all read" silently
  // wipes unread rows in every other bucket too. Full view (no filter)
  // still uses the cheap single-endpoint `/read-all`.
  // Double-click latch: both clicks would count the same unread rows,
  // post twice and stack two "Marked N read" toasts.
  const clearBusyRef = useRef(false);
  // Per-row latch for Mark as unread / Delete: the row stays until the
  // reload lands, so a double-click sent the request twice.
  const rowBusyRef = useRef(new Set());
  // A row action that removes its own button sets this; it runs once the
  // reloaded list has rendered.
  const pendingFocusRef = useRef(null);
  // ...onto its Retry, as the Retry button's own failed reload does.
  useEffect(() => {
    if (!loadErr || !errFocusRef.current) return;
    errFocusRef.current = false;
    pendingFocusRef.current = null;
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    retryRef.current?.focus();
  }, [loadErr]);
  useEffect(() => {
    const f = pendingFocusRef.current;
    if (!f) return;
    pendingFocusRef.current = null;
    // Only focus that fell with the removed row or button: the reload may
    // answer after the user moved on to the search box or another row.
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    f();
  }, [data]);
  const clear = async () => {
    if (clearBusyRef.current) return;
    clearBusyRef.current = true;
    try { await clearOnce(); } finally { clearBusyRef.current = false; }
  };
  // Rows just marked read show as read at once: the reload lands later, and
  // a second press before it counted them again ("Marked 3 read" twice).
  const showRead = (ids) => setData(prev => {
    const only = ids ? new Set(ids) : null;
    let n = 0;
    const items = prev.items.map(row => (!row.read && (!only || only.has(row.id))) ? (n++, { ...row, read: true }) : row);
    return { ...prev, items, unread: only ? Math.max(0, (prev.unread || 0) - n) : 0 };
  });
  const clearOnce = async () => {
    const filterActive = (filter === 'UNREAD') || (typeFilter !== 'ALL') || (searchQ.length > 0) || mutedSet.size > 0;
    if (filterActive) {
      const ids = groups.flatMap(g => g.items).filter(n => !n.read).map(n => n.id);
      if (ids.length === 0) { load(); return; }
      const res = await markNotificationsReadBatch(ids);
      // markNotificationsReadBatch goes through writeJson — a failed
      // request returns `{error, code}` with no `flipped` field. The
      // old fallback `: ids.length` then printed a green "Marked N
      // read" toast on a request that actually failed. Detect the
      // error shape and surface it instead, mirroring the full-view
      // branch below.
      if (res && (res.error || res.code)) {
        toast(failedWrite(`mark ${ids.length} notification${ids.length === 1 ? '' : 's'} read`, res), 'err');
        load();
        return;
      }
      const n = (res && typeof res.flipped === 'number') ? res.flipped : ids.length;
      showRead(ids);
      if (n > 0) toast(`Marked ${n} notification${n === 1 ? '' : 's'} read.`, 'ok');
    } else {
      // Mirror the filtered branch — full-view "Mark all read" was silent,
      // leaving the user to scan the list to verify the click landed.
      // Snapshot the visible unread count BEFORE the call so we can
      // print a concrete number; backend `markAllRead` is `void`.
      // The feed loads the newest 100 rows only; the server's unread count
      // covers every row /read-all marks ("Marked 100" after 140 went read).
      const loadedUnread = groups.flatMap(g => g.items).filter(n => !n.read).length;
      const visibleUnread = Number.isFinite(data.unread) ? Math.max(data.unread, loadedUnread) : loadedUnread;
      // Audit fix — markAllNotificationsRead() is a RAW fetch (not the
      // never-throwing writeJson), so a network failure rejects the
      // promise. Without this try/catch the rejection escaped the click
      // handler unhandled: the user clicked "Mark all read" offline and
      // got no toast, no error, nothing. The filtered branch above uses
      // markNotificationsReadBatch (writeJson — safe); this branch was
      // the outlier. Mirror the per-row mark-unread/delete handlers.
      let res;
      try {
        res = await markAllNotificationsRead();
      } catch (_) {
        toast(failedWrite('mark all notifications read', NOTIF_OFFLINE), 'err');
        load();
        return;
      }
      if (res && res.ok === false) { toast(failedWrite('mark all notifications read', await notifWriteError(res)), 'err'); load(); return; }
      showRead(null);
      if (visibleUnread > 0) toast(`Marked ${visibleUnread} notification${visibleUnread === 1 ? '' : 's'} read.`, 'ok');
    }
    load();
  };
  // Batch 636 — filter-aware "Clear read". When a filter is active,
  // only the visible-and-read rows get deleted; the rest of the
  // inbox stays untouched. No confirm when scoped because the scope
  // itself is the safeguard (the user can see exactly which rows
  // will go away). Full-view still gets the confirm — deleting every
  // read row across every bucket is a bigger commitment.
  // Same latch as Mark all read: the filtered branch has no confirm, so a
  // double-click posted delete-batch twice and stacked two toasts.
  const clearReadBusyRef = useRef(false);
  const clearRead = async (e) => {
    if (clearReadBusyRef.current) return;
    clearReadBusyRef.current = true;
    // Clear read hides itself once no read row is left; keep focus in the toolbar.
    const btn = e && e.currentTarget;
    pendingFocusRef.current = () => { if (btn && !btn.isConnected) (markAllRef.current || allBtnRef.current)?.focus(); };
    try { await clearReadOnce(); } finally { clearReadBusyRef.current = false; }
  };
  const clearReadOnce = async () => {
    const filterActive = (filter === 'UNREAD') || (typeFilter !== 'ALL') || (searchQ.length > 0) || mutedSet.size > 0;
    if (filterActive) {
      const ids = groups.flatMap(g => g.items).filter(n => n.read).map(n => n.id);
      if (ids.length === 0) { load(); return; }
      const res = await deleteNotificationsBatch(ids);
      // deleteNotificationsBatch goes through writeJson — a failed
      // request returns `{error, code}` with no `deleted` field, so
      // the old `: ids.length` fallback printed a false "Deleted N"
      // success toast. Surface the error instead, matching the
      // full-view branch below.
      if (res && (res.error || res.code)) {
        toast(failedWrite(`delete ${ids.length} read notification${ids.length === 1 ? '' : 's'}`, res), 'err');
        load();
        return;
      }
      const n = (res && typeof res.deleted === 'number') ? res.deleted : ids.length;
      if (n > 0) toast(`Deleted ${n} read notification${n === 1 ? '' : 's'}.`, 'ok');
      load();
      return;
    }
    if (!confirm('Delete every read notification? Unread rows stay.')) return;
    // Pre-fix: full-view "Clear read" was silent. The endpoint already
    // returns `{deleted: N}`; surface it like the filtered branch does.
    const res = await clearReadNotifications();
    const n = (res && typeof res.deleted === 'number')
      ? res.deleted
      : (res && (res.error || res.code))
          ? -1
          : 0;
    if (n < 0) { toast(failedWrite('delete your read notifications', res), 'err'); load(); return; }
    if (n > 0) toast(`Deleted ${n} read notification${n === 1 ? '' : 's'}.`, 'ok');
    load();
  };
  // Click → mark read, then navigate. Server-supplied `path` wins; otherwise
  // fall back to a (kind, refId) map so older notifications written before
  // V13 still drill down to something useful.
  const open = async (n, newTab) => {
    if (!n.read) {
      // Batch 776 — optimistic in-state flip + unread count decrement
      // so the NotificationsModal row dims instantly on click, not 25s
      // later when the next poll lands. Mirrors the NotificationBell
      // optimistic update (batch 775).
      setData(prev => ({
        items:  (prev?.items || []).map(row => row.id === n.id ? { ...row, read: true } : row),
        unread: Math.max(0, (prev?.unread || 0) - 1)
      }));
    }
    // Go at once: waiting on the write held the click, and an answer that
    // came after the user had moved on pulled them to this target anyway.
    // Resolves to why the mark-read failed (null when it landed), so a list
    // that stays here can say so: the row went read, then quietly came back
    // unread on the reload.
    const marked = n.read ? null : markNotificationRead(n.id)
      .then(r => (r && r.ok === false) ? notifWriteError(r).then(e => e || {}) : null, () => NOTIF_OFFLINE)
      .then(err => { try { window.dispatchEvent(new Event('sb:notifications-changed')); } catch (_) {} return err; });
    const markFailed = async () => {
      const err = await marked;
      if (err) toast(failedWrite(`mark "${n.title || 'notification'}" read`, err), 'err');
    };
    let target = n.path || kindFallbackPath(n.kind, n.refId);
    // Batch 744 — append `?highlight=<tradeId>` for TRADE_* notifications
    // so the Trades tab scrolls the right row into view + flashes it.
    // refId is the trade id for all TRADE_*. Skipped when the path
    // already carries a highlight or doesn't route to the trades tab
    // (e.g. legacy paths). TRADE_MESSAGE is excluded because it carries
    // its own `?openChat=<id>` deep-link (batch 588).
    if (target && n.kind && typeof n.kind === 'string'
        && n.kind.toUpperCase().startsWith('TRADE_')
        && n.kind.toUpperCase() !== 'TRADE_MESSAGE'
        && n.refId && !target.includes('highlight=')
        && target.includes('tab=trades')) {
      target += (target.includes('?') ? '&' : '?') + 'highlight=' + n.refId;
    }
    // Ctrl/Cmd/Shift-click (or Ctrl/Cmd/Shift+Enter) opens the target in a
    // new tab, as the item and loadout rows do: it replaced this page instead.
    // The list stays here, so re-read it once the mark-read lands.
    if (target && newTab) {
      // Under Unread the row leaves the list as it goes read: hand focus to
      // the next row (or the one above), not to the page.
      if (filter === 'UNREAD' && !n.read) {
        const allRows = [...document.querySelectorAll('.notif-feed-row')];
        const at = allRows.indexOf(document.activeElement && document.activeElement.closest && document.activeElement.closest('.notif-feed-row'));
        if (at >= 0) {
          const neighbours = [allRows[at + 1], allRows[at - 1]];
          pendingFocusRef.current = () => {
            const r = neighbours.find(r => r && r.isConnected);
            (r ? r.querySelector('[role="button"]') : allBtnRef.current)?.focus();
          };
        }
      }
      window.open(target, '_blank', 'noopener'); await markFailed(); load(); return;
    }
    // The route change unmounts this page; calling onClose() first pushed
    // /market in between, so Back from the target skipped /notifications.
    if (target) navigate(target);
    else { await markFailed(); load(); }
  };

  // Type filter — groups related kinds into five buckets the user can
  // reason about: Trades (TRADE_*), Auctions (AUCTION_*), Offers
  // (OFFER_*), Wallet (DEPOSIT_/WITHDRAWAL_/ADMIN_CREDIT/etc), Other.
  const typeOf = (kind) => {
    const k = (kind || '').toUpperCase();
    if (k.startsWith('TRADE_') || k === 'ITEM_PURCHASED') return 'TRADES';
    if (k.startsWith('AUCTION_'))                          return 'AUCTIONS';
    if (k.startsWith('OFFER_') || k === 'BUY_ORDER_FILLED' || k === 'BUY_ORDER_EXPIRED') return 'OFFERS';
    if (k === 'DEPOSIT_COMPLETE' || k === 'DEPOSIT_EXPIRED' || k.startsWith('WITHDRAWAL_') ||
        k === 'ADMIN_CREDIT' || k === 'ADMIN_DEBIT' || k === 'CSR_CREDIT' ||
        k === 'DISPUTE_CLEARED' || k === 'REFUND_ISSUED' ||
        k === 'CHARGEBACK_OPENED') return 'WALLET';
    if (k === 'LISTING_MATCH' || k === 'WATCHLIST_PRICE_DROP' ||
        k === 'NEW_LISTING_FROM_SELLER' || k === 'PRICE_DROPPED') return 'MATCHES';
    // CART_ITEM_SOLD ("an item in your cart sold to someone else") is an
    // operational "you lost it" alert, not discovery noise — keep it OUT
    // of MATCHES so muting discovery notifications can't silently hide it.
    return 'OTHER';
  };

  // Read mute list once per render — typeFilter / filter changes trigger
  // the useMemo, and localStorage reads are cheap. The muted set hides
  // categories the user has opted out of entirely (Settings → Mute
  // notification types).
  const mutedSet = (() => {
    try { return new Set(JSON.parse(localStorage.getItem('sb_mute_kinds') || '[]')); }
    catch { return new Set(); }
  })();
  const mutedKey = [...mutedSet].sort().join(',');
  // A mute changed in Settings (this tab or another) repaints the list.
  const [, setMuteTick] = useState(0);
  useEffect(() => {
    const onStorage = (e) => { if (e.key === 'sb_mute_kinds' || e.key === null) setMuteTick(t => t + 1); };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Group items by local-calendar day and label each bucket.
  const groups = useMemo(() => {
    const muteFiltered = mutedSet.size > 0
      ? data.items.filter(n => !mutedSet.has(typeOf(n.kind)))
      : data.items;
    const base = filter === 'UNREAD' ? muteFiltered.filter(n => !n.read) : muteFiltered;
    const typed = (typeFilter === 'ALL') ? base : base.filter(n => typeOf(n.kind) === typeFilter);
    const q = searchQ.toLowerCase();
    const source = q.length === 0 ? typed : typed.filter(n =>
      (n.title || '').toLowerCase().includes(q) ||
      (n.body  || '').toLowerCase().includes(q));
    const buckets = {};
    source.forEach(n => {
      const d = new Date(n.createdAt);
      const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
      if (!buckets[key]) buckets[key] = { day: d, items: [] };
      buckets[key].items.push(n);
    });
    return Object.entries(buckets)
      .sort(([a], [b]) => (a < b ? 1 : -1))
      .map(([k, v]) => ({ key: k, day: v.day, items: v.items }));
  }, [data.items, filter, typeFilter, searchQ, mutedKey]);

  const count = groups.reduce((s, g) => s + g.items.length, 0);
  // Muted rows are hidden from the list, so the title and chips count
  // only what can be shown (the bell badge already does the same).
  const shownItems = mutedSet.size > 0
    ? data.items.filter(n => !mutedSet.has(typeOf(n.kind)))
    : data.items;
  // With mutes the count comes from the loaded rows, which the server caps
  // at 100; when that cap is hit there may be more unread, so say "N+".
  // ...but not when the server's unread count shows every unread row is
  // loaded: 100 read rows under a mute read "0+ unread".
  const moreUnread = data.items.length >= 100
    && !(Number.isFinite(data.unread) && data.unread <= data.items.filter(n => !n.read).length);
  const shownUnread = mutedSet.size > 0
    ? shownItems.filter(n => !n.read).length + (moreUnread ? '+' : '')
    : (Number.isFinite(data.unread) ? data.unread.toLocaleString() : data.unread);

  if (!me) return h(InfoModal, { title: 'Notifications', onClose },
    h(SignInNeededEmptyState, { what: 'your notifications' }));

  return h(InfoModal, { title: (loading || loadErr) ? 'Notifications' : `Notifications · ${shownUnread} unread`, onClose },
    // Batch 769 — muted-kinds banner. When the user has muted specific
    // notification categories via Settings, surface a concise "X types
    // muted · manage" line so they're not confused about a quiet bell
    // or missing events. Hidden when nothing is muted.
    mutedSet.size > 0 && h('div', {
      style: {
        marginBottom: 10, padding: '8px 12px', fontSize: 11,
        background: 'rgba(96,165,250,0.08)',
        border: '1px solid rgba(96,165,250,0.25)',
        borderRadius: 8, color: 'var(--text-secondary)',
        display: 'flex', alignItems: 'center', gap: 10
      }
    },
      h('span', null,
        h('strong', null, `${mutedSet.size} notification type${mutedSet.size === 1 ? '' : 's'} muted`),
        ' — muted rows are hidden from this view.'),
      h('a', {
        href: paths.settings ? paths.settings() : '/settings',
        style: { marginLeft: 'auto', color: 'var(--accent)', fontWeight: 700, textDecoration: 'none', fontSize: 11 }
      }, 'Manage', h('span', { 'aria-hidden': 'true' }, ' →'))
    ),
    // Named groups: both rows start with an "All" toggle.
    h('div', { role: 'group', 'aria-label': 'Read status', style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' } },
      h('button', { className: `offer-tab ${filter === 'ALL' ? 'active' : ''}`, 'aria-pressed': filter === 'ALL', ref: allBtnRef, onClick: () => setFilter('ALL') },
        'All ', !(loading || loadErr) && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, shownItems.length + (data.items.length >= 100 ? '+' : ''))),
      h('button', { className: `offer-tab ${filter === 'UNREAD' ? 'active' : ''}`, 'aria-pressed': filter === 'UNREAD', onClick: () => setFilter('UNREAD') },
        'Unread ', !(loading || loadErr) && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, shownUnread)),
      h('div', { style: { flex: 1 } }),
      data.items.length > 0 && (() => {
        // Batch 635 — dynamic label: when a filter is active, show the
        // visible-unread count so the user knows the click is scoped.
        const filterActive = (filter === 'UNREAD') || (typeFilter !== 'ALL') || (searchQ.length > 0) || mutedSet.size > 0;
        const visibleUnread = filterActive ? groups.flatMap(g => g.items).filter(n => !n.read).length : 0;
        return h('button', {
          className: 'btn btn-ghost',
          style: { border: '1px solid var(--border)', padding: '6px 12px', fontSize: 11 },
          ref: markAllRef,
          onClick: clear,
          title: filterActive
            ? 'Only the notifications currently visible on the page will be marked read. Clear filters to mark everything.'
            : 'Mark every unread notification read.'
        }, filterActive
          ? (visibleUnread > 0 ? `Mark visible read (${visibleUnread})` : 'Mark visible read')
          : 'Mark all read');
      })(),
      // Hidden under the Unread filter: no read row is visible there, so
      // "Clear visible read" had nothing to clear.
      filter !== 'UNREAD' && data.items.filter(n => n.read).length > 0 && (() => {
        // Batch 636 — dynamic label mirrors the Mark-visible-read button:
        // when a filter is active, the count shows only the visible-and-
        // read rows so the user knows exactly what's about to be deleted.
        const filterActive = (filter === 'UNREAD') || (typeFilter !== 'ALL') || (searchQ.length > 0) || mutedSet.size > 0;
        const visibleRead = filterActive ? groups.flatMap(g => g.items).filter(n => n.read).length : 0;
        return h('button', {
          className: 'btn btn-ghost',
          style: { border: '1px solid var(--border)', padding: '6px 12px', fontSize: 11 },
          onClick: clearRead,
          title: filterActive
            ? 'Only the read notifications currently visible on the page will be deleted. Clear filters to clean up everything.'
            : 'Delete every already-read notification.'
        }, filterActive
          ? (visibleRead > 0 ? `Clear visible read (${visibleRead})` : 'Clear visible read')
          : 'Clear read');
      })()
    ),
    // Kept while a search is on, so a delete that drops the list to 5 rows
    // doesn't hide the box that is still filtering it.
    (data.items.length > 5 || search || searchKept) && h('div', { style: { marginBottom: 12 } },
      h('input', {
        className: 'price-input',
        style: { width: '100%', fontSize: 12 },
        'aria-label': 'Search notifications',
        placeholder: 'Search notifications…',
        value: search,
        ref: searchRef,
        onFocus: () => setSearchKept(true),
        onChange: e => setSearch(e.target.value),
        // Escape clears the search, as in the Help Center and FAQ boxes.
        onKeyDown: e => { if (e.key === 'Escape' && search) { e.preventDefault(); setSearch(''); } }
      })
    ),
    (data.items.length > 3 || typeFilter !== 'ALL' || chipsKept) && h('div', { role: 'group', 'aria-label': 'Notification type', onFocus: () => setChipsKept(true), style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 } },
      [
        { id: 'ALL',      label: 'All' },
        { id: 'TRADES',   label: 'Trades' },
        { id: 'AUCTIONS', label: 'Auctions' },
        { id: 'OFFERS',   label: 'Offers' },
        { id: 'MATCHES',  label: 'Matches' },
        { id: 'WALLET',   label: 'Wallet' },
        { id: 'OTHER',    label: 'Other' }
      ].map(opt => {
        // Count what the list can show: muted types are filtered out of it,
        // so counting them offered a "Matches · 7" chip that opened empty.
        const c = opt.id === 'ALL' ? shownItems.length + (data.items.length >= 100 ? '+' : '') : shownItems.filter(n => typeOf(n.kind) === opt.id).length;
        return h('button', {
          key: opt.id,
          className: `wallet-tx-filter-chip ${typeFilter === opt.id ? 'active' : ''}`,
          'aria-pressed': typeFilter === opt.id,
          ref: opt.id === 'ALL' ? allChipRef : undefined,
          onClick: () => setTypeFilter(opt.id),
          // No counts until the list loads, as on All / Unread: a ?kind= link
          // drew every chip "· 0" and disabled, the selected one too.
          // ...nor the selected one once a delete empties it: it went dim and
          // unclickable while still filtering the list.
          disabled: !(loading || loadErr) && c === 0 && opt.id !== 'ALL' && opt.id !== typeFilter
        }, (loading || loadErr) ? opt.label : `${opt.label} · ${c}`);
      })
    ),
    // Read the narrowed count out: a search or filter changed the list
    // under the controls with nothing said.
    !(loading || loadErr) && h('div', { className: 'visually-hidden', role: 'status', 'aria-atomic': 'true' },
      (filter === 'UNREAD' || typeFilter !== 'ALL' || searchQ)
        ? `${count.toLocaleString()} notification${count === 1 ? '' : 's'} shown` : ''),
    loadErr
      /* Audit fix — fetchNotifications() rejected. Without this branch
         the empty `data` fell through to the "all caught up / Quiet so
         far" empty state, so a failure read as success. Show a real
         error with a Retry that re-runs load(). */
      ? h('div', { className: 'empty-inline', role: 'alert' },
          h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'error_outline', size: 26 })),
          h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
            "Couldn't load notifications"),
          h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 360, margin: '0 auto 14px' } },
            'Your notification feed failed to load. Check your connection and try again.'),
          // Show the loading rows while it retries, not "Quiet so far".
          h('button', { className: 'btn btn-accent', ref: retryRef, onClick: () => { retryFocusRef.current = true; setLoading(true); load(); } }, 'Retry'))
      : (loading && count === 0)
      /* First load still in flight: skeleton feed rows in the existing
         skeleton classes, laid out like the loaded rows (icon, title, body,
         time), instead of a lone spinner or a flash of "Quiet so far". */
      ? h('div', { role: 'status', 'aria-label': 'Loading notifications', 'data-testid': 'notifications-skeleton' },
          // Stand-ins for the search box and type chips, which show once
          // there are more than a handful of notifications, so the rows
          // land where the skeleton rows were.
          // Not when the real ones already show (a ?find= or ?kind= link):
          // the page drew the box and chips twice.
          !(data.items.length > 5 || search || searchKept) && h('div', { style: { marginBottom: 12 } },
            h('div', { className: 'skeleton-thumb', style: { width: '100%', height: 36, aspectRatio: 'auto' } })),
          !(data.items.length > 3 || typeFilter !== 'ALL' || chipsKept) && h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 14 } },
            [66, 90, 95, 80, 93, 80, 76].map((w, i) =>
              h('div', { key: 'chip-' + i, className: 'skeleton-thumb', style: { width: w, height: 32, aspectRatio: 'auto' } }))),
          h('div', { className: 'notif-feed' },
            h('div', { className: 'notif-feed-day' }, h('div', { className: 'skeleton-thumb', style: { width: 60, height: 11, aspectRatio: 'auto' } })),
            Array.from({ length: 4 }).map((_, i) => h('div', { key: 'skl-' + i, className: 'notif-feed-row' },
              h('div', { className: 'notif-feed-icon' }, h('div', { className: 'skeleton-thumb', style: { width: '100%', height: '100%', aspectRatio: 'auto' } })),
              h('div', { style: { flex: 1, minWidth: 0, minHeight: 58 } },
                h('div', { className: 'skeleton-line skeleton-line-md' }),
                h('div', { className: 'skeleton-line' }),
                h('div', { className: 'skeleton-line skeleton-line-sm' }))))))
      : count === 0
      ? (() => {
          // Batch 916 — distinguish "never had a notification" from
          // "filter narrowed to zero". The unfiltered-zero state on
          // a brand-new account gets a richer explainer + CTAs to
          // the surfaces that actually produce notifications; the
          // filtered-zero states keep the tight message since the
          // user already knows what they have and is just adjusting
          // scope.
          // The picked type is one muted in Settings: its rows are hidden,
          // not missing. "No matches notifications" read as if there were none.
          const typeMutedLine = typeFilter !== 'ALL' && mutedSet.has(typeFilter)
            ? `${typeFilter.charAt(0) + typeFilter.slice(1).toLowerCase()} notifications are muted — unmute them in Settings to see them here.`
            : null;
          if (searchQ) {
            // Say which view was searched: under Unread or a type, read or
            // other-type rows can still match, and "No notifications match"
            // read as if none did.
            const scope = [filter === 'UNREAD' ? 'unread' : '', typeFilter !== 'ALL' ? typeFilter.toLowerCase() : ''].filter(Boolean).join(' ');
            return h('div', { className: 'empty-inline' },
              h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'search_off', size: 26 })),
              h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)', marginBottom: 10, overflowWrap: 'anywhere' } },
                `No ${scope ? scope + ' ' : ''}notifications match "`, h('strong', null, search.trim()), '".'),
              h('button', {
                className: 'btn btn-ghost',
                style: { border: '1px solid var(--border)' },
                // The button goes away with this state; keep focus in the
                // search box (or on the All filter if the box goes too).
                onClick: () => { setSearch(''); (data.items.length > 5 || searchKept ? searchRef : allBtnRef).current?.focus(); }
              }, 'Clear search'));
          }
          if (filter === 'UNREAD') {
            return h('div', { className: 'empty-inline' },
              h('div', { className: 'empty-icon', 'aria-hidden': 'true' }, '✓'),
              // Under a type filter there may be unread rows of other types.
              h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)', marginBottom: 10 } },
                typeMutedLine || (typeFilter !== 'ALL'
                  ? `No unread ${typeFilter.toLowerCase()} notifications in this view.`
                  : "You're all caught up — no unread notifications.")),
              h('button', {
                className: 'btn btn-ghost',
                style: { border: '1px solid var(--border)' },
                onClick: () => { setFilter('ALL'); allBtnRef.current?.focus(); }
              }, 'Show all'));
          }
          if (typeFilter !== 'ALL') {
            return h('div', { className: 'empty-inline' },
              h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'filter_list', size: 26 })),
              h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)', marginBottom: 10 } },
                typeMutedLine || `No ${typeFilter.toLowerCase()} notifications in this view.`),
              h('button', {
                className: 'btn btn-ghost',
                style: { border: '1px solid var(--border)' },
                onClick: () => { setTypeFilter('ALL'); (data.items.length > 3 || chipsKept ? allChipRef : allBtnRef).current?.focus(); }
              }, 'Clear type filter'));
          }
          return h('div', { className: 'empty-inline' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'notifications_off', size: 26 })),
            // Every loaded row is a muted type: the feed is not empty.
            h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
              data.items.length > 0 ? 'Only muted notifications' : 'Quiet so far'),
            h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', maxWidth: 420, margin: '0 auto 16px', lineHeight: 1.55 } },
              data.items.length > 0 ? 'Every notification you have is a type you muted. Unmute types in Settings to see them here.' : "Every trade move, bid update, offer, price-alert hit, and seller-follow ping lands here. List an item, place a bid, or watchlist something — the first notification shows up the moment it happens."),
            h('div', { style: { display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' } },
              h('a', { className: 'btn btn-accent', href: '/market', style: { padding: '10px 18px', fontWeight: 700 } }, 'Browse marketplace', h('span', { 'aria-hidden': 'true' }, ' →')),
              h('a', { className: 'btn btn-ghost', href: '/watchlist', style: { border: '1px solid var(--border)', padding: '10px 18px' } }, 'Open watchlist')
            )
          );
        })()
      : h('div', { className: 'notif-feed' },
          groups.map(g => h('div', { key: g.key },
            // A heading per day, so a screen reader can jump between days.
            // Labelled at render, not in the memo: a page left open past
            // midnight kept calling yesterday's rows "Today".
            h('div', { className: 'notif-feed-day', role: 'heading', 'aria-level': 2 }, dayLabel(g.day)),
            g.items.map(n => h('div', {
              key: n.id,
              className: `notif-feed-row ${n.read ? '' : 'unread'}`,
              // The second click of a double click is not another open: with
              // Ctrl/Shift held it opened the target in two new tabs.
              onClick: (e) => { if (e.detail > 1) return; open(n, e.metaKey || e.ctrlKey || e.shiftKey); }
            },
              // The glyph is a scan guide; the row's name already says what it is.
              h('div', { className: 'notif-feed-icon', 'aria-hidden': 'true' }, kindIcon(n.kind)),
              // Keyboard a11y: the text block is the "open" control. It used
              // to be the whole row, so the Mark-unread and Delete buttons sat
              // inside a role=button, where screen readers drop them.
              h('div', {
                style: { flex: 1, minWidth: 0 },
                role: 'button',
                tabIndex: 0,
                // The body says which item or buyer: two "New 5★ review" rows
                // otherwise read the same, as the bell rows used to.
                'aria-label': `${n.read ? '' : 'Unread. '}Open notification: ${n.title || n.kind || ''}${n.body ? '. ' + n.body : ''} — ${timeAgo(n.createdAt)}`,
                onKeyDown: (e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    // A held key repeats: a held Ctrl+Enter opened a new tab per repeat.
                    if (e.repeat) return;
                    open(n, e.key === 'Enter' && (e.metaKey || e.ctrlKey || e.shiftKey));
                  }
                }
              },
                h('div', { className: 'notif-feed-title', style: { overflowWrap: 'anywhere' } }, highlightMatch(n.title || '', searchQ)),
                n.body && h('div', { className: 'notif-feed-body', dir: 'auto' }, highlightMatch(n.body, searchQ)),
                h('div', { className: 'notif-feed-time' }, timeAgo(n.createdAt))
              ),
              !n.read && h('div', { className: 'notif-feed-dot' }),
              // Mark-as-unread / mark-as-read toggle (batch 365) — lets
              // a user defer handling ("I'll come back to this") without
              // losing the row. Only shown on READ rows (unread rows
              // already surface their unread state via the dot). Icon
              // flips to show what the click will DO, not the current
              // state: 📥 for mark-unread.
              n.read && h('button', {
                className: 'btn btn-ghost',
                style: {
                  padding: '4px 8px', fontSize: 13, opacity: 0.45,
                  border: '1px solid transparent', marginLeft: 4
                },
                title: 'Mark as unread',
                // Name the row: every row's buttons otherwise read the same.
                // ...and its body, like the row's open control: two rows
                // titled "New 5★ review" read the same otherwise.
                'aria-label': `Mark as unread: ${n.title || 'notification'}${n.body ? '. ' + n.body : ''}`,
                onClick: async (e) => {
                  e.stopPropagation();
                  // Pre-fix: errors here were swallowed and `load()` re-fetched
                  // the same data, so a server reject silently looked like a
                  // dead button. Now we surface non-2xx as a toast.
                  const key = 'unread:' + n.id;
                  if (rowBusyRef.current.has(key)) return;
                  rowBusyRef.current.add(key);
                  // This button only exists on read rows; once the row is
                  // unread, keep focus on the row's open control.
                  const btn = e.currentTarget;
                  const row = btn.closest('.notif-feed-row');
                  try {
                    try {
                      const { markNotificationUnread } = await import('./api.js');
                      const r = await markNotificationUnread(n.id);
                      // Name the row and the server's reason: several rows
                      // pressed in a row all failed as "Could not mark unread".
                      if (r && r.ok === false) toast(failedWrite(`mark "${n.title || 'notification'}" unread`, await notifWriteError(r)), 'err');
                    } catch (_) { toast(failedWrite(`mark "${n.title || 'notification'}" unread`, NOTIF_OFFLINE), 'err'); }
                    pendingFocusRef.current = () => { if (!btn.isConnected) row?.querySelector('[role="button"]')?.focus(); };
                    await load();
                  } finally { rowBusyRef.current.delete(key); }
                }
              }, '📥'),
              // Per-row dismiss. Hardest-to-mis-click target so use a
              // tiny ✕ with generous padding. stopPropagation so the
              // outer row's open() doesn't fire.
              h('button', {
                className: 'btn btn-ghost',
                style: {
                  padding: '4px 8px', fontSize: 14, opacity: 0.45,
                  border: '1px solid transparent', marginLeft: 4
                },
                title: 'Delete this notification',
                'aria-label': `Delete this notification: ${n.title || 'notification'}${n.body ? '. ' + n.body : ''}`,
                onClick: async (e) => {
                  e.stopPropagation();
                  // Pre-fix: errors swallowed; failed deletes silently no-oped
                  // because `load()` re-fetched the same row.
                  const key = 'delete:' + n.id;
                  if (rowBusyRef.current.has(key)) return;
                  rowBusyRef.current.add(key);
                  // The row goes away with its buttons; hand focus to the
                  // next row (or the previous one at the end of the list).
                  const btn = e.currentTarget;
                  const allRows = [...document.querySelectorAll('.notif-feed-row')];
                  const at = allRows.indexOf(btn.closest('.notif-feed-row'));
                  const neighbours = [allRows[at + 1], allRows[at - 1]];
                  try {
                    try {
                      const r = await deleteNotification(n.id);
                      if (r && r.ok === false) toast(failedWrite(`delete "${n.title || 'notification'}"`, await notifWriteError(r)), 'err');
                    } catch (_) { toast(failedWrite(`delete "${n.title || 'notification'}"`, NOTIF_OFFLINE), 'err'); }
                    // The last row leaves nothing below or above it: fall back to the All filter.
                    pendingFocusRef.current = () => {
                      if (btn.isConnected) return;
                      const r = neighbours.find(r => r && r.isConnected);
                      (r ? r.querySelector('[role="button"]') : allBtnRef.current)?.focus();
                    };
                    await load();
                  } finally { rowBusyRef.current.delete(key); }
                }
              }, '✕')
            ))
          ))
        ),
    // The server sends the newest 100 rows and keeps up to 500, so a full
    // page used to end mid-feed with nothing saying older ones exist.
    !loadErr && count > 0 && data.items.length >= 100 && h('div', {
      style: {
        padding: '8px 12px', marginTop: 12, fontSize: 12,
        color: 'var(--text-muted)',
        background: 'var(--bg-elevated, rgba(255,255,255,0.02))',
        border: '1px solid var(--border)', borderRadius: 6
      }
    }, `Showing your ${data.items.length} most recent notifications. Clear or delete read ones to see older ones.`)
  );
}

function dayLabel(d) {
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

// Kind-based routing fallback for notifications that don't carry a server
// `path`. Everything trade/purchase/wallet/support flows to the right tab so
// the click always lands on something meaningful.
function kindFallbackPath(kind, refId) {
  if (!kind) return '/profile';
  const k = kind.toUpperCase();
  if (k === 'DEPOSIT_COMPLETE' || k === 'DEPOSIT_EXPIRED' || k.startsWith('WITHDRAWAL_') ||
      k === 'ADMIN_CREDIT' || k === 'ADMIN_DEBIT' || k === 'CSR_CREDIT' ||
      k === 'DISPUTE_CLEARED' || k === 'REFUND_ISSUED') {
    return paths.wallet();
  }
  if (k === 'CHARGEBACK_OPENED') return '/admin?tab=disputes';
  if (k === 'CARD_TESTING_DETECTED') return '/admin?tab=users';
  if (k === 'CART_ITEM_SOLD') return paths.cart();
  if (k === 'PRICE_DROPPED') {
    // Price-drop on a cart / offered item. The service ships a real
    // path ("/item/:id") when the item id resolved; this fallback only
    // fires otherwise. refId is the LISTING id, not the item id, so
    // /item/refId would be wrong — route to the cart (the event's home)
    // instead of dead-ending on the generic profile page.
    return paths.cart();
  }
  if (k === 'FRAUD_SIGNAL_HIGH') return '/admin?tab=fraud';
  if (k === 'BUY_ORDER_FILLED' || k === 'BUY_ORDER_EXPIRED') return paths.buyorders();
  if (k === 'OFFER_RECEIVED' || k === 'OFFER_ACCEPTED' || k === 'OFFER_REJECTED' || k === 'OFFER_COUNTERED') {
    return paths.offers();
  }
  if (k === 'SUPPORT_REPLY' || k === 'TICKET_AUTO_RESOLVED') return paths.support();
  if (k === 'STEAM_INVENTORY') return paths.sell();
  if (k === 'REVIEW_RECEIVED' || k === 'REVIEW_REPLIED' || k === 'REVIEW_UPDATED' || k === 'REVIEW_DELETED') return '/profile/reviews';
  if (k === 'SELLER_FOLLOWED') return paths.mystall();
  if (k === 'BUY_ORDER_ON_YOUR_ITEM' || k === 'LISTING_UNDERCUT') return paths.mystall();
  if (k === 'LISTING_REMOVED') return paths.mystall();
  if (k === 'REPORT_ACTIONED' || k === 'REPORT_REVIEWED') return paths.profile();
  if (k === 'WATCHLIST_PRICE_DROP') {
    // Notification payload carries the item id in refId — drill into
    // the item detail so the user can act on the alert immediately.
    return refId ? ('/item/' + refId) : paths.watchlist();
  }
  if (k === 'NEW_LISTING_FROM_SELLER') {
    // path ships from the service layer already ("/item/:id" when the
    // item id was resolvable, null otherwise). Fall back to market.
    return paths.market();
  }
  if (k === 'LISTING_MATCH') {
    // Saved-search match. The service ships path="/item/:id" whenever
    // the listing's item id resolved; this fallback only fires when it
    // didn't. refId is the LISTING id (not item id), so drilling to
    // /item/refId would be wrong — route to the marketplace instead.
    return paths.market();
  }
  if (k === 'REVIEW_REMINDER') {
    // Deep-link to the seller's stall if we have it in refId; the
    // service layer ships the full /stall/:id path, so this branch
    // only fires when the path was dropped somehow.
    return paths.profile();
  }
  if (k.startsWith('AUCTION_') || k === 'ITEM_PURCHASED' || k.startsWith('TRADE_')) {
    // Trade-ish events all want the trades tab — auctions become trades
    // once won, buyers' purchases become trades immediately.
    return '/profile/trades';
  }
  if (k === 'ACCOUNT_BANNED' || k === 'ACCOUNT_UNBANNED') {
    return paths.profile();
  }
  return paths.profile();
}

function kindIcon(kind) {
  // Batch 1068 — notification icons editorial. Emoji glyphs (🛒, 🏆, 💬,
  // ⚡, 🤝, 📨, 🚫, 📭, 💰, ⏰, 🛎, 🛡, 🚨, 👥, 👋, 📢, 🎮, 👑, 🎧, ⏳,
  // 🔐, 🆕, 🚩, 👀, 📉, 🗑) out; neutral text markers in. Each category
  // of notification keeps a distinct shape so the icon is still a scan-
  // guide, but nothing reads as "fun emoji icon soup" on the list.
  const map = {
    // Trades ⇄
    ITEM_PURCHASED: '⇄', TRADE_VERIFIED: '✓', TRADE_OPENED: '⇄',
    TRADE_ACCEPTED: '✓', TRADE_SENT: '→', TRADE_CANCELLED: '✕',
    TRADE_DISPUTED: '⚠', TRADE_REQUESTED: '⇄',
    TRADE_MESSAGE: '"', TRADE_SELLER_NUDGE: '!', TRADE_SLOW_SELLER: '…',
    // Auctions ◆
    AUCTION_WON: '✓', AUCTION_SOLD: '$', AUCTION_LOST: '✕',
    AUCTION_OUTBID: '↑', AUCTION_ENDING: '◐', AUCTION_CANCELLED: '✕',
    AUCTION_EXPIRED_NO_BIDS: '—',
    // Offers ⇆
    OFFER_RECEIVED: '"', OFFER_ACCEPTED: '✓', OFFER_REJECTED: '✕', OFFER_COUNTERED: '⇄',
    // Buy orders ↗
    BUY_ORDER_FILLED: '↗', BUY_ORDER_EXPIRED: '—', LISTING_MATCH: '↗',
    // Wallet $
    DEPOSIT_COMPLETE: '$', DEPOSIT_EXPIRED: '—',
    WITHDRAWAL_COMPLETE: '$', WITHDRAWAL_REJECTED: '✕',
    CHARGEBACK_OPENED: '⚠', DISPUTE_CLEARED: '✓', REFUND_ISSUED: '↩',
    CARD_TESTING_DETECTED: '⚠',
    OPS_BOT_OFFLINE: '⚠', OPS_BOT_ONLINE: '✓', OPS_STRIPE_WEBHOOK: '⚠', OPS_STUCK_ESCROW: '⚠',
    ADMIN_CREDIT: '+', ADMIN_DEBIT: '−', CSR_CREDIT: '+',
    // Catalogue + misc
    CART_ITEM_SOLD: '$', FRAUD_SIGNAL_HIGH: '⚠',
    SELLER_FOLLOWED: '+',
    BUY_ORDER_ON_YOUR_ITEM: '↗', LISTING_UNDERCUT: '↓',
    WELCOME: '★', ADMIN_BROADCAST: '!', ADMIN_MESSAGE: '"',
    LOADOUT_DELETED: '✕',
    ACCOUNT_BANNED: '⚠', ACCOUNT_UNBANNED: '↩',
    STEAM_INVENTORY: '⇄',
    SUPPORT_REPLY: '"', TICKET_AUTO_RESOLVED: '—',
    LISTING_REMOVED: '⚠',
    REPORT_ACTIONED: '⚠', REPORT_REVIEWED: '◦',
    WATCHLIST_PRICE_DROP: '↓', NEW_LISTING_FROM_SELLER: '+', PRICE_DROPPED: '↓',
    // Reviews ★
    REVIEW_RECEIVED: '★', REVIEW_REMINDER: '★', REVIEW_REPLIED: '"',
    REVIEW_UPDATED: '★', REVIEW_DELETED: '✕',
    // Staff
    ADMIN_GRANTED: '+', ADMIN_REVOKED: '↓',
    CSR_GRANTED: '+',   CSR_REVOKED: '↓',
    TWOFA_RESET: '!'
  };
  return map[kind] || '•';
}

// ── Auction bid panel — embeds inside ItemModal for AUCTION listings ──
export function AuctionBidPanel({ listing, me, wallet, onPlaced }) {
  const [history, setHistory] = useState([]);
  const [amount, setAmount]   = useState('');
  const [maxAmount, setMax]   = useState('');
  const [busy, setBusy]       = useState(false);
  // Sync re-entrancy latch — submit() calls setBusy AFTER its await(placeBid),
  // so a rapid double-click fires the bid twice before the disable lands.
  // Auto-resets via the per-render busyRef sync after setBusy(false).
  const busyRef = useRef(busy); busyRef.current = busy;
  const [err, setErr]         = useState('');
  const [now, setNow]         = useState(Date.now());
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

  const load = useCallback(async () => {
    if (!listing?.id) return;
    const hist = await fetchBidHistory(listing.id);
    if (!mountedRef.current) return;
    setHistory(hist);
    // Poll the listing itself — its expiresAt and currentBid both
    // change server-side without a placeBid on this tab (remote
    // bidders, sweeper). Without this the panel showed stale data
    // until the user placed their own bid.
    try {
      const fresh = await (await import('./api.js')).fetchListingById(listing.id);
      if (!mountedRef.current) return;
      if (fresh && fresh.id === listing.id) {
        setLive(prev => {
          const prevExpires = prev?.expiresAt ?? listing.expiresAt;
          if (fresh.expiresAt != null && prevExpires != null &&
              fresh.expiresAt > prevExpires + 500) {
            // Soft-close extension detected. Flash the banner for 8s.
            setExtendedUntil(Date.now() + 8000);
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
              currentBidderId:   prev.currentBidderId,
              currentBidderName: prev.currentBidderName,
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
      const wellPastEnd = view?.expiresAt && (Date.now() > view.expiresAt + 15_000);
      return terminal && wellPastEnd;
    };

    // --- SSE stream ---------------------------------------------------
    let es = null;
    let sseAlive = false;
    let errCount = 0;
    let lastErrAt = 0;
    try {
      if (typeof window !== 'undefined' && 'EventSource' in window) {
        es = new window.EventSource(`/api/bids/stream/${encodeURIComponent(lid)}`);
        es.addEventListener('open', () => { sseAlive = true; });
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
                setExtendedUntil(Date.now() + 8000);
              }
              return {
                ...base,
                currentBid:        data.currentBid != null ? data.currentBid : base?.currentBid,
                currentBidderId:   data.currentBidderId   ?? base?.currentBidderId,
                currentBidderName: data.currentBidderName ?? base?.currentBidderName,
                bidCount:          data.bidCount          ?? base?.bidCount,
                expiresAt:         nextExpires,
                status:            data.status            ?? base?.status,
              };
            });
            // Bid-history list refresh — cheap and keeps the panel rows
            // in sync with the summary tick we just applied.
            fetchBidHistory(lid).then(rows => { if (alive) setHistory(rows); }).catch(() => {});
          } catch (_) { /* malformed event — ignore */ }
        });
        es.addEventListener('error', () => {
          sseAlive = false;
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
    const pickInterval = () => (sseAlive ? 60_000 : 8_000);
    let intervalId = setInterval(tick, pickInterval());
    // Re-evaluate the cadence periodically so we speed up if SSE dies
    // mid-session without a full remount.
    const cadenceId = setInterval(() => {
      clearInterval(intervalId);
      intervalId = setInterval(tick, pickInterval());
    }, 30_000);
    const onVis = () => { if (!document.hidden) tick(); };
    document.addEventListener('visibilitychange', onVis);

    return () => {
      alive = false;
      if (es) { try { es.close(); } catch (_) {} }
      clearInterval(intervalId);
      clearInterval(cadenceId);
      document.removeEventListener('visibilitychange', onVis);
    };
    // NOTE: deliberately NOT depending on live?.status/live?.expiresAt — the
    // EventSource is opened once per listing and lives the whole auction;
    // isTerminal() reads liveRef.current for the freshest state without a
    // teardown+reopen on every soft-close bid. (audit P2)
  }, [load, listing?.id]);

  // Tick every second for the countdown timer
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  if (!listing || listing.listingType !== 'AUCTION') return null;

  // Prefer the live-polled copy, but fall back to props for first paint.
  const view = live || listing;
  const remaining = view.expiresAt - now;
  // A seller-cancelled auction keeps its future end time but is no
  // longer ACTIVE; treat it as over so the bid form closes.
  const ended = remaining <= 0 || (!!view.status && view.status !== 'ACTIVE');
  const fmtTime = (ms) => {
    if (ms <= 0) return 'Ended';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400);
    const h_ = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    if (d > 0) return `${d}d ${h_}h ${m}m`;
    return `${String(h_).padStart(2,'0')}:${String(m).padStart(2,'0')}:${String(sec).padStart(2,'0')}`;
  };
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

  const submit = async () => {
    setErr('');
    if (!me) { setErr('Sign in to bid'); return; }
    if (moneyInputError(amount)) { setErr(moneyInputError(amount)); return; }
    const a = parseMoneyInput(amount);
    // Bids are typed and sent in USD (the inputs say so); the converted
    // figure is shown alongside for a viewer browsing in another currency.
    if (!a || a < parseFloat(minNext)) {
      setErr(`Minimum bid is $${minNext} USD` + (currencySymbol() !== '$' ? ` (≈ ${fmt(minNext)})` : ''));
      return;
    }
    // Auto-bid cap guard. The server only treats maxAmount as an AUTO cap
    // when it's strictly above the bid amount (BidService line 198) —
    // otherwise it silently downgrades to a plain MANUAL bid and the
    // typed cap is discarded. Catch the nonsensical "cap ≤ bid" here so
    // the bidder isn't surprised their proxy-bidder never engages.
    const capNum = maxAmount && String(maxAmount).trim() ? parseMoneyInput(maxAmount) : null;
    if (maxAmount && String(maxAmount).trim()) {
      if (moneyInputError(maxAmount)) { setErr(moneyInputError(maxAmount)); return; }
      const cap = capNum;
      if (!(cap > 0)) { setErr('Auto-bid cap must be a positive amount, or leave it blank.'); return; }
      if (cap <= a) { setErr(`Your auto-bid cap (${fmt(cap)}) must be above your bid (${fmt(a)}) — that's the ceiling the proxy-bidder raises toward.`); return; }
    }
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await placeBid(listing.id, a, capNum);
      if (res.code || res.error) {
        setErr(res.message || res.error);
        // Lost a same-instant race: show the bid that beat this one.
        if (res.code === 'BID_CONFLICT') load();
        return;
      }
      setAmount(''); setMax('');
      // Another bidder's auto-bid cap out-raised this bid on the spot.
      if (res.status === 'OUTBID') {
        toast(`Bid ${fmt(a)} placed, but another bidder's auto-bid raised past it. You're outbid.`, 'warn');
        load();
        onPlaced && onPlaced();
        return;
      }
      // Batch 882 — silent bid-placed was disorienting. A buyer
      // clicking "Place bid" and getting no feedback beyond the panel
      // state change couldn't tell the click actually landed. Now a
      // toast confirms with the exact amount + auto-bid cap if set,
      // matching the buy-success personalisation pattern.
      const cap = capNum;
      const name = listing?.item?.name;
      const parts = [`Bid ${fmt(a)}`];
      if (name) parts.push(`on "${name}"`);
      if (cap && cap > a) parts.push(`(auto-raise cap ${fmt(cap)})`);
      // Your own auto-bid can out-raise the previous leader's cap on the
      // spot; the server answers with that higher row. Say where you stand.
      const standing = parseFloat(res.amount);
      const raised = standing > a ? ` Your auto-bid raised you to ${fmt(standing)} to stay on top.` : '';
      toast(parts.join(' ') + ' placed.' + raised, 'ok');
      load();
      onPlaced && onPlaced();
    } finally { setBusy(false); }
  };

  // Self-bid awareness — flip the header accent and drop in a status
  // banner so the bidder knows whether they're currently winning, losing,
  // or yet to bid. Anti-sniping soft-close is server-side; this panel
  // just surfaces the state.
  // The listing payload never carries currentBidderId (redacted
  // server-side), so read "am I on top" from the viewer's own bid rows:
  // the leader's live row is WINNING, and the winner's row reads WON.
  const viewerIsTop = !!me && history.some(b =>
    b.bidderUserId === me.id && (b.status === 'WINNING' || b.status === 'WON'));
  const auctionHadBids = (view.bidCount || 0) > 0 || view.currentBid != null;
  const viewerHasBid = history.some(b => b.bidderUserId && me && b.bidderUserId === me.id);
  // The ended banner reads the settled outcome, not the clock: until the
  // sweep settles (status still ACTIVE) nothing is won yet, and a settle
  // that fails (winner can't pay, frozen, banned) leaves no WON row.
  const wonRow = history.find(b => b.status === 'WON') || null;
  const settling = remaining <= 0 && view.status === 'ACTIVE';
  const viewerWon = !!me && !!wonRow && wonRow.bidderUserId === me.id;
  const viewerIsLosing = viewerHasBid && !viewerIsTop && !ended;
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
      if (b.bidderUserId === me.id && b.maxAmount != null) {
        const v = parseFloat(b.maxAmount);
        if (Number.isFinite(v) && v > best) best = v;
      }
    });
    // A cap the rival's bid already passed is spent: showing "we'll keep
    // you on top up to this amount" next to "You were outbid" misleads.
    const cur = view.currentBid != null ? parseFloat(view.currentBid) : null;
    if (!viewerIsTop && cur != null && best <= cur) return null;
    return best > 0 ? best : null;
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
    if (!confirm(viewerIsTop
      ? `Stop auto-raising on this auction? Your current bid (${fmt(view.currentBid || view.price)}) stays live.`
      : 'Stop auto-raising on this auction? Bids you already placed stay as they are.')) return;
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
      await load();
      // Pre-fix: silent on success — the auto-bid status row simply
      // disappeared on the next load(). A bidder hitting "stop" got
      // zero confirmation that the proxy-bidder actually disengaged,
      // and would re-click expecting feedback. Toast names the
      // standing-bid amount so the bidder knows their floor stays live.
      const standingBid = view.currentBid != null ? parseFloat(view.currentBid) : parseFloat(view.price);
      toast(`Auto-raise stopped — your standing bid${isFinite(standingBid) ? ` of ${fmt(standingBid)}` : ''} is still in.`, 'ok');
    } finally { setCancellingCap(false); }
  };

  return h('div', { className: `auction-panel${viewerIsTop ? ' winning' : ''}${viewerIsLosing ? ' losing' : ''}` },
    // Batch 904 — aria-live on viewer status changes. A sighted user
    // sees the banner flip from "you're top" → "you were outbid" at a
    // glance; a screen-reader user needs an announcement. Both are
    // transient state, so `aria-live=polite` is right (not assertive —
    // neither banner requires interrupting an ongoing utterance).
    viewerIsTop && h('div', {
      className: 'auction-status-banner winning',
      role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'
    },
      h('span', { className: 'auction-status-icon' }, '✓'),
      h('span', null,
        h('strong', null, "You're the top bidder — "),
        'staying on top is automatic if you set an auto-bid cap.'
      )
    ),
    viewerIsLosing && h('div', {
      className: 'auction-status-banner losing',
      role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true'
    },
      h('span', { className: 'auction-status-icon' }, '↑'),
      h('span', null,
        h('strong', null, 'You were outbid — '),
        `min next bid is ${fmt(minNext)}.`
      )
    ),
    // Soft-close extension banner — fires when we detect a positive
    // jump in expiresAt vs. the last polled value (someone's last-
    // second bid triggered anti-snipe). Flashes for ~8s then
    // auto-hides.
    extensionActive && h('div', {
      className: 'auction-status-banner',
      style: { background: 'rgba(251,191,36,0.15)', border: '1px solid rgba(251,191,36,0.4)', color: '#fbbf24' },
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
      h('span', { className: 'auction-status-icon' }, '⏱'),
      h('span', null,
        h('strong', null, 'Auction extended — '),
        'a last-second bid tripped the anti-snipe rule; new close time is above.'
      )
    ),
    // Auction-ended outcome banner (batch 363). Once the timer hits
    // zero the server settles the auction; the polled `view` reflects
    // the final state (SOLD, buyerUserId = winner or seller-on-
    // no-bids). This banner makes the outcome human-readable so the
    // bidder doesn't have to parse the mute "Ended" label.
    ended && h('div', {
      className: 'auction-status-banner',
      style: auctionHadBids && !settling && wonRow
        ? (viewerWon
            ? { background: 'rgba(34,197,94,0.15)', border: '1px solid rgba(34,197,94,0.4)', color: 'var(--green)' }
            : { background: 'rgba(148,163,184,0.1)', border: '1px solid var(--border)', color: 'var(--text-secondary)' })
        : { background: 'rgba(251,191,36,0.12)', border: '1px solid rgba(251,191,36,0.4)', color: '#fbbf24' }
    },
      h('span', { className: 'auction-status-icon' },
        (!auctionHadBids || settling || !wonRow) ? '…' :
        viewerWon ? '✓' : '!'),
      h('span', { style: { flex: 1 } },
        settling
          ? h('span', null,
              h('strong', null, 'Auction ended — settling. '),
              'The result shows here in a few seconds.')
          : !auctionHadBids
          ? h('span', null,
              h('strong', null, 'Auction ended with no bids'),
              ' — the item is back in the seller\'s inventory.')
          : !wonRow
            ? h('span', null,
                h('strong', null, 'Auction closed without a sale'),
                ' — the top bid couldn\'t be completed, so the item went back to the seller.')
          : viewerWon
            ? h('span', null,
                h('strong', null, 'You won this auction! '),
                'Paid ', fmt(wonRow.amount), ' — open Profile → Trades to confirm.')
            : h('span', null,
                h('strong', null, 'Auction ended. '),
                (view.currentBidderName || 'A bidder') + ' won at ' + fmt(wonRow.amount) + '.')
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
          (view.bidCount > 0 || view.currentBid != null) ? 'CURRENT BID' : 'STARTING BID'),
        h('div', { className: 'auction-bid' }, fmt(view.currentBid || view.price)),
        view.currentBidderName && h('div', { className: 'auction-bidder' },
          viewerIsTop ? 'by you' : ('by ' + view.currentBidderName)),
        // 0-bid hint — explicit "be the first to bid" so the bidder
        // understands the displayed amount is the seller's reserve, not
        // an existing bid to beat.
        !ended && (view.bidCount === 0 && view.currentBid == null) && h('div', {
          className: 'auction-bidder',
          style: { marginTop: 4, fontSize: 10, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: 0.3 },
          // Display copy — convert through fmt() so a CAD/EUR/etc. viewer
          // sees the minimum-next-bid in their selected currency. The bid
          // input below still takes USD (matches deposit-preset pattern),
          // so this header label is a pure display read.
          title: `No bids yet — be the first to bid. Minimum is ${fmt(parseFloat(minNext))}.`
        }, '○ No bids yet · min ', fmt(parseFloat(minNext))),
        // Batch 643 — "Last bid Xm ago" activity chip. Surfaces the
        // temperature of the auction without forcing the viewer to
        // scroll to the Bid History section. `history[0]` is the most
        // recent bid (bidRepository returns newest-first). Hidden on
        // first render (history still loading) and when no bids
        // exist. Dim coloured when the last bid was >30 min ago so
        // the eye doesn't over-weight a quiet auction.
        history.length > 0 && history[0]?.createdAt && (() => {
          const since = now - history[0].createdAt;
          const quiet = since > 30 * 60_000;
          return h('div', {
            className: 'auction-bidder',
            style: {
              marginTop: 4, fontSize: 10, fontWeight: 700,
              color: quiet ? 'var(--text-muted)' : '#22c55e',
              letterSpacing: 0.3
            },
            title: quiet
              ? 'No recent bidding activity — this auction may be sleeping.'
              : 'Bidding active — someone placed a bid recently.'
          }, (quiet ? '○ ' : '● '), 'Last bid ', timeAgo(history[0].createdAt));
        })()
      ),
      h('div', { style: { textAlign: 'right' } },
        h('div', { className: 'auction-label' }, ended ? 'STATUS' : 'TIME LEFT'),
        h('div', { className: `auction-timer ${remaining < 60_000 ? 'urgent' : ''}` }, fmtTime(remaining))
      )
    ),
    // Your-auto-cap chip — CSFloat shows the bidder's own max-bid cap so
    // they remember the ceiling they committed to. Without this the user
    // sets a $50 max and then has no way to verify the cap stuck (the
    // current bid moves, so the displayed value won't match their cap).
    yourAutoCap != null && !ended && h('div', {
      className: 'auction-status-banner',
      style: { background: 'rgba(30,165,255,0.12)', border: '1px solid rgba(30,165,255,0.4)', color: 'var(--accent)', display: 'flex', alignItems: 'center', gap: 8 },
      title: 'The proxy-bidder will auto-raise your bid up to this cap whenever someone outbids you.'
    },
      h('span', { className: 'auction-status-icon' }, 'ⓘ'),
      h('span', { style: { flex: 1 } },
        h('strong', null, 'Your auto-bid cap · '),
        fmt(yourAutoCap),
        ' — we\'ll keep you on top up to this amount while your wallet covers it.',
        // Inline text link — CSFloat keeps auto-bid controls quiet and
        // inline, not a button. Only present when there's a live AUTO
        // row to cancel. Retracts the cap only; the standing bid stays.
        yourActiveAutoBidId && h('span', null,
          ' · ',
          h('a', {
            href: '#',
            style: {
              color: 'var(--text-muted)', textDecoration: 'underline',
              fontSize: 11, cursor: cancellingCap ? 'wait' : 'pointer',
              opacity: cancellingCap ? 0.5 : 1
            },
            onClick: (e) => { e.preventDefault(); if (!cancellingCap) stopAutoBid(); },
            title: 'Stop the proxy-bidder from auto-raising this bid. Your current bid amount stays.'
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
        className: 'auction-status-banner',
        style: { background: 'rgba(34,197,94,0.10)', border: '1px solid rgba(34,197,94,0.35)',
                 color: 'var(--green)', display: 'flex', alignItems: 'center', gap: 10 }
      },
        h('span', { className: 'auction-status-icon' }, '↗'),
        h('span', { style: { flex: 1 } },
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
              style: { padding: '8px 14px', background: 'var(--green)', color: '#0b0f1a', fontWeight: 800 },
              onClick: () => signInWithSteam()
            }, 'Sign in to buy')
          : (() => {
          const hasTradeUrl = !!(me && me.tradeUrl && String(me.tradeUrl).trim());
          return h('button', {
            className: 'buy-btn',
            style: { padding: '8px 14px', background: 'var(--green)', color: '#0b0f1a', fontWeight: 800,
                     opacity: hasTradeUrl ? 1 : 0.55, cursor: hasTradeUrl ? 'pointer' : 'not-allowed' },
            disabled: busy || !hasTradeUrl,
            title: hasTradeUrl ? '' : 'Add your Steam trade URL in Profile before using Buy Now',
            onClick: async () => {
              if (!hasTradeUrl) return;
              if (!confirm(`Buy Now at ${fmt(view.buyNowPrice)}? Closes the auction instantly and transfers the item to you.`)) return;
              // Synchronous re-entrancy latch — mirror the bid submit (line ~2805).
              // The blocking confirm() above already serialises clicks, but latch
              // anyway so every money submit in this component is guarded the same
              // way. busyRef auto-resets via the per-render sync after setBusy(false).
              if (busyRef.current) return;
              busyRef.current = true;
              setBusy(true);
              try {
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
    // Batch 792 — trade-URL preflight banner. The button below is
    // already gated on trade URL, but a banner explains WHY so the
    // bidder understands and jumps to fix it. Only shown to signed-in
    // users (not-signed-in sees a Sign-in CTA below instead).
    !ended && me && me.id !== view.sellerUserId && !(me.tradeUrl && String(me.tradeUrl).trim()) && h('div', {
      style: {
        marginBottom: 10, padding: '8px 12px', borderRadius: 8,
        background: 'rgba(250,204,21,0.1)',
        border: '1px solid rgba(250,204,21,0.4)',
        color: '#fde68a', fontSize: 11, lineHeight: 1.5,
        display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap'
      }
    },
      h('span', null, '⚠ '),
      h('span', { style: { flex: 1 } },
        h('strong', null, 'Steam trade URL needed '),
        '— required so the seller can ship if you win.'),
      h('a', {
        href: '/profile',
        style: { color: 'var(--accent)', fontWeight: 700, textDecoration: 'underline', fontSize: 11 }
      }, 'Fix in Profile →')
    ),
    // No bid form on your own auction — the server refuses seller bids.
    !ended && (!me || me.id !== view.sellerUserId) && h('div', { className: 'auction-bid-form' },
      h('input', { className: 'wallet-amount-input', type: 'text', step: '0.05', min: minNext,
        inputMode: 'decimal', enterKeyHint: 'send',
        'aria-label': 'Bid amount in US dollars',
        // The field takes USD. It showed the converted minimum ("Min ¥2,980")
        // and then sent the typed number as dollars.
        placeholder: `Min $${minNext} USD`, value: amount, onChange: e => setAmount(e.target.value) }),
      h('input', { className: 'wallet-amount-input', type: 'text', step: '0.05',
        inputMode: 'decimal', enterKeyHint: 'done',
        'aria-label': 'Auto-bid maximum cap in US dollars',
        placeholder: 'Auto-bid cap, USD (optional)', value: maxAmount, onChange: e => setMax(e.target.value) }),
      // Quick-bid chips — one-click increments from the minimum next
      // bid. Min button just echoes the minimum, +$0.50 / +$5 add to
      // it, +10% is percentage-based for higher-value auctions where
      // flat increments feel stingy. All pre-fill the amount input so
      // the user can still tweak before hitting Place Bid.
      h('div', { className: 'price-suggest-row', style: { marginTop: 6 } },
        (() => {
          const base = parseFloat(minNext) || 0;
          if (!(base > 0)) return null;
          // The chips fill the USD bid field, so they read in dollars: a
          // "+€0.50" chip that added $0.50 and showed a converted total
          // put a different number on the chip than in the field.
          const chips = [
            { label: 'Min',           v: base },
            { label: '+$0.50',        v: +(base + 0.50).toFixed(2) },
            { label: '+$5',           v: +(base + 5.00).toFixed(2) },
            { label: '+10%',          v: +(base * 1.10).toFixed(2) }
          ];
          return chips.map((c, i) => h('button', {
            key: i,
            type: 'button',
            className: 'price-suggest-chip',
            onClick: () => setAmount(c.v.toFixed(2)),
            title: `Set bid to $${c.v.toFixed(2)} USD`
          },
            h('span', { className: 'price-suggest-chip-label' }, c.label),
            h('span', { className: 'price-suggest-chip-amt' }, '$' + c.v.toFixed(2))
          ));
        })()
      ),
      err && h('div', { className: 'wallet-error' }, err),
      // Balance pre-check (batch 430). The server's solvency guard fires
      // on submit; this chip surfaces the same math up front so the
      // bidder can add funds before wasting a round-trip. Bid amount is
      // compared against wallet balance, preferring `maxAmount` when the
      // auto-bid cap is set (server checks whichever is higher).
      (() => {
        if (!me || !wallet) return null;
        const bid = parseMoneyInput(amount) || 0;
        const cap = parseMoneyInput(maxAmount) || 0;
        const commit = Math.max(bid, cap);
        const bal = parseFloat(wallet.balance) || 0;
        if (!(commit > 0) || bal >= commit) return null;
        return h('div', {
          style: {
            marginTop: 6, padding: '8px 10px', borderRadius: 6,
            background: 'var(--red-dim)', border: '1px solid rgba(248,113,113,0.35)',
            color: 'var(--red)', fontSize: 11, lineHeight: 1.5
          },
          title: 'The server requires your wallet to cover the higher of bid / auto-bid cap at placeBid time.'
        },
          h('strong', null, 'Wallet short · '),
          `need ${fmt(commit)} to honor this bid; you have ${fmt(bal)}. `,
          h('a', {
            href: '/wallet',
            style: { color: 'var(--accent)', fontWeight: 700, textDecoration: 'underline' }
          }, `Deposit ${fmt(commit - bal)} →`)
        );
      })(),
      // Same anon-aware pattern as batches 144/145: swap the submit for
      // a Steam-OpenID redirect so the bidder lands back on the item
      // URL with the auction panel restored and ready for a real bid.
      !me
        ? h('button', {
            className: 'btn btn-accent',
            onClick: () => { signInWithSteam(); }
          }, 'Sign in to bid')
        : (() => {
            // Batch 792 — gate Place Bid on trade URL. Server already
            // throws TRADE_URL_MISSING on bidders without one; the UI
            // was silently letting them click through to an error
            // toast. Now we block client-side with an explanatory
            // tooltip so the user understands the block.
            const hasTradeUrl = me.tradeUrl && String(me.tradeUrl).trim();
            return h('button', {
              className: 'btn btn-accent',
              disabled: busy || !hasTradeUrl,
              title: !hasTradeUrl
                ? 'Add your Steam trade URL in Profile before bidding — required so the seller can ship on auction close'
                : undefined,
              onClick: submit
            }, busy ? 'Placing…' : 'Place Bid');
          })()
    ),
    history.length > 0 && h('div', { className: 'auction-history' },
      h('h3', { className: 'modal-section-title', style: { marginTop: 16 } },
        h('div', { className: 'section-title-dot' }),
        `Bid History (${history.length}${distinctBidders > 1 ? ` · ${distinctBidders} bidders` : ''})`),
      // Progression sparkline — lets a viewer see the climb at a glance.
      // The history list is amount-DESC; rebuild a time-ordered copy for
      // the chart so the line reads left-to-right from first bid to last.
      // Only render with 3+ bids; 2 points is just a diagonal line.
      (() => {
        if (history.length < 3) return null;
        const timeOrdered = [...history].sort((a, b) => a.createdAt - b.createdAt);
        const chartData = timeOrdered.map(b => ({
          price: parseFloat(b.amount),
          dayLabel: new Date(b.createdAt).toLocaleDateString(undefined,
            { month: 'short', day: 'numeric' }) + ' · ' + timeAgo(b.createdAt)
        }));
        // <section>, not <div>: `.auction-history > div` is the bidder-row
        // grid, which squeezed this chart into a 56px column.
        return h('section', {
          style: { marginTop: 10, marginBottom: 10, padding: '10px 12px 6px',
            border: '1px solid var(--border)', borderRadius: 8, background: 'rgba(255,255,255,0.02)' }
        },
          h('div', { style: { fontSize: 11, color: 'var(--text-muted)', marginBottom: 4, letterSpacing: 0.4, textTransform: 'uppercase' } },
            'Bid progression'),
          h(Sparkline, { data: chartData, color: 'var(--up)', height: 90 })
        );
      })(),
      (showAllHistory ? history : history.slice(0, 8)).map(b => {
        const isMine = me && b.bidderUserId && b.bidderUserId === me.id;
        return h('div', { key: b.id, className: `auction-history-row${isMine ? ' you' : ''}` },
          h('div', { className: 'auction-history-bidder' },
            isMine ? 'You' : (b.bidderName || 'anon'),
            isMine && h('span', { className: 'auction-history-you-tag' }, 'YOU')
          ),
          h('div', { className: 'auction-history-kind' }, b.kind),
          h('div', { className: 'auction-history-amt' }, fmt(b.amount)),
          h('div', { className: 'auction-history-time' }, timeAgo(b.createdAt))
        );
      }),
      history.length > 8 && h('button', {
        className: 'btn btn-ghost',
        style: {
          width: '100%', marginTop: 8, padding: '8px 12px', fontSize: 12,
          border: '1px dashed var(--border)', color: 'var(--text-secondary)'
        },
        onClick: () => setShowAllHistory(v => !v)
      }, showAllHistory ? '↑ Collapse' : `↓ Show all ${history.length} bids`)
    )
  );
}

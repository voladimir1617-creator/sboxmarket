// Low-level visual primitives used by cards, rows, and modals.
import { h, useState, useEffect, useRef, fmt, timeAgo, cardPriceText, missingFor, depositsClosedText } from './utils.js';
import { fetchDeliveryPolicy } from './api.js';
import { useBackToClose } from './dialog-a11y.js';
import { BRAND } from './brand.js';

/**
 * Inline-SVG fallbacks for glyphs the SELF-HOSTED Material Symbols subset
 * (/fonts/material-symbols.woff2) does not contain. Without these, the icon
 * ligature leaks as literal text ("error_outline", "verified_user", …) —
 * verified missing via canvas measureText against the loaded font (the name
 * measured at N×em wide instead of one glyph). Drawn as 24×24 / 1.8-stroke
 * outlines to match the inline Icon set. Add a glyph here the moment the
 * subset proves to lack it rather than swapping every call site.
 */
const MI_SVG_FALLBACK = {
  // Not in the shipped icon font subset.
  favorite: (s, col) => h('svg',
    { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: col, strokeWidth: 1.9, strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
    h('path', { d: 'M12 20.2C7 16.4 3.2 13 3.2 8.9A4.7 4.7 0 0 1 12 6.5a4.7 4.7 0 0 1 8.8 2.4c0 4.1-3.8 7.5-8.8 11.3Z' })),
  error_outline: (s, col) => h('svg',
    { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: col, strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
    h('circle', { cx: 12, cy: 12, r: 9 }),
    h('line', { x1: 12, y1: 7.5, x2: 12, y2: 13 }),
    h('circle', { cx: 12, cy: 16.4, r: 1, fill: col, stroke: 'none' })),
  verified_user: (s, col) => h('svg',
    { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: col, strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
    h('path', { d: 'M12 3 5 6v5c0 4.6 3.1 7.7 7 9 3.9-1.3 7-4.4 7-9V6l-7-3Z' }),
    h('path', { d: 'm8.8 11.7 2.2 2.2 4.3-4.4' })),
  cloud_off: (s, col) => h('svg',
    { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: col, strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
    h('path', { d: 'M22.6 17A5 5 0 0 0 18 10h-1.3a8 8 0 0 0-7-6M5 5a8 8 0 0 0 4 15h9a5 5 0 0 0 1.7-.3' }),
    h('path', { d: 'M1 1l22 22' })),
  // 'lock' IS in the subset (used for the locked state); only the open padlock
  // (s.locked ? 'lock' : 'lock_open' toggle) is missing — open shackle on the right.
  lock_open: (s, col) => h('svg',
    { width: s, height: s, viewBox: '0 0 24 24', fill: 'none', stroke: col, strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true, style: { display: 'block' } },
    h('rect', { x: 4, y: 11, width: 16, height: 10, rx: 2 }),
    h('path', { d: 'M8 11V7a4 4 0 0 1 7.8-1.2' }))
};

/**
 * Small line-art icons for components outside app.js (which has its own
 * `Icon`). Same system: 24x24, no fill, currentColor, 1.8 stroke. Added for
 * the controls an emoji-stripping pass had left labelled with a bare "—"
 * (report flag, Steam profile link, trade stepper end-points) and for the
 * seller trade record, so none of them needs an emoji or a font glyph.
 */
const LINE_ICON_PATHS = {
  flag:   ['M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z', 'M4 22v-7'],
  user:   ['M20 21a8 8 0 0 0-16 0', 'M12 13a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z'],
  bolt:   ['M13 3 4 14h7l-1 7 9-11h-7l1-7Z'],
  check:  ['m5 12 4 4 10-10'],
  clock:  ['M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Z', 'M12 7v5l3 2'],
  shield: ['M12 3 5 6v5c0 4.6 3.1 7.7 7 9 3.9-1.3 7-4.4 7-9V6l-7-3Z'],
  // Out to Steam, and at home on the site (Destination).
  out:    ['M5 12h14', 'm13 6 6 6-6 6'],
  home:   ['M4 9.5 5.5 4h13L20 9.5', 'M5.5 12v8h13v-8', 'M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0'],
  external: ['M14 4h6v6', 'M20 4 10 14', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  star:   ['m12 3 2.9 6 6.6.9-4.8 4.6 1.2 6.6L12 18l-5.9 3.1 1.2-6.6L2.5 9.9l6.6-.9L12 3Z'],
  heart:  ['M12 20.5S3.5 15.6 3.5 9.4A4.6 4.6 0 0 1 12 6.9a4.6 4.6 0 0 1 8.5 2.5c0 6.2-8.5 11.1-8.5 11.1Z'],
  plus:   ['M12 5v14', 'M5 12h14'],
  pencil: ['M4 20l1-4.5L16.5 4a2 2 0 0 1 3 0l.5.5a2 2 0 0 1 0 3L8.5 19 4 20Z', 'm14.5 6 3.5 3.5'],
  pause:  ['M8.5 5v14', 'M15.5 5v14'],
  play:   ['M7.5 4.5v15l12-7.5-12-7.5Z'],
  close:  ['M6 6l12 12', 'M18 6 6 18'],
  gavel:  ['m8 7.5 5-5 5 5-5 5-5-5Z', 'M10.5 10 3 17.5', 'M12 21h9'],
  up:     ['M12 20V5', 'm6 11 6-6 6 6'],
  down:   ['M12 4v15', 'm6 13 6 6 6-6'],
  download: ['M12 4v11', 'm7 10.5 5 5 5-5', 'M5 20h14'],
};
/** What every CSV download button reads. */
export const csvLabel = () => [h(LineIcon, { key: 'i', name: 'download', size: 15 }), 'CSV'];

/** What a list needs now and then (its dates, download it, end all of it), behind one quiet button.
 *  `on`: how many of its own filters are in use. */
export function MoreMenu({ on, children }) {
  const ref = useRef(null);
  const shut = (focus) => {
    const d = ref.current;
    if (!d || !d.open) return;
    d.open = false;
    if (focus) d.firstElementChild.focus();
  };
  useEffect(() => {
    const out = (e) => { if (!ref.current?.contains(e.target)) shut(); };
    document.addEventListener('pointerdown', out);
    return () => document.removeEventListener('pointerdown', out);
  }, []);
  return h('details', {
    className: 'sort-picker', ref,
    onKeyDown: (e) => { if (e.key === 'Escape' && ref.current.open) { e.stopPropagation(); shut(true); } },
    onBlur: (e) => { if (e.relatedTarget && !ref.current.contains(e.relatedTarget)) shut(); }
  },
    h('summary', { className: 'btn btn-ghost btn-sm' }, 'More', on > 0 && h('span', { className: 'filter-count', title: on + ' on' }, on)),
    // Shut before the choice acts, so a question it opens hands focus back to More.
    h('div', { className: 'sort-picker-panel', onClickCapture: (e) => { if (e.target.closest('a, button')) shut(true); } }, children));
}

export function LineIcon({ name, size, title, fill }) {
  const s = size || 14;
  const d = LINE_ICON_PATHS[name] || [];
  return h('svg', {
    width: s, height: s, viewBox: '0 0 24 24', fill: fill ? 'currentColor' : 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': title ? undefined : true, role: title ? 'img' : undefined,
    'aria-label': title || undefined,
    style: { display: 'inline-block', verticalAlign: '-0.15em', flexShrink: 0 }
  }, d.map((p, i) => h('path', { key: i, d: p })));
}

/** Where a copy goes once it is bought, in the words every page uses. A player's
 *  copy is sent as a Steam trade offer; one SkinBox sells itself (`sellerUserId`
 *  null) can only be sold again here. '' while the seller is not known. */
export const destinationWord = (sellerUserId) => sellerUserId === undefined ? ''
  : sellerUserId === null ? `Stays on ${BRAND.name}` : 'Goes to Steam';
export function Destination({ sellerUserId }) {
  const word = destinationWord(sellerUserId);
  if (!word) return null;
  const stays = sellerUserId === null;
  return h('span', { className: 'gc-online-row', 'data-goes': stays ? 'stays' : 'steam',
    title: stays ? `Sold by ${BRAND.name}. Yours as soon as you pay, but it can't be moved to your Steam inventory.`
      : 'Sent to your Steam account as a trade offer.' },
    h(LineIcon, { name: stays ? 'home' : 'out', size: 14 }), word);
}

/**
 * Renders a Material Symbols Rounded glyph (self-hosted icon subset, declared
 * in fonts.css). We inject a span with the codepoint name; the font's ligature
 * table turns it into the glyph. For the handful of names the subset omits, an
 * inline SVG fallback renders instead so the raw name never shows as text.
 *
 * Usage: h(MaterialIcon, { name: 'storefront', size: 18, fill: true })
 */
export function MaterialIcon({ name, size, fill, className, color }) {
  const fb = MI_SVG_FALLBACK[name];
  if (fb) return fb(size || 24, color || 'currentColor');
  return h('span', {
    className: `material-symbols-rounded mi ${className || ''}`,
    style: {
      fontSize:              size ? size + 'px' : null,
      fontVariationSettings: fill ? '"FILL" 1' : null,
      color:                 color || null
    },
    'aria-hidden': true
  }, name);
}

// Map a Steam CDN image URL onto a higher-resolution size variant. The raw
// URLs Steam hands back look like `.../econ/image/{hash}/330x192` — just
// replacing the suffix gives us a crisper image at the same path. The grid
// thumbnails show images at ~300-400px on retina so the extra pixels matter.
//
// DEFENSIVE: callers can hand us anything — the /sell page crashed here
// once because Steam's inventory JSON returned a Uint8Array-like object
// for `imageUrl` on a specific item. Accept only actual strings; anything
// else falls through to the poster glyph.
export function upscaleSteamImage(url, variant) {
  if (typeof url !== 'string' || !url) return null;
  /* Boss QA cycle 13 — original implementation only RESIZED URLs that
     already had a `/{w}x{h}` suffix. The /api/items + /api/listings
     payloads return raw `.../econ/image/{hash}` URLs WITHOUT a size
     suffix; those slipped through unchanged and Steam's CDN returned
     the full original (400-500KB). The 'mini' variant was therefore
     a no-op on /db (the page that needed it most). Now: if the URL
     already ends with /WxH, swap it; otherwise append /WxH so we get
     the smaller variant from Steam's CDN regardless of incoming format.
     Only touch akamaihd Steam CDN URLs to avoid mangling other hosts. */
  if (!/steamcommunity-a\.akamaihd\.net\/economy\/image\//.test(url)) return url;
  if (/\/\d+x\d+(\?.*)?$/.test(url)) {
    return url.replace(/\/\d+x\d+(\?.*)?$/, '/' + variant);
  }
  // Strip any trailing query string before appending the size, then re-attach.
  const m = url.match(/^(.+?)(\?.*)?$/);
  return (m[1].replace(/\/$/, '')) + '/' + variant + (m[2] || '');
}

// Category → fallback glyph — used when imageUrl is missing or the Steam CDN
// returns a 404. Batch 1068: emojis out (🎩🧥👕👖🧤🥾💍), editorial geometric
// glyphs in (◈▲■▮◉▼◆❖) per the operator's design template. Matches the
// s&box clothing slot vocabulary.
//
// The geometric glyphs read as a broken picture: a pair of jeans drew as one
// grey bar. Each category now draws an outline of the garment itself.
const CATEGORY_OUTLINE = {
  Hats:        ['M5 16v-2a7 7 0 0 1 14 0v2', 'M2.5 16h19v2.5h-19z'],
  Jackets:     ['M8.5 3 3.5 6v14h4V11', 'M15.5 3l5 3v14h-4V11', 'M8.5 3 12 6l3.5-3', 'M7.5 20h9', 'M12 6v14'],
  Shirts:      ['M20.4 3.5 16 2a4 4 0 0 1-8 0L3.6 3.5a2 2 0 0 0-1.3 2.2l.6 3.5a1 1 0 0 0 1 .8H6v10a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2V10h2.1a1 1 0 0 0 1-.8l.6-3.5a2 2 0 0 0-1.3-2.2z'],
  Pants:       ['M6.5 3h11l1.8 18h-5.1L12 10 9.8 21H4.7z', 'M6.2 6.5h11.6'],
  Gloves:      ['M8.5 21v-3.5L5 13.8a1.5 1.5 0 0 1 2.3-1.9L9 13.5v-8a1.5 1.5 0 0 1 3 0V11 4.5a1.5 1.5 0 0 1 3 0V11 6a1.5 1.5 0 0 1 3 0v9c0 1-.4 1.9-1 2.7V21z'],
  Boots:       ['M7 3h7v10l5 2.3a3 3 0 0 1 1.7 2.7v3H7z', 'M7 17.5h13.5'],
  Accessories: ['M2 9.5h20', 'M3.5 9.5V12a3.7 3.7 0 0 0 7.4 0V9.5', 'M13.1 9.5V12a3.7 3.7 0 0 0 7.4 0V9.5'],
  Workshop:    ['M12 9V7.7a2 2 0 1 0-2-2', 'M12 9 2.8 15.8a1.5 1.5 0 0 0 .9 2.7h16.6a1.5 1.5 0 0 0 .9-2.7z']
};

export function posterGlyph(item) {
  // Batch 1068 — ignore the legacy `item.iconEmoji` field from the DB. That
  // column was seeded with CS-style category emojis (🎩 🧥 👕 …) when the
  // marketplace launched; the editorial redesign bans emoji chrome so we
  // fall back to the geometric CATEGORY_GLYPH map instead, keyed on the
  // item's editorial category. The DB field still exists for back-compat
  // but no longer reaches the render path.
  const paths = CATEGORY_OUTLINE[item && item.category] || CATEGORY_OUTLINE.Workshop;
  return h('svg', {
    className: 'item-poster-art', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true'
  }, paths.map((d, i) => h('path', { key: i, d })));
}

/**
 * Opens the Steam Community Market listings page for a specific s&box item.
 * s&box's Steam app id is 590830. `market_hash_name` is URL-encoded; Steam
 * opens the exact item's listings page.
 *
 * Renders as a tiny pill button with an inline Steam logo svg. We call
 * stopPropagation so the card's own click handler doesn't also fire.
 */
export function SteamMarketLink({ item, compact }) {
  if (!item?.name) return null;
  const url = `https://steamcommunity.com/market/listings/590830/${encodeURIComponent(item.name)}`;
  return h('a', {
    className: `steam-market-link ${compact ? 'compact' : ''}`,
    href: url,
    target: '_blank',
    rel: 'noopener noreferrer',
    onClick: e => e.stopPropagation(),
    title: `View "${item.name}" on Steam Community Market`,
    // a11y: title alone is unreliable (only shows on hover, screen readers
    // skip it inconsistently). aria-label gives the link a real accessible
    // name for assistive tech + a11y scanners. SVG inside is decorative-
    // only (aria-hidden=true), so without the explicit label the link
    // would announce as nothing.
    'aria-label': `View "${item.name}" on Steam Community Market (opens in new tab)`
  },
    h('svg', {
      viewBox: '0 0 24 24',
      width: compact ? 13 : 15,
      height: compact ? 13 : 15,
      fill: 'currentColor',
      'aria-hidden': true
    },
      // Canonical Steam Valve logomark — shared with the sign-in buttons
      // for a consistent brand mark across every Steam touchpoint in the UI.
      h('path', {
        d: 'M11.979 0C5.678 0 .511 4.86.022 11.037l6.432 2.658c.545-.371 1.203-.59 1.912-.59.063 0 .125.004.188.006l2.861-4.142V8.91c0-2.495 2.028-4.524 4.524-4.524 2.494 0 4.524 2.031 4.524 4.527s-2.03 4.525-4.524 4.525h-.105l-4.076 2.911c0 .052.004.105.004.159 0 1.875-1.515 3.396-3.39 3.396-1.635 0-3.016-1.173-3.331-2.727L.436 15.27C1.862 20.307 6.486 24 11.979 24c6.627 0 11.999-5.373 11.999-12S18.605 0 11.979 0zM7.54 18.21l-1.473-.61c.262.543.714.999 1.314 1.25 1.297.539 2.793-.076 3.332-1.375.263-.63.264-1.319.005-1.949s-.75-1.121-1.377-1.383c-.624-.26-1.29-.249-1.878-.03l1.523.63c.956.4 1.409 1.5 1.009 2.455-.397.957-1.497 1.41-2.454 1.012H7.54zm11.415-9.303c0-1.662-1.353-3.015-3.015-3.015-1.665 0-3.015 1.353-3.015 3.015 0 1.665 1.35 3.015 3.015 3.015 1.663 0 3.015-1.35 3.015-3.015zm-5.273-.005c0-1.252 1.013-2.266 2.265-2.266 1.249 0 2.266 1.014 2.266 2.266 0 1.251-1.017 2.265-2.266 2.265-1.253 0-2.265-1.014-2.265-2.265z'
      })
    ),
    !compact && h('span', null, 'Steam')
  );
}

/**
 * A formatted price with the cents drawn smaller ("$230" + ".00"), the way
 * trading terminals show money: the dollars are what the eye anchors on.
 * Text content is exactly fmt(value), so copy/paste, screen readers and
 * tests see the same string as before; only the cents get a styling hook.
 */
/** A whole page or tab failed to load. The one look for it: what is missing,
 *  what that means for the user, and a blue Retry. `btn`: more button props,
 *  `head`: more props of the title. */
export function LoadFailed({ title, text, onRetry, btn, head, children }) {
  return h('div', { className: 'empty-inline acct-empty', role: 'alert' },
    h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'error_outline', size: 26 })),
    h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title', ...head }, title),
    h('div', { className: 'empty-state-sub' }, text),
    h('div', { className: children ? 'empty-state-actions' : undefined },
      h('button', { className: 'btn btn-accent', onClick: onRetry, ...btn }, btn?.children || 'Retry'), children));
}

/** A list on its way: three rows in grey (picture, name, price), where the real ones will be. */
export function RowsLoading({ label = 'Loading', testId = 'rows-loading' }) {
  return h('div', { className: 'offer-list', role: 'status', 'aria-label': label, 'data-testid': testId },
    [0, 1, 2].map(i => h('div', { key: i, className: 'offer-row' },
      h('div', { className: 'skeleton-thumb', style: { width: 56, height: 56, flexShrink: 0 } }),
      // Column heights match a loaded offer (name, sub, counterparty chips; offer, asking, % off).
      h('div', { style: { flex: 1, minWidth: 0, minHeight: 75 } },
        h('div', { className: 'skeleton-line skeleton-line-md', style: { maxWidth: 260 } }),
        h('div', { className: 'skeleton-line', style: { maxWidth: 180 } })),
      h('div', { style: { width: 78, minHeight: 57, marginRight: 14 } },
        h('div', { className: 'skeleton-line skeleton-line-md' }),
        h('div', { className: 'skeleton-line' })),
      h('div', { className: 'skeleton-thumb', style: { width: 70, height: 22, aspectRatio: 'auto' } }))));
}

/** Item cards on their way. */
export const CardsLoading = ({ count, ...box }) => h('div', { className: 'listing-grid', ...box },
  Array.from({ length: count }, (_, i) => h('div', { key: i, className: 'skeleton-card', 'aria-hidden': true },
    h('div', { className: 'skeleton-thumb' }),
    h('div', { className: 'skeleton-body' },
      h('div', { className: 'skeleton-line med' }),
      h('div', { className: 'skeleton-line short' })))));

/** One section of a page failed to load: say so where it would have been,
 *  with Retry, instead of leaving the section out as if it had nothing. */
export function LoadFailedNote({ text, onRetry, testId }) {
  return h('div', { role: 'alert', className: 'item-note', 'data-testid': testId },
    h('span', null, text),
    h('button', { type: 'button', className: 'btn btn-sm', onClick: onRetry }, 'Retry'));
}

/** Where a buyer without a Steam trade URL gives it: in the dialog that needs it. */
export function TradeUrlField({ id = 'buy-confirm-tradeurl', label = 'Where should the item be sent?', hint = 'Paste your Steam trade URL. The item is sent to it, and it is saved to your profile for next time.', value, error, onChange }) {
  // On a phone the reason came out under the dialog's buttons. Those stick to
  // the foot of the box that scrolls, so 'nearest' put it just behind them.
  const errRef = useRef(null);
  useEffect(() => { if (error) errRef.current?.scrollIntoView({ block: 'center' }); }, [error]);
  return h('div', { className: 'buy-confirm-tradeurl', 'data-testid': id },
    h('label', { htmlFor: id + '-input', className: 'buy-confirm-tradeurl-label' }, label),
    h('div', { className: 'buy-confirm-tradeurl-hint' },
      hint, ' Find it on ',
      h('a', { href: 'https://steamcommunity.com/my/tradeoffers/privacy', target: '_blank', rel: 'noopener noreferrer' },
        'Steam \u2192 Trade offers \u2192 Who can send me offers'),
      '.'),
    h('input', {
      id: id + '-input',
      type: 'url',
      className: 'wallet-amount-input',
      inputMode: 'url',
      autoComplete: 'off',
      spellCheck: false,
      placeholder: 'https://steamcommunity.com/tradeoffer/new/?partner=\u2026&token=\u2026',
      value,
      'aria-invalid': error ? 'true' : undefined,
      'aria-describedby': error ? id + '-err' : undefined,
      onChange: (e) => onChange(e.target.value)
    }),
    error && h('div', { ref: errRef, id: id + '-err', className: 'wallet-error', role: 'alert' }, error));
}
/** What `price` costs by card: for a visitor from an empty wallet, for a
 *  member what the wallet lacks. Nothing where card payments are off. */
export function CardPrice({ me, meCheck, wallet, price, className }) {
  const guest = !me && meCheck === 'done';
  const [terms, setTerms] = useState(null);
  useEffect(() => {
    if (!guest) return;
    let alive = true;
    fetchDeliveryPolicy().then(p => { if (alive && p && p.cardTerms) setTerms(p.cardTerms); }).catch(() => { /* nothing is said */ });
    return () => { alive = false; };
  }, [guest]);
  const text = guest ? cardPriceText(terms, price)
    : me && wallet && !depositsClosedText(wallet) ? cardPriceText(wallet.feeSchedule, missingFor(wallet, price)) : null;
  return text ? h('div', { className, 'data-testid': 'card-price' }, text) : null;
}
/** What a buyer of a person's listing agrees to, in two short lines, and the
 *  rest behind "How this works". A figure that is not known is left out. */
export function DeliveryBrief({ days, confirmDays, offerFrom }) {
  const span = (n) => `${n} ${n === 1 ? 'day' : 'days'}`;
  return h('div', null,
    h('div', null, h('strong', null, days == null ? 'Sent to you, or your money back. ' : `Sent within ${span(days)}, or your money back. `),
      'It comes as a Steam trade offer.'),
    h('div', null, confirmDays == null ? 'A problem? Open a dispute before the seller is paid.'
      : `A problem? You have ${span(confirmDays)} from when it is marked sent to open a dispute.`),
    h('details', null,
      h('summary', { className: 'is-quiet-link' }, 'How this works'),
      `Your wallet is charged when you confirm, and the item comes to you as a Steam trade offer${offerFrom}. `,
      'Your money stays in escrow until the item is yours. ',
      days == null ? 'If it is never sent, ' : `If it has not been sent within ${span(days)}, `,
      'the purchase cancels itself and you are refunded in full to your SkinBox wallet.',
      h('span', { 'data-testid': 'steam-hold-advice' },
        " If Steam holds the trade and the item still hasn't reached you, open a dispute ",
        confirmDays == null ? 'before the seller is paid automatically.'
          : `within ${span(confirmDays)} of it being marked sent. After that the seller is paid automatically.`)));
}
export function Money({ value, className }) {
  const s = fmt(value);
  const dot = s.lastIndexOf('.');
  const cls = 'money' + (className ? ' ' + className : '');
  if (dot < 0) return h('span', { className: cls }, s);
  return h('span', { className: cls }, s.slice(0, dot), h('span', { className: 'money-cents' }, s.slice(dot)));
}

// Addresses already drawn on this visit. A picture drawn again in a new place
// (the item page taking over from its loading frame) shows at once instead of
// fading in from nothing a second time.
const drawnPictures = new Set();
// The front page arrives with its opening pictures (OpenGraphController): the
// ones already on screen stay on screen when the app takes over.
export const bootPictures = [...document.querySelectorAll('.boot-skel .item-img')].map(img => {
  const url = img.getAttribute('src');
  const note = () => { if (img.naturalWidth >= 10) drawnPictures.add(url); };
  if (img.complete) note(); else img.addEventListener('load', note);
  // Without its size again, so ItemImage offers the same choice of sizes.
  return { imageUrl: url.replace(/(\/economy\/image\/[^?]+)\/\d+x\d+/, '$1') };
});

/** How wide a grid card's picture is on a phone (two columns, .listing-grid).
 *  OpenGraphController.CARD_SIZES is the same, or the first ones load twice. */
export const CARD_SIZES = '(max-width: 760px) calc(50vw - 22px), 256px';

/**
 * Lazy-loading image with a proper skeleton and category-based fallback.
 * Variants:
 *   'mini'   — 96x96     (db rows, picker thumbs)
 *   'thumb'  — 330x192   (rows, tickers)
 *   'card'   — 512x384   (grid cards, hero tabs)
 *   'hero'   — 1024x768  (modal hero)
 */
export function ItemImage({ item, alt, variant = 'card', sizes = null, first = false }) {
  // Which picture failed or arrived, not a bare flag: a React-recycled
  // ItemImage (same DOM slot, new `item` after a sort or refresh) must not
  // keep the last picture's answer. An effect that cleared flags ran after a
  // cached picture had already reported in, which left it marked as loading.
  const [failedKey, setFailedKey] = useState(null);
  const [loadedKey, setLoadedKey] = useState(null);
  const srcKey = item && item.imageUrl;
  const failed = !!srcKey && failedKey === srcKey;
  const loaded = !!srcKey && loadedKey === srcKey;
  const setFailed = () => setFailedKey(srcKey);
  // A picture lost on a weak signal left its drawn stand-in up for good, even
  // once the signal was back. Look for it again behind the stand-in, twice and
  // when the device is back online, and put it back only once it can arrive.
  const looks = useRef({ key: null, n: 0 });
  useEffect(() => {
    if (!failed) return;
    if (looks.current.key !== srcKey) looks.current = { key: srcKey, n: 0 };
    let alive = true, timer = 0;
    const look = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const probe = new Image();
        probe.referrerPolicy = 'no-referrer';
        probe.onload = () => { if (alive && probe.naturalWidth >= 10) setFailedKey(k => (k === srcKey ? null : k)); };
        probe.onerror = () => { if (alive) next(); };
        probe.src = upscaleSteamImage(srcKey, '96x96');
      }, ms);
    };
    const next = () => { if (looks.current.n < 2) look([2000, 8000][looks.current.n++]); };
    const back = () => { looks.current.n = 1; look(500); };
    next();
    window.addEventListener('online', back);
    return () => { alive = false; clearTimeout(timer); window.removeEventListener('online', back); };
  }, [failed, srcKey]);
  if (!item) return h('span', null, '—');

  const url = item.imageUrl && !failed
    ? upscaleSteamImage(item.imageUrl,
        /* Boss QA cycle 13 — added 'mini' variant. /db row thumbs render at
           48×48 (or 28×28 for the .sm modifier), but the default 'card'
           variant pulls 512×384 PNGs from Steam — ~250-360KB each, scaled
           down 10× by the browser. /db has 20+ rows, so a /db visit was
           burning 5MB+ on PNGs that nobody saw at full res. /96x96 is a
           Steam CDN size variant and lands at ~3-5KB each — that drops a
           /db cold-load from ~10MB to ~5MB. */
        variant === 'hero'  ? '1024x768' :
        variant === 'thumb' ? '330x192'  :
        variant === 'mini'  ? '96x96'    : '512x384')
    : null;
  const setLoaded = () => { drawnPictures.add(url); setLoadedKey(srcKey); };
  const shown = loaded || drawnPictures.has(url);

  if (!url) {
    // Poster fallback. The `mini` variant has no dedicated CSS size rule
    // (design.css styles only thumb / hero); reuse 'thumb' as its data
    // attribute so the small-cell glyph picks up the 22px sizing instead
    // of overflowing its 48×48 / 28×28 db-row cell at the default 40px.
    const posterVariant = variant === 'mini' ? 'thumb' : variant;
    // a11y: with no image, the glyph IS the only visual for the item —
    // give it an accessible name so screen readers announce the item
    // rather than skipping a decorative-looking span.
    // alt '' marks the picture decorative (its row already names the item).
    return h('span', alt === '' ? { className: 'item-poster', 'data-variant': posterVariant, 'aria-hidden': 'true' } : {
      className: 'item-poster',
      'data-variant': posterVariant,
      role: 'img',
      'aria-label': alt || item.name || 'Item image unavailable'
    }, posterGlyph(item));
  }
  return h('img', {
    // On the first screen: ahead of the dozen others the browser asks for with it.
    fetchPriority: first ? 'high' : undefined,
    src: url,
    // A card is 170 to 320 px wide, and Steam's 512 px PNG weighs about four
    // times its 256 px one. Let the browser take the size it will draw.
    ...(variant === 'card' && url !== item.imageUrl ? {
      sizes: sizes || (first ? CARD_SIZES : 'auto, (max-width: 760px) 50vw, 260px'),
      srcSet: [192, 256, 384, 512].map(w => `${upscaleSteamImage(item.imageUrl, `${w}x${w}`)} ${w}w`).join(', ')
    } : null),
    alt: alt != null ? alt : (item.name || ''),
    // The item page's one big picture is what the visitor came for.
    // So are the front page's three, whose size is known up front (`sizes`).
    loading: variant === 'hero' || sizes || first ? 'eager' : 'lazy',
    decoding: 'async',
    // Steam's CDN (steamcommunity-a.akamaihd.net) returns 403 for hotlinked
    // requests that carry a cross-origin `Referer` header — the dominant
    // cause of the "~45% of /db thumbnails render as broken-image boxes on
    // cold load" the audit flagged. The page origin differs from Steam's, so
    // every thumbnail ships our referrer and a slice of them get bounced.
    // `no-referrer` strips the header so the CDN serves the image; it's a
    // no-op on hosts that don't gate on referrer, so it's safe for every
    // consumer (cards, /db rows, modal hero) that shares this primitive.
    referrerPolicy: 'no-referrer',
    draggable: false,
    className: `item-img ${shown ? 'loaded' : 'loading'}`,
    // ref-callback mount guard: an <img> whose src already 404'd on a prior
    // render (browser HTTP cache remembers the failure) can mount in the
    // `complete` state with naturalWidth 0 and fire NEITHER onLoad nor
    // onError — React attaches the handlers after the cached result resolves.
    // Without this, that image stays a broken-image box forever, which is
    // exactly the cold-load failure mode the audit saw. Inspecting the node
    // synchronously on attach lets us flip to the poster glyph immediately.
    ref: (node) => {
      if (!node) return;
      if (node.complete) {
        if (node.naturalWidth === 0 || node.naturalHeight === 0) setFailed();
        else if (node.naturalWidth < 10 || node.naturalHeight < 10) setFailed();
        // Cached-SUCCESS case: an image already decoded at mount fires neither
        // onLoad nor onError, so without this the card stayed opacity:0
        // ("loading") forever — the market grid rendered ~37/38 blank cards on
        // cold/cached load. Reveal a valid cached image immediately.
        else setLoaded();
      }
    },
    onLoad: (e) => {
      // Steam CDN sometimes returns 200 with a tiny/transparent pixel for
      // items whose source image was delisted — onError never fires, so
      // we'd render an "empty rectangle" card. Treat suspiciously small
      // natural dimensions as a load failure and fall back to the poster.
      if (e.target.naturalWidth < 10 || e.target.naturalHeight < 10) {
        setFailed();
      } else {
        setLoaded();
      }
    },
    onError: () => setFailed()
  });
}

/**
 * Avatar image with graceful fallback to a two-letter initials chip.
 * Many surfaces (nav, stall hero, seller strip, messages) render a
 * Steam avatar URL directly — when the CDN 404s (renamed user,
 * rate-limit, transient outage) the default `<img>` tag shows a broken
 * image icon, which reads as a bug. This primitive flips to the same
 * initials chip we already use for users with no avatarUrl. The styling
 * hooks live at the call site so each surface can size / position the
 * image however it needs; we only own the fallback swap behavior.
 */
export function Avatar({ src, name, alt, className, style }) {
  const [failed, setFailed] = useState(false);
  // Clear the failed flag when `src` changes — a React-recycled Avatar
  // (same seller-cell DOM slot, new seller after a marketplace refresh)
  // would otherwise stay stuck on the initials chip for a valid new URL.
  useEffect(() => { setFailed(false); }, [src]);
  // Zero-width and filler characters (a "blank" Steam name of U+3164) show as
  // nothing, so they make no initials; and two characters, not two UTF-16
  // units, so "B💀b" is not cut to "B" and half an emoji (drawn as �).
  const safeName = (name || '').replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim() || 'U';
  const initials = Array.from(safeName).slice(0, 2).join('').toUpperCase();
  if (!src || failed) {
    // Caller-provided styling wins — we only seed sensible defaults when
    // the caller didn't specify size / background.
    const wrapStyle = Object.assign({
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      fontWeight: 700, fontSize: 13, color: 'var(--text-primary)',
      background: 'var(--bg-card)', border: '1px solid var(--border)',
      borderRadius: '50%', width: 32, height: 32
    }, style || {});
    // An image stand-in: read as the name, not the two initials (aria-label
    // alone is ignored on a plain span). alt '' marks it decorative.
    return alt === ''
      ? h('span', { className, style: wrapStyle, 'aria-hidden': 'true' }, initials)
      : h('span', { className, style: wrapStyle, role: 'img', 'aria-label': alt || safeName }, initials);
  }
  return h('img', {
    src,
    alt: alt === '' ? '' : (alt || safeName),
    loading: 'lazy',
    decoding: 'async',
    draggable: false,
    className,
    style,
    onError: () => setFailed(true)
  });
}

// Rarity colour map — fallback ONLY. The CSFloat-accurate gradient pills
// for the shipped s&box tiers (Standard / Limited / Off-Market) live in
// design.css as `.rarity-badge.rarity-{tier}` rules. This map is the
// inline-style fallback for any tier the stylesheet does NOT cover
// (future seed data: Scarce / Rare / Legendary) so the badge still gets
// a sensible colour instead of falling back to flat gray.
//
// CRITICAL: do NOT add Standard / Limited / Off-Market here. Emitting an
// inline `style` for a CSS-covered tier overrides the class gradient
// (inline beats class specificity) and the badge loses its CSFloat look.
const RARITY_COLORS = {
  'Scarce':     '#d4a418', // amber
  'Rare':       '#1ea5ff', // cta blue
  'Legendary':  '#8b5cf6'  // purple
};
// Tiers whose full visual treatment is owned by design.css. For these we
// emit the class only and pass NO inline style, so the gradient pill,
// accent left-rail, and per-theme text colour all apply correctly.
const CSS_STYLED_RARITIES = new Set(['Standard', 'Limited', 'Off-Market']);
export function RarityBadge({ rarity }) {
  // Guard: a missing rarity (non-entity payload / partial DTO) otherwise
  // rendered an empty colored pill with a meaningless `rarity-undefined`
  // class. Render nothing instead — matches how the other primitives bail
  // on absent data.
  if (!rarity) return null;
  // Normalise to a string — defensive against a numeric / enum-object
  // rarity slipping through from an unexpected payload shape.
  const tier = String(rarity);
  // Boss QA D3 — items priced and live on the market were rendering an
  // "OFF-Market" badge because the schema's `rarity = 'Off-Market'` value
  // means low-supply (<5% of total) for s&box items. The badge text was
  // read as "no longer for sale", which contradicted the visible price.
  // Map the underlying Off-Market rarity to a clearer "Scarce" label
  // while keeping the data layer + filter chips on the original token.
  const display = tier === 'Off-Market' ? 'Scarce' : tier;
  // 2026-05-20: the CSFloat-1:1 parity tooltip (design.css ship #10304 —
  // `.db-table .rarity-badge[title]::after`) was wired up CSS-side but never
  // fired because RarityBadge emitted no `title`. Supply a concise tier
  // description (mirrors the cf-rarity-legend copy in csfloat-modals.js) so
  // the hover tooltip works on /db rows as the stylesheet intends. Keyed on
  // the canonical `tier`; an Off-Market pill reads "Scarce" in its tooltip
  // too, as on the Database legend (the tier's internal name never shows).
  const RARITY_TITLE = {
    'Standard':   'Standard — common items.',
    'Off-Market': 'Scarce — limited-supply items Steam still sells.',
    'Limited':    'Limited — Steam no longer sells these.'
  };
  // a11y: the gradient + text alone don't tell assistive tech this pill
  // is a rarity tier — give it an explicit role + label.
  const base = {
    className: `rarity-badge rarity-${tier}`,
    role: 'img',
    'aria-label': `Rarity: ${display}`,
    title: RARITY_TITLE[tier] || `${display} rarity`
  };
  // CSS-covered tier → class only; the stylesheet draws the pill.
  if (CSS_STYLED_RARITIES.has(tier)) return h('span', base, display);
  // Unknown tier → inline-style fallback so it still reads as a tier.
  const color = RARITY_COLORS[tier] || RARITY_COLORS[display] || 'var(--ink-2)';
  const tint = `color-mix(in oklab, ${color} 16%, transparent)`;
  const edge = `color-mix(in oklab, ${color} 38%, transparent)`;
  return h('span', Object.assign({}, base, {
    style: { color, background: tint, border: `1px solid ${edge}` }
  }), display);
}

export function RarityBar({ score, compact }) {
  // Guard: a non-numeric / NaN score (partial DTO, unparseable string)
  // otherwise rendered `width: NaN%` (bar collapses) and the literal
  // text "NaN" — matches the NaN-safety pattern in fmt() / timeAgo().
  const raw = parseFloat(score);
  const val = Number.isFinite(raw) ? raw : 0;
  // Clamp to 0–100 so an out-of-range score can't overflow the track.
  const pct = Math.min(100, Math.max(0, Math.round(val * 100)));
  return h('div', { className: 'rarity-bar-wrap' },
    h('div', { className: 'rarity-bar-outer', style: compact ? { width: 60 } : {} },
      h('div', { className: 'rarity-bar-inner', style: { width: pct + '%' } })
    ),
    h('span', { className: 'rarity-score-val' }, val.toFixed(4))
  );
}

/* (2026-05-21) `FloatBar` removed. s&box items have no float/wear/
   paint-seed mechanic, so the component had been gutted to `return
   null` and every call site is now deleted — keeping a dead export
   only invited new callers to wire up CS-only chrome. */

/**
 * Price-history sparkline with a hover tooltip and min/max markers. The
 * tooltip follows the mouse along the x axis and snaps to the nearest
 * data point. Pure inline SVG — no external chart lib.
 */
export function Sparkline({ data, color, height, showAxes, showVolume }) {
  const [hover, setHover] = useState(null);
  if (!data || data.length < 2) return null;
  // Default to CSFloat's signature price-line blue (rgb(35,123,255)) so a
  // caller that forgets `color` still draws the on-brand thin blue line
  // instead of a muted gray that reads as "disabled". This also guards the
  // gradient-id expression below from `undefined.replace`. The ItemModal
  // passes an explicit trend color (var(--up)/var(--down)) for its red/green
  // up-or-down semantics, so this default only affects color-less callers
  // (notification feed, profile chips) — which should look like CSFloat.
  const colorSafe = color || 'rgb(35,123,255)';
  // Keep the original index alongside the price so the dayLabel lookup
  // and min/max markers stay correct after we drop bad points. A single
  // NaN price (malformed history row, in-flight DTO) would otherwise
  // poison Math.min/Math.max → every coordinate becomes NaN → the SVG
  // path string is `NaN,NaN …` and the whole chart renders blank.
  const series = data
    .map((d, i) => ({ price: parseFloat(d && d.price), label: d && d.dayLabel,
                      volume: Math.max(0, parseInt(d && d.volume, 10) || 0), at: Number(d && d.recordedAt) }))
    .filter(d => Number.isFinite(d.price));
  // Need at least two real points to draw a line.
  if (series.length < 2) return null;
  const prices = series.map(d => d.price);
  const min = Math.min(...prices), max = Math.max(...prices);
  const range = max - min || 1;
  const W = 600, H = height || 140;
  // When axis labels are enabled (item-page variant only — see `showAxes`
  // below) reserve a strip at the bottom of the viewBox so the date ticks
  // sit *below* the plotted line instead of overlapping it / getting
  // clipped at the SVG edge. Small inline sparklines (cards, bid chart,
  // notification feed) pass no `showAxes`, so they keep the full band and
  // gain zero axis chrome.
  const axisH = showAxes ? 22 : 0;
  // Volume bars (item-page chart only, `showVolume`): each history row's
  // `volume` is the number of SkinBox sales recorded that day (Steam-sync
  // rows write 0), drawn as bars in a strip under the line with their own
  // trade-count tick on the right. No sales in the series = no strip, so
  // a Steam-price-only line doesn't grow an empty band.
  const maxVol = showVolume ? Math.max(0, ...series.map(d => d.volume)) : 0;
  const volH = maxVol > 0 ? Math.round(H * 0.26) : 0;
  const padTop = H * 0.09, bandH = H * 0.82 - axisH - volH;
  const lineFloor = volH > 0 ? H - axisH - volH : H;

  // Days sit where they fall in time: rows exist only for days with a sale, so
  // even spacing drew a two-month gap as wide as one day.
  const t0 = series[0].at, span = series[series.length - 1].at - t0;
  const timed = span > 0 && series.every((d, i) => Number.isFinite(d.at) && (i === 0 || d.at >= series[i - 1].at));
  const pts = series.map((d, i) => {
    const x = (timed ? (d.at - t0) / span : i / (series.length - 1)) * W;
    // A flat series (every sale at one price) sits mid-band; at the floor
    // it ran along the bottom edge under the min label.
    const frac = max === min ? 0.5 : (d.price - min) / range;
    const y = H - axisH - volH - frac * bandH - padTop;
    return { x, y, price: d.price, label: d.label, volume: d.volume };
  });
  const polyline = pts.map(p => `${p.x},${p.y}`).join(' ');
  const area = `0,${lineFloor} ${polyline} ${W},${lineFloor}`;
  // Bars are centred on their point and clamped inside the viewBox so the
  // first and last days aren't cut in half at the edges.
  const minGap = Math.min(...pts.slice(1).map((p, i) => p.x - pts[i].x));
  const barW = Math.max(2, Math.min(18, minGap * 0.6));
  // The tick sits at the top of the strip, the bars top out just below it.
  const volTop = H - axisH - volH, volBand = volH - 20;
  const bars = volH > 0 ? pts.filter(p => p.volume > 0).map(p => {
    const bh = Math.max(1.5, (p.volume / maxVol) * volBand);
    const x = Math.min(W - barW, Math.max(0, p.x - barW / 2));
    return { x, y: H - axisH - bh, h: bh, key: p.x };
  }) : [];
  const totalSales = series.reduce((n, d) => n + d.volume, 0);
  // Hash-ish id that survives non-hex color inputs (e.g. var(--up))
  // so callers can pass design-token colors instead of raw hex.
  const gradId = 'grad-' + String(colorSafe).replace(/[^a-z0-9]/gi, '');
  const minIdx = prices.indexOf(min);
  const maxIdx = prices.indexOf(max);

  // ── Static axis labels (CSFloat parity) ────────────────────────────
  // Opt-in via `showAxes` so only the large item-page price chart gets
  // them; the shared inline sparklines (cards, bid-progression chart,
  // notification feed) stay clean. The caller that owns the item-page
  // chart (modals.js) must pass `showAxes: true` — tracked as a follow-up
  // since that file is outside this component's ownership.
  //
  // X ticks: first / middle / last date, anchored start/middle/end so the
  // outer two never clip at the SVG edges. Colour + font come from the
  // existing `svg.chart text` parity CSS (fill rgb(158,167,177), Roboto);
  // we also set them inline so any wrapper the CSS selector doesn't cover
  // still renders muted, not default black.
  const AXIS_FILL = 'rgb(158,167,177)';
  const dateLabel = (p) => (p && p.label) ? p.label : '';
  // The middle tick sits under the point nearest the centre, and is left out
  // when that point is so far off that its date would run into an outer one.
  const midNear = pts.slice(1, -1).reduce((a, p) => (a && Math.abs(a.x - W / 2) <= Math.abs(p.x - W / 2) ? a : p), null);
  const midPt = midNear && Math.abs(midNear.x - W / 2) < W * 0.18 ? midNear : null;
  const xTicks = showAxes ? [
    { x: 0,     anchor: 'start',  text: dateLabel(pts[0]) },
    midPt && { x: midPt.x, anchor: 'middle', text: dateLabel(midPt) },
    { x: W,     anchor: 'end',    text: dateLabel(pts[pts.length - 1]) }
  ].filter(t => t && t.text) : [];

  // A finger slid along the line reads it like a mouse does.
  const onMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.touches ? e.touches[0] : e).clientX - rect.left) / rect.width * W;
    // Find nearest data point
    let nearest = 0;
    let best = Infinity;
    pts.forEach((p, i) => {
      const d = Math.abs(p.x - relX);
      if (d < best) { best = d; nearest = i; }
    });
    setHover(nearest);
  };

  // Resolve the hovered point safely. The `data` prop can shrink while the
  // pointer is still over the chart — the price-history modal swaps the
  // series when the user clicks a shorter range (7D/1M/…). The stale
  // `hover` index then points past the end of the rebuilt `pts` array, and
  // `pts[hover].x` threw "Cannot read properties of undefined". Clamp the
  // index to the current series so a mid-hover dataset swap can't crash.
  const hoverIdx = hover !== null && hover >= 0 && hover < pts.length ? hover : null;
  const hoverPt  = hoverIdx !== null ? pts[hoverIdx] : null;

  // Batch 828 — a11y label on the SVG so a screen reader announces
  // the chart as "Price history chart, $min to $max, N points" rather
  // than skipping it entirely (svgs default to "image" with no label).
  // Only the item-page chart takes keyboard focus (see onKey below); the
  // small sparklines would add tab stops for little value.
  const firstPrice = prices[0];
  const lastPrice  = prices[prices.length - 1];
  const deltaPct   = firstPrice > 0 ? Math.round(((lastPrice - firstPrice) / firstPrice) * 100) : 0;
  const chartDesc  = `Price history chart, ${prices.length} points. ` +
    `Range ${fmt(min)} to ${fmt(max)}. ` +
    (deltaPct > 0 ? `Up ${deltaPct}% overall.`
     : deltaPct < 0 ? `Down ${Math.abs(deltaPct)}% overall.`
     : 'Flat overall.') +
    (volH > 0 ? ` ${totalSales.toLocaleString()} ${totalSales === 1 ? 'sale' : 'sales'} on SkinBox in this range.` : '') +
    (showAxes ? ' Use the arrow keys to read each day.' : '');
  // The item-page chart (showAxes) takes focus, and the arrow keys walk
  // the same tooltip a pointer shows, so a keyboard user can read a day's
  // price too. The small inline sparklines stay out of the tab order.
  const onKey = (e) => {
    const last = pts.length - 1;
    const cur = hoverIdx === null ? last : hoverIdx;
    const next = e.key === 'ArrowLeft' ? Math.max(0, cur - 1)
      : e.key === 'ArrowRight' ? Math.min(last, cur + 1)
      : e.key === 'Home' ? 0 : e.key === 'End' ? last : null;
    if (next === null) return;
    e.preventDefault();
    setHover(next);
  };
  return h('div', { className: 'sparkline-wrap' },
    h('svg', {
      className: 'chart',
      viewBox: `0 0 ${W} ${H}`,
      preserveAspectRatio: 'none',
      onMouseMove: onMove,
      onTouchStart: onMove,
      onTouchMove: onMove,
      // After a tap the day stays up to be read, until the chart loses focus.
      onMouseLeave: showAxes ? undefined : () => setHover(null),
      onPointerLeave: showAxes ? (e) => { if (e.pointerType === 'mouse') setHover(null); } : undefined,
      tabIndex: showAxes ? 0 : undefined,
      onKeyDown: showAxes ? onKey : undefined,
      onFocus: showAxes ? () => setHover(cur => (cur === null ? pts.length - 1 : cur)) : undefined,
      onBlur: showAxes ? () => setHover(null) : undefined,
      role: 'img',
      'aria-label': chartDesc
    },
      h('defs', null,
        h('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '0', y2: '1' },
          h('stop', { offset: '0%',   stopColor: colorSafe, stopOpacity: '0.35' }),
          h('stop', { offset: '100%', stopColor: colorSafe, stopOpacity: '0' })
        )
      ),
      // Gridlines at 25% / 50% / 75%
      // 2026-05-20: stroke was hardcoded `rgba(255,255,255,0.04)` — invisible
      // on a light theme (white-on-white). Use the design-token border colour
      // at low opacity so the gridlines render correctly in every theme,
      // consistent with the var(--bg)/var(--up)/var(--down) tokens this
      // component already uses for every other stroke/fill.
      [0.25, 0.5, 0.75].map(f => h('line', {
        key: f,
        x1: 0, x2: W, y1: padTop + bandH * f, y2: padTop + bandH * f,
        stroke: 'var(--line, var(--border))', strokeOpacity: 0.5, strokeWidth: 1
      })),
      h('polygon',  { points: area,     fill: `url(#${gradId})` }),
      // Volume strip: a baseline, one bar per day with sales, and the
      // trade-count axis tick (the busiest day's count) on the right.
      volH > 0 && h('g', { className: 'chart-volume', 'data-testid': 'chart-volume' },
        h('line', {
          x1: 0, x2: W, y1: H - axisH, y2: H - axisH,
          stroke: 'var(--line, var(--border))', strokeOpacity: 0.8, strokeWidth: 1
        }),
        bars.map(b => h('rect', {
          key: b.key, x: b.x, y: b.y, width: barW, height: b.h, rx: 1,
          fill: colorSafe, fillOpacity: hoverPt && Math.abs(hoverPt.x - (b.x + barW / 2)) < barW ? 0.75 : 0.4
        })),
        h('text', {
          className: 'axis-tick',
          x: W - 4, y: volTop + 11,
          'text-anchor': 'end',
          fill: AXIS_FILL, fontSize: 10
        }, `${maxVol.toLocaleString()} ${maxVol === 1 ? 'trade' : 'trades'}`)
      ),
      // CSFloat parity: a thin (~1.6px) line, not a heavy 2.2px stroke.
      h('polyline', { points: polyline, fill: 'none', stroke: colorSafe, strokeWidth: '1.6',
                      strokeLinejoin: 'round', strokeLinecap: 'round' }),
      // Min / max dots so the viewer can spot the extremes at a glance
      // (r3 to sit proportionate to the slimmer line, CSFloat-style).
      h('circle', { cx: pts[minIdx].x, cy: pts[minIdx].y, r: 3, fill: 'var(--down)', stroke: 'var(--bg)',  strokeWidth: 2 }),
      h('circle', { cx: pts[maxIdx].x, cy: pts[maxIdx].y, r: 3, fill: 'var(--up)',   stroke: 'var(--bg)',  strokeWidth: 2 }),
      // X-axis date ticks (item-page variant only) — sit in the reserved
      // `axisH` strip at the bottom so they never overlap the plotted line.
      xTicks.map((t, i) => h('text', {
        key: 'xt' + i,
        className: 'axis-tick',
        x: t.x, y: H - 3,
        'text-anchor': t.anchor,
        fill: AXIS_FILL, fontSize: 10
      }, t.text)),
      // Y-axis price extremes (item-page variant only) — max near the top
      // band edge, min near the band floor, hugging the left gutter. Kept
      // out of the small sparklines by the same `showAxes` gate.
      // A flat line sits mid-band, so its one price label sits just above
      // the line rather than at the empty top of the band.
      // The high sits just above the band and the low just below it: inside
      // the band the line ran through them whenever an extreme fell near the
      // left edge.
      showAxes && h('text', {
        className: 'axis-tick',
        x: 4, y: max === min ? pts[0].y - 6 : padTop - 4,
        'text-anchor': 'start',
        fill: AXIS_FILL, fontSize: 10
      }, fmt(max)),
      // One price label is enough when the high and low are the same.
      showAxes && max !== min && h('text', {
        className: 'axis-tick',
        x: 4, y: padTop + bandH + 13,
        'text-anchor': 'start',
        fill: AXIS_FILL, fontSize: 10
      }, fmt(min)),
      // Hover crosshair + point
      hoverPt && h('line', {
        x1: hoverPt.x, x2: hoverPt.x, y1: 0, y2: H,
        stroke: colorSafe, strokeOpacity: 0.25, strokeWidth: 1, strokeDasharray: '3 3'
      }),
      hoverPt && h('circle', {
        cx: hoverPt.x, cy: hoverPt.y, r: 5,
        fill: colorSafe, stroke: 'var(--bg)', strokeWidth: 2
      })
    ),
    // Beside the crosshair, on the side with more room, so it hides neither
    // the day it reads nor what stands under the chart.
    hoverPt && h('div', {
      className: 'sparkline-tooltip' + (hoverPt.x > W / 2 ? ' is-end' : ''),
      style: { left: `${(hoverPt.x / W) * 100}%` },
      // Announces the day the arrow keys land on.
      role: showAxes ? 'status' : undefined
    },
      h('div', { className: 'sparkline-tt-price' }, fmt(hoverPt.price)),
      h('div', { className: 'sparkline-tt-date' }, hoverPt.label || ''),
      volH > 0 && h('div', { className: 'sparkline-tt-date' },
        hoverPt.volume > 0 ? `${hoverPt.volume} ${hoverPt.volume === 1 ? 'sale' : 'sales'}` : 'No sales')
    )
  );
}

// Shared inline "reason / note" drawer — replaces `window.prompt()` across
// moderation + report flows (stall admin-remove, report-review, loadout
// takedown, etc). Accessible dialog semantics (role=dialog,
// aria-labelledby), autofocus-with-cursor-at-end, Esc cancels,
// Ctrl+Enter submits, running char counter, submit disabled on empty.
// Lives in primitives so both app.js and csfloat-modals.js can import
// without creating an import cycle (batches 850–852).
export function ReasonDrawer({ title, hint, initial, cta, busy, onCancel, onSubmit, maxLen = 500, cancelLabel = 'Cancel' }) {
  const [text, setText]   = useState(initial || '');
  const textareaRef       = useRef(null);
  const panelRef          = useRef(null);
  // Per-instance id for the dialog's title element. A stall / profile page
  // renders one ReasonDrawer per review row (admin-remove + report flows),
  // so a hardcoded id collided across every open drawer — `aria-labelledby`
  // then resolved ambiguously and a screen reader announced the wrong
  // drawer's heading. A ref-stored unique id keeps each dialog correctly
  // labelled.
  const titleIdRef = useRef(null);
  if (titleIdRef.current === null) {
    titleIdRef.current = 'reason-drawer-title-' +
      Math.random().toString(36).slice(2, 9);
  }
  const titleId = titleIdRef.current;
  // Batch 1167 — a11y upgrade. Previously the drawer:
  //   • Focused the textarea on mount (good)
  //   • Closed on Escape (good)
  //   • Had NO focus trap, so Tab walked straight out into the page
  //     behind, stranding a keyboard user.
  //   • Did NOT restore focus to the triggering button on close, so a
  //     screen-reader user was dropped on document.body.
  // The single effect below adds both — capture activeElement on mount,
  // restore it on unmount, and intercept Tab to keep focus cycling
  // inside the panel. Pattern matches InfoModal's focus contract.
  //
  // Refs hold the latest onCancel / busy so the effect's deps array
  // can stay empty — without this the trap would tear down + rebuild on
  // every parent re-render (parents pass `() => setX(null)` inline), and
  // each rebuild prematurely restores focus to the trigger, breaking the
  // textarea autofocus the user is mid-typing into.
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  useBackToClose(true, () => { if (!busyRef.current && onCancelRef.current) onCancelRef.current(); });
  useEffect(() => {
    const prev = document.activeElement;
    const id = requestAnimationFrame(() => {
      // Already there: on a busy machine this frame can come after the reader
      // selected the suggested reason, and moving the caret to the end then
      // left it in front of what they typed.
      if (textareaRef.current && textareaRef.current !== document.activeElement) {
        textareaRef.current.focus({ preventScroll: true });
        try {
          const t = textareaRef.current;
          t.selectionStart = t.value.length;
          t.selectionEnd   = t.value.length;
        } catch (_) {}
      }
      // The drawer renders inline, often under a long staff table: bring it
      // up when it opened below the fold (or under the phone tab bar).
      try {
        const r = panelRef.current?.getBoundingClientRect();
        if (r && r.bottom > window.innerHeight - 80) panelRef.current.scrollIntoView({ block: 'center' });
      } catch (_) {}
    });
    const onKey = (e) => {
      if (e.key === 'Escape' && !busyRef.current) { e.stopPropagation(); onCancelRef.current && onCancelRef.current(); return; }
      if (e.key !== 'Tab' || !panelRef.current) return;
      // Filter to focusables actually rendered (visible, not display:none).
      // A ReasonDrawer body holds an enabled/disabled state on the Submit
      // button depending on draft length — disabled buttons are skipped
      // by the trap naturally via the :not([disabled]) selector.
      const focusables = Array.prototype.filter.call(
        panelRef.current.querySelectorAll(
          'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
        ),
        el => {
          if (el.offsetParent === null && getComputedStyle(el).position !== 'fixed') return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
      );
      if (!focusables.length) return;
      const first = focusables[0];
      const last  = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !panelRef.current.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !panelRef.current.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener('keydown', onKey);
      try {
        if (prev && typeof prev.focus === 'function' && document.contains(prev)) {
          prev.focus({ preventScroll: true });
        }
      } catch (_) {}
    };
  }, []);
  // Synchronous re-entrancy latch shared by every ReasonDrawer consumer (admin
  // force-release / force-cancel / withdrawal-reject / dispute-action / ban,
  // plus review replies / moderation notes). `busy` is async state, so a rapid
  // double-click — or Ctrl+Enter then Enter-on-button — could fire two POSTs
  // before it re-renders; for the money actions that risks a double payout/
  // refund. This ref latches synchronously and resets when the consumer's
  // onSubmit promise settles (matches submittingRef/busyRef on the customer
  // money path). Sync consumers reset on the next microtask — a harmless no-op.
  const submittingRef = useRef(false);
  const guardedSubmit = (val) => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    Promise.resolve(onSubmit(val)).finally(() => { submittingRef.current = false; });
  };
  const trimmed  = (text || '').trim();
  const canSubmit = trimmed.length > 0 && trimmed.length <= maxLen && !busy;
  return h('div', {
    ref: panelRef,
    className: 'reason-drawer',
    // ReasonDrawer renders inline within its host row (review reply,
    // moderation note) rather than as a top-level overlay, so the
    // dialog has its own focus trap but does NOT claim aria-modal —
    // declaring aria-modal=true on a non-overlay element makes assistive
    // tech treat the rest of the page as inert, which would be a lie
    // here. role=dialog + aria-labelledby still give the surface a
    // proper announced identity.
    role: 'dialog',
    'aria-modal': 'false',
    'aria-labelledby': titleId,
    'aria-describedby': hint ? titleId + '-hint' : undefined
  },
    h('div', {
      id: titleId,
      className: 'reason-drawer-title'
    }, title),
    hint && h('div', { id: titleId + '-hint', className: 'reason-drawer-hint' }, hint),
    h('textarea', {
      ref: textareaRef,
      value: text,
      readOnly: busy,
      maxLength: maxLen,
      rows: 3,
      onChange: (e) => setText(e.target.value),
      onKeyDown: (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && canSubmit) {
          e.preventDefault(); guardedSubmit(trimmed);
        }
      },
      'aria-label': title
    }),
    h('div', { className: 'reason-drawer-foot' },
      h('span', { className: 'reason-drawer-hint' },
        `${trimmed.length}/${maxLen} · Ctrl+Enter to send`),
      h('div', { className: 'reason-drawer-actions' },
        h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: onCancel,
          disabled: busy
        }, cancelLabel),
        h('button', {
          className: 'btn btn-primary btn-sm',
          disabled: !canSubmit,
          onClick: () => guardedSubmit(trimmed)
        }, busy ? 'Sending…' : cta)
      )
    )
  );
}

// Inline date-range filter used next to CSV-export buttons on the
// /profile trades / offers / bids / my-stall sold panels. Two native
// `<input type="date">` controls (browser-native picker, accessible
// for free) wired to caller-provided `from` / `to` epoch-ms state. The
// caller is responsible for using the values to filter the visible row
// list AND to append `?from=…&to=…` query params on the CSV download
// link — matches the controller params added in batch 1101.
//
// Conventions:
//   - Empty input -> caller state is null -> no bound on that side.
//   - `to` is treated as inclusive end-of-day (23:59:59.999) so picking
//     "Mar 31" on the right captures the whole final day.
//   - Bounds are computed in **UTC**, not the browser's local zone. The
//     CSV cells these filters slice are formatted in UTC (the controllers
//     pin SimpleDateFormat to UTC), and the server filters UTC epoch-millis
//     columns raw. Building the window in local time shifted the boundary
//     by the viewer's offset, so a seller west of UTC exporting "Mar 1–31"
//     for taxes got Mar 1 08:00 → Apr 1 07:59 UTC — trades that settled in
//     the first/last hours of a day landed in the wrong month. Date.UTC()
//     keeps the picked calendar day aligned with the UTC row contents.
//   - A clear button surfaces only when at least one bound is set.
export function DateRangeFilter({ from, to, onChange, compact, className }) {
  // Read back with UTC getters so the round-trip (input string -> UTC
  // epoch -> input string) is stable; mixing local getters here with the
  // UTC builders below would show the previous day in the box for users
  // behind UTC.
  const toIsoDay = (ms) => {
    if (ms == null) return '';
    const d = new Date(Number(ms));
    if (isNaN(d.getTime())) return '';
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, '0');
    const day = String(d.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  const fromStartOfDay = (s) => {
    if (!s) return null;
    const [y, m, d] = s.split('-').map(Number);
    if (!y || !m || !d) return null;
    return Date.UTC(y, m - 1, d, 0, 0, 0, 0);
  };
  const fromEndOfDay = (s) => {
    if (!s) return null;
    const [y, m, d] = s.split('-').map(Number);
    if (!y || !m || !d) return null;
    return Date.UTC(y, m - 1, d, 23, 59, 59, 999);
  };
  const hasBound = from != null || to != null;
  return h('span', {
    className: 'date-range-filter' + (compact ? ' is-compact' : '') + (className ? ' ' + className : '')
  },
    h('span', null, 'From'),
    h('input', {
      type: 'date',
      value: toIsoDay(from),
      max:   toIsoDay(to) || undefined,
      onChange: (e) => onChange({ from: fromStartOfDay(e.target.value), to }),
      'aria-label': 'Date range start'
    }),
    h('span', null, 'To'),
    h('input', {
      type: 'date',
      value: toIsoDay(to),
      min:   toIsoDay(from) || undefined,
      onChange: (e) => onChange({ from, to: fromEndOfDay(e.target.value) }),
      'aria-label': 'Date range end'
    }),
    hasBound && h('button', {
      type: 'button',
      className: 'btn btn-ghost btn-sm',
      onClick: () => onChange({ from: null, to: null }),
      title: 'Clear date filter',
      'aria-label': 'Clear date filter'
    }, '×')
  );
}

// Helper: append ?from=&to= to a CSV-export URL when bounds are set.
// Used by the CSV anchor links so a user filtering "last quarter" gets
// the matching server-side slice in the download.
export function appendDateRange(href, from, to) {
  if (from == null && to == null) return href;
  const sep = href.includes('?') ? '&' : '?';
  const parts = [];
  if (from != null) parts.push('from=' + encodeURIComponent(String(from)));
  if (to   != null) parts.push('to='   + encodeURIComponent(String(to)));
  return href + sep + parts.join('&');
}

// ── Price freshness chip ─────────────────────────────────────────
// Surfaces "Prices updated Xs ago" so a buyer can tell at a glance
// the floor numbers haven't drifted from reality. Reads
// /api/items/price-refresh-status which reports the more-recent of:
//   • ListingFloorRefreshService (every 60s — covers cancels, sales,
//     new listings — the dominant signal)
//   • SteamMarketPriceService    (one item every few seconds, hottest first
//     for unlisted items, rate-limited)
// Polls every 30s — same cadence as the marketplace grid's silent
// refetch so the chip and the prices stay in lockstep. A separate
// 15s in-place tick advances `timeAgo()` between server polls so
// the chip doesn't freeze at "Just now". Visibility-gated so a
// backgrounded tab doesn't tick.
//
// Variants:
//   • default → full-card chip (used above the marketplace grid)
//   • compact: true → slim inline variant (used in the Sell modal
//     where vertical space is tight)
export function PriceFreshnessChip({ compact = false }) {
  const [status, setStatus] = useState(null);
  const [, forceTick] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/items/price-refresh-status', { credentials: 'same-origin' });
        if (!r.ok) return;
        const d = await r.json();
        if (alive) setStatus(d);
      } catch (_) { /* silent — chip just hides */ }
    };
    load();
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') load();
    }, 30_000);
    const tickId = setInterval(() => forceTick(n => n + 1), 15_000);
    const onVis = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false;
      clearInterval(id);
      clearInterval(tickId);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);
  if (!status || !(status.lastUpdatedAt > 0)) return null;
  const ageMs = Date.now() - status.lastUpdatedAt;
  // Stale-after threshold — if the last sweep was more than 5 min
  // ago, paint amber so the user (and ops) notice the scheduler is
  // wedged. Healthy: green. Sweep cadence is 60s so anything past
  // 300s is genuinely off the rails.
  const stale = ageMs > 5 * 60_000;
  const text       = 'Prices updated ' + timeAgo(status.lastUpdatedAt).replace(/^Just now$/, 'just now');
  const titleAttr  = 'Last checked: ' + new Date(status.lastUpdatedAt).toLocaleString()
                   + '\nMarket floor prices are checked every minute. Each item\'s Steam price shows its own age.';
  if (compact) {
    return h('span', {
      className: 'price-freshness-chip is-compact' + (stale ? ' is-stale' : ''),
      title: titleAttr
    },
      h('span', { className: 'live-dot', 'aria-hidden': 'true' }),
      text
    );
  }
  return h('div', {
    className: 'price-freshness-chip' + (stale ? ' is-stale' : ''),
    title: titleAttr,
    role: 'status',
    'aria-live': 'polite'
  },
    h('span', { className: 'live-dot', 'aria-hidden': 'true' }),
    text
  );
}

// "Did you mean" links under a search that found nothing: skins whose names
// are a typo away ("wizzard"), or that match but nobody is selling.
export function NearestNames({ q }) {
  const [rows, setRows] = useState([]);
  useEffect(() => {
    let alive = true;
    setRows([]);
    fetch(`/api/items?q=${encodeURIComponent(q)}&near=true`, { credentials: 'same-origin' })
      .then(r => (r.ok ? r.json() : []))
      .then(d => { if (alive && Array.isArray(d)) setRows(d.slice(0, 3)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [q]);
  if (!rows.length) return null;
  return h('div', { className: 'empty-state-actions', role: 'group', 'aria-label': 'Did you mean', 'data-testid': 'market-empty-near' },
    h('span', null, 'Did you mean'),
    rows.map(i => h('a', { key: i.id, className: 'btn btn-ghost', href: `/item/${i.id}` }, i.name)));
}

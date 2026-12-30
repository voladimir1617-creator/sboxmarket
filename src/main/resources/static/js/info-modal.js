// Shared shell for every info-style modal. Lives in its own file so both
// modals.js and csfloat-modals.js can import it without circular deps.
//
// When the `inline` global class `full-page-mode` is present on the document
// (App sets it based on the current route), the info-modal renders as a
// full-width page region instead of an overlay. CSS handles the difference.
// This is how we make /profile, /wallet, /help, /admin, etc. look like real
// pages in CSFloat's shape without rewriting every modal body.
import { React, h, useState, useEffect, useRef, signInWithSteam } from './utils.js';
import { followInternalLink } from './router.js';

// "Watchlist · 7 items": the name is the title, the count a quiet note after it.
function titleParts(title) {
  const m = typeof title === 'string' && title.match(/^(.+?) · (\d.*)$/);
  return m ? [m[1], h('span', { key: 'n', className: 'title-note' }, h('span', { className: 'visually-hidden' }, ' · '), m[2])] : [title];
}

export function InfoModal({ title, onClose, children, wide }) {
  // Batch 821 — a11y: proper focus management + Escape-to-close.
  // Previous InfoModal shipped without `role=dialog` / `aria-modal=true`,
  // without a focus jump into the modal, and without Escape handling.
  // Keyboard-only users were stranded on the triggering button; screen
  // readers didn't announce the dialog. Fixes:
  //   1. role=dialog + aria-modal=true so assistive tech knows to
  //      trap user attention.
  //   2. aria-labelledby pointing at the header so SR reads the title.
  //   3. Focus moves to the close button on mount. Previous focus is
  //      remembered and restored on unmount so closing the modal
  //      returns the user to the button they pressed.
  //   4. Escape key calls onClose — the backdrop click still works for
  //      mouse users.
  //
  // None of this changes visual behaviour. Pure a11y lift.
  const panelRef = useRef(null);
  const closeRef = useRef(null);
  // Callers pass onClose inline, so it's a new function on every parent
  // render. Keying the effect on it re-ran the focus jump on every
  // keystroke in a child input (stall review box, stall filter, report
  // box) and parked focus on ✕, where the next Space closed the page.
  // Read the latest handler through a ref and run the effect once.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // On a full-page route (/settings, /offers, /watchlist, …) the panel is
  // the page, not a popup: role=dialog + aria-modal there told screen
  // readers the header nav and footer were inert. Read after commit, when
  // App has set .full-page-mode for this route (same test as below).
  const [asPage, setAsPage] = useState(false);
  React.useLayoutEffect(() => {
    setAsPage(!!document.querySelector('.site-root.full-page-mode'));
  }, []);
  useEffect(() => {
    const prev = document.activeElement;
    // Defer one tick so React has committed the DOM.
    // On a full-page route the panel is the page itself: it is not a
    // popup, so don't steal focus to ✕ and don't trap Tab inside it (the
    // trap made the header nav, search and footer unreachable by keyboard).
    const isPage = () => !!document.querySelector('.site-root.full-page-mode');
    // As a page, it unmounts because the user went to another page; handing
    // focus back to whatever had it on arrival (often a footer link) pulled
    // focus off the link the user had just followed, to somewhere offscreen.
    const pageAtMount = isPage();
    const id = requestAnimationFrame(() => {
      if (closeRef.current && !isPage()) {
        try { closeRef.current.focus({ preventScroll: true }); }
        catch { closeRef.current.focus(); }
      }
    });
    const onKey = (e) => {
      const onClose = onCloseRef.current;
      if (e.key === 'Escape' && typeof onClose === 'function') {
        // If a child dialog is stacked on top of this full-page modal — a second
        // .modal-backdrop (e.g. the trades confirm-receipt / leave-review modal)
        // or a .cart-confirm-backdrop — let ITS own handler take Escape rather
        // than closing the whole page out from under it. A bare full-page modal
        // has exactly one .modal-backdrop, so Escape still closes it normally.
        // Also bail for any open global-nav dropdown (mini-cart, currency /
        // language pickers, notifications bell): they render with NO
        // .modal-backdrop (so the count check above misses them) but have their
        // own Escape→close handlers, so without this Escape on an InfoModal
        // route (/profile, /wallet, /offers, …) closed the whole page instead of
        // just the open dropdown. Mirrors the app-level Escape guard in app.js.
        if (document.querySelectorAll('.modal-backdrop').length > 1 ||
            document.querySelector('.cart-confirm-backdrop') ||
            document.querySelector('.csfloat-cart-popover-container, .nav-picker-panel, .notif-dropdown, #user-menu-panel') ||
            // Full-page-mode routes (/db, /sell, /wallet, /profile, /cart, /loadout,
            // /watchlist, /offers, /buy-orders) render the InfoModal AS the page, not
            // a dismissable dialog. Escape must NOT navigate away from a destination
            // page reached via nav — that's the "Escape over-navigates off the page"
            // anti-pattern (pressing Esc on /db jumped to /market). The user leaves
            // via the nav/back. Genuine popped modals (non-full-page routes, or
            // stacked dialogs caught by the >1 / dropdown checks above) still close.
            document.querySelector('.site-root.full-page-mode')) return;
        e.stopPropagation();
        onClose();
        return;
      }
      // Focus trap: aria-modal alone does NOT keep Tab inside the dialog,
      // so without this a keyboard user tabs straight out into the
      // background page. Cycle focus across the panel's focusables.
      if (e.key === 'Tab' && panelRef.current && !isPage()) {
        // Filter out hidden elements: a modal body can hold conditionally
        // styled or collapsed-section controls. Calling .focus() on a
        // display:none / zero-size element silently no-ops, which would
        // break the trap and let the user tab out into the page. offsetParent
        // is null for display:none; the rect check also catches
        // visibility:hidden and zero-size nodes.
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
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey && (active === first || !panelRef.current.contains(active))) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && (active === last || !panelRef.current.contains(active))) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      cancelAnimationFrame(id);
      document.removeEventListener('keydown', onKey);
      // Restore focus to the trigger so keyboard / screen-reader users
      // resume where they were. Guard against a trigger that was
      // removed from the DOM mid-lifecycle.
      try {
        if (!pageAtMount && prev && typeof prev.focus === 'function' && document.contains(prev)) {
          prev.focus({ preventScroll: true });
        }
      } catch (_) {}
    };
  }, []);
  // Only wire aria-labelledby when there's a real title — otherwise it
  // would point screen readers at an empty <h1> and announce nothing.
  const hasTitle = title != null && String(title).trim() !== '';
  const headerId = hasTitle
    ? 'info-modal-h-' + String(title).replace(/[^a-z0-9]/gi, '-').toLowerCase()
    : null;
  /* In full-page mode (.site-root.full-page-mode), the .modal-backdrop is
     `position: static` and fills normal page flow — clicking anywhere on
     the page outside the .modal would otherwise navigate back to /. Skip
     the onClose call when full-page-mode is active so dedicated routes
     (/wallet, /profile, /cart, /watchlist, etc.) read like real pages. */
  const handleBackdropClick = (e) => {
    if (document.querySelector('.site-root.full-page-mode')) return;
    onClose && onClose();
  };
  return h('div', { className: 'modal-backdrop', onClick: handleBackdropClick },
    h('div', {
      ref: panelRef,
      // id="main" so the "Skip to main content" link resolves on every
      // full-page route that renders inside InfoModal (/wallet, /profile,
      // /help, /faq, …) — without it the skip-link was dead everywhere
      // except home and /market. Only one #main is ever in the DOM at a
      // time (InfoModal routes and home/market are mutually exclusive).
      id: 'main',
      className: 'modal info-modal' + (wide ? ' wide' : ''),
      onClick: e => { e.stopPropagation(); followInternalLink(e); },
      role: asPage ? 'main' : 'dialog',
      'aria-modal': asPage ? undefined : 'true',
      'aria-labelledby': headerId || undefined
    },
      h('button', {
        ref: closeRef,
        className: 'modal-close',
        onClick: onClose,
        'aria-label': 'Close'
      }, '✕'),
      h('h1', { className: 'info-modal-header', id: headerId || undefined }, ...titleParts(title)),
      h('div', { className: 'info-modal-body' }, children)
    )
  );
}

// Shared "sign in required" empty state with a real "Sign in through Steam"
// button, used by every modal that hides its content from anonymous
// viewers (Profile, My Stall, Reviews, Trades, Offers, Buy Orders,
// Notifications). Lives here so modals.js AND csfloat-modals.js can
// import it without creating a circular dep.
//
// `mailto`, when provided, renders a secondary "or email …" link below
// the primary Steam button. Use it for surfaces (e.g. /support) where
// the destination is itself a way to reach the team and an anon user
// arriving via a footer/help link should still have a no-login fallback
// instead of hitting a brick wall.
//   { to: 'support@…', subject: '…', label: '…' }
//
// Until the app's first sign-in check answers, `me` is null for everyone,
// so a signed-in visitor saw this gate flash before their page drew. The
// app calls markAuthKnown() once the check answers; until then the gate
// keeps its place but stays invisible.
let authKnown = false;
export function markAuthKnown() { authKnown = true; }
export function isAuthKnown() { return authKnown; }

export function SignInNeededEmptyState({ what, mailto }) {
  const mailHref = mailto && mailto.to
    ? `mailto:${mailto.to}` + (mailto.subject ? `?subject=${encodeURIComponent(mailto.subject)}` : '')
    : null;
  // `empty-authgate` marks this as the sign-in gate, not a tab's "no data" state.
  return h('div', {
    className: 'empty-inline empty-authgate',
    'aria-hidden': authKnown ? undefined : 'true',
    style: authKnown ? undefined : { visibility: 'hidden' }
  },
    h('div', { role: 'heading', 'aria-level': 2, className: 'info-none-title' },
      'Sign in required'),
    h('div', null,
      `Sign in with your Steam account to see ${what}.`),
    h('button', {
      className: 'btn btn-accent',
      onClick: () => { signInWithSteam(); }
    }, 'Sign in through Steam'),
    mailHref && h('div', { className: 'info-note' },
      h('span', null, 'No Steam account? '),
      h('a', {
        className: 'info-link',
        href: mailHref
      }, mailto.label || `Email ${mailto.to}`)
    )
  );
}

// The one frame every signed-in account screen sits in: section list at the
// side on a wide window, a scrolling strip of the same sections on a phone.
// The CSS that places it beside the title is in css/account.css (.acct-nav).
import { h, useRef, useState, useEffect, useLiveRead } from './utils.js';
import { InfoModal } from './info-modal.js';
import { sharedRead } from './api.js';

// Sections that live under /profile. ProfileModal renders these as its tabs.
export const PROFILE_SECTIONS = [
  { id: 'overview',     label: 'Overview' },
  { id: 'personal',     label: 'Personal Info' },
  { id: 'listings',     label: 'Listings' },
  { id: 'transactions', label: 'Transactions' },
  { id: 'buyorders',    label: 'Buy Orders' },
  { id: 'autobids',     label: 'Active Bids' },
  { id: 'trades',       label: 'Trades' },
  { id: 'offers',       label: 'Offers' },
  { id: 'reviews',      label: 'Reviews' },
  { id: 'support',      label: 'Support' },
  { id: 'developers',   label: 'Developers' }
];
// The overview is /profile itself.
export const profilePath = (id) => id === 'overview' ? '/profile' : '/profile/' + id;
const PAGES = [
  { id: 'mystall',       label: 'My Stall',      href: '/me/stall' },
  { id: 'wallet',        label: 'Wallet',        href: '/wallet' },
  { id: 'notifications', label: 'Notifications', href: '/notifications' },
  { id: 'settings',      label: 'Settings',      href: '/settings' }
];

// A bot-delivered sale has nothing for the seller to send: the row itself says
// "no action needed", so it is not their to-do.
export const waitsOnMe = (t, uid) => (t.sellerUserId === uid && (t.state === 'PENDING_SELLER_ACCEPT' ||
    (t.state === 'PENDING_SELLER_SEND' && !(t.botManaged === true || !!t.botDeliveryState)))) ||
  (t.buyerUserId === uid && t.state === 'PENDING_BUYER_CONFIRM' &&
    !['declined', 'expired', 'canceled', 'canceled_2fa', 'invalid_items'].includes(String(t.botDeliveryState || '').toLowerCase()));
// What waits on this user, per section: the numbers beside Trades, Offers and
// Support. The last answer is kept, so moving between account pages does not
// blink them away. `refresh`: any value whose change asks again.
let lastBadges = { uid: null, counts: {} };
const getJson = async (url) => {
  try {
    const r = await sharedRead(url);
    return r.ok ? await r.json() : null;
  } catch (_) { return null; }
};
export function useAccountBadges(me, refresh) {
  const uid = me?.id;
  const [counts, setCounts] = useState(() => (uid && lastBadges.uid === uid ? lastBadges.counts : {}));
  // The header re-reads by itself, after a phone's sleep or a lost signal too;
  // these numbers stayed as they were beside it.
  const loadRef = useRef(null);
  useLiveRead(() => loadRef.current?.(), uid, 45_000);
  useEffect(() => {
    if (!uid) { setCounts({}); return; }
    let alive = true;
    const put = (part) => {
      if (!alive) return;
      lastBadges = { uid, counts: { ...(lastBadges.uid === uid ? lastBadges.counts : {}), ...part } };
      setCounts(lastBadges.counts);
    };
    const load = async () => {
      // null = load failed: the counts already shown stay.
      const [tr, oc, ti] = await Promise.all([
        getJson('/api/trades'), getJson('/api/offers/counts'), getJson('/api/support/tickets')]);
      const part = {};
      // rows: the overview names and pictures the last purchases from them.
      if (Array.isArray(tr)) { part.trades = tr.filter(t => waitsOnMe(t, uid)).length; part.rows = tr; }
      // Seller counters wait on this user as buyer: the nav badge counts them too.
      if (oc) part.offers = Number(oc.incomingPending || 0) + Number(oc.countersAwaiting || 0);
      if (Array.isArray(ti)) part.support = ti.filter(t => t.status === 'WAITING_USER').length;
      put(part);
    };
    loadRef.current = load;
    load();
    const onWaiting = (e) => put({ support: Number(e.detail) || 0 });
    // A trade step or offer reply on this page changes these numbers.
    window.addEventListener('sb:trades-changed', load);
    window.addEventListener('sb:offers-changed', load);
    window.addEventListener('sb:support-waiting', onWaiting);
    return () => {
      alive = false;
      window.removeEventListener('sb:trades-changed', load);
      window.removeEventListener('sb:offers-changed', load);
      window.removeEventListener('sb:support-waiting', onWaiting);
    };
  }, [uid, refresh]);
  return counts;
}
export const accountBadge = (n) => n > 0 && h('span', { className: 'profile-tab-badge' }, n > 99 ? '99+' : n);

// `active`: a section or page id. `children`: ProfileModal's own tablist,
// which takes the place of the links to its sections (and counts for itself).
export function AccountNav({ active, me, children }) {
  const ref = useRef(null);
  const badges = useAccountBadges(children ? null : me, active);
  // Keep the current section in view on the phone strip (sideways only).
  useEffect(() => {
    const strip = ref.current;
    const cur = strip && strip.querySelector('[aria-selected="true"], [aria-current="page"]');
    if (!cur || strip.scrollWidth <= strip.clientWidth) return;
    const left = cur.offsetLeft - strip.offsetLeft - 16;
    if (left < strip.scrollLeft || left + cur.offsetWidth + 56 > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left;
  });
  const link = (id, label, href) => h('a', {
    key: id, href, className: `acct-link ${active === id ? 'active' : ''}`,
    'aria-current': active === id ? 'page' : undefined
  }, label, accountBadge(badges[id]));
  return h('div', { ref, className: 'acct-nav' },
    children,
    h('nav', { className: 'acct-links', 'aria-label': 'Account' },
      !children && PROFILE_SECTIONS.map(s => link(s.id, s.label, profilePath(s.id))),
      !children && h('hr', { key: 'hr' }),
      PAGES.map(p => link(p.id, p.label, p.href))));
}

export function AccountPage({ title, onClose, active, me, children }) {
  return h(InfoModal, { title, onClose },
    h(AccountNav, { active, me }),
    h('div', { className: 'acct-main' }, children));
}

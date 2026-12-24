// The one frame every signed-in account screen sits in: section list at the
// side on a wide window, a scrolling strip of the same sections on a phone.
// The CSS that places it beside the title is in css/account.css (.acct-nav).
import { h, useRef, useEffect } from './utils.js';
import { InfoModal } from './info-modal.js';

// Sections that live under /profile. ProfileModal renders these as its tabs.
export const PROFILE_SECTIONS = [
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
const PAGES = [
  { id: 'wallet',        label: 'Wallet',        href: '/wallet' },
  { id: 'notifications', label: 'Notifications', href: '/notifications' },
  { id: 'settings',      label: 'Settings',      href: '/settings' }
];

// `active`: a section or page id. `children`: ProfileModal's own tablist,
// which takes the place of the links to its sections.
export function AccountNav({ active, children }) {
  const ref = useRef(null);
  // Keep the current section in view on the phone strip (sideways only).
  useEffect(() => {
    const strip = ref.current;
    const cur = strip && strip.querySelector('[aria-selected="true"], [aria-current="page"]');
    if (!cur || strip.scrollWidth <= strip.clientWidth) return;
    const left = cur.offsetLeft - strip.offsetLeft - 16;
    if (left < strip.scrollLeft || left + cur.offsetWidth + 32 > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = left;
  });
  const link = (id, label, href) => h('a', {
    key: id, href, className: `acct-link ${active === id ? 'active' : ''}`,
    'aria-current': active === id ? 'page' : undefined
  }, label);
  return h('div', { ref, className: 'acct-nav' },
    children,
    h('nav', { className: 'acct-links', 'aria-label': 'Account' },
      !children && PROFILE_SECTIONS.map(s => link(s.id, s.label, '/profile/' + s.id)),
      !children && h('hr', { key: 'hr' }),
      PAGES.map(p => link(p.id, p.label, p.href))));
}

export function AccountPage({ title, onClose, active, children }) {
  return h(InfoModal, { title, onClose },
    h(AccountNav, { active }),
    h('div', { className: 'acct-main' }, children));
}

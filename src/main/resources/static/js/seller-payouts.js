// Seller payouts card — top of My Stall.
//
// Answers the four questions a seller has about their money: how much can I
// cash out now, how much is still on its way from sales, what have I already
// been paid, and when does the next payout land. Figures come straight from
// GET /api/wallet/payouts; the card does no money arithmetic of its own.
//
// "Request payout" opens the existing Wallet → Withdraw form rather than
// duplicating it, so 2FA, the daily cap, fee preview, dispute holds and the
// Stripe cash-out setup all stay in one place.
import { h, useState, useEffect, fmt } from './utils.js';
import { fetchSellerPayouts } from './api.js';
import { navigate } from './router.js';

const STATUS_LABEL = {
  PENDING:   'On its way',
  COMPLETED: 'Paid',
  CANCELLED: 'Cancelled',
  REJECTED:  'Rejected',
  FAILED:    'Failed',
  REVERSED:  'Returned'
};

const num = (v) => parseFloat(v || 0) || 0;
const day = (ms) => new Date(ms).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
const TEST_MODE = ' Test mode: payouts are recorded, no real money moves.';
// Takes up the room of `text` without showing it or reading it out.
const hold = (text) => h('span', { style: { visibility: 'hidden' } }, text);
const plural = (c, one, many) => c + ' ' + (c === 1 ? one : many);

// Next payout, in one sentence. Order: money already moving, then money the
// seller can request now, then the next sale that releases into the balance.
// No bank date is printed for a payout: no code sets one (Stripe pays the bank
// on its own schedule), so expectedAt / arrivalIfRequestedNow are not shown.
export function nextPayoutLine(p, now = Date.now()) {
  const moving = (p.history || []).find(t => t.status === 'PENDING');
  if (num(p.inFlight && p.inFlight.amount) > 0 && moving) {
    return { date: null, text: 'Your requested payout is waiting to be sent to Stripe.' };
  }
  if (num(p.available) > 0) {
    return { date: null, text: 'You can request a payout now.' };
  }
  if (num(p.held) > 0 && p.heldNextFreeAt) {
    return { date: Math.max(p.heldNextFreeAt, now), text: 'Your recent money can be withdrawn from' };
  }
  if (p.nextReleaseAt) {
    return { date: Math.max(p.nextReleaseAt, now), text: 'Your next sale releases to your balance by' };
  }
  return { date: null, text: 'No payout scheduled. Sales release to your balance once the item is delivered and confirmed.' };
}

export function SellerPayoutsCard({ refreshKey, mask }) {
  const [data, setP] = useState(undefined);     // undefined = loading, null = failed
  const [reload, setReload] = useState(0);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => {
    let alive = true;
    fetchSellerPayouts().then(r => { if (alive) setP(r); });
    return () => { alive = false; };
  }, [refreshKey, reload]);
  const money = mask || fmt;

  if (data === null) {
    return h('section', { className: 'seller-payouts dk-hint', 'data-testid': 'seller-payouts' },
      'Could not load your payouts. ',
      h('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: () => setReload(n => n + 1) }, 'Retry'));
  }

  // While the figures load, the card is drawn at its loaded size with blank
  // amounts, so the stall below it does not jump down when they arrive. The
  // usual sentences hold their lines unseen: on a phone they wrap to two.
  const loading = data === undefined;
  const p = loading ? {} : data;
  const available = num(p.available);
  const pending = p.pending || {};
  const onHold = p.onHold || {};
  const inFlight = p.inFlight || {};
  const paidOut = p.paidOut || {};
  const next = nextPayoutLine(p);
  const history = p.history || [];
  const shown = showAll ? history : history.slice(0, 3);

  const action = loading
    ? { label: 'Request payout', disabled: true, tip: 'Loading your payouts.' }
    : p.frozen
    ? { label: 'Wallet frozen', disabled: true, tip: 'Staff froze this wallet. Open a support ticket to resolve it.' }
    : available <= 0
      ? { label: 'Request payout', disabled: true, tip: num(p.held) > 0
          ? 'Your recent sale and card money can be spent now and withdrawn once its waiting time ends.'
          : num(p.onBids) > 0
          ? 'Your balance is backing auctions you are winning.'
          : 'Nothing to cash out yet. Sale money lands here once the buyer confirms.' }
      : !p.cashoutReady
        ? { label: 'Set up cash-out', disabled: false, tip: 'Link your bank or debit card through Stripe once, then request payouts.' }
        : { label: 'Request payout', disabled: false, tip: 'Opens the withdraw form with your balance.' };

  const tiles = [
    { key: 'available', label: 'Available', amt: available, dir: 'in',
      sub: 'Ready to cash out' + (num(p.held) > 0 ? ' · ' + money(p.held) + ' waiting' : '')
        + (num(p.onBids) > 0 ? ' · ' + money(p.onBids) + ' backing your bids' : '') },
    { key: 'pending', label: 'Pending', amt: num(pending.amount), dir: '',
      sub: (pending.count > 0 ? plural(pending.count, 'sale', 'sales') + ' in escrow' : 'No sales in escrow')
        + (num(onHold.amount) > 0 ? ' · ' + money(onHold.amount) + ' on hold' : '') },
    { key: 'paid', label: 'Paid out', amt: num(paidOut.amount), dir: '',
      sub: (paidOut.count > 0 ? plural(paidOut.count, 'payout', 'payouts') : 'No payouts yet')
        + (num(inFlight.amount) > 0 ? ' · ' + money(inFlight.amount) + ' on its way' : '') }
  ];

  return h('section', {
    className: 'seller-payouts wallet-activity',
    'data-testid': 'seller-payouts',
    'aria-label': 'Payouts',
    'aria-busy': loading ? 'true' : undefined
  },
    h('div', { className: 'wallet-activity-head' },
      h('span', { className: 'wallet-activity-title' }, 'Payouts'),
      h('button', {
        type: 'button',
        // No `btn-accent` class: InfoModal restyles itself (and stretches the
        // button into a footer CTA) whenever it holds a button.btn-accent.
        className: 'seller-payouts-cta',
        disabled: action.disabled,
        title: action.tip,
        'data-testid': 'seller-payouts-request',
        onClick: () => navigate('/wallet/withdraw')
      }, action.label)
    ),
    h('div', { className: 'wallet-activity-grid' },
      tiles.map(t => h('div', {
        key: t.key,
        className: 'wallet-activity-tile ' + t.dir + (t.amt === 0 ? ' is-zero' : ''),
        'data-kind': t.key
      },
        h('div', { className: 'wallet-activity-label' }, t.label),
        h('div', { className: 'wallet-activity-amt' }, loading ? '\u2014' : money(t.amt)),
        h('div', { className: 'wallet-activity-sub' }, loading ? hold(t.sub) : t.sub)
      ))
    ),
    h('div', { className: 'seller-payouts-next', 'data-testid': 'seller-payouts-next' },
      h('strong', null, 'Next payout: '),
      loading ? hold('You can request a payout now.') : next.text,
      !loading && next.date ? h('span', null, ' ', h('strong', null, day(next.date)), '.') : null,
      !p.live && (loading ? hold(TEST_MODE) : h('span', null, TEST_MODE))
    ),
    history.length > 0 && h('div', { className: 'seller-payouts-history' },
      h('div', { className: 'wallet-activity-label' }, 'Payout history'),
      h('div', { role: 'list' },
        shown.map(t => {
          const tone = t.status === 'COMPLETED' ? ' dk-good' : '';
          return h('div', { key: t.id, role: 'listitem', className: 'seller-payouts-row' },
            h('span', null, day(t.createdAt)),
            h('span', { className: 'dk-grow' + tone },
              STATUS_LABEL[t.status] || t.status),
            h('span', { className: 'dk-strong' }, money(t.amount))
          );
        })
      ),
      history.length > 3 && h('button', {
        type: 'button',
        className: 'dk-link',
        onClick: () => setShowAll(v => !v)
      }, showAll ? 'Show fewer' : 'Show all ' + history.length)
    )
  );
}

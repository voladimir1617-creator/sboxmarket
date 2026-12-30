// Seller payouts — the money line on top of My Stall.
//
// One line says what is waiting and until when. "Payout details"
// opens the rest: what can be cashed out now, what is on its way from sales,
// what has been paid, and the history. Figures come from
// GET /api/wallet/payouts; the one sum made here is all money in escrow, the
// disputed part included, as Profile shows it.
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
const TEST_MODE = ' Test mode: no real money moves.';
const plural = (c, one, many) => c + ' ' + (c === 1 ? one : many);

// Next payout, in one sentence. Order: money already moving, then money the
// seller can request now, then the next sale that releases into the balance.
// No bank date is printed for a payout: no code sets one (Stripe pays the bank
// on its own schedule), so expectedAt / arrivalIfRequestedNow are not shown.
export function nextPayoutLine(p, now = Date.now(), emailVerified = true) {
  const moving = (p.history || []).find(t => t.status === 'PENDING');
  if (num(p.inFlight && p.inFlight.amount) > 0 && moving) {
    return { date: null, text: 'Your requested payout is waiting to be sent to Stripe.' };
  }
  if (p.frozen) {
    return { date: null, text: 'Payouts are paused while your wallet is frozen.' };
  }
  if (p.paused) {
    return { date: null, text: 'Payouts are paused until the open dispute is resolved.' };
  }
  // The withdraw page asks for both before it takes a request.
  if (num(p.available) > 0 && !emailVerified) {
    return { date: null, text: 'Verify your email first, then request a payout.' };
  }
  if (num(p.available) > 0 && !p.cashoutReady) {
    return { date: null, text: 'Set up cash-out first, then request a payout.' };
  }
  if (num(p.available) > 0) {
    return { date: null, text: 'You can request a payout now.' };
  }
  if (num(p.held) > 0 && p.heldNextFreeAt) {
    return { date: Math.max(p.heldNextFreeAt, now), text: 'Your waiting money frees up on' };
  }
  if (p.nextReleaseAt) {
    return { date: Math.max(p.nextReleaseAt, now), text: 'Your next sale money arrives by' };
  }
  return { date: null, text: 'Request one once a sale is delivered and confirmed.' };
}

const cents = (v) => Math.round(num(v) * 100);
const escrowOf = (p) => (cents(p.pending?.amount) + cents(p.onHold?.amount)) / 100;

// The money line: [figure, what happens to it, can it be withdrawn now]. Three
// kinds of money, each under its own name: ready to withdraw, paid but still
// waiting, and in escrow, with the part of it that is in dispute. The first of
// them leads; the others follow in short.
function moneyLine(p, money, min) {
  const pending = p.pending || {}, now = Date.now();
  const parts = [], available = num(p.available);
  const ready = available > 0 && available >= min && !p.frozen && !p.paused;
  if (available > 0) {
    parts.push([money(available) + (ready ? ' ready to withdraw' : ' in your wallet'),
      available < min ? `The smallest withdrawal is ${money(min)}.` : '']);
  }
  if (num(p.held) > 0) {
    const inParts = p.heldAllFreeAt && p.heldNextFreeAt && day(p.heldAllFreeAt) !== day(p.heldNextFreeAt);
    const from = p.heldNextFreeAt && `${inParts ? ' in parts' : ''} from ${day(Math.max(p.heldNextFreeAt, now))}.`;
    // Beside money that is ready it is one more sentence, not a second lead.
    if (available > 0) parts[0][1] += ` ${money(p.held)} more${from || ' later.'}`;
    else parts.push([money(p.held) + ' in your wallet', from ? 'Withdraw it' + from : 'You can withdraw it later.']);
  }
  const escrow = escrowOf(p), disputed = num(p.onHold && p.onHold.amount);
  if (escrow > 0) {
    parts.push([money(escrow) + ' in escrow', num(pending.amount) <= 0 ? 'All of it is in dispute, held until support settles it.'
      : p.nextReleaseAt
      ? `Your next sale is paid into your wallet by ${day(Math.max(p.nextReleaseAt, now))}.`
      // On a sale our bot delivers the seller marks nothing sent.
      : pending.byBot > 0 ? 'Paid into your wallet once the buyer has the item.'
      : `Paid when the buyer confirms, or ${p.autoReleaseDays || 8} days after you mark it sent.`,
    num(pending.amount) > 0 && disputed > 0 ? money(disputed) + ' of the total is in dispute' : '']);
  }
  if (!parts.length) parts.push(['Nothing waiting', 'Money from your next sale shows here.']);
  const [[figure, words, note], ...rest] = parts;
  return [figure, (p.frozen || p.paused ? nextPayoutLine(p).text : words.trim())
    + (note ? ' ' + note + '.' : '')
    + rest.map(x => ' Also ' + x[0] + (disputed > 0 ? ', ' + money(disputed) + ' of it in dispute' : '') + '.').join(''), ready];
}

// `bidsInAvailable`: money that can be withdrawn and also backs a leading bid.
export function SellerPayoutsCard({ refreshKey, mask, emailVerified, bidsInAvailable, minWithdrawal = 0 }) {
  const [data, setP] = useState(undefined);     // undefined = loading, null = failed
  const [reload, setReload] = useState(0);
  const [showAll, setShowAll] = useState(false);
  const [open, setOpen] = useState(false);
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

  // While the figures load the line keeps its room, so the stall below it
  // does not jump when they arrive.
  const loading = data === undefined;
  const p = loading ? {} : data;
  const available = num(p.available);
  const pending = p.pending || {};
  const onHold = p.onHold || {};
  const inFlight = p.inFlight || {};
  const paidOut = p.paidOut || {};
  const next = nextPayoutLine(p, Date.now(), emailVerified);
  const history = p.history || [];
  const shown = showAll ? history : history.slice(0, 3);
  const [figure, words, ready] = loading ? ['\u2014', ''] : moneyLine(p, money, minWithdrawal);

  const action = loading
    ? { label: 'Request payout', disabled: true, tip: 'Loading your payouts.' }
    : p.frozen
    ? { label: 'Wallet frozen', disabled: true, tip: 'Staff froze this wallet. Open a support ticket to resolve it.' }
    : p.paused
    ? { label: 'Payouts paused', disabled: true, tip: 'Payouts resume once support resolves the open dispute.' }
    : available <= 0
      ? { label: 'Request payout', disabled: true, tip: num(p.held) > 0
          ? 'Your recent sale and card money can be spent now and withdrawn once its waiting time ends.'
          : num(p.onBids) > 0
          ? 'Your balance is backing auctions you are winning.'
          : 'Nothing to cash out yet. Sale money lands here once the buyer confirms.' }
      : !emailVerified
        ? { label: 'Verify email', to: '/profile', disabled: false, tip: 'Payouts need a verified email address. Opens your profile.' }
      : !p.cashoutReady
        ? { label: 'Set up cash-out', disabled: false, tip: 'Link your bank or debit card through Stripe once, then request payouts.' }
        : { label: 'Request payout', disabled: false, tip: 'Opens the withdraw form with your balance.' };

  // The same money can wait out its days and back a bid.
  const both = p.balance == null ? 0 : (Math.round(num(p.held) * 100) + Math.round(num(p.onBids) * 100) - Math.round(num(p.balance) * 100)) / 100;

  const openSales = num(pending.count) + num(onHold.count);
  const tiles = [
    { key: 'available', label: 'Available', amt: available, dir: 'in',
      sub: num(p.held) > 0 && num(p.onBids) > 0
        ? money(p.held) + ' waiting · ' + money(p.onBids) + ' on bids'
          + (both > 0 ? ' (' + money(both) + ' is in both)' : '')
        : 'Ready to cash out' + (num(p.held) > 0 ? ' · ' + money(p.held) + ' waiting' : '')
          + (num(p.onBids) > 0 ? ' · ' + money(p.onBids) + ' on bids'
            : available > 0 && bidsInAvailable > 0 ? ' · ' + money(bidsInAvailable) + ' of it backs your bids' : '') },
    { key: 'pending', label: 'In escrow', amt: escrowOf(p), dir: '',
      sub: (openSales > 0 ? plural(openSales, 'open sale', 'open sales') : 'No open sales')
        + (num(onHold.amount) > 0 ? ' · ' + money(onHold.amount) + ' of it in dispute' : '') },
    { key: 'paid', label: 'Paid out', amt: num(paidOut.amount), dir: '',
      sub: (paidOut.count > 0 ? plural(paidOut.count, 'payout', 'payouts') : 'No payouts yet')
        + (num(inFlight.amount) > 0 ? ' · ' + money(inFlight.amount) + ' on its way' : '') }
  ];

  // Beside the figure where there is room, under Payout details on a phone.
  const request = (cls, testId) => h('button', {
    type: 'button',
    className: 'btn btn-ghost btn-sm ' + cls,
    disabled: action.disabled,
    title: action.tip,
    'data-testid': testId,
    onClick: () => navigate(action.to || '/wallet/withdraw')
  }, action.label);

  return h('section', {
    className: 'seller-payouts',
    'data-testid': 'seller-payouts',
    'aria-label': 'Payouts',
    'aria-busy': loading ? 'true' : undefined
  },
    h('div', { className: 'seller-payouts-line' },
      h('p', null,
        // On a phone the button is inside the details, so the figure leads to the
        // form too, which says itself what is still to be set up.
        h('strong', null, ready ? h('button', { type: 'button', className: 'dk-link', onClick: () => navigate('/wallet/withdraw') }, figure) : figure), ' ', words),
      h('button', {
        type: 'button', className: 'btn btn-ghost btn-sm',
        'aria-expanded': open, 'aria-controls': 'seller-payouts-details',
        onClick: () => setOpen(v => !v)
      }, open ? 'Hide details' : 'Payout details'),
      request('is-wide', 'seller-payouts-request')
    ),
    h('div', { id: 'seller-payouts-details', className: 'seller-payouts-details', hidden: !open },
    h('div', { className: 'wallet-activity-grid' },
      tiles.map(t => h('div', {
        key: t.key,
        className: 'wallet-activity-tile ' + t.dir + (t.amt === 0 ? ' is-zero' : ''),
        'data-kind': t.key
      },
        h('div', { className: 'wallet-activity-label' }, t.label),
        h('div', { className: 'wallet-activity-amt' }, loading ? '\u2014' : money(t.amt)),
        h('div', { className: 'wallet-activity-sub' }, loading ? null : t.sub)
      ))
    ),
    h('div', { className: 'seller-payouts-next', 'data-testid': 'seller-payouts-next' },
      h('strong', null, 'Next payout: '),
      loading ? null : next.text,
      !loading && next.date ? h('span', null, ' ', h('strong', null, day(next.date)), '.') : null,
      !loading && !p.live && h('span', null, TEST_MODE),
      request('is-phone')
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
    ))
  );
}

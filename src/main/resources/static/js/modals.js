// All modal dialogs. Each modal is a narrow component with a focused prop
// surface — none of them receive the full App state.
import { BRAND } from './brand.js';
import { askConfirm, askCopy, askNotice } from './ask.js';
import {
  h, stored, store, useState, useEffect, useCallback, useMemo, useRef, fmt, timeAgo, steamPriceNote,
  signInWithSteam, toast, focusPastOnUnmount, walletChanged, afterLostReply, LOST_TEXT, failedWrite,
  linkifyText, highlightMatch, useTestMode, testModeCopy, currencySymbol, approxNote, platformFee,
  sellerPayout, sellerPayoutTotal, useCustodyCopy, parseMoneyInput, moneyInputError, serverNow, freeAtText,
  missingFor, promised, depositFor, depositsClosedText, purchasesPausedText, bidTag, itemBidTag, heldOnBids,
  unsentText, keptUnsent, dropUnsent, sendKept, ratingBarsNote, useLiveRead, useLiveThread, dropSent,
  asStored, useMoneySettled, REVIEW_NEEDS_STARS
} from './utils.js';
import {
  ItemImage, RarityBadge, MaterialIcon, LineIcon, Avatar, DateRangeFilter, appendDateRange,
  PriceFreshnessChip, LoadFailed, LoadFailedNote, csvLabel
} from './primitives.js';
import { GridCard, VERIFIED_SELLER_RULE } from './cards.js?v=47';
import { InfoModal, SignInNeededEmptyState, isAuthKnown } from './info-modal.js';
import { AccountNav, AccountPage, PROFILE_SECTIONS, useAccountBadges, accountBadge } from './account-nav.js';
import { navigate, followInternalLink, pushPageStep } from './router.js';
import { buyableNow, maxOverFloor } from './auction-panel.js';
import { BuyOrdersPage } from './csfloat-modals.js';
import { qrPath } from './qr.js';
import { TradeProtectionPanel } from './trade-protection.js';
import { SellerPayoutsCard } from './seller-payouts.js';
import { useDialogA11y, fmtDelay } from './dialog-a11y.js';
export { useDialogA11y, fmtDelay };
import {
  fetchByIds, fetchInventoryWithTotal, fetchMyStallWithTotal, fetchMyPendingEscrow, fetchMyBotCustody,
  fetchPendingActions, fetchMyStallSoldWithTotal, fetchBestOfferPerListing, bulkAdjustStall, relistItem,
  cancelListing, fetchMyVerificationProgress, fetchMyStallEarnings, fetchIncomingOffers,
  fetchOutgoingOffers, markLapsedOffers, acceptOffer, rejectOffer, cancelOffer, counterOffer, depositFunds, confirmDeposit, cancelDeposit,
  withdrawFunds, cancelPendingWithdrawal, fetchConnectStatus, connectOnboard, updateStallListing,
  setAwayMode, fetchProfile, fetchSteamInventory, syncSteam, listFromSteam, fetchBuyOrdersWithTotal,
  deleteBuyOrder, pauseBuyOrder, resumeBuyOrder, cancelAutoBid, cancelAllAutoBids, fetchApiKeys,
  createApiKey, revokeApiKey, revokeAllApiKeys, fetchSupportTickets, fetchSupportTicket,
  createSupportTicket, replySupportTicket, resolveSupportTicket, tradeAccept, tradeMarkSent, tradeConfirm,
  tradeDispute, tradeCancel, fetchTradeProtection, fetchTradeMessagesOrNull, postTradeMessage, noAnswer,
  writeMark, setEmail, verifyEmail, resendEmailVerification, setTradeUrl, enroll2fa, confirm2fa, cancel2fa,
  disable2fa, regenerate2faBackupCodes, fetch2faRecoveryStatus, fetchListings, fetchItemsByIds,
  leaveReview, fetchReviewSummary, fetchMyAuthoredReviews, fetchPendingReviews, deleteReview,
  replyToReview, fetchWalletActivity, fetchWallet, fetchListingsForItem
} from './api.js';
import {
  closedOfferWhy, shownName, pausedLink, bulkInFlight, fmtUsd, useTradePolicy
} from './item-modal.js';

export { InfoModal };

// Amounts shown next to a field that takes US dollars (sell price, offer,
// stall price edit) stay in dollars: fmt() converts to the display
// currency, so a "Floor €9.20" chip used to fill 10.00 into a USD field.
// Negative values keep the sign outside the symbol, like fmt().
// Taking a seller's counter buys the item, so it asks first like Buy now.
// The balance is read fresh: these lists stay open while other money moves.
// Short of money, it offers the top-up instead, as the Buy now dialog does.
const askAcceptCounter = async (offer, onTopUp) => {
  const pay = parseFloat(offer.amount) || 0;
  const w = await fetchWallet();
  const paused = purchasesPausedText(w);
  if (paused) { await askNotice("You can't accept this counter-offer yet", paused); return false; }
  const bal = w ? parseFloat(w.balance) : NaN;
  const held = promised(w);
  const short = missingFor(w, pay);
  const priv = stored('sb_privacy') === '1';
  const label = offer.itemName ? `"${offer.itemName}"` : `offer #${offer.id}`;
  if (short > 0) {
    const title = `Not enough balance to buy ${label} for ${fmt(pay)}`;
    const line = priv ? 'Your free balance is lower than this price.'
      : `Your balance is ${fmt(bal)}, ${held > 0 ? `but ${fmt(held)} is held for auctions you're winning. You are ` : ''}${fmt(short)} short.`;
    const closed = depositsClosedText(w);
    if (closed) await askNotice(title, `${line} ${closed}`);
    else if (await askConfirm({
      title, body: `${line} Add it, then come back here to accept. Nothing is bought until you confirm.`,
      confirmLabel: priv ? 'Add money' : `Add ${fmt(short)}`, cancelLabel: 'Not now'
    })) onTopUp({ href: '/offers/outgoing', label: offer.itemName || 'the item', listingId: offer.listingId, price: pay });
    return false;
  }
  const balanceLine = priv || !Number.isFinite(bal) ? '' : `Balance after: ${fmt(bal - pay)}.`;
  return askConfirm({
    title: `Buy ${label} for ${fmt(pay)}?`,
    body: ["This accepts the seller's counter-offer. Your wallet is charged now and a trade opens.", balanceLine]
      .filter(Boolean).join('\n\n'),
    amount: { label: 'Charged to your wallet', value: fmt(pay), note: approxNote(pay) },
    confirmLabel: `Buy for ${fmt(pay)}`, cancelLabel: 'Not now'
  });
};
// Accepting a counter is a purchase, so a pause on purchases is said above the
// offers before the press. The press itself asks the wallet afresh.
const counterPausedNote = (wallet, outgoing) => {
  const why = purchasesPausedText(wallet);
  return why && (outgoing || []).some(o => o.status === 'PENDING' && o.author === 'SELLER')
    ? h('div', { className: 'item-note is-bad', 'data-testid': 'counter-paused' },
        h('span', null, why, " You can't accept a counter-offer until then."),
        pausedLink(wallet))
    : null;
};
// Taking a listing down counts a buyer's offer left unanswered for a day as
// ignored (SellService.OFFER_ANSWER_GRACE_MS). Said before, while it can still be answered.
const ignoredOffersLine = async (listingIds) => {
  const rows = await Promise.race([fetchIncomingOffers().catch(() => null), new Promise(ok => setTimeout(() => ok(null), 3000))]);
  const n = (rows || []).filter(o => o.status === 'PENDING' && o.author !== 'SELLER' && listingIds.includes(o.listingId)
    && serverNow() - o.createdAt >= 86400000).length;
  return n === 0 ? '' : `${n === 1 ? 'An offer has' : `${n} offers have`} waited more than 24 hours for your answer. `
    + `If you go on, ${n === 1 ? 'it counts' : 'they count'} as ignored in your response rate. To avoid that, answer ${n === 1 ? 'it' : 'them'} in Offers first.`;
};
// ── A price far below what the item goes for ─────────────────────────────
// A slipped decimal ($0.08 for $0.84) is bought within seconds, so the page
// asks once before it goes live. The line is half the going price: 50% is
// already the most this page lets one bulk adjust or auto-accept take off,
// and ordinary undercutting stays far from it. Under 5 cents apart is rounding.
// The Buy Now floor on a sell row, 0 when there is none: an item up only by
// auction carries its lowest bid as lowestPrice, and nobody can buy at that.
const sellFloor = (item, isSteam) =>
  item?.priceIsBid ? 0 : parseFloat(isSteam ? item?.suggestedPrice : item?.lowestPrice) || 0;
const farBelow = (price, going) => going > 0 && price > 0
  && going - price >= 0.045 && price <= going * 0.5;
// What the item goes for: the cheapest Buy Now listing of ANOTHER seller, or
// else the middle (of two, the lower) of the other prices we know. One odd
// number, such as an auction opened at $0.01, must not hide a slip.
const goingPrice = (othersFloor, ...known) => {
  const real = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  if (real(othersFloor)) return real(othersFloor);
  const rest = known.map(real).filter(Boolean).sort((a, b) => a - b);
  return rest.length ? rest[(rest.length - 1) >> 1] : 0;
};
// Read when the answer matters. `read: false` when the market did not answer
// in time: the caller then goes by the prices it already has.
const readGoing = async (itemId, sellerId) => {
  if (!itemId) return { read: false };
  try {
    const rows = await Promise.race([
      fetchListingsForItem(itemId),
      new Promise((_, no) => setTimeout(() => no(new Error('slow')), 4000))
    ]);
    const asks = rows
      .filter(l => l && l.listingType !== 'AUCTION' && !l.hidden && l.sellerUserId !== sellerId)
      .map(l => parseFloat(l.price)).filter(n => n > 0);
    return { read: true, floor: asks.length ? Math.min(...asks) : null, steam: rows[0]?.item?.steamPrice };
  } catch (_) { return { read: false }; }
};
const farBelowWords = (price, going, money) =>
  `${money(going - price)} (${Math.round((1 - price / going) * 100)}%) below the ${money(going)} it goes for`;
const askLowPrice = ({ title, price, going, confirmLabel }) => askConfirm({
  title,
  body: `That is ${farBelowWords(price, going, fmtUsd)}. Someone could buy it within seconds. Check the decimal point.`,
  amount: { label: 'You receive after the 2% fee', value: fmtUsd(sellerPayout(price)) },
  confirmLabel, cancelLabel: 'Change the price', danger: true
});
// Accepting a buyer's offer sells at once, so the same question goes first.
const okToSellForOffer = async (offer) => {
  const amount = parseFloat(offer?.amount);
  if (!(amount > 0)) return true;
  const m = await readGoing(offer.itemId, offer.sellerUserId);
  const going = goingPrice(m.floor, m.steam, offer.askingPrice);
  if (!farBelow(amount, going)) return true;
  return askConfirm({
    title: `Sell ${offer.itemName ? `"${offer.itemName}"` : 'this item'} for ${fmt(amount)}?`,
    body: `That is ${farBelowWords(amount, going, fmt)}. Accepting sells it now.`,
    amount: { label: 'You receive after the 2% fee', value: fmt(sellerPayout(amount)) },
    confirmLabel: `Sell for ${fmt(amount)}`, cancelLabel: 'Not now', danger: true
  });
};

/**
 * WHAT THE BUYER ACTUALLY RECEIVES, AND WHEN — stated on the page where the
 * buying decision is made, not discovered afterwards.
 *
 * The wallet debit is instant and the site says so in several places. What
 * arrives is not. On a listing owned by another user, delivery is a human
 * being sending a Steam trade offer by hand; the money sits in escrow until
 * the buyer confirms it arrived, and if the seller never sends it the trade
 * auto-cancels and refunds. A buyer who expected an instant item and instead
 * waits on a person opens a dispute — this codebase has already paid for
 * exactly that ambiguity on the escrow path.
 *
 * Until now the ONLY surface that said any of this was the multi-item cart
 * confirm. The single-item Buy Now path — the common one — went from an item
 * page that said nothing to a dialog that said "an escrow trade opens with
 * the seller", which names a mechanism and answers neither question. The same
 * purchase made two ways gave two different pictures of what the buyer was
 * agreeing to.
 *
 * `sellerUserId == null` is the platform's own inventory: held by SkinBox,
 * delivered in-platform, nobody to wait on. Anything else is a person.
 *
 * `days` comes from the server (GET /api/listings/delivery-policy, the same
 * `trade.seller-response-days` the auto-cancel sweep enforces) and is null
 * when that lookup failed. A failed lookup renders the mechanism WITHOUT a
 * deadline — never a plausible-looking guess — and says so in
 * `data-delivery-deadline`, so "we did not ask" and "3 days" are different
 * states on the page and in the tests, not the same sentence.
 */

// Wallet ledger direction. A REFUND with a listingId reverses a purchase
// and credits the wallet; a REFUND without one is a deposit refunded to
// the card, which takes money OUT (StripeService writes it that way).
// Showing every REFUND as "+" put deposit refunds on the wrong side of
// every in/out total.
function isWalletCredit(t) {
  const type = t && t.type;
  if (type === 'REFUND') return t.listingId != null;
  return type === 'DEPOSIT' || type === 'SALE' || type === 'ADJUSTMENT_CREDIT';
}
// What a row did to the balance. A deposit stores what the card was charged;
// the payment fee never reached the wallet.
function walletAmount(t) {
  const amt = parseFloat(t && t.amount) || 0;
  return t && t.type === 'DEPOSIT' ? amt - (parseFloat(t.feeAmount) || 0) : amt;
}
function isWalletDebit(t) {
  const type = t && t.type;
  if (type === 'REFUND') return t.listingId == null;
  return type === 'PURCHASE' || type === 'WITHDRAW' || type === 'WITHDRAWAL' || type === 'ADJUSTMENT_DEBIT';
}

// Ledger rows of type PURCHASE that buy no item: the Trade Protection fee, and
// a protection payout taken back when support sides with the seller.
const PROTECTION_ROW_LABEL = {
  trade_protection: 'Protection fee',
  trade_protection_reversal: 'Refund taken back'
};
function protectionRowLabel(t) {
  return (t && t.type === 'PURCHASE' && PROTECTION_ROW_LABEL[t.stripeReference]) || null;
}
function isItemPurchase(t) { return !!t && t.type === 'PURCHASE' && !protectionRowLabel(t); }

// ── Mark Sent drawer (batch 816) ─────────────────────────────────
// Replaces the legacy window.prompt() on the seller's Mark Sent
// action. The drawer gives the URL input a proper paste surface +
// live validation (mirrors the server-side regex in
// `TradeService.sellerMarkSent` so users see green-ticked valid URLs
// before submit), shows the trade context (buyer + item + price) so
// a seller with multiple open trades doesn't mis-mark. The URL is
// optional. Only "Mark sent" marks it; every other way out changes nothing.
function MarkSentDrawer({ trade, onCancel, onSubmit }) {
  // Batch 1167 — replaced useEscapeToClose with useDialogA11y so the
  // drawer now also traps Tab inside the panel and restores focus to
  // the row's "Mark sent" button on close. Stable-callback wrapper
  // for the same render-stability reason as ReportListingDrawer above.
  const panelRef = useRef(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  // Escape must not close the drawer mid-submit, same as the backdrop and
  // Cancel button: a rejected URL needs the drawer still open to fix it.
  const stableCancel = useCallback(() => {
    if (busyRef.current) return;
    onCancelRef.current && onCancelRef.current();
  }, []);
  useDialogA11y(panelRef, stableCancel);
  const [url, setUrl]   = useState('');
  const [busy, setBusy] = useState(false);
  // Synchronous re-entrancy latch — a same-tick double-click on "Mark sent"
  // must not fire onSubmit twice before React commits busy=true
  // (the disabled attr is async). Parent submitMarkSent already guards, but every
  // money-adjacent submit gets its own ref latch (matches ReportCounterpartyDrawer).
  const busyRef = useRef(false);
  const [err, setErr]   = useState('');
  // Live validation regex matches the server-side check.
  const URL_RE = /^https:\/\/steamcommunity\.com\/tradeoffer\/[A-Za-z0-9_?&=/\-]+$/;
  const trimmed = (url || '').trim();
  // The server rejects offer URLs over 200 characters (TRADE_OFFER_URL_TOO_LONG).
  const valid = trimmed.length === 0 || (trimmed.length <= 200 && URL_RE.test(trimmed));
  // Try to surface an auto-paste suggestion from the clipboard if it
  // already holds a Steam trade-offer URL — the user just pasted it
  // into the Steam window, so it's likely still there. Silent fallback
  // if clipboard permission is denied. `alive` flag prevents a setUrl
  // call after the drawer was dismissed while the clipboard read was
  // still pending (would warn about setState on unmounted component).
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) return;
    let alive = true;
    navigator.clipboard.readText().then(t => {
      if (alive && t && URL_RE.test(t.trim())) setUrl(t.trim());
    }).catch(() => { /* denied — silent */ });
    return () => { alive = false; };
  }, []);
  const submit = async () => {
    if (!valid) { setErr('That doesn\'t look like a Steam trade-offer URL.'); return; }
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try { await onSubmit(trimmed); }
    finally { setBusy(false); busyRef.current = false; }
  };
  return h('div', {
    className: 'cart-confirm-backdrop',
    onClick: () => !busy && onCancel()
  },
    h('div', {
      ref: panelRef,
      className: 'cart-confirm-panel',
      onClick: e => e.stopPropagation(),
      role: 'dialog',
      'aria-modal': true,
      'aria-labelledby': 'mark-sent-title-' + trade.id
    },
      h('div', { id: 'mark-sent-title-' + trade.id, className: 'cart-confirm-title' }, 'Mark trade as sent'),
      h('div', { className: 'cart-confirm-sub' },
        'Press Mark sent only after you have sent the Steam offer to ',
        h('strong', null, trade.counterpartyName || `#${trade.buyerUserId || '?'}`),
        trade.itemName ? h('span', null, ' for ', h('strong', null, trade.itemName)) : null,
        trade.price ? h('span', null, ' (', fmt(trade.price), ')') : null, ". It starts the buyer's time to confirm."),
      // Inset like ReportListingDrawer: the panel itself has no padding.
      h('div', { className: 'dlg-body' },
      h('div', { className: 'dlg-label' },
        'Steam offer URL (optional)'),
      h('input', {
        className: 'wallet-amount-input',
        type: 'url',
        autoComplete: 'off',
        autoCapitalize: 'off',
        spellCheck: false,
        'aria-label': 'Steam offer URL',
        placeholder: 'https://steamcommunity.com/tradeoffer/1234567/',
        maxLength: 200,
        value: url,
        onChange: e => { setUrl(e.target.value); setErr(''); },
        onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } },
        style: valid ? undefined : { borderColor: 'var(--red)' }
      }),
      h('div', {
        style: { fontSize: 13, marginTop: 6, color: trimmed.length === 0 ? 'var(--text-muted)'
               : valid             ? 'var(--green)'
               : 'var(--red)' }
      },
        trimmed.length === 0
          ? 'Paste the URL from the Steam offer you just sent — lets the buyer open it in one click. You can leave this empty.'
          : valid
            ? 'Looks valid. Submit to mark the trade sent and ping the buyer.'
            : trimmed.length > 200
              ? 'That URL is too long — the limit is 200 characters.'
              : 'Must start with https://steamcommunity.com/tradeoffer/...'),
      err && h('div', { className: 'wallet-error', role: 'alert' }, err),
      h('div', { className: 'dlg-actions' },
        h('button', {
          className: 'btn btn-ghost',
          disabled: busy,
          onClick: onCancel
        }, 'Not sent yet'),
        h('button', {
          className: 'btn btn-accent',
          disabled: busy || !valid,
          onClick: () => submit()
        }, busy ? 'Marking…' : 'Mark sent')
      ))
    )
  );
}

// ── Report counterparty drawer (batch 817) ───────────────────────
// Replaces the two-step window.prompt flow on a trade row's "Report"
// button. Structured reason picker (so support can triage incoming
// reports by category) + pre-filled context textarea carrying trade
// #id + item name so the user doesn't have to re-type the context.
// Shape mirrors ReportListingDrawer so the visual idiom stays
// consistent across the site.
function ReportCounterpartyDrawer({ trade, onCancel, onSubmitted, meId }) {
  // Batch 1167 — replaced useEscapeToClose with useDialogA11y for Tab
  // focus trap + restore-focus on close. Stable-callback wrapper for
  // the same render-stability reason as ReportListingDrawer above.
  const panelRef = useRef(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  // Escape must not close the drawer mid-submit, same as the backdrop.
  const stableCancel = useCallback(() => { if (!busyRef.current) onCancelRef.current && onCancelRef.current(); }, []);
  useDialogA11y(panelRef, stableCancel);
  const REASONS = ['Scam attempt','Harassment in chat','Impersonation','Other'];
  const [reason, setReason] = useState(trade.__keptReason || REASONS[0]);
  const [note, setNote]     = useState(trade.__keptNote ?? `Trade #${trade.id} · item ${trade.itemName || '—'}`);
  const [busy, setBusy]     = useState(false);
  // Batch 1078 — synchronous re-entrancy latch; async setBusy can't stop
  // a same-frame double-click, and reportUser (SupportController#reportUser
  // -> SupportService.create) has no dedupe, so a double-click filed TWO
  // user-report tickets + doubled the admin/CSR bell fan-out. Synced to
  // busy each render; auto-resets after the finally's setBusy(false).
  const busyRef = useRef(busy); busyRef.current = busy;
  const [err, setErr]       = useState('');
  const counterparty = trade.counterpartyName ||
    (trade.__isSeller ? `buyer #${trade.buyerUserId || '?'}` : `seller #${trade.sellerUserId || '?'}`);
  const submit = async () => {
    if (!trade.__target) { setErr('Missing counterparty id'); return; }
    if (busyRef.current) return;
    busyRef.current = true;
    setErr(''); setBusy(true);
    try {
      const { reportUser } = await import('./api.js');
      const res = await sendKept('sb_report_trade_unsent', { ...trade, __keptReason: reason, __keptNote: note, __uid: meId },
        () => reportUser(trade.__target, reason, note));
      if (res && (res.error || res.code)) {
        setErr(res.message || res.error || 'Could not file report');
        return;
      }
      toast('Report filed — Support will review, track in /support.', 'ok');
      onSubmitted && onSubmitted();
    } finally { setBusy(false); }
  };
  // One whose answer was lost turned out to be filed.
  useMoneySettled((_, { sb_report_trade_unsent: sent }) => {
    if (sent?.id === trade.id && sent.__keptReason === reason && sent.__keptNote === note) onSubmitted && onSubmitted();
  });
  return h('div', {
    className: 'cart-confirm-backdrop',
    onClick: () => !busy && onCancel()
  },
    h('div', {
      ref: panelRef,
      className: 'cart-confirm-panel',
      onClick: e => e.stopPropagation(),
      role: 'dialog',
      'aria-modal': true,
      'aria-labelledby': 'report-counterparty-title-' + trade.id
    },
      h('div', { id: 'report-counterparty-title-' + trade.id, className: 'cart-confirm-title' }, 'Report counterparty'),
      h('div', { className: 'cart-confirm-sub' },
        'Trade #', String(trade.id), ' · ',
        h('strong', null, counterparty),
        trade.itemName ? h('span', null, ' · ', trade.itemName) : null),
      // Inset like ReportListingDrawer: the panel itself has no padding.
      h('div', { className: 'dlg-body' },
      h('div', {
        className: 'acct-note'
      },
        'Reports open a support ticket and are reviewed by staff. ',
        'For a dispute over the trade itself (item not received / wrong item) use ',
        h('strong', null, 'Dispute'), ' instead, so it is settled on the trade.'),
      h('div', { className: 'dlg-label' }, 'Reason'),
      h('select', {
        className: 'price-input',
        'aria-label': 'Report reason',
        value: reason,
        onChange: e => setReason(e.target.value),
        disabled: busy
      }, REASONS.map(r => h('option', { key: r, value: r }, r))),
      h('div', { className: 'dlg-label' },
        'Context — what happened?'),
      h('textarea', {
        className: 'price-input',
        'aria-label': 'Report context (what happened)',
        placeholder: 'Include timestamps, chat snippets, screenshots links — anything that helps our staff.',
        value: note,
        maxLength: 1000,
        onChange: e => setNote(e.target.value),
        disabled: busy
      }),
      h('div', { className: 'dlg-count' }, note.length, ' / 1000'),
      err && h('div', { className: 'wallet-error', role: 'alert' }, err),
      h('div', { className: 'dlg-actions' },
        h('button', {
          className: 'btn btn-ghost',
          disabled: busy,
          onClick: onCancel
        }, 'Cancel'),
        h('button', {
          className: 'btn btn-accent',
          // Empty: disabled, so it looks off; busy: aria-disabled, so a refusal keeps focus here.
          disabled: !note.trim(),
          'aria-disabled': busy || undefined,
          onClick: () => { if (note.trim()) submit(); }
        }, busy ? 'Submitting…' : 'File report')
      ))
    )
  );
}

// ── Trade dispute drawer ─────────────────────────────────────────
// Replaces the legacy prompt('Why are you disputing this trade?') with
// a structured picker — canonical reasons (so staff can triage by
// category) plus an optional context textarea (so the user can paste
// a Steam transcript / screenshot link / timeline). Mirrors the
// ReportListingDrawer shape so the visual idiom is consistent.
function DisputeTradeDrawer({ trade, onCancel, onSubmitted, isSeller, meId }) {
  // Batch 1167 — focus trap + restore-focus via useDialogA11y. The
  // dispute drawer can freeze escrow, so a keyboard-only filer must
  // be able to dismiss it safely with Esc and have Tab cycle stay
  // inside the form rather than bleed into the trades grid behind.
  // Stable-callback wrapper for the same render-stability reason as
  // ReportListingDrawer above.
  const panelRef = useRef(null);
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  // Not while it is being filed: a refusal had nowhere left to be shown.
  const stableCancel = useCallback(() => { if (!busyRef.current) onCancelRef.current && onCancelRef.current(); }, []);
  useDialogA11y(panelRef, stableCancel);
  const REASONS = isSeller
    ? [
        'Buyer claimed receipt but Steam offer was never accepted',
        'Buyer is harassing me in chat',
        'Buyer is attempting to scam (re-trade / charge-back threat)',
        'Other'
      ]
    : [
        'Item not received',
        'Item differs from listing description / photo',
        'Seller is unresponsive past the deadline',
        'Suspected scam (e.g. fake Steam offer, swapped item)',
        'Other'
      ];
  // A dispute still being filed when the page went away opens as it was typed.
  const [kept] = useState(() => keptUnsent('sb_dispute_unsent', v => v.id === trade.id && v.uid === meId));
  const [reason, setReason] = useState(kept && REASONS.includes(kept.reason) ? kept.reason : REASONS[0]);
  const [note, setNote]     = useState(kept?.note || '');
  const [busy, setBusy]     = useState(false);
  const [err, setErr]       = useState('');
  // A protected buyer is normally paid the cover the moment they dispute, so
  // "funds stay locked until staff reviews" was wrong for them.
  const [cover, setCover] = useState(null);
  useEffect(() => {
    if (isSeller) return;
    let live = true;
    fetchTradeProtection(trade.id).then(r => {
      if (live && r?.protection?.status === 'ACTIVE') setCover(r.protection.coverageAmount);
    }).catch(() => {});
    return () => { live = false; };
  }, [trade.id, isSeller]);
  // Not sent yet: left alone, the trade refunds the buyer by itself
  // (TradeRepository.findStaleSellerPending). A dispute takes it out of that
  // sweep, so both sides hear it before they file.
  const unsentNote = (() => {
    if (!['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND'].includes(trade.state)) return null;
    const on = trade.expiresAt > serverNow() ? ' on ' + new Date(trade.expiresAt).toLocaleString(undefined,
      { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ' soon';
    return isSeller
      ? `This item has not been marked as sent. If it isn't, the trade cancels itself${on} and the buyer is refunded. A dispute stops that automatic refund: the buyer's money stays held, and you are not paid, until staff decide. If you can't send the item, cancel the trade instead.`
      : `This item has not been marked as sent. If it isn't, the trade cancels itself${on} and ${fmt(trade.price)} goes back to your wallet without a dispute. A dispute stops that automatic refund until staff decide.`;
  })();
  // The trade stores "reason — details" in a 500-character
  // note. The box used to allow 1500, and everything past ~450 was cut off
  // without a word, so staff lost the evidence. Cap it at what fits.
  const detailsMax = Math.max(0, 500 - reason.length - 3);
  // Synchronous re-entrancy latch — filing a dispute freezes escrow + opens an
  // irreversible DISPUTED state + notifies staff; a double-click must not file
  // twice. Async `busy` alone leaves a window; gate on a ref. Synced each render.
  const busyRef = useRef(busy); busyRef.current = busy;
  const submit = async () => {
    if (!reason) { setErr('Pick a reason first'); return; }
    if (busyRef.current) return;
    busyRef.current = true;
    setErr(''); setBusy(true);
    try {
      // Compose reason + note into one server-side string (the trade
      // dispute endpoint takes a single `reason` field). Use a
      // structured prefix so staff can grep the audit log later.
      const trimmed = (note || '').trim().slice(0, detailsMax);
      // " — " rather than a blank line: the server collapses whitespace in
      // the note, so "\n\n" ran the reason into the details ("Item not
      // received Seller marked…") on the trade row, staff queue and emails.
      const composed = trimmed.length > 0
        ? `${reason} — ${trimmed}`
        : reason;
      const { tradeDispute } = await import('./api.js');
      const res = await sendKept('sb_dispute_unsent', { id: trade.id, uid: meId, reason, note }, () => tradeDispute(trade.id, composed));
      if (res && (res.error || res.code)) {
        setErr(res.message || res.error || 'Could not file dispute');
        return;
      }
      onSubmitted && onSubmitted();
    } catch (_) {
      setErr('Network error — try again');
    } finally { setBusy(false); }
  };
  return h('div', {
    className: 'cart-confirm-backdrop',
    onClick: stableCancel
  },
    h('div', {
      ref: panelRef,
      className: 'cart-confirm-panel',
      onClick: e => e.stopPropagation(),
      role: 'dialog',
      'aria-modal': true,
      'aria-labelledby': 'dispute-trade-title-' + trade.id
    },
      h('div', { id: 'dispute-trade-title-' + trade.id, className: 'cart-confirm-title' }, 'Dispute this trade'),
      h('div', { className: 'cart-confirm-sub' },
        `Trade #${trade.id} · ${trade.itemName || 'Item'}`,
        trade.price != null && ` · ${fmt(trade.price)}`),
      // Inset like ReportListingDrawer: the panel itself has no padding.
      h('div', { className: 'dlg-body' },
      h('div', {
        className: 'acct-note bad'
      }, unsentNote && h('strong', { 'data-testid': 'dispute-unsent' }, unsentNote, ' '), cover != null
        ? `Your Trade Protection refunds ${fmt(cover)} to your wallet at once, unless Steam shows the offer was accepted or our bot’s offer is still open. Your purchases and withdrawals are paused until staff settle the dispute. `
        : unsentNote ? null : 'Disputing freezes the escrow — funds stay locked until staff reviews. ',
        'Use this only when the counterparty has actually broken the deal. False disputes are tracked.'),
      h('div', { className: 'dlg-label' }, 'Reason'),
      h('select', {
        className: 'price-input',
        'aria-label': 'Dispute reason',
        value: reason,
        onChange: e => setReason(e.target.value),
        disabled: busy
      }, REASONS.map(r => h('option', { key: r, value: r }, r))),
      h('div', { className: 'dlg-label' }, 'Details (optional, helps staff)'),
      h('textarea', {
        className: 'price-input',
        'aria-label': 'Report details (optional)',
        placeholder: 'Paste the Steam offer link, a transcript, or a timeline. The more context, the faster staff can resolve.',
        value: note,
        maxLength: detailsMax,
        onChange: e => setNote(e.target.value.slice(0, detailsMax)),
        disabled: busy
      }),
      // Char counter — the cap isn't obvious until the user hits it,
      // so surface the count in the same way the refund drawer does.
      h('div', { className: 'dlg-count' }, Math.min(note.length, detailsMax), ' / ', detailsMax),
      err && h('div', { className: 'wallet-error', role: 'alert' }, err),
      h('div', { className: 'dlg-actions' },
        h('button', { className: 'btn btn-ghost', disabled: busy, onClick: onCancel }, 'Cancel'),
        h('button', { className: 'btn btn-accent', disabled: busy, onClick: submit },
          busy ? 'Filing…' : 'File dispute')
      ))
    )
  );
}

// ── Affiliate Program ────────────────────────────────────────────
// Mirrors CSFloat §21 (text manual) + §31 (visual manual). Marketing
// page for content creators who want to refer buyers/sellers. Pure
// presentation — no backend until a real affiliate program launches.
export function AffiliateModal({ onClose }) {
  const REQUIREMENTS = [
    { platform: 'YouTube',   value: '5,000', unit: 'subscribers' },
    { platform: 'X',         value: '5,000', unit: 'followers' },
    { platform: 'TikTok',    value: '5,000', unit: 'followers' },
    { platform: 'Instagram', value: '5,000', unit: 'followers' },
    { platform: 'Website',   value: '5,000', unit: 'monthly users' }
  ];
  return h(InfoModal, { title: 'Affiliate Program', onClose },
    h('p', { className: 'info-lead' },
      `The ${BRAND.name} Affiliate Program pays creators a share of the platform fees from the people they bring. There is no automatic tracking yet: email us, and we agree the share and how it is paid with you.`),

    h('section', { className: 'info-section' },
      h('h2', { className: 'help-section-title' }, 'Requirements'),
      h('div', null,
        h('p', { className: 'info-text' },
          'We require our affiliate partners to focus primarily on s&box content and meet at least one of the platform thresholds below.'),
        // A list, so a screen reader says there are five thresholds and reads
        // each one as an item instead of one run of text.
        h('div', { className: 'info-facts', role: 'list', 'aria-label': 'Platform thresholds' },
          REQUIREMENTS.map(r => h('div', { key: r.platform, role: 'listitem', className: 'info-fact' },
            h('span', null, r.platform),
            h('span', null, h('strong', null, '≥', r.value), ' ', r.unit)
          ))
        )
      )
    ),

    h('section', { className: 'info-section' },
      h('h2', { className: 'help-section-title' }, 'About Us'),
      h('p', { className: 'info-text' },
        `${BRAND.name} is a peer-to-peer marketplace for s&box cosmetic items. We're building the tools s&box traders have been asking for — live auctions, buy orders, trades held in escrow, and a wallet that pays out through Stripe. We want affiliates who share that mission.`)
    ),

    h('section', { className: 'info-section' },
      h('h2', { className: 'help-section-title' }, 'Ready to apply?'),
      h('div', null,
        h('p', { className: 'info-text' },
          "Email us with your platform(s), audience size, and a link or two."),
        h('div', { className: 'info-actions' },
          // Not a read-only text box beside "Apply": that read as a form
          // already filled in with somebody else's address.
          h('a', {
            className: 'btn btn-accent',
            href: `mailto:affiliate@skinbox.market?subject=${BRAND.name}%20Affiliate%20Application`
          }, 'Email affiliate@skinbox.market')
        )
      )
    )
  );
}

export function FaqModal({ onClose }) {
  // Batch 805 — read `?q=` from the URL so deep-links like
  // `/faq?q=fees` open the modal with the search already applied
  // (and filter down to the answer the link author intended). Matches
  // the behaviour of the Help Center modal (help-modal.js) which has
  // always honoured the param.
  const initialQ = (() => {
    try { return (new URLSearchParams(window.location.search).get('q') || '').slice(0, 60); }
    catch { return ''; }
  })();
  const [q, setQ] = useState(initialQ);
  // Mirror the box into ?q= (replaced in place, so Back is unchanged) and a
  // reload keeps the search, as the Help Center does.
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      if ((qs.get('q') || '') === q.slice(0, 60)) return;
      if (q.trim()) qs.set('q', q.slice(0, 60)); else qs.delete('q');
      const next = qs.toString();
      window.history.replaceState(window.history.state, '', window.location.pathname + (next ? '?' + next : ''));
    } catch (_) {}
  }, [q]);
  // A link to /faq (or /faq?q=) while the page is open keeps it mounted:
  // follow the new ?q= instead of the old search.
  useEffect(() => {
    const onPop = () => {
      let next = '';
      try { next = (new URLSearchParams(window.location.search).get('q') || '').slice(0, 60); } catch (_) {}
      setQ(cur => (cur.trim() === next.trim() ? cur : next));
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const searchRef = useRef(null);
  // Back from a support link (Still stuck? Open a ticket at the foot of the
  // list, the no-match Open a ticket, the banner's Open a support ticket)
  // came back with focus on <body>: put focus back on the link the user
  // followed, as the Help Center does.
  const stuckRef = useRef(null);
  const ticketRef = useRef(null);
  const bannerRef = useRef(null);
  const [backTo] = useState(() => {
    try { const v = window.history.state && window.history.state.faqReturn; return v === 'stuck' || v === 'ticket' || v === 'banner' ? v : null; } catch { return null; }
  });
  const markReturn = (e, v) => {
    if (!(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)) {
      try { window.history.replaceState({ ...(window.history.state || {}), faqReturn: v }, '', window.location.href); } catch (_) {}
    }
    followInternalLink(e);
  };
  useEffect(() => {
    if (!backTo) return;
    try { const { faqReturn, ...rest } = window.history.state || {}; window.history.replaceState(rest, '', window.location.href); } catch (_) {}
    requestAnimationFrame(() => {
      const el = (backTo === 'ticket' ? ticketRef : backTo === 'banner' ? bannerRef : stuckRef).current;
      const a = document.activeElement;
      if (!el || (a && a !== document.body && a !== document.documentElement)) return;
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
      try { el.focus({ preventScroll: true }); } catch (_) {}
    });
  }, []);
  const custody = useCustodyCopy();
  const bot = custody.shortLabel === 'escrow-protected';
  const ENTRIES = [
    [`What is ${BRAND.name}?`,
      `${BRAND.name} is a peer-to-peer marketplace for s&box cosmetic items. Players set their own prices, and ${BRAND.name} sells some items itself. Your payment is held until the item is yours.`],
    ['How do I sign in?',
      "Click the ‘Sign in through Steam’ button in the top-right. You approve the login on steamcommunity.com and come back here signed in. Your Steam password never touches our servers."],
    ['How do I buy something?',
      `Top up your wallet, open an item and hit Buy now. Your balance is charged straight away and held in escrow. When you buy from another player, the item comes to you as a Steam trade offer${custody.offerFrom}; ${custody.buyerStep} If it is not sent within 3 days, the purchase cancels and the price goes back to your wallet. Items sold by ${BRAND.name} itself go to your Platform Inventory at once: you can sell them again here, but they can't be moved to your Steam inventory.`],
    ['What if the item never comes, or is the wrong one?',
      "If it is not sent within 3 days, the purchase cancels itself and you get the price back. If it was marked sent but is missing or wrong, don't press Confirm receipt: open Profile → Trades and press Dispute. Your money then stays held while staff decide. You have 8 days from when it was marked sent; after that the seller is paid automatically."],
    ['Where does a refund go?',
      `A cancelled purchase is refunded to your ${BRAND.name} wallet, not to your card. You can spend it, or withdraw it to a bank account or debit card linked through Stripe. Money added by card can be withdrawn 7 days after you added it. A Trade Protection fee is not refunded.`],
    [`Is ${BRAND.name} part of Steam or s&box?`,
      `No. ${BRAND.name} is an independent site. It is not affiliated with Valve, which runs Steam, or with Facepunch Studios, which makes s&box. Sign-in and trade offers happen on Steam itself.`],
    ['How do I reach a person?',
      "Email support@skinbox.market, or sign in and open a ticket under Profile → Support. A ticket gets an automatic reply first; staff answer as soon as they can."],
    ['How does depositing work?',
      "Open your Wallet, pick Deposit, enter an amount (up to $5,000 in any 24 hours), and you'll be handed to Stripe's checkout page. The form tells you if an amount is too small, and shows Stripe's card fee and what will reach your wallet. Once the payment clears, your balance is credited automatically. Test mode: no real money moves yet."],
    ['How do withdrawals work?',
      "From your Wallet, pick Withdraw and the amount. The first time, Set up cash-out links your bank or debit card through Stripe; after that every payout goes there. Your balance is debited and the payout is sent to that account right away; Stripe then pays your bank on its own payout schedule. Any payout processing fee is shown as \"You receive\" before you confirm. Sale money can be spent right away and withdrawn 8 days after the sale completes, because Steam can reverse a trade for 7 days; card deposits wait 7 days. Test mode: no real money moves yet."],
    [`Is ${BRAND.name} cheaper than Steam?`,
      `It isn't always, so compare before you buy. On the Steam Community Market the buyer's price includes a 5% Steam fee plus a fee set by the game, 10% in many games; Steam shows the exact fees when you list an item. On ${BRAND.name} the fee on a sale is a flat 2%. The green '−%' chip on a card compares its price with the last Steam Community Market price we read.`],
    ['Do s&box items have wear levels?',
      "No. That's a Counter-Strike thing. s&box cosmetics are single items without Factory-New / Field-Tested / Battle-Scarred variants — closer to how Rust skins work. The item you pick is the exact item you receive."],
    ['Can I sell the items I own?',
      bot
        ? "Yes. Pick an item under Sell Items, set a price, and our bot sends you a Steam trade offer for it. Your listing goes live after the bot has the item, and the bot sends it to the buyer when it sells. The payment (minus the 2% platform fee) reaches your wallet once delivery is confirmed."
        : "Yes. Pick an item under Sell Items, set a price, and it goes live in your stall under My Stall. When it sells you are notified; accept the sale and send the buyer a Steam trade offer within 3 days. The payment (minus the 2% platform fee) reaches your wallet when the buyer confirms, or automatically 8 days after you mark it sent. A sale you do not send in time is cancelled, the buyer is refunded, and it counts against your completion rate."],
    ['What is a Stall?',
      "Your Stall is your personal storefront — the list of items you currently have up for sale. Other users can browse it via your profile. You can cancel any listing from My Stall and the item returns to your inventory."],
    ['What are Offers?',
      "A buyer can offer less than your asking price; you get a notification and can accept, counter or reject it from the Offers tab. An accepted offer is a purchase: the buyer's wallet is charged the offer price at that moment and the trade opens, exactly as with Buy now. If the buyer no longer has the balance when you accept, the offer lapses."],
    ['Are there bulk actions for cleaning up my account?',
      "Yes — heavy users can reset each list in one click: Profile → Buy Orders has Cancel all active, Profile → Offers → Outgoing has Cancel all pending, Profile → Active Bids has Stop all auto-raises, Profile → Personal Info → Following has ✕ all and 🔕 Mute all / 🔔 Unmute all, and the Watchlist page has Clear all. Each one that cancels or removes something asks to confirm first."],
    ['Is my money safe?',
      "Deposits go through Stripe. We never store your card details. When you buy from another player your payment is held in escrow until you confirm the item arrived" + (bot ? ', or our bot sees its Steam offer accepted' : '') + ", or until 8 days after it was marked sent if you do nothing. A trade that is not sent within 3 days is refunded automatically. If something is wrong, open a dispute before the 8 days end. Every withdrawal is logged and paid to the Stripe cash-out account you set up. All balances are held in USD. Test mode: no real money moves yet."],
    ['What happens if I dispute a deposit with my bank?',
      "Stripe tells us, and your withdrawals, purchases, offers, bids and buy orders are paused while the dispute is open. If the dispute is closed in our favour, the pause ends. If your bank returns the money to you, the pause stays until staff have settled your wallet. Filing a chargeback for a deposit you actually received counts as friendly fraud and can get your account banned permanently. Test mode: no real money moves yet."],
    ['What are Auctions and how do they work?',
      "Some listings are auctions instead of Buy Now — they carry a countdown clock and a current bid. Place a bid (the first bid must meet the starting price, then each bid must beat the current top by one increment — the increment scales with price, from $0.05 on cheap items up to $100 from $5,000), and if you're winning when the clock hits zero you pay your winning bid from your wallet. If the leader can't pay when it ends, the next highest bidder who can pay wins at their own bid, so you can still win after being outbid. Anti-snipe: a bid placed in the last 30 seconds moves the close to 30 seconds after that bid, up to 20 times per auction, so sniping is blunted. You can set an auto-raise cap (we'll outbid rivals up to your max) and cancel the cap any time — your current bid stays live, we just stop auto-raising. Use the \"Auctions ending soonest\" marketplace sort to find last-call auctions."],
    ['What are Buy Orders?',
      "A standing \"I'll pay up to $X for this item\" request. When a seller lists (or drops their price to) at-or-below your max, we buy it for you and open the trade — no action needed on your side. Great for items you keep missing on drops. Cap: 200 active orders per account. Projected queue position shows up in the form so you know if you'd be #1 or stuck at #8 under current demand."],
    ['What is the Watchlist and what are Price Alerts?',
      "Click the ♡ heart on any item card to add it to your Watchlist — a saved browsing shortcut. Separately, open an item and click \"Set Price Alert\" with a target price: you'll get a notification (and optionally an email) within about 5 minutes of when a listing drops to your target or below. Each alert is sent once, or until you cancel it. You can have up to 50 at a time."],
    ['What is the Loadout Lab?',
      "Curate up to 8 slots of s&box cosmetics (Hat / Shirt / Pants / Gloves / Boots / Accessories / etc.) into a named look. Publish publicly for discovery + favorites, or keep private while you tweak. \"Auto-generate from budget\" re-picks every unlocked slot (replacing what is there, or emptying it if nothing fits) with the cheapest active listings that fit your total budget. Lock the slots you've curated so Auto-gen keeps them. Cap: 50 loadouts per account."],
    ['Can I hide my wallet balance while streaming or on camera?',
      "Yes — the nav wallet chip shows \"$•••••\" in privacy mode. Toggle via Ctrl+click on the wallet button in the nav, or from Settings → Privacy. Privacy state syncs across open tabs and applies to the full Wallet modal, pending-withdraw chips, spend strip, Profile recent-purchases, MyStall earnings, and the cart total — every user-visible dollar amount in the product."],
    ['I found a bug / my purchase is stuck',
      "Head to the Support tab in your profile (or click the Support link in the user menu) and open a ticket. Include the transaction id from your Trades tab. Staff look at it and tell you what happens next."]
  ];
  // Re-render once /api/version answers; live sites drop the test-mode line.
  useTestMode();
  const entries = ENTRIES.map(([qq, aa]) => [qq, testModeCopy(aa)]);
  // Inner runs of spaces as one, and zero-width characters dropped, as on the Help Center.
  // Curly quotes as straight ones too: a phone keyboard types "can’t".
  const foldQuotes = (v) => v.replace(/[\u2018\u2019\u201B\u2032\u02BC]/g, "'").replace(/[\u201C\u201D\u201F\u2033]/g, '"');
  const t = foldQuotes(q.replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim().replace(/\s+/g, ' ').toLowerCase());
  const filtered = t ? entries.filter(([qq, aa]) => foldQuotes(qq + ' ' + aa).toLowerCase().includes(t)) : entries;
  return h(InfoModal, { title: 'FAQ', onClose },
    h('div', { className: 'info-section info-section-first' },
    h('div', { className: 'info-aside' },
    h('div', { className: 'faq-support-banner' },
      h('span', null, "Can't find an answer?"),
      h('a', {
        href: '/support',
        ref: bannerRef,
        onClick: (e) => markReturn(e, 'banner')
      }, 'Open a support ticket', h('span', { 'aria-hidden': 'true' }, ' →'))
    ),
    ENTRIES.length > 4 && h('input', {
      className: 'price-input info-search',
      placeholder: 'Search FAQs…',
      value: q,
      ref: searchRef,
      onChange: e => setQ(e.target.value),
      // Escape clears the search, as it does in the Help Center's box.
      onKeyDown: e => { if (e.key === 'Escape' && q) { e.preventDefault(); setQ(''); } },
      'aria-label': 'Search FAQ'
    }),
    // The match count, read out as the list narrows (as on the Help Center).
    ENTRIES.length > 4 && h('div', { className: 'visually-hidden', role: 'status', 'aria-atomic': 'true' },
      t ? (filtered.length === 0 ? 'No matching questions'
        : `${filtered.length} matching question${filtered.length === 1 ? '' : 's'}`) : '')),
    h('div', null,
    // What we charge, as tiles (the home "2% Platform fee" style) instead
    // of a search result. Shown on the plain FAQ and on any fee search,
    // which is where the footer "Fees & Pricing" link lands. Rates are the
    // ones the code charges: TradeService.FEE_RATE (2%, seller, on release);
    // nothing added at checkout; card deposits and bank payouts carry the
    // payment processor's own fee, passed on and quoted before confirming.
    (!t || /fee|charge|pric|cost/.test(t)) && h('div', {
      'aria-label': 'Fees',
      'data-testid': 'faq-fee-tiles',
      className: 'info-fees'
    },
      [
        { num: '2%', label: 'Selling fee', sub: 'Paid by the seller, taken from the sale once delivery is confirmed.' },
        { num: '0%', label: 'Buying fee', sub: 'Buyers pay the listed price, nothing added at checkout.' },
        { num: 'At cost', label: 'Wallet deposits & withdrawals', sub: "Stripe's processing fee, passed on and shown before you confirm." }
      ].map(f => h('div', { key: f.label, className: 'info-fee' },
        h('div', { className: 'info-fee-num' }, f.num),
        h('div', { className: 'info-fee-label' }, f.label),
        h('div', { className: 'info-note' }, f.sub)
      ))
    ),
    // The selling fee as a sum a seller can check (Waxpeer: "Sell for $100,
    // get $94"). One flat, unfloored rate, so one sentence is the whole
    // answer, worked by the same sellerPayout() mirror of TradeService.FEE_RATE.
    (!t || /fee|charge|pric|cost/.test(t)) && h('div', {
      'data-testid': 'faq-fee-example',
      className: 'info-fee-example'
    }, 'Sell for ', fmt(100), ', get ', fmt(sellerPayout(100)), '.'),
    filtered.length === 0
      ? h('div', {
          // No match: clear the search, or open a ticket.
          className: 'info-none'
        },
          h('div', { role: 'heading', 'aria-level': 2, className: 'info-none-title' },
            'No FAQs match "', h('strong', null, q.trim()), '"'),
          h('div', null,
            'Try a broader keyword, or open a ticket and staff will answer as soon as they can (trade, payment and refund issues first).'),
          h('div', { className: 'info-actions' },
            h('button', {
              className: 'btn btn-ghost',
              // The button goes away with the no-match state; keep focus in the search box.
              onClick: () => { setQ(''); searchRef.current?.focus(); }
            }, 'Clear search'),
            h('a', {
              href: '/support',
              ref: ticketRef,
              className: 'btn btn-accent',
              onClick: (e) => markReturn(e, 'ticket')
            }, 'Open a ticket', h('span', { 'aria-hidden': 'true' }, ' →'))
          )
        )
      : filtered.map(([question, answer]) => h('div', { key: question, className: 'info-qa' },
          // h2: the page title is the h1, so a question is the next level down.
          h('h2', null, highlightMatch(question, t)),
          h('p', null, highlightMatch(answer, t))
        )),
    // A way out at the end of the list, so a reader who scrolled every
    // answer is not left at a dead end. Same support route as the banner.
    filtered.length > 0 && h('div', {
      'data-testid': 'faq-still-stuck',
      className: 'info-stuck'
    },
      h('span', null, 'Still stuck?'),
      h('a', {
        href: '/support',
        ref: stuckRef,
        className: 'btn btn-accent',
        onClick: (e) => markReturn(e, 'stuck')
      }, 'Open a ticket', h('span', { 'aria-hidden': 'true' }, ' →'))
    )))
  );
}

// ── Settings ────────────────────────────────────────────────────
export function SettingsModal({ onClose, me, meLoaded = true }) {
  const [currency, setCurrency] = useState(stored('sb_currency') || 'USD');
  const [notifs, setNotifs]     = useState(stored('sb_notifs') !== 'false');
  const [sounds, setSounds]     = useState(stored('sb_sounds') !== 'false');
  // Muted notification buckets — values match the `typeOf(kind)` classifier
  // in csfloat-modals.js: TRADES / AUCTIONS / OFFERS / MATCHES / WALLET / OTHER.
  // Muted buckets stay hidden from the nav bell and the Notifications
  // page via a dedicated filter helper.
  const [muted, setMutedState] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('sb_mute_kinds') || '[]')); }
    catch { return new Set(); }
  });
  // A browser-storage write that throws (storage full or blocked) took the
  // whole page down to the error screen. The switch still applies until a
  // reload; after the first render the toast says it was not kept.
  const settledRef = useRef(false);
  const keep = (key, value, what, lasts = true) => {
    let kept = false;
    try { localStorage.setItem(key, value); kept = true; } catch (_) {}
    if (kept && !localStorage.pageOnly) return true;
    // Blocked, not full: boot-check.js holds it for this page.
    if (settledRef.current) toast(failedWrite('save ' + what + ' in this browser', { error: lasts || kept ? 'Browser storage is full or blocked; the change lasts until you reload.' : 'Browser storage is full or blocked, so nothing changed.' }), 'err');
    return kept;
  };
  const toggleMute = (cat) => {
    const next = new Set(muted);
    if (next.has(cat)) next.delete(cat); else next.add(cat);
    try {
      const serialised = JSON.stringify([...next]);
      // The bell and Notifications read the mutes from storage, so an unsaved
      // mute never applied: the chip said "Muted" while the rows kept showing.
      if (!keep('sb_mute_kinds', serialised, 'the notification mutes', false)) return;
      setMutedState(next);
      // Dispatch a synthetic storage event so the nav bell + any other
      // consumer of sb_mute_kinds repaints immediately instead of waiting
      // for the 25s poll. Without this a user who mutes "Wallet" still
      // sees wallet notifications in the bell dropdown and the badge
      // count until the next poll lands.
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'sb_mute_kinds', newValue: serialised
      }));
    } catch (_) {}
  };
  const [reduceMotion, setRM]   = useState(stored('sb_reduce_motion') === '1');
  const [highContrast, setHC]   = useState(stored('sb_contrast') === '1');
  // Privacy toggle — masks $ amounts (wallet hero, profile earnings,
  // MyStall earnings strip, the under-balance chip). Stored in
  // localStorage and read by every consumer that already honours
  // sb_privacy, so toggling here propagates without any extra wiring.
  const [privacy, setPrivacy]   = useState(stored('sb_privacy') === '1');
  // Codex 17:28Z polish — Sound effects "Test" button was audio-only and
  // appeared dead if the audio context was blocked by the browser (autoplay
  // policy, muted tab, or no Web Audio API at all). Surface a short status
  // message next to the button so a click without audible feedback still
  // shows "Played", "Audio blocked — interact with the page first", or
  // "Audio not supported." Auto-clears after 3s so it doesn't linger.
  const [soundTestStatus, setSoundTestStatus] = useState(null);
  useEffect(() => {
    if (!soundTestStatus) return undefined;
    const id = setTimeout(() => setSoundTestStatus(null), 3000);
    return () => clearTimeout(id);
  }, [soundTestStatus]);

  useEffect(() => {
    store('sb_currency', currency);
    // Same-tab storage events don't fire automatically — without this
    // synthetic dispatch the footer "All prices in …" copy and the
    // NavPicker currency-aware re-renders (app.js:3758) only update on
    // the next render cycle / tab focus. Match the pattern used by the
    // NavPicker (app.js:5423) and the sb_privacy effect below.
    try {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'sb_currency', newValue: currency
      }));
    } catch (_) {}
  }, [currency]);
  useEffect(() => { keep('sb_notifs', String(notifs), 'Sale notifications'); }, [notifs]);
  useEffect(() => { keep('sb_sounds', String(sounds), 'Sound effects'); }, [sounds]);
  useEffect(() => {
    keep('sb_reduce_motion', reduceMotion ? '1' : '0', 'Reduce motion');
    document.documentElement.classList.toggle('reduce-motion', reduceMotion);
  }, [reduceMotion]);
  useEffect(() => {
    keep('sb_contrast', highContrast ? '1' : '0', 'High contrast');
    document.documentElement.classList.toggle('high-contrast', highContrast);
  }, [highContrast]);
  // Cross-tab sync: a write to localStorage doesn't fire a 'storage'
  // event in the SAME tab, so other consumers (wallet hero, profile,
  // mystall) won't repaint until the next render. Dispatch a synthetic
  // event so the existing 'storage' listeners pick up the new value
  // immediately. Same pattern used by the profile-side privacy toggle.
  useEffect(() => {
    store('sb_privacy', privacy ? '1' : '0');
    try {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'sb_privacy', newValue: privacy ? '1' : '0'
      }));
    } catch (_) {}
  }, [privacy]);

  // Declared after the writes above, so their first (mount) run stays quiet.
  useEffect(() => { settledRef.current = true; }, []);

  // The header currency picker and the other privacy toggles write the same
  // keys while Settings is open; follow them so the controls are not stale.
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === 'sb_currency' && e.newValue) setCurrency(e.newValue);
      else if (e.key === 'sb_privacy') setPrivacy(e.newValue === '1');
      // Settings open in another tab writes these too; a stale chip or
      // switch here wrote its old value back over that change.
      else if (e.key === 'sb_mute_kinds') { try { setMutedState(new Set(JSON.parse(e.newValue || '[]'))); } catch (_) {} }
      else if (e.key === 'sb_notifs') setNotifs(e.newValue !== 'false');
      else if (e.key === 'sb_sounds') setSounds(e.newValue !== 'false');
      else if (e.key === 'sb_reduce_motion') setRM(e.newValue === '1');
      else if (e.key === 'sb_contrast') setHC(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  // Each row's sublabel has an id its control points at (aria-describedby),
  // so a switch is read with what it does, not only its name.
  const hint = (label) => 'settings-hint-' + String(label).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const Row = (label, sublabel, control) => h('div', { className: 'settings-row' },
    h('div', null,
      h('div', { className: 'settings-label' }, label),
      sublabel && h('div', { className: 'settings-sublabel', id: hint(label) }, sublabel)
    ),
    control
  );
  // Visible h2 section headings give screen reader users a navigable
  // landmark structure on /settings (rotor / heading-list shortcut)
  // and help sighted users group related preferences at a glance.
  // Mono-uppercase 11px to match the existing rail / sidebar headings
  // (`.just-listed-head`, `.filter-title`) elsewhere on the site.
  const Section = (title) => h('h2', { className: 'settings-section-heading' }, title);
  // Accessible switch: role+aria-checked expose the on/off state to screen
  // readers, aria-label names it (the visible Row label sits in a sibling
  // node so it isn't the control's accessible name), and tabIndex + the
  // Enter/Space key handler make it keyboard-operable — a bare onClick <div>
  // is mouse-only and invisible to assistive tech. The .toggle-switch
  // :focus-visible ring already exists in design.css, awaiting a focusable
  // host. The sibling away-mode toggle already shipped role:'switch'.
  const Toggle = (on, onChange, label, describedBy) => h('div', {
    className: `toggle-switch ${on ? '' : 'off'}`,
    role: 'switch',
    'aria-checked': on ? 'true' : 'false',
    'aria-label': label,
    'aria-describedby': describedBy,
    tabIndex: 0,
    onClick: onChange,
    onKeyDown: (e) => {
      if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
        e.preventDefault();
        // A held key repeats keydown; the switch flips once per press, as a checkbox does.
        if (!e.repeat) onChange(e);
      }
    }
  });

  const resetLocal = async () => {
    if (!await askConfirm({
      title: 'Reset UI preferences?',
      body: 'This resets currency, hidden $ amounts, sale notifications, sounds, notification mutes, reduce motion, high contrast and cookie consent. Watchlist and cart are kept.',
      confirmLabel: 'Reset preferences', cancelLabel: 'Keep preferences', danger: true
    })) return;
    ['sb_currency','sb_notifs','sb_sounds','sb_mute_kinds','sb_reduce_motion','sb_contrast','sb_theme','sb_privacy','sb_cookie_consent']
      .forEach(k => store(k, null));
    location.reload();
  };
  // Nuke-everything button — wipes every sb_* key (cart, watchlist,
  // alerts, snapshots, recently viewed, recent searches, dismissed
  // banners, pending email, dismissed nudges, etc). Account data
  // (wallet, listings, trades) lives server-side and is untouched.
  const wipeAllLocal = async () => {
    if (!await askConfirm({
      title: 'Wipe ALL local data?',
      body: 'Cart, watchlist, price alerts, recent searches, dismissed banners: everything in this browser. Your account is not affected.',
      confirmLabel: 'Wipe local data', cancelLabel: 'Keep my data', danger: true
    })) return;
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith('sb_')) keys.push(k);
    }
    keys.forEach(k => store(k, null));
    location.reload();
  };

  // Boss QA G6 — anonymous viewers can change Display + Accessibility
  // preferences (currency, reduce-motion, high-contrast — all stored in
  // localStorage), but Notifications + sound bell-mute belongs to the
  // signed-in account. Show a clearly-labelled sign-in nudge in place
  // of the notification panel so anon users aren't toggling an opt-out
  // for events they can't receive yet.
  // Until the sign-in check answers, draw only the frame: drawing the
  // signed-out version first flashed the sign-in banner at a signed-in
  // visitor, then slid every row 140px when Notifications & sound arrived.
  if (!meLoaded) return h(AccountPage, { title: 'Settings', onClose, active: 'settings' });
  return h(AccountPage, { title: 'Settings', onClose, active: 'settings', me },
    !me && h('div', {
      className: 'acct-note', style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }
    },
      h('span', null,
        h('strong', { style: { color: 'var(--text-primary)' } }, 'Display & Accessibility only'),
        ' — sign in with Steam to manage notifications, sound mutes, and per-account preferences.'),
      h('button', {
        className: 'btn btn-accent btn-sm',
        onClick: () => signInWithSteam()
      }, 'Sign in with Steam')
    ),
    Section('Display'),
    Row('Currency', 'Prices shown in your chosen currency, approx. at a fixed rate. You pay in US dollars.', h('select', {
        className: 'sort-select', value: currency,
        'aria-label': 'Display currency',
        'aria-describedby': hint('Currency'),
        onChange: e => setCurrency(e.target.value)
      },
      h('option', { value: 'USD' }, 'USD · $'),
      h('option', { value: 'EUR' }, 'EUR · €'),
      h('option', { value: 'GBP' }, 'GBP · £'),
      h('option', { value: 'CAD' }, 'CAD · CA$'),
      h('option', { value: 'AUD' }, 'AUD · A$'),
      h('option', { value: 'BRL' }, 'BRL · R$'),
      h('option', { value: 'JPY' }, 'JPY · ¥')
    )),
    me && Section('Notifications & sound'),
    me && Row('Sale notifications', 'Show a message when someone buys your item', Toggle(notifs, () => setNotifs(v => !v), 'Sale notifications', hint('Sale notifications'))),
    me && Row('Sound effects',      'Play sounds on actions',
      Toggle(sounds, () => setSounds(v => !v), 'Sound effects', hint('Sound effects'))),
    // Plays whatever the switch above says ({force:true}), so users can hear
    // the ding before deciding whether to turn it on.
    me && Row('Test the sound', 'Plays the notification sound once, even while sounds are off.',
      h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap' } },
        h('button', {
          className: 'btn btn-ghost btn-sm',
          title: 'Play the notification ding once (bypasses the mute toggle).',
          onClick: async () => {
            // Empty the status first: the same result written over itself is
            // not read out again, so a second press sounded silent.
            setSoundTestStatus(null);
            try {
              const { playNotifyDing } = await import('./nav-widgets.js');
              // playNotifyDing is now async — it awaits AudioContext.resume()
              // before checking state, so a first-click in a fresh tab that
              // resumes the context now actually plays the ding instead of
              // reporting audio-blocked.
              const res = await playNotifyDing({ force: true });
              if (res && res.ok) {
                setSoundTestStatus({ kind: 'ok', text: 'Test ding played.' });
              } else if (res && res.reason === 'audio-blocked') {
                setSoundTestStatus({ kind: 'warn', text: 'Sound preview unavailable in this browser — interact with the page first.' });
              } else if (res && res.reason === 'no-audio-api') {
                setSoundTestStatus({ kind: 'err', text: 'Sound preview unavailable in this browser.' });
              } else {
                setSoundTestStatus({ kind: 'err', text: 'Sound preview unavailable in this browser.' });
              }
            } catch (_) {
              setSoundTestStatus({ kind: 'err', text: 'Sound preview unavailable in this browser.' });
            }
          }
        }, 'Send test notification'),
        // aria-live=polite so screen readers announce the result without
        // interrupting whatever they were reading. Visually hidden when
        // empty so the row doesn't expand-collapse on every test press.
        h('span', {
          'aria-live': 'polite', role: 'status',
          style: { order: -1, fontSize: 13, marginRight: soundTestStatus ? 12 : 0, color: soundTestStatus?.kind === 'ok'   ? 'var(--green)'
                 : soundTestStatus?.kind === 'warn' ? 'var(--warn)'
                 : soundTestStatus?.kind === 'err'  ? 'var(--red)'
                 : 'transparent', transition: 'color 200ms ease' }
        }, soundTestStatus?.text || '')
      )),
    // Mute per-category — hide alerts you don't care about from the bell
    // and the Notifications page without silencing everything else.
    me && Row('Mute notification types',
      'Hide these kinds from the bell and the Notifications page. This applies to this browser only.',
      h('div', { role: 'group', 'aria-label': 'Mute notification types', 'aria-describedby': hint('Mute notification types'), className: 'wallet-tx-filter-row settings-chips' },
        [
          { id: 'TRADES',   label: 'Trades' },
          { id: 'AUCTIONS', label: 'Auctions' },
          { id: 'OFFERS',   label: 'Offers' },
          { id: 'MATCHES',  label: 'Matches' },
          { id: 'WALLET',   label: 'Wallet' },
          { id: 'OTHER',    label: 'Other' }
        ].map(opt => h('button', {
          key: opt.id,
          className: `wallet-tx-filter-chip ${muted.has(opt.id) ? '' : 'active'}`,
          // aria-pressed follows the row's question, "Mute notification
          // types": pressed = muted, matching the "Muted · X" text. (The
          // .active class is the visual "receiving" state and stays as is.)
          'aria-pressed': muted.has(opt.id),
          onClick: () => toggleMute(opt.id),
          title: muted.has(opt.id) ? 'Muted — click to unmute' : 'Click to mute this category'
        }, muted.has(opt.id) ? `Muted · ${opt.label}` : opt.label))
      )
    ),
    Section('Privacy'),
    Row('Hide $ amounts',
      'Mask wallet balance, earnings, profile and stall totals as "$•••••" — useful for streaming or screenshotting. Item prices stay visible.',
      Toggle(privacy, () => setPrivacy(v => !v), 'Hide dollar amounts', hint('Hide $ amounts'))),
    Section('Accessibility & appearance'),
    Row('Reduce motion',      'Disable animations for card hover + ticker scroll',
      Toggle(reduceMotion, () => setRM(v => !v), 'Reduce motion', hint('Reduce motion'))),
    Row('High contrast',      'Boost text / border contrast for readability',
      Toggle(highContrast, () => setHC(v => !v), 'High contrast', hint('High contrast'))),
    me && h('div', { className: 'settings-block' },
      Section('Account & data'),
      h('div', { className: 'settings-sublabel' },
        'Display name and avatar come from your Steam profile and update on every sign-in. Email + 2FA + trade URL live on the Personal Info tab.'),
      h('div', { className: 'settings-actions' },
        h('a', {
          className: 'btn btn-ghost btn-sm',
          // InfoModal routes the link; closing first pushed /market and broke Back.
          href: '/profile/personal'
        }, 'Manage account', h('span', { 'aria-hidden': 'true' }, ' →')),
        h('a', {
          className: 'btn btn-ghost btn-sm',
          href: '/api/profile/export',
          title: 'Download every piece of your data we store as a JSON file'
        }, h(LineIcon, { name: 'download', size: 15 }), 'Export my data (JSON)')
      )
    ),
    h('div', { className: 'settings-block' },
      Section('Local data'),
      h('div', { className: 'settings-sublabel' },
        'These preferences live in your browser. These buttons do not touch your wallet, listings or trades.'),
      h('div', { className: 'settings-actions' },
        h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: resetLocal
        }, 'Reset UI preferences'),
        h('button', {
          className: 'btn btn-danger btn-sm',
          onClick: wipeAllLocal,
          title: 'Clear every piece of local state this site has stored (cart, watchlist, alerts, dismissed banners, recent searches, …)'
        }, h(LineIcon, { name: 'close' }), 'Clear all local data')
      )
    )
  );
}

// ── Profile (tabbed — mirrors the CSFloat profile screen) ───────
export function ProfileModal({ onClose, me, wallet, transactions, onRefresh, onTopUp, initialTab }) {
  // ── ALL HOOKS MUST COME BEFORE THE EARLY RETURN ──
  // Moving hooks after `if (!me) return ...` violates React's rules-of-
  // hooks invariant (same hooks, same order, every render) and throws
  // React error #310 ("Rendered more hooks than during the previous
  // render") when the parent toggles `me` from null → user (e.g. signing
  // in while the modal is open, or the first render before auth resolves).
  // Batch 376 fix: every hook declaration lives above the guard clause.
  const [tab, setTab]             = useState(initialTab || 'personal');
  // undefined until /profile/me answers (null if it failed), so the page
  // can hold the Account Standing card's place while it loads.
  const [profile, setProfile]     = useState(undefined);
  const [profileErr, setProfileErr] = useState(false);
  const [profileRetry, setProfileRetry] = useState(0);
  const [privacy, setPrivacy]     = useState(() => stored('sb_privacy') === '1');
  const [syncing, setSyncing]     = useState(false);
  // Double-click latch: the syncing state lags a re-render, so a quick second click ran a second Steam sync.
  const syncBusyRef = useRef(false);
  // To-do counts for the Trades, Offers and Support tabs, re-read on each tab.
  const badges = useAccountBadges(me, tab);

  useEffect(() => {
    store('sb_privacy', privacy ? '1' : '0');
    // Same-tab listeners (the nav wallet chip) only hear a dispatched
    // event; a localStorage write alone reaches other tabs only.
    try {
      window.dispatchEvent(new StorageEvent('storage', {
        key: 'sb_privacy', newValue: privacy ? '1' : '0'
      }));
    } catch (_) {}
  }, [privacy]);

  // 2026-05-20 — sync the active tab with the route param. The modal
  // stays mounted across /profile/trades → /profile/offers (same
  // routeName), and `useState(initialTab)` only reads its argument on
  // the first render. Without this effect, browser back/forward changed
  // the URL but left the displayed tab stale — contradicting the
  // "browser back/forward steps tab-by-tab" parity goal noted on the
  // tab onClick below. Mirrors the WalletModal initialTab sync effect.
  // Allowlist is inlined (rather than referencing TAB_TITLES, which is
  // declared below the anon guard) so the effect is self-contained.
  useEffect(() => {
    const VALID = ['personal','listings','transactions','buyorders','autobids','trades','offers','reviews','support','developers'];
    // Bare /profile (Back, the nav link) means the default tab.
    const next = initialTab && VALID.includes(initialTab) ? initialTab : 'personal';
    setTab(next);
    // Back/Forward from a focused tab: focus follows the selected tab.
    if (document.activeElement?.id?.startsWith('profile-tab-')) document.getElementById('profile-tab-' + next)?.focus();
  }, [initialTab]);


  useEffect(() => {
    // Signed out (in another tab too): forget this account's profile, so the
    // next account to sign in here never sees its email or setup steps.
    if (!me) { setProfile(undefined); setProfileErr(false); return; }
    // Race fix — without the `alive` flag, a stale fetchProfile() that
    // resolves AFTER the modal closes (or after `me` flips to a different
    // user via sign-out/sign-in) calls setProfile on an unmounted
    // component (React warning) or — worse — overwrites the current
    // user's profile with the previous user's data. The sibling effect
    // below (3384) uses the same pattern.
    let alive = true;
    setProfileErr(false);
    fetchProfile().then(p => { if (!alive) return; if (p) setProfile(p); else setProfileErr(true); });
    return () => { alive = false; };
  }, [me, profileRetry]);

  // Batch 893 — auto-submit the verification token when the user
  // lands on /profile?verify=<token> from an email click. Pre-batch-
  // 893 the verification email link used `/#/profile?verify=<token>`
  // (hash-routing) which the history-API router never read, so the
  // link had no effect. Fires directly against verifyEmail() without
  // going through confirmEmail() because that helper is defined after
  // the anon guard — keeping this hook up here respects rules-of-
  // hooks. Scrubs the param so a refresh can't spam the endpoint.
  //
  // Batch 896 — ALSO fires a toast + refreshes `me` so the user's
  // "pending verification" chip flips to "verified" without a full
  // page reload. Previously only the in-profile banner showed, which
  // was easy to miss.
  useEffect(() => {
    if (!me) return;
    let cancelled = false;
    try {
      const qs = new URLSearchParams(window.location.search);
      const tok = qs.get('verify');
      if (!tok || !tok.trim()) return;
      qs.delete('verify');
      const next = qs.toString();
      window.history.replaceState({}, '',
        window.location.pathname + (next ? '?' + next : ''));
      (async () => {
        const res = await verifyEmail(tok.trim());
        if (cancelled) return;
        // setEmailResult / setEmailToken live in ProfilePersonalTab, not
        // here. Calling them from this scope threw a ReferenceError AFTER
        // the server had already verified the address, so the user got no
        // toast, a stale UNVERIFIED chip and the "not confirmed" nag --
        // the verification link looked broken although it had worked.
        // Feedback here is the toast + the `me` refresh only.
        if (res && (res.code || res.error)) {
          toast(res.message || res.error || 'Could not verify email — the link may be expired.', 'err');
        } else {
          setTab('personal');  // flip to the tab that surfaces the banner
          toast('Email verified — you\'ll get trade activity, auction, and security alerts now.', 'ok');
          // Reload `me` so the hero's verified badge flips without a page refresh.
          try { onRefresh && onRefresh(); } catch (_) {}
        }
      })();
    } catch (_) { /* silent — no URLSearchParams */ }
    return () => { cancelled = true; };
  }, [me?.id]);

  // ── GUARD CLAUSE (all hooks are above, safe to early-return) ──
  // When the modal is opened via a tab-specific route (e.g. /support)
  // the header title mirrors that tab so anonymous viewers don't see
  // "Profile · Sign in required" on a page they asked to be Support.
  const TAB_TITLES = {
    personal:     'Profile',
    listings:     'Listings',
    transactions: 'Transactions',
    buyorders:    'Buy Orders',
    autobids:     'Active Bids',
    trades:       'Trades',
    offers:       'Offers',
    reviews:      'Reviews',
    support:      'Support',
    developers:   'Developers',
  };
  const modalTitle = TAB_TITLES[initialTab] || 'Profile';
  const signInWhat = initialTab === 'support' ? 'your support tickets'
                   : initialTab === 'listings' ? 'your listings'
                   : initialTab === 'trades' ? 'your trades'
                   : initialTab === 'transactions' ? 'your transactions'
                   : initialTab === 'buyorders' ? 'your buy orders'
                   : initialTab === 'autobids' ? 'your active bids'
                   : initialTab === 'offers' ? 'your offers'
                   : initialTab === 'reviews' ? 'your reviews'
                   : initialTab === 'developers' ? 'your API keys'
                   : 'your profile';
  // Footer chips and in-app help links route anon users to /support
  // (and /support?topic=bug). Hitting a pure "Sign in required" wall
  // there is a UX dead-end: they wanted to *contact* the team, not
  // read their own ticket history. Surface a no-login mailto fallback
  // with the topic pre-filled in the subject so the email lands tagged.
  let signInMailto = null;
  if (initialTab === 'support') {
    let topic = '';
    try { topic = (new URLSearchParams(window.location.search).get('topic') || '').slice(0, 40); } catch (_) {}
    const subject = topic === 'bug' ? '[Bug report] '
                  : topic === 'cap-raise' ? '[Cap raise request] '
                  : topic ? `[${topic}] `
                  : '[Support] ';
    signInMailto = { to: 'support@skinbox.market', subject, label: 'Email support@skinbox.market' };
  }
  if (!me) return h(InfoModal, { title: modalTitle, onClose },
    h(SignInNeededEmptyState, { what: signInWhat, mailto: signInMailto }));

  const maskAmount = (val) => privacy ? '$•••••' : fmt(val);
  // Profile totals: a dash until /profile/me answers (and when it failed).
  // `|| 0` printed "$0.00 purchases · $0.00 net · $0.00 portfolio" for the
  // whole of a slow load, and for good on a failed one, which reads as a
  // real (and wrong) answer about the buyer's money.
  const statAmt = (val) => privacy ? '$•••••' : (profile ? fmt(val || 0) : '—');
  const netVal = parseFloat(profile?.stats?.net || 0);
  const netClass = profile ? (netVal >= 0 ? 'green' : 'red') : '';
  // One spelling for the Net figure in both the earnings card and the stat
  // strip below it: the wallet's "−$12.00" (true minus, no gap). They used
  // to read "− $12.00" and "-$12.00" side by side on the same screen.
  const netAmt = () => {
    if (privacy || !profile) return statAmt(0);
    const s = fmt(netVal);
    return s.startsWith('-') ? '−' + s.slice(1) : s;
  };

  const runSync = async () => {
    if (syncBusyRef.current) return;
    syncBusyRef.current = true;
    try { return await runSyncOnce(); } finally { syncBusyRef.current = false; }
  };
  const runSyncOnce = async () => {
    setSyncing(true);
    try {
      // Pre-fix: silent both ways — successful sync left the user to
      // detect that profile fields had updated, and a network / Steam-side
      // failure (rate-limited, OpenID expired, Steam down) looked
      // indistinguishable from a successful no-op sync. syncSteam() returns
      // `{ok:false}` on non-2xx and the response JSON on success; surface a
      // toast either way so the "Re-sync from Steam" button feels live.
      const res = await syncSteam();
      if (res && res.ok === false) {
        // A refused request (signed out, stale CSRF token, rate limit) names
        // its reason; "try again in a minute" fixed none of them.
        toast(res.error || (res.message ? failedWrite('sync your profile from Steam', { error: res.message })
          : 'Steam sync failed — try again in a minute.'), 'err');
        return;
      }
      // Inside the server's cooldown the call returns ok without
      // contacting Steam; say so instead of claiming a fresh sync.
      if (res && res.throttled) {
        const wait = Number(res.retryInSec) > 0 ? ` in ${Number(res.retryInSec)}s` : ' in a few seconds';
        toast(`Just synced — try again${wait}.`, 'warn');
        // That sync ran elsewhere (another tab, the Sell page): show it, or
        // Last Steam Sync kept its old time beside "Just synced".
        const fresh = await fetchProfile();
        if (fresh) setProfile(fresh);
        return;
      }
      const fresh = await fetchProfile();
      // A failed re-read returns null; keep the profile we have rather
      // than showing "not set" / "2FA Disabled" for a user who has both.
      if (fresh) setProfile(fresh);
      // The header name and avatar read the app-level user, not the
      // profile, so refresh that too or a Steam rename stays stale.
      try { onRefresh && onRefresh(); } catch (_) {}
      toast('Profile re-synced from Steam.', 'ok');
    } finally { setSyncing(false); }
  };

  const TABS = PROFILE_SECTIONS.map(t => ({ ...t, badge: badges[t.id] }));

  return h(InfoModal, { title: modalTitle, onClose },
    h(AccountNav, { active: tab },
    /* Tabs — Batch 936: proper WAI-ARIA tablist semantics so screen
       readers announce "Tab 3 of 9, selected" while arrow-keying. */
    h('div', { className: 'profile-tabs', role: 'tablist', 'aria-label': 'Profile sections' },
      TABS.map(t => h('button', {
        key: t.id,
        id: 'profile-tab-' + t.id,
        className: `profile-tab ${tab === t.id ? 'active' : ''}`,
        role: 'tab',
        'aria-selected': tab === t.id,
        'aria-controls': 'profile-panel-' + t.id,
        tabIndex: tab === t.id ? 0 : -1,
        onClick: () => {
          setTab(t.id);
          // CSFloat-1:1: keep the URL in sync with the active tab so it's
          // shareable + browser back/forward steps tab-by-tab.
          // Use navigate() (not raw pushState) so the SPA router state
          // updates → routeName/route.params.tab change → title-effect
          // re-fires → document.title reflects the new tab. Pre-fix,
          // the URL changed but the title stayed stale on tab click.
          // navigate() jumps to the top of the page; a tab switch keeps
          // the tab bar where the user tapped it.
          const y = window.scrollY;
          navigate('/profile/' + t.id);
          window.scrollTo({ top: y, behavior: 'instant' });
        },
        onKeyDown: (e) => {
          // Batch 936 — arrow-key navigation between tabs. Standard
          // WAI-ARIA tablist pattern: Left/Right move the active tab,
          // Home/End jump to first/last. Only horizontal arrows here
          // since the tabs render in a row.
          if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
            e.preventDefault();
            const idx = TABS.findIndex(x => x.id === tab);
            let next = idx;
            if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (idx + 1) % TABS.length;
            else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (idx - 1 + TABS.length) % TABS.length;
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = TABS.length - 1;
            setTab(TABS[next].id);
            // CSFloat-1:1: mirror the click handler — keyboard tab
            // switching must also sync the URL + document.title via the
            // SPA router, otherwise arrow-keying leaves them stale.
            navigate('/profile/' + TABS[next].id);
            // Focus follows the selection; the old tab is now tabIndex -1.
            document.getElementById('profile-tab-' + TABS[next].id)?.focus();
          }
        }
      },
        t.label,
        accountBadge(t.badge)
      ))
    )
    ),
    h('div', { className: 'acct-main' },
    // Who you are and what you hold: the first section only. The others open on their own content.
    tab === 'personal' && h('div', { className: 'profile-top' },
    /* Hero: avatar + name + earnings privacy toggle + account standing bar */
    h('div', { className: 'profile-hero-split' },
    h('div', { className: 'profile-hero' },
      h('div', { className: 'profile-avatar' },
        h(Avatar, {
          src: me.avatarUrl,
          name: shownName(me.displayName, 'Player'),
          alt: shownName(me.displayName, 'Player'),
          style: { width: '100%', height: '100%', borderRadius: 'inherit', border: 0, fontSize: 24 }
        })
      ),
      h('div', { style: { flex: 1, minWidth: 0 } },
        // The name heads the overview, as the stall hero's name does.
        h('div', { className: 'profile-name', role: 'heading', 'aria-level': 2 }, shownName(me.displayName, 'Player'),
          // Account standing chip — single source of truth for "is this
          // account in trouble / verified / unverified". Most users see
          // "Good standing" (quiet green). Banned, pending-deletion, or
          // unverified-email users get a louder chip that nudges them
          // toward the resolution path (Profile → Personal Info for
          // verification, Support for unban appeals).
          (() => {
            if (me.banned) {
              return h('span', {
                className: 'acct-tag bad',
                title: me.banReason ? ('Reason: ' + me.banReason) : 'Account is currently suspended — contact Support to appeal.'
              }, 'SUSPENDED');
            }
            if (profile?.user?.deletionRequestedAt) {
              return h('span', {
                className: 'acct-tag warn',
                title: 'Account deletion requested — cancel below to reverse before staff finalises.'
              }, 'Deletion pending');
            }
            if (me.role === 'ADMIN' || me.role === 'CSR') {
              return h('span', {
                className: 'acct-tag',
                title: 'Staff role — admin/CSR surfaces are available from the user menu.'
              }, me.role === 'ADMIN' ? 'Admin' : 'CSR');
            }
            if (me.email && !me.emailVerified) {
              return h('span', {
                className: 'acct-tag warn',
                title: 'Check your inbox for a verification link — required for withdrawals.'
              }, 'Email unverified');
            }
            // Low ratings put the Account Standing gauge below at Poor or
            // At Risk; the header must not call that good standing.
            const standing = profile?.accountStanding;
            if (standing && (standing.state === 'poor' || standing.state === 'at_risk')) {
              return h('span', {
                className: 'acct-tag warn',
                title: standing.note || 'See Account Standing below.'
              }, standing.label || 'At Risk');
            }
            // Unknown until the profile loads (or if it failed): don't claim it,
            // but keep its room: on a small phone it takes a line of its own.
            if (!standing) return h('span', { className: 'acct-tag ok', 'aria-hidden': 'true', style: { visibility: 'hidden', minWidth: 112 } }, '\u00a0');
            return h('span', {
              className: 'acct-tag ok',
              title: 'No flags on this account — good standing.'
            }, 'Good standing');
          })()
        ),
        h('div', { className: 'profile-id' },
          'Steam ID · ',
          h('span', { style: { marginRight: 10 } }, me.steamId64),
          // Member-since chip — pulled from the profile's createdAt so
          // veterans get a subtle tenure signal (and brand-new users get
          // a nudge that they're fresh). Rendered next to Steam ID so
          // the line stays compact. The signed-in user already carries the
          // date, so it shows at first paint rather than popping in (and
          // pushing the page down) when the profile arrives.
          (() => {
            const createdAt = profile?.user?.createdAt || me.createdAt;
            return createdAt && h('span', {
              style: { display: 'inline-block' },
              title: 'Account created ' + new Date(createdAt).toLocaleString()
            }, 'Member since ', new Date(createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short' }));
          })(),
          // Self-rating chip (batch 491). Renders the user's own seller
          // rating next to their tenure so sellers see their score at a
          // glance every time they open the profile. Hidden before the
          // first review arrives so new users don't see a ★ 0 placeholder.
          profile?.rating && profile.rating.count > 0 && h('span', {
            style: { marginLeft: 10, fontSize: 13, color: 'var(--warn)', fontWeight: 650 },
            title: `${profile.rating.count} review${profile.rating.count === 1 ? '' : 's'} across your completed sales`,
            role: 'img',
            'aria-label': `Rated ${Number(profile.rating.average || 0).toFixed(1)} out of 5 from ${profile.rating.count} review${profile.rating.count === 1 ? '' : 's'}`
          }, '★ ', Number(profile.rating.average || 0).toFixed(1), ' (', profile.rating.count, ')')
        ),
        h('div', { style: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginTop: 2 } },
          me.profileUrl && h('a', { href: me.profileUrl, target: '_blank', rel: 'noopener noreferrer', className: 'profile-link' }, 'View Steam profile', h('span', { 'aria-hidden': 'true' }, ' ↗')),
          // Copy-my-stall-URL affordance. Users wanting to share their
          // storefront with friends or on Discord didn't have a single-
          // click copy before — they had to navigate to /stall/{my-id}
          // and then use the stall page's share button. Inline here is
          // one hop.
          h('button', {
            className: 'profile-link',
            title: 'Copy your public stall link to the clipboard',
            onClick: async (e) => {
              e.preventDefault();
              const url = window.location.origin + '/stall/' + me.id;
              try {
                if (navigator.clipboard?.writeText) {
                  await navigator.clipboard.writeText(url);
                  toast('Stall link copied.', 'ok');
                } else {
                  askCopy('Copy your stall link', url);
                }
              } catch (_) {
                askCopy('Copy your stall link', url);
              }
            }
          }, h(MaterialIcon, { name: 'content_copy', size: 16 }), 'Copy stall link')
        )
      ),
      // Privacy toggle moved to the Earnings card header in batch 610.
    )
    ),

    /* Hero stats — amounts optionally masked. Portfolio value is new: the
       backend sums inventory + active-listings by current floor so the user
       sees total $ tied up at a glance. */
    h('div', { className: 'profile-stats' },
      h('div', { className: 'profile-stat' },
        h('div', { className: 'profile-stat-label' }, 'Balance'),
        h('div', { className: 'profile-stat-val accent' }, wallet ? maskAmount(wallet.balance || 0) : '—')
      ),
      h('div', { className: 'profile-stat' },
        h('div', { className: 'profile-stat-label', title: 'Items you own at their current market floor, plus your active listings at your asking price.' }, 'Portfolio'),
        h('div', { className: 'profile-stat-val' }, statAmt(profile?.portfolio?.totalValue))
      ),
      h('div', { className: 'profile-stat' },
        h('div', { className: 'profile-stat-label', title: 'What your sales have added to your balance, after the 2% fee. A sale counts once the buyer confirms it.' }, 'Sales received'),
        h('div', { className: 'profile-stat-val' }, statAmt(profile?.stats?.totalSold)),
        parseFloat(profile?.stats?.salesInEscrow) > 0 && h('div', { className: 'wallet-activity-sub' }, '+ ' + statAmt(profile.stats.salesInEscrow) + ' in\u00a0escrow')
      ),
      h('div', { className: 'profile-stat' },
        h('div', { className: 'profile-stat-label' }, 'Total purchased'),
        h('div', { className: 'profile-stat-val' }, statAmt(profile?.stats?.totalPurchased)),
        // "of it": a purchase counts in the total from the moment it is paid.
        parseFloat(profile?.stats?.purchasesInEscrow) > 0 && h('div', { className: 'wallet-activity-sub' }, statAmt(profile.stats.purchasesInEscrow) + ' of it in\u00a0escrow')
      ),
      h('div', { className: 'profile-stat' },
        h('div', { className: 'profile-stat-label', title: 'Sales received minus purchases, since you joined. Deposits and withdrawals are not counted.' }, 'Sales minus purchases'),
        h('div', {
          className: `profile-stat-val ${netClass}`
        }, netAmt())
      ),
      h('button', {
        className: 'profile-earnings-toggle',
        onClick: () => setPrivacy(p => !p),
        title: privacy ? 'Show amounts' : 'Hide amounts',
        'aria-label': privacy ? 'Show amounts' : 'Hide amounts'
      }, h(MaterialIcon, { name: privacy ? 'visibility_off' : 'visibility', size: 18, fill: true }))
    ),

    /* Account Standing gauge — 5-node horizontal ladder per CSFloat
       Visual Manual §23. Nodes ordered Excellent → Good → Poor → At Risk
       → Banned. The current state highlights a coloured ring + fills the
       trailing line. Note line on the right explains the state (e.g.
       "No restrictions on your account" or "Average rating 2.4★"). */
    (profile === undefined || profile?.accountStanding) && (() => {
      // While loading: the same card with no node lit and no note, so the
      // tabs below don't jump down when the standing arrives.
      const loading = profile === undefined;
      const standing = loading ? { state: null, note: '\u00a0' } : profile.accountStanding;
      const NODES = [
        { id: 'excellent', label: 'Excellent' },
        { id: 'good',      label: 'Good' },
        { id: 'poor',      label: 'Poor' },
        { id: 'at_risk',   label: 'At Risk' },
        { id: 'banned',    label: 'Banned' }
      ];
      const idx = loading ? -1 : Math.max(0, NODES.findIndex(n => n.id === standing.state));
      return h('div', {
        className: 'standing', 'aria-busy': loading ? 'true' : undefined, 'data-testid': 'account-standing'
      },
        h('div', { role: 'heading', 'aria-level': 2, className: 'standing-title' }, 'Account Standing'),
        h('div', { className: 'standing-note' }, standing.note || 'No recent restrictions'),
        // Always shown, also while loading, so the rows below do not move.
        h('div', { className: 'standing-note standing-how' }, 'Excellent starts at 10 completed sales. If you have reviews, they must average 4 or more.'),
        h('div', { className: 'standing-scale' },
          NODES.map((n, i) => h('div', {
            key: n.id, className: `standing-step ${i === idx ? 'on ' + n.id : ''}`,
            // The lit step is the account's level; say so to screen readers too.
            'aria-current': i === idx ? 'step' : undefined
          }, n.label)))
      );
    })()),

    // Batch 936 — tabpanel wrapper so the active tab button has a matching
    // role="tabpanel"/aria-labelledby target. One panel node tracks the
    // active tab (content is single-rendered, so a per-tab panel array
    // isn't needed).
    h('div', {
      role: 'tabpanel',
      id: 'profile-panel-' + tab,
      'aria-labelledby': 'profile-tab-' + tab
    },
      tab === 'personal' && profileErr && h(LoadFailed, { title: "Couldn't load your profile details",
          text: "Your account is not affected. Check your connection and try again.",
          onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); setProfileRetry(n => n + 1); } }),
      tab === 'personal' && !profileErr && h(ProfilePersonalTab, {
        me, profile, syncing, onSync: runSync, transactions, privacy,
        // Batch 929 — lightweight profile refresh for actions that need
        // to pick up the new `profile.user.deletionRequestedAt` state
        // without triggering a Steam sync round-trip (onSync does both).
        refreshProfile: () => fetchProfile().then(p => { if (p) setProfile(p); }),
        // Keep the loaded profile in step with the email switch, or the
        // tab re-seeds the old value the next time it mounts.
        onEmailPref: (v) => setProfile(p => (p && p.user) ? { ...p, user: { ...p.user, emailNotificationsEnabled: v } } : p),
        // Re-reads the app-level `me` too: the trade-URL gates on the item
        // page, cart and bargain drawer read `me.tradeUrl`, not `profile`.
        onMeChanged: onRefresh
      }),
      tab === 'listings'    && h(ProfileListingsTab, { me }),
      tab === 'transactions' && h(ProfileTransactionsTab, { transactions, privacy, onRetry: onRefresh }),
      tab === 'buyorders'   && h(ProfileBuyOrdersTab, { me }),
      tab === 'autobids'    && h(ProfileAutoBidsTab, null),
      tab === 'trades'      && h(ProfileTradesTab, { me, privacy }),
      tab === 'offers'      && h(ProfileOffersTab, { onTopUp, wallet }),
      tab === 'reviews'     && h(ProfileReviewsTab, { me }),
      tab === 'support'     && h(ProfileSupportTab, { me }),
      tab === 'developers'  && h(ProfileDevelopersTab, null)
    )
    )
  );
}

// Email-notification toggle row. Lazy-loads the PUT helper so this
// file doesn't gain a new top-level dependency; state is local, with
// the server value seeded from ProfileService.buildProfile.
// Email preference writes in flight: busy lags a re-render, so a quick
// second click would act on the pre-click value.
const emailPrefInFlight = new Set();
function EmailPrefToggle({ initial, onChange, describedBy }) {
  const [on, setOn] = useState(initial !== false);
  const [busy, setBusy] = useState(false);
  // The tab can render before the profile loads (initial undefined reads
  // as "On"); follow the real value once it arrives.
  useEffect(() => {
    if (!busy && typeof initial === 'boolean') setOn(initial);
  }, [initial]);
  const toggle = async () => {
    if (busy || emailPrefInFlight.has('master')) return;
    emailPrefInFlight.add('master');
    setBusy(true);
    const next = !on;
    setOn(next);  // optimistic
    // Notify parent so the gated EmailBucketMutes section shows/hides
    // without waiting for a profile refetch. Pre-fix the parent read
    // its stale `profile.user.emailNotificationsEnabled` snapshot so
    // flipping the master toggle never revealed the per-bucket panel
    // (and never hid it after a turn-off).
    try { onChange && onChange(next); } catch (_) {}
    try {
      const { setEmailNotifications } = await import('./api.js');
      const res = await setEmailNotifications(next);
      if (res && (res.error || res.code)) {
        toast(failedWrite(`turn ${next ? 'on' : 'off'} email notifications`, res), 'err');
        setOn(!next);  // revert
        try { onChange && onChange(!next); } catch (_) {}
      }
    } finally { emailPrefInFlight.delete('master'); setBusy(false); }
  };
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
    h('div', {
      className: `toggle-switch ${on ? '' : 'off'}`,
      onClick: toggle,
      // Once per press: a held key repeats keydown and flipped it back and forth.
      onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!e.repeat) toggle(); } },
      role: 'switch',
      tabIndex: 0,
      'aria-checked': on,
      'aria-label': 'Email notifications',
      'aria-describedby': describedBy,
      title: on ? 'Email notifications ON — click to disable' : 'Email notifications OFF — click to enable'
    }),
    h('span', { style: { fontSize: 13, color: 'var(--text-muted)' } },
      busy ? 'Saving…' : (on ? 'On' : 'Off'))
  );
}

// "Anonymous shop" switch: same toggle-switch as the email preference,
// optimistic, reverted when the server refuses.
function AnonymousShopToggle({ initial, onSaved, describedBy }) {
  const [on, setOn] = useState(initial === true);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (!busy && typeof initial === 'boolean') setOn(initial); }, [initial]);
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    const next = !on;
    setOn(next);
    try {
      const { setAnonymousShop } = await import('./api.js');
      const res = await setAnonymousShop(next);
      if (!res || res.error || res.code) {
        toast(failedWrite(`turn ${next ? 'on' : 'off'} Anonymous shop`, res), 'err');
        setOn(!next);
      } else {
        toast(next ? 'Anonymous shop on: your listings no longer show your name.' : 'Anonymous shop off: your listings show your name again.', 'ok');
        // Refresh the profile snapshot: the tab re-mounts from it, so a stale
        // one showed the old setting after switching tabs and back.
        try { onSaved && onSaved(); } catch (_) {}
      }
    } catch (_) {
      toast('Network error updating Anonymous shop', 'err');
      setOn(!next);
    } finally { setBusy(false); }
  };
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
    h('div', {
      className: `toggle-switch ${on ? '' : 'off'}`,
      onClick: toggle,
      // Once per press: a held key repeats keydown and flipped it back and forth.
      onKeyDown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!e.repeat) toggle(); } },
      role: 'switch',
      tabIndex: 0,
      'aria-checked': on,
      'aria-label': 'Anonymous shop',
      'aria-describedby': describedBy,
      'data-testid': 'anonymous-shop-toggle'
    }),
    h('span', { style: { fontSize: 13, color: 'var(--text-muted)' } },
      busy ? 'Saving…' : (on ? 'On' : 'Off'))
  );
}

// Per-bucket email-mute selector. Layered on top of the global
// EmailPrefToggle — with emails globally ON, a user can still silence
// TRADES-bucket or WATCHLIST-bucket sends here. Checkboxes are
// optimistic + persist to /api/profile/email-mutes. Labels describe
// what actually gets silenced so a user knows before toggling.
function EmailBucketMutes() {
  const [loaded, setLoaded] = useState(false);
  const [available, setAvailable] = useState([]);
  const [muted, setMuted] = useState(new Set());
  const [busy, setBusy] = useState(false);
  // A failed load used to hide the whole category list without a word.
  const [loadErr, setLoadErr] = useState(false);
  const [retry, setRetry] = useState(0);
  // Retry unmounts with the error; once the reload lands, focus the first
  // category box (or Retry again) instead of leaving focus on <body>.
  const boxRef = useRef(null);
  const refocusRef = useRef(false);
  useEffect(() => {
    if (!loaded || !refocusRef.current) return;
    refocusRef.current = false;
    boxRef.current?.querySelector('input, button')?.focus();
  }, [loaded, loadErr]);
  useEffect(() => {
    let alive = true;
    (async () => {
      const { fetchEmailMutes } = await import('./api.js');
      const data = await fetchEmailMutes();
      if (!alive) return;
      if (data) {
        setAvailable(Array.isArray(data.available) ? data.available : []);
        setMuted(new Set(Array.isArray(data.muted) ? data.muted : []));
      }
      setLoadErr(!data);
      setLoaded(true);
    })();
    return () => { alive = false; };
  }, [retry]);
  const LABELS = {
    TRADES:    { name: 'Trade activity',          hint: 'New sales to send, trade updates and disputes, offers and counters, buy-order fills, and payouts. Muting it also mutes "you sold an item" emails.' },
    AUCTIONS:  { name: 'Auction activity',        hint: 'Outbid notices, auctions ending soon, auction won and auction ended without a sale' },
    WATCHLIST: { name: 'Watchlist alerts',        hint: 'Emails when a price alert you set is hit' },
    FOLLOWS:   { name: 'Followed sellers',        hint: 'Emails when a seller you follow lists a new item' },
    MATCHES:   { name: 'Saved-search matches',    hint: 'Emails when a fresh listing matches one of your saved searches, and seller alerts when a buyer bids below your price or a cheaper copy of your item is listed' }
  };
  // A second box ticked while the first saves is kept (it was dropped):
  // the running save sends the newest set once it answers. Only the second
  // click of a double-click is ignored.
  const wantRef = useRef(null);
  const savedRef = useRef(null);
  const savingRef = useRef(false);
  const toggle = async (bucket, e) => {
    if (e && e.nativeEvent && e.nativeEvent.detail > 1) return;
    if (savedRef.current == null) savedRef.current = muted;
    const next = new Set(wantRef.current || muted);
    if (next.has(bucket)) next.delete(bucket); else next.add(bucket);
    wantRef.current = next;
    setMuted(next);
    if (savingRef.current) return;
    savingRef.current = true;
    setBusy(true);
    try {
      const { setEmailMutes } = await import('./api.js');
      for (;;) {
        const sending = wantRef.current;
        const res = await setEmailMutes([...sending]);
        if (res && (res.error || res.code)) {
          // Say which categories did not change: a second box ticked while
          // the first saved fails with it, and the toast named neither.
          // Boxes ticked while this one was on the wire are reverted too, so
          // they are named with the one that was sent.
          const was = savedRef.current || new Set();
          const want = wantRef.current || sending;
          const changed = [...new Set([...sending, ...want, ...was])]
            .filter(b => want.has(b) !== was.has(b) || sending.has(b) !== was.has(b))
            .map(b => { const to = want.has(b) !== was.has(b) ? want : sending;
              return `${to.has(b) ? 'mute' : 'unmute'} ${(LABELS[b] || { name: b }).name} emails`; });
          toast(failedWrite(changed.length ? changed.join(' or ') : 'save your email categories', res), 'err');
          // Revert on failure, to what the server last took.
          wantRef.current = null;
          setMuted(savedRef.current);
          break;
        }
        savedRef.current = sending;
        if (wantRef.current === sending) { wantRef.current = null; break; }
      }
    } finally { savingRef.current = false; setBusy(false); }
  };
  if (!loaded) return h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } }, 'Loading categories…');
  if (loadErr) return h('div', { ref: boxRef, className: 'wallet-error', role: 'alert', style: { fontSize: 13 } }, 'Email categories failed to load. ',
    h('button', { className: 'btn btn-sm', onClick: () => { refocusRef.current = true; setLoaded(false); setRetry(n => n + 1); } }, 'Retry'));
  if (available.length === 0) return null;
  // A named group, and each box named by its category alone (the hint is its
  // description): the wrapping label read the whole hint and "· MUTED".
  return h('div', { ref: boxRef, role: 'group', 'aria-label': 'Email categories', style: { display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 } },
    available.map(b => {
      const meta = LABELS[b] || { name: b, hint: '' };
      const off = muted.has(b);
      const idBase = 'email-mute-' + String(b).toLowerCase();
      return h('label', {
        key: b,
        className: 'email-mute', style: { cursor: busy ? 'wait' : 'pointer' },
        title: meta.hint
      },
        h('input', {
          type: 'checkbox',
          checked: !off,
          onChange: (e) => toggle(b, e),
          'aria-labelledby': idBase + '-name',
          'aria-describedby': meta.hint ? idBase + '-hint' : undefined,
          style: { accentColor: 'var(--ink)' }
        }),
        h('div', { style: { flex: 1, minWidth: 0 } },
          h('div', { style: { fontWeight: 650, color: off ? 'var(--text-muted)' : 'var(--text-primary)' } },
            h('span', { id: idBase + '-name' }, meta.name),
            off && h('span', { style: { marginLeft: 8, fontSize: 12, color: 'var(--red)', fontWeight: 650 } }, ' · MUTED')
          ),
          h('div', { id: idBase + '-hint', style: { fontSize: 13, color: 'var(--text-muted)', marginTop: 1 } }, meta.hint)
        )
      );
    })
  );
}

// Retry hides its failure row while the list re-reads, and focus is handed to
// whatever follows: on Following that was Blocked's "Unblock all users". If
// the re-read fails too, focus the new Retry instead, so Enter tries again,
// unless focus has moved on since.
function noteRetryHandoff(ref) {
  const mark = { handed: null };
  ref.current = mark;
  const grab = (ev) => { mark.handed = ev.target; document.removeEventListener('focusin', grab, true); };
  document.addEventListener('focusin', grab, true);
  setTimeout(() => document.removeEventListener('focusin', grab, true), 1000);
}
function refocusRetry(ref, btn) {
  const mark = ref.current;
  ref.current = null;
  const a = document.activeElement;
  if (mark && btn && (!a || a === document.body || a === mark.handed)) btn.focus();
}
// Back from a stall opened from Following or Blocked focuses that user's link.
function noteStallBack(e, key, id) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  try { window.history.replaceState({ ...(window.history.state || {}), [key]: String(id) }, '', window.location.href); } catch (_) {}
}
function useStallBackFocus(key, listRef, rows) {
  const backRef = useRef((() => {
    try { const v = window.history.state && window.history.state[key]; return v != null ? String(v) : null; } catch (_) { return null; }
  })());
  useEffect(() => {
    const id = backRef.current;
    if (id == null || !rows || !listRef.current) return;
    backRef.current = null;
    try { const { [key]: _drop, ...rest } = window.history.state || {}; window.history.replaceState(rest, '', window.location.href); } catch (_) {}
    if (document.activeElement && document.activeElement !== document.body) return;
    listRef.current.querySelector(`a[href="/stall/${id}"]`)?.focus({ preventScroll: true });
  }, [rows]);
}

// "Sellers you follow" row inside ProfilePersonalTab. Compact list +
// per-row unfollow. Silently hidden when the user follows nobody.
// Lazy-imports the API helpers so this file doesn't gain a new
// top-level dependency.
function FollowingListRow() {
  const [rows, setRows] = useState(null);
  const [names, setNames] = useState({});
  // Every followed seller is loaded; the first 10 show until expanded so
  // sellers past #10 can still be unfollowed or muted from here.
  // Back from a seller's stall keeps the list open: collapsed, the seller
  // the user had opened (past #10) was gone from the list they came back to.
  const [showAllFollows, setShowAllFollows] = useState(() => {
    try { return !!(window.history.state && window.history.state.followsAll); } catch (_) { return false; }
  });
  const [loadErr, setLoadErr] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const retryMarkRef = useRef(null);
  const retryBtnRef = useRef(null);
  useEffect(() => {
    if (loadErr && !rows) refocusRetry(retryMarkRef, retryBtnRef.current);
    else if (rows) retryMarkRef.current = null;
  }, [loadErr, rows]);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { fetchFollowing, fetchSellerNames } = await import('./api.js');
        const r = await fetchFollowing();
        if (!alive) return;
        if (r === null) { setLoadErr(true); return; }
        setLoadErr(false);
        setRows(r);
        // One bulk round-trip for every followed seller's displayName —
        // replaces the prior N+1 stall-fetch-per-row pattern that fired
        // the full /api/listings/stall/{id} (listings + reviews + aggregates)
        // just to grab a name.
        const ids = [...new Set((r || []).map(x => x.sellerUserId))];
        const namesMap = await fetchSellerNames(ids);
        if (alive) setNames(namesMap || {});
      } catch (_) { if (alive) setLoadErr(true); }
    })();
    return () => { alive = false; };
  }, [reloadKey]);
  // Per-row double-click latch: the row stays until the DELETE lands,
  // so a second click sent a second DELETE and a second toast.
  const unfollowBusyRef = useRef(new Set());
  // The unfollowed row (and the focused ✕ with it) unmounts; move focus to
  // the ✕ now in its place, or the last one, instead of dropping to <body>.
  const followListRef = useRef(null);
  const refocusUnfollowRef = useRef(null);
  useStallBackFocus('followsBack', followListRef, rows);
  useEffect(() => {
    const idx = refocusUnfollowRef.current;
    if (idx == null) return;
    refocusUnfollowRef.current = null;
    const btns = followListRef.current?.querySelectorAll('[data-unfollow]') || [];
    const next = btns[Math.min(idx, btns.length - 1)];
    if (next) next.focus();
  }, [rows]);
  const doUnfollow = async (sellerId) => {
    if (unfollowBusyRef.current.has(sellerId)) return;
    unfollowBusyRef.current.add(sellerId);
    try {
      // Batch 925 — capture the seller name from the enriched-names map
      // BEFORE the row filter runs so the toast names the right stall.
      // A blank (U+3164-only) name read "Unfollowed @ㅤ."; name no one then.
      const who = shownName(names[sellerId], '');
      const { unfollowSeller } = await import('./api.js');
      const res = await unfollowSeller(sellerId);
      if (res && (res.error || res.code)) {
        toast(failedWrite(`unfollow ${who ? '@' + who : 'this seller'}`, res), 'err');
        return;
      }
      // Its place in the list as drawn now: another unfollow that answered
      // meanwhile moved it up, and the click-time rows sent focus one too far.
      const at = Array.from(followListRef.current?.querySelectorAll('[data-unfollow]') || [])
        .findIndex(b => b.getAttribute('data-unfollow') === String(sellerId));
      if (at >= 0 && followListRef.current?.contains(document.activeElement)) refocusUnfollowRef.current = at;
      // The last unfollow removes the whole row; focus what follows it.
      focusPastOnUnmount(followListRef.current?.closest('.profile-row'));
      setRows(rs => (rs || []).filter(r => r.sellerUserId !== sellerId));
      toast(who ? `Unfollowed @${who}.` : 'Unfollowed.', 'ok');
    } finally { unfollowBusyRef.current.delete(sellerId); }
  };
  // Mute / un-mute the new-listing pings for one seller without
  // unfollowing (batch 279). Optimistic flip with revert on error.
  // Per-row latch: the optimistic flip relabels the button at once, so a
  // double-click sent mute and then unmute and left the pings back on.
  const muteBusyRef = useRef(new Set());
  const toggleMute = async (sellerId, currentlyMuted) => {
    if (muteBusyRef.current.has(sellerId)) return;
    muteBusyRef.current.add(sellerId);
    try { await toggleMuteOnce(sellerId, currentlyMuted); } finally { muteBusyRef.current.delete(sellerId); }
  };
  const toggleMuteOnce = async (sellerId, currentlyMuted) => {
    const who = shownName(names[sellerId], '');
    const { setSellerMuted } = await import('./api.js');
    setRows(rs => (rs || []).map(r =>
      r.sellerUserId === sellerId ? { ...r, notificationsMuted: !currentlyMuted } : r));
    const res = await setSellerMuted(sellerId, !currentlyMuted);
    if (res && (res.error || res.code)) {
      // Revert.
      setRows(rs => (rs || []).map(r =>
        r.sellerUserId === sellerId ? { ...r, notificationsMuted: currentlyMuted } : r));
      toast(failedWrite(`${currentlyMuted ? 'unmute' : 'mute'} pings for ${who ? '@' + who : 'this seller'}`, res), 'err');
      return;
    }
    // Batch 925 — name the seller + surface the consequence of the flip.
    const target = who ? `@${who}` : 'seller';
    toast(
      currentlyMuted
        ? `Pings for ${target} unmuted — new listings will ping you again.`
        : `Pings for ${target} muted — still following, but no bell / email pings.`,
      'ok'
    );
  };
  const doUnfollowAll = async () => {
    if (bulkInFlight.has('unfollow')) return;
    if (!await askConfirm({
      title: `Unfollow all ${rows.length} seller${rows.length === 1 ? '' : 's'}?`, body: "You'll stop getting new-listing pings from them.",
      confirmLabel: 'Unfollow all', cancelLabel: 'Keep following', danger: true
    })) return;
    if (bulkInFlight.has('unfollow')) return;
    bulkInFlight.add('unfollow');
    let res;
    try {
      const { unfollowAllSellers } = await import('./api.js');
      res = await unfollowAllSellers();
    } finally { bulkInFlight.delete('unfollow'); }
    if (res && (res.error || res.code)) {
      toast(failedWrite('unfollow every seller', res), 'err');
      return;
    }
    const n = (res && res.unfollowed) || 0;
    focusPastOnUnmount(followListRef.current?.closest('.profile-row'));
    setRows([]);
    toast(n === 0 ? 'Nothing to unfollow.' : `Unfollowed ${n} seller${n === 1 ? '' : 's'}.`, 'ok');
  };
  // Bulk-toggle mute across every follow. If any row is currently
  // loud → target is muted (one PATCH). Otherwise → target is unmuted.
  // Keeps the follow rows alive — only the bell + email fan-out
  // changes. Optimistic flip with revert on error.
  const anyLoud = (rows || []).some(r => !r.notificationsMuted);
  // Same latch for Mute all / Unmute all: its label flips before the PATCH lands.
  const muteAllBusyRef = useRef(false);
  const doToggleMuteAll = async () => {
    if (muteAllBusyRef.current) return;
    muteAllBusyRef.current = true;
    try { await toggleMuteAllOnce(); } finally { muteAllBusyRef.current = false; }
  };
  const toggleMuteAllOnce = async () => {
    const nextMuted = anyLoud; // mute if any are loud; unmute otherwise
    const snapshot = rows;
    setRows(rs => (rs || []).map(r => ({ ...r, notificationsMuted: nextMuted })));
    const { setAllSellerMuted } = await import('./api.js');
    const res = await setAllSellerMuted(nextMuted);
    if (res && (res.error || res.code)) {
      // Put back only the mute flags: a seller unfollowed meanwhile stays gone.
      const was = new Map((snapshot || []).map(r => [r.sellerUserId, r.notificationsMuted]));
      setRows(rs => (rs || []).map(r => was.has(r.sellerUserId) ? { ...r, notificationsMuted: was.get(r.sellerUserId) } : r));
      toast(failedWrite(`${nextMuted ? 'mute' : 'unmute'} pings for every seller`, res), 'err');
      return;
    }
    toast(nextMuted
      ? `Muted pings from ${rows.length} seller${rows.length === 1 ? '' : 's'} (still following).`
      : `Un-muted pings from ${rows.length} seller${rows.length === 1 ? '' : 's'}.`, 'ok');
  };
  if (loadErr && !rows) return h('div', { className: 'profile-row', role: 'alert' },
    h('div', { className: 'profile-row-label' }, 'Following'),
    h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } },
      'Could not load the sellers you follow. ',
      h('button', { ref: retryBtnRef, className: 'btn btn-ghost btn-sm', 
        // This row goes while the list reloads; focus what follows, not <body>.
        onClick: (e) => { noteRetryHandoff(retryMarkRef); focusPastOnUnmount(e.currentTarget); setLoadErr(false); setReloadKey(k => k + 1); } }, 'Retry')));
  if (!rows || rows.length === 0) return null;
  return h('div', { className: 'profile-row' },
    h('div', { className: 'profile-row-label' },
      `Following ${rows.length}`,
      rows.length > 1 && h('button', {
        className: 'btn btn-ghost btn-sm',
        style: { marginLeft: 8, color: anyLoud ? 'var(--text-muted)' : 'var(--blue-t)' },
        onClick: doToggleMuteAll,
        title: anyLoud
          ? 'Mute new-listing pings from every followed seller (follow rows stay)'
          : 'Un-mute new-listing pings from every followed seller'
      // The bell is decoration: the name is "Mute all", not "bell with slash Mute all".
      }, h('span', { 'aria-hidden': 'true' }, anyLoud ? '🔕 ' : '🔔 '), anyLoud ? 'Mute all' : 'Unmute all'),
      rows.length > 1 && h('button', {
        className: 'btn btn-danger btn-sm',
        style: { marginLeft: 6 },
        onClick: doUnfollowAll,
        title: 'Unfollow every seller in one click',
        'aria-label': 'Unfollow all sellers'
      }, '✕ all')
    ),
    // A named list, so a screen reader hears how many sellers there are.
    h('div', { ref: followListRef, className: 'profile-row-value', role: 'list', 'aria-label': 'Sellers you follow', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 4, maxWidth: '100%' } },
      (showAllFollows ? rows : rows.slice(0, 10)).map(r => {
       // Every row's buttons otherwise read the same to a screen reader.
       // A blank Steam name drew an empty link and "Unfollow ㅤ"; use the id.
       const who = shownName(names[r.sellerUserId], '') || ('Seller #' + r.sellerUserId);
       return h('div', {
        key: r.id,
        role: 'listitem',
        style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }
      },
        h('a', {
          href: '/stall/' + r.sellerUserId,
          onClick: (e) => noteStallBack(e, 'followsBack', r.sellerUserId),
          title: who,
          style: { color: 'var(--blue-t)', textDecoration: 'none', flex: 1 }
        }, who),
        // Mute toggle — 🔔 when loud, 🔕 when muted. Tooltip explains
        // that the follow stays in either state.
        h('button', {
          className: 'btn btn-ghost btn-sm',
          style: { color: r.notificationsMuted ? 'var(--text-muted)' : 'var(--blue-t)' },
          onClick: () => toggleMute(r.sellerUserId, !!r.notificationsMuted),
          title: r.notificationsMuted
            ? 'New-listing pings muted — click to re-enable'
            : 'Mute new-listing pings (you stay following)',
          'aria-label': r.notificationsMuted
            ? `New-listing pings from ${who} muted — click to re-enable`
            : `Mute new-listing pings from ${who}`
        }, r.notificationsMuted ? '🔕' : '🔔'),
        h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: () => doUnfollow(r.sellerUserId),
          'data-unfollow': String(r.sellerUserId),
          title: 'Unfollow this seller',
          'aria-label': `Unfollow ${who}`
        }, '✕')
      );
      }),
      // A list holds only items; the toggle sits in the last one.
      rows.length > 10 && h('span', { role: 'listitem', style: { display: 'flex' } }, h('button', {
        className: 'btn btn-ghost btn-sm',
        style: { color: 'var(--text-muted)' },
        'aria-expanded': showAllFollows,
        onClick: () => {
          setShowAllFollows(v => !v);
          try { window.history.replaceState({ ...(window.history.state || {}), followsAll: !showAllFollows }, ''); } catch (_) {}
        }
      }, showAllFollows ? 'Show fewer' : `+ ${rows.length - 10} more`))
    )
  );
}

// "Blocked users" row inside ProfilePersonalTab (batch 344). Compact
// list + per-row unblock. Silently hidden when the user has blocked
// nobody so it doesn't clutter the Personal tab for the common case.
function BlockedListRow() {
  const [rows, setRows] = useState(null);
  const [loadErr, setLoadErr] = useState(false);
  // Back from a blocked user's stall keeps the list open, as on Following:
  // collapsed, the user opened from past #10 was gone from the list.
  const [showAll, setShowAll] = useState(() => {
    try { return !!(window.history.state && window.history.state.blockedAll); } catch (_) { return false; }
  });
  const retryMarkRef = useRef(null);
  const retryBtnRef = useRef(null);
  useEffect(() => {
    if (loadErr && !rows) refocusRetry(retryMarkRef, retryBtnRef.current);
    else if (rows) retryMarkRef.current = null;
  }, [loadErr, rows]);
  const loadRows = useCallback(async () => {
    try {
      const { fetchBlockedUsers } = await import('./api.js');
      const data = await fetchBlockedUsers();
      if (!Array.isArray(data?.items)) { setLoadErr(true); return; }
      setRows(data.items);
    } catch (_) { setLoadErr(true); }
  }, []);
  useEffect(() => { loadRows(); }, [loadRows]);
  // Per-row double-click latch, as on the Following list.
  const unblockBusyRef = useRef(new Set());
  // The unblocked row (and its focused Unblock) unmounts; move focus to the
  // Unblock now in its place, or the last one, as the Following list does.
  const blockListRef = useRef(null);
  const refocusUnblockRef = useRef(null);
  useStallBackFocus('blockedBack', blockListRef, rows);
  useEffect(() => {
    const idx = refocusUnblockRef.current;
    if (idx == null) return;
    refocusUnblockRef.current = null;
    const btns = blockListRef.current?.querySelectorAll('[data-unblock]') || [];
    const next = btns[Math.min(idx, btns.length - 1)];
    if (next) next.focus();
  }, [rows]);
  const doUnblock = async (userId) => {
    const key = Number(userId);
    if (unblockBusyRef.current.has(key)) return;
    unblockBusyRef.current.add(key);
    try {
      // Batch 911 — capture display name BEFORE the row is filtered out
      // of local state so the confirmation toast can name the user even
      // after the list has re-rendered.
      const r = (rows || []).find(x => Number(x.blockedUserId) === key);
      const who = shownName(r?.blockedName || r?.displayName, null);
      const { unblockUser } = await import('./api.js');
      const res = await unblockUser(userId);
      if (res && (res.error || res.code)) {
        toast(failedWrite(`unblock ${who ? '@' + who : 'this user'}`, res), 'err');
        return;
      }
      // Its place in the list as drawn now, as on the Following list.
      const at = Array.from(blockListRef.current?.querySelectorAll('[data-unblock]') || [])
        .findIndex(b => b.getAttribute('data-unblock') === String(key));
      if (at >= 0 && blockListRef.current?.contains(document.activeElement)) refocusUnblockRef.current = at;
      // The last unblock removes the whole row; focus what follows it.
      focusPastOnUnmount(blockListRef.current?.closest('.profile-row'));
      setRows(rs => (rs || []).filter(r => Number(r.blockedUserId) !== key));
      toast(`${who ? '@' + who : 'Seller'} unblocked. Their listings return to your grid.`, 'ok');
    } finally { unblockBusyRef.current.delete(key); }
  };
  const doUnblockAll = async () => {
    if (rows.length === 0) return;
    if (bulkInFlight.has('unblock')) return;
    if (!await askConfirm({
      title: `Unblock all ${rows.length} user${rows.length === 1 ? '' : 's'}?`, body: "Their listings will return to your grid and they'll be able to send you offers again.",
      confirmLabel: 'Unblock all', cancelLabel: 'Keep blocked', danger: true
    })) return;
    if (bulkInFlight.has('unblock')) return;
    bulkInFlight.add('unblock');
    let res;
    try {
      const { unblockAllUsers } = await import('./api.js');
      res = await unblockAllUsers();
    } finally { bulkInFlight.delete('unblock'); }
    if (res && (res.error || res.code)) {
      toast(failedWrite('unblock everyone', res), 'err');
      return;
    }
    focusPastOnUnmount(blockListRef.current?.closest('.profile-row'));
    setRows([]);
    // removed: 0 (already cleared elsewhere) said "Cleared N blocks" for the
    // rows on screen; say so, as Unfollow all does.
    const n = typeof res?.removed === 'number' ? res.removed : rows.length;
    toast(n === 0 ? 'Nothing to unblock.' : `Cleared ${n} block${n === 1 ? '' : 's'}.`, 'ok');
  };
  // Same failure row as Following: hiding the list left no way to unblock.
  if (loadErr && !rows) return h('div', { className: 'profile-row', role: 'alert' },
    h('div', { className: 'profile-row-label' }, 'Blocked'),
    h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } },
      'Could not load the users you blocked. ',
      h('button', { ref: retryBtnRef, className: 'btn btn-ghost btn-sm', 
        onClick: (e) => { noteRetryHandoff(retryMarkRef); focusPastOnUnmount(e.currentTarget); setLoadErr(false); loadRows(); } }, 'Retry')));
  if (!rows || rows.length === 0) return null;
  return h('div', { className: 'profile-row' },
    h('div', { className: 'profile-row-label' },
      `Blocked ${rows.length}`,
      // "Unblock all" shortcut (batch 355) — parity with Following +
      // watchlist + saved-searches bulk-clear affordances.
      rows.length > 1 && h('button', {
        className: 'btn btn-danger btn-sm',
        style: { marginLeft: 8 },
        onClick: doUnblockAll,
        title: 'Remove every block in one click',
        'aria-label': 'Unblock all users'
      }, '✕ all')
    ),
    // A named list, as on the Following row.
    h('div', { ref: blockListRef, className: 'profile-row-value', role: 'list', 'aria-label': 'Blocked users', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 4, maxWidth: '100%' } },
      (showAll ? rows : rows.slice(0, 10)).map(r => {
       // A blank Steam name drew an empty link and "Unblock ㅤ"; use the id.
       const who = shownName(r.displayName, '') || ('User #' + r.blockedUserId);
       return h('div', {
        key: r.blockedUserId,
        role: 'listitem',
        style: { display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }
      },
        h('a', {
          href: '/stall/' + r.blockedUserId,
          onClick: (e) => noteStallBack(e, 'blockedBack', r.blockedUserId),
          style: { color: 'var(--text-secondary)', textDecoration: 'none', flex: 1 },
          title: "View their stall (you won't see their listings in the main grid)"
        }, who),
        h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: () => doUnblock(r.blockedUserId),
          'data-unblock': String(Number(r.blockedUserId)),
          title: 'Remove this block',
          'aria-label': `Unblock ${who}`
        }, 'Unblock')
      );
      }),
      // A button, like the Following row's: the "+N more" text could not
      // be opened, so blocks past the first ten could not be undone here.
      rows.length > 10 && h('span', { role: 'listitem', style: { display: 'flex' } }, h('button', {
        className: 'btn btn-ghost btn-sm',
        style: { color: 'var(--text-muted)' },
        'aria-expanded': showAll,
        'data-testid': 'blocked-more',
        onClick: () => {
          setShowAll(v => !v);
          try { window.history.replaceState({ ...(window.history.state || {}), blockedAll: !showAll }, ''); } catch (_) {}
        }
      }, showAll ? 'Show fewer' : `+ ${rows.length - 10} more`))
    )
  );
}

/** Recent sign-ins (batch 569) — collapsible list of the caller's last
 *  20 USER_SIGN_IN audit rows. Shows timestamp + IP + browser/OS so a
 *  user can spot unfamiliar sessions. Collapsed by default to keep
 *  the common-case profile view clean; opens on click. */
function SignInHistoryRow() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState(null);
  const loaded = useRef(false);
  const toggle = async () => {
    // Load on Show only, and clear a failed attempt's error while the
    // retry is in flight instead of showing it over the new request.
    const opening = !open;
    setOpen(opening);
    if (!opening || loaded.current) return;
    loaded.current = true;
    setRows(null);
    let data = null;
    try {
      const { fetchSignInHistory } = await import('./api.js');
      data = await fetchSignInHistory();
    } catch (_) {}
    // A failed load is not "nothing recorded": say so, and let the next
    // Show try again.
    if (Array.isArray(data)) setRows(data);
    else { loaded.current = false; setRows(false); }
  };
  // Compact user-agent summary — just the browser family, since the
  // full UA string is long and unreadable at a glance. Tooltip shows
  // the full string for anyone who wants the detail.
  const uaLabel = (ua) => {
    if (!ua) return 'Unknown device';
    const s = String(ua);
    if (/Edg\//.test(s))       return 'Edge';
    if (/Chrome\//.test(s))    return 'Chrome';
    if (/Firefox\//.test(s))   return 'Firefox';
    if (/Safari\//.test(s))    return 'Safari';
    return 'Browser';
  };
  return h('div', { className: 'profile-row' },
    h('div', { className: 'profile-row-label' }, 'Recent sign-ins'),
    h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 8, flex: 1 } },
      h('button', {
        className: 'btn btn-ghost btn-sm',
        'aria-expanded': open,
        onClick: toggle
      }, open ? 'Hide' : 'Show last 20 sign-ins'),
      open && (rows === null
        ? h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } }, 'Loading…')
        : rows === false
          ? h('div', { role: 'alert', style: { fontSize: 13, color: 'var(--red)' } }, "Couldn't load your sign-ins. Hide and show them again to retry.")
        : rows.length === 0
          ? h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } }, 'No sign-in history recorded yet.')
          : h('div', { role: 'list', 'aria-label': 'Recent sign-ins', style: { display: 'flex', flexDirection: 'column', gap: 4, width: '100%', maxHeight: 220, overflowY: 'auto' } },
              rows.map(r => h('div', {
                key: r.id, role: 'listitem',
                className: 'acct-tag'
              },
                h('span', { className: 'mono', style: { color: 'var(--text-secondary)', minWidth: 140 } },
                  r.createdAt ? new Date(r.createdAt).toLocaleString() : '—'),
                h('span', { className: 'mono', style: { color: 'var(--text-primary)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                  r.ipAddress || 'no-ip'),
                h('span', {
                  style: { fontSize: 12, color: 'var(--text-muted)', minWidth: 60, textAlign: 'right' },
                  title: r.userAgent || ''
                }, uaLabel(r.userAgent))
              ))
            )
      ),
      open && rows && rows.length > 0 && h('div', { style: { fontSize: 12, color: 'var(--text-muted)', marginTop: 4 } },
        'See a sign-in you don\'t recognise? Change your Steam password, then reset 2FA from the Two-Factor Auth row below.')
    )
  );
}

// Batch 715 — SecurityActivityRow wires the batch-714 endpoint into a
// collapsed row on the Personal tab. Shows the last 50 whitelisted
// audit events where the user is the subject (2FA resets, API key
// mints/revocations, admin force-actions, withdrawals, disputes).
// Collapsed by default same as SignInHistoryRow so the profile view
// stays clean for users who don't need to audit.
function SecurityActivityRow() {
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState(null);
  const loaded = useRef(false);
  const toggle = async () => {
    // Load on Show only, and clear a failed attempt's error while the
    // retry is in flight instead of showing it over the new request.
    const opening = !open;
    setOpen(opening);
    if (!opening || loaded.current) return;
    loaded.current = true;
    setRows(null);
    let data = null;
    try {
      const { fetchSecurityActivity } = await import('./api.js');
      data = await fetchSecurityActivity();
    } catch (_) {}
    // A failed load is not "nothing recorded": say so, and let the next
    // Show try again.
    if (Array.isArray(data)) setRows(data);
    else { loaded.current = false; setRows(false); }
  };
  // Event-type label + emoji lookup. Kept in sync with the server-
  // side WHITELIST in ProfileController.securityActivity.
  const EVENT_META = {
    TWOFA_RESET:             { label: '2FA reset',              icon: '—' },
    API_KEY_MINTED:          { label: 'API key minted',         icon: '—' },
    API_KEY_REVOKED:         { label: 'API key revoked',        icon: '—' },
    SESSION_LOGOUT_ALL:      { label: 'Signed out everywhere',  icon: '—' },
    USER_FORCE_LOGOUT:       { label: 'Staff force-logout',     icon: '—' },
    WITHDRAW_REQUESTED:      { label: 'Withdrawal requested',   icon: '↗' },
    WITHDRAW_APPROVED:       { label: 'Withdrawal approved',    icon: '✓' },
    WITHDRAW_REJECTED:       { label: 'Withdrawal rejected',    icon: '✗' },
    WITHDRAW_SELF_CANCELLED: { label: 'Withdrawal cancelled',   icon: '↩' },
    DEPOSIT_COMPLETE:        { label: 'Deposit completed',      icon: '↙' },
    CHARGEBACK_OPENED:       { label: 'Chargeback opened',      icon: '⚠' },
    DISPUTE_CLEARED:         { label: 'Dispute cleared',        icon: '✓' },
    USER_BANNED:             { label: 'Account suspended',      icon: '⛔' },
    USER_UNBANNED:           { label: 'Account reinstated',     icon: '✓' },
    ADMIN_GRANTED:           { label: 'Admin role granted',     icon: '—' },
    ADMIN_REVOKED:           { label: 'Admin role revoked',     icon: '—' },
    CSR_GRANTED:             { label: 'CSR role granted',       icon: '—' },
    CSR_REVOKED:             { label: 'CSR role revoked',       icon: '—' },
    REFUND_ISSUED:           { label: 'Refund issued',          icon: '↩' },
    // Also on the server whitelist; they showed as raw codes.
    TRADE_AUTO_RELEASED:       { label: 'Trade auto-released',       icon: '✓' },
    TRADE_PROTECTION_CLAIMED:  { label: 'Trade Protection paid out', icon: '↩' },
    TRADE_PROTECTION_REVERSED: { label: 'Trade Protection reversed', icon: '↺' }
  };
  return h('div', { className: 'profile-row' },
    h('div', { className: 'profile-row-label' }, 'Security activity'),
    h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 8, flex: 1 } },
      h('button', {
        className: 'btn btn-ghost btn-sm',
        'aria-expanded': open,
        onClick: toggle,
        title: 'Shows 2FA resets, API key mints / revocations, admin actions, withdrawals, and disputes on your account.'
      }, open ? 'Hide' : 'Show recent security events'),
      open && (rows === null
        ? h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } }, 'Loading…')
        : rows === false
          ? h('div', { role: 'alert', style: { fontSize: 13, color: 'var(--red)' } }, "Couldn't load your security events. Hide and show them again to retry.")
        : rows.length === 0
          ? h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } }, 'No security-relevant events on record yet.')
          : h('div', { role: 'list', 'aria-label': 'Security activity', style: { display: 'flex', flexDirection: 'column', gap: 4, width: '100%', maxHeight: 260, overflowY: 'auto' } },
              rows.map(r => {
                const meta = EVENT_META[r.eventType] || { label: r.eventType, icon: '•' };
                return h('div', {
                  key: r.id, role: 'listitem',
                  className: 'acct-note', style: { display: 'flex', alignItems: 'center', gap: 8 },
                  title: r.summary || ''
                },
                  h('span', { 'aria-hidden': 'true', style: { fontSize: 14, flexShrink: 0 } }, meta.icon),
                  h('div', { style: { flex: 1, minWidth: 0 } },
                    h('div', { style: { fontSize: 13, fontWeight: 650, color: 'var(--text-primary)' } },
                      meta.label,
                      r.actorIsStaff && h('span', {
                        className: 'acct-tag'
                      }, 'STAFF')
                    ),
                    r.summary && h('div', {
                      style: { fontSize: 12, color: 'var(--text-muted)', marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }
                    }, r.summary)
                  ),
                  // "3 months ago" alone could not be matched against a sign-in
                  // or the user's own memory of the event: give the exact time.
                  h('span', {
                    style: { fontSize: 12, color: 'var(--text-muted)', minWidth: 90, textAlign: 'right' },
                    title: r.createdAt ? new Date(r.createdAt).toLocaleString() : undefined
                  }, r.createdAt ? timeAgo(r.createdAt) : '—')
                );
              })
            )
      ),
      open && rows && rows.length > 0 && h('div', { style: { fontSize: 12, color: 'var(--text-muted)', marginTop: 4 } },
        'See an event you didn\'t trigger? Sign out everywhere below, then open a support ticket with details.')
    )
  );
}

function ProfilePersonalTab({ me, profile, syncing, onSync, transactions, refreshProfile, onMeChanged, privacy, onEmailPref }) {
  const [editingEmail, setEditingEmail] = useState(false);
  const [emailDraft, setEmailDraft]     = useState('');
  const [emailToken, setEmailToken]     = useState('');
  const [emailResult, setEmailResult]   = useState(null);
  // Live mirror of the global email-notifications switch so the gated
  // EmailBucketMutes panel shows/hides the instant the toggle flips,
  // not on the next profile refetch. Seeded from the loaded profile;
  // re-syncs whenever the profile prop changes (re-sync, refresh).
  const [emailsOn, setEmailsOn] = useState(
    profile?.user?.emailNotificationsEnabled !== false);
  useEffect(() => {
    setEmailsOn(profile?.user?.emailNotificationsEnabled !== false);
  }, [profile?.user?.emailNotificationsEnabled]);

  const [enrolling, setEnrolling]   = useState(false);
  const [twofaSecret, setTwofaSecret] = useState('');
  const [twofaUrl, setTwofaUrl]     = useState('');
  const [twofaCode, setTwofaCode]   = useState('');
  const [twofaErr, setTwofaErr]     = useState('');
  const [twofaBusy, setTwofaBusy]   = useState(false);
  // Batch 814 — inline drawers for Disable 2FA + Regenerate Backup Codes.
  // Previous implementation used window.prompt() which blocks the page,
  // can't be styled, doesn't let password managers autofill, and gives
  // no feedback during the round-trip. `disableDrawerOpen` /
  // `regenDrawerOpen` flip on the corresponding button click; each
  // drawer has its own { code, err, busy } state keyed locally. Both
  // auto-submit at 6 digits like the enroll input (batch 813).
  const [disableDrawerOpen, setDisableDrawerOpen] = useState(false);
  const [disableCode, setDisableCode]             = useState('');
  const [disableErr, setDisableErr]               = useState('');
  const [disableBusy, setDisableBusy]             = useState(false);
  const [regenDrawerOpen, setRegenDrawerOpen]     = useState(false);
  const [regenCode, setRegenCode]                 = useState('');
  const [regenErr, setRegenErr]                   = useState('');
  const [regenBusy, setRegenBusy]                 = useState(false);
  // Backup-code UX state. `backupCodes` holds the plaintext list to show
  // after enrollment / regeneration (null while hidden). `recoveryStatus`
  // tracks how many codes the user has remaining so we can nag them once
  // they're down to 3. Both are purely client-side — the server never
  // returns plaintext codes except in the response that mints them.
  const [backupCodes, setBackupCodes] = useState(null);
  const [recoveryStatus, setRecoveryStatus] = useState(null);
  // Closing a 2FA drawer (Cancel, Escape, success) or the backup-codes panel
  // unmounts the focused control; hand focus back to the button that opened it.
  const disable2faBtnRef = useRef(null);
  const regenBtnRef = useRef(null);
  const enable2faBtnRef = useRef(null);
  const twofaPanelsWereOpen = useRef({ disable: false, regen: false, codes: false, enroll: false });
  useEffect(() => {
    const was = twofaPanelsWereOpen.current;
    if (was.disable && !disableDrawerOpen) disable2faBtnRef.current?.focus();
    if ((was.regen && !regenDrawerOpen) || (was.codes && !backupCodes)) regenBtnRef.current?.focus();
    if (was.enroll && !enrolling) enable2faBtnRef.current?.focus();
    twofaPanelsWereOpen.current = { disable: disableDrawerOpen, regen: regenDrawerOpen, codes: !!backupCodes, enroll: enrolling };
  }, [disableDrawerOpen, regenDrawerOpen, backupCodes, enrolling]);
  const refreshRecoveryStatus = useCallback(async () => {
    try {
      const s = await fetch2faRecoveryStatus();
      if (s) setRecoveryStatus(s);
    } catch (_) {}
  }, []);
  useEffect(() => { if (profile?.twoFactorEnabled) refreshRecoveryStatus(); }, [profile?.twoFactorEnabled, refreshRecoveryStatus]);

  const hasEmail = !!profile?.user?.email;
  const emailVerified = profile?.user?.emailVerified;
  const has2fa = !!profile?.twoFactorEnabled;

  // ── Steam trade URL ───────────────────────────────────────────
  // Surfaces on every counterparty's trade row during the active escrow
  // window. Without this the buyer↔seller pairing has no Steam offer
  // channel (non-custodial model) and the trade stays stuck in
  // PENDING_SELLER_SEND forever.
  const [editingTradeUrl, setEditingTradeUrl] = useState(false);
  const [tradeUrlDraft, setTradeUrlDraft]     = useState('');
  const [tradeUrlErr, setTradeUrlErr]         = useState('');
  const [tradeUrlBusy, setTradeUrlBusy]       = useState(false);
  // Leaving an inline editor (Save, Cancel, Escape) unmounts the focused
  // input; hand focus back to the row's Edit button instead of the page.
  const tradeUrlEditRef = useRef(null);
  const emailEditRef = useRef(null);
  const editorsWereOpen = useRef({ trade: false, email: false });
  useEffect(() => {
    const was = editorsWereOpen.current;
    if (was.trade && !editingTradeUrl) tradeUrlEditRef.current?.focus();
    if (was.email && !editingEmail) emailEditRef.current?.focus();
    editorsWereOpen.current = { trade: editingTradeUrl, email: editingEmail };
  }, [editingTradeUrl, editingEmail]);
  // /profile?set=trade-url, from the Sell page: open the box he came for. The
  // row is two screens down on a phone.
  useEffect(() => {
    if (!profile || new URLSearchParams(window.location.search).get('set') !== 'trade-url') return;
    window.history.replaceState(window.history.state, '', window.location.pathname);
    if (hasTradeUrl) return;
    setEditingTradeUrl(true);
    requestAnimationFrame(() => document.getElementById('profile-trade-url-input')?.scrollIntoView({ block: 'center' }));
  }, [profile]);
  // Verify, Delete account and Cancel deletion request go away with the state
  // they change, which dropped keyboard focus to <body>: hand it to the email
  // row's Edit button, or to the deletion button that takes their place.
  const verifyFocusRef = useRef(false);
  const deletionFocusRef = useRef(false);
  const deletionBtnRef = useRef(null);
  const focusLost = () => { const a = document.activeElement; return !a || a === document.body || !a.isConnected; };
  useEffect(() => {
    if (!verifyFocusRef.current || !profile?.user?.emailVerified) return;
    verifyFocusRef.current = false;
    if (focusLost()) emailEditRef.current?.focus();
  }, [profile?.user?.emailVerified]);
  useEffect(() => {
    if (!deletionFocusRef.current) return;
    deletionFocusRef.current = false;
    if (focusLost()) deletionBtnRef.current?.focus();
  }, [profile?.user?.deletionRequestedAt]);
  const hasTradeUrl = !!profile?.user?.tradeUrl;
  const saveTradeUrl = async (raw) => {
    setTradeUrlBusy(true); setTradeUrlErr('');
    // Batch 747 — client-side pre-flight. Mirrors the server-side
    // regex in ProfileController.TRADE_URL_RE so users get immediate
    // "that doesn't look right" feedback instead of a network round-trip.
    // Empty string is the explicit "remove my trade URL" path and
    // skips validation. Trailing whitespace is stripped upstream.
    if (raw && raw.length > 0) {
      const re = /^https:\/\/steamcommunity\.com\/tradeoffer\/new\/\?partner=\d{1,10}&token=[A-Za-z0-9_-]{1,16}$/;
      if (!re.test(raw)) {
        setTradeUrlErr('That doesn\'t look like a Steam trade URL. It should look like https://steamcommunity.com/tradeoffer/new/?partner=…&token=…');
        setTradeUrlBusy(false);
        // Back to the box the error is about (Save had focus).
        document.getElementById('profile-trade-url-input')?.focus();
        return;
      }
    }
    try {
      const res = await setTradeUrl(raw);
      if (res.code || res.error) { setTradeUrlErr(res.message || res.error); return; }
      setEditingTradeUrl(false); setTradeUrlDraft('');
      // Show what was saved. The row reads `profile.user.tradeUrl`, which is
      // a prop: without a re-read it went on showing "(not set)" and "Add"
      // after a successful save, and every trade-URL gate elsewhere (which
      // reads the app-level `me`) stayed shut until a full reload.
      try { refreshProfile && await refreshProfile(); } catch (_) { /* the save itself succeeded */ }
      try { onMeChanged && onMeChanged(); } catch (_) { /* same */ }
      // Remove and Copy go away with the URL; keep focus on the row's Add button.
      if (!raw) tradeUrlEditRef.current?.focus();
      // Pre-fix: success was visually terminal via exit-edit-mode but
      // gave no toast — and the empty-string path SILENTLY removed the
      // user's trade URL, which gates checkout/cart/buy-now. A removal
      // with no toast is the most disorienting failure mode here, so
      // we surface a distinct toast for each branch. ProfilePersonalTab
      // receives `profile` as a prop so we can't mutate it in place;
      // the parent refetches on the next tab switch.
      toast(raw && raw.length > 0
        ? 'Steam trade URL saved — sellers can now send your items.'
        : 'Steam trade URL removed — checkout will be blocked until you set a new one.',
        'ok');
    } finally { setTradeUrlBusy(false); }
  };

  // Save in the editor with an empty box went down the Remove path: no
  // confirm, and a "removed" toast even when no URL had been set.
  const saveTradeUrlDraft = () => {
    const raw = tradeUrlDraft.trim();
    if (raw) { saveTradeUrl(raw); return; }
    setTradeUrlErr('Paste your Steam trade URL, then press Save.');
    document.getElementById('profile-trade-url-input')?.focus();
  };

  // Cancel/Escape: the error was about the draft that is going away; left
  // up, it also marked the verification-code box invalid.
  const closeEmailEditor = () => { setEditingEmail(false); setEmailResult(r => (r && r.err ? null : r)); };
  // Latch: a double-click sent a second PUT that hit the resend cooldown
  // and replaced the success message with an error.
  const emailBusyRef = useRef(false);
  const saveEmail = async () => {
    if (emailBusyRef.current) return;
    emailBusyRef.current = true;
    try { await saveEmailInner(); } finally { emailBusyRef.current = false; }
  };
  const saveEmailInner = async () => {
    setEmailResult(null);
    // An address never holds zero-width, soft-hyphen or direction marks; one
    // pasted along with it passed the check below, and the server answered
    // "Please enter a valid email address" for what looked like a good one.
    const trimmed = emailDraft.replace(/[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '').trim();
    // An empty box used to return silently, so Save read as a dead button.
    if (!trimmed) {
      setEmailResult({ err: 'Enter your email address, then press Save.' });
      document.getElementById('profile-email-input')?.focus();
      return;
    }
    // Batch 748 — pre-flight email format check. The server still
    // runs its own validation (Jakarta @Email on the DTO), so this
    // is belt-and-braces UX polish that saves a round-trip when the
    // user obviously typo'd.
    const re = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
    if (!re.test(trimmed)) {
      setEmailResult({ err: 'That doesn\'t look like a valid email address (name@domain.tld).' });
      document.getElementById('profile-email-input')?.focus();
      return;
    }
    // No client-side skip for the verified address already on file: the
    // server answers that as a no-op ({verified: true}), except when our
    // mail to it bounced or was marked as spam, where re-saving it is how
    // the user gets a fresh link (the bell tells them to do exactly that).
    const res = await setEmail(trimmed);
    // Back to the box the error is about, as the checks above do; a clicked
    // Save kept focus, so fixing the address meant tabbing back first.
    if (res.code || res.error) { setEmailResult({ err: res.message || res.error }); document.getElementById('profile-email-input')?.focus(); return; }
    setEmailResult({ ok: true, token: res.token, verified: res.verified === true, sentTo: res.verified ? null : res.email });
    setEditingEmail(false);
    // Same stale-prop trap as the trade URL above: re-read so the row shows
    // the address just saved instead of "(not set)".
    try { refreshProfile && await refreshProfile(); } catch (_) { /* the save itself succeeded */ }
    try { onMeChanged && onMeChanged(); } catch (_) { /* same */ }
  };
  // Double-click latch: the second POST of a used code overwrote
  // "Email verified" with an invalid-code error.
  const confirmBusyRef = useRef(false);
  const resendBusyRef = useRef(false);
  const confirmEmail = async (tokenArg) => {
    if (confirmBusyRef.current) return;
    confirmBusyRef.current = true;
    try { await confirmEmailOnce(tokenArg); } finally { confirmBusyRef.current = false; }
  };
  const confirmEmailOnce = async (tokenArg) => {
    // Batch 893 — accept an optional token arg so the auto-submit on
    // `/profile?verify=<token>` deep-link can bypass the state race
    // (setEmailToken + confirmEmail in the same tick would otherwise
    // see stale empty state). Explicit button click still uses the
    // input value.
    // A code copied out of an email can carry zero-width or direction marks;
    // the server compares it exactly and answered "does not match".
    const raw = (tokenArg != null ? tokenArg : emailToken).replace(/[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g, '').trim();
    // An empty box used to return silently, so Verify read as a dead button.
    if (!raw) {
      setEmailResult({ err: 'Paste the code from your verification email into the box, then press Verify.' });
      document.getElementById('profile-email-code-input')?.focus();
      return;
    }
    const res = await verifyEmail(raw);
    // Same as the empty-box case: focus the code the error is about.
    if (res.code || res.error) { setEmailResult({ err: res.message || res.error }); document.getElementById('profile-email-code-input')?.focus(); return; }
    setEmailResult({ ok: true, verified: true });
    setEmailToken('');
    verifyFocusRef.current = true;
    try { refreshProfile && await refreshProfile(); } catch (_) { /* verified either way */ }
    try { onMeChanged && onMeChanged(); } catch (_) { /* same */ }
  };

  const startEnroll = async () => {
    setTwofaErr('');
    setTwofaBusy(true);
    try {
      const res = await enroll2fa();
      if (res.code || res.error) { setTwofaErr(res.message || res.error); return; }
      setTwofaSecret(res.secret);
      setTwofaUrl(res.otpauthUrl);
      setEnrolling(true);
    } finally { setTwofaBusy(false); }
  };
  // Batch 813 — accept an optional code arg so the auto-submit path
  // (fires from onChange closure) can pass the just-typed value
  // directly without racing state updates. Falls back to twofaCode
  // state for the explicit "Confirm & Enable" button.
  const finishEnroll = async (codeArg) => {
    setTwofaErr('');
    const code = typeof codeArg === 'string' ? codeArg : twofaCode;
    if (!/^\d{6}$/.test(code)) { setTwofaErr('Enter the 6-digit code'); return; }
    setTwofaBusy(true);
    try {
      const res = await confirm2fa(code);
      if (res.code || res.error) { setTwofaErr(res.message || res.error); return; }
      setEnrolling(false); setTwofaCode(''); setTwofaSecret(''); setTwofaUrl('');
      // Show the 10 backup codes inline — last chance for the user to
      // copy / download / print them. The server never exposes the
      // plaintext again; only the hash list stays on the user row.
      if (Array.isArray(res.recoveryCodes) && res.recoveryCodes.length) {
        setBackupCodes(res.recoveryCodes);
      }
      // Re-read the profile so has2fa flips on: the backup-codes panel
      // only renders in the enabled branch, and the row would otherwise
      // still say Disabled with the one-time codes never shown.
      try { refreshProfile && await refreshProfile(); } catch (_) { /* enabled either way */ }
      refreshRecoveryStatus();
      toast('Two-factor authentication enabled — save your backup codes below.', 'ok');
    } finally { setTwofaBusy(false); }
  };
  // Batch 814 — inline drawer submit. Accepts either the 6-digit TOTP
  // code OR a backup/recovery code. Server validates both shapes.
  const submitDisable = async (codeArg) => {
    const code = typeof codeArg === 'string' ? codeArg : disableCode;
    setDisableErr('');
    if (!code || code.trim().length < 6) {
      setDisableErr('Enter a 6-digit code or a backup code');
      return;
    }
    setDisableBusy(true);
    try {
      const res = await disable2fa(code.trim());
      if (res.code || res.error) {
        setDisableErr(res.message || res.error || 'Could not disable 2FA');
        return;
      }
      setBackupCodes(null);
      setRecoveryStatus(null);
      setDisableDrawerOpen(false);
      setDisableCode('');
      // The server signs out every session on disable, this one included,
      // so a profile re-read 401s and the row kept saying Enabled. Say so
      // and land on the marketplace, as Sign out everywhere does.
      toast('Two-factor authentication disabled. You were signed out on every device; sign in again to continue.', 'ok');
      // What this browser keeps goes too, as with Sign out everywhere.
      window.dispatchEvent(new CustomEvent('sb:forget-account'));
      setTimeout(() => { location.href = '/'; }, 2500);
    } finally { setDisableBusy(false); }
  };
  const disableTwofa = () => {
    setDisableCode('');
    setDisableErr('');
    setDisableDrawerOpen(true);
  };
  const submitRegen = async (codeArg) => {
    const code = typeof codeArg === 'string' ? codeArg : regenCode;
    setRegenErr('');
    if (!/^\d{6}$/.test(code)) {
      setRegenErr('Enter the 6-digit code from your authenticator');
      return;
    }
    setRegenBusy(true);
    try {
      const res = await regenerate2faBackupCodes(code);
      if (res.code || res.error) {
        setRegenErr(res.message || res.error || 'Could not regenerate codes');
        return;
      }
      if (Array.isArray(res.recoveryCodes) && res.recoveryCodes.length) {
        setBackupCodes(res.recoveryCodes);
      }
      refreshRecoveryStatus();
      setRegenDrawerOpen(false);
      setRegenCode('');
      toast('Fresh backup codes minted — old codes are no longer valid.', 'ok');
    } finally { setRegenBusy(false); }
  };
  const regenerateBackupCodes = () => {
    setRegenCode('');
    setRegenErr('');
    setRegenDrawerOpen(true);
  };
  const downloadBackupCodes = () => {
    if (!backupCodes || backupCodes.length === 0) return;
    const when = localYmd(new Date());
    const body = [
      `# ${BRAND.name} — 2FA backup / recovery codes`,
      '# Generated ' + new Date().toLocaleString(),
      '# Each code works exactly once. Store these somewhere safe',
      '# (password manager, printed + filed, etc).',
      '',
      ...backupCodes
    ].join('\r\n');
    const blob = new Blob([body], { type: 'text/plain;charset=utf-8' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `skinbox-2fa-backup-codes-${when}.txt`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // Setup checklist (batch 419). Shows the viewer how many of the four
  // trade-readiness steps they've completed + what's missing. Silent at
  // 4/4 to stay out of the way of users who are already set up. The
  // checks read from the same `profile.user.*` fields the individual
  // rows below use, so there's no redundant state.
  const setupSteps = [
    { id: 'email',    done: !!hasEmail,       label: 'Add an email address' },
    { id: 'verified', done: !!emailVerified,  label: 'Verify your email' },
    { id: 'trade',    done: !!hasTradeUrl,    label: 'Set your Steam trade URL' },
    { id: 'twofa',    done: !!has2fa,         label: 'Enable 2FA (recommended)' }
  ];
  const setupDone    = setupSteps.filter(s => s.done).length;
  const setupMissing = setupSteps.filter(s => !s.done);
  const setupKey = 'sb_setup_done_' + me.id;
  let setupSeenDone = false;
  try {
    if (profile) { if (setupDone === 4) localStorage.setItem(setupKey, '1'); else localStorage.removeItem(setupKey); }
    else setupSeenDone = localStorage.getItem(setupKey) === '1';
  } catch (_) {}
  return h('div', { className: 'profile-panel' },
    // Use a real class (not an inline rgba background) so this callout does
    // NOT match the leftover `.profile-panel > div[style*="rgba(250,204,21,0.08)"]`
    // frosted-glass override (design.css ~24866) that forced it into an
    // unbalanced flex `space-between` pill — centered heading + checklist
    // stranded on the far right, plus a muddy orange blur (design review).
    // The class styling (.profile-setup-banner) keeps it a clean left-aligned
    // stacked callout.
    // Only once /profile/me answers: before that every step read as To do.
    // Its room is kept meanwhile, or the rows below dropped 220px when it came
    // (not for an account this browser has already seen at 4/4).
    !profile && !setupSeenDone && h('div', { className: 'profile-setup-banner', 'aria-hidden': 'true', style: { visibility: 'hidden' } },
      h('div', { style: { fontWeight: 650, marginBottom: 6 } }, '\u00a0'),
      h('ul', { className: 'profile-setup-steps' }, setupSteps.map(s => h('li', { key: s.id }, h('span'), s.label)))
    ),
    profile && setupDone < 4 && h('div', {
      className: 'profile-setup-banner' +
        (setupMissing.some(s => s.id === 'trade' || s.id === 'verified') ? ' warn' : '')
    },
      h('div', { role: 'heading', 'aria-level': 2, style: { fontWeight: 650, marginBottom: 6 } },
        'Account setup · ',
        h('strong', { style: { color: 'var(--ink)' } }, `${setupDone}/4`),
        ' steps complete'),
      h('ul', { className: 'profile-setup-steps' },
        setupSteps.map(s => h('li', {
          key: s.id, className: s.done ? 'done' : undefined
        },
          // The glyph and strike-through were the only sign of a step's state.
          h('span', { 'aria-hidden': 'true' }, s.done ? '✓' : ''),
          h('span', { className: 'visually-hidden' }, s.done ? 'Done: ' : 'To do: '),
          s.label))
      )
    ),
    h('h2', { className: 'settings-section-heading' }, 'Account'),
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Display Name'),
      h('div', { className: 'profile-row-value' }, shownName(me.displayName, '—'))
    ),
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Steam ID 64'),
      h('div', { className: 'profile-row-value mono', style: { display: 'flex', alignItems: 'center', gap: 8 } },
        h('span', null, me.steamId64),
        h('button', {
          className: 'btn btn-ghost btn-sm',
          title: 'Copy Steam ID to clipboard',
          'aria-label': 'Copy Steam ID',
          onClick: async (e) => {
            // React nulls currentTarget once the handler yields, so read
            // it before the await or the flash throws into the prompt.
            const btn = e.currentTarget;
            try {
              if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(me.steamId64);
                if (btn.dataset.flashing) return;
                btn.dataset.flashing = '1';
                const prev = [...btn.childNodes];
                btn.textContent = '✓';
                btn.style.color = 'var(--green)';
                setTimeout(() => { btn.replaceChildren(...prev); btn.style.color = ''; delete btn.dataset.flashing; }, 1200);
                toast('Steam ID copied.', 'ok');
              } else {
                askCopy('Copy your Steam ID', me.steamId64);
              }
            } catch (_) { askCopy('Copy your Steam ID', me.steamId64); }
          }
        }, h(MaterialIcon, { name: 'content_copy', size: 16 })),
        // Steam profile deep-link (batch 404). Saves the user from
        // hand-composing the URL or navigating via Steam's search to
        // find their own profile page — useful when they need to share
        // the link externally or verify what their public profile
        // actually shows.
        h('a', {
          href: 'https://steamcommunity.com/profiles/' + me.steamId64,
          target: '_blank',
          rel: 'noopener noreferrer',
          className: 'btn btn-ghost btn-sm',
          title: 'Open your Steam profile in a new tab'
        }, h('span', { 'aria-hidden': 'true' }, '↗ '), 'Steam')
      )
    ),

    // Public stall URL — one-click copy for sharing their own stall on
    // Discord / Steam groups / social. Uses the same canonical /stall/:id
    // the nav stall link points at.
    me?.id && h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'My public stall'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 6 } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('a', {
            className: 'mono profile-link',
            href: `/stall/${me.id}`,
            target: '_blank',
            rel: 'noopener noreferrer',
            style: { fontSize: 13, color: 'var(--blue-t)', wordBreak: 'break-all' }
          }, `${window.location.origin}/stall/${me.id}`),
          h('button', {
            className: 'btn btn-ghost btn-sm',
            // Three buttons on this tab read just "Copy"; say what each copies.
            'aria-label': 'Copy public stall link',
            onClick: async () => {
              const url = `${window.location.origin}/stall/${me.id}`;
              try {
                if (navigator.clipboard?.writeText) {
                  await navigator.clipboard.writeText(url);
                  toast('Stall link copied.', 'ok');
                } else {
                  askCopy('Copy this link', url);
                }
              } catch (_) { askCopy('Copy this link', url); }
            }
          }, h(MaterialIcon, { name: 'content_copy', size: 16 }), 'Copy')
        )
      )
    ),
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Account Created'),
      h('div', { className: 'profile-row-value' },
        profile?.user?.createdAt ? new Date(profile.user.createdAt).toLocaleDateString() : '—',
        profile?.user?.createdAt && (() => {
          const ageMs = Date.now() - profile.user.createdAt;
          const days = Math.floor(ageMs / 86400_000);
          let label;
          if (days < 1)         label = 'today';
          else if (days < 30)   label = `${days} day${days === 1 ? '' : 's'}`;
          else if (days < 365)  label = `${Math.floor(days / 30)} month${Math.floor(days / 30) === 1 ? '' : 's'}`;
          else                  label = `${Math.floor(days / 365)} year${Math.floor(days / 365) === 1 ? '' : 's'}`;
          return h('span', {
            style: { marginLeft: 8, fontSize: 12, fontWeight: 650, padding: '2px 8px', borderRadius: 'var(--r-sm)', background: days >= 90 ? 'var(--up-soft)' : 'var(--bg-2)', color: days >= 90 ? 'var(--up)' : 'var(--blue-t)' },
            title: days >= 90 ? 'Established account — 3+ months old' : 'Newer account'
          }, days >= 90 ? '✓ ' + label : label);
        })()
      )
    ),

    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Steam Inventory Size'),
      // Null until the first Steam sync: a new seller with skins read "0 items"
      // next to "Never" and took his inventory for empty or private.
      h('div', { className: 'profile-row-value mono' }, profile?.user?.steamInventorySize == null ? '—'
        : profile.user.steamInventorySize + (profile.user.steamInventorySize === 1 ? ' item' : ' items'))
    ),
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Last Steam Sync'),
      h('div', { className: 'profile-row-value' },
        // "Never" while /profile/me loads read as a fact about the account.
        profile?.user?.lastSyncedAt ? timeAgo(profile.user.lastSyncedAt) : (profile === undefined ? '…' : 'Never'),
        h('button', { className: 'btn btn-ghost btn-sm', style: { marginLeft: 12 }, 'aria-disabled': syncing || undefined, onClick: onSync },
          syncing ? 'Syncing…' : 'Sync Now')
      )
    ),
    h('h2', { className: 'settings-section-heading' }, 'Trading and privacy'),

    // ── Steam trade URL ──────────────────────────────────────────
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Steam trade URL'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 8 } },
        !editingTradeUrl && h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          hasTradeUrl
            ? h('a', {
                className: 'mono',
                href: profile.user.tradeUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                style: { fontSize: 13, color: 'var(--blue-t)', wordBreak: 'break-all' }
              }, profile.user.tradeUrl)
            : h('span', { className: 'mono', style: { color: 'var(--text-muted)' } }, profile === undefined ? '…' : '(not set)'),
          h('button', {
            className: 'btn btn-ghost btn-sm',
            ref: tradeUrlEditRef,
            onClick: () => { setTradeUrlDraft(profile?.user?.tradeUrl || ''); setEditingTradeUrl(true); setTradeUrlErr(''); },
            'aria-label': hasTradeUrl ? 'Edit Steam trade URL' : 'Add Steam trade URL'
          }, hasTradeUrl ? 'Edit' : 'Add'),
          hasTradeUrl && h('button', {
            className: 'btn btn-ghost btn-sm',
            title: 'Copy your trade URL to the clipboard',
            'aria-label': 'Copy Steam trade URL',
            onClick: async () => {
              const url = profile?.user?.tradeUrl || '';
              if (!url) return;
              try {
                if (navigator.clipboard?.writeText) {
                  await navigator.clipboard.writeText(url);
                  toast('Trade URL copied.', 'ok');
                } else {
                  askCopy('Copy this trade URL', url);
                }
              } catch (_) { askCopy('Copy this trade URL', url); }
            }
          }, h(MaterialIcon, { name: 'content_copy', size: 15 }), 'Copy'),
          hasTradeUrl && h('button', {
            className: 'btn btn-danger btn-sm',
            // Confirm — removing the trade URL blocks checkout and trades
            // until a new one is set, so a single misclick shouldn't do it.
            onClick: async () => {
              if (await askConfirm({
                title: 'Remove your Steam trade URL?', body: 'Checkout and trades will be blocked until you add a new one.',
                confirmLabel: 'Remove trade URL', cancelLabel: 'Keep trade URL', danger: true
              })) {
                saveTradeUrl('');
              }
            }
          }, 'Remove')
        ),
        // Escape from Save or Cancel closes the editor too; the box handles its own.
        editingTradeUrl && h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', flexWrap: 'wrap' },
          onKeyDown: e => { if (e.key === 'Escape' && !e.defaultPrevented && !tradeUrlBusy) { e.preventDefault(); setEditingTradeUrl(false); setTradeUrlErr(''); } } },
          h('input', {
            type: 'url',
            id: 'profile-trade-url-input',
            className: 'wallet-amount-input',
            'aria-label': 'Steam trade URL',
            'aria-invalid': tradeUrlErr ? 'true' : undefined,
            // The help line below says where to find the URL; tie it to the box as well as any error.
            'aria-describedby': tradeUrlErr ? 'profile-trade-url-error profile-trade-url-help' : 'profile-trade-url-help',
            autoFocus: true,
            placeholder: 'https://steamcommunity.com/tradeoffer/new/?partner=…&token=…',
            value: tradeUrlDraft,
            style: { flex: 1, minWidth: 240 },
            onChange: e => setTradeUrlDraft(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter' && !tradeUrlBusy) { e.preventDefault(); saveTradeUrlDraft(); }
              else if (e.key === 'Escape' && !tradeUrlBusy) { e.preventDefault(); setEditingTradeUrl(false); setTradeUrlErr(''); }
            }
          }),
          h('button', { className: 'btn btn-accent', 'aria-disabled': tradeUrlBusy || undefined, onClick: () => { if (!tradeUrlBusy) saveTradeUrlDraft(); } }, tradeUrlBusy ? 'Saving…' : 'Save'),
          h('button', { className: 'btn btn-ghost', disabled: tradeUrlBusy, onClick: () => { setEditingTradeUrl(false); setTradeUrlErr(''); } }, 'Cancel')
        ),
        h('div', { id: 'profile-trade-url-help', style: { fontSize: 13, color: 'var(--text-muted)' } },
          'Required for escrowed trades. Get it at ',
          h('a', {
            href: 'https://steamcommunity.com/my/tradeoffers/privacy',
            target: '_blank', rel: 'noopener noreferrer',
            style: { color: 'var(--blue-t)' }
          }, 'Steam → Trade offers → Who can send me offers'),
          '.'
        ),
        tradeUrlErr && h('div', { className: 'wallet-error', role: 'alert', id: 'profile-trade-url-error' }, tradeUrlErr)
      )
    ),

    // Anonymous shop — seller setting. Public listing surfaces show the
    // seller's listings under "Anonymous seller" with no avatar or stall
    // link; trades and staff views keep the real name.
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Anonymous shop'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 6 } },
        h(AnonymousShopToggle, { initial: profile?.user?.anonymousShop === true, onSaved: refreshProfile, describedBy: 'profile-anon-shop-hint' }),
        h('div', { id: 'profile-anon-shop-hint', style: { fontSize: 13, color: 'var(--text-muted)' } },
          'Your listings show as “Anonymous seller” on the market and item pages, with no avatar or stall link, and your stall stops listing them. Buyers you trade with, and SkinBox staff, still see your name on the trade.')
      )
    ),

    // Sellers I follow — inline list with unfollow buttons. Only shown
    // when the user follows at least one. Pulls from /api/follows on
    // mount via the FollowingList helper below.
    me?.id && h(FollowingListRow, null),

    // Users I've blocked — same compact list pattern. Only shown when
    // the user has actually blocked someone so the common case doesn't
    // see an empty "Blocked 0" row (batch 344).
    me?.id && h(BlockedListRow, null),
    h('h2', { className: 'settings-section-heading' }, 'Security'),

    // ── Email ────────────────────────────────────────────────────
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Email'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 8 } },
        // Wraps like the trade URL row: a long address pushed the badge and
        // Edit past a phone's edge, where they could not be reached.
        !editingEmail && h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
          h('span', { className: 'mono', style: { wordBreak: 'break-all' } }, profile?.user?.email || (profile === undefined ? '…' : '(not set)')),
          hasEmail && h('span', {
            style: { fontSize: 12, fontWeight: 650, padding: '2px 8px', borderRadius: 'var(--r-sm)', background: emailVerified ? 'var(--green-dim)' : 'var(--warn-soft)', color: emailVerified ? 'var(--green)' : 'var(--warn)' }
          }, emailVerified ? 'Verified' : 'Unverified'),
          h('button', {
            className: 'btn btn-ghost btn-sm',
            ref: emailEditRef,
            // A verify-code error is about the box this editor replaces; drop it.
            onClick: () => { setEditingEmail(true); setEmailDraft(profile?.user?.email || ''); setEmailResult(r => (r && r.err ? null : r)); },
            'aria-label': 'Edit email address'
          }, 'Edit')
        ),
        // Escape from Save or ✕ closes the editor too; the box handles its own.
        editingEmail && h('div', { style: { display: 'flex', gap: 6, width: '100%' },
          onKeyDown: e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (!emailBusyRef.current) closeEmailEditor(); } } },
          h('input', {
            className: 'price-input', style: { flex: 1 },
            type: 'email', placeholder: 'you@example.com',
            // Batch 771 — standard autofill hints so browsers +
            // password managers can surface the user's email address.
            autoComplete: 'email',
            autoCapitalize: 'off',
            spellCheck: false,
            'aria-label': 'Email address',
            id: 'profile-email-input',
            'aria-invalid': emailResult?.err ? 'true' : undefined,
            'aria-describedby': emailResult?.err ? 'profile-email-error' : undefined,
            // The server rejects addresses over 254 characters (EMAIL_TOO_LONG).
            maxLength: 254,
            autoFocus: true,
            // The error was about the address before this edit.
            value: emailDraft, onChange: e => { setEmailDraft(e.target.value); setEmailResult(r => (r && r.err ? null : r)); },
            onKeyDown: e => {
              if (e.key === 'Enter') { e.preventDefault(); saveEmail(); }
              // A save in flight keeps the box: closing it lost the draft the error is about.
              else if (e.key === 'Escape') { e.preventDefault(); if (!emailBusyRef.current) closeEmailEditor(); }
            }
          }),
          h('button', { className: 'buy-btn', onClick: saveEmail }, 'Save'),
          h('button', { className: 'btn btn-ghost btn-sm', onClick: () => { if (!emailBusyRef.current) closeEmailEditor(); }, 'aria-label': 'Cancel email edit' }, '✕')
        ),
        // Mail was sent (no token comes back when real mail is on): say so,
        // otherwise Save and Resend look like they did nothing.
        // role=status: Save closes the editor, so this line is the only word it worked.
        // A resend mints a new code and the earlier email's stops working: say so.
        emailResult?.ok && !emailResult.token && !emailResult.verified && h('div', { role: 'status', style: { fontSize: 13, color: 'var(--green)' } },
          emailResult.resent
            ? `New verification email sent${emailResult.sentTo ? ` to ${emailResult.sentTo}` : ''}. Use the link or code in it: the ones in earlier emails no longer work.`
            : `Verification email sent${emailResult.sentTo ? ` to ${emailResult.sentTo}` : ''}. Check your inbox.`),
        // The email tells the user to paste its code here, so the box shows
        // whenever the address is unverified, not only in dev mode.
        (emailResult?.token || (hasEmail && !emailVerified && !editingEmail)) && h('div', { className: 'acct-note', style: { width: '100%' } },
          emailResult?.token && h('div', { style: { fontSize: 13, color: 'var(--text-muted)', marginBottom: 6 } },
            'Test mode: no email was sent. Use this code instead.'),
          emailResult?.token && h('div', { className: 'mono', style: { fontSize: 13, color: 'var(--ink)', marginBottom: 6 } }, emailResult.token),
          h('div', { style: { display: 'flex', gap: 6 } },
            h('input', { className: 'price-input', style: { flex: 1 }, placeholder: 'Paste the code', 'aria-label': 'Email verification code',
              // Tied to the error below, like the other boxes on this tab.
              id: 'profile-email-code-input',
              // A Resend failure (the 60s cooldown) is not about the code: the box stays unmarked.
              'aria-invalid': emailResult?.err && !editingEmail && !emailResult.resend ? 'true' : undefined,
              'aria-describedby': emailResult?.err && !editingEmail && !emailResult.resend ? 'profile-email-error' : undefined,
              // The code is lower-case hex and checked exactly: no phone auto-capital or autocorrect.
              autoComplete: 'one-time-code', autoCapitalize: 'off', autoCorrect: 'off', spellCheck: false,
              // Same for the code: the error was about the one before this edit.
              value: emailToken, onChange: e => { setEmailToken(e.target.value); setEmailResult(r => (r && r.err ? null : r)); },
              onKeyDown: e => { if (e.key === 'Enter') { e.preventDefault(); confirmEmail(); } } }),
            h('button', { className: 'buy-btn', onClick: () => confirmEmail() }, 'Verify')
          )
        ),
        emailResult?.verified && h('div', { role: 'status', style: { fontSize: 13, color: 'var(--green)' } }, 'Email verified'),
        emailResult?.err && h('div', { className: 'wallet-error', role: 'alert', id: 'profile-email-error' }, emailResult.err),
        // Resend verification link — only meaningful when email is set but
        // not yet verified. Regenerates the token and re-delivers via
        // EmailService (or logs it in dev mode).
        hasEmail && !emailVerified && !editingEmail && h('button', {
          className: 'btn btn-ghost btn-sm',
          style: { marginTop: 6 },
          onClick: async () => {
            // Double-click latch: each resend mints a new code, so a second
            // click sent a second email and killed the first one's code.
            if (resendBusyRef.current) return;
            resendBusyRef.current = true;
            try {
              const res = await resendEmailVerification();
              if (res && (res.error || res.code)) { setEmailResult({ err: res.message || res.error, resend: true }); return; }
              // Verified meanwhile (the link opened in another tab): nothing was
              // sent, so say it is verified and re-read the row, not "email sent".
              if (res && res.verified === true) {
                setEmailResult({ ok: true, verified: true });
                verifyFocusRef.current = true;
                try { refreshProfile && await refreshProfile(); } catch (_) { /* verified either way */ }
                try { onMeChanged && onMeChanged(); } catch (_) { /* same */ }
                return;
              }
              setEmailResult({ ok: true, resent: true, token: res && res.token, sentTo: res && res.email });
            } finally { resendBusyRef.current = false; }
          }
        }, '↻ Resend verification email')
      )
    ),

    // ── 2FA ──────────────────────────────────────────────────────
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Two-Factor Auth'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 8 } },
        !enrolling && !has2fa && h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', { style: { fontSize: 13, color: 'var(--text-muted)' } }, profile === undefined ? '…' : 'Disabled'),
          // aria-disabled, not disabled: a refused start keeps focus here.
          h('button', { ref: enable2faBtnRef, className: 'btn btn-accent btn-sm', 'aria-disabled': twofaBusy || undefined, onClick: () => { if (!twofaBusy) startEnroll(); } }, 'Enable 2FA')
        ),
        // A failed enroll start set twofaErr, but it only rendered inside the
        // enrolling panel, so the click did nothing visible.
        !enrolling && !has2fa && twofaErr && h('div', { className: 'wallet-error', role: 'alert' }, twofaErr),
        !enrolling && has2fa && h('div', { style: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 10 } },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' } },
            h('span', { style: { fontSize: 13, color: 'var(--green)', fontWeight: 650 } }, 'Enabled'),
            // Recovery-code status chip. Critical when ≤3 remain — without
            // backup codes a user who loses their device is locked out of
            // withdrawals. Amber at 4-5, red at 0-3.
            recoveryStatus && h('span', {
              style: { fontSize: 13, fontWeight: 650, padding: '2px 8px', borderRadius: 'var(--r-sm)', background: recoveryStatus.remainingCodes <= 3
                  ? 'var(--down-soft)'
                  : (recoveryStatus.remainingCodes <= 5 ? 'var(--warn-soft)' : 'var(--bg-elevated)'), color: recoveryStatus.remainingCodes <= 3
                  ? 'var(--red)'
                  : (recoveryStatus.remainingCodes <= 5 ? 'var(--warn)' : 'var(--text-muted)'), border: '1px solid var(--border)' },
              title: 'Unused one-time backup codes. Regenerate before the count reaches zero.'
            },
              recoveryStatus.remainingCodes <= 3 ? '⚠ ' : '',
              recoveryStatus.remainingCodes, ' backup code', recoveryStatus.remainingCodes === 1 ? '' : 's', ' left'
            ),
            h('button', { ref: regenBtnRef, className: 'btn btn-ghost btn-sm', onClick: regenerateBackupCodes, title: 'Mint a fresh set of backup codes. The current set becomes invalid.' }, 'Regenerate codes'),
            h('button', { ref: disable2faBtnRef, className: 'btn btn-danger btn-sm', onClick: disableTwofa }, 'Disable')
          ),
          // Batch 814 — inline drawer: Disable 2FA. Replaces window.prompt()
          // so the TOTP input gets password-manager autofill, visible
          // error messaging, and a proper busy state. Accepts either a
          // 6-digit app code OR a backup/recovery code (server validates
          // both shapes). Auto-submits on 6-digit autofill match.
          disableDrawerOpen && h('div', {
            // Escape from Cancel or Disable 2FA closes the drawer too; the box handles its own.
            onKeyDown: (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (!disableBusy) { setDisableDrawerOpen(false); setDisableCode(''); setDisableErr(''); } } },
            className: 'acct-note bad', style: { width: '100%' }
          },
            h('div', { style: { fontSize: 13, fontWeight: 650, color: 'var(--red)', marginBottom: 4 } },
              'Disable two-factor authentication'),
            h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', marginBottom: 10 } },
              "Enter your current 6-digit code OR one of your backup / recovery codes. 2FA will be removed from this account immediately."),
            h('input', {
              className: 'wallet-amount-input',
              type: 'text',
              inputMode: 'text',
              autoComplete: 'one-time-code',
              autoCapitalize: 'off',
              spellCheck: false,
              maxLength: 32,
              'aria-label': '6-digit authenticator code or backup code',
              'aria-invalid': disableErr ? 'true' : undefined,
              'aria-describedby': disableErr ? 'profile-2fa-disable-error' : undefined,
              autoFocus: true,
              placeholder: '000000 or backup code',
              value: disableCode,
              onChange: (e) => {
                const v = e.target.value;
                setDisableCode(v);
                // Auto-submit if it looks like a pasted full TOTP code.
                if (/^\d{6}$/.test(v.trim()) && !disableBusy) submitDisable(v.trim());
              },
              onKeyDown: (e) => {
                if (e.key === 'Enter' && !disableBusy) submitDisable();
                // Esc backs out like the email and trade-URL boxes above.
                else if (e.key === 'Escape' && !disableBusy) { e.preventDefault(); setDisableDrawerOpen(false); setDisableCode(''); setDisableErr(''); }
              }
            }),
            disableErr && h('div', { className: 'wallet-error', role: 'alert', id: 'profile-2fa-disable-error', style: { marginTop: 6 } }, disableErr),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
              h('button', {
                className: 'btn btn-ghost btn-sm',
                disabled: disableBusy,
                onClick: () => { setDisableDrawerOpen(false); setDisableCode(''); setDisableErr(''); }
              }, 'Cancel'),
              h('button', {
                className: 'btn btn-danger btn-sm',
                // aria-disabled while busy: a refused code keeps focus here.
                disabled: !disableCode.trim(),
                'aria-disabled': disableBusy || undefined,
                onClick: () => { if (!disableBusy) submitDisable(); }
              }, disableBusy ? 'Disabling…' : 'Disable 2FA')
            )
          ),
          // Batch 814 — inline drawer: Regenerate backup codes. Same
          // pattern as the Disable drawer above, but accepts only a
          // TOTP code (the backup-code path would let an attacker with
          // one recovered code mint a fresh set, which is bad).
          regenDrawerOpen && h('div', {
            // Escape from Cancel or Mint new codes closes the drawer too; the box handles its own.
            onKeyDown: (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (!regenBusy) { setRegenDrawerOpen(false); setRegenCode(''); setRegenErr(''); } } },
            className: 'acct-note warn', style: { width: '100%' }
          },
            h('div', { style: { fontSize: 13, fontWeight: 650, color: 'var(--warn)', marginBottom: 4 } },
              'Regenerate backup codes'),
            h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', marginBottom: 10 } },
              "Enter your current 6-digit authenticator code. Your existing backup codes will be INVALIDATED and a new set issued — save the new set somewhere safe."),
            h('input', {
              className: 'wallet-amount-input',
              type: 'text',
              inputMode: 'numeric',
              autoComplete: 'one-time-code',
              autoCapitalize: 'off',
              spellCheck: false,
              maxLength: 6,
              'aria-label': '6-digit authenticator code',
              'aria-invalid': regenErr ? 'true' : undefined,
              'aria-describedby': regenErr ? 'profile-2fa-regen-error' : undefined,
              placeholder: '000000',
              autoFocus: true,
              value: regenCode,
              onChange: (e) => {
                const v = e.target.value.replace(/\D/g, '').slice(0, 6);
                setRegenCode(v);
                if (v.length === 6 && !regenBusy) submitRegen(v);
              },
              onKeyDown: (e) => {
                if (e.key === 'Enter' && !regenBusy) submitRegen();
                else if (e.key === 'Escape' && !regenBusy) { e.preventDefault(); setRegenDrawerOpen(false); setRegenCode(''); setRegenErr(''); }
              }
            }),
            regenErr && h('div', { className: 'wallet-error', role: 'alert', id: 'profile-2fa-regen-error', style: { marginTop: 6 } }, regenErr),
            h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
              h('button', {
                className: 'btn btn-ghost btn-sm',
                disabled: regenBusy,
                onClick: () => { setRegenDrawerOpen(false); setRegenCode(''); setRegenErr(''); }
              }, 'Cancel'),
              h('button', {
                className: 'btn btn-accent btn-sm',
                disabled: regenCode.length !== 6,
                'aria-disabled': regenBusy || undefined,
                onClick: () => { if (!regenBusy) submitRegen(); }
              }, regenBusy ? 'Regenerating…' : 'Mint new codes')
            )
          ),
          // Backup-codes panel. Shown exactly once, immediately after
          // enrollment OR regeneration. The plaintext codes can never be
          // retrieved again — the user must copy, download, or print them
          // before dismissing the panel.
          backupCodes && backupCodes.length > 0 && h('div', {
            className: 'acct-note warn', style: { width: '100%' }
          },
            h('div', { style: { fontSize: 13, fontWeight: 650, color: 'var(--warn)', marginBottom: 4 } },
              'Save your backup codes NOW'),
            h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', marginBottom: 10 } },
              'Each code works exactly once. Save them somewhere safe — a password manager, printed + filed, or in your device\'s secure notes. We will NOT show them again.'),
            h('div', {
              className: 'mono acct-note',
              style: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6, userSelect: 'all' }
            },
              backupCodes.map(c => h('span', { key: c, style: { color: 'var(--text-primary)' } }, c))
            ),
            h('div', { style: { display: 'flex', gap: 10, marginTop: 10, flexWrap: 'wrap' } },
              h('button', {
                className: 'btn btn-ghost btn-sm',
                'aria-label': 'Copy backup codes',
                onClick: async () => {
                  // Critical safety surface — a silent-failure here used
                  // to leave users without their 2FA recovery codes if
                  // clipboard was unavailable (insecure context, denied
                  // permission, focus loss). Now mirrors the API-key
                  // copy path: copy-box fallback both when the API is
                  // missing AND when the write throws, plus an error
                  // toast pointing at the Download button so users
                  // never lose their codes silently.
                  const text = backupCodes.join('\n');
                  try {
                    if (navigator.clipboard?.writeText) {
                      await navigator.clipboard.writeText(text);
                      toast('Backup codes copied to clipboard.', 'ok');
                    } else {
                      askCopy('Copy your backup codes', text);
                    }
                  } catch (_) {
                    askCopy('Copy your backup codes', text);
                  }
                }
              }, h(MaterialIcon, { name: 'content_copy', size: 16 }), 'Copy'),
              h('button', {
                className: 'btn btn-ghost btn-sm',
                onClick: downloadBackupCodes,
                title: 'Download as a .txt file'
              }, '⇣ Download'),
              h('button', {
                className: 'btn btn-accent btn-sm',
                onClick: () => setBackupCodes(null)
              }, 'I\'ve saved them')
            )
          )
        ),
        enrolling && h('div', { className: 'twofa-enroll' },
          h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', marginBottom: 12 } },
            'Scan this with Google Authenticator, Authy or 1Password. On the phone that has the app, tap “Add to authenticator app” instead, or type the secret key.'),
          // SECURITY: the otpauth URL holds the secret itself, so the QR code
          // is drawn here (qr.js). Never fetch it from an image service: that
          // hands the secret to someone else's logs.
          h('div', { className: 'twofa-setup' },
            h(TwofaQr, { url: twofaUrl }),
            h('div', { className: 'twofa-setup-manual' },
              h('div', null,
                h('div', { style: { fontSize: 12, fontWeight: 650, color: 'var(--text-muted)' } }, 'Secret key'),
                h('div', { className: 'mono', style: { fontSize: 14, color: 'var(--ink)', wordBreak: 'break-all', userSelect: 'all' } }, twofaSecret)
              ),
              h('a', {
                href: twofaUrl,
                className: 'btn btn-ghost btn-sm',
                style: { alignSelf: 'flex-start' }
              }, 'Add to authenticator app')
            )
          ),
          h('div', { className: 'wallet-input-label', style: { marginTop: 14 } }, '6-digit code from your app'),
          h('input', {
            className: 'wallet-amount-input',
            type: 'text',
            inputMode: 'numeric',
            // Batch 770 — `autocomplete="one-time-code"` lets iOS Safari
            // and Android Chrome surface TOTP codes from Messages /
            // password-manager suggest bars. `autocapitalize=off` +
            // `spellcheck=false` keep the bar clean for this numeric
            // field. No change for users without an autofill source.
            autoComplete: 'one-time-code',
            autoCapitalize: 'off',
            spellCheck: false,
            maxLength: 6,
            placeholder: '000000',
            'aria-label': '6-digit code from your authenticator app',
            'aria-invalid': twofaErr ? 'true' : undefined,
            'aria-describedby': twofaErr ? 'profile-2fa-error' : undefined,
            // Enable 2FA unmounts on open; start the keyboard here.
            autoFocus: true,
            value: twofaCode,
            // Batch 813 — auto-submit the moment 6 digits are in the
            // field. Autofill from iOS Messages / Android pastes the
            // full code at once, so waiting for the user to also click
            // Confirm is a needless extra tap. Still honours the busy
            // guard so a duplicate submit is impossible mid-flight.
            // Passes the code explicitly so we don't race React's
            // state update timing.
            onChange: (e) => {
              const v = e.target.value.replace(/\D/g, '').slice(0, 6);
              setTwofaCode(v);
              if (v.length === 6 && !twofaBusy) {
                finishEnroll(v);
              }
            }
          }),
          twofaErr && h('div', { className: 'wallet-error', role: 'alert', id: 'profile-2fa-error' }, twofaErr),
          h('div', { style: { display: 'flex', gap: 10, marginTop: 10 } },
            h('button', { className: 'btn btn-ghost', onClick: async () => {
              // Tell the server to drop the staged secret — else email verify/resend
              // stays wedged with TWOFA_IN_PROGRESS. Best-effort; clear the UI either way.
              try { await cancel2fa(); } catch (_) {}
              setEnrolling(false); setTwofaSecret(''); setTwofaUrl(''); setTwofaCode(''); setTwofaErr('');
            } }, 'Cancel'),
            h('button', { className: 'btn btn-accent', disabled: twofaCode.length !== 6, 'aria-disabled': twofaBusy || undefined, onClick: () => { if (!twofaBusy) finishEnroll(); } }, 'Confirm & Enable')
          )
        )
      )
    ),

    // Recent sign-ins (batch 569). Security-hygiene surface — the user
    // can spot "wait, I didn't sign in from Argentina" and immediately
    // reset 2FA / change password. Collapsible to keep the tab clean
    // for the majority who never glance at it.
    me?.id && h(SignInHistoryRow, null),

    // Batch 715 — security-activity feed. Complements sign-in-history
    // with the other sensitive events (2FA, API keys, admin actions,
    // withdrawals, disputes). Same collapsed-by-default pattern.
    me?.id && h(SecurityActivityRow, null),

    // Sign out everywhere (batch 697) — security recovery action. Our
    // security-alert emails point users here as the first response to
    // a suspicious new-device sign-in or an unknown API key mint. Bumps
    // the user's sessionEpoch so every live session (including this one)
    // 401s on the next request.
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Sign out everywhere'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 6 } },
        h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: async () => {
            if (!await askConfirm({
              title: 'Sign out of every device?',
              body: "This will end your session here and on every other browser you've signed in from, and revoke all your API keys. You'll need to sign in with Steam again.",
              confirmLabel: 'Sign out everywhere', cancelLabel: 'Stay signed in', danger: true
            })) return;
            let res;
            try {
              const { signOutEverywhere } = await import('./api.js');
              res = await signOutEverywhere();
            } catch (_) { res = { error: 'Could not reach the server.' }; }
            // writeJson returns an error object instead of throwing. Only a
            // real success revoked the other sessions; anything else must
            // not read as "signed out everywhere".
            if (res && (res.error || res.code)) {
              toast(res.code === 'SESSION_EXPIRED'
                ? 'Your session here already ended. Sign in again, then sign out everywhere.'
                : (res.error || 'Could not sign out of all devices. Try again.'), 'err');
              return;
            }
            // This browser's other tabs lost their session too; tell them.
            try { localStorage.setItem('sb_signed_out', String(Date.now())); } catch (_) {}
            try { localStorage.removeItem('sb_signed_in'); } catch (_) {}
            // Cart, stars and searches go too, as with a plain sign-out.
            window.dispatchEvent(new CustomEvent('sb:forget-account'));
            // Land on the marketplace — the SPA session-expired banner
            // will fire on the first /api/* fetch after this.
            location.href = '/';
          },
          title: 'Signs you out on every device, this one included.'
        }, 'Sign out everywhere'),
        h('div', { style: { fontSize: 13, color: 'var(--text-muted)', marginTop: 4 } },
          'Use this if you got a sign-in alert or API-key alert you didn\'t recognise.')
      )
    ),
    h('h2', { className: 'settings-section-heading' }, 'Email notifications'),

    // Email-notification preference — toggle non-essential emails
    // (auction outbid, auction won, price drops). Verification +
    // account-state emails still send. Starts with the value from the
    // loaded profile; click optimistically and commits via PUT. The
    // per-bucket mutes underneath let a user keep trade emails but
    // silence watchlist alerts (etc) — layered on top of the global
    // toggle, only consulted when emails are globally ON. The gate
    // uses the live `emailsOn` mirror so flipping the master toggle
    // shows/hides the bucket panel immediately, instead of waiting for
    // a profile refetch (which only fires on re-sync from Steam).
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Email notifications'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'stretch', gap: 10 } },
        h(EmailPrefToggle, {
          initial: profile?.user?.emailNotificationsEnabled !== false,
          onChange: (v) => { setEmailsOn(!!v); if (onEmailPref) onEmailPref(!!v); },
          // The switch's name is only "Email notifications"; tie the line
          // that says what it never turns off.
          describedBy: 'profile-email-pref-hint'
        }),
        h('div', { id: 'profile-email-pref-hint', style: { fontSize: 13, color: 'var(--text-muted)' } },
          'Security + account-state emails (verification, withdrawal, ban) always send regardless of the settings below.'),
        // Only render the granular mutes when the global switch is ON —
        // the buckets are meaningless when *every* email is suppressed.
        emailsOn && h(EmailBucketMutes, null)
      )
    ),
    h('h2', { className: 'settings-section-heading' }, 'Your data'),

    // GDPR / right-to-copy: download a JSON blob of everything we
    // store about the user. Wallet, transactions, listings, trades,
    // offers, buy orders, auto-bids, reviews given, notifications.
    // Excludes secrets (totpSecret, emailVerificationToken) — those
    // are @JsonIgnore'd server-side.
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Download data'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 6 } },
        h('a', {
          className: 'btn btn-ghost btn-sm',
          href: '/api/profile/export',
          title: 'Download every piece of your data we store as a JSON file'
        }, h(LineIcon, { name: 'download', size: 15 }), 'Export my data (JSON)'),
        h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } },
          'Includes wallet, transactions, listings, trades, offers, buy orders, auto-bids, reviews, notifications. No secrets.')
      )
    ),

    // Account-deletion request — GDPR/DSAR entry point. Soft-flag: the
    // account isn't actually deleted until staff reviews. Shows a
    // pending-state banner + cancel button while the flag is set,
    // otherwise a scary red "Delete account" action.
    h('div', { className: 'profile-row' },
      h('div', { className: 'profile-row-label' }, 'Delete account'),
      h('div', { className: 'profile-row-value', style: { flexDirection: 'column', alignItems: 'flex-start', gap: 6 } },
        profile?.user?.deletionRequestedAt
          ? h('div', null,
              h('div', {
                className: 'acct-note warn'
              },
                'Deletion requested ',
                timeAgo(profile.user.deletionRequestedAt),
                ' — staff will finalise within 1-2 business days.'
              ),
              h('button', {
                className: 'btn btn-ghost btn-sm',
                ref: deletionBtnRef,
                onClick: async () => {
                  if (!await askConfirm({ title: 'Cancel the pending deletion request?', confirmLabel: 'Cancel request', cancelLabel: 'Leave it pending' })) return;
                  const { cancelAccountDeletion } = await import('./api.js');
                  const res = await cancelAccountDeletion();
                  if (res && (res.error || res.code)) {
                    // The bare reason ("Sign in required") did not say what failed.
                    toast(failedWrite('cancel your account deletion request', { error: res.message || res.error }), 'err');
                    return;
                  }
                  // Batch 929 — replace location.reload() with a profile
                  // re-fetch, plus a confirmation toast. Reload was
                  // jarring (nav bar collapses + flash-of-unstyled-content
                  // + loses scroll position). The in-place refresh keeps
                  // the user on the Personal tab.
                  deletionFocusRef.current = true;
                  try { refreshProfile && await refreshProfile(); } catch (_) {}
                  toast('Deletion request cancelled — your account is active again.', 'ok');
                }
              }, 'Cancel deletion request')
            )
          : h('div', null,
              h('button', {
                className: 'btn btn-danger btn-sm',
                ref: deletionBtnRef,
                onClick: async () => {
                  if (!await askConfirm({
                    title: 'Request account deletion?',
                    body: 'Your account will be reviewed by staff and permanently deleted within 1-2 business days. You can cancel the request any time before finalisation. Withdraw your wallet balance first: staff can\'t finish while there is money in it, a withdrawal is pending or a trade is open.',
                    confirmLabel: 'Request deletion', cancelLabel: 'Keep my account', danger: true
                  })) return;
                  const { requestAccountDeletion } = await import('./api.js');
                  const res = await requestAccountDeletion();
                  if (res && (res.error || res.code)) {
                    // The bare reason ("Resolve your open trades first.") did not say what failed.
                    toast(failedWrite('request account deletion', { error: res.message || res.error }), 'err');
                    return;
                  }
                  // Batch 929 — same in-place refresh as the cancel path,
                  // with a toast that names the SLO (1-2 business days).
                  deletionFocusRef.current = true;
                  try { refreshProfile && await refreshProfile(); } catch (_) {}
                  toast('Deletion request filed — staff will review within 1-2 business days.', 'ok');
                },
                title: 'GDPR / data subject deletion request'
              }, 'Delete account'),
              h('div', { style: { fontSize: 13, color: 'var(--text-muted)', marginTop: 4 } },
                'This sends a request. Nothing is deleted until our staff has reviewed it.')
            )
      )
    ),

    // Recent purchases snapshot — the last 5 PURCHASE transactions so
    // the user sees their activity at a glance without switching tabs.
    // Derived from the transactions list the modal already has; if the
    // wallet hasn't been loaded yet (anon demo) we render nothing.
    (() => {
      if (!transactions || transactions.length === 0) return null;
      const purchases = transactions.filter(isItemPurchase).slice(0, 5);
      if (purchases.length === 0) return null;
      return h('div', { style: { marginTop: 22, paddingTop: 20, borderTop: '1px solid var(--border)' } },
        h('div', { style: { fontSize: 13, fontWeight: 650, color: 'var(--text-muted)', marginBottom: 10 } },
          `Recent purchases (last ${purchases.length})`),
        purchases.map(tx => h('div', { key: tx.id, className: 'wallet-tx', style: { marginBottom: 6 } },
          h('div', { className: 'wallet-tx-icon out' }, '↑'),
          h('div', { className: 'wallet-tx-main' },
            h('div', { className: 'wallet-tx-type' }, 'Purchase'),
            h('div', { className: 'wallet-tx-desc' }, tx.description || 'Listing #' + (tx.listingId || tx.stripeReference || '—'))
          ),
          h('div', { className: 'wallet-tx-right' },
            h('div', { className: 'wallet-tx-amt out' }, '−' + (privacy ? '$•••••' : fmt(tx.amount))),
            h('div', { style: { fontSize: 12, color: 'var(--text-muted)' } }, timeAgo(tx.createdAt))
          )
        ))
      );
    })()
  );
}

// CSFloat-1:1 — a user's profile leads with their listings. This tab
// surfaces the signed-in seller's *active* listings right on the profile
// (csfloat shows a user's stall/inventory front-and-centre) without
// forcing a hop to /me/stall. It reuses the exact /api/listings/my-stall
// feed the MyStall page consumes — no new backend. Full inline edit /
// relist / cancel still lives in MyStallModal; this tab is a read-first
// glance with a one-click "Manage in your stall" deep-link.
//
// State model mirrors the sibling tabs:
//   data === null            → still loading (spinner, like ProfileOffersTab)
//   err   === true           → fetch failed (error card + Retry)
//   data  === []             → no active listings (empty-inline + CTA,
//                              like ProfileBuyOrdersTab)
// `total` feeds the same "Showing most recent N of M" overflow banner
// the MyStall Active tab uses for prolific sellers past the display cap.
function ProfileListingsTab({ me }) {
  const [data, setData]   = useState(null);   // null = loading; [] = empty; [...] = rows
  const [total, setTotal] = useState(0);
  const [err, setErr]     = useState(false);

  // Race-guarded load (mirrors the ProfileOffersTab / fetchProfile `alive`
  // pattern): a stale resolve after the modal closes or after `me` flips
  // to a different user must not write this tab's state. We fetch the
  // my-stall endpoint directly (rather than fetchMyStallWithTotal, which
  // swallows non-2xx into an empty array) so a genuine failure surfaces a
  // Retry affordance instead of masquerading as "no listings".
  const aliveRef = useRef(true);
  const load = useCallback(async () => {
    setErr(false);
    setData(null);
    try {
      const res = await fetch('/api/listings/my-stall', { credentials: 'same-origin' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const items = await res.json();
      if (!aliveRef.current) return;
      const rows = Array.isArray(items) ? items : [];
      const totalHeader = res.headers.get('X-Total-Count');
      const parsed = totalHeader != null ? parseInt(totalHeader, 10) : NaN;
      setData(rows);
      setTotal(Number.isFinite(parsed) ? parsed : rows.length);
    } catch (_) {
      if (!aliveRef.current) return;
      setErr(true);
    }
  }, []);
  useEffect(() => {
    aliveRef.current = true;
    load();
    return () => { aliveRef.current = false; };
  }, [load, me?.id]);

  // Error card — recoverable, mirrors the "Retry" affordance used by
  // other self-fetching panels. Distinct from the empty state so a
  // network blip never reads as "you have no listings".
  if (err) return h(LoadFailed, { title: "Couldn't load your listings",
    text: "Something went wrong fetching your active listings. Check your connection and try again.",
    onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); load(); } });

  // Loading — single spinner, identical to ProfileOffersTab's null guard.
  if (data === null) return h('div', { className: 'spinner' });

  // Empty — no active listings. CTA routes to the inventory so the seller
  // can list an item (matches the prompt's empty-state copy). Uses the
  // same empty-inline shell + MaterialIcon as ProfileBuyOrdersTab.
  if (data.length === 0) return h('div', { className: 'empty-inline acct-empty' },
    h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'storefront', size: 26 })),
    h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
      'No active listings'),
    h('div', { className: 'empty-state-sub' },
      'List an item from your inventory and it’ll show up here and on your public stall.'),
    h('div', { style: { display: 'flex', gap: 10, justifyContent: 'flex-start', flexWrap: 'wrap' } },
      h('a', { className: 'btn btn-accent', href: '/sell' }, '+ List an item'),
      h('a', { className: 'btn btn-ghost',
        href: '/me/stall' }, 'Open your stall')
    )
  );

  // Cap the rendered grid to match the MyStall Active display ceiling
  // (the endpoint already returns the most-recent 500). The overflow
  // banner explains the cap and points power-sellers at the full stall.
  const DISPLAY_CAP = 500;
  const shown = data.slice(0, DISPLAY_CAP);
  // Hidden listings are off the market, so they don't count as active.
  const hiddenCount = data.filter(l => l?.hidden).length;
  const activeCount = Math.max(0, total - hiddenCount);
  return h('div', null,
    // Header strip: live count + a manage deep-link to the full stall
    // (inline edit / relist / cancel / analytics all live there).
    h('div', {
      style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12, flexWrap: 'wrap' }
    },
      h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } },
        h('strong', { style: { color: 'var(--text-primary)' } }, activeCount),
        ' active listing', activeCount === 1 ? '' : 's',
        hiddenCount > 0 && ` · ${hiddenCount} hidden`),
      h('a', {
        className: 'btn btn-ghost btn-sm',
        style: { marginLeft: 'auto' },
        href: '/me/stall',
        title: 'Open your full stall to edit prices, relist, or cancel listings.'
      }, 'Manage in your stall')
    ),
    // Overflow banner — mirrors the MyStall Active "Showing most recent
    // 500 of N" copy when a prolific seller crosses the display cap.
    total > DISPLAY_CAP && h('div', {
      className: 'acct-note'
    }, `Showing most recent ${DISPLAY_CAP} of ${total} — open your stall to see them all.`),
    // Grid of listing cards — reuses GridCard + the .listing-grid layout
    // the marketplace and watchlist use. Cards deep-link to /item/:id via
    // the SPA router (same as the Recently-viewed rail). `meId` lets the
    // card show the "You're winning" auction chip consistently.
    h('div', {
      className: 'listing-grid'
    },
      shown.map(l => h(GridCard, {
        key: l.id,
        listing: l,
        meId: me?.id,
        // ?listing= outlines this listing on the item page, which otherwise
        // leads with the cheapest copy, often another seller's.
        href: l?.item?.id ? '/item/' + l.item.id + '?listing=' + l.id : undefined,
        onClick: () => { if (l?.item?.id) navigate('/item/' + l.item.id + '?listing=' + l.id); }
      }))
    )
  );
}

// The ledger didn't load. Said apart from "No transactions yet", which a
// failed read used to claim to someone with money moving.
function TransactionsError({ onRetry }) {
  const [busy, setBusy] = useState(false);
  return h(LoadFailed, { title: "Couldn't load your transactions",
    text: 'Your balance is not affected. Check your connection and try again.',
    btn: { 'aria-disabled': busy || undefined, ...(busy && { children: 'Loading…' }) },
    onRetry: async () => {
      if (busy) return;
      setBusy(true);
      try { onRetry && await onRetry(); } finally { setBusy(false); }
    } });
}

function ProfileTransactionsTab({ transactions, privacy, onRetry }) {
  const [txFilter, setTxFilter] = useState('ALL');
  const [txSearch, setTxSearch] = useState('');
  // Month picker per CSFloat Visual Manual §24 — narrows the ledger to a
  // single calendar month. Stored as YYYY-MM string ('' = all months).
  // Default blank so opening the tab shows the full history; user picks
  // a month explicitly when they want a specific period.
  const [txMonth, setTxMonth] = useState('');
  // Still loading: "No transactions yet" would be false, and the page jumped when the rows replaced it.
  if (!transactions) return h('div', { className: 'spinner' });
  if (transactions.error) return h(TransactionsError, { onRetry });
  if (transactions.length === 0) {
    // Batch 902 — concrete CTAs for new users. Before: a bare "No
    // transactions yet." dead-end. Now: three on-ramps that cover
    // the actual paths to a first ledger entry (deposit → buy, list
    // → sell, or set up a standing buy order).
    return h('div', { className: 'empty-inline acct-empty' },
      h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
      h('div', { style: { fontSize: 14, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 } },
        'No transactions yet'),
      h('div', { className: 'empty-state-sub' },
        'Deposits, purchases, sales, refunds, and withdrawals all land here. Top up to start, or list an item you own.'),
      h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-start', flexWrap: 'wrap' } },
        h('a', { className: 'btn btn-accent btn-sm', href: '/wallet' },
          '＋ Deposit funds'),
        h('a', { className: 'btn btn-ghost btn-sm', href: '/sell' },
          'Sell an item'),
        h('a', { className: 'btn btn-ghost btn-sm', href: '/market' },
          'Browse marketplace')
      ));
  }
  // 30-day window summary — lightweight ledger header so a power user
  // can see "I spent $X / earned $Y in the last month" without opening
  // the CSV. COMPLETED-only so pending withdrawals + failed refunds
  // don't skew the figures.
  const now = Date.now();
  const recent = transactions.filter(t => t.status === 'COMPLETED' && (now - (t.createdAt || 0)) < 30 * 86400_000);
  // Credit / debit type sets — kept in sync with the WalletModal history
  // (see ~line 13929). The backend emits DEPOSIT / SALE / REFUND /
  // ADJUSTMENT_CREDIT inbound and PURCHASE / WITHDRAW(AL) /
  // ADJUSTMENT_DEBIT outbound. The old sets referenced types the backend
  // never emits (ADMIN_CREDIT, CSR_CREDIT, BUY_ORDER_REFUND, ADMIN_DEBIT,
  // AUCTION_HOLD) AND missed the real ADJUSTMENT_* pair — so a staff
  // wallet adjustment was silently dropped from the 30-day net figure.
  let credits = 0, debits = 0;
  recent.forEach(t => {
    const amt = Math.abs(walletAmount(t));
    if (isWalletCredit(t)) credits += amt;
    else if (isWalletDebit(t)) debits += amt;
  });
  const net = credits - debits;
  // Type filter. ALL = no filtering, IN/OUT = every credit / debit type,
  // then the four common lines get their own chip for one-click slicing
  // (a dispute-investigation or a tax-year review is usually one of
  // those). Chip counts reflect the full history, not just the 30d
  // window above — the summary cards already surface the 30d view.
  const FILTER_TYPES = {
    ALL:      null,
    IN:       { has: (_type, t) => isWalletCredit(t) },
    OUT:      { has: (_type, t) => isWalletDebit(t) },
    PURCHASE: { has: (_type, t) => isItemPurchase(t) },
    SALE:     new Set(['SALE']),
    DEPOSIT:  new Set(['DEPOSIT']),
    WITHDRAW: new Set(['WITHDRAW','WITHDRAWAL']),
    REFUND:   new Set(['REFUND']),
    ADJUST:   new Set(['ADJUSTMENT_CREDIT','ADJUSTMENT_DEBIT'])
  };
  const countFor = (key) => {
    const set = FILTER_TYPES[key];
    return set == null ? transactions.length : transactions.filter(t => set.has(t.type, t)).length;
  };
  // Compute the distinct YYYY-MM buckets present in the ledger so the
  // dropdown only offers months the user actually has activity in.
  // Cheap: O(n) over an in-memory list.
  const monthOptions = (() => {
    const set = new Set();
    transactions.forEach(t => {
      if (!t.createdAt) return;
      const d = new Date(t.createdAt);
      const key = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
      set.add(key);
    });
    return Array.from(set).sort().reverse();
  })();
  const formatMonthLabel = (key) => {
    if (!key) return '';
    const [y, m] = key.split('-').map(Number);
    return new Date(y, m - 1, 1).toLocaleString(undefined, { month: 'short', year: 'numeric' });
  };
  const visibleTx = (() => {
    const set = FILTER_TYPES[txFilter];
    let rows = set == null ? transactions : transactions.filter(t => set.has(t.type, t));
    // Month filter narrows to a single calendar month (YYYY-MM).
    if (txMonth) {
      rows = rows.filter(t => {
        if (!t.createdAt) return false;
        const d = new Date(t.createdAt);
        const key = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
        return key === txMonth;
      });
    }
    const q = (txSearch || '').trim().toLowerCase();
    if (!q) return rows;
    // Search across description, type, listing id and stripe reference so
    // a user hunting "why was I charged $X" can grep by listing id / words
    // from the description. All client-side — the list is already in memory.
    return rows.filter(t => {
      const s = [t.description, t.type, customerFacingRef(t.stripeReference), t.listingId != null ? String(t.listingId) : '']
        .filter(Boolean).join(' ').toLowerCase();
      return s.includes(q);
    });
  })();
  return h('div', null,
    recent.length > 0 && h('div', {
      className: 'tx-figures',
      style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 10, marginBottom: 16 }
    },
      h('div', { className: 'admin-stat' },
        h('div', { className: 'admin-stat-label' }, 'Money in, 30 days'),
        h('div', { className: 'admin-stat-val green' }, privacy ? '$•••••' : fmt(credits))
      ),
      h('div', { className: 'admin-stat' },
        h('div', { className: 'admin-stat-label' }, 'Money out, 30 days'),
        h('div', { className: 'admin-stat-val red' }, privacy ? '$•••••' : fmt(debits))
      ),
      h('div', { className: 'admin-stat' },
        h('div', { className: 'admin-stat-label', style: { whiteSpace: 'nowrap' }, title: 'Everything in minus everything out, deposits and withdrawals included.' }, 'Balance change, 30 days'),
        h('div', { className: `admin-stat-val ${net >= 0 ? 'green' : 'red'}` }, privacy ? '$•••••' : (net >= 0 ? '+' : '−') + fmt(Math.abs(net)))
      ),
      h('div', { className: 'admin-stat' },
        h('div', { className: 'admin-stat-label' }, 'Transactions, 30 days'),
        h('div', { className: 'admin-stat-val' }, recent.length)
      )
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' } },
      h('div', { className: 'wallet-tx-filter-row', role: 'group', 'aria-label': 'Transaction type', style: { flex: '1 1 100%', minWidth: 0 } },
        [
          { id: 'ALL',      label: 'All' },
          { id: 'IN',       label: 'Credits' },
          { id: 'OUT',      label: 'Debits' },
          { id: 'PURCHASE', label: 'Purchases' },
          { id: 'SALE',     label: 'Sales' },
          { id: 'DEPOSIT',  label: 'Deposits' },
          { id: 'WITHDRAW', label: 'Withdrawals' },
          { id: 'REFUND',   label: 'Refunds' },
          { id: 'ADJUST',   label: 'Adjustments' }
        ].map(opt => {
          const n = countFor(opt.id);
          return h('button', {
            key: opt.id,
            className: `wallet-tx-filter-chip ${txFilter === opt.id ? 'active' : ''}`,
            // Batch 939 — aria-pressed exposes selected state to screen
            // readers (visual-only .active CSS didn't). Applied across
            // every toggle-style filter chip.
            'aria-pressed': txFilter === opt.id,
            disabled: n === 0 && opt.id !== 'ALL',
            onClick: () => setTxFilter(opt.id),
            title: `${n} row${n === 1 ? '' : 's'} match this filter`
          }, opt.label, ' ', h('span', { className: 'filter-count', style: { marginLeft: 4 } }, '· ', n));
        })
      ),
      monthOptions.length > 0 && h('select', {
        className: 'sort-select',
        value: txMonth,
        onChange: e => setTxMonth(e.target.value),
        style: { flex: '0 1 126px', minWidth: 120 },
        title: 'Filter to a specific month',
        'aria-label': 'Filter transactions by month'
      },
        h('option', { value: '' }, 'All months'),
        monthOptions.map(key => h('option', { key, value: key }, formatMonthLabel(key)))
      ),
      h('input', {
        className: 'price-input',
        style: { flex: '1 1 90px', minWidth: 90, maxWidth: 260 },
        placeholder: 'Search…',
        value: txSearch,
        onChange: e => setTxSearch(e.target.value),
        'aria-label': 'Search transactions'
      }),
      h('a', {
        className: 'btn btn-ghost btn-sm',
        // Honour the active month filter so a user who narrowed the
        // visible list to "Jan 2026" doesn't get a 5,000-row dump
        // covering every month. Backend already accepts ?month=YYYY-MM
        // and the WalletController falls back to full-history for an
        // empty/malformed value, so the URL stays valid either way.
        href: txMonth
          ? `/api/wallet/transactions.csv?month=${encodeURIComponent(txMonth)}`
          : '/api/wallet/transactions.csv',
        title: txMonth
          ? `Download transactions for ${formatMonthLabel(txMonth)} as a CSV`
          : 'Download every transaction as a CSV'
      }, csvLabel())
    ),
  visibleTx.length === 0
    ? h('div', { className: 'empty-inline acct-empty', style: { marginTop: 8 } },
        h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 13, color: 'var(--text-secondary)' } }, 'No transactions match this filter.'))
    : h('table', { className: 'db-table db-table--list is-money' },
      h('thead', null, h('tr', null,
        h('th', null, 'Date · ID'),
        h('th', null, 'Type'),
        // width:100% on the description column makes it the flexible one that
        // absorbs the table's slack (table-layout:auto), so ID/Type/Amount/
        // Status shrink to their content and Description gets the room it needs
        // instead of wrapping to 5 lines while Type balloons. Set on the <th>
        // AND the <td> so the column resolves wide regardless of which row the
        // sizer samples.
        h('th', { style: { width: '100%' } }, 'Description'),
        h('th', { className: 'right' }, 'Amount'),
        h('th', { className: 'right' }, 'Status')
      )),
      h('tbody', null,
        visibleTx.map(tx => h('tr', { key: tx.id, className: 'db-row' },
          h('td', { className: 'db-rank', style: { whiteSpace: 'nowrap' }, title: tx.createdAt ? new Date(tx.createdAt).toLocaleString() : undefined },
            tx.createdAt ? shortDate(tx.createdAt) + ' · ' : '', '#' + tx.id),
          h('td', { className: 'acct-caps' }, protectionRowLabel(tx) || (tx.type === 'WITHDRAW' ? 'Withdrawal' : tx.type)),
          h('td', { style: { fontSize: 13, color: 'var(--text-muted)', width: '100%' } }, tx.description || customerFacingRef(tx.stripeReference)),
          (() => {
            // Signed + coloured amount so a credit and a debit of the
            // same value are visually distinct — parity with the
            // WalletModal history rows (~line 14127), which the bare
            // fmt() here lacked.
            const inbound = isWalletCredit(tx);
            // Money that never moved: struck out, and not in the green of money received.
            const dead = ['FAILED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'REVERSED'].includes(tx.status);
            return h('td', {
              className: 'right db-mono',
              style: privacy ? null : dead ? { color: 'var(--text-muted)', textDecoration: 'line-through' }
                : { color: inbound && tx.status !== 'PENDING' ? 'var(--green)' : 'var(--text-secondary)' }
            }, privacy ? '$•••••' : ((inbound ? '+' : '−') + fmt(walletAmount(tx))));
          })(),
          h('td', { className: `right acct-caps wallet-tx-status ${tx.status}` }, tx.status)
        ))
      )
    )
  );
}

// The standalone Buy Orders page: the create form over the same list.
export const BuyOrdersModal = (props) => h(BuyOrdersPage, { ...props, OrderList: ProfileBuyOrdersTab });

const shortDate = (at) => {
  const d = new Date(at);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: d.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
};
const EDIT_LABEL = { display: 'grid', gap: 2, textAlign: 'left', fontSize: 12, color: 'var(--ink-3)' };
/** `reload` re-reads the orders when it changes, `onCount` hears how many the
 *  chosen filter shows; `loading`, `empty` and `errTitle` replace the tab's own. */
function ProfileBuyOrdersTab({ me, reload, onCount, loading, empty, errTitle }) {
  const [orders, setOrders] = useState(null);
  const [total, setTotal] = useState(0);  // the server sends the newest 300
  // A failed /api/buy-orders fetch must surface a Retry affordance, NOT
  // masquerade as "No buy orders yet" — these are escrow-bearing standing
  // orders, so a false-empty on an HTTP 500 makes the user believe their
  // locked-in orders vanished (and re-create them). Mirrors the
  // ProfileListingsTab err/aliveRef pattern.
  const [err, setErr] = useState(false);
  const aliveRef = useRef(true);
  const [filter, setFilter] = useState('ACTIVE');
  const [busy, setBusy] = useState(false);
  // Synchronous re-entrancy latch for saveEdit (updates a buy order's
  // maxPrice × quantity = escrow). Async `busy` alone leaves a double-click
  // window; gate on a ref checked-and-set before the await. Synced each render.
  const busyRef = useRef(busy); busyRef.current = busy;
  // Edit state: which row is being edited, the in-flight draft values.
  // Null = no edit open. Only one row editable at a time — keeps the
  // UI simple and mirrors the MyStall inline-edit pattern.
  const [editing, setEditing] = useState(null);
  const [editMax, setEditMax] = useState('');
  const [editQty, setEditQty] = useState('');
  const startEdit = (o) => {
    setEditing(o.id);
    setEditMax(o.maxPrice != null ? String(o.maxPrice) : '');
    setEditQty(o.quantity != null ? String(o.quantity) : '');
  };
  const cancelEdit = () => { setEditing(null); setEditMax(''); setEditQty(''); };
  // Closing the editor (Escape, ✕, Save) unmounts the focused input; hand
  // focus back to that row's Edit button instead of dropping it on the page.
  const editBtnRefs = useRef({});
  const lastEditRef = useRef(null);
  useEffect(() => {
    if (editing != null) { lastEditRef.current = editing; return; }
    const id = lastEditRef.current;
    lastEditRef.current = null;
    if (id != null) editBtnRefs.current[id]?.focus();
  }, [editing]);
  // No answer to a change of order `o`: read what became of it. `res` turned
  // into the order as it now stands when it went through, or a plain refusal.
  const orderAfter = async (res, o, done) => {
    if (!noAnswer(res)) return res;
    const lost = await afterLostReply(async () => {
      const got = await fetchBuyOrdersWithTotal();
      return got.error ? null : got.items.find(x => x.id === o.id);
    }, done);
    walletChanged();
    if (!lost.done) return { code: 'NETWORK_ERROR', error: !lost.now ? LOST_TEXT
      : lost.now.status !== o.status ? `We got no answer. The order is now ${lost.now.status.toLowerCase()}.`
        : 'We got no answer, and the order has not changed. You can try again.' };
    const paid = lost.now.spent != null ? parseFloat(lost.now.spent) - (parseFloat(o.spent) || 0) : NaN;
    return { ...lost.now, paidNow: paid > 0 ? paid : undefined };
  };
  const saveEdit = async (o) => {
    if (busyRef.current) return;
    const maxErr = moneyInputError(editMax);
    if (maxErr) { toast(maxErr, 'err'); return; }
    const maxPrice = parseMoneyInput(editMax);
    // Number, not parseInt: a typed 1.5 must be refused, not saved as 1.
    const quantity = Number(String(editQty).trim());
    if (!(maxPrice > 0)) { toast('Max price must be positive', 'err'); return; }
    if (!Number.isInteger(quantity) || quantity < 1) { toast('Quantity must be a whole number of 1 or more', 'err'); return; }
    busyRef.current = true;
    setBusy(true);
    try {
      // A higher max can buy on the spot. Same rule as placing an order.
      if (maxPrice > parseFloat(o.maxPrice)) {
        const now = await buyableNow(o.itemId, me?.id, maxPrice);
        const over = now && maxOverFloor(maxPrice, now.floor);
        if (over) { toast(over, 'err'); return; }
        if (!now && o.status === 'ACTIVE' && !await askConfirm({
          title: `Raise your max to ${fmtUsd(maxPrice)}?`,
          body: `We can't tell what is on sale right now. Copies listed at or under your new max are bought right away, up to ${Math.min(quantity, o.quantity || quantity)}.`,
          amount: { label: 'Could cost up to', value: fmtUsd(maxPrice * Math.min(quantity, o.quantity || quantity)) },
          confirmLabel: 'Raise max', cancelLabel: 'Go back'
        })) return;
      }
      const { updateBuyOrder } = await import('./api.js');
      const res = await orderAfter(await updateBuyOrder(o.id, { maxPrice, quantity }), o,
        x => parseFloat(x.maxPrice) === maxPrice && x.quantity <= quantity);
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Could not update buy order', 'err'); load(); return; }
      cancelEdit();
      load();
      walletChanged();
      // Batch 910 — name the item + the new max + quantity so the user
      // sees exactly what they just changed. Doubly useful when they
      // edit one of many orders — the toast confirms which row landed.
      // Report what was saved: the server caps quantity at the units
      // still unfilled, so asking for 5 on an order with 3 left saves 3.
      // A raised max can also fill units on the spot from listings already
      // at or under it, which lowers the returned quantity too; tell the
      // two apart so a purchase is never reported as a quantity cap.
      const prevLeft = Number.isFinite(o.quantity) ? o.quantity : quantity;
      const kept = Math.min(quantity, prevLeft);
      const filledNow = res?.boughtNow ? res.boughtNow : res?.status === 'FILLED' ? kept
        : (Number.isFinite(res?.quantity) ? Math.max(0, kept - res.quantity) : 0);
      const savedQty = Number.isFinite(res?.quantity) ? res.quantity : kept;
      const savedMax = res?.maxPrice != null ? parseFloat(res.maxPrice) : maxPrice;
      const name = o.itemName || 'item';
      if (filledNow > 0) {
        const paid = res?.paidNow > 0 ? ` for ${fmtUsd(res.paidNow)}` : '';
        toast(res?.status === 'FILLED'
          ? `Buy order filled: bought ${filledNow} × "${name}"${paid || ` at or under ${fmt(savedMax)}`}. Check your trades.`
          : `Buy order updated: bought ${filledNow} × "${name}" right away${paid}; ${savedQty} still open at max ${fmt(savedMax)}.`,
          'ok');
        return;
      }
      const qtyStr = savedQty > 1 ? ` × ${savedQty}` : '';
      const capped = quantity > prevLeft ? ` (only ${prevLeft} left to fill, so quantity stays at ${prevLeft})` : '';
      toast(`Buy order updated: "${name}" → max ${fmt(savedMax)}${qtyStr}${capped}.`,
        'ok');
    } finally { setBusy(false); }
  };
  // quiet: a refresh nobody asked for keeps the rows on screen when it fails.
  const load = useCallback(async (quiet) => {
    if (quiet !== true) setErr(false);
    try {
      // A server error shows the Retry card below, not "No buy orders yet".
      // Refresh in place, so a reload after an edit or a cancel doesn't
      // flash a spinner over the rows.
      const res = await fetchBuyOrdersWithTotal();
      if (!aliveRef.current) return;
      if (res.error) { if (quiet !== true) setErr(true); return; }
      setErr(false);
      const rows = res.items;
      // The Active view is the default, but once every order has filled
      // (the "Buy order filled" bell links here) it showed only "No active
      // buy orders." with the filled one behind a chip. Open on All then.
      if (!openedRef.current && rows.length > 0) {
        openedRef.current = true;
        if (!rows.some(o => o.status === 'ACTIVE')) setFilter('ALL');
      }
      setOrders(rows);
      setTotal(res.total);
    } catch (_) { if (aliveRef.current) setErr(true); }
  }, []);
  const openedRef = useRef(false);
  useEffect(() => {
    aliveRef.current = true;
    load();
    return () => { aliveRef.current = false; };
  }, [load]);
  useEffect(() => { if (reload) load(); }, [reload, load]);
  // An order that filled by itself is told here through the bell.
  useEffect(() => {
    const onChanged = () => load(true);
    window.addEventListener('sb:wallet-changed', onChanged);
    return () => window.removeEventListener('sb:wallet-changed', onChanged);
  }, [load]);
  const shownCount = orders === null || err ? null
    : filter === 'ALL' ? orders.length : orders.filter(o => o.status === filter).length;
  useEffect(() => { if (onCount) onCount(shownCount); }, [shownCount, onCount]);
  const togglePause = async (o) => {
    if (busyRef.current) return;
    const resuming = o.status === 'PAUSED';
    busyRef.current = true;
    setBusy(true);
    try {
      // Resuming can buy on the spot, so say what and for how much first.
      if (resuming) {
        const now = await buyableNow(o.itemId, me?.id, parseFloat(o.maxPrice));
        const n = now ? Math.min(now.prices.length, o.quantity || 0) : o.quantity || 0;
        const cost = now ? now.prices.slice(0, n).reduce((a, b) => a + b, 0) : n * parseFloat(o.maxPrice);
        if (n > 0 && !await askConfirm({
          title: now ? `Resume and buy ${n} × "${o.itemName || 'item'}" now?` : `Resume the buy order for "${o.itemName || 'item'}"?`,
          body: now ? `${n === 1 ? 'A copy is' : n + ' copies are'} on sale at or under your max of ${fmtUsd(o.maxPrice)}, so this order buys right away. You pay each copy's price at that moment, never more than your max.`
            : `We can't tell what is on sale right now. Copies listed at or under your max of ${fmtUsd(o.maxPrice)} are bought right away.`,
          amount: { label: now ? 'At the prices right now' : 'Could cost up to', value: fmtUsd(cost) },
          confirmLabel: now ? 'Resume and buy' : 'Resume', cancelLabel: 'Keep paused'
        })) return;
      }
      const res = await orderAfter(resuming ? await resumeBuyOrder(o.id) : await pauseBuyOrder(o.id), o,
        x => (x.status === 'PAUSED') !== resuming);
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || (resuming ? 'Could not resume buy order' : 'Could not pause buy order'), 'err');
        load();
        return;
      }
      load();
      const name = o.itemName || 'item';
      if (!resuming) { toast(`Buy order for "${name}" paused. It won't buy anything until you resume it.`, 'ok'); return; }
      walletChanged();
      // Resume probes listings already on the market, so it can fill on the spot.
      const before = Number.isFinite(o.quantity) ? o.quantity : 0;
      const bought = res?.boughtNow ? res.boughtNow : res?.status === 'FILLED' ? before
        : (Number.isFinite(res?.quantity) ? Math.max(0, before - res.quantity) : 0);
      toast(bought > 0
        ? `Buy order resumed: bought ${bought} × "${name}" right away${res?.paidNow > 0 ? ` for ${fmtUsd(res.paidNow)}` : ''}. Check your trades.`
        : `Buy order for "${name}" resumed. 30-day clock restarted.`, 'ok');
    } finally { busyRef.current = false; setBusy(false); }
  };
  const cancelOrder = async (o) => {
    if (busyRef.current) return;
    if (!await askConfirm({
      title: `Cancel buy order for "${o.itemName || 'item'}"?`, body: 'Any remaining quantity is freed.',
      amount: o.maxPrice != null ? { label: 'Your max price', value: fmt(o.maxPrice) } : null,
      confirmLabel: 'Cancel buy order', cancelLabel: 'Keep buy order', danger: true
    })) return;
    if (busyRef.current) return;
    // Latch before the await: the busy state lags a re-render.
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await orderAfter(await deleteBuyOrder(o.id), o, x => x.status === 'CANCELLED');
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Could not cancel buy order', 'err'); load(); return; }
      load();
      // Batch 910 — toast names the item + max price + remaining qty so
      // the user sees the exact order the row referenced (important
      // when they have 5+ orders open). "Wallet funds freed" reminds
      // them why the wallet balance just ticked up.
      const priceStr = o.maxPrice != null ? fmt(parseFloat(o.maxPrice)) : '';
      const remaining = (o.quantity || 0) - (o.filledQuantity || 0);
      const qtyStr = remaining > 1 ? ` (${remaining} units)` : '';
      toast(`Buy order cancelled for "${o.itemName || 'item'}"${priceStr ? ' at ' + priceStr : ''}${qtyStr}.`,
        'ok');
    } finally { busyRef.current = false; setBusy(false); }
  };
  if (err) return h(LoadFailed, { title: errTitle || "Couldn't load your buy orders",
    text: "Something went wrong fetching your buy orders. Your standing orders are safe — check your connection and try again.",
    onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); load(); } });
  if (orders === null) return loading || h('div', { className: 'spinner' });
  if (orders.length === 0) return empty !== undefined ? empty : h('div', { className: 'empty-inline acct-empty' },
    h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
    h('div', { className: 'empty-state-title' },
      'No buy orders yet'),
    h('div', { className: 'empty-state-sub' },
      'Set a standing "pay up to $X" on any item and we buy the next listing at or under it for you, from your wallet. Great for items you check into but miss the drop on.'),
    h('a', { className: 'btn btn-ghost', href: '/buy-orders' }, '+ Create buy order')
  );
  const counts = {
    ALL:       orders.length,
    ACTIVE:    orders.filter(o => o.status === 'ACTIVE').length,
    PAUSED:    orders.filter(o => o.status === 'PAUSED').length,
    FILLED:    orders.filter(o => o.status === 'FILLED').length,
    CANCELLED: orders.filter(o => o.status === 'CANCELLED').length,
    // Orders the 30-day idle sweep closed. Without a chip they were
    // invisible, even from the "auto-expired" notification's link.
    EXPIRED:   orders.filter(o => o.status === 'EXPIRED').length
  };
  // Batch 853 — capital-exposure summary. Sum of maxPrice × remaining
  // quantity across ACTIVE orders. Buy orders DON'T pre-lock funds
  // (BuyOrderService checks balance at match time), so the metric is
  // "potential outlay if every active order fills at its ceiling" —
  // useful for sizing wallet headroom. Only rendered when the user
  // has ≥1 active order so the strip stays silent on an empty tab.
  const activeExposure = orders
    .filter(o => o.status === 'ACTIVE')
    .reduce((sum, o) => {
      const price = parseFloat(o.maxPrice) || 0;
      const qty   = parseInt(o.quantity, 10) || 0;
      return sum + price * qty;
    }, 0);
  // What the orders have spent. The server says what each one really paid;
  // for fills from before it kept that, the max price is the most it can be.
  const fills = orders.map(o => ({
    known: o.spent != null, paid: parseFloat(o.spent),
    most: (parseFloat(o.maxPrice) || 0) * Math.max(0, (parseInt(o.originalQuantity, 10) || 0) - (parseInt(o.quantity, 10) || 0))
  })).filter(f => f.known || f.most > 0);
  const spentExact = fills.every(f => f.known);
  const lifetimeSpend = fills.reduce((sum, f) => sum + (f.known ? f.paid : f.most), 0);
  const filtered = filter === 'ALL' ? orders : orders.filter(o => o.status === filter);
  const other = { ACTIVE: 'PAUSED', PAUSED: 'ACTIVE' }[filter];
  const elsewhere = other && counts[other] > 0 ? other : null;
  const elsewhereLabel = elsewhere === 'PAUSED' ? 'Paused' : 'Active';
  return h('div', null,
    total > orders.length && h('div', { className: 'acct-note' },
      'Showing most recent ', h('strong', null, orders.length), ' of ', h('strong', null, total), ' buy orders.'),
    // Filled-only users still get the Lifetime figure; the outlay half
    // only renders while something is active.
    (counts.ACTIVE > 0 || fills.length > 0) && h('div', {
      role: 'region',
      'aria-label': 'Buy orders capital summary',
      className: 'acct-note', style: { display: 'flex', gap: 12, alignItems: 'center' }
    },
      counts.ACTIVE > 0 && h('span', {
        style: { color: 'var(--text-muted)' },
        title: `Sum of max price × remaining quantity across ${counts.ACTIVE} active order${counts.ACTIVE === 1 ? '' : 's'}. This is the most you would pay if every order fills. Nothing is held from your balance.`
      },
        h('strong', { style: { color: 'var(--ink)' } }, fmt(activeExposure)),
        ' potential outlay across ', counts.ACTIVE, ' active order', counts.ACTIVE === 1 ? '' : 's'
      ),
      fills.length > 0 && h('span', {
        style: { color: 'var(--text-muted)' },
        title: spentExact ? 'What your buy orders have paid, refunds taken off.'
          : 'The most your buy orders can have paid. Older purchases count at the order’s max price.'
      },
        spentExact ? 'Lifetime: ' : 'Lifetime: ~', h('strong', { style: { color: 'var(--text)' } }, fmt(lifetimeSpend))
      )
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10, flexWrap: 'wrap' } },
      h('div', { className: 'wallet-tx-filter-row', role: 'group', 'aria-label': 'Order status', style: { flex: '1 1 260px', minWidth: 0 } },
        [
          { id: 'ALL',       label: 'All' },
          { id: 'ACTIVE',    label: 'Active' },
          { id: 'PAUSED',    label: 'Paused' },
          { id: 'FILLED',    label: 'Filled' },
          { id: 'CANCELLED', label: 'Cancelled' },
          { id: 'EXPIRED',   label: 'Expired' }
        ].map(opt => h('button', {
          key: opt.id,
          className: `wallet-tx-filter-chip ${filter === opt.id ? 'active' : ''}`,
          'aria-pressed': filter === opt.id,
          onClick: () => setFilter(opt.id),
          disabled: counts[opt.id] === 0 && opt.id !== 'ALL'
        }, `${opt.label} · ${counts[opt.id] || 0}`))
      ),
      (counts.ACTIVE + counts.PAUSED) > 1 && h('button', {
        className: 'btn btn-danger btn-sm',
        disabled: busy,
        title: `Cancel all ${counts.ACTIVE + counts.PAUSED} open buy orders (active and paused) in one click`,
        onClick: async (e) => {
          const btn = e.currentTarget;
          if (busyRef.current) return;
          if (!await askConfirm({
            title: `Cancel all ${counts.ACTIVE + counts.PAUSED} open buy orders, paused ones included?`,
            confirmLabel: 'Cancel all orders', cancelLabel: 'Keep orders', danger: true
          })) return;
          if (busyRef.current) return;
          // The button is disabled while busy and gone once one open order or none is left; land on the selected tab.
          focusPastOnUnmount(btn, '.profile-tab[role="tab"][aria-selected="true"]');
          // Same latch as Cancel and Bump: busy lags a re-render.
          busyRef.current = true;
          setBusy(true);
          try {
            const { cancelAllBuyOrders } = await import('./api.js');
            const res = await cancelAllBuyOrders();
            if (res && (res.error || res.code)) { toast(res.message || res.error || 'Could not cancel buy orders', 'err'); return; }
            const n = (res && res.cancelled) || 0;
            toast(n === 0 ? 'No open buy orders to cancel.' : `Cancelled ${n} buy order${n === 1 ? '' : 's'}.`, 'ok');
            load();
          } finally { busyRef.current = false; setBusy(false); }
        }
      }, h(LineIcon, { name: 'close' }), counts.PAUSED > 0 ? 'Cancel all open' : 'Cancel all active'),
      orders.length > 0 && h('a', {
        className: 'btn btn-ghost btn-sm',
        // Honour the active filter chip — same parity as the wallet
        // CSV ?month= filter. ALL bypasses the param so the URL stays
        // a valid bookmark for "give me everything." The backend tolerates
        // unknown / blank values, so this never 400s.
        href: filter && filter !== 'ALL'
          ? `/api/buy-orders/export.csv?status=${encodeURIComponent(filter)}`
          : '/api/buy-orders/export.csv',
        title: filter && filter !== 'ALL'
          ? `Download buy orders with status ${filter} as CSV`
          : 'Download every buy order (ACTIVE + FILLED + CANCELLED) as CSV'
      }, csvLabel())
    ),
    filtered.length === 0
      ? h('div', { className: 'empty-inline acct-empty' },
          h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } }, `No ${filter.toLowerCase()} buy orders.`),
          // The last active order was just paused (or the last paused one
          // resumed): say where it went instead of letting it vanish.
          elsewhere && h('div', { className: 'empty-state-sub' }, counts[elsewhere] === 1
            ? `Your ${elsewhere.toLowerCase()} buy order is under ${elsewhereLabel}.`
            : `Your ${counts[elsewhere]} ${elsewhere.toLowerCase()} buy orders are under ${elsewhereLabel}.`),
          elsewhere && h('button', { className: 'btn btn-ghost', onClick: (e) => { focusPastOnUnmount(e.currentTarget, '.buyorder-list .buyorder-row button'); setFilter(elsewhere); } },
            `Show ${elsewhere.toLowerCase()} order${counts[elsewhere] === 1 ? '' : 's'}`))
      : h('div', { className: 'buyorder-list' },
          filtered.map(o => h('div', { key: o.id, className: `buyorder-row ${(o.status || '').toLowerCase()}` },
            h('div', { className: 'acct-thumb plate', 'aria-hidden': 'true' }, h(ItemImage, { item: { name: o.itemName || o.category || 'Item', category: o.category, imageUrl: o.itemImageUrl }, alt: '', variant: 'mini' })),
            h('div', { className: 'buyorder-main' },
              h('div', { className: 'buyorder-title' }, o.itemName || ((o.category || 'Any') + ' · ' + (o.rarity || 'any rarity'))),
              // Where the order stands, then the quiet facts about it.
              h('div', { className: 'buyorder-sub' },
              // Queue-position chip — "#1 in queue" is green (next to
              // fill), "#2" amber, deeper muted. Silent for basket
              // (no-item) orders and non-ACTIVE rows per the controller
              // contract. The engine ranks by maxPrice DESC + createdAt
              // ASC so this is the real position, not a heuristic.
              o.queuePosition != null && (() => {
                const q = o.queuePosition;
                const color = q <= 1 ? 'var(--green)'
                            : q <= 3 ? 'var(--warn)'
                            :          'var(--text-muted)';
                return h('span', {
                  style: { color, fontWeight: 650 },
                  title: q === 1
                    ? 'You are first in line — the next matching listing fills your order'
                    : `${q - 1} other buyer${q - 1 === 1 ? ' is' : 's are'} ahead of you for this item. Raise your max price or wait for them to fill.`
                }, '#' + q + ' in queue');
              })(),
              // Floor gap — how close is this order to matching?
              // Negative (order ≥ floor) is green ("should match"),
              // small positive is amber, large positive is muted.
              // Null (no itemId, e.g. category-only orders) hides.
              // Only an open order can still match; a filled, cancelled or
              // expired row read "Floor $X · above floor" in green.
              (o.status === 'ACTIVE' || o.status === 'PAUSED') && o.currentFloor != null && o.floorGap != null && (() => {
                const gap = parseFloat(o.floorGap);
                const floor = parseFloat(o.currentFloor);
                const pct = floor > 0 ? Math.round((gap / floor) * 100) : 0;
                let color = 'var(--text-muted)';
                let label;
                if (gap < 0) {
                  color = 'var(--green)';
                  label = 'above floor';
                } else if (gap === 0) {
                  color = 'var(--green)';
                  label = '= floor';
                } else if (pct <= 10) {
                  color = 'var(--warn)';
                  label = pct + '% below';
                } else {
                  label = pct + '% below';
                }
                return h('span', {
                  style: { color },
                  title: `Current floor ${fmt(floor)} · gap ${fmt(gap)}`
                }, 'Floor ' + fmt(floor) + ' · ' + label);
              })()
              ),
              h('div', { className: 'buyorder-sub' },
                h('span', null, 'Qty ', h('strong', null, o.quantity), ' / ', o.originalQuantity),
                h('span', null, timeAgo(o.createdAt)),
              // Batch 655 — auto-expire countdown chip. Buy orders are
              // swept 30 days after their last `updatedAt` (batch 286).
              // Surface the remaining runway so users can see whether
              // they need to bump the order (which resets updatedAt via
              // the existing edit path) or accept the sweep. Silent on
              // non-ACTIVE rows and when we don't have updatedAt.
              o.status === 'ACTIVE' && o.updatedAt && (() => {
                const msLeft = (o.updatedAt + 30 * 24 * 3600 * 1000) - Date.now();
                if (msLeft <= 0) return null;  // sweep will pick it up any cycle
                const days = Math.floor(msLeft / (24 * 3600 * 1000));
                let color = 'var(--text-muted)';
                if (days <= 2) color = 'var(--red)';
                else if (days <= 7) color = 'var(--warn)';
                return h('span', {
                  style: { color, fontWeight: days <= 7 ? 650 : 400 },
                  title: `Auto-expires at ${new Date(o.updatedAt + 30 * 24 * 3600 * 1000).toLocaleString()}. Edit the order to reset the 30-day clock.`
                }, 'Auto-expires in ',
                   // The last day read "0d"; show hours there instead.
                   days >= 1 ? days + 'd' : Math.max(1, Math.floor(msLeft / 3_600_000)) + 'h');
              })()
              )
            ),
            h('div', { className: 'buyorder-price' },
              h('div', { className: 'buyorder-cap' }, '≤ ' + fmt(o.maxPrice)),
              h('span', { className: `acct-tag ${o.status === 'ACTIVE' ? 'ok' : o.status === 'PAUSED' ? 'warn' : ''}` },
                  ({ ACTIVE: 'Active', PAUSED: 'Paused', FILLED: 'Filled', CANCELLED: 'Cancelled', EXPIRED: 'Expired' })[o.status] || o.status)
            ),
              // Edit panel — visible when the user pressed Edit. Two
              // compact inputs for maxPrice + quantity, save/cancel
              // buttons. Live-reloads the row on save so the queue
              // chip re-ranks with the new price.
              (o.status === 'ACTIVE' || o.status === 'PAUSED') && editing === o.id && h('div', { className: 'buyorder-edit' },
                h('label', { style: EDIT_LABEL }, 'Max price per item in USD', h('input', {
                  className: 'price-input',
                  style: { width: 80, padding: '4px 6px' },
                  type: 'text', step: '0.01', min: '0.01',
                  inputMode: 'decimal',
                  // Buy orders are priced in USD (like the offer forms), so
                  // say so: the row beside it may read in another currency.
                  'aria-label': 'New max price per item in USD',
                  autoFocus: true,
                  value: editMax, onChange: e => setEditMax(e.target.value),
                  onKeyDown: e => {
                    if (e.key === 'Enter') { e.preventDefault(); if (!busy) saveEdit(o); }
                    else if (e.key === 'Escape') { e.preventDefault(); if (!busyRef.current) cancelEdit(); }
                  },
                  placeholder: 'Max USD',
                  title: 'New max price per item, in USD'
                })),
                h('label', { style: EDIT_LABEL }, 'Quantity', h('input', {
                  className: 'price-input',
                  style: { width: 52, padding: '4px 6px' },
                  type: 'number', step: '1', min: '1',
                  inputMode: 'numeric',
                  'aria-label': 'New quantity',
                  value: editQty, onChange: e => setEditQty(e.target.value),
                  onKeyDown: e => {
                    if (e.key === 'Enter') { e.preventDefault(); if (!busy) saveEdit(o); }
                    else if (e.key === 'Escape') { e.preventDefault(); if (!busyRef.current) cancelEdit(); }
                  },
                  placeholder: 'Qty',
                  title: "Remaining quantity (can't exceed what's still unfilled)"
                })),
                h('button', { className: 'buy-btn btn-sm', 'aria-disabled': busy ? 'true' : undefined, onClick: () => saveEdit(o) }, 'Save'),
                h('button', { className: 'btn btn-ghost btn-sm', disabled: busy, onClick: cancelEdit, 'aria-label': 'Cancel edit' }, 'Cancel')
              ),
              // Edit + Bump + Cancel buttons — only shown while the order
              // still has remaining fillable quantity AND no edit is
              // open for another row. Fills / cancels terminate the row
              // so the buttons hide.
              (o.status === 'ACTIVE' || o.status === 'PAUSED') && editing !== o.id && h('div', { className: 'buyorder-actions' },
                // Batch 857 — "Bump" one-click: resets the 30-day auto-
                // expire clock without opening the edit flow. Only
                // surfaces when the order is within 7 days of auto-
                // expiring (i.e. the amber/red chip is already showing)
                // so it doesn't add noise to orders with plenty of
                // runway. Calls the existing /api/buy-orders/{id} PUT
                // with an empty body — the service bumps updatedAt
                // regardless of whether fields changed.
                o.status === 'ACTIVE' && o.updatedAt && (() => {
                  const msLeft = (o.updatedAt + 30 * 24 * 3600 * 1000) - Date.now();
                  if (msLeft <= 0 || msLeft > 7 * 24 * 3600 * 1000) return null;
                  return h('button', {
                    className: 'btn btn-ghost btn-sm',
                    style: { color: 'var(--warn)' },
                    disabled: busy,
                    title: 'Reset the 30-day auto-expire clock — keeps this order active without changing price or quantity.',
                    onClick: async () => {
                      // Same latch as Edit and Pause: busy lags a re-render.
                      if (busyRef.current) return;
                      busyRef.current = true;
                      setBusy(true);
                      try {
                        const { bumpBuyOrder } = await import('./api.js');
                        const res = await bumpBuyOrder(o.id);
                        if (res && (res.error || res.code)) {
                          toast(res.message || res.error || 'Could not bump buy order', 'err');
                          load();
                          return;
                        }
                        load();
                        // Batch 913 — cite which order + the new expiry
                        // window so the user sees exactly what they bumped.
                        // Match the buy-order toast family from batch 910.
                        toast(`Buy order for "${o.itemName || 'item'}" bumped — 30-day clock restarted.`, 'ok');
                      } finally { busyRef.current = false; setBusy(false); }
                    }
                  }, 'Bump');
                })(),
                h('button', {
                  className: 'btn btn-ghost btn-sm',
                  ref: (el) => { if (el) editBtnRefs.current[o.id] = el; else delete editBtnRefs.current[o.id]; },
                  disabled: busy, onClick: () => startEdit(o),
                  // Every row's buttons otherwise read the same to a screen reader.
                  'aria-label': `Edit buy order for ${o.itemName || 'item'}`,
                  title: 'Adjust your max price or remaining quantity'
                }, h(LineIcon, { name: 'pencil' }), 'Edit'),
                h('button', {
                  className: 'btn btn-ghost btn-sm',
                  // aria-disabled keeps focus on the button while it saves;
                  // togglePause's busyRef latch already ignores repeat clicks.
                  'aria-disabled': busy ? 'true' : undefined, onClick: () => togglePause(o),
                  'aria-label': `${o.status === 'PAUSED' ? 'Resume' : 'Pause'} buy order for ${o.itemName || 'item'}`,
                  title: o.status === 'PAUSED'
                    ? 'Turn this order back on. It can buy right away if a listing is already at or under your max.'
                    : 'Stop this order from buying without deleting it. Resume it any time.'
                }, h(LineIcon, { name: o.status === 'PAUSED' ? 'play' : 'pause' }), o.status === 'PAUSED' ? 'Resume' : 'Pause'),
                h('button', {
                  className: 'btn btn-danger btn-sm',
                  disabled: busy,
                  'aria-label': `Cancel buy order for ${o.itemName || 'item'}`,
                  onClick: () => cancelOrder(o)
                }, h(LineIcon, { name: 'close' }), 'Cancel')
              )
          ))
        )
  );
}

/** The 2FA secret as a QR code. Always dark on white: scanners need it. */
function TwofaQr({ url }) {
  const qr = useMemo(() => (url ? qrPath(url) : null), [url]);
  if (!qr) return null;
  return h('svg', {
    className: 'twofa-qr', viewBox: `0 0 ${qr.size} ${qr.size}`, shapeRendering: 'crispEdges',
    role: 'img', 'aria-label': 'QR code for your authenticator app'
  },
    h('rect', { width: qr.size, height: qr.size, fill: '#fff' }),
    h('path', { d: qr.d, fill: '#000' }));
}

function ProfileAutoBidsTab() {
  // Shows EVERY live bid (WINNING + OUTBID, both MANUAL and AUTO). The tab
  // name is "Auto-Bids" historically but the view now covers all live
  // bids since users without auto-raise set still want to see which
  // auctions they're in. Cancel-auto-raise only shows on AUTO rows.
  // Sub-tab switch (batch 361): Active (WINNING + OUTBID) vs Past
  // (WON / LOST / CANCELLED). Past rows don't show cancel-auto since
  // those auctions are already settled.
  const [subtab, setSubtab] = useState('active');
  const [bids, setBids] = useState(null);
  // A failed /api/bids/my-active fetch must surface a Retry affordance, NOT
  // read as "No active bids" — these are LIVE auction positions (potential
  // liability if you're winning); a false-empty on a 500 hides your exposure.
  // Mirrors the ProfileListingsTab err/aliveRef pattern. Scoped to the active
  // sub-tab; the Past tab already degrades to [] which is acceptable for
  // settled history.
  const [err, setErr] = useState(false);
  const aliveRef = useRef(true);
  const [past, setPast] = useState(null);  // null = loading, false = the load failed
  const [busy, setBusy] = useState(false);
  // Date-range filter for bids CSV export — passes through to
  // /api/profile/bids.csv as ?from=&to= so a quarterly slice can be
  // downloaded for accounting reconciliation.
  const [bidsDateFrom, setBidsDateFrom] = useState(null);
  const [bidsDateTo,   setBidsDateTo]   = useState(null);
  const load = useCallback(async () => {
    setErr(false);
    try {
      // Raw fetch (not fetchActiveBids, which swallows non-2xx into []) so a
      // server error surfaces the Retry card instead of a false "No active
      // bids". Refresh-in-place (no setBids(null)) so post-cancel reloads
      // don't flash a spinner over the live rows.
      const res = await fetch('/api/bids/my-active', { credentials: 'same-origin' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (!aliveRef.current) return;
      setBids(Array.isArray(data) ? data : []);
    } catch (_) { if (aliveRef.current) setErr(true); }
  }, []);
  const loadPast = useCallback(async () => {
    try {
      const { fetchPastBids } = await import('./api.js');
      const rows = await fetchPastBids();
      setPast(Array.isArray(rows) ? rows : false);
    } catch (_) { setPast(false); }
  }, []);
  useEffect(() => {
    aliveRef.current = true;
    load();
    return () => { aliveRef.current = false; };
  }, [load]);
  useEffect(() => { if (subtab === 'past' && past === null) loadPast(); }, [subtab, past, loadPast]);
  const autoBidsCount = (bids || []).filter(b => b.kind === 'AUTO').length;
  // Only the leader's bid is raised; an outbid cap waits, but can be cancelled.
  const autoRaising = (bids || []).filter(b => b.kind === 'AUTO' && b.status === 'WINNING').length;
  const cancelOne = async (b) => {
    // Batch 886 — name the auction in the confirm + toast instead of
    // a bare "listing #23". Users with multiple auto-bids across
    // different auctions get concrete visual anchor for what they're
    // about to cancel.
    const label = b.itemName ? `"${b.itemName}"` : `listing #${b.listingId}`;
    if (!await askConfirm({
      title: `Stop auto-raising on ${label}?`, body: `Your current bid (${fmt(b.amount)}) stays live.`,
      confirmLabel: 'Stop auto-raising', cancelLabel: 'Keep auto-raising', danger: true
    })) return;
    setBusy(true);
    try {
      const res = await cancelAutoBid(b.id);
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Could not cancel auto-bid', 'err'); return; }
      load();
      toast(`Auto-bid on ${label} cancelled. Current bid (${fmt(b.amount)}) still live.`, 'ok');
    } finally { setBusy(false); }
  };
  const cancelAll = async () => {
    if (autoBidsCount === 0) return;
    if (!await askConfirm({
      title: `Stop auto-raising on all ${autoBidsCount} active auto-bids?`, body: 'Your current bid amounts stay live.',
      confirmLabel: 'Stop auto-raising', cancelLabel: 'Keep auto-raising', danger: true
    })) return;
    const count = autoBidsCount;
    setBusy(true);
    try {
      const res = await cancelAllAutoBids();
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Could not cancel auto-bids', 'err'); return; }
      load();
      // Batch 911 — include the count + remind the user that their
      // current bids stay live. Matches the cancelOne toast style above
      // (batch 886) so bulk cancel isn't the odd one out.
      toast(`${count} auto-bid${count === 1 ? '' : 's'} cancelled. Your current bids stay live.`, 'ok');
    } finally { setBusy(false); }
  };
  const pickSubTab = (() => {
    const TABS = ['active', 'past'];
    const onKey = (e) => {
      if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
      e.preventDefault();
      const idx = TABS.indexOf(subtab);
      let n = idx;
      if (e.key === 'ArrowRight' || e.key === 'End') n = TABS.length - 1;
      else if (e.key === 'ArrowLeft' || e.key === 'Home') n = 0;
      setSubtab(TABS[n]);
      e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
    };
    return h('div', { style: { display: 'flex', gap: 6 }, role: 'tablist', 'aria-label': 'Bids filter' },
      h('button', {
        className: `offer-tab ${subtab === 'active' ? 'active' : ''}`,
        role: 'tab',
        'aria-selected': subtab === 'active',
        tabIndex: subtab === 'active' ? 0 : -1,
        onKeyDown: onKey,
        onClick: () => setSubtab('active')
      }, 'Active', bids && bids.length > 0 ? h('span', { className: 'filter-count', style: { marginLeft: 6 } }, bids.length) : null),
      h('button', {
        className: `offer-tab ${subtab === 'past' ? 'active' : ''}`,
        role: 'tab',
        'aria-selected': subtab === 'past',
        tabIndex: subtab === 'past' ? 0 : -1,
        onKeyDown: onKey,
        onClick: () => setSubtab('past')
      }, 'Past', past && past.length > 0 ? h('span', { className: 'filter-count', style: { marginLeft: 6 } }, past.length) : null)
    );
  })();
  const subTabPicker = h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 } }, pickSubTab,
    subtab === 'active' && autoBidsCount > 0 && h('button', {
      className: 'btn btn-danger btn-sm',
      disabled: busy,
      // Disabled while busy and gone once no auto-bid is left; land on the selected tab, not <body>.
      onClick: (e) => { focusPastOnUnmount(e.currentTarget, '.profile-tab[role="tab"][aria-selected="true"]'); cancelAll(); }
    }, 'Stop all auto-raises'));

  // ── Past sub-tab (batch 361) ───────────────────────────────────
  if (subtab === 'past') {
    if (past === null) return h('div', null, subTabPicker, h('div', { className: 'spinner' }));
    if (past === false) return h('div', null, subTabPicker, h(LoadFailedNote, {
      testId: 'past-bids-failed', text: "Couldn't load your past bids.",
      onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); setPast(null); }
    }));
    if (past.length === 0) return h('div', null, subTabPicker,
      h('div', { className: 'empty-inline acct-empty' },
        h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
        h('div', { className: 'empty-state-title' },
          'No past bids yet'),
        h('div', { className: 'empty-state-sub' },
          "Settled auctions you bid on — won and lost — land here with win-rate + spend stats. Place a bid on any active auction to get started."),
        // Batch 915 — concrete CTA so a fresh bidder has one click to
        // the auctions they can bid on right now. Matches the empty-
        // state pattern from batches 914 / 901 / 900.
        h('div', { style: { display: 'flex', gap: 10, justifyContent: 'flex-start', flexWrap: 'wrap' } },
          h('a', {
            className: 'btn btn-accent',
            href: '/market?type=AUCTION'
          }, 'Browse live auctions →')
        )
      ));
    // Batch 856 — Past bids win-rate + spend summary. Analytics the
    // user would otherwise compute by scrolling + hand-summing. Win-
    // rate is the fraction of settled rows where status === WON.
    // Total spent = sum of `amount` over WON rows (what actually came
    // out of the wallet when you won). Lost-bid-sum = sum over LOST
    // rows (what you were willing to spend but got outbid).
    const wonRows    = past.filter(b => b.status === 'WON');
    const lostRows   = past.filter(b => b.status === 'LOST');
    const wonSpend   = wonRows.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
    const lostBids   = lostRows.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
    const settled    = wonRows.length + lostRows.length;
    const winRate    = settled > 0 ? Math.round((wonRows.length / settled) * 100) : null;
    return h('div', null, subTabPicker,
      past.length > 0 && h('div', {
        role: 'region',
        'aria-label': 'Past bids summary',
        className: 'acct-note', style: { display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }
      },
        winRate != null && h('span', {
          title: `${wonRows.length} won / ${settled} settled (CANCELLED auctions excluded from the denominator).`
        },
          h('strong', { style: { color: winRate >= 50 ? 'var(--green)' : 'var(--text)' } }, winRate, '%'),
          ' win rate (', wonRows.length, '/', settled, ')'
        ),
        wonSpend > 0 && h('span', {
          title: 'Total sum of winning-bid amounts across every auction you won. Actually debited from the wallet at settlement.'
        },
          'Spent on wins: ', h('strong', { style: { color: 'var(--text)' } }, fmt(wonSpend))
        ),
        lostBids > 0 && h('span', {
          style: { marginLeft: 'auto' },
          title: 'Sum of bid amounts on auctions you lost — what you were willing to spend but got outbid. No money changed hands; this is just a "missed" opportunity gauge.'
        },
          'Lost bids: ', h('strong', { style: { color: 'var(--text-muted)' } }, fmt(lostBids))
        )
      ),
      h('div', { style: { fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 } },
        `${past.length} settled auction bid${past.length === 1 ? '' : 's'} · capped at the 100 most recent`),
      h('table', { className: 'db-table db-table--list' },
        h('thead', null, h('tr', null,
          h('th', null, 'ID'), h('th', null, 'Listing'),
          h('th', { className: 'center' }, 'Outcome'),
          h('th', { className: 'right' }, 'Your bid'),
          h('th', { className: 'right' }, 'Final'),
          h('th', { className: 'right' }, 'Bid at')
        )),
        h('tbody', null, past.map(b => {
          const statusStyle = b.status === 'WON' ? { tone: 'ok', label: 'Won' }
            : b.status === 'LOST' ? { tone: 'bad', label: 'Lost' } : { tone: '', label: 'Cancelled' };
          return h('tr', { key: b.id, className: 'db-row' },
            h('td', { className: 'db-rank' }, '#' + b.id),
            h('td', { className: 'acct-item-cell' }, h('div', { className: 'acct-thumb plate', 'aria-hidden': 'true' }, h(ItemImage, { item: { name: b.itemName || 'Item', imageUrl: b.itemImageUrl }, alt: '', variant: 'mini' })), h('a', {
              // ?listing= opens the auction this bid is on, not the item's first one.
              href: '/item/' + (b.itemId || '') + (b.itemId && b.listingId ? '?listing=' + b.listingId : ''),
              onClick: e => { if (!b.itemId) e.preventDefault(); },
              className: 'acct-rowlink'
            }, b.itemName || ('Listing #' + b.listingId))),
            h('td', { className: 'center' },
              h('span', {
                className: 'acct-tag ' + statusStyle.tone
              }, statusStyle.label)
            ),
            h('td', { className: 'right db-mono', 'data-label': 'Your bid' }, fmt(b.amount)),
            h('td', { className: 'right db-mono', 'data-label': 'Final' }, b.listingCurrentBid != null ? fmt(b.listingCurrentBid) : '—'),
            h('td', { className: 'right', 'data-label': 'Bid at', style: { fontSize: 13, color: 'var(--text-muted)' } },
              timeAgo(b.createdAt))
          );
        }))
      )
    );
  }

  // ── Active sub-tab (existing behaviour) ────────────────────────
  if (err) return h('div', null, subTabPicker, h(LoadFailed, { title: "Couldn't load your bids",
    text: "Something went wrong fetching your live bids. Your auction positions are unaffected — check your connection and try again.",
    onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); load(); } }));
  if (bids === null) return h('div', null, subTabPicker, h('div', { className: 'spinner' }));
  if (bids.length === 0) return h('div', null, subTabPicker, h('div', { className: 'empty-inline acct-empty' },
    h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
    h('div', { className: 'empty-state-title' },
      'No active bids'),
    h('div', { className: 'empty-state-sub' },
      'Place a bid on any auction to see it here. Set an auto-bid cap and we raise your bid for you when someone outbids you, up to that cap.'),
    // Batch 837 — URL param is `type`, not `listingType` (batch 812
    // mirroring). Old link landed on an unfiltered grid.
    h('a', { className: 'btn btn-accent', href: '/market?type=AUCTION' }, 'Browse auctions →')
  ));
  // Batch 854 — Active Bids capital-exposure summary, parallel to the
  // Buy Orders strip (batch 853). Auctions don't pre-lock wallet
  // balance, so a user with multiple WINNING bids could owe the
  // combined total if all of them close with them as the top bidder.
  // Surfacing this up-front lets the user see their downside without
  // scrolling through rows and hand-summing.
  const winningSum = heldOnBids(bids);
  const outbidSum = bids
    .filter(b => b.status === 'OUTBID')
    .reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
  // Max exposure — if every auction runs up to the auto-raise cap, or
  // the user's manual bid if they haven't set a cap. Only meaningful
  // for auctions where the user is either WINNING or actively re-
  // bidding (OUTBID), so we cap at those two.
  const maxExposure = bids
    .filter(b => b.status === 'WINNING' || b.status === 'OUTBID')
    .reduce((sum, b) => {
      const max = parseFloat(b.maxAmount);
      const cur = parseFloat(b.amount);
      return sum + (Number.isFinite(max) && max > 0 ? max : (Number.isFinite(cur) ? cur : 0));
    }, 0);
  return h('div', null, subTabPicker,
    bids.length > 0 && h('div', {
      role: 'region',
      'aria-label': 'Active bids capital summary',
      className: 'acct-note', style: { display: 'flex', gap: '4px 24px', alignItems: 'center', flexWrap: 'wrap' }
    },
      winningSum > 0 && h('span', {
        style: { color: 'var(--text-muted)' },
        title: 'Held from your balance for the auctions you lead: your auto-bid cap, or your bid when you set none. The Wallet page shows the same amount.'
      },
        h('strong', { style: { color: 'var(--green)' } }, fmt(winningSum)),
        ` held for ${bids.filter(b => b.status === 'WINNING').length} you're winning`
      ),
      outbidSum > 0 && h('span', {
        style: { color: 'var(--text-muted)' },
        title: 'Sum of your last bids on auctions where you have since been outbid. Counter-bid or walk away.'
      },
        h('strong', { style: { color: 'var(--warn)' } }, fmt(outbidSum)),
        ` bid on ${bids.filter(b => b.status === 'OUTBID').length} where you're outbid`
      ),
      maxExposure > 0 && h('span', {
        style: { color: 'var(--text-muted)' },
        title: 'The most you could pay if you win every auction you are in: your auto-bid cap, or your bid when you set none.'
      },
        'Most you could pay: ', h('strong', { style: { color: 'var(--text)' } }, fmt(maxExposure))
      )
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 } },
      h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } },
        `${bids.length} active bid${bids.length === 1 ? '' : 's'}` +
        (autoRaising > 0 ? ` · ${autoRaising} auto-raising` : '')),
      h('div', { style: { flex: 1 } }),
      h(DateRangeFilter, {
        from: bidsDateFrom,
        to:   bidsDateTo,
        onChange: ({ from, to }) => { setBidsDateFrom(from); setBidsDateTo(to); }
      }),
      h('a', {
        className: 'btn btn-ghost btn-sm',
        style: { margin: 0 },
        href: appendDateRange('/api/profile/bids.csv', bidsDateFrom, bidsDateTo),
        title: 'Download every bid you have placed as a CSV file, or only the dates picked here.'
      }, csvLabel())
    ),
    h('table', { className: 'db-table db-table--list' },
      h('thead', null, h('tr', null,
        h('th', null, 'ID'), h('th', null, 'Listing'),
        h('th', { className: 'center' }, 'State'),
        h('th', { className: 'right' }, 'Your bid'),
        h('th', { className: 'right' }, 'Current'),
        h('th', { className: 'right' }, 'Max'),
        h('th', { className: 'right' }, 'Ends'),
        autoBidsCount > 0 && h('th', { className: 'right' }, '')
      )),
      h('tbody', null, bids.map(b => h('tr', { key: b.id, className: 'db-row' },
        h('td', { className: 'db-rank' }, '#' + b.id),
        h('td', { className: 'acct-item-cell' }, h('div', { className: 'acct-thumb plate', 'aria-hidden': 'true' }, h(ItemImage, { item: { name: b.itemName || 'Item', imageUrl: b.itemImageUrl }, alt: '', variant: 'mini' })),
          h('a', {
          // ?listing= opens the auction this bid is on, not the item's first one.
              href: '/item/' + (b.itemId || '') + (b.itemId && b.listingId ? '?listing=' + b.listingId : ''),
          onClick: e => { if (!b.itemId) e.preventDefault(); },
          className: 'acct-rowlink',
          title: 'View item detail + auction panel'
        }, b.itemName || ('Listing #' + b.listingId))),
        h('td', { className: 'center' },
          h('span', {
            className: 'acct-tag ' + (b.status === 'WINNING' ? 'ok' : 'warn')
          }, b.status === 'WINNING' ? 'Winning' : '↑ Outbid'),
          b.kind === 'AUTO' && h('span', {
            className: 'acct-tag', style: { marginLeft: 4 }
          }, 'AUTO')
        ),
        h('td', { className: 'right db-mono accent', 'data-label': 'Your bid' }, fmt(b.amount)),
        h('td', {
          className: 'right db-mono',
          'data-label': 'Current',
          style: { color: b.status === 'WINNING' ? 'var(--text-primary)' : 'var(--red)' },
          title: b.status === 'WINNING'
            ? "You're the current top bid"
            : `Top bid is ahead by ${fmt((parseFloat(b.listingCurrentBid) || 0) - (parseFloat(b.amount) || 0))}`
        }, b.listingCurrentBid != null ? fmt(b.listingCurrentBid) : fmt(b.amount)),
        h('td', { className: 'right db-mono', 'data-label': 'Max' }, fmt(b.maxAmount || b.amount)),
        h('td', {
          className: 'right',
          'data-label': 'Ends',
          style: { fontSize: 13, color: 'var(--text-muted)', whiteSpace: 'nowrap' },
          title: b.listingExpiresAt ? `Auction closes ${new Date(b.listingExpiresAt).toLocaleString()}` : 'Unknown end time'
        },
          (() => {
            if (!b.listingExpiresAt) return timeAgo(b.createdAt);
            const ms = b.listingExpiresAt - serverNow();
            if (ms <= 0) return 'Ended';
            const s = Math.floor(ms / 1000);
            const d = Math.floor(s / 86400);
            const hr = Math.floor((s % 86400) / 3600);
            const mn = Math.floor((s % 3600) / 60);
            if (d > 0) return `${d}d${hr ? ` ${hr}h` : ''}`;
            if (hr > 0) return `${hr}h ${mn}m`;
            return `${mn}m`;
          })()
        ),
        autoBidsCount > 0 && h('td', { className: 'right' },
          // Only AUTO rows have a cancellable auto-raise; MANUAL rows
          // have nothing to stop — their bid is final. A Stop button on
          // MANUAL rows would 400 on the server's cancelAutoBid guard.
          b.kind === 'AUTO' && h('button', {
            className: 'btn btn-ghost btn-sm',
            disabled: busy,
            onClick: () => cancelOne(b),
            title: "Stop raising this bid for you. Your current bid stays."
          }, 'Stop auto')
        )
      )))
    )
  );
}

function ProfileTradesTab({ me, privacy }) {
  // Real escrow-state trades via /api/trades. Replaces the old "list every
  // PURCHASE/SALE transaction" behaviour — those are in Transactions tab now.
  // Each row shows the full state machine and only renders the button that
  // applies to the viewing user (seller-accept, seller-sent, buyer-confirm,
  // dispute, cancel).
  const [trades, setTrades] = useState(null);
  // True row count on the server — populated from X-Total-Count so the
  // Trades tab can render "Showing most recent 200 of N" once a user
  // crosses the TRADE_LIST_CAP (200) display cap. Null until the first
  // fetch resolves so the banner doesn't flash on initial render.
  const [tradesTotal, setTradesTotal] = useState(null);
  // A failed /api/trades fetch must surface a Retry affordance, NOT read as
  // "no trades" — these are live escrow positions (a buyer awaiting delivery,
  // a seller awaiting confirm, a dispute deadline). A false-empty on an HTTP
  // 500 could make a user miss an escrow-action window. Mirrors the
  // ProfileListingsTab err/aliveRef pattern.
  const [err, setErr] = useState(false);
  const aliveRef = useRef(true);
  const [busy, setBusy]     = useState(false);
  // The state chip and search are kept in the URL (?state/?find, effect
  // below) so Back from a trade's item or stall lands on the same list.
  const [filter, setFilter] = useState(() => {
    try {
      const f = (new URLSearchParams(window.location.search).get('state') || '').toUpperCase();
      return ['OPEN','PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM','VERIFIED','DISPUTED','CANCELLED'].includes(f) ? f : 'ALL';
    } catch (_) { return 'ALL'; }
  });
  // Per-30s tick so the trade-row countdown chips ("⏱ Xh left") actually
  // advance. Without it they freeze at whatever Date.now() returned on
  // the last load() / visibilitychange and can read a stale "1h left"
  // long after the deadline passed — 30s granularity is plenty for the
  // hour/day labels the chips render.
  const [nowTick, setNowTick] = useState(serverNow());
  useEffect(() => {
    const id = setInterval(() => setNowTick(serverNow()), 30_000);
    return () => clearInterval(id);
  }, []);
  // "Collapse active" toggle per CSFloat Visual Manual §29 — hides the
  // three PENDING_* states so a user auditing settled trades doesn't
  // scroll past their active escrow rows. Persisted in localStorage so
  // the preference sticks across sessions.
  const [collapseActive, setCollapseActive] = useState(() => {
    try { return localStorage.getItem('sb_trade_collapse_active') === '1'; }
    catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('sb_trade_collapse_active', collapseActive ? '1' : '0'); } catch (_) {}
  }, [collapseActive]);
  // Role filter alongside the state filter — buyer-side and seller-
  // side trades have very different action requirements (confirm
  // vs. accept+send), and a heavy seller with dozens of pending
  // trades often only cares about their side. Persists to
  // localStorage so a seller doesn't have to re-flip it every visit.
  const [roleFilter, setRoleFilter] = useState(() => {
    try { return localStorage.getItem('sb_trade_role') || 'all'; }
    catch { return 'all'; }
  });
  const setRole = (v) => {
    setRoleFilter(v);
    try { localStorage.setItem('sb_trade_role', v); } catch (_) {}
  };
  // A bell deep link must land on a visible row: the saved role filter or
  // "Collapse active" would otherwise hide it and the click does nothing.
  const revealTrade = (id) => {
    const t = (trades || []).find(x => x.id === id);
    if (!t) return;
    const pending = ['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM'].includes(t.state);
    if (collapseActive && pending) setCollapseActive(false);
    if (filter !== 'ALL') setFilter('ALL');
    if (roleFilter !== 'all') setRole('all');
    setTradeSearch('');
    setTradeDateFrom(null);
    setTradeDateTo(null);
  };
  // Search box for the trade list (batch 374). Case-insensitive match
  // against item name + counterparty display. Helpful when a user with
  // 100+ historical trades needs to find "that hat I sold last month."
  const [tradeSearch, setTradeSearch] = useState(() => {
    try { return (new URLSearchParams(window.location.search).get('find') || '').slice(0, 100); } catch (_) { return ''; }
  });
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const put = (k, v) => { if (v) qs.set(k, v); else qs.delete(k); };
      put('state', filter !== 'ALL' ? filter.toLowerCase() : '');
      put('find', tradeSearch.trim() ? tradeSearch : '');
      const next = qs.toString();
      const url = window.location.pathname + (next ? '?' + next : '');
      if (url !== window.location.pathname + window.location.search) window.history.replaceState(window.history.state, '', url);
    } catch (_) { /* no URL API: the filters just are not kept */ }
  }, [filter, tradeSearch]);
  // Date-range filter — drives both the client-side row filter and the
  // CSV-export href (?from=&to= passed through to the controller). Lets
  // a user pull a quarterly slice for tax / accounting without piping a
  // full-year file through a spreadsheet filter. `to` is inclusive
  // end-of-day local time so picking Mar 31 covers "all of Mar 31."
  const [tradeDateFrom, setTradeDateFrom] = useState(null);
  const [tradeDateTo,   setTradeDateTo]   = useState(null);
  // Per-trade chat panel state: which trade's chat is open, the loaded
  // messages keyed by trade id, the draft input per trade, and the
  // send-in-flight flag. Closed by default — a user with dozens of
  // trades doesn't want every thread loading on tab open.
  const [openChat, setOpenChat] = useState(null);
  const [chatThreads, setChatThreads] = useState({});
  const [chatDraft, setChatDraft] = useState('');
  const [chatSending, setChatSending] = useState(false);
  // A quick-reply chip fills the box; the caret goes there so Enter sends it.
  const chatInputRef = useRef(null);
  const [chatErrors, setChatErrors] = useState({});
  // The thread lists oldest first in a 200px scroller: keep it pinned to
  // the newest message when it opens and when a message arrives.
  const chatScrollRef = useRef(null);
  const openChatLen = openChat != null ? (chatThreads[openChat] || []).length : 0;
  useEffect(() => {
    const el = chatScrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [openChat, openChatLen]);
  // Per-trade read generation. The 15s poll answering after the reload that
  // follows a send put the thread back without the message just sent (and
  // the draft was already cleared), which read as a lost message.
  const chatSeqRef = useRef({});
  const loadChat = async (tradeId) => {
    const seq = (chatSeqRef.current[tradeId] || 0) + 1;
    chatSeqRef.current[tradeId] = seq;
    const rows = await fetchTradeMessagesOrNull(tradeId);
    if (chatSeqRef.current[tradeId] !== seq) return;
    // A failed load is not an empty thread, and the server marked
    // nothing read, so the unread badge stays.
    if (rows === null) { setChatErrors(prev => ({ ...prev, [tradeId]: true })); return; }
    setChatErrors(prev => (prev[tradeId] ? { ...prev, [tradeId]: false } : prev));
    setChatThreads(prev => ({ ...prev, [tradeId]: rows }));
    // Fetching the thread marks it read on the server; drop the row's
    // badge too so it doesn't come back when the chat is hidden.
    setTrades(prev => Array.isArray(prev)
      ? prev.map(x => x.id === tradeId && x.unreadCount ? { ...x, unreadCount: 0 } : x)
      : prev);
  };
  // Deep-link: if the URL carries `?openChat=<id>` (set by the TRADE_MESSAGE
  // notification's path), auto-open that trade's chat panel and load the
  // thread once the trade list is in memory. Clears the param from the URL
  // afterwards so a page refresh doesn't keep reopening the same chat
  // against the user's will. Runs once per trade-load.
  useEffect(() => {
    if (!trades || trades.length === 0) return;
    try {
      const qs = new URLSearchParams(window.location.search);
      const target = qs.get('openChat');
      if (!target) return;
      const id = parseInt(target, 10);
      if (!Number.isFinite(id)) return;
      if (!trades.some(t => t.id === id)) return;  // Not a trade this user is in
      revealTrade(id);
      setOpenChat(id);
      setChatDraft(keptChat(id));
      loadChat(id);
      qs.delete('openChat');
      const next = qs.toString();
      window.history.replaceState({}, '', window.location.pathname + (next ? '?' + next : ''));
    } catch (_) {}
    // The query string is a dependency too: a bell click while already on
    // the Trades tab changes only the URL, not the number of trades.
  }, [trades?.length, window.location.search]);
  // Deep-link: `?highlight=<tradeId>` scrolls a specific trade row into
  // view and flashes it so notification click-through lands on the right
  // row instead of dumping the user at the top of a 30-trade list.
  // Batch 744. Runs once per trade-load; param scrubbed afterwards.
  useEffect(() => {
    if (!trades || trades.length === 0) return;
    try {
      const qs = new URLSearchParams(window.location.search);
      const target = qs.get('highlight');
      if (!target) return;
      const id = parseInt(target, 10);
      if (!Number.isFinite(id)) return;
      if (!trades.some(t => t.id === id)) return;
      revealTrade(id);
      // Delay by a couple of frames so the filter reset above renders
      // the row before we measure + scroll. Smooth scroll feels more
      // deliberate than an instant jump; flash uses the existing
      // `--accent` token so the color matches the site theme.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const el = document.getElementById('trade-' + id);
        if (!el) return;
        el.scrollIntoView({ block: 'center' });
        el.style.transition = 'box-shadow 0.25s ease';
        el.style.boxShadow = '0 0 0 2px var(--accent), 0 0 24px rgba(30,165,255,0.4)';
        setTimeout(() => { el.style.boxShadow = ''; }, 1800);
      }));
      qs.delete('highlight');
      const next = qs.toString();
      window.history.replaceState({}, '', window.location.pathname + (next ? '?' + next : ''));
    } catch (_) {}
    // The query string is a dependency too: a bell click while already on
    // the Trades tab changes only the URL, not the number of trades.
  }, [trades?.length, window.location.search]);
  // A message still being sent when the page went away is back in its own box.
  const keptChat = (tradeId) => keptUnsent('sb_chat_unsent', v => v.id === tradeId && v.uid === me?.id)?.text || '';
  const toggleChat = async (tradeId) => {
    if (openChat === tradeId) {
      setOpenChat(null);
      return;
    }
    setOpenChat(tradeId);
    setChatDraft(keptChat(tradeId));
    await loadChat(tradeId);
  };
  // An open chat picks up the other party's replies and read ticks
  // without being closed and reopened.
  useLiveRead(() => loadChat(openChat), openChat);
  // Synchronous latch: a quick double Enter fired two posts before the
  // `chatSending` state update landed.
  const chatSendingRef = useRef(false);
  const sendChat = async (tradeId) => {
    const body = chatDraft.trim();
    if (!body || chatSendingRef.current) return;
    chatSendingRef.current = true;
    setChatSending(true);
    try {
      const res = await sendKept('sb_chat_unsent', { id: tradeId, uid: me?.id, text: chatDraft }, () => postTradeMessage(tradeId, body));
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Message not sent', 'err'); return; }
      setChatDraft(now => unsentText(now, chatDraft));
      await loadChat(tradeId);
    } finally { chatSendingRef.current = false; setChatSending(false); }
  };
  // A message or dispute whose reply was lost turned out to be sent: show it,
  // and empty the box if it still holds those words.
  useMoneySettled((what, kept) => {
    if (openChat != null && what.startsWith(`/api/trades/${openChat}/messages `)) {
      setChatDraft(now => (writeMark(`/api/trades/${openChat}/messages`, { body: now.trim() }) === what ? '' : now));
      loadChat(openChat);
    }
    if (/\/dispute /.test(what)) {
      if (disputeTrade && what.startsWith(`/api/trades/${disputeTrade.id}/dispute `)) setDisputeTrade(null);
      load(true);
    }
    const refund = kept.sb_refund_unsent;
    if (refund && refundTrade?.id === refund.id && refundReason === refund.text) { setRefundTrade(null); setRefundReason(''); }
  });
  // Review modal state — which trade we're reviewing, current star pick,
  // comment text, and whether the submit is in flight. Null = closed.
  const [reviewTrade, setReviewTrade] = useState(null);
  const [reviewStars, setReviewStars] = useState(0);  // 0: not chosen yet
  const [reviewText,  setReviewText]  = useState('');
  const [reviewBusy,  setReviewBusy]  = useState(false);
  const [reviewErr,   setReviewErr]   = useState('');
  const [reviewDone,  setReviewDone]  = useState(false);
  // Reviews this buyer already wrote, by trade id. The trades list carries
  // no "reviewed" flag, so "Leave Review" used to open a blank 5-star form
  // on a reviewed trade and Submit silently replaced the old review.
  const [myReviews, setMyReviews] = useState({});
  useEffect(() => {
    if (!me?.id) { setMyReviews({}); return; }
    let alive = true;
    fetchMyAuthoredReviews().then(rows => {
      if (!alive || !Array.isArray(rows)) return;
      const byTrade = {};
      rows.forEach(r => { if (r && r.tradeId != null) byTrade[r.tradeId] = { rating: r.rating, comment: r.comment || '' }; });
      setMyReviews(byTrade);
    }).catch(() => {});
    return () => { alive = false; };
  }, [me?.id]);

  // Refund-request helper — fires a support ticket with the trade details
  // baked into the subject + body so the CSR queue has full context on the
  // first look. Optimistic: we don't block the UI on the reply, just flash
  // Refund-request drawer state (batch 426). Replaces the old window
  // .prompt that lost the trade context if the user fat-fingered Esc.
  // Now opens an in-modal drawer with the trade summary auto-rendered
  // + a multi-line reason textarea + an explicit submit button. Backend
  // contract is unchanged — still files a REFUND ticket via
  // createSupportTicket.
  const [refundBusy, setRefundBusy]     = useState(false);
  const [refundTrade, setRefundTrade]   = useState(null);
  // Batch 817 — inline drawer for reporting a trade counterparty.
  // Replaces the two-step window.prompt() flow (pick reason by number
  // → type context) with a proper dialog. State holds the entire
  // trade row so the drawer can render context (trade id, item,
  // counterparty name).
  // A report filed on an expired session reopens here after signing back in.
  const [reportUserTrade, setReportUserTrade] = useState(() => keptUnsent('sb_report_trade_unsent', v => v.__uid === me?.id));
  const [refundReason, setRefundReason] = useState('');
  const openRefundForTrade = (trade) => {
    setRefundTrade(trade);
    setRefundReason(keptUnsent('sb_refund_unsent', v => v.id === trade.id && v.uid === me?.id)?.text || '');
  };
  const submitRefund = async () => {
    if (!refundTrade) return;
    const trimmed = (refundReason || '').trim();
    if (!trimmed) { toast('Please describe what went wrong.', 'err'); return; }
    // Batch 1078 — synchronous re-entrancy latch. async setRefundBusy
    // alone can't stop a same-frame double-click (both handlers capture
    // refundBusy===false from the same render). Unlike Mark-Sent, this
    // submit calls createSupportTicket directly — no parent latch, no
    // confirm() to serialize it — and SupportService.create has no
    // per-trade dedupe, so a fast double-click filed TWO REFUND tickets
    // and doubled the admin/CSR bell fan-out. refundBusyRef already
    // exists (a11y close-guard, re-synced to refundBusy each render);
    // gate the submit on it too, exactly as submitReview does. Auto-
    // resets via that per-render sync after setRefundBusy(false).
    if (refundBusyRef.current) return;
    refundBusyRef.current = true;
    setRefundBusy(true);
    try {
      const trade = refundTrade;
      const dt = new Date(trade.settledAt || trade.updatedAt || trade.createdAt);
      const res = await sendKept('sb_refund_unsent', { id: trade.id, uid: me?.id, text: refundReason }, () => createSupportTicket({
        category: 'REFUND',
        subject:  `Refund request · Trade #${trade.id} · ${trade.itemName || 'item'}`,
        body:     `Trade ID: ${trade.id}\n` +
                  `Item: ${trade.itemName || '—'}\n` +
                  `Price: ${trade.price != null ? fmt(trade.price) : '—'}\n` +
                  `Settled: ${isNaN(dt.getTime()) ? '—' : dt.toISOString()}\n` +
                  `Counterparty: ${trade.counterpartyName || ('user #' + (trade.sellerUserId || trade.buyerUserId))}\n\n` +
                  `Reason from buyer:\n${trimmed}`
      }));
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || 'Could not open refund ticket.', 'err');
        return;
      }
      setRefundTrade(null); setRefundReason('');
      toast('Refund request submitted — track progress in Support.', 'ok');
    } finally { setRefundBusy(false); }
  };

  const openReview = (trade) => {
    const prev = myReviews[trade.id];
    const kept = keptUnsent('sb_trade_review_unsent', v => v.id === trade.id && v.uid === me?.id);
    setReviewTrade(trade);
    setReviewStars(kept?.stars || prev?.rating || 0);
    setReviewText(kept ? kept.text : prev ? prev.comment : '');
    setReviewErr('');
    setReviewDone(false);
  };
  const closeReview = () => {
    dropUnsent('sb_trade_review_unsent');
    setReviewTrade(null);
    setReviewErr('');
    setReviewDone(false);
  };
  // Track the success-toast → closeReview handoff timer so we can cancel
  // it on unmount / re-open. Pre-fix, the bare `setTimeout(closeReview,
  // 900)` in submitReview leaked: if the user navigated away (back/
  // forward, opened a different modal, re-opened a different trade's
  // review) inside the 900ms window, the stale timer still fired
  // closeReview later — clearing the freshly-opened reviewTrade and
  // closing the new modal out from under the reviewer. Mirrors the
  // submittedTimerRef pattern used by the Report modal above.
  const reviewCloseTimerRef = useRef(null);
  useEffect(() => () => {
    if (reviewCloseTimerRef.current) {
      clearTimeout(reviewCloseTimerRef.current);
      reviewCloseTimerRef.current = null;
    }
  }, []);
  // Batch 829 / Batch 1167 — Escape + focus management for the review
  // modal. The dialogClose callback is stable (refs hold the latest
  // busy / close fn) so useDialogA11y only mounts/unmounts when the
  // modal actually opens/closes — busy-state toggles don't tear down
  // and rebuild the trap mid-submit, which would steal focus from
  // the user's in-flight Submit button.
  const reviewPanelRef = useRef(null);
  const reviewBusyRef  = useRef(reviewBusy);
  reviewBusyRef.current = reviewBusy;
  const reviewClose = useCallback(() => {
    if (reviewBusyRef.current) return;
    dropUnsent('sb_trade_review_unsent');
    setReviewTrade(null);
    setReviewErr('');
    setReviewDone(false);
  }, []);
  useDialogA11y(reviewPanelRef, reviewClose, !!reviewTrade);
  // Batch 840 / Batch 1167 — Escape + focus management for the refund
  // drawer. Same stable-callback pattern as the review modal above.
  const refundPanelRef = useRef(null);
  const refundBusyRef  = useRef(refundBusy);
  refundBusyRef.current = refundBusy;
  const refundClose = useCallback(() => {
    if (refundBusyRef.current) return;
    dropUnsent('sb_refund_unsent');
    setRefundTrade(null);
    setRefundReason('');
  }, []);
  useDialogA11y(refundPanelRef, refundClose, !!refundTrade);
  const submitReview = async () => {
    // Submit stays focusable while busy or saved (aria-disabled), so ignore those clicks here.
    if (!reviewTrade || reviewDone) return;
    // reviewBusyRef already exists (a11y close-guard); gate the submit on it too
    // so a double-click can't POST the review twice (setReviewBusy is async).
    if (reviewBusyRef.current) return;
    if (!reviewStars) { reviewPanelRef.current?.querySelector('[role="radio"]')?.focus(); return; }
    reviewBusyRef.current = true;
    setReviewBusy(true); setReviewErr('');
    try {
      const res = await sendKept('sb_trade_review_unsent', { id: reviewTrade.id, uid: me?.id, stars: reviewStars, text: reviewText },
        () => leaveReview(reviewTrade.id, reviewStars, reviewText));
      if (res.code || res.error) {
        setReviewErr(res.message || res.error || 'Review failed');
        return;
      }
      setReviewDone(true);
      const wasEdit = !!myReviews[reviewTrade.id];
      setMyReviews(m => ({ ...m, [reviewTrade.id]: { rating: reviewStars, comment: reviewText } }));
      // Batch 890 — toast the star count + counterparty so the reviewer
      // sees explicit confirmation, not just a 900ms "done" flash. The
      // inline "done" banner still fires for the user's direct focus;
      // the toast is for users who've scrolled away from the modal by
      // the time the save lands.
      const stars = '★'.repeat(reviewStars) + '☆'.repeat(5 - reviewStars);
      const sellerName = reviewTrade.counterpartyName;
      const verb = wasEdit ? 'updated' : 'posted';
      toast(sellerName
        ? `${stars} review ${verb} for @${sellerName}.`
        : `${stars} review ${verb}.`,
        'ok');
      if (reviewCloseTimerRef.current) clearTimeout(reviewCloseTimerRef.current);
      reviewCloseTimerRef.current = setTimeout(() => {
        reviewCloseTimerRef.current = null;
        closeReview();
      }, 900);
    } finally { setReviewBusy(false); }
  };

  // Only the newest read may land: a tab-focus refresh still in flight when
  // the user accepted / marked sent answered after the post-action reload
  // and put the old step (and its Accept button) back on the row.
  const loadSeqRef = useRef(0);
  const load = useCallback(async (quiet = false) => {
    const seq = ++loadSeqRef.current;
    // quiet: a background re-read. If it fails the rows stay as they are.
    if (!quiet) setErr(false);
    try {
      // Raw fetch (not fetchTradesWithTotal, which swallows non-2xx into an
      // empty result) so a server error surfaces the Retry card instead of a
      // false "no trades". Same X-Total-Count → items.length total logic.
      // Refresh-in-place (no setTrades(null)) so the tab-focus refresh and
      // post-action reloads don't flash a spinner over the rows.
      const res = await fetch('/api/trades', { credentials: 'same-origin' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const items = await res.json();
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      const rows = Array.isArray(items) ? items : [];
      const totalHeader = res.headers.get('X-Total-Count');
      const parsed = totalHeader != null ? parseInt(totalHeader, 10) : NaN;
      setTrades(rows);
      setTradesTotal(Number.isFinite(parsed) ? parsed : rows.length);
      setErr(false);
    } catch (_) { if (!quiet && aliveRef.current && seq === loadSeqRef.current) setErr(true); }
  }, []);
  useEffect(() => {
    aliveRef.current = true;
    load();
    return () => { aliveRef.current = false; };
  }, [load]);
  // Batch 665 — tab-focus refresh. A seller watching the Trades tab
  // for a buyer-confirm (or a buyer watching for a seller-send) hates
  // having to hit F5 to see the state flip. Mirrors the wallet's
  // visibilitychange handler: cheap single fetchTrades call each time
  // the browser tab becomes visible again.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);
  // While a trade is open the other side can move it at any moment (the
  // seller accepts or sends, our bot delivers), with nothing pressed here.
  // Re-read every 10s, only then and only in a visible tab.
  const tradeOpen = (trades || []).some(t => t
    && ['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND', 'PENDING_BUYER_CONFIRM', 'DISPUTED'].includes(t.state));
  useEffect(() => {
    if (!tradeOpen) return;
    const id = setInterval(() => { if (document.visibilityState === 'visible') load(true); }, 10_000);
    return () => clearInterval(id);
  }, [tradeOpen, load]);

  // React rules-of-hooks: every hook must run on every render in the same
  // order. Previously `markSentTrade`, `confirmTrade`, and `disputeTrade`
  // were declared below the (!me)/(trades===null) early returns, so the
  // first render (trades===null → spinner) called 10 hooks and the second
  // (trades loaded → real UI) called 13 — React error #310 nuked the whole
  // Trades tab. Hoisted them to before the early return so the count is
  // stable across renders.
  const [markSentTrade, setMarkSentTrade] = useState(null);
  const tradePolicy = useTradePolicy();
  const [confirmTrade, setConfirmTrade] = useState(null);
  const [disputeTrade, setDisputeTrade] = useState(null);

  // Confirm-receipt Escape + focus management — also has to live above
  // the early returns or its hook count varies across renders and trips
  // React #310. No-ops when confirmTrade is null. Busy-guarded so a user
  // can't cancel mid-flight while tradeOp is already in progress.
  // Batch 1167 — upgraded from raw Escape handler to useDialogA11y so
  // the financially-irreversible confirm-receipt dialog now traps Tab
  // inside the modal and restores focus to the row's Confirm button on
  // close. Stable-callback pattern (busy lives in a ref) keeps the
  // trap mounted continuously across busy-state toggles.
  const confirmPanelRef = useRef(null);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const confirmClose = useCallback(() => {
    if (busyRef.current) return;
    setConfirmTrade(null);
  }, []);
  useDialogA11y(confirmPanelRef, confirmClose, !!confirmTrade);
  // Accept, Mark sent, Confirm, Cancel and Dispute swap the button that was pressed for the next
  // step's, so focus fell to the page. Once the reloaded row is drawn and
  // no longer busy, land on its next action, or on its new state line.
  const focusRowRef = useRef(null);
  useEffect(() => {
    const id = focusRowRef.current;
    if (id == null || busy) return;
    focusRowRef.current = null;
    const row = document.getElementById('trade-' + id);
    const next = row && (row.querySelector('.trade-actions .buy-btn') || row.querySelector('.trade-state'));
    if (next) { try { next.focus({ preventScroll: true }); } catch (_) {} }
  }, [trades, busy]);

  if (!me) return h(SignInNeededEmptyState, { what: 'your trades' });
  if (err) return h(LoadFailed, { title: "Couldn't load your trades",
    text: "Something went wrong fetching your trades. Your escrowed trades are safe — check your connection and try again.",
    onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); load(); } });
  if (trades === null) return h('div', { className: 'spinner' });

  const stateFiltered = (() => {
    let rows = filter === 'ALL'
      ? trades
      : filter === 'OPEN'
        // Open = not settled yet: pending or disputed. Same rule as the
        // CSV export's ?state=OPEN, so the download matches the screen.
        ? trades.filter(t => ['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM','DISPUTED'].includes(t.state))
        : trades.filter(t => t.state === filter);
    // Collapse active — drop every PENDING_* row, leaving only the
    // settled states. Only applies when the state filter isn't already
    // narrowing to a pending bucket (which would zero the list).
    if (collapseActive && (filter === 'ALL' || filter === 'VERIFIED' || filter === 'DISPUTED' || filter === 'CANCELLED')) {
      rows = rows.filter(t => !['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM'].includes(t.state));
    }
    return rows;
  })();
  // Layer the role filter over the state filter. "all" = every trade,
  // "buying" = trades where the current user is the buyer, "selling" =
  // seller. Unauthenticated callers shouldn't land here but we still
  // treat me?.id-missing as "show everything" so we don't lose the row.
  const roleFiltered = (() => {
    if (!me?.id || roleFilter === 'all') return stateFiltered;
    if (roleFilter === 'buying')  return stateFiltered.filter(t => t.buyerUserId  === me.id);
    if (roleFilter === 'selling') return stateFiltered.filter(t => t.sellerUserId === me.id);
    return stateFiltered;
  })();
  // Client-side search + date-range filter (batch 374). Item name +
  // counterparty display + trade id; small dataset (user's own trades,
  // capped at 200-ish) so a full-scan filter is fine. Date bounds use
  // `createdAt` so a user sees the same slice on screen as in the CSV
  // export they'd pull with the same window.
  const filtered = (() => {
    let rows = roleFiltered;
    const q = (tradeSearch || '').trim().toLowerCase();
    // Trades are shown and copied as "#71"; a pasted "#71" matched nothing.
    const qId = q.replace(/^#\s*/, '');
    if (q) {
      rows = rows.filter(t =>
        (t.itemName || '').toLowerCase().includes(q) ||
        (t.counterpartyName || '').toLowerCase().includes(q) ||
        (qId !== '' && String(t.id).includes(qId)));
    }
    if (tradeDateFrom != null) rows = rows.filter(t => (t.createdAt || 0) >= tradeDateFrom);
    if (tradeDateTo   != null) rows = rows.filter(t => (t.createdAt || 0) <= tradeDateTo);
    return rows;
  })();

  const tradeOp = async (fn, ...args) => {
    setBusy(true);
    try {
      const res = await fn(...args);
      if (res && res.error) { toast(res.error, 'err'); return; }
      await load();
    } finally { setBusy(false); }
  };
  // The server refused: usually the other side moved the trade while this page
  // was open. Say why, then draw the row as it now stands, or its old button
  // stays there to be refused again.
  const refused = async (res, fallback) => {
    toast(res.message || res.error || fallback, 'err');
    if (res.code) await load(true);
  };
  // No answer to a step on a trade: read the trade and go by its state. Gives
  // the trade when the step was done, else what to say. The rows follow.
  const tradeAfter = async (res, id, states) => {
    if (!noAnswer(res)) return res;
    const was = trades.find(x => x.id === id)?.state;
    const { now, done } = await afterLostReply(async () => {
      const r = await fetch('/api/trades', { credentials: 'same-origin' });
      return r.ok ? (await r.json()).find(x => x.id === id) : null;
    }, t => states.includes(t.state));
    walletChanged();
    if (done) return now;
    // `moved`: not known, or no longer the step that was offered.
    return { code: 'NETWORK_ERROR', moved: !now || now.state !== was, error: !now ? LOST_TEXT
      : now.state !== was ? 'We got no answer, and the trade has moved on meanwhile. The list shows how it stands.'
        : 'We got no answer, and the trade has not changed. You can try again.' };
  };
  // Batch 888 — replace tradeOp wrapper for Accept so the seller gets
  // a named confirmation. Accept is the step that debits the buyer's
  // wallet and opens escrow, so silent success was misleading.
  const onAccept = async (id) => {
    // onAccept DEBITS the buyer's wallet + opens escrow — money-moving, so it
    // gets the same synchronous re-entrancy latch as runConfirm / checkout /
    // withdraw (the async `busy` state alone leaves a rapid-double-click window).
    if (busyRef.current) return;
    busyRef.current = true;
    const t = trades.find(x => x.id === id);
    setBusy(true);
    try {
      const res = await tradeAfter(await tradeAccept(id), id, ['PENDING_SELLER_SEND', 'PENDING_BUYER_CONFIRM', 'VERIFIED']);
      if (res && (res.error || res.code)) { await refused(res, 'Accept failed'); return; }
      focusRowRef.current = id;
      await load();
      const label = t?.itemName ? `"${t.itemName}"` : `trade #${id}`;
      toast(`Accepted ${label}. Send the Steam trade offer next.`, 'ok');
    } finally { setBusy(false); }
  };
  // Batch 816 — Mark Sent now opens a proper drawer (see MarkSentDrawer
  // below) instead of window.prompt(). The drawer gets paste support,
  // live regex validation, a clipboard-auto-grab, and a visible
  // "Skip — mark sent without the link" affordance so the seller
  // doesn't accidentally dismiss with the X. Previous prompt-based
  // flow had no live feedback so a typo-ed URL silently dropped at
  // the server's regex check.
  // (markSentTrade state is now declared above the early returns.)
  const onSent = (id) => {
    // Find the full trade record so the drawer can render the
    // buyer name + item + price as context — otherwise "paste a
    // URL" without a reminder of WHICH trade is disorienting
    // during a bulk-ship session.
    const t = trades.find(x => x.id === id);
    setMarkSentTrade(t || { id });
  };
  const submitMarkSent = async (id, url) => {
    // Batch 861 — don't close the drawer until the server confirms.
    // Previous code closed first then called the API, so a rejected
    // URL (e.g. batch 860's new TRADE_OFFER_URL_INVALID) surfaced a
    // toast but gave the seller nothing to retry — they'd have to
    // re-click Mark Sent and re-paste. Now the drawer stays open on
    // error so the seller can fix the URL in place.
    if (busyRef.current) return;
    busyRef.current = true;
    const t = trades.find(x => x.id === id);
    setBusy(true);
    try {
      const res = await tradeAfter(await tradeMarkSent(id, url || undefined), id, ['PENDING_BUYER_CONFIRM', 'VERIFIED']);
      if (res && (res.error || res.code)) {
        // Nothing to correct in the drawer: show the row as it now stands.
        if (res.code === 'TRADE_SEND_EXPIRED' || res.code === 'INVALID_STATE' || res.moved) setMarkSentTrade(null);
        await refused(res, 'Mark sent failed');
        return; // otherwise keep the drawer open
      }
      setMarkSentTrade(null);
      focusRowRef.current = id;
      await load();
      // Pre-fix: silent on success — the seller pasted a Steam offer
      // URL, hit Send, the drawer closed, and the only feedback that
      // anything happened was the row's state pill flipping to
      // "Awaiting buyer confirm" two scrolls down the trades list.
      // Mirror the named-success pattern from onAccept / onCancel so
      // every step in the trade state machine surfaces feedback.
      const label = t?.itemName ? `"${t.itemName}"` : `trade #${id}`;
      toast(`Marked ${label} as sent — buyer will confirm receipt to release escrow.`, 'ok');
    } finally { setBusy(false); }
  };
  // Buyer confirm is financially irreversible — it releases escrow to the
  // seller. Gate it behind a summary modal so buyers review (item, price,
  // fee, seller) before committing. Without this, a mis-click on "Confirm"
  // on the wrong trade row could release funds early.
  // (confirmTrade state is now declared above the early returns.)
  const onConfirm = (trade) => setConfirmTrade(trade);
  const runConfirm = async () => {
    // Synchronous re-entrancy latch on the escrow-RELEASE action (the most
    // financially-irreversible click in the app): the `busy` state is async, so
    // a rapid double-click could fire two tradeConfirm POSTs before the button
    // disables. Set busyRef synchronously here; it's re-synced to `busy` on the
    // next render and cleared when the finally's setBusy(false) re-renders.
    if (!confirmTrade || busyRef.current) return;
    busyRef.current = true;
    const id = confirmTrade.id;
    const itemName = confirmTrade.itemName;
    const price = confirmTrade.price;
    const fee = confirmTrade.feeAmount;
    // Batch 888 — keep the confirm modal open until the API confirms,
    // then surface a personalised success toast. Before: the modal
    // closed before the API call fired (batch 861 pattern lives here
    // too) so a rejected confirm (e.g. wallet frozen race, state
    // flipped by a sweeper) got a toast but the buyer wondered whether
    // their click actually did anything.
    setBusy(true);
    try {
      const res = await tradeAfter(await tradeConfirm(id), id, ['VERIFIED']);
      if (res && (res.error || res.code)) {
        // Not known whether it was released: don't keep offering to.
        if (res.code === 'INVALID_STATE' || res.moved) setConfirmTrade(null);
        await refused(res, 'Confirm failed');
        return;  // otherwise keep the confirm modal mounted so the buyer can retry
      }
      setConfirmTrade(null);
      focusRowRef.current = id;
      await load();
      const label = itemName ? `"${itemName}"` : `trade #${id}`;
      // The seller is credited price MINUS the platform fee (the modal the
      // buyer just confirmed says so), so name that figure, not the gross.
      const net = (price != null && fee != null) ? Number(price) - Number(fee) : null;
      const priceBit = net != null
        ? ` — ${fmt(net)} released to the seller (${fmt(price)} minus the ${fmt(fee)} platform fee)`
        : (price != null ? ` — payment released to the seller` : '');
      toast(`Receipt confirmed for ${label}${priceBit}.`, 'ok');
    } finally { setBusy(false); }
  };
  // (Confirm-receipt Escape handler moved above the early returns to keep
  // the useEffect hook order stable — see hoisted block before
  // `if (!me) return …`. Hook order has to match across renders or React
  // throws #310.)
  // Dispute opens a structured drawer (batch 275) — replaces the legacy
  // free-text prompt. The drawer takes the trade row so it can show
  // item / price context + decide whether to render the buyer-side or
  // seller-side reason list.
  // (disputeTrade state is now declared above the early returns.)
  const onDispute = (id) => {
    const t = (trades || []).find(x => x.id === id);
    if (!t) return;
    setDisputeTrade(t);
  };
  const onCancel  = async (id) => {
    // Pre-fix: tradeOp(tradeCancel, …) was silent on success — the row
    // flipped to CANCELLED and the buyer-refund happened with zero
    // confirmation. Mirrors the named-success pattern from onAccept
    // (line 6293) so the seller gets symmetric feedback on every step.
    const t = trades.find(x => x.id === id);
    const iAmBuyer = !!(me && t && t.buyerUserId === me.id);
    if (busyRef.current) return;
    const at = window.location.pathname;
    // A cancel refunds the item price only (TradeService.refundBuyer credits
    // t.price); a Trade Protection fee the buyer paid is kept. Name that
    // only when this buyer actually bought protection on the trade.
    let tpFee = null;
    if (iAmBuyer) {
      try {
        const tp = await fetchTradeProtection(id);
        const fee = tp && tp.protected && tp.protection ? Number(tp.protection.feeAmount) : NaN;
        if (Number.isFinite(fee) && fee > 0) tpFee = fee;
      } catch (_) { /* fall back to the plain line */ }
    }
    // The page was left, or a cancel started, while the fee was looked up.
    if (busyRef.current || window.location.pathname !== at) return;
    const buyerLine = tpFee != null
      ? `You will be refunded the item price${t?.price != null ? ` (${fmt(t.price)})` : ''}. The ${fmt(tpFee)} Trade Protection fee is not refunded.`
      : 'You will be refunded.';
    if (!await askConfirm({
      title: 'Cancel this trade?', body: iAmBuyer ? buyerLine : 'The buyer will be refunded.',
      amount: t?.price != null ? { label: iAmBuyer ? 'Back to your wallet' : 'Back to the buyer', value: fmt(t.price) } : null,
      confirmLabel: 'Cancel trade', cancelLabel: 'Keep trade', danger: true
    })) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      // The reason lands in the counterparty's notification and email
      // ("Reason: …"); a bare "User cancelled" didn't say which side ended it.
      const res = await tradeAfter(await tradeCancel(id, iAmBuyer ? 'Cancelled by the buyer' : 'Cancelled by the seller'), id, ['CANCELLED']);
      if (res && (res.error || res.code)) { await refused(res, 'Cancel failed'); return; }
      // The refund moved the buyer's balance; refresh the header figure.
      try { window.dispatchEvent(new Event('sb:wallet-changed')); } catch (_) {}
      focusRowRef.current = id;
      await load();
      const label = t?.itemName ? `"${t.itemName}"` : `trade #${id}`;
      const priceBit = t?.price != null ? ` — ${fmt(t.price)} refunded to ${iAmBuyer ? 'your wallet' : 'the buyer'}` : '';
      toast(`Cancelled ${label}${priceBit}.`, 'ok');
    } finally { setBusy(false); }
  };

  // 6-node stepper mapping per CSFloat Visual Manual §29. Node 1 (Seller)
  // and node 6 (Buyer) are actor anchors — always rendered as the start /
  // end of the flow. Nodes 2-5 track the escrow state machine. VERIFIED
  // fills every node; terminal DISPUTED / CANCELLED fall out of the
  // stepper into a single chip below.
  const STATE_LABEL = {
    PENDING_SELLER_ACCEPT:  { label: 'Awaiting seller accept',    color: 'var(--warn)', step: 2 },
    PENDING_SELLER_SEND:    { label: 'Awaiting Steam offer',      color: 'var(--warn)', step: 3 },
    PENDING_BUYER_CONFIRM:  { label: 'Awaiting buyer confirm',    color: 'var(--ink)', step: 4 },
    VERIFIED:               { label: 'Verified · funds released', color: 'var(--up)', step: 6 },
    DISPUTED:               { label: 'Disputed',                  color: 'var(--down)', step: 0 },
    CANCELLED:              { label: 'Cancelled',                 color: 'var(--ink-3)', step: 0 },
  };

  // The step that is the viewer's own: it says so, in the colour of a to-do.
  const YOUR_MOVE = {
    PENDING_SELLER_ACCEPT: 'Waiting for you to accept',
    PENDING_SELLER_SEND:   'Waiting for you to send the item',
    PENDING_BUYER_CONFIRM: 'Waiting for you to confirm receipt',
  };

  // What the buyer does next, by when, and where the money is meanwhile.
  const buyerNext = (t, late) => {
    const money = privacy ? 'payment' : fmt(t.price);
    const by = t.expiresAt && new Date(t.expiresAt).toLocaleString(undefined,
      { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const over = !by || t.expiresAt <= Math.max(nowTick, serverNow());
    if (late) return `Your ${money} is still held in escrow. It goes back to your wallet when the trade is cancelled, usually within the hour.`;
    if (['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND'].includes(t.state)) {
      return `Your ${money} is held in escrow. If the item is not sent by ${by}, the trade cancels and the money goes back to your wallet.`;
    }
    if (t.state === 'PENDING_BUYER_CONFIRM') {
      return `Your ${money} is held in escrow. Accept the offer in Steam, then press Confirm receipt. If you do nothing, the money goes to the seller automatically ${over ? 'at any moment now' : 'on ' + by}; if the item is missing or wrong, open a dispute first. If Steam holds the trade, don't confirm until the item arrives, and open a dispute before then if it still hasn't.`;
    }
    return null;
  };

  // The seller's side of the same line: what they are paid, when, and what the
  // trade waits for. The row's price is what the buyer paid, before the fee.
  const sellerNext = (t, late) => {
    if (late || t.price == null || t.feeAmount == null) return null;
    if (t.state === 'VERIFIED') {
      const net = privacy ? 'Your payment' : `${fmt(Number(t.price) - Number(t.feeAmount))} (after the ${fmt(t.feeAmount)} fee)`;
      const free = t.settledAt && tradePolicy?.saleHoldDays ? t.settledAt + tradePolicy.saleHoldDays * 86_400_000 : 0;
      return `${net} was paid into your wallet.${free > Math.max(nowTick, serverNow())
        ? ` You can spend it now and withdraw it from ${new Date(free).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' })}.` : ''}`;
    }
    const pay = privacy ? 'your payment' : `${fmt(Number(t.price) - Number(t.feeAmount))} (after the ${fmt(t.feeAmount)} fee)`;
    const over = !t.expiresAt || t.expiresAt <= Math.max(nowTick, serverNow());
    const by = !over && new Date(t.expiresAt).toLocaleString(undefined,
      { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    if (['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND'].includes(t.state)) {
      return by ? `Send the item by ${by}, or the trade cancels and the buyer is refunded. You get ${pay} once the buyer confirms${tradePolicy?.buyerConfirmDays ? `, or automatically ${tradePolicy.buyerConfirmDays} ${tradePolicy.buyerConfirmDays === 1 ? 'day' : 'days'} after you mark it sent` : ''}.` : null;
    }
    if (t.state === 'PENDING_BUYER_CONFIRM') {
      return `Waiting for the buyer. You get ${pay} when they confirm, or automatically ${by ? 'on ' + by : 'at any moment now'}.`;
    }
    return null;
  };

  // A dispute: where the money is, who reads the chat, what to bring. Facts from
  // TradeService (cancel, release, listMessages) and TradeProtectionService.
  const disputeFacts = (t, isSeller) => {
    const paid = privacy ? 'payment' : fmt(t.price);
    const net = privacy ? 'your payment' : fmt(Number(t.price) - Number(t.feeAmount || 0)) + ' after the fee';
    const mine = t.disputedBy === (isSeller ? 'SELLER' : 'BUYER');
    const who = !t.disputedBy ? 'This trade is in dispute.'
      : mine ? 'You opened a dispute.' : `The ${t.disputedBy === 'BUYER' ? 'buyer' : 'seller'} opened a dispute.`;
    const covered = t.protectionStatus === 'CLAIMED';
    const money = isSeller
      ? (covered ? `Trade Protection has already refunded the buyer. If support decides for you, you still get ${net}.`
        : `The buyer's ${paid} stays in escrow until support decides: either you get ${net}, or the buyer is refunded and you are not paid.`)
      : (covered ? `Trade Protection has already refunded your ${paid}. If support decides for the seller, that refund is taken back.`
        : `Your ${paid} stays in escrow until support decides: it either comes back to your wallet or goes to the seller.`);
    return {
      // Never sent: the refund that would have come by itself waits too.
      mine, money: `${who} ${money}` + (t.disputedBy && !t.sentAt && !covered ? ' The item was not marked as sent, but the automatic refund is stopped until then.' : ''),
      how: `Support can read this trade's chat, so ${mine ? 'put your proof there' : 'answer there'}: ` + (isSeller
        ? 'say what you sent and when, and paste a link to the Steam trade offer or a screenshot of it.'
        : 'say what arrived or did not, and paste a link to a screenshot of the Steam offer or your inventory.')
        + ' The other side sees it too. Support does not write in the chat; you get a notification when it is decided.'
    };
  };

  // Summary chips above the state filter. Counts derived from the
  // already-loaded trades list so adding them is essentially free.
  // Surfaces "you've sold 12, had 2 disputes, 1 cancel" at a glance.
  // "open" takes the same states as the Open filter below, so disputed trades
  // are named inside it: as a chip of their own they'd be counted twice.
  const openStates = ['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM','DISPUTED'];
  const summaryCounts = {
    total:     trades.length,
    open:      trades.filter(t => openStates.includes(t.state)).length,
    verified:  trades.filter(t => t.state === 'VERIFIED').length,
    disputed:  trades.filter(t => t.state === 'DISPUTED').length,
    cancelled: trades.filter(t => t.state === 'CANCELLED').length
  };
  // Batch 815 — lifetime $ volume across VERIFIED trades, split by
  // role. Surfaces "you've spent $X on buys and earned $Y on sells"
  // without a separate ledger export. Buyers/sellers are identified
  // by comparing the trade's buyerUserId / sellerUserId against the
  // viewer's id. Only verified trades count — pending/disputed/
  // cancelled could still flip, so summing them would mislead.
  const dollars = (() => {
    if (!me?.id || !Array.isArray(trades)) return { spent: 0, earned: 0 };
    let spent = 0, earned = 0;
    trades.forEach(t => {
      if (t.state !== 'VERIFIED') return;
      const price = parseFloat(t.price) || 0;
      if (t.buyerUserId === me.id)  spent  += price;
      if (t.sellerUserId === me.id) {
        // Net-of-fee for sellers — the chip should match what
        // actually landed in the wallet, not the gross list price.
        const fee = parseFloat(t.feeAmount ?? t.fee ?? t.platformFee ?? 0) || 0;
        earned += Math.max(0, price - fee);
      }
    });
    return { spent, earned };
  })();

  return h('div', null,
    trades.length > 0 && h('div', { className: 'trade-summary-chips' },
      h('div', { className: 'trade-summary-chip' },
        h('span', { className: 'trade-summary-num' }, summaryCounts.total),
        h('span', { className: 'trade-summary-label' }, 'total')
      ),
      h('div', { className: 'trade-summary-chip accent' },
        h('span', { className: 'trade-summary-num' }, summaryCounts.open),
        h('span', { className: 'trade-summary-label' }, summaryCounts.disputed > 0 ? `open, ${summaryCounts.disputed} disputed` : 'open')
      ),
      h('div', { className: 'trade-summary-chip green' },
        h('span', { className: 'trade-summary-num' }, summaryCounts.verified),
        h('span', { className: 'trade-summary-label' }, 'verified')
      ),
      summaryCounts.cancelled > 0 && h('div', { className: 'trade-summary-chip muted' },
        h('span', { className: 'trade-summary-num' }, summaryCounts.cancelled),
        h('span', { className: 'trade-summary-label' }, 'cancelled')
      ),
      // Batch 815 — lifetime $ volume chips. Spent = VERIFIED buys
      // (wallet debits at list price); Earned = VERIFIED sells net of
      // the 2% platform fee already deducted at trade time.
      dollars.spent > 0 && h('div', {
        className: 'trade-summary-chip',
        style: { borderColor: 'var(--line-2)' },
        title: `Total charged to your wallet for every completed purchase. Open, disputed and cancelled trades are not counted.`
      },
        h('span', { className: 'trade-summary-num' }, privacy ? '$•••••' : fmt(dollars.spent)),
        h('span', { className: 'trade-summary-label' }, 'spent')
      ),
      dollars.earned > 0 && h('div', {
        className: 'trade-summary-chip',
        style: { borderColor: 'var(--line-2)' },
        title: `Total credited to your wallet for every completed sale, after the 2% fee. Open, disputed and cancelled trades are not counted.`
      },
        h('span', { className: 'trade-summary-num', style: { color: 'var(--green)' } }, privacy ? '$•••••' : fmt(dollars.earned)),
        h('span', { className: 'trade-summary-label' }, 'earned')
      )
    ),
    h('div', { className: 'trade-filter-bar' },
      // The state is the page's tabs; who you were and the rest are tools under them.
      h('div', { role: 'group', 'aria-label': 'Trade state', className: 'offer-tabs acct-tabset' },
      ['ALL','OPEN','PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM','VERIFIED','DISPUTED','CANCELLED'].map(f =>
        h('button', {
          key: f,
          className: `offer-tab ${filter === f ? 'active' : ''}`,
          'aria-pressed': filter === f,
          onClick: () => setFilter(f)
        // The rows' own state names, so a chip and the rows it shows agree.
        }, ({ ALL: 'All', OPEN: 'Open', VERIFIED: 'Verified' })[f] || STATE_LABEL[f]?.label || f)
      )),
      // Role toggle — muted divider then three pill buttons. Persisted
      // so a heavy seller doesn't have to flip "Selling" every visit.
      h('div', { role: 'group', 'aria-label': 'Role', className: 'wallet-tx-filter-row trade-role-seg' },
      ['all','buying','selling'].map(r => h('button', {
        key: r,
        className: `wallet-tx-filter-chip ${roleFilter === r ? 'active' : ''}`,
        'aria-pressed': roleFilter === r,
        onClick: () => setRole(r),
        title: r === 'all' ? 'Show every trade'
             : r === 'buying' ? 'Only trades you bought'
             : 'Only trades you sold'
      }, r === 'all' ? 'Both' : r[0].toUpperCase() + r.slice(1)))),
      // Collapse-active toggle per CSFloat Visual Manual §29. Hides the three
      // PENDING_* rows so a heavy seller auditing their completed trades
      // (for tax / feedback) doesn't scroll past active escrow noise.
      h('button', {
        className: 'btn btn-ghost btn-sm',
        'aria-pressed': collapseActive,
        onClick: () => setCollapseActive(v => !v),
        title: collapseActive
          ? 'Active escrow rows are hidden — click to show them again'
          : 'Hide open trades and show only finished ones'
      }, collapseActive && h(LineIcon, { name: 'check' }), 'Hide active'),
      // Search box (batch 374) — item name + counterparty + trade id.
      // Only rendered when the user has enough trades to make searching
      // worthwhile — single-row histories don't need a text filter.
      trades.length > 3 && h('input', {
        className: 'price-input',
        placeholder: 'Search trades…',
        'aria-label': 'Search trades',
        value: tradeSearch,
        onChange: e => setTradeSearch(e.target.value)
      }),
      // Date-range filter — drives both the client-side filter and the
      // CSV from/to params. Surfaced alongside the export button so the
      // user sees on screen the same slice they'd get in the download.
      trades.length > 0 && h(DateRangeFilter, {
        from: tradeDateFrom,
        to:   tradeDateTo,
        onChange: ({ from, to }) => { setTradeDateFrom(from); setTradeDateTo(to); }
      }),
      // CSV export — opens /api/profile/trades.csv in a new tab. The
      // browser handles the download via the Content-Disposition header
      // the endpoint sets. Only surfaced once the user has at least one
      // trade to avoid a dead-end download on fresh accounts. When the
      // date-range filter is set, the bounds are passed through so the
      // server-side slice matches the on-screen view.
      trades.length > 0 && (() => {
        // Honour the active state + role filter chips so a user who
        // narrowed to "VERIFIED · selling" downloads exactly that
        // slice. ALL state and 'all' role bypass the param so the
        // "give me everything" URL stays a clean bookmark. Same
        // UX-parity logic as the wallet/buy-orders/offers CSVs.
        const params = [];
        if (filter && filter !== 'ALL') params.push('state=' + encodeURIComponent(filter));
        if (roleFilter && roleFilter !== 'all') params.push('role=' + encodeURIComponent(roleFilter));
        let base = '/api/profile/trades.csv';
        if (params.length > 0) base += '?' + params.join('&');
        const csvHref = appendDateRange(base, tradeDateFrom, tradeDateTo);
        const activeCrumbs = [
          filter && filter !== 'ALL' ? filter : null,
          roleFilter && roleFilter !== 'all' ? roleFilter : null
        ].filter(Boolean).join(' · ');
        return h('a', {
        className: 'btn btn-ghost btn-sm',
        href: csvHref,
        title: activeCrumbs
          ? `Download trades matching the active filters (${activeCrumbs}) as CSV. Honours the date filter when set.`
          : 'Download every trade you participated in as a CSV (tax / accounting). Honours the date filter when set.'
      }, csvLabel());
      })()
    ),
    // Batch 1007 — overflow banner when the server's 200-row trade-list
    // cap trims the payload. Silent for ordinary users (tradesTotal
    // equals trades.length); only surfaces for power-users with 200+
    // historical trades so they know older rows still exist server-side
    // (queryable by id, reachable via CSV export).
    tradesTotal != null && trades.length > 0 && tradesTotal > trades.length && h('div', {
      className: 'acct-note', style: { display: 'flex', alignItems: 'center', gap: 10 },
      title: 'Only the newest 200 trades are listed. Download the CSV to see them all.'
    },
      h('span', null,
        'Showing most recent ',
        h('strong', { style: { color: 'var(--text-primary)' } }, trades.length),
        ' of ',
        h('strong', { style: { color: 'var(--ink)' } }, tradesTotal),
        ' trades. Use CSV for the full history.')
    ),
    filtered.length === 0
      ? h('div', { className: 'empty-inline acct-empty' },
          h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
          // Batch 822 — empty-state distinguishes "never traded" from
          // "filtered to nothing". A brand-new account should get a
          // CTA to the marketplace; a filtered view should offer to
          // clear the filter instead.
          trades.length === 0
            ? h('div', null,
                h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
                  'No trades yet'),
                h('div', { className: 'empty-state-sub' },
                  "What you buy or win from another player lands here. Items from SkinBox itself go straight to your Platform Inventory. Browse the marketplace to get started."),
                h('div', { className: 'modal-actions' },
                  h('a', { className: 'btn btn-accent', href: '/market' }, 'Browse marketplace'),
                  h('a', { className: 'btn btn-ghost', href: '/sell' }, 'Sell an item')
                ))
            : h('div', null,
                h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title', style: { marginBottom: 14 } },
                  'No trades match this filter.'),
                (filter !== 'ALL' || roleFilter !== 'all' || collapseActive || tradeSearch || tradeDateFrom != null || tradeDateTo != null)
                  && h('button', {
                    className: 'btn btn-ghost btn-sm',
                    // The button goes away with the empty state; land on the now-selected All chip.
                    onClick: (e) => {
                      focusPastOnUnmount(e.currentTarget, '.trade-filter-bar .offer-tab[aria-pressed="true"]');
                      setFilter('ALL');
                      setRole('all');
                      setCollapseActive(false);
                      setTradeSearch('');
                      setTradeDateFrom(null);
                      setTradeDateTo(null);
                    }
                  }, 'Clear filter')
              ))
      : h('div', { className: 'trade-list' },
          filtered.map(t => {
            const isSeller = me && t.sellerUserId === me.id;
            const isBuyer  = me && t.buyerUserId === me.id;
            const stateMeta = STATE_LABEL[t.state] || { label: t.state, color: 'var(--ink-3)', step: 0 };
            const yours = YOUR_MOVE[t.state] && (t.state === 'PENDING_BUYER_CONFIRM' ? isBuyer : isSeller);
            const meta = !YOUR_MOVE[t.state] ? stateMeta
              : { ...stateMeta, ...(yours ? { label: YOUR_MOVE[t.state], color: 'var(--warn)' } : { color: 'var(--ink-2)' }) };
            // Automated delivery via the secure Steam bot. The backend sets
            // botManaged / botDeliveryState on the trade once a bot takes the
            // item into escrow. Until those fields reach the client this is
            // falsy and the existing manual flow is used unchanged. When true,
            // the seller is NEVER asked to send a Steam offer by hand.
            const automated = t.botManaged === true || !!t.botDeliveryState;
            // The seller's time ran out and the cancel job (every 30 min) has
            // not run yet. The server refuses Accept and Mark Sent from here on.
            const late = !automated && ['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND'].includes(t.state)
              && t.expiresAt && t.expiresAt <= Math.max(nowTick, serverNow());
            // The bot's Steam offer ended without delivery (the buyer declined
            // it, or it expired / was canceled). The item never arrived, so the
            // row must not say "Delivered" or offer Confirm receipt; the server
            // refuses that confirm too (BOT_OFFER_NOT_DELIVERED).
            const botOfferState = String(t.botDeliveryState || '').toLowerCase();
            const botOfferFailed = t.state === 'PENDING_BUYER_CONFIRM'
              && ['declined', 'expired', 'canceled', 'canceled_2fa', 'invalid_items'].includes(botOfferState);
            const botOfferFailedText = botOfferState === 'declined'
              ? 'Steam offer declined — item not delivered'
              : 'Steam offer not completed — item not delivered';
            // Names the row's buttons: with several trades open, a list of
            // bare "Accept" / "Chat" buttons said nothing about which trade.
            const rowName = `${t.itemName || 'trade'} (trade #${t.id})`;
            // Item thumbnail (decorative — the item name beside it is the
            // actionable text, so aria-hidden). 44px square, object-fit
            // contain, rounded, accentColor at ~10% as backdrop. Falls
            // back to a generic gift-box icon for legacy trades whose
            // itemId no longer resolves (itemImageUrl will be null).
            // Wrapped INSIDE the same link as the item name below so
            // clicking thumb or text both navigate to /item/:id.
            const thumb = h('span', { 'aria-hidden': true, className: 'plate acct-thumb' }, t.itemImageUrl
              ? h(ItemImage, { item: { name: t.itemName, imageUrl: t.itemImageUrl }, variant: 'mini' })
              : h(MaterialIcon, { name: 'inventory_2', size: 24 }));
            return h('div', { key: t.id, id: 'trade-' + t.id, className: `trade-row ${(t.state || '').toLowerCase()}` },
              h('div', { className: 'trade-main' },
                // (A bare "→ " / "← " used to lead the title as a direction
                // marker; the "You are selling / buying" label says it in words.)
                h('div', { className: 'trade-title' },
                  // Link the item name to the item detail page when the
                  // trade carries an itemId. The thumbnail rides INSIDE
                  // the same anchor so click anywhere on thumb+name
                  // navigates. Opens in the same tab so a buyer reviewing
                  // a pending trade can quickly check the catalogue
                  // history / current floor.
                  t.itemId
                    ? h('a', {
                        href: '/item/' + t.itemId,
                        className: 'trade-name',
                        title: 'Open item detail',
                        onClick: (e) => { e.stopPropagation(); followInternalLink(e); }
                      }, thumb, t.itemName || ('Trade #' + t.id))
                    : h('span', { className: 'trade-name' },
                        thumb, t.itemName || ('Trade #' + t.id)),
                  // marginLeft separates the role from the item name — both are
                  // adjacent flex items in .trade-title (no gap on the row), so
                  // without it the name butted directly into the label
                  // ("Crop TopYou are buying").
                  h('span', { className: 'trade-role' }, t.counterpartyName ? (isSeller ? 'Selling to' : 'Buying from') : (isSeller ? 'You are selling' : 'You are buying')),
                  // Counterparty identity chip (batch 400) — avatar + name
                  // next to the role so a long trade list is scannable by
                  // person, not just by item. Clickable to the seller's
                  // public stall (sensible default even for buyer-side
                  // trades since a public stall is the only user-scoped
                  // page we expose). Silent when the counterparty is the
                  // system / has no avatar yet.
                  t.counterpartyName && (() => {
                    const cpId = isSeller ? t.buyerUserId : t.sellerUserId;
                    // Rating chip (batch 402). Hidden below the 3-review
                    // noise floor so a brand-new counterparty doesn't
                    // look artificially good/bad on a single rating.
                    const rating = parseFloat(t.counterpartyRating);
                    const reviewCount = parseInt(t.counterpartyReviewCount || 0, 10);
                    const ratingChip = (Number.isFinite(rating) && reviewCount >= 3)
                      ? h('span', {
                          style: { marginLeft: 6, fontSize: 12, fontWeight: 650, padding: '1px 6px', borderRadius: 'var(--r-sm)', background: rating >= 4.5 ? 'var(--up-soft)'
                                      : rating >= 3.5 ? 'var(--warn-soft)'
                                      : 'var(--down-soft)', color: rating >= 4.5 ? 'var(--green)'
                                  : rating >= 3.5 ? 'var(--warn)'
                                  : 'var(--red)' },
                          title: `${rating.toFixed(1)}★ across ${reviewCount} review${reviewCount === 1 ? '' : 's'}`,
                          // Read with its scale, as the listing rows' chips are.
                          role: 'img',
                          'aria-label': `Rated ${rating.toFixed(1)} out of 5 from ${reviewCount} review${reviewCount === 1 ? '' : 's'}`
                        }, rating.toFixed(1) + '★')
                      : null;
                    const body = [
                      t.counterpartyAvatarUrl && h('img', {
                        src: t.counterpartyAvatarUrl,
                        alt: '',
                        // Hide the avatar if the URL fails to load so a dead
                        // image (e.g. a stale Steam avatar 404) collapses to
                        // just the name instead of showing the UA broken-image
                        // glyph next to the counterparty.
                        onError: (e) => { e.target.style.display = 'none'; },
                        style: { width: 16, height: 16, borderRadius: '50%', verticalAlign: 'middle', marginRight: 6 }
                      }),
                      t.counterpartyName,
                      ratingChip
                    ];
                    const common = {
                      className: 'trade-party',
                      title: `Counterparty: ${t.counterpartyName}`
                    };
                    return cpId
                      ? h('a', {
                          ...common,
                          href: '/stall/' + cpId,
                          onClick: (e) => { e.stopPropagation(); followInternalLink(e); }
                        }, body)
                      : h('span', common, body);
                  })()
                ),
                h('div', { className: 'trade-state', tabIndex: -1, style: { color: meta.color } },
                  // Automated delivery relabels the seller-send / buyer-confirm
                  // states so neither side reads them as "a human must act".
                  automated && t.state === 'PENDING_SELLER_SEND' ? 'Delivering automatically'
                    : late ? (isSeller ? 'Not sent in time — being cancelled, the buyer gets a refund'
                                       : 'Not sent in time — being cancelled, your refund is on its way')
                    : botOfferFailed ? botOfferFailedText
                    // For a bot trade PENDING_BUYER_CONFIRM means the offer was
                    // SENT; only an 'accepted' offer state means it arrived.
                    : automated && t.state === 'PENDING_BUYER_CONFIRM'
                      ? (botOfferState === 'accepted' ? 'Delivered — awaiting confirmation'
                        // The buyer is the one who accepts; Confirm receipt is hidden until then.
                        : isBuyer ? 'Offer sent — accept it in Steam' : 'Offer sent — waiting for the buyer to accept')
                    : meta.label,
                  // Batch 560 — "Seller sent N ago" chip on PENDING_BUYER_CONFIRM
                  // rows. Batch 550 added the sent_at column; surfacing it
                  // here gives the buyer a concrete answer to "when did the
                  // seller actually ship?" without cross-checking the Steam
                  // inbox. Silent on other states (sent_at is null there).
                  // "· sent 5m ago" / "· sent just now". The label and the
                  // relative time were two adjacent children with no space,
                  // which rendered "sentJust now".
                  t.state === 'PENDING_BUYER_CONFIRM' && t.sentAt && h('span', {
                    className: 'trade-sent-ago',
                    style: { marginLeft: 4, fontSize: 13, color: 'var(--ink-3)', fontWeight: 400 },
                    title: `Seller marked sent at ${new Date(t.sentAt).toLocaleString()}`
                  }, ' · sent ' + timeAgo(t.sentAt).replace(/^Just now$/, 'just now')),
                  // Countdown chip — server computes an absolute epoch-ms
                  // deadline for states that auto-cancel or auto-release.
                  // Converts to a terse "Xh left / Xd left" so users know
                  // how urgent each step is without opening the trade.
                  // Turns red once under 12h so stale trades nag visually.
                  t.expiresAt && (() => {
                    const msLeft = t.expiresAt - nowTick;
                    if (msLeft <= 0) return null;
                    const hours = msLeft / 3_600_000;
                    let label;
                    // Round DOWN: "2d left" on a trade with 36h to go made
                    // sellers miss the deadline by half a day.
                    if (hours < 1)       label = Math.max(1, Math.floor(msLeft / 60_000)) + 'm left';
                    else if (hours < 24) label = Math.floor(hours) + 'h left';
                    // Days alone read "2d left" a second after a buyer was told
                    // "3 days"; carry the hours so the chip matches the promise.
                    else {
                      const d = Math.floor(hours / 24), hr = Math.floor(hours % 24);
                      label = d + 'd' + (hr ? ' ' + hr + 'h' : '') + ' left';
                    }
                    const urgent = hours < 12;
                    // The deadline does opposite things per state — name
                    // which one, viewer-aware, so a buyer doesn't read a
                    // generic "Auto-resolves" while the timer is actually
                    // about to release their escrow to the seller.
                    const when = new Date(t.expiresAt).toLocaleString();
                    const tip = t.state === 'PENDING_BUYER_CONFIRM'
                      ? (isSeller ? `Funds auto-release to you at ${when}`
                                  : `Funds auto-release to the seller at ${when}`)
                      : (isSeller ? `Auto-cancels (item returns to you) at ${when}`
                                  : `Auto-cancels and refunds you at ${when}`);
                    return h('span', {
                      style: { marginLeft: 10, fontSize: 13, fontWeight: 650, color: urgent ? 'var(--red)' : 'var(--text-muted)' },
                      title: tip
                    }, ' ⏱ ', label);
                  })()
                ),
                // Labeled phase stepper — four checkpoints with descriptive
                // text so users know what each dot represents. DISPUTED /
                // CANCELLED states drop the bar to a single red/grey chip.
                (t.state === 'DISPUTED' || t.state === 'CANCELLED')
                  ? h('div', { className: `trade-progress terminal ${(t.state || '').toLowerCase()}` },
                      h('span', { className: 'trade-terminal-label' },
                        t.state === 'DISPUTED'
                          ? 'Trade disputed — awaiting staff review'
                          : (() => {
                              // Say who ended it, from the viewer's side, and
                              // that the buyer's money came back. A bare "Trade
                              // cancelled" left both parties guessing, and the
                              // seller's public completion rate counts only
                              // the cancellations that were theirs.
                              const by = t.cancelledBy;
                              const refunded = isSeller ? ' · the buyer was refunded' : ' · you were refunded';
                              if (by === 'BUYER')          return (isSeller ? 'Cancelled by the buyer' : 'You cancelled this trade') + refunded;
                              if (by === 'SELLER')         return (isSeller ? 'You cancelled this trade' : 'Cancelled by the seller') + refunded;
                              if (by === 'SELLER_TIMEOUT') return 'Cancelled: not sent within the time limit' + refunded;
                              if (by === 'SELLER_BANNED')  return 'Cancelled: the seller account was suspended' + refunded;
                              if (by === 'STAFF')          return `Cancelled by ${BRAND.name} support` + refunded;
                              return 'Trade cancelled';
                            })()),
                      // The item is the seller's again but not on sale, and
                      // nothing here said so or where to list it again.
                      isSeller && t.state === 'CANCELLED' && t.cancelledBy !== 'SELLER_BANNED' && h('span', null,
                        ' ', h('a', { href: automated ? '/sell' : '/sell?source=internal' }, 'List it again'))
                    )
                  : h('div', { className: 'trade-progress-stepper six-node' },
                      (() => {
                        // Batch 899 — per-phase timestamp tooltips. Uses
                        // what the backend actually records:
                        //   createdAt → step 1 (trade opened)
                        //   sentAt    → step 3 (seller pressed Mark Sent)
                        //   settledAt → step 5 (verified)
                        // Gaps (steps 2, 4, 6) fall back to the phase
                        // name. Helps a user with a dragging trade
                        // anchor "how long has this been stuck?".
                        const fmtTime = (ms) => ms ? `${new Date(ms).toLocaleString()} (${timeAgo(ms)})` : null;
                        const stepTime = (step) => {
                          if (step === 1) return fmtTime(t.createdAt);
                          if (step === 3) return fmtTime(t.sentAt);
                          if (step === 5) return fmtTime(t.settledAt);
                          return null;
                        };
                        return [
                          // End-points are people, drawn as a person; they
                          // were a bare "—" left behind by an emoji strip.
                          { step: 1, short: 'Seller',   icon: h(LineIcon, { name: 'user', size: 11 }), anchor: true  },
                          { step: 2, short: 'Accept',   icon: null, anchor: false },
                          { step: 3, short: 'Send',     icon: null, anchor: false },
                          { step: 4, short: 'Receive',  icon: null, anchor: false },
                          { step: 5, short: 'Verify',   icon: null, anchor: false },
                          { step: 6, short: 'Buyer',    icon: h(LineIcon, { name: 'user', size: 11 }), anchor: true  }
                        ].map((p, idx, arr) => {
                          const ts = stepTime(p.step);
                          return h('div', {
                            key: p.step,
                            className: `trade-phase ${p.step <= meta.step ? 'on' : ''} ${p.step === meta.step ? 'current' : ''} ${p.anchor ? 'anchor' : ''}`,
                            // The current step was told apart by colour only.
                            'aria-current': p.step === meta.step ? 'step' : undefined,
                            title: ts ? `${p.short} · ${ts}` : p.short
                          },
                            h('div', { className: 'trade-phase-dot' },
                              p.icon
                                ? p.icon
                                // meta.step is the phase being WAITED ON, so it is
                                // not done yet: tick only the phases before it.
                                // `<=` ticked "Accepts" while the seller had not
                                // accepted and "Receives" before the buyer confirmed.
                                : (p.step < meta.step ? '✓' : (p.step - 1))
                            ),
                            h('div', { className: 'trade-phase-label' }, p.short),
                            idx < arr.length - 1 && h('div', { className: 'trade-phase-bar' })
                          );
                        });
                      })()
                    ),
                // The deadline and what it does to the money were only in the
                // countdown's hover title, which a phone never shows.
                !automated && isBuyer && buyerNext(t, late) &&
                  h('div', { className: 'trade-note', style: { color: 'var(--ink-2)', maxWidth: '90ch' } }, buyerNext(t, late)),
                (!automated || t.state === 'VERIFIED') && isSeller && sellerNext(t, late) &&
                  h('div', { className: 'trade-note', style: { color: 'var(--ink-2)', maxWidth: '90ch' } }, sellerNext(t, late)),
                t.state === 'DISPUTED' && (isSeller || isBuyer) && (() => {
                  const f = disputeFacts(t, isSeller);
                  return [f.money, f.how].map((line, i) =>
                    h('div', { key: i, className: 'trade-note', style: { color: 'var(--ink-2)', maxWidth: '90ch' } }, line));
                })(),
                // The chip above already says who cancelled it.
                t.note && !(t.state === 'CANCELLED' && /^Cancelled by the (buyer|seller)$/.test(t.note)) && h('div', { className: 'trade-note' },
                  t.state === 'DISPUTED' && t.disputedBy ? (t.disputedBy === (isSeller ? 'SELLER' : 'BUYER') ? 'You wrote: ' : `The ${t.disputedBy.toLowerCase()} wrote: `) : '', '"' + t.note + '"'),
                // Counterparty Steam trade URL — only shown during the
                // active escrow window (not after VERIFIED/CANCELLED). For
                // a seller this is the buyer's trade URL (so the seller
                // can send the offer); for a buyer this is the seller's
                // (so the buyer can verify the incoming offer came from
                // the right Steam account).
                // On the automated path the bot delivers, so the seller has no
                // manual offer to send — hide the counterparty trade-URL block.
                !automated && t.counterpartyTradeUrl && !['VERIFIED','CANCELLED'].includes(t.state) &&
                  h('div', { className: 'trade-counterparty-url' },
                    h('span', { className: 'trade-counterparty-label' },
                      // Once he has marked it sent, there is no offer left to send.
                      isSeller
                        ? (!late && ['PENDING_SELLER_ACCEPT', 'PENDING_SELLER_SEND'].includes(t.state) ? 'Send Steam offer to buyer' : 'Buyer Steam URL')
                        : 'Seller Steam URL'),
                    h('a', {
                      className: 'trade-counterparty-link',
                      href: t.counterpartyTradeUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer'
                    }, t.counterpartyName ? `@${t.counterpartyName}` : 'Open Steam trade offer'),
                    h('button', {
                      className: 'trade-counterparty-copy',
                      type: 'button',
                      title: 'Copy URL to clipboard',
                      'aria-label': 'Copy trade URL for ' + rowName,
                      onClick: async () => {
                        // Counterparty trade URL — sellers paste this
                        // into Steam to send the trade offer, so silent
                        // success ("did it copy or not?") is a real
                        // hold-up. Toast confirms; copy-box fallback for
                        // missing/blocked clipboard API. Pre-fix the
                        // success path was silent: clipboard wrote but
                        // the user had no signal whether to switch
                        // tabs to Steam yet.
                        try {
                          if (navigator.clipboard?.writeText) {
                            await navigator.clipboard.writeText(t.counterpartyTradeUrl);
                            toast(isSeller
                              ? "Buyer's trade URL copied — paste into Steam to send the offer."
                              : "Seller's trade URL copied.", 'ok');
                          } else {
                            askCopy('Copy this trade URL', t.counterpartyTradeUrl);
                          }
                        } catch (_) { askCopy('Copy this trade URL', t.counterpartyTradeUrl); }
                      }
                    }, h(MaterialIcon, { name: 'content_copy', size: 16 })),
                    // Direct Steam profile link (batch 399). Lets a seller
                    // sanity-check the buyer's account (friend count,
                    // games, age) before sending a Steam trade offer —
                    // a fresh empty account is a fraud red flag.
                    // Was labelled "—" (a stripped emoji), so it read as an
                    // empty box next to the copy button.
                    t.counterpartySteamProfileUrl && h('a', {
                      className: 'trade-counterparty-copy trade-counterparty-profile',
                      href: t.counterpartySteamProfileUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      title: (isSeller ? "Open the buyer's" : "Open the seller's") + ' Steam profile in a new tab',
                      'aria-label': (isSeller ? "Buyer's" : "Seller's") + ' Steam profile (opens in a new tab)',
                      style: { textDecoration: 'none' }
                    }, h(LineIcon, { name: 'user', size: 13 }), h('span', null, 'Profile'))
                  ),
                // Automated delivery banner — replaces every manual-offer
                // instruction when the bot is handling the trade. Shown to both
                // sides during the active escrow window.
                automated && ['PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM'].includes(t.state) &&
                  h('div', { className: 'trade-auto-banner' },
                    h('span', { className: 'trade-auto-banner-icon' }, h(MaterialIcon, { name: 'lock', size: 18 })),
                    h('span', null,
                      botOfferFailed ? botOfferFailedText + '.'
                      : t.state === 'PENDING_SELLER_SEND'
                        ? (isSeller
                            ? 'Your item is in escrow. Our secure bot is delivering it to the buyer automatically — no action needed.'
                            : 'Our escrow bot is sending you the Steam trade offer for this item. Accept it in Steam to complete the trade.')
                        : botOfferState === 'accepted'
                          // Steam reported the offer accepted; the trade has not
                          // completed yet, so the buyer can still confirm.
                          ? (isSeller
                              ? 'Delivered automatically. Waiting for the buyer to confirm receipt so your payout is released.'
                              : 'Delivered by our secure bot. Confirm receipt once it lands in your inventory to release payment.')
                          : (isSeller
                              ? 'Our bot sent the buyer the Steam offer. You\u2019re paid automatically once they accept it.'
                              : 'Our bot sent you a Steam trade offer for this item. Accept it in Steam; the trade completes on its own once you do.'))
                  ),
                // Nudge the viewer to set their own URL if the counterparty
                // can't contact them (common first-time seller friction).
                // Manual flow only — irrelevant when the bot delivers.
                // SELLER side only: in the manual flow the seller sends the
                // offer to the BUYER's URL; the buyer never uses the seller's.
                // Shown to buyers it read as a problem with their purchase
                // ("The seller has no Steam trade URL on file yet") on every
                // healthy trade.
                !automated && isSeller && !t.counterpartyTradeUrl && ['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM'].includes(t.state) &&
                  h('div', { className: 'trade-counterparty-missing' },
                    'The buyer has no Steam trade URL on file yet.'),
                // Steam quick-action shortcuts (batch 285) — drops the
                // user one click from the action they need to take.
                // Seller in SEND state → open their inventory to pick
                // the item; buyer in CONFIRM state → open the Steam
                // offers inbox to verify the incoming offer.
                !automated && !late && isSeller && t.state === 'PENDING_SELLER_SEND' && h('div', {
                  style: { marginTop: 6, display: 'flex', gap: 8, fontSize: 13 }
                },
                  h('a', {
                    href: 'https://steamcommunity.com/my/inventory/',
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    className: 'btn btn-ghost btn-sm',
                    title: "Open your Steam inventory in a new tab — pick the item, then send a trade offer to the buyer's Steam URL above."
                  }, 'Open my Steam inventory')
                ),
                !isSeller && t.state === 'PENDING_BUYER_CONFIRM' && h('div', {
                  style: { marginTop: 6, display: 'flex', gap: 8, fontSize: 13, flexWrap: 'wrap', alignItems: 'center' }
                },
                  // Our bot's delivery offer ends with this code; only the
                  // buyer sees it, so an impersonator's offer can't match it.
                  t.deliveryCode && h(BotSecurityCode, { code: t.deliveryCode, botSteamId: t.botSteamId, botName: t.botName }),
                  t.deliveryCode && h('span', { 'data-testid': 'bot-code-note', style: { color: 'var(--text-muted)', flexBasis: '100%', order: 99 } }, BOT_CODE_NOTE),
                  // Batch 773 — if the seller included a direct trade-offer
                  // URL at Mark-Sent time, show a one-click deep link to
                  // that exact offer. Still render the generic inbox
                  // shortcut alongside so a buyer who can't open the
                  // direct link for any reason has a fallback.
                  t.tradeOfferUrl && /^https:\/\/steamcommunity\.com\/tradeoffer\//.test(t.tradeOfferUrl) && h('a', {
                    href: t.tradeOfferUrl,
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    className: 'btn btn-ghost btn-sm',
                    title: 'Open the Steam offer the seller sent — direct link from the trade record'
                  }, 'Open this Steam offer'),
                  h('a', {
                    href: 'https://steamcommunity.com/my/tradeoffers/',
                    target: '_blank',
                    rel: 'noopener noreferrer',
                    className: 'btn btn-ghost btn-sm',
                    title: "Open your Steam offers inbox in a new tab — verify the incoming offer is from the right Steam account, accept it, then click Confirm Receipt below."
                  }, t.tradeOfferUrl ? 'Inbox' : 'Check my Steam offers')
                )
              ),
              h('div', { className: 'trade-side' },
                h('div', { className: 'trade-price' }, privacy ? '$•••••' : fmt(t.price)),
                // "400d ago" alone hid when the trade opened; the date is on hover.
                h('div', { className: 'trade-date', title: t.createdAt ? 'Opened ' + new Date(t.createdAt).toLocaleString() : undefined }, timeAgo(t.createdAt)),
                // Copy trade ID — useful when opening a support ticket
                // about a specific trade. The support form references
                // #TRADE_ID; copying straight from the row beats retyping.
                h('button', {
                  className: 'trade-copy-id',
                  title: 'Copy trade #' + t.id + ' for support references',
                  'aria-label': 'Copy trade #' + t.id,
                  onClick: async (e) => {
                    e.stopPropagation();
                    const s = '#' + t.id;
                    // Pre-fix: success path was silent — clicking the
                    // trade-id chip with a button label '#42 ⎘' that
                    // never visually changed left the user wondering
                    // whether the copy landed before pasting into a
                    // support ticket. Toast on success now matches
                    // every other clipboard surface in this file.
                    try {
                      if (navigator.clipboard?.writeText) {
                        await navigator.clipboard.writeText(s);
                        toast(`Trade ${s} copied — paste into your support ticket.`, 'ok');
                      } else {
                        askCopy('Copy trade id', s);
                      }
                    } catch (_) { askCopy('Copy trade id', s); }
                  }
                }, '#' + t.id, ' ', h(MaterialIcon, { name: 'content_copy', size: 14 }))
              ),
              h('div', { className: 'trade-actions' },
                // In a dispute the chat is the next step, so it leads the row.
                t.state === 'DISPUTED' && (isSeller || isBuyer) && openChat !== t.id && h('button', {
                  className: 'buy-btn',
                  onClick: async () => { await toggleChat(t.id); requestAnimationFrame(() => chatInputRef.current?.focus()); }
                }, disputeFacts(t, isSeller).mine ? 'Add proof in the chat' : 'Answer the dispute',
                  t.unreadCount > 0 && ` (${t.unreadCount} new)`),
                isSeller && !late && t.state === 'PENDING_SELLER_ACCEPT' &&
                  h('button', { className: 'buy-btn', disabled: busy, onClick: () => onAccept(t.id), 'aria-label': `Accept trade for ${rowName}` }, 'Accept'),
                // Automated: bot delivers — no "Mark Sent" button. Calm status
                // pill instead so the seller knows nothing is required of them.
                isSeller && t.state === 'PENDING_SELLER_SEND' && automated &&
                  h('span', { className: 'trade-auto-status' }, h(MaterialIcon, { name: 'lock', size: 16 }), 'Delivering automatically'),
                // Manual fallback: seller marks the Steam offer as sent.
                isSeller && !late && t.state === 'PENDING_SELLER_SEND' && !automated &&
                  h('button', { className: 'buy-btn', disabled: busy, onClick: () => onSent(t.id), 'aria-label': `Mark Sent for ${rowName}` }, 'Mark Sent'),
                isBuyer && t.state === 'PENDING_BUYER_CONFIRM' && !botOfferFailed &&
                  !(botOfferState && botOfferState !== 'accepted') &&
                  // "Confirm receipt" is what the bell, the email and the
                  // Inbox tip beside this row tell the buyer to click.
                  h('button', { className: 'buy-btn', disabled: busy, onClick: () => onConfirm(t), 'aria-label': `Confirm receipt for ${rowName}` }, 'Confirm receipt'),
                !['VERIFIED','CANCELLED','DISPUTED'].includes(t.state) &&
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    disabled: busy, onClick: () => onDispute(t.id)
                  }, 'Dispute'),
                // Leave review — only the buyer of a VERIFIED trade. Opens
                // the proper review modal below instead of native prompts.
                // Backend is idempotent so re-reviewing updates the same row.
                isBuyer && t.state === 'VERIFIED' &&
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    disabled: busy,
                    onClick: () => openReview(t),
                    'aria-label': (myReviews[t.id] ? 'Edit Review for ' : 'Leave Review for ') + rowName
                  }, myReviews[t.id] ? 'Edit Review' : 'Leave Review'),
                // Request refund — opens a support ticket pre-filled with
                // the trade metadata (id, item, price, date). Buyer-only on
                // VERIFIED trades; sellers have a separate dispute channel.
                // Without this buyers had no obvious "something went wrong"
                // path once escrow released — they'd cold-open a ticket and
                // paste trade details by hand.
                isBuyer && t.state === 'VERIFIED' &&
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    style: { color: 'var(--warn)' },
                    disabled: busy,
                    onClick: () => openRefundForTrade(t)
                  }, '↩ Request refund'),
                // Report counterparty — opens a FRAUD support ticket
                // scoped to the specific trade. Distinct from Dispute
                // (which is "this trade has an issue, release/cancel
                // through the state machine"). Report is for "this
                // counterparty behaved badly — scam, harassment" and
                // should be escalated to support outside the trade.
                // SkinBox's own sale has no person to report: that is a support question.
                !isSeller && isBuyer && t.sellerUserId == null && !['VERIFIED','CANCELLED'].includes(t.state) &&
                  h('a', {
                    className: 'btn btn-ghost btn-sm',
                    href: '/support?topic=trade&trade=' + t.id,
                    'aria-label': `Contact support about ${rowName}`
                  }, 'Contact support'),
                (isSeller || (isBuyer && t.sellerUserId != null)) && !['VERIFIED','CANCELLED'].includes(t.state) &&
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    disabled: busy,
                    title: 'Report the other party to support (scam / harassment)',
                    'aria-label': `Report ${t.counterpartyName || (isSeller ? 'the buyer' : 'the seller')} on ${rowName}`,
                    // Batch 817 — opens a drawer instead of the legacy
                    // two-step window.prompt. Drawer state lives at the
                    // TradesTab level so a dismissed trade row doesn't
                    // strand a half-filled form.
                    onClick: () => setReportUserTrade({
                      ...t,
                      __target: isSeller ? t.buyerUserId : t.sellerUserId,
                      __isSeller: isSeller
                    })
                  }, 'Report'),
                // Private chat toggle — only meaningful while the trade
                // is still live. Shows messages count when closed so the
                // user sees there's unread activity without opening.
                !['CANCELLED'].includes(t.state) && !(t.state === 'DISPUTED' && openChat !== t.id) &&
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    style: { color: t.unreadCount > 0 ? 'var(--blue-t)' : null },
                    onClick: () => toggleChat(t.id),
                    'aria-label': (openChat === t.id ? 'Hide chat for ' : 'Chat about ') + rowName
                      + (t.unreadCount > 0 && openChat !== t.id ? ` (${t.unreadCount} unread)` : ''),
                    title: t.unreadCount > 0
                      ? `${t.unreadCount} unread message${t.unreadCount === 1 ? '' : 's'} from the counterparty`
                      : 'Private chat with the other trade participant'
                  },
                    // Speech-bubble glyph (✕ when open) — matches the staff
                    // trade-chat button. Previously a bare em-dash '—' that
                    // rendered as a stray dash glued to the label ("—Chat").
                    openChat === t.id ? '✕ ' : '',
                    openChat === t.id ? 'Hide chat' : 'Chat',
                    // Unread badge — accent-coloured pill with the
                    // server-side count. Only shown when > 0 AND chat
                    // panel is closed (open + you've scrolled = read).
                    t.unreadCount > 0 && openChat !== t.id && h('span', {
                      style: { marginLeft: 6, fontSize: 12, fontWeight: 650, color: '#0b0f1a', background: 'var(--red)', padding: '0 6px', borderRadius: 'var(--r-ctl)', minWidth: 14, display: 'inline-block', textAlign: 'center' }
                    }, t.unreadCount > 99 ? '99+' : t.unreadCount),
                    (chatThreads[t.id] || []).length > 0 && !(t.unreadCount > 0 && openChat !== t.id) &&
                      h('span', { style: { marginLeft: 6, fontSize: 12, color: 'var(--text-muted)' } },
                        '· ' + chatThreads[t.id].length)
                  ),
                // A buyer can cancel only before the seller accepts, or while an
                // automated send is pending: the server refuses a buyer cancel on a
                // hand-delivered trade once the seller has accepted it.
                ((isSeller && ['PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND'].includes(t.state))
                  || (isBuyer && (t.state === 'PENDING_SELLER_ACCEPT' || (t.state === 'PENDING_SELLER_SEND' && automated)))) &&
                  h('button', {
                    className: 'btn btn-danger btn-sm',
                    disabled: busy, onClick: () => onCancel(t.id)
                  }, 'Cancel'),
                // Inline last-message preview — shown only when the chat
                // panel is closed (open = the user is reading the full
                // thread). Server-truncated to 80 chars (batch 283).
                // Counterparty name prefix when the message is from
                // them, "you:" prefix when it's the user's own message.
                t.lastMessage && openChat !== t.id && h('div', {
                  style: { fontSize: 13, color: 'var(--text-muted)', marginTop: 4, fontStyle: 'italic', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' },
                  title: `Last message · ${new Date(t.lastMessage.createdAt).toLocaleString()}`
                },
                  h('span', { style: { fontWeight: 650, fontStyle: 'normal' } },
                    me && t.lastMessage.senderUserId === me.id
                      ? 'you: '
                      : `${t.counterpartyName || 'them'}: `),
                  h('span', { dir: 'auto' }, t.lastMessage.body)
                )
              ),
              // Trade Protection — optional paid buyer add-on. The panel
              // owns its own data fetching (quote + protection state) and
              // self-selects which of three states to render: an opt-in
              // panel for an unprotected buyer in escrow, a "Protected"
              // badge for both parties once cover is on, or nothing.
              // Spans the full grid like the chat panel below. `onChanged`
              // re-pulls the trade list so the row picks up the new
              // `protected` flag on the next render.
              h(TradeProtectionPanel, { trade: t, me, onChanged: load }),
              openChat === t.id && h('div', {
                className: 'acct-note', style: { gridColumn: '1 / -1' }
              },
                h('div', {
                  ref: chatScrollRef,
                  style: { maxHeight: 200, overflowY: 'auto', marginBottom: 8, display: 'flex', flexDirection: 'column', gap: 6 }
                },
                  chatErrors[t.id] && (chatThreads[t.id] || []).length === 0
                    ? h('div', { role: 'alert', style: { fontSize: 13, color: 'var(--text-muted)', textAlign: 'center', padding: 8 } },
                        "Couldn't load messages. ",
                        // The notice goes away once the messages load; move on to the reply box.
                        h('button', { className: 'btn btn-sm', onClick: (e) => { focusPastOnUnmount(e.currentTarget, 'input[aria-label="Message to your trade partner"]'); loadChat(t.id); } }, 'Retry'))
                  : (chatThreads[t.id] || []).length === 0
                    ? h('div', { style: { fontSize: 13, color: 'var(--text-muted)', textAlign: 'center', padding: 8 } },
                        'No messages yet. Send the first one — the other party will see a notification.')
                    : chatThreads[t.id].map(m => {
                        const mine = m.senderUserId === me?.id;
                        return h('div', {
                          key: m.id,
                          style: { alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '80%', padding: '6px 10px', borderRadius: 'var(--r-ctl)', background: mine ? 'var(--bg-2)' : 'var(--bg-card)', border: '1px solid ' + (mine ? 'var(--line-2)' : 'var(--border)'), fontSize: 13 }
                        },
                          // Redacted messages (batch 349) — staff soft-redacted this
                          // row so the body is cleared and a placeholder renders in
                          // its place. Styled muted + italic so participants can
                          // tell moderation intervened without reading the original.
                          m.redactedAt
                            ? h('div', {
                                style: { color: 'var(--text-muted)', fontStyle: 'italic', display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 },
                                title: 'Removed ' + new Date(m.redactedAt).toLocaleString()
                              },
                                h('span', null, '—'),
                                h('span', null, 'Message removed by moderators')
                              )
                            : h('div', { dir: 'auto', style: { color: 'var(--text-primary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                                // Auto-linkify URLs (batch 441) — Steam trade
                                // URLs are the most-pasted payload here.
                                linkifyText(m.body, 'tcm-' + m.id)
                              ),
                          h('div', { style: { fontSize: 12, color: 'var(--text-muted)', marginTop: 2, display: 'flex', alignItems: 'center', gap: 6 } },
                            h('span', { title: m.createdAt ? new Date(m.createdAt).toLocaleString() : undefined },
                              (mine ? 'You' : (t.counterpartyName || 'Other')) + ' · ' + timeAgo(m.createdAt)),
                            // Read receipt — only on OWN messages (batch 280).
                            // ✓✓ in accent when the counterparty has loaded the
                            // thread; ✓ in muted when still unread. Tooltip
                            // shows the absolute "read at" timestamp.
                            // Named marks: a screen reader read a bare "check mark",
                            // and the meaning was only in a hover tooltip.
                            mine && (m.readAt
                              ? h('span', {
                                  style: { color: 'var(--ink)', fontWeight: 650 },
                                  role: 'img',
                                  'aria-label': 'Read ' + new Date(m.readAt).toLocaleString(),
                                  title: 'Read ' + new Date(m.readAt).toLocaleString()
                                }, '✓✓')
                              : h('span', {
                                  style: { color: 'var(--text-muted)' },
                                  role: 'img',
                                  'aria-label': 'Sent, not read yet',
                                  title: 'Sent — counterparty has not opened the thread yet'
                                }, '✓'))
                          )
                        );
                      })
                ),
                // Quick-reply chips — one-tap common trade-flow phrases.
                // Fills the draft so the user can tweak before sending, or
                // hit Enter / Send immediately. Role-aware: sellers see
                // "Sent the trade" / "Give me 5 min", buyers see "Got it,
                // thanks" / "Confirmed on my end". Trade-URL-missing state
                // shows a prompt for it.
                // A completed or cancelled trade's chat is read-only (TRADE_CLOSED).
                // Not in a dispute: "Got the item, thanks!" one tap away would settle it by mistake.
                !['VERIFIED', 'CANCELLED', 'DISPUTED'].includes(t.state) && (() => {
                  const isBuyer = me && t.buyerUserId === me.id;
                  const base = [
                    { l: 'Hey',          v: 'Hey — when you\'re ready.' },
                    { l: '5 min',        v: "Give me 5 minutes and I'll be right with you." },
                    { l: 'Trade URL?',   v: `Can you send me your Steam trade URL? It's under Profile → Personal Info on ${BRAND.name}.` }
                  ];
                  const sellerOnly = [
                    { l: '✈ Sent',         v: "I've sent the Steam trade offer — accept it on your end to confirm." }
                  ];
                  const buyerOnly = [
                    { l: 'Got it',       v: "Got the item, thanks! Marking as confirmed now." }
                  ];
                  const chips = [...(isBuyer ? buyerOnly : sellerOnly), ...base];
                  return h('div', { style: { display: 'flex', gap: 4, flexWrap: 'wrap', marginBottom: 6 } },
                    chips.map(c => h('button', {
                      key: c.l,
                      className: 'btn btn-ghost btn-sm',
                      onClick: () => { setChatDraft(c.v); chatInputRef.current?.focus(); },
                      title: c.v
                    }, c.l))
                  );
                })(),
                (t.state === 'VERIFIED' || t.state === 'CANCELLED')
                  ? h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } },
                      t.state === 'CANCELLED'
                        ? 'This trade was cancelled, so the chat is read-only.'
                        : 'This trade is complete, so the chat is read-only.')
                  : h('div', { className: 'inline-cta-row', style: { display: 'flex', gap: 6 } },
                  h('input', {
                    ref: chatInputRef,
                    className: 'chat-input',
                    style: { flex: 1 },
                    placeholder: t.state === 'DISPUTED' ? 'What happened? Paste your links here…' : 'Type a message…',
                    'aria-label': 'Message to your trade partner',
                    value: chatDraft,
                    maxLength: 2000,
                    onChange: e => { setChatDraft(e.target.value); if (!e.target.value.trim()) dropUnsent('sb_chat_unsent'); },
                    // Enter that ends an IME composition (Japanese, Chinese, Korean) picks
                    // the word; it must not send the half-typed message.
                    onKeyDown: e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); sendChat(t.id); } }
                  }),
                  h('button', {
                    className: 'btn btn-accent btn-sm',
                    // aria-disabled keeps focus on Send while the message posts; sendChat ignores empty or in-flight sends.
                    'aria-disabled': (chatSending || !chatDraft.trim()) || undefined,
                    onClick: () => sendChat(t.id)
                  }, chatSending ? '…' : 'Send')
                )
              )
            );
          })
        ),
    // Review modal — overlays the trades tab when `reviewTrade` is set.
    // Clean star picker + textarea + submit, no native prompts.
    // A click outside (or on the X) while sending is ignored, as Escape is,
    // so the result or error isn't lost with the closed form.
    reviewTrade && h('div', { className: 'modal-backdrop', onClick: reviewClose },
      h('div', {
        ref: reviewPanelRef,
        className: 'modal review-modal',
        onClick: e => e.stopPropagation(),
        style: { maxWidth: 480, padding: 0 },
        // Batch 829 — review modal a11y. Matches the pattern from
        // batches 821/826/827: role=dialog + aria-modal + aria-
        // labelledby on the heading. Escape-to-close + focus trap
        // are wired via useDialogA11y in TradesTab so the ref above
        // pulls focus into the modal on open and restores it on close.
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'review-modal-title'
      },
        h('div', { style: { padding: '24px 26px 20px' } },
          h('div', { id: 'review-modal-title', style: { fontSize: 20, fontWeight: 650, color: 'var(--text-primary)', marginBottom: 4 } },
            // Opened from "Edit Review", it edits the review already posted.
            myReviews[reviewTrade.id] ? 'Edit your review' : 'Leave a review'),
          h('div', { style: { fontSize: 13, color: 'var(--text-muted)', marginBottom: 18 } },
            'For "', h('strong', { style: { color: 'var(--text-secondary)' } }, reviewTrade.itemName || ('Trade #' + reviewTrade.id)), '"'),

          // Star picker — batch 842 upgrade: proper WAI-ARIA radio
          // group with arrow-key navigation and roving tabindex so a
          // keyboard-only user can land on the currently-selected star,
          // then tap ← / → to move between choices. Previously used
          // aria-pressed which screen readers announce as "toggle
          // button" rather than as a single-choice rating control.
          h('div', {
            style: { display: 'flex', justifyContent: 'center', gap: 6, marginBottom: 18 },
            role: 'radiogroup',
            'aria-label': 'Star rating (1 to 5)'
          },
            [1, 2, 3, 4, 5].map(n => h('button', {
              key: n,
              role: 'radio',
              'aria-checked': reviewStars === n,
              'aria-label': n + (n === 1 ? ' star' : ' stars'),
              // Roving tabindex — only the selected star gets focus, the
              // first one while none is chosen.
              // Tab lands on the current pick; Shift-Tab exits group.
              tabIndex: (reviewStars || 1) === n ? 0 : -1,
              onClick: () => setReviewStars(n),
              onKeyDown: (e) => {
                let next = null;
                if (e.key === 'ArrowRight' || e.key === 'ArrowUp')   next = Math.min(5, n + 1);
                else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(1, n - 1);
                else if (e.key === 'Home') next = 1;
                else if (e.key === 'End')  next = 5;
                if (next != null) {
                  e.preventDefault();
                  setReviewStars(next);
                  // Move focus to the newly-selected star so the
                  // keyboard user sees their own selection.
                  // Read the group now: React clears currentTarget once the
                  // handler returns, so inside the frame callback it was null.
                  const group = e.currentTarget.parentElement;
                  requestAnimationFrame(() => {
                    const btns = group?.querySelectorAll('button[role="radio"]');
                    if (btns && btns[next - 1]) btns[next - 1].focus();
                  });
                }
              },
              style: { background: 'transparent', border: 'none', padding: 4, cursor: 'pointer', fontSize: 36, color: n <= reviewStars ? 'var(--warn)' : 'var(--border-light)', textShadow: n <= reviewStars ? '0 0 12px var(--warn-soft)' : 'none', transition: 'color 0.12s, transform 0.12s', transform: n <= reviewStars ? 'scale(1.05)' : 'scale(1)' }
            }, '★'))
          ),

          h('div', {
            id: 'review-modal-stars',
            style: { textAlign: 'center', fontSize: 13, color: 'var(--text-muted)', marginBottom: 16 }
          },
            {0: REVIEW_NEEDS_STARS, 1: 'Terrible experience', 2: 'Poor', 3: 'Okay', 4: 'Good', 5: 'Excellent'}[reviewStars]
          ),

          h('textarea', {
            className: 'price-input',
            'aria-label': 'Optional review text (max 500 characters)',
            placeholder: "Optional — what went well or didn't? (max 500 chars)",
            value: reviewText,
            readOnly: reviewBusy || reviewDone,
            maxLength: 500,
            onChange: e => setReviewText(e.target.value),
            style: { width: '100%', minHeight: 88, padding: '10px 12px', resize: 'vertical', marginBottom: 4 }
          }),
          h('div', { style: { fontSize: 12, color: 'var(--text-muted)', textAlign: 'right', marginBottom: 14 } },
            reviewText.length + ' / 500'
          ),

          reviewErr && h('div', {
            role: 'alert',
            className: 'acct-note bad'
          }, reviewErr),

          reviewDone && h('div', {
            className: 'acct-note ok', style: { textAlign: 'center' }
          }, 'Review saved'),

          h('div', { style: { display: 'flex', gap: 10 } },
            h('button', {
              className: 'btn btn-ghost',
              style: { flex: 1, justifyContent: 'center' },
              onClick: closeReview,
              disabled: reviewBusy
            }, 'Cancel'),
            h('button', {
              className: 'btn btn-accent',
              style: { flex: 2, justifyContent: 'center' },
              onClick: submitReview,
              // aria-disabled, not disabled: a disabled button drops focus to <body> mid-submit.
              'aria-describedby': reviewStars ? undefined : 'review-modal-stars',
              'aria-disabled': (reviewBusy || reviewDone || !reviewStars) || undefined
            }, reviewBusy ? 'Submitting…' : (reviewDone ? 'Saved' : 'Submit review'))
          )
        ),
        // Last in the markup so focus opens on the stars, not on Close.
        h('button', { className: 'modal-close', onClick: reviewClose, 'aria-label': 'Close' }, '✕')
      )
    ),
    // Trade confirm modal — guards the buyer's final release-funds action.
    // Shows item, price, 2% platform fee, and the estimated seller payout so
    // the buyer sees exactly what they're confirming before escrow flips.
    confirmTrade && h('div', { className: 'modal-backdrop', onClick: () => !busy && setConfirmTrade(null) },
      h('div', {
        ref: confirmPanelRef,
        className: 'trade-confirm-modal',
        onClick: e => e.stopPropagation(),
        // Batch 826 — escrow-release is financially irreversible, so
        // the modal gets proper a11y: role=dialog + aria-modal so
        // screen readers announce it, aria-labelledby on the title so
        // the content is readable in the dialog announcement.
        // Batch 1167 — Escape-to-close, focus trap, and restore-focus
        // are wired via useDialogA11y at the TradesTab level (the ref
        // above carries it). Can't add hooks inside a conditional
        // render so they have to live on the parent component.
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'trade-confirm-title'
      },
        h('div', { className: 'trade-confirm-title', id: 'trade-confirm-title' }, 'Confirm receipt'),
        h('div', { className: 'trade-confirm-sub' },
          'You are about to release funds to the seller. This cannot be undone. Only confirm if you have received the Steam trade offer and accepted it.'),
        h('div', { className: 'trade-confirm-detail' },
          h('div', { className: 'trade-confirm-row' },
            h('span', { className: 'trade-confirm-k' }, 'Item'),
            h('span', { className: 'trade-confirm-v' }, confirmTrade.itemName || ('Trade #' + confirmTrade.id))
          ),
          // Seller identity + Steam profile link (batch 401). Guards
          // against the "I confirmed the wrong trade" foot-gun — a buyer
          // with multiple pending trades can double-check here that the
          // Steam offer they accepted came from THIS seller's Steam
          // account before releasing funds.
          confirmTrade.counterpartyName && h('div', { className: 'trade-confirm-row' },
            h('span', { className: 'trade-confirm-k' }, 'Seller'),
            h('span', { className: 'trade-confirm-v', style: { display: 'flex', alignItems: 'center', gap: 8 } },
              confirmTrade.counterpartyAvatarUrl && h('img', {
                src: confirmTrade.counterpartyAvatarUrl,
                alt: '',
                style: { width: 20, height: 20, borderRadius: '50%' }
              }),
              confirmTrade.counterpartyName,
              confirmTrade.counterpartySteamProfileUrl && h('a', {
                href: confirmTrade.counterpartySteamProfileUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                className: 'trade-confirm-link',
                title: 'Open seller Steam profile to verify the incoming offer came from this account'
              }, 'verify ↗')
            )
          ),
          // Batch 780 — Steam offer link surfaced at confirm time (if
          // the seller attached one at Mark-Sent via batch 773). Lets
          // the buyer open the exact offer in a new tab to verify the
          // items, trade partner, and amount before releasing escrow.
          // Hidden on legacy trades without a captured URL.
          confirmTrade.tradeOfferUrl && /^https:\/\/steamcommunity\.com\/tradeoffer\//.test(confirmTrade.tradeOfferUrl) && h('div', { className: 'trade-confirm-row' },
            h('span', { className: 'trade-confirm-k' }, 'Steam offer'),
            h('span', { className: 'trade-confirm-v', style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('a', {
                href: confirmTrade.tradeOfferUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
                style: { color: 'var(--blue-t)', textDecoration: 'underline', fontSize: 13 },
                title: 'Re-check the Steam offer in a new tab before releasing funds'
              }, 'Open offer ↗')
            )
          ),
          h('div', { className: 'trade-confirm-row' },
            h('span', { className: 'trade-confirm-k' }, 'Price you paid'),
            h('span', { className: 'trade-confirm-v' }, fmt(confirmTrade.price || 0))
          ),
          h('div', { className: 'trade-confirm-row' },
            h('span', { className: 'trade-confirm-k' }, 'Platform fee (2%)'),
            h('span', { className: 'trade-confirm-v muted' }, fmt(platformFee(confirmTrade.price || 0)))
          ),
          h('div', { className: 'trade-confirm-row' },
            h('span', { className: 'trade-confirm-k' }, 'Seller will receive'),
            // sellerPayout(), not price * 0.98 — the server rounds the FEE and
            // subtracts, so on a split-cent price (.25 / .75) the naive form
            // promised the seller a cent the server will not pay.
            h('span', { className: 'trade-confirm-v accent' }, fmt(sellerPayout(confirmTrade.price || 0)))
          )
        ),
        h('div', { className: 'trade-confirm-actions' },
          h('button', {
            className: 'btn btn-ghost',
            onClick: () => setConfirmTrade(null),
            disabled: busy
          }, 'Not yet'),
          h('button', {
            className: 'btn btn-accent',
            onClick: runConfirm,
            disabled: busy
          }, busy ? 'Confirming…' : 'Release funds')
        )
      )
    ),
    // Batch 816 — Mark Sent drawer. Replaces the window.prompt call
    // with a proper inline dialog that shows the trade context (item,
    // buyer, price) so the seller is sure which trade they're
    // marking sent, and gives live regex validation on the URL input
    // matching the server-side check.
    markSentTrade && h(MarkSentDrawer, {
      trade: markSentTrade,
      onCancel: () => setMarkSentTrade(null),
      onSubmit: (url) => submitMarkSent(markSentTrade.id, url)
    }),
    // Batch 817 — Report counterparty drawer. Replaces the two-step
    // window.prompt flow with a structured picker + textarea. Still
    // submits to the same `reportUser` API used by the legacy flow.
    reportUserTrade && h(ReportCounterpartyDrawer, {
      meId: me?.id,
      trade: reportUserTrade,
      onCancel: () => { dropUnsent('sb_report_trade_unsent'); setReportUserTrade(null); },
      onSubmitted: () => { dropUnsent('sb_report_trade_unsent'); setReportUserTrade(null); }
    }),
    // Dispute drawer (batch 275) — opens when the row's "Dispute"
    // button is clicked. Submitting fires the existing tradeDispute
    // API and reloads the trade list so the row flips to DISPUTED.
    disputeTrade && h(DisputeTradeDrawer, {
      trade: disputeTrade,
      isSeller: me && disputeTrade.sellerUserId === me.id,
      meId: me?.id,
      onCancel: () => { dropUnsent('sb_dispute_unsent'); setDisputeTrade(null); },
      onSubmitted: async () => {
        // Batch 889 — name the item + bind the response-time SLO into
        // the toast so the filer gets concrete expectations (≤4h for
        // trade/payment issues per the SLO page) instead of a vague
        // "staff will review".
        const label = disputeTrade.itemName ? `"${disputeTrade.itemName}"` : `trade #${disputeTrade.id}`;
        setDisputeTrade(null);
        focusRowRef.current = disputeTrade.id;
        // A protected buyer's dispute pays the cover out at once; refresh the
        // header balance so it doesn't show the pre-payout figure.
        try { window.dispatchEvent(new Event('sb:wallet-changed')); } catch (_) {}
        await load();
        toast(`Dispute filed on ${label}. Staff will respond as soon as they can.`, 'ok');
      }
    }),
    // Refund-request drawer (batch 426). Replaces the previous
    // window.prompt — gives the user a context-anchored form with the
    // trade summary inline + a generous textarea for the reason.
    refundTrade && h('div', {
      className: 'cart-confirm-backdrop',
      onClick: refundClose
    },
      h('div', {
        ref: refundPanelRef,
        className: 'cart-confirm-panel',
        onClick: e => e.stopPropagation(),
        // Batch 840 — refund-request drawer a11y. Inline drawer
        // (not extracted to a function) so we add role=dialog +
        // aria-modal + aria-labelledby directly on the panel.
        // Batch 1167 — Escape, focus trap, and restore-focus are
        // wired via useDialogA11y at the TradesTab level (the ref
        // above carries it).
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'refund-drawer-title'
      },
        h('div', { className: 'cart-confirm-title', id: 'refund-drawer-title' }, 'Request a refund'),
        h('div', { className: 'cart-confirm-sub' },
          'The seller has already been paid for this trade, so a refund is not certain. This sends support a ticket with the trade details, and staff will answer as soon as they can.'),
        h('div', { className: 'dlg-body' },
        h('div', {
          className: 'acct-note'
        },
          h('strong', { style: { color: 'var(--text-primary)' } },
            refundTrade.itemName || ('Trade #' + refundTrade.id)),
          h('br', null),
          'Trade #', refundTrade.id, ' · paid ',
          h('strong', null, fmt(refundTrade.price ?? 0)),
          refundTrade.counterpartyName && h('span', null, ' · seller ',
            h('strong', null, refundTrade.counterpartyName))
        ),
        h('textarea', {
          className: 'price-input',
          'aria-label': 'Refund / dispute reason',
          placeholder: "What went wrong? (item not received, item doesn't match, seller unresponsive…)",
          maxLength: 1000,
          value: refundReason,
          readOnly: refundBusy,
          onChange: e => setRefundReason(e.target.value)
        }),
        h('div', { className: 'dlg-count' }, refundReason.length, ' / 1000')),
        h('div', { className: 'cart-confirm-actions' },
          h('button', {
            className: 'btn btn-ghost',
            disabled: refundBusy,
            onClick: refundClose
          }, 'Cancel'),
          h('button', {
            className: 'btn btn-accent',
            disabled: refundBusy || !(refundReason || '').trim(),
            onClick: submitRefund
          }, refundBusy ? 'Submitting…' : 'Submit request')
        )
      )
    )
  );
}

// In-flight ids for the API key Revoke and watchlist alert ✕ buttons.
const revokeInFlight = new Set();
// Counter / raise refusals the sender can put right in the form he has open.
const OFFER_FORM_FIXABLE = new Set(['INVALID_COUNTER', 'COUNTER_TOO_HIGH', 'COUNTER_NOT_HIGHER',
  'INVALID_RAISE', 'RAISE_NOT_HIGHER', 'RAISE_AT_OR_ABOVE_ASK', 'PRICE_TOO_HIGH', 'MESSAGE_TOO_LONG']);
const alertCancelInFlight = new Set();
// A Retry gives way to a spinner; land on the open Profile tab, not <body>.
const PROFILE_TAB_NOW = '.profile-tabs [role="tab"][aria-selected="true"]';
// Profile sub-tab state in ?view=, replaced in place (no new history entry).
function setViewParam(v, key = 'view') {
  try {
    const qs = new URLSearchParams(window.location.search);
    if (v) qs.set(key, v); else qs.delete(key);
    const next = qs.toString();
    window.history.replaceState(window.history.state, '', window.location.pathname + (next ? '?' + next : ''));
  } catch (_) {}
}
function ProfileOffersTab({ onTopUp, wallet }) {
  // Two tabs (incoming / outgoing) with accept / reject / counter / cancel
  // buttons right on each row. Countering opens an inline input, so the user
  // never leaves the list. Reject + cancel confirm via native prompt.
  const [data, setData] = useState(null);
  // A failed offers fetch must surface a Retry affordance, NOT read as "no
  // offers" — incoming offers are pending money decisions (a buyer's bid on
  // your item); a false-empty on an HTTP 500 makes a seller think offers
  // vanished. Mirrors the ProfileListingsTab err/aliveRef pattern. The silent
  // tab-focus refresh keeps last-good data on error instead of flipping to
  // the card.
  const [err, setErr] = useState(false);
  const aliveRef = useRef(true);
  // ?view= keeps the direction across a reload, as /offers/outgoing does.
  const [tab, setTabState] = useState(() => {
    try { return new URLSearchParams(window.location.search).get('view') === 'outgoing' ? 'outgoing' : 'incoming'; }
    catch { return 'incoming'; }
  });
  const setTab = (t) => { setTabState(t); setViewParam(t === 'outgoing' ? t : null); };
  const [busy, setBusy] = useState(false);
  // Synchronous re-entrancy latch (matches the trades busyRef / buyConfirmBusyRef
  // / wallet submittingRef). doAccept/doCounter/doRaise set setBusy AFTER their
  // await, so a rapid double-click fires the money action twice before the
  // disabled state lands. busyRef gates it synchronously; it auto-resets because
  // `busyRef.current = busy` re-syncs on every render after setBusy(false).
  const busyRef = useRef(busy); busyRef.current = busy;
  const [counterFor, setCounterFor] = useState(null);
  const [counterAmt, setCounterAmt] = useState('');
  // Batch 645 — sort dropdown. Heavy sellers with dozens of pending
  // offers want to prioritise "which should I accept first?". Options:
  //   newest  (default — mirrors the old unsorted behaviour closely)
  //   oldest  (clear the backlog top-down)
  //   amount  (highest cash first — "best offer" sort)
  //   closest (nearest to ask — lowest discount %, i.e. least concession)
  // Persisted per-tab so the Incoming and Outgoing views can keep
  // different sort defaults ("amount" for incoming, "newest" for
  // outgoing are typical power-user picks).
  const [sortBy, setSortBy] = useState(() => {
    try { return localStorage.getItem('sb_offers_sort') || 'newest'; }
    catch { return 'newest'; }
  });
  const setSort = (v) => {
    setSortBy(v);
    try { localStorage.setItem('sb_offers_sort', v); } catch (_) {}
  };
  // Date-range filter for the offers CSV export — bounds pass through
  // to /api/profile/offers.csv as ?from=&to= so a quarterly slice can
  // be downloaded for accounting reconciliation. Not applied to the
  // on-screen list because power-users sort by status and amount, not
  // date — but the bounds DO show on the CSV link tooltip.
  const [offersDateFrom, setOffersDateFrom] = useState(null);
  const [offersDateTo,   setOffersDateTo]   = useState(null);

  // Raw fetch both lists (not fetchIncoming/OutgoingOffers, which swallow
  // non-2xx into []) so a server error surfaces the Retry card instead of a
  // false "no offers". Throws if either leg is non-2xx.
  const fetchBoth = useCallback(async () => {
    const [ri, ro] = await Promise.all([
      fetch('/api/offers/incoming', { credentials: 'same-origin' }),
      fetch('/api/offers/outgoing', { credentials: 'same-origin' })
    ]);
    if (!ri.ok || !ro.ok) throw new Error('HTTP ' + (ri.ok ? ro.status : ri.status));
    const [i, o] = await Promise.all([ri.json(), ro.json()]);
    return { incoming: Array.isArray(i) ? markLapsedOffers(i) : [], outgoing: Array.isArray(o) ? markLapsedOffers(o) : [] };
  }, []);
  // Newest read wins: a tab-focus refresh still in flight when the seller
  // accepted answered after the post-accept reload and showed the offer as
  // pending again, Accept button and all.
  const offersSeqRef = useRef(0);
  const load = useCallback(async () => {
    const seq = ++offersSeqRef.current;
    setErr(false);
    setData(null);
    try {
      const d = await fetchBoth();
      if (seq !== offersSeqRef.current) return;
      if (aliveRef.current) setData(d);
      // Accept / reject / counter here reload through this; tell the nav
      // Offers badge too, as the Offers page does.
      window.dispatchEvent(new Event('sb:offers-changed'));
    }
    catch (_) { if (aliveRef.current && seq === offersSeqRef.current) setErr(true); }
  }, [fetchBoth]);
  // Silent refresh — same fetch pair, but doesn't flash the spinner by
  // clearing `data` first. Best-effort: on error it KEEPS the last-good data
  // (no overwrite with [], no error card) since it's a background tab-focus
  // refresh, not a user-initiated load.
  const silentRefresh = useCallback(async () => {
    // Reads the generation without bumping it, so a reload started after
    // this (an accept, a reject) always wins over it.
    const seq = offersSeqRef.current;
    try { const d = await fetchBoth(); if (aliveRef.current && seq === offersSeqRef.current) setData(d); } catch (_) {}
  }, [fetchBoth]);
  // "Cancel all pending" reloads behind a spinner and is gone after; land on the selected tab, not <body>.
  const tabFocusAfterLoadRef = useRef(false);
  useEffect(() => {
    if (!tabFocusAfterLoadRef.current || data == null) return;
    tabFocusAfterLoadRef.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    document.querySelector('.offer-tabs [role="tab"][aria-selected="true"]')?.focus();
  }, [data]);
  useEffect(() => {
    aliveRef.current = true;
    load();
    return () => { aliveRef.current = false; };
  }, [load]);
  // Batch 665 — tab-focus silent refresh (mirrors the Trades tab + the
  // wallet). When the tab flips back to visible, refetch both offer
  // lists without a spinner flash. Critical for sellers who leave the
  // Offers tab open to watch for incoming offers from a second screen.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') silentRefresh();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [silentRefresh]);

  if (err) return h(LoadFailed, { title: "Couldn't load your offers",
    text: "Something went wrong fetching your offers. Nothing was lost — check your connection and try again.",
    onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); load(); } });
  if (data === null) return h('div', { className: 'spinner' });

  const run = async (fn) => {
    setBusy(true);
    try { await fn(); await load(); }
    finally { setBusy(false); }
  };
  // Batch 887 — explicit toasts on offer state transitions. `run` was
  // silent; sellers / buyers clicking accept/reject/cancel got no
  // confirmation beyond the row re-rendering in a new status pill.
  // Accept in particular is financially significant (wallet debit on
  // the buyer's side, trade opened on the seller's), so a visible
  // confirmation matters. Lookup the offer for item name + amount so
  // the toast cites what changed.
  const findOffer = (id) => (data?.incoming || []).find(o => o.id === id)
    || (data?.outgoing || []).find(o => o.id === id) || null;
  const doAccept = async (id) => {
    if (busyRef.current) return;
    const o = findOffer(id);
    if (o && !await (o.author === 'SELLER' ? askAcceptCounter(o, onTopUp) : okToSellForOffer(o))) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await acceptOffer(id);
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Accept failed', 'err'); silentRefresh(); return; }
      if (o?.author === 'SELLER') onTopUp && onTopUp(null);
      await load();
      walletChanged();
      const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
      // The server may charge less than the offer (the ask dropped below it).
      const paid = res?.finalPrice != null ? parseFloat(res.finalPrice) : parseFloat(o?.amount || 0);
      toast(o?.author === 'SELLER' ? `Accepted offer on ${label} for ${fmt(paid)} — trade opened.`
        : `Sold ${label} for ${fmt(paid)}. Next: open Trades to finish the sale.`, 'ok');
    } finally { setBusy(false); }
  };
  const doReject = async (id) => {
    if (busyRef.current) return;
    const o = findOffer(id);
    const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
    // Confirm — reject notifies the buyer and can't be undone; the ✕
    // button is small enough that a misclick shouldn't fire it.
    const ownCounter = o?.author === 'SELLER';
    if (!await askConfirm(ownCounter
      ? { title: `Withdraw your ${fmt(o?.amount || 0)} counter on ${label}?`, body: 'The buyer is told and can make a new offer.',
          confirmLabel: 'Withdraw counter', cancelLabel: 'Keep counter', danger: true }
      : { title: `Reject the ${fmt(o?.amount || 0)} offer on ${label}?`, body: "The buyer is notified and this can't be undone.",
          confirmLabel: 'Reject offer', cancelLabel: 'Keep offer', danger: true })) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await rejectOffer(id);
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Reject failed', 'err'); silentRefresh(); return; }
      await load();
      toast(ownCounter ? `Counter on ${label} withdrawn.` : `Offer on ${label} rejected.`, 'ok');
    } finally { busyRef.current = false; setBusy(false); }
  };
  const doCancel = async (id) => {
    if (busyRef.current) return;
    const o = findOffer(id);
    const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
    // Confirm — cancelling withdraws the offer (or declines a seller
    // counter); a single misclick shouldn't drop it silently.
    if (!await askConfirm({
      title: o?.author === 'SELLER' ? `Decline the ${fmt(o.amount || 0)} counter on ${label}?` : `Cancel the ${fmt(o?.amount || 0)} offer on ${label}?`,
      confirmLabel: o?.author === 'SELLER' ? 'Decline counter' : 'Cancel offer', cancelLabel: o?.author === 'SELLER' ? 'Keep counter' : 'Keep offer', danger: true
    })) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await cancelOffer(id);
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Cancel failed', 'err'); silentRefresh(); return; }
      await load();
      toast(`Your offer on ${label} was cancelled.`, 'ok');
    } finally { busyRef.current = false; setBusy(false); }
  };
  const doCounter = async (id) => {
    if (moneyInputError(counterAmt)) { toast(moneyInputError(counterAmt), 'err'); return; }
    const amt = parseMoneyInput(counterAmt);
    if (!amt || amt <= 0) { toast('Enter an amount above $0', 'err'); return; }
    if (busyRef.current) return;
    busyRef.current = true;
    const o = findOffer(id);
    setBusy(true);
    try {
      const res = await counterOffer(id, amt);
      if (res.code || res.error) { toast(res.message || res.error || 'Counter failed', 'err'); if (!OFFER_FORM_FIXABLE.has(res.code)) setCounterFor(null); silentRefresh(); return; }
      setCounterFor(null); setCounterAmt('');
      await load();
      // Batch 910 — name the item + counter amount so the user sees the
      // exact offer row that changed hands. Consistent with the
      // accept/reject/cancel toasts above.
      const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
      toast(`Counter sent on ${label} at ${fmt(amt)} — buyer notified.`, 'ok');
    } finally { setBusy(false); }
  };
  const doRaise = async (id) => {
    if (moneyInputError(counterAmt)) { toast(moneyInputError(counterAmt), 'err'); return; }
    const amt = parseMoneyInput(counterAmt);
    if (!amt || amt <= 0) { toast('Enter an amount above $0', 'err'); return; }
    if (busyRef.current) return;
    busyRef.current = true;
    const o = findOffer(id);
    setBusy(true);
    try {
      const { raiseOffer } = await import('./api.js');
      const res = await raiseOffer(id, amt);
      if (res.code || res.error) { toast(res.message || res.error || 'Raise failed', 'err'); if (!OFFER_FORM_FIXABLE.has(res.code)) setCounterFor(null); silentRefresh(); return; }
      setCounterFor(null); setCounterAmt('');
      await load();
      // Batch 910 — name the item + new offer amount + original so the
      // buyer sees the concrete change. Useful when they're raising one
      // of several outgoing offers in the list.
      const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
      const wasStr = o?.amount ? ` (was ${fmt(parseFloat(o.amount))})` : '';
      // A raise that meets the seller's auto-accept threshold is a sale.
      toast(res.status === 'ACCEPTED'
        ? `Offer accepted! You bought ${label} for ${fmt(amt)}. Track it in Trades.`
        : `Raised offer on ${label} to ${fmt(amt)}${wasStr}.`, 'ok');
    } finally { setBusy(false); }
  };

  const row = (o, isIncoming) => {
    const pct = Math.round(
      (1 - parseFloat(o.amount) / parseFloat(o.askingPrice || o.amount)) * 100
    );
    const isCountering = counterFor === o.id;
    const isPending = o.status === 'PENDING';
    const closedWhy = closedOfferWhy(o, isIncoming ? data.incoming : data.outgoing, isIncoming);
    const fromLabel = isIncoming
      ? ((o.author === 'SELLER' ? 'Your counter to ' : '') + (o.buyerName || 'anon'))
      : (o.author === 'SELLER' ? 'Seller counter' : 'Your offer');
    // Auto-decline window — OfferService stamps a server-computed
    // `expiresAt` on every PENDING offer (driven by the configurable
    // offer.auto-decline-days). Use it directly. The old code recomputed
    // a hardcoded 7-day TTL off updatedAt||createdAt — which drifted
    // from the real auto-decline whenever the config wasn't 7 days, and
    // mismatched the sweeper (it keys off updatedAt) on countered offers.
    // The standalone OffersModal already reads expiresAt; this matches it.
    const expiresChip = (() => {
      if (!isPending || !o.expiresAt) return null;
      const left = o.expiresAt - Date.now();
      if (left <= 0) return null;
      let label;
      if (left < 3600 * 1000)       label = Math.max(1, Math.round(left / 60_000)) + 'm';
      else if (left < 24 * 3600 * 1000) label = Math.max(1, Math.round(left / 3_600_000)) + 'h';
      else                               label = Math.max(1, Math.round(left / (24 * 3_600_000))) + 'd';
      const cls = left < 24 * 3600 * 1000 ? 'var(--red)'
               : left < 48 * 3600 * 1000 ? 'var(--warn)'
                                         : 'var(--text-faint)';
      return h('span', {
        style: { marginLeft: 8, color: cls, fontWeight: 650 },
        // Only the seller can counter (OfferService.counterOffer); the buyer
        // can raise or cancel their own offer.
        title: isIncoming
          ? 'This offer auto-declines after a period of inactivity. You can accept, reject, or counter before then.'
          : o.author === 'SELLER'
            ? "This offer auto-declines after a period of inactivity. You can accept or decline the seller's counter before then."
            : 'This offer auto-declines after a period of inactivity. The seller can accept, reject, or counter; you can raise or cancel before then.'
      }, ' · expires in ' + label);
    })();

    // Four cells, in the order `.offer-row`'s grid lays out (48px thumb ·
    // body · price · status), the same as the Offers window's rows. With no
    // thumb cell the item name was crushed into the 48px column, and the
    // price block carried `.offer-price` -- the struck-through "was" price
    // style -- so the offer itself read as crossed out.
    return h('div', { key: o.id, className: 'offer-row' },
      h('div', { className: 'item-thumb', 'aria-hidden': 'true', style: { width: 48, height: 48 } },
        // ItemImage draws the item glyph for a missing or broken image; a bare dash read as a blank tile.
        h(ItemImage, { item: { name: o.itemName, imageUrl: o.itemImageUrl }, variant: 'mini' })),
      h('div', { className: 'offer-body' },
        // Tiny thread chain indicator if this row is a counter or was countered
        // A buyer's raise is threaded to their earlier offer the same way a
        // seller counter is, so only SELLER rows are counters.
        o.parentOfferId && h('div', { className: 'offer-thread-tag', style: { alignSelf: 'flex-start' } },
          (o.author === 'SELLER' ? '↳ counter to #' : '↳ raise of #') + o.parentOfferId),
        h('div', { className: 'offer-title' }, o.itemName || ('Listing #' + o.listingId)),
        h('div', { className: 'offer-sub' },
          fromLabel, ' · ', timeAgo(o.createdAt),
          o.askingPrice && h('span', { style: { marginLeft: 8, color: 'var(--text-faint)' } },
            // Leading spaces: the gap is a margin, so without them a screen
            // reader ran the words together ("1h agoAsk:", "$5.00· expires").
            ' Ask: ', fmt(o.askingPrice)),
          expiresChip
        ),
        closedWhy && h('div', { className: 'offer-sub', 'data-testid': 'offer-closed-why' }, closedWhy)
      ),
      h('div', { className: 'offer-prices', style: { alignItems: 'flex-end' } },
        h('div', { className: 'offer-amt' }, fmt(o.amount)),
        pct > 0 && h('div', { className: 'offer-pct' }, '−' + pct + '%'),
        // Seller-side net-after-fee preview (batch 492). Shows the
        // seller what they'd receive if they accept this incoming
        // offer — 2% platform fee matches the trade-settlement
        // constant the backend uses. Only rendered on incoming
        // PENDING offers where the accept button is relevant.
        isIncoming && isPending && (() => {
          const amt = parseFloat(o.amount) || 0;
          if (amt <= 0) return null;
          const net = sellerPayout(amt);
          return h('div', {
            style: { fontSize: 12, color: 'var(--text-muted)', marginTop: 2 },
            title: 'Platform fee is 2%. Final payout lands in your wallet after buyer confirms receipt.'
          }, 'You\'d net ', h('span', { style: { color: 'var(--green)', fontWeight: 650 } }, fmt(net)));
        })()
      ),
      h('div', { className: 'offer-status-col' },
        h('div', { className: `wallet-tx-status ${o.status}` },
          o.status === 'PENDING'   ? 'Pending'
          : o.status === 'ACCEPTED'  ? 'Accepted'
          : o.status === 'REJECTED'  ? 'Rejected'
          : o.status === 'CANCELLED' ? 'Cancelled'
          : o.status === 'EXPIRED'   ? 'Expired'
          : o.status === 'COUNTERED' ? 'Countered'
          : o.status === 'CLOSED'    ? 'Closed'
          : o.status),
        // The seller's own counter waits on the buyer: no Accept / Counter /
        // Reject here (they failed, or told the buyer their own price was declined).
        isPending && isIncoming && o.author === 'SELLER' && h('div', { style: { fontSize: 12, color: 'var(--text-muted)', marginTop: 6 } },
          'Waiting on the buyer ',
          h('button', {
            className: 'btn btn-ghost btn-sm',
            style: { marginLeft: 4 },
            disabled: busy, onClick: () => doReject(o.id), title: 'Withdraw your counter'
          }, 'Withdraw')),
        isPending && isIncoming && o.author !== 'SELLER' && !isCountering && h('div', { style: { display: 'flex', gap: 4, marginTop: 6 } },
          h('button', { className: 'buy-btn', disabled: busy, onClick: () => doAccept(o.id), 'aria-label': 'Accept offer', title: 'Accept' }, 'Accept'),
          h('button', {
            className: 'btn btn-ghost btn-sm',
            // Start the counter halfway between offer and ask. It used to
            // start at offer + $1, which on any item under ~$2 above the
            // offer is already over the asking price -- so the form opened
            // with Send counter disabled and no amount that explained why.
            disabled: busy, onClick: () => {
              const offer = parseFloat(o.amount) || 0;
              const ask = parseFloat(o.askingPrice) || 0;
              setCounterFor(o.id);
              setCounterAmt(ask > offer ? ((offer + ask) / 2).toFixed(2) : (offer + 1).toFixed(2));
            },
            'aria-label': 'Counter offer', title: 'Counter'
          }, 'Counter'),
          h('button', {
            className: 'btn btn-danger btn-sm',
            disabled: busy, onClick: () => doReject(o.id),
            'aria-label': 'Reject offer', title: 'Reject'
          }, 'Reject')
        ),
        // Outgoing pending offers — author is the buyer (USER) or the
        // seller's counter waiting on the buyer (SELLER). USER rows get
        // Raise + Cancel; SELLER counters get Accept + Decline so the
        // buyer can settle the seller's reply without leaving the list.
        // Counter-back is "decline + make a fresh offer" by design — the
        // bargain thread always alternates author, so a buyer who wants
        // to push back declines this counter and re-offers.
        isPending && !isIncoming && !isCountering && (
          o.author === 'SELLER'
            ? h('div', { style: { display: 'flex', gap: 4, marginTop: 6 } },
                h('button', { className: 'buy-btn', disabled: busy, onClick: () => doAccept(o.id), 'aria-label': 'Accept seller counter', title: `Accept ${fmt(o.amount)} counter` }, '✓ Accept'),
                h('button', {
                  className: 'btn btn-danger btn-sm',
                  disabled: busy, onClick: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); doCancel(o.id); }, title: 'Walk away from the counter',
                  // Every row's buttons otherwise read the same to a screen reader.
                  'aria-label': `Decline counter on ${o.itemName || ('listing #' + o.listingId)}`
                }, 'Decline')
              )
            : h('div', { style: { display: 'flex', gap: 4, marginTop: 6 } },
                h('button', {
                  className: 'btn btn-ghost btn-sm',
                  style: { color: 'var(--blue-t)' },
                  disabled: busy,
                  onClick: () => {
                    // A raise must stay under the ask; +$1 often isn't.
                    const amt = parseFloat(o.amount) || 0, ask = parseFloat(o.askingPrice);
                    setCounterFor(o.id);
                    setCounterAmt((ask > amt ? Math.min(amt + 1, (amt + ask) / 2) : amt + 1).toFixed(2));
                  },
                  title: 'Raise your offer without waiting for the seller'
                }, '↑ Raise'),
                h('button', {
                  className: 'btn btn-ghost btn-sm',
                  disabled: busy, onClick: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); doCancel(o.id); },
                  'aria-label': `Cancel offer on ${o.itemName || ('listing #' + o.listingId)}`
                }, 'Cancel')
              )
        )
      ),
      isCountering && h('div', { className: 'offer-counter-form' },
        h('input', {
          className: 'price-input',
          type: 'text', step: '0.01', min: '0.01',
          inputMode: 'decimal', enterKeyHint: 'send',
          // Offers are priced in USD; chips and tips below say so too, so a
          // viewer on another display currency doesn't type euros here.
          'aria-label': isIncoming ? 'Counter price in USD' : 'Raise offer to, in USD',
          placeholder: isIncoming ? 'Counter (USD)' : 'Raise to (USD)',
          value: counterAmt,
          onChange: e => setCounterAmt(e.target.value),
          // Same keys as the /offers page: Enter presses the form's send
          // button (ignored while it is disabled), Esc closes the form.
          onKeyDown: (e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.currentTarget.parentElement?.querySelector('.buy-btn')?.click();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              setCounterFor(null);
            }
          },
          autoFocus: true
        }),
        // Quick-price chips (batch 372) — one-click common counter
        // amounts so the seller doesn't have to type. Halfway between
        // offer and ask is the typical middle-ground counter; +10% is
        // the "meet me slightly above" nudge; asking is the "decline
        // politely" signal.
        isIncoming && (() => {
          const usd = fmtUsd;
          const offer = parseFloat(o.amount) || 0;
          const ask = parseFloat(o.askingPrice) || 0;
          if (offer <= 0 || ask <= 0 || ask <= offer) return null;
          const midway = +(((offer + ask) / 2).toFixed(2));
          const plus10 = +((offer * 1.10).toFixed(2));
          const justUnderAsk = +(ask * 0.95).toFixed(2);
          // Only amounts the form will accept: above the offer, at most the ask.
          const chips = [
            { label: `${usd(midway)} (midway)`,  v: midway },
            { label: `+10% (${usd(plus10)})`,    v: plus10 },
            { label: `${usd(justUnderAsk)} (−5% off ask)`, v: justUnderAsk }
          ].filter(c => c.v > offer && c.v <= ask);
          if (!chips.length) return null;
          return h('div', { className: 'offer-counter-chips' },
            chips.map(c => h('button', {
              key: c.label,
              type: 'button',
              className: 'price-suggest-chip',
              onClick: () => setCounterAmt(String(c.v)),
              title: 'Use this counter price'
            }, c.label))
          );
        })(),
        // Submit label changes by side: seller sends a counter, buyer
        // raises their own offer. Backend routes diverge but the inline
        // form shape is identical — reuse the same state + input.
        // Inline validation — both sides want amount strictly between
        // the buyer's offer and the seller's ask. Disabling here saves
        // a server round-trip + toast on the obvious "≥ ask" mistake.
        (() => {
          const usd = fmtUsd;
          const amt = parseMoneyInput(counterAmt);
          const offer = parseFloat(o.amount) || 0;
          const ask = parseFloat(o.askingPrice) || 0;
          const amtErr = moneyInputError(counterAmt);
          const empty = !counterAmt || !Number.isFinite(amt) || amt <= 0;
          const tooLow  = !empty && ask > 0 && amt <= offer;
          // The server takes a seller counter equal to the ask, but a buyer
          // raise must stay below it (at the ask they just buy).
          const tooHigh = !empty && ask > 0 && (isIncoming ? amt > ask : amt >= ask);
          const bad = empty || tooLow || tooHigh;
          const tip = amtErr  ? amtErr
                    : empty   ? 'Enter an amount above the offer and below the ask'
                    : tooLow  ? `Must be above the current ${isIncoming ? 'offer' : 'offer'} of ${usd(offer)}`
                    : tooHigh ? (isIncoming ? `Can't be above the asking price of ${usd(ask)}` : `Must be below the asking price of ${usd(ask)}`)
                              : undefined;
          return isIncoming
            ? h('button', { className: 'buy-btn', style: { whiteSpace: 'nowrap', width: 'auto' }, disabled: busy || bad, onClick: () => doCounter(o.id), title: tip }, 'Send counter')
            : h('button', { className: 'buy-btn', style: { whiteSpace: 'nowrap', width: 'auto' }, disabled: busy || bad, onClick: () => doRaise(o.id),   title: tip }, 'Raise offer');
        })(),
        h('button', { className: 'btn btn-ghost btn-sm', onClick: () => setCounterFor(null), 'aria-label': 'Cancel counter' }, '✕')
      )
    );
  };

  const rawList = tab === 'incoming' ? data.incoming : data.outgoing;
  const outgoingPending = data.outgoing.filter(o => o.status === 'PENDING').length;
  // Batch 645 — apply the chosen sort client-side. PENDING rows bubble
  // to the top regardless of sort so actionable items always lead
  // (accept/reject on a 30-day-old REJECTED row is wasted energy).
  // Reputation is an Incoming-only option, so on Outgoing the list sorts
  // the way the dropdown reads there: newest first.
  const effSort = sortBy === 'reputation' && tab !== 'incoming' ? 'newest' : sortBy;
  const sortFn = (() => {
    if (effSort === 'oldest')   return (a, b) => (a.createdAt || 0) - (b.createdAt || 0);
    if (effSort === 'amount')   return (a, b) => (parseFloat(b.amount) || 0) - (parseFloat(a.amount) || 0);
    if (effSort === 'closest')  return (a, b) => {
      const aPct = parseFloat(a.askingPrice) > 0 ? parseFloat(a.amount) / parseFloat(a.askingPrice) : 0;
      const bPct = parseFloat(b.askingPrice) > 0 ? parseFloat(b.amount) / parseFloat(b.askingPrice) : 0;
      return bPct - aPct; // closest to ask (ratio ≈ 1.0) first
    };
    // Batch 859 — reputation sort. Highest buyer-trade-count first on
    // incoming (seller picks the most-proven offers); falls through to
    // amount desc as tiebreaker. Only meaningful on incoming where
    // buyerCompletedTrades is populated (batch 847) — outgoing rows
    // don't carry that field, so sort-by-rep on outgoing falls back to
    // amount.
    if (effSort === 'reputation') return (a, b) => {
      const aRep = Number(a.buyerCompletedTrades) || 0;
      const bRep = Number(b.buyerCompletedTrades) || 0;
      if (bRep !== aRep) return bRep - aRep;
      return (parseFloat(b.amount) || 0) - (parseFloat(a.amount) || 0);
    };
    return (a, b) => (b.createdAt || 0) - (a.createdAt || 0); // newest
  })();
  // The From / To picker filters the rows on screen as well as the CSV, the
  // way the same picker does on the Trades tab.
  const offersDateOn = offersDateFrom != null || offersDateTo != null;
  const datedList = rawList.filter(o =>
    (offersDateFrom == null || (o.createdAt || 0) >= offersDateFrom) &&
    (offersDateTo   == null || (o.createdAt || 0) <= offersDateTo));
  const list = [...datedList].sort((a, b) => {
    // PENDING floats to the top
    const aPending = a.status === 'PENDING' ? 0 : 1;
    const bPending = b.status === 'PENDING' ? 0 : 1;
    if (aPending !== bPending) return aPending - bPending;
    return sortFn(a, b);
  });

  const cancelAllOutgoing = async () => {
    if (busyRef.current) return;
    // The outgoing list mixes the buyer's own offers with seller counters
    // awaiting the buyer's reply — "cancel all" walks away from those
    // counters too, so the confirm must say so.
    const sellerCounters = data.outgoing.filter(o => o.status === 'PENDING' && o.author === 'SELLER').length;
    if (!await askConfirm({
      title: `Cancel all ${outgoingPending} pending outgoing offers?`,
      body: sellerCounters > 0
        ? `This also declines ${sellerCounters} seller counter${sellerCounters === 1 ? '' : 's'} awaiting your reply. Sellers are notified.`
        : 'Sellers are notified.',
      confirmLabel: 'Cancel all offers', cancelLabel: 'Keep offers', danger: true
    })) return;
    if (busyRef.current) return;
    // Latch before the await: busy lags a re-render.
    busyRef.current = true;
    setBusy(true);
    try {
      const { cancelAllOutgoingOffers } = await import('./api.js');
      const res = await cancelAllOutgoingOffers();
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Could not cancel offers', 'err'); return; }
      const n = (res && res.cancelled) || 0;
      toast(n === 0 ? 'No pending offers to cancel.' : `Cancelled ${n} offer${n === 1 ? '' : 's'}.`, 'ok');
      tabFocusAfterLoadRef.current = true;
      load();
    } finally { busyRef.current = false; setBusy(false); }
  };

  return h('div', null,
    // Batch 937 — tablist semantics (see batch 936 for profile tabs).
    h('div', { className: 'offer-tabs', role: 'tablist', 'aria-label': 'Offer direction' },
      (() => {
        const OFFER_TABS = ['incoming', 'outgoing'];
        const onKey = (e) => {
          if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
          e.preventDefault();
          const idx = OFFER_TABS.indexOf(tab);
          let n = idx;
          if (e.key === 'ArrowRight') n = (idx + 1) % OFFER_TABS.length;
          else if (e.key === 'ArrowLeft') n = (idx - 1 + OFFER_TABS.length) % OFFER_TABS.length;
          else if (e.key === 'Home') n = 0;
          else if (e.key === 'End') n = OFFER_TABS.length - 1;
          setTab(OFFER_TABS[n]);
          e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
        };
        return [
          h('button', {
            key: 'incoming',
            id: 'profile-offers-tab-incoming',
            className: `offer-tab ${tab === 'incoming' ? 'active' : ''}`,
            role: 'tab',
            'aria-selected': tab === 'incoming',
            'aria-controls': 'profile-offers-panel-incoming',
            tabIndex: tab === 'incoming' ? 0 : -1,
            onClick: () => setTab('incoming'),
            onKeyDown: onKey
          }, 'Incoming', h('span', { className: 'filter-count', style: { marginLeft: 6 } }, data.incoming.filter(o => o.status === 'PENDING' && o.author !== 'SELLER').length)),
          h('button', {
            key: 'outgoing',
            id: 'profile-offers-tab-outgoing',
            className: `offer-tab ${tab === 'outgoing' ? 'active' : ''}`,
            role: 'tab',
            'aria-selected': tab === 'outgoing',
            'aria-controls': 'profile-offers-panel-outgoing',
            tabIndex: tab === 'outgoing' ? 0 : -1,
            onClick: () => setTab('outgoing'),
            onKeyDown: onKey
          }, 'Outgoing', h('span', { className: 'filter-count', style: { marginLeft: 6 } }, outgoingPending))
        ];
      })()
    ),
    h('div', { className: 'offer-toolbar', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 8, marginBottom: 12 } },
      // Batch 645 — sort dropdown. Only rendered when there's enough
      // volume for the sort to matter (>1 row) so a user with a single
      // offer doesn't see noise.
      rawList.length > 1 && h('select', {
        className: 'sort-select',
        style: { padding: '4px 8px' },
        value: effSort,
        onChange: e => setSort(e.target.value),
        'aria-label': 'Sort offers',
        title: 'Sort the offers. Open offers always come first.'
      },
        h('option', { value: 'newest'  }, 'Newest'),
        h('option', { value: 'oldest'  }, 'Oldest'),
        h('option', { value: 'amount'  }, 'Highest amount'),
        h('option', { value: 'closest' }, 'Closest to ask'),
        // Reputation sort (batch 859) only useful on the incoming tab
        // where buyerCompletedTrades is populated per-row.
        tab === 'incoming' && h('option', { value: 'reputation' }, 'Buyer reputation')
      ),
      tab === 'outgoing' && outgoingPending > 1 && h('button', {
        className: 'btn btn-danger btn-sm',
        disabled: busy,
        onClick: cancelAllOutgoing,
        title: `Cancel all ${outgoingPending} pending outgoing offers in one click`
      }, '✕ Cancel all pending'),
      // Date-range filter: filters the rows below and passes through to
      // the CSV `from` / `to` params, so a quarterly export matches what
      // is on screen.
      (data.incoming.length + data.outgoing.length) > 0 && h(DateRangeFilter, {
        from: offersDateFrom,
        to:   offersDateTo,
        onChange: ({ from, to }) => { setOffersDateFrom(from); setOffersDateTo(to); }
      }),
      // Batch 694 — CSV export. Only shown when there's actual history
      // worth exporting (otherwise the chip is noise on a fresh account).
      // Honours the active tab via `?role=` so a user on the Outgoing
      // tab who clicks ⇣ CSV gets just their outgoing offers, not the
      // merged incoming+outgoing set. Same UX-parity logic as the
      // wallet/buy-orders CSV filters.
      (data.incoming.length + data.outgoing.length) > 0 && (() => {
        const base = '/api/profile/offers.csv';
        const role = tab === 'incoming' ? 'SELLER' : tab === 'outgoing' ? 'BUYER' : null;
        const withRole = role ? `${base}?role=${role}` : base;
        return h('a', {
          className: 'btn btn-ghost btn-sm',
          href: appendDateRange(withRole, offersDateFrom, offersDateTo),
          title: role
            ? `Download ${tab} offer history as CSV — honours the date filter when set.`
            : 'Download incoming + outgoing offer history as CSV — honours the date filter when set.'
        }, csvLabel());
      })()
    ),
    // Batch 936 — tabpanel wrapper so each tab button has a matching
    // role="tabpanel" target (capital summary + offer list per direction).
    h('div', {
      role: 'tabpanel',
      id: tab === 'outgoing' ? 'profile-offers-panel-outgoing' : 'profile-offers-panel-incoming',
      'aria-labelledby': tab === 'outgoing' ? 'profile-offers-tab-outgoing' : 'profile-offers-tab-incoming'
    },
    // Batch 855 — pending-offer capital summary, parallel to Buy Orders
    // + Active Bids exposure strips. Offers don't pre-lock funds
    // (PurchaseService.buy fires on accept, not on creation), so
    // "outgoing pending" is a potential outlay — what the wallet owes
    // IF every seller accepts. Conversely "incoming pending" is
    // potential revenue for the seller.
    (() => {
      const isIncoming = tab === 'incoming';
      const pending = (isIncoming ? data.incoming : data.outgoing).filter(o => o.status === 'PENDING' && !(isIncoming && o.author === 'SELLER'));
      if (pending.length === 0) return null;
      // Incoming: accepting one offer cancels the rest on that listing, so
      // only the best offer per listing can ever be collected.
      let counted = pending;
      if (isIncoming) {
        const best = new Map();
        pending.forEach(o => {
          const k = o.listingId != null ? o.listingId : 'offer-' + o.id;
          const cur = best.get(k);
          if (!cur || (parseFloat(o.amount) || 0) > (parseFloat(cur.amount) || 0)) best.set(k, o);
        });
        counted = Array.from(best.values());
      }
      const sum = counted.reduce((acc, o) => acc + (parseFloat(o.amount) || 0), 0);
      return h('div', {
        role: 'region',
        'aria-label': isIncoming ? 'Incoming offers revenue summary' : 'Outgoing offers capital summary',
        className: 'acct-note', style: { display: 'flex', gap: 12, alignItems: 'center' }
      },
        isIncoming
          ? h('span', {
              title: 'The best pending offer on each of your listings, added up. Accepting one offer cancels the others on that listing, so this is the most you could collect (before 2% platform fee) right now.'
            },
              h('strong', { style: { color: 'var(--ink)' } }, fmt(sum)),
              ' in pending offers across ', counted.length, ' listing',
              counted.length === 1 ? '' : 's'
            )
          : h('span', {
              title: 'Sum of your pending outgoing offers. Offers don\'t pre-lock wallet funds — the balance is debited only on seller accept, so this is the potential outlay if every seller accepts.'
            },
              h('strong', { style: { color: 'var(--ink)' } }, fmt(sum)),
              ' potential outlay across ', pending.length, ' pending offer',
              pending.length === 1 ? '' : 's'
            )
      );
    })(),
    tab === 'outgoing' && counterPausedNote(wallet, data.outgoing),
    list.length === 0 && offersDateOn && rawList.length > 0
      ? h('div', { className: 'empty-inline acct-empty' },
          h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
          h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
            'No offers in these dates'),
          h('div', { className: 'empty-state-sub' },
            'Clear the date filter to see every offer.'))
    : list.length === 0
      ? h('div', { className: 'empty-inline acct-empty' },
          h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
          h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
            tab === 'incoming' ? 'No incoming offers yet' : 'No offers out'),
          h('div', { className: 'empty-state-sub' },
            tab === 'incoming'
              ? 'Any time a buyer bargains on your listings, the offer shows up here with accept / counter / reject controls.'
              : 'Use "Make Offer" from any item detail to bargain with a seller. The seller has 7 days to respond before the offer auto-expires.'),
          h('div', { style: { display: 'flex', gap: 10, justifyContent: 'flex-start', flexWrap: 'wrap' } },
            tab === 'incoming'
              ? h('a', { className: 'btn btn-accent', href: '/me/stall' }, 'Open My Stall →')
              : h('a', { className: 'btn btn-accent', href: '/market' }, 'Browse marketplace →')
          ))
      : h('div', { className: 'offer-list' }, list.map(o => row(o, tab === 'incoming')))
    )
  );
}

// ── Profile "Reviews received" — surfaces the same rows buyers see on
// the public stall page, but inside the seller's private profile + with
// a star-rating filter and an inline reply editor per row. Re-uses the
// `replyToReview` API from the stall view so the reply state is
// single-sourced.
function ProfileReviewsTab({ me }) {
  // mode: 'received' (default — reviews about me) | 'given' (reviews I wrote)
  //       | 'pending' (trades I haven't reviewed yet — batch 337)
  // ?view= keeps the filter across a reload (Profile tabs live in the path).
  const [mode, setModeState]  = useState(() => {
    try { const v = new URLSearchParams(window.location.search).get('view'); return v === 'given' || v === 'pending' ? v : 'received'; }
    catch { return 'received'; }
  });
  const setMode = (m) => { setModeState(m); setViewParam(m === 'received' ? null : m); };
  const [received, setReceived] = useState(null);
  const [given, setGiven]     = useState(null);
  // Distinguish "you have no reviews" from "the fetch failed" — a 500/offline used
  // to render "No reviews yet", misrepresenting the user's reputation as empty.
  const [reviewsErr, setReviewsErr] = useState(false);
  const [givenErr, setGivenErr] = useState(false);
  const [pending, setPending] = useState(null);
  const [summary, setSummary] = useState(null);
  // ?stars= keeps the star filter across a stall link and Back, like ?view=.
  const [starFilter, setStarFilterState] = useState(() => {
    try { const n = Number(new URLSearchParams(window.location.search).get('stars')); return n >= 1 && n <= 5 ? n : 0; }
    catch { return 0; }
  });
  const setStarFilter = (n) => { setStarFilterState(n); setViewParam(n ? String(n) : null, 'stars'); };
  const [editId, setEditId]   = useState(null);
  const [draft, setDraft]     = useState('');
  const [busy, setBusy]       = useState(false);
  // The review being deleted, so only its button reads "Deleting…".
  const [deletingId, setDeletingId] = useState(null);
  const replyBusyRef = useRef(false);
  // The review whose reply is being posted (null for a removal).
  const replyPostingRef = useRef(null);
  const editPostingRef = useRef(null);
  // Batch 750 — Given-tab inline edit state. Separate from the
  // Received-tab reply-edit fields so a user mid-edit on one side
  // doesn't lose their draft when switching tabs.
  const [editGivenId, setEditGivenId] = useState(null);
  const [editGivenStars, setEditGivenStars] = useState(5);
  const [editGivenComment, setEditGivenComment] = useState('');
  const [editGivenBusy, setEditGivenBusy] = useState(false);
  // Sync re-entrancy latch — the old `if (editGivenBusy) return` read async state,
  // so a same-tick double-click slipped through and PATCHed the review twice.
  const editGivenBusyRef = useRef(editGivenBusy); editGivenBusyRef.current = editGivenBusy;
  // The review each box is open on now: a save that answers after another
  // row's box was opened must not close that box and throw its text away.
  const editIdRef = useRef(editId); editIdRef.current = editId;
  const editGivenIdRef = useRef(editGivenId); editGivenIdRef.current = editGivenId;
  // A reply, edit or delete each re-reads its list; only the newest read of
  // a list may land, or a slow one from an earlier save put back a review
  // deleted (or a reply posted) after it.
  const readSeqRef = useRef({ received: 0, given: 0, pending: 0 });
  const receivedRef = useRef(received); receivedRef.current = received;
  const loadReceived = useCallback(async () => {
    if (!me) return;
    const seq = ++readSeqRef.current.received;
    setReviewsErr(false);
    try {
      // Raw fetch (not fetchReviewsForUser, which swallows non-2xx into []) so a
      // genuine server error surfaces the Retry card instead of a false "No reviews
      // yet". fetchReviewSummary already degrades gracefully, so it can't mask the err.
      const [rRes, sum] = await Promise.all([
        // no-store: this reloads right after a reply, inside the 60s cache window.
        fetch(`/api/reviews/user/${me.id}`, { credentials: 'same-origin', cache: 'no-store' }),
        fetchReviewSummary(me.id)
      ]);
      if (!rRes.ok && rRes.status !== 404) throw new Error('HTTP ' + rRes.status);
      const list = rRes.ok ? await rRes.json() : [];
      if (seq !== readSeqRef.current.received) return;
      setReceived(Array.isArray(list) ? list : []);
      if (sum) setSummary(sum);   // a failed read is not "0 reviews"
    } catch (_) {
      // A failed re-read (after a reply) keeps the list already shown; it
      // used to swap the reviews for "Couldn't load your reviews".
      if (seq === readSeqRef.current.received && !Array.isArray(receivedRef.current)) setReviewsErr(true);
    }
  }, [me?.id]);
  const loadGiven = useCallback(async () => {
    if (!me) return;
    const seq = ++readSeqRef.current.given;
    setGivenErr(false);
    // Raw fetch, as in loadReceived: a failed load must not read as
    // "No reviews given yet".
    try {
      const res = await fetch('/api/reviews/mine', { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const list = await res.json();
      if (seq !== readSeqRef.current.given) return;
      setGiven(Array.isArray(list) ? list : []);
    } catch (_) {
      if (seq === readSeqRef.current.given) setGivenErr(true);
    }
  }, [me?.id]);
  const loadPending = useCallback(async () => {
    if (!me) return;
    const seq = ++readSeqRef.current.pending;
    const data = await fetchPendingReviews();
    if (seq !== readSeqRef.current.pending) return;
    // false = the check failed (an alert with Retry), not "no pending reviews".
    // A failed re-check keeps the list already shown (the Pending view reads it).
    setPending(prev => Array.isArray(data?.items) ? data.items : (Array.isArray(prev) ? prev : false));
  }, [me?.id]);
  useEffect(() => { loadReceived(); }, [loadReceived]);
  const dropReplyUnsent = () => dropUnsent('sb_review_reply_unsent');
  const closeReplyEditor = () => { dropReplyUnsent(); setEditId(null); setDraft(''); };
  // Reopen a reply that an expired session kept, once its review is listed.
  const replyKeptRef = useRef(false);
  useEffect(() => {
    if (replyKeptRef.current || !Array.isArray(received)) return;
    replyKeptRef.current = true;
    const kept = keptUnsent('sb_review_reply_unsent', v =>
      received.some(x => x.id === v.reviewId && (x.sellerReply || '') !== asStored(v.text, 300)));
    if (kept) { setDraft(kept.text || ''); setEditId(kept.reviewId); }
  }, [received]);
  const editKeptRef = useRef(false);
  useEffect(() => {
    if (editKeptRef.current || !Array.isArray(given)) return;
    editKeptRef.current = true;
    const kept = keptUnsent('sb_review_edit_unsent', v => given.some(x => x.id === v.reviewId
      && !(x.rating === v.stars && (x.comment || '') === asStored(v.text, 500))));
    if (kept) { setEditGivenId(kept.reviewId); setEditGivenStars(kept.stars || 5); setEditGivenComment(kept.text || ''); }
  }, [given]);
  // Pending is the one query we want the badge from, so load it on mount
  // regardless of active tab. Small payload (cap 50), one round-trip.
  useEffect(() => { loadPending(); }, [loadPending]);
  useEffect(() => { if (mode === 'given' && given === null) loadGiven(); }, [mode, given, loadGiven]);
  // Closing a reply or review editor (Escape, Cancel, a save) unmounts the
  // focused box and dropped focus to <body>; hand it back to the row's button.
  const prevEditorRef = useRef({ reply: null, given: null });
  useEffect(() => {
    const prev = prevEditorRef.current;
    prevEditorRef.current = { reply: editId, given: editGivenId };
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae.isConnected) return;
    if (prev.reply != null && editId == null) document.querySelector(`[data-reply-review="${prev.reply}"]`)?.focus();
    else if (prev.given != null && editGivenId == null) document.querySelector(`[data-edit-given="${prev.given}"]`)?.focus();
  }, [editId, editGivenId]);

  if (!me) return h(InfoModal, { title: 'Reviews' },
    h(SignInNeededEmptyState, { what: 'your reviews' }));
  // The Received / Given / Pending tabs control this panel (the tabs had no
  // tabpanel, so nothing said which list belonged to the selected tab).
  const panel = (...kids) => h('div', { role: 'tabpanel', id: 'profile-reviews-panel', 'aria-labelledby': 'profile-reviews-tab-' + mode }, ...kids);

  // Pending is its own rendering path (no star filter, no edit/delete, each
  // row deep-links to the seller's stall for the review form). Handle it
  // before the shared filter/rows logic to keep the rest untouched.
  if (mode === 'pending') {
    // Same WAI-ARIA tabs pattern as the main branch below, so Pending
    // keeps its tab role and selected state.
    const P_TABS = ['received', 'given', 'pending'];
    const pTab = (id) => ({
      role: 'tab',
      id: 'profile-reviews-tab-' + id,
      'aria-controls': 'profile-reviews-panel',
      'aria-selected': mode === id,
      tabIndex: mode === id ? 0 : -1,
      onKeyDown: (e) => {
        if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
        e.preventDefault();
        const idx = P_TABS.indexOf(mode);
        const n = e.key === 'Home' ? 0 : e.key === 'End' ? P_TABS.length - 1
          : e.key === 'ArrowRight' ? (idx + 1) % P_TABS.length : (idx - 1 + P_TABS.length) % P_TABS.length;
        setMode(P_TABS[n]);
        e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
      }
    });
    // The tab strip sits in a Fragment, as in the main branch's tabList, so
    // React keeps the same tab buttons when the view switches and the
    // focused tab isn't remounted (focus fell to the page on Pending).
    return h('div', null,
      h(React.Fragment, null, h('div', { style: { display: 'flex', gap: 6, marginBottom: 14, flexWrap: 'wrap' }, role: 'tablist', 'aria-label': 'Reviews filter' },
        h('button', {
          className: `offer-tab ${mode === 'received' ? 'active' : ''}`,
          onClick: () => setMode('received'),
          ...pTab('received')
        }, 'Received', received && received.length > 0 && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, received.length)),
        h('button', {
          className: `offer-tab ${mode === 'given' ? 'active' : ''}`,
          onClick: () => setMode('given'),
          ...pTab('given')
        }, 'Given', given && given.length > 0 && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, given.length)),
        h('button', {
          className: `offer-tab active`,
          onClick: () => setMode('pending'),
          title: 'Trades you settled but never reviewed',
          ...pTab('pending')
        }, 'Pending', pending && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, pending.length))
      )),
      // A failed check (?view=pending on reload) has no list to map. The
      // tabs stay up while it loads (a bare spinner dropped them and focus).
      panel(pending === null
        ? h('div', { className: 'spinner' })
        : pending === false
        ? h(LoadFailed, { title: "Couldn't check for trades waiting on a review",
            text: 'Your trades are safe. Check your connection and try again.',
            onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); setPending(null); loadPending(); } })
        : pending.length === 0
        ? h('div', { className: 'empty-inline acct-empty' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
            h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)' } },
              "You're all caught up — no trades waiting on a review."))
        : h('div', { className: 'profile-reviews-list' },
            pending.map(t => h('div', {
              key: t.tradeId,
              className: 'stall-review',
              style: { display: 'flex', alignItems: 'center', gap: 14, justifyContent: 'space-between', flexWrap: 'wrap' }
            },
              h('div', { style: { flex: 1, minWidth: 0 } },
                h('div', { style: { fontSize: 13, color: 'var(--text-muted)', marginBottom: 4 } },
                  'Trade #' + t.tradeId + ' · ' + new Date(t.settledAt).toLocaleDateString()),
                h('div', { style: { fontSize: 14, color: 'var(--text-primary)', fontWeight: 600 } },
                  t.itemName || 'Item'),
                h('div', { style: { fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 } },
                  'Sold by ',
                  h('a', {
                    href: '/stall/' + t.sellerUserId,
                    className: 'acct-rowlink'
                  }, t.sellerName || ('user #' + t.sellerUserId)),
                  t.price ? (' · ' + fmt(t.price)) : '')
              ),
              h('a', {
                className: 'buy-btn btn-sm',
                // Deep-link ?leaveReview=<tradeId> so the stall page
                // auto-focuses the review form on THIS trade instead of
                // making the user scan the CTA list (batch 341).
                href: '/stall/' + t.sellerUserId + '?leaveReview=' + t.tradeId,
                style: { whiteSpace: 'nowrap' }
              }, 'Leave review', h('span', { 'aria-hidden': 'true' }, ' →'))
            ))
          ))
    );
  }

  const rows = mode === 'received' ? received : given;
  // Failure cards render under the tab strip (built below): returning them
  // alone removed the tabs, so a failed Given load left no way back.
  const loadErrCard = (mode === 'received' && reviewsErr) ? h(LoadFailed, { title: "Couldn't load your reviews",
    text: "Your reputation is safe. Check your connection and try again.",
    onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); loadReceived(); if (pending === false) { setPending(null); loadPending(); } } })
    : (mode === 'given' && givenErr) ? h(LoadFailed, { title: "Couldn't load the reviews you've written",
        text: "Nothing was lost. Check your connection and try again.",
        onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); loadGiven(); if (pending === false) { setPending(null); loadPending(); } } }) : null;
  // Built before the loading return so the tabs stay put (and keep focus)
  // while a lazily loaded tab fetches.
  const tabList = (() => {
    const TABS = pending && pending.length > 0 ? ['received', 'given', 'pending'] : ['received', 'given'];
    const onKey = (e) => {
      if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
      e.preventDefault();
      const idx = TABS.indexOf(mode);
      let n = idx;
      if (e.key === 'ArrowRight') n = (idx + 1) % TABS.length;
      else if (e.key === 'ArrowLeft') n = (idx - 1 + TABS.length) % TABS.length;
      else if (e.key === 'Home') n = 0;
      else if (e.key === 'End') n = TABS.length - 1;
      setMode(TABS[n]);
      // Focus follows the selection; the old tab drops to tabIndex -1.
      e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
    };
    const sharedProps = (id) => ({
      role: 'tab',
      id: 'profile-reviews-tab-' + id,
      'aria-controls': 'profile-reviews-panel',
      'aria-selected': mode === id,
      tabIndex: mode === id ? 0 : -1,
      onKeyDown: onKey
    });
    return h(React.Fragment, null, h('div', { style: { display: 'flex', gap: 6, marginBottom: 14, flexWrap: 'wrap' }, role: 'tablist', 'aria-label': 'Reviews filter' },
      h('button', Object.assign({
        className: `offer-tab ${mode === 'received' ? 'active' : ''}`,
        onClick: () => setMode('received')
      }, sharedProps('received')), 'Received', received && received.length > 0 && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, received.length)),
      h('button', Object.assign({
        className: `offer-tab ${mode === 'given' ? 'active' : ''}`,
        onClick: () => setMode('given')
      }, sharedProps('given')), 'Given', given && given.length > 0 && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, given.length)),
      pending && pending.length > 0 && h('button', Object.assign({
        className: `offer-tab ${mode === 'pending' ? 'active' : ''}`,
        onClick: () => setMode('pending'),
        title: 'Trades you settled but never reviewed',
        style: { position: 'relative' }
      }, sharedProps('pending')), 'Pending ', h('span', {
        className: 'filter-count',
        style: { marginLeft: 6, background: 'var(--bg-2)', color: 'var(--ink)', fontWeight: 650 }
      }, pending.length))
    ),
    // With the list itself failed too, its card says so and its Retry asks for both.
    pending === false && !loadErrCard && h(LoadFailedNote, { text: "Couldn't check for trades waiting on a review.",
      onRetry: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); setPending(null); loadPending(); } }));
  })();
  if (loadErrCard) return h('div', null, tabList, panel(loadErrCard));
  if (rows === null) return h('div', null, tabList, panel(h('div', { className: 'spinner' })));

  const filtered = starFilter > 0 ? rows.filter(r => r.rating === starFilter) : rows;
  const submit = async (reviewId, clear = false) => {
    if (replyBusyRef.current) return;
    replyBusyRef.current = true;
    replyPostingRef.current = clear ? null : reviewId;
    setBusy(true);
    // Pre-fix: silent on success — seller replies to a review, hits
    // submit, the reply appears in-place but no toast confirms. Pair
    // with a matching error toast (already present) so the OK path
    // isn't the inconsistent outlier on this modal.
    const r = (received || []).find(x => x.id === reviewId);
    let res;
    // Free once the server answers: a reply sent while this one re-reads
    // the list was ignored under a "Saving…" it wasn't part of.
    // Kept for the tab, as on the stall: the box opens with it again.
    try { res = clear ? await replyToReview(reviewId, '')
      : await sendKept('sb_review_reply_unsent', { reviewId, text: draft }, () => replyToReview(reviewId, (draft || '').trim())); }
    finally { replyBusyRef.current = false; setBusy(false); }
    if (res && (res.error || res.code)) { toast(res.message || res.error || 'Reply failed', 'err'); return; }
    // The row shows what the server saved, even if the re-read below fails.
    setReceived(list => Array.isArray(list) ? list.map(x => x.id === reviewId
      ? { ...x, sellerReply: res && res.id === reviewId ? res.sellerReply : (clear ? null : (draft || '').trim()) } : x) : list);
    // Remove reply goes away with the reply; keep focus on the row's Reply.
    if (clear) document.querySelector(`[data-reply-review="${reviewId}"]`)?.focus();
    // Remove reply on one review closed a reply being written on another
    // and threw its text away; only a posted reply closes its own box.
    else if (editIdRef.current === reviewId) { setEditId(null); setDraft(''); dropReplyUnsent(); }
    await loadReceived();
    const who = shownName(r?.fromDisplayName, '') ? `@${r.fromDisplayName}` : 'reviewer';
    toast(clear
      ? `Reply removed from ${who}'s review.`
      : `Reply posted to ${who}'s review.`,
      'ok');
  };
  const deleteMine = async (reviewId) => {
    if (bulkInFlight.has('review-delete:' + reviewId)) return;
    if (!await askConfirm({ title: 'Delete this review?', body: 'This cannot be undone.', confirmLabel: 'Delete review', cancelLabel: 'Keep review', danger: true })) return;
    if (bulkInFlight.has('review-delete:' + reviewId)) return;
    bulkInFlight.add('review-delete:' + reviewId);
    // Batch 910 — find the review before the API call so the toast can
    // name the counterparty even after the row has been removed from
    // the `given` list.
    const r = (given || []).find(x => x.id === reviewId);
    setBusy(true);
    setDeletingId(reviewId);
    try {
      let res;
      // The other rows' Edit and Delete work again once this one answers.
      try { res = await deleteReview(reviewId); } finally { setBusy(false); }
      if (res && (res.error || res.code)) { toast(res.message || res.error || 'Delete failed', 'err'); return; }
      // The row goes away with the review; move on to what follows it.
      focusPastOnUnmount(document.querySelector(`[data-edit-given="${reviewId}"]`)?.closest('.stall-review'));
      // The deleted review's trade is reviewable again, so Pending (and its
      // count chip) has to refresh too, not just the Given list.
      await Promise.all([loadGiven(), loadPending()]);
      const who = r?.toUserName || r?.sellerName || null;
      toast(who ? `Review for @${who} deleted.` : 'Review deleted.', 'ok');
    } finally { bulkInFlight.delete('review-delete:' + reviewId); setDeletingId(d => (d === reviewId ? null : d)); }
  };
  // Batch 750 — inline edit for a review the signed-in user authored.
  // Reuses /api/reviews POST (leaveReview) which the service-layer has
  // always treated as upsert-by-(fromUserId, tradeId). Saves stamp
  // editedAt server-side (V52) so the public stall surfaces a "· edited"
  // marker future buyers can see.
  const startEditGiven = (r) => {
    setEditGivenId(r.id);
    setEditGivenStars(r.rating || 5);
    setEditGivenComment(r.comment || '');
  };
  const cancelEditGiven = () => {
    dropUnsent('sb_review_edit_unsent');
    setEditGivenId(null);
    setEditGivenStars(5);
    setEditGivenComment('');
  };
  const saveEditGiven = async (r) => {
    if (editGivenBusyRef.current) return;
    const stars = parseInt(editGivenStars, 10);
    if (!Number.isFinite(stars) || stars < 1 || stars > 5) {
      toast('Pick a rating between 1 and 5', 'err');
      return;
    }
    editGivenBusyRef.current = true;
    editPostingRef.current = r.id;
    setEditGivenBusy(true);
    let res;
    // Free once the server answers, so another review's Save pressed while
    // this one re-reads the list is not swallowed.
    try {
      const { leaveReview } = await import('./api.js');
      res = await sendKept('sb_review_edit_unsent', { reviewId: r.id, stars, text: editGivenComment },
        () => leaveReview(r.tradeId, stars, (editGivenComment || '').trim()));
    } finally { editGivenBusyRef.current = false; setEditGivenBusy(false); }
    if (res && (res.error || res.code)) {
      toast(res.message || res.error || 'Save failed', 'err');
      return;
    }
    if (editGivenIdRef.current === r.id) cancelEditGiven();
    await loadGiven();
    // Batch 910 — name the counterparty + render star glyphs in the
    // toast so the user sees which review they just edited. Matches
    // the review-post toast style (batch 890).
    const starGlyphs = '★'.repeat(stars) + '☆'.repeat(5 - stars);
    const who = r.toUserName || r.sellerName || null;
    toast(who
      ? `${starGlyphs} review for @${who} updated.`
      : `${starGlyphs} review updated.`,
      'ok');
  };

  const avgLabel = summary && summary.count > 0
    ? `${Number(summary.average || 0).toFixed(1)} ★  ·  ${summary.count} review${summary.count === 1 ? '' : 's'}`
    : 'No reviews yet';

  // Per-star histogram — same shape RatingBreakdown in app.js renders
  // on the stall page. Inlined here to avoid modals.js → app.js imports.
  const buckets = Array.isArray(summary?.histogram) ? summary.histogram : [0,0,0,0,0];
  const maxBucket = Math.max(1, ...buckets);

  return h('div', null,
    // Received / Given / Pending sub-tabs. Given hides the histogram +
    // average — those aggregate over the signed-in user's own inbox, not
    // their feedback-given history. Pending is only offered when the user
    // has trades waiting for a review (batch 337) so users without
    // pending reviews don't see an extra dead tab.
    // WAI-ARIA tabs pattern + Arrow/Home/End keyboard nav, mirroring
    // /wallet, /loadout, /me/stall, /watchlist.
    tabList,
    panel(
    // With no reviews the empty state below already says so; the big
    // average line only earns its place once there is a number to show.
    mode === 'received' && (summary?.count || 0) > 0 && h('div', { className: 'profile-reviews-head' },
      h('div', { className: 'profile-reviews-avg', role: 'img', 'aria-label': `Rated ${Number(summary.average || 0).toFixed(1)} out of 5 from ${summary.count} review${summary.count === 1 ? '' : 's'}` }, avgLabel)
    ),
    mode === 'received' && (summary?.count || 0) >= 3 && h('div', { className: 'rating-breakdown', style: { marginBottom: 14 } },
      buckets.map((n, i) => {
        const stars = 5 - i;
        const pct = Math.round((n / maxBucket) * 100);
        // Each row reads "5 stars: 3 reviews", not "5★ 3".
        return h('div', { key: stars, className: 'rating-breakdown-row' },
          h('span', { className: 'rating-breakdown-stars', 'aria-hidden': 'true' }, stars + '★'),
          h('div', { className: 'rating-breakdown-bar', 'aria-hidden': 'true' },
            h('div', { className: 'rating-breakdown-fill', style: { width: pct + '%' } })
          ),
          h('span', { className: 'rating-breakdown-count', 'aria-hidden': 'true' }, n),
          h('span', { className: 'visually-hidden' }, `${stars} star${stars === 1 ? '' : 's'}: ${n} review${n === 1 ? '' : 's'}`)
        );
      }),
      ratingBarsNote(summary) && h('div', { className: 'dk-hint' }, ratingBarsNote(summary))
    ),
    rows.length > 0 && h('div', { className: 'profile-reviews-filter', role: 'group', 'aria-label': 'Filter by stars' },
      [0, 5, 4, 3, 2, 1].map(n => h('button', {
        key: n,
        className: `wallet-tx-filter-chip ${starFilter === n ? 'active' : ''}`,
        'aria-pressed': starFilter === n,
        'aria-label': n === 0 ? 'Show all reviews' : `Show ${n}-star reviews`,
        onClick: () => setStarFilter(n)
      }, n === 0 ? 'All' : `${n}★`))
    ),
    filtered.length === 0
      ? h('div', { className: 'empty-inline acct-empty' },
          /* Boss QA cycle 11 — replaced generic Material 'inbox' glyph with a
             reviews-themed star-in-quote SVG. Cycle 11 prompt: every empty-
             state should feel custom-illustrated, not just a stock icon. */
          h('div', { className: 'empty-icon empty-icon-lg', 'aria-hidden': true,
            style: { width: 64, height: 64, borderRadius: 'var(--r-md)', margin: '0 0 12px', background: 'color-mix(in oklab, var(--ink) 8%, var(--bg-1))', border: '1px solid color-mix(in oklab, var(--ink) 18%, var(--line))', color: 'color-mix(in oklab, var(--ink) 85%, var(--ink-2))', display: 'grid', placeItems: 'center' } },
            h('svg', { width: 32, height: 32, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round' },
              h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
              h('path', { d: 'M12 7.5l1.3 2.6 2.9.4-2.1 2 .5 2.9L12 14l-2.6 1.4.5-2.9-2.1-2 2.9-.4z', fill: 'currentColor', stroke: 'none' })
            )
          ),
          rows.length === 0 && mode === 'received' && h('div', null,
            h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
              'No reviews yet'),
            h('div', { className: 'empty-state-sub' },
              'After a finished trade, the buyer can rate you from 1 to 5 stars. Your ratings show up here.')
          ),
          rows.length === 0 && mode === 'given' && h('div', null,
            h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
              "No reviews given yet"),
            h('div', { className: 'empty-state-sub' },
              "After a trade settles, you can leave the seller feedback from their stall page. The Pending tab lists trades waiting on a review."),
            // Batch 915 — inline CTA to the pending sub-tab so a user
            // who lands on "Given" by accident doesn't have to hunt
            // for the right place to write reviews.
            pending && pending.length > 0 && h('button', {
              className: 'btn btn-accent',
              onClick: () => setMode('pending')
            }, `Check ${pending.length} pending review${pending.length === 1 ? '' : 's'}`, h('span', { 'aria-hidden': 'true' }, ' →'))
          ),
          rows.length > 0 && h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)' } },
            'No reviews match this filter.'))
      : h('div', { className: 'profile-reviews-list', role: 'list' },
          filtered.map(r => h('div', { key: r.id, className: 'stall-review', role: 'listitem' },
            // Wraps on a phone: a long reviewer name ran under the date.
            h('div', { className: 'stall-review-head', style: { flexWrap: 'wrap' } },
              h('span', { className: 'stall-review-stars', role: 'img', 'aria-label': `${r.rating} out of 5 stars` }, '★'.repeat(r.rating) + '☆'.repeat(5 - r.rating)),
              h('span', { className: 'stall-review-from', style: { minWidth: 0, overflowWrap: 'anywhere' } },
                // Received rows: who wrote it. Given rows: who it's about,
                // linked to their stall.
                mode === 'received'
                  ? shownName(r.fromDisplayName, 'Anonymous')
                  : h('a', {
                      href: '/stall/' + r.toUserId,
                      style: { color: 'inherit', textDecoration: 'none' },
                      title: "View this seller's stall"
                    }, h('span', { 'aria-hidden': 'true' }, '→ '), 'about ' + (r.toUserName || ('seller #' + r.toUserId)))
              ),
              // Verified buyer chip — every review is trade-gated.
              h('span', {
                className: 'acct-tag ok',
                title: 'Tied to a completed trade — not a drive-by rating.'
              }, 'Verified buyer'),
              h('span', { className: 'stall-review-time' },
                new Date(r.createdAt).toLocaleDateString(),
                // Batch 750 — mirror of the public stall "· edited"
                // marker. Lets the author see which of their reviews
                // have been rewritten, not just the future buyers.
                r.editedAt && h('span', {
                  style: { marginLeft: 6, fontSize: 12, fontStyle: 'italic', color: 'var(--text-muted)' },
                  title: 'Last edited ' + new Date(r.editedAt).toLocaleString()
                }, ' · edited')
              )
            ),
            r.itemName && h('div', { className: 'stall-review-item', style: { overflowWrap: 'anywhere' } }, '↳ ' + r.itemName),
            // Batch 750 — inline edit UI for Given reviews. When the
            // row is being edited, replace the star bar + comment with
            // a picker + textarea. Otherwise show them normally.
            mode === 'given' && editGivenId === r.id
              // Escape from the stars, Cancel or Save changes closes the editor too; the box handles its own.
              ? h('div', { style: { marginTop: 6 }, onKeyDown: e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (!editGivenBusy) cancelEditGiven(); } } },
                  h('div', { className: 'stall-review-stars-picker' },
                    [1,2,3,4,5].map(n => h('button', {
                      key: n,
                      type: 'button',
                      className: 'star-btn' + (editGivenStars >= n ? ' on' : ''),
                      onClick: () => setEditGivenStars(n),
                      title: n + '★',
                      'aria-label': `${n} star${n === 1 ? '' : 's'}`,
                      'aria-pressed': editGivenStars === n
                    }, editGivenStars >= n ? '★' : '☆'))
                  ),
                  h('textarea', {
                    value: editGivenComment,
                    // The box closes with the save: text typed meanwhile was lost.
                    readOnly: editGivenBusy && editPostingRef.current === r.id,
                    onChange: e => setEditGivenComment(e.target.value),
                    maxLength: 500,
                    'aria-label': 'Edit your review comment',
                    autoFocus: true,
                    onKeyDown: e => { if (e.key === 'Escape' && !editGivenBusy) { e.preventDefault(); cancelEditGiven(); } },
                    placeholder: 'Share context so future buyers can judge this seller (optional, 500 chars).',
                    style: { width: '100%', marginTop: 8, minHeight: 80 }
                  }),
                  h('div', {
                    style: { fontSize: 12, color: 'var(--text-muted)', textAlign: 'right', marginTop: 2 }
                  }, (editGivenComment || '').length, ' / 500'),
                  h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
                    h('button', {
                      className: 'btn btn-ghost',
                      disabled: editGivenBusy,
                      onClick: cancelEditGiven
                    }, 'Cancel'),
                    h('button', {
                      className: 'btn btn-accent',
                      'aria-disabled': editGivenBusy || undefined,
                      onClick: () => saveEditGiven(r)
                    }, editGivenBusy ? 'Saving…' : 'Save changes')
                  )
                )
              : r.comment && h('div', { className: 'stall-review-body', dir: 'auto' }, r.comment),
            r.sellerReply && editId !== r.id && h('div', { className: 'stall-review-reply' },
              h('span', { className: 'stall-review-reply-label' },
                mode === 'received' ? 'Your response' : "Seller's response"),
              h('div', { className: 'stall-review-reply-body', dir: 'auto', style: { overflowWrap: 'anywhere' } }, r.sellerReply)
            ),
            mode === 'received' && editId === r.id
              // Escape from Cancel or Post reply closes the editor too; the box handles its own.
              ? h('div', { className: 'stall-review-reply-edit', onKeyDown: e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); if (!busy) closeReplyEditor(); } } },
                  h('textarea', {
                    value: draft,
                    // The box closes with the save: text typed meanwhile was lost.
                    readOnly: busy && replyPostingRef.current === r.id,
                    onChange: e => setDraft(e.target.value),
                    maxLength: 300,
                    'aria-label': 'Seller reply to review',
                    onKeyDown: e => { if (e.key === 'Escape' && !busy) { e.preventDefault(); closeReplyEditor(); } },
                    placeholder: 'Public response (300 chars)',
                    autoFocus: true
                  }),
                  h('div', {
                    style: { fontSize: 12, color: 'var(--text-muted)', textAlign: 'right', marginTop: 2 }
                  }, (draft || '').length, ' / 300'),
                  h('div', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 } },
                    h('button', { className: 'btn btn-ghost', disabled: busy, onClick: closeReplyEditor }, 'Cancel'),
                    h('button', { className: 'btn btn-accent', 'aria-disabled': (busy || blankReply(draft)) || undefined, onClick: () => { if (!blankReply(draft)) submit(r.id, false); } }, busy ? 'Saving…' : 'Post reply')
                  )
                )
              : mode === 'received'
                // The server closes replies 72h after the review (the stall
                // page hides these buttons the same way).
                ? ((r.createdAt == null || (Date.now() - Number(r.createdAt)) <= 72 * 3600 * 1000) && h('div', { style: { marginTop: 8, display: 'flex', gap: 8 } },
                    h('button', {
                      className: 'btn btn-ghost btn-sm',
                      'data-reply-review': r.id,
                      // Every row's button otherwise read the same "Reply".
                      'aria-label': `${r.sellerReply ? 'Edit reply' : 'Reply'} to ${shownName(r.fromDisplayName, 'Anonymous')}'s review`,
                      onClick: () => { setDraft(r.sellerReply || ''); setEditId(r.id); }
                    }, r.sellerReply ? '✎ Edit reply' : '↩ Reply'),
                    r.sellerReply && h('button', {
                      className: 'btn btn-danger btn-sm',
                      'aria-disabled': busy || undefined,
                      'aria-label': `Remove reply to ${shownName(r.fromDisplayName, 'Anonymous')}'s review`,
                      onClick: () => submit(r.id, true)
                    }, 'Remove reply')
                  ))
                : mode === 'given' && editGivenId !== r.id && h('div', { style: { marginTop: 8, display: 'flex', gap: 8 } },
                    h('button', {
                      className: 'btn btn-ghost btn-sm',
                      'aria-disabled': busy || undefined,
                      'data-edit-given': r.id,
                      // Every row's button otherwise read the same "Edit".
                      'aria-label': `Edit your review of ${r.toUserName || ('seller #' + r.toUserId)}`,
                      onClick: () => { if (!busy) startEditGiven(r); },
                      title: 'Edit your rating or comment — the stall page will show "· edited" next to the original date.'
                    }, '✎ Edit'),
                    h('button', {
                      className: 'btn btn-danger btn-sm',
                      'aria-disabled': busy || undefined,
                      'aria-label': deletingId === r.id ? undefined : `Delete your review of ${r.toUserName || ('seller #' + r.toUserId)}`,
                      onClick: () => deleteMine(r.id),
                      title: 'Permanently delete your review'
                    }, deletingId === r.id ? 'Deleting…' : 'Delete')
                  )
          ))
        ))
  );
}

// Same words as the Support tab's filter chips.
const TICKET_STATUS_LABEL = { OPEN: 'Open', WAITING_STAFF: 'Waiting staff', WAITING_USER: 'Waiting you', RESOLVED: 'Resolved' };
const ticketStatusLabel = (s) => TICKET_STATUS_LABEL[s] || s;
const TICKET_CATEGORY_LABEL = { TRADE: 'Trade', PAYMENT: 'Payment', REFUND: 'Refund', ACCOUNT: 'Account', BUG: 'Bug report', OTHER: 'Other', FRAUD: 'User report' };
const ticketCategoryLabel = (c) => TICKET_CATEGORY_LABEL[c] || c;
// The subject a Resolve / Reopen toast quotes, cut to 40 characters. Cut by
// UTF-16 units, an emoji at the cut lost its second half and showed as a broken mark.
const ticketToastSubject = (subject) => {
  const chars = Array.from(String(subject || ''));
  return chars.length ? ` — "${chars.length > 40 ? chars.slice(0, 40).join('') + '…' : chars.join('')}"` : '';
};
// Zero-width or filler characters alone: the server refuses the reply as blank.
const blankReply = (v) => !String(v || '').replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim();
// A New Ticket still sending: { form, done }. The tab left and reopened
// meanwhile restored the kept draft with Submit live again, and the form
// stayed open after the ticket was filed, so a second Submit filed it twice.
let ticketCreateOut = null;

function ProfileSupportTab({ me }) {
  const [tickets, setTickets] = useState(null);
  // Kept drafts name the account that typed them: signed out and back in
  // as someone else in the same tab, the next account's Support page
  // opened with the last one's ticket still typed in the form.
  const meId = me?.id ?? null;
  const [viewing, setViewing] = useState(null);
  // A ticket whose submit hit an expired session is kept for this tab, so
  // signing back in reopens the form with the message still typed (the
  // signed-out Support page unmounts the form and the text was lost).
  const savedTicket = (() => {
    try {
      const v = JSON.parse(sessionStorage.getItem('sb_ticket_unsent') || 'null');
      if (!v || v.uid !== meId) return null;
      return { subject: String(v.subject || ''), category: v.category || 'OTHER', body: String(v.body || '') };
    } catch (_) { return null; }
  })();
  const [creating, setCreating] = useState(!!savedTicket);
  const [form, setForm] = useState(savedTicket || { subject: '', category: 'OTHER', body: '' });
  // Same for a reply: the thread reopens with it still in the box.
  const savedReply = (() => {
    try {
      const v = JSON.parse(sessionStorage.getItem('sb_ticket_reply_unsent') || 'null');
      return v && v.uid === meId ? v : null;
    } catch (_) { return null; }
  })();
  const [reply, setReply] = useState(savedReply?.body || '');
  // The ticket the reply box was typed for: a bell link to another ticket
  // opened it with this draft still in the box, and Send posted it there.
  const replyForIdRef = useRef(savedReply?.id ?? null);
  const [busy, setBusy] = useState(false);
  // The form being filed. Its fields stay put until the server answers:
  // text added to the message while "Submitting…" was not in the ticket
  // and was wiped when the form closed.
  const [filing, setFiling] = useState(null);
  const formLocked = filing !== null && filing === form;
  // Which New Ticket fields were blank on Submit (marked aria-invalid).
  const [ticketMissing, setTicketMissing] = useState({});
  // Keep a typed ticket for this tab while the form is open, so leaving for
  // another tab (to look up a trade ID) and coming Back reopens it filled in.
  // Cancel and a sent ticket remove it, as before.
  useEffect(() => {
    if (!creating) return;
    try {
      if (form.subject.trim() || form.body.trim()) sessionStorage.setItem('sb_ticket_unsent', JSON.stringify({ ...form, uid: meId }));
      else sessionStorage.removeItem('sb_ticket_unsent');
    } catch (_) {}
  }, [creating, form]);
  const ticketSubjectRef = useRef(null);
  const ticketBodyRef = useRef(null);
  // Batch 1078 — synchronous re-entrancy latch shared by submitCreate +
  // submitReply. async setBusy alone can't stop a same-frame double-
  // click (both handlers capture busy===false from the same render).
  // Neither submit has a confirm() or parent latch, and
  // SupportService.create has no per-category dedupe, so a double-clicked
  // "Open ticket" filed TWO tickets + doubled the admin/CSR bell fan-out;
  // a double-clicked reply double-posted the message. Synced to busy each
  // render; auto-resets after the finally's setBusy(false) re-renders.
  const busyRef = useRef(busy); busyRef.current = busy;
  // Status filter — mirrors the backend's ticket lifecycle. 'ALL' = no
  // filter; default is 'OPEN' which excludes RESOLVED tickets so the
  // active queue is front and centre.
  // ?status= keeps the filter across a reload and Back, like Reviews' ?view=.
  const [statusFilter, setStatusFilter] = useState(() => {
    try {
      const s = (new URLSearchParams(window.location.search).get('status') || '').toUpperCase();
      return ['ALL', 'WAITING_STAFF', 'WAITING_USER', 'RESOLVED'].includes(s) ? s : 'OPEN';
    } catch (_) { return 'OPEN'; }
  });

  const [ticketsErr, setTicketsErr] = useState(false);
  // Only the newest list read lands: one started on "← Tickets" while Mark
  // Resolved was still sending answered last and showed the ticket Open.
  const loadSeqRef = useRef(0);
  // Set when a failed refresh takes away the focused row or chip (see load).
  const retryBtnRef = useRef(null);
  const retryFocusRef = useRef(false);
  const retryPressedRef = useRef(false);
  const load = useCallback(async (quiet) => {
    const seq = ++loadSeqRef.current;
    const res = await fetchSupportTickets();
    if (seq !== loadSeqRef.current) return;
    if (res === null && quiet === true) return;
    if (res === null) {
      // The failure notice replaces the list: a ticket row or status chip
      // that had focus (the row "← Tickets" returned it to) unmounts, and
      // focus fell to the page. Hand it to Retry instead.
      const a = document.activeElement;
      if (a && a.closest && a.closest('tr[data-ticket-id], [aria-label="Ticket status"]')) retryFocusRef.current = true;
      // Retry pressed and failed again: it had handed focus to the tab bar
      // while it read, and stayed there, so Enter could not try once more.
      if (retryPressedRef.current && (!a || a === document.body || (a.matches && a.matches(PROFILE_TAB_NOW)))) retryFocusRef.current = true;
      retryPressedRef.current = false;
      setTicketsErr(true); return;
    }
    retryPressedRef.current = false;
    setTicketsErr(false);
    setTickets(res);
    // Keep the Support tab's "waiting on you" badge in step: it was only
    // counted when the tab changed, so it still read 1 after a reply.
    try {
      window.dispatchEvent(new CustomEvent('sb:support-waiting', {
        detail: (Array.isArray(res) ? res : []).filter(t => t.status === 'WAITING_USER').length
      }));
    } catch (_) {}
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!ticketsErr || !retryFocusRef.current) return;
    retryFocusRef.current = false;
    const a = document.activeElement;
    if (!a || a === document.body || (a.matches && a.matches(PROFILE_TAB_NOW))) retryBtnRef.current?.focus();
  }, [ticketsErr]);
  // Show a ticket only when it actually loaded; a failed fetch used to
  // set null, which silently closed the thread or ignored the click.
  // Opening a ticket swaps the whole panel, so the row that had focus
  // unmounts and keyboard focus fell to <body>. Move it to the thread's
  // heading on open, and back to the ticket's row on "← Tickets".
  const threadHeadRef = useRef(null);
  const lastOpenedTicketRef = useRef(null);
  // Closing the new-ticket form can unmount the button that was clicked
  // (with no tickets, Cancel swaps back to the empty state's button), so
  // hand focus to whichever New Ticket button is now on screen.
  const newTicketBtnRef = useRef(null);
  const wasCreatingRef = useRef(false);
  // A ticket just filed: its id, so focus lands on its row once the form closes.
  const createdTicketRef = useRef(null);
  // Bumped whenever the form closes, opens or takes a new draft: a ticket
  // that answers after Cancel must not close or empty the form typed since.
  const formSeqRef = useRef(0);
  useEffect(() => { formSeqRef.current++; }, [creating]);
  // Reopened while the ticket typed here is still sending: wait for it, and
  // once it is filed close the form and land on its row, as a Submit does.
  useEffect(() => {
    const out = ticketCreateOut;
    if (!out || !creating || JSON.stringify(out.form) !== JSON.stringify(form)) return;
    let live = true;
    const seq = formSeqRef.current;
    busyRef.current = true; setBusy(true); setFiling(form);
    out.done.then(async (res) => {
      if (!live) return;
      busyRef.current = false; setBusy(false); setFiling(null);
      if (!res || res.error || seq !== formSeqRef.current) return;
      await load();
      if (!live || seq !== formSeqRef.current) return;
      setStatusFilter(f => (f === 'ALL' || f === 'OPEN' ? f : 'OPEN'));
      createdTicketRef.current = res.id ?? null;
      setCreating(false);
      setForm({ subject: '', category: 'OTHER', body: '' });
    });
    return () => { live = false; };
  }, []);
  useEffect(() => {
    if (wasCreatingRef.current && !creating) {
      const id = createdTicketRef.current;
      createdTicketRef.current = null;
      const row = id != null && document.querySelector(`tr[data-ticket-id="${id}"]`);
      if (row) row.focus(); else newTicketBtnRef.current?.focus();
    }
    wasCreatingRef.current = creating;
  }, [creating]);
  const viewingId = viewing?.ticket?.id ?? null;
  // A link to this page (the account menu's or the footer's Support) keeps
  // it mounted: go back to the ticket list under the new URL's ?status=, as
  // "← Tickets" does and as Notifications follows its URL. The open thread
  // (or the old filter under a bare /support) stayed, so the link did nothing.
  const viewingIdRef = useRef(viewingId); viewingIdRef.current = viewingId;
  useEffect(() => {
    const onPop = () => {
      if (!/^\/(profile\/)?support\/?$/.test(window.location.pathname)) return;
      let qs;
      try { qs = new URLSearchParams(window.location.search); } catch (_) { return; }
      // A ticket or topic link is handled by its own effect below.
      if (qs.get('ticket') || qs.get('topic')) return;
      const s = (qs.get('status') || '').toUpperCase();
      setStatusFilter(['ALL', 'WAITING_STAFF', 'WAITING_USER', 'RESOLVED'].includes(s) ? s : 'OPEN');
      if (viewingIdRef.current == null) return;
      showSeqRef.current++;
      try { sessionStorage.removeItem('sb_ticket_reply_unsent'); } catch (_) {}
      setReply('');
      setViewing(null);
      load();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [load]);
  // A sent reply's re-read thread grew by one message and pushed the reply
  // box below the screen (under the bottom bar on a phone), with focus
  // still on it. Once that thread renders, scroll the box back into view,
  // unless the user has moved on to something else.
  const replyRowRef = useRef(null);
  const replyInViewRef = useRef(null);
  useEffect(() => {
    if (replyInViewRef.current == null) return;
    if (String(replyInViewRef.current) !== String(viewingId)) { replyInViewRef.current = null; return; }
    replyInViewRef.current = null;
    const row = replyRowRef.current;
    if (!row || !row.isConnected) return;
    const a = document.activeElement;
    if (a && a !== document.body && !row.contains(a)) return;
    const bar = document.querySelector('.csfloat-mobile-nav');
    const floor = bar && bar.getClientRects().length ? Math.min(window.innerHeight, bar.getBoundingClientRect().top) : window.innerHeight;
    const r = row.getBoundingClientRect();
    if (r.bottom > floor || r.top < 0) row.scrollIntoView({ block: 'center' });
  }, [viewing]);
  useEffect(() => {
    if (viewingId != null) {
      threadHeadRef.current?.focus?.();
      return;
    }
    const id = lastOpenedTicketRef.current;
    if (id == null) return;
    const row = document.querySelector(`tr[data-ticket-id="${id}"]`);
    // A ticket resolved in the thread drops out of the Open filter, so its
    // row is gone; land on New Ticket instead of losing focus to <body>.
    if (row) row.focus();
    else newTicketBtnRef.current?.focus();
  }, [viewingId]);
  // Only the newest open commits: a slow answer for a ticket clicked
  // earlier used to land last and swap the thread (or reopen it after Back).
  const showSeqRef = useRef(0);
  const showTicket = async (id) => {
    const seq = ++showSeqRef.current;
    const t = await fetchSupportTicket(id);
    if (seq !== showSeqRef.current) return false;
    // A bell link to a ticket that is gone, or that belongs to another
    // account (signed in as someone else since): "try again" could never work.
    if (t && t.notFound) { toast(`Ticket #${id} was not found on this account.`, 'err'); return false; }
    if (t && t.ticket) {
      if (String(replyForIdRef.current) !== String(t.ticket.id)) setReply('');
      replyForIdRef.current = t.ticket.id;
      setViewing(t); return t;
    }
    toast('Could not load that ticket — try again.', 'err');
    return false;
  };

  // A staff answer or close used to show only after leaving and reopening.
  useLiveThread(viewing, setViewing, fetchSupportTicket, (now, was) => {
    const inBox = replyRowRef.current?.contains(document.activeElement);
    // A close takes the reply box away with the focus in it.
    if (inBox && now.ticket.status === 'RESOLVED') threadHeadRef.current?.focus?.();
    // New messages push the box being typed in down; keep it in view.
    else if (inBox) replyInViewRef.current = was.ticket.id;
    load(true);
  });
  useLiveRead(() => load(true), viewing || creating || ticketsErr || !tickets ? null : 'list');

  // Batch 803 — deep-link pre-fill for "Request a cap raise" links on
  // the Wallet banners. `/support?topic=cap-raise&kind=deposit&used=X&cap=Y`
  // opens the new-ticket form already filled with a PAYMENT-category
  // draft. Also handles the generic `topic=refund` shape that legacy
  // links use. Strips the query string after reading so a refresh
  // doesn't keep re-opening the form.
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const topic = qs.get('topic');
      if (!topic) return;
      let draft = null;
      if (topic === 'cap-raise') {
        const kind = qs.get('kind') === 'withdraw' ? 'withdrawal' : 'deposit';
        const used = qs.get('used');
        const cap  = qs.get('cap');
        const context = (used && cap)
          ? `\n\nContext: I've ${kind === 'deposit' ? 'deposited' : 'withdrawn'} $${used} of my $${cap} daily ${kind} cap.\n`
          : '';
        draft = {
          subject: `Request a ${kind} cap raise`,
          category: 'PAYMENT',
          body:
            `I'd like to request a temporary or permanent raise on my daily ${kind} cap.${context}` +
            `\nReason for the raise:\n\n\n` +
            `How much do I need (in USD)?\n\n\n` +
            `By when?\n`
        };
      } else if (topic === 'refund') {
        draft = { subject: 'Refund request', category: 'PAYMENT', body: '' };
      } else if (topic === 'trade') {
        const id = qs.get('trade');
        draft = { subject: /^\d+$/.test(id || '') ? `Help with trade #${id}` : 'Trade issue', category: 'TRADE', body: '' };
      } else if (topic === 'bug') {
        draft = {
          subject: 'Bug report',
          category: 'BUG',
          body:
            'What happened?\n\n\n' +
            'What did you expect to happen?\n\n\n' +
            'Steps to reproduce (page URL, clicks, inputs)?\n\n\n' +
            `Browser / OS: ${navigator.userAgent || 'unknown'}\n`
        };
      }
      if (draft) {
        setForm(draft);
        formSeqRef.current++;
        // The blank-field marks were for the form this draft replaces.
        setTicketMissing({});
        setCreating(true);
        // From an open ticket (the footer's Report a Bug) the form sat behind
        // the thread, so the link seemed to do nothing.
        showSeqRef.current++;
        lastOpenedTicketRef.current = null;
        setViewing(null);
      }
      // Clean the URL so a refresh / back-nav doesn't keep firing.
      if (qs.get('topic')) {
        qs.delete('topic'); qs.delete('trade'); qs.delete('kind'); qs.delete('used'); qs.delete('cap');
        const next = qs.toString();
        window.history.replaceState({}, '', window.location.pathname + (next ? '?' + next : ''));
      }
    } catch (_) { /* no URLSearchParams or no search — silent */ }
    // Re-run on in-app navigation too: the footer's "Report a Bug" link lands
    // here while /support is already mounted.
  }, [window.location.search]);

  const openTicket = async (id) => { lastOpenedTicketRef.current = id; return showTicket(id); };
  // Same for a reply typed in an open thread: Back reopens the thread with it.
  useEffect(() => {
    if (viewingId == null) return;
    try {
      if (reply.trim()) sessionStorage.setItem('sb_ticket_reply_unsent', JSON.stringify({ id: viewingId, body: reply, uid: meId }));
      else sessionStorage.removeItem('sb_ticket_reply_unsent');
    } catch (_) {}
  }, [viewingId, reply]);
  useEffect(() => {
    if (!savedReply?.id) return;
    try { sessionStorage.removeItem('sb_ticket_reply_unsent'); } catch (_) {}
    openTicket(savedReply.id);
  }, []);
  // `/support?ticket=<id>` from a bell entry: open that ticket, and show
  // every status only when the list's filter would hide it (a resolved
  // ticket under the default Open). A "staff replied" link used to switch
  // the list to All for an open ticket too.
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const id = Number(qs.get('ticket'));
      if (!Number.isFinite(id) || id <= 0) return;
      openTicket(id).then((t) => {
        const st = t && t.ticket && t.ticket.status;
        if (!st) return;
        setStatusFilter(f => (f === 'ALL' || f === st || (f === 'OPEN' && st !== 'RESOLVED') ? f : 'ALL'));
      });
      qs.delete('ticket');
      const next = qs.toString();
      window.history.replaceState({}, '', window.location.pathname + (next ? '?' + next : ''));
    } catch (_) { /* no ticket in the URL */ }
  }, [window.location.search]);
  useEffect(() => { setViewParam(statusFilter === 'OPEN' ? null : statusFilter.toLowerCase(), 'status'); }, [statusFilter]);

  // A ticket or reply whose answer was lost turned out to be sent: show it, and
  // close the form (or empty the box) that still holds the same words.
  useMoneySettled((what) => {
    if (!what.startsWith('/api/support/')) return;
    load(true);
    if (creating && what === writeMark('/api/support/tickets', form)) {
      try { sessionStorage.removeItem('sb_ticket_unsent'); } catch (_) {}
      setStatusFilter(f => (f === 'ALL' || f === 'OPEN' ? f : 'OPEN'));
      setCreating(false);
      setForm({ subject: '', category: 'OTHER', body: '' });
    }
    if (viewingId != null && what.startsWith(`/api/support/tickets/${viewingId}/reply `)) {
      setReply(now => (writeMark(`/api/support/tickets/${viewingId}/reply`, { body: now }) === what ? '' : now));
      showTicket(viewingId);
    }
  });

  const submitCreate = async () => {
    // Invisible characters alone (a zero-width space) are blank too: the
    // server refused them and the toast quoted an empty subject.
    const blank = (v) => !String(v || '').replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim();
    if (blank(form.subject) || blank(form.body)) {
      const miss = { subject: blank(form.subject), body: blank(form.body) };
      setTicketMissing(miss);
      // Focus the first blank field so the keyboard user lands on it.
      (miss.subject ? ticketSubjectRef : ticketBodyRef).current?.focus();
      // A filled-in subject is not asked for again.
      toast(miss.subject ? 'Add a subject and a message first.' : 'Add a message first.', 'err');
      return;
    }
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setFiling(form);
    const formSeq = formSeqRef.current;
    const sending = createSupportTicket(form);
    ticketCreateOut = { form, done: sending };
    try {
      const res = await sending;
      if (ticketCreateOut && ticketCreateOut.done === sending) ticketCreateOut = null;
      if (res && res.code === 'SESSION_EXPIRED') {
        try { sessionStorage.setItem('sb_ticket_unsent', JSON.stringify({ ...form, uid: meId })); } catch (_) {}
      }
      if (res && res.error) {
        // The server found nothing left of a field once it stripped tags
        // ("<Trade 55>"): mark and focus that field, as the blank check does,
        // instead of leaving focus on Submit with nothing marked.
        const bad = /^(INVALID_SUBJECT|SUBJECT_TOO_LONG)$/.test(res.code || '') ? 'subject'
          : /^(INVALID_BODY|BODY_TOO_LONG)$/.test(res.code || '') ? 'body' : null;
        if (bad && formSeq === formSeqRef.current) {
          setTicketMissing({ [bad]: true });
          (bad === 'subject' ? ticketSubjectRef : ticketBodyRef).current?.focus();
        }
        toast(failedWrite(`open the ticket "${form.subject.trim()}"`, res), 'err');
        return;
      }
      const ticketId = res?.id;
      // Cancelled meanwhile (and maybe a new ticket started): file it, but
      // leave the form, its kept draft and the filter as they are now.
      if (formSeq !== formSeqRef.current) {
        await load();
        toast(`Ticket ${ticketId ? '#' + ticketId : ''} opened — staff will reply in this thread as soon as they can.`, 'ok');
        return;
      }
      try { sessionStorage.removeItem('sb_ticket_unsent'); } catch (_) {}
      // Load the new ticket before closing the form: the first ticket's
      // empty-state New Ticket button (which took focus) unmounted when the
      // list arrived, dropping focus to the page.
      await load();
      // The new ticket is open: a Resolved / Waiting filter hid it, so the
      // list read "No tickets in this filter." right after it was filed.
      setStatusFilter(f => (f === 'ALL' || f === 'OPEN' ? f : 'OPEN'));
      // Land on the new ticket's row, not the New Ticket button.
      createdTicketRef.current = ticketId ?? null;
      setCreating(false);
      setForm({ subject: '', category: 'OTHER', body: '' });
      // Name the ticket. No reply time is promised: SupportService has no
      // deadline, and the form's own banner says "as soon as staff can".
      toast(
        `Ticket ${ticketId ? '#' + ticketId : ''} opened — staff will reply in this thread as soon as they can.`,
        'ok'
      );
    } finally { setBusy(false); setFiling(null); }
  };

  const goneRef = useRef(false);
  useEffect(() => { goneRef.current = false; return () => { goneRef.current = true; }; }, []);
  const submitReply = async () => {
    if (blankReply(reply) || !viewing?.ticket) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    // "← Tickets" or another ticket opened while this posts bumps the sequence.
    const seq = showSeqRef.current;
    const id = viewing.ticket.id;
    const sent = reply;
    let res;
    // Free once the server answers, not after the thread re-read: a Mark
    // Resolved or a second reply pressed meanwhile did nothing.
    try { res = await replySupportTicket(id, sent); }
    finally { busyRef.current = false; setBusy(false); }
    if (res && res.code === 'SESSION_EXPIRED') {
      try { sessionStorage.setItem('sb_ticket_reply_unsent', JSON.stringify({ id, body: sent, uid: meId })); } catch (_) {}
    }
    if (res && res.error) {
      toast(failedWrite(`send your reply on ticket #${id}`, res), 'err');
      // Closed meanwhile (by staff, the idle sweep or another tab): the thread
      // kept its reply box and Send could only fail again, with no Reopen.
      // Show it resolved; the typed reply stays for after a Reopen.
      if (res.code === 'RESOLVED' && seq === showSeqRef.current) {
        threadHeadRef.current?.focus?.();
        setViewing(v => (v && v.ticket.id === id ? { ...v, ticket: { ...v.ticket, status: 'RESOLVED' } } : v));
        showTicket(id);
        load();
      }
      return;
    }
    // The page was left meanwhile: its kept copy would have come back typed in.
    if (goneRef.current) dropSent(writeMark(`/api/support/tickets/${id}/reply`, { body: sent }), writeMark);
    // Left the thread meanwhile: do not reopen it over the list or another ticket.
    if (seq === showSeqRef.current) {
      // Text typed while this one posted is the next reply: keep it. The
      // effect on `reply` keeps or clears the saved draft with it.
      setReply(now => unsentText(now, sent));
      // Show the sent reply now: when the re-read below failed, the thread
      // stayed without it (the box already emptied) and it looked unsent.
      if (res && res.id != null) {
        setViewing(v => (v && v.ticket.id === id && !v.messages.some(m => m.id === res.id)
          ? { ...v, ticket: { ...v.ticket, status: 'WAITING_STAFF' }, messages: [...v.messages, res] } : v));
      }
      // The new message pushes the reply box down; bring it back into view.
      replyInViewRef.current = id;
      showTicket(id);
    }
    // A reply moves the ticket to "Waiting staff"; refresh the list too
    // so "← Tickets" doesn't show the old status.
    load();
    // Batch 898 — subtle reply-sent toast so a user who sends a
    // reply and immediately scrolls up in the thread (long tickets
    // have 20+ messages) knows their reply landed. Also serves as
    // the error path's counterpart — without an OK-path signal,
    // users were second-guessing whether Enter actually submitted.
    // Named: it can land after another ticket was opened.
    toast(`Reply sent on ticket #${id}. Staff will respond in-thread.`, 'ok');
  };

  const resolve = async () => {
    if (!viewing?.ticket) return;
    // Batch 913 — capture id + subject BEFORE the resolve so the toast
    // names the ticket even after the tab reloads.
    const t = viewing.ticket;
    // Latch so a double-click can't send a second resolve that fails
    // with "already resolved" right after the success toast.
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const seq = showSeqRef.current;
    let res;
    try { res = await resolveSupportTicket(t.id); }
    finally { setBusy(false); busyRef.current = false; }
    if (res && res.error) {
      toast(failedWrite(`mark ticket #${t.id} resolved`, res), 'err');
      // Resolved meanwhile elsewhere: show it so, with Reopen, instead of a
      // Mark Resolved that can only fail again.
      if (res.code === 'ALREADY_RESOLVED' && seq === showSeqRef.current) {
        threadHeadRef.current?.focus?.();
        setViewing(v => (v && v.ticket.id === t.id ? { ...v, ticket: { ...v.ticket, status: 'RESOLVED' } } : v));
        showTicket(t.id);
        load();
      }
      return;
    }
    // Mark Resolved swaps for Reopen now, not after the re-read, so the
    // latch can go; keep focus in the thread (unless it was left).
    if (seq === showSeqRef.current) {
      threadHeadRef.current?.focus?.();
      setViewing(v => (v && v.ticket.id === t.id ? { ...v, ticket: { ...v.ticket, status: 'RESOLVED' } } : v));
      showTicket(t.id);
    }
    load();
    const subjStr = ticketToastSubject(t.subject);
    toast(`Ticket #${t.id}${subjStr} resolved. Reopen any time from the thread.`, 'ok');
  };

  // Batch 858 — reopen a RESOLVED ticket so the user isn't forced to
  // open a brand-new ticket with no context when follow-up comes up.
  const reopen = async () => {
    if (!viewing?.ticket) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const seq = showSeqRef.current;
    const t = viewing.ticket;
    let res;
    try {
      const { reopenSupportTicket } = await import('./api.js');
      res = await reopenSupportTicket(t.id);
    } finally { setBusy(false); busyRef.current = false; }
    if (res && (res.error || res.code)) {
      toast(failedWrite(`reopen ticket #${t.id}`, res), 'err');
      // Already reopened elsewhere (staff answered, another tab): re-read it,
      // so the reply box comes back instead of a Reopen that can only fail.
      if (res.code === 'NOT_RESOLVED' && seq === showSeqRef.current) {
        threadHeadRef.current?.focus?.();
        showTicket(t.id);
        load();
      }
      return;
    }
    // Reopen swaps for Mark Resolved now; keep focus in the thread (unless it was left).
    if (seq === showSeqRef.current) {
      threadHeadRef.current?.focus?.();
      setViewing(v => (v && v.ticket.id === t.id ? { ...v, ticket: { ...v.ticket, status: (res && res.status) || 'WAITING_STAFF' } } : v));
      showTicket(t.id);
    }
    load();
    // Named, as Resolve's is: it can land over another ticket's thread.
    const subjStr = ticketToastSubject(t.subject);
    toast(`Ticket #${t.id}${subjStr} reopened — staff will pick it back up.`, 'ok');
  };

  if (viewing) {
    return h('div', { className: 'profile-panel' },
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14, flexWrap: 'wrap' } },
        h('button', { className: 'btn btn-ghost', onClick: () => { showSeqRef.current++; try { sessionStorage.removeItem('sb_ticket_reply_unsent'); } catch (_) {} setReply(''); setViewing(null); load(); } }, '← Tickets'),
        h('div', { style: { flex: '1 1 200px', minWidth: 0 } },
          h('h2', { ref: threadHeadRef, tabIndex: -1, style: { fontSize: 14, fontWeight: 650, color: 'var(--text-primary)', margin: 0, outline: 'none', overflowWrap: 'anywhere' } }, '#' + viewing.ticket.id + ' · ' + viewing.ticket.subject),
          h('div', { style: { fontSize: 13, color: 'var(--text-muted)' } }, ticketCategoryLabel(viewing.ticket.category) + ' · ' + ticketStatusLabel(viewing.ticket.status))
        ),
        viewing.ticket.status !== 'RESOLVED' && h('button', { className: 'btn btn-ghost', onClick: resolve, 'aria-disabled': busy || undefined }, 'Mark Resolved'),
        // Batch 858 — Reopen button on RESOLVED tickets. Keeps the
        // existing thread instead of forcing a fresh ticket; staff are
        // re-notified via the same fan-out pattern as user replies.
        viewing.ticket.status === 'RESOLVED' && h('button', {
          className: 'btn btn-ghost',
          onClick: reopen,
          'aria-disabled': busy || undefined,
          style: { color: 'var(--blue-t)' },
          title: 'Reopen this ticket so staff can pick it back up in the same thread instead of a new one.'
        }, busy ? 'Reopening…' : '↻ Reopen')
      ),
      // A log: a reply that lands is read out, and the list is named.
      h('div', { className: 'support-thread', role: 'log', 'aria-label': 'Messages in ticket #' + viewing.ticket.id },
        viewing.messages.map(m => h('div', { key: m.id, className: `support-msg ${m.author === 'STAFF' ? 'staff' : 'user'}` },
          h('div', { className: 'support-msg-head' },
            // A blank (or invisible-only) name left the head as " · 2m ago".
            blankReply(m.authorName) ? (m.author === 'STAFF' ? 'Staff' : 'You') : m.authorName,
            // Staff badge (batch 406). Makes it unmistakable which
            // messages are official replies vs the user's own posts —
            // a social-engineering defence (no one can fake a "staff
            // reply" by choosing a display name like "Support") and a
            // reassurance for the user waiting on a real answer.
            m.author === 'STAFF' && h('span', {
              className: 'acct-tag',
              title: `Official reply from a ${BRAND.name} staff member`
            }, 'STAFF'),
            // The exact time, as on trade rows: "1d ago" alone could not be checked.
            ' · ', m.createdAt ? h('time', { dateTime: new Date(m.createdAt).toISOString(), title: 'Sent ' + new Date(m.createdAt).toLocaleString() }, timeAgo(m.createdAt)) : timeAgo(m.createdAt)
          ),
          h('div', { className: 'support-msg-body', dir: 'auto' }, linkifyText(m.body, 'sup-' + m.id, true))
        ))
      ),
      viewing.ticket.status !== 'RESOLVED' && h('div', { ref: replyRowRef, style: { display: 'flex', gap: 8, marginTop: 14 } },
        // Enter that ends an IME composition picks the word; it must not send the half-typed reply.
        h('input', { className: 'chat-input', style: { flex: 1 }, placeholder: 'Reply…', 'aria-label': 'Reply to support', value: reply, maxLength: 2000, onChange: e => setReply(e.target.value), onKeyDown: e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !busy && !blankReply(reply)) submitReply(); } }),
        // btn-primary: the panel's full-width btn-accent rule squeezed the
        // reply box to a sliver on a phone.
        // aria-disabled keeps focus on Send while the reply posts; submitReply ignores empty or in-flight sends.
        h('button', { className: 'btn btn-primary', 'aria-disabled': (busy || blankReply(reply)) || undefined, onClick: submitReply }, 'Send')
      )
    );
  }

  // With no tickets the empty state carries the New Ticket button itself,
  // like the other profile tabs, instead of a lone button above it.
  const noTickets = Array.isArray(tickets) && tickets.length === 0;
  return h('div', { className: 'profile-panel' },
    (creating || !noTickets) && h('button', { ref: newTicketBtnRef, className: creating ? 'btn btn-ghost' : 'btn btn-accent', style: { marginBottom: 18 }, onClick: () => {
      // Cancel throws the draft away: New Ticket used to reopen it still typed.
      if (creating) { try { sessionStorage.removeItem('sb_ticket_unsent'); } catch (_) {} setForm({ subject: '', category: 'OTHER', body: '' }); }
      // A ticket clicked just before must not open over the new form when it answers.
      else showSeqRef.current++;
      setTicketMissing({});
      setCreating(c => !c);
    } },
      creating ? 'Cancel' : '+ New Ticket'),
    creating && h('div', { className: 'buyorder-form' },
      // Batch 683 — SLA commitment banner. Sets user expectations up
      // front. Category-aware tilt matches the internal staff routing:
      // trade + payment disputes are triaged fastest because dollars
      // are in escrow; account + bug reports follow during business
      // hours.
      h('div', {
        className: 'acct-note'
      },
        h('div', { style: { color: 'var(--ink)', fontWeight: 650, marginBottom: 4 } },
          'Response times'),
        h('div', null,
          ['TRADE','PAYMENT','REFUND'].includes(form.category)
            ? 'Staff answer tickets as soon as they can. Include transaction IDs in the message to speed up review.'
            : 'Staff answer tickets as soon as they can. Include any relevant IDs, Steam offer URLs, or links to screenshots.')
      ),
      h('div', { className: 'wallet-input-label' }, 'Subject'),
      // a11y audit — visible label exists but wasn't programmatically tied
      // to the input. Screen-reader users heard "edit, blank" instead of
      // "Ticket subject, edit". Same fix for the Message textarea below.
      h('input', { ref: ticketSubjectRef, className: 'wallet-amount-input', 'aria-label': 'Ticket subject', 'aria-required': 'true', 'aria-invalid': ticketMissing.subject ? 'true' : undefined, autoFocus: true, readOnly: formLocked || undefined, value: form.subject, onChange: e => { if (formLocked) return; setForm({ ...form, subject: e.target.value }); setTicketMissing(m => ({ ...m, subject: false })); }, maxLength: 80, placeholder: 'Short subject line…' }),
      h('div', { className: 'wallet-input-label' }, 'Category'),
      h('select', { className: 'sort-select', 'aria-label': 'Ticket category', value: form.category, onChange: e => { if (!formLocked) setForm({ ...form, category: e.target.value }); } },
        ['TRADE','PAYMENT','REFUND','ACCOUNT','BUG','OTHER'].map(c => h('option', { key: c, value: c }, ticketCategoryLabel(c)))
      ),
      h('div', { className: 'wallet-input-label' }, 'Message'),
      h('textarea', { ref: ticketBodyRef, className: 'wallet-amount-input', 'aria-label': 'Ticket message body', 'aria-required': 'true', 'aria-invalid': ticketMissing.body ? 'true' : undefined, style: { minHeight: 100 }, readOnly: formLocked || undefined, value: form.body, onChange: e => { if (formLocked) return; setForm({ ...form, body: e.target.value }); setTicketMissing(m => ({ ...m, body: false })); }, maxLength: 2000, placeholder: 'Describe your issue…' }),
      // aria-disabled keeps focus on the button; submitCreate ignores in-flight sends.
      h('button', { className: 'btn btn-accent wallet-submit', 'aria-disabled': busy || undefined, onClick: submitCreate }, busy ? 'Submitting…' : 'Submit Ticket')
    ),
    (() => {
      // Also after a refresh fails: the old list (or "No tickets yet") is stale.
      if (ticketsErr) return h(LoadFailed, { title: "Couldn't load your support tickets",
          text: "Your tickets are safe. Check your connection and try again.",
          onRetry: (e) => { if (e.currentTarget.contains(document.activeElement)) retryPressedRef.current = true; focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); setTicketsErr(false); load(); },
    btn: { ref: retryBtnRef } });
      if (tickets === null) return h('div', { className: 'spinner' });
      if (tickets.length === 0) return creating ? null : h('div', { className: 'empty-inline acct-empty' },
          h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
          h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
            'No support tickets yet'),
          h('div', { className: 'empty-state-sub' },
            'Open a ticket if something goes wrong with a trade, a payment or your account.'),
          h('button', { ref: newTicketBtnRef, className: 'btn btn-accent', onClick: () => setCreating(true) }, '+ New Ticket'));
      const filtered = statusFilter === 'ALL'
        ? tickets
        : statusFilter === 'OPEN'
          ? tickets.filter(t => t.status !== 'RESOLVED')
          : tickets.filter(t => t.status === statusFilter);
      const counts = {
        ALL: tickets.length,
        OPEN: tickets.filter(t => t.status !== 'RESOLVED').length,
        WAITING_STAFF: tickets.filter(t => t.status === 'WAITING_STAFF').length,
        WAITING_USER:  tickets.filter(t => t.status === 'WAITING_USER').length,
        RESOLVED:      tickets.filter(t => t.status === 'RESOLVED').length
      };
      return h('div', null,
        h('div', { className: 'wallet-tx-filter-row', role: 'group', 'aria-label': 'Ticket status' },
          [
            { id: 'ALL',           label: 'All' },
            { id: 'OPEN',          label: 'Open' },
            { id: 'WAITING_STAFF', label: 'Waiting staff' },
            { id: 'WAITING_USER',  label: 'Waiting you' },
            { id: 'RESOLVED',      label: 'Resolved' }
          ].map(opt => h('button', {
            key: opt.id,
            className: `wallet-tx-filter-chip ${statusFilter === opt.id ? 'active' : ''}`,
            'aria-pressed': statusFilter === opt.id,
            onClick: () => setStatusFilter(opt.id)
          }, `${opt.label} · ${counts[opt.id] || 0}`))
        ),
        filtered.length === 0
          ? h('div', { className: 'empty-inline acct-empty' },
              h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 13, color: 'var(--text-muted)' } }, 'No tickets in this filter.'),
              // Staff closed the last one: the list opened empty, with the ticket nowhere to be seen.
              statusFilter === 'OPEN' && h('div', { className: 'empty-state-sub' },
                counts.RESOLVED === 1 ? 'Your closed ticket is under Resolved. You can read it and reopen it there.'
                  : `Your ${counts.RESOLVED} closed tickets are under Resolved. You can read and reopen them there.`),
              statusFilter === 'OPEN' && h('button', { className: 'btn btn-ghost', onClick: (e) => { focusPastOnUnmount(e.currentTarget, 'tr[data-ticket-id]'); setStatusFilter('RESOLVED'); } },
                counts.RESOLVED === 1 ? 'Show closed ticket' : 'Show closed tickets'))
          : h('table', { className: 'db-table db-table--list' },
              h('thead', null, h('tr', null,
                h('th', null, 'ID'), h('th', null, 'Subject'), h('th', null, 'Category'), h('th', null, 'Status'), h('th', { className: 'right' }, 'Updated'))),
              h('tbody', null,
                filtered.map(t => h('tr', {
                  key: t.id, className: 'db-row',
                  'data-ticket-id': t.id,
                  // Ctrl/Cmd/Shift-click or Ctrl+Enter opens the ticket in a new
                  // tab, as Database, loadout and notification rows do; it
                  // replaced the list here instead.
                  onClick: (e) => {
                    if (e.metaKey || e.ctrlKey || e.shiftKey) { window.open('/support?ticket=' + t.id, '_blank', 'noopener'); return; }
                    openTicket(t.id);
                  },
                  role: 'button',
                  tabIndex: 0,
                  'aria-label': `Open ticket #${t.id} — ${t.subject} (${ticketStatusLabel(t.status)})`,
                  onKeyDown: (e) => {
                    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || e.shiftKey)) { e.preventDefault(); window.open('/support?ticket=' + t.id, '_blank', 'noopener'); return; }
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openTicket(t.id); }
                  }
                },
                  h('td', { className: 'db-rank' }, '#' + t.id),
                  h('td', { dir: 'auto', style: { overflowWrap: 'anywhere' } }, t.subject),
                  // data-label names each value on a phone, where the header row
                  // is hidden and "Other" / "Waiting you" stood alone.
                  h('td', { className: 'db-cat', 'data-label': 'Category' }, ticketCategoryLabel(t.category)),
                  h('td', { 'data-label': 'Status', style: { fontSize: 12, fontWeight: 650 } }, ticketStatusLabel(t.status)),
                  // The exact time, as on the thread's messages: "40d ago" alone could not be checked.
                  h('td', { className: 'right', 'data-label': 'Updated', style: { fontSize: 13, color: 'var(--text-muted)' } },
                    Number(t.updatedAt) > 0 ? h('time', { dateTime: new Date(t.updatedAt).toISOString(), title: 'Updated ' + new Date(t.updatedAt).toLocaleString() }, timeAgo(t.updatedAt)) : timeAgo(t.updatedAt))
                ))
              )
            )
      );
    })()
  );
}

// The label ApiKeyService saves: bidi controls dropped, spaces collapsed,
// zero-width characters trimmed off the ends; only invisible ones is blank.
const savedApiKeyLabel = (v) => {
  const t = String(v || '').replace(/[\u202A-\u202E\u2066-\u2069]/g, '').replace(/\s+/g, ' ')
    .replace(/^[\s\p{Z}\u200B-\u200D\u2060\uFEFF]+|[\s\p{Z}\u200B-\u200D\u2060\uFEFF]+$/gu, '');
  return /^[\s\p{Z}\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]*$/u.test(t) ? '' : t;
};
function ProfileDevelopersTab() {
  const [keys, setKeys] = useState(null);
  const [label, setLabel] = useState('');
  // Batch 676 — scope picker. Default RW to preserve the pre-scope UX
  // (existing docs tell bots to use keys for both read + write). Users
  // who want a safer key for a price-watcher bot pick RO.
  const [scope, setScope] = useState('RW');
  const [newKey, setNewKey] = useState(null);
  const [busy, setBusy] = useState(false);
  // Dismiss unmounts the one-time token panel; return focus to New Key.
  const newKeyBtnRef = useRef(null);

  const [keysErr, setKeysErr] = useState(false);
  // Only the newest read lands: the first one answering after a key was
  // minted or revoked put back the list from before.
  const loadSeqRef = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const res = await fetchApiKeys();
    if (seq !== loadSeqRef.current) return;
    if (res === null) { setKeysErr(true); return; }
    setKeysErr(false);
    setKeys(res);
  }, []);
  useEffect(() => { load(); }, [load]);

  // Double-click latch: the busy state lags a re-render, so a quick second click minted a second API key.
  const mintBusyRef = useRef(false);
  const mint = async () => {
    if (mintBusyRef.current) return;
    mintBusyRef.current = true;
    try { return await mintOnce(); } finally { mintBusyRef.current = false; }
  };
  const mintOnce = async () => {
    setBusy(true);
    try {
      const res = await createApiKey(label || 'Untitled', scope);
      // Name the key as the server saves it: ends trimmed, and a label of only
      // spaces or invisible characters is "Untitled", not a blank in quotes.
      const named = savedApiKeyLabel(label) || 'Untitled';
      if (res && res.error) { toast(failedWrite(`create the API key "${named}"`, res), 'err'); return; }
      setNewKey(res);
      setLabel('');
      setScope('RW');
      load();
    } finally { setBusy(false); }
  };

  const revoke = async (id) => {
    // Per-key latch: a double click must not send a second revoke.
    if (revokeInFlight.has(id)) return;
    // Name the key, like its Revoke button and the toast, so the confirm
    // says which one goes when there are several.
    const k = (keys || []).find(x => x.id === id);
    const which = !k ? 'this API key'
      : k.label ? `the API key "${k.label}"${k.publicPrefix ? ` (${k.publicPrefix}…)` : ''}`
      : `the API key ${k.publicPrefix ? k.publicPrefix + '…' : '#' + id}`;
    if (!await askConfirm({
      title: `Revoke ${which}?`, body: 'Applications using it will stop working immediately.',
      confirmLabel: 'Revoke key', cancelLabel: 'Keep key', danger: true
    })) return;
    if (revokeInFlight.has(id)) return;
    revokeInFlight.add(id);
    try { await revokeOnce(id); } finally { revokeInFlight.delete(id); }
  };
  const revokeOnce = async (id) => {
    // Batch 911 — snapshot the row BEFORE the revoke so the toast can
    // name the key label. Useful for users with 3+ keys ("was it
    // my-bot or my-scraper I just revoked?").
    const k = (keys || []).find(x => x.id === id);
    // Two keys can share a label ("Untitled"): add the prefix, as the confirm does.
    const twin = !!(k?.label && k.publicPrefix && (keys || []).some(x => x.id !== id && x.label === k.label));
    const labelled = k?.label ? `"${k.label}"${twin ? ` (${k.publicPrefix}…)` : ''}` : '';
    const res = await revokeApiKey(id);
    if (res && res.error) { toast(failedWrite(`revoke ${k?.label ? `the API key ${labelled}` : `the API key ${k?.publicPrefix ? k.publicPrefix + '…' : '#' + id}`}`, res), 'err'); return; }
    // A revoked key's one-time token panel would otherwise stay up.
    if (newKey?.id === id) setNewKey(null);
    // The row's Revoke button turns into REVOKED; keep focus on + New Key.
    newKeyBtnRef.current?.focus();
    load();
    toast(k?.label
      ? `API key ${labelled} revoked — calls using it will 401.`
      : 'API key revoked — calls using it will 401.',
      'ok');
  };

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'acct-note' },
      'API keys authenticate third-party bots and browser extensions. They carry your account rights — never paste them into a public file or chat.',
      // Batch 708 — point developers at the FAQ entry that explains the
      // Bearer-auth flow + scope semantics. Deep-link via /help?q= so
      // the Help modal opens pre-filtered to the API entry.
      // While a new key's one-time token is on screen they open in a new tab:
      // leaving this page threw the token away before it was copied.
      h('a', {
        href: '/help?q=API', style: { color: 'var(--blue-t)', marginLeft: 6 },
        ...(newKey ? { target: '_blank', rel: 'noopener' } : null)
      }, 'How to use the API', h('span', { 'aria-hidden': 'true' }, ' →')),
      // The route-by-route reference: scopes, routes a key can use, errors.
      h('a', {
        href: '/api-reference.html', style: { color: 'var(--blue-t)', marginLeft: 10 },
        'data-testid': 'api-reference-link',
        ...(newKey ? { target: '_blank', rel: 'noopener' } : null)
      }, 'API reference', h('span', { 'aria-hidden': 'true' }, ' →'))),
    h('div', { className: 'inline-cta-row', style: { display: 'flex', gap: 8, marginBottom: 14, flexWrap: 'wrap' } },
      // Named for screen readers like the scope select; 80 is where
      // ApiKeyService cuts the label.
      h('input', { className: 'price-input', 'aria-label': 'API key label', maxLength: 80, placeholder: 'Label (e.g. my-bot)', style: { flex: 1, minWidth: 180 }, value: label, onChange: e => setLabel(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter' && !e.repeat && !e.nativeEvent.isComposing && !busy) { e.preventDefault(); mint(); } } }),
      h('select', {
        className: 'price-input',
        'aria-label': 'API key scope',
        value: scope,
        onChange: e => setScope(e.target.value),
        title: 'RW = full read + write (buy, sell, bid). RO = read-only — safer for price-watcher bots.',
        style: { width: 110 }
      },
        h('option', { value: 'RW' }, 'RW · full'),
        h('option', { value: 'RO' }, 'RO · read-only')
      ),
      // aria-disabled, not disabled: a disabled button drops keyboard focus to
      // the page, and mint() already ignores clicks while one is in flight.
      h('button', { ref: newKeyBtnRef, className: 'btn btn-accent', 'aria-disabled': busy ? 'true' : undefined, onClick: mint }, busy ? 'Minting…' : '+ New Key')
    ),
    h('div', { style: { fontSize: 13, color: 'var(--text-muted)', marginTop: -6, marginBottom: 14 } },
      scope === 'RO'
        ? 'Read-only keys can read listings, your wallet balance and history, orders, offers, trades and their chat, notifications, and lists such as your cart and watchlist. They can’t change anything, or read your email, trade link, support tickets or sign-ins.'
        : 'Full-access keys can buy, sell, spend your wallet balance, and cancel trades on your behalf, and read your whole account, including your email, trade link and support tickets. Only use for trusted bots you control.'
    ),
    newKey && h('div', { className: 'api-key-new' },
      // A status, so a screen reader hears that the key was made (focus
      // stays on + New Key).
      h('div', { role: 'status', style: { fontSize: 13, color: 'var(--yellow)', fontWeight: 650, marginBottom: 6 } },
        'COPY THIS NOW — it will not be shown again'),
      h('div', { className: 'api-key-token' }, newKey.token),
      h('div', { style: { display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap', alignItems: 'center' } },
        h('button', {
          className: 'btn btn-accent btn-sm',
          onClick: async () => {
            try {
              if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(newKey.token);
                toast('API key copied — paste into your bot / extension config now.', 'ok');
              } else {
                askCopy('Copy the API key', newKey.token);
              }
            } catch (_) {
              askCopy('Copy the API key', newKey.token);
            }
          }
        }, h(MaterialIcon, { name: 'content_copy', size: 16 }), 'Copy key'),
        h('a', {
          className: 'btn btn-ghost btn-sm',
          href: 'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify({
            label: newKey.label, token: newKey.token, createdAt: newKey.createdAt
          }, null, 2)),
          download: `skinbox-api-key-${(newKey.label || 'key').replace(/[^a-z0-9]+/gi, '-')}.json`,
          title: 'Download the key as a JSON file (safer than a paste for long-term storage)'
        }, '⇣ Download .json'),
        h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: () => { setNewKey(null); newKeyBtnRef.current?.focus(); }
        }, 'Dismiss')
      )
    ),
    // Also after a refresh fails, so a stale list or "No API keys yet" never shows.
    keysErr
      ? h('div', { className: 'empty-inline acct-empty', role: 'alert' },
          h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)' } }, 'Could not load your API keys.'),
          h('button', { className: 'btn btn-ghost', style: { marginTop: 8 }, onClick: (e) => { focusPastOnUnmount(e.currentTarget, PROFILE_TAB_NOW); setKeysErr(false); load(); } }, 'Retry'))
    : keys === null
      // Keyed: the answer is a new block, not the spinner grown and moved.
      ? h('div', { key: 'wait', className: 'spinner' })
      : keys.length === 0
        ? h('div', { className: 'empty-inline acct-empty' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
            h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, color: 'var(--text-secondary)' } }, 'No API keys yet.'))
        : h('div', null,
            // Batch 705 — security panic button. Only rendered when
            // the user has at least 2 active keys — revoking a single
            // key is already one click via the per-row Revoke button.
            (keys.filter(k => !k.revoked).length >= 2) && h('div', {
              style: { display: 'flex', justifyContent: 'flex-end', marginBottom: 10 }
            },
              h('button', {
                className: 'btn btn-danger btn-sm',
                onClick: async () => {
                  if (revokeInFlight.has('all')) return;
                  const n = keys.filter(k => !k.revoked).length;
                  if (!await askConfirm({
                    title: `Revoke ALL ${n} active API keys?`,
                    body: 'Every third-party bot or extension using these will immediately stop working. Use this if you suspect any of them were compromised.',
                    confirmLabel: 'Revoke all keys', cancelLabel: 'Keep keys', danger: true
                  })) return;
                  if (revokeInFlight.has('all')) return;
                  revokeInFlight.add('all');
                  let res;
                  try { res = await revokeAllApiKeys(); } finally { revokeInFlight.delete('all'); }
                  if (res && (res.error || res.code)) { toast(failedWrite('revoke every active API key', res), 'err'); return; }
                  toast(`Revoked ${res.revoked || 0} API key${res.revoked === 1 ? '' : 's'}.`, 'ok');
                  // This button goes away with the keys; keep focus on + New Key.
                  newKeyBtnRef.current?.focus();
                  setNewKey(null);
                  load();
                },
                title: 'Security panic button — revokes every active API key on your account in one click.'
              }, 'Revoke all active keys')
            ),
            h('table', { className: 'db-table db-table--list' },
            h('thead', null, h('tr', null,
              h('th', null, 'Label'),
              h('th', null, 'Prefix'),
              h('th', null, 'Scope'),
              h('th', null, 'Created'),
              h('th', null, 'Last Used'),
              h('th', { className: 'right' }, 'Action'))),
            h('tbody', null, keys.map(k => h('tr', { key: k.id, className: 'db-row' },
              h('td', null, k.label || '—'),
              h('td', { className: 'db-mono', 'data-label': 'Prefix' }, k.publicPrefix + '…'),
              h('td', { 'data-label': 'Scope' }, h('span', {
                title: k.scope === 'RO' ? 'Read-only — cannot buy, sell, or transfer funds' : 'Full access — can act on your account',
                style: { fontSize: 12, fontWeight: 650, padding: '2px 6px', borderRadius: 'var(--r-sm)', background: k.scope === 'RO' ? 'var(--up-soft)' : 'var(--warn-soft)', color: k.scope === 'RO' ? 'var(--green)' : 'var(--yellow)' }
              }, k.scope || 'RW')),
              h('td', { 'data-label': 'Created', style: { fontSize: 13, color: 'var(--text-muted)' } }, new Date(k.createdAt).toLocaleDateString()),
              h('td', { 'data-label': 'Last used', style: { fontSize: 13, color: 'var(--text-muted)' } }, k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'Never'),
              h('td', { className: 'right' },
                k.revoked
                  ? h('span', { style: { fontSize: 12, color: 'var(--red)', fontWeight: 650 } }, 'REVOKED')
                  : h('button', { className: 'btn btn-danger btn-sm', 'aria-label': `Revoke API key ${k.label || k.publicPrefix || '#' + k.id}${k.label && keys.filter(x => x.label === k.label).length > 1 ? ` (${k.publicPrefix || '#' + k.id})` : ''}`, onClick: () => revoke(k.id) }, 'Revoke')
              )
            )))
          )
        )  // close the batch-705 h('div', null, …) wrapper
  );
}

// ── Sell Items (from Steam inventory + from in-market inventory) ──
//
// Two sources:
//   1) Steam inventory — items the user actually owns on Steam (live fetch
//      from the Steam community API via our /api/steam/inventory endpoint).
//      Picking one and entering a price calls POST /api/steam/list which
//      creates the catalogue entry on the fly if the item is new.
//   2) sboxmarket inventory — items the user bought *on sboxmarket* and
//      wants to relist. Same flow as before via relistItem().
//
// CSFloat has the same split — "Your Steam items" and "Owned on platform".
/**
 * The seller's side of the trade, stated on the sell form before the listing
 * exists: accept and send the Steam trade offer within the response window,
 * what happens if they do not (auto-cancel, buyer refunded, a failed trade on
 * their public completion rate), and when the payout lands. `policy` is the
 * server's /delivery-policy (null while loading or if it failed: the numbers
 * are then left out, never guessed); `custody` is useCustodyCopy(), and on a
 * bot-custody deployment there is no offer for the seller to send at all.
 */
export function SellerObligations({ policy, custody, isAuction, net }) {
  const respond = policy && Number(policy.sellerResponseDays) > 0 ? Number(policy.sellerResponseDays) : null;
  const release = policy && Number(policy.buyerConfirmDays) > 0 ? Number(policy.buyerConfirmDays) : null;
  const hold = policy && Number(policy.saleHoldDays) > 0 ? Number(policy.saleHoldDays) : null;
  const bot = !!(custody && custody.known && custody.shortLabel === 'escrow-protected');
  // The price field is USD, so the payout is literal USD (same as the fee
  // breakdown above), not fmt()'s display currency.
  const pay = isAuction
    ? 'the winning bid minus the 2% fee'
    : (net > 0 ? fmtUsd(net) : 'the price minus the 2% fee');
  const days = (n) => n + ' day' + (n === 1 ? '' : 's');
  return h('div', { className: 'sell-obligations', 'data-testid': 'sell-obligations' },
    h('div', { className: 'sell-obligations-title' }, 'After it sells'),
    bot
      ? h('ul', { className: 'sell-obligations-list' },
          h('li', null, `It is delivered from ${BRAND.name} escrow, so there is no trade offer for you to send.`),
          h('li', null, 'You are paid ', h('strong', null, pay), ' when the buyer accepts the Steam trade offer.'))
      : h('ul', { className: 'sell-obligations-list' },
          h('li', { 'data-line': 'send' }, 'Accept the sale and send the buyer a Steam trade offer',
            respond ? h(React.Fragment, null, ' within ', h('strong', null, days(respond))) : null,
            '. You are notified the moment it sells.'),
          h('li', { 'data-line': 'miss' }, 'Miss that and the sale cancels, the buyer is refunded, and it counts as a failed trade on your public completion rate.'),
          h('li', { 'data-line': 'paid' }, 'You are paid ', h('strong', null, pay), ' when the buyer confirms',
            release ? h(React.Fragment, null, ', or automatically ', h('strong', null, days(release)), ' after you mark it sent') : null,
            '.')),
    hold && h('p', { className: 'dk-hint', 'data-line': 'hold' },
      'You can spend that money on the market at once. It can be withdrawn ', h('strong', null, days(hold)),
      ' after the sale completes, because Steam can still reverse a trade.')
  );
}

// YYYY-MM-DD in the viewer's own time zone, the way <input type=date> and
// scheduleAwayReturn read it. toISOString() gives the UTC date, a day off
// for part of every day outside UTC.
function localYmd(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// The item name doubles as the sell card's keyboard button; these undo the
// browser's button chrome so it looks like the name it replaced.

// My Stall's Share button, and the one offered on Sell right after listing.
async function shareOwnStall(me, btn) {
  const url = `${window.location.origin}/stall/${me.id}`;
  // A blank (filler-character) Steam name shared as "'s stall".
  const myName = shownName(me.displayName, '');
  const title = myName
    ? `${myName}'s stall on ${BRAND.name}`
    : `My ${BRAND.name} stall`;
  const text  = myName
    ? `Browse ${myName}'s listings on ${BRAND.name} — s&box skin marketplace with auctions, buy orders, and secure escrow.`
    : `Browse my ${BRAND.name} stall — s&box skin marketplace.`;
  // A second copy restarts the "Copied" flash: the first copy's timer cut it short.
  const flash = () => {
    clearTimeout(btn._copiedTimer);
    btn.textContent = 'Copied';
    btn.style.color = 'var(--green)';
    btn._copiedTimer = setTimeout(() => { btn.textContent = 'Share stall'; btn.style.color = ''; }, 1400);
  };
  if (typeof navigator.share === 'function') {
    try {
      await navigator.share({ title, text, url });
      return;
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
      flash();
      toast('Stall link copied.', 'ok');
    } else {
      askCopy('Copy this stall link', url);
    }
  } catch (_) {
    askCopy('Copy this stall link', url);
  }
}

export function SellItemsModal({ onClose, me, onRefresh }) {
  // What the seller commits to once it sells, quoted from the server's own
  // trade policy and custody mode (see SellerObligations below).
  const tradePolicy = useTradePolicy();
  const custody = useCustodyCopy();
  // Total inventory row count on the server — populated alongside the
  // fetched list so the modal can surface "Showing most recent 500 of N"
  // when the server cap truncates the payload. Null until the first
  // fetch resolves so the banner doesn't flash on initial render.
  const [internalTotal, setInternalTotal] = useState(null);
  const [source, setSource]       = useState('steam'); // steam | internal
  const [steamEmptyNote, setSteamEmptyNote] = useState('');  // why the page opened on the other tab
  const sourceChosenRef = useRef(false);   // a tab click or a ?source= link settles the tab
  const [steamData, setSteamData] = useState(null);    // {items, count, lastSyncedAt}
  const [internal, setInternal]   = useState(null);
  // Platform-inventory fetch failure (vs genuinely empty) so the Sell modal's
  // internal tab shows a retry affordance instead of spinning forever / falsely
  // claiming "Platform inventory empty". (fetch-swallow bug class)
  const [internalErr, setInternalErr] = useState(false);
  const [picking, setPicking]     = useState(null);    // { kind: 'steam'|'internal', item: {...} }
  // The form is a step in the browser's history: Back returns to the item
  // list with the page still open, Forward reopens the form as it was left
  // (its fields are only reset by the next pick).
  const pickedStepRef = useRef(null);
  const openForm = (pick) => {
    pickedStepRef.current = pick;
    setPicking(pick);
    pushPageStep('sellForm');
  };
  const closeForm = () => {
    if (window.history.state?.sellForm) window.history.back();
    else setPicking(null);
  };
  useEffect(() => {
    // Arrived on a form step whose form is gone (a reload, or Back from
    // another page): step over it, or the first Back would do nothing.
    if (window.history.state?.sellForm) window.history.back();
    const onPop = () => {
      const pick = window.history.state?.sellForm ? pickedStepRef.current : null;
      setPicking(pick);
      // After the router's own same-URL scroll restore, which knows nothing
      // of the two steps.
      requestAnimationFrame(() => {
        if (gridScrollRef.current == null || !document.querySelector('.site-root.full-page-mode')) return;
        window.scrollTo({ top: pick ? 0 : gridScrollRef.current, behavior: 'instant' });
      });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  // Opening the listing form unmounts the "List X for sale" button that had
  // keyboard focus, and Back unmounts the form, so focus fell to <body>
  // both ways. Move it to the price field, and back to the same row's
  // button on the way out.
  const pickReturnRef = useRef(null);
  // What he last put on sale here: { n, net } (net 0 for an auction).
  const [justListed, setJustListed] = useState(null);
  useEffect(() => {
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae.isConnected) return;
    if (picking) {
      document.querySelector('input.wallet-amount-input[aria-label="Asking price"], input.wallet-amount-input[aria-label="Starting bid"]')?.focus();
    } else if (pickReturnRef.current) {
      const label = pickReturnRef.current;
      pickReturnRef.current = null;
      // Just listed: its row is leaving the grid, so the tab above it instead.
      ([...document.querySelectorAll('button.inventory-name')].find(b => b.getAttribute('aria-label') === label)
        || document.querySelector('.sell-source-tabs .offer-tab[aria-pressed="true"]'))?.focus({ preventScroll: true });
    }
  }, [picking]);
  // On the /sell page the form replaces the grid in place, so a pick made
  // far down the grid opened the form scrolled to its bottom (or past it,
  // into the footer, on a phone). Open the form at its top and put the
  // seller back where he was in the grid when he presses Back.
  const gridScrollRef = useRef(null);
  useEffect(() => {
    if (gridScrollRef.current == null) return;   // first render: leave the router's scroll alone
    if (!document.querySelector('.site-root.full-page-mode')) return;
    window.scrollTo({ top: picking ? 0 : gridScrollRef.current, behavior: 'instant' });
  }, [!!picking]);
  const [price, setPrice]         = useState('');
  const [busy, setBusy]           = useState(false);
  // Sync re-entrancy latch — submit() calls setBusy AFTER its await (list/relist),
  // so a rapid double-click lists the SAME item twice. Auto-resets via the
  // per-render busyRef sync after setBusy(false).
  const busyRef = useRef(busy); busyRef.current = busy;
  const [error, setErrorText]     = useState('');
  // The field a form check failed on: it alone is marked aria-invalid and
  // takes focus. null (server replies, other paths) marks the price fields.
  const [errField, setErrField]   = useState(null);
  const setError = (msg, field = null) => {
    setErrorText(msg); setErrField(field);
    if (field) document.querySelector(`.wallet-amount-input[aria-label="${field}"]`)?.focus();
  };
  // Typing in a field takes back what was said about it. A server refusal
  // stays readable, but no longer marks the price he is changing.
  const fieldEdited = (...fields) => {
    if (fields.includes(errField)) { setErrorText(''); setErrField(null); }
    else if (errField == null) setErrField('');
  };
  // The price box still holds our own guess, not a live floor or his number,
  // so the recent sales the suggestion is based on may replace it.
  const priceGuessRef = useRef(false);
  const typePrice = (v) => { priceGuessRef.current = false; setPrice(v); fieldEdited('Asking price', 'Starting bid'); };
  const [syncing, setSyncing]     = useState(false);
  // Double-click latch: the syncing state lags a re-render, so a quick second click ran a second Steam sync.
  const resyncBusyRef = useRef(false);
  // Listing-type + auction duration. Default to BUY_NOW so the form shape
  // stays backwards-compatible; the user opts into AUCTION by flipping the
  // radio, which reveals the duration picker. Duration is in hours, 1-168
  // (7 days) per the server-side DTO cap.
  const [sellType, setSellType]               = useState('BUY_NOW');
  const [sellDurationHours, setSellDurationHours] = useState('24');
  // Optional Buy-Now ceiling on an auction (batch 371). When set, a
  // buyer can skip the auction at this price. Empty string = no Buy-Now.
  const [sellBuyNow, setSellBuyNow] = useState('');
  // Batch 646 — auto-accept threshold as integer percent (e.g. "15"
  // for "accept any offer >= 85% of ask"). Empty = no auto-accept.
  // Mirrors the editAutoPct state in MyStallModal.
  const [sellAutoPct, setSellAutoPct] = useState('');
  // Optional seller note — "quick sale", "mint never worn", etc. Sanitised
  // + 500-char capped server-side (batch 304). Surfaces on the public
  // ItemModal listings row so buyers can see it without DMing the seller.
  const [sellDescription, setSellDescription] = useState('');
  // Filter chips — narrow the Steam inventory view when the user has a
  // lot of items. Rarity filter + free-text name search. Pure client-
  // side; backend still returns the full set. Pre-fills from the URL's
  // `?q=` so the "List one of these" button on item detail (batch 271)
  // lands the seller on the right row without a manual search. Also
  // auto-flips the source tab to 'internal' when `?source=internal` is
  // present (the Platform Inventory tab is the natural destination for
  // a "List from your platform inventory" deep-link).
  const [sellRarityFilter, setSellRarityFilter] = useState('All');
  const [sellSearch, setSellSearch] = useState(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      return (qs.get('q') || '').slice(0, 80);
    } catch { return ''; }
  });
  // Same one-time URL read for the source tab so a /sell?source=internal
  // deep-link lands on the right inventory.
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const src = qs.get('source');
      if (src === 'internal' || src === 'steam') { setSource(src); sourceChosenRef.current = true; }
      // Strip the bridging params from the URL so a refresh doesn't
      // keep re-applying them against the user's will.
      if (qs.has('q') || qs.has('source')) {
        qs.delete('q'); qs.delete('source');
        const next = qs.toString();
        window.history.replaceState({}, '', window.location.pathname + (next ? '?' + next : ''));
      }
    } catch (_) {}
  }, []);
  // Recent-sales median for the currently-picked item. Sellers often
  // anchor on "what has this actually been going for?" — the floor chip
  // tells them what's for sale right now, but recent *closed* trades are
  // the better signal. Populated lazily when the user picks an item with
  // a known catalogue id (Steam items without a catalogue row yet can't
  // carry history). Null when the fetch hasn't resolved or the item has
  // no sales yet.
  const [pickedRecentMedian, setPickedRecentMedian] = useState(null);
  const [pickedRecentCount, setPickedRecentCount]   = useState(0);
  // Did the market answer when we asked it what this item is worth?
  //   null  — still asking (the form must not quote a price yet)
  //   false — it answered (possibly "nothing", which is a real answer)
  //   true  — we could not get an answer
  // Without this the third case was rendered as the second: a failed
  // probe hid the chips and the form printed a "Suggested price" built
  // from whatever it happened to have, with nothing on screen saying the
  // question had failed. Same defect family as the empty-inventory
  // reasons above, one screen further into the flow.
  const [priceProbeErr, setPriceProbeErr] = useState(false);
  // Which question is the latest: a slow answer about the item picked before
  // must not price the one on screen.
  const priceProbeRef = useRef(0);
  // The catalogue id of the current pick, so the Retry button can re-ask
  // without re-opening the item.
  const [pickedItemId, setPickedItemId] = useState(null);
  // Competing-listings snapshot for the picked item (batch 360). Tells
  // the seller "N sellers already listing, floor $X" so they can price
  // competitively without manually browsing. Fetched once per pick via
  // /api/listings/item/{id} (public, cacheable, no auth cost).
  const [pickedCompeting, setPickedCompeting] = useState({ count: 0, floor: null });
  // Bulk-list state (batch 370). Set of selected assetIds. When > 0,
  // a floating action bar at the bottom of the modal lets the user
  // list all selected items, each at its own price. Only BUY_NOW — auction
  // semantics on a batch are ambiguous (do all 8 auctions share one
  // expiry?) so we keep that flow single-item.
  const [bulkSelected, setBulkSelected] = useState(() => new Set());
  // One price typed for all of them; null until he types one.
  const [bulkPrice, setBulkPrice] = useState(null);
  // {assetId: text} typed for one skin. Untyped ones follow the price for
  // all, or else their own suggestion (blank when there is none).
  const [bulkPrices, setBulkPrices] = useState({});
  const [bulkBusy, setBulkBusy] = useState(false);
  // {assetId: copies} asked for on a stack; one when missing.
  const [bulkCounts, setBulkCounts] = useState({});
  // Each picked skin at its own Steam price instead of one shared price.
  const [bulkAtSteam, setBulkAtSteam] = useState(false);
  // Batch 648 — shared auto-accept percent for the bulk-list flow,
  // applied uniformly to every asset in the batch. Empty = no auto-
  // accept. Mirrors the single-list `sellAutoPct` semantics so sellers
  // get consistent UX between the two flows.
  const [bulkAutoPct, setBulkAutoPct] = useState('');
  // Batch 551 — bulk buy-order demand map {itemId → {count, bestBid}} so
  // the inventory grid can surface "Top buy order · $Y" on each row.
  // Huge lift for sellers: they can see the liquidity they'd auto-fill
  // BEFORE they decide a price, instead of eyeballing and hoping.
  const [inventoryBuyOrderDemand, setInventoryBuyOrderDemand] = useState({});
  // Quick-Sell busy row key — assetId for Steam rows, `int:<listingId>` for
  // internal rows. Tracks the in-flight row so the button for the clicked
  // row shows a spinner while OTHER rows' quick-sell buttons stay clickable
  // (a slow network shouldn't freeze the whole grid).
  const [quickSellBusy, setQuickSellBusy] = useState(null);
  // Synchronous re-entrancy latch — quick-sell one-click LISTS an item at the
  // best bid (creates a real listing). `quickSellBusy` is async useState, so a
  // double-click could fire two listFromSteam/relistItem POSTs. Mirror the key
  // into a ref checked-and-set before the await. Synced each render so the
  // finally's setQuickSellBusy(null) re-render clears it.
  const quickSellBusyRef = useRef(null); quickSellBusyRef.current = quickSellBusy;
  const toggleBulk = (assetId) => {
    setBulkSelected(prev => {
      const next = new Set(prev);
      if (next.has(assetId)) next.delete(assetId);
      else {
        // The server lists at most 20 per call and rejects the whole batch
        // past that, so stop at 20 here instead of failing on submit.
        const copies = (steamData?.items || []).filter(si => next.has(si.assetId) && !steamRowBlock(si))
          .reduce((n, si) => n + (bulkCounts[si.assetId] || 1), 0);
        if (copies >= 20) {
          toast('You can list up to 20 items at once.', 'warn');
          return prev;
        }
        next.add(assetId);
      }
      return next;
    });
  };

  // Fill the selection up to one call's 20, skins with a price to go by first.
  const selectMore = (rows) => {
    const has = (si) => priceAnchorFor(si, true).value > 0;
    const room = 20 - (steamData?.items || []).filter(si => bulkSelected.has(si.assetId) && !steamRowBlock(si))
      .reduce((n, si) => n + (bulkCounts[si.assetId] || 1), 0);
    if (room <= 0) { toast('You can list up to 20 items at once.', 'warn'); return; }
    const free = rows.filter(si => !bulkSelected.has(si.assetId));
    const add = [...free.filter(has), ...free.filter(si => !has(si))].slice(0, room);
    setBulkSelected(prev => new Set([...prev, ...add.map(si => si.assetId)]));
  };

  const loadSteam = useCallback(async () => {
    const d = await fetchSteamInventory();
    // A failed refresh keeps a grid that already loaded; only a first
    // load (or one already in error) shows the error card.
    setSteamData(prev => (d && d.error && prev && !prev.error && Array.isArray(prev.items) && prev.items.length) ? prev : d);
    return !(d && d.error);  // success flag drives the poll's backoff
  }, []);
  const loadInternal = useCallback(async () => {
    const { items, total, error } = await fetchInventoryWithTotal();
    if (error) { setInternalErr(true); return false; }  // retry card, not a forever-spinner / false-empty
    setInternalErr(false);
    setInternal(items);
    setInternalTotal(total);
    return true;
  }, []);

  useEffect(() => {
    if (!me) return;
    loadSteam();
    loadInternal();
  }, [me, loadSteam, loadInternal]);
  // Nothing to sell from Steam but something held here: open on what can be
  // sold, not on "No s&box items". Once, and never over the seller's choice.
  useEffect(() => {
    if (sourceChosenRef.current || steamData == null || internal == null) return;
    sourceChosenRef.current = true;
    // A private, unreadable or rate-limited inventory stays in view: its
    // remedy is worth more to him than the other tab.
    if (!steamData.error && !steamData.blocked && !steamData.unreadable
        && !(steamData.items || []).length && internal.length) { setSource('internal'); setSteamEmptyNote(steamData.message || ''); }
  }, [steamData, internal]);

  // Visibility-aware 30s poll — refresh both inventory views in the
  // background while the Sell modal is open so floor / suggested
  // prices on each row stay current with the listing-floor sweep
  // (which runs every 60s server-side). Without this, a seller who
  // leaves the Pick screen open watches stale prices while the
  // backend keeps recomputing under them. Pauses on hidden tabs to
  // avoid burning bandwidth on backgrounded windows.
  useEffect(() => {
    if (!me) return;
    // Self-rescheduling poll with exponential backoff. A fixed 30s setInterval
    // hammered a failing backend every 30s forever (no error-awareness). Now a
    // failed tick doubles the delay (capped at 5min) and a success resets it to
    // 30s — so a partial outage isn't churned, and recovery snaps back to the
    // fast cadence. (self-review fix)
    let timer = null, stopped = false, delay = 30_000;
    const tick = async () => {
      if (stopped) return;
      let ok = true;
      if (document.visibilityState === 'visible') {
        const [okS, okI] = await Promise.all([loadSteam(), loadInternal()]);
        ok = okS && okI;
      }
      delay = ok ? 30_000 : Math.min(delay * 2, 300_000);
      if (!stopped) timer = setTimeout(tick, delay);
    };
    timer = setTimeout(tick, 30_000);
    const onVis = () => {
      if (document.visibilityState === 'visible' && !stopped) { clearTimeout(timer); delay = 30_000; tick(); }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [me, loadSteam, loadInternal]);

  // Batch 551 — bulk-fetch buy-order demand for every catalogued item in
  // the combined inventory view. Drops the result into
  // inventoryBuyOrderDemand keyed by itemId so the grid can render a
  // "🎯 Top buy order · $X" chip per row. Re-fires whenever the
  // underlying inventory lists change (e.g. after a resync pulls in
  // new Steam items, or listing one item flips it off the available
  // grid). Skips the call when there are no catalogued items to save
  // a round-trip on a brand-new account.
  useEffect(() => {
    if (!me) return;
    const steamIds   = (steamData?.items || []).map(si => si.catalogueId).filter(Boolean);
    const internalIds = (internal || []).map(l => l?.item?.id).filter(Boolean);
    const ids = Array.from(new Set([...steamIds, ...internalIds]));
    if (ids.length === 0) { setInventoryBuyOrderDemand({}); return; }
    let alive = true;
    (async () => {
      const data = await fetchByIds('/buy-orders/count/bulk', ids);
      if (alive && data) setInventoryBuyOrderDemand(data);   // on a failure the chip just stays hidden
    })();
    return () => { alive = false; };
  }, [me?.id,
      steamData?.items?.map(si => si.catalogueId).filter(Boolean).join(','),
      (internal || []).map(l => l?.item?.id).filter(Boolean).join(',')]);

  if (!me) return h(InfoModal, { title: 'Sell Items', onClose },
    h(SignInNeededEmptyState, { what: 'the skins you can sell' }),
    // What selling here takes, before asking anyone to sign in for it.
    custody.known && h('div', { className: 'sell-obligations', 'data-testid': 'sell-signed-out-steps' },
      h('div', { className: 'sell-obligations-title', role: 'heading', 'aria-level': 2 }, 'How selling works'),
      h('ol', { className: 'sell-obligations-list is-steps' },
        h('li', null, 'Pick a skin from your Steam inventory and set your price. Listing is free.'),
        h('li', null, custody.shortLabel === 'escrow-protected'
          ? `Accept the Steam trade offer from the ${BRAND.name} bot. It holds the skin while it is for sale.`
          : 'When someone buys it, their payment is held and you send the skin by Steam trade offer.'),
        h('li', null, `You are paid the price minus the 2% fee after the buyer has the skin: ${fmtUsd(sellerPayout(10))} for a ${fmtUsd(10)} sale.`)),
      tradePolicy?.saleHoldDays && h('p', { className: 'dk-hint' },
        'You can spend that money on the market at once. To cash out, withdraw it through Stripe from ',
        h('strong', null, `${tradePolicy.saleHoldDays} day${tradePolicy.saleHoldDays === 1 ? '' : 's'}`),
        ' after the sale completes, because Steam can still reverse a trade. Withdrawing needs a verified email.')));

  const resync = async () => {
    if (resyncBusyRef.current) return;
    resyncBusyRef.current = true;
    try { return await resyncOnce(); } finally { resyncBusyRef.current = false; }
  };
  const resyncOnce = async () => {
    setSyncing(true);
    try {
      // Batch 920 — surface the sync result. Previously the click
      // flipped the button to "Syncing…" and back, and the only way to
      // tell if the sync actually worked was to count items in the grid.
      // Now the toast cites the refreshed count or surfaces an error.
      const res = await syncSteam();
      await loadSteam();
      if (res && res.ok === false) {
        // A refused request (signed out, stale CSRF token, rate limit) names its reason, as on Profile.
        toast(res.error || (res.message ? failedWrite('sync your Steam inventory', { error: res.message })
          : 'Steam sync failed — try again in a few minutes.'), 'err');
        return;
      }
      if (res && res.throttled) {
        const wait = Number(res.retryInSec) > 0 ? ` in ${res.retryInSec}s` : ' shortly';
        toast(`Synced recently, so nothing new was fetched. Try again${wait}.`, 'warn');
        return;
      }
      const n = (res && typeof res.inventorySize === 'number') ? res.inventorySize : null;
      toast(n != null
        ? `Steam inventory synced — ${n} item${n === 1 ? '' : 's'} in your pool.`
        : 'Steam inventory synced.',
        'ok');
    } catch (_) {
      toast('Network error during Steam sync — try again in a few minutes.', 'err');
    } finally { setSyncing(false); }
  };

  // Fetch recent-sales median for the picked item. Internal items always
  // have a catalogue id; Steam items may not yet, so we only fire when
  // id is present. Median > average here because one outlier sale
  // shouldn't drag the recommendation around.
  //
  // ── A refused quote is not "no sales" ────────────────────────────────
  // Both price probes below used to end in `catch (_) { /* silent */ }`,
  // and the median one went through `fetchRecentSales`, which swallows a
  // non-200 into `[]`. So a 500, a dropped connection and an item that has
  // genuinely never sold all produced the SAME screen: no chip, and a
  // "Suggested price" line computed as if the market had answered. The
  // seller could not tell that we had failed to ask. `priceProbeErr`
  // splits those two states apart and gives him a retry.
  const loadRecentMedian = async (itemId, ask) => {
    setPickedRecentMedian(null);
    setPickedRecentCount(0);
    if (!itemId) return true;
    try {
      // Direct fetch, not fetchRecentSales(): that helper returns [] for
      // both "no sales" and "the request failed", which is precisely the
      // distinction this state exists to preserve.
      const r = await fetch(`/api/items/${itemId}/recent-sales`, { credentials: 'same-origin' });
      if (!r.ok) return false;
      const rows = await r.json();
      if (!Array.isArray(rows)) return false;
      if (rows.length === 0) return true;   // asked, answered: no sales yet
      const prices = rows.map(x => parseFloat(x.price)).filter(n => Number.isFinite(n) && n > 0);
      if (prices.length === 0) return true;
      prices.sort((a, b) => a - b);
      const mid = Math.floor(prices.length / 2);
      // In whole cents so headline, placeholder and chip round alike.
      const cents = prices.map(n => Math.round(n * 100));
      const median = Math.round(prices.length % 2 === 0
        ? (cents[mid - 1] + cents[mid]) / 2
        : cents[mid]) / 100;
      if (ask !== priceProbeRef.current) return true;
      setPickedRecentMedian(median);
      if (priceGuessRef.current && median > 0) setPrice(median.toFixed(2));
      setPickedRecentCount(prices.length);
      return true;
    } catch (_) { return false; }
  };
  // Competing-listings probe (batch 360). Hits the public item-listings
  // endpoint, counts ACTIVE listings and projects the floor so the form
  // can render "N sellers already listing · floor $X". Self-listings are
  // EXCLUDED from the count — a seller doesn't compete with themselves.
  // Returns false when we could not get an answer (see loadRecentMedian).
  const loadCompeting = async (itemId, ask) => {
    setPickedCompeting({ count: 0, floor: null });
    if (!itemId) return true;
    try {
      const r = await fetch(`/api/listings/item/${itemId}`, { credentials: 'same-origin' });
      if (!r.ok) return false;
      const rows = await r.json();
      if (!Array.isArray(rows)) return false;
      const mine = me?.id;
      const competing = rows.filter(l =>
        l && l.status === 'ACTIVE' && !l.hidden &&
        l.listingType === 'BUY_NOW' &&
        (mine == null || l.sellerUserId !== mine));
      if (competing.length === 0) return true;
      const floor = competing
        .map(l => parseFloat(l.price))
        .filter(n => Number.isFinite(n) && n > 0)
        .sort((a, b) => a - b)[0];
      if (ask === priceProbeRef.current) setPickedCompeting({ count: competing.length, floor });
      return true;
    } catch (_) { return false; }
  };
  // Run both probes for one item and record whether the market answered.
  // `null` = still asking (so the form can say "checking…" instead of
  // quoting a price it has not got yet), false = answered, true = refused.
  const loadPriceProbes = async (itemId) => {
    const ask = ++priceProbeRef.current;
    setPriceProbeErr(null);
    if (!itemId) {
      setPickedRecentMedian(null);
      setPickedCompeting({ count: 0, floor: null });
      // No catalogue row: there is nothing to ask ABOUT. That is a known
      // state, not a failure — an uncatalogued item has no market yet.
      setPriceProbeErr(false);
      return;
    }
    const [okMedian, okCompeting] = await Promise.all([
      loadRecentMedian(itemId, ask), loadCompeting(itemId, ask)
    ]);
    if (ask === priceProbeRef.current) setPriceProbeErr(!(okMedian && okCompeting));
  };

  // Reset every form field that's NOT auto-seeded by start* below, so a
  // user who picks item A, configures it (auction 72h, $50 Buy-Now,
  // 10% auto-accept, "quick sale" note), hits Back, then picks item B
  // doesn't see stale options bleed across. Without this, `sellType`,
  // `sellDurationHours`, `sellBuyNow`, `sellAutoPct`, `sellDescription`
  // all persisted to the new pick — easy to miss-list with the wrong
  // options. `price` + `error` are still reseeded per-pick below.
  const resetSellFormFields = () => {
    setSellType('BUY_NOW');
    setSellDurationHours('24');
    setSellBuyNow('');
    setSellAutoPct('');
    setSellDescription('');
  };
  // ── Why a Steam row cannot be listed, if it cannot ───────────────────
  // Returns 'ALREADY_LISTED', 'ALREADY_SOLD', 'NOT_TRADABLE' or null. The server now sends
  // `unlistableReason` (and `listableQuantity`) per row; older payloads —
  // and any cached response from before that deploy — carry neither, so
  // fall back to the tradable flag, which is all this UI ever had.
  //
  // The point is to answer BEFORE the seller fills in a price. Both of
  // these were previously discovered only by submitting the form and
  // reading a red server error, and the ALREADY_LISTED one was not even
  // true of the item he had selected — it was true of the one copy the
  // payload happened to nominate.
  const steamRowBlock = (si) => {
    if (si?.unlistableReason === 'ALREADY_LISTED') return 'ALREADY_LISTED';
    if (si?.unlistableReason === 'ALREADY_SOLD')   return 'ALREADY_SOLD';
    if (si?.unlistableReason === 'NOT_TRADABLE')   return 'NOT_TRADABLE';
    if (si?.unlistableReason === null && si?.listableQuantity != null) return null;
    return si?.tradable ? null : 'NOT_TRADABLE';
  };
  // ── How long Steam's trade lock has left, when Steam said ────────────
  // `tradableAfter` is Steam's own unlock date (epoch ms), sent only for a
  // locked row and only when Steam's reply carried one. Returns
  // { days, on } while that date is still ahead, else null — a lock with
  // no date keeps the plain NOT TRADABLE label rather than a guess.
  const steamTradeLock = (si) => {
    const at = Number(si?.tradableAfter);
    if (!Number.isFinite(at) || at <= Date.now()) return null;
    return {
      days: Math.max(1, Math.ceil((at - Date.now()) / 86400000)),
      on: new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    };
  };
  // ── One answer to "what is this worth, and how do we know?" ──────────
  // Returns the anchor AND its basis, because a number with no basis is
  // what produced "Suggested price: $0.00" on every item that has no live
  // listing. `basis: null` means we have no reference at all — the caller
  // must say so in words rather than print a zero.
  //
  // Order is deliberate: the live floor is what a buyer can pay right now,
  // the median of real sales is what the market has actually been paying,
  // and the Steam Market reference is the last resort because it is
  // another venue's price, not ours.
  const priceAnchorFor = (item, isSteam, median) => {
    const floor = sellFloor(item, isSteam);
    if (floor > 0) return { value: floor, basis: 'floor' };
    if (median != null && Number.isFinite(median) && median > 0) return { value: median, basis: 'median' };
    const steam = parseFloat(item?.steamPrice);
    if (Number.isFinite(steam) && steam > 0) return { value: steam, basis: 'steam' };
    return { value: 0, basis: null };
  };
  const startPickSteam = (si) => {
    resetSellFormFields();
    gridScrollRef.current = window.scrollY;
    pickReturnRef.current = document.activeElement?.getAttribute?.('aria-label') || null;
    openForm({ kind: 'steam', item: si });
    // Seed the field from a price we actually HAVE. The old line was
    // `setPrice(parseFloat(si.suggestedPrice || 0).toFixed(2))`, which
    // typed "0.00" into the asking-price box for every item with no live
    // listing — a number the seller did not choose, in the one field that
    // decides what he is paid, and one the server then rejects with
    // "Price must be at least $0.01" if he trusts it. An empty box with a
    // placeholder says what is true: we do not have a price for this yet.
    const seed = priceAnchorFor(si, true);
    priceGuessRef.current = seed.basis !== 'floor';
    setPrice(seed.value > 0 ? seed.value.toFixed(2) : '');
    setError('');
    // The catalogue item id on a Steam inventory row is `catalogueId`
    // (the same field the bulk demand-lookup + every grid chip reads).
    // Was `si.itemId || si.id` — neither exists on a Steam row (`id` is
    // the Steam *asset* id), so the recent-sales-median + competing-
    // listings probes silently fired with undefined and their chips
    // never rendered for catalogued Steam items.
    const itemId = si?.catalogueId;
    setPickedItemId(itemId ?? null);
    loadPriceProbes(itemId);
  };
  const startPickInternal = (l) => {
    resetSellFormFields();
    gridScrollRef.current = window.scrollY;
    pickReturnRef.current = document.activeElement?.getAttribute?.('aria-label') || null;
    // Held by SkinBox itself: bought from its own stock, or this seller's own
    // listing handed back. Same rule as SellService.isPlatformHeld.
    const platformHeld = !l.assetId && (l.sellerUserId == null || (me && l.sellerUserId === me.id));
    openForm({ kind: 'internal', item: l.item, listingId: l.id, platformHeld });
    // Floor may be null for an item with no other live listings (first
    // seller back on a freshly-spawned skin). parseFloat(null) is NaN
    // and `.toFixed(2)` then yields the literal string "NaN" — which
    // leaked into the price input's `value` AND into the placeholder, so
    // the seller saw a "NaN" field. It then became "0.00", which is not
    // NaN but is still a price nobody quoted; now an unknown price seeds
    // an EMPTY field and says so above it.
    const seed = priceAnchorFor(l?.item, false);
    priceGuessRef.current = seed.basis !== 'floor';
    setPrice(seed.value > 0 ? seed.value.toFixed(2) : '');
    setError('');
    setPickedItemId(l?.item?.id ?? null);
    loadPriceProbes(l?.item?.id);
  };

  // Quick-Sell — one-click list-at-best-bid. Skips the full Pick + Form
  // flow entirely: fires listFromSteam / relistItem at the standing buy
  // order's bestBid, which BuyOrderService.tryMatch then auto-fills on
  // the next sweep. Huge UX win for sellers sitting on liquid items —
  // three clicks (row → chip → List) collapse to one.
  const quickSell = async (kind, row, bestBid) => {
    const key = kind === 'steam' ? `steam:${row.assetId}` : `int:${row.id}`;
    if (quickSellBusyRef.current) return;
    if (!(Number.isFinite(bestBid) && bestBid > 0)) return;
    const price = Number(bestBid.toFixed(2));
    const going = kind === 'steam' ? goingPrice(null, row.suggestedPrice, row.steamPrice)
      : goingPrice(null, sellFloor(row.item), row.item?.steamPrice);
    if (farBelow(price, going)) {
      if (!await askLowPrice({ title: `Sell "${row.name || row.item?.name || 'this item'}" for ${fmtUsd(price)}?`, price, going, confirmLabel: `Sell for ${fmtUsd(price)}` })) return;
      if (quickSellBusyRef.current) return;
    }
    quickSellBusyRef.current = key;
    setQuickSellBusy(key);
    try {
      const res = kind === 'steam'
        ? await listFromSteam(row.assetId, price, { listingType: 'BUY_NOW' })
        : await relistItem(row.id,       price, { listingType: 'BUY_NOW' });
      if (!res || res.code || res.error) {
        toast((res && (res.message || res.error)) || 'Could not quick-sell', 'err');
        return;
      }
      // Batch 885 — name the quick-sold item so sellers burst-selling
      // across their inventory can confirm the correct row fired.
      const itemName = row?.name || row?.item?.name;
      // Under bot escrow the listing is held until the seller sends the item.
      const held = res.status === 'PENDING_ESCROW' || res.escrowPending === true;
      // No offer went out (e.g. the skin already left his Steam): don't send
      // him looking for one. My Stall says why.
      if (held && res.depositOfferSent === false) toast(
        `${itemName ? `"${itemName}"` : 'Your item'} is reserved at ${fmt(price)}, but our bot couldn't send you a trade offer for it yet. My Stall shows why.`,
        'warn'
      );
      else if (held) toast(
        `${itemName ? `"${itemName}"` : 'Your item'} is reserved at ${fmt(price)} — accept the Steam trade offer from our bot to send us the item, and it goes live automatically after a safety hold once we receive it.`,
        'warn'
      );
      // Away mode hides the new listing, and buy orders skip hidden ones.
      else if (res.hidden === true) toast(
        `${itemName ? `"${itemName}"` : 'Your item'} is ready at ${fmt(price)}, but you're in Away Mode, so it won't sell until you turn that off in My Stall.`,
        'warn'
      );
      else toast(
        itemName
          ? `Listed "${itemName}" at ${fmt(price)} . Buy orders at this price are matched within a few minutes.`
          : `Listed at ${fmt(price)} . Buy orders at this price are matched within a few minutes.`,
        'ok'
      );
      // Refresh both inventory lists so the sold row drops off and the
      // buyer-demand map refreshes (best-bid may shift after we fill).
      await Promise.all([loadSteam(), loadInternal()]);
      try { onRefresh && onRefresh(); } catch (_) {}
    } catch (e) {
      toast('Network error during quick-sell', 'err');
    } finally {
      setQuickSellBusy(null);
    }
  };

  const submit = async () => {
    setError('');
    // Whole cents, so the price we send is exactly what the breakdown and the
    // toast show (the server would otherwise round "1.005" up to $1.01).
    const priceField = sellType === 'AUCTION' ? 'Starting bid' : 'Asking price';
    if (moneyInputError(price)) { setError(moneyInputError(price), priceField); return; }
    const p = Math.round(parseMoneyInput(price) * 100) / 100;
    // Floor at $0.01 — matches the relist DTO @DecimalMin("0.01") and the
    // server PRICE_TOO_LOW guard. Without this a sub-cent price (e.g. 0.004)
    // passed `<= 0` and rounded to $0.00 in NUMERIC(10,2) → a free, instantly
    // buyable listing.
    if (!p || p < 0.01) { setError('Price must be at least $0.01.', priceField); return; }
    // Cap inline — matches the $100k server limit (PRICE_TOO_HIGH) and
    // submitBulk, so a fat-fingered price fails here instead of on a
    // server round-trip. `p` is shared by the buy-now price and the
    // auction starting bid, so this covers both listing types.
    if (p > 100000) { setError('Price must not exceed $100,000.', priceField); return; }
    const opts = { listingType: sellType };
    const trimmedDesc = (sellDescription || '').trim();
    if (trimmedDesc) {
      if (trimmedDesc.length > 500) {
        setError('Description must be 500 characters or fewer.', 'Seller note (optional, max 500 characters)');
        return;
      }
      opts.description = trimmedDesc;
    }
    if (sellType === 'AUCTION') {
      const d = parseInt(sellDurationHours, 10);
      if (!Number.isFinite(d) || d < 1 || d > 168) {
        setError('Auction duration must be between 1 and 168 hours.');
        return;
      }
      opts.durationHours = d;
      // Optional Buy-Now ceiling (batch 371).
      const bn = (sellBuyNow || '').trim();
      if (bn) {
        if (moneyInputError(bn)) { setError(moneyInputError(bn), 'Buy Now price'); return; }
        const bnVal = parseMoneyInput(bn);
        if (!Number.isFinite(bnVal) || bnVal <= 0) {
          setError('Buy-Now price must be a positive number.', 'Buy Now price');
          return;
        }
        if (bnVal <= p) {
          setError('Buy-Now price must be greater than the starting bid.', 'Buy Now price');
          return;
        }
        if (bnVal > 100000) {
          setError('Buy-Now price must not exceed $100,000.', 'Buy Now price');
          return;
        }
        opts.buyNowPrice = bnVal;
      }
    }
    // Batch 646 — attach auto-accept threshold (percent input → 0..1).
    // Accept 1..50 % as sane bounds; empty string means "no auto-accept"
    // and the server treats null the same way.
    // Only Buy Now shows the Auto-accept field, so a value typed there
    // before switching to Auction must not block or ride on the auction.
    const rawPct = (sellAutoPct || '').trim();
    if (sellType === 'BUY_NOW' && rawPct) {
      // Whole percents only: the column stores two decimals of the
      // fraction, so 7.5% was saved as 8% while the preview said 7.5%.
      const pct = Number(rawPct);
      // 0 means off, as Help and the My Stall edit form say.
      if (!Number.isInteger(pct) || pct < 0 || pct > 50) {
        setError('Auto-accept discount must be a whole number from 1% to 50%.', 'Auto-accept discount percent');
        return;
      }
      if (pct > 0) opts.maxDiscount = pct / 100;
    }
    if (busyRef.current) return;
    // A low starting bid is how auctions work; its Buy Now price is not.
    const sellsAt = sellType === 'AUCTION' ? opts.buyNowPrice : p;
    const it = picking.item;
    const going = goingPrice(pickedCompeting.floor,
      sellFloor(it, picking.kind === 'steam'), pickedRecentMedian, it.steamPrice);
    if (farBelow(sellsAt, going)) {
      const at = sellType === 'AUCTION' ? `a ${fmtUsd(sellsAt)} Buy Now price` : fmtUsd(sellsAt);
      if (!await askLowPrice({ title: `List "${it.name || 'this item'}" ${sellType === 'AUCTION' ? 'with' : 'at'} ${at}?`,
        price: sellsAt, going, confirmLabel: `List at ${fmtUsd(sellsAt)}` })) return;
      if (busyRef.current) return;
    }
    busyRef.current = true;
    setBusy(true);
    try {
      let res;
      if (picking.kind === 'steam') {
        res = await listFromSteam(picking.item.assetId, p, opts);
      } else {
        res = await relistItem(picking.listingId, p, opts);
      }
      // ── THE REPLY WE COULD NOT READ ──────────────────────────────────
      // `writeJson` returns the parsed body on any 2xx, and parses with
      // `try { body = await r.json(); } catch { body = null; }` — so a 2xx
      // whose body is not JSON (a proxy's HTML error page, a truncated
      // response, a 204) arrives here as `null`. `res.code` then threw a
      // TypeError out of `submit`, past a `finally` that only cleared
      // `busy`: the modal stayed open, nothing was said, and the seller had
      // no way to know whether his item was now on sale.
      //
      // Guessing either way is worse than saying so. Call it a failure and
      // he lists again — and the double-list guard answers ALREADY_LISTED
      // about the copy he just successfully listed, which is the confusing
      // refusal this whole stream exists to remove. Call it a success and
      // he goes looking in a stall that may be empty. The POST may well
      // have been applied; what we do not have is the answer.
      if (!res || typeof res !== 'object') {
        setError(
          'We sent your listing but could not read the reply, so we do not know whether it went up. ' +
          'Check My Stall before listing this item again — if it is there, it worked.'
        );
        // Refresh the stall behind the modal so the answer he is being sent
        // to look for is already loaded when he gets there.
        try { await onRefresh(); } catch (_) {}
        return;
      }
      if (res.code || res.error) {
        setError(res.message || res.error);
        // The grid behind the form still offers this row; re-read it so Back
        // shows the item gone (or already listed) instead of the stale copy.
        if (picking.kind === 'steam' && ['NOT_IN_INVENTORY', 'ALREADY_LISTED', 'ALREADY_SOLD', 'NOT_TRADABLE'].includes(res.code)) loadSteam();
        return;
      }
      // Batch 884 — success toast. Previous flow closed silently: user
      // clicked List, modal went away, and their only feedback that
      // anything happened was the stall refresh behind the modal. Now
      // they see an explicit confirmation with item name, price, and
      // listing type so they can confirm they picked the right options.
      pickedStepRef.current = null;   // listed: Forward must not reopen its form
      const itemName = picking.item?.name;
      const typeLabel = sellType === 'AUCTION'
        ? `auction (${sellDurationHours}h)`
        : 'Buy Now';
      // A listing created under bot-escrow is NOT live yet. The backend
      // returns status PENDING_ESCROW and the item only reaches the market
      // once the seller accepts the bot's Steam trade offer and the bot
      // genuinely holds it. Saying "Listed" here would be a success message
      // for something that has not happened: the seller would then refresh
      // into a stall that filters on status='ACTIVE' and find nothing, with
      // no hint that the next move is theirs and lives in Steam, not here.
      // Report what actually happened, and name the action they have to take.
      const held = res?.status === 'PENDING_ESCROW' || res?.escrowPending === true;
      const label = itemName ? `"${itemName}"` : 'your item';
      if (held && res.depositOfferSent === false) {
        // The listing exists but the bot's deposit offer did not go out (the
        // skin had already left his Steam, say). Asking him to accept an
        // offer that does not exist sent him hunting through Steam for it.
        toast(`${label} is reserved at ${fmt(p)}, but our bot couldn't send you a trade offer for it yet. My Stall shows why.`, 'warn');
      } else if (held) {
        // 'warn', not 'ok' and not a bare default. utils.toast only knows
        // ok / warn / err — an unknown kind silently renders as ok, i.e.
        // pixel-identical to the success toast, which would leave this
        // whole branch cosmetic. 'warn' also buys 7000ms of dwell instead
        // of 4500ms, and this toast asks the seller to go do something in
        // another application, so it needs to be readable that long.
        toast(
          `${label} is reserved at ${fmt(p)} — accept the Steam trade offer from our bot to send us the item, and it goes live automatically after a safety hold once we receive it.`,
          'warn'
        );
      } else if (res?.hidden === true) {
        toast(`${label} is ready at ${fmt(p)}, but you're in Away Mode, so buyers can't see it until you turn that off in My Stall.`, 'warn');
      } else {
        toast(
          itemName
            ? `Listed "${itemName}" for ${fmt(p)} as ${typeLabel}.`
            : `Listed for ${fmt(p)} as ${typeLabel}.`,
          'ok'
        );
        setJustListed({ n: 1, net: sellType === 'AUCTION' ? 0 : sellerPayout(p) });
      }
      // A held listing is not on the market yet. My Stall shows it under
      // "Waiting for your item" with the code the bot's offer carries.
      if (held) { await onRefresh(); arriveAtHeld = res.listingId ?? 0; navigate('/me/stall'); return; }
      // Otherwise back to his items, where the next one can be listed.
      if (picking.kind !== 'steam') setInternal(rows => (rows || []).filter(l => l.id !== picking.listingId));
      pickReturnRef.current = 'listed';
      closeForm();
      await Promise.all([onRefresh(), loadSteam(), loadInternal()]);
    } finally { setBusy(false); }
  };

  if (picking) {
    const item = picking.item;
    const isSteam = picking.kind === 'steam';
    // A never-listed item has no live floor, which used to collapse the
    // suggestion to "$0.00" on BOTH tabs (the internal tab was given a
    // fallback chain; the Steam tab was not, and its rows did not even
    // carry `steamPrice` until the projection was fixed). One helper now
    // answers for both, and it reports the BASIS as well as the number so
    // the form can say where the figure came from — or say, in words,
    // that there is no figure. `suggested` stays a string for the
    // placeholder; anchor.basis === null means "do not quote a price".
    // Blocked, and why — computed once for the warning line and the button.
    const pickBlock = isSteam ? steamRowBlock(item) : null;
    // With the bot on, the server refuses to relist an item that sits in the
    // seller's Steam (SellService.assertRelistNotBypassingEscrow); one SkinBox
    // holds itself may go straight back on sale. Say a refusal before the
    // seller fills the form in, in the server's own words.
    const relistBlocked = !isSteam && !picking.platformHeld && custody.known && custody.shortLabel === 'escrow-protected';
    const relistMsg = 'Our bot has to hold an item before it can sell, and a relist gives us no Steam item to collect. List it from the Steam tab instead.';
    const anchor = priceAnchorFor(item, isSteam, pickedRecentMedian);
    const suggested = anchor.value > 0 ? anchor.value.toFixed(2) : '';
    const anchorLabel = anchor.basis === 'floor'  ? 'lowest active listing right now'
                      : anchor.basis === 'median' ? pickedRecentCount === 1 ? 'latest sale here' : `median of the last ${pickedRecentCount} sales here`
                      : anchor.basis === 'steam'  ? 'Steam Community Market reference'
                      : null;
    return h(InfoModal, { title: 'List item for sale', onClose },
      h('div', { className: 'sell-form' },
      h('div', { className: 'sell-pick' },
        h('div', { className: 'sell-pick-plate plate' },
          h(ItemImage, {
            item: isSteam
              ? { imageUrl: item.imageUrl || item.iconUrl, name: item.name, category: item.category, iconEmoji: '—' }
              : item,
            variant: 'card'
          })
        ),
        h('div', null,
          h('div', { className: 'sell-pick-cat' }, item.category || 'Steam item'),
          h('div', { className: 'sell-pick-name' }, item.name),
          // Say which of the two blocks applies, and what to do about it.
          // 'Not tradable on Steam right now' was the only sentence here, so
          // the OTHER reason a list attempt gets refused — every copy of
          // this stack is already on sale — arrived as a server error after
          // the seller had priced it.
          isSteam && pickBlock === 'NOT_TRADABLE' && h('div', { className: 'sell-pick-block' },
            steamTradeLock(item)
              ? `Trade-locked on Steam until ${steamTradeLock(item).on}`
              : 'Not tradable on Steam right now',
            h('span', { className: 'sell-pick-why' },
              'Steam holds new or recently-traded items for up to 7 days. It becomes listable here the moment Steam releases it — nothing to do on our side.')),
          isSteam && pickBlock === 'ALREADY_SOLD' && h('div', { className: 'sell-pick-block' },
            'You already sold this item',
            h('span', { className: 'sell-pick-why' },
              'It still has to be sent to its buyer. See ',
              h('a', { href: '/profile/trades', className: 'dk-link' }, 'your trades'),
              '.')),
          isSteam && pickBlock === 'ALREADY_LISTED' && h('div', { className: 'sell-pick-block' },
            (item.quantity || 1) > 1
              ? `All ${item.quantity} copies are already listed`
              : 'This item is already listed',
            h('span', { className: 'sell-pick-why' },
              'It is on sale right now — change the price or cancel it in ',
              h('a', { href: '/me/stall', className: 'dk-link' }, 'My Stall'),
              '.')),
          // A partially-listed stack is NOT blocked: there are free copies.
          // Say how many, because the ×N badge alone reads as "all of these
          // are available" and the seller has no other way to tell.
          isSteam && !pickBlock && (item.listedCount > 0) && h('div', {
            className: 'dk-hint' }, `${item.listedCount} of ${item.quantity} already listed · listing copy ${item.listedCount + 1}`),
          h(RarityBadge, { rarity: item.rarity || 'Standard' }),
          // ── The suggested price, its basis, or the reason there isn't one ──
          // Four distinct states, which this line used to render as two.
          // "$0.00" was printed for an item nobody has listed, for an item
          // with no Steam reference, AND for an item whose price lookup had
          // just failed — three different situations, one confident number
          // that was never true (a listing cannot be $0.00; the server
          // rejects anything under a cent).
          priceProbeErr === null
            ? h('div', { className: 'sell-pick-price' },
                'Checking what this item is going for…')
          : priceProbeErr === true
            ? h('div', {
                className: 'dk-note is-bad' },
                "Couldn't check this item's market price.",
                h('span', { className: 'sell-pick-why' },
                  'This is a connection problem on our side, not a price of zero — you can still set your own price and list.'),
                h('button', {
                  type: 'button',
                  className: 'btn btn-ghost btn-sm',
                  onClick: () => loadPriceProbes(pickedItemId)
                }, 'Retry price check')
              )
          : anchor.basis
            ? h('div', { className: 'sell-pick-price' },
                'Suggested price: ',
                h('span', { className: 'sell-pick-anchor' }, fmtUsd(anchor.value)),
                h('span', { className: 'dk-sub' }, 'Based on the ', anchorLabel, '.'))
            : h('div', { className: 'sell-pick-price' },
                h('span', { className: 'dk-strong' }, 'No price reference for this item yet.'),
                h('span', { className: 'dk-sub' },
                  (item.priceIsBid ? 'It is only up for auction here right now' : 'Nothing like it is listed here right now') + ' and it has no recorded sales, so you are setting the first price.')),
          item.steamStatus && h('div', { className: 'dk-hint' }, steamPriceNote(item)),
          // Competitive-landscape chip (batch 360). Only renders when
          // there's at least one competing active listing on this item
          // so a niche/new item's sell form stays uncluttered.
          pickedCompeting.count > 0 && h('div', {
            className: 'dk-hint',
            title: "Based on currently-active BUY NOW listings for this item — your own listings are excluded."
          },
            h('b', null, pickedCompeting.count),
            ' other seller', pickedCompeting.count === 1 ? '' : 's', ' · floor ',
            h('span', null, fmtUsd(pickedCompeting.floor))
          )
        )
      ),
      h('div', { className: 'sell-form-main' },
      // Listing-type toggle — Buy Now (flat price) vs Auction (starting bid
       // for `durationHours`). Default Buy Now so the common path stays a
       // one-click flow; Auction reveals the duration picker when chosen.
      h('div', { className: 'wallet-input-label' }, 'Listing type'),
      h('div', { role: 'group', 'aria-label': 'Listing type', className: 'dk-seg' },
        h('button', {
          type: 'button',
          className: `offer-tab ${sellType === 'BUY_NOW' ? 'active' : ''}`,
          // A check made on the other type's fields (Buy Now price, Auto-accept)
          // must not stay on screen once that field is gone; List re-checks.
          onClick: () => { if (sellType !== 'BUY_NOW') setError(''); setSellType('BUY_NOW'); },
          'aria-pressed': sellType === 'BUY_NOW',
          title: 'Instant-buy listing at a flat price'
        }, 'Buy Now'),
        h('button', {
          type: 'button',
          className: `offer-tab ${sellType === 'AUCTION' ? 'active' : ''}`,
          onClick: () => { if (sellType !== 'AUCTION') setError(''); setSellType('AUCTION'); },
          'aria-pressed': sellType === 'AUCTION',
          title: 'Starting bid — bidders push the price up until the auction ends'
        }, 'Auction')
      ),
      sellType === 'AUCTION' && h('div', { className: 'sell-auction' },
        h('div', { className: 'wallet-input-label' }, 'Auction duration'),
        h('div', { role: 'group', 'aria-label': 'Auction duration', className: 'dk-chips' },
          [
            { v: '6',   l: '6h' },
            { v: '12',  l: '12h' },
            { v: '24',  l: '1d' },
            { v: '48',  l: '2d' },
            { v: '72',  l: '3d' },
            { v: '168', l: '7d' }
          ].map(opt => h('button', {
            key: opt.v,
            type: 'button',
            className: `price-suggest-chip ${String(opt.v) === String(sellDurationHours) ? 'active' : ''}`,
            onClick: () => setSellDurationHours(opt.v),
            'aria-pressed': String(opt.v) === String(sellDurationHours)}, opt.l))
        ),
        h('div', { className: 'dk-hint' },
          'Bids are locked in when the auction ends. Anti-snipe: a bid placed in the final 30 seconds moves the close to 30 seconds after that bid, up to 20 times per auction.'),
        // Buy-Now ceiling input (batch 371). Optional. When set, a
        // buyer can skip the auction and instantly settle at this price.
        // Must be > starting bid — server validates.
        h('div', { className: 'wallet-input-label' }, 'Buy Now price (optional)'),
        h('div', { className: 'dk-field' },
          h('span', null, '$'),
          h('input', {
            className: 'wallet-amount-input',
            type: 'text', min: '0', max: '100000', step: '0.01',
            inputMode: 'decimal',
            'aria-label': 'Buy Now price',
            'aria-invalid': error && (errField == null || errField === 'Buy Now price') ? 'true' : undefined,
            'aria-describedby': error && (errField == null || errField === 'Buy Now price') ? 'sell-error-msg' : undefined,
            placeholder: 'Leave blank for no Buy Now',
            value: sellBuyNow,
            onChange: e => { setSellBuyNow(e.target.value); fieldEdited('Buy Now price'); }})
        ),
        h('div', { className: 'dk-hint' },
          'Optional. A buyer can pay this price to end the auction at once. Must be above the starting bid.')
      ),
      h('div', { className: 'wallet-input-label' },
        sellType === 'AUCTION' ? 'Starting bid (USD)' : 'Your asking price (USD)'),
      h('input', {
        className: 'wallet-amount-input',
        type: 'text', min: '0.01', step: '0.01',
        inputMode: 'decimal', enterKeyHint: 'done',
        'aria-label': sellType === 'AUCTION' ? 'Starting bid' : 'Asking price',
        'aria-invalid': error && (errField == null || errField === 'Starting bid' || errField === 'Asking price') ? 'true' : undefined,
        'aria-describedby': ((error && (errField == null || errField === 'Starting bid' || errField === 'Asking price')) || relistBlocked) ? 'sell-error-msg' : undefined,
        // Empty when we have no anchor: a placeholder of "0.00" reads as a
        // suggestion, and $0.00 is not a price this market will accept.
        placeholder: suggested || 'Set your price',
        value: price,
        onChange: e => typePrice(e.target.value)
      }),
      // Price suggestion chips. Floor = current market low, Steam = what
      // Steam Community Market is charging, Undercut 5% = classic fast-sell
      // move, Markup 5% = for new/rare items without competition. All
      // editable via the input above, so chips just prefill.
      h('div', { className: 'price-suggest-row' },
        (() => {
          const floor = sellFloor(item, isSteam);
          const steamPrice = parseFloat(item.steamPrice || 0);
          const chips = [];
          if (floor > 0) chips.push({ label: 'Floor', v: floor });
          if (floor > 0) chips.push({ label: '−5%', v: +(floor * 0.95).toFixed(2), hint: 'Undercut, sells faster' });
          if (floor > 0) chips.push({ label: '+5%', v: +(floor * 1.05).toFixed(2), hint: 'Patience markup' });
          if (steamPrice > 0 && Math.abs(steamPrice - floor) > 0.01) chips.push({ label: 'Steam', v: steamPrice });
          // Median of the last N recorded sales — empty when the item
          // has no sale history on the platform yet.
          if (pickedRecentMedian != null && pickedRecentMedian > 0) {
            chips.push({
              label: pickedRecentCount === 1 ? 'Last sold' : `Last ${pickedRecentCount} sold`,
              v: +pickedRecentMedian.toFixed(2),
              hint: `Median of the last ${pickedRecentCount} actual sale${pickedRecentCount === 1 ? '' : 's'} — anchor to what the market has been paying, not just the current floor.`
            });
          }
          // Batch 551 follow-up — "Top buy order" chip reuses the
          // inventoryBuyOrderDemand map we already populated for the grid.
          // One click fills the price at the best standing bid, which
          // triggers BuyOrderService.tryMatch on submit and auto-fills
          // the order against the seller's listing. Shown only when the
          // bid is genuinely different from the floor so the chip row
          // doesn't duplicate "Floor" on low-liquidity items.
          (() => {
            // Steam rows key the catalogue id as `catalogueId`; internal
            // (relist) rows carry the catalogue item object directly as
            // `item` with `.id`. Reading only `item.id` meant the Top
            // Buy Order chip never rendered on the Steam-item sell form.
            const itemId = isSteam ? item?.catalogueId : item?.id;
            const d = itemId != null && inventoryBuyOrderDemand[String(itemId)];
            if (!d || !d.bestBid) return;
            const best = parseFloat(d.bestBid);
            if (!Number.isFinite(best) || best <= 0) return;
            if (floor > 0 && Math.abs(best - floor) < 0.01) return;
            chips.push({
              label: `Top buy order (${d.count})`,
              v: +best.toFixed(2),
              hint: `${d.count} active buy order${d.count === 1 ? '' : 's'} on this item — list at exactly ${fmtUsd(best)} and it sells to that order within a few minutes.`
            });
          })();
          return chips.map((c, i) => h('button', {
            key: i,
            type: 'button',
            className: 'price-suggest-chip',
            title: c.hint || '',
            onClick: () => typePrice(c.v.toFixed(2))
          },
            h('span', { className: 'price-suggest-chip-label' }, c.label),
            h('span', { className: 'price-suggest-chip-amt' }, fmtUsd(c.v))
          ));
        })()
      ),
      (() => {
        const p = Math.round((parseMoneyInput(price) || 0) * 100) / 100;
        const isAuction = sellType === 'AUCTION';
        if (p <= 0) return h('div', { className: 'dk-hint' },
          'A 2% platform fee is deducted when the item sells.');
        const fee = platformFee(p);
        const net = sellerPayout(p);
        const floor = sellFloor(item, isSteam);
        const vsFloor = (floor > 0 && p > 0) ? Math.round(((p - floor) / floor) * 100) : null;
        return h('div', {
          className: 'sell-fee-breakdown',
          'data-testid': 'sell-fee-breakdown'},
          h('div', null, isAuction ? 'Starting bid' : 'Listed price'),
          // The asking-price field is labeled "(USD)", so p/fee/net are literal
          // USD — render them with a fixed '$', NOT fmt() (which multiplies by
          // the selected-currency FX rate and would show e.g. "€90.16" under a
          // USD field, misleading a EUR seller about what they net). (wave-146)
          h('div', { className: 'sell-fee-num' }, fmtUsd(p)),
          h('div', null, 'Platform fee (2%)'),
          h('div', { className: 'sell-fee-num' }, '−' + fmtUsd(fee)),
          h('div', { className: 'sell-fee-netlabel' },
            isAuction ? 'Minimum you\'ll receive' : "You'll receive"),
          h('div', { className: 'sell-fee-net' }, fmtUsd(net)),
          isAuction && sellerPayout(parseMoneyInput(sellBuyNow) || 0) > 0 && h('div', {
            className: 'sell-fee-note', 'data-testid': 'sell-buynow-net' },
            `At your Buy Now price you receive ${fmtUsd(sellerPayout(Math.round(parseMoneyInput(sellBuyNow) * 100) / 100))}.`),
          isAuction && h('div', {
            className: 'sell-fee-note' },
            'Final payout scales with the winning bid — bidders push the price up until the auction ends. 2% platform fee applies to the final sale, not the starting bid.'
          ),
          !isAuction && vsFloor !== null && h('div', {
            className: 'sell-fee-note' },
            vsFloor === 0 ? 'At the current floor — competitive with other active listings.' :
            vsFloor < 0    ? `${Math.abs(vsFloor)}% below floor — expected to sell quickly.` :
            vsFloor < 10   ? `${vsFloor}% above floor — may sit in queue behind cheaper listings.` :
                             `${vsFloor}% above floor — buyers will pass on this unless the item is rare or the floor shifts up.`
          ),
          // Steam market-overcharge warning. Buyers will just open the
          // Steam Community Market and buy from there if our listing
          // beats Steam's price in the wrong direction — surface the
          // comparison before the seller commits. Only fires when we
          // have a real Steam reference + the price exceeds it by at
          // least $0.05 so rounding near equality doesn't nag.
          (() => {
            const steam = parseFloat(item.steamPrice || 0);
            if (!(steam > 0) || !(p > 0)) return null;
            const vsSteam = Math.round(((p - steam) / steam) * 100);
            // The floor here can sit far under Steam, and the suggested price
            // follows the floor: say what the seller would be giving up.
            if (!isAuction && vsSteam <= -25) return h('div', {
              className: 'sell-fee-note dk-bad', 'data-testid': 'sell-below-steam' }, `${-vsSteam}% below the Steam market price (${fmtUsd(steam)}). Check that you want to sell this low.`);
            if (p <= steam + 0.04) return null;
            return h('div', {
              className: 'sell-fee-note dk-bad' }, `${vsSteam}% above the Steam market price (${fmtUsd(steam)}). Buyers comparing against Steam will go there instead.`);
          })()
        );
      })(),
      // Batch 646 — Auto-accept offers (BUY_NOW only). Sellers who
      // don't want to babysit incoming offers can let the server
      // auto-accept anything above `price × (1 − maxDiscount)`. Offers
      // below the threshold still queue for manual review. Auction
      // listings skip this — they settle by bid, not offer.
      sellType === 'BUY_NOW' && h('div', { className: 'sell-opt' },
        h('div', { className: 'wallet-input-label' },
          'Auto-accept offers',
          h('span', { className: 'dk-opt' },
            '(optional · 1–50 %)')
        ),
        h('div', { className: 'dk-field is-short' },
          h('input', {
            className: 'wallet-amount-input',
            type: 'number', min: '0', max: '50', step: '1',
            inputMode: 'numeric',
            'aria-label': 'Auto-accept discount percent',
            'aria-invalid': error && errField === 'Auto-accept discount percent' ? 'true' : undefined,
            'aria-describedby': error && errField === 'Auto-accept discount percent' ? 'sell-error-msg' : undefined,
            placeholder: 'e.g. 10',
            value: sellAutoPct,
            onChange: e => { setSellAutoPct(e.target.value); fieldEdited('Auto-accept discount percent'); }}),
          h('span', null, '%')
        ),
        (() => {
          const pct = parseFloat(sellAutoPct);
          const p = parseMoneyInput(price) || 0;
          if (!Number.isFinite(pct) || pct <= 0 || p <= 0) {
            return h('div', { className: 'dk-hint' },
              'Leave blank to manually review every offer. Set a percent to instantly accept offers within that discount of your ask.');
          }
          // Whole cents, rounded half-up like the server's check; the float
          // toFixed form previewed $1.03 on a $1.15 ask where $1.04 is needed.
          const threshold = Math.round(Math.round(p * 100) * (100 - pct) / 100) / 100;
          return h('div', {
            className: 'dk-hint dk-good' }, `✓ Offers of ${fmtUsd(threshold)} or higher will auto-accept (${pct}% off ask).`);
        })()
      ),
      // Optional seller note — helps move items faster by letting the
      // seller spell out terms ("quick sale, accepting offers 10% below"
      // or "mint, never worn"). Sanitised server-side, 500-char cap.
      h('div', { className: 'sell-opt' },
        h('div', { className: 'wallet-input-label' },
          'Seller note',
          h('span', { className: 'dk-opt' },
            `(optional · ${sellDescription.length}/500)`)
        ),
        h('textarea', {
          className: 'wallet-amount-input',
          rows: 2,
          maxLength: 500,
          placeholder: 'e.g. "Quick sale, open to offers" or "Mint condition"',
          'aria-label': 'Seller note (optional, max 500 characters)',
          'aria-invalid': error && errField === 'Seller note (optional, max 500 characters)' ? 'true' : undefined,
          'aria-describedby': error && errField === 'Seller note (optional, max 500 characters)' ? 'sell-error-msg' : undefined,
          value: sellDescription,
          onChange: e => setSellDescription(e.target.value)})
      ),
      // ── What happens after it sells ──
      // The fee and the payout were on the form; the seller's side of the
      // trade was not. A first-time seller learned that he had to accept and
      // send a Steam trade offer, and by when, from a notification after the
      // sale — and a seller who misses that window is auto-cancelled, has the
      // buyer refunded and takes a failed trade on his public completion
      // rate. Say it before the listing exists. Figures come from the server;
      // a figure it did not give is left out, never guessed.
      h(SellerObligations, {
        policy: tradePolicy,
        custody,
        isAuction: sellType === 'AUCTION',
        net: sellerPayout(parseMoneyInput(price) || 0)
      }),
      (error || relistBlocked) && h('div', { className: 'wallet-error', id: 'sell-error-msg', role: 'alert' }, error || relistMsg),
      h('div', { className: 'sell-form-actions' },
        h('button', { className: 'btn btn-ghost btn-lg', onClick: closeForm }, 'Back'),
        h('button', {
          className: 'btn btn-accent btn-lg',
          // Blocked for either reason, not just the tradable one. While it
          // lists, aria-disabled keeps focus here for a refusal (submit
          // ignores clicks while busy).
          disabled: relistBlocked || (isSteam && !!pickBlock),
          'aria-disabled': busy || undefined,
          title: isSteam && pickBlock === 'ALREADY_LISTED'
            ? 'Every copy of this item you own is already on sale — cancel one in My Stall to relist it'
            : isSteam && pickBlock === 'ALREADY_SOLD'
              ? 'You already sold this item and still have to send it'
            : isSteam && pickBlock === 'NOT_TRADABLE'
              ? 'Steam will not let this item move yet'
              : null,
          onClick: submit
        }, busy ? 'Listing…' : 'List for Sale')
      )))
    );
  }

  const steamList = steamData?.items || [];
  const internalList = internal || [];

  // Bulk-list submit handler (batch 370). Calls /api/steam/list-bulk
  // with the selected assetIds at the one bulkPrice. Reports per-row
  // successes + failures via toast. Clears selection on any success.
  // Batch 648 — also threads the bulk auto-accept percent through to
  // the same endpoint so the whole batch inherits a uniform threshold.
  const steamPriceOf = (si) => {
    const v = Math.round((parseFloat(si?.steamPrice) || 0) * 100) / 100;
    return v >= 0.01 && v <= 100000 ? v : 0;
  };
  // Not one that was listed on its own, or sold, since it was picked.
  const bulkRows = steamList.filter(si => bulkSelected.has(si.assetId) && !steamRowBlock(si));
  const bulkSteamRows = bulkRows.filter(si => steamPriceOf(si) > 0);
  const bulkSteam = bulkAtSteam && bulkSteamRows.length > 0;
  const bulkText = (si) => {
    if (bulkPrices[si.assetId] != null) return bulkPrices[si.assetId];
    if (bulkPrice || (bulkPrice != null && bulkRows.length === 1)) return bulkPrice;
    const v = priceAnchorFor(si, true).value;
    return v > 0 ? v.toFixed(2) : '';
  };
  // How many copies of a stack to list: one, until he asks for more.
  const bulkCopies = (si) => Math.min(Math.max(1, bulkCounts[si.assetId] || 1), bulkCopiesMax(si));
  const bulkUnits = (rows) => rows.flatMap(si => {
    const n = bulkCopies(si);
    return (n > 1 ? si.listableAssetIds.slice(0, n) : [si.assetId]).map(assetId => ({ si, assetId }));
  });
  const bulkCents = (si) => Math.round((parseMoneyInput(bulkText(si)) || 0) * 100) / 100;
  // One price for all of them, none changed on its own.
  const bulkShared = bulkRows.length === 1 || (!!bulkPrice && !bulkRows.some(si => bulkPrices[si.assetId] != null));
  // A box left empty leaves that skin out; it stays selected.
  const bulkPriced = bulkSteam ? bulkSteamRows : bulkRows.filter(si => bulkText(si).trim() !== '');
  const submitBulk = async () => {
    // At Steam prices, only the skins Steam has priced; the rest stay selected.
    const rows = bulkPriced;
    const units = bulkUnits(rows);
    const ids = units.map(u => u.assetId);
    const left = bulkRows.length - rows.length;
    if (bulkBusy || ids.length === 0) return;
    if (ids.length > 20) { toast('You can list up to 20 items at once.', 'warn'); return; }
    if (!bulkSteam) for (const si of rows) {
      const p = bulkCents(si);
      const wrong = moneyInputError(bulkText(si))
        || (!(p >= 0.01) ? 'Price must be at least $0.01.' : p > 100000 ? 'Price must not exceed $100,000.' : null);
      if (wrong) { toast(bulkShared ? wrong : `${si.name}: ${wrong}`, 'err'); return; }
    }
    const priceOf = bulkSteam ? steamPriceOf : bulkCents;
    const asks = units.map(u => priceOf(u.si));
    const p = asks[0];
    // Optional auto-accept percent, same 1..50 range as the single-list
    // form. Empty / 0 / out-of-range silently drops the opts field so
    // the backend treats it as "no auto-accept" (null).
    const opts = {};
    const rawBulkPct = (bulkAutoPct || '').trim();
    if (rawBulkPct) {
      const pct = Number(rawBulkPct);
      // 0 means off, as Help and the My Stall edit form say.
      if (!Number.isInteger(pct) || pct < 0 || pct > 50) {
        toast('Auto-accept discount must be a whole number from 1% to 50%.', 'err');
        return;
      }
      if (pct > 0) opts.maxDiscount = pct / 100;
    }
    const each = bulkSteam || !bulkShared;
    if (each) opts.prices = Object.fromEntries(units.map((u, i) => [u.assetId, asks[i]]));
    const at = bulkSteam ? 'at Steam prices' : each ? 'at the prices below' : `at ${fmtUsd(p)} each`;
    const low = rows.map(si => ({ si, price: priceOf(si), going: goingPrice(null, si.suggestedPrice, si.steamPrice) }))
      .filter(x => farBelow(x.price, x.going));
    if (!await askConfirm({
      title: `List ${ids.length} item${ids.length === 1 ? '' : 's'} ${at} (Buy Now)${opts.maxDiscount != null ? ` with ${Math.round(opts.maxDiscount * 100)}% auto-accept` : ''}?`,
      rows: each && rows.map(si => {
        const n = bulkCopies(si);
        return [n > 1 ? `${n} × ${si.name}` : si.name, fmtUsd(priceOf(si)) + (n > 1 ? ' each' : '')];
      }),
      body: (left > 0 ? `${left} without a ${bulkSteam ? 'Steam ' : ''}price ${left === 1 ? 'is' : 'are'} left out.\n\n` : '')
        + (low.length ? `Check the decimal point. Far below the going price:\n${low.map(x => `${x.si.name} at ${fmtUsd(x.price)} is ${farBelowWords(x.price, x.going, fmtUsd)}`).join('\n')}\n\n` : '')
        + 'You can change or cancel each listing in My Stall.',
      amount: { label: 'You receive if all sell, after the 2% fee', value: fmtUsd(sellerPayoutTotal(asks)) },
      confirmLabel: `List ${ids.length} item${ids.length === 1 ? '' : 's'}`, cancelLabel: 'Keep editing', danger: low.length > 0
    })) return;
    setBulkBusy(true);
    try {
      const { bulkListFromSteam } = await import('./api.js');
      const res = await bulkListFromSteam(ids, p, opts);
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || 'Bulk list failed', 'err');
        return;
      }
      if (!res) { toast('Bulk list failed — check your listings before trying again.', 'err'); return; }
      const ok = (res?.ok || []).length;
      const failed = (res?.failed || []).length;
      const atToast = bulkSteam ? 'at Steam prices' : each ? 'at your prices' : `at ${fmt(p)}`;
      const heldCount = (res?.ok || []).filter(r => r && (r.status === 'PENDING_ESCROW' || r.escrowPending === true)).length;
      if (ok > 0) {
        // Keep the ones that failed, or were left out for having no Steam
        // price, selected so the seller can see and price them.
        const done = new Set((res?.ok || []).map(r => r && String(r.assetId)));
        setBulkSelected(prev => new Set([...prev].filter(id => !done.has(String(id)))));
        setBulkCounts({});
        setBulkAtSteam(false);
        // What he typed for one that failed stays with it: falling back to the
        // suggestion put a cheaper price on his next press of List. A price he
        // cleared stays cleared.
        setBulkPrices(Object.fromEntries(bulkRows
          .filter(si => !done.has(String(si.assetId)) && (bulkPrices[si.assetId] != null || bulkPrice))
          .map(si => [si.assetId, bulkText(si)])));
        setBulkPrice(null);
        await onRefresh();
        await loadSteam();
      }
      const live = (res?.ok || []).filter(r => r && r.hidden !== true);
      if (live.length > 0 && heldCount === 0) {
        const askOf = new Map(units.map((u, i) => [String(u.assetId), asks[i]]));
        setJustListed({ n: live.length, net: sellerPayoutTotal(live.map(r => askOf.get(String(r.assetId)) || 0)) });
      }
      if (heldCount > 0) {
        toast(`Reserved ${heldCount} item${heldCount === 1 ? '' : 's'} ${atToast}${failed ? ` · ${failed} failed` : ''} — accept the Steam trade offer from our bot and they go live automatically after a safety hold once we receive them.`, 'warn');
      } else if (ok > 0 && failed === 0 && res.ok.every(r => r && r.hidden === true)) {
        toast(`${ok} item${ok === 1 ? ' is' : 's are'} ready ${atToast}, but you're in Away Mode, so buyers can't see ${ok === 1 ? 'it' : 'them'} until you turn that off in My Stall.`, 'warn');
      } else if (failed === 0) {
        toast(`Listed ${ok} item${ok === 1 ? '' : 's'} ${atToast}.`, 'ok');
      } else {
        const nameOf = (f) => steamList.find(si => String(si.assetId) === String(f.assetId) || (si.assetIds || []).includes(String(f.assetId)))?.name || 'One item';
        toast(`Listed ${ok} · ${failed} failed. ${(res.failed || []).slice(0, 3)
          .map(f => `${nameOf(f)}: ${f.message || 'could not be listed'}`).join('. ')}${failed > 3 ? '…' : '.'}`,
          ok > 0 ? 'warn' : 'err');
      }
    } finally { setBulkBusy(false); }
  };
  const listedNote = justListed && h('div', { className: 'dk-note', role: 'status', 'data-testid': 'sell-just-listed' },
    h('span', { className: 'dk-grow' },
      h('strong', null, justListed.n === 1 ? 'Your item is on sale.' : `Your ${justListed.n} items are on sale.`),
      justListed.net > 0 ? ` You receive ${fmtUsd(justListed.net)} ${justListed.n === 1 ? 'when it sells' : 'if all sell'}, after the 2% fee.` : ''),
    h('a', { className: 'btn btn-ghost btn-sm', href: '/me/stall' }, 'My Stall'),
    h('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: (e) => shareOwnStall(me, e.currentTarget) }, 'Share stall'));
  return h(InfoModal, { title: 'Sell Items', onClose },
    h('div', { className: 'sell-source-tabs' },
      h('button', { className: `offer-tab ${source === 'steam' ? 'active' : ''}`, 'aria-pressed': source === 'steam', onClick: () => { sourceChosenRef.current = true; setSource('steam'); } },
        'Steam Inventory',
        // When Steam rate-limits us we don't actually know the inventory
        // count, so showing "0" misleadingly suggests the user is broke
        // or has a private inventory. Show an em-dash placeholder until
        // a real fetch lands. Tooltip explains why.
        steamData && h('span', {
          className: 'filter-count',
          title: steamData.blocked
            ? 'Count unavailable — Steam rate-limited our request'
            : (steamData.error || steamData.unreadable)
              ? "Count unavailable — couldn't read your Steam inventory"
              : null
        }, (steamData.blocked || steamData.error || steamData.unreadable) && steamList.length === 0 ? '—' : steamList.length)),
      h('button', { className: `offer-tab ${source === 'internal' ? 'active' : ''}`, 'aria-pressed': source === 'internal', onClick: () => { sourceChosenRef.current = true; setSource('internal'); } },
        'Platform Inventory', internal && h('span', { className: 'filter-count' }, internalList.length)),
      h('div', { className: 'dk-grow' }),
      // Price-freshness chip — quiet "Prices updated 23s ago" badge
      // so a seller can tell the suggested-price column on each row
      // hasn't gone stale. Compact variant (slim inline) so it
      // doesn't crowd the Sync Steam button next to it.
      h('div', {
        className: 'sell-fresh' }, h(PriceFreshnessChip, { compact: true })),
      source === 'steam' && h('button', {
        className: 'btn btn-ghost btn-sm',
        // aria-disabled keeps keyboard focus here while it syncs; resync's latch ignores clicks.
        'aria-disabled': syncing || undefined,
        onClick: resync
      },
        h(MaterialIcon, { name: syncing ? 'hourglass_top' : 'refresh', size: 14 }),
        syncing ? 'Syncing…' : 'Sync Steam'
      )
    ),
    // With the bot on, a Steam listing needs the seller's trade URL (the
    // server refuses with TRADE_URL_MISSING). Say so before he picks and
    // prices, with the buy side's banner and the server's own sentence.
    source === 'steam' && custody.known && custody.shortLabel === 'escrow-protected' &&
        me && !(me.tradeUrl && String(me.tradeUrl).trim()) && h('div', {
      'data-testid': 'sell-trade-url-needed',
      className: 'dk-note is-warn' },
      h('span', null,
        h('strong', null, 'Steam trade URL needed.'),
        ' Set your Steam trade URL in Profile before listing — our bot needs it to collect the item from you.'),
      h('a', {
        href: '/profile?set=trade-url',
        className: 'btn btn-accent btn-sm',
        onClick: (e) => { e.stopPropagation(); onClose && onClose(); }
      }, 'Open Profile')
    ),
    // With the bot on, listing from Steam is a deposit: say how it works
    // before he picks anything, in the same box the sell form uses for what
    // happens after it sells.
    source === 'steam' && custody.known && custody.shortLabel === 'escrow-protected' && h('div', {
      className: 'sell-obligations sell-deposit-steps', 'data-testid': 'sell-deposit-steps'},
      h('div', { className: 'sell-obligations-title' }, 'How a deposit works'),
      h('ol', { className: 'sell-obligations-list is-steps' },
        h('li', null, 'Pick a skin below and set your price.'),
        h('li', null, `Accept the Steam trade offer from the ${BRAND.name} bot. It asks for that one skin and gives nothing in return.`),
        h('li', null, 'Your listing goes live automatically after a safety hold once the bot has it. Unsold skins can be withdrawn back to your Steam from My Stall at any time.'))
    ),

    source === 'steam' && steamData === null && h('div', { className: 'spinner' }),
    source === 'steam' && steamData && steamList.length === 0 && (() => {
      // ── Say which of the seven things actually happened ──────────────────
      // The server distinguishes private_profile / rate_limited / upstream_error
      // / malformed_response / network_error / empty_or_wrong_context and sends
      // `reason`, `unreadable` and a remedy sentence in `message`. This block
      // used to read NONE of them: it branched on `error` and `blocked` only,
      // so every server-diagnosed cause collapsed back into one of two strings.
      //
      // Worst case, and the reason this matters: a private profile trips the
      // negative cache, so the server sets `blocked` as well as
      // reason='private_profile'. Checking `blocked` first told that seller
      // "try again in ~5 minutes" — advice that can never come true, because
      // no amount of waiting makes a private inventory readable.
      //
      // `unreadable` is the load-bearing flag: true means we could not get an
      // answer, and we must NOT tell the seller he owns nothing.
      const reason     = steamData?.reason;
      const unreadable = steamData?.unreadable === true;
      const serverMsg  = steamData?.message;
      const isPrivate  = reason === 'private_profile';
      const isThrottled = reason === 'rate_limited' || (!reason && steamData?.blocked);
      // A connection error OR anything the server marked unreadable.
      const couldNotRead = !!steamData?.error || unreadable;

      const icon = steamData?.error || (unreadable && !isThrottled && !isPrivate)
        ? 'cloud_off'
        : isThrottled ? 'hourglass_top'
        : isPrivate   ? 'lock'
        : 'inbox';

      const title = steamData?.error
        ? "Couldn't load your Steam inventory"
        : isPrivate    ? 'Your Steam inventory is private'
        : isThrottled  ? 'Steam is rate-limiting our requests'
        : unreadable   ? "We couldn't read your Steam inventory"
        : 'No s&box items in your Steam inventory';

      // Prefer the server's sentence — it names the actual remedy. Fall back
      // to local copy only when the server said nothing specific.
      const detail = steamData?.error
        ? "We couldn't reach the inventory service — this is a connection problem, not an empty inventory. Re-sync to try again."
        : serverMsg
          ? (isThrottled && steamData?.retryInSec
              ? `${serverMsg} (about ${Math.max(1, Math.ceil(Number(steamData.retryInSec) / 60))} minute${Math.max(1, Math.ceil(Number(steamData.retryInSec) / 60)) === 1 ? '' : 's'}.) Your previously-synced inventory still works for listing.`
              : serverMsg)
          : couldNotRead
            ? "We couldn't read your inventory from Steam, so we don't yet know what you own. This is not the same as owning nothing — please try again."
            : "Either your Steam inventory is set to Private, or there are no s&box cosmetics in it. If the inventory is public and you still see this, sync again.";

      // A failed read is an error, not an empty state: announce it.
      return h('div', { className: 'empty-inline empty-state', role: couldNotRead ? 'alert' : undefined },
      h('div', { className: 'empty-icon empty-state-icon' },
        h(MaterialIcon, { name: icon, size: 38 })),
      h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
        title),
      h('div', { className: 'empty-state-sub' },
        detail),
      // Batch 831 — actionable empty-state. Two real CTAs instead of
      // one "Sync Steam" hint buried at the bottom of the page:
      // 1) Direct link to Steam's privacy settings so a user who
      //    shrugs at "is private" knows where to fix it.
      // 2) Sync button right here so they don't have to scroll back
      //    up to the toolbar's Sync Steam affordance.
      h('div', {
        className: 'empty-state-actions' },
        h('button', {
          className: 'btn btn-accent',
          'aria-disabled': syncing || undefined,
          // A sync that finds items swaps this card for the grid; keep focus on the Steam Inventory tab, not <body>.
          onClick: (e) => { focusPastOnUnmount(e.currentTarget, '.sell-source-tabs .offer-tab[aria-pressed="true"]'); resync(); }},
          h(MaterialIcon, { name: syncing ? 'hourglass_top' : 'refresh', size: 14 }),
          syncing ? 'Syncing…' : 'Re-sync now'
        ),
        // Privacy-settings link is only relevant to the "private inventory"
        // empty state — hide it on a connection error, where it would
        // misdirect the user away from the real fix (Re-sync / retry).
        // Nor on a Steam outage, a throttle or an unreadable reply.
        !steamData?.error && (isPrivate || !couldNotRead) && !isThrottled && h('a', {
          className: 'btn btn-ghost',
          href: 'https://steamcommunity.com/my/edit/settings',
          target: '_blank',
          rel: 'noopener noreferrer',
          title: "Opens Steam's privacy settings. Set Inventory → Public, then click Re-sync."
        },
          'Open Steam privacy settings',
          h(MaterialIcon, { name: 'open_in_new', size: 14 })
        ),
        // A genuinely empty inventory (read fine, nothing in it) gets the
        // way forward CS.Deals gives: go buy something. Not on a fault,
        // a private profile or a throttle, where re-syncing is the fix.
        !steamData?.error && !couldNotRead && !isPrivate && !isThrottled && h('a', {
          className: 'btn btn-ghost',
          href: '/market',
          'data-testid': 'sell-empty-market'}, 'Browse the market')
      )
    );
    })(),
    source === 'steam' && steamData && steamList.length > 0 && (() => {
      // Apply filter chips + name search before rendering. Rarity chips
      // derived from whatever rarities the user's inventory actually
      // contains so we don't dangle empty buttons.
      const q = sellSearch.trim().toLowerCase();
      const filtered = steamList.filter(si => {
        if (sellRarityFilter !== 'All' && (si.rarity || 'Standard') !== sellRarityFilter) return false;
        if (q && !(si.name || '').toLowerCase().includes(q)) return false;
        return true;
      });
      const rarities = Array.from(new Set(steamList.map(s => s.rarity || 'Standard'))).sort();
      return h('div', null,
        // Incomplete-list warning. The server caps the Steam fetch at 500
        // assets and does not paginate, so a large inventory arrives short.
        // Without this the missing items are indistinguishable from items the
        // seller does not own — a silent wrong answer on a successful 200.
        steamData?.truncated && h('div', {
          className: 'dk-note is-warn' },
          h(MaterialIcon, { name: 'warning', size: 16 }),
          h('span', null, steamData.truncationMessage ||
            `Showing ${steamData.shownCount} of ${steamData.totalInventoryCount} items — this list is incomplete.`)
        ),
        // Summary chips: tradable / matched / new + estimated floor value
        // + liquid-value (what the tradable subset would fetch right now
        // if every match-ready row were quick-sold at its top buy order).
        (() => {
          // Stack-aware totals. Each row from the server may now
          // represent N physical assets (`quantity` field, defaulting
          // to 1 for rows from older payloads). All summary chips below
          // multiply by `qty` so a stack of 50 Lunar Trousers counts
          // as 50 toward "total"/"tradable" and 50 × suggestedPrice
          // toward est. value — not 1×, which is what the pre-stack
          // implementation reported.
          const qty = (s) => Number(s.quantity) > 0 ? Number(s.quantity) : 1;
          const totalAssets = steamList.reduce((a, s) => a + qty(s), 0);
          const lockedAssets = steamList.filter(s => !s.tradable).reduce((a, s) => a + qty(s), 0);
          // ── "tradable" was not the question he is asking ─────────────────
          // This chip counted every Steam-tradable copy, listed or not. A
          // seller holding fifty Lunar Trousers with forty already on sale
          // read "50 tradable · $500 est. value" — two numbers describing an
          // inventory he cannot sell, in the strip he reads FIRST, above a
          // grid that (now) tells him the truth item by item. The summary
          // was the last place still making the old claim.
          //
          // `listableQuantity` comes from the server and is already
          // "tradable AND not already listed". Older payloads (and anything
          // cached from before that deploy) do not carry it, so fall back to
          // the tradable count, which is all this UI ever had.
          const copiesListable = (s) => Number.isFinite(Number(s.listableQuantity))
            ? Number(s.listableQuantity)
            : (s.tradable ? qty(s) : 0);
          const listableAssets = steamList.reduce((a, s) => a + copiesListable(s), 0);
          const listedAssets   = steamList.reduce((a, s) => a + (Number(s.listedCount) || 0), 0);
          // Floor-sum across catalogued items (uncatalogued rows have
          // no reference price so they don't contribute). Only counts
          // tradable items — a locked inventory row is unsellable so
          // including it in the value would overpromise. Multiplied by
          // quantity now that one row can represent a stack.
          // ...and over the copies he can still LIST, not every tradable
          // copy. Counting the forty already on sale here quotes their value
          // to him twice: once in this estimate and once in My Stall.
          const estValue = steamList
            .filter(s => s.catalogueId)
            .reduce((acc, s) => acc + (parseFloat(s.suggestedPrice) || 0) * copiesListable(s), 0);
          const estNet = sellerPayoutTotal(steamList.filter(s => s.catalogueId)
            .flatMap(s => Array(Math.max(0, copiesListable(s))).fill(parseFloat(s.suggestedPrice) || 0)));
          // Liquid-value — sum of bestBid across tradable items that
          // have a standing buy order. This is the exact wallet credit
          // the seller would realise if they hit Quick Sell on every
          // liquid row right now. Note we do NOT multiply by qty here:
          // the standing buy order's bestBid only buys ONE copy at that
          // price (the rest of the stack would have to fall through to
          // the next price level), so the realisable liquid value of
          // a stack of N is bounded by the buy-order book depth, not
          // N × bestBid. Keep the conservative one-per-row sum.
          const cataloguedRows = steamList.filter(s => s.catalogueId).length;
          const newRows = steamList.length - cataloguedRows;
          const listableRows = steamList.filter(s => copiesListable(s) > 0).length;
          const steamPriced = steamList.filter(s => copiesListable(s) > 0 && parseFloat(s.steamPrice) > 0);
          const steamPricedRows = steamPriced.length;
          const steamWorth = steamPriced.reduce((acc, s) => acc + parseFloat(s.steamPrice) * copiesListable(s), 0);
          let liquidValue = 0;
          let liquidCount = 0;
          steamList.forEach(s => {
            // Only rows with a copy left to sell get a Quick Sell button,
            // so only those count toward "liquid now".
            if (copiesListable(s) <= 0 || !s.catalogueId) return;
            const d = inventoryBuyOrderDemand[String(s.catalogueId)];
            const best = d && parseFloat(d.bestBid);
            if (Number.isFinite(best) && best > 0) {
              liquidValue += best;
              liquidCount++;
            }
          });
          return h('div', { className: 'sell-summary' },
            h('div', { className: 'sell-summary-chip' },
              h('span', { className: 'sell-summary-num' }, totalAssets), ' total'),
            h('div', {
              className: 'sell-summary-chip ok',
              'data-testid': 'sell-summary-listable',
              title: 'Copies you can put up for sale right now: tradable on Steam and not already listed here.'
            }, h('span', { className: 'sell-summary-num' }, listableAssets), ' can list now'),
            // Only when there is something to say. A seller with nothing on
            // sale does not need a zero, but a seller with forty on sale
            // needs to know why "can list now" is smaller than "total".
            listedAssets > 0 && h('div', {
              className: 'sell-summary-chip accent',
              'data-testid': 'sell-summary-listed',
              title: 'Copies already on sale here. Reprice or cancel them in My Stall.'
            }, h('span', { className: 'sell-summary-num' }, listedAssets), ' already listed'),
            // A zero here is noise ("0 locked"), so these three only show
            // when they have something to count.
            lockedAssets > 0 && h('div', { className: 'sell-summary-chip warn' },
              h('span', { className: 'sell-summary-num' }, lockedAssets), ' locked'),
            cataloguedRows > 0 && h('div', { className: 'sell-summary-chip accent' },
              h('span', { className: 'sell-summary-num' }, cataloguedRows), ' already in catalogue'),
            newRows > 0 && h('div', { className: 'sell-summary-chip' },
              h('span', { className: 'sell-summary-num' }, newRows), ` new to ${BRAND.name}`),
            // What the listable copies are worth on Steam. Only rows Steam
            // has actually priced count; a missing reference is never
            // estimated, and the chip says when it covers only some rows.
            steamPricedRows > 0 && h('div', {
              className: 'sell-summary-chip',
              'data-testid': 'sell-summary-steam-worth',
              title: 'Sum of the Steam Community Market reference price across the copies you can still list. Items Steam has not priced are left out, not guessed.'
            }, 'Worth about ', h('span', { className: 'sell-summary-num' }, stored('sb_privacy') === '1' ? '$•••••' : fmt(steamWorth)), ' on Steam',
              steamPricedRows < listableRows ? ` (${steamPricedRows} of ${listableRows} priced)` : ''),
            estValue > 0 && h('div', {
              className: 'sell-summary-chip accent',
              title: 'Sum of the floor price across the catalogued copies you can still list (stacks counted by quantity; copies already on sale are in My Stall, not here). A rough "what\'s this inventory worth?" number — actual sale prices can land above or below.'
            }, h('span', { className: 'sell-summary-num' }, stored('sb_privacy') === '1' ? '$•••••' : fmt(estValue)), ' est. value',
              stored('sb_privacy') !== '1' && `, ${fmt(estNet)} after the 2% fee`),
            liquidCount > 0 && h('div', {
              className: 'sell-summary-chip ok',
              title: `${liquidCount} stack${liquidCount === 1 ? ' has' : 's have'} a standing buy order — the total is the wallet credit if one copy of each were Quick Sold right now (before the 2% platform fee). Stacks of multiple copies may go further if buy-order depth allows.`
            }, h('span', { className: 'sell-summary-num' }, stored('sb_privacy') === '1' ? '$•••••' : fmt(liquidValue)), ' liquid now')
          );
        })(),
        // After several he is at the top of the page, after one back at the grid.
        justListed?.n > 1 && listedNote,
        // Bulk-list action bar (batch 370). Sticky at the top of the
        // inventory grid when at least one item is checked. Price applies
        // to every selected item as a flat BUY_NOW listing. Hidden when
        // nothing is selected so the form stays clean for single-item use.
        bulkRows.length > 0 && h('div', {
          className: 'sell-bulk-bar inline-cta-row' },
          h('div', null,
            h('b', null, bulkRows.length),
            ' selected for bulk list',
            // What the price means for him, after the fee, before he lists.
            (() => {
              const asks = bulkUnits(bulkPriced).map(u => (bulkSteam ? steamPriceOf : bulkCents)(u.si)).filter(v => v >= 0.01);
              const left = bulkRows.length - bulkPriced.length;
              return asks.length > 0 && h('div', { className: 'dk-sub', 'data-testid': 'bulk-payout' },
                bulkSteam ? `${fmtUsd(asks.reduce((a, v) => a + v, 0))} on Steam. ` : '',
                `You receive ${fmtUsd(sellerPayoutTotal(asks))} if all sell, after the 2% fee.`,
                left > 0 ? ` ${left} ${left === 1 ? 'has' : 'have'} no ${bulkSteam ? 'Steam ' : ''}price and will be left out.` : '');
            })()),
          bulkSteamRows.length > 0 && h('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            'aria-pressed': bulkSteam,
            'data-testid': 'bulk-steam-prices',
            onClick: () => setBulkAtSteam(v => !v)
          }, bulkSteam ? 'Set my own prices' : 'Use Steam prices'),
          !bulkSteam && h('span', { className: 'dk-label' }, bulkRows.length > 1 ? 'Same price for all (USD)' : 'Price (USD)'),
          !bulkSteam && h('input', {
            className: 'wallet-amount-input is-price',
            type: 'text', min: '0', max: '100000', step: '0.01',
            inputMode: 'decimal',
            'aria-label': 'Bulk list price in USD',
            placeholder: bulkRows.length > 1 ? 'Optional' : 'Set price',
            value: bulkRows.length === 1 ? bulkText(bulkRows[0]) : bulkPrice || '',
            onChange: e => { setBulkPrice(e.target.value); setBulkPrices({}); }
          }),
          // Batch 648 — bulk auto-accept percent. Compact 60px input so it
          // fits inline with the Price field; empty = no auto-accept.
          h('span', { className: 'dk-label' }, 'Auto-accept'),
          h('input', {
            className: 'wallet-amount-input is-pct',
            type: 'number', min: '0', max: '50', step: '1',
            inputMode: 'numeric',
            'aria-label': 'Bulk auto-accept percent',
            placeholder: '%',
            value: bulkAutoPct,
            onChange: e => setBulkAutoPct(e.target.value),
            title: 'Optional: auto-accept offers within this % of the bulk price. Empty = manual review for every offer.'
          }),
          h('button', {
            className: 'btn btn-accent',
            disabled: bulkPriced.length === 0,
            // aria-disabled keeps focus here for a refusal; submitBulk ignores clicks while busy.
            'aria-disabled': bulkBusy || undefined,
            onClick: submitBulk
          }, bulkBusy ? 'Listing…' : bulkSteam ? `List ${bulkUnits(bulkSteamRows).length} at Steam prices`
            : bulkShared && bulkPriced.length ? `List ${bulkUnits(bulkPriced).length} @ ${fmtUsd(bulkCents(bulkPriced[0]))}`
            : `List ${bulkUnits(bulkPriced).length} item${bulkUnits(bulkPriced).length === 1 ? '' : 's'}`),
          h('button', {
            className: 'btn btn-ghost',
            // The bar goes away with the selection; keep focus in the picker.
            onClick: (e) => {
              const box = e.currentTarget.closest('.sell-bulk-bar')?.parentElement;
              setBulkSelected(new Set()); setBulkCounts({}); setBulkPrice(null); setBulkPrices({}); setBulkAutoPct(''); setBulkAtSteam(false);
              box?.querySelector('.sell-filter-bar input, .inventory-grid input[type="checkbox"]')?.focus();
            }
          }, 'Clear'),
          bulkRows.some(si => bulkCopiesMax(si) > 1) && h('div', { className: 'sell-bulk-prices', role: 'group', 'aria-label': 'Copies of each item' },
            bulkRows.filter(si => bulkCopiesMax(si) > 1).map(si => h('label', { key: si.assetId },
              h('span', null, `Copies of ${si.name} (${si.listableQuantity} to list)`),
              h('input', {
                className: 'wallet-amount-input is-pct', type: 'number', inputMode: 'numeric', min: 1, max: bulkCopiesMax(si), step: 1,
                value: bulkCounts[si.assetId] ?? 1,
                onChange: e => {
                  const n = e.target.value === '' ? '' : Math.min(Math.max(1, Math.floor(Number(e.target.value)) || 1), bulkCopiesMax(si));
                  setBulkCounts(o => ({ ...o, [si.assetId]: n }));
                }
              })))),
          !bulkSteam && bulkRows.length > 1 && h('div', { className: 'sell-bulk-prices', role: 'group', 'aria-label': 'Price of each item' },
            bulkRows.map(si => h('label', { key: si.assetId },
              h('span', null, si.name),
              h('input', {
                className: 'wallet-amount-input', type: 'text', inputMode: 'decimal',
                'aria-label': `Price for ${si.name} in USD`,
                placeholder: 'No price',
                value: bulkText(si),
                onChange: e => { const v = e.target.value; setBulkPrices(o => ({ ...o, [si.assetId]: v })); }
              }))))
        ),
        // Filter bar — rarity chips + free-text search. Hides when the
        // inventory has <=6 items because the chips add noise for free.
        // Also while a filter is on (a /sell?q= deep link, or a chip picked on
        // the other tab), or its Clear button is gone and the items stay hidden.
        (steamList.length > 6 || sellRarityFilter !== 'All' || sellSearch) && h('div', { className: 'sell-filter-bar' },
          h('div', { role: 'group', 'aria-label': 'Rarity', className: 'dk-chips' },
          h('button', {
            className: `wallet-tx-filter-chip ${sellRarityFilter === 'All' ? 'active' : ''}`,
            'aria-pressed': sellRarityFilter === 'All',
            onClick: () => setSellRarityFilter('All')
          }, `All · ${steamList.length}`),
          rarities.map(r => h('button', {
            key: r,
            className: `wallet-tx-filter-chip ${sellRarityFilter === r ? 'active' : ''}`,
            'aria-pressed': sellRarityFilter === r,
            onClick: () => setSellRarityFilter(r)
          }, `${r === 'Off-Market' ? 'Scarce' : r} · ${steamList.filter(s => (s.rarity || 'Standard') === r).length}`))),
          (() => {
            const rows = filtered.filter(si => !steamRowBlock(si));
            return rows.length > 1 && h('button', {
              type: 'button', className: 'btn btn-ghost btn-sm', 'data-testid': 'bulk-select-more',
              title: 'Select items to list together, up to 20 at a time',
              onClick: () => selectMore(rows)
            }, `Select ${Math.min(20, rows.length)} to list`);
          })(),
          h('input', {
            className: 'sell-filter-search',
            placeholder: 'Search items…',
            'aria-label': 'Search your inventory',
            value: sellSearch,
            onChange: e => setSellSearch(e.target.value)
          }),
          (sellRarityFilter !== 'All' || sellSearch) && h('button', {
            className: 'btn btn-ghost btn-sm',
            // The button goes away with the filter; keep focus in the search box.
            onClick: (e) => { setSellRarityFilter('All'); setSellSearch(''); e.currentTarget.parentElement.querySelector('input')?.focus(); }
          }, 'Clear')
        ),
        justListed?.n === 1 && listedNote,
        filtered.length === 0
          ? h('div', { className: 'empty-inline' },
              h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
                'No Steam items match this filter.'))
          : h('div', { className: 'inventory-grid' },
        filtered.map(si => h('div', {
          key: si.assetId,
          // `block` is null, 'NOT_TRADABLE' or 'ALREADY_LISTED'. A row whose
          // every copy is already on sale now LOOKS unavailable, instead of
          // looking identical to a listable one and failing on submit.
          className: `inventory-item ${steamRowBlock(si) ? 'disabled' : ''} ${bulkSelected.has(si.assetId) ? 'bulk-selected' : ''}`,
          // A blocked row is not a button. It used to be one: `role="button"`
          // with `aria-disabled="true"` and a live onClick, which told
          // assistive tech the control was unavailable while sighted users
          // could click it into a form that could only fail. Now it carries
          // no button semantics at all, and the reason plus the way out are
          // ON the card — nothing to click, nothing to find out the hard way.
          // The card stays clickable with the mouse, but its button for
          // keyboards and screen readers is the item name below: a card
          // with role="button" around the bulk checkbox and Quick Sell
          // nested buttons inside a button.
          onClick: steamRowBlock(si) ? undefined : () => startPickSteam(si),
          // A name on a plain div is dropped by screen readers; the blocked
          // card is a named group so its reason (and unlock date) is read.
          role: steamRowBlock(si) ? 'group' : undefined,
          'aria-label': !steamRowBlock(si)
            ? null
            : steamRowBlock(si) === 'ALREADY_LISTED'
              ? `${si.name} — already listed, not available to list again`
              : steamRowBlock(si) === 'ALREADY_SOLD'
                ? `${si.name} — already sold, waiting to be sent`
              : steamTradeLock(si)
                ? `${si.name} — trade-locked on Steam until ${steamTradeLock(si).on}`
                : `${si.name} — not tradable on Steam right now`
        },
          // Bulk-select checkbox (batch 370) — absolute positioned in the
          // top-left. stopPropagation so clicking the checkbox doesn't
          // also trigger the per-row Pick flow.
          // Not offered on a row with no listable copy: bulk-listing it
          // would send an assetId the server is going to refuse, and the
          // failure would arrive as one line in a "Listed 4 · 1 failed"
          // toast with a code in it.
          !steamRowBlock(si) && h('label', {
            className: 'sell-bulk-check',
            title: 'Select for bulk-list',
            // The label forwards its click to the checkbox, whose change
            // does the toggle; the box used to be display:none, so the
            // keyboard could not reach bulk select at all.
            onClick: e => e.stopPropagation()
          },
            h('input', {
              type: 'checkbox',
              checked: bulkSelected.has(si.assetId),
              onChange: () => toggleBulk(si.assetId),
              onClick: e => e.stopPropagation(),
              'aria-label': `Select ${si.name} for bulk listing`,
              // Visually hidden, still focusable.
              className: 'visually-hidden' }),
            bulkSelected.has(si.assetId) && h('span', null, '✓')
          ),
          !si.catalogueId && h('div', { className: 'inventory-new-badge' }, 'New'),
          // Stack-quantity badge — surfaces when one Steam descriptor
          // represents N physical copies (e.g. 50× Lunar Trousers). The
          // ×N pill lives in the top-right corner so it doesn't clash
          // with the bulk-select checkbox (top-left) or the NEW badge
          // (which the existing CSS positions). Hidden for singletons
          // so single-copy items look identical to the pre-stacking UI.
          // Below the NEW badge when both show; they used to sit on top of
          // each other in the same corner.
          (Number(si.quantity) || 1) > 1 && h('div', {
            className: 'sell-qty',
            title: `You have ${si.quantity} copies of this item. Select it to choose how many to list at once, up to 20.`
          }, '×', si.quantity),
          h('div', { className: 'inventory-thumb plate' },
            // Wrap the Steam-shape record into the shape ItemImage expects so it
            // gets the same lazy-load + poster-fallback treatment as every other
            // thumbnail. If Steam's CDN 404s we end up with a category glyph
            // instead of a broken-image icon.
            h(ItemImage, { item: { imageUrl: si.imageUrl || si.iconUrl, name: si.name, category: si.category, iconEmoji: '—' }, variant: 'card' })
          ),
          steamRowBlock(si)
            // title: the card cuts a long name with an ellipsis.
            ? h('div', { className: 'inventory-name', title: si.name }, si.name)
            : h('button', {
                type: 'button',
                className: 'inventory-name',
                title: si.name,
                'aria-label': `List ${si.name} for sale${bulkSelected.has(si.assetId) ? ' (selected for bulk)' : ''}`,
                onClick: e => { e.stopPropagation(); startPickSteam(si); }
              }, si.name),
          h('div', { className: 'inventory-floor' }, (si.catalogueId && parseFloat(si.suggestedPrice) > 0) ? 'Floor ' + fmt(si.suggestedPrice)
            : steamPriceOf(si) > 0 ? 'Steam ' + fmt(si.steamPrice) : 'Set your price'),
          // Batch 551 — buy-order demand chip. When a standing buy order
          // exists at >= floor, highlight that price so the seller can
          // instantly match it instead of undercutting the floor. Uses
          // the accent-colored "🎯" so the eye lands on it without
          // drowning out the grid.
          (() => {
            const d = si.catalogueId && inventoryBuyOrderDemand[String(si.catalogueId)];
            if (!d || !d.bestBid) return null;
            const best = parseFloat(d.bestBid);
            if (!Number.isFinite(best) || best <= 0) return null;
            return h('div', {
              className: 'inventory-bid',
              title: `${d.count} buyer${d.count === 1 ? '' : 's'} want this — list at ${fmt(best)} or below to auto-fill`
            }, 'Top buy order · ', fmt(best));
          })(),
          // Quick-Sell button — only on rows where a standing buy order
          // is actually match-ready AND the item is Steam-tradable (a
          // non-tradable Steam item can't reach the buyer even if listed,
          // so surfacing Quick Sell would be a false promise). One click
          // → listing created at bestBid → BuyOrderService.tryMatch fires
          // on the next sweep → wallet credit lands without the seller
          // ever opening the pricing form.
          (() => {
            // Same false promise if every copy is already listed: the click
            // would POST an assetId the server refuses, and the seller would
            // get "Could not quick-sell" with no reason he can act on.
            if (steamRowBlock(si)) return null;
            const d = si.catalogueId && inventoryBuyOrderDemand[String(si.catalogueId)];
            if (!d || !d.bestBid) return null;
            const best = parseFloat(d.bestBid);
            if (!Number.isFinite(best) || best <= 0) return null;
            const key = `steam:${si.assetId}`;
            const busyThis = quickSellBusy === key;
            return h(React.Fragment, null, h('button', {
              className: 'btn btn-accent btn-sm',
              'aria-disabled': !!quickSellBusy || undefined,
              title: `List at ${fmt(best)} to sell to the open buy order within a few minutes`,
              onClick: e => { e.stopPropagation(); quickSell('steam', si, best); }
            }, busyThis ? 'Listing…' : `Quick Sell · ${fmt(best)}`), h('div', { className: 'dk-sub' }, 'You receive ', fmt(sellerPayout(best))));
          })(),
          // The two blocked states, and the partially-listed one. Previously
          // only "NOT TRADABLE" existed, so a copy that could not be listed
          // because it was ALREADY listed looked exactly like one that could.
          // With Steam's unlock date, the label counts the days down, the
          // way trade sites badge locked items; without one it stays as is.
          steamRowBlock(si) === 'NOT_TRADABLE' && (() => {
            const lock = steamTradeLock(si);
            return h('div', {
              className: 'inventory-state' + (lock ? ' sell-trade-lock' : ''),
              title: lock ? `Steam lets this item move on ${lock.on}` : undefined
            }, lock ? `TRADE LOCK · ${lock.days} DAY${lock.days === 1 ? '' : 'S'}` : 'NOT TRADABLE');
          })(),
          steamRowBlock(si) === 'ALREADY_LISTED' &&
            h('div', {
              className: 'inventory-state',
              title: 'Already on sale — reprice or cancel it in My Stall'
            }, (si.quantity || 1) > 1 ? `ALL ${si.quantity} LISTED` : 'ALREADY LISTED'),
          steamRowBlock(si) === 'ALREADY_SOLD' &&
            h('div', {
              className: 'inventory-state',
              title: 'You sold this item and still have to send it'
            }, 'SOLD · SEND IT'),
          steamRowBlock(si) === 'ALREADY_SOLD' &&
            h('a', {
              href: '/profile/trades',
              className: 'inventory-link',
              onClick: (e) => { e.stopPropagation(); followInternalLink(e); }
            }, 'View trades'),
          // The way out, on the card, because the card is no longer clickable.
          steamRowBlock(si) === 'ALREADY_LISTED' &&
            h('a', {
              href: '/me/stall',
              className: 'inventory-link',
              onClick: (e) => { e.stopPropagation(); followInternalLink(e); }
            }, 'Manage in My Stall'),
          !steamRowBlock(si) && si.listedCount > 0 &&
            h('div', {
              className: 'inventory-state is-ok',
              title: `${si.listedCount} of your ${si.quantity} copies are on sale; ${si.listableQuantity} can still be listed`
            }, `${si.listedCount} OF ${si.quantity} LISTED`)
        ))
      )
      );
    })(),

    // Announced like the Steam-inventory read error on the tab beside it.
    source === 'internal' && steamEmptyNote && steamList.length === 0 && h('div', { className: 'dk-note' },
      h('span', null, steamEmptyNote)),
    source === 'internal' && internalErr && h(LoadFailed, { title: "Couldn't load your platform inventory",
        text: "Your items are safe. Check your connection and try again.",
        onRetry: (e) => { focusPastOnUnmount(e.currentTarget, '.sell-source-tabs .offer-tab[aria-pressed="true"]'); setInternalErr(false); loadInternal(); } }),
    source === 'internal' && !internalErr && internal === null && h('div', { className: 'spinner' }),
    source === 'internal' && internal && internalList.length === 0 && h('div', { className: 'empty-inline empty-state' },
      h('div', { className: 'empty-icon empty-state-icon' }, h(MaterialIcon, { name: 'inbox', size: 38 })),
      h('div', { className: 'empty-state-title' }, 'Platform inventory empty'),
      h('div', { className: 'empty-state-sub' },
        `Items you buy on ${BRAND.name} appear here. You can relist any of them at a new price.`)
    ),
    // Batch 1006 — overflow banner when the server caps the payload at
    // 500 rows. Harmless for typical users (internalTotal == internalList.length);
    // only surfaces once a power-user crosses the cap. Uses the total
    // reported by the server's X-Total-Count header, not the trimmed
    // length, so "Showing most recent 500 of 742" renders accurately.
    source === 'internal' && internalTotal != null && internalList.length > 0
      && internalTotal > internalList.length && h('div', {
        className: 'dk-note',
        title: `Only the newest 500 items are shown. The rest are safe in your inventory.`
      },
        h('span', null,
          'Showing most recent ',
          h('strong', null, internalList.length),
          ' of ',
          h('strong', null, internalTotal),
          ' inventory items.')
      ),
    source === 'internal' && internalList.length > 0 && (() => {
      // Match the Steam-inventory tab: filter chips for rarity + a
      // name search. A heavy buyer who's accumulated dozens of items
      // shouldn't have to eyeball the grid to find one specific hat.
      // Share state with the Steam tab so flipping between the two
      // preserves the filter intent.
      const rarities = Array.from(new Set(
        internalList.map(l => l.item?.rarity || 'Standard')
      )).sort();
      const q = sellSearch.trim().toLowerCase();
      const filtered = internalList.filter(l => {
        if (sellRarityFilter !== 'All' && (l.item?.rarity || 'Standard') !== sellRarityFilter) return false;
        if (!q) return true;
        return (l.item?.name || '').toLowerCase().includes(q);
      });
      // Value summary — same shape as the Steam tab so flipping between
      // them doesn't lose the "what's this inventory worth?" anchor.
      // Platform-inventory rows always have a catalogue id + floor, so
      // estValue is unconditional (vs. Steam where we filter on
      // catalogueId to skip uncatalogued rows). Liquid value uses the
      // same buy-order demand map that powers the per-row chips.
      //
      // A row's market value is the LIVE floor (lowest active listing)
      // when the item has listings, else the Steam Market reference
      // price. Treating a 0 floor (no current listings) as a literal
      // $0 made a $76 helmet read "Floor $0.00" and crushed the est-
      // value total to a few dollars even when the inventory held
      // $100+ of items. Fall back to steamPrice so the grid shows a
      // real, non-misleading number, and tag whether it's a live floor
      // or a reference estimate so the per-row label reads "Floor" vs
      // "Est." instead of an alarming zero.
      const rowValue = (it) => {
        const f = sellFloor(it);
        if (f > 0) return { v: f, kind: 'floor' };
        // The last known Steam price, however old: this is an estimate, not a
        // "% below Steam" claim, and a pause in Steam's answers must not make
        // the inventory look worthless.
        const s = parseFloat(it?.steamPrice ?? it?.steamReference);
        if (Number.isFinite(s) && s > 0) return { v: s, kind: 'est' };
        return { v: 0, kind: 'none' };
      };
      const intEstValue = internalList.reduce((acc, l) => acc + rowValue(l?.item).v, 0);
      let intLiquidValue = 0;
      let intLiquidCount = 0;
      internalList.forEach(l => {
        const id = l?.item?.id;
        if (!id) return;
        const d = inventoryBuyOrderDemand[String(id)];
        const best = d && parseFloat(d.bestBid);
        if (Number.isFinite(best) && best > 0) {
          intLiquidValue += best;
          intLiquidCount++;
        }
      });
      return h('div', null,
        // Summary strip — parity with the Steam tab (batch 634).
        h('div', { className: 'sell-summary' },
          h('div', { className: 'sell-summary-chip' },
            h('span', { className: 'sell-summary-num' }, internalList.length), ' total'),
          intEstValue > 0 && h('div', {
            className: 'sell-summary-chip accent',
            title: 'Approximate market value across every platform-inventory item — the live floor price where the item has active listings, otherwise the last known Steam Market price. Actual sale prices can land above or below.'
          }, h('span', { className: 'sell-summary-num' }, stored('sb_privacy') === '1' ? '$•••••' : fmt(intEstValue)), ' est. value'),
          intLiquidCount > 0 && h('div', {
            className: 'sell-summary-chip ok',
            title: `${intLiquidCount} item${intLiquidCount === 1 ? ' has' : 's have'} a standing buy order — the total is the exact wallet credit if every row were Quick Sold right now (before the 2% platform fee).`
          }, h('span', { className: 'sell-summary-num' }, stored('sb_privacy') === '1' ? '$•••••' : fmt(intLiquidValue)), ' liquid now')
        ),
        (rarities.length > 1 || internalList.length > 6 || sellRarityFilter !== 'All' || sellSearch) && h('div', { className: 'sell-filter-bar' },
          h('div', { role: 'group', 'aria-label': 'Rarity', className: 'dk-chips' },
          h('button', {
            className: `wallet-tx-filter-chip ${sellRarityFilter === 'All' ? 'active' : ''}`,
            'aria-pressed': sellRarityFilter === 'All',
            onClick: () => setSellRarityFilter('All')
          }, `All · ${internalList.length}`),
          rarities.map(r => h('button', {
            key: r,
            className: `wallet-tx-filter-chip ${sellRarityFilter === r ? 'active' : ''}`,
            'aria-pressed': sellRarityFilter === r,
            onClick: () => setSellRarityFilter(r)
          }, `${r === 'Off-Market' ? 'Scarce' : r} · ${internalList.filter(l => (l.item?.rarity || 'Standard') === r).length}`))),
          // The Steam tab's search box: a full row on a phone, where this one
          // was squeezed beside the rarity chips to about seven letters.
          h('input', {
            className: 'sell-filter-search',
            placeholder: 'Search items…',
            'aria-label': 'Filter your inventory',
            value: sellSearch,
            onChange: e => setSellSearch(e.target.value)
          }),
          (sellRarityFilter !== 'All' || sellSearch) && h('button', {
            className: 'btn btn-ghost btn-sm',
            // The button goes away with the filter; keep focus in the search box.
            onClick: (e) => { setSellRarityFilter('All'); setSellSearch(''); e.currentTarget.parentElement.querySelector('input')?.focus(); }
          }, 'Clear')
        ),
        filtered.length === 0
          ? h('div', { className: 'empty-inline' },
              h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
                'No platform-inventory items match this filter.'))
          : h('div', { className: 'inventory-grid' },
              filtered.map(l => h('div', {
                key: l.id, className: 'inventory-item', 'data-listing-id': l.id,
                // Mouse clicks anywhere on the card; the keyboard button is
                // the name, so Quick Sell is not a button inside a button.
                onClick: () => startPickInternal(l)
              },
                h('div', { className: 'inventory-thumb plate' }, h(ItemImage, { item: l.item || {}, variant: 'thumb' })),
                h('button', {
                  type: 'button',
                  className: 'inventory-name',
                  title: l.item?.name || 'Item',
                  'aria-label': (() => { const rv = rowValue(l.item); return `Relist ${l.item?.name || 'item'} (${rv.kind === 'floor' ? 'floor ' + fmt(rv.v) : rv.kind === 'est' ? 'est. ' + fmt(rv.v) : 'unpriced'})`; })(),
                  onClick: e => { e.stopPropagation(); startPickInternal(l); }
                }, l.item?.name || 'Item'),
                (() => {
                  // Live floor when listed; Steam reference price otherwise
                  // (never a bare "Floor $0.00" on a $76 item with no live
                  // listings). "Unpriced" only when neither is known.
                  const rv = rowValue(l.item);
                  return h('div', {
                    className: 'inventory-floor',
                    title: rv.kind === 'est'
                      ? `No active listings right now. ${steamPriceNote(l.item)}`
                      : rv.kind === 'none' ? 'No price reference available yet' : null
                  }, rv.kind === 'floor' ? 'Floor ' + fmt(rv.v)
                   : rv.kind === 'est'   ? 'Est. ' + fmt(rv.v)
                   : 'Unpriced');
                })(),
                // Batch 551 — buy-order demand chip on the internal
                // (platform) inventory grid, mirroring the Steam tab.
                // Relist-at-best-bid is the single fastest path to a
                // sale on a platform-owned item, so surface the signal
                // the moment the grid paints.
                (() => {
                  const d = l.item?.id && inventoryBuyOrderDemand[String(l.item.id)];
                  if (!d || !d.bestBid) return null;
                  const best = parseFloat(d.bestBid);
                  if (!Number.isFinite(best) || best <= 0) return null;
                  return h('div', {
                    className: 'inventory-bid',
                    title: `${d.count} buyer${d.count === 1 ? '' : 's'} want this — list at ${fmt(best)} or below to auto-fill`
                  }, 'Top buy order · ', fmt(best));
                })(),
                // Quick-Sell on the platform-inventory tab too. Mirrors the
                // Steam-tab button — relistItem takes the current listingId
                // instead of an assetId. No tradable check (platform items
                // are always deliverable — they live in the sboxmarket
                // inventory table, not Steam).
                (() => {
                  const d = l.item?.id && inventoryBuyOrderDemand[String(l.item.id)];
                  if (!d || !d.bestBid) return null;
                  const best = parseFloat(d.bestBid);
                  if (!Number.isFinite(best) || best <= 0) return null;
                  const key = `int:${l.id}`;
                  const busyThis = quickSellBusy === key;
                  return h(React.Fragment, null, h('button', {
                    className: 'btn btn-accent btn-sm',
                    'aria-disabled': !!quickSellBusy || undefined,
                    title: `List at ${fmt(best)} to sell to the open buy order within a few minutes`,
                    onClick: e => { e.stopPropagation(); quickSell('internal', l, best); }
                  }, busyThis ? 'Listing…' : `Quick Sell · ${fmt(best)}`), h('div', { className: 'dk-sub' }, 'You receive ', fmt(sellerPayout(best))));
                })()
              ))
            )
      );
    })()
  );
}

// ── My Stall ────────────────────────────────────────────────────
// Batch 876 — wrapper that handles the anon case BEFORE any hooks fire
// in the inner component. Moving the `if (!me)` check inside
// `MyStallModalInner` would violate React's rules-of-hooks because the
// inner body defines ~30 hooks and the early-return would skip them on
// anon. Direct-URL to /me/stall used to render a spinner indefinitely
// because the load() only fires when `me` is set.
// Where one bot trade offer is: done steps ticked, the current one lit,
// the rest dimmed. `active` is the index of the step in progress; a value
// past the last label means every step is done.
function BotOfferSteps({ labels, active }) {
  return h('ol', { className: 'bot-steps', 'aria-label': 'Trade progress' },
    labels.map((label, i) => h('li', {
      key: label,
      className: 'bot-step ' + (i < active ? 'is-done' : i === active ? 'is-active' : 'is-todo'),
      'aria-current': i === active ? 'step' : undefined
    },
      h('span', { className: 'bot-step-dot' }, i < active ? '✓' : String(i + 1)),
      h('span', { className: 'bot-step-label' }, label))));
}

// Panel icons drawn inline: the bundled icon font is a fixed subset.
function BotPanelIcon({ kind }) {
  const paths = {
    lock:   [h('rect', { key: 'b', x: 5, y: 11, width: 14, height: 10, rx: 2 }), h('path', { key: 's', d: 'M8 11V8a4 4 0 0 1 8 0v3' })],
    return: [h('path', { key: 'a', d: 'M9 14L4 9l5-5' }), h('path', { key: 'l', d: 'M4 9h10a6 6 0 0 1 0 12h-3' })],
    check:  [h('circle', { key: 'c', cx: 12, cy: 12, r: 9 }), h('path', { key: 't', d: 'M8 12.5l2.5 2.5L16 9.5' })]
  };
  return h('svg', {
    className: 'bot-offer-icon', width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true
  }, paths[kind]);
}

// The code our bot writes on its trade offer for this item. Matching it in
// Steam is how a seller tells our offer from an impersonator bot's.
// The stall panels explain the code in their tip line; the buyer's trade row
// has no tip, so it shows this sentence as text too (a phone never shows the
// tooltip).
// A code alone proves nothing: a script on a stolen Steam Web API key can
// read it off the real offer and copy it, so the note also names the sender.
const BOT_CODE_NOTE = "Our bot's trade offer message ends with this code. Accept an offer for this item only if it has this code and comes from our bot's Steam profile; decline any other.";
// SteamID64 of an individual account; anything else gets no link.
const BOT_STEAM_ID_RE = /^7656119\d{10}$/;
function BotSecurityCode({ code, botSteamId, botName }) {
  const id = typeof botSteamId === 'string' && BOT_STEAM_ID_RE.test(botSteamId) ? botSteamId : null;
  return h('div', {
    className: 'bot-code',
    title: BOT_CODE_NOTE
  },
    h('span', { className: 'bot-code-label' }, 'Offer code'),
    h('span', { className: 'bot-code-value' }, code),
    // Who the offer comes from, linked to the bot's Steam profile so the
    // user can match the sender. Shown only when the server knows it.
    id && h('span', { className: 'bot-code-label', 'data-testid': 'bot-code-from' },
      'From our bot: ',
      h('a', {
        className: 'bot-code-account',
        // The label above is uppercased; the bot's name keeps its own capitals.
        href: 'https://steamcommunity.com/profiles/' + id,
        target: '_blank',
        rel: 'noopener noreferrer'
      }, (typeof botName === 'string' && botName.trim()) ? botName.trim() : id)));
}

/** Copies of one stack a single bulk list can take; 1 when the server named none. */
const bulkCopiesMax = (si) => Math.max(1, Math.min(20, (si.listableAssetIds || []).length));

/** The listing just reserved on Sell: My Stall opens with the focus on its row. */
let arriveAtHeld = null;

/** Away-mode writes in flight (double-click latch on the My Stall switch). */
const awayInFlight = new Set();
export function MyStallModal(props) {
  if (!props.me) {
    return h(InfoModal, { title: 'My Stall', onClose: props.onClose },
      h(SignInNeededEmptyState, { what: 'and manage your stall' }));
  }
  return h(MyStallModalInner, props);
}

function MyStallModalInner({ onClose, me, onRefresh, initialTab }) {
  const [stall, setStall] = useState(null);
  // Listings waiting for the seller's skin to reach the bot (bot custody on).
  // They are not live and not in `stall`, so without this the seller had no
  // way to see them, or cancel one, until the 24h deposit timeout.
  const [held, setHeld] = useState([]);
  const [heldFailed, setHeldFailed] = useState(false);
  // Skins the bot holds for this seller and ones on their way back to Steam.
  const [botCustody, setBotCustody] = useState({ heldListingIds: [], returning: [] });
  // Listings whose cancel request is still out. The ✕ gave no sign of it on
  // a slow line, so a seller clicked again, confirmed again and got a red
  // "not active" error for every extra click after the first one landed.
  const cancellingRef = useRef(new Set());
  // A row that leaves the list (cancelled, or hidden/shown under a type
  // filter) took the focused button with it; hand focus to the same button
  // on the next row, else the selected tab.
  const leavingRowRef = useRef(null);
  const markLeaving = (id, kind) => {
    const row = document.querySelector(`.stall-row[data-listing-id="${id}"]`);
    const near = row && (row.nextElementSibling || row.previousElementSibling);
    leavingRowRef.current = { id, kind, near: near?.getAttribute('data-listing-id') || null };
  };
  const [cancellingIds, setCancellingIds] = useState([]);
  // Active-stall fetch failure (vs a genuinely-empty stall) so the modal can
  // show a retry card instead of spinning forever / claiming the seller's live
  // listings vanished — sibling of soldErr. (audit P2)
  const [stallErr, setStallErr] = useState(false);
  // True active-listing count on the server — feeds the MyStall Active
  // tab's "Showing most recent 500 of N" overflow banner when a
  // prolific seller crosses the 500-row display cap (batch 1033).
  const [stallTotal, setStallTotal] = useState(null);
  const [sold, setSold] = useState(null);
  // Sold-history fetch failure (vs a genuinely-empty history) so the tab can
  // show a retry card instead of falsely telling a seller their payouts
  // vanished. (audit P2)
  const [soldErr, setSoldErr] = useState(false);
  // True sale-history count on the server — feeds the "Showing most
  // recent 200 of N" overflow banner on the Sold tab for power-sellers.
  // Null until the first fetch resolves so the banner doesn't flash.
  // Named `soldRowCount` (not `soldTotal`) because `soldTotal` downstream
  // is the dollar-sum of the page's rows.
  const [soldRowCount, setSoldRowCount] = useState(null);
  // Per-listing analytics (view counts, item supply, 30-day item demand,
  // price-vs-floor delta) — backs the third "Analytics" tab. Fetched lazily
  // when the seller opens the tab so the default Active view stays fast.
  const [analytics, setAnalytics] = useState(null);
  const [analyticsErr, setAnalyticsErr] = useState(false);
  const [tab, setTab] = useState(
    initialTab === 'sold' ? 'sold'
      : initialTab === 'analytics' ? 'analytics'
        : 'active'
  ); // 'active' | 'sold' | 'analytics'
  // Batch 772 — active-tab sub-filter chips (ALL / BUY_NOW / AUCTION /
  // HIDDEN). Heavy sellers often want to audit just their auctions or
  // just their hidden listings without scrolling past 50 rows of the
  // other kind. Persisted so the filter survives a modal close.
  const [stallTypeFilter, setStallTypeFilter] = useState(() => {
    try { return localStorage.getItem('sb_mystall_filter') || 'ALL'; }
    catch { return 'ALL'; }
  });
  const [stallSearch, setStallSearch] = useState('');
  const setStallTypeFilterPersist = (v) => {
    setStallTypeFilter(v);
    try { localStorage.setItem('sb_mystall_filter', v); } catch (_) {}
  };
  // 2026-05-20 — sync the active tab with the route param. pickTab
  // navigates to /me/stall/<tab>, and the modal stays mounted across
  // tab routes, so browser back/forward changed initialTab but left the
  // displayed tab stale (useState only reads its argument once).
  // Mirrors the WalletModal initialTab sync effect.
  useEffect(() => {
    // Bare /me/stall (Back, the nav link) means the Active tab.
    const next = initialTab === 'sold' || initialTab === 'analytics' ? initialTab : 'active';
    setTab(next);
    // Back/Forward from a focused tab: focus follows the selected tab.
    if (document.activeElement?.id?.startsWith('mystall-tab-')) document.getElementById('mystall-tab-' + next)?.focus();
  }, [initialTab]);
  const [editing, setEditing] = useState(null); // listing id being edited inline
  // Closing the inline price editor (Escape, ✕, a save) unmounts the
  // focused input and dropped keyboard focus to <body>; hand it back to
  // that row's Edit button.
  const prevEditingRef = useRef(null);
  useEffect(() => {
    const prev = prevEditingRef.current;
    prevEditingRef.current = editing;
    if (prev == null || editing != null) return;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae.isConnected) return;
    document.querySelector(`[data-edit-listing="${prev}"]`)?.focus();
  }, [editing]);
  const [editPrice, setEditPrice] = useState('');
  const [editDesc, setEditDesc]   = useState('');
  // Date-range filter for the my-stall Sold CSV export — bounds pass
  // through to /api/listings/my-stall/sold.csv as ?from=&to= so a
  // seller can pull a quarterly sales slice straight into Excel for tax.
  const [soldDateFrom, setSoldDateFrom] = useState(null);
  const [soldDateTo,   setSoldDateTo]   = useState(null);
  // Auto-accept offer discount (0..50 stored as integer percent in the
  // UI, converted to 0..1 fraction on save). Empty string = no auto-
  // accept (listing.maxDiscount stays null).
  const [editAutoPct, setEditAutoPct] = useState('');
  const [away, setAway] = useState(false);
  // True when the away-mode lookup failed: the switch then can't say which
  // way it is set, so it says so instead of "listings visible".
  const [awayErr, setAwayErr] = useState(false);
  const awayTouchedRef = React.useRef(false);
  // Vacation-mode resume timestamp — null = no scheduled return. Read
  // from /api/listings/away on mount so a returning seller sees the
  // chip without flipping the toggle. Updated optimistically when the
  // user picks a return date in the inline picker.
  const [awayUntil, setAwayUntil] = useState(null);
  const [pickingAwayUntil, setPickingAwayUntil] = useState(false);
  const [awayDraftDate, setAwayDraftDate] = useState('');
  // Set, Cancel and Escape unmount the return-date picker and the focused
  // control in it; hand focus to Schedule return, or the Away switch.
  const wasPickingAwayRef = useRef(false);
  useEffect(() => {
    const was = wasPickingAwayRef.current;
    wasPickingAwayRef.current = pickingAwayUntil;
    if (!was || pickingAwayUntil) return;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae.isConnected) return;
    const bar = document.querySelector('.stall-toolbar');
    ([...(bar?.querySelectorAll('button') || [])].find(b => ['Schedule return', 'Change date'].includes(b.textContent))
      || bar?.querySelector('[role="switch"]'))?.focus();
  }, [pickingAwayUntil]);
  // Per-item watcher counts on the seller's stall — bulk-fetched via
  // /api/watchlist/counts after the stall load. Lets the seller see
  // which items have buyer demand at a glance and consider price drops.
  const [stallWatcherCounts, setStallWatcherCounts] = useState({});
  // Per-item buy-order demand (batch 415) — {itemId: {count, bestBid}}.
  // Lets the seller eyeball "N buyers have standing orders on this item
  // · best offer $X" so they can decide to drop their price to match.
  // Bulk-fetched alongside the watcher counts on stall load.
  const [stallBuyOrderDemand, setStallBuyOrderDemand] = useState({});
  // Per-listing PENDING offer summary — keyed by listingId. Null until
  // the first fetch lands so the chip row doesn't flash. Re-fetched
  // alongside the stall load so a row the seller just listed still
  // gets its chip as soon as a buyer bargains.
  const [offerMap, setOfferMap] = useState({});
  // Seller's own response stats (batch 393). Surfaces the exact metrics
  // the public stall page shows to buyers, so the seller can self-audit
  // ("am I slow? is my response rate dragging?"). Nulls until the fetch
  // resolves; typicalResponseMs can be null even after fetch if there
  // aren't 3+ resolved offers yet (noise floor on the backend service).
  const [selfStats, setSelfStats] = useState(null);
  // Its strip sits above the Analytics table, so the table waits for it (briefly).
  const [selfStatsIn, setSelfStatsIn] = useState(false);
  // Verification-progress widget data (batch 595). Shows "N sales until
  // ✓ Verified" — drives the small green/amber progress strip below the
  // response-stats strip. Nulls until the first fetch lands.
  const [verify, setVerify] = useState(null);
  // Earnings summary (batch 605). Gross revenue + sold counts in three
  // windows. Lifetime first, then 30d, then 7d — tells the seller
  // "where am I at" + "how's it going recently" in one glance.
  const [earnings, setEarnings] = useState(null);
  const [stripsIn, setStripsIn] = useState(false);
  const [toSend, setToSend] = useState(0);   // sales waiting for him to accept or send
  // Batch 994 — honour sb_privacy on the MyStall earnings strip. Shoulder-
  // surfing protection was half-done: the nav wallet + WalletModal masked,
  // but the seller's lifetime revenue / 24h haul / fees-paid were rendered
  // in plain text. maskEarn() wraps every dollar render below.
  const [privacy, setPrivacy] = useState(() => {
    try { return localStorage.getItem('sb_privacy') === '1'; } catch { return false; }
  });
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === 'sb_privacy') setPrivacy(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const maskEarn = (v) => privacy ? '$•••••' : fmt(v);
  // `background`: the 20s bot-trade poll below. It must not blank the Sold
  // and Analytics tabs to a spinner (and refetch them) every 20 seconds.
  const load = useCallback((background) => {
    if (background !== true) {
    // Analytics read the same listings; drop them so a price edit,
    // cancel or hide refetches instead of showing stale rows.
    setAnalytics(null);
    // A failed read is retried too, not left showing its old error.
    setAnalyticsErr(false);
    // Same for the sale history: a reload that drops a listing that just
    // sold (or a Match that fills a buy order) has to show that sale on
    // the Sold tab too, not the list cached from its first open while the
    // earnings strip above already counts it.
    setSold(null);
    }
    fetchMyStallWithTotal().then(({ items, total, error }) => {
      if (error) { setStallErr(true); return; }  // retry card, not a permanent spinner / false-empty
      setStallErr(false);
      setStall(items);
      setStallTotal(total);
    });
    // A failed re-read keeps what is shown: these carry offers waiting for an
    // answer and items waiting to be sent.
    fetchBestOfferPerListing().then(m => { if (m) setOfferMap(m); });
    fetchMyPendingEscrow().then(rows => { if (rows) setHeld(rows); setHeldFailed(!rows); });
    fetchMyBotCustody().then(v => { if (v) setBotCustody(v); });
    // The strips drawn from these two sit above the toolbar and the listings,
    // so the first paint waits for them (briefly) instead of being pushed down.
    const strips = [
      fetchMyVerificationProgress().then(v => { if (v) setVerify(v); }).catch(() => {}),
      fetchMyStallEarnings().then(e => { if (e) setEarnings(e); }).catch(() => {}),
      fetchPendingActions().then(a => { if (a) setToSend(Number(a.sellerTrades) || 0); }).catch(() => {})
    ];
    Promise.race([Promise.all(strips), new Promise(r => setTimeout(r, 1500))]).then(() => setStripsIn(true));
  }, []);
  useEffect(() => { if (me) load(); }, [me, load]);
  // The bell says so when a row that moves money arrives, such as a sale: the
  // listing it took and the item to send belong on this page too.
  useEffect(() => {
    if (!me) return;
    const onNews = () => load();
    window.addEventListener('sb:wallet-changed', onNews);
    return () => window.removeEventListener('sb:wallet-changed', onNews);
  }, [me, load]);
  useEffect(() => {
    const leaving = leavingRowRef.current;
    if (!leaving) return;
    if (document.querySelector(`.stall-row[data-listing-id="${leaving.id}"]`)) return;
    leavingRowRef.current = null;
    const ae = document.activeElement;
    if (ae && ae !== document.body && ae.isConnected) return;
    const near = leaving.near && document.querySelector(`.stall-row[data-listing-id="${leaving.near}"]`);
    const sel = leaving.kind === 'cancel' ? '[aria-label^="Cancel listing for"]' : '[aria-label^="Hide "], [aria-label^="Show "]';
    (near && (near.querySelector(sel + ':not([disabled])') || near.querySelector('button:not([disabled])'))
      || document.querySelector('.mystall-tabs [role="tab"][aria-selected="true"]'))?.focus();
  }, [stall]);
  // Retry on a failed load swaps the panel for a spinner, dropping focus to
  // <body>; once the stall is back, land on its selected tab.
  const stallRetryFocusRef = useRef(false);
  useEffect(() => {
    if (!stallRetryFocusRef.current || stall == null || !stripsIn) return;
    stallRetryFocusRef.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    document.querySelector('.mystall-tabs [role="tab"][aria-selected="true"]')?.focus();
  }, [stall, stripsIn]);
  // Arriving from Sell, whose form took the focused button with it.
  const heldUnread = useRef(held).current;
  useEffect(() => {
    if (arriveAtHeld == null || stall == null || !stripsIn || (held === heldUnread && !heldFailed)) return;
    const id = arriveAtHeld;
    arriveAtHeld = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    (document.querySelector(`.stall-held-row[data-listing-id="${id}"]`)
      || document.querySelector('.mystall-tabs [role="tab"][aria-selected="true"]'))?.focus();
  }, [stall, stripsIn, held, heldFailed]);
  // A saved type chip whose bucket has emptied (or whose chip row is gone)
  // shows as All; forget it too, or hiding one listing later brought the
  // old Hidden filter back and every other listing vanished from the list.
  useEffect(() => {
    if (!stall || stallTypeFilter === 'ALL') return;
    const count = (k) => stall.filter(l => l && (k === 'HIDDEN' ? l.hidden
      : !l.hidden && (k === 'AUCTION') === (l.listingType === 'AUCTION'))).length;
    const chipsShown = stall.length > 3 && ['BUY_NOW', 'AUCTION', 'HIDDEN'].filter(k => count(k) > 0).length > 1;
    if (!chipsShown || count(stallTypeFilter) === 0) setStallTypeFilterPersist('ALL');
  }, [stall, stallTypeFilter]);
  // Back from a page opened by a link here (an empty state's Sell or Browse
  // catalogue, the offers chip) focuses that link again, not <body>.
  const BACK_LINKS = '.stall-toolbar a[href^="/"], [id^="mystall-panel-"] .empty-inline a[href^="/"]';
  const backLinkRef = useRef((() => {
    try { return (window.history.state && window.history.state.mystallBack) || null; } catch (_) { return null; }
  })());
  useEffect(() => {
    const keep = (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target && e.target.closest && e.target.closest(BACK_LINKS);
      if (!a) return;
      try { window.history.replaceState({ ...(window.history.state || {}), mystallBack: a.getAttribute('href') }, '', window.location.href); } catch (_) {}
    };
    document.addEventListener('click', keep, true);
    return () => document.removeEventListener('click', keep, true);
  }, []);
  useEffect(() => {
    const href = backLinkRef.current;
    // The page is drawn once its strips are in too: before that no link is there to focus.
    if (!href || stall == null || !stripsIn) return;
    const link = [...document.querySelectorAll(BACK_LINKS)].find(el => el.getAttribute('href') === href);
    const ready = tab === 'active' || (tab === 'sold' ? (sold != null || soldErr) : (analytics != null || analyticsErr));
    if (!link && !ready) return;
    backLinkRef.current = null;
    try { const { mystallBack: _drop, ...rest } = window.history.state || {}; window.history.replaceState(rest, '', window.location.href); } catch (_) {}
    if (!link || (document.activeElement && document.activeElement !== document.body)) return;
    link.focus({ preventScroll: true });
  }, [stall, stripsIn, tab, sold, soldErr, analytics, analyticsErr]);
  // A deposit offer the seller still has to accept in Steam.
  const heldAwaitingSeller = held.some(r => r?.escrow?.custodyState !== 'FAILED' && !r?.escrow?.itemLeftSeller);
  // An offer he can actually go and accept: not one the bot never sent.
  const heldOfferToAccept = held.some(r => r?.escrow?.custodyState !== 'FAILED' && !r?.escrow?.itemLeftSeller && r?.escrow?.offerSent !== false);
  // While a bot trade is in flight (he accepts in Steam, then the bot
  // receives it), re-read the stall so the steps and the new live listing
  // show up without a manual reload.
  const botTradeMoving = heldAwaitingSeller
    || held.some(r => r?.escrow?.custodyState === 'IN_ESCROW_HOLD')
    || botCustody.returning.some(r => r.state !== 'BACK');
  useEffect(() => {
    if (!me || !botTradeMoving) return;
    const t = setInterval(() => { if (!document.hidden) load(true); }, 20000);
    return () => clearInterval(t);
  }, [me, botTradeMoving, load]);
  // Fetch the same `/api/listings/stall/{me.id}` payload the public
  // stall page uses — cheap, already cached, single extra round trip.
  // Read only the response-stats block; everything else is redundant
  // with the MyStall listings fetch.
  useEffect(() => {
    if (!me?.id) return;
    let alive = true;
    (async () => {
      try {
        const r = await fetch(`/api/listings/stall/${me.id}`, { credentials: 'same-origin' });
        if (!alive || !r.ok) return;
        const data = await r.json();
        if (alive && data && data.seller) setSelfStats(data.seller);
      } catch (_) {
      } finally { if (alive) setSelfStatsIn(true); }
    })();
    const cap = setTimeout(() => setSelfStatsIn(true), 3000);
    return () => { alive = false; clearTimeout(cap); };
  }, [me?.id]);
  // Bulk-fetch watcher counts for the items the seller has on stall —
  // surfaces "👁 N watchers" on each row so a seller sees which items
  // have buyer demand worth pricing aggressively. Empty stall = no fetch.
  useEffect(() => {
    if (!stall || stall.length === 0) {
      setStallWatcherCounts({});
      setStallBuyOrderDemand({});
      return;
    }
    let alive = true;
    const ids = stall.map(l => l?.item?.id).filter(Boolean);
    if (ids.length === 0) return;
    (async () => {
      const [w, b] = await Promise.all([
        fetchByIds('/watchlist/counts', ids), fetchByIds('/buy-orders/count/bulk', ids)
      ]);
      if (!alive) return;
      if (w) setStallWatcherCounts(w);
      if (b) setStallBuyOrderDemand(b);
    })();
    return () => { alive = false; };
  }, [stall && stall.map(l => l?.item?.id).join(',')]);
  // Hydrate the away-mode state from the server on mount so the chip is
  // accurate before the user touches anything. /api/listings/away returns
  // {hidden, until} — drives both the toggle's initial position and the
  // "Returns on …" chip. Best-effort; on 401 / network blip the toggle
  // stays at its useState default (false).
  useEffect(() => {
    if (!me) return;
    let alive = true;
    (async () => {
      try {
        const { fetchAwayMode } = await import('./api.js');
        const data = await fetchAwayMode();
        if (!alive) return;
        if (!data) { setAwayErr(true); return; }
        setAwayErr(false);
        // A slow first read must not undo a switch the seller has since flipped.
        if (awayTouchedRef.current) return;
        setAway(!!data.hidden);
        setAwayUntil(data.until || null);
      } catch (_) {}
    })();
    return () => { alive = false; };
  }, [me?.id]);
  // Load sold history lazily when the user clicks the tab — avoids a second
  // list fetch on every modal open for sellers who never touch the history.
  useEffect(() => {
    if (!me || tab !== 'sold' || sold !== null || soldErr) return;
    // alive guard: clicking Retry flips soldErr and re-runs this effect while the
    // previous (failed) fetch's promise may still be settling — without this, the
    // stale resolve could clobber the fresh one's setSold/setSoldRowCount. (self-review fix)
    let alive = true;
    fetchMyStallSoldWithTotal().then(({ items, total, error }) => {
      if (!alive) return;
      if (error) { setSoldErr(true); return; }  // retry card, not false "No sales yet"
      // An auction's `price` is its starting bid; it sold at the winning
      // bid, so every gross/net/30d figure on this tab reads that instead.
      setSold((items || []).map(l =>
        l && l.listingType === 'AUCTION' && l.currentBid != null ? { ...l, price: l.currentBid } : l));
      setSoldRowCount(total);
    });
    return () => { alive = false; };
  }, [me, tab, sold, soldErr]);
  // Same lazy-load for analytics. The endpoint computes per-item demand
  // (30-day item sales count) + view counts so opening this tab does ONE
  // round-trip and the per-row cells are filled from cached numbers.
  useEffect(() => {
    if (!me || tab !== 'analytics' || analytics !== null || analyticsErr) return;
    let alive = true;
    // A failed load shows a retry card, not "No analytics yet".
    fetch('/api/listings/my-stall/analytics', { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : null)
      .then(rows => { if (!alive) return; if (Array.isArray(rows)) setAnalytics(rows); else setAnalyticsErr(true); })
      .catch(() => { if (alive) setAnalyticsErr(true); });
    return () => { alive = false; };
  }, [me, tab, analytics, analyticsErr]);
  // Leaving the tab forgets a failed read, so coming back tries again
  // instead of showing the old "Could not load" card.
  useEffect(() => { if (tab !== 'analytics') setAnalyticsErr(false); }, [tab]);

  // Hoisted above the early-return for anon viewers so hook order stays
  // stable across the null→authed transition (React rules of hooks).
  const [bulkAdjustOpen, setBulkAdjustOpen] = useState(false);
  const [bulkAdjustPct, setBulkAdjustPct]   = useState('');
  const [bulkAdjustBusy, setBulkAdjustBusy] = useState(false);
  const [bulkAdjustErr, setBulkAdjustErr]   = useState('');
  // Batch 1167 — bulk-adjust drawer Escape + focus trap + restore-focus.
  // Lives above the early-return for the same hook-count reason as the
  // state above. Stable-callback pattern (busy in a ref) keeps the
  // trap mounted continuously while a bulk-adjust API call is in flight.
  const bulkAdjustPanelRef = useRef(null);
  const bulkAdjustBusyRef  = useRef(bulkAdjustBusy);
  const savingEditRef = useRef(false);
  // An edit still being saved when the page went away opens as it was typed.
  const editKeptRef = useRef(false);
  useEffect(() => {
    if (editKeptRef.current || !Array.isArray(stall) || !stall.length) return;
    editKeptRef.current = true;
    const kept = keptUnsent('sb_listing_edit_unsent', v => stall.some(l => l.id === v.id));
    if (!kept) return;
    const l = stall.find(x => x.id === kept.id);
    // Not one that turned out to be saved.
    if (parseMoneyInput(kept.price) === parseFloat(l.price) && asStored(kept.desc, 500) === (l.description || '')
      && (Number(kept.pct) || 0) === Math.round((parseFloat(l.maxDiscount) || 0) * 100)) { dropUnsent('sb_listing_edit_unsent'); return; }
    setEditing(kept.id); setEditPrice(kept.price); setEditDesc(kept.desc || ''); setEditAutoPct(kept.pct || '');
  }, [stall]);
  bulkAdjustBusyRef.current = bulkAdjustBusy;
  const bulkAdjustClose = useCallback(() => {
    if (bulkAdjustBusyRef.current) return;
    setBulkAdjustOpen(false);
  }, []);
  useDialogA11y(bulkAdjustPanelRef, bulkAdjustClose, bulkAdjustOpen);

  if (!me) return h(InfoModal, { title: 'My Stall', onClose },
    h(SignInNeededEmptyState, { what: 'your stall' }));
  if (stallErr) return h(InfoModal, { title: 'My Stall', onClose },
    h(LoadFailed, { title: "Couldn't load your stall",
        text: "Your listings are safe. Check your connection and try again.",
        onRetry: () => { stallRetryFocusRef.current = true; setStallErr(false); load(); } }));
  if (stall === null || !stripsIn) return h(InfoModal, { title: 'My Stall', onClose }, h('div', { className: 'spinner' }));

  const doCancel = async (listing) => {
    // Batch 883 — take the full listing so the confirm + toast can
    // cite the item name instead of a generic "this listing". Called
    // with an id integer from legacy sites still works through the
    // ternary below.
    const id = typeof listing === 'object' ? listing.id : listing;
    const itemName = typeof listing === 'object' ? listing?.item?.name : null;
    // A skin the bot holds goes back to the seller's Steam when its listing
    // is cancelled, so say that instead of a bare "remove".
    // A held listing whose deposit the seller already accepted (Steam hold,
    // Trade Protection) has left their Steam too, and comes back the same way.
    const inBot = botCustody.heldListingIds.includes(id)
      || held.some(r => r?.listing?.id === id && r?.escrow?.itemLeftSeller);
    const label = itemName ? `"${itemName}"` : 'this item';
    if (cancellingRef.current.has(id)) return;
    const ignored = await ignoredOffersLine([id]);
    if (!await askConfirm({
      title: inBot ? `Withdraw ${label}?` : itemName ? `Remove the listing for "${itemName}"?` : 'Remove this listing?',
      body: [inBot && 'Our bot takes it off sale and sends it back to your Steam with a trade offer.', ignored].filter(Boolean).join('\n\n'),
      confirmLabel: inBot ? 'Withdraw item' : 'Remove listing', cancelLabel: 'Keep listing', danger: true
    })) return;
    if (cancellingRef.current.has(id)) return;
    cancellingRef.current.add(id);
    setCancellingIds(Array.from(cancellingRef.current));
    try {
      const res = await cancelListing(id);
      if (res && res.error) { toast(res.error, 'err'); load(); return; }
      load();
      onRefresh && onRefresh();
      toast(inBot
        ? `${itemName ? `"${itemName}"` : 'Your item'} is on its way back. Accept our bot's trade offer in Steam to get it.`
        : itemName ? `Listing for "${itemName}" removed.` : 'Listing removed.', 'ok');
    } finally {
      cancellingRef.current.delete(id);
      setCancellingIds(Array.from(cancellingRef.current));
    }
  };

  const startEdit = (l) => {
    setEditing(l.id);
    setEditPrice(parseFloat(l.price).toFixed(2));
    setEditDesc(l.description || '');
    // Backend ships the fraction (0.20). The UI edits as an integer
    // percent (20). Empty string when no auto-accept is set so the
    // input placeholder stays readable.
    const md = parseFloat(l.maxDiscount);
    setEditAutoPct(isFinite(md) && md > 0 ? Math.round(md * 100).toString() : '');
  };

  const closeEdit = () => { dropUnsent('sb_listing_edit_unsent'); setEditing(null); };
  const saveEdit = async (id) => {
    // Validate the price as typed. parseFloat('1,250') is 1 and
    // parseFloat('$12') is NaN, so a comma or a currency sign used to
    // reprice a $1,250 listing to $1.00 (where any buy order could fill
    // it at once) or send a null price. "12,50" is a decimal comma;
    // "1,250" is refused rather than guessed.
    const priceErr = moneyInputError(editPrice);
    if (priceErr) { toast(priceErr, 'err'); return; }
    const priceNum = parseMoneyInput(editPrice);
    if (/[.,]\d{3,}$/.test(String(editPrice).trim())) {
      toast('Enter the price with up to 2 decimals, e.g. 1250 or 12.50.', 'err');
      return;
    }
    if (!(priceNum >= 0.01 && priceNum <= 100000)) {
      toast('Price must be between $0.01 and $100,000.', 'err');
      return;
    }
    const original = (stall || []).find(l => l.id === id);
    const patch = {
      price: priceNum,
      description: editDesc
    };
    // Translate the integer percent back to a 0..1 fraction. Empty
    // string / 0 clears the auto-accept so the seller opts out. Out of
    // range blocks the save (the hint already says so) instead of being
    // clamped to 50% behind the seller's back, and the field is only
    // sent when it changed so editing just the description can't
    // rewrite a 12.5% threshold to 13%.
    const autoStr = String(editAutoPct || '').trim();
    const pct = autoStr === '' ? 0 : Number(autoStr);
    if (autoStr !== '' && !(Number.isInteger(pct) && pct >= 0 && pct <= 50)) {
      toast('Auto-accept % must be a whole number from 1 to 50 (blank = off).', 'err');
      return;
    }
    const origMd = parseFloat(original?.maxDiscount);
    const origPct = isFinite(origMd) && origMd > 0 ? Math.round(origMd * 100) : 0;
    if (pct !== origPct) {
      patch.maxDiscount = pct > 0 ? pct / 100 : null;
    }
    // Batch 911 — snapshot the original listing BEFORE the save so the
    // toast can contrast the old price vs. the new, naming the item.
    // Mirrors the "Payout: X (+$Y vs. current)" preview (batch 894)
    // that the same form already shows above the Save button.
    const itemName = original?.item?.name || null;
    const oldPrice = original ? parseFloat(original.price) : null;
    // Latch: Save and Enter in any of the three inputs all land here, and a
    // double-click or repeated Enter sent two PATCHes and two toasts.
    if (savingEditRef.current) return;
    // Only a lower price can be the slip; a new note on a cheap listing is not.
    if (original && original.listingType !== 'AUCTION' && priceNum < oldPrice) {
      savingEditRef.current = true;
      try {
        const m = await readGoing(original.item?.id, me.id);
        // With no other seller the catalogue floor is this very listing.
        const going = m.read ? goingPrice(m.floor, original.item?.steamPrice, oldPrice)
          : goingPrice(null, original.item?.lowestPrice, original.item?.steamPrice, oldPrice);
        if (farBelow(priceNum, going) && !await askLowPrice({
          title: `Change ${itemName ? `"${itemName}"` : 'this listing'} to ${fmtUsd(priceNum)}?`,
          price: priceNum, going, confirmLabel: `Change to ${fmtUsd(priceNum)}` })) return;
      } finally { savingEditRef.current = false; }
    }
    savingEditRef.current = true;
    let res;
    try {
      res = await sendKept('sb_listing_edit_unsent', { id, price: editPrice, desc: editDesc, pct: editAutoPct }, () => updateStallListing(id, patch));
    } catch (e) {
      // Without this catch a network throw rejected silently — the edit form
      // stayed open with no feedback and the seller assumed the price changed.
      toast('Could not update the listing — network error. Please try again.', 'err');
      return;
    } finally { savingEditRef.current = false; }
    if (res && res.error) { toast(res.error, 'err'); load(); return; }
    setEditing(null);
    load();
    onRefresh && onRefresh();
    const newP = priceNum;
    const delta = (oldPrice != null && isFinite(oldPrice)) ? (newP - oldPrice) : null;
    const deltaStr = delta != null && Math.abs(delta) >= 0.01
      ? ` (${delta >= 0 ? '+' : ''}${fmt(delta)})`
      : '';
    toast(itemName
      ? `"${itemName}" updated to ${fmt(newP)}${deltaStr}.`
      : `Listing updated to ${fmt(newP)}${deltaStr}.`,
      'ok');
  };

  const toggleHidden = async (l) => {
    // Per-listing latch: a second click would flip it straight back.
    if (bulkInFlight.has('hide:' + l.id)) return;
    bulkInFlight.add('hide:' + l.id);
    let res;
    try { res = await updateStallListing(l.id, { hidden: !l.hidden }); }
    finally { bulkInFlight.delete('hide:' + l.id); }
    if (res && res.error) { toast(res.error, 'err'); load(); return; }
    load();
    // Batch 919 — confirm toast so the seller sees what flipped.
    // Hiding removes the listing from public grids + stall page
    // without cancelling it; unhiding restores visibility. Previously
    // the flip was silent except for the row re-render.
    const itemName = l?.item?.name;
    const nextHidden = !l.hidden;
    toast(itemName
      ? (nextHidden ? `"${itemName}" hidden — removed from public grids.` : `"${itemName}" unhidden — back on the market.`)
      : (nextHidden ? 'Listing hidden — removed from public grids.' : 'Listing unhidden — back on the market.'),
      'ok');
  };

  const toggleAway = async () => {
    // Double-click latch: the second click read the flipped `away` and sent
    // the opposite write, so the stall went away and straight back.
    if (awayInFlight.has('away')) return;
    awayInFlight.add('away');
    try { await toggleAwayOnce(); } finally { awayInFlight.delete('away'); }
  };
  // Away mode never hides an auction with bids (its bidders would be locked
  // out), so it still sells and the seller has to deliver: say so.
  const awayKept = (stall || []).filter(l => l && l.listingType === 'AUCTION' && (l.bidCount || 0) > 0 && !l.hidden).length;
  const awayKeptNote = awayKept ? ` ${awayKept === 1 ? '1 auction with bids stays' : awayKept + ' auctions with bids stay'} live and will settle.` : '';
  const toggleAwayOnce = async () => {
    const next = !away;
    awayTouchedRef.current = true;
    setAway(next);
    // Toggle-OFF clears any scheduled return time on the server too.
    if (!next) {
      setAwayUntil(null);
      setPickingAwayUntil(false);
    }
    const prevUntil = awayUntil;
    const res = await setAwayMode(next);
    // Say what did not happen, not just the server's reason ("Internal error · ref …").
    if (res && res.error) { setAway(!next); setAwayUntil(prevUntil); toast(failedWrite(`turn ${next ? 'on' : 'off'} away mode`, res), 'err'); return; }
    load();
    // Batch 919 — away mode toggle surfaces the right downstream
    // consequence. On → every active listing is hidden from public
    // stalls + grids until Off; the seller's stall shows an "away"
    // banner instead of the usual grid. Off → listings re-surface.
    toast(next
      ? 'Away mode ON — your listings are hidden from public stalls + grids until you flip it off.' + awayKeptNote
      : 'Away mode OFF — your listings are public again.',
      'ok');
  };
  const scheduleAwayReturn = async () => {
    // An emptied or half-typed date box: Set used to close the picker as if
    // it had saved, with no return date set.
    if (!awayDraftDate) { toast('Pick a return date', 'err'); return; }
    // <input type=date> gives YYYY-MM-DD — interpret in the user's TZ
    // and snap to end-of-day so a "back on the 25th" picks up the
    // morning of the 26th conveniently.
    const [y, m, d] = awayDraftDate.split('-').map(n => parseInt(n, 10));
    if (!y || !m || !d) return;
    const until = new Date(y, m - 1, d, 23, 59, 0, 0).getTime();
    if (until <= Date.now()) {
      toast('Pick a future date', 'err');
      return;
    }
    // A typed date past the picker's last day reached the server, which
    // answered "'until' must be within 90 days from now".
    if (awayDraftDate > localYmd(new Date(Date.now() + 90 * 86400_000))) {
      toast('Pick a date within 90 days', 'err');
      return;
    }
    // Optimistic: flip into away mode + stash the local timestamp.
    const prevAway = away, prevUntil = awayUntil;
    setAway(true);
    setAwayUntil(until);
    setPickingAwayUntil(false);
    const res = await setAwayMode(true, until);
    if (res && (res.error || res.code)) {
      // Server-side validation failed — rewind both fields to what the
      // server still has (the picker only shows while already away).
      setAway(prevAway);
      setAwayUntil(prevUntil);
      // Reopen the picker on the date that failed instead of dropping it,
      // and name what failed: `error` carries the field and the ref.
      setPickingAwayUntil(true);
      toast(failedWrite(`schedule your return for ${new Date(until).toLocaleDateString()}`, res), 'err');
      return;
    }
    load();
    toast(`Stall hidden until ${new Date(until).toLocaleDateString()}.${awayKeptNote}`, 'ok');
  };

  // The From/To boxes narrow the visible sales (and their totals), not just
  // the CSV link, same as the Trades and Offers date filters.
  const soldShown = (sold || []).filter(l => {
    const t = new Date(l.soldAt || l.updatedAt || l.listedAt).getTime();
    return (soldDateFrom == null || t >= soldDateFrom) && (soldDateTo == null || t <= soldDateTo);
  });
  const soldTotal = soldShown.reduce((s, l) => s + (parseFloat(l.price) || 0), 0);
  // Net revenue. The 2% platform fee is charged PER TRADE (TradeService.open
  // stores a per-trade feeAmount; release credits price − feeAmount), so the
  // net of a stall is the sum of each sale's payout — not the payout of the
  // summed gross. sellerPayoutTotal does exactly that, with the server's
  // round-the-fee-then-subtract order. Showing both makes the "fee already
  // deducted" hint line concrete instead of vague.
  const soldNet = sellerPayoutTotal(soldShown.map(l => l.price));

  // 30-day rolling rollup per CSFloat Visual §23 — sellers want a
  // concrete "last month" figure for tax / cash-flow without filtering
  // the whole list by date. Derived from the same payload so no extra
  // round trip. Picks the single best-selling item by aggregate price
  // as the "top seller" hint.
  const rollup30d = (() => {
    if (!sold || sold.length === 0) return null;
    const cutoff = Date.now() - 30 * 86400_000;
    const recent = sold.filter(l => {
      const ts = l.soldAt || l.updatedAt || l.listedAt || 0;
      return ts >= cutoff;
    });
    if (recent.length === 0) return null;
    const gross = recent.reduce((s, l) => s + (parseFloat(l.price) || 0), 0);
    const byItem = {};
    recent.forEach(l => {
      const key = l.item?.name || 'Item';
      byItem[key] = (byItem[key] || 0) + (parseFloat(l.price) || 0);
    });
    const topItemName = Object.keys(byItem).sort((a, b) => byItem[b] - byItem[a])[0];
    return {
      count:   recent.length,
      gross,
      net:     sellerPayoutTotal(recent.map(l => l.price)),
      topItem: topItemName,
      topItemGross: byItem[topItemName] || 0
    };
  })();

  // Bulk price adjust — apply ±% to every active non-auction listing. Max
  // ±50% per pass (server cap); auctions are skipped server-side.
  // Batch 818 — replaces the legacy window.prompt with an inline
  // drawer featuring quick-adjust chips (−10% / −5% / −1% / +1% / +5%
  // / +10%) plus a typed fallback. A seller with 50 listings no longer
  // has to manually type "-5" into a tiny prompt — one click sets the
  // number, second click confirms. The modal also shows a live
  // "Touches N of M rows" preview so the seller knows exactly how many
  // listings the press will move before committing.
  // (bulkAdjust useStates hoisted above the anon-guard early return to
  // keep hook order stable across the null→authed transition.)
  const openBulkAdjust = () => {
    setBulkAdjustPct('');
    setBulkAdjustErr('');
    setBulkAdjustOpen(true);
  };
  const submitBulkAdjust = async () => {
    // Synchronous re-entry guard (mirrors the buyingRef/submittingRef money
    // pattern) — a rapid double-click must not fire two bulk-adjust passes,
    // which would COMPOUND the percent (two −10% ≈ −19%). The async
    // `bulkAdjustBusy` state alone leaves a pre-re-render window; the ref is
    // checked + set synchronously before any await. Set AFTER validation so a
    // rejected (non-numeric / >50%) submit doesn't leave the latch stuck.
    if (bulkAdjustBusyRef.current) return;
    setBulkAdjustErr('');
    const pct = parsePercent(bulkAdjustPct);
    if (!isFinite(pct) && bulkAdjustPct.trim()) { setBulkAdjustErr('Type a percentage, e.g. -5, -5% or -5,5.'); return; }
    if (!isFinite(pct) || pct === 0) {
      setBulkAdjustErr('Enter a non-zero percentage');
      return;
    }
    if (Math.abs(pct) > 50) {
      setBulkAdjustErr('Max ±50% per pass');
      return;
    }
    const low = pct > 0 ? [] : stall.filter(l => l && l.listingType !== 'AUCTION').map(l => ({
      name: l.item?.name || 'Item', price: (parseFloat(l.price) || 0) * (1 + pct / 100),
      going: goingPrice(null, l.item?.lowestPrice, l.item?.steamPrice)
    })).filter(x => farBelow(x.price, x.going));
    if (low.length) {
      if (!await askConfirm({
        title: `Take ${Math.abs(pct)}% off your listings?`,
        body: `${low.length} would be far below the going price:\n`
          + low.slice(0, 5).map(x => `${x.name} at ${fmtUsd(x.price)} is ${farBelowWords(x.price, x.going, fmtUsd)}`).join('\n')
          + (low.length > 5 ? `\nand ${low.length - 5} more` : ''),
        confirmLabel: `Take ${Math.abs(pct)}% off`, cancelLabel: 'Change the percentage', danger: true
      })) return;
      if (bulkAdjustBusyRef.current) return;
    }
    bulkAdjustBusyRef.current = true;
    setBulkAdjustBusy(true);
    try {
      const res = await bulkAdjustStall(pct);
      if (noAnswer(res)) {
        // Applied twice, the percentage compounds.
        setBulkAdjustErr('We got no answer, so your prices may already have changed. Check them in My Stall before you apply this again.');
        load();
        return;
      }
      if (res && (res.error || res.code)) {
        setBulkAdjustErr(res.message || res.error || 'Bulk adjust failed');
        if (res.code === 'PRICES_CHANGED') load();
        return;
      }
      setBulkAdjustOpen(false);
      // Batch 920 — name the direction + pct + touched/skipped so the
      // seller sees exactly what the bulk pass did. Distinguishes a
      // markup from a discount and cites the % that landed server-side
      // (which may be the clamp'd version of what they typed).
      const dirLabel = pct > 0 ? `Marked up ${pct}%` : `Discounted ${Math.abs(pct)}%`;
      const touched = res.touched || 0;
      const skipped = res.skipped || 0;
      toast(`${dirLabel} across ${touched} listing${touched === 1 ? '' : 's'}${skipped > 0 ? ` (skipped ${skipped} auction${skipped === 1 ? '' : 's'} / unchanged)` : ''}.`, 'ok');
      load();
      onRefresh && onRefresh();
    } finally { setBulkAdjustBusy(false); }
  };

  // Book value — sum of ask prices (live bid for an auction, as the
  // profile's Portfolio figure counts it) across every active listing. The
  // "liquidation ceiling": if every row sold at ask (ignoring the 2%
  // fee), this is the seller's gross. Lives alongside the away toggle
  // so a seller sees their total exposure at a glance.
  const stallBookValue = stall.reduce((s, l) => s + (parseFloat(l.currentBid ?? l.price) || 0), 0);
  // Only this stall's active listings: an offer left PENDING on a listing
  // that just sold (the sold-listing sweep closes it minutes later) read
  // "3 listings with offers" over a 2-listing stall.
  const pendingOfferRows = stall.filter(l => offerMap && offerMap[l.id]).length;

  // "Slow movers" derivation — listings older than 14 days with no
  // active offers AND no watchlist demand are stale inventory the
  // seller should consider re-pricing or removing. Pure derivation
  // from data the tab already loads (stall + offerMap + stallWatcherCounts
  // from batch 272). Auctions are excluded — they have their own
  // expires-at lifecycle. Hidden rows are excluded since they're
  // already off the market.
  const SLOW_MOVER_DAYS = 14;
  const slowMovers = (stall || []).filter(l => {
    if (!l) return false;
    if (l.hidden) return false;
    if (l.listingType === 'AUCTION') return false;
    const ageMs = Date.now() - (l.listedAt || 0);
    if (ageMs < SLOW_MOVER_DAYS * 86400_000) return false;
    if (offerMap?.[l.id]) return false;
    if ((stallWatcherCounts[l.item?.id] || 0) > 0) return false;
    return true;
  });

  return h(InfoModal, { title: (
    // Hidden (away-mode) rows are off the market, as Profile > Listings counts them.
    `My Stall · ${stall.filter(l => !l?.hidden).length} active` + (stall.some(l => l?.hidden) ? ` · ${stall.filter(l => l?.hidden).length} hidden` : '')
  ), onClose },
    // Batch 818 — bulk-adjust drawer. Replaces the window.prompt flow
    // triggered by the "⚖ Bulk price adjust" button. Quick-chip picker
    // + typed fallback + live preview of how many listings will be
    // touched.
    bulkAdjustOpen && (() => {
      // Hidden (away-mode) rows count: the server re-prices every active
      // Buy Now listing, hidden or not.
      const buyNowCount = (stall || []).filter(l => l && l.listingType !== 'AUCTION').length;
      const setChip = (n) => { setBulkAdjustPct(String(n)); setBulkAdjustErr(''); };
      const pctNum = parsePercent(bulkAdjustPct);
      const previewValid = isFinite(pctNum) && pctNum !== 0 && Math.abs(pctNum) <= 50;
      return h('div', {
        className: 'cart-confirm-backdrop dk-dialog-back',
        onClick: () => !bulkAdjustBusy && setBulkAdjustOpen(false)},
        h('div', {
          ref: bulkAdjustPanelRef,
          className: 'cart-confirm-panel dk-dialog',
          onClick: e => e.stopPropagation(),
          role: 'dialog',
          'aria-modal': true,
          'aria-labelledby': 'bulk-adjust-title'
        },
          h('div', { className: 'cart-confirm-title', id: 'bulk-adjust-title' }, 'Bulk price adjust'),
          h('div', { className: 'cart-confirm-sub' },
            'Apply a percentage to every active ',
            h('strong', null, 'BUY NOW'),
            ' listing. Auctions are skipped. Max ±50% per pass.'),
          h('div', {
            className: 'dk-chips' },
            [-10, -5, -1, 1, 5, 10].map(n => h('button', {
              key: n,
              className: `price-suggest-chip ${String(n) === bulkAdjustPct ? 'active' : ''}`,
              'aria-pressed': String(n) === bulkAdjustPct,
              onClick: () => setChip(n),
              disabled: bulkAdjustBusy}, (n > 0 ? '+' : '') + n + '%'))),
          h('div', { className: 'wallet-input-label dk-label' }, 'Or type a value'),
          h('div', { className: 'dk-field' },
            h('input', {
              className: 'wallet-amount-input dk-grow',
              type: 'text', step: '0.5', min: '-50', max: '50',
              inputMode: 'decimal',
              'aria-label': 'Bulk adjust percent',
              'aria-invalid': bulkAdjustErr ? 'true' : undefined,
              'aria-describedby': bulkAdjustErr ? 'bulk-adjust-err' : undefined,
              placeholder: '-5 for 5% off',
              value: bulkAdjustPct,
              onChange: e => { setBulkAdjustPct(e.target.value); setBulkAdjustErr(''); }
            }),
            h('span', null, '%')
          ),
          h('div', { className: 'dk-hint' },
            buyNowCount === 0
              ? 'You have no BUY NOW listings to adjust right now.'
              : previewValid
                ? (() => {
                    const direction = pctNum > 0 ? 'mark up' : 'discount';
                    return h('span', null, 'Will ', h('strong', null, direction), ' all ',
                      h('strong', null, buyNowCount), ' BUY NOW listing' + (buyNowCount === 1 ? '' : 's'),
                      ' by ', h('strong', null, Math.abs(pctNum) + '%'), '.');
                  })()
                : 'Pick a chip or type a non-zero percentage from -50 to +50.'),
          bulkAdjustErr && h('div', { id: 'bulk-adjust-err', className: 'wallet-error', role: 'alert'}, bulkAdjustErr),
          h('div', { className: 'dk-actions' },
            h('button', {
              className: 'btn btn-ghost',
              disabled: bulkAdjustBusy,
              onClick: () => setBulkAdjustOpen(false)
            }, 'Cancel'),
            h('button', {
              className: 'btn btn-accent',
              // aria-disabled while saving keeps keyboard focus here when it fails; submitBulkAdjust ignores clicks then.
              disabled: !previewValid || buyNowCount === 0,
              'aria-disabled': bulkAdjustBusy || undefined,
              onClick: submitBulkAdjust
            }, bulkAdjustBusy ? 'Applying…' : (previewValid ? (pctNum > 0 ? `+${pctNum}% to ${buyNowCount}` : `${pctNum}% to ${buyNowCount}`) : 'Apply'))
          )
        )
      );
    })(),
    // One money line: what is on hold and when it is released. Its details
    // button opens available, pending, paid out and the payout history.
    h(SellerPayoutsCard, { emailVerified: !!me?.emailVerified, refreshKey: (sold ? sold.length : 0) + ':' + stall.length, mask: maskEarn }),
    // A sold skin left unsent cancels the sale, and nothing here said one waits.
    toSend > 0 && h('div', { className: 'dk-note is-warn', 'data-testid': 'stall-to-send' },
      h('span', { className: 'dk-grow' }, `${toSend} sale${toSend === 1 ? '' : 's'} waiting for you to send the item. Each one cancels if you miss its deadline.`),
      h('a', { className: 'btn btn-accent btn-sm', href: '/profile/trades' }, 'Open trades')),
    // Match-ready buy-orders summary (batch 418). Aggregates the per-row
    // demand chip from batch 415 into a single header prompt so the
    // seller sees "3 listings have a buyer ready to auto-match" without
    // scanning the whole stall. Silent when nothing is match-ready so
    // a cold stall doesn't render a noisy 0-chip. Clicking scrolls the
    // stall list into view — sellers can then use the per-row Match
    // buttons to close.
    tab === 'active' && stall.length > 0 && (() => {
      let matchReady = 0;   // best bid >= ask
      let nearMatch  = 0;   // best bid < ask (Match button appears)
      stall.forEach(l => {
        const demand = stallBuyOrderDemand[l?.item?.id];
        if (!demand || !(demand.count > 0)) return;
        const priced = parseFloat(l.price) || 0;
        const best   = parseFloat(demand.bestBid) || 0;
        if (!(priced > 0 && best > 0)) return;
        if (best >= priced) matchReady++;
        else nearMatch++;
      });
      if (matchReady === 0 && nearMatch === 0) return null;
      return h('div', {
        className: 'dk-note is-warn' },
        matchReady > 0 && h('span', null,
          h('strong', null, matchReady),
          ' listing', matchReady === 1 ? '' : 's',
          ' match a buyer\'s standing order right now — sell-through is automatic. '),
        nearMatch > 0 && h('span', null,
          matchReady > 0 ? '+ ' : '',
          h('strong', null, nearMatch),
          ' listing', nearMatch === 1 ? ' has' : 's have',
          ' buyer demand below your ask. Use the ',
          h('strong', null, 'Match'),
          ' button on each row to drop to the top bid.')
      );
    })(),
    heldFailed && held.length === 0 && h(LoadFailedNote, {
      testId: 'stall-held-failed', text: "Couldn't check for listings waiting for your item.",
      onRetry: (e) => { focusPastOnUnmount(e.currentTarget); setHeldFailed(false); fetchMyPendingEscrow().then(rows => { if (rows) setHeld(rows); setHeldFailed(!rows); }); }
    }),
    // Active vs Sold vs Analytics tabs. Sold tab reveals seller's own sale
    // history with gross revenue (pre-fee). Matches CSFloat's "My Sales".
    // WAI-ARIA tabs pattern + Arrow/Home/End keyboard nav, mirroring
    // WalletModal (modals.js:12906) and LoadoutModal so /me/stall feels
    // identical to /wallet and /loadout for keyboard / screen-reader users.
    (() => {
      const TABS = ['active', 'sold', 'analytics'];
      const labels = { active: 'Active', sold: 'Sold', analytics: 'Analytics' };
      const counts = { active: stall.length, sold: sold ? sold.length : null, analytics: analytics ? analytics.length : null };
      const pickTab = (id) => { setTab(id); navigate('/me/stall/' + id); };
      const onKey = (e) => {
        // Alt/Ctrl/Cmd+arrow belong to the browser (Back/Forward), not the tabs.
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
        e.preventDefault();
        const idx = TABS.indexOf(tab);
        let n = idx;
        if (e.key === 'ArrowRight') n = (idx + 1) % TABS.length;
        else if (e.key === 'ArrowLeft') n = (idx - 1 + TABS.length) % TABS.length;
        else if (e.key === 'Home') n = 0;
        else if (e.key === 'End') n = TABS.length - 1;
        pickTab(TABS[n]);
        e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
      };
      return h('div', { className: 'mystall-bar' }, h('div', { className: 'mystall-tabs', role: 'tablist', 'aria-label': 'My stall sections' },
        TABS.map(id => h('button', {
          key: id,
          className: `offer-tab ${tab === id ? 'active' : ''}`,
          role: 'tab',
          id: 'mystall-tab-' + id,
          'aria-selected': tab === id,
          'aria-controls': 'mystall-panel-' + id,
          tabIndex: tab === id ? 0 : -1,
          onClick: () => pickTab(id),
          onKeyDown: onKey
        }, labels[id], counts[id] != null && h('span', { className: 'filter-count' }, counts[id])))
      ),
      h('div', { className: 'stall-toolbar' },
        h('button', {
          className: `toggle-switch ${away ? '' : 'off'}`,
          role: 'switch',
          'aria-checked': away,
          'aria-label': 'Away mode (hide all listings)',
          disabled: awayErr,
          onClick: toggleAway
        }),
        h('span', { className: 'stall-away-text' },
          'Away Mode — ', awayErr
            ? "couldn't load whether it is on. Reload the page to try again."
            : (away
              ? 'all listings hidden' + (awayKept ? ` except ${awayKept} auction${awayKept === 1 ? '' : 's'} with bids` : '')
              : 'listings visible')
        ),
        // Vacation-return chip + inline date picker. When a return time is
        // scheduled, show a "Returns on …" chip; otherwise show a small
        // "Schedule return" link that opens a date input. Toggle-OFF clears
        // both ⇒ the chip + picker hide. Replaces the per-seller "I'll be
        // back" support ticket workflow.
        away && awayUntil && h('span', {
          className: 'dk-tag is-warn',
          title: 'Your listings come back within an hour of this date.'
        },
          'Returns ', new Date(awayUntil).toLocaleDateString()
        ),
        away && !awayUntil && !pickingAwayUntil && h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: () => {
            // Pre-fill with one week from today as a friendly default.
            const iso = localYmd(new Date(Date.now() + 7 * 86400_000));
            setAwayDraftDate(iso);
            setPickingAwayUntil(true);
          },
          title: 'Pick a date when your stall should auto-resume'
        }, 'Schedule return'),
        // Moving the date used to mean ending away mode first, which put every
        // listing back on sale in between.
        away && awayUntil && !pickingAwayUntil && h('button', {
          className: 'btn btn-ghost btn-sm',
          'data-testid': 'away-change-date',
          onClick: () => { setAwayDraftDate(localYmd(new Date(awayUntil))); setPickingAwayUntil(true); }
        }, 'Change date'),
        pickingAwayUntil && h('span', {
          className: 'inline-cta-row',
          // Escape from Set or Cancel closes the picker too; the date box handles its own.
          onKeyDown: e => { if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); setPickingAwayUntil(false); } }},
          h('input', {
            type: 'date',
            'aria-label': 'Stall return date',
            autoFocus: true,
            value: awayDraftDate,
            min: localYmd(new Date()),
            max: localYmd(new Date(Date.now() + 90 * 86400_000)),
            onChange: e => setAwayDraftDate(e.target.value),
            onKeyDown: e => {
              if (e.key === 'Enter') { e.preventDefault(); scheduleAwayReturn(); }
              else if (e.key === 'Escape') { e.preventDefault(); setPickingAwayUntil(false); }
            } }),
          h('button', {
            className: 'btn btn-accent btn-sm',
            onClick: scheduleAwayReturn
          }, 'Set'),
          h('button', {
            className: 'btn btn-ghost btn-sm',
            onClick: () => setPickingAwayUntil(false)
          }, 'Cancel')
        ),
        // Pending-offers chip — compact sibling to the per-row chip,
        // shown when at least one listing has a PENDING buyer offer so
        // a seller who just opened the stall sees the count before
        // scrolling. Amber tint matches the per-row chip.
        pendingOfferRows > 0 && h('a', {
          href: '/offers',
          className: 'dk-tag is-warn',
          title: `${pendingOfferRows} listing${pendingOfferRows === 1 ? '' : 's'} with pending buyer offers`
        },
          pendingOfferRows, ' ', pendingOfferRows === 1 ? 'listing' : 'listings', ' with offers'
        ),
        stall.length > 0 && h('a', { className: 'btn btn-accent btn-sm', href: '/sell' }, 'Sell an item'),
        // Share-stall quick link (batch 406). Tries the native Web Share
        // API first (native share sheet on mobile + desktop Chrome/Safari)
        // and falls back to clipboard. Gives sellers one-click posting to
        // Discord/Twitter/Steam groups. Silent success via the ✓ flash.
        //
        // Batch 878 — personalise the share payload with the seller's
        // display name + pitch text (same treatment as batch 877 on the
        // public stall's ShareStallButton). A Discord embed preview
        // reading "@Alice's stall on SkinBox · …" is much clickier than
        // the generic "My SkinBox stall".
        h('button', {
          className: 'btn btn-ghost btn-sm',
          title: `Share your public stall link (${window.location.origin}/stall/${me.id})`,
          onClick: (e) => shareOwnStall(me, e.currentTarget)
        }, 'Share stall'),
        stall.length > 0 && h('button', {
          className: 'btn btn-ghost btn-sm',
          onClick: openBulkAdjust,
          title: 'Apply a ±% adjustment to every active BUY NOW listing'
        }, 'Bulk price adjust')
        )
      );
    })(),
    // Tab-switched content region. Wrapped in a single role="tabpanel"
    // node (id + aria-labelledby track the active tab) so each MyStall
    // tab button has a matching panel target — mirroring the Profile /
    // Offers / Wallet tab panels. The match-ready prompt above stays
    // outside this panel: it's a header summary, not tab content.
    h('div', {
      role: 'tabpanel',
      id: 'mystall-panel-' + tab,
      'aria-labelledby': 'mystall-tab-' + tab
    },
    // Waiting for your item, and coming back to your Steam: one panel style
    // for both directions of a bot trade, the way skin sites show them — the
    // item, where the trade offer is (sent, accept in Steam, done), and the
    // security code our bot writes on the offer so he can tell it from an
    // impersonator's.
    // Under the tabs, in full on Active alone: above them it filled a phone's
    // screen, so opening Sold looked as if nothing had happened.
    tab !== 'active' && held.length > 0 && h('div', { className: 'dk-note is-warn', 'data-testid': 'stall-held-note' },
      h('span', { className: 'dk-grow' }, `${held.length} listing${held.length === 1 ? ' is' : 's are'} waiting for your item.`),
      h('a', { className: 'btn btn-ghost btn-sm', href: '/me/stall/active', onClick: (e) => focusPastOnUnmount(e.currentTarget, '#mystall-tab-active') }, 'Show')),
    tab === 'active' && held.length > 0 && h('div', {
      className: 'stall-held bot-offer-panel',
      role: 'region', 'aria-label': 'Listings waiting for your item'
    },
      h('div', { className: 'bot-offer-head' },
        h(BotPanelIcon, { kind: 'lock' }),
        h('div', { className: 'bot-offer-title' }, 'Waiting for your item', h('span', { className: 'bot-offer-count' }, held.length)),
        // Once every skin here has left his Steam there is no offer left
        // for him to accept, so don't send him to his trade offers.
        heldOfferToAccept && h('a', {
          className: 'btn btn-ghost bot-offer-link',
          href: 'https://steamcommunity.com/my/tradeoffers/',
          target: '_blank', rel: 'noopener noreferrer'
        }, 'Open Steam trade offers ↗')
      ),
      heldOfferToAccept && h('div', { className: 'bot-offer-tip' },
        'Our deposit offer asks for this one item and gives nothing back. Accept it only if its message shows the code next to the item here and it comes from our bot\'s Steam profile.'),
      held.map(row => {
        const l = row.listing || {};
        const e = row.escrow || {};
        const failed = e.custodyState === 'FAILED';
        const step = (e.custodyState === 'IN_ESCROW_HOLD' || e.custodyState === 'IN_TRADE_PROTECTION') ? 2 : (e.offerSent ? 1 : 0);
        return h('div', { key: l.id, 'data-listing-id': l.id, tabIndex: -1, className: 'stall-held-row bot-offer-row' },
          h('div', { className: 'item-thumb plate bot-offer-thumb' }, l.item ? h(ItemImage, { item: l.item, variant: 'mini' }) : null),
          h('div', { className: 'bot-offer-main' },
            h('div', { className: 'bot-offer-name' }, l.item?.name || 'Item', h('span', { className: 'bot-offer-price' }, fmt(l.price))),
            failed
              ? null
              : h(BotOfferSteps, { labels: ['Offer sent', 'Accept in Steam', e.inSteamHold ? 'Steam hold' : (e.inTradeProtection ? 'On hold' : 'Live on market')], active: step }),
            h('div', { className: 'bot-offer-msg' },
              e.message || 'Waiting for our bot to receive your item. Your listing goes live automatically after a safety hold once it arrives.')
          ),
          h('div', { className: 'bot-offer-side' },
            e.securityCode && h(BotSecurityCode, { code: e.securityCode, botSteamId: e.botSteamId, botName: e.botName }),
            h('button', { className: 'btn btn-ghost bot-offer-cancel', disabled: cancellingIds.includes(l.id), onClick: () => doCancel(l) }, 'Cancel')
          )
        );
      })
    ),
    tab === 'active' && botCustody.returning.length > 0 && (() => {
      const allBack = botCustody.returning.every(r => r.state === 'BACK');
      return h('div', {
        className: 'stall-returning bot-offer-panel' + (allBack ? ' is-done' : ''),
        role: 'region', 'aria-label': 'Items coming back to your Steam'
      },
        h('div', { className: 'bot-offer-head' },
          h(BotPanelIcon, { kind: allBack ? 'check' : 'return' }),
          h('div', { className: 'bot-offer-title' },
            allBack ? 'Back in your Steam' : 'Coming back to your Steam',
            h('span', { className: 'bot-offer-count' }, botCustody.returning.length)),
          !allBack && h('a', {
            className: 'btn btn-ghost bot-offer-link',
            href: 'https://steamcommunity.com/my/tradeoffers/',
            target: '_blank', rel: 'noopener noreferrer'
          }, 'Open Steam trade offers ↗')
        ),
        !allBack && h('div', { className: 'bot-offer-tip' },
          'A withdrawal offer only gives you your item and asks for nothing. Check its message shows the code next to the item here and it comes from our bot\'s Steam profile.'),
        botCustody.returning.map(r => {
          const step = r.state === 'BACK' ? 3 : r.state === 'OFFER_SENT' ? 1 : 0;
          return h('div', { key: r.listingId, className: 'stall-returning-row bot-offer-row' },
            h('div', { className: 'item-thumb plate bot-offer-thumb' }, r.item ? h(ItemImage, { item: r.item, variant: 'mini' }) : null),
            h('div', { className: 'bot-offer-main' },
              h('div', { className: 'bot-offer-name' }, r.name || r.item?.name || 'Item'),
              h(BotOfferSteps, { labels: ['Offer sent', 'Accept in Steam', 'Back in Steam'], active: step }),
              h('div', { className: 'bot-offer-msg' }, r.message)
            ),
            h('div', { className: 'bot-offer-side' },
              r.state !== 'BACK' && r.securityCode && h(BotSecurityCode, { code: r.securityCode, botSteamId: r.botSteamId, botName: r.botName }))
          );
        })
      );
    })(),
    // Self response-stats strip (batch 393). Renders the exact metrics
    // buyers see on the public stall page so the seller can self-audit.
    // Only shows when at least one metric is populated (backend nulls
    // below the 3/5 offer noise floors) — silent for new sellers so the
    // empty-stall view stays clean.
    tab === 'analytics' && (analytics !== null || analyticsErr) && selfStats && (selfStats.typicalResponseMs != null || selfStats.responseRatePct != null) && (() => {
      const hrs = selfStats.typicalResponseMs != null
        ? (selfStats.typicalResponseMs / 3_600_000)
        : null;
      const timeLabel = hrs == null
        ? null
        : hrs < 1
          ? Math.max(1, Math.round(hrs * 60)) + 'm'
          : hrs < 24
            ? Math.round(hrs) + 'h'
            : Math.round(hrs / 24) + 'd';
      const ratePct = selfStats.responseRatePct != null
        ? Math.round(selfStats.responseRatePct) : null;
      const slow = hrs != null && hrs > 24;
      const lowRate = ratePct != null && ratePct < 70;
      return h('div', {
        className: 'stall-fact',
        title: 'How your stall looks to buyers — exposed on the public stall hero. Improving both metrics lifts offer acceptance.'
      },
        h('span', { className: 'stall-fact-name' }, 'What buyers see'),
        timeLabel && h('span', null,
          'Typically responds in ',
          h('strong', { className: slow ? 'dk-warn' : undefined }, timeLabel)
        ),
        ratePct != null && h('span', null,
          h('strong', { className: lowRate ? 'dk-warn' : undefined }, ratePct + '%'),
          ' response rate'
        ),
        (slow || lowRate) && h('span', {
          className: 'dk-warn' }, slow ? 'Slow vs peers' : 'Low response rate')
      );
    })(),
    // Verification progress (batch 595). Silent for brand-new sellers
    // with 0 sales to keep the "welcome / empty stall" view clean.
    // Verified sellers see a single green chip confirming the badge;
    // unverified sellers see a progress strip with the exact remaining
    // threshold so there's no guessing.
    tab === 'analytics' && verify && verify.soldCount > 0 && h('div', {
      className: 'stall-fact',
      title: 'Verified sellers get a ✓ badge on every listing they own. ' + VERIFIED_SELLER_RULE + '.'
    },
      h('span', { className: 'stall-fact-name' }, verify.verified ? 'Verified seller' : 'Verified progress'),
      !verify.verified && verify.salesNeeded > 0 && h('span', null,
        h('strong', null, verify.salesNeeded),
        ' more sale' + (verify.salesNeeded === 1 ? '' : 's') + ' to go (' + verify.soldCount + ' of ' + verify.thresholdSales + ')'
      ),
      !verify.verified && verify.buyersNeeded > 0 && h('span', null,
        h('strong', null, verify.buyersNeeded),
        ' more buyer' + (verify.buyersNeeded === 1 ? '' : 's') + ' to go (' + verify.buyerCount + ' of ' + verify.thresholdBuyers + ' different buyers)'
      ),
      !verify.verified && verify.valueNeeded > 0 && h('span', null,
        h('strong', null, fmt(verify.valueNeeded)),
        ' more in sales to go (' + fmt(verify.totalValue) + ' of ' + fmt(verify.thresholdValue) + ')'
      ),
      // The rating gate applies at any sales count, so say so even while
      // sales are still short.
      !verify.verified && !verify.ratingOk && h('span', null,
        verify.salesNeeded > 0 || verify.buyersNeeded > 0 || verify.valueNeeded > 0 ? 'lift your rating to ' : 'Lift your rating to ',
        h('strong', { className: 'dk-warn' }, verify.thresholdRating + '★'),
        ' · currently ',
        h('strong', null,
          // Rounded down: 3.996 is under 4★ and must not read as 4★. Flooring
          // x * 100 as it comes read 2.3 as 2.29.
          verify.ratingAverage != null ? (Math.floor(Math.round(verify.ratingAverage * 10000) / 100) / 100) + '★' : '—',
          verify.ratingCount > 0 ? ' (' + verify.ratingCount + (verify.ratingCount === 1 ? ' review)' : ' reviews)') : ''
        )
      ),
      verify.verified && h('span', { className: 'dk-good' },
        'Verified badge active'
      )
    ),
    tab === 'analytics' && (
      analytics === null && analyticsErr
        ? h('div', { className: 'empty-inline', role: 'alert' },
            h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' }, 'Could not load your listing analytics.'),
            // The panel turns into a spinner; keep focus on the selected tab, not <body>.
            h('button', { className: 'btn btn-ghost btn-sm', onClick: (e) => { focusPastOnUnmount(e.currentTarget, '.mystall-tabs [role="tab"][aria-selected="true"]'); setAnalyticsErr(false); } }, 'Retry'))
      : analytics === null || !selfStatsIn
        // Keyed: the table is a new block, not the spinner grown and moved.
        ? h('div', { key: 'wait', className: 'spinner' })
        : analytics.length === 0
          ? h('div', { className: 'empty-inline empty-state' },
              h('div', { className: 'empty-icon empty-state-icon' }, h(MaterialIcon, { name: 'analytics', size: 38 })),
              h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' }, 'No analytics yet'),
              h('div', { className: 'empty-state-sub' },
                'List an item from your inventory and stats land here — views, how many copies are for sale, sales in the last 30 days, and how your price compares with the lowest.'),
              h('div', { className: 'empty-state-actions' },
                h('a', {
                  className: 'btn btn-accent',
                  href: '/sell'}, 'List an item')))
          : h('div', { className: 'analytics-grid' },
              // Toolbar — same CSV-export affordance the sold tab carries
              // so a seller running >50 listings can rank-sort offline in
              // Excel / build a re-pricing pivot on category-level demand.
              // Mirror the .mystall-sold-summary visual to keep the two
              // tabs consistent.
              h('div', { className: 'mystall-sold-summary' },
                h('span', { className: 'mystall-sold-label' }, 'Per-listing analytics · ' + analytics.length + ' active'),
                h('span', { className: 'mystall-sold-hint' },
                  'Views, sales in the last 30 days, and your price against the lowest one'),
                h('a', {
                  className: 'btn btn-ghost btn-sm',
                  href: '/api/listings/my-stall/analytics.csv',
                  title: 'Download the per-listing analytics for every active listing in your stall (capped at 500 rows) as CSV — useful for offline rank-sorting / pivot-table work in Excel.'
                }, csvLabel())
              ),
              // One grid for the header and every row (each a subgrid), so an
              // `auto` column is as wide in the header as in the rows. With a
              // grid per row the headings drifted off their numbers and a
              // seller read the price under "vs Floor".
              // Table roles so a screen reader ties each number to its column.
              h('div', { role: 'table', 'aria-label': 'Per-listing analytics', className: 'an-table' },
              h('div', { role: 'row', className: 'an-row an-head' },
                h('div', { role: 'columnheader' }, 'Item'),
                h('div', { role: 'columnheader', className: 'right' }, 'My Price'),
                h('div', { role: 'columnheader', className: 'right' }, 'vs Floor'),
                h('div', { role: 'columnheader', className: 'right' }, 'Views'),
                h('div', { role: 'columnheader', className: 'right' }, '30d Sold')),
              analytics.map(row => h('div', {
                key: row.listingId,
                role: 'row',
                className: 'an-row' },
                h('div', { role: 'cell', className: 'an-item' },
                  // No image, or a failed one, shows the category glyph: every name starts in line.
                  h('div', { className: 'item-thumb plate', 'aria-hidden': 'true'},
                    h(ItemImage, { item: { name: row.itemName, imageUrl: row.imageUrl, category: row.category }, variant: 'mini' })),
                  h('div', null,
                    // Name wraps: on a phone the column is ~80px and an ellipsis left
                    // "Scienti…" for both Scientist Gloves and Scientist Respirator.
                    h('div', { className: 'an-name' }, row.itemName || `#${row.itemId}`),
                    h('div', { className: 'dk-sub' }, `${row.itemRarity === 'Off-Market' ? 'Scarce' : (row.itemRarity || '—')} · ${row.category || '—'}`))),
                h('div', { role: 'cell', className: 'right an-num' }, fmt(row.price)),
                h('div', { role: 'cell', className: 'right an-num' + (parseFloat(row.floorDelta) > 0 ? ' dk-bad' : parseFloat(row.floorDelta) < 0 ? ' dk-good' : '') },
                  row.floorDelta == null ? '—' : (parseFloat(row.floorDelta) >= 0 ? '+' : '') + fmt(row.floorDelta)),
                h('div', { role: 'cell', className: 'right an-num' }, Number(row.viewCount || 0).toLocaleString()),
                h('div', { role: 'cell', className: 'right an-num' }, row.itemSales30d > 0 ? Number(row.itemSales30d).toLocaleString() : '—')
              )))
            )
    ),
    // Earnings strip (batch 605). Three chips: lifetime / 30d / 7d —
    // revenue + sold count per window. Silent until at least one sale
    // has happened so the "welcome new seller" view stays clean.
    tab === 'sold' && earnings && earnings.soldLifetime > 0 && h('div', {
      className: 'stall-fact',
      title: 'Gross revenue shown (listing price the buyer paid). ' +
             'Net-of-fee credits land in your Wallet transaction history.'
    },
      h('span', { className: 'stall-fact-name' }, 'Sales before fees'),
      h('span', null,
        'Lifetime: ',
        h('strong', null, maskEarn(earnings.lifetimeRevenue)),
        ' · ',
        earnings.soldLifetime + ' sold'
      ),
      // The public stall counts a sale once its trade is finished.
      earnings.soldOpen > 0 && h('span', { 'data-stat': 'sold-open' },
        `${earnings.soldOpen} of these ${earnings.soldOpen === 1 ? 'is' : 'are'} still open. Your public stall shows a sale once it is complete.`),
      // The 30-day card below shows this window in full.
      earnings.sold30d > 0 && !rollup30d && h('span', null,
        'Past 30d: ',
        h('strong', null, maskEarn(earnings.revenue30d)),
        ' · ',
        earnings.sold30d + ' sold'
      ),
      earnings.sold7d > 0 && h('span', null,
        'Past 7d: ',
        h('strong', { className: 'dk-good' }, maskEarn(earnings.revenue7d)),
        ' · ',
        earnings.sold7d + ' sold'
      ),
      // Batch 872 — past-24h chip. Fresh "today's haul" figure so
      // sellers see live feedback on pricing experiments without
      // having to wait for the 7d window to move. Only renders when
      // there's been at least one sale in the window so a dormant
      // seller's strip stays uncluttered.
      earnings.sold24h > 0 && h('span', {
        title: 'Revenue + sold count across the last 24 hours — live pricing-experiment feedback'
      },
        'Past 24h: ',
        h('strong', { className: 'dk-good' }, maskEarn(earnings.revenue24h)),
        ' · ',
        earnings.sold24h + ' sold'
      ),
      // Batch 709 — lifetime fees chip. Only rendered when the seller
      // has actually paid fees (soldLifetime > 0 and fees > 0), keeps
      // the row clean for first-time sellers. Muted color because this
      // is a cost, not a gain.
      parseFloat(earnings.lifetimeFees || 0) > 0 && h('span', {
        title: `Platform fees (2% of each settled sale) collected by ${BRAND.name} across your lifetime. Counted only on VERIFIED trades.`
      },
        'Fees paid: ',
        h('strong', null, maskEarn(earnings.lifetimeFees))
      )
    ),
    tab === 'sold' && (
      soldErr
        ? h(LoadFailed, { title: "Couldn't load your sold history",
            text: "Your payout history is safe. Check your connection and try again.",
            onRetry: (e) => { focusPastOnUnmount(e.currentTarget, '.mystall-tabs [role="tab"][aria-selected="true"]'); setSoldErr(false); } })
        : sold === null
          ? h('div', { className: 'spinner' })
          : sold.length === 0
          ? h('div', { className: 'empty-inline empty-state' },
              h('div', { className: 'empty-icon empty-state-icon' }, h(MaterialIcon, { name: 'inbox', size: 38 })),
              h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
                "No sales yet"),
              h('div', { className: 'empty-state-sub' },
                "Your sales land here with the gross, platform fee, and payout. List an item; it shows up in this tab as soon as someone buys it."),
              // Batch 914 — same CTA pattern as the empty-active stall
              // state. One click to /sell gives the seller an on-ramp
              // back to the flow that seeds the future sales history.
              h('div', { className: 'empty-state-actions' },
                h('a', {
                  className: 'btn btn-accent',
                  href: '/sell'}, 'List an item')
              )
            )
          : h('div', null,
              // Batch 1032 — overflow banner when the server's 200-row
              // cap trims the payload. Silent for ordinary sellers
              // (soldRowCount == sold.length); only surfaces once a
              // prolific seller crosses the cap.
              soldRowCount != null && sold.length > 0 && soldRowCount > sold.length && h('div', {
                className: 'dk-note',
                title: 'Only the newest 200 are listed. Download the CSV to see them all.'
              },
                h('span', null,
                  'Showing most recent ',
                  h('strong', null, sold.length),
                  ' of ',
                  h('strong', null, soldRowCount),
                  ' sales. Use CSV export for the full history.')
              ),
              // 30-day rollup card — CSFloat Visual §23. Only rendered when
              // the seller has at least one sale in the last 30 days so a
              // dormant stall doesn't show a "$0.00 · 0 sales" stub. Sits
              // above the all-time gross summary so seasonal sellers see
              // the recent number first.
              rollup30d && h('div', {
                className: 'stall-rollup' },
                h('div', { className: 'admin-stat' },
                  h('div', { className: 'admin-stat-label' }, '30d sales'),
                  h('div', { className: 'admin-stat-val' }, rollup30d.count)
                ),
                h('div', { className: 'admin-stat' },
                  h('div', { className: 'admin-stat-label' }, '30d gross'),
                  // Privacy-mask seller revenue — consistent with maskEarn
                  // on the earnings hero strip above.
                  h('div', { className: 'admin-stat-val' }, maskEarn(rollup30d.gross))
                ),
                h('div', { className: 'admin-stat' },
                  h('div', { className: 'admin-stat-label' }, '30d net'),
                  h('div', { className: 'admin-stat-val green' }, maskEarn(rollup30d.net))
                ),
                rollup30d.topItem && h('div', { className: 'admin-stat', title: `${rollup30d.topItem}: best-selling item over the last 30d by total revenue (${maskEarn(rollup30d.topItemGross)})` },
                  h('div', { className: 'admin-stat-label' }, 'Top seller'),
                  h('div', {
                    className: 'admin-stat-val is-text' }, rollup30d.topItem)
                )
              ),
              h('div', { className: 'mystall-sold-summary' },
                h('span', { className: 'mystall-sold-label' }, 'Gross · last ' + soldShown.length + (soldShown.length === 1 ? ' sale' : ' sales')),
                // Privacy-mask seller revenue — consistent with maskEarn
                // on the earnings hero strip above.
                h('span', { className: 'mystall-sold-total' }, maskEarn(soldTotal)),
                h('span', { className: 'mystall-sold-hint' },
                  h('span', { className: 'mystall-dot' }, '· '), 'Net after 2% fee ',
                  h('span', null, maskEarn(soldNet))
                ),
                h('span', { className: 'dk-right' },
                  h(DateRangeFilter, {
                    from: soldDateFrom,
                    to:   soldDateTo,
                    onChange: ({ from, to }) => { setSoldDateFrom(from); setSoldDateTo(to); }
                  })
                ),
                h('a', {
                  className: 'btn btn-ghost btn-sm',
                  href: appendDateRange('/api/listings/my-stall/sold.csv', soldDateFrom, soldDateTo),
                  title: 'Download the last 1,000 of your settled sales as CSV — pairs with the wallet transactions export for accounting. Honours the date filter when set.'
                }, csvLabel())
              ),
              h('div', { className: 'recent-sales-list' },
                soldShown.length === 0 && h('div', { className: 'recent-sales-row' },
                  h('span', { className: 'recent-sales-time' }, 'No sales in this date range.')),
                soldShown.map(l => h('div', { key: l.id, className: 'recent-sales-row' },
                  h('div', { className: 'sold-item' },
                    h('div', { className: 'item-thumb plate' }, h(ItemImage, { item: l.item, alt: '', variant: 'mini' })),
                    h('span', { title: l.item?.name || 'Item', className: 'sold-name' }, l.item?.name || 'Item')
                  ),
                  h('span', { className: 'recent-sales-price' }, maskEarn(l.price),
                    h('div', { className: 'dk-sub', title: 'After the 2% fee' }, 'You get ', maskEarn(sellerPayout(l.price)))),
                  h('span', { className: 'recent-sales-time' }, timeAgo(l.soldAt || l.updatedAt || l.listedAt))
                ))
              )
            )
    ),
    // Slow movers banner — listings sitting >14 days with zero offers
    // and zero watchers are stale inventory worth re-pricing or pulling.
    // Amber tint, dismissible-via-action (re-price one of the items
    // makes the row drop out automatically). Renders ABOVE the stall
    // list so the seller sees it on tab open.
    tab === 'active' && slowMovers.length > 0 && h('div', {
      className: 'dk-note is-warn' },
            h('div', { className: 'dk-grow' },
        h('div', { className: 'dk-note-title' },
          slowMovers.length, ' slow mover',
          slowMovers.length === 1 ? '' : 's',
          ': over 14 days, no offers or watchers'),
        h('div', null,
          'Lower the price with Bulk price adjust, or remove them',
          slowMovers.length <= 5 ? ': ' : '.',
          slowMovers.length <= 5 && h('span', null,
            slowMovers.map(l => l.item?.name).filter(Boolean).join(', '))
        )
      )
    ),
    // Batch 1033 — overflow banner when the server's 500-row cap trims
    // the Active tab payload. Silent for ordinary sellers; only
    // surfaces once a prolific seller crosses the cap so they know
    // the rest of their stall lives in the CSV export.
    tab === 'active' && stallTotal != null && stall.length > 0 && stallTotal > stall.length && h('div', {
      className: 'dk-note',
      title: 'Only 500 listings are shown. Download the CSV to see them all.'
    },
      h('span', null,
        'Showing most recent ',
        h('strong', null, stall.length),
        ' of ',
        h('strong', null, stallTotal),
        ' active listings. Use Export CSV for the full list.')
    ),
    // The price on each row is before the fee.
    tab === 'active' && !(stallTotal > stall.length) && (() => {
      const live = stall.filter(l => !l.hidden && l.listingType !== 'AUCTION');
      return live.length > 0 && h('p', { className: 'dk-hint', style: { marginBottom: 12 }, 'data-testid': 'stall-net' },
        live.length === 1 ? 'You receive ' : `Your ${live.length} ${live.length < stall.length ? 'visible Buy Now ' : ''}listings: you receive `,
        h('strong', null, maskEarn(sellerPayoutTotal(live.map(l => l.price)))),
        live.length === 1 ? ' when your Buy Now listing sells, after the 2% fee.' : ' if all sell, after the 2% fee.');
    })(),
    // Batch 772 — active-tab filter chips. Counts compute over the
    // full stall so the chip labels stay truthful regardless of
    // which chip is active. Only rendered on the active tab and when
    // there's more than one type of listing to bother filtering.
    tab === 'active' && (stall.length > 3 || stallSearch) && (() => {
      const counts = {
        ALL:      stall.length,
        BUY_NOW:  stall.filter(l => l.listingType !== 'AUCTION' && !l.hidden).length,
        AUCTION:  stall.filter(l => l.listingType === 'AUCTION' && !l.hidden).length,
        HIDDEN:   stall.filter(l => l.hidden).length
      };
      // Skip the chip row when the seller only has one kind — no value in
      // offering a filter with a single non-zero bucket.
      const nonZero = ['BUY_NOW','AUCTION','HIDDEN'].filter(k => counts[k] > 0).length;
      // A saved chip whose bucket emptied shows as All (the list does too).
      const activeChip = (stallTypeFilter !== 'ALL' && counts[stallTypeFilter] > 0) ? stallTypeFilter : 'ALL';
      const kinds = stall.length > 3 && nonZero > 1, search = stall.length > 20 || stallSearch;
      if (!kinds && !search) return null;
      return h('div', { className: 'sell-filter-bar' },
        kinds && h('div', { role: 'group', 'aria-label': 'Listing type', className: 'dk-chips stall-types' },
          [
            { id: 'ALL',     label: 'All' },
            { id: 'BUY_NOW', label: 'Buy Now' },
            { id: 'AUCTION', label: 'Auctions' },
            { id: 'HIDDEN',  label: 'Hidden' }
          ].map(opt => h('button', {
            key: opt.id,
            className: `wallet-tx-filter-chip ${activeChip === opt.id ? 'active' : ''}`,
            'aria-pressed': activeChip === opt.id,
            onClick: () => setStallTypeFilterPersist(opt.id),
            disabled: counts[opt.id] === 0 && opt.id !== 'ALL'
          }, `${opt.label} · ${counts[opt.id]}`))),
        search && h('input', {
          className: 'sell-filter-search', type: 'search',
          placeholder: 'Search your listings…', 'aria-label': 'Search your listings',
          value: stallSearch, onChange: e => setStallSearch(e.target.value)
        }));
    })(),
    tab === 'active' && (stall.length === 0
      ? h('div', { className: 'empty-inline empty-state' },
          h('div', { className: 'empty-icon empty-state-icon' }, h(MaterialIcon, { name: 'inbox', size: 38 })),
          h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
            'Your stall is empty'),
          h('div', { className: 'empty-state-sub' },
            `List an item to start selling — pick from your Steam inventory or anything you bought on ${BRAND.name}. Bulk-list at one price is available too.`),
          // Batch 914 — concrete CTA on an empty stall. Matches the
          // pattern from the empty-cart (batch 427), empty-watchlist
          // (batch 428), empty-buy-orders (batch 901), empty-public-
          // stall (batch 900), and empty-transactions (batch 902)
          // states — every dead-end gets at least one actionable
          // on-ramp instead of bare instructional copy.
          h('div', { className: 'empty-state-actions' },
            h('a', {
              className: 'btn btn-accent',
              href: '/sell'}, 'Sell an item'),
            h('a', {
              className: 'btn btn-ghost',
              href: '/db',
              title: `Research what sells on ${BRAND.name} : sales, listings and lowest price for each item.`
            }, 'Browse catalogue')
          )
        )
      : h('div', { className: 'stall-list' },
          (() => {
            // Apply the batch-772 type filter. ALL keeps the existing
            // behaviour; HIDDEN narrows to hidden rows regardless of
            // listing type; BUY_NOW / AUCTION narrow to the matching
            // non-hidden listings.
            //
            // The saved chip only applies while the chip row is on screen
            // to change it (more than 3 rows, 2+ non-empty kinds) and its
            // bucket is non-empty — otherwise un-hiding the last hidden row
            // left "No hidden listings." over a stall of live ones with no
            // way back, even after reopening.
            const typeCount = (k) => k === 'HIDDEN' ? stall.filter(l => l.hidden).length
              : k === 'AUCTION' ? stall.filter(l => l.listingType === 'AUCTION' && !l.hidden).length
              : stall.filter(l => l.listingType !== 'AUCTION' && !l.hidden).length;
            const chipsShown = stall.length > 3 &&
              ['BUY_NOW','AUCTION','HIDDEN'].filter(k => typeCount(k) > 0).length > 1;
            const typeFilter = (stallTypeFilter !== 'ALL' && chipsShown && typeCount(stallTypeFilter) > 0)
              ? stallTypeFilter : 'ALL';
            const filteredByType = typeFilter === 'ALL' ? stall
              : typeFilter === 'HIDDEN' ? stall.filter(l => l.hidden)
              : typeFilter === 'AUCTION' ? stall.filter(l => l.listingType === 'AUCTION' && !l.hidden)
              : stall.filter(l => l.listingType !== 'AUCTION' && !l.hidden);
            // Drop any listing whose item DTO didn't hydrate (null `item`).
            // The stall rows below dereference l.item.name / l.item.id
            // UNGUARDED (12659/12682/12713/12719 — note 12699 already uses
            // l.item?.viewCount, so the nullability was known but only
            // half-guarded), so a single null-item row throws a TypeError
            // into the ErrorBoundary and wedges the entire MyStall modal
            // UNRECOVERABLY. Same crash class + fix as the WatchlistModal
            // null-item guard (commit 7166d3e). Filtering here (not just at
            // the .map) keeps the length-check empty-state honest too.
            const find = stallSearch.trim().toLowerCase();
            const filtered = filteredByType.filter(l => l?.item && (!find || (l.item.name || '').toLowerCase().includes(find)));
            return filtered.length === 0
              ? [h('div', { key: 'empty', className: 'empty-inline' },
                  h('div', { className: 'empty-state-title' },
                    find ? 'No listings match your search.' : `No ${typeFilter === 'ALL' ? 'active' : typeFilter.toLowerCase().replace('_', ' ')} listings.`))]
              : filtered.map(l => h('div', { key: l.id, 'data-listing-id': l.id, className: `stall-row ${l.hidden ? 'hidden-listing' : ''}` },
            h('div', { className: 'item-thumb plate' }, h(ItemImage, { item: l.item, alt: '', variant: 'thumb' })),
            h('div', { className: 'stall-row-main' },
              // title: a phone cuts the name (and its chips) with an ellipsis.
              h('div', { className: 'item-name', title: l.item.name + (l.hidden ? ' · HIDDEN' : '') }, l.item.name,
                l.hidden && h('span', { className: 'dk-tag' }, 'HIDDEN'),
                // Batch 722 — "⚠ reported" chip for sellers. Fires when
                // a listing has at least one pending report from a
                // buyer. Lets the seller know staff is about to review.
                // Intentionally does NOT surface the count (keeps
                // reporters anonymous) or the reason (protects from
                // retaliation). Plain tooltip nudges the seller to
                // review the description / images / pricing for
                // anything that might trip a moderation flag.
                (l.reportCount || 0) > 0 && h('span', {
                  className: 'dk-tag is-warn',
                  title: 'This listing has been flagged by one or more buyers. Staff will review — no action needed on your end unless you want to pre-emptively fix anything misleading.'
                }, 'reported'),
                // Watcher-count chip — silent when zero so a fresh stall
                // isn't visually noisy. Tooltip explains the signal so a
                // seller knows whether to consider a price drop.
                stallWatcherCounts[l.item.id] > 0 && h('span', {
                  className: 'dk-tag',
                  title: `${stallWatcherCounts[l.item.id]} ${stallWatcherCounts[l.item.id] === 1 ? 'buyer has' : 'buyers have'} starred this item — they're watching for a deal`
                }, stallWatcherCounts[l.item.id], ' watching'),
                // Item view-count chip (batch 864) — shows sellers how
                // much detail-page traffic their listing is pulling.
                // Pairs with the watcher chip: high views + low watchers
                // means people look but don't star (listing is meh);
                // high watchers + stagnant views means interest but no
                // new eyeballs (needs re-promotion). Silent under 10 so
                // a fresh listing isn't visually noisy. Muted text (not
                // a colored chip) to stay below the priority of the
                // actionable demand signals.
                Number(l.item?.viewCount) >= 10 && h('span', {
                  className: 'dk-tag',
                  title: `${Number(l.item.viewCount).toLocaleString()} lifetime item-detail opens. High views with no watchers means people look but don't star — check the price, description, or condition.`
                }, Number(l.item.viewCount).toLocaleString(), ' views'),
                // Buy-order demand chip (batch 415). Renders when at least
                // one buyer has a standing buy order on this item —
                // signals "someone is ready to auto-buy at $X if you
                // price to match". Amber to distinguish from the blue
                // watcher chip. Clicking opens the item page where the
                // seller can see the full buy-order queue.
                (() => {
                  const demand = stallBuyOrderDemand[l.item.id];
                  if (!demand || !(demand.count > 0)) return null;
                  const priced = parseFloat(l.price) || 0;
                  const best   = parseFloat(demand.bestBid) || 0;
                  const closesDeal = best > 0 && priced > 0 && best >= priced;
                  return h('a', {
                    href: '/item/' + l.item.id,
                    onClick: (e) => { e.stopPropagation(); followInternalLink(e); },
                    className: 'dk-tag ' + (closesDeal ? 'is-good' : 'is-warn'),
                    title: closesDeal
                      ? `${demand.count} buy order${demand.count === 1 ? '' : 's'} · best bid ${fmt(best)} already meets your ${fmt(priced)} ask — selling at current price will auto-match.`
                      : `${demand.count} buy order${demand.count === 1 ? '' : 's'} on this item · best bid ${fmt(best)}. Drop your price to ≤ ${fmt(best)} to auto-match.`
                  }, demand.count, demand.count === 1 ? ' buy order' : ' buy orders', best > 0 ? ` · best ${fmt(best)}` : '');
                })()
              ),
              editing === l.id
                ? h('div', { className: 'stall-edit' },
                    h('div', { className: 'stall-edit-fields' },
                      // Batch 825 — Enter submits, Esc cancels on the
                      // inline edit form. A seller editing 20 prices
                      // sequentially kept having to reach for the
                      // mouse to hit Save; keyboard parity cuts that
                      // to a typing-only flow.
                      h('label', null, 'Price in US dollars', h('input', {
                        className: 'price-input',
                        inputMode: 'decimal',
                        value: editPrice,
                        onChange: e => setEditPrice(e.target.value),
                        onKeyDown: (e) => {
                          if (e.key === 'Enter') { e.preventDefault(); saveEdit(l.id); }
                          else if (e.key === 'Escape') { e.preventDefault(); closeEdit(); }
                        },
                        // The edit takes US dollars while the page shows the
                        // viewer's currency; say so rather than let €10 be saved as $10.
                        title: 'Enter the price in US dollars. Prices elsewhere on this page are converted to your display currency.',
                        'aria-label': 'Price in US dollars',
                        autoFocus: true
                      })),
                      h('label', { className: 'is-wide' }, 'Listing description', h('input', {
                        className: 'price-input',
                        value: editDesc,
                        maxLength: 500,
                        onChange: e => setEditDesc(e.target.value),
                        onKeyDown: (e) => {
                          if (e.key === 'Enter') { e.preventDefault(); saveEdit(l.id); }
                          else if (e.key === 'Escape') { e.preventDefault(); closeEdit(); }
                        },
                        placeholder: 'Optional, up to 500 characters',
                        'aria-label': 'Listing description (max 500 characters)'})),
                      h('label', null, 'Auto-accept offers', h('span', { className: 'dk-field' }, h('input', {
                        className: 'price-input',
                        value: editAutoPct,
                        onChange: e => setEditAutoPct(e.target.value.replace(/[^0-9.]/g, '')),
                        onKeyDown: (e) => {
                          if (e.key === 'Enter') { e.preventDefault(); saveEdit(l.id); }
                          else if (e.key === 'Escape') { e.preventDefault(); closeEdit(); }
                        },
                        placeholder: 'Off',
                        title: 'Auto-accept offers at or above this % discount (blank = off). e.g. 20 = accept offers ≥ 80% of ask.',
                        'aria-label': 'Auto-accept offers at this % below ask (1–50, blank = off)',
                        inputMode: 'numeric'}), '% below price'))
                    ),
                    parseFloat(l.item?.steamPrice) > 0 && h('div', { className: 'price-suggest-row' },
                      h('button', {
                        type: 'button', className: 'price-suggest-chip',
                        onClick: () => setEditPrice(parseFloat(l.item.steamPrice).toFixed(2))
                      },
                        h('span', { className: 'price-suggest-chip-label' }, 'Steam price'),
                        h('span', { className: 'price-suggest-chip-amt' }, fmtUsd(l.item.steamPrice)))),
                    // Batch 649 — live preview. Mirrors the sell-form
                    // preview from batch 646 so the seller sees exactly
                    // what the threshold resolves to before saving.
                    (() => {
                      const pct = parseFloat(editAutoPct);
                      const newP = parseMoneyInput(editPrice) || parseFloat(l.price) || 0;
                      if (!Number.isFinite(pct) || pct <= 0 || newP <= 0) return null;
                      if (pct > 50 || !Number.isInteger(pct)) return h('div', { className: 'dk-hint dk-bad' },
                        'Auto-accept % must be a whole number from 1 to 50. Fix it before saving.');
                      const threshold = Math.round(Math.round(newP * 100) * (100 - pct) / 100) / 100;
                      return h('div', {
                        className: 'dk-hint dk-good' }, `✓ Offers of ${fmtUsd(threshold)} or higher will auto-accept (${pct}% off ${fmtUsd(newP) }).`);
                    })(),
                    // Batch 894 — live "payout after fees" preview when
                    // the seller types a new price. Shows what lands in
                    // the wallet (gross − 2% platform fee). Silent when
                    // the price hasn't changed (no decision to make).
                    (() => {
                      const newP = parseMoneyInput(editPrice);
                      const oldP = parseFloat(l.price) || 0;
                      if (!Number.isFinite(newP) || newP <= 0) return null;
                      if (Math.abs(newP - oldP) < 0.005) return null;
                      const netNew = sellerPayout(newP);
                      const netOld = sellerPayout(oldP);
                      const delta = netNew - netOld;
                      const deltaStr = (delta >= 0 ? '+' : '') + fmtUsd(delta);
                      const tone = delta > 0 ? 'dk-good' : delta < 0 ? 'dk-bad' : undefined;
                      return h('div', {
                        className: 'dk-hint',
                        title: 'Your wallet receives 98% of the sale price (2% platform fee)'
                      },
                        'Payout: ',
                        h('strong', null, fmtUsd(netNew)),
                        ' ',
                        h('span', { className: tone }, `(${deltaStr} vs. current ${fmtUsd(netOld)})`)
                      );
                    })(),
                    h('div', { className: 'dk-actions' },
                      h('button', { className: 'btn btn-accent btn-sm', onClick: () => saveEdit(l.id) }, 'Save'),
                      h('button', { className: 'btn btn-ghost btn-sm', onClick: closeEdit, 'aria-label': 'Cancel price edit' }, 'Cancel')
                    )
                  )
                : h('div', { className: 'item-sub' },
                    l.item.category + ' · listed ' + timeAgo(l.listedAt).replace(/^Just now$/, 'just now'),
                    // Auction signal chip — shows type, current bid / bid
                    // count, and a time-to-close so the seller can spot
                    // hot auctions at a glance. Only renders for AUCTION
                    // rows; BUY_NOW stays clean.
                    l.listingType === 'AUCTION' && h('span', {
                      className: 'dk-tag',
                      title: l.expiresAt
                        ? `Auction ends at ${new Date(l.expiresAt).toLocaleString()}`
                        : 'Auction listing'
                    },
                      (() => {
                        if (!l.expiresAt) return 'Auction';
                        const ms = l.expiresAt - serverNow();
                        if (ms <= 0) return 'Ended';
                        const d  = Math.floor(ms / 86400000);
                        const h1 = Math.floor((ms % 86400000) / 3600000);
                        const m  = Math.floor((ms % 3600000) / 60000);
                        // The market cards' form: "1d 8h", not "32h 57m".
                        return d > 0 ? `ends in ${d}d${h1 ? ` ${h1}h` : ''}` : h1 > 0 ? `ends in ${h1}h ${m}m` : `ends in ${m}m`;
                      })(),
                      (l.bidCount ?? 0) > 0
                        ? ` · ${l.bidCount} bid${l.bidCount === 1 ? '' : 's'}`
                        : ' · no bids yet'
                    ),
                    l.description && h('span', { className: 'stall-row-note' }, '"' + l.description + '"'),
                    // Best-offer chip — renders when the seller has at
                    // least one PENDING buyer offer on this listing.
                    // One click routes straight to the Offers tab so
                    // the seller can respond without hunting.
                    (() => {
                      const o = offerMap[l.id];
                      if (!o || !(o.count > 0)) return null;
                      const pct = Math.max(0, Math.round(
                        (1 - parseFloat(o.bestAmount) / parseFloat(l.price)) * 100));
                      return h('a', {
                        href: '/offers',
                        onClick: (e) => { e.stopPropagation(); followInternalLink(e); },
                        className: 'dk-tag is-warn',
                        title: `${o.count} pending offer${o.count === 1 ? '' : 's'} · best ${fmt(o.bestAmount)}${pct > 0 ? ` (−${pct}% vs ask)` : ''}`
                      },
                        'Best offer ', fmt(o.bestAmount),
                        o.count > 1 ? ` · ${o.count}` : ''
                      );
                    })()
                  )
            ),
            editing === l.id
              ? null
              : h('div', { className: 'stall-row-actions' },
                  h('div', { className: 'price-val' }, bidTag(l), fmt(l.currentBid ?? l.price)),
                  // Auctions with live bids are price-locked (server-side
                  // guard in ListingController.updateStall). Surface that
                  // up-front so the seller doesn't click Edit and hit a
                  // confusing 400 — the proper escape hatch is cancel +
                  // relist, which is the Remove button a few chips over.
                  (l.listingType === 'AUCTION' && (l.bidCount ?? 0) > 0)
                    ? h('button', {
                        className: 'btn btn-ghost btn-sm',
                        disabled: true,
                        title: "Auctions with bids are locked — they settle when the timer ends",
                        // Every row's buttons otherwise read the same to a screen reader.
                        'aria-label': `Price locked on ${l.item?.name || 'listing #' + l.id}`
                      }, 'Price locked')
                    : h('button', { className: 'btn btn-ghost btn-sm', onClick: () => startEdit(l), 'data-edit-listing': l.id, 'aria-label': `Edit price of ${l.item?.name || 'listing #' + l.id}` }, 'Edit'),
                  // Match-top-bid quick-action (batch 416). Renders only
                  // when a standing buy order exists on this item at a
                  // price BELOW the seller's current ask — one click
                  // drops the listing to `bestBid` which triggers the
                  // auto-match on the next buy-order tryMatch sweep.
                  // Auction listings with live bids can't be edited this
                  // way (server guard) — skip the button for those.
                  (() => {
                    const demand = stallBuyOrderDemand[l.item.id];
                    if (!demand || !(demand.count > 0)) return null;
                    const priced = parseFloat(l.price) || 0;
                    const best   = parseFloat(demand.bestBid) || 0;
                    if (!(best > 0 && priced > 0 && best < priced)) return null;
                    // Buy orders only fill visible Buy Now listings; on an
                    // auction or a hidden row this would just cut the price.
                    if ((l.listingType || 'BUY_NOW') !== 'BUY_NOW' || l.hidden) return null;
                    return h('button', {
                      className: 'btn btn-ghost btn-sm is-match',
                      title: `Drop this listing's price to ${fmt(best)} — the top standing buy order will auto-fill within seconds.`,
                      onClick: async () => {
                        if (!await askConfirm({
                          title: `Drop price from ${fmt(priced)} to ${fmt(best)} to match the top buy order?`, body: 'The listing will auto-fill.',
                          amount: { label: 'You receive after the 2% fee', value: fmt(sellerPayout(best)) },
                          confirmLabel: `Drop to ${fmt(best)}`, cancelLabel: `Keep ${fmt(priced)}`
                        })) return;
                        const res = await updateStallListing(l.id, { price: best });
                        if (res && (res.error || res.code)) {
                          toast(res.message || res.error || 'Could not update price', 'err');
                          return;
                        }
                        toast(`Listing dropped to ${fmt(best)} — expect auto-match shortly.`, 'ok');
                        load();
                      }
                    }, 'Match ', fmt(best));
                  })(),
                  (() => {
                    // The server refuses to hide an auction once it has bids.
                    const lockedHide = !l.hidden && l.listingType === 'AUCTION' && (l.bidCount ?? 0) > 0;
                    return h('button', {
                      className: 'btn btn-ghost btn-sm', disabled: lockedHide,
                      title: lockedHide ? 'Auctions with bids stay visible until they settle' : undefined,
                      // Every row's buttons otherwise read the same to a screen reader.
                      'aria-label': `${l.hidden ? 'Show' : 'Hide'} ${l.item?.name || 'listing #' + l.id}`,
                      onClick: () => { markLeaving(l.id, 'hide'); toggleHidden(l); }
                    }, l.hidden ? 'Show' : 'Hide');
                  })(),
                  // Copy a direct link to this listing's item detail page —
                  // sellers paste it into Discord / Steam groups to drive
                  // traffic. Falls back to the copy box on old browsers
                  // without Clipboard API access.
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    title: 'Copy a link to this listing',
                    'aria-label': `Copy a link to ${l.item?.name || 'listing #' + l.id}`,
                    onClick: async () => {
                      // ?listing= opens on this listing; the bare item page leads with
                      // the cheapest copy, often another seller's.
                      const url = `${window.location.origin}/item/${l.item.id}?listing=${l.id}`;
                      try {
                        if (navigator.clipboard?.writeText) {
                          await navigator.clipboard.writeText(url);
                          toast('Link copied to clipboard.', 'ok');
                        } else {
                          askCopy('Copy this link', url);
                        }
                      } catch (_) { askCopy('Copy this link', url); }
                    }
                  }, 'Link'),
                  // csfloat parity: an auction locks once it has its first bid,
                  // so the server rejects the cancel (AUCTION_HAS_BIDS). Show a
                  // disabled lock instead of a live ✕ so the seller isn't invited
                  // to click a button that can only fail — the auction must settle
                  // when it ends. No-bid auctions and Buy-Now listings cancel as
                  // before.
                  (l.listingType === 'AUCTION' && (l.bidCount ?? 0) > 0)
                    ? h('button', {
                        className: 'btn btn-ghost btn-sm',
                        disabled: true,
                        title: 'This auction has bids and can no longer be cancelled — it settles when it ends.',
                        'aria-label': `Auction locked — ${l.item?.name || 'listing #' + l.id} has active bids`
                      }, h(MaterialIcon, { name: 'lock', size: 14 }))
                    : botCustody.heldListingIds.includes(l.id)
                    // The bot holds this skin: cancelling sends it back to
                    // the seller's Steam, so the button says Withdraw.
                    ? h('button', {
                        className: 'btn btn-ghost stall-withdraw btn-danger btn-sm',
                        title: 'Take it off sale and send it back to your Steam',
                        'aria-label': 'Withdraw to Steam',
                        disabled: cancellingIds.includes(l.id),
                        onClick: () => doCancel(l)
                      }, 'Withdraw')
                    : h('button', {
                        className: 'btn btn-ghost btn-danger btn-sm',
                        title: 'Cancel listing',
                        'aria-label': `Cancel listing for ${l.item?.name || 'listing #' + l.id}`,
                        // aria-disabled keeps focus here if the cancel is refused; doCancel ignores repeat clicks.
                        'aria-disabled': cancellingIds.includes(l.id) || undefined,
                        onClick: () => { markLeaving(l.id, 'cancel'); doCancel(l); }
                      }, '✕')
                )
          ));
          })()
        )
    ),
    // What a seller needs now and then sits under the list, not before it:
    // what the shelf adds up to, the CSV, and taking everything down.
    tab === 'active' && stall.length > 0 && h('div', { className: 'stall-foot' },
      // Book-value chip — neutral signal, silent when the stall is
      // empty so first-time sellers don't see a "$0.00" stub.
      h('span', {
        className: 'stall-book',
        title: 'Your active listings added up, at the price or current bid of each, before the 2% fee.'
      },
        // Privacy mode masks every seller dollar figure (see maskEarn
        // declaration) — the money line on top already masks,
        // so book value must too or the leak just moves down one chip.
        'Listed total · ', maskEarn(stallBookValue)
      ),
      h('a', {
        className: 'btn btn-ghost btn-sm',
        href: '/api/listings/my-stall/active.csv',
        title: 'Download your active listings as CSV — useful for bulk-reprice offline or reconciling against an inventory sheet'
      }, csvLabel()),
      // Bulk-cancel (batch 375) — "✕ Cancel all active" shortcut for
      // sellers taking a break / quitting the platform. Auctions with
      // live bids are skipped server-side to avoid noisy fanout; the
      // toast surfaces that summary so the seller sees what happened.
      stall.length > 1 && h('button', {
        className: 'btn btn-ghost btn-sm',
        onClick: async (e) => {
          const btn = e.currentTarget;
          if (bulkInFlight.has('stall-cancel-all')) return;
          // Auctions with bids are locked (no single cancel either), so count them out.
          const kept = stall.filter(l => l && l.listingType === 'AUCTION' && (l.bidCount || 0) > 0).length;
          const n = stall.length - kept;
          if (n === 0) { toast(`Nothing to cancel: ${kept === 1 ? 'your listing is an auction' : `all ${kept} listings are auctions`} with live bids, which settle when they end.`, 'err'); return; }
          const ignored = await ignoredOffersLine(stall.filter(l => l && !(l.listingType === 'AUCTION' && (l.bidCount || 0) > 0)).map(l => l.id));
          if (!await askConfirm({
            title: kept > 0 ? `Cancel ${n} of your ${stall.length} active listings?` : `Cancel all ${stall.length} active listings?`,
            body: (kept > 0 ? `The ${kept} auction${kept === 1 ? '' : 's'} with live bids stay${kept === 1 ? 's' : ''} up until ${kept === 1 ? 'it ends' : 'they end'}. ` : '')
              + 'Pending offers on the affected listings will be rejected with a courtesy notification.'
              + (ignored && '\n\n' + ignored),
            confirmLabel: `Cancel ${n} listing${n === 1 ? '' : 's'}`, cancelLabel: 'Keep listings', danger: true
          })) return;
          if (bulkInFlight.has('stall-cancel-all')) return;
          bulkInFlight.add('stall-cancel-all');
          try {
            const r = await fetch('/api/listings/my-stall', { method: 'DELETE', credentials: 'same-origin' });
            // A server error (or a proxy's HTML page) is not a network error;
            // say what failed, and why when the server says.
            const data = await r.json().catch(() => null);
            if (!r.ok) { toast(failedWrite('cancel your listings', data), 'err'); load(); return; }
            const parts = [`Cancelled ${data?.cancelled || 0}`];
            if (data?.skippedAuctions) parts.push(`${data.skippedAuctions} auction${data.skippedAuctions === 1 ? '' : 's'} with live bids skipped`);
            if (data?.failed)          parts.push(`${data.failed} failed`);
            toast(parts.join(' · ') + '.', 'ok');
            // This button goes once one listing or none is left; land on the selected tab.
            focusPastOnUnmount(btn, '.mystall-tabs [role="tab"][aria-selected="true"]');
            // Reload the stall itself, not just the market grid, or every
            // cancelled row stays on screen with live Edit/Hide buttons.
            load();
            onRefresh && await onRefresh();
          } catch (_) { toast('Network error cancelling listings.', 'err'); }
          finally { bulkInFlight.delete('stall-cancel-all'); }
        },
        title: 'Cancel every active BUY_NOW listing and every no-bid auction'
      }, '✕ Cancel all')
    )
    ) // close role="tabpanel" content region
  );
}

// ── Offers (incoming/outgoing) ───────────────────────────────────
export function OffersModal({ onClose, me, wallet, onRefresh, onTopUp, initialTab }) {
  const [tab, setTab]       = useState(initialTab || 'incoming');
  const [incoming, setIn]   = useState(null);
  const [outgoing, setOut]  = useState(null);
  const [busy, setBusy]     = useState(false);
  // Synchronous re-entrancy latch for the money/state-mutating handlers
  // below (accept / reject / cancel / counter / raise). `setBusy` is async
  // (React batches it), so a rapid double-click fires two POSTs before the
  // first render disables the button — accepting an offer debits the buyer's
  // wallet and opens a trade, so a double-accept is real money. `busyRef`
  // is checked-and-set BEFORE the await so the second click bails instantly.
  // Mirrors the ProfileOffersTab twin (busyRef) + handleBuy/checkout latches.
  // Kept in sync with `busy` each render so it auto-resets after a handler
  // finishes (the finally's setBusy(false) re-render clears it).
  const busyRef = useRef(busy); busyRef.current = busy;
  // Counter-offer inline state. `counterFor` is the offer id being
  // countered; `counterAmt` is the typed amount. Mirrors the thread-view
  // inline counter UX so sellers can counter straight from the offers
  // queue instead of navigating to the item page.
  const [counterFor, setCounterFor] = useState(null);
  const [counterAmt, setCounterAmt] = useState('');
  // Optional 280-char note alongside the counter / raise. Same field as
  // the initial makeOffer message so the back-and-forth thread reads as
  // one conversation. Reset when the inline drawer closes.
  const [counterMsg, setCounterMsg] = useState('');
  // Status filter chip (batch 390). 'ALL' by default; chips toggle to
  // PENDING / ACCEPTED / REJECTED / CANCELLED / EXPIRED / COUNTERED so a
  // user with hundreds of historical offers can jump to one bucket
  // without scrolling. Defaults to ALL so the baseline view matches the
  // older UX.
  // The filter and search live in the URL too (?state/?find, effect below),
  // so Back from an offer's item lands on the list as it was left.
  const initQs = (() => { try { return new URLSearchParams(window.location.search); } catch (_) { return new URLSearchParams(); } })();
  const [statusFilter, setStatusFilter] = useState(() => {
    const s = (initQs.get('state') || '').toUpperCase();
    return ['PENDING', 'ACCEPTED', 'REJECTED', 'COUNTERED', 'CANCELLED', 'EXPIRED', 'CLOSED'].includes(s) ? s : 'ALL';
  });
  // Text search across item name + counterparty name. A seller with
  // dozens of PENDING offers otherwise has to eyeball-scan the list
  // to find "the offer on the blue shirt from X." Matches case-insensitive
  // substrings. Empty = everything. Only surfaces when the list is long
  // enough to warrant it (threshold below), so small inboxes stay clean.
  const [offerSearch, setOfferSearch] = useState(() => (initQs.get('find') || '').slice(0, 100));
  // Filters belong to the tab they were set on; the other tab can be too
  // short to render the chips and search box, which would leave it
  // filtered with no way to clear it. Not on mount: that would drop the
  // filters just read back from the URL.
  const tabMountedRef = useRef(false);
  useEffect(() => {
    if (!tabMountedRef.current) { tabMountedRef.current = true; return; }
    setStatusFilter('ALL'); setOfferSearch('');
  }, [tab]);
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      const put = (k, v) => { if (v) qs.set(k, v); else qs.delete(k); };
      put('state', statusFilter !== 'ALL' ? statusFilter.toLowerCase() : '');
      put('find', offerSearch.trim() ? offerSearch : '');
      const next = qs.toString();
      const url = window.location.pathname + (next ? '?' + next : '');
      if (url !== window.location.pathname + window.location.search) window.history.replaceState(window.history.state, '', url);
    } catch (_) { /* no URL API: the filters just are not kept */ }
  }, [statusFilter, offerSearch]);
  // Load-failure state. Pre-fix, a rejected fetch left `incoming`/`outgoing`
  // null forever → the `list === null` branch rendered a spinner with no
  // way out. Track the error so we can show a retryable message instead.
  const [loadErr, setLoadErr] = useState(false);

  // 2026-05-20 — keep the active tab in sync with the route param.
  // pickTab navigates to /offers/<tab>, so browser back/forward changes
  // initialTab while the modal stays mounted; useState only reads its
  // argument once. Without this the URL and the highlighted tab drifted
  // apart on back/forward. Mirrors the WalletModal initialTab sync.
  // A bare /offers (where seller notifications point) means Incoming; it
  // used to leave an open page on Outgoing. A route change while mounted
  // also re-reads the lists, since a notification click means news.
  const tabRouteSeen = useRef(false);
  useEffect(() => {
    const next = initialTab === 'outgoing' ? 'outgoing' : 'incoming';
    setTab(next);
    // Back/Forward from a focused tab: focus follows the selected tab.
    if (document.activeElement?.id?.startsWith('offers-modal-tab-')) document.getElementById('offers-modal-tab-' + next)?.focus();
    if (tabRouteSeen.current && me) load();
    tabRouteSeen.current = true;
  }, [initialTab]);

  const load = useCallback(async () => {
    setLoadErr(false);
    try {
      const [i, o] = await Promise.all([fetchIncomingOffers(), fetchOutgoingOffers()]);
      if (!Array.isArray(i) || !Array.isArray(o)) { setLoadErr(true); return; }
      setIn(i);
      setOut(o);
      // Every accept/reject/counter/cancel reloads through here; tell the
      // nav Offers badge so it does not show the old count until its poll.
      window.dispatchEvent(new Event('sb:offers-changed'));
    } catch (_) {
      setLoadErr(true);
    }
  }, []);
  useEffect(() => { if (me) load(); }, [me, load]);

  // Hoisted above the early-return so hook order stays stable across
  // the null→authed transition (React rules of hooks).
  const [rejectFor, setRejectFor] = useState(null);
  const [rejectReply, setRejectReply] = useState('');

  if (!me) return h(InfoModal, { title: 'Offers', onClose },
    h(SignInNeededEmptyState, { what: 'your offers' }));

  // Helper to find an offer row by id across incoming + outgoing so the
  // success-toast can name the item + offered amount the way the
  // ProfileOffersTab equivalents (modals.js:7600+) already do. Pre-fix
  // every state-transition toast on this surface was generic ("Offer
  // accepted — trade opened.") while the ProfileOffersTab equivalents
  // had rich `<item>, <amount>, <buyer>` context. Symmetric naming so a
  // seller bouncing across both surfaces reads the same level of
  // detail everywhere.
  const findOffer = (id) => (incoming || []).find(x => x.id === id)
                          || (outgoing || []).find(x => x.id === id);

  const handleAccept = async (id) => {
    if (busyRef.current) return;
    const o = findOffer(id);
    if (o && !await (o.author === 'SELLER' ? askAcceptCounter(o, onTopUp) : okToSellForOffer(o))) return;
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const res = await acceptOffer(id);
      if (res.code || res.error) { toast(res.message || res.error || 'Could not accept offer', 'err'); load(); return; }
      if (o?.author === 'SELLER') onTopUp && onTopUp(null);
      await load();
      onRefresh && onRefresh();
      const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
      const paid = res?.finalPrice != null ? res.finalPrice : o?.amount;
      const amtBit = paid != null ? ` at ${fmt(parseFloat(paid))}` : '';
      // A SELLER-authored row is a counter the viewer (the buyer) accepted,
      // so "from <buyerName>" would name the viewer.
      const buyerBit = o?.author !== 'SELLER' && o?.buyerName ? ` from ${o.buyerName}` : '';
      toast(o?.author === 'SELLER' ? `Accepted ${label}${amtBit} — trade opened.`
        : `Sold ${label}${amtBit}${buyerBit}. Next: open Trades to finish the sale.`, 'ok');
    } finally { setBusy(false); }
  };
  // Reject flow (V45 / batch 387). `rejectFor` is the offer id the seller
  // has clicked Reject on; `rejectReply` is the optional 280-char note
  // surfaced to the buyer on their rejected offer row + notification body.
  // Separate from the counter drawer state so a seller can line up a
  // rejection note without blowing away an in-progress counter draft.
  // (useState pair hoisted above the anon-guard early return.)
  const confirmReject = async (id) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const o = findOffer(id);
    setBusy(true);
    try {
      const res = await rejectOffer(id, rejectReply);
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || 'Could not reject offer', 'err');
        // The offer may no longer be pending; show its real state.
        load();
        return;
      }
      setRejectFor(null); setRejectReply('');
      await load();
      const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
      const buyerBit = o?.buyerName ? ` from ${o.buyerName}` : '';
      toast(o?.author === 'SELLER'
        ? `Counter on ${label} withdrawn — buyer notified.`
        : `Rejected ${label}${buyerBit} — buyer notified.`, 'ok');
    } finally { setBusy(false); }
  };
  const handleCancel = async (id) => {
    if (busyRef.current) return;
    busyRef.current = true;
    const o = findOffer(id);
    setBusy(true);
    try {
      // Pre-fix: silent both ways — successful cancel got no toast (the user
      // had to read the row's status pill change to confirm) and a backend
      // rejection (race with seller-acceptance, already-cancelled, network
      // blip) just left the row alone with no feedback. Mirror handleAccept
      // / confirmReject so every offer state-transition gets a visible
      // confirmation or error.
      const res = await cancelOffer(id);
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || 'Could not cancel offer', 'err');
        await load();
        return;
      }
      await load();
      const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
      const amtBit = o?.amount != null ? ` (${fmt(parseFloat(o.amount))})` : '';
      toast(o?.author === 'SELLER'
        ? `Declined the seller's counter on ${label}${amtBit}.`
        : `Cancelled your offer on ${label}${amtBit}.`, 'ok');
    } finally { setBusy(false); }
  };
  const handleCounter = async (id, mode) => {
    if (busyRef.current) return;
    if (moneyInputError(counterAmt)) { toast(moneyInputError(counterAmt), 'err'); return; }
    const amt = parseMoneyInput(counterAmt);
    if (!Number.isFinite(amt) || amt <= 0) { toast('Enter an amount above $0', 'err'); return; }
    const o = findOffer(id);
    busyRef.current = true;
    setBusy(true);
    try {
      // Incoming = seller countering a buyer's offer → /counter.
      // Outgoing = buyer raising their own offer → /raise (different
      // endpoint, cancels the old offer + opens a new threaded one).
      const { raiseOffer } = await import('./api.js');
      const res = mode === 'raise'
        ? await raiseOffer(id, amt, counterMsg)
        : await counterOffer(id, amt, counterMsg);
      if (res.code || res.error) {
        toast(res.message || res.error || 'Action failed', 'err');
        // The offer may have moved on (accepted, cancelled): show its real
        // state. A refused amount or note can be put right, so keep the form.
        if (!OFFER_FORM_FIXABLE.has(res.code)) setCounterFor(null);
        await load();
        return;
      }
      setCounterFor(null); setCounterAmt(''); setCounterMsg('');
      await load();
      const label = o?.itemName ? `"${o.itemName}"` : `offer #${id}`;
      const wasStr = o?.amount ? ` (was ${fmt(parseFloat(o.amount))})` : '';
      toast(mode === 'raise'
        ? (res.status === 'ACCEPTED'
            ? `Offer accepted! You bought ${label} for ${fmt(amt)}. Track it in Trades.`
            : `Raised offer on ${label} to ${fmt(amt)}${wasStr}.`)
        : `Countered ${label} at ${fmt(amt)} — buyer notified.`,
        'ok');
    } finally { setBusy(false); }
  };

  const renderOffer = (offer, isIncoming) => {
    const diff   = parseFloat(offer.askingPrice) - parseFloat(offer.amount);
    const pctOff = Math.round(diff / parseFloat(offer.askingPrice) * 100);
    // Deep-link the item name + thumb to /item/:id when the offer carries
    // the catalogue id (V44 / batch 384). Legacy offers with no itemId
    // fall back to plain text / non-clickable thumb. onClose fires so the
    // OffersModal gets out of the way before the router lands on the
    // item page — without it the modal stays mounted on top.
    const itemHref = offer.itemId ? `/item/${offer.itemId}` : null;
    const closedWhy = closedOfferWhy(offer, isIncoming ? incoming : outgoing, isIncoming);
    // ItemImage draws the item glyph for a missing or broken image; a bare dash
    // showed as a blank tile and named the thumbnail link "—".
    const thumbInner = h(ItemImage, { item: { name: offer.itemName, imageUrl: offer.itemImageUrl }, variant: 'mini' });
    return h('div', { key: offer.id, className: 'offer-row' },
      itemHref
        ? h('a', {
            href: itemHref,
            className: 'item-thumb',
            style: { width: 56, height: 56, display: 'block' },
            onClick: (e) => { e.stopPropagation(); followInternalLink(e); },
            title: 'Open ' + (offer.itemName || 'item')
          }, thumbInner)
        : h('div', { className: 'item-thumb', style: { width: 56, height: 56 } }, thumbInner),
      h('div', { className: 'offer-body' },
        itemHref
          ? h('a', {
              href: itemHref,
              className: 'item-name',
              style: { color: 'inherit', textDecoration: 'none' },
              onClick: (e) => { e.stopPropagation(); followInternalLink(e); },
              title: 'Open ' + (offer.itemName || 'item')
            }, offer.itemName || ('Listing #' + offer.listingId))
          : h('div', { className: 'item-name' }, offer.itemName || ('Listing #' + offer.listingId)),
        // Optional buyer note (V43 / batch 382). Italicised + quoted so it
        // visually reads as a quote, not an attribute. Renders for both
        // incoming (seller perspective) and outgoing (buyer's own draft
        // echoed back) so both sides see the same context.
        // Wraps rather than ellipsing: the title tooltip never shows on a
        // phone, so a cut note could not be read there at all.
        offer.message && h('div', { dir: 'auto',
          style: { fontSize: 13, color: 'var(--text-secondary)', fontStyle: 'italic', marginTop: 2, overflowWrap: 'anywhere', maxWidth: 320 },
          title: offer.message
        }, '“', offer.message, '”'),
        // Seller rejection reason (V45 / batch 387). Only surfaces on
        // REJECTED rows — PENDING offers can't have one yet. Red accent
        // so the buyer can't miss the "why" next to the grey REJECTED
        // status chip.
        offer.status === 'REJECTED' && offer.sellerReply && h('div', {
          style: { fontSize: 13, color: isIncoming ? 'var(--text-secondary)' : 'var(--red)', marginTop: 3, overflowWrap: 'anywhere', maxWidth: 320 },
          title: offer.sellerReply
        }, isIncoming ? '↩ You: “' : '↩ Seller: “', h('span', { dir: 'auto' }, offer.sellerReply), '”'),
        h('div', { className: 'item-sub' },
          isIncoming
            ? (offer.author === 'SELLER' ? `Your counter to ${offer.buyerName}` : `From ${offer.buyerName}`)
            : offer.author === 'SELLER'
              ? (offer.sellerName ? `Counter from @${offer.sellerName}` : 'Seller counter')
              : (offer.sellerName ? `To @${offer.sellerName}` : 'Your offer'),
          // The gap stays with the time, so a wrapped "7d left" starts at the edge.
          ' · ', h('span', { style: { marginRight: 10 } }, timeAgo(offer.createdAt)),
          // Auto-decline countdown — server-computed `expiresAt` is set
          // for PENDING rows only (batch 269). Red when ≤24h so a
          // seller with a long queue sees what's about to silently
          // disappear if they don't respond.
          offer.status === 'PENDING' && offer.expiresAt && (() => {
            const msLeft = offer.expiresAt - Date.now();
            if (msLeft <= 0) return null;
            const hours = msLeft / 3_600_000;
            let label;
            if (hours < 1)       label = Math.max(1, Math.round(msLeft / 60_000)) + 'm';
            else if (hours < 24) label = Math.round(hours) + 'h';
            else                 label = Math.round(hours / 24) + 'd';
            const urgent = hours < 24;
            return h('span', {
              style: { display: 'inline-block', whiteSpace: 'nowrap', fontWeight: 650, color: urgent ? 'var(--red)' : 'var(--text-muted)' },
              title: `Auto-declines at ${new Date(offer.expiresAt).toLocaleString()} if neither side responds`
            }, ' ⏱ ', label, ' left');
          })()
        ),
        closedWhy && h('div', { className: 'item-sub', 'data-testid': 'offer-closed-why' }, closedWhy),
        // Counterparty reputation chips (batch 847, extended in 851).
        // Both sides see the other's track record: incoming rows show
        // the buyer's completed-trade count + any review avg; outgoing
        // rows show the seller's review avg (seller's completed-trade
        // count is less meaningful than their review profile since
        // every sale generates a trade anyway).
        (() => {
          if (isIncoming) {
            const trades = Number(offer.buyerCompletedTrades) || 0;
            const revCount = Number(offer.buyerReviewCount) || 0;
            if (trades === 0 && revCount < 3) return null;
            return h('div', {
              style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, fontSize: 13, color: 'var(--text-muted)' }
            },
              trades > 0 && h('span', {
                className: 'acct-tag',
                title: `This buyer has completed ${trades} verified trade${trades === 1 ? '' : 's'} on ${BRAND.name} — tangible history beats low-ball optics.`
              }, '✓ ', trades, ' ', trades === 1 ? 'trade' : 'trades'),
              revCount >= 3 && offer.buyerReviewAvg != null && h('span', {
                className: 'acct-tag warn',
                title: `Average buyer rating across ${revCount} reviews — how sellers have rated this buyer's past behavior.`,
                role: 'img',
                'aria-label': `Buyer rated ${Number(offer.buyerReviewAvg).toFixed(1)} out of 5 from ${revCount} reviews`
              }, '★ ', Number(offer.buyerReviewAvg).toFixed(1), ' (', revCount, ')')
            );
          }
          // Outgoing — show the seller's review chip so the buyer can
          // judge who they're about to trade with if the seller accepts.
          const sellerRev = Number(offer.sellerReviewCount) || 0;
          if (sellerRev < 3 || offer.sellerReviewAvg == null) return null;
          return h('div', {
            style: { display: 'flex', gap: 6, alignItems: 'center', marginTop: 4, fontSize: 13, color: 'var(--text-muted)' }
          },
            h('span', {
              className: 'acct-tag warn',
              title: `Seller rating across ${sellerRev} reviews — buyer feedback from past trades.`,
              role: 'img',
              'aria-label': `Seller rated ${Number(offer.sellerReviewAvg).toFixed(1)} out of 5 from ${sellerRev} reviews`
            }, '★ ', Number(offer.sellerReviewAvg).toFixed(1), ' (', sellerRev, ')')
          );
        })()
      ),
      h('div', { className: 'offer-prices' },
        h('div', { className: 'offer-amt' }, (counterFor === offer.id ? fmtUsd : fmt)(offer.amount)),
        // While the USD counter box is open, both figures are in dollars too.
        h('div', { style: { fontSize: 13, color: 'var(--text-muted)', textDecoration: 'line-through' } }, (counterFor === offer.id ? fmtUsd : fmt)(offer.askingPrice)),
        h('div', { style: { fontSize: 12, fontWeight: 650, color: pctOff > 0 && !isIncoming ? 'var(--green)' : 'var(--text-muted)' } }, pctOff > 0 ? `−${pctOff}%` : ''),
        // Accept sells at once, so the payout is on the row before he does.
        isIncoming && offer.status === 'PENDING' && counterFor !== offer.id && h('div', {
          className: 'dk-sub', 'data-testid': 'offer-net', title: 'After the 2% platform fee'
        }, 'You receive ', fmt(sellerPayout(parseFloat(offer.amount) || 0)))
      ),
      offer.status === 'PENDING'
        ? (counterFor === offer.id
            ? h('div', { className: 'offer-reply' },
                h('div', { className: 'money-field' },
                  h('span', { 'aria-hidden': 'true' }, '$'),
                  h('input', {
                    className: 'wallet-amount-input',
                    type: 'text', step: '0.01', min: '0.01',
                    inputMode: 'decimal', enterKeyHint: 'send',
                    'aria-label': isIncoming ? 'Counter-offer amount' : 'Raise offer to',
                    placeholder: isIncoming ? 'Counter' : 'Raise to',
                    value: counterAmt,
                    onChange: e => setCounterAmt(e.target.value),
                    // Batch 825 — Enter submits, Esc cancels. A seller
                    // burst-countering 10 offers shouldn't need the
                    // mouse for each one.
                    onKeyDown: (e) => {
                      if (e.key === 'Enter' && !busy) {
                        e.preventDefault();
                        handleCounter(offer.id, isIncoming ? 'counter' : 'raise');
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setCounterFor(null); setCounterAmt(''); setCounterMsg('');
                      }
                    },
                    autoFocus: true
                  })
                ),
                // Optional 280-char note attached to the counter / raise.
                // Same wire-protocol as the initial makeOffer message so the
                // thread reads as one conversation. Compact textarea so the
                // inline drawer doesn't blow up the row height.
                isIncoming && (() => {
                  const amt = parseMoneyInput(counterAmt);
                  const low = parseFloat(offer.amount) || 0, high = parseFloat(offer.askingPrice) || 0;
                  const ok = amt > low && amt <= high;
                  return h('div', { className: 'dk-hint', 'data-testid': 'counter-net', style: { textAlign: 'left' } }, ok
                    ? `You receive ${fmtUsd(sellerPayout(amt))} after the 2% fee.`
                    : `Enter more than ${fmtUsd(low)}, up to your ${fmtUsd(high)} price.`);
                })(),
                h('textarea', {
                  'aria-label': isIncoming ? 'Optional note with your counter-offer' : 'Optional note with your raised offer',
                  placeholder: isIncoming
                    ? 'Optional note ("can\'t go lower — already 30% below median")'
                    : 'Optional note ("brand new acct, fast pay")',
                  maxLength: 280,
                  value: counterMsg,
                  onChange: e => setCounterMsg(e.target.value),
                  onKeyDown: (e) => {
                    if (e.key === 'Escape') { e.preventDefault(); setCounterFor(null); setCounterAmt(''); setCounterMsg(''); }
                  }
                }),
                h('div', { className: 'offer-reply-row' },
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    onClick: () => { setCounterFor(null); setCounterAmt(''); setCounterMsg(''); },
                    'aria-label': 'Cancel counter'
                  }, 'Cancel'),
                  h('button', {
                    className: 'buy-btn',
                    onClick: () => handleCounter(offer.id, isIncoming ? 'counter' : 'raise'),
                    disabled: busy
                  }, isIncoming ? 'Send' : 'Raise')
                )
              )
            : rejectFor === offer.id
              ? h('div', { className: 'offer-reply' },
                  h('textarea', {
                    placeholder: 'Optional reason shown to the buyer ("already committed to another buyer, sorry")',
                    'aria-label': 'Optional reason shown to the buyer',
                    maxLength: 280,
                    value: rejectReply,
                    onChange: e => setRejectReply(e.target.value),
                    // Esc backs out like the counter box beside it.
                    onKeyDown: (e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        setRejectFor(null); setRejectReply('');
                      }
                    },
                    autoFocus: true
                  }),
                  h('div', { className: 'offer-reply-row' },
                    h('button', {
                      className: 'btn btn-ghost btn-sm',
                      onClick: () => { setRejectFor(null); setRejectReply(''); }
                    }, 'Cancel'),
                    h('button', {
                      className: 'btn btn-danger btn-sm',
                      onClick: () => confirmReject(offer.id), disabled: busy
                    }, busy ? '…' : 'Reject offer')
                  )
                )
              : (isIncoming && offer.author === 'SELLER')
              ? h('div', { style: { display: 'flex', gap: 6, alignItems: 'center', fontSize: 13, color: 'var(--text-muted)' } },
                  'Waiting on the buyer',
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    onClick: async () => {
                      if (await askConfirm({
                        title: 'Withdraw your counter?', body: 'The buyer is told and can make a new offer.',
                        confirmLabel: 'Withdraw counter', cancelLabel: 'Keep counter', danger: true
                      })) confirmReject(offer.id);
                    },
                    disabled: busy, title: 'Withdraw your counter'
                  }, 'Withdraw'))
              : isIncoming
              ? h('div', { style: { display: 'flex', gap: 6 } },
                  h('button', { className: 'buy-btn', onClick: () => handleAccept(offer.id), disabled: busy }, 'Accept'),
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                                        onClick: () => {
                      setCounterFor(offer.id);
                      setCounterAmt(((parseFloat(offer.amount) + parseFloat(offer.askingPrice)) / 2).toFixed(2));
                    }, disabled: busy,
                    title: 'Propose a price between the offer and your asking price'
                  }, 'Counter'),
                  h('button', {
                    className: 'btn btn-danger btn-sm',
                    onClick: () => { setRejectFor(offer.id); setRejectReply(''); }, disabled: busy,
                    title: 'Decline this offer — optional note goes to the buyer'
                  }, 'Reject')
                )
              : (offer.author === 'SELLER'
                  ? h('div', { style: { display: 'flex', gap: 6 } },
                      h('button', {
                        className: 'buy-btn',
                        onClick: () => handleAccept(offer.id), disabled: busy,
                        title: `Accept ${fmt(offer.amount)} counter`
                      }, '✓ Accept'),
                      h('button', {
                        className: 'btn btn-danger btn-sm',
                        onClick: (e) => { focusPastOnUnmount(e.currentTarget); handleCancel(offer.id); }, disabled: busy,
                        title: 'Walk away from the seller counter',
                        // Every row's buttons otherwise read the same to a screen reader.
                        'aria-label': `Decline counter on ${offer.itemName || ('listing #' + offer.listingId)}`
                      }, 'Decline')
                    )
                  : h('div', { style: { display: 'flex', gap: 6 } },
                      h('button', {
                        className: 'btn btn-ghost btn-sm',
                        style: { color: 'var(--blue-t)' },
                        onClick: () => {
                          setCounterFor(offer.id);
                          // A raise must stay under the ask; +$1 often isn't.
                          const amt = parseFloat(offer.amount) || 0, ask = parseFloat(offer.askingPrice);
                          setCounterAmt((ask > amt ? Math.min(amt + 1, (amt + ask) / 2) : amt + 1).toFixed(2));
                        }, disabled: busy,
                        title: 'Raise your own offer'
                      }, 'Raise'),
                      h('button', {
                        className: 'btn btn-ghost btn-sm',
                        onClick: (e) => { focusPastOnUnmount(e.currentTarget); handleCancel(offer.id); }, disabled: busy,
                        'aria-label': `Cancel offer on ${offer.itemName || ('listing #' + offer.listingId)}`
                      }, 'Cancel')
                    )))
        : h('div', { className: `wallet-tx-status ${offer.status}`, },
            offer.status === 'PENDING'   ? 'Pending'
            : offer.status === 'ACCEPTED'  ? 'Accepted'
            : offer.status === 'REJECTED'  ? 'Rejected'
            : offer.status === 'CANCELLED' ? 'Cancelled'
            : offer.status === 'EXPIRED'   ? 'Expired'
            : offer.status === 'COUNTERED' ? 'Countered'
            : offer.status === 'CLOSED'    ? 'Closed'
            : offer.status)
    );
  };

  const rawList = tab === 'incoming' ? incoming : outgoing;
  const anyOffers = (incoming && incoming.length > 0) || (outgoing && outgoing.length > 0);
  // Status filter — only shown when there are actually offers to filter.
  const STATUS_CHIPS = [
    { id: 'ALL',       label: 'All' },
    { id: 'PENDING',   label: 'Pending' },
    { id: 'ACCEPTED',  label: 'Accepted' },
    { id: 'REJECTED',  label: 'Rejected' },
    { id: 'COUNTERED', label: 'Countered' },
    { id: 'CANCELLED', label: 'Cancelled' },
    { id: 'EXPIRED',   label: 'Expired' },
    { id: 'CLOSED',    label: 'Closed' }
  ];
  // A ?state= or ?find= read back from the URL is ignored while there are no
  // offers, so no chips or search box to clear it.
  const q = rawList && rawList.length > 0 ? (offerSearch || '').trim().toLowerCase() : '';
  const statusOn = rawList && rawList.length > 0 ? statusFilter : 'ALL';
  const list = rawList == null
    ? rawList
    : (statusOn === 'ALL' ? rawList : rawList.filter(o => (o.status || '').toUpperCase() === statusOn))
        .filter(o => {
          if (!q) return true;
          const hay = [
            o.itemName || '',
            o.buyerName || '',
            o.sellerName || '',
            o.message || '',
            ('listing #' + (o.listingId || ''))
          ].join(' ').toLowerCase();
          return hay.includes(q);
        });
  return h(AccountPage, { title: 'Offers', onClose, active: 'offers', me },
    // Batch 937 — tablist semantics on the full Offers modal too.
    h('div', { className: 'offer-tabs', role: 'tablist', 'aria-label': 'Offer direction' },
      (() => {
        const MODAL_OFFER_TABS = ['incoming', 'outgoing'];
        const onKey = (e) => {
          if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
          e.preventDefault();
          const idx = MODAL_OFFER_TABS.indexOf(tab);
          let n = idx;
          if (e.key === 'ArrowRight') n = (idx + 1) % MODAL_OFFER_TABS.length;
          else if (e.key === 'ArrowLeft') n = (idx - 1 + MODAL_OFFER_TABS.length) % MODAL_OFFER_TABS.length;
          else if (e.key === 'Home') n = 0;
          else if (e.key === 'End') n = MODAL_OFFER_TABS.length - 1;
          pickTab(MODAL_OFFER_TABS[n]);
          e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
        };
        // Arrow keys go through pickTab too, so the URL follows the tab.
        const pickTab = (id) => {
          setTab(id);
          navigate('/offers/' + id);
        };
        return [
          h('button', {
            key: 'incoming',
            id: 'offers-modal-tab-incoming',
            className: `offer-tab ${tab === 'incoming' ? 'active' : ''}`,
            role: 'tab',
            'aria-selected': tab === 'incoming',
            'aria-controls': 'offers-modal-panel-incoming',
            tabIndex: tab === 'incoming' ? 0 : -1,
            onClick: () => pickTab('incoming'),
            onKeyDown: onKey
          }, 'Incoming', incoming && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, incoming.filter(o => o.status === 'PENDING' && o.author !== 'SELLER').length)),
          h('button', {
            key: 'outgoing',
            id: 'offers-modal-tab-outgoing',
            className: `offer-tab ${tab === 'outgoing' ? 'active' : ''}`,
            role: 'tab',
            'aria-selected': tab === 'outgoing',
            'aria-controls': 'offers-modal-panel-outgoing',
            tabIndex: tab === 'outgoing' ? 0 : -1,
            onClick: () => pickTab('outgoing'),
            onKeyDown: onKey
          }, 'Outgoing', outgoing && h('span', { className: 'filter-count', style: { marginLeft: 6 } }, outgoing.filter(o => o.status === 'PENDING').length))
        ];
      })(),
      h('div', { style: { flex: 1 } }),
      anyOffers && (() => {
        // Honour the active tab via `?role=` so a user on Outgoing
        // who clicks ⇣ CSV gets just their outgoing offers, not the
        // merged set. Same UX-parity logic as the other CSV exports.
        const role = tab === 'incoming' ? 'SELLER' : tab === 'outgoing' ? 'BUYER' : null;
        return h('a', {
          className: 'btn btn-ghost btn-sm',
          href: role ? `/api/profile/offers.csv?role=${role}` : '/api/profile/offers.csv',
          title: role
            ? `Download ${tab} offer history as CSV`
            : 'Download every offer you made or received as a CSV'
        }, csvLabel());
      })()
    ),
    // On show from the first paint, however many offers there are: a box that
    // waited for the count pushed the list down.
    (rawList ? rawList.length > 0 : !loadErr) && h('div', { style: { marginBottom: 10 } },
      h('input', {
        className: 'price-input',
        type: 'search',
        enterKeyHint: 'search',
        autoComplete: 'off',
        placeholder: 'Search by item name, counterparty, or note…',
        value: offerSearch,
        onChange: e => setOfferSearch(e.target.value),
        style: { width: '100%', padding: '8px 12px' },
        'aria-label': 'Search offers'
      })
    ),
    // The chips' line is held while the offers load, so the list does not
    // drop when they arrive. On a phone it is one strip that scrolls.
    rawList == null && !loadErr && h('div', { className: 'wallet-tx-filter-row', 'aria-hidden': 'true', style: { marginBottom: 12 } },
      h('span', { className: 'wallet-tx-filter-chip' }, h('span', { className: 'skeleton-line', style: { width: 180, margin: 0 } }))
    ),
    rawList && rawList.length > 0 && h('div', { className: 'wallet-tx-filter-row', role: 'group', 'aria-label': 'Offer status', style: { marginBottom: 12 } },
      STATUS_CHIPS.map(opt => {
        const count = opt.id === 'ALL'
          ? rawList.length
          : rawList.filter(o => (o.status || '').toUpperCase() === opt.id).length;
        // A status with no offers has nothing to show; the one in use stays.
        if (count === 0 && statusFilter !== opt.id) return null;
        return h('button', {
          key: opt.id,
          className: `wallet-tx-filter-chip ${statusFilter === opt.id ? 'active' : ''}`,
          'aria-pressed': statusFilter === opt.id,
          onClick: () => setStatusFilter(opt.id)
        }, `${opt.label} · ${count}`);
      })
    ),
    h('div', {
      role: 'tabpanel',
      id: tab === 'outgoing' ? 'offers-modal-panel-outgoing' : 'offers-modal-panel-incoming',
      'aria-labelledby': tab === 'outgoing' ? 'offers-modal-tab-outgoing' : 'offers-modal-tab-incoming'
    },
    tab === 'outgoing' && counterPausedNote(wallet, outgoing),
    loadErr
      // Load-failure branch — replaces the old never-ending spinner with a
      // retryable message so a transient network error is recoverable.
      ? h(LoadFailed, { title: "Couldn't load your offers",
          text: "Something went wrong fetching your offers. Check your connection and try again.",
          onRetry: (e) => { focusPastOnUnmount(e.currentTarget, '.offer-tab[role="tab"][aria-selected="true"]'); load(); } })
      : list === null
      /* Loading: three offer rows in the existing skeleton classes, laid out
         like the loaded rows (thumb, name and sub, price column, status),
         in place of a lone spinner over a blank page. */
      ? h('div', { className: 'offer-list', role: 'status', 'aria-label': 'Loading offers', 'data-testid': 'offers-skeleton' },
          Array.from({ length: 3 }).map((_, i) => h('div', { key: 'skl-' + i, className: 'offer-row' },
            h('div', { className: 'skeleton-thumb', style: { width: 56, height: 56, flexShrink: 0 } }),
            // Column heights match a loaded row (name, sub, counterparty
            // chips; offer, asking, % off).
            h('div', { style: { flex: 1, minWidth: 0, minHeight: 75 } },
              h('div', { className: 'skeleton-line skeleton-line-md', style: { maxWidth: 260 } }),
              h('div', { className: 'skeleton-line', style: { maxWidth: 180 } })),
            h('div', { style: { width: 78, minHeight: 57, marginRight: 14 } },
              h('div', { className: 'skeleton-line skeleton-line-md' }),
              h('div', { className: 'skeleton-line' })),
            h('div', { className: 'skeleton-thumb', style: { width: 70, height: 22, aspectRatio: 'auto' } }))))
      : list.length === 0
        ? h('div', { className: 'empty-inline acct-empty' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'inbox', size: 26 })),
            h('div', { role: 'heading', 'aria-level': 2, className: 'empty-state-title' },
              q
                ? `No offers match “${offerSearch}”`
                : statusOn !== 'ALL'
                  ? `No ${statusOn.toLowerCase()} offers`
                  : (tab === 'incoming' ? 'No incoming offers yet' : 'No offers out')),
            h('div', { className: 'empty-state-sub' },
              q
                ? 'Clear the search or adjust the status chip to see other offers.'
                : statusOn !== 'ALL'
                  ? 'Switch to "All" to see every offer, or pick a different status chip.'
                  : tab === 'incoming'
                    ? "They'll show up here when buyers make offers on your listings."
                    : 'Click "Make Offer" on any listing to bargain. Sellers have 7 days to respond before the offer auto-expires.'),
            h('div', { style: { display: 'flex', gap: 10, justifyContent: 'flex-start', flexWrap: 'wrap' } },
              q
                ? h('button', {
                    className: 'btn btn-accent',
                    // The button goes away with the no-match state; keep focus in the search box.
                    onClick: () => { setOfferSearch(''); document.querySelector('input[aria-label="Search offers"]')?.focus(); }
                  }, 'Clear search')
                : statusOn !== 'ALL'
                  ? h('button', {
                      className: 'btn btn-accent',
                      // The button goes away with the filter; keep focus on the All chip.
                      onClick: (e) => { setStatusFilter('ALL'); e.currentTarget.closest('[role="tabpanel"]')?.previousElementSibling?.querySelector('button[aria-pressed]')?.focus(); }
                    }, 'Show all offers')
                  : tab === 'incoming'
                    ? h('a', { className: 'btn btn-accent', href: '/me/stall' }, 'Open My Stall →')
                    : h('a', { className: 'btn btn-accent', href: '/market' }, 'Browse marketplace →')
            ))
        : h('div', { className: 'offer-list' }, list.map(o => renderOffer(o, tab === 'incoming')))
    )
  );
}

// ── Watchlist ───────────────────────────────────────────────────
export function WatchlistModal({ onClose, me, watchlist, allListings, onOpen, onToggleStar, onClearAll, onAddToCart, cartHas, initialTab }) {
  // Dedupe by item id (one card per item) and compute price drop since the
  // item was first starred. We store a { itemId → price } snapshot in
  // localStorage so each card can show "−$X since you watchlisted" even
  // across sessions. Also supports a Drops Only filter.
  // Batch 768 — persist the "Drops only" toggle so a user who has
  // opted into the view doesn't have to re-toggle it on every watchlist
  // open. Matches the state + sort persistence already in place.
  const [showDropsOnly, setShowDropsOnlyRaw] = useState(() => {
    // Route param wins over localStorage so /watchlist/drops is authoritative.
    if (initialTab === 'drops') return true;
    if (initialTab === 'all')   return false;
    try { return localStorage.getItem('sb_watchlist_drops_only') === '1'; }
    catch { return false; }
  });
  const setShowDropsOnly = (v) => {
    setShowDropsOnlyRaw(v);
    try { localStorage.setItem('sb_watchlist_drops_only', v ? '1' : '0'); } catch (_) {}
  };
  // 2026-05-20 — sync the Drops-only filter with the route param. The
  // toggle navigates to /watchlist/drops or /watchlist/all, and the
  // modal stays mounted across those routes, so browser back/forward
  // changed initialTab but left the filter (and its highlighted tab)
  // stale. Only react to the explicit drops/all params — matches the
  // initial-state precedence above so a localStorage-only visit is
  // untouched. Mirrors the WalletModal initialTab sync effect.
  useEffect(() => {
    if (initialTab === 'drops') setShowDropsOnlyRaw(true);
    else if (initialTab === 'all') setShowDropsOnlyRaw(false);
    // Back/Forward from a focused tab: focus follows the selected tab, as on the Wallet.
    if ((initialTab === 'drops' || initialTab === 'all') && document.activeElement?.matches?.('[role="tab"][aria-controls="watchlist-results"]')) {
      document.querySelectorAll('[role="tab"][aria-controls="watchlist-results"]')[initialTab === 'drops' ? 1 : 0]?.focus();
    }
  }, [initialTab]);
  // Category chip filter — lets users with 50+ starred items drill to a
  // single slice (Hats / Pants / Shirts / Accessories / …) without hunting.
  // 'All' is the default. Chip set is derived from the watchlist's own
  // categories so dead buttons don't render.
  // Kept in the URL (?cat=, effect below) so Back from a watched item lands
  // on the same category.
  const [catFilter, setCatFilter] = useState(() => {
    try { return (new URLSearchParams(window.location.search).get('cat') || '').slice(0, 40) || 'All'; }
    catch (_) { return 'All'; }
  });
  useEffect(() => {
    try {
      const qs = new URLSearchParams(window.location.search);
      if (catFilter !== 'All') qs.set('cat', catFilter); else qs.delete('cat');
      const next = qs.toString();
      const url = window.location.pathname + (next ? '?' + next : '');
      if (url !== window.location.pathname + window.location.search) window.history.replaceState(window.history.state, '', url);
    } catch (_) { /* no URL API: the filter just is not kept */ }
  }, [catFilter, initialTab]);
  // Batch 640 — State filter (CSFloat Visual Manual §27 parity).
  // ALL: every watched item. LISTED: only items with an active listing
  // right now — the "buy now" subset. UNAVAILABLE: items currently off
  // the market (sold out, delisted by the seller, or never had one) so
  // users can see which of their targets are currently unavailable at
  // a glance. Persists to localStorage so a returning visitor keeps
  // their filter intent across sessions.
  const [stateFilter, setStateFilter] = useState(() => {
    try { return localStorage.getItem('sb_watchlist_state') || 'ALL'; }
    catch { return 'ALL'; }
  });
  const setState = (v) => {
    setStateFilter(v);
    try { localStorage.setItem('sb_watchlist_state', v); } catch (_) {}
  };
  const [sortBy, setSortBy] = useState(() => {
    try { return localStorage.getItem('sb_watchlist_sort') || 'added'; }
    catch { return 'added'; }
  });
  const setSort = (v) => {
    setSortBy(v);
    try { localStorage.setItem('sb_watchlist_sort', v); } catch (_) {}
  };
  const [snapshots, setSnapshots] = useState(() => {
    try { return JSON.parse(localStorage.getItem('sb_watchlist_snap') || '{}'); }
    catch { return {}; }
  });
  // Per-item alert targets in localStorage. Each card gets a popover where
  // the user can type a target price ("tell me when this drops below $X").
  // Triggered alerts show a distinctive badge and a toast when the modal
  // opens. Persisted across sessions, survives a reload.
  const [alerts, setAlerts] = useState(() => {
    try { return JSON.parse(localStorage.getItem('sb_watchlist_alerts') || '{}'); }
    catch { return {}; }
  });
  // Server-side alerts — the new persistent-across-devices + push-
  // notified variant. Fetched once on modal open; delete updates in
  // place. Shown in a compact summary strip above the card grid so the
  // user sees how many alerts are pending + can cancel any of them.
  const [serverAlerts, setServerAlerts] = useState(null);
  const [showAllAlerts, setShowAllAlerts] = useState(false);
  const loadServerAlerts = useCallback(async () => {
    // Anon callers always 401 here — skip the round-trip so the network
    // panel + console error stream stay clean for sign-out browsing.
    if (!me?.id) { setServerAlerts([]); return; }
    try {
      const { fetchWatchlistAlerts } = await import('./api.js');
      const data = await fetchWatchlistAlerts();
      // A failed load keeps what is already shown instead of reading as
      // "no alerts".
      if (Array.isArray(data)) setServerAlerts(data);
    } catch (_) { /* keep the current list */ }
  }, [me?.id]);
  useEffect(() => { loadServerAlerts(); }, [loadServerAlerts]);
  const cancelServerAlert = async (id) => {
    // Per-alert latch: a double click must not send a second cancel.
    if (alertCancelInFlight.has(id)) return;
    alertCancelInFlight.add(id);
    try { await cancelServerAlertOnce(id); } finally { alertCancelInFlight.delete(id); }
  };
  const cancelServerAlertOnce = async (id) => {
    // Batch 913 — snapshot the alert row before cancel so the toast
    // can name the item + target price. Server list is refetched via
    // loadServerAlerts(), so we need the row in hand up front.
    const a = (serverAlerts || []).find(x => x.id === id);
    const { cancelWatchlistAlert } = await import('./api.js');
    const res = await cancelWatchlistAlert(id);
    if (res && (res.error || res.code)) {
      toast(res.message || res.error || 'Could not cancel alert', 'err');
      return;
    }
    loadServerAlerts();
    const nm = a ? alertItemName(a.itemId) : null;
    const who = nm ? `"${nm}"` : 'item';
    // Restock-style alerts encode targetPrice ≥ 99999 as "any future
    // listing" — don't read out the magic number in the toast.
    const isRestock = a?.targetPrice != null && parseFloat(a.targetPrice) >= 99999;
    const target = isRestock ? ' (restock)'
                : a?.targetPrice != null ? ` at ${fmt(parseFloat(a.targetPrice))}`
                : '';
    toast(`Alert on ${who}${target} cancelled.`, 'ok');
  };
  const [editingAlert, setEditingAlert] = useState(null);
  const [alertDraft, setAlertDraft] = useState('');
  // Batch 832 — inline edit for server-side price alerts. Replaces the
  // window.prompt-based edit with a compact inline number input so the
  // user doesn't lose the context of the alert row they're editing.
  const [editingServerAlertId, setEditingServerAlertId] = useState(null);
  const [serverAlertDraft, setServerAlertDraft] = useState('');
  const [serverAlertBusy, setServerAlertBusy] = useState(false);
  const [clearFiredBusy, setClearFiredBusy] = useState(false);
  const clearFiredBusyRef = useRef(false);
  const startEditServerAlert = (a) => {
    setEditingServerAlertId(a.id);
    // A restock alert stores the 99999 sentinel; its row reads "restock",
    // so the edit box starts empty rather than showing the placeholder.
    setServerAlertDraft(parseFloat(a.targetPrice) >= 99999 ? '' : String(a.targetPrice));
  };
  const saveEditServerAlert = async (a) => {
    if (moneyInputError(serverAlertDraft)) { toast(moneyInputError(serverAlertDraft), 'err'); return; }
    const n = parseMoneyInput(serverAlertDraft);
    if (!isFinite(n) || n <= 0) {
      toast('Enter a positive dollar amount', 'err');
      return;
    }
    if (alertCancelInFlight.has('edit:' + a.id)) return;
    alertCancelInFlight.add('edit:' + a.id);
    setServerAlertBusy(true);
    try {
      const { createWatchlistAlert } = await import('./api.js');
      const res = await createWatchlistAlert(a.itemId, n);
      if (res && (res.error || res.code)) {
        toast(res.message || res.error || 'Could not update alert', 'err');
        return;
      }
      setEditingServerAlertId(null);
      setServerAlertDraft('');
      loadServerAlerts();
      // Batch 913 — name the item + show old → new target delta so
      // the edit is visually confirmed. Consistent with stall price-edit
      // toast (batch 911).
      const oldN = parseFloat(a.targetPrice);
      const deltaStr = isFinite(oldN) && Math.abs(oldN - n) >= 0.01
        ? ` (was ${fmt(oldN)})`
        : '';
      const nm = a ? alertItemName(a.itemId) : null;
      const who = nm ? `"${nm}"` : 'item';
      toast(`Alert target on ${who} updated to ${fmt(n)}${deltaStr}.`, 'ok');
    } finally { alertCancelInFlight.delete('edit:' + a.id); setServerAlertBusy(false); }
  };
  const saveAlert = (itemId, value) => {
    // Unreadable text ("1,700") keeps the editor open instead of clearing the alert.
    if (moneyInputError(value)) { toast(moneyInputError(value), 'err'); return; }
    const n = parseMoneyInput(value);
    const next = { ...alerts };
    const cleared = !isFinite(n) || n <= 0;
    if (cleared) delete next[itemId];
    else next[itemId] = n;
    setAlerts(next);
    // Same QuotaExceededError guard as sb_cart / sb_watchlist persist
    // writes — saveAlert runs in a click handler, so an unguarded throw
    // here crashes the click + the surrounding WatchlistModal render.
    // State stays in-memory; user just loses cross-reload persistence.
    try { localStorage.setItem('sb_watchlist_alerts', JSON.stringify(next)); } catch (_) {}
    setEditingAlert(null);
    // A target the item already meets does not wait for a drop.
    const now = Math.min(...(pool || [])
      .filter(l => l?.item?.id === itemId && l.listingType === 'BUY_NOW')
      .map(l => parseFloat(l.price)).filter(p => p > 0));
    const met = Number.isFinite(now) && now <= n;
    // Signed out, the alert lives in this browser only, so say so instead
    // of promising a notification nobody would send.
    if (!me?.id) {
      try {
        toast(cleared
          ? 'Price alert cleared.'
          : `Price alert saved in this browser — sign in to get notified ${met ? `(it is already at ${fmt(now)}, within your ${fmt(n)} target)` : `when this drops to ${fmt(n)}`}.`, 'ok');
      } catch (_) { /* toast helper missing — non-fatal */ }
      return;
    }
    // Signed in: this card used to write only to localStorage while the
    // toast promised a notification. Create (or cancel) the real server
    // alert, which is what the bell and email fire from.
    (async () => {
      try {
        const api = await import('./api.js');
        if (cleared) {
          if (serverAlerts == null) {
            toast('Could not load your alerts — try again in a moment.', 'err');
            return;
          }
          const live = serverAlerts.filter(x => x.itemId === itemId && x.status === 'ACTIVE');
          let failed = 0;
          for (const x of live) {
            const r = await api.cancelWatchlistAlert(x.id);
            if (r && (r.error || r.code)) failed++;
          }
          loadServerAlerts();
          toast(failed ? 'Could not clear the price alert — try again.' : 'Price alert cleared.', failed ? 'err' : 'ok');
          return;
        }
        const res = await api.createWatchlistAlert(itemId, n);
        if (res && (res.error || res.code)) {
          toast(res.message || res.error || 'Could not set the alert', 'err');
          return;
        }
        loadServerAlerts();
        toast(met
          ? `Price alert set. This is already at ${fmt(now)}, within your ${fmt(n)} target, so the alert will come within a few minutes.`
          : `Price alert set — we'll notify you when this drops to ${fmt(n)}.`, 'ok');
      } catch (_) {
        toast('Could not set the alert — network error. Please try again.', 'err');
      }
    })();
  };

  // The parent passes in the currently-filtered marketplace view, which
  // means a watchlisted item is invisible here whenever it falls outside
  // the active category/rarity/search. We fetch an unfiltered page AND,
  // for any watched ID that still has no listing (because the market is
  // empty or the items have all sold), we fall back to /api/items/{id}
  // and show a stub row marked "No active listings". Previously this
  // modal silently showed "empty" whenever the pool was zero which made
  // the nav badge and the page disagree — a real bug.
  const [pool, setPool] = useState(() => allListings || []);
  const [fallbackItems, setFallbackItems] = useState({}); // id → item
  // The pool below stopped at its five-page cap, so it is only the cheapest part of the market.
  const [poolCut, setPoolCut] = useState(false);
  const askedListingsRef = useRef(new Set());
  // Watched ids the item lookup came back without. The server already drops
  // deleted items from the watchlist, so a missing one means the lookup
  // failed; those rows get a Retry instead of silently vanishing.
  const [unresolved, setUnresolved] = useState([]);
  // What a buyer pays now: an auction with bids is at its current bid,
  // not its starting price, so it must not pose as the cheapest copy.
  const wlShownPrice = (l) => parseFloat(
    l && l.listingType === 'AUCTION' && l.currentBid != null ? l.currentBid : l?.price);
  // Name for an alert row: alerts carry only itemId, so look it up in
  // the unfiltered pool, then the catalogue fallback.
  const alertItemName = (itemId) => {
    for (const l of (pool || [])) { if (l?.item?.id === itemId && l.item.name) return l.item.name; }
    return fallbackItems[itemId]?.name || null;
  };
  useEffect(() => {
    let alive = true;
    // The server caps a page at 100, so `limit: 500` only ever returned the
    // first 100 listings, and every watched item past them showed as
    // "NO LISTINGS". Walk up to five pages for the pool this view meant.
    (async () => {
      let all = [];
      for (let offset = 0; offset < 500; offset += 100) {
        const rows = await fetchListings({ limit: 100, offset });
        if (!Array.isArray(rows)) break;
        all = all.concat(rows);
        if (rows.length < 100) break;
        if (offset === 400 && alive) setPoolCut(true);
      }
      return all;
    })().then(rows => {
      if (alive && Array.isArray(rows)) setPool(rows);
    }).catch(() => {});
    return () => { alive = false; };
  }, []);

  // For every watched ID that's missing from the pool, fetch the item
  // directly so we can render a card with "No active listings" rather
  // than silently dropping it.
  useEffect(() => {
    let alive = true;
    const present = new Set((pool || []).map(l => l?.item?.id).filter(Boolean));
    const failed = new Set(unresolved);
    const missing = watchlist.filter(id => !present.has(id) && fallbackItems[id] == null && !failed.has(id));
    if (missing.length === 0) return;
    // One batched /api/items/batch call per 50 ids (server caps at 50) instead
    // of one GET per missing id — kills the watchlist N+1 on modal open.
    const chunks = [];
    for (let i = 0; i < missing.length; i += 50) chunks.push(missing.slice(i, i + 50));
    Promise.all(chunks.map(c => fetchItemsByIds(c).catch(() => []))).then(chunkResults => {
      if (!alive) return;
      const next = { ...fallbackItems };
      chunkResults.flat().forEach(item => { if (item && item.id != null) next[item.id] = item; });
      setFallbackItems(f => ({ ...f, ...next }));
      const lost = missing.filter(id => next[id] == null);
      if (lost.length) setUnresolved(u => Array.from(new Set([...u, ...lost])));
    });
    return () => { alive = false; };
  }, [watchlist, pool, unresolved]);
  // A watched item dearer than the last listing in a cut pool read "No
  // listings" with copies on sale: its price says it has some, so ask for them.
  useEffect(() => {
    if (!poolCut) return;
    const present = new Set((pool || []).map(l => l?.item?.id));
    const ids = watchlist.filter(id => !present.has(id) && !askedListingsRef.current.has(id) &&
      parseFloat(fallbackItems[id]?.lowestPrice) > 0);
    if (!ids.length) return;
    ids.forEach(id => askedListingsRef.current.add(id));
    (async () => {
      for (const id of ids) {
        try {
          const rows = await fetchListingsForItem(id);
          if (Array.isArray(rows) && rows.length) setPool(p => [...(p || []), ...rows]);
        } catch (_) { askedListingsRef.current.delete(id); }
      }
    })();
  }, [poolCut, watchlist, pool, fallbackItems]);
  // Alerts can be set on items that are not watched: they need a name too.
  // Kept apart from the lookup above, so alerts arriving do not restart it.
  useEffect(() => {
    let alive = true;
    const known = new Set([...watchlist, ...(pool || []).map(l => l?.item?.id)]);
    const ids = [...new Set((serverAlerts || []).map(a => a.itemId))]
      .filter(id => id != null && !known.has(id) && fallbackItems[id] == null);
    for (let i = 0; i < ids.length; i += 50) {
      fetchItemsByIds(ids.slice(i, i + 50)).then(items => {
        if (alive) setFallbackItems(f => ({ ...f, ...Object.fromEntries((items || []).filter(x => x?.id != null).map(x => [x.id, x])) }));
      }).catch(() => {});
    }
    return () => { alive = false; };
  }, [serverAlerts, pool, watchlist]);

  // Walk the unfiltered pool → one row per starred item (cheapest listing).
  // Any starred ID without a listing becomes a synthetic "stub" listing
  // built from the item catalogue so the card still renders.
  const starred = useMemo(() => {
    const byItem = {};
    (pool || []).forEach(l => {
      // Null-item listing guard (resilience audit). A house/system row — or a
      // listing whose item DTO didn't populate — has a null `item`; `l.item.id`
      // would throw a TypeError that bubbles to the top-level ErrorBoundary and
      // wedges /watchlist UNRECOVERABLY (reload re-crashes). The same `pool` is
      // already guarded with `l?.item?.id` 17 lines up (the present-set memo) and
      // ~10 other sites use `l?.item`; this forEach was the lone outlier. A
      // null-item row can't be a watched item's listing anyway, so skip it.
      if (!l?.item) return;
      if (!watchlist.includes(l.item.id)) return;
      const cur = byItem[l.item.id];
      if (!cur || wlShownPrice(l) < wlShownPrice(cur)) byItem[l.item.id] = l;
    });
    watchlist.forEach(id => {
      if (byItem[id] != null) return;
      const item = fallbackItems[id];
      if (!item) return;
      byItem[id] = {
        id: `stub-${id}`,
        price: item.lowestPrice ?? null,
        item,
        __noListing: true
      };
    });
    return Object.values(byItem);
  }, [watchlist, pool, fallbackItems]);
  // Watched items still being looked up, and ones whose lookup failed.
  // Without these the page said "Nothing on your watchlist" while it
  // loaded, or when a lookup failed, with the nav badge showing N.
  const starredIdSet = new Set(starred.map(l => l.item.id));
  const failedIds = watchlist.filter(id => !starredIdSet.has(id) && unresolved.includes(id));
  const waitingIds = watchlist.filter(id => !starredIdSet.has(id) && !unresolved.includes(id));
  const retryLookup = () => setUnresolved([]);
  const lookupNote = failedIds.length > 0 && h('div', {
    role: 'alert',
    'data-testid': 'watchlist-lookup-failed',
    className: 'dk-note is-bad' },
    `Could not load ${failedIds.length} watched item${failedIds.length === 1 ? '' : 's'}.`,
    h('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: retryLookup }, 'Retry'));

  useEffect(() => {
    const next = { ...snapshots };
    let changed = false;
    starred.forEach(l => {
      // An item starred with nothing listed has no price to compare
      // against: wait for its first listing, and replace a 0 baseline
      // saved before this was guarded. Auctions use the current bid, the
      // same price the card shows.
      const p = wlShownPrice(l);
      if (l.__noListing || !(p > 0)) return;
      if (!(next[l.item.id] > 0)) {
        next[l.item.id] = p;
        changed = true;
      }
    });
    // Drop snapshots for items that were unstarred
    Object.keys(next).forEach(k => {
      if (!watchlist.includes(parseInt(k, 10))) { delete next[k]; changed = true; }
    });
    if (changed) {
      setSnapshots(next);
      // Same QuotaExceededError guard as sb_cart / sb_watchlist persist
      // writes — an unguarded throw here bubbles out of the effect and
      // crashes the WatchlistModal render. Snapshots stay in-memory;
      // user just loses cross-reload "−$X since starred" delta on full
      // storage.
      try { localStorage.setItem('sb_watchlist_snap', JSON.stringify(next)); } catch (_) {}
    }
  }, [starred, watchlist]);

  const rows = starred.map(l => {
    const snap = snapshots[l.item.id] > 0 ? snapshots[l.item.id] : null;
    const cur = wlShownPrice(l);
    const delta = snap != null ? cur - snap : 0;
    const pct = snap && snap > 0 ? (delta / snap) * 100 : 0;
    // Signed in, the server alert is the real one: the Price alerts strip
    // edits and cancels it, and it follows the user across devices. The
    // browser copy is only for signed-out viewers.
    const live = me?.id ? (serverAlerts || []).find(x => x.itemId === l.item.id && x.status === 'ACTIVE') : null;
    const rawTarget = (me?.id && serverAlerts != null) ? (live ? parseFloat(live.targetPrice) : undefined) : alerts[l.item.id];
    // A restock alert is stored as a $99,999+ sentinel, not a price: treat
    // it as no target, or every listed item reads "Alert hit".
    const restock = rawTarget != null && rawTarget >= 99999;
    const target = restock ? undefined : rawTarget;
    // An auction is "at target" by its current bid, not its start price.
    const shown = wlShownPrice(l);
    const alertHit = target != null && isFinite(target) && !l.__noListing && isFinite(shown) && shown <= target;
    return { listing: l, snap, delta, pct, target, restock, alertHit };
  });
  // Apply drops + category + state filters together. Category filter is
  // skipped when the user hasn't picked one; 'All' is a label-only default.
  const filteredBeforeSort = (() => {
    let list = showDropsOnly ? rows.filter(r => r.delta < 0 || r.alertHit) : rows;
    if (catFilter !== 'All') {
      list = list.filter(r => (r.listing?.item?.category || 'Other') === catFilter);
    }
    // Batch 640 — state filter. LISTED = has an active listing now;
    // UNAVAILABLE = stub row (item exists in catalogue, currently no
    // active listing).
    if (stateFilter === 'LISTED') {
      list = list.filter(r => !r.listing?.__noListing);
    } else if (stateFilter === 'UNAVAILABLE') {
      list = list.filter(r => r.listing?.__noListing === true);
    }
    return list;
  })();
  // Distinct categories represented in the watchlist — drives the chip row.
  const categoriesInWatchlist = (() => {
    const s = new Set();
    rows.forEach(r => { if (r.listing?.item?.category) s.add(r.listing.item.category); });
    return Array.from(s).sort();
  })();
  // Apply the user-picked sort. "Added" preserves the insertion order
  // from the watchlist array (most-recently-starred lives at the tail
  // — we flip to newest-first so a star sticks to the top). "Price" /
  // "Drop" / "Alert-gap" rank by the derived metrics per row.
  const filtered = (() => {
    const order = [...filteredBeforeSort];
    if (sortBy === 'added') {
      // The parent watchlist is push-on-star so newest is last. Rank
      // rows by the index of their item id in that array, descending.
      const idx = new Map();
      watchlist.forEach((id, i) => idx.set(id, i));
      order.sort((a, b) => (idx.get(b.listing.item.id) ?? -1) - (idx.get(a.listing.item.id) ?? -1));
    } else if (sortBy === 'price_asc') {
      order.sort((a, b) => (wlShownPrice(a.listing) || Infinity) - (wlShownPrice(b.listing) || Infinity));
    } else if (sortBy === 'price_desc') {
      order.sort((a, b) => (wlShownPrice(b.listing) || 0) - (wlShownPrice(a.listing) || 0));
    } else if (sortBy === 'biggest_drop') {
      // Negative delta = drop. The most negative delta should come first.
      order.sort((a, b) => (a.delta || 0) - (b.delta || 0));
    } else if (sortBy === 'alert_gap') {
      // Smallest positive gap (listing price minus alert target) first.
      // Rows without an alert are pushed to the bottom.
      const gap = (r) => {
        if (r.target == null) return Infinity;
        const p = wlShownPrice(r.listing);
        if (!isFinite(p)) return Infinity;
        return Math.max(0, p - r.target);
      };
      order.sort((a, b) => gap(a) - gap(b));
    }
    return order;
  })();

  return h(InfoModal, { title: watchlist.length === 0 ? 'Watchlist' : `Watchlist · ${watchlist.length} item${watchlist.length === 1 ? '' : 's'}`, onClose, wide: true },
    // Batch 695 — CSV export pill. Only rendered once the user has
    // actually starred something — otherwise it's noise on the empty
    // state. Placed at the top-right via margin-left: auto so it sits
    // out of the way of the main content.
    // Price alerts sit above the watchlist itself: an alert can be set
    // without starring the item, so with an empty watchlist the strip
    // used to be unreachable and those alerts could not be seen or cancelled.
    serverAlerts && serverAlerts.length > 0 && (() => {
      const active = serverAlerts.filter(a => a.status === 'ACTIVE');
      const fired  = serverAlerts.filter(a => a.status === 'FIRED');
      const firedIds = [...new Set(fired.map(a => a.itemId))];
      return h('div', {
        className: 'wl-alerts' },
        h('div', { className: 'wl-alerts-head' },
          h('span', { className: 'wl-alerts-title' },
            'Price alerts'),
          h('span', { className: 'dk-good' }, `${active.length} watching`),
          fired.length > 0 && h('span', { className: 'dk-warn' },
            'Price reached: ', firedIds.slice(0, 5).map((id, i) => [i > 0 && ', ',
              h('a', { key: id, href: '/item/' + id, className: 'wl-alert-name' }, alertItemName(id) || 'Item #' + id)]),
            firedIds.length > 5 && ` and ${firedIds.length - 5} more`),
          h('div', { className: 'dk-grow' }),
          fired.length > 0 && h('button', {
            className: 'btn btn-ghost btn-sm',
            title: 'Clear the alerts that have been sent. The ones still watching stay.',
            disabled: clearFiredBusy,
            onClick: async () => {
              if (clearFiredBusyRef.current) return;
              clearFiredBusyRef.current = true;
              setClearFiredBusy(true);
              try {
                // Batch 913 — snapshot the count before clearing so
                // the toast cites the number of rows just deleted.
                const before = fired.length;
                const { clearFiredWatchlistAlerts } = await import('./api.js');
                const res = await clearFiredWatchlistAlerts();
                if (res && (res.error || res.code)) {
                  toast(res.message || res.error || 'Could not clear reached alerts', 'err');
                  return;
                }
                loadServerAlerts();
                toast(`${before} reached alert${before === 1 ? '' : 's'} cleared.`, 'ok');
              } finally { clearFiredBusyRef.current = false; setClearFiredBusy(false); }
            }
          }, 'Clear reached')
        ),
        active.length > 0 && h('div', { className: 'wl-alerts-list' },
          (showAllAlerts ? active : active.slice(0, 5)).map(a => {
            // Enrich with item name + current floor (batch 394). Look
            // up the cheapest active listing for this item from the
            // allListings prop the modal already has in scope — zero
            // extra round trips. Falls back to "Item #N" when no
            // listing matches (new/out-of-stock item).
            let itemName = null;
            let floor = null;
            // The unfiltered pool, not the market grid's filtered
            // page, so a category filter can't hide the item.
            if (Array.isArray(pool)) {
              for (const l of pool) {
                if (!l || !l.item) continue;
                if (l.item.id !== a.itemId) continue;
                if (l.status && l.status !== 'ACTIVE') continue;
                itemName = itemName || l.item.name;
                const p = wlShownPrice(l);
                if (Number.isFinite(p) && (floor == null || p < floor)) floor = p;
              }
            }
            itemName = itemName || alertItemName(a.itemId);
            const target = parseFloat(a.targetPrice);
            // Restock-mode alerts encode targetPrice ≥ 99999 as
            // "any future listing." For those the price gap is
            // meaningless — surface a "watching" state instead.
            const isRestock = Number.isFinite(target) && target >= 99999;
            const gap = (!isRestock && Number.isFinite(target) && floor != null) ? floor - target : null;
            const gapPct = (gap != null && target > 0) ? (gap / target) * 100 : null;
            let gapLabel = null;
            let gapTone = '';
            if (isRestock) {
              if (floor == null) {
                gapLabel = 'awaiting restock';
                gapTone = '';
              } else {
                gapLabel = 'listed, alert on its way';
                gapTone = ' dk-good';
              }
            } else if (gap != null) {
              if (gap <= 0) { gapLabel = 'reached, alert on its way'; gapTone = ' dk-good'; }
              else if (gapPct < 10) { gapLabel = `${gapPct.toFixed(0)}% above`; gapTone = ' dk-warn'; }
              else { gapLabel = `${gapPct.toFixed(0)}% above`; gapTone = ''; }
            } else if (floor == null) {
              gapLabel = 'no listings';
              gapTone = '';
            }
            return h('div', {
              key: a.id,
              className: 'wl-alert-row' },
              h('a', {
                href: '/item/' + a.itemId,
                className: 'wl-alert-name',
                title: itemName || ('Item #' + a.itemId)
              }, itemName || ('Item #' + a.itemId)),
              h('span', {
                className: 'db-mono',
                title: isRestock
                  ? 'We tell you when this item is listed, at any price.'
                  : `We tell you when the lowest price is ${fmt(a.targetPrice)} or less.`
              }, isRestock ? 'Restock' : ('≤ ' + fmt(a.targetPrice))),
              gapLabel && h('span', {
                className: 'wl-alert-gap' + gapTone,
                title: gap != null
                  ? (gap <= 0
                      ? `Current floor ${fmt(floor)} is at or below your target. The alert comes within a few minutes.`
                      : `Current floor ${fmt(floor)} — ${fmt(gap)} above your target.`)
                  : 'No active listings on this item right now.'
              }, gapLabel),
            // Edit target — batch 832 replaces the window.prompt
            // with an inline number input + Save/Cancel so the
            // user doesn't lose the visual context of which
            // alert row they're editing. Uses the same upsert
            // endpoint as the "Set Price Alert" button on the
            // item modal (WatchlistAlertService.upsertAlert is
            // an upsert, so resaving with the same itemId
            // updates the existing row).
            editingServerAlertId === a.id
              ? h('span', { className: 'wl-alert-edit' },
                  h('input', {
                    className: 'price-input',
                    type: 'text', min: '0.01', step: '0.01',
                    inputMode: 'decimal', enterKeyHint: 'done',
                    'aria-label': 'New alert target price',
                    value: serverAlertDraft,
                    onChange: e => setServerAlertDraft(e.target.value),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter' && !serverAlertBusy) {
                        e.preventDefault(); saveEditServerAlert(a);
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setEditingServerAlertId(null);
                        setServerAlertDraft('');
                      }
                    },
                    autoFocus: true
                  }),
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    disabled: serverAlertBusy,
                    onClick: () => saveEditServerAlert(a),
                    title: 'Save new target',
                    'aria-label': 'Save new target'
                  }, '✓'),
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    disabled: serverAlertBusy,
                    onClick: () => { setEditingServerAlertId(null); setServerAlertDraft(''); },
                    title: 'Cancel edit',
                    'aria-label': 'Cancel alert edit'
                  }, '✕')
                )
              : h('button', {
                  className: 'btn btn-ghost btn-sm',
                  onClick: () => startEditServerAlert(a),
                  title: 'Change the target price for this alert',
                  'aria-label': 'Change the target price for this alert'
                }, '✎'),
            editingServerAlertId !== a.id && h('button', {
              className: 'btn btn-ghost btn-sm',
              onClick: () => cancelServerAlert(a.id),
              title: 'Cancel this price alert',
              'aria-label': 'Cancel this price alert'
            }, '✕')
            );
          }),
          // Every alert past the fifth used to be a bare "+ N more" with
          // no way to edit or cancel it; it now opens the full list.
          active.length > 5 && h('button', {
            className: 'btn btn-ghost btn-sm',
            'data-testid': 'watchlist-alerts-more',
            'aria-expanded': showAllAlerts,
            onClick: () => setShowAllAlerts(v => !v)
          }, showAllAlerts ? 'Show fewer' : `+ ${active.length - 5} more`)
        )
      );
    })(),
    starred.length === 0 && waitingIds.length > 0
      ? h('div', { className: 'empty-inline', 'aria-busy': 'true', 'data-testid': 'watchlist-loading'},
          'Loading your watchlist\u2026')
    : starred.length === 0 && failedIds.length > 0
      ? lookupNote
    : starred.length === 0
      ? h('div', null,
          // Boss QA G10 — empty-state icon bumped to 48px in a 72px
          // accent-tinted chip; inline SVG inbox so the glyph survives
          // even when Material Symbols font hasn't finished loading
          // (headless screenshots, slow Google Fonts CDN).
          h('div', { className: 'empty-inline empty-state' },
            h('div', {
              className: 'empty-icon empty-state-icon' }, h('svg', {
                width: 40, height: 40, viewBox: '0 0 24 24', fill: 'none',
                stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round',
                strokeLinejoin: 'round', 'aria-hidden': true
              },
                h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
                h('path', { d: 'M7 9.5h10' }),
                h('path', { d: 'M7 13h6' }),
                h('path', { d: 'M16.5 16.5c1.4-1.1 2.5-2 2.5-3.2 0-1-.8-1.8-1.8-1.8-.5 0-1 .2-1.4.6-.4-.4-.9-.6-1.4-.6-1 0-1.8.8-1.8 1.8 0 1.2 1.1 2.1 2.5 3.2.3.2.7.2 1.4 0z', fill: 'currentColor', stroke: 'none' })
              )),
            h('div', { className: 'empty-state-title' }, 'Nothing on your watchlist'),
            h('div', { className: 'empty-state-sub' },
              !me
                ? 'Sign in with Steam, then tap the ♡ on any item, on the market or in the database, to track price drops here.'
                : 'Click the ♡ on any item, on the market or in the database, and it will show up here so you can watch its price. Use its Set price alert button to get notified when it drops.'),
            !me
              ? h('button', {
                  className: 'btn btn-accent',
                  onClick: () => signInWithSteam()
                }, 'Sign in with Steam')
              : h('div', { className: 'empty-state-actions' },
                  h('a', { className: 'btn btn-accent', href: '/market' }, 'Browse the market'),
                  // Holds every known skin, also while nothing is for sale.
                  h('a', { className: 'btn btn-ghost', href: '/db' }, 'Open the database'))
          ),
          // Recently-viewed jumpstart (batch 428). Mirrors the empty-cart
          // pattern from batch 427 — offers one-click deep-links back to
          // items the user already considered, so a first-time ♡ visit
          // doesn't dead-end at "Browse marketplace" alone.
          (() => {
            let recent = [];
            try { recent = JSON.parse(localStorage.getItem('sb_recently_viewed') || '[]'); }
            catch { recent = []; }
            recent = (recent || []).slice(0, 6);
            if (recent.length === 0) return null;
            return h('div', { className: 'wl-recent' },
              h('div', {
                className: 'wl-recent-title' }, 'Recently viewed'),
              h('div', {
                className: 'wl-recent-row' },
                recent.map(it => {
                  // Batch 912 — same property-name fix as the cart-empty
                  // pill (app.js:6067). Stored records use imageUrl +
                  // lowestPrice; the pill was reading thumb + price and
                  // silently rendering naked without thumbnail / price.
                  const priceVal = it.lowestPrice != null ? parseFloat(it.lowestPrice) : null;
                  return h('a', {
                  key: 'rv-wl-' + it.id,
                  href: '/item/' + it.id,
                  className: 'wl-recent-item',
                  title: it.name + (priceVal > 0 ? (it.priceIsBid ? ' · bid ' : ' · ') + fmt(priceVal) : '')
                },
                  it.imageUrl && h('img', {
                    src: it.imageUrl, alt: '',
                    // Steam's CDN refuses hotlinks with a referrer; a dead image goes, the name follows.
                    referrerPolicy: 'no-referrer',
                    onError: (e) => { e.currentTarget.style.display = 'none'; } }),
                  h('span', { className: 'wl-recent-name' }, it.name),
                  priceVal > 0 && h('span', null, itemBidTag(it), fmt(priceVal))
                );
                })
              )
            );
          })()
        )
      : h('div', { className: 'wl-page' },
          lookupNote,
          // Server-side alerts summary — appears above the filter row when
          // the user has any persistent alerts. ACTIVE + FIRED counts plus
          // an inline list (first 5) with per-row cancel buttons. When
          // there are none, render nothing so anonymous users and users
          // who never set an alert don't see dead chrome.
          // Category chip row — only rendered when the watchlist spans
          // more than one category, so a user with 3 items in the same
          // category doesn't see noise. Each chip is a one-click filter.
          categoriesInWatchlist.length > 1 && h('div', { role: 'group', 'aria-label': 'Category',
            className: 'dk-chips' },
            h('button', {
              className: `wallet-tx-filter-chip ${catFilter === 'All' ? 'active' : ''}`,
              'aria-pressed': catFilter === 'All',
              onClick: () => setCatFilter('All')
            }, `All · ${rows.length}`),
            categoriesInWatchlist.map(c => {
              const n = rows.filter(r => (r.listing?.item?.category || 'Other') === c).length;
              return h('button', {
                key: c,
                className: `wallet-tx-filter-chip ${catFilter === c ? 'active' : ''}`,
                'aria-pressed': catFilter === c,
                onClick: () => setCatFilter(c),
                disabled: n === 0
              }, `${c} · ${n}`);
            })
          ),
          // Batch 640 — State filter row (CSFloat Visual Manual §27).
          // All / Listed / Unavailable. Counts are derived from the
          // pre-state-filter rows so each chip always shows the real
          // bucket size regardless of which is currently selected.
          // Hidden when the watchlist is uniformly one state (e.g. a
          // user whose entire watchlist is actively listed) so the row
          // doesn't clutter an uninteresting view.
          (() => {
            const listedN = rows.filter(r => !r.listing?.__noListing).length;
            const gone    = rows.filter(r => r.listing?.__noListing === true).length;
            if (listedN === 0 || gone === 0) return null; // uniform state, hide
            return h('div', { role: 'group', 'aria-label': 'State',
              className: 'dk-chips' },
              h('span', { className: 'dk-chips-label' }, 'State'),
              [
                { id: 'ALL',          label: 'All',          n: rows.length },
                { id: 'LISTED',       label: 'Listed',       n: listedN },
                { id: 'UNAVAILABLE',  label: 'Unavailable',  n: gone }
              ].map(opt => h('button', {
                key: opt.id,
                className: `wallet-tx-filter-chip ${stateFilter === opt.id ? 'active' : ''}`,
                'aria-pressed': stateFilter === opt.id,
                onClick: () => setState(opt.id),
                title: opt.id === 'UNAVAILABLE'
                  ? 'Watched items currently off the market (sold out or delisted)'
                  : opt.id === 'LISTED'
                    ? 'Watched items you can buy right now'
                    : 'Every watched item'
              }, `${opt.label} · ${opt.n}`))
            );
          })(),
          h('div', { className: 'wl-bar', role: 'tablist', 'aria-label': 'Watchlist filter' },
            // WAI-ARIA tabs pattern + keyboard nav, mirroring WalletModal /
            // LoadoutModal / MyStallModal. Use navigate() (not raw pushState)
            // so the SPA router fires popstate → title-effect → updates
            // document.title to "All Items · Watchlist" / "Price drops · Watchlist".
            (() => {
              const TABS = [false, true]; // showDropsOnly values
              const onKey = (e) => {
                if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
                e.preventDefault();
                const idx = TABS.indexOf(showDropsOnly);
                let n = idx;
                if (e.key === 'ArrowRight' || e.key === 'End') n = TABS.length - 1;
                else if (e.key === 'ArrowLeft' || e.key === 'Home') n = 0;
                const next = TABS[n];
                setShowDropsOnly(next);
                navigate('/watchlist/' + (next ? 'drops' : 'all'));
                e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
              };
              return [
                h('button', {
                  key: 'all',
                  className: `offer-tab ${!showDropsOnly ? 'active' : ''}`,
                  role: 'tab',
                  'aria-selected': !showDropsOnly,
                  // WCAG 4.1.2 — aria-controls points at the result region
                  // both tabs filter (same panel, different filter state).
                  'aria-controls': 'watchlist-results',
                  tabIndex: !showDropsOnly ? 0 : -1,
                  onKeyDown: onKey,
                  onClick: () => { setShowDropsOnly(false); navigate('/watchlist/all'); }
                }, 'All ', h('span', { className: 'filter-count' }, rows.length)),
                h('button', {
                  key: 'drops',
                  className: `offer-tab ${showDropsOnly ? 'active' : ''}`,
                  role: 'tab',
                  'aria-selected': showDropsOnly,
                  'aria-controls': 'watchlist-results',
                  tabIndex: showDropsOnly ? 0 : -1,
                  onKeyDown: onKey,
                  onClick: () => { setShowDropsOnly(true); navigate('/watchlist/drops'); }
                }, 'Price drops ', h('span', { className: 'filter-count' }, rows.filter(r => r.delta < 0 || r.alertHit).length))
              ];
            })(),
            // Sort select — defaults to "Added" (newest-first) so the
            // user sees their most recent stars on top, matching the
            // mental model of a shopping queue. Persisted to
            // localStorage so the pick survives a reload.
            h('select', {
              className: 'sort-select',
              value: sortBy,
              onChange: e => setSort(e.target.value),
              'aria-label': 'Sort watchlist'},
              h('option', { value: 'added' },        'Newest added'),
              h('option', { value: 'price_asc' },    'Price: Low → High'),
              h('option', { value: 'price_desc' },   'Price: High → Low'),
              h('option', { value: 'biggest_drop' }, 'Biggest drop'),
              h('option', { value: 'alert_gap' },    'Closest to alert')
            ),
            h('div', { className: 'dk-grow' }),
            // Add every watchlisted listing that's still actively for
            // sale to the cart in one click. Skips rows that have no
            // real listing yet (NO_LISTINGS badge) and items already
            // in the cart. Only shown when there's at least one
            // add-able row + a signed-in user (backend gates checkout).
            onAddToCart && (() => {
              // Auctions are won by bidding (checkout refuses them) and the
              // user's own listing can't be bought, so neither is counted.
              const addable = rows.filter(r => !r.listing.__noListing &&
                r.listing.listingType !== 'AUCTION' &&
                !(me?.id != null && r.listing.sellerUserId === me.id) &&
                !(cartHas && cartHas(r.listing.id)));
              if (addable.length === 0) return null;
              return h('button', {
                className: 'btn btn-ghost btn-sm',
                onClick: () => addable.forEach(r => onAddToCart(r.listing)),
                title: `Add ${addable.length} listing${addable.length === 1 ? '' : 's'} to your cart`
              }, 'Add all ' + addable.length + ' to cart');
            })(),
            // Bulk clear — one round-trip via DELETE /api/watchlist
            // instead of N per-item DELETEs. Drops price snapshots +
            // alert targets too so a re-star doesn't resurrect stale
            // state. Parent watchlist state is cleared by unstarring
            // each id through `onToggleStar` so the marketplace cards
            // un-highlight immediately — the server-side DELETE is a
            // best-effort reconcile on top.
            h('a', {
        className: 'btn btn-ghost btn-sm wl-export',
        href: '/api/watchlist/export.csv',
        title: 'Download your watchlist as CSV — each item with its lowest price, Steam price and number of listings.'
      }, csvLabel()),
            rows.length > 0 && h('button', {
              className: 'btn btn-ghost btn-danger btn-sm',
              onClick: async (e) => {
                const btn = e.currentTarget;
                // Latch: a double click must not send a second clear.
                if (bulkInFlight.has('watchlist-clear')) return;
                bulkInFlight.add('watchlist-clear');
                try {
                  if (!await askConfirm({
                    title: watchlist.length === 1 ? 'Clear 1 watchlisted item and cancel its price alert?' : `Clear all ${watchlist.length} watchlisted items and cancel their price alerts?`,
                    confirmLabel: 'Clear watchlist', cancelLabel: 'Keep watchlist', danger: true
                  })) return;
                  if (me?.id) {
                    // One bulk DELETE. Its result is checked: per-item
                    // unstar calls after it used to trip the rate limit and
                    // re-star most rows while the toast claimed success.
                    let res = null;
                    try {
                      const { clearWatchlist } = await import('./api.js');
                      res = await clearWatchlist();
                    } catch (_) { res = { error: 'Network error' }; }
                    if (!res || res.error || res.code) {
                      toast((res && (res.message || res.error)) || 'Could not clear your watchlist — try again.', 'err');
                      return;
                    }
                  }
                  // The list and this button go; land on the empty state's Browse link, not <body>.
                  focusPastOnUnmount(btn, '.empty-inline a.btn[href="/market"]');
                  // Drop client-side state so the marketplace grid un-stars
                  // cards at once (signed out, the list is local only).
                  if (typeof onClearAll === 'function') onClearAll();
                  else starred.forEach(l => { if (l?.item?.id) onToggleStar(l.item.id); });
                  store('sb_watchlist_snap', null);
                  store('sb_watchlist_alerts', null);
                  setSnapshots({});
                  setAlerts({});
                  // The server cancelled the price alerts on those items too.
                  try { loadServerAlerts(); } catch (_) {}
                  toast(`Cleared ${watchlist.length} watched item${watchlist.length === 1 ? '' : 's'}.`, 'ok');
                } finally { bulkInFlight.delete('watchlist-clear'); }
              }
            }, '✕ Clear all')
          ),
          filtered.length === 0
            ? h('div', { id: 'watchlist-results', className: 'empty-inline empty-state' },
                h('div', { className: 'empty-icon empty-state-icon' }, h(MaterialIcon, { name: 'inbox', size: 38 })),
                h('div', { className: 'empty-state-title' },
                  stateFilter === 'LISTED'
                    ? 'None of your watched items are actively listed right now.'
                    : stateFilter === 'UNAVAILABLE'
                      ? 'All of your watched items are currently listed — no unavailable rows.'
                      : catFilter !== 'All'
                        ? `No watched items in "${catFilter}".`
                        : showDropsOnly
                          ? 'No price drops yet'
                          : 'No watched items to show.'),
                catFilter === 'All' && stateFilter === 'ALL' && showDropsOnly && h('div', { className: 'empty-state-sub' },
                  'We remember what each item cost when you starred it and show the difference here.'),
                (catFilter !== 'All' || showDropsOnly || stateFilter !== 'ALL') && h('button', {
                  className: 'btn btn-ghost btn-sm',
                  // This button goes once rows show; land on the selected filter tab, not <body>.
                  onClick: (e) => { focusPastOnUnmount(e.currentTarget, '[aria-label="Watchlist filter"] [role="tab"][aria-selected="true"]'); setCatFilter('All'); setState('ALL');
                    // As the All tab does: the URL and title said Price Drops over the full list.
                    if (showDropsOnly) { setShowDropsOnly(false); navigate('/watchlist/all'); } }
                }, 'Clear filters'))
            : h('div', { id: 'watchlist-results', className: 'listing-grid' },
                filtered.map(r => h('div', { key: r.listing.id, className: 'wl-cell' },
                  h(GridCard, {
                    listing: r.listing,
                    starred: true,
                    onToggleStar,
                    onClick: () => {
                      // No onClose() first: the route change below unmounts
                      // this page, and pushing /market in between made Back
                      // from the item land on the market, not the watchlist.
                      // Nothing listed: the card still opens the item page
                      // (history, buy order) its link points at.
                      if (r.listing.__noListing) navigate('/item/' + r.listing.item.id);
                      else onOpen(r.listing);
                    }
                  }),
                  /* Stub-listing overlay: the item is watched but there's
                     nothing active on the market right now. */
                  r.listing.__noListing && h('div', {
                    className: 'watchlist-delta' }, 'NO LISTINGS'),
                  !r.listing.__noListing && r.snap != null && r.delta !== 0 && h('div', {
                    className: 'watchlist-delta ' + (r.delta < 0 ? 'drop' : 'rise'),
                    title: `Starred at ${fmt(r.snap)} · now ${fmt(wlShownPrice(r.listing))}`
                  },
                    r.delta < 0 ? '▼ ' : '▲ ',
                    fmt(Math.abs(r.delta)),
                    ' (', (r.pct >= 0 ? '+' : ''), r.pct.toFixed(1), '%)'
                  ),
                  r.alertHit && h('div', { className: 'watchlist-alert-hit', title: `Alert target: ${fmt(r.target)}` },
                    'Alert hit'),
                  // Alert control strip — click to set, edit, or clear a
                  // per-item price target. Persisted in sb_watchlist_alerts.
                  !r.listing.__noListing && h('div', { className: 'watchlist-alert-bar' },
                    editingAlert === r.listing.item.id
                      ? h('div', { className: 'watchlist-alert-edit' },
                          h('input', {
                            type: 'text',
                            step: '0.01',
                            min: '0',
                            inputMode: 'decimal',
                            enterKeyHint: 'done',
                            'aria-label': 'Target price (USD-anchored)',
                            // The target is stored and compared in USD; a local
                            // symbol here invited ¥1500 that saved as $1500.
                            placeholder: 'Target price (USD)',
                            title: 'Type a price (USD-anchored). When the listing drops at or below this number, you get a notification.',
                            value: alertDraft,
                            autoFocus: true,
                            onChange: (e) => setAlertDraft(e.target.value),
                            onKeyDown: (e) => {
                              if (e.key === 'Enter') saveAlert(r.listing.item.id, alertDraft);
                              if (e.key === 'Escape') setEditingAlert(null);
                            }
                          }),
                          h('button', {
                            className: 'btn btn-accent btn-sm',
                            onClick: () => saveAlert(r.listing.item.id, alertDraft)
                          }, 'Set'),
                          r.target != null && h('button', {
                            className: 'btn btn-ghost btn-sm',
                            onClick: () => saveAlert(r.listing.item.id, '')
                          }, 'Clear')
                        )
                      : h('button', {
                          className: 'watchlist-alert-btn ' + (r.target != null || r.restock ? 'set' : ''),
                          onClick: (e) => {
                            e.stopPropagation();
                            setEditingAlert(r.listing.item.id);
                            setAlertDraft(r.target != null ? String(r.target) : '');
                          }
                        }, r.target != null
                          ? `Alert ≤ ${fmt(r.target)}`
                          : r.restock ? '↻ Restock alert' : 'Set price alert')
                  )
                )))
        )
  );
}

// ── Wallet (deposit/withdraw/history) ───────────────────────────
// 5941d57 changed the admin credit stamp from 'admin' to 'admin_<adminUserId>'
// so the rolling 24h cap could be keyed per actor -- that is load-bearing and
// stays in the database. But this string is rendered in the user's OWN wallet
// history and in the copy-for-support text, so it was showing customers the
// internal id of the staff member who touched their account.
//
// Collapse it back for display only. Module scope so Profile ->
// Transactions uses it as well as the wallet history. Also covers 'admin_null', which would
// otherwise render literally if adminUserId were ever absent.
// "-5", "-5%", "+5.5 %", "-5,5" -> a number; "$5" or "1,234" is no percentage.
const parsePercent = (text) => {
  const m = /^([+-]?)\s*(\d+[.,]?\d{0,2}|[.,]\d{1,2})\s*%?$/.exec(String(text ?? '').trim().replace(/^[\u2212\u2013]/, '-'));
  return m ? Number(m[1] + m[2].replace(',', '.')) : NaN;
};

function customerFacingRef(ref) {
  if (!ref) return ref;
  return /^admin(_.*)?$/.test(ref) ? 'admin' : ref;
}

// The wallet page before its balance is in (or when it could not be read): the
// same frame and side menu, so nothing moves when the rest arrives.
function WalletWaiting({ me, failed, onRetry }) {
  return h('div', { className: 'modal-backdrop' },
    h('div', { className: 'modal wallet-modal', 'aria-busy': !failed },
      h('h1', { className: 'visually-hidden' }, 'Wallet'),
      h(AccountNav, { active: 'wallet', me }),
      h('div', { className: 'acct-main' }, failed
        ? h(LoadFailed, { title: "Couldn't load your wallet",
            text: 'Your money is safe. Check your connection and try again.',
            onRetry: (e) => { focusPastOnUnmount(e.currentTarget, '.acct-link[aria-current="page"]'); onRetry(); } })
        : h('div', { className: 'spinner', role: 'status', 'aria-label': 'Loading wallet' }))));
}

export function WalletModal({ wallet, failed, transactions, me, onClose, onRefresh, initialTab, prefillAmount, buyReturn, onBuyReturn }) {
  // Everything on this page is in dollars, as it is charged and stored: a
  // euro balance over dollar presets mixed two currencies in one form. The
  // viewer's currency shows once, marked approx., under the balance.
  const [tab, setTab]       = useState(initialTab || 'deposit');
  const [amount, setAmount] = useState(prefillAmount != null ? String(prefillAmount) : '');
  // Batch 991 — honour the sb_privacy toggle on the wallet hero too.
  // Previously only the nav-bar wallet button masked the balance when
  // privacy mode was on; the full WalletModal showed the real amount,
  // so privacy was half-effective (a screenshot / shoulder-surfing
  // user still saw the number the moment they opened the wallet).
  // The maskMoney helper pairs with the privacy state so any `fmtUsd()`
  // call in the hero + pending-chips + transaction rows substitutes
  // `$•••••` when the user has opted into masking.
  const [privacy, setPrivacy] = useState(() => {
    try { return localStorage.getItem('sb_privacy') === '1'; } catch { return false; }
  });
  useEffect(() => {
    const onStorage = (e) => {
      if (e.key === 'sb_privacy') setPrivacy(e.newValue === '1');
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
  const maskMoney = (v) => privacy ? '$•••••' : fmtUsd(v);
  // Wallet activity tiles — deposits, sales, purchases and withdrawals for
  // the chosen window. These used to be a purchase-only strip fed by
  // /wallet/spend, so a seller never saw a sale credit or a deposit here,
  // and a seller with no purchases saw no summary at all. Re-read whenever
  // the balance moves so a sale that just settled shows up.
  const [activity, setActivity] = useState(null);
  const [activityWindow, setActivityWindow] = useState('all');
  useEffect(() => {
    let alive = true;
    if (!me) return;
    fetchWalletActivity().then(s => { if (alive) setActivity(s || false); });
    return () => { alive = false; };
  }, [me, wallet?.balance]);
  // If the app redirected from the cart low-balance warning with a
  // shortfall amount, honor it exactly once. Subsequent tab switches or
  // the user typing take over. Prefill flashes a yellow glow so the
  // user sees where the number came from.
  useEffect(() => {
    if (prefillAmount != null && prefillAmount !== '') {
      setAmount(String(prefillAmount));
      setTab('deposit');
    }
  }, [prefillAmount]);
  // Topping up to buy something: fill in what is still missing, and once it is
  // there put focus on the way back.
  const missing = buyReturn ? missingFor(wallet, buyReturn.price) : 0;
  const topUp = missing > 0 ? depositFor(wallet, missing) : null;
  const wasMissingRef = useRef(0);
  const filledRef = useRef(null);
  const buyReturnRef = useRef(null);
  useEffect(() => {
    if (topUp && tab === 'deposit') { setAmount(topUp); filledRef.current = topUp; }
    // Nothing left to top up for: take back the amount filled in for it.
    else if (!buyReturn && filledRef.current) { const was = filledRef.current; filledRef.current = null; setAmount(a => (a === was ? '' : a)); }
    else if (!topUp && wasMissingRef.current > 0 && buyReturnRef.current) buyReturnRef.current.focus();
    wasMissingRef.current = missing;
  }, [topUp, buyReturn]);
  useEffect(() => {
    if (initialTab && (initialTab === 'deposit' || initialTab === 'withdraw' || initialTab === 'history')) {
      setTab(initialTab);
      // Back/Forward from a focused tab: focus follows the selected tab.
      if (document.activeElement?.id?.startsWith('wallet-tab-')) document.getElementById('wallet-tab-' + initialTab)?.focus();
    }
  }, [initialTab]);
  // Batch 829 / Batch 1167 — Escape closes the wallet modal AND focus
  // trap keeps Tab inside it AND focus restores to the trigger on
  // unmount. Busy state lives per submit call so the keyboard dismiss
  // is safe at rest; in-flight Stripe checkout redirects away from the
  // page before Esc could fire.
  const panelRef = useRef(null);
  // Synchronous re-entrancy guard (matches buyConfirmBusyRef / trades busyRef):
  // the `busy` state flag is async, leaving a rapid-double-click window that
  // could fire two withdrawal/deposit POSTs. This ref latches synchronously.
  const submittingRef = useRef(false);
  // /wallet is a full-page route, so the popup behaviour (Escape leaves
  // the page, focus pulled to the first control on every 8s balance poll)
  // is off, as on the item page.
  useDialogA11y(panelRef, onClose, false);
  const [totpCode, setTotpCode] = useState('');
  const [busy, setBusy]     = useState(false);
  const [error, setError]   = useState('');
  // Cash-out / payout status (Stripe Connect). `null` = still loading;
  // once resolved it's { payoutsEnabled, onboardingNeeded }. In dev with
  // no Stripe keys the endpoint 404s / returns null → we treat that as
  // "setup needed", which is harmless (the setup button still renders and
  // the backend gates the actual withdrawal). `onboarding` flips true
  // while we're redirecting to the Stripe-hosted flow.
  const [connect, setConnect] = useState(null);
  const [onboarding, setOnboarding] = useState(false);
  useEffect(() => {
    let alive = true;
    if (!me) return;
    fetchConnectStatus().then(s => {
      if (!alive) return;
      // Normalise: a null response (endpoint off / dev) means setup is
      // still needed. payoutsEnabled drives the "ready" branch.
      // `live` / `simulated` are carried through because they decide what the
      // withdraw form may ask for: on a live deployment the payout goes to the
      // wallet's Stripe Connect account and nothing the user types is used,
      // while a simulated (keyless) deployment has no Stripe account to
      // onboard at all -- its "Set up cash-out" button only bounced the page.
      setConnect(s
        ? { payoutsEnabled: !!s.payoutsEnabled, onboardingNeeded: s.onboardingNeeded || !s.payoutsEnabled,
            live: !!s.live, simulated: !!s.simulated && !s.live, started: !!s.hasAccount, sent: !!s.detailsSubmitted }
        : { payoutsEnabled: false, onboardingNeeded: true });
    });
    return () => { alive = false; };
  }, [me, wallet?.balance]);
  // Deposits still open: ask Stripe how each one stands. This credits one that
  // was paid while the page was closed, and otherwise says what it waits for.
  const [depositChecks, setDepositChecks] = useState({});
  const askedRef = useRef(new Set());
  const openDeposits = (Array.isArray(transactions) ? transactions : [])
    .filter(t => t.type === 'DEPOSIT' && t.status === 'PENDING' && /^cs_/.test(t.stripeReference || ''));
  const openKey = openDeposits.map(t => t.id).join();
  useEffect(() => {
    openDeposits.filter(t => !askedRef.current.has(t.id)).slice(0, 5).forEach(async t => {
      askedRef.current.add(t.id);
      const r = await confirmDeposit(t.stripeReference).catch(() => null);
      if (r && r.status && !r.code) onRefresh();
      else if (r && /^DEPOSIT_/.test(r.code || '')) setDepositChecks(c => ({ ...c, [t.id]: r }));
    });
  }, [openKey]);
  const dropDeposit = async (t) => {
    const r = await cancelDeposit(t.stripeReference).catch(() => null);
    if (!r || r.code || r.error) toast((r && (r.message || r.error)) || 'Could not cancel this deposit. Please try again.', 'err');
    await onRefresh();
  };
  // Kick off Stripe-hosted onboarding (identity verification + bank/card
  // payout) and redirect the browser to the returned URL.
  const startCashoutSetup = async () => {
    setOnboarding(true);
    setError('');
    try {
      const res = await connectOnboard();
      // Backend returns the Stripe-hosted onboarding URL as `onboardingUrl`
      // (both live + dev/simulated modes). Accept `url` too as a defensive
      // fallback in case the contract ever changes.
      const url = res && (res.onboardingUrl || res.url);
      if (url) { window.location.href = url; return; }
      // No URL back — surface a friendly message rather than the raw code.
      setError((res && res.message) || 'Could not start cash-out setup. Please try again.');
    } catch (_) {
      setError('Could not start cash-out setup. Please try again.');
    } finally {
      setOnboarding(false);
    }
  };
  // History type filter. Values match the Transaction.type strings the
  // backend serializes — DEPOSIT / SALE / PURCHASE / WITHDRAW / REFUND /
  // ADJUSTMENT_CREDIT / ADJUSTMENT_DEBIT. 'ALL' = no filter.
  const [txTypeFilter, setTxTypeFilter] = useState('ALL');
  // A transaction reference as a CUSTOMER may see it.
  //

  // Free-text search over description + stripeReference. Great for
  // finding "that listing I bought" or "where did this withdrawal go"
  // without scrolling through 500 rows.
  const [txSearch, setTxSearch] = useState('');
  // Batch 638 — month picker (CSFloat Visual Manual §24 parity).
  // Value is 'ALL' for no month filter, or 'YYYY-MM' for a specific
  // calendar month. Starts at 'ALL' so the view opens with every
  // transaction visible, not silently scoped to the current month.
  const [txMonth, setTxMonth] = useState('ALL');

  // Batch 720 removed a fee breakdown that claimed deductions the server
  // never applied — the UI was lying in the user's favour. Under the
  // pass-through pricing decision the server DOES deduct now, so the
  // breakdown is back, and the same rule applies in the other direction:
  // it must show exactly what will happen, never a rounder, friendlier
  // number. A deposit form promising $100 that credits $96.80 is a
  // chargeback generator.
  //
  // Rates come from the server (`wallet.feeSchedule`), never hardcoded —
  // a client carrying its own copy of "2.9%" silently stops matching the
  // day an operator sets a negotiated rate. `active` is false in dev mode
  // (no Stripe keys ⇒ no Stripe charge), so the preview shows no
  // deduction there, matching devModeDeposit crediting gross.
  //
  // The authoritative figures still come back on the /deposit and
  // /withdraw responses; this is the pre-commit estimate.
  const amt = parseMoneyInput(amount) || 0;
  const feeSchedule = (wallet && wallet.feeSchedule) || null;
  const feesActive = !!(feeSchedule && feeSchedule.active);
  // FLOOR, mirroring PlatformLedgerService.feeCharged, which uses
  // RoundingMode.FLOOR so the sub-cent goes to the user.
  //
  // The Math.round-before-floor is NOT decoration. The obvious
  // `Math.floor(raw * 100) / 100` disagrees with the server's BigDecimal
  // on 14 of the 99,802 whole-cent amounts between $1.00 and $500.00 —
  // including **$20.00**, which is a preset button: 20 * 2.9 / 100 + 0.30
  // lands a hair under 0.88 in binary floating point, so the naive floor
  // quotes a $0.87 fee against the $0.88 actually charged and promises a
  // credit one cent too high. Scaling to micro-units and rounding there
  // first absorbs the representation error before the floor sees it.
  //
  // Verified exhaustively against the BigDecimal implementation across
  // both fee legs for every whole-cent amount in that range: 99,802/99,802
  // exact. A preview that is only usually right teaches users to stop
  // reading it, and this one is load-bearing disclosure.
  const feeFor = (gross, pct, fixed) => {
    if (!(gross > 0)) return 0;
    const raw = (gross * (parseFloat(pct) || 0)) / 100 + (parseFloat(fixed) || 0);
    return Math.max(0, Math.floor(Math.round(raw * 1e6) / 1e4) / 100);
  };
  const previewRateFee = !feesActive || !(amt > 0) ? 0 : (tab === 'deposit'
    ? feeFor(amt, feeSchedule.depositFeePercent, feeSchedule.depositFeeFixed)
    : feeFor(amt, feeSchedule.withdrawalFeePercent, feeSchedule.withdrawalFeeFixed));
  // The leg that is not a rate, and the reason the preview was wrong.
  //
  // Stripe Connect bills a fixed charge per monthly-active payout account.
  // The server passes it through on a payout BELOW the break-even and
  // absorbs it at or above (StripeService.requestWithdrawal), so on a $10
  // first-of-month withdrawal the real deduction is $0.27 + $2.00 — and
  // this preview, built only from the percentage legs, promised $0.27 and
  // "you receive $9.73" against an actual $7.73. Disclosure that is wrong
  // by 20% of the payout is worse than none: the user consents to a number
  // that never existed.
  //
  // Three inputs, all SERVER-SUPPLIED, none inferred: whether the charge is
  // due on this wallet this month (`perAccountChargeDue`), how much it is
  // (`perAccountMonthlyFee`), and the amount at or above which it is waived
  // (`perAccountWaiverAt`). The single comparison below is the same one the
  // server makes. All three collapse to zero on a rail with no per-account
  // charge and in dev mode, where the line simply does not render.
  const perAccountFee   = parseFloat((feeSchedule && feeSchedule.perAccountMonthlyFee) || 0) || 0;
  const perAccountWaive = parseFloat((feeSchedule && feeSchedule.perAccountWaiverAt) || 0) || 0;
  const perAccountDue   = !!(wallet && wallet.perAccountChargeDue);
  const previewAccountFee = (tab === 'withdraw' && feesActive && perAccountDue
      && amt > 0 && perAccountFee > 0 && amt < perAccountWaive) ? perAccountFee : 0;
  const previewFee = previewRateFee + previewAccountFee;
  const previewNet = Math.max(0, amt - previewFee);

  const submit = async () => {
    if (submittingRef.current) return;
    setError('');
    if (moneyInputError(amount)) { setError(moneyInputError(amount)); return; }
    const num = parseMoneyInput(amount);
    if (!num || num <= 0) { setError('Enter a valid amount'); return; }
    // Mirror the server's minimum so a too-small amount gets an actionable
    // inline message instead of a generic "Request body failed validation"
    // round-trip.
    //
    // The number is READ, never recomputed. It used to be a hardcoded $1.00
    // on both legs, matching the @DecimalMin on the request DTOs; both are
    // now DERIVED server-side from the processor rates and the per-account
    // payout charge (PlatformLedgerService.minDeposit / minWithdrawal), so a
    // second copy here would be wrong the moment a rate moved. The $1.00
    // fallback is the DTO floor that still applies underneath, and is what
    // this sees before /api/wallet has loaded or when pass-through pricing
    // is off.
    //
    // The absolute floor below is a CENT, matching WithdrawRequest's
    // @DecimalMin after it was lowered from $1.00. It used to be $1.00 here
    // too, and the pair of them cancelled the full-balance sweep exemption
    // for any balance under a dollar — the one case the exemption exists
    // for.
    //
    // Withdrawals use the per-wallet figure: the per-account charge falls
    // once a calendar month, so the minimum is higher on this wallet's first
    // payout of the month. A full-balance withdrawal is exempt from it
    // server-side and must not be blocked here either — that exemption is
    // the reason a raised minimum cannot strand a balance.
    const serverMin = tab === 'withdraw'
      ? parseFloat((wallet && wallet.minWithdrawalNow) || 0)
      : parseFloat((feeSchedule && feeSchedule.minDeposit) || 0);
    const bal = parseFloat((wallet && wallet.balance) || 0);
    const isSweep = tab === 'withdraw' && bal > 0 && Math.abs(num - bal) < 0.005;
    const minAmt = Math.max(tab === 'withdraw' ? 0.01 : 1, serverMin || 0);
    if (num < minAmt && !isSweep) {
      setError(tab === 'withdraw'
        ? 'Minimum withdrawal is ' + fmtUsd(minAmt) + ' — or withdraw your full balance in one go.'
        : 'Minimum deposit is ' + fmtUsd(minAmt) + '.');
      return;
    }
    // The daily limit is the real one for a deposit; the server refuses more.
    const dayCap = tab === 'deposit' ? parseFloat(wallet && wallet.dailyDepositCap) || 0 : 0;
    if (dayCap > 0 && num > dayCap) { setError(`You can deposit up to ${fmtUsd(dayCap)} in any 24 hours.`); return; }
    if (num > 10000) { setError('Maximum per transaction is $10,000'); return; }
    // Money still in its waiting time: the server refuses it, but only after
    // the dialog below had promised "You receive" that amount.
    const free = parseFloat(wallet && wallet.withdrawableNow);
    // Not when a part has freed up since this page loaded: the server decides.
    const stale = wallet && wallet.heldNextFreeAt && wallet.heldNextFreeAt <= Date.now();
    // A dispute or claim pause has its own answer, and no date lifts it.
    const paused = wallet && (wallet.disputeHoldCount > 0 || wallet.claimHoldCount > 0);
    if (tab === 'withdraw' && !paused && parseFloat(wallet && wallet.heldAmount) > 0 && Number.isFinite(free) && !stale && num > free + 0.004) {
      const until = wallet.heldNextFreeAt
        ? ' More frees up on ' + freeAtText(wallet.heldNextFreeAt) + '.' : '';
      setError((free > 0 ? `You can withdraw up to ${fmtUsd(free)} now.` : 'Nothing can be withdrawn yet.') + until);
      return;
    }
    // No typed "payout destination". The form used to REQUIRE one ("Stripe
    // Connect ID or bank reference") although StripeService.requestWithdrawal
    // never reads it: live payouts go to the wallet's Stripe Connect account
    // and the simulated path writes its own dev_payout_ reference. The field
    // only made sellers type a meaningless string -- or their bank details --
    // into a box whose value was discarded.
    if (tab === 'withdraw') {
      const fees = [
        previewRateFee > 0 && `Payout fee: ${fmtUsd(previewRateFee)}.`,
        previewAccountFee > 0 && `Monthly payout account fee: ${fmtUsd(previewAccountFee)}.`
      ].filter(Boolean).join(' ') || 'No fee.';
      if (!await askConfirm({
        title: `Withdraw ${fmtUsd(num)}?`,
        body: fees + '\n\n' + (connect && connect.simulated
          ? 'Test mode: your balance goes down and no real money is sent.'
          : 'It goes to your Stripe cash-out account straight away and cannot be called back.'),
        amount: { label: 'You receive', value: fmtUsd(previewNet) },
        confirmLabel: `Withdraw ${fmtUsd(num)}`, cancelLabel: 'Not now'
      })) return;
      if (submittingRef.current) return;
    }
    submittingRef.current = true;
    setBusy(true);
    try {
      if (tab === 'deposit') {
        const res = await depositFunds(num);
        if (res.code || res.error) { setError(res.error || res.message); return; }
        if (res.live && res.checkoutUrl) {
          // Real Stripe redirect — the user will land back on
          // /?deposit=success which already triggers a wallet refresh +
          // toast in app.js so no toast needed here.
          try { sessionStorage.setItem('sb_deposit_session', res.sessionId); } catch (_) { /* cancel then only leaves it pending */ }
          window.location.href = res.checkoutUrl;
          return;
        }
        setAmount('');
        await onRefresh();
        // Pre-fix: dev/test path was silent on success. The amount input
        // cleared and the balance updated, but a user clicking "Deposit
        // $50" got no explicit confirmation that the credit landed.
        // Mirrors the named-success pattern from buy/offer/bid handlers.
        toast(`Deposited ${fmtUsd(num)} — your wallet balance updated.`, 'ok');
      } else {
        const res = await withdrawFunds(num, undefined, totpCode);
        if (res.code || res.error) {
          // Seller hasn't finished Stripe Connect onboarding yet — don't
          // dump the raw CONNECT_ONBOARDING_REQUIRED code. Point them at
          // the "Set up cash-out" card and make sure it's showing.
          if (res.code === 'CONNECT_ONBOARDING_REQUIRED') {
            setConnect(c => ({ ...c, payoutsEnabled: false, onboardingNeeded: true }));
            setError('Finish setting up cash-out before you withdraw. Use the button above.');
            return;
          }
          // If 2FA required but missing, hint at the TOTP input instead
          // of just showing the raw message.
          if (res.code === 'TOTP_REQUIRED' || res.code === 'TOTP_INVALID') {
            setError(res.message || 'Two-factor code required');
          } else {
            setError(res.error || res.message);
          }
          return;
        }
        setAmount(''); setTotpCode('');
        await onRefresh();
        // Pre-fix: silent on success — user requested a withdraw, the
        // form cleared, and the only feedback was the wallet hero
        // ticking down. Withdrawals are PENDING until staff approves
        // (could be hours), so an explicit toast is critical so the
        // user understands the money isn't out yet but the request is
        // queued.
        // Say what actually happened. /withdraw completes immediately: live,
        // it is a Stripe Transfer to the seller's cash-out account (Stripe then
        // pays the bank on its own schedule); simulated, nothing is sent at
        // all. The old "pending staff review" toast described neither.
        if (res.status === 'PENDING') {
          toast(`Withdrawal of ${fmtUsd(num)} requested — pending review. Track status in History.`, 'ok');
        } else if (connect && connect.simulated) {
          toast(`Test-mode withdrawal of ${fmtUsd(num)} recorded — no real money was sent.`, 'ok');
        } else {
          toast(`Withdrawal of ${fmtUsd(num)} sent to your Stripe cash-out account. Stripe pays it on to your bank on its own payout schedule.`, 'ok');
        }
      }
    } catch (e) {
      setError(e.message || 'Request failed');
    } finally {
      setBusy(false);
      submittingRef.current = false;
    }
  };

  const presets = tab === 'deposit' ? [25, 50, 100, 250, 500] : [25, 50, 100, 250];

  /* In full-page mode (.site-root.full-page-mode) the backdrop is a normal
     in-flow div — clicking outside the .modal would otherwise bounce back
     to /. Skip onClose then so /wallet behaves like a real page. */
  const handleBackdropClick = (e) => {
    if (document.querySelector('.site-root.full-page-mode')) return;
    onClose && onClose();
  };
  // Boss QA G8 — /wallet was rendering "$0.00" + Deposit / Withdraw /
  // History tabs even for anonymous viewers, which read like a real
  // empty wallet a returning user might mistakenly try to top up. Now
  // anon visitors get the same Sign-in gate as /profile and /sell so
  // the deposit form never appears until the account exists.
  if (!me) {
    // Signed in here before: hold the account page's place, not the guest's.
    if (!isAuthKnown() && stored('sb_signed_in')) return h(WalletWaiting, {});
    return h(InfoModal, { title: 'Wallet', onClose },
      h(SignInNeededEmptyState, { what: 'your wallet, deposits, and withdrawal history' }),
      // What it is for and why money is safe in it, as Help and the FAQ say it.
      isAuthKnown() && h('div', { className: 'help-steps wallet-about' },
        [['Add money by card', 'Pay through Stripe Checkout. Your balance is credited as soon as Stripe confirms the payment. We never store card details.'],
         ['Your payment waits in escrow', "When you buy from another player, your payment is held in escrow until you confirm the item arrived, or 8 days after it is marked sent. If it isn't sent within 3 days, the price goes back to your wallet."],
         ['Get paid for what you sell', 'Your price minus the 2% fee goes to your wallet when the buyer confirms, or 8 days after you mark the item sent.'],
         ['Cash out through Stripe', "Withdrawals need a verified email, plus a 2FA code if you turned it on. Stripe's processing fee is passed on at cost and shown before you confirm."]
        ].map(([t, b]) => h('div', { key: t },
          h('h2', { className: 'help-step-title' }, t),
          h('p', { className: 'help-step-body' }, b)))));
  }
  if (!wallet) return h(WalletWaiting, { me, failed, onRetry: onRefresh });
  return h('div', { className: 'modal-backdrop', onClick: handleBackdropClick },
    h('div', {
      ref: panelRef,
      className: 'modal wallet-modal',
      onClick: e => e.stopPropagation(),
      // Batch 829 — Wallet modal a11y. role=dialog + aria-modal so
      // screen readers announce the wallet dialog on open. aria-label
      // is static because the wallet doesn't have a visible header
      // (the hero shows balance, not a "Wallet" title).
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Wallet'
    },
      h('button', { className: 'modal-close', onClick: onClose, 'aria-label': 'Close wallet' }, '✕'),
      // Visually-hidden H1 so /wallet has a real page heading for screen
      // readers + SEO crawlers. The wallet hero shows Balance / @username
      // but no actual <h1> — without this every /wallet page render had
      // zero headings and crawlers indexed it as a content-less surface.
      h('h1', { className: 'visually-hidden' },
        tab === 'deposit'  ? 'Deposit · Wallet' :
        tab === 'withdraw' ? 'Withdraw · Wallet' :
        tab === 'history'  ? 'Transaction History · Wallet' : 'Wallet'),
      h(AccountNav, { active: 'wallet', me }),
      h('div', { className: 'acct-main' },
      h('div', { className: 'wallet-hero' },
        // STRIPE LIVE / DEV MODE pill is a debug surface — meaningful to
        // staff (and the operator while wiring keys), confusing to end
        // users who just want to see their balance. Hide for non-staff.
        // The deposit modal already labels its own CTA "Deposit (dev mode)"
        // when stripeLive is false, so payers still see the warning where
        // it actually matters.
        me?.staff && h('div', { className: `wallet-mode-pill ${wallet.stripeLive ? 'live' : 'dev'}` },
          wallet.stripeLive ? '● STRIPE LIVE' : '● TEST MODE'),
        h('div', { className: 'wallet-hero-label' }, 'Wallet balance'),
        h('div', { className: 'wallet-hero-balance' }, maskMoney(wallet.balance)),
        !privacy && currencySymbol() !== '$' && h('div', { className: 'wallet-hero-user' },
          'US dollars · approx. ' + fmt(wallet.balance)),
        wallet.username && h('div', { className: 'wallet-hero-user' }, '@' + wallet.username),
        parseFloat(wallet.escrowAmount) > 0 && h('div', { className: 'wallet-hero-user', 'data-testid': 'wallet-in-escrow' },
          maskMoney(wallet.escrowAmount) + ' more is held in escrow for items you bought'),
        // Pending in-flight chips. Renders only when there's an actual
        // pending row so the wallet hero stays clean for users without
        // any outstanding deposits/withdrawals. Numbers come straight
        // from /api/wallet; the UI doesn't compute them itself.
        ((parseFloat(wallet.pendingWithdrawAmt) || 0) > 0 ||
         (parseFloat(wallet.pendingDepositAmt)  || 0) > 0) &&
          h('div', { className: 'wallet-pending-row' },
            (parseFloat(wallet.pendingWithdrawAmt) || 0) > 0 && (() => {
              // Batch 686 — status tooltip. New withdrawals complete at once,
              // so a PENDING row is a legacy one; no code sets a payout date,
              // so the tooltip quotes none. It surfaces the request age so a
              // user who's been waiting a week sees "requested 7d ago" and
              // knows to open a ticket instead of assuming it's normal.
              const pendingWithdraw = (transactions || [])
                .filter(t => (t.type === 'WITHDRAW' || t.type === 'WITHDRAWAL') && t.status === 'PENDING')
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
              const ageMs = pendingWithdraw?.createdAt
                ? (Date.now() - pendingWithdraw.createdAt)
                : 0;
              const ageLabel = ageMs > 0
                ? (ageMs < 3_600_000 ? Math.floor(ageMs / 60_000) + 'm ago'
                  : ageMs < 86_400_000 ? Math.floor(ageMs / 3_600_000) + 'h ago'
                  : Math.floor(ageMs / 86_400_000) + 'd ago')
                : '';
              const daysOld = ageMs / 86_400_000;
              const stale = daysOld > 3;
              return h('div', {
                className: 'wallet-pending-chip withdraw',
                title: stale
                  ? `Requested ${ageLabel} and still pending. Open a support ticket for a status check.`
                  : `Waiting to be sent to Stripe.${ageLabel ? ' Requested ' + ageLabel + '.' : ''}`
              },
                h('span', { className: 'wallet-pending-dot' }),
                h('span', { className: 'wallet-pending-label' }, 'Withdrawal pending'),
                h('span', { className: 'wallet-pending-amt' }, '−' + maskMoney(wallet.pendingWithdrawAmt)),
                ageLabel && h('span', { style: { marginLeft: 6, fontSize: 12, opacity: 0.7 } }, '· ' + ageLabel)
              );
            })(),
            (parseFloat(wallet.pendingDepositAmt) || 0) > 0 && (() => {
              // Tooltip ETA hint (batch 425). Pulls the most-recent
              // PENDING DEPOSIT createdAt from the transactions list so
              // the chip can answer "is this stuck or just slow?". Stripe
              // webhooks usually settle within ~10s but can lag a minute
              // on a busy hour. The 48h sweeper (batch 403) safety-nets
              // anything that never returns.
              const pendingDeposit = (transactions || [])
                .filter(t => t.type === 'DEPOSIT' && t.status === 'PENDING')
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
              const ageMs = pendingDeposit?.createdAt
                ? (Date.now() - pendingDeposit.createdAt)
                : 0;
              const ageLabel = ageMs > 0
                ? (ageMs < 60_000 ? 'just now'
                  : ageMs < 3_600_000 ? Math.floor(ageMs / 60_000) + 'm ago'
                  : Math.floor(ageMs / 3_600_000) + 'h ago')
                : '';
              const stale = ageMs > 5 * 60_000;
              return h('div', {
                className: 'wallet-pending-chip deposit',
                title: stale
                  ? `Started ${ageLabel}. A deposit usually arrives within a minute. If you left the Stripe page without paying, this clears by itself within 48 hours.`
                  : 'Stripe is processing it. It usually arrives within a minute.'
              },
                h('span', { className: 'wallet-pending-dot' }),
                h('span', { className: 'wallet-pending-label' },
                  openDeposits.length && openDeposits.every(t => depositChecks[t.id]?.code === 'DEPOSIT_NOT_PAID') ? 'Deposit not paid' : 'Deposit pending'),
                h('span', { className: 'wallet-pending-amt' }, '+' + maskMoney(wallet.pendingDepositAmt)),
                ageLabel && h('span', {
                  style: { marginLeft: 6, fontSize: 12, color: stale ? 'var(--warn)' : 'var(--text-muted)' }
                }, '· ', ageLabel)
              );
            })()
          ),
        openDeposits.filter(t => depositChecks[t.id]).map(t => h('div', { key: t.id, className: 'wallet-hero-user', 'data-testid': 'open-deposit' },
          maskMoney(t.amount) + ' deposit: ' + (depositChecks[t.id].message || depositChecks[t.id].error) + ' ',
          depositChecks[t.id].code === 'DEPOSIT_NOT_PAID' &&
            h('button', { type: 'button', className: 'btn btn-ghost btn-sm', onClick: () => dropDeposit(t) }, 'Cancel it')))
      ),
      // Activity tiles: what came in (deposits, sale credits) and what went
      // out (purchases, withdrawals) for the chosen window. Hidden only for
      // a wallet that has never moved, where four zero tiles would crowd
      // the balance for no information.
      // null = still loading: hold its place, so the tabs and the amount field do not drop when it lands.
      buyReturn && !(missing > 0 && depositsClosedText(wallet)) && h('div', {
        className: 'acct-note' + (missing > 0 ? ' warn' : ' ok'), style: { marginTop: 16 }, role: 'status', 'data-testid': 'buy-return'
      },
        h('p', { style: { marginBottom: 10 } }, missing > 0
          ? [h('strong', { key: 'm' }, fmtUsd(missing)), ` more is needed for ${buyReturn.label}. `,
              topUp !== missing.toFixed(2) ? `The amount below is ${fmtUsd(topUp)}, ${parseFloat(topUp) > Math.max(1, parseFloat(feeSchedule?.minDeposit) || 0) ? 'so that enough is left after the card fee' : 'the smallest deposit'}.` : 'The amount is filled in below.']
          : `You now have enough for ${buyReturn.label}. Nothing has been bought yet.`),
        h('a', {
          ref: buyReturnRef, className: 'btn ' + (missing > 0 ? 'btn-ghost' : 'btn-accent'), href: buyReturn.href,
          onClick: (e) => { followInternalLink(e); if (e.defaultPrevented) onBuyReturn(); }
        }, missing > 0 ? `Back to ${buyReturn.label}` : 'Go back and finish buying')),
      me && activity === null && parseFloat(wallet?.balance || 0) > 0 && h('div', { className: 'wallet-activity is-loading', 'aria-hidden': 'true' }),
      me && activity && (() => {
        const all = activity.windows && activity.windows.all;
        const hasAny = all && ['deposits', 'sales', 'purchases', 'withdrawals', 'refunds', 'protection', 'reversals']
          .some(k => all[k] && Number(all[k].count) > 0);
        if (!hasAny) return null;
        const win = (activity.windows && activity.windows[activityWindow]) || all;
        const n = (b) => Number((b && b.count) || 0);
        const amt = (b) => parseFloat((b && b.amount) || 0) || 0;
        const plural = (c, one, many) => c === 0 ? 'none' : c + ' ' + (c === 1 ? one : many);
        const refunds = win.refunds;
        const protection = win.protection;
        const reversals = win.reversals;
        const tiles = [
          { key: 'deposits', label: 'Deposited', dir: 'in', b: win.deposits,
            sub: plural(n(win.deposits), 'deposit', 'deposits'),
            tip: 'Completed deposits into this wallet.' },
          { key: 'sales', label: 'Sales received', dir: 'in', b: win.sales,
            sub: n(win.sales) > 0 ? plural(n(win.sales), 'sale', 'sales') + ' · after fee' : 'none',
            tip: 'What your sales credited to this wallet: the sale price minus the 2% platform fee.' },
          { key: 'purchases', label: 'Bought', dir: 'out', b: win.purchases,
            sub: plural(n(win.purchases), 'purchase', 'purchases')
              + (n(protection) > 0 ? ' · ' + maskMoney(amt(protection)) + ' protection fees' : '')
              + (n(refunds) > 0 ? ' · ' + maskMoney(amt(refunds)) + ' refunded' : '')
              + (n(reversals) > 0 ? ' · ' + maskMoney(amt(reversals)) + ' refund taken back' : ''),
            tip: 'What left this wallet for items. Trade Protection fees, refunds and refunds taken back are not in this figure; they are named here when there are any.' },
          { key: 'withdrawals', label: 'Withdrawn', dir: 'out', b: win.withdrawals,
            sub: plural(n(win.withdrawals), 'withdrawal', 'withdrawals'),
            tip: 'Completed withdrawals out of this wallet.' }
        ];
        const WINDOWS = [['7d', '7D'], ['30d', '30D'], ['all', 'All']];
        return h('section', { className: 'wallet-activity', 'aria-label': 'Wallet activity summary', 'data-testid': 'wallet-activity' },
          h('div', { className: 'wallet-activity-head' },
            h('span', { className: 'wallet-activity-title' }, 'Activity'),
            h('div', { className: 'wallet-activity-windows', role: 'group', 'aria-label': 'Activity period' },
              WINDOWS.map(([id, label]) => h('button', {
                key: id, type: 'button',
                className: 'wallet-activity-window' + (activityWindow === id ? ' active' : ''),
                'aria-pressed': activityWindow === id,
                onClick: () => setActivityWindow(id)
              }, label)))
          ),
          h('div', { className: 'wallet-activity-grid' },
            tiles.map(t => h('div', {
              key: t.key,
              className: 'wallet-activity-tile ' + t.dir + (n(t.b) === 0 ? ' is-zero' : ''),
              'data-kind': t.key,
              title: t.tip
            },
              h('div', { className: 'wallet-activity-label' }, t.label),
              h('div', { className: 'wallet-activity-amt' },
                n(t.b) === 0 ? maskMoney(0) : (t.dir === 'in' ? '+' : '−') + maskMoney(amt(t.b))),
              h('div', { className: 'wallet-activity-sub' }, t.sub)
            ))
          )
        );
      })(),
      // Batch 936 — proper tablist semantics for keyboard/screen-reader users.
      h('div', { className: 'wallet-tabs', role: 'tablist', 'aria-label': 'Wallet sections' },
        (() => {
          const WALLET_TABS = ['deposit', 'withdraw', 'history'];
          const pickTab = (next) => {
            // A deposit amount must never ride over as a withdrawal (or back).
            if (next !== tab) setAmount('');
            setTab(next); setError('');
            // CSFloat-1:1: tab changes also update the URL so /wallet/withdraw
            // is shareable + back-button works between tabs.
            navigate('/wallet/' + next);
          };
          const onKey = (e) => {
            if (!['ArrowRight','ArrowLeft','Home','End'].includes(e.key)) return;
            e.preventDefault();
            const idx = WALLET_TABS.indexOf(tab);
            let n = idx;
            if (e.key === 'ArrowRight') n = (idx + 1) % WALLET_TABS.length;
            else if (e.key === 'ArrowLeft') n = (idx - 1 + WALLET_TABS.length) % WALLET_TABS.length;
            else if (e.key === 'Home') n = 0;
            else if (e.key === 'End') n = WALLET_TABS.length - 1;
            pickTab(WALLET_TABS[n]);
            e.currentTarget.parentElement?.querySelectorAll('[role="tab"]')[n]?.focus();
          };
          return WALLET_TABS.map(id => h('button', {
            key: id,
            id: 'wallet-tab-' + id,
            className: `wallet-tab ${tab === id ? 'active' : ''}`,
            role: 'tab',
            'aria-selected': tab === id,
            'aria-controls': 'wallet-panel-' + id,
            tabIndex: tab === id ? 0 : -1,
            onClick: () => pickTab(id),
            onKeyDown: onKey
          }, id.charAt(0).toUpperCase() + id.slice(1)));
        })()
      ),
      h('div', {
        className: 'wallet-panel',
        role: 'tabpanel',
        id: 'wallet-panel-' + tab,
        'aria-labelledby': 'wallet-tab-' + tab
      },
        tab === 'history' && transactions && transactions.error
          ? h(TransactionsError, { onRetry: onRefresh })
        : tab === 'history'
          ? (() => {
              // Filter by type first so the CSV export button renders the
              // "N transactions" count the user actually sees in the list.
              let filtered = txTypeFilter === 'ALL'
                ? transactions
                : transactions.filter(tx => {
                    const t = (tx.type || '').toUpperCase();
                    if (txTypeFilter === 'WITHDRAWAL') return t === 'WITHDRAW' || t === 'WITHDRAWAL';
                    if (txTypeFilter === 'ADJUST') return t.startsWith('ADJUSTMENT_');
                    if (txTypeFilter === 'PURCHASE') return isItemPurchase(tx);
                    return t === txTypeFilter;
                  });
              // Month filter (batch 638) — YYYY-MM applied to the tx's
              // createdAt in UTC, the same month the CSV export uses (a
              // local month put a Jan 31 evening sale in January on screen
              // and in February's export). Distinct-month options
              // are derived from the source `transactions` list so the
              // dropdown only surfaces months the user actually has
              // history in, oldest → newest with the current month at
              // the top.
              const monthKeyOf = (ts) => {
                if (!ts) return null;
                const d = new Date(ts);
                if (isNaN(d.getTime())) return null;
                return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
              };
              const monthLabelOf = (key) => {
                if (!key) return '';
                const [y, m] = key.split('-');
                const d = new Date(parseInt(y, 10), parseInt(m, 10) - 1, 1);
                return d.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
              };
              const availableMonths = (() => {
                const set = new Set();
                (transactions || []).forEach(tx => {
                  const k = monthKeyOf(tx.createdAt);
                  if (k) set.add(k);
                });
                return Array.from(set).sort().reverse();
              })();
              if (txMonth !== 'ALL') {
                filtered = filtered.filter(tx => monthKeyOf(tx.createdAt) === txMonth);
              }
              const q = txSearch.trim().toLowerCase();
              if (q) {
                filtered = filtered.filter(tx =>
                  ((tx.description || '') + ' ' + (customerFacingRef(tx.stripeReference) || '')).toLowerCase().includes(q));
              }
              return h('div', null,
                h('div', { className: 'wallet-tx-filter-row wallet-tx-tools' },
                  h('div', { className: 'wallet-tx-filter-row', role: 'group', 'aria-label': 'Transaction type' }, [
                    { id: 'ALL',        label: 'All' },
                    { id: 'DEPOSIT',    label: 'Deposits' },
                    { id: 'SALE',       label: 'Sales' },
                    { id: 'PURCHASE',   label: 'Purchases' },
                    { id: 'WITHDRAWAL', label: 'Withdrawals' },
                    { id: 'ADJUST',     label: 'Adjustments' }
                  ].map(opt => h('button', {
                    key: opt.id,
                    className: `wallet-tx-filter-chip ${txTypeFilter === opt.id ? 'active' : ''}`,
                    onClick: () => setTxTypeFilter(opt.id),
                    'aria-pressed': txTypeFilter === opt.id
                  }, opt.label))),
                  // Month picker (batch 638, CSFloat Visual Manual §24).
                  // Scopes the history view to a calendar month. Only
                  // renders when there's at least one transaction — an
                  // empty inbox shouldn't get a useless dropdown.
                  availableMonths.length > 0 && h('select', {
                    className: 'sort-select',
                    'aria-label': 'Filter transactions by month',
                    style: { minWidth: 150 },
                    value: txMonth,
                    onChange: e => setTxMonth(e.target.value),
                    title: 'Filter transactions to a specific calendar month'
                  },
                    h('option', { value: 'ALL' }, 'All months'),
                    availableMonths.map(k => h('option', { key: k, value: k }, monthLabelOf(k)))
                  ),
                  // Free-text search — walks description + stripeReference.
                  // Kept compact so it fits on one row with the chips.
                  h('input', {
                    className: 'sell-filter-search',
                    style: { flex: 1, minWidth: 140, maxWidth: 260 },
                    placeholder: 'Search…',
                    'aria-label': 'Search transactions',
                    value: txSearch,
                    onChange: e => setTxSearch(e.target.value)
                  }),
                  transactions.length > 0 && h('a', {
                    className: 'btn btn-ghost btn-sm',
                    // Batch 642 — when a month filter is active, download
                    // just that month. Useful for tax work where users
                    // want a single month at a time instead of the full
                    // 5000-row dump.
                    href: txMonth !== 'ALL'
                      ? `/api/wallet/transactions.csv?month=${encodeURIComponent(txMonth)}`
                      : '/api/wallet/transactions.csv',
                    title: txMonth !== 'ALL'
                      ? `Download ${monthLabelOf(txMonth)} transactions as a CSV`
                      : 'Download all transactions as a CSV file'
                  }, csvLabel())
                ),
                h('div', { className: 'wallet-tx-list' },
                  filtered.length === 0
                    ? h('div', { className: 'wallet-tx-empty' },
                        transactions.length === 0
                          ? 'No transactions yet'
                          : q
                            ? `No transactions match "${txSearch.trim()}"`
                            : txMonth !== 'ALL'
                              ? `No transactions in ${monthLabelOf(txMonth)}`
                              : 'No transactions match this filter')
                    : filtered.map(tx => {
                        const inbound = isWalletCredit(tx);
                        const typeLabel = (tx.type || 'UNKNOWN').toString();
                        const prettyType = typeLabel.charAt(0) + typeLabel.slice(1).toLowerCase().replace('_', ' ');
                        const canCancel = (tx.type === 'WITHDRAW' || tx.type === 'WITHDRAWAL') && tx.status === 'PENDING';
                        return h('div', { key: tx.id, className: 'wallet-tx' },
                          h('div', { className: `wallet-tx-icon ${inbound ? 'in' : 'out'}` }, inbound ? '↓' : '↑'),
                          h('div', { className: 'wallet-tx-main' },
                            h('div', { className: 'wallet-tx-type' },
                              protectionRowLabel(tx) || prettyType,
                              // Batch 754 — relative timestamp next to the
                              // type label. Pure UX — a user scanning the
                              // history wants "2h ago" at a glance, not a
                              // raw epoch. Full date in the title so a
                              // hover reveals the exact moment.
                              tx.createdAt && h('span', {
                                style: { marginLeft: 8, fontSize: 12, color: 'var(--text-muted)', fontWeight: 500 },
                                title: new Date(tx.createdAt).toLocaleString()
                              }, timeAgo(tx.createdAt))
                            ),
                            h('div', { className: 'wallet-tx-desc', title: tx.description || customerFacingRef(tx.stripeReference) || undefined }, tx.description || customerFacingRef(tx.stripeReference)),
                            // Copyable transaction id — lets users quote the
                            // exact row in a support ticket ("my withdrawal
                            // #1042 is stuck") without screenshots. Small +
                            // muted so it doesn't dominate the row; click to
                            // copy with a brief flash confirmation.
                            h('button', {
                              type: 'button',
                              title: 'Copy transaction reference — quote this in a support ticket to speed up review',
                              style: { marginTop: 2, padding: 0, background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 12, cursor: 'pointer', textAlign: 'left' },
                              onClick: async (e) => {
                                e.stopPropagation();
                                const ref = '#' + tx.id + (tx.stripeReference ? ' (' + customerFacingRef(tx.stripeReference) + ')' : '');
                                const btn = e.currentTarget;
                                const prev = btn.textContent;
                                const flash = () => {
                                  btn.textContent = 'copied';
                                  btn.style.color = 'var(--green)';
                                  setTimeout(() => { btn.textContent = prev; btn.style.color = 'var(--text-muted)'; }, 1200);
                                };
                                try {
                                  if (navigator.clipboard?.writeText) {
                                    await navigator.clipboard.writeText(ref);
                                    flash();
                                  } else {
                                    askCopy('Copy this reference', ref);
                                  }
                                } catch (_) { askCopy('Copy this reference', ref); }
                              }
                            }, '#' + tx.id + (tx.stripeReference ? (r => ' · ' + r.slice(0, 14) + (r.length > 14 ? '…' : ''))(customerFacingRef(tx.stripeReference)) : ''))
                          ),
                          h('div', { className: 'wallet-tx-right' },
                            // Honour privacy mode here too — the hero, pending
                            // chips, 7-day summary, and spend strip all mask
                            // via maskMoney(), so a bare fmtUsd() on the per-row
                            // amount leaked the exact dollar values the user
                            // opted to hide (screenshot / shoulder-surf).
                            h('div', { className: `wallet-tx-amt ${inbound ? 'in' : 'out'}` }, (inbound ? '+' : '−') + maskMoney(walletAmount(tx))),
                            h('div', { className: `wallet-tx-status ${tx.status}` }, tx.status),
                            // Self-cancel for PENDING withdrawals — credits
                            // the balance back and flips the row to CANCELLED.
                            // Only visible on the actual PENDING withdrawal
                            // row so completed / failed rows stay clean.
                            canCancel && h('button', {
                              className: 'btn btn-danger btn-sm',
                              style: { marginTop: 6 },
                              onClick: async (e) => {
                                // Synchronous re-entry guard — this is a money
                                // action (cancelling a PENDING withdrawal credits
                                // the wallet back), so a double-click must not fire
                                // two cancel POSTs. Capture the button + latch it
                                // via .disabled BEFORE the await (e.currentTarget is
                                // nulled after the first await), and look at the
                                // latch again once the question is answered. Mirrors
                                // the buyingRef/submittingRef latch on every other
                                // money submit.
                                const btn = e.currentTarget;
                                if (btn.disabled) return;
                                if (!await askConfirm({
                                  title: `Cancel pending withdrawal for ${fmtUsd(tx.amount)}?`, body: 'Your balance will be credited back.',
                                  amount: { label: 'Back to your balance', value: fmtUsd(tx.amount) },
                                  confirmLabel: 'Cancel withdrawal', cancelLabel: 'Keep withdrawal', danger: true
                                })) return;
                                if (btn.disabled) return;
                                btn.disabled = true;
                                const amt = parseFloat(tx.amount);
                                try {
                                  const res = await cancelPendingWithdrawal(tx.id);
                                  if (noAnswer(res)) { toast('We got no answer, so it may be cancelled already. The history below shows how it stands.', 'err'); await onRefresh(); btn.disabled = false; return; }
                                  if (res && (res.error || res.code)) { toast(res.message || res.error || 'Could not cancel withdrawal', 'err'); btn.disabled = false; return; }
                                  await onRefresh();
                                  // Batch 921 — cite the amount + id so a
                                  // user cancelling one of several pending
                                  // withdrawals sees which row just reverted.
                                  toast(`Withdrawal #${tx.id} cancelled — ${fmtUsd(amt)} restored to your wallet.`, 'ok');
                                } catch (err) {
                                  btn.disabled = false;
                                  toast('Could not cancel withdrawal', 'err');
                                }
                              }
                            }, '✕ Cancel')
                          )
                        );
                      })
                )
              );
            })()
          : tab === 'deposit' && depositsClosedText(wallet) ? h('div', { className: 'acct-note', 'data-testid': 'deposits-closed' }, depositsClosedText(wallet))
          : h('div', null,
              // Email-verification gate for withdrawals. Must mirror
              // the server guard (WalletController.withdraw checks
              // emailVerified before calling Stripe). Rendered at the
              // top of the form so a user doesn't fill in the amount
              // only to get a 400 on submit.
              // Daily withdrawal-cap chip (batch 357) — shows how much
              // of the rolling 24h cap remains so the user can size
              // the withdrawal before hitting the server-side reject.
              // Only shown to signed-in users with an email-verified
              // account (the common path); hides when the cap is
              // unconfigured or unused so the form stays clean for
              // first-time withdrawals.
              // Daily deposit-cap chip (batch 497) — mirrors the
              // withdraw chip below. Rolling 24h cap enforced
              // server-side in StripeService.createDepositSession;
              // surface it up front so the user doesn't type an
              // amount, click Continue to Stripe, and get a 400
              // back with DEPOSIT_DAILY_CAP. Hides when the cap is
              // unconfigured (dev mode) or at default usage.
              // Active-chargeback hold notice (batch 465). When Stripe
              // has flagged any deposit on this wallet as DISPUTED, the
              // server refuses /api/wallet/withdraw with WITHDRAW_DISPUTE_HOLD.
              // Surface it up front so the user understands BEFORE typing
              // an amount. Red because it's a hard stop, not a heads-up.
              me && wallet && wallet.disputeHoldCount > 0 && h('div', {
                className: 'acct-note bad', style: { display: 'flex', gap: 10, alignItems: 'flex-start' }
              },
                h('span', { style: { fontSize: 16 } }, '⛔'),
                h('div', { style: { flex: 1 } },
                  h('div', { style: { fontWeight: 650, marginBottom: 4 } }, 'Withdrawals and purchases paused'),
                  h('div', { style: { fontWeight: 500 } },
                    'You have ', h('b', null, wallet.disputeHoldCount), ' unresolved deposit ',
                    'dispute', wallet.disputeHoldCount === 1 ? '' : 's', ' on file. ',
                    'Withdrawals, purchases, offers, bids, and buy orders are all paused until the hold clears. ',
                    'Everything resumes if the dispute is closed in our favour or staff clear the hold. ',
                    h('a', {
                      href: '/support',
                      style: { color: 'var(--warn)', textDecoration: 'underline' },
                      onClick: (e) => { e.preventDefault(); onClose && onClose(); navigate('/support'); }
                    }, 'Open a support ticket')
                  )
                )
              ),
              // Cover paid out on a trade still in dispute: /withdraw refuses
              // every amount (WITHDRAW_CLAIM_HOLD) until staff decide it.
              tab === 'withdraw' && me && wallet && wallet.claimHoldCount > 0 && !(wallet.disputeHoldCount > 0) && h('div', {
                className: 'acct-note', 'data-testid': 'withdraw-claim-hold'
              },
                'Withdrawals are paused while ', wallet.claimHoldCount === 1 ? 'a protected trade is' : 'protected trades are',
                ' in dispute. They resume once support resolves it.'
              ),
              // Wallet-frozen banner (batch 509). Applies to BOTH tabs
              // because the freeze refuses deposit AND withdraw AND
              // purchase. Red hard-stop banner with the staff-supplied
              // reason + support-ticket CTA. Renders above the amount
              // input so the user sees it before they type anything.
              me && wallet && wallet.frozen && h('div', {
                className: 'acct-note bad', style: { display: 'flex', gap: 10, alignItems: 'flex-start' }
              },
                h('span', { style: { fontSize: 16 } }, '⚠'),
                h('div', { style: { flex: 1 } },
                  h('strong', { style: { display: 'block', marginBottom: 4 } }, 'Wallet frozen by staff'),
                  h('div', { style: { fontWeight: 500 } },
                    wallet.frozenReason
                      ? h('span', null, h('b', null, 'Reason: '), wallet.frozenReason, ' ')
                      : 'All deposits, withdrawals, and purchases are blocked on this wallet. ',
                    h('a', {
                      href: '/support',
                      style: { color: 'var(--warn)', textDecoration: 'underline' },
                      onClick: (e) => { e.preventDefault(); onClose && onClose(); navigate('/support'); }
                    }, 'Open a support ticket'),
                    ' to resolve.'
                  )
                )
              ),
              tab === 'withdraw' && me && !me.emailVerified && h('div', {
                className: 'acct-note warn', style: { display: 'flex', gap: 10, alignItems: 'flex-start' }
              },
                h('span', { style: { fontSize: 16, color: 'var(--warn)' } }, '⚠'),
                h('div', { style: { flex: 1 } },
                  h('strong', { style: { display: 'block', marginBottom: 4 } },
                    me.email ? 'Verify your email before withdrawing' : 'Add an email before withdrawing'),
                  h('div', { style: { opacity: 0.9 } },
                    me.email
                      ? 'We email this address every time money leaves your wallet. Open Profile → Personal Info to click the verify link.'
                      : 'Withdrawals require a verified email so we can contact you about payout status. Add one in Profile → Personal Info.'),
                  h('a', {
                    href: '/profile',
                    style: { display: 'inline-block', marginTop: 6, color: 'inherit', fontWeight: 650, textDecoration: 'underline' }
                  }, 'Open Profile →')
                )
              ),
              // ── Stepper layout (batch 609) — matches CSFloat's
              // numbered stepper: circle on the left, connector line
              // between steps, title + content to the right. Step 1 is
              // always "amount"; step 2 is "payment method" (card grid);
              // step 3 is checkout (deposit) / review + 2FA (withdraw).
              h('div', { className: 'wallet-form' },
              h('div', { className: 'wallet-stepper' },
                // ── Step 1: amount ──
                h('div', { className: `wallet-step ${amt > 0 ? 'done' : 'active'}` },
                  h('div', { className: 'wallet-step-rail' },
                    h('div', { className: 'wallet-step-num' }, '1'),
                    h('div', { className: 'wallet-step-line' })
                  ),
                  h('div', { className: 'wallet-step-body' },
                    h('div', { className: 'wallet-step-head' },
                      // Boss QA G9 — was the placeholder pair "Enter an
                      // amount of funds" / "Or select a suggested
                      // amount", which read like an unrevised brief. The
                      // single, decisive line lets the form do the
                      // explaining.
                      h('div', { className: 'wallet-step-title' }, 'Select an amount or enter a custom value'),
                      h('div', { className: 'wallet-step-subtitle' },
                        tab === 'deposit'
                          ? 'Pick a preset to top up, or type a precise amount.'
                          : 'Pick a preset to withdraw, or type a precise amount.')
                    ),
                    h('div', { className: 'wallet-amount-row' },
                      h('div', { className: 'wallet-amount-wrap' },
                        h('span', { className: 'wallet-amount-prefix' }, '$'),
                        h('input', {
                          className: 'wallet-amount-input-v2',
                          type: 'text', min: '0', max: '10000', step: '0.01',
                          // Batch 923 — inputMode hint so mobile browsers
                          // surface the decimal-key keyboard (period key
                          // instead of a comma, no QWERTY). iOS Safari
                          // respects this even when `type=number` alone
                          // would still show the full keyboard.
                          inputMode: 'decimal',
                          enterKeyHint: 'done',
                          placeholder: '0.00',
                          value: amount,
                          onChange: e => { setAmount(e.target.value); setError(''); },
                          'aria-label': tab === 'deposit' ? 'Deposit amount' : 'Withdrawal amount',
                          'aria-invalid': error ? 'true' : undefined,
                          'aria-describedby': error ? 'wallet-error-msg' : undefined
                        }),
                        // FX equivalent hint — when the user has selected a
                        // non-USD display currency, show what the typed USD
                        // amount maps to in their currency AND explicitly
                        // call out that the actual charge stays USD. Without
                        // the "(charged USD)" tail, a CAD user typing "50"
                        // and seeing "≈ CA$68.50" could reasonably believe
                        // their card will be billed CA$68.50 — but Stripe
                        // round-trips USD raw and the cardholder bank
                        // applies its own FX. Hidden when the user is on
                        // USD (no conversion to show) or when the field
                        // is empty / non-numeric.
                        amt > 0 && currencySymbol() !== '$' && h('div', {
                          className: 'wallet-amount-fx-hint',
                          style: { fontSize: 13, color: 'var(--text-muted)', marginTop: 4, fontWeight: 500 },
                          title: 'Your wallet and Stripe use US dollars. The amount in your currency is a guide: your bank sets its own rate.'
                        }, 'approx. ', fmt(amt), ' ', h('span', {
                          style: { opacity: 0.75, fontWeight: 600 }
                        }, tab === 'deposit' ? '(charged in USD)' : '(paid out in USD)'))
                      ),
                      h('div', { className: 'wallet-preset-row' },
                        presets.map(a =>
                          h('button', {
                            key: a,
                            className: `wallet-preset-btn ${String(a) === amount ? 'active' : ''}`,
                            onClick: () => { setAmount(String(a)); setError(''); }
                          }, '$' + a)
                        ),
                        // Batch 966 — "Max" button on the withdraw tab
                        // only. Users draining a wallet before closing an
                        // account, or withdrawing accumulated sale
                        // proceeds, don't want to type the balance
                        // amount into the form. Clamped at $10k to match
                        // the server-side per-request cap
                        // (WithdrawRequest.DecimalMax). Silent on the
                        // deposit tab because there's no meaningful
                        // "max" for a top-up — user picks what they want
                        // to add, not a function of balance.
                        tab === 'withdraw' && (() => {
                          // Fresh sale and card money is spendable, not yet withdrawable.
                          const bal = parseFloat(wallet.withdrawableNow ?? wallet.balance) || 0;
                          const maxable = Math.max(0, Math.min(bal, 10000));
                          if (maxable <= 0) return null;
                          const maxStr = maxable.toFixed(2);
                          return h('button', {
                            key: 'max',
                            className: `wallet-preset-btn ${maxStr === amount ? 'active' : ''}`,
                            title: `Fill with everything you can withdraw now (${fmtUsd(maxable)})`,
                            onClick: () => { setAmount(maxStr); setError(''); }
                          }, 'Max');
                        })()
                      )
                    ),
                    // Cash-out setup (Stripe Connect) — withdraw tab only.
                    // Before any amount is typed: setting up comes first.
                    // Show a "Set up cash-out" card until payouts are
                    // enabled, then a small "✓ Cash-out ready" indicator.
                    tab === 'withdraw' && connect && connect.simulated && !connect.payoutsEnabled &&
                      h('div', { className: 'cashout-setup-card', 'data-testid': 'cashout-test-mode' },
                        h('div', { className: 'cashout-setup-title' }, 'Test mode: no real payouts'),
                        h('div', { className: 'cashout-setup-desc' },
                          'There is no Stripe account to set up. A withdrawal lowers your balance and sends no real money.')
                      ),
                    tab === 'withdraw' && connect && !connect.simulated && !connect.payoutsEnabled &&
                      h('div', { className: 'cashout-setup-card' },
                        h('div', { className: 'cashout-setup-title' }, connect.sent ? 'Stripe is checking your details'
                          : connect.started ? 'Finish setting up cash-out' : 'Set up cash-out'),
                        h('div', { className: 'cashout-setup-desc' }, connect.sent
                          ? 'You can withdraw as soon as Stripe approves them. Your balance stays here until then. Open Stripe to see if it needs anything more.'
                          : connect.started ? 'You started this but Stripe still needs some details. Your balance stays here until it is done.'
                          : 'Verify your identity and link a bank account or debit card to cash out your balance. Stripe handles identity verification and payouts securely.'),
                        h('button', {
                          className: 'btn btn-primary cashout-setup-btn',
                          disabled: onboarding,
                          onClick: startCashoutSetup
                        }, onboarding ? 'Redirecting…' : connect.sent ? 'Open Stripe' : connect.started ? 'Continue setup' : 'Set up cash-out')
                      ),
                    tab === 'withdraw' && connect && connect.payoutsEnabled &&
                      h('div', { className: 'cashout-ready', title: 'Your payout account is verified — withdrawals are paid out to it.' },
                        '✓ Cash-out ready'),
                    // Honest preview: exactly what the server will do.
                    // Card charged (deposit) → wallet credited NET of
                    // Stripe's fee; wallet debited (withdraw) → payout
                    // sent NET of Stripe's payout cost. The platform's
                    // own revenue is the 2% selling fee, which lives on
                    // the sale side and is not charged here.
                    amt > 0 && h('div', { className: 'wallet-fee-breakdown' },
                      h('div', { className: 'wallet-fee-row' },
                        h('span', null, tab === 'deposit' ? 'Card charged' : 'Wallet debited'),
                        // amt is the $-prefixed USD wallet input — literal USD, not fmtUsd() (FX-converted). (wave-146)
                        h('strong', null, fmtUsd(amt))
                      ),
                      // The deduction line. Rendered ONLY when a fee is
                      // actually applied, so the dev-mode/absorbed case
                      // stays visually identical to the old behaviour
                      // instead of showing a "− $0.00" the user has to
                      // parse.
                      previewRateFee > 0 && h('div', { className: 'wallet-fee-row' },
                        h('span', null, tab === 'deposit'
                          ? 'Payment processing fee'
                          : 'Payout fee'),
                        h('strong', null, '− ' + fmtUsd(previewRateFee))
                      ),
                      // Its OWN line, not folded into the payout fee. It is
                      // a once-a-month charge with a waiver, so a seller who
                      // sees it merged into a per-payout fee draws the wrong
                      // conclusion about their next withdrawal — and the way
                      // out (withdraw the waiver amount or more, once) is
                      // only actionable if the charge is named.
                      previewAccountFee > 0 && h('div', { className: 'wallet-fee-row' },
                        h('span', null, 'Monthly payout account fee'),
                        h('strong', null, '− ' + fmtUsd(previewAccountFee))
                      ),
                      previewAccountFee > 0 && h('div', { className: 'wallet-fee-note' },
                        'Your payment provider charges this once a calendar month, on your first '
                        + 'payout. It is waived on a withdrawal of ' + fmtUsd(perAccountWaive)
                        + ' or more.'
                      ),
                      h('div', { className: 'wallet-fee-row total' },
                        h('span', null, tab === 'deposit' ? 'Wallet credit' : 'You receive'),
                        h('strong', { style: { color: 'var(--ink)' } }, fmtUsd(previewNet))
                      ),
                      // No "Estimated arrival" row: the date was today + a
                      // hard-coded 2 business days, which no code sets (Stripe
                      // pays the bank on its own schedule), and it showed in
                      // test mode where nothing is sent at all.
                      h('div', { className: 'wallet-fee-row', style: { fontSize: 12, color: 'var(--text-muted)' } },
                        h('span', null,
                          // Two different truths depending on whether a fee
                          // is applied — never one line that hedges. The
                          // pre-pass-through copy claimed "100% of your
                          // deposit reaches your wallet", which is now the
                          // opposite of what happens.
                          !feesActive
                            ? (tab === 'deposit'
                                ? 'Test mode: no card is charged and there is no fee.'
                                : 'Test mode: no real money is sent and there is no fee.')
                            : (tab === 'deposit'
                                ? `This is the payment processor’s fee, passed through at cost. ${BRAND.name} adds nothing to it. Our fee is 2% when an item sells, plus optional Trade Protection a buyer can choose.`
                                : `This is the payment processor’s payout cost, passed through at cost. ${BRAND.name} charges no withdrawal fee. Our fee is 2% when an item sells, plus optional Trade Protection a buyer can choose.`)
                        )
                      )
                    ),
                    tab === 'withdraw' && h('div', { className: 'wallet-inline-hint' },
                      h('span', { className: 'wallet-inline-hint-icon' }, 'ⓘ'),
                      h('span', null,
                        // The server's own figure: the balance less fresh sale
                        // and card money and money backing leading bids.
                        'You have ',
                        h('strong', { style: { color: 'var(--ink)' } }, fmtUsd(wallet.withdrawableNow ?? wallet.balance)),
                        ' available to withdraw.',
                        // With wallet.new-withdrawal-rules on, the figure above
                        // already leaves this money out and nothing overlaps.
                        (() => {
                          const cents = (v) => Math.round((parseFloat(v) || 0) * 100);
                          const both = cents(wallet.withdrawableNow ?? wallet.balance) + cents(wallet.bidsAmount) - cents(wallet.balance);
                          return cents(wallet.bidsAmount) > 0 && both > 0 && h('span', { 'data-testid': 'withdraw-includes-bids' },
                            ' ', h('strong', null, fmtUsd(both / 100)),
                            " of it is backing auctions you're winning. If you withdraw that part, you can lose the auction.");
                        })()
                      )
                    )
                  )
                ),
                // ── Step 2: payment method ──
                h('div', { className: `wallet-step ${amt > 0 ? 'active' : ''}` },
                  h('div', { className: 'wallet-step-rail' },
                    h('div', { className: 'wallet-step-num' }, '2'),
                    h('div', { className: 'wallet-step-line' })
                  ),
                  h('div', { className: 'wallet-step-body' },
                    h('div', { className: 'wallet-step-title' }, tab === 'withdraw' ? 'Payout method' : 'Select payment method'),
                    h('div', { className: 'wallet-method-grid' },
                      tab === 'deposit'
                        ? h('div', { className: 'wallet-method-card selected' },
                            h('div', { className: 'wallet-method-badges' },
                              h('span', { className: 'wallet-method-badge instant' }, '⚡'),
                              h('span', { className: 'wallet-method-badge ccy' }, 'USD')
                            ),
                            // No colour of its own: the icon inherits the tile's.
                            // Passing var(--accent) painted it the same blue as the
                            // selected tile behind it, so it rendered as a blank
                            // blue square.
                            h('div', { className: 'wallet-method-icon' }, h(MaterialIcon, { name: 'credit_card', size: 42, fill: true })),
                            h('div', { className: 'wallet-method-title' }, 'Credit/Debit Card'),
                            h('div', { className: 'wallet-method-sub' }, 'Visa, Mastercard, Amex, Apple Pay, Google Pay')
                          )
                        : h('div', { className: 'wallet-method-card selected' },
                            h('div', { className: 'wallet-method-badges' },
                              h('span', { className: 'wallet-method-badge standard' }, 'STANDARD'),
                              h('span', { className: 'wallet-method-badge ccy' }, 'USD')
                            ),
                            h('div', { className: 'wallet-method-icon' }, h(MaterialIcon, { name: 'account_balance', size: 42, fill: true })),
                            h('div', { className: 'wallet-method-title' }, 'Bank Account / Stripe'),
                            h('div', { className: 'wallet-method-sub' }, 'Paid out through Stripe')
                          )
                    ),
                    // Withdraw-only: the 2FA code sits under the payment-method
                    // card so the user can complete the form before reviewing.
                    // (No destination input -- see submit() for why.)
                    tab === 'withdraw' && h('div', { className: 'wallet-method-fields' },
                      h('input', {
                        className: 'wallet-amount-input',
                        type: 'text', inputMode: 'numeric', maxLength: 6,
                        // Batch 770 — autofill hint for password managers
                        // + iOS Messages so a user who gets the TOTP via
                        // SMS/authenticator can tap to fill.
                        autoComplete: 'one-time-code',
                        autoCapitalize: 'off',
                        spellCheck: false,
                        placeholder: '6-digit 2FA code (if enabled)',
                        'aria-label': '2FA code',
                        value: totpCode,
                        onChange: e => setTotpCode(e.target.value.replace(/\D/g, '')),
                        style: { letterSpacing: totpCode ? '4px' : undefined, marginTop: 8 }
                      })
                    )
                  )
                ),
                // ── Step 3: checkout / review ──
                h('div', { className: `wallet-step last ${amt > 0 ? 'active' : ''}` },
                  h('div', { className: 'wallet-step-rail' },
                    h('div', { className: 'wallet-step-num' }, '3')
                  ),
                  h('div', { className: 'wallet-step-body' },
                    h('div', { className: 'wallet-step-title' },
                      tab === 'deposit' ? 'Checkout' : 'Review'),
                    error && h('div', { className: 'wallet-error', id: 'wallet-error-msg', role: 'alert' }, error),
                    h('button', {
                      className: 'btn btn-accent wallet-submit',
                      // Unreadable text ("1,700") keeps the button live so a
                      // press says why instead of sitting greyed out.
                      disabled: busy || (!amt && !moneyInputError(amount)),
                      onClick: submit
                    }, busy ? 'Processing…' :
                       tab === 'deposit'
                         ? (wallet.stripeLive ? 'Continue to Stripe →' : amt > 0 ? `Deposit ${fmtUsd(amt)}` : 'Add test money')
                         : `Withdraw ${amt > 0 ? fmtUsd(amt) : ''}`)
                  )
                )
              ),
              h('aside', { className: 'wallet-aside', 'aria-label': 'Limits and timing' },
                tab === 'deposit' && me && wallet && wallet.dailyDepositCap > 0 && h('div', { className: 'wallet-aside-item',
                title: 'Rolling 24-hour deposit cap — guards against card-testing and stolen-card drain.'
              },
                h('div', { style: { flex: 1 } },
                  wallet.dailyDepositRemaining > 0
                    ? h('span', null,
                        h('b', null, fmtUsd(wallet.dailyDepositRemaining)),
                        ' of ', h('b', null, fmtUsd(wallet.dailyDepositCap)),
                        ' daily deposit cap remaining',
                        wallet.dailyDepositUsed > 0
                          ? h('span', { style: { opacity: 0.7 } }, ' · ', fmtUsd(wallet.dailyDepositUsed), ' already deposited in the last 24h')
                          : null)
                    : (() => {
                        // Batch 753 — real countdown based on the earliest
                        // window row. Falls back to the blanket "try in 24h"
                        // when the server didn't ship oldestAt (old client
                        // talking to a server without the field).
                        const oldest = wallet.dailyDepositOldestAt;
                        let tail = ' Try again in 24h or contact support for a cap raise.';
                        if (oldest) {
                          const msLeft = (oldest + 24 * 3600_000) - Date.now();
                          if (msLeft > 0) {
                            const h_ = Math.floor(msLeft / 3600_000);
                            const m_ = Math.max(1, Math.round((msLeft % 3600_000) / 60_000));
                            tail = ` Cap starts rolling off in ${h_}h${m_}m.`;
                          }
                        }
                        // Batch 803 — direct "Request a cap raise" link
                        // that opens /support with a pre-filled query so
                        // the ticket form lands on the right category
                        // with a ready-to-submit draft. Faster than
                        // hunting for support + typing context the
                        // banner already displays.
                        return h('span', null,
                          h('b', null, 'Daily deposit cap reached'),
                          ' — ', fmtUsd(wallet.dailyDepositUsed), ' deposited in the last 24h.',
                          tail, ' ',
                          h('a', {
                            href: '/support?topic=cap-raise&kind=deposit&used=' +
                              encodeURIComponent(wallet.dailyDepositUsed) +
                              '&cap=' + encodeURIComponent(wallet.dailyDepositCap),
                            style: { color: 'var(--warn)', textDecoration: 'underline', fontWeight: 650 },
                            onClick: (e) => {
                              e.preventDefault();
                              onClose && onClose();
                              navigate('/support?topic=cap-raise&kind=deposit');
                            }
                          }, 'Request a raise →'));
                      })())
              ),
                me && wallet && promised(wallet) > 0 && h('div', {
                className: 'wallet-aside-item', 'data-testid': 'wallet-on-bids'
              },
                h('strong', null, fmtUsd(promised(wallet))),
                ' is backing auctions you\'re winning. It frees up if you\'re outbid.'
              ),
                tab === 'withdraw' && me && wallet && parseFloat(wallet.heldAmount) > 0 && h('div', {
                className: 'wallet-aside-item', 'data-testid': 'withdraw-held'
              },
                h('strong', null, fmtUsd(wallet.heldAmount)), ' is waiting: ',
                (wallet.saleHoldDays > 0
                  ? 'sale money for ' + wallet.saleHoldDays + ' days, because Steam can still reverse a trade, and card deposits for ' + wallet.cardHoldDays
                  : 'card deposits can be withdrawn after ' + wallet.cardHoldDays + ' days') + '. ',
                // Money can wait out its days and back a bid at once. What is
                // on a bid can't be spent, so don't offer it.
                (() => {
                  const c = (v) => Math.round((parseFloat(v) || 0) * 100);
                  const both = c(wallet.heldAmount) + c(wallet.bidsAmount) - c(wallet.balance);
                  if (both <= 0) return 'You can spend it on the market meanwhile.';
                  return both >= c(wallet.heldAmount)
                    ? 'The same money is backing your bids, so you can’t spend it while you’re winning.'
                    : `${fmtUsd(both / 100)} of it is the same money that is backing your bids. You can spend the rest on the market meanwhile.`;
                })(),
                wallet.heldNextFreeAt
                  ? [' The next part frees up on ', h('strong', { key: 'd' }, freeAtText(wallet.heldNextFreeAt)), '.']
                  : null
              ),
                tab === 'withdraw' && me && wallet && wallet.dailyWithdrawCap && h('div', { className: 'wallet-aside-item',
                title: 'Rolling 24-hour cap — prevents draining the full wallet on a compromised account.'
              },
                h('div', { style: { flex: 1 } },
                  wallet.dailyWithdrawRemaining > 0
                    ? h('span', null,
                        h('b', null, fmtUsd(wallet.dailyWithdrawRemaining)),
                        ' of ', h('b', null, fmtUsd(wallet.dailyWithdrawCap)),
                        ' daily cap remaining',
                        wallet.dailyWithdrawUsed > 0
                          ? h('span', { style: { opacity: 0.7 } }, ' · ', fmtUsd(wallet.dailyWithdrawUsed), ' already requested in the last 24h')
                          : null)
                    : (() => {
                        // Batch 753 — same real-countdown treatment as the
                        // deposit side. The withdraw cap matters more for
                        // payout UX: a seller who thinks their next withdraw
                        // is blocked for a full day will just wait that long.
                        const oldest = wallet.dailyWithdrawOldestAt;
                        let tail = ' Try again in 24h or contact support for a manual payout.';
                        if (oldest) {
                          const msLeft = (oldest + 24 * 3600_000) - Date.now();
                          if (msLeft > 0) {
                            const h_ = Math.floor(msLeft / 3600_000);
                            const m_ = Math.max(1, Math.round((msLeft % 3600_000) / 60_000));
                            tail = ` Cap starts rolling off in ${h_}h${m_}m.`;
                          }
                        }
                        // Batch 803 — same "Request a raise" deep-link as
                        // the deposit banner. For withdrawals the link
                        // carries kind=withdraw so staff sees the right
                        // cap in the ticket context.
                        return h('span', null,
                          h('b', null, 'Daily withdrawal cap reached'),
                          ' — ', fmtUsd(wallet.dailyWithdrawUsed), ' requested in the last 24h.',
                          tail, ' ',
                          h('a', {
                            href: '/support?topic=cap-raise&kind=withdraw&used=' +
                              encodeURIComponent(wallet.dailyWithdrawUsed) +
                              '&cap=' + encodeURIComponent(wallet.dailyWithdrawCap),
                            style: { color: 'var(--warn)', textDecoration: 'underline', fontWeight: 650 },
                            onClick: (e) => {
                              e.preventDefault();
                              onClose && onClose();
                              navigate('/support?topic=cap-raise&kind=withdraw');
                            }
                          }, 'Request a raise →'));
                      })())
              ),
                tab === 'withdraw' && h('div', { className: 'wallet-aside-item' },
                h('strong', null, 'Timing: '),
                // Was "admin review usually clears within 24h … cancel a PENDING
                // request". /withdraw never creates a PENDING row: it completes
                // on the spot (a Stripe Transfer when live, nothing when
                // simulated), so that copy promised a review and a cancel
                // window that do not exist.
                connect && connect.simulated
                  ? 'test mode — the withdrawal completes immediately and no real money is sent.'
                  : 'sent to your Stripe cash-out account as soon as you confirm. Stripe then pays it to your bank on its own payout schedule.'
              ),
                tab === 'deposit' && h('div', { className: 'wallet-note' },
                wallet.stripeLive
                  ? 'You will be redirected to Stripe Checkout.'
                  : 'Test mode: no card is charged. The money is added to your wallet at once.'
              ),
                tab === 'deposit' && h('div', { className: 'wallet-stripe-row' },
                h('a', {
                  className: 'stripe-badge',
                  href: 'https://stripe.com',
                  target: '_blank',
                  rel: 'noopener noreferrer',
                  title: 'Payments processed by Stripe'
                },
                  h('span', { className: 'stripe-badge-label' }, 'Powered by'),
                  h('span', { className: 'stripe-badge-mark' }, 'stripe')
                ),
                h('div', { className: 'wallet-stripe-info' },
                  h('div', { className: 'wallet-stripe-title' }, 'Secure card payments'),
                  h('div', { className: 'wallet-stripe-sub' }, 'Visa · Mastercard · Amex · Apple Pay · Google Pay')
                )
              )
              ))
            )
      )
      )
    )
  );
}

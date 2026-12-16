// Standalone Help Center — FAQ accordion, getting started guide, keyboard
// shortcut reference, and a Contact Support CTA. Lives on its own route
// `/help`, but also accepts being opened from any button via the same shell.
import { h, useState, useEffect, useRef, highlightMatch, useTestMode, testModeCopy } from './utils.js';
import { InfoModal } from './info-modal.js';
import { MaterialIcon } from './primitives.js';
import { navigate, paths } from './router.js';

const FAQ = [
  {
    s: 'start',
    q: 'What is SkinBox?',
    a: "SkinBox is a peer-to-peer marketplace for s&box cosmetic items. Sellers set their own price, and every listing is backed by a real Steam account. The platform is cheaper than going through the Steam store — a flat 2% on each sale vs Steam's 12%. Moving money in and out is separate and is not free: card deposits and bank payouts carry the payment processor's own charge, passed through at cost with no markup, and the wallet screen shows you the exact figure before you confirm. Test mode: no real money moves yet."
  },
  {
    s: 'start',
    q: 'How do I sign in?',
    a: "Click the ‘Sign in through Steam’ button in the top-right of any page. You'll be redirected to steamcommunity.com to approve the login. Your password never touches our servers — we only see your public Steam profile and, when you sell, your public inventory."
  },
  {
    s: 'trade',
    q: 'How do I list an item I own on Steam?',
    a: "Open Sell Items from the user menu. The Steam Inventory tab fetches your real Steam inventory for s&box (appid 590830) — click any item, pick Buy Now or Auction, set a price (or starting bid + duration for auctions), and hit List for Sale. The listing goes live once it's ready (straight away, or after our escrow bot has received and held the item when escrow is on), and a 2% platform fee is deducted when it sells."
  },
  {
    s: 'trade',
    q: 'How do I run an auction (as a seller)?',
    a: "In the Sell Items flow, toggle Listing type to Auction instead of Buy Now. Pick a duration (6h / 12h / 1d / 2d / 3d / 7d), set a starting bid, and hit List for Sale. Bidders push the price up from there until the timer runs out; the top bidder's wallet is charged automatically. Anti-snipe: a bid placed in the final 30 seconds moves the close to 30 seconds after that bid, up to 20 times per auction. You can cancel or re-price an auction until the first bid lands; after that it's locked and settles when the timer runs out. When the auction ends with no bids, the item returns to your inventory automatically."
  },
  {
    s: 'money',
    q: 'How does depositing money work?',
    a: "Open Wallet → Deposit, enter any amount between $1 and $10,000, and you'll be handed off to Stripe Checkout. Once the payment clears, the webhook credits your balance automatically. There's a rolling $5,000 cap on how much you can deposit in any 24-hour window — the Deposit form shows how much you have left for the day before you submit. Test mode: no real money moves yet."
  },
  {
    s: 'money',
    q: 'How do withdrawals work?',
    a: "Wallet → Withdraw. You'll need a verified email address first (verify it from Profile → Personal). The first time, Set up cash-out links your bank account or debit card through Stripe (this is also the identity check). Then enter an amount; if you have 2FA enabled you'll also enter a fresh 6-digit code. Your balance is debited and the payout is sent to your Stripe cash-out account straight away; Stripe then pays it on to your bank on its own payout schedule. A rolling $5,000 cap applies per 24-hour window, and withdrawals are paused while any deposit on your account is under a chargeback dispute. Test mode: no real money moves yet."
  },
  {
    s: 'trade',
    q: 'What are Buy Orders?',
    a: "A standing offer to auto-purchase a specific item as soon as a listing drops to your max price. Open any item, hit Place Buy Order, pick a max, and walk away. When a matching listing appears, we buy it for you automatically: your wallet is charged and the item is delivered like any other purchase. It works on items nobody is selling yet, too: the order waits and fills the first Buy Now listing at or under your max. Cancel from your Profile → Buy Orders tab."
  },
  {
    s: 'trade',
    q: 'What are Offers?',
    a: "A soft bargain on an existing listing. Go to an item's detail view, hit Make Offer, and enter an amount below the asking price. The seller sees it in their Offers tab and can Accept, Reject, or counter. Accepting auto-transfers funds + item through the same flow as a direct purchase."
  },
  {
    s: 'trade',
    q: 'How do Auto-accept offers work (sellers)?',
    a: "When you list an item for Buy Now, there's an optional Auto-accept % field (1–50%). Setting it to 10%, for example, means any offer at or above 90% of your asking price auto-accepts — funds transfer and the trade opens without you having to click Accept. Offers below your threshold still queue for manual review. Great for high-volume sellers who don't want to babysit the Offers tab. The same control appears on the MyStall edit form and the bulk-list action bar, so you can flip it on existing listings or apply it uniformly across a batch. Set it to blank (or 0) to go back to manual review for every offer."
  },
  {
    s: 'trade',
    q: 'How do auctions work?',
    a: "Auction listings show a countdown timer and a Bid input. Enter your bid — the first bid must meet the starting price, and each bid after that must beat the current top bid by one increment (the increment scales with price, from $0.05 on cheap items up to $100 from $5,000). You can also set an auto-bid cap, and the proxy-bidder will raise your bid by the minimum increment until it hits your cap. When the timer runs out, the winner's wallet is charged and a trade opens; the seller is paid (minus 2%) once delivery is confirmed."
  },
  {
    s: 'money',
    q: 'Is my money safe?',
    a: "Deposits and refunds go through Stripe, the same processor used by millions of websites. When you buy an item the payment is held in escrow — not paid to the seller — until you confirm receipt or the 8-day auto-release window passes, so a seller can't take your money and ghost you. Withdrawals need a verified email (plus a 2FA code if you've enabled it) and are sent to your Stripe cash-out account as soon as you confirm. Session cookies are HttpOnly and SameSite=Lax in production, and every wallet write is logged with a correlation id for audit. Test mode: no real money moves yet."
  },
  {
    s: 'money',
    q: 'Why is SkinBox cheaper than Steam?',
    a: "Steam charges 12% on Workshop sales. SkinBox charges a flat 2% to the seller at sale time — that is the only fee every sale pays. The one other fee SkinBox keeps is optional: a buyer can add Trade Protection to a trade with a seller for 2% of the price ($0.25 minimum). Moving money is a separate cost and is not free: card deposits and bank payouts carry Stripe's own charge, which is passed through at cost with no markup added. The wallet screen shows the exact deduction and the exact amount you will receive before you confirm anything. The green '−X%' chip on each card shows how much you save versus the Steam store price. Test mode: no real money moves yet."
  },
  {
    s: 'problems',
    q: 'My purchase is stuck, what do I do?',
    a: "First, three checks that clear most stuck trades: your Steam inventory is set to public; the Steam trade URL in your Profile is current; and you can trade on Steam (Steam Guard mobile authenticator on, no trade ban). Still stuck? Open a ticket from Profile → Support → + New Ticket and include the transaction id from your Trades tab. Clara, the automated first-responder, replies instantly with the most likely fix, and staff follow up as soon as they can."
  },
  {
    s: 'problems',
    q: 'How do I report a suspicious listing or user?',
    a: "On any item detail page, the Report button next to each active listing opens a short report form (reason + optional note). To report a user directly — e.g. chat harassment or a scam attempt before the trade opens — open the seller's stall page and hit Report. A listing report goes to the staff review queue and a user report opens a support ticket; the reporter is notified when staff acts."
  },
  {
    s: 'start',
    q: 'Is there a system status page?',
    a: "Yes — /status.html probes the core services (marketplace, catalogue, auctions, API) every 30 seconds and shows green/amber/red for each. There's a direct link under Resources in the site footer."
  },
  {
    s: 'start',
    q: 'Is there a Chrome / Edge extension to value my Steam inventory?',
    a: "Yes — the SkinBox Inventory Valuer extension adds a per-tile price badge on your Steam inventory page and a floating panel with Steam Market vs SkinBox totals. Install it from the Chrome Web Store (link on the site footer when it ships). No account is required — the extension uses Steam's public priceoverview endpoint + the SkinBox public listings API."
  },
  {
    s: 'problems',
    q: 'Can I cancel a pending withdrawal?',
    a: "Withdrawals are sent as soon as you confirm, so there is normally nothing to cancel. If an older withdrawal still shows as PENDING in Wallet → Transactions, its 'Cancel' button credits the full amount back at once."
  },
  {
    s: 'trade',
    q: 'How do buy orders work?',
    a: "Pick an item, a max price below its current Buy Now price, and a quantity up to 100. When a Buy Now listing for that item appears at or under your max, SkinBox buys it at the listing's price. No money is held while the order waits: your wallet is charged only when a listing matches, and an order you can't afford at that moment is skipped. Buy orders never buy auctions. An order with no fills or edits for 30 days expires; editing it restarts the clock."
  },
  {
    s: 'problems',
    q: 'Why did my buy order auto-expire?',
    a: "Standing buy orders auto-expire after 30 days of inactivity. This prevents a long-forgotten order from surprise-firing months after you stopped wanting the item. If you're still interested, re-create it from Profile → Buy Orders. No money is held while an order waits: your wallet is charged only when a listing matches, and an order you can't afford at that moment is skipped."
  },
  {
    s: 'trade',
    q: 'How do I earn the ✓ Verified seller badge?',
    a: "Complete 10+ sales AND maintain a rating of 4★ or higher (or have no reviews yet). Your progress bar is visible on My Stall — it shows exactly how many more sales or what rating improvement you need. Verified sellers get a badge on every listing they own, which lifts buyer conversion and trust."
  },
  {
    s: 'problems',
    q: 'I lost access to my 2FA device — what do I do?',
    a: "Open a support ticket (Profile → Support → + New Ticket) with category Account and include your Steam ID. Staff will verify ownership via Steam OpenID handshake + ban-appeal questions and reset your 2FA. Once reset, every active session on your account is revoked for security, and you'll need to re-enrol a new device from Profile → Personal Info on your next sign-in."
  },
  {
    s: 'start',
    q: 'How do I delete my account?',
    a: "Profile → Personal → Delete account. Staff review deletion requests within 1-2 business days; while the request is pending you can cancel it via the same page. Once finalized: display name, avatar, email, trade URL and 2FA are wiped; listings and trade history stay on the ledger for audit. Funds in your wallet must be withdrawn first, and open trades and pending withdrawals must be resolved before staff can finalize it; staff will contact you if anything is outstanding."
  },
  {
    s: 'problems',
    q: 'What if the item I bought never arrives — or arrives wrong?',
    a: "If the seller hasn't sent it within 3 days, the purchase cancels itself and your money comes back in full. There's nothing to press. Until then your money sits in escrow, not the seller's wallet, and it stays there until you confirm receipt. If the offer was sent but the item is wrong or missing, you have 8 days from when the seller marks it sent to confirm receipt or file a dispute: go to Profile → Trades, find the row, and click 'Dispute'. Include the Steam offer URL (or lack thereof) and any screenshots. Staff review the dispute and will either release escrow, cancel with refund, or escalate. After the 8-day window the trade auto-releases to the seller, but you can still open a support ticket for up to 30 days for staff manual review."
  },
  {
    s: 'problems',
    q: 'How do I avoid scams?',
    a: "SkinBox signs you in only through Steam's own page at steamcommunity.com, and it never asks for your Steam password, your Steam Guard code or a Steam Web API key. Check the address bar before you sign in. Accept a SkinBox trade offer only if its message ends with the offer code shown on your trade and it comes from our bot's Steam profile, linked next to that code. The code alone doesn't prove an offer is ours. If you didn't decline an offer yourself, revoke any Steam Web API key you didn't create at steamcommunity.com/dev/apikey and change your Steam password. If anyone contacts you claiming to be SkinBox staff, report it with a ticket from Profile → Support. (The SkinBox API keys under Profile → Developers are a different thing: they are keys you mint for your own scripts, not something anyone should ask you for.)"
  },
  {
    s: 'problems',
    q: 'What happens if I get banned? Can I appeal?',
    a: "Banned accounts can no longer list, bid, buy, offer, trade, or withdraw. Your Steam session is revoked immediately and future sign-ins land on a read-only state. To appeal, email appeals@skinbox.market from the Steam-verified address on your account with your Steam ID and a description of the incident — or simply reply to the suspension email. Appeals are reviewed by a senior admin (not the reviewer who banned you) within 1-2 business days. If the ban is lifted, your listings are NOT auto-restored — you'll need to re-list anything you want back on the market."
  },
  {
    s: 'trade',
    q: 'Can I see who bought my item?',
    a: "Yes — Profile → Trades. Each trade row shows the buyer's display name with a link to their stall; hover the Verified step to see when the trade was verified. The buyer can leave a review on any VERIFIED trade, and it shows on your stall. For privacy, wallet balances and real-name data are never exposed; buyer identity is limited to their public Steam profile."
  },
  {
    s: 'problems',
    q: 'I think I found a security bug — how do I report it?',
    a: "Email security@skinbox.market with the subject '[disclosure] short title' and a reproduction you're comfortable sharing. We acknowledge within 72h and send a first status update within 7 days. Good-faith researchers get a safe-harbor commitment — see /legal/responsible-disclosure.html for the full policy, scope, and Hall of Fame. The machine-readable manifest lives at /.well-known/security.txt."
  },
  {
    s: 'start',
    q: 'How do I use the API from a bot or browser extension?',
    a: "Mint an API key at Profile → Developers → + New Key. Pick RW (full access — can buy / sell / move funds) or RO (read-only — fetches listings + wallet balance but can't mutate anything). Send the raw token as Authorization: Bearer sbx_live_… on every request. The server accepts this in place of session cookies on the market and wallet /api/* routes, so no CSRF token is needed. Account settings (email, trade URL, 2FA, payout account), minting more keys and staff tools only work signed in on the website. Active-key cap is 20 per user — revoke stale ones first if you hit the wall. Every mint sends a security-alert email to the verified email on file; if you see one you didn't trigger, click 'Revoke all active keys' in Profile → Developers and open a ticket. Every route a key can use, the RO / RW scopes and the error codes are listed in the API reference at /api-reference.html."
  },
  {
    s: 'start',
    q: 'How do I audit my own account activity?',
    a: "Two collapsed panels on Profile → Personal Info show your activity trail: Recent sign-ins (last 20 Steam logins with IP + browser) and Security activity (last 50 events where your account was the subject — 2FA resets, API key mints, withdrawals, disputes, admin force-actions). Staff actions are marked with a blue STAFF chip so you can tell admin-initiated events apart from your own. If you see something you didn't trigger, use 'Sign out everywhere' on this tab and click 'Revoke all active keys' in Profile → Developers, then open a support ticket."
  }
];

// Zero-width and filler characters out, ends trimmed: what a search really holds.
const cleanSearch = (v) => v.replace(/[\p{Cf}\u115F\u1160\u3164\uFFA0\u2800]/gu, '').trim();
// Curly quotes as straight ones: a phone keyboard types "can’t", which
// matched nothing in answers written with "can't" (and the reverse).
const foldQuotes = (v) => v.replace(/[\u2018\u2019\u201B\u2032\u02BC]/g, "'").replace(/[\u201C\u201D\u201F\u2033]/g, '"');

// Marks a search in `text` (or in its [from, to) piece), found on the folded
// text and cut from the text as written. highlightMatch compares the text as
// written: an answer with curly quotes ("the ‘Sign in through Steam’ button")
// was listed for a search of ‘sign in but nothing in it was marked, and a match
// running into a link in an answer ("/status.html probes") was split across the
// pieces and marked in neither.
const MARK_STYLE = { background: 'rgba(30,165,255,0.35)', color: 'inherit', padding: '0 1px', borderRadius: 2 };
const matchRanges = (text, q) => {
  const low = foldQuotes(text).toLowerCase();
  // A letter whose lower case is longer would shift every position after it.
  if (!q || low.length !== text.length) return null;
  const out = [];
  for (let at = low.indexOf(q); at !== -1; at = low.indexOf(q, at + q.length)) out.push([at, at + q.length]);
  return out;
};
const highlightIn = (text, q, from = 0, to = text.length, ranges = matchRanges(text, q)) => {
  const piece = text.slice(from, to);
  if (!q) return piece;
  if (!ranges) return highlightMatch(piece, q);
  const parts = [];
  let cur = from;
  for (const [s, e] of ranges) {
    const a = Math.max(s, from), b = Math.min(e, to);
    if (a >= b) continue;
    if (a > cur) parts.push(text.slice(cur, a));
    parts.push(h('mark', { key: 'm-' + a, style: MARK_STYLE }, text.slice(a, b)));
    cur = b;
  }
  if (cur < to) parts.push(text.slice(cur, to));
  return parts.length === 1 ? parts[0] : parts;
};

// The FAQ in four groups, problems together (White.market and Waxpeer
// both group theirs the same way). Order here is display order; each
// question's `s` names its group, and no question moves between groups
// on a search, so a filtered list keeps its headings.
const FAQ_SECTIONS = [
  { key: 'start',    title: 'Getting started' },
  { key: 'trade',    title: 'Buying and selling' },
  { key: 'money',    title: 'Money' },
  { key: 'problems', title: 'When something goes wrong' }
];
// A search for a group's name (its whole words, as on its heading) lists
// the group: "When something goes wrong" read "No FAQs match".
const sectionNamed = (key, q) => {
  const sec = FAQ_SECTIONS.find(x => x.key === key);
  return !!sec && (' ' + sec.title.toLowerCase() + ' ').includes(' ' + q + ' ');
};

const SHORTCUTS = [
  { keys: '/',           desc: 'Focus the search box on the page (the marketplace search on Market)' },
  { keys: '⌘/Ctrl + K',  desc: 'Jump to the Market search from any page (works even while typing in another input)' },
  { keys: '?',           desc: 'Toggle the keyboard shortcut cheat-sheet overlay' },
  { keys: 'Esc',    desc: 'Close the current item detail or dialog' },
  { keys: 'g m',    desc: 'Go to Market' },
  { keys: 'g d',    desc: 'Go to Item Database' },
  { keys: 'g p',    desc: 'Go to Profile' },
  { keys: 'g w',    desc: 'Go to Wallet' },
  { keys: 'g c',    desc: 'Go to Cart' },
  { keys: 'g l',    desc: 'Go to Loadout Lab' },
  { keys: 'g s',    desc: 'Go to Sell Items' },
  { keys: 'g f',    desc: 'Go to Watchlist' },
  { keys: 'g n',    desc: 'Go to Notifications' },
  { keys: 'g o',    desc: 'Go to Offers' },
  { keys: 'g b',    desc: 'Go to Buy Orders' },
  { keys: 'g h',    desc: 'Go to Help Center' },
  { keys: 'g t',    desc: 'Go to Settings' },
  { keys: 'v',      desc: 'Toggle marketplace grid ↔ table view (on /market)' },
  { keys: 'Ctrl+click balance', desc: 'Toggle privacy mode — masks every dollar amount across the UI' },
];

const STEPS = [
  { icon: 'login',        title: 'Sign in with Steam',  body: 'No password — OpenID handshake via steamcommunity.com.' },
  { icon: 'account_balance_wallet', title: 'Top up your wallet', body: 'Pay by card through Stripe Checkout. The balance is credited as soon as Stripe confirms the payment. Test mode: no real money moves yet.' },
  { icon: 'search',       title: 'Browse the marketplace', body: 'Filter by category, rarity, price. Press / to jump straight into search.' },
  { icon: 'shopping_cart', title: 'Buy Now or Place a Buy Order', body: 'Buy a listing instantly, or set a standing max price and walk away.' },
  { icon: 'checkroom',    title: 'Receive the item', body: 'From another player: they send you a Steam trade offer. Accept it on Steam, then press Confirm on the trade to release payment. From SkinBox itself: it lands in your Platform Inventory at once.' },
  { icon: 'verified',     title: 'Trade safely', body: 'Every change you make on the website carries an anti-forgery token, trading and wallet actions are rate-limited, and purchases, trades and wallet changes are logged. Support is one click away.' },
];

// A seller's first listing, step by step. Kept to what the code does: the
// deposit offer asks for the one item and gives nothing back, the listing
// goes live when the bot receives it (later if Steam holds the item), and
// the seller is paid into the SkinBox wallet once delivery is confirmed.
const SELL_STEPS = [
  { icon: 'login',        title: 'Sign in with Steam', body: 'Use the Sign in through Steam button. Steam handles the login; your password never reaches SkinBox.' },
  { icon: 'swap_horiz',   title: 'Add your Steam trade URL', body: "Paste it into Profile → Personal Info. Our bot sends its trade offers to this link, so your listing can't go live without it." },
  { icon: 'mail',         title: 'Verify your email', body: 'Add and verify an email address in Profile → Personal Info. You need it to withdraw what you earn.' },
  { icon: 'inventory_2',  title: 'Pick an item in Sell', body: 'Open Sell Items from the user menu. The Steam Inventory tab lists your s&box items; your Steam inventory must be public.' },
  { icon: 'sell',         title: 'Set your price', body: 'Choose Buy Now or Auction, set the price, and press List for Sale. The 2% fee is taken only when it sells.' },
  { icon: 'verified',     title: 'Send the item to our bot', body: "Our bot sends you a Steam trade offer that asks for that one item and gives nothing back. Accept it only if its message ends with the offer code shown in My Stall and it comes from our bot's Steam profile linked there. Your listing goes live when the item arrives; if Steam holds the item, it goes live when Steam lets it move." },
  { icon: 'payments',     title: 'Wait for a sale', body: 'When it sells, our bot sends the item to the buyer. Your price minus the 2% fee goes to your SkinBox wallet once delivery is confirmed.' },
];

export function HelpModal({ onClose }) {
  // Batch 708 — read `?q=` from the URL so deep links like
  // `/help?q=API` open with the search pre-filled. Lets other parts
  // of the app link to specific FAQ entries without embedding the
  // full answer inline. First-match auto-expands below.
  // Read once: typing writes ?q= back (changeSearch), and a per-render read
  // would re-run the open-time auto-expand on the first keystroke.
  const [initialQ] = useState(() => {
    try {
      const u = new URLSearchParams(window.location.search);
      return (u.get('q') || '').slice(0, 60);
    } catch { return ''; }
  });
  // The open answer is kept in this history entry's state, so Back from a
  // link in it (Contact Support, /status.html) reopens that answer, not the first.
  const [restoredIdx] = useState(() => {
    try { const v = window.history.state && window.history.state.helpOpenIdx; return Number.isInteger(v) ? v : null; }
    catch { return null; }
  });
  const [openIdx, setOpenIdxState] = useState(restoredIdx == null ? 0 : restoredIdx);
  const openIdxRef = useRef(openIdx);
  openIdxRef.current = openIdx;
  const setOpenIdx = (v) => {
    setOpenIdxState(v);
    try { window.history.replaceState({ ...(window.history.state || {}), helpOpenIdx: v }, '', window.location.href); } catch (_) {}
  };
  const [search, setSearch]   = useState(initialQ);
  // The search whose best answer opens once: the load's ?q=, then each ?q=
  // a link or Back/Forward brings while the page stays mounted. Only
  // spaces or invisible characters are no search: they scrolled the page
  // down to the first answer and put focus there.
  const [expandQ, setExpandQ] = useState(() => cleanSearch(initialQ));
  // An answer opened for the user (a /help?q= link, or Back to an open
  // answer) takes keyboard focus as a preview row's does: it was scrolled
  // to, but Tab still started from the top of the page. Not when focus is
  // already somewhere the user put it.
  const focusQuestion = (idx) => {
    const el = document.getElementById('help-faq-q-' + idx);
    const a = document.activeElement;
    if (!el || (a && a !== document.body && a !== document.documentElement)) return;
    try { el.focus({ preventScroll: true }); } catch (_) {}
  };
  // Back from a support link at the foot of the page (Contact Support, or the
  // no-match Open a ticket) with no answer opened by the user: put focus back
  // on that link. The page came back scrolled to the top with focus on <body>,
  // a whole Help Center away from where the user had left.
  const contactRef = useRef(null);
  const ticketRef = useRef(null);
  const [returnTo] = useState(() => {
    try { const v = window.history.state && window.history.state.helpReturn; return v === 'contact' || v === 'ticket' ? v : null; }
    catch { return null; }
  });
  // A restored answer wins over the ?q= auto-open; bring it back into view.
  // So does Back from a support link: it opened the search's best answer the
  // user had never opened and scrolled to it, away from the focused link.
  const [_autoExpanded, setAutoExpanded] = useState(restoredIdx != null || returnTo != null);
  const markReturn = (e, v) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    try { window.history.replaceState({ ...(window.history.state || {}), helpReturn: v }, '', window.location.href); } catch (_) {}
  };
  useEffect(() => {
    if (restoredIdx != null && restoredIdx >= 0) return;
    if (!returnTo) return;
    // Once: a later return to this entry by another way starts at the top.
    try { const { helpReturn, ...rest } = window.history.state || {}; window.history.replaceState(rest, '', window.location.href); } catch (_) {}
    requestAnimationFrame(() => {
      const el = (returnTo === 'contact' ? contactRef : ticketRef).current;
      const a = document.activeElement;
      if (!el || (a && a !== document.body && a !== document.documentElement)) return;
      if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
      try { el.focus({ preventScroll: true }); } catch (_) {}
    });
  }, []);
  useEffect(() => {
    if (restoredIdx == null || restoredIdx < 0) return;
    requestAnimationFrame(() => {
      const el = document.getElementById('help-faq-q-' + restoredIdx);
      if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
      focusQuestion(restoredIdx);
    });
  }, []);
  // Mirror the box into ?q= (read above) so a reload keeps the search.
  const changeSearch = (v) => {
    setSearch(v);
    try {
      const qs = new URLSearchParams(window.location.search);
      if (v.trim()) qs.set('q', v.slice(0, 60)); else qs.delete('q');
      const next = qs.toString();
      window.history.replaceState(window.history.state, '', window.location.pathname + (next ? '?' + next : ''));
    } catch (_) {}
  };
  // A link to this page (the nav Help, an in-app /help?q=) pushes a new URL
  // while the page stays mounted: follow its ?q= instead of the old search.
  useEffect(() => {
    const onPop = () => {
      let next = '';
      try { next = (new URLSearchParams(window.location.search).get('q') || '').slice(0, 60); } catch (_) {}
      setSearch(cur => (cur.trim() === next.trim() ? cur : next));
      setExpandQ(cleanSearch(next));
      // Back / Forward to an entry where an answer was open reopens that
      // answer, as a reload does; it used to re-open the search's best match.
      let kept = null;
      try { const v = window.history.state && window.history.state.helpOpenIdx; if (Number.isInteger(v)) kept = v; } catch (_) {}
      if (kept != null) {
        setOpenIdxState(kept);
        setAutoExpanded(true);
        if (kept >= 0) requestAnimationFrame(() => { document.getElementById('help-faq-q-' + kept)?.scrollIntoView?.({ block: 'center' }); focusQuestion(kept); });
        return;
      }
      // No search to open an answer for: the answer still open is this
      // entry's too, so Back from a link in it reopens it, not the first.
      // (The first answer is what an entry without one shows anyway.)
      if (!cleanSearch(next) && openIdxRef.current !== 0) {
        try { window.history.replaceState({ ...(window.history.state || {}), helpOpenIdx: openIdxRef.current }, '', window.location.href); } catch (_) {}
      }
      // Open the new search's answer, as a fresh /help?q= load does.
      setAutoExpanded(false);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const searchRef = useRef(null);
  // Inner runs of spaces as one: "trade  url" matched nothing. Zero-width and
  // filler characters drop out too, as in the market search: a term pasted
  // with a trailing U+200B matched nothing, and one alone read "No FAQs match".
  const q = foldQuotes(cleanSearch(search)).replace(/\s+/g, ' ').toLowerCase();
  // Re-render once /api/version answers; live sites drop the test-mode line.
  useTestMode();
  const faq = FAQ.map(item => ({ ...item, a: testModeCopy(item.a) }));
  const filteredFaq = q.length === 0
    ? faq.map((item, origIdx) => ({ ...item, origIdx }))
    : faq.map((item, origIdx) => ({ ...item, origIdx }))
         .filter(item => foldQuotes(item.q).toLowerCase().includes(q) || foldQuotes(item.a).toLowerCase().includes(q) || sectionNamed(item.s, q));
  // Batch 708 — auto-expand the first match on a query-prefilled open
  // so a deep-linker lands on the answer, not a collapsed list. Only
  // runs once per initial query change.
  useEffect(() => {
    if (_autoExpanded) return;
    if (expandQ && filteredFaq.length > 0) {
      // Prefer a question that names the term over one that only
      // mentions it in passing in its answer.
      const best = filteredFaq.find(item => foldQuotes(item.q).toLowerCase().includes(q)) || filteredFaq[0];
      setOpenIdx(best.origIdx);
      setAutoExpanded(true);
      // Bring the answer into view: it sits below the six-step guide.
      requestAnimationFrame(() => {
        const el = document.getElementById('help-faq-q-' + best.origIdx);
        if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
        focusQuestion(best.origIdx);
      });
    } else if (expandQ) {
      // Nothing matches the link's search: bring the search box and its
      // "No FAQs match" line into view (it sat below the guides, off screen),
      // and don't auto-open the first answer the user's next edit matches.
      setAutoExpanded(true);
      requestAnimationFrame(() => {
        const el = searchRef.current;
        if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'center' });
      });
    }
  }, [expandQ, filteredFaq, _autoExpanded]);
  return h(InfoModal, { title: 'Help Center', onClose },
    h('div', { className: 'help-intro' },
      h(MaterialIcon, { name: 'info', size: 22 }),
      h('div', null,
        h('div', { style: { fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' } }, "New to SkinBox?"),
        h('div', { style: { fontSize: 12, color: 'var(--text-muted)', marginTop: 4 } },
          "Work through the walkthroughs below (buying first, then your first listing), or jump straight to the FAQ. Still stuck? Open a support ticket at the bottom of this page.")
      )
    ),

    h('h2', { className: 'help-section-title' },
      h(MaterialIcon, { name: 'route', size: 18 }), 'Getting Started'),
    h('div', { className: 'help-steps' },
      STEPS.map((s, i) => h('div', { key: i, className: 'help-step' },
        h('div', { className: 'help-step-num' }, i + 1),
        h(MaterialIcon, { name: s.icon, size: 28 }),
        h('div', { className: 'help-step-title', role: 'heading', 'aria-level': 3 }, s.title),
        h('div', { className: 'help-step-body' }, testModeCopy(s.body))
      ))
    ),

    h('h2', { className: 'help-section-title', 'data-testid': 'help-first-listing' },
      h(MaterialIcon, { name: 'storefront', size: 18 }), 'Your first listing'),
    h('div', { className: 'help-steps' },
      SELL_STEPS.map((s, i) => h('div', { key: i, className: 'help-step' },
        h('div', { className: 'help-step-num' }, i + 1),
        h(MaterialIcon, { name: s.icon, size: 28 }),
        h('div', { className: 'help-step-title', role: 'heading', 'aria-level': 3 }, s.title),
        h('div', { className: 'help-step-body' }, testModeCopy(s.body))
      ))
    ),

    h('h2', { className: 'help-section-title' },
      h(MaterialIcon, { name: 'quiz', size: 18 }), 'Frequently Asked Questions'),
    // Boss QA F2 — surface a 3-question preview just below the section
    // heading. Pre-fix the heading was followed only by a search box,
    // leaving the section visually empty until the user clicked. Each
    // preview row, when clicked, expands the full accordion entry
    // below + scrolls it into view.
    !q && h('div', { className: 'help-faq-preview', role: 'group', 'aria-label': 'Top FAQ questions' },
      FAQ.slice(0, 3).map((item, i) => h('button', {
        key: 'preview-' + i,
        type: 'button',
        className: 'help-faq-preview-row',
        onClick: () => {
          setOpenIdx(i);
          // Defer one frame so the accordion has rendered the panel.
          requestAnimationFrame(() => {
            // Keyboard focus follows to the opened question, not left up here.
            document.getElementById('help-faq-q-' + i)?.focus({ preventScroll: true });
            const el = document.getElementById('help-faq-panel-' + i);
            if (el && typeof el.scrollIntoView === 'function') {
              const reduce = (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches || document.documentElement.classList.contains('reduce-motion'));
              el.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center' });
            }
          });
        }
      },
        h('span', { className: 'help-faq-preview-q' }, item.q),
        h('span', { className: 'help-faq-preview-arrow' }, '→')
      ))
    ),
    h('input', {
      className: 'price-input',
      type: 'search',
      enterKeyHint: 'search',
      'aria-label': 'Search frequently asked questions',
      style: { width: '100%', marginBottom: 10, fontSize: 13 },
      placeholder: 'Search FAQs…',
      value: search,
      ref: searchRef,
      onChange: e => changeSearch(e.target.value)
    }),
    // Read the match count out as the list narrows: the questions changed
    // under the box with nothing said, and no match was silent too.
    h('div', { className: 'visually-hidden', role: 'status', 'aria-atomic': 'true' },
      q ? (filteredFaq.length === 0 ? 'No matching questions'
        : `${filteredFaq.length} matching question${filteredFaq.length === 1 ? '' : 's'}`) : ''),
    filteredFaq.length === 0
      ? h('div', {
          // Batch 928 — richer zero-match state: headline + concrete CTAs
          // (clear search, open a ticket). Previous text-only copy pointed
          // the user "below" for the support link but left them on a
          // dead-ended search box.
          style: {
            fontSize: 13, color: 'var(--text-secondary)',
            padding: '20px 10px', textAlign: 'center'
          }
        },
          h('div', { role: 'heading', 'aria-level': 3, style: { fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6, overflowWrap: 'anywhere' } },
            'No FAQs match "', h('strong', { style: { color: 'var(--accent)' } }, search.trim()), '"'),
          h('div', { style: { maxWidth: 420, margin: '0 auto 14px', lineHeight: 1.55 } },
            'Try a broader keyword, or open a ticket and staff will answer as soon as they can (trade, payment and refund issues first).'),
          h('div', { style: { display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap' } },
            h('button', {
              className: 'btn btn-ghost',
              style: { border: '1px solid var(--border)', padding: '8px 14px', fontSize: 12 },
              // The button goes away with the no-match state; keep focus in the search box.
              onClick: () => { changeSearch(''); searchRef.current?.focus(); }
            }, 'Clear search'),
            h('a', {
              className: 'btn btn-accent',
              style: { padding: '8px 14px', fontSize: 12 },
              href: '/support',
              ref: ticketRef,
              // Use the navigate() helper rather than a raw pushState +
              // synthetic PopStateEvent: the helper increments the
              // router's internalPushes counter and sets the
              // dispatchingInternalPop flag so the popstate listener
              // doesn't mistake this for a browser back/forward. A bare
              // pushState here desynced that counter and broke
              // closeToPrevious() for later modal-close buttons.
              onClick: (e) => {
                // Ctrl/Cmd/Shift-click opens a new tab; leave it to the browser.
                if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                markReturn(e, 'ticket');
                e.preventDefault(); navigate(paths.support());
              }
            }, 'Open a ticket', h('span', { 'aria-hidden': 'true' }, ' →'))
          )
        )
      : h('div', { className: 'help-faq' },
          FAQ_SECTIONS.flatMap(sec => {
            const rows = filteredFaq.filter(item => item.s === sec.key);
            if (rows.length === 0) return [];
            // A label over its rows, styled in design.css (.help-faq-group).
            return [h('h3', {
              key: 'sec-' + sec.key,
              className: 'help-faq-group',
              'data-testid': 'help-faq-group'
            }, highlightIn(sec.title, q))].concat(rows.map(item => {
            const isOpen = openIdx === item.origIdx;
            const panelId = `help-faq-panel-${item.origIdx}`;
            const btnId = `help-faq-q-${item.origIdx}`;
            return h('div', {
              key: item.origIdx, className: `help-faq-row ${isOpen ? 'open' : ''}`
            },
              // aria-expanded + aria-controls form the standard accordion
              // pattern so screen readers announce "collapsed/expanded"
              // and can jump to the panel. Without these, blind users
              // hear an unlabelled button with no state.
              // Inside a heading (under its h3 group) so a screen-reader
              // heading list reaches each question, as on the FAQ page.
              h('div', { role: 'heading', 'aria-level': 4 }, h('button', {
                id: btnId,
                className: 'help-faq-q',
                'aria-expanded': isOpen,
                'aria-controls': panelId,
                onClick: () => setOpenIdx(isOpen ? -1 : item.origIdx)
              },
                // Highlight the matched substring so a user searching "2FA"
                // across five FAQ rows can see where the match is without
                // expanding every answer. Case-insensitive; rendered as a
                // <mark> so screen-readers can optionally announce emphasis.
                // One span: the button is a flex row with a gap, so bare
                // text + <mark> pieces were spaced apart mid-word.
                h('span', null, highlightIn(item.q, q)),
                h(MaterialIcon, { name: isOpen ? 'expand_less' : 'expand_more', size: 20 })
              )),
              // role=region needs a discernible name or axe flags it; point
              // aria-labelledby at the question button so SR announces the
              // panel as "<question>, region".
              // Contact addresses in an answer are mailto links, and site pages
              // it names (/api-reference.html, /status.html) are links, still highlighted.
              // Matches are found on the whole answer, then cut at the links.
              isOpen && (() => {
                const ranges = matchRanges(item.a, q);
                let at = 0;
                return h('div', { id: panelId, role: 'region', 'aria-labelledby': btnId, className: 'help-faq-a' },
                  item.a.split(/([\w.+-]+@skinbox\.market|\/[\w./-]+\.(?:html|txt))/).map((part, i) => {
                    const from = at;
                    at += part.length;
                    const shown = highlightIn(item.a, q, from, at, ranges);
                    return i % 2
                      ? h('a', { key: i, href: part.startsWith('/') ? part : 'mailto:' + part, style: { textDecoration: 'underline', textUnderlineOffset: 3 } }, shown)
                      : h('span', { key: i }, shown);
                  }));
              })()
            );
            }));
          })
        ),

    h('h2', { className: 'help-section-title' },
      h(MaterialIcon, { name: 'keyboard', size: 18 }), 'Keyboard Shortcuts'),
    h('div', { className: 'help-shortcuts' },
      SHORTCUTS.map((s, i) => h('div', { key: i, className: 'help-shortcut-row' },
        h('kbd', null, s.keys),
        h('span', null, s.desc)
      ))
    ),

    h('div', { className: 'help-contact' },
      h('div', null,
        h('div', { role: 'heading', 'aria-level': 2, style: { fontSize: 14, fontWeight: 700, color: 'var(--text-primary)' } }, "Still need a hand?"),
        h('div', { style: { fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 } },
          "Open a support ticket and staff will answer as soon as they can (trade, payment and refund issues first). Include a transaction id if it's about a purchase.")
      ),
      // Batch 787 — route directly to /support instead of /profile.
      // A link (InfoModal's followInternalLink routes it in-app), so
      // Ctrl/middle-click opens Support in a new tab like the FAQ's link.
      h('a', {
        className: 'btn btn-accent',
        href: paths.support(),
        ref: contactRef,
        onClick: (e) => markReturn(e, 'contact')
      }, h(MaterialIcon, { name: 'support_agent', size: 18 }), 'Contact Support')
    )
  );
}

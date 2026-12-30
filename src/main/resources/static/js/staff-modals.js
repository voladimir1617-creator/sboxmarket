// Admin + CSR panels. Kept in their own file so the ordinary-user modal
// module doesn't pull in staff code paths. Both panels are tabbed, use
// InfoModal as the shell, and call into api.js for I/O.
import { BRAND } from './brand.js';
import { askConfirm, askForm, askText, askCopy } from './ask.js';
import { h, React, useState, useEffect, useCallback, fmt, timeAgo, toast, linkifyText, parseMoneyInput, moneyInputError, unsentText, useLiveRead, useLiveThread } from './utils.js';
import { InfoModal } from './info-modal.js';
import { navigate } from './router.js';
import { useBackToClose } from './dialog-a11y.js';
import { ReasonDrawer, MaterialIcon, LineIcon, Avatar } from './primitives.js';
import {
  adminStats, adminWithdrawals, adminApproveWithdrawal, adminRejectWithdrawal,
  adminUsers, adminUserSummary, adminUserTransactions, adminMessageUser, adminBanUser, adminUnbanUser, adminForceLogout, adminGrant, adminRevoke,
  adminGrantCsr, adminRevokeCsr, adminReset2fa, adminReadNotes, adminWriteNotes,
  adminDeletionRequests, adminFinalizeDeletion, fetchListingById, fetchListings,
  adminCreditWallet, adminFreezeWallet, adminUnfreezeWallet, adminRemoveListing, adminReportedListings, adminDismissReports, adminTickets, adminTicket,
  adminTicketReply, adminCloseTicket, adminDeposit, adminRefundDeposit, adminAudit,
  adminFraudSignals, adminApiKeyLookup,
  adminTrades, adminReleaseTrade, adminCancelTrade, adminDeleteTradeMessage, fetchTradeMessagesOrNull,
  adminSimulateListings, adminClearSimulated, adminCountSimulated, adminSyncScmm,
  adminSyncSteamPrices,
  csrStats, csrLookup, csrTickets, csrTicket, csrTicketReply, csrCloseTicket,
  csrGoodwill, csrFlagListing
} from './api.js';

// ── ADMIN PANEL ─────────────────────────────────────────────────
// Staff money prompts take USD, so the confirm and toast show USD too:
// fmt() converts to the viewer's display currency, which made "5" read
// as "CREDIT ¥745" for a staff member browsing in yen.
function usdAmount(v) {
  return '$' + (Number(v) || 0).toFixed(2) + ' USD';
}

// On narrow screens the tabs are a row that scrolls: keep the open one in view.
function showTab(id) {
  const el = document.getElementById(id);
  const strip = el?.parentElement;
  if (strip) strip.scrollLeft += el.getBoundingClientRect().left - strip.getBoundingClientRect().left - 16;
}

// What a pasted id or link names: { user } is a "#5" id, a Steam ID or the text itself.
export function pasted(text) {
  const t = String(text || '').trim();
  const at = (re) => (re.exec(t) || [])[1] || null;
  const partner = at(/[?&]partner=(\d{1,10})(?!\d)/);
  const stall = at(/\/stall\/(\d+)/);
  const link = /^https?:|^\/|\w\.\w+\//.test(t);
  // "trade 5" is a trade only; a bare "5" is whatever the box looks for.
  const num = (kind) => at(new RegExp('^(?:' + kind + '\\s*)?#?(\\d{1,15})$', 'i'));
  const userNo = at(/^user\s*#?(\d{1,15})$/i);
  return {
    link,
    listing: at(/[?&]listing=(\d+)/) || num('listing'),
    trade: at(/[?&](?:trade|highlight)=(\d+)/) || num('trade'),
    user: stall || userNo ? '#' + (stall || userNo)
      : partner ? String(76561197960265728n + BigInt(partner))
      : at(/steamcommunity\.com\/(?:profiles|id)\/([^/?#\s]+)/) || t
  };
}
// Two people can share a name, so what acts on one of them says the number too.
const who = (u) => `${u.displayName || u.steamId64} (#${u.id})`;
const refreshCounts = () => window.dispatchEvent(new Event('sb:admin-counts'));
const arrow = (up) => h(LineIcon, { name: up ? 'up' : 'down', size: 13 });
const TICKET_STATUS = { WAITING_STAFF: 'Waiting on us', WAITING_USER: 'Waiting on user', RESOLVED: 'Resolved' };

// PENDING_SELLER_SEND -> "Pending seller send".
const sentence = (code) => { const c = String(code || ''); return c.charAt(0) + c.slice(1).replace(/_/g, ' ').toLowerCase(); };

// Freezing stops money leaving and buying, not selling. Nothing on the screen
// said so, and staff took a frozen seller for a stopped one.
const FREEZE_FACTS = [
  'Stops: deposits, withdrawals, buying, new bids and offers.',
  'Does not stop selling. Their listings stay up and can be bought, and they can list more. Sale money goes into the frozen wallet and stays there until you unfreeze it.',
  'To stop the sales too, remove their listings or ban the account.'
].join('\n\n');
// Neither role can promise this: a CSR has no refund button, and an admin
// decides only after looking at the trade.
const REFUND_TEMPLATE = `I'm checking whether this trade can be refunded. Nothing is decided yet, so please don't count on it. If it is refunded, the money goes to your ${BRAND.name} wallet and you get a notification.`;
const NOTE_HINT = "The user sees that staff changed their balance, not this note. It is part of the account data they can download.";

// Where a trade stands, in the words staff need before moving its money.
// `unsent`: the seller never marked the item sent, so the buyer has nothing.
function tradeStanding(r) {
  const sent = !!r.sentAt || r.state === 'PENDING_BUYER_CONFIRM';
  const unsent = !sent && !r.botHeld;
  const lead = r.state === 'DISPUTED' ? (r.disputedBy ? `The ${r.disputedBy.toLowerCase()} opened a dispute. ` : 'This trade is in dispute. ') : '';
  const where = r.botHeld ? 'Our Steam bot handles the delivery of this item.'
    : r.state === 'PENDING_SELLER_ACCEPT' ? 'The seller has not accepted this sale and has not sent the item.'
    : r.state === 'PENDING_SELLER_SEND' ? 'The seller accepted this sale but has not sent the item.'
    : unsent ? 'The seller never marked the item sent.'
    : `The seller marked the item sent${r.sentAt ? ' ' + timeAgo(r.sentAt).replace('Just', 'just') : ''}, and the buyer has not confirmed getting it.`;
  return { unsent, text: lead + where + (r.buyerHasItem ? ' Steam shows the buyer accepted the item.' : '') };
}

const ADMIN_TAB_IDS = ['dashboard', 'withdrawals', 'trades', 'users', 'tickets', 'refunds', 'catalogue',
  'simulator', 'fraud', 'disputes', 'reported', 'deletions', 'announce', 'health', 'audit'];
export function AdminModal({ onClose, me }) {
  // Deep-link via `?tab=<id>` (batch 463) — lets a notification like
  // CHARGEBACK_OPENED route the admin straight to /admin?tab=disputes
  // instead of dropping them on the dashboard. Falls back to dashboard
  // when the tab id is missing or unknown.
  const initialTab = (() => {
    try {
      const t = new URLSearchParams(window.location.search).get('tab');
      return ADMIN_TAB_IDS.includes(t) ? t : 'dashboard';
    } catch { return 'dashboard'; }
  })();
  const [tab, setTab] = useState(initialTab);
  // Dashboard tiles switch tabs too; mirror them into the URL like a tab click.
  // A target may carry a queue filter ('trades:PENDING_SELLER_SEND') so a
  // dashboard tile opens the rows it counted, not the tab's default view.
  const selectTab = (target) => {
    const [id, state] = String(target).split(':');
    setTab(id);
    // The tile that was clicked unmounts with the dashboard; focus the tab.
    requestAnimationFrame(() => document.getElementById('admin-tab-' + id)?.focus());
    try {
      const next = id === 'dashboard' ? '/admin' : '/admin?tab=' + id + (state ? '&state=' + state : '');
      if (window.location.pathname + window.location.search !== next) window.history.replaceState({}, '', next);
    } catch (_) {}
  };
  // A bell link to another ?tab= while the panel is already open changes
  // only the URL; follow it instead of staying on the current tab.
  const searchNow = window.location.search;
  useEffect(() => {
    try {
      const t = new URLSearchParams(searchNow).get('tab');
      if (t && ADMIN_TAB_IDS.includes(t)) setTab(t);
    } catch (_) { /* keep the current tab */ }
  }, [searchNow]);
  // Priority-tab badge counts (batch 487). Polls dashboardStats every
  // 60s so the tab bar shows "⚠ Disputes (3)" / "💸 Withdrawals (5)"
  // without clicking in. Helps admins notice work piling up in tabs
  // they're not currently looking at.
  // Only where the server lets it run: never on the real site.
  const [simulator, setSimulator] = useState(null);
  useEffect(() => { if (simulator === false && tab === 'simulator') selectTab('dashboard'); }, [simulator, tab]);
  const [badgeCounts, setBadgeCounts] = useState({ disputes: 0, withdrawals: 0, tickets: 0, trades: 0, reported: 0 });
  // Badges widen the row when the counts arrive, so look again then.
  const badges = Object.values(badgeCounts).filter(Boolean).length;
  useEffect(() => { showTab('admin-tab-' + tab); }, [tab, badges]);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const s = await adminStats();
        if (!alive || !s) return;
        if (typeof s.simulator === 'boolean') setSimulator(s.simulator);
        setBadgeCounts({
          disputes:    Number(s.activeChargebacks || 0),
          withdrawals: Number(s.pendingWithdrawals || 0),
          tickets:     Number(s.ticketsWaiting ?? s.openTickets ?? 0),
          trades:      Number(s.disputedTrades || 0) + Number(s.stuckTrades || 0),
          reported:    Number(s.reportedListings || 0),
          deletions:   Number(s.deletionRequests || 0)
        });
      } catch (_) {}
    };
    load();
    // Batch 806 — visibility-aware poll.
    const id = setInterval(() => { if (!document.hidden) load(); }, 60_000);
    const onVis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVis);
    // A tab that changes a counted queue (e.g. closing a ticket) asks for a
    // fresh count instead of leaving the badge stale until the next poll.
    window.addEventListener('sb:admin-counts', load);
    return () => {
      alive = false; clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('sb:admin-counts', load);
    };
  }, []);
  const TABS = [
    { id: 'dashboard',   label: 'Dashboard' },
    { id: 'withdrawals', label: 'Withdrawals', badge: badgeCounts.withdrawals },
    { id: 'trades',      label: 'Trades',      badge: badgeCounts.trades },
    { id: 'users',       label: 'Users' },
    { id: 'tickets',     label: 'Tickets',     badge: badgeCounts.tickets },
    { id: 'refunds',     label: 'Refunds' },
    { id: 'catalogue',   label: 'Catalogue' },
    ...(simulator ? [{ id: 'simulator', label: 'Simulator' }] : []),
    { id: 'fraud',       label: 'Fraud' },
    { id: 'disputes',    label: 'Chargebacks', badge: badgeCounts.disputes },
    { id: 'reported',    label: 'Reports',     badge: badgeCounts.reported },
    { id: 'deletions',   label: 'Deletions',   badge: badgeCounts.deletions },
    { id: 'announce',    label: 'Announce' },
    { id: 'health',      label: 'Health' },
    { id: 'audit',       label: 'Audit Log' },
  ];
  return h(InfoModal, { title: 'Admin Panel', onClose },
    h('div', { className: 'staff-shell' },
    h('div', { className: 'staff-banner admin' },
      h('strong', null, 'Admin mode.'),
      " Every action here is logged under your name. Payouts, refunds and deletions can't be undone."
    ),
    // Batch 938 — tablist semantics on the admin tab strip (matches the
    // profile + wallet + offers tablist work in batches 936/937).
    h('div', { className: 'profile-tabs', role: 'tablist', 'aria-label': 'Admin sections' },
      TABS.map(t => h('button', {
        key: t.id,
        id: `admin-tab-${t.id}`,
        className: `profile-tab ${tab === t.id ? 'active' : ''}`,
        role: 'tab',
        'aria-selected': tab === t.id,
        'aria-controls': 'admin-tabpanel',
        tabIndex: tab === t.id ? 0 : -1,
        onKeyDown: (e) => {
          if (!['ArrowRight','ArrowLeft','ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
          e.preventDefault();
          const idx = TABS.findIndex(x => x.id === tab);
          let n = idx;
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (idx + 1) % TABS.length;
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (idx - 1 + TABS.length) % TABS.length;
          else if (e.key === 'Home') n = 0;
          else if (e.key === 'End') n = TABS.length - 1;
          const nextId = TABS[n].id;
          setTab(nextId);
          // Focus follows the selection (the old tab drops to tabIndex -1),
          // and the URL updates the same way a click does.
          document.getElementById('admin-tab-' + nextId)?.focus();
          try {
            const next = nextId === 'dashboard' ? '/admin' : '/admin?tab=' + nextId;
            if (window.location.pathname + window.location.search !== next) {
              window.history.replaceState({}, '', next);
            }
          } catch (_) {}
        },
        onClick: () => {
          setTab(t.id);
          // Mirror the active tab into the URL so a copy-link / browser-
          // back retains the admin's current view. replaceState (not push)
          // because each tab click shouldn't add a history entry.
          try {
            const next = t.id === 'dashboard' ? '/admin' : '/admin?tab=' + t.id;
            if (window.location.pathname + window.location.search !== next) {
              window.history.replaceState({}, '', next);
            }
          } catch (_) {}
        }
      },
        t.label,
        // Priority-tab badge (batch 487). Red pill with the pending
        // count next to tabs that carry outstanding work. Capped at
        // 99+ so a giant queue doesn't blow out the tab bar.
        typeof t.badge === 'number' && t.badge > 0 && h('span', {
          className: 'staff-count'
        }, t.badge > 99 ? '99+' : t.badge)
      ))
    ),
    // Single tabpanel host for the active tab's content — `aria-labelledby`
    // tracks the active tab button so screen readers announce the right
    // section name. One stable id is fine since only one tab renders at a time.
    h('div', { className: 'staff-panel', role: 'tabpanel', id: 'admin-tabpanel', 'aria-labelledby': `admin-tab-${tab}` },
      tab === 'dashboard'   && h(AdminDashboardTab, { onNavTab: selectTab }),
      tab === 'withdrawals' && h(AdminWithdrawalsTab, null),
      tab === 'trades'      && h(AdminTradesTab, null),
      tab === 'users'       && h(AdminUsersTab, { me }),
      tab === 'tickets'     && h(AdminTicketsTab, null),
      tab === 'refunds'     && h(AdminRefundsTab, null),
      tab === 'catalogue'   && h(AdminCatalogueTab, null),
      tab === 'simulator'   && h(AdminSimulatorTab, null),
      tab === 'fraud'       && h(AdminFraudTab, null),
      tab === 'disputes'    && h(AdminDisputesTab, null),
      tab === 'reported'    && h(AdminReportedTab, null),
      tab === 'deletions'   && h(AdminDeletionsTab, null),
      tab === 'announce'    && h(AdminAnnouncementsTab, null),
      tab === 'health'      && h(AdminHealthTab, null),
      tab === 'audit'       && h(AdminAuditTab, null),
    )),
  );
}

// System-health panel — JVM memory, DB pool, threads, uptime. Polls every
// 5s while the tab is active so the numbers feel live. Admin-gated
// server-side; this tab is only mounted for ADMIN users anyway.
function AdminHealthTab() {
  const [data, setData] = useState(null);
  const [err, setErr]   = useState('');
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const r = await fetch('/api/admin/health', { credentials: 'same-origin' });
        if (!r.ok) { if (alive) setErr(`HTTP ${r.status}`); return; }
        const j = await r.json();
        if (alive) { setData(j); setErr(''); }
      } catch (e) { if (alive) setErr(String(e)); }
    };
    load();
    // Batch 806 — a staff panel left open in a background tab was
    // polling /api/admin/health every 5s forever. Gate on visibility
    // + add a tab-focus refresh so returning to the tab still gets a
    // fresh reading without waiting five seconds.
    const id = setInterval(() => { if (!document.hidden) load(); }, 5_000);
    const onVis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false; clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);
  // A failed poll keeps the last reading (and the SMTP / price-sync rows
  // below, with whatever was typed in them) and says the figures are stale.
  if (err && !data) return h('div', { className: 'admin-tab-content' }, h('div', { className: 'wallet-error', role: 'alert' }, "Couldn't load server health (", err, '). Retrying every 5 seconds.'));
  if (!data) return h('div', { className: 'admin-tab-content' }, h('div', { className: 'spinner' }));

  const uptimeH = Math.floor((data.uptimeMs || 0) / 3_600_000);
  const uptimeM = Math.floor((((data.uptimeMs || 0) % 3_600_000) / 60_000));
  const heapPct = data.memory?.heapMaxMb
    ? Math.round((data.memory.heapUsedMb / data.memory.heapMaxMb) * 100)
    : 0;
  const poolPct = data.pool?.max
    ? Math.round((data.pool.active / data.pool.max) * 100)
    : 0;

  const card = (label, value, hint) => h('div', { className: 'health-card' },
    h('div', { className: 'health-card-label' }, label),
    h('div', { className: 'health-card-value' }, value),
    hint != null && h('div', { className: 'health-card-hint' }, hint)
  );

  return h('div', { className: 'admin-tab-content' },
    err && h('div', { className: 'wallet-error', role: 'alert' },
      "Couldn't refresh server health (", err, '). Showing the last reading; retrying every 5 seconds.'),
    h('div', { className: 'health-grid' },
      card('Uptime', `${uptimeH}h ${uptimeM}m`,
           `Started ${new Date(data.startedAt).toLocaleString()}`),
      card('Heap', `${data.memory?.heapUsedMb || 0} / ${data.memory?.heapMaxMb || 0} MB`,
           `${heapPct}% of max`),
      card('Threads', `${data.threads?.live || 0} live`,
           `peak ${data.threads?.peak || 0} · daemon ${data.threads?.daemon || 0}`),
      data.pool ? card('DB pool',
           `${data.pool.active} active / ${data.pool.total} total`,
           `${data.pool.idle} idle · ${data.pool.waiting} waiting · ${poolPct}% of ${data.pool.max} max`)
        : card('DB pool', '—', 'Not reporting'),
      card('System load', (data.systemLoad >= 0 ? data.systemLoad.toFixed(2) : 'n/a'),
           `${data.memory?.processorCount || 0} cores`),
      card('Schema version', data.db?.schemaVersion ? `V${data.db.schemaVersion}` : '—',
           `${data.jvm?.name || 'JVM'} ${data.jvm?.version || ''}`.trim()),
      // Stripe webhook telemetry (batch 471). Lets ops spot silent
      // outages — webhook secret rotated, Stripe dashboard pointed
      // at the wrong URL, etc. Hint goes amber when no events have
      // been received in over 24h since boot (suggests config issue).
      (() => {
        const wh = data.stripeWebhook;
        const at = wh?.lastReceivedAt || 0;
        // The ops alert for rejected / dropped deliveries links here; say
        // so on this card instead of "No events yet" beside the alert.
        const fails = data.opsAlerts?.stripeWebhook;
        const bad = fails?.badSignatureInWindow || 0;
        const dropped = fails?.permanentAckInWindow || 0;
        if (bad || dropped) {
          const mins = Math.max(1, Math.round((fails.windowMs || 900000) / 60000));
          const parts = [];
          if (bad) parts.push(`${bad} rejected for a bad signature`);
          if (dropped) parts.push(`${dropped} failed permanently`);
          return h('div', { className: 'health-card' },
            h('div', { className: 'health-card-label' }, 'Stripe webhook'),
            h('div', { className: 'health-card-value is-bad' }, 'FAILING'),
            h('div', { className: 'health-card-hint is-bad' }, `${parts.join(' · ')} in the last ${mins} min`));
        }
        const late = paymentFailures(fails);
        if (late) return h('div', { className: 'health-card' },
          h('div', { className: 'health-card-label' }, 'Stripe webhook'),
          h('div', { className: 'health-card-value is-bad' }, `${late.count} failed`),
          h('div', { className: 'health-card-hint is-bad' }, `Since the last restart, latest ${timeAgo(late.lastAt)}. Check the failed deliveries in the Stripe dashboard.`));
        if (!at) return card('Stripe webhook', 'No events yet',
          'Awaiting first event since boot');
        const ageMin = Math.round((Date.now() - at) / 60000);
        const ageLabel = ageMin < 1 ? 'just now'
          : ageMin < 60 ? ageMin + 'm ago'
          : ageMin < 1440 ? Math.round(ageMin / 60) + 'h ago'
          : Math.round(ageMin / 1440) + 'd ago';
        return card('Stripe webhook', wh.lastEventType || '(unknown)', 'Last event: ' + ageLabel);
      })(),
      // The "Steam bot offline" and "Stuck deposits" bells open this tab.
      (() => {
        const bot = data.opsAlerts?.steamBot;
        if (!bot?.configured) return card('Steam bot', bot ? 'Not set up' : '—', bot ? 'Sellers send items by hand' : 'Not reporting');
        const bad = bot.online === false;
        return h('div', { className: 'health-card' },
          h('div', { className: 'health-card-label' }, 'Steam bot'),
          h('div', { className: `health-card-value ${bad ? 'is-bad' : ''}` }, bad ? 'OFFLINE' : bot.online ? 'Online' : 'Not checked yet'),
          h('div', { className: `health-card-hint ${bad ? 'is-bad' : ''}` }, bad
            ? `${bot.lastError || 'No answer'} · last healthy ${timeAgo(bot.lastHealthyAt) || 'never since restart'}`
            : bot.lastCheckedAt ? `Checked ${timeAgo(bot.lastCheckedAt)}` : ''));
      })(),
      (() => {
        const s = data.opsAlerts?.stuckEscrow;
        const n = stuckDeposits(s);
        return h('div', { className: 'health-card' },
          h('div', { className: 'health-card-label' }, 'Stuck deposits'),
          h('div', { className: `health-card-value ${n ? 'is-bad' : ''}` }, s ? n : '—'),
          h('div', { className: 'health-card-hint' }, s
            ? `${s.overdueEscrowHolds || 0} past their Steam hold · ${s.missingFromBotInventory || 0} missing from the bot inventory` : 'Not reporting'));
      })(),
      // H2 backup freshness. The status file written by deploy/h2-backup.ps1
      // used to be read by nothing at all — the same shape as the Postgres
      // backup task that failed with exit 127 every day from April to
      // September into a log nobody opened.
      //
      // FOUR STATES, never collapsed:
      //   ok            — ran, the read-back verified every table's row count,
      //                   AND a verified copy reached a second physical disk
      //   ok-no-offsite — the archive verified and there is only ONE copy of
      //                   it, on the same drive as the database. Not `ok`: that
      //                   is the hole the second copy closes. Not `stale`: an
      //                   archive an hour old is not a stopped scheduler, and
      //                   saying so teaches the operator to ignore the word.
      //   failed        — ran, and did not verify (scheduler alive, backup broken)
      //   stale         — we cannot establish that it ran AT ALL. The scheduler
      //                   stopped, the machine slept through 04:00, the task was
      //                   deleted, or the file was never written. A MISSING file
      //                   is this state, not an error.
      // Worst wins: stale > failed > ok-no-offsite > ok. The card still says so.
      (() => {
        const b = data.backup;
        if (!b) return card('H2 backup', '—', 'Reporter not wired');
        // The states below are about an H2 file; on Postgres none is made.
        if (b.applies === false) return card('Backups', 'Not checked here', "Backups are made by your database host. Look there that they are on.");
        const age = b.ageMinutes;
        const ageLabel = age == null ? 'never recorded'
          : age < 60 ? age + 'm ago'
          : age < 1440 ? Math.round(age / 60) + 'h ago'
          : Math.round(age / 1440) + 'd ago';
        const tone = b.state === 'ok' ? null
          : b.state === 'failed' ? 'is-bad'
          : 'is-warn';
        const value = b.state === 'ok' ? 'Verified'
          : b.state === 'failed' ? 'FAILED'
          : b.state === 'ok-no-offsite' ? 'ONE COPY'
          : 'STALE';
        // Say WHY, always. "Stale" alone sends the operator to the wrong
        // place half the time: an absent file needs the task wired up, an
        // old timestamp needs the scheduler checked. For ONE COPY the thing
        // to look at is the destination, so it is the job's own words about
        // the destination that get shown — not the reason code.
        const why = b.state === 'ok'
          ? `${b.tablesChecked || '?'} tables matched · ${ageLabel} · 2nd copy ok`
          : b.state === 'ok-no-offsite'
          ? `verified ${ageLabel}, but only on the primary disk · ` +
            (b.offsiteReason || b.reason || 'no offsite result reported')
          : `${b.reason || 'unknown'} · ${ageLabel}` +
            (b.state === 'stale' && b.ranFailed ? ' · last run also FAILED' : '');
        return h('div', { className: 'health-card' },
          h('div', { className: 'health-card-label' }, 'H2 backup'),
          h('div', { className: `health-card-value ${tone || ''}` }, value),
          h('div', { className: `health-card-hint ${tone || ''}` }, why)
        );
      })()
    ),
    // SMTP validation — ops changes SMTP config + wants a live test
    // without waiting for a trade event. Sends through EmailService.send
    // so log-sink mode is distinguishable (admin sees "sent" in the
    // response but the mail lands in /var/log).
    h(SmtpTestRow, null),
    h(ForcePriceSyncRow, { priceSync: data.priceSync })
  );
}

/** Payment messages from Stripe lost in the last day: { count, lastAt }, or null. */
function paymentFailures(f) {
  const lastAt = Math.max(f?.lastBadSignatureAt || 0, f?.lastPermanentAckAt || 0);
  return Date.now() - lastAt < 86_400_000 ? { count: (f.badSignatureTotal || 0) + (f.permanentAckTotal || 0), lastAt } : null;
}
const stuckDeposits = (s) => (s?.overdueEscrowHolds || 0) + (s?.missingFromBotInventory || 0);

function ForcePriceSyncRow({ priceSync }) {
  const [busy, setBusy]  = useState(false);
  const [result, setRes] = useState(null);
  const busyRef = React.useRef(false);
  const submit = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setRes(null);
    try {
      const res = await adminSyncSteamPrices();
      if (res && (res.error || res.code)) {
        setRes({ ok: false, msg: res.error || res.message || 'Failed to start sync' });
      } else {
        setRes({ ok: true, msg: 'Every listed item is due again. Prices update one at a time at the normal pace, so a full round takes a while.' });
      }
    } catch (e) {
      setRes({ ok: false, msg: String(e) });
    } finally { busyRef.current = false; setBusy(false); }
  };
  return h('div', {
    className: 'staff-section'
  },
    h('div', { className: 'staff-h' },
      'Steam prices'),
    h('div', { className: 'staff-note' },
      "Prices follow the Steam Community Market one item at a time, most overdue first: busy items come round every 30 to 60 minutes, quiet ones a few times a day. A price Steam has not confirmed for 12 hours counts as out of date. Run this to move every listed item to the front of the queue, for example after a catalogue import. It keeps the normal pace of one item every 10 to 14 seconds."),
    priceSync && priceSync.enabled === false && h('div', { className: 'staff-result is-bad' }, 'Price updates are switched off on this server (STEAM_PRICE_SYNC_ENABLED).'),
    priceSync && priceSync.enabled && !priceSync.finishedAt && h('div', { className: 'staff-result' + (priceSync.failed > 0 || priceSync.aborted ? ' is-bad' : '') },
      priceSync.aborted ? 'Steam asked us to slow down. No price has come in since the restart.'
        : priceSync.failed > 0 ? `No price has come in since the restart: ${priceSync.failed} request${priceSync.failed === 1 ? '' : 's'} to Steam failed.`
        : 'No answer from Steam yet since the restart.'),
    // Last-run telemetry (batch 396). Shows freshness + outcome + next
    // scheduled run so ops don't have to tail logs. Silent until the
    // first sync completes (finishedAt stays 0 until then).
    priceSync && priceSync.finishedAt > 0 && (() => {
      const finishedAgo = Math.max(0, Date.now() - priceSync.finishedAt);
      const fmtAgo = finishedAgo < 60_000 ? 'just now' :
                     finishedAgo < 3_600_000 ? Math.floor(finishedAgo / 60_000) + 'm ago' :
                     finishedAgo < 86_400_000 ? Math.floor(finishedAgo / 3_600_000) + 'h ago' :
                     Math.floor(finishedAgo / 86_400_000) + 'd ago';
      const nextInMs = priceSync.nextRunAt - Date.now();
      const nextLabel = nextInMs <= 0 ? 'scheduled any moment' :
                        nextInMs < 60_000 ? 'in <1m' :
                        nextInMs < 3_600_000 ? 'in ~' + Math.ceil(nextInMs / 60_000) + 'm' :
                        'in ~' + Math.ceil(nextInMs / 3_600_000) + 'h';
      const durationMin = priceSync.durationMs > 0
        ? (priceSync.durationMs / 60_000).toFixed(1)
        : null;
      return h('div', {
        className: 'staff-facts'
      },
        h('span', null,
          h('strong', null, 'Last Steam answer'),
          ' · ', fmtAgo),
        h('span', null,
          h('strong', null, priceSync.updated), ' updated since restart · ', priceSync.total, ' items',
          priceSync.failed > 0 && h('span', { className: 'is-bad' }, ' · ' + priceSync.failed + ' failed'),
          priceSync.skipped > 0 && h('span', { className: 'is-muted' }, ' · ' + priceSync.skipped + ' not on Steam'),
          // Steam answered 429: asking is paused for a while (PAUSED).
          priceSync.aborted && h('span', {
            className: 'tag tag-warn',
            title: 'Steam asked us to slow down. The queue carries on where it stopped once the pause is over.'
          }, 'PAUSED')
        ),
        durationMin && h('span', null, 'took ', durationMin, 'min'),
        h('span', { className: 'is-muted staff-end' },
          'Next ', nextLabel)
      );
    })(),
    h('button', {
      className: 'btn btn-accent',
      // aria-disabled keeps keyboard focus here while it starts; submit's latch ignores clicks.
      'aria-disabled': busy || undefined,
      onClick: submit
    }, busy ? 'Starting…' : 'Run sync now'),
    result && h('div', {
      role: result.ok ? 'status' : 'alert',
      className: 'staff-result ' + (result.ok ? 'is-ok' : 'is-bad')
    }, result.msg)
  );
}

function SmtpTestRow() {
  const [to, setTo]       = useState('');
  const [busy, setBusy]   = useState(false);
  const [result, setRes]  = useState(null);
  const busyRef = React.useRef(false);
  const submit = async () => {
    if (busyRef.current) return;
    if (!to.trim()) { toast('Enter a destination address', 'err'); return; }
    busyRef.current = true;
    setBusy(true); setRes(null);
    try {
      const csrf = (document.cookie.match(/sbox_csrf=([^;]+)/) || [])[1];
      const r = await fetch('/api/admin/test-email', {
        method: 'POST', credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {})
        },
        body: JSON.stringify({ to: to.trim(), subject: `${BRAND.name} SMTP test`, body: `This is a diagnostic email from your ${BRAND.name} admin panel. If you received it, the send pipeline is healthy.` })
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setRes({ ok: false, msg: j.message || j.error || `HTTP ${r.status}` }); return; }
      setRes({ ok: true, msg: `Sent to ${j.to || to.trim()}. Check the inbox (or the server log in dev).` });
    } catch (_) {
      // A dropped request used to print the raw "TypeError: Failed to fetch".
      setRes({ ok: false, msg: 'Could not reach the server — check your connection and try again.' });
    } finally { busyRef.current = false; setBusy(false); }
  };
  return h('div', {
    className: 'staff-section'
  },
    h('div', { className: 'staff-h' },
      'SMTP test'),
    h('div', { className: 'staff-note' },
      'Fires one email through the live pipeline — useful after changing SMTP_HOST / credentials. In log-sink mode (no SMTP configured) the message lands in the server log, not the inbox.'),
    h('div', { className: 'staff-bar' },
      h('input', {
        className: 'price-input staff-grow',
        type: 'email',
        'aria-label': 'SMTP test email address',
        placeholder: 'ops@example.com',
        value: to,
        onChange: e => setTo(e.target.value)
      }),
      h('button', {
        className: 'btn btn-accent',
        // aria-disabled while sending keeps keyboard focus here; submit's latch ignores clicks.
        disabled: !busy && !to.trim(),
        'aria-disabled': busy || undefined,
        onClick: submit
      }, busy ? 'Sending…' : 'Send test')
    ),
    result && h('div', {
      role: result.ok ? 'status' : 'alert',
      className: 'staff-result ' + (result.ok ? 'is-ok' : 'is-bad')
    }, result.msg)
  );
}

// Announcement management — read the current banner state, post a new
// INFO/WARN/CRITICAL banner, optionally schedule an auto-expiry. Admins
// can deactivate any row from the history list. Minimum 3 chars (matched
// by the server-side validator in AnnouncementService.create).
// User-reported listings queue. Sorted highest-report-count-first. Each row
// shows the top reasons + recent notes inline so the admin decides without
// a drill-down for most calls.
// Self-service account-deletion queue. Each row shows outstanding
// obligations (pending withdrawals, open trades) that must be
// resolved before the admin can click Finalise. Finalise scrubs
// PII + bans the account. No rows are physically deleted.
function AdminDeletionsTab() {
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(false);
  // false = the load failed (shown as an error, never as an empty queue).
  const load = useCallback(async () => { setRows(null); const r = await adminDeletionRequests(); setRows(Array.isArray(r) ? r : false); }, []);
  useEffect(() => { load(); }, [load]);
  const finalise = async (r) => {
    const ok = await askConfirm({
      title: `Finalise deletion for ${r.displayName || ('#' + r.id)}?`,
      confirmLabel: 'Finalise deletion', cancelLabel: 'Not yet', danger: true,
      body: `The account becomes "Deleted user #${r.id}". Its email, picture, trade link and two-step sign-in are erased, and it is banned, so nobody can sign in to it again. Its listings, trades and payments stay on record.\n\nThis can't be undone.`
    });
    if (!ok) return;
    // Batch 943 — capture the display name BEFORE finalise (after the
    // row drops off the queue it's harder to cite which user just went).
    const label = r.displayName || ('#' + r.id);
    setBusy(true);
    try {
      const res = await adminFinalizeDeletion(r.id);
      if (res && (res.error || res.code)) { toast(res.message || res.error, 'err'); return; }
      await load();
      refreshCounts();
      // Final-state toast names the user + what happened so the admin
      // has a concrete audit trail in their UI session before the
      // next tab switch.
      toast(`${label} deletion finalised — personal data erased, account banned, payments kept on record.`, 'ok');
    } finally { setBusy(false); }
  };
  if (rows === null) return h('div', { className: 'spinner' });
  if (rows === false) return h('div', { className: 'profile-panel' },
    h('div', { className: 'wallet-error', role: 'alert' }, 'Deletion requests failed to load, so this is not an empty queue. ',
      h('button', { className: 'btn btn-sm', onClick: load }, 'Retry')));
  if (rows.length === 0) return h('div', { className: 'profile-panel' },
    h('div', { className: 'empty-inline' },
      h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'delete', size: 26 })),
      h('div', null,
        'No pending deletion requests.')));
  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-note' },
      `${rows.length === 1 ? '1 user has' : rows.length + ' users have'} asked for their account to be deleted. You can finalise one once its balance, withdrawals, card payments and trades are all cleared.`),
    h('table', { className: 'db-table' },
      h('thead', null, h('tr', null,
        h('th', null, 'User'),
        h('th', null, 'Requested'),
        h('th', { className: 'right' }, 'Balance'),
        h('th', { className: 'right' }, 'Open withdrawals'),
        h('th', { className: 'right' }, 'Open trades'),
        h('th', { className: 'right' }, 'Actions')
      )),
      h('tbody', null, rows.map(r => {
        const blocked = r.walletBalance > 0 || r.pendingWithdrawals > 0 || r.pendingDeposits > 0 || r.openTrades > 0;
        return h('tr', { key: r.id, className: 'db-row' },
          h('td', null,
            h('div', { className: 'db-name' }, r.displayName || 'Player'),
            h('div', { className: 'db-sub' }, '#' + r.id + ' · ' + (r.email || 'no email')),
            r.pendingDeposits > 0 && h('div', { className: 'db-sub' }, r.pendingDeposits === 1 ? '1 card payment still open' : r.pendingDeposits + ' card payments still open')
          ),
          h('td', { 'data-label': 'Requested', className: 'cell-sub' }, timeAgo(r.deletionRequestedAt)),
          h('td', { 'data-label': 'Balance', className: r.walletBalance > 0 ? 'right db-mono is-bad' : 'right db-mono' }, fmt(r.walletBalance || 0)),
          h('td', { 'data-label': 'Open withdrawals', className: r.pendingWithdrawals > 0 ? 'right is-bad' : 'right is-muted' }, r.pendingWithdrawals),
          h('td', { 'data-label': 'Open trades', className: r.openTrades > 0 ? 'right is-bad' : 'right is-muted' }, r.openTrades),
          h('td', { className: 'right' },
            h('button', {
              className: 'btn btn-danger btn-sm',
              disabled: busy || blocked,
              title: blocked ? 'Clear the wallet balance, pending withdrawals, open card payments and open trades first' : 'Scrub PII + ban account',
              onClick: () => finalise(r)
            }, blocked ? 'Blocked' : 'Finalise')
          )
        );
      }))
    )
  );
}

// Ticket threads: what the staff member had on screen, and what they typed.
const newestId = (messages) => Math.max(0, ...(messages || []).map(m => m.id)) || undefined;
// The newest message staff have had on screen for 3 s: one that landed as they
// pressed Send counts as unread, so the server still refuses to answer over it.
const seenId = (view) => view.landed && Date.now() - view.landed.at < 3000 ? view.landed.after : newestId(view.messages);
// An open staff thread shows what the user (or another staff member) adds.
function useLiveTicket(viewing, setView, read, headRef, reload) {
  useLiveThread(viewing, setView, read, (now, was) => {
    if (now.ticket.status === 'RESOLVED' && document.activeElement?.closest('.staff-bar, .ticket-templates')) headRef.current?.focus();
    reload();
    const news = newestId(now.messages) !== newestId(was.messages);
    if (news) toast(`New message on ticket #${was.ticket.id}.`, 'ok');
    return news ? { ...now, landed: { at: Date.now(), after: seenId(was) } } : now;
  });
}
const mayDropDraft = async (draft, title, confirmLabel) => !draft.trim() || askConfirm({
  title, body: 'The reply you typed has not been sent. The user will not see it.', confirmLabel, cancelLabel: 'Back to my reply', danger: true
});
// Closing tells the user it is resolved, and only they can reopen it.
const mayClose = async (view, draft) => {
  if (draft.trim()) return mayDropDraft(draft, 'Close this ticket without sending your reply?', 'Close without sending');
  const last = (view.messages || []).filter(m => m.authorName !== 'Clara (auto)').pop();
  return last?.author !== 'USER' || askConfirm({
    title: 'Close this ticket without answering?', body: "The last message is the user's. They are told the ticket is resolved, and only they can reopen it.",
    confirmLabel: 'Close without answering', cancelLabel: 'Keep it open', danger: true
  });
};
// A banned owner gets no bell or email, so the toast must not promise one.
const replyPosted = (view) => `Reply posted to ticket #${view.ticket.id}. ` + (view.about?.banned
  ? 'They are banned, so no bell or email went out. They see it on their Support page.'
  : 'The user gets a bell, and an email if their address is confirmed.');
const BANNED_NOTE = 'This person is banned. They can read your answer on their Support page, but get no bell or email about it.';
const waitedHours = (t) => t.status === 'WAITING_STAFF' ? (Date.now() - (t.waitingSince || t.updatedAt || 0)) / 3600_000 : 0;
const waitLabel = (hours) => hours > 2 && h('span', { className: 'withdraw-urgent', title: 'Time since the first message nobody has answered' }, hours > 24 ? 'over 24h' : 'over 2h');
// Enter sends at a desk. A phone keyboard has no Shift+Enter, so there it starts a new line.
function StaffReplyBox({ inputRef, label, placeholder, value, onChange, onSend }) {
  return h('textarea', { ref: inputRef, className: 'chat-input staff-grow', rows: 3, maxLength: 2000, placeholder, 'aria-label': label, value,
    onChange: e => onChange(e.target.value),
    onKeyDown: e => {
      if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || window.matchMedia('(pointer: coarse)').matches) return;
      e.preventDefault(); onSend();
    } });
}
// The person behind a ticket: what staff look up before they answer. Links
// open in a new tab, so a typed reply stays.
function TicketPerson({ p, title }) {
  const open = (href, label) => h('a', { className: 'staff-link', href, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `Open ${label} in a new tab` }, 'Open');
  const list = (name, rows, row) => rows?.length > 0 && h('div', { className: 'staff-block' },
    h('div', { className: 'staff-h' }, name), rows.map(x => h('div', { key: x.id, className: 'staff-row' }, ...row(x))));
  return h('section', { className: 'staff-section', 'aria-label': title },
    h('div', { className: 'staff-h' }, title),
    h('div', { className: 'staff-facts' },
      p.banned && h('span', { className: 'is-bad' }, 'Banned' + (p.banReason ? ': ' + p.banReason : '')),
      p.walletBalance != null && h('span', null, `Wallet ${fmt(p.walletBalance)}${p.walletFrozen ? ', frozen' : ''}`),
      p.createdAt && h('span', null, `Joined ${timeAgo(p.createdAt)}`),
      open('/admin?tab=users&q=' + encodeURIComponent('#' + p.id), `user #${p.id}`)),
    list('Trades', p.trades, t => [
      h('span', { className: 'staff-grow' }, h('strong', null, t.itemName || 'Item'),
        h('span', { className: 'cell-sub' }, ` #${t.id} · ${t.buying ? 'buying' : 'selling'} · ${fmt(t.price)} · bought ${timeAgo(t.createdAt)}${t.sentAt ? ' · marked sent ' + timeAgo(t.sentAt) : ''}`)),
      h('span', null, sentence(t.state)), open('/admin?tab=trades&trade=' + t.id, `trade #${t.id}`)]),
    list('Card deposits', p.deposits, d => [
      h('span', { className: 'staff-grow' }, h('strong', null, fmt(d.amount)), h('span', { className: 'cell-sub' }, ` #${d.id} · ${timeAgo(d.createdAt)}`)),
      h('span', null, sentence(d.status)), open('/admin?tab=refunds&deposit=' + d.id, `deposit #${d.id}`)]),
    list('Other tickets', p.tickets, t => [
      h('span', { className: 'staff-grow', dir: 'auto' }, t.subject, h('span', { className: 'cell-sub' }, ` #${t.id} · ${timeAgo(t.updatedAt)}`)),
      h('span', null, TICKET_STATUS[t.status] || sentence(t.status)), open('/admin?tab=tickets&ticket=' + t.id, `ticket #${t.id}`)]));
}
// A template goes after what was typed. Only an untouched template is swapped.
const withTemplate = (draft, body, lastTemplate) =>
  !draft.trim() || draft === lastTemplate ? body : draft.trimEnd() + ' ' + body;

// Opens one listing from its number or link, or the live ones of an item.
function ListingFinder({ gone, onRemove }) {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState(null);  // false = the search failed
  const seqRef = React.useRef(0);
  const run = async (text) => {
    if (!text.trim()) return;
    const seq = ++seqRef.current;
    const p = pasted(text);
    let r = false;
    try {
      const one = p.listing && await fetchListingById(p.listing);
      r = p.listing ? (one ? [one] : []) : p.link ? [] : (await fetchListings({ search: text.trim(), limit: 20 })).slice(0, 20);
    } catch (_) { /* said below */ }
    if (seq === seqRef.current) setRows(r);
  };
  return h('div', { className: 'staff-section' },
    h('div', { className: 'staff-h' }, 'Find a listing'),
    h('div', { className: 'staff-bar' },
      h('input', { className: 'price-input staff-grow', placeholder: 'Listing #, link or item name', 'aria-label': 'Find a listing by id, link or item name', value: q,
        onChange: e => { setQ(e.target.value); if (pasted(e.target.value).link) run(e.target.value); else { seqRef.current++; setRows(null); } },
        onKeyDown: e => { if (e.key === 'Enter') run(q); } }),
      h('button', { className: 'btn btn-accent btn-sm', onClick: () => run(q) }, 'Find')),
    rows === false ? h('div', { className: 'wallet-error', role: 'alert' }, "The search failed. ", h('button', { className: 'btn btn-sm', onClick: () => run(q) }, 'Retry'))
      : rows && !rows.length ? h('div', { className: 'staff-note', role: 'status' }, 'No listing matches. A listing link has "listing=" and a number in it.')
      : rows && rows.map(l => {
        const live = l.status === 'ACTIVE' && l.id !== gone;
        return h('div', { key: l.id, className: 'staff-row' },
          h('span', { className: 'staff-grow' }, h('strong', null, l.item?.name || 'Item'),
            h('span', { className: 'cell-sub' }, ` #${l.id} · ${fmt(l.price)} · ${l.sellerName || 'no seller name'} · ${live ? 'On the market' : l.id === gone ? 'Removed' : sentence(l.status)}`)),
          l.item?.id && h('a', { className: 'btn btn-ghost btn-sm', href: `/item/${l.item.id}?listing=${l.id}`, target: '_blank', rel: 'noopener noreferrer' }, 'View ', h(LineIcon, { name: 'external' })),
          live && h('button', { className: 'btn btn-danger btn-sm', 'aria-haspopup': 'dialog', 'aria-label': `Remove listing #${l.id} — ${l.item?.name || 'item'}`, onClick: () => onRemove({ id: l.id, itemName: l.item?.name || 'item' }) }, 'Remove'));
      }));
}

function AdminReportedTab() {
  const [gone, setGone] = useState(null);  // the listing removed last
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState({});  // listingId → bool
  const [actionDraft, setActionDraft] = useState(null);  // { kind: 'remove'|'dismiss', row }
  // false = the load failed (shown as an error, never as "the marketplace is clean").
  const load = useCallback(async () => { setRows(null); const r = await adminReportedListings(); setRows(Array.isArray(r) ? r : false); }, []);
  useEffect(() => { load(); }, [load]);
  // The reload swaps the table for a spinner, so the drawer could not hand
  // focus back to its row button; land on the first remaining row instead,
  // once it is drawn, and not if the reader has moved on meanwhile.
  const refocusRef = React.useRef(false);
  useEffect(() => {
    if (rows === null || !refocusRef.current) return;
    refocusRef.current = false;
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    (document.querySelector('#admin-tabpanel tr[role="button"]') ||
      document.getElementById('admin-tab-reported'))?.focus();
  }, [rows]);

  const submitReportAction = async (text) => {
    if (!actionDraft || busy) return;
    const { kind, row } = actionDraft;
    setBusy(true);
    try {
      if (kind === 'remove') {
        const res = await adminRemoveListing(row.id, text);
        if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
        toast(`Listing #${row.id} (${row.itemName}) removed — seller notified.`);
        setGone(row.id);
      } else {
        const res = await adminDismissReports(row.id, text, row.lastReportedAt || undefined);
        if (res.code || res.error) {
          toast(res.message || res.error, 'err');
          // Reported again while the drawer was open: show the new notes first.
          const list = res.code === 'REPORTS_CHANGED' && await adminReportedListings();
          if (Array.isArray(list)) {
            const now = list.find(r => r.id === row.id);
            setRows(list);
            setExpanded(s => ({ ...s, [row.id]: true }));
            setActionDraft(now ? { kind, row: now } : null);
          }
          return;
        }
        toast(`Dismissed ${row.reportCount} report${row.reportCount === 1 ? '' : 's'} on #${row.id}.`);
      }
      setActionDraft(null);
      refocusRef.current = true;
      await load();
      window.dispatchEvent(new Event('sb:admin-counts'));
    } finally { setBusy(false); }
  };
  const finder = h(ListingFinder, { key: 'find', gone, onRemove: (row) => setActionDraft({ kind: 'remove', row }) });
  const queue = (() => {
  if (rows === null) return h('div', { className: 'spinner' });
  if (rows === false) return h('div', { className: 'profile-panel' },
    h('div', { className: 'wallet-error', role: 'alert' }, 'Reported listings failed to load, so this is not an empty queue. ',
      h('button', { className: 'btn btn-sm', onClick: load }, 'Retry')));
  if (rows.length === 0) {
    return h('div', { className: 'profile-panel' },
      h('div', { className: 'empty-inline' },
        h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'flag', size: 26 })),
        h('div', null, 'No reported listings.'))
    );
  }
  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-note' },
      // The server returns at most 200 rows, so a full page is the top 200, not the total.
      (rows.length >= 200
        ? 'The 200 most-reported listings with active user reports (more are queued behind them).'
        : `${rows.length} reported listing${rows.length === 1 ? '' : 's'} on the market or in an open trade.`) + ` Most reported first. Open a row to read the reports.`),
    h('table', { className: 'db-table' },
      h('thead', null, h('tr', null,
        h('th', null, 'Listing'),
        h('th', null, 'Seller'),
        h('th', { className: 'right' }, 'Price'),
        h('th', { className: 'right' }, 'Reports'),
        h('th', null, 'Top reasons'),
        h('th', { className: 'right' }, 'Last'),
        h('th', { className: 'right' }, 'Actions')
      )),
      h('tbody', null, rows.map(r => [
        h('tr', { key: r.id, className: 'db-row',
          onClick: () => setExpanded(s => ({ ...s, [r.id]: !s[r.id] })),
          role: 'button',
          tabIndex: 0,
          'aria-expanded': !!expanded[r.id],
          'aria-label': `${expanded[r.id] ? 'Collapse' : 'Expand'} reported listing #${r.id} — ${r.itemName || 'unknown item'} (${r.reportCount} report${r.reportCount === 1 ? '' : 's'})`,
          onKeyDown: (e) => {
            const tag = (e.target?.tagName || '').toLowerCase();
            if (tag === 'button' || tag === 'a' || tag === 'input') return;
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setExpanded(s => ({ ...s, [r.id]: !s[r.id] }));
            }
          }
        },
          h('td', null,
            h('div', { className: 'db-name' }, r.itemName || '—'),
            h('div', { className: 'db-sub' }, '#' + r.id),
            r.tradeId && h('div', { className: 'cell-tags' },
              h('span', { className: 'tag tag-bad' }, `Sold · trade #${r.tradeId} still open`))
          ),
          h('td', { 'data-label': 'Seller', className: 'db-mono cell-name' }, r.sellerName || '#' + (r.sellerUserId || '?')),
          h('td', { 'data-label': 'Price', className: 'right db-mono accent' }, fmt(r.price)),
          h('td', { 'data-label': 'Reports', className: 'right' },
            h('span', {
              className: r.reportCount >= 3 ? 'tag tag-bad' : 'tag tag-warn'
            }, r.reportCount + (r.distinctReporters > 1 ? ` from ${r.distinctReporters} users` : ''))
          ),
          h('td', { 'data-label': 'Top reasons', className: 'cell-sub' },
            // Two reporters picking the same reason read as "SCAM · SCAM".
            [...new Set(r.topReasons || [])].slice(0, 2).join(' · ')
          ),
          h('td', { 'data-label': 'Last', className: 'right cell-sub' },
            r.lastReportedAt ? timeAgo(r.lastReportedAt) : '—'
          ),
          h('td', { className: 'right' },
            h('div', { className: 'row-actions', onClick: e => e.stopPropagation() },
              h('a', {
                className: 'btn btn-ghost btn-sm',
                href: `/item/${r.itemId}`, target: '_blank', rel: 'noopener noreferrer'
              }, 'View ', h(LineIcon, { name: 'external' })),
              h('button', {
                className: 'btn btn-ghost btn-sm',
                disabled: busy,
                'aria-haspopup': 'dialog',
                'aria-expanded': !!(actionDraft && actionDraft.kind === 'dismiss' && actionDraft.row.id === r.id),
                onClick: () => setActionDraft(
                  actionDraft && actionDraft.kind === 'dismiss' && actionDraft.row.id === r.id
                    ? null
                    : { kind: 'dismiss', row: r }),
                // Every row's buttons otherwise read the same to a screen reader.
                'aria-label': `Dismiss reports on listing #${r.id} — ${r.itemName || 'unknown item'}`,
                title: 'Mark reviewed — keep the listing, clear the reports'
              }, 'Dismiss'),
              // Already sold: it can't be removed, the sale has to be settled.
              r.tradeId ? h('a', {
                className: 'btn btn-accent btn-sm',
                href: `/admin?tab=trades&state=${encodeURIComponent(r.tradeState || 'ALL')}`,
                'aria-label': `Open the trades queue for trade #${r.tradeId}`
              }, 'Trades') : h('button', {
                className: 'btn btn-danger btn-sm',
                disabled: busy,
                'aria-haspopup': 'dialog',
                'aria-expanded': !!(actionDraft && actionDraft.kind === 'remove' && actionDraft.row.id === r.id),
                onClick: () => setActionDraft(
                  actionDraft && actionDraft.kind === 'remove' && actionDraft.row.id === r.id
                    ? null
                    : { kind: 'remove', row: r }),
                'aria-label': `Remove listing #${r.id} — ${r.itemName || 'unknown item'}`
              }, 'Remove')
            )
          )
        ),
        expanded[r.id] && (r.recentNotes || []).length > 0 && h('tr', { key: r.id + '-notes' },
          h('td', { colSpan: 7, className: 'expand-cell' },
            // Pinned to the visible part of the sideways-scrolling table on a
            // phone, like the staff trade chat, so long notes wrap in view.
            h('div', { className: 'expand-body' },
            h('div', { className: 'staff-h' }, 'Recent reports'),
            (r.recentNotes || []).map((n, i) => h('div', { key: i, className: 'staff-row' },
              h('strong', null, n.reason),
              n.note && h('span', { className: 'is-muted' }, '— ', h('span', { dir: 'auto' }, n.note)),
              h('span', { className: 'is-muted' }, '· ' + timeAgo(n.at))
            )))
          )
        )
      ]).flat())
    ));
  })();
  return h('div', null, finder, queue,
    actionDraft && h('div', { className: 'staff-block' },
      h(ReasonDrawer, {
        // Key on kind + row so switching the drawer to a different
        // listing (clicking another row's Remove/Dismiss while the
        // drawer is open) remounts it — otherwise ReasonDrawer keeps
        // the first row's textarea text (its useState only seeds on
        // mount) and the reason composed for #A submits against #B.
        key: actionDraft.kind + ':' + actionDraft.row.id,
        title: actionDraft.kind === 'remove'
          ? `Remove listing #${actionDraft.row.id} — ${actionDraft.row.itemName}`
          : `Dismiss ${actionDraft.row.reportCount} report${actionDraft.row.reportCount === 1 ? '' : 's'} on #${actionDraft.row.id}`,
        hint: actionDraft.kind === 'remove'
          ? 'It leaves the market and no money moves. The seller gets the item back and sees this reason in a notification. Logged in the audit trail.'
          : 'Logged for audit. Keeps the listing live, clears the report queue.',
        initial: actionDraft.kind === 'remove'
          ? (actionDraft.row.topReasons?.[0] || 'Policy violation')
          : 'No policy violation',
        cta: actionDraft.kind === 'remove' ? 'Remove listing' : 'Dismiss reports',
        busy,
        onCancel: () => setActionDraft(null),
        onSubmit: submitReportAction
      })
    )
  );
}

function AdminAnnouncementsTab() {
  // null until the first load answers, so the history doesn't read
  // "No announcements yet." while it is still loading.
  const [rows, setRows]       = useState(null);
  const [message, setMessage] = useState('');
  const [severity, setSeverity] = useState('INFO');
  const [hours, setHours]     = useState('');
  const [busy, setBusy]       = useState(false);
  const [err, setErr]         = useState('');
  // Batch 566 — broadcast notification form state.
  const [bcTitle, setBcTitle] = useState('');
  const [bcBody, setBcBody]   = useState('');
  const [bcPath, setBcPath]   = useState('');
  const [bcBusy, setBcBusy]   = useState(false);
  const [bcMsg, setBcMsg]     = useState(null);
  // A failed load is not "No announcements yet." — a live banner may exist.
  const [loadErr, setLoadErr] = useState(false);
  // Banner ids with a Stop in flight (double-click latch).
  const stopBusyRef = React.useRef(new Set());
  // A stopped banner's row (and the focused Stop with it) leaves LIVE NOW;
  // focus then moves to the next Stop, or the message box.
  const liveListRef = React.useRef(null);
  const messageRef = React.useRef(null);
  const refocusStopRef = React.useRef(false);
  useEffect(() => {
    if (!refocusStopRef.current) return;
    refocusStopRef.current = false;
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return;
    (liveListRef.current?.querySelector('button') || messageRef.current)?.focus();
  }, [rows]);
  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/admin/announcements', { credentials: 'same-origin' });
      if (r.ok) { setRows(await r.json()); setLoadErr(false); } else setLoadErr(true);
    } catch (_) { setLoadErr(true); }
  }, []);
  useEffect(() => { load(); }, [load]);
  const create = async () => {
    // Post banner stays focusable while posting (aria-disabled), so ignore
    // clicks while busy or with no message here.
    if (busy || !message.trim()) return;
    setErr(''); setBusy(true);
    try {
      const csrf = (document.cookie.match(/sbox_csrf=([^;]+)/) || [])[1];
      const body = { message, severity };
      // "0" (or junk) is no expiry, not "expire now": that posted a banner
      // nobody ever saw while the toast said it auto-expires in 0h.
      const expHours = parseFloat(hours) > 0 ? parseFloat(hours) : 0;
      if (expHours) body.expiresAt = Date.now() + expHours * 3600_000;
      const r = await fetch('/api/admin/announcements', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json',
                   ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}) },
        body: JSON.stringify(body)
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setErr(j.message || `HTTP ${r.status}`); return;
      }
      setMessage(''); setHours('');
      await load();
      window.dispatchEvent(new Event('sb:announcement-changed'));
      // Pre-fix: silent on success — form cleared, list refreshed, but
      // no confirmation that the banner went live sitewide. Staff with
      // multiple similar entries had to scroll the list to confirm the
      // post landed. Surface a toast so the action reads as real.
      try {
        window.dispatchEvent(new CustomEvent('sb:toast', { detail: {
          text: expHours
            ? `Banner posted — auto-expires in ${expHours}h.`
            : 'Banner posted — live sitewide until manually deactivated.',
          kind: 'ok'
        }}));
      } catch (_) {}
    } catch (_) {
      setErr('Could not reach the server, so we do not know if the banner was posted. Check the list below before you post it again.');
      await load();
    } finally { setBusy(false); }
  };
  const deactivate = async (id) => {
    if (stopBusyRef.current.has(id)) return;
    stopBusyRef.current.add(id);
    refocusStopRef.current = true;
    try { await deactivateOnce(id); } finally {
      stopBusyRef.current.delete(id);
      window.dispatchEvent(new Event('sb:announcement-changed'));
    }
  };
  const deactivateOnce = async (id) => {
    const csrf = (document.cookie.match(/sbox_csrf=([^;]+)/) || [])[1];
    try {
      const r = await fetch(`/api/admin/announcements/${id}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}
      });
      if (!r.ok) {
        // Pre-fix: bare fetch with no status check. A 401/403/500 left
        // the row visible AND `await load()` repainted it identically
        // — staff thought the banner was gone when it was still live
        // sitewide. Surface a real toast so the failure is obvious.
        const j = await r.json().catch(() => ({}));
        try {
          window.dispatchEvent(new CustomEvent('sb:toast', { detail: {
            text: `Could not deactivate banner — ${j.message || j.error || `HTTP ${r.status}`}`,
            kind: 'err'
          }}));
        } catch (_) {}
      } else {
        try {
          window.dispatchEvent(new CustomEvent('sb:toast', { detail: {
            text: 'Banner deactivated — no longer shown sitewide.',
            kind: 'ok'
          }}));
        } catch (_) {}
      }
    } catch (e) {
      try {
        window.dispatchEvent(new CustomEvent('sb:toast', { detail: {
          text: 'Could not reach the server — banner was not deactivated.',
          kind: 'err'
        }}));
      } catch (_) {}
    }
    await load();
  };
  const live = (rows || []).filter(r => r.active && (!r.expiresAt || r.expiresAt > Date.now()));
  return h('div', { className: 'admin-tab-content' },
    h('div', { className: 'staff-section' },
      h('div', { className: 'staff-h' }, 'Post sitewide banner'),
      h('textarea', {
        ref: messageRef,
        value: message,
        readOnly: busy,
        onChange: e => setMessage(e.target.value),
        maxLength: 500,
        'aria-label': 'Banner message',
        placeholder: 'Message (3–500 chars). HTML tags are stripped server-side.'
      }),
      h('div', { className: 'staff-bar' },
        h('select', {
          value: severity,
          'aria-label': 'Banner severity',
          onChange: e => setSeverity(e.target.value)
        },
          h('option', { value: 'INFO' }, 'INFO — blue'),
          h('option', { value: 'WARN' }, 'WARN — amber'),
          h('option', { value: 'CRITICAL' }, 'CRITICAL — red')
        ),
        // One label, so the words and the box wrap together on a phone.
        h('label', { className: 'settings-label' }, 'Auto-expire in hours ', h('input', {
          type: 'number',
          step: '0.5',
          min: '0',
          'aria-label': 'Auto-expire in hours',
          placeholder: 'Blank = manual',
          value: hours,
          onChange: e => setHours(e.target.value),
          className: 'staff-narrow'
        })),
        h('button', {
          className: 'btn btn-accent',
          // aria-disabled, not disabled: disabling the focused button while
          // posting (and once the box clears) dropped focus to the page.
          'aria-disabled': (busy || !message.trim()) || undefined,
          onClick: create
        }, busy ? 'Posting…' : 'Post banner')
      ),
      err && h('div', { className: 'wallet-error', role: 'alert' }, err)
    ),
    // Batch 566 — broadcast notification form. Fan-out: one bell-row per
    // active user. Distinct from banner (which is a site-wide static
    // strip) — use this for things users should SEE when they next
    // open the site (new feature launch, policy update) instead of
    // passively scrolling past.
    h('div', { className: 'staff-section' },
      h('div', { className: 'staff-h' }, 'Broadcast notification'),
      h('div', { className: 'staff-note' },
        'Pushes one bell-icon notification to every non-banned user. Use for feature launches or TOS updates — for transient ops notices use the banner above instead.'),
      h('input', {
        className: 'price-input',
        'aria-label': 'Broadcast title',
        placeholder: 'Title (required, max 120 chars)',
        value: bcTitle,
        maxLength: 120,
        onChange: e => setBcTitle(e.target.value)
      }),
      h('textarea', {
        value: bcBody,
        onChange: e => setBcBody(e.target.value),
        maxLength: 500,
        'aria-label': 'Broadcast body',
        placeholder: 'Body (optional, max 500 chars) — shown under the title in the bell dropdown.'
      }),
      h('input', {
        className: 'price-input',
        'aria-label': 'Deep-link path',
        placeholder: 'Deep-link path (optional, must start with /, e.g. /help)',
        value: bcPath,
        maxLength: 200,
        onChange: e => setBcPath(e.target.value)
      }),
      h('div', { className: 'staff-bar' },
        h('button', {
          className: 'btn btn-accent',
          // aria-disabled keeps focus on the button while it sends and once
          // the form clears; the click is ignored while busy or untitled.
          'aria-disabled': (bcBusy || !bcTitle.trim()) || undefined,
          onClick: async () => {
            if (bcBusy || !bcTitle.trim()) return;
            if (!await askConfirm({
              title: `Send "${bcTitle.trim()}" to every active user?`, body: "This fans out one notification per user and can't be undone.",
              confirmLabel: 'Send to everyone', cancelLabel: 'Keep editing', danger: true
            })) return;
            setBcBusy(true); setBcMsg(null);
            try {
              const { adminBroadcast } = await import('./api.js');
              const res = await adminBroadcast(bcTitle.trim(), bcBody.trim(), bcPath.trim());
              if (res && (res.error || res.code)) {
                setBcMsg({ ok: false, text: res.message || res.error || 'Broadcast failed' });
                return;
              }
              setBcMsg({ ok: true, text: `Sent to ${res.sent} user${res.sent === 1 ? '' : 's'}.` });
              setBcTitle(''); setBcBody(''); setBcPath('');
            } finally { setBcBusy(false); }
          }
        }, bcBusy ? 'Broadcasting…' : 'Send broadcast'),
        bcMsg && h('span', {
          role: bcMsg.ok ? 'status' : 'alert',
          className: bcMsg.ok ? 'is-ok' : 'is-bad'
        }, bcMsg.text)
      )
    ),
    live.length > 0 && h('div', { ref: liveListRef, className: 'staff-section staff-live' },
      h('div', { className: 'staff-h' }, 'Live now'),
      live.map(r => h('div', { key: r.id, className: 'staff-row' },
        h(SeverityChip, { severity: r.severity }),
        h('span', { className: 'staff-grow' }, r.message),
        r.expiresAt && h('span', { className: 'cell-sub' }, (() => {
          // timeAgo() is PAST-only — feeding it a future expiry rendered every
          // live banner as "ends Just now". Forward-relative instead. (audit P3)
          const d = Number(r.expiresAt) - Date.now();
          if (!(d > 0)) return 'ending now';
          const hh = Math.floor(d / 3600000), mm = Math.floor((d % 3600000) / 60000);
          return hh > 0 ? `ends in ${hh}h ${mm}m` : `ends in ${mm}m`;
        })()),
        h('button', { className: 'btn btn-danger btn-sm', 'aria-label': `Stop banner: ${r.message}`, onClick: () => deactivate(r.id) }, 'Stop')
      ))
    ),
    h('div', { className: 'staff-h staff-block' }, 'History'),
    loadErr
      ? h('div', { className: 'wallet-error', role: 'alert' }, 'Couldn’t load announcements. ',
          h('button', { className: 'btn btn-sm', onClick: load }, 'Retry'))
      : rows === null
      ? h('div', { className: 'spinner' })
      : rows.length === 0
      ? h('div', { className: 'staff-note' }, 'No announcements yet.')
      : rows.map(r => h('div', {
          key: r.id,
          className: 'staff-row' + (r.active && (!r.expiresAt || r.expiresAt > Date.now()) ? '' : ' is-past')
        },
          h(SeverityChip, { severity: r.severity }),
          h('span', { className: 'staff-grow' }, r.message),
          h('span', { className: 'cell-sub' }, timeAgo(r.createdAt))
        ))
  );
}

function SeverityChip({ severity }) {
  const s = (severity || 'INFO').toUpperCase();
  // The announcement form posts `WARN` and AnnouncementService stores it
  // verbatim (ALLOWED_SEVERITY = INFO/WARN/CRITICAL). Key on `WARN` so a
  // WARN-severity banner gets the amber chip — previously the only key
  // was `WARNING`, so every WARN row fell through to the grey default.
  // `WARNING` kept as an alias in case any legacy row stored the long form.
  const cfg = {
    INFO:    { tone: 'tag tag-info', label: 'INFO' },
    WARN:    { tone: 'tag tag-warn', label: 'WARN' },
    WARNING: { tone: 'tag tag-warn', label: 'WARN' },
    CRITICAL:{ tone: 'tag tag-bad',  label: 'CRIT' }
  }[s] || { tone: 'tag', label: s };
  return h('span', { className: cfg.tone }, cfg.label);
}

// Fraud-signals triage — read-only rollup of the last 24h of audit rows.
// Groups suspicious patterns by severity so an admin can scan HIGH rows
// first and dismiss LOW noise. No write actions; the admin still makes
// ban/unban decisions manually from the Users tab.
// Batch 700 — admin fraud-triage: look up an API key by prefix and
// see the owner + label + scope + revoked state + last-used. Ops
// person pastes from a log line, gets the user id in one click.
function ApiKeyLookupPanel() {
  const [q, setQ] = useState('');
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const [searched, setSearched] = useState(false);
  const [lookupErr, setLookupErr] = useState(false);
  const doLookup = async () => {
    const prefix = (q || '').trim();
    if (prefix.length < 3) return;
    setBusy(true);
    try {
      const data = await adminApiKeyLookup(prefix);
      setLookupErr(data == null);
      setRows(data || []);
      setSearched(true);
    } finally { setBusy(false); }
  };
  return h('div', { className: 'admin-card' },
    h('div', { className: 'admin-card-title' }, 'API key lookup'),
    h('div', { className: 'admin-card-note' },
      'Paste a prefix fragment from a log line (e.g. ',
      h('code', null, 'sbx_live_abc12'),
      ') to identify the owner. Supports prefix matching — a truncated log line still resolves.'),
    h('div', { className: 'staff-bar' },
      h('input', {
        className: 'price-input staff-grow',
        placeholder: 'sbx_live_…',
        'aria-label': 'API key prefix',
        value: q,
        onChange: e => setQ(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter') doLookup(); }
      }),
      h('button', {
        className: 'btn btn-accent btn-sm',
        // aria-disabled keeps focus on the button while it searches; the click is ignored while busy.
        onClick: () => { if (!busy) doLookup(); },
        'aria-disabled': busy || undefined,
        disabled: (q || '').trim().length < 3
      }, busy ? 'Searching…' : 'Lookup')
    ),
    searched && lookupErr && h('div', { className: 'wallet-error', role: 'alert' },
      "Lookup failed, so we can't say whether a key matches. ",
      h('button', { className: 'btn btn-sm', 'aria-disabled': busy || undefined, onClick: () => { if (!busy) doLookup(); } }, 'Retry')),
    searched && !lookupErr && rows.length === 0 && h('div', {
      className: 'staff-note'
    }, 'No matching API keys. Check the prefix — search requires ≥ 3 chars.'),
    rows.length > 0 && h('table', { className: 'db-table' },
      h('thead', null, h('tr', null,
        h('th', null, 'ID'),
        h('th', null, 'Owner'),
        h('th', null, 'Label'),
        h('th', null, 'Scope'),
        h('th', null, 'Prefix'),
        h('th', null, 'Status'),
        h('th', null, 'Last Used'))),
      h('tbody', null, rows.map(k => h('tr', { key: k.id, className: 'db-row' },
        h('td', { className: 'db-rank' }, '#' + k.id),
        h('td', { 'data-label': 'Owner' }, h('button', {
          type: 'button',
          // The link previously dead-ended (just preventDefault) and the
          // accent-blue underline made it look navigable. Copy the user id
          // to clipboard so an admin can paste it straight into the Users
          // tab search without re-typing from the row.
          onClick: async (e) => {
            e.preventDefault();
            // Pre-fix: clipboard.writeText was called blindly on a
            // possibly-undefined navigator.clipboard, so on insecure
            // contexts / blocked permissions it threw and the catch
            // surfaced a half-useful "User #42" toast without putting
            // anything on the clipboard. Now: copy-box fallback when
            // the API is missing so admins can always copy by hand.
            try {
              if (navigator.clipboard?.writeText) {
                await navigator.clipboard.writeText(String(k.userId));
                toast(`User #${k.userId} copied to clipboard`, 'ok');
              } else {
                askCopy('Copy this user id', String(k.userId));
              }
            } catch (_) {
              askCopy('Copy this user id', String(k.userId));
            }
          },
          className: 'staff-link',
          title: 'Copy user id ' + k.userId + ' to clipboard'
        }, 'user #' + k.userId)),
        h('td', { 'data-label': 'Label' }, k.label || '—'),
        h('td', { 'data-label': 'Scope' }, h('span', {
          className: k.scope === 'RO' ? 'tag' : 'tag tag-warn'
        }, k.scope || 'RW')),
        h('td', { 'data-label': 'Prefix', className: 'db-mono' }, k.publicPrefix + '…'),
        h('td', { 'data-label': 'Status' }, k.revoked
          ? h('span', { className: 'tag tag-bad' }, 'REVOKED')
          : h('span', { className: 'is-ok' }, 'ACTIVE')),
        h('td', { 'data-label': 'Last Used', className: 'cell-sub' },
          k.lastUsedAt ? timeAgo(k.lastUsedAt) : 'Never')
      )))
    )
  );
}

function AdminFraudTab() {
  const [rows, setRows]   = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // "Reviewed" signal ids live in localStorage on the admin's browser —
  // the FraudAnalysis surface is read-only aggregate over the audit log,
  // so there's no server-side row to mark. Gives individual admins a
  // way to dismiss signals they've already triaged without polluting
  // the shared view for everyone else.
  const [reviewed, setReviewed] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem('sb_fraud_reviewed') || '[]')); }
    catch { return new Set(); }
  });
  const [showReviewed, setShowReviewed] = useState(false);
  // Auto-refresh toggle — off by default so admins who open the tab to
  // triage a specific signal don't have the list re-shuffle under them.
  // When on, the rollup re-fetches every 60 seconds so long-running ops
  // sessions see new HIGH-severity signals without manual refresh.
  const [autoRefresh, setAutoRefresh] = useState(false);
  const rowKey = (r) => `${r.type}|${r.userId || ''}|${r.ip || ''}|${r.createdAt || ''}`;
  const markReviewed = (r) => {
    const key = rowKey(r);
    const next = new Set(reviewed);
    if (next.has(key)) next.delete(key); else next.add(key);
    setReviewed(next);
    try { localStorage.setItem('sb_fraud_reviewed', JSON.stringify([...next])); } catch (_) {}
  };
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try {
      const r = await adminFraudSignals();
      if (!Array.isArray(r)) throw new Error('Fraud signals failed to load; this is not an all-clear.');
      setRows(r);
    } catch (e) { setError(e?.message || 'Failed to load'); }
    finally { setLoading(false); }
  }, []);
  // Guard the initial load + autoRefresh tick with an `alive` flag so
  // closing the modal mid-fetch doesn't fire setRows/setLoading on an
  // unmounted component (React warns + we drop the in-flight result on
  // the floor anyway).
  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true); setError('');
      try {
        const r = await adminFraudSignals();
        if (!Array.isArray(r)) throw new Error('Fraud signals failed to load; this is not an all-clear.');
        if (alive) setRows(r);
      } catch (e) { if (alive) setError(e?.message || 'Failed to load'); }
      finally { if (alive) setLoading(false); }
    })();
    return () => { alive = false; };
  }, []);
  // Live-refresh loop — only runs when autoRefresh is on. 60 seconds
  // balances "see new signals quickly" against "don't hammer the
  // audit-log rollup query" (it scans the last 24h window).
  useEffect(() => {
    if (!autoRefresh) return;
    let alive = true;
    const tick = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const r = await adminFraudSignals();
        // A failed background tick keeps the rows already shown.
        if (alive && Array.isArray(r)) setRows(r);
      } catch (_) {}
    };
    const id = setInterval(tick, 60_000);
    return () => { alive = false; clearInterval(id); };
  }, [autoRefresh]);

  const sevClass = (s) => s === 'HIGH' ? 'sev-high' : s === 'MED' ? 'sev-med' : 'sev-low';
  const visible = showReviewed ? rows : rows.filter(r => !reviewed.has(rowKey(r)));
  const hiddenCount = rows.length - visible.length;

  return h('div', { className: 'admin-tab-content' },
    // Batch 700 — API-key lookup helper. Paste a prefix from a log
    // line, get back every matching key with the owner id, label,
    // scope, revoked-flag, and last-used timestamp. Sits on the
    // Fraud tab because that's where an ops person is already when
    // they spot a suspicious log line.
    h(ApiKeyLookupPanel, null),
    h('div', { className: 'admin-card' },
      h('div', { className: 'admin-card-title' }, 'Fraud Signals (last 24h)'),
      h('div', { className: 'admin-card-note' },
        "Rolled up from the audit log. These are patterns worth investigating — " +
        "not guaranteed fraud. Mark a row reviewed to hide it from your queue; " +
        "other admins keep seeing it until they review too."),
      h('div', { className: 'staff-bar' },
        h('button', {
          className: 'btn btn-ghost btn-sm',
          // aria-disabled keeps focus on the button while it reloads; the click is ignored meanwhile.
          onClick: () => { if (!loading) load(); }, 'aria-disabled': loading || undefined
        }, loading ? 'Loading…' : 'Refresh'),
        // Batch 588 — CSV export for quarterly reporting / ops archive.
        // Same as the withdrawals/trades/tickets CSVs pattern. Signals
        // are computed on-demand so the CSV is a point-in-time snapshot.
        h('a', {
          className: 'btn btn-ghost btn-sm',
          href: '/api/admin/fraud.csv',
          title: 'Export the current fraud-signal rollup as CSV'
        }, 'CSV'),
        h('label', {
          className: 'staff-check',
          title: 'Auto-refresh the rollup every 60 seconds while this tab is visible'
        },
          h('input', {
            type: 'checkbox',
            checked: autoRefresh,
            onChange: e => setAutoRefresh(e.target.checked)
          }),
          autoRefresh ? 'Auto-refreshing' : 'Auto-refresh'
        ),
        hiddenCount > 0 && h('button', {
          className: `wallet-tx-filter-chip ${showReviewed ? 'active' : ''}`,
          'aria-pressed': showReviewed,
          onClick: () => setShowReviewed(v => !v)
        }, showReviewed ? 'Hide reviewed' : `Show ${hiddenCount} reviewed`)
      ),
      error && h('div', { className: 'admin-error', role: 'alert' }, error),
      !loading && !error && rows.length === 0 && h('div', { className: 'empty-inline' },
        'No suspicious patterns detected in the last 24 hours.'),
      !loading && rows.length > 0 && visible.length === 0 && h('div', { className: 'empty-inline' },
        'You\'ve reviewed every signal in the current window.'),
      visible.length > 0 && h('div', { className: 'fraud-list' },
        visible.map((r, i) => {
          const key = rowKey(r);
          const isReviewed = reviewed.has(key);
          return h('div', {
            key: key + ':' + i,
            className: `fraud-row ${sevClass(r.severity)}${isReviewed ? ' reviewed' : ''}`
          },
            h('div', { className: 'fraud-sev' },
              h('span', { className: `sev-dot ${sevClass(r.severity)}` }),
              ' ', r.severity),
            h('div', { className: 'fraud-body' },
              h('div', { className: 'fraud-type' }, r.type),
              h('div', { className: 'fraud-summary' }, r.summary),
              r.ip && h('div', { className: 'fraud-meta' }, 'IP: ', r.ip),
              r.userId && h('div', { className: 'fraud-meta' },
                'User: ',
                // Clickable — deep-links to /admin?tab=audit&subject=<id>
                // so the investigator can see the user's full audit tail
                // without hunting through the Users tab. The Audit tab
                // reads `subject` from the URL on mount (added in the
                // same batch) and pre-fills the filter.
                h('a', {
                  href: `/admin?tab=audit&subject=${r.userId}`,
                  className: 'staff-link',
                  title: 'Open the audit-log tail for this user'
                }, r.userName || `#${r.userId}`)
              ),
            ),
            h('div', { className: 'fraud-time' },
              r.createdAt ? timeAgo(r.createdAt) : '',
              h('button', {
                className: 'btn btn-ghost btn-sm',
                onClick: (e) => {
                  // Marking hides the row (and its button); move focus to the next
                  // row's button, or to the "Show N reviewed" chip when none is left.
                  const hides = !showReviewed && !isReviewed;
                  const list = e.currentTarget.closest('.fraud-list');
                  const card = list && list.closest('.admin-card');
                  markReviewed(r);
                  if (hides) requestAnimationFrame(() => {
                    const btns = list && list.isConnected ? list.querySelectorAll('.fraud-time button') : [];
                    (btns[Math.min(i, btns.length - 1)] || card?.querySelector('.wallet-tx-filter-chip'))?.focus();
                  });
                },
                title: isReviewed ? 'Move back to queue' : 'Mark reviewed (hides from your queue)'
              }, isReviewed ? 'Reopen' : 'Reviewed')
            )
          );
        })
      )
    )
  );
}

// Chargeback queue (batch 462). Every DEPOSIT transaction Stripe has
// flagged as DISPUTED via `charge.dispute.created`. Admin actions live
// in the existing user/wallet panels — this tab is the inbox that says
// "go look at user #42 because their bank just clawed back $200".
function AdminDisputesTab() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [actionDraft, setActionDraft] = useState(null);
  const [actionBusy, setActionBusy]   = useState(false);
  const load = useCallback(async () => {
    setLoading(true); setErr('');
    try {
      const { adminDisputes } = await import('./api.js');
      const r = await adminDisputes();
      if (!Array.isArray(r)) throw new Error('Disputes failed to load; this is not an empty queue.');
      setRows(r);
    } catch (e) { setErr(e?.message || 'Failed to load'); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const submitDisputeAction = async (reason) => {
    if (!actionDraft || actionBusy) return;
    const { kind, row } = actionDraft;
    setActionBusy(true);
    try {
      if (kind === 'clear') {
        const { adminClearDispute } = await import('./api.js');
        const res = await adminClearDispute(row.id, reason);
        if (res && (res.error || res.code)) {
          toast(res.message || res.error || 'Could not clear dispute', 'err');
          return;
        }
        toast(`Dispute #${row.id} cleared — withdrawal hold lifted.`);
      } else if (kind === 'freeze') {
        const res = await adminFreezeWallet(row.userId, reason);
        if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
        toast(res.noChange
          ? 'Already frozen.'
          : `Wallet frozen for ${row.userDisplayName || ('#' + row.userId)}`);
      }
      setActionDraft(null);
      load();
      refreshCounts();
    } finally { setActionBusy(false); }
  };
  return h('div', { className: 'admin-tab-content' },
    h('div', { className: 'admin-card' },
      h('div', { className: 'admin-card-title' }, 'Stripe Chargebacks'),
      h('div', { className: 'admin-card-note' },
        "Card payments a user's bank is taking back. Look at the user, freeze the wallet if the money is still in it, " +
        "and answer the dispute in the Stripe dashboard. To take the credit back, open Users and press Wallet."),
      h('div', { className: 'staff-bar' },
        h('button', {
          className: 'btn btn-ghost btn-sm', 
          // aria-disabled keeps focus on the button while it reloads; clicks are ignored meanwhile.
          onClick: () => { if (!loading) load(); }, 'aria-disabled': loading || undefined
        }, loading ? 'Loading…' : 'Refresh'),
        // Batch 578 — CSV export of the dispute queue for quarterly
        // reconciliation against Stripe dashboard exports.
        h('a', {
          className: 'btn btn-ghost btn-sm',
          href: '/api/admin/disputes.csv',
          title: 'Export the active-disputes queue as CSV'
        }, 'CSV')
      ),
      err && h('div', { className: 'admin-error', role: 'alert' }, err),
      !loading && !err && rows.length === 0 && h('div', { className: 'empty-inline' },
        'No active chargebacks. The webhook will populate this list when one fires.'),
      rows.length > 0 && h('table', { className: 'db-table staff-block' },
        h('thead', null, h('tr', null,
          h('th', null, 'Tx'),
          h('th', null, 'User'),
          h('th', { className: 'right' }, 'Amount'),
          h('th', null, 'Signals'),
          h('th', null, 'When'),
          h('th', null, 'Note'),
          h('th', null, 'Action')
        )),
        h('tbody', null,
          rows.map(r => h('tr', { key: r.id, className: 'db-row' },
            h('td', { className: 'db-mono' }, '#' + r.id),
            h('td', { 'data-label': 'User' },
              r.userDisplayName || ('user_' + r.userId),
              r.userBanned && h('span', {
                className: 'tag tag-bad'
              }, 'BANNED')
            ),
            h('td', { 'data-label': 'Amount', className: 'right db-mono accent' }, fmt(r.amount)),
            // Fraud-signal chips on disputes (batch 515). Same visual
            // pattern as the withdrawal queue — helps staff spot
            // repeat chargeback-offenders + fresh-account abuse.
            h('td', { 'data-label': 'Signals', className: 'cell-tags' }, (() => {
              const chips = [];
              if (r.userCreatedAt) {
                const ageDays = Math.floor((Date.now() - r.userCreatedAt) / 86400000);
                const young = ageDays < 7;
                chips.push(h('span', {
                  key: 'age',
                  title: 'Account age',
                  className: young ? 'tag tag-warn' : 'tag'
                }, (ageDays < 1 ? 'New today' : ageDays + 'd old')));
              }
              if ((r.lifetimeDisputes || 0) > 1) {
                chips.push(h('span', {
                  key: 'cb',
                  title: `${r.lifetimeDisputes} lifetime chargebacks — repeat offender`,
                  className: 'tag tag-bad'
                }, r.lifetimeDisputes + (r.lifetimeDisputes === 1 ? ' chargeback' : ' chargebacks')));
              }
              if (r.walletFrozen) {
                chips.push(h('span', {
                  key: 'frozen', title: 'Wallet frozen',
                  className: 'tag tag-info'
                }, 'Frozen'));
              }
              if (r.userEmailVerified === false) {
                chips.push(h('span', {
                  key: 'noemail', title: 'Email NOT verified',
                  className: 'tag tag-bad'
                }, 'Email unverified'));
              }
              return chips.length === 0
                ? h('span', { className: 'is-muted' }, '—')
                : chips;
            })()),
            h('td', { 'data-label': 'When' }, r.createdAt ? timeAgo(r.createdAt) : ''),
            h('td', { 'data-label': 'Note', className: 'cell-sub' }, r.description || '—'),
            h('td', { className: 'right' }, h('div', { className: 'row-actions' },
              // Clear-dispute (batch 467). Flips the row back to
              // COMPLETED so the user's withdrawal hold lifts. Used
              // when the cardholder dropped the dispute or we won it
              // via Stripe. Confirms before firing — destructive in
              // the sense that it un-blocks money movement.
              h('button', {
                className: 'btn btn-ghost btn-sm',
                title: 'Mark this dispute resolved — lifts the withdrawal hold for the user',
                'aria-haspopup': 'dialog',
                'aria-expanded': !!(actionDraft && actionDraft.kind === 'clear' && actionDraft.row.id === r.id),
                onClick: () => setActionDraft(
                  actionDraft && actionDraft.kind === 'clear' && actionDraft.row.id === r.id
                    ? null
                    : { kind: 'clear', row: r })
              }, 'Clear hold'),
              // Inline Freeze (batch 515). Lets staff freeze the wallet
              // directly from the dispute queue — one click instead of
              // bouncing to the Users tab + opening the detail drawer.
              // Disabled when already frozen or when we don't have the
              // owner user id (shouldn't happen but belt-and-braces).
              r.userId && !r.walletFrozen && h('button', {
                className: 'btn btn-ghost btn-sm',
                title: 'Freeze this wallet: no deposits, withdrawals or buying. Their listings keep selling.',
                'aria-haspopup': 'dialog',
                'aria-expanded': !!(actionDraft && actionDraft.kind === 'freeze' && actionDraft.row.id === r.id),
                onClick: () => setActionDraft(
                  actionDraft && actionDraft.kind === 'freeze' && actionDraft.row.id === r.id
                    ? null
                    : { kind: 'freeze', row: r })
              }, 'Freeze'))
            )
          ))
        )
      ),
      actionDraft && h('div', { className: 'staff-block' },
        h(ReasonDrawer, {
          // Remount when the drawer's target row/kind changes — see the
          // AdminReportedTab note. Without a key, the clear/freeze reason
          // composed for dispute #A leaks into the drawer for #B.
          key: actionDraft.kind + ':' + actionDraft.row.id,
          title: actionDraft.kind === 'clear'
            ? `Clear dispute #${actionDraft.row.id} — ${fmt(actionDraft.row.amount)}`
            : `Freeze wallet for ${actionDraft.row.userDisplayName || ('#' + actionDraft.row.userId)}`,
          hint: actionDraft.kind === 'clear'
            ? `${actionDraft.row.walletFrozen ? 'The wallet stays frozen, so nothing can be withdrawn until you unfreeze it.' : `${actionDraft.row.userDisplayName || 'The user'} can withdraw again.`} No money moves. Logged in the audit trail.`
            : [h('div', { key: 'r' }, 'Reason is shown to the user and logged in the audit trail.'), ...FREEZE_FACTS.split('\n\n').map(p => h('div', { key: p }, p))],
          initial: actionDraft.kind === 'clear'
            ? 'Stripe dispute resolved in our favour'
            : `Active chargeback #${actionDraft.row.id} under investigation`,
          cta: actionDraft.kind === 'clear' ? 'Clear dispute' : 'Freeze wallet',
          busy: actionBusy,
          onCancel: () => setActionDraft(null),
          onSubmit: submitDisputeAction
        })
      )
    )
  );
}

// Simulator: spawns fake listings + fake auctions for QA so the marketplace
// doesn't look empty while you're click-testing features. Every row is
// tagged "SIM · <handle>" so `Clear all` strips only simulated rows.
function AdminSimulatorTab() {
  const [count, setCount]     = useState(0);
  const [busy, setBusy]       = useState(false);
  // '' while the admin has cleared the field to type a new number; snapping
  // straight back to 20 turned Backspace-then-5 into "205" (clamped to 100).
  const [spawnInput, setSpawnN] = useState(20);
  const spawnN = spawnInput === '' ? 20 : spawnInput;
  const [toast, setToast]     = useState('');
  // The count failed to load: say so instead of "0 simulated" with Clear off.
  const [countErr, setCountErr] = useState(false);

  const reload = useCallback(async () => {
    let res = null;
    try { res = await adminCountSimulated(); } catch (e) {}
    if (res && typeof res.count === 'number') { setCount(res.count); setCountErr(false); }
    else setCountErr(true);
  }, []);
  useEffect(() => { reload(); }, [reload]);

  const runSpawn = async () => {
    setBusy(true); setToast('');
    try {
      const res = await adminSimulateListings(spawnN);
      if (res.code || res.error) { setToast(`Error: ${res.message || res.error}`); return; }
      setToast(`Spawned ${res.created} simulated listing${res.created === 1 ? '' : 's'}`);
      await reload();
    } finally { setBusy(false); }
  };
  const runClear = async () => {
    if (!await askConfirm({
      title: count === 1 ? 'Delete the 1 simulated listing?' : `Delete all ${count} simulated listings?`, body: 'Real listings are untouched.',
      confirmLabel: 'Delete simulated', cancelLabel: 'Keep them', danger: true
    })) return;
    setBusy(true); setToast('');
    try {
      const res = await adminClearSimulated();
      if (res.code || res.error) { setToast(`Error: ${res.message || res.error}`); return; }
      setToast(`Removed ${res.removed} simulated listings`);
      await reload();
    } finally { setBusy(false); }
  };
  const runSync = async () => {
    setBusy(true); setToast('');
    try {
      const res = await adminSyncScmm();
      if (res.error) { setToast(`Error: ${res.error}`); return; }
      setToast(`SCMM sync complete — ${res.imported || 0} items refreshed`);
    } finally { setBusy(false); }
  };

  return h('div', { className: 'admin-panel' },
    h('div', { className: 'admin-card' },
      h('div', { className: 'admin-card-title' }, 'Marketplace Simulator'),
      countErr
        ? h('div', { className: 'wallet-error', role: 'alert' }, "Couldn't load the simulated-listing count. ",
            h('button', { className: 'btn btn-sm', onClick: reload }, 'Retry'))
        : h('div', { className: 'admin-card-sub' },
            `${count} simulated listing${count === 1 ? '' : 's'} currently live. Real listings are never touched.`
          ),
      h('div', { className: 'admin-card-body' },
        h('div', { className: 'staff-bar' },
          h('label', { className: 'cell-sub' }, 'Count:'),
          h('input', {
            type: 'number', min: 1, max: 100, step: 1,
            'aria-label': 'Count',
            value: spawnInput,
            onChange: e => setSpawnN(e.target.value === '' ? '' : Math.max(1, Math.min(100, parseInt(e.target.value, 10) || 20))),
            onBlur: () => { if (spawnInput === '') setSpawnN(20); },
            className: 'staff-narrow'
          }),
          h('button', {
            className: 'btn btn-accent',
            disabled: busy,
            onClick: runSpawn
          }, busy ? 'Working…' : `Spawn ${spawnN} listing${spawnN === 1 ? '' : 's'}`),
          h('button', {
            className: 'btn btn-danger',
            disabled: busy || countErr || count === 0,
            onClick: runClear
          }, countErr ? 'Clear simulated' : `Clear ${count} simulated`),
          h('button', {
            className: 'btn btn-ghost',
            disabled: busy,
            onClick: runSync
          }, 'Re-sync SCMM catalogue')
        ),
        toast && h('div', {
          role: toast.startsWith('Error') ? 'alert' : 'status',
          className: 'staff-result ' + (toast.startsWith('Error') ? 'is-bad' : 'is-ok')
        }, toast),
        h('div', {
          className: 'staff-note'
        },
          'Each simulated listing picks a real catalogue item and applies a random price jitter so the grid looks lived-in.',
          h('br'), '~1 in 5 picks also spawns a 24h auction so you can smoke-test the bid flow.',
          h('br'), 'Rows are marked "SIM · <handle>" in the seller column and tagged "[SIMULATED]" in the description — safe to leave in place during QA, nuke with Clear before launch.'
        )
      )
    )
  );
}

function AdminTradesTab() {
  const [rows, setRows]     = useState(null);
  const [filter, setFilter] = useState(() => {
    try {
      const s = new URLSearchParams(window.location.search).get('state');
      return ['ALL','STUCK','PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM','VERIFIED','DISPUTED','CANCELLED'].includes(s) ? s : 'DISPUTED';
    } catch { return 'DISPUTED'; }
  });
  // An audit row links to one trade; it may be older than any list here.
  const [only, setOnly] = useState(() => {
    const id = new URLSearchParams(window.location.search).get('trade');
    return /^\d{1,18}$/.test(id || '') ? id : null;
  });
  // Typed: an item or a person. Pasted: a trade, listing or stall.
  const [find, setFind]     = useState('');
  const search = (v) => {
    // Find or Enter once a link has opened its trade: that trade stays.
    if (only && !v.trim()) return;
    const p = pasted(v);
    if (p.trade && !/listing/i.test(v)) { setOnly(p.trade); setFind(''); return; }
    setOnly(null); setFind(v);
  };
  const matches = (r) => {
    const p = pasted(find), q = p.user.toLowerCase();
    if (p.listing && (p.link || /listing/i.test(find))) return String(r.listingId) === p.listing;
    if (p.trade) return String(r.id) === p.trade;
    if (q[0] === '#') return ['#' + r.buyerUserId, '#' + r.sellerUserId].includes(q);
    return [r.itemName, r.buyerName, r.sellerName].some(x => (x || '').toLowerCase().includes(q));
  };
  const [busy, setBusy]     = useState(false);
  // Age sort toggle: oldest-first lets ops can attack the tail of the queue without
  // scrolling. Re-sorts client-side so we don't need a new endpoint.
  // Until it is pressed, the queues with work in them start at the longest wait.
  const [order, setOrder] = useState(null);
  const oldestFirst = order ?? (!only && !find && ['DISPUTED', 'STUCK'].includes(filter));
  // Per-trade chat expansion — admins often need to read the
  // counterparty thread when investigating a dispute. State: trade id
  // of the currently-open chat + loaded messages keyed by trade id.
  const [openChat, setOpenChat] = useState(null);
  const [chatThreads, setChatThreads] = useState({});
  // Force-action ReasonDrawer state (batch 908). Replaces two
  // window.prompt() calls for force-release + force-cancel. The reason
  // is logged to audit AND surfaced to the user via notification, so
  // the drawer is the right UX for composing it.
  const [actionDraft, setActionDraft] = useState(null);  // { kind: 'release'|'cancel', row }
  // null = the chat failed to load (shown as an error with Retry, never as
  // "No messages in this trade.").
  const loadChat = async (tradeId) => {
    setChatThreads(prev => ({ ...prev, [tradeId]: undefined }));
    const msgs = await fetchTradeMessagesOrNull(tradeId);
    setChatThreads(prev => ({ ...prev, [tradeId]: msgs }));
  };
  // A dispute is decided on this chat: show what is written while it is open.
  useLiveRead(async () => {
    const msgs = await fetchTradeMessagesOrNull(openChat);
    if (msgs) setChatThreads(prev => ({ ...prev, [openChat]: msgs }));
  }, openChat);
  const toggleChat = async (tradeId) => {
    if (openChat === tradeId) { setOpenChat(null); return; }
    setOpenChat(tradeId);
    await loadChat(tradeId);
  };
  const redactMessage = async (tradeId, msgId) => {
    if (!await askConfirm({
      title: `Redact message ${msgId}?`, body: `Its text is removed and both parties see "Message removed by moderators" in its place. The text can't be recovered.`,
      confirmLabel: 'Redact message', cancelLabel: 'Keep message', danger: true
    })) return;
    const res = await adminDeleteTradeMessage(msgId);
    if (res && (res.error || res.code)) { toast(res.message || res.error, 'err'); return; }
    const msgs = await fetchTradeMessagesOrNull(tradeId);
    if (msgs) setChatThreads(prev => ({ ...prev, [tradeId]: msgs }));
    // Pre-fix: silent on success — staff saw the row vanish from chat but
    // had no confirmation that the audit-log write landed. Surface a toast
    // so admin actions consistently report outcome.
    toast(`Message #${msgId} redacted from trade #${tradeId}.`, 'ok');
  };

  // Only the newest filter's reply may land; false = the load failed.
  const tradesReqId = React.useRef(0);
  const load = useCallback(async () => {
    const reqId = ++tradesReqId.current;
    setRows(null);
    const data = await adminTrades(only || find ? 'ALL' : filter, only);
    if (reqId !== tradesReqId.current) return;
    setRows(Array.isArray(data) ? data : false);
  }, [filter, only, !!find]);
  useEffect(() => { load(); }, [load]);

  // The trade moved while the drawer was open: show where it stands now and
  // keep the typed reason. Once it is settled there is nothing left to decide.
  const showMovedTrade = async (kind, id) => {
    const now = (await adminTrades('ALL', id))?.[0];
    if (!now || ['VERIFIED', 'CANCELLED'].includes(now.state)) { setActionDraft(null); await load(); return; }
    setRows(rs => Array.isArray(rs) ? rs.map(r => r.id === id ? now : r) : rs);
    setActionDraft({ kind, row: now });
  };
  const submitTradeAction = async (reason) => {
    if (!actionDraft || busy) return;
    const { kind, row } = actionDraft;
    setBusy(true);
    try {
      if (kind === 'release') {
        const res = await adminReleaseTrade(row.id, reason, row.state);
        if (res.code || res.error) { toast(res.message || res.error, 'err'); if (res.code === 'TRADE_CHANGED') await showMovedTrade(kind, row.id); return; }
        toast(`Trade #${row.id} force-released — seller paid out, both sides notified.`);
      } else {
        const res = await adminCancelTrade(row.id, reason, row.state);
        if (res.code || res.error) { toast(res.message || res.error, 'err'); if (res.code === 'TRADE_CHANGED') await showMovedTrade(kind, row.id); return; }
        toast(`Trade #${row.id} force-cancelled — ${row.protectionStatus === 'CLAIMED' ? 'the buyer was already refunded by Trade Protection' : 'buyer refunded'}, user notified.`);
      }
      setActionDraft(null);
      await load();
      refreshCounts();
    } finally { setBusy(false); }
  };

  const STATES = ['ALL','STUCK','PENDING_SELLER_ACCEPT','PENDING_SELLER_SEND','PENDING_BUYER_CONFIRM','VERIFIED','DISPUTED','CANCELLED'];

  // Effective rows — optionally reverse newest-first ordering. The
  // backend returns rows sorted by updatedAt DESC; flipping here gives
  // ops a "fix the oldest trade first" view.
  const found = rows && find.trim() && !only ? rows.filter(matches) : rows;
  const display = found && oldestFirst ? [...found].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0)) : found;
  const names = (r) => [r.buyerName || 'The buyer', r.sellerName || 'The seller'];

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-bar' },
      h('input', {
        className: 'price-input staff-grow', placeholder: 'Trade #, link, item, buyer or seller', 'aria-label': 'Find a trade by id, link, item, buyer or seller',
        value: find,
        // A pasted link opens at once; a typed number waits for Enter.
        onChange: e => { if (pasted(e.target.value).link) search(e.target.value); else { setOnly(null); setFind(e.target.value); } },
        onKeyDown: e => { if (e.key === 'Enter') search(find); }
      }),
      h('button', { className: 'btn btn-accent btn-sm', onClick: () => search(find) }, 'Find')),
    h('div', { className: 'staff-bar' },
      STATES.map(s => h('button', {
        key: s,
        className: `offer-tab ${!only && !find && filter === s ? 'active' : ''}`,
        'aria-pressed': !only && !find && filter === s,
        onClick: () => { setOnly(null); setFind(''); setOrder(null); setFilter(s); }
      }, sentence(s))),
      only && h('button', { className: 'wallet-tx-filter-chip active', onClick: () => setOnly(null), 'aria-label': `Showing trade #${only} only. Show the queue` }, `Trade #${only} `, h(LineIcon, { name: 'close', size: 12 })),
      h('div', { className: 'staff-end' }),
      h('button', {
        className: `wallet-tx-filter-chip ${oldestFirst ? 'active' : ''}`,
        'aria-pressed': oldestFirst,
        onClick: () => setOrder(!oldestFirst),
        title: oldestFirst ? 'Currently oldest-first — click to reset' : 'Sort oldest-first'
      }, arrow(oldestFirst), oldestFirst ? ' Oldest first' : ' Newest first'),
      // Batch 559 — CSV export honors the current state filter so the
      // download matches the visible queue. Server hard-caps at 5000
      // rows; a fuller history needs a tighter filter + re-download.
      h('a', {
        className: 'btn btn-ghost btn-sm',
        href: `/api/admin/trades.csv?state=${encodeURIComponent(filter)}`,
        title: `Export the ${filter.toLowerCase()} trades queue as a CSV`
      }, 'CSV')
    ),
    display === null
      ? h('div', { className: 'spinner' })
      : display === false
        ? h('div', { className: 'wallet-error', role: 'alert' }, "Couldn't load trades. ",
            h('button', { className: 'btn btn-sm', onClick: load }, 'Retry'))
      : display.length === 0
        ? h('div', { className: 'empty-inline' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'swap_horiz', size: 26 })),
            h('div', null, only ? `There is no trade #${only}.` : find ? `No trade matches that${rows.length >= 500 ? ' in the newest 500' : ''}. Try its number.` : filter === 'ALL' ? 'No trades yet.' : `No trades are ${sentence(filter).toLowerCase()}.`))
        : h('table', { className: 'db-table' },
            h('thead', null, h('tr', null,
              h('th', null, 'ID'),
              h('th', null, 'Item'),
              h('th', null, 'Buyer'),
              h('th', null, 'Seller'),
              h('th', null, 'State'),
              h('th', { className: 'right' }, 'Price'),
              h('th', { className: 'right' }, 'Updated'),
              h('th', { className: 'right' }, 'Actions'))),
            h('tbody', null, display.map(r => [
              h('tr', { key: r.id, className: 'db-row' },
                h('td', { className: 'db-rank' }, '#' + r.id),
                // The dispute reason (the trade note) came back on every row
                // but was never shown, so staff resolved disputes without
                // seeing what was claimed.
                h('td', null, h('strong', null, r.itemName || '—'),
                  r.note && h('div', { dir: 'auto', className: 'cell-note' }, r.note),
                  (r.protectionStatus === 'CLAIMED' || r.protectionStatus === 'ACTIVE' || r.buyerHasItem) && h('div', { className: 'cell-tags' },
                    r.protectionStatus === 'CLAIMED' && h('span', { className: 'tag tag-warn' }, `Protection paid buyer ${fmt(r.protectionCover)}`),
                    r.protectionStatus === 'ACTIVE' && h('span', { className: 'tag tag-info' }, 'Protected, not paid out'),
                    r.buyerHasItem && h('span', { className: 'tag tag-bad' }, 'Steam: buyer accepted the item'))),
                // Buyer + seller cells (batch 526). Now show name and
                // inline risk chips — chargeback count (red), fresh
                // account (amber), banned (red). Clicking a name row
                // still drops into the chat thread via the existing
                // row-click handler below.
                h('td', { 'data-label': 'Buyer' },
                  h('div', { className: 'db-mono cell-name' }, r.buyerName || ('#' + (r.buyerUserId || '?'))),
                  h('div', { className: 'cell-tags' },
                    (() => {
                      const chips = [];
                      if (r.buyerCreatedAt) {
                        const ageDays = Math.floor((Date.now() - r.buyerCreatedAt) / 86400000);
                        if (ageDays < 7) chips.push(h('span', { key: 'a', className: 'tag tag-warn' }, (ageDays < 1 ? 'New today' : ageDays + 'd old')));
                      }
                      if ((r.buyerLifetimeDisputes || 0) > 0) chips.push(h('span', { key: 'cb', title: `${r.buyerLifetimeDisputes} lifetime chargebacks`, className: 'tag tag-bad' }, r.buyerLifetimeDisputes + (r.buyerLifetimeDisputes === 1 ? ' chargeback' : ' chargebacks')));
                      if (r.buyerBanned) chips.push(h('span', { key: 'b', className: 'tag tag-bad' }, 'BAN'));
                      return chips;
                    })()
                  )
                ),
                h('td', { 'data-label': 'Seller' },
                  h('div', { className: 'db-mono cell-name' }, r.sellerName || (r.sellerUserId ? '#' + r.sellerUserId : 'system')),
                  h('div', { className: 'cell-tags' },
                    (() => {
                      const chips = [];
                      if (r.sellerCreatedAt) {
                        const ageDays = Math.floor((Date.now() - r.sellerCreatedAt) / 86400000);
                        if (ageDays < 7) chips.push(h('span', { key: 'a', className: 'tag tag-warn' }, (ageDays < 1 ? 'New today' : ageDays + 'd old')));
                      }
                      if ((r.sellerLifetimeDisputes || 0) > 0) chips.push(h('span', { key: 'cb', title: `${r.sellerLifetimeDisputes} lifetime chargebacks`, className: 'tag tag-bad' }, r.sellerLifetimeDisputes + (r.sellerLifetimeDisputes === 1 ? ' chargeback' : ' chargebacks')));
                      if (r.sellerBanned) chips.push(h('span', { key: 'b', className: 'tag tag-bad' }, 'BAN'));
                      return chips;
                    })()
                  )
                ),
                h('td', { 'data-label': 'State', className: 'cell-state' }, sentence(r.state),
                  r.disputedBy && h('div', { className: 'cell-sub' }, `Opened by ${r.disputedBy.toLowerCase()}`),
                  r.createdAt && h('div', { className: 'cell-sub' }, `Bought ${timeAgo(r.createdAt)}`),
                  r.sentAt && h('div', { className: 'cell-sub', title: 'When the seller marked it sent' }, `Sent ${timeAgo(r.sentAt)}`)),
                h('td', { 'data-label': 'Price', className: 'right db-mono accent' }, fmt(r.price)),
                h('td', { 'data-label': 'Updated', className: 'right cell-sub' }, timeAgo(r.updatedAt)),
                h('td', { className: 'right' },
                  h('div', { className: 'row-actions' },
                    // Batch 781 — staff-side deep link to the Steam
                    // trade-offer URL when the seller captured one at
                    // Mark-Sent (batch 773). Dispute triage + refund
                    // decisions want a one-click path to the actual
                    // offer, not "search the seller's Steam offers
                    // inbox by date".
                    r.tradeOfferUrl && /^https:\/\/steamcommunity\.com\/tradeoffer\//.test(r.tradeOfferUrl) && h('a', {
                      href: r.tradeOfferUrl,
                      target: '_blank',
                      rel: 'noopener noreferrer',
                      className: 'btn btn-ghost btn-sm',
                      title: 'Open the seller-captured Steam offer in a new tab — useful for dispute triage'
                    }, 'Steam offer'),
                    h('button', {
                      className: 'btn btn-ghost btn-sm',
                      onClick: () => toggleChat(r.id),
                      title: 'Read (and moderate) the counterparty chat'
                    }, openChat === r.id ? 'Hide chat' : 'Chat'),
                    !['VERIFIED','CANCELLED'].includes(r.state) && h('button', {
                      className: 'btn btn-accent btn-sm',
                      disabled: busy,
                      'aria-haspopup': 'dialog',
                      'aria-expanded': !!(actionDraft && actionDraft.kind === 'release' && actionDraft.row.id === r.id),
                      onClick: () => setActionDraft(
                        actionDraft && actionDraft.kind === 'release' && actionDraft.row.id === r.id
                          ? null
                          : { kind: 'release', row: r }),
                      title: 'Release the money to the seller'
                    }, 'Release to seller'),
                    !['VERIFIED','CANCELLED'].includes(r.state) && h('button', {
                      className: 'btn btn-danger btn-sm',
                      disabled: busy,
                      'aria-haspopup': 'dialog',
                      'aria-expanded': !!(actionDraft && actionDraft.kind === 'cancel' && actionDraft.row.id === r.id),
                      onClick: () => setActionDraft(
                        actionDraft && actionDraft.kind === 'cancel' && actionDraft.row.id === r.id
                          ? null
                          : { kind: 'cancel', row: r }),
                      title: 'Cancel the trade and refund the buyer'
                    }, 'Cancel and refund')
                  )
                )
              ),
              openChat === r.id && h('tr', { key: r.id + '-chat' },
                h('td', { colSpan: 8, className: 'expand-cell' },
                  // On a phone the table scrolls sideways and this cell spans all
                  // of it, so the chat sat off-screen (centred in ~830px). Keep
                  // it pinned to the visible part of the table.
                  h('div', { className: 'expand-body' },
                  h('div', { className: 'staff-facts' },
                    [['Bought', r.createdAt], ['Marked sent', r.sentAt], [r.state === 'DISPUTED' ? 'In dispute since' : 'Last change', r.updatedAt]].map(([label, at]) =>
                      at && h('span', { key: label }, `${label} ${new Date(at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`)),
                    [['buyer', r.buyerUserId], ['seller', r.sellerUserId]].map(([side, uid]) => uid && h('a', {
                      key: side, className: 'staff-link', href: '/admin?tab=users&q=' + encodeURIComponent('#' + uid), target: '_blank', rel: 'noopener noreferrer'
                    }, `Open ${side}`))),
                  // `undefined` = fetch still in flight; `[]` = loaded-empty.
                  // Distinguishing the two stops the panel flashing "No
                  // messages in this trade." before the request resolves.
                  chatThreads[r.id] === undefined
                    ? h('div', { className: 'spinner' })
                    : chatThreads[r.id] === null
                    ? h('div', { className: 'wallet-error', role: 'alert' }, "Couldn't load this chat. ",
                        h('button', { className: 'btn btn-sm', onClick: () => loadChat(r.id) }, 'Retry'))
                    : (chatThreads[r.id] || []).length === 0
                    ? h('div', { className: 'staff-note' },
                        'No messages in this trade.')
                    : h('div', { className: 'staff-scroll' },
                        chatThreads[r.id].map(m => h('div', {
                          key: m.id,
                          className: 'staff-row'
                        },
                          // Name the side, not just the id: staff reading a
                          // dispute thread had to map "#3" to buyer/seller.
                          h('div', { className: 'cell-sub staff-who' },
                            (m.senderUserId === r.buyerUserId ? 'Buyer ' : m.senderUserId === r.sellerUserId ? 'Seller ' : '') + '#' + m.senderUserId),
                          // Redacted rows show the placeholder to staff too —
                          // the original text is gone post-redaction (body column
                          // cleared on soft-redact, batch 349). If staff wants
                          // audit context they check the audit log entry.
                          m.redactedAt
                            ? h('div', {
                                className: 'staff-grow is-muted',
                                title: 'Redacted ' + new Date(m.redactedAt).toLocaleString()
                              }, 'Message removed by moderators')
                            : h('div', { dir: 'auto', className: 'staff-grow staff-text' }, m.body),
                          h('div', { className: 'cell-sub' }, timeAgo(m.createdAt)),
                          // Redact button hidden once the message is already
                          // redacted — no point offering the action twice.
                          !m.redactedAt && h('button', {
                            className: 'btn btn-danger btn-sm',
                            onClick: () => redactMessage(r.id, m.id),
                            title: 'Soft-redact this message (body cleared, row stays, audit logged)'
                          }, 'Redact')
                        ))
                      )
                  )
                )
              )
            ]).flat())
          ),
    actionDraft && h('div', { className: 'staff-block' },
      h(ReasonDrawer, {
        // Remount on target/kind change — clicking Release/Cancel on a
        // different trade row while the drawer is open would otherwise
        // keep the reason typed for the previous trade. Force-release /
        // force-cancel move real money, so a stale reason is a genuine
        // safety hazard, not just cosmetic.
        key: actionDraft.kind + ':' + actionDraft.row.id,
        title: actionDraft.kind === 'release'
          ? `Force-release trade #${actionDraft.row.id}${actionDraft.row.itemName ? ' — ' + actionDraft.row.itemName : ''}`
          : `Force-cancel trade #${actionDraft.row.id}${actionDraft.row.itemName ? ' — ' + actionDraft.row.itemName : ''}`,
        hint: [h('strong', { key: 's', className: tradeStanding(actionDraft.row).unsent && actionDraft.kind === 'release' ? 'is-bad' : undefined },
            tradeStanding(actionDraft.row).text
            + (actionDraft.kind === 'release' && tradeStanding(actionDraft.row).unsent
              ? ` The buyer paid ${fmt(actionDraft.row.price)} and has nothing for it. Releasing gives that money to the seller and the buyer gets no refund. To refund the buyer, close this and press the red Cancel and refund on the trade's row.` : '')),
          h('div', { key: 'h' }, actionDraft.kind === 'release'
          ? (actionDraft.row.protectionStatus === 'CLAIMED'
              ? `${names(actionDraft.row)[1]} gets paid and the Trade Protection payout is taken back from ${actionDraft.row.buyerName || 'the buyer'}. `
              : actionDraft.row.feeAmount == null ? `${names(actionDraft.row)[1]} gets paid. `
              : `${names(actionDraft.row)[1]} gets ${fmt(actionDraft.row.price - actionDraft.row.feeAmount)}: the ${fmt(actionDraft.row.price)} price less our ${fmt(actionDraft.row.feeAmount)} fee. `) + 'This reason is shown on the trade to both parties. Logged in the audit trail.'
          : (actionDraft.row.protectionStatus === 'CLAIMED'
              ? 'Trade Protection already refunded the buyer, so no more money moves. Both'
              : `${names(actionDraft.row)[0]} gets ${fmt(actionDraft.row.price)} back in their wallet. ${names(actionDraft.row)[1]} is not paid. Both`) + ' receive a notification with this reason. Logged in the audit trail.')],
        initial: '',
        // The button says the money it moves; "Cancel" beside a cancel says nothing.
        cta: actionDraft.kind !== 'release'
          ? (actionDraft.row.protectionStatus === 'CLAIMED' ? 'Cancel trade' : `Refund buyer ${fmt(actionDraft.row.price)}`)
          : tradeStanding(actionDraft.row).unsent ? 'Pay seller, item not sent'
          : 'Pay seller' + (actionDraft.row.feeAmount == null ? '' : ' ' + fmt(actionDraft.row.price - actionDraft.row.feeAmount)),
        cancelLabel: 'Go back',
        busy,
        onCancel: () => setActionDraft(null),
        onSubmit: submitTradeAction
      })
    )
  );
}

// Every TRADE_ event carries the trade's id, except a removed chat message,
// which carries the message's and names the trade in its text.
function auditTradeId(r) {
  if (!/^TRADE_/.test(r.eventType || '')) return null;
  return r.eventType === 'TRADE_MESSAGE_DELETED' ? (/ in trade #?(\d+)/.exec(r.summary || '') || [])[1] || null : r.resourceId;
}
const auditUser = (id, name, none) => id
  ? h('a', { className: 'staff-link', href: `/admin?tab=users&q=${encodeURIComponent('#' + id)}`, title: `Open user #${id}` }, name || '#' + id)
  : name || none;

function AdminAuditTab() {
  const [rows, setRows] = useState(null);
  // Pre-fill subject + event from the URL so fraud-signal rows (and
  // any future deep-link) can jump straight to a filtered audit view.
  // Falls back to an empty filter if no ?subject=/?event= is present.
  const initialFilter = (() => {
    try {
      const p = new URLSearchParams(window.location.search);
      return {
        event:   p.get('event')   || '',
        actor:   p.get('actor')   || '',
        subject: p.get('subject') || '',
        since:   p.get('since')   || ''
      };
    } catch (_) { return { event: '', actor: '', subject: '', since: '' }; }
  })();
  const [filter, setFilter] = useState(initialFilter);
  // Free-text filter applied to the already-fetched rows so the admin can
  // narrow down by summary contents without a server round-trip. Matches
  // against summary + actor/subject names. Backend-side filters (event,
  // actor id, subject id) still drive the fetch so we don't scan rows we
  // don't need.
  const [textSearch, setTextSearch] = useState('');
  // Each keystroke in the id boxes fires a fetch; only the newest reply may
  // land, or typing "123" could finish on actor 1's rows.
  const auditReqId = React.useRef(0);
  const load = useCallback(async () => {
    const reqId = ++auditReqId.current;
    setRows(null);
    // Batch 556 — translate the chip's hours-ago value into a wall-clock
    // millis `since` value at fetch time. Done here (not in the chip's
    // onClick) so a long-lived filter doesn't freeze a stale horizon.
    const sinceMs = filter.since
      ? (Date.now() - (parseInt(filter.since, 10) * 3_600_000))
      : null;
    const result = await adminAudit({
      event:   filter.event   || null,
      actor:   filter.actor   || null,
      subject: filter.subject || null,
      since:   sinceMs || null
    });
    if (reqId !== auditReqId.current) return;
    setRows(Array.isArray(result) ? result : false);
  }, [filter]);
  useEffect(() => { load(); }, [load]);

  const EVENTS = ['','DEPOSIT_COMPLETE','WITHDRAW_REQUESTED','WITHDRAW_APPROVED','WITHDRAW_REJECTED',
                  'WITHDRAW_SELF_CANCELLED','REFUND_ISSUED',
                  'CHARGEBACK_OPENED','DISPUTE_CLEARED',
                  'LISTING_PURCHASED','LISTING_FORCE_CANCELLED','ITEM_EDITED',
                  'USER_BANNED','USER_UNBANNED','USER_SIGN_IN','SESSION_LOGOUT_ALL','USER_FORCE_LOGOUT',
                  'ADMIN_GRANTED','ADMIN_REVOKED','CSR_GRANTED','CSR_REVOKED','TWOFA_RESET',
                  'CSR_CREDIT','ADMIN_CREDIT','API_KEY_MINTED','API_KEY_REVOKED',
                  'ADMIN_NOTES_UPDATED',
                  'ANNOUNCEMENT_CREATED','ANNOUNCEMENT_DEACTIVATED',
                  'TRADE_DISPUTED','TRADE_CANCELLED','TRADE_AUTO_CANCELLED','TRADE_AUTO_RELEASED',
                  'TRADE_FORCE_RELEASED','TRADE_FORCE_CANCELLED','TRADE_MESSAGE_DELETED',
                  'REVIEW_DELETED_STAFF',
                  // Logged but missing from the list, so staff couldn't
                  // isolate wallet freezes or CSR activity by event.
                  'WALLET_FROZEN','WALLET_UNFROZEN','TICKET_REPLIED','TICKET_CLOSED',
                  'LISTING_FLAGGED','LISTING_REPORTS_DISMISSED',
                  'REVIEW_CREATED','REVIEW_DELETED','REVIEW_REPLIED',
                  'LOADOUT_DELETED_STAFF','ADMIN_MESSAGE_SENT','ADMIN_CLEAR_SIMULATED',
                  'MONEY_RESET','WITHDRAW_REVERSED',
                  // Also logged; MANUAL_PAYOUT_REQUIRED rows need staff action.
                  'MANUAL_PAYOUT_REQUIRED','TRADE_VERIFIED',
                  'TRADE_PROTECTION_ENABLED','TRADE_PROTECTION_CLAIMED',
                  'TRADE_PROTECTION_CLAIM_REFUSED','TRADE_PROTECTION_REVERSED',
                  'REVIEW_SPAM_BLOCKED','ADMIN_SIMULATE_LISTINGS',
                  'ADMIN_SYNC_PRICES','ADMIN_SYNC_SCMM','ADMIN_TEST_EMAIL',
                  'STEAM_BOT_INVENTORY_CHECK'];
  // Apply the client-side free-text filter against whatever the backend
  // returned. Case-insensitive on summary + the pre-resolved display names.
  const displayRows = (() => {
    if (!Array.isArray(rows)) return rows;
    const q = textSearch.trim().toLowerCase();
    if (q.length === 0) return rows;
    return rows.filter(r => {
      const summary = (r.summary || '').toLowerCase();
      const actor   = (r.actorName || '').toLowerCase();
      const subject = (r.subjectName || '').toLowerCase();
      return summary.includes(q) || actor.includes(q) || subject.includes(q) || (auditTradeId(r) && `trade #${auditTradeId(r)}` === q);
    });
  })();

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-bar' },
      h('select', { className: 'sort-select', 'aria-label': 'Filter by audit event', value: filter.event, onChange: e => setFilter(f => ({ ...f, event: e.target.value })) },
        EVENTS.map(ev => h('option', { key: ev || 'all', value: ev }, sentence(ev) || 'All events'))
      ),
      h('input', { className: 'price-input staff-narrow', placeholder: 'Actor user #id', 'aria-label': 'Actor user #id', value: filter.actor, inputMode: 'numeric', onChange: e => setFilter(f => ({ ...f, actor: e.target.value.replace(/\D/g, '') })) }),
      h('input', { className: 'price-input staff-narrow', placeholder: 'Subject user #id', 'aria-label': 'Subject user #id', value: filter.subject, inputMode: 'numeric', onChange: e => setFilter(f => ({ ...f, subject: e.target.value.replace(/\D/g, '') })) }),
      // Batch 556 — date-horizon chips. Each chip stores its hours-ago
      // value; the load() callback translates to a wall-clock floor at
      // fetch time. "All time" clears the bound so the server returns
      // the full 500-row recent window.
      h('div', { className: 'staff-dates' },
        [{ id: '',     label: 'All time' },
         { id: '24',   label: '24h' },
         { id: '168',  label: '7d' },
         { id: '720',  label: '30d' }].map(opt => h('button', {
          key: opt.id || 'all',
          className: `wallet-tx-filter-chip ${filter.since === opt.id ? 'active' : ''}`,
          'aria-pressed': filter.since === opt.id,
          onClick: () => setFilter(f => ({ ...f, since: opt.id })),
          title: opt.id ? `Only events in the last ${opt.label}` : 'Full 500-row recent window'
        }, opt.label))
      ),
      h('input', { className: 'price-input staff-grow', placeholder: 'Search summary / names…', 'aria-label': 'Search summary / names', value: textSearch, onChange: e => setTextSearch(e.target.value) }),
      h('button', { className: 'btn btn-ghost btn-sm', onClick: load }, 'Refresh'),
      // CSV export — honors the current filter selection so the download
      // matches what the admin is looking at.
      (() => {
        const qs = new URLSearchParams();
        if (filter.event)   qs.set('event', filter.event);
        if (filter.actor)   qs.set('actor', filter.actor);
        if (filter.subject) qs.set('subject', filter.subject);
        if (textSearch.trim()) qs.set('q', textSearch.trim());
        // Batch 556 — forward the date horizon to the CSV endpoint so
        // the download matches what's on screen. Compute the millis
        // floor at click time so a stale tab doesn't download a
        // frozen window.
        if (filter.since) {
          const sinceMs = Date.now() - (parseInt(filter.since, 10) * 3_600_000);
          qs.set('since', sinceMs);
        }
        return h('a', {
          className: 'btn btn-ghost btn-sm',
          href: '/api/admin/audit.csv' + (qs.toString() ? '?' + qs.toString() : ''),
          title: 'Export the current audit view as CSV'
        }, 'CSV');
      })()
    ),
    displayRows === null
      ? h('div', { className: 'spinner' })
      : displayRows === false
        ? h('div', { className: 'wallet-error', role: 'alert' }, 'Couldn’t load the audit log. ',
            h('button', { className: 'btn btn-sm', onClick: load }, 'Retry'))
      : displayRows.length === 0
        ? h('div', { className: 'empty-inline' }, h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'receipt_long', size: 26 })),
            h('div', null,
              textSearch.trim() ? 'No audit entries match "' + textSearch.trim() + '".' : 'No audit entries match those filters.'))
        : h('table', { className: 'db-table' },
            h('thead', null, h('tr', null,
              h('th', null, 'When'),
              h('th', null, 'Event'),
              h('th', null, 'Actor'),
              h('th', null, 'Subject'),
              h('th', null, 'Summary'),
              h('th', null, 'IP')
            )),
            h('tbody', null, displayRows.slice(0, 200).map(r => h('tr', { key: r.id, className: 'db-row' },
              h('td', { className: 'db-rank' }, timeAgo(r.createdAt)),
              h('td', { className: 'cell-state' }, sentence(r.eventType)),
              h('td', { 'data-label': 'Actor', className: 'db-mono' }, auditUser(r.actorUserId, r.actorName, 'system')),
              h('td', { 'data-label': 'Subject', className: 'db-mono cell-name' }, auditUser(r.subjectUserId, r.subjectName, '—')),
              h('td', { className: 'cell-sub' },
                auditTradeId(r) && h('a', { className: 'staff-link', href: `/admin?tab=trades&trade=${auditTradeId(r)}` }, `Trade #${auditTradeId(r)}`),
                h('div', { className: 'cell-note', dir: 'auto' }, r.summary || '—')),
              h('td', { 'data-label': 'IP', className: 'db-mono cell-sub' }, r.ipAddress || '—')
            )))
          ),
    // The table renders 200 of the up-to-500 rows loaded; say so instead of
    // ending as if row 200 were the oldest entry in the window.
    Array.isArray(displayRows) && displayRows.length > 200 && h('div', {
      className: 'staff-note'
    }, `Showing the newest 200 of ${displayRows.length} entries. Narrow by event, user, date or search to see older ones, or export CSV.`)
  );
}

function AdminDashboardTab({ onNavTab }) {
  const [stats, setStats] = useState(null);
  // A failed first load used to spin forever; say so and offer Retry.
  const [statsErr, setStatsErr] = useState(false);
  const [statsRetry, setStatsRetry] = useState(0);
  // Recent activity — last 10 audit rows surfaced as a mini feed so the
  // admin landing page shows ops pulse at a glance. Refetched every 30s
  // while the tab is open; no new endpoint — reuses /api/admin/audit.
  const [recent, setRecent] = useState([]);
  // Stats auto-refresh (batch 408). Previously fetched once on mount so
  // an admin staring at the dashboard would see stale numbers forever.
  // 30s matches the recent-activity cadence below. Cheap: the endpoint
  // is a handful of indexed aggregates.
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const s = await adminStats();
        // A failed poll keeps the last good numbers instead of zeroing them.
        if (!alive) return;
        if (s) { setStats(s); setStatsErr(false); } else setStatsErr(true);
      } catch (_) { if (alive) setStatsErr(true); }
    };
    load();
    // Batch 806 — visibility-aware poll.
    const id = setInterval(() => { if (!document.hidden) load(); }, 30_000);
    const onVis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false; clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [statsRetry]);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const rows = await adminAudit({});
        if (alive) setRecent((Array.isArray(rows) ? rows : []).slice(0, 10));
      } catch (_) {}
    };
    load();
    // Batch 806 — visibility-aware poll.
    const id = setInterval(() => { if (!document.hidden) load(); }, 30_000);
    const onVis = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false; clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, []);
  if (!stats) return statsErr
    ? h('div', { className: 'profile-panel' },
        h('div', { className: 'wallet-error', role: 'alert' }, 'Dashboard stats failed to load. ',
          h('button', { className: 'btn btn-sm', onClick: () => { setStatsErr(false); setStatsRetry(n => n + 1); } }, 'Retry')))
    : h('div', { className: 'spinner' });
  // Compute a % delta vs the prior 24h window. When the prior bucket
  // is 0 we render either "+new" (current has volume) or no delta
  // (both zero — nothing interesting to compare).
  const delta = (current, prior) => {
    const c = parseFloat(current) || 0;
    const p = parseFloat(prior) || 0;
    if (p === 0 && c === 0) return null;
    if (p === 0) return { pct: null, direction: 'up', label: 'new' };
    // Round before picking the arrow: a -0.3% dip read as a red "▼ -0%".
    const pct = Math.round(((c - p) / p) * 100) || 0;
    return { pct, direction: pct >= 0 ? 'up' : 'down' };
  };
  const Stat = (label, val, cls, dlt, navTarget, note) =>
    h('div', {
      className: `admin-stat${navTarget ? ' clickable' : ''}`,
      onClick: navTarget && onNavTab ? () => onNavTab(navTarget) : null,
      role: navTarget ? 'button' : null,
      tabIndex: navTarget ? 0 : null,
      onKeyDown: navTarget && onNavTab
        ? (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onNavTab(navTarget); } }
        : null,
      title: navTarget ? `Click to open the ${navTarget.split(':')[0]} tab` : null
    },
      h('div', { className: 'admin-stat-label' }, label),
      h('div', { className: `admin-stat-val ${cls || ''}` }, val),
      dlt && h('div', {
        className: `admin-stat-delta ${dlt.direction === 'up' ? 'up' : 'down'}`,
        title: 'vs. the prior 24 h window'
      },
        arrow(dlt.direction === 'up'), ' ',
        dlt.pct == null ? dlt.label : `${dlt.pct >= 0 ? '+' : ''}${dlt.pct.toFixed(0)}%`,
        dlt.pct == null ? '' : ' vs yesterday'
      ),
      note && h('div', { className: 'admin-stat-delta' }, note)
    );
  const depositDelta = delta(stats.deposits24h, stats.depositsPrior24h);
  const zeroSearches = Array.isArray(stats.zeroResultSearches) ? stats.zeroResultSearches : [];
  const salesDelta   = delta(stats.sales24h,    stats.salesPrior24h);
  const waiting = Number(stats.ticketsWaiting || 0);
  const alerts = stats.opsAlerts || {};
  const payments = paymentFailures(alerts.stripeWebhook);
  const deposits = stuckDeposits(alerts.stuckEscrow);
  const prices = stats.steamPrices;
  // Nothing from Steam for two hours is broken: some listed item is always due sooner.
  const pricesDown = prices && prices.outOfDate > 0 && (!prices.lastAnswerAt || Date.now() - prices.lastAnswerAt > 7_200_000);
  const byDay = Array.isArray(stats.earnedByDay) ? stats.earnedByDay : [];
  const heldTrades = Number(stats.heldTrades || 0);
  // Own stock counts at its sale price: what it cost SkinBox is not recorded.
  const earned = (label, span) => Stat(label, fmt(stats['earned' + span] || 0), null, null, null,
    `Fees ${fmt(stats['fees' + span] || 0)} · own stock sold ${fmt(stats['ownStock' + span] || 0)}`);
  const group = (title, ...cells) => h('section', { className: 'staff-group' },
    h('h2', { className: 'staff-h' }, title),
    h('div', { className: 'admin-stats-grid' }, ...cells));
  return h('div', { className: 'profile-panel' },
    // What somebody has to act on. Each figure opens its tab.
    group('Needs attention',
      Stat('Pending Withdrawals',  `${stats.pendingWithdrawals || 0} · ${fmt(stats.pendingWithdrawalsAmount || 0)}`,
           stats.pendingWithdrawals > 0 ? 'yellow' : '', null, 'withdrawals'),
      Stat('Open Tickets',         Number(stats.openTickets || 0), waiting > 0 ? 'yellow' : '', null, 'tickets',
           waiting > 0 ? `${waiting} waiting for a reply` : null),
      Stat('Open Disputes',        Number(stats.disputedTrades || 0),
           stats.disputedTrades > 0 ? 'red' : '', null, 'trades:DISPUTED'),
      Stat('Stuck Trades',         Number(stats.stuckTrades || 0),
           stats.stuckTrades > 0 ? 'red' : '', null, 'trades:STUCK', 'Past their deadline'),
      Stat('Payment Problems',     payments ? payments.count : 0,
           payments ? 'red' : '', null, 'health', payments ? `Stripe messages lost, latest ${timeAgo(payments.lastAt)}` : 'Last 24 hours'),
      prices && Stat('Steam prices out of date', `${prices.outOfDate} of ${prices.listed}`,
           pricesDown ? 'red' : prices.outOfDate > 0 ? 'yellow' : '', null, 'health',
           prices.enabled === false ? 'Updates are switched off'
             : prices.blockedUntil > Date.now() ? 'Steam asked us to slow down'
             : prices.lastAnswerAt ? `Last answer ${timeAgo(prices.lastAnswerAt)}` : 'No answer yet'),
      deposits > 0 && Stat('Stuck Deposits', deposits, 'red', null, 'health'),
      alerts.steamBot?.configured && alerts.steamBot.online === false && Stat('Steam bot', 'Offline', 'red', null, 'health'),
      stats.deletionRequests > 0 && Stat('Deletion Requests', Number(stats.deletionRequests), 'yellow', null, 'deletions'),
      Stat('Reported Listings',    Number(stats.reportedListings || 0),
           stats.reportedListings > 0 ? 'yellow' : '', null, 'reported'),
      // Money at risk: each one holds a user's withdrawals.
      Stat('Active Chargebacks',   Number(stats.activeChargebacks || 0),
           stats.activeChargebacks > 0 ? 'red' : '', null, 'disputes')),
    h('div', { className: 'staff-group' }, group('What SkinBox earned',
      // A sale counts once it completes; a cancelled or refunded one never does.
      earned('Earned 24h', '24h'),
      earned('Earned 7d', '7d'),
      earned('Earned 30d', '30d'),
      earned('Earned in total', 'Total'),
      Stat('Left after costs 30d', fmt(stats.netMargin30d || 0), stats.netMargin30d < 0 ? 'red' : '', null, null,
           'Card fees, chargebacks and staff credits taken off')),
    byDay.length > 0 && h('table', { className: 'db-table staff-block' },
      h('thead', null, h('tr', null,
        h('th', null, 'Day (UTC)'),
        ...['Sale fees', 'Trade Protection', 'Own stock sold', 'Earned'].map(t => h('th', { key: t, className: 'right' }, t)))),
      h('tbody', null, byDay.map((d, i) => h('tr', { key: d.day, className: 'db-row' },
        h('td', null, new Date(d.day).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' }), i === 0 ? ' (so far)' : ''),
        ...[['Sale fees', d.saleFees], ['Trade Protection', d.protection], ['Own stock sold', d.ownStock], ['Earned', d.earned]]
          .map(([t, v]) => h('td', { key: t, 'data-label': t, className: 'right db-mono' }, fmt(v || 0)))))))),
    group('What SkinBox owes users',
      Stat('In user wallets',      fmt(stats.totalEscrow || 0), null, null, null, 'Includes sale money still on hold'),
      Stat('Held for open trades', fmt(stats.heldInTrades || 0), null, null, null, `${heldTrades} trade${heldTrades === 1 ? '' : 's'} not finished`),
      Stat('Withdrawals to pay',   fmt(stats.pendingWithdrawalsAmount || 0), null, null, 'withdrawals'),
      Stat('Owed in total',        fmt(stats.owedTotal || 0)),
      Stat('Money on hand',        fmt(stats.moneyOnHand || 0), null, null, null, 'Deposits less refunds, payouts and card fees, from our records'),
      // Below zero: users hold more than was ever paid in.
      Stat('Left after paying everyone', fmt(stats.leftAfterOwed || 0), stats.leftAfterOwed < 0 ? 'red' : '', null, null, 'Money on hand less what is owed')),
    group('Money moving',
      Stat('Deposits 24h',         fmt(stats.deposits24h || 0), null, depositDelta),
      // The SALE rows: what sellers were credited, our fee already off.
      Stat('Paid to sellers 24h',  fmt(stats.sales24h || 0), null, salesDelta, 'trades:VERIFIED')),
    group('Trades in escrow',
      Stat('Escrow · awaiting seller accept', Number(stats.pendingSellerAccept || 0),
           null, null, 'trades:PENDING_SELLER_ACCEPT'),
      Stat('Escrow · awaiting seller send',   Number(stats.pendingSellerSend || 0),
           null, null, 'trades:PENDING_SELLER_SEND'),
      Stat('Escrow · awaiting buyer confirm', Number(stats.pendingBuyerConfirm || 0),
           stats.pendingBuyerConfirm > 0 ? 'yellow' : '', null, 'trades:PENDING_BUYER_CONFIRM')),
    group('Marketplace',
      Stat('Registered Users',     Number(stats.users || 0).toLocaleString(),
           null, stats.newUsers24h > 0 ? { pct: null, direction: 'up', label: `+${stats.newUsers24h} in 24h` } : null,
           'users'),
      Stat('Banned Users',         Number(stats.bannedUsers || 0), null, null, 'users'),
      Stat('Catalogue Items',      Number(stats.items || 0).toLocaleString(), null, null, 'catalogue'),
      Stat('Active Listings',      Number(stats.activeListings || 0).toLocaleString()),
      // DISPUTED deposits opened in the last 30 days, cleared or not: a jump
      // here is a card-fraud surge even while the active count stays low.
      Stat('Chargebacks · 30d',    Number(stats.chargebacks30d || 0),
           stats.chargebacks30d > 5 ? 'yellow' : '', null, 'disputes'),
      // The top 5 sellers' share of completed sale volume over 30 days.
      // A dash until anything has sold.
      Stat('Top 5 sellers · 30d share', stats.top5Share30d == null ? '—' : `${stats.top5Share30d}%`,
           stats.top5Share30d >= 80 ? 'yellow' : '', null, 'trades:ALL')),
    // Searches that found nothing since the last restart — items buyers
    // want that nobody lists. In memory only; no user is recorded.
    zeroSearches.length > 0 && h('div', { className: 'admin-activity staff-block' },
      h('div', { className: 'admin-activity-head' },
        h('span', { className: 'section-title-dot' }, 'Searches with no results'),
        h('span', { className: 'admin-activity-hint' }, 'since last restart · top 10')
      ),
      h('div', { className: 'admin-activity-list' },
        zeroSearches.map(z => h('div', { key: z.term, className: 'admin-activity-row' },
          h('span', { className: 'admin-activity-event' }, `${z.count}×`),
          h('span', { className: 'admin-activity-summary' }, z.term)
        ))
      )
    ),
    // Recent activity feed — compact list of the last 10 audit rows
    // with event type, actor, subject, and relative time. Clicking a
    // row is a no-op by design — this is a glance surface, not a
    // navigation target. Links to the Audit Log tab for drill-down.
    recent.length > 0 && h('div', { className: 'admin-activity staff-block' },
      h('div', { className: 'admin-activity-head' },
        h('span', { className: 'section-title-dot' }, 'Recent activity'),
        h('span', { className: 'admin-activity-hint' }, 'live · last 10 events')
      ),
      h('div', { className: 'admin-activity-list' },
        recent.map(r => h('div', { key: r.id, className: 'admin-activity-row' },
          h('span', { className: 'admin-activity-event' }, sentence(r.eventType)),
          h('span', { className: 'admin-activity-summary' },
            (r.summary || '—'),
            r.actorUserId && h('span', { className: 'is-muted' },
              `· actor #${r.actorUserId}`)
          ),
          h('span', { className: 'admin-activity-time' }, timeAgo(r.createdAt))
        ))
      )
    )
  );
}

function AdminWithdrawalsTab() {
  const [rows, setRows]     = useState(null);
  const [filter, setFilter] = useState('PENDING');
  const [busy, setBusy]     = useState(false);
  const [rejectRow, setRejectRow] = useState(null);
  // Only the newest filter's reply may land: Approve shows on the Pending rows.
  const reqRef = React.useRef(0);
  const load = useCallback(async () => {
    const seq = ++reqRef.current;
    setRows(null);
    const r = await adminWithdrawals(filter);
    if (seq === reqRef.current) setRows(r || false);
  }, [filter]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => { setRejectRow(null); }, [filter]);

  const approve = async (row) => {
    if (busy) return;
    // `who` resolution shared by the confirm + the success toast — the
    // shape from `adminWithdrawals` carries `ownerDisplayName` /
    // `ownerUserId` / `walletUsername` (verified against
    // AdminController#withdrawals.csv columns).
    const who = row.ownerDisplayName ? `@${row.ownerDisplayName}`
              : row.walletUsername ? `@${row.walletUsername}`
              : row.ownerUserId ? `user #${row.ownerUserId}`
              : 'wallet';
    // Confirm before releasing real money — reject returns funds to the
    // wallet and is reversible, but approve pays out and is not. Spell
    // out amount + recipient so the admin can catch a wrong-row click.
    const ref = await askText({
      title: `Approve withdrawal #${row.id}?`,
      body: `This pays out ${fmt(row.amount)} to ${who}. Withdrawals cannot be reversed once approved.`,
      amount: { label: `Paid out to ${who}`, value: fmt(row.amount) },
      label: 'Stripe/Connect payout reference (optional)', initial: row.destination || '',
      confirmLabel: 'Approve and pay out', cancelLabel: 'Leave pending', danger: true
    });
    if (ref == null) return;
    setBusy(true);
    try {
      const res = await adminApproveWithdrawal(row.id, ref);
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      // Pre-fix: approve was silent on success while reject toasted. The
      // sibling reject path (line 1952) confirms with amount + user
      // context, so an admin processing a queue could tell which click
      // landed. Approve was the inconsistent outlier — same toast pattern
      // applied for symmetry.
      toast(`Approved withdrawal #${row.id} — ${fmt(row.amount)} to ${who}.`, 'ok');
      await load();
      refreshCounts();
    } finally { setBusy(false); }
  };
  const submitReject = async (reason) => {
    if (!rejectRow || busy) return;
    setBusy(true);
    try {
      const res = await adminRejectWithdrawal(rejectRow.id, reason);
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      toast(`Rejected withdrawal #${rejectRow.id} — ${fmt(rejectRow.amount)} returned to wallet`);
      setRejectRow(null);
      await load();
      refreshCounts();
    } finally { setBusy(false); }
  };

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-bar' },
      ['PENDING','COMPLETED','FAILED'].map(f =>
        h('button', { key: f, className: `offer-tab ${filter === f ? 'active' : ''}`, onClick: () => setFilter(f) }, sentence(f))
      ),
      h('div', { className: 'staff-end' }),
      // Batch 577 — CSV export with the current status filter. Matches
      // the pattern used by trades.csv / tickets.csv / audit.csv so
      // ops can download + diff in Excel.
      h('a', {
        className: 'btn btn-ghost btn-sm',
        href: `/api/admin/withdrawals.csv?status=${encodeURIComponent(filter)}`,
        title: `Export the ${filter.toLowerCase()} withdrawals as a CSV`
      }, 'CSV'),
      h('button', { className: 'btn btn-ghost btn-sm', onClick: load }, 'Refresh')
    ),
    rows === null
      ? h('div', { className: 'spinner' })
      : rows === false
      ? h('div', { className: 'wallet-error', role: 'alert' }, "Couldn't load withdrawals, so this is not an empty queue. ",
          h('button', { className: 'btn btn-sm', onClick: load }, 'Retry'))
      : rows.length === 0
        ? h('div', { className: 'empty-inline' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'payments', size: 26 })),
            h('div', null, `No ${filter.toLowerCase()} withdrawals.`))
        : h('table', { className: 'db-table' },
            h('thead', null, h('tr', null,
              h('th', null, 'ID'),
              h('th', null, 'Wallet'),
              h('th', null, 'Destination'),
              h('th', { className: 'right' }, 'Amount'),
              h('th', null, 'Signals'),
              h('th', null, 'Created'),
              h('th', { className: 'right' }, 'Action'))),
            h('tbody', null, rows.map(r => h('tr', { key: r.id, className: 'db-row' },
              h('td', { className: 'db-rank' }, '#' + r.id),
              h('td', { 'data-label': 'Wallet', className: 'db-mono' }, r.ownerUserId ? auditUser(r.ownerUserId, r.ownerDisplayName) : r.walletUsername || ('wallet ' + r.walletId)),
              h('td', { 'data-label': 'Destination', className: 'cell-sub cell-clip' }, r.destination || '—'),
              h('td', { 'data-label': 'Amount', className: 'right db-mono accent' }, fmt(r.amount)),
              // Fraud-signal cell (batch 514). Chips compress the three
              // key review signals — account age, active + lifetime
              // chargebacks, wallet-frozen state, email-verified state —
              // into one glance per row so finance can triage without
              // opening the user detail drawer.
              h('td', { 'data-label': 'Signals', className: 'cell-tags' }, (() => {
                const chips = [];
                if (r.ownerCreatedAt) {
                  const ageDays = Math.floor((Date.now() - r.ownerCreatedAt) / 86400000);
                  const young = ageDays < 7;
                  chips.push(h('span', {
                    key: 'age',
                    title: 'Account age',
                    className: young ? 'tag tag-warn' : 'tag'
                  }, (ageDays < 1 ? 'New today' : ageDays + 'd old')));
                }
                if ((r.activeDisputes || 0) > 0 || (r.lifetimeDisputes || 0) > 0) {
                  const active = r.activeDisputes || 0;
                  chips.push(h('span', {
                    key: 'cb',
                    title: `${active} active + ${r.lifetimeDisputes || 0} lifetime chargebacks`,
                    className: active > 0 ? 'tag tag-bad' : 'tag tag-warn'
                  }, (active > 0 ? active + ' active chargeback' + (active === 1 ? '' : 's') : r.lifetimeDisputes + ' past chargeback' + (r.lifetimeDisputes === 1 ? '' : 's'))));
                }
                if (r.walletFrozen) {
                  chips.push(h('span', {
                    key: 'frozen', title: 'Wallet frozen',
                    className: 'tag tag-info'
                  }, 'Frozen'));
                }
                if (r.ownerEmailVerified === false) {
                  chips.push(h('span', {
                    key: 'noemail', title: 'Email NOT verified',
                    className: 'tag tag-bad'
                  }, 'Email unverified'));
                }
                return chips.length === 0
                  ? h('span', { className: 'is-muted' }, '—')
                  : chips;
              })()),
              h('td', { 'data-label': 'Created', className: 'cell-sub' },
                timeAgo(r.createdAt),
                // Urgency badge — surface any PENDING withdrawal that's
                // been waiting more than 24 hours. Keeps finance team
                // focused on the old tail of the queue before SLA blows.
                filter === 'PENDING' && (Date.now() - (r.createdAt || 0)) > 24 * 3600_000 &&
                  h('span', { className: 'withdraw-urgent', title: 'Waiting more than 24 hours' }, 'over 24h')
              ),
              h('td', { className: 'right' },
                filter === 'PENDING' && h('div', { className: 'row-actions' },
                  h('button', { className: 'btn btn-accent btn-sm', disabled: busy, onClick: () => approve(r) }, 'Approve'),
                  h('button', {
                    className: 'btn btn-danger btn-sm',
                    disabled: busy,
                    'aria-haspopup': 'dialog',
                    'aria-expanded': rejectRow && rejectRow.id === r.id,
                    onClick: () => setRejectRow(rejectRow && rejectRow.id === r.id ? null : r)
                  }, 'Reject')
                )
              )
            )))
          ),
    rejectRow && h('div', { className: 'staff-block' },
      h(ReasonDrawer, {
        // Remount when the targeted withdrawal changes — clicking Reject
        // on a different row while the drawer is open would otherwise
        // submit the reason typed for the previous withdrawal.
        key: 'reject:' + rejectRow.id,
        title: `Reject withdrawal #${rejectRow.id} — ${fmt(rejectRow.amount)}`,
        hint: `Nothing is paid out. ${fmt(rejectRow.amount)} goes back to ${rejectRow.ownerDisplayName || 'the user'}'s wallet, and they see this reason. Logged in the audit trail.`,
        initial: '',
        cta: 'Reject withdrawal',
        busy,
        onCancel: () => setRejectRow(null),
        onSubmit: submitReject
      })
    )
  );
}

// Admin catalogue editor — lets staff override stale SCMM fields on an
// item without waiting for the next sync. Backed by `PUT /api/admin/items/{id}`.
// Free-text search uses the public /api/items?q= endpoint so we don't need
// a new list endpoint. Edit form applies partial updates (only the changed
// fields land in the PUT body), audits on every save.
function AdminCatalogueTab() {
  const [q, setQ] = useState('');
  const [results, setResults] = useState([]);
  const [editing, setEditing] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [draft, setDraft] = useState({});
  // A failed search used to read as "No items match."; say it failed instead.
  const [searchErr, setSearchErr] = useState(false);
  const [searchRetry, setSearchRetry] = useState(0);
  useEffect(() => {
    const qs = (q || '').trim();
    if (qs.length < 2) { setResults([]); setSearchErr(false); return; }
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const r = await fetch(`/api/items?q=${encodeURIComponent(qs)}`, { credentials: 'same-origin' });
        if (!r.ok) { if (alive) { setResults([]); setSearchErr(true); } return; }
        const j = await r.json();
        if (alive) { setResults(Array.isArray(j) ? j.slice(0, 30) : []); setSearchErr(false); }
      } catch (_) { if (alive) { setResults([]); setSearchErr(true); } }
    }, 220);
    return () => { alive = false; clearTimeout(t); };
  }, [q, searchRetry]);
  useBackToClose(!!editing, () => { if (!busy) setEditing(null); });
  // Escape closes the edit drawer (the admin panel leaves Escape to it).
  useEffect(() => {
    if (!editing) return;
    const onKey = (e) => { if (e.key === 'Escape' && !busy) { e.stopPropagation(); setEditing(null); } };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [editing, busy]);
  // The drawer is modal: move focus into it on open and back to the row's
  // Edit button on close, instead of leaving it behind the backdrop.
  useEffect(() => {
    if (!editing) return;
    const prev = document.activeElement;
    const id = requestAnimationFrame(() => {
      const panel = document.getElementById('catalogue-edit-title')?.closest('[role="dialog"]');
      panel?.querySelector('input, select, textarea, button')?.focus();
    });
    return () => {
      cancelAnimationFrame(id);
      try { if (prev && document.contains(prev)) prev.focus(); } catch (_) {}
    };
  }, [editing?.id]);
  const edit = (it) => {
    setEditing(it);
    setDraft({
      steamPrice:  it.steamPrice  != null ? String(it.steamPrice) : '',
      rarity:      it.rarity      || '',
      imageUrl:    it.imageUrl    || '',
      accentColor: it.accentColor || ''
    });
    setErr('');
  };
  const save = async () => {
    if (!editing) return;
    // Blank clears the price; "1,70" is sent as 1.7 and "1,700" refused.
    const sp = String(draft.steamPrice ?? '').trim();
    if (sp && moneyInputError(sp)) { setErr(moneyInputError(sp)); return; }
    const body = sp ? { ...draft, steamPrice: String(parseMoneyInput(sp)) } : draft;
    setBusy(true); setErr('');
    try {
      const csrf = (document.cookie.match(/sbox_csrf=([^;]+)/) || [])[1];
      const r = await fetch(`/api/admin/items/${editing.id}`, {
        method: 'PUT',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          ...(csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {})
        },
        body: JSON.stringify(body)
      });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        setErr(j.message || `HTTP ${r.status}`);
        return;
      }
      const fresh = await r.json();
      setResults(rs => rs.map(x => x.id === fresh.id ? { ...x, ...fresh } : x));
      // Confirm the save — the drawer just closes otherwise, leaving the
      // admin to eyeball the row to tell whether the PUT actually landed.
      toast(`Catalogue updated — ${fresh.name || editing.name} saved.`, 'ok');
      setEditing(null);
    } catch (_) {
      setErr('Network error, nothing was saved. Try again.');
    } finally { setBusy(false); }
  };
  return h('div', { className: 'admin-tab-content' },
    h('div', { className: 'staff-bar' },
      h('input', {
        className: 'price-input staff-grow',
        placeholder: 'Search items by name…',
        'aria-label': 'Search items by name',
        value: q,
        onChange: e => setQ(e.target.value)
      })
    ),
    q.trim().length < 2 && h('div', { className: 'staff-note' },
      'Type at least 2 letters to search the catalogue. Edit steamPrice / rarity / imageUrl / accentColor inline; updates apply without waiting for the next SCMM sync.'),
    q.trim().length >= 2 && searchErr && h('div', { className: 'wallet-error', role: 'alert' }, 'Couldn’t search the catalogue. ',
      h('button', { className: 'btn btn-sm', onClick: () => setSearchRetry(n => n + 1) }, 'Retry')),
    q.trim().length >= 2 && !searchErr && results.length === 0 && h('div', { className: 'empty-inline' },
      h('div', { className: 'cell-sub' }, 'No items match.')),
    results.length > 0 && h('table', { className: 'db-table' },
      h('thead', null, h('tr', null,
        h('th', null, 'ID'),
        h('th', null, 'Name'),
        h('th', null, 'Rarity'),
        h('th', { className: 'right' }, 'Floor'),
        h('th', { className: 'right' }, 'Steam'),
        h('th', { className: 'right' }, ''))),
      h('tbody', null, results.map(it => h('tr', { key: it.id, className: 'db-row' },
        h('td', { className: 'db-rank' }, '#' + it.id),
        h('td', null,
          h('div', { className: 'db-item-cell' },
            it.imageUrl
              ? h('img', { src: it.imageUrl, alt: '' })
              : null,
            h('span', null, it.name)
          )
        ),
        h('td', { 'data-label': 'Rarity', className: 'cell-sub' }, it.rarity || 'Standard'),
        h('td', { 'data-label': 'Floor', className: 'right db-mono accent' }, it.lowestPrice != null ? fmt(it.lowestPrice) : '—'),
        h('td', { 'data-label': 'Steam', className: 'right db-mono' }, it.steamPrice != null ? fmt(it.steamPrice) : '—'),
        h('td', { className: 'right' },
          h('button', {
            className: 'btn btn-ghost btn-sm',
            onClick: () => edit(it)
          }, 'Edit')
        )
      )))
    ),
    // Edit drawer — partial PUT, validates on the server.
    editing && h('div', { className: 'cart-confirm-backdrop', onClick: () => !busy && setEditing(null) },
      h('div', { className: 'cart-confirm-panel', onClick: e => e.stopPropagation(),
        role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'catalogue-edit-title' },
        h('div', { className: 'cart-confirm-title', id: 'catalogue-edit-title' }, 'Edit ' + editing.name),
        h('div', { className: 'cart-confirm-sub' },
          `ID #${editing.id} — partial edits apply immediately. Clear a field to restore the SCMM default on the next sync.`),
        // Inset like ReportListingDrawer: the panel itself has no padding.
        h('div', null,
        h('div', { className: 'staff-form' },
          h('div', null,
            h('div', { className: 'settings-label' }, 'Steam price'),
            h('input', {
              className: 'wallet-amount-input',
              type: 'text', inputMode: 'decimal', step: '0.01', min: '0',
              'aria-label': 'Steam price',
              placeholder: '0.00 (blank = clear)',
              value: draft.steamPrice,
              onChange: e => setDraft(d => ({ ...d, steamPrice: e.target.value }))
            })
          ),
          h('div', null,
            h('div', { className: 'settings-label' }, 'Rarity'),
            h('select', {
              className: 'sort-select',
              'aria-label': 'Item rarity',
              value: draft.rarity,
              onChange: e => setDraft(d => ({ ...d, rarity: e.target.value }))
            },
              ['Standard','Off-Market','Limited'].map(r =>
                h('option', { key: r, value: r }, r))
            )
          ),
          h('div', null,
            h('div', { className: 'settings-label' }, 'Image URL (https)'),
            h('input', {
              className: 'wallet-amount-input',
              type: 'url',
              'aria-label': 'Image URL (https)',
              placeholder: 'https://…',
              value: draft.imageUrl,
              onChange: e => setDraft(d => ({ ...d, imageUrl: e.target.value }))
            })
          ),
          h('div', null,
            h('div', { className: 'settings-label' }, 'Accent colour (#hex)'),
            h('input', {
              className: 'wallet-amount-input',
              'aria-label': 'Accent colour (#hex)',
              placeholder: '#1ea5ff',
              value: draft.accentColor,
              onChange: e => setDraft(d => ({ ...d, accentColor: e.target.value }))
            })
          )
        ),
        err && h('div', { className: 'wallet-error', role: 'alert' }, err),
        h('div', { className: 'cart-confirm-actions' },
          h('button', {
            className: 'btn btn-ghost',
            onClick: () => setEditing(null),
            disabled: busy
          }, 'Cancel'),
          h('button', {
            className: 'btn btn-accent',
            onClick: save,
            disabled: busy
          }, busy ? 'Saving…' : 'Save changes')
        ))
      )
    )
  );
}

// Ban-reason drawer — picker + textarea. Selecting a template fills
// the textarea; admin can still edit freely before submitting. Submit
// short-circuits on empty reasons (prevents accidental no-context bans).
function BanReasonDrawer({ user, templates, busy, onCancel, onSubmit }) {
  const [reason, setReason] = useState('');
  const [picked, setPicked] = useState('');
  // A template chip fills the reason; the caret goes there to edit it.
  const reasonRef = React.useRef(null);
  const busyRef = React.useRef(busy);
  busyRef.current = busy;
  useBackToClose(true, () => { if (!busyRef.current) onCancel(); });
  // Escape closes it, focus starts on the reason and goes back to the row's Ban.
  useEffect(() => {
    const opener = document.activeElement;
    const onKey = (e) => { if (e.key === 'Escape' && !busyRef.current) { e.stopPropagation(); onCancel(); } };
    document.addEventListener('keydown', onKey);
    reasonRef.current?.focus();
    return () => { document.removeEventListener('keydown', onKey); if (opener?.isConnected) opener.focus(); };
  }, []);
  const choose = (t) => { setPicked(t.id); setReason(t.reason); reasonRef.current?.focus(); };
  return h('div', {
    className: 'cart-confirm-backdrop',
    onClick: () => !busy && onCancel()
  },
    h('div', {
      className: 'cart-confirm-panel',
      onClick: e => e.stopPropagation(),
      role: 'dialog', 'aria-modal': 'true',
      'aria-labelledby': 'ban-reason-title'
    },
      h('div', { id: 'ban-reason-title', className: 'cart-confirm-title' },
        'Ban ', who(user)),
      h('div', { className: 'cart-confirm-sub' },
        "This signs them out for good and cancels their listings, offers, bids and buy orders. Open trades are cancelled and the buyer refunded; disputed trades and items already sent stay open for you to decide. The money in their wallet stays there. They are shown the reason."),
      // Inset like ReportListingDrawer: the panel itself has no padding.
      h('div', null,
      h('div', { className: 'wallet-tx-filter-row' },
        templates.map(t => h('button', {
          key: t.id,
          className: `wallet-tx-filter-chip ${picked === t.id ? 'active' : ''}`,
          'aria-pressed': picked === t.id,
          onClick: () => choose(t)
        }, t.label))
      ),
      h('textarea', {
        ref: reasonRef,
        value: reason,
        onChange: e => { setReason(e.target.value); setPicked(''); },
        maxLength: 500,
        'aria-label': 'Ban reason', placeholder: 'Ban reason (3–500 chars)'
      })),
      h('div', { className: 'cart-confirm-actions' },
        h('button', {
          className: 'btn btn-ghost',
          disabled: busy,
          onClick: onCancel
        }, 'Cancel'),
        h('button', {
          className: 'btn btn-danger',
          disabled: busy || !reason.trim() || reason.trim().length < 3,
          onClick: () => onSubmit(reason)
        }, busy ? 'Banning…' : 'Ban user')
      )
    )
  );
}

function AdminUsersTab({ me }) {
  const [rows, setRows] = useState(null);
  const [search, setSearch] = useState(() => new URLSearchParams(window.location.search).get('q') || '');
  // Role/status chip filter — applied client-side on the loaded rows so
  // admins can narrow to "show me every CSR" or "show me the banned
  // accounts" without a server round-trip. Backend still filters by
  // search text (display name / Steam ID).
  const [roleFilter, setRoleFilter] = useState('ALL');
  const [busy, setBusy] = useState(false);
  // User detail sub-modal: loaded lazily when an admin clicks a row.
  // Shows trades + reviews received + public profile fields. Read-only
  // panel — write actions stay on the row actions so they're audited.
  const [detailUser, setDetailUser]   = useState(null);
  const [detailData, setDetailData]   = useState(null);
  const [detailTry, setDetailTry]     = useState(0);
  // Staff-only notes draft editor — separate from detailData because
  // it's user-editable + its own PUT. Persisted by the Save button.
  const [notesDraft, setNotesDraft]   = useState('');
  const [notesSaving, setNotesSaving] = useState(false);
  // Batch 765 — role/banned filter now goes server-side so a user
  // searching for "all admins" gets every admin, not just the ones
  // that happened to be in the first 200-row page. When the filter
  // chip is ALL, we skip the role param entirely (the fast findAll
  // path on the service keeps the cold open snappy). BANNED is a
  // special case — it's a status filter, not a role — so we map it
  // to `banned=true` without constraining role.
  const usersReqId = React.useRef(0);
  const load = useCallback(async () => {
    const opts = { search: pasted(search).user };
    if (roleFilter === 'BANNED') {
      opts.banned = true;
    } else if (roleFilter !== 'ALL') {
      opts.role = roleFilter;
      opts.banned = false;  // role chips mean "active of this role" — hide banned
    }
    // Search fires per keystroke: only the newest reply may land, or a slow
    // "al" could finish over "alice". false = the load failed.
    const reqId = ++usersReqId.current;
    const data = await adminUsers(opts);
    if (reqId !== usersReqId.current) return;
    setRows(Array.isArray(data) ? data : false);
  }, [search, roleFilter]);
  useEffect(() => { load(); }, [load]);
  // A credit whose reply was lost went through after all: show the new balance.
  useEffect(() => {
    const on = () => { load(); };
    window.addEventListener('sb:money-settled', on);
    return () => window.removeEventListener('sb:money-settled', on);
  }, [load]);
  useEffect(() => {
    if (!detailUser) { setDetailData(null); setNotesDraft(''); return; }
    let alive = true;
    (async () => {
      try {
        // Public stall + reviews + staff notes for a quick at-a-glance card.
        // Batch 549 — pull the consolidated summary alongside the
        // existing stall + reviews calls so the drawer shows wallet
        // balance, dispute counts, 2FA state without bouncing tabs.
        // Batch 568 — also pull the recent transactions so fraud
        // triage can scan the money trail inline.
        // Batch 579 — pull the user's audit-log timeline (subject
        // filter) so staff sees a chronological activity feed inline
        // instead of bouncing to the Audit tab.
        // Every leg has a .catch fallback — without one on the two raw
        // fetches, a network failure rejected the whole Promise.all, the
        // outer catch swallowed it, and detailData stayed null → the
        // drawer spinner hung forever with no way out but closing it.
        const [stall, reviews, notes, summary, transactions, activity] = await Promise.all([
          fetch(`/api/listings/stall/${detailUser.id}`, { credentials: 'same-origin' }).then(r => r.ok ? r.json() : null).catch(() => null),
          fetch(`/api/reviews/user/${detailUser.id}`,   { credentials: 'same-origin' }).then(r => r.ok ? r.json() : []).catch(() => []),
          adminReadNotes(detailUser.id).catch(() => null),
          adminUserSummary(detailUser.id),
          adminUserTransactions(detailUser.id),
          adminAudit({ subject: detailUser.id }).catch(() => null)
        ]);
        if (alive) {
          setDetailData({
            stall, reviews: Array.isArray(reviews) ? reviews : [],
            summary, transactions, notesOk: !!notes,
            // Left out silently, a failed part read as "nothing there".
            missing: [!summary && 'wallet and security', !transactions && 'wallet history', !notes && 'staff notes', !activity && 'activity'].filter(Boolean),
            activity: Array.isArray(activity) ? activity.slice(0, 20) : []
          });
          setNotesDraft(notes?.adminNotes || '');
        }
      } catch (_) {}
    })();
    return () => { alive = false; };
  }, [detailUser?.id, detailTry]);
  useBackToClose(!!detailUser, () => setDetailUser(null));
  // Escape closes the detail drawer (the admin panel leaves Escape to a
  // .cart-confirm-backdrop), and focus goes back to the row's 🔎 button.
  useEffect(() => {
    if (!detailUser) return;
    const opener = document.activeElement;
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); setDetailUser(null); } };
    document.addEventListener('keydown', onKey);
    // Move focus into the drawer, as the catalogue Edit drawer does.
    const raf = requestAnimationFrame(() => {
      document.getElementById('admin-user-detail-title')?.closest('[role="dialog"]')?.focus({ preventScroll: true });
    });
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKey);
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
    };
  }, [detailUser?.id]);

  // Ban-reason templates surface from the prompt dialog — admins can
  // pick a standard reason (fraud, chargeback, abuse, scam, ToS) to
  // keep ban reasons consistent across the team. Typing anything custom
  // still works; the picker just saves keystrokes.
  const [banTarget, setBanTarget] = useState(null);
  const BAN_TEMPLATES = [
    { id: 'fraud',      label: 'Fraud / stolen account', reason: 'Account flagged for fraudulent activity — linked to stolen wallet or Steam account.' },
    { id: 'chargeback', label: 'Chargeback abuse',       reason: 'Deposit reversed via credit card chargeback after receiving items.' },
    { id: 'scam',       label: 'Scam / misrepresented item', reason: 'Multiple buyers reported receiving items that did not match the listing description.' },
    { id: 'abuse',      label: 'Harassment / abuse',     reason: 'Abusive language toward other users or staff in support tickets.' },
    { id: 'tos',        label: 'ToS violation',          reason: `Violation of ${BRAND.name} Terms of Service.` }
  ];
  const doBan = async (u) => setBanTarget(u);
  const submitBan = async (reason) => {
    if (!banTarget || !reason || !reason.trim()) { setBanTarget(null); return; }
    const label = banTarget.displayName || banTarget.steamId64;
    setBusy(true);
    try {
      const res = await adminBanUser(banTarget.id, reason.trim());
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      setBanTarget(null);
      await load();
      // Batch 944 — confirm toast on destructive role changes. Ban
      // cancels all listings/offers/trades + kicks all sessions, so
      // "did it go through?" is the first thing an admin checks.
      toast(`${label} banned — listings cancelled, sessions wiped, audit logged.`, 'ok');
    } finally { setBusy(false); }
  };
  const doUnban = async (u) => {
    if (!await askConfirm({ title: `Unban ${who(u)}?`, body: 'They can sign in, trade and withdraw again. Listings and trades cancelled by the ban are not brought back.', confirmLabel: 'Unban', cancelLabel: 'Keep banned' })) return;
    const label = u.displayName || u.steamId64;
    setBusy(true);
    try {
      const res = await adminUnbanUser(u.id);
      if (res && res.error) { toast(res.error, 'err'); return; }
      await load();
      toast(`${label} unbanned — they can sign in again.`, 'ok');
    } finally { setBusy(false); }
  };
  const doForceLogout = async (u) => {
    if (!await askConfirm({
      title: `Revoke every live session for ${who(u)}?`, body: "They'll have to sign in again on every device. The account is NOT banned — this is just a session wipe.",
      confirmLabel: 'Revoke sessions', cancelLabel: 'Keep sessions', danger: true
    })) return;
    setBusy(true);
    try {
      const res = await adminForceLogout(u.id);
      if (res && (res.code || res.error)) { toast(res.message || res.error, 'err'); return; }
      toast(`Sessions revoked for ${u.displayName || 'user'}`, 'ok');
    } finally { setBusy(false); }
  };
  const doGrant = async (u) => {
    if (!await askConfirm({ title: `Grant ADMIN role to ${who(u)}?`, body: 'They can do everything here: pay out and refund money, ban users and make other admins.', confirmLabel: 'Grant ADMIN', cancelLabel: "Don't grant", danger: true })) return;
    const label = u.displayName || u.steamId64;
    setBusy(true);
    try {
      const res = await adminGrant(u.id);
      if (res && res.error) { toast(res.error, 'err'); return; }
      await load();
      // Batch 943 — confirm role change. Silent success meant an admin
      // granting role at the end of a long shift had to reload the row
      // to verify the promotion landed.
      toast(`${label} granted ADMIN — action logged in audit trail.`, 'ok');
    } finally { setBusy(false); }
  };
  const doRevoke = async (u) => {
    if (!await askConfirm({ title: `Revoke ADMIN role from ${who(u)}?`, confirmLabel: 'Revoke ADMIN', cancelLabel: 'Keep role', danger: true })) return;
    const label = u.displayName || u.steamId64;
    setBusy(true);
    try {
      const res = await adminRevoke(u.id);
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      await load();
      toast(`ADMIN role revoked from ${label} — they now have USER-level access.`, 'ok');
    } finally { setBusy(false); }
  };
  const doGrantCsr = async (u) => {
    if (!await askConfirm({
      title: `Grant CSR role to ${who(u)}?`, body: "They'll see the Customer Service panel and can handle tickets + issue small goodwill credits.",
      confirmLabel: 'Grant CSR', cancelLabel: "Don't grant"
    })) return;
    const label = u.displayName || u.steamId64;
    setBusy(true);
    try {
      const res = await adminGrantCsr(u.id);
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      await load();
      toast(`${label} granted CSR — they can now handle tickets and issue goodwill credits.`, 'ok');
    } finally { setBusy(false); }
  };
  const doRevokeCsr = async (u) => {
    if (!await askConfirm({ title: `Revoke CSR role from ${who(u)}?`, confirmLabel: 'Revoke CSR', cancelLabel: 'Keep role', danger: true })) return;
    const label = u.displayName || u.steamId64;
    setBusy(true);
    try {
      const res = await adminRevokeCsr(u.id);
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      await load();
      toast(`CSR role revoked from ${label} — they now have USER-level access.`, 'ok');
    } finally { setBusy(false); }
  };
  const doCredit = async (u) => {
    const label = who(u);
    const form = await askForm({
      title: `Adjust wallet for ${label}`, body: NOTE_HINT, confirmLabel: 'Review adjustment', cancelLabel: 'Leave wallet as is',
      fields: [
        { name: 'amount', label: 'Amount in $ (positive credits, negative debits)', required: true,
          validate: v => moneyInputError(v) || (isNaN(parseMoneyInput(v)) ? 'Enter a number' : parseMoneyInput(v) === 0 ? 'Amount must be non-zero' : null) },
        { name: 'note', label: 'Note (internal, audit log)', required: true }
      ]
    });
    if (!form) return;
    const amt = parseMoneyInput(form.amount);
    const note = form.note;
    // Confirm before moving money — a fat-fingered amount debits a user
    // instantly otherwise. Spell out direction + amount + target so the
    // admin can catch a mistyped value before it lands in the ledger.
    const verb = amt >= 0 ? 'CREDIT' : 'DEBIT';
    if (!await askConfirm({
      title: `${verb} ${usdAmount(Math.abs(amt))} ${amt >= 0 ? 'to' : 'from'} the wallet of ${label}?`, body: 'This adjusts the balance immediately and is logged in the audit trail.',
      confirmLabel: `${amt >= 0 ? 'Credit' : 'Debit'} ${usdAmount(Math.abs(amt))}`, cancelLabel: 'Leave wallet as is', danger: amt < 0, careful: true
    })) return;
    setBusy(true);
    try {
      const res = await adminCreditWallet(u.id, amt, note);
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      // Pre-fix: the user-list table row binds to `r.walletBalance`, but
      // doCredit didn't re-fetch the list — so the column kept showing the
      // pre-adjustment number. The toast confirmed the new balance, then
      // the row contradicted it. Refresh keeps both surfaces in sync.
      await load();
      const direction = amt >= 0 ? 'credited' : 'debited';
      toast(`${label} ${direction} ${usdAmount(Math.abs(amt))} — new balance ${usdAmount(res.newBalance)}.`, 'ok');
    } finally { setBusy(false); }
  };

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-bar' },
      h('input', {
        className: 'price-input staff-grow', 
        placeholder: 'Search by name, Steam ID…',
        'aria-label': 'Search by name, Steam ID, user id or link',
        value: search,
        onChange: e => setSearch(e.target.value),
        onKeyDown: e => { if (e.key === 'Enter') load(); }
      }),
      h('button', { className: 'btn btn-accent', onClick: load }, 'Search'),
      // CSV export — hands the admin whatever's currently in the view
      // (honors the `search` filter) via the server-rendered endpoint.
      h('a', {
        className: 'btn btn-ghost',
        // Carry the role / banned chip too: "Banned" used to export everyone.
        href: (() => {
          const p = new URLSearchParams();
          if (search) p.set('search', pasted(search).user);
          if (roleFilter === 'BANNED') p.set('banned', 'true');
          else if (roleFilter !== 'ALL') { p.set('role', roleFilter); p.set('banned', 'false'); }
          const qs = p.toString();
          return '/api/admin/users.csv' + (qs ? '?' + qs : '');
        })(),
        title: 'Export the current user list as a CSV'
      }, 'CSV')
    ),
    // Role / status chip filter — applied below the search. The filter
    // runs server-side, so the loaded rows only describe the active chip:
    // only that chip carries a count, and the row stays up on an empty
    // result so "All" is always there to go back to.
    Array.isArray(rows) && (() => {
      return h('div', { className: 'staff-bar' },
        [
          { id: 'ALL',    label: 'All' },
          { id: 'USER',   label: 'Users' },
          { id: 'CSR',    label: 'CSRs' },
          { id: 'ADMIN',  label: 'Admins' },
          { id: 'BANNED', label: 'Banned' }
        ].map(opt => h('button', {
          key: opt.id,
          className: `wallet-tx-filter-chip ${roleFilter === opt.id ? 'active' : ''}`,
          'aria-pressed': roleFilter === opt.id,
          // Batch 765 — chips are always clickable. Previously the
          // disabled flag looked at count===0 (a client-side computation
          // over the loaded rows), which became misleading after we
          // moved the filter server-side: if the user picked ADMIN, all
          // counts for other kinds dropped to 0 in the loaded set, so
          // those chips disabled themselves. Clicking re-fetches with
          // the new filter, which is the actual source of truth.
          onClick: () => setRoleFilter(opt.id)
        // The server returns the newest 200 users at most, so a full page
        // is "200+", not the user count.
        }, roleFilter === opt.id ? `${opt.label} · ${rows.length >= 200 ? '200+' : rows.length}` : opt.label))
      );
    })(),
    (() => {
      // Batch 765 — the filter now runs server-side; rows already
      // represents the filter result. Keep the variable for readability
      // below + defensive re-filter in case role goes stale between a
      // refetch and a chip click.
      if (rows === false) {
        return h('div', { className: 'wallet-error', role: 'alert' }, "Couldn't load users. ",
          h('button', { className: 'btn btn-sm', onClick: load }, 'Retry'));
      }
      const visibleRows = rows === null ? null : (roleFilter === 'ALL'
        ? rows
        : roleFilter === 'BANNED' ? rows.filter(r => r.banned)
        : rows.filter(r => (r.role || 'USER') === roleFilter && !r.banned));
      return visibleRows === null
      ? h('div', { className: 'spinner' })
      : visibleRows.length === 0
        ? h('div', { className: 'empty-inline' },
            h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'group', size: 26 })),
            h('div', null,
              rows.length === 0 ? 'No matching users.' : `No users match filter "${roleFilter.toLowerCase()}".`))
        : h('table', { className: 'db-table' },
            h('thead', null, h('tr', null,
              h('th', null, 'User'),
              h('th', null, 'Steam ID'),
              h('th', null, 'Role'),
              h('th', null, 'Status'),
              h('th', { className: 'right' }, 'Actions'))),
            h('tbody', null, visibleRows.map(u => h('tr', { key: u.id, className: 'db-row' },
              h('td', null,
                h('div', { className: 'db-item-cell' },
                  h(Avatar, { src: u.avatarUrl, name: u.displayName, alt: '', className: 'staff-avatar-s' }),
                  h('div', null,
                    h('div', { className: 'db-name' }, u.displayName || 'Player'),
                    h('div', { className: 'db-sub' }, '#' + u.id)
                  )
                )
              ),
              h('td', { 'data-label': 'Steam ID', className: 'db-mono' }, u.steamId64),
              h('td', { 'data-label': 'Role' },
                h('span', { className: u.role === 'ADMIN' ? 'tag tag-bad' : u.role === 'CSR' ? 'tag tag-info' : 'tag' }, u.role || 'USER')
              ),
              h('td', { 'data-label': 'Status' },
                u.banned
                  ? h('span', { className: 'tag tag-bad' }, 'BANNED')
                  : h('span', { className: 'is-ok' }, 'active')
              ),
              h('td', { className: 'right' },
                h('div', { className: 'row-actions' },
                  h('button', {
                    className: 'btn btn-ghost btn-sm',
                    onClick: () => setDetailUser(u),
                    title: 'View user detail',
                    'aria-label': `View user detail for ${u.displayName || ('user #' + u.id)}`
                  }, 'View'),
                  h('button', { className: 'btn btn-ghost btn-sm', disabled: busy, onClick: () => doCredit(u), 'aria-label': `Adjust wallet for ${u.displayName || ('user #' + u.id)}` }, 'Wallet'),
                  u.role === 'USER'
                    ? h('button', { className: 'btn btn-ghost btn-sm', disabled: busy, onClick: () => doGrantCsr(u), title: 'Grant CSR role', 'aria-label': `Grant CSR role to ${u.displayName || ('user #' + u.id)}` }, 'Add CSR')
                    : u.role === 'CSR'
                      ? h('button', { className: 'btn btn-ghost btn-sm', disabled: busy, onClick: () => doRevokeCsr(u), title: 'Revoke CSR role', 'aria-label': `Revoke CSR role from ${u.displayName || ('user #' + u.id)}` }, 'Remove CSR')
                      : null,
                  u.role !== 'ADMIN'
                    ? h('button', { className: 'btn btn-ghost btn-sm', disabled: busy, onClick: () => doGrant(u), 'aria-label': `Grant admin role to ${u.displayName || ('user #' + u.id)}` }, 'Add admin')
                    : (me?.id !== u.id && h('button', { className: 'btn btn-ghost btn-sm', disabled: busy, onClick: () => doRevoke(u), 'aria-label': `Revoke admin role from ${u.displayName || ('user #' + u.id)}` }, 'Remove admin')),
                  // Force-logout — revoke every live session without banning.
                  // Hidden on self (the admin has logout-all on their own
                  // profile) and on already-banned users (ban already
                  // bumps sessionEpoch).
                  me?.id !== u.id && !u.banned && h('button', {
                    className: 'btn btn-ghost btn-sm',
                    disabled: busy, onClick: () => doForceLogout(u),
                    title: 'Revoke every live session (does not ban)',
                    // Every row's buttons otherwise read the same to a screen reader.
                    'aria-label': `Force logout ${u.displayName || ('user #' + u.id)}`
                  }, 'Force logout'),
                  u.banned
                    ? h('button', { className: 'btn btn-ghost btn-sm', disabled: busy, onClick: () => doUnban(u), 'aria-label': `Unban ${u.displayName || ('user #' + u.id)}` }, 'Unban')
                    // Hide Ban on self — banning your own admin account
                    // locks you out of the panel and bumps your session
                    // epoch. The Force-logout button below already guards
                    // self; Ban (a strict superset of force-logout) was
                    // missing the same check.
                    : (me?.id !== u.id && h('button', { className: 'btn btn-danger btn-sm', disabled: busy, onClick: () => doBan(u), 'aria-label': `Ban ${u.displayName || ('user #' + u.id)}` }, 'Ban'))
                )
              )
            )))
          );
    })(),
    // Ban-reason picker drawer — opens on "Ban" click with templates +
    // a free-text textarea. Admins pick a template to populate the box
    // and can still edit before submitting. Keeps ban-reason text
    // consistent across the team without blocking custom entries.
    banTarget && h(BanReasonDrawer, {
      user: banTarget,
      templates: BAN_TEMPLATES,
      busy,
      onCancel: () => setBanTarget(null),
      onSubmit: submitBan
    }),
    // User detail drawer — read-only snapshot (public stall + reviews)
    // so admins can eyeball a user's activity without scavenging the UI.
    // Backed by the existing public endpoints; no new surface area.
    detailUser && h('div', {
      className: 'cart-confirm-backdrop',
      onClick: () => setDetailUser(null)
    },
      h('div', {
        className: 'cart-confirm-panel staff-wide',
        onClick: e => e.stopPropagation(),
        // A modal over the Users table: name it after the user and take focus.
        role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'admin-user-detail-title',
        tabIndex: -1
      },
        h('div', { className: 'staff-person' },
          h(Avatar, { src: detailUser.avatarUrl, name: detailUser.displayName, alt: '', className: 'staff-avatar', style: { width: 56, height: 56 } }),
          h('div', { className: 'staff-person-main' },
            h('div', { className: 'cart-confirm-title', id: 'admin-user-detail-title' }, detailUser.displayName || 'Player'),
            h('div', { className: 'cart-confirm-sub' },
              `Steam ID ${detailUser.steamId64} · #${detailUser.id} · role ${detailUser.role || 'USER'}`)
          ),
          h('a', {
            className: 'btn btn-ghost btn-sm',
            href: `/stall/${detailUser.id}`, target: '_blank', rel: 'noopener noreferrer'
          }, 'Open stall ', h(LineIcon, { name: 'external' })),
          // Batch 589 — listings CSV drill-down. Shown unconditionally
          // (a brand-new user with zero listings gets an empty CSV,
          // which is more useful than hiding the button).
          h('a', {
            className: 'btn btn-ghost btn-sm',
            href: `/api/admin/users/${detailUser.id}/listings.csv`,
            title: 'Full listing history (ACTIVE / SOLD / CANCELLED) as CSV'
          }, 'Listings CSV'),
          // Quick-jump to the audit log filtered on this user as the
          // subject. Same page the admin would land on if they typed
          // the id into the audit filter — just one click instead.
          h('a', {
            className: 'btn btn-ghost btn-sm',
            // The Audit Log tab reads ?subject= on mount (the Fraud tab links it the same way).
            href: `/admin?tab=audit&subject=${detailUser.id}`,
            onClick: (e) => {
              e.preventDefault();
              const to = `/admin?tab=audit&subject=${detailUser.id}`;
              setDetailUser(null);
              navigate(to);
              requestAnimationFrame(() => document.getElementById('admin-tab-audit')?.focus());
            }
          }, 'Audit'),
          // Batch 580 — direct message. One-off heads-up ("your email
          // is still unverified and you're about to miss out on
          // withdrawal") that pushes a bell notification to just this
          // user. Goes through ADMIN_MESSAGE kind; server rejects
          // banned targets so buttons stay safe.
          h('button', {
            className: 'btn btn-ghost btn-sm',
            title: 'Send this user a direct bell notification',
            onClick: async () => {
              const targetId = detailUser.id;
              const msg = await askForm({
                title: `Message ${detailUser.displayName || ('#' + detailUser.id)}`, confirmLabel: 'Send message', cancelLabel: "Don't send",
                fields: [
                  { name: 'title', label: 'Title', required: true, maxLength: 120 },
                  { name: 'body', label: 'Body (optional)', multiline: true, maxLength: 500 }
                ]
              });
              if (!msg) return;
              const res = await adminMessageUser(targetId, msg.title, msg.body, '');
              if (res && (res.error || res.code)) {
                toast(res.message || res.error || 'Could not send message', 'err');
                return;
              }
              toast('Message sent. It is in their notifications.', 'ok');
            }
          }, 'Message'),
          // Reset 2FA — support flow for users who have lost access to
          // their TOTP authenticator. Admin-gated action (not CSR). The
          // target gets a notification + must re-enrol next session.
          h('button', {
            className: 'btn btn-ghost btn-sm',
            title: 'Reset the user\'s two-factor authentication',
            onClick: async () => {
              const label = detailUser.displayName || ('#' + detailUser.id);
              // Capture the target id at click time — if the admin closes
              // the drawer or opens a different user mid-flight, the patch
              // below would otherwise flip the wrong user's 2FA chip.
              const targetId = detailUser.id;
              const note = await askText({
                title: `Reset 2FA for ${label}?`,
                body: "They'll need to re-enrol from Profile → Personal Info next time they sign in.",
                label: 'Note (internal, audit log)', required: true,
                confirmLabel: 'Reset 2FA', cancelLabel: 'Keep 2FA', danger: true
              });
              if (!note) return;
              const res = await adminReset2fa(targetId, note);
              if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
              // Pre-fix: the Security health-card shows `summary.twoFactorEnabled`
              // ("🔐 2FA" → "○ 2FA"). Reset flipped the server-side flag but
              // the local summary kept the old value until the drawer was
              // reopened, contradicting the toast. In-place patch keeps the
              // card honest. Gate the patch on detailUser.id === targetId so
              // a drawer switch during the await doesn't leak state.
              setDetailData(d => d && d.summary && detailUser?.id === targetId
                ? { ...d, summary: { ...d.summary, twoFactorEnabled: false } }
                : d);
              // Batch 944 — name the user in the toast so staff see which
              // reset just landed when bulk-supporting multiple accounts.
              toast(`2FA reset for ${label} — they'll re-enrol on next sign-in.`, 'ok');
            }
          }, 'Reset 2FA'),
          // Wallet freeze (batch 509). Softer than ban — halts money-in/out
          // on this wallet without nuking listings / offers / trades. Two
          // buttons because we don't have the wallet's current frozen
          // state in the detail drawer; both paths are idempotent so a
          // wrong click is a no-op.
          !detailData?.summary?.walletFrozen && h('button', {
            className: 'btn btn-danger btn-sm',
            title: 'Freeze this wallet: no deposits, withdrawals or buying. Their listings keep selling.',
            onClick: async () => {
              const label = detailUser.displayName || ('#' + detailUser.id);
              // Capture target — same drawer-switch race as Reset 2FA above.
              const targetId = detailUser.id;
              const reason = await askText({
                title: `Freeze wallet for ${label}?`, body: FREEZE_FACTS, label: 'Reason (shown to the user)', required: true,
                confirmLabel: 'Freeze wallet', cancelLabel: 'Leave it open', danger: true
              });
              if (!reason) return;
              const res = await adminFreezeWallet(targetId, reason.trim());
              if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
              // Pre-fix: the Wallet health-card at the top of the drawer
              // reads `summary.walletFrozen` and stayed "Active" until the
              // drawer was reopened. Patch the local summary so the card
              // flips to "❄ FROZEN" the moment the toast fires. Skip the
              // patch when the drawer has moved to a different user.
              setDetailData(d => d && d.summary && detailUser?.id === targetId
                ? { ...d, summary: { ...d.summary, walletFrozen: true, walletFrozenReason: reason.trim() } }
                : d);
              // Batch 944 — name the user in the toast. Previously generic
              // "Wallet frozen." reading made bulk triaging harder.
              toast(res.noChange
                ? `${label}'s wallet already frozen — no-op.`
                : `${label}'s wallet frozen: no deposits, withdrawals or buying. Their listings can still be bought. The user sees the reason.`,
                'ok');
            }
          }, 'Freeze wallet'),
          detailData?.summary?.walletFrozen !== false && h('button', {
            className: 'btn btn-ghost btn-sm',
            title: 'Unfreeze this wallet — restores deposit / withdraw / purchase.',
            onClick: async () => {
              const label = detailUser.displayName || ('#' + detailUser.id);
              // Capture target — drawer-switch race same as Freeze above.
              const targetId = detailUser.id;
              if (!await askConfirm({ title: `Unfreeze wallet for ${label}?`, body: 'They can deposit, withdraw and buy again at once.', confirmLabel: 'Unfreeze wallet', cancelLabel: 'Keep frozen' })) return;
              const res = await adminUnfreezeWallet(targetId);
              if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
              // Same in-place patch as Freeze above so the Wallet health-card
              // flips to "Active" without a drawer reopen. Skip the patch
              // when the drawer has moved on to a different user.
              setDetailData(d => d && d.summary && detailUser?.id === targetId
                ? { ...d, summary: { ...d.summary, walletFrozen: false, walletFrozenReason: null } }
                : d);
              toast(res.noChange
                ? `${label}'s wallet already unfrozen — no-op.`
                : `${label}'s wallet unfrozen — money-in/out restored.`,
                'ok');
            }
          }, 'Unfreeze wallet')
        ),
        detailData === null
          ? h('div', { className: 'spinner' })
          : h('div', null,
              detailData.missing.length > 0 && h('div', { className: 'wallet-error', role: 'alert' }, `Couldn't load: ${detailData.missing.join(', ')}. `,
                h('button', { className: 'btn btn-sm', onClick: () => { setDetailData(null); setDetailTry(n => n + 1); } }, 'Retry')),
              h('div', { className: 'health-grid' },
                h('div', { className: 'health-card' },
                  h('div', { className: 'health-card-label' }, 'Active listings'),
                  h('div', { className: 'health-card-value' }, (detailData.stall?.count ?? '—').toString()),
                  h('div', { className: 'health-card-hint' }, detailData.stall?.away ? 'Seller is away' : 'Visible to buyers')
                ),
                h('div', { className: 'health-card' },
                  h('div', { className: 'health-card-label' }, 'Lifetime sales'),
                  h('div', { className: 'health-card-value' }, (detailData.stall?.seller?.soldCount ?? '—').toString()),
                  h('div', { className: 'health-card-hint' }, detailData.stall?.seller?.verified ? 'Verified' : 'Not verified')
                ),
                h('div', { className: 'health-card' },
                  h('div', { className: 'health-card-label' }, 'Reviews'),
                  h('div', { className: 'health-card-value', ...(detailData.stall?.rating?.count ? { role: 'img', 'aria-label': `Rated ${Number(detailData.stall.rating.average || 0).toFixed(1)} out of 5` } : {}) },
                    detailData.stall?.rating?.count
                      ? [Number(detailData.stall.rating.average || 0).toFixed(1) + ' ', h(LineIcon, { key: 's', name: 'star', size: 16, fill: true })]
                      : '—'
                  ),
                  h('div', { className: 'health-card-hint' }, `${detailData.stall?.rating?.count ?? 0} review${detailData.stall?.rating?.count === 1 ? '' : 's'}`)
                )
              ),
              // Batch 549 — consolidated staff summary strip. Wallet +
              // dispute + account-security signals at a glance so staff
              // don't have to cross-reference the Withdrawals / Disputes
              // tabs to answer "is this user safe to act on right now?"
              detailData.summary && h('div', { className: 'health-grid' },
                h('div', { className: 'health-card' },
                  h('div', { className: 'health-card-label' }, 'Wallet balance'),
                  h('div', { className: 'health-card-value' },
                    detailData.summary.walletBalance != null
                      ? fmt(detailData.summary.walletBalance)
                      : '—'),
                  h('div', { className: `health-card-hint ${detailData.summary.walletFrozen ? 'is-bad' : ''}` },
                    detailData.summary.walletFrozen
                      ? 'FROZEN' + (detailData.summary.walletFrozenReason ? ' · ' + detailData.summary.walletFrozenReason : '')
                      : 'Active')
                ),
                h('div', { className: 'health-card' },
                  h('div', { className: 'health-card-label' }, 'Disputes'),
                  h('div', { className: `health-card-value ${(detailData.summary.activeDisputes || 0) > 0 ? 'is-warn' : ''}` },
                    (detailData.summary.activeDisputes ?? 0).toString()),
                  h('div', { className: 'health-card-hint' },
                    `active · ${detailData.summary.lifetimeDisputes ?? 0} lifetime`)
                ),
                h('div', { className: 'health-card' },
                  h('div', { className: 'health-card-label' }, 'Pending withdraw'),
                  h('div', { className: 'health-card-value' },
                    detailData.summary.pendingWithdrawAmt != null
                      ? fmt(detailData.summary.pendingWithdrawAmt)
                      : fmt(0)),
                  h('div', { className: 'health-card-hint' },
                    `${detailData.summary.openTrades ?? 0} open trade${(detailData.summary.openTrades ?? 0) === 1 ? '' : 's'}`)
                ),
                h('div', { className: 'health-card' },
                  h('div', { className: 'health-card-label' }, 'Security'),
                  h('div', { className: 'health-card-value' },
                    (detailData.summary.twoFactorEnabled ? '2FA on' : '2FA off')),
                  h('div', { className: 'health-card-hint' },
                    detailData.summary.email
                      ? detailData.summary.email + (detailData.summary.emailVerified ? '' : ' (unverified)')
                      : 'No email on file')
                ),
                // Batch 552 — ship-time card. Same 90-day median metric
                // the public stall surfaces, but with the sample count
                // shown explicitly so fraud staff can distinguish
                // "ships fast + 50 trades of evidence" from "one lucky
                // fast trade, otherwise ghosts." Hidden when the
                // account has never shipped (typicalShipMs=null = below
                // the 3-sample floor).
                (() => {
                  const ms = detailData.summary.typicalShipMs;
                  const samples = detailData.summary.typicalShipSamples || 0;
                  let value, hint, color = null;
                  if (ms != null) {
                    if (ms < 3_600_000)           value = Math.max(1, Math.round(ms / 60_000)) + 'm';
                    else if (ms < 24 * 3_600_000) value = Math.max(1, Math.round(ms / 3_600_000)) + 'h';
                    else                          value = Math.max(1, Math.round(ms / (24 * 3_600_000))) + 'd';
                    hint = `based on ${samples} trade${samples === 1 ? '' : 's'} · 90d window`;
                    color = ms < 4 * 3_600_000 ? 'is-ok' : ms < 24 * 3_600_000 ? 'is-warn' : 'is-bad';
                  } else {
                    value = '—';
                    hint = samples > 0
                      ? `${samples}/3 trades · below noise floor`
                      : 'no completed trades';
                  }
                  return h('div', { className: 'health-card' },
                    h('div', { className: 'health-card-label' }, 'Typical ship'),
                    h('div', { className: `health-card-value ${color || ''}` }, value),
                    h('div', { className: 'health-card-hint' }, hint)
                  );
                })(),
                // Distinct-sign-in-IPs card (batch 603). 1-3 is normal;
                // 10+ in 30 days is a shared-credential / proxied flag
                // worth investigating. Color ramps from neutral → amber
                // → red so fraud triage can scan the drawer and spot
                // the outliers instantly. Hidden when we've observed
                // zero sign-in audit rows (pre-batch-408 account or
                // audit logs recently pruned).
                (() => {
                  const n = detailData.summary.distinctSignInIps30d || 0;
                  if (n === 0) return null;
                  const color = n >= 10 ? 'is-bad'
                    : n >= 5 ? 'is-warn'
                    : '';
                  return h('div', { className: 'health-card' },
                    h('div', { className: 'health-card-label' }, 'Distinct IPs · 30d'),
                    h('div', { className: `health-card-value ${color}` }, n.toString()),
                    h('div', { className: 'health-card-hint' },
                      n >= 10 ? 'many · shared or proxied?'
                        : n >= 5 ? 'heightened · worth a look'
                        : 'normal range')
                  );
                })(),
                // Active API keys card (batch 703). 0-5 is normal; 10+ is
                // a persistence-token red flag worth investigating in
                // conjunction with the sign-in-IP signal above. Hides
                // at zero so users with no keys don't get a noisy card.
                (() => {
                  const n = detailData.summary.activeApiKeys || 0;
                  if (n === 0) return null;
                  const color = n >= 10 ? 'is-bad'
                    : n >= 5 ? 'is-warn'
                    : '';
                  return h('div', { className: 'health-card' },
                    h('div', { className: 'health-card-label' }, 'Active API keys'),
                    h('div', { className: `health-card-value ${color}` }, n.toString()),
                    h('div', { className: 'health-card-hint' },
                      n >= 10 ? 'many · compromise risk'
                        : n >= 5 ? 'heightened · bot fleet?'
                        : 'normal range')
                  );
                })()
              ),
              // Staff notes editor — textarea + Save button. Notes are
              // @JsonIgnore'd on the entity so regular user-facing
              // endpoints never surface them. Cap mirrors the 4000-char
              // server cap.
              // Not when they failed to load: saving the empty box would wipe them.
              detailData.notesOk && h('div', { className: 'staff-block' },
                h('div', { className: 'staff-h' }, 'Staff notes (not visible to user)'),
                h('textarea', {
                  className: 'price-input',
                  placeholder: 'Internal context — ops observations, prior incidents, handoff notes between CSRs.',
                  'aria-label': 'Staff notes (not visible to user)',
                  value: notesDraft,
                  maxLength: 4000,
                  onChange: e => setNotesDraft(e.target.value)
                }),
                h('div', { className: 'staff-bar' },
                  h('button', {
                    className: 'btn btn-accent btn-sm',
                    // aria-disabled keeps focus on the button while it saves; repeat clicks are ignored meanwhile.
                    'aria-disabled': notesSaving || undefined,
                    onClick: async () => {
                      if (notesSaving) return;
                      setNotesSaving(true);
                      try {
                        const res = await adminWriteNotes(detailUser.id, notesDraft);
                        if (res && (res.error || res.code)) { toast(res.message || res.error, 'err'); return; }
                        // Every other mutating action in this file confirms
                        // with a toast — notes was the silent outlier, so an
                        // admin couldn't tell a save from a no-op.
                        toast(notesDraft.trim()
                          ? 'Staff notes saved.'
                          : 'Staff notes cleared.', 'ok');
                      } finally { setNotesSaving(false); }
                    }
                  }, notesSaving ? 'Saving…' : 'Save notes'),
                  h('span', { className: 'cell-sub' },
                    `${notesDraft.length}/4000`)
                )
              ),
              detailData.reviews.length > 0 && h('div', null,
                h('div', { className: 'staff-h' }, 'Most recent reviews'),
                detailData.reviews.slice(0, 6).map(r => h('div', { key: r.id, className: 'staff-row staff-review' },
                  h('div', { className: 'cell-sub' },
                    h('span', { role: 'img', 'aria-label': `${r.rating} out of 5 stars` }, [1, 2, 3, 4, 5].map(n => h(LineIcon, { key: n, name: 'star', fill: n <= r.rating }))),
                    ' · ', r.fromDisplayName || 'Anonymous',
                    ' · ', new Date(r.createdAt).toLocaleDateString()
                  ),
                  r.comment && h('div', { dir: 'auto', className: 'staff-text' }, r.comment)
                ))
              ),
              // Batch 568 — inline wallet-transaction history for fraud
              // triage. Scrollable table capped at 100 rows (server cap
              // matches). Colors inbound rows green, outbound red.
              // Shows raw stripeReference so ops can cross-reference a
              // specific Stripe session id when a chargeback lands.
              detailData.transactions && detailData.transactions.length > 0 && h('div', null,
                h('div', { className: 'staff-bar' },
                  h('div', { className: 'staff-h' },
                    `Wallet history · ${detailData.transactions.length} txn${detailData.transactions.length === 1 ? '' : 's'}`),
                  // Batch 586 — CSV download mirroring the inline table
                  // so ops can open the full per-user tx list in Excel
                  // when cross-referencing a Stripe chargeback.
                  h('a', {
                    className: 'btn btn-ghost btn-sm',
                    href: `/api/admin/users/${detailUser.id}/transactions.csv`,
                    title: 'Download this user\'s recent transactions as CSV'
                  }, 'CSV')
                ),
                h('div', { className: 'staff-scroll' },
                  h('table', { className: 'db-table' },
                    h('thead', null, h('tr', null,
                      h('th', null, 'ID'),
                      h('th', null, 'When'),
                      h('th', null, 'Type'),
                      h('th', { className: 'right' }, 'Amount'),
                      h('th', null, 'Status'),
                      h('th', null, 'Ref / Desc')
                    )),
                    h('tbody', null, detailData.transactions.map(tx => {
                      const inbound = tx.type === 'DEPOSIT' || tx.type === 'SALE' || tx.type === 'ADJUSTMENT_CREDIT'
                        // A refund that names no listing is a deposit sent back to the card: money out.
                        || (tx.type === 'REFUND' && tx.listingId != null);
                      return h('tr', { key: tx.id, className: 'db-row' },
                        h('td', { className: 'db-mono' }, tx.type === 'DEPOSIT' && tx.status === 'COMPLETED'
                          ? h('a', { className: 'staff-link', href: `/admin?tab=refunds&deposit=${tx.id}`, title: 'Open this deposit on the Refunds tab' }, '#' + tx.id)
                          : '#' + tx.id),
                        h('td', { 'data-label': 'When', className: 'db-mono cell-sub' },
                          new Date(tx.createdAt).toLocaleString()),
                        h('td', { 'data-label': 'Type' }, sentence(tx.type)),
                        h('td', { 'data-label': 'Amount', className: 'right db-mono ' + (inbound ? 'is-ok' : 'is-bad') },
                          (inbound ? '+' : '−') + fmt(parseFloat(tx.amount) || 0)),
                        h('td', { 'data-label': 'Status', className: `wallet-tx-status ${tx.status}` }, tx.status),
                        h('td', { 'data-label': 'Ref / Desc', className: 'cell-sub cell-clip' },
                          tx.stripeReference && !/^admin(_\d+)?$/.test(tx.stripeReference)
                            ? h('span', { title: tx.stripeReference }, tx.stripeReference)
                            : (tx.description || '—'))
                      );
                    }))
                  )
                )
              ),
              // Batch 579 — chronological activity feed from the audit
              // log for this subject user. Scrollable (20-row cap) so
              // it doesn't push the Close button off-screen on a busy
              // account. Each row shows the event type + timestamp +
              // short summary; clicking the row deep-links into the
              // Audit tab scoped to the event.
              detailData.activity && detailData.activity.length > 0 && h('div', null,
                h('div', { className: 'staff-h' },
                  `Activity timeline · ${detailData.activity.length} audit entr${detailData.activity.length === 1 ? 'y' : 'ies'}`),
                h('div', { className: 'staff-scroll' },
                  detailData.activity.map(a => h('div', {
                    key: a.id,
                    className: 'staff-row'
                  },
                    h('span', { className: 'mono cell-sub staff-who' },
                      a.createdAt ? new Date(a.createdAt).toLocaleString() : '—'),
                    h('span', { className: 'cell-state' },
                      sentence(a.eventType) || 'Unknown'),
                    h('span', {
                      className: 'cell-sub cell-clip',
                      title: a.summary || ''
                    }, a.summary || ''),
                    a.actorName && a.actorUserId !== detailUser.id && h('span', {
                      className: 'cell-sub',
                      title: `Action by ${a.actorName}`
                    }, 'by ', a.actorName)
                  ))
                )
              )
            ),
        h('div', { className: 'cart-confirm-actions' },
          h('button', {
            className: 'btn btn-accent',
            onClick: () => setDetailUser(null)
          }, 'Close')
        )
      )
    )
  );
}

function AdminTicketsTab() {
  const [list, setList]     = useState(null);
  const [viewing, setView]  = useState(null);
  const [reply, setReply]   = useState('');
  // A template chip fills the reply; the caret goes there so Enter sends it.
  const replyInputRef = React.useRef(null);
  const templateRef = React.useRef(null);
  // The people waiting for an answer, longest wait first.
  const [filter, setFilter] = useState('WAITING_STAFF');
  // Batch 576 — free-text search across subject / username / category.
  // Debounced at 300ms so typing doesn't thrash the server and the
  // request count stays sane on a long typed query.
  const [search, setSearch] = useState('');
  const [busy, setBusy]     = useState(false);

  // Only the newest request commits: a slow answer for an older search or
  // filter used to land last and replace the list for the current one.
  const loadSeqRef = React.useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const res = await adminTickets(filter, search);
    if (seq === loadSeqRef.current) setList(res);
  }, [filter, search]);
  useEffect(() => {
    const h = setTimeout(() => { load(); }, search ? 300 : 0);
    return () => clearTimeout(h);
  }, [load, search]);

  // Guard against a null return (safeJson yields null on 404/5xx) — an
  // unguarded setView(null) made a row click a silent no-op. Also guard
  // a missing `ticket` field so the detail view never renders half-data.
  // Only the ticket clicked last opens: a slow answer for an earlier row
  // used to land afterwards and swap the thread (or reopen one after Back).
  const openSeqRef = React.useRef(0);
  const open = async (id) => {
    const seq = ++openSeqRef.current;
    const t = await adminTicket(id);
    if (seq !== openSeqRef.current) return;
    if (!t || !t.ticket) { toast('Could not open that ticket — it may have been removed.', 'err'); return; }
    // A draft belongs to the ticket it was written on.
    setReply('');
    setView(t);
  };
  // A staff bell for a ticket carries `&ticket=<id>`: open that thread
  // instead of leaving staff to find it in the list.
  const ticketParam = new URLSearchParams(window.location.search).get('ticket');
  useEffect(() => {
    const id = Number(ticketParam);
    if (!Number.isFinite(id) || id <= 0) return;
    open(id);
    try {
      const qs = new URLSearchParams(window.location.search);
      qs.delete('ticket');
      window.history.replaceState({}, '', window.location.pathname + (qs.toString() ? '?' + qs.toString() : ''));
    } catch (_) {}
  }, [ticketParam]);
  // ← Tickets unmounts the thread; hand focus back to the row that opened it
  // instead of dropping it on the page.
  const backFocusRef = React.useRef(null);
  // Opening a ticket unmounts the row that had focus; move it to the
  // thread heading so keyboard focus doesn't fall to <body>.
  const threadHeadRef = React.useRef(null);
  const viewingId = viewing?.ticket?.id ?? null;
  useEffect(() => { if (viewingId != null) threadHeadRef.current?.focus(); }, [viewingId]);
  useLiveTicket(viewing, setView, adminTicket, threadHeadRef, load);
  useEffect(() => {
    if (viewing || backFocusRef.current == null) return;
    const id = backFocusRef.current;
    backFocusRef.current = null;
    // An answered ticket has left the waiting list: go on to the next one.
    (document.querySelector(`tr[data-ticket-row="${id}"]`) || document.querySelector('tr[data-ticket-row]'))?.focus();
  }, [viewing]);
  // Enter auto-repeat (or Enter then a click) re-entered this before the
  // async busy state landed and posted the reply twice; a ref latches now.
  const sendingRef = React.useRef(false);
  const sendReply = async () => {
    if (!reply.trim() || !viewing?.ticket || sendingRef.current) return;
    const t = viewing.ticket;
    sendingRef.current = true;
    setBusy(true);
    try {
      const res = await adminTicketReply(t.id, reply, seenId(viewing));
      if (res && res.error) {
        // The user wrote while this reply was typed: show it, keep the reply.
        const now = res.code === 'TICKET_HAS_NEW_MESSAGE' && await adminTicket(t.id);
        if (now && now.ticket) setView(now);
        toast(now ? res.error + ' Your reply is still in the box.' : res.error, 'err');
        return;
      }
      // Text typed while this one posted is the next reply: keep it.
      setReply(now => unsentText(now, reply));
      // The reply already landed — guard the refetch so a transient 5xx
      // doesn't `setView(null)` and eject the admin from the ticket they
      // just replied to. Keep the current thread on screen if it fails.
      const fresh = await adminTicket(t.id);
      if (fresh && fresh.ticket) setView(fresh);
      load();
      window.dispatchEvent(new Event('sb:admin-counts'));
      // Batch 917 — confirm toast on admin-side reply. Matches the
      // CSR-side toast so both staff flows feel consistent. Previously
      // the flow succeeded silently.
      toast(replyPosted(fresh?.ticket ? fresh : viewing), 'ok');
    } finally { sendingRef.current = false; setBusy(false); }
  };
  const closeTicket = async () => {
    // Latched like sendReply: a double-click used to close the ticket twice.
    if (!viewing?.ticket || sendingRef.current) return;
    const t = viewing.ticket;
    sendingRef.current = true;
    if (!await mayClose(viewing, reply)) { sendingRef.current = false; return; }
    setBusy(true);
    try {
    const res = await adminCloseTicket(t.id, seenId(viewing));
    if (res && res.error) {
      // The user wrote while this thread was open: show it before asking again.
      const now = res.code === 'TICKET_HAS_NEW_MESSAGE' && await adminTicket(t.id);
      if (now && now.ticket) setView(now);
      toast(res.error, 'err');
      return;
    }
    setReply('');
    // The Close button goes away once the ticket is resolved.
    threadHeadRef.current?.focus();
    // Guard the refetch — same reasoning as sendReply: the close already
    // succeeded server-side, so a failed refresh shouldn't blank the view.
    const fresh = await adminTicket(t.id);
    if (fresh && fresh.ticket) setView(fresh);
    load();
    window.dispatchEvent(new Event('sb:admin-counts'));
    // Batch 917 — cite the id + truncated subject so admin closing
    // many tickets back-to-back knows which one just closed.
    const subjStr = t.subject ? ` — "${t.subject.length > 40 ? t.subject.slice(0, 40) + '…' : t.subject}"` : '';
    toast(`Ticket #${t.id}${subjStr} closed. User can reopen from the thread.`, 'ok');
    } finally { sendingRef.current = false; setBusy(false); }
  };

  if (viewing) {
    return h('div', { className: 'profile-panel' },
      h('div', { className: 'staff-thread-head' },
        h('button', { className: 'btn btn-ghost', onClick: async () => { if (!await mayDropDraft(reply, 'Leave this ticket without sending your reply?', 'Leave without sending')) return; openSeqRef.current++; backFocusRef.current = viewing.ticket.id; setView(null); setReply(''); } }, '← Tickets'),
        h('div', { className: 'staff-grow' },
          h('div', { ref: threadHeadRef, tabIndex: -1, className: 'staff-thread-title' }, '#' + viewing.ticket.id + ' · ' + viewing.ticket.subject),
          h('div', { className: 'cell-sub' },
            sentence(viewing.ticket.category) + ' · ' + (TICKET_STATUS[viewing.ticket.status] || viewing.ticket.status) + ' · ' + (viewing.ticket.username || '#' + viewing.ticket.userId))
        ),
        viewing.ticket.status !== 'RESOLVED' && h('button', { className: 'btn btn-ghost', disabled: busy, onClick: closeTicket }, 'Close Ticket')
      ),
      viewing.ticket.status === 'RESOLVED' && h('div', { className: 'staff-note' },
        'This ticket is closed. The user can read it and reopen it from their Support page; it then comes back to this queue.'),
      // A log: a reply that lands is read out, and the list is named.
      h('div', { className: 'support-thread', role: 'log', 'aria-label': 'Messages in ticket #' + viewing.ticket.id },
        viewing.messages.map(m => h('div', { key: m.id, className: `support-msg ${m.author === 'STAFF' ? 'staff' : 'user'}` },
          h('div', { className: 'support-msg-head' }, m.authorName, ' · ', timeAgo(m.createdAt)),
          h('div', { className: 'support-msg-body', dir: 'auto' }, linkifyText(m.body, 'st-' + m.id))
        ))
      ),
      // Canned-response templates. Click a chip to populate the reply
      // input; admin can still edit before sending. Saves typing the
      // same "investigating, will follow up within 24h" boilerplate on
      // every deposit/trade/refund ticket. Selected chip state is local
      // to the open ticket view.
      viewing.ticket.status !== 'RESOLVED' && h('div', { className: 'ticket-templates' },
        [
          { id: 'greet',     label: 'Greet',     body: 'Hi — thanks for reaching out. I\'m looking into this now and will follow up within 24 hours.' },
          { id: 'deposit',   label: 'Deposit',   body: 'Can you share the Stripe session id from your Wallet → History tab? Most deposits clear within 2 minutes; if yours hasn\'t, I\'ll check the Stripe side for a hold or decline.' },
          { id: 'trade',     label: 'Trade',     body: 'Trades sit in escrow until the buyer confirms, or at most 8 days after the item is marked sent, when they release automatically. If the seller hasn\'t sent the Steam offer yet, their trade URL is on their stall page. Let me know if you need me to nudge them.' },
          { id: 'refund',    label: 'Refund',    body: REFUND_TEMPLATE },
          { id: 'resolved',  label: 'Resolved',  body: 'Glad that\'s sorted. If nothing else comes up this ticket closes on its own. Reply here any time if you need more help.' }
        ].map(tpl => h('button', {
          key: tpl.id,
          className: 'wallet-tx-filter-chip',
          onClick: () => { const next = withTemplate(reply, tpl.body, templateRef.current); templateRef.current = tpl.body; setReply(next); replyInputRef.current?.focus(); },
          title: tpl.body
        }, tpl.label))
      ),
      viewing.ticket.status !== 'RESOLVED' && h('div', { className: 'staff-bar' },
        h(StaffReplyBox, { inputRef: replyInputRef, label: 'Staff reply', placeholder: 'Staff reply…', value: reply, onChange: setReply, onSend: sendReply }),
        // aria-disabled keeps focus on Send while the reply posts; sendReply ignores empty or in-flight sends.
        h('button', { className: 'btn btn-accent', 'aria-disabled': (busy || !reply.trim()) || undefined, onClick: sendReply }, 'Send')
      ),
      viewing.about?.banned && viewing.ticket.status !== 'RESOLVED' && h('div', { className: 'staff-note' }, BANNED_NOTE),
      viewing.reported && h(TicketPerson, { p: viewing.reported, title: `Reported person: ${who({ ...viewing.reported, displayName: viewing.reported.name })}` }),
      viewing.about && h(TicketPerson, { p: viewing.about, title: `${viewing.reported ? 'Reported by' : 'About'} ${who({ ...viewing.about, displayName: viewing.about.name })}` })
    );
  }

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-bar' },
      [['WAITING_STAFF','Waiting on us'],['WAITING_USER','Waiting on user'],['RESOLVED','Resolved'],['','All']].map(([v, l]) =>
        h('button', { key: v || 'all', className: `offer-tab ${filter === v ? 'active' : ''}`, 'aria-pressed': filter === v, onClick: () => setFilter(v) }, l)
      ),
      // Batch 576 — free-text search across subject / username /
      // category. Debounced client-side (see load()) so typing doesn't
      // hammer the server. Server-side capped at 100 chars + 500
      // rows.
      h('input', {
        className: 'price-input staff-grow',
        placeholder: 'Search subject / username / category…',
        'aria-label': 'Search tickets',
        value: search,
        onChange: e => setSearch(e.target.value),
        maxLength: 100
      }),
      // Batch 559 — CSV export mirroring both the status filter AND
      // the search term. Quarterly reporting / ticket-triage audits
      // without clicking every row.
      (() => {
        const qp = new URLSearchParams();
        if (filter) qp.set('status', filter);
        if (search) qp.set('search', search);
        return h('a', {
          className: 'btn btn-ghost btn-sm',
          href: '/api/admin/tickets.csv' + (qp.toString() ? '?' + qp.toString() : ''),
          title: 'Export the current tickets view as CSV'
        }, 'CSV');
      })()
    ),
    list === null
      ? h('div', { className: 'spinner' })
      : list.error
        ? h('div', { className: 'wallet-error', role: 'alert' }, 'Tickets failed to load, so this is not an empty queue. ',
            h('button', { className: 'btn btn-sm', onClick: load }, 'Retry'))
      : list.length === 0
        ? h('div', { className: 'empty-inline' }, h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'support_agent', size: 26 })),
            h('div', null, search ? 'No tickets match that search.' : filter === 'WAITING_STAFF' ? 'Nobody is waiting for a reply.' : 'No tickets.'))
        : h('table', { className: 'db-table' },
            h('thead', null, h('tr', null,
              h('th', null, 'ID'), h('th', null, 'Subject'),
              h('th', null, 'User'), h('th', null, 'Signals'),
              h('th', null, 'Status'),
              h('th', { className: 'right' }, 'Updated'))),
            h('tbody', null, list.map(t => h('tr', {
              key: t.id, className: 'db-row',
              'data-ticket-row': t.id,
              onClick: () => open(t.id),
              role: 'button',
              tabIndex: 0,
              'aria-label': `Open ticket #${t.id} — ${t.subject} from ${t.username || 'user #' + t.userId} (${t.status})`,
              onKeyDown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(t.id); }
              }
            },
              h('td', { className: 'db-rank' }, '#' + t.id),
              h('td', { dir: 'auto', className: 'cell-name' }, t.subject),
              h('td', { 'data-label': 'User', className: 'db-mono cell-name' }, t.username || '#' + t.userId),
              // Fraud-signal chips on tickets (batch 525). Lets support
              // spot the "3 chargebacks + fresh account + unverified email"
              // pattern at a glance instead of opening every ticket.
              h('td', { 'data-label': 'Signals', className: 'cell-tags' }, (() => {
                const chips = [];
                if (t.userCreatedAt) {
                  const ageDays = Math.floor((Date.now() - t.userCreatedAt) / 86400000);
                  const young = ageDays < 7;
                  chips.push(h('span', {
                    key: 'age', title: 'Account age',
                    className: young ? 'tag tag-warn' : 'tag'
                  }, (ageDays < 1 ? 'New today' : ageDays + 'd old')));
                }
                if ((t.lifetimeDisputes || 0) > 0) {
                  chips.push(h('span', {
                    key: 'cb', title: `${t.lifetimeDisputes} lifetime chargeback${t.lifetimeDisputes === 1 ? '' : 's'}`,
                    className: 'tag tag-bad'
                  }, t.lifetimeDisputes + (t.lifetimeDisputes === 1 ? ' chargeback' : ' chargebacks')));
                }
                if (t.walletFrozen) {
                  chips.push(h('span', {
                    key: 'frozen', title: 'Wallet frozen',
                    className: 'tag tag-info'
                  }, 'Frozen'));
                }
                if (t.userBanned) {
                  chips.push(h('span', {
                    key: 'ban', title: 'Account banned',
                    className: 'tag tag-bad'
                  }, 'BANNED'));
                }
                if (t.userEmailVerified === false) {
                  chips.push(h('span', {
                    key: 'noemail', title: 'Email NOT verified',
                    className: 'tag tag-bad'
                  }, 'Email unverified'));
                }
                return chips.length === 0
                  ? h('span', { className: 'is-muted' }, '—')
                  : chips;
              })()),
              h('td', { 'data-label': 'Status', className: 'cell-state' }, TICKET_STATUS[t.status] || t.status, waitLabel(waitedHours(t))),
              h('td', { 'data-label': 'Updated', className: 'right cell-sub' }, timeAgo(t.updatedAt))
            )))
          )
  );
}

function AdminRefundsTab() {
  const [txId, setTxId]   = useState(() => new URLSearchParams(window.location.search).get('deposit') || '');
  const [amount, setAmt]  = useState('');
  const [busy, setBusy]   = useState(false);
  const [result, setRes]  = useState(null);
  // The deposit the typed id names: null = none yet, false = it failed to load.
  const [dep, setDep]     = useState(null);
  const id = /^\s*#?(\d{1,18})\s*$/.exec(txId)?.[1] || null;
  const seqRef = React.useRef(0);
  // Offers what is left of the deposit, not its full size: after a part
  // refund the full amount is refused.
  const look = useCallback(async () => {
    const seq = ++seqRef.current;
    setDep(null); setAmt('');
    if (!id) return;
    const d = await adminDeposit(id);
    if (seq !== seqRef.current) return;
    setDep(d && d.id ? d : false);
    if (d && d.remaining > 0) setAmt(Number(d.remaining).toFixed(2));
  }, [id]);
  useEffect(() => {
    // The old deposit goes at once, so its amount can't be sent to a new id.
    seqRef.current++; setDep(null); setAmt('');
    const t = setTimeout(look, 300);
    return () => clearTimeout(t);
  }, [look]);
  const left = dep ? Number(dep.remaining) : 0;
  const asked = amount.trim() ? parseMoneyInput(amount) : left;
  const short = dep && dep.walletBalance != null && asked > Number(dep.walletBalance) ? asked - Math.max(0, Number(dep.walletBalance)) : 0;

  const run = async () => {
    if (busy || !dep || !(left > 0)) return;
    // Validate before firing: this is an irreversible Stripe refund call.
    if (amount.trim() && moneyInputError(amount)) { toast(moneyInputError(amount), 'err'); return; }
    if (!Number.isFinite(asked) || asked <= 0) { toast('Refund amount must be a positive number', 'err'); return; }
    if (asked > left) { toast(`Only ${usdAmount(left)} of deposit #${dep.id} is left to refund`, 'err'); return; }
    if (!await askConfirm({
      title: `Refund ${usdAmount(asked)} of deposit #${dep.id}?`,
      body: `${dep.userName || 'User #' + dep.userId} paid ${usdAmount(dep.amount)}; ${usdAmount(left - asked)} would be left to refund.\n\nThis hits Stripe immediately and cannot be undone.`,
      confirmLabel: `Refund ${usdAmount(asked)}`, cancelLabel: "Don't refund", danger: true
    })) return;
    setBusy(true); setRes(null);
    try {
      const res = await adminRefundDeposit(dep.id, asked, dep.remaining);
      setRes(res);
      await look();
    } finally { setBusy(false); }
  };

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-banner warning' },
      'Refunds hit Stripe immediately — there is no undo. The deposit ID is the # beside it in the user\'s wallet history (Users, then View).'
    ),
    h('div', { className: 'wallet-input-label staff-block' }, 'Deposit ID'),
    // Editing either field clears the previous result — otherwise the
    // green "Refund complete" banner for tx #42 lingers while the admin
    // types #99, which reads as if #99 already processed.
    h('input', { className: 'wallet-amount-input', 'aria-label': 'Deposit ID', inputMode: 'numeric', value: txId, onChange: e => { setTxId(e.target.value); setRes(null); }, placeholder: 'e.g. 42' }),
    h('div', { role: 'status', className: 'staff-result' },
      !txId.trim() ? null
        : !id ? h('span', { className: 'is-bad' }, 'A deposit ID is a number.')
        : dep === null ? 'Looking up the deposit…'
        : dep === false ? h('span', { className: 'is-bad' }, `Couldn't find deposit #${id}. `, h('button', { className: 'btn btn-ghost btn-sm', onClick: look }, 'Retry'))
        : dep.type !== 'DEPOSIT' ? h('span', { className: 'is-bad' }, `#${dep.id} is not a deposit (${sentence(dep.type).toLowerCase()}).`)
        : dep.status !== 'COMPLETED' ? h('span', { className: 'is-bad' }, `Deposit #${dep.id} is ${sentence(dep.status)}. Only a completed deposit can be refunded.`)
        : h('span', null, h('strong', null, `${usdAmount(left)} left to refund`),
            ` · deposit #${dep.id} by ${dep.userName || 'user #' + dep.userId}, ${usdAmount(dep.amount)} on ${new Date(dep.createdAt).toLocaleDateString()}`,
            Number(dep.refunded) > 0 && ` · ${usdAmount(dep.refunded)} already refunded`,
            short > 0 && h('div', { className: 'is-warn' }, `Their wallet holds ${usdAmount(dep.walletBalance)}, so ${usdAmount(short)} of this refund could not be taken back from it.`))
    ),
    h('div', { className: 'wallet-input-label' }, 'Refund amount (blank = all that is left)'),
    h('input', { className: 'wallet-amount-input', 'aria-label': 'Refund amount', inputMode: 'decimal', value: amount, disabled: !(left > 0), onChange: e => { setAmt(e.target.value); setRes(null); } }),
    h('button', { className: 'btn btn-accent wallet-submit', disabled: busy || !(left > 0), onClick: run }, busy ? 'Processing…' : 'Process Refund'),
    result && h('div', {
      className: 'staff-result ' + (result.error || result.code ? 'is-bad' : 'is-ok') },
      (result.error || result.code)
        ? h('span', { className: 'is-bad' }, result.message || result.error)
        : h('span', { className: 'is-ok' }, `Refund complete. Stripe refund: ${result.stripeRefund || 'dev'} · New balance: ${usdAmount(result.newBalance)}`)
    )
  );
}

// ── CSR PANEL ───────────────────────────────────────────────────
const CSR_TAB_IDS = ['dashboard', 'lookup', 'tickets', 'flag'];
export function CsrModal({ onClose, me }) {
  // Deep-link via `?tab=<id>` (batch 464). Same pattern as AdminModal.
  const initialTab = (() => {
    try {
      const t = new URLSearchParams(window.location.search).get('tab');
      // An unknown id selected no tab and left the panel blank.
      return CSR_TAB_IDS.includes(t) ? t : 'dashboard';
    } catch { return 'dashboard'; }
  })();
  const [tab, setTab] = useState(initialTab);
  useEffect(() => { showTab('csr-tab-' + tab); }, [tab]);
  // A bell link to another ?tab= while the panel is already open changes
  // only the URL; follow it instead of staying on the current tab.
  const searchNow = window.location.search;
  useEffect(() => {
    try {
      const t = new URLSearchParams(searchNow).get('tab');
      if (t && CSR_TAB_IDS.includes(t)) setTab(t);
    } catch (_) { /* keep the current tab */ }
  }, [searchNow]);
  const TABS = [
    { id: 'dashboard', label: 'Queue' },
    { id: 'lookup',    label: 'User Lookup' },
    { id: 'tickets',   label: 'Tickets' },
    { id: 'flag',      label: 'Flag Listing' },
  ];
  return h(InfoModal, { title: 'Customer Service', onClose },
    h('div', { className: 'staff-shell' },
    h('div', { className: 'staff-banner csr' },
      h('strong', null, 'Support mode.'),
      ' You can answer tickets, look up users, and issue small goodwill credits. Anything bigger escalates to an admin.'
    ),
    // Batch 938 — CSR panel tablist semantics, matches the Admin panel
    // pattern just above.
    h('div', { className: 'profile-tabs', role: 'tablist', 'aria-label': 'CSR sections' },
      TABS.map(t => h('button', {
        key: t.id,
        id: `csr-tab-${t.id}`,
        className: `profile-tab ${tab === t.id ? 'active' : ''}`,
        role: 'tab',
        'aria-selected': tab === t.id,
        'aria-controls': 'csr-tabpanel',
        tabIndex: tab === t.id ? 0 : -1,
        onKeyDown: (e) => {
          if (!['ArrowRight','ArrowLeft','ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
          e.preventDefault();
          const idx = TABS.findIndex(x => x.id === tab);
          let n = idx;
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') n = (idx + 1) % TABS.length;
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') n = (idx - 1 + TABS.length) % TABS.length;
          else if (e.key === 'Home') n = 0;
          else if (e.key === 'End') n = TABS.length - 1;
          const nextId = TABS[n].id;
          setTab(nextId);
          // Focus follows the selection (the old tab drops to tabIndex -1),
          // and the URL updates the same way a click does.
          document.getElementById('csr-tab-' + nextId)?.focus();
          try {
            const next = nextId === 'dashboard' ? '/csr' : '/csr?tab=' + nextId;
            if (window.location.pathname + window.location.search !== next) {
              window.history.replaceState({}, '', next);
            }
          } catch (_) {}
        },
        onClick: () => {
          setTab(t.id);
          try {
            const next = t.id === 'dashboard' ? '/csr' : '/csr?tab=' + t.id;
            if (window.location.pathname + window.location.search !== next) {
              window.history.replaceState({}, '', next);
            }
          } catch (_) {}
        }
      }, t.label))
    ),
    h('div', { className: 'staff-panel', role: 'tabpanel', id: 'csr-tabpanel', 'aria-labelledby': `csr-tab-${tab}` },
      tab === 'dashboard' && h(CsrDashboardTab, { onOpenTickets: () => {
        setTab('tickets');
        requestAnimationFrame(() => document.getElementById('csr-tab-tickets')?.focus());
        try { window.history.replaceState({}, '', '/csr?tab=tickets'); } catch (_) {}
      } }),
      tab === 'lookup'    && h(CsrLookupTab, null),
      tab === 'tickets'   && h(CsrTicketsTab, null),
      tab === 'flag'      && h(CsrFlagTab, null),
    )),
  );
}

function CsrFlagTab() {
  const [id, setId]        = useState('');
  const [reason, setReason]= useState('');
  // The note is its own field: it used to share `reason`, so typing a note
  // wiped the picked reason and only the note reached the admins.
  const [note, setNote]    = useState('');
  const [busy, setBusy]    = useState(false);
  const [result, setResult]= useState(null);
  const idRef = React.useRef(null);
  const REASONS = [
    'Suspicious pricing',
    'Suspected duplicate / scam',
    'Wrong category or description',
    'Prohibited item',
    'Other (see note)'
  ];
  const submit = async () => {
    const listingId = parseInt(id, 10);
    if (!listingId) { toast('Enter a numeric listing ID.', 'err'); return; }
    const text = [reason.trim(), note.trim()].filter(Boolean).join(' — ').slice(0, 80);
    if (!text) { toast('Pick or type a reason.', 'err'); return; }
    setBusy(true);
    try {
      const res = await csrFlagListing(listingId, text);
      if (res.error || res.code) {
        setResult({ ok: false, msg: res.message || res.error });
      } else {
        setResult({ ok: true, msg: 'Listing #' + res.id + ' added to the admin review queue' });
        setId(''); setReason(''); setNote('');
      }
    } finally {
      setBusy(false);
      // The button is disabled while flagging (and stays so once the form
      // clears); hand focus back to the Listing ID box instead of the page.
      requestAnimationFrame(() => idRef.current?.focus());
    }
  };
  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-note' },
      'Flagging a listing adds it to the admins\' Reported listings queue with your note. The seller and buyers don\'t see it. Does not remove the listing — admins take the final action.'),
    h('div', { className: 'staff-bar' },
      h('input', {
        className: 'price-input staff-narrow',
        placeholder: 'Listing ID or link',
        'aria-label': 'Listing ID',
        ref: idRef,
        value: id,
        inputMode: 'numeric',
        // Clear the prior result so a stale "Flag note appended to #5"
        // banner doesn't sit next to a fresh listing id being typed.
        // A link keeps its own listing number: stripping letters turned item 8,
        // listing 61 into listing 861.
        onChange: e => {
          const p = pasted(e.target.value);
          setId(p.link ? p.listing || '' : e.target.value.replace(/[^0-9]/g, ''));
          setResult(p.link && !p.listing ? { ok: false, msg: 'That link names an item, not one listing. Open the listing first and copy its link.' } : null);
        }
      }),
      h('select', {
        className: 'price-input staff-grow',
        'aria-label': 'Flag reason',
        value: reason,
        onChange: e => setReason(e.target.value)
      },
        h('option', { value: '' }, 'Pick a reason…'),
        REASONS.map(r => h('option', { key: r, value: r }, r))
      )
    ),
    h('textarea', {
      className: 'price-input',
      placeholder: 'Additional note (optional, 80 char max)',
      'aria-label': 'Additional note',
      // Reason and note go out as one 80-character line.
      maxLength: Math.max(0, 80 - (reason ? reason.length + 3 : 0)),
      value: note,
      onChange: e => setNote(e.target.value)
    }),
    h('button', {
      className: 'btn btn-accent',
      disabled: busy || !id || !(reason.trim() || note.trim()),
      onClick: submit
    }, busy ? 'Flagging…' : 'Flag listing'),
    result && h('div', {
      role: result.ok ? 'status' : 'alert',
      className: 'staff-result ' + (result.ok ? 'is-ok' : 'is-bad')
    }, result.msg)
  );
}

function CsrDashboardTab({ onOpenTickets }) {
  const [stats, setStats] = useState(null);
  const [err, setErr]     = useState('');
  const [retry, setRetry] = useState(0);
  // Pre-fix: bare `.then(setStats)` — no cleanup (setState fired after
  // the modal closed) and no `.catch` (a rejected csrStats() left the
  // spinner up forever). Guard with an `alive` flag + surface the error.
  useEffect(() => {
    let alive = true;
    const load = () => csrStats()
      .then(s => { if (alive) { setStats(s); setErr(''); } })
      .catch(e => { if (alive) setErr(e?.message || 'Failed to load queue stats'); });
    load();
    // A new ticket must show without a reload; a failed poll keeps the last figures.
    const id = setInterval(() => { if (!document.hidden) load(); }, 30_000);
    return () => { alive = false; clearInterval(id); };
  }, [retry]);
  if (err && !stats) return h('div', { className: 'profile-panel' }, h('div', { className: 'wallet-error', role: 'alert' }, err, '. ',
    h('button', { className: 'btn btn-sm', onClick: () => { setErr(''); setRetry(n => n + 1); } }, 'Retry')));
  if (!stats) return h('div', { className: 'spinner' });
  const waitMs = stats.oldestWaitingAgeMs || 0;
  const waitingHours = Math.floor(waitMs / 3_600_000);
  // Under an hour used to floor to 0 and render a green "—", as if nobody
  // were waiting. Show minutes instead; "—" only when the queue is empty.
  const waitLabel = waitMs <= 0 ? '—'
    : waitingHours > 0 ? waitingHours + 'h'
    : Math.max(1, Math.floor(waitMs / 60_000)) + 'm';
  const Stat = (label, val, cls) =>
    h('div', { className: 'admin-stat' },
      h('div', { className: 'admin-stat-label' }, label),
      h('div', { className: `admin-stat-val ${cls || ''}` }, val)
    );
  return h('div', { className: 'profile-panel' },
    h('div', { className: 'admin-stats-grid' },
      Stat('Open Tickets',         stats.openTickets || 0),
      Stat('Waiting on Staff',     stats.waitingStaff || 0, stats.waitingStaff > 0 ? 'yellow' : ''),
      Stat('Waiting on User',      stats.waitingUser || 0),
      Stat('Oldest wait',          waitLabel,
                                   waitingHours > 24 ? 'red' : waitingHours > 6 ? 'yellow' : 'green'),
      // USD, like the credit prompt and its confirm: fmt() converts to the
      // viewer's display currency and quoted a €46 cap against a $50 limit.
      Stat('Goodwill credit cap',  usdAmount(stats.creditCap || 0), 'accent')
    ),
    stats.waitingStaff > 0
      ? h('button', { type: 'button', className: 'btn btn-accent staff-block', onClick: onOpenTickets }, 'Answer waiting tickets')
      : h('div', { className: 'empty-inline' }, h('div', null, 'No tickets waiting'))
  );
}

function CsrLookupTab() {
  const [q, setQ] = useState('');
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  // Only the latest search may paint: Enter while a slow lookup is in
  // flight used to let the older answer land last and replace the new one.
  const lookupSeqRef = React.useRef(0);
  const search = async () => {
    if (!q.trim()) return;
    const seq = ++lookupSeqRef.current;
    setBusy(true);
    try {
      // "#42" is how user ids are written here; the server matches the bare number.
      const who = pasted(q).user;
      const id = (/^#(\d+)$/.exec(who) || [])[1];
      let res = await csrLookup(id || who);
      // It also returns Steam IDs that merely contain the number.
      if (id && res && res.matches) res = { ...res, matches: res.matches.filter(u => String(u.id) === id) };
      if (seq === lookupSeqRef.current) setData(res);
    } finally { if (seq === lookupSeqRef.current) setBusy(false); }
  };
  // A credit whose reply was lost went through after all: show the new balance.
  useEffect(() => {
    const on = () => { if (data) search(); };
    window.addEventListener('sb:money-settled', on);
    return () => window.removeEventListener('sb:money-settled', on);
  });
  const giveCredit = async (u) => {
    const label = who(u);
    if (busy) return;
    const form = await askForm({
      title: `Goodwill credit for ${label}`, body: `The money goes to their wallet and they can spend it at once.\n\n${NOTE_HINT}`,
      confirmLabel: 'Review credit', cancelLabel: "Don't credit",
      fields: [
        // Guard the parse — a non-numeric entry would otherwise post NaN to
        // the goodwill endpoint. Mirrors AdminUsersTab.doCredit.
        { name: 'amount', label: 'Amount in $', initial: '5.00', required: true, inputMode: 'decimal',
          validate: v => moneyInputError(v) || (parseMoneyInput(v) > 0 && Number.isFinite(parseMoneyInput(v)) ? null : 'Enter a positive number') },
        { name: 'note', label: 'Note (internal, audit log)', required: true }
      ]
    });
    if (!form) return;
    const value = parseMoneyInput(form.amount);
    const note = form.note;
    // Confirm before moving money — mirrors AdminUsersTab.doCredit's
    // confirm gate. CSR goodwill is real money out the door, irreversible
    // without an admin debit; a fat-fingered amount must be catchable
    // before it lands in the ledger.
    if (!await askConfirm({
      title: `CREDIT ${usdAmount(value)} to the wallet of ${label}?`, body: 'This adjusts the balance immediately and is logged in the audit trail.',
      confirmLabel: `Credit ${usdAmount(value)}`, cancelLabel: "Don't credit", careful: true
    })) return;
    setBusy(true);
    try {
      const res = await csrGoodwill(u.id, value, note);
      if (res.code || res.error) { toast(res.message || res.error, 'err'); return; }
      toast(`Credited. New balance: ${usdAmount(res.newBalance)}`, 'ok');
      search();
    } finally { setBusy(false); }
  };
  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-bar' },
      h('input', { className: 'price-input staff-grow', placeholder: 'Steam ID / display name / user #id / link', 'aria-label': 'Look up a user by Steam ID, display name or user id', value: q, onChange: e => setQ(e.target.value), onKeyDown: e => { if (e.key === 'Enter') search(); } }),
      // aria-disabled keeps focus on the button while it searches; the click is ignored while busy
      // or with an empty box (search() needs a query), so it looks blocked then too.
      h('button', { className: 'btn btn-accent', 'aria-disabled': (busy || !q.trim()) || undefined, onClick: () => { if (!busy) search(); } }, busy ? '…' : 'Search')
    ),
    data && (data.error
      ? h('div', { className: 'wallet-error', role: 'alert' }, 'Lookup failed, so we can\'t say whether this user exists. ',
          h('button', { className: 'btn btn-sm', 'aria-disabled': busy || undefined, onClick: () => { if (!busy) search(); } }, 'Retry'))
      : (data.matches || []).length === 0
      ? h('div', { className: 'empty-inline' }, h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'search', size: 26 })),
          h('div', null, 'No matches.'))
      : (data.matches || []).map(u => h('div', { key: u.id, className: 'csr-user-card' },
          h('div', { className: 'staff-person' },
            h(Avatar, { src: u.avatarUrl, name: u.displayName, alt: '', className: 'staff-avatar', style: { width: 56, height: 56 } }),
            h('div', { className: 'staff-person-main' },
              h('div', { className: 'db-name' }, u.displayName || 'Player'),
              h('div', { className: 'cell-sub' }, `#${u.id} · ` + u.steamId64 + ' · ' + u.role + (u.banned ? ' · BANNED' : '')),
              // Rating chip (batch 489). Single-glance trust signal
              // alongside the banned/chargeback signals further down.
              u.rating && u.rating.count > 0 && h('div', {
                className: 'cell-sub',
                role: 'img',
                'aria-label': `Rated ${Number(u.rating.average || 0).toFixed(2)} out of 5 from ${u.rating.count} review${u.rating.count === 1 ? '' : 's'}`
              }, h(LineIcon, { name: 'star', fill: true }), ' ', Number(u.rating.average || 0).toFixed(2), ' · ', u.rating.count, ' review', u.rating.count === 1 ? '' : 's')
            ),
            h('div', { className: 'right' },
              h('div', { className: 'cell-sub' }, 'Balance'),
              h('div', { className: 'staff-balance' }, usdAmount(u.balance || 0))
            ),
            // Every match card's button otherwise reads just "+ Goodwill".
            h('button', { className: 'btn btn-accent btn-sm', disabled: busy, onClick: () => giveCredit(u), 'aria-label': `Give goodwill credit to ${u.displayName || ('user #' + u.id)}` }, 'Give goodwill')
          ),
          u.banned && h('div', { className: 'staff-result is-bad' },
            'Ban reason: ', u.banReason || '(none)'),
          // Chargeback context (batch 469). Only renders when there's
          // something to flag — clean accounts stay clean. ACTIVE
          // (red) drives the wallet's withdrawal hold; LIFETIME
          // (amber) is a repeat-offender signal even after staff
          // cleared rows.
          ((u.activeDisputes || 0) > 0 || (u.lifetimeDisputes || 0) > 0) && h('div', {
            className: 'staff-result ' + (u.activeDisputes > 0 ? 'is-bad' : 'is-warn')
          },
            
            h('div', null,
              h('strong', null, 'Chargebacks: '),
              u.activeDisputes > 0 && h('span', null, h('b', null, u.activeDisputes), ' active (withdrawal hold) · '),
              h('span', null, h('b', null, u.lifetimeDisputes), ' lifetime')
            )
          ),
          h('div', { className: 'staff-h' }, 'Recent activity'),
          // Guard recentTx — an omitted/null array would otherwise throw
          // on `.length` and crash the whole match list render.
          (u.recentTx || []).length === 0
            ? h('div', { className: 'cell-sub' }, 'No transactions.')
            : h('div', null, (u.recentTx || []).slice(0, 6).map(t => h('div', { key: t.id, className: 'csr-tx-row' },
                h('span', { className: 'cell-sub staff-who' }, sentence(t.type)),
                h('span', { className: 'cell-sub cell-clip' }, t.description || '—'),
                h('span', { className: 'db-mono' }, fmt(t.amount))
              )))
        )))
  );
}

function CsrTicketsTab() {
  // Reuse the exact same ticket thread UX as AdminTicketsTab but point at
  // the CSR endpoints. Keeping two small copies instead of DRY-ing is
  // deliberate — the surfaces are intentionally separable for rate-limiting
  // and can diverge later (e.g. CSRs might get a canned-response dropdown
  // admins don't have).
  const [list, setList]     = useState(null);
  const [viewing, setView]  = useState(null);
  const [reply, setReply]   = useState('');
  // A template chip fills the reply; the caret goes there so Enter sends it.
  const replyInputRef = React.useRef(null);
  const templateRef = React.useRef(null);
  const [filter, setFilter] = useState('WAITING_STAFF');
  // Batch 581 — free-text search. Debounced client-side so typing
  // doesn't thrash the server.
  const [search, setSearch] = useState('');
  const [busy, setBusy]     = useState(false);

  // Newest request wins, as on the admin Tickets tab.
  const loadSeqRef = React.useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const res = await csrTickets(filter, search);
    if (seq === loadSeqRef.current) setList(res);
  }, [filter, search]);
  useEffect(() => {
    const h = setTimeout(() => { load(); }, search ? 300 : 0);
    return () => clearTimeout(h);
  }, [load, search]);
  // Guard a null/empty return — matches AdminTicketsTab.open.
  // Only the ticket clicked last opens: a slow answer for an earlier row
  // used to land afterwards and swap the thread (or reopen one after Back).
  const openSeqRef = React.useRef(0);
  const open = async (id) => {
    const seq = ++openSeqRef.current;
    const t = await csrTicket(id);
    if (seq !== openSeqRef.current) return;
    if (!t || !t.ticket) { toast('Could not open that ticket — it may have been removed.', 'err'); return; }
    // A draft belongs to the ticket it was written on.
    setReply('');
    setView(t);
  };
  // A staff bell for a ticket carries `&ticket=<id>`: open that thread
  // instead of leaving staff to find it in the list.
  const ticketParam = new URLSearchParams(window.location.search).get('ticket');
  useEffect(() => {
    const id = Number(ticketParam);
    if (!Number.isFinite(id) || id <= 0) return;
    open(id);
    try {
      const qs = new URLSearchParams(window.location.search);
      qs.delete('ticket');
      window.history.replaceState({}, '', window.location.pathname + (qs.toString() ? '?' + qs.toString() : ''));
    } catch (_) {}
  }, [ticketParam]);
  // ← Tickets unmounts the thread; hand focus back to the row that opened it
  // instead of dropping it on the page.
  const backFocusRef = React.useRef(null);
  // Opening a ticket unmounts the row that had focus; move it to the
  // thread heading so keyboard focus doesn't fall to <body>.
  const threadHeadRef = React.useRef(null);
  const viewingId = viewing?.ticket?.id ?? null;
  useEffect(() => { if (viewingId != null) threadHeadRef.current?.focus(); }, [viewingId]);
  useLiveTicket(viewing, setView, csrTicket, threadHeadRef, load);
  useEffect(() => {
    if (viewing || backFocusRef.current == null) return;
    const id = backFocusRef.current;
    backFocusRef.current = null;
    // A reply or close can move the ticket out of this filter; land on the filter then.
    (document.querySelector(`tr[data-ticket-row="${id}"]`)
      || document.querySelector('#csr-tabpanel .offer-tab[aria-pressed="true"]'))?.focus();
  }, [viewing]);
  // Enter auto-repeat (or Enter then a click) re-entered this before the
  // async busy state landed and posted the reply twice; a ref latches now.
  const sendingRef = React.useRef(false);
  const sendReply = async () => {
    if (!reply.trim() || !viewing?.ticket || sendingRef.current) return;
    const t = viewing.ticket;
    sendingRef.current = true;
    setBusy(true);
    try {
      const res = await csrTicketReply(t.id, reply, seenId(viewing));
      if (res && res.error) {
        // The user wrote while this reply was typed: show it, keep the reply.
        const now = res.code === 'TICKET_HAS_NEW_MESSAGE' && await csrTicket(t.id);
        if (now && now.ticket) setView(now);
        toast(now ? res.error + ' Your reply is still in the box.' : res.error, 'err');
        return;
      }
      // Text typed while this one posted is the next reply: keep it.
      setReply(now => unsentText(now, reply));
      // Guard the refetch so a transient failure doesn't eject the CSR
      // from the ticket they just replied to — the reply already landed.
      const fresh = await csrTicket(t.id);
      if (fresh && fresh.ticket) setView(fresh);
      load();
      // Batch 917 — CSR-side confirm toasts. Previously the flow was
      // silent on success, so a CSR had to eyeball the thread to know
      // their reply actually posted. Mirror the user-side support
      // flow's toast (batch 898).
      toast(replyPosted(fresh?.ticket ? fresh : viewing), 'ok');
    } finally { sendingRef.current = false; setBusy(false); }
  };
  const closeTicket = async () => {
    // Latched like sendReply: a double-click used to close the ticket twice.
    if (!viewing?.ticket || sendingRef.current) return;
    const t = viewing.ticket;
    sendingRef.current = true;
    if (!await mayClose(viewing, reply)) { sendingRef.current = false; return; }
    setBusy(true);
    try {
    const res = await csrCloseTicket(t.id, seenId(viewing));
    if (res && res.error) {
      // The user wrote while this thread was open: show it before asking again.
      const now = res.code === 'TICKET_HAS_NEW_MESSAGE' && await csrTicket(t.id);
      if (now && now.ticket) setView(now);
      toast(res.error, 'err');
      return;
    }
    setReply('');
    // The Close button goes away once the ticket is resolved.
    threadHeadRef.current?.focus();
    // Guard the refetch — the close already succeeded; a failed refresh
    // shouldn't blank the ticket view out from under the CSR.
    const fresh = await csrTicket(t.id);
    if (fresh && fresh.ticket) setView(fresh);
    load();
    // Batch 917 — same toast-on-close as the admin tickets flow so CSR
    // + admin paths feel consistent.
    const subjStr = t.subject ? ` — "${t.subject.length > 40 ? t.subject.slice(0, 40) + '…' : t.subject}"` : '';
    toast(`Ticket #${t.id}${subjStr} closed. User can reopen from the thread.`, 'ok');
    } finally { sendingRef.current = false; setBusy(false); }
  };

  if (viewing) {
    return h('div', { className: 'profile-panel' },
      h('div', { className: 'staff-thread-head' },
        h('button', { className: 'btn btn-ghost', onClick: async () => { if (!await mayDropDraft(reply, 'Leave this ticket without sending your reply?', 'Leave without sending')) return; openSeqRef.current++; backFocusRef.current = viewing.ticket.id; setView(null); setReply(''); } }, '← Tickets'),
        h('div', { className: 'staff-grow' },
          h('div', { ref: threadHeadRef, tabIndex: -1, className: 'staff-thread-title' }, '#' + viewing.ticket.id + ' · ' + viewing.ticket.subject),
          h('div', { className: 'cell-sub' }, sentence(viewing.ticket.category) + ' · ' + (TICKET_STATUS[viewing.ticket.status] || viewing.ticket.status) + ' · ' + (viewing.ticket.username || '#' + viewing.ticket.userId))
        ),
        viewing.ticket.status !== 'RESOLVED' && h('button', { className: 'btn btn-ghost', disabled: busy, onClick: closeTicket }, 'Close')
      ),
      viewing.ticket.status === 'RESOLVED' && h('div', { className: 'staff-note' },
        'This ticket is closed. The user can read it and reopen it from their Support page; it then comes back to this queue.'),
      // A log: a reply that lands is read out, and the list is named.
      h('div', { className: 'support-thread', role: 'log', 'aria-label': 'Messages in ticket #' + viewing.ticket.id },
        viewing.messages.map(m => h('div', { key: m.id, className: `support-msg ${m.author === 'STAFF' ? 'staff' : 'user'}` },
          h('div', { className: 'support-msg-head' }, m.authorName, ' · ', timeAgo(m.createdAt)),
          h('div', { className: 'support-msg-body', dir: 'auto' }, linkifyText(m.body, 'st-' + m.id))
        ))
      ),
      // Same canned-response templates as the admin view — lets CSRs
      // drop a standard reply in one click.
      viewing.ticket.status !== 'RESOLVED' && h('div', { className: 'ticket-templates' },
        [
          { id: 'greet',    label: 'Greet',    body: 'Hi — thanks for reaching out. I\'m looking into this now and will follow up within 24 hours.' },
          { id: 'deposit',  label: 'Deposit',  body: 'Can you share the Stripe session id from your Wallet → History tab? Most deposits clear within 2 minutes; if yours hasn\'t, I\'ll check the Stripe side for a hold or decline.' },
          { id: 'trade',    label: 'Trade',     body: 'Trades sit in escrow until the buyer confirms, or at most 8 days after the item is marked sent, when they release automatically. If the seller hasn\'t sent the Steam offer yet, their trade URL is on their stall page.' },
          { id: 'refund',   label: 'Refund',    body: REFUND_TEMPLATE },
          { id: 'resolved', label: 'Resolved',  body: 'Glad that\'s sorted. If nothing else comes up this ticket closes on its own. Reply here any time if you need more help.' }
        ].map(tpl => h('button', {
          key: tpl.id,
          className: 'wallet-tx-filter-chip',
          onClick: () => { const next = withTemplate(reply, tpl.body, templateRef.current); templateRef.current = tpl.body; setReply(next); replyInputRef.current?.focus(); },
          title: tpl.body
        }, tpl.label))
      ),
      viewing.ticket.status !== 'RESOLVED' && h('div', { className: 'staff-bar' },
        h(StaffReplyBox, { inputRef: replyInputRef, label: 'Reply as CSR', placeholder: 'Reply as CSR…', value: reply, onChange: setReply, onSend: sendReply }),
        // aria-disabled keeps focus on Send while the reply posts; sendReply ignores empty or in-flight sends.
        h('button', { className: 'btn btn-accent', 'aria-disabled': (busy || !reply.trim()) || undefined, onClick: sendReply }, 'Send')
      ),
      viewing.about?.banned && viewing.ticket.status !== 'RESOLVED' && h('div', { className: 'staff-note' }, BANNED_NOTE)
    );
  }

  return h('div', { className: 'profile-panel' },
    h('div', { className: 'staff-bar' },
      [['WAITING_STAFF','Waiting on us'],['WAITING_USER','Waiting on user'],['','All']].map(([v, l]) =>
        h('button', { key: v || 'all', className: `offer-tab ${filter === v ? 'active' : ''}`, 'aria-pressed': filter === v, onClick: () => setFilter(v) }, l)
      ),
      // Batch 581 — free-text search mirrors the admin-tickets tab.
      h('input', {
        className: 'price-input staff-grow',
        placeholder: 'Search subject / username / category…',
        'aria-label': 'Search tickets',
        value: search,
        onChange: e => setSearch(e.target.value),
        maxLength: 100
      })
    ),
    list === null
      ? h('div', { className: 'spinner' })
      : list.error
        ? h('div', { className: 'wallet-error', role: 'alert' }, 'Tickets failed to load, so this is not an empty queue. ',
            h('button', { className: 'btn btn-sm', onClick: load }, 'Retry'))
      : list.length === 0
        ? h('div', { className: 'empty-inline' }, h('div', { className: 'empty-icon' }, h(MaterialIcon, { name: 'support_agent', size: 26 })),
            h('div', null, search ? 'No tickets match that search.' : 'Queue is clear.'))
        : h('table', { className: 'db-table' },
            h('thead', null, h('tr', null,
              h('th', null, 'ID'), h('th', null, 'Subject'), h('th', null, 'User'),
              h('th', null, 'Signals'),
              h('th', null, 'Status'), h('th', { className: 'right' }, 'Updated'))),
            h('tbody', null, list.map(t => {
              // Urgency: waiting-staff ticket with no CSR reply in >2h.
              // Lets the lead CSR spot the tail of the queue at a glance
              // and prioritise old tickets before they blow SLA.
              const waitedH = waitedHours(t);
              const urgent = waitedH > 2;
              return h('tr', {
                key: t.id,
                className: `db-row${urgent ? ' urgent-row' : ''}`,
                'data-ticket-row': t.id,
                onClick: () => open(t.id),
                // Keyboard access parity with the admin Tickets tab — the
                // CSR rows were mouse-only (no role/tabIndex/onKeyDown).
                role: 'button',
                tabIndex: 0,
                'aria-label': `Open ticket #${t.id} — ${t.subject} from ${t.username || 'user #' + t.userId} (${t.status})`,
                onKeyDown: (e) => {
                  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(t.id); }
                }
              },
                h('td', { className: 'db-rank' }, '#' + t.id),
                h('td', { dir: 'auto', className: 'cell-name' }, t.subject),
                h('td', { 'data-label': 'User', className: 'db-mono cell-name' }, t.username || '#' + t.userId),
                // Fraud-signal chips on CSR tickets (batch 527). Same
                // shape as the admin Tickets tab (batch 525).
                h('td', { 'data-label': 'Signals', className: 'cell-tags' }, (() => {
                  const chips = [];
                  if (t.userCreatedAt) {
                    const ageDays = Math.floor((Date.now() - t.userCreatedAt) / 86400000);
                    const young = ageDays < 7;
                    chips.push(h('span', {
                      key: 'age', title: 'Account age',
                      className: young ? 'tag tag-warn' : 'tag'
                    }, (ageDays < 1 ? 'New today' : ageDays + 'd old')));
                  }
                  if ((t.lifetimeDisputes || 0) > 0) {
                    chips.push(h('span', {
                      key: 'cb', title: `${t.lifetimeDisputes} lifetime chargeback${t.lifetimeDisputes === 1 ? '' : 's'}`,
                      className: 'tag tag-bad'
                    }, t.lifetimeDisputes + (t.lifetimeDisputes === 1 ? ' chargeback' : ' chargebacks')));
                  }
                  if (t.walletFrozen) {
                    chips.push(h('span', {
                      key: 'frozen', title: 'Wallet frozen',
                      className: 'tag tag-info'
                    }, 'Frozen'));
                  }
                  if (t.userBanned) {
                    chips.push(h('span', {
                      key: 'ban', title: 'Account banned',
                      className: 'tag tag-bad'
                    }, 'BANNED'));
                  }
                  if (t.userEmailVerified === false) {
                    chips.push(h('span', {
                      key: 'noemail', title: 'Email NOT verified',
                      className: 'tag tag-bad'
                    }, 'Email unverified'));
                  }
                  return chips.length === 0
                    ? h('span', { className: 'is-muted' }, '—')
                    : chips;
                })()),
                h('td', { 'data-label': 'Status', className: 'cell-state' },
                  TICKET_STATUS[t.status] || t.status,
                  waitLabel(waitedH)
                ),
                h('td', { 'data-label': 'Updated', className: 'right cell-sub' }, timeAgo(t.updatedAt))
              );
            }))
          )
  );
}

// Static status page — pings public endpoints and renders a green/amber/red
// summary the same way any status dashboard does. Zero server-side plumbing:
// every probe is a vanilla fetch from the client.
//
// Extracted from status.html <script> block so the page complies with the
// site-wide CSP (script-src 'self' https://static.cloudflareinsights.com). Inline scripts
// were blocked; loading this file via <script src=> keeps the strict CSP.
const CHECKS = [
  { id: 'api',       name: 'API',             endpoint: '/api/health',
    sub: 'Core REST API', ok: (r) => r.ok },
  // Batch 689 — add /api/ready so the status page surfaces DB
  // connectivity separately from JVM liveness. /api/health stays
  // green as long as Spring is up; /api/ready goes red when the
  // DB pool is unreachable. Two green rows = fully operational;
  // /api/health green + /api/ready red = user-visible degradation.
  { id: 'database-conn', name: 'Database',    endpoint: '/api/ready',
    sub: 'Connection pool · isValid() probe', ok: (r) => r.ok },
  { id: 'market',    name: 'Marketplace',     endpoint: '/api/listings/stats',
    sub: 'Active listings + floor prices', ok: (r) => r.ok },
  { id: 'database',  name: 'Item catalogue',  endpoint: '/api/items?category=Hats',
    sub: 'Item lookups', ok: (r) => r.ok },
  { id: 'auctions',  name: 'Auction engine',  endpoint: '/api/listings/ending-soon',
    sub: 'Bid placement + anti-snipe', ok: (r) => r.ok },
  // Session health: returns UP for the current Tomcat-memory session
  // mode; if JDBC sessions are explicitly re-enabled, this same endpoint
  // runs the synthetic good/stale UUID SELECT probes against SPRING_SESSION.
  { id: 'session-sanitiser', name: 'Session sanitiser', endpoint: '/api/health/cookie-aware',
    sub: 'Session mode probe', ok: (r) => r.ok },
  // Surfaces ListingFloorRefreshService's 60s sweep + Steam Market price
  // pull. Subtext is overridden in render() to show "data is Xs old"
  // derived from response.floor.finishedAt; status downgrades to WARN
  // past 5min and DOWN past 15min so a stuck refresher trips the page.
  { id: 'price-refresh', name: 'Price refresh', endpoint: '/api/items/price-refresh-status',
    // The row prints its endpoint after this text, so it is not repeated here.
    sub: 'Floor price sweep · every 60s',
    ok: (r) => r.ok, parseBody: true }
];

// A probe that never answers (a hung pool or proxy) held the whole page on
// "Checking…" with no rows at all: Promise.all waited on it for ever.
const PROBE_TIMEOUT_MS = 10_000;

// A re-check (the reconnect one, say) can finish before an older run still
// waiting out a silent probe; that older run then drew its stale outage over
// the fresh result. Only the latest run draws.
let checkRun = 0;

async function runChecks() {
  const run = ++checkRun;
  const results = await Promise.all(CHECKS.map(async c => {
    const t0 = performance.now();
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), PROBE_TIMEOUT_MS) : null;
    try {
      const r = await fetch(c.endpoint, { credentials: 'same-origin', signal: ctl ? ctl.signal : undefined });
      const ms = Math.round(performance.now() - t0);
      let status = c.ok(r) ? 'up' : (r.status >= 500 ? 'down' : 'warn');
      // A failed probe said only DOWN or DEGRADED over its usual description.
      let subOverride = status === 'up' ? null : 'HTTP ' + r.status;
      // Price-refresh row: derive staleness from response.floor.finishedAt
      // and downgrade the status itself if the sweep has stalled. Anything
      // beyond 15min means the @Scheduled refresher isn't running.
      if (c.parseBody && r.ok) {
        try {
          const body = await r.json();
          const finishedAt = body && body.floor && body.floor.finishedAt;
          if (finishedAt) {
            // The server's own clock (serverNow) when it sent one: a viewer
            // whose clock runs fast saw a fresh sweep as stale and "DOWN".
            const now = Number.isFinite(body.serverNow) ? body.serverNow : Date.now();
            const ageMs = now - finishedAt;
            const ageS  = Math.max(0, Math.round(ageMs / 1000));
            // Minutes and hours past a minute: "data is 7500s old" had to be worked out.
            const ageM = Math.floor(ageS / 60);
            subOverride = 'data is ' + (ageS < 60 ? ageS + 's'
              : ageM < 60 ? ageM + 'm'
              : Math.floor(ageM / 60) + 'h ' + (ageM % 60) + 'm') + ' old';
            if (ageMs > 15 * 60_000)      status = 'down';
            else if (ageMs > 5 * 60_000)  status = 'warn';
          }
        } catch (_) { /* keep default sub + status if body parse fails */ }
      }
      return { ...c, status, httpStatus: r.status, ms, subOverride };
    } catch (e) {
      const timedOut = !!(ctl && ctl.signal.aborted);
      // A viewer whose own device is offline saw every service DOWN and
      // "Partial outage": nothing on SkinBox's side was actually checked.
      if (!timedOut && navigator.onLine === false) {
        return { ...c, status: 'offline', httpStatus: 0, ms: Math.round(performance.now() - t0),
          subOverride: 'not checked: your device is offline' };
      }
      return { ...c, status: 'down', httpStatus: 0, ms: Math.round(performance.now() - t0),
        subOverride: timedOut ? 'no answer in ' + (PROBE_TIMEOUT_MS / 1000) + 's' : 'unreachable' };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  if (run !== checkRun) return;
  render(results);
}

function render(results) {
  const anyDown  = results.some(r => r.status === 'down');
  const anyWarn  = results.some(r => r.status === 'warn');
  const offline  = results.some(r => r.status === 'offline');
  // Every probe failing read "Partial outage" too.
  const allDown  = results.length > 0 && results.every(r => r.status === 'down');
  const overall  = offline ? 'offline' : allDown ? 'all-down' : anyDown ? 'down' : anyWarn ? 'warn' : 'up';
  const dot      = overall === 'offline' ? 'warn' : overall === 'all-down' ? 'down' : overall;
  const headline = document.getElementById('headline');
  const sub      = document.getElementById('sub');
  const grid     = document.getElementById('grid');
  // Defensive: if any required slot is missing (markup refactor, embed
  // mode, race with DOMContentLoaded), bail rather than throw on
  // `.innerHTML` of null. The 30s interval will retry.
  if (!headline || !sub || !grid) return;
  // #hero is a live region: rewrite it only when the overall state changes,
  // or every 30-second re-check would read the same headline out again.
  if (headline.dataset.state !== overall) {
    headline.dataset.state = overall;
    headline.innerHTML =
      '<span class="status-dot ' + dot + '"></span>' +
      (overall === 'up'       ? 'All systems operational' :
       overall === 'warn'     ? 'Degraded performance'   :
       overall === 'offline'  ? 'You\u2019re offline'    :
       overall === 'all-down' ? 'Major outage'           :
                                'Partial outage');
    sub.textContent =
      overall === 'up'   ? 'Every probed service is responding normally.' :
      overall === 'offline' ? 'Your device has no network connection, so SkinBox could not be checked. The checks run again when you reconnect.' :
      overall === 'warn' ? 'Some services are slower than expected — bids and buys may be queued.' :
                           'One or more services are unreachable. Trades in flight are safe — see below.';
  }

  grid.innerHTML = '';
  results.forEach(r => {
    const row = document.createElement('div');
    row.className = 'status-row';
    // On a phone the endpoint text ran into the badge with no space between.
    row.style.gap = '12px';
    // At 320px a "·" wrapped to the start of a line, and the endpoint broke
    // mid-word ("/api/listings/s" "tats"): keep each "·" with the text before
    // it, and let the endpoint break after its slashes.
    const sep = '\u00a0· ';
    const endpoint = r.endpoint.replace(/(?!^)[/?]/g, '$&<wbr>');
    // A probe that was never sent has no response time to show.
    const subText = (r.subOverride || r.sub).replace(/ · /g, sep) + sep + endpoint +
      (r.status === 'offline' ? '' : sep + r.ms + 'ms');
    row.innerHTML =
      // At 320px a long endpoint held the row wider than the page: let the text wrap anywhere.
      '<div style="min-width:0;overflow-wrap:anywhere">' +
        '<div class="status-row-name" role="heading" aria-level="3">' + r.name + '</div>' +
        '<div class="status-row-sub">' + subText + '</div>' +
      '</div>' +
      '<div class="status-row-badge ' + (r.status === 'offline' ? 'warn' : r.status) + '">' +
        (r.status === 'up' ? 'OPERATIONAL' : r.status === 'warn' ? 'DEGRADED' : r.status === 'offline' ? 'NOT CHECKED' : 'DOWN') +
      '</div>';
    grid.appendChild(row);
  });
}

runChecks();
setInterval(runChecks, 30_000);
// Back online: check straight away instead of leaving "You're offline" up for up to 30s.
window.addEventListener('online', runChecks);

// Batch 866 — surface the current pod's version + uptime so
// operators reading this page can tell at a glance "is this the
// pod that got redeployed 20min ago, or a lingering old replica?"
// Cached for 10min by the server so this is cheap.
async function renderVersion() {
  try {
    const r = await fetch('/api/version', { credentials: 'same-origin' });
    if (!r.ok) return;
    const data = await r.json();
    const el = document.getElementById('version-line');
    if (!el) return;
    const bits = [];
    let started = null;
    if (data.version) bits.push('v' + data.version);
    // Guard: a malformed/missing startupAt (string, 0, NaN, future
    // timestamp) used to render "uptime NaNh NaNm" or a negative
    // uptime. Require a finite positive number that's <= now before
    // doing the diff math, otherwise skip the uptime/started lines.
    const startupAt = Number(data.startupAt);
    if (Number.isFinite(startupAt) && startupAt > 0 && startupAt <= Date.now()) {
      const ms = Date.now() - startupAt;
      const h  = Math.floor(ms / 3_600_000);
      const m  = Math.floor((ms % 3_600_000) / 60_000);
      const label = h > 0 ? (h + 'h ' + m + 'm') : (m + 'm');
      bits.push('uptime ' + label);
      // A <time> element, so the start carries its machine-readable instant.
      started = document.createElement('time');
      started.dateTime = new Date(startupAt).toISOString();
      started.textContent = new Date(startupAt).toLocaleString();
    }
    el.textContent = bits.join(' · ') + (started ? (bits.length ? ' · ' : '') + 'started ' : '');
    if (started) el.appendChild(started);
  } catch (_) { /* silent — version line stays blank */ }
}
renderVersion();
setInterval(renderVersion, 60_000);

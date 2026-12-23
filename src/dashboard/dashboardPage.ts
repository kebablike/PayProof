export function renderDashboardPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PayProof — Live Dashboard</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b0f17;
      color: #e6edf3;
      margin: 0;
      padding: 28px 16px;
    }
    .wrap { max-width: 980px; margin: 0 auto; }
    .top {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 24px;
      gap: 12px;
      flex-wrap: wrap;
    }
    h1 { margin: 0; font-size: 24px; }
    a.btn {
      text-decoration: none;
      background: #238636;
      color: #fff;
      padding: 9px 14px;
      border-radius: 8px;
      font-size: 14px;
      font-weight: 600;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .kpi {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 16px;
    }
    .kpi .label { font-size: 12px; color: #8b949e; text-transform: uppercase; letter-spacing: .04em; }
    .kpi .val { font-size: 24px; font-weight: 700; margin-top: 6px; }
    .green { color: #7ee787; }
    .amber { color: #f2cc60; }
    .red { color: #ff7b72; }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 18px;
      margin-bottom: 20px;
      overflow-x: auto;
    }
    h2 { margin: 0 0 12px; font-size: 17px; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid #21262d; }
    th { color: #8b949e; font-weight: 600; }
    .pill {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
    }
    .pill.ok { background: #12261e; color: #7ee787; }
    .pill.block { background: #2a1417; color: #ff7b72; }
    .pill.warn { background: #2d230f; color: #f2cc60; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <div>
        <h1>PayProof — Live Dashboard</h1>
        <div style="color:#8b949e;font-size:13px;margin-top:4px;">Verified AI agent micropayments (auto-refreshes every 5s)</div>
      </div>
      <a class="btn" href="/seller">+ Add Seller API</a>
    </div>

    <div class="grid">
      <div class="kpi"><div class="label">Total Requests</div><div class="val" id="kTotal">0</div></div>
      <div class="kpi"><div class="label">Settled Volume</div><div class="val green" id="kGross">$0.00</div></div>
      <div class="kpi"><div class="label">PayProof Fees (5%)</div><div class="val green" id="kFee">$0.00</div></div>
      <div class="kpi"><div class="label">Saved for Agents</div><div class="val amber" id="kSaved">$0.00</div></div>
    </div>

    <div class="card">
      <h2>Service Reliability &amp; Revenue</h2>
      <table>
        <thead>
          <tr>
            <th>Service</th>
            <th>Reliability</th>
            <th>Settled</th>
            <th>Blocked</th>
            <th>Avg Latency</th>
            <th>Seller Net</th>
            <th>Saved</th>
          </tr>
        </thead>
        <tbody id="svcRows"><tr><td colspan="7" style="color:#8b949e;">No traffic yet.</td></tr></tbody>
      </table>
    </div>

    <div class="card">
      <h2>Recent Requests</h2>
      <table>
        <thead>
          <tr>
            <th>Time</th>
            <th>Service</th>
            <th>Status</th>
            <th>Decision</th>
            <th>Settlement</th>
            <th>Reason</th>
            <th>Latency</th>
          </tr>
        </thead>
        <tbody id="evRows"><tr><td colspan="7" style="color:#8b949e;">No requests yet.</td></tr></tbody>
      </table>
    </div>
  </div>

  <script>
    function fmtUsd(v) { return '$' + Number(v || 0).toFixed(4); }
    async function refresh() {
      const res = await fetch('/v1/metrics');
      const m = await res.json();
      document.getElementById('kTotal').textContent = m.totalCalls;
      document.getElementById('kGross').textContent = fmtUsd(m.grossSettledUsd);
      document.getElementById('kFee').textContent = fmtUsd(m.platformFeeUsd);
      document.getElementById('kSaved').textContent = fmtUsd(m.savedForAgentsUsd);

      const svcRows = document.getElementById('svcRows');
      if (!m.byService.length) {
        svcRows.innerHTML = '<tr><td colspan="7" style="color:#8b949e;">No traffic yet.</td></tr>';
      } else {
        svcRows.innerHTML = m.byService.map(s =>
          '<tr><td><strong>' + s.serviceId + '</strong></td>' +
          '<td>' + s.reliabilityPct + '%</td>' +
          '<td class="green">' + s.settledCount + '</td>' +
          '<td class="red">' + s.blockedCount + '</td>' +
          '<td>' + s.avgLatencyMs + ' ms</td>' +
          '<td>' + fmtUsd(s.sellerNetUsd) + '</td>' +
          '<td class="amber">' + fmtUsd(s.savedForAgentsUsd) + '</td></tr>'
        ).join('');
      }

      const evRows = document.getElementById('evRows');
      if (!m.recentEvents.length) {
        evRows.innerHTML = '<tr><td colspan="7" style="color:#8b949e;">No requests yet.</td></tr>';
      } else {
        evRows.innerHTML = m.recentEvents.map(e => {
          const cls = e.settlement === 'SETTLED' ? 'ok' : (e.settlement === 'NOT_SETTLED' ? 'block' : 'warn');
          return '<tr><td>' + new Date(e.timestamp).toLocaleTimeString() + '</td>' +
            '<td>' + e.serviceId + '</td>' +
            '<td>' + e.upstreamStatus + '</td>' +
            '<td>' + e.decision + '</td>' +
            '<td><span class="pill ' + cls + '">' + e.settlement + '</span></td>' +
            '<td>' + e.reason + '</td>' +
            '<td>' + e.latencyMs + ' ms</td></tr>';
        }).join('');
      }
    }
    refresh();
    setInterval(refresh, 5000);
  </script>
</body>
</html>`;
}

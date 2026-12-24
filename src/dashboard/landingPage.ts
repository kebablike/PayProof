export function renderLandingPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>PayProof — Verified Micropayments Gateway for AI Agents &amp; APIs</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #0b0f17;
      color: #e6edf3;
      margin: 0;
      line-height: 1.55;
    }
    a { color: inherit; text-decoration: none; }
    .nav {
      max-width: 1000px;
      margin: 0 auto;
      padding: 20px 24px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 1px solid #1e293b;
    }
    .brand {
      font-weight: 800;
      font-size: 1.15rem;
      letter-spacing: -0.02em;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .badge {
      font-size: 0.72rem;
      font-weight: 600;
      padding: 3px 8px;
      border-radius: 999px;
      background: #172554;
      color: #93c5fd;
      border: 1px solid #1d4ed8;
    }
    .nav-links {
      display: flex;
      gap: 18px;
      font-size: 0.92rem;
      color: #94a3b8;
    }
    .nav-links a:hover { color: #f8fafc; }
    .wrap {
      max-width: 1000px;
      margin: 0 auto;
      padding: 56px 24px 72px;
    }
    .hero {
      max-width: 760px;
    }
    h1 {
      font-size: clamp(2rem, 4.5vw, 3rem);
      line-height: 1.12;
      letter-spacing: -0.03em;
      margin: 0 0 18px;
      color: #f8fafc;
    }
    .lead {
      font-size: 1.12rem;
      color: #94a3b8;
      margin: 0 0 28px;
      max-width: 660px;
    }
    .cta-row {
      display: flex;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 42px;
    }
    .btn {
      display: inline-block;
      padding: 12px 20px;
      border-radius: 9px;
      font-weight: 600;
      font-size: 0.95rem;
      border: 1px solid transparent;
    }
    .btn-primary {
      background: #2563eb;
      color: #ffffff;
    }
    .btn-primary:hover { background: #1d4ed8; }
    .btn-secondary {
      background: #131a26;
      color: #e2e8f0;
      border-color: #293548;
    }
    .btn-secondary:hover { border-color: #475569; }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 14px;
      margin-bottom: 48px;
    }
    .stat {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 12px;
      padding: 16px 18px;
    }
    .stat-label {
      font-size: 0.78rem;
      color: #94a3b8;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .stat-val {
      font-size: 1.45rem;
      font-weight: 700;
      margin-top: 4px;
      color: #f8fafc;
    }
    .stat-val.green { color: #34d399; }
    .stat-val.blue { color: #60a5fa; }
    .section-title {
      font-size: 1.25rem;
      margin: 0 0 18px;
      color: #f8fafc;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 16px;
      margin-bottom: 48px;
    }
    .card {
      background: #111827;
      border: 1px solid #1f2937;
      border-radius: 12px;
      padding: 20px;
    }
    .card h3 {
      margin: 0 0 8px;
      font-size: 1rem;
      color: #f8fafc;
    }
    .card p {
      margin: 0;
      font-size: 0.92rem;
      color: #94a3b8;
    }
    pre {
      background: #0d1320;
      border: 1px solid #1e293b;
      border-radius: 10px;
      padding: 16px 18px;
      overflow-x: auto;
      font-size: 0.85rem;
      color: #cbd5e1;
      margin: 0;
    }
    footer {
      max-width: 1000px;
      margin: 0 auto;
      padding: 22px 24px 40px;
      border-top: 1px solid #1e293b;
      color: #64748b;
      font-size: 0.85rem;
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
    }
  </style>
</head>
<body>
  <nav class="nav">
    <div class="brand">
      PayProof
      <span class="badge">x402 Testnet MVP</span>
    </div>
    <div class="nav-links">
      <a href="/seller">Publish API</a>
      <a href="/dashboard">Live Dashboard</a>
      <a href="/v1/services">JSON Catalog</a>
      <a href="/health">Status</a>
    </div>
  </nav>

  <main class="wrap">
    <section class="hero">
      <h1>Agents pay only when your API returns verified data.</h1>
      <p class="lead">
        PayProof turns any HTTP API into an x402 agent-payable endpoint in two minutes.
        Every response is checked before settlement: valid data settles automatically,
        while timeouts, HTTP 500s, and fake HTTP 200 null payloads cost the agent $0.
      </p>
      <div class="cta-row">
        <a class="btn btn-primary" href="/seller">Publish an API</a>
        <a class="btn btn-secondary" href="/dashboard">Open Live Dashboard</a>
        <a class="btn btn-secondary" href="/v1/services">Inspect /v1/services</a>
      </div>
    </section>

    <section class="stats" aria-label="Live gateway stats">
      <div class="stat">
        <div class="stat-label">Active APIs</div>
        <div class="stat-val blue" id="stat-services">—</div>
      </div>
      <div class="stat">
        <div class="stat-label">Verified Calls</div>
        <div class="stat-val green" id="stat-settled">—</div>
      </div>
      <div class="stat">
        <div class="stat-label">Saved for Agents</div>
        <div class="stat-val green" id="stat-saved">—</div>
      </div>
      <div class="stat">
        <div class="stat-label">Platform Fee</div>
        <div class="stat-val">5% on valid calls</div>
      </div>
    </section>

    <h2 class="section-title">Why developers use PayProof</h2>
    <section class="grid">
      <div class="card">
        <h3>Conditional x402 Settlement</h3>
        <p>Standard pay-per-call settles even when an upstream API returns garbage or times out. PayProof verifies required JSON fields and HTTP status before calling settle().</p>
      </div>
      <div class="card">
        <h3>2-Minute Seller Onboarding</h3>
        <p>Paste your existing endpoint URL, set a per-call price in USD, and list required response fields. PayProof exposes a machine-readable x402 endpoint immediately.</p>
      </div>
      <div class="card">
        <h3>Simple, Aligned Pricing</h3>
        <p>No monthly fee, no custom token, no fund custody. PayProof takes 5% only when a verified response is delivered; blocked calls settle for $0.</p>
      </div>
    </section>

    <h2 class="section-title">How it works in 3 steps</h2>
    <section class="grid">
      <div class="card">
        <h3>1. Register your API</h3>
        <p>Add your upstream URL, price (e.g. $0.02/call), timeout, and required JSON fields on <a href="/seller" style="color:#60a5fa;text-decoration:underline">/seller</a>.</p>
      </div>
      <div class="card">
        <h3>2. Agent discovers &amp; authorizes</h3>
        <p>An AI agent reads <code>/v1/services</code>, receives the HTTP 402 x402 challenge, checks its own budget, and sends a signed payment header.</p>
      </div>
      <div class="card">
        <h3>3. Verify, then settle</h3>
        <p>PayProof proxies the request, validates the payload, settles only on <code>RELEASE</code>, and logs reliability metrics on <a href="/dashboard" style="color:#60a5fa;text-decoration:underline">/dashboard</a>.</p>
      </div>
    </section>

    <h2 class="section-title">Quick check from your terminal</h2>
    <pre><code># 1. Discover machine-readable endpoints and USD prices
curl -s /v1/services

# 2. Request a protected endpoint (returns HTTP 402 + PAYMENT-REQUIRED x402 challenge)
curl -i /v1/call/&lt;service-id&gt;</code></pre>
  </main>

  <footer>
    <span>PayProof — Verified Micropayments Gateway (Test Mode, $0 real money)</span>
    <span>Protocol: HTTP 402 / x402 (USDC on Base Sepolia)</span>
  </footer>

  <script>
    async function loadStats() {
      try {
        const [sRes, mRes] = await Promise.all([
          fetch('/v1/services'),
          fetch('/v1/metrics')
        ]);
        if (sRes.ok) {
          const s = await sRes.json();
          document.getElementById('stat-services').textContent = String((s.services || []).length);
        }
        if (mRes.ok) {
          const m = await mRes.json();
          document.getElementById('stat-settled').textContent = String(m.settledCount ?? 0);
          document.getElementById('stat-saved').textContent = '$' + Number(m.savedForAgentsUsd ?? 0).toFixed(4);
        }
      } catch {}
    }
    loadStats();
  </script>
</body>
</html>`;
}

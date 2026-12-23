export function renderSellerPageHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>PayProof — Register Your API</title>
  <style>
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0b0f17;
      color: #e6edf3;
      margin: 0;
      padding: 32px 16px;
    }
    .wrap { max-width: 680px; margin: 0 auto; }
    h1 { margin: 0 0 8px; font-size: 26px; }
    p.sub { margin: 0 0 24px; color: #8b949e; }
    .card {
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 20px;
      margin-bottom: 20px;
    }
    label { display: block; font-size: 13px; color: #c9d1d9; margin: 12px 0 6px; }
    input {
      width: 100%;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #e6edf3;
      font-size: 14px;
    }
    .row { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
    button {
      margin-top: 18px;
      width: 100%;
      padding: 12px;
      border: none;
      border-radius: 8px;
      background: #238636;
      color: #fff;
      font-weight: 600;
      font-size: 15px;
      cursor: pointer;
    }
    button:hover { background: #2ea043; }
    .msg {
      margin-top: 14px;
      padding: 12px;
      border-radius: 8px;
      font-size: 14px;
      display: none;
    }
    .msg.ok { display: block; background: #12261e; border: 1px solid #238636; color: #7ee787; }
    .msg.err { display: block; background: #2a1417; border: 1px solid #da3633; color: #ff7b72; }
    code {
      background: #0d1117;
      padding: 2px 6px;
      border-radius: 4px;
      font-size: 13px;
    }
    ul { list-style: none; padding: 0; margin: 0; }
    li {
      padding: 10px 0;
      border-bottom: 1px solid #21262d;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
    }
    li:last-child { border-bottom: none; }
    .price { color: #7ee787; font-weight: 600; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>PayProof — Seller Onboarding</h1>
    <p class="sub">Make your API payable by AI agents in 60 seconds. Payments settle only when your response passes verification.</p>

    <div class="card">
      <form id="svcForm">
        <div class="row">
          <div>
            <label for="id">Service ID (URL slug)</label>
            <input id="id" name="id" placeholder="weather-pro" required />
          </div>
          <div>
            <label for="name">Display Name</label>
            <input id="name" name="name" placeholder="Weather Pro API" required />
          </div>
        </div>

        <label for="upstreamUrl">Your API Endpoint URL</label>
        <input id="upstreamUrl" name="upstreamUrl" placeholder="https://api.example.com/v1/weather" required />

        <div class="row">
          <div>
            <label for="priceUsd">Price per call (USD)</label>
            <input id="priceUsd" name="priceUsd" type="number" step="0.001" min="0.001" value="0.02" required />
          </div>
          <div>
            <label for="timeoutMs">Max timeout (ms)</label>
            <input id="timeoutMs" name="timeoutMs" type="number" min="100" max="60000" value="3000" required />
          </div>
        </div>

        <label for="sellerAddress">Payout Wallet Address (USDC on Base)</label>
        <input id="sellerAddress" name="sellerAddress" placeholder="0x..." />

        <label for="requiredFields">Required JSON fields for payment release (comma-separated)</label>
        <input id="requiredFields" name="requiredFields" placeholder="symbol, priceUsd" />

        <button type="submit">Create PayProof Endpoint</button>
      </form>
      <div id="msg" class="msg"></div>
    </div>

    <div class="card">
      <h2 style="margin:0 0 12px;font-size:18px;">Active Services</h2>
      <ul id="svcList"><li style="color:#8b949e;">Loading...</li></ul>
    </div>
  </div>

  <script>
    async function loadServices() {
      const res = await fetch('/v1/services');
      const data = await res.json();
      const ul = document.getElementById('svcList');
      if (!data.services.length) {
        ul.innerHTML = '<li style="color:#8b949e;">No services registered yet.</li>';
        return;
      }
      ul.innerHTML = data.services.map(s =>
        '<li><div><strong>' + s.name + '</strong><br/><code>' + location.origin + s.callPath + '</code></div>' +
        '<span class="price">$' + s.priceUsd + '</span></li>'
      ).join('');
    }

    document.getElementById('svcForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const msg = document.getElementById('msg');
      msg.className = 'msg';
      const body = {
        id: document.getElementById('id').value,
        name: document.getElementById('name').value,
        upstreamUrl: document.getElementById('upstreamUrl').value,
        priceUsd: Number(document.getElementById('priceUsd').value),
        timeoutMs: Number(document.getElementById('timeoutMs').value),
        sellerAddress: document.getElementById('sellerAddress').value || undefined,
        requiredFields: document.getElementById('requiredFields').value
          .split(',').map(x => x.trim()).filter(Boolean)
      };
      const res = await fetch('/v1/services', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      if (res.ok) {
        msg.className = 'msg ok';
        msg.innerHTML = 'Live! Agents can now call <code>' + location.origin + data.callPath + '</code>';
        e.target.reset();
        loadServices();
      } else {
        msg.className = 'msg err';
        msg.textContent = data.error || 'Failed to register service';
      }
    });

    loadServices();
  </script>
</body>
</html>`;
}

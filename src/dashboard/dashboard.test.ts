import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMockSellerServer } from "../mock-seller/server.js";
import { createGatewayServer } from "../gateway/server.js";
import { createTestPaymentHeader } from "../payments/x402.js";
import type { ServiceConfig } from "../gateway/types.js";
import type { DashboardSummary } from "../db/ledger.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-step11-"));
const ledgerPath = path.join(tmpDir, "ledger.json");

const mockSeller = createMockSellerServer();
await new Promise<void>((resolve) => mockSeller.listen(0, "127.0.0.1", resolve));
const sellerAddr = mockSeller.address();
if (!sellerAddr || typeof sellerAddr === "string") throw new Error("Bind failed");

const service: ServiceConfig = {
  id: "quote-demo",
  name: "Crypto Price Quote",
  upstreamUrl: `http://127.0.0.1:${sellerAddr.port}/api/quote`,
  priceUsd: 0.02,
  timeoutMs: 350,
  sellerAddress: "0x2222222222222222222222222222222222222222",
  requiredFields: ["symbol", "priceUsd"],
};

const gw1 = createGatewayServer({
  services: [service],
  ledgerPath,
  requirePayment: true,
});
await new Promise<void>((resolve) => gw1.listen(0, "127.0.0.1", resolve));
const addr1 = gw1.address();
if (!addr1 || typeof addr1 === "string") throw new Error("Bind failed");
const url1 = `http://127.0.0.1:${addr1.port}`;

try {
  // 1. Dashboard HTML loads
  const htmlRes = await fetch(`${url1}/dashboard`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes("PayProof — Live Dashboard"));
  console.log("PASS 1/4 [dashboard page]: GET /dashboard serves live UI");

  // Generate 5 real mixed calls: 1 unpaid, 2 valid paid, 1 garbage paid, 1 timeout paid
  await fetch(`${url1}/v1/call/quote-demo?symbol=BTC`);
  await fetch(`${url1}/v1/call/quote-demo?symbol=BTC&mode=ok`, {
    headers: { "payment-signature": createTestPaymentHeader(service) },
  });
  await fetch(`${url1}/v1/call/quote-demo?symbol=ETH&mode=ok`, {
    headers: { "payment-signature": createTestPaymentHeader(service) },
  });
  await fetch(`${url1}/v1/call/quote-demo?symbol=BTC&mode=garbage`, {
    headers: { "payment-signature": createTestPaymentHeader(service) },
  });
  await fetch(`${url1}/v1/call/quote-demo?symbol=BTC&mode=slow&delayMs=900`, {
    headers: { "payment-signature": createTestPaymentHeader(service) },
  });

  // 2. Metrics API computes exact revenue, 5% fee, saved money, and 50% reliability
  const mRes = await fetch(`${url1}/v1/metrics`);
  assert.equal(mRes.status, 200);
  const m = (await mRes.json()) as DashboardSummary;
  assert.equal(m.totalCalls, 5);
  assert.equal(m.unpaidChallenges, 1);
  assert.equal(m.settledCount, 2);
  assert.equal(m.blockedCount, 2);
  assert.equal(m.grossSettledUsd, 0.04);
  assert.equal(m.platformFeeUsd, 0.002);
  assert.equal(m.sellerNetUsd, 0.038);
  assert.equal(m.savedForAgentsUsd, 0.04);
  console.log("PASS 2/4 [metrics totals]: $0.04 settled ($0.002 fee), $0.04 saved for agents");

  // 3. Per-service reliability score
  assert.equal(m.byService.length, 1);
  assert.equal(m.byService[0].reliabilityPct, 50);
  assert.equal(m.recentEvents.length, 5);
  console.log("PASS 3/4 [reliability]: Per-service reliability score = 50% (2/4 paid)");
} finally {
  await new Promise<void>((resolve, reject) =>
    gw1.close((err) => (err ? reject(err) : resolve()))
  );
}

// 4. Ledger persists across restart
const gw2 = createGatewayServer({
  services: [service],
  ledgerPath,
  requirePayment: true,
});
await new Promise<void>((resolve) => gw2.listen(0, "127.0.0.1", resolve));
const addr2 = gw2.address();
if (!addr2 || typeof addr2 === "string") throw new Error("Bind failed");
const url2 = `http://127.0.0.1:${addr2.port}`;

try {
  const mRes2 = await fetch(`${url2}/v1/metrics`);
  const m2 = (await mRes2.json()) as DashboardSummary;
  assert.equal(m2.totalCalls, 5);
  assert.equal(m2.grossSettledUsd, 0.04);
  console.log("PASS 4/4 [persistence]: Ledger metrics survived server restart cleanly");
  console.log("\nAll 4 dashboard & ledger tests passed.");
} finally {
  await new Promise<void>((resolve, reject) =>
    gw2.close((err) => (err ? reject(err) : resolve()))
  );
  await new Promise<void>((resolve, reject) =>
    mockSeller.close((err) => (err ? reject(err) : resolve()))
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

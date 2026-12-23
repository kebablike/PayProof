import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMockSellerServer } from "../mock-seller/server.js";
import { createGatewayServer } from "../gateway/server.js";
import { PayProofAgentClient } from "./client.js";
import type { DashboardSummary } from "../db/ledger.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-step12-"));
const storagePath = path.join(tmpDir, "services.json");
const ledgerPath = path.join(tmpDir, "ledger.json");

const mockSeller = createMockSellerServer();
await new Promise<void>((resolve) => mockSeller.listen(0, "127.0.0.1", resolve));
const sellerAddr = mockSeller.address();
if (!sellerAddr || typeof sellerAddr === "string") throw new Error("Bind failed");

const gateway = createGatewayServer({
  storagePath,
  ledgerPath,
  requirePayment: true,
});
await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const gwAddr = gateway.address();
if (!gwAddr || typeof gwAddr === "string") throw new Error("Bind failed");
const gwUrl = `http://127.0.0.1:${gwAddr.port}`;

try {
  // Step 1: Seller onboards a new API at $0.02/call
  const regRes = await fetch(`${gwUrl}/v1/services`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "live-quotes",
      name: "Live Crypto Quotes",
      upstreamUrl: `http://127.0.0.1:${sellerAddr.port}/api/quote`,
      priceUsd: 0.02,
      timeoutMs: 350,
      sellerAddress: "0x4444444444444444444444444444444444444444",
      requiredFields: ["symbol", "priceUsd"],
    }),
  });
  assert.equal(regRes.status, 201);

  // Step 2: Autonomous AI Agent starts with a strict $0.05 budget
  const agent = new PayProofAgentClient({
    gatewayUrl: gwUrl,
    payerAddress: "0x9999999999999999999999999999999999999999",
    budgetUsd: 0.05,
    maxPerCallUsd: 0.03,
  });

  // Discover services automatically
  const discovered = await agent.discoverServices();
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].id, "live-quotes");
  assert.equal(discovered[0].priceUsd, 0.02);
  console.log("PASS 1/6 [discover]: Agent discovered live-quotes ($0.02/call)");

  // Call 1: Valid BTC quote -> SETTLED ($0.02 spent, $0.03 left)
  const c1 = await agent.callService("live-quotes", { symbol: "BTC", mode: "ok" });
  assert.equal(c1.ok, true);
  assert.equal(c1.settled, true);
  assert.equal(c1.spentUsd, 0.02);
  assert.equal(c1.remainingBudgetUsd, 0.03);
  console.log("PASS 2/6 [call 1 ok]: Paid $0.02, got valid BTC quote, $0.03 left");

  // Call 2: Garbage HTTP 200 -> NOT_SETTLED ($0 spent, STILL $0.03 left!)
  const c2 = await agent.callService("live-quotes", { symbol: "BTC", mode: "garbage" });
  assert.equal(c2.ok, false);
  assert.equal(c2.settled, false);
  assert.equal(c2.decision, "HOLD_REFUND");
  assert.equal(c2.spentUsd, 0);
  assert.equal(c2.remainingBudgetUsd, 0.03);
  console.log("PASS 3/6 [call 2 garbage]: Blocked bad data, agent lost $0 ($0.03 left)");

  // Call 3: Timeout -> NOT_SETTLED ($0 spent, STILL $0.03 left!)
  const c3 = await agent.callService("live-quotes", {
    symbol: "BTC",
    mode: "slow",
    delayMs: "900",
  });
  assert.equal(c3.ok, false);
  assert.equal(c3.status, 504);
  assert.equal(c3.settled, false);
  assert.equal(c3.spentUsd, 0);
  assert.equal(c3.remainingBudgetUsd, 0.03);
  console.log("PASS 4/6 [call 3 timeout]: Blocked timeout, agent lost $0 ($0.03 left)");

  // Call 4: Valid ETH quote -> SETTLED ($0.02 spent, $0.01 left)
  const c4 = await agent.callService("live-quotes", { symbol: "ETH", mode: "ok" });
  assert.equal(c4.ok, true);
  assert.equal(c4.settled, true);
  assert.equal(c4.remainingBudgetUsd, 0.01);
  console.log("PASS 5/6 [call 4 ok]: Paid $0.02, got valid ETH quote, $0.01 left");

  // Call 5: Another $0.02 call with only $0.01 left -> Agent stops itself!
  const c5 = await agent.callService("live-quotes", { symbol: "BTC", mode: "ok" });
  assert.equal(c5.ok, false);
  assert.equal(c5.settled, false);
  assert.equal(c5.reason, "BUDGET_EXCEEDED");
  assert.equal(agent.getTotalSpentUsd(), 0.04);
  assert.equal(agent.getRemainingBudgetUsd(), 0.01);

  // Verify dashboard ledger matches agent's exact accounting
  const mRes = await fetch(`${gwUrl}/v1/metrics`);
  const metrics = (await mRes.json()) as DashboardSummary;
  assert.equal(metrics.settledCount, 2);
  assert.equal(metrics.blockedCount, 2);
  assert.equal(metrics.grossSettledUsd, 0.04);
  assert.equal(metrics.platformFeeUsd, 0.002);
  assert.equal(metrics.savedForAgentsUsd, 0.04);
  assert.equal(metrics.byService[0].reliabilityPct, 50);
  console.log("PASS 6/6 [budget guard + ledger]: Agent stopped at $0.01 left; ledger 100% synced");

  console.log("\nAll 6 end-to-end autonomous AI agent tests passed.");
} finally {
  await new Promise<void>((resolve, reject) =>
    gateway.close((err) => (err ? reject(err) : resolve()))
  );
  await new Promise<void>((resolve, reject) =>
    mockSeller.close((err) => (err ? reject(err) : resolve()))
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

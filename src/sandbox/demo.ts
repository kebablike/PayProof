// PayProof sandbox demo: 4 cases, local only, test-mode x402 (no real money, no network).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMockSellerServer } from "../mock-seller/server.js";
import { createGatewayServer } from "../gateway/server.js";
import { PayProofAgentClient } from "../agent-client/client.js";
import type { DashboardSummary } from "../db/ledger.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-sandbox-"));
const seller = createMockSellerServer();
await new Promise<void>((r) => seller.listen(0, "127.0.0.1", r));
const sAddr = seller.address();
const gateway = createGatewayServer({
  storagePath: path.join(tmp, "services.json"),
  ledgerPath: path.join(tmp, "ledger.json"),
  requirePayment: true,
});
await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
const gAddr = gateway.address();
if (!sAddr || typeof sAddr === "string" || !gAddr || typeof gAddr === "string") throw new Error("bind failed");
const gw = `http://127.0.0.1:${gAddr.port}`;
let failed = 0;
const check = (cond: boolean, label: string) => {
  if (!cond) failed++;
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}`);
};

try {
  const reg = await fetch(`${gw}/v1/services`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "sandbox-quote", name: "Sandbox Quote API",
      upstreamUrl: `http://127.0.0.1:${sAddr.port}/api/quote`,
      priceUsd: 0.02, timeoutMs: 500,
      sellerAddress: "0x4444444444444444444444444444444444444444",
      requiredFields: ["symbol", "priceUsd"],
    }),
  });
  console.log(`PayProof sandbox (test-mode x402, no real funds). Service registered: HTTP ${reg.status}, $0.02/call\n`);
  const agent = new PayProofAgentClient({
    gatewayUrl: gw, payerAddress: "0x9999999999999999999999999999999999999999", budgetUsd: 0.1,
  });
  const show = (name: string, r: Awaited<ReturnType<typeof agent.callService>>) =>
    console.log(`${name}\n  status=${r.status} decision=${r.decision} reason=${r.reason} settled=${r.settled} spent=$${r.spentUsd} budgetLeft=$${r.remainingBudgetUsd}`);

  const a = await agent.callService("sandbox-quote", { symbol: "BTC", mode: "ok" });
  show("Case A  valid JSON", a);
  check(a.settled && a.spentUsd === 0.02, "settled, agent paid $0.02");
  const b = await agent.callService("sandbox-quote", { symbol: "BTC", mode: "garbage" });
  show("Case B  HTTP 200 with {data:null}", b);
  check(!b.settled && b.spentUsd === 0, "rejected before settle(), agent paid $0");
  const c = await agent.callService("sandbox-quote", { symbol: "BTC", mode: "error" });
  show("Case C1 upstream HTTP 500", c);
  check(!c.settled && c.spentUsd === 0, "rejected before settle(), agent paid $0");
  const d = await agent.callService("sandbox-quote", { symbol: "BTC", mode: "slow", delayMs: "1200" });
  show("Case C2 upstream timeout (1200ms > 500ms limit)", d);
  check(!d.settled && d.spentUsd === 0 && d.status === 504, "504, rejected before settle(), agent paid $0");

  const m = (await (await fetch(`${gw}/v1/metrics`)).json()) as DashboardSummary;
  console.log(`\nLedger: settled=${m.settledCount} blocked=${m.blockedCount} gross=$${m.grossSettledUsd} payproofFee(5%)=$${m.platformFeeUsd} savedForAgent=$${m.savedForAgentsUsd}`);
  check(m.settledCount === 1 && m.grossSettledUsd === 0.02 && m.platformFeeUsd === 0.001, "ledger: 1 settled, $0.02 gross, $0.001 fee, seller nets $0.019");
  console.log(failed ? `\n${failed} check(s) FAILED` : "\nAll sandbox checks passed. Agent spent $0.02 total for 1 good answer out of 4 calls.");
} finally {
  await new Promise<void>((r) => gateway.close(() => r()));
  await new Promise<void>((r) => seller.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

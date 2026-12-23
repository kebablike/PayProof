import path from "node:path";
import { createMockSellerServer } from "./mock-seller/server.js";
import { createGatewayServer } from "./gateway/server.js";
import { ServiceStore } from "./db/store.js";
import { CallLedger } from "./db/ledger.js";
import { PayProofAgentClient } from "./agent-client/client.js";

const PORT = Number(process.env.PORT ?? 8787);
const DEMO_SELLER_PORT = Number(process.env.DEMO_SELLER_PORT ?? 8788);
const HOST = process.env.HOST ?? "0.0.0.0";
const DATA_DIR = process.env.PAYPROOF_DATA_DIR ?? path.resolve(process.cwd(), "data");
const STORAGE_PATH = path.join(DATA_DIR, "services.json");
const LEDGER_PATH = path.join(DATA_DIR, "ledger.json");

// Start internal demo upstream seller on a deterministic local port
const demoSeller = createMockSellerServer();
await new Promise<void>((resolve) =>
  demoSeller.listen(DEMO_SELLER_PORT, "127.0.0.1", resolve)
);
const demoUpstreamUrl = `http://127.0.0.1:${DEMO_SELLER_PORT}/api/quote`;

const store = new ServiceStore([], STORAGE_PATH);
const ledger = new CallLedger(LEDGER_PATH);

if (!store.get("demo-crypto-quote")) {
  store.add({
    id: "demo-crypto-quote",
    name: "Demo Crypto Quote API",
    upstreamUrl: demoUpstreamUrl,
    priceUsd: 0.02,
    timeoutMs: 800,
    sellerAddress: "0x1111111111111111111111111111111111111111",
    requiredFields: ["symbol", "priceUsd"],
  });
}

const gateway = createGatewayServer({
  store,
  ledger,
  requirePayment: true,
});

await new Promise<void>((resolve) => gateway.listen(PORT, HOST, resolve));
console.log(`PayProof Gateway listening on http://${HOST}:${PORT}`);

if (ledger.getSummary().totalCalls === 0) {
  const demoAgent = new PayProofAgentClient({
    gatewayUrl: `http://127.0.0.1:${PORT}`,
    payerAddress: "0x9999999999999999999999999999999999999999",
    budgetUsd: 0.1,
  });
  await demoAgent.callService("demo-crypto-quote", { symbol: "BTC", mode: "ok" });
  await demoAgent.callService("demo-crypto-quote", { symbol: "BTC", mode: "garbage" });
  await demoAgent.callService("demo-crypto-quote", { symbol: "ETH", mode: "ok" });
  console.log("Seeded initial demo metrics (2 settled, 1 blocked garbage call).");
}

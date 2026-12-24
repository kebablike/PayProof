import assert from "node:assert/strict";
import { createMockSellerServer } from "../mock-seller/server.js";
import { createGatewayServer } from "./server.js";

const mockSeller = createMockSellerServer();
await new Promise<void>((resolve) => mockSeller.listen(0, "127.0.0.1", resolve));
const sellerAddr = mockSeller.address();
if (!sellerAddr || typeof sellerAddr === "string") {
  throw new Error("Failed to bind mock seller");
}
const sellerUrl = `http://127.0.0.1:${sellerAddr.port}/api/quote`;

const gateway = createGatewayServer({
  requirePayment: false,
  services: [
    {
      id: "quote-demo",
      name: "Crypto Price Quote (Demo)",
      upstreamUrl: sellerUrl,
      priceUsd: 0.02,
      timeoutMs: 400,
      requiredFields: ["symbol", "priceUsd"],
    },
  ],
});
await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const gwAddr = gateway.address();
if (!gwAddr || typeof gwAddr === "string") {
  throw new Error("Failed to bind gateway");
}
const gwUrl = `http://127.0.0.1:${gwAddr.port}`;

try {
  // 1. Machine-readable catalog
  const catRes = await fetch(`${gwUrl}/v1/services`);
  assert.equal(catRes.status, 200);
  const catJson = (await catRes.json()) as { services: Array<{ id: string; priceUsd: number }> };
  assert.equal(catJson.services.length, 1);
  assert.equal(catJson.services[0].id, "quote-demo");
  assert.equal(catJson.services[0].priceUsd, 0.02);
  console.log("PASS 1/6 [catalog]: /v1/services returns machine-readable service & price");

  // 2. Valid proxied call -> RELEASE
  const okRes = await fetch(`${gwUrl}/v1/call/quote-demo?symbol=ETH&mode=ok`);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-payproof-decision"), "RELEASE");
  assert.equal(okRes.headers.get("x-payproof-reason"), "ok");
  console.log("PASS 2/6 [proxy ok]: Valid response -> RELEASE");

  // 3. Garbage HTTP 200 -> HOLD_REFUND
  const garbageRes = await fetch(`${gwUrl}/v1/call/quote-demo?symbol=ETH&mode=garbage`);
  assert.equal(garbageRes.status, 200);
  assert.equal(garbageRes.headers.get("x-payproof-decision"), "HOLD_REFUND");
  assert.equal(garbageRes.headers.get("x-payproof-reason"), "missing_required_field:symbol");
  console.log("PASS 3/6 [garbage 200]: Caught fake-OK response -> HOLD_REFUND");

  // 4. Unknown service returns 404
  const notFoundRes = await fetch(`${gwUrl}/v1/call/does-not-exist`);
  assert.equal(notFoundRes.status, 404);
  console.log("PASS 4/6 [unknown service]: Returns clean HTTP 404");

  // 5. Upstream 500 -> HOLD_REFUND
  const errRes = await fetch(`${gwUrl}/v1/call/quote-demo?mode=error`);
  assert.equal(errRes.status, 500);
  assert.equal(errRes.headers.get("x-payproof-decision"), "HOLD_REFUND");
  console.log("PASS 5/6 [upstream error]: HTTP 500 -> HOLD_REFUND");

  // 6. Upstream slow response -> 504 + HOLD_REFUND
  const slowRes = await fetch(`${gwUrl}/v1/call/quote-demo?mode=slow&delayMs=1200`);
  assert.equal(slowRes.status, 504);
  assert.equal(slowRes.headers.get("x-payproof-decision"), "HOLD_REFUND");
  assert.equal(slowRes.headers.get("x-payproof-reason"), "upstream_timeout");
  console.log("PASS 6/6 [timeout]: Slow seller -> 504 + HOLD_REFUND");

  console.log("\nAll 6 gateway + verifier integration tests passed.");
} finally {
  await new Promise<void>((resolve, reject) =>
    gateway.close((err) => (err ? reject(err) : resolve()))
  );
  await new Promise<void>((resolve, reject) =>
    mockSeller.close((err) => (err ? reject(err) : resolve()))
  );
}

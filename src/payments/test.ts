import assert from "node:assert/strict";
import { createMockSellerServer } from "../mock-seller/server.js";
import { createGatewayServer } from "../gateway/server.js";
import {
  createTestPaymentHeader,
  decodeHeaderJson,
  TestModeX402Facilitator,
  type SettlePaymentResult,
} from "./x402.js";
import type { ServiceConfig } from "../gateway/types.js";

const mockSeller = createMockSellerServer();
await new Promise<void>((resolve) => mockSeller.listen(0, "127.0.0.1", resolve));
const sellerAddr = mockSeller.address();
if (!sellerAddr || typeof sellerAddr === "string") {
  throw new Error("Failed to bind mock seller");
}

const service: ServiceConfig = {
  id: "quote-demo",
  name: "Crypto Price Quote (Demo)",
  upstreamUrl: `http://127.0.0.1:${sellerAddr.port}/api/quote`,
  priceUsd: 0.02,
  timeoutMs: 400,
  sellerAddress: "0x2222222222222222222222222222222222222222",
  requiredFields: ["symbol", "priceUsd"],
};

const facilitator = new TestModeX402Facilitator();
const gateway = createGatewayServer({
  services: [service],
  facilitator,
  requirePayment: true,
});
await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const gwAddr = gateway.address();
if (!gwAddr || typeof gwAddr === "string") {
  throw new Error("Failed to bind gateway");
}
const gwUrl = `http://127.0.0.1:${gwAddr.port}`;

try {
  // 1. Unpaid call returns HTTP 402 with x402 payment requirement
  const unpaidRes = await fetch(`${gwUrl}/v1/call/quote-demo?symbol=BTC`);
  assert.equal(unpaidRes.status, 402);
  assert.ok(unpaidRes.headers.get("payment-required"));
  const reqBody = (await unpaidRes.json()) as {
    x402Version: number;
    accepts: Array<{ maxAmountRequired: string; payTo: string }>;
  };
  assert.equal(reqBody.x402Version, 1);
  assert.equal(reqBody.accepts[0].maxAmountRequired, "20000"); // $0.02 in USDC 6 decimals
  console.log("PASS 1/6 [402 challenge]: Unpaid request gets valid x402 HTTP 402");

  // 2. Underpaid authorization rejected with 402
  const underpaidHeader = createTestPaymentHeader(service, { amount: "5000" });
  const underpaidRes = await fetch(`${gwUrl}/v1/call/quote-demo?symbol=BTC`, {
    headers: { "payment-signature": underpaidHeader },
  });
  assert.equal(underpaidRes.status, 402);
  assert.equal(underpaidRes.headers.get("x-payproof-reason"), "insufficient_amount");
  assert.equal(facilitator.settledPayments.length, 0);
  console.log("PASS 2/6 [underpaid]: Rejected cleanly, 0 settled");

  // 3. Paid call + valid seller response -> RELEASE + SETTLED (with 5% fee split)
  const validHeader = createTestPaymentHeader(service);
  const okRes = await fetch(`${gwUrl}/v1/call/quote-demo?symbol=BTC&mode=ok`, {
    headers: { "payment-signature": validHeader },
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("x-payproof-decision"), "RELEASE");
  assert.equal(okRes.headers.get("x-payproof-settlement"), "SETTLED");
  const receipt = decodeHeaderJson<SettlePaymentResult>(
    okRes.headers.get("payment-response") ?? ""
  );
  assert.ok(receipt);
  assert.equal(receipt.grossUsd, 0.02);
  assert.equal(receipt.platformFeeUsd, 0.001); // 5% of $0.02
  assert.equal(receipt.sellerNetUsd, 0.019);
  assert.equal(facilitator.settledPayments.length, 1);
  console.log("PASS 3/6 [paid + valid]: RELEASE + SETTLED ($0.02 gross -> $0.019 seller / $0.001 PayProof)");

  // 4. Replay attack with the same payment header -> rejected!
  const replayRes = await fetch(`${gwUrl}/v1/call/quote-demo?symbol=BTC&mode=ok`, {
    headers: { "payment-signature": validHeader },
  });
  assert.equal(replayRes.status, 402);
  assert.equal(replayRes.headers.get("x-payproof-reason"), "replayed_or_missing_nonce");
  assert.equal(facilitator.settledPayments.length, 1);
  console.log("PASS 4/6 [anti-replay]: Reused payment rejected cleanly");

  // 5. Paid call + GARBAGE seller response -> HOLD_REFUND + NOT_SETTLED!
  const garbageHeader = createTestPaymentHeader(service);
  const garbageRes = await fetch(`${gwUrl}/v1/call/quote-demo?symbol=BTC&mode=garbage`, {
    headers: { "payment-signature": garbageHeader },
  });
  assert.equal(garbageRes.status, 200);
  assert.equal(garbageRes.headers.get("x-payproof-decision"), "HOLD_REFUND");
  assert.equal(garbageRes.headers.get("x-payproof-settlement"), "NOT_SETTLED");
  assert.equal(facilitator.settledPayments.length, 1); // STILL 1 — agent kept their money!
  console.log("PASS 5/6 [paid + garbage]: HOLD_REFUND + NOT_SETTLED (agent lost $0!)");

  // 6. Paid call + TIMEOUT -> 504 + HOLD_REFUND + NOT_SETTLED!
  const slowHeader = createTestPaymentHeader(service);
  const slowRes = await fetch(
    `${gwUrl}/v1/call/quote-demo?symbol=BTC&mode=slow&delayMs=1200`,
    { headers: { "payment-signature": slowHeader } }
  );
  assert.equal(slowRes.status, 504);
  assert.equal(slowRes.headers.get("x-payproof-decision"), "HOLD_REFUND");
  assert.equal(slowRes.headers.get("x-payproof-settlement"), "NOT_SETTLED");
  assert.equal(facilitator.settledPayments.length, 1); // STILL 1!
  console.log("PASS 6/6 [paid + timeout]: 504 + HOLD_REFUND + NOT_SETTLED (agent lost $0!)");

  console.log("\nAll 6 x402 payment + conditional-settlement tests passed.");
} finally {
  await new Promise<void>((resolve, reject) =>
    gateway.close((err) => (err ? reject(err) : resolve()))
  );
  await new Promise<void>((resolve, reject) =>
    mockSeller.close((err) => (err ? reject(err) : resolve()))
  );
}

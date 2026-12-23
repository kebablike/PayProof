import assert from "node:assert/strict";
import http from "node:http";
import {
  NETWORK_PRESETS,
  X402FacilitatorClient,
  buildNetworkRequirements,
  executeVerifiedPayment,
  getNetworkPreset,
  splitMicroUsdFee,
  validatePaymentRequirements,
} from "./x402Facilitator.js";
import { verifyUpstreamResponse } from "../verifier/verify.js";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error(err);
  }
}

const SELLER_ADDR = "0x1111111111111111111111111111111111111111";
const PAYER_ADDR = "0x2222222222222222222222222222222222222222";

function makeDryRunHeader(overrides: Record<string, unknown> = {}): string {
  const payload = {
    network: NETWORK_PRESETS["base-sepolia"].caip2,
    asset: NETWORK_PRESETS["base-sepolia"].usdcAddress,
    payTo: SELLER_ADDR,
    payer: PAYER_ADDR,
    amount: "20000",
    signature: "0x" + "ab".repeat(32),
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

interface MockFacilitatorState {
  verifyCalls: number;
  settleCalls: number;
  lastAuthHeader: string | undefined;
  verifyHandler: (body: Record<string, unknown>) => Promise<{ status: number; json?: unknown; delayMs?: number }>;
  settleHandler: (body: Record<string, unknown>) => Promise<{ status: number; json?: unknown; delayMs?: number }>;
}

async function startMockFacilitator(state: MockFacilitatorState): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
    state.lastAuthHeader = req.headers.authorization;

    const handler = req.url === "/verify" ? state.verifyHandler : state.settleHandler;
    if (req.url === "/verify") state.verifyCalls += 1;
    if (req.url === "/settle") state.settleCalls += 1;

    const out = await handler(body);
    if (out.delayMs) {
      await new Promise((r) => setTimeout(r, out.delayMs));
    }
    if (res.writableEnded) return;
    res.writeHead(out.status, { "Content-Type": "application/json" });
    res.end(typeof out.json === "string" ? out.json : JSON.stringify(out.json ?? {}));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind mock facilitator");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

console.log("\n[Step 66] X402FacilitatorClient & 2-Phase Verified Settlement Tests");

await test("Network presets match Base Sepolia & Base Mainnet USDC constants", () => {
  const sepolia = getNetworkPreset("base-sepolia");
  assert.equal(sepolia.caip2, "eip155:84532");
  assert.equal(sepolia.usdcAddress, "0x036CbD53842c5426634e7929541eC2318f3dCF7e");
  assert.equal(sepolia.decimals, 6);
  assert.equal(sepolia.isTestnet, true);

  const mainnet = getNetworkPreset("base-mainnet");
  assert.equal(mainnet.caip2, "eip155:8453");
  assert.equal(mainnet.usdcAddress, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
  assert.equal(mainnet.decimals, 6);
  assert.equal(mainnet.isTestnet, false);

  // Reject mismatched USDC contract on Base Mainnet
  const bad = validatePaymentRequirements({
    scheme: "exact",
    network: "eip155:8453",
    asset: sepolia.usdcAddress, // wrong contract for mainnet!
    maxAmountRequired: "50000",
    payTo: SELLER_ADDR,
    resource: "/v1/call/demo",
  });
  assert.equal(bad.valid, false);
  if (!bad.valid) {
    assert.equal(bad.reason, "usdc_asset_mismatch_for_base-mainnet");
  }
});

await test("Phase 1 invalid payment header rejects BEFORE upstream and NEVER settles", async () => {
  const state: MockFacilitatorState = {
    verifyCalls: 0,
    settleCalls: 0,
    lastAuthHeader: undefined,
    verifyHandler: async () => ({ status: 200, json: { isValid: false, invalidReason: "bad_signature" } }),
    settleHandler: async () => ({ status: 200, json: { success: true, txHash: "0xdead" } }),
  };
  const mock = await startMockFacilitator(state);
  try {
    const client = new X402FacilitatorClient({ baseUrl: mock.url, apiKey: "fac_secret_123" });
    const reqs = buildNetworkRequirements({
      networkId: "base-mainnet",
      maxAmountMicroUsd: 50_000,
      payTo: SELLER_ADDR,
      resource: "/v1/call/price",
    });

    let upstreamCalls = 0;
    const result = await executeVerifiedPayment({
      paymentHeader: "invalid-sig-header",
      requirements: reqs,
      facilitator: client,
      callUpstream: async () => {
        upstreamCalls += 1;
        return { statusCode: 200, contentType: "application/json", bodyText: '{"ok":true}' };
      },
      verifyResponse: (r) => verifyUpstreamResponse(r),
    });

    assert.equal(result.decision, "HOLD_REFUND");
    assert.equal(result.settled, false);
    assert.equal(result.txHash, null);
    assert.equal(result.phase, "verify");
    assert.equal(result.reason, "bad_signature");
    assert.equal(state.verifyCalls, 1);
    assert.equal(upstreamCalls, 0);
    assert.equal(state.settleCalls, 0);
    assert.equal(state.lastAuthHeader, "Bearer fac_secret_123");
  } finally {
    await mock.close();
  }
});

await test("Valid payment + good upstream -> verify 1x, upstream 1x, settle 1x, exact 5% micro-USD split", async () => {
  const txHash = "0x" + "12".repeat(32);
  const state: MockFacilitatorState = {
    verifyCalls: 0,
    settleCalls: 0,
    lastAuthHeader: undefined,
    verifyHandler: async () => ({ status: 200, json: { isValid: true, payer: PAYER_ADDR } }),
    settleHandler: async () => ({ status: 200, json: { success: true, txHash } }),
  };
  const mock = await startMockFacilitator(state);
  try {
    const client = new X402FacilitatorClient({ baseUrl: mock.url });
    const reqs = buildNetworkRequirements({
      networkId: "base-mainnet",
      maxAmountMicroUsd: 20_000, // $0.02
      payTo: SELLER_ADDR,
      resource: "/v1/call/demo-crypto-quote",
    });

    let upstreamCalls = 0;
    const result = await executeVerifiedPayment({
      paymentHeader: "valid-payment-header",
      requirements: reqs,
      facilitator: client,
      callUpstream: async () => {
        upstreamCalls += 1;
        return {
          statusCode: 200,
          contentType: "application/json",
          bodyText: JSON.stringify({ symbol: "BTC", price: 95000 }),
        };
      },
      verifyResponse: (r) => verifyUpstreamResponse(r),
    });

    assert.equal(result.decision, "RELEASE");
    assert.equal(result.settled, true);
    assert.equal(result.txHash, txHash);
    assert.equal(result.grossMicroUsd, 20_000);
    assert.equal(result.feeMicroUsd, 1_000); // exact 5% of 20_000
    assert.equal(result.netSellerMicroUsd, 19_000);
    assert.equal(result.savedBuyerMicroUsd, 0);
    assert.equal(state.verifyCalls, 1);
    assert.equal(upstreamCalls, 1);
    assert.equal(state.settleCalls, 1);
  } finally {
    await mock.close();
  }
});

await test("Valid payment + HTTP 500 upstream -> verify 1x, upstream 1x, settle 0x", async () => {
  const state: MockFacilitatorState = {
    verifyCalls: 0,
    settleCalls: 0,
    lastAuthHeader: undefined,
    verifyHandler: async () => ({ status: 200, json: { isValid: true, payer: PAYER_ADDR } }),
    settleHandler: async () => ({ status: 200, json: { success: true, txHash: "0xshouldnever" } }),
  };
  const mock = await startMockFacilitator(state);
  try {
    const client = new X402FacilitatorClient({ baseUrl: mock.url });
    const reqs = buildNetworkRequirements({
      networkId: "base-sepolia",
      maxAmountMicroUsd: 50_000,
      payTo: SELLER_ADDR,
      resource: "/v1/call/demo-llm-summary",
    });

    let upstreamCalls = 0;
    const result = await executeVerifiedPayment({
      paymentHeader: "valid-payment",
      requirements: reqs,
      facilitator: client,
      callUpstream: async () => {
        upstreamCalls += 1;
        return { statusCode: 500, contentType: "application/json", bodyText: '{"error":"boom"}' };
      },
      verifyResponse: (r) => verifyUpstreamResponse(r),
    });

    assert.equal(result.decision, "HOLD_REFUND");
    assert.equal(result.settled, false);
    assert.equal(result.txHash, null);
    assert.equal(result.savedBuyerMicroUsd, 50_000);
    assert.equal(state.verifyCalls, 1);
    assert.equal(upstreamCalls, 1);
    assert.equal(state.settleCalls, 0);
  } finally {
    await mock.close();
  }
});

await test("Valid payment + empty HTTP 200 upstream -> settle 0x", async () => {
  const state: MockFacilitatorState = {
    verifyCalls: 0,
    settleCalls: 0,
    lastAuthHeader: undefined,
    verifyHandler: async () => ({ status: 200, json: { isValid: true, payer: PAYER_ADDR } }),
    settleHandler: async () => ({ status: 200, json: { success: true, txHash: "0xshouldnever" } }),
  };
  const mock = await startMockFacilitator(state);
  try {
    const client = new X402FacilitatorClient({ baseUrl: mock.url });
    const reqs = buildNetworkRequirements({
      networkId: "base-mainnet",
      maxAmountMicroUsd: 10_000,
      payTo: SELLER_ADDR,
      resource: "/v1/call/demo-weather",
    });

    const result = await executeVerifiedPayment({
      paymentHeader: "valid-payment",
      requirements: reqs,
      facilitator: client,
      callUpstream: async () => ({ statusCode: 200, contentType: "application/json", bodyText: "{}" }),
      verifyResponse: (r) => verifyUpstreamResponse(r),
    });

    assert.equal(result.decision, "HOLD_REFUND");
    assert.equal(result.settled, false);
    assert.equal(result.txHash, null);
    assert.equal(result.savedBuyerMicroUsd, 10_000);
    assert.equal(state.settleCalls, 0);
  } finally {
    await mock.close();
  }
});

await test("Valid payment + masked error HTTP 200 upstream -> settle 0x", async () => {
  const state: MockFacilitatorState = {
    verifyCalls: 0,
    settleCalls: 0,
    lastAuthHeader: undefined,
    verifyHandler: async () => ({ status: 200, json: { isValid: true, payer: PAYER_ADDR } }),
    settleHandler: async () => ({ status: 200, json: { success: true, txHash: "0xshouldnever" } }),
  };
  const mock = await startMockFacilitator(state);
  try {
    const client = new X402FacilitatorClient({ baseUrl: mock.url });
    const reqs = buildNetworkRequirements({
      networkId: "base-mainnet",
      maxAmountMicroUsd: 30_000,
      payTo: SELLER_ADDR,
      resource: "/v1/call/demo",
    });

    const result = await executeVerifiedPayment({
      paymentHeader: "valid-payment",
      requirements: reqs,
      facilitator: client,
      callUpstream: async () => ({
        statusCode: 200,
        contentType: "application/json",
        bodyText: JSON.stringify({ ok: false, error: "quota_exceeded" }),
      }),
      verifyResponse: (r) => verifyUpstreamResponse(r),
    });

    assert.equal(result.decision, "HOLD_REFUND");
    assert.equal(result.settled, false);
    assert.equal(state.settleCalls, 0);
  } finally {
    await mock.close();
  }
});

await test("Valid payment + upstream timeout -> settle 0x, savedBuyerMicroUsd === grossMicroUsd", async () => {
  const state: MockFacilitatorState = {
    verifyCalls: 0,
    settleCalls: 0,
    lastAuthHeader: undefined,
    verifyHandler: async () => ({ status: 200, json: { isValid: true, payer: PAYER_ADDR } }),
    settleHandler: async () => ({ status: 200, json: { success: true, txHash: "0xshouldnever" } }),
  };
  const mock = await startMockFacilitator(state);
  try {
    const client = new X402FacilitatorClient({ baseUrl: mock.url });
    const reqs = buildNetworkRequirements({
      networkId: "base-sepolia",
      maxAmountMicroUsd: 40_000,
      payTo: SELLER_ADDR,
      resource: "/v1/call/slow",
    });

    let upstreamCalls = 0;
    const result = await executeVerifiedPayment({
      paymentHeader: "valid-payment",
      requirements: reqs,
      facilitator: client,
      upstreamTimeoutMs: 50,
      callUpstream: async () => {
        upstreamCalls += 1;
        await new Promise((r) => setTimeout(r, 250));
        return { statusCode: 200, contentType: "application/json", bodyText: '{"ok":true}' };
      },
      verifyResponse: (r) => verifyUpstreamResponse(r),
    });

    assert.equal(result.decision, "HOLD_REFUND");
    assert.equal(result.settled, false);
    assert.equal(result.phase, "upstream");
    assert.equal(result.reason, "upstream_timeout");
    assert.equal(result.savedBuyerMicroUsd, 40_000);
    assert.equal(upstreamCalls, 1);
    assert.equal(state.settleCalls, 0);
  } finally {
    await mock.close();
  }
});

await test("Facilitator HTTP 503 and timeout are handled cleanly without throwing", async () => {
  const state: MockFacilitatorState = {
    verifyCalls: 0,
    settleCalls: 0,
    lastAuthHeader: undefined,
    verifyHandler: async () => ({ status: 503, json: { error: "unavailable" } }),
    settleHandler: async () => ({ status: 200, json: { success: true, txHash: "0x1" }, delayMs: 250 }),
  };
  const mock = await startMockFacilitator(state);
  try {
    const client = new X402FacilitatorClient({ baseUrl: mock.url, timeoutMs: 80 });
    const reqs = buildNetworkRequirements({
      networkId: "base-mainnet",
      maxAmountMicroUsd: 100_000,
      payTo: SELLER_ADDR,
      resource: "/v1/call/demo",
    });

    const verifyRes = await client.verify("hdr", reqs);
    assert.equal(verifyRes.isValid, false);
    assert.equal(verifyRes.invalidReason, "facilitator_http_5xx:503");

    const settleRes = await client.settle("hdr", reqs);
    assert.equal(settleRes.success, false);
    assert.equal(settleRes.txHash, null);
    assert.equal(settleRes.errorReason, "facilitator_timeout");
  } finally {
    await mock.close();
  }
});

await test("Dry-run mode works offline for Base Sepolia and Base Mainnet", async () => {
  const client = new X402FacilitatorClient({ baseUrl: "", dryRun: true });
  const mainnetReqs = buildNetworkRequirements({
    networkId: "base-mainnet",
    maxAmountMicroUsd: 20_000,
    payTo: SELLER_ADDR,
    resource: "/v1/call/demo",
  });
  const goodHeader = makeDryRunHeader({
    network: NETWORK_PRESETS["base-mainnet"].caip2,
    asset: NETWORK_PRESETS["base-mainnet"].usdcAddress,
    amount: "20000",
  });

  const res = await executeVerifiedPayment({
    paymentHeader: goodHeader,
    requirements: mainnetReqs,
    facilitator: client,
    callUpstream: async () => ({
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ ok: true, price: 123 }),
    }),
    verifyResponse: (r) => verifyUpstreamResponse(r),
  });

  assert.equal(res.decision, "RELEASE");
  assert.equal(res.settled, true);
  assert.ok(res.txHash.startsWith("0x") && res.txHash.length === 66);
  assert.equal(res.feeMicroUsd, 1_000);
  assert.equal(res.netSellerMicroUsd, 19_000);

  // Insufficient amount rejected in dryRun
  const lowHeader = makeDryRunHeader({
    network: NETWORK_PRESETS["base-mainnet"].caip2,
    asset: NETWORK_PRESETS["base-mainnet"].usdcAddress,
    amount: "19999",
  });
  const lowCheck = await client.verify(lowHeader, mainnetReqs);
  assert.equal(lowCheck.isValid, false);
  assert.equal(lowCheck.invalidReason, "insufficient_payment_amount");
});

await test("splitMicroUsdFee computes exact integer splits with zero float drift", () => {
  assert.deepEqual(splitMicroUsdFee(1_000_000, 500), {
    grossMicroUsd: 1_000_000,
    feeMicroUsd: 50_000,
    netSellerMicroUsd: 950_000,
  });
  assert.deepEqual(splitMicroUsdFee(333_333, 500), {
    grossMicroUsd: 333_333,
    feeMicroUsd: 16_667,
    netSellerMicroUsd: 316_666,
  });
});

console.log(`\nFacilitator tests complete: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

// PayProof SDK tests (Step 29): unit tests with mocked fetchImpl + live-local integration
// against the real gateway + mock seller on 127.0.0.1 (test-mode x402, no network).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMockSellerServer } from "../mock-seller/server.js";
import { createGatewayServer } from "../gateway/server.js";
import { createTestPaymentHeader } from "../payments/x402.js";
import type { ServiceConfig } from "../gateway/types.js";
import {
  payproofFetch,
  probeEndpoint,
  PayProofError,
  type FetchLike,
} from "./index.js";

let passed = 0;
let failed = 0;
let total = 0;
const results: Array<() => void> = [];
async function test(label: string, fn: () => Promise<void>): Promise<void> {
  total++;
  try {
    await fn();
    passed++;
    results.push(() => console.log(`PASS ${passed + failed}/${total} [${label}]`));
  } catch (err) {
    failed++;
    results.push(() =>
      console.log(`FAIL ${passed + failed}/${total} [${label}]: ${err instanceof Error ? err.message : String(err)}`)
    );
  }
}

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
const RECEIPT = { settled: true, txHash: "0xtest_abc", grossUsd: 0.02, platformFeeUsd: 0.001, sellerNetUsd: 0.019 };
const REQUIREMENT = {
  x402Version: 1,
  accepts: [{
    scheme: "exact", network: "eip155:84532", maxAmountRequired: "20000",
    resource: "/v1/call/demo-crypto-quote", payTo: "0x1111111111111111111111111111111111111111",
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", maxTimeoutSeconds: 31,
  }],
};

interface Captured { url: string; init: Parameters<FetchLike>[1] }
function mockFetch(make: (url: string, init: Parameters<FetchLike>[1]) => Response, captured: Captured[] = []): FetchLike {
  return async (url, init) => {
    captured.push({ url, init });
    return make(url, init);
  };
}

// Waits until aborted (simulates a hung gateway/sandbox).
const hangingFetch: FetchLike = (_url, init) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      const e = new Error("This operation was aborted");
      e.name = "AbortError";
      reject(e);
    });
  });

const SB = "https://payproof-sandbox.vercel.app";

// ---------------- Unit tests (mocked fetch) ----------------
await test("unit: valid 200 -> RELEASE, receipt parsed", async () => {
  const cap: Captured[] = [];
  const r = await payproofFetch<{ symbol: string; priceUsd: number }>(
    "/v1/call/demo-crypto-quote?symbol=BTC&mode=ok",
    {
      gatewayUrl: SB + "/",
      paymentHeader: "test",
      fetchImpl: mockFetch(() => new Response(JSON.stringify({ symbol: "BTC", priceUsd: 44800 }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-payproof-decision": "RELEASE",
          "x-payproof-reason": "ok",
          "x-payproof-settlement": "SETTLED",
          "payment-response": b64(RECEIPT),
        },
      }), cap),
    }
  );
  assert.equal(cap[0].url, SB + "/v1/call/demo-crypto-quote?symbol=BTC&mode=ok");
  assert.equal(cap[0].init?.headers?.["x-payment"], "test");
  assert.equal(r.ok, true);
  assert.equal(r.status, 200);
  assert.equal(r.decision, "RELEASE");
  assert.equal(r.reason, "ok");
  assert.equal(r.settled, true);
  assert.equal(r.settlement, "SETTLED");
  assert.equal(r.chargedUsd, 0.02);
  assert.deepEqual(r.receipt, RECEIPT);
  assert.equal(r.data?.symbol, "BTC");
  assert.equal(r.rawResponse.status, 200);
});

await test("unit: empty/garbage 200 -> HOLD_REFUND, $0, ok:false", async () => {
  const r = await payproofFetch(SB + "/v1/call/demo-crypto-quote?mode=garbage", {
    paymentHeader: "test",
    fetchImpl: mockFetch(() => new Response('{"data":null}', {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-payproof-decision": "HOLD_REFUND",
        "x-payproof-reason": "missing_required_field:symbol",
        "x-payproof-settlement": "NOT_SETTLED",
      },
    })),
  });
  assert.equal(r.ok, false);
  assert.equal(r.status, 200);
  assert.equal(r.decision, "HOLD_REFUND");
  assert.equal(r.reason, "missing_required_field:symbol");
  assert.equal(r.settled, false);
  assert.equal(r.chargedUsd, 0);
  assert.equal(r.receipt, null);
});

await test("unit: HTTP 500 -> HOLD_REFUND; throwOnHold throws PayProofError", async () => {
  const make = () => new Response('{"error":"Upstream data provider failed"}', {
    status: 500,
    headers: {
      "content-type": "application/json",
      "x-payproof-decision": "HOLD_REFUND",
      "x-payproof-reason": "upstream_http_500",
      "x-payproof-settlement": "NOT_SETTLED",
    },
  });
  const r = await payproofFetch(SB + "/x", { paymentHeader: "test", fetchImpl: mockFetch(make) });
  assert.equal(r.ok, false);
  assert.equal(r.status, 500);
  assert.equal(r.decision, "HOLD_REFUND");
  assert.equal(r.chargedUsd, 0);
  await assert.rejects(
    payproofFetch(SB + "/x", { paymentHeader: "test", throwOnHold: true, fetchImpl: mockFetch(make) }),
    (err: unknown) => {
      assert.ok(err instanceof PayProofError);
      assert.equal(err.code, "hold_refund");
      assert.equal(err.decision, "HOLD_REFUND");
      assert.equal(err.reason, "upstream_http_500");
      assert.equal(err.status, 500);
      assert.equal(err.result?.chargedUsd, 0);
      return true;
    }
  );
});

await test("unit: 504 upstream timeout -> HOLD_REFUND upstream_timeout", async () => {
  const r = await payproofFetch(SB + "/x", {
    paymentHeader: "test",
    fetchImpl: mockFetch(() => new Response('{"error":"Upstream service timed out"}', {
      status: 504,
      headers: {
        "content-type": "application/json",
        "x-payproof-decision": "HOLD_REFUND",
        "x-payproof-reason": "upstream_timeout",
        "x-payproof-settlement": "NOT_SETTLED",
      },
    })),
  });
  assert.equal(r.ok, false);
  assert.equal(r.status, 504);
  assert.equal(r.reason, "upstream_timeout");
  assert.equal(r.chargedUsd, 0);
});

await test("unit: unpaid 402 -> payment_required with parsed x402 requirement", async () => {
  const cap: Captured[] = [];
  const make = () => new Response(JSON.stringify(REQUIREMENT), {
    status: 402,
    headers: {
      "content-type": "application/json",
      "payment-required": b64(REQUIREMENT),
      "x-payproof-settlement": "PAYMENT_REQUIRED",
    },
  });
  const r = await payproofFetch(SB + "/v1/call/demo-crypto-quote", { fetchImpl: mockFetch(make, cap) });
  assert.equal(cap[0].init?.headers?.["x-payment"], undefined);
  assert.equal(r.ok, false);
  assert.equal(r.status, 402);
  assert.equal(r.decision, "PAYMENT_REQUIRED");
  assert.equal(r.reason, "payment_required");
  assert.equal(r.chargedUsd, 0);
  assert.equal(r.paymentRequired?.accepts[0].maxAmountRequired, "20000");
  await assert.rejects(
    payproofFetch(SB + "/v1/call/demo-crypto-quote", { throwOnHold: true, fetchImpl: mockFetch(make) }),
    (err: unknown) => err instanceof PayProofError && err.code === "payment_required" && err.status === 402
  );
});

await test("unit: client timeoutMs aborts -> PayProofError client_timeout", async () => {
  const started = Date.now();
  await assert.rejects(
    payproofFetch(SB + "/x", { timeoutMs: 50, fetchImpl: hangingFetch }),
    (err: unknown) => err instanceof PayProofError && err.code === "client_timeout"
  );
  assert.ok(Date.now() - started < 2000, "aborted promptly");
});

await test("unit: network failure -> PayProofError network_error", async () => {
  await assert.rejects(
    payproofFetch(SB + "/x", { fetchImpl: async () => { throw new TypeError("fetch failed"); } }),
    (err: unknown) => err instanceof PayProofError && err.code === "network_error"
  );
});

await test("unit: probeEndpoint success -> typed RELEASE result", async () => {
  const cap: Captured[] = [];
  const p = await probeEndpoint(SB + "/", {
    url: "https://jsonplaceholder.typicode.com/todos/1",
    requiredFields: ["id", "title"],
    fetchImpl: mockFetch(() => new Response(JSON.stringify({
      url: "https://jsonplaceholder.typicode.com/todos/1",
      finalUrl: "https://jsonplaceholder.typicode.com/todos/1",
      status: 200, latencyMs: 37, decision: "RELEASE", settlement: "SETTLE", chargedUsd: 0,
      reason: "ok", contentType: "application/json; charset=utf-8", bytes: 83,
      requiredFields: ["id", "title"], bodySnippet: '{\n  "id": 1\n}',
    }), { status: 200, headers: { "content-type": "application/json" } }), cap),
  });
  assert.equal(cap[0].url, SB + "/v1/sandbox/probe");
  assert.equal(cap[0].init?.method, "POST");
  assert.deepEqual(JSON.parse(cap[0].init?.body ?? "{}"), {
    url: "https://jsonplaceholder.typicode.com/todos/1", requiredFields: ["id", "title"],
  });
  assert.equal(p.ok, true);
  assert.equal(p.decision, "RELEASE");
  assert.equal(p.reason, "ok");
  assert.equal(p.httpStatus, 200);
  assert.equal(p.latencyMs, 37);
  assert.ok(p.body.includes('"id": 1'));
});

await test("unit: probeEndpoint HOLD_REFUND result + ssrf_blocked error", async () => {
  const p = await probeEndpoint(SB, {
    url: "https://jsonplaceholder.typicode.com/todos/1",
    requiredFields: "id,nope",
    fetchImpl: mockFetch(() => new Response(JSON.stringify({
      status: 200, latencyMs: 40, decision: "HOLD_REFUND", settlement: "HOLD_REFUND",
      chargedUsd: 0, reason: "missing_required_field:nope", requiredFields: ["id", "nope"], bodySnippet: "{}",
    }), { status: 200 })),
  });
  assert.equal(p.ok, false);
  assert.equal(p.decision, "HOLD_REFUND");
  assert.equal(p.reason, "missing_required_field:nope");

  await assert.rejects(
    probeEndpoint(SB, {
      url: "http://127.0.0.1",
      fetchImpl: mockFetch(() => new Response(JSON.stringify({
        error: "ssrf_blocked", message: "Only public https:// URLs are allowed",
      }), { status: 400 })),
    }),
    (err: unknown) => err instanceof PayProofError && err.code === "probe_failed" &&
      err.reason === "ssrf_blocked" && err.status === 400
  );
});

await test("unit: probeEndpoint timeoutMs aborts -> client_timeout", async () => {
  await assert.rejects(
    probeEndpoint(SB, { url: "https://example.com", timeoutMs: 50, fetchImpl: hangingFetch }),
    (err: unknown) => err instanceof PayProofError && err.code === "client_timeout"
  );
});

// ---------------- Live-local integration (real gateway) ----------------
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-sdk-"));
const seller = createMockSellerServer();
await new Promise<void>((r) => seller.listen(0, "127.0.0.1", r));
const sAddr = seller.address();
const gateway = createGatewayServer({
  storagePath: path.join(tmpDir, "services.json"),
  ledgerPath: path.join(tmpDir, "ledger.json"),
  requirePayment: true,
});
await new Promise<void>((r) => gateway.listen(0, "127.0.0.1", r));
const gAddr = gateway.address();
if (!sAddr || typeof sAddr === "string" || !gAddr || typeof gAddr === "string") throw new Error("bind failed");
const gw = `http://127.0.0.1:${gAddr.port}`;

const service: ServiceConfig = {
  id: "sdk-quote", name: "SDK Quote API",
  upstreamUrl: `http://127.0.0.1:${sAddr.port}/api/quote`,
  priceUsd: 0.02, timeoutMs: 400,
  sellerAddress: "0x4444444444444444444444444444444444444444",
  requiredFields: ["symbol", "priceUsd"],
};

try {
  const reg = await fetch(`${gw}/v1/services`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(service),
  });
  assert.equal(reg.status, 201);
  const route = (mode: string) => `/v1/call/sdk-quote?symbol=BTC&mode=${mode}`;
  const pay = () => createTestPaymentHeader(service);

  await test("local: unpaid call -> 402 payment_required", async () => {
    const r = await payproofFetch(route("ok"), { gatewayUrl: gw });
    assert.equal(r.status, 402);
    assert.equal(r.decision, "PAYMENT_REQUIRED");
    assert.equal(r.reason, "payment_required");
    assert.equal(r.paymentRequired?.accepts[0].maxAmountRequired, "20000");
    assert.equal(r.chargedUsd, 0);
  });

  await test("local: paid valid JSON -> RELEASE + SETTLED receipt $0.02", async () => {
    const r = await payproofFetch<{ symbol: string; priceUsd: number }>(route("ok"), { gatewayUrl: gw, paymentHeader: pay() });
    assert.equal(r.ok, true);
    assert.equal(r.decision, "RELEASE");
    assert.equal(r.settlement, "SETTLED");
    assert.equal(r.receipt?.settled, true);
    assert.equal(r.receipt?.grossUsd, 0.02);
    assert.equal(r.receipt?.sellerNetUsd, 0.019);
    assert.equal(r.chargedUsd, 0.02);
    assert.equal(r.data?.symbol, "BTC");
  });

  await test("local: paid garbage 200 -> HOLD_REFUND, $0", async () => {
    const r = await payproofFetch(route("garbage"), { gatewayUrl: gw, paymentHeader: pay() });
    assert.equal(r.ok, false);
    assert.equal(r.status, 200);
    assert.equal(r.decision, "HOLD_REFUND");
    assert.equal(r.settlement, "NOT_SETTLED");
    assert.equal(r.chargedUsd, 0);
  });

  await test("local: paid HTTP 500 -> HOLD_REFUND, throwOnHold throws", async () => {
    const r = await payproofFetch(route("error"), { gatewayUrl: gw, paymentHeader: pay() });
    assert.equal(r.status, 500);
    assert.equal(r.decision, "HOLD_REFUND");
    assert.equal(r.reason, "upstream_http_500");
    await assert.rejects(
      payproofFetch(route("error"), { gatewayUrl: gw, paymentHeader: pay(), throwOnHold: true }),
      (err: unknown) => err instanceof PayProofError && err.code === "hold_refund" && err.reason === "upstream_http_500"
    );
  });

  await test("local: paid slow upstream -> 504 HOLD_REFUND upstream_timeout", async () => {
    const r = await payproofFetch(route("slow") + "&delayMs=1200", { gatewayUrl: gw, paymentHeader: pay() });
    assert.equal(r.status, 504);
    assert.equal(r.decision, "HOLD_REFUND");
    assert.equal(r.reason, "upstream_timeout");
    assert.equal(r.chargedUsd, 0);
  });

  await test("local: ledger shows only the 1 good call settled", async () => {
    const m = (await (await fetch(`${gw}/v1/metrics`)).json()) as { settledCount: number; grossSettledUsd: number };
    assert.equal(m.settledCount, 1);
    assert.equal(m.grossSettledUsd, 0.02);
  });
} finally {
  await new Promise<void>((r) => gateway.close(() => r()));
  await new Promise<void>((r) => seller.close(() => r()));
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

for (const print of results) print();
console.log(failed ? `${failed}/${total} SDK tests FAILED` : `All ${passed} SDK unit + live-local integration tests passed.`);
process.exit(failed ? 1 : 0);

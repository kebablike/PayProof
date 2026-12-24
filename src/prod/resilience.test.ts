import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { verifyReceipt } from "../core/receipts.js";
import type {
  FacilitatorPaymentRequirements,
  FacilitatorSettleResponse,
  FacilitatorVerifyResponse,
  X402Facilitator,
} from "../facilitator/x402Facilitator.js";
import { CircuitBreakerRegistry, KeyRateLimiter } from "./resilience.js";
import { createProductionGateway } from "./server.js";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log("  PASS:", name);
  } catch (err) {
    failed += 1;
    console.error("  FAIL:", name, err);
  }
}

class SpyFacilitator implements X402Facilitator {
  verifyCalls = 0;
  settleCalls = 0;

  async verify(
    _paymentHeader: string,
    _requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorVerifyResponse> {
    this.verifyCalls += 1;
    return { isValid: true, payer: "0x1111111111111111111111111111111111111111" };
  }

  async settle(
    _paymentHeader: string,
    requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorSettleResponse> {
    const seq = ++this.settleCalls;
    return {
      success: true,
      txHash: "0x" + seq.toString(16).padStart(64, "0"),
      network: requirements.network,
    };
  }
}

async function run(): Promise<void> {
  console.log("\n[Step 86] Rate Limiter & Circuit Breaker Test Suite");

  // --- Unit Tests: KeyRateLimiter ---
  await test("KeyRateLimiter enforces sliding window and resets cleanly after window", () => {
    let nowMs = 1_700_000_000_000;
    const rl = new KeyRateLimiter({ windowMs: 10_000, defaultLimitPerMin: 3, now: () => nowMs });

    const r1 = rl.check("key_a", 3);
    assert.equal(r1.allowed, true);
    assert.equal(r1.limit, 3);
    assert.equal(r1.remaining, 2);

    nowMs += 2_000;
    const r2 = rl.check("key_a", 3);
    assert.equal(r2.allowed, true);
    assert.equal(r2.remaining, 1);

    nowMs += 2_000;
    const r3 = rl.check("key_a", 3);
    assert.equal(r3.allowed, true);
    assert.equal(r3.remaining, 0);

    nowMs += 1_000; // t = +5s -> still 3 in window
    const r4 = rl.check("key_a", 3);
    assert.equal(r4.allowed, false);
    assert.equal(r4.remaining, 0);
    assert.equal(r4.retryAfterSec, 5);

    // Advance past the oldest timestamp (t = +10.001s)
    nowMs += 5_001;
    const r5 = rl.check("key_a", 3);
    assert.equal(r5.allowed, true);
    assert.equal(r5.remaining, 0); // 2 older + 1 new = 3

    // Advance past all earlier timestamps
    nowMs += 20_000;
    const r6 = rl.check("key_a", 3);
    assert.equal(r6.allowed, true);
    assert.equal(r6.remaining, 2);
  });

  await test("KeyRateLimiter evicts stale and LRU buckets under maxBuckets cap", () => {
    let nowMs = 1_700_000_000_000;
    const rl = new KeyRateLimiter({ windowMs: 5_000, defaultLimitPerMin: 10, maxBuckets: 3, now: () => nowMs });

    rl.check("k1");
    nowMs += 100;
    rl.check("k2");
    nowMs += 100;
    rl.check("k3");
    assert.equal(rl.bucketCount, 3);

    nowMs += 100;
    rl.check("k4"); // triggers eviction of oldest ("k1")
    assert.equal(rl.bucketCount, 3);

    // After window expires, stale buckets are evicted first
    nowMs += 10_000;
    rl.check("k5");
    assert.ok(rl.bucketCount <= 3);
  });

  // --- Unit Tests: CircuitBreakerRegistry ---
  await test("CircuitBreakerRegistry transitions CLOSED -> OPEN -> HALF_OPEN -> OPEN -> HALF_OPEN -> CLOSED", () => {
    let nowMs = 1_700_000_000_000;
    const cb = new CircuitBreakerRegistry({ failureThreshold: 3, cooldownMs: 10_000, now: () => nowMs });

    assert.equal(cb.beforeRequest("r1").allowed, true);
    cb.recordFailure("r1", "upstream_http_500");
    cb.recordFailure("r1", "upstream_http_502");
    assert.equal(cb.getState("r1").state, "CLOSED");

    cb.recordFailure("r1", "upstream_http_503");
    assert.equal(cb.getState("r1").state, "OPEN");

    // During cooldown -> short-circuit
    const blocked = cb.beforeRequest("r1");
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.state, "OPEN");
    assert.equal(blocked.retryAfterSec, 10);
    assert.equal(cb.getState("r1").totalShortCircuits, 1);

    // After cooldown -> HALF_OPEN probe allowed
    nowMs += 10_000;
    const probe1 = cb.beforeRequest("r1");
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.state, "HALF_OPEN");

    // Concurrent second probe in HALF_OPEN blocked
    const concurrent = cb.beforeRequest("r1");
    assert.equal(concurrent.allowed, false);

    // Probe fails -> back to OPEN
    cb.recordFailure("r1", "upstream_timeout");
    assert.equal(cb.getState("r1").state, "OPEN");

    // Cooldown again -> HALF_OPEN -> probe succeeds -> CLOSED
    nowMs += 10_000;
    const probe2 = cb.beforeRequest("r1");
    assert.equal(probe2.allowed, true);
    assert.equal(probe2.state, "HALF_OPEN");
    cb.recordSuccess("r1");
    const finalSnap = cb.getState("r1");
    assert.equal(finalSnap.state, "CLOSED");
    assert.equal(finalSnap.consecutiveFailures, 0);
  });

  // --- HTTP Integration Test: Per-key Rate Limiting ---
  await test("HTTP gateway enforces per-key rateLimitPerMin with X-RateLimit-* headers and 429 Retry-After", async () => {
    let nowMs = 1_700_000_000_000;
    let upstreamHits = 0;

    const upstreamServer = http.createServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ symbol: "BTC", price: 95000 }));
    });
    await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", () => r()));
    const upstreamUrl = "http://127.0.0.1:" + (upstreamServer.address() as AddressInfo).port;

    const facilitator = new SpyFacilitator();
    const gateway = createProductionGateway({
      dbPath: ":memory:",
      facilitator,
      dryRun: false,
      rateLimit: { enabled: true, windowMs: 10_000, now: () => nowMs },
      routes: [
        {
          routeId: "rl-feed",
          upstreamUrl: upstreamUrl + "/quote",
          payTo: "0x2222222222222222222222222222222222222222",
          priceMicroUsd: 10_000,
          policy: { preset: "price-feed" },
        },
      ],
    });

    try {
      const info = await gateway.listen(0);
      const { rawKey } = gateway.ledger.createApiKey({
        label: "tight-limit-agent",
        environment: "live",
        rateLimitPerMin: 2,
      });

      const headers = {
        "X-PayProof-API-Key": rawKey,
        "X-Payment": "proof_rl_ok",
      };

      const res1 = await fetch(info.url + "/v1/proxy/rl-feed", { headers });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("x-ratelimit-limit"), "2");
      assert.equal(res1.headers.get("x-ratelimit-remaining"), "1");
      assert.ok(Number(res1.headers.get("x-ratelimit-reset")) > 0);

      const res2 = await fetch(info.url + "/v1/proxy/rl-feed", { headers });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("x-ratelimit-remaining"), "0");

      const hitsBefore429 = upstreamHits;
      const verifyBefore429 = facilitator.verifyCalls;
      const settleBefore429 = facilitator.settleCalls;

      // 3rd call hits 429 — MUST NOT touch upstream or facilitator!
      const res3 = await fetch(info.url + "/v1/proxy/rl-feed", { headers });
      assert.equal(res3.status, 429);
      assert.equal(res3.headers.get("x-ratelimit-limit"), "2");
      assert.equal(res3.headers.get("x-ratelimit-remaining"), "0");
      assert.ok(Number(res3.headers.get("retry-after")) >= 1);
      const body3 = (await res3.json()) as { error: string; retryAfterSec: number };
      assert.equal(body3.error, "rate_limit_exceeded");
      assert.equal(upstreamHits, hitsBefore429);
      assert.equal(facilitator.verifyCalls, verifyBefore429);
      assert.equal(facilitator.settleCalls, settleBefore429);

      // Advance clock past window -> next call succeeds again
      nowMs += 11_000;
      const res4 = await fetch(info.url + "/v1/proxy/rl-feed", { headers });
      assert.equal(res4.status, 200);
      assert.equal(res4.headers.get("x-ratelimit-remaining"), "1");
    } finally {
      await gateway.close();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    }
  });

  // --- HTTP Integration Test: Circuit Breaker + GET /admin/circuits ---
  await test("HTTP gateway circuit breaker opens on 5xx, fast-fails 503 HOLD_REFUND with signed Ed25519 receipt, recovers via HALF_OPEN, and reports via /admin/circuits", async () => {
    let nowMs = 1_700_000_000_000;
    let upstreamMode: "500" | "200" = "500";
    let upstreamHits = 0;

    const upstreamServer = http.createServer((_req, res) => {
      upstreamHits += 1;
      if (upstreamMode === "500") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "db_down" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ symbol: "ETH", price: 3200 }));
    });
    await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", () => r()));
    const upstreamUrl = "http://127.0.0.1:" + (upstreamServer.address() as AddressInfo).port;

    const facilitator = new SpyFacilitator();
    const adminToken = "cb-admin-secret-86";
    const gateway = createProductionGateway({
      dbPath: ":memory:",
      facilitator,
      dryRun: false,
      adminToken,
      circuitBreaker: { enabled: true, failureThreshold: 3, cooldownMs: 15_000, now: () => nowMs },
      routes: [
        {
          routeId: "cb-route",
          upstreamUrl: upstreamUrl + "/feed",
          payTo: "0x3333333333333333333333333333333333333333",
          priceMicroUsd: 25_000,
          policy: { preset: "price-feed" },
        },
      ],
    });

    try {
      const info = await gateway.listen(0);
      const { rawKey } = gateway.ledger.createApiKey({
        label: "cb-agent",
        environment: "live",
      });
      const reqHeaders = {
        "X-PayProof-API-Key": rawKey,
        "X-Payment": "proof_cb_ok",
      };

      // Unauthorized GET /admin/circuits -> 401
      const unauthCb = await fetch(info.url + "/admin/circuits");
      assert.equal(unauthCb.status, 401);

      // Initial state -> CLOSED
      const initRes = await fetch(info.url + "/admin/circuits", {
        headers: { "X-PayProof-Admin-Token": adminToken },
      });
      assert.equal(initRes.status, 200);
      const initJson = (await initRes.json()) as { enabled: boolean; circuits: Array<{ routeId: string; state: string }> };
      assert.equal(initJson.enabled, true);
      assert.equal(initJson.circuits[0].routeId, "cb-route");
      assert.equal(initJson.circuits[0].state, "CLOSED");

      // 3 consecutive upstream 500s -> trips circuit to OPEN
      for (let i = 0; i < 3; i++) {
        const r = await fetch(info.url + "/v1/proxy/cb-route", { headers: reqHeaders });
        assert.equal(r.status, 502);
        assert.equal(r.headers.get("x-payproof-decision"), "HOLD_REFUND");
      }
      assert.equal(upstreamHits, 3);
      assert.equal(facilitator.settleCalls, 0);

      // 4th call while OPEN -> fast-fail 503 HOLD_REFUND, 0 upstream calls, 0 facilitator calls, signed Ed25519 receipt!
      const verifyBeforeOpen = facilitator.verifyCalls;
      const openRes = await fetch(info.url + "/v1/proxy/cb-route", { headers: reqHeaders });
      assert.equal(openRes.status, 503);
      assert.equal(openRes.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(openRes.headers.get("x-payproof-reason"), "upstream_circuit_open");
      assert.equal(openRes.headers.get("x-payproof-circuit-state"), "OPEN");
      assert.ok(Number(openRes.headers.get("retry-after")) >= 1);
      assert.equal(upstreamHits, 3, "OPEN circuit must NOT call upstream");
      assert.equal(facilitator.verifyCalls, verifyBeforeOpen, "OPEN circuit must NOT call facilitator.verify");
      assert.equal(facilitator.settleCalls, 0, "OPEN circuit must NOT settle");

      // Verify signed Ed25519 receipt offline!
      const receiptToken = openRes.headers.get("x-payproof-receipt") ?? "";
      assert.ok(receiptToken.length > 20, "OPEN circuit must still issue signed Ed25519 receipt");
      const jwksRes = await fetch(info.url + "/.well-known/payproof-jwks.json");
      const jwks = (await jwksRes.json()) as { keys: Array<{ keyId: string; publicKeyPem: string }> };
      const sigCheck = verifyReceipt(receiptToken, jwks.keys[0].publicKeyPem);
      assert.equal(sigCheck.valid, true);
      assert.equal(sigCheck.payload?.decision, "HOLD_REFUND");
      assert.equal(sigCheck.payload?.reason, "upstream_circuit_open");
      assert.equal(sigCheck.payload?.amountUsd, "0.00");

      // Check GET /admin/circuits reports OPEN + 1 short-circuit
      const openAdminRes = await fetch(info.url + "/admin/circuits", {
        headers: { "X-PayProof-Admin-Token": adminToken },
      });
      const openAdminJson = (await openAdminRes.json()) as {
        circuits: Array<{ state: string; totalShortCircuits: number; lastFailureReason: string }>;
      };
      assert.equal(openAdminJson.circuits[0].state, "OPEN");
      assert.equal(openAdminJson.circuits[0].totalShortCircuits, 1);
      assert.equal(openAdminJson.circuits[0].lastFailureReason, "upstream_http_500");

      // Upstream recovers + cooldown elapses -> HALF_OPEN probe succeeds -> CLOSED + RELEASE
      upstreamMode = "200";
      nowMs += 15_001;
      const recoverRes = await fetch(info.url + "/v1/proxy/cb-route", { headers: reqHeaders });
      assert.equal(recoverRes.status, 200);
      assert.equal(recoverRes.headers.get("x-payproof-decision"), "RELEASE");
      assert.equal(upstreamHits, 4);
      assert.equal(facilitator.settleCalls, 1);

      const closedAdminRes = await fetch(info.url + "/admin/circuits", {
        headers: { "X-PayProof-Admin-Token": adminToken },
      });
      const closedAdminJson = (await closedAdminRes.json()) as {
        circuits: Array<{ state: string; consecutiveFailures: number; totalSuccesses: number }>;
      };
      assert.equal(closedAdminJson.circuits[0].state, "CLOSED");
      assert.equal(closedAdminJson.circuits[0].consecutiveFailures, 0);
      assert.equal(closedAdminJson.circuits[0].totalSuccesses, 1);
    } finally {
      await gateway.close();
      await new Promise<void>((r) => upstreamServer.close(() => r()));
    }
  });


  await test("HTTP gateway circuit breaker trips on consecutive upstream timeouts and records upstream_timeout", async () => {
    let nowMs = 1_700_000_000_000;
    const slowServer = http.createServer((_req, res) => {
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
        }
      }, 300);
      timer.unref();
    });
    await new Promise<void>((r) => slowServer.listen(0, "127.0.0.1", () => r()));
    const slowUrl = "http://127.0.0.1:" + (slowServer.address() as AddressInfo).port;

    const facilitator = new SpyFacilitator();
    const gateway = createProductionGateway({
      dbPath: ":memory:",
      facilitator,
      dryRun: false,
      circuitBreaker: { enabled: true, failureThreshold: 2, cooldownMs: 10_000, now: () => nowMs },
      routes: [
        {
          routeId: "slow-route",
          upstreamUrl: slowUrl + "/slow",
          payTo: "0x4444444444444444444444444444444444444444",
          priceMicroUsd: 15_000,
          upstreamTimeoutMs: 40,
        },
      ],
    });

    try {
      const info = await gateway.listen(0);
      const { rawKey } = gateway.ledger.createApiKey({ label: "timeout-agent", environment: "live" });
      const headers = { "X-PayProof-API-Key": rawKey, "X-Payment": "proof_timeout" };

      const r1 = await fetch(info.url + "/v1/proxy/slow-route", { headers });
      assert.equal(r1.status, 502);
      assert.equal(r1.headers.get("x-payproof-decision"), "HOLD_REFUND");

      const r2 = await fetch(info.url + "/v1/proxy/slow-route", { headers });
      assert.equal(r2.status, 502);
      assert.equal(gateway.circuitBreakers.getState("slow-route").state, "OPEN");
      assert.equal(gateway.circuitBreakers.getState("slow-route").lastFailureReason, "upstream_timeout");

      const r3 = await fetch(info.url + "/v1/proxy/slow-route", { headers });
      assert.equal(r3.status, 503);
      assert.equal(r3.headers.get("x-payproof-reason"), "upstream_circuit_open");
      assert.equal(facilitator.settleCalls, 0);
    } finally {
      await gateway.close();
      await new Promise<void>((r) => slowServer.close(() => r()));
    }
  });
  console.log("\nResilience test results: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { verifyReceipt } from "../core/receipts.js";
import type {
  FacilitatorPaymentRequirements,
  FacilitatorSettleResponse,
  FacilitatorVerifyResponse,
  X402Facilitator,
} from "../facilitator/x402Facilitator.js";
import { createProductionGateway } from "./server.js";

async function startMockUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://localhost");
    const kind = u.searchParams.get("kind") ?? "valid";

    // Slight jitter (1-8 ms) to create genuine concurrency interleaving
    const delayMs = 1 + (Math.floor(Math.random() * 7));
    setTimeout(() => {
      if (kind === "empty") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      if (kind === "soft_error") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "rate_limited" }));
        return;
      }
      if (kind === "500") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_exploded" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          symbol: u.searchParams.get("id") ?? "ETH",
          price: 3500.25,
          ok: true,
        })
      );
    }, delayMs);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class CountingFacilitator implements X402Facilitator {
  verifyCalls = 0;
  settleCalls = 0;

  async verify(
    _paymentHeader: string,
    _requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorVerifyResponse> {
    this.verifyCalls += 1;
    return { isValid: true, payer: "0x4444444444444444444444444444444444444444" };
  }

  async settle(
    _paymentHeader: string,
    requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorSettleResponse> {
    const seq = ++this.settleCalls;
    return {
      success: true,
      txHash: `0x${seq.toString(16).padStart(64, "0")}`,
      network: requirements.network,
    };
  }
}

async function run(): Promise<void> {
  console.log("\n[Step 79] Concurrency & Stress Test Suite (100 concurrent HTTP requests + mid-flight key rotation)");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-stress-test-"));
  const dbPath = path.join(tmpDir, "stress.sqlite");
  const adminToken = "stress-admin-token-79";
  const priceMicroUsd = 20_000; // $0.02 per call, 5% fee = 1_000 micro-USD

  const upstream = await startMockUpstream();
  const facilitator = new CountingFacilitator();

  const gateway = createProductionGateway({
    dbPath,
    network: "base-mainnet",
    facilitator,
    dryRun: false,
    adminToken,
    routes: [
      {
        routeId: "stress-feed",
        upstreamUrl: `${upstream.url}/feed`,
        payTo: "0x5555555555555555555555555555555555555555",
        priceMicroUsd,
        policy: {
          preset: "price-feed",
          requireKeys: ["symbol", "price"],
        },
      },
    ],
  });

  const info = await gateway.listen(0);
  const { rawKey: apiKey } = gateway.ledger.createApiKey({
    label: "stress-runner",
    environment: "live",
  });

  const startedAt = Date.now();
  const initialKeyId = gateway.keyRing.getActiveKeyId();

  interface CallOutcome {
    group: string;
    status: number;
    decision: string | null;
    replay: string | null;
    receiptId: string | null;
    receiptToken: string | null;
    signingKeyId: string | null;
  }

  const doProxyCall = async (
    group: string,
    query: string,
    idempotencyKey?: string
  ): Promise<CallOutcome> => {
    const headers: Record<string, string> = {
      "X-PayProof-API-Key": apiKey,
      "X-Payment": "valid-x402-stress-proof",
    };
    if (idempotencyKey) headers["X-PayProof-Idempotency-Key"] = idempotencyKey;

    const res = await fetch(`${info.url}/v1/proxy/stress-feed?${query}`, { headers });
    await res.text();
    return {
      group,
      status: res.status,
      decision: res.headers.get("x-payproof-decision"),
      replay: res.headers.get("x-payproof-idempotent-replay"),
      receiptId: res.headers.get("x-payproof-receipt-id"),
      receiptToken: res.headers.get("x-payproof-receipt"),
      signingKeyId: res.headers.get("x-payproof-signing-key-id"),
    };
  };

  try {
    // Phase 1: 90 concurrent requests in Promise.all
    // - 40 valid RELEASE calls
    // - 20 hostile HTTP 200 garbage calls (10 {} + 10 {"error":"rate_limited"})
    // - 15 upstream HTTP 500 calls
    // - 15 concurrent calls sharing 3 duplicate X-PayProof-Idempotency-Keys (5 each)
    const phase1Promises: Array<Promise<CallOutcome>> = [];

    for (let i = 0; i < 40; i++) {
      phase1Promises.push(doProxyCall("valid", `kind=valid&id=v${i}`));
    }
    for (let i = 0; i < 10; i++) {
      phase1Promises.push(doProxyCall("hostile_empty", `kind=empty&id=e${i}`));
    }
    for (let i = 0; i < 10; i++) {
      phase1Promises.push(doProxyCall("hostile_soft_error", `kind=soft_error&id=s${i}`));
    }
    for (let i = 0; i < 15; i++) {
      phase1Promises.push(doProxyCall("upstream_500", `kind=500&id=f${i}`));
    }
    for (let k = 0; k < 3; k++) {
      const sharedKey = `race-idem-key-${k}`;
      for (let r = 0; r < 5; r++) {
        phase1Promises.push(
          doProxyCall(`race_${k}`, `kind=valid&id=race${k}`, sharedKey)
        );
      }
    }

    const phase1Results = await Promise.all(phase1Promises);

    // Mid-flight Ed25519 signing key rotation!
    const rotRes = await fetch(`${info.url}/admin/signing-keys/rotate`, {
      method: "POST",
      headers: { "X-PayProof-Admin-Token": adminToken },
    });
    assert.equal(rotRes.status, 200);
    const rotData = (await rotRes.json()) as { previousKeyId: string; activeKeyId: string };
    assert.equal(rotData.previousKeyId, initialKeyId);
    assert.notEqual(rotData.activeKeyId, initialKeyId);

    // Phase 2: 10 valid calls issued right after mid-flight rotation
    const phase2Results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        doProxyCall("post_rotate", `kind=valid&id=pr${i}`)
      )
    );

    const allResults = [...phase1Results, ...phase2Results];
    const elapsedMs = Date.now() - startedAt;

    assert.equal(allResults.length, 100, "Expected exactly 100 HTTP requests");

    // 1. Validate per-group HTTP status & decision
    const validPhase1 = phase1Results.filter((r) => r.group === "valid");
    assert.equal(validPhase1.length, 40);
    assert.ok(validPhase1.every((r) => r.status === 200 && r.decision === "RELEASE"));

    const hostile = phase1Results.filter(
      (r) =>
        r.group === "hostile_empty" ||
        r.group === "hostile_soft_error" ||
        r.group === "upstream_500"
    );
    assert.equal(hostile.length, 35);
    assert.ok(hostile.every((r) => r.status === 502 && r.decision === "HOLD_REFUND"));

    // 2. Validate racing idempotency keys: 5 callers per key share 1 receiptId (1 leader + 4 replays)
    for (let k = 0; k < 3; k++) {
      const group = phase1Results.filter((r) => r.group === `race_${k}`);
      assert.equal(group.length, 5);
      assert.ok(group.every((r) => r.status === 200 && r.decision === "RELEASE"));
      const uniqueReceipts = new Set(group.map((r) => r.receiptId));
      assert.equal(
        uniqueReceipts.size,
        1,
        `Race group ${k} must share exactly 1 receiptId`
      );
      const leaderCount = group.filter((r) => r.replay === "false").length;
      const replayCount = group.filter((r) => r.replay === "true").length;
      assert.equal(leaderCount, 1);
      assert.equal(replayCount, 4);
    }

    // 3. Validate post-rotation calls use the new signing key
    assert.equal(phase2Results.length, 10);
    assert.ok(
      phase2Results.every(
        (r) =>
          r.status === 200 &&
          r.decision === "RELEASE" &&
          r.signingKeyId === rotData.activeKeyId
      )
    );

    // 4. ZERO false settlements!
    // Expected settlements = 40 (valid) + 3 (unique race keys) + 10 (post-rotate) = 53
    const expectedSettlements = 53;
    const expectedRefunds = 35;
    const expectedLedgerRows = expectedSettlements + expectedRefunds; // 88

    assert.equal(
      facilitator.settleCalls,
      expectedSettlements,
      `Expected exactly ${expectedSettlements} facilitator settle() calls (0 false settlements), got ${facilitator.settleCalls}`
    );

    // 5. 100% of all 100 returned Ed25519 receipts verify offline against JWKS
    const jwksRes = await fetch(`${info.url}/.well-known/payproof-jwks.json`);
    assert.equal(jwksRes.status, 200);
    const jwks = (await jwksRes.json()) as {
      activeKeyId: string;
      keys: Array<{ keyId: string; publicKeyPem: string }>;
    };
    assert.equal(jwks.keys.length, 2, "JWKS must contain both active and retiring keys");
    const pemByKeyId = new Map(jwks.keys.map((k) => [k.keyId, k.publicKeyPem]));

    let verifiedPreRotation = 0;
    let verifiedPostRotation = 0;
    for (const r of allResults) {
      assert.ok(r.receiptToken, "Every response must carry X-PayProof-Receipt");
      assert.ok(r.signingKeyId, "Every response must carry X-PayProof-Signing-Key-Id");
      const pem = pemByKeyId.get(r.signingKeyId);
      assert.ok(pem, `JWKS missing signing key ${r.signingKeyId}`);
      const check = verifyReceipt(r.receiptToken, pem, { expectedKeyId: r.signingKeyId });
      assert.equal(check.valid, true, `Receipt ${r.receiptId} failed offline Ed25519 verify`);
      if (r.signingKeyId === initialKeyId) verifiedPreRotation += 1;
      if (r.signingKeyId === rotData.activeKeyId) verifiedPostRotation += 1;
    }
    assert.equal(verifiedPreRotation, 90);
    assert.equal(verifiedPostRotation, 10);

    // 6. Exact integer micro-USD reconciliation across SQLite rows, /admin/accounting, and /admin/export.csv
    const rows = gateway.ledger.listSettlements();
    assert.equal(
      rows.length,
      expectedLedgerRows,
      `Expected ${expectedLedgerRows} ledger rows (0 duplicates), got ${rows.length}`
    );

    const sumFromRows = rows.reduce(
      (acc, r) => {
        if (r.decision === "RELEASE") {
          acc.released += 1;
          acc.grossMicroUsd += r.grossMicroUsd;
        } else {
          acc.refunded += 1;
        }
        acc.feeMicroUsd += r.feeMicroUsd;
        acc.netSellerMicroUsd += r.netSellerMicroUsd;
        acc.savedBuyerMicroUsd += r.savedBuyerMicroUsd;
        return acc;
      },
      {
        released: 0,
        refunded: 0,
        grossMicroUsd: 0,
        feeMicroUsd: 0,
        netSellerMicroUsd: 0,
        savedBuyerMicroUsd: 0,
      }
    );

    assert.equal(sumFromRows.released, expectedSettlements);
    assert.equal(sumFromRows.refunded, expectedRefunds);
    assert.equal(sumFromRows.grossMicroUsd, expectedSettlements * priceMicroUsd); // 1_060_000 ($1.06)
    assert.equal(sumFromRows.feeMicroUsd, expectedSettlements * 1_000); // 53_000 ($0.053)
    assert.equal(sumFromRows.netSellerMicroUsd, expectedSettlements * 19_000); // 1_007_000 ($1.007)
    assert.equal(sumFromRows.savedBuyerMicroUsd, expectedRefunds * priceMicroUsd); // 700_000 ($0.70)

    const accRes = await fetch(`${info.url}/admin/accounting`, {
      headers: { "X-PayProof-Admin-Token": adminToken },
    });
    assert.equal(accRes.status, 200);
    const accounting = (await accRes.json()) as {
      totalCalls: number;
      releasedCalls: number;
      refundedCalls: number;
      grossMicroUsd: number;
      payproofFeeMicroUsd: number;
      netSellerMicroUsd: number;
      savedForBuyersMicroUsd: number;
    };

    assert.equal(accounting.totalCalls, expectedLedgerRows);
    assert.equal(accounting.releasedCalls, sumFromRows.released);
    assert.equal(accounting.refundedCalls, sumFromRows.refunded);
    assert.equal(accounting.grossMicroUsd, sumFromRows.grossMicroUsd);
    assert.equal(accounting.payproofFeeMicroUsd, sumFromRows.feeMicroUsd);
    assert.equal(accounting.netSellerMicroUsd, sumFromRows.netSellerMicroUsd);
    assert.equal(accounting.savedForBuyersMicroUsd, sumFromRows.savedBuyerMicroUsd);

    const csvRes = await fetch(`${info.url}/admin/export.csv`, {
      headers: { "X-PayProof-Admin-Token": adminToken },
    });
    assert.equal(csvRes.status, 200);
    const csvLines = (await csvRes.text()).trim().split(/\r?\n/);
    assert.equal(csvLines.length, expectedLedgerRows + 1);

    console.log(`  PASS  100 concurrent requests completed in ${elapsedMs} ms`);
    console.log(`  PASS  0 false settlements (facilitator.settleCalls === ${facilitator.settleCalls})`);
    console.log(`  PASS  0 duplicate ledger rows (${rows.length} rows: ${sumFromRows.released} RELEASE, ${sumFromRows.refunded} HOLD_REFUND)`);
    console.log(`  PASS  100/100 Ed25519 receipts verified offline against JWKS (90 pre-rotation + 10 post-rotation)`);
    console.log(`  PASS  Exact micro-USD reconciliation: gross=${accounting.grossMicroUsd}, fee=${accounting.payproofFeeMicroUsd}, net=${accounting.netSellerMicroUsd}, saved=${accounting.savedForBuyersMicroUsd}`);
  } finally {
    await gateway.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

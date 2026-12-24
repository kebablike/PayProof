import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { verifyReceipt } from "../core/receipts.js";
import { createProductionGateway } from "./server.js";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void>): Promise<void> {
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

async function startHttpServer(
  handler: http.RequestListener
): Promise<{ server: http.Server; url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    server,
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function run(): Promise<void> {
  console.log("\n[Step 76] Unified Production Gateway Server Integration Tests");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-prod-test-"));
  const dbPath = path.join(tmpDir, "gateway.sqlite");

  let upstreamCalls = 0;
  let upstreamMode: "ok" | "empty" | "soft_error" | "500" = "ok";

  const upstream = await startHttpServer((req, res) => {
    upstreamCalls += 1;
    const u = new URL(req.url || "/", "http://localhost");
    const mode = (u.searchParams.get("mode") as typeof upstreamMode | null) ?? upstreamMode;

    if (mode === "500") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_failure" }));
      return;
    }
    if (mode === "empty") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    if (mode === "soft_error") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "rate_limited" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        symbol: u.searchParams.get("symbol") ?? "ETH",
        price: 3420.5,
        timestamp: "2026-12-23T19:00:00Z",
      })
    );
  });

  let verifyCalls = 0;
  let settleCalls = 0;

  const mockFacilitator = await startHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
      paymentHeader?: string;
    };

    if (req.url === "/verify") {
      verifyCalls += 1;
      if (body.paymentHeader === "bad_payment") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ isValid: false, invalidReason: "invalid_signature" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          isValid: true,
          payer: "0x1111111111111111111111111111111111111111",
        })
      );
      return;
    }

    if (req.url === "/settle") {
      settleCalls += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          success: true,
          txHash: `0x${String(settleCalls).padStart(64, "a")}`,
          network: "eip155:84532",
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  const gateway = createProductionGateway({
    dbPath,
    network: "base-sepolia",
    facilitatorUrl: mockFacilitator.url,
    dryRun: false,
    adminToken: "test-admin-secret-token",
    routes: [
      {
        routeId: "crypto-quote",
        upstreamUrl: `${upstream.url}/quote`,
        payTo: "0x2222222222222222222222222222222222222222",
        priceMicroUsd: 20_000, // $0.02
        policy: {
          preset: "price-feed",
          requireKeys: ["symbol", "price"],
        },
      },
    ],
  });

  const info = await gateway.listen(0);
  const issued = gateway.ledger.createApiKey({
    label: "integration-buyer",
    environment: "live",
  });
  const apiKey = issued.rawKey;

  try {
    await test("GET /v1/health reports healthy gateway metadata", async () => {
      const res = await fetch(`${info.url}/v1/health`);
      assert.equal(res.status, 200);
      const data = (await res.json()) as Record<string, unknown>;
      assert.equal(data.status, "ok");
      assert.equal(data.network, "base-sepolia");
      assert.equal(data.caip2, "eip155:84532");
      assert.equal(data.activeKeyId, gateway.keyRing.getActiveKeyId());
      assert.deepEqual(data.routes, ["crypto-quote"]);
    });

    await test("GET /.well-known/payproof-jwks.json & /v1/public-keys expose Ed25519 JWKS", async () => {
      for (const ep of ["/.well-known/payproof-jwks.json", "/v1/public-keys"]) {
        const res = await fetch(`${info.url}${ep}`);
        assert.equal(res.status, 200);
        const jwks = (await res.json()) as {
          activeKeyId: string;
          keys: Array<Record<string, unknown>>;
        };
        assert.equal(jwks.activeKeyId, gateway.keyRing.getActiveKeyId());
        assert.equal(jwks.keys.length, 1);
        assert.equal(jwks.keys[0].kty, "OKP");
        assert.equal(jwks.keys[0].crv, "Ed25519");
        assert.equal(typeof jwks.keys[0].x, "string");
        assert.equal(typeof jwks.keys[0].publicKeyPem, "string");
      }
    });

    await test("Missing or invalid X-PayProof-API-Key returns 401 with 0 facilitator calls", async () => {
      const res = await fetch(`${info.url}/v1/proxy/crypto-quote`, {
        headers: { "X-PayProof-API-Key": "pp_live_invalid_key", "X-Payment": "valid_sig" },
      });
      assert.equal(res.status, 401);
      assert.equal(verifyCalls, 0);
      assert.equal(settleCalls, 0);
    });

    await test("Unpaid request without X-Payment returns 402 with x402 accepts", async () => {
      const res = await fetch(`${info.url}/v1/proxy/crypto-quote`, {
        headers: { "X-PayProof-API-Key": apiKey },
      });
      assert.equal(res.status, 402);
      const data = (await res.json()) as {
        error: string;
        accepts: Array<{ maxAmountRequired: string; network: string }>;
      };
      assert.equal(data.error, "payment_required");
      assert.equal(data.accepts.length, 1);
      assert.equal(data.accepts[0].maxAmountRequired, "20000");
      assert.equal(data.accepts[0].network, "eip155:84532");
    });

    let validReceiptToken = "";

    await test("Valid RELEASE settles once, records exact 5% fee in SQLite, and signs Ed25519 receipt", async () => {
      const res = await fetch(`${info.url}/v1/proxy/crypto-quote?symbol=BTC`, {
        headers: {
          "X-PayProof-API-Key": apiKey,
          "X-Payment": "valid_x402_proof",
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("x-payproof-decision"), "RELEASE");
      assert.equal(res.headers.get("x-payproof-settlement"), "SETTLED");
      assert.equal(verifyCalls, 1);
      assert.equal(settleCalls, 1);

      const body = (await res.json()) as { symbol: string; price: number };
      assert.equal(body.symbol, "BTC");
      assert.equal(body.price, 3420.5);

      const receiptId = res.headers.get("x-payproof-receipt-id")!;
      validReceiptToken = res.headers.get("x-payproof-receipt")!;
      assert.ok(receiptId.startsWith("rcpt_"));
      assert.ok(validReceiptToken.length > 40);

      const row = gateway.ledger.getSettlement(receiptId);
      assert.ok(row);
      assert.equal(row.decision, "RELEASE");
      assert.equal(row.grossMicroUsd, 20_000);
      assert.equal(row.feeRateBps, 500);
      assert.equal(row.feeMicroUsd, 1_000);
      assert.equal(row.netSellerMicroUsd, 19_000);
      assert.equal(row.savedBuyerMicroUsd, 0);
      assert.ok(row.txHash?.startsWith("0x"));
    });

    await test("POST /v1/receipts/verify verifies valid receipt and rejects tampered receipt", async () => {
      const okRes = await fetch(`${info.url}/v1/receipts/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: validReceiptToken }),
      });
      assert.equal(okRes.status, 200);
      const okData = (await okRes.json()) as { valid: boolean; payload?: { decision: string } };
      assert.equal(okData.valid, true);
      assert.equal(okData.payload?.decision, "RELEASE");

      // Tamper amountUsd inside base64url envelope
      const decoded = JSON.parse(Buffer.from(validReceiptToken, "base64url").toString("utf8")) as {
        payload: Record<string, unknown>;
        signature: string;
      };
      decoded.payload.amountUsd = "999.99";
      const tampered = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");

      const badRes = await fetch(`${info.url}/v1/receipts/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: tampered }),
      });
      assert.equal(badRes.status, 200);
      const badData = (await badRes.json()) as { valid: boolean };
      assert.equal(badData.valid, false);
    });

    await test("Hostile HTTP 200 ({} & soft error) and HTTP 500 trigger HOLD_REFUND with 0 settle calls and $0 fee", async () => {
      const settleBefore = settleCalls;
      for (const mode of ["empty", "soft_error", "500"] as const) {
        const res = await fetch(`${info.url}/v1/proxy/crypto-quote?mode=${mode}`, {
          headers: {
            "X-PayProof-API-Key": apiKey,
            "X-Payment": "valid_x402_proof",
          },
        });
        assert.equal(res.status, 502);
        assert.equal(res.headers.get("x-payproof-decision"), "HOLD_REFUND");
        assert.equal(res.headers.get("x-payproof-settlement"), "HELD_REFUNDED");

        const receiptId = res.headers.get("x-payproof-receipt-id")!;
        const receiptToken = res.headers.get("x-payproof-receipt")!;
        const row = gateway.ledger.getSettlement(receiptId);
        assert.ok(row);
        assert.equal(row.decision, "HOLD_REFUND");
        assert.equal(row.feeMicroUsd, 0);
        assert.equal(row.netSellerMicroUsd, 0);
        assert.equal(row.savedBuyerMicroUsd, 20_000);
        assert.equal(row.txHash, null);

        // Offline verify with JWKS public key
        const jwks = gateway.keyRing.exportPublicKeySet();
        const verified = verifyReceipt(receiptToken, jwks.keys[0].publicKeyPem);
        assert.equal(verified.valid, true);
        assert.equal(verified.payload?.decision, "HOLD_REFUND");
      }
      assert.equal(settleCalls, settleBefore, "Zero facilitator settle() calls on HOLD_REFUND");
    });

    await test("Idempotent replay returns cached RELEASE with X-PayProof-Idempotent-Replay: true and 0 extra settles", async () => {
      const settleBefore = settleCalls;
      const upstreamBefore = upstreamCalls;
      const idemKey = "idem-release-001";

      const res1 = await fetch(`${info.url}/v1/proxy/crypto-quote?symbol=SOL`, {
        headers: {
          "X-PayProof-API-Key": apiKey,
          "X-Payment": "valid_x402_proof",
          "X-PayProof-Idempotency-Key": idemKey,
        },
      });
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get("x-payproof-idempotent-replay"), "false");
      const rcpt1 = res1.headers.get("x-payproof-receipt-id");

      const res2 = await fetch(`${info.url}/v1/proxy/crypto-quote?symbol=SOL`, {
        headers: {
          "X-PayProof-API-Key": apiKey,
          "X-Payment": "valid_x402_proof",
          "X-PayProof-Idempotency-Key": idemKey,
        },
      });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("x-payproof-idempotent-replay"), "true");
      assert.equal(res2.headers.get("x-payproof-receipt-id"), rcpt1);
      assert.equal(settleCalls, settleBefore + 1);
      assert.equal(upstreamCalls, upstreamBefore + 1);
    });

    await test("Reusing idempotency key with different parameters returns 409 IDEMPOTENCY_CONFLICT", async () => {
      const res = await fetch(`${info.url}/v1/proxy/crypto-quote?symbol=DOGE`, {
        headers: {
          "X-PayProof-API-Key": apiKey,
          "X-Payment": "valid_x402_proof",
          "X-PayProof-Idempotency-Key": "idem-release-001",
        },
      });
      assert.equal(res.status, 409);
      const data = (await res.json()) as { code: string };
      assert.equal(data.code, "IDEMPOTENCY_CONFLICT");
    });

    await test("Safe retry after HOLD_REFUND with same idempotency key succeeds when upstream recovers", async () => {
      const settleBefore = settleCalls;
      const retryKey = "idem-retry-after-hold";
      upstreamMode = "500";

      const res1 = await fetch(`${info.url}/v1/proxy/crypto-quote?symbol=ARB`, {
        headers: {
          "X-PayProof-API-Key": apiKey,
          "X-Payment": "valid_x402_proof",
          "X-PayProof-Idempotency-Key": retryKey,
        },
      });
      assert.equal(res1.status, 502);
      assert.equal(res1.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(settleCalls, settleBefore);

      upstreamMode = "ok";
      const res2 = await fetch(`${info.url}/v1/proxy/crypto-quote?symbol=ARB`, {
        headers: {
          "X-PayProof-API-Key": apiKey,
          "X-Payment": "valid_x402_proof",
          "X-PayProof-Idempotency-Key": retryKey,
        },
      });
      assert.equal(res2.status, 200);
      assert.equal(res2.headers.get("x-payproof-decision"), "RELEASE");
      assert.equal(res2.headers.get("x-payproof-idempotent-replay"), "false");
      assert.equal(settleCalls, settleBefore + 1);
    });

    await test("POST /v1/verify evaluates payloads standalone and signs receipts", async () => {
      const okRes = await fetch(`${info.url}/v1/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: 200,
          preset: "price-feed",
          body: JSON.stringify({ symbol: "ETH", price: 3500 }),
        }),
      });
      assert.equal(okRes.status, 200);
      const okData = (await okRes.json()) as { decision: string; receipt: string };
      assert.equal(okData.decision, "RELEASE");
      assert.equal(gateway.keyRing.verify(okData.receipt).valid, true);

      const badRes = await fetch(`${info.url}/v1/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          status: 200,
          preset: "price-feed",
          body: "{}",
        }),
      });
      assert.equal(badRes.status, 200);
      const badData = (await badRes.json()) as { decision: string };
      assert.equal(badData.decision, "HOLD_REFUND");
    });
  } finally {
    await gateway.close();
    await upstream.close();
    await mockFacilitator.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n[Step 76] Summary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

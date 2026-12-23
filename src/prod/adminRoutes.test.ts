import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { escapeCsvField, LEDGER_CSV_HEADERS } from "./adminRoutes.js";
import { createProductionGateway } from "./server.js";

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

async function startUpstream(): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url || "/", "http://localhost");
    if (u.searchParams.get("fail") === "1") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "boom" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ answer: "ok", items: [1, 2, 3] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function run(): Promise<void> {
  console.log("\n[Step 77] Admin & Accounting API Integration Tests");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-admin-test-"));
  const dbPath = path.join(tmpDir, "admin.sqlite");
  const adminToken = "super-secret-admin-token-77";
  const VALID_DRY_RUN_PAYMENT = Buffer.from(
  JSON.stringify({
    network: "eip155:84532",
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    payTo: "0x3333333333333333333333333333333333333333",
    payer: "0x1111111111111111111111111111111111111111",
    amount: "50000",
    signature: "0x" + "ab".repeat(65),
  }),
  "utf8"
).toString("base64");
  const upstream = await startUpstream();

  const gateway = createProductionGateway({
    dbPath,
    network: "base-sepolia",
    dryRun: true,
    adminToken,
    routes: [
      {
        routeId: "demo-api",
        upstreamUrl: `${upstream.url}/data`,
        payTo: "0x3333333333333333333333333333333333333333",
        priceMicroUsd: 50_000, // $0.05
        policy: { preset: "json-non-empty" },
      },
    ],
  });

  const info = await gateway.listen(0);
  const adminHeaders = {
    "Content-Type": "application/json",
    "X-PayProof-Admin-Token": adminToken,
  };

  try {
    await test("RFC-4180 CSV field escaping handles commas, quotes, and newlines", () => {
      assert.equal(escapeCsvField("plain"), "plain");
      assert.equal(escapeCsvField('a,b"c'), '"a,b""c"');
      assert.equal(escapeCsvField("line1\nline2"), '"line1\nline2"');
      assert.equal(escapeCsvField(null), "");
    });

    await test("Missing or wrong X-PayProof-Admin-Token returns 401 on all admin routes", async () => {
      const checks: Array<[string, string]> = [
        ["POST", "/admin/keys"],
        ["GET", "/admin/accounting"],
        ["POST", "/admin/signing-keys/rotate"],
        ["GET", "/admin/export.csv"],
      ];
      for (const [method, ep] of checks) {
        const resMissing = await fetch(`${info.url}${ep}`, { method });
        assert.equal(resMissing.status, 401, `${method} ${ep} missing token`);

        const resWrong = await fetch(`${info.url}${ep}`, {
          method,
          headers: { "X-PayProof-Admin-Token": "wrong-token" },
        });
        assert.equal(resWrong.status, 401, `${method} ${ep} wrong token`);
      }
    });

    let issuedKeyId = "";
    let issuedRawKey = "";
    let preRotationReceipt = "";
    let preRotationKeyId = "";

    await test("POST /admin/keys issues live key -> immediate usage succeeds with RELEASE", async () => {
      const res = await fetch(`${info.url}/admin/keys`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ label: "acme-prod", environment: "live", rateLimitPerMin: 120 }),
      });
      assert.equal(res.status, 201);
      const created = (await res.json()) as {
        rawKey: string;
        record: { keyId: string; environment: string; status: string };
      };
      assert.ok(created.rawKey.startsWith("pp_live_"));
      assert.equal(created.record.environment, "live");
      assert.equal(created.record.status, "active");
      issuedKeyId = created.record.keyId;
      issuedRawKey = created.rawKey;

      // Immediately call proxy with the new key
      const callRes = await fetch(`${info.url}/v1/proxy/demo-api`, {
        headers: {
          "X-PayProof-API-Key": issuedRawKey,
          "X-Payment": VALID_DRY_RUN_PAYMENT,
        },
      });
      assert.equal(callRes.status, 200);
      assert.equal(callRes.headers.get("x-payproof-decision"), "RELEASE");
      preRotationReceipt = callRes.headers.get("x-payproof-receipt")!;
      preRotationKeyId = callRes.headers.get("x-payproof-signing-key-id")!;
      assert.ok(preRotationReceipt.length > 40);
    });

    let rotatedRawKey = "";
    let rotatedKeyId = "";

    await test("POST /admin/keys/:keyId/rotate atomically revokes old key and issues working replacement", async () => {
      const res = await fetch(`${info.url}/admin/keys/${issuedKeyId}/rotate`, {
        method: "POST",
        headers: adminHeaders,
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as {
        revokedKey: { keyId: string; status: string };
        newKey: { rawKey: string; record: { keyId: string } };
      };
      assert.equal(data.revokedKey.status, "revoked");
      rotatedRawKey = data.newKey.rawKey;
      rotatedKeyId = data.newKey.record.keyId;

      // Old key is rejected immediately
      const oldCall = await fetch(`${info.url}/v1/proxy/demo-api`, {
        headers: {
          "X-PayProof-API-Key": issuedRawKey,
          "X-Payment": VALID_DRY_RUN_PAYMENT,
        },
      });
      assert.equal(oldCall.status, 401);

      // New key works immediately (also trigger 1 HOLD_REFUND for accounting diversity)
      const failCall = await fetch(`${info.url}/v1/proxy/demo-api?fail=1`, {
        headers: {
          "X-PayProof-API-Key": rotatedRawKey,
          "X-Payment": VALID_DRY_RUN_PAYMENT,
        },
      });
      assert.equal(failCall.status, 502);
      assert.equal(failCall.headers.get("x-payproof-decision"), "HOLD_REFUND");
    });

    await test("POST /admin/signing-keys/rotate keeps old receipts valid and signs new receipts with new keyId", async () => {
      const rotRes = await fetch(`${info.url}/admin/signing-keys/rotate`, {
        method: "POST",
        headers: adminHeaders,
      });
      assert.equal(rotRes.status, 200);
      const rotData = (await rotRes.json()) as {
        previousKeyId: string;
        activeKeyId: string;
        publicKeySet: { keys: Array<{ keyId: string; status: string }> };
      };
      assert.equal(rotData.previousKeyId, preRotationKeyId);
      assert.notEqual(rotData.activeKeyId, preRotationKeyId);
      assert.equal(rotData.publicKeySet.keys.length, 2);

      // Old receipt STILL verifies
      const verifyOld = await fetch(`${info.url}/v1/receipts/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: preRotationReceipt }),
      });
      const oldResult = (await verifyOld.json()) as { valid: boolean };
      assert.equal(oldResult.valid, true);

      // New call uses new activeKeyId and verifies
      const newCall = await fetch(`${info.url}/v1/proxy/demo-api`, {
        headers: {
          "X-PayProof-API-Key": rotatedRawKey,
          "X-Payment": VALID_DRY_RUN_PAYMENT,
        },
      });
      assert.equal(newCall.status, 200);
      assert.equal(newCall.headers.get("x-payproof-signing-key-id"), rotData.activeKeyId);

      const newReceipt = newCall.headers.get("x-payproof-receipt")!;
      const verifyNew = await fetch(`${info.url}/v1/receipts/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: newReceipt }),
      });
      const newResult = (await verifyNew.json()) as { valid: boolean; payload?: { keyId: string } };
      assert.equal(newResult.valid, true);
      assert.equal(newResult.payload?.keyId, rotData.activeKeyId);
    });

    await test("POST /admin/keys/:keyId/revoke immediately revokes key (401)", async () => {
      const revRes = await fetch(`${info.url}/admin/keys/${rotatedKeyId}/revoke`, {
        method: "POST",
        headers: adminHeaders,
      });
      assert.equal(revRes.status, 200);
      const revData = (await revRes.json()) as { record: { status: string } };
      assert.equal(revData.record.status, "revoked");

      const callRes = await fetch(`${info.url}/v1/proxy/demo-api`, {
        headers: {
          "X-PayProof-API-Key": rotatedRawKey,
          "X-Payment": VALID_DRY_RUN_PAYMENT,
        },
      });
      assert.equal(callRes.status, 401);
    });

    await test("GET /admin/accounting & GET /admin/export.csv match exact micro-USD ledger totals", async () => {
      // We executed: 2 RELEASE ($0.05 each = 100_000 micro-USD, 5% fee = 5_000, net = 95_000)
      // + 1 HOLD_REFUND (saved = 50_000 micro-USD)
      const accRes = await fetch(`${info.url}/admin/accounting`, { headers: adminHeaders });
      assert.equal(accRes.status, 200);
      const acc = (await accRes.json()) as {
        totalCalls: number;
        releasedCalls: number;
        refundedCalls: number;
        grossMicroUsd: number;
        payproofFeeMicroUsd: number;
        netSellerMicroUsd: number;
        savedForBuyersMicroUsd: number;
        grossUsd: string;
        payproofFeeUsd: string;
        netSellerUsd: string;
        savedForBuyersUsd: string;
      };
      assert.equal(acc.totalCalls, 3);
      assert.equal(acc.releasedCalls, 2);
      assert.equal(acc.refundedCalls, 1);
      assert.equal(acc.grossMicroUsd, 100_000);
      assert.equal(acc.payproofFeeMicroUsd, 5_000);
      assert.equal(acc.netSellerMicroUsd, 95_000);
      assert.equal(acc.savedForBuyersMicroUsd, 50_000);
      assert.equal(acc.grossUsd, "$0.10");
      assert.equal(acc.payproofFeeUsd, "$0.005");
      assert.equal(acc.netSellerUsd, "$0.095");
      assert.equal(acc.savedForBuyersUsd, "$0.05");

      const csvRes = await fetch(`${info.url}/admin/export.csv`, { headers: adminHeaders });
      assert.equal(csvRes.status, 200);
      assert.equal(csvRes.headers.get("content-type"), "text/csv; charset=utf-8");
      const csvText = await csvRes.text();
      const lines = csvText.trim().split(/\r?\n/);
      assert.equal(lines[0], LEDGER_CSV_HEADERS.join(","));
      assert.equal(lines.length, 4); // 1 header + 3 settlement rows

      let sumGrossReleased = 0;
      let sumFee = 0;
      let sumNet = 0;
      let sumSaved = 0;
      for (const line of lines.slice(1)) {
        const cols = line.split(",");
        const decision = cols[4];
        const gross = Number(cols[5]);
        const fee = Number(cols[8]);
        const net = Number(cols[10]);
        const saved = Number(cols[12]);
        if (decision === "RELEASE") sumGrossReleased += gross;
        sumFee += fee;
        sumNet += net;
        sumSaved += saved;
      }
      assert.equal(sumGrossReleased, acc.grossMicroUsd);
      assert.equal(sumFee, acc.payproofFeeMicroUsd);
      assert.equal(sumNet, acc.netSellerMicroUsd);
      assert.equal(sumSaved, acc.savedForBuyersMicroUsd);
    });
  } finally {
    await gateway.close();
    await upstream.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(`\n[Step 77] Summary: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

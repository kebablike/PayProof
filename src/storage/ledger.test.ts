import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DuplicateReceiptError,
  PersistentLedger,
  formatMicroUsd,
} from "./ledger.js";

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

function withTempDb(fn: (dbPath: string, tmpDir: string) => void): void {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-ledger-test-"));
  const dbPath = path.join(tmpDir, "ledger.sqlite");
  try {
    fn(dbPath, tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

console.log("\n[Step 67] Persistent SQLite WAL Ledger & API Key Store Tests");

await test("API key creation, constant-time auth, and raw key never persisted on disk", () => {
  withTempDb((dbPath) => {
    const ledger = new PersistentLedger(dbPath);
    try {
      const sbx = ledger.createApiKey({ label: "Sandbox Agent", environment: "sandbox", rateLimitPerMin: 120 });
      const live = ledger.createApiKey({ label: "Production Buyer", environment: "live", rateLimitPerMin: 600 });

      assert.ok(sbx.rawKey.startsWith("pp_sbx_"));
      assert.ok(live.rawKey.startsWith("pp_live_"));
      assert.equal(sbx.record.status, "active");
      assert.equal(live.record.rateLimitPerMin, 600);

      const authOk = ledger.authenticateApiKey(sbx.rawKey);
      assert.equal(authOk.authenticated, true);
      assert.equal(authOk.key?.keyId, sbx.record.keyId);

      const authBad = ledger.authenticateApiKey(sbx.rawKey + "x");
      assert.equal(authBad.authenticated, false);
      assert.equal(authBad.reason, "invalid_api_key");

      const authMalformed = ledger.authenticateApiKey("not_a_payproof_key");
      assert.equal(authMalformed.authenticated, false);
      assert.equal(authMalformed.reason, "invalid_key_format");

      // Verify raw keys do NOT appear anywhere in the SQLite database file bytes
      ledger.close();
      const rawBytes = fs.readFileSync(dbPath).toString("utf8");
      assert.equal(rawBytes.includes(sbx.rawKey), false);
      assert.equal(rawBytes.includes(live.rawKey), false);
    } finally {
      try { ledger.close(); } catch { /* already closed */ }
    }
  });
});

await test("API key revocation and atomic rotation immediately block old key and accept new key", () => {
  withTempDb((dbPath) => {
    const ledger = new PersistentLedger(dbPath);
    try {
      const created = ledger.createApiKey({ label: "Rotate Me", environment: "live", rateLimitPerMin: 300 });
      assert.equal(ledger.authenticateApiKey(created.rawKey).authenticated, true);

      const rotated = ledger.rotateApiKey(created.record.keyId);
      assert.equal(rotated.revokedKey.status, "revoked");
      assert.ok(rotated.revokedKey.revokedAt !== null);
      assert.equal(rotated.newKey.record.status, "active");
      assert.equal(rotated.newKey.record.label, "Rotate Me");
      assert.equal(rotated.newKey.record.rateLimitPerMin, 300);

      const oldAuth = ledger.authenticateApiKey(created.rawKey);
      assert.equal(oldAuth.authenticated, false);
      assert.equal(oldAuth.reason, "api_key_revoked");

      const newAuth = ledger.authenticateApiKey(rotated.newKey.rawKey);
      assert.equal(newAuth.authenticated, true);
      assert.equal(newAuth.key?.keyId, rotated.newKey.record.keyId);

      // Direct revoke on the new key
      const revokedNew = ledger.revokeApiKey(rotated.newKey.record.keyId);
      assert.equal(revokedNew.status, "revoked");
      assert.equal(ledger.authenticateApiKey(rotated.newKey.rawKey).authenticated, false);
    } finally {
      ledger.close();
    }
  });
});

await test("Settlement ledger enforces exact integer micro-USD math and zero float rounding errors", () => {
  withTempDb((dbPath) => {
    const ledger = new PersistentLedger(dbPath);
    try {
      const key = ledger.createApiKey({ label: "Billing Client", environment: "live" });

      // 100 RELEASE calls of $0.01 (10_000 micro-USD) -> exact $1.00 gross, $0.05 fee, $0.95 seller
      for (let i = 0; i < 100; i++) {
        ledger.recordSettlement({
          receiptId: `rcpt_cent_${i}`,
          apiKeyId: key.record.keyId,
          endpoint: "/v1/call/demo-weather",
          network: "eip155:8453",
          decision: "RELEASE",
          grossMicroUsd: 10_000,
          feeRateBps: 500,
          txHash: `0x${String(i).padStart(64, "0")}`,
          createdAt: "2026-12-23T10:00:00.000Z",
        });
      }

      // 3 HOLD_REFUND calls of $0.05 (50_000 micro-USD) -> $0.15 saved for buyers, $0 fee
      for (let i = 0; i < 3; i++) {
        ledger.recordSettlement({
          receiptId: `rcpt_refund_${i}`,
          apiKeyId: key.record.keyId,
          endpoint: "/v1/call/demo-llm-summary",
          network: "eip155:8453",
          decision: "HOLD_REFUND",
          grossMicroUsd: 50_000,
          feeRateBps: 500,
          txHash: null,
          createdAt: "2026-12-23T11:00:00.000Z",
        });
      }

      // 1 sub-cent RELEASE call: $0.23 (230_000 micro-USD) -> fee 11_500 ($0.0115), net 218_500 ($0.2185)
      ledger.recordSettlement({
        receiptId: "rcpt_subcent",
        apiKeyId: key.record.keyId,
        endpoint: "/v1/call/custom",
        network: "eip155:8453",
        decision: "RELEASE",
        grossMicroUsd: 230_000,
        feeRateBps: 500,
        txHash: "0x" + "ff".repeat(32),
        createdAt: "2026-12-23T12:00:00.000Z",
      });

      const summary = ledger.getAccountingSummary({ apiKeyId: key.record.keyId });
      assert.equal(summary.totalCalls, 104);
      assert.equal(summary.releasedCalls, 101);
      assert.equal(summary.refundedCalls, 3);
      assert.equal(summary.grossMicroUsd, 1_230_000);
      assert.equal(summary.payproofFeeMicroUsd, 61_500);
      assert.equal(summary.netSellerMicroUsd, 1_168_500);
      assert.equal(summary.savedForBuyersMicroUsd, 150_000);
      assert.equal(summary.grossUsd, "$1.23");
      assert.equal(summary.payproofFeeUsd, "$0.0615");
      assert.equal(summary.netSellerUsd, "$1.1685");
      assert.equal(summary.savedForBuyersUsd, "$0.15");

      // sinceIso filter
      const sinceSummary = ledger.getAccountingSummary({
        apiKeyId: key.record.keyId,
        sinceIso: "2026-12-23T11:30:00.000Z",
      });
      assert.equal(sinceSummary.totalCalls, 1);
      assert.equal(sinceSummary.grossMicroUsd, 230_000);
      assert.equal(sinceSummary.grossUsd, "$0.23");
    } finally {
      ledger.close();
    }
  });
});

await test("Duplicate receiptId is rejected and cannot double-book revenue", () => {
  withTempDb((dbPath) => {
    const ledger = new PersistentLedger(dbPath);
    try {
      const key = ledger.createApiKey({ label: "Dedup Client", environment: "sandbox" });
      ledger.recordSettlement({
        receiptId: "rcpt_unique_1",
        apiKeyId: key.record.keyId,
        endpoint: "/v1/call/demo-crypto-quote",
        network: "eip155:84532",
        decision: "RELEASE",
        grossMicroUsd: 20_000,
        txHash: "0xabc",
      });

      assert.throws(
        () =>
          ledger.recordSettlement({
            receiptId: "rcpt_unique_1",
            apiKeyId: key.record.keyId,
            endpoint: "/v1/call/demo-crypto-quote",
            network: "eip155:84532",
            decision: "RELEASE",
            grossMicroUsd: 20_000,
            txHash: "0xabc",
          }),
        (err: unknown) => err instanceof DuplicateReceiptError && err.code === "DUPLICATE_RECEIPT"
      );

      const summary = ledger.getAccountingSummary();
      assert.equal(summary.totalCalls, 1);
      assert.equal(summary.grossMicroUsd, 20_000);
    } finally {
      ledger.close();
    }
  });
});

await test("Persistence survives close and reopen of SQLite database", () => {
  withTempDb((dbPath) => {
    let rawKey = "";
    let keyId = "";

    const ledger1 = new PersistentLedger(dbPath);
    try {
      const created = ledger1.createApiKey({ label: "Durable Client", environment: "live" });
      rawKey = created.rawKey;
      keyId = created.record.keyId;
      ledger1.recordSettlement({
        receiptId: "rcpt_persist_1",
        apiKeyId: keyId,
        endpoint: "/v1/call/demo-crypto-quote",
        network: "eip155:8453",
        decision: "RELEASE",
        grossMicroUsd: 1_000_000,
        txHash: "0x" + "aa".repeat(32),
      });
    } finally {
      ledger1.close();
    }

    const ledger2 = new PersistentLedger(dbPath);
    try {
      const auth = ledger2.authenticateApiKey(rawKey);
      assert.equal(auth.authenticated, true);
      assert.equal(auth.key?.keyId, keyId);

      const rec = ledger2.getSettlement("rcpt_persist_1");
      assert.ok(rec !== null);
      assert.equal(rec.grossMicroUsd, 1_000_000);
      assert.equal(rec.feeMicroUsd, 50_000);
      assert.equal(rec.netSellerMicroUsd, 950_000);

      const summary = ledger2.getAccountingSummary();
      assert.equal(summary.grossUsd, "$1.00");
      assert.equal(summary.payproofFeeUsd, "$0.05");
      assert.equal(summary.netSellerUsd, "$0.95");
    } finally {
      ledger2.close();
    }
  });
});

await test("formatMicroUsd formats edge cases accurately", () => {
  assert.equal(formatMicroUsd(0), "$0.00");
  assert.equal(formatMicroUsd(1_230_000), "$1.23");
  assert.equal(formatMicroUsd(5_000), "$0.005");
  assert.equal(formatMicroUsd(1), "$0.000001");
  assert.equal(formatMicroUsd(10_500_000), "$10.50");
});

console.log(`\nLedger tests complete: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

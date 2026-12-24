import assert from "node:assert/strict";
import {
  canonicalizeJson,
  generateReceiptKeyPair,
  sha256Hex,
  signReceipt,
  verifyReceipt,
  type ReceiptEnvelope,
} from "./receipts.js";

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`PASS ${passed} [${name}]`);
}

const kp1 = generateReceiptKeyPair();
const kp2 = generateReceiptKeyPair();
const sampleBody = JSON.stringify({ symbol: "BTC", priceUsd: 94210.5 });

test("generateReceiptKeyPair returns valid Ed25519 PEMs and deterministic keyId", () => {
  assert.ok(kp1.keyId.startsWith("ppk_"));
  assert.equal(kp1.keyId.length, 20);
  assert.ok(kp1.publicKeyPem.includes("BEGIN PUBLIC KEY"));
  assert.ok(kp1.privateKeyPem.includes("BEGIN PRIVATE KEY"));
  assert.notEqual(kp1.keyId, kp2.keyId);
});

test("sha256Hex handles strings, Buffers, and Uint8Arrays identically", () => {
  const fromStr = sha256Hex("hello payproof");
  const fromBuf = sha256Hex(Buffer.from("hello payproof", "utf8"));
  const fromU8 = sha256Hex(new TextEncoder().encode("hello payproof"));
  assert.equal(fromStr.length, 64);
  assert.equal(fromStr, fromBuf);
  assert.equal(fromStr, fromU8);
});

test("canonicalizeJson sorts nested object keys deterministically and preserves array order", () => {
  const a = { z: 1, a: { d: 4, b: [3, 2, { y: true, x: false }] }, m: undefined };
  const b = { a: { b: [3, 2, { x: false, y: true }], d: 4 }, z: 1 };
  assert.equal(canonicalizeJson(a), canonicalizeJson(b));
  assert.equal(
    canonicalizeJson(a),
    '{"a":{"b":[3,2,{"x":false,"y":true}],"d":4},"z":1}'
  );
  assert.equal(canonicalizeJson(-0), "0");
  assert.equal(canonicalizeJson([1, undefined, 3]), "[1,null,3]");
});

test("valid signature and base64url token round-trip", () => {
  const signed = signReceipt(
    {
      receiptId: "rcpt_001",
      decision: "RELEASE",
      reason: "verified_json_200",
      amountUsd: "0.02",
      service: "btc-price",
      upstreamStatus: 200,
      responseSha256: sha256Hex(sampleBody),
      txHash: "0xabc123",
    },
    kp1.privateKeyPem,
    kp1.keyId
  );

  assert.equal(signed.payload.keyId, kp1.keyId);
  assert.equal(signed.payload.version, "1");
  assert.ok(signed.signature.length > 0);
  assert.ok(signed.token.length > 0);

  const resToken = verifyReceipt(signed.token, kp1.publicKeyPem, {
    expectedResponseBody: sampleBody,
    expectedKeyId: kp1.keyId,
    maxAgeMs: 60_000,
  });
  assert.equal(resToken.valid, true);
  assert.equal(resToken.payload?.receiptId, "rcpt_001");
  assert.equal(resToken.payload?.decision, "RELEASE");

  const resEnv = verifyReceipt(
    { payload: signed.payload, signature: signed.signature },
    kp1.publicKeyPem,
    { expectedResponseBody: Buffer.from(sampleBody, "utf8") }
  );
  assert.equal(resEnv.valid, true);
});

test("canonical key ordering invariance on envelope verification", () => {
  const signed = signReceipt(
    {
      receiptId: "rcpt_order",
      decision: "RELEASE",
      reason: "ok",
      amountUsd: "0.05",
      meta: { second: 2, first: 1 },
    },
    kp1.privateKeyPem,
    kp1.keyId
  );

  // Reconstruct payload with completely reversed key insertion order
  const reorderedPayload = {
    meta: { first: 1, second: 2 },
    amountUsd: signed.payload.amountUsd,
    reason: signed.payload.reason,
    decision: signed.payload.decision,
    issuedAt: signed.payload.issuedAt,
    keyId: signed.payload.keyId,
    receiptId: signed.payload.receiptId,
    version: signed.payload.version,
  };

  const res = verifyReceipt(
    { payload: reorderedPayload, signature: signed.signature },
    kp1.publicKeyPem
  );
  assert.equal(res.valid, true);
});

test("tampered decision (HOLD_REFUND -> RELEASE) is rejected", () => {
  const signed = signReceipt(
    {
      receiptId: "rcpt_hold",
      decision: "HOLD_REFUND",
      reason: "empty_json_object",
      amountUsd: "0.00",
    },
    kp1.privateKeyPem,
    kp1.keyId
  );

  const tampered: ReceiptEnvelope = {
    payload: { ...signed.payload, decision: "RELEASE" },
    signature: signed.signature,
  };
  const tamperedToken = Buffer.from(JSON.stringify(tampered), "utf8").toString("base64url");

  const res = verifyReceipt(tamperedToken, kp1.publicKeyPem);
  assert.equal(res.valid, false);
  assert.equal(res.reason, "invalid_signature");
});

test("tampered amountUsd ('0.00' -> '0.02') is rejected", () => {
  const signed = signReceipt(
    {
      receiptId: "rcpt_amt",
      decision: "HOLD_REFUND",
      reason: "upstream_http_500",
      amountUsd: "0.00",
    },
    kp1.privateKeyPem,
    kp1.keyId
  );

  const tampered: ReceiptEnvelope = {
    payload: { ...signed.payload, amountUsd: "0.02" },
    signature: signed.signature,
  };

  const res = verifyReceipt(tampered, kp1.publicKeyPem);
  assert.equal(res.valid, false);
  assert.equal(res.reason, "invalid_signature");
});

test("wrong public key is rejected", () => {
  const signed = signReceipt(
    {
      receiptId: "rcpt_wrong_key",
      decision: "RELEASE",
      reason: "ok",
      amountUsd: "0.02",
    },
    kp1.privateKeyPem,
    kp1.keyId
  );

  const res = verifyReceipt(signed.token, kp2.publicKeyPem);
  assert.equal(res.valid, false);
  assert.equal(res.reason, "invalid_signature");
});

test("corrupted base64url tokens are rejected cleanly without throwing", () => {
  assert.equal(verifyReceipt("", kp1.publicKeyPem).valid, false);
  assert.equal(verifyReceipt("not!valid!base64url***", kp1.publicKeyPem).valid, false);
  assert.equal(
    verifyReceipt(Buffer.from("{truncated", "utf8").toString("base64url"), kp1.publicKeyPem).valid,
    false
  );
  assert.equal(
    verifyReceipt(Buffer.from("{}", "utf8").toString("base64url"), kp1.publicKeyPem).valid,
    false
  );
});

test("expectedResponseBody SHA-256 mismatch is rejected", () => {
  const signed = signReceipt(
    {
      receiptId: "rcpt_body",
      decision: "RELEASE",
      reason: "ok",
      amountUsd: "0.02",
      responseSha256: sha256Hex(sampleBody),
    },
    kp1.privateKeyPem,
    kp1.keyId
  );

  const mismatch = verifyReceipt(signed.token, kp1.publicKeyPem, {
    expectedResponseBody: JSON.stringify({ symbol: "BTC", priceUsd: 1 }),
  });
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.reason, "response_body_hash_mismatch");

  const missingHashSigned = signReceipt(
    {
      receiptId: "rcpt_no_hash",
      decision: "RELEASE",
      reason: "ok",
      amountUsd: "0.02",
    },
    kp1.privateKeyPem,
    kp1.keyId
  );
  const missingHashRes = verifyReceipt(missingHashSigned.token, kp1.publicKeyPem, {
    expectedResponseBody: sampleBody,
  });
  assert.equal(missingHashRes.valid, false);
  assert.equal(missingHashRes.reason, "missing_response_sha256");
});

test("maxAgeMs expiration check accepts fresh receipts and rejects expired or far-future ones", () => {
  const baseMs = Date.parse("2026-12-23T12:00:00.000Z");
  const signed = signReceipt(
    {
      receiptId: "rcpt_ttl",
      decision: "RELEASE",
      reason: "ok",
      amountUsd: "0.02",
      issuedAt: new Date(baseMs).toISOString(),
    },
    kp1.privateKeyPem,
    kp1.keyId
  );

  const fresh = verifyReceipt(signed.token, kp1.publicKeyPem, {
    maxAgeMs: 60_000,
    nowMs: baseMs + 30_000,
  });
  assert.equal(fresh.valid, true);

  const expired = verifyReceipt(signed.token, kp1.publicKeyPem, {
    maxAgeMs: 60_000,
    nowMs: baseMs + 60_001,
  });
  assert.equal(expired.valid, false);
  assert.equal(expired.reason, "receipt_expired");

  const future = verifyReceipt(signed.token, kp1.publicKeyPem, {
    maxAgeMs: 60_000,
    nowMs: baseMs - 120_000,
  });
  assert.equal(future.valid, false);
  assert.equal(future.reason, "receipt_issued_in_future");
});

console.log(`\nReceipt engine tests: ${passed}/${passed} passed, 0 failed.`);

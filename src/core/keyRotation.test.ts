import assert from "node:assert/strict";
import { ReceiptKeyRing } from "./keyRotation.js";
import { generateReceiptKeyPair, signReceipt } from "./receipts.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error(err);
  }
}

console.log("\n[Step 69] Multi-Key Ed25519 Key Rotation Tests");

test("Signing uses activeKey and verifies cleanly before and after rotation", () => {
  const ring = new ReceiptKeyRing();
  const key1Id = ring.getActiveKeyId();

  const receipt1 = ring.sign({
    receiptId: "rcpt_rot_1",
    decision: "RELEASE",
    reason: "verified_json",
    amountUsd: "0.02",
  });
  assert.equal(receipt1.payload.keyId, key1Id);
  assert.equal(ring.verify(receipt1.token).valid, true);

  // Rotate to key 2
  const rot = ring.rotate();
  assert.equal(rot.previousKeyId, key1Id);
  assert.notEqual(rot.activeKeyId, key1Id);
  assert.deepEqual(ring.getRetiringKeyIds(), [key1Id]);

  // New receipts are signed with key 2
  const receipt2 = ring.sign({
    receiptId: "rcpt_rot_2",
    decision: "HOLD_REFUND",
    reason: "http_500",
    amountUsd: "0.05",
  });
  assert.equal(receipt2.payload.keyId, rot.activeKeyId);

  // BOTH old (retiring) and new (active) receipts verify seamlessly
  const v1 = ring.verify(receipt1.token);
  assert.equal(v1.valid, true);
  assert.equal(v1.payload?.receiptId, "rcpt_rot_1");

  const v2 = ring.verify(receipt2.token);
  assert.equal(v2.valid, true);
  assert.equal(v2.payload?.receiptId, "rcpt_rot_2");
});

test("Revoking a retiring key immediately rejects receipts signed by it with 'key_revoked'", () => {
  const ring = new ReceiptKeyRing();
  const key1Id = ring.getActiveKeyId();
  const oldReceipt = ring.sign({
    receiptId: "rcpt_rev_1",
    decision: "RELEASE",
    reason: "ok",
    amountUsd: "0.01",
  });

  ring.rotate();
  assert.equal(ring.verify(oldReceipt.token).valid, true);

  ring.revoke(key1Id);
  const afterRevoke = ring.verify(oldReceipt.token);
  assert.equal(afterRevoke.valid, false);
  assert.equal(afterRevoke.reason, "key_revoked");
  assert.equal(ring.getRetiringKeyIds().includes(key1Id), false);
});

test("Revoking the active key auto-rotates to a fresh active key and blocks compromised receipts", () => {
  const ring = new ReceiptKeyRing();
  const compromisedKeyId = ring.getActiveKeyId();
  const compromisedReceipt = ring.sign({
    receiptId: "rcpt_comp_1",
    decision: "RELEASE",
    reason: "ok",
    amountUsd: "0.10",
  });

  const rev = ring.revoke(compromisedKeyId);
  assert.equal(rev.revokedKeyId, compromisedKeyId);
  assert.ok(rev.rotatedToKeyId && rev.rotatedToKeyId !== compromisedKeyId);
  assert.equal(ring.getActiveKeyId(), rev.rotatedToKeyId);

  const checkCompromised = ring.verify(compromisedReceipt.token);
  assert.equal(checkCompromised.valid, false);
  assert.equal(checkCompromised.reason, "key_revoked");

  const freshReceipt = ring.sign({
    receiptId: "rcpt_fresh_1",
    decision: "RELEASE",
    reason: "ok",
    amountUsd: "0.10",
  });
  assert.equal(ring.verify(freshReceipt.token).valid, true);
});

test("Unknown keyId is rejected with 'unknown_key'", () => {
  const ring = new ReceiptKeyRing();
  const outsider = generateReceiptKeyPair();
  const forged = signReceipt(
    {
      receiptId: "rcpt_unknown_1",
      decision: "RELEASE",
      reason: "ok",
      amountUsd: "9.99",
    },
    outsider.privateKeyPem,
    outsider.keyId
  );

  const check = ring.verify(forged.token);
  assert.equal(check.valid, false);
  assert.equal(check.reason, "unknown_key");
});

test("exportPublicKeySet outputs clean JWKS-style set with active + retiring keys and excludes revoked", () => {
  const ring = new ReceiptKeyRing();
  const k1 = ring.getActiveKeyId();
  const { activeKeyId: k2 } = ring.rotate();
  const { activeKeyId: k3 } = ring.rotate();
  ring.revoke(k1);

  const jwks = ring.exportPublicKeySet();
  assert.equal(jwks.activeKeyId, k3);
  assert.equal(jwks.keys.length, 2);

  const activeEntry = jwks.keys.find((k) => k.keyId === k3);
  const retiringEntry = jwks.keys.find((k) => k.keyId === k2);
  const revokedEntry = jwks.keys.find((k) => k.keyId === k1);

  assert.equal(activeEntry?.status, "active");
  assert.equal(activeEntry?.algorithm, "Ed25519");
  assert.ok(activeEntry?.publicKeyPem.includes("BEGIN PUBLIC KEY"));

  assert.equal(retiringEntry?.status, "retiring");
  assert.equal(retiringEntry?.algorithm, "Ed25519");
  assert.equal(revokedEntry, undefined);
});

test("Pruned retiring key becomes unknown_key cleanly", () => {
  const ring = new ReceiptKeyRing();
  const k1 = ring.getActiveKeyId();
  const r1 = ring.sign({
    receiptId: "rcpt_prune_1",
    decision: "RELEASE",
    reason: "ok",
    amountUsd: "0.02",
  });
  ring.rotate();
  assert.equal(ring.pruneRetiringKey(k1), true);
  const check = ring.verify(r1.token);
  assert.equal(check.valid, false);
  assert.equal(check.reason, "unknown_key");
});

console.log(`\nKey rotation tests complete: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

/**
 * PayProof Multi-Key Ed25519 Key Ring & Zero-Downtime Rotation (Step 69)
 *
 * Built directly on src/core/receipts.ts. Supports:
 * - One active signing keypair
 * - Zero or more retiring keys (read-only verification during grace period)
 * - Explicit revocation list rejecting compromised keys with "key_revoked"
 * - JWKS-style public key set export for offline verifiers & /v1/public-key
 */

import {
  generateReceiptKeyPair,
  signReceipt,
  verifyReceipt,
  type ReceiptEnvelope,
  type ReceiptKeyPair,
  type SignableReceiptInput,
  type SignedReceipt,
  type VerifyReceiptOptions,
  type VerifyReceiptResult,
} from "./receipts.js";

export interface PublicKeyEntry {
  keyId: string;
  algorithm: "Ed25519";
  status: "active" | "retiring";
  publicKeyPem: string;
}

export interface PublicKeySet {
  activeKeyId: string;
  keys: PublicKeyEntry[];
}

export interface ReceiptKeyRingOptions {
  activeKey?: ReceiptKeyPair;
  retiringKeys?: ReceiptKeyPair[];
  revokedKeyIds?: string[];
}

function extractKeyIdFromTokenOrEnvelope(
  tokenOrEnvelope: string | ReceiptEnvelope
): { ok: true; keyId: string } | { ok: false; reason: string } {
  if (typeof tokenOrEnvelope === "string") {
    const trimmed = tokenOrEnvelope.trim();
    if (!trimmed) return { ok: false, reason: "empty_token" };
    let parsed: unknown;
    try {
      const raw = Buffer.from(trimmed, "base64url").toString("utf8");
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, reason: "corrupted_token_json" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, reason: "invalid_token_structure" };
    }
    const payload = (parsed as Record<string, unknown>).payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { ok: false, reason: "missing_payload_or_signature" };
    }
    const keyId = (payload as Record<string, unknown>).keyId;
    if (typeof keyId !== "string" || !keyId.trim()) {
      return { ok: false, reason: "missing_key_id" };
    }
    return { ok: true, keyId: keyId.trim() };
  }

  if (
    tokenOrEnvelope &&
    typeof tokenOrEnvelope === "object" &&
    tokenOrEnvelope.payload &&
    typeof tokenOrEnvelope.payload === "object" &&
    typeof tokenOrEnvelope.payload.keyId === "string" &&
    tokenOrEnvelope.payload.keyId.trim().length > 0
  ) {
    return { ok: true, keyId: tokenOrEnvelope.payload.keyId.trim() };
  }

  return { ok: false, reason: "missing_key_id" };
}

export class ReceiptKeyRing {
  private activeKey: ReceiptKeyPair;
  private readonly retiringKeys: Map<string, ReceiptKeyPair> = new Map();
  private readonly revokedKeyIds: Set<string> = new Set();

  constructor(options: ReceiptKeyRingOptions = {}) {
    this.activeKey = options.activeKey ?? generateReceiptKeyPair();
    if (options.revokedKeyIds) {
      for (const id of options.revokedKeyIds) {
        if (id && id !== this.activeKey.keyId) {
          this.revokedKeyIds.add(id);
        }
      }
    }
    if (options.retiringKeys) {
      for (const kp of options.retiringKeys) {
        if (
          kp.keyId !== this.activeKey.keyId &&
          !this.revokedKeyIds.has(kp.keyId)
        ) {
          this.retiringKeys.set(kp.keyId, kp);
        }
      }
    }
  }

  getActiveKeyId(): string {
    return this.activeKey.keyId;
  }

  getRetiringKeyIds(): string[] {
    return Array.from(this.retiringKeys.keys());
  }

  getRevokedKeyIds(): string[] {
    return Array.from(this.revokedKeyIds.values());
  }

  sign(payload: SignableReceiptInput): SignedReceipt {
    return signReceipt(payload, this.activeKey.privateKeyPem, this.activeKey.keyId);
  }

  verify(
    tokenOrEnvelope: string | ReceiptEnvelope,
    options: VerifyReceiptOptions = {}
  ): VerifyReceiptResult {
    const extracted = extractKeyIdFromTokenOrEnvelope(tokenOrEnvelope);
    if (!extracted.ok) {
      return { valid: false, reason: extracted.reason };
    }

    const keyId = extracted.keyId;

    if (this.revokedKeyIds.has(keyId)) {
      return { valid: false, reason: "key_revoked" };
    }

    const matchedKey =
      keyId === this.activeKey.keyId
        ? this.activeKey
        : this.retiringKeys.get(keyId);

    if (!matchedKey) {
      return { valid: false, reason: "unknown_key" };
    }

    return verifyReceipt(tokenOrEnvelope, matchedKey.publicKeyPem, {
      ...options,
      expectedKeyId: options.expectedKeyId ?? matchedKey.keyId,
    });
  }

  rotate(newKeyPair?: ReceiptKeyPair): {
    previousKeyId: string;
    activeKeyId: string;
  } {
    const next = newKeyPair ?? generateReceiptKeyPair();
    if (this.revokedKeyIds.has(next.keyId)) {
      throw new Error(`Cannot promote revoked key to active: ${next.keyId}`);
    }
    if (next.keyId === this.activeKey.keyId) {
      throw new Error(`New keyId must differ from current activeKeyId: ${next.keyId}`);
    }

    const previous = this.activeKey;
    this.retiringKeys.set(previous.keyId, previous);
    this.retiringKeys.delete(next.keyId);
    this.activeKey = next;

    return {
      previousKeyId: previous.keyId,
      activeKeyId: next.keyId,
    };
  }

  revoke(keyId: string): { revokedKeyId: string; rotatedToKeyId?: string } {
    if (keyId === this.activeKey.keyId) {
      const replacement = generateReceiptKeyPair();
      this.activeKey = replacement;
      this.retiringKeys.delete(keyId);
      this.revokedKeyIds.add(keyId);
      return { revokedKeyId: keyId, rotatedToKeyId: replacement.keyId };
    }

    this.retiringKeys.delete(keyId);
    this.revokedKeyIds.add(keyId);
    return { revokedKeyId: keyId };
  }

  pruneRetiringKey(keyId: string): boolean {
    return this.retiringKeys.delete(keyId);
  }

  exportPublicKeySet(): PublicKeySet {
    const keys: PublicKeyEntry[] = [
      {
        keyId: this.activeKey.keyId,
        algorithm: "Ed25519",
        status: "active",
        publicKeyPem: this.activeKey.publicKeyPem,
      },
    ];

    for (const kp of this.retiringKeys.values()) {
      keys.push({
        keyId: kp.keyId,
        algorithm: "Ed25519",
        status: "retiring",
        publicKeyPem: kp.publicKeyPem,
      });
    }

    return {
      activeKeyId: this.activeKey.keyId,
      keys,
    };
  }
}

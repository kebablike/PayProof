/**
 * PayProof Ed25519 Cryptographic Receipt Engine (Step 56)
 *
 * Zero-dependency cryptographic receipts using Node's built-in node:crypto.
 * Every payment verification decision (RELEASE or HOLD_REFUND) can be signed
 * with an Ed25519 private key over canonical JSON and verified offline by any
 * agent, buyer, or auditor using only the public key.
 */

import crypto, { type KeyObject } from "node:crypto";

export type ReceiptDecision = "RELEASE" | "HOLD_REFUND";

export interface ReceiptKeyPair {
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
}

export interface ReceiptPayload {
  version: "1";
  receiptId: string;
  keyId: string;
  issuedAt: string;
  decision: ReceiptDecision;
  reason: string;
  amountUsd: string;
  service?: string;
  resource?: string;
  upstreamStatus?: number;
  responseSha256?: string;
  txHash?: string;
  idempotencyKey?: string;
  [extra: string]: unknown;
}

export interface SignableReceiptInput {
  version?: "1";
  receiptId: string;
  keyId?: string;
  issuedAt?: string;
  decision: ReceiptDecision;
  reason: string;
  amountUsd: string;
  service?: string;
  resource?: string;
  upstreamStatus?: number;
  responseSha256?: string;
  txHash?: string;
  idempotencyKey?: string;
  [extra: string]: unknown;
}

export interface ReceiptEnvelope {
  payload: ReceiptPayload;
  signature: string;
}

export interface SignedReceipt extends ReceiptEnvelope {
  token: string;
}

export interface VerifyReceiptOptions {
  /** Maximum allowed age of the receipt in milliseconds based on payload.issuedAt. */
  maxAgeMs?: number;
  /** Optional clock override in epoch ms (primarily for deterministic testing). */
  nowMs?: number;
  /** Optional raw upstream response body whose SHA-256 must match payload.responseSha256. */
  expectedResponseBody?: string | Buffer | Uint8Array;
  /** Optional expected keyId that must match payload.keyId. */
  expectedKeyId?: string;
}

export interface VerifyReceiptResult {
  valid: boolean;
  reason?: string;
  payload?: ReceiptPayload;
}

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_FUTURE_SKEW_MS = 60_000;

/**
 * Computes lowercase hex-encoded SHA-256 digest of a string or byte buffer.
 */
export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

/**
 * Generates a fresh Ed25519 key pair in SPKI/PKCS8 PEM format along with a
 * deterministic keyId derived from the public key's SHA-256 fingerprint.
 */
export function generateReceiptKeyPair(): ReceiptKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const keyId = `ppk_${sha256Hex(publicKey).slice(0, 16)}`;
  return {
    keyId,
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

/**
 * Deterministic canonical JSON serializer:
 * - Object keys are sorted lexicographically by UTF-16 code unit order
 * - Nested objects and arrays are canonicalized recursively
 * - Properties with undefined/function/symbol values are omitted (matching JSON.stringify)
 * - -0 is normalized to 0; non-finite numbers become null
 * - Circular references throw a TypeError
 */
export function canonicalizeJson(value: unknown): string {
  const seen = new Set<object>();

  function serialize(val: unknown): string | undefined {
    if (val === null) return "null";

    const t = typeof val;
    if (t === "boolean") return val ? "true" : "false";
    if (t === "number") {
      if (!Number.isFinite(val)) return "null";
      return Object.is(val, -0) ? "0" : String(val);
    }
    if (t === "string") return JSON.stringify(val);
    if (t === "undefined" || t === "function" || t === "symbol") return undefined;
    if (t === "bigint") {
      throw new TypeError("Cannot canonicalize BigInt value");
    }

    if (typeof val === "object") {
      const obj = val as Record<string, unknown>;
      if (typeof obj.toJSON === "function") {
        return serialize((obj.toJSON as () => unknown)());
      }

      if (seen.has(obj)) {
        throw new TypeError("Cannot canonicalize circular structure");
      }
      seen.add(obj);

      try {
        if (Array.isArray(obj)) {
          const items = obj.map((item) => {
            const s = serialize(item);
            return s === undefined ? "null" : s;
          });
          return `[${items.join(",")}]`;
        }

        const keys = Object.keys(obj).sort();
        const parts: string[] = [];
        for (const key of keys) {
          const s = serialize(obj[key]);
          if (s !== undefined) {
            parts.push(`${JSON.stringify(key)}:${s}`);
          }
        }
        return `{${parts.join(",")}}`;
      } finally {
        seen.delete(obj);
      }
    }

    return undefined;
  }

  const out = serialize(value);
  return out === undefined ? "null" : out;
}

/**
 * Signs a PayProof receipt payload using an Ed25519 private key.
 * Returns { payload, signature, token } where token is base64url(canonical({ payload, signature })).
 */
export function signReceipt(
  payload: SignableReceiptInput,
  privateKeyPem: string | KeyObject,
  keyId: string
): SignedReceipt {
  if (!keyId || typeof keyId !== "string" || keyId.trim().length === 0) {
    throw new Error("keyId is required to sign a receipt");
  }

  const normalizedPayload: ReceiptPayload = {
    ...payload,
    version: payload.version ?? "1",
    keyId: keyId.trim(),
    issuedAt: payload.issuedAt ?? new Date().toISOString(),
  };

  const canonicalPayload = canonicalizeJson(normalizedPayload);
  const signatureBytes = crypto.sign(
    null,
    Buffer.from(canonicalPayload, "utf8"),
    privateKeyPem
  );
  const signature = signatureBytes.toString("base64url");

  const envelope: ReceiptEnvelope = {
    payload: normalizedPayload,
    signature,
  };
  const token = Buffer.from(canonicalizeJson(envelope), "utf8").toString("base64url");

  return {
    payload: normalizedPayload,
    signature,
    token,
  };
}

function decodeToken(token: string): { ok: true; envelope: ReceiptEnvelope } | { ok: false; reason: string } {
  const trimmed = token.trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) {
    return { ok: false, reason: "invalid_base64url_token" };
  }

  let decodedText: string;
  try {
    const raw = Buffer.from(trimmed, "base64url");
    // Ensure round-trip base64url canonicality isn't silently truncating garbage
    if (raw.length === 0) {
      return { ok: false, reason: "empty_token" };
    }
    decodedText = raw.toString("utf8");
  } catch {
    return { ok: false, reason: "invalid_base64url_token" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedText);
  } catch {
    return { ok: false, reason: "corrupted_token_json" };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "invalid_token_structure" };
  }

  const rec = parsed as Record<string, unknown>;
  if (
    rec.payload === null ||
    typeof rec.payload !== "object" ||
    Array.isArray(rec.payload) ||
    typeof rec.signature !== "string" ||
    rec.signature.length === 0
  ) {
    return { ok: false, reason: "missing_payload_or_signature" };
  }

  return {
    ok: true,
    envelope: {
      payload: rec.payload as ReceiptPayload,
      signature: rec.signature,
    },
  };
}

/**
 * Verifies an Ed25519-signed receipt token or envelope against a public key.
 * Optionally enforces keyId match, maxAgeMs expiration, and SHA-256 body binding.
 */
export function verifyReceipt(
  tokenOrEnvelope: string | ReceiptEnvelope,
  publicKeyPem: string | KeyObject,
  options: VerifyReceiptOptions = {}
): VerifyReceiptResult {
  let envelope: ReceiptEnvelope;

  if (typeof tokenOrEnvelope === "string") {
    const decoded = decodeToken(tokenOrEnvelope);
    if (!decoded.ok) {
      return { valid: false, reason: decoded.reason };
    }
    envelope = decoded.envelope;
  } else if (
    tokenOrEnvelope !== null &&
    typeof tokenOrEnvelope === "object" &&
    tokenOrEnvelope.payload !== null &&
    typeof tokenOrEnvelope.payload === "object" &&
    !Array.isArray(tokenOrEnvelope.payload) &&
    typeof tokenOrEnvelope.signature === "string" &&
    tokenOrEnvelope.signature.length > 0
  ) {
    envelope = tokenOrEnvelope;
  } else {
    return { valid: false, reason: "invalid_receipt_envelope" };
  }

  const { payload, signature } = envelope;

  if (!BASE64URL_RE.test(signature)) {
    return { valid: false, reason: "invalid_signature_encoding" };
  }

  if (options.expectedKeyId && payload.keyId !== options.expectedKeyId) {
    return { valid: false, reason: "key_id_mismatch" };
  }

  let canonicalPayload: string;
  try {
    canonicalPayload = canonicalizeJson(payload);
  } catch {
    return { valid: false, reason: "non_canonicalizable_payload" };
  }

  let pubKey: KeyObject;
  try {
    pubKey =
      typeof publicKeyPem === "string"
        ? crypto.createPublicKey(publicKeyPem)
        : publicKeyPem;
  } catch {
    return { valid: false, reason: "invalid_public_key" };
  }

  const sigBytes = Buffer.from(signature, "base64url");
  // Ed25519 signatures are always 64 bytes
  if (sigBytes.length !== 64) {
    return { valid: false, reason: "invalid_signature" };
  }

  let signatureValid = false;
  try {
    signatureValid = crypto.verify(
      null,
      Buffer.from(canonicalPayload, "utf8"),
      pubKey,
      sigBytes
    );
  } catch {
    return { valid: false, reason: "invalid_signature" };
  }

  if (!signatureValid) {
    return { valid: false, reason: "invalid_signature" };
  }

  if (options.maxAgeMs !== undefined) {
    if (typeof payload.issuedAt !== "string") {
      return { valid: false, reason: "missing_issued_at" };
    }
    const issuedMs = Date.parse(payload.issuedAt);
    if (!Number.isFinite(issuedMs)) {
      return { valid: false, reason: "invalid_issued_at" };
    }
    const nowMs = options.nowMs ?? Date.now();
    const ageMs = nowMs - issuedMs;
    if (ageMs > options.maxAgeMs) {
      return { valid: false, reason: "receipt_expired" };
    }
    if (ageMs < -MAX_FUTURE_SKEW_MS) {
      return { valid: false, reason: "receipt_issued_in_future" };
    }
  }

  if (options.expectedResponseBody !== undefined) {
    if (typeof payload.responseSha256 !== "string" || payload.responseSha256.length === 0) {
      return { valid: false, reason: "missing_response_sha256" };
    }
    const expectedHash = sha256Hex(options.expectedResponseBody);
    const a = Buffer.from(payload.responseSha256.toLowerCase(), "utf8");
    const b = Buffer.from(expectedHash.toLowerCase(), "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: "response_body_hash_mismatch" };
    }
  }

  return {
    valid: true,
    payload,
  };
}

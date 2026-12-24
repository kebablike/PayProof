#!/usr/bin/env node
/**
 * PayProof Zero-Dependency CLI (Step 58)
 *
 * Commands:
 *   payproof probe <url> [--require-key k1,k2] [--min-bytes N] [--reject-empty-arrays] [--gateway <url>] [--json]
 *   payproof call <url> [--payment test] [--method GET] [--idempotency-key <key>] [--json]
 *   payproof verify-receipt <base64url-token> [--pubkey <path-or-url>] [--gateway <url>] [--body <text>] [--max-age-ms N] [--json]
 *   payproof status [--gateway <url>] [--json]
 *   payproof --help | --version
 *
 * Exit codes:
 *   0 — Success / RELEASE / VALID
 *   2 — HOLD_REFUND / INVALID receipt
 *   1 — CLI usage error, network error, or server error
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_GATEWAY = (
  process.env.PAYPROOF_GATEWAY_URL ||
  process.env.PAYPROOF_SANDBOX_URL ||
  "https://payproof-sandbox.vercel.app"
).replace(/\/+$/, "");

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_FUTURE_SKEW_MS = 60_000;

async function readVersion() {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(dir, "..", "package.json");
    const raw = await fs.readFile(pkgPath, "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed.version === "string" ? parsed.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function printHelp() {
  console.log(`PayProof CLI — Response-verified x402 micropayments for AI agents

Usage:
  payproof probe <url> [options]
  payproof call <url> [options]
  payproof verify-receipt <base64url-token> [options]
  payproof verify-payload --status <N> --body <string> [options]
  payproof status [options]
  payproof --help | --version

Commands:
  probe <url>                    Probe a URL via /v1/sandbox/probe
    --require-key <k1,k2>        Comma-separated required JSON keys (repeatable)
    --min-bytes <N>              Minimum response body size in bytes
    --reject-empty-arrays        Reject responses containing empty arrays
    --gateway <url>              Override PayProof gateway URL (or PAYPROOF_GATEWAY_URL)
    --json                       Print raw JSON output

  call <url>                     Call a PayProof-protected endpoint
    --payment <value>            Send X-Payment header (e.g. --payment test)
    --method <METHOD>            HTTP method (default: GET)
    --idempotency-key <key>      Send X-PayProof-Idempotency-Key header
    --json                       Print raw JSON output

  verify-receipt <token>         Verify an Ed25519 receipt token locally or via gateway
    --pubkey <path-or-url>       PEM file path or HTTPS URL serving public key
    --gateway <url>              Verify remotely via POST <gateway>/v1/receipts/verify
    --body <text>                Verify payload.responseSha256 against expected response body
    --max-age-ms <N>             Reject receipts older than N milliseconds
    --json                       Print raw JSON output

  verify-payload                 Verify a raw HTTP status + body via POST /v1/verify
    --status <N>                 HTTP status code (e.g. 200, 500)
    --body <string>              Raw response body string
    --preset <name>              Optional policy preset (json-non-empty, price-feed, llm-completion, search-results)
    --content-type <ct>          Optional Content-Type (default: application/json)
    --gateway <url>              Override PayProof gateway URL
    --json                       Print raw JSON output

  status                         Check PayProof gateway health (/v1/status)
    --gateway <url>              Override PayProof gateway URL
    --json                       Print raw JSON output

Exit codes:
  0  RELEASE / VALID / healthy
  2  HOLD_REFUND / INVALID receipt
  1  Usage, network, or HTTP error
`);
}

function parseArgs(argv) {
  const positionals = [];
  const flags = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        const key = arg.slice(2, eqIdx);
        const val = arg.slice(eqIdx + 1);
        pushFlag(flags, key, val);
      } else {
        const key = arg.slice(2);
        const booleanFlags = new Set([
          "help",
          "version",
          "json",
          "reject-empty-arrays",
        ]);
        if (booleanFlags.has(key)) {
          flags[key] = true;
        } else {
          if (i + 1 >= argv.length) {
            throw new Error(`Missing value for --${key}`);
          }
          pushFlag(flags, key, argv[++i]);
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, flags };
}

function pushFlag(flags, key, val) {
  if (key === "require-key") {
    if (!Array.isArray(flags[key])) flags[key] = [];
    for (const part of val.split(",")) {
      const trimmed = part.trim();
      if (trimmed) flags[key].push(trimmed);
    }
  } else {
    flags[key] = val;
  }
}

function canonicalizeJson(value) {
  const seen = new Set();
  function serialize(val) {
    if (val === null) return "null";
    const t = typeof val;
    if (t === "boolean") return val ? "true" : "false";
    if (t === "number") {
      if (!Number.isFinite(val)) return "null";
      return Object.is(val, -0) ? "0" : String(val);
    }
    if (t === "string") return JSON.stringify(val);
    if (t === "undefined" || t === "function" || t === "symbol") return undefined;
    if (typeof val === "object") {
      if (typeof val.toJSON === "function") return serialize(val.toJSON());
      if (seen.has(val)) throw new TypeError("Circular structure");
      seen.add(val);
      try {
        if (Array.isArray(val)) {
          return "[" + val.map((item) => serialize(item) ?? "null").join(",") + "]";
        }
        const keys = Object.keys(val).sort();
        const parts = [];
        for (const k of keys) {
          const s = serialize(val[k]);
          if (s !== undefined) parts.push(`${JSON.stringify(k)}:${s}`);
        }
        return "{" + parts.join(",") + "}";
      } finally {
        seen.delete(val);
      }
    }
    return undefined;
  }
  return serialize(value) ?? "null";
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function verifyReceiptLocal(token, publicKeyPem, options = {}) {
  const trimmed = String(token || "").trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) {
    return { valid: false, reason: "invalid_base64url_token" };
  }

  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(trimmed, "base64url").toString("utf8"));
  } catch {
    return { valid: false, reason: "corrupted_token_json" };
  }

  if (
    !parsed ||
    typeof parsed !== "object" ||
    !parsed.payload ||
    typeof parsed.payload !== "object" ||
    Array.isArray(parsed.payload) ||
    typeof parsed.signature !== "string" ||
    !BASE64URL_RE.test(parsed.signature)
  ) {
    return { valid: false, reason: "missing_payload_or_signature" };
  }

  let pubKey;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
  } catch {
    return { valid: false, reason: "invalid_public_key" };
  }

  const sigBytes = Buffer.from(parsed.signature, "base64url");
  if (sigBytes.length !== 64) {
    return { valid: false, reason: "invalid_signature" };
  }

  const canonical = canonicalizeJson(parsed.payload);
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(canonical, "utf8"), pubKey, sigBytes);
  } catch {
    return { valid: false, reason: "invalid_signature" };
  }
  if (!ok) {
    return { valid: false, reason: "invalid_signature" };
  }

  if (options.maxAgeMs !== undefined) {
    const issuedMs = Date.parse(parsed.payload.issuedAt);
    if (!Number.isFinite(issuedMs)) {
      return { valid: false, reason: "invalid_issued_at" };
    }
    const ageMs = Date.now() - issuedMs;
    if (ageMs > options.maxAgeMs) {
      return { valid: false, reason: "receipt_expired" };
    }
    if (ageMs < -MAX_FUTURE_SKEW_MS) {
      return { valid: false, reason: "receipt_issued_in_future" };
    }
  }

  if (options.expectedBody !== undefined) {
    const expectedHash = sha256Hex(options.expectedBody);
    const actual = parsed.payload.responseSha256;
    if (typeof actual !== "string" || actual.length === 0) {
      return { valid: false, reason: "missing_response_sha256" };
    }
    const a = Buffer.from(actual.toLowerCase(), "utf8");
    const b = Buffer.from(expectedHash.toLowerCase(), "utf8");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false, reason: "response_body_hash_mismatch" };
    }
  }

  return { valid: true, payload: parsed.payload };
}

async function loadPublicKey(source) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) {
      throw new Error(`Failed to fetch public key from ${source} (HTTP ${res.status})`);
    }
    const text = await res.text();
    // Live /v1/public-key returns JSON { keyId, algorithm, publicKeyPem, ... }; parse JSON first,
    // because that JSON text itself contains "BEGIN PUBLIC KEY" inside a string.
    try {
      const json = JSON.parse(text);
      const pem = json.publicKeyPem || json.publicKey || json.pem;
      if (typeof pem === "string" && pem.includes("BEGIN PUBLIC KEY")) return pem;
    } catch {
      // fall through
    }
    if (text.includes("BEGIN PUBLIC KEY")) return text;
    throw new Error(`URL ${source} did not return a valid PEM public key`);
  }
  return await fs.readFile(source, "utf8");
}

function getGateway(flags) {
  return String(flags.gateway || DEFAULT_GATEWAY).replace(/\/+$/, "");
}

async function cmdProbe(positionals, flags) {
  const targetUrl = positionals[0];
  if (!targetUrl) {
    console.error("Error: payproof probe requires a <url> argument.");
    return 1;
  }

  const gateway = getGateway(flags);
  const rules = {};
  if (Array.isArray(flags["require-key"]) && flags["require-key"].length > 0) {
    rules.requireKeys = flags["require-key"];
  }
  if (flags["min-bytes"] !== undefined) {
    const n = Number(flags["min-bytes"]);
    if (!Number.isFinite(n) || n < 0) {
      console.error(`Error: --min-bytes must be a non-negative number, got "${flags["min-bytes"]}".`);
      return 1;
    }
    rules.minBodyBytes = n;
  }
  if (flags["reject-empty-arrays"]) {
    rules.rejectEmptyArrays = true;
  }

  const body = { url: targetUrl };
  if (Object.keys(rules).length > 0) {
    body.rules = rules;
  }

  const started = Date.now();
  let res;
  try {
    res = await fetch(`${gateway}/v1/sandbox/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch (err) {
    console.error(`Error: failed to reach gateway ${gateway}: ${err.message}`);
    return 1;
  }
  const latencyMs = Date.now() - started;

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    console.error(`Error: gateway returned non-JSON response (HTTP ${res.status}).`);
    return 1;
  }

  if (res.status >= 500 || (res.status >= 400 && !data.decision)) {
    console.error(`Error: probe failed (HTTP ${res.status}): ${data.error || data.reason || text}`);
    return 1;
  }

  const decision = String(data.decision || res.headers.get("x-payproof-decision") || "UNKNOWN").toUpperCase();
  const reason = data.reason || res.headers.get("x-payproof-reason") || "unknown";

  if (flags.json) {
    console.log(JSON.stringify({ ...data, decision, reason, latencyMs }, null, 2));
  } else {
    console.log(`Decision: ${decision}`);
    console.log(`Reason:   ${reason}`);
    console.log(`Target:   ${targetUrl}`);
    if (data.upstreamStatus !== undefined) {
      console.log(`Upstream: HTTP ${data.upstreamStatus}`);
    }
    console.log(`Latency:  ${latencyMs} ms`);
  }

  if (decision === "RELEASE") return 0;
  if (decision === "HOLD_REFUND") return 2;
  return 1;
}

function extractReceiptId(token) {
  const trimmed = String(token || "").trim();
  if (!trimmed || !BASE64URL_RE.test(trimmed)) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(trimmed, "base64url").toString("utf8"));
    const id = parsed?.payload?.receiptId;
    return typeof id === "string" && id.length > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

async function cmdCall(positionals, flags) {
  const targetUrl = positionals[0];
  if (!targetUrl) {
    console.error("Error: payproof call requires a <url> argument.");
    return 1;
  }

  const method = String(flags.method || "GET").toUpperCase();
  const headers = { Accept: "application/json" };
  if (flags.payment !== undefined) {
    headers["X-Payment"] = String(flags.payment);
  }
  if (flags["idempotency-key"]) {
    headers["X-PayProof-Idempotency-Key"] = String(flags["idempotency-key"]);
  }

  const started = Date.now();
  let res;
  try {
    res = await fetch(targetUrl, { method, headers });
  } catch (err) {
    console.error(`Error: failed to call ${targetUrl}: ${err.message}`);
    return 1;
  }
  const latencyMs = Date.now() - started;

  const text = await res.text();
  const decision = (res.headers.get("x-payproof-decision") || "NONE").toUpperCase();
  const settlement = res.headers.get("x-payproof-settlement") || "NONE";
  const reason = res.headers.get("x-payproof-reason") || "";
  const receiptHeader = res.headers.get("x-payproof-receipt") || res.headers.get("payment-response") || "";
  const hasReceipt = receiptHeader.length > 0;
  const receiptId = extractReceiptId(receiptHeader) || res.headers.get("x-payproof-receipt-id") || undefined;
  const replay = (res.headers.get("x-payproof-idempotent-replay") || "").toLowerCase() === "true";

  let parsedBody = text;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    // keep raw text
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          url: targetUrl,
          httpStatus: res.status,
          decision,
          settlement,
          reason,
          hasReceipt,
          receiptId,
          replay,
          receipt: receiptHeader || undefined,
          latencyMs,
          body: parsedBody,
        },
        null,
        2
      )
    );
  } else {
    console.log(`HTTP:       ${res.status}`);
    console.log(`Decision:   ${decision}`);
    console.log(`Settlement: ${settlement}`);
    if (reason) console.log(`Reason:     ${reason}`);
    console.log(`Receipt:    ${hasReceipt ? "present" : "absent"}`);
    if (receiptId) console.log(`Receipt ID: ${receiptId}`);
    console.log(`Replay:     ${replay}`);
    console.log(`Latency:    ${latencyMs} ms`);
  }

  if (decision === "HOLD_REFUND") return 2;
  if (decision === "RELEASE") return 0;
  if (res.status >= 200 && res.status < 300) return 0;
  return 1;
}

async function cmdVerifyReceipt(positionals, flags) {
  const token = positionals[0];
  if (!token) {
    console.error("Error: payproof verify-receipt requires a <base64url-token> argument.");
    return 1;
  }

  let result;
  if (flags.pubkey) {
    let pem;
    try {
      pem = await loadPublicKey(String(flags.pubkey));
    } catch (err) {
      console.error(`Error: ${err.message}`);
      return 1;
    }

    const opts = {};
    if (flags["max-age-ms"] !== undefined) {
      const n = Number(flags["max-age-ms"]);
      if (!Number.isFinite(n) || n < 0) {
        console.error(`Error: --max-age-ms must be a non-negative number.`);
        return 1;
      }
      opts.maxAgeMs = n;
    }
    if (flags.body !== undefined) {
      opts.expectedBody = String(flags.body);
    }

    result = verifyReceiptLocal(token, pem, opts);
  } else {
    const gateway = getGateway(flags);
    let res;
    try {
      res = await fetch(`${gateway}/v1/receipts/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ receipt: token, token }),
      });
    } catch (err) {
      console.error(`Error: failed to reach gateway ${gateway}: ${err.message}`);
      return 1;
    }
    const text = await res.text();
    try {
      result = JSON.parse(text);
    } catch {
      console.error(`Error: gateway returned non-JSON response (HTTP ${res.status}).`);
      return 1;
    }
    if (res.status >= 500) {
      console.error(`Error: gateway verification error (HTTP ${res.status}).`);
      return 1;
    }
  }

  const valid = Boolean(result && result.valid);
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Receipt:  ${valid ? "VALID" : "INVALID"}`);
    if (result?.reason) console.log(`Reason:   ${result.reason}`);
    if (result?.payload) {
      const p = result.payload;
      if (p.receiptId) console.log(`ID:       ${p.receiptId}`);
      if (p.decision) console.log(`Decision: ${p.decision}`);
      if (p.amountUsd !== undefined) console.log(`Amount:   $${p.amountUsd}`);
      if (p.keyId) console.log(`Key ID:   ${p.keyId}`);
      if (p.issuedAt) console.log(`Issued:   ${p.issuedAt}`);
    }
  }

  return valid ? 0 : 2;
}

async function cmdVerifyPayload(flags) {
  if (flags.status === undefined) {
    console.error("Error: payproof verify-payload requires --status <N>.");
    return 1;
  }
  const status = Number(flags.status);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    console.error(`Error: --status must be a valid HTTP status integer (100-599), got "${flags.status}".`);
    return 1;
  }
  if (flags.body === undefined) {
    console.error("Error: payproof verify-payload requires --body <string>.");
    return 1;
  }

  const gateway = getGateway(flags);
  const payload = {
    status,
    body: String(flags.body),
    contentType: flags["content-type"] ? String(flags["content-type"]) : "application/json",
  };
  if (flags.preset) {
    payload.preset = String(flags.preset);
  }

  const started = Date.now();
  let res;
  try {
    res = await fetch(`${gateway}/v1/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    console.error(`Error: failed to reach gateway ${gateway}: ${err.message}`);
    return 1;
  }
  const latencyMs = Date.now() - started;

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    console.error(`Error: gateway returned non-JSON response (HTTP ${res.status}).`);
    return 1;
  }

  if (res.status >= 500 || (res.status >= 400 && !data.decision)) {
    console.error(`Error: verify-payload failed (HTTP ${res.status}): ${data.error || data.reason || text}`);
    return 1;
  }

  const decision = String(data.decision || res.headers.get("x-payproof-decision") || "UNKNOWN").toUpperCase();
  const reason = data.reason || res.headers.get("x-payproof-reason") || "unknown";
  const receiptId = data.receiptId || extractReceiptId(data.receipt || res.headers.get("x-payproof-receipt") || "") || undefined;

  if (flags.json) {
    console.log(JSON.stringify({ ...data, decision, reason, receiptId, latencyMs }, null, 2));
  } else {
    console.log(`Decision:   ${decision}`);
    console.log(`Reason:     ${reason}`);
    if (data.matchedPolicy || flags.preset) {
      console.log(`Policy:     ${data.matchedPolicy || flags.preset}`);
    }
    if (receiptId) console.log(`Receipt ID: ${receiptId}`);
    console.log(`Latency:    ${latencyMs} ms`);
  }

  if (decision === "RELEASE") return 0;
  if (decision === "HOLD_REFUND") return 2;
  return 1;
}

async function cmdStatus(flags) {
  const gateway = getGateway(flags);
  const started = Date.now();
  let res;
  try {
    res = await fetch(`${gateway}/v1/status`, {
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    console.error(`Error: failed to reach gateway ${gateway}: ${err.message}`);
    return 1;
  }
  const latencyMs = Date.now() - started;

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    console.error(`Error: non-JSON response from ${gateway}/v1/status (HTTP ${res.status}).`);
    return 1;
  }

  if (flags.json) {
    console.log(JSON.stringify({ ...data, httpStatus: res.status, latencyMs }, null, 2));
  } else {
    console.log(`Gateway: ${gateway}`);
    console.log(`Status:  ${data.status || (res.ok ? "ok" : "error")} (HTTP ${res.status})`);
    if (data.version) console.log(`Version: ${data.version}`);
    if (data.service) console.log(`Service: ${data.service}`);
    console.log(`Latency: ${latencyMs} ms`);
  }

  return res.ok ? 0 : 1;
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }

  const { positionals, flags } = parsed;

  if (flags.version) {
    console.log(`payproof ${await readVersion()}`);
    process.exit(0);
  }

  const cmd = positionals[0];
  if (flags.help || !cmd || cmd === "help") {
    printHelp();
    process.exit(0);
  }

  const rest = positionals.slice(1);
  let code = 1;
  if (cmd === "probe") {
    code = await cmdProbe(rest, flags);
  } else if (cmd === "call") {
    code = await cmdCall(rest, flags);
  } else if (cmd === "verify-receipt") {
    code = await cmdVerifyReceipt(rest, flags);
  } else if (cmd === "verify-payload") {
    code = await cmdVerifyPayload(flags);
  } else if (cmd === "status") {
    code = await cmdStatus(flags);
  } else {
    console.error(`Error: unknown command "${cmd}". Run "payproof --help" for usage.`);
    code = 1;
  }

  process.exit(code);
}

main().catch((err) => {
  console.error(`Fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

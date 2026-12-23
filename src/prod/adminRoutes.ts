/**
 * PayProof Production Admin & Accounting API (Step 77)
 *
 * Authenticated with X-PayProof-Admin-Token using constant-time comparison.
 * Exposes:
 *   POST /admin/keys
 *   POST /admin/keys/:keyId/rotate
 *   POST /admin/keys/:keyId/revoke
 *   GET  /admin/accounting
 *   POST /admin/signing-keys/rotate
 *   GET  /admin/export.csv
 */

import crypto from "node:crypto";
import type http from "node:http";
import type { ReceiptKeyRing } from "../core/keyRotation.js";
import type { CircuitBreakerRegistry } from "./resilience.js";
import {
  formatMicroUsd,
  type ApiKeyEnvironment,
  type PersistentLedger,
  type SettlementRecord,
} from "../storage/ledger.js";

export interface AdminRouteContext {
  ledger: PersistentLedger;
  keyRing: ReceiptKeyRing;
  adminToken?: string;
  circuitBreakers?: CircuitBreakerRegistry;
  circuitBreakerEnabled?: boolean;
}

export function verifyAdminToken(
  provided: string | string[] | undefined,
  expected: string | undefined
): boolean {
  if (!expected || expected.length === 0) return false;
  const raw = Array.isArray(provided) ? provided[0] : provided;
  if (!raw || raw.length === 0) return false;

  // Compare SHA-256 digests so timing is constant regardless of input length.
  const a = crypto.createHash("sha256").update(raw, "utf8").digest();
  const b = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(a, b);
}

/**
 * Escapes a single value according to RFC 4180.
 */
export function escapeCsvField(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return "";
  const str = String(value);
  if (
    str.includes(",") ||
    str.includes('"') ||
    str.includes("\n") ||
    str.includes("\r")
  ) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export const LEDGER_CSV_HEADERS = [
  "receipt_id",
  "api_key_id",
  "endpoint",
  "network",
  "decision",
  "gross_micro_usd",
  "gross_usd",
  "fee_rate_bps",
  "fee_micro_usd",
  "fee_usd",
  "net_seller_micro_usd",
  "net_seller_usd",
  "saved_buyer_micro_usd",
  "saved_buyer_usd",
  "tx_hash",
  "created_at",
] as const;

export function serializeSettlementsCsv(rows: SettlementRecord[]): string {
  const lines: string[] = [LEDGER_CSV_HEADERS.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.receiptId,
        r.apiKeyId,
        r.endpoint,
        r.network,
        r.decision,
        r.grossMicroUsd,
        formatMicroUsd(r.grossMicroUsd),
        r.feeRateBps,
        r.feeMicroUsd,
        formatMicroUsd(r.feeMicroUsd),
        r.netSellerMicroUsd,
        formatMicroUsd(r.netSellerMicroUsd),
        r.savedBuyerMicroUsd,
        formatMicroUsd(r.savedBuyerMicroUsd),
        r.txHash ?? "",
        r.createdAt,
      ]
        .map(escapeCsvField)
        .join(",")
    );
  }
  return lines.join("\r\n") + "\r\n";
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
  });
  res.end(payload);
}

async function readJsonBody(
  req: http.IncomingMessage,
  maxBytes = 256 * 1024
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      return { ok: false, error: "request_body_too_large" };
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return { ok: true, data: {} };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "json_body_must_be_object" };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, error: "invalid_json_body" };
  }
}

/**
 * Handles all /admin/* requests. Returns true if the request path started with /admin.
 */
export async function handleAdminRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: AdminRouteContext
): Promise<boolean> {
  const pathname = url.pathname;
  if (pathname !== "/admin" && !pathname.startsWith("/admin/")) {
    return false;
  }

  const method = (req.method ?? "GET").toUpperCase();
  const headerToken = req.headers["x-payproof-admin-token"];

  if (!verifyAdminToken(headerToken, ctx.adminToken)) {
    sendJson(res, 401, {
      error: "unauthorized",
      reason: ctx.adminToken ? "invalid_admin_token" : "admin_token_not_configured",
    });
    return true;
  }

  // GET /admin/keys
  if (method === "GET" && pathname === "/admin/keys") {
    const keys = ctx.ledger.listApiKeys();
    sendJson(res, 200, { keys });
    return true;
  }

  // GET /admin/circuits
  if (method === "GET" && pathname === "/admin/circuits") {
    sendJson(res, 200, {
      enabled: Boolean(ctx.circuitBreakerEnabled),
      circuits: ctx.circuitBreakers ? ctx.circuitBreakers.getAllStates() : [],
    });
    return true;
  }

  // POST /admin/keys
  if (method === "POST" && pathname === "/admin/keys") {
    const parsed = await readJsonBody(req);
    if (!parsed.ok) {
      sendJson(res, 400, { error: "bad_request", reason: parsed.error });
      return true;
    }

    const label = typeof parsed.data.label === "string" ? parsed.data.label.trim() : "";
    if (!label) {
      sendJson(res, 400, { error: "bad_request", reason: "label_required" });
      return true;
    }

    const envRaw = parsed.data.environment ?? "live";
    if (envRaw !== "live" && envRaw !== "sandbox") {
      sendJson(res, 400, {
        error: "bad_request",
        reason: "environment_must_be_live_or_sandbox",
      });
      return true;
    }

    const rateLimitRaw = parsed.data.rateLimitPerMin;
    let rateLimitPerMin: number | undefined;
    if (rateLimitRaw !== undefined) {
      if (
        typeof rateLimitRaw !== "number" ||
        !Number.isInteger(rateLimitRaw) ||
        rateLimitRaw <= 0
      ) {
        sendJson(res, 400, {
          error: "bad_request",
          reason: "rateLimitPerMin_must_be_positive_integer",
        });
        return true;
      }
      rateLimitPerMin = rateLimitRaw;
    }

    const created = ctx.ledger.createApiKey({
      label,
      environment: envRaw as ApiKeyEnvironment,
      rateLimitPerMin,
    });
    sendJson(res, 201, created);
    return true;
  }

  // POST /admin/keys/:keyId/rotate
  const rotateMatch = /^\/admin\/keys\/([^/]+)\/rotate$/.exec(pathname);
  if (method === "POST" && rotateMatch) {
    const keyId = decodeURIComponent(rotateMatch[1]);
    try {
      const rotated = ctx.ledger.rotateApiKey(keyId);
      sendJson(res, 200, rotated);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, msg.includes("not found") ? 404 : 400, {
        error: "rotate_failed",
        reason: msg,
      });
    }
    return true;
  }

  // POST /admin/keys/:keyId/revoke
  const revokeMatch = /^\/admin\/keys\/([^/]+)\/revoke$/.exec(pathname);
  if (method === "POST" && revokeMatch) {
    const keyId = decodeURIComponent(revokeMatch[1]);
    try {
      const record = ctx.ledger.revokeApiKey(keyId);
      sendJson(res, 200, { record });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, msg.includes("not found") ? 404 : 400, {
        error: "revoke_failed",
        reason: msg,
      });
    }
    return true;
  }

  // GET /admin/accounting
  if (method === "GET" && pathname === "/admin/accounting") {
    const apiKeyId = url.searchParams.get("apiKeyId") ?? undefined;
    const sinceIso = url.searchParams.get("sinceIso") ?? undefined;
    const summary = ctx.ledger.getAccountingSummary({ apiKeyId, sinceIso });
    sendJson(res, 200, summary);
    return true;
  }

  // POST /admin/signing-keys/rotate
  if (method === "POST" && pathname === "/admin/signing-keys/rotate") {
    const rotated = ctx.keyRing.rotate();
    sendJson(res, 200, {
      ...rotated,
      publicKeySet: ctx.keyRing.exportPublicKeySet(),
    });
    return true;
  }

  // GET /admin/export.csv
  if (method === "GET" && pathname === "/admin/export.csv") {
    const apiKeyId = url.searchParams.get("apiKeyId") ?? undefined;
    const sinceIso = url.searchParams.get("sinceIso") ?? undefined;
    const rows = ctx.ledger.listSettlements({ apiKeyId, sinceIso });
    const csv = serializeSettlementsCsv(rows);
    res.writeHead(200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="payproof-ledger.csv"',
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    res.end(csv);
    return true;
  }

  sendJson(res, 404, { error: "not_found", path: pathname });
  return true;
}

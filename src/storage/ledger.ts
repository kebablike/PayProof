/**
 * PayProof Persistent Settlement Ledger & Customer API Key Store (Step 67)
 *
 * Uses Node's built-in node:sqlite (DatabaseSync) in WAL mode — zero external
 * npm dependencies, $0 cost, crash-safe persistence, and exact integer micro-USD
 * accounting (1 USD = 1_000_000 micro-USD, ZERO floating-point rounding errors).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ApiKeyEnvironment = "sandbox" | "live";
export type ApiKeyStatus = "active" | "revoked";
export type LedgerDecision = "RELEASE" | "HOLD_REFUND";

export const MICRO_USD_PER_USD = 1_000_000;
export const DEFAULT_LEDGER_FEE_BPS = 500; // 5.00%

export class DuplicateReceiptError extends Error {
  readonly code = "DUPLICATE_RECEIPT" as const;
  readonly receiptId: string;

  constructor(receiptId: string) {
    super(`Duplicate receiptId cannot be recorded twice: ${receiptId}`);
    this.name = "DuplicateReceiptError";
    this.receiptId = receiptId;
  }
}

export interface CreateApiKeyInput {
  label: string;
  environment: ApiKeyEnvironment;
  rateLimitPerMin?: number;
}

export interface ApiKeyRecord {
  keyId: string;
  keyPrefix: string;
  label: string;
  environment: ApiKeyEnvironment;
  rateLimitPerMin: number;
  status: ApiKeyStatus;
  createdAt: string;
  revokedAt: string | null;
}

export interface CreatedApiKey {
  /** Shown ONCE at creation time; only its SHA-256 hash is persisted. */
  rawKey: string;
  record: ApiKeyRecord;
}

export interface AuthenticateApiKeyResult {
  authenticated: boolean;
  reason?: string;
  key?: ApiKeyRecord;
}

export interface RotateApiKeyResult {
  revokedKey: ApiKeyRecord;
  newKey: CreatedApiKey;
}

export interface RecordSettlementInput {
  receiptId: string;
  apiKeyId: string;
  endpoint: string;
  network: string;
  decision: LedgerDecision;
  grossMicroUsd: number;
  feeRateBps?: number;
  txHash?: string | null;
  createdAt?: string;
}

export interface SettlementRecord {
  receiptId: string;
  apiKeyId: string;
  endpoint: string;
  network: string;
  decision: LedgerDecision;
  grossMicroUsd: number;
  feeRateBps: number;
  feeMicroUsd: number;
  netSellerMicroUsd: number;
  savedBuyerMicroUsd: number;
  txHash: string | null;
  createdAt: string;
}

export interface AccountingSummaryFilter {
  apiKeyId?: string;
  sinceIso?: string;
}

export interface AccountingSummary {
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
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function timingSafeHexEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, "utf8");
  const b = Buffer.from(bHex, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Formats an exact integer micro-USD value into a USD string without floating-point math.
 * Always shows at least 2 decimal places ("$1.23", "$0.00") and preserves sub-cent precision
 * up to 6 decimals when non-zero ("$0.005", "$0.000001").
 */
export function formatMicroUsd(microUsd: number): string {
  if (!Number.isSafeInteger(microUsd)) {
    throw new Error(`microUsd must be a safe integer, got: ${microUsd}`);
  }
  const negative = microUsd < 0;
  const abs = Math.abs(microUsd);
  const whole = Math.floor(abs / MICRO_USD_PER_USD);
  const frac = abs % MICRO_USD_PER_USD;
  const padded = String(frac).padStart(6, "0");
  const trimmed = padded.replace(/0+$/, "");
  const decimals = trimmed.length <= 2 ? padded.slice(0, 2) : trimmed;
  return `${negative ? "-" : ""}$${whole}.${decimals}`;
}

interface ApiKeyRow {
  key_id: string;
  key_prefix: string;
  key_hash: string;
  label: string;
  environment: ApiKeyEnvironment;
  rate_limit_per_min: number;
  status: ApiKeyStatus;
  created_at: string;
  revoked_at: string | null;
}

interface SettlementRow {
  receipt_id: string;
  api_key_id: string;
  endpoint: string;
  network: string;
  decision: LedgerDecision;
  gross_micro_usd: number;
  fee_rate_bps: number;
  fee_micro_usd: number;
  net_seller_micro_usd: number;
  saved_buyer_micro_usd: number;
  tx_hash: string | null;
  created_at: string;
}

function rowToApiKeyRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    keyId: row.key_id,
    keyPrefix: row.key_prefix,
    label: row.label,
    environment: row.environment,
    rateLimitPerMin: row.rate_limit_per_min,
    status: row.status,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
  };
}

function rowToSettlementRecord(row: SettlementRow): SettlementRecord {
  return {
    receiptId: row.receipt_id,
    apiKeyId: row.api_key_id,
    endpoint: row.endpoint,
    network: row.network,
    decision: row.decision,
    grossMicroUsd: row.gross_micro_usd,
    feeRateBps: row.fee_rate_bps,
    feeMicroUsd: row.fee_micro_usd,
    netSellerMicroUsd: row.net_seller_micro_usd,
    savedBuyerMicroUsd: row.saved_buyer_micro_usd,
    txHash: row.tx_hash,
    createdAt: row.created_at,
  };
}

export class PersistentLedger {
  private readonly db: DatabaseSync;
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      const dir = path.dirname(dbPath);
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");

    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS api_keys (
        key_id TEXT PRIMARY KEY,
        key_prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        environment TEXT NOT NULL CHECK (environment IN ('sandbox', 'live')),
        rate_limit_per_min INTEGER NOT NULL CHECK (rate_limit_per_min > 0),
        status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_api_keys_prefix ON api_keys (key_prefix);

      CREATE TABLE IF NOT EXISTS settlements (
        receipt_id TEXT PRIMARY KEY,
        api_key_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        network TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('RELEASE', 'HOLD_REFUND')),
        gross_micro_usd INTEGER NOT NULL CHECK (gross_micro_usd >= 0),
        fee_rate_bps INTEGER NOT NULL CHECK (fee_rate_bps >= 0 AND fee_rate_bps <= 10000),
        fee_micro_usd INTEGER NOT NULL CHECK (fee_micro_usd >= 0),
        net_seller_micro_usd INTEGER NOT NULL CHECK (net_seller_micro_usd >= 0),
        saved_buyer_micro_usd INTEGER NOT NULL CHECK (saved_buyer_micro_usd >= 0),
        tx_hash TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_settlements_key_created
        ON settlements (api_key_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_settlements_created
        ON settlements (created_at);
    `);
  }

  close(): void {
    this.db.close();
  }

  // -------------------------------------------------------------------------
  // API Key Store
  // -------------------------------------------------------------------------

  createApiKey(input: CreateApiKeyInput): CreatedApiKey {
    const label = input.label.trim();
    if (!label) {
      throw new Error("API key label is required");
    }
    if (input.environment !== "sandbox" && input.environment !== "live") {
      throw new Error(`Invalid environment: ${String(input.environment)}`);
    }
    const rateLimitPerMin = input.rateLimitPerMin ?? 60;
    if (!Number.isSafeInteger(rateLimitPerMin) || rateLimitPerMin <= 0) {
      throw new Error("rateLimitPerMin must be a positive integer");
    }

    const prefixTag = input.environment === "live" ? "pp_live_" : "pp_sbx_";
    const secretPart = crypto.randomBytes(24).toString("base64url");
    const rawKey = `${prefixTag}${secretPart}`;
    const keyPrefix = rawKey.slice(0, prefixTag.length + 6);
    const keyHash = sha256Hex(rawKey);
    const keyId = `key_${crypto.randomBytes(8).toString("hex")}`;
    const createdAt = new Date().toISOString();

    const stmt = this.db.prepare(`
      INSERT INTO api_keys (
        key_id, key_prefix, key_hash, label, environment, rate_limit_per_min, status, created_at, revoked_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, NULL)
    `);
    stmt.run(keyId, keyPrefix, keyHash, label, input.environment, rateLimitPerMin, createdAt);

    return {
      rawKey,
      record: {
        keyId,
        keyPrefix,
        label,
        environment: input.environment,
        rateLimitPerMin,
        status: "active",
        createdAt,
        revokedAt: null,
      },
    };
  }

  authenticateApiKey(rawKey: string): AuthenticateApiKeyResult {
    if (!rawKey || typeof rawKey !== "string") {
      return { authenticated: false, reason: "missing_api_key" };
    }
    const trimmed = rawKey.trim();
    const isSbx = trimmed.startsWith("pp_sbx_");
    const isLive = trimmed.startsWith("pp_live_");
    if (!isSbx && !isLive) {
      return { authenticated: false, reason: "invalid_key_format" };
    }

    const prefixLen = (isLive ? "pp_live_" : "pp_sbx_").length + 6;
    const keyPrefix = trimmed.slice(0, prefixLen);
    const candidateHash = sha256Hex(trimmed);

    const rows = this.db
      .prepare(`
        SELECT key_id, key_prefix, key_hash, label, environment, rate_limit_per_min, status, created_at, revoked_at
        FROM api_keys
        WHERE key_prefix = ?
      `)
      .all(keyPrefix) as unknown as ApiKeyRow[];

    let matchedRow: ApiKeyRow | null = null;
    for (const row of rows) {
      if (timingSafeHexEqual(row.key_hash, candidateHash)) {
        matchedRow = row;
      }
    }

    if (!matchedRow) {
      return { authenticated: false, reason: "invalid_api_key" };
    }

    if (matchedRow.status !== "active") {
      return {
        authenticated: false,
        reason: "api_key_revoked",
        key: rowToApiKeyRecord(matchedRow),
      };
    }

    return {
      authenticated: true,
      key: rowToApiKeyRecord(matchedRow),
    };
  }

  getApiKey(keyId: string): ApiKeyRecord | null {
    const row = this.db
      .prepare(`
        SELECT key_id, key_prefix, key_hash, label, environment, rate_limit_per_min, status, created_at, revoked_at
        FROM api_keys
        WHERE key_id = ?
      `)
      .get(keyId) as unknown as ApiKeyRow | undefined;
    return row ? rowToApiKeyRecord(row) : null;
  }

  listApiKeys(): ApiKeyRecord[] {
    const rows = this.db
      .prepare(`
        SELECT key_id, key_prefix, key_hash, label, environment, rate_limit_per_min, status, created_at, revoked_at
        FROM api_keys
        ORDER BY created_at ASC
      `)
      .all() as unknown as ApiKeyRow[];
    return rows.map(rowToApiKeyRecord);
  }

  revokeApiKey(keyId: string): ApiKeyRecord {
    const existing = this.getApiKey(keyId);
    if (!existing) {
      throw new Error(`API key not found: ${keyId}`);
    }
    if (existing.status === "revoked") {
      return existing;
    }
    const revokedAt = new Date().toISOString();
    this.db
      .prepare(`UPDATE api_keys SET status = 'revoked', revoked_at = ? WHERE key_id = ?`)
      .run(revokedAt, keyId);
    return { ...existing, status: "revoked", revokedAt };
  }

  rotateApiKey(keyId: string): RotateApiKeyResult {
    const existing = this.getApiKey(keyId);
    if (!existing) {
      throw new Error(`API key not found: ${keyId}`);
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const revokedKey = this.revokeApiKey(keyId);
      const newKey = this.createApiKey({
        label: existing.label,
        environment: existing.environment,
        rateLimitPerMin: existing.rateLimitPerMin,
      });
      this.db.exec("COMMIT");
      return { revokedKey, newKey };
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  // -------------------------------------------------------------------------
  // Immutable Settlement Ledger (Integer Micro-USD)
  // -------------------------------------------------------------------------

  recordSettlement(input: RecordSettlementInput): SettlementRecord {
    if (!input.receiptId || !input.receiptId.trim()) {
      throw new Error("receiptId is required");
    }
    if (!input.apiKeyId || !input.apiKeyId.trim()) {
      throw new Error("apiKeyId is required");
    }
    if (!Number.isSafeInteger(input.grossMicroUsd) || input.grossMicroUsd < 0) {
      throw new Error("grossMicroUsd must be a non-negative safe integer");
    }
    const feeRateBps = input.feeRateBps ?? DEFAULT_LEDGER_FEE_BPS;
    if (!Number.isSafeInteger(feeRateBps) || feeRateBps < 0 || feeRateBps > 10_000) {
      throw new Error("feeRateBps must be an integer between 0 and 10000");
    }
    if (input.decision !== "RELEASE" && input.decision !== "HOLD_REFUND") {
      throw new Error(`Invalid decision: ${String(input.decision)}`);
    }

    const feeMicroUsd =
      input.decision === "RELEASE"
        ? Math.round((input.grossMicroUsd * feeRateBps) / 10_000)
        : 0;
    const netSellerMicroUsd =
      input.decision === "RELEASE" ? input.grossMicroUsd - feeMicroUsd : 0;
    const savedBuyerMicroUsd =
      input.decision === "HOLD_REFUND" ? input.grossMicroUsd : 0;
    const createdAt = input.createdAt ?? new Date().toISOString();
    const txHash = input.txHash ?? null;

    try {
      this.db
        .prepare(`
          INSERT INTO settlements (
            receipt_id, api_key_id, endpoint, network, decision,
            gross_micro_usd, fee_rate_bps, fee_micro_usd,
            net_seller_micro_usd, saved_buyer_micro_usd, tx_hash, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.receiptId.trim(),
          input.apiKeyId.trim(),
          input.endpoint,
          input.network,
          input.decision,
          input.grossMicroUsd,
          feeRateBps,
          feeMicroUsd,
          netSellerMicroUsd,
          savedBuyerMicroUsd,
          txHash,
          createdAt
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("UNIQUE") || msg.includes("PRIMARY KEY")) {
        throw new DuplicateReceiptError(input.receiptId.trim());
      }
      throw err;
    }

    return {
      receiptId: input.receiptId.trim(),
      apiKeyId: input.apiKeyId.trim(),
      endpoint: input.endpoint,
      network: input.network,
      decision: input.decision,
      grossMicroUsd: input.grossMicroUsd,
      feeRateBps,
      feeMicroUsd,
      netSellerMicroUsd,
      savedBuyerMicroUsd,
      txHash,
      createdAt,
    };
  }

  getSettlement(receiptId: string): SettlementRecord | null {
    const row = this.db
      .prepare(`SELECT * FROM settlements WHERE receipt_id = ?`)
      .get(receiptId) as unknown as SettlementRow | undefined;
    return row ? rowToSettlementRecord(row) : null;
  }

  listSettlements(filter: AccountingSummaryFilter = {}): SettlementRecord[] {
    const clauses: string[] = [];
    const params: Array<string> = [];

    if (filter.apiKeyId) {
      clauses.push("api_key_id = ?");
      params.push(filter.apiKeyId);
    }
    if (filter.sinceIso) {
      clauses.push("created_at >= ?");
      params.push(filter.sinceIso);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`
        SELECT *
        FROM settlements
        ${whereSql}
        ORDER BY created_at ASC, receipt_id ASC
      `)
      .all(...params) as unknown as SettlementRow[];

    return rows.map(rowToSettlementRecord);
  }

  getAccountingSummary(filter: AccountingSummaryFilter = {}): AccountingSummary {
    const clauses: string[] = [];
    const params: Array<string> = [];

    if (filter.apiKeyId) {
      clauses.push("api_key_id = ?");
      params.push(filter.apiKeyId);
    }
    if (filter.sinceIso) {
      clauses.push("created_at >= ?");
      params.push(filter.sinceIso);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const row = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total_calls,
          COALESCE(SUM(CASE WHEN decision = 'RELEASE' THEN 1 ELSE 0 END), 0) AS released_calls,
          COALESCE(SUM(CASE WHEN decision = 'HOLD_REFUND' THEN 1 ELSE 0 END), 0) AS refunded_calls,
          COALESCE(SUM(CASE WHEN decision = 'RELEASE' THEN gross_micro_usd ELSE 0 END), 0) AS gross_micro_usd,
          COALESCE(SUM(fee_micro_usd), 0) AS fee_micro_usd,
          COALESCE(SUM(net_seller_micro_usd), 0) AS net_seller_micro_usd,
          COALESCE(SUM(saved_buyer_micro_usd), 0) AS saved_buyer_micro_usd
        FROM settlements
        ${whereSql}
      `)
      .get(...params) as unknown as {
      total_calls: number;
      released_calls: number;
      refunded_calls: number;
      gross_micro_usd: number;
      fee_micro_usd: number;
      net_seller_micro_usd: number;
      saved_buyer_micro_usd: number;
    };

    const grossMicroUsd = Number(row.gross_micro_usd);
    const payproofFeeMicroUsd = Number(row.fee_micro_usd);
    const netSellerMicroUsd = Number(row.net_seller_micro_usd);
    const savedForBuyersMicroUsd = Number(row.saved_buyer_micro_usd);

    return {
      totalCalls: Number(row.total_calls),
      releasedCalls: Number(row.released_calls),
      refundedCalls: Number(row.refunded_calls),
      grossMicroUsd,
      payproofFeeMicroUsd,
      netSellerMicroUsd,
      savedForBuyersMicroUsd,
      grossUsd: formatMicroUsd(grossMicroUsd),
      payproofFeeUsd: formatMicroUsd(payproofFeeMicroUsd),
      netSellerUsd: formatMicroUsd(netSellerMicroUsd),
      savedForBuyersUsd: formatMicroUsd(savedForBuyersMicroUsd),
    };
  }
}

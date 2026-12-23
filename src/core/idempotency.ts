/**
 * PayProof Idempotency & Replay Protection Layer (Step 57)
 *
 * Guarantees zero double-settlement when AI agents retry timed-out or
 * network-interrupted paid API calls:
 * - Keys by X-PayProof-Idempotency-Key + request fingerprint (method + URL + body SHA-256)
 * - Returns cached settled responses with replayed: true without re-running upstream or settle()
 * - Rejects same key + different fingerprint with IDEMPOTENCY_CONFLICT (HTTP 409 semantics)
 * - Deduplicates concurrent in-flight calls sharing the same key
 * - Allows safe retries after HOLD_REFUND by default (cacheFailures: false)
 * - Bounded memory via TTL eviction + maxEntries cap
 */

import { sha256Hex } from "./receipts.js";

export const IDEMPOTENCY_HEADER = "x-payproof-idempotency-key";

export interface IdempotencyRequestDescriptor {
  method: string;
  url: string;
  body?: string | Buffer | Uint8Array;
}

export interface StoredIdempotencyEntry<T> {
  fingerprint: string;
  value: T;
  createdAt: number;
  expiresAt: number;
}

export interface IdempotencyStoreOptions {
  /** Default TTL for cached entries in ms (default: 15 minutes). */
  ttlMs?: number;
  /** Maximum number of cached entries kept in memory (default: 10,000). */
  maxEntries?: number;
  /** Injectable clock for deterministic tests (default: Date.now). */
  now?: () => number;
}

export class IdempotencyConflictError extends Error {
  readonly code = "IDEMPOTENCY_CONFLICT" as const;
  readonly statusCode = 409 as const;
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string, message?: string) {
    super(
      message ??
        `Idempotency key "${idempotencyKey}" was already used with a different request payload.`
    );
    this.name = "IdempotencyConflictError";
    this.idempotencyKey = idempotencyKey;
  }
}

/**
 * Computes a deterministic SHA-256 request fingerprint from HTTP method, URL, and body.
 */
export function computeRequestFingerprint(req: IdempotencyRequestDescriptor): string {
  const method = req.method.trim().toUpperCase();
  const url = req.url.trim();
  const bodyHash = sha256Hex(req.body ?? "");
  return sha256Hex(`${method}\n${url}\n${bodyHash}`);
}

interface InFlightEntry<T> {
  fingerprint: string;
  promise: Promise<T>;
}

/**
 * Bounded, TTL-evicting in-memory idempotency store with in-flight deduplication.
 */
export class IdempotencyStore<T = unknown> {
  private readonly entries = new Map<string, StoredIdempotencyEntry<T>>();
  private readonly inFlight = new Map<string, InFlightEntry<T>>();
  readonly defaultTtlMs: number;
  readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: IdempotencyStoreOptions = {}) {
    this.defaultTtlMs = options.ttlMs ?? 15 * 60 * 1000;
    this.maxEntries = Math.max(1, options.maxEntries ?? 10_000);
    this.now = options.now ?? (() => Date.now());
  }

  get size(): number {
    this.evictExpired();
    return this.entries.size;
  }

  get inFlightCount(): number {
    return this.inFlight.size;
  }

  currentTime(): number {
    return this.now();
  }

  evictExpired(): number {
    const t = this.now();
    let evicted = 0;
    for (const [k, entry] of this.entries) {
      if (entry.expiresAt <= t) {
        this.entries.delete(k);
        evicted += 1;
      }
    }
    return evicted;
  }

  get(key: string): StoredIdempotencyEntry<T> | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }

  set(key: string, fingerprint: string, value: T, ttlMs?: number): StoredIdempotencyEntry<T> {
    const t = this.now();
    const effectiveTtl = ttlMs ?? this.defaultTtlMs;

    if (!this.entries.has(key) && this.entries.size >= this.maxEntries) {
      this.evictExpired();
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    // Re-insert so insertion order reflects recency
    this.entries.delete(key);
    const entry: StoredIdempotencyEntry<T> = {
      fingerprint,
      value,
      createdAt: t,
      expiresAt: t + effectiveTtl,
    };
    this.entries.set(key, entry);
    return entry;
  }

  delete(key: string): boolean {
    return this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  /** @internal */
  getInFlight(key: string): InFlightEntry<T> | undefined {
    return this.inFlight.get(key);
  }

  /** @internal */
  setInFlight(key: string, entry: InFlightEntry<T>): void {
    this.inFlight.set(key, entry);
  }

  /** @internal */
  deleteInFlight(key: string): void {
    this.inFlight.delete(key);
  }
}

export interface ExecuteIdempotentOptions<T> {
  store: IdempotencyStore<T>;
  /** Value of X-PayProof-Idempotency-Key header. If absent/blank, executes directly without caching. */
  idempotencyKey?: string | null;
  request: IdempotencyRequestDescriptor;
  /** Performs the upstream call + verification + settlement. */
  execute: () => Promise<NoInfer<T>>;
  /**
   * Determines whether a result represents a settled success that should be cached.
   * Defaults to checking that result.decision !== "HOLD_REFUND".
   */
  isSettledResult?: (result: T) => boolean;
  /**
   * Whether to cache HOLD_REFUND / failed results.
   * Default: false (agents can safely retry failed upstreams without double-charging).
   */
  cacheFailures?: boolean;
  /** Optional per-call TTL override in ms. */
  ttlMs?: number;
}

export interface ExecuteIdempotentResult<T> {
  result: T;
  replayed: boolean;
  idempotencyKey?: string;
  fingerprint?: string;
}

function defaultIsSettled(result: unknown): boolean {
  if (result !== null && typeof result === "object" && "decision" in result) {
    return (result as { decision?: unknown }).decision !== "HOLD_REFUND";
  }
  return true;
}

/**
 * Executes an upstream + settlement operation with full idempotency and
 * concurrent in-flight deduplication.
 */
export async function executeIdempotent<T>(
  options: ExecuteIdempotentOptions<T>
): Promise<ExecuteIdempotentResult<T>> {
  const rawKey = options.idempotencyKey?.trim();
  if (!rawKey) {
    const result = await options.execute();
    return { result, replayed: false };
  }

  const { store, request, execute } = options;
  const fingerprint = computeRequestFingerprint(request);
  const isSettled = options.isSettledResult ?? defaultIsSettled;
  const cacheFailures = options.cacheFailures ?? false;

  // 1. Check completed cache
  const cached = store.get(rawKey);
  if (cached) {
    if (cached.fingerprint !== fingerprint) {
      throw new IdempotencyConflictError(rawKey);
    }
    return {
      result: cached.value,
      replayed: true,
      idempotencyKey: rawKey,
      fingerprint,
    };
  }

  // 2. Check concurrent in-flight request
  const existing = store.getInFlight(rawKey);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw new IdempotencyConflictError(rawKey);
    }
    const sharedResult = await existing.promise;
    return {
      result: sharedResult,
      replayed: true,
      idempotencyKey: rawKey,
      fingerprint,
    };
  }

  // 3. Become the leader for this idempotency key
  const leaderPromise = (async () => {
    try {
      const value = await execute();
      if (cacheFailures || isSettled(value)) {
        store.set(rawKey, fingerprint, value, options.ttlMs);
      }
      return value;
    } finally {
      store.deleteInFlight(rawKey);
    }
  })();

  store.setInFlight(rawKey, { fingerprint, promise: leaderPromise });

  const result = await leaderPromise;
  return {
    result,
    replayed: false,
    idempotencyKey: rawKey,
    fingerprint,
  };
}

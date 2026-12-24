/**
 * PayProof Production Gateway Resilience Primitives (Step 86)
 *
 * Zero-dependency production resilience components:
 *  1. KeyRateLimiter — sliding-window per-API-key rate limiter with bounded
 *     memory eviction and standard X-RateLimit-* + Retry-After headers.
 *  2. CircuitBreakerRegistry — per-route upstream circuit breaker
 *     (CLOSED -> OPEN -> HALF_OPEN -> CLOSED) that fails fast with HOLD_REFUND
 *     when a seller upstream is degraded, avoiding wasted upstream calls and
 *     facilitator charges.
 */

export interface KeyRateLimiterOptions {
  /** Sliding window duration in milliseconds (default 60_000 = 1 minute). */
  windowMs?: number;
  /** Default requests per window when a key has no explicit limit (default 60). */
  defaultLimitPerMin?: number;
  /** Maximum distinct key buckets retained in memory (default 10_000). */
  maxBuckets?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetEpochSec: number;
  retryAfterSec: number;
}

interface RateLimitBucket {
  timestamps: number[];
  lastSeenMs: number;
}

export class KeyRateLimiter {
  readonly windowMs: number;
  readonly defaultLimitPerMin: number;
  readonly maxBuckets: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, RateLimitBucket>();

  constructor(options: KeyRateLimiterOptions = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.defaultLimitPerMin = options.defaultLimitPerMin ?? 60;
    this.maxBuckets = options.maxBuckets ?? 10_000;
    this.now = options.now ?? (() => Date.now());

    if (!Number.isFinite(this.windowMs) || this.windowMs <= 0) {
      throw new Error("KeyRateLimiter windowMs must be positive");
    }
    if (!Number.isInteger(this.defaultLimitPerMin) || this.defaultLimitPerMin <= 0) {
      throw new Error("KeyRateLimiter defaultLimitPerMin must be a positive integer");
    }
    if (!Number.isInteger(this.maxBuckets) || this.maxBuckets <= 0) {
      throw new Error("KeyRateLimiter maxBuckets must be a positive integer");
    }
  }

  check(keyId: string, limitOverride?: number): RateLimitResult {
    const limit =
      limitOverride !== undefined && Number.isInteger(limitOverride) && limitOverride > 0
        ? limitOverride
        : this.defaultLimitPerMin;

    const nowMs = this.now();
    const cutoffMs = nowMs - this.windowMs;

    let bucket = this.buckets.get(keyId);
    if (bucket) {
      this.buckets.delete(keyId);
      this.buckets.set(keyId, bucket);
      let dropCount = 0;
      while (dropCount < bucket.timestamps.length && bucket.timestamps[dropCount] <= cutoffMs) {
        dropCount += 1;
      }
      if (dropCount > 0) {
        bucket.timestamps.splice(0, dropCount);
      }
    } else {
      bucket = { timestamps: [], lastSeenMs: nowMs };
      this.buckets.set(keyId, bucket);
    }

    bucket.lastSeenMs = nowMs;

    if (bucket.timestamps.length < limit) {
      bucket.timestamps.push(nowMs);
      const oldestMs = bucket.timestamps[0] ?? nowMs;
      const resetEpochSec = Math.ceil((oldestMs + this.windowMs) / 1000);
      const remaining = Math.max(0, limit - bucket.timestamps.length);
      this.evictIfNeeded(nowMs);
      return {
        allowed: true,
        limit,
        remaining,
        resetEpochSec,
        retryAfterSec: 0,
      };
    }

    const oldestMs = bucket.timestamps[0] ?? nowMs;
    const resetMs = oldestMs + this.windowMs;
    const resetEpochSec = Math.ceil(resetMs / 1000);
    const retryAfterSec = Math.max(1, Math.ceil((resetMs - nowMs) / 1000));
    this.evictIfNeeded(nowMs);

    return {
      allowed: false,
      limit,
      remaining: 0,
      resetEpochSec,
      retryAfterSec,
    };
  }

  evictIfNeeded(nowMs = this.now()): number {
    if (this.buckets.size <= this.maxBuckets) return 0;

    let evicted = 0;
    const cutoffMs = nowMs - this.windowMs;

    for (const [key, bucket] of this.buckets) {
      if (bucket.lastSeenMs <= cutoffMs || bucket.timestamps.length === 0) {
        this.buckets.delete(key);
        evicted += 1;
      }
    }

    while (this.buckets.size > this.maxBuckets) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) break;
      this.buckets.delete(oldestKey);
      evicted += 1;
    }

    return evicted;
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  reset(keyId?: string): void {
    if (keyId === undefined) {
      this.buckets.clear();
    } else {
      this.buckets.delete(keyId);
    }
  }
}

export function buildRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(result.limit),
    "X-RateLimit-Remaining": String(result.remaining),
    "X-RateLimit-Reset": String(result.resetEpochSec),
  };
  if (!result.allowed) {
    headers["Retry-After"] = String(result.retryAfterSec);
  }
  return headers;
}

// ============================================================================
// CircuitBreakerRegistry — Per-Route Upstream Circuit Breaker
// ============================================================================

export type CircuitState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  /** Consecutive upstream 5xx / timeout / network failures to open circuit (default 5). */
  failureThreshold?: number;
  /** Time in ms to stay OPEN before allowing a HALF_OPEN probe (default 30_000). */
  cooldownMs?: number;
  /** Maximum concurrent probes allowed in HALF_OPEN (default 1). */
  halfOpenMaxProbes?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

export interface CircuitCheckResult {
  allowed: boolean;
  state: CircuitState;
  retryAfterSec: number;
}

export interface CircuitBreakerSnapshot {
  routeId: string;
  state: CircuitState;
  consecutiveFailures: number;
  failureThreshold: number;
  cooldownMs: number;
  cooldownRemainingMs: number;
  totalFailures: number;
  totalSuccesses: number;
  totalShortCircuits: number;
  openedAt: string | null;
  lastFailureAt: string | null;
  lastFailureReason: string | null;
  lastSuccessAt: string | null;
}

interface CircuitEntry {
  routeId: string;
  state: CircuitState;
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  totalShortCircuits: number;
  openedAtMs: number | null;
  lastFailureAtMs: number | null;
  lastFailureReason: string | null;
  lastSuccessAtMs: number | null;
  halfOpenInFlight: number;
}

export class CircuitBreakerRegistry {
  readonly failureThreshold: number;
  readonly cooldownMs: number;
  readonly halfOpenMaxProbes: number;
  private readonly now: () => number;
  private readonly circuits = new Map<string, CircuitEntry>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.cooldownMs = options.cooldownMs ?? 30_000;
    this.halfOpenMaxProbes = options.halfOpenMaxProbes ?? 1;
    this.now = options.now ?? (() => Date.now());

    if (!Number.isInteger(this.failureThreshold) || this.failureThreshold <= 0) {
      throw new Error("CircuitBreakerRegistry failureThreshold must be a positive integer");
    }
    if (!Number.isFinite(this.cooldownMs) || this.cooldownMs <= 0) {
      throw new Error("CircuitBreakerRegistry cooldownMs must be positive");
    }
    if (!Number.isInteger(this.halfOpenMaxProbes) || this.halfOpenMaxProbes <= 0) {
      throw new Error("CircuitBreakerRegistry halfOpenMaxProbes must be a positive integer");
    }
  }

  private getOrCreate(routeId: string): CircuitEntry {
    let entry = this.circuits.get(routeId);
    if (!entry) {
      entry = {
        routeId,
        state: "CLOSED",
        consecutiveFailures: 0,
        totalFailures: 0,
        totalSuccesses: 0,
        totalShortCircuits: 0,
        openedAtMs: null,
        lastFailureAtMs: null,
        lastFailureReason: null,
        lastSuccessAtMs: null,
        halfOpenInFlight: 0,
      };
      this.circuits.set(routeId, entry);
    }
    return entry;
  }

  registerRoute(routeId: string): void {
    this.getOrCreate(routeId);
  }

  beforeRequest(routeId: string): CircuitCheckResult {
    const entry = this.getOrCreate(routeId);
    const nowMs = this.now();

    if (entry.state === "CLOSED") {
      return { allowed: true, state: "CLOSED", retryAfterSec: 0 };
    }

    if (entry.state === "OPEN") {
      const openedAt = entry.openedAtMs ?? nowMs;
      const elapsed = nowMs - openedAt;
      if (elapsed >= this.cooldownMs) {
        entry.state = "HALF_OPEN";
        entry.halfOpenInFlight = 1;
        return { allowed: true, state: "HALF_OPEN", retryAfterSec: 0 };
      }
      entry.totalShortCircuits += 1;
      const remainingMs = Math.max(0, this.cooldownMs - elapsed);
      return {
        allowed: false,
        state: "OPEN",
        retryAfterSec: Math.max(1, Math.ceil(remainingMs / 1000)),
      };
    }

    if (entry.halfOpenInFlight < this.halfOpenMaxProbes) {
      entry.halfOpenInFlight += 1;
      return { allowed: true, state: "HALF_OPEN", retryAfterSec: 0 };
    }

    entry.totalShortCircuits += 1;
    return { allowed: false, state: "HALF_OPEN", retryAfterSec: 1 };
  }

  cancelHalfOpenProbe(routeId: string): void {
    const entry = this.circuits.get(routeId);
    if (entry && entry.state === "HALF_OPEN" && entry.halfOpenInFlight > 0) {
      entry.halfOpenInFlight -= 1;
    }
  }

  recordSuccess(routeId: string): void {
    const entry = this.getOrCreate(routeId);
    entry.state = "CLOSED";
    entry.consecutiveFailures = 0;
    entry.openedAtMs = null;
    entry.halfOpenInFlight = 0;
    entry.totalSuccesses += 1;
    entry.lastSuccessAtMs = this.now();
  }

  recordFailure(routeId: string, reason: string): void {
    const entry = this.getOrCreate(routeId);
    const nowMs = this.now();
    entry.totalFailures += 1;
    entry.lastFailureAtMs = nowMs;
    entry.lastFailureReason = reason;

    if (entry.state === "HALF_OPEN") {
      entry.state = "OPEN";
      entry.openedAtMs = nowMs;
      entry.halfOpenInFlight = 0;
      entry.consecutiveFailures = Math.max(
        entry.consecutiveFailures + 1,
        this.failureThreshold
      );
      return;
    }

    entry.consecutiveFailures += 1;
    if (entry.consecutiveFailures >= this.failureThreshold) {
      entry.state = "OPEN";
      entry.openedAtMs = nowMs;
      entry.halfOpenInFlight = 0;
    }
  }

  getState(routeId: string): CircuitBreakerSnapshot {
    const entry = this.getOrCreate(routeId);
    const nowMs = this.now();
    let effectiveState: CircuitState = entry.state;
    let cooldownRemainingMs = 0;

    if (entry.state === "OPEN" && entry.openedAtMs !== null) {
      const elapsed = nowMs - entry.openedAtMs;
      if (elapsed >= this.cooldownMs) {
        effectiveState = "HALF_OPEN";
        cooldownRemainingMs = 0;
      } else {
        cooldownRemainingMs = this.cooldownMs - elapsed;
      }
    }

    return {
      routeId: entry.routeId,
      state: effectiveState,
      consecutiveFailures: entry.consecutiveFailures,
      failureThreshold: this.failureThreshold,
      cooldownMs: this.cooldownMs,
      cooldownRemainingMs,
      totalFailures: entry.totalFailures,
      totalSuccesses: entry.totalSuccesses,
      totalShortCircuits: entry.totalShortCircuits,
      openedAt: entry.openedAtMs !== null ? new Date(entry.openedAtMs).toISOString() : null,
      lastFailureAt:
        entry.lastFailureAtMs !== null ? new Date(entry.lastFailureAtMs).toISOString() : null,
      lastFailureReason: entry.lastFailureReason,
      lastSuccessAt:
        entry.lastSuccessAtMs !== null ? new Date(entry.lastSuccessAtMs).toISOString() : null,
    };
  }

  getAllStates(): CircuitBreakerSnapshot[] {
    return Array.from(this.circuits.keys())
      .sort()
      .map((routeId) => this.getState(routeId));
  }

  reset(routeId?: string): void {
    if (routeId === undefined) {
      for (const entry of this.circuits.values()) {
        entry.state = "CLOSED";
        entry.consecutiveFailures = 0;
        entry.openedAtMs = null;
        entry.halfOpenInFlight = 0;
      }
    } else {
      const entry = this.circuits.get(routeId);
      if (entry) {
        entry.state = "CLOSED";
        entry.consecutiveFailures = 0;
        entry.openedAtMs = null;
        entry.halfOpenInFlight = 0;
      }
    }
  }
}

/**
 * PayProof Unified Production Gateway Server (Step 76)
 *
 * Zero-dependency production HTTP gateway built on node:http that wires together:
 *  - PersistentLedger (SQLite WAL API keys & micro-USD settlement ledger)
 *  - PolicyRegistry (per-route response verification rules & presets)
 *  - IdempotencyStore (anti-replay, in-flight deduplication, 409 conflict)
 *  - X402FacilitatorClient (2-phase verify -> upstream -> verify_response -> settle)
 *  - ReceiptKeyRing (rotating Ed25519 cryptographic receipts & JWKS)
 *  - Admin & Accounting API (/admin/*)
 */

import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  executeIdempotent,
  IDEMPOTENCY_HEADER,
  IdempotencyConflictError,
  IdempotencyStore,
} from "../core/idempotency.js";
import { ReceiptKeyRing } from "../core/keyRotation.js";
import { sha256Hex } from "../core/receipts.js";
import {
  buildNetworkRequirements,
  DEFAULT_FEE_RATE_BPS,
  executeVerifiedPayment,
  getNetworkPreset,
  X402FacilitatorClient,
  type NetworkPreset,
  type SupportedNetworkId,
  type X402Facilitator,
} from "../facilitator/x402Facilitator.js";
import {
  evaluatePolicy,
  PolicyRegistry,
  type EndpointPolicy,
  type PolicyPresetName,
} from "../policy/rules.js";
import {
  formatMicroUsd,
  PersistentLedger,
  type LedgerDecision,
} from "../storage/ledger.js";
import { handleRemoteMcpRequest } from "../mcp/remoteMcp.js";
import { handleAdminRequest } from "./adminRoutes.js";
import { serveAdminUi } from "./adminUi.js";
import {
  buildRateLimitHeaders,
  CircuitBreakerRegistry,
  KeyRateLimiter,
  type CircuitBreakerOptions,
  type KeyRateLimiterOptions,
} from "./resilience.js";

export interface ProxyRouteConfig {
  routeId: string;
  upstreamUrl: string;
  payTo: string;
  priceMicroUsd: number;
  policy?: EndpointPolicy;
  description?: string;
  upstreamTimeoutMs?: number;
  methods?: string[];
}

export interface ProductionGatewayConfig {
  /** SQLite database file path (or ":memory:"). Ignored if `ledger` is injected. */
  dbPath?: string;
  /** Optional pre-configured PersistentLedger instance. */
  ledger?: PersistentLedger;
  /** Target x402 settlement network ("base-sepolia" | "base-mainnet"). */
  network?: SupportedNetworkId;
  /** Optional injected facilitator (e.g. mock or custom client). */
  facilitator?: X402Facilitator;
  /** Facilitator base URL when constructing default X402FacilitatorClient. */
  facilitatorUrl?: string;
  /** Optional bearer token for facilitator API. */
  facilitatorAuthToken?: string;
  /** Facilitator HTTP timeout in ms. */
  facilitatorTimeoutMs?: number;
  /** Dry-run mode for X402FacilitatorClient (defaults to true for safety). */
  dryRun?: boolean;
  /** PayProof protocol fee rate in basis points (default 500 = 5.00%). */
  feeRateBps?: number;
  /** Constant-time admin token for /admin/* endpoints. */
  adminToken?: string;
  /** Optional pre-configured ReceiptKeyRing. */
  keyRing?: ReceiptKeyRing;
  /** Optional pre-configured PolicyRegistry. */
  policyRegistry?: PolicyRegistry;
  /** Optional pre-configured IdempotencyStore. */
  idempotencyStore?: IdempotencyStore<GatewayProxyOutcome>;
  /** Configured seller routes proxied under /v1/proxy/:routeId. */
  routes?: Record<string, ProxyRouteConfig> | ProxyRouteConfig[];
  /** Custom fetch implementation for upstream HTTP calls. */
  fetchImpl?: typeof fetch;
  /** Gateway version string reported by /v1/health. */
  version?: string;
  /** Optional pre-configured KeyRateLimiter instance (enables rate limiting). */
  rateLimiter?: KeyRateLimiter;
  /** Optional per-key sliding-window rate limiter configuration. */
  rateLimit?: KeyRateLimiterOptions & { enabled?: boolean };
  /** Optional pre-configured CircuitBreakerRegistry instance (enables circuit breaking). */
  circuitBreakers?: CircuitBreakerRegistry;
  /** Optional per-route upstream circuit breaker configuration. */
  circuitBreaker?: CircuitBreakerOptions & { enabled?: boolean };
}

export interface GatewayProxyOutcome {
  decision: LedgerDecision;
  httpStatus: number;
  contentType: string;
  bodyText: string;
  reason: string;
  receiptId: string;
  receiptToken: string;
  keyId: string;
  apiKeyId: string;
  network: string;
  txHash: string | null;
  grossMicroUsd: number;
  feeMicroUsd: number;
  netSellerMicroUsd: number;
  savedBuyerMicroUsd: number;
  extraHeaders?: Record<string, string>;
}

export interface ProductionGateway {
  readonly server: http.Server;
  readonly ledger: PersistentLedger;
  readonly keyRing: ReceiptKeyRing;
  readonly policyRegistry: PolicyRegistry;
  readonly idempotencyStore: IdempotencyStore<GatewayProxyOutcome>;
  readonly facilitator: X402Facilitator;
  readonly network: NetworkPreset;
  readonly rateLimiter: KeyRateLimiter;
  readonly circuitBreakers: CircuitBreakerRegistry;
  listen(port?: number, host?: string): Promise<{ port: number; host: string; url: string }>;
  close(): Promise<void>;
}

interface UpstreamCallSnapshot {
  status: number;
  contentType: string;
  bodyText: string;
  latencyMs: number;
}

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    ...extraHeaders,
  });
  res.end(payload);
}

async function readBodyBuffer(
  req: http.IncomingMessage,
  maxBytes = 2 * 1024 * 1024
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("request_body_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function getHeaderSingle(
  req: http.IncomingMessage,
  name: string
): string | undefined {
  const raw = req.headers[name.toLowerCase()];
  if (Array.isArray(raw)) return raw[0];
  return raw;
}

function buildJwksPayload(keyRing: ReceiptKeyRing): Record<string, unknown> {
  const set = keyRing.exportPublicKeySet();
  const keys = set.keys.map((entry) => {
    let x: string | undefined;
    try {
      const jwk = crypto
        .createPublicKey(entry.publicKeyPem)
        .export({ format: "jwk" }) as { x?: string };
      x = jwk.x;
    } catch {
      x = undefined;
    }
    return {
      ...entry,
      kty: "OKP",
      crv: "Ed25519",
      use: "sig",
      alg: "EdDSA",
      kid: entry.keyId,
      ...(x ? { x } : {}),
    };
  });
  return {
    activeKeyId: set.activeKeyId,
    keys,
  };
}

function normalizeRoutes(
  routesInput: ProductionGatewayConfig["routes"]
): Map<string, ProxyRouteConfig> {
  const map = new Map<string, ProxyRouteConfig>();
  if (!routesInput) return map;
  if (Array.isArray(routesInput)) {
    for (const r of routesInput) {
      map.set(r.routeId, r);
    }
  } else {
    for (const [key, r] of Object.entries(routesInput)) {
      map.set(r.routeId || key, { ...r, routeId: r.routeId || key });
    }
  }
  return map;
}

function joinUpstreamUrl(baseUrl: string, subPath: string, search: string): string {
  const base = new URL(baseUrl);
  if (subPath && subPath !== "/") {
    const cleanBase = base.pathname.replace(/\/+$/, "");
    const cleanSub = subPath.startsWith("/") ? subPath : `/${subPath}`;
    base.pathname = `${cleanBase}${cleanSub}`;
  }
  if (search) {
    const incoming = new URLSearchParams(search);
    for (const [k, v] of incoming.entries()) {
      base.searchParams.append(k, v);
    }
  }
  return base.toString();
}

export function createProductionGateway(
  config: ProductionGatewayConfig = {}
): ProductionGateway {
  const startedAtMs = Date.now();
  const networkId: SupportedNetworkId = config.network ?? "base-sepolia";
  const network = getNetworkPreset(networkId);
  const dryRun = config.dryRun ?? true;
  const feeRateBps = config.feeRateBps ?? DEFAULT_FEE_RATE_BPS;
  const version = config.version ?? "0.5.0";
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;

  const ownsLedger = !config.ledger;
  const ledger = config.ledger ?? new PersistentLedger(config.dbPath ?? ":memory:");
  const keyRing = config.keyRing ?? new ReceiptKeyRing();
  const policyRegistry = config.policyRegistry ?? new PolicyRegistry();
  const idempotencyStore =
    config.idempotencyStore ?? new IdempotencyStore<GatewayProxyOutcome>();
  const rateLimitEnabled =
    Boolean(config.rateLimiter) ||
    (config.rateLimit !== undefined && config.rateLimit.enabled !== false);
  const rateLimiter = config.rateLimiter ?? new KeyRateLimiter(config.rateLimit);
  const circuitBreakerEnabled =
    Boolean(config.circuitBreakers) ||
    (config.circuitBreaker !== undefined && config.circuitBreaker.enabled !== false);
  const circuitBreakers =
    config.circuitBreakers ?? new CircuitBreakerRegistry(config.circuitBreaker);

  const facilitator: X402Facilitator =
    config.facilitator ??
    new X402FacilitatorClient({
      baseUrl: config.facilitatorUrl ?? "https://x402.org/facilitator",
      apiKey: config.facilitatorAuthToken,
      timeoutMs: config.facilitatorTimeoutMs,
      dryRun,
    });

  const routeMap = normalizeRoutes(config.routes);
  for (const route of routeMap.values()) {
    circuitBreakers.registerRoute(route.routeId);
    if (route.policy) {
      policyRegistry.register(`/v1/proxy/${route.routeId}`, route.policy);
      policyRegistry.register(`/v1/proxy/${route.routeId}/*`, route.policy);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host || "localhost";
      const url = new URL(req.url || "/", `http://${hostHeader}`);
      const method = (req.method ?? "GET").toUpperCase();
      const pathname = url.pathname;

      // 1a. Built-in Admin Dashboard UI (GET /admin/ui)
      if (method === "GET" && (pathname === "/admin/ui" || pathname === "/admin/ui/")) {
        serveAdminUi(res, { network: network.id, version });
        return;
      }

      // 1b. Admin API routes (/admin/*)
      const handledAdmin = await handleAdminRequest(req, res, url, {
        ledger,
        keyRing,
        adminToken: config.adminToken,
        circuitBreakers,
        circuitBreakerEnabled,
      });
      if (handledAdmin) return;

      // 1c. Remote Streamable HTTP MCP endpoint
      if (pathname === "/mcp" || pathname === "/mcp/") {
        await handleRemoteMcpRequest(req, res, {
          version,
          fetchImpl,
        });
        return;
      }

      // 2. GET /v1/health
      if (method === "GET" && pathname === "/v1/health") {
        sendJson(res, 200, {
          status: "ok",
          service: "payproof-gateway",
          version,
          network: network.id,
          caip2: network.caip2,
          dryRun,
          activeKeyId: keyRing.getActiveKeyId(),
          routes: Array.from(routeMap.keys()),
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // 3. GET /.well-known/payproof-jwks.json & GET /v1/public-keys
      if (
        method === "GET" &&
        (pathname === "/.well-known/payproof-jwks.json" ||
          pathname === "/v1/public-keys")
      ) {
        sendJson(res, 200, buildJwksPayload(keyRing));
        return;
      }

      // 4. POST /v1/receipts/verify
      if (method === "POST" && pathname === "/v1/receipts/verify") {
        const buf = await readBodyBuffer(req);
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(buf.toString("utf8") || "{}") as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { valid: false, reason: "invalid_json_body" });
          return;
        }
        const token =
          typeof parsed.receipt === "string"
            ? parsed.receipt
            : typeof parsed.token === "string"
              ? parsed.token
              : "";
        if (!token) {
          sendJson(res, 400, { valid: false, reason: "missing_receipt_token" });
          return;
        }
        const expectedResponseBody =
          typeof parsed.expectedResponseBody === "string"
            ? parsed.expectedResponseBody
            : undefined;
        const maxAgeMs =
          typeof parsed.maxAgeMs === "number" && Number.isFinite(parsed.maxAgeMs)
            ? parsed.maxAgeMs
            : undefined;

        const result = keyRing.verify(token, { expectedResponseBody, maxAgeMs });
        sendJson(res, 200, result);
        return;
      }

      // 5. POST /v1/verify (standalone payload verification)
      if (method === "POST" && pathname === "/v1/verify") {
        const buf = await readBodyBuffer(req);
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(buf.toString("utf8") || "{}") as Record<string, unknown>;
        } catch {
          sendJson(res, 400, { error: "bad_request", reason: "invalid_json_body" });
          return;
        }

        const status = typeof parsed.status === "number" ? parsed.status : 200;
        const bodyText =
          typeof parsed.body === "string"
            ? parsed.body
            : parsed.body !== undefined
              ? JSON.stringify(parsed.body)
              : "";
        const contentType =
          typeof parsed.contentType === "string"
            ? parsed.contentType
            : "application/json";
        const preset =
          typeof parsed.preset === "string"
            ? (parsed.preset as PolicyPresetName)
            : undefined;
        const policy: EndpointPolicy =
          parsed.policy && typeof parsed.policy === "object"
            ? (parsed.policy as EndpointPolicy)
            : { preset: preset ?? "json-non-empty" };

        const evaluation = evaluatePolicy(policy, {
          statusCode: status,
          contentType,
          bodyText,
        });

        const receiptId = `rcpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const signed = keyRing.sign({
          receiptId,
          decision: evaluation.decision,
          reason: evaluation.reason,
          amountUsd: "0.00",
          service: "standalone-verify",
          resource: "/v1/verify",
          upstreamStatus: status,
          responseSha256: sha256Hex(bodyText),
        });

        sendJson(
          res,
          200,
          {
            decision: evaluation.decision,
            reason: evaluation.reason,
            matchedPolicy: evaluation.matchedPolicy,
            violations: evaluation.violations,
            receiptId,
            receipt: signed.token,
          },
          {
            "X-PayProof-Decision": evaluation.decision,
            "X-PayProof-Reason": evaluation.reason,
            "X-PayProof-Receipt": signed.token,
            "X-PayProof-Receipt-Id": receiptId,
          }
        );
        return;
      }

      // 6. Proxy routes: /v1/proxy/:routeId(/*)
      const proxyMatch = /^\/v1\/proxy\/([^/]+)(\/.*)?$/.exec(pathname);
      if (proxyMatch) {
        const routeId = decodeURIComponent(proxyMatch[1]);
        const subPath = proxyMatch[2] ?? "";
        const route = routeMap.get(routeId);

        if (!route) {
          sendJson(res, 404, { error: "route_not_found", routeId });
          return;
        }

        const allowedMethods = (route.methods ?? ["GET", "POST"]).map((m) =>
          m.toUpperCase()
        );
        if (!allowedMethods.includes(method)) {
          sendJson(res, 405, {
            error: "method_not_allowed",
            allowedMethods,
          });
          return;
        }

        // Authenticate API Key (constant-time SHA-256 via SQLite WAL PersistentLedger)
        const rawApiKey = getHeaderSingle(req, "x-payproof-api-key") ?? "";
        const auth = ledger.authenticateApiKey(rawApiKey);
        if (!auth.authenticated || !auth.key) {
          sendJson(res, 401, {
            error: "unauthorized",
            reason: auth.reason ?? "invalid_api_key",
          });
          return;
        }
        const apiKey = auth.key;

        // Per-key sliding-window rate limit check (before facilitator or upstream)
        let rateLimitHeaders: Record<string, string> = {};
        if (rateLimitEnabled) {
          const rl = rateLimiter.check(apiKey.keyId, apiKey.rateLimitPerMin);
          rateLimitHeaders = buildRateLimitHeaders(rl);
          if (!rl.allowed) {
            sendJson(
              res,
              429,
              {
                error: "rate_limit_exceeded",
                limit: rl.limit,
                remaining: 0,
                resetEpochSec: rl.resetEpochSec,
                retryAfterSec: rl.retryAfterSec,
              },
              rateLimitHeaders
            );
            return;
          }
        }

        // Build x402 payment requirements for this route
        const requirements = buildNetworkRequirements({
          networkId,
          payTo: route.payTo,
          maxAmountMicroUsd: route.priceMicroUsd,
          resource: pathname,
          description: route.description ?? `PayProof route ${routeId}`,
        });

        // Require X-Payment (or PAYMENT-SIGNATURE) header
        const paymentHeader =
          getHeaderSingle(req, "x-payment") ??
          getHeaderSingle(req, "payment-signature");
        if (!paymentHeader || paymentHeader.trim().length === 0) {
          sendJson(
            res,
            402,
            {
              error: "payment_required",
              x402Version: 1,
              routeId,
              network: network.caip2,
              accepts: [requirements],
            },
            rateLimitHeaders
          );
          return;
        }

        const requestBodyBuf =
          method === "GET" || method === "HEAD"
            ? Buffer.alloc(0)
            : await readBodyBuffer(req);
        const requestBodyText = requestBodyBuf.toString("utf8");
        const idempotencyKey = getHeaderSingle(req, IDEMPOTENCY_HEADER);

        let idempResult;
        try {
          idempResult = await executeIdempotent<GatewayProxyOutcome>({
            store: idempotencyStore,
            idempotencyKey: idempotencyKey?.trim() ? `${apiKey.keyId}:${idempotencyKey.trim()}` : undefined,
            request: {
              method,
              url: `${pathname}${url.search}`,
              body: requestBodyText,
            },
            isSettledResult: (outcome) => outcome.decision === "RELEASE",
            cacheFailures: false,
            execute: async () => {
              const receiptId = `rcpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
              const targetUrl = joinUpstreamUrl(route.upstreamUrl, subPath, url.search);

              // Per-route circuit breaker check (fails fast with 0 upstream & 0 facilitator calls)
              const cbCheck = circuitBreakerEnabled
                ? circuitBreakers.beforeRequest(routeId)
                : null;
              if (cbCheck && !cbCheck.allowed) {
                const signedCb = keyRing.sign({
                  receiptId,
                  decision: "HOLD_REFUND",
                  reason: "upstream_circuit_open",
                  amountUsd: "0.00",
                  service: routeId,
                  resource: pathname,
                  idempotencyKey: idempotencyKey?.trim() || undefined,
                  apiKeyId: apiKey.keyId,
                  network: network.caip2,
                });
                ledger.recordSettlement({
                  receiptId,
                  apiKeyId: apiKey.keyId,
                  endpoint: `/v1/proxy/${routeId}`,
                  network: network.caip2,
                  decision: "HOLD_REFUND",
                  grossMicroUsd: route.priceMicroUsd,
                  feeRateBps,
                  txHash: null,
                });
                const cbBody = JSON.stringify({
                  error: "upstream_circuit_open",
                  decision: "HOLD_REFUND",
                  reason: "upstream_circuit_open",
                  routeId,
                  circuitState: cbCheck.state,
                  retryAfterSec: cbCheck.retryAfterSec,
                  receiptId,
                  savedBuyerMicroUsd: route.priceMicroUsd,
                  savedBuyerUsd: formatMicroUsd(route.priceMicroUsd),
                });
                return {
                  decision: "HOLD_REFUND",
                  httpStatus: 503,
                  contentType: "application/json; charset=utf-8",
                  bodyText: cbBody,
                  reason: "upstream_circuit_open",
                  receiptId,
                  receiptToken: signedCb.token,
                  keyId: signedCb.payload.keyId,
                  apiKeyId: apiKey.keyId,
                  network: network.caip2,
                  txHash: null,
                  grossMicroUsd: route.priceMicroUsd,
                  feeMicroUsd: 0,
                  netSellerMicroUsd: 0,
                  savedBuyerMicroUsd: route.priceMicroUsd,
                  extraHeaders: {
                    "Retry-After": String(cbCheck.retryAfterSec),
                    "X-PayProof-Circuit-State": cbCheck.state,
                  },
                };
              }

              let upstreamAttempted = false;
              const paymentResult = await executeVerifiedPayment<UpstreamCallSnapshot>({
                paymentHeader,
                requirements,
                facilitator,
                feeRateBps,
                upstreamTimeoutMs: route.upstreamTimeoutMs ?? 15_000,
                callUpstream: async (signal) => {
                  const t0 = Date.now();
                  const upstreamHeaders: Record<string, string> = {
                    Accept: "application/json",
                  };
                  const incomingCt = getHeaderSingle(req, "content-type");
                  if (incomingCt) upstreamHeaders["Content-Type"] = incomingCt;

                  upstreamAttempted = true;
                  let upstreamRes: Response;
                  try {
                    upstreamRes = await fetchImpl(targetUrl, {
                      method,
                      headers: upstreamHeaders,
                      body:
                        method === "GET" || method === "HEAD"
                          ? undefined
                          : requestBodyText,
                      signal,
                    });
                  } catch (err) {
                    if (circuitBreakerEnabled) {
                      const reason =
                        err instanceof Error && err.name === "AbortError"
                          ? "upstream_timeout"
                          : "upstream_network_error";
                      circuitBreakers.recordFailure(routeId, reason);
                    }
                    throw err;
                  }
                  if (circuitBreakerEnabled) {
                    if (upstreamRes.status >= 500) {
                      circuitBreakers.recordFailure(
                        routeId,
                        `upstream_http_${upstreamRes.status}`
                      );
                    } else {
                      circuitBreakers.recordSuccess(routeId);
                    }
                  }
                  const bodyText = await upstreamRes.text();
                  return {
                    status: upstreamRes.status,
                    contentType:
                      upstreamRes.headers.get("content-type") ?? "application/octet-stream",
                    bodyText,
                    latencyMs: Date.now() - t0,
                  };
                },
                verifyResponse: (snapshot) => {
                  const evalResult = policyRegistry.evaluateRoute(pathname, {
                    statusCode: snapshot.status,
                    contentType: snapshot.contentType,
                    bodyText: snapshot.bodyText,
                    latencyMs: snapshot.latencyMs,
                  });
                  return {
                    decision: evalResult.decision,
                    reason: evalResult.reason,
                  };
                },
              });

              if (circuitBreakerEnabled && !upstreamAttempted && cbCheck?.state === "HALF_OPEN") {
                circuitBreakers.cancelHalfOpenProbe(routeId);
              }
              const upstreamSnap = paymentResult.upstreamResult;
              const amountUsdStr =
                paymentResult.decision === "RELEASE"
                  ? formatMicroUsd(paymentResult.grossMicroUsd).replace(/^\$/, "")
                  : "0.00";

              const signed = keyRing.sign({
                receiptId,
                decision: paymentResult.decision,
                reason: paymentResult.reason,
                amountUsd: amountUsdStr,
                service: routeId,
                resource: pathname,
                upstreamStatus: upstreamSnap?.status,
                responseSha256: upstreamSnap
                  ? sha256Hex(upstreamSnap.bodyText)
                  : undefined,
                txHash: paymentResult.txHash ?? undefined,
                idempotencyKey: idempotencyKey?.trim() || undefined,
                apiKeyId: apiKey.keyId,
                network: network.caip2,
              });

              // Persist immutable settlement record in SQLite WAL ledger
              ledger.recordSettlement({
                receiptId,
                apiKeyId: apiKey.keyId,
                endpoint: `/v1/proxy/${routeId}`,
                network: network.caip2,
                decision: paymentResult.decision,
                grossMicroUsd: paymentResult.grossMicroUsd,
                feeRateBps,
                txHash: paymentResult.txHash,
              });

              if (paymentResult.decision === "RELEASE") {
                const releasedSnap = paymentResult.upstreamResult;
                return {
                  decision: "RELEASE",
                  httpStatus: releasedSnap.status,
                  contentType: releasedSnap.contentType,
                  bodyText: releasedSnap.bodyText,
                  reason: paymentResult.reason,
                  receiptId,
                  receiptToken: signed.token,
                  keyId: signed.payload.keyId,
                  apiKeyId: apiKey.keyId,
                  network: network.caip2,
                  txHash: paymentResult.txHash,
                  grossMicroUsd: paymentResult.grossMicroUsd,
                  feeMicroUsd: paymentResult.feeMicroUsd,
                  netSellerMicroUsd: paymentResult.netSellerMicroUsd,
                  savedBuyerMicroUsd: 0,
                };
              }

              const holdStatus = paymentResult.phase === "verify" ? 402 : 502;
              const holdBody = JSON.stringify({
                error: "payment_held_refunded",
                decision: "HOLD_REFUND",
                phase: paymentResult.phase,
                reason: paymentResult.reason,
                receiptId,
                savedBuyerMicroUsd: paymentResult.savedBuyerMicroUsd,
                savedBuyerUsd: formatMicroUsd(paymentResult.savedBuyerMicroUsd),
              });

              return {
                decision: "HOLD_REFUND",
                httpStatus: holdStatus,
                contentType: "application/json; charset=utf-8",
                bodyText: holdBody,
                reason: paymentResult.reason,
                receiptId,
                receiptToken: signed.token,
                keyId: signed.payload.keyId,
                apiKeyId: apiKey.keyId,
                network: network.caip2,
                txHash: null,
                grossMicroUsd: paymentResult.grossMicroUsd,
                feeMicroUsd: 0,
                netSellerMicroUsd: 0,
                savedBuyerMicroUsd: paymentResult.savedBuyerMicroUsd,
              };
            },
          });
        } catch (err) {
          if (err instanceof IdempotencyConflictError) {
            sendJson(
              res,
              409,
              {
                error: "idempotency_conflict",
                code: err.code,
                idempotencyKey: err.idempotencyKey,
                message: err.message,
              },
              rateLimitHeaders
            );
            return;
          }
          throw err;
        }

        const out = idempResult.result;
        res.writeHead(out.httpStatus, {
          ...SECURITY_HEADERS,
          ...rateLimitHeaders,
          ...(out.extraHeaders ?? {}),
          "Content-Type": out.contentType,
          "X-PayProof-Decision": out.decision,
          "X-PayProof-Settlement":
            out.decision === "RELEASE" ? "SETTLED" : "HELD_REFUNDED",
          "X-PayProof-Reason": out.reason,
          "X-PayProof-Receipt": out.receiptToken,
          "X-PayProof-Receipt-Id": out.receiptId,
          "X-PayProof-Signing-Key-Id": out.keyId,
          "X-PayProof-Key-Id": out.apiKeyId,
          "X-PayProof-Network": out.network,
          "X-PayProof-Idempotent-Replay": idempResult.replayed ? "true" : "false",
          ...(out.txHash ? { "X-PayProof-Tx-Hash": out.txHash } : {}),
        });
        res.end(out.bodyText);
        return;
      }

      sendJson(res, 404, { error: "not_found", path: pathname });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!res.headersSent) {
        sendJson(res, msg === "request_body_too_large" ? 413 : 500, {
          error: "internal_error",
          reason: msg,
        });
      } else {
        res.end();
      }
    }
  });

  let closed = false;

  return {
    server,
    ledger,
    keyRing,
    policyRegistry,
    idempotencyStore,
    facilitator,
    network,
    rateLimiter,
    circuitBreakers,
    async listen(port = 0, host = "127.0.0.1") {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      const addr = server.address() as AddressInfo;
      const actualHost = addr.address === "::" ? "127.0.0.1" : addr.address;
      return {
        port: addr.port,
        host: actualHost,
        url: `http://${actualHost}:${addr.port}`,
      };
    },
    async close() {
      if (closed) return;
      closed = true;
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
      if (ownsLedger) {
        ledger.close();
      }
    },
  };
}

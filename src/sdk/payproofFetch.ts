/**
 * PayProof minimal client SDK — zero dependencies, standard Web `fetch`.
 *
 * Matches the PayProof gateway protocol:
 * - unpaid call  -> HTTP 402, `payment-required` (base64 x402 requirement),
 *   `x-payproof-settlement: PAYMENT_REQUIRED`
 * - paid + valid -> HTTP 2xx, `x-payproof-decision: RELEASE`,
 *   `x-payproof-settlement: SETTLED`, `payment-response` (base64 receipt)
 * - paid + bad   -> `x-payproof-decision: HOLD_REFUND`,
 *   `x-payproof-settlement: NOT_SETTLED` (empty/garbage 200, 5xx, 504 timeout)
 *
 * The public sandbox (https://payproof-sandbox.vercel.app) accepts the
 * test-mode header `X-Payment: test`.
 */

/** Minimal fetch signature so a custom `fetchImpl` can be injected for tests. */
export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<Response>;

/** Verification decision returned by the PayProof gateway. */
export type PayProofDecision =
  | "RELEASE"
  | "HOLD_REFUND"
  | "PAYMENT_REQUIRED"
  | "PAYMENT_REJECTED"
  | "UNKNOWN";

/** Settlement state returned in `x-payproof-settlement`. */
export type PayProofSettlement =
  | "SETTLED"
  | "NOT_SETTLED"
  | "PAYMENT_REQUIRED"
  | "PAYMENT_REJECTED"
  | "NONE"
  | "UNKNOWN";

/** Receipt decoded from the base64 `payment-response` header (only when settled). */
export interface PayProofReceipt {
  settled: boolean;
  txHash: string;
  grossUsd: number;
  platformFeeUsd: number;
  sellerNetUsd: number;
}

/** One accepted payment option from an x402 HTTP 402 challenge. */
export interface PayProofPaymentOption {
  scheme: string;
  network: string;
  /** Price in USDC base units (6 decimals), e.g. "20000" = $0.02. */
  maxAmountRequired: string;
  resource: string;
  description?: string;
  payTo: string;
  asset: string;
  maxTimeoutSeconds?: number;
}

/** x402 payment requirement returned on HTTP 402. */
export interface PayProofPaymentRequirement {
  x402Version: number;
  accepts: PayProofPaymentOption[];
}

export interface PayProofFetchOptions {
  /**
   * Gateway base URL (e.g. `https://payproof-sandbox.vercel.app`). When set,
   * the first argument is treated as a route on that gateway
   * (e.g. `/v1/call/demo-crypto-quote?symbol=BTC&mode=ok`).
   */
  gatewayUrl?: string;
  /** HTTP method (default `GET`). */
  method?: string;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** Request body (objects are JSON-encoded and `content-type` is set). */
  body?: unknown;
  /**
   * Value for the `X-Payment` header (x402 authorization). Use `"test"` on the
   * public sandbox. When omitted the gateway answers HTTP 402.
   */
  paymentHeader?: string;
  /** Client-side timeout in milliseconds (aborts via `AbortController`). */
  timeoutMs?: number;
  /**
   * When `true`, a HOLD_REFUND decision (or a 402 payment challenge) throws a
   * typed {@link PayProofError} instead of returning `ok: false`. Default `false`.
   */
  throwOnHold?: boolean;
  /** Custom fetch implementation (defaults to global `fetch`). */
  fetchImpl?: FetchLike;
}

/** Typed result of a {@link payproofFetch} call. */
export interface PayProofFetchResult<T = unknown> {
  /** `true` only when the gateway returned RELEASE and a 2xx status. */
  ok: boolean;
  /** HTTP status returned by the gateway. */
  status: number;
  decision: PayProofDecision;
  reason: string;
  settlement: PayProofSettlement;
  /** `true` only when the payment was actually settled. */
  settled: boolean;
  /** Amount charged in USD (`0` unless settled). */
  chargedUsd: number;
  /** Parsed JSON body (raw text when the body is not JSON, `null` when empty). */
  data: T | null;
  /** Settlement receipt when settled, otherwise `null`. */
  receipt: PayProofReceipt | null;
  /** x402 payment requirement when the gateway answered HTTP 402, otherwise `null`. */
  paymentRequired: PayProofPaymentRequirement | null;
  /** The underlying `Response` (body already consumed; see `data`). */
  rawResponse: Response;
}

/** Error codes raised by the SDK. */
export type PayProofErrorCode =
  | "hold_refund"
  | "payment_required"
  | "payment_rejected"
  | "client_timeout"
  | "network_error"
  | "invalid_request"
  | "probe_failed";

/** Typed error thrown by the SDK (on HOLD when `throwOnHold`, timeouts, network failures). */
export class PayProofError extends Error {
  readonly code: PayProofErrorCode;
  readonly decision: PayProofDecision;
  readonly reason: string;
  readonly status: number;
  readonly result?: PayProofFetchResult<unknown>;

  constructor(
    message: string,
    info: {
      code: PayProofErrorCode;
      decision?: PayProofDecision;
      reason?: string;
      status?: number;
      result?: PayProofFetchResult<unknown>;
      cause?: unknown;
    }
  ) {
    super(message, info.cause !== undefined ? { cause: info.cause } : undefined);
    this.name = "PayProofError";
    this.code = info.code;
    this.decision = info.decision ?? "UNKNOWN";
    this.reason = info.reason ?? info.code;
    this.status = info.status ?? 0;
    this.result = info.result;
  }
}

function getFetch(impl?: FetchLike): FetchLike {
  if (impl) return impl;
  const g = (globalThis as { fetch?: unknown }).fetch;
  if (typeof g !== "function") {
    throw new PayProofError("global fetch is not available; pass fetchImpl", {
      code: "invalid_request",
    });
  }
  return ((input: string, init?: Parameters<FetchLike>[1]) =>
    (g as (i: string, n?: Parameters<FetchLike>[1]) => Promise<Response>)(input, init));
}

/** Decode a base64 (standard or URL-safe) JSON header without Node-only APIs. */
function decodeBase64Json(raw: string | null): unknown {
  if (!raw) return null;
  try {
    let b64 = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    while (b64.length % 4 !== 0) b64 += "=";
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  } catch {
    return null;
  }
}

function parseBody(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return text;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function asRequirement(v: unknown): PayProofPaymentRequirement | null {
  if (!isRecord(v) || !Array.isArray(v.accepts)) return null;
  return v as unknown as PayProofPaymentRequirement;
}

function asReceipt(v: unknown): PayProofReceipt | null {
  if (!isRecord(v) || typeof v.grossUsd !== "number") return null;
  return v as unknown as PayProofReceipt;
}

function joinUrl(base: string, route: string): string {
  if (/^https?:\/\//i.test(route)) return route;
  return base.replace(/\/+$/, "") + (route.startsWith("/") ? route : "/" + route);
}

interface TimedResponse {
  response: Response;
  text: string;
}

/** Run a fetch with an optional timeout; maps aborts/network errors to PayProofError. */
async function timedFetch(
  doFetch: FetchLike,
  url: string,
  init: Parameters<FetchLike>[1],
  timeoutMs: number | undefined
): Promise<TimedResponse> {
  const controller = new AbortController();
  let timedOut = false;
  const timer =
    timeoutMs !== undefined && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : undefined;
  try {
    const response = await doFetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    return { response, text };
  } catch (err) {
    if (timedOut) {
      throw new PayProofError(`PayProof request timed out after ${timeoutMs}ms`, {
        code: "client_timeout",
        reason: "client_timeout",
        cause: err,
      });
    }
    throw new PayProofError(
      `PayProof request failed: ${err instanceof Error ? err.message : String(err)}`,
      { code: "network_error", reason: "network_error", cause: err }
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function normalizeDecision(raw: string | null): PayProofDecision | null {
  if (raw === "RELEASE" || raw === "HOLD_REFUND") return raw;
  return null;
}

function normalizeSettlement(raw: string | null): PayProofSettlement {
  switch (raw) {
    case "SETTLED":
    case "NOT_SETTLED":
    case "PAYMENT_REQUIRED":
    case "PAYMENT_REJECTED":
    case "NONE":
      return raw;
    default:
      return "UNKNOWN";
  }
}

/**
 * Call a PayProof-protected endpoint and get a typed, verified result.
 *
 * ```ts
 * import { payproofFetch } from "./sdk/index.js";
 * const r = await payproofFetch<{ symbol: string; priceUsd: number }>(
 *   "https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?symbol=BTC&mode=ok",
 *   { paymentHeader: "test" }
 * );
 * if (r.ok) console.log(r.data, r.receipt?.grossUsd); // RELEASE + settled receipt
 * else console.log(r.decision, r.reason, r.chargedUsd); // HOLD_REFUND, $0
 * ```
 *
 * @param url Full gateway URL, or a route when `options.gatewayUrl` is set.
 */
export async function payproofFetch<T = unknown>(
  url: string,
  options: PayProofFetchOptions = {}
): Promise<PayProofFetchResult<T>> {
  if (typeof url !== "string" || url.trim() === "") {
    throw new PayProofError("payproofFetch: url is required", { code: "invalid_request" });
  }
  const target = options.gatewayUrl ? joinUrl(options.gatewayUrl, url) : url;
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.paymentHeader !== undefined) headers["x-payment"] = options.paymentHeader;

  let body: string | undefined;
  if (options.body !== undefined) {
    if (typeof options.body === "string") {
      body = options.body;
    } else {
      body = JSON.stringify(options.body);
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
        headers["content-type"] = "application/json";
      }
    }
  }

  const { response, text } = await timedFetch(
    getFetch(options.fetchImpl),
    target,
    { method: options.method ?? "GET", headers, body },
    options.timeoutMs
  );

  const settlementHeader = normalizeSettlement(response.headers.get("x-payproof-settlement"));
  const decisionHeader = normalizeDecision(response.headers.get("x-payproof-decision"));
  const data = parseBody(text) as T | null;

  let decision: PayProofDecision;
  let reason: string;
  let settlement: PayProofSettlement = settlementHeader;
  let paymentRequired: PayProofPaymentRequirement | null = null;

  if (response.status === 402) {
    paymentRequired =
      asRequirement(decodeBase64Json(response.headers.get("payment-required"))) ??
      asRequirement(data);
    const rejected = settlementHeader === "PAYMENT_REJECTED";
    decision = rejected ? "PAYMENT_REJECTED" : "PAYMENT_REQUIRED";
    settlement = rejected ? "PAYMENT_REJECTED" : "PAYMENT_REQUIRED";
    reason =
      response.headers.get("x-payproof-reason") ??
      (rejected ? "payment_rejected" : "payment_required");
  } else if (decisionHeader) {
    decision = decisionHeader;
    reason = response.headers.get("x-payproof-reason") ?? "unknown";
  } else {
    decision = "UNKNOWN";
    reason = response.headers.get("x-payproof-reason") ?? "not_a_payproof_response";
  }

  const receipt =
    settlement === "SETTLED" ? asReceipt(decodeBase64Json(response.headers.get("payment-response"))) : null;
  const settled = settlement === "SETTLED";
  const ok = decision === "RELEASE" && response.ok;

  const result: PayProofFetchResult<T> = {
    ok,
    status: response.status,
    decision,
    reason,
    settlement,
    settled,
    chargedUsd: settled ? (receipt?.grossUsd ?? 0) : 0,
    data,
    receipt,
    paymentRequired,
    rawResponse: response,
  };

  if (!ok && options.throwOnHold) {
    if (response.status === 402) {
      const rejected = decision === "PAYMENT_REJECTED";
      throw new PayProofError(
        rejected
          ? `PayProof rejected the payment (${reason})`
          : "PayProof payment required (HTTP 402)",
        {
          code: rejected ? "payment_rejected" : "payment_required",
          decision,
          reason,
          status: response.status,
          result: result as PayProofFetchResult<unknown>,
        }
      );
    }
    throw new PayProofError(`PayProof held the payment: ${decision} (${reason})`, {
      code: "hold_refund",
      decision,
      reason,
      status: response.status,
      result: result as PayProofFetchResult<unknown>,
    });
  }

  return result;
}

export interface ProbeEndpointOptions {
  /** Public HTTPS JSON endpoint to verify. */
  url: string;
  /** Required JSON keys (array or comma-separated string). */
  requiredFields?: string[] | string;
  /** Client-side timeout in milliseconds. */
  timeoutMs?: number;
  /** Custom fetch implementation (defaults to global `fetch`). */
  fetchImpl?: FetchLike;
}

/** Typed result of {@link probeEndpoint}. */
export interface ProbeEndpointResult {
  /** `true` when the probe ran and the endpoint would be settled (RELEASE). */
  ok: boolean;
  decision: "RELEASE" | "HOLD_REFUND";
  /** Probe settlement label: `SETTLE` or `HOLD_REFUND`. */
  settlement: string;
  reason: string;
  /** HTTP status returned by the probed endpoint (`null` if unreachable). */
  httpStatus: number | null;
  latencyMs: number | null;
  /** First part of the probed response body. */
  body: string;
  chargedUsd: number;
  url: string;
  finalUrl: string | null;
  contentType: string | null;
  bytes: number | null;
  requiredFields: string[];
}

/**
 * Ask a PayProof sandbox to verify a public HTTPS JSON endpoint for free
 * (`POST /v1/sandbox/probe`, no payment involved).
 *
 * ```ts
 * const p = await probeEndpoint("https://payproof-sandbox.vercel.app", {
 *   url: "https://jsonplaceholder.typicode.com/todos/1",
 *   requiredFields: ["id", "title"],
 * });
 * console.log(p.decision, p.reason, p.httpStatus, p.latencyMs);
 * ```
 *
 * Throws {@link PayProofError} with `code: "probe_failed"` when the sandbox
 * rejects the request (e.g. HTTP 400 `ssrf_blocked`).
 */
export async function probeEndpoint(
  gatewayBaseUrl: string,
  options: ProbeEndpointOptions
): Promise<ProbeEndpointResult> {
  if (!gatewayBaseUrl) {
    throw new PayProofError("probeEndpoint: gatewayBaseUrl is required", { code: "invalid_request" });
  }
  if (!options || typeof options.url !== "string" || options.url.trim() === "") {
    throw new PayProofError("probeEndpoint: options.url is required", { code: "invalid_request" });
  }
  const fields = options.requiredFields;
  const payload: { url: string; requiredFields?: string[] | string } = { url: options.url.trim() };
  if (fields !== undefined) payload.requiredFields = fields;

  const { response, text } = await timedFetch(
    getFetch(options.fetchImpl),
    joinUrl(gatewayBaseUrl, "/v1/sandbox/probe"),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    },
    options.timeoutMs
  );

  const json = parseBody(text);
  if (!response.ok || !isRecord(json)) {
    const errCode = isRecord(json) && typeof json.error === "string" ? json.error : `http_${response.status}`;
    const message =
      isRecord(json) && typeof json.message === "string" ? json.message : `Probe failed (HTTP ${response.status})`;
    throw new PayProofError(`PayProof probe failed: ${errCode} — ${message}`, {
      code: "probe_failed",
      reason: errCode,
      status: response.status,
    });
  }

  const decision: "RELEASE" | "HOLD_REFUND" = json.decision === "RELEASE" ? "RELEASE" : "HOLD_REFUND";
  return {
    ok: decision === "RELEASE",
    decision,
    settlement: typeof json.settlement === "string" ? json.settlement : decision === "RELEASE" ? "SETTLE" : "HOLD_REFUND",
    reason: typeof json.reason === "string" ? json.reason : "unknown",
    httpStatus: typeof json.status === "number" ? json.status : null,
    latencyMs: typeof json.latencyMs === "number" ? json.latencyMs : null,
    body: typeof json.bodySnippet === "string" ? json.bodySnippet : "",
    chargedUsd: typeof json.chargedUsd === "number" ? json.chargedUsd : 0,
    url: typeof json.url === "string" ? json.url : payload.url,
    finalUrl: typeof json.finalUrl === "string" ? json.finalUrl : null,
    contentType: typeof json.contentType === "string" ? json.contentType : null,
    bytes: typeof json.bytes === "number" ? json.bytes : null,
    requiredFields: Array.isArray(json.requiredFields) ? json.requiredFields.map(String) : [],
  };
}

/**
 * PayProof remote Streamable HTTP MCP endpoint (JSON-RPC 2.0).
 *
 * Zero-dependency Node stdlib implementation of:
 *   OPTIONS /mcp  — CORS preflight
 *   GET     /mcp  — transport metadata
 *   POST    /mcp  — MCP JSON-RPC (initialize, ping, tools/list, tools/call)
 *
 * tools/call fetches are SSRF-hardened: public http(s) only, no credentials,
 * blocked localhost / .local / .internal, private and reserved IP literals,
 * DNS-resolved private addresses, per-hop redirect re-validation, 30s timeout cap.
 */

import dns from "node:dns/promises";
import type http from "node:http";
import net from "node:net";

export const REMOTE_MCP_VERSION = "0.5.0";
export const REMOTE_MCP_MAX_BODY_BYTES = 1024 * 1024;
export const REMOTE_MCP_MAX_TIMEOUT_MS = 30_000;
export const REMOTE_MCP_MAX_REDIRECTS = 5;

const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
]);

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Mcp-Session-Id",
};

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal"];
const BLOCKED_HOSTS = new Set(["localhost", "localhost.localdomain"]);

export type DnsLookupAddress = { address: string; family: 4 | 6 };

export type DnsLookupFn = (hostname: string) => Promise<DnsLookupAddress[]>;

export type FetchLike = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: RequestRedirect;
    signal?: AbortSignal;
  }
) => Promise<Response>;

export interface RemoteMcpOptions {
  version?: string;
  fetchImpl?: FetchLike;
  dnsLookup?: DnsLookupFn;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

interface JsonRpcSuccess {
  jsonrpc: "2.0";
  id: string | number | null;
  result: unknown;
}

interface JsonRpcFailure {
  jsonrpc: "2.0";
  id: string | number | null;
  error: JsonRpcError;
}

type JsonRpcResponse = JsonRpcSuccess | JsonRpcFailure;

interface ToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError: boolean;
}

const TOOLS = [
  {
    name: "payproof_call",
    description:
      "Call a PayProof-protected x402 API endpoint with an optional paymentHeader (e.g. 'test' on the sandbox) and return the verification decision (RELEASE or HOLD_REFUND), settlement state, cost in USD, and response payload.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Full HTTP/HTTPS URL of the PayProof-protected endpoint.",
        },
        paymentHeader: {
          type: "string",
          description:
            "Optional X-Payment header value (use 'test' on https://payproof-sandbox.vercel.app). Omit to inspect the HTTP 402 payment challenge.",
        },
        method: {
          type: "string",
          description: "HTTP method (default: GET).",
          default: "GET",
        },
        headers: {
          type: "object",
          description: "Optional additional HTTP request headers.",
          additionalProperties: { type: "string" },
        },
        body: {
          type: "string",
          description: "Optional raw request body string (for POST/PUT).",
        },
        timeoutMs: {
          type: "number",
          description: "Request timeout in milliseconds (default: 10000).",
          default: 10000,
        },
      },
      required: ["url"],
    },
  },
  {
    name: "payproof_probe",
    description:
      "Probe a public HTTPS JSON endpoint via PayProof's free /v1/sandbox/probe verifier to see whether it would RELEASE or HOLD_REFUND under x402 response verification.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public HTTPS URL to probe.",
        },
        requiredFields: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of required non-null JSON keys (supports dot paths).",
        },
        rules: {
          type: "object",
          description: "Optional extra verification rules forwarded to /v1/sandbox/probe.",
        },
        timeoutMs: {
          type: "number",
          description: "Request timeout in milliseconds (default: 15000).",
          default: 15000,
        },
      },
      required: ["url"],
    },
  },
];

class SsrfBlockedError extends Error {
  readonly code = "ssrf_blocked";
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

class JsonRpcProtocolError extends Error {
  readonly rpcCode: number;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = "JsonRpcProtocolError";
    this.rpcCode = rpcCode;
  }
}

async function defaultDnsLookup(hostname: string): Promise<DnsLookupAddress[]> {
  const results = await dns.lookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));
}

function corsHeaders(extra?: Record<string, string>): Record<string, string> {
  return { ...CORS_HEADERS, ...(extra ?? {}) };
}

function sendRaw(
  res: http.ServerResponse,
  status: number,
  body: string | null,
  extraHeaders?: Record<string, string>
): void {
  const headers = corsHeaders(extraHeaders);
  if (body === null) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  if (!headers["Content-Type"]) {
    headers["Content-Type"] = "application/json; charset=utf-8";
  }
  res.writeHead(status, headers);
  res.end(body);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>
): void {
  sendRaw(res, status, JSON.stringify(body), extraHeaders);
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown
): JsonRpcFailure {
  const error: JsonRpcError = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id, error };
}

function jsonRpcResult(id: string | number | null, result: unknown): JsonRpcSuccess {
  return { jsonrpc: "2.0", id, result };
}

function normalizeId(id: unknown): string | number | null {
  if (typeof id === "string" || typeof id === "number") return id;
  return null;
}

function isNotification(msg: JsonRpcRequest): boolean {
  return msg.id === undefined;
}

async function readBodyBuffer(
  req: http.IncomingMessage,
  maxBytes: number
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

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function ipv4FromInt(value: number): string | null {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return null;
  return [
    (value >>> 24) & 255,
    (value >>> 16) & 255,
    (value >>> 8) & 255,
    value & 255,
  ].join(".");
}

function parseLooseIpv4Literal(hostname: string): string | null {
  const dotted = parseIpv4(hostname);
  if (dotted) return dotted.join(".");

  if (/^\d+$/.test(hostname)) {
    return ipv4FromInt(Number(hostname));
  }

  if (/^0x[0-9a-f]+$/i.test(hostname)) {
    return ipv4FromInt(Number.parseInt(hostname, 16));
  }

  return null;
}

function isBlockedIpv4(ip: string): boolean {
  const parts = parseIpv4(ip);
  if (!parts) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function expandIpv6(ip: string): number[] | null {
  let raw = ip.toLowerCase();
  if (raw.startsWith("[") && raw.endsWith("]")) raw = raw.slice(1, -1);
  const zone = raw.indexOf("%");
  if (zone !== -1) raw = raw.slice(0, zone);

  if (raw.includes(".")) {
    const lastColon = raw.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4 = parseIpv4(raw.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    raw = `${raw.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = raw.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (head.some((p) => p === "") || tail.some((p) => p === "")) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1) {
    if (head.length !== 8) return null;
  } else if (missing < 0) {
    return null;
  }
  const parts = halves.length === 1 ? head : [...head, ...Array(missing).fill("0"), ...tail];
  if (parts.length !== 8) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    nums.push(Number.parseInt(part, 16));
  }
  return nums;
}

function ipv4FromMappedIpv6(parts: number[]): string | null {
  const isMapped =
    parts[0] === 0 &&
    parts[1] === 0 &&
    parts[2] === 0 &&
    parts[3] === 0 &&
    parts[4] === 0 &&
    (parts[5] === 0xffff || parts[5] === 0);
  if (!isMapped) return null;
  if (parts[5] === 0 && parts[6] === 0 && (parts[7] === 0 || parts[7] === 1)) {
    return null;
  }
  return `${(parts[6] >> 8) & 255}.${parts[6] & 255}.${(parts[7] >> 8) & 255}.${parts[7] & 255}`;
}

function isBlockedIpv6(ip: string): boolean {
  const parts = expandIpv6(ip);
  if (!parts) return true;

  const mapped = ipv4FromMappedIpv6(parts);
  if (mapped) return isBlockedIpv4(mapped);

  // :: and ::1
  if (parts.every((p, i) => (i < 7 ? p === 0 : p === 0 || p === 1)) && parts[7] <= 1) {
    return true;
  }
  // fc00::/7 unique local
  if ((parts[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 link-local
  if ((parts[0] & 0xffc0) === 0xfe80) return true;
  // ff00::/8 multicast
  if ((parts[0] & 0xff00) === 0xff00) return true;
  // 2001:db8::/32 documentation
  if (parts[0] === 0x2001 && parts[1] === 0x0db8) return true;
  // 100::/64 discard prefix
  if (parts[0] === 0x0100 && parts[1] === 0 && parts[2] === 0 && parts[3] === 0) return true;
  // 2001:10::/28 ORCHID (deprecated)
  if (parts[0] === 0x2001 && (parts[1] & 0xfff0) === 0x0010) return true;

  return false;
}

function isBlockedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  const loose = parseLooseIpv4Literal(ip);
  if (loose) return isBlockedIpv4(loose);
  return true;
}

function normalizeHostname(hostname: string): string {
  return hostname.replace(/\.+$/, "").toLowerCase();
}

function isBlockedHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (!host) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (host === "metadata.google.internal") return true;
  return false;
}

export async function assertSafeRemoteUrl(
  rawUrl: string,
  options: {
    allowHttp: boolean;
    dnsLookup?: DnsLookupFn;
  }
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfBlockedError("URL is not a valid absolute URL.");
  }

  const protocol = parsed.protocol.toLowerCase();
  if (options.allowHttp) {
    if (protocol !== "http:" && protocol !== "https:") {
      throw new SsrfBlockedError("Only public http:// and https:// URLs are allowed.");
    }
  } else if (protocol !== "https:") {
    throw new SsrfBlockedError("Only public https:// URLs are allowed.");
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError("URLs with credentials are not allowed.");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!hostname) {
    throw new SsrfBlockedError("URL hostname is required.");
  }

  if (isBlockedHostname(hostname)) {
    throw new SsrfBlockedError("Local, .local, and .internal hostnames are not allowed.");
  }

  const ipFamily = net.isIP(hostname);
  const looseIpv4 = ipFamily === 0 ? parseLooseIpv4Literal(hostname) : null;
  if (ipFamily !== 0 || looseIpv4) {
    const literal = ipFamily !== 0 ? hostname : (looseIpv4 as string);
    if (isBlockedIp(literal) || (looseIpv4 !== null && isBlockedIpv4(looseIpv4))) {
      throw new SsrfBlockedError("Private, loopback, link-local, CGNAT, and reserved IP addresses are not allowed.");
    }
    return parsed;
  }

  const lookup = options.dnsLookup ?? defaultDnsLookup;
  let addresses: DnsLookupAddress[];
  try {
    addresses = await lookup(hostname);
  } catch {
    throw new SsrfBlockedError("DNS resolution failed for the requested hostname.");
  }
  if (!addresses.length) {
    throw new SsrfBlockedError("DNS resolution returned no addresses.");
  }
  for (const entry of addresses) {
    if (isBlockedIp(entry.address)) {
      throw new SsrfBlockedError("Hostname resolved to a private, loopback, link-local, CGNAT, or reserved address.");
    }
  }
  return parsed;
}

function capTimeoutMs(value: unknown, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
  return Math.min(Math.floor(n), REMOTE_MCP_MAX_TIMEOUT_MS);
}

function decodeBase64Json(raw: string | null): unknown {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(Buffer.from(raw.trim(), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function parseBodyText(text: string): unknown {
  if (!text || text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function fetchWithSsrfGuard(
  startUrl: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    timeoutMs: number;
    allowHttp: boolean;
  },
  runtime: { fetchImpl: FetchLike; dnsLookup: DnsLookupFn }
): Promise<{ response: Response; finalUrl: string; bodyText: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs);
  try {
    let current = startUrl;
    for (let hop = 0; hop <= REMOTE_MCP_MAX_REDIRECTS; hop++) {
      await assertSafeRemoteUrl(current, {
        allowHttp: init.allowHttp,
        dnsLookup: runtime.dnsLookup,
      });

      const response = await runtime.fetchImpl(current, {
        method: hop === 0 ? init.method : init.method === "GET" || init.method === "HEAD" ? init.method : "GET",
        headers: init.headers,
        body: hop === 0 && init.method !== "GET" && init.method !== "HEAD" ? init.body : undefined,
        redirect: "manual",
        signal: controller.signal,
      });

      const status = response.status;
      if (status >= 300 && status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new SsrfBlockedError("Redirect response missing Location header.");
        }
        current = new URL(location, current).toString();
        continue;
      }

      const bodyText = await response.text();
      return { response, finalUrl: current, bodyText };
    }
    throw new SsrfBlockedError("Too many redirects.");
  } finally {
    clearTimeout(timer);
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function getDotKey(obj: unknown, keyPath: string): { found: boolean; value: unknown } {
  let cur: unknown = obj;
  for (const part of keyPath.split(".")) {
    if (part === "__proto__" || part === "constructor" || part === "prototype") {
      return { found: false, value: undefined };
    }
    const rec = asRecord(cur);
    if (!rec || !Object.prototype.hasOwnProperty.call(rec, part)) {
      return { found: false, value: undefined };
    }
    cur = rec[part];
  }
  return { found: true, value: cur };
}

function verifyProbeBody(
  status: number,
  contentType: string,
  bodyText: string,
  requiredFields: string[],
  rules: Record<string, unknown> | null
): { decision: "RELEASE" | "HOLD_REFUND"; reason: string; failedRules: string[] } {
  const failedRules: string[] = [];
  if (status < 200 || status >= 300) {
    return { decision: "HOLD_REFUND", reason: `upstream_http_${status}`, failedRules };
  }
  const trimmed = bodyText.trim();
  if (!trimmed) {
    return { decision: "HOLD_REFUND", reason: "empty_body", failedRules };
  }

  const minBodyBytes =
    rules && typeof rules.minBodyBytes === "number"
      ? rules.minBodyBytes
      : rules && typeof rules.minBytes === "number"
        ? rules.minBytes
        : 0;
  if (minBodyBytes > 0 && Buffer.byteLength(trimmed, "utf8") < minBodyBytes) {
    failedRules.push(`minBodyBytes:${Buffer.byteLength(trimmed, "utf8")}<${minBodyBytes}`);
    return {
      decision: "HOLD_REFUND",
      reason: `body_too_small:${Buffer.byteLength(trimmed, "utf8")}<${minBodyBytes}`,
      failedRules,
    };
  }

  const expectsJson =
    contentType.toLowerCase().includes("json") ||
    contentType.trim() === "" ||
    requiredFields.length > 0;

  if (expectsJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { decision: "HOLD_REFUND", reason: "invalid_json", failedRules };
    }
    const rec = asRecord(parsed);
    if (!rec) {
      return { decision: "HOLD_REFUND", reason: "non_object_json", failedRules };
    }
    if (Object.keys(rec).length === 0) {
      return { decision: "HOLD_REFUND", reason: "empty_json_object", failedRules };
    }
    if ("error" in rec && rec.error) {
      return { decision: "HOLD_REFUND", reason: "masked_error_in_200", failedRules };
    }
    for (const field of requiredFields) {
      const { found, value } = getDotKey(rec, field);
      if (!found || value === undefined || value === null || value === "") {
        failedRules.push(`missing_required_field:${field}`);
        return {
          decision: "HOLD_REFUND",
          reason: `missing_required_field:${field}`,
          failedRules,
        };
      }
    }
    if (rules && rules.rejectEmptyArrays === true) {
      const stack: unknown[] = [rec];
      while (stack.length) {
        const cur = stack.pop();
        if (Array.isArray(cur)) {
          if (cur.length === 0) {
            failedRules.push("empty_array_rejected");
            return { decision: "HOLD_REFUND", reason: "empty_array_rejected", failedRules };
          }
          for (const item of cur) stack.push(item);
        } else {
          const nested = asRecord(cur);
          if (nested) {
            for (const value of Object.values(nested)) stack.push(value);
          }
        }
      }
    }
    return { decision: "RELEASE", reason: "ok", failedRules };
  }

  if (contentType.toLowerCase().includes("text/html") || /^<!doctype html|<html/i.test(trimmed)) {
    return { decision: "HOLD_REFUND", reason: "html_response_in_200", failedRules };
  }
  return { decision: "RELEASE", reason: "ok", failedRules };
}

function toolTextResult(payload: unknown, isError: boolean): ToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    isError,
  };
}

async function handlePayproofCall(
  args: Record<string, unknown>,
  runtime: { fetchImpl: FetchLike; dnsLookup: DnsLookupFn }
): Promise<ToolCallResult> {
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) {
    throw new JsonRpcProtocolError(-32602, "payproof_call requires a non-empty 'url' string.");
  }

  const method =
    typeof args.method === "string" && args.method.trim()
      ? args.method.trim().toUpperCase()
      : "GET";
  const timeoutMs = capTimeoutMs(args.timeoutMs, 10_000);
  const headers: Record<string, string> = {};
  const extra = asRecord(args.headers);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  if (typeof args.paymentHeader === "string" && args.paymentHeader.length > 0) {
    headers["X-Payment"] = args.paymentHeader;
  }

  try {
    const { response, bodyText } = await fetchWithSsrfGuard(
      url,
      {
        method,
        headers,
        body: typeof args.body === "string" ? args.body : undefined,
        timeoutMs,
        allowHttp: true,
      },
      runtime
    );

    const payload = parseBodyText(bodyText);
    const decisionHeader = (response.headers.get("x-payproof-decision") || "").toUpperCase();
    const settlementHeader = (response.headers.get("x-payproof-settlement") || "").toUpperCase();
    const reason = response.headers.get("x-payproof-reason") || "";
    const receipt = decodeBase64Json(response.headers.get("payment-response"));
    const paymentRequired = decodeBase64Json(response.headers.get("payment-required"));
    const receiptRec = asRecord(receipt);

    let decision = decisionHeader || "UNKNOWN";
    if (decision === "UNKNOWN") {
      if (response.status === 402) decision = "PAYMENT_REQUIRED";
      else if (response.status >= 200 && response.status < 300 && receiptRec?.settled) decision = "RELEASE";
      else if (response.status >= 500) decision = "HOLD_REFUND";
    }

    const settled =
      decision === "RELEASE" &&
      (settlementHeader === "SETTLED" || Boolean(receiptRec?.settled));
    const costUsd = settled && typeof receiptRec?.grossUsd === "number" ? receiptRec.grossUsd : 0;

    const result = {
      ok: response.ok && decision === "RELEASE",
      status: response.status,
      decision,
      settlement:
        settlementHeader ||
        (settled ? "SETTLED" : response.status === 402 ? "PAYMENT_REQUIRED" : "NOT_SETTLED"),
      reason,
      settled,
      costUsd,
      receipt,
      paymentRequired,
      payload,
    };
    return toolTextResult(result, false);
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return toolTextResult(
        { ok: false, error: "ssrf_blocked", message: err.message, decision: "HOLD_REFUND" },
        true
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    return toolTextResult({ ok: false, error: message }, true);
  }
}

async function handlePayproofProbe(
  args: Record<string, unknown>,
  runtime: { fetchImpl: FetchLike; dnsLookup: DnsLookupFn }
): Promise<ToolCallResult> {
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) {
    throw new JsonRpcProtocolError(-32602, "payproof_probe requires a non-empty 'url' string.");
  }

  const timeoutMs = capTimeoutMs(args.timeoutMs, 15_000);
  const requiredFields = Array.isArray(args.requiredFields)
    ? args.requiredFields.map(String)
    : [];
  const rules = asRecord(args.rules);

  try {
    const started = Date.now();
    const { response, finalUrl, bodyText } = await fetchWithSsrfGuard(
      url,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        timeoutMs,
        allowHttp: false,
      },
      runtime
    );
    const contentType = response.headers.get("content-type") || "";
    const verified = verifyProbeBody(
      response.status,
      contentType,
      bodyText,
      requiredFields,
      rules
    );
    const result = {
      ok: verified.decision === "RELEASE",
      url,
      finalUrl,
      status: response.status,
      httpStatus: response.status,
      latencyMs: Date.now() - started,
      decision: verified.decision,
      settlement: verified.decision === "RELEASE" ? "SETTLE" : "HOLD_REFUND",
      chargedUsd: 0,
      reason: verified.reason,
      contentType,
      bytes: Buffer.byteLength(bodyText, "utf8"),
      requiredFields,
      bodySnippet: bodyText.slice(0, 500),
      rulesChecked: {
        requireKeys: requiredFields,
        minBodyBytes:
          rules && typeof rules.minBodyBytes === "number"
            ? rules.minBodyBytes
            : rules && typeof rules.minBytes === "number"
              ? rules.minBytes
              : 0,
        rejectEmptyArrays: Boolean(rules && rules.rejectEmptyArrays === true),
      },
      failedRules: verified.failedRules,
    };
    return toolTextResult(result, false);
  } catch (err) {
    if (err instanceof SsrfBlockedError) {
      return toolTextResult(
        {
          ok: false,
          httpStatus: 400,
          decision: "HOLD_REFUND",
          error: "ssrf_blocked",
          message: err.message,
        },
        true
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    return toolTextResult({ ok: false, error: message, decision: "HOLD_REFUND" }, true);
  }
}

function resolveProtocolVersion(params: unknown): string {
  const rec = asRecord(params);
  const requested = rec && typeof rec.protocolVersion === "string" ? rec.protocolVersion : "";
  if (requested && SUPPORTED_PROTOCOL_VERSIONS.has(requested) && requested !== DEFAULT_PROTOCOL_VERSION) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

async function dispatchMethod(
  method: string,
  params: unknown,
  runtime: { version: string; fetchImpl: FetchLike; dnsLookup: DnsLookupFn }
): Promise<unknown> {
  if (method === "initialize") {
    return {
      protocolVersion: resolveProtocolVersion(params),
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "payproof", version: runtime.version },
    };
  }
  if (method === "ping") {
    return {};
  }
  if (method === "tools/list") {
    return { tools: TOOLS };
  }
  if (method === "tools/call") {
    const rec = asRecord(params);
    if (!rec || typeof rec.name !== "string" || rec.name.trim() === "") {
      throw new JsonRpcProtocolError(-32602, "tools/call requires params.name.");
    }
    const args = asRecord(rec.arguments) ?? {};
    if (rec.name === "payproof_call") {
      return handlePayproofCall(args, runtime);
    }
    if (rec.name === "payproof_probe") {
      return handlePayproofProbe(args, runtime);
    }
    throw new JsonRpcProtocolError(-32602, `Unknown tool: ${rec.name}`);
  }
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return undefined;
  }
  throw new JsonRpcProtocolError(-32601, `Method not found: ${method}`);
}

async function handleSingleRpc(
  raw: unknown,
  runtime: { version: string; fetchImpl: FetchLike; dnsLookup: DnsLookupFn }
): Promise<JsonRpcResponse | "notification" | JsonRpcFailure> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return jsonRpcError(null, -32600, "Invalid Request");
  }
  const msg = raw as JsonRpcRequest;
  const id = normalizeId(msg.id);

  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || msg.method.trim() === "") {
    return jsonRpcError(id, -32600, "Invalid Request");
  }

  if (isNotification(msg)) {
    if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
      return "notification";
    }
    // Other notifications are accepted with no response body content.
    try {
      await dispatchMethod(msg.method, msg.params, runtime);
    } catch {
      // Notifications never produce a JSON-RPC response.
    }
    return "notification";
  }

  try {
    const result = await dispatchMethod(msg.method, msg.params, runtime);
    return jsonRpcResult(id, result ?? {});
  } catch (err) {
    if (err instanceof JsonRpcProtocolError) {
      return jsonRpcError(id, err.rpcCode, err.message);
    }
    const message = err instanceof Error ? err.message : String(err);
    return jsonRpcError(id, -32603, message);
  }
}

export async function handleRemoteMcpRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  options: RemoteMcpOptions = {}
): Promise<void> {
  const method = (req.method ?? "GET").toUpperCase();
  const version = options.version ?? REMOTE_MCP_VERSION;
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch as FetchLike);
  const dnsLookup = options.dnsLookup ?? defaultDnsLookup;
  const runtime = { version, fetchImpl, dnsLookup };

  if (method === "OPTIONS") {
    sendRaw(res, 204, null);
    return;
  }

  if (method === "GET") {
    sendJson(res, 200, {
      name: "payproof",
      version,
      transport: "streamable-http",
      tools: ["payproof_call", "payproof_probe"],
      links: {
        x402: "/.well-known/x402",
        openapi: "/openapi.json",
        llms: "/llms.txt",
      },
    });
    return;
  }

  if (method !== "POST") {
    sendJson(res, 405, { error: "method_not_allowed", allowedMethods: ["GET", "POST", "OPTIONS"] });
    return;
  }

  let buf: Buffer;
  try {
    buf = await readBodyBuffer(req, REMOTE_MCP_MAX_BODY_BYTES);
  } catch (err) {
    const tooLarge = err instanceof Error && err.message === "request_body_too_large";
    sendJson(res, tooLarge ? 413 : 400, jsonRpcError(null, -32700, tooLarge ? "Request body too large" : "Parse error"));
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString("utf8") || "");
  } catch {
    sendJson(res, 400, jsonRpcError(null, -32700, "Parse error"));
    return;
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      sendJson(res, 200, jsonRpcError(null, -32600, "Invalid Request"));
      return;
    }
    const responses: JsonRpcResponse[] = [];
    let sawRequest = false;
    for (const item of parsed) {
      const handled = await handleSingleRpc(item, runtime);
      if (handled === "notification") continue;
      sawRequest = true;
      responses.push(handled);
    }
    if (!sawRequest) {
      sendRaw(res, 202, null);
      return;
    }
    sendJson(res, 200, responses);
    return;
  }

  const handled = await handleSingleRpc(parsed, runtime);
  if (handled === "notification") {
    sendRaw(res, 202, null);
    return;
  }
  sendJson(res, 200, handled);
}

export function getRemoteMcpCorsHeaders(): Record<string, string> {
  return { ...CORS_HEADERS };
}

/**
 * PayProof Zero-Dependency TypeScript Seller Middleware (Step 46)
 *
 * Lets any API seller (Express, Node http, or Next.js Route Handlers)
 * protect an endpoint with response-verified x402 settlement in ~5 lines:
 *
 *   app.get("/api/quote", payproofSellerMiddleware({ priceUsd: 0.02, settle }), handler);
 *
 * Settlement only fires when the handler returns a valid, non-empty JSON 2xx
 * response matching any configured requiredKeys. On 5xx, invalid JSON, or
 * empty/null JSON 200s, settle() is skipped and X-PayProof-Decision: HOLD_REFUND
 * is attached.
 */

import type { IncomingMessage, ServerResponse } from "node:http";

export type SellerDecision = "RELEASE" | "HOLD_REFUND" | "PAYMENT_REQUIRED";

export interface SellerVerifyRules {
  /** Required non-null JSON keys (supports dot-notation like "data.price"). */
  requiredKeys?: string[];
  /** Reject responses that look like masked errors in HTTP 200. Default: true. */
  rejectErrorOnlyJson?: boolean;
  /** Minimum non-whitespace UTF-8 body byte length required for RELEASE. */
  minBodyBytes?: number;
  /** When true, reject any JSON response containing an empty array anywhere in its tree. */
  rejectEmptyArrays?: boolean;
}

export interface SellerVerificationResult {
  ok: boolean;
  decision: "RELEASE" | "HOLD_REFUND";
  reason: string;
  parsedBody: unknown;
}

export interface SellerSettlementContext {
  paymentHeader: string;
  statusCode: number;
  body: unknown;
  priceUsd: number;
  resource: string;
}

export interface SellerSettlementReceipt {
  settled: boolean;
  txHash?: string;
  grossUsd?: number;
  platformFeeUsd?: number;
  sellerNetUsd?: number;
}

export type SettleCallback = (
  ctx: SellerSettlementContext
) => Promise<SellerSettlementReceipt | void> | SellerSettlementReceipt | void;

export interface PayproofSellerOptions {
  /** Price per verified call in USD (e.g. 0.02). */
  priceUsd: number;
  /** Settlement callback invoked ONLY when response verification returns RELEASE. */
  settle: SettleCallback;
  /** Optional x402 network identifier for 402 challenges (default: "eip155:84532"). */
  network?: string;
  /** Optional payTo wallet address for 402 challenges. */
  payTo?: string;
  /** Optional USDC asset contract for 402 challenges. */
  asset?: string;
  /** Optional payment header name (default: "x-payment"). */
  paymentHeaderName?: string;
  /** Optional response verification rules. */
  rules?: SellerVerifyRules;
}

const SELLER_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function hasDotKey(obj: unknown, keyPath: string): boolean {
  let cur: unknown = obj;
  for (const part of keyPath.split(".")) {
    if (SELLER_PROTO_KEYS.has(part)) return false;
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return false;
    const rec = cur as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(rec, part)) return false;
    cur = rec[part];
  }
  return cur !== null && cur !== undefined && cur !== "";
}

function inspectSellerJson(root: unknown): {
  hasMeaningfulData: boolean;
  hasEmptyArray: boolean;
  onlyProtoKeys: boolean;
} {
  let hasMeaningfulData = false;
  let hasEmptyArray = false;
  let onlyProtoKeys = false;

  if (root !== null && typeof root === "object" && !Array.isArray(root)) {
    const rootKeys = Object.keys(root as Record<string, unknown>);
    if (rootKeys.length > 0 && rootKeys.every((k) => SELLER_PROTO_KEYS.has(k))) {
      onlyProtoKeys = true;
    }
  }

  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || cur === undefined) continue;
    if (Array.isArray(cur)) {
      if (cur.length === 0) {
        hasEmptyArray = true;
      } else {
        for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      }
      continue;
    }
    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      for (const key of Object.keys(rec)) {
        if (SELLER_PROTO_KEYS.has(key)) continue;
        stack.push(rec[key]);
      }
      continue;
    }
    if (typeof cur === "string") {
      if (cur.trim().length > 0) hasMeaningfulData = true;
    } else if (typeof cur === "number" || typeof cur === "boolean") {
      hasMeaningfulData = true;
    }
  }

  return { hasMeaningfulData, hasEmptyArray, onlyProtoKeys };
}

function isSellerMaskedError(rec: Record<string, unknown>): boolean {
  const hasOwn = (k: string) => Object.prototype.hasOwnProperty.call(rec, k);
  if (hasOwn("error")) {
    const err = rec.error;
    if (typeof err === "string" && err.trim().length > 0) return true;
    if (err === true) return true;
    if (err !== null && typeof err === "object") {
      if (Array.isArray(err) ? err.length > 0 : Object.keys(err).length > 0) return true;
    }
  }
  if (hasOwn("ok") && rec.ok === false) return true;
  if (hasOwn("success") && rec.success === false) return true;
  if (hasOwn("status") && typeof rec.status === "string") {
    const st = rec.status.trim().toLowerCase();
    if (st === "error" || st === "fail" || st === "failed" || st === "failure") return true;
  }
  return false;
}

/**
 * Pure verifier for seller HTTP responses before x402 settlement.
 */
export function verifySellerResponse(
  statusCode: number,
  rawBody: string | Buffer | unknown,
  rules: SellerVerifyRules = {}
): SellerVerificationResult {
  if (statusCode < 200 || statusCode >= 300) {
    return {
      ok: false,
      decision: "HOLD_REFUND",
      reason: `non_2xx_status_${statusCode}`,
      parsedBody: null,
    };
  }

  let parsed: unknown;
  let trimmedText: string | undefined;
  if (typeof rawBody === "string" || Buffer.isBuffer(rawBody)) {
    const rawText = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody;
    const stripped = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
    trimmedText = stripped.trim();
    if (trimmedText.length === 0) {
      return {
        ok: false,
        decision: "HOLD_REFUND",
        reason: "empty_body",
        parsedBody: null,
      };
    }
    if (
      rules.minBodyBytes !== undefined &&
      Buffer.byteLength(trimmedText, "utf8") < rules.minBodyBytes
    ) {
      return {
        ok: false,
        decision: "HOLD_REFUND",
        reason: `body_too_small:${Buffer.byteLength(trimmedText, "utf8")}<${rules.minBodyBytes}`,
        parsedBody: null,
      };
    }
    try {
      parsed = JSON.parse(trimmedText);
    } catch {
      return {
        ok: false,
        decision: "HOLD_REFUND",
        reason: "invalid_json",
        parsedBody: null,
      };
    }
  } else {
    parsed = rawBody;
  }

  if (parsed === null || parsed === undefined) {
    return {
      ok: false,
      decision: "HOLD_REFUND",
      reason: "null_json_body",
      parsedBody: parsed,
    };
  }

  if (typeof parsed !== "object") {
    return {
      ok: false,
      decision: "HOLD_REFUND",
      reason: typeof parsed === "string" && parsed.trim().length === 0 ? "empty_string_json" : "non_object_json",
      parsedBody: parsed,
    };
  }

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) {
      return {
        ok: false,
        decision: "HOLD_REFUND",
        reason: "empty_json_array",
        parsedBody: parsed,
      };
    }
  } else {
    const rec = parsed as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length === 0) {
      return {
        ok: false,
        decision: "HOLD_REFUND",
        reason: "empty_json_object",
        parsedBody: parsed,
      };
    }

    const rejectErrorOnly = rules.rejectErrorOnlyJson !== false;
    if (rejectErrorOnly && isSellerMaskedError(rec)) {
      return {
        ok: false,
        decision: "HOLD_REFUND",
        reason: "error_only_json_200",
        parsedBody: parsed,
      };
    }
  }

  const tree = inspectSellerJson(parsed);
  if (tree.onlyProtoKeys) {
    return {
      ok: false,
      decision: "HOLD_REFUND",
      reason: "prototype_pollution_payload",
      parsedBody: parsed,
    };
  }

  const requiredKeys = rules.requiredKeys ?? [];
  if (requiredKeys.length > 0) {
    const missing = requiredKeys.filter((k) => !hasDotKey(parsed, k));
    if (missing.length > 0) {
      return {
        ok: false,
        decision: "HOLD_REFUND",
        reason: `missing_required_keys:${missing.join(",")}`,
        parsedBody: parsed,
      };
    }
  }

  if (rules.rejectEmptyArrays && tree.hasEmptyArray) {
    return {
      ok: false,
      decision: "HOLD_REFUND",
      reason: "empty_array_rejected",
      parsedBody: parsed,
    };
  }

  if (!tree.hasMeaningfulData) {
    return {
      ok: false,
      decision: "HOLD_REFUND",
      reason: "empty_nested_payload",
      parsedBody: parsed,
    };
  }

  return {
    ok: true,
    decision: "RELEASE",
    reason: "verified_json_200",
    parsedBody: parsed,
  };
}

function buildPaymentRequiredHeader(options: PayproofSellerOptions, resource: string): string {
  const microUnits = String(Math.max(1, Math.round(options.priceUsd * 1_000_000)));
  const challenge = {
    x402Version: 1,
    accepts: [
      {
        scheme: "exact",
        network: options.network ?? "eip155:84532",
        maxAmountRequired: microUnits,
        resource,
        payTo: options.payTo ?? "0x0000000000000000000000000000000000000001",
        asset: options.asset ?? "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
        maxTimeoutSeconds: 30,
      },
    ],
  };
  return Buffer.from(JSON.stringify(challenge), "utf8").toString("base64");
}

function encodeReceiptHeader(receipt: SellerSettlementReceipt | void, priceUsd: number): string {
  const normalized: SellerSettlementReceipt = {
    settled: receipt?.settled ?? true,
    txHash: receipt?.txHash ?? `0xpayproof_${Date.now().toString(16)}`,
    grossUsd: receipt?.grossUsd ?? priceUsd,
    platformFeeUsd: receipt?.platformFeeUsd ?? Number((priceUsd * 0.05).toFixed(6)),
    sellerNetUsd: receipt?.sellerNetUsd ?? Number((priceUsd * 0.95).toFixed(6)),
  };
  return Buffer.from(JSON.stringify(normalized), "utf8").toString("base64");
}

export type ExpressLikeMiddleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void | Promise<void>
) => void;

/**
 * Express / Connect / Node http middleware that buffers the seller's JSON
 * response, verifies it, and settles ONLY on RELEASE.
 */
export function payproofSellerMiddleware(options: PayproofSellerOptions): ExpressLikeMiddleware {
  const headerName = (options.paymentHeaderName ?? "x-payment").toLowerCase();

  return (req, res, next) => {
    const rawHeader = req.headers[headerName];
    const paymentHeader = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const resource = req.url ?? "/";

    if (!paymentHeader || paymentHeader.trim().length === 0) {
      const challengeB64 = buildPaymentRequiredHeader(options, resource);
      res.statusCode = 402;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Payment-Required", challengeB64);
      res.setHeader("X-PayProof-Decision", "PAYMENT_REQUIRED");
      res.setHeader("X-PayProof-Settlement", "PAYMENT_REQUIRED");
      res.end(
        JSON.stringify({
          error: "payment_required",
          priceUsd: options.priceUsd,
          resource,
        })
      );
      return;
    }

    const chunks: Buffer[] = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);
    const origWriteHead = res.writeHead.bind(res);
    let capturedStatus: number | undefined;
    let flushed = false;

    const toBuffer = (chunk: unknown, encoding?: BufferEncoding): Buffer => {
      if (Buffer.isBuffer(chunk)) return chunk;
      if (chunk instanceof Uint8Array) return Buffer.from(chunk);
      return Buffer.from(String(chunk), encoding ?? "utf8");
    };

    res.writeHead = ((
      statusCode: number,
      statusMessageOrHeaders?: unknown,
      maybeHeaders?: unknown
    ) => {
      capturedStatus = statusCode;
      res.statusCode = statusCode;
      const hdrs =
        typeof statusMessageOrHeaders === "string"
          ? maybeHeaders
          : statusMessageOrHeaders;
      if (hdrs && typeof hdrs === "object" && !Array.isArray(hdrs)) {
        for (const [k, v] of Object.entries(hdrs as Record<string, string | string[] | number>)) {
          if (v !== undefined) res.setHeader(k, v);
        }
      }
      return res;
    }) as typeof res.writeHead;

    res.write = ((
      chunk: unknown,
      encodingOrCb?: BufferEncoding | ((error: Error | null | undefined) => void),
      cb?: (error: Error | null | undefined) => void
    ) => {
      const encoding = typeof encodingOrCb === "string" ? encodingOrCb : undefined;
      if (chunk !== undefined && chunk !== null) {
        chunks.push(toBuffer(chunk, encoding));
      }
      const done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      if (done) done(null);
      return true;
    }) as typeof res.write;

    res.end = ((
      chunkOrCb?: unknown,
      encodingOrCb?: BufferEncoding | (() => void),
      cb?: () => void
    ) => {
      if (flushed) return res;
      flushed = true;

      let done: (() => void) | undefined;
      if (typeof chunkOrCb === "function") {
        done = chunkOrCb as () => void;
      } else {
        const encoding = typeof encodingOrCb === "string" ? encodingOrCb : undefined;
        if (chunkOrCb !== undefined && chunkOrCb !== null) {
          chunks.push(toBuffer(chunkOrCb, encoding));
        }
        done = typeof encodingOrCb === "function" ? encodingOrCb : cb;
      }

      const bodyBuffer = Buffer.concat(chunks);
      const statusCode = capturedStatus ?? res.statusCode ?? 200;
      const verdict = verifySellerResponse(statusCode, bodyBuffer, options.rules);

      void (async () => {
        try {
          if (verdict.ok) {
            const receipt = await options.settle({
              paymentHeader: paymentHeader.trim(),
              statusCode,
              body: verdict.parsedBody,
              priceUsd: options.priceUsd,
              resource,
            });
            res.setHeader("X-PayProof-Decision", "RELEASE");
            res.setHeader("X-PayProof-Settlement", "SETTLED");
            res.setHeader("X-PayProof-Reason", verdict.reason);
            res.setHeader("Payment-Response", encodeReceiptHeader(receipt, options.priceUsd));
          } else {
            res.setHeader("X-PayProof-Decision", "HOLD_REFUND");
            res.setHeader("X-PayProof-Settlement", "NOT_SETTLED");
            res.setHeader("X-PayProof-Reason", verdict.reason);
          }
        } catch (err) {
          res.setHeader("X-PayProof-Decision", "HOLD_REFUND");
          res.setHeader("X-PayProof-Settlement", "NOT_SETTLED");
          res.setHeader(
            "X-PayProof-Reason",
            `settlement_error:${err instanceof Error ? err.message : String(err)}`
          );
        }

        res.writeHead = origWriteHead;
        res.write = origWrite;
        res.end = origEnd;
        res.statusCode = statusCode;
        origEnd(bodyBuffer, done);
      })();

      return res;
    }) as typeof res.end;

    void next();
  };
}

/**
 * Next.js App Router / Web Fetch Route Handler wrapper.
 */
export function withPayproofSeller(
  handler: (req: Request) => Promise<Response> | Response,
  options: PayproofSellerOptions
): (req: Request) => Promise<Response> {
  const headerName = options.paymentHeaderName ?? "x-payment";

  return async (req: Request): Promise<Response> => {
    const paymentHeader = req.headers.get(headerName);
    const resource = new URL(req.url, "http://localhost").pathname;

    if (!paymentHeader || paymentHeader.trim().length === 0) {
      return new Response(
        JSON.stringify({
          error: "payment_required",
          priceUsd: options.priceUsd,
          resource,
        }),
        {
          status: 402,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Payment-Required": buildPaymentRequiredHeader(options, resource),
            "X-PayProof-Decision": "PAYMENT_REQUIRED",
            "X-PayProof-Settlement": "PAYMENT_REQUIRED",
          },
        }
      );
    }

    const upstream = await handler(req);
    const rawText = await upstream.text();
    const verdict = verifySellerResponse(upstream.status, rawText, options.rules);

    const headers = new Headers(upstream.headers);
    if (verdict.ok) {
      const receipt = await options.settle({
        paymentHeader: paymentHeader.trim(),
        statusCode: upstream.status,
        body: verdict.parsedBody,
        priceUsd: options.priceUsd,
        resource,
      });
      headers.set("X-PayProof-Decision", "RELEASE");
      headers.set("X-PayProof-Settlement", "SETTLED");
      headers.set("X-PayProof-Reason", verdict.reason);
      headers.set("Payment-Response", encodeReceiptHeader(receipt, options.priceUsd));
    } else {
      headers.set("X-PayProof-Decision", "HOLD_REFUND");
      headers.set("X-PayProof-Settlement", "NOT_SETTLED");
      headers.set("X-PayProof-Reason", verdict.reason);
    }

    return new Response(rawText, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    });
  };
}

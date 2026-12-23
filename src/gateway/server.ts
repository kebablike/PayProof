import crypto from "node:crypto";
import http from "node:http";
import type { ServiceConfig } from "./types.js";
import { verifyUpstreamResponse } from "../verifier/verify.js";
import {
  buildPaymentRequirement,
  encodeHeaderJson,
  TestModeX402Facilitator,
  type PaymentFacilitator,
} from "../payments/x402.js";
import { ServiceStore } from "../db/store.js";
import { CallLedger } from "../db/ledger.js";
import { renderSellerPageHtml } from "../dashboard/sellerPage.js";
import { renderDashboardPageHtml } from "../dashboard/dashboardPage.js";
import { renderLandingPageHtml } from "../dashboard/landingPage.js";

export interface GatewayOptions {
  services?: ServiceConfig[];
  store?: ServiceStore;
  storagePath?: string;
  ledger?: CallLedger;
  ledgerPath?: string;
  facilitator?: PaymentFacilitator;
  requirePayment?: boolean;
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

export function createGatewayServer(options: GatewayOptions) {
  const store =
    options.store ??
    new ServiceStore(options.services ?? [], options.storagePath);
  const ledger = options.ledger ?? new CallLedger(options.ledgerPath);
  const facilitator = options.facilitator ?? new TestModeX402Facilitator();
  const requirePayment = options.requirePayment ?? true;

  return http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");

    // Public landing page
    if (reqUrl.pathname === "/" && req.method === "GET") {
      const html = renderLandingPageHtml();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(html)) });
      res.end(html);
      return;
    }

    if (reqUrl.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "payproof-gateway" }));
      return;
    }

    // Seller onboarding page
    if (reqUrl.pathname === "/seller" && req.method === "GET") {
      const html = renderSellerPageHtml();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(html)) });
      res.end(html);
      return;
    }

    // Live dashboard page
    if (reqUrl.pathname === "/dashboard" && req.method === "GET") {
      const html = renderDashboardPageHtml();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "content-length": String(Buffer.byteLength(html)) });
      res.end(html);
      return;
    }

    // Dashboard metrics JSON API
    if (reqUrl.pathname === "/v1/metrics" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(ledger.getSummary()));
      return;
    }

    // Machine-readable service catalog for AI agents
    if (reqUrl.pathname === "/v1/services" && req.method === "GET") {
      const list = store.list().map((s) => ({
        id: s.id,
        name: s.name,
        callPath: `/v1/call/${s.id}`,
        priceUsd: s.priceUsd,
        currency: "USD",
        paymentProtocol: "x402",
        timeoutMs: s.timeoutMs,
        requiredFields: s.requiredFields ?? [],
      }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ services: list }));
      return;
    }

    // Register a new seller service
    if (reqUrl.pathname === "/v1/services" && req.method === "POST") {
      try {
        const body = (await readJsonBody(req)) as Partial<ServiceConfig> | null;
        if (!body || typeof body !== "object") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON body" }));
          return;
        }
        const added = store.add({
          id: String(body.id ?? ""),
          name: String(body.name ?? ""),
          upstreamUrl: String(body.upstreamUrl ?? ""),
          priceUsd: Number(body.priceUsd),
          timeoutMs: Number(body.timeoutMs ?? 3000),
          sellerAddress: body.sellerAddress
            ? String(body.sellerAddress)
            : undefined,
          requiredFields: Array.isArray(body.requiredFields)
            ? body.requiredFields.map(String)
            : [],
        });
        if (!added.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: added.error }));
          return;
        }
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            service: added.service,
            callPath: `/v1/call/${added.service.id}`,
          })
        );
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Malformed JSON request" }));
      }
      return;
    }

    // Proxy route: /v1/call/:serviceId
    const match = reqUrl.pathname.match(/^\/v1\/call\/([a-zA-Z0-9_-]+)$/);
    if (match) {
      const serviceId = match[1];
      const service = store.get(serviceId);

      if (!service) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `Unknown service: ${serviceId}` }));
        return;
      }

      // Step A: Verify x402 payment authorization (do NOT settle yet!)
      let verifiedPayload = undefined;
      if (requirePayment && service.priceUsd > 0) {
        const rawPayment =
          (req.headers["payment-signature"] as string | undefined) ??
          (req.headers["x-payment"] as string | undefined);

        const requirement = buildPaymentRequirement(service, reqUrl.pathname);

        if (!rawPayment) {
          ledger.record({
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            serviceId: service.id,
            upstreamStatus: 402,
            latencyMs: 0,
            decision: "UNPAID",
            reason: "payment_required",
            settlement: "PAYMENT_REQUIRED",
            priceUsd: service.priceUsd,
            grossUsd: 0,
            sellerNetUsd: 0,
            platformFeeUsd: 0,
            savedForAgentUsd: 0,
          });
          res.writeHead(402, {
            "content-type": "application/json",
            "payment-required": encodeHeaderJson(requirement),
            "x-payproof-service": service.id,
            "x-payproof-settlement": "PAYMENT_REQUIRED",
          });
          res.end(JSON.stringify(requirement));
          return;
        }

        const check = await facilitator.verify(rawPayment, service);
        if (!check.valid || !check.payload) {
          ledger.record({
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            serviceId: service.id,
            upstreamStatus: 402,
            latencyMs: 0,
            decision: "UNPAID",
            reason: check.reason,
            settlement: "PAYMENT_REJECTED",
            priceUsd: service.priceUsd,
            grossUsd: 0,
            sellerNetUsd: 0,
            platformFeeUsd: 0,
            savedForAgentUsd: 0,
          });
          res.writeHead(402, {
            "content-type": "application/json",
            "payment-required": encodeHeaderJson(requirement),
            "x-payproof-service": service.id,
            "x-payproof-settlement": "PAYMENT_REJECTED",
            "x-payproof-reason": check.reason,
          });
          res.end(
            JSON.stringify({
              error: "Invalid x402 payment authorization",
              reason: check.reason,
              ...requirement,
            })
          );
          return;
        }
        verifiedPayload = check.payload;
      }

      // Step B: Call upstream seller & verify response quality
      const targetUrl = new URL(service.upstreamUrl);
      reqUrl.searchParams.forEach((value, key) => {
        targetUrl.searchParams.set(key, value);
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), service.timeoutMs);
      const startedAt = Date.now();

      try {
        const upstreamRes = await fetch(targetUrl, {
          method: req.method ?? "GET",
          signal: controller.signal,
        });
        const latencyMs = Date.now() - startedAt;
        const bodyText = await upstreamRes.text();
        const contentType =
          upstreamRes.headers.get("content-type") ?? "application/json";

        const verdict = verifyUpstreamResponse({
          statusCode: upstreamRes.status,
          contentType,
          bodyText,
          requiredFields: service.requiredFields,
        });

        // Step C: Settle ONLY if quality verifier returned RELEASE!
        const headers: Record<string, string> = {
          "content-type": contentType,
          "x-payproof-service": service.id,
          "x-payproof-latency-ms": String(latencyMs),
          "x-payproof-upstream-status": String(upstreamRes.status),
          "x-payproof-decision": verdict.decision,
          "x-payproof-reason": verdict.reason,
        };

        if (verifiedPayload && verdict.decision === "RELEASE") {
          const receipt = await facilitator.settle(verifiedPayload, service);
          headers["x-payproof-settlement"] = "SETTLED";
          headers["payment-response"] = encodeHeaderJson(receipt);
          ledger.record({
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            serviceId: service.id,
            upstreamStatus: upstreamRes.status,
            latencyMs,
            decision: verdict.decision,
            reason: verdict.reason,
            settlement: "SETTLED",
            priceUsd: service.priceUsd,
            grossUsd: receipt.grossUsd,
            sellerNetUsd: receipt.sellerNetUsd,
            platformFeeUsd: receipt.platformFeeUsd,
            savedForAgentUsd: 0,
            txHash: receipt.txHash,
          });
        } else if (verifiedPayload) {
          headers["x-payproof-settlement"] = "NOT_SETTLED";
          ledger.record({
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            serviceId: service.id,
            upstreamStatus: upstreamRes.status,
            latencyMs,
            decision: verdict.decision,
            reason: verdict.reason,
            settlement: "NOT_SETTLED",
            priceUsd: service.priceUsd,
            grossUsd: 0,
            sellerNetUsd: 0,
            platformFeeUsd: 0,
            savedForAgentUsd: service.priceUsd,
          });
        } else {
          ledger.record({
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            serviceId: service.id,
            upstreamStatus: upstreamRes.status,
            latencyMs,
            decision: verdict.decision,
            reason: verdict.reason,
            settlement: "NONE",
            priceUsd: service.priceUsd,
            grossUsd: 0,
            sellerNetUsd: 0,
            platformFeeUsd: 0,
            savedForAgentUsd: 0,
          });
        }

        res.writeHead(upstreamRes.status, headers);
        res.end(bodyText);
      } catch (err) {
        const latencyMs = Date.now() - startedAt;
        const isTimeout = err instanceof Error && err.name === "AbortError";
        const status = isTimeout ? 504 : 502;
        const reason = isTimeout ? "upstream_timeout" : "upstream_unreachable";

        ledger.record({
          id: crypto.randomUUID(),
          timestamp: new Date().toISOString(),
          serviceId: service.id,
          upstreamStatus: status,
          latencyMs,
          decision: "HOLD_REFUND",
          reason,
          settlement: verifiedPayload ? "NOT_SETTLED" : "NONE",
          priceUsd: service.priceUsd,
          grossUsd: 0,
          sellerNetUsd: 0,
          platformFeeUsd: 0,
          savedForAgentUsd: verifiedPayload ? service.priceUsd : 0,
        });

        res.writeHead(status, {
          "content-type": "application/json",
          "x-payproof-service": service.id,
          "x-payproof-latency-ms": String(latencyMs),
          "x-payproof-decision": "HOLD_REFUND",
          "x-payproof-reason": reason,
          "x-payproof-settlement": verifiedPayload ? "NOT_SETTLED" : "NONE",
        });
        res.end(
          JSON.stringify({
            error: isTimeout
              ? "Upstream service timed out — payment was NOT settled"
              : "Failed to reach upstream service — payment was NOT settled",
            serviceId: service.id,
          })
        );
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });
}

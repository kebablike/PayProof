#!/usr/bin/env node
/**
 * PayProof Zero-Dependency MCP Server (stdio JSON-RPC 2.0)
 *
 * Implements Model Context Protocol (MCP) over stdio using only Node 18+ stdlib:
 * - initialize
 * - notifications/initialized
 * - ping
 * - tools/list
 * - tools/call:
 *     1. payproof_call  — Call a PayProof-protected endpoint with optional paymentHeader
 *     2. payproof_probe — Probe any public HTTPS JSON endpoint via /v1/sandbox/probe
 */

import readline from "node:readline";

const SERVER_INFO = {
  name: "payproof-mcp",
  version: "0.1.0",
};

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_SANDBOX_URL = (
  process.env.PAYPROOF_SANDBOX_URL || "https://payproof-sandbox.vercel.app"
).replace(/\/+$/, "");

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
        sandboxBaseUrl: {
          type: "string",
          description:
            "Override sandbox base URL (default: https://payproof-sandbox.vercel.app).",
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

function decodeBase64Json(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    return JSON.parse(Buffer.from(raw.trim(), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function parseBodyText(text) {
  if (!text || text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function handlePayproofCall(args) {
  const url = typeof args?.url === "string" ? args.url.trim() : "";
  if (!url) {
    throw new Error("payproof_call requires a non-empty 'url' string.");
  }

  const method = typeof args.method === "string" && args.method.trim() ? args.method.toUpperCase() : "GET";
  const timeoutMs = typeof args.timeoutMs === "number" && args.timeoutMs > 0 ? args.timeoutMs : 10000;
  const headers = {};
  if (args.headers && typeof args.headers === "object") {
    for (const [k, v] of Object.entries(args.headers)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  if (typeof args.paymentHeader === "string" && args.paymentHeader.length > 0) {
    headers["X-Payment"] = args.paymentHeader;
  }

  const init = { method, headers };
  if (typeof args.body === "string" && method !== "GET" && method !== "HEAD") {
    init.body = args.body;
  }

  const resp = await fetchWithTimeout(url, init, timeoutMs);
  const rawText = await resp.text();
  const payload = parseBodyText(rawText);

  const decisionHeader = (resp.headers.get("x-payproof-decision") || "").toUpperCase();
  const settlementHeader = (resp.headers.get("x-payproof-settlement") || "").toUpperCase();
  const reason = resp.headers.get("x-payproof-reason") || "";
  const receipt = decodeBase64Json(resp.headers.get("payment-response"));
  const paymentRequired = decodeBase64Json(resp.headers.get("payment-required"));

  let decision = decisionHeader || "UNKNOWN";
  if (decision === "UNKNOWN") {
    if (resp.status === 402) decision = "PAYMENT_REQUIRED";
    else if (resp.status >= 200 && resp.status < 300 && receipt?.settled) decision = "RELEASE";
    else if (resp.status >= 500) decision = "HOLD_REFUND";
  }

  const settled = decision === "RELEASE" && (settlementHeader === "SETTLED" || Boolean(receipt?.settled));
  const costUsd = settled && typeof receipt?.grossUsd === "number" ? receipt.grossUsd : 0;

  return {
    ok: resp.ok && decision === "RELEASE",
    status: resp.status,
    decision,
    settlement: settlementHeader || (settled ? "SETTLED" : resp.status === 402 ? "PAYMENT_REQUIRED" : "NOT_SETTLED"),
    reason,
    settled,
    costUsd,
    receipt,
    paymentRequired,
    payload,
  };
}

async function handlePayproofProbe(args) {
  const targetUrl = typeof args?.url === "string" ? args.url.trim() : "";
  if (!targetUrl) {
    throw new Error("payproof_probe requires a non-empty 'url' string.");
  }

  const baseUrl = (
    typeof args.sandboxBaseUrl === "string" && args.sandboxBaseUrl.trim()
      ? args.sandboxBaseUrl.trim()
      : DEFAULT_SANDBOX_URL
  ).replace(/\/+$/, "");

  const timeoutMs = typeof args.timeoutMs === "number" && args.timeoutMs > 0 ? args.timeoutMs : 15000;
  const body = {
    url: targetUrl,
    requiredFields: Array.isArray(args.requiredFields) ? args.requiredFields.map(String) : [],
  };
  if (args.rules && typeof args.rules === "object") {
    body.rules = args.rules;
  }

  const resp = await fetchWithTimeout(
    `${baseUrl}/v1/sandbox/probe`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    timeoutMs
  );

  const rawText = await resp.text();
  const parsed = parseBodyText(rawText);

  if (!resp.ok) {
    const errMsg =
      parsed && typeof parsed === "object" && "message" in parsed
        ? String(parsed.message)
        : `Probe failed with HTTP ${resp.status}`;
    return {
      ok: false,
      httpStatus: resp.status,
      decision: "HOLD_REFUND",
      error: parsed && typeof parsed === "object" && "error" in parsed ? String(parsed.error) : `http_${resp.status}`,
      message: errMsg,
      raw: parsed,
    };
  }

  return {
    ok: parsed?.decision === "RELEASE",
    httpStatus: resp.status,
    ...(parsed && typeof parsed === "object" ? parsed : { raw: parsed }),
  };
}

function sendResponse(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendResponse({ jsonrpc: "2.0", id: id ?? null, error: err });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && msg.id !== undefined) {
      sendError(msg.id, -32600, "Invalid Request");
    }
    return;
  }

  const { id, method, params } = msg;

  // Notifications have no id and require no response
  if (id === undefined || id === null) {
    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }
    return;
  }

  try {
    if (method === "initialize") {
      sendResponse({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === "ping") {
      sendResponse({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendResponse({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      let result;

      if (toolName === "payproof_call") {
        result = await handlePayproofCall(toolArgs);
      } else if (toolName === "payproof_probe") {
        result = await handlePayproofProbe(toolArgs);
      } else {
        sendError(id, -32602, `Unknown tool: ${String(toolName)}`);
        return;
      }

      sendResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: false,
        },
      });
      return;
    }

    sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (method === "tools/call") {
      sendResponse({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: message }) }],
          isError: true,
        },
      });
    } else {
      sendError(id, -32603, message);
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    sendError(null, -32700, "Parse error");
    return;
  }
  void handleMessage(parsed);
});

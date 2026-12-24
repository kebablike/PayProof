import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createProductionGateway } from "../prod/server.js";
import {
  handleRemoteMcpRequest,
  type DnsLookupFn,
  type FetchLike,
} from "./remoteMcp.js";

const PUBLIC_DNS: DnsLookupFn = async (hostname) => {
  if (hostname === "private.example") {
    return [{ address: "10.1.2.3", family: 4 }];
  }
  if (hostname === "loopback.example") {
    return [{ address: "127.0.0.1", family: 4 }];
  }
  if (hostname === "cgnat.example") {
    return [{ address: "100.64.1.2", family: 4 }];
  }
  if (hostname === "v6local.example") {
    return [{ address: "fd12:3456:789a::1", family: 6 }];
  }
  return [{ address: "8.8.8.8", family: 4 }];
};

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {}
): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function b64(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

const mockFetch: FetchLike = async (input, init) => {
  const url = new URL(input);
  if (url.hostname === "redirect.example") {
    return new Response(null, {
      status: 302,
      headers: { Location: "https://private.example/secret" },
    });
  }
  if (url.hostname === "api.example" && url.pathname === "/paid") {
    const payment = init?.headers?.["X-Payment"] ?? init?.headers?.["x-payment"];
    if (!payment) {
      return jsonResponse(
        402,
        { error: "payment_required" },
        {
          "X-PayProof-Decision": "PAYMENT_REQUIRED",
          "X-PayProof-Settlement": "PAYMENT_REQUIRED",
          "Payment-Required": b64({
            x402Version: 1,
            accepts: [{ scheme: "exact", network: "eip155:84532", maxAmountRequired: "20000" }],
          }),
        }
      );
    }
    return jsonResponse(
      200,
      { symbol: "BTC", priceUsd: 95000 },
      {
        "X-PayProof-Decision": "RELEASE",
        "X-PayProof-Settlement": "SETTLED",
        "X-PayProof-Reason": "verified_ok",
        "Payment-Response": b64({
          settled: true,
          txHash: "0xmock",
          grossUsd: 0.02,
        }),
      }
    );
  }
  if (url.hostname === "json.example" && url.pathname === "/todos/1") {
    return jsonResponse(200, { id: 1, title: "hello", completed: false });
  }
  if (url.hostname === "json.example" && url.pathname === "/empty") {
    return jsonResponse(200, {});
  }
  return jsonResponse(404, { error: "not_found" });
};

async function startMcpServer(): Promise<{
  url: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer((req, res) => {
    void handleRemoteMcpRequest(req, res, {
      version: "0.5.0",
      fetchImpl: mockFetch,
      dnsLookup: PUBLIC_DNS,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function rpc(
  base: string,
  body: unknown,
  path = "/mcp"
): Promise<{ status: number; headers: Headers; json: unknown; text: string }> {
  const res = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json: unknown = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = text;
    }
  }
  return { status: res.status, headers: res.headers, json, text };
}

function assertCors(headers: Headers): void {
  assert.equal(headers.get("access-control-allow-origin"), "*");
  assert.equal(headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
  assert.equal(
    headers.get("access-control-allow-headers"),
    "Content-Type, Accept, Mcp-Session-Id"
  );
}

describe("remote Streamable HTTP MCP", () => {
  let base = "";
  let close: () => Promise<void> = async () => {};

  before(async () => {
    const started = await startMcpServer();
    base = started.url;
    close = started.close;
  });

  after(async () => {
    await close();
  });

  it("GET /mcp returns metadata and CORS headers", async () => {
    const res = await fetch(`${base}/mcp`);
    assert.equal(res.status, 200);
    assertCors(res.headers);
    const data = (await res.json()) as {
      name: string;
      version: string;
      transport: string;
      tools: string[];
      links: Record<string, string>;
    };
    assert.equal(data.name, "payproof");
    assert.equal(data.version, "0.5.0");
    assert.equal(data.transport, "streamable-http");
    assert.deepEqual(data.tools, ["payproof_call", "payproof_probe"]);
    assert.equal(data.links.x402, "/.well-known/x402");
    assert.equal(data.links.openapi, "/openapi.json");
    assert.equal(data.links.llms, "/llms.txt");
  });

  it("OPTIONS /mcp returns 204 with CORS headers", async () => {
    const res = await fetch(`${base}/mcp`, { method: "OPTIONS" });
    assert.equal(res.status, 204);
    assertCors(res.headers);
    assert.equal(await res.text(), "");
  });

  it("initialize uses 2024-11-05 by default and echoes newer requested versions", async () => {
    const def = await rpc(base, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    });
    assert.equal(def.status, 200);
    assertCors(def.headers);
    const defResult = (def.json as { result: { protocolVersion: string; capabilities: unknown; serverInfo: { name: string; version: string } } }).result;
    assert.equal(defResult.protocolVersion, "2024-11-05");
    assert.deepEqual(defResult.capabilities, { tools: { listChanged: false } });
    assert.deepEqual(defResult.serverInfo, { name: "payproof", version: "0.5.0" });

    const v2025 = await rpc(base, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    assert.equal(
      (v2025.json as { result: { protocolVersion: string } }).result.protocolVersion,
      "2025-03-26"
    );

    const v202506 = await rpc(base, {
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.equal(
      (v202506.json as { result: { protocolVersion: string } }).result.protocolVersion,
      "2025-06-18"
    );
  });

  it("notifications/initialized returns HTTP 202 with an empty body", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(res.status, 202);
    assertCors(res.headers);
    assert.equal(await res.text(), "");
  });

  it("ping returns an empty result object", async () => {
    const res = await rpc(base, { jsonrpc: "2.0", id: "p1", method: "ping" });
    assert.equal(res.status, 200);
    assert.deepEqual((res.json as { result: unknown }).result, {});
  });

  it("tools/list exposes payproof_call and payproof_probe without sandboxBaseUrl", async () => {
    const res = await rpc(base, { jsonrpc: "2.0", id: 4, method: "tools/list" });
    const tools = (res.json as { result: { tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }> } }).result.tools;
    assert.deepEqual(
      tools.map((t) => t.name),
      ["payproof_call", "payproof_probe"]
    );
    assert.ok(tools[0].inputSchema.properties.url);
    assert.ok(tools[0].inputSchema.properties.paymentHeader);
    assert.equal("sandboxBaseUrl" in tools[1].inputSchema.properties, false);
    assert.ok(tools[1].inputSchema.properties.requiredFields);
  });

  it("tools/call payproof_call returns RELEASE for a paid public URL", async () => {
    const res = await rpc(base, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "payproof_call",
        arguments: { url: "https://api.example/paid", paymentHeader: "test" },
      },
    });
    const result = (res.json as { result: { isError: boolean; structuredContent: { ok: boolean; decision: string; costUsd: number; payload: unknown } } }).result;
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.decision, "RELEASE");
    assert.equal(result.structuredContent.costUsd, 0.02);
    assert.deepEqual(result.structuredContent.payload, { symbol: "BTC", priceUsd: 95000 });
  });

  it("tools/call payproof_call returns PAYMENT_REQUIRED when unpaid", async () => {
    const res = await rpc(base, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "payproof_call", arguments: { url: "https://api.example/paid" } },
    });
    const result = (res.json as { result: { structuredContent: { status: number; decision: string; costUsd: number } } }).result;
    assert.equal(result.structuredContent.status, 402);
    assert.equal(result.structuredContent.decision, "PAYMENT_REQUIRED");
    assert.equal(result.structuredContent.costUsd, 0);
  });

  it("tools/call payproof_probe RELEASES a public HTTPS JSON endpoint", async () => {
    const res = await rpc(base, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "payproof_probe",
        arguments: { url: "https://json.example/todos/1", requiredFields: ["id", "title"] },
      },
    });
    const result = (res.json as { result: { isError: boolean; structuredContent: { ok: boolean; decision: string; requiredFields: string[] } } }).result;
    assert.equal(result.isError, false);
    assert.equal(result.structuredContent.ok, true);
    assert.equal(result.structuredContent.decision, "RELEASE");
    assert.deepEqual(result.structuredContent.requiredFields, ["id", "title"]);
  });

  it("tools/call payproof_probe HOLD_REFUND on empty JSON", async () => {
    const res = await rpc(base, {
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "payproof_probe", arguments: { url: "https://json.example/empty" } },
    });
    const result = (res.json as { result: { structuredContent: { decision: string; reason: string } } }).result;
    assert.equal(result.structuredContent.decision, "HOLD_REFUND");
    assert.equal(result.structuredContent.reason, "empty_json_object");
  });

  it("malformed JSON returns parse error -32700 with HTTP 400", async () => {
    const res = await rpc(base, "{not-json");
    assert.equal(res.status, 400);
    assertCors(res.headers);
    assert.equal((res.json as { error: { code: number } }).error.code, -32700);
  });

  it("unknown method returns -32601", async () => {
    const res = await rpc(base, { jsonrpc: "2.0", id: 9, method: "nope/unknown" });
    assert.equal((res.json as { error: { code: number } }).error.code, -32601);
  });

  it("unknown tool returns -32602", async () => {
    const res = await rpc(base, {
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "not_a_tool", arguments: {} },
    });
    assert.equal((res.json as { error: { code: number } }).error.code, -32602);
  });

  it("missing params return -32602", async () => {
    const missingName = await rpc(base, {
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {},
    });
    assert.equal((missingName.json as { error: { code: number } }).error.code, -32602);

    const missingUrl = await rpc(base, {
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "payproof_call", arguments: {} },
    });
    assert.equal((missingUrl.json as { error: { code: number } }).error.code, -32602);
  });

  it("invalid request returns -32600", async () => {
    const res = await rpc(base, { jsonrpc: "1.0", id: 13, method: "ping" });
    assert.equal((res.json as { error: { code: number } }).error.code, -32600);
  });

  it("batch requests return an array of JSON-RPC responses", async () => {
    const res = await rpc(base, [
      { jsonrpc: "2.0", id: 21, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 22, method: "tools/list" },
    ]);
    assert.equal(res.status, 200);
    const batch = res.json as Array<{ id: number; result: unknown }>;
    assert.equal(batch.length, 2);
    assert.equal(batch[0].id, 21);
    assert.deepEqual(batch[0].result, {});
    assert.equal(batch[1].id, 22);
  });

  it("SSRF rejects localhost, credentials, private literals, and DNS-resolved private IPs", async () => {
    const cases = [
      { name: "payproof_call", url: "http://localhost/secret" },
      { name: "payproof_call", url: "http://127.0.0.1/secret" },
      { name: "payproof_call", url: "http://192.168.0.10/secret" },
      { name: "payproof_call", url: "http://10.0.0.8/secret" },
      { name: "payproof_call", url: "http://169.254.1.1/secret" },
      { name: "payproof_call", url: "http://100.64.0.9/secret" },
      { name: "payproof_call", url: "http://[::1]/secret" },
      { name: "payproof_call", url: "https://user:pass@api.example/paid" },
      { name: "payproof_call", url: "http://svc.internal/secret" },
      { name: "payproof_call", url: "http://printer.local/secret" },
      { name: "payproof_call", url: "https://private.example/secret" },
      { name: "payproof_call", url: "https://loopback.example/secret" },
      { name: "payproof_call", url: "https://cgnat.example/secret" },
      { name: "payproof_probe", url: "http://json.example/todos/1" },
      { name: "payproof_probe", url: "https://127.0.0.1/secret" },
      { name: "payproof_probe", url: "https://v6local.example/secret" },
      { name: "payproof_probe", url: "https://redirect.example/start" },
    ];

    for (const c of cases) {
      const res = await rpc(base, {
        jsonrpc: "2.0",
        id: c.url,
        method: "tools/call",
        params: { name: c.name, arguments: { url: c.url } },
      });
      const result = (res.json as { result: { isError: boolean; structuredContent: { error?: string } } }).result;
      assert.equal(result.isError, true, `expected SSRF rejection for ${c.url}`);
      assert.equal(result.structuredContent.error, "ssrf_blocked", `expected ssrf_blocked for ${c.url}`);
    }
  });
});

describe("production gateway /mcp wiring", () => {
  it("serves GET /mcp and GET /mcp/ from createProductionGateway", async () => {
    const gateway = createProductionGateway({ dbPath: ":memory:" });
    const info = await gateway.listen(0, "127.0.0.1");
    try {
      const health = (await (await fetch(`${info.url}/v1/health`)).json()) as { version: string };
      assert.equal(health.version, "0.5.0");

      for (const path of ["/mcp", "/mcp/"]) {
        const res = await fetch(`${info.url}${path}`);
        assert.equal(res.status, 200);
        assertCors(res.headers);
        const data = (await res.json()) as { name: string; version: string };
        assert.equal(data.name, "payproof");
        assert.equal(data.version, "0.5.0");
      }

      const init = await fetch(`${info.url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      });
      assert.equal(init.status, 200);
      const body = (await init.json()) as { result: { serverInfo: { version: string } } };
      assert.equal(body.result.serverInfo.version, "0.5.0");
    } finally {
      await gateway.close();
    }
  });
});

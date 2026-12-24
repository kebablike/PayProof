import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_SCRIPT = path.join(__dirname, "payproof-mcp.mjs");

const b64 = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64");

function createMockServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (url.pathname === "/v1/call/demo" && req.method === "GET") {
      const payment = req.headers["x-payment"];
      if (!payment) {
        res.writeHead(402, {
          "Content-Type": "application/json",
          "X-PayProof-Decision": "PAYMENT_REQUIRED",
          "X-PayProof-Settlement": "PAYMENT_REQUIRED",
          "Payment-Required": b64({
            x402Version: 1,
            accepts: [{ scheme: "exact", network: "eip155:84532", maxAmountRequired: "20000" }],
          }),
        });
        res.end(JSON.stringify({ error: "payment_required" }));
        return;
      }

      const mode = url.searchParams.get("mode") || "ok";
      if (mode === "ok") {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "X-PayProof-Decision": "RELEASE",
          "X-PayProof-Settlement": "SETTLED",
          "X-PayProof-Reason": "verified_ok",
          "Payment-Response": b64({
            settled: true,
            txHash: "0xmock_tx_123",
            grossUsd: 0.02,
            platformFeeUsd: 0.001,
            sellerNetUsd: 0.019,
          }),
        });
        res.end(JSON.stringify({ symbol: "BTC", priceUsd: 95000 }));
        return;
      }

      res.writeHead(200, {
        "Content-Type": "application/json",
        "X-PayProof-Decision": "HOLD_REFUND",
        "X-PayProof-Settlement": "NOT_SETTLED",
        "X-PayProof-Reason": "empty_or_garbage_body",
      });
      res.end("{}");
      return;
    }

    if (url.pathname === "/v1/sandbox/probe" && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        if (String(parsed.url || "").includes("127.0.0.1")) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "ssrf_blocked", message: "Private IP blocked" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            decision: "RELEASE",
            reason: "verified_json_200",
            httpStatus: 200,
            settlement: "SETTLE",
            chargedUsd: 0,
            url: parsed.url,
            requiredFields: parsed.requiredFields || [],
            rulesReceived: parsed.rules || null,
          })
        );
      });
      return;
    }

    res.writeHead(404);
    res.end("not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

function createMcpClient(env = {}) {
  const child = spawn(process.execPath, [SERVER_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });

  let buffer = "";
  const pending = new Map();

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter.resolve(msg);
      }
    }
  });

  let nextId = 1;
  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  function notify(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  async function close() {
    child.stdin.end();
    await new Promise((resolve) => child.once("exit", resolve));
  }

  return { request, notify, close };
}

test("PayProof MCP server over stdio: initialize, tools/list, payproof_call, payproof_probe", async (t) => {
  const mock = await createMockServer();
  const client = createMcpClient({ PAYPROOF_SANDBOX_URL: mock.baseUrl });

  t.after(async () => {
    await client.close();
    await new Promise((resolve) => mock.server.close(resolve));
  });

  await t.test("initialize handshake", async () => {
    const res = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.equal(res.jsonrpc, "2.0");
    assert.equal(res.result.serverInfo.name, "payproof-mcp");
    assert.ok(res.result.capabilities.tools);
    client.notify("notifications/initialized", {});
  });

  await t.test("tools/list exposes payproof_call and payproof_probe", async () => {
    const res = await client.request("tools/list", {});
    const names = res.result.tools.map((tool) => tool.name);
    assert.deepEqual(names, ["payproof_call", "payproof_probe"]);
  });

  await t.test("payproof_call returns RELEASE and costUsd on valid paid call", async () => {
    const res = await client.request("tools/call", {
      name: "payproof_call",
      arguments: {
        url: `${mock.baseUrl}/v1/call/demo?mode=ok`,
        paymentHeader: "test",
      },
    });
    assert.equal(res.result.isError, false);
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.ok, true);
    assert.equal(data.decision, "RELEASE");
    assert.equal(data.settled, true);
    assert.equal(data.costUsd, 0.02);
    assert.deepEqual(data.payload, { symbol: "BTC", priceUsd: 95000 });
  });

  await t.test("payproof_call returns HOLD_REFUND and $0 cost on garbage 200", async () => {
    const res = await client.request("tools/call", {
      name: "payproof_call",
      arguments: {
        url: `${mock.baseUrl}/v1/call/demo?mode=garbage`,
        paymentHeader: "test",
      },
    });
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.ok, false);
    assert.equal(data.decision, "HOLD_REFUND");
    assert.equal(data.settled, false);
    assert.equal(data.costUsd, 0);
  });

  await t.test("payproof_call returns PAYMENT_REQUIRED when unpaid", async () => {
    const res = await client.request("tools/call", {
      name: "payproof_call",
      arguments: {
        url: `${mock.baseUrl}/v1/call/demo`,
      },
    });
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.status, 402);
    assert.equal(data.decision, "PAYMENT_REQUIRED");
    assert.equal(data.costUsd, 0);
    assert.equal(data.paymentRequired.accepts.length, 1);
  });

  await t.test("payproof_probe forwards URL and verification rules to /v1/sandbox/probe", async () => {
    const res = await client.request("tools/call", {
      name: "payproof_probe",
      arguments: {
        url: "https://api.example.com/quote",
        requiredFields: ["price"],
        rules: { minBytes: 10 },
      },
    });
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.ok, true);
    assert.equal(data.decision, "RELEASE");
    assert.deepEqual(data.requiredFields, ["price"]);
    assert.deepEqual(data.rulesReceived, { minBytes: 10 });
  });

  await t.test("payproof_probe surfaces SSRF block cleanly", async () => {
    const res = await client.request("tools/call", {
      name: "payproof_probe",
      arguments: {
        url: "http://127.0.0.1/secret",
      },
    });
    const data = JSON.parse(res.result.content[0].text);
    assert.equal(data.ok, false);
    assert.equal(data.httpStatus, 400);
    assert.equal(data.error, "ssrf_blocked");
  });

  await t.test("unknown tool returns JSON-RPC -32602 error", async () => {
    const res = await client.request("tools/call", {
      name: "nonexistent_tool",
      arguments: {},
    });
    assert.equal(res.error.code, -32602);
  });
});

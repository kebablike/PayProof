// PayProof Seller Middleware tests (Step 46)
import assert from "node:assert/strict";
import http from "node:http";
import {
  payproofSellerMiddleware,
  withPayproofSeller,
  verifySellerResponse,
  type SellerSettlementContext,
} from "./payproofSeller.js";

let passed = 0;
let failed = 0;
let total = 0;

async function test(label: string, fn: () => Promise<void> | void): Promise<void> {
  total++;
  try {
    await fn();
    passed++;
    console.log(`PASS ${passed + failed}/${total} [${label}]`);
  } catch (err) {
    failed++;
    console.log(
      `FAIL ${passed + failed}/${total} [${label}]: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

async function run(): Promise<void> {
  await test("verifySellerResponse accepts valid JSON 200 and rejects empty/null/5xx", () => {
    assert.equal(verifySellerResponse(200, JSON.stringify({ price: 100 })).decision, "RELEASE");
    assert.equal(verifySellerResponse(200, "{}").decision, "HOLD_REFUND");
    assert.equal(verifySellerResponse(200, "[]").decision, "HOLD_REFUND");
    assert.equal(verifySellerResponse(200, "null").decision, "HOLD_REFUND");
    assert.equal(verifySellerResponse(200, "").decision, "HOLD_REFUND");
    assert.equal(verifySellerResponse(200, "not-json").decision, "HOLD_REFUND");
    assert.equal(verifySellerResponse(200, JSON.stringify({ error: "rate_limited" })).decision, "HOLD_REFUND");
    assert.equal(verifySellerResponse(500, JSON.stringify({ price: 100 })).decision, "HOLD_REFUND");
    assert.equal(
      verifySellerResponse(200, JSON.stringify({ symbol: "BTC" }), { requiredKeys: ["price"] }).decision,
      "HOLD_REFUND"
    );
  });

  const settlements: SellerSettlementContext[] = [];
  const middleware = payproofSellerMiddleware({
    priceUsd: 0.02,
    rules: { requiredKeys: ["price"] },
    settle: async (ctx) => {
      settlements.push(ctx);
      return { settled: true, txHash: "0xseller_tx_1", grossUsd: ctx.priceUsd };
    },
  });

  const server = http.createServer((req, res) => {
    middleware(req, res, () => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const mode = u.searchParams.get("mode") || "ok";
      if (mode === "ok") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ symbol: "BTC", price: 95000 }));
      } else if (mode === "empty") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
      } else if (mode === "null") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("null");
      } else if (mode === "missing-key") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ symbol: "BTC" }));
      } else if (mode === "error") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "upstream_down" }));
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    await test("HTTP middleware: unpaid request returns 402 PAYMENT_REQUIRED and skips settle()", async () => {
      const before = settlements.length;
      const resp = await fetch(`${baseUrl}/api/quote?mode=ok`);
      assert.equal(resp.status, 402);
      assert.equal(resp.headers.get("x-payproof-decision"), "PAYMENT_REQUIRED");
      assert.ok(resp.headers.get("payment-required"));
      assert.equal(settlements.length, before);
    });

    await test("HTTP middleware: paid valid JSON 200 settles and attaches RELEASE + receipt", async () => {
      const before = settlements.length;
      const resp = await fetch(`${baseUrl}/api/quote?mode=ok`, {
        headers: { "X-Payment": "test-token" },
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("x-payproof-decision"), "RELEASE");
      assert.equal(resp.headers.get("x-payproof-settlement"), "SETTLED");
      const receiptB64 = resp.headers.get("payment-response");
      assert.ok(receiptB64);
      const receipt = JSON.parse(Buffer.from(receiptB64, "base64").toString("utf8"));
      assert.equal(receipt.txHash, "0xseller_tx_1");
      assert.equal(settlements.length, before + 1);
    });

    await test("HTTP middleware: paid empty {} 200 skips settle() and returns HOLD_REFUND", async () => {
      const before = settlements.length;
      const resp = await fetch(`${baseUrl}/api/quote?mode=empty`, {
        headers: { "X-Payment": "test-token" },
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(resp.headers.get("x-payproof-settlement"), "NOT_SETTLED");
      assert.equal(settlements.length, before);
    });

    await test("HTTP middleware: paid null JSON 200 skips settle() and returns HOLD_REFUND", async () => {
      const before = settlements.length;
      const resp = await fetch(`${baseUrl}/api/quote?mode=null`, {
        headers: { "X-Payment": "test-token" },
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(settlements.length, before);
    });

    await test("HTTP middleware: paid 500 error skips settle() and returns HOLD_REFUND", async () => {
      const before = settlements.length;
      const resp = await fetch(`${baseUrl}/api/quote?mode=error`, {
        headers: { "X-Payment": "test-token" },
      });
      assert.equal(resp.status, 500);
      assert.equal(resp.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(resp.headers.get("x-payproof-settlement"), "NOT_SETTLED");
      assert.equal(settlements.length, before);
    });

    await test("HTTP middleware: missing requiredKey skips settle() and returns HOLD_REFUND", async () => {
      const before = settlements.length;
      const resp = await fetch(`${baseUrl}/api/quote?mode=missing-key`, {
        headers: { "X-Payment": "test-token" },
      });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(settlements.length, before);
    });

    await test("Next.js/Fetch wrapper: withPayproofSeller settles on valid 200 and holds on 500/empty", async () => {
      let count = 0;
      const route = withPayproofSeller(
        async (req) => {
          const m = new URL(req.url).searchParams.get("m");
          if (m === "bad") return new Response("{}", { status: 200 });
          if (m === "err") return new Response(JSON.stringify({ error: "boom" }), { status: 500 });
          return new Response(JSON.stringify({ ok: true, value: 42 }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        },
        {
          priceUsd: 0.05,
          settle: () => {
            count++;
            return { settled: true, txHash: "0xnext_tx" };
          },
        }
      );

      const r402 = await route(new Request("https://api.example.com/v1/data"));
      assert.equal(r402.status, 402);
      assert.equal(count, 0);

      const rBad = await route(
        new Request("https://api.example.com/v1/data?m=bad", { headers: { "X-Payment": "tok" } })
      );
      assert.equal(rBad.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(count, 0);

      const rErr = await route(
        new Request("https://api.example.com/v1/data?m=err", { headers: { "X-Payment": "tok" } })
      );
      assert.equal(rErr.status, 500);
      assert.equal(rErr.headers.get("x-payproof-decision"), "HOLD_REFUND");
      assert.equal(count, 0);

      const rOk = await route(
        new Request("https://api.example.com/v1/data?m=ok", { headers: { "X-Payment": "tok" } })
      );
      assert.equal(rOk.status, 200);
      assert.equal(rOk.headers.get("x-payproof-decision"), "RELEASE");
      assert.equal(rOk.headers.get("x-payproof-settlement"), "SETTLED");
      assert.equal(count, 1);
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  console.log(`\nMiddleware tests: ${passed}/${total} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

void run();

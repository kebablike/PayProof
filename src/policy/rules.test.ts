import assert from "node:assert/strict";
import { PolicyRegistry, evaluatePolicy } from "./rules.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void): void {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error(err);
  }
}

console.log("\n[Step 68] Declarative Policy Engine & Seller Rule Presets Tests");

test("Preset: json-non-empty passes valid JSON and rejects empty object", () => {
  const ok = evaluatePolicy(
    { preset: "json-non-empty" },
    { statusCode: 200, contentType: "application/json", bodyText: '{"status":"ready","count":3}' }
  );
  assert.equal(ok.decision, "RELEASE");
  assert.equal(ok.violations.length, 0);

  const empty = evaluatePolicy(
    { preset: "json-non-empty" },
    { statusCode: 200, contentType: "application/json", bodyText: "{}" }
  );
  assert.equal(empty.decision, "HOLD_REFUND");
  assert.ok(empty.violations.length > 0);
});

test("Preset: llm-completion requires non-empty choices array", () => {
  const good = evaluatePolicy(
    { preset: "llm-completion" },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ choices: [{ message: { content: "Verified answer." } }] }),
    }
  );
  assert.equal(good.decision, "RELEASE");

  const emptyChoices = evaluatePolicy(
    { preset: "llm-completion" },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ choices: [], model: "gpt-test" }),
    }
  );
  assert.equal(emptyChoices.decision, "HOLD_REFUND");
  assert.ok(emptyChoices.violations.some((v) => v.includes("empty_array") || v.includes("base_verifier")));

  const wrongType = evaluatePolicy(
    { preset: "llm-completion" },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ choices: "not-an-array-but-long-enough" }),
    }
  );
  assert.equal(wrongType.decision, "HOLD_REFUND");
  assert.ok(wrongType.violations.some((v) => v.includes("field_type_mismatch:choices:expected_array_got_string")));
});

test("Preset: price-feed enforces exact field types ('94000' string rejected vs 94000 number accepted)", () => {
  const good = evaluatePolicy(
    { preset: "price-feed" },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ symbol: "BTC-USD", price: 94000 }),
    }
  );
  assert.equal(good.decision, "RELEASE");

  const stringPrice = evaluatePolicy(
    { preset: "price-feed" },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ symbol: "BTC-USD", price: "94000" }),
    }
  );
  assert.equal(stringPrice.decision, "HOLD_REFUND");
  assert.ok(
    stringPrice.violations.includes("field_type_mismatch:price:expected_number_got_string")
  );
});

test("Preset: search-results enforces non-empty results array", () => {
  const good = evaluatePolicy(
    { preset: "search-results" },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ results: [{ title: "PayProof", url: "https://example.com" }] }),
    }
  );
  assert.equal(good.decision, "RELEASE");

  const empty = evaluatePolicy(
    { preset: "search-results" },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ results: [], total: 0 }),
    }
  );
  assert.equal(empty.decision, "HOLD_REFUND");
});

test("Latency SLA violation triggers HOLD_REFUND even on valid HTTP 200 JSON", () => {
  const slow = evaluatePolicy(
    { preset: "price-feed", maxLatencyMs: 500 },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ symbol: "ETH-USD", price: 3200 }),
      latencyMs: 750,
    }
  );
  assert.equal(slow.decision, "HOLD_REFUND");
  assert.equal(slow.reason, "latency_exceeded:750ms>500ms");

  const fast = evaluatePolicy(
    { preset: "price-feed", maxLatencyMs: 500 },
    {
      statusCode: 200,
      contentType: "application/json",
      bodyText: JSON.stringify({ symbol: "ETH-USD", price: 3200 }),
      latencyMs: 220,
    }
  );
  assert.equal(fast.decision, "RELEASE");
});

test("Custom blockedErrorFields and nested dot-path fieldTypes work together", () => {
  const policy = {
    name: "custom-oracle",
    requireKeys: ["data.price", "data.items"],
    fieldTypes: {
      "data.price": "number" as const,
      "data.items": "array" as const,
      "meta.cached": "boolean" as const,
    },
    blockedErrorFields: ["upstreamError", "meta.warningCode"],
  };

  const blocked = evaluatePolicy(policy, {
    statusCode: 200,
    contentType: "application/json",
    bodyText: JSON.stringify({
      data: { price: 100, items: [1] },
      meta: { cached: false, warningCode: "STALE_FEED" },
    }),
  });
  assert.equal(blocked.decision, "HOLD_REFUND");
  assert.ok(blocked.violations.includes("blocked_error_field:meta.warningCode"));

  const clean = evaluatePolicy(policy, {
    statusCode: 200,
    contentType: "application/json",
    bodyText: JSON.stringify({
      data: { price: 100, items: [1] },
      meta: { cached: true },
    }),
  });
  assert.equal(clean.decision, "RELEASE");
});

test("PolicyRegistry matches exact routes over prefixes and longest prefix over shorter prefix", () => {
  const registry = new PolicyRegistry({ preset: "json-non-empty", name: "default" });
  registry.register("/v1/call/*", { preset: "search-results", name: "prefix-call" });
  registry.register("/v1/call/llm/*", { preset: "llm-completion", name: "prefix-llm" });
  registry.register("/v1/call/crypto-quote", { preset: "price-feed", name: "exact-crypto" });

  // Exact wins over /v1/call/*
  const exactRes = registry.evaluateRoute("/v1/call/crypto-quote", {
    statusCode: 200,
    contentType: "application/json",
    bodyText: JSON.stringify({ symbol: "BTC", price: 95000 }),
  });
  assert.equal(exactRes.decision, "RELEASE");
  assert.equal(exactRes.matchedPolicy, "exact-crypto");

  // Longer prefix /v1/call/llm/* wins over /v1/call/*
  const llmRes = registry.evaluateRoute("/v1/call/llm/summarize", {
    statusCode: 200,
    contentType: "application/json",
    bodyText: JSON.stringify({ choices: [{ text: "Summary complete." }] }),
  });
  assert.equal(llmRes.decision, "RELEASE");
  assert.equal(llmRes.matchedPolicy, "prefix-llm");

  // Shorter prefix /v1/call/* matches /v1/call/web-search
  const searchRes = registry.evaluateRoute("/v1/call/web-search", {
    statusCode: 200,
    contentType: "application/json",
    bodyText: JSON.stringify({ results: [{ id: 1 }] }),
  });
  assert.equal(searchRes.decision, "RELEASE");
  assert.equal(searchRes.matchedPolicy, "prefix-call");

  // Unmatched falls back to default
  const fallbackRes = registry.evaluateRoute("/v2/other", {
    statusCode: 200,
    contentType: "application/json",
    bodyText: JSON.stringify({ hello: "world" }),
  });
  assert.equal(fallbackRes.decision, "RELEASE");
  assert.equal(fallbackRes.matchedPolicy, "default");
});

console.log(`\nPolicy tests complete: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

import assert from "node:assert/strict";
import { verifyUpstreamResponse } from "./verify.js";

// 1. Valid JSON with required fields -> RELEASE
const r1 = verifyUpstreamResponse({
  statusCode: 200,
  contentType: "application/json",
  bodyText: JSON.stringify({ symbol: "BTC", priceUsd: 44800 }),
  requiredFields: ["symbol", "priceUsd"],
});
assert.equal(r1.decision, "RELEASE");
assert.equal(r1.reason, "ok");
console.log("PASS 1/6 [valid]: RELEASE");

// 2. HTTP 200 garbage / missing required field -> HOLD_REFUND
const r2 = verifyUpstreamResponse({
  statusCode: 200,
  contentType: "application/json",
  bodyText: JSON.stringify({ data: null, message: "temporarily unavailable" }),
  requiredFields: ["symbol", "priceUsd"],
});
assert.equal(r2.decision, "HOLD_REFUND");
assert.equal(r2.reason, "missing_required_field:symbol");
console.log("PASS 2/6 [garbage 200]: HOLD_REFUND (" + r2.reason + ")");

// 3. HTTP 500 error -> HOLD_REFUND
const r3 = verifyUpstreamResponse({
  statusCode: 500,
  contentType: "application/json",
  bodyText: JSON.stringify({ error: "boom" }),
  requiredFields: ["symbol"],
});
assert.equal(r3.decision, "HOLD_REFUND");
assert.equal(r3.reason, "upstream_http_500");
console.log("PASS 3/6 [http 500]: HOLD_REFUND (" + r3.reason + ")");

// 4. Corrupted JSON -> HOLD_REFUND
const r4 = verifyUpstreamResponse({
  statusCode: 200,
  contentType: "application/json",
  bodyText: "{not-valid-json",
});
assert.equal(r4.decision, "HOLD_REFUND");
assert.equal(r4.reason, "invalid_json");
console.log("PASS 4/6 [invalid json]: HOLD_REFUND (" + r4.reason + ")");

// 5. Empty body -> HOLD_REFUND
const r5 = verifyUpstreamResponse({
  statusCode: 200,
  contentType: "application/json",
  bodyText: "   ",
});
assert.equal(r5.decision, "HOLD_REFUND");
assert.equal(r5.reason, "empty_body");
console.log("PASS 5/6 [empty body]: HOLD_REFUND (" + r5.reason + ")");

// 6. Masked error inside HTTP 200 -> HOLD_REFUND
const r6 = verifyUpstreamResponse({
  statusCode: 200,
  contentType: "application/json",
  bodyText: JSON.stringify({ error: "rate limit exceeded" }),
});
assert.equal(r6.decision, "HOLD_REFUND");
assert.equal(r6.reason, "masked_error_in_200");
console.log("PASS 6/6 [masked error]: HOLD_REFUND (" + r6.reason + ")");

console.log("\nAll 6 verifier unit tests passed.");

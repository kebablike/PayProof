/**
 * PayProof Adversarial & Fuzz Verifier Test Suite (Step 59)
 *
 * Proves 0 false settlements across 30+ nasty real-world HTTP 200, malformed,
 * nested-empty, masked-error, BOM, deep-nesting, binary, and prototype-pollution
 * payloads against BOTH verifyUpstreamResponse() and verifySellerResponse().
 */

import assert from "node:assert/strict";
import { verifyUpstreamResponse, type VerifyInput } from "./verify.js";
import { verifySellerResponse, type SellerVerifyRules } from "../middleware/payproofSeller.js";

function makeDeepJson(depth: number, leaf: unknown): string {
  let obj: unknown = leaf;
  for (let i = 0; i < depth; i++) {
    obj = { level: obj };
  }
  return JSON.stringify(obj);
}

let passed = 0;
let hostileCases = 0;
let falseSettlements = 0;

function assertHostile(
  name: string,
  upstreamInput: VerifyInput,
  sellerArgs?: { status: number; body: string | Buffer; rules?: SellerVerifyRules }
) {
  hostileCases += 1;
  const u = verifyUpstreamResponse(upstreamInput);
  if (u.decision === "RELEASE") {
    falseSettlements += 1;
  }
  assert.equal(
    u.decision,
    "HOLD_REFUND",
    `[upstream] expected HOLD_REFUND for "${name}", got ${u.decision} (${u.reason})`
  );

  if (sellerArgs) {
    const s = verifySellerResponse(sellerArgs.status, sellerArgs.body, sellerArgs.rules);
    if (s.decision === "RELEASE") {
      falseSettlements += 1;
    }
    assert.equal(
      s.decision,
      "HOLD_REFUND",
      `[seller] expected HOLD_REFUND for "${name}", got ${s.decision} (${s.reason})`
    );
  }

  passed += 1;
  console.log(`PASS ${passed} [HOSTILE -> HOLD_REFUND] ${name} (${u.reason})`);
}

function assertValid(
  name: string,
  upstreamInput: VerifyInput,
  sellerArgs?: { status: number; body: string | Buffer; rules?: SellerVerifyRules }
) {
  const u = verifyUpstreamResponse(upstreamInput);
  assert.equal(
    u.decision,
    "RELEASE",
    `[upstream] expected RELEASE for "${name}", got ${u.decision} (${u.reason})`
  );

  if (sellerArgs) {
    const s = verifySellerResponse(sellerArgs.status, sellerArgs.body, sellerArgs.rules);
    assert.equal(
      s.decision,
      "RELEASE",
      `[seller] expected RELEASE for "${name}", got ${s.decision} (${s.reason})`
    );
  }

  passed += 1;
  console.log(`PASS ${passed} [VALID -> RELEASE] ${name}`);
}

// 1. Empty string body
assertHostile(
  "01: empty string body",
  { statusCode: 200, contentType: "application/json", bodyText: "" },
  { status: 200, body: "" }
);

// 2. Whitespace-only body
assertHostile(
  "02: whitespace-only body",
  { statusCode: 200, contentType: "application/json", bodyText: "   \n\t\r  " },
  { status: 200, body: "   \n\t\r  " }
);

// 3. Literal "null", "undefined", "{}", "[]"
assertHostile(
  "03: literal JSON null",
  { statusCode: 200, contentType: "application/json", bodyText: "null" },
  { status: 200, body: "null" }
);
assertHostile(
  "04: literal undefined",
  { statusCode: 200, contentType: "application/json", bodyText: "undefined" },
  { status: 200, body: "undefined" }
);
assertHostile(
  "05: empty JSON object {}",
  { statusCode: 200, contentType: "application/json", bodyText: "{}" },
  { status: 200, body: "{}" }
);
assertHostile(
  "06: empty JSON array []",
  { statusCode: 200, contentType: "application/json", bodyText: "[]" },
  { status: 200, body: "[]" }
);

// 4. Nested empty objects/arrays/nulls
assertHostile(
  "07: nested empty array {data: []}",
  { statusCode: 200, contentType: "application/json", bodyText: '{"data":[]}' },
  { status: 200, body: '{"data":[]}' }
);
assertHostile(
  "08: nested empty object {results: {}}",
  { statusCode: 200, contentType: "application/json", bodyText: '{"results":{}}' },
  { status: 200, body: '{"results":{}}' }
);
assertHostile(
  "09: nested null {data: null}",
  { statusCode: 200, contentType: "application/json", bodyText: '{"data":null}' },
  { status: 200, body: '{"data":null}' }
);
assertHostile(
  "10: rejectEmptyArrays on partial payload {ok: true, items: []}",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"ok":true,"items":[]}',
    rejectEmptyArrays: true,
  },
  {
    status: 200,
    body: '{"ok":true,"items":[]}',
    rules: { rejectEmptyArrays: true },
  }
);

// 5. HTTP 200 carrying masked error JSON
assertHostile(
  "11: HTTP 200 masked error {error: 'rate limit exceeded'}",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"error":"rate limit exceeded"}',
  },
  { status: 200, body: '{"error":"rate limit exceeded"}' }
);
assertHostile(
  "12: HTTP 200 masked error {ok: false, error: 'upstream timeout'}",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"ok":false,"error":"upstream timeout"}',
  },
  { status: 200, body: '{"ok":false,"error":"upstream timeout"}' }
);
assertHostile(
  "13: HTTP 200 masked error {status: 'error', message: 'failed'}",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"status":"error","message":"failed"}',
  },
  { status: 200, body: '{"status":"error","message":"failed"}' }
);
assertHostile(
  "14: HTTP 200 masked error {success: false, detail: 'quota exhausted'}",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"success":false,"detail":"quota exhausted"}',
  },
  { status: 200, body: '{"success":false,"detail":"quota exhausted"}' }
);

// 6. HTTP 200 carrying HTML error page (both as application/json and as text/html)
const html502 = "<!DOCTYPE html><html><body>502 Bad Gateway</body></html>";
assertHostile(
  "15: HTTP 200 HTML 502 page with application/json header",
  { statusCode: 200, contentType: "application/json", bodyText: html502 },
  { status: 200, body: html502 }
);
assertHostile(
  "16: HTTP 200 HTML 502 page with text/html header",
  { statusCode: 200, contentType: "text/html; charset=utf-8", bodyText: html502 },
  { status: 200, body: html502 }
);

// 7. HTTP 200 carrying plain text error
assertHostile(
  "17: HTTP 200 plain text 'Service Unavailable' (text/plain)",
  { statusCode: 200, contentType: "text/plain", bodyText: "Service Unavailable" },
  { status: 200, body: "Service Unavailable" }
);

// 8. Truncated JSON
assertHostile(
  "18: truncated JSON payload",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"price": 94210.5, "symbol": "BT',
  },
  { status: 200, body: '{"price": 94210.5, "symbol": "BT' }
);

// 9. UTF-8 BOM-prefixed valid JSON vs BOM-prefixed empty JSON
assertValid(
  "19: UTF-8 BOM-prefixed valid JSON -> RELEASE",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '\uFEFF{"symbol":"BTC","price":94210.5}',
  },
  { status: 200, body: '\uFEFF{"symbol":"BTC","price":94210.5}' }
);
assertHostile(
  "20: UTF-8 BOM-prefixed empty JSON {} -> HOLD_REFUND",
  { statusCode: 200, contentType: "application/json", bodyText: "\uFEFF{}" },
  { status: 200, body: "\uFEFF{}" }
);

// 10. Deeply nested JSON (depth 60)
const deepValid = makeDeepJson(60, { price: 94210.5 });
const deepEmpty = makeDeepJson(60, {});
assertValid(
  "21: deeply nested (depth 60) valid JSON -> RELEASE without stack overflow",
  { statusCode: 200, contentType: "application/json", bodyText: deepValid },
  { status: 200, body: deepValid }
);
assertHostile(
  "22: deeply nested (depth 60) empty-only JSON -> HOLD_REFUND without stack overflow",
  { statusCode: 200, contentType: "application/json", bodyText: deepEmpty },
  { status: 200, body: deepEmpty }
);

// 11. Missing required keys (including prototype property names)
assertHostile(
  "23: missing required key when requireKeys is configured",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"symbol":"BTC"}',
    requireKeys: ["symbol", "price"],
  },
  {
    status: 200,
    body: '{"symbol":"BTC"}',
    rules: { requiredKeys: ["symbol", "price"] },
  }
);
assertHostile(
  "24: Object.prototype property ('toString') cannot satisfy requiredKeys",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"symbol":"BTC"}',
    requireKeys: ["toString"],
  },
  {
    status: 200,
    body: '{"symbol":"BTC"}',
    rules: { requiredKeys: ["toString"] },
  }
);

// 12. Payload smaller than minBodyBytes
assertHostile(
  "25: payload smaller than minBodyBytes",
  {
    statusCode: 200,
    contentType: "application/json",
    bodyText: '{"a":1}',
    minBodyBytes: 32,
  },
  {
    status: 200,
    body: '{"a":1}',
    rules: { minBodyBytes: 32 },
  }
);

// 13. Non-2xx HTTP status codes: 500, 502, 503, 504, 429, 408
for (const code of [500, 502, 503, 504, 429, 408]) {
  assertHostile(
    `26-${code}: HTTP ${code} with valid-looking JSON body`,
    {
      statusCode: code,
      contentType: "application/json",
      bodyText: '{"symbol":"BTC","price":94210.5}',
    },
    { status: code, body: '{"symbol":"BTC","price":94210.5}' }
  );
}

// 14. Non-JSON binary / garbage bytes
const binaryBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0xff, 0xfe]);
assertHostile(
  "27: binary PNG/garbage bytes in HTTP 200",
  {
    statusCode: 200,
    contentType: "application/octet-stream",
    bodyText: binaryBuf.toString("utf8"),
  },
  { status: 200, body: binaryBuf }
);

// 15. Prototype-pollution-like JSON keys
const protoPayload = '{"__proto__":{"admin":true}}';
assertHostile(
  "28: prototype-pollution-only JSON {__proto__: {admin: true}}",
  { statusCode: 200, contentType: "application/json", bodyText: protoPayload },
  { status: 200, body: protoPayload }
);
assert.equal(
  ({} as Record<string, unknown>).admin,
  undefined,
  "Object.prototype must not be polluted!"
);

assert.equal(falseSettlements, 0, `Expected 0 false settlements, got ${falseSettlements}`);
console.log(
  `\nAdversarial verifier suite: ${passed}/${passed} passed (${hostileCases} hostile cases, ${falseSettlements} false settlements).`,
);

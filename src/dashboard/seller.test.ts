import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGatewayServer } from "../gateway/server.js";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "payproof-step10-"));
const storagePath = path.join(tmpDir, "services.json");

const gw1 = createGatewayServer({ storagePath, requirePayment: true });
await new Promise<void>((resolve) => gw1.listen(0, "127.0.0.1", resolve));
const addr1 = gw1.address();
if (!addr1 || typeof addr1 === "string") throw new Error("Bind failed");
const url1 = `http://127.0.0.1:${addr1.port}`;

try {
  // 1. Seller onboarding page loads cleanly
  const pageRes = await fetch(`${url1}/seller`);
  assert.equal(pageRes.status, 200);
  const html = await pageRes.text();
  assert.ok(html.includes("PayProof — Seller Onboarding"));
  console.log("PASS 1/5 [seller page]: GET /seller serves onboarding UI");

  // 2. Register a new seller service via POST /v1/services
  const createRes = await fetch(`${url1}/v1/services`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "fx-rates",
      name: "Live FX Rates",
      upstreamUrl: "http://127.0.0.1:4100/api/quote",
      priceUsd: 0.05,
      timeoutMs: 2000,
      sellerAddress: "0x3333333333333333333333333333333333333333",
      requiredFields: ["symbol", "priceUsd"],
    }),
  });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { callPath: string };
  assert.equal(created.callPath, "/v1/call/fx-rates");
  console.log("PASS 2/5 [register]: POST /v1/services created /v1/call/fx-rates");

  // 3. Invalid input (negative price) rejected with 400
  const badRes = await fetch(`${url1}/v1/services`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "bad-svc",
      name: "Bad",
      upstreamUrl: "not-a-url",
      priceUsd: -1,
    }),
  });
  assert.equal(badRes.status, 400);
  console.log("PASS 3/5 [validation]: Invalid service rejected with HTTP 400");

  // 4. Newly registered service immediately serves HTTP 402 with exact price ($0.05 = 50000)
  const callRes = await fetch(`${url1}/v1/call/fx-rates`);
  assert.equal(callRes.status, 402);
  const reqBody = (await callRes.json()) as {
    accepts: Array<{ maxAmountRequired: string }>;
  };
  assert.equal(reqBody.accepts[0].maxAmountRequired, "50000");
  console.log("PASS 4/5 [instant live]: New service immediately returns x402 for $0.05");
} finally {
  await new Promise<void>((resolve, reject) =>
    gw1.close((err) => (err ? reject(err) : resolve()))
  );
}

// 5. Persistence across server restart
const gw2 = createGatewayServer({ storagePath, requirePayment: true });
await new Promise<void>((resolve) => gw2.listen(0, "127.0.0.1", resolve));
const addr2 = gw2.address();
if (!addr2 || typeof addr2 === "string") throw new Error("Bind failed");
const url2 = `http://127.0.0.1:${addr2.port}`;

try {
  const catRes = await fetch(`${url2}/v1/services`);
  const catJson = (await catRes.json()) as { services: Array<{ id: string; priceUsd: number }> };
  assert.equal(catJson.services.length, 1);
  assert.equal(catJson.services[0].id, "fx-rates");
  assert.equal(catJson.services[0].priceUsd, 0.05);
  console.log("PASS 5/5 [persistence]: Service survived server restart cleanly");
  console.log("\nAll 5 seller onboarding tests passed.");
} finally {
  await new Promise<void>((resolve, reject) =>
    gw2.close((err) => (err ? reject(err) : resolve()))
  );
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

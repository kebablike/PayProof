import assert from "node:assert/strict";
import { createGatewayServer } from "../gateway/server.js";

const gateway = createGatewayServer({ services: [], requirePayment: true });
await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
const addr = gateway.address();
if (!addr || typeof addr === "string") throw new Error("Bind failed");
const base = `http://127.0.0.1:${addr.port}`;

try {
  // 1. GET / serves PayProof landing page HTML
  const r1 = await fetch(`${base}/`);
  assert.equal(r1.status, 200);
  const html = await r1.text();
  assert.match(html, /PayProof/);
  assert.match(html, /Agents pay only when your API returns verified data/);
  assert.match(html, /href="\/seller"/);
  assert.match(html, /href="\/dashboard"/);
  assert.match(html, /href="\/v1\/services"/);
  console.log("PASS 1/3 [landing html]: GET / serves PayProof landing page with all CTAs");

  // 2. Every linked UI & API route on the landing page responds HTTP 200
  for (const route of ["/seller", "/dashboard", "/v1/services", "/v1/metrics", "/health"]) {
    const r = await fetch(`${base}${route}`);
    assert.equal(r.status, 200, `Route ${route} failed with ${r.status}`);
  }
  console.log("PASS 2/3 [linked routes]: /seller, /dashboard, /v1/services, /v1/metrics, /health all HTTP 200");

  // 3. Unknown root route still returns 404 JSON cleanly
  const r3 = await fetch(`${base}/does-not-exist`);
  assert.equal(r3.status, 404);
  console.log("PASS 3/3 [404 guard]: Unknown route returns HTTP 404 cleanly");

  console.log("\nAll 3 landing page tests passed.");
} finally {
  await new Promise<void>((resolve, reject) =>
    gateway.close((err) => (err ? reject(err) : resolve()))
  );
}

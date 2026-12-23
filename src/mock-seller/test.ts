import assert from "node:assert/strict";
import { createMockSellerServer } from "./server.js";

const server = createMockSellerServer();

await new Promise<void>((resolve) => {
  server.listen(0, "127.0.0.1", () => resolve());
});

const address = server.address();
if (!address || typeof address === "string") {
  throw new Error("Failed to bind mock seller port");
}
const baseUrl = `http://127.0.0.1:${address.port}`;

try {
  // 1. Valid response
  const okRes = await fetch(`${baseUrl}/api/quote?symbol=BTC&mode=ok`);
  assert.equal(okRes.status, 200);
  const okJson = (await okRes.json()) as Record<string, unknown>;
  assert.equal(okJson.symbol, "BTC");
  assert.equal(typeof okJson.priceUsd, "number");
  console.log("PASS 1/4 [ok]: HTTP 200 with valid JSON payload", okJson);

  // 2. Garbage response (HTTP 200 with null/useless payload)
  const garbageRes = await fetch(`${baseUrl}/api/quote?symbol=BTC&mode=garbage`);
  assert.equal(garbageRes.status, 200);
  const garbageJson = (await garbageRes.json()) as Record<string, unknown>;
  assert.equal(garbageJson.data, null);
  console.log("PASS 2/4 [garbage]: HTTP 200 with null payload", garbageJson);

  // 3. Server error (HTTP 500)
  const errRes = await fetch(`${baseUrl}/api/quote?symbol=BTC&mode=error`);
  assert.equal(errRes.status, 500);
  console.log("PASS 3/4 [error]: HTTP 500 simulated cleanly");

  // 4. Slow / timeout response
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300);
  let timedOut = false;
  try {
    await fetch(`${baseUrl}/api/quote?symbol=BTC&mode=slow&delayMs=1200`, {
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      timedOut = true;
    } else {
      throw err;
    }
  } finally {
    clearTimeout(timer);
  }
  assert.equal(timedOut, true);
  console.log("PASS 4/4 [slow]: Timeout simulated cleanly");

  console.log("\nAll 4 mock-seller scenarios passed.");
} finally {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

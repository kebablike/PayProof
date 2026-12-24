import assert from "node:assert/strict";
import { ADMIN_UI_CSP } from "./adminUi.js";
import { createProductionGateway } from "./server.js";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log("  PASS:", name);
  } catch (err) {
    failed += 1;
    console.error("  FAIL:", name, err);
  }
}

async function run(): Promise<void> {
  console.log("\n[Step 87] Built-in Admin Dashboard UI Test Suite");

  const secretAdminToken = "super-secret-admin-token-do-not-leak-87";
  const gateway = createProductionGateway({
    dbPath: ":memory:",
    network: "base-sepolia",
    adminToken: secretAdminToken,
    version: "0.87.0",
    routes: [
      {
        routeId: "demo-quote",
        upstreamUrl: "http://127.0.0.1:9999/quote",
        payTo: "0x1111111111111111111111111111111111111111",
        priceMicroUsd: 20_000,
      },
    ],
  });

  try {
    const info = await gateway.listen(0);

    await test("GET /admin/ui returns HTTP 200 HTML with strict security headers", async () => {
      const res = await fetch(info.url + "/admin/ui");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("content-type"), "text/html; charset=utf-8");
      assert.equal(res.headers.get("content-security-policy"), ADMIN_UI_CSP);
      assert.equal(res.headers.get("x-frame-options"), "DENY");
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");

      const html = await res.text();
      assert.ok(html.includes("<!DOCTYPE html>"));
      assert.ok(html.includes("PayProof Admin Console"));
      assert.ok(html.includes("base-sepolia"));
      assert.ok(html.includes("v0.87.0"));
    });

    await test("GET /admin/ui leaks zero secrets, uses sessionStorage only, and avoids innerHTML", async () => {
      const res = await fetch(info.url + "/admin/ui");
      const html = await res.text();

      assert.equal(html.includes(secretAdminToken), false, "Admin token must NEVER appear in HTML");
      assert.equal(html.includes("localStorage"), false, "Must NEVER use localStorage");
      assert.equal(html.includes("innerHTML"), false, "Must NEVER use innerHTML (use textContent)");
      assert.ok(html.includes("sessionStorage"), "Must store admin token in sessionStorage only");
      assert.ok(html.includes("textContent"), "Must render dynamic values with textContent");
    });

    await test("GET /admin/ui wires all required admin & JWKS endpoints", async () => {
      const res = await fetch(info.url + "/admin/ui");
      const html = await res.text();

      const requiredPaths = [
        "/admin/accounting",
        "/admin/keys",
        "/admin/signing-keys/rotate",
        "/.well-known/payproof-jwks.json",
        "/admin/circuits",
        "/admin/export.csv",
      ];
      for (const p of requiredPaths) {
        assert.ok(html.includes(p), "Admin UI must wire endpoint: " + p);
      }
      assert.ok(html.includes("X-PayProof-Admin-Token"));
    });

    await test("GET /admin/keys and GET /admin/circuits enforce X-PayProof-Admin-Token", async () => {
      const unauthKeys = await fetch(info.url + "/admin/keys");
      assert.equal(unauthKeys.status, 401);

      const unauthCircuits = await fetch(info.url + "/admin/circuits");
      assert.equal(unauthCircuits.status, 401);

      gateway.ledger.createApiKey({ label: "ui-test-key", environment: "sandbox" });

      const authKeys = await fetch(info.url + "/admin/keys", {
        headers: { "X-PayProof-Admin-Token": secretAdminToken },
      });
      assert.equal(authKeys.status, 200);
      const keysBody = (await authKeys.json()) as { keys: Array<{ label: string }> };
      assert.equal(keysBody.keys.length, 1);
      assert.equal(keysBody.keys[0].label, "ui-test-key");

      const authCircuits = await fetch(info.url + "/admin/circuits", {
        headers: { "X-PayProof-Admin-Token": secretAdminToken },
      });
      assert.equal(authCircuits.status, 200);
      const cbBody = (await authCircuits.json()) as { circuits: Array<{ routeId: string; state: string }> };
      assert.equal(cbBody.circuits.length, 1);
      assert.equal(cbBody.circuits[0].routeId, "demo-quote");
      assert.equal(cbBody.circuits[0].state, "CLOSED");
    });
  } finally {
    await gateway.close();
  }

  console.log("\nAdmin UI test results: " + passed + " passed, " + failed + " failed");
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

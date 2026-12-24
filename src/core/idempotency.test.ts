import assert from "node:assert/strict";
import {
  computeRequestFingerprint,
  executeIdempotent,
  IdempotencyConflictError,
  IdempotencyStore,
} from "./idempotency.js";

interface MockCallResult {
  decision: "RELEASE" | "HOLD_REFUND";
  body: Record<string, unknown>;
  receiptToken?: string;
}

let passed = 0;
async function test(name: string, fn: () => Promise<void> | void) {
  await fn();
  passed += 1;
  console.log(`PASS ${passed} [${name}]`);
}

await test("computeRequestFingerprint normalizes method case and differentiates URL/body", () => {
  const f1 = computeRequestFingerprint({ method: "post", url: "/v1/call/btc", body: '{"a":1}' });
  const f2 = computeRequestFingerprint({ method: "POST", url: "/v1/call/btc", body: '{"a":1}' });
  const f3 = computeRequestFingerprint({ method: "POST", url: "/v1/call/eth", body: '{"a":1}' });
  const f4 = computeRequestFingerprint({ method: "POST", url: "/v1/call/btc", body: '{"a":2}' });
  assert.equal(f1, f2);
  assert.notEqual(f1, f3);
  assert.notEqual(f1, f4);
});

await test("settled RELEASE call is cached and replayed without re-running upstream or settle()", async () => {
  const store = new IdempotencyStore<MockCallResult>();
  let upstreamCalls = 0;
  let settleCalls = 0;

  const run = () =>
    executeIdempotent({
      store,
      idempotencyKey: "idem_001",
      request: { method: "POST", url: "/v1/call/demo-btc", body: '{"pair":"BTC-USD"}' },
      execute: async () => {
        upstreamCalls += 1;
        settleCalls += 1;
        return {
          decision: "RELEASE" as const,
          body: { price: 94210.5 },
          receiptToken: "rcpt_token_1",
        };
      },
    });

  const first = await run();
  assert.equal(first.replayed, false);
  assert.equal(first.result.decision, "RELEASE");
  assert.equal(first.result.receiptToken, "rcpt_token_1");
  assert.equal(upstreamCalls, 1);
  assert.equal(settleCalls, 1);

  const retry = await run();
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.result, first.result);
  assert.equal(upstreamCalls, 1);
  assert.equal(settleCalls, 1);
});

await test("reusing same idempotency key with different request fingerprint throws IDEMPOTENCY_CONFLICT (409)", async () => {
  const store = new IdempotencyStore<MockCallResult>();

  await executeIdempotent({
    store,
    idempotencyKey: "idem_conflict",
    request: { method: "POST", url: "/v1/call/btc", body: '{"symbol":"BTC"}' },
    execute: async () => ({ decision: "RELEASE" as const, body: { ok: true } }),
  });

  await assert.rejects(
    () =>
      executeIdempotent({
        store,
        idempotencyKey: "idem_conflict",
        request: { method: "POST", url: "/v1/call/btc", body: '{"symbol":"ETH"}' },
        execute: async () => ({ decision: "RELEASE" as const, body: { ok: true } }),
      }),
    (err: unknown) => {
      assert.ok(err instanceof IdempotencyConflictError);
      assert.equal(err.code, "IDEMPOTENCY_CONFLICT");
      assert.equal(err.statusCode, 409);
      return true;
    }
  );
});

await test("concurrent Promise.all calls sharing the same key deduplicate to exactly 1 upstream + 1 settle", async () => {
  const store = new IdempotencyStore<MockCallResult>();
  let upstreamCalls = 0;
  let settleCalls = 0;

  const makeCall = () =>
    executeIdempotent({
      store,
      idempotencyKey: "idem_concurrent",
      request: { method: "GET", url: "/v1/call/demo-weather" },
      execute: async () => {
        upstreamCalls += 1;
        await new Promise((r) => setTimeout(r, 35));
        settleCalls += 1;
        return { decision: "RELEASE" as const, body: { tempC: 19 }, receiptToken: "rcpt_conc" };
      },
    });

  const results = await Promise.all([makeCall(), makeCall(), makeCall(), makeCall(), makeCall()]);
  assert.equal(upstreamCalls, 1);
  assert.equal(settleCalls, 1);
  assert.equal(store.inFlightCount, 0);

  const nonReplayed = results.filter((r) => !r.replayed);
  const replayed = results.filter((r) => r.replayed);
  assert.equal(nonReplayed.length, 1);
  assert.equal(replayed.length, 4);
  for (const r of results) {
    assert.equal(r.result.receiptToken, "rcpt_conc");
  }
});

await test("concurrent call with same key but different fingerprint rejects with IDEMPOTENCY_CONFLICT", async () => {
  const store = new IdempotencyStore<MockCallResult>();

  const p1 = executeIdempotent({
    store,
    idempotencyKey: "idem_conc_conflict",
    request: { method: "GET", url: "/v1/call/a" },
    execute: async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { decision: "RELEASE" as const, body: { a: 1 } };
    },
  });

  const p2 = executeIdempotent({
    store,
    idempotencyKey: "idem_conc_conflict",
    request: { method: "GET", url: "/v1/call/b" },
    execute: async () => ({ decision: "RELEASE" as const, body: { b: 2 } }),
  });

  await assert.rejects(p2, (err: unknown) => {
    assert.ok(err instanceof IdempotencyConflictError);
    assert.equal(err.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(err.statusCode, 409);
    return true;
  });

  const r1 = await p1;
  assert.equal(r1.replayed, false);
});

await test("HOLD_REFUND is NOT cached by default so agent can safely retry once upstream recovers", async () => {
  const store = new IdempotencyStore<MockCallResult>();
  let attempts = 0;
  let settleCalls = 0;

  const run = () =>
    executeIdempotent({
      store,
      idempotencyKey: "idem_retry_hold",
      request: { method: "GET", url: "/v1/call/flaky" },
      execute: async () => {
        attempts += 1;
        if (attempts === 1) {
          return { decision: "HOLD_REFUND" as const, body: { error: "upstream_502" } };
        }
        settleCalls += 1;
        return { decision: "RELEASE" as const, body: { ok: true }, receiptToken: "rcpt_recovered" };
      },
    });

  const first = await run();
  assert.equal(first.result.decision, "HOLD_REFUND");
  assert.equal(first.replayed, false);
  assert.equal(settleCalls, 0);

  const second = await run();
  assert.equal(second.result.decision, "RELEASE");
  assert.equal(second.replayed, false);
  assert.equal(attempts, 2);
  assert.equal(settleCalls, 1);

  const third = await run();
  assert.equal(third.result.decision, "RELEASE");
  assert.equal(third.replayed, true);
  assert.equal(attempts, 2);
  assert.equal(settleCalls, 1);
});

await test("cacheFailures: true caches HOLD_REFUND when explicitly enabled", async () => {
  const store = new IdempotencyStore<MockCallResult>();
  let attempts = 0;

  const run = () =>
    executeIdempotent({
      store,
      idempotencyKey: "idem_cache_fail",
      request: { method: "GET", url: "/v1/call/down" },
      cacheFailures: true,
      execute: async () => {
        attempts += 1;
        return { decision: "HOLD_REFUND" as const, body: { error: "down" } };
      },
    });

  const r1 = await run();
  const r2 = await run();
  assert.equal(r1.replayed, false);
  assert.equal(r2.replayed, true);
  assert.equal(attempts, 1);
});

await test("TTL expiry evicts stale entries and allows fresh execution", async () => {
  let clock = 1_000_000;
  const store = new IdempotencyStore<MockCallResult>({
    ttlMs: 5_000,
    now: () => clock,
  });
  let attempts = 0;

  const run = () =>
    executeIdempotent({
      store,
      idempotencyKey: "idem_ttl",
      request: { method: "GET", url: "/v1/call/quote" },
      execute: async () => {
        attempts += 1;
        return { decision: "RELEASE" as const, body: { attempt: attempts } };
      },
    });

  const r1 = await run();
  assert.equal(r1.replayed, false);
  assert.equal(attempts, 1);

  clock += 4_999;
  const r2 = await run();
  assert.equal(r2.replayed, true);
  assert.equal(attempts, 1);

  clock += 2; // now past 5,000 ms TTL
  assert.equal(store.size, 0);
  const r3 = await run();
  assert.equal(r3.replayed, false);
  assert.equal(attempts, 2);
});

await test("maxEntries caps memory usage by evicting oldest entries", async () => {
  const store = new IdempotencyStore<MockCallResult>({ maxEntries: 3 });

  for (let i = 1; i <= 5; i++) {
    await executeIdempotent({
      store,
      idempotencyKey: `key_${i}`,
      request: { method: "GET", url: `/v1/call/${i}` },
      execute: async () => ({ decision: "RELEASE" as const, body: { i } }),
    });
  }

  assert.equal(store.size, 3);
  assert.equal(store.get("key_1"), undefined);
  assert.equal(store.get("key_2"), undefined);
  assert.ok(store.get("key_3"));
  assert.ok(store.get("key_4"));
  assert.ok(store.get("key_5"));
});

await test("missing idempotencyKey bypasses store and thrown errors clean up in-flight", async () => {
  const store = new IdempotencyStore<MockCallResult>();
  let calls = 0;

  const r1 = await executeIdempotent({
    store,
    idempotencyKey: undefined,
    request: { method: "GET", url: "/v1/call/no-key" },
    execute: async () => {
      calls += 1;
      return { decision: "RELEASE" as const, body: { calls } };
    },
  });
  const r2 = await executeIdempotent({
    store,
    idempotencyKey: "   ",
    request: { method: "GET", url: "/v1/call/no-key" },
    execute: async () => {
      calls += 1;
      return { decision: "RELEASE" as const, body: { calls } };
    },
  });
  assert.equal(r1.replayed, false);
  assert.equal(r2.replayed, false);
  assert.equal(calls, 2);

  await assert.rejects(() =>
    executeIdempotent({
      store,
      idempotencyKey: "idem_throws",
      request: { method: "GET", url: "/v1/call/err" },
      execute: async () => {
        throw new Error("socket_hang_up");
      },
    })
  );
  assert.equal(store.inFlightCount, 0);
  assert.equal(store.size, 0);
});

console.log(`\nIdempotency tests: ${passed}/${passed} passed, 0 failed.`);

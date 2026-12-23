import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, "payproof-cli.mjs");

async function runCli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...env },
      timeout: 10_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout || "",
      stderr: err.stderr || "",
    };
  }
}

function canonicalize(val) {
  if (val === null) return "null";
  if (typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return "[" + val.map(canonicalize).join(",") + "]";
  const keys = Object.keys(val).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalize(val[k])).join(",") + "}";
}

function makeSignedToken(payload, privateKeyPem) {
  const sig = crypto
    .sign(null, Buffer.from(canonicalize(payload), "utf8"), privateKeyPem)
    .toString("base64url");
  return Buffer.from(canonicalize({ payload, signature: sig }), "utf8").toString("base64url");
}

describe("payproof CLI integration tests", () => {
  let server;
  let baseUrl;
  let keyPair;
  let tmpDir;
  let pubKeyPath;
  let validToken;
  let tamperedToken;
  let lastProbeBody;
  let lastCallHeaders;

  before(async () => {
    const kp = crypto.generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    keyPair = kp;

    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "payproof-cli-test-"));
    pubKeyPath = path.join(tmpDir, "pubkey.pem");
    await fs.writeFile(pubKeyPath, kp.publicKey, "utf8");

    const sampleBody = JSON.stringify({ price: 94210.5 });
    const payload = {
      version: "1",
      receiptId: "rcpt_cli_1",
      keyId: "ppk_test_key",
      issuedAt: new Date().toISOString(),
      decision: "RELEASE",
      reason: "verified_json_200",
      amountUsd: "0.02",
      responseSha256: crypto.createHash("sha256").update(sampleBody).digest("hex"),
    };
    validToken = makeSignedToken(payload, kp.privateKey);

    const decoded = JSON.parse(Buffer.from(validToken, "base64url").toString("utf8"));
    decoded.payload.amountUsd = "99.99";
    tamperedToken = Buffer.from(JSON.stringify(decoded), "utf8").toString("base64url");

    server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const u = new URL(req.url || "/", "http://127.0.0.1");

        if (u.pathname === "/v1/status") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ status: "ok", service: "payproof-mock", version: "0.1.0" }));
          return;
        }

        if (u.pathname === "/pubkey") {
          res.writeHead(200, { "Content-Type": "application/x-pem-file" });
          res.end(kp.publicKey);
          return;
        }

        if (u.pathname === "/v1/public-key") {
          // Mirrors the live sandbox: JSON whose publicKeyPem string contains "BEGIN PUBLIC KEY".
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ keyId: "ppk_test_key", algorithm: "Ed25519", publicKeyPem: kp.publicKey }));
          return;
        }

        if (u.pathname === "/v1/sandbox/probe" && req.method === "POST") {
          const body = JSON.parse(raw || "{}");
          lastProbeBody = body;
          if (String(body.url || "").includes("broken")) {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                decision: "HOLD_REFUND",
                reason: "empty_json_object",
                upstreamStatus: 200,
              })
            );
          } else {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                decision: "RELEASE",
                reason: "verified_json_200",
                upstreamStatus: 200,
              })
            );
          }
          return;
        }

        if (u.pathname === "/v1/receipts/verify" && req.method === "POST") {
          const body = JSON.parse(raw || "{}");
          const isOk = body.receipt === validToken; // live API expects { receipt }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify(
              isOk
                ? { valid: true, payload }
                : { valid: false, reason: "invalid_signature" }
            )
          );
          return;
        }

        if (u.pathname === "/v1/verify" && req.method === "POST") {
          const body = JSON.parse(raw || "{}");
          const isValid = body.status === 200 && typeof body.body === "string" && body.body.trim().length > 2 && !body.body.includes('"error"');
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              decision: isValid ? "RELEASE" : "HOLD_REFUND",
              reason: isValid ? "verified_payload" : "empty_or_error_payload",
              matchedPolicy: body.preset ? `preset:${body.preset}` : "preset:json-non-empty",
              receiptId: "rcpt_verify_1",
              receipt: validToken,
            })
          );
          return;
        }

        if (u.pathname === "/v1/call/good") {
          lastCallHeaders = req.headers;
          if (!req.headers["x-payment"]) {
            res.writeHead(402, {
              "Content-Type": "application/json",
              "X-PayProof-Decision": "PAYMENT_REQUIRED",
            });
            res.end(JSON.stringify({ error: "payment_required" }));
            return;
          }
          const isReplay = req.headers["x-payproof-idempotency-key"] === "replay-me";
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-PayProof-Decision": "RELEASE",
            "X-PayProof-Settlement": "SETTLED",
            "X-PayProof-Receipt": validToken,
            "X-PayProof-Idempotent-Replay": isReplay ? "true" : "false",
          });
          res.end(sampleBody);
          return;
        }

        if (u.pathname === "/v1/call/bad") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "X-PayProof-Decision": "HOLD_REFUND",
            "X-PayProof-Settlement": "NOT_SETTLED",
            "X-PayProof-Reason": "empty_json_object",
          });
          res.end("{}");
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("--help prints usage and exits 0", async () => {
    const r = await runCli(["--help"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /payproof probe <url>/);
    assert.match(r.stdout, /payproof verify-receipt <base64url-token>/);
  });

  it("--version prints version and exits 0", async () => {
    const r = await runCli(["--version"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout.trim(), /^payproof \d+\.\d+\.\d+/);
  });

  it("status checks /v1/status and exits 0", async () => {
    const r = await runCli(["status", "--gateway", baseUrl]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Status:\s+ok \(HTTP 200\)/);
  });

  it("probe forwards rules and exits 0 on RELEASE", async () => {
    const r = await runCli([
      "probe",
      "https://api.example.com/quote",
      "--require-key",
      "price,symbol",
      "--min-bytes",
      "16",
      "--reject-empty-arrays",
      "--gateway",
      baseUrl,
    ]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /Decision:\s+RELEASE/);
    assert.deepEqual(lastProbeBody.rules, {
      requireKeys: ["price", "symbol"],
      minBodyBytes: 16,
      rejectEmptyArrays: true,
    });
  });

  it("probe exits 2 on HOLD_REFUND", async () => {
    const r = await runCli([
      "probe",
      "https://api.example.com/broken",
      "--gateway",
      baseUrl,
    ]);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /Decision:\s+HOLD_REFUND/);
  });

  it("call with --payment test displays RELEASE, receipt present, latency, and exits 0", async () => {
    const r = await runCli(["call", `${baseUrl}/v1/call/good`, "--payment", "test"]);
    assert.equal(r.code, 0);
    assert.equal(lastCallHeaders["x-payment"], "test");
    assert.match(r.stdout, /HTTP:\s+200/);
    assert.match(r.stdout, /Decision:\s+RELEASE/);
    assert.match(r.stdout, /Receipt:\s+present/);
    assert.match(r.stdout, /Latency:\s+\d+ ms/);
  });

  it("call without --payment gets 402 and exits 1", async () => {
    const r = await runCli(["call", `${baseUrl}/v1/call/good`]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /HTTP:\s+402/);
  });

  it("call on HOLD_REFUND endpoint exits 2", async () => {
    const r = await runCli(["call", `${baseUrl}/v1/call/bad`, "--payment", "test"]);
    assert.equal(r.code, 2);
    assert.match(r.stdout, /Decision:\s+HOLD_REFUND/);
  });

  it("verify-receipt verifies locally using --pubkey file path (valid -> 0, tampered -> 2)", async () => {
    const ok = await runCli([
      "verify-receipt",
      validToken,
      "--pubkey",
      pubKeyPath,
      "--body",
      JSON.stringify({ price: 94210.5 }),
    ]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /Receipt:\s+VALID/);
    assert.match(ok.stdout, /ID:\s+rcpt_cli_1/);

    const bad = await runCli(["verify-receipt", tamperedToken, "--pubkey", pubKeyPath]);
    assert.equal(bad.code, 2);
    assert.match(bad.stdout, /Receipt:\s+INVALID/);
    assert.match(bad.stdout, /invalid_signature/);
  });

  it("verify-receipt verifies locally using --pubkey HTTP URL", async () => {
    const ok = await runCli(["verify-receipt", validToken, "--pubkey", `${baseUrl}/pubkey`]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /Receipt:\s+VALID/);
  });

  it("verify-receipt verifies locally using --pubkey JSON URL (/v1/public-key shape)", async () => {
    const ok = await runCli(["verify-receipt", validToken, "--pubkey", `${baseUrl}/v1/public-key`]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /Receipt:\s+VALID/);

    const bad = await runCli(["verify-receipt", tamperedToken, "--pubkey", `${baseUrl}/v1/public-key`]);
    assert.equal(bad.code, 2);
    assert.match(bad.stdout, /invalid_signature/);
  });

  it("verify-receipt verifies remotely via --gateway /v1/receipts/verify", async () => {
    const ok = await runCli(["verify-receipt", validToken, "--gateway", baseUrl]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /Receipt:\s+VALID/);

    const bad = await runCli(["verify-receipt", tamperedToken, "--gateway", baseUrl]);
    assert.equal(bad.code, 2);
    assert.match(bad.stdout, /Receipt:\s+INVALID/);
  });

  it("call prints receiptId and replay status in human and --json modes", async () => {
    const first = await runCli(["call", `${baseUrl}/v1/call/good`, "--payment", "test"]);
    assert.equal(first.code, 0);
    assert.match(first.stdout, /Receipt ID:\s+rcpt_cli_1/);
    assert.match(first.stdout, /Replay:\s+false/);

    const replayed = await runCli([
      "call",
      `${baseUrl}/v1/call/good`,
      "--payment",
      "test",
      "--idempotency-key",
      "replay-me",
      "--json",
    ]);
    assert.equal(replayed.code, 0);
    const parsed = JSON.parse(replayed.stdout);
    assert.equal(parsed.receiptId, "rcpt_cli_1");
    assert.equal(parsed.replay, true);
  });

  it("verify-payload calls POST /v1/verify (RELEASE -> 0, HOLD_REFUND -> 2, bad args -> 1)", async () => {
    const ok = await runCli([
      "verify-payload",
      "--status",
      "200",
      "--body",
      '{"symbol":"ETH","price":3500}',
      "--preset",
      "price-feed",
      "--gateway",
      baseUrl,
    ]);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /Decision:\s+RELEASE/);
    assert.match(ok.stdout, /Receipt ID:\s+rcpt_verify_1/);

    const bad = await runCli([
      "verify-payload",
      "--status",
      "200",
      "--body",
      "{}",
      "--gateway",
      baseUrl,
      "--json",
    ]);
    assert.equal(bad.code, 2);
    const badJson = JSON.parse(bad.stdout);
    assert.equal(badJson.decision, "HOLD_REFUND");

    const invalidArgs = await runCli(["verify-payload", "--status", "999", "--body", "{}"]);
    assert.equal(invalidArgs.code, 1);
  });

  it("unknown command and missing args exit 1 with clear error message", async () => {
    const unk = await runCli(["nonexistent"]);
    assert.equal(unk.code, 1);
    assert.match(unk.stderr, /unknown command/);

    const missing = await runCli(["probe"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /requires a <url>/);
  });
});

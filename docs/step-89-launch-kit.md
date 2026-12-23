# PayProof — Production Launch & Pilot Onboarding Kit (Step 89)

## 1. One-Page Technical Brief

### The Problem
Autonomous AI agents paying for APIs over **HTTP 402 / x402** in USDC have no built-in response guarantee. Today, an agent routinely pays for:
- **HTTP 200 empty JSON** (`{}`, `[]`, `{"data":[]}`)
- **Soft errors masked as HTTP 200** (`{"error":"rate_limited"}`, HTML login/Cloudflare pages)
- **Truncated / malformed payloads** or **HTTP 5xx timeouts**

Once a facilitator settles USDC on-chain, the payment is final. In retry loops, a single degraded upstream can silently drain an agent's wallet.

### The Solution — PayProof
PayProof sits between AI agent buyers and x402 API sellers as a **response-verified settlement layer**:
1. **Verify payment proof** before touching the seller's upstream API.
2. **Proxy the request** to the seller's endpoint with strict timeout enforcement.
3. **Verify the actual HTTP response** against declarative JSON/schema/content policies (catching 5xx, timeouts, empty JSON, soft errors, HTML-in-200, UTF-8 BOM, and missing required keys).
4. **Settle strictly on `RELEASE`**: if verification passes, PayProof calls the x402 facilitator `settle()`. If verification fails, PayProof returns `HOLD_REFUND` (**$0 settled**).
5. **Issue a signed Ed25519 receipt** (`X-PayProof-Receipt`) on *every* decision (`RELEASE` and `HOLD_REFUND`), verifiable offline via `/.well-known/payproof-jwks.json`.

### Pricing
- **Sandbox:** **$0 forever** (Base Sepolia testnet + full live Probe, receipt verifier, and SDKs).
- **Production:** **5% protocol fee strictly on verified `RELEASE` settlements** ($0 fee on every `HOLD_REFUND`, $0 monthly minimum, exact integer micro-USD accounting).

### Live Sandbox & Public Resources
- **Interactive Sandbox & Live Probe:** https://payproof-sandbox.vercel.app
- **Seller Integration Wizard (Express, Next.js, Python, MCP, curl):** https://payproof-sandbox.vercel.app/integrate
- **Pricing & Savings Calculator:** https://payproof-sandbox.vercel.app/pricing
- **Security & Cryptographic Receipts:** https://payproof-sandbox.vercel.app/security
- **API & SDK Documentation:** https://payproof-sandbox.vercel.app/docs
- **Live Status & Automated Checks:** https://payproof-sandbox.vercel.app/status

---

## 2. Five-Minute Pilot Onboarding Checklist

Follow these 5 steps to onboard a seller API or AI agent buyer into the pilot:

1. **Test your live URL in the Probe (1 min)**
   - Open https://payproof-sandbox.vercel.app and run your endpoint through the Probe, or test via `POST /v1/verify`.
   - Confirm valid responses return `RELEASE` and broken/empty responses return `HOLD_REFUND`.

2. **Pick a verification policy preset (1 min)**
   - Choose one of the built-in presets or add custom rules (`requireKeys`, `minBodyBytes`, `rejectEmptyArrays`):
     - `price-feed` — non-empty JSON with numeric price/quote fields
     - `llm-completion` — non-empty model output without soft error envelopes
     - `search-results` — non-empty result list
     - `json-non-empty` — general strict JSON object/array check

3. **Wire the seller middleware or proxy route (2 min)**
   - **Drop-in middleware (Express / Next.js):** use `payproofSellerMiddleware` (`src/middleware/payproofSeller.ts` or download from `/sdk/payproof-seller.ts`) to verify responses before calling `settle()`.
   - **Managed proxy route:** register your endpoint in `PAYPROOF_ROUTES_JSON` on the PayProof gateway under `/v1/proxy/:routeId` with your `payTo` USDC address and `priceMicroUsd`.
   - **Agent buyers:** call via `sdk/python/payproof_tools.py` (OpenAI/LangChain), `sdk/mcp/payproof-mcp.mjs` (Claude Desktop / Cursor), or `bin/payproof-cli.mjs`.

4. **Verify an Ed25519 receipt offline (30 sec)**
   - Fetch `GET /.well-known/payproof-jwks.json` and verify `X-PayProof-Receipt` locally with `payproof verify-receipt` or `node:crypto`.
   - Confirm any tampering with `decision` or `amountUsd` fails signature verification immediately.

5. **Go live (30 sec)**
   - Issue a customer API key via `/admin/ui` (or `POST /admin/keys`), set `X-PayProof-Idempotency-Key` on agent retries, and monitor live calls, buyer savings, and circuit health in `/admin/ui`.

---

## 3. Technical FAQ (Builder Objections)

### How much latency does PayProof add?
PayProof's response verifier, policy engine, idempotency check, and Ed25519 receipt signing run in **< 2 ms** of CPU overhead in-process. Total wall-clock overhead is dominated purely by the upstream API and facilitator round-trip (live sandbox benchmark p50 ~230-270 ms end-to-end).

### Does PayProof custody buyer or seller funds?
**No — zero custody.** PayProof never holds user private keys or pools USDC balances. Payment proofs are verified and settled directly through the x402 facilitator (`verify` before upstream, `settle` only after `RELEASE`), sending net settlement directly to the seller's configured `payTo` address.

### How can buyers and sellers audit decisions without trusting PayProof's servers?
Every call returns a compact signed **Ed25519** receipt (`X-PayProof-Receipt`) containing `receiptId`, `decision`, `reason`, `amountUsd`, `responseSha256`, `txHash`, `network`, and `keyId`. Anyone can verify receipts completely offline using the public keys published at `/.well-known/payproof-jwks.json` — even after signing-key rotation (retired keys remain published for historical verification).

### What happens if an AI agent retries the same request due to a network blip?
Clients pass `X-PayProof-Idempotency-Key`. If a prior call with the same key and request payload already settled (`RELEASE`), PayProof returns the exact cached response and original `receiptId` with `X-PayProof-Idempotent-Replay: true` — **zero double-charging**. Reusing the same key with a different payload returns HTTP `409 Conflict`. Failed `HOLD_REFUND` calls are not locked, so agents can safely retry after the upstream recovers.

### What happens if a seller's upstream API goes down or starts timing out?
PayProof's per-route **Circuit Breaker** tracks consecutive upstream 5xx errors and timeouts. Once the threshold is reached (default 5), the circuit transitions to `OPEN`: incoming requests fail fast with HTTP `503`, `X-PayProof-Decision: HOLD_REFUND`, `reason: upstream_circuit_open`, **0 upstream calls**, **0 facilitator settlement calls**, and a valid signed Ed25519 receipt proving $0 was charged. After the cooldown window (default 30s), a single `HALF_OPEN` probe tests recovery and automatically closes the circuit once healthy.

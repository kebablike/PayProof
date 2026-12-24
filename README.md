# PayProof

**Response-verified HTTP 402 / x402 micropayments gateway for AI agents and APIs.**

PayProof sits between a paying agent and an x402-paid API and checks the upstream response **before** settlement:

- The upstream response verifies → decision `RELEASE`, payment is settled.
- The upstream times out, returns HTTP 5xx, or returns an empty / `null` / masked-error 200 → decision `HOLD_REFUND`, the call settles **$0**.
- The 5% platform fee applies **only** to verified `RELEASE` deliveries.

Every decision can carry an **Ed25519-signed receipt** that anyone can verify against the published key set (JWKS, with key rotation).

## Live public sandbox

**https://payproof-sandbox.vercel.app** — test mode on Base Sepolia (`eip155:84532`). Send `X-Payment: test`; no wallet or real funds needed.

| Endpoint | Purpose |
| --- | --- |
| [`/.well-known/x402`](https://payproof-sandbox.vercel.app/.well-known/x402) | x402 discovery document (paid resources, contact) |
| [`/openapi.json`](https://payproof-sandbox.vercel.app/openapi.json) | OpenAPI 3.1 specification |
| [`/llms.txt`](https://payproof-sandbox.vercel.app/llms.txt) | Machine-readable overview for agents |
| [`/.well-known/payproof-jwks.json`](https://payproof-sandbox.vercel.app/.well-known/payproof-jwks.json) | Ed25519 receipt verification keys (rotation keyset) |
| [`/status`](https://payproof-sandbox.vercel.app/status) | Live status dashboard |
| [`/docs`](https://payproof-sandbox.vercel.app/docs) | Integration docs, verification rules, FAQ |
| [`/mcp`](https://payproof-sandbox.vercel.app/mcp) | Remote Streamable HTTP MCP endpoint (JSON-RPC 2.0) |

Try it:

```bash
# Unpaid: HTTP 402 with the x402 accepts[] payment challenge
curl -si 'https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?symbol=BTC&mode=ok'

# Paid (sandbox test mode): verified response -> RELEASE / SETTLED
curl -si 'https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?symbol=BTC&mode=ok' -H 'X-Payment: test'

# Upstream failure (mode=error): HOLD_REFUND / NOT_SETTLED, $0 charged
curl -si 'https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?symbol=BTC&mode=error' -H 'X-Payment: test'
```

Demo endpoints: `/v1/call/demo-crypto-quote` ($0.02), `/v1/call/demo-weather` ($0.01), `/v1/call/demo-llm-summary` ($0.05). Demo `mode` values: `ok`, `garbage`, `error`, `slow`.

## Quickstart

Requires Node.js (CI and the Docker image use Node 24) and npm.

```bash
git clone https://github.com/kebablike/PayProof.git
cd PayProof
npm install
npm run typecheck
npm test
npm run build
```

Docker:

```bash
docker build -t payproof .
# or, with docker compose (set PAYPROOF_ADMIN_TOKEN in .env first; see .env.production.example)
cp .env.production.example .env
docker compose up -d --build
```

The gateway defaults to `PAYPROOF_NETWORK=base-sepolia` and `PAYPROOF_DRY_RUN=true` (no on-chain settlement). See `docs/step-69-production-runbook.md` and `docs/step-88-deploy-guide.md`.

## SDKs, MCP server and CLI

| Component | Path | Notes |
| --- | --- | --- |
| TypeScript SDK | [`src/sdk/payproofFetch.ts`](src/sdk/payproofFetch.ts) | Zero-dependency `payproofFetch` and `probeEndpoint` on standard `fetch` |
| Python SDK | [`sdk/python/`](sdk/python/) | Zero-dependency `payproof_fetch` and `probe_endpoint` (Python 3.9+ stdlib); `payproof_tools.py` adds OpenAI / LangChain tool wrappers |
| MCP server (stdio) | [`sdk/mcp/payproof-mcp.mjs`](sdk/mcp/payproof-mcp.mjs) | Zero-dependency stdio MCP server (Node 18+), tools `payproof_call` and `payproof_probe` |
| MCP server (remote HTTP) | [`src/mcp/remoteMcp.ts`](src/mcp/remoteMcp.ts) | Streamable HTTP / JSON-RPC 2.0 at `/mcp` on the gateway (`https://payproof-sandbox.vercel.app/mcp`) |
| CLI | [`bin/payproof-cli.mjs`](bin/payproof-cli.mjs) | `probe`, `call`, `verify-receipt`, `verify-payload`, `status` |

TypeScript:

```ts
import { payproofFetch } from "./src/sdk/payproofFetch";
const r = await payproofFetch(
  "https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?symbol=BTC&mode=ok",
  { paymentHeader: "test" },
);
console.log(r.ok, r.decision, r.data);
```

Python:

```python
import sys; sys.path.insert(0, "sdk/python")
from payproof_client import payproof_fetch
r = payproof_fetch("https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?symbol=BTC&mode=ok", payment_header="test")
print(r.ok, r.decision, r.charged_usd, r.data)
```

Local stdio MCP client config (Claude Desktop, Cursor, ...):

```json
{
  "mcpServers": {
    "payproof": {
      "command": "node",
      "args": ["/absolute/path/to/PayProof/sdk/mcp/payproof-mcp.mjs"]
    }
  }
}
```

Remote Streamable HTTP MCP (no local process):

```json
{
  "mcpServers": {
    "payproof": {
      "url": "https://payproof-sandbox.vercel.app/mcp"
    }
  }
}
```

```bash
# Discovery metadata
curl -s https://payproof-sandbox.vercel.app/mcp

# JSON-RPC initialize
curl -s https://payproof-sandbox.vercel.app/mcp \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"curl","version":"0.0.1"}}}'
```

- `payproof_call` — call a PayProof-protected endpoint (optionally with `paymentHeader`) and get the decision (`RELEASE` / `HOLD_REFUND`), settlement state, cost and payload. Omit the payment header to inspect the HTTP 402 challenge.
- `payproof_probe` — probe a public HTTPS JSON endpoint through `/v1/sandbox/probe` to see whether it would `RELEASE` or `HOLD_REFUND`.

The remote `/mcp` endpoint exposes the same two tools. `payproof_probe` on the remote server omits `sandboxBaseUrl` so callers cannot redirect server-side fetches, and both tools enforce SSRF protections (public URLs only, DNS re-check, redirect re-validation, 30s timeout cap).

Set `PAYPROOF_SANDBOX_URL` to point the local stdio MCP server at another gateway.

CLI:

```bash
node bin/payproof-cli.mjs status
node bin/payproof-cli.mjs call 'https://payproof-sandbox.vercel.app/v1/call/demo-weather?mode=ok' --payment test
node bin/payproof-cli.mjs probe https://jsonplaceholder.typicode.com/todos/1 --require-key id,title
node bin/payproof-cli.mjs verify-receipt <base64url-receipt>
```

Tests for the MCP server and Python SDK:

```bash
npm run test:mcp
npm run test:remote-mcp
python3 -m unittest discover -s sdk/python -v
```

## Receipts

Paid calls return `X-PayProof-Receipt` and `X-PayProof-Receipt-Key`. Receipts are Ed25519-signed; verify them with `POST /v1/receipts/verify` or `payproof verify-receipt`, and fetch the current and previous public keys from [`/.well-known/payproof-jwks.json`](https://payproof-sandbox.vercel.app/.well-known/payproof-jwks.json) (or `/v1/public-keys`).

## Networks and settlement

The production gateway (`src/prod`, `src/facilitator`) supports x402 USDC settlement through a facilitator on **Base Sepolia** (`eip155:84532`) and **Base Mainnet** (`eip155:8453`), selected with `PAYPROOF_NETWORK`. `PAYPROOF_DRY_RUN=true` validates payments locally without on-chain settlement. The public sandbox runs in test mode on Base Sepolia.

## License

[MIT](LICENSE) © 2026 PayProof

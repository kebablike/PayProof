# PayProof Production Gateway — Deployment Guide (Step 88)

This guide covers deploying the unified PayProof production gateway (`dist/prod/start.js`) with zero external database dependencies (built-in `node:sqlite` WAL), Ed25519 signed receipts, per-key rate limiting, upstream circuit breaking, and the built-in `/admin/ui` console.

---

## 1. Environment Variables Reference

Start from `.env.production.example` and generate a strong admin token:

```bash
cp .env.production.example .env
openssl rand -hex 32   # use as PAYPROOF_ADMIN_TOKEN
```

| Variable | Default | Production Value / Notes |
| --- | --- | --- |
| `PORT` | `8787` | HTTP listen port inside container |
| `HOST` | `0.0.0.0` | Bind address |
| `PAYPROOF_DB_PATH` | `/data/payproof.sqlite` | Persistent SQLite WAL ledger & API key store |
| `PAYPROOF_NETWORK` | `base-sepolia` | Set to `base-mainnet` (`eip155:8453`) for live USDC |
| `PAYPROOF_DRY_RUN` | `true` | Set to `false` **only** when ready for live on-chain settlement |
| `PAYPROOF_FACILITATOR_URL` | `https://x402.org/facilitator` | Your x402 facilitator base URL |
| `PAYPROOF_FACILITATOR_AUTH_TOKEN` | *(empty)* | Bearer token if your facilitator requires auth |
| `PAYPROOF_ADMIN_TOKEN` | *(unset)* | Required 32+ byte secret for `/admin/*` APIs and `/admin/ui` |
| `PAYPROOF_ROUTES_JSON` | `[]` | JSON array of seller routes exposed under `/v1/proxy/:routeId` |
| `PAYPROOF_RATE_LIMIT_ENABLED` | `true` | Enforces per-key `rateLimitPerMin` with HTTP `429` + `Retry-After` |
| `PAYPROOF_CIRCUIT_BREAKER_ENABLED` | `true` | Opens per-route circuit after consecutive 5xx/timeouts |
| `PAYPROOF_CB_FAILURE_THRESHOLD` | `5` | Consecutive upstream 5xx/timeouts to trip `OPEN` |
| `PAYPROOF_CB_COOLDOWN_MS` | `30000` | Cooldown (ms) before `HALF_OPEN` probe |

### Switching to Base Mainnet Live USDC

When moving from Base Sepolia dry-run to Base Mainnet production:

```env
PAYPROOF_NETWORK=base-mainnet
PAYPROOF_DRY_RUN=false
PAYPROOF_FACILITATOR_URL=https://x402.org/facilitator
PAYPROOF_FACILITATOR_AUTH_TOKEN=<your-facilitator-token>
PAYPROOF_ROUTES_JSON=[{"routeId":"price-feed","upstreamUrl":"https://api.seller.example/v1/quote","payTo":"0xYourSellerUsdcAddress","priceMicroUsd":20000,"policy":{"preset":"price-feed"}}]
```

Verify the startup log prints `"network":"base-mainnet"`, `"caip2":"eip155:8453"`, and `"dryRun":false`, and run one small live smoke call before onboarding external traffic.

---

## 2. Option A — $5 VPS with Docker Compose + Caddy Auto-TLS

Best for lowest predictable cost (~$5/month) and full ownership of the SQLite WAL volume.

1. Provision any Ubuntu/Debian VPS (1 vCPU, 1 GB RAM) with Docker & Docker Compose installed and point `gateway.yourdomain.com` A/AAAA DNS records to the VPS IP.
2. Clone the repo and create `.env`:

```bash
git clone <your-repo-url> payproof && cd payproof
cp .env.production.example .env
nano .env
docker compose up -d --build
```

3. Verify the container healthcheck:

```bash
curl -fsS http://127.0.0.1:8787/v1/health
```

4. Put **Caddy** in front for automatic Let's Encrypt TLS (`/etc/caddy/Caddyfile`):

```caddy
gateway.yourdomain.com {
    reverse_proxy 127.0.0.1:8787
}
```

Reload Caddy (`sudo systemctl reload caddy`). `https://gateway.yourdomain.com/v1/health` and `https://gateway.yourdomain.com/admin/ui` are now live over HTTPS.

---

## 3. Option B — Fly.io (Free/Low-Cost with Persistent Volume)

1. Create the app and a 1 GB persistent volume mounted at `/data`:

```bash
fly launch --no-deploy --dockerfile Dockerfile
fly volumes create payproof_data --size 1 --region fra
```

2. Add the volume mount to `fly.toml`:

```toml
[env]
  PORT = "8787"
  HOST = "0.0.0.0"
  PAYPROOF_DB_PATH = "/data/payproof.sqlite"
  PAYPROOF_NETWORK = "base-sepolia"
  PAYPROOF_DRY_RUN = "true"

[[mounts]]
  source = "payproof_data"
  destination = "/data"

[http_service]
  internal_port = 8787
  force_https = true
  auto_stop_machines = "off"
  min_machines_running = 1
```

3. Set secrets and deploy:

```bash
fly secrets set PAYPROOF_ADMIN_TOKEN="$(openssl rand -hex 32)"
fly deploy
```

---

## 4. Option C — Railway

1. Connect the GitHub repository in Railway; Railway auto-detects `Dockerfile`.
2. Attach a **Persistent Volume** mounted at `/data`.
3. Configure environment variables (`PAYPROOF_DB_PATH=/data/payproof.sqlite`, `PAYPROOF_ADMIN_TOKEN`, `PAYPROOF_NETWORK`, `PAYPROOF_DRY_RUN`, `PAYPROOF_ROUTES_JSON`).
4. Set the healthcheck path to `/v1/health` on port `8787`.

---

## 5. Persistent SQLite WAL Backups

PayProof runs SQLite in **WAL mode** (`payproof.sqlite`, `payproof.sqlite-wal`, `payproof.sqlite-shm`). Never copy the raw `.sqlite` file with `cp` while writes are active; use SQLite's online backup API via `sqlite3` so backups are atomic and consistent:

```bash
# Daily online backup cron (02:15 UTC)
15 2 * * * docker exec payproof-gateway sh -c 'sqlite3 /data/payproof.sqlite ".backup /data/backup-$(date +\%F).sqlite"'
```

Rotate backups older than 14 days and sync `/data/backup-*.sqlite` off-box (e.g., S3/R2/Backblaze via `rclone`). You can also pull an instant accounting snapshot at any time via `GET /admin/export.csv`.

---

## 6. Accessing `/admin/ui` Securely

1. Always access `https://<your-domain>/admin/ui` over HTTPS (never plain HTTP on a public network).
2. Paste your `PAYPROOF_ADMIN_TOKEN` into the **Admin Session Authentication** bar and click **Unlock Session**.
3. The console stores the token **strictly in browser `sessionStorage`** (never `localStorage`, never URL query parameters) and sends it via the `X-PayProof-Admin-Token` header.
4. Click **Lock & Clear** when finished (or close the tab) to wipe the token from `sessionStorage`.
5. From `/admin/ui` you can inspect live micro-USD accounting, issue/rotate/revoke customer API keys, rotate Ed25519 signing keys (`/.well-known/payproof-jwks.json`), monitor per-route circuit breakers (`/admin/circuits`), and download `payproof-ledger.csv`.

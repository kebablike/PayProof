# PayProof Production Runbook (Step 69)

Operational reference for running PayProof in production with real Base Mainnet USDC settlement, Ed25519 receipt signing & rotation, and SQLite WAL ledger persistence.

---

## 1. Required Environment Variables

| Variable | Required | Example / Format | Notes |
| --- | --- | --- | --- |
| `PAYPROOF_NETWORK` | Yes | `base-sepolia` or `base-mainnet` | Selects CAIP-2 chain & USDC contract preset |
| `PAYPROOF_FACILITATOR_URL` | Yes (live) | `https://facilitator.example.com` | Base URL exposing `POST /verify` and `POST /settle` |
| `PAYPROOF_FACILITATOR_API_KEY` | If required | `fac_live_...` | Sent as `Authorization: Bearer <key>` |
| `PAYPROOF_FACILITATOR_TIMEOUT_MS` | No | `8000` | Hard abort timeout per facilitator HTTP call |
| `PAYPROOF_FACILITATOR_DRY_RUN` | No | `false` | Must be `false` in production; `true` for local/CI |
| `PAYPROOF_PAY_TO` | Yes | `0x...` (40 hex chars) | Seller/treasury EVM payout address |
| `PAYPROOF_FEE_RATE_BPS` | No | `500` | Integer basis points (`500` = 5.00%) |
| `PAYPROOF_RECEIPT_PRIVATE_KEY_PEM` | Yes | PKCS#8 Ed25519 PEM | Active signing key (keep secret; never commit) |
| `PAYPROOF_RECEIPT_KEY_ID` | Yes | `ppk_<16 hex>` | Matches SHA-256 fingerprint of active public key |
| `PAYPROOF_RECEIPT_RETIRING_KEYS_JSON` | During rotation | JSON array of `{keyId, publicKeyPem}` | Read-only keys kept during grace period |
| `PAYPROOF_RECEIPT_REVOKED_KEY_IDS` | On compromise | Comma-separated `ppk_...` | Immediately rejected with `key_revoked` |
| `PAYPROOF_LEDGER_DB_PATH` | Yes | `/var/lib/payproof/ledger.sqlite` | Persistent volume with WAL support (not `/tmp`) |

---

## 2. Switching from Base Sepolia to Base Mainnet USDC

### Network Presets (Built Into `src/facilitator/x402Facilitator.ts`)
- **Base Sepolia (testnet):** `eip155:84532` · USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e` (6 decimals)
- **Base Mainnet (production):** `eip155:8453` · USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (6 decimals)

### Pre-Flight Checklist
1. Confirm `PAYPROOF_PAY_TO` is a checksummed Base Mainnet wallet/multisig you control.
2. Verify facilitator connectivity and auth against `base-mainnet` with a **$0.01** (`10000` micro-USD) canary call.
3. Confirm `PAYPROOF_FACILITATOR_DRY_RUN=false`.
4. Confirm `PAYPROOF_LEDGER_DB_PATH` points to a backed-up persistent disk (not ephemeral serverless storage).
5. Run local verification suite before cutover:
   ```bash
   npm run typecheck && npm test
   ```
6. Set `PAYPROOF_NETWORK=base-mainnet` and `PAYPROOF_FACILITATOR_URL=<mainnet facilitator>`, then restart/deploy.
7. Execute 2 live canary checks:
   - **Good upstream (HTTP 200 valid JSON):** verify `decision=RELEASE`, `settled=true`, non-null Base Mainnet `txHash`, exact 5% fee split in `settlements`, and valid Ed25519 receipt.
   - **Broken upstream (HTTP 500 or empty HTTP 200):** verify `decision=HOLD_REFUND`, `settled=false`, `txHash=null`, and **zero** on-chain USDC debit.

---

## 3. Ed25519 Receipt Key Rotation Procedure

### Planned Zero-Downtime Rotation (Recommended Every 90 Days)
1. **Generate new Ed25519 keypair** offline using `kenerateReceiptKeyPair()` from `src/core/receipts.ts`.
2. **Stage retiring key:** Copy the current active `{ keyId, publicKeyPem }` into `PAYPROOF_RECEIPT_RETIRING_KEYS_JSON`.
3. **Promote new active key:** Set `PAYPROOF_RECEIPT_PRIVATE_KEY_PEM` and `PAYPROOF_RECEIPT_KEY_ID` to the new keypair, then deploy/reload.
   - All new receipts are signed with the new `activeKeyId`.
   - `exportPublicKeySet()` publishes both `active` and `retiring` public keys.
   - Existing receipts signed by the old key continue to verify seamlessly during the grace window.
4. **Grace period (7-30 days):** Wait until all in-flight receipt verification windows (`maxAgeMs`) have passed.
5. **Prune retiring key:** Remove the old key from `PAYPROOF_RECEIPT_RETIRING_KEYS_JSON` and redeploy.

### Emergency Revocation (Suspected Key Compromise)
1. Generate a fresh Ed25519 keypair immediately.
2. Add the compromised `keyId` to `PAYPROOF_RECEIPT_REVOKED_KEY_IDS` and remove it from `PAYPROOF_RECEIPT_RETIRING_KEYS_JSON`.
3. Set `PAYPROOF_RECEIPT_PRIVATE_KEY_PEM` and `PAYPROOF_RECEIPT_KEY_ID` to the fresh keypair and deploy immediately.
4. Verify that any receipt signed by the compromised key returns `{ valid: false, reason: "key_revoked" }`.

---

## 4. SQLite WAL Ledger Backup & Integrity Verification

The ledger uses `node:sqlite` (`DatabaseSync`) in `WAL` mode. **Never copy a live WAL database with plain `cp` while writes are active** without checkpointing or using SQLite's online `VACUUM INTO`.

### Safe Online Backup (Zero Downtime)
```bash
BACKUP_DIR="/var/backups/payproof"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$BACKUP_DIR"

# Atomic consistent snapshot via SQLite VACUUM INTO
node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.env.PAYPROOF_LEDGER_DB_PATH);
  db.exec(\"VACUUM INTO '${BACKUP_DIR}/ledger-${TS}.sqlite'\");
  db.close();
"

# Verify backup integrity
node -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync('${BACKUP_DIR}/ledger-${TS}.sqlite', { readOnly: true });
  console.log(db.prepare('PRAGMA integrity_check;').all());
  db.close();
"
```
- Restrict permissions: `chmod 600 "$BACKUP_DIR/ledger-$TS.sqlite"`.
- Retain daily snapshots for at least 30 days (encrypted at rest off-box).

### Restore Procedure
1. Stop the PayProof process so no writer holds the WAL lock.
2. Move the corrupt `ledger.sqlite`, `ledger.sqlite-wal`, and `ledger.sqlite-shm` aside to a quarantine folder.
3. Copy the verified backup file to `$PAYPROOF_LEDGER_DB_PATH` and run `PRAGMA integrity_check;`.
4. Start PayProof and confirm `getAccountingSummary()` totals match the last known audit snapshot.

---

## 5. Rollback Steps

### A. Facilitator / Mainnet Rollback (Immediate Freeze)
1. Set `PAYPROOF_NETWORK=base-sepolia` (or point `PAYPROOF_FACILITATOR_URL` to the previous stable facilitator / enable maintenance mode).
2. Redeploy or restart the service.
3. Confirm no further mainnet `/settle` calls are emitted in facilitator logs.
4. Reconcile any in-flight `receipt_id` records against on-chain BaseScan transactions; because `settlements.receipt_id` is a primary key, replaying a settled receipt cannot double-book revenue.

### B. Deployment Rollback
1. Roll back to the previous known-good release artifact / Vercel deployment.
2. Keep `PAYPROOF_RECEIPT_RETIRING_KEYS_JSON` populated with the newer key's public PEM so receipts issued during the rolled-back release still verify.
3. Re-run health and verification checks (`/v1/status`, `/v1/public-key`, `npm test`).

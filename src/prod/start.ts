/**
 * PayProof Production Gateway CLI Entrypoint (Step 76)
 *
 * Reads configuration from environment variables and supports graceful
 * SIGINT / SIGTERM shutdown.
 */

import fs from "node:fs";
import type { SupportedNetworkId } from "../facilitator/x402Facilitator.js";
import { createProductionGateway, type ProxyRouteConfig } from "./server.js";

function parseNetwork(raw: string | undefined): SupportedNetworkId {
  if (raw === "base-mainnet") return "base-mainnet";
  return "base-sepolia";
}

function parseDryRun(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  return raw.trim().toLowerCase() !== "false";
}

function parseRoutes(raw: string | undefined): ProxyRouteConfig[] {
  if (!raw || raw.trim().length === 0) return [];
  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) return parsed as ProxyRouteConfig[];
  if (parsed && typeof parsed === "object") {
    return Object.entries(parsed as Record<string, ProxyRouteConfig>).map(
      ([routeId, cfg]) => ({ ...cfg, routeId: cfg.routeId || routeId })
    );
  }
  return [];
}

async function main(): Promise<void> {
  const port = Number(process.env.PORT || "8787");
  const host = process.env.HOST || "0.0.0.0";
  const defaultDbPath = fs.existsSync("/data")
    ? "/data/payproof.sqlite"
    : "./data/payproof.sqlite";
  const dbPath = process.env.PAYPROOF_DB_PATH || defaultDbPath;
  const network = parseNetwork(process.env.PAYPROOF_NETWORK);
  const facilitatorUrl =
    process.env.PAYPROOF_FACILITATOR_URL || "https://x402.org/facilitator";
  const facilitatorAuthToken = process.env.PAYPROOF_FACILITATOR_AUTH_TOKEN;
  const adminToken = process.env.PAYPROOF_ADMIN_TOKEN;
  const dryRun = parseDryRun(process.env.PAYPROOF_DRY_RUN);
  const routes = parseRoutes(process.env.PAYPROOF_ROUTES_JSON);

  const rateLimitEnabled = (process.env.PAYPROOF_RATE_LIMIT_ENABLED ?? "true").trim().toLowerCase() !== "false";
  const circuitBreakerEnabled = (process.env.PAYPROOF_CIRCUIT_BREAKER_ENABLED ?? "true").trim().toLowerCase() !== "false";
  const cbFailureThreshold = Number(process.env.PAYPROOF_CB_FAILURE_THRESHOLD || "5");
  const cbCooldownMs = Number(process.env.PAYPROOF_CB_COOLDOWN_MS || "30000");

  const gateway = createProductionGateway({
    dbPath,
    network,
    facilitatorUrl,
    facilitatorAuthToken,
    adminToken,
    dryRun,
    routes,
    rateLimit: { enabled: rateLimitEnabled },
    circuitBreaker: {
      enabled: circuitBreakerEnabled,
      failureThreshold: Number.isInteger(cbFailureThreshold) && cbFailureThreshold > 0 ? cbFailureThreshold : 5,
      cooldownMs: Number.isFinite(cbCooldownMs) && cbCooldownMs > 0 ? cbCooldownMs : 30_000,
    },
  });

  const info = await gateway.listen(port, host);
  console.log(
    JSON.stringify({
      event: "payproof_gateway_started",
      url: info.url,
      network: gateway.network.id,
      caip2: gateway.network.caip2,
      dryRun,
      dbPath,
      activeKeyId: gateway.keyRing.getActiveKeyId(),
      routes: routes.map((r) => r.routeId),
      adminEnabled: Boolean(adminToken),
    })
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(JSON.stringify({ event: "payproof_gateway_stopping", signal }));
    try {
      await gateway.close();
      console.log(JSON.stringify({ event: "payproof_gateway_stopped", signal }));
      process.exit(0);
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "payproof_gateway_stop_error",
          error: err instanceof Error ? err.message : String(err),
        })
      );
      process.exit(1);
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error(
    JSON.stringify({
      event: "payproof_gateway_fatal",
      error: err instanceof Error ? err.message : String(err),
    })
  );
  process.exit(1);
});

import crypto from "node:crypto";
import type { ServiceConfig } from "../gateway/types.js";

// Base Sepolia testnet USDC contract (used for test-mode x402)
export const BASE_SEPOLIA_NETWORK = "eip155:84532";
export const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const PAYPROOF_FEE_BPS = 500; // 5% = 500 basis points

export interface X402PaymentRequirement {
  x402Version: 1;
  accepts: Array<{
    scheme: "exact";
    network: string;
    maxAmountRequired: string; // integer in USDC 6-decimal base units
    resource: string;
    description: string;
    payTo: string;
    asset: string;
    maxTimeoutSeconds: number;
  }>;
}

export interface X402PaymentPayload {
  x402Version: 1;
  scheme: "exact";
  network: string;
  payer: string;
  payTo: string;
  amount: string; // base units (6 decimals)
  asset: string;
  nonce: string;
  expiresAt: number; // unix seconds
  signature: string;
}

export interface VerifyPaymentResult {
  valid: boolean;
  reason: string;
  payload?: X402PaymentPayload;
}

export interface SettlePaymentResult {
  settled: boolean;
  txHash: string;
  grossUsd: number;
  platformFeeUsd: number;
  sellerNetUsd: number;
}

export interface PaymentFacilitator {
  verify(
    rawHeader: string,
    service: ServiceConfig
  ): Promise<VerifyPaymentResult>;
  settle(
    payload: X402PaymentPayload,
    service: ServiceConfig
  ): Promise<SettlePaymentResult>;
}

export function usdToUsdcBaseUnits(usd: number): string {
  return String(Math.round(usd * 1_000_000));
}

export function usdcBaseUnitsToUsd(baseUnits: string): number {
  return Number(baseUnits) / 1_000_000;
}

export function buildPaymentRequirement(
  service: ServiceConfig,
  resourcePath: string
): X402PaymentRequirement {
  return {
    x402Version: 1,
    accepts: [
      {
        scheme: "exact",
        network: BASE_SEPOLIA_NETWORK,
        maxAmountRequired: usdToUsdcBaseUnits(service.priceUsd),
        resource: resourcePath,
        description: `${service.name} (PayProof verified — settled only on valid response)`,
        payTo: service.sellerAddress ?? "0x000000000000000000000000000000000000dEaD",
        asset: BASE_SEPOLIA_USDC,
        maxTimeoutSeconds: Math.ceil(service.timeoutMs / 1000) + 30,
      },
    ],
  };
}

export function encodeHeaderJson(obj: unknown): string {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}

export function decodeHeaderJson<T>(raw: string): T | null {
  try {
    const json = Buffer.from(raw, "base64").toString("utf8");
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

/**
 * Deterministic test-mode x402 facilitator (zero real money).
 * Validates x402 structure, amount, network, recipient, expiry, and anti-replay nonces,
 * and computes the 5% PayProof fee split upon settlement.
 * Swappable 1-to-1 with a live Coinbase x402 / Stripe MPP facilitator later.
 */
export class TestModeX402Facilitator implements PaymentFacilitator {
  private usedNonces = new Set<string>();
  public settledPayments: SettlePaymentResult[] = [];

  async verify(
    rawHeader: string,
    service: ServiceConfig
  ): Promise<VerifyPaymentResult> {
    const payload = decodeHeaderJson<X402PaymentPayload>(rawHeader);
    if (!payload) {
      return { valid: false, reason: "malformed_payment_header" };
    }
    if (payload.x402Version !== 1 || payload.scheme !== "exact") {
      return { valid: false, reason: "unsupported_x402_scheme" };
    }
    if (payload.network !== BASE_SEPOLIA_NETWORK) {
      return { valid: false, reason: "wrong_network" };
    }
    if (payload.asset.toLowerCase() !== BASE_SEPOLIA_USDC.toLowerCase()) {
      return { valid: false, reason: "wrong_asset" };
    }
    const expectedPayTo =
      service.sellerAddress ?? "0x000000000000000000000000000000000000dEaD";
    if (payload.payTo.toLowerCase() !== expectedPayTo.toLowerCase()) {
      return { valid: false, reason: "wrong_recipient" };
    }
    const requiredUnits = BigInt(usdToUsdcBaseUnits(service.priceUsd));
    let offeredUnits: bigint;
    try {
      offeredUnits = BigInt(payload.amount);
    } catch {
      return { valid: false, reason: "invalid_amount" };
    }
    if (offeredUnits < requiredUnits) {
      return { valid: false, reason: "insufficient_amount" };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.expiresAt || payload.expiresAt <= nowSec) {
      return { valid: false, reason: "payment_expired" };
    }
    if (!payload.signature || payload.signature.length < 16) {
      return { valid: false, reason: "missing_signature" };
    }
    if (!payload.nonce || this.usedNonces.has(payload.nonce)) {
      return { valid: false, reason: "replayed_or_missing_nonce" };
    }

    return { valid: true, reason: "ok", payload };
  }

  async settle(
    payload: X402PaymentPayload,
    _service: ServiceConfig
  ): Promise<SettlePaymentResult> {
    this.usedNonces.add(payload.nonce);
    const grossUsd = usdcBaseUnitsToUsd(payload.amount);
    const platformFeeUsd = Number(
      ((grossUsd * PAYPROOF_FEE_BPS) / 10_000).toFixed(6)
    );
    const sellerNetUsd = Number((grossUsd - platformFeeUsd).toFixed(6));
    const txHash =
      "0xtest_" +
      crypto
        .createHash("sha256")
        .update(`${payload.payer}:${payload.nonce}:${payload.amount}`)
        .digest("hex")
        .slice(0, 32);

    const result: SettlePaymentResult = {
      settled: true,
      txHash,
      grossUsd,
      platformFeeUsd,
      sellerNetUsd,
    };
    this.settledPayments.push(result);
    return result;
  }
}

export function createTestPaymentHeader(
  service: ServiceConfig,
  overrides: Partial<X402PaymentPayload> = {}
): string {
  const payload: X402PaymentPayload = {
    x402Version: 1,
    scheme: "exact",
    network: BASE_SEPOLIA_NETWORK,
    payer: "0x1111111111111111111111111111111111111111",
    payTo:
      service.sellerAddress ?? "0x000000000000000000000000000000000000dEaD",
    amount: usdToUsdcBaseUnits(service.priceUsd),
    asset: BASE_SEPOLIA_USDC,
    nonce: crypto.randomUUID(),
    expiresAt: Math.floor(Date.now() / 1000) + 120,
    signature: "0xsig_test_" + crypto.randomBytes(16).toString("hex"),
    ...overrides,
  };
  return encodeHeaderJson(payload);
}

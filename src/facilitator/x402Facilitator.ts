/**
 * PayProof Real x402 Facilitator Adapter — Base Sepolia & Base Mainnet USDC (Step 66)
 *
 * Implements a strict 2-phase verified payment settlement flow:
 *   Phase 1: facilitator.verify() BEFORE calling the seller's upstream API.
 *   Phase 2: callUpstream() -> verifyResponse() -> facilitator.settle() ONLY on RELEASE.
 *
 * Zero external runtime dependencies. All money math uses integer micro-USD (1 USD = 1_000_000).
 */

import crypto from "node:crypto";

export type SupportedNetworkId = "base-sepolia" | "base-mainnet";

export interface NetworkPreset {
  id: SupportedNetworkId;
  chainId: number;
  caip2: string;
  usdcAddress: string;
  decimals: 6;
  isTestnet: boolean;
}

export const NETWORK_PRESETS: Readonly<Record<SupportedNetworkId, NetworkPreset>> = Object.freeze({
  "base-sepolia": Object.freeze({
    id: "base-sepolia",
    chainId: 84532,
    caip2: "eip155:84532",
    usdcAddress: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    decimals: 6,
    isTestnet: true,
  }),
  "base-mainnet": Object.freeze({
    id: "base-mainnet",
    chainId: 8453,
    caip2: "eip155:8453",
    usdcAddress: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6,
    isTestnet: false,
  }),
});

export const DEFAULT_FEE_RATE_BPS = 500; // 5.00%
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

export interface FacilitatorPaymentRequirements {
  scheme: "exact";
  /** CAIP-2 network identifier ("eip155:84532" or "eip155:8453") */
  network: string;
  /** USDC contract address for the selected network */
  asset: string;
  /** Required payment in 6-decimal USDC base units (= integer micro-USD) */
  maxAmountRequired: string;
  /** Seller payout EVM address */
  payTo: string;
  /** Protected resource path or URL */
  resource: string;
  description?: string;
  maxTimeoutSeconds?: number;
}

export interface FacilitatorVerifyResponse {
  isValid: boolean;
  invalidReason?: string;
  payer?: string;
  network?: string;
  amountMicroUsd?: number;
}

export interface FacilitatorSettleResponse {
  success: boolean;
  txHash: string | null;
  network?: string;
  errorReason?: string;
}

export interface X402Facilitator {
  verify(
    paymentHeader: string,
    requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorVerifyResponse>;
  settle(
    paymentHeader: string,
    requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorSettleResponse>;
}

export interface X402FacilitatorClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
}

export function getNetworkPreset(networkId: SupportedNetworkId): NetworkPreset {
  const preset = NETWORK_PRESETS[networkId];
  if (!preset) {
    throw new Error(`Unsupported network preset: ${String(networkId)}`);
  }
  return preset;
}

export function resolveNetworkByCaip2(caip2: string): NetworkPreset | null {
  for (const preset of Object.values(NETWORK_PRESETS)) {
    if (preset.caip2 === caip2) {
      return preset;
    }
  }
  return null;
}

export function buildNetworkRequirements(input: {
  networkId: SupportedNetworkId;
  maxAmountMicroUsd: number;
  payTo: string;
  resource: string;
  description?: string;
  maxTimeoutSeconds?: number;
}): FacilitatorPaymentRequirements {
  const preset = getNetworkPreset(input.networkId);
  if (!Number.isSafeInteger(input.maxAmountMicroUsd) || input.maxAmountMicroUsd <= 0) {
    throw new Error("maxAmountMicroUsd must be a positive safe integer");
  }
  const req: FacilitatorPaymentRequirements = {
    scheme: "exact",
    network: preset.caip2,
    asset: preset.usdcAddress,
    maxAmountRequired: String(input.maxAmountMicroUsd),
    payTo: input.payTo,
    resource: input.resource,
    description: input.description,
    maxTimeoutSeconds: input.maxTimeoutSeconds ?? 60,
  };
  const validation = validatePaymentRequirements(req);
  if (!validation.valid) {
    throw new Error(`Invalid payment requirements: ${validation.reason}`);
  }
  return req;
}

export function validatePaymentRequirements(
  requirements: FacilitatorPaymentRequirements
): { valid: true; preset: NetworkPreset; grossMicroUsd: number } | { valid: false; reason: string } {
  if (!requirements || typeof requirements !== "object") {
    return { valid: false, reason: "missing_requirements" };
  }
  if (requirements.scheme !== "exact") {
    return { valid: false, reason: "unsupported_scheme" };
  }
  const preset = resolveNetworkByCaip2(requirements.network);
  if (!preset) {
    return { valid: false, reason: `unsupported_network:${requirements.network}` };
  }
  if (requirements.asset.toLowerCase() !== preset.usdcAddress.toLowerCase()) {
    return {
      valid: false,
      reason: `usdc_asset_mismatch_for_${preset.id}`,
    };
  }
  if (!POSITIVE_INT_RE.test(requirements.maxAmountRequired)) {
    return { valid: false, reason: "invalid_max_amount_required" };
  }
  const grossMicroUsd = Number(requirements.maxAmountRequired);
  if (!Number.isSafeInteger(grossMicroUsd) || grossMicroUsd <= 0) {
    return { valid: false, reason: "amount_out_of_safe_integer_range" };
  }
  if (!EVM_ADDRESS_RE.test(requirements.payTo)) {
    return { valid: false, reason: "invalid_pay_to_address" };
  }
  if (!requirements.resource || typeof requirements.resource !== "string") {
    return { valid: false, reason: "missing_resource" };
  }
  return { valid: true, preset, grossMicroUsd };
}

export function splitMicroUsdFee(
  grossMicroUsd: number,
  feeRateBps: number = DEFAULT_FEE_RATE_BPS
): { grossMicroUsd: number; feeMicroUsd: number; netSellerMicroUsd: number } {
  if (!Number.isSafeInteger(grossMicroUsd) || grossMicroUsd < 0) {
    throw new Error("grossMicroUsd must be a non-negative safe integer");
  }
  if (!Number.isSafeInteger(feeRateBps) || feeRateBps < 0 || feeRateBps > 10_000) {
    throw new Error("feeRateBps must be an integer between 0 and 10000");
  }
  const feeMicroUsd = Math.round((grossMicroUsd * feeRateBps) / 10_000);
  const netSellerMicroUsd = grossMicroUsd - feeMicroUsd;
  return { grossMicroUsd, feeMicroUsd, netSellerMicroUsd };
}

interface ParsedDryRunHeader {
  network?: string;
  asset?: string;
  payTo?: string;
  payer?: string;
  amount?: string;
  signature?: string;
  expiresAt?: number;
}

function parseDryRunHeader(paymentHeader: string): ParsedDryRunHeader | null {
  const trimmed = paymentHeader.trim();
  if (!trimmed) return null;

  const candidates: string[] = [trimmed];
  try {
    candidates.push(Buffer.from(trimmed, "base64").toString("utf8"));
  } catch {
    // ignore
  }
  try {
    candidates.push(Buffer.from(trimmed, "base64url").toString("utf8"));
  } catch {
    // ignore
  }

  for (const raw of candidates) {
    if (!raw.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as ParsedDryRunHeader;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export class X402FacilitatorClient implements X402Facilitator {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly dryRun: boolean;
  private readonly fetchImpl: typeof fetch;

  constructor(options: X402FacilitatorClientOptions) {
    if (!options.dryRun && (!options.baseUrl || !options.baseUrl.trim())) {
      throw new Error("baseUrl is required when dryRun is false");
    }
    this.baseUrl = (options.baseUrl || "https://dryrun.facilitator.local").replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 8_000;
    this.dryRun = Boolean(options.dryRun);
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async verify(
    paymentHeader: string,
    requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorVerifyResponse> {
    if (!paymentHeader || typeof paymentHeader !== "string" || !paymentHeader.trim()) {
      return { isValid: false, invalidReason: "missing_payment_header" };
    }
    const reqCheck = validatePaymentRequirements(requirements);
    if (!reqCheck.valid) {
      return { isValid: false, invalidReason: reqCheck.reason };
    }

    if (this.dryRun) {
      return this.verifyDryRun(paymentHeader, requirements, reqCheck.grossMicroUsd);
    }

    const res = await this.postJson("/verify", {
      paymentHeader,
      paymentRequirements: requirements,
    });

    if (!res.ok) {
      return { isValid: false, invalidReason: res.errorReason };
    }

    const data = res.data;
    const isValid = Boolean(data.isValid);
    return {
      isValid,
      invalidReason: isValid
        ? undefined
        : typeof data.invalidReason === "string" && data.invalidReason
          ? data.invalidReason
          : "facilitator_rejected_payment",
      payer: typeof data.payer === "string" ? data.payer : undefined,
      network: typeof data.network === "string" ? data.network : requirements.network,
      amountMicroUsd: reqCheck.grossMicroUsd,
    };
  }

  async settle(
    paymentHeader: string,
    requirements: FacilitatorPaymentRequirements
  ): Promise<FacilitatorSettleResponse> {
    if (!paymentHeader || typeof paymentHeader !== "string" || !paymentHeader.trim()) {
      return { success: false, txHash: null, errorReason: "missing_payment_header" };
    }
    const reqCheck = validatePaymentRequirements(requirements);
    if (!reqCheck.valid) {
      return { success: false, txHash: null, errorReason: reqCheck.reason };
    }

    if (this.dryRun) {
      const check = this.verifyDryRun(paymentHeader, requirements, reqCheck.grossMicroUsd);
      if (!check.isValid) {
        return { success: false, txHash: null, errorReason: check.invalidReason };
      }
      const txHash =
        "0x" +
        crypto
          .createHash("sha256")
          .update(`dryrun:${requirements.network}:${paymentHeader}`)
          .digest("hex");
      return {
        success: true,
        txHash,
        network: requirements.network,
      };
    }

    const res = await this.postJson("/settle", {
      paymentHeader,
      paymentRequirements: requirements,
    });

    if (!res.ok) {
      return { success: false, txHash: null, errorReason: res.errorReason };
    }

    const data = res.data;
    const txHash =
      typeof data.txHash === "string" && data.txHash.trim().length > 0
        ? data.txHash.trim()
        : typeof data.transaction === "string" && data.transaction.trim().length > 0
          ? data.transaction.trim()
          : null;

    const success = Boolean(data.success) && txHash !== null;
    return {
      success,
      txHash: success ? txHash : null,
      network: typeof data.network === "string" ? data.network : requirements.network,
      errorReason: success
        ? undefined
        : typeof data.errorReason === "string" && data.errorReason
          ? data.errorReason
          : "facilitator_settle_failed",
    };
  }

  private verifyDryRun(
    paymentHeader: string,
    requirements: FacilitatorPaymentRequirements,
    requiredMicroUsd: number
  ): FacilitatorVerifyResponse {
    const parsed = parseDryRunHeader(paymentHeader);
    if (!parsed) {
      return { isValid: false, invalidReason: "malformed_payment_header" };
    }
    if (!parsed.signature || typeof parsed.signature !== "string" || parsed.signature.length < 16) {
      return { isValid: false, invalidReason: "missing_or_invalid_signature" };
    }
    if (parsed.network !== requirements.network) {
      return { isValid: false, invalidReason: "network_mismatch" };
    }
    if (!parsed.asset || parsed.asset.toLowerCase() !== requirements.asset.toLowerCase()) {
      return { isValid: false, invalidReason: "asset_mismatch" };
    }
    if (!parsed.payTo || parsed.payTo.toLowerCase() !== requirements.payTo.toLowerCase()) {
      return { isValid: false, invalidReason: "pay_to_mismatch" };
    }
    if (!parsed.amount || !POSITIVE_INT_RE.test(parsed.amount)) {
      return { isValid: false, invalidReason: "invalid_payment_amount" };
    }
    const offered = Number(parsed.amount);
    if (!Number.isSafeInteger(offered) || offered < requiredMicroUsd) {
      return { isValid: false, invalidReason: "insufficient_payment_amount" };
    }
    if (
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt < Math.floor(Date.now() / 1000)
    ) {
      return { isValid: false, invalidReason: "payment_authorization_expired" };
    }
    return {
      isValid: true,
      payer: parsed.payer,
      network: parsed.network,
      amountMicroUsd: offered,
    };
  }

  private async postJson(
    path: "/verify" | "/settle",
    body: Record<string, unknown>
  ): Promise<
    | { ok: true; data: Record<string, unknown> }
    | { ok: false; errorReason: string }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (this.apiKey) {
        headers.Authorization = `Bearer ${this.apiKey}`;
      }

      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await response.text();
      if (!response.ok) {
        const bucket = response.status >= 500 ? "5xx" : String(response.status);
        return {
          ok: false,
          errorReason: `facilitator_http_${bucket}:${response.status}`,
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return { ok: false, errorReason: "facilitator_invalid_json" };
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { ok: false, errorReason: "facilitator_invalid_response_shape" };
      }

      return { ok: true, data: parsed as Record<string, unknown> };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        return { ok: false, errorReason: "facilitator_timeout" };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, errorReason: `facilitator_network_error:${message}` };
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface UpstreamVerificationDecision {
  decision: "RELEASE" | "HOLD_REFUND";
  reason: string;
}

export interface ExecuteVerifiedPaymentInput<TUpstream> {
  paymentHeader: string;
  requirements: FacilitatorPaymentRequirements;
  callUpstream: (signal: AbortSignal) => Promise<TUpstream>;
  verifyResponse: (
    upstreamResult: TUpstream
  ) => UpstreamVerificationDecision | Promise<UpstreamVerificationDecision>;
  facilitator: X402Facilitator;
  upstreamTimeoutMs?: number;
  feeRateBps?: number;
}

export interface ExecuteVerifiedPaymentRelease<TUpstream> {
  decision: "RELEASE";
  settled: true;
  txHash: string;
  reason: string;
  phase: "settled";
  payer?: string;
  network: string;
  grossMicroUsd: number;
  feeMicroUsd: number;
  netSellerMicroUsd: number;
  savedBuyerMicroUsd: 0;
  upstreamResult: TUpstream;
}

export interface ExecuteVerifiedPaymentHold<TUpstream> {
  decision: "HOLD_REFUND";
  settled: false;
  txHash: null;
  reason: string;
  phase: "verify" | "upstream" | "verify_response" | "settle";
  payer?: string;
  network: string;
  grossMicroUsd: number;
  feeMicroUsd: 0;
  netSellerMicroUsd: 0;
  savedBuyerMicroUsd: number;
  upstreamResult?: TUpstream;
}

export type ExecuteVerifiedPaymentResult<TUpstream> =
  | ExecuteVerifiedPaymentRelease<TUpstream>
  | ExecuteVerifiedPaymentHold<TUpstream>;

async function runWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; errorMessage: string }> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new Error("upstream_timeout"));
    }, timeoutMs);
  });

  try {
    const value = await Promise.race([fn(controller.signal), timeoutPromise]);
    return { ok: true, value };
  } catch (err) {
    if (timedOut || (err instanceof Error && err.name === "AbortError")) {
      return { ok: false, timedOut: true, errorMessage: "upstream_timeout" };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, timedOut: false, errorMessage: msg };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Strict 2-phase verified payment orchestrator:
 * 1. Verifies payment authorization BEFORE touching the seller's upstream API.
 * 2. Calls upstream with a hard timeout.
 * 3. Runs PayProof response verification.
 * 4. Calls facilitator.settle() ONLY if decision === "RELEASE".
 *    On HOLD_REFUND, upstream error, or timeout, settle() is NEVER invoked.
 */
export async function executeVerifiedPayment<TUpstream>(
  input: ExecuteVerifiedPaymentInput<TUpstream>
): Promise<ExecuteVerifiedPaymentResult<TUpstream>> {
  const {
    paymentHeader,
    requirements,
    callUpstream,
    verifyResponse,
    facilitator,
    upstreamTimeoutMs = 15_000,
    feeRateBps = DEFAULT_FEE_RATE_BPS,
  } = input;

  const reqCheck = validatePaymentRequirements(requirements);
  if (!reqCheck.valid) {
    return {
      decision: "HOLD_REFUND",
      settled: false,
      txHash: null,
      reason: reqCheck.reason,
      phase: "verify",
      network: requirements?.network ?? "unknown",
      grossMicroUsd: 0,
      feeMicroUsd: 0,
      netSellerMicroUsd: 0,
      savedBuyerMicroUsd: 0,
    };
  }

  const grossMicroUsd = reqCheck.grossMicroUsd;

  // Phase 1: Verify payment BEFORE invoking upstream
  const verifyResult = await facilitator.verify(paymentHeader, requirements);
  if (!verifyResult.isValid) {
    return {
      decision: "HOLD_REFUND",
      settled: false,
      txHash: null,
      reason: verifyResult.invalidReason ?? "payment_verification_failed",
      phase: "verify",
      payer: verifyResult.payer,
      network: requirements.network,
      grossMicroUsd,
      feeMicroUsd: 0,
      netSellerMicroUsd: 0,
      savedBuyerMicroUsd: 0,
    };
  }

  // Phase 2a: Invoke upstream with configurable timeout
  const upstreamOutcome = await runWithTimeout(callUpstream, upstreamTimeoutMs);
  if (!upstreamOutcome.ok) {
    return {
      decision: "HOLD_REFUND",
      settled: false,
      txHash: null,
      reason: upstreamOutcome.timedOut
        ? "upstream_timeout"
        : `upstream_error:${upstreamOutcome.errorMessage}`,
      phase: "upstream",
      payer: verifyResult.payer,
      network: requirements.network,
      grossMicroUsd,
      feeMicroUsd: 0,
      netSellerMicroUsd: 0,
      savedBuyerMicroUsd: grossMicroUsd,
    };
  }

  const upstreamResult = upstreamOutcome.value;

  // Phase 2b: Verify upstream response quality
  let verification: UpstreamVerificationDecision;
  try {
    verification = await verifyResponse(upstreamResult);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      decision: "HOLD_REFUND",
      settled: false,
      txHash: null,
      reason: `verifier_error:${msg}`,
      phase: "verify_response",
      payer: verifyResult.payer,
      network: requirements.network,
      grossMicroUsd,
      feeMicroUsd: 0,
      netSellerMicroUsd: 0,
      savedBuyerMicroUsd: grossMicroUsd,
      upstreamResult,
    };
  }

  if (verification.decision !== "RELEASE") {
    return {
      decision: "HOLD_REFUND",
      settled: false,
      txHash: null,
      reason: verification.reason,
      phase: "verify_response",
      payer: verifyResult.payer,
      network: requirements.network,
      grossMicroUsd,
      feeMicroUsd: 0,
      netSellerMicroUsd: 0,
      savedBuyerMicroUsd: grossMicroUsd,
      upstreamResult,
    };
  }

  // Phase 2c: Settle on-chain ONLY after RELEASE
  const settleResult = await facilitator.settle(paymentHeader, requirements);
  if (!settleResult.success || !settleResult.txHash) {
    return {
      decision: "HOLD_REFUND",
      settled: false,
      txHash: null,
      reason: settleResult.errorReason ?? "facilitator_settle_failed",
      phase: "settle",
      payer: verifyResult.payer,
      network: requirements.network,
      grossMicroUsd,
      feeMicroUsd: 0,
      netSellerMicroUsd: 0,
      savedBuyerMicroUsd: grossMicroUsd,
      upstreamResult,
    };
  }

  const { feeMicroUsd, netSellerMicroUsd } = splitMicroUsdFee(grossMicroUsd, feeRateBps);

  return {
    decision: "RELEASE",
    settled: true,
    txHash: settleResult.txHash,
    reason: verification.reason,
    phase: "settled",
    payer: verifyResult.payer,
    network: requirements.network,
    grossMicroUsd,
    feeMicroUsd,
    netSellerMicroUsd,
    savedBuyerMicroUsd: 0,
    upstreamResult,
  };
}

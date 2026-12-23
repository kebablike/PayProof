import crypto from "node:crypto";
import {
  decodeHeaderJson,
  encodeHeaderJson,
  usdcBaseUnitsToUsd,
  type SettlePaymentResult,
  type X402PaymentPayload,
  type X402PaymentRequirement,
} from "../payments/x402.js";

export interface AgentClientOptions {
  gatewayUrl: string;
  payerAddress: string;
  budgetUsd: number;
  maxPerCallUsd?: number;
}

export interface DiscoveredService {
  id: string;
  name: string;
  callPath: string;
  priceUsd: number;
  currency: string;
  paymentProtocol: string;
  timeoutMs: number;
  requiredFields: string[];
}

export interface AgentCallResult {
  ok: boolean;
  status: number;
  settled: boolean;
  decision: string;
  reason: string;
  spentUsd: number;
  remainingBudgetUsd: number;
  data?: unknown;
  receipt?: SettlePaymentResult;
}

function roundUsd(n: number): number {
  return Number(n.toFixed(6));
}

export class PayProofAgentClient {
  private gatewayUrl: string;
  private payerAddress: string;
  private budgetUsd: number;
  private maxPerCallUsd: number;
  private spentUsd = 0;

  constructor(options: AgentClientOptions) {
    this.gatewayUrl = options.gatewayUrl.replace(/\/$/, "");
    this.payerAddress = options.payerAddress;
    this.budgetUsd = options.budgetUsd;
    this.maxPerCallUsd = options.maxPerCallUsd ?? options.budgetUsd;
  }

  getRemainingBudgetUsd(): number {
    return roundUsd(this.budgetUsd - this.spentUsd);
  }

  getTotalSpentUsd(): number {
    return roundUsd(this.spentUsd);
  }

  async discoverServices(): Promise<DiscoveredService[]> {
    const res = await fetch(`${this.gatewayUrl}/v1/services`);
    if (!res.ok) {
      throw new Error(`Failed to discover services: HTTP ${res.status}`);
    }
    const json = (await res.json()) as { services: DiscoveredService[] };
    return json.services;
  }

  async callService(
    serviceId: string,
    queryParams: Record<string, string> = {}
  ): Promise<AgentCallResult> {
    const url = new URL(`${this.gatewayUrl}/v1/call/${serviceId}`);
    for (const [k, v] of Object.entries(queryParams)) {
      url.searchParams.set(k, v);
    }

    // 1. Initial call (expecting HTTP 402 Payment Required)
    const firstRes = await fetch(url);
    if (firstRes.status !== 402) {
      const text = await firstRes.text();
      return {
        ok: firstRes.ok,
        status: firstRes.status,
        settled: false,
        decision: firstRes.headers.get("x-payproof-decision") ?? "NONE",
        reason: firstRes.headers.get("x-payproof-reason") ?? "no_payment_required",
        spentUsd: 0,
        remainingBudgetUsd: this.getRemainingBudgetUsd(),
        data: safeJsonParse(text),
      };
    }

    // 2. Parse x402 payment requirement
    const reqHeader = firstRes.headers.get("payment-required");
    const requirement = reqHeader
      ? decodeHeaderJson<X402PaymentRequirement>(reqHeader)
      : ((await firstRes.json()) as X402PaymentRequirement);

    const accept = requirement?.accepts?.[0];
    if (!accept) {
      return {
        ok: false,
        status: 402,
        settled: false,
        decision: "ABORTED",
        reason: "invalid_402_requirement",
        spentUsd: 0,
        remainingBudgetUsd: this.getRemainingBudgetUsd(),
      };
    }

    const requiredUsd = usdcBaseUnitsToUsd(accept.maxAmountRequired);

    // 3. Enforce per-call limit & remaining budget BEFORE signing anything
    if (requiredUsd > this.maxPerCallUsd) {
      return {
        ok: false,
        status: 402,
        settled: false,
        decision: "ABORTED",
        reason: "MAX_PER_CALL_EXCEEDED",
        spentUsd: 0,
        remainingBudgetUsd: this.getRemainingBudgetUsd(),
      };
    }

    if (requiredUsd > this.getRemainingBudgetUsd() + 1e-9) {
      return {
        ok: false,
        status: 402,
        settled: false,
        decision: "ABORTED",
        reason: "BUDGET_EXCEEDED",
        spentUsd: 0,
        remainingBudgetUsd: this.getRemainingBudgetUsd(),
      };
    }

    // 4. Sign x402 authorization (test-mode signature) and retry
    const payload: X402PaymentPayload = {
      x402Version: 1,
      scheme: "exact",
      network: accept.network,
      payer: this.payerAddress,
      payTo: accept.payTo,
      amount: accept.maxAmountRequired,
      asset: accept.asset,
      nonce: crypto.randomUUID(),
      expiresAt: Math.floor(Date.now() / 1000) + accept.maxTimeoutSeconds,
      signature: "0xagent_sig_" + crypto.randomBytes(16).toString("hex"),
    };

    const paidRes = await fetch(url, {
      headers: {
        "payment-signature": encodeHeaderJson(payload),
      },
    });

    const bodyText = await paidRes.text();
    const settlement = paidRes.headers.get("x-payproof-settlement") ?? "NONE";
    const decision = paidRes.headers.get("x-payproof-decision") ?? "UNKNOWN";
    const reason = paidRes.headers.get("x-payproof-reason") ?? "unknown";
    const settled = settlement === "SETTLED";

    let receipt: SettlePaymentResult | undefined;
    let callSpent = 0;

    if (settled) {
      const respHeader = paidRes.headers.get("payment-response");
      receipt = respHeader
        ? (decodeHeaderJson<SettlePaymentResult>(respHeader) ?? undefined)
        : undefined;
      callSpent = receipt ? receipt.grossUsd : requiredUsd;
      this.spentUsd = roundUsd(this.spentUsd + callSpent);
    }

    return {
      ok: paidRes.ok && settled,
      status: paidRes.status,
      settled,
      decision,
      reason,
      spentUsd: callSpent,
      remainingBudgetUsd: this.getRemainingBudgetUsd(),
      data: safeJsonParse(bodyText),
      receipt,
    };
  }
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

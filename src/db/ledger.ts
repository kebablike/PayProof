import fs from "node:fs";
import path from "node:path";
import type { PaymentDecision } from "../verifier/verify.js";

export type SettlementState =
  | "SETTLED"
  | "NOT_SETTLED"
  | "PAYMENT_REQUIRED"
  | "PAYMENT_REJECTED"
  | "NONE";

export interface CallEvent {
  id: string;
  timestamp: string;
  serviceId: string;
  upstreamStatus: number;
  latencyMs: number;
  decision: PaymentDecision | "UNPAID";
  reason: string;
  settlement: SettlementState;
  priceUsd: number;
  grossUsd: number;
  sellerNetUsd: number;
  platformFeeUsd: number;
  savedForAgentUsd: number;
  txHash?: string;
}

export interface ServiceMetrics {
  serviceId: string;
  totalCalls: number;
  paidAttempts: number;
  settledCount: number;
  blockedCount: number;
  reliabilityPct: number;
  avgLatencyMs: number;
  grossSettledUsd: number;
  sellerNetUsd: number;
  platformFeeUsd: number;
  savedForAgentsUsd: number;
}

export interface DashboardSummary {
  totalCalls: number;
  unpaidChallenges: number;
  settledCount: number;
  blockedCount: number;
  grossSettledUsd: number;
  sellerNetUsd: number;
  platformFeeUsd: number;
  savedForAgentsUsd: number;
  byService: ServiceMetrics[];
  recentEvents: CallEvent[];
}

function roundUsd(n: number): number {
  return Number(n.toFixed(6));
}

export class CallLedger {
  private events: CallEvent[] = [];
  private filePath?: string;

  constructor(filePath?: string) {
    this.filePath = filePath;
    if (filePath && fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (raw) {
        this.events = JSON.parse(raw) as CallEvent[];
      }
    }
  }

  record(event: CallEvent) {
    this.events.push(event);
    if (this.events.length > 5000) {
      this.events = this.events.slice(-5000);
    }
    this.persist();
  }

  getSummary(recentLimit = 50): DashboardSummary {
    let unpaidChallenges = 0;
    let settledCount = 0;
    let blockedCount = 0;
    let grossSettledUsd = 0;
    let sellerNetUsd = 0;
    let platformFeeUsd = 0;
    let savedForAgentsUsd = 0;

    const perService = new Map<
      string,
      {
        totalCalls: number;
        paidAttempts: number;
        settledCount: number;
        blockedCount: number;
        latencySum: number;
        latencyCount: number;
        grossSettledUsd: number;
        sellerNetUsd: number;
        platformFeeUsd: number;
        savedForAgentsUsd: number;
      }
    >();

    for (const ev of this.events) {
      let bucket = perService.get(ev.serviceId);
      if (!bucket) {
        bucket = {
          totalCalls: 0,
          paidAttempts: 0,
          settledCount: 0,
          blockedCount: 0,
          latencySum: 0,
          latencyCount: 0,
          grossSettledUsd: 0,
          sellerNetUsd: 0,
          platformFeeUsd: 0,
          savedForAgentsUsd: 0,
        };
        perService.set(ev.serviceId, bucket);
      }

      bucket.totalCalls += 1;
      if (ev.latencyMs > 0) {
        bucket.latencySum += ev.latencyMs;
        bucket.latencyCount += 1;
      }

      if (
        ev.settlement === "PAYMENT_REQUIRED" ||
        ev.settlement === "PAYMENT_REJECTED"
      ) {
        unpaidChallenges += 1;
      } else if (ev.settlement === "SETTLED") {
        settledCount += 1;
        bucket.paidAttempts += 1;
        bucket.settledCount += 1;
        grossSettledUsd += ev.grossUsd;
        sellerNetUsd += ev.sellerNetUsd;
        platformFeeUsd += ev.platformFeeUsd;
        bucket.grossSettledUsd += ev.grossUsd;
        bucket.sellerNetUsd += ev.sellerNetUsd;
        bucket.platformFeeUsd += ev.platformFeeUsd;
      } else if (ev.settlement === "NOT_SETTLED") {
        blockedCount += 1;
        bucket.paidAttempts += 1;
        bucket.blockedCount += 1;
        savedForAgentsUsd += ev.savedForAgentUsd;
        bucket.savedForAgentsUsd += ev.savedForAgentUsd;
      }
    }

    const byService: ServiceMetrics[] = Array.from(perService.entries()).map(
      ([serviceId, b]) => ({
        serviceId,
        totalCalls: b.totalCalls,
        paidAttempts: b.paidAttempts,
        settledCount: b.settledCount,
        blockedCount: b.blockedCount,
        reliabilityPct:
          b.paidAttempts > 0
            ? Number(((b.settledCount / b.paidAttempts) * 100).toFixed(1))
            : 100,
        avgLatencyMs:
          b.latencyCount > 0 ? Math.round(b.latencySum / b.latencyCount) : 0,
        grossSettledUsd: roundUsd(b.grossSettledUsd),
        sellerNetUsd: roundUsd(b.sellerNetUsd),
        platformFeeUsd: roundUsd(b.platformFeeUsd),
        savedForAgentsUsd: roundUsd(b.savedForAgentsUsd),
      })
    );

    return {
      totalCalls: this.events.length,
      unpaidChallenges,
      settledCount,
      blockedCount,
      grossSettledUsd: roundUsd(grossSettledUsd),
      sellerNetUsd: roundUsd(sellerNetUsd),
      platformFeeUsd: roundUsd(platformFeeUsd),
      savedForAgentsUsd: roundUsd(savedForAgentsUsd),
      byService,
      recentEvents: this.events.slice(-recentLimit).reverse(),
    };
  }

  private persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.events, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.filePath);
  }
}

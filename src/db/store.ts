import fs from "node:fs";
import path from "node:path";
import type { ServiceConfig } from "../gateway/types.js";

export class ServiceStore {
  private services = new Map<string, ServiceConfig>();
  private filePath?: string;

  constructor(initialServices: ServiceConfig[] = [], filePath?: string) {
    this.filePath = filePath;
    if (filePath && fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = JSON.parse(raw) as ServiceConfig[];
      for (const svc of parsed) {
        this.services.set(svc.id, svc);
      }
    }
    for (const svc of initialServices) {
      if (!this.services.has(svc.id)) {
        this.services.set(svc.id, svc);
      }
    }
  }

  get(id: string): ServiceConfig | undefined {
    return this.services.get(id);
  }

  list(): ServiceConfig[] {
    return Array.from(this.services.values());
  }

  add(svc: ServiceConfig): { ok: true; service: ServiceConfig } | { ok: false; error: string } {
    if (!/^[a-zA-Z0-9_-]{2,48}$/.test(svc.id)) {
      return {
        ok: false,
        error: "Service ID must be 2-48 chars (letters, numbers, _ or -)",
      };
    }
    if (this.services.has(svc.id)) {
      return { ok: false, error: `Service ID '${svc.id}' already exists` };
    }
    if (!svc.name || svc.name.trim().length < 2) {
      return { ok: false, error: "Service name is required" };
    }
    try {
      const parsed = new URL(svc.upstreamUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return { ok: false, error: "upstreamUrl must start with http:// or https://" };
      }
    } catch {
      return { ok: false, error: "Invalid upstreamUrl" };
    }
    if (typeof svc.priceUsd !== "number" || Number.isNaN(svc.priceUsd) || svc.priceUsd <= 0) {
      return { ok: false, error: "priceUsd must be a positive number" };
    }
    if (typeof svc.timeoutMs !== "number" || svc.timeoutMs < 100 || svc.timeoutMs > 60000) {
      return { ok: false, error: "timeoutMs must be between 100 and 60000" };
    }

    const clean: ServiceConfig = {
      id: svc.id.trim(),
      name: svc.name.trim(),
      upstreamUrl: svc.upstreamUrl.trim(),
      priceUsd: Number(svc.priceUsd.toFixed(6)),
      timeoutMs: Math.round(svc.timeoutMs),
      sellerAddress: svc.sellerAddress?.trim() || undefined,
      requiredFields: (svc.requiredFields ?? [])
        .map((f) => f.trim())
        .filter(Boolean),
    };

    this.services.set(clean.id, clean);
    this.persist();
    return { ok: true, service: clean };
  }

  private persist() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.list(), null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.filePath);
  }
}

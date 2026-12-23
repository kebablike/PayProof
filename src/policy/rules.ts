/**
 * PayProof Declarative Policy Engine & Seller Rule Presets (Step 68)
 *
 * Per-endpoint verification policies built on top of PayProof's adversarial
 * upstream verifier, adding strict JSON field type enforcement, latency SLAs,
 * blocked error fields, reusable seller presets, and route pattern matching.
 */

import { verifyUpstreamResponse, type PaymentDecision } from "../verifier/verify.js";

export type PolicyPresetName =
  | "json-non-empty"
  | "llm-completion"
  | "price-feed"
  | "search-results";

export type FieldType = "string" | "number" | "boolean" | "array" | "object";

export interface EndpointPolicy {
  name?: string;
  preset?: PolicyPresetName;
  requireKeys?: string[];
  fieldTypes?: Record<string, FieldType>;
  minBodyBytes?: number;
  maxLatencyMs?: number;
  rejectEmptyArrays?: boolean;
  blockedErrorFields?: string[];
}

export interface PolicyResponseInput {
  statusCode: number;
  contentType: string;
  bodyText: string;
  latencyMs?: number;
}

export interface PolicyEvaluationResult {
  decision: PaymentDecision;
  reason: string;
  matchedPolicy: string;
  violations: string[];
}

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const POLICY_PRESETS: Readonly<Record<PolicyPresetName, Readonly<EndpointPolicy>>> =
  Object.freeze({
    "json-non-empty": Object.freeze({
      name: "preset:json-non-empty",
      preset: "json-non-empty",
      requireKeys: [],
      fieldTypes: {},
      minBodyBytes: 2,
      rejectEmptyArrays: false,
      blockedErrorFields: ["error"],
    }),
    "llm-completion": Object.freeze({
      name: "preset:llm-completion",
      preset: "llm-completion",
      requireKeys: ["choices"],
      fieldTypes: { choices: "array" as const },
      minBodyBytes: 20,
      rejectEmptyArrays: true,
      blockedErrorFields: ["error"],
    }),
    "price-feed": Object.freeze({
      name: "preset:price-feed",
      preset: "price-feed",
      requireKeys: ["symbol", "price"],
      fieldTypes: { symbol: "string" as const, price: "number" as const },
      minBodyBytes: 15,
      rejectEmptyArrays: false,
      blockedErrorFields: ["error"],
    }),
    "search-results": Object.freeze({
      name: "preset:search-results",
      preset: "search-results",
      requireKeys: ["results"],
      fieldTypes: { results: "array" as const },
      minBodyBytes: 15,
      rejectEmptyArrays: true,
      blockedErrorFields: ["error"],
    }),
  });

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getDotPath(obj: unknown, pathExpr: string): { found: boolean; value: unknown } {
  let cur: unknown = obj;
  for (const part of pathExpr.split(".")) {
    if (PROTO_KEYS.has(part)) return { found: false, value: undefined };
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) {
      return { found: false, value: undefined };
    }
    const rec = cur as Record<string, unknown>;
    if (!hasOwn(rec, part)) return { found: false, value: undefined };
    cur = rec[part];
  }
  return { found: true, value: cur };
}

function matchesFieldType(value: unknown, expected: FieldType): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
  }
}

function describeRuntimeType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number" && !Number.isFinite(value)) return "non-finite-number";
  return typeof value;
}

function isNonEmptyErrorValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "boolean") return value === true;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as Record<string, unknown>).length > 0;
  return true;
}

export function resolveEffectivePolicy(policy: EndpointPolicy): Required<
  Pick<
    EndpointPolicy,
    "requireKeys" | "fieldTypes" | "minBodyBytes" | "rejectEmptyArrays" | "blockedErrorFields"
  >
> & { name: string; maxLatencyMs?: number; preset?: PolicyPresetName } {
  const base = policy.preset ? POLICY_PRESETS[policy.preset] : undefined;
  if (policy.preset && !base) {
    throw new Error(`Unknown policy preset: ${String(policy.preset)}`);
  }

  const requireKeys = Array.from(
    new Set([...(base?.requireKeys ?? []), ...(policy.requireKeys ?? [])])
  );
  const fieldTypes: Record<string, FieldType> = {
    ...(base?.fieldTypes ?? {}),
    ...(policy.fieldTypes ?? {}),
  };
  const blockedErrorFields = Array.from(
    new Set(
      policy.blockedErrorFields !== undefined
        ? policy.blockedErrorFields
        : (base?.blockedErrorFields ?? [])
    )
  );

  return {
    name: policy.name ?? base?.name ?? "custom",
    preset: policy.preset,
    requireKeys,
    fieldTypes,
    minBodyBytes: policy.minBodyBytes ?? base?.minBodyBytes ?? 2,
    maxLatencyMs: policy.maxLatencyMs ?? base?.maxLatencyMs,
    rejectEmptyArrays: policy.rejectEmptyArrays ?? base?.rejectEmptyArrays ?? false,
    blockedErrorFields,
  };
}

export function evaluatePolicy(
  policy: EndpointPolicy,
  response: PolicyResponseInput
): PolicyEvaluationResult {
  const effective = resolveEffectivePolicy(policy);
  const violations: string[] = [];

  // 1. Latency SLA check
  if (
    effective.maxLatencyMs !== undefined &&
    response.latencyMs !== undefined &&
    response.latencyMs > effective.maxLatencyMs
  ) {
    violations.push(
      `latency_exceeded:${response.latencyMs}ms>${effective.maxLatencyMs}ms`
    );
  }

  // 2. Base PayProof adversarial response verification
  const baseVerdict = verifyUpstreamResponse({
    statusCode: response.statusCode,
    contentType: response.contentType,
    bodyText: response.bodyText,
    requireKeys: effective.requireKeys,
    minBodyBytes: effective.minBodyBytes,
    rejectEmptyArrays: effective.rejectEmptyArrays,
  });

  if (baseVerdict.decision !== "RELEASE") {
    violations.push(`base_verifier:${baseVerdict.reason}`);
  }

  // 3. JSON-level policy checks (blockedErrorFields + strict fieldTypes)
  const needsJsonChecks =
    effective.blockedErrorFields.length > 0 ||
    Object.keys(effective.fieldTypes).length > 0;

  if (needsJsonChecks) {
    const cleanBody = response.bodyText.startsWith("\uFEFF")
      ? response.bodyText.slice(1)
      : response.bodyText;
    let parsed: unknown;
    let parsedOk = false;
    try {
      parsed = JSON.parse(cleanBody);
      parsedOk = true;
    } catch {
      if (baseVerdict.decision === "RELEASE") {
        violations.push("invalid_json_for_policy_checks");
      }
    }

    if (parsedOk && parsed !== null && typeof parsed === "object") {
      for (const errField of effective.blockedErrorFields) {
        const hit = getDotPath(parsed, errField);
        if (hit.found && isNonEmptyErrorValue(hit.value)) {
          violations.push(`blocked_error_field:${errField}`);
        }
      }

      for (const [fieldPath, expectedType] of Object.entries(effective.fieldTypes)) {
        const hit = getDotPath(parsed, fieldPath);
        if (!hit.found) {
          violations.push(`missing_typed_field:${fieldPath}`);
        } else if (!matchesFieldType(hit.value, expectedType)) {
          violations.push(
            `field_type_mismatch:${fieldPath}:expected_${expectedType}_got_${describeRuntimeType(hit.value)}`
          );
        }
      }
    } else if (parsedOk && Object.keys(effective.fieldTypes).length > 0) {
      violations.push("root_not_object_for_field_types");
    }
  }

  if (violations.length > 0) {
    return {
      decision: "HOLD_REFUND",
      reason: violations[0],
      matchedPolicy: effective.name,
      violations,
    };
  }

  return {
    decision: "RELEASE",
    reason: baseVerdict.reason,
    matchedPolicy: effective.name,
    violations: [],
  };
}

interface RegisteredRoute {
  pattern: string;
  kind: "exact" | "prefix";
  prefix: string;
  policy: EndpointPolicy;
}

export class PolicyRegistry {
  private readonly routes: RegisteredRoute[] = [];
  private defaultPolicy: EndpointPolicy | null;

  constructor(defaultPolicy: EndpointPolicy | null = { preset: "json-non-empty" }) {
    this.defaultPolicy = defaultPolicy;
  }

  register(pattern: string, policy: EndpointPolicy): void {
    const trimmed = pattern.trim();
    if (!trimmed) {
      throw new Error("Route pattern cannot be empty");
    }

    const isWildcard = trimmed.endsWith("/*");
    const isTrailingSlash = trimmed.length > 1 && trimmed.endsWith("/");
    const kind: "exact" | "prefix" = isWildcard || isTrailingSlash ? "prefix" : "exact";
    const prefix = isWildcard ? trimmed.slice(0, -1) : trimmed;

    const existingIdx = this.routes.findIndex((r) => r.pattern === trimmed);
    const entry: RegisteredRoute = {
      pattern: trimmed,
      kind,
      prefix,
      policy: {
        ...policy,
        name: policy.name ?? `route:${trimmed}`,
      },
    };
    if (existingIdx >= 0) {
      this.routes[existingIdx] = entry;
    } else {
      this.routes.push(entry);
    }
  }

  resolve(routePath: string): { pattern: string; policy: EndpointPolicy } | null {
    // 1. Exact match always wins
    for (const entry of this.routes) {
      if (entry.kind === "exact" && entry.pattern === routePath) {
        return { pattern: entry.pattern, policy: entry.policy };
      }
    }

    // 2. Longest prefix match
    let best: RegisteredRoute | null = null;
    for (const entry of this.routes) {
      if (entry.kind !== "prefix") continue;
      const baseWithoutSlash = entry.prefix.endsWith("/")
        ? entry.prefix.slice(0, -1)
        : entry.prefix;
      if (routePath.startsWith(entry.prefix) || routePath === baseWithoutSlash) {
        if (!best || entry.prefix.length > best.prefix.length) {
          best = entry;
        }
      }
    }

    if (best) {
      return { pattern: best.pattern, policy: best.policy };
    }

    if (this.defaultPolicy) {
      return { pattern: "*", policy: this.defaultPolicy };
    }

    return null;
  }

  evaluateRoute(routePath: string, response: PolicyResponseInput): PolicyEvaluationResult {
    const resolved = this.resolve(routePath);
    if (!resolved) {
      return {
        decision: "HOLD_REFUND",
        reason: `no_policy_registered:${routePath}`,
        matchedPolicy: "none",
        violations: [`no_policy_registered:${routePath}`],
      };
    }
    return evaluatePolicy(resolved.policy, response);
  }
}

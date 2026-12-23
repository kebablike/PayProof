export type PaymentDecision = "RELEASE" | "HOLD_REFUND";

export interface VerificationResult {
  decision: PaymentDecision;
  reason: string;
}

export interface VerifyInput {
  statusCode: number;
  contentType: string;
  bodyText: string;
  requiredFields?: string[];
  /** Alias for requiredFields (supports dot-notation like "data.price"). */
  requireKeys?: string[];
  /** Minimum non-whitespace UTF-8 body byte length required for RELEASE. */
  minBodyBytes?: number;
  /** When true, reject any JSON response containing an empty array anywhere in its tree. */
  rejectEmptyArrays?: boolean;
}

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const HTML_SIGNATURE_RE = /^s*(?:<!doctypes+html|<html|<head|<body|<title|<h1)/i;

const TEXT_ERROR_RE =
  /^s*(?:service unavailable|bad gateway|gateway time[- ]?out|internal server error|too many requests|rate limit(?:ed| exceeded)?|unauthorized|forbidden|not found|upstream (?:error|timeout)|error:)/i;

function stripUtf8Bom(text: string): string {
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

function hasBinaryGarbage(text: string): boolean {
  // NUL bytes or replacement characters from invalid binary decoding indicate non-text binary garbage
  if (text.includes("\u0000")) return true;
  let ctrlCount = 0;
  const sampleLen = Math.min(text.length, 512);
  for (let i = 0; i < sampleLen; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      ctrlCount += 1;
    }
  }
  return ctrlCount >= 3 || (sampleLen > 0 && ctrlCount / sampleLen > 0.15);
}

function hasOwn(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function getDotKey(obj: unknown, keyPath: string): { found: boolean; value: unknown } {
  let cur: unknown = obj;
  for (const part of keyPath.split(".")) {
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

function isMaskedErrorObject(record: Record<string, unknown>): boolean {
  if (hasOwn(record, "error")) {
    const err = record.error;
    if (typeof err === "string" && err.trim().length > 0) return true;
    if (err === true) return true;
    if (err !== null && typeof err === "object") {
      if (Array.isArray(err) ? err.length > 0 : Object.keys(err).length > 0) return true;
    }
  }

  if (hasOwn(record, "ok") && record.ok === false) return true;
  if (hasOwn(record, "success") && record.success === false) return true;

  if (hasOwn(record, "status") && typeof record.status === "string") {
    const st = record.status.trim().toLowerCase();
    if (st === "error" || st === "fail" || st === "failed" || st === "failure") {
      return true;
    }
  }

  return false;
}

/**
 * Iterative (stack-safe for arbitrary nesting depth) inspection of parsed JSON:
 * - hasMeaningfulData: true if at least one non-null, non-empty-string primitive exists under safe keys
 * - hasEmptyArray: true if any array in the tree has length 0
 * - onlyProtoKeys: true if the root object contains only __proto__/constructor/prototype keys
 */
function inspectJsonTree(root: unknown): {
  hasMeaningfulData: boolean;
  hasEmptyArray: boolean;
  onlyProtoKeys: boolean;
} {
  let hasMeaningfulData = false;
  let hasEmptyArray = false;
  let onlyProtoKeys = false;

  if (root !== null && typeof root === "object" && !Array.isArray(root)) {
    const rootKeys = Object.keys(root as Record<string, unknown>);
    if (rootKeys.length > 0 && rootKeys.every((k) => PROTO_KEYS.has(k))) {
      onlyProtoKeys = true;
    }
  }

  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === null || cur === undefined) continue;

    if (Array.isArray(cur)) {
      if (cur.length === 0) {
        hasEmptyArray = true;
      } else {
        for (let i = 0; i < cur.length; i++) {
          stack.push(cur[i]);
        }
      }
      continue;
    }

    if (typeof cur === "object") {
      const rec = cur as Record<string, unknown>;
      for (const key of Object.keys(rec)) {
        if (PROTO_KEYS.has(key)) continue;
        stack.push(rec[key]);
      }
      continue;
    }

    if (typeof cur === "string") {
      if (cur.trim().length > 0) {
        hasMeaningfulData = true;
      }
    } else if (typeof cur === "number" || typeof cur === "boolean") {
      hasMeaningfulData = true;
    }
  }

  return { hasMeaningfulData, hasEmptyArray, onlyProtoKeys };
}

export function verifyUpstreamResponse(input: VerifyInput): VerificationResult {
  const {
    statusCode,
    contentType,
    bodyText,
    requiredFields = [],
    requireKeys = [],
    minBodyBytes,
    rejectEmptyArrays = false,
  } = input;

  if (statusCode < 200 || statusCode >= 300) {
    return {
      decision: "HOLD_REFUND",
      reason: `upstream_http_${statusCode}`,
    };
  }

  const stripped = stripUtf8Bom(bodyText);
  const trimmed = stripped.trim();
  if (!trimmed) {
    return {
      decision: "HOLD_REFUND",
      reason: "empty_body",
    };
  }

  if (hasBinaryGarbage(stripped)) {
    return {
      decision: "HOLD_REFUND",
      reason: "binary_or_corrupt_body",
    };
  }

  if (minBodyBytes !== undefined && Buffer.byteLength(trimmed, "utf8") < minBodyBytes) {
    return {
      decision: "HOLD_REFUND",
      reason: `body_too_small:${Buffer.byteLength(trimmed, "utf8")}<${minBodyBytes}`,
    };
  }

  const allRequired = [...requiredFields, ...requireKeys];
  const lowerCt = (contentType || "").toLowerCase();
  const expectsJson =
    lowerCt.includes("application/json") ||
    lowerCt.includes("+json") ||
    lowerCt.trim() === "" ||
    allRequired.length > 0 ||
    rejectEmptyArrays;

  if (expectsJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {
        decision: "HOLD_REFUND",
        reason: "invalid_json",
      };
    }

    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        decision: "HOLD_REFUND",
        reason: "non_object_json",
      };
    }

    const record = parsed as Record<string, unknown>;
    if (Object.keys(record).length === 0) {
      return {
        decision: "HOLD_REFUND",
        reason: "empty_json_object",
      };
    }

    const tree = inspectJsonTree(record);
    if (tree.onlyProtoKeys) {
      return {
        decision: "HOLD_REFUND",
        reason: "prototype_pollution_payload",
      };
    }

    if (isMaskedErrorObject(record)) {
      return {
        decision: "HOLD_REFUND",
        reason: "masked_error_in_200",
      };
    }

    for (const field of allRequired) {
      const { found, value } = getDotKey(record, field);
      if (!found || value === undefined || value === null || value === "") {
        return {
          decision: "HOLD_REFUND",
          reason: `missing_required_field:${field}`,
        };
      }
    }

    if (rejectEmptyArrays && tree.hasEmptyArray) {
      return {
        decision: "HOLD_REFUND",
        reason: "empty_array_rejected",
      };
    }

    if (!tree.hasMeaningfulData) {
      return {
        decision: "HOLD_REFUND",
        reason: "empty_nested_payload",
      };
    }

    return {
      decision: "RELEASE",
      reason: "ok",
    };
  }

  // Non-JSON content-type (e.g. text/html or text/plain returned with HTTP 200)
  if (lowerCt.includes("text/html") || HTML_SIGNATURE_RE.test(trimmed)) {
    return {
      decision: "HOLD_REFUND",
      reason: "html_response_in_200",
    };
  }

  if (TEXT_ERROR_RE.test(trimmed)) {
    return {
      decision: "HOLD_REFUND",
      reason: "masked_text_error_in_200",
    };
  }

  return {
    decision: "RELEASE",
    reason: "ok",
  };
}

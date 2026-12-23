"""PayProof minimal Python client SDK -- zero dependencies (Python 3.9+ stdlib only).

Mirrors the TypeScript SDK (`src/sdk/payproofFetch.ts`):

- unpaid call  -> HTTP 402, `payment-required` (base64 x402 requirement),
  `x-payproof-settlement: PAYMENT_REQUIRED`
- paid + valid -> HTTP 2xx, `x-payproof-decision: RELEASE`,
  `x-payproof-settlement: SETTLED`, `payment-response` (base64 receipt)
- paid + bad   -> `x-payproof-decision: HOLD_REFUND`,
  `x-payproof-settlement: NOT_SETTLED` (empty/garbage 200, 5xx, 504 timeout)

The public sandbox (https://payproof-sandbox.vercel.app) accepts the
test-mode header `X-Payment: test`.
"""

from __future__ import annotations

import base64
import json
import socket
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Union

__all__ = [
    "payproof_fetch",
    "probe_endpoint",
    "PayProofError",
    "PayProofResult",
    "PayProofReceipt",
    "ProbeResult",
]

__version__ = "0.1.0"

#: An opener is anything with `open(request, timeout=...)` (e.g. a
#: `urllib.request.OpenerDirector`), or a callable `(request, timeout) -> response`.
Opener = Any


@dataclass
class PayProofReceipt:
    """Settlement receipt decoded from the base64 `payment-response` header."""

    settled: bool
    tx_hash: Optional[str]
    charged_usd: float
    fee_usd: float
    seller_usd: float
    raw: Dict[str, Any] = field(default_factory=dict)


@dataclass
class PayProofResult:
    """Typed result of :func:`payproof_fetch`."""

    #: `True` only when the gateway returned RELEASE and a 2xx status.
    ok: bool
    status: int
    decision: str  # RELEASE | HOLD_REFUND | PAYMENT_REQUIRED | PAYMENT_REJECTED | UNKNOWN
    reason: str
    settlement: str  # SETTLED | NOT_SETTLED | PAYMENT_REQUIRED | PAYMENT_REJECTED | NONE | UNKNOWN
    #: `True` only when the payment was actually settled.
    settled: bool
    #: Amount charged in USD (`0` unless settled).
    charged_usd: float
    fee_usd: float
    seller_usd: float
    #: Parsed JSON body (raw text when not JSON, `None` when empty).
    data: Any
    receipt: Optional[PayProofReceipt]
    #: Parsed x402 requirement on HTTP 402, else `None`.
    payment_required: Optional[Dict[str, Any]]
    headers: Dict[str, str] = field(default_factory=dict)


@dataclass
class ProbeResult:
    """Typed result of :func:`probe_endpoint`."""

    ok: bool
    decision: str  # RELEASE | HOLD_REFUND
    reason: str
    #: HTTP status returned by the probed endpoint (`None` if unreachable).
    http_status: Optional[int]
    latency_ms: Optional[float]
    #: First part of the probed response body.
    body: str
    #: Probe settlement label: `SETTLE` or `HOLD_REFUND`.
    settlement: str
    charged_usd: float
    url: str = ""
    final_url: Optional[str] = None
    content_type: Optional[str] = None
    bytes: Optional[int] = None
    required_fields: List[str] = field(default_factory=list)


class PayProofError(Exception):
    """Typed error raised by the SDK (HOLD when `throw_on_hold`, timeouts, probe rejections)."""

    def __init__(
        self,
        message: str,
        *,
        code: str,
        decision: str = "UNKNOWN",
        reason: Optional[str] = None,
        status: int = 0,
        result: Optional[PayProofResult] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.decision = decision
        self.reason = reason if reason is not None else code
        self.status = status
        self.result = result


# --------------------------------------------------------------------------- helpers


def _decode_b64_json(raw: Optional[str]) -> Any:
    if not raw:
        return None
    try:
        b64 = raw.strip().replace("-", "+").replace("_", "/")
        b64 += "=" * (-len(b64) % 4)
        return json.loads(base64.b64decode(b64).decode("utf-8"))
    except Exception:
        return None


def _parse_body(text: str) -> Any:
    trimmed = text.strip()
    if not trimmed:
        return None
    try:
        return json.loads(trimmed)
    except ValueError:
        return text


def _is_record(v: Any) -> bool:
    return isinstance(v, dict)


def _as_requirement(v: Any) -> Optional[Dict[str, Any]]:
    if _is_record(v) and isinstance(v.get("accepts"), list):
        return v
    return None


def _num(v: Any, default: float = 0.0) -> float:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default


def _as_receipt(v: Any) -> Optional[PayProofReceipt]:
    if not _is_record(v) or not isinstance(v.get("grossUsd"), (int, float)):
        return None
    return PayProofReceipt(
        settled=bool(v.get("settled")),
        tx_hash=v.get("txHash") if isinstance(v.get("txHash"), str) else None,
        charged_usd=_num(v.get("grossUsd")),
        fee_usd=_num(v.get("platformFeeUsd")),
        seller_usd=_num(v.get("sellerNetUsd")),
        raw=dict(v),
    )


def _join_url(base: str, route: str) -> str:
    if route.lower().startswith(("http://", "https://")):
        return route
    return base.rstrip("/") + (route if route.startswith("/") else "/" + route)


class _Response:
    __slots__ = ("status", "headers", "text")

    def __init__(self, status: int, headers: Mapping[str, str], text: str) -> None:
        self.status = status
        self.headers = headers
        self.text = text


def _headers_dict(h: Any) -> Dict[str, str]:
    if h is None:
        return {}
    try:
        return {str(k).lower(): str(v) for k, v in h.items()}
    except AttributeError:
        return {}


def _is_timeout(err: BaseException) -> bool:
    if isinstance(err, (socket.timeout, TimeoutError)):
        return True
    reason = getattr(err, "reason", None)
    if isinstance(reason, (socket.timeout, TimeoutError)):
        return True
    return "timed out" in str(reason if reason is not None else err).lower()


def _request(
    url: str,
    *,
    method: str,
    headers: Dict[str, str],
    body: Optional[bytes],
    timeout_s: Optional[float],
    opener: Opener,
) -> _Response:
    req = urllib.request.Request(url, data=body, method=method.upper())
    for k, v in headers.items():
        req.add_header(k, v)
    timeout = timeout_s if timeout_s is not None and timeout_s > 0 else None
    try:
        if opener is None:
            resp_cm = urllib.request.urlopen(req, timeout=timeout)
        elif callable(getattr(opener, "open", None)):
            resp_cm = opener.open(req, timeout=timeout)
        elif callable(opener):
            resp_cm = opener(req, timeout)
        else:
            raise PayProofError("opener must be an OpenerDirector or a callable", code="invalid_request")
        try:
            status = getattr(resp_cm, "status", None)
            if status is None:
                status = resp_cm.getcode()
            hdrs = _headers_dict(resp_cm.headers)
            raw = resp_cm.read()
        finally:
            close = getattr(resp_cm, "close", None)
            if callable(close):
                close()
        text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw or "")
        return _Response(int(status), hdrs, text)
    except urllib.error.HTTPError as err:
        # 4xx/5xx are normal protocol responses for PayProof (402, 500, 504, ...).
        try:
            raw = err.read()
        except Exception:
            raw = b""
        finally:
            try:
                err.close()
            except Exception:
                pass
        text = raw.decode("utf-8", errors="replace") if isinstance(raw, bytes) else str(raw or "")
        return _Response(int(err.code), _headers_dict(err.headers), text)
    except PayProofError:
        raise
    except Exception as err:  # URLError, socket errors, ...
        if _is_timeout(err):
            raise PayProofError(
                f"PayProof request timed out after {timeout_s}s",
                code="client_timeout",
                reason="client_timeout",
            ) from err
        raise PayProofError(
            f"PayProof request failed: {err}", code="network_error", reason="network_error"
        ) from err


def _normalize_settlement(raw: Optional[str]) -> str:
    if raw in ("SETTLED", "NOT_SETTLED", "PAYMENT_REQUIRED", "PAYMENT_REJECTED", "NONE"):
        return raw  # type: ignore[return-value]
    return "UNKNOWN"


# --------------------------------------------------------------------------- API


def payproof_fetch(
    url: str,
    *,
    payment_header: Optional[str] = None,
    method: str = "GET",
    headers: Optional[Mapping[str, str]] = None,
    body: Any = None,
    timeout_s: float = 10.0,
    throw_on_hold: bool = False,
    opener: Opener = None,
    gateway_url: Optional[str] = None,
) -> PayProofResult:
    """Call a PayProof-protected endpoint and get a typed, verified result.

    >>> r = payproof_fetch("https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?symbol=BTC&mode=ok", payment_header="test")
    >>> print(r.ok, r.decision, r.reason, r.charged_usd)
    """
    if not isinstance(url, str) or url.strip() == "":
        raise PayProofError("payproof_fetch: url is required", code="invalid_request")
    target = _join_url(gateway_url, url) if gateway_url else url
    hdrs: Dict[str, str] = {str(k): str(v) for k, v in (headers or {}).items()}
    if payment_header is not None:
        hdrs["X-Payment"] = payment_header

    data: Optional[bytes] = None
    if body is not None:
        if isinstance(body, bytes):
            data = body
        elif isinstance(body, str):
            data = body.encode("utf-8")
        else:
            data = json.dumps(body).encode("utf-8")
            if not any(k.lower() == "content-type" for k in hdrs):
                hdrs["Content-Type"] = "application/json"

    resp = _request(target, method=method, headers=hdrs, body=data, timeout_s=timeout_s, opener=opener)

    h = resp.headers
    settlement_header = _normalize_settlement(h.get("x-payproof-settlement"))
    raw_decision = h.get("x-payproof-decision")
    decision_header = raw_decision if raw_decision in ("RELEASE", "HOLD_REFUND") else None
    parsed = _parse_body(resp.text)

    payment_required: Optional[Dict[str, Any]] = None
    settlement = settlement_header
    if resp.status == 402:
        payment_required = _as_requirement(_decode_b64_json(h.get("payment-required"))) or _as_requirement(parsed)
        rejected = settlement_header == "PAYMENT_REJECTED"
        decision = "PAYMENT_REJECTED" if rejected else "PAYMENT_REQUIRED"
        settlement = decision
        reason = h.get("x-payproof-reason") or ("payment_rejected" if rejected else "payment_required")
    elif decision_header:
        decision = decision_header
        reason = h.get("x-payproof-reason") or "unknown"
    else:
        decision = "UNKNOWN"
        reason = h.get("x-payproof-reason") or "not_a_payproof_response"

    receipt = _as_receipt(_decode_b64_json(h.get("payment-response"))) if settlement == "SETTLED" else None
    settled = settlement == "SETTLED"
    ok = decision == "RELEASE" and 200 <= resp.status < 300

    result = PayProofResult(
        ok=ok,
        status=resp.status,
        decision=decision,
        reason=reason,
        settlement=settlement,
        settled=settled,
        charged_usd=receipt.charged_usd if (settled and receipt) else 0.0,
        fee_usd=receipt.fee_usd if (settled and receipt) else 0.0,
        seller_usd=receipt.seller_usd if (settled and receipt) else 0.0,
        data=parsed,
        receipt=receipt,
        payment_required=payment_required,
        headers=dict(h),
    )

    if not ok and throw_on_hold:
        if resp.status == 402:
            rejected = decision == "PAYMENT_REJECTED"
            raise PayProofError(
                f"PayProof rejected the payment ({reason})" if rejected else "PayProof payment required (HTTP 402)",
                code="payment_rejected" if rejected else "payment_required",
                decision=decision,
                reason=reason,
                status=resp.status,
                result=result,
            )
        raise PayProofError(
            f"PayProof held the payment: {decision} ({reason})",
            code="hold_refund",
            decision=decision,
            reason=reason,
            status=resp.status,
            result=result,
        )
    return result


def probe_endpoint(
    gateway_base_url: str,
    *,
    url: str,
    required_fields: Optional[Union[Sequence[str], str]] = None,
    timeout_s: float = 15.0,
    opener: Opener = None,
) -> ProbeResult:
    """Ask a PayProof sandbox to verify a public HTTPS JSON endpoint for free
    (`POST /v1/sandbox/probe`, no payment involved).

    Raises :class:`PayProofError` with `code="probe_failed"` when the sandbox
    rejects the request (e.g. HTTP 400 `ssrf_blocked`).
    """
    if not gateway_base_url:
        raise PayProofError("probe_endpoint: gateway_base_url is required", code="invalid_request")
    if not isinstance(url, str) or url.strip() == "":
        raise PayProofError("probe_endpoint: url is required", code="invalid_request")
    payload: Dict[str, Any] = {"url": url.strip(), "requiredFields": list(required_fields) if required_fields else []}
    if isinstance(required_fields, str):
        payload["requiredFields"] = required_fields

    resp = _request(
        _join_url(gateway_base_url, "/v1/sandbox/probe"),
        method="POST",
        headers={"Content-Type": "application/json"},
        body=json.dumps(payload).encode("utf-8"),
        timeout_s=timeout_s,
        opener=opener,
    )
    js = _parse_body(resp.text)
    if not (200 <= resp.status < 300) or not _is_record(js):
        err_code = js["error"] if _is_record(js) and isinstance(js.get("error"), str) else f"http_{resp.status}"
        message = js["message"] if _is_record(js) and isinstance(js.get("message"), str) else f"Probe failed (HTTP {resp.status})"
        raise PayProofError(
            f"PayProof probe failed: {err_code} -- {message}",
            code="probe_failed",
            reason=err_code,
            status=resp.status,
        )

    decision = "RELEASE" if js.get("decision") == "RELEASE" else "HOLD_REFUND"
    settlement = js.get("settlement") if isinstance(js.get("settlement"), str) else ("SETTLE" if decision == "RELEASE" else "HOLD_REFUND")
    rf = js.get("requiredFields")
    return ProbeResult(
        ok=decision == "RELEASE",
        decision=decision,
        reason=js["reason"] if isinstance(js.get("reason"), str) else "unknown",
        http_status=js["status"] if isinstance(js.get("status"), int) and not isinstance(js.get("status"), bool) else None,
        latency_ms=js["latencyMs"] if isinstance(js.get("latencyMs"), (int, float)) else None,
        body=js["bodySnippet"] if isinstance(js.get("bodySnippet"), str) else "",
        settlement=settlement,  # type: ignore[arg-type]
        charged_usd=_num(js.get("chargedUsd")),
        url=js["url"] if isinstance(js.get("url"), str) else payload["url"],
        final_url=js.get("finalUrl") if isinstance(js.get("finalUrl"), str) else None,
        content_type=js.get("contentType") if isinstance(js.get("contentType"), str) else None,
        bytes=js.get("bytes") if isinstance(js.get("bytes"), int) else None,
        required_fields=[str(x) for x in rf] if isinstance(rf, list) else [],
    )

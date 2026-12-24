"""PayProof Python Agent Tool Wrapper (Step 45).

Zero-dependency Python 3 stdlib wrapper around payproof_client designed
for direct use with OpenAI function calling, LangChain, CrewAI, or custom
Python agent loops.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, Sequence

try:
    from .payproof_client import Opener, PayProofError, payproof_fetch
except ImportError:  # pragma: no cover - direct script / unittest discovery import
    from payproof_client import Opener, PayProofError, payproof_fetch


def _has_dot_key(obj: Any, key_path: str) -> bool:
    """Return True if key_path (supports dot-notation) exists and is not None."""
    cur = obj
    for part in key_path.split("."):
        if not isinstance(cur, dict) or part not in cur:
            return False
        cur = cur[part]
    return cur is not None


def payproof_verified_fetch(
    url: str,
    payment_header: str = "test",
    require_keys: Optional[Sequence[str]] = None,
    timeout_s: float = 10.0,
    *,
    opener: Opener = None,
) -> Dict[str, Any]:
    """Call a PayProof-protected x402 endpoint and verify the returned payload.

    Returns a JSON-serializable dictionary suitable for returning directly to an
    LLM tool call:
    - ok: True only when gateway returned RELEASE (2xx) AND all require_keys exist.
    - decision: RELEASE | HOLD_REFUND | PAYMENT_REQUIRED | PAYMENT_REJECTED | UNKNOWN
    - settlement: SETTLED | NOT_SETTLED | PAYMENT_REQUIRED | ...
    - settled: bool
    - charged_usd: float (0.0 unless settled)
    - status: HTTP status code (0 on network/client error)
    - reason: human-readable verification reason
    - data: parsed JSON payload (or raw text / None)
    - missing_keys: list of missing keys from require_keys
    """
    keys = [str(k).strip() for k in (require_keys or []) if str(k).strip()]

    try:
        res = payproof_fetch(
            url,
            payment_header=payment_header if payment_header else None,
            timeout_s=timeout_s,
            opener=opener,
        )
    except PayProofError as exc:
        return {
            "ok": False,
            "decision": "HOLD_REFUND",
            "settlement": "NOT_SETTLED",
            "settled": False,
            "charged_usd": 0.0,
            "status": exc.status or 0,
            "reason": f"{exc.code}: {exc}",
            "data": None,
            "missing_keys": keys,
        }

    missing: List[str] = []
    if res.ok and keys:
        if not isinstance(res.data, dict):
            missing = list(keys)
        else:
            missing = [k for k in keys if not _has_dot_key(res.data, k)]

    if res.ok and missing:
        return {
            "ok": False,
            "decision": "HOLD_REFUND",
            "settlement": res.settlement,
            "settled": res.settled,
            "charged_usd": res.charged_usd,
            "status": res.status,
            "reason": f"missing_required_keys:{','.join(missing)}",
            "data": res.data,
            "missing_keys": missing,
        }

    return {
        "ok": res.ok,
        "decision": res.decision,
        "settlement": res.settlement,
        "settled": res.settled,
        "charged_usd": res.charged_usd,
        "status": res.status,
        "reason": res.reason,
        "data": res.data,
        "missing_keys": [],
    }


OPENAI_TOOL_SCHEMA: Dict[str, Any] = {
    "type": "function",
    "function": {
        "name": "payproof_verified_fetch",
        "description": (
            "Call a PayProof-protected x402 paid API endpoint and verify the response "
            "before accepting it. Returns decision (RELEASE or HOLD_REFUND), charged_usd, "
            "and verified JSON data. Agents pay $0 on empty 200s, 5xx, or timeouts."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "url": {
                    "type": "string",
                    "description": "Full HTTP/HTTPS URL of the PayProof-protected endpoint.",
                },
                "payment_header": {
                    "type": "string",
                    "description": "X-Payment header value (use 'test' for the PayProof sandbox).",
                    "default": "test",
                },
                "require_keys": {
                    "type": "array",
                    "items": {"type": "string"},
                    "description": "Optional list of required non-null JSON keys (supports dot paths).",
                },
                "timeout_s": {
                    "type": "number",
                    "description": "Request timeout in seconds (default 10.0).",
                    "default": 10.0,
                },
            },
            "required": ["url"],
            "additionalProperties": False,
        },
    },
}


def as_langchain_tool(
    *,
    default_payment_header: str = "test",
    default_timeout_s: float = 10.0,
    opener: Opener = None,
) -> Dict[str, Any]:
    """Return a LangChain/CrewAI-compatible tool descriptor without requiring langchain installed.

    The returned dict contains name, description, args_schema, and a callable func
    (so it can be called directly or unpacked into StructuredTool.from_function(**as_langchain_tool())).
    """

    def _run(
        url: str,
        payment_header: Optional[str] = None,
        require_keys: Optional[Sequence[str]] = None,
        timeout_s: Optional[float] = None,
    ) -> Dict[str, Any]:
        return payproof_verified_fetch(
            url=url,
            payment_header=default_payment_header if payment_header is None else payment_header,
            require_keys=require_keys,
            timeout_s=default_timeout_s if timeout_s is None else timeout_s,
            opener=opener,
        )

    return {
        "name": "payproof_verified_fetch",
        "description": OPENAI_TOOL_SCHEMA["function"]["description"],
        "args_schema": OPENAI_TOOL_SCHEMA["function"]["parameters"],
        "func": _run,
    }


__all__ = [
    "OPENAI_TOOL_SCHEMA",
    "as_langchain_tool",
    "payproof_verified_fetch",
]

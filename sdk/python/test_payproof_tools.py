"""Unit tests for sdk/python/payproof_tools.py (Step 45)."""

from __future__ import annotations

import base64
import json
import unittest
from email.message import Message
from typing import Any, Dict

import payproof_tools as pt


def _b64(obj: Any) -> str:
    return base64.b64encode(json.dumps(obj).encode("utf-8")).decode("ascii")


class _FakeResponse:
    def __init__(self, status: int, headers: Dict[str, str], raw: bytes) -> None:
        self.status = status
        msg = Message()
        for k, v in headers.items():
            msg[k] = v
        self.headers = msg
        self._raw = raw

    def read(self) -> bytes:
        return self._raw

    def getcode(self) -> int:
        return self.status

    def close(self) -> None:
        pass

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *args: Any) -> None:
        self.close()


def _fake_opener(status: int, headers: Dict[str, str], body: Any):
    raw = (
        body
        if isinstance(body, bytes)
        else (body.encode("utf-8") if isinstance(body, str) else json.dumps(body).encode("utf-8"))
    )

    def _open(req, timeout=10.0) -> _FakeResponse:
        return _FakeResponse(status, headers, raw)

    return _open


class TestPayProofTools(unittest.TestCase):
    def test_verified_fetch_release_with_required_keys(self) -> None:
        receipt = {
            "settled": True,
            "txHash": "0xabc123",
            "grossUsd": 0.02,
            "platformFeeUsd": 0.001,
            "sellerNetUsd": 0.019,
        }
        opener = _fake_opener(
            200,
            {
                "Content-Type": "application/json",
                "X-PayProof-Decision": "RELEASE",
                "X-PayProof-Settlement": "SETTLED",
                "X-PayProof-Reason": "verified_ok",
                "Payment-Response": _b64(receipt),
            },
            {"symbol": "BTC", "quote": {"priceUsd": 94500.5}},
        )

        res = pt.payproof_verified_fetch(
            "https://payproof-sandbox.vercel.app/v1/call/demo-crypto-quote?mode=ok",
            payment_header="test",
            require_keys=["symbol", "quote.priceUsd"],
            opener=opener,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["decision"], "RELEASE")
        self.assertTrue(res["settled"])
        self.assertAlmostEqual(res["charged_usd"], 0.02)
        self.assertEqual(res["missing_keys"], [])
        self.assertEqual(res["data"]["symbol"], "BTC")

    def test_verified_fetch_fails_when_required_key_missing(self) -> None:
        receipt = {
            "settled": True,
            "txHash": "0xabc123",
            "grossUsd": 0.02,
            "platformFeeUsd": 0.001,
            "sellerNetUsd": 0.019,
        }
        opener = _fake_opener(
            200,
            {
                "X-PayProof-Decision": "RELEASE",
                "X-PayProof-Settlement": "SETTLED",
                "Payment-Response": _b64(receipt),
            },
            {"symbol": "BTC", "quote": {"priceUsd": None}},
        )

        res = pt.payproof_verified_fetch(
            "https://example.com/api",
            require_keys=["symbol", "quote.priceUsd", "missingField"],
            opener=opener,
        )
        self.assertFalse(res["ok"])
        self.assertEqual(res["decision"], "HOLD_REFUND")
        self.assertEqual(res["missing_keys"], ["quote.priceUsd", "missingField"])
        self.assertIn("missing_required_keys", res["reason"])

    def test_verified_fetch_hold_refund_on_garbage_200(self) -> None:
        opener = _fake_opener(
            200,
            {
                "X-PayProof-Decision": "HOLD_REFUND",
                "X-PayProof-Settlement": "NOT_SETTLED",
                "X-PayProof-Reason": "empty_json_object",
            },
            {},
        )
        res = pt.payproof_verified_fetch("https://example.com/bad", opener=opener)
        self.assertFalse(res["ok"])
        self.assertEqual(res["decision"], "HOLD_REFUND")
        self.assertFalse(res["settled"])
        self.assertEqual(res["charged_usd"], 0.0)

    def test_verified_fetch_invalid_url_returns_clean_error_dict(self) -> None:
        res = pt.payproof_verified_fetch("", require_keys=["price"])
        self.assertFalse(res["ok"])
        self.assertEqual(res["decision"], "HOLD_REFUND")
        self.assertEqual(res["charged_usd"], 0.0)
        self.assertEqual(res["missing_keys"], ["price"])

    def test_openai_tool_schema_structure(self) -> None:
        self.assertEqual(pt.OPENAI_TOOL_SCHEMA["type"], "function")
        fn = pt.OPENAI_TOOL_SCHEMA["function"]
        self.assertEqual(fn["name"], "payproof_verified_fetch")
        self.assertIn("url", fn["parameters"]["properties"])
        self.assertIn("require_keys", fn["parameters"]["properties"])
        self.assertEqual(fn["parameters"]["required"], ["url"])

    def test_as_langchain_tool_callable_without_langchain(self) -> None:
        receipt = {
            "settled": True,
            "txHash": "0xlc",
            "grossUsd": 0.02,
            "platformFeeUsd": 0.001,
            "sellerNetUsd": 0.019,
        }
        opener = _fake_opener(
            200,
            {
                "X-PayProof-Decision": "RELEASE",
                "X-PayProof-Settlement": "SETTLED",
                "Payment-Response": _b64(receipt),
            },
            {"ok": True, "price": 123.45},
        )
        tool = pt.as_langchain_tool(opener=opener)
        self.assertEqual(tool["name"], "payproof_verified_fetch")
        self.assertTrue(callable(tool["func"]))
        out = tool["func"](url="https://example.com/quote", require_keys=["price"])
        self.assertTrue(out["ok"])
        self.assertEqual(out["decision"], "RELEASE")
        self.assertEqual(out["data"]["price"], 123.45)


if __name__ == "__main__":
    unittest.main()

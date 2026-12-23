"""Offline unittest suite for payproof_client (mocked opener, no network).

Run: python3 -m unittest discover -s sdk/python -v
"""

import base64
import io
import json
import os
import socket
import sys
import unittest
import urllib.error
from email.message import Message

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from payproof_client import PayProofError, PayProofResult, ProbeResult, payproof_fetch, probe_endpoint  # noqa: E402

GW = "https://gateway.example"
CALL = GW + "/v1/call/demo-crypto-quote?symbol=BTC&mode=ok"


def b64(obj):
    return base64.b64encode(json.dumps(obj).encode()).decode()


RECEIPT = {"settled": True, "txHash": "0xtest_abc", "grossUsd": 0.02, "platformFeeUsd": 0.001, "sellerNetUsd": 0.019}
REQUIREMENT = {
    "x402Version": 1,
    "accepts": [{"scheme": "exact", "network": "eip155:84532", "maxAmountRequired": "20000",
                 "resource": "/v1/call/demo-crypto-quote", "payTo": "0x1111", "asset": "0x036C"}],
}


def _msg(headers):
    m = Message()
    for k, v in headers.items():
        m[k] = v
    return m


class FakeResponse:
    def __init__(self, status, headers, body):
        self.status = status
        self.headers = _msg(headers)
        self._body = body.encode() if isinstance(body, str) else body

    def read(self):
        return self._body

    def getcode(self):
        return self.status

    def close(self):
        pass


class MockOpener:
    """Records requests; answers with a canned response or raises like urllib does."""

    def __init__(self, status=200, headers=None, body="", raise_exc=None):
        self.status, self.headers, self.body, self.raise_exc = status, headers or {}, body, raise_exc
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append((req, timeout))
        if self.raise_exc is not None:
            raise self.raise_exc
        if self.status >= 400:
            raise urllib.error.HTTPError(
                req.full_url, self.status, "err", _msg(self.headers),
                io.BytesIO(self.body.encode() if isinstance(self.body, str) else self.body),
            )
        return FakeResponse(self.status, self.headers, self.body)


def released():
    return MockOpener(200, {
        "Content-Type": "application/json",
        "x-payproof-decision": "RELEASE",
        "x-payproof-reason": "ok",
        "x-payproof-settlement": "SETTLED",
        "payment-response": b64(RECEIPT),
    }, json.dumps({"symbol": "BTC", "priceUsd": 44800}))


def held(status, reason, body):
    return MockOpener(status, {
        "Content-Type": "application/json",
        "x-payproof-decision": "HOLD_REFUND",
        "x-payproof-reason": reason,
        "x-payproof-settlement": "NOT_SETTLED",
    }, body)


class PayproofFetchTests(unittest.TestCase):
    def test_valid_json_200_release(self):
        op = released()
        r = payproof_fetch(CALL, payment_header="test", opener=op)
        self.assertIsInstance(r, PayProofResult)
        self.assertTrue(r.ok)
        self.assertEqual(r.status, 200)
        self.assertEqual(r.decision, "RELEASE")
        self.assertEqual(r.reason, "ok")
        self.assertEqual(r.settlement, "SETTLED")
        self.assertTrue(r.settled)
        self.assertEqual(r.charged_usd, 0.02)
        self.assertEqual(r.fee_usd, 0.001)
        self.assertEqual(r.seller_usd, 0.019)
        self.assertEqual(r.data["symbol"], "BTC")
        self.assertEqual(r.receipt.tx_hash, "0xtest_abc")
        self.assertIsNone(r.payment_required)
        req, timeout = op.requests[0]
        self.assertEqual(req.get_header("X-payment"), "test")
        self.assertEqual(req.get_method(), "GET")
        self.assertEqual(timeout, 10.0)

    def test_no_payment_header_not_sent(self):
        op = MockOpener(402, {"x-payproof-settlement": "PAYMENT_REQUIRED", "payment-required": b64(REQUIREMENT)},
                        json.dumps(REQUIREMENT))
        payproof_fetch(CALL, opener=op)
        self.assertIsNone(op.requests[0][0].get_header("X-payment"))

    def test_empty_200_hold_refund(self):
        r = payproof_fetch(CALL, payment_header="test",
                           opener=held(200, "missing_required_field:symbol", '{"data":null}'))
        self.assertFalse(r.ok)
        self.assertEqual(r.status, 200)
        self.assertEqual(r.decision, "HOLD_REFUND")
        self.assertEqual(r.reason, "missing_required_field:symbol")
        self.assertEqual(r.settlement, "NOT_SETTLED")
        self.assertFalse(r.settled)
        self.assertEqual(r.charged_usd, 0)
        self.assertIsNone(r.receipt)
        self.assertEqual(r.data, {"data": None})

    def test_http_500_hold_refund(self):
        r = payproof_fetch(CALL, payment_header="test",
                           opener=held(500, "upstream_http_500", '{"error":"Upstream data provider failed"}'))
        self.assertFalse(r.ok)
        self.assertEqual(r.status, 500)
        self.assertEqual(r.decision, "HOLD_REFUND")
        self.assertEqual(r.reason, "upstream_http_500")
        self.assertEqual(r.charged_usd, 0)

    def test_http_504_hold_refund(self):
        r = payproof_fetch(CALL, payment_header="test", opener=held(504, "upstream_timeout", ""))
        self.assertFalse(r.ok)
        self.assertEqual(r.status, 504)
        self.assertEqual(r.decision, "HOLD_REFUND")
        self.assertEqual(r.reason, "upstream_timeout")
        self.assertEqual(r.charged_usd, 0)
        self.assertIsNone(r.data)

    def test_unpaid_402_payment_required(self):
        op = MockOpener(402, {"x-payproof-settlement": "PAYMENT_REQUIRED", "payment-required": b64(REQUIREMENT)},
                        json.dumps(REQUIREMENT))
        r = payproof_fetch(CALL, opener=op)
        self.assertFalse(r.ok)
        self.assertEqual(r.status, 402)
        self.assertEqual(r.decision, "PAYMENT_REQUIRED")
        self.assertEqual(r.reason, "payment_required")
        self.assertEqual(r.settlement, "PAYMENT_REQUIRED")
        self.assertEqual(r.charged_usd, 0)
        self.assertEqual(r.payment_required["accepts"][0]["maxAmountRequired"], "20000")

    def test_402_payment_rejected(self):
        op = MockOpener(402, {"x-payproof-settlement": "PAYMENT_REJECTED"}, "{}")
        r = payproof_fetch(CALL, payment_header="bad", opener=op)
        self.assertEqual(r.decision, "PAYMENT_REJECTED")
        self.assertEqual(r.reason, "payment_rejected")
        with self.assertRaises(PayProofError) as cm:
            payproof_fetch(CALL, payment_header="bad", opener=op, throw_on_hold=True)
        self.assertEqual(cm.exception.code, "payment_rejected")

    def test_throw_on_hold_hold_refund(self):
        with self.assertRaises(PayProofError) as cm:
            payproof_fetch(CALL, payment_header="test", opener=held(500, "upstream_http_500", "{}"),
                           throw_on_hold=True)
        e = cm.exception
        self.assertEqual(e.code, "hold_refund")
        self.assertEqual(e.decision, "HOLD_REFUND")
        self.assertEqual(e.reason, "upstream_http_500")
        self.assertEqual(e.status, 500)
        self.assertEqual(e.result.decision, "HOLD_REFUND")

    def test_throw_on_hold_402(self):
        op = MockOpener(402, {"x-payproof-settlement": "PAYMENT_REQUIRED", "payment-required": b64(REQUIREMENT)}, "")
        with self.assertRaises(PayProofError) as cm:
            payproof_fetch(CALL, opener=op, throw_on_hold=True)
        self.assertEqual(cm.exception.code, "payment_required")
        self.assertEqual(cm.exception.status, 402)

    def test_throw_on_hold_does_not_raise_on_release(self):
        r = payproof_fetch(CALL, payment_header="test", opener=released(), throw_on_hold=True)
        self.assertTrue(r.ok)

    def test_client_timeout_socket(self):
        with self.assertRaises(PayProofError) as cm:
            payproof_fetch(CALL, opener=MockOpener(raise_exc=socket.timeout("timed out")), timeout_s=0.5)
        self.assertEqual(cm.exception.code, "client_timeout")

    def test_client_timeout_urlerror(self):
        err = urllib.error.URLError(socket.timeout("timed out"))
        with self.assertRaises(PayProofError) as cm:
            payproof_fetch(CALL, opener=MockOpener(raise_exc=err))
        self.assertEqual(cm.exception.code, "client_timeout")
        self.assertEqual(cm.exception.reason, "client_timeout")

    def test_network_error(self):
        with self.assertRaises(PayProofError) as cm:
            payproof_fetch(CALL, opener=MockOpener(raise_exc=urllib.error.URLError("connection refused")))
        self.assertEqual(cm.exception.code, "network_error")

    def test_invalid_url(self):
        with self.assertRaises(PayProofError) as cm:
            payproof_fetch("", opener=released())
        self.assertEqual(cm.exception.code, "invalid_request")

    def test_post_json_body_and_gateway_url(self):
        op = released()
        payproof_fetch("/v1/call/x", gateway_url=GW + "/", method="POST", body={"a": 1}, opener=op)
        req = op.requests[0][0]
        self.assertEqual(req.full_url, GW + "/v1/call/x")
        self.assertEqual(req.get_method(), "POST")
        self.assertEqual(json.loads(req.data), {"a": 1})
        self.assertEqual(req.get_header("Content-type"), "application/json")

    def test_non_payproof_response_unknown(self):
        r = payproof_fetch(CALL, opener=MockOpener(200, {"Content-Type": "text/plain"}, "hello"))
        self.assertFalse(r.ok)
        self.assertEqual(r.decision, "UNKNOWN")
        self.assertEqual(r.reason, "not_a_payproof_response")
        self.assertEqual(r.data, "hello")


def probe_ok():
    return MockOpener(200, {"Content-Type": "application/json"}, json.dumps({
        "url": "https://jsonplaceholder.typicode.com/todos/1",
        "finalUrl": "https://jsonplaceholder.typicode.com/todos/1",
        "status": 200, "latencyMs": 36, "decision": "RELEASE", "settlement": "SETTLE",
        "chargedUsd": 0, "reason": "ok", "contentType": "application/json; charset=utf-8", "bytes": 83,
        "requiredFields": ["id", "title"], "bodySnippet": '{"userId": 1, "id": 1, "title": "x"}',
    }))


class ProbeEndpointTests(unittest.TestCase):
    def test_probe_success(self):
        op = probe_ok()
        p = probe_endpoint(GW, url="https://jsonplaceholder.typicode.com/todos/1",
                           required_fields=["id", "title"], opener=op)
        self.assertIsInstance(p, ProbeResult)
        self.assertTrue(p.ok)
        self.assertEqual(p.decision, "RELEASE")
        self.assertEqual(p.reason, "ok")
        self.assertEqual(p.http_status, 200)
        self.assertEqual(p.latency_ms, 36)
        self.assertEqual(p.settlement, "SETTLE")
        self.assertEqual(p.charged_usd, 0)
        self.assertIn('"title"', p.body)
        req, timeout = op.requests[0]
        self.assertEqual(req.full_url, GW + "/v1/sandbox/probe")
        self.assertEqual(req.get_method(), "POST")
        self.assertEqual(json.loads(req.data),
                         {"url": "https://jsonplaceholder.typicode.com/todos/1", "requiredFields": ["id", "title"]})
        self.assertEqual(timeout, 15.0)

    def test_probe_defaults_required_fields_empty(self):
        op = probe_ok()
        probe_endpoint(GW, url="https://example.com/a", opener=op)
        self.assertEqual(json.loads(op.requests[0][0].data)["requiredFields"], [])

    def test_probe_missing_field_hold(self):
        op = MockOpener(200, {}, json.dumps({
            "url": "https://jsonplaceholder.typicode.com/todos/1", "status": 200, "latencyMs": 9,
            "decision": "HOLD_REFUND", "settlement": "HOLD_REFUND", "chargedUsd": 0,
            "reason": "missing_required_field:nope", "requiredFields": ["id", "nope"], "bodySnippet": "{}",
        }))
        p = probe_endpoint(GW, url="https://jsonplaceholder.typicode.com/todos/1",
                           required_fields=["id", "nope"], opener=op)
        self.assertFalse(p.ok)
        self.assertEqual(p.decision, "HOLD_REFUND")
        self.assertEqual(p.settlement, "HOLD_REFUND")
        self.assertEqual(p.reason, "missing_required_field:nope")

    def test_probe_ssrf_blocked(self):
        op = MockOpener(400, {}, json.dumps({"error": "ssrf_blocked", "message": "Only public https:// URLs are allowed"}))
        with self.assertRaises(PayProofError) as cm:
            probe_endpoint(GW, url="http://127.0.0.1", opener=op)
        e = cm.exception
        self.assertEqual(e.code, "probe_failed")
        self.assertEqual(e.reason, "ssrf_blocked")
        self.assertEqual(e.status, 400)

    def test_probe_timeout(self):
        with self.assertRaises(PayProofError) as cm:
            probe_endpoint(GW, url="https://example.com", opener=MockOpener(raise_exc=TimeoutError()))
        self.assertEqual(cm.exception.code, "client_timeout")

    def test_probe_invalid_args(self):
        with self.assertRaises(PayProofError):
            probe_endpoint(GW, url="", opener=probe_ok())


if __name__ == "__main__":
    unittest.main(verbosity=2)

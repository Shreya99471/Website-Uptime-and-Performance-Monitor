"""Unit and integration tests for SiteBeacon monitor, storage, and Flask API."""

from __future__ import annotations

import json
import os
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from app import create_app
from monitor.checker import CheckResult, check_website
from monitor.storage import MonitorStorage


class _MockTargetHandler(BaseHTTPRequestHandler):
    def do_GET(self):  # noqa: N802
        if self.path == "/ok":
            body = b"<html><body>Service Healthy</body></html>"
            self.send_response(200)
            self.send_header("Content-Type", "text/html")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/slow":
            time.sleep(0.18)
            body = b"slow-ok"
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/ok")
            self.end_headers()
        elif self.path == "/error":
            self.send_response(503)
            self.end_headers()
            self.wfile.write(b"unavailable")
        else:
            self.send_response(404)
            self.end_headers()

    def log_message(self, format, *args):  # noqa: A002
        return


class TestWebsiteChecker(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _MockTargetHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def test_healthy_endpoint_with_keyword(self):
        res = check_website(
            url=f"http://127.0.0.1:{self.port}/ok",
            expected_status=200,
            expected_keyword="Service Healthy",
            latency_threshold_ms=2000.0,
        )
        self.assertEqual(res.status, "up")
        self.assertEqual(res.status_code, 200)
        self.assertTrue(res.keyword_matched)
        self.assertIsNotNone(res.dns_ms)
        self.assertIsNotNone(res.tcp_ms)
        self.assertIsNone(res.tls_ms)
        self.assertIsNotNone(res.ttfb_ms)
        self.assertGreater(res.content_bytes, 0)

    def test_keyword_mismatch_marks_down(self):
        res = check_website(
            url=f"http://127.0.0.1:{self.port}/ok",
            expected_status=200,
            expected_keyword="MISSING_STRING",
        )
        self.assertEqual(res.status, "down")
        self.assertFalse(res.keyword_matched)
        self.assertIn("MISSING_STRING", res.error_message or "")

    def test_slow_endpoint_marks_degraded(self):
        res = check_website(
            url=f"http://127.0.0.1:{self.port}/slow",
            expected_status=200,
            latency_threshold_ms=50.0,
        )
        self.assertEqual(res.status, "degraded")
        self.assertGreater(res.total_ms, 50.0)

    def test_redirect_followed_to_ok(self):
        res = check_website(
            url=f"http://127.0.0.1:{self.port}/redirect",
            expected_status=200,
            expected_keyword="Service Healthy",
        )
        self.assertEqual(res.status, "up")
        self.assertEqual(res.status_code, 200)

    def test_status_mismatch_marks_down(self):
        res = check_website(
            url=f"http://127.0.0.1:{self.port}/error",
            expected_status=200,
        )
        self.assertEqual(res.status, "down")
        self.assertEqual(res.status_code, 503)

    def test_unreachable_port_marks_down(self):
        res = check_website(url="http://127.0.0.1:1/unreachable", timeout_sec=1.5)
        self.assertEqual(res.status, "down")
        self.assertIsNone(res.status_code)
        self.assertTrue(res.error_message)


class TestStorageAndIncidents(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "test.db")
        self.storage = MonitorStorage(self.db_path)

    def tearDown(self):
        self.tmp.cleanup()

    def test_incident_open_and_resolve_lifecycle(self):
        mon = self.storage.create_monitor({"name": "Local", "url": "http://127.0.0.1/ok"})
        mid = mon["id"]

        down = CheckResult(
            status="down",
            status_code=500,
            dns_ms=1.0,
            tcp_ms=2.0,
            tls_ms=None,
            ttfb_ms=5.0,
            total_ms=10.0,
            content_bytes=0,
            ssl_days_left=None,
            keyword_matched=None,
            error_message="HTTP 500",
            checked_at="2026-01-01T00:00:00+00:00",
        )
        self.storage.record_check(mid, down)
        self.storage.record_check(mid, down)

        incidents = self.storage.list_incidents()
        self.assertEqual(len(incidents), 1)
        self.assertEqual(incidents[0]["status"], "open")

        up = CheckResult(
            status="up",
            status_code=200,
            dns_ms=1.0,
            tcp_ms=2.0,
            tls_ms=None,
            ttfb_ms=4.0,
            total_ms=8.0,
            content_bytes=128,
            ssl_days_left=None,
            keyword_matched=None,
            error_message=None,
            checked_at="2026-01-01T00:01:00+00:00",
        )
        self.storage.record_check(mid, up)

        incidents = self.storage.list_incidents()
        self.assertEqual(len(incidents), 1)
        self.assertEqual(incidents[0]["status"], "resolved")
        self.assertEqual(incidents[0]["resolved_at"], "2026-01-01T00:01:00+00:00")

        refreshed = self.storage.get_monitor(mid)
        self.assertEqual(refreshed["stats"]["total_checks"], 3)
        self.assertAlmostEqual(refreshed["stats"]["uptime_pct"], 33.33, places=2)


class TestFlaskAPI(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _MockTargetHandler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "api.db")
        self.app = create_app(db_path=self.db_path, start_scheduler=False)
        self.client = self.app.test_client()

    def tearDown(self):
        self.tmp.cleanup()

    def test_dashboard_and_crud_and_check_flow(self):
        resp = self.client.get("/")
        self.assertEqual(resp.status_code, 200)
        html = resp.get_data(as_text=True)
        self.assertIn("SiteBeacon", html)
        self.assertIn("healthDonutWrap", html)
        self.assertIn("comparisonChart", html)
        self.assertIn("globalTrendChart", html)
        self.assertNotIn("PulseWatch", html)

        bad = self.client.post("/api/monitors", json={"name": "", "url": ""})
        self.assertEqual(bad.status_code, 400)

        create_resp = self.client.post(
            "/api/monitors",
            json={
                "name": "Local OK",
                "url": f"http://127.0.0.1:{self.port}/ok",
                "interval_sec": 15,
                "expected_keyword": "Service Healthy",
                "run_immediately": True,
            },
        )
        self.assertEqual(create_resp.status_code, 201)
        monitor = create_resp.get_json()["monitor"]
        self.assertEqual(monitor["current_status"], "up")
        mid = monitor["id"]

        hist_resp = self.client.get(f"/api/monitors/{mid}/history")
        self.assertEqual(hist_resp.status_code, 200)
        hist = hist_resp.get_json()
        self.assertEqual(len(hist["checks"]), 1)

        csv_resp = self.client.get(f"/api/monitors/{mid}/export?format=csv")
        self.assertEqual(csv_resp.status_code, 200)
        self.assertIn("checked_at,status,status_code", csv_resp.get_data(as_text=True))

        json_resp = self.client.get(f"/api/monitors/{mid}/export?format=json")
        self.assertEqual(json_resp.status_code, 200)
        exported = json.loads(json_resp.get_data(as_text=True))
        self.assertEqual(len(exported["checks"]), 1)

        upd = self.client.put(f"/api/monitors/{mid}", json={"enabled": False})
        self.assertEqual(upd.status_code, 200)
        self.assertFalse(upd.get_json()["monitor"]["enabled"])

        del_resp = self.client.delete(f"/api/monitors/{mid}")
        self.assertEqual(del_resp.status_code, 200)


if __name__ == "__main__":
    unittest.main()

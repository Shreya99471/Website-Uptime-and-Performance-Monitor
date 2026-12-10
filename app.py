"""Flask web server and REST API for PulseWatch Uptime & Performance Monitor."""

from __future__ import annotations

import argparse
import csv
import io
import json
import os
from typing import Any
from urllib.parse import urlparse

from flask import Flask, Response, jsonify, render_template, request

from monitor.scheduler import MonitorScheduler
from monitor.storage import MonitorStorage

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DEFAULT_DB_PATH = os.path.join(BASE_DIR, "data", "monitor.db")


def _validate_monitor_payload(
    payload: dict[str, Any], partial: bool = False
) -> tuple[dict[str, Any], str | None]:
    if not isinstance(payload, dict):
        return {}, "Request body must be a JSON object."

    cleaned: dict[str, Any] = {}

    if "name" in payload or not partial:
        name = str(payload.get("name", "")).strip()
        if not name:
            return {}, "Monitor name is required."
        if len(name) > 120:
            return {}, "Monitor name must be 120 characters or fewer."
        cleaned["name"] = name

    if "url" in payload or not partial:
        raw_url = str(payload.get("url", "")).strip()
        if not raw_url:
            return {}, "URL is required."
        if not raw_url.startswith(("http://", "https://")):
            raw_url = f"https://{raw_url}"
        parsed = urlparse(raw_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return {}, "Please provide a valid http:// or https:// URL."
        cleaned["url"] = raw_url

    if "method" in payload:
        method = str(payload["method"]).upper().strip()
        if method not in ("GET", "HEAD"):
            return {}, "HTTP method must be GET or HEAD."
        cleaned["method"] = method

    if "interval_sec" in payload:
        try:
            interval = int(payload["interval_sec"])
        except (TypeError, ValueError):
            return {}, "interval_sec must be an integer."
        if interval < 5 or interval > 86400:
            return {}, "interval_sec must be between 5 and 86400 seconds."
        cleaned["interval_sec"] = interval

    if "timeout_sec" in payload:
        try:
            timeout = float(payload["timeout_sec"])
        except (TypeError, ValueError):
            return {}, "timeout_sec must be a number."
        if timeout < 1 or timeout > 60:
            return {}, "timeout_sec must be between 1 and 60 seconds."
        cleaned["timeout_sec"] = timeout

    if "latency_threshold_ms" in payload:
        try:
            threshold = float(payload["latency_threshold_ms"])
        except (TypeError, ValueError):
            return {}, "latency_threshold_ms must be a number."
        if threshold < 50 or threshold > 60000:
            return {}, "latency_threshold_ms must be between 50 and 60000 ms."
        cleaned["latency_threshold_ms"] = threshold

    if "expected_status" in payload:
        try:
            status_code = int(payload["expected_status"])
        except (TypeError, ValueError):
            return {}, "expected_status must be an integer."
        if status_code < 100 or status_code > 599:
            return {}, "expected_status must be between 100 and 599."
        cleaned["expected_status"] = status_code

    if "expected_keyword" in payload:
        kw = payload["expected_keyword"]
        cleaned["expected_keyword"] = str(kw).strip() if kw is not None else None

    if "enabled" in payload:
        cleaned["enabled"] = bool(payload["enabled"])

    return cleaned, None


def create_app(
    db_path: str | None = None,
    start_scheduler: bool = True,
    checker=None,
) -> Flask:
    """Create and configure the Flask application instance."""
    app = Flask(
        __name__,
        template_folder=os.path.join(BASE_DIR, "templates"),
        static_folder=os.path.join(BASE_DIR, "static"),
    )

    resolved_db = db_path or os.environ.get("PULSEWATCH_DB", DEFAULT_DB_PATH)
    storage = MonitorStorage(resolved_db)
    scheduler_kwargs: dict[str, Any] = {"storage": storage}
    if checker is not None:
        scheduler_kwargs["checker"] = checker
    scheduler = MonitorScheduler(**scheduler_kwargs)

    if start_scheduler:
        scheduler.start()

    app.extensions["storage"] = storage
    app.extensions["scheduler"] = scheduler

    @app.get("/")
    def index():
        return render_template("index.html")

    @app.get("/api/health")
    def health():
        return jsonify({"status": "ok"})

    @app.get("/api/monitors")
    def list_monitors():
        monitors = storage.list_monitors()
        return jsonify({"monitors": monitors})

    @app.post("/api/monitors")
    def create_monitor():
        payload = request.get_json(silent=True) or {}
        cleaned, err = _validate_monitor_payload(payload, partial=False)
        if err:
            return jsonify({"error": err}), 400
        monitor = storage.create_monitor(cleaned)
        if payload.get("run_immediately"):
            scheduler.run_single(monitor)
            monitor = storage.get_monitor(monitor["id"]) or monitor
        else:
            scheduler.reset_monitor_schedule(monitor["id"])
        return jsonify({"monitor": monitor}), 201

    @app.put("/api/monitors/<int:monitor_id>")
    def update_monitor(monitor_id: int):
        payload = request.get_json(silent=True) or {}
        cleaned, err = _validate_monitor_payload(payload, partial=True)
        if err:
            return jsonify({"error": err}), 400
        updated = storage.update_monitor(monitor_id, cleaned)
        if not updated:
            return jsonify({"error": "Monitor not found."}), 404
        scheduler.reset_monitor_schedule(monitor_id)
        return jsonify({"monitor": updated})

    @app.delete("/api/monitors/<int:monitor_id>")
    def delete_monitor(monitor_id: int):
        deleted = storage.delete_monitor(monitor_id)
        if not deleted:
            return jsonify({"error": "Monitor not found."}), 404
        return jsonify({"deleted": True})

    @app.post("/api/monitors/<int:monitor_id>/check")
    def check_monitor_now(monitor_id: int):
        monitor = storage.get_monitor(monitor_id)
        if not monitor:
            return jsonify({"error": "Monitor not found."}), 404
        result = scheduler.run_single(monitor)
        refreshed = storage.get_monitor(monitor_id)
        return jsonify({"check": result, "monitor": refreshed})

    @app.post("/api/monitors/check-all")
    def check_all_monitors():
        monitors = storage.list_monitors(enabled_only=True)
        results = []
        for monitor in monitors:
            results.append(scheduler.run_single(monitor))
        return jsonify({"checked_count": len(results)})

    @app.post("/api/monitors/seed")
    def seed_monitors():
        created = storage.seed_sample_monitors()
        for monitor in created:
            scheduler.reset_monitor_schedule(monitor["id"])
        return jsonify({"created": created, "count": len(created)}), 201

    @app.get("/api/monitors/<int:monitor_id>/history")
    def monitor_history(monitor_id: int):
        monitor = storage.get_monitor(monitor_id)
        if not monitor:
            return jsonify({"error": "Monitor not found."}), 404
        limit = request.args.get("limit", default=100, type=int)
        history = storage.get_history(monitor_id, limit=limit)
        return jsonify({"monitor": monitor, **history})

    @app.get("/api/monitors/<int:monitor_id>/export")
    def export_history(monitor_id: int):
        monitor = storage.get_monitor(monitor_id)
        if not monitor:
            return jsonify({"error": "Monitor not found."}), 404
        fmt = request.args.get("format", default="csv").lower()
        history = storage.get_history(monitor_id, limit=1000)
        checks = history["checks"]

        if fmt == "json":
            return Response(
                json.dumps({"monitor": monitor["name"], "url": monitor["url"], "checks": checks}, indent=2),
                mimetype="application/json",
                headers={
                    "Content-Disposition": f'attachment; filename="monitor-{monitor_id}-history.json"'
                },
            )

        output = io.StringIO()
        fieldnames = [
            "checked_at",
            "status",
            "status_code",
            "dns_ms",
            "tcp_ms",
            "tls_ms",
            "ttfb_ms",
            "total_ms",
            "content_bytes",
            "ssl_days_left",
            "keyword_matched",
            "error_message",
        ]
        writer = csv.DictWriter(output, fieldnames=fieldnames)
        writer.writeheader()
        for check in checks:
            writer.writerow({k: check.get(k) for k in fieldnames})

        return Response(
            output.getvalue(),
            mimetype="text/csv",
            headers={
                "Content-Disposition": f'attachment; filename="monitor-{monitor_id}-history.csv"'
            },
        )

    @app.get("/api/incidents")
    def list_incidents():
        limit = request.args.get("limit", default=50, type=int)
        return jsonify({"incidents": storage.list_incidents(limit=limit)})

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="PulseWatch Website Uptime & Performance Monitor")
    parser.add_argument("--host", default="127.0.0.1", help="Host interface to bind")
    parser.add_argument("--port", type=int, default=5050, help="Port to listen on")
    parser.add_argument("--db", default=DEFAULT_DB_PATH, help="SQLite database file path")
    parser.add_argument(
        "--seed",
        action="store_true",
        help="Seed sample monitors if none exist yet",
    )
    parser.add_argument("--debug", action="store_true", help="Enable Flask debug mode")
    args = parser.parse_args()

    app = create_app(db_path=args.db, start_scheduler=True)
    if args.seed:
        storage: MonitorStorage = app.extensions["storage"]
        if not storage.list_monitors():
            storage.seed_sample_monitors()

    print(f"PulseWatch dashboard running at http://{args.host}:{args.port}")
    app.run(host=args.host, port=args.port, debug=args.debug, use_reloader=False, threaded=True)


if __name__ == "__main__":
    main()

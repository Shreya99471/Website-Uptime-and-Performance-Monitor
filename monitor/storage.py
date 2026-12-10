"""Thread-safe SQLite storage for monitors, check results, and incidents."""

from __future__ import annotations

import math
import os
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any, Iterator

from monitor.checker import CheckResult


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _percentile(values: list[float], pct: float) -> float | None:
    if not values:
        return None
    sorted_vals = sorted(values)
    idx = (len(sorted_vals) - 1) * (pct / 100.0)
    lower = math.floor(idx)
    upper = math.ceil(idx)
    if lower == upper:
        return round(sorted_vals[int(idx)], 2)
    weight = idx - lower
    interpolated = sorted_vals[lower] * (1 - weight) + sorted_vals[upper] * weight
    return round(interpolated, 2)


class MonitorStorage:
    """SQLite persistence layer for website monitors, history, and incidents."""

    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        parent = os.path.dirname(os.path.abspath(db_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    @contextmanager
    def _session(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            conn = sqlite3.connect(self.db_path, timeout=30.0, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            try:
                conn.execute("PRAGMA foreign_keys = ON;")
                conn.execute("PRAGMA journal_mode = WAL;")
                with conn:
                    yield conn
            finally:
                conn.close()

    def _init_schema(self) -> None:
        with self._session() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS monitors (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    url TEXT NOT NULL,
                    method TEXT NOT NULL DEFAULT 'GET',
                    interval_sec INTEGER NOT NULL DEFAULT 60,
                    timeout_sec REAL NOT NULL DEFAULT 10.0,
                    latency_threshold_ms REAL NOT NULL DEFAULT 1500.0,
                    expected_status INTEGER NOT NULL DEFAULT 200,
                    expected_keyword TEXT,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS check_results (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    monitor_id INTEGER NOT NULL,
                    checked_at TEXT NOT NULL,
                    status TEXT NOT NULL,
                    status_code INTEGER,
                    dns_ms REAL,
                    tcp_ms REAL,
                    tls_ms REAL,
                    ttfb_ms REAL,
                    total_ms REAL NOT NULL,
                    content_bytes INTEGER NOT NULL DEFAULT 0,
                    ssl_days_left INTEGER,
                    keyword_matched INTEGER,
                    error_message TEXT,
                    FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_results_monitor_time
                    ON check_results (monitor_id, id DESC);

                CREATE TABLE IF NOT EXISTS incidents (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    monitor_id INTEGER NOT NULL,
                    started_at TEXT NOT NULL,
                    resolved_at TEXT,
                    status TEXT NOT NULL,
                    cause TEXT,
                    FOREIGN KEY (monitor_id) REFERENCES monitors(id) ON DELETE CASCADE
                );

                CREATE INDEX IF NOT EXISTS idx_incidents_monitor
                    ON incidents (monitor_id, id DESC);
                """
            )

    def create_monitor(self, data: dict[str, Any]) -> dict[str, Any]:
        now = _utc_now_iso()
        with self._session() as conn:
            cur = conn.execute(
                """
                INSERT INTO monitors (
                    name, url, method, interval_sec, timeout_sec,
                    latency_threshold_ms, expected_status, expected_keyword,
                    enabled, created_at, updated_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    data["name"].strip(),
                    data["url"].strip(),
                    data.get("method", "GET").upper(),
                    int(data.get("interval_sec", 60)),
                    float(data.get("timeout_sec", 10.0)),
                    float(data.get("latency_threshold_ms", 1500.0)),
                    int(data.get("expected_status", 200)),
                    (data.get("expected_keyword") or "").strip() or None,
                    1 if data.get("enabled", True) else 0,
                    now,
                    now,
                ),
            )
            monitor_id = cur.lastrowid
        return self.get_monitor(monitor_id)  # type: ignore[return-value]

    def update_monitor(self, monitor_id: int, data: dict[str, Any]) -> dict[str, Any] | None:
        existing = self.get_monitor(monitor_id)
        if not existing:
            return None

        now = _utc_now_iso()
        fields = {
            "name": data.get("name", existing["name"]).strip(),
            "url": data.get("url", existing["url"]).strip(),
            "method": data.get("method", existing["method"]).upper(),
            "interval_sec": int(data.get("interval_sec", existing["interval_sec"])),
            "timeout_sec": float(data.get("timeout_sec", existing["timeout_sec"])),
            "latency_threshold_ms": float(
                data.get("latency_threshold_ms", existing["latency_threshold_ms"])
            ),
            "expected_status": int(
                data.get("expected_status", existing["expected_status"])
            ),
            "expected_keyword": (
                (data["expected_keyword"] or "").strip() or None
                if "expected_keyword" in data
                else existing["expected_keyword"]
            ),
            "enabled": (
                1 if data["enabled"] else 0
                if "enabled" in data
                else (1 if existing["enabled"] else 0)
            ),
            "updated_at": now,
        }
        with self._session() as conn:
            conn.execute(
                """
                UPDATE monitors
                SET name = ?, url = ?, method = ?, interval_sec = ?, timeout_sec = ?,
                    latency_threshold_ms = ?, expected_status = ?, expected_keyword = ?,
                    enabled = ?, updated_at = ?
                WHERE id = ?
                """,
                (
                    fields["name"],
                    fields["url"],
                    fields["method"],
                    fields["interval_sec"],
                    fields["timeout_sec"],
                    fields["latency_threshold_ms"],
                    fields["expected_status"],
                    fields["expected_keyword"],
                    fields["enabled"],
                    fields["updated_at"],
                    monitor_id,
                ),
            )
        return self.get_monitor(monitor_id)

    def delete_monitor(self, monitor_id: int) -> bool:
        with self._session() as conn:
            cur = conn.execute("DELETE FROM monitors WHERE id = ?", (monitor_id,))
            return cur.rowcount > 0

    def get_monitor(self, monitor_id: int) -> dict[str, Any] | None:
        with self._session() as conn:
            row = conn.execute(
                "SELECT * FROM monitors WHERE id = ?", (monitor_id,)
            ).fetchone()
            if not row:
                return None
            return self._serialize_monitor(conn, row)

    def list_monitors(self, enabled_only: bool = False) -> list[dict[str, Any]]:
        query = "SELECT * FROM monitors"
        if enabled_only:
            query += " WHERE enabled = 1"
        query += " ORDER BY id ASC"
        with self._session() as conn:
            rows = conn.execute(query).fetchall()
            return [self._serialize_monitor(conn, row) for row in rows]

    def _serialize_monitor(
        self, conn: sqlite3.Connection, row: sqlite3.Row
    ) -> dict[str, Any]:
        monitor = dict(row)
        monitor["enabled"] = bool(monitor["enabled"])
        monitor_id = monitor["id"]

        recent_rows = conn.execute(
            """
            SELECT id, checked_at, status, status_code, dns_ms, tcp_ms, tls_ms,
                   ttfb_ms, total_ms, content_bytes, ssl_days_left,
                   keyword_matched, error_message
            FROM check_results
            WHERE monitor_id = ?
            ORDER BY id DESC
            LIMIT 30
            """,
            (monitor_id,),
        ).fetchall()

        agg_row = conn.execute(
            """
            SELECT
                COUNT(*) AS total_checks,
                SUM(CASE WHEN status IN ('up', 'degraded') THEN 1 ELSE 0 END) AS up_checks,
                AVG(total_ms) AS avg_ms,
                MIN(total_ms) AS min_ms,
                MAX(total_ms) AS max_ms
            FROM check_results
            WHERE monitor_id = ?
            """,
            (monitor_id,),
        ).fetchone()

        lat_rows = conn.execute(
            """
            SELECT total_ms FROM check_results
            WHERE monitor_id = ?
            ORDER BY id DESC
            LIMIT 200
            """,
            (monitor_id,),
        ).fetchall()
        latencies = [float(r["total_ms"]) for r in lat_rows]

        latest = dict(recent_rows[0]) if recent_rows else None
        if latest and latest["keyword_matched"] is not None:
            latest["keyword_matched"] = bool(latest["keyword_matched"])

        total_checks = int(agg_row["total_checks"] or 0) if agg_row else 0
        up_checks = int(agg_row["up_checks"] or 0) if agg_row else 0
        uptime_pct = (
            round((up_checks / total_checks) * 100.0, 2) if total_checks > 0 else None
        )

        recent_strip = [
            {
                "status": r["status"],
                "total_ms": r["total_ms"],
                "checked_at": r["checked_at"],
                "status_code": r["status_code"],
            }
            for r in reversed(recent_rows)
        ]

        monitor["latest_check"] = latest
        monitor["current_status"] = latest["status"] if latest else "pending"
        monitor["stats"] = {
            "total_checks": total_checks,
            "uptime_pct": uptime_pct,
            "avg_ms": round(float(agg_row["avg_ms"]), 2)
            if agg_row and agg_row["avg_ms"] is not None
            else None,
            "min_ms": round(float(agg_row["min_ms"]), 2)
            if agg_row and agg_row["min_ms"] is not None
            else None,
            "max_ms": round(float(agg_row["max_ms"]), 2)
            if agg_row and agg_row["max_ms"] is not None
            else None,
            "p95_ms": _percentile(latencies, 95),
        }
        monitor["recent_strip"] = recent_strip
        return monitor

    def record_check(self, monitor_id: int, result: CheckResult) -> dict[str, Any]:
        kw_val: int | None = None
        if result.keyword_matched is not None:
            kw_val = 1 if result.keyword_matched else 0

        with self._session() as conn:
            cur = conn.execute(
                """
                INSERT INTO check_results (
                    monitor_id, checked_at, status, status_code,
                    dns_ms, tcp_ms, tls_ms, ttfb_ms, total_ms,
                    content_bytes, ssl_days_left, keyword_matched, error_message
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    monitor_id,
                    result.checked_at,
                    result.status,
                    result.status_code,
                    result.dns_ms,
                    result.tcp_ms,
                    result.tls_ms,
                    result.ttfb_ms,
                    result.total_ms,
                    result.content_bytes,
                    result.ssl_days_left,
                    kw_val,
                    result.error_message,
                ),
            )
            check_id = cur.lastrowid

            open_incident = conn.execute(
                """
                SELECT id FROM incidents
                WHERE monitor_id = ? AND status = 'open'
                ORDER BY id DESC LIMIT 1
                """,
                (monitor_id,),
            ).fetchone()

            if result.status == "down" and open_incident is None:
                conn.execute(
                    """
                    INSERT INTO incidents (monitor_id, started_at, resolved_at, status, cause)
                    VALUES (?, ?, NULL, 'open', ?)
                    """,
                    (monitor_id, result.checked_at, result.error_message or "Endpoint down"),
                )
            elif result.status in ("up", "degraded") and open_incident is not None:
                conn.execute(
                    """
                    UPDATE incidents
                    SET resolved_at = ?, status = 'resolved'
                    WHERE id = ?
                    """,
                    (result.checked_at, open_incident["id"]),
                )

            row = conn.execute(
                "SELECT * FROM check_results WHERE id = ?", (check_id,)
            ).fetchone()
            record = dict(row)
            if record["keyword_matched"] is not None:
                record["keyword_matched"] = bool(record["keyword_matched"])
            return record

    def get_history(self, monitor_id: int, limit: int = 100) -> dict[str, Any]:
        safe_limit = max(1, min(int(limit), 1000))
        with self._session() as conn:
            rows = conn.execute(
                """
                SELECT * FROM check_results
                WHERE monitor_id = ?
                ORDER BY id DESC
                LIMIT ?
                """,
                (monitor_id, safe_limit),
            ).fetchall()

        checks = []
        for row in reversed(rows):
            item = dict(row)
            if item["keyword_matched"] is not None:
                item["keyword_matched"] = bool(item["keyword_matched"])
            checks.append(item)

        latencies = [float(c["total_ms"]) for c in checks]
        up_count = sum(1 for c in checks if c["status"] in ("up", "degraded"))

        def _avg_phase(key: str) -> float | None:
            vals = [float(c[key]) for c in checks if c[key] is not None]
            return round(sum(vals) / len(vals), 2) if vals else None

        summary = {
            "count": len(checks),
            "uptime_pct": round((up_count / len(checks)) * 100.0, 2) if checks else None,
            "p50_ms": _percentile(latencies, 50),
            "p95_ms": _percentile(latencies, 95),
            "avg_ms": round(sum(latencies) / len(latencies), 2) if latencies else None,
            "phase_averages": {
                "dns_ms": _avg_phase("dns_ms"),
                "tcp_ms": _avg_phase("tcp_ms"),
                "tls_ms": _avg_phase("tls_ms"),
                "ttfb_ms": _avg_phase("ttfb_ms"),
            },
        }
        return {"checks": checks, "summary": summary}

    def list_incidents(self, limit: int = 50) -> list[dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 500))
        with self._session() as conn:
            rows = conn.execute(
                """
                SELECT i.*, m.name AS monitor_name, m.url AS monitor_url
                FROM incidents i
                JOIN monitors m ON m.id = i.monitor_id
                ORDER BY i.id DESC
                LIMIT ?
                """,
                (safe_limit,),
            ).fetchall()
            return [dict(r) for r in rows]

    def seed_sample_monitors(self) -> list[dict[str, Any]]:
        samples = [
            {
                "name": "Example Domain",
                "url": "https://example.com",
                "method": "GET",
                "interval_sec": 30,
                "timeout_sec": 10.0,
                "latency_threshold_ms": 1500.0,
                "expected_status": 200,
                "expected_keyword": "Example Domain",
            },
            {
                "name": "Python.org",
                "url": "https://www.python.org",
                "method": "GET",
                "interval_sec": 45,
                "timeout_sec": 10.0,
                "latency_threshold_ms": 1800.0,
                "expected_status": 200,
                "expected_keyword": "Python",
            },
            {
                "name": "HTTPBin Status 200",
                "url": "https://httpbin.org/status/200",
                "method": "GET",
                "interval_sec": 60,
                "timeout_sec": 10.0,
                "latency_threshold_ms": 2000.0,
                "expected_status": 200,
            },
        ]
        existing_urls = {m["url"] for m in self.list_monitors()}
        created = []
        for sample in samples:
            if sample["url"] not in existing_urls:
                created.append(self.create_monitor(sample))
        return created

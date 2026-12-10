"""Background scheduler for executing periodic and on-demand monitor checks."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable

from monitor.checker import CheckResult, check_website
from monitor.storage import MonitorStorage


class MonitorScheduler:
    """Schedules periodic website checks on a background thread pool."""

    def __init__(
        self,
        storage: MonitorStorage,
        checker: Callable[..., CheckResult] = check_website,
        max_workers: int = 8,
        tick_sec: float = 1.0,
    ) -> None:
        self.storage = storage
        self.checker = checker
        self.max_workers = max_workers
        self.tick_sec = tick_sec

        self._stop_event = threading.Event()
        self._thread: threading.Thread | None = None
        self._executor: ThreadPoolExecutor | None = None
        self._state_lock = threading.Lock()
        self._in_flight: set[int] = set()
        self._next_run: dict[int, float] = {}

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._executor = ThreadPoolExecutor(
            max_workers=self.max_workers, thread_name_prefix="pulsewatch-worker"
        )
        self._thread = threading.Thread(
            target=self._run_loop, name="pulsewatch-scheduler", daemon=True
        )
        self._thread.start()

    def stop(self, wait: bool = True) -> None:
        self._stop_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=5.0)
        if self._executor:
            self._executor.shutdown(wait=wait)
            self._executor = None

    def run_single(self, monitor: dict[str, Any]) -> dict[str, Any]:
        """Run a check immediately and persist the result."""
        monitor_id = int(monitor["id"])
        with self._state_lock:
            self._in_flight.add(monitor_id)
        try:
            result = self.checker(
                url=monitor["url"],
                method=monitor["method"],
                timeout_sec=float(monitor["timeout_sec"]),
                expected_status=int(monitor["expected_status"]),
                expected_keyword=monitor.get("expected_keyword"),
                latency_threshold_ms=float(monitor["latency_threshold_ms"]),
            )
            record = self.storage.record_check(monitor_id, result)
            with self._state_lock:
                self._next_run[monitor_id] = time.monotonic() + max(
                    5, int(monitor["interval_sec"])
                )
            return record
        finally:
            with self._state_lock:
                self._in_flight.discard(monitor_id)

    def trigger_all_async(self) -> int:
        """Queue immediate checks for all enabled monitors not currently running."""
        monitors = self.storage.list_monitors(enabled_only=True)
        queued = 0
        for monitor in monitors:
            if self._submit_if_idle(monitor):
                queued += 1
        return queued

    def reset_monitor_schedule(self, monitor_id: int) -> None:
        with self._state_lock:
            self._next_run[monitor_id] = 0.0

    def _submit_if_idle(self, monitor: dict[str, Any]) -> bool:
        if not self._executor or self._stop_event.is_set():
            return False
        monitor_id = int(monitor["id"])
        with self._state_lock:
            if monitor_id in self._in_flight:
                return False
            self._in_flight.add(monitor_id)
        self._executor.submit(self._safe_run, monitor)
        return True

    def _safe_run(self, monitor: dict[str, Any]) -> None:
        try:
            self.run_single(monitor)
        except Exception:
            monitor_id = int(monitor["id"])
            with self._state_lock:
                self._in_flight.discard(monitor_id)

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            now = time.monotonic()
            try:
                monitors = self.storage.list_monitors(enabled_only=True)
                active_ids = {int(m["id"]) for m in monitors}
                with self._state_lock:
                    stale_ids = [mid for mid in self._next_run if mid not in active_ids]
                    for mid in stale_ids:
                        del self._next_run[mid]

                for monitor in monitors:
                    mid = int(monitor["id"])
                    with self._state_lock:
                        due_at = self._next_run.get(mid, 0.0)
                    if now >= due_at:
                        self._submit_if_idle(monitor)
            except Exception:
                pass
            self._stop_event.wait(self.tick_sec)

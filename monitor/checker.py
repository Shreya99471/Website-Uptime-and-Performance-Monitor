"""HTTP/HTTPS uptime and phase-timing performance checker."""

from __future__ import annotations

import http.client
import socket
import ssl
import time
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from urllib.parse import urljoin, urlparse


@dataclass
class CheckResult:
    """Result of a single website uptime and performance probe."""

    status: str  # "up", "degraded", or "down"
    status_code: int | None
    dns_ms: float | None
    tcp_ms: float | None
    tls_ms: float | None
    ttfb_ms: float | None
    total_ms: float
    content_bytes: int
    ssl_days_left: int | None
    keyword_matched: bool | None
    error_message: str | None
    checked_at: str

    def to_dict(self) -> dict:
        return asdict(self)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _extract_ssl_days_left(cert: dict | None) -> int | None:
    if not cert:
        return None
    not_after = cert.get("notAfter")
    if not not_after:
        return None
    try:
        expiry = datetime.strptime(not_after, "%b %d %H:%M:%S %Y %Z").replace(
            tzinfo=timezone.utc
        )
        delta = expiry - datetime.now(timezone.utc)
        return delta.days
    except ValueError:
        return None


def _open_timed_connection(
    host: str, port: int, is_https: bool, timeout: float
) -> tuple[socket.socket, float, float, float | None, int | None]:
    """Resolve DNS, connect TCP, and optionally perform TLS handshake with timings."""
    t0 = time.perf_counter()
    addr_info = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    t_dns = time.perf_counter()
    dns_ms = round((t_dns - t0) * 1000.0, 2)

    last_err: OSError | None = None
    sock: socket.socket | None = None
    for family, socktype, proto, _, sockaddr in addr_info:
        candidate = socket.socket(family, socktype, proto)
        candidate.settimeout(timeout)
        try:
            candidate.connect(sockaddr)
            sock = candidate
            break
        except OSError as exc:
            candidate.close()
            last_err = exc

    if sock is None:
        raise last_err or OSError(f"Unable to connect to {host}:{port}")

    t_tcp = time.perf_counter()
    tcp_ms = round((t_tcp - t_dns) * 1000.0, 2)

    tls_ms: float | None = None
    ssl_days_left: int | None = None
    if is_https:
        context = ssl.create_default_context()
        try:
            tls_sock = context.wrap_socket(sock, server_hostname=host)
        except Exception:
            sock.close()
            raise
        t_tls = time.perf_counter()
        tls_ms = round((t_tls - t_tcp) * 1000.0, 2)
        ssl_days_left = _extract_ssl_days_left(tls_sock.getpeercert())
        sock = tls_sock

    return sock, dns_ms, tcp_ms, tls_ms, ssl_days_left


class _PreconnectedHTTPConnection(http.client.HTTPConnection):
    """HTTPConnection reusing an already connected and timed socket."""

    def __init__(self, host: str, port: int, sock: socket.socket, timeout: float):
        super().__init__(host, port=port, timeout=timeout)
        self.sock = sock

    def connect(self) -> None:
        return


def _single_hop_request(
    url: str,
    method: str,
    timeout: float,
    user_agent: str,
) -> tuple[int, dict[str, str], bytes, float, float, float | None, float, int | None]:
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError(f"Unsupported or invalid URL: {url}")

    is_https = parsed.scheme == "https"
    host = parsed.hostname
    port = parsed.port or (443 if is_https else 80)
    path = parsed.path or "/"
    if parsed.query:
        path = f"{path}?{parsed.query}"

    sock, dns_ms, tcp_ms, tls_ms, ssl_days_left = _open_timed_connection(
        host, port, is_https, timeout
    )
    conn = _PreconnectedHTTPConnection(host, port, sock, timeout)
    try:
        headers = {
            "Host": parsed.netloc,
            "User-Agent": user_agent,
            "Accept": "*/*",
            "Connection": "close",
        }
        t_req_start = time.perf_counter()
        conn.request(method, path, headers=headers)
        resp = conn.getresponse()
        t_first_byte = time.perf_counter()
        ttfb_ms = round((t_first_byte - t_req_start) * 1000.0, 2)
        body = resp.read() if method != "HEAD" else b""
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return (
            resp.status,
            resp_headers,
            body,
            dns_ms,
            tcp_ms,
            tls_ms,
            ttfb_ms,
            ssl_days_left,
        )
    finally:
        conn.close()


def check_website(
    url: str,
    method: str = "GET",
    timeout_sec: float = 10.0,
    expected_status: int = 200,
    expected_keyword: str | None = None,
    latency_threshold_ms: float = 1500.0,
    max_redirects: int = 5,
    user_agent: str = "SiteBeacon-UptimeMonitor/1.0",
) -> CheckResult:
    """Perform an uptime & performance check against an HTTP(S) endpoint."""
    checked_at = _utc_now_iso()
    overall_start = time.perf_counter()
    current_url = url.strip()
    req_method = method.upper() if method else "GET"

    total_dns = 0.0
    total_tcp = 0.0
    total_tls = 0.0
    has_tls = False
    ssl_days_left: int | None = None

    try:
        for _ in range(max_redirects + 1):
            (
                status_code,
                resp_headers,
                body,
                dns_ms,
                tcp_ms,
                tls_ms,
                ttfb_ms,
                hop_ssl_days,
            ) = _single_hop_request(current_url, req_method, timeout_sec, user_agent)

            total_dns += dns_ms
            total_tcp += tcp_ms
            if tls_ms is not None:
                has_tls = True
                total_tls += tls_ms
            if hop_ssl_days is not None:
                ssl_days_left = hop_ssl_days

            if status_code in (301, 302, 303, 307, 308) and "location" in resp_headers:
                current_url = urljoin(current_url, resp_headers["location"])
                if status_code == 303 and req_method != "HEAD":
                    req_method = "GET"
                continue

            total_ms = round((time.perf_counter() - overall_start) * 1000.0, 2)
            keyword_matched: bool | None = None
            error_message: str | None = None

            if expected_keyword:
                text = body.decode("utf-8", errors="replace")
                keyword_matched = expected_keyword in text
                if not keyword_matched:
                    error_message = f"Expected keyword '{expected_keyword}' not found"

            status_ok = status_code == expected_status
            if not status_ok and error_message is None:
                error_message = (
                    f"Unexpected HTTP {status_code} (expected {expected_status})"
                )

            if not status_ok or keyword_matched is False:
                health = "down"
            elif total_ms > latency_threshold_ms:
                health = "degraded"
                error_message = (
                    f"Slow response: {total_ms:.0f} ms > {latency_threshold_ms:.0f} ms"
                )
            else:
                health = "up"

            return CheckResult(
                status=health,
                status_code=status_code,
                dns_ms=round(total_dns, 2),
                tcp_ms=round(total_tcp, 2),
                tls_ms=round(total_tls, 2) if has_tls else None,
                ttfb_ms=ttfb_ms,
                total_ms=total_ms,
                content_bytes=len(body),
                ssl_days_left=ssl_days_left,
                keyword_matched=keyword_matched,
                error_message=error_message,
                checked_at=checked_at,
            )

        total_ms = round((time.perf_counter() - overall_start) * 1000.0, 2)
        return CheckResult(
            status="down",
            status_code=None,
            dns_ms=round(total_dns, 2) if total_dns else None,
            tcp_ms=round(total_tcp, 2) if total_tcp else None,
            tls_ms=round(total_tls, 2) if has_tls else None,
            ttfb_ms=None,
            total_ms=total_ms,
            content_bytes=0,
            ssl_days_left=ssl_days_left,
            keyword_matched=None,
            error_message=f"Exceeded maximum redirects ({max_redirects})",
            checked_at=checked_at,
        )
    except Exception as exc:
        total_ms = round((time.perf_counter() - overall_start) * 1000.0, 2)
        return CheckResult(
            status="down",
            status_code=None,
            dns_ms=round(total_dns, 2) if total_dns else None,
            tcp_ms=round(total_tcp, 2) if total_tcp else None,
            tls_ms=round(total_tls, 2) if has_tls else None,
            ttfb_ms=None,
            total_ms=total_ms,
            content_bytes=0,
            ssl_days_left=ssl_days_left,
            keyword_matched=None,
            error_message=str(exc) or exc.__class__.__name__,
            checked_at=checked_at,
        )

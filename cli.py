"""Command-line interface for running one-off or continuous website checks."""

from __future__ import annotations

import argparse
import json
import sys

from monitor.checker import check_website


def main() -> int:
    parser = argparse.ArgumentParser(
        description="PulseWatch CLI — Probe website uptime and phase latency"
    )
    parser.add_argument("url", help="Target URL to check (e.g. https://example.com)")
    parser.add_argument("--method", choices=["GET", "HEAD"], default="GET")
    parser.add_argument("--timeout", type=float, default=10.0, help="Timeout in seconds")
    parser.add_argument("--expected-status", type=int, default=200)
    parser.add_argument("--keyword", default=None, help="Optional body substring to verify")
    parser.add_argument(
        "--threshold-ms",
        type=float,
        default=1500.0,
        help="Latency threshold in ms before marking as degraded",
    )
    parser.add_argument("--json", action="store_true", help="Output raw JSON")
    args = parser.parse_args()

    url = args.url if args.url.startswith(("http://", "https://")) else f"https://{args.url}"
    result = check_website(
        url=url,
        method=args.method,
        timeout_sec=args.timeout,
        expected_status=args.expected_status,
        expected_keyword=args.keyword,
        latency_threshold_ms=args.threshold_ms,
    )

    if args.json:
        print(json.dumps(result.to_dict(), indent=2))
    else:
        print(f"URL:            {url}")
        print(f"Status:         {result.status.upper()} (HTTP {result.status_code or 'N/A'})")
        print(f"Total Latency:  {result.total_ms:.2f} ms")
        print(f"  DNS Lookup:   {result.dns_ms if result.dns_ms is not None else 'N/A'} ms")
        print(f"  TCP Connect:  {result.tcp_ms if result.tcp_ms is not None else 'N/A'} ms")
        print(f"  TLS Handshake:{result.tls_ms if result.tls_ms is not None else 'N/A'} ms")
        print(f"  TTFB:         {result.ttfb_ms if result.ttfb_ms is not None else 'N/A'} ms")
        print(f"Payload Size:   {result.content_bytes} bytes")
        if result.ssl_days_left is not None:
            print(f"SSL Expires In: {result.ssl_days_left} days")
        if result.error_message:
            print(f"Note/Error:     {result.error_message}")

    return 0 if result.status in ("up", "degraded") else 1


if __name__ == "__main__":
    sys.exit(main())

# SiteBeacon — Website Uptime & Performance Monitor

A lightweight, self-hosted website uptime and phase-latency monitoring dashboard built with Python 3.12, Flask, SQLite, and vanilla HTML/CSS/JS, configured for Visual Studio Code.

## Live Demo
https://sitebeacon-mnpk.onrender.com

## Features

- **Phase-by-Phase Timing**: Measures DNS lookup, TCP connect, TLS handshake, Time to First Byte (TTFB), and total response duration.
- **TLS Certificate Expiry Tracking**: Extracts HTTPS certificate expiration days remaining.
- **Health Classification**: Marks endpoints as `up`, `degraded` (exceeds latency threshold), or `down` (HTTP mismatch, keyword mismatch, timeout, or connection error).
- **Incident Tracking**: Automatically opens outage incidents on `down` transitions and resolves them when the endpoint recovers.
- **Interactive Dashboard**: Live KPI cards, health distribution donut chart, latency comparison bar chart, global response trend chart, 30-check heartbeat strips, Canvas phase-breakdown chart, check history table, and CSV/JSON export.
- **CLI Probe Tool**: Run one-off diagnostics from the terminal with `cli.py`.

## Running in VS Code

1. Open the `uptime-monitor` folder in VS Code (`code .`).
2. Press **F5** (or open the **Run and Debug** sidebar) and choose:
   - **Run Web Dashboard (SiteBeacon)** — starts the server at `http://127.0.0.1:5050`
   - **Run Web Dashboard (with Sample Sites)** — starts with sample monitors preloaded
   - **Run Unit Tests** — runs the `unittest` suite
3. Or run from the VS Code integrated terminal:

```powershell
python app.py --host 127.0.0.1 --port 5050
```

## CLI Usage

```powershell
python cli.py https://example.com --keyword "Example Domain"
python cli.py https://example.com --json
```

## Running Tests

```powershell
python -m unittest discover -s tests -v
```

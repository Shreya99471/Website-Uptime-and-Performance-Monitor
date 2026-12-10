const state = {
  monitors: [],
  incidents: [],
  filter: "all",
  search: "",
  selectedId: null,
  historyChecks: [],
  countdown: 10,
  autoRefresh: true,
};

const el = (id) => document.getElementById(id);

function themeVar(name, fallback) {
  const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return val || fallback;
}

function showToast(message) {
  const toast = el("toast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => toast.classList.add("hidden"), 3200);
}

async function api(path, options = {}) {
  const resp = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `Request failed (${resp.status})`);
  }
  return data;
}

function fmtMs(val) {
  if (val === null || val === undefined) return "--";
  return `${Number(val).toFixed(1)} ms`;
}

function fmtBytes(bytes) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function effectiveStatus(monitor) {
  if (!monitor.enabled) return "paused";
  return monitor.current_status || "pending";
}

function renderKpis() {
  const active = state.monitors.filter((m) => m.enabled);
  const up = active.filter((m) => m.current_status === "up").length;
  const degraded = active.filter((m) => m.current_status === "degraded").length;
  const down = active.filter((m) => m.current_status === "down").length;

  const uptimes = state.monitors
    .map((m) => m.stats?.uptime_pct)
    .filter((v) => v !== null && v !== undefined);
  const overallUptime = uptimes.length
    ? (uptimes.reduce((a, b) => a + b, 0) / uptimes.length).toFixed(2)
    : "--";

  const latencies = state.monitors
    .map((m) => m.stats?.avg_ms)
    .filter((v) => v !== null && v !== undefined);
  const avgLat = latencies.length
    ? (latencies.reduce((a, b) => a + b, 0) / latencies.length).toFixed(1)
    : "--";

  const openIncidents = state.incidents.filter((i) => i.status === "open").length;

  el("kpiUptime").textContent = `${overallUptime}%`;
  el("kpiHealth").textContent = `${up} / ${active.length}`;
  el("kpiHealthSub").textContent = `${up} up · ${degraded} degraded · ${down} down`;
  el("kpiLatency").textContent = avgLat === "--" ? "-- ms" : `${avgLat} ms`;
  el("kpiIncidents").textContent = String(openIncidents);
  el("kpiIncidentsSub").textContent = openIncidents
    ? "Attention needed"
    : "All systems operational";
}

function renderHealthDonut() {
  const wrap = el("healthDonutWrap");
  const legend = el("healthDonutLegend");

  const counts = {
    up: state.monitors.filter((m) => effectiveStatus(m) === "up").length,
    degraded: state.monitors.filter((m) => effectiveStatus(m) === "degraded").length,
    down: state.monitors.filter((m) => effectiveStatus(m) === "down").length,
    other: state.monitors.filter((m) => {
      const s = effectiveStatus(m);
      return s === "paused" || s === "pending";
    }).length,
  };

  const total = state.monitors.length;
  const segments = [
    { key: "up", label: "Up", count: counts.up, color: themeVar("--up", "#22c55e") },
    { key: "degraded", label: "Degraded", count: counts.degraded, color: themeVar("--degraded", "#f59e0b") },
    { key: "down", label: "Down", count: counts.down, color: themeVar("--down", "#ef4444") },
    { key: "other", label: "Paused / New", count: counts.other, color: themeVar("--paused", "#64748b") },
  ];

  const r = 52;
  const c = 2 * Math.PI * r;
  let offset = 0;

  let arcs = `<circle cx="73" cy="73" r="${r}" fill="none" stroke="${themeVar("--border", "#243047")}" stroke-width="18" />`;
  if (total > 0) {
    arcs = segments
      .filter((s) => s.count > 0)
      .map((s) => {
        const dash = (s.count / total) * c;
        const svgArc = `<circle cx="73" cy="73" r="${r}" fill="none" stroke="${s.color}" stroke-width="18" stroke-dasharray="${dash} ${c - dash}" stroke-dashoffset="${-offset}" transform="rotate(-90 73 73)" />`;
        offset += dash;
        return svgArc;
      })
      .join("");
  }

  const healthyPct = total > 0 ? Math.round((counts.up / total) * 100) : 0;
  wrap.innerHTML = `
    <svg viewBox="0 0 146 146" width="146" height="146" aria-label="Health distribution donut chart">
      ${arcs}
      <text x="73" y="69" text-anchor="middle" fill="${themeVar("--text", "#e6edf7")}" font-size="22" font-weight="700">${total ? `${healthyPct}%` : "--"}</text>
      <text x="73" y="88" text-anchor="middle" fill="${themeVar("--muted", "#8ea0bd")}" font-size="11">${total} total</text>
    </svg>
  `;

  legend.innerHTML = segments
    .map(
      (s) => `
      <div class="donut-legend-row">
        <span class="donut-legend-label">
          <i class="dot" style="background:${s.color}; border-radius:50%;"></i>
          ${s.label}
        </span>
        <span class="donut-legend-val">${s.count}</span>
      </div>
    `
    )
    .join("");
}

function drawComparisonChart() {
  const canvas = el("comparisonChart");
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = canvas.clientWidth || 380;
  const cssHeight = 190;

  canvas.width = cssWidth * dpr;
  canvas.height = cssHeight * dpr;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const items = state.monitors
    .filter((m) => m.stats && m.stats.avg_ms !== null)
    .slice(0, 8);

  const muted = themeVar("--muted", "#8ea0bd");
  const gridColor = "rgba(142, 160, 189, 0.16)";

  if (!items.length) {
    ctx.fillStyle = muted;
    ctx.font = "12.5px Inter, system-ui, sans-serif";
    ctx.fillText("Run checks to compare endpoint latencies.", 16, 95);
    canvas._bars = [];
    return;
  }

  const pad = { top: 14, right: 12, bottom: 32, left: 42 };
  const plotW = cssWidth - pad.left - pad.right;
  const plotH = cssHeight - pad.top - pad.bottom;

  const maxMs = Math.max(
    50,
    ...items.map((m) => Math.max(Number(m.stats.avg_ms || 0), Number(m.stats.p95_ms || 0)))
  );
  const yScale = (val) => pad.top + plotH - (val / maxMs) * plotH;

  ctx.strokeStyle = gridColor;
  ctx.fillStyle = muted;
  ctx.font = "10.5px Inter, system-ui, sans-serif";

  for (let i = 0; i <= 3; i++) {
    const val = (maxMs / 3) * i;
    const y = yScale(val);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(cssWidth - pad.right, y);
    ctx.stroke();
    ctx.fillText(`${Math.round(val)}`, 4, y + 3);
  }

  const slotW = plotW / items.length;
  const groupW = Math.min(36, slotW * 0.72);
  const barW = Math.max(4, (groupW - 4) / 2);

  canvas._bars = [];
  items.forEach((m, idx) => {
    const avg = Number(m.stats.avg_ms || 0);
    const p95 = Number(m.stats.p95_ms || avg);
    const gx = pad.left + idx * slotW + (slotW - groupW) / 2;

    const avgY = yScale(avg);
    ctx.fillStyle = "#38bdf8";
    ctx.fillRect(gx, avgY, barW, pad.top + plotH - avgY);

    const p95Y = yScale(p95);
    ctx.fillStyle = "#a855f7";
    ctx.fillRect(gx + barW + 4, p95Y, barW, pad.top + plotH - p95Y);

    const label = m.name.length > 9 ? `${m.name.slice(0, 8)}…` : m.name;
    ctx.fillStyle = muted;
    ctx.textAlign = "center";
    ctx.fillText(label, gx + groupW / 2, cssHeight - 10);
    ctx.textAlign = "left";

    canvas._bars.push({ x: gx, w: groupW, monitor: m });
  });
}

function drawGlobalTrendChart() {
  const canvas = el("globalTrendChart");
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = canvas.clientWidth || 380;
  const cssHeight = 190;

  canvas.width = cssWidth * dpr;
  canvas.height = cssHeight * dpr;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const muted = themeVar("--muted", "#8ea0bd");
  const accent = themeVar("--accent", "#38bdf8");

  const points = [];
  for (const m of state.monitors) {
    for (const b of m.recent_strip || []) {
      points.push({
        monitorName: m.name,
        checked_at: b.checked_at,
        status: b.status,
        total_ms: Number(b.total_ms || 0),
        status_code: b.status_code,
      });
    }
  }
  points.sort((a, b) => a.checked_at.localeCompare(b.checked_at));
  const recent = points.slice(-40);

  if (!recent.length) {
    ctx.fillStyle = muted;
    ctx.font = "12.5px Inter, system-ui, sans-serif";
    ctx.fillText("No check probes yet. Click 'Check All' to plot trend.", 16, 95);
    canvas._points = [];
    return;
  }

  const pad = { top: 14, right: 12, bottom: 24, left: 42 };
  const plotW = cssWidth - pad.left - pad.right;
  const plotH = cssHeight - pad.top - pad.bottom;

  const maxMs = Math.max(50, ...recent.map((p) => p.total_ms));
  const yScale = (val) => pad.top + plotH - (val / maxMs) * plotH;
  const xScale = (idx) =>
    recent.length === 1
      ? pad.left + plotW / 2
      : pad.left + (idx / (recent.length - 1)) * plotW;

  ctx.strokeStyle = "rgba(142, 160, 189, 0.16)";
  ctx.fillStyle = muted;
  ctx.font = "10.5px Inter, system-ui, sans-serif";

  for (let i = 0; i <= 3; i++) {
    const val = (maxMs / 3) * i;
    const y = yScale(val);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(cssWidth - pad.right, y);
    ctx.stroke();
    ctx.fillText(`${Math.round(val)}`, 4, y + 3);
  }

  const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
  grad.addColorStop(0, "rgba(56, 189, 248, 0.30)");
  grad.addColorStop(1, "rgba(56, 189, 248, 0.02)");

  ctx.beginPath();
  recent.forEach((p, idx) => {
    const x = xScale(idx);
    const y = yScale(p.total_ms);
    if (idx === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.stroke();

  if (recent.length > 1) {
    ctx.lineTo(xScale(recent.length - 1), pad.top + plotH);
    ctx.lineTo(xScale(0), pad.top + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }

  const statusColor = {
    up: themeVar("--up", "#22c55e"),
    degraded: themeVar("--degraded", "#f59e0b"),
    down: themeVar("--down", "#ef4444"),
  };

  canvas._points = [];
  recent.forEach((p, idx) => {
    const x = xScale(idx);
    const y = yScale(p.total_ms);
    ctx.beginPath();
    ctx.arc(x, y, 3.2, 0, Math.PI * 2);
    ctx.fillStyle = statusColor[p.status] || accent;
    ctx.fill();
    canvas._points.push({ x, y, point: p });
  });
}

function renderOverviewCharts() {
  renderHealthDonut();
  drawComparisonChart();
  drawGlobalTrendChart();
}

function renderMonitors() {
  const container = el("monitorsList");
  const query = state.search.trim().toLowerCase();

  const filtered = state.monitors.filter((m) => {
    const status = effectiveStatus(m);
    if (state.filter !== "all" && status !== state.filter) return false;
    if (query) {
      const hay = `${m.name} ${m.url}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  el("monitorCountBadge").textContent = String(filtered.length);

  if (!filtered.length) {
    container.innerHTML = `
      <div class="empty-state">
        <p>${
          state.monitors.length
            ? "No monitors match the current filter."
            : "No monitors configured yet. Click '+ Add Monitor' or 'Load Samples' to start tracking."
        }</p>
      </div>
    `;
    return;
  }

  container.innerHTML = filtered
    .map((m) => {
      const status = effectiveStatus(m);
      const latest = m.latest_check;
      const sslDays = latest?.ssl_days_left;
      let sslChip = "";
      if (sslDays !== null && sslDays !== undefined) {
        const cls = sslDays <= 7 ? "crit" : sslDays <= 30 ? "warn" : "ok";
        sslChip = `<span class="meta-chip ssl-chip ${cls}">SSL ${sslDays}d</span>`;
      }

      const beats = [];
      const strip = m.recent_strip || [];
      const pad = Math.max(0, 30 - strip.length);
      for (let i = 0; i < pad; i++) {
        beats.push(`<span class="beat" title="No data"></span>`);
      }
      for (const b of strip) {
        const tip = `${b.checked_at} · ${b.status.toUpperCase()} · ${b.total_ms} ms (HTTP ${b.status_code ?? "N/A"})`;
        beats.push(`<span class="beat ${b.status}" title="${escapeHtml(tip)}"></span>`);
      }

      const selectedClass = state.selectedId === m.id ? "selected" : "";
      const toggleLabel = m.enabled ? "Pause" : "Resume";
      const errBanner = latest?.error_message
        ? `<div class="monitor-url" style="color: var(--degraded); margin-top:4px;">${escapeHtml(latest.error_message)}</div>`
        : "";

      return `
        <article class="monitor-card ${selectedClass}" data-id="${m.id}">
          <div class="monitor-top">
            <div class="monitor-identity">
              <span class="status-dot ${status}" title="${status}"></span>
              <div>
                <div class="monitor-name">
                  <span>${escapeHtml(m.name)}</span>
                  <span class="meta-chip">${escapeHtml(m.method)} · ${m.interval_sec}s</span>
                  ${sslChip}
                  ${!m.enabled ? '<span class="meta-chip">Paused</span>' : ""}
                </div>
                <div class="monitor-url">${escapeHtml(m.url)}</div>
                ${errBanner}
              </div>
            </div>
            <div class="monitor-metrics">
              <div class="metric-pair">
                <span>Latest</span>
                <strong>${latest ? fmtMs(latest.total_ms) : "--"}</strong>
              </div>
              <div class="metric-pair">
                <span>p95</span>
                <strong>${m.stats?.p95_ms != null ? fmtMs(m.stats.p95_ms) : "--"}</strong>
              </div>
              <div class="metric-pair">
                <span>Uptime</span>
                <strong>${m.stats?.uptime_pct != null ? `${m.stats.uptime_pct}%` : "--"}</strong>
              </div>
            </div>
          </div>

          <div class="monitor-bottom">
            <div class="heartbeat-strip">${beats.join("")}</div>
            <div class="monitor-actions">
              <button class="btn btn-secondary btn-sm" data-action="inspect" data-id="${m.id}">Details</button>
              <button class="btn btn-ghost btn-sm" data-action="check" data-id="${m.id}">Check</button>
              <button class="btn btn-ghost btn-sm" data-action="toggle" data-id="${m.id}">${toggleLabel}</button>
              <button class="btn btn-ghost btn-sm" data-action="edit" data-id="${m.id}">Edit</button>
              <button class="btn btn-ghost btn-sm btn-danger" data-action="delete" data-id="${m.id}">Delete</button>
            </div>
          </div>
        </article>
      `;
    })
    .join("");
}

function renderIncidents() {
  const container = el("incidentsList");
  el("incidentCountBadge").textContent = String(state.incidents.length);

  if (!state.incidents.length) {
    container.innerHTML = `<div class="empty-state"><p>No outages recorded.</p></div>`;
    return;
  }

  container.innerHTML = state.incidents
    .map((inc) => {
      const resolved = inc.status === "resolved";
      return `
        <div class="incident-item ${resolved ? "resolved" : ""}">
          <div class="incident-head">
            <span>${escapeHtml(inc.monitor_name)}</span>
            <span class="status-pill ${resolved ? "up" : "down"}">${inc.status}</span>
          </div>
          <div class="incident-cause">${escapeHtml(inc.cause || "Outage detected")}</div>
          <div class="incident-time">
            Started: ${escapeHtml(inc.started_at)}
            ${inc.resolved_at ? `<br>Resolved: ${escapeHtml(inc.resolved_at)}` : ""}
          </div>
        </div>
      `;
    })
    .join("");
}

function renderUptimeGauge(uptimePct) {
  const wrap = el("inspGaugeWrap");
  const pct = uptimePct === null || uptimePct === undefined ? 0 : Number(uptimePct);
  const r = 24;
  const c = 2 * Math.PI * r;
  const fill = (Math.max(0, Math.min(100, pct)) / 100) * c;
  const color =
    uptimePct === null || uptimePct === undefined
      ? themeVar("--paused", "#64748b")
      : pct >= 99
      ? themeVar("--up", "#22c55e")
      : pct >= 90
      ? themeVar("--degraded", "#f59e0b")
      : themeVar("--down", "#ef4444");

  wrap.innerHTML = `
    <svg viewBox="0 0 62 62" width="62" height="62">
      <circle cx="31" cy="31" r="${r}" fill="none" stroke="${themeVar("--border", "#243047")}" stroke-width="6" />
      <circle cx="31" cy="31" r="${r}" fill="none" stroke="${color}" stroke-width="6"
        stroke-dasharray="${fill} ${c - fill}" stroke-linecap="round" transform="rotate(-90 31 31)" />
      <text x="31" y="35" text-anchor="middle" fill="${themeVar("--text", "#e6edf7")}" font-size="11.5" font-weight="700">
        ${uptimePct != null ? `${Math.round(pct)}%` : "--"}
      </text>
    </svg>
  `;
}

function renderPhaseProportion(phaseAverages) {
  const bar = el("phaseProportionBar");
  const labels = el("phaseShareLabels");
  const pa = phaseAverages || {};
  const phases = [
    { key: "DNS", val: Number(pa.dns_ms || 0), color: "#38bdf8" },
    { key: "TCP", val: Number(pa.tcp_ms || 0), color: "#818cf8" },
    { key: "TLS", val: Number(pa.tls_ms || 0), color: "#c084fc" },
    { key: "TTFB", val: Number(pa.ttfb_ms || 0), color: "#34d399" },
  ];
  const sum = phases.reduce((acc, p) => acc + p.val, 0);

  if (sum <= 0) {
    bar.innerHTML = "";
    labels.innerHTML = `<span>No timing breakdown yet</span>`;
    return;
  }

  bar.innerHTML = phases
    .filter((p) => p.val > 0)
    .map((p) => {
      const pct = (p.val / sum) * 100;
      return `<div class="phase-seg" style="width:${pct.toFixed(2)}%;background:${p.color};" title="${p.key}: ${p.val.toFixed(1)} ms (${pct.toFixed(1)}%)"></div>`;
    })
    .join("");

  labels.innerHTML = phases
    .map((p) => {
      const pct = ((p.val / sum) * 100).toFixed(0);
      return `<span><i class="dot" style="background:${p.color};"></i>${p.key}: ${p.val.toFixed(1)} ms (${pct}%)</span>`;
    })
    .join("");
}

function drawLatencyChart(checks) {
  const canvas = el("latencyChart");
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const cssWidth = canvas.clientWidth || 900;
  const cssHeight = 240;

  canvas.width = cssWidth * dpr;
  canvas.height = cssHeight * dpr;
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssWidth, cssHeight);

  const muted = themeVar("--muted", "#8ea0bd");
  const textCol = themeVar("--text", "#e6edf7");

  if (!checks.length) {
    ctx.fillStyle = muted;
    ctx.font = "13px Inter, system-ui, sans-serif";
    ctx.fillText("No check history yet. Run 'Check Now' to collect timing phases.", 20, 120);
    return;
  }

  const pad = { top: 18, right: 16, bottom: 26, left: 48 };
  const plotW = cssWidth - pad.left - pad.right;
  const plotH = cssHeight - pad.top - pad.bottom;

  const maxTotal = Math.max(
    50,
    ...checks.map((c) => Number(c.total_ms || 0))
  );
  const yScale = (val) => pad.top + plotH - (val / maxTotal) * plotH;

  ctx.strokeStyle = "rgba(142, 160, 189, 0.16)";
  ctx.lineWidth = 1;
  ctx.fillStyle = muted;
  ctx.font = "11px Inter, system-ui, sans-serif";

  for (let i = 0; i <= 4; i++) {
    const val = (maxTotal / 4) * i;
    const y = yScale(val);
    ctx.beginPath();
    ctx.moveTo(pad.left, y);
    ctx.lineTo(cssWidth - pad.right, y);
    ctx.stroke();
    ctx.fillText(`${Math.round(val)}`, 6, y + 4);
  }

  const slotW = plotW / checks.length;
  const barW = Math.max(3, Math.min(22, slotW * 0.65));

  canvas._bars = [];
  checks.forEach((c, idx) => {
    const x = pad.left + idx * slotW + (slotW - barW) / 2;
    const phases = [
      { val: Number(c.dns_ms || 0), color: "#38bdf8" },
      { val: Number(c.tcp_ms || 0), color: "#818cf8" },
      { val: Number(c.tls_ms || 0), color: "#c084fc" },
      { val: Number(c.ttfb_ms || 0), color: "#34d399" },
    ];

    let acc = 0;
    for (const p of phases) {
      if (p.val <= 0) continue;
      const yTop = yScale(acc + p.val);
      const yBot = yScale(acc);
      ctx.fillStyle = p.color;
      ctx.fillRect(x, yTop, barW, Math.max(1, yBot - yTop));
      acc += p.val;
    }

    if (c.status === "down") {
      ctx.fillStyle = "rgba(239, 68, 68, 0.35)";
      ctx.fillRect(x, pad.top, barW, plotH);
    }

    canvas._bars.push({ x, w: Math.max(barW, slotW), check: c });
  });

  ctx.strokeStyle = textCol;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  checks.forEach((c, idx) => {
    const cx = pad.left + idx * slotW + slotW / 2;
    const cy = yScale(Number(c.total_ms || 0));
    if (idx === 0) ctx.moveTo(cx, cy);
    else ctx.lineTo(cx, cy);
  });
  ctx.stroke();
}

async function openInspector(monitorId) {
  state.selectedId = monitorId;
  renderMonitors();

  try {
    const data = await api(`/api/monitors/${monitorId}/history?limit=60`);
    const { monitor, checks, summary } = data;
    state.historyChecks = checks;

    el("inspectorPanel").classList.remove("hidden");
    el("inspectorTitle").textContent = monitor.name;
    el("inspectorUrl").textContent = monitor.url;
    el("inspectorUrl").href = monitor.url;

    const pill = el("inspectorStatusPill");
    const st = effectiveStatus(monitor);
    pill.textContent = st;
    pill.className = `status-pill ${st}`;

    el("exportCsvLink").href = `/api/monitors/${monitorId}/export?format=csv`;
    el("exportJsonLink").href = `/api/monitors/${monitorId}/export?format=json`;

    el("inspUptime").textContent =
      summary.uptime_pct != null ? `${summary.uptime_pct}%` : "--%";
    el("inspP50").textContent = fmtMs(summary.p50_ms);
    el("inspP95").textContent = fmtMs(summary.p95_ms);

    const pa = summary.phase_averages || {};
    el("inspPhases").textContent = `${pa.dns_ms ?? "--"} / ${pa.tcp_ms ?? "--"} / ${pa.tls_ms ?? "--"} / ${pa.ttfb_ms ?? "--"} ms`;

    renderUptimeGauge(summary.uptime_pct);
    renderPhaseProportion(pa);
    drawLatencyChart(checks);

    const tbody = el("historyTableBody");
    const reversed = [...checks].reverse();
    tbody.innerHTML = reversed.length
      ? reversed
          .slice(0, 25)
          .map(
            (c) => `
          <tr>
            <td>${escapeHtml(c.checked_at)}</td>
            <td><span class="status-pill ${c.status}">${c.status}</span></td>
            <td>${c.status_code ?? "--"}</td>
            <td>${fmtMs(c.dns_ms)}</td>
            <td>${fmtMs(c.tcp_ms)}</td>
            <td>${fmtMs(c.tls_ms)}</td>
            <td>${fmtMs(c.ttfb_ms)}</td>
            <td><strong>${fmtMs(c.total_ms)}</strong></td>
            <td>${fmtBytes(c.content_bytes)}</td>
            <td>${escapeHtml(c.error_message || "OK")}</td>
          </tr>`
          )
          .join("")
      : `<tr><td colspan="10">No checks recorded yet.</td></tr>`;
  } catch (err) {
    showToast(err.message);
  }
}

async function refreshAll() {
  try {
    const [monRes, incRes] = await Promise.all([
      api("/api/monitors"),
      api("/api/incidents?limit=30"),
    ]);
    state.monitors = monRes.monitors || [];
    state.incidents = incRes.incidents || [];
    renderKpis();
    renderOverviewCharts();
    renderMonitors();
    renderIncidents();
    if (state.selectedId) {
      const exists = state.monitors.some((m) => m.id === state.selectedId);
      if (exists) {
        await openInspector(state.selectedId);
      } else {
        state.selectedId = null;
        el("inspectorPanel").classList.add("hidden");
      }
    }
  } catch (err) {
    showToast(err.message);
  }
}

function openModal(monitor = null) {
  el("formError").classList.add("hidden");
  if (monitor) {
    el("modalHeading").textContent = "Edit Website Monitor";
    el("editMonitorId").value = monitor.id;
    el("fieldName").value = monitor.name;
    el("fieldUrl").value = monitor.url;
    el("fieldMethod").value = monitor.method;
    el("fieldInterval").value = monitor.interval_sec;
    el("fieldTimeout").value = monitor.timeout_sec;
    el("fieldThreshold").value = monitor.latency_threshold_ms;
    el("fieldExpectedStatus").value = monitor.expected_status;
    el("fieldKeyword").value = monitor.expected_keyword || "";
    el("fieldRunNow").checked = false;
  } else {
    el("modalHeading").textContent = "Add Website Monitor";
    el("monitorForm").reset();
    el("editMonitorId").value = "";
    el("fieldInterval").value = 30;
    el("fieldTimeout").value = 10;
    el("fieldThreshold").value = 1500;
    el("fieldExpectedStatus").value = 200;
    el("fieldRunNow").checked = true;
  }
  el("monitorModal").classList.remove("hidden");
}

function closeModal() {
  el("monitorModal").classList.add("hidden");
}

function wireEvents() {
  el("addMonitorBtn").addEventListener("click", () => openModal(null));
  el("closeModalBtn").addEventListener("click", closeModal);
  el("cancelModalBtn").addEventListener("click", closeModal);

  el("themeToggleBtn").addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.getAttribute("data-theme") === "dark" ? "light" : "dark";
    html.setAttribute("data-theme", next);
    renderOverviewCharts();
    if (!el("inspectorPanel").classList.contains("hidden")) {
      drawLatencyChart(state.historyChecks);
    }
  });

  el("autoRefreshToggle").addEventListener("change", (e) => {
    state.autoRefresh = e.target.checked;
    el("refreshCountdown").textContent = state.autoRefresh ? `${state.countdown}s` : "Off";
  });

  el("searchInput").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderMonitors();
  });

  document.querySelectorAll(".filter-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".filter-tab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.filter = btn.dataset.filter;
      renderMonitors();
    });
  });

  el("seedBtn").addEventListener("click", async () => {
    try {
      const res = await api("/api/monitors/seed", { method: "POST" });
      showToast(res.count ? `Added ${res.count} sample monitors` : "Sample monitors already exist");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  el("checkAllBtn").addEventListener("click", async () => {
    const btn = el("checkAllBtn");
    btn.disabled = true;
    btn.textContent = "Checking...";
    try {
      const res = await api("/api/monitors/check-all", { method: "POST" });
      showToast(`Checked ${res.checked_count} active monitor(s)`);
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = "Check All";
    }
  });

  el("closeInspectorBtn").addEventListener("click", () => {
    state.selectedId = null;
    el("inspectorPanel").classList.add("hidden");
    renderMonitors();
  });

  el("inspectorCheckBtn").addEventListener("click", async () => {
    if (!state.selectedId) return;
    try {
      await api(`/api/monitors/${state.selectedId}/check`, { method: "POST" });
      showToast("Probe completed");
      await refreshAll();
    } catch (err) {
      showToast(err.message);
    }
  });

  el("monitorsList").addEventListener("click", async (e) => {
    const btn = e.target.closest("button[data-action]");
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const action = btn.dataset.action;
    const monitor = state.monitors.find((m) => m.id === id);

    if (action === "inspect") {
      await openInspector(id);
    } else if (action === "check") {
      btn.disabled = true;
      try {
        await api(`/api/monitors/${id}/check`, { method: "POST" });
        showToast(`Checked ${monitor?.name || "monitor"}`);
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      } finally {
        btn.disabled = false;
      }
    } else if (action === "toggle" && monitor) {
      try {
        await api(`/api/monitors/${id}`, {
          method: "PUT",
          body: JSON.stringify({ enabled: !monitor.enabled }),
        });
        showToast(monitor.enabled ? "Monitor paused" : "Monitor resumed");
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    } else if (action === "edit" && monitor) {
      openModal(monitor);
    } else if (action === "delete" && monitor) {
      try {
        await api(`/api/monitors/${id}`, { method: "DELETE" });
        showToast(`Deleted ${monitor.name}`);
        await refreshAll();
      } catch (err) {
        showToast(err.message);
      }
    }
  });

  el("monitorForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errBox = el("formError");
    errBox.classList.add("hidden");

    const id = el("editMonitorId").value;
    const payload = {
      name: el("fieldName").value.trim(),
      url: el("fieldUrl").value.trim(),
      method: el("fieldMethod").value,
      interval_sec: Number(el("fieldInterval").value),
      timeout_sec: Number(el("fieldTimeout").value),
      latency_threshold_ms: Number(el("fieldThreshold").value),
      expected_status: Number(el("fieldExpectedStatus").value),
      expected_keyword: el("fieldKeyword").value.trim() || null,
      run_immediately: el("fieldRunNow").checked,
    };

    try {
      if (id) {
        await api(`/api/monitors/${id}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        if (payload.run_immediately) {
          await api(`/api/monitors/${id}/check`, { method: "POST" });
        }
        showToast("Monitor updated");
      } else {
        await api("/api/monitors", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        showToast("Monitor created");
      }
      closeModal();
      await refreshAll();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove("hidden");
    }
  });

  const canvas = el("latencyChart");
  const tooltip = el("chartTooltip");
  canvas.addEventListener("mousemove", (e) => {
    const bars = canvas._bars || [];
    if (!bars.length) return;
    const rect = canvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const hit = bars.find((b) => mx >= b.x && mx <= b.x + b.w);
    if (!hit) {
      tooltip.classList.add("hidden");
      return;
    }
    const c = hit.check;
    tooltip.innerHTML = `
      <strong>${escapeHtml(c.checked_at)}</strong> (${c.status.toUpperCase()})<br/>
      Total: <strong>${fmtMs(c.total_ms)}</strong> · HTTP ${c.status_code ?? "N/A"}<br/>
      DNS ${fmtMs(c.dns_ms)} · TCP ${fmtMs(c.tcp_ms)} · TLS ${fmtMs(c.tls_ms)} · TTFB ${fmtMs(c.ttfb_ms)}
    `;
    tooltip.style.left = `${Math.min(rect.width - 230, Math.max(8, mx + 12))}px`;
    tooltip.style.top = "10px";
    tooltip.classList.remove("hidden");
  });
  canvas.addEventListener("mouseleave", () => tooltip.classList.add("hidden"));

  const compCanvas = el("comparisonChart");
  const compTip = el("comparisonTooltip");
  compCanvas.addEventListener("mousemove", (e) => {
    const bars = compCanvas._bars || [];
    if (!bars.length) return;
    const rect = compCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    const hit = bars.find((b) => mx >= b.x && mx <= b.x + b.w);
    if (!hit) {
      compTip.classList.add("hidden");
      return;
    }
    const m = hit.monitor;
    compTip.innerHTML = `
      <strong>${escapeHtml(m.name)}</strong><br/>
      Avg: <strong>${fmtMs(m.stats.avg_ms)}</strong> · p95: <strong>${fmtMs(m.stats.p95_ms)}</strong><br/>
      Uptime: ${m.stats.uptime_pct ?? "--"}%
    `;
    compTip.style.left = `${Math.min(rect.width - 180, Math.max(8, mx + 10))}px`;
    compTip.style.top = "10px";
    compTip.classList.remove("hidden");
  });
  compCanvas.addEventListener("mouseleave", () => compTip.classList.add("hidden"));

  const trendCanvas = el("globalTrendChart");
  const trendTip = el("trendTooltip");
  trendCanvas.addEventListener("mousemove", (e) => {
    const pts = trendCanvas._points || [];
    if (!pts.length) return;
    const rect = trendCanvas.getBoundingClientRect();
    const mx = e.clientX - rect.left;
    let closest = null;
    let minDist = 14;
    for (const p of pts) {
      const d = Math.abs(p.x - mx);
      if (d < minDist) {
        minDist = d;
        closest = p;
      }
    }
    if (!closest) {
      trendTip.classList.add("hidden");
      return;
    }
    const pt = closest.point;
    trendTip.innerHTML = `
      <strong>${escapeHtml(pt.monitorName)}</strong> (${pt.status.toUpperCase()})<br/>
      ${fmtMs(pt.total_ms)} · HTTP ${pt.status_code ?? "N/A"}<br/>
      ${escapeHtml(pt.checked_at)}
    `;
    trendTip.style.left = `${Math.min(rect.width - 190, Math.max(8, closest.x + 10))}px`;
    trendTip.style.top = "10px";
    trendTip.classList.remove("hidden");
  });
  trendCanvas.addEventListener("mouseleave", () => trendTip.classList.add("hidden"));

  window.addEventListener("resize", () => {
    drawComparisonChart();
    drawGlobalTrendChart();
    if (!el("inspectorPanel").classList.contains("hidden")) {
      drawLatencyChart(state.historyChecks);
    }
  });
}

setInterval(async () => {
  if (!state.autoRefresh) return;
  state.countdown -= 1;
  if (state.countdown <= 0) {
    state.countdown = 10;
    await refreshAll();
  }
  el("refreshCountdown").textContent = `${state.countdown}s`;
}, 1000);

wireEvents();
refreshAll();

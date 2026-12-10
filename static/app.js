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

  if (!checks.length) {
    ctx.fillStyle = "#8ea0bd";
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
  ctx.fillStyle = "#8ea0bd";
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

  ctx.strokeStyle = "#f8fafc";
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

  canvas.addEventListener("mouseleave", () => {
    tooltip.classList.add("hidden");
  });

  window.addEventListener("resize", () => {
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

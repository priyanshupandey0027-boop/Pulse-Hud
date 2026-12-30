/**
 * PulseHUD Dashboard Controller
 * Connects to /api/stream (SSE) with automatic client-side Simulation Mode option,
 * renders live Canvas charts, memory breakdown, process growth analyzer, thermal gauges,
 * overlay customizer studio, and Always-On-Top Document PiP launcher.
 */

import { drawSparkline, drawArcGauge, TimelineChart } from './charts.js';
import { isDocumentPipSupported, launchFloatingOverlay, updateActivePipUrl } from './overlay-pip.js';

const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  connected: false,
  demoMode: false,
  paused: false,
  windowSize: 180,
  history: [],
  latest: null,
  diagnostics: null,
  thresholds: { ramPct: 85, tempC: 80 },
  procQuery: '',
  overlay: loadOverlayConfig(),
  series: [
    { id: 'ram', label: 'RAM', unit: '%', axis: 'pct', color: '#22d3ee', fill: true, visible: true, get: (s) => s.memory?.usedPct ?? null },
    { id: 'cpu', label: 'CPU', unit: '%', axis: 'pct', color: '#60a5fa', visible: true, get: (s) => s.cpu?.totalPct ?? null },
    { id: 'vram', label: 'VRAM', unit: '%', axis: 'pct', color: '#a78bfa', dashed: true, visible: true, get: (s) => s.gpu?.vramPct ?? null },
    { id: 'gpuTemp', label: 'GPU °C', unit: '°C', axis: 'temp', color: '#34d399', width: 2.2, visible: true, get: (s) => s.gpu?.tempC ?? null },
    { id: 'cpuTemp', label: 'CPU °C', unit: '°C', axis: 'temp', color: '#fbbf24', width: 2, visible: true, get: (s) => s.thermals?.cpuTempC ?? null },
  ],
};

let eventSource = null;
let demoTimer = null;
let simTick = 0;
let simRamBase = 58;
let timelineChart = null;
let toastTimer = null;
let previewReloadTimer = null;

function loadOverlayConfig() {
  const defaults = {
    layout: 'card',
    theme: 'cyber',
    opacity: 84,
    scale: 100,
    metrics: ['ram', 'cpu', 'gpu', 'vram', 'graph', 'alerts'],
    chroma: false,
  };
  try {
    const saved = JSON.parse(localStorage.getItem('pulsehud_overlay_cfg') || 'null');
    return saved ? { ...defaults, ...saved } : defaults;
  } catch {
    return defaults;
  }
}

function saveOverlayConfig() {
  try {
    localStorage.setItem('pulsehud_overlay_cfg', JSON.stringify(state.overlay));
  } catch {
    // Ignore storage errors
  }
}

function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2600);
}

function fmtMB(mb) {
  if (mb === null || mb === undefined || !Number.isFinite(Number(mb))) return '—';
  const n = Number(mb);
  if (n >= 1024) return `${(n / 1024).toFixed(1)} GB`;
  return `${Math.round(n)} MB`;
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[ch]);
}

// ---------------------------------------------------------------------------
// SSE Live Connection
// ---------------------------------------------------------------------------
function connectStream() {
  if (eventSource) eventSource.close();
  updateConnPill('connecting');

  try {
    eventSource = new EventSource('/api/stream');
  } catch {
    updateConnPill('offline');
    startDemoMode(true);
    return;
  }

  eventSource.addEventListener('init', (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      state.connected = true;
      if (payload.diagnostics) state.diagnostics = payload.diagnostics;
      if (!state.demoMode) {
        state.history = Array.isArray(payload.history) ? payload.history : [];
        if (payload.snapshot) {
          state.latest = payload.snapshot;
          renderAll();
        }
        updateConnPill('live');
        updateBanner();
      }
    } catch {
      // Ignore malformed init
    }
  });

  eventSource.addEventListener('telemetry', (ev) => {
    if (state.demoMode || state.paused) return;
    try {
      const snap = JSON.parse(ev.data);
      state.connected = true;
      state.latest = snap;
      state.history.push({
        ts: snap.ts,
        memory: { usedMB: snap.memory.usedMB, usedPct: snap.memory.usedPct, totalMB: snap.memory.totalMB },
        cpu: { totalPct: snap.cpu.totalPct },
        gpu: snap.gpu
          ? { tempC: snap.gpu.tempC, vramPct: snap.gpu.vramPct, vramUsedMB: snap.gpu.vramUsedMB, utilizationPct: snap.gpu.utilizationPct }
          : null,
        thermals: { cpuTempC: snap.thermals.cpuTempC },
      });
      if (state.history.length > 360) state.history.shift();
      updateConnPill('live');
      renderAll();
    } catch {
      // Ignore malformed event
    }
  });

  eventSource.onerror = () => {
    state.connected = false;
    updateConnPill('offline');
    if (!state.demoMode && !state.latest) {
      updateBanner();
    }
  };
}

function updateConnPill(mode) {
  const pill = $('connPill');
  const label = $('connLabel');
  pill.className = 'pill live-indicator';
  if (state.demoMode) {
    pill.classList.add('warn');
    label.textContent = 'Simulated';
    return;
  }
  if (mode === 'live') {
    pill.classList.add('ok');
    label.textContent = 'Live Telemetry';
  } else if (mode === 'connecting') {
    pill.classList.add('info');
    label.textContent = 'Connecting…';
  } else {
    pill.classList.add('crit');
    label.textContent = 'Disconnected';
  }
}

function updateBanner() {
  const banner = $('modeBanner');
  if (state.demoMode) {
    banner.className = 'notice-banner';
    banner.innerHTML = `<span><strong>Simulation Mode active:</strong> Previewing realistic gaming RAM leak & thermal load curves. Real hardware telemetry is paused.</span><button class="btn btn-sm" id="bannerExitDemo">Return to Live</button>`;
    $('bannerExitDemo')?.addEventListener('click', stopDemoMode);
    return;
  }
  if (!state.connected) {
    banner.className = 'notice-banner';
    banner.innerHTML = `<span><strong>Local telemetry server unreachable.</strong> Start <span class="mono">node server.js</span> or <span class="mono">start.bat</span>, or preview with simulated load.</span><button class="btn btn-sm" id="bannerTryDemo">Preview Demo</button>`;
    $('bannerTryDemo')?.addEventListener('click', () => startDemoMode(false));
    return;
  }
  const cpuTempMissing = state.latest && state.latest.thermals?.cpuTempC === null;
  if (cpuTempMissing) {
    banner.className = 'notice-banner info';
    banner.innerHTML = `<span>Live RAM, CPU load & GPU telemetry active. <strong>Want CPU package & NVMe SSD temps too?</strong> Run LibreHardwareMonitor with Remote Web Server enabled (port 8085) — PulseHUD auto-connects.</span><button class="btn btn-sm" id="bannerDiag">Setup Guide</button>`;
    $('bannerDiag')?.addEventListener('click', openDiagnostics);
    return;
  }
  banner.className = 'notice-banner hidden';
}

// ---------------------------------------------------------------------------
// Optional Simulation Mode (explicit user toggle for testing overlay & alerts)
// ---------------------------------------------------------------------------
function startDemoMode(autoFallback = false) {
  state.demoMode = true;
  $('btnDemo').classList.add('btn-active');
  $('btnDemo').textContent = 'Stop Simulation';
  state.history = [];
  simTick = 0;
  simRamBase = 56;
  updateConnPill('demo');
  updateBanner();
  if (!autoFallback) toast('Simulation mode enabled');

  const tick = () => {
    if (state.paused) return;
    simTick++;
    const wave = Math.sin(simTick / 9);
    const burst = Math.sin(simTick / 23) > 0.72 ? 12 : 0;
    simRamBase = Math.min(91, simRamBase + 0.16);
    const totalMB = 16384;
    const ramPct = Math.min(97, Math.max(38, simRamBase + wave * 3.5 + burst * 0.45));
    const usedMB = Math.round((ramPct / 100) * totalMB);
    const cpuPct = Math.min(98, Math.max(12, 48 + wave * 18 + burst + (Math.random() - 0.5) * 6));
    const gpuTemp = Math.min(91, Math.max(46, 68 + wave * 9 + burst * 0.75 + (Math.random() - 0.5) * 1.4));
    const cpuTemp = Math.min(94, Math.max(44, 65 + wave * 10 + burst * 0.8 + (Math.random() - 0.5) * 1.8));
    const vramTotalMB = 6144;
    const vramPct = Math.min(96, Math.max(25, 64 + wave * 12 + burst * 0.9));
    const vramUsedMB = Math.round((vramPct / 100) * vramTotalMB);

    const snap = {
      ts: Date.now(),
      mode: 'demo',
      host: { hostname: 'SIM-GAMING-RIG', platform: 'win32', arch: 'x64', uptimeSec: 5400 + simTick },
      memory: {
        totalMB,
        usedMB,
        freeMB: totalMB - usedMB,
        usedPct: Math.round(ramPct * 10) / 10,
        committedMB: Math.round(usedMB * 1.18),
        commitLimitMB: 24576,
        cacheMB: 2150,
        standbyMB: 2480,
        modifiedMB: 340,
        poolPagedMB: 412,
        poolNonpagedMB: 288,
        pageFaultsPerSec: Math.round(1450 + Math.random() * 1900),
        pagesPerSec: Math.round(25 + Math.random() * 160),
        pagefileTotalMB: 8192,
      },
      cpu: {
        totalPct: Math.round(cpuPct * 10) / 10,
        cores: Array.from({ length: 12 }, (_, i) => Math.round(Math.max(5, Math.min(100, cpuPct + Math.sin(simTick * 0.4 + i) * 22)))),
        coreCount: 12,
        speedMhz: Math.round(4150 + wave * 280),
        model: 'Simulated 12-Core Gaming CPU',
        tempC: Math.round(cpuTemp * 10) / 10,
        tempSource: 'Simulated',
      },
      gpu: {
        name: 'Simulated RTX Gaming GPU',
        tempC: Math.round(gpuTemp * 10) / 10,
        vramUsedMB,
        vramTotalMB,
        vramPct: Math.round(vramPct * 10) / 10,
        utilizationPct: Math.round(Math.min(100, Math.max(15, 76 + wave * 16 + burst))),
        fanPct: Math.round(Math.min(100, 45 + (gpuTemp - 50) * 1.3)),
        powerW: Math.round(88 + wave * 18 + burst),
        clockMhz: Math.round(2290 + wave * 160),
        source: 'Simulated',
      },
      thermals: {
        cpuTempC: Math.round(cpuTemp * 10) / 10,
        cpuSource: 'Simulated',
        gpuTempC: Math.round(gpuTemp * 10) / 10,
        gpuHotspotC: Math.round((gpuTemp + 11.4) * 10) / 10,
        diskTempC: Math.round((46 + wave * 3) * 10) / 10,
        diskSource: 'Simulated',
        moboTempC: Math.round((42 + wave * 2) * 10) / 10,
        moboSource: 'Simulated',
        zones: [
          { name: 'CPU Package', path: 'Simulated / CPU', tempC: Math.round(cpuTemp * 10) / 10, source: 'Sim' },
          { name: 'GPU Hotspot', path: 'Simulated / GPU', tempC: Math.round((gpuTemp + 11.4) * 10) / 10, source: 'Sim' },
          { name: 'NVMe SSD', path: 'Simulated / Disk', tempC: Math.round((46 + wave * 3) * 10) / 10, source: 'Sim' },
          { name: 'VRM / Mobo', path: 'Simulated / Board', tempC: Math.round((42 + wave * 2) * 10) / 10, source: 'Sim' },
        ],
      },
      processes: [
        { name: 'CyberGame-Win64', pid: 14820, memMB: Math.round(3900 + simTick * 12), privateMB: Math.round(4200 + simTick * 13), deltaMB: 12, growthMB: Math.round(simTick * 12), threads: 68 },
        { name: 'chrome', pid: 8824, memMB: 1480, privateMB: 1620, deltaMB: 2.1, growthMB: 44, threads: 34 },
        { name: 'Discord', pid: 6120, memMB: 620, privateMB: 705, deltaMB: -1.4, growthMB: -6, threads: 22 },
        { name: 'obs64', pid: 9940, memMB: 540, privateMB: 610, deltaMB: 0.8, growthMB: 18, threads: 41 },
        { name: 'Steam', pid: 4420, memMB: 390, privateMB: 420, deltaMB: 0, growthMB: 2, threads: 18 },
      ],
      sources: { memory: 'Simulated', gpu: 'Simulated', cpuTemp: 'Simulated', processes: 'Simulated' },
      analytics: {
        pressureScore: Math.round(ramPct * 0.96),
        pressureLabel: ramPct >= 90 ? 'Critical' : ramPct >= 78 ? 'High' : ramPct >= 60 ? 'Elevated' : 'Healthy',
        ramSlopeMBMin: 195.4,
        gpuHeadroomC: Math.round((87 - gpuTemp) * 10) / 10,
        cpuHeadroomC: Math.round((95 - cpuTemp) * 10) / 10,
        stats: {
          ramPct: calcStats(state.history, (h) => h.memory.usedPct),
          gpuTempC: calcStats(state.history, (h) => h.gpu?.tempC ?? null),
          cpuTempC: calcStats(state.history, (h) => h.thermals?.cpuTempC ?? null),
        },
      },
      alerts: [
        ...(ramPct >= state.thresholds.ramPct ? [{ id: 'sim-ram', ts: Date.now(), severity: ramPct >= 92 ? 'crit' : 'warn', title: 'High Memory Pressure', message: `Simulated RAM hit ${ramPct.toFixed(1)}% (growth ~195 MB/min).` }] : []),
        ...(gpuTemp >= state.thresholds.tempC ? [{ id: 'sim-gpu', ts: Date.now(), severity: gpuTemp >= 87 ? 'crit' : 'warn', title: 'GPU Thermal Threshold', message: `Simulated GPU reached ${gpuTemp.toFixed(1)}°C.` }] : []),
        { id: 'sim-leak', ts: Date.now() - 4000, severity: 'warn', title: 'Sustained RAM Growth', message: 'CyberGame-Win64 grew steadily during simulated session.' },
      ],
    };

    state.latest = snap;
    state.history.push({
      ts: snap.ts,
      memory: { usedMB: snap.memory.usedMB, usedPct: snap.memory.usedPct, totalMB: snap.memory.totalMB },
      cpu: { totalPct: snap.cpu.totalPct },
      gpu: { tempC: snap.gpu.tempC, vramPct: snap.gpu.vramPct, vramUsedMB: snap.gpu.vramUsedMB, utilizationPct: snap.gpu.utilizationPct },
      thermals: { cpuTempC: snap.thermals.cpuTempC },
    });
    if (state.history.length > 360) state.history.shift();
    renderAll();
  };

  tick();
  clearInterval(demoTimer);
  demoTimer = setInterval(tick, 1000);
}

function stopDemoMode() {
  state.demoMode = false;
  clearInterval(demoTimer);
  demoTimer = null;
  $('btnDemo').classList.remove('btn-active');
  $('btnDemo').textContent = 'Simulate Load';
  state.history = [];
  updateConnPill(state.connected ? 'live' : 'offline');
  updateBanner();
  toast('Returned to live telemetry');
  if (state.connected) {
    fetch('/api/history').then((r) => r.json()).then((d) => {
      state.history = d.history || [];
      renderAll();
    }).catch(() => {});
  }
}

function calcStats(arr, fn) {
  let max = -Infinity;
  let sum = 0;
  let n = 0;
  for (const x of arr) {
    const v = fn(x);
    if (Number.isFinite(v)) {
      if (v > max) max = v;
      sum += v;
      n++;
    }
  }
  return n ? { max: Math.round(max * 10) / 10, avg: Math.round((sum / n) * 10) / 10 } : { max: null, avg: null };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function renderAll() {
  const s = state.latest;
  if (!s) return;

  const h = state.history.slice(-state.windowSize);
  const thr = state.thresholds;

  $('hostMeta').textContent = `${s.host.hostname} · ${s.cpu.coreCount} threads · ${fmtMB(s.memory.totalMB)} RAM · ${s.gpu ? s.gpu.name : 'No NVIDIA GPU detected'}`;

  // 1. RAM KPI
  const ramPct = s.memory.usedPct ?? 0;
  $('valRamPct').innerHTML = `${ramPct.toFixed(1)}<span class="kpi-unit">%</span>`;
  $('valRamGB').textContent = `${(s.memory.usedMB / 1024).toFixed(1)} / ${(s.memory.totalMB / 1024).toFixed(1)} GB`;
  const slope = s.analytics?.ramSlopeMBMin ?? 0;
  $('valRamSlope').textContent = `${slope >= 0 ? '+' : ''}${slope.toFixed(0)} MB/min`;
  $('srcRam').textContent = s.sources?.memory || 'OS';
  $('barRam').style.width = `${Math.min(100, ramPct)}%`;

  const pLabel = s.analytics?.pressureLabel || 'Healthy';
  const ramPill = $('ramPressurePill');
  ramPill.textContent = pLabel;
  ramPill.className = `pill ${ramPct >= 90 ? 'crit' : ramPct >= thr.ramPct ? 'warn' : 'ok'}`;
  $('cardRam').className = `card kpi-card ${ramPct >= 90 ? 'is-crit' : ramPct >= thr.ramPct ? 'is-warn' : ''}`;
  drawSparkline($('sparkRam'), h.map((x) => x.memory?.usedPct), { color: ramPct >= thr.ramPct ? '#fbbf24' : '#22d3ee', min: 0, max: 100 });

  // 2. GPU Thermal KPI
  const gpuTemp = s.gpu?.tempC ?? null;
  $('srcGpu').textContent = s.sources?.gpu || 'N/A';
  $('valGpuName').textContent = s.gpu?.name || 'No NVIDIA GPU';
  $('valGpuPower').textContent = s.gpu?.powerW != null ? `${s.gpu.powerW} W` : '-- W';
  if (gpuTemp !== null) {
    $('valGpuTemp').innerHTML = `${Math.round(gpuTemp)}<span class="kpi-unit">°C</span>`;
    $('barGpuTemp').style.width = `${Math.max(0, Math.min(100, ((gpuTemp - 20) / 80) * 100))}%`;
    const gPill = $('gpuTempPill');
    if (gpuTemp >= 87) { gPill.textContent = 'Hot / Throttle'; gPill.className = 'pill crit'; }
    else if (gpuTemp >= thr.tempC) { gPill.textContent = 'Warm'; gPill.className = 'pill warn'; }
    else { gPill.textContent = 'Cool'; gPill.className = 'pill ok'; }
    $('cardGpuTemp').className = `card kpi-card ${gpuTemp >= 87 ? 'is-crit' : gpuTemp >= thr.tempC ? 'is-warn' : ''}`;
  } else {
    $('valGpuTemp').innerHTML = `N/A`;
    $('barGpuTemp').style.width = '0%';
    $('gpuTempPill').textContent = 'No Probe';
    $('gpuTempPill').className = 'pill';
  }
  drawSparkline($('sparkGpuTemp'), h.map((x) => x.gpu?.tempC ?? null), { color: gpuTemp >= thr.tempC ? '#fbbf24' : '#34d399', min: 20, max: 100 });

  // 3. CPU KPI
  const cpuPct = s.cpu?.totalPct ?? 0;
  $('valCpuPct').innerHTML = `${cpuPct.toFixed(1)}<span class="kpi-unit">%</span>`;
  $('valCpuMeta').textContent = `${s.cpu.coreCount} threads`;
  $('valCpuSpeed').textContent = s.cpu.speedMhz ? `${s.cpu.speedMhz} MHz` : '-- MHz';
  $('srcCpu').textContent = s.sources?.cpuTemp && s.sources.cpuTemp !== 'Unavailable' ? s.sources.cpuTemp : 'CPU Load';
  $('barCpu').style.width = `${Math.min(100, cpuPct)}%`;
  const cpuTemp = s.thermals?.cpuTempC ?? null;
  const ctPill = $('cpuTempPill');
  if (cpuTemp !== null) {
    ctPill.textContent = `${Math.round(cpuTemp)}°C`;
    ctPill.className = `pill ${cpuTemp >= 90 ? 'crit' : cpuTemp >= thr.tempC ? 'warn' : 'ok'}`;
  } else {
    ctPill.textContent = 'Temp N/A';
    ctPill.className = 'pill';
  }
  drawSparkline($('sparkCpu'), h.map((x) => x.cpu?.totalPct), { color: '#60a5fa', min: 0, max: 100 });

  // 4. VRAM KPI
  const vramPct = s.gpu?.vramPct ?? null;
  if (vramPct !== null) {
    $('valVramPct').innerHTML = `${vramPct.toFixed(1)}<span class="kpi-unit">%</span>`;
    $('valVramMB').textContent = `${Math.round(s.gpu.vramUsedMB)} / ${Math.round(s.gpu.vramTotalMB)} MB`;
    $('valGpuClock').textContent = s.gpu.clockMhz != null ? `${Math.round(s.gpu.clockMhz)} MHz` : '-- MHz';
    $('gpuUtilPill').textContent = `Util ${s.gpu.utilizationPct ?? '--'}%`;
    $('gpuUtilPill').className = `pill ${vramPct >= 90 ? 'warn' : 'info'}`;
    $('barVram').style.width = `${Math.min(100, vramPct)}%`;
  } else {
    $('valVramPct').innerHTML = 'N/A';
    $('valVramMB').textContent = '-- / -- MB';
    $('valGpuClock').textContent = '-- MHz';
    $('gpuUtilPill').textContent = 'No GPU';
  }
  drawSparkline($('sparkVram'), h.map((x) => x.gpu?.vramPct ?? null), { color: '#a78bfa', min: 0, max: 100 });

  // Timeline chart
  timelineChart.render(h, state.series);
  const st = s.analytics?.stats || {};
  $('statRam').textContent = st.ramPct?.max != null ? `${st.ramPct.max}% / ${st.ramPct.avg}%` : '-- / --';
  $('statGpuTemp').textContent = st.gpuTempC?.max != null ? `${st.gpuTempC.max}° / ${st.gpuTempC.avg}°` : '-- / --';
  $('statCpuTemp').textContent = st.cpuTempC?.max != null ? `${st.cpuTempC.max}° / ${st.cpuTempC.avg}°` : '-- / --';
  $('statSamples').textContent = `${state.history.length}`;

  // Memory breakdown
  const tot = Math.max(1, s.memory.totalMB);
  const inUsePct = (s.memory.usedMB / tot) * 100;
  const standbyPct = s.memory.standbyMB != null ? Math.min(100 - inUsePct, (s.memory.standbyMB / tot) * 100) : 0;
  const modPct = s.memory.modifiedMB != null ? Math.min(100 - inUsePct - standbyPct, (s.memory.modifiedMB / tot) * 100) : 0;
  $('segInUse').style.width = `${inUsePct.toFixed(1)}%`;
  $('segStandby').style.width = `${standbyPct.toFixed(1)}%`;
  $('segModified').style.width = `${modPct.toFixed(1)}%`;

  $('mInUse').textContent = fmtMB(s.memory.usedMB);
  $('mFree').textContent = fmtMB(s.memory.freeMB);
  $('mStandby').textContent = s.memory.standbyMB != null ? fmtMB(s.memory.standbyMB) : fmtMB(s.memory.cacheMB);
  $('mCommit').textContent = s.memory.committedMB != null ? `${fmtMB(s.memory.committedMB)} / ${fmtMB(s.memory.commitLimitMB)}` : 'CIM restricted';
  $('mPaged').textContent = fmtMB(s.memory.poolPagedMB);
  $('mNonPaged').textContent = fmtMB(s.memory.poolNonpagedMB);
  $('mFaults').textContent = s.memory.pageFaultsPerSec != null ? `${Math.round(s.memory.pageFaultsPerSec).toLocaleString()}` : '—';
  $('mPagefile').textContent = fmtMB(s.memory.pagefileTotalMB);

  const score = s.analytics?.pressureScore ?? Math.round(ramPct);
  $('pressureScore').textContent = `${score}`;
  $('pressureBadge').textContent = pLabel;
  $('pressureBadge').className = `pill ${score >= 90 ? 'crit' : score >= 78 ? 'warn' : 'ok'}`;
  $('pressureNote').textContent = s.analytics?.leakSuspected
    ? `Sustained growth +${slope} MB/min detected`
    : s.analytics?.spikeDetected
    ? `Recent surge +${s.analytics.spikeDeltaMB} MB in ~10s`
    : 'Memory allocation stable';

  // Gauges & thermal zones
  drawArcGauge($('gaugeGpu'), gpuTemp, { warnAt: thr.tempC, critAt: 87, color: '#34d399' });
  drawArcGauge($('gaugeCpu'), cpuTemp, { warnAt: thr.tempC, critAt: 92, color: '#60a5fa' });
  $('gaugeGpuMeta').textContent = gpuTemp !== null ? `Headroom: ${Math.max(0, Math.round(87 - gpuTemp))}°C to throttle` : 'Source unavailable';
  $('gaugeCpuMeta').textContent = cpuTemp !== null ? `Headroom: ${Math.max(0, Math.round(95 - cpuTemp))}°C to TjMax` : 'Connect LHM for CPU °C';

  const zones = s.thermals?.zones || [];
  $('zonesList').innerHTML = zones.length
    ? zones.slice(0, 8).map((z) => `
      <div class="zone-item">
        <span>${escapeHtml(z.name)} <span class="dim" style="font-size:10.5px;">· ${escapeHtml(z.source)}</span></span>
        <span class="mono" style="font-weight:600;color:${z.tempC >= 85 ? 'var(--crit)' : z.tempC >= thr.tempC ? 'var(--warn)' : 'var(--ok)'}">${z.tempC}°C</span>
      </div>`).join('')
    : `<div class="dim" style="font-size:11.5px;text-align:center;padding:8px 0;">No extra ACPI/LHM thermal zones exposed yet.</div>`;

  // Per-core load bars
  const cores = s.cpu?.cores || [];
  $('coreGrid').innerHTML = cores.slice(0, 16).map((c, i) => `
    <div class="core-cell">
      <div class="core-label">T${i}</div>
      <div class="core-bar"><div class="core-bar-fill" style="height:${Math.max(2, c)}%"></div></div>
      <div class="core-pct">${Math.round(c)}%</div>
    </div>`).join('');

  // Processes table
  renderProcesses(s.processes || [], tot);

  // Alerts
  renderAlerts(s.alerts || []);
}

function renderProcesses(list, totalRamMB) {
  const q = state.procQuery.trim().toLowerCase();
  const filtered = list.filter((p) => !q || p.name.toLowerCase().includes(q) || String(p.pid).includes(q));
  const tbody = $('procBody');
  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="6" class="empty-state">${list.length ? 'No matching processes.' : 'Process enumeration restricted in this environment.'}</td></tr>`;
    return;
  }
  const maxMem = Math.max(100, ...list.map((p) => p.memMB || 0));
  tbody.innerHTML = filtered.map((p) => {
    const barW = Math.max(4, Math.round(((p.memMB || 0) / maxMem) * 56));
    const growth = p.growthMB ?? 0;
    const gClass = growth > 15 ? 'delta-up' : growth < -15 ? 'delta-down' : 'delta-flat';
    const gText = `${growth > 0 ? '+' : ''}${growth.toFixed(1)} MB`;
    const pct = totalRamMB ? ` <span class="dim" style="font-size:10.5px;">${((p.memMB / totalRamMB) * 100).toFixed(1)}%</span>` : '';
    return `
      <tr>
        <td><strong>${escapeHtml(p.name)}</strong>${pct}</td>
        <td class="num-col mono dim">${p.pid}</td>
        <td class="num-col mono">${(p.memMB || 0).toFixed(1)}<span class="proc-bar" style="width:${barW}px"></span></td>
        <td class="num-col mono muted">${p.privateMB != null ? p.privateMB.toFixed(1) : '—'}</td>
        <td class="num-col mono ${gClass}">${gText}</td>
        <td class="num-col mono dim">${p.threads ?? '—'}</td>
      </tr>`;
  }).join('');
}

function renderAlerts(alerts) {
  const box = $('alertList');
  if (!alerts.length) {
    box.innerHTML = `<div class="empty-state">No anomalies detected. System memory and thermals are nominal.</div>`;
    return;
  }
  box.innerHTML = alerts.map((a) => `
    <div class="alert-item ${a.severity === 'critical' || a.severity === 'crit' ? 'crit' : a.severity === 'warn' ? 'warn' : ''}">
      <div>
        <div class="alert-title">${escapeHtml(a.title)}</div>
        <div class="alert-msg">${escapeHtml(a.message)}</div>
      </div>
      <div class="alert-time">${new Date(a.ts).toTimeString().slice(0, 8)}</div>
    </div>`).join('');
}

// ---------------------------------------------------------------------------
// Chart legend
// ---------------------------------------------------------------------------
function initLegend() {
  const el = $('chartLegend');
  el.innerHTML = state.series.map((s) => `
    <span class="legend-item ${s.visible ? '' : 'off'}" data-sid="${s.id}">
      <span class="legend-swatch" style="background:${s.color}"></span>
      ${s.label}
    </span>`).join('');
  el.querySelectorAll('.legend-item').forEach((item) => {
    item.addEventListener('click', () => {
      const target = state.series.find((x) => x.id === item.dataset.sid);
      if (!target) return;
      target.visible = !target.visible;
      item.classList.toggle('off', !target.visible);
      if (timelineChart) timelineChart.render(state.history.slice(-state.windowSize), state.series);
    });
  });
}

// ---------------------------------------------------------------------------
// Overlay Studio & URL builder
// ---------------------------------------------------------------------------
function buildOverlayUrl(includeOrigin = true) {
  const params = new URLSearchParams({
    layout: state.overlay.layout,
    theme: state.overlay.theme,
    opacity: (state.overlay.opacity / 100).toFixed(2),
    scale: (state.overlay.scale / 100).toFixed(2),
    metrics: state.overlay.metrics.join(','),
    chroma: state.overlay.chroma ? '1' : '0',
    demo: state.demoMode ? '1' : '0',
  });
  const rel = `/overlay?${params.toString()}`;
  return includeOrigin ? `${location.origin}${rel}` : rel;
}

function syncOverlayStudioUI() {
  $('ovLayout').value = state.overlay.layout;
  $('ovTheme').value = state.overlay.theme;
  $('ovOpacity').value = String(state.overlay.opacity);
  $('ovOpacityVal').textContent = `${state.overlay.opacity}%`;
  $('ovScale').value = String(state.overlay.scale);
  $('ovScaleVal').textContent = `${state.overlay.scale}%`;

  document.querySelectorAll('#ovMetricsChips .chip').forEach((chip) => {
    const m = chip.dataset.metric;
    const isOn = m === 'chroma' ? state.overlay.chroma : state.overlay.metrics.includes(m);
    chip.classList.toggle('on', isOn);
  });

  const fullUrl = buildOverlayUrl(true);
  const relUrl = buildOverlayUrl(false);
  $('overlayUrlCode').textContent = fullUrl;
  saveOverlayConfig();
  clearTimeout(previewReloadTimer);
  previewReloadTimer = setTimeout(() => {
    $('overlayPreviewFrame').src = `${relUrl}&preview=1`;
    updateActivePipUrl(relUrl);
  }, 140);
}

async function copyOverlayUrl() {
  const url = buildOverlayUrl(true);
  try {
    await navigator.clipboard.writeText(url);
    toast('Overlay URL copied! Paste into OBS Browser Source or browser.');
  } catch {
    toast('Copy failed — select the URL manually.');
  }
}

async function handleLaunchPip() {
  const rel = buildOverlayUrl(false);
  const res = await launchFloatingOverlay(rel, {
    layout: state.overlay.layout,
    scale: state.overlay.scale / 100,
  });
  if (res.mode === 'pip') {
    toast('Floating Always-On-Top Overlay launched!');
  } else if (res.mode === 'popup') {
    toast('Opened frameless overlay window (pin on top with Win+Ctrl+T).');
  } else {
    toast('Popup blocked — allow popups or click "Open /overlay".');
  }
}

// ---------------------------------------------------------------------------
// Sensor Diagnostics Modal
// ---------------------------------------------------------------------------
async function openDiagnostics() {
  $('diagModal').classList.remove('hidden');
  const body = $('diagBody');
  body.innerHTML = `<div class="dim">Checking hardware probes…</div>`;
  try {
    const d = await fetch('/api/diagnostics').then((r) => r.json());
    const row = (name, ok, err) => `
      <div class="diag-item">
        <span>${escapeHtml(name)}</span>
        <span class="pill ${ok ? 'ok' : 'warn'}" title="${escapeHtml(err || '')}">${ok ? 'Active' : 'Unavailable'}</span>
      </div>`;
    body.innerHTML = `
      <div class="diag-grid">
        ${row('OS Memory & CPU', true)}
        ${row('NVIDIA GPU (nvidia-smi)', d.nvidiaSmi, d.errors?.gpu)}
        ${row('Windows CIM Memory', d.winCimMemory, d.errors?.winMem)}
        ${row('LibreHardwareMonitor HTTP', d.lhmHttp, d.errors?.lhm)}
        ${row('WMI ACPI Thermals', d.wmiThermal, d.errors?.wmiThermal)}
        ${row('Process Enumeration', d.processes, d.errors?.processes)}
      </div>
      <div style="font-size:12.5px;color:var(--text-muted);line-height:1.55;margin-top:10px;">
        <strong>Host:</strong> ${escapeHtml(d.hostname)} · ${escapeHtml(d.cpuModel)} (${d.cpuCores} threads) · ${fmtMB(d.totalRamMB)} RAM
      </div>
      ${(d.notes || []).map((n) => `<div class="notice-banner info" style="margin:10px 0 0;font-size:12px;">${escapeHtml(n)}</div>`).join('')}
      <div style="margin-top:14px;padding:12px;border-radius:10px;background:var(--surface-inset);border:1px solid var(--border);font-size:12px;color:var(--text-muted);">
        <strong style="color:var(--text);">Optional: Enable full CPU / NVMe / Motherboard temps on Windows</strong>
        <ol style="margin:6px 0 0 18px;padding:0;line-height:1.6;">
          <li>Install free, open-source <strong>LibreHardwareMonitor</strong>.</li>
          <li>Run it as Administrator so kernel thermal sensors are readable.</li>
          <li>Enable <em>Options → Remote Web Server → Run</em> (default port <span class="mono">8085</span>).</li>
          <li>PulseHUD auto-detects <span class="mono">${escapeHtml(d.lhmUrl)}</span> within 3 seconds.</li>
        </ol>
      </div>`;
  } catch {
    body.innerHTML = `<div class="empty-state">Could not reach local server <span class="mono">/api/diagnostics</span>.</div>`;
  }
}

// ---------------------------------------------------------------------------
// Wire UI events
// ---------------------------------------------------------------------------
function init() {
  timelineChart = new TimelineChart($('timelineCanvas'));
  initLegend();

  const pipOk = isDocumentPipSupported();
  $('pipSupportBadge').textContent = pipOk ? 'PiP Always-On-Top Ready' : 'Popup Fallback Mode';
  $('pipSupportBadge').className = `pill ${pipOk ? 'ok' : 'info'}`;

  $('btnDemo').addEventListener('click', () => (state.demoMode ? stopDemoMode() : startDemoMode(false)));
  $('btnPause').addEventListener('click', () => {
    state.paused = !state.paused;
    $('btnPause').textContent = state.paused ? 'Resume' : 'Pause';
    $('btnPause').classList.toggle('btn-active', state.paused);
  });
  $('btnDiag').addEventListener('click', openDiagnostics);
  $('btnLhmTip').addEventListener('click', openDiagnostics);
  $('btnCloseDiag').addEventListener('click', () => $('diagModal').classList.add('hidden'));
  $('diagModal').addEventListener('click', (e) => { if (e.target === $('diagModal')) $('diagModal').classList.add('hidden'); });

  $('btnExportCsv').addEventListener('click', () => {
    if (state.demoMode || !state.connected) {
      const header = 'timestamp_iso,ram_used_mb,ram_pct,cpu_pct,cpu_temp_c,gpu_temp_c,vram_pct';
      const rows = state.history.map((h) => [new Date(h.ts).toISOString(), h.memory.usedMB, h.memory.usedPct, h.cpu.totalPct, h.thermals?.cpuTempC ?? '', h.gpu?.tempC ?? '', h.gpu?.vramPct ?? ''].join(','));
      const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `pulsehud-session.csv`;
      a.click();
      return;
    }
    window.location.href = '/api/export?format=csv';
  });

  $('btnLaunchPip').addEventListener('click', handleLaunchPip);
  $('btnStudioPip').addEventListener('click', handleLaunchPip);
  $('btnPopout').addEventListener('click', () => {
    const url = buildOverlayUrl(false);
    window.open(url, 'PulseHUDOverlay', 'popup=yes,width=340,height=280,menubar=no,toolbar=no,location=no');
  });
  $('btnStudioOpen').addEventListener('click', () => window.open(buildOverlayUrl(false), '_blank'));
  $('btnCopyUrl').addEventListener('click', copyOverlayUrl);
  $('btnCopyUrlIcon').addEventListener('click', copyOverlayUrl);

  $('btnClearAlerts').addEventListener('click', async () => {
    if (state.connected && !state.demoMode) {
      await fetch('/api/alerts/clear', { method: 'POST' }).catch(() => {});
    }
    if (state.latest) state.latest.alerts = [];
    renderAlerts([]);
    toast('Alerts cleared');
  });

  $('procSearch').addEventListener('input', (e) => {
    state.procQuery = e.target.value;
    if (state.latest) renderProcesses(state.latest.processes || [], state.latest.memory.totalMB);
  });

  document.querySelectorAll('#windowGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#windowGroup .seg-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.windowSize = Number(btn.dataset.win) || 180;
      if (state.latest) timelineChart.render(state.history.slice(-state.windowSize), state.series);
    });
  });

  // Alert thresholds
  $('thrRam').addEventListener('input', (e) => {
    state.thresholds.ramPct = Number(e.target.value);
    $('thrRamVal').textContent = `${state.thresholds.ramPct}%`;
    renderAll();
  });
  $('thrTemp').addEventListener('input', (e) => {
    state.thresholds.tempC = Number(e.target.value);
    $('thrTempVal').textContent = `${state.thresholds.tempC}°C`;
    renderAll();
  });

  // Overlay Studio controls
  $('ovLayout').addEventListener('change', (e) => { state.overlay.layout = e.target.value; syncOverlayStudioUI(); });
  $('ovTheme').addEventListener('change', (e) => { state.overlay.theme = e.target.value; syncOverlayStudioUI(); });
  $('ovOpacity').addEventListener('input', (e) => { state.overlay.opacity = Number(e.target.value); syncOverlayStudioUI(); });
  $('ovScale').addEventListener('input', (e) => { state.overlay.scale = Number(e.target.value); syncOverlayStudioUI(); });

  document.querySelectorAll('#ovMetricsChips .chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const m = chip.dataset.metric;
      if (m === 'chroma') {
        state.overlay.chroma = !state.overlay.chroma;
      } else {
        const idx = state.overlay.metrics.indexOf(m);
        if (idx >= 0) state.overlay.metrics.splice(idx, 1);
        else state.overlay.metrics.push(m);
      }
      syncOverlayStudioUI();
    });
  });

  window.addEventListener('resize', () => {
    if (state.latest) renderAll();
  });

  syncOverlayStudioUI();
  connectStream();
}

init();

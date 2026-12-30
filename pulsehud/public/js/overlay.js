/**
 * PulseHUD Standalone Overlay Controller
 * Frameless, transparent-ready HUD designed for:
 *  - Document Picture-in-Picture (Always-On-Top over borderless games & apps)
 *  - OBS Browser Source (transparent background or chroma green)
 *  - Standalone pinned popup windows (PowerToys Win+Ctrl+T)
 *
 * URL params:
 *   ?layout=bar|pill|card|stack
 *   ?theme=cyber|emerald|amber|mono|stealth
 *   ?opacity=0.25..1.0
 *   ?scale=0.75..1.5
 *   ?metrics=ram,cpu,gpu,vram,cputemp,power,graph,alerts
 *   ?chroma=1   (green screen background)
 *   ?demo=1     (simulation mode)
 *   ?preview=1  (centered iframe preview mode)
 *   ?pip=1      (Document PiP mode)
 */

import { drawSparkline } from './charts.js';

const params = new URLSearchParams(location.search);
const LAYOUTS = ['bar', 'pill', 'card', 'stack'];
const THEMES = ['cyber', 'emerald', 'amber', 'mono', 'stealth'];

const cfg = {
  layout: LAYOUTS.includes(params.get('layout')) ? params.get('layout') : 'card',
  theme: THEMES.includes(params.get('theme')) ? params.get('theme') : 'cyber',
  opacity: clamp(Number(params.get('opacity') ?? 0.84), 0.2, 1),
  scale: clamp(Number(params.get('scale') ?? 1), 0.65, 1.8),
  metrics: (params.get('metrics') || 'ram,cpu,gpu,vram,graph,alerts')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  chroma: params.get('chroma') === '1',
  demo: params.get('demo') === '1',
  preview: params.get('preview') === '1',
  pip: params.get('pip') === '1',
  solid: params.get('solid') === '1',
};

const anchor = document.getElementById('hudAnchor');
const shell = document.getElementById('hudShell');
const metricsEl = document.getElementById('hudMetrics');
const graphWrap = document.getElementById('hudGraphWrap');
const sparkCanvas = document.getElementById('hudSparkCanvas');
const alertBar = document.getElementById('hudAlertBar');
const modeBadge = document.getElementById('hudModeBadge');

let ramHistory = [];
let eventSource = null;
let demoTimer = null;
let demoTick = 0;

function clamp(v, min, max) {
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min;
}

function applyAppearance() {
  document.body.classList.toggle('chroma', cfg.chroma && !cfg.pip);
  document.body.classList.toggle('pip-mode', cfg.pip);
  document.body.classList.toggle('solid-preview', cfg.solid && !cfg.chroma);

  shell.className = `hud-shell layout-${cfg.layout} theme-${cfg.theme}`;
  shell.style.setProperty('--hud-opacity', String(cfg.opacity));

  if (cfg.preview) {
    anchor.classList.add('centered-mode');
    anchor.style.transform = `scale(${Math.min(cfg.scale, 1)})`;
    anchor.style.transformOrigin = 'center center';
  } else if (cfg.pip) {
    anchor.style.transform = 'none';
  } else {
    anchor.style.transform = `scale(${cfg.scale})`;
  }

  graphWrap.style.display = cfg.metrics.includes('graph') ? '' : 'none';
  modeBadge.textContent = cfg.demo ? 'SIM' : 'LIVE';
}

function colorForTemp(c) {
  if (c === null || !Number.isFinite(c)) return '';
  if (c >= 87) return 'color-crit';
  if (c >= 80) return 'color-warn';
  return 'color-gpu';
}

function colorForPct(p) {
  if (p === null || !Number.isFinite(p)) return '';
  if (p >= 90) return 'color-crit';
  if (p >= 80) return 'color-warn';
  return '';
}

function renderSnapshot(snap) {
  if (!snap) return;
  const ramPct = snap.memory?.usedPct ?? 0;
  ramHistory.push(ramPct);
  if (ramHistory.length > 60) ramHistory.shift();

  const items = [];
  const pushItem = (key, label, valueText, subText, barPct, colorClass, barColor) => {
    items.push(`
      <div class="hud-item">
        <span class="hud-k">${label}</span>
        <span class="hud-v ${colorClass}">${valueText}</span>
        ${subText ? `<span class="hud-sub">${subText}</span>` : ''}
        <div class="hud-mini-bar"><div class="hud-mini-fill" style="width:${Math.max(0, Math.min(100, barPct || 0))}%;background:${barColor}"></div></div>
      </div>`);
  };

  if (cfg.metrics.includes('ram')) {
    const usedG = (snap.memory.usedMB / 1024).toFixed(1);
    const totG = (snap.memory.totalMB / 1024).toFixed(0);
    pushItem('ram', 'RAM', `${ramPct.toFixed(0)}%`, `${usedG}/${totG}G`, ramPct, colorForPct(ramPct) || 'color-ram', ramPct >= 90 ? '#f87171' : ramPct >= 80 ? '#fbbf24' : '#22d3ee');
  }
  if (cfg.metrics.includes('cpu')) {
    const cpuPct = snap.cpu?.totalPct ?? 0;
    pushItem('cpu', 'CPU', `${cpuPct.toFixed(0)}%`, snap.cpu?.speedMhz ? `${(snap.cpu.speedMhz / 1000).toFixed(1)}GHz` : '', cpuPct, colorForPct(cpuPct) || 'color-cpu', '#60a5fa');
  }
  if (cfg.metrics.includes('gpu')) {
    const gt = snap.gpu?.tempC ?? null;
    pushItem('gpu', 'GPU', gt !== null ? `${Math.round(gt)}°C` : 'N/A', snap.gpu?.utilizationPct != null ? `${snap.gpu.utilizationPct}% util` : '', gt !== null ? ((gt - 20) / 80) * 100 : 0, colorForTemp(gt), gt >= 87 ? '#f87171' : gt >= 80 ? '#fbbf24' : '#34d399');
  }
  if (cfg.metrics.includes('vram')) {
    const vp = snap.gpu?.vramPct ?? null;
    const vu = snap.gpu?.vramUsedMB != null ? `${(snap.gpu.vramUsedMB / 1024).toFixed(1)}G` : '';
    pushItem('vram', 'VRAM', vp !== null ? `${Math.round(vp)}%` : 'N/A', vu, vp || 0, colorForPct(vp) || 'color-vram', '#a78bfa');
  }
  if (cfg.metrics.includes('cputemp')) {
    const ct = snap.thermals?.cpuTempC ?? null;
    pushItem('cputemp', 'CPU°', ct !== null ? `${Math.round(ct)}°C` : 'N/A', '', ct !== null ? ((ct - 20) / 80) * 100 : 0, colorForTemp(ct), '#fbbf24');
  }
  if (cfg.metrics.includes('power')) {
    const pw = snap.gpu?.powerW ?? null;
    pushItem('power', 'PWR', pw !== null ? `${Math.round(pw)}W` : 'N/A', '', pw !== null ? Math.min(100, (pw / 150) * 100) : 0, '', '#94a3b8');
  }

  const isHorizontal = cfg.layout === 'bar' || cfg.layout === 'pill';
  metricsEl.innerHTML = isHorizontal ? items.join('<span class="hud-sep"></span>') : items.join('');

  if (cfg.metrics.includes('graph')) {
    const color = ramPct >= 90 ? '#f87171' : ramPct >= 80 ? '#fbbf24' : '#22d3ee';
    drawSparkline(sparkCanvas, ramHistory, { color, min: 0, max: 100, lineWidth: 1.8, fillAlpha: 0.25 });
  }

  // Alert state glow & bar
  const gpuTemp = snap.gpu?.tempC ?? 0;
  const cpuTemp = snap.thermals?.cpuTempC ?? 0;
  let sev = '';
  let msg = '';
  if (ramPct >= 92 || gpuTemp >= 87 || cpuTemp >= 92) {
    sev = 'crit';
    msg = ramPct >= 92 ? `CRITICAL RAM ${ramPct.toFixed(0)}%` : `THERMAL LIMIT ${Math.round(Math.max(gpuTemp, cpuTemp))}°C`;
  } else if (ramPct >= 85 || gpuTemp >= 80 || cpuTemp >= 83) {
    sev = 'warn';
    msg = ramPct >= 85 ? `High RAM ${ramPct.toFixed(0)}%` : `Warm ${Math.round(Math.max(gpuTemp, cpuTemp))}°C`;
  } else if (snap.analytics?.leakSuspected) {
    sev = 'warn';
    msg = `RAM growing +${Math.round(snap.analytics.ramSlopeMBMin)} MB/m`;
  }

  shell.classList.remove('alert-warn', 'alert-crit');
  if (sev && cfg.metrics.includes('alerts')) {
    shell.classList.add(sev === 'crit' ? 'alert-crit' : 'alert-warn');
    alertBar.className = `hud-alert-bar show ${sev === 'crit' ? 'crit' : ''}`;
    alertBar.textContent = `▲ ${msg}`;
  } else {
    alertBar.className = 'hud-alert-bar';
  }
}

// ---------------------------------------------------------------------------
// Live SSE or Demo Mode
// ---------------------------------------------------------------------------
function startLive() {
  stopDemo();
  if (eventSource) eventSource.close();
  eventSource = new EventSource('/api/stream');
  eventSource.addEventListener('init', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (Array.isArray(data.history)) {
        ramHistory = data.history.slice(-60).map((h) => h.memory?.usedPct ?? 0);
      }
      if (data.snapshot) renderSnapshot(data.snapshot);
    } catch {
      // Ignore
    }
  });
  eventSource.addEventListener('telemetry', (ev) => {
    if (cfg.demo) return;
    try {
      renderSnapshot(JSON.parse(ev.data));
    } catch {
      // Ignore
    }
  });
  eventSource.onerror = () => {
    modeBadge.textContent = 'RETRY';
  };
}

function startDemo() {
  if (eventSource) eventSource.close();
  cfg.demo = true;
  applyAppearance();
  const tick = () => {
    demoTick++;
    const w = Math.sin(demoTick / 6);
    const ramPct = 68 + w * 18;
    renderSnapshot({
      memory: { totalMB: 16384, usedMB: (ramPct / 100) * 16384, usedPct: ramPct },
      cpu: { totalPct: 54 + w * 22, speedMhz: 4200 },
      gpu: { tempC: 72 + w * 13, vramUsedMB: 4120, vramTotalMB: 6144, vramPct: 67 + w * 15, utilizationPct: Math.round(78 + w * 14), powerW: Math.round(92 + w * 19) },
      thermals: { cpuTempC: 69 + w * 12 },
      analytics: { leakSuspected: false, ramSlopeMBMin: 0 },
    });
  };
  tick();
  clearInterval(demoTimer);
  demoTimer = setInterval(tick, 1000);
}

function stopDemo() {
  clearInterval(demoTimer);
  demoTimer = null;
}

// ---------------------------------------------------------------------------
// Dragging, shortcuts, opacity wheel
// ---------------------------------------------------------------------------
if (!cfg.preview && !cfg.pip) {
  let dragging = false;
  let ox = 0;
  let oy = 0;
  anchor.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    dragging = true;
    anchor.classList.add('dragging');
    const r = anchor.getBoundingClientRect();
    ox = e.clientX - r.left;
    oy = e.clientY - r.top;
    anchor.setPointerCapture(e.pointerId);
  });
  anchor.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    anchor.style.left = `${Math.max(0, e.clientX - ox)}px`;
    anchor.style.top = `${Math.max(0, e.clientY - oy)}px`;
  });
  anchor.addEventListener('pointerup', () => {
    dragging = false;
    anchor.classList.remove('dragging');
  });
}

document.addEventListener('wheel', (e) => {
  if (cfg.preview) return;
  cfg.opacity = clamp(cfg.opacity + (e.deltaY < 0 ? 0.05 : -0.05), 0.25, 1);
  applyAppearance();
}, { passive: true });

function cycleLayout() {
  const i = LAYOUTS.indexOf(cfg.layout);
  cfg.layout = LAYOUTS[(i + 1) % LAYOUTS.length];
  applyAppearance();
}

function cycleTheme() {
  const i = THEMES.indexOf(cfg.theme);
  cfg.theme = THEMES[(i + 1) % THEMES.length];
  applyAppearance();
}

document.getElementById('btnCycleLayout').addEventListener('click', cycleLayout);
document.getElementById('btnCycleTheme').addEventListener('click', cycleTheme);
document.getElementById('btnToggleDemo').addEventListener('click', () => {
  if (cfg.demo) {
    cfg.demo = false;
    applyAppearance();
    startLive();
  } else {
    startDemo();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() === 'l') cycleLayout();
  if (e.key.toLowerCase() === 't') cycleTheme();
});

applyAppearance();
if (cfg.demo) startDemo();
else startLive();

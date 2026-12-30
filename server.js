/**
 * PulseHUD — Zero-dependency real-time system memory & thermal telemetry server.
 * Serves the Analyzer Dashboard, standalone Overlay HUD, SSE stream, and REST APIs.
 *
 * Probes available hardware telemetry without external npm packages:
 *  - OS memory & CPU (Node `os` module — always available)
 *  - Windows CIM/WMI detailed memory (standby/cache, committed, pools, pagefile)
 *  - NVIDIA GPU via `nvidia-smi` (temp, VRAM, utilization, power, clock, fan)
 *  - LibreHardwareMonitor / OpenHardwareMonitor HTTP API (localhost:8085/data.json)
 *  - Windows WMI thermal zones & OHM/LHM namespaces
 *  - Linux /proc/meminfo & /sys/class/thermal fallback
 *  - Top memory-consuming processes
 *
 * Never fabricates unavailable hardware readings: missing sensors return null with
 * explicit source status. Optional simulation mode is toggled explicitly by the client.
 */

'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { URL } = require('node:url');

const PORT = Number(process.env.PORT) || 4177;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_HISTORY = 360; // ~6 minutes at 1 Hz
const SAMPLE_INTERVAL_MS = Math.max(500, Math.min(5000, Number(process.env.SAMPLE_MS) || 1000));
const PROC_INTERVAL_MS = 3000;
const CIM_MEM_INTERVAL_MS = 2000;
const THERMAL_INTERVAL_MS = 2500;
const LHM_URL = process.env.LHM_URL || 'http://127.0.0.1:8085/data.json';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const isWindows = process.platform === 'win32';
const isLinux = process.platform === 'linux';

// ---------------------------------------------------------------------------
// State & caches
// ---------------------------------------------------------------------------
let prevCpuSnapshot = captureCpuTicks();
let history = [];
let alertLog = [];
let lastAlertAt = new Map();
let processBaseline = new Map(); // pid -> first seen memMB
let previousProcessMap = new Map(); // pid -> last memMB
let lastSnapshot = null;

const sensorCache = {
  gpu: { available: false, data: null, error: null, updatedAt: 0 },
  winMem: { available: false, data: null, error: null, updatedAt: 0 },
  thermal: {
    cpuTempC: null,
    cpuSource: null,
    diskTempC: null,
    diskSource: null,
    moboTempC: null,
    moboSource: null,
    gpuHotspotC: null,
    zones: [],
    lhmAvailable: false,
    lhmError: null,
    acpiAvailable: false,
    acpiError: null,
    updatedAt: 0,
  },
  processes: { available: false, list: [], error: null, updatedAt: 0 },
  diagnostics: {
    platform: process.platform,
    hostname: os.hostname(),
    cpuModel: (os.cpus()[0]?.model || 'Unknown CPU').trim(),
    cpuCores: os.cpus().length,
    totalRamMB: Math.round(os.totalmem() / 1048576),
    nvidiaSmi: false,
    winCimMemory: false,
    lhmHttp: false,
    wmiThermal: false,
    processes: false,
    notes: [],
  },
};

const sseClients = new Set();

// ---------------------------------------------------------------------------
// Safe command execution helpers
// ---------------------------------------------------------------------------
function runCmd(file, args, timeoutMs = 2500) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(Object.assign(err, { stderr: String(stderr || '') }));
          return;
        }
        resolve(String(stdout || ''));
      }
    );
  });
}

function runPowerShell(script, timeoutMs = 3500) {
  return runCmd(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    timeoutMs
  );
}

function fetchJsonWithTimeout(urlStr, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 4 * 1024 * 1024) {
          req.destroy(new Error('Response too large'));
        }
      });
      res.on('end', () => {
        try {
          resolve(JSON.parse(raw));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Timeout')));
    req.on('error', reject);
  });
}

function toNum(val) {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s === '[N/A]' || s === 'N/A' || s === '[Not Supported]') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function round(n, digits = 1) {
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

// ---------------------------------------------------------------------------
// CPU sampling (cross-platform, zero dependency)
// ---------------------------------------------------------------------------
function captureCpuTicks() {
  const cpus = os.cpus();
  return cpus.map((c) => {
    const t = c.times;
    const idle = t.idle;
    const total = t.user + t.nice + t.sys + t.idle + t.irq;
    return { idle, total, speed: c.speed };
  });
}

function computeCpuUsage() {
  const current = captureCpuTicks();
  const prev = prevCpuSnapshot;
  prevCpuSnapshot = current;

  let totalDelta = 0;
  let idleDelta = 0;
  const cores = [];

  for (let i = 0; i < current.length; i++) {
    const c = current[i];
    const p = prev[i] || c;
    const td = c.total - p.total;
    const id = c.idle - p.idle;
    totalDelta += td;
    idleDelta += id;
    const pct = td > 0 ? Math.max(0, Math.min(100, (1 - id / td) * 100)) : 0;
    cores.push(round(pct, 1));
  }

  const totalPct = totalDelta > 0 ? Math.max(0, Math.min(100, (1 - idleDelta / totalDelta) * 100)) : 0;
  const avgSpeed = current.length
    ? Math.round(current.reduce((a, b) => a + (b.speed || 0), 0) / current.length)
    : null;

  return {
    totalPct: round(totalPct, 1),
    cores,
    coreCount: current.length,
    speedMhz: avgSpeed,
    model: (os.cpus()[0]?.model || 'Unknown CPU').trim(),
  };
}

// ---------------------------------------------------------------------------
// GPU probe (nvidia-smi)
// ---------------------------------------------------------------------------
let gpuInFlight = false;
async function probeGpu() {
  if (gpuInFlight) return;
  gpuInFlight = true;
  try {
    const out = await runCmd(
      'nvidia-smi',
      [
        '--query-gpu=name,temperature.gpu,memory.used,memory.total,utilization.gpu,fan.speed,power.draw,clocks.gr,clocks.mem',
        '--format=csv,noheader,nounits',
      ],
      2500
    );
    const firstLine = out.trim().split(/\r?\n/)[0];
    if (!firstLine) throw new Error('Empty nvidia-smi output');
    const parts = firstLine.split(',').map((s) => s.trim());
    const vramUsedMB = toNum(parts[2]);
    const vramTotalMB = toNum(parts[3]);
    sensorCache.gpu = {
      available: true,
      error: null,
      updatedAt: Date.now(),
      data: {
        name: parts[0] || 'NVIDIA GPU',
        tempC: toNum(parts[1]),
        vramUsedMB,
        vramTotalMB,
        vramPct: vramUsedMB !== null && vramTotalMB ? round((vramUsedMB / vramTotalMB) * 100, 1) : null,
        utilizationPct: toNum(parts[4]),
        fanPct: toNum(parts[5]),
        powerW: toNum(parts[6]),
        clockMhz: toNum(parts[7]),
        memClockMhz: toNum(parts[8]),
        source: 'nvidia-smi',
      },
    };
    sensorCache.diagnostics.nvidiaSmi = true;
  } catch (err) {
    sensorCache.gpu.available = false;
    sensorCache.gpu.error = err.code === 'ENOENT' ? 'nvidia-smi not found' : err.message;
    sensorCache.diagnostics.nvidiaSmi = false;
  } finally {
    gpuInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Detailed Windows memory probe (CIM)
// ---------------------------------------------------------------------------
let winMemInFlight = false;
async function probeWinMemory() {
  if (!isWindows || winMemInFlight) return;
  winMemInFlight = true;
  try {
    const ps = [
      '$os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop',
      '$pf = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory -ErrorAction SilentlyContinue',
      '[PSCustomObject]@{',
      '  TotalVisibleKB = $os.TotalVisibleMemorySize',
      '  FreePhysicalKB = $os.FreePhysicalMemory',
      '  TotalVirtualKB = $os.TotalVirtualMemorySize',
      '  FreeVirtualKB = $os.FreeVirtualMemory',
      '  CommittedBytes = if ($pf) { $pf.CommittedBytes } else { $null }',
      '  CommitLimit = if ($pf) { $pf.CommitLimit } else { $null }',
      '  CacheBytes = if ($pf) { $pf.CacheBytes } else { $null }',
      '  StandbyCacheMB = if ($pf) { [math]::Round((($pf.StandbyCacheCoreBytes + $pf.StandbyCacheNormalPriorityBytes + $pf.StandbyCacheReserveBytes)/1MB), 1) } else { $null }',
      '  ModifiedMB = if ($pf) { [math]::Round(($pf.ModifiedPageListBytes/1MB), 1) } else { $null }',
      '  PoolPagedMB = if ($pf) { [math]::Round(($pf.PoolPagedBytes/1MB), 1) } else { $null }',
      '  PoolNonpagedMB = if ($pf) { [math]::Round(($pf.PoolNonpagedBytes/1MB), 1) } else { $null }',
      '  PageFaultsPerSec = if ($pf) { $pf.PageFaultsPersec } else { $null }',
      '  PagesPerSec = if ($pf) { $pf.PagesPersec } else { $null }',
      '} | ConvertTo-Json -Compress',
    ].join('\n');
    const out = await runPowerShell(ps, 3500);
    const parsed = JSON.parse(out.trim());
    const committedMB = parsed.CommittedBytes != null ? round(Number(parsed.CommittedBytes) / 1048576, 1) : null;
    const commitLimitMB = parsed.CommitLimit != null ? round(Number(parsed.CommitLimit) / 1048576, 1) : null;
    const totalVirtualMB = parsed.TotalVirtualKB != null ? round(Number(parsed.TotalVirtualKB) / 1024, 1) : null;
    const freeVirtualMB = parsed.FreeVirtualKB != null ? round(Number(parsed.FreeVirtualKB) / 1024, 1) : null;
    const usedVirtualMB =
      totalVirtualMB !== null && freeVirtualMB !== null ? round(totalVirtualMB - freeVirtualMB, 1) : null;
    const totalRamMB = parsed.TotalVisibleKB != null ? round(Number(parsed.TotalVisibleKB) / 1024, 1) : null;
    const pagefileTotalMB =
      commitLimitMB !== null && totalRamMB !== null ? Math.max(0, round(commitLimitMB - totalRamMB, 1)) : null;

    sensorCache.winMem = {
      available: true,
      error: null,
      updatedAt: Date.now(),
      data: {
        committedMB: committedMB ?? usedVirtualMB,
        commitLimitMB: commitLimitMB ?? totalVirtualMB,
        cacheMB: parsed.CacheBytes != null ? round(Number(parsed.CacheBytes) / 1048576, 1) : null,
        standbyMB: toNum(parsed.StandbyCacheMB),
        modifiedMB: toNum(parsed.ModifiedMB),
        poolPagedMB: toNum(parsed.PoolPagedMB),
        poolNonpagedMB: toNum(parsed.PoolNonpagedMB),
        pageFaultsPerSec: toNum(parsed.PageFaultsPerSec),
        pagesPerSec: toNum(parsed.PagesPerSec),
        pagefileTotalMB,
      },
    };
    sensorCache.diagnostics.winCimMemory = true;
  } catch (err) {
    sensorCache.winMem.available = false;
    sensorCache.winMem.error = err.message.split('\n')[0];
    sensorCache.diagnostics.winCimMemory = false;
  } finally {
    winMemInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// LibreHardwareMonitor / OpenHardwareMonitor JSON tree parser
// ---------------------------------------------------------------------------
function extractLhmTemps(node, trail = [], out = []) {
  if (!node || typeof node !== 'object') return out;
  const label = String(node.Text || '');
  const nextTrail = label ? [...trail, label] : trail;
  const valStr = String(node.Value || '');
  const isTemp = valStr.includes('°C') || String(node.ImageURL || '').toLowerCase().includes('temperature');
  if (isTemp && valStr) {
    const m = valStr.match(/-?\d+(?:\.\d+)?/);
    if (m) {
      const c = Number(m[0]);
      if (Number.isFinite(c) && c > 0 && c < 130) {
        out.push({
          name: label,
          path: nextTrail.join(' / '),
          tempC: round(c, 1),
          source: 'LibreHardwareMonitor',
        });
      }
    }
  }
  if (Array.isArray(node.Children)) {
    for (const child of node.Children) extractLhmTemps(child, nextTrail, out);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Thermal probe (LHM HTTP -> WMI LHM/OHM -> ACPI Thermal Zone -> Linux sysfs)
// ---------------------------------------------------------------------------
let thermalInFlight = false;
async function probeThermals() {
  if (thermalInFlight) return;
  thermalInFlight = true;
  const t = sensorCache.thermal;
  let zones = [];
  let cpuTempC = null;
  let cpuSource = null;
  let diskTempC = null;
  let diskSource = null;
  let moboTempC = null;
  let moboSource = null;
  let gpuHotspotC = null;

  try {
    // 1. Try LibreHardwareMonitor / OpenHardwareMonitor HTTP API
    try {
      const data = await fetchJsonWithTimeout(LHM_URL, 900);
      const temps = extractLhmTemps(data);
      if (temps.length > 0) {
        t.lhmAvailable = true;
        t.lhmError = null;
        sensorCache.diagnostics.lhmHttp = true;
        zones = temps;
        for (const item of temps) {
          const p = item.path.toLowerCase();
          if (
            cpuTempC === null &&
            (p.includes('cpu package') || p.includes('core (tctl/tdie)') || p.includes('core max') || p.includes('cpu die'))
          ) {
            cpuTempC = item.tempC;
            cpuSource = 'LibreHardwareMonitor';
          }
          if (gpuHotspotC === null && (p.includes('hot spot') || p.includes('hotspot'))) {
            gpuHotspotC = item.tempC;
          }
          if (diskTempC === null && (p.includes('nvme') || p.includes('ssd') || p.includes('hdd') || p.includes('drive'))) {
            diskTempC = item.tempC;
            diskSource = 'LibreHardwareMonitor';
          }
          if (
            moboTempC === null &&
            (p.includes('motherboard') || p.includes('system') || p.includes('chipset') || p.includes('vrm'))
          ) {
            moboTempC = item.tempC;
            moboSource = 'LibreHardwareMonitor';
          }
        }
        if (cpuTempC === null) {
          const fallbackCpu = temps.find((x) => x.path.toLowerCase().includes('cpu'));
          if (fallbackCpu) {
            cpuTempC = fallbackCpu.tempC;
            cpuSource = 'LibreHardwareMonitor';
          }
        }
      }
    } catch (err) {
      t.lhmAvailable = false;
      t.lhmError = err.message;
      sensorCache.diagnostics.lhmHttp = false;
    }

    // 2. Fallback: Windows WMI (MSAcpi_ThermalZoneTemperature + LHM/OHM WMI)
    if (isWindows && cpuTempC === null) {
      try {
        const ps = [
          '$res = @()',
          '$lhm = Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor -Filter "SensorType=\'Temperature\'" -ErrorAction SilentlyContinue',
          'if (-not $lhm) { $lhm = Get-CimInstance -Namespace root/OpenHardwareMonitor -ClassName Sensor -Filter "SensorType=\'Temperature\'" -ErrorAction SilentlyContinue }',
          'if ($lhm) {',
          '  foreach ($s in $lhm) {',
          '    $res += [PSCustomObject]@{ Name=$s.Name; Parent=$s.Parent; TempC=[math]::Round($s.Value,1); Source="WMI-HardwareMonitor" }',
          '  }',
          '}',
          '$acpi = Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop',
          'foreach ($z in $acpi) {',
          '  $c = [math]::Round(($z.CurrentTemperature / 10) - 273.15, 1)',
          '  if ($c -gt 0 -and $c -lt 130) {',
          '    $res += [PSCustomObject]@{ Name=$z.InstanceName; Parent="ACPI"; TempC=$c; Source="WMI-ACPI" }',
          '  }',
          '}',
          '$res | ConvertTo-Json -Compress',
        ].join('\n');
        const out = await runPowerShell(ps, 3200);
        const trimmed = out.trim();
        if (trimmed) {
          const parsed = JSON.parse(trimmed);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          const wmiZones = list
            .filter((x) => x && Number.isFinite(Number(x.TempC)))
            .map((x) => ({
              name: String(x.Name || 'Zone'),
              path: `${x.Parent || 'WMI'} / ${x.Name || 'Zone'}`,
              tempC: round(Number(x.TempC), 1),
              source: String(x.Source || 'WMI'),
            }));
          if (wmiZones.length > 0) {
            t.acpiAvailable = true;
            t.acpiError = null;
            sensorCache.diagnostics.wmiThermal = true;
            zones = [...zones, ...wmiZones];
            const pkg = wmiZones.find((z) => /cpu package|tctl|core max/i.test(z.name));
            const anyCpu = pkg || wmiZones.find((z) => /cpu/i.test(z.name)) || wmiZones[0];
            if (anyCpu && cpuTempC === null) {
              cpuTempC = anyCpu.tempC;
              cpuSource = anyCpu.source;
            }
          }
        }
      } catch (err) {
        t.acpiAvailable = false;
        t.acpiError = err.message.split('\n')[0];
        sensorCache.diagnostics.wmiThermal = false;
      }
    }

    // 3. Fallback: Linux sysfs thermal zones
    if (isLinux && cpuTempC === null) {
      try {
        const thermalRoot = '/sys/class/thermal';
        if (fs.existsSync(thermalRoot)) {
          const entries = fs.readdirSync(thermalRoot).filter((d) => d.startsWith('thermal_zone'));
          for (const d of entries) {
            const tempPath = path.join(thermalRoot, d, 'temp');
            const typePath = path.join(thermalRoot, d, 'type');
            if (!fs.existsSync(tempPath)) continue;
            const raw = Number(fs.readFileSync(tempPath, 'utf8').trim());
            const type = fs.existsSync(typePath) ? fs.readFileSync(typePath, 'utf8').trim() : d;
            if (!Number.isFinite(raw)) continue;
            const c = round(raw > 1000 ? raw / 1000 : raw, 1);
            if (c > 0 && c < 130) {
              zones.push({ name: type, path: `sysfs / ${type}`, tempC: c, source: 'sysfs' });
              if (cpuTempC === null && /x86_pkg|cpu|k10temp|coretemp/i.test(type)) {
                cpuTempC = c;
                cpuSource = 'sysfs';
              }
            }
          }
          if (cpuTempC === null && zones.length > 0) {
            cpuTempC = zones[0].tempC;
            cpuSource = 'sysfs';
          }
        }
      } catch {
        // Ignore
      }
    }

    t.cpuTempC = cpuTempC;
    t.cpuSource = cpuSource;
    t.diskTempC = diskTempC;
    t.diskSource = diskSource;
    t.moboTempC = moboTempC;
    t.moboSource = moboSource;
    t.gpuHotspotC = gpuHotspotC;
    t.zones = zones.slice(0, 24);
    t.updatedAt = Date.now();
  } finally {
    thermalInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Top memory-consuming processes probe
// ---------------------------------------------------------------------------
let procInFlight = false;
async function probeProcesses() {
  if (procInFlight) return;
  procInFlight = true;
  try {
    let list = [];
    if (isWindows) {
      const ps = [
        'Get-Process |',
        '  Where-Object { $_.Id -ne 0 } |',
        '  Sort-Object WorkingSet64 -Descending |',
        '  Select-Object -First 14 Name,Id,',
        '    @{N="MemMB";E={[math]::Round($_.WorkingSet64/1MB,1)}},',
        '    @{N="PrivateMB";E={[math]::Round($_.PrivateMemorySize64/1MB,1)}},',
        '    @{N="CpuSec";E={[math]::Round(($_.CPU | ForEach-Object { if ($_ -ne $null) { $_ } else { 0 } }),1)}},',
        '    @{N="Threads";E={$_.Threads.Count}} |',
        '  ConvertTo-Json -Compress',
      ].join(' ');
      const out = await runPowerShell(ps, 3500);
      const parsed = JSON.parse(out.trim() || '[]');
      const arr = Array.isArray(parsed) ? parsed : [parsed];
      list = arr
        .filter((p) => p && p.Name)
        .map((p) => ({
          name: String(p.Name),
          pid: Number(p.Id) || 0,
          memMB: round(Number(p.MemMB) || 0, 1),
          privateMB: round(Number(p.PrivateMB) || 0, 1),
          cpuSec: round(Number(p.CpuSec) || 0, 1),
          threads: Number(p.Threads) || 0,
        }));
    } else {
      const out = await runCmd('ps', ['-eo', 'pid,comm,rss,%cpu', '--sort=-rss'], 2000);
      const lines = out.trim().split(/\r?\n/).slice(1, 15);
      list = lines
        .map((line) => {
          const m = line.trim().match(/^(\d+)\s+(\S+)\s+(\d+)\s+([\d.]+)/);
          if (!m) return null;
          return {
            pid: Number(m[1]),
            name: m[2],
            memMB: round(Number(m[3]) / 1024, 1),
            privateMB: null,
            cpuSec: round(Number(m[4]), 1),
            threads: null,
          };
        })
        .filter(Boolean);
    }

    // Track per-process growth since server started / last tick
    const activePids = new Set();
    for (const p of list) {
      activePids.add(p.pid);
      if (!processBaseline.has(p.pid)) {
        processBaseline.set(p.pid, p.memMB);
      }
      const prevMem = previousProcessMap.get(p.pid) ?? p.memMB;
      const baseMem = processBaseline.get(p.pid) ?? p.memMB;
      p.deltaMB = round(p.memMB - prevMem, 1);
      p.growthMB = round(p.memMB - baseMem, 1);
      previousProcessMap.set(p.pid, p.memMB);
    }
    // Prune exited PIDs occasionally
    if (processBaseline.size > 200) {
      for (const pid of processBaseline.keys()) {
        if (!activePids.has(pid)) {
          processBaseline.delete(pid);
          previousProcessMap.delete(pid);
        }
      }
    }

    sensorCache.processes = {
      available: list.length > 0,
      list,
      error: null,
      updatedAt: Date.now(),
    };
    sensorCache.diagnostics.processes = list.length > 0;
  } catch (err) {
    sensorCache.processes.available = false;
    sensorCache.processes.error = err.message.split('\n')[0];
    sensorCache.diagnostics.processes = false;
  } finally {
    procInFlight = false;
  }
}

// ---------------------------------------------------------------------------
// Analytics Engine: memory pressure, leak slope, spike detection, thermals
// ---------------------------------------------------------------------------
function linearSlopePerMin(samples, selector) {
  const valid = [];
  for (const s of samples) {
    const v = selector(s);
    if (v !== null && Number.isFinite(v)) valid.push({ t: s.ts, v });
  }
  if (valid.length < 10) return 0;
  const t0 = valid[0].t;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (const pt of valid) {
    const x = (pt.t - t0) / 60000; // minutes
    sumX += x;
    sumY += pt.v;
    sumXY += x * pt.v;
    sumXX += x * x;
  }
  const n = valid.length;
  const denom = n * sumXX - sumX * sumX;
  if (denom <= 1e-9) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

function pushAlert(type, severity, title, message, cooldownMs = 20000) {
  const now = Date.now();
  const prev = lastAlertAt.get(type) || 0;
  if (now - prev < cooldownMs) return;
  lastAlertAt.set(type, now);
  const entry = {
    id: `${type}-${now}`,
    ts: now,
    type,
    severity, // 'info' | 'warn' | 'critical'
    title,
    message,
  };
  alertLog.unshift(entry);
  if (alertLog.length > 40) alertLog.length = 40;
}

function computeStats(samples, selector) {
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let count = 0;
  for (const s of samples) {
    const v = selector(s);
    if (v !== null && Number.isFinite(v)) {
      if (v < min) min = v;
      if (v > max) max = v;
      sum += v;
      count++;
    }
  }
  if (!count) return { min: null, max: null, avg: null };
  return { min: round(min, 1), max: round(max, 1), avg: round(sum / count, 1) };
}

function computeAnalytics(current) {
  const recentWindow = history.slice(-60);
  const ramSlopeMBMin = round(linearSlopePerMin(recentWindow, (s) => s.memory.usedMB), 1);
  const gpuTempSlopeMin = round(linearSlopePerMin(recentWindow, (s) => s.gpu?.tempC ?? null), 1);
  const cpuTempSlopeMin = round(linearSlopePerMin(recentWindow, (s) => s.thermals?.cpuTempC ?? null), 1);

  // Spike detection (compare against 10-second-ago reading)
  let spikeDetected = false;
  let spikeDeltaMB = 0;
  if (history.length >= 10) {
    const old = history[history.length - 10];
    spikeDeltaMB = round(current.memory.usedMB - old.memory.usedMB, 1);
    if (spikeDeltaMB > Math.max(450, current.memory.totalMB * 0.045)) {
      spikeDetected = true;
      pushAlert(
        'ram-spike',
        'warn',
        'Memory Surge Detected',
        `RAM jumped +${spikeDeltaMB} MB in the last ~10 seconds.`
      );
    }
  }

  // Memory pressure score (0..100)
  const memPct = current.memory.usedPct;
  const commitPct =
    current.memory.committedMB !== null && current.memory.commitLimitMB
      ? (current.memory.committedMB / current.memory.commitLimitMB) * 100
      : memPct;
  const pressureScore = Math.min(100, Math.round(memPct * 0.72 + commitPct * 0.28));
  let pressureLabel = 'Healthy';
  if (pressureScore >= 90) pressureLabel = 'Critical';
  else if (pressureScore >= 78) pressureLabel = 'High';
  else if (pressureScore >= 60) pressureLabel = 'Elevated';

  if (pressureScore >= 90) {
    pushAlert(
      'ram-critical',
      'critical',
      'Critical Memory Pressure',
      `System RAM is at ${memPct}% (${current.memory.usedMB} / ${current.memory.totalMB} MB). Risk of stuttering or OOM.`
    );
  } else if (pressureScore >= 82) {
    pushAlert(
      'ram-high',
      'warn',
      'High Memory Pressure',
      `System RAM reached ${memPct}%. Consider closing background apps before heavy gaming.`
    );
  }

  // Sustained memory leak / growth heuristic
  const leakSuspected = recentWindow.length >= 30 && ramSlopeMBMin > 180 && memPct > 45;
  if (leakSuspected) {
    pushAlert(
      'ram-leak',
      'warn',
      'Sustained RAM Growth',
      `Memory is climbing at +${ramSlopeMBMin} MB/min — monitor top growing processes for leaks.`,
      45000
    );
  }

  // Thermal alerts
  const gpuTemp = current.gpu?.tempC;
  if (gpuTemp !== null && gpuTemp >= 87) {
    pushAlert('gpu-crit', 'critical', 'GPU Thermal Limit Near', `GPU hit ${gpuTemp}°C — throttling likely.`);
  } else if (gpuTemp !== null && gpuTemp >= 80) {
    pushAlert('gpu-warm', 'warn', 'GPU Running Hot', `GPU reached ${gpuTemp}°C. Check airflow or fan curve.`);
  }

  const cpuTemp = current.thermals?.cpuTempC;
  if (cpuTemp !== null && cpuTemp >= 92) {
    pushAlert('cpu-crit', 'critical', 'CPU Thermal Limit Near', `CPU hit ${cpuTemp}°C — throttling likely.`);
  } else if (cpuTemp !== null && cpuTemp >= 83) {
    pushAlert('cpu-warm', 'warn', 'CPU Running Hot', `CPU reached ${cpuTemp}°C.`);
  }

  if (current.gpu?.vramPct !== null && current.gpu?.vramPct >= 92) {
    pushAlert('vram-high', 'warn', 'VRAM Near Capacity', `GPU VRAM usage at ${current.gpu.vramPct}%.`);
  }

  // Dominant peak temperature
  const gpuMaxSafe = 87;
  const cpuMaxSafe = 95;
  const gpuHeadroomC = gpuTemp !== null ? round(gpuMaxSafe - gpuTemp, 1) : null;
  const cpuHeadroomC = cpuTemp !== null ? round(cpuMaxSafe - cpuTemp, 1) : null;

  // Top growing process
  const growingProc = [...(sensorCache.processes.list || [])]
    .filter((p) => (p.growthMB || 0) > 25)
    .sort((a, b) => (b.growthMB || 0) - (a.growthMB || 0))[0] || null;

  return {
    pressureScore,
    pressureLabel,
    ramSlopeMBMin,
    gpuTempSlopeMin,
    cpuTempSlopeMin,
    spikeDetected,
    spikeDeltaMB,
    leakSuspected,
    gpuHeadroomC,
    cpuHeadroomC,
    growingProc,
    stats: {
      ramPct: computeStats(history, (s) => s.memory.usedPct),
      gpuTempC: computeStats(history, (s) => s.gpu?.tempC ?? null),
      cpuTempC: computeStats(history, (s) => s.thermals?.cpuTempC ?? null),
      vramPct: computeStats(history, (s) => s.gpu?.vramPct ?? null),
    },
    sampleCount: history.length,
  };
}

// ---------------------------------------------------------------------------
// Snapshot builder & broadcast loop
// ---------------------------------------------------------------------------
function buildSnapshot() {
  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const totalMB = round(totalBytes / 1048576, 1);
  const freeMB = round(freeBytes / 1048576, 1);
  const usedMB = round(usedBytes / 1048576, 1);
  const usedPct = round((usedBytes / totalBytes) * 100, 1);

  const wm = sensorCache.winMem.data;
  const cpu = computeCpuUsage();

  const snapshot = {
    ts: Date.now(),
    mode: 'live',
    host: {
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      uptimeSec: Math.round(os.uptime()),
    },
    memory: {
      totalMB,
      usedMB,
      freeMB,
      usedPct,
      committedMB: wm?.committedMB ?? null,
      commitLimitMB: wm?.commitLimitMB ?? null,
      cacheMB: wm?.cacheMB ?? null,
      standbyMB: wm?.standbyMB ?? null,
      modifiedMB: wm?.modifiedMB ?? null,
      poolPagedMB: wm?.poolPagedMB ?? null,
      poolNonpagedMB: wm?.poolNonpagedMB ?? null,
      pageFaultsPerSec: wm?.pageFaultsPerSec ?? null,
      pagesPerSec: wm?.pagesPerSec ?? null,
      pagefileTotalMB: wm?.pagefileTotalMB ?? null,
      source: sensorCache.winMem.available ? 'os + win-cim' : 'os',
    },
    cpu: {
      ...cpu,
      tempC: sensorCache.thermal.cpuTempC,
      tempSource: sensorCache.thermal.cpuSource,
    },
    gpu: sensorCache.gpu.available ? { ...sensorCache.gpu.data } : null,
    thermals: {
      cpuTempC: sensorCache.thermal.cpuTempC,
      cpuSource: sensorCache.thermal.cpuSource,
      gpuTempC: sensorCache.gpu.data?.tempC ?? null,
      gpuHotspotC: sensorCache.thermal.gpuHotspotC,
      diskTempC: sensorCache.thermal.diskTempC,
      diskSource: sensorCache.thermal.diskSource,
      moboTempC: sensorCache.thermal.moboTempC,
      moboSource: sensorCache.thermal.moboSource,
      zones: sensorCache.thermal.zones,
      lhmConnected: sensorCache.thermal.lhmAvailable,
    },
    processes: sensorCache.processes.list,
    sources: {
      memory: sensorCache.winMem.available ? 'Live (OS + CIM)' : 'Live (OS)',
      gpu: sensorCache.gpu.available ? 'Live (nvidia-smi)' : 'Unavailable',
      cpuTemp: sensorCache.thermal.cpuSource || 'Unavailable',
      processes: sensorCache.processes.available ? 'Live' : 'Restricted',
    },
  };

  history.push({
    ts: snapshot.ts,
    memory: { usedMB: snapshot.memory.usedMB, usedPct: snapshot.memory.usedPct, totalMB: snapshot.memory.totalMB },
    cpu: { totalPct: snapshot.cpu.totalPct },
    gpu: snapshot.gpu
      ? { tempC: snapshot.gpu.tempC, vramPct: snapshot.gpu.vramPct, vramUsedMB: snapshot.gpu.vramUsedMB, utilizationPct: snapshot.gpu.utilizationPct }
      : null,
    thermals: { cpuTempC: snapshot.thermals.cpuTempC },
  });
  if (history.length > MAX_HISTORY) history.shift();

  snapshot.analytics = computeAnalytics(snapshot);
  snapshot.alerts = alertLog.slice(0, 12);
  lastSnapshot = snapshot;
  return snapshot;
}

function broadcastSnapshot(snapshot) {
  if (sseClients.size === 0) return;
  const payload = `event: telemetry\ndata: ${JSON.stringify(snapshot)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function buildDiagnostics() {
  const notes = [];
  if (!sensorCache.diagnostics.lhmHttp && isWindows) {
    notes.push(
      'For full CPU package, per-core, NVMe SSD, and motherboard temperatures on Windows, launch LibreHardwareMonitor (free, open-source) and enable Options → Remote Web Server (port 8085). PulseHUD auto-connects!'
    );
  }
  if (!sensorCache.diagnostics.winCimMemory && isWindows) {
    notes.push('Detailed Windows commit/standby/pool metrics are unavailable in this environment; basic OS RAM metrics remain live.');
  }
  if (!sensorCache.diagnostics.nvidiaSmi) {
    notes.push('NVIDIA GPU probe (nvidia-smi) not detected. AMD/Intel GPU temperatures can still be read via LibreHardwareMonitor.');
  }
  return {
    ...sensorCache.diagnostics,
    lhmUrl: LHM_URL,
    errors: {
      gpu: sensorCache.gpu.error,
      winMem: sensorCache.winMem.error,
      lhm: sensorCache.thermal.lhmError,
      wmiThermal: sensorCache.thermal.acpiError,
      processes: sensorCache.processes.error,
    },
    notes,
  };
}

function historyToCsv() {
  const header = 'timestamp_iso,ram_used_mb,ram_pct,cpu_pct,cpu_temp_c,gpu_temp_c,vram_used_mb,vram_pct,gpu_util_pct';
  const rows = history.map((h) => [
    new Date(h.ts).toISOString(),
    h.memory.usedMB,
    h.memory.usedPct,
    h.cpu.totalPct,
    h.thermals?.cpuTempC ?? '',
    h.gpu?.tempC ?? '',
    h.gpu?.vramUsedMB ?? '',
    h.gpu?.vramPct ?? '',
    h.gpu?.utilizationPct ?? '',
  ].join(','));
  return [header, ...rows].join('\n');
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function serveStatic(res, relPath) {
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  const fullPath = path.join(PUBLIC_DIR, safePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(err.code === 'ENOENT' ? 'Not Found' : 'Server Error');
      return;
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });
    res.end(content);
  });
}

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;

  if (pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*',
    });
    res.write(`event: init\ndata: ${JSON.stringify({ history, snapshot: lastSnapshot, diagnostics: buildDiagnostics() })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  if (pathname === '/api/snapshot') {
    sendJson(res, 200, lastSnapshot || buildSnapshot());
    return;
  }

  if (pathname === '/api/history') {
    sendJson(res, 200, { history, alerts: alertLog });
    return;
  }

  if (pathname === '/api/diagnostics') {
    sendJson(res, 200, buildDiagnostics());
    return;
  }

  if (pathname === '/api/alerts/clear' && req.method === 'POST') {
    alertLog = [];
    lastAlertAt.clear();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (pathname === '/api/export') {
    const fmt = (parsedUrl.searchParams.get('format') || 'json').toLowerCase();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    if (fmt === 'csv') {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="pulsehud-${stamp}.csv"`,
      });
      res.end(historyToCsv());
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="pulsehud-${stamp}.json"`,
    });
    res.end(JSON.stringify({ exportedAt: new Date().toISOString(), diagnostics: buildDiagnostics(), alerts: alertLog, history }, null, 2));
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    serveStatic(res, 'index.html');
    return;
  }

  if (pathname === '/overlay' || pathname === '/overlay.html') {
    serveStatic(res, 'overlay.html');
    return;
  }

  serveStatic(res, pathname.replace(/^\/+/, ''));
});

// Kick off initial probes and polling loops
async function startLoops() {
  await Promise.allSettled([probeGpu(), probeWinMemory(), probeThermals(), probeProcesses()]);
  buildSnapshot();

  setInterval(() => {
    probeGpu();
    const snap = buildSnapshot();
    broadcastSnapshot(snap);
  }, SAMPLE_INTERVAL_MS);

  setInterval(probeWinMemory, CIM_MEM_INTERVAL_MS);
  setInterval(probeThermals, THERMAL_INTERVAL_MS);
  setInterval(probeProcesses, PROC_INTERVAL_MS);
}

server.listen(PORT, HOST, () => {
  console.log(`\n  PulseHUD running at  http://${HOST}:${PORT}`);
  console.log(`  Overlay HUD URL      http://${HOST}:${PORT}/overlay`);
  console.log(`  Telemetry SSE        http://${HOST}:${PORT}/api/stream\n`);
  startLoops();
});

# PulseHUD — Memory & Thermal Overlay Analyzer

A zero-dependency real-time web app that monitors **system RAM usage, memory pressure/leaks, top memory-consuming processes, GPU/CPU temperatures, and VRAM** — with a customizable **always-on-top overlay HUD** you can float over games and apps.

## Quick Start

1. Double-click `start.bat` (or run `node server.js` in this folder).
2. Open **http://127.0.0.1:4177** in Chrome, Edge, or any modern browser.
3. Click **Launch Floating Overlay** in the top-right to pop out an always-on-top HUD over borderless games, editors, and apps.

## Overlay Modes

| Mode | Best For | How to Use |
| :--- | :--- | :--- |
| **Always-On-Top PiP** | Borderless-windowed games & desktop apps (Chrome/Edge) | Click **Launch Floating Overlay** |
| **OBS Browser Source** | Fullscreen game capture & streaming | Copy URL from **Overlay HUD Studio**, add as OBS Browser Source (transparent background) |
| **Green Chroma Overlay** | Stream overlays or keyed capture | Toggle **Green Chroma** in Overlay HUD Studio (`?chroma=1`) |
| **Pop-Out HUD Window** | Firefox / Safari / PowerToys users | Click **Pop-Out HUD** and press `Win+Ctrl+T` with PowerToys Always on Top |

### Overlay URL Parameters
```
/overlay?layout=bar|pill|card|stack&theme=cyber|emerald|amber|mono|stealth&opacity=0.84&scale=1.0&metrics=ram,cpu,gpu,vram,cputemp,power,graph,alerts&chroma=0
```

- **Drag** the HUD anywhere inside the overlay window.
- **Scroll wheel** adjusts opacity on the fly.
- Press **`L`** to cycle layout, **`T`** to cycle theme.

## Full Temperature Sensors (Windows)

Out of the box PulseHUD reads:
- **RAM, CPU utilization, per-core load** via Node.js `os`
- **NVIDIA GPU temperature, VRAM, utilization, power draw, clock** via `nvidia-smi`
- **Windows detailed memory** (committed, standby/cache, paged/non-paged pools, page faults/sec) via CIM
- **Top memory-consuming processes** with session growth deltas (leak spotting)

For **CPU Package, per-core, NVMe SSD, and motherboard temperatures** on Windows:
1. Run free, open-source **LibreHardwareMonitor** as Administrator.
2. Enable **Options → Remote Web Server → Run** (port `8085`).
3. PulseHUD auto-detects `http://127.0.0.1:8085/data.json` within 3 seconds.

## API Endpoints
- `GET /` — Analyzer Dashboard
- `GET /overlay` — Standalone Overlay HUD
- `GET /api/stream` — Server-Sent Events live telemetry stream
- `GET /api/snapshot` — Latest telemetry JSON snapshot
- `GET /api/history` — Rolling session history (~6 minutes at 1 Hz)
- `GET /api/diagnostics` — Hardware probe status & tips
- `GET /api/export?format=csv|json` — Download telemetry session

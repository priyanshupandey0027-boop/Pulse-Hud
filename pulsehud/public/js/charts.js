/**
 * PulseHUD Canvas Chart Engine — DPR-aware, zero-dependency, 60fps smooth.
 * Provides: sparklines, dual-axis telemetry timeline with hover crosshair, and arc gauges.
 */

function prepCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.floor(rect.width));
  const height = Math.max(1, Math.floor(rect.height));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
    canvas.width = width * dpr;
    canvas.height = height * dpr;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return { ctx, width, height };
}

export function drawSparkline(canvas, values, opts = {}) {
  if (!canvas) return;
  const { ctx, width, height } = prepCanvas(canvas);
  const color = opts.color || '#22d3ee';
  const min = opts.min ?? 0;
  const max = opts.max ?? 100;
  const lineWidth = opts.lineWidth ?? 1.8;
  const fillAlpha = opts.fillAlpha ?? 0.2;

  const clean = values.map((v) => (Number.isFinite(v) ? v : null));
  if (clean.length < 2) {
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, height - 2);
    ctx.lineTo(width, height - 2);
    ctx.stroke();
    return;
  }

  const padY = 3;
  const usableH = height - padY * 2;
  const stepX = width / Math.max(1, clean.length - 1);
  const toY = (v) => padY + usableH - ((Math.max(min, Math.min(max, v)) - min) / (max - min || 1)) * usableH;

  ctx.beginPath();
  let started = false;
  let firstX = 0;
  let lastX = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = clean[i];
    if (v === null) continue;
    const x = i * stepX;
    const y = toY(v);
    if (!started) {
      ctx.moveTo(x, y);
      firstX = x;
      started = true;
    } else {
      ctx.lineTo(x, y);
    }
    lastX = x;
  }
  if (!started) return;

  ctx.strokeStyle = color;
  ctx.lineWidth = lineWidth;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  if (fillAlpha > 0) {
    ctx.lineTo(lastX, height);
    ctx.lineTo(firstX, height);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, hexToRgba(color, fillAlpha));
    grad.addColorStop(1, hexToRgba(color, 0));
    ctx.fillStyle = grad;
    ctx.fill();
  }
}

export function drawArcGauge(canvas, value, opts = {}) {
  if (!canvas) return;
  const { ctx, width, height } = prepCanvas(canvas);
  const min = opts.min ?? 20;
  const max = opts.max ?? 100;
  const unit = opts.unit ?? '°C';
  const warnAt = opts.warnAt ?? 78;
  const critAt = opts.critAt ?? 88;

  const cx = width / 2;
  const cy = height - 10;
  const radius = Math.min(width / 2 - 10, height - 18);
  const startAngle = Math.PI;
  const endAngle = 2 * Math.PI;

  // Track
  ctx.lineWidth = 9;
  ctx.lineCap = 'round';
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  ctx.beginPath();
  ctx.arc(cx, cy, radius, startAngle, endAngle);
  ctx.stroke();

  if (value !== null && Number.isFinite(value)) {
    const pct = Math.max(0, Math.min(1, (value - min) / (max - min || 1)));
    let color = opts.color || '#34d399';
    if (value >= critAt) color = '#f87171';
    else if (value >= warnAt) color = '#fbbf24';

    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, startAngle, startAngle + pct * Math.PI);
    ctx.stroke();

    ctx.fillStyle = '#e8edf5';
    ctx.font = '700 20px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${Math.round(value)}${unit}`, cx, cy - 6);
  } else {
    ctx.fillStyle = '#667388';
    ctx.font = '600 14px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.fillText('N/A', cx, cy - 8);
  }

  ctx.fillStyle = '#667388';
  ctx.font = '500 9.5px "Inter", system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(`${min}°`, cx - radius - 4, cy + 10);
  ctx.textAlign = 'right';
  ctx.fillText(`${max}°`, cx + radius + 4, cy + 10);
}

export class TimelineChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.hoverIndex = null;
    this.lastSamples = [];
    this.lastSeries = [];
    this.bindEvents();
  }

  bindEvents() {
    this.canvas.addEventListener('mousemove', (e) => {
      if (!this.lastSamples.length) return;
      const rect = this.canvas.getBoundingClientRect();
      const padL = 40;
      const padR = 40;
      const plotW = rect.width - padL - padR;
      const x = e.clientX - rect.left - padL;
      if (x < 0 || x > plotW) {
        this.hoverIndex = null;
      } else {
        const ratio = x / plotW;
        this.hoverIndex = Math.round(ratio * (this.lastSamples.length - 1));
      }
      this.render(this.lastSamples, this.lastSeries, this.lastOpts);
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.hoverIndex = null;
      this.render(this.lastSamples, this.lastSeries, this.lastOpts);
    });
  }

  render(samples, series, opts = {}) {
    this.lastSamples = samples;
    this.lastSeries = series;
    this.lastOpts = opts;

    const { ctx, width, height } = prepCanvas(this.canvas);
    const padL = 40;
    const padR = 40;
    const padT = 14;
    const padB = 26;
    const plotW = Math.max(10, width - padL - padR);
    const plotH = Math.max(10, height - padT - padB);

    // Grid lines
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.font = '500 10px "JetBrains Mono", Consolas, monospace';
    for (let i = 0; i <= 4; i++) {
      const y = padT + (plotH * i) / 4;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + plotW, y);
      ctx.stroke();

      const pctLabel = `${100 - i * 25}%`;
      ctx.fillStyle = '#667388';
      ctx.textAlign = 'right';
      ctx.fillText(pctLabel, padL - 7, y + 3);

      const tempLabel = `${100 - i * 20}°`;
      ctx.textAlign = 'left';
      ctx.fillText(tempLabel, padL + plotW + 7, y + 3);
    }

    // Thermal warning dashed reference (80°C on 20..100 scale)
    const warnY = padT + plotH * (1 - (80 - 20) / 80);
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.35)';
    ctx.beginPath();
    ctx.moveTo(padL, warnY);
    ctx.lineTo(padL + plotW, warnY);
    ctx.stroke();
    ctx.restore();

    if (samples.length < 2) {
      ctx.fillStyle = '#667388';
      ctx.font = '500 12px "Inter", system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Collecting live telemetry samples...', padL + plotW / 2, padT + plotH / 2);
      return;
    }

    // X-axis time labels
    const xTicks = 5;
    ctx.fillStyle = '#667388';
    ctx.font = '500 10px "JetBrains Mono", Consolas, monospace';
    ctx.textAlign = 'center';
    for (let i = 0; i <= xTicks; i++) {
      const idx = Math.round(((samples.length - 1) * i) / xTicks);
      const s = samples[idx];
      if (!s) continue;
      const x = padL + (plotW * i) / xTicks;
      const d = new Date(s.ts);
      const label = d.toTimeString().slice(0, 8);
      ctx.fillText(label, x, height - 7);
    }

    const stepX = plotW / Math.max(1, samples.length - 1);

    // Draw series
    for (const s of series) {
      if (!s.visible) continue;
      const min = s.axis === 'temp' ? 20 : 0;
      const max = s.axis === 'temp' ? 100 : 100;
      const toY = (v) => padT + plotH - ((Math.max(min, Math.min(max, v)) - min) / (max - min)) * plotH;

      ctx.beginPath();
      let started = false;
      let firstX = padL;
      let lastX = padL;
      for (let i = 0; i < samples.length; i++) {
        const val = s.get(samples[i]);
        if (val === null || !Number.isFinite(val)) continue;
        const x = padL + i * stepX;
        const y = toY(val);
        if (!started) {
          ctx.moveTo(x, y);
          firstX = x;
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
        lastX = x;
      }
      if (!started) continue;

      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width || 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (s.dashed) {
        ctx.save();
        ctx.setLineDash([5, 3]);
        ctx.stroke();
        ctx.restore();
      } else {
        ctx.stroke();
      }

      if (s.fill) {
        ctx.lineTo(lastX, padT + plotH);
        ctx.lineTo(firstX, padT + plotH);
        ctx.closePath();
        const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
        grad.addColorStop(0, hexToRgba(s.color, 0.16));
        grad.addColorStop(1, hexToRgba(s.color, 0));
        ctx.fillStyle = grad;
        ctx.fill();
      }
    }

    // Hover crosshair & tooltip
    if (this.hoverIndex !== null && samples[this.hoverIndex]) {
      const idx = this.hoverIndex;
      const sample = samples[idx];
      const hx = padL + idx * stepX;

      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padT);
      ctx.lineTo(hx, padT + plotH);
      ctx.stroke();

      const lines = [new Date(sample.ts).toTimeString().slice(0, 8)];
      for (const s of series) {
        if (!s.visible) continue;
        const val = s.get(sample);
        if (val !== null && Number.isFinite(val)) {
          lines.push({ label: s.label, val: `${val}${s.unit}`, color: s.color });
          const min = s.axis === 'temp' ? 20 : 0;
          const max = s.axis === 'temp' ? 100 : 100;
          const hy = padT + plotH - ((Math.max(min, Math.min(max, val)) - min) / (max - min)) * plotH;
          ctx.fillStyle = s.color;
          ctx.beginPath();
          ctx.arc(hx, hy, 3.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }

      const boxW = 148;
      const boxH = 22 + (lines.length - 1) * 16;
      const bx = hx + 12 + boxW > width - padR ? hx - boxW - 12 : hx + 12;
      const by = padT + 8;

      ctx.fillStyle = 'rgba(10, 14, 22, 0.94)';
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
      ctx.lineWidth = 1;
      roundRect(ctx, bx, by, boxW, boxH, 8);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#93a0b4';
      ctx.font = '600 10px "JetBrains Mono", Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(lines[0], bx + 9, by + 14);

      for (let i = 1; i < lines.length; i++) {
        const item = lines[i];
        const y = by + 14 + i * 16;
        ctx.fillStyle = item.color;
        ctx.fillRect(bx + 9, y - 7, 7, 7);
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '500 10.5px "Inter", system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(item.label, bx + 20, y);
        ctx.fillStyle = '#ffffff';
        ctx.font = '600 10.5px "JetBrains Mono", Consolas, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(item.val, bx + boxW - 9, y);
      }
    }
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function hexToRgba(hex, alpha) {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const num = parseInt(full, 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

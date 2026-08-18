// Two scrubbers over one clock.
//
// A week of recording on a single bar gives you about eight seconds per pixel,
// which is useless for finding a merge. So the transport splits in two: the
// main scrubber shows a *window* - six hours by default, zoomable down to a
// minute - and an overview strip above it shows the whole span with that window
// drawn on it as a viewport. You drag the viewport to travel days and scrub
// inside the window to travel seconds.
//
// Both read the same source interface, so a single recording and a stitched
// multi-day timeline draw through identical code.

import { KIND } from "../parser/acmi.js";
import { tick as tickLabel } from "./clock.js";

const BINS = 900;

/** Zoom stops for the main scrubber, in seconds. */
export const WINDOWS = [60, 300, 900, 1800, 3600, 10800, 21600, 43200, 86400, 259200];

/**
 * How much of a timeline the main scrubber covers to begin with. Three hours
 * is about a sortie either side of the playhead - close enough to pick out a
 * single engagement, wide enough to see what led to it.
 */
export const DEFAULT_WINDOW = 10800;

// --- sources ----------------------------------------------------------------

/**
 * Activity source for a single in-memory recording: counts per time bin, built
 * once from the object table with a difference array.
 */
export function singleSource(replay) {
  const bins = BINS;
  const air = new Float32Array(bins + 1);
  const weap = new Float32Array(bins + 1);
  const ground = new Float32Array(bins + 1);
  const dur = Math.max(1e-6, replay.duration);
  const { t0, tEnd, kind } = replay.a;

  for (let i = 0; i < replay.n; i++) {
    const k = kind[i];
    let acc;
    if (k === KIND.PLANE || k === KIND.HELI) acc = air;
    else if (k === KIND.MISSILE || k === KIND.BOMB || k === KIND.SHELL) acc = weap;
    else if (k === KIND.VEHICLE || k === KIND.SHIP) acc = ground;
    else continue;
    let a = Math.floor((t0[i] / dur) * bins);
    let b = Math.floor((tEnd[i] / dur) * bins);
    if (a < 0) a = 0;
    if (b > bins - 1) b = bins - 1;
    if (b < a) b = a;
    acc[a] += 1;
    acc[b + 1] -= 1;
  }
  const run = (a) => {
    let acc = 0;
    const out = new Float32Array(bins);
    for (let i = 0; i < bins; i++) { acc += a[i]; out[i] = acc; }
    return out;
  };
  const A = run(air), W = run(weap), G = run(ground);
  let peak = 1;
  for (let i = 0; i < bins; i++) peak = Math.max(peak, A[i] + W[i] + G[i]);

  const at = (arr, t) => {
    let k = Math.floor((t / dur) * bins);
    if (k < 0) k = 0; else if (k >= bins) k = bins - 1;
    return arr[k] / peak;
  };

  return {
    duration: replay.duration,
    gaps: [],
    segments: [],
    // ReferenceTime is the mission clock, not a real-world instant
    realTime: false,
    // no overview and no zoom control in this mode: show all of it
    defaultWindow: replay.duration,
    dateAt: (t) => replay.clockAt(t),
    activity(t0v, t1v, n) {
      const a = new Float32Array(n), w = new Float32Array(n), g = new Float32Array(n);
      const span = Math.max(1e-6, t1v - t0v);
      for (let b = 0; b < n; b++) {
        const t = t0v + ((b + 0.5) / n) * span;
        a[b] = at(A, t); w[b] = at(W, t); g[b] = at(G, t);
      }
      return { air: a, weap: w, ground: g, bins: n };
    },
  };
}

/** Activity source backed by a manifest - no chunk payloads needed. */
export function timelineSource(index) {
  return {
    duration: index.duration,
    gaps: index.gaps,
    segments: index.segments,
    // laid out on RecordingTime, so this really is wall-clock
    realTime: true,
    defaultWindow: DEFAULT_WINDOW,
    dateAt: (t) => index.dateAt(t),
    activity: (a, b, n) => index.activity(a, b, n),
  };
}

// --- shared drawing ---------------------------------------------------------

function drawActivity(ctx, src, t0, t1, w, h, alpha = 1) {
  const bins = Math.max(32, Math.min(1200, Math.round(w / 2)));
  const a = src.activity(t0, t1, bins);
  const layers = [
    { d: a.ground, c: `rgba(120,140,160,${0.30 * alpha})` },
    { d: a.weap, c: `rgba(255,150,70,${0.42 * alpha})` },
    { d: a.air, c: `rgba(90,180,255,${0.62 * alpha})` },
  ];
  for (const { d, c } of layers) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.moveTo(0, h);
    for (let i = 0; i < bins; i++) {
      ctx.lineTo((i / (bins - 1)) * w, h - Math.min(1, d[i]) * h * 0.88);
    }
    ctx.lineTo(w, h);
    ctx.closePath();
    ctx.fill();
  }
}

function drawGaps(ctx, src, t0, t1, w, h, color = "rgba(0,0,0,0.55)") {
  const span = t1 - t0;
  for (const g of src.gaps) {
    if (g.t1 < t0 || g.t0 > t1) continue;
    const x0 = ((g.t0 - t0) / span) * w;
    const x1 = ((g.t1 - t0) / span) * w;
    ctx.fillStyle = color;
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
  }
}

function labelFor(date, step, real) {
  return date ? tickLabel(date, step, real) : null;
}

/**
 * The band for a hovered unit's life span. Drawn over the whole visible range
 * of whichever scrubber is asking, so the same call works for a six-hour window
 * and for a week-long overview. A span too narrow to see is widened to a line,
 * and one that falls outside the visible range leaves a marker on the edge it
 * lies beyond, so hovering a row never looks like nothing happened.
 */
function drawHighlight(ctx, hl, t0, t1, w, h, dpr) {
  if (!hl) return;
  const span = Math.max(1e-6, t1 - t0);
  const x0 = ((hl.t0 - t0) / span) * w;
  const x1 = ((hl.t1 - t0) / span) * w;

  if (x1 < 0 || x0 > w) {
    // off to one side: mark the edge it is beyond
    const x = x1 < 0 ? 0 : w - 3 * dpr;
    ctx.fillStyle = "rgba(90,180,255,0.75)";
    ctx.fillRect(x, 0, 3 * dpr, h);
    return;
  }

  const a = Math.max(0, x0);
  const b = Math.min(w, x1);
  const width = Math.max(2 * dpr, b - a);
  ctx.fillStyle = "rgba(90,180,255,0.26)";
  ctx.fillRect(a, 0, width, h);

  // a bright rule top and bottom, so the band reads even where it lies over the
  // busiest part of the histogram
  ctx.fillStyle = "rgba(140,210,255,0.85)";
  ctx.fillRect(a, 0, width, Math.max(1, dpr));
  ctx.fillRect(a, h - Math.max(1, dpr), width, Math.max(1, dpr));

  ctx.fillStyle = "rgba(150,215,255,1)";
  const edge = Math.max(1.5, 1.5 * dpr);
  if (x0 >= 0) ctx.fillRect(x0, 0, edge, h);
  if (x1 <= w) ctx.fillRect(x1 - edge, 0, edge, h);
}

function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }

function tickStep(span, targetTicks) {
  const steps = [1, 5, 10, 30, 60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800];
  for (const s of steps) if (span / s <= targetTicks) return s;
  return 604800;
}

// --- main scrubber ----------------------------------------------------------

export class Timeline {
  constructor(canvas, player) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.player = player;
    this.src = null;
    this.t0 = 0;
    this.t1 = 1;
    this.hover = -1;
    this.dragging = false;
    this.wasPlaying = false;
    this.windowListeners = [];
    this.hoverListeners = [];
    this.highlight = null;
    this.follow = true;

    const timeAt = (e) => {
      const r = canvas.getBoundingClientRect();
      const f = (e.clientX - r.left) / Math.max(1, r.width);
      return this.t0 + Math.max(0, Math.min(1, f)) * (this.t1 - this.t0);
    };
    this.timeAt = timeAt;

    canvas.addEventListener("pointerdown", (e) => {
      this.dragging = true;
      this.wasPlaying = this.player.playing;
      this.player.pause();
      // capture can refuse (a pointer already gone, a synthetic event); losing
      // it only costs tracking outside the canvas, whereas throwing here would
      // strand `dragging` and leave playback paused for good
      try { canvas.setPointerCapture(e.pointerId); } catch { /* tracked without capture */ }
      this.player.seek(timeAt(e));
      this.emitHover(timeAt(e), e);
    });
    canvas.addEventListener("pointermove", (e) => {
      this.hover = timeAt(e);
      if (this.dragging) this.player.seek(this.hover);
      this.emitHover(this.hover, e);
    });
    const end = (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* already gone */ }
      if (this.wasPlaying) this.player.play();
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("pointerleave", () => {
      this.hover = -1;
      this.emitHover(null, null);
    });

    // wheel zooms the window about the cursor; shift nudges the playhead
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      if (e.shiftKey) {
        this.player.seek(this.player.time + Math.sign(e.deltaY) * 5);
        return;
      }
      this.zoom(Math.sign(e.deltaY), timeAt(e));
    }, { passive: false });
  }

  setPlayer(p) { this.player = p; }
  onWindowChange(fn) { this.windowListeners.push(fn); }

  /** Called with (time, pointerEvent), or (null, null) when the cursor leaves. */
  onHover(fn) { this.hoverListeners.push(fn); }

  emitHover(t, e) {
    for (const fn of this.hoverListeners) fn(t, e);
  }

  /** Band to draw over a unit's life span, or null to clear it. */
  setHighlight(h) { this.highlight = h || null; }

  setSource(src) {
    this.src = src;
    // A single recording has neither the overview nor the zoom control, so its
    // window has to be the whole file or part of it would be unreachable.
    const want = src.defaultWindow === undefined
      ? Math.min(src.duration, DEFAULT_WINDOW)
      : src.defaultWindow;
    this.setWindow(0, Math.min(src.duration, want) || 1);
  }

  setWindow(t0, t1, quiet) {
    const dur = this.src ? this.src.duration : 1;
    let span = Math.max(5, Math.min(t1 - t0, Math.max(5, dur)));
    let a = Math.max(0, Math.min(t0, dur - span));
    if (dur <= span) { a = 0; span = Math.max(5, dur); }
    this.t0 = a;
    this.t1 = a + span;
    if (!quiet) for (const fn of this.windowListeners) fn(this.t0, this.t1);
  }

  get span() { return this.t1 - this.t0; }

  /** Step through the zoom stops, keeping `anchor` under the cursor. */
  zoom(dir, anchor) {
    const cur = this.span;
    let i = 0;
    while (i < WINDOWS.length - 1 && WINDOWS[i] < cur - 1) i++;
    const next = dir > 0 ? WINDOWS[Math.min(WINDOWS.length - 1, i + 1)] : WINDOWS[Math.max(0, i - 1)];
    const f = (anchor - this.t0) / Math.max(1e-6, cur);
    this.setWindow(anchor - f * next, anchor - f * next + next);
  }

  setZoomIndex(i) {
    const mid = (this.t0 + this.t1) / 2;
    const span = WINDOWS[Math.max(0, Math.min(WINDOWS.length - 1, i))];
    this.setWindow(mid - span / 2, mid + span / 2);
  }

  /** Keep the playhead inside the window while playing. */
  followPlayhead() {
    if (!this.follow || this.dragging) return;
    const t = this.player.time;
    const span = this.span;
    if (t >= this.t0 + span * 0.1 && t <= this.t1 - span * 0.1) return;
    this.setWindow(t - span * 0.5, t + span * 0.5);
  }

  resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const r = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.dpr = dpr;
  }

  draw() {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (!w || !h || !this.src) return;
    const t0 = this.t0, t1 = this.t1, span = Math.max(1e-6, t1 - t0);
    const dpr = this.dpr || 1;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0f151d";
    ctx.fillRect(0, 0, w, h);

    drawActivity(ctx, this.src, t0, t1, w, h);
    drawGaps(ctx, this.src, t0, t1, w, h, "rgba(0,0,0,0.62)");

    // segment starts: a new recording, usually a server restart
    ctx.strokeStyle = "rgba(255,220,120,0.55)";
    ctx.lineWidth = dpr;
    for (const s of this.src.segments) {
      if (s.t0 < t0 || s.t0 > t1) continue;
      const x = Math.round(((s.t0 - t0) / span) * w) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    // ticks and clock labels
    const step = tickStep(span, Math.max(4, w / dpr / 90));
    ctx.strokeStyle = "rgba(255,255,255,0.10)";
    ctx.fillStyle = "rgba(190,205,220,0.65)";
    ctx.font = `${Math.round(10 * dpr)}px system-ui, sans-serif`;
    ctx.textBaseline = "top";
    ctx.lineWidth = dpr;
    const first = Math.ceil(t0 / step) * step;
    ctx.beginPath();
    for (let t = first; t <= t1; t += step) {
      const x = Math.round(((t - t0) / span) * w) + 0.5;
      ctx.moveTo(x, h * 0.66);
      ctx.lineTo(x, h);
    }
    ctx.stroke();
    for (let t = first; t <= t1; t += step) {
      const x = ((t - t0) / span) * w;
      const lbl = labelFor(this.src.dateAt(t), step, this.src.realTime !== false);
      if (lbl && x > 18 * dpr && x < w - 18 * dpr) ctx.fillText(lbl, x + 3 * dpr, 3 * dpr);
    }

    drawHighlight(ctx, this.highlight, t0, t1, w, h, dpr);

    if (this.hover >= 0 && !this.dragging) {
      const x = ((this.hover - t0) / span) * w;
      ctx.strokeStyle = "rgba(255,255,255,0.28)";
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    const px = ((this.player.time - t0) / span) * w;
    ctx.fillStyle = "rgba(255,255,255,0.14)";
    ctx.fillRect(0, 0, Math.max(0, px), h);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(Math.max(0, px - 1.5 * dpr), 0, 3 * dpr, h);
  }
}

// --- overview strip ---------------------------------------------------------

export class Overview {
  constructor(canvas, player) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.player = player;
    this.src = null;
    this.win = { t0: 0, t1: 1 };
    this.windowListeners = [];
    this.hoverListeners = [];
    this.highlight = null;
    this.mode = null; // 'seek' | 'pan'
    this.grabDx = 0;
    this.hover = -1;
    this.pending = null; // where a release would land, while dragging

    const timeAt = (e) => {
      const r = canvas.getBoundingClientRect();
      const f = (e.clientX - r.left) / Math.max(1, r.width);
      return Math.max(0, Math.min(1, f)) * (this.src ? this.src.duration : 1);
    };

    canvas.addEventListener("pointerdown", (e) => {
      if (!this.src) return;
      try { canvas.setPointerCapture(e.pointerId); } catch { /* tracked without capture */ }
      const t = timeAt(e);
      // grabbing inside the viewport pans it, anywhere else jumps there
      if (t >= this.win.t0 && t <= this.win.t1) {
        this.mode = "pan";
        this.grabDx = t - (this.win.t0 + this.win.t1) / 2;
        this.pending = (this.win.t0 + this.win.t1) / 2;
      } else {
        this.mode = "seek";
        this.moveWindowTo(t);
        this.pending = t;
      }
    });
    canvas.addEventListener("pointermove", (e) => {
      this.hover = timeAt(e);
      this.emitHover(this.hover, e);
      if (!this.mode) return;
      const t = timeAt(e);
      // Move the window, but do not seek yet. One pixel here can be an hour of
      // recording, so seeking live would have the store fetch every chunk the
      // cursor swept over - gigabytes to reach somewhere you only passed
      // through. The jump is committed once, on release.
      if (this.mode === "pan") {
        this.moveWindowTo(t - this.grabDx);
        this.pending = t - this.grabDx;
      } else {
        this.moveWindowTo(t);
        this.pending = t;
      }
    });
    const end = (e) => {
      const at = this.pending;
      const had = this.mode !== null;
      this.mode = null;
      this.pending = null;
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* already gone */ }
      if (had && at !== null) this.player.seek(clamp(at, 0, this.src ? this.src.duration : at));
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("pointerleave", () => {
      this.hover = -1;
      this.emitHover(null, null);
    });
  }

  setPlayer(p) { this.player = p; }
  setSource(src) { this.src = src; }
  onWindowChange(fn) { this.windowListeners.push(fn); }

  /** Called with (time, pointerEvent), or (null, null) when the cursor leaves. */
  onHover(fn) { this.hoverListeners.push(fn); }

  emitHover(t, e) {
    for (const fn of this.hoverListeners) fn(t, e);
  }

  /** Band to draw over a unit's life span, or null to clear it. */
  setHighlight(h) { this.highlight = h || null; }
  setWindow(t0, t1) { this.win = { t0, t1 }; }

  moveWindowTo(center) {
    const span = this.win.t1 - this.win.t0;
    let a = center - span / 2;
    const dur = this.src ? this.src.duration : 1;
    a = Math.max(0, Math.min(a, Math.max(0, dur - span)));
    this.win = { t0: a, t1: a + span };
    for (const fn of this.windowListeners) fn(a, a + span);
  }

  resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const r = this.canvas.getBoundingClientRect();
    this.canvas.width = Math.max(1, Math.round(r.width * dpr));
    this.canvas.height = Math.max(1, Math.round(r.height * dpr));
    this.dpr = dpr;
  }

  draw() {
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    if (!w || !h || !this.src) return;
    const dur = Math.max(1e-6, this.src.duration);
    const dpr = this.dpr || 1;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0a0f15";
    ctx.fillRect(0, 0, w, h);

    // recorded stretches, so downtime reads as absence rather than as zero
    ctx.fillStyle = "rgba(90,180,255,0.07)";
    for (const s of this.src.segments) {
      const x0 = (s.t0 / dur) * w;
      const x1 = (s.t1 / dur) * w;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
    }

    drawActivity(ctx, this.src, 0, dur, w, h, 0.9);
    drawGaps(ctx, this.src, 0, dur, w, h, "rgba(6,10,14,0.9)");

    // day boundaries
    const step = tickStep(dur, Math.max(3, w / dpr / 110));
    const d0 = this.src.dateAt(0);
    if (d0) {
      ctx.strokeStyle = "rgba(255,255,255,0.12)";
      ctx.fillStyle = "rgba(190,205,220,0.6)";
      ctx.font = `${Math.round(9.5 * dpr)}px system-ui, sans-serif`;
      ctx.textBaseline = "top";
      ctx.lineWidth = dpr;
      const startMs = d0.getTime();
      const firstTick = Math.ceil(startMs / (step * 1000)) * step * 1000;
      for (let ms = firstTick; ms <= startMs + dur * 1000; ms += step * 1000) {
        const t = (ms - startMs) / 1000;
        const x = Math.round((t / dur) * w) + 0.5;
        ctx.beginPath();
        ctx.moveTo(x, h * 0.55);
        ctx.lineTo(x, h);
        ctx.stroke();
        const lbl = labelFor(new Date(ms), step, this.src.realTime !== false);
        if (lbl && x > 20 * dpr && x < w - 30 * dpr) ctx.fillText(lbl, x + 3 * dpr, 2 * dpr);
      }
    }

    // the viewport: what the main scrubber below is showing
    const vx0 = (this.win.t0 / dur) * w;
    const vx1 = (this.win.t1 / dur) * w;
    const vw = Math.max(2 * dpr, vx1 - vx0);
    ctx.fillStyle = "rgba(255,255,255,0.10)";
    ctx.fillRect(vx0, 0, vw, h);
    ctx.strokeStyle = "rgba(255,255,255,0.55)";
    ctx.lineWidth = Math.max(1, dpr);
    ctx.strokeRect(vx0 + 0.5, 0.5, vw - 1, h - 1);

    // after the viewport wash, which would otherwise sit on top of it
    drawHighlight(ctx, this.highlight, 0, dur, w, h, dpr);

    if (this.hover >= 0) {
      const hx = (this.hover / dur) * w;
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = dpr;
      ctx.beginPath();
      ctx.moveTo(hx + 0.5, 0);
      ctx.lineTo(hx + 0.5, h);
      ctx.stroke();
    }

    const px = (this.player.time / dur) * w;
    ctx.fillStyle = this.pending === null ? "#ffd34d" : "rgba(255,211,77,0.45)";
    ctx.fillRect(Math.max(0, px - dpr), 0, 2 * dpr, h);

    // where letting go would put the playhead
    if (this.pending !== null) {
      const qx = (this.pending / dur) * w;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(Math.max(0, qx - dpr), 0, 2 * dpr, h);
      ctx.beginPath();
      ctx.moveTo(qx - 4 * dpr, 0);
      ctx.lineTo(qx + 4 * dpr, 0);
      ctx.lineTo(qx, 5 * dpr);
      ctx.closePath();
      ctx.fill();
    }
  }
}

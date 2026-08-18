// Canvas scrubber with an activity histogram underneath, so you can see where
// the recording actually gets busy and drag straight to it.

import { KIND } from "../parser/acmi.js";

const BINS = 900;

/** Aircraft / weapon counts per time bin, via a difference array. */
export function buildActivity(replay, bins = BINS) {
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
  const norm = (a) => {
    let run = 0, max = 0;
    const out = new Float32Array(bins);
    for (let i = 0; i < bins; i++) { run += a[i]; out[i] = run; if (run > max) max = run; }
    if (max > 0) for (let i = 0; i < bins; i++) out[i] /= max;
    return out;
  };
  return { air: norm(air), weap: norm(weap), ground: norm(ground), bins };
}

export class Timeline {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {import('../player.js').Player} player
   */
  constructor(canvas, player) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.player = player;
    this.setPlayer = (p) => { this.player = p; };
    this.activity = null;
    this.hover = -1;
    this.dragging = false;
    this.wasPlaying = false;

    const timeAt = (e) => {
      const r = canvas.getBoundingClientRect();
      const f = (e.clientX - r.left) / Math.max(1, r.width);
      return Math.max(0, Math.min(1, f)) * this.player.duration;
    };

    canvas.addEventListener("pointerdown", (e) => {
      this.dragging = true;
      this.wasPlaying = this.player.playing;
      this.player.pause();
      canvas.setPointerCapture(e.pointerId);
      this.player.seek(timeAt(e));
    });
    canvas.addEventListener("pointermove", (e) => {
      this.hover = timeAt(e);
      if (this.dragging) this.player.seek(this.hover);
    });
    const end = (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      try { canvas.releasePointerCapture(e.pointerId); } catch { /* already gone */ }
      if (this.wasPlaying) this.player.play();
    };
    canvas.addEventListener("pointerup", end);
    canvas.addEventListener("pointercancel", end);
    canvas.addEventListener("pointerleave", () => { this.hover = -1; });
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.player.seek(this.player.time + Math.sign(e.deltaY) * (e.shiftKey ? 60 : 5));
    }, { passive: false });
  }

  setActivity(a) { this.activity = a; }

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
    if (!w || !h) return;
    const dur = Math.max(1e-6, this.player.duration);

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0f151d";
    ctx.fillRect(0, 0, w, h);

    const a = this.activity;
    if (a) {
      const layers = [
        { d: a.ground, c: "rgba(120,140,160,0.30)" },
        { d: a.weap, c: "rgba(255,150,70,0.42)" },
        { d: a.air, c: "rgba(90,180,255,0.62)" },
      ];
      for (const { d, c } of layers) {
        ctx.fillStyle = c;
        ctx.beginPath();
        ctx.moveTo(0, h);
        for (let i = 0; i < a.bins; i++) {
          const x = (i / (a.bins - 1)) * w;
          ctx.lineTo(x, h - d[i] * h * 0.88);
        }
        ctx.lineTo(w, h);
        ctx.closePath();
        ctx.fill();
      }
    }

    // minute / hour ticks
    ctx.strokeStyle = "rgba(255,255,255,0.10)";
    ctx.lineWidth = 1;
    const step = tickStep(dur);
    ctx.beginPath();
    for (let t = 0; t <= dur; t += step) {
      const x = Math.round((t / dur) * w) + 0.5;
      ctx.moveTo(x, h * 0.62);
      ctx.lineTo(x, h);
    }
    ctx.stroke();

    if (this.hover >= 0 && !this.dragging) {
      const x = (this.hover / dur) * w;
      ctx.strokeStyle = "rgba(255,255,255,0.28)";
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }

    const px = (this.player.time / dur) * w;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(Math.max(0, px - 1.5), 0, 3, h);
    ctx.fillStyle = "rgba(255,255,255,0.14)";
    ctx.fillRect(0, 0, px, h);
  }
}

function tickStep(dur) {
  const targets = [10, 30, 60, 300, 600, 1800, 3600, 7200];
  for (const t of targets) if (dur / t < 40) return t;
  return 14400;
}

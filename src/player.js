// Playback clock. Decoupled from rendering: the render loop asks it for the
// current recording time every frame, so changing speed or scrubbing never
// costs more than one seek.

export const SPEEDS = [0.1, 0.25, 0.5, 1, 2, 4, 8, 16, 32, 64, 128];

/**
 * Where playback starts. A server recording is hours of loiter punctuated by a
 * few minutes that matter, so real time is the wrong place to begin; 8x covers
 * an hour of flying in seven and a half minutes and still reads as motion
 * rather than a slideshow.
 */
export const DEFAULT_SPEED = 8;

export class Player {
  constructor(duration) {
    this.duration = duration;
    this.time = 0;
    this.playing = false;
    this.speedIndex = Math.max(0, SPEEDS.indexOf(DEFAULT_SPEED));
    this.loop = false;
    this.last = 0;
    this.stalled = false;
    this.listeners = [];
  }

  get speed() { return SPEEDS[this.speedIndex]; }

  onChange(fn) { this.listeners.push(fn); }
  emit() { for (const fn of this.listeners) fn(this); }

  play() {
    if (this.playing) return;
    if (this.time >= this.duration) this.time = 0;
    this.playing = true;
    this.last = performance.now();
    this.emit();
  }

  pause() {
    if (!this.playing) return;
    this.playing = false;
    this.emit();
  }

  toggle() { this.playing ? this.pause() : this.play(); }

  setSpeedIndex(i) {
    this.speedIndex = Math.max(0, Math.min(SPEEDS.length - 1, i));
    this.emit();
  }

  faster() { this.setSpeedIndex(this.speedIndex + 1); }
  slower() { this.setSpeedIndex(this.speedIndex - 1); }

  seek(t) {
    this.time = Math.max(0, Math.min(this.duration, t));
    this.emit();
  }

  /** Change the span without disturbing where the playhead sits. */
  setDuration(d) {
    this.duration = d;
    if (this.time > d) this.time = d;
  }

  nudge(seconds) { this.seek(this.time + seconds); }

  /**
   * Skip `realSeconds` worth of *playback*, i.e. scaled by the current speed.
   * At 8x a 5 second skip covers 40 s of recording, so the jump always feels
   * the same size no matter how fast you are running.
   */
  step(realSeconds) { this.seek(this.time + realSeconds * this.speed); }

  /** Recording seconds a `realSeconds` skip would cover right now. */
  stepSize(realSeconds) { return realSeconds * this.speed; }

  /**
   * Hold the clock where it is. Set while a chunk is still downloading, so
   * playback waits for content instead of running on past the end of what has
   * been fetched - the same thing a video player does when it buffers.
   */
  stall(on) { this.stalled = !!on; }

  /** Advance the clock; returns the recording time to render. */
  tick(now) {
    if (!this.playing || this.stalled) {
      this.last = now;
      return this.time;
    }
    let dt = (now - this.last) / 1000;
    this.last = now;
    if (dt < 0) dt = 0;
    else if (dt > 0.25) dt = 0.25; // tab was hidden or the frame stalled
    this.time += dt * this.speed;
    if (this.time >= this.duration) {
      this.time = this.duration;
      if (this.loop) this.time = 0;
      else { this.playing = false; this.emit(); }
    }
    return this.time;
  }
}

export function formatClock(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

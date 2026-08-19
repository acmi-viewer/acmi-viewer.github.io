// Client-side model of a chunked timeline.
//
// A manifest stores absolute wall-clock seconds so that recordings can be added
// in any order. Everything here works in *relative* seconds from the first
// chunk, because that is what the transport and the scrubbers want; `epochMs`
// converts back whenever a real date needs showing.
//
// Nothing in this file touches chunk payloads. The pilot index, the activity
// histogram and the segment list all come out of the manifest alone, so a
// multi-day timeline has a searchable object list and a drawn overview before a
// single byte of recording has been fetched.

import { isManifest } from "../chunk/build.js";

/**
 * A hole smaller than this is seam slack, not a gap. Consecutive chunks are cut
 * on frame boundaries, so one chunk's last frame and the next one's #0 are a
 * frame apart - a quarter of a second on a typical recording. Treating that as
 * missing coverage would make every seam look like a break in the timeline.
 */
const GAP_MIN = 2;

export class TimelineIndex {
  /**
   * @param {object} manifest
   * @param {string} url absolute URL the manifest was fetched from
   */
  constructor(manifest, url) {
    if (!isManifest(manifest)) throw new Error("not an ACMI timeline manifest");
    if (!manifest.chunks.length) throw new Error("this manifest has no chunks");

    this.raw = manifest;
    this.url = url;
    this.title = manifest.title || "Timeline";
    this.world = manifest.world;
    // The manifest keeps `bounds` and `world.origin` in the same raw projected
    // metres the chunker measured them in. The scene is recentred on that
    // origin, so the bounds have to be shifted to match or the camera frames a
    // point one whole origin away from the data - on this timeline, 800 km off
    // in a world 400 km across.
    this.bounds = manifest.bounds;
    this.maxAlive = manifest.maxAlive;
    this.chunkSeconds = manifest.chunkSeconds;
    this.actBins = manifest.actBins || 12;

    const chunks = manifest.chunks.slice().sort((a, b) => a.t0 - b.t0);
    this.origin = chunks[0].t0;
    this.epochMs = this.origin * 1000;

    const n = chunks.length;
    this.count = n;
    this.t0 = new Float64Array(n);
    this.t1 = new Float64Array(n);
    this.seg = new Int32Array(n);
    this.bytes = new Float64Array(n);
    this.act = chunks.map((c) => ({ a: c.a || [], w: c.w || [], g: c.g || [] }));
    this.urls = new Array(n);

    // chunk paths resolve against `base` when set, so the payloads can live on
    // a CDN while the manifest is served from anywhere
    const base = manifest.base
      ? new URL(manifest.base, url).href
      : url;
    for (let i = 0; i < n; i++) {
      const c = chunks[i];
      this.t0[i] = c.t0 - this.origin;
      this.t1[i] = c.t1 - this.origin;
      this.seg[i] = c.s | 0;
      this.bytes[i] = c.b || 0;
      this.urls[i] = new URL(c.u, base).href;
    }
    // Coverage runs to the next chunk's start across seam slack, so the
    // timeline is continuous where the recording was.
    this.cover = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const next = i + 1 < n ? this.t0[i + 1] : Infinity;
      this.cover[i] = next - this.t1[i] <= GAP_MIN ? next : this.t1[i];
    }
    this.duration = this.t1[n - 1];

    this.segments = (manifest.segments || []).map((s) => ({
      id: s.id,
      source: s.source,
      title: s.title,
      t0: s.t0 - this.origin,
      t1: s.t1 - this.origin,
      truncated: !!s.truncated,
      objects: s.objects || 0,
    })).sort((a, b) => a.t0 - b.t0);

    // A gap is dead air between recordings - a server restart, or simply time
    // nobody recorded. Playback skips it; the overview draws it.
    this.gaps = [];
    for (let i = 1; i < n; i++) {
      const gap = this.t0[i] - this.t1[i - 1];
      if (gap > GAP_MIN) this.gaps.push({ t0: this.t1[i - 1], t1: this.t0[i], seconds: gap });
    }

    let peak = 1;
    for (const a of this.act) {
      for (let k = 0; k < a.a.length; k++) {
        const v = (a.a[k] || 0) + (a.w[k] || 0) + (a.g[k] || 0);
        if (v > peak) peak = v;
      }
    }
    this.peakActivity = peak;

    this.pilots = (manifest.pilots || []).map((p) => ({
      name: p.n,
      sorties: p.s.map((s) => ({
        t0: s[0] - this.origin,
        t1: s[1] - this.origin,
        id: s[2],
        unit: s[3] || "",
        group: s[4] || "",
        coalition: s[5] || "",
        color: s[6] || "",
      })),
    }));
    this.sortieCount = this.pilots.reduce((a, p) => a + p.sorties.length, 0);
  }

  /**
   * The sortie an object id belongs to, or null. Object ids are handed out by
   * the chunker and unique across the timeline, so this turns a row in the
   * object list - which only knows about the chunk in memory - into the unit's
   * full life span, including the part outside the loaded chunk.
   */
  sortieById(id) {
    if (!this.byGid) {
      this.byGid = new Map();
      for (const p of this.pilots) {
        for (const s of p.sorties) this.byGid.set(s.id, { pilot: p.name, ...s });
      }
    }
    return this.byGid.get(id) || null;
  }

  totalBytes() { let s = 0; for (let i = 0; i < this.count; i++) s += this.bytes[i]; return s; }

  /** Wall-clock date for a relative time. */
  dateAt(t) { return new Date(this.epochMs + t * 1000); }

  /** Index of the chunk covering `t`, or -1 when `t` falls in a gap. */
  chunkAt(t) {
    let lo = 0, hi = this.count - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (t < this.t0[mid]) hi = mid - 1;
      else if (t >= this.cover[mid]) lo = mid + 1;
      else return mid;
    }
    return -1;
  }

  /** Chunk covering `t`, or the next one along if `t` is in a gap. */
  chunkAtOrAfter(t) {
    const i = this.chunkAt(t);
    if (i >= 0) return i;
    for (let k = 0; k < this.count; k++) if (this.t0[k] >= t) return k;
    return this.count - 1;
  }

  /**
   * Nudge a time out of dead air and onto recorded ground, so scrubbing across
   * a server restart lands on the next recording rather than on nothing.
   */
  snap(t) {
    if (t <= 0) return 0;
    if (t >= this.duration) return this.duration;
    if (this.chunkAt(t) >= 0) return t;
    for (let k = 0; k < this.count; k++) if (this.t0[k] >= t) return this.t0[k];
    return this.duration;
  }

  gapAt(t) {
    for (const g of this.gaps) if (t >= g.t0 && t < g.t1) return g;
    return null;
  }

  segmentAt(t) {
    for (const s of this.segments) if (t >= s.t0 && t <= s.t1) return s;
    return null;
  }

  /**
   * Activity curves over [t0, t1), sampled from the per-chunk counts baked into
   * the manifest. Returns values already normalised to the timeline's peak, so
   * zooming the scrubber does not rescale the picture underneath it.
   */
  activity(t0, t1, bins) {
    const air = new Float32Array(bins);
    const weap = new Float32Array(bins);
    const ground = new Float32Array(bins);
    const span = Math.max(1e-6, t1 - t0);
    const peak = this.peakActivity;
    for (let b = 0; b < bins; b++) {
      const t = t0 + ((b + 0.5) / bins) * span;
      const c = this.chunkAt(t);
      if (c < 0) continue;
      const a = this.act[c];
      const nb = a.a.length || 1;
      let k = Math.floor(((t - this.t0[c]) / Math.max(1e-6, this.t1[c] - this.t0[c])) * nb);
      if (k < 0) k = 0; else if (k >= nb) k = nb - 1;
      air[b] = (a.a[k] || 0) / peak;
      weap[b] = (a.w[k] || 0) / peak;
      ground[b] = (a.g[k] || 0) / peak;
    }
    return { air, weap, ground, bins };
  }

  /**
   * Pilot search. Matches on callsign, unit type or group, and returns one row
   * per sortie so a name that flew across five recordings shows five entries.
   *
   * When more match than `limit`, the window is centred on `near` rather than
   * taken from the start: over six days of recording the earliest thousand
   * sorties are all from day one, and the ones worth looking at are the ones
   * around the playhead.
   *
   * @param {string} query
   * @param {number|{limit?:number, at?:number, near?:number}} [opts] a bare
   *   number is a limit; `at` keeps only sorties airborne at that moment.
   * @returns {{sorties:object[], total:number, windowed:boolean}}
   */
  searchSorties(query, opts = {}) {
    const o = typeof opts === "number" ? { limit: opts } : opts;
    const limit = o.limit === undefined ? 300 : o.limit;
    const at = o.at;
    const q = query.trim().toLowerCase();
    const out = [];
    for (const p of this.pilots) {
      const nameHit = q && p.name.toLowerCase().includes(q);
      for (const s of p.sorties) {
        if (at !== undefined && (at < s.t0 || at > s.t1)) continue;
        if (q && !nameHit &&
          !s.unit.toLowerCase().includes(q) &&
          !s.group.toLowerCase().includes(q)) continue;
        out.push({ pilot: p.name, ...s });
      }
    }
    out.sort((a, b) => a.t0 - b.t0);

    const total = out.length;
    if (total <= limit) return { sorties: out, total, windowed: false };

    let pivot = 0;
    if (o.near !== undefined) {
      while (pivot < total && out[pivot].t1 < o.near) pivot++;
    }
    let start = Math.max(0, pivot - Math.floor(limit / 2));
    if (start + limit > total) start = Math.max(0, total - limit);
    return { sorties: out.slice(start, start + limit), total, windowed: true };
  }
}

/** Fetch and wrap a manifest. */
export async function loadManifest(url) {
  const abs = new URL(url, location.href).href;
  const res = await fetch(abs);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${abs}`);
  const json = await res.json();
  return new TimelineIndex(json, abs);
}

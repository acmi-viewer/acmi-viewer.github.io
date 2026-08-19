// Streaming ACMI -> chunked ACMI transcoder.
//
// Splits a long recording into self-contained pieces that each open on their
// own, in this viewer or in Tacview. Two things make a piece standalone:
//
//   * it repeats the file header, with ReferenceTime advanced to the piece's
//     own start, so frame numbers restart at #0;
//   * it opens with a keyframe - one line per live object carrying the *fully
//     resolved* state. This matters because ACMI is delta encoded in two ways
//     at once: properties (Name, Type, Pilot...) are sent once at spawn and
//     never again, and T= fields are left empty when unchanged. Cutting a file
//     naively gives you anonymous objects with holes in their coordinates.
//
// Object ids are renumbered onto a counter that is unique across the whole
// timeline, so the same aircraft keeps one id across every chunk it lives in
// and across the source recordings themselves. That turns cross-chunk identity
// from a matching heuristic into a lookup.
//
// The hot path stays on bytes: a passed-through line is copied verbatim after
// its id, and only spawn-time property fields are ever decoded to strings.

import { classify, KIND } from "../parser/acmi.js";

const DEG2M = 111319.4907932736;
const DEG2RAD = Math.PI / 180;

export const ACT_BINS = 12; // activity samples stored per chunk

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8");
const TMP = new Float64Array(9);

// --- byte helpers -----------------------------------------------------------

function readNum(buf, s, e) {
  if (s >= e) return NaN;
  let i = s, neg = false, c = buf[i];
  if (c === 45) { neg = true; i++; } else if (c === 43) { i++; }
  let v = 0, any = false;
  while (i < e) {
    c = buf[i];
    if (c >= 48 && c <= 57) { v = v * 10 + (c - 48); i++; any = true; } else break;
  }
  if (i < e && buf[i] === 46) {
    i++;
    let f = 0, scale = 1;
    while (i < e) {
      c = buf[i];
      if (c >= 48 && c <= 57) { f = f * 10 + (c - 48); scale *= 10; i++; any = true; } else break;
    }
    if (scale > 1) v += f / scale;
  }
  if (!any) return NaN;
  if (i < e && (buf[i] === 101 || buf[i] === 69)) {
    i++;
    let eneg = false;
    if (i < e && buf[i] === 45) { eneg = true; i++; } else if (i < e && buf[i] === 43) { i++; }
    let ev = 0;
    while (i < e) {
      c = buf[i];
      if (c >= 48 && c <= 57) { ev = ev * 10 + (c - 48); i++; } else break;
    }
    if (ev) v *= Math.pow(10, eneg ? -ev : ev);
  }
  return neg ? -v : v;
}

function readHex(buf, s, e) {
  let v = 0;
  for (let i = s; i < e; i++) {
    const c = buf[i];
    let d;
    if (c >= 48 && c <= 57) d = c - 48;
    else if (c >= 97 && c <= 102) d = c - 87;
    else if (c >= 65 && c <= 70) d = c - 55;
    else return -1;
    v = v * 16 + d;
  }
  return v;
}

/**
 * End index of the leading `<hex>` when buf[s,e) looks like `<hex>,...`.
 * Returns -1 for anything else, which is what keeps free prose inside the
 * header block (the Comments value spans many lines) from being mistaken for
 * an object record.
 */
function hexIdEnd(buf, s, e) {
  let i = s;
  while (i < e) {
    const c = buf[i];
    const isHex = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
    if (!isHex) break;
    i++;
  }
  if (i === s || i >= e || buf[i] !== 44) return -1;
  return i;
}

/** Shortest representation that round-trips at ACMI's useful precision. */
function num(v) {
  if (v === undefined || v !== v) return "";
  return String(Math.round(v * 1e7) / 1e7);
}

function tnum(v) { return String(Math.round(v * 1000) / 1000); }
function round3(v) { return Math.round(v * 1000) / 1000; }
function finite(v) { return v === Infinity || v === -Infinity ? 0 : v; }

/** Is this somewhere a real aircraft could be? Generous, but finite. */
const MAX_HORIZONTAL = 3_000_000; // m from the map reference
const MIN_ALT = -6000;            // below the Dead Sea and then some
const MAX_ALT = 100_000;          // the Karman line; nothing in DCS goes near it
function plausible(x, y, z) {
  return x === x && y === y && z === z &&
    Math.abs(x) < MAX_HORIZONTAL && Math.abs(z) < MAX_HORIZONTAL &&
    y > MIN_ALT && y < MAX_ALT;
}

function startsWith(bytes, s) {
  if (bytes.length < s.length) return false;
  for (let i = 0; i < s.length; i++) if (bytes[i] !== s.charCodeAt(i)) return false;
  return true;
}

// --- growable output --------------------------------------------------------

class ByteSink {
  constructor(cap = 1 << 20) {
    this.buf = new Uint8Array(cap);
    this.len = 0;
  }
  need(n) {
    if (this.len + n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < this.len + n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }
  bytes(a) { this.need(a.length); this.buf.set(a, this.len); this.len += a.length; }
  slice(src, s, e) { const n = e - s; this.need(n); this.buf.set(src.subarray(s, e), this.len); this.len += n; }
  str(s) { this.bytes(enc.encode(s)); }
  nl() { this.need(1); this.buf[this.len++] = 10; }
  take() { const out = this.buf.slice(0, this.len); this.len = 0; return out; }
}

// --- chunker ----------------------------------------------------------------

export class Chunker {
  /**
   * @param {object} opts
   * @param {number} opts.chunkSeconds  target length of one chunk
   * @param {number} opts.gid           first global object id to hand out
   * @param {number} opts.globalT0      this recording's start on the shared timeline
   * @param {(info:object, bytes:Uint8Array)=>Promise<void>} opts.onChunk
   * @param {number} [opts.maxSeconds]  stop after this much of the source
   * @param {(p:object)=>void} [opts.onProgress]
   */
  constructor(opts) {
    this.chunkSeconds = opts.chunkSeconds || 300;
    this.gid = opts.gid || 1;
    this.globalT0 = opts.globalT0 || 0;
    this.onChunk = opts.onChunk;
    this.maxSeconds = opts.maxSeconds || Infinity;
    this.onProgress = opts.onProgress || null;

    this.buf = new Uint8Array(1 << 20);
    this.len = 0;
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.lineCount = 0;
    this.truncated = false;
    this.lastReport = 0;

    this.headerDone = false;
    this.headerLines = [];
    this.headerObjects = null;
    this.global = Object.create(null);
    this.lon0 = 0;
    this.lat0 = 0;
    this.refEpochMs = 0;

    this.live = new Map();
    this.time = 0;
    this.maxTime = 0;

    this.out = new ByteSink();
    this.chunkStart = 0;
    this.chunkIndex = 0;
    this.chunkObjects = new Set();
    this.chunkFrames = 0;

    this.minX = Infinity; this.maxX = -Infinity;
    this.minZ = Infinity; this.maxZ = -Infinity;
    this.minY = Infinity; this.maxY = -Infinity;

    this.liveByKind = new Int32Array(16);
    this.peakAlive = new Int32Array(16);
    this.act = { a: [], w: [], g: [] };
    this.actNext = 0;

    this.chunks = [];
    this.sorties = [];
    this.objectCount = 0;
  }

  // --- feeding ------------------------------------------------------------

  async push(chunk) {
    if (this.truncated) return;
    const need = this.len + chunk.length;
    if (need > this.buf.length) {
      let cap = this.buf.length;
      while (cap < need) cap *= 2;
      const nb = new Uint8Array(cap);
      nb.set(this.buf.subarray(0, this.len));
      this.buf = nb;
    }
    this.buf.set(chunk, this.len);
    this.len = need;
    this.bytesIn += chunk.length;
    await this.scan(false);
    if (this.onProgress && this.bytesIn - this.lastReport > (32 << 20)) {
      this.lastReport = this.bytesIn;
      this.onProgress({ bytesIn: this.bytesIn, time: this.time, chunks: this.chunkIndex });
    }
  }

  async scan(flush) {
    let start = 0;
    for (let i = 0; i < this.len; i++) {
      if (this.buf[i] !== 10) continue;
      let e = i;
      if (e > start && this.buf[e - 1] === 13) e--;
      await this.line(this.buf, start, e);
      start = i + 1;
      if (this.truncated) break;
    }
    if (flush && start < this.len && !this.truncated) {
      let e = this.len;
      if (e > start && this.buf[e - 1] === 13) e--;
      await this.line(this.buf, start, e);
      start = this.len;
    }
    if (start > 0) {
      this.buf.copyWithin(0, start, this.len);
      this.len -= start;
    }
  }

  async line(buf, s, e) {
    if (this.lineCount === 0 && e - s >= 3 && buf[s] === 0xef && buf[s + 1] === 0xbb && buf[s + 2] === 0xbf) s += 3;
    this.lineCount++;
    if (s >= e) return;

    const c0 = buf[s];

    if (c0 === 35) { // #<time>
      const t = readNum(buf, s + 1, e);
      if (t === t) {
        if (t > this.maxSeconds) { this.truncated = true; return; }
        if (!this.headerDone) this.openHeader();
        if (t - this.chunkStart >= this.chunkSeconds) await this.cut(t);
        this.time = t;
        if (t > this.maxTime) this.maxTime = t;
        this.sampleActivity();
        this.chunkFrames++;
        this.out.str("#" + tnum(t - this.chunkStart));
        this.out.nl();
      }
      return;
    }

    if (c0 === 47 && buf[s + 1] === 47) return; // // comment

    if (!this.headerDone) {
      const ce = hexIdEnd(buf, s, e);
      const id = ce > 0 ? readHex(buf, s, ce) : -1;
      if (id > 0) {
        // an object declared inside the header block, before the first frame
        (this.headerObjects || (this.headerObjects = [])).push(buf.slice(s, e));
      } else {
        if (id === 0) this.globalProps(buf, ce, e);
        this.headerLines.push(buf.slice(s, e));
      }
      return;
    }

    this.record(buf, s, e);
  }

  /** First frame marker reached: the reference point is known, open chunk 0. */
  openHeader() {
    this.headerDone = true;
    this.lon0 = Number(this.global.ReferenceLongitude) || 0;
    this.lat0 = Number(this.global.ReferenceLatitude) || 0;
    this.refEpochMs = Date.parse(this.global.ReferenceTime || "") || 0;
    this.recEpochMs = Date.parse(this.global.RecordingTime || "") || 0;
    this.chunkStart = 0;
    this.beginChunk();
    const pending = this.headerObjects || [];
    this.headerObjects = null;
    for (const l of pending) this.record(l, 0, l.length);
  }

  globalProps(buf, ce, e) {
    if (ce < 0) return;
    let p = ce;
    while (p < e) {
      p++;
      const fs = p;
      while (p < e) {
        const c = buf[p];
        if (c === 92) { p += 2; continue; }
        if (c === 44) break;
        p++;
      }
      const fe = p < e ? p : e;
      if (fe <= fs) continue;
      let q = fs;
      while (q < fe && buf[q] !== 61) q++;
      if (q >= fe) continue;
      const key = dec.decode(buf.subarray(fs, q));
      if (this.global[key] === undefined) {
        this.global[key] = dec.decode(buf.subarray(q + 1, fe));
      }
    }
  }

  // --- records ------------------------------------------------------------

  record(buf, s, e) {
    if (buf[s] === 45) { // -<hex>, object gone
      const id = readHex(buf, s + 1, e);
      if (id > 0) {
        const o = this.live.get(id);
        if (o) {
          this.retire(o, this.time);
          this.live.delete(id);
          this.out.str("-" + o.gid.toString(16));
          this.out.nl();
        }
      }
      return;
    }

    const ce = hexIdEnd(buf, s, e);
    if (ce < 0) return;
    const id = readHex(buf, s, ce);
    if (id === 0) { // global property line, e.g. 0,Event=...
      this.globalProps(buf, ce, e);
      this.out.slice(buf, s, e);
      this.out.nl();
      return;
    }
    if (id < 0) return;

    let o = this.live.get(id);
    if (o === undefined) {
      o = {
        gid: this.gid++,
        kind: KIND.UNKNOWN,
        t0: this.time,
        tLast: this.time,
        lon: NaN, lat: NaN, alt: NaN,
        roll: NaN, pitch: NaN, yaw: NaN,
        u: NaN, v: NaN, hdg: NaN,
        hasRot: false,
        fields: new Map(),
        name: "", type: "", pilot: "", group: "", coalition: "", color: "",
      };
      this.live.set(id, o);
      this.objectCount++;
      this.liveByKind[KIND.UNKNOWN]++;
    }
    o.tLast = this.time;
    this.chunkObjects.add(o.gid);

    this.out.str(o.gid.toString(16));
    this.out.slice(buf, ce, e);
    this.out.nl();

    this.fields(buf, ce, e, o);
  }

  /** Track state so the next keyframe can restate this object in full. */
  fields(buf, p, e, o) {
    while (p < e) {
      p++;
      const fs = p;
      while (p < e) {
        const c = buf[p];
        if (c === 92) { p += 2; continue; }
        if (c === 44) break;
        p++;
      }
      const fe = p < e ? p : e;
      if (fe <= fs) continue;

      if (buf[fs] === 84 && buf[fs + 1] === 61) { // T=
        this.transform(buf, fs + 2, fe, o);
        continue;
      }

      let q = fs;
      while (q < fe && buf[q] !== 61) q++;
      if (q >= fe) continue;
      const key = dec.decode(buf.subarray(fs, q));
      o.fields.set(key, buf.slice(fs, fe));
      switch (key) {
        case "Name": o.name = dec.decode(buf.subarray(q + 1, fe)); break;
        case "Pilot": o.pilot = dec.decode(buf.subarray(q + 1, fe)); break;
        case "Group": o.group = dec.decode(buf.subarray(q + 1, fe)); break;
        case "Color": o.color = dec.decode(buf.subarray(q + 1, fe)); break;
        case "Coalition": o.coalition = dec.decode(buf.subarray(q + 1, fe)); break;
        case "Type": {
          o.type = dec.decode(buf.subarray(q + 1, fe));
          const k = classify(o.type);
          if (k !== o.kind) {
            this.liveByKind[o.kind]--;
            this.liveByKind[k]++;
            o.kind = k;
          }
          break;
        }
        default: break;
      }
    }
  }

  transform(buf, s, e, o) {
    const v = TMP;
    let nf = 0, fs = s;
    for (let i = s; i <= e; i++) {
      if (i === e || buf[i] === 124) {
        if (nf < 9) v[nf] = readNum(buf, fs, i);
        nf++;
        fs = i + 1;
      }
    }
    for (let i = nf; i < 9; i++) v[i] = NaN;

    if (v[0] === v[0]) o.lon = v[0];
    if (v[1] === v[1]) o.lat = v[1];
    if (v[2] === v[2]) o.alt = v[2];
    if (nf >= 6) {
      if (v[3] === v[3]) { o.roll = v[3]; o.hasRot = true; }
      if (v[4] === v[4]) { o.pitch = v[4]; o.hasRot = true; }
      if (v[5] === v[5]) { o.yaw = v[5]; o.hasRot = true; }
      if (v[6] === v[6]) o.u = v[6];
      if (v[7] === v[7]) o.v = v[7];
      if (v[8] === v[8]) o.hdg = v[8];
    } else if (nf >= 4) {
      if (v[3] === v[3]) o.u = v[3];
      if (v[4] === v[4]) o.v = v[4];
    }

    if (o.lon !== o.lon || o.lat !== o.lat) return;
    const lat = this.lat0 + o.lat;
    const lon = this.lon0 + o.lon;
    const x = (lon - this.lon0) * DEG2M * Math.cos(lat * DEG2RAD);
    const z = -(lat - this.lat0) * DEG2M;
    const y = o.alt === o.alt ? o.alt : 0;
    // Bounds decide where the camera looks, so one malformed field must not be
    // allowed to define the world. A recording in the wild produced an altitude
    // of 4e27 metres; taken at face value it drags the framing off the map.
    // The sample itself is still recorded - this only governs the extent.
    if (!plausible(x, y, z)) return;
    if (x < this.minX) this.minX = x;
    if (x > this.maxX) this.maxX = x;
    if (z < this.minZ) this.minZ = z;
    if (z > this.maxZ) this.maxZ = z;
    if (y < this.minY) this.minY = y;
    if (y > this.maxY) this.maxY = y;
  }

  // --- index bookkeeping ---------------------------------------------------

  /**
   * An object has gone. Air units with a Pilot become a sortie in the manifest
   * index, which is what lets someone find themselves across days of recording
   * without downloading a single chunk.
   */
  retire(o, t) {
    this.liveByKind[o.kind]--;
    if (o.pilot && (o.kind === KIND.PLANE || o.kind === KIND.HELI)) {
      this.sorties.push({
        n: o.pilot,
        u: o.name,
        g: o.group || "",
        c: o.coalition || "",
        k: o.color || "",
        i: o.gid,
        t: round3(this.globalT0 + o.t0),
        e: round3(this.globalT0 + Math.max(t, o.tLast)),
      });
    }
  }

  sampleActivity() {
    const per = this.chunkSeconds / ACT_BINS;
    while (this.actNext < ACT_BINS && this.time - this.chunkStart >= this.actNext * per) {
      const k = this.liveByKind;
      this.act.a.push(k[KIND.PLANE] + k[KIND.HELI]);
      this.act.w.push(k[KIND.MISSILE] + k[KIND.BOMB] + k[KIND.SHELL]);
      this.act.g.push(k[KIND.VEHICLE] + k[KIND.SHIP]);
      this.actNext++;
    }
    for (let i = 0; i < this.peakAlive.length; i++) {
      if (this.liveByKind[i] > this.peakAlive[i]) this.peakAlive[i] = this.liveByKind[i];
    }
  }

  // --- chunk boundaries ----------------------------------------------------

  beginChunk() {
    this.chunkObjects = new Set();
    this.chunkFrames = 0;
    this.act = { a: [], w: [], g: [] };
    this.actNext = 0;

    for (const l of this.headerLines) {
      // Both clocks belong to the chunk, not to the recording it came from:
      // ReferenceTime because frames restart at #0, and RecordingTime because
      // a chunk opened on its own should say when *it* starts.
      if (startsWith(l, "0,ReferenceTime=") && this.refEpochMs) {
        this.out.str("0,ReferenceTime=" + new Date(this.refEpochMs + this.chunkStart * 1000).toISOString());
      } else if (startsWith(l, "0,RecordingTime=") && this.recEpochMs) {
        this.out.str("0,RecordingTime=" + new Date(this.recEpochMs + this.chunkStart * 1000).toISOString());
      } else {
        this.out.bytes(l);
      }
      this.out.nl();
    }
  }

  /**
   * Close the chunk covering [chunkStart, t) and open a fresh one at t.
   * Cuts land on frame boundaries, so the keyframe state is exactly the state
   * at the new chunk's #0 - no backdating, no stretched interpolation.
   */
  async cut(t) {
    await this.emitChunk();
    this.chunkStart = t;
    this.beginChunk();
    this.out.str("#0");
    this.out.nl();
    this.keyframe();
  }

  /** Restate every live object in full, so the new chunk stands alone. */
  keyframe() {
    const out = this.out;
    for (const o of this.live.values()) {
      if (o.lon !== o.lon || o.lat !== o.lat) continue;
      out.str(o.gid.toString(16));
      out.str(",T=");
      if (o.hasRot) {
        // nine fields keeps the long layout unambiguous even where we only
        // ever saw some of them
        out.str(
          num(o.lon) + "|" + num(o.lat) + "|" + num(o.alt) + "|" +
          num(o.roll) + "|" + num(o.pitch) + "|" + num(o.yaw) + "|" +
          num(o.u) + "|" + num(o.v) + "|" + num(o.hdg),
        );
      } else {
        out.str(num(o.lon) + "|" + num(o.lat) + "|" + num(o.alt));
      }
      for (const raw of o.fields.values()) {
        out.need(1);
        out.buf[out.len++] = 44;
        out.bytes(raw);
      }
      // When this object really appeared, relative to this chunk's #0 - so it
      // is negative for anything carried in. Without it every unit alive at a
      // cut would claim to have spawned at the cut.
      if (o.t0 !== this.chunkStart) {
        out.str(",FirstSeen=" + tnum(o.t0 - this.chunkStart));
      }
      out.nl();
      this.chunkObjects.add(o.gid);
    }
  }

  async emitChunk() {
    if (this.out.len === 0) return;
    const bytes = this.out.take();
    const last = (a) => (a.length ? a[a.length - 1] : 0);
    while (this.act.a.length < ACT_BINS) {
      this.act.a.push(last(this.act.a));
      this.act.w.push(last(this.act.w));
      this.act.g.push(last(this.act.g));
    }
    const info = {
      index: this.chunkIndex++,
      t0: round3(this.globalT0 + this.chunkStart),
      t1: round3(this.globalT0 + Math.max(this.chunkStart, this.time)),
      localT0: round3(this.chunkStart),
      objects: this.chunkObjects.size,
      frames: this.chunkFrames,
      act: this.act,
    };
    this.bytesOut += bytes.length;
    await this.onChunk(info, bytes);
    this.chunks.push(info);
  }

  async finish() {
    await this.scan(true);
    if (!this.headerDone) this.openHeader();
    this.sampleActivity();
    for (const o of this.live.values()) this.retire(o, this.maxTime);
    this.live.clear();
    await this.emitChunk();
    return {
      duration: this.maxTime,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      lineCount: this.lineCount,
      objectCount: this.objectCount,
      truncated: this.truncated,
      global: this.global,
      lat0: this.lat0,
      lon0: this.lon0,
      refEpochMs: this.refEpochMs,
      bounds: {
        minX: finite(this.minX), maxX: finite(this.maxX),
        minZ: finite(this.minZ), maxZ: finite(this.maxZ),
        minY: finite(this.minY), maxY: finite(this.maxY),
      },
      peakAlive: Array.from(this.peakAlive),
      chunks: this.chunks,
      sorties: this.sorties,
      nextGid: this.gid,
    };
  }
}

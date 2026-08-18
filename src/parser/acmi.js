// Streaming parser for Tacview ACMI 2.x text recordings.
//
// Feed it byte chunks with push(); call finish() to get a packed, transferable
// snapshot of the whole recording. Samples for every object end up concatenated
// into a handful of big typed arrays so the result can cross the worker
// boundary as a few transfers instead of a few hundred thousand.

const DEG2M = 111319.4907932736; // metres per degree of latitude
const DEG2RAD = Math.PI / 180;

// --- object kinds -----------------------------------------------------------
export const KIND = {
  UNKNOWN: 0,
  PLANE: 1,
  HELI: 2,
  MISSILE: 3,
  BOMB: 4,
  SHELL: 5,
  FLARE: 6,
  CHAFF: 7,
  SHIP: 8,
  VEHICLE: 9,
  STATIC: 10,
  HUMAN: 11,
  DEBRIS: 12,
};
export const KIND_NAMES = [
  "Unknown", "Aircraft", "Helicopter", "Missile", "Bomb", "Shell",
  "Flare", "Chaff", "Ship", "Vehicle", "Static", "Human", "Debris",
];
export const KIND_COUNT = KIND_NAMES.length;

/** Map an ACMI Type= tag list onto one of our render kinds. */
export function classify(type) {
  if (!type) return KIND.UNKNOWN;
  const t = type;
  if (t.indexOf("FixedWing") >= 0) return KIND.PLANE;
  if (t.indexOf("Rotorcraft") >= 0) return KIND.HELI;
  if (t.indexOf("Chaff") >= 0) return KIND.CHAFF;
  if (t.indexOf("Flare") >= 0 || t.indexOf("Decoy") >= 0) return KIND.FLARE;
  if (t.indexOf("Missile") >= 0 || t.indexOf("Rocket") >= 0) return KIND.MISSILE;
  if (t.indexOf("Bomb") >= 0) return KIND.BOMB;
  if (t.indexOf("Shell") >= 0 || t.indexOf("Projectile") >= 0) return KIND.SHELL;
  if (t.indexOf("Shrapnel") >= 0 || t.indexOf("Container") >= 0) return KIND.DEBRIS;
  if (t.indexOf("Watercraft") >= 0 || t.indexOf("Sea") >= 0) return KIND.SHIP;
  if (t.indexOf("Parachutist") >= 0 || t.indexOf("Infantry") >= 0 || t.indexOf("Human") >= 0) return KIND.HUMAN;
  if (t.indexOf("Static") >= 0 || t.indexOf("Navaid") >= 0 || t.indexOf("Bullseye") >= 0) return KIND.STATIC;
  if (t.indexOf("Ground") >= 0) return KIND.VEHICLE;
  if (t.indexOf("Air") >= 0) return KIND.PLANE;
  return KIND.UNKNOWN;
}

// --- byte scanning helpers --------------------------------------------------

/** Parse a decimal float out of buf[s,e). Returns NaN for an empty span. */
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

/**
 * End index of the leading `<hex>` when buf[s,e) reads `<hex>,...`, else -1.
 * The strictness matters: the header's Comments value spans many raw lines, and
 * a line like `Cold War Server SRS IP:` starts with hex digits. Accepting a
 * partial prefix turns prose into phantom objects.
 */
function hexIdEnd(buf, s, e) {
  let i = s;
  while (i < e) {
    const c = buf[i];
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70))) break;
    i++;
  }
  if (i === s || i >= e || buf[i] !== 44) return -1;
  return i;
}

/** Parse a hexadecimal object id out of buf[s,e). */
function readHex(buf, s, e) {
  let v = 0;
  for (let i = s; i < e; i++) {
    const c = buf[i];
    let d;
    if (c >= 48 && c <= 57) d = c - 48;
    else if (c >= 97 && c <= 102) d = c - 87;
    else if (c >= 65 && c <= 70) d = c - 55;
    else break;
    v = v * 16 + d;
  }
  return v;
}

// --- growable per-object track ---------------------------------------------

class Track {
  constructor() {
    this.n = 0;
    this.cap = 4;
    this.t = new Float32Array(4);
    this.x = new Float32Array(4);
    this.y = new Float32Array(4);
    this.z = new Float32Array(4);
    this.h = null; // Uint16Array of centi-degrees, allocated on first rotation
    this.p = null; // Int16Array
    this.r = null; // Int16Array
  }

  grow() {
    const cap = this.cap * 2;
    const g = (a, T) => { const b = new T(cap); b.set(a); return b; };
    this.t = g(this.t, Float32Array);
    this.x = g(this.x, Float32Array);
    this.y = g(this.y, Float32Array);
    this.z = g(this.z, Float32Array);
    if (this.h) {
      this.h = g(this.h, Uint16Array);
      this.p = g(this.p, Int16Array);
      this.r = g(this.r, Int16Array);
    }
    this.cap = cap;
  }

  enableRot() {
    if (this.h) return;
    this.h = new Uint16Array(this.cap);
    this.p = new Int16Array(this.cap);
    this.r = new Int16Array(this.cap);
  }
}

const TMP = new Float64Array(9);

function clampI16(v) {
  v = v | 0;
  return v > 32767 ? 32767 : v < -32768 ? -32768 : v;
}

function unescapeValue(s) {
  if (s.indexOf("\\") < 0) return s;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length) {
      const nx = s[++i];
      out += nx === "n" ? "\n" : nx;
    } else out += c;
  }
  return out;
}

// --- parser -----------------------------------------------------------------

export class AcmiParser {
  /**
   * @param {(bytes:number)=>void|{onProgress?:Function,origin?:{x:number,z:number}}} [opts]
   *   A bare function is treated as onProgress. Pass `origin` when the recording
   *   is one chunk of a longer timeline: every chunk has to be recentred on the
   *   *same* point or the pieces land kilometres apart. Left out, the origin is
   *   derived from this recording's own bounds (the standalone-file case).
   */
  constructor(opts) {
    const o = typeof opts === "function" ? { onProgress: opts } : (opts || {});
    this.onProgress = o.onProgress || null;
    this.fixedOrigin = o.origin || null;

    this.buf = new Uint8Array(1 << 20);
    this.len = 0;
    this.bytes = 0;
    this.lastReport = 0;

    this.decoder = new TextDecoder("utf-8");
    this.time = 0;
    this.maxTime = 0;
    this.headerDone = false;
    this.pending = []; // header-block lines, replayed once the reference is known
    this.global = Object.create(null);
    this.lon0 = 0;
    this.lat0 = 0;

    this.live = new Map(); // numeric id -> object (ids can be recycled)
    this.objects = [];
    this.sampleCount = 0;
    this.lineCount = 0;
    this.frameCount = 0;
    this.warnings = [];
  }

  /** Feed the next chunk of file bytes. */
  push(chunk) {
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
    this.bytes += chunk.length;
    this.scan(false);
    if (this.onProgress && this.bytes - this.lastReport > (16 << 20)) {
      this.lastReport = this.bytes;
      this.onProgress(this.bytes);
    }
  }

  /** Consume every complete line currently buffered. */
  scan(flush) {
    const buf = this.buf;
    const len = this.len;
    let start = 0;
    for (let i = 0; i < len; i++) {
      if (buf[i] !== 10) continue;
      let e = i;
      if (e > start && buf[e - 1] === 13) e--;
      this.line(buf, start, e);
      start = i + 1;
    }
    if (flush && start < len) {
      let e = len;
      if (e > start && buf[e - 1] === 13) e--;
      this.line(buf, start, e);
      start = len;
    }
    if (start > 0) {
      this.buf.copyWithin(0, start, len);
      this.len = len - start;
    }
  }

  line(buf, s, e) {
    // strip a UTF-8 BOM on the very first line
    if (this.lineCount === 0 && e - s >= 3 && buf[s] === 0xef && buf[s + 1] === 0xbb && buf[s + 2] === 0xbf) s += 3;
    this.lineCount++;
    if (s >= e) return;

    const c0 = buf[s];

    if (c0 === 35) { // new frame marker
      const t = readNum(buf, s + 1, e);
      if (t === t) {
        this.time = t;
        if (t > this.maxTime) this.maxTime = t;
        this.frameCount++;
      }
      if (!this.headerDone) this.closeHeader();
      return;
    }

    if (c0 === 47 && buf[s + 1] === 47) return; // // comment

    if (!this.headerDone) {
      // Everything before the first frame marker is the header block. Buffer
      // it: global properties (notably the lat/lon reference) have to be
      // applied before any object position can be projected.
      this.pending.push(buf.slice(s, e));
      return;
    }

    this.record(buf, s, e);
  }

  closeHeader() {
    this.headerDone = true;
    const pending = this.pending || [];
    this.pending = null;
    // first pass: global properties only
    for (const l of pending) {
      if (l[0] === 48 && l[1] === 44) this.record(l, 0, l.length);
    }
    this.lon0 = Number(this.global.ReferenceLongitude) || 0;
    this.lat0 = Number(this.global.ReferenceLatitude) || 0;
    // second pass: objects declared inside the header block
    for (const l of pending) {
      if (!(l[0] === 48 && l[1] === 44)) this.record(l, 0, l.length);
    }
  }

  record(buf, s, e) {
    if (buf[s] === 45) { // object removed
      const id = readHex(buf, s + 1, e);
      const o = this.live.get(id);
      if (o) {
        o.tEnd = this.time;
        o.removed = 1;
        this.live.delete(id);
      }
      return;
    }

    // id runs up to the first comma, and has to be hex all the way there
    const p = hexIdEnd(buf, s, e);
    if (p < 0) return; // prose from the header block, not a record
    const id = readHex(buf, s, p);

    if (id === 0) { // global properties line
      this.props(buf, p, e, null);
      return;
    }

    let o = this.live.get(id);
    if (o === undefined) {
      o = {
        id,
        name: "", type: "", pilot: "", group: "", country: "", color: "", coalition: "",
        kind: KIND.UNKNOWN,
        lon: NaN, lat: NaN, alt: 0, roll: 0, pitch: 0, yaw: 0,
        hasRot: false,
        t0: this.time, tEnd: this.time, removed: 0,
        tFirst: undefined, // set from FirstSeen= on a chunk keyframe
        track: new Track(),
      };
      this.live.set(id, o);
      this.objects.push(o);
    }

    this.props(buf, p, e, o);
  }

  /** Walk the comma separated field list of a line. */
  props(buf, p, e, o) {
    while (p < e) {
      p++; // skip the comma
      const fs = p;
      // find the next unescaped comma
      while (p < e) {
        const c = buf[p];
        if (c === 92) { p += 2; continue; } // backslash escape
        if (c === 44) break;
        p++;
      }
      const fe = p < e ? p : e;
      if (fe <= fs) continue;

      if (o !== null && buf[fs] === 84 && buf[fs + 1] === 61) {
        this.transform(buf, fs + 2, fe, o);
        continue;
      }

      let q = fs;
      while (q < fe && buf[q] !== 61) q++;
      if (q >= fe) continue;
      const key = this.decoder.decode(buf.subarray(fs, q));
      const val = unescapeValue(this.decoder.decode(buf.subarray(q + 1, fe)));
      if (o === null) {
        if (this.global[key] === undefined) this.global[key] = val;
        else this.global[key] += "\n" + val;
        continue;
      }
      switch (key) {
        case "Name": o.name = val; break;
        case "Type": o.type = val; o.kind = classify(val); break;
        case "Pilot": o.pilot = val; break;
        case "Group": o.group = val; break;
        case "Color": o.color = val; break;
        case "Coalition": o.coalition = val; break;
        case "Country": o.country = val; break;
        // Written by the chunker onto keyframe lines: when this object really
        // appeared, relative to this chunk's #0, so it is negative for anything
        // that was already flying when the chunk began.
        case "FirstSeen": { const v = Number(val); if (v === v) o.tFirst = v; break; }
        default: break; // AGL, Importance, Parent, ... not used by the viewer
      }
    }
  }

  /**
   * Parse a T= transform. ACMI picks the field layout by arity:
   *   <=3  lon|lat|alt
   *   4-5  lon|lat|alt|U|V              (native map metres, we reproject instead)
   *   >=6  lon|lat|alt|roll|pitch|yaw[|U|V|heading]
   * Writers keep the trailing separators of the long form, so a partial
   * attitude update still arrives with six or more fields - which is what makes
   * the arity unambiguous. Objects mix both forms freely between frames.
   */
  transform(buf, s, e, o) {
    const v = TMP;
    let nf = 0;
    let fs = s;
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
    }

    if (o.lon !== o.lon || o.lat !== o.lat) return; // no usable position yet

    const lat = this.lat0 + o.lat;
    const lon = this.lon0 + o.lon;
    const x = (lon - this.lon0) * DEG2M * Math.cos(lat * DEG2RAD);
    const z = -(lat - this.lat0) * DEG2M;

    const tr = o.track;
    const t = this.time;
    let n = tr.n;
    if (n > 0 && tr.t[n - 1] === t) {
      n -= 1; // same frame: replace rather than duplicate
    } else {
      if (n === tr.cap) tr.grow();
      tr.n = n + 1;
      this.sampleCount++;
    }
    tr.t[n] = t;
    tr.x[n] = x;
    tr.y[n] = o.alt;
    tr.z[n] = z;
    if (o.hasRot) {
      if (!tr.h) tr.enableRot();
      let yaw = o.yaw % 360;
      if (yaw < 0) yaw += 360;
      tr.h[n] = (yaw * 100) | 0;
      tr.p[n] = clampI16(o.pitch * 100);
      tr.r[n] = clampI16(o.roll * 100);
    } else if (tr.h) {
      tr.h[n] = 0; tr.p[n] = 0; tr.r[n] = 0;
    }
    if (t > o.tEnd) o.tEnd = t;
  }

  /** Flush the tail and pack everything into transferable typed arrays. */
  finish() {
    this.scan(true);
    if (!this.headerDone) this.closeHeader();

    const objs = this.objects;
    const n = objs.length;
    const total = this.sampleCount;

    const T = new Float32Array(total);
    const X = new Float32Array(total);
    const Y = new Float32Array(total);
    const Z = new Float32Array(total);
    const H = new Uint16Array(total);
    const P = new Int16Array(total);
    const R = new Int16Array(total);

    const offset = new Uint32Array(n);
    const count = new Uint32Array(n);
    const t0 = new Float32Array(n);
    const t1 = new Float32Array(n);
    const tFirst = new Float32Array(n);
    const tEnd = new Float32Array(n);
    const kind = new Uint8Array(n);
    const flags = new Uint8Array(n);
    const objId = new Uint32Array(n);

    const strings = [""];
    const smap = new Map([["", 0]]);
    const intern = (s) => {
      let i = smap.get(s);
      if (i === undefined) { i = strings.length; strings.push(s); smap.set(s, i); }
      return i;
    };
    const sName = new Uint32Array(n);
    const sType = new Uint32Array(n);
    const sPilot = new Uint32Array(n);
    const sGroup = new Uint32Array(n);
    const sCountry = new Uint32Array(n);
    const sColor = new Uint32Array(n);
    const sCoalition = new Uint32Array(n);

    let at = 0;
    let neverRemoved = 0;
    for (let i = 0; i < n; i++) {
      const o = objs[i];
      const tr = o.track;
      const c = tr.n;
      offset[i] = at;
      count[i] = c;
      if (c > 0) {
        T.set(tr.t.subarray(0, c), at);
        X.set(tr.x.subarray(0, c), at);
        Y.set(tr.y.subarray(0, c), at);
        Z.set(tr.z.subarray(0, c), at);
        if (tr.h) {
          H.set(tr.h.subarray(0, c), at);
          P.set(tr.p.subarray(0, c), at);
          R.set(tr.r.subarray(0, c), at);
        }
        t0[i] = tr.t[0];
        t1[i] = tr.t[c - 1];
        at += c;
      } else {
        t0[i] = o.t0;
        t1[i] = o.t0;
      }
      // an object that is never explicitly removed stays until the recording ends
      tEnd[i] = o.removed ? Math.max(o.tEnd, t1[i]) : this.maxTime;
      tFirst[i] = o.tFirst !== undefined ? o.tFirst : t0[i];
      if (!o.removed) neverRemoved++;
      kind[i] = o.kind;
      flags[i] = (o.removed ? 1 : 0) | (tr.h ? 2 : 0);
      objId[i] = o.id;
      sName[i] = intern(o.name);
      sType[i] = intern(o.type);
      sPilot[i] = intern(o.pilot);
      sGroup[i] = intern(o.group);
      sCountry[i] = intern(o.country);
      sColor[i] = intern(o.color || "Grey");
      sCoalition[i] = intern(o.coalition);
      o.track = null; // release as we go
    }
    this.objects = [];
    this.live.clear();

    // The lat/lon reference is often far from where the action is (here the
    // Syria map sits ~800 km from 30N/30E). Recentre on the data so float32
    // positions keep centimetre precision and the GPU matrices stay well
    // conditioned; meta.originX/originZ maps back to the reference frame.
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    let minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < total; i++) {
      const x = X[i], y = Y[i], z = Z[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    let originX = 0, originZ = 0;
    if (this.fixedOrigin) {
      originX = this.fixedOrigin.x;
      originZ = this.fixedOrigin.z;
    } else if (total > 0) {
      originX = Math.round((minX + maxX) / 2);
      originZ = Math.round((minZ + maxZ) / 2);
    }
    if (total > 0) {
      if (originX !== 0 || originZ !== 0) {
        for (let i = 0; i < total; i++) {
          X[i] -= originX;
          Z[i] -= originZ;
        }
      }
    } else {
      minX = maxX = minZ = maxZ = minY = maxY = 0;
    }

    return {
      meta: {
        originX,
        originZ,
        bounds: {
          minX: minX - originX, maxX: maxX - originX,
          minZ: minZ - originZ, maxZ: maxZ - originZ,
          minY, maxY,
        },
        global: this.global,
        title: this.global.Title || "",
        referenceTime: this.global.ReferenceTime || "",
        recordingTime: this.global.RecordingTime || "",
        lon0: this.lon0,
        lat0: this.lat0,
        duration: this.maxTime,
        objectCount: n,
        sampleCount: total,
        lineCount: this.lineCount,
        frameCount: this.frameCount,
        bytes: this.bytes,
        neverRemoved,
        maxAlive: Array.from(peakPerKind(n, t0, tEnd, kind)),
        warnings: this.warnings,
      },
      strings,
      arrays: {
        T, X, Y, Z, H, P, R,
        offset, count, t0, t1, tEnd, tFirst, kind, flags, objId,
        sName, sType, sPilot, sGroup, sCountry, sColor, sCoalition,
      },
    };
  }
}

/** Peak number of simultaneously present objects, per kind. */
function peakPerKind(n, t0, tEnd, kind) {
  const max = new Uint32Array(KIND_COUNT);
  if (n === 0) return max;
  const m = n * 2;
  const time = new Float64Array(m);
  const order = new Uint32Array(m);
  for (let i = 0; i < n; i++) {
    time[i] = t0[i];
    time[n + i] = tEnd[i] + 1e-3;
    order[i] = i;
    order[n + i] = n + i;
  }
  const sorted = Array.from(order).sort((a, b) => time[a] - time[b]);
  const cur = new Int32Array(KIND_COUNT);
  for (let i = 0; i < m; i++) {
    const j = sorted[i];
    if (j < n) {
      const k = kind[j];
      cur[k]++;
      if (cur[k] > max[k]) max[k] = cur[k];
    } else {
      cur[kind[j - n]]--;
    }
  }
  return max;
}

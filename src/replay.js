// Replay: the in-memory recording plus the state needed to evaluate it at an
// arbitrary time.
//
// Seeking is the hot path. Two structures keep it cheap regardless of where you
// jump to:
//   * objects sorted by spawn time, walked with a single pointer, so stepping
//     forward only touches objects that actually appear or disappear;
//   * a per-object sample cursor that advances linearly while playing and falls
//     back to binary search when the jump is bigger than a few samples.
// A backwards seek rebuilds the active set with one linear pass over the object
// table (~45k comparisons, well under a millisecond).

const DEG2M = 111319.4907932736;
const RAD2DEG = 180 / Math.PI;

export class Replay {
  constructor(meta, strings, arrays) {
    this.meta = meta;
    this.strings = strings;
    this.a = arrays;
    this.n = arrays.kind.length;
    this.duration = meta.duration || 0;

    this.time = -1;

    // objects ordered by spawn time
    const order = new Uint32Array(this.n);
    for (let i = 0; i < this.n; i++) order[i] = i;
    const t0 = arrays.t0;
    this.bySpawn = Uint32Array.from(Array.from(order).sort((x, y) => t0[x] - t0[y]));
    this.spawnPtr = 0;

    this.cursor = new Int32Array(this.n);
    this.slotOf = new Int32Array(this.n).fill(-1);

    const cap = Math.max(1024, Math.min(this.n, 1 << 16));
    this.active = new Uint32Array(cap);
    this.activeCount = 0;

    // evaluated state, parallel to `active`
    this.sx = new Float32Array(cap);
    this.sy = new Float32Array(cap);
    this.sz = new Float32Array(cap);
    this.syaw = new Float32Array(cap);
    this.spitch = new Float32Array(cap);
    this.sroll = new Float32Array(cap);
    this.svx = new Float32Array(cap);
    this.svy = new Float32Array(cap);
    this.svz = new Float32Array(cap);

    this.referenceEpoch = Date.parse(meta.referenceTime || "") || null;
  }

  // --- object metadata ------------------------------------------------------
  name(i) { return this.strings[this.a.sName[i]]; }
  type(i) { return this.strings[this.a.sType[i]]; }
  pilot(i) { return this.strings[this.a.sPilot[i]]; }
  group(i) { return this.strings[this.a.sGroup[i]]; }
  country(i) { return this.strings[this.a.sCountry[i]]; }
  color(i) { return this.strings[this.a.sColor[i]]; }
  coalition(i) { return this.strings[this.a.sCoalition[i]]; }
  hexId(i) { return this.a.objId[i].toString(16); }
  label(i) {
    const p = this.pilot(i);
    const n = this.name(i);
    return p ? (n ? `${p} (${n})` : p) : (n || this.hexId(i));
  }

  // --- active set -----------------------------------------------------------

  growActive() {
    const cap = this.active.length * 2;
    const g = (a) => { const b = new a.constructor(cap); b.set(a); return b; };
    this.active = g(this.active);
    this.sx = g(this.sx); this.sy = g(this.sy); this.sz = g(this.sz);
    this.syaw = g(this.syaw); this.spitch = g(this.spitch); this.sroll = g(this.sroll);
    this.svx = g(this.svx); this.svy = g(this.svy); this.svz = g(this.svz);
  }

  addActive(i) {
    if (this.activeCount === this.active.length) this.growActive();
    this.slotOf[i] = this.activeCount;
    this.active[this.activeCount++] = i;
  }

  removeSlot(s) {
    const last = --this.activeCount;
    this.slotOf[this.active[s]] = -1;
    if (s !== last) {
      const moved = this.active[last];
      this.active[s] = moved;
      this.slotOf[moved] = s;
    }
  }

  clearActive() {
    for (let s = 0; s < this.activeCount; s++) this.slotOf[this.active[s]] = -1;
    this.activeCount = 0;
    this.spawnPtr = 0;
  }

  /** Move the world to `t` and re-evaluate every visible object. */
  seek(t) {
    if (t < 0) t = 0;
    else if (t > this.duration) t = this.duration;

    const backwards = t < this.time;
    if (backwards) this.clearActive();
    this.time = t;

    const { t0, tEnd } = this.a;
    const bySpawn = this.bySpawn;

    // spawn everything whose start time we have passed
    let p = this.spawnPtr;
    while (p < this.n) {
      const i = bySpawn[p];
      if (t0[i] > t) break;
      p++;
      if (tEnd[i] >= t && this.slotOf[i] < 0) {
        this.addActive(i);
        this.cursor[i] = this.locate(i, t, 0);
      }
    }
    this.spawnPtr = p;

    // retire everything that has gone
    for (let s = this.activeCount - 1; s >= 0; s--) {
      const i = this.active[s];
      if (tEnd[i] < t || t0[i] > t) this.removeSlot(s);
    }

    this.evaluate(t, backwards);
  }

  /**
   * Index of the last sample at or before `t` for object `i`.
   * Starts from `hint` and switches to binary search when the gap is large.
   */
  locate(i, t, hint) {
    const { T, offset, count } = this.a;
    const o = offset[i];
    const c = count[i];
    if (c <= 1) return 0;
    let k = hint;
    if (k < 0) k = 0;
    else if (k >= c) k = c - 1;

    if (T[o + k] <= t) {
      // short forward walk, else binary search
      const probe = k + 8 < c ? k + 8 : c - 1;
      if (T[o + probe] > t || probe === c - 1) {
        while (k + 1 < c && T[o + k + 1] <= t) k++;
        return k;
      }
    } else if (k > 0 && T[o + k - 1] <= t) {
      return k - 1;
    }

    let lo = 0, hi = c - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (T[o + mid] <= t) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  /** Fill the per-slot sample arrays for the current time. */
  evaluate(t, resetCursors) {
    const { T, X, Y, Z, H, P, R, offset, count, flags } = this.a;
    const active = this.active;
    const cursor = this.cursor;
    const n = this.activeCount;

    for (let s = 0; s < n; s++) {
      const i = active[s];
      const c = count[i];
      if (c === 0) {
        this.sx[s] = 0; this.sy[s] = 0; this.sz[s] = 0;
        this.syaw[s] = 0; this.spitch[s] = 0; this.sroll[s] = 0;
        this.svx[s] = 0; this.svy[s] = 0; this.svz[s] = 0;
        continue;
      }
      const o = offset[i];
      const k = this.locate(i, t, resetCursors ? -1 : cursor[i]);
      cursor[i] = k;

      const j = o + k;
      let x = X[j], y = Y[j], z = Z[j];
      let vx = 0, vy = 0, vz = 0;
      let yaw = 0, pitch = 0, roll = 0;
      const rot = (flags[i] & 2) !== 0;
      if (rot) { yaw = H[j] * 0.01; pitch = P[j] * 0.01; roll = R[j] * 0.01; }

      if (k + 1 < c) {
        const j2 = j + 1;
        const t1 = T[j], t2 = T[j2];
        const dt = t2 - t1;
        if (dt > 0) {
          const f = (t - t1) / dt;
          const g = f < 0 ? 0 : f > 1 ? 1 : f;
          const dx = X[j2] - x, dy = Y[j2] - y, dz = Z[j2] - z;
          x += dx * g; y += dy * g; z += dz * g;
          vx = dx / dt; vy = dy / dt; vz = dz / dt;
          if (rot) {
            yaw = lerpHeading(yaw, H[j2] * 0.01, g);
            pitch += (P[j2] * 0.01 - pitch) * g;
            roll = lerpRoll(roll, R[j2] * 0.01, g);
          }
        }
      } else if (k > 0) {
        // past the last sample: keep the last known velocity for readouts
        const j0 = j - 1;
        const dt = T[j] - T[j0];
        if (dt > 0) {
          vx = (X[j] - X[j0]) / dt;
          vy = (Y[j] - Y[j0]) / dt;
          vz = (Z[j] - Z[j0]) / dt;
        }
      }

      this.sx[s] = x; this.sy[s] = y; this.sz[s] = z;
      this.syaw[s] = yaw; this.spitch[s] = pitch; this.sroll[s] = roll;
      this.svx[s] = vx; this.svy[s] = vy; this.svz[s] = vz;
    }
  }

  /** Interpolated position of any object at any time, into out[0..2]. */
  positionAt(i, t, out) {
    const { T, X, Y, Z, offset, count } = this.a;
    const c = count[i];
    if (c === 0) return false;
    const o = offset[i];
    const k = this.locate(i, t, this.cursor[i]);
    const j = o + k;
    out[0] = X[j]; out[1] = Y[j]; out[2] = Z[j];
    if (k + 1 < c) {
      const dt = T[j + 1] - T[j];
      if (dt > 0) {
        let f = (t - T[j]) / dt;
        f = f < 0 ? 0 : f > 1 ? 1 : f;
        out[0] += (X[j + 1] - X[j]) * f;
        out[1] += (Y[j + 1] - Y[j]) * f;
        out[2] += (Z[j + 1] - Z[j]) * f;
      }
    }
    return true;
  }

  /** First sample index (relative to the object) at or after `t`. */
  lowerBound(i, t) {
    const { T, offset, count } = this.a;
    const c = count[i];
    if (c === 0) return 0;
    const o = offset[i];
    let lo = 0, hi = c;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (T[o + mid] < t) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  isActive(i) { return this.slotOf[i] >= 0; }
  slot(i) { return this.slotOf[i]; }

  /** Geographic position for a world-space point. */
  toLatLon(x, z) {
    const lat = this.meta.lat0 - (z + this.meta.originZ) / DEG2M;
    const lon = this.meta.lon0 + (x + this.meta.originX) / (DEG2M * Math.cos(lat / RAD2DEG));
    return { lat, lon };
  }

  /** Mission wall-clock for a recording time offset. */
  clockAt(t) {
    if (!this.referenceEpoch) return null;
    return new Date(this.referenceEpoch + t * 1000);
  }
}

/** Shortest-arc interpolation, result wrapped to [0, 360). */
function lerpHeading(a, b, f) {
  let d = b - a;
  if (d > 180) d -= 360; else if (d < -180) d += 360;
  let v = a + d * f;
  if (v < 0) v += 360; else if (v >= 360) v -= 360;
  return v;
}

/** Shortest-arc interpolation, result kept signed in [-180, 180]. */
function lerpRoll(a, b, f) {
  let d = b - a;
  if (d > 180) d -= 360; else if (d < -180) d += 360;
  let v = a + d * f;
  if (v > 180) v -= 360; else if (v < -180) v += 360;
  return v;
}

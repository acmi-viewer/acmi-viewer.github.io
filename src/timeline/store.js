// Chunk cache with prefetch, backed by a small pool of parser workers.
//
// Chunks are the unit of everything: one fetch, one parse, one eviction. A few
// stay resident around the playhead - the one being watched, the one about to
// be watched, and the one just left, because scrubbing backwards is as common
// as playing forwards and trails read into the recent past.

const KB = 1024;

export class ChunkStore {
  /**
   * @param {import('./manifest.js').TimelineIndex} index
   * @param {object} [opts]
   * @param {number} [opts.workers]      parser workers to keep warm
   * @param {number} [opts.maxResident]  chunks kept in memory
   * @param {number} [opts.maxBytes]     ceiling on resident sample data
   */
  constructor(index, opts = {}) {
    this.index = index;
    this.origin = index.world
      ? { x: index.world.originX, z: index.world.originZ }
      : null;
    this.maxResident = opts.maxResident || 8;
    this.maxBytes = opts.maxBytes || (384 << 20);

    this.resident = new Map(); // chunk index -> {meta, strings, arrays, bytes}
    this.pending = new Map();  // chunk index -> Promise
    this.lru = [];             // chunk indices, most recent last
    this.residentBytes = 0;
    this.protect = new Set();

    this.nextId = 1;
    this.waiting = new Map();  // request id -> {resolve, reject, onProgress}
    this.pool = [];
    const n = Math.max(1, Math.min(opts.workers || 2, 4));
    for (let i = 0; i < n; i++) this.pool.push(this.spawn());
  }

  spawn() {
    const w = new Worker(new URL("../parser/worker.js", import.meta.url), { type: "module" });
    const slot = { worker: w, queue: 0 };
    w.onmessage = (e) => {
      const m = e.data;
      const req = this.waiting.get(m.id);
      if (!req) return;
      if (m.type === "progress" && req.onProgress) {
        req.onProgress(m);
      } else if (m.type === "done") {
        this.waiting.delete(m.id);
        slot.queue--;
        req.resolve(m);
      } else if (m.type === "error") {
        this.waiting.delete(m.id);
        slot.queue--;
        req.reject(new Error(m.message));
      }
    };
    w.onerror = (e) => {
      for (const [id, req] of this.waiting) {
        this.waiting.delete(id);
        req.reject(new Error(e.message || "parser worker failed"));
      }
      slot.queue = 0;
    };
    return slot;
  }

  request(url, onProgress) {
    let slot = this.pool[0];
    for (const s of this.pool) if (s.queue < slot.queue) slot = s;
    const id = this.nextId++;
    slot.queue++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject, onProgress });
      slot.worker.postMessage({ type: "load", id, url, origin: this.origin, quiet: !onProgress });
    });
  }

  peek(i) {
    const c = this.resident.get(i);
    if (c) this.touch(i);
    return c || null;
  }

  has(i) { return this.resident.has(i); }
  isPending(i) { return this.pending.has(i); }

  touch(i) {
    const at = this.lru.indexOf(i);
    if (at >= 0) this.lru.splice(at, 1);
    this.lru.push(i);
  }

  /**
   * Load chunk `i`, or hand back the copy already in memory.
   * @param {number} i
   * @param {(m:object)=>void} [onProgress] omit for a background prefetch
   */
  ensure(i, onProgress) {
    if (i < 0 || i >= this.index.count) return Promise.reject(new Error(`no chunk ${i}`));
    const have = this.resident.get(i);
    if (have) { this.touch(i); return Promise.resolve(have); }
    const inflight = this.pending.get(i);
    if (inflight) return inflight;

    const p = this.request(this.index.urls[i], onProgress)
      .then((m) => {
        const entry = {
          index: i,
          meta: m.meta,
          strings: m.strings,
          arrays: m.arrays,
          bytes: byteSize(m.arrays),
        };
        this.pending.delete(i);
        this.resident.set(i, entry);
        this.residentBytes += entry.bytes;
        this.touch(i);
        this.evict();
        return entry;
      })
      .catch((e) => {
        this.pending.delete(i);
        throw e;
      });
    this.pending.set(i, p);
    return p;
  }

  /** Kick off a load without waiting for it. Failures are ignored on purpose. */
  prefetch(i) {
    if (i < 0 || i >= this.index.count) return;
    if (this.resident.has(i) || this.pending.has(i)) return;
    this.ensure(i).catch(() => {});
  }

  /**
   * Keep the neighbourhood of `i` warm. Prefetch reaches further ahead when
   * playback is fast, because at 64x a five-minute chunk lasts five seconds.
   */
  window(i, speed = 1) {
    this.protect.clear();
    const ahead = speed >= 32 ? 3 : speed >= 8 ? 2 : 1;
    for (let k = i - 1; k <= i + ahead; k++) {
      if (k >= 0 && k < this.index.count) this.protect.add(k);
    }
    this.prefetch(i + 1);
    if (ahead > 1) this.prefetch(i + 2);
    if (ahead > 2) this.prefetch(i + 3);
    this.prefetch(i - 1);
  }

  evict() {
    while (
      this.lru.length > this.maxResident ||
      (this.residentBytes > this.maxBytes && this.lru.length > 2)
    ) {
      let victim = -1;
      for (const k of this.lru) {
        if (!this.protect.has(k)) { victim = k; break; }
      }
      if (victim < 0) return; // everything resident is protected
      const at = this.lru.indexOf(victim);
      this.lru.splice(at, 1);
      const e = this.resident.get(victim);
      if (e) this.residentBytes -= e.bytes;
      this.resident.delete(victim);
    }
  }

  stats() {
    return {
      resident: this.resident.size,
      pending: this.pending.size,
      mb: this.residentBytes / (KB * KB),
    };
  }

  dispose() {
    for (const s of this.pool) s.worker.terminate();
    this.pool = [];
    this.resident.clear();
    this.pending.clear();
    this.lru = [];
    this.residentBytes = 0;
  }
}

function byteSize(arrays) {
  let n = 0;
  for (const k in arrays) {
    const a = arrays[k];
    if (a && a.byteLength) n += a.byteLength;
  }
  return n;
}

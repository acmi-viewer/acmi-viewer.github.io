// A session is whatever the transport is currently playing: one recording, or
// a timeline stitched from many. Both expose the same surface so the render
// loop, the scrubbers and the panels never learn which one they have.

import { Replay } from "../replay.js";
import { loadManifest } from "./manifest.js";
import { ChunkStore } from "./store.js";

/**
 * objId -> index for a chunk, cached against the chunk's own arrays so it is
 * built once however often the chunk is revisited.
 */
const idMaps = new WeakMap();
function idMapFor(arrays) {
  let m = idMaps.get(arrays.objId);
  if (m) return m;
  m = new Map();
  const oid = arrays.objId;
  for (let i = 0; i < oid.length; i++) m.set(oid[i], i);
  idMaps.set(arrays.objId, m);
  return m;
}

/** One .acmi, held entirely in memory - the original behaviour. */
export class SingleSession {
  constructor(replay) {
    this.kind = "single";
    this.replay = replay;
    this.duration = replay.duration;
    this.index = null;
    this.title = replay.meta.title || replay.meta.label || "";
    this.buffering = false;
    this.gap = null;
    this.pendingSeek = null;
  }

  update(t) {
    if (t !== this.replay.time) this.replay.seek(t);
    return true;
  }

  /**
   * Mission clock, from the recording's own ReferenceTime - an in-game date,
   * not a real-world one. `realTime` says so, and the clock is written as
   * authored rather than converted to the viewer's zone.
   */
  realTime = false;
  dateAt(t) { return this.replay.clockAt(t); }

  segmentAt() { return null; }
  stats() { return null; }
  dispose() {}
}

/** A chunked, potentially multi-day timeline described by a manifest. */
export class TimelineSession {
  /**
   * @param {import('./manifest.js').TimelineIndex} index
   * @param {ChunkStore} store
   * @param {Replay} replay backed by the first chunk
   * @param {number} first index of that chunk
   */
  constructor(index, store, replay, first) {
    this.kind = "timeline";
    this.index = index;
    this.store = store;
    this.replay = replay;
    this.duration = index.duration;
    this.title = index.title;
    this.current = first;
    this.buffering = false;
    this.gap = null;
    this.pendingSeek = null;
    this.historyPending = false;
    this.lastT = index.t0[first];
    this.listeners = [];
    store.window(first, 1);
    this.attachHistory(first);
  }

  /** Called with the chunk index whenever the backing chunk changes. */
  onChunk(fn) { this.listeners.push(fn); }

  /**
   * Move to `t`. Returns false while the covering chunk is still loading, in
   * which case the caller should hold the clock rather than run on past
   * content that is not there yet.
   */
  update(t, speed = 1) {
    const idx = this.index;
    const forward = t >= this.lastT;
    this.lastT = t;
    this.pendingSeek = null;

    const i = idx.chunkAt(t);
    if (i < 0) {
      // dead air between recordings: step over it the way we were travelling
      this.gap = idx.gapAt(t);
      const to = forward ? idx.snap(t) : this.beforeGap(t);
      this.pendingSeek = to;
      return false;
    }
    this.gap = null;

    if (i !== this.current) {
      const c = this.store.peek(i);
      if (!c) {
        this.buffering = true;
        this.store.ensure(i, null).then(() => { this.buffering = false; }).catch(() => {
          this.buffering = false;
        });
        this.store.window(i, speed);
        return false;
      }
      // set `current` first: setChunk fires listeners, and they ask the
      // session which chunk they are now looking at
      this.current = i;
      this.replay.setChunk(c.meta, c.strings, c.arrays);
      this.attachHistory(i);
      this.store.window(i, speed);
      for (const fn of this.listeners) fn(i, c);
    }
    this.buffering = false;
    // a prefetched previous chunk may only just have landed
    if (this.historyPending) this.attachHistory(this.current);

    // Coverage can run a frame past the chunk's own last sample; clamp so the
    // comparison against replay.time does not re-seek on every frame.
    const local = Math.min(t - idx.t0[this.current], this.replay.duration);
    if (local !== this.replay.time) this.replay.seek(local);
    return true;
  }

  /**
   * Give the replay the chunk immediately before this one, so trails can reach
   * back past the seam. Only when the two are genuinely adjacent and the older
   * one is still resident - across a gap there is no history to speak of, and
   * after an eviction the trail simply stops at the boundary as it used to.
   */
  attachHistory(i) {
    const idx = this.index;
    if (i <= 0 || idx.t0[i] - idx.t1[i - 1] > 2) {
      this.replay.setHistory(null);
      return;
    }
    const prev = this.store.peek(i - 1);
    if (!prev) {
      this.replay.setHistory(null);
      // pull it back in: scrubbing backwards wants it anyway, and update()
      // retries the attach once it lands
      this.historyPending = true;
      this.store.prefetch(i - 1);
      return;
    }
    this.historyPending = false;
    this.replay.setHistory({
      T: prev.arrays.T,
      X: prev.arrays.X,
      Y: prev.arrays.Y,
      Z: prev.arrays.Z,
      offset: prev.arrays.offset,
      count: prev.arrays.count,
      byId: idMapFor(prev.arrays),
      shift: idx.t0[i] - idx.t0[i - 1],
    });
  }

  /** End of the last recorded moment before the gap containing `t`. */
  beforeGap(t) {
    const idx = this.index;
    for (let k = idx.count - 1; k >= 0; k--) {
      if (idx.t1[k] <= t) return Math.max(0, idx.t1[k] - 0.05);
    }
    return 0;
  }

  /** Wall clock: the whole point of stitching by RecordingTime. */
  realTime = true;
  dateAt(t) { return this.index.dateAt(t); }

  segmentAt(t) { return this.index.segmentAt(t); }

  stats() {
    const s = this.store.stats();
    return `${s.resident} chunks · ${s.mb.toFixed(0)} MB` + (s.pending ? ` · ${s.pending} loading` : "");
  }

  dispose() { this.store.dispose(); }
}

/**
 * Open a manifest and get as far as a playable session: index, store, first
 * chunk, replay. The first chunk is the only blocking load; everything after
 * arrives through the store.
 */
export async function openTimeline(url, onProgress) {
  const index = await loadManifest(url);
  const store = new ChunkStore(index, { maxResident: 10 });
  const first = index.chunkAtOrAfter(0);
  const c = await store.ensure(first, onProgress);
  const replay = new Replay(c.meta, c.strings, c.arrays, {
    globalMeta: { bounds: index.bounds, maxAlive: index.maxAlive },
  });
  return new TimelineSession(index, store, replay, first);
}

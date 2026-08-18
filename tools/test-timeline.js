// Exercises the multi-chunk runtime without a browser: chunk switching, gap
// skipping, cross-chunk identity, and continuity of motion over a seam.
//
//   deno run -A tools/test-timeline.js <manifest.json> [maxChunks]
//
// A real timeline runs to thousands of chunks, far more than fits in memory at
// once, so by default this tests a contiguous slice wide enough to span a
// recording boundary. Pass `all` to take the whole thing.
//
// The chunk store is stubbed out with one that parses straight off disk, so
// what is under test is the session logic rather than the worker plumbing.

import { AcmiParser } from "../src/parser/acmi.js";
import { Replay } from "../src/replay.js";
import { TimelineIndex } from "../src/timeline/manifest.js";
import { TimelineSession } from "../src/timeline/session.js";
import { makeDecompressor, readStream } from "../src/chunk/decompress.js";

const manifestPath = Deno.args[0];
if (!manifestPath) {
  console.error("usage: deno run -A tools/test-timeline.js <manifest.json> [maxChunks|all]");
  Deno.exit(1);
}
const LIMIT = Deno.args[1] === "all" ? Infinity : Number(Deno.args[1] || "90");

/**
 * Cut the manifest down to its first `n` chunks, keeping segments and pilots
 * consistent with what is left, so every check still reasons about a coherent
 * timeline rather than a manifest with dangling references.
 */
function sliceManifest(m, n) {
  const all = m.chunks.slice().sort((a, b) => a.t0 - b.t0);
  if (all.length <= n) return m;
  const chunks = all.slice(0, n);
  const lo = chunks[0].t0, hi = chunks[chunks.length - 1].t1;
  const segIds = new Set(chunks.map((c) => c.s));
  return {
    ...m,
    chunks,
    segments: (m.segments || []).filter((sg) => segIds.has(sg.id)),
    pilots: (m.pilots || [])
      .map((p) => ({ n: p.n, s: p.s.filter((x) => x[0] >= lo && x[1] <= hi) }))
      .filter((p) => p.s.length),
  };
}

let failures = 0;
function check(ok, msg) {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${msg}`);
  if (!ok) failures++;
}

const full = JSON.parse(await Deno.readTextFile(manifestPath));
const manifest = sliceManifest(full, LIMIT);
if (manifest !== full) {
  console.log(`(${full.chunks.length} chunks in the manifest; testing the first ${manifest.chunks.length})
`);
}
const base = new URL(`file:///${manifestPath.replace(/\\/g, "/")}`).href;
const index = new TimelineIndex(manifest, base);

console.log(`${index.title}`);
console.log(`  ${index.count} chunks · ${index.segments.length} recordings · ` +
  `${(index.duration / 3600).toFixed(1)} h span · ${index.gaps.length} gaps · ` +
  `${index.pilots.length} pilots / ${index.sortieCount} sorties\n`);

// --- a store that parses off disk ------------------------------------------

const origin = { x: index.world.originX, z: index.world.originZ };

async function parseChunk(i) {
  const path = decodeURIComponent(new URL(index.urls[i]).pathname).replace(/^\//, "");
  const f = await Deno.open(path, { read: true });
  const parser = new AcmiParser({ origin });
  let decomp = null, failure = null;
  for await (const raw of readStream(f.readable)) {
    if (!decomp) {
      if (raw.length < 4) continue;
      decomp = makeDecompressor(raw, (b) => parser.push(b), (e) => { failure = e; });
    }
    decomp.push(raw, false);
    if (failure) throw failure;
  }
  if (decomp) decomp.push(new Uint8Array(0), true);
  const r = parser.finish();
  return { index: i, meta: r.meta, strings: r.strings, arrays: r.arrays, bytes: 0 };
}

const cache = new Map();
let loads = 0;
async function preload(i) {
  if (!cache.has(i)) { cache.set(i, await parseChunk(i)); loads++; }
  return cache.get(i);
}
for (let i = 0; i < index.count; i++) await preload(i);
console.log(`parsed ${loads} chunks off disk\n`);

const store = {
  peek: (i) => cache.get(i) || null,
  ensure: (i) => Promise.resolve(cache.get(i)),
  window: () => {},
  stats: () => ({ resident: cache.size, pending: 0, mb: 0 }),
  dispose: () => {},
};

// --- session ----------------------------------------------------------------

const first = index.chunkAtOrAfter(0);
const c0 = cache.get(first);
const replay = new Replay(c0.meta, c0.strings, c0.arrays, {
  globalMeta: { bounds: index.bounds, maxAlive: index.maxAlive },
});
const session = new TimelineSession(index, store, replay, first);

let swaps = 0;
replay.onChunkChange(() => { swaps++; });

console.log("1. walking the whole timeline forward");
{
  let played = 0, skipped = 0, stalls = 0, playedInGap = 0;
  let t = 0;
  const step = 3.1;
  while (t < index.duration) {
    const ok = session.update(t, 1);
    if (ok) {
      played++;
      if (index.gapAt(t)) playedInGap++;
    } else if (session.pendingSeek !== null) {
      t = session.pendingSeek;
      skipped++;
      continue;
    } else stalls++;
    t += step;
  }
  check(played > 0, `${played} playable instants`);
  check(stalls === 0, `no stalls with everything resident (${stalls})`);
  check(playedInGap === 0, `never played inside dead air (${playedInGap} instants)`);
  // A coarse walk can stride clean over a short gap without ever landing in it,
  // so this bounds the skips rather than matching them exactly.
  check(
    skipped <= index.gaps.length,
    `stepped over ${skipped} gaps, manifest has ${index.gaps.length}`,
  );
  check(swaps >= index.count - 1, `replay swapped chunks ${swaps} times for ${index.count} chunks`);
}

console.log("\n2. the playhead always lands in the chunk that covers it");
{
  let bad = 0;
  for (let k = 0; k < 400; k++) {
    const t = index.snap((k / 400) * index.duration);
    if (!session.update(t, 1)) continue;
    const c = session.current;
    // `cover`, not `t1`: coverage runs across the frame of slack between two
    // consecutive chunks, which is what makes a seam continuous.
    if (t < index.t0[c] || t >= index.cover[c]) bad++;
    const local = Math.min(t - index.t0[c], replay.duration);
    if (Math.abs(replay.time - local) > 1e-6) bad++;
  }
  check(bad === 0, `400 random seeks, ${bad} landed on the wrong chunk`);
}

console.log("\n3. motion stays continuous across a chunk seam");
{
  let worstSpeed = 0, seams = 0, checked = 0;
  for (let i = 1; i < index.count; i++) {
    if (index.t0[i] - index.t1[i - 1] > 1) continue; // a real gap, not a seam
    seams++;
    const t = index.t0[i];
    session.update(t - 0.5, 1);
    const before = new Map();
    for (let s = 0; s < replay.activeCount; s++) {
      const j = replay.active[s];
      if (replay.a.count[j] < 2) continue;
      before.set(replay.a.objId[j], [replay.sx[s], replay.sy[s], replay.sz[s]]);
    }
    session.update(t + 0.5, 1);
    for (let s = 0; s < replay.activeCount; s++) {
      const j = replay.active[s];
      const p = before.get(replay.a.objId[j]);
      if (!p) continue;
      checked++;
      const d = Math.hypot(replay.sx[s] - p[0], replay.sy[s] - p[1], replay.sz[s] - p[2]);
      const speed = d / 1.0; // metres per second over the one-second straddle
      if (speed > worstSpeed) worstSpeed = speed;
    }
  }
  check(seams > 0, `${seams} seams between contiguous chunks`);
  check(checked > 0, `${checked} objects observed across a seam`);
  // anything faster than a hypersonic missile means the seam moved something
  check(worstSpeed < 1500, `fastest apparent motion over a seam ${worstSpeed.toFixed(0)} m/s`);
}

console.log("\n4. an object keeps its identity across chunks");
{
  // find a pilot whose sortie spans a chunk boundary
  let subject = null;
  for (const p of index.pilots) {
    for (const s of p.sorties) {
      const a = index.chunkAt(s.t0 + 1), b = index.chunkAt(Math.max(s.t0 + 1, s.t1 - 1));
      if (a >= 0 && b > a) { subject = { pilot: p.name, ...s, a, b }; break; }
    }
    if (subject) break;
  }
  check(!!subject, subject ? `“${subject.pilot}” spans chunks ${subject.a}..${subject.b}` : "no sortie spans a chunk boundary");
  if (subject) {
    let seen = 0, missing = 0;
    const names = new Set();
    for (let t = subject.t0 + 1; t < subject.t1 - 1; t += 4) {
      if (!session.update(t, 1)) continue;
      const i = replay.indexOfId(subject.id);
      if (i < 0) { missing++; continue; }
      seen++;
      names.add(replay.pilot(i));
    }
    check(seen > 0, `resolved id ${subject.id} at ${seen} instants`);
    check(missing === 0, `id never went missing mid-sortie (${missing} misses)`);
    check(names.size === 1, `pilot name stayed “${[...names][0]}” across chunks`);
  }
}

console.log("\n5. seeking backwards over a gap lands on recorded ground");
{
  let ok = 0, tried = 0;
  for (const g of index.gaps) {
    tried++;
    const mid = (g.t0 + g.t1) / 2;
    session.lastT = g.t1 + 10; // arriving from the future
    const res = session.update(mid, 1);
    if (!res && session.pendingSeek !== null && session.pendingSeek <= g.t0) ok++;
  }
  check(tried === 0 || ok === tried, `${ok}/${tried} backward gap crossings snapped to the previous recording`);
}

console.log("\n6. the manifest alone answers pilot queries");
{
  const all = index.searchSorties("", { limit: Infinity });
  check(all.total === index.sortieCount, `search with no query returns all ${index.sortieCount} sorties`);
  const name = index.pilots[0]?.name || "";
  const hits = index.searchSorties(name.slice(0, 6));
  check(hits.sorties.length > 0, `searching “${name.slice(0, 6)}” found ${hits.sorties.length} sorties`);
  check(
    hits.sorties.every((h) => h.t0 >= 0 && h.t1 <= index.duration + 1),
    "sortie times sit inside the timeline",
  );

  // a windowed result should sit around the playhead, not at the start
  const mid = index.duration / 2;
  const win = index.searchSorties("", { limit: 20, near: mid });
  if (win.windowed) {
    const near = win.sorties.some((s) => s.t1 >= mid * 0.5);
    check(near, "a truncated search windows onto the playhead rather than day one");
  } else {
    check(true, "no truncation needed for this timeline");
  }
}

console.log(failures ? `\n${failures} check(s) FAILED` : "\nAll checks passed.");
Deno.exit(failures ? 1 : 0);

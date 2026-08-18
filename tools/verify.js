// Check a built timeline: every chunk must stand alone, and objects that live
// across a cut must land in the same place on both sides of it.
//
//   deno run -A tools/verify.js <manifest.json> [maxChunks|all]

import { AcmiParser } from "../src/parser/acmi.js";
import { makeDecompressor, readStream } from "../src/chunk/decompress.js";

const manifestPath = Deno.args[0];
if (!manifestPath) { console.error("usage: deno run -A tools/verify.js <manifest.json> [maxChunks|all]"); Deno.exit(1); }
const LIMIT = Deno.args[1] === "all" ? Infinity : Number(Deno.args[1] || "60");
const dir = manifestPath.replace(/[\/][^\/]+$/, "");
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
const origin = { x: manifest.world.originX, z: manifest.world.originZ };

async function loadChunk(rel) {
  const f = await Deno.open(`${dir}/${rel}`, { read: true });
  const parser = new AcmiParser({ origin });
  let decomp = null, failure = null;
  for await (const raw of readStream(f.readable)) {
    if (!decomp) { if (raw.length < 4) continue; decomp = makeDecompressor(raw, (b) => parser.push(b), (e) => { failure = e; }); }
    decomp.push(raw, false);
    if (failure) throw failure;
  }
  if (decomp) decomp.push(new Uint8Array(0), true);
  return parser.finish();
}

let fail = 0;
const check = (ok, msg) => { if (!ok) { console.log(`  FAIL ${msg}`); fail++; } };

const ordered = manifest.chunks.slice().sort((a, b) => a.t0 - b.t0);
const under = ordered.slice(0, LIMIT === Infinity ? ordered.length : LIMIT);
if (under.length < ordered.length) {
  console.log(`(${ordered.length} chunks in the manifest; checking the first ${under.length})`);
}

let prev = null, prevChunk = null, prevEnd = null, prevSeg = null;
for (const c of under) {
  const r = await loadChunk(c.u);
  const n = r.meta.objectCount;
  const named = (() => { let k = 0; for (let i = 0; i < n; i++) if (r.strings[r.arrays.sType[i]]) k++; return k; })();
  console.log(`${c.u}  ${n} objects · ${(r.meta.sampleCount / 1000).toFixed(0)}k samples · ${r.meta.duration.toFixed(1)}s · typed ${named}/${n}`);
  check(n > 0, `${c.u} has no objects`);
  check(named / n > 0.98, `${c.u} only ${named}/${n} objects carry a Type - keyframe lost properties`);

  // Only chunks that are genuinely adjacent share a seam. A different
  // recording, or dead air between two, is meant to carry nothing across.
  const contiguous = prev !== null && c.s === prevSeg && c.t0 - prevEnd <= 1;
  if (prev && !contiguous) {
    console.log(`  (start of a new recording - nothing should carry over)`);
  }
  if (prev && contiguous) {
    // objects alive on both sides of the cut must match across it
    const byId = new Map();
    for (let i = 0; i < prev.meta.objectCount; i++) byId.set(prev.arrays.objId[i], i);
    let shared = 0, worst = 0, worstId = 0, missingPos = 0;
    const endT = prev.meta.duration;
    for (let j = 0; j < n; j++) {
      const i = byId.get(r.arrays.objId[j]);
      if (i === undefined) continue;
      if (prev.arrays.count[i] === 0 || r.arrays.count[j] === 0) continue;
      // last sample of the old chunk vs first sample of the new one
      const pi = prev.arrays.offset[i] + prev.arrays.count[i] - 1;
      const pj = r.arrays.offset[j];
      if (prev.arrays.T[pi] < endT - 5) continue; // it had already stopped moving
      shared++;
      const d = Math.hypot(prev.arrays.X[pi] - r.arrays.X[pj], prev.arrays.Y[pi] - r.arrays.Y[pj], prev.arrays.Z[pi] - r.arrays.Z[pj]);
      if (d > worst) { worst = d; worstId = r.arrays.objId[j]; }
      if (r.arrays.T[pj] > 0.001) missingPos++;
    }
    console.log(`  seam ${prevChunk} -> ${c.u}: ${shared} objects carried over, worst jump ${worst.toFixed(1)} m, ${missingPos} not present at #0`);
    check(shared > 0, `no objects carried across the seam into ${c.u}`);
    check(worst < 2000, `seam jump of ${worst.toFixed(0)} m on object ${worstId.toString(16)}`);
    check(missingPos === 0, `${missingPos} carried-over objects have no sample at #0 in ${c.u}`);
  }
  prev = r; prevChunk = c.u; prevEnd = c.t1; prevSeg = c.s;
}

console.log(fail ? `\n${fail} check(s) FAILED` : `\nAll checks passed (${under.length} chunks).`);
Deno.exit(fail ? 1 : 0);

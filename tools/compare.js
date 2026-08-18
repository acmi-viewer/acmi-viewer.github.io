// Definitive check: evaluate the chunked timeline and the original recording at
// the same instants and compare the whole world state.
//
//   deno run -A tools/compare.js <manifest.json> <original.acmi> [minutes]
//
// The comparison is identity-free. Rather than trusting an id mapping between
// the two, it takes the multiset of every live object's position at an instant,
// sorts it, and checks the two sides agree element for element. If chunking
// dropped, duplicated, mistyped or misplaced anything, the multisets diverge.

import { AcmiParser } from "../src/parser/acmi.js";
import { Replay } from "../src/replay.js";
import { makeDecompressor, readStream } from "../src/chunk/decompress.js";

const [manifestPath, origPath, minsArg] = Deno.args;
const MINUTES = Number(minsArg || "12");
const dir = manifestPath.replace(/[\\/][^\\/]+$/, "");
const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
const origin = { x: manifest.world.originX, z: manifest.world.originZ };

async function parseFile(path) {
  const f = await Deno.open(path, { read: true });
  const parser = new AcmiParser({ origin });
  let decomp = null, failure = null;
  for await (const raw of readStream(f.readable)) {
    if (!decomp) { if (raw.length < 4) continue; decomp = makeDecompressor(raw, (b) => parser.push(b), (e) => { failure = e; }); }
    decomp.push(raw, false);
    if (failure) throw failure;
  }
  if (decomp) decomp.push(new Uint8Array(0), true);
  const r = parser.finish();
  return new Replay(r.meta, r.strings, r.arrays);
}

/** Every live object's position, sorted, as a flat triple list. */
function stateOf(r) {
  const out = [];
  for (let s = 0; s < r.activeCount; s++) {
    const i = r.active[s];
    if (r.a.count[i] === 0) continue;
    out.push([r.sx[s], r.sy[s], r.sz[s]]);
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
  return out;
}

const TOL = 0.5; // metres; the keyframe stores lon/lat at 1e-7 deg, ~11 mm

console.log("parsing the original in full…");
const orig = await parseFile(origPath);
console.log(`  ${orig.n.toLocaleString()} objects, ${(orig.duration / 3600).toFixed(2)} h`);

const segT0 = manifest.segments[0].t0;
const chunks = [];
// only the chunks the comparison window actually reaches; a full manifest runs
// to thousands and there is no sense parsing the rest
const wanted = manifest.chunks
  .filter((c) => c.t0 - segT0 < MINUTES * 60 && c.t1 - segT0 > 0)
  .sort((a, b) => a.t0 - b.t0);
for (const c of wanted) {
  chunks.push({ local: c.t0 - segT0, end: c.t1 - segT0, replay: await parseFile(`${dir}/${c.u}`), u: c.u });
}
console.log(`  ${chunks.length} chunks loaded\n`);

let instants = 0, exact = 0, countMismatch = 0;
let worst = 0, worstAt = 0, overTol = 0, totalCompared = 0;
const hist = [0, 0, 0, 0]; // <1mm, <10mm, <100mm, more

for (let t = 3; t < MINUTES * 60 - 3; t += 6.7) {
  const c = chunks.filter((c) => t >= c.local && t < c.end).pop();
  if (!c) continue;
  instants++;
  orig.seek(t);
  c.replay.seek(t - c.local);
  const A = stateOf(orig), B = stateOf(c.replay);

  if (A.length !== B.length) { countMismatch++; continue; }
  let bad = 0;
  for (let k = 0; k < A.length; k++) {
    const d = Math.hypot(A[k][0] - B[k][0], A[k][1] - B[k][1], A[k][2] - B[k][2]);
    totalCompared++;
    if (d < 0.001) hist[0]++; else if (d < 0.01) hist[1]++; else if (d < 0.1) hist[2]++; else hist[3]++;
    if (d > worst) { worst = d; worstAt = t; }
    if (d > TOL) { bad++; overTol++; }
  }
  if (!bad) exact++;
}

const pct = instants ? (exact / instants) * 100 : 0;
console.log(`${instants} instants compared, ${totalCompared.toLocaleString()} object positions`);
console.log(`  instants matching within ${TOL} m : ${exact}/${instants}  (${pct.toFixed(1)}%)`);
console.log(`  live-object count mismatches     : ${countMismatch}`);
console.log(`  positions within   1 mm : ${hist[0].toLocaleString()}`);
console.log(`  positions within  10 mm : ${hist[1].toLocaleString()}`);
console.log(`  positions within 100 mm : ${hist[2].toLocaleString()}`);
console.log(`  positions beyond 100 mm : ${hist[3].toLocaleString()}`);
console.log(`  worst deviation         : ${(worst * 1000).toFixed(1)} mm (at t=${worstAt.toFixed(1)}s)`);
const ok = countMismatch === 0 && overTol === 0;
console.log(ok
  ? `
PASS - chunked playback reproduces the original within ${TOL} m everywhere.`
  : `
FAIL - ${countMismatch} count mismatches, ${overTol} positions beyond ${TOL} m.`);
Deno.exit(ok ? 0 : 1);

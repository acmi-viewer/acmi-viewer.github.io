// Turns whole ACMI recordings into a chunked timeline plus its manifest.
//
// Environment agnostic: the caller supplies a `source` that can stream bytes
// and a `sink` that can store them, so the same code runs as a Deno CLI over
// local files and in the browser over the File System Access API.
//
// Times in a manifest are absolute seconds since the Unix epoch, taken from
// each recording's RecordingTime header. Storing them absolutely means adding
// a recording that predates everything already in the manifest is still a pure
// append - nothing has to be rewritten. The client subtracts the earliest
// chunk's start once, at load, to get a display axis that begins at zero.

import { Chunker, ACT_BINS } from "./chunker.js";
import { makeDecompressor, readStream } from "./decompress.js";
import { KIND_COUNT } from "../parser/acmi.js";

export const MANIFEST_FORMAT = "acmi-timeline";
export const MANIFEST_VERSION = 1;

/** A fresh, empty manifest. */
export function emptyManifest(chunkSeconds = 300) {
  return {
    format: MANIFEST_FORMAT,
    version: MANIFEST_VERSION,
    title: "",
    world: null,
    bounds: null,
    chunkSeconds,
    actBins: ACT_BINS,
    maxAlive: new Array(KIND_COUNT).fill(0),
    base: "",
    nextGid: 1,
    segments: [],
    chunks: [],
    pilots: [],
  };
}

export function isManifest(o) {
  return !!o && o.format === MANIFEST_FORMAT && Array.isArray(o.chunks);
}

async function gzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function pad(n, w) { return String(n).padStart(w, "0"); }

/**
 * Chunk one recording and merge it into `manifest`.
 *
 * @param {object} opts
 * @param {{name:string,size:number,stream:()=>ReadableStream}} opts.source
 * @param {{writeChunk:(path:string,bytes:Uint8Array)=>Promise<void>}} opts.sink
 * @param {object} [opts.manifest]      existing manifest, or omitted to start one
 * @param {number} [opts.chunkSeconds]
 * @param {number} [opts.maxSeconds]    stop after this much of the source
 * @param {boolean} [opts.compress]     gzip chunk files (default true)
 * @param {(p:object)=>void} [opts.onProgress]
 * @returns {Promise<{manifest:object, stats:object}>}
 */
export async function addRecording(opts) {
  const { source, sink } = opts;
  const compress = opts.compress !== false;
  const manifest = opts.manifest && isManifest(opts.manifest)
    ? opts.manifest
    : emptyManifest(opts.chunkSeconds || 300);
  const chunkSeconds = manifest.chunkSeconds;
  // Progress reporting is cosmetic; a throw in the caller's callback must not
  // take a recording down with it.
  const report = opts.onProgress || (() => {});
  const onProgress = (p) => {
    try { report(p); } catch { /* the display is not worth failing a build over */ }
  };

  if (manifest.segments.some((s) => s.source === source.name)) {
    throw new Error(`"${source.name}" is already in this manifest`);
  }

  const segId = manifest.segments.length;
  const dir = `s${pad(segId, 3)}`;
  const ext = compress ? ".acmi.gz" : ".acmi";

  const written = [];
  const chunker = new Chunker({
    chunkSeconds,
    gid: manifest.nextGid || 1,
    globalT0: 0, // shifted onto the wall clock below, once the header is known
    maxSeconds: opts.maxSeconds,
    onProgress: (p) => onProgress({ phase: "chunk", source: source.name, ...p }),
    onChunk: async (info, bytes) => {
      const path = `${dir}/${pad(info.index, 5)}${ext}`;
      const payload = compress ? await gzip(bytes) : bytes;
      await sink.writeChunk(path, payload);
      written.push({ path, bytes: payload.length, raw: bytes.length, info });
      onProgress({
        phase: "write",
        source: source.name,
        chunk: info.index,
        localT: info.localT0,
        bytes: payload.length,
        sourceRead,
        textRead: chunker.bytesIn,
      });
    },
  });

  // --- stream the source through the chunker ------------------------------
  let decomp = null;
  let failure = null;
  // Bytes consumed from the source as it arrives, i.e. compressed for a
  // .zip.acmi. `chunker.bytesIn` counts decoded text instead, which is several
  // times larger - the two must not be confused when showing progress.
  let sourceRead = 0;
  const onBytes = (data) => { pendingBytes.push(data); };
  const pendingBytes = [];

  for await (const raw of readStream(source.stream())) {
    sourceRead += raw.length;
    if (!decomp) {
      if (raw.length < 4) continue;
      decomp = makeDecompressor(raw, onBytes, (e) => { failure = e; });
      onProgress({ phase: "open", source: source.name, container: decomp.kind });
    }
    decomp.push(raw, false);
    // fflate hands decompressed bytes back synchronously; the chunker is async
    // (it awaits chunk writes), so drain the queue out here rather than inside
    // the callback.
    while (pendingBytes.length) {
      await chunker.push(pendingBytes.shift());
      if (chunker.truncated) break;
    }
    if (failure) throw failure;
    if (chunker.truncated) break;
  }
  if (decomp && !chunker.truncated) {
    decomp.push(new Uint8Array(0), true);
    while (pendingBytes.length) await chunker.push(pendingBytes.shift());
  }
  if (failure) throw failure;
  if (!decomp) throw new Error("empty file");

  const res = await chunker.finish();

  // --- place the segment on the wall clock --------------------------------
  const g = res.global;
  const startMs = Date.parse(g.RecordingTime || "") || Date.parse(g.ReferenceTime || "") || 0;
  if (!startMs) {
    throw new Error(`"${source.name}" has no RecordingTime or ReferenceTime header to place it on the timeline`);
  }
  const startSec = startMs / 1000;

  // --- world identity ------------------------------------------------------
  const world = { lat0: res.lat0, lon0: res.lon0 };
  if (!manifest.world) {
    manifest.world = {
      lat0: world.lat0,
      lon0: world.lon0,
      // Fixed once, on the first recording: every chunk must be recentred on
      // the same point or the pieces land kilometres apart.
      originX: Math.round((res.bounds.minX + res.bounds.maxX) / 2),
      originZ: Math.round((res.bounds.minZ + res.bounds.maxZ) / 2),
    };
    manifest.title = g.Title || source.name;
  } else if (manifest.world.lat0 !== world.lat0 || manifest.world.lon0 !== world.lon0) {
    throw new Error(
      `"${source.name}" is from a different map (reference ${world.lat0}/${world.lon0}, ` +
      `manifest is ${manifest.world.lat0}/${manifest.world.lon0}). ` +
      `Recordings from different maps need separate manifests.`,
    );
  }

  // --- merge ---------------------------------------------------------------
  // The chunker measures in raw projected metres, because the origin is not
  // known until the first recording's extent is. Everything downstream renders
  // in scene space - recentred on that origin - so convert here, once, and let
  // the manifest speak a single frame of reference.
  const ox = manifest.world.originX;
  const oz = manifest.world.originZ;
  const b = {
    minX: res.bounds.minX - ox, maxX: res.bounds.maxX - ox,
    minZ: res.bounds.minZ - oz, maxZ: res.bounds.maxZ - oz,
    minY: res.bounds.minY, maxY: res.bounds.maxY,
  };
  manifest.bounds = manifest.bounds
    ? {
      minX: Math.min(manifest.bounds.minX, b.minX), maxX: Math.max(manifest.bounds.maxX, b.maxX),
      minY: Math.min(manifest.bounds.minY, b.minY), maxY: Math.max(manifest.bounds.maxY, b.maxY),
      minZ: Math.min(manifest.bounds.minZ, b.minZ), maxZ: Math.max(manifest.bounds.maxZ, b.maxZ),
    }
    : { ...b };

  for (let k = 0; k < manifest.maxAlive.length; k++) {
    manifest.maxAlive[k] = Math.max(manifest.maxAlive[k] || 0, res.peakAlive[k] || 0);
  }

  for (const w of written) {
    manifest.chunks.push({
      s: segId,
      t0: round3(startSec + w.info.t0),
      t1: round3(startSec + w.info.t1),
      u: w.path,
      b: w.bytes,
      o: w.info.objects,
      a: w.info.act.a,
      w: w.info.act.w,
      g: w.info.act.g,
    });
  }
  manifest.chunks.sort((x, y) => x.t0 - y.t0);

  mergePilots(manifest, res.sorties, startSec);

  manifest.segments.push({
    id: segId,
    source: source.name,
    title: g.Title || "",
    recordingTime: g.RecordingTime || "",
    referenceTime: g.ReferenceTime || "",
    dataSource: g.DataSource || "",
    t0: round3(startSec),
    t1: round3(startSec + res.duration),
    chunks: written.length,
    objects: res.objectCount,
    truncated: res.truncated,
  });
  manifest.segments.sort((x, y) => x.t0 - y.t0);
  manifest.nextGid = res.nextGid;

  return {
    manifest,
    stats: {
      source: source.name,
      duration: res.duration,
      chunks: written.length,
      objects: res.objectCount,
      sorties: res.sorties.length,
      bytesIn: res.bytesIn,
      sourceBytes: sourceRead,
      bytesOut: written.reduce((a, w) => a + w.bytes, 0),
      rawOut: written.reduce((a, w) => a + w.raw, 0),
      truncated: res.truncated,
      startMs,
    },
  };
}

/**
 * Fold this recording's sorties into the manifest's pilot index, grouped by
 * name so a search hits one entry per person rather than one per flight.
 */
function mergePilots(manifest, sorties, startSec) {
  const byName = new Map();
  for (const p of manifest.pilots) byName.set(p.n, p);
  for (const s of sorties) {
    let e = byName.get(s.n);
    if (!e) {
      e = { n: s.n, s: [] };
      byName.set(s.n, e);
      manifest.pilots.push(e);
    }
    e.s.push([
      round3(startSec + s.t),
      round3(startSec + s.e),
      s.i,
      s.u || "",
      s.g || "",
      s.c || "",
      s.k || "",
    ]);
  }
  for (const p of manifest.pilots) p.s.sort((a, b) => a[0] - b[0]);
  manifest.pilots.sort((a, b) => a.n.localeCompare(b.n));
}

function round3(v) { return Math.round(v * 1000) / 1000; }

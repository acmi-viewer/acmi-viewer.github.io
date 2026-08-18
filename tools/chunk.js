// Build a chunked timeline from whole ACMI recordings.
//
//   deno task chunk --out data/timeline data/*.acmi
//
// Wildcards are expanded here rather than by the shell, so the same command
// works on PowerShell and cmd, which pass globs through untouched.
//
// Recordings are routed by map: everything sharing a reference point and title
// lands in one manifest, so a folder of mixed-server recordings sorts itself
// into one timeline per server without being told which is which.
//
// Options
//   --out DIR          where timelines are written        (default data/timeline)
//   --chunk SECONDS    length of one chunk                (default 300)
//   --max-minutes N    only take the first N minutes of each recording
//   --base URL         URL prefix for chunk paths in the manifest
//   --no-compress      write plain .acmi instead of .acmi.gz
//   --dry-run          report what would be produced, write nothing

import { addRecording, emptyManifest, isManifest } from "../src/chunk/build.js";
import { makeDecompressor, readStream } from "../src/chunk/decompress.js";

// --- arguments --------------------------------------------------------------

const args = Deno.args.slice();
function opt(name, fallback) {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}
function flag(name) {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

const OUT = opt("--out", "data/timeline");
const CHUNK_SECONDS = Number(opt("--chunk", "300"));
const MAX_MINUTES = Number(opt("--max-minutes", "0"));
const BASE = opt("--base", "");
const NO_COMPRESS = flag("--no-compress");
const DRY = flag("--dry-run");
/**
 * Expand `*` and `?` ourselves. PowerShell and cmd hand globs through to the
 * program unexpanded, unlike a POSIX shell, so `data/*.acmi` would otherwise
 * arrive as a literal filename and fail to open.
 */
function expandGlobs(patterns) {
  const out = [];
  for (const pat of patterns) {
    if (!/[*?]/.test(pat)) { out.push(pat); continue; }
    const norm = pat.replace(/\\/g, "/");
    const cut = norm.lastIndexOf("/");
    const dir = cut < 0 ? "." : norm.slice(0, cut) || "/";
    const leaf = norm.slice(cut + 1);
    if (/[*?]/.test(dir)) {
      console.error(`  ! ${pat}: wildcards are only supported in the file name, not the directory`);
      continue;
    }
    const rx = new RegExp(
      "^" + leaf.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, ".") + "$",
      Deno.build.os === "windows" ? "i" : "",
    );
    let hits = 0;
    try {
      for (const e of Deno.readDirSync(dir)) {
        if (!e.isFile || !rx.test(e.name)) continue;
        out.push(dir === "." ? e.name : `${dir}/${e.name}`);
        hits++;
      }
    } catch {
      console.error(`  ! ${pat}: cannot read directory "${dir}"`);
      continue;
    }
    if (!hits) console.error(`  ! ${pat}: matched nothing`);
  }
  out.sort();
  return out;
}

const files = expandGlobs(args.filter((a) => !a.startsWith("--")));

if (!files.length) {
  console.error("usage: deno run -A tools/chunk.js [options] <file.acmi ...>");
  console.error("       see the header of this file for options");
  console.error("");
  console.error("examples:");
  console.error("  deno task chunk --out data/timeline data/*.acmi");
  console.error("  deno run -A tools/chunk.js --out data/timeline data/one.zip.acmi");
  Deno.exit(1);
}

// --- helpers ----------------------------------------------------------------

function human(n) {
  if (n > 1e9) return (n / 1e9).toFixed(2) + " GB";
  if (n > 1e6) return (n / 1e6).toFixed(1) + " MB";
  if (n > 1e3) return (n / 1e3).toFixed(0) + " kB";
  return n + " B";
}

function slug(s) {
  return (s || "timeline").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "timeline";
}

function baseName(p) { return p.split(/[\\/]/).pop(); }

/**
 * Read just enough of a recording to learn which map it belongs to. Stops at
 * the first frame marker, so this costs a megabyte or so rather than a pass
 * over the whole file.
 */
async function peekHeader(path) {
  const f = await Deno.open(path, { read: true });
  const dec = new TextDecoder();
  const global = Object.create(null);
  let text = "";
  let failure = null;
  let done = false;
  let decomp = null;
  const onBytes = (b) => { if (!done) text += dec.decode(b, { stream: true }); };

  try {
    for await (const raw of readStream(f.readable)) {
      if (!decomp) {
        if (raw.length < 4) continue;
        decomp = makeDecompressor(raw, onBytes, (e) => { failure = e; });
      }
      decomp.push(raw, false);
      if (failure) throw failure;
      const cut = text.indexOf("\n#");
      if (cut >= 0) { text = text.slice(0, cut); done = true; break; }
      if (text.length > (8 << 20)) { done = true; break; }
    }
  } catch (e) {
    try { f.close(); } catch { /* already closed by the stream */ }
    throw e;
  }
  if (!done) { try { f.close(); } catch { /* stream consumed it */ } }

  for (const line of text.split("\n")) {
    if (!line.startsWith("0,")) continue;
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const key = line.slice(2, eq);
    if (global[key] === undefined) global[key] = line.slice(eq + 1).replace(/\r$/, "");
  }
  return global;
}

async function readManifest(path) {
  try {
    const txt = await Deno.readTextFile(path);
    const m = JSON.parse(txt);
    return isManifest(m) ? m : null;
  } catch {
    return null;
  }
}

// --- route the sources by map ----------------------------------------------

console.log(`Inspecting ${files.length} recording${files.length === 1 ? "" : "s"}…`);

const groups = new Map(); // slug -> { title, key, files: [] }
for (const path of files) {
  let g;
  try {
    g = await peekHeader(path);
  } catch (e) {
    console.error(`  ! ${baseName(path)}: ${e.message || e}`);
    continue;
  }
  const title = g.Title || "timeline";
  const key = `${title}|${g.ReferenceLatitude}|${g.ReferenceLongitude}`;
  const name = slug(title);
  if (!groups.has(name)) groups.set(name, { title, key, files: [] });
  const grp = groups.get(name);
  if (grp.key !== key) {
    console.error(`  ! ${baseName(path)}: same title but a different reference point, skipped`);
    continue;
  }
  grp.files.push({ path, recordingTime: g.RecordingTime || g.ReferenceTime || "" });
}

for (const [name, grp] of groups) {
  grp.files.sort((a, b) => (Date.parse(a.recordingTime) || 0) - (Date.parse(b.recordingTime) || 0));
  console.log(`  ${name}: ${grp.files.length} recording${grp.files.length === 1 ? "" : "s"}`);
}

if (DRY) {
  console.log("\n--dry-run: nothing written.");
  Deno.exit(0);
}

// --- build ------------------------------------------------------------------

let grandBytes = 0;

for (const [name, grp] of groups) {
  const dir = `${OUT}/${name}`;
  const manifestPath = `${dir}/manifest.json`;
  await Deno.mkdir(dir, { recursive: true });

  let manifest = await readManifest(manifestPath);
  if (manifest) {
    console.log(`\n[${name}] appending to existing manifest (${manifest.segments.length} segments)`);
  } else {
    manifest = emptyManifest(CHUNK_SECONDS);
    console.log(`\n[${name}] new manifest, ${CHUNK_SECONDS}s chunks`);
  }
  if (BASE) manifest.base = BASE;

  const sink = {
    async writeChunk(rel, bytes) {
      const full = `${dir}/${rel}`;
      const slash = full.lastIndexOf("/");
      await Deno.mkdir(full.slice(0, slash), { recursive: true });
      await Deno.writeFile(full, bytes);
      grandBytes += bytes.length;
    },
  };

  for (const { path } of grp.files) {
    const src = baseName(path);
    if (manifest.segments.some((s) => s.source === src)) {
      console.log(`  = ${src} (already in manifest, skipped)`);
      continue;
    }
    const stat = await Deno.stat(path);
    const t0 = performance.now();
    let lastLine = -Infinity; // let the first update through at once
    const short = src.length > 34 ? src.slice(0, 31) + "…" : src.padEnd(34);
    const status = (text) => {
      Deno.stdout.writeSync(new TextEncoder().encode(`\r  … ${short}  ${text.padEnd(30)}`));
    };
    const clearStatus = () => {
      Deno.stdout.writeSync(new TextEncoder().encode("\r" + " ".repeat(72) + "\r"));
    };

    const file = await Deno.open(path, { read: true });
    try {
      const { stats } = await addRecording({
        source: { name: src, size: stat.size, stream: () => file.readable },
        sink,
        manifest,
        chunkSeconds: CHUNK_SECONDS,
        maxSeconds: MAX_MINUTES > 0 ? MAX_MINUTES * 60 : undefined,
        compress: !NO_COMPRESS,
        onProgress: (p) => {
          const now = performance.now();
          if (p.phase !== "write" || now - lastLine < 400) return;
          lastLine = now;
          const pct = stat.size && p.sourceRead
            ? ` · ${Math.min(100, (p.sourceRead / stat.size) * 100).toFixed(0)}%`
            : "";
          status(`chunk ${p.chunk} · ${(p.localT / 60).toFixed(0)} min in${pct}`);
        },
      });
      const secs = (performance.now() - t0) / 1000;
      Deno.stdout.writeSync(new TextEncoder().encode("\r" + " ".repeat(78) + "\r"));
      console.log(
        `  + ${src}\n` +
        `      ${(stats.duration / 3600).toFixed(2)} h · ${stats.chunks} chunks · ` +
        `${stats.objects.toLocaleString()} objects · ${stats.sorties.toLocaleString()} sorties\n` +
        `      read ${human(stats.sourceBytes)} → ${human(stats.bytesIn)} of text · ` +
        `wrote ${human(stats.bytesOut)} (${human(stats.rawOut)} of text) · ${secs.toFixed(1)}s` +
        (stats.truncated ? `  [truncated at ${MAX_MINUTES} min]` : ""),
      );
    } catch (e) {
      clearStatus();
      console.error(`  ! ${src}: ${e.message || e}`);
    } finally {
      try { file.close(); } catch { /* the stream already closed it */ }
    }

    await Deno.writeTextFile(manifestPath, JSON.stringify(manifest));
  }

  const span = manifest.chunks.length
    ? manifest.chunks[manifest.chunks.length - 1].t1 - manifest.chunks[0].t0
    : 0;
  const manifestSize = (await Deno.stat(manifestPath)).size;
  console.log(
    `  → ${manifestPath}\n` +
    `      ${manifest.segments.length} segments · ${manifest.chunks.length} chunks · ` +
    `${manifest.pilots.length.toLocaleString()} pilots · spanning ${(span / 3600).toFixed(1)} h\n` +
    `      manifest ${human(manifestSize)}`,
  );
}

console.log(`\nDone. ${human(grandBytes)} of chunks written under ${OUT}/`);

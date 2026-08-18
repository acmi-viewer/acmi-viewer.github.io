// Loader worker: streams a .acmi (raw text, zipped, or gzipped) through the
// ACMI parser and hands the packed typed arrays back to the main thread.

import { Unzip, UnzipInflate, Gunzip } from "../../vendor/fflate.js";
import { AcmiParser } from "./acmi.js";

/** Wraps whatever container the recording arrives in into a byte sink. */
function makeDecompressor(head, onBytes, onError) {
  const isZip = head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04;
  const isGzip = head[0] === 0x1f && head[1] === 0x8b;

  if (isZip) {
    const unzip = new Unzip();
    unzip.register(UnzipInflate);
    let picked = false;
    unzip.onfile = (file) => {
      // A Tacview .zip.acmi holds exactly one text entry; ignore anything else.
      if (picked || /\/$/.test(file.name)) return;
      picked = true;
      file.ondata = (err, data) => {
        if (err) return onError(err);
        if (data && data.length) onBytes(data);
      };
      file.start();
    };
    return {
      kind: "zip",
      push: (chunk, final) => unzip.push(chunk, final),
    };
  }

  if (isGzip) {
    const gunzip = new Gunzip();
    gunzip.ondata = (data) => { if (data && data.length) onBytes(data); };
    return {
      kind: "gzip",
      push: (chunk, final) => gunzip.push(chunk, final),
    };
  }

  return { kind: "text", push: (chunk) => { if (chunk.length) onBytes(chunk); } };
}

async function* readStream(stream) {
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

async function run(source) {
  let stream, totalCompressed = 0, label = "";

  if (source.url) {
    const res = await fetch(source.url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${source.url}`);
    totalCompressed = Number(res.headers.get("content-length")) || 0;
    label = decodeURIComponent(source.url.split("/").pop() || source.url);
    stream = res.body;
    if (!stream) throw new Error("streaming fetch is not available in this browser");
  } else {
    totalCompressed = source.file.size;
    label = source.file.name;
    stream = source.file.stream();
  }

  const parser = new AcmiParser();
  let failure = null;
  let read = 0;
  let lastPost = 0;

  let decomp = null;
  const onBytes = (data) => parser.push(data);
  const onError = (err) => { failure = err; };

  for await (const chunk of readStream(stream)) {
    if (failure) break;
    if (!decomp) {
      if (chunk.length < 4) continue; // pathologically small first chunk
      decomp = makeDecompressor(chunk, onBytes, onError);
      postMessage({ type: "info", container: decomp.kind, label, totalCompressed });
    }
    decomp.push(chunk, false);
    read += chunk.length;
    const now = performance.now();
    if (now - lastPost > 100) {
      lastPost = now;
      postMessage({
        type: "progress",
        phase: "load",
        read,
        totalCompressed,
        expanded: parser.bytes,
        objects: parser.objects.length,
      });
    }
  }
  if (decomp) decomp.push(new Uint8Array(0), true);
  if (failure) throw failure;
  if (!decomp) throw new Error("empty file");

  postMessage({ type: "progress", phase: "index", read, totalCompressed, expanded: parser.bytes, objects: parser.objects.length });

  const result = parser.finish();
  result.meta.label = label;

  const transfer = Object.values(result.arrays).map((a) => a.buffer);
  postMessage({ type: "done", meta: result.meta, strings: result.strings, arrays: result.arrays }, transfer);
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type !== "load") return;
  const t0 = performance.now();
  run(msg)
    .then(() => postMessage({ type: "timing", ms: performance.now() - t0 }))
    .catch((err) => postMessage({ type: "error", message: String(err && err.message || err) }));
};

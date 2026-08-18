// Loader worker: streams a .acmi (raw text, zipped, or gzipped) through the
// ACMI parser and hands the packed typed arrays back to the main thread.
//
// Requests carry an id and the worker stays alive between them, so a chunk
// store can keep a couple of these warm and run a prefetch alongside the load
// the user is actually waiting on.

import { makeDecompressor, readStream } from "../chunk/decompress.js";
import { AcmiParser } from "./acmi.js";

async function run(msg) {
  const { id, origin } = msg;
  const quiet = !!msg.quiet;
  let stream, totalCompressed = 0, label = "";

  if (msg.url) {
    const res = await fetch(msg.url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${msg.url}`);
    totalCompressed = Number(res.headers.get("content-length")) || 0;
    label = decodeURIComponent(msg.url.split("/").pop() || msg.url);
    stream = res.body;
    if (!stream) throw new Error("streaming fetch is not available in this browser");
  } else {
    totalCompressed = msg.file.size;
    label = msg.file.name;
    stream = msg.file.stream();
  }

  const parser = new AcmiParser({ origin: origin || null });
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
      if (!quiet) postMessage({ type: "info", id, container: decomp.kind, label, totalCompressed });
    }
    decomp.push(chunk, false);
    read += chunk.length;
    const now = performance.now();
    if (!quiet && now - lastPost > 100) {
      lastPost = now;
      postMessage({
        type: "progress",
        id,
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

  if (!quiet) {
    postMessage({
      type: "progress", id, phase: "index",
      read, totalCompressed, expanded: parser.bytes, objects: parser.objects.length,
    });
  }

  const result = parser.finish();
  result.meta.label = label;
  result.meta.bytes = read;

  const transfer = Object.values(result.arrays).map((a) => a.buffer);
  postMessage(
    { type: "done", id, meta: result.meta, strings: result.strings, arrays: result.arrays },
    transfer,
  );
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type !== "load") return;
  const t0 = performance.now();
  run(msg)
    .then(() => postMessage({ type: "timing", id: msg.id, ms: performance.now() - t0 }))
    .catch((err) => postMessage({ type: "error", id: msg.id, message: String((err && err.message) || err) }));
};

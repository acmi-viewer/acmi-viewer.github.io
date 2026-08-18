// Builds a chunked timeline in the browser, off the main thread.
//
// Takes the File objects the user picked plus a directory handle from the File
// System Access API, and writes chunks and manifest.json straight into that
// folder. Chunking a six hour recording is twenty-odd seconds of solid parsing,
// which is exactly the kind of work that must not run on the UI thread.

import { addRecording, emptyManifest, isManifest } from "./build.js";

/** A sink that writes into a directory the user picked. */
function dirSink(root) {
  return {
    async writeChunk(rel, bytes) {
      const parts = rel.split("/");
      let dir = root;
      for (let i = 0; i < parts.length - 1; i++) {
        dir = await dir.getDirectoryHandle(parts[i], { create: true });
      }
      const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
      const ws = await fh.createWritable();
      await ws.write(bytes);
      await ws.close();
    },
  };
}

async function readManifest(root) {
  try {
    const fh = await root.getFileHandle("manifest.json");
    const text = await (await fh.getFile()).text();
    const m = JSON.parse(text);
    return isManifest(m) ? m : null;
  } catch {
    return null;
  }
}

async function writeManifest(root, manifest) {
  const fh = await root.getFileHandle("manifest.json", { create: true });
  const ws = await fh.createWritable();
  await ws.write(new TextEncoder().encode(JSON.stringify(manifest)));
  await ws.close();
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type !== "build") return;
  const { files, dir, chunkSeconds, maxMinutes, base } = msg;

  try {
    let manifest = await readManifest(dir);
    if (!manifest) manifest = emptyManifest(chunkSeconds || 300);
    if (base !== undefined) manifest.base = base;
    const sink = dirSink(dir);

    postMessage({
      type: "start",
      existing: { segments: manifest.segments.length, chunks: manifest.chunks.length },
    });

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      if (manifest.segments.some((s) => s.source === file.name)) {
        postMessage({ type: "skip", file: file.name, reason: "already in this manifest" });
        continue;
      }
      postMessage({ type: "file", file: file.name, i, total: files.length });
      try {
        const { stats } = await addRecording({
          source: { name: file.name, size: file.size, stream: () => file.stream() },
          sink,
          manifest,
          chunkSeconds: chunkSeconds || 300,
          maxSeconds: maxMinutes > 0 ? maxMinutes * 60 : undefined,
          onProgress: (p) => postMessage({ type: "progress", file: file.name, ...p }),
        });
        // save after every recording, so an interrupted build leaves a usable
        // manifest for everything already written
        await writeManifest(dir, manifest);
        postMessage({ type: "fileDone", file: file.name, stats });
      } catch (err) {
        postMessage({ type: "fileError", file: file.name, message: String((err && err.message) || err) });
      }
    }

    await writeManifest(dir, manifest);
    postMessage({
      type: "done",
      summary: {
        title: manifest.title,
        segments: manifest.segments.length,
        chunks: manifest.chunks.length,
        pilots: manifest.pilots.length,
        span: manifest.chunks.length
          ? manifest.chunks[manifest.chunks.length - 1].t1 - manifest.chunks[0].t0
          : 0,
      },
    });
  } catch (err) {
    postMessage({ type: "error", message: String((err && err.message) || err) });
  }
};

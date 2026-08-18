// The "build a timeline" tab.
//
// Chunking happens in a worker writing through the File System Access API, so
// the output lands in a folder the user picked and the page stays responsive
// while a 100 MB recording is taken apart. Where that API is missing (Firefox,
// Safari) the tab explains itself and points at the CLI, which does the same
// job through the same code.

export function installBuilder({ humanBytes, humanSpan, onBuilt }) {
  const $ = (id) => document.getElementById(id);
  const btnPickDir = $("btnPickDir");
  const dirLabel = $("dirLabel");
  const buildDrop = $("buildDrop");
  const buildInput = $("buildInput");
  const buildList = $("buildList");
  const buildChunk = $("buildChunk");
  const buildLimit = $("buildLimit");
  const buildBase = $("buildBase");
  const btnBuild = $("btnBuild");
  const buildLog = $("buildLog");

  const supported = typeof window.showDirectoryPicker === "function";
  let dirHandle = null;
  let files = [];
  let running = false;

  if (!supported) {
    btnPickDir.disabled = true;
    dirLabel.innerHTML =
      "This browser cannot write to a folder from a web page. " +
      "Use Chrome or Edge, or build from the command line:<br>" +
      "<code>deno task chunk --out data/timeline data/*.acmi</code>";
    return;
  }

  function log(text, cls) {
    buildLog.hidden = false;
    const line = document.createElement("div");
    if (cls) line.className = cls;
    line.textContent = text;
    buildLog.appendChild(line);
    buildLog.scrollTop = buildLog.scrollHeight;
    return line;
  }

  function refresh() {
    btnBuild.disabled = running || !dirHandle || files.length === 0;
    if (!files.length) {
      buildList.textContent = "nothing selected";
      buildList.classList.add("muted");
      return;
    }
    buildList.classList.remove("muted");
    const total = files.reduce((a, f) => a + f.size, 0);
    buildList.textContent =
      `${files.length} recording${files.length === 1 ? "" : "s"} · ${humanBytes(total)}\n` +
      files.map((f) => `  ${f.name}  (${humanBytes(f.size)})`).join("\n");
  }

  btnPickDir.addEventListener("click", async () => {
    try {
      dirHandle = await window.showDirectoryPicker({ mode: "readwrite", id: "acmi-timeline" });
      dirLabel.textContent = `writing to “${dirHandle.name}”`;
      dirLabel.classList.remove("muted");
    } catch {
      /* the picker was dismissed */
    }
    refresh();
  });

  function takeFiles(list) {
    files = Array.from(list).filter((f) => /\.(acmi|zip|txt|gz)$/i.test(f.name));
    refresh();
  }

  buildInput.addEventListener("change", () => takeFiles(buildInput.files || []));
  for (const ev of ["dragenter", "dragover"]) {
    buildDrop.addEventListener(ev, (e) => { e.preventDefault(); buildDrop.classList.add("over"); });
  }
  for (const ev of ["dragleave", "drop"]) {
    buildDrop.addEventListener(ev, (e) => { e.preventDefault(); buildDrop.classList.remove("over"); });
  }
  buildDrop.addEventListener("drop", (e) => {
    e.preventDefault();
    takeFiles((e.dataTransfer && e.dataTransfer.files) || []);
  });

  btnBuild.addEventListener("click", () => {
    if (running || !dirHandle || !files.length) return;
    running = true;
    btnBuild.disabled = true;
    btnBuild.textContent = "Building…";
    buildLog.hidden = false;
    buildLog.textContent = "";

    const worker = new Worker(new URL("../chunk/build-worker.js", import.meta.url), { type: "module" });
    let currentLine = null;
    const t0 = performance.now();

    worker.onmessage = (e) => {
      const m = e.data;
      switch (m.type) {
        case "start":
          log(m.existing.segments
            ? `Appending to a manifest with ${m.existing.segments} recordings and ${m.existing.chunks} chunks.`
            : "Starting a new manifest.");
          break;
        case "file":
          log(`\n[${m.i + 1}/${m.total}] ${m.file}`, "hd");
          currentLine = log("  opening…", "muted");
          break;
        case "skip":
          log(`  skipped — ${m.reason}`, "muted");
          break;
        case "progress":
          if (!currentLine) break;
          if (m.phase === "write") {
            currentLine.textContent = `  chunk ${m.chunk} · ${(m.localT / 60).toFixed(1)} min in`;
          } else if (m.phase === "chunk") {
            currentLine.textContent = `  ${humanBytes(m.bytesIn)} read · ${(m.time / 60).toFixed(1)} min in`;
          } else if (m.phase === "open") {
            currentLine.textContent = `  container: ${m.container}`;
          }
          break;
        case "fileDone": {
          const s = m.stats;
          if (currentLine) {
            currentLine.textContent =
              `  ${(s.duration / 3600).toFixed(2)} h · ${s.chunks} chunks · ` +
              `${s.objects.toLocaleString()} objects · ${s.sorties.toLocaleString()} sorties · ` +
              `wrote ${humanBytes(s.bytesOut)}`;
            currentLine.className = "";
          }
          currentLine = null;
          break;
        }
        case "fileError":
          log(`  failed — ${m.message}`, "err");
          currentLine = null;
          break;
        case "done": {
          const s = m.summary;
          log(
            `\nDone in ${((performance.now() - t0) / 1000).toFixed(1)}s — “${s.title}”: ` +
            `${s.segments} recordings, ${s.chunks} chunks, ${s.pilots} pilots, spanning ${humanSpan(s.span)}.`,
            "hd",
          );
          log("Open it from the “Open a timeline” tab.", "muted");
          worker.terminate();
          running = false;
          btnBuild.textContent = "Build timeline";
          refresh();
          if (onBuilt) onBuilt();
          break;
        }
        case "error":
          log(`Build failed — ${m.message}`, "err");
          worker.terminate();
          running = false;
          btnBuild.textContent = "Build timeline";
          refresh();
          break;
      }
    };
    worker.onerror = (err) => {
      log(`Build worker failed — ${err.message || err}`, "err");
      running = false;
      btnBuild.textContent = "Build timeline";
      refresh();
    };

    worker.postMessage({
      type: "build",
      files,
      dir: dirHandle,
      chunkSeconds: Number(buildChunk.value),
      maxMinutes: Number(buildLimit.value),
      base: buildBase.value.trim(),
    });
  });

  refresh();
}

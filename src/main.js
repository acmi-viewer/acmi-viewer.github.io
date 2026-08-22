// App wiring: load a recording, then run the clock -> seek -> render loop.

import { Replay } from "./replay.js";
import { Player, formatClock } from "./player.js";
import { Viewer } from "./scene/viewer.js";
import {
  Timeline,
  Overview,
  singleSource,
  timelineSource,
} from "./ui/timeline.js";
import { ObjectList, Inspector } from "./ui/panels.js";
import { SingleSession, openTimeline } from "./timeline/session.js";
import { installBuilder } from "./ui/builder.js";
import {
  clockLabel,
  full as fullDate,
  toggleZone,
  zoneName,
} from "./ui/clock.js";
import { KIND, KIND_NAMES, KIND_COUNT } from "./parser/acmi.js";
import { colorOf } from "./palette.js";

const $ = (id) => document.getElementById(id);

const els = {
  view: $("view"),
  labels: $("labels"),
  hoverTip: $("hoverTip"),
  title: $("title"),
  stats: $("stats"),
  btnOpen: $("btnOpen"),
  loader: $("loader"),
  recordings: $("recordings"),
  dropzone: $("dropzone"),
  fileInput: $("fileInput"),
  progress: $("progress"),
  progressFill: $("progressFill"),
  progressText: $("progressText"),
  loadError: $("loadError"),
  timeline: $("timeline"),
  overview: $("overview"),
  overviewWrap: $("overviewWrap"),
  zoomWrap: $("zoomWrap"),
  zoomVal: $("zoomVal"),
  btnZoomIn: $("btnZoomIn"),
  btnZoomOut: $("btnZoomOut"),
  buffering: $("buffering"),
  bufferText: $("bufferText"),
  segLabel: $("segLabel"),
  clock: $("clock"),
  scrubTip: $("scrubTip"),
  manifests: $("manifests"),
  manifestUrl: $("manifestUrl"),
  btnOpenManifest: $("btnOpenManifest"),
  manifestDrop: $("manifestDrop"),
  manifestInput: $("manifestInput"),
  btnPlay: $("btnPlay"),
  btnBack: $("btnBack"),
  btnFwd: $("btnFwd"),
  btnSlower: $("btnSlower"),
  btnFaster: $("btnFaster"),
  speedVal: $("speedVal"),
  clockMission: $("clockMission"),
  clockElapsed: $("clockElapsed"),
  objList: $("objList"),
  objSearch: $("objSearch"),
  objActive: $("objActive"),
  objGroup: $("objGroup"),
  objCount: $("objCount"),
  layers: $("layers"),
  inspector: $("inspector"),
  optFollow: $("optFollow"),
  optLabels: $("optLabels"),
  optGrid: $("optGrid"),
  optTrails: $("optTrails"),
  optTrailSel: $("optTrailSel"),
  optCurtain: $("optCurtain"),
  optTrailLen: $("optTrailLen"),
  trailLenVal: $("trailLenVal"),
  btnFrameAll: $("btnFrameAll"),
  btnZoomSel: $("btnZoomSel"),
};

const viewer = new Viewer(els.view, els.labels);
viewer.showLabels = true;

const inspector = new Inspector(els.inspector);
inspector.select(-1);

let session = null;
let replay = null;
let player = new Player(1);
// the global object id of the selection, so it survives a chunk change
let selectedId = 0;
// where the current session came from, when that is a URL someone else could
// open; null for anything loaded off this machine
let shareSource = null;

const timeline = new Timeline(els.timeline, player);
const overview = new Overview(els.overview, player);

/** Seconds between this chunk's local clock and the timeline's. */
function timeBase() {
  return session && session.kind === "timeline"
    ? session.index.t0[session.current]
    : 0;
}

const objectList = new ObjectList(
  els.objList,
  {
    search: els.objSearch,
    activeOnly: els.objActive,
    group: els.objGroup,
    count: els.objCount,
  },
  (i) => {
    // A departed unit still has a track: jump to the moment it appears so
    // clicking a past life actually shows you that life. `tFirst` can point back
    // before this chunk, in which case the seek pulls in an earlier one.
    if (replay && !replay.isActive(i) && replay.a.count[i] > 0) {
      const a = replay.a;
      const first = (a.tFirst ? a.tFirst[i] : a.t0[i]) + timeBase();
      if (first < timeBase()) {
        pendingSelectId = a.objId[i];
        player.seek(first + 1);
        els.optFollow.checked = true;
        return;
      }
      player.seek(first);
      replay.seek(player.time - timeBase()); // make it live now, so centring has a position
    }
    els.optFollow.checked = true; // picking from the list means "watch this one"
    select(i);
    viewer.centerOn(i);
  },
  (sortie) => {
    // A sortie from the manifest index. Pick the unit up by its timeline-wide id
    // once the chunk covering that moment has arrived.
    els.optFollow.checked = true;
    pendingSelectId = sortie.id;
    // Travel only if it is not already up. Clicking the row for something you are
    // watching right now should select it, not throw the playhead back to the
    // moment it spawned - the same rule the per-chunk rows follow.
    if (player.time >= sortie.t0 && player.time <= sortie.t1) return;
    player.seek(sortie.t0 + 1);
    timeline.setWindow(sortie.t0 - 60, sortie.t0 - 60 + timeline.span);
  },
);

// a selection asked for before its chunk was resident
let pendingSelectId = 0;
// a comparison a link asked for, applied once the selection above has landed;
// it remembers which selection it belongs to so it cannot attach to a unit the
// user picked by hand while the linked one was still loading
let pendingRelateId = 0;
let pendingRelateSelId = 0;

// --- layer toggles ----------------------------------------------------------

const LAYER_ORDER = [
  KIND.PLANE,
  KIND.HELI,
  KIND.MISSILE,
  KIND.BOMB,
  KIND.SHIP,
  KIND.VEHICLE,
  KIND.STATIC,
  KIND.HUMAN,
  KIND.SHELL,
  KIND.FLARE,
  KIND.CHAFF,
  KIND.DEBRIS,
];
const LAYER_DEFAULT = new Uint8Array(KIND_COUNT).fill(1);
LAYER_DEFAULT[KIND.SHELL] = 0;
LAYER_DEFAULT[KIND.CHAFF] = 0;
LAYER_DEFAULT[KIND.DEBRIS] = 0;
LAYER_DEFAULT[KIND.STATIC] = 0;

function buildLayerToggles() {
  els.layers.textContent = "";
  for (const k of LAYER_ORDER) {
    const label = document.createElement("label");
    label.className = "chk";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = LAYER_DEFAULT[k] === 1;
    input.addEventListener("change", () => {
      if (viewer.entities) viewer.entities.setKindVisible(k, input.checked);
    });
    const span = document.createElement("span");
    span.textContent = KIND_NAMES[k];
    label.append(input, span);
    els.layers.appendChild(label);
  }
}
buildLayerToggles();

// --- selection --------------------------------------------------------------

/**
 * Identity of the current selection, captured while its chunk is still loaded.
 * A unit can be shot down and left behind by the playhead, at which point no
 * index refers to it any more - this is what the inspector falls back to.
 */
let selectedSnapshot = null;

function snapshotOf(i) {
  const r = replay;
  const base = timeBase();
  const a = r.a;
  const first = (a.tFirst ? a.tFirst[i] : a.t0[i]) + base;
  return {
    id: a.objId[i],
    hexId: r.hexId(i),
    title: r.pilot(i) || r.name(i) || r.hexId(i),
    subtitle: r.name(i)
      ? `${r.name(i)} · ${KIND_NAMES[a.kind[i]]}`
      : KIND_NAMES[a.kind[i]],
    coalition: r.coalition(i),
    country: r.country(i),
    group: r.group(i),
    type: r.type(i),
    color: colorOf(r.color(i)),
    t0: first,
    t1: a.tEnd[i] + base,
  };
}

function select(i) {
  const id = i >= 0 && replay ? replay.a.objId[i] : 0;
  // Watching someone else - or nobody - ends the comparison. Re-selecting the
  // same unit does not: that is what a chunk boundary looks like from here.
  if (id !== selectedId) {
    setRelated(-1);
    if (id !== pendingRelateSelId) pendingRelateId = 0;
  }
  selectedId = id;
  selectedSnapshot = i >= 0 && replay ? snapshotOf(i) : null;
  viewer.select(i);
  inspector.select(i);
  objectList.setSelected(i, selectedId);
  objectList.setSelectedSnapshot(selectedSnapshot);
  refreshHighlight();
  if (i < 0) {
    els.optFollow.checked = false;
    viewer.setFollow(false);
  } else if (els.optFollow.checked) {
    viewer.setFollow(true);
  }
}

// --- relative geometry -------------------------------------------------------

/** The unit pinned against the selection, by timeline-wide id. 0 = none. */
let relatedId = 0;

function setRelated(i) {
  relatedId = i >= 0 && replay ? replay.a.objId[i] : 0;
  viewer.setRelated(i);
}

/**
 * Shift-click pins the closure readout to a unit and leaves everything else
 * alone: the selection, the camera and the follow lock all stay put. Clicking
 * empty space, the pinned unit again, or the unit already being watched drops
 * the pin; Escape and picking someone else drop it through select().
 */
viewer.onRelate((hit) => {
  if (!replay || viewer.selected < 0) return;
  if (hit === viewer.selected) return;
  setRelated(hit < 0 || hit === viewer.related ? -1 : hit);
});

/**
 * Shift-clicking a row in the object list is the same gesture by other means,
 * with the same limits: only a unit present right now can be compared, so a
 * departed row or a sortie outside the loaded chunk is ignored rather than
 * being turned into a seek the way a plain click would.
 */
objectList.onRelate = (info) => {
  if (!replay || viewer.selected < 0) return;
  const i = info.index !== undefined ? info.index : replay.indexOfId(info.id);
  if (i < 0 || i === viewer.selected || !replay.isActive(i)) return;
  setRelated(i === viewer.related ? -1 : i);
};

// the viewer can drop follow on its own (a pan drag), so mirror it back
viewer.onFollowChange((on) => {
  els.optFollow.checked = on;
});

viewer.onPick((i) => select(i));
viewer.onPickDouble((i) => {
  els.optFollow.checked = true;
  select(i);
  viewer.setFollow(true);
});

// --- loading ----------------------------------------------------------------

let worker = null;

function humanBytes(n) {
  if (n > 1e9) return (n / 1e9).toFixed(2) + " GB";
  if (n > 1e6) return (n / 1e6).toFixed(1) + " MB";
  if (n > 1e3) return (n / 1e3).toFixed(0) + " kB";
  return n + " B";
}

function humanSpan(sec) {
  if (sec >= 86400) return `${(sec / 86400).toFixed(1)} days`;
  if (sec >= 3600) return `${(sec / 3600).toFixed(1)} h`;
  return `${Math.round(sec / 60)} min`;
}

function progress(text, frac) {
  els.progress.hidden = false;
  els.loadError.hidden = true;
  if (frac !== undefined && frac !== null) {
    els.progressFill.style.width = `${Math.min(100, frac * 100).toFixed(1)}%`;
  }
  els.progressText.textContent = text;
}

function loadFailed(msg) {
  els.progress.hidden = true;
  els.loadError.hidden = false;
  els.loadError.textContent = msg;
}

/** Load one recording, whole, into memory. */
function loadSingle(source) {
  setShareSource("recording", source.url);
  progress("Starting…", 0);
  if (worker) worker.terminate();
  worker = new Worker(new URL("./parser/worker.js", import.meta.url), {
    type: "module",
  });

  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "progress") {
      const frac = m.totalCompressed ? m.read / m.totalCompressed : null;
      progress(
        m.phase === "index"
          ? "Indexing tracks…"
          : `${humanBytes(m.read)}${m.totalCompressed ? " of " + humanBytes(m.totalCompressed) : ""} read · ` +
              `${humanBytes(m.expanded)} decoded · ${m.objects.toLocaleString()} objects`,
        frac,
      );
    } else if (m.type === "done") {
      progress("Building scene…", 1);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          beginSession(
            new SingleSession(new Replay(m.meta, m.strings, m.arrays)),
          );
        }),
      );
    } else if (m.type === "error") {
      loadFailed(`Could not read the recording:\n${m.message}`);
    }
  };
  worker.onerror = (e) => loadFailed(`Worker failed: ${e.message || e}`);
  // A relative URL inside the worker would resolve against the worker script's
  // own path, not the page's, so pin it to an absolute one here.
  const msg = { type: "load", id: 1, ...source };
  if (msg.url) msg.url = new URL(msg.url, location.href).href;
  worker.postMessage(msg);
}

/** Open a chunked timeline from a manifest URL. */
async function loadTimelineFrom(url) {
  setShareSource("timeline", url);
  progress("Reading manifest…", 0);
  try {
    const s = await openTimeline(url, (m) => {
      const frac = m.totalCompressed ? m.read / m.totalCompressed : null;
      progress(
        `First chunk: ${humanBytes(m.read)} read · ${m.objects.toLocaleString()} objects`,
        frac,
      );
    });
    progress("Building scene…", 1);
    requestAnimationFrame(() => requestAnimationFrame(() => beginSession(s)));
  } catch (e) {
    loadFailed(`Could not open the timeline:\n${(e && e.message) || e}`);
  }
}

/** Swap in a freshly loaded session and rebuild everything hanging off it. */
function beginSession(s) {
  if (session) session.dispose();
  session = s;
  replay = s.replay;
  selectedId = 0;
  relatedId = 0;
  pendingSelectId = 0;
  pendingRelateId = 0;

  player = new Player(s.duration);
  player.onChange(updateTransport);

  const isTimeline = s.kind === "timeline";
  const src = isTimeline ? timelineSource(s.index) : singleSource(replay);

  timeline.setPlayer(player);
  timeline.setSource(src);
  overview.setPlayer(player);
  overview.setSource(src);
  els.overviewWrap.hidden = !isTimeline;
  els.zoomWrap.hidden = !isTimeline;
  // the transport grows by the height of the overview strip
  document.documentElement.style.setProperty(
    "--bottom-h",
    isTimeline ? "126px" : "92px",
  );
  objectList.setTimeline(isTimeline ? s.index : null);

  timeline.onWindowChange((t0, t1) => {
    overview.setWindow(t0, t1);
    updateZoomLabel();
  });
  overview.onWindowChange((t0, t1) => {
    timeline.setWindow(t0, t1, true);
    updateZoomLabel();
  });
  overview.setWindow(timeline.t0, timeline.t1);
  updateZoomLabel();

  viewer.setReplay(replay);
  const boxes = els.layers.querySelectorAll("input");
  LAYER_ORDER.forEach((k, n) =>
    viewer.entities.setKindVisible(k, boxes[n].checked),
  );

  viewer.trails.enabled = els.optTrails.checked;
  viewer.trails.selectedOnly = els.optTrailSel.checked;
  viewer.trails.curtain = els.optCurtain.checked;
  viewer.trails.setWindow(Number(els.optTrailLen.value));
  viewer.world.setGridVisible(els.optGrid.checked);
  viewer.showLabels = els.optLabels.checked;

  objectList.setReplay(replay);
  inspector.setReplay(replay);
  objectList.setTimeBase(timeBase());
  inspector.setTimeBase(timeBase());
  select(-1);

  // A chunk boundary keeps every binding in place; only the per-object caches
  // are rebuilt, and the selection is carried over by its timeline-wide id.
  replay.onChunkChange(() => {
    if (viewer.entities) viewer.entities.rebind();
    if (viewer.trails) viewer.trails.rebind();
    const base = timeBase();
    objectList.setTimeBase(base);
    inspector.setTimeBase(base);
    objectList.markDirty();
    const want = pendingSelectId || selectedId;
    const i = want ? replay.indexOfId(want) : -1;
    if (i >= 0) {
      select(i);
      if (pendingSelectId) {
        viewer.centerOn(i);
        pendingSelectId = 0;
      }
    } else {
      // The unit is not in this chunk. Keep the selection - the object list and
      // the scrubber band still show it, so the inspector must too, otherwise
      // the three disagree at what is really just an internal boundary. Nothing
      // in the scene can be highlighted, so the viewer alone lets go.
      viewer.select(-1);
      inspector.showGone(selectedSnapshot);
      objectList.setSelected(-1, selectedId);
    }
    // the comparison rides across the seam on its id too, and simply has
    // nothing to draw in a chunk the other unit does not appear in
    viewer.setRelated(relatedId ? replay.indexOfId(relatedId) : -1);
    refreshHighlight();
  });

  const m = replay.meta;
  const title = isTimeline ? s.index.title : m.title || m.label || "";
  els.title.textContent = title;
  document.title = `${title || "ACMI"} — ACMI Viewer`;
  els.stats.textContent = isTimeline
    ? `${s.index.segments.length} recordings · ${s.index.count} chunks · ${humanSpan(s.duration)}`
    : `${m.objectCount.toLocaleString()} objects · ${(m.sampleCount / 1e6).toFixed(2)}M samples · ${humanBytes(m.bytes)}`;

  els.loader.hidden = true;
  els.progress.hidden = true;
  player.seek(isTimeline ? s.index.t0[s.current] : 0);
  session.update(player.time, 1);
  resize();
  updateTransport();
}

function updateZoomLabel() {
  const span = timeline.span;
  els.zoomVal.textContent =
    span >= 86400
      ? `${Math.round(span / 86400)} d`
      : span >= 3600
        ? `${Math.round(span / 3600)} h`
        : `${Math.round(span / 60)} m`;
}

// --- start screen -----------------------------------------------------------

function tile(label, sub, onClick) {
  const b = document.createElement("button");
  b.className = "rec";
  b.innerHTML = '<span class="nm"></span><span class="sz"></span>';
  b.querySelector(".nm").textContent = label;
  b.querySelector(".sz").textContent = sub;
  b.addEventListener("click", onClick);
  return b;
}

/**
 * Where the static build looks for timelines, there being no server to list
 * `data/`. `timelines.json` at the root is the index: a plain array of prefix
 * names, oldest week first, each holding a `manifest.json` and its chunks. It
 * is written by whatever publishes to the bucket, so new weeks appear here
 * without the viewer being redeployed.
 */
const HOSTED_BASE = "https://pub-d3faf58a4f4a438d95669bbdb40b4ed9.r2.dev";

/** A published timeline is named `<map>-<the Monday it starts>`. */
const HOSTED_WEEK = /-(\d{4})-(\d{2})-(\d{2})$/;

function hostedLabel(name) {
  const m = HOSTED_WEEK.exec(name);
  return m ? name.slice(0, m.index) : name;
}

/** The week a timeline covers, read off its name rather than its manifest. */
function hostedSub(name) {
  const m = HOSTED_WEEK.exec(name);
  if (!m) return "";
  const from = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const to = new Date(from.getTime() + 6 * 86400000);
  const on = (d, opts) =>
    d.toLocaleDateString(undefined, { timeZone: "UTC", ...opts });
  // "17–23 Aug 2026", or "31 Aug – 6 Sep 2026" across a month boundary
  return from.getUTCMonth() === to.getUTCMonth()
    ? `${on(from, { day: "numeric" })}–${on(to, { day: "numeric", month: "short", year: "numeric" })}`
    : `${on(from, { day: "numeric", month: "short" })} – ${on(to, { day: "numeric", month: "short", year: "numeric" })}`;
}

/** Offer whatever the bucket currently holds, newest week first. */
async function listHosted() {
  els.manifests.innerHTML = '<div class="muted">Looking for timelines…</div>';
  let names;
  try {
    // no-store: the index changes whenever a week is published or retired, and
    // a cached one would offer a timeline that has since been deleted.
    const res = await fetch(`${HOSTED_BASE}/timelines.json`, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    names = await res.json();
    if (!Array.isArray(names)) throw new Error("not a list of timelines");
  } catch (e) {
    els.manifests.innerHTML =
      '<div class="muted">Could not reach the hosted timelines ' +
      `(${(e && e.message) || e}) — open one by URL below, or drop a file in.</div>`;
    return;
  }

  els.manifests.textContent = "";
  if (!names.length) {
    els.manifests.innerHTML =
      '<div class="muted">Nothing published at the moment.</div>';
    return;
  }
  // The index runs oldest first; the most recent week is the one people want.
  for (const name of [...names].reverse()) {
    els.manifests.appendChild(
      tile(hostedLabel(name), hostedSub(name), () =>
        loadTimelineFrom(`${HOSTED_BASE}/${name}/manifest.json`)),
    );
  }
}

async function listSources() {
  try {
    const res = await fetch("api/recordings");
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    const recordings = Array.isArray(data) ? data : data.recordings || [];
    const timelines = Array.isArray(data) ? [] : data.timelines || [];

    els.recordings.hidden = false;
    els.recordings.textContent = "";
    if (!recordings.length) {
      els.recordings.innerHTML =
        '<div class="muted">No files in <code>data/</code> — drop one below.</div>';
    } else {
      for (const it of recordings) {
        els.recordings.appendChild(
          tile(it.name, humanBytes(it.size), () => loadSingle({ url: it.url })),
        );
      }
    }

    els.manifests.textContent = "";
    if (!timelines.length) {
      els.manifests.innerHTML =
        '<div class="muted">No timelines under <code>data/</code> yet — build one in the ' +
        "“Build a timeline” tab, or point at a URL below.</div>";
    } else {
      for (const t of timelines) {
        els.manifests.appendChild(
          tile(
            t.name,
            `${humanSpan(t.span)} · ${t.segments} recordings · ${t.chunks} chunks · ${t.pilots} pilots`,
            () => loadTimelineFrom(t.url),
          ),
        );
      }
    }
  } catch {
    // No local server, so nothing on disk can be listed: this is the static
    // build (GitHub Pages). Recordings are upload-only, and the timeline tab
    // offers what the bucket holds instead of a data/ scan.
    els.recordings.textContent = "";
    els.recordings.hidden = true;
    await listHosted();
  }
}
listSources();

for (const tab of document.querySelectorAll("#tabs .tab")) {
  tab.addEventListener("click", () => {
    for (const t of document.querySelectorAll("#tabs .tab"))
      t.classList.toggle("on", t === tab);
    for (const p of document.querySelectorAll(".tabpane")) {
      p.classList.toggle("on", p.dataset.pane === tab.dataset.tab);
    }
    els.loadError.hidden = true;
  });
}

els.fileInput.addEventListener("change", () => {
  const f = els.fileInput.files && els.fileInput.files[0];
  if (f) loadSingle({ file: f });
});
for (const ev of ["dragenter", "dragover"]) {
  els.dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    els.dropzone.classList.add("over");
  });
}
for (const ev of ["dragleave", "drop"]) {
  els.dropzone.addEventListener(ev, (e) => {
    e.preventDefault();
    els.dropzone.classList.remove("over");
  });
}
els.dropzone.addEventListener("drop", (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) loadSingle({ file: f });
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

els.btnOpenManifest.addEventListener("click", () => {
  const u = els.manifestUrl.value.trim();
  if (u) loadTimelineFrom(u);
});
els.manifestUrl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") els.btnOpenManifest.click();
});
els.manifestInput.addEventListener("change", () => {
  const f = els.manifestInput.files && els.manifestInput.files[0];
  if (f) openManifestFile(f);
});
for (const ev of ["dragenter", "dragover"]) {
  els.manifestDrop.addEventListener(ev, (e) => {
    e.preventDefault();
    els.manifestDrop.classList.add("over");
  });
}
for (const ev of ["dragleave", "drop"]) {
  els.manifestDrop.addEventListener(ev, (e) => {
    e.preventDefault();
    els.manifestDrop.classList.remove("over");
  });
}
els.manifestDrop.addEventListener("drop", (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) openManifestFile(f);
});

/**
 * A manifest dropped in from disk has no URL of its own, so relative chunk
 * paths have nothing to resolve against unless it carries an absolute base.
 */
async function openManifestFile(file) {
  try {
    const text = await file.text();
    const json = JSON.parse(text);
    if (!json.base || !/^https?:/i.test(json.base)) {
      loadFailed(
        "This manifest was dropped in from disk, so its relative chunk paths cannot be resolved.\n" +
          "Serve the folder and open it by URL, or rebuild it with an absolute base URL.",
      );
      return;
    }
    const blobUrl = URL.createObjectURL(
      new Blob([text], { type: "application/json" }),
    );
    await loadTimelineFrom(blobUrl);
    URL.revokeObjectURL(blobUrl);
  } catch (e) {
    loadFailed(`Could not read that manifest:\n${(e && e.message) || e}`);
  }
}

installBuilder({ humanBytes, humanSpan, onBuilt: () => listSources() });

/**
 * Deep links: `#timeline=<manifest url>` or `#recording=<acmi url>`, with
 * `&t=<seconds>` for the moment and `&sel=<object id>` for the unit being
 * watched. The address bar is kept on all three as playback runs, so the URL
 * sitting in the bar is always the link that would show someone else what is
 * on screen right now.
 */

let hashT = -1;
let hashSel = -1;
let hashRel = -1;
let hashAt = 0;

/** Escape only what would break the hash parse - a readable link is the point. */
const encHash = (s) => s.replace(/[#&+%\s]/g, (c) => encodeURIComponent(c));

/**
 * Remember where a session came from. A file picked off disk, and the blob a
 * dropped manifest is handed to the loader through, mean nothing outside this
 * browser: those get no link at all, and the stale one is cleared rather than
 * left in the bar pointing at whatever was open before.
 */
function setShareSource(kind, url) {
  shareSource = url && !/^blob:/i.test(url) ? { kind, url } : null;
  hashT = -1;
  hashSel = -1;
  hashRel = -1;
  if (!shareSource && location.hash) {
    history.replaceState(null, "", location.pathname + location.search);
  }
}

/**
 * `replaceState`, not `location.hash`: assigning to the hash would stack a
 * history entry for every update and fire `hashchange` straight back into the
 * loader. Once a second is current enough for something you copy out of the
 * bar, and stays well inside the rate limits browsers put on history writes.
 */
function syncHash(now) {
  if (!shareSource || !session || now - hashAt < 1000) return;
  hashAt = now;
  const t = Math.round(player.time);
  const sel = selectedId || 0;
  const rel = sel ? relatedId || 0 : 0; // a pin only means anything with its selection
  if (t === hashT && sel === hashSel && rel === hashRel) return;
  hashT = t;
  hashSel = sel;
  hashRel = rel;
  history.replaceState(
    null,
    "",
    `#${shareSource.kind}=${encHash(shareSource.url)}&t=${t}` +
      (sel ? `&sel=${sel}` : "") +
      (rel ? `&rel=${rel}` : ""),
  );
}

/** Land on the moment, the unit, and the comparison a link asked for. */
function applyDeepLink(t, sel, rel) {
  if (Number.isFinite(sel) && sel > 0) {
    // arriving on a link to a unit means you came to watch that unit
    els.optFollow.checked = true;
    pendingSelectId = sel;
    // the pin waits for that selection to land, then attaches to it
    pendingRelateId = Number.isFinite(rel) && rel > 0 ? rel : 0;
    pendingRelateSelId = pendingRelateId ? sel : 0;
  }
  if (Number.isFinite(t) && t > 0) player.seek(t);
}

/**
 * Run `fn` once a session other than `prev` has finished loading. Bounded, so
 * a load that fails leaves nothing ticking behind it.
 */
function afterSession(prev, fn) {
  let left = 2000; // ~2 minutes of 60 ms ticks
  const tick = () => {
    if (session && session !== prev) fn();
    else if (left-- > 0) setTimeout(tick, 60);
  };
  setTimeout(tick, 60);
}

function openFromHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  const url = h.get("timeline") || h.get("recording");
  if (!url) return false;
  const at = Number(h.get("t"));
  const sel = Number(h.get("sel"));
  const rel = Number(h.get("rel"));

  // Already showing this source: someone edited the moment in the bar, or
  // followed a link into the recording they are watching anyway. Move the
  // playhead rather than tearing the session down and fetching it all again.
  if (session && shareSource && shareSource.url === url) {
    applyDeepLink(at, sel, rel);
    return true;
  }
  const prev = session;
  if (h.get("timeline")) loadTimelineFrom(url);
  else loadSingle({ url });
  afterSession(prev, () => applyDeepLink(at, sel, rel));
  return true;
}
openFromHash();
window.addEventListener("hashchange", openFromHash);

els.btnOpen.addEventListener("click", () => {
  els.loader.hidden = false;
  els.progress.hidden = true;
  listSources();
});

// --- transport --------------------------------------------------------------

function updateTransport() {
  els.btnPlay.textContent = player.playing ? "❚❚" : "▶";
  const sp = player.speed;
  els.speedVal.textContent = `${sp}×`;
  els.clockElapsed.textContent = `${formatClock(player.time)} / ${formatClock(player.duration)}`;
  const skip = Math.round(player.stepSize(10));
  els.btnBack.title = `Back ${skip} s — 10 s of playback at ${sp}×`;
  els.btnFwd.title = `Forward ${skip} s — 10 s of playback at ${sp}×`;

  const real = !!session && session.realTime !== false;
  const d = session && session.dateAt(player.time);
  els.clockMission.textContent = d
    ? clockLabel(d, session.kind === "timeline", real)
    : formatClock(player.time);
  els.clock.disabled = !real;
  els.clock.title = real
    ? `Showing ${zoneName(d || new Date())} — click for ${zoneName() === "UTC" ? "local time" : "UTC"}`
    : "Mission time, from the recording's ReferenceTime — an in-game clock, " +
      "so there is no timezone to convert it to. Open a timeline for wall-clock time.";

  if (session && session.kind === "timeline") {
    const seg = session.segmentAt(player.time);
    els.segLabel.textContent = seg
      ? `recording ${session.index.segments.indexOf(seg) + 1}/${session.index.segments.length}`
      : "between recordings";
  } else {
    els.segLabel.textContent = "";
  }
}

els.clock.addEventListener("click", () => {
  toggleZone();
  updateTransport();
});

els.btnPlay.addEventListener("click", () => player.toggle());
els.btnBack.addEventListener("click", () => player.step(-10));
els.btnFwd.addEventListener("click", () => player.step(10));
els.btnSlower.addEventListener("click", () => player.slower());
els.btnFaster.addEventListener("click", () => player.faster());
els.btnZoomIn.addEventListener("click", () => {
  timeline.zoom(-1, player.time);
  updateZoomLabel();
});
els.btnZoomOut.addEventListener("click", () => {
  timeline.zoom(1, player.time);
  updateZoomLabel();
});

els.optFollow.addEventListener("change", () =>
  viewer.setFollow(els.optFollow.checked),
);
els.optLabels.addEventListener("change", () => {
  viewer.showLabels = els.optLabels.checked;
});
els.optGrid.addEventListener(
  "change",
  () => viewer.world && viewer.world.setGridVisible(els.optGrid.checked),
);
els.optTrails.addEventListener("change", () => {
  if (viewer.trails) viewer.trails.enabled = els.optTrails.checked;
});
els.optTrailSel.addEventListener("change", () => {
  if (viewer.trails) viewer.trails.selectedOnly = els.optTrailSel.checked;
});
els.optCurtain.addEventListener("change", () => {
  if (viewer.trails) viewer.trails.curtain = els.optCurtain.checked;
});
els.optTrailLen.addEventListener("input", () => {
  const v = Number(els.optTrailLen.value);
  els.trailLenVal.textContent =
    v >= 60 ? `${Math.round(v / 60)} min` : `${v} s`;
  if (viewer.trails) viewer.trails.setWindow(v);
});
els.btnZoomSel.addEventListener("click", () => viewer.zoomToSelection());
els.btnFrameAll.addEventListener("click", () => {
  els.optFollow.checked = false;
  viewer.frameAll();
});

window.addEventListener("keydown", (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    if (e.key === "Escape") document.activeElement.blur();
    return;
  }
  if (!els.loader.hidden) return;
  const big = e.shiftKey;
  switch (e.key) {
    case " ":
      e.preventDefault();
      player.toggle();
      break;
    case "ArrowLeft":
      player.step(big ? -60 : -5);
      break;
    case "ArrowRight":
      player.step(big ? 60 : 5);
      break;
    case ",":
      player.nudge(-1);
      break;
    case ".":
      player.nudge(1);
      break;
    case "-":
    case "_":
      player.slower();
      break;
    case "+":
    case "=":
      player.faster();
      break;
    case "Home":
      player.seek(0);
      break;
    case "End":
      player.seek(player.duration);
      break;
    case "[":
      timeline.zoom(1, player.time);
      updateZoomLabel();
      break;
    case "]":
      timeline.zoom(-1, player.time);
      updateZoomLabel();
      break;
    case "Escape":
      select(-1);
      break;
    case "f":
    case "F":
      els.optFollow.checked = !els.optFollow.checked;
      viewer.setFollow(els.optFollow.checked);
      break;
    case "l":
    case "L":
      els.optLabels.checked = !els.optLabels.checked;
      viewer.showLabels = els.optLabels.checked;
      break;
    case "g":
    case "G":
      els.optGrid.checked = !els.optGrid.checked;
      if (viewer.world) viewer.world.setGridVisible(els.optGrid.checked);
      break;
    case "t":
    case "T":
      els.optTrails.checked = !els.optTrails.checked;
      if (viewer.trails) viewer.trails.enabled = els.optTrails.checked;
      break;
    case "c":
    case "C":
      els.optCurtain.checked = !els.optCurtain.checked;
      if (viewer.trails) viewer.trails.curtain = els.optCurtain.checked;
      break;
    case "z":
    case "Z":
      viewer.zoomToSelection();
      break;
    case "h":
    case "H":
      els.optFollow.checked = false;
      viewer.frameAll();
      break;
    default:
      return;
  }
});

/**
 * Hovering a row lights up that unit's life span on both scrubbers.
 *
 * A chunk-backed row only knows the part of the life that falls inside the
 * chunk in memory, so where the manifest has a sortie for the same object id it
 * is preferred - that carries the whole flight, including the parts either side
 * of the loaded chunk.
 */
function spanForRow(info) {
  if (!info || !replay) return null;
  if (info.sortie) return { t0: info.sortie.t0, t1: info.sortie.t1 };

  const i = info.index;
  if (!(i >= 0) || i >= replay.n) return null;
  const a = replay.a;

  if (session && session.kind === "timeline") {
    const s = session.index.sortieById(a.objId[i]);
    if (s) return { t0: s.t0, t1: s.t1 };
  }
  const base = timeBase();
  const first = (a.tFirst ? a.tFirst[i] : a.t0[i]) + base;
  return { t0: first, t1: a.tEnd[i] + base };
}

/** The life span of whatever is selected, by its timeline-wide id. */
function spanForSelection() {
  if (!selectedId || !replay) return null;
  if (session && session.kind === "timeline") {
    const s = session.index.sortieById(selectedId);
    if (s) return { t0: s.t0, t1: s.t1 };
  }
  const i = replay.indexOfId(selectedId);
  return i >= 0 ? spanForRow({ index: i }) : null;
}

// What the cursor is over in the object list, or null.
let hoveredRowInfo = null;

/**
 * Hovering a row wins, because it is momentary and deliberate. With nothing
 * hovered the band falls back to whatever is being watched, so the unit you are
 * following keeps its flight marked out on both scrubbers.
 */
function refreshHighlight() {
  const span = spanForRow(hoveredRowInfo) || spanForSelection();
  timeline.setHighlight(span);
  overview.setHighlight(span);
}

objectList.onHoverRow((info) => {
  hoveredRowInfo = info;
  refreshHighlight();
});

// --- scrubber tooltip -------------------------------------------------------

const scrubTip = {
  el: els.scrubTip,
  when: els.scrubTip.querySelector(".when"),
  sub: els.scrubTip.querySelector(".sub"),
};

function humanGap(seconds) {
  if (seconds >= 86400) return `${(seconds / 86400).toFixed(1)} days`;
  if (seconds >= 3600) {
    const h = Math.floor(seconds / 3600);
    const m = Math.round((seconds % 3600) / 60);
    return m ? `${h} h ${m} min` : `${h} h`;
  }
  return `${Math.max(1, Math.round(seconds / 60))} min`;
}

/**
 * Say what is under the cursor, and — because dead air between recordings is
 * stepped over — what clicking would actually land on.
 */
function showScrubTip(t, e) {
  if (t === null || !session) {
    if (!scrubTip.el.hidden) scrubTip.el.hidden = true;
    return;
  }

  const real = session.realTime !== false;
  const d = session.dateAt(t);
  scrubTip.when.textContent = d
    ? fullDate(d, real) + (real ? "" : " mission")
    : formatClock(t);

  let sub = `${formatClock(t)} elapsed`;
  if (session.kind === "timeline") {
    const idx = session.index;
    const gap = idx.gapAt(t);
    if (gap) {
      const to = idx.snap(t);
      const toDate = idx.dateAt(to);
      sub = `nothing recorded · ${humanGap(gap.seconds)} gap → jumps to ${toDate ? fullDate(toDate) : formatClock(to)}`;
    } else {
      const seg = idx.segmentAt(t);
      sub = seg
        ? `${formatClock(t)} elapsed · recording ${idx.segments.indexOf(seg) + 1}/${idx.segments.length}`
        : `${formatClock(t)} elapsed`;
    }
  }
  scrubTip.sub.textContent = sub;

  if (scrubTip.el.hidden) scrubTip.el.hidden = false;

  // sit above the cursor, and stay on screen at either edge
  const pad = 14;
  const w = scrubTip.el.offsetWidth;
  const h = scrubTip.el.offsetHeight;
  let x = (e ? e.clientX : 0) - w / 2;
  let y = (e ? e.clientY : 0) - h - pad;
  if (x < 6) x = 6;
  if (x + w > innerWidth - 6) x = innerWidth - 6 - w;
  if (y < 6) y = (e ? e.clientY : 0) + pad;
  scrubTip.el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

timeline.onHover(showScrubTip);
overview.onHover(showScrubTip);

// --- hover tooltip ----------------------------------------------------------

const tip = {
  nm: els.hoverTip.querySelector(".nm"),
  sub: els.hoverTip.querySelector(".sub"),
  num: els.hoverTip.querySelector(".num"),
};

function updateHoverTip() {
  const el = els.hoverTip;
  const i = viewer.hovered;
  if (!replay || i < 0 || !replay.isActive(i)) {
    if (!el.hidden) el.hidden = true;
    return;
  }

  const s = replay.slot(i);
  const name = replay.name(i);
  const pilot = replay.pilot(i);
  const alt = Math.round(replay.sy[s] * 3.28084);
  const spd = Math.round(
    Math.hypot(replay.svx[s], replay.svy[s], replay.svz[s]) * 1.94384,
  );

  // only touch the DOM when something actually changed
  const key = `${i}|${alt}|${spd}`;
  if (el.dataset.key !== key) {
    el.dataset.key = key;
    tip.nm.textContent = pilot || name || replay.hexId(i);
    const kind = KIND_NAMES[replay.a.kind[i]];
    tip.sub.textContent = pilot && name ? `${name} · ${kind}` : kind;
    const coalition = replay.coalition(i);
    tip.num.textContent =
      `${alt.toLocaleString()} ft   ${spd} kt` +
      (coalition ? `   ${coalition}` : "");
    el.style.borderLeftColor =
      "#" + colorOf(replay.color(i)).toString(16).padStart(6, "0");
  }

  if (el.hidden) el.hidden = false;
  const pad = 16;
  let x = viewer.pointerX + pad;
  let y = viewer.pointerY + pad;
  if (x + el.offsetWidth > innerWidth - 8)
    x = viewer.pointerX - el.offsetWidth - pad;
  if (y + el.offsetHeight > innerHeight - 8)
    y = viewer.pointerY - el.offsetHeight - pad;
  el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

// --- main loop --------------------------------------------------------------

let fpsAcc = 0,
  fpsN = 0,
  fpsShown = 0,
  lastStat = 0;

function frame(now) {
  requestAnimationFrame(frame);
  if (!session) return;

  const t0 = performance.now();
  const t = player.tick(now);

  // The session decides whether that moment is playable yet. A chunk still
  // downloading holds the clock, the way a video player stalls; dead air
  // between recordings is stepped over in whichever direction we were going.
  const ready = session.update(t, player.speed);
  if (ready) {
    player.stall(false);
    if (!els.buffering.hidden) els.buffering.hidden = true;
  } else if (
    session.pendingSeek !== null &&
    session.pendingSeek !== undefined
  ) {
    const to = session.pendingSeek;
    session.pendingSeek = null;
    player.stall(false);
    player.seek(to);
  } else {
    player.stall(true);
    if (els.buffering.hidden) els.buffering.hidden = false;
    els.bufferText.textContent = session.gap ? "skipping a gap…" : "buffering…";
  }

  if (pendingSelectId && replay) {
    const i = replay.indexOfId(pendingSelectId);
    if (i >= 0) {
      select(i);
      viewer.centerOn(i);
      viewer.setFollow(els.optFollow.checked);
      pendingSelectId = 0;
    }
  }

  // A deep-linked comparison: it can only attach once the selection it belongs
  // to has landed, and only while the other unit is actually up. select() on a
  // new unit clears the live pin, so this waits its turn behind pendingSelectId.
  if (pendingRelateId && replay && selectedId === pendingRelateSelId) {
    const i = replay.indexOfId(pendingRelateId);
    if (i >= 0 && replay.isActive(i) && i !== viewer.selected) {
      setRelated(i);
      pendingRelateId = 0;
    }
  }

  // while the overview is being dragged the window is a preview of where the
  // user is heading, so leave it alone rather than snapping it back
  if (!overview.mode) timeline.followPlayhead();
  overview.setWindow(timeline.t0, timeline.t1);

  viewer.render();
  updateHoverTip();
  timeline.draw();
  if (session.kind === "timeline") overview.draw();
  objectList.update(now, player.time);
  inspector.update(now);

  syncHash(now);

  fpsAcc += performance.now() - t0;
  fpsN++;
  if (now - lastStat > 500) {
    fpsShown = fpsN / ((now - lastStat) / 1000);
    const extra = session.stats();
    els.stats.textContent =
      `${replay.activeCount.toLocaleString()} live · ${fpsShown.toFixed(0)} fps · ` +
      `${(fpsAcc / fpsN).toFixed(1)} ms` +
      (extra
        ? ` · ${extra}`
        : ` · ${replay.meta.objectCount.toLocaleString()} objects`);
    fpsAcc = 0;
    fpsN = 0;
    lastStat = now;
    updateTransport();
  }
}
requestAnimationFrame(frame);

// --- resize -----------------------------------------------------------------

function resize() {
  viewer.resize();
  timeline.resize();
  overview.resize();
}
window.addEventListener("resize", resize);
resize();

// Handle for the console and for automated checks.
window.acmi = {
  viewer,
  objectList,
  inspector,
  timeline,
  overview,
  loadSingle,
  loadTimelineFrom,
  select,
  get session() {
    return session;
  },
  get replay() {
    return replay;
  },
  get player() {
    return player;
  },
};

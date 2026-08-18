// App wiring: load a recording, then run the clock -> seek -> render loop.

import { Replay } from "./replay.js";
import { Player, formatClock } from "./player.js";
import { Viewer } from "./scene/viewer.js";
import { Timeline, buildActivity } from "./ui/timeline.js";
import { ObjectList, Inspector } from "./ui/panels.js";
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

let replay = null;
let player = new Player(1);
const timeline = new Timeline(els.timeline, player);
const objectList = new ObjectList(els.objList, {
  search: els.objSearch,
  activeOnly: els.objActive,
  group: els.objGroup,
  count: els.objCount,
}, (i) => {
  // A departed unit still has a track: jump to the moment it appears so
  // clicking a past life actually shows you that life.
  if (replay && !replay.isActive(i) && replay.a.count[i] > 0) {
    player.seek(replay.a.t0[i]);
    replay.seek(player.time); // make it live now, so centring has a position
  }
  els.optFollow.checked = true; // picking from the list means "watch this one"
  select(i);
  viewer.centerOn(i);
});

// --- layer toggles ----------------------------------------------------------

const LAYER_ORDER = [
  KIND.PLANE, KIND.HELI, KIND.MISSILE, KIND.BOMB,
  KIND.SHIP, KIND.VEHICLE, KIND.STATIC, KIND.HUMAN,
  KIND.SHELL, KIND.FLARE, KIND.CHAFF, KIND.DEBRIS,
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

function select(i) {
  viewer.select(i);
  inspector.select(i);
  objectList.setSelected(i);
  if (i < 0) {
    els.optFollow.checked = false;
    viewer.setFollow(false);
  } else if (els.optFollow.checked) {
    viewer.setFollow(true);
  }
}

// the viewer can drop follow on its own (a pan drag), so mirror it back
viewer.onFollowChange((on) => { els.optFollow.checked = on; });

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

function load(source) {
  els.loadError.hidden = true;
  els.progress.hidden = false;
  els.progressFill.style.width = "0%";
  els.progressText.textContent = "Starting…";

  if (worker) worker.terminate();
  worker = new Worker(new URL("./parser/worker.js", import.meta.url), { type: "module" });

  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "progress") {
      const frac = m.totalCompressed ? m.read / m.totalCompressed : 0;
      els.progressFill.style.width = `${Math.min(100, frac * 100).toFixed(1)}%`;
      els.progressText.textContent = m.phase === "index"
        ? "Indexing tracks…"
        : `${humanBytes(m.read)} of ${humanBytes(m.totalCompressed)} read · ` +
          `${humanBytes(m.expanded)} decoded · ${m.objects.toLocaleString()} objects`;
    } else if (m.type === "done") {
      els.progressFill.style.width = "100%";
      els.progressText.textContent = "Building scene…";
      // let the browser paint the full bar before the heavy setup
      requestAnimationFrame(() => requestAnimationFrame(() => start(m)));
    } else if (m.type === "error") {
      els.progress.hidden = true;
      els.loadError.hidden = false;
      els.loadError.textContent = `Could not read the recording:\n${m.message}`;
    }
  };
  worker.onerror = (e) => {
    els.progress.hidden = true;
    els.loadError.hidden = false;
    els.loadError.textContent = `Worker failed: ${e.message || e}`;
  };
  worker.postMessage({ type: "load", ...source });
}

function start(msg) {
  replay = new Replay(msg.meta, msg.strings, msg.arrays);
  player = new Player(replay.duration);
  player.onChange(updateTransport);

  timeline.setPlayer(player);
  timeline.setActivity(buildActivity(replay));
  timeline.resize();

  viewer.setReplay(replay);
  const boxes = els.layers.querySelectorAll("input");
  LAYER_ORDER.forEach((k, n) => viewer.entities.setKindVisible(k, boxes[n].checked));

  viewer.trails.enabled = els.optTrails.checked;
  viewer.trails.selectedOnly = els.optTrailSel.checked;
  viewer.trails.curtain = els.optCurtain.checked;
  viewer.trails.setWindow(Number(els.optTrailLen.value));
  viewer.world.setGridVisible(els.optGrid.checked);
  viewer.showLabels = els.optLabels.checked;

  objectList.setReplay(replay);

  inspector.setReplay(replay);
  select(-1);

  const m = replay.meta;
  els.title.textContent = m.title || m.label || "";
  document.title = `${m.title || m.label || "ACMI"} — ACMI Viewer`;
  els.stats.textContent =
    `${m.objectCount.toLocaleString()} objects · ${(m.sampleCount / 1e6).toFixed(2)}M samples · ${humanBytes(m.bytes)}`;

  els.loader.hidden = true;
  els.progress.hidden = true;
  replay.seek(0);
  updateTransport();
}

// --- recordings list --------------------------------------------------------

async function listRecordings() {
  try {
    const res = await fetch("/api/recordings");
    if (!res.ok) throw new Error(String(res.status));
    const items = await res.json();
    els.recordings.textContent = "";
    if (!items.length) {
      els.recordings.innerHTML = '<div class="muted">No files in <code>data/</code> — drop one below.</div>';
      return;
    }
    for (const it of items) {
      const b = document.createElement("button");
      b.className = "rec";
      b.innerHTML = `<span class="nm"></span><span class="sz"></span>`;
      b.querySelector(".nm").textContent = it.name;
      b.querySelector(".sz").textContent = humanBytes(it.size);
      b.addEventListener("click", () => load({ url: it.url }));
      els.recordings.appendChild(b);
    }
  } catch {
    els.recordings.innerHTML =
      '<div class="muted">Serve the folder with <code>deno run -A server.js</code> to list <code>data/</code>.</div>';
  }
}
listRecordings();

els.fileInput.addEventListener("change", () => {
  const f = els.fileInput.files && els.fileInput.files[0];
  if (f) load({ file: f });
});
for (const ev of ["dragenter", "dragover"]) {
  els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.add("over"); });
}
for (const ev of ["dragleave", "drop"]) {
  els.dropzone.addEventListener(ev, (e) => { e.preventDefault(); els.dropzone.classList.remove("over"); });
}
els.dropzone.addEventListener("drop", (e) => {
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) load({ file: f });
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => e.preventDefault());

els.btnOpen.addEventListener("click", () => {
  els.loader.hidden = false;
  els.progress.hidden = true;
  listRecordings();
});

// --- transport --------------------------------------------------------------

function updateTransport() {
  els.btnPlay.textContent = player.playing ? "❚❚" : "▶";
  const sp = player.speed;
  els.speedVal.textContent = sp < 1 ? `${sp}×` : `${sp}×`;
  els.clockElapsed.textContent = `${formatClock(player.time)} / ${formatClock(player.duration)}`;
  const skip = Math.round(player.stepSize(10));
  els.btnBack.title = `Back ${skip} s — 10 s of playback at ${sp}×`;
  els.btnFwd.title = `Forward ${skip} s — 10 s of playback at ${sp}×`;
  const d = replay && replay.clockAt(player.time);
  els.clockMission.textContent = d
    ? d.toISOString().slice(11, 19) + "Z"
    : formatClock(player.time);
}

els.btnPlay.addEventListener("click", () => player.toggle());
els.btnBack.addEventListener("click", () => player.step(-10));
els.btnFwd.addEventListener("click", () => player.step(10));
els.btnSlower.addEventListener("click", () => player.slower());
els.btnFaster.addEventListener("click", () => player.faster());

els.optFollow.addEventListener("change", () => viewer.setFollow(els.optFollow.checked));
els.optLabels.addEventListener("change", () => { viewer.showLabels = els.optLabels.checked; });
els.optGrid.addEventListener("change", () => viewer.world && viewer.world.setGridVisible(els.optGrid.checked));
els.optTrails.addEventListener("change", () => { if (viewer.trails) viewer.trails.enabled = els.optTrails.checked; });
els.optTrailSel.addEventListener("change", () => { if (viewer.trails) viewer.trails.selectedOnly = els.optTrailSel.checked; });
els.optCurtain.addEventListener("change", () => { if (viewer.trails) viewer.trails.curtain = els.optCurtain.checked; });
els.optTrailLen.addEventListener("input", () => {
  const v = Number(els.optTrailLen.value);
  els.trailLenVal.textContent = v >= 60 ? `${Math.round(v / 60)} min` : `${v} s`;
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
    case " ": e.preventDefault(); player.toggle(); break;
    case "ArrowLeft": player.step(big ? -60 : -5); break;
    case "ArrowRight": player.step(big ? 60 : 5); break;
    case ",": player.nudge(-1); break;
    case ".": player.nudge(1); break;
    case "-": case "_": player.slower(); break;
    case "+": case "=": player.faster(); break;
    case "Home": player.seek(0); break;
    case "End": player.seek(player.duration); break;
    case "Escape": select(-1); break;
    case "f": case "F":
      els.optFollow.checked = !els.optFollow.checked;
      viewer.setFollow(els.optFollow.checked);
      break;
    case "l": case "L":
      els.optLabels.checked = !els.optLabels.checked;
      viewer.showLabels = els.optLabels.checked;
      break;
    case "g": case "G":
      els.optGrid.checked = !els.optGrid.checked;
      if (viewer.world) viewer.world.setGridVisible(els.optGrid.checked);
      break;
    case "t": case "T":
      els.optTrails.checked = !els.optTrails.checked;
      if (viewer.trails) viewer.trails.enabled = els.optTrails.checked;
      break;
    case "c": case "C":
      els.optCurtain.checked = !els.optCurtain.checked;
      if (viewer.trails) viewer.trails.curtain = els.optCurtain.checked;
      break;
    case "z": case "Z":
      viewer.zoomToSelection();
      break;
    case "h": case "H":
      els.optFollow.checked = false;
      viewer.frameAll();
      break;
    default: return;
  }
});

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
  const spd = Math.round(Math.hypot(replay.svx[s], replay.svy[s], replay.svz[s]) * 1.94384);

  // only touch the DOM when something actually changed
  const key = `${i}|${alt}|${spd}`;
  if (el.dataset.key !== key) {
    el.dataset.key = key;
    tip.nm.textContent = pilot || name || replay.hexId(i);
    const kind = KIND_NAMES[replay.a.kind[i]];
    tip.sub.textContent = pilot && name ? `${name} · ${kind}` : kind;
    const coalition = replay.coalition(i);
    tip.num.textContent = `${alt.toLocaleString()} ft   ${spd} kt` + (coalition ? `   ${coalition}` : "");
    el.style.borderLeftColor = "#" + colorOf(replay.color(i)).toString(16).padStart(6, "0");
  }

  if (el.hidden) el.hidden = false;
  const pad = 16;
  let x = viewer.pointerX + pad;
  let y = viewer.pointerY + pad;
  if (x + el.offsetWidth > innerWidth - 8) x = viewer.pointerX - el.offsetWidth - pad;
  if (y + el.offsetHeight > innerHeight - 8) y = viewer.pointerY - el.offsetHeight - pad;
  el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
}

// --- main loop --------------------------------------------------------------

let fpsAcc = 0, fpsN = 0, fpsShown = 0, lastStat = 0;

function frame(now) {
  requestAnimationFrame(frame);
  if (!replay) return;

  const t0 = performance.now();
  const t = player.tick(now);
  if (t !== replay.time) replay.seek(t);
  viewer.render();
  updateHoverTip();
  timeline.draw();
  objectList.update(now);
  inspector.update(now);

  fpsAcc += performance.now() - t0;
  fpsN++;
  if (now - lastStat > 500) {
    fpsShown = fpsN / ((now - lastStat) / 1000);
    const m = replay.meta;
    els.stats.textContent =
      `${replay.activeCount.toLocaleString()} live · ${fpsShown.toFixed(0)} fps · ` +
      `${(fpsAcc / fpsN).toFixed(1)} ms · ${m.objectCount.toLocaleString()} objects`;
    fpsAcc = 0; fpsN = 0; lastStat = now;
    updateTransport();
  }
}
requestAnimationFrame(frame);

// --- resize -----------------------------------------------------------------

function resize() {
  viewer.resize();
  timeline.resize();
}
window.addEventListener("resize", resize);
resize();

// Handle for the console and for automated checks.
window.acmi = {
  viewer,
  objectList,
  inspector,
  load,
  select,
  get replay() { return replay; },
  get player() { return player; },
};

// Object browser and the inspector for the selected unit.

import { KIND, KIND_NAMES, KIND_COUNT } from "../parser/acmi.js";
import { colorOf } from "../palette.js";
import { stamp } from "./clock.js";

const GROUPS = {
  air: [KIND.PLANE, KIND.HELI],
  surface: [KIND.SHIP, KIND.VEHICLE, KIND.STATIC, KIND.HUMAN],
  weapons: [KIND.MISSILE, KIND.BOMB, KIND.SHELL],
  countermeasures: [KIND.FLARE, KIND.CHAFF, KIND.DEBRIS, KIND.UNKNOWN],
};

// The list is plain DOM, not virtualised. 1000 rows covers every aircraft in a
// long recording; broader filters get truncated with a count to say so.
const MAX_ROWS = 1000;
const SCAN_LIMIT = MAX_ROWS * 4;
const STATE_INTERVAL = 150; // ms between cheap present/absent refreshes
const REBUILD_INTERVAL = 400; // ms between full rebuilds while filtering on presence

export class ObjectList {
  constructor(host, { search, activeOnly, group, count, allTime }, onSelect, onSelectSortie) {
    this.host = host;
    this.searchEl = search;
    this.activeOnlyEl = activeOnly;
    this.groupEl = group;
    this.countEl = count;
    this.allTimeEl = allTime || null;
    this.onSelect = onSelect;
    this.onSelectSortie = onSelectSortie || null;
    this.hoverListeners = [];
    this.hoveredEl = null;
    // when set, "whole timeline" searches the manifest's pilot index instead of
    // the chunk in memory, so a callsign can be found across days of recording
    this.timeline = null;
    this.timeBase = 0;
    this.sorties = null;
    this.now = 0; // timeline seconds, for presence in whole-timeline mode
    this.replay = null;
    this.selected = -1;
    this.selectedId = 0; // timeline-wide, so sortie rows can match it too
    this.rows = [];
    this.shownCount = 0;
    this.dirty = true;
    this.lastBuild = 0;
    this.lastState = 0;

    const mark = () => { this.dirty = true; };
    search.addEventListener("input", mark);
    activeOnly.addEventListener("change", mark);
    group.addEventListener("change", mark);
    if (this.allTimeEl) this.allTimeEl.addEventListener("change", mark);

    host.addEventListener("click", (e) => {
      const row = e.target.closest(".obj-row");
      if (!row) return;
      if (this.sorties && row.dataset.s !== undefined) {
        const s = this.sorties[Number(row.dataset.s)];
        if (s && this.onSelectSortie) this.onSelectSortie(s);
        return;
      }
      this.onSelect(Number(row.dataset.i));
    });

    // Delegated, because rows are recycled: binding per row would leak
    // listeners every time the list rebuilds.
    host.addEventListener("pointerover", (e) => {
      const row = e.target.closest(".obj-row");
      if (!row || row === this.hoveredEl) return;
      this.hoveredEl = row;
      this.emitHoverRow(row);
    });
    host.addEventListener("pointerleave", () => {
      if (!this.hoveredEl) return;
      this.hoveredEl = null;
      this.emitHoverRow(null);
    });
  }

  /**
   * Called with what the cursor is over: `{sortie}` in whole-timeline mode,
   * `{index}` for a row backed by the chunk in memory, or null on leaving.
   */
  onHoverRow(fn) { this.hoverListeners.push(fn); }

  /**
   * Re-report the row under a stationary cursor. The list re-sorts and recycles
   * its rows, so without this the highlight would keep describing whichever
   * unit happened to occupy that slot before the rebuild.
   */
  refreshHoverRow() {
    if (this.hoveredEl) this.emitHoverRow(this.hoveredEl);
  }

  emitHoverRow(row) {
    let info = null;
    if (row && row.style.display !== "none") {
      if (this.sorties && row.dataset.s !== undefined) {
        const s = this.sorties[Number(row.dataset.s)];
        if (s) info = { sortie: s };
      } else if (row.dataset.i !== undefined) {
        info = { index: Number(row.dataset.i) };
      }
    }
    for (const fn of this.hoverListeners) fn(info);
  }

  /** Manifest index for whole-timeline search, or null for a single file. */
  setTimeline(index) {
    this.timeline = index;
    this.dirty = true;
  }

  /** Seconds to add to this chunk's local times to get timeline time. */
  setTimeBase(t) {
    if (this.timeBase === t) return;
    this.timeBase = t;
    this.dirty = true;
  }

  get wholeTimeline() {
    return !!(this.timeline && this.allTimeEl && this.allTimeEl.checked);
  }

  setReplay(r) {
    this.replay = r;
    this.dirty = true;
    this.host.textContent = "";
    this.rows.length = 0;
    this.shownCount = 0;
  }

  /**
   * The backing chunk changed but the recording did not. Rebuild the contents
   * on the next update and leave the DOM alone - tearing the rows out and
   * putting them back is a visible flash at every chunk boundary.
   */
  markDirty() { this.dirty = true; }

  /**
   * @param {number} i index into the chunk in memory, or -1
   * @param {number} [id] the object's timeline-wide id, which is what a sortie
   *   row can be matched against - it has no chunk index of its own
   */
  setSelected(i, id = 0) {
    if (this.selected === i && this.selectedId === id) return;
    this.selected = i;
    this.selectedId = id;
    // a unit that just died drops out of the filters, so rebuild to pin it
    this.dirty = true;
    for (const row of this.rows) {
      row.el.classList.toggle("selected", this.isSelectedRow(row));
    }
  }

  isSelectedRow(row) {
    if (row.sortieId) return this.selectedId !== 0 && row.sortieId === this.selectedId;
    return row.i >= 0 && row.i === this.selected;
  }

  /**
   * Called every frame. A full rebuild only happens when the filters change,
   * or on a timer while the list is filtered on presence. Otherwise we just
   * re-check which rows are present, which is what keeps a row from staying
   * greyed out after a seek brings its unit back.
   */
  update(now, timeNow) {
    const r = this.replay;
    if (!r) return;
    // The playhead is what presence is measured against in whole-timeline mode.
    // No need to force a refresh here: the periodic one already reads whatever
    // this holds when it next runs.
    if (timeNow !== undefined) this.now = timeNow;
    const activeOnly = this.activeOnlyEl.checked;
    if (!this.dirty && !(activeOnly && now - this.lastBuild >= REBUILD_INTERVAL)) {
      if (now - this.lastState >= STATE_INTERVAL) this.refreshState(now);
      return;
    }
    this.dirty = false;
    this.lastBuild = now;
    this.lastState = now;

    if (this.wholeTimeline) {
      this.buildSorties();
      this.refreshHoverRow();
      return;
    }
    this.sorties = null;

    const kinds = GROUPS[this.groupEl.value] || null;
    const allow = new Uint8Array(KIND_COUNT);
    if (kinds) for (const k of kinds) allow[k] = 1;
    else allow.fill(1);

    const q = this.searchEl.value.trim().toLowerCase();
    const found = [];
    const a = r.a;
    for (let i = 0; i < r.n; i++) {
      if (!allow[a.kind[i]]) continue;
      const alive = r.isActive(i);
      if (activeOnly && !alive) continue;
      if (q) {
        const hay = `${r.pilot(i)} ${r.name(i)} ${r.group(i)} ${r.coalition(i)}`.toLowerCase();
        if (hay.indexOf(q) < 0) continue;
      }
      found.push(i);
      if (found.length > SCAN_LIMIT) break;
    }

    if (activeOnly) {
      // everything here is present right now, so group it by type and name
      found.sort((x, y) => {
        if (a.kind[x] !== a.kind[y]) return a.kind[x] - a.kind[y];
        const byLabel = r.label(x).localeCompare(r.label(y));
        if (byLabel !== 0) return byLabel;
        return a.t0[x] - a.t0[y];
      });
    } else {
      // the whole recording: chronological reads as a roster of the mission,
      // and puts a pilot's successive lives in the order they were flown
      found.sort((x, y) => (firstSeen(a, x) - firstSeen(a, y)) || r.label(x).localeCompare(r.label(y)));
    }

    // Whatever is being watched stays listed even when the filters would drop
    // it - a unit that dies mid-sortie should not simply vanish from under the
    // cursor. It is pinned to the top precisely because it no longer belongs
    // anywhere in the sort.
    if (this.selected >= 0 && this.selected < r.n && !found.includes(this.selected)) {
      found.unshift(this.selected);
    }

    const shown = found.slice(0, MAX_ROWS);
    this.countEl.textContent = found.length > shown.length
      ? `${shown.length} of ${found.length}+`
      : `${found.length}`;

    while (this.rows.length < shown.length) {
      const el = document.createElement("div");
      el.className = "obj-row";
      el.innerHTML =
        '<i class="dot"></i>' +
        '<span class="nm"><span class="who"></span><span class="what"></span></span>' +
        '<span class="sub"></span>';
      this.host.appendChild(el);
      this.rows.push({
        el, i: -1, gone: false,
        dot: el.querySelector(".dot"),
        who: el.querySelector(".who"),
        what: el.querySelector(".what"),
        sub: el.querySelector(".sub"),
      });
    }
    for (let k = shown.length; k < this.rows.length; k++) this.rows[k].el.style.display = "none";
    this.shownCount = shown.length;

    for (let k = 0; k < shown.length; k++) {
      const i = shown[k];
      const row = this.rows[k];
      row.el.style.display = "";
      row.i = i;
      row.el.dataset.i = String(i);
      delete row.el.dataset.s;
      row.sortieId = 0;
      row.el.classList.toggle("selected", i === this.selected);
      row.gone = !r.isActive(i);
      row.el.classList.toggle("gone", row.gone);
      row.dot.style.background = "#" + colorOf(r.color(i)).toString(16).padStart(6, "0");
      const pilot = r.pilot(i);
      const name = r.name(i);
      row.who.textContent = pilot || name || r.hexId(i);
      row.what.textContent = `(${pilot && name ? name : KIND_NAMES[a.kind[i]]})`;
      // when this one appeared - the only way to tell several lives of the
      // same pilot apart, and what clicking a departed unit will seek to
      row.sub.textContent = fmt(firstSeen(a, i) + this.timeBase);
    }

    this.refreshHoverRow();
  }

  /**
   * Whole-timeline mode: one row per sortie straight out of the manifest.
   * No chunk needs to be loaded for this, which is the point - finding
   * yourself in a week of recording should not cost a gigabyte of downloads.
   */
  buildSorties() {
    const q = this.searchEl.value.trim();
    // "Present now" narrows to whoever is airborne, but a search means "find
    // this across the timeline" - filtering that down to the current instant
    // would answer a question nobody asked. Absent matches still grey out.
    const airborneOnly = this.activeOnlyEl.checked && !q;
    const res = this.timeline.searchSorties(q, {
      limit: MAX_ROWS,
      at: airborneOnly ? this.now : undefined,
      near: this.now,
    });
    const list = res.sorties;
    // same rule here: keep the watched sortie on screen even when the query or
    // the window would leave it out
    if (this.selectedId && !list.some((x) => x.id === this.selectedId)) {
      const own = this.timeline.sortieById(this.selectedId);
      if (own) list.unshift(own);
    }
    this.sorties = list;

    const noun = airborneOnly ? "airborne" : (res.total === 1 ? "sortie" : "sorties");
    this.countEl.textContent = res.windowed
      ? `${list.length} of ${res.total} ${noun}`
      : `${res.total} ${noun}`;

    while (this.rows.length < list.length) {
      const el = document.createElement("div");
      el.className = "obj-row";
      el.innerHTML =
        '<i class="dot"></i>' +
        '<span class="nm"><span class="who"></span><span class="what"></span></span>' +
        '<span class="sub"></span>';
      this.host.appendChild(el);
      this.rows.push({
        el, i: -1, gone: false,
        dot: el.querySelector(".dot"),
        who: el.querySelector(".who"),
        what: el.querySelector(".what"),
        sub: el.querySelector(".sub"),
      });
    }
    for (let k = list.length; k < this.rows.length; k++) this.rows[k].el.style.display = "none";
    this.shownCount = list.length;

    const t = this.now;
    for (let k = 0; k < list.length; k++) {
      const s = list[k];
      const row = this.rows[k];
      row.el.style.display = "";
      row.i = -1;
      row.t0 = s.t0;
      row.t1 = s.t1;
      row.el.dataset.s = String(k);
      delete row.el.dataset.i;
      row.sortieId = s.id;
      row.el.classList.toggle("selected", s.id === this.selectedId);
      row.gone = t < s.t0 || t > s.t1;
      row.el.classList.toggle("gone", row.gone);
      row.dot.style.background = "#" + colorOf(s.color).toString(16).padStart(6, "0");
      row.who.textContent = s.pilot;
      row.what.textContent = `(${s.unit || "?"})`;
      const d = this.timeline.dateAt(s.t0);
      const mins = Math.max(1, Math.round((s.t1 - s.t0) / 60));
      row.sub.textContent = `${d ? stamp(d) : ""} · ${mins}m`;
    }
  }

  /** Re-check presence for the rows already on screen. Cheap: no re-filtering. */
  refreshState(now) {
    this.lastState = now;
    // Whole-timeline rows are sorties, and a sortie's span comes straight from
    // the manifest, so presence is a comparison rather than a chunk lookup.
    if (this.sorties) {
      const t = this.now;
      for (let k = 0; k < this.shownCount; k++) {
        const row = this.rows[k];
        const gone = t < row.t0 || t > row.t1;
        if (gone === row.gone) continue;
        row.gone = gone;
        row.el.classList.toggle("gone", gone);
      }
      return;
    }
    const r = this.replay;
    for (let k = 0; k < this.shownCount; k++) {
      const row = this.rows[k];
      const gone = !r.isActive(row.i);
      if (gone === row.gone) continue;
      row.gone = gone;
      row.el.classList.toggle("gone", gone);
    }
  }
}

export class Inspector {
  constructor(host) {
    this.host = host;
    this.replay = null;
    this.timeBase = 0;
    this.index = -1;
    this.last = 0;
    this.fields = {};
    host.innerHTML = `
      <div class="insp-title">
        <i class="dot"></i><span data-f="title">No selection</span>
      </div>
      <div class="insp-sub" data-f="subtitle"></div>
      <dl class="insp-grid">
        ${[
          ["Coalition", "coalition"], ["Country", "country"], ["Group", "group"],
          ["Type", "type"], ["Altitude", "alt"], ["Ground speed", "gs"],
          ["Vertical", "vs"], ["Heading", "hdg"], ["Pitch / Roll", "att"],
          ["Position", "pos"], ["Present", "life"], ["Object id", "id"],
        ].map(([k, f]) => `<dt>${k}</dt><dd data-f="${f}">-</dd>`).join("")}
      </dl>`;
    for (const el of host.querySelectorAll("[data-f]")) this.fields[el.dataset.f] = el;
    this.dot = host.querySelector(".dot");
  }

  setReplay(r) { this.replay = r; this.index = -1; }

  /** Seconds to add to chunk-local times when showing them. */
  setTimeBase(t) { this.timeBase = t; }

  select(i) {
    this.index = i;
    this.host.classList.toggle("empty", i < 0);
    if (i < 0) {
      this.fields.title.textContent = "No selection";
      this.fields.subtitle.textContent = "Click a unit in the view or the list";
      for (const k of Object.keys(this.fields)) {
        if (k !== "title" && k !== "subtitle") this.fields[k].textContent = "-";
      }
      this.dot.style.background = "transparent";
      return;
    }
    const r = this.replay;
    this.fields.title.textContent = r.pilot(i) || r.name(i) || r.hexId(i);
    this.fields.subtitle.textContent = r.name(i) ? `${r.name(i)} · ${KIND_NAMES[r.a.kind[i]]}` : KIND_NAMES[r.a.kind[i]];
    this.fields.coalition.textContent = r.coalition(i) || "-";
    this.fields.country.textContent = (r.country(i) || "-").toUpperCase();
    this.fields.group.textContent = r.group(i) || "-";
    this.fields.type.textContent = r.type(i) || "-";
    this.fields.id.textContent = r.hexId(i);
    this.dot.style.background = "#" + colorOf(r.color(i)).toString(16).padStart(6, "0");
    this.last = 0;
  }

  /** Live values, refreshed a few times a second. */
  update(now) {
    const i = this.index;
    const r = this.replay;
    if (i < 0 || !r || now - this.last < 90) return;
    this.last = now;

    if (!r.isActive(i)) {
      this.fields.alt.textContent = "—";
      this.fields.gs.textContent = "—";
      this.fields.vs.textContent = "—";
      this.fields.hdg.textContent = "—";
      this.fields.att.textContent = "—";
      this.fields.pos.textContent = "—";
      this.fields.life.textContent =
        `${fmt(firstSeen(r.a, i) + this.timeBase)} – ${fmt(r.a.tEnd[i] + this.timeBase)} (not present)`;
      return;
    }
    const s = r.slot(i);
    const alt = r.sy[s];
    const vx = r.svx[s], vy = r.svy[s], vz = r.svz[s];
    const gs = Math.hypot(vx, vz);
    const hasRot = (r.a.flags[i] & 2) !== 0;
    const course = (Math.atan2(vx, -vz) * 180) / Math.PI;

    this.fields.alt.textContent = `${Math.round(alt * 3.28084).toLocaleString()} ft  (${Math.round(alt)} m)`;
    this.fields.gs.textContent = `${Math.round(gs * 1.94384)} kt  (${Math.round(gs * 3.6)} km/h)`;
    this.fields.vs.textContent = `${Math.round(vy * 196.85).toLocaleString()} ft/min`;
    this.fields.hdg.textContent = hasRot
      ? `${Math.round(r.syaw[s])}°`
      : `${Math.round((course + 360) % 360)}° (track)`;
    this.fields.att.textContent = hasRot
      ? `${r.spitch[s].toFixed(1)}° / ${r.sroll[s].toFixed(1)}°`
      : "—";
    const ll = r.toLatLon(r.sx[s], r.sz[s]);
    this.fields.pos.textContent = `${ll.lat.toFixed(4)}°, ${ll.lon.toFixed(4)}°`;
    this.fields.life.textContent =
      `${fmt(firstSeen(r.a, i) + this.timeBase)} – ${fmt(r.a.tEnd[i] + this.timeBase)}`;
  }
}

/**
 * When an object first appeared. Inside a chunk that is a slice of something
 * longer, `t0` is only when it appeared *in this chunk*, so anything alive at
 * the cut would otherwise claim to have spawned there; the chunker records the
 * real time and the parser carries it through as `tFirst`.
 */
function firstSeen(a, i) {
  return a.tFirst ? a.tFirst[i] : a.t0[i];
}

function fmt(t) {
  const s = Math.max(0, Math.floor(t));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

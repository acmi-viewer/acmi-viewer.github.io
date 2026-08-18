// Object browser and the inspector for the selected unit.

import { KIND, KIND_NAMES, KIND_COUNT } from "../parser/acmi.js";
import { colorOf } from "../palette.js";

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
  constructor(host, { search, activeOnly, group, count }, onSelect) {
    this.host = host;
    this.searchEl = search;
    this.activeOnlyEl = activeOnly;
    this.groupEl = group;
    this.countEl = count;
    this.onSelect = onSelect;
    this.replay = null;
    this.selected = -1;
    this.rows = [];
    this.shownCount = 0;
    this.dirty = true;
    this.lastBuild = 0;
    this.lastState = 0;

    const mark = () => { this.dirty = true; };
    search.addEventListener("input", mark);
    activeOnly.addEventListener("change", mark);
    group.addEventListener("change", mark);

    host.addEventListener("click", (e) => {
      const row = e.target.closest(".obj-row");
      if (!row) return;
      this.onSelect(Number(row.dataset.i));
    });
  }

  setReplay(r) {
    this.replay = r;
    this.dirty = true;
    this.host.textContent = "";
    this.rows.length = 0;
    this.shownCount = 0;
  }

  setSelected(i) {
    if (this.selected === i) return;
    this.selected = i;
    for (const row of this.rows) row.el.classList.toggle("selected", row.i === i);
  }

  /**
   * Called every frame. A full rebuild only happens when the filters change,
   * or on a timer while the list is filtered on presence. Otherwise we just
   * re-check which rows are present, which is what keeps a row from staying
   * greyed out after a seek brings its unit back.
   */
  update(now) {
    const r = this.replay;
    if (!r) return;
    const activeOnly = this.activeOnlyEl.checked;
    if (!this.dirty && !(activeOnly && now - this.lastBuild >= REBUILD_INTERVAL)) {
      if (now - this.lastState >= STATE_INTERVAL) this.refreshState(now);
      return;
    }
    this.dirty = false;
    this.lastBuild = now;
    this.lastState = now;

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
      found.sort((x, y) => (a.t0[x] - a.t0[y]) || r.label(x).localeCompare(r.label(y)));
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
      row.sub.textContent = fmt(a.t0[i]);
    }
  }

  /** Re-check presence for the rows already on screen. Cheap: no re-filtering. */
  refreshState(now) {
    this.lastState = now;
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
      this.fields.life.textContent = `${fmt(r.a.t0[i])} – ${fmt(r.a.tEnd[i])} (not present)`;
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
    this.fields.life.textContent = `${fmt(r.a.t0[i])} – ${fmt(r.a.tEnd[i])}`;
  }
}

function fmt(t) {
  const s = Math.max(0, Math.floor(t));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

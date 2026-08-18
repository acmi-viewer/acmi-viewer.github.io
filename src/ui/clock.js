// One place that decides how a date is written, so the transport readout, the
// scrubber ticks, the sortie list and the hover tooltips never disagree.
//
// ACMI carries two clocks and they mean different things. `ReferenceTime` is
// the mission clock - a fictional in-game date that `#t` counts from, often
// months away from when anyone actually flew. `RecordingTime` is the real wall
// clock when the recording started, and it is what a stitched timeline is laid
// out on. Everything here formats real time; the zone toggle only chooses
// whether to write it in UTC or in the viewer's own zone.

const KEY = "acmi.timezone";
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

let zone = read();

function read() {
  try {
    const v = localStorage.getItem(KEY);
    return v === "local" || v === "utc" ? v : "utc";
  } catch {
    return "utc"; // storage can be blocked; the default still works
  }
}

export function getZone() { return zone; }

export function setZone(z) {
  zone = z === "local" ? "local" : "utc";
  try { localStorage.setItem(KEY, zone); } catch { /* nothing to persist to */ }
  return zone;
}

export function toggleZone() { return setZone(zone === "utc" ? "local" : "utc"); }

/**
 * Calendar fields for `d`.
 *
 * `real` says whether this instant is a real-world one. A lone .acmi anchors
 * its frames to ReferenceTime, the *mission* clock - a fictional in-game date,
 * often months from when anyone flew. Shifting that by the viewer's timezone
 * would be meaningless, so mission times are always written as authored.
 */
function parts(d, real = true) {
  return zone === "utc" || !real
    ? {
      y: d.getUTCFullYear(), mo: d.getUTCMonth(), day: d.getUTCDate(), dow: d.getUTCDay(),
      h: d.getUTCHours(), m: d.getUTCMinutes(), s: d.getUTCSeconds(),
    }
    : {
      y: d.getFullYear(), mo: d.getMonth(), day: d.getDate(), dow: d.getDay(),
      h: d.getHours(), m: d.getMinutes(), s: d.getSeconds(),
    };
}

const p2 = (n) => String(n).padStart(2, "0");

/**
 * Zone marker for a given instant. Taken per date rather than once, because a
 * timeline spanning days can cross a daylight-saving boundary.
 */
export function zoneSuffix(d, real = true) {
  if (!real) return "mission";
  if (zone === "utc") return "Z";
  const mins = -d.getTimezoneOffset();
  const sign = mins < 0 ? "-" : "+";
  const a = Math.abs(mins);
  const hh = Math.floor(a / 60), mm = a % 60;
  return `UTC${sign}${hh}${mm ? ":" + p2(mm) : ""}`;
}

/** Short label for the toggle itself. */
export function zoneName(d) {
  return zone === "utc" ? "UTC" : zoneSuffix(d || new Date());
}

export function hms(d, real = true) {
  const p = parts(d, real);
  return `${p2(p.h)}:${p2(p.m)}:${p2(p.s)}`;
}

export function hm(d, real = true) {
  const p = parts(d, real);
  return `${p2(p.h)}:${p2(p.m)}`;
}

/** "2026-08-12 13:34" */
export function dateTime(d, real = true) {
  const p = parts(d, real);
  return `${p.y}-${p2(p.mo + 1)}-${p2(p.day)} ${p2(p.h)}:${p2(p.m)}`;
}

/** "Wed 13:34" - compact enough for a list row. */
export function stamp(d, real = true) {
  const p = parts(d, real);
  return `${DAYS[p.dow]} ${p2(p.h)}:${p2(p.m)}`;
}

/** "Wed 12 Aug · 13:34:07" - for a tooltip, where there is room to be clear. */
export function full(d, real = true) {
  const p = parts(d, real);
  return `${DAYS[p.dow]} ${p.day} ${MONTHS[p.mo]} · ${p2(p.h)}:${p2(p.m)}:${p2(p.s)}`;
}

/** Axis label, at a detail level matched to the tick spacing. */
export function tick(d, step, real = true) {
  const p = parts(d, real);
  if (step >= 86400) return `${DAYS[p.dow]} ${p.day}`;
  if (step >= 3600) return `${DAYS[p.dow]} ${p2(p.h)}:00`;
  return `${p2(p.h)}:${p2(p.m)}`;
}

/**
 * The readout in the transport bar. Zulu is written tight against the time the
 * way it is spoken and written everywhere else; an offset needs the space.
 */
export function clockLabel(d, withDate, real = true) {
  const z = zoneSuffix(d, real);
  const t = withDate ? dateTime(d, real) : hms(d, real);
  return z === "Z" ? `${t}Z` : `${t} ${z}`;
}

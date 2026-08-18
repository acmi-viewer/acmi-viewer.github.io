# ACMI Viewer

A browser viewer for Tacview `.acmi` flight recordings (DCS replays), built on three.js.
Handles full-length multiplayer server recordings — the sample here is 6 hours, 44,700
objects and 4.4 million position samples — with seeking that stays sub-millisecond
wherever you drop the playhead.

No build step, no `node_modules`. Plain ES modules served by a small Deno static server.

## Running

```sh
deno task serve            # or: deno run --allow-net --allow-read server.js
```

Then open <http://127.0.0.1:8080/>. Anything in `data/` is offered on the start screen;
you can also drag a file onto the page or use **Open…**. Plain-text `.acmi`,
Tacview's zipped `.zip.acmi`, and gzip are all read directly — nothing is unpacked to disk.

`--port` and `--root` override the defaults.

## Controls

| | |
|---|---|
| `Space` | play / pause |
| `←` `→` | skip 5 s of playback (hold `Shift` for 60 s) |
| `,` `.` | step exactly one second |
| `-` `+` | playback speed, 0.1× to 128× |
| `Home` `End` | jump to start / end |
| `F` | follow the selected unit |
| `Z` | close in on the selected unit |
| `L` `G` `T` `C` | labels / grid / trails / altitude curtain |
| `H` | frame the whole battle |
| `Esc` | clear selection |
| double-click | select a unit and follow it |

Mouse: **left drag pans**, **right drag orbits**, wheel zooms — inverted from the
three.js default, so the common action on a map-like view is on the primary button.

Panning while following releases the unit, so you can just drag away instead of
deselecting first. Orbiting and zooming keep the lock, since those are things you
genuinely want to do while watching something.

The camera is yours: nothing but **Frame everything** (`H`) and the initial load ever
changes your viewing distance or angle.

* Picking a unit from the object list recentres the view on it — a straight
  translation, so the distance and angle you had are carried over untouched.
* Follow (`F`) does the same thing every frame, carrying the camera along with the unit.
  The wheel and orbit stay live while following, so you can close in or pull back
  without leaving follow mode.
* `Z` is the one shortcut that deliberately changes distance, pulling in to a readable
  range for the unit's type. It keeps your viewing angle.
* Releasing a followed unit slides the orbit pivot down the view axis until it meets the
  ground. Because the pivot only moves along the direction you are already looking, the
  image does not shift by a pixel — but you stop orbiting around thin air at 30,000 ft.

Hovering a unit rings it and shows its name, type, altitude and speed — no click
needed. Clicking selects it, without moving the camera at all; double-clicking selects
and follows.

The object list shows `pilot (type)` and the time the unit appeared. Clicking a row
selects, centres and follows it; if that unit is not present at the playhead, the
recording seeks to the moment it appears first. So a player who died and respawned four
times is four separate rows — because that is what the recording says — and any of those
lives is one click away rather than a hunt along the timeline.

Untick **Present now** to browse the whole recording, which switches the list to
chronological order: a roster of the mission as it unfolded. With **Present now** on it
groups by type and name instead, since everything listed is happening right now.

The arrow keys skip in units of *playback* rather than recording time, so a press is
always the same 5 seconds of watching: 5 s of recording at 1×, 40 s at 8×, 320 s at 64×.
`,` and `.` stay a fixed one second when you need to inch along.

**Altitude curtain** (`C`) hangs a translucent ribbon from each trail down to the ground.
A trail alone is ambiguous in 3D — the curtain is what makes a climb, a descent or a
terrain-following run obvious at a glance. It follows the trail settings, so tick
**Trail selection only** to get it for just the unit you are watching.

Drag the timeline to scrub; the histogram behind it shows aircraft (blue), weapons
(orange) and ground units (grey) over time, so busy periods are easy to find. Scroll
over it to nudge time.

## How it is put together

```
server.js              static file server with range support (Deno)
index.html, src/style.css
src/parser/acmi.js     streaming ACMI parser -> packed typed arrays
src/parser/worker.js   fetch/decompress/parse off the main thread
src/replay.js          the recording plus time evaluation and the active set
src/player.js          playback clock
src/scene/*            renderer, world, instanced entities, trails
src/ui/*               timeline scrubber, object list, inspector
vendor/                three.js and fflate, vendored as ES modules
```

### Loading

The worker streams the HTTP response through fflate and parses bytes as they arrive,
so a 94 MB archive (251 MB of text) never exists in memory as a string. Parsing is a
hand-rolled byte scanner — no `split()`, no per-line `TextDecoder` on the hot path —
and runs at roughly 40 MB/s of decompressed text, about 6 seconds for the sample file.

Per-object tracks are grown as small typed arrays, then concatenated into eight big
ones (`T X Y Z` as float32, `H P R` as int16 centi-degrees, plus per-object offsets and
metadata) and handed to the main thread as transfers. The sample file lands at 99 MB.

### Seeking

The design goal was that a seek costs the same as a normal frame, wherever you jump.

* Objects are sorted by spawn time and walked with a single pointer, so stepping
  forward only touches units that actually appear or disappear. A backwards jump
  rebuilds the active set with one linear pass over the object table.
* Every object keeps a sample cursor that advances by a few steps during playback and
  falls back to binary search when the jump is large.
* Rendering reads only the evaluated per-slot arrays, so the GPU state is a pure
  function of the playhead — there is no incremental scene graph to get out of step.

Measured in Chrome on the sample recording: **0.3–0.5 ms per random seek** with ~1,700
objects live, and ~3 ms of CPU per frame. Seeking is path-independent — jumping from
the start, arriving from the end, and crawling forward in 0.5 s steps all produce
identical world state.

### Rendering

Four `InstancedMesh` buckets (aircraft, weapons, ground, ships) carry anything whose
attitude is worth seeing; shells, flares, chaff and debris go into a single point cloud.
Instance capacity comes from the peak concurrent count per kind, computed during
parsing. Icons are scaled to hold a minimum apparent size so a formation 200 km away is
still readable, and the scene uses a logarithmic depth buffer to cover metres-to-hundreds
-of-kilometres in one pass.

### Trails and the curtain

Both live in one `LineSegments` and one `Mesh` with pre-allocated vertex budgets, shared
out across whatever is being trailed and decimated with a stride when an object has more
samples than its share. The curtain is a ribbon of two triangles per trail segment,
running from the trail down to `y = 0`, with per-vertex alpha (a 4-component colour
attribute, which three.js turns into `USE_COLOR_ALPHA`) so it fades both with age and
towards the ground. Rebuilding both every frame costs about 0.25 ms for a 600 s trail —
indistinguishable from rebuilding the line alone.

### Picking

Hit testing is done in screen space, not by raycasting the geometry. The icons are
deliberately thin — a dart is mostly empty space inside its bounding box — so
triangle-accurate hits were near impossible to land on anything but a close-up target.
Instead every visible object is projected and given a hit radius of at least 15 px,
growing with the icon once it is larger than that on screen, and the candidate nearest
the pointer wins (ties within 3 px go to whatever is in front).

Because the radius is fixed in *pixels*, precision in a tight formation comes from zoom:
two aircraft 12 px apart on the whole-map view are 240 px apart once you close in, and
their hit areas separate with them. Even zoomed out, nearest-wins means you get the one
your pointer is actually closest to. Flares, chaff and shells use a tighter radius plus a
penalty, so they only win when nothing else is near the cursor.

It is also cheaper: one projection per active object (~1,700) instead of a BVH walk plus
an `computeBoundingSphere()` over every instance, which is what makes running it every
frame for hover affordable.

### The object list

Plain DOM over a pooled row set, capped at 1000 rows — enough for every aircraft in a
six hour recording (449 here), with a count when a broader filter truncates. Rebuilding
is split from refreshing: a full filter-and-sort only runs when you change the filters
(10 ms at 1000 rows), while a cheap pass re-checks which rows are still present several
times a second (0.008 ms). Row count has no measurable effect on frame time.

## Notes on the format

* Positions come from ACMI's `T=` transform. The field layout is chosen by arity:
  `lon|lat|alt` for three fields, `lon|lat|alt|U|V` for four or five, and
  `lon|lat|alt|roll|pitch|yaw[|U|V|heading]` for six or more. This matters — objects mix
  both forms between frames, and reading a 5-field update as a truncated long form
  silently turns native map metres into a ~-32768 centi-degree pitch.
* `U`/`V` are the recorder's own flat-map metres with a map-specific origin, so they are
  ignored; latitude and longitude are reprojected onto a sinusoidal projection centred
  on the recording's reference point, and the whole scene is recentred on the data so
  float32 positions keep centimetre precision.
* Orientation uses `Yaw` rather than `Heading`. The two differ by the meridian
  convergence of the source projection (about 2–3° on this map), which is the same
  correction our own projection introduces, so yaw is the more consistent choice.
* Object ids are recycled after removal, so a `-id` line retires the record and a later
  update under the same id starts a fresh one.

## Limitations

* No terrain. The world is a reference grid at sea level; altitudes are MSL.
* No 3D models per airframe — every aircraft uses the same generic shape, coloured by
  coalition.
* This recording contains no `Event=` lines, so kills, hits and launches are not
  displayed as discrete events. Trails and weapon tracks show them implicitly.

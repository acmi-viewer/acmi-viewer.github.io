# Technical documentation

## Running

```sh
deno task serve            # or: deno run --allow-net --allow-read server.js
```

Then open <http://127.0.0.1:8080/>. The start screen has three tabs: open a single
recording, open a timeline, or build one. Anything in `data/` is offered, and any
`manifest.json` under it is discovered as a timeline; you can also drag a file onto
the page or use **Open…**. Plain-text `.acmi`, Tacview's zipped `.zip.acmi`, and
gzip are all read directly — nothing is unpacked to disk.

`--port` and `--root` override the defaults.

## Controls

|                 |                                                |
| --------------- | ---------------------------------------------- |
| `Space`         | play / pause                                   |
| `←` `→`         | skip 5 s of playback (hold `Shift` for 60 s)   |
| `,` `.`         | step exactly one second                        |
| `-` `+`         | playback speed, 0.1× to 128× (starts at 8×)    |
| `Home` `End`    | jump to start / end                            |
| `[` `]`         | widen / narrow the scrubber window (timelines) |
| `F`             | follow the selected unit                       |
| `Z`             | close in on the selected unit                  |
| `L` `G` `T` `C` | labels / grid / trails / altitude curtain      |
| `H`             | frame the whole battle                         |
| `Esc`           | clear selection                                |
| double-click    | select a unit and follow it                    |

Mouse: **left drag pans**, **right drag orbits**, wheel zooms — inverted from the
three.js default, so the common action on a map-like view is on the primary button.

Panning while following releases the unit, so you can just drag away instead of
deselecting first. Orbiting and zooming keep the lock, since those are things you
genuinely want to do while watching something.

The camera is yours: nothing but **Frame everything** (`H`) and the initial load ever
changes your viewing distance or angle.

- Picking a unit from the object list recentres the view on it — a straight
  translation, so the distance and angle you had are carried over untouched.
- Follow (`F`) does the same thing every frame, carrying the camera along with the unit.
  The wheel and orbit stay live while following, so you can close in or pull back
  without leaving follow mode.
- `Z` is the one shortcut that deliberately changes distance, pulling in to a readable
  range for the unit's type. It keeps your viewing angle.
- Releasing a followed unit slides the orbit pivot down the view axis until it meets the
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

The arrow keys skip in units of _playback_ rather than recording time, so a press is
always the same 5 seconds of watching: 5 s of recording at 1×, 40 s at 8×, 320 s at 64×.
`,` and `.` stay a fixed one second when you need to inch along.

**Altitude curtain** (`C`) hangs a translucent ribbon from each trail down to the ground.
A trail alone is ambiguous in 3D — the curtain is what makes a climb, a descent or a
terrain-following run obvious at a glance. It follows the trail settings, so tick
**Trail selection only** to get it for just the unit you are watching.

Drag the timeline to scrub; the histogram behind it shows aircraft (blue), weapons
(orange) and ground units (grey) over time, so busy periods are easy to find. Scroll
over it to nudge time.

## Timelines: many recordings, one continuous playhead

A DCS server restarts every few hours, so a week of flying arrives as a pile of
six-hour recordings with gaps between them. A **timeline** stitches those into
one playhead: chunks are fetched on demand as you scrub, the way a video player
streams, so days of recording open in about a second and a seek anywhere costs a
few hundred milliseconds.

Chunks are ordinary `.acmi` files. Each one repeats the header and opens with a
keyframe restating every live object in full, so it stands alone — you can open a
single chunk in this viewer or in Tacview. Nothing is stored in a private binary
format, and the chunker is the only thing that has to understand the seams.

### Building one

From the command line:

```sh
deno task chunk --out data/timeline data/*.acmi
```

Wildcards are expanded by the tool itself, so this is the same on PowerShell,
cmd and a POSIX shell.

Recordings are routed by map, so a folder holding two servers sorts itself into
two timelines without being told which is which. Options:

|                   |                                                       |
| ----------------- | ----------------------------------------------------- |
| `--out DIR`       | where timelines are written (default `data/timeline`) |
| `--chunk SECONDS` | length of one chunk (default 300)                     |
| `--max-minutes N` | take only the first N minutes of each recording       |
| `--base URL`      | URL prefix for chunk paths in the manifest            |
| `--no-compress`   | write plain `.acmi` instead of `.acmi.gz`             |
| `--dry-run`       | report what would be produced, write nothing          |

Running it again appends: recordings already in the manifest are skipped, and a
new one is slotted onto the wall clock wherever it belongs, even if it predates
everything already there.

The **Build a timeline** tab does the same job in the browser, writing into a
folder you pick. It needs the File System Access API, so Chrome or Edge; the
chunking runs in a worker, so the page stays responsive.

### Where the chunks live

The manifest addresses chunks by URL. Leave `base` empty and they resolve
relative to the manifest, which is what the local server does. Set `--base` to an
absolute URL and the manifest can be served from anywhere while the chunks sit on
object storage or a CDN — the only requirement is CORS on the chunk host.

### Moving around a week of recording

One bar covering seven days gives you about eight seconds per pixel, which is
useless for finding a merge, so the transport splits in two:

- the **overview** strip spans the whole timeline, drawing each recording as a
  block, downtime as a gap, and the main scrubber's span as a viewport box —
  drag the box to travel days, or click anywhere to jump there. Dragging only
  moves the window; the playhead follows once, on release, with a white marker
  showing where it will land. One pixel there can be an hour of recording, so
  seeking live would have the store fetch every chunk the cursor swept over —
  gigabytes to reach somewhere you only passed through;
- the **main scrubber** covers that window — three hours by default, zoomable
  from a minute to three days with `[` and `]`, the wheel, or the `window`
  buttons. It follows the playhead as you play.

Scrubbing into dead air between recordings steps over it in whichever direction
you were travelling, so you never sit on nothing.

### Finding a person

The manifest carries a pilot index: every sortie flown, with its callsign,
airframe, coalition and times. Tick **Whole timeline** in the object panel and
the list searches that index instead of the chunk in memory — a callsign is found
across days of recording without a single chunk being downloaded. Picking a
sortie travels to it and selects that aircraft once its chunk arrives.

Rows grey out when their sortie is not airborne at the playhead, exactly as they
do per-chunk — a sortie's span is in the manifest, so presence is a comparison
rather than a lookup, and refreshing the whole visible list costs about half a
microsecond.

The list shows one of two things, and a single checkbox picks which.

**Present now** — the default — lists everything alive at the playhead, read
from the recording itself: aircraft, ships, ground units, whatever the kind
filter allows. Untick it and "everything" has to mean something; over one chunk
that would be an arbitrary five minutes, so it means the timeline's **roster of
sorties** instead — every flight anyone flew, windowed onto the playhead. The
kind filter greys out there, because a roster of sorties has no kinds to sort by.

Typing in the search box always goes to the roster, whatever the checkbox says:
a callsign means "find this across the recording", not "is it here right now" —
so the checkbox greys out too, rather than sitting there being ignored.
The row cap applies to matches, after the query — searching a callsign returns
every sortie they flew unless that alone runs past a thousand, which on a week
of recording it does not; the busiest name in the sample timeline has 180. The
count says which case you are in: `180 sorties` means all of them, `1000 of
2862 sorties` means the list was windowed onto the playhead rather than
truncated from day one. That window is ±500 sorties around the playhead, so it
covers eight to twelve hours of wall clock depending on how busy the server was.

A single recording has no roster to fall back on, so there the checkbox is a
plain presence filter over the whole file.

Whatever is being watched stays in the list even once the filters would drop it,
pinned to the top and still marked — a unit that dies mid-sortie should not
vanish from under the cursor while you are still looking at it. It leaves when
you select something else, or nothing.

Hovering a row lights that unit's flight up on both scrubbers as a band from
takeoff to the end of its track — you can run down the list and watch when each
one was up without clicking anything. With nothing hovered the band falls back
to whatever is selected, so the unit you are following keeps its flight marked
out while you watch it. Where the manifest has a sortie for the same object the
band uses that, so it covers the whole flight rather than the slice that happens
to be in the loaded chunk, and it survives chunk boundaries because it is keyed
on the object's timeline-wide id rather than its index. A flight that lies
outside the current window leaves a marker on the edge it is beyond, so the band
never simply vanishes.

Object ids are unique across the whole timeline, so a selection survives every
chunk boundary: the unit you are following stays followed as the pieces change
underneath it.

### Sharing a moment

The address bar tracks what is on screen, so the URL sitting in it is always the
link that would show someone else the same thing:

```
#timeline=<manifest url>&t=<seconds>&sel=<object id>
#recording=<acmi url>&t=<seconds>&sel=<object id>
```

`t` is seconds from the start of the timeline, or of the recording — the same
clock the transport shows, not a Unix time. `sel` is the timeline-wide id of the
selected unit, and is left out when nothing is selected; opening a link that
carries one selects that unit, puts it in the inspector and follows it, waiting
for the chunk it lives in if the moment is somewhere else in the timeline.

The bar is rewritten about once a second through `replaceState` rather than by
assigning to `location.hash`: assigning would stack a history entry for every
second of playback and fire `hashchange` straight back into the loader. Editing
`t` in the bar by hand seeks the session already open instead of tearing it down
and fetching the manifest again, and only a different source reloads.

A recording opened from your own disk, and a manifest dropped in as a file, get
no link at all — neither means anything in another browser — so the bar is
cleared rather than left pointing at whatever was open before.

### Manifest

One JSON file per timeline. Times are absolute seconds since the Unix epoch,
taken from each recording's `RecordingTime`, which is why adding an older
recording is still a pure append.

```
world          reference lat/lon plus the shared scene origin
bounds         over every recording, so the world sizes once. Written already
               recentred on `origin`, in the same frame the renderer works in -
               the chunker measures in raw projected metres and converts once,
               rather than leaving every reader to remember to
maxAlive       peak concurrent objects per kind, for instance capacity
segments       one per source recording: name, wall clock, span
chunks         t0, t1, url, size, object count, activity samples
pilots         callsign -> sorties [t0, t1, id, unit, group, coalition, colour]
```

`maxAlive` and `bounds` being timeline-wide is what lets a chunk boundary cost
nothing: the GPU buffers are sized once for the busiest moment anywhere in the
timeline and never reallocated.

### Why it stays fast

Per-frame cost is set by how many objects are alive, not by how long the
recording is, so a week-long timeline renders exactly as fast as a single
mission. A chunk boundary reuses the backwards-seek path — one linear pass to
rebuild the active set — and only the per-object colour caches are rebuilt.
Everything downstream keeps its binding to the same `Replay` object.

The store keeps a handful of chunks resident around the playhead and prefetches
further ahead when playback is fast, since at 64× a five-minute chunk lasts five
seconds. Chunks are parsed in a pool of workers, so a prefetch never blocks the
load you are waiting on.

### Checking it

```sh
deno task verify        data/timeline/<name>/manifest.json
deno task test-timeline data/timeline/<name>/manifest.json
deno task compare       data/timeline/<name>/manifest.json <original.acmi> [minutes]
```

`verify` checks every chunk stands alone and that objects carry across seams.
`test-timeline` drives the multi-chunk runtime headlessly: chunk switching, gap
skipping in both directions, identity across chunks, and continuity of motion.
`compare` is the strong one — it evaluates the chunked timeline and the original
recording at the same instants and compares the whole world state, matching
positions as a multiset so it needs no id mapping to trust. On the sample
recording that is 165,578 position comparisons with a worst deviation of 44 mm,
which is the rounding of `lon`/`lat` to 1e-7 degrees in the keyframe.

### Two clocks, and which one you are looking at

ACMI carries two, and they are not the same thing:

- `ReferenceTime` is the **mission** clock. Frame markers (`#t`) count seconds
  from it, and in DCS it is usually a fictional in-game date — the recordings
  here were flown in August but their missions are dated July and December.
- `RecordingTime` is the **real** wall clock when the recording started.

A timeline is laid out on `RecordingTime`, which is what puts restarts and gaps
where they belong, and the transport shows real time. Click the clock to switch
between UTC and the browser's own zone; the choice sticks, and the scrubber tick
labels, the sortie list and the hover tooltips all follow it. The offset is
resolved per instant rather than once, so a timeline that crosses a
daylight-saving boundary stays honest.

A single recording opened on its own has only `#t` to go on, so it shows mission
time, marked as such and never shifted — converting an in-game clock to your
local zone would be meaningless. Chunks advance both headers, so a chunk opened
standalone describes its own start rather than its parent's.

Hovering either scrubber shows what is under the cursor: the full date, how far
into the timeline it is, and which recording. Over dead air between recordings
it says so, and names the moment a click would actually land on, since playback
steps over gaps rather than sitting in them.

## How it is put together

```
server.js              static file server with range support (Deno)
tools/chunk.js         CLI: recordings -> chunked timeline + manifest
index.html, src/style.css
src/parser/acmi.js     streaming ACMI parser -> packed typed arrays
src/parser/worker.js   fetch/decompress/parse off the main thread
src/replay.js          the recording plus time evaluation and the active set
src/player.js          playback clock
src/scene/*            renderer, world, instanced entities, trails
src/chunk/*            ACMI -> chunked ACMI transcoder, manifest builder
src/timeline/*         manifest index, chunk store, session
src/ui/*               scrubbers, object list, inspector, build tab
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

- Objects are sorted by spawn time and walked with a single pointer, so stepping
  forward only touches units that actually appear or disappear. A backwards jump
  rebuilds the active set with one linear pass over the object table.
- Every object keeps a sample cursor that advances by a few steps during playback and
  falls back to binary search when the jump is large.
- Rendering reads only the evaluated per-slot arrays, so the GPU state is a pure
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

Curtains are for platforms only — aircraft, helicopters and ships. Weapons are
trailed but never get one: a busy engagement puts dozens of missiles and bombs
in the air, and their ribbons swallow the picture the curtain exists to give
you. Selecting one draws its curtain anyway, because then you are looking at
that weapon on purpose.

Across a chunk boundary a trail reads back into the previous chunk, which the
store keeps resident for exactly this reason. Without it a unit's history would
restart at every seam - the trail collapsing to a point and growing back over
the trail window, which reads as the whole battle stopping and starting again.
If the older chunk has been evicted the trail simply stops at the boundary
rather than showing something wrong.

### Picking

Hit testing is done in screen space, not by raycasting the geometry. The icons are
deliberately thin — a dart is mostly empty space inside its bounding box — so
triangle-accurate hits were near impossible to land on anything but a close-up target.
Instead every visible object is projected and given a hit radius of at least 15 px,
growing with the icon once it is larger than that on screen, and the candidate nearest
the pointer wins (ties within 3 px go to whatever is in front).

Because the radius is fixed in _pixels_, precision in a tight formation comes from zoom:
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

- Positions come from ACMI's `T=` transform. The field layout is chosen by arity:
  `lon|lat|alt` for three fields, `lon|lat|alt|U|V` for four or five, and
  `lon|lat|alt|roll|pitch|yaw[|U|V|heading]` for six or more. This matters — objects mix
  both forms between frames, and reading a 5-field update as a truncated long form
  silently turns native map metres into a ~-32768 centi-degree pitch.
- `U`/`V` are the recorder's own flat-map metres with a map-specific origin, so they are
  ignored; latitude and longitude are reprojected onto a sinusoidal projection centred
  on the recording's reference point, and the whole scene is recentred on the data so
  float32 positions keep centimetre precision.
- Orientation uses `Yaw` rather than `Heading`. The two differ by the meridian
  convergence of the source projection (about 2–3° on this map), which is the same
  correction our own projection introduces, so yaw is the more consistent choice.
- Object ids are recycled after removal, so a `-id` line retires the record and a later
  update under the same id starts a fresh one.

## Limitations

- No terrain. The world is a reference grid at sea level; altitudes are MSL.
- No 3D models per airframe — every aircraft uses the same generic shape, coloured by
  coalition.
- This recording contains no `Event=` lines, so kills, hits and launches are not
  displayed as discrete events. Trails and weapon tracks show them implicitly.

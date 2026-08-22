# ACMI Viewer — project notes

A browser viewer for Tacview `.acmi` flight recordings (DCS replays), built on three.js.
Handles full-length multiplayer server recordings (6 h, ~45k objects, 4.4M position
samples) with sub-millisecond seeking, and stitches many recordings into a chunked,
streamed **timeline** spanning days.

No build step, no `node_modules`. Plain ES modules served statically; Deno for the
local server and CLI tools. Keep it that way — don't introduce bundlers or npm deps.
Third-party code (three.js, fflate) is vendored as ES modules in `vendor/`.

## Commands

```sh
deno task serve            # local server on http://127.0.0.1:8080 (--port, --root)
deno task chunk --out data/timeline data/*.acmi   # recordings -> chunked timeline
deno task verify        data/timeline/<name>/manifest.json
deno task test-timeline data/timeline/<name>/manifest.json
deno task compare       data/timeline/<name>/manifest.json <original.acmi> [minutes]
```

- `verify` checks every chunk stands alone and objects carry across seams.
- `test-timeline` drives the multi-chunk runtime headlessly: chunk switching, gap
  skipping both directions, identity across chunks, continuity of motion.
- `compare` is the strong one: evaluates chunked timeline vs original recording at the
  same instants and compares whole world state as a position multiset (no id mapping
  needed). Baseline: 165,578 comparisons, worst deviation 44 mm (keyframe lat/lon
  rounding to 1e-7°).
- `chunk` re-run appends: recordings already in the manifest are skipped; older
  recordings slot onto the wall clock wherever they belong. Routes recordings into
  separate timelines by map automatically. Key flags: `--chunk SECONDS` (default 300),
  `--base URL`, `--max-minutes N`, `--no-compress`, `--dry-run`.

## Layout

```
server.js              static file server with range support (Deno); /api/recordings
                       lists data/ and discovers manifest.json timelines under it
tools/chunk.js         CLI: recordings -> chunked timeline + manifest
src/parser/acmi.js     streaming ACMI parser -> packed typed arrays
src/parser/worker.js   fetch/decompress/parse off the main thread
src/replay.js          the recording plus time evaluation and the active set
src/player.js          playback clock
src/scene/*            renderer, world, instanced entities, trails
src/chunk/*            ACMI -> chunked ACMI transcoder, manifest builder, build worker
src/timeline/*         manifest index, chunk store, session
src/ui/*               scrubbers, object list, inspector, build tab
data/                  gitignored; recordings and built timelines live here locally
```

`window.acmi` (end of `src/main.js`) exposes viewer/session/player/etc. for the
console and automated checks.

## Two serving modes

`src/main.js` `listSources()` probes `api/recordings`; failure means the static build
(GitHub Pages — no server, nothing on disk can be listed):

- **Server mode** (`deno task serve`): lists `data/` recordings and any timeline
  manifests found under it.
- **Static mode**: recordings pane is upload/drop-only (the listing div is hidden);
  the timeline tab fetches `HOSTED_BASE/timelines.json` — a plain array of prefix
  names, oldest first, each holding a `manifest.json` — and offers one tile per
  entry, newest week first. Nothing about the bucket's contents is compiled in, so
  publishing a new week needs no redeploy. Keep both paths working when touching
  the loader.

Deployment: GitHub Pages straight from the branch (no build step; `.nojekyll` present;
`data/` is gitignored so it never deploys). Timeline data is hosted on Cloudflare R2,
bucket `sps-contention-syria-modern-e1`, public URL
`https://pub-d3faf58a4f4a438d95669bbdb40b4ed9.r2.dev` (CORS: GET/HEAD from any
origin). Upload with rclone (S3 API, endpoint in `.env.local` — never commit that
file). The client decompresses `.acmi.gz` itself via fflate, so the host only needs
to serve plain bytes; no Content-Encoding or range tricks required for chunks.

## Timelines and the manifest

A timeline stitches many recordings onto one playhead; chunks stream on demand.
Chunks are ordinary `.acmi` files — each repeats the header and opens with a keyframe
restating every live object, so any chunk opens standalone in this viewer or Tacview.
Only the chunker understands the seams.

One `manifest.json` per timeline; all times are absolute Unix seconds taken from each
recording's `RecordingTime` (which is why appending an older recording is a pure
append):

```
world          reference lat/lon plus the shared scene origin
bounds         over every recording, so the world sizes once
maxAlive       peak concurrent objects per kind, for instance capacity
segments       one per source recording: name, wall clock, span
chunks         t0, t1, url, size, object count, activity samples
pilots         callsign -> sorties [t0, t1, id, unit, group, coalition, colour]
base           chunk URL prefix; empty = resolve relative to the manifest's own URL
```

`maxAlive` and `bounds` being timeline-wide is what makes a chunk boundary cost
nothing: GPU buffers are sized once for the busiest moment anywhere and never
reallocated. Object ids are unique across the whole timeline, so selection survives
chunk boundaries (keyed on timeline-wide id, not index).

The **Build a timeline** tab does the chunker's job in the browser via the File
System Access API (Chromium only — Firefox/Safari get a message pointing at the CLI),
running in a worker and writing into a user-picked folder.

## Performance invariants (don't regress these)

- **Seek cost ≈ frame cost, anywhere.** Objects sorted by spawn time, walked with a
  single pointer; a backwards jump rebuilds the active set in one linear pass. Every
  object keeps a sample cursor that steps during playback and falls back to binary
  search on large jumps. Measured: 0.3–0.5 ms per random seek with ~1,700 live,
  ~3 ms CPU/frame. Seeking is path-independent — any route to time t yields identical
  world state.
- **GPU state is a pure function of the playhead.** Rendering reads only evaluated
  per-slot arrays; no incremental scene graph to get out of step.
- **Parsing streams.** The worker pipes HTTP through fflate and a hand-rolled byte
  scanner (no `split()`, no per-line TextDecoder on the hot path); ~40 MB/s of
  decompressed text; a 251 MB-of-text archive never exists as one string. Tracks grow
  as small typed arrays, concatenated into eight big ones (`T X Y Z` float32,
  `H P R` int16 centi-degrees, plus offsets/metadata), transferred to the main thread.
- **Chunk boundary reuses the backwards-seek path**; only per-object colour caches
  rebuild; everything downstream keeps its binding to the same `Replay` object.
  Trails read back into the previous chunk (kept resident for this); if evicted, the
  trail stops at the boundary rather than showing something wrong.
- **Rendering:** four `InstancedMesh` buckets (aircraft, weapons, ground, ships) plus
  one point cloud for shells/flares/chaff/debris; capacities from `maxAlive`;
  logarithmic depth buffer; icons hold a minimum apparent size.
- **Picking is screen-space**, not raycast: every visible object projected, hit radius
  ≥15 px, nearest wins (ties within 3 px go to the front); flares/shells get a tighter
  radius plus a penalty. One projection per active object per frame.
- **Object list:** pooled DOM rows capped at 1000; full filter-and-sort only on filter
  change (~10 ms), cheap presence re-check several times a second (~0.008 ms).
- Trails + altitude curtain live in one `LineSegments` + one `Mesh` with pre-allocated
  vertex budgets, decimated by stride; full rebuild ~0.25 ms for a 600 s trail.

## UX rules that look like bugs but are deliberate

- **The camera belongs to the user.** Only "Frame everything" (`H`), `Z` (zoom to
  selection), and initial load ever change viewing distance or angle. Selecting from
  the object list recentres by pure translation; follow carries the camera per-frame
  with wheel/orbit still live. Releasing a followed unit slides the orbit pivot down
  the view axis to the ground — image doesn't shift a pixel.
- **Left drag pans, right drag orbits** — inverted from the three.js default,
  deliberately (map-like view). Panning while following releases the unit; orbit/zoom
  keep the lock.
- Arrow keys skip units of *playback* time (5 s of watching at any speed); `,`/`.`
  are a fixed recording second.
- A player who died and respawned N times is N rows in the object list — that is what
  the recording says. Clicking a past life seeks to when it appeared.
- Whatever is being watched stays pinned in the object list even when filters would
  drop it; it leaves only when something else (or nothing) is selected.
- Scrubbing into dead air between recordings steps over it in the direction of
  travel. Dragging the overview box only moves the window; the playhead follows once,
  on release — seeking live would fetch every chunk the cursor swept over.
- **Shift belongs to the readout, not the camera.** With a unit selected,
  holding shift and hovering another draws a green tie-line carrying slant
  range, closure (Vc, positive when converging), height split and time to the
  merge; shift-clicking one - in the view or on a present unit's row in the
  object list - pins that readout up. Shift-click is intercepted in the capture phase on
  `window`, ahead of OrbitControls' own canvas listener, so it never selects,
  never moves the camera and never breaks a follow lock. The pin survives chunk
  boundaries by object id, rides in the URL hash (`&rel=`) next to `&sel=`, and
  clears on empty sky, a second shift-click, or any change of selection.
- Weapons are trailed but never get an altitude curtain (dozens of ribbons swallow
  the picture) — unless explicitly selected.
- **Two clocks:** `ReferenceTime` is the mission clock (in DCS usually a fictional
  in-game date — do not convert it to a timezone); `RecordingTime` is the real wall
  clock. Timelines are laid out on `RecordingTime` and show real time (UTC/local
  toggle, offset resolved per instant so DST boundaries stay honest). A single
  recording shows mission time, marked as such, never shifted.

## ACMI format gotchas

- `T=` field layout is chosen by arity: `lon|lat|alt` (3), `lon|lat|alt|U|V` (4–5),
  `lon|lat|alt|roll|pitch|yaw[|U|V|heading]` (6+). Objects mix forms between frames;
  reading a 5-field update as a truncated long form silently turns native map metres
  into a ~-32768 centi-degree pitch.
- `U`/`V` are the recorder's flat-map metres with a map-specific origin — ignored.
  Lat/lon are reprojected onto a sinusoidal projection centred on the recording's
  reference point, and the scene is recentred on the data so float32 keeps centimetre
  precision.
- Use `Yaw`, not `Heading` (they differ by meridian convergence, ~2–3°, the same
  correction our projection introduces).
- Object ids are recycled after removal: a `-id` line retires the record; a later
  update under the same id starts a fresh one.
- Plain text `.acmi`, Tacview's `.zip.acmi`, and gzip are all read directly, streamed,
  never unpacked to disk.

## Testing in a headless browser

Headless Chrome with `--disable-gpu` cannot create a WebGL context, which throws in
the Viewer constructor and kills the whole module (so the loader never populates).
Use `--headless=new --use-angle=swiftshader --enable-unsafe-swiftshader`, plus
`--virtual-time-budget=15000` to let async work settle, and a fresh `--user-data-dir`
per invocation (a shared profile makes concurrent invocations reuse one instance and
screenshot the wrong page).

## Limitations (known, accepted)

- No terrain: the world is a reference grid at sea level; altitudes are MSL.
- No per-airframe 3D models — one generic shape per class, coloured by coalition.
- DCS recordings carry no `Event=` lines, so kills/hits/launches appear only
  implicitly through trails and weapon tracks.

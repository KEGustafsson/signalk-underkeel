# Under-Keel Awareness: development plan

**Signal K plugin `signalk-underkeel` + Freeboard-SK core integration**

Status: design sketch v0.1 · 2026-10-17 · target Freeboard-SK ≥ 3.4 · Signal K Server ≥ 2.x

> Advisory navigation aid. Not ECDIS, not a replacement for official charts or a proper lookout.
> Every UI surface and the README must say so, matching Freeboard's existing S-57 disclaimer.

---

## 1. Goal and one-paragraph pitch

Freeboard draws charts but never asks them anything. `safetyDepth`, `DRVAL1` and `DEPARE`
appear only in `s57Style.ts` for colouring. This project turns the chart into a queryable
hazard model on the Signal K server, and gives Freeboard a native UI for it.

The design treats grounding risk as a **probability** rather than a yes/no answer. It
combines three things:

- **Charted depth and its survey quality.** S-57 `CATZOC` zones of confidence.
- **Real water level.** Baltic sea level moves ±0.5–1 m with weather, with no tides.
- **The boat's own state.** Sea state and GNSS integrity.

The output is a single, explainable number per point, leg and moment:
**P(under-keel clearance < 0)**. The boat also keeps learning, comparing its own soundings
against the chart.

### Design principle (from the earlier discussion)

| Concern                                                                    | Lives in                              | Why                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| What is dangerous (index, risk model, look-ahead, route check)             | **Signal K plugin**                   | Runs with every screen asleep; one source of truth across stations; reaches KIP, phones, N2K/MFD |
| How danger looks (envelope layer, leg colouring, alarm popover, editor UX) | **Freeboard core**                    | Core plotter UX; must feel native in the route editor, not an iframe                             |
| The seam between them                                                      | **Provider-neutral service contract** | Freeboard must not hard-depend on one plugin                                                     |

**Decision (Phase 10): the Freeboard UI ships in the plugin.** The plugin serves its own UI
through the Plotter Extensions API instead of changing Freeboard core:

- a background runtime;
- a status widget;
- a details panel;
- a toolbar button;
- two data overlays, the look-ahead envelope and the route legs.

Freeboard core stays unchanged, and the UI ships and versions with the plugin. Any host that
implements the API can show it.

The cost: the UI runs in iframes, so it cannot colour legs inside Freeboard's route editor
while they are dragged. The alarm popover, Suggest fix and departure-window strip of §5.4 are
not built. §5 remains the design for a later core integration; §4.14 lists what is built.

### Correction to the earlier chat answer

The earlier answer said to raise `notifications.grounding`. In the Signal K spec that path is
the standard **emergency alarm for "we have run aground"**, in the same family as `mob`, `fire`
and `sinking`. It is not a look-ahead warning.

This plan uses a new path, **`notifications.navigation.underKeel`**, which follows the existing
`notifications.navigation.closestApproach` pattern Freeboard already handles in
`notification-manager.ts`. `notifications.grounding` is raised only by the optional
actual-grounding detector (§4.9).

---

## 2. What is novel here

Most plotters, TimeZero included, use a **fixed cone** checked against a **fixed safety
depth**. This design differs in eight ways.

1. **Probabilistic UKC with an explanation for every alarm.** Each warning breaks down its
   terms, for example: _charted 2.4 m (CATZOC C, ±1.1 m) + water level −0.31 m (FMI forecast)
   − draft 1.9 m − wave allowance 0.15 m → μ = 0.04 m, σ = 0.58 m,
   P = 47 %_. The crew can see why it is shouting, which is the cure for alarm
   fatigue.
2. **Time-to-shoal (TTS), the seabed's equivalent of TCPA.** The look-ahead is a predicted
   trajectory fan from a constant-turn-rate model (SOG, COG, ROT). It bends with the turn and
   widens with uncertainty over time. The alarm metric is seconds until risk crosses a
   threshold, which is what a helmsman can act on.
3. **Escape fan.** On every alert the engine also evaluates candidate headings within the
   boat's turn-rate limit, and publishes the one with the greatest time-to-shoal. Freeboard
   draws it as a green "way out" arrow. It is never actuated automatically; the autopilot
   "dodge" mode is offered as a one-tap human action.
4. **Navigation integrity coupled to grounding risk.** If GNSS integrity degrades (high HDOP,
   lost fix, or dead-reckoning divergence, i.e. jamming or spoofing in the Baltic), the
   horizontal uncertainty widens and so does the hazard buffer. The system becomes more
   cautious exactly when position becomes untrustworthy. No consumer plotter links these.
5. **Swept-area awareness, a Finland-specific win.** Finnish fairways are swept to a
   guaranteed depth (`SWPARE`, _haraussyvyys_). Inside a swept area depth uncertainty is
   close to zero; outside, many areas rest on old surveys. The model trusts swept fairways
   and becomes conservative off them, matching how local skippers actually think.
6. **Conservative min-depth pyramid.** The data structure is a hierarchical min-pyramid in
   which each parent cell stores the shallowest depth of its children. Queries over a swept
   polygon cull whole subtrees in O(log n), and refine only where the bound is close to the
   threshold. The same pyramid is served as tiles, so Freeboard can show a UKC heat layer with
   no extra processing.
7. **Living chart.** The boat logs its own soundings (echo sounder and Wi-Fish), reduces them
   to chart datum using the water level at the time, and updates each grid cell's depth
   estimate. Where repeated soundings are shallower than charted, it creates a **Signal K
   note** ("suspected shoal") and optionally exports IHO CSB GeoJSON for contribution to the
   IHO DCDB crowdsourced bathymetry archive.
8. **Silence by place.** A berth the chart draws as land would sound the alarm for as long as the
   boat lies there. The skipper marks the berth, or an area of their own, and the alarm is shown
   without sound while the boat is moored in it.

Planning features follow from the same model.

- **Corridor route check.** The check covers each leg buffered by the cross-track limit plus
  position uncertainty, not just the leg's line, and evaluates it at that leg's estimated
  arrival time against the water-level forecast.
- **Minimal-repair suggestion.** For a failing leg, the system suggests the fewest inserted
  waypoints that clear it. Full auto-routing is signalk-route-planner's, over the planning API
  (§4.11, Planning API v1).
- **Departure window.** The system reports when, over the next 48 h, the whole route clears
  with a chosen probability.

---

## 3. System architecture

```
┌────────────────────────── Signal K Server ───────────────────────────┐
│                                                                       │
│  signalk-charts-provider-simple ──(ENC .000 cells)──┐                 │
│  Traficom ENC / open depth data ────────────────────┤                 │
│                                                       ▼               │
│  ┌──────────────── signalk-underkeel ──────────────────────────────┐  │
│  │ Ingest (gdal3.js, in the index worker) → cells read in place     │  │
│  │ Index builder (worker) → min-depth pyramid + hazard R-tree      │  │
│  │ Water level (FMI / tide provider / manual) ──┐                   │  │
│  │ Vessel model (draft, waves) ─────────────────┤                   │  │
│  │ Integrity monitor (GNSS vs DR) ──────────────┤                   │  │
│  │                                               ▼                   │  │
│  │ Risk engine ── Look-ahead (1 Hz) ──→ deltas + notification       │  │
│  │      │       ── Route check / repair / window (REST)              │  │
│  │      │       ── Living chart (soundings → grid posterior → notes) │  │
│  │      └──── UKC tiles (PMTiles-style pyramid) ──→ data overlay     │  │
│  │ Manifest: plotterExtensions["signalk-underkeel"].services        │  │
│  └──────────────────────────────────────────────────────────────────┘ │
└──────────────┬────────────────────────────────┬──────────────────────┘
       WS deltas│ notifications                  │ REST /plugins/signalk-underkeel/v1
               ▼                                ▼
┌──────────────────────────── Freeboard-SK core ───────────────────────┐
│ NavSafetyService (provider discovery, stream, envelope fetch)        │
│ Envelope layer · hazard markers · escape arrow · UKC heat overlay    │
│ Route editor leg colouring · "Suggest fix" · departure window        │
│ Alarm popover with term breakdown · status bar UKC/TTS readout       │
└───────────────────────────────────────────────────────────────────────┘
```

---

## 4. Signal K plugin: `signalk-underkeel`

### 4.1 Repository layout

```
signalk-underkeel/
├── package.json                  # signalk-node-server-plugin, signalk-category-navigation
├── src/
│   ├── index.ts                  # plugin lifecycle, schema, router registration
│   ├── config.ts                 # JSON schema + defaults
│   ├── ingest/
│   │   ├── enc-wasm.ts           # .000 + updates read in place with gdal3.js
│   │   ├── open-data-reader.ts   # Traficom/SYKE open vector depth (GeoPackage/WFS)
│   │   ├── coverage.ts           # best-scale mosaic: usage band selection, overlaps
│   │   └── datum.ts              # vertical datum per cell (M_VDAT / M_SDAT, VERDAT)
│   ├── spatial/
│   │   ├── pyramid.ts            # min-depth pyramid build + query
│   │   ├── hazards.ts            # flatbush R-tree of point/line hazards
│   │   ├── quality.ts            # CATZOC / M_QUAL / SWPARE → σ_depth, σ_pos
│   │   └── store.ts              # on-disk format, blocks, versioning
│   ├── model/
│   │   ├── vessel.ts             # draft, beam, wave factor
│   │   ├── water-level.ts        # provider interface + FMI + tide + manual
│   │   ├── uncertainty.ts        # σ composition, P(UKC<0)
│   │   └── integrity.ts          # GNSS vs DR divergence → σ_pos inflation
│   ├── engine/
│   │   ├── trajectory.ts         # CTRV fan prediction
│   │   ├── lookahead.ts          # 1 Hz loop, TTS, hysteresis, notifications
│   │   ├── escape.ts             # escape-fan search
│   │   ├── route-check.ts        # corridor check per leg
│   │   ├── route-repair.ts       # Theta* on cost grid, constrained simplify
│   │   ├── departure-window.ts   # sweep departure times vs WL forecast
│   │   ├── mooring.ts            # mooring zones: where an alarm is shown without sound
│   │   └── grounding-detect.ts   # optional: actual grounding → notifications.grounding
│   ├── livechart/
│   │   ├── soundings.ts          # subscribe depth sources, reduce to datum
│   │   ├── posterior.ts          # per-cell Bayesian update
│   │   ├── discrepancy.ts        # suspected-shoal detection → notes resource
│   │   └── csb-export.ts         # IHO CSB GeoJSON
│   ├── api/
│   │   ├── routes.ts             # REST handlers
│   │   ├── tiles.ts              # UKC tile endpoint
│   │   └── manifest.ts           # plotterExtensions resource contribution
│   └── workers/
│       └── build-index.worker.ts
├── __tests__/                    # jest (ts-jest) + fast-check; replay logs
├── fixtures/enc/                 # synthetic cells + one real Finnish cell (licence permitting)
└── docs/
```

**Stack:**

- TypeScript on Node 22+, matching the `signalk-server` engines floor.
- `flatbush` for the static R-tree.
- `@turf/*`, only for buffers and planning-time geometry. The hot path uses its own
  local-tangent-plane math.
- `better-sqlite3` for soundings.
- A child process (`child_process.fork`) for the index build, with `MALLOC_ARENA_MAX=2`
  (`src/foundation/child-process.ts`). Built in a worker thread, the server kept 1.1–1.6 GB
  RSS after a whole 20-cell Waddenzee build, though about 146 MB of its JS data was live:
  glibc's per-thread malloc arenas and gdal3.js's WebAssembly memory are not returned when a
  thread exits, and they are when a process does. The process's old-generation heap is capped
  at a quarter of the RAM (256 MB to 2 GB) with `--max-old-space-size`, and the root threads
  it starts share a second such cap, so the build's old-generation heaps total at most half
  the RAM; the root threads run only above 4 GiB, one per core but one, at most four
  (`defaultThreads`): three saved 18% of the Waddenzee box's build time for about 500 MB more
  peak RSS. These caps bound the V8 heaps, not the process RSS (buffers and typed arrays sit
  outside them). A build whose heap outgrows them, or whose process ends without a reply,
  fails with an error in the status and the previous index stays in use, rather than growing
  the heap until the kernel ends the server. The server's own V8 flags are not passed on, so
  a server started with `--max-old-space-size` no longer lifts the cap. stop() kills the build
  process and the S-57 reader it started (one process group on POSIX).
- GDAL/OGR compiled to WebAssembly (gdal3.js, GDAL 3.8.4, about 40 MB installed), for reading
  S-57. Decision: the plugin reads the cells as delivered, each `.000` with its updates,
  down to three folders deep under the cells directory (an exchange set's `ENC_ROOT` included),
  and six below a folder holding a `CATALOG.031` (Rijkswaterstaat's Inland ENC sets nest
  `ENC_ROOT/1R/7/<cell>/<cell>.000`), and writes
  nothing beside them and no intermediate files; the built index and the cell cache below are
  saved in the plugin's data. GDAL runs only
  in a short-lived child of the index build process (`src/ingest/enc-read-process.ts`): it
  reads each cell once per build and sends its layers as GeoJSON, one message per cell, which
  the build holds in one SharedArrayBuffer per cell that the region threads read without a
  copy. The reader exits before the roots are built, so its 512 MB of WebAssembly memory is
  gone by then and the build's peak RSS is the larger of the two phases, not their sum. The
  cells a build reads are read in at most two such runs: those the survey reads, then those
  reaching roots that are built rather than copied. Whether a saved index still matches is told on
  the main thread without GDAL, by a hash of each cell's files' names, sizes and modification
  times (`CellInfo.files`). The hash covers the base cell and the updates in the folder of its
  resolved path, where GDAL applies them to a linked `.000`, and a build takes it just before
  GDAL opens the cell, so an update added during the read leaves a hash that differs. GDAL
  reports the last update's `DSID_EDTN` once updates are
  applied (0 in NOAA updates), so the edition is read from the base cell's DSID record. The container approach
  it replaces needed `signalk-container` and an export step per cell. The 12
  NOAA cells around Miami (6.8 MB) build in 19 s at leaf zoom 18 on x86; reading US5FL61M
  (1.5 MB) takes 1.6 s of that.
- Decision: the read layers and extents of each S-57 cell are kept between builds in
  `<data dir>/cell-cache` (`src/ingest/cell-cache.ts`), never in the index directory, which a
  commit replaces whole, and never beside the cells. An entry is filed under the cell's resolved
  path, its files' hash above, the plugin's and gdal3.js's versions and the driver options and
  layers read; a cell whose hash differs is read with GDAL again (invariant 3). Entries are
  Brotli-compressed (quality 4; the 20 Waddenzee cells' 281 MB of GeoJSON as 34 MB), written
  once per cell edition through an fsynced rename and carry a SHA-256 of themselves, so a torn
  or damaged entry is read from the cell, not used. The cache keeps at most 512 MB, dropping
  the entries a build does not use, written longest ago first, and writes nothing that would
  leave less than 512 MB free; entries of cells no longer present go when a build opens it.
  With every cell kept no reader process starts: the 10 km Waddenzee box built in 12–15 s
  instead of 30–34 s (x86). Box selection reads each cell's extent from `extents.json` there
  unless its files changed. A build parses each cell's layers once for the survey and keeps
  up to a sixteenth of its heap of parsed cells for the regions, those used next soonest, so a
  cell reaching several roots is not parsed for each.
- Must run on a Raspberry Pi 4 as well as on the Jetson Orin. Budget: index RAM under 150 MB,
  look-ahead CPU under 5 % of one core.

### 4.2 Ingest

**Index box around the vessel (decision, 2026-10-23).** S-57 cells are no longer indexed
whole: the index is built in a box of `boxRadiusKm` (default 10 km, half-width) around the
vessel, and rebuilt as the vessel moves by the same rules as the Traficom WFS box below (more
than half the radius from the centre, or the edge along COG closer than SOG × 1.5 × the last
build time plus the look-ahead's reach and the no-coverage band inside the edge). A whole build
of the 698-cell NOAA US East and Gulf set at z20 ran for over 15 minutes on 4 threads without
finishing; the 10 km box around Bal Harbour reads 21 of the cells and builds in 22 s (x86).
Cells are chosen by their extent, read from the SG2D/SG3D coordinates of the `.000` and its
updates without GDAL (`ingest/enc-bounds.ts`, 3.3 s for the 698 cells, in the build worker); a
cell whose extent
cannot be read is always taken. Tiles are built out to the box grown by `BOX_REACH`, the widest
chart position reach rounded up to 2 km, and a tile crossing the edge of the box or of that
area splits to the leaf zoom, so no coarse tile carries a value past what was read. Every tile
not wholly inside the box keeps its depth and σ but carries `NO_COVERAGE`: a hazard just
outside the box still spreads its graded risk inward (invariant 1), nothing outside reads as
covered, and a footprint within `FLAG_SIGMAS`·σP of the edge reads `NO_COVERAGE` as at any
coverage gap (invariants 3 and 4). Cells are read to `BOX_MARGIN_KM` = 6 km past the box: the
2 km reach, a z14 leaf across the edge (2.4 km) and the widest burn radius (1 km).

The box, the cell stamps it was chosen from and the leaf zoom are saved beside the index
(`box.json`). A start loads the saved index while they match and rebuilds in the saved box
when they do not, also when the saved index cannot be read; it never falls back to a build of
every cell. With no saved box it stays `off` with "waiting for the vessel position to build
the chart box" until the first position. The refresh worker scans the cells directory (`cellsDir`,
the charts provider's store, §4.15) and stamps the
cells off the event loop. A refresh is due, besides the WFS rules, whenever no index of the
service's box is in use; whether the saved index was built in the saved box is read at the
first check, after the start plan has moved a crash-left index back or built one, so a
recovered index is not rebuilt at the berth. A `cellsDir` that exists but holds no S-57 cell
while the index in use or the catalogue saved in `indexDir` holds S-57 cells (`cellsMissing`) is
read as an unmounted drive, whose mount point stays as an empty directory: a start loads the
saved index with the reason "no S-57 cell found in <cellsDir>; using the saved index", as for
a missing directory. A saved index of an older index version, or with a damaged header, is
not loaded so: its depths may be in feet and its overhead objects not held across their water;
the reason names both facts ("the saved index is from an older index version or its header is
damaged, and <cellsDir> not found; mount the charts so it can be rebuilt"), or, with no source
set, asks for a charts provider. A refusal that holds whatever the index's version, advisory
depths whose source is off or an ENC source dropped, is given first and names only that.
Every path that
loads a saved index without a build asks one predicate (`savedMatches` in `index-source.ts`).
A refresh fails and keeps the index in use, also with no index in use
or one of WFS depths alone; with no index in use the failure is the published reason. Taking
the empty directory at face value would replace an index of charted hazards with WFS depths
alone, or drop it. A saved WFS cell whose DSID no longer reads, or that is missing, is left out
of the start plan and downloaded again at the first check; the box start plan leaves that
cell's stamp out of its comparison, so the saved box index, which still holds the cell's
depths, is loaded meanwhile. With the WFS on, its box is the one the ENC cells are built in.
`boxRadiusKm: 0` keeps the whole build (an index built in a box is then rebuilt whole); a radius
between 0 and 2 km is raised to 2.

**Box refresh copies unchanged tiles (decision, 2026-10-27).** A z10 root is 23 km across at
53° N, wider than a 10 km box, so copying whole roots as the whole-set refresh does would copy
none. `evaluate` reads the box only in its tests of each tile against the box and its build
area, and every tile under a tile wholly inside the box (by 1 m), or wholly in the build area
with no ground in the box, takes them the same way (`boxState`). A box build therefore
records, for each tile from z10 to z15 in either state, a SHA-256 of that state and the items
the tile is evaluated from, in order: each item's cell by content (`sourceIdentity`: an S-57
cell's name and files' hash, a directory's layer bytes), its index among the cell's features
and its inherited `full` flag (`tiles.json`, with the box, each cell's identity, the plugin
version, `PYRAMID_VERSION` and a SHA-256 of `pyramid.bin`). The next box build copies a tile's
saved subtree when the tile is in the same state in both boxes and its digest matches, and a
whole root when it is in the same state in both and the same cells by identity, in the same
order, reach it; copied cell references are moved to the new catalogue by identity. The
digest covers every input of the subtree, the parents' pruning included, so a changed cell or
one only one build read is built again. A copied node's float32 columns are what the build
stored; parents take maxima and minima of them, which commute with that rounding, so the
result is byte-identical to a fresh build: a property test over random moves, resizes, a cell
missing from the saved build and a changed cell, and five moves of the 10 km Waddenzee box
(pyramid, hazards, cells and reach files). Nothing is copied with another leaf zoom, stamp or
pyramid, or with no readable `tiles.json`. On the Waddenzee box (x86, warm cell cache, one
thread) a 5 km move east copied 66 % of the nodes and built in 6.9–7.2 s instead of
11.6–11.7 s; 8 km east 54 %, 6.4–6.9 s instead of 10.4–11.6 s; 5 km north 43 %, 9.1–9.5 s
instead of 13.3–13.6 s; 8 km south 42 %, 8.1–9.2 s instead of 11.5–12.5 s. Parsing the cells
and preparing their items stays: the digests need the items. No root lies inside a 10 km
box; one can lie inside a box whose radius exceeds half a root's width (12 km at 53° N), as
the cap allows at speed.

**Box size and rebuild status (2026-10-27).** A box must hold SOG × 1.5 × the build time plus
the look-ahead's reach and the 2.36 km band; the build time is the last measured one grown by
((R + 2 km) / (R_measured + 2 km))², never shortened (`box-sizing.ts`). A box too small for
the speed is due at once, rebuilt at the smallest 0.5 km step holding 1.25 × SOG, between
`boxRadiusKm` and `boxMaxRadiusKm` (0: 10 km × √(build heap / 256 MB), at most 50 km; WFS 25
km); it is kept while the speed needs over 70 % of it. Under this growth law a 10 km box
rarely grows: past the radius where 1.5 × SOG × build time is half the box, a larger box adds
less reach than its longer build costs, and the status says no size keeps up. A heap-limit
failure of a grown box lowers the cap by a quarter for the run. No coverage at or past the box
edge keeps its state (`warn`, with sound) and its reason gains the box's part ("outside the
chart box, the box is rebuilding around the vessel"); route legs left `unverified` by no
coverage past the box get a `reason`. The build process posts its phase and counts over IPC
(at most every 2 s), shown in `/status` `chartBox.rebuild` and the status line.

**Sources, in priority order:**

1. **S-57 ENC cells.** Either reuse the `.000` files the user already gave to
   `signalk-charts-provider-simple` (read-only access to its data directory, configured
   path), or point to a folder. Traficom distributes quality-assured S-57 ENCs for Finnish
   waters through its download service.
2. **National vector depth data.** Implemented for Traficom's INSPIRE WFS
   (`DepthArea_A`, `DredgedArea_A`, `Sounding_P`), off by default. Its licence allows
   non-navigational use only, and it has no land, rocks, wrecks, obstructions or `M_QUAL`.
   Decision (safety invariants 3 and 4): the plugin downloads a box of configurable radius
   (default 10 km) around the vessel and a new one once the vessel is more than half the radius
   from its centre, or once the distance to the box edge along COG is under SOG × 1.5 × the
   last download-and-build time plus the look-ahead's reach (the last time is saved with the
   box; 10 minutes until one is measured) and the band inside the edge where a footprint reads
   no coverage: the widest position buffer and chart reach (500 m + 1860 m), as the block
   keeper keeps. A tile across the edge carries `NO_COVERAGE` and keeps its survey σ, so its
   flag reaches 2σ (1 km in CATZOC D) past the footprint's buffer; without the band a vessel
   in CATZOC C or D water read no coverage for the last 0.5–1.5 km before each handover. A box
   too small to hold the band can at best be kept around the vessel, so the band counts only
   up to half the radius (the look-ahead's reach counts in full); past that the half-radius
   rule decides, and a drifting vessel does not rebuild a 2 km box every minute. Checks run
   every 10 s, at most once a minute and 5 minutes after a failed download or handover; a box
   whose index could not be put in use stays due. The new box is
   centred SOG × the last time ahead along COG, at most 0.8 × the radius, so the vessel is near
   its centre when it is handed over; at
   25 kn with 10-minute rebuilds the half-radius rule alone handed a box over with the vessel
   5.4 km past the old box's edge. A box centred ahead covers less water astern, which route
   checks of legs behind the vessel see as uncovered (`unverified`, invariant 4). A child
   process downloads the box, parses, clips and writes the cell (each layer and then the folder
   fsynced before it is swapped in, the old cell moved back if the swap fails, so a power cut
   leaves the old cell, the new one or none, never a torn layer), rebuilds the index and stages
   it; the main thread moves it into place and swaps in the index the process posts, so the
   handover reads nothing
   back from disk (the read-back held the event loop 52–61 ms at z20 with two Nauvo cells and
   258–292 ms with 32; the handover now 21–23 and 68–97 ms, on x86). The rebuild
   builds only the z10 roots that the WFS cell reaches in the saved index or now, and copies
   the others from the saved index (§4.3). Each layer's count comes from a `resultType=hits`
   request; its pages are sorted by `IDENTIFIER` and read up to 4 at a time across the three layers,
   since the server sends one response at about 1 MB/s (a 25 km box at Nauvo: 30 s instead of 82 s).
   A count over 50 000 is refused before any page. The pages of a layer are joined, each page after
   the first overlapping the one before it, and held to the count the server reports for it, so a
   change of the layer during the download fails it rather than lose a feature (2026-12-10; the
   reported count and the sort value 2026-12-11; the checks are documented at `fetchLayer` and
   `eachPage` in `ingest/wfs-pages.ts`). From a server that sends two or more features to a page
   that asks for them, and with no two features of a layer at one sort value, every feature the
   layer held throughout the download at one sort value is then in it once, or the download fails.
   The layers read meet the second condition: each is sorted by an identifier that is each feature's
   own (`IDENTIFIER`, or the id or fairway number an FTIA layer is sorted by). A feature added,
   removed or moved to another sort value during the download may or may not be in it, as in a
   download just before or after the change: WFS 2.0 gives no snapshot or revision to hold the
   requests to. Before 2026-12-10 a feature added before a page already read could push the last one
   out of the download while the pages still made the count; a layer read page by page, as it is
   without a count from hits, ended once the features read made a count a page reported, dropping
   any feature past it, and a feature removed before a page already read could let the next page
   skip one. Such a failure is an error, not a refusal (a feature on two pages was a refusal before
   2026-12-11), since the cause is not certain: a server that ignores startIndex or pages wrongly,
   or a change of the layer, which a later try can get past. From a server that sends one feature to
   a page that asks for more, a layer of two or more features cannot be read this way, since each
   page after the first has room only for the feature it repeats: its download fails, where before
   it was read, while a layer of one feature is still read. A layer's page requests stay within 8
   plus one for every 50 features read (2026-12-11), so a read from a server that sends a few
   features a page fails within about 10 requests, unless the layer ends before, instead of taking
   about a request a feature; one that sends more than 50 a page is read whole. The survey's paging
   is the same function (`eachPage`). Each page is read as a stream: more than 64 MB, or 30 s
   without a byte, fails the download, which then waits 5 minutes as after any failure, and the
   previous index stays. The living chart is
   moved onto the new index in slices of 1 000 cells, each its own turn of the event loop, and
   the index is swapped in during the turn that finishes the move, so no query sees the new
   index without the living chart's adjustments (invariant 5). When only the WFS cell differs
   from the index in use, only the living-chart cells within 1 km and one cell of the old or
   new box are re-judged: the chart prior of any other cell reads the same tiles in both; a
   property test checks that this equals re-judging every cell. The box is one cell
   named as usage band 1 but ranked below every band, so every ENC cell, a band-1 overview
   included, wins where both cover (advisory rank, below). Water no depth area reaches is
   land, however narrow (§4.3, the shore of a cell that charts no land). Survey quality is an assumed CATZOC (configurable, default B). Every tile from the cell
   carries `NOT_FOR_NAVIGATION`: the look-ahead is never `normal` there (at most `alert`, with
   the licence notice), route legs are never `ok`, and the overlay never draws `clear`.
3. **Unsurveyed-waterway depth data.** For example, SYKE lake and coastal data, explicitly
   _not for navigation_. Ingest it as **CATZOC U** with large σ, so it can only add caution,
   never confidence.
4. **Crowdsourced depth cells** (proposal, not implemented). IHO CSB soundings aggregated by a
   publisher into Web Mercator cells with counts, dates and σ
   (`schemas/navigation-safety/csb-cell.json`, `docs/rfcs/crowdsourced-depth-cells.md`). A cell
   is used only with `reduction` other than `none`, `nPlatforms ≥ 2` and `nDays ≥ 2`; a set
   whose `verdat` does not map to the water-level source is rejected with a reason on
   `/status`. A used cell sets the leaf to `min(current dMin, dShoal)` (flag `CSB_ADJUSTED`),
   never raises it, and never adds coverage.
5. **Open Data Charts** (decision, 2026-11-26). Vector charts that
   [open-data-charts](https://github.com/dirkwa/open-data-charts) builds from open data (national
   surveys and depth models, EMODnet, OpenStreetMap) for waters without free official ENC, as one
   MBTiles of S-57 layers per z9 tile, not for navigation. signalk-charts-provider-simple
   downloads them as chart sets and offers their tiles in-process through its `chartTiles`
   PropertyValue, whose `charts()` (2.26 and later) marks the charts put together from an Open
   Data Charts set and lists the z9 tiles each fills (`coverage`); a secured server needs no
   token. Off by default, as the Traficom WFS (decision, 2026-11-29): the charts are not for
   navigation, so they are read only once the user turns them on. With no ENC source chosen and the WFS off, the box around the vessel is built from these charts alone, as in waters with no free official ENC. For each box (the WFS
   box or the ENC box; none for a whole build) the main thread reads the z15 tiles of those
   charts that meet the box inside their coverage, about 700 for a 10 km box at 50° N, yielding
   every 32, and stages them in one file; the box's child process decodes them (Mapbox Vector
   Tile 2.1, `ingest/mvt-decode.ts`), cuts each tile's features to the tile so its buffer is read
   once (its lines and areas 10⁻⁶° past it, so the depth areas of two tiles overlap along the
   edge they share instead of meeting on it: met exactly, the edge fell nanometres from the
   index's own tile edge in Web Mercator, and the leaves beside it read the sliver between as
   open water's shore, so as land), and writes them as one cell directory, `OD1ODC01`, in the layer layout of the WFS cell
   (`ingest/odc.ts`). Its dredged and swept areas with a stated depth are read as dredged areas, by their S-57 class and depth alone, in any country's charts (decision, 2026-12-02, replacing the list of fairway authorities of 2026-12-01; `readAsDredged`): an area the charts class as dredged (DRGARE) or swept (SWPARE) with a depth (DRVAL1 > 0) is maintained or swept to it, as an ECDIS reads it on an ENC, so it is written as a dredged area, which the depth area under it gives way to, and a channel swept to 3.2 m through a 0 m area reads 3.2 m and `DREDGED`. The earlier rule read only the FTIA's fairways so (`FAIRWAY_AUTHORITIES`, by the source each area's LNAM names): a rule kept to a list of authorities works in the countries listed and nowhere else, while the charts' own classes are the same in Germany, Sweden or any other waters Open Data Charts cover. Who published the data is not what decides; the data is no surer for its publisher's name, and the user chooses to plan on the charts at all, at an assumed survey quality (`catzoc`). In the Turku archipelago every dredged or swept area the charts carry is one of the FTIA's fairways (168 in the 30 km box, each with a depth and a name), so the routes there are unchanged. It is not written as a swept area, so it keeps the cell's assumed CATZOC and not a sweep's σ: its depth may be below another reference level than the cell's, which states none. An area with no depth states no guarantee and stays a plain depth area. In the Turku archipelago the plain reading left GK Port–Stenskär with no way to its quay. The charts carried no navigation lines then, and a planner threads a swept fairway a few tens of metres wide only along one (the planner's fairway stage), so the cell carries the centre lines of its dredged and swept areas (from 2026-12-03 only of those no navigation line of the charts runs through, §4.11) as a `RECTRC` layer, one way and with no design draft, marked derived in `INFORM` (`ingest/fairway-centre.ts`): the areas are joined on a grid of 8 m squares (any square an area touches), thinned to lines one square wide, traced into lines meeting at shared junction points, the branches shorter than the water is wide at their junction pruned, and each point moved onto the middle of the water across it where that is at most 60 m to each side. They are a preference, never a depth: every leg along them is checked. In the Turku archipelago they lie within a metre of the FTIA's own navigation lines through the 22.6 m wide Haverö–Högen strait, and add about 3 s to writing a 30 km planning box's cell. Which of them are read as dredged is a setting (`dredgedAreas`): every one with a stated depth, the default, or none, where they only add caution (the shallowest depth wins), never displace another depth area and carry no σ of a sweep. The fairways read as dredged have their gaps bridged as the WFS cell's are (`ingest/odc-gaps.ts`, decision 2026-12-01): where the charts carry no navigation line through a fairway (one they carry bridges its gaps itself, §4.11), and two dead ends of the derived centre lines lie at most 150 m apart, each in an area of the same fairway, as the charts name it (OBJNAM; unnamed areas are never bridged), on the same reference level (the one INFORM states, else the cell's own), with no swept area anywhere between them (the straight way across, cut at every area edge, has no stretch in an area but those at its ends), a line is drawn across, the last 60 m of each, and `fairwayGaps` makes the strip along it (`FAIRWAYGAP`, at most 10 m each side, at the shallower swept depth either side), as for the WFS cell. Unlike the WFS cell's, where the FTIA's line states the gap's depth, the depth is inferred from the same fairway's sweeps on both sides. At Lillholmen, Pargas (boat route 3530, 2.7 m) this gives the one strip the WFS cell has, and Parainen–Nauvo plans the same on both: shortest 12.88 nm, every point within 10 m of the WFS route; with lines 13.05 nm against 13.11 nm, apart only where the boat route meets the Airisto fairway, whose junction the FTIA draws 600 m south of the areas' meeting. The cell's areas meet with hairlines between them (decision, 2026-12-02): each z15 tile's areas are simplified on the tile's 4096-unit grid apart, and a depth area cut along a fairway lies up to a few grid steps from the fairway's own outline. Read as the shore rule reads the WFS cell, within SEAM_TOLERANCE (0.5 Mercator metres), a sliver under 0.2 m wide in the swept fairway into Stenskär made a 5 m tile of land and closed it. The cell states a seam of its own in its DSID (`UK_SEAM`), five steps of the coarsest grid its tiles are drawn on (a tile's width over its layers' extent: 1.49 Mercator metres for z15 tiles of 4096 units; `SEAM_STEPS`, `FeatureBase.seam`), read where the area cover and the shore rule follow a gap across (`foundation/area-cover.ts`, `spatial/shore.ts`, `foundation/area-seam.ts`; decision 2026-12-02): each area carries its own cell's seam (`CoverAreas.seamOf`; SEAM_TOLERANCE for a cell that states none), and a gap beside an area's edge is a seam where the edge's outward normal, measured from the edge itself, enters an area within the seam of the edge's area or of the area entered (`seamOpenAt`), so a thin area within the seam closes it, an Open Data Charts cell's seam never closes a gap between two ENC areas, and no gap wider than its bounding areas' seam is closed. Where three areas meet with a hairline between each two, the normal from one runs along the hairline between the other two: the line a seam out crosses that hairline, and the stretch of it in no area, between where it leaves one area and enters another, closes when it is no longer than the seam of either (`crossSection`): never shorter than the hairline is wide, so a hairline closes only where it is crossed within a seam. A gap is entered only where the normal passes into an area, not where it touches a vertex, and the edge's own side takes the widest seam of the areas just inside it, so a coincident copy of a boundary reads it alike whichever comes first. The edge is cut where the answer can change (`seamCuts`: the band's vertices, its lines at each seam's distance, crossings of areas of different seams) and read at each piece's middle; cells that state no seam keep the SEAM_TOLERANCE rule. The charts draw their land (LNDARE), so a gap that narrow is no skerry; an ENC or the Traficom WFS cell, whose land is what its depth areas leave open, states no seam and keeps the SEAM_TOLERANCE rule (§4.4): the line 0.5 Mercator metres out from an edge must lie in an area. With it the Freeboard routes of the Turku archipelago plan alike on the Traficom WFS with the FTIA's lines and on the charts alone: shortest and fairway routes within 0.03 nm, but for GK Port–Stenskär's shortest, which the planner's harbour stage hands over differently (planner). How the cell is written from the tiles is versioned (`ODC_READING`, recorded with the box and in a planning index's stamp): a box or planning index built with an earlier reading is built again from the same charts rather than read back. Past a chart's coverage Charts Provider answers a missing tile from its
   nearest ancestor, a smaller-scale overview re-sliced to the tile asked for, so only covered
   tiles of charts that state a maxzoom of 15 or more are read. A tile inside a chart's bounds that its store lacks or holds blank
   is answered the same way, and Charts Provider 2.30 (`readLocalTile`) marks neither, so such a
   re-sliced tile reads as the chart's own (noted 2026-12-07; telling them apart needs a read of
   stored tiles alone from the provider). Reading 9 (decision 2026-12-07): an object the charts
   write as several S-57 records (another RCID, the same LNAM, attributes and geometry; the FTIA's
   leading line 3473 as RCID 28614 and 28615) is written once (`ingest/repeats.ts`): 492 of 14 007
   features of the Helsinki box and 463 of 43 728 of the Turku box were such repeats, among them
   307 and 302 of the rule features, each drawn twice for a planner and checked twice. Two
   records compare their attributes in key order, whatever order each tile lists its tags in
   (2026-12-08). This does not raise `ODC_READING`: the 1 739 tiles of the Turku archipelago
   box 22.0–22.4° E, 60.1–60.35° N (`Saaristomeri.mbtiles`) write 24 920 features at reading 9,
   and no two of a layer are equal once their keys are sorted, so the cell of those tiles is
   unchanged; a copy left in another box's cell is an exact copy of an object kept, one more
   planner leg and rule lookup, and changes no depth, clearance or rule. A record is compared
   only with records of its layer and identity that start at its first position (2026-12-08):
   one bucket per depth made soundings without an LNAM quadratic, 3.5 s for 25 000 and 14.5 s
   for 50 000 on the Jetson, now 0.46 s for 125 000. A MultiPoint is checked point by point, so a
   sounding group cut to [p, q] by one tile and to [q] by the tile beside it keeps q once,
   whichever tiles are read. Neither raises `ODC_READING`: the Turku box above writes the same
   25 278 features with either, and holds no MultiPoint. A tile of
   MVT version 1 (whose ring winding the decoder does not read), on fewer than 1024 units (a
   seam of about 6 Mercator metres or more at z15) or whose polygon begins with an interior ring is
   refused, as is one that unzips to more than 16 MiB. From z15 a unit
   holds every feature it draws deeper and drops no polygon as tiny. The cell is named as band 1 and
   ranked with the WFS cell below every band, so every ENC cell wins where both cover; its coverage is the tiles read; its survey quality an
   assumed CATZOC (configurable, default C, since the charts mix surveys with 100 m depth
   models); it states no datum, so it is read on an unknown datum (§4.5). It carries
   `UK_SOURCE = open-data-charts`, so every tile from it carries `NOT_FOR_NAVIGATION` as the WFS
   cell's do: the look-ahead is never `normal` there (at most `alert`, with the Open Data Charts
   notice), route legs are never `ok`, and the overlay never draws `clear`. The box records the
   charts it was built with (their ids, coverage and revision, which Charts Provider 2.27 and later gives from the chart file's size and time; without one they are read again after 7 days) and the quality assumed, and is built again
   when either changes, as when a set is downloaded or removed; a torn or missing saved cell is
   read again from the tiles at the first check, as the WFS cell is downloaded again. A tile
   read that fails or takes over 10 s, staging past 5 minutes, or a cell the build process
   cannot write never holds up the ENC and WFS depths: the box is built without the charts, the
   error logged and shown in the box's status line (plugin status, `/status`), and they are
   read again 5 minutes after that box is handed over, 10, 20 and up to 60 after further
   failures in a row; a clean read resets the wait. A tile that does not decode is left out
   with no coverage, the rest of the cell read, and the status says so. While the charts cannot
   be known (Charts Provider not started yet, or its list unreadable) the box stays as it is;
   only an offer listing none meeting the box counts as the charts removed. Each build stages its
   tiles in a file of its own, so an aborted build's cleanup cannot remove the next one's;
   another process's staging files are removed only once it no longer runs. A saved index
   holding their depths while the source is off is not used, as for the WFS. Planning boxes do
   not read them yet.

**S-57 object classes used:**

| Class                         | Attributes                             | Role                                                                            |
| ----------------------------- | -------------------------------------- | ------------------------------------------------------------------------------- |
| `DEPARE`                      | `DRVAL1`, `DRVAL2`                     | depth areas; rasterise with **`DRVAL1`** (shallow bound), which is conservative |
| `DRGARE`                      | `DRVAL1`                               | dredged areas                                                                   |
| `SWPARE`                      | `DRVAL1`                               | swept depth; **guaranteed minimum**, σ_depth ≈ 0.1 m                            |
| `SOUNDG`                      | 3D multipoint                          | spot depths; graded by the survey's σP (burned only in unassessed water)        |
| `UWTROC`, `WRECKS`, `OBSTRN`  | `VALSOU`, `WATLEV`, `EXPSOU`, `QUASOU` | point hazards → R-tree, buffered                                                |
| `LNDARE`, `COALNE`, `SLCONS`  | —                                      | depth −∞ (hard obstacles)                                                       |
| `PONTON`, `FLODOC`, `HULKES`  | —                                      | depth −∞ (hard obstacles)                                                       |
| `UNSARE`                      | —                                      | no depth: `NO_COVERAGE`, so legs are _unverified_ and look-ahead never _normal_ |
| `M_QUAL`                      | `CATZOC`, `POSACC`, `SOUACC`           | survey quality zones                                                            |
| `M_COVR`                      | `CATCOV`                               | coverage; no coverage means _unverified_, not _safe_                            |
| DSID / `M_SDAT`, `M_VDAT`     | sounding / vertical datum              | water-level reduction (§4.5); `DSPM_CSCL` compilation scale (§4.4)              |
| Edge, nodes (GDAL primitives) | `QUAPOS`, `POSACC`                     | spatial records not surveyed: the drawing they bound widens to 4× its σ (§4.3)  |

**Decision (a stated depth beats an assumed one, 2027-01-01, invariant 1, issue #141).** A rock,
wreck or obstruction whose `VALSOU` the cell leaves out is land where its `WATLEV` says it dries
(1, 2, 4, 6) and is read at 0 m otherwise. That 0 m is this plugin's assumption, not the chart's, so
an object always under water (`WATLEV` 3) keeps it marked (`DepthFeature.assumed`). Where an
official cell's own dredged areas cover a leaf, such an object charted as a line or an area gives
way to the dredged depth, and the leaf carries `DEPTH_UNKNOWN` (`spatial/give-way.ts`, `asStated`):
a route leg there is `unverified` with its reason, never `ok`, and the look-ahead at least `alert`.
NOAA's US5DETFD charts two exposed pipelines without a depth from bank to bank of the Detroit
River's Fighting Island Channel, dredged to 8.6 m for ships; at 0 m they failed every route down
the river and sounded the alarm in mid-channel. All else stays at 0 m: a point, which a boat can go
round; an object outside dredged water; and one on a source not for navigation, where every leg is
`unverified` already and only `fail` sets a danger apart. Reading every such object as unverified
was weighed and dropped: the river's harbour cells chart 678, 17 of them in dredged water. The IHO's
own rule (S-101 DCEG 30.1, `defaultClearanceDepth`) gives these lines 0.1 m, which keeps the
channel closed. The flag does not stop the survey shadow (§4.3): a survey still places the water.

**Coverage mosaic.** For every location, use the cell from the **largest-scale usage band**
that covers it. Where bands overlap, the larger scale wins, and the smaller scale is used only
to fill gaps. A cell's band is the third character of its name, else its `DSID_INTU`, else its
`DSPM_CSCL` by the IHO S-65 ranges (berthing above 1:4 000, harbour to 1:22 000, approach to
1:90 000, coastal to 1:350 000, general to 1:1 500 000, overview beyond). Inland ENC cells
carry navigational purpose 7 in both, outside 1–6; Rijkswaterstaat's, at 1:2 000, are
berthing. A cell with none of the three is rejected (issue #50).

**Overlays (decision, 2027-01-01, issue #141).** A cell without `M_COVR` is refused, and with it the
build, since it would be listed while charting nothing. The USACE's `3UABUOYS`, 11 752 buoys drawn
over other cells from the Gulf to the Great Lakes, has none to give: its header states no meta
objects (`DSSI_NOMR` 0), and nothing in it is read. Such a cell is listed marked
(`CellInfo.overlay`), so the next start finds the cells it built from, and named in `GET /status` and
the setup check. It has no reach, and its datum relates no water level (VERDAT 12 beside NOAA's 25
would leave the charts on no one datum). A cell that charts anything without coverage, or whose
header states meta objects it does not hold, as one cut short does, is refused as before: left out,
it could hide a rock.

**Units (decision, 2026-12-07, invariant 1).** A cell's depths and heights are read in the units
its DSID states (`DSPM_DUNI`, `DSPM_HUNI`; absent, metres) and converted to metres before any
feature is parsed (`ingest/cell-reader.ts`): depths (`DRVAL1`, `DRVAL2`, `VALSOU`, `DEPTH`,
`VALDCO` and a sounding's third coordinate) in feet (3) or fathoms and fractions (4), heights
(`VERCLR`, `VERCCL`, `VERCSA`, `VERCOP`, `HEIGHT`, `ELEVAT`) in feet (2). A cell in fathoms and
feet (DUNI 2), or in units S-57 does not list, is refused with the reason: read as fathoms such a
value can be deeper than charted. `SOUACC`, in depth units too, is converted from fathoms and
left as given in feet, where read as metres it is wider than stated. A cell with an `M_UNIT`
area whose `DUNITS` or `HUNITS` differ from the DSID's is refused with the reason: the
cell-wide conversion would read that area in the wrong units. A saved index of an older
version is not reused by a build (`build-reuse.ts`), so cells saved before the conversion are
read again. An ENC
states metres; the cells directory takes any S-57 file, and before, a cell in feet read 3.3
times too deep and its bridges 3.3 times too high.

**Advisory rank (decision, 2026-11-27, invariant 1).** Precedence is decided by rank, not band:
an ENC cell ranks by its band, an advisory cell (the Traficom WFS, Open Data Charts) below
every band. Where any ENC cell covers a tile, band-1 overview cells included, the advisory
cells drop out as a smaller scale does, and the tile carries no `NOT_FOR_NAVIGATION`. Where
only advisory cells cover, they share the lowest rank: all of them count and the shallowest
depth wins. Cell names, `CellInfo.band` and the 1–6 check stay as they are.

**S-101 cells (decision, 2026-12-24, issue #134).** S-101 cells are read beside S-57 cells
(`ingest/s101-cell.ts`, the feature types in `ingest/s101-classes.ts`): a `.000` base cell named
`101` plus a producer code and longer than an S-57 name, its updates beside it, read with
`@dirkwa/s-100` and handed to the cell reader as the S-57 layers it parses. Each feature type the
index or the rule checks use is read under its S-57 object class, the alias the IHO S-101 Feature
Catalogue (Edition 2.1.0) gives it, with its attributes under their S-57 acronyms (`DRVAL1`,
`DRVAL2`, `VALSOU`, `WATLEV`, `CATZOC`, `POSACC`, `SOUACC`, `VERDAT`, `RESTRN`, `ORIENT`, `TRAFIC`,
`VERCLR`, `VERCCL`, `VERCOP`, `VERCSA`, `OBJNAM`). A bridge's clearances are on its spans
(`SpanFixed`, `SpanOpening`), which are read as `BRIDGE`; a `Bridge` with geometry of its own and no
span with geometry associated with it is a `BRIDGE` with no clearance, so a leg under it is
`unverified`. `FoulGround` is `OBSTRN` at its `valueOfSounding`, at 0 m without one, and
`HighConfidenceDepthArea` (`SweptArea` in edition 2.0) is `SWPARE` at its `depthRangeMinimumValue`.
A clearance's `VERDAT` is the datum stated with it, or in edition 2.0 on the feature.
`DataCoverage` is `M_COVR`,
`QualityOfBathymetricData` `M_QUAL` (unassessed data reads as CATZOC 6 whatever zone it states; of
several zones of confidence, each for its dates, the worst category and the largest `POSACC` and
`SOUACC` hold, stated in the zones or in the `SpatialQuality` record the area refers to, and one
without a category is CATZOC 6; a vertical uncertainty's variable factor times the depth adds to
`SOUACC`), and `SoundingDatum` and
`VerticalDatumOfData` are `M_SDAT` and `M_VDAT`: the datum most of them state is the cell's, and an
area on another is a datum area, as in S-57. A spatial record whose `SpatialQuality` states a
horizontal measurement quality or an uncertainty is in the `QUAPOS` layer with `QUAPOS` and
`POSACC`. S-101 states depths and heights in metres. A cell's band comes from the smallest optimum
display scale of its data coverage by the IHO ranges above; that scale is its compilation scale. An
Open Data Charts cell (producer code `ODCX`) is advisory, as the Open Data Charts S-57 cell is, and
has no compilation scale; any other S-101 cell is an ENC cell and ranks by its band. Charts Provider
offers its S-101 cells as the `chartsProviderS100` PropertyValue (2.37.0 or later); they are read
while it is the chart source, Open Data Charts cells among them only with Open Data Charts depths
on, and a change of them restarts the plugin as a change of the ENC store does. A cell both in the
store and offered is read once, the newer edition or update. An offered cell's catalogue entry says
so (`offered`), so the missing-store guard asks the store only for the cells read from it, and while
the index in use holds cells read from the store, offered cells never stand in for it. A build
settles on its S-101 cells once, at its start (`spatial/build-inputs.ts`): each cell and the other
copies of it are read while their files hold still, the newest copy by the bytes read is kept, and
the box is recorded with that read, so every phase parses the same generation. A box build reads
only the cells that reach its box; the others are stamped. The build is handed over only while none
of those copies changed since; otherwise it is built again, up to three times. A planning box is
read back later only while its committed box records the cells as they are now. A cell that cannot
be read fails the build with its file named, as an S-57 cell does. `@dirkwa/s-100` 1.7 declares
Node 22.18 or newer, and it is an ES module that `require()` loads; on an older Node S-101 cells
are left out, with the reason, and S-57 cells are read as before.

**S-102 depth grids (decision, 2026-12-20, issue #130; not implemented).** Charts Provider lists
an S-100 exchange set's S-102 datasets as a chart of type `S-102` (`<identifier>-s102`, its files
listed at `<url>/datasets`), and `@dirkwa/s-100` reads one (`readS102`: grids of depth and
uncertainty, NaN where a node has none, and the dataset's vertical datum). Open Data Charts' index
of 2026-12-14 has S-102 for 3,046 of its 3,754 units, none in Finland (finland-south, -central
and -north: 0 of 260), and gives 2,490 of them the quality `model`. The datasets read (units
z9-281-150, Stockholm, and z9-459-318, Tasmania) state no uncertainty: `verticalUncertainty` and
`horizontalPositionUncertainty` are −1 and every node's uncertainty is the fill value. They carry
no quality coverage (`QualityOfBathymetryCoverage`), their node spacing is 28–55 m in the
overview dataset and 11–14 m in the detail ones, and their vertical datum is 44 or 23 (LAT).
When grids are read:

- A node only adds caution. A tile reads the least of the nodes in it and its S-57 features, so
  `minDepthOver` is never deeper than any node it keeps, nor than any S-57 feature that still
  bounds the tile: every one but a depth area its own cell's dredged areas cover (§4.11, Swept
  fairways). A grid may read deeper than a depth area only where it states a vertical uncertainty
  and its quality coverage names a survey, and that takes its own decision against invariant 1
  first. None of the datasets read qualifies.
- Nodes give way to swept and dredged areas, as a cell's own depth area gives way to its dredged
  areas (`spatial/give-way.ts`). Otherwise a 55 m node of a depth model across a 30 m fairway reads
  the bank into the fairway and closes it. Soundings, rocks, wrecks, obstructions and land stay.
- A node with no stated uncertainty takes the depth σ and position σ of the assumed survey
  quality (`catzoc`), never less than its tile's own.
- A grid is used only over cells on its vertical datum, as an S-104 level is (§4.5); elsewhere it
  is not used, and the status names the datum.
- An Open Data Charts grid is advisory: where an ENC cell covers a tile it drops out, as the
  advisory cells do (advisory rank above).
- Node count against the §6 budgets is measured before the build reads grids: the Tasmania
  overview dataset holds 1.5 million nodes.

Implementation waits until a grid states its uncertainty, or S-102 covers the waters underkeel
is tested in.

**Output:** the index (§4.3), plus `cells.json` recording edition, update number, issue date,
datum and the cell's files' hash. The chart edition is stamped onto every route-check result, so
the user can see what data a result was based on.

### 4.3 Index: min-depth pyramid and hazard tree

**Grid.** Web Mercator tile pyramid; each node is one tile. The default range is z10 to z20
(a z20 tile is about 19 m on a side at 60°N). The pyramid is a sparse quadtree: a tile is
subdivided only where a boundary inside it could change a child's value, so open water and
large uniform areas stay at coarse zooms. Each node stores the following.

```ts
interface Cell {
  dMin: number; // conservative charted depth (m below chart datum), -Inf = land
  sigmaD: number; // 1σ depth uncertainty from CATZOC/SOUACC (m)
  sigmaP: number; // 1σ horizontal uncertainty of the source (m) from CATZOC/POSACC
  surveySigmaP: number; // widest σP of the assessed quality zones reaching it (chart position)
  topoSigmaP: number; // widest σ of its land and shoreline objects' own positions (§4.4), 0 if none
  bathyDMin: number; // shallowest depth its survey places: dMin without those objects
  flags: number; // SWEPT | NO_COVERAGE | UNASSESSED | DREDGED | DEPTH_UNKNOWN | LIVECHART_ADJUSTED; proposed: CSB_ADJUSTED (§4.2 item 4)
  cellRef: number; // index into cells.json (edition provenance)
}
```

**Build rule.** Each parent stores the following, so any query box gets a guaranteed
lower bound from one lookup.

- `dMin` is the minimum of its children's.
- `sigmaD` and `sigmaP` are the maximum of its children's.
- `flags` is the bitwise OR of its children's.

**Burning hazards.** A point hazard or sounding in assessed water falls in the leaves it
touches; the query spreads it by its survey's σP like an area (graded chart position,
below). One in unassessed water, where no σP is spread, is rasterised into every cell within
`k·σP` of it (k = 2, σP the unassessed 500 m). Land or shoreline charted as a point is not burned
where the drawing places it (topography, below). The R-tree keeps the exact geometry for
explanations and for refinement near the threshold. A burn disc more than 8 tiles wide does
not by itself subdivide a tile: the tile takes the disc's depth over its whole area, which is
pessimistic by at most one tile width.

**Split depth by compilation scale.** Nothing a cell draws is placed finer than 1 mm at its
compilation scale (`DSPM_CSCL`), so a tile stops splitting once it is that narrow at the
equator (and narrower nearer the poles) for every feature and coverage it holds: z14 for a
1:3 500 000 overview, z16 for 1:1 200 000, z19 for 1:80 000, the leaf zoom from about 1:45 000.
A tile that stops takes the shallowest depth of all it holds, as a leaf does, so it is never
deeper than a full-resolution build (`__tests__/spatial/scale-split.test.ts`). Without it the
one NOAA overview cell of the Gulf of Mexico, 6 537 features, was cut along every coastline and
contour into z20 tiles: 145 005 tiles at z14 took 55 s, 709 861 at z16 256 s, and the 25 cells
around Miami built for over 15 minutes; with it they build in 94 s (717 465 tiles), the overview
cell in 48 s. A source with no stated scale (the Traficom WFS cell) splits to the leaf zoom.
`M_CSCL` areas widen the drawing σ (§4.4) but never the split depth, which follows each cell's
features and coverage at `DSPM_CSCL`.

**Build cost.** Each area polygon keeps its bounding box and, for rings of 64 or more
vertices, a uniform grid of its edges, so a tile test reads only the edges near the tile and
the edges that span the corner's row; one boundary pass and four corner tests decide both "the
area reaches the tile" and "the area contains the tile", and an area containing a tile is
passed to its children as containing them. The seam coverage test of coverage and quality
zones reads the same edge grids, and a sounding's burn radius tests only the quality zones
filed under its point on a grid of the cell's zone boxes. The tests return exactly what the
per-vertex walk returns (`src/spatial/polygon-index.ts`,
`__tests__/spatial/zone-index-equality.test.ts`), so the pyramid is unchanged. The index build
in its process evaluates one minZoom root at a time from only the cells whose features reach it (a
survey pass keeps each cell's extent and widest burn radius), on up to four threads (above 4 GiB
of RAM, one per core but one), and joins the roots in key order; each root depends only on
the features reaching it, so the pyramid is byte-identical to a build of all cells at once
whatever the thread count, and only one neighbourhood's features are held per thread.

**Query: `minDepthOver(polygon, zoomCap)`.**

1. Start at the coarsest tiles that cover the polygon's bounding box.
2. If the tile's bound already clears by a margin, stop. That part is safe.
3. If the tile's bound is already hopeless, stop. That part fails, with the worst cell as
   evidence.
4. Otherwise descend into the children, and at the leaves intersect them with the exact
   polygon. A tile that lies wholly within the buffer of the polygon (inside it, or with all
   four corners within the buffer of one vertex or edge) passes that to its children, which
   are then taken without distance tests.

Expected cost is about 50 to 300 cell visits per look-ahead footprint.

**Decision (footprint winding, 2026-12-07, invariant 1).** A footprint holds a point by the
non-zero winding rule (`inEdges` with `nonZero`, laid out by `measureGeom`; the corners of
`measuredRectWithin` go through the same edges). By the even-odd rule a tile wholly inside the
part of a ring that is wound twice (a ring traced twice, a lasso whose inner loop turns the
same way) read as outside: `POST /query` with such a ring over a 1 m shoal in a 30 m basin
answered 30 m and P 0. For a simple ring the two rules give the same answer from the same
crossings. The chart's own areas stay even-odd at build (`inRing`, `polygon-index.ts`,
`geomRectDistance`), so the pyramid is unchanged. `POST /query`
refuses a ring that crosses, touches or runs back along itself (`ringSelfIntersects`, tested in
Mercator, where the footprint's edges are straight). The look-ahead and the route check build
convex rings and are not affected. Test: `__tests__/spatial/footprint-winding.property.test.ts`
(a ring wound twice is never deeper or less risky than once).

**Chart position in the query.** A charted object may lie off its drawn position by the
accuracy of its source. Depth areas and lines are not widened when the pyramid is built, and
neither are points in assessed water, so the look-ahead, a route check, a repair cost cell,
`POST /query` and the UKC tiles carry it (`spatial/chart-position.ts`).

**Decision (graded chart position, invariants 1 and 2).** The chart's offset is read as a shift
of the chart against the vessel, N(0, σ²) per axis. A tile charted g metres beyond the
footprint and its buffer lies under the footprint only if the shift towards it exceeds g,
which has probability Φ(−g/σ). Its P(UKC < 0) counts with that weight, out to 3.72σ (beyond it
Φ is below `RISK_STOP_BELOW`). A tile within the buffer counts in full, as before, and only
those tiles set `dMin`, `coveredDMin` and the worst tile: the depth reported under a
footprint is the depth charted there. Flags and cell references still count within 2σ of a
tile's survey, as the hard reach did, so a gap or an unassessed survey within reach still
keeps a footprint from reading as safe (invariant 4).

Before this, every tile within `k·σP` (k = 2) counted in full and a point was also burned
within `k·σP`, so a CATZOC C shoal counted at full weight up to 1 km away. Over NOAA cells
of Florida, where much water is zone C (surveyed 1930–1939), that drew the ocean red for a
kilometre off every beach, set `coveredDMin` to land and so failed every route leg within
500 m of the shore, and reported "land" under a vessel in a navigable inlet: water the ENC
shows at 3.3–5.4 m. A shoal at the edge of the old reach and one just past it now differ by
their weights (2.3 % and slightly less) rather than by 100 % and 0. The weight rises with σ and
falls with g, and a wider buffer brings tiles closer, so a deeper draft, a lower water level,
a larger position uncertainty or a worse survey never lowers P (invariant 2). Invariant 1 is
restated accordingly (below and in AGENTS.md).

**Topography is placed by its own accuracy.** CATZOC rates the hydrographic survey. Land and
shoreline objects (`LNDARE`, `COALNE`, `SLCONS`, `PONTON`, `FLODOC`, `HULKES`) come
from the shoreline compilation, so they spread by their own σ (§4.4), kept per node in `topoSigmaP`, and the depth the survey
spreads (`bathyDMin`) leaves them out. A leaf on a spatial record that is not surveyed
(QUAPOS other than 1, 10 or 11) reads them as drawn from a source four times smaller in
scale (`NOT_SURVEYED_SCALE`, 24 m at 1:12 000), or by its survey's σP (the unassessed one
where it has none) in a cell with no compilation scale; a stated POSACC widens the σ to half
of it. Charted as a point, such an object spreads the same way (pyramid version 14, #141): a boat
hoist stands ashore, outside every quality zone, and burned as a hazard in unassessed water it
read as land for 1 km around. NOAA charts 74 such points along the Detroit River, and they closed
the river at seven latitudes and 2 095 of 16 655 boxes sampled inside its dredged channels; placed
by the drawing, 575 boxes stay closed, by the banks and the obstructions beside them.

**Decision (depth areas placed by the drawing, 2026-10-23, invariant 1).** CATZOC's position
accuracy rates where the survey put its soundings and dangers. A cell's depth areas
(`DEPARE`, `DRGARE`) are contours compiled at its scale and fitted to its shoreline, so in a
cell with a compilation scale and positional quality they are placed by the drawing like land:
σ = 0.5 mm at the compilation scale (6 m at 1:12 000), kept per node with the shallowest
depth the drawing places (`topoDMin`, −∞ for land; pyramid version 9). Soundings, rocks,
wrecks and obstructions keep the survey's σP, and the survey's depth accuracy stays in σD
(C: ±2 m + 5 %). A spatial record that is not surveyed (QUAPOS 4 approximate and the like)
widens the drawing's σ to 4 × its compilation σ, as if drawn from a source four times smaller
in scale (24 m at 1:12 000), rather than to the survey's σP. Sources with no compilation
scale (Traficom WFS, synthetic) and cells without positional quality are placed by the survey
as before. Over NOAA US5MIAEC (zone C, surveyed 1939) the survey's 250 m spread drawing and
land had closed Bakers Haulover Inlet (charted 3.6 m) to a 0.9 m draft: every water cell
within about 300 m of a drying contour or the shore read `danger`. Placed by the drawing,
the inlet and the water off the beach read by their charted depths, and `danger` remains
within a few hundred metres of the zone's charted obstructions (0 m and 1.8 m, ±500 m by the
survey) and `unverified` within 500 m of its zone U. A deeper draft, a lower water level or a
wider σ still never lowers P (invariant 2): the weight and P(UKC < 0) both rise with each.
The compilation scale is the cell's `DSPM_CSCL` for every feature. An `M_CSCL` area whose
`CSCALE` is smaller, in a cell with positional quality, is kept as a feature of its own (role
`scale`): a leaf it reaches spreads its drawing by at least that scale's σ (40 m for a
1:80 000 area in a 1:12 000 cell), and a record not surveyed there by four times it (160 m).
A leaf it does not reach keeps the cell's σ, even where a cell-wide depth area or land polygon
runs through both; applied to every feature whose box met the area, a 1:80 000 area spread
every contour and shoreline of a 1:12 000 cell by 40 m. An area at a larger scale than
`DSPM_CSCL` would only narrow σ and is not kept. Pyramid version 10 holds these σ. A split tile
passes a partial depth feature to its children unless a feature containing the whole tile dominates
it in depth and placement (survey-placed against survey-placed, drawn against drawn with a σ
at least as wide), so a sounding inside a shallower drawn area keeps its survey spread.

A leaf's survey σP comes from `surveySigmaP`, the widest σP of the assessed, non-advisory
quality zones reaching it, so a leaf only partly assessed keeps the reach of its assessed part.
A split tile stores the widest σ and shallowest `bathyDMin` of its leaves, which bound the
weighted P of any leaf under it; the walk skips a subtree whose bound cannot raise the
footprint's P and whose flags, if they count, need no locating. Unassessed water and Traficom
WFS water spread no depth: their flags already make a leg `unverified`, a query never
`clear` and the look-ahead never `normal`, and the unassessed σP of 500 m would make nearly
every leg over WFS water `fail` on land within 1 km that the data does not put there. The
widest σ modelled is 500 m.

**Decision (survey shadow, 2026-10-26, invariants 1 and 2, issue #50).** A tile g metres beyond
the buffer lies under the footprint only if the chart is off by g there, and the water charted
closer must then be off too: what its survey measured lies under the footprint unless it is.
Within r metres of the buffer the closer water is placed by S(r), the widest survey σP of every
leaf less than r away, the footprint's own included, so it is off by r with probability at
most Φ(−r/S(r)). A tile therefore counts with at most Φ(−ρ(g)), ρ(g) = max over r ≤ g of
r/S(r), beside its own Φ(−g/σ), and its flags count only where ρ(g) ≤ 2 as well as within 2σP
of its survey (`spatial/survey-shadow.ts`). S(r) is the running maximum over every direction,
not only the water between, and a leaf with no coverage, an unassessed or advisory survey or
no depth, a block not loaded or a tile outside the chart reads as the widest σ modelled, so
water whose position is not modelled stops the shadow. S(r) only rises with any leaf's σ and
as any leaf comes nearer, and ρ(g) only rises with g, so a worse chart position σ anywhere, a
wider buffer or a nearer tile never lowers a weight (invariant 2;
`__tests__/spatial/survey-shadow.test.ts`). The walk searches S(r) nearest first, descending
only nodes whose widest σ or flags could raise it, and only once a tile's unbounded P could
raise the footprint's.

Rijkswaterstaat's Inland ENC cells of the Waddenzee chart the buoyed channels as CATZOC A1 and
B and the drying flats beside them as D (σP 500 m). Read without the shadow, a drying sounding
250 m beyond 236 m of B water counted with Φ(−176/500) = 36 %: every one of 265 points sampled
in water charted 3 m or deeper was at least `alert` for a 1.9 m draft, and 151 were `alarm`,
the A1 channel included. Behind the B water it counts with Φ(−236/25), nothing; in D water
nothing changes. With the shadow, 57 of the 230 points in A1 and B water stay at least `alert`:
51 for depths charted within their 20 m query buffer, 3 for land within 1 m, 3 for D water
that a narrow B strip leaves in reach; no point's P rose. The search costs nothing net: 530
queries there took 0.35 ms each with it and 0.44 ms without, its bounds pruning more of the
walk than it adds (x86). A CATZOC D shoal in D water, or one a strip of B water only 30 m wide keeps
from the keel, still counts (Φ(−30/25) = 12 %), and the explanation names the water that
bounded it ("behind 30 m of water placed ±50 m"). The UKC tiles (§4.10) do not apply the
shadow: they stay at least as severe as a query there, which `no point is riskier than the
class drawn over it` still tests.

**The shore of a cell that charts no land (2026-11-24, invariants 1 and 2).** The Traficom WFS
cell has depth areas and no land objects: its land is what the areas leave open. A tile is one
value, the shallowest depth of all that reaches it, so a leaf the areas reached and left part
open read as water at their depth, and land narrower than the 19 m leaf was lost: a harbour breakwater at Pargas (60.2785° N 22.2868° E), 8–10 m wide, read 0 m, a skerry 1.6 km south-east of it (60.2715° N 22.3125° E) likewise, and signalk-route-planner's lowest-risk route left the harbour
through the breakwater, every leg checked. So a leaf of zoom `leafZoom` or finer whose depth
areas reach it and, together, leave part of it open is a shore tile (`spatial/shore.ts`): it
splits to the edge zoom (`edgeZoomFor`, 22, about 5 m at 60° N), and a tile there that the areas
do not cover is land. Every point no depth area holds then lies in a land tile, and water is
lost only within one edge-zoom tile of the shore; a build with no edge zoom draws the shore a
leaf wide. The tiles under a shore leaf that the areas do cover keep the leaf's own reading, so
depths stay at the leaf zoom as everywhere. Covered is `areasCover` (seams of `SEAM_TOLERANCE`
aside), answered from the areas' edges gathered once two zooms above the leaf: an edge's own
area lies on the side its ring's direction gives, an edge two areas share bounds neither, and a
tile no other edge crosses is decided by its centre. `areasCover` itself is asked only where an
edge bounds its area alone with other areas beside it; a property test holds the two equal, and
the build equal to a reference that walks every edge for every leaf. The index is rebuilt once
(pyramid version 13). The Pargas–Nauvo region (830 km², Jetson Orin, 4 threads) builds in
18.3 s where it took 11.6 s, with 3.22 M nodes where it had 1.77 M, and its file is 14 MB where
it was 7.3 MB; the whole search region of that trip (2 201 km²) in 77.5 s where it took 45.1 s.
A cell with land objects is unchanged: its land holds every leaf it reaches.

**Storage.**

- `pyramid.bin`: a JSON header line, then gzip members (level 1) of typed columns, one column
  per node field (depth, σ, flags, cell reference, tile key, zoom, split bit). The first member
  holds the block table and the resident nodes, zoom 15 and coarser; each further member holds
  one block, the finer nodes under one z13 tile (z12 before pyramid version 13: with the shore
  drawn at the edge zoom, 25 of the 63 z12 blocks of the Pargas–Nauvo region compressed past the
  256 kB a query reads on the spot, the largest to 436 kB, and a plan's first queries there read
  stand-ins; none of its 203 z13 blocks does, the largest 146 kB). Within a member nodes are written by zoom and
  then tile key, so the inflated columns are the store as they are, and a lookup bisects its
  zoom's key column: 38 bytes per node, against 110–160 with a Map per zoom (which V8 also
  caps at 16.7 M entries). `dMin` stays a 64-bit float, so a stored depth is never rounded
  deeper. A block, the resident nodes and a pyramid held whole index on load where each split
  node's four children lie (from 2026-12-07): keys go by column, then row, so one pass finds
  them, packed in 4 bytes per node above the leaf zoom (about 3 bytes per node, 8 % of a block,
  counted in the cache's budget; under 3 MB for a pyramid held whole). A walk reads a node's fields with one lookup of its block (`readInto`) and descends
  to its children without bisecting; a node whose children are not stored in that order is
  looked up by tile as before. On 64 copies of the Nauvo pair (13.5 M nodes, 448 blocks) the resident nodes are
  34 k (1.6 MB) and a block at most 50 k nodes (1.9 MB inflated, 140 kB compressed); a whole z10
  root reaches 505 k nodes (19 MB), too much to hold the four a look-ahead can straddle. Those
  counts are of z12 blocks.
- Blocks are read when a query first reaches them (`spatial/block-cache.ts`): one compressed to
  256 kB or less is read and inflated on the spot, about 1 ms on x86, so the query answers from
  it; a larger one is read off the event loop. Loaded blocks are dropped, least recently used
  first, once they exceed 32 MiB inflated (about 27 dense blocks, a 25 km square), but never
  within the turn of the event loop that read them, so a walk never loses a block midway, and
  never while kept: the blocks within the look-ahead's reach of the vessel (its distance or
  horizon at SOG, the widest position buffer and chart reach) and the same reach 300 s ahead
  along COG, updated at most every 2 s (`block-keeper.ts`). Blocks of checked routes, served
  tiles and queries stay while they are used.
- A block not loaded (larger than 256 kB and on its way, or refused as damaged) never reads as
  clear water (safety invariant 3). A walk reaching a split node at zoom 15 whose block is not
  loaded takes the node as a stand-in: its own shallowest depth, widest σ and flags plus
  NO_COVERAGE, the shallowest charted depth of the leaves under it, and a P(UKC < 0) at least
  any of those leaves' (at their narrowest σD where that depth is shallower than the
  threshold, at the widest where deeper). A look-ahead footprint over it is therefore at least
  `warn` ("no chart coverage"), a leg at least `unverified`, a query or a UKC tile cell at least
  `unverified`, and each at least as severe as with the block loaded; with every block loaded
  every answer equals that of the store held whole. `loadChartIndex(dir, { whole: true })` joins every block back into the store's own columns, in file order, for code that reads a store's levels directly (an incremental rebuild copying unchanged roots). A store's `loadRevision` counts block
  loads and drops, and `blocksChangedSince(revision)` names the block tiles, for caches of
  answers that may have read a stand-in.
- `cells.json` (provenance) and `hazards.bin` (the named hazards) sit beside it.
  `hazards.bin` is a JSON header line with the body's length and CRC-32, then the body: point
  hazards as Hilbert-ordered columns (Float64 position, feature index, depth, an id into
  shared fields) with the boxes of a tree over runs of 16 points, and lines and areas as JSON.
  A depth is stored in whole centimetres only when that gives it back exactly, otherwise as
  Float64, so a named hazard's depth equals the tile depth it set. The index is used on views
  of the file's bytes: the 427 385 Waddenzee hazards take an 11 MB file, load in 11–15 ms and
  hold 11 MB, where `hazards.json` took 89 MB, 1.6–2.4 s and 211 MB (x86). A short, long or
  changed file fails the load and the index is rebuilt; an index saved with `hazards.json` is
  rebuilt too.
- `reach.json` holds each cell's reach: the box of its features, its widest burn radius and
  its coverage box, and the leaf zoom of the build, which the pyramid's deepest zoom does not
  tell apart (leaf zooms 20–22 all reach edge zoom 22). A build told which cells changed (the
  WFS cell after each download) copies from the saved index every z10 root that none of them
  reaches, by the saved reach or the new one, nor any cell whose DSID differs from
  `cells.json`: the features reaching such a root are those of the saved build. The result is
  byte-identical to building every root (tested for boxes moved within a root, across root
  edges, over ENC cells and out of or back into the roots of the ENC cells). Every root is built
  when the saved index holds other cells or another order, another leaf zoom, no `reach.json`
  or one without its leaf zoom, or fails to read. As at start, a cell with the same DSID
  edition, update, issue date and datum areas is taken as unchanged. A box build copies tiles instead (§4.2, `tiles.json`).
- `tiles.json` (box indexes) holds the digests a box refresh copies tiles by (§4.2); 64 KB for
  the 10 km Waddenzee box. `cells.json` is written as `parseCatalogue` reads it back, so a
  cell's entry taken from the saved catalogue has the bytes of one read from the cell.
- The index is built in a child process, at start as for a new WFS box (§4.2), and posted
  to the main thread up to 1 000 000 pyramid nodes (`HELD_WHOLE_NODES`; a larger one is read
  back from the committed files block by block); until the process hands it over the
  look-ahead is `off` with the reason `building chart index`, and the WFS box starts only
  after the handover, so this build never replaces a newer box's index.
  A saved `pyramid.bin` over 1 MB is read off the event loop the same way, `off` with
  `loading chart index` meanwhile; a smaller one loads within `start()` (22 ms on x86 for two
  Nauvo cells). Either way every block is inflated once at load and dropped, so a damaged
  file is refused and rebuilt at start rather than when a query first reaches the damage.
- `indexDir` belongs to the plugin: a save replaces it whole, so it must be new, empty or an
  earlier index, and a directory holding anything else is refused with the entry named
  rather than overwritten. A trailing separator is resolved away first. The start plan and the
  box service ask the same check (`indexDirProblem`) before they build: a refused `indexDir`
  fails the start with the reason before any build, and the box service reports it once and
  downloads and builds nothing, asking again every 5 minutes, until it is set right; the build
  would otherwise be refused only once done, minutes on a Pi 4.
- A save writes and fsyncs the three files and their staging directory, renames the staging
  directory into place and fsyncs the parent. A failed save removes its staging and keeps the
  previous index; staging left under this process id by an earlier run (a container restart
  reuses ids) is removed at start, and moved-aside `.old-*` copies once a whole index is in
  place. A saved index that fails to read or parse at
  start (a power cut can still leave a file short) is rebuilt from the configured cells, with
  the read error in the index reason; without cells the read error is the reason.
- The same data is also exported as UKC tiles (§4.10).

**Invariant, tested by property-based tests:** for any polygon and buffer,
`pyramid.minDepthOver(poly).dMin ≤ min(source feature depths intersecting poly ⊕ buffer)`,
the buffer being the query's (the vessel's position uncertainty) widened by a point's burn
radius in unassessed water, and a depth the chart does not state left out where it gave way
(`DEPTH_UNKNOWN`, §4.2); and with chart position on, its P is at least
`P(f) · min(Φ(−g/σP), Φ(−ρ(g)))` for any feature f of the survey g metres beyond that buffer,
ρ the survey shadow above. The pyramid may be pessimistic but must never be optimistic.

### 4.4 Survey quality → uncertainty

CATZOC accuracy table, from the S-57 specification (values to verify against the S-57
Appendix A text during implementation):

| CATZOC   | Position (±) | Depth (±)                  |
| -------- | ------------ | -------------------------- |
| A1       | 5 m          | 0.50 m + 1 % d             |
| A2       | 20 m         | 1.00 m + 2 % d             |
| B        | 50 m         | 1.00 m + 2 % d             |
| C        | 500 m        | 2.00 m + 5 % d             |
| D        | worse than C | worse than C → use 2× C    |
| U / none | unassessed   | configurable, default 2× C |

These are treated as ~95 % bounds, so σ ≈ value / 2.

**Topographic accuracy.** CATZOC rates the hydrographic survey, not the shoreline
compilation. Land and shoreline objects are placed by the plotting accuracy of the cell's
compilation scale (`DSPM_CSCL`), 1 mm on the chart read as a ~95 % bound: σ = 6 m at
1:12 000, 22.5 m at 1:45 000, capped at 500 m for overview cells. Where the cell's `M_CSCL`
declares a part compiled from a smaller-scale source (`CSCALE` larger than `DSPM_CSCL`), the
reader keeps that polygon as an area of its own and leaves every feature at `DSPM_CSCL`; a leaf
the area reaches spreads what the drawing places there by σ at `CSCALE` (§4.3). QUAPOS lives
on the spatial records (edges and nodes), not on the objects: the reader takes those not surveyed
(QUAPOS other than 1 surveyed, 10 precisely known, 11 calculated) or with a POSACC from GDAL's
primitive layers, with the connected nodes each edge ends at, since GDAL's Edge geometry holds
only the interior vertices, and rebuilds every edge whole. Land, shoreline and depth areas
on such a record are read as drawn from a source four times smaller in scale, or by half the
stated POSACC where that is wider (§4.3). An absent QUAPOS means
surveyed (S-52 draws such lines solid).

Two overrides apply on top of the table:

- **Swept areas.** `SWPARE` caps `dMin` at the swept depth and sets `sigmaD = 0.1 m` where the
  swept depth is the tile's `dMin`. A rock or sounding charted shallower inside the swept area
  keeps the survey's σ, since the sweep guarantees only its own depth.
- **Own soundings.** Where the living-chart posterior has enough samples, it replaces the
  table values (§4.11).

**Zone boundaries.** A leaf that no single `M_QUAL` zone contains is still assessed when the
assessed zones reaching it cover it together. It takes the worst σ of those zones. Coverage
follows the same rule per usage band: a leaf on the shared edge of two `M_COVR` polygons of
one band is covered when together they cover it, and `NO_COVERAGE` otherwise.

**Decision (seams, 2026-10-26, invariants 3 and 4, issue #50).** "Together they cover it" was
read exactly: every boundary edge touching the leaf had to be matched vertex for vertex by the
neighbour's. Rijkswaterstaat's Inland ENC cells 1R7WAD07 and 1R7WAD10 meet along one line with
their vertices split differently, and their CATZOC A1 and B zones leave a sliver under 10 cm,
so every leaf on such a seam read `NO_COVERAGE` or `UNASSESSED`, and through its zone's 2σP
flag reach kept a channel 1 km wide from reading as checked. Now an edge not matched exactly is
followed across, `SEAM_TOLERANCE` (0.5 Mercator metres, at most 0.5 m on the ground) out, and
the areas must hold that line wherever the edge lies in the leaf: an edge split differently,
an overlap and a seam no wider than that cover; a gap wider stays `NO_COVERAGE` or
`UNASSESSED` (`foundation/area-cover.ts` `areasCoverRect`, `__tests__/spatial/coverage-seam.test.ts`).
A seam narrower than half a metre holds no vessel and is below the drawing accuracy of any
cell (1 mm at 1:500). Pyramid version 11.

### 4.5 Water level

```ts
interface WaterLevelProvider {
  id: string;
  /** Height of water surface above the CHART DATUM of `cellRef` at `t`, with 1σ. */
  levelAt(
    lon: number,
    lat: number,
    t: Date,
    cellRef: number
  ): Promise<{ h: number; sigma: number; source: string }>;
  health(): { ok: boolean; lastUpdate?: Date; message?: string };
}
```

**Providers:**

- **`manual`.** A constant offset, with σ set by the user.
- **`signalk-tide`.** Reads `environment.tide.heightNow` and the forecast from whatever tide
  provider is installed. This is the right choice in tidal waters.
- **`fmi`.** Finnish Meteorological Institute open data: tide-gauge observations and the
  sea-level forecast, with the nearest station interpolated by distance along the coast.
  WFS stored-query ids to be confirmed during the spike. σ grows with forecast lead time,
  calibrated from FMI forecast-versus-observation history.
- **`composite`.** Uses the observation now, the forecast for later, and blends the two near
  the current time.

**Datum reduction.** Finnish charts are moving to the N2000 height system, while older cells
use mean-water based datums. FMI publishes sea level relative to N2000 and to theoretical
mean water. `datum.ts` maps each cell's vertical datum (`M_VDAT` / `VERDAT`) to the matching
FMI series. **An unknown datum sets σ_wl = 0.5 m and flags the cell.**

**Fail-safe.** If the provider is stale for more than 30 minutes, the engine falls back to
`h = min(0, last level)` with σ = 0.3 m, and publishes the reason. It never stays silent. The
last level is the provider's at its newest data; Baltic levels are often below chart datum,
and `h = 0` would then assume more water than was last observed.

**As built (M3).**

- `levelAt` is synchronous and answers from data the provider already holds; FMI refreshes
  itself every 10 minutes (configurable), when the vessel moves 10 km from the forecast
  point, and once the held forecast is 25 minutes old, retrying each minute until a fetch
  succeeds, so neither a 30-minute interval nor one failed request lets it go stale. The
  1 Hz loop never waits on the network.
- FMI stored queries, checked against `opendata.fmi.fi` on 2026-10-17:
  `fmi::forecast::sealevel::point::simple` (SeaLevel, SeaLevelN2000; centimetres, hourly
  for 48 h) and `fmi::observations::mareograph::instant::simple` (WATLEV,
  WLEVN2K_PT1S_INSTANT; millimetres) at the nearest of the 14 coastal gauges, used when it
  is within 60 km. The gauge's offset from the forecast decays with a 6 h time constant.
- σ defaults are not yet calibrated: gauge 0.03 m + 0.002 m/km to the gauge, forecast
  0.1 m, both + 0.02 m per hour of lead, capped at 0.5 m. Calibration against FMI history
  remains open.
- Datum table: VERDAT 3, 19 and 26 → theoretical mean water, σ 0.1 m for the epoch
  difference. N2000 has no VERDAT code, so cells on it are mapped in the configuration.
- A cell's datum is the DSID's (`DSPM_SDAT`, else `DSPM_VDAT`). `M_SDAT` / `M_VDAT` areas
  on another VERDAT make the whole cell unknown (σ 0.5 m); a datum per area is a follow-up.
- The engine applies one level per tick. When the index holds cells on different datums,
  it takes the lowest level and the widest σ among them, which can only raise P(UKC < 0).
  Per-cell levels are a follow-up.
- `signalk-tide` reads `heightNow`, `heightLow` and `timeLow`. `heightNow` applies for 5 min
  after the reading; after that the tide may be falling, so the lower of `heightNow` and
  `heightLow` applies until 6 h past `timeLow`, when the next flood has turned. Without
  `timeLow` that bound ends 6 h after `heightLow` was read, since the low may be due at once;
  a renewed `heightNow` does not extend it. Without
  `heightLow`, or past the bound, there is no level and the engine falls back.
- What passes overhead takes a provider's bound from above (`highAt`; decision, 2026-12-07):
  `signalk-tide` reads `heightHigh` and `timeHigh` too, and gives `heightNow` within its 5 min,
  then the higher of `heightNow` and `heightHigh` until 6 h past `timeHigh`, or without `timeHigh`
  6 h after `heightHigh` was read. Without `heightHigh`,
  or past the bound, it gives no value, so the highest water is degraded and a clearance is held
  to the 2 m of an unknown rise. Before, `highestWaterLevel` read `levelAt`, the lower bound, and
  took the next low water as the highest: with heightNow 0.5 m and heightLow 0.3 m it gave 0.3 m.
  FMI and manual levels are estimates and serve both ways.
- Route checks take the lowest level over each leg's ETA interval at both of its ends, sampled
  every 10 minutes and at every FMI forecast point inside it. FMI answers only within 30 km of
  the point its forecast was fetched for, so a leg farther from the vessel gets the chart-datum
  fallback and is at best `unverified`. Applying the vessel's forecast to every leg took the
  level at Kemi (+0.62 m) for legs off Vaasa (+0.23 m) with no degraded flag. A fallback level
  makes every `ok` leg `unverified`. A fallback anywhere in a leg's interval, or at one of its
  ends, makes the leg's level degraded, at the lowest level found over the interval and both
  ends, never the fallback's alone: the fallback is min(0, last level), which can sit well above
  a level the source forecast earlier in the interval or at the other end.
- **A planned region takes its own level** (decision, 2026-12-03). The planning API's
  `prepare(region)` holds the index it answers with to the water level of the region itself,
  whatever the level around the vessel (`WaterLevelService.area`, `planning-levels.ts`): a plan
  at Helsinki from a boat at Pargas read the fallback on every box and leg, since the vessel's
  forecast reaches 30 km, and no route came of it. With FMI the forecast is asked at the centres
  of the cells of a fixed lattice, about 33 km on a side, that the region meets
  (`model/fmi-area.ts`): no position in a cell is more than 24 km from its centre, inside a
  forecast's reach, and regions over the same water ask the same points. Each point is its own
  FMI source, with the tide gauge nearest it, kept between plans (96 at most) and asked again
  once its forecast is older than the update interval. The region's level is one value at every
  position: at each time the lowest of its points for depth and the highest for clearances, with
  the widest σ, so a level kept for an interval stands for every box and leg of the plan. A
  point FMI has no forecast for (inland, or outside its model; it answers 400 with "No data
  available") is left out. A request FMI does not answer (a timeout, a dropped connection, any
  other error status, a response with no sea-level values) is made once more before the
  plan goes on: the first after a start took 11 s of the 15 s timeout on the running server,
  and a region whose request timed out was at chart datum for the next minute.
  Only a point FMI refused is left out (decision, 2026-12-07, invariant 3): a point whose
  request went unanswered twice, or whose forecast is over 30 minutes old with a failed refresh,
  stays in the region with no level, so the region falls back, marked, with the point's reason.
  Before, such a point was dropped and the region took the other points' level, possibly from a
  point 30 km or more from the route. Until 2026-12-10 any error status, and a response with no
  sea-level values, counted as a refusal, so a busy or rate-limiting FMI could drop the point
  too.
  With no point answering, or a region over 48 cells, the region has no level: chart datum
  with σ 0.3 m, marked `WATER_LEVEL_FALLBACK`, never the vessel's last level. A source whose
  level does not depend on position (manual, Signal K tide, none) serves a region as it is.
  `/route-check`, `/query` and the UKC tiles still take the vessel's forecast within its reach.
- The level over an interval is found once (`model/interval-levels.ts`). A planning session
  asks it for every box and leg, at each corner, over the trip's window: with the FMI forecast
  each call sampled the forecast across the window again, 12.4 s of a 30.5 s plan from Turku to
  Nauvo in the running server (63 179 boxes, CPU profile of the server), and 18.1 s of 48.2 s
  with the fairway lines. A provider's level depends on position only by its reach, so while its
  `revision` stands (the FMI provider counts its forecasts) and its data is usable, the level
  over [start, end] for one set of datums is one of three values, with no position, within the
  reach or beyond it, each kept when first found. Data gone stale, or a provider with no
  `revision` (manual, Signal K tide), is asked every time. A property test holds the kept
  level equal to the level sampled again for any order of questions, forecasts and clock.
- Decision (invariant 3): UKC tiles and `POST /query` take the level where they are, not the
  vessel's.
  - A provider whose answer depends on position states its reach (`reach()`): `levelAt` gives
    the same value at every position within it and none beyond. FMI's reach is 30 km
    (`FORECAST_REACH_METRES`) around the point its forecast was fetched for; manual, Signal K
    tide and none have no reach, so their level holds everywhere.
  - `WaterLevelService.regimes()` resolves two levels per request: the level inside the reach
    and, for anything else, the lower of that level and the fallback beyond, with the
    fallback's σ 0.3 m and degraded reason, which is what a route leg spanning both would get.
    A tile wholly beyond the reach takes this rather than the fallback alone, which is never
    wetter and needs no third level or distance test.
  - A tile is inside when all four of its corners are within the reach. Along a parallel the
    distance from the reach's centre grows with the longitude difference, so the tile's top and
    bottom edges are inside too, and the cap holds every meridian arc between them. Any other tile
    is drawn at the beyond level and shows no `clear` cell. `POST /query` applies the same test
    to its ring's lon/lat box plus its buffer, so a reach cutting an edge between two outside
    vertices, or reached only by the buffer, counts too.
  - A stale or unusable source, or FMI before its first forecast, gives one fallback
    everywhere. Look-ahead, notifications and `navigation.underKeel.waterLevel` keep the level
    at the vessel.
  - Applying the vessel's FMI level to every tile drew water off Vaasa with Kemi's +0.62 m surge
    and no degraded flag wherever the index reached more than 30 km from the forecast point
    (`boxRadiusKm` 0 or a large box).
- Decision (invariant 3): with no water-level source, chart datum (σ 0.3 m) applies as a
  measured level only where every cell's stated datum, and every datum-area code, is a low-water
  datum (VERDAT 1, 2, 4–15, 22, 23, 27, the Inland ENC low-water references 31, 36 and 38
  and approximate LAT, 42, from the Inland ENC encoding guide, issue #50, and 25, by which NOAA's
  cells state the Great Lakes' Low Water Datum, issue #141), on which the tide
  seldom leaves less water than charted. In NOAA's hourly levels for 2000–2025 the water was below
  Low Water Datum 0.16 % of the time at Detroit, 0.29 m at most; at Toledo wind took it below for
  1.8 % and 2.3 m, past the σ of 0.3 m. A clearance is not read from it: with no source the water
  above it is not bounded (`highestWaterLevel`), and a rise of 2 m is assumed and marked.
  Where one is not (mean water 3, 19 and 26, high water, local), the level is degraded, since the
  Baltic is often 0.3–0.8 m below mean water; the look-ahead is then at best `alert`, legs,
  queries and tiles never `ok` or `clear`, and own soundings are not
  taken. The reason names the datums that are not low water and the source to set: `fmi`
  (Finnish waters) when one of those datums is mapped to an FMI series, otherwise
  `signalk-tide` or `manual`; it never suggests adding a datum mapping. A cell that states no
  datum, in practice the Traficom WFS cell whose water is never `normal` anyway, keeps chart
  datum. The check runs over the whole catalogue, so one mean-water cell anywhere in an
  otherwise low-water index degrades the level everywhere; per-cell levels are the follow-up
  above.
- **S-104 water level** (decision, 2026-12-17; issue #124). A source `s104` reads an IHO S-104
  level in the server from the plugin that offers the PropertyValue `tidalCurrentsS100`
  (signalk-tidal-currents), with a call proposed there: `s104Levels(points, start, end)`, the
  same resolver as its `/s104` file, answered as a time series per point, each with its source,
  the source's S-100 vertical datum, dataDynamicity and, where it states one, its uncertainty.
  The plugin needs levels at a few points (the vessel, legs' ends, a planned region's lattice),
  never a grid, so it reads no HDF5 and adds no runtime dependency. The answer is another
  plugin's data and is checked (`parseS104Answer`); anything off its shape is no level. Times are
  ISO 8601 and real dates (not 30 February). An issue time that is stated but is not a time
  refuses the whole answer, so a stale forecast cannot pass as one with no issue time; a source
  described twice gives its points no level, as its datum is not known; and a point whose stated
  place is more than 1 km from the point asked has none (a provider may answer from its nearest
  grid node; the series stays at the point asked, inside the reach's margin). A source stating
  an uncertainty or a dataDynamicity that is not a number of its kind gives its points no level
  rather than the default σ; a series with two values at one time has none; an answer holding
  more than 1 000 distinct times is refused whole, which bounds a planned region's work (each
  time is read over all its points).
  - **Datum.** A sample carries the S-100 vertical datum code it is above; S-100's codes are
    S-57's VERDAT codes. Its provider's reference is `"datum"`: the level applies to a cell group
    only when the group's depths are on that same datum, and any group on another datum, on more
    than one or on none leaves no level, so the engine falls back, marked, naming both datums.
    This is stricter than an unmapped datum under `fmi`, which takes the level with σ 0.5 m: a
    level above mean sea level on depths on LAT is metres out in tidal water (4.0 m at Brest), and
    no σ prices that in. It weakens no invariant: a datum mismatch only ever gives the fallback.
  - **σ.** The source's own where it states one, else 0.15 m for a forecast plus 0.02 m per hour
    since it was issued (since it was asked when it states no issue), capped at 1 m, and 0.3 m
    for an astronomical prediction, which leaves out surge. A setting raises it
    (`waterLevel.s104Sigma`, the least σ a level takes); none lowers it. Not yet calibrated.
  - **Reach and refresh.** A level asked for a point applies within 10 km of it (FMI's is 30 km;
    tide levels change faster in estuaries). The vessel's point is asked again on the refresh
    interval, when the vessel is 5 km from it, or when the answer is near stale (30 minutes, as
    every source). A forecast issued more than 36 h ago is stale however recently it was asked
    for; a prediction is not aged. A failed ask (no client, no answer, an answer that cannot be
    read) keeps the series held, as FMI keeps its forecast, and the status says why: a level
    fetched under 30 minutes ago is still that source's level, and once it is older it is stale
    and the engine falls back, marked. An answer that refuses the vessel's point (no source
    covers it, or its part cannot be read) is no longer served the series held (decision,
    2026-12-18, invariant 3): the source's latest word is that it has no level there, so the
    engine falls back, marked, with the point's reason, as for a point FMI refuses. The series stays only as the fallback's floor, its lowest level over all its times, any a look-ahead or a route check may have been served, so the fallback is never above a level it served, on a falling tide or across a gap too. An answer is bounded before it is read, since it is read on the server's thread: a source per point at most, 1000 times per point, a time at most 40 characters (a longer one is not read, nor quoted back), each distinct time string read once and at most 4000 of them, and no more than 1000 distinct instants over the points that can be read. A plan prepared from a
    source with no levels by area follows the source's own levels only while that source runs;
    once it is replaced the plan falls back, marked, as one with levels by area does. A planned region asks the centres of a lattice 0.1° high
    (about 11 km; no position more than about 8 km from a centre), at most 400 points, in one
    request; unlike FMI no point is left out, so a point with no level leaves the region on the
    fallback. Levels above two datums in one region give it no level. One call runs on an offer
    at a time, the vessel's and planned regions' alike: an ask waits up to 15 s for the call
    running there, then up to 15 s for its own answer. The vessel's ask goes before any planned
    region's waiting, so plans prepared one after another cannot keep the vessel's level from its
    refresh. A planning box released, or charts in use that moved off the region, while its region's levels are fetched refuse the prepare.
    A call that timed out still counts until it settles or 5 minutes after it began, on the
    monotonic clock; an offer that takes a `signal` is told to stop it. An ask still waiting when the plugin stops, when its planning request is cancelled,
    or when the other plugin has replaced its offer, makes no call, and an answer arriving after
    any of these is not taken; stopping ends the asks' waits at once. Lattice longitudes past 180° are asked within ±180°. A region whose
    points are above two datums has no level, and its fallback says so, naming them. A plan
    prepared before the water-level service stopped (its source changed or the plugin
    restarted) reads its levels no more: it is on the fallback, marked, until prepared again.
    This holds for FMI's planned regions too.
  - **Options and the grid node** (2026-12-19). signalk-tidal-currents announces the options of
    `s104Levels` in `capabilities.s104Levels.opts`; only those are passed, so an older offer is
    asked as before. `verticalDatum` asks the level on the one datum all the charts in use are on
    (the vessel's index, or a planning box's cells), when that is one the offer can name (23 LAT,
    12 MLLW, 3 MSL): a level on any other datum applies to none of them. `signal` is aborted when
    the ask is given up (it times out, the plugin stops, the plan is cancelled, the offer is
    replaced, at once), so the other
    plugin stops its work. A point's `node` is the grid node its heights are read at: a level is
    served only within 10 km of it, so its reach from the point asked is 10 km less the node's
    distance, and a node more than 5 km from the point (half the reach, where the vessel is asked
    again) gives the point no level, with that reason. A planned region's level is taken at every
    position in it, up to 8 km from a lattice point (`S104_LATTICE.radiusMetres`), so there its
    node may be at most 2 km away, and a point past that leaves the region on the fallback, marked. A source served through a separation grid
    (`via`) adds 0.1 m to σ in quadrature, until its datums are checked against gauges
    (`datumValidated`, signalk-router-data#56). The datum only picks which level comes. The
    other two can lower P(UKC < 0), and the rule for each is stated here. The conversion widens
    σ, which moves P toward one half: up where the mean clearance is positive, down where it is
    negative. There P stays over one half, but a feature beyond the buffer counts at its P
    weighted by its chart position (§4.3), and that weighted risk can fall below a level the
    look-ahead or a route check compares it with, the default alarm level 0.2 included. The node
    rule takes a level away: the vessel, or a planned region with such a point, is then on the
    fallback (chart datum, no higher than the last level the source gave, σ 0.3 m), marked, as
    with any point with no level. A region is asked afresh and has no last level, so where the
    forecast was below chart datum the fallback reports more water than the forecast did; the
    mark says its results are the fallback's, not comparable with a forecast's. A level read at
    a node that far from where it is used is not served as that water.
    The answer's `issued` is the newest file time of its sources, never earlier than the model
    run, so a forecast's lead and age may read short.
  - **Model run per source** (decision, 2026-12-21; signalk-tidal-currents#42, its 0.7.1). Where
    the offer announces `issued` in `capabilities.s104Levels.fields`, each source states the model
    run its heights come from (`sources[].issued`, the GRIB2 reference time, the oldest run where
    an answer mixes runs), and a forecast's lead and its 36 h age count from that run, not from the
    answer's `issued` (`model/s104-sources.ts`). A forecast that states no run there (dataDynamicity
    other than 2: the CMEMS sources IBI, MED, NWS and BAL until signalk-router-data#68) has a run
    that is not known, and the provider asked that it be taken as old: it is not served, with the
    reason "S-104 forecast of … states no model run", so the level is the fallback, marked, and
    over a level held it is taken as a refusal, the held series the floor. A prediction is not
    aged, run or none. An issue time that is stated but is not a time gives that source's points
    no series. An offer that does not announce the field keeps the answer's `issued`, as before.
    A first answer refused so, with no level held, is still kept: the status names the reason, and
    it bounds the fallback from above as a series that went stale does (its level when it came,
    its lowest level once a later answer is refused). The depth fallback stays at or below chart
    datum (`fallback`), and the series can only lower it. A bridge's check does not take the
    fallback's height (`engine/rule-check.ts`, `levelRise`). A clearance below the mast and
    margin fails, level or none. A clearance above HAT takes no rise and one above a listed high
    water 0.5 m, with no level read. One whose rise would come from the level (on the depths'
    datum, or stating no datum) takes the 2 m rise (`UNKNOWN_RISE`) instead: it passes marked
    `CLEARANCE_RISE_ASSUMED` only when it clears the mast by that much, else it is unverified.
    Weakens no invariant: a forecast is served only on a run it states
    (invariant 3), and the floor only adds caution.
  - **Change events** (2026-12-19). The offer's change events (signalk-tidal-currents#37) are
    followed on the offer the levels are asked of. An event that is not about currents alone (a
    water-level entry added, updated, removed or reranked, an entry with no quantity, or one that
    cannot be read), a restart, the offer holding its baseline again, and another offer or none
    serving the levels, each mark the levels changed. The vessel's level is then asked again no
    sooner than 10 s after its last ask settled: a download sends its changes over a few seconds,
    and an ask may wait on the offer for its call, so the spacing is counted from when the offer
    answered, not from when the ask began. 10 s is the least spacing, not a bound: the ask also
    waits for one under way. A change during an ask is asked again after it, as that answer may
    predate it. An ask after a change that gets no answer leaves the change due, asked again 60 s
    after it (as a failed FMI fetch), so a transient failure does not wait for the interval and a
    lasting one is not asked every 10 s. An answer to a change alone that leaves the vessel no level
    (its point refused, or no height at the time) is taken, the conservative reading, and asked
    again as a failed one, 60 s on, where the vessel is then, as the point refused may be one it has
    left. Any answer, a change's or a due one, that would not be served at the time it comes (it
    states no datum, or is a forecast issued over 36 h before it, or after it), has no level then,
    or is on another datum than the charts' as they are when it comes while the level held is on
    theirs, is taken over a level held as a refusal of the point: put in its place, such a series
    would leave the fallback no floor then, so the held one stays, marked, and is the floor where
    the charts can use it (on their datum); on charts it cannot be applied to, the fallback is 0 m
    as with none held. An answer counts as leaving the vessel a level only where the charts can use
    it at the time it came, by its health and its levels then: one on another datum than theirs as
    they are when it is taken, a forecast too old to serve by then, or one whose levels end before
    it came, leaves a change due too. Any answer that leaves the vessel no level so leaves a
    change it took due, a due ask's too. An ask for a change alone is made only when the offer is
    free and no other ask waits on it, and its call gives way to an ask that comes to wait: the
    offer is told to stop it before it is freed, no call for a change alone is made until it settles
    or is abandoned, so at most one such call not yet abandoned runs beside the one holding the
    offer, and the change stays due; where the ask that came is the vessel's own, due, that ask
    carries the change, which stays due if it fails too. A due ask of the vessel's is not held back
    by a call for a change alone under way. A call for a change alone given up on (timed out, or its
    ask stopped) gives way no more: it counts until it settles or is abandoned, as any call, and
    then holds back the asks that come, a planned region's and the vessel's, as any call does; an
    ask waiting on it takes the offer as soon as it is abandoned, if that is within the ask's wait,
    never after it. So, until it is given up on, it costs a planned region none of its wait,
    whenever the region comes. Only an offer that takes a `signal` can be told so; another gets no
    such ask, and its changes wait for the interval. An ask for a change alone leaves the clock of
    the interval, the move and the age, answered or not (the age refresh also counts from the level
    held just after the latest due ask answered, as the answer may hold the same forecast, and a
    level dated after the clock is due at once; the move refresh counts from where that ask was made
    as well as from the level held, so the vessel is not left past the reach of the level it
    serves): its answer is for where the vessel was, so it puts off no ask those make due. Until the
    new answer the vessel keeps the level it holds, which was a valid answer when given. The
    change's box is not used: one point is asked, so any water-level change re-asks it. Asks, and
    their answers, go only to and from the offer the levels are asked of now: when another, listed
    earlier, starts offering them, the asks under way on the former one end, and an answer from it
    that came just before is not taken, also when it was taken back since (told by the selection,
    never by an offer's error text), so two offers never write the same levels. A planned region's
    ask so ended is made once more, of the offer selected then, also when that is the former one
    again; the vessel's is asked again as after a change, 10 s after it settled. An offer without
    change events, or one that cannot be subscribed to, is asked on the interval as before;
    callbacks made while subscribing do not count, as the levels are asked anyway once another offer
    serves them. A subscription the other plugin fails to end is ignored from then on, even if that
    offer is followed again. A planned region keeps the levels of its preparation; re-preparing it
    on a change is a follow-up.
  - **Not yet.** An offer without `s104Levels` serves no level, and the status says so. Reading an S-104 file (`/s104`, an exchange set in Charts Provider) through
    `@dirkwa/s-100` is the fallback should the call not be taken. Calibrating σ against gauges
    and a datum separation (MSL→LAT) on underkeel's side are follow-ups; signalk-router-data
    publishes the separation upstream (#28), and its sources are S-104-eligible only with it.
- Decision (no automatic water-level source): there is no `auto` source, and `none` stays the
  default. A default `auto` would send the vessel position to FMI without the user opting in
  (FMI open data is CC BY 4.0, and neither the README nor the About text attributes it yet),
  would change configurations that store no source without a warning, and would decide on its
  own to apply Signal K `environment.tide.*`, whose datum Signal K does not state, or a sea
  level near inland waters. The degraded no-source reason names the source to configure
  instead. An `auto` added with per-cell levels must be opt-in, use FMI only for FMI-mapped
  datums within FMI's reach (30 km forecast, 60 km gauge), use chart datum for low-water cells,
  never choose Signal K tide by itself, and degrade with the same named reason elsewhere.

### 4.6 Vessel model

Read from Signal K where available (`design.draft.maximum`, `design.beam`, `design.length`),
with plugin configuration overriding.

| Term               | Model                                | Notes                                                                                                                                                                                   |
| ------------------ | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Static draft `T`   | config / `design.draft.maximum`      | plus load allowance                                                                                                                                                                     |
| Wave allowance `W` | `c·Hs`                               | Hs underway from `environment.water.waves.significantHeight`; for a plan the request's `waveHeight` or the configured planned Hs, never the sensor; c ≈ 0.3–0.5 (config), σ = 50 % of W |
| Transducer offset  | `environment.depth.transducerToKeel` | for the living chart                                                                                                                                                                    |

Decision (configuration v2, safety invariant 2): the boat is its keel's lowest point. The wave
allowance only adds depth and stays automatic.

Decision (stale wave height, 2026-12-07, invariant 3): a measured wave height older than
`staleAfter` is not applied as measured. It counts as missing, as before any wave height
arrives: W = 0 with σ 0 in the look-ahead, the UKC tiles and `POST /query`. A `normal` state then
carries the reason "wave height stale: no wave allowance applied", as it carries "low speed".
Before, the last wave height held for ever.

Decided, removing heel (settings `keel` and `heelTable` gone, their saved values ignored): heel
was the one term that could lower the draft, and its credit assumed the boat stays heeled across
the look-ahead, which a tack, a bear-away or dropped sails ends; upright the keel is at its
lowest. The table model could also deepen a bilge or wing keel, which the draft the crew sets is
the place for. Roll is not read at all: the living chart's gate on |roll| < 15° went with it,
since a heeled transducer's slant reads deeper than the water and the living chart only marks
water shallower than charted, never deeper.

Decided, removing squat (configuration settings `blockCoefficient` and `confined` gone, their
saved values ignored): Barrass's `S = Cb·V²/100` was fitted to ships in channels. A small boat at
displacement speeds sinks a few centimetres, which the margin and the draft's σ cover; toward
planing speed the formula grows past any sinkage a planing hull has (0.9 m at 15 kn at Cb 0.4).
Its 9 cm at the planning speed of 2.5 m/s only ever moved a route at the edge of a margin another
term had already spent. Speed still times a route; it no longer deepens the keel.

### 4.7 Risk model (core math)

For a footprint `F` at time `t`:

```
d   = pyramid.minDepthOver(F ⊕ buffer(k_p · σ_pos(t)))       // charted, conservative
h   = waterLevel.levelAt(F.center, t)
UKC = d + h.h − T − W
σ²  = σ_d² + h.σ² + σ_W² + σ_T²                               // independent terms
P   = Φ(−UKC / σ)                                            // P(UKC < 0)
```

- `σ_pos(t)` combines the following, root-sum-square:
  - the GNSS horizontal error, from `navigation.gnss.horizontalDilution` and fix type;
  - the integrity monitor's inflation (§4.8);
  - prediction spread that grows with look-ahead time.
- The chart's own position uncertainty is not added to the buffer: a tile beyond it counts
  with its P weighted by Φ(−g/σP), the chance the chart is off by its distance g (§4.3).
- `k_p` is 2 by default, and acts as the "how far off do I believe my position" knob.
- **Explanation object:** every result carries all terms, their sources, the worst cell's
  `cellRef` and its exact R-tree hazard (with LNAM), so the UI can render the breakdown
  sentence.

**Thresholds** (configurable, defaults chosen to be quiet in swept fairways):

| State    | Condition (within horizon)                                           |
| -------- | -------------------------------------------------------------------- |
| `normal` | P < 1 % everywhere in the fan                                        |
| `alert`  | P ≥ 1 % and TTS > 120 s                                              |
| `warn`   | P ≥ 5 % and TTS ≤ 120 s, or `NO_COVERAGE` ahead                      |
| `alarm`  | P ≥ 20 % and TTS ≤ 60 s, or deterministic UKC < 0 at P50 within 30 s |

**Decision (NaN fails closed, 2026-12-07, invariants 2 and 3).** Every status and class test
reads P through `reaches(risk, level)`, which is `!(risk < level)` (`foundation/stats.ts`): a
NaN P or a NaN level is `fail`, `danger` or at least `alert`, never `ok`, `clear` or `normal`.
P(UKC < 0) of a NaN mean or σ is 1, and `thresholdDepth` and `sigmaExtra`, through which every
scoring is set up, throw a RangeError on a non-finite result. No input that reaches a NaN was
found; with `risk >= level` one would have read `ok`. Test:
`__tests__/engine/nan-classifiers.property.test.ts`.

**Warning styles (configuration v2).** The thresholds, the warn and alarm windows and the
look-ahead distance come from a warning style; each expert value set overrides its field alone.
Balanced is the table above and the version 1 defaults. Early looks 0.5 NM ahead and alerts at
0.5 %, warns at 2 % within 180 s and alarms at 10 % within 90 s; Late looks 0.2 NM ahead and
alerts at 2 %, warns at 10 % within 90 s and alarms at 30 % within 45 s. All three alarm on a
negative mean UKC within 30 s. Early is at least as cautious as Balanced in every field and
Balanced as Late (`__tests__/config-presets.test.ts`).

Decision (safety invariants 2 and 3): a style moves only the thresholds and windows, which were
settings before. P(UKC < 0) and the inputs that degrade a state are untouched, so monotonic
risk and "never silent" hold for every style; a quieter style answers the same P later or at a
higher level, as a user could already configure. Late keeps the 30 s alarm on a negative mean
UKC. Version 1 configurations migrate without a change in behaviour (Configuration below).

**Hysteresis.** Raising a state needs 2 consecutive ticks. Lowering it needs 5 consecutive
ticks below the threshold minus 20 %, with P taken over the footprints inside the held state's
window (`alarmWithin` for `alarm`, `warnWithin` for `warn`, the whole horizon for `alert`).

### 4.8 Look-ahead engine (1 Hz)

**Inputs:**

- `navigation.position` and `navigation.courseOverGroundTrue`
- `navigation.speedOverGround` and `navigation.rateOfTurn`
- `navigation.headingTrue`
- `navigation.gnss.*`
- Water level and the vessel model

**Trajectory (CTRV fan).** The engine predicts M = 5 member tracks over a horizon
`H = max(60 s, D / SOG)`, where D is a configurable distance, default 0.3 NM.

- **Central member:** constant SOG and ROT.
- **The other four:** ROT ± σ_ROT and COG ± σ_COG.

Footprint at each step (Δt = 3 s) is the hull, a rectangle of hull length × beam, swept from
the step before: the convex hull of the hulls at every sweep time between them, L / SOG apart
(at most Δt), inflated by `σ_pos(t)`. Hulls that far apart touch with no buffer at all, so a
fast boat cannot skip a rock between two samples whatever the buffer, and the buffer stands for
the position's uncertainty alone. A tick scores at most 400 footprints. Δt stays the plan step
out to `warnWithin`; when the horizon would need more, only the spacing of the coarse footprints
beyond it grows, up to three hull lengths of track, 3L / SOG, and may leave the Δt grid. The
horizon is cut only past that, and Δt itself grows only when `warnWithin` alone would need more
than 400 footprints. Growing
Δt over the whole horizon would score the alarm and warn windows coarsely too: a 5 NM
look-ahead at 0.3 m/s would put the footprints at 0 s and 77 s, and a rock 30 s ahead would
read as a warn 77 s ahead, never an alarm. Configuration caps D at 5 NM and the minimum horizon
at 600 s.

The tracks start at the position fix, which may be up to `staleAfter` (10 s) old. The footprint
t seconds from now is placed t + age along them, age being now minus the fix's time, so every
footprint, the time to shoal and the window checks count from now, and the fan's spread and
along-track growth since the fix are kept. The footprint at t = 0 is the hull from the fix to
now, sampled at the sweep times: the age includes any skew between the source's clock and the
server's, so the boat may still be at the fix, and a hull only where the age projects it left
the water just ahead of the bow unread (46 m of it with the server clock 8 s ahead at 8 m/s).
Escape tracks run straight for that age before they turn, since no turn can start before now.

**Decision (step rule): coarser steps beyond the warn window.** Footprints are scored every Δt
out to `warnWithin` (120 s), the widest window `classify` and the hysteresis raise a state in.
Beyond it only every k-th Δt step is scored, with k the largest whole number for which k·Δt
sweeps at most three hull lengths, 3L / SOG; each footprint sweeps the hulls since the one
before it, so the coarse footprints still cover the swept hull.
Where a coarse footprint is the first to reach the warn or alert level or a coverage gap, the
Δt grid steps between the footprint before it and it are scored (a coarse footprint spaced for
the budget may lie off the grid), so `timeToShoal` and the reason keep the Δt time. A coarse
footprint is the convex hull of the hulls of every step it stands for: in a turn the steps
between two coarse ones bulge outside their hulls, and under graded chart position (§4.3) a tile
that much farther weighs less, so a coarse tick read up to 0.12 points of P below the plan
steps. The hull takes in the hulls at every grid time j·Δt and every sweep time after the plan
step at or before the previous scheduled time, the grids the plan steps and `firstTime` use,
also where the coarse footprint lies off the Δt grid, so every plan step's footprint is in some
coarse hull. The covering hull reads every tile at
least as near, so P is never lower than with every step scored
(`__tests__/engine/lookahead-cost.test.ts`, and off the grid in a turn with `warnWithin` 30 s,
`__tests__/engine/coarse-grid.property.test.ts`). At 1 kn a
tick scores 55 footprints instead of 361 (12 m hull). The escape fan scores the same coarse
times, so a heading's time to shoal beyond 120 s is known to k·Δt.

**Decision (step rule): footprints sweep the hull; the buffer never sets a time.** Δt used to
shrink, and the coarse spacing to grow, with (L + 2 · positionBuffer) / SOG, so the gaps between
samples were closed by the position buffer. The configured buffer then moved the samples
without changing a footprint's actual buffer, max(positionBuffer, k_p · σ_pos): at 3.4 m/s a
0.008 m floor spaced the footprints 2.98 s apart and a 2.16 m one 3 s apart, both with a 10 m
buffer, and near a shoal the narrow buffer's samples read P 1.0002 · 10⁻⁴ higher, past the
monotonicity test's slack (invariant 2). Now no footprint time and no hull a footprint takes in
depends on the buffer or σ_pos: Δt is the plan step at any speed, each footprint sweeps the
hulls since the one before at L / SOG, which touch with no buffer, and coarse footprints sweep at
most 3L. A wider buffer or a less certain position scores the same footprints wider, and the
chart walk's own buffer monotonicity carries over to the tick
(`__tests__/engine/footprint-sweep.property.test.ts`, `__tests__/model/monotonicity.property.test.ts`).
Within the warn window and below L / Δt (7.8 kn for a 12 m hull) the footprints are the ones
the old rule scored at the default 10 m buffer. Above that speed a footprint is one swept hull where the old rule scored several
single hulls, so a fast boat scores fewer footprints, each a little longer; the time to shoal
keeps the Δt resolution. Three hull lengths keep the old coarse spacing at the default buffer
on a 10 m hull.

**Output per tick.**

- Min UKC μ and σ along the central member.
- Maximum P over all members.
- TTS: the first t at which P ≥ the warn threshold.
- Worst cell and worst hazard.
- The envelope GeoJSON, rebuilt only when it changes and versioned by `rev`.

**Escape fan** (only in alert, warn or alarm). Evaluate headings at ±5° steps out to ±90°,
using arcs limited by the boat's configured maximum turn rate. Each heading is scored as a fan
with the spread the state is scored with: its escape track, the same track at COG ± σ_COG, and
with a ROT ± σ_ROT spread held for `turnFor` on top of the turn. A heading scored on its track
alone is narrower than the fan that raised the state, so holding course could pass a shoal the
COG + σ member hits and be offered as the way out. Publish the heading with the greatest TTS,
breaking ties by the smallest heading change. TTS counts from the first step after t = 0, since
the footprint under the vessel is common to all headings. Publish null when holding a steady
course (|ROT| ≤ σ_ROT) does best, since there is nothing to dodge to, or when no heading is
clear past the first step. A boat turning faster than σ_ROT whose straight candidate does best
gets its current heading: the state fan follows the turn, and steadying on the current heading
stops it.

**Integrity monitor** (`model/integrity.ts`).

1. Run dead reckoning from heading, speed through water, and an estimated current. The
   current is learned as a low-pass of COG/SOG minus heading/STW during stable periods.
2. Compare the DR position with GNSS every tick.
3. If the divergence exceeds k·σ_DR, inflate σ_pos to the divergence and raise
   `notifications.navigation.positionIntegrity` (warn).
4. Also inflate σ_pos on lost fix, fix type below 3D, or HDOP above 4.

This is cheap, and it directly addresses Baltic jamming and spoofing, the same gap that
TimeZero 5.4's "Ghost Ship" now fills.

**Decision (buffer ceiling): k_p · σ_pos is capped at 500 m.** σ_pos has no upper bound: a
2 km GNSS jump made each footprint read the chart 4 km around it, 0.4 to 3.2 s per tick (x86)
in water without land. The buffer stops at `MAX_POSITION_BUFFER` (500 m). A tick whose
k_p · σ_pos exceeds it is at least `warn`, with the reason "position uncertainty N m" and the
integrity monitor's reasons, never `normal` or `alert`, since a shoal beyond 500 m may be under
the boat; `alarm` from the capped footprints stays `alarm`. The escape fan is not searched. The
result carries `capped`, which hysteresis carries from the raw tick, so a
mooring zone (§4.12) never lowers a capped tick, warn or alarm alike, whatever reason a held
state keeps.

**Suppression rules.** None of these is ever silent; each publishes the reason it is
suppressing.

| Rule          | Behaviour                                                      |
| ------------- | -------------------------------------------------------------- |
| SOG < 0.5 kn  | Suppressed, unless already at P ≥ 20 % (drifting onto a rock). |
| Mooring zones | Regions the skipper chose, for example the home berth (§4.12). |

**As built (M4).**

- Each step is scored over the convex hull of the five members' hull footprints, one query per
  step. Scoring members one by one would leave the water between them unchecked; the hull is
  never less conservative than the members.
- A rate of turn, measured or ± σ_ROT (default 0.1°/s), is held for at most 60 s and the
  member then runs straight. At low speed the horizon reaches minutes, and a turn held that
  long sweeps the fan across water the boat is not steering for.
- σ_pos combines GNSS (HDOP × 3 m, 5 m without HDOP) and, from the integrity monitor, its
  inflation. The buffer is max(10 m, k_p · σ_pos). Speed error (σ_SOG 0.1 m/s) lengthens each
  footprint by k_p · σ_SOG · t fore and aft instead of widening it, since it moves the boat
  along its track. A tile beyond the buffer counts with its P weighted by Φ(−g/σP) of its
  chart position, and its flags within 2σP of its survey (§4.3), on top of the burn around
  point hazards.
- The escape fan uses the maximum turn rate (default 3°/s) and stops at the first heading,
  smallest change first, that stays clear over the whole horizon; when that heading is holding
  course and |ROT| ≤ σ_ROT, the escape heading is null. Each heading scores five tracks, up to
  37 headings a search. The monitor searches it at most every 3 s and holds the heading in
  between. The search runs after the tick's deltas are published (`setImmediate`), so the event
  loop is blocked in two shorter pieces, and its heading is published when it is found. After a
  tick longer than 250 ms (`SLOW_TICK_MS`) the next search is skipped and the heading is null,
  and the plugin status names the skip until a search runs. A search that slow keeps its
  heading, no staler than one held between any two searches, and pushes the next search back
  3 s (`ESCAPE_EVERY_MS`); the status says the searches are slow until a fast one runs. Either
  restarts the 3 s wait, so a search that is always slow runs less often, not more. A state held
  by hysteresis publishes the current tick's heading, null when it has none, never the one held
  from the tick that raised it: that heading was found from an earlier position and course and
  may point at the shoal.
- Integrity: dead reckoning runs on each fix's own timestamp, so a GNSS feed slower than the
  1 Hz tick is not read as divergence. σ_DR = √(σ_anchor² + σ_GNSS² + (0.2 m/s · run)²);
  a consistent run re-anchors every 60 s; a diverged one is not re-anchored, and clears
  only when the growing σ_DR covers the offset. The current is learned with a 120 s low-pass
  while |ROT| < 0.01 rad/s, during a divergence too. Decision: frozen while diverged, a current
  the estimate has not caught up with (a stream met at start, or a step into one) above
  k · 0.2 m/s = 0.6 m/s would move the fix away faster than k · σ_DR grows, and the check would
  never pass again: σ_pos would reach kilometres within the hour with GNSS correct. Learned, the
  offset stops growing and σ_DR covers it; a 1 m/s step clears in about 2 minutes. The cost: a
  spoofer that drags the position at a steady velocity, or ramps it inside σ_DR, is flagged for
  minutes rather than for good, and so is a GNSS velocity bias, since without an independent
  reference it reads as a current; a jump stays flagged until σ_DR covers it. The learned current
  is bounded at 3 m/s (5.8 kn, `maxCurrent`): a drag or bias faster than that is never explained
  away and stays flagged, and in a stream faster than that the check stays failed, the safe way.
  The low-pass lags a drag just above the bound (3.01 m/s reads under 3 m/s for about 11
  minutes), so a failed run clears only once the latest unfiltered difference is within the
  bound too. A fix whose `methodQuality` is not a satellite fix sets σ_pos ≥ 50 m. Without speed through water the
  check reports itself unavailable in the notification and in `/status`.
- Hysteresis applies between `normal`, `alert`, `warn` and `alarm`. `unknown` and `off` pass
  through at once, so stale input is never held as an earlier state. The risk state before
  them stays held: after the gap a lower state still needs the 5 lowering ticks, and a higher
  one is taken at once.
- A footprint stops reading the chart at the first charted land at P = 1: no later tile can
  change its depth, P or worst tile. Its flags then hold only the tiles read, so where the state
  turns on coverage (no warn or alarm from risk) such a footprint is read again in full, and a
  coverage gap next to land is still reported. Route checks always read every tile.
- Measured on the synthetic archipelago at leaf z20 (`npm run bench`, x86, plain Node):
  median 1.2 ms and p95 4 ms per tick, escape fan included. Under Jest's stock environment the
  same run was about 15× slower; in the test environment of §7 (Test runtime) it measured median
  1.5 ms and p95 6.3 ms with the escape fan on an i5-8350U laptop.

**Stale data.** If position is older than 10 s, the state becomes `UNKNOWN` and the plugin
raises a `notifications.navigation.underKeel` alert with the message "UKC monitoring
degraded: position stale". It never reports `normal` on stale input.

**Decision (a lost position ends no warning, 2026-12-31, invariant 3).** A tick that checked
nothing (no draft, no or stale position, non-finite input, an internal error) keeps the
notification of the `warn` or `alarm` the last checked tick published, state and sound, with its
own reason first. `navigation.underKeel.state` is `unknown` as before. Without this the sound
stopped 10 s after the GPS did, with the boat still heading for the shoal. The next checked tick
that gives less ends it, also one without course or speed, which checks the place the boat lies at:
a boat that stopped, and whose GPS then sends no course, is not left with an alarm. The mooring
zones (§4.12) go on acting on that last checked tick: a silent `alert` stays one until the echo
sounder, `navigation.state` or the loss of the zone brings the alarm back.

**Decision (tick containment, 2026-12-07, invariant 3).** A throw while a tick decides its state
(evaluation, hysteresis, mooring zones, the chart box's reason) publishes `unknown` with the reason
"internal error: <message>", the notification as `alert` or as the warning before it (above), and
`app.error` once per distinct message; the 1 Hz interval keeps running. The state values and the
notification are sent first; the integrity and grounding notifications, the envelope and its `rev`,
the escape search, the plugin status and the after-tick watchers (pilotage) follow, each under its
own guard, so display or advisory code cannot hold an alarm back. A watcher of a Signal K path that
throws keeps no input from being recorded, and an FMI update never rejects (a throw is the source's
error). Before, a throw left `navigation.underKeel.state` and the notification at their last
values, possibly `normal`. A throw while the index found at start is handed over (the monitor, the
living chart, the WFS box) leaves the engine `off` with the reason "chart index failed: …"; before,
it was an unhandled rejection, which ends a Node server. Hysteresis and the escape search take a
failed tick as published: hysteresis as an `unknown` gap, so a higher state on the next scored tick
passes at once, and the escape search as idle, so its heading is cleared and a queued search
dropped.

**Decision (clock, 2026-12-07, invariants 3 and 5).** Two clocks, `Clock.now` (wall) and
`Clock.monotonic` (`foundation/time.ts`):

- Wall time dates data: Signal K timestamps, forecasts, tide readings, expiries. Every age of
  wall-dated data goes through `ageOf`, which reads a time more than 5 s after now as infinitely
  old: after the clock steps back, a fix, wave height, tide reading or forecast held with a time
  more than 5 s ahead of it is stale while it is, and then ages as usual. Before, such an age was
  negative and counted as fresh for the size of the step. A Signal K timestamp more than 5 s ahead
  of the clock is replaced by the time of receipt when the delta arrives (`sampleTime`).
- Monotonic time spaces what the plugin times itself: keep-alives of the published values, the
  notification and status repeats, the escape search's spacing and tick timing, the FMI fetch
  interval and retries, the block cache's read retry, the pilotage route retry, and the grounding
  detector's gear-change quiet period and the time moving again before its alarm clears. Before,
  a step back held these for the size of the step, and the gear-change quiet period ended at once.
- `navigation.datetime` (GNSS time) is subscribed. Its last value is carried on the monotonic
  clock; while the system clock differs from it by more than 60 s, a timed level (FMI, a
  planned region's FMI points, the Signal K tide) is held back (`heldBack`): the level is the
  marked fallback with the reason "system clock N s ahead of/behind GNSS time
  (navigation.datetime)", on the request thread too. A manual level is not timed. Before the
  first `navigation.datetime` nothing is checked. GNSS time is taken only from a live
  receiver: a value that advanced from the one before by the monotonic time between their
  arrivals, within 2 s. The server replays its last value on subscribe, and from a receiver
  that has stopped that value is old, not GNSS time now; it is one delivery and does not
  advance. Its age cannot tell it apart: with the system clock running ahead, a live value looks
  as old. Reason: a Raspberry Pi without a real-time
  clock or time sync boots on a stale clock, and a forecast or tide feed then gives the level
  of another time with no mark. A receiver with a wrong date makes the level the fallback;
  that is the cautious side.

### 4.9 Optional: actual-grounding detector

The plugin raises `notifications.grounding` as an emergency when all of the following hold:

- SOG drops by more than 70 % in under 5 s;
- there is no engine-reverse or gear-change event (the servo gear shifter's state is a
  useful input here);
- measured depth is within 0.3 m of draft, or a P ≥ 80 % cell is under the boat;
- an IMU deceleration spike is present.

Off by default. This is the only code path that touches the standard emergency alarm.

**As built (M4).** SOG must fall by more than 70 % within 5 s from at least 0.5 m/s; a
`propulsion.*.transmission.gear` change in the last 10 s vetoes it. Signal K has no standard
IMU path, so the deceleration condition is tested only when `imuPath` is configured. Once
fired, the notification holds until SOG stays above 0.5 m/s for 10 s.

### 4.10 Signal K data model and REST API

**Deltas.** These are published by the plugin, use plugin-scoped units in SI, and are
proposed for the Signal K spec later. Each value goes out when it changes; unchanged, `state`
and `envelopeRev` at least every 5 s and the other values every 10 s. A client treats a `state`
or `envelopeRev` not received for 15 s as stale and shows unknown (HOW-IT-WORKS, Liveness). The
plugin status goes out when its words change, without the seconds to shoal, and with only its
numbers changed at most every 30 s.
`notifications.navigation.underKeel` goes out at once on a new state, kind of reason or named
hazard, and with only its countdown or terms changed at most every 30 s.
`notifications.navigation.positionIntegrity` follows the same rule (`NOTIFY_REFRESH_MS`): at once
on a new state or kind of reason, and with only its divergence or HDOP changed at most every
30 s.

| Path                                         | Unit         | Meaning                                                                     |
| -------------------------------------------- | ------------ | --------------------------------------------------------------------------- |
| `navigation.underKeel.state`                 | enum         | `normal \| alert \| warn \| alarm \| unknown \| off`                        |
| `navigation.underKeel.clearance`             | m            | predicted min UKC (μ) over horizon                                          |
| `navigation.underKeel.clearanceSigma`        | m            | σ of the above                                                              |
| `navigation.underKeel.risk`                  | ratio        | max P(UKC < 0) over horizon                                                 |
| `navigation.underKeel.timeToShoal`           | s            | null if none in horizon                                                     |
| `navigation.underKeel.escapeHeading`         | rad          | true heading, null when normal or no heading is better, held state included |
| `navigation.underKeel.envelopeRev`           | int          | bump → client fetches `/envelope`                                           |
| `navigation.underKeel.waterLevel`            | m            | applied level above chart datum                                             |
| `notifications.navigation.underKeel`         | notification | state + message + `data.explanation`                                        |
| `notifications.navigation.positionIntegrity` | notification | GNSS/DR divergence                                                          |

This follows the "lightweight signal, then fetch the snapshot" pattern from the Plotter
Extensions route API (`route.dirty` → `route.get`). Deltas stay small, and the GeoJSON is
pulled only on change.

**REST, base `/plugins/signalk-underkeel/v1`:**

| Method      | Path                         | Purpose                                                                                             |
| ----------- | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| GET         | `/status`                    | index coverage, cell editions, water-level health, engine state                                     |
| GET         | `/envelope?rev=`             | look-ahead FeatureCollection (fan, footprints coloured by P, hazards, escape arrow)                 |
| POST        | `/route-check`               | per-leg result (§4.11)                                                                              |
| POST        | `/route-repair`              | suggested geometry for failing legs                                                                 |
| POST        | `/departure-window`          | safe departure intervals over a horizon                                                             |
| POST        | `/query`                     | point or polygon UKC with explanation (cursor readout, popovers)                                    |
| GET         | `/tiles/ukc/{z}/{x}/{y}.pbf` | vector tiles: cells classed by P at the water level valid at each tile (§4.5) and the current draft |
| GET         | `/tiles/ukc/changes`         | the served tiles to fetch again since a cursor (§4.14)                                              |
| GET         | `/ukc-style.json`            | MapLibre style for the UKC tiles                                                                    |
| POST/DELETE | `/berth`                     | a mooring zone around the moored boat (§4.12)                                                       |
| GET/POST    | `/settings`                  | admin only: configuration, what the plugin sees and setup checks; `POST` a patch, then a restart    |
| GET         | `/livechart/discrepancies`   | suspected shoals                                                                                    |
| GET         | `/livechart/csb.geojson`     | IHO CSB export                                                                                      |

All writes go through Signal K's normal authentication: the security strategy and an
admin or readwrite token.

Reads and notifications are open to any readonly client, so they keep the server's directories
and raw errors off the wire. The CSB export, the boat's time-stamped track with its identifier,
is not such a read: it needs readwrite (decision 2026-12-07). Every route is registered through
one guard (`guarded`), so a handler that throws answers 500 through `fail` and never reaches
Express's default handler, which answers with the stack outside production. `GET /status` reports no index directory. Its reasons
(`index.reason`, `engine.reason`, `wfs.lastError`, `chartBox.lastError`), its replaced settings
and mooring zone errors (`settings.replaced`, `mooringZones.errors`, 2026-12-08: a saved setting
may hold a file path and a resource provider's error may name a file), a 5xx reply's reasons
and every notification message go through one sanitizer, `publicReason`
(`src/foundation/public-text.ts`): the text after `failed:` becomes "failed (see the server
log)", where the plugin error already holds it, and each absolute POSIX, Windows (`C:\`, `C:/`)
or UNC path becomes `<path>`, keeping an S-57 cell file's name (`<path>/US5MA22M.000`). A
quoted path ends only at a quote followed by the end or a space whose next word holds no path
separator, so a name holding an apostrophe or a space is hidden whole. URLs,
relative paths, cell names and numbers are kept, and why a saved index could not be read stays
in the index reason with its paths hidden, since that reason is the only place it is reported.
A 4xx reply describes the request and goes out as it is. The plugin status and the server log
keep the full reasons.

### 4.11 Route check, repair and departure window

**`POST /route-check`, request:**

```jsonc
{
  "route": {
    "type": "LineString",
    "coordinates": [
      [22.1, 60.2],
      [22.2, 60.25]
    ]
  },
  "routeRef": "/resources/routes/<id>", // optional alternative to geometry
  "departure": "2026-10-18T07:00:00Z", // optional; default now; within a year of now
  "speed": { "default": 3.1 }, // m/s, or per-leg array
  "xteLimit": 30, // m; default from course settings
  "probability": 0.01, // accept threshold
  "vessel": { "draft": 1.9 } // optional override (e.g. lifting keel up)
}
```

**Algorithm per leg:**

1. Build the corridor `buffer(leg, xteLimit + B/2)`, B the boat's beam: the hull on any track
   within the cross-track limit. No position buffer: a plan reads no GNSS, live or typical (§4.11,
   decided); where the chart places a depth is the chart's own σ, which every corridor query
   counts past the corridor (`chartPosition`).
2. Compute the arrival time at the start and end of the leg; take the water level at the
   worst instant in that interval, since the forecast is evaluated on a 15-minute grid.
3. Query the pyramid to get the worst cells, then refine them against the R-tree hazards.
4. Classify the leg as one of:
   - `ok` — P below the threshold;
   - `marginal` — P between 1× and 5× the threshold;
   - `fail` — worse than that;
   - `unverified` — the corridor touches `NO_COVERAGE`, `UNASSESSED` or `DEPTH_UNKNOWN`.

   `unverified` is shown in its own colour and is never folded into `ok`.

5. A corridor that reaches land fails the leg, flagged `LAND`. A leg whose own line lies over
   land is flagged `LAND_CROSSED` too (`spatial/land-line.ts`), unless that land is at the leg's
   own end: the land tiles the line runs over from an end without a gap, each within twice its
   own width of that end (a tile counts at most 20 m wide), or within 1.5 times the way from
   the end to the nearest water and one tile more. A boat alongside a quay lies in the land tile
   the shore is drawn in, a point put on land leaves it about the nearest way, and a planner
   lets a short leg from a berth carry `LAND` (signalk-route-planner's berth leg); the same leg
   through a breakwater to the water behind it carries `LAND_CROSSED`, which no planner takes.
   The nearest water is looked for within 500 m, nearest tile first; a tile no chart covers or
   whose block is not loaded counts as water, so the end's own land is never longer for it.
   Without that, a destination clicked 30–40 m inside Stenskär's shore, once the Traficom shore
   was drawn at 5 m, had no berth leg the check did not flag as crossing land, and no plan. A leg across ±180° with land in its
   corridor is flagged without the walk.

**Response:**

```jsonc
{
  "checkedAt": "…",
  "charts": [{ "cell": "FI5ABCDE", "edition": 12, "update": 3 }],
  "waterLevelSource": "fmi:composite",
  "legs": [
    { "index": 0, "status": "ok", "minUkc": 1.42, "sigma": 0.21, "risk": 0.0001 },
    {
      "index": 1,
      "status": "fail",
      "minUkc": -0.3,
      "sigma": 0.55,
      "risk": 0.71,
      "worst": {
        "position": [22.15, 60.22],
        "hazard": { "class": "UWTROC", "lnam": "…", "valsou": 1.6 }
      },
      "explanation": {
        "charted": 1.6,
        "catzoc": "C",
        "waterLevel": -0.21,
        "draft": 1.9,
        "wave": 0.12
      }
    }
  ]
}
```

**Repair** (`/route-repair`). For each failing leg:

1. Build a local cost grid around the leg, at the zoom that fits the bounding box with a
   margin. Cost is infinite where P is at or above the threshold, and otherwise
   `1 + α·P/threshold`, so the path keeps away from the margin.
2. Run **Theta\*** (any-angle A\*) from the leg's start point to its end point.
3. Simplify with Douglas–Peucker, rejecting any simplification that makes a leg fail.
4. Return the inserted waypoints only. Existing points are never moved without consent.

The result is a **suggestion**. Freeboard applies it as a dirty draft, and the user decides
whether to save.

**Departure window.** Step the departure time every 15 minutes over the next 48 hours (or
the full forecast horizon), re-checking only the legs whose water level changed. Return the
intervals in which every leg passes. In Finnish waters this matters during low-water episodes
with high pressure and easterly winds; in tidal waters it becomes a full tide-gate planner.

**Navigational warnings.** When signalk-navwarnings runs in the same server, each leg is also
asked for the warnings in force over its corridor between its arrival times
(`docs/rfcs/navigational-warnings.md`, `src/nav-warnings.ts`). The response lists them in
`navWarnings` with the sources serving the route's waters and their state, and each leg names
the keys of its own. A warning never changes a leg's status. Without the service, or when a
query fails, `navWarnings` says they were not checked, and why.

**As built (M2).** A leg is checked in pieces of about max(1 km, 4r), r the corridor half-width,
taken at equal fractions of the rhumb line, the line a Mercator chart plotter draws between the
waypoints, so the corridor follows the leg as drawn and the last piece ends on its end point.
Each piece's rectangle reaches r past both ends, so 1 km pieces of a ±2 km corridor queried the
same water about five times. A course computer may steer the great circle instead: where the
great circle strays more than max(10 m, r/4) from the rhumb line, its own pieces are checked
too, widened by how far it strays from their chords; below that the rhumb corridor is widened
by the gap. Every rectangle is 1/256 wider than asked, since the Mercator chart and the tangent
plane the rectangle is drawn in drift apart over a piece (up to 0.15 % of r, measured to 84°);
a fast-check property holds every point exactly r from either line inside the corridor
(invariant 4).

**As built (M5).** The repair grid has at most 120 cells on its longer side. Each cell is at
least 10 m and at least half the corridor half-width r (xteLimit + half the beam), and the grid
reaches half the leg's length beyond the leg, and at least 300 m and 2r. A cell is blocked when
the corridor around it has P at or above the accept threshold, or touches `NO_COVERAGE`,
`UNASSESSED` or `NO_DEPTH`: a repair must not route through water it cannot check. Costs are
evaluated lazily as Theta* expands. A cell is scored at its centre with the corridor plus half a
cell, so cells much smaller than r read the same water many times: a 10 km leg at ±2 km took
2.5 s on a laptop with 167 m cells. The start and goal cells are scored at the leg's ends with
the corridor alone since the path starts and ends there: on a 30 km leg the cells are 500 m, and
a shoal a few hundred metres from a waypoint, outside its corridor, would otherwise block the
whole search. Opened on that score, they could hide a shoal elsewhere in the cell under the
path's first or last line, so a line out of the start cell or into the goal cell is checked as
a corridor from the end itself over its first 1.5 cells, past the end's cell from whatever
corner of it the end lies in, and blocks when it fails; where the water within 1.5 cells + r of
an end is clear, one query stands for all of that end's lines. The grid's water level is the
lowest at the leg's two ends from the leg's start until the boat could have sailed the grid's
width plus height: a detour is longer than the leg, and on a falling tide the final check reads
its last pieces in less water than the leg's own window. The final check samples the level at
the detour's waypoints, so where the grid's two samples miss a lower level the check refuses
the path rather than passing it.
Simplification replaces a span with its chord whenever the chord passes the corridor check at
the time the boat reaches the chord's start along the path kept before it, at the leg's speed
with the millisecond-truncated chained times of the final check, so no simplification makes a
leg fail, also on a changing water level; it never re-checks the leg's own chord, already
checked as `fail` or `marginal` from that time. A path that still fails is reported with a
reason and no waypoints. Legs are repaired in route order, each checked at the arrival time the
detours before it give, and the response's `route` is the whole route with
every suggested waypoint inserted, checked again from the first leg whose first check is not kept
(from 2026-12-07). The legs before the first leg given waypoints are the route's own at the same
times, and keep their first check up to the first that read a stand-in of a block loading behind
or whose water levels read otherwise at the end of the repair; none keeps it when a living-chart
cell was written or a block read failed during the request, so a route with no leg to repair can
still be checked again. Before, every leg was checked twice, the first time without yielding.
Decision (kept legs' inputs, 2026-12-08; invariant 4): a leg's check records every call it makes
to the input's functions, the low water and the high water a clearance is held to, with its
arguments and answer (`CheckedLeg.reads`), and a leg is kept only while each reads the same again
(`readsSame`). Comparing the low water alone kept a leg under a 6 m bridge `ok` at 0.2 m high
water after the high water rose to 2 m during a later leg's repair, where it fails. The recorded
functions are typed as every function key of `RouteCheckInput`, so one added to the input does
not compile until its reads are recorded too. Both `/route-repair` and `/departure-window` take
the `/route-check` body; the window adds `horizon` (default 48 h, at most 7 days) and `step`
(default 15 min, at least 5 min, at most 1000 departures). Each leg takes the lowest level from
its arrival until one step after it leaves, so a sampled `ok` departure also holds for every
departure until the next sample and a coarse step cannot skip a low water. Leg results are reused across
departures for the same water level rounded down to the centimetre (σ rounded up), and a
departure's legs after its first `fail` are not checked, since `fail` already decides its status.
Decision (invariant 2): with `probability` at least 1e-3, a leg's result is also reused across
levels with the same σ and fallback reason: `ok` at a level holds at any higher level and `fail`
at any lower one. A query may stop at a tile whose P bound is below 1e-4 (`RISK_STOP_BELOW`), so
a direct check can overstate P by up to that much; from 1e-3 up the reused status is the one a
direct check gives, and below it every level is checked directly. One request
repairs at most 10 legs, and the rest are listed with a reason.

Decision (§6 budget, bounded repair): the 200 km² corridor admission bounds a route check but
not a repair: a 47 km leg at ±2 km over 135 000 near-threshold soundings took 2.2–3.4 s on a
laptop. Repair work is therefore counted, never timed (`src/engine/work.ts`), so a request gives
the same answer on any machine.

- The unit is a tile that `minDepthOver` examines (`visits`), plus 32 per query and one per 5
  Theta\* line samples.
- One leg may do 600 000 units (`maxWork`), sized for about 1.5 s on a Raspberry Pi 4. Its
  search stops at 80 % of that and the leg is refused; simplification stops removing waypoints
  at 90 % and keeps the rest. The final check of the path is counted too: a leg whose final
  check cannot start a leg within the limit is refused.
- A refused leg gets no waypoints and a reason naming its worst position as the place to add a
  waypoint, and its own status stays in the re-checked route (invariant 4).
- A request searches no further leg once its repairs have done 1 800 000 units
  (`maxRequestWork`); later legs are listed as "not searched: this request has used its repair
  work limit". Every searched leg runs with the full limit, so its outcome does not depend on the
  other legs in the request.
- A leg can go past its limit by the line checks of one expanded cell (two for each of its up to
  8 neighbours), one chord check or one final-check leg; the corridor admission bounds each of
  these.
- `npm run bench` times an adversarial synthetic chart (135 000 soundings at 3.2–5.2 m over 25 m
  water and a drying wall with a gap) on the built `lib/` in a plain node child process, outside
  Jest's module sandbox. The 47 km leg is repaired at ±40 m in 382 138 units, and refused at
  ±500 m after 480 003 units (1 016 537 without a limit) and at ±2 km after 481 104 (3 593 390
  without a limit). The 10 km leg across the wall's end is repaired at ±500 m in 329 031 units
  and at ±2 km in 238 025. On an i5-8350U laptop a unit took 0.34–0.66 µs over two runs, so a
  leg's 600 000 units take at most 0.4 s there; the Pi 4 is assumed 3–5× slower (§10).

A corridor query costs about
its area, so a route check, repair or window is refused when the route's length times its
corridor width (2 × (xteLimit + half the beam)) exceeds 200 km², and a window when its
departures times that area exceed 1600 km² or its departures times legs exceed 20 000, since a
leg check costs a corridor query however short the leg is. All three yield to the event loop
after each corridor query (the route check, route repair's check of each leg and the repaired
route's re-check), each leg check
or each departure, and route repair also every 256 cells its search expands and after each
simplification check, so look-ahead ticks keep running during a long request. They and
`POST /query` run through one queue after validation: one at a time, at most 4 waiting, and 503
with `Retry-After: 2` beyond that, so concurrent requests do not interleave their slices.
Decision 2026-12-07: the waiting places are shared out (`request-queue.ts`, `QueueShare`): REST
callers, readonly clients among them, wait in 3 places of their own, at most 2 per client
address, and in-process callers (the planning API, signalk-route-planner's searches) in 4 others.
Before, one readonly client re-checking long routes in a loop kept all 4 places full, and every
plan and route check answered `busy` for as long as it ran. The order of turns is unchanged.
Decision 2026-12-07 (queue and the request thread): a job holding the turn marks the work it
awaits in the request thread (`Away`: a route check, repair or window there, a hosted job's
session), and `POST /query`, a light job of at most some milliseconds done in one go, runs
beside it then, also one that was waiting; behind a job on the server's thread it waits its turn
as before. Before, a query waited for a whole session or route check whose work left the
server's thread idle. Once a session of a hosted job (`offload`) has had a turn, the job's later
sessions wait in a share of their own (`RESUMED`), unbounded but for the sessions the job asks
at once: before, a plan with most of its work done was refused `busy` on its next session when
four other requests had queued meanwhile. They take no turn ahead of those. A session refused
for a full queue says when to ask again (`retryAfter`, 2 s, as the REST services'
`Retry-After`), through the request thread too; before, the planning API dropped it. A
request is aborted at its next pause when its client disconnects or the plugin stops, and
answers 503 with the reason, never a partial result. On a laptop a
corridor over 3000 shoals costs 1–3.5 ms per km². `POST /query` is refused when its bounding
box widened by the buffer exceeds 25 km², or when its vertices times that area exceed 150 km²:
every tile is tested against every vertex, and a 499-vertex ring over 25 km² took 0.47 s on a
laptop over the Nauvo cells, against at most 16 ms within both limits.

**Planning API v1.** Decision: full start-to-destination routing lives in a separate plugin,
signalk-route-planner, which builds no chart index of its own (one index per server keeps the Pi
memory budget). While this plugin runs it registers an object under
`globalThis[Symbol.for("signalk-underkeel.planning")]` (`src/planning-api.ts`) and removes it on
stop. `session(params, signal, job)` runs the planner's job in the route request queue with a
session whose `segment(a, b, window?)` is `checkLeg` at the window's lowest water level and whose
`box(sw, ne, window?)` scores the box grown by the corridor half-width with the same threshold,
σ, status rules and water-level fallback as a corridor (`checkFootprint`). A leg inside a box is
then never riskier than the box. A box over 25 km² with its buffer, or a leg whose corridor is,
throws RangeError: their queries run without a pause and cost about their area. A session's
speed, cross-track limit, probability and draft are held to the `/route-check` bounds before it
starts (400), so a non-finite probability can never pass every leg. A query's `window` throws
RangeError when it is not finite, ends before it starts or reaches outside the session's
departure..until (decision, 2026-12-07, invariants 2 and 3): over a reversed window the lowest
level was the lower of its two ends, so a trough between them was missed, and outside the
session's window the region's level was not planned for. The planner's arrival windows
(`plan/timing.ts` `arrivalWindow`) are clamped into departure..until. The session counts the work
its queries do. `defaults()` gives the route check's speed, cross-track limit and probability,
the hull's half-beam (`planningBuffer`) and, while the vessel has one, the `draft` a session
without its own takes (the configured draft, else Signal K `design.draft.maximum`), so a planner
can show the boat's crew what a plan assumes. It gives the `airHeight` such a session takes the
same way (the configured air height, else Signal K `design.airHeight`; absent while there is
none, when the session's bridges and overhead cables are not checked) and `airMargin`, the room
kept above an air height (`vessel.airMargin`). The setup steps' boat step sets both, and the
setup check warns while no air height is set (decision, 2026-12-06: the two settings were only
under the admin page's expert settings, so a boat's crew could not see in Freeboard what its
routes were held to). `routeCheck(body, signal)`
is the `/route-check` service itself, which the planner runs on its final route, so every status
it offers comes from this check (its plan §3, invariant 1). `offload(job, signal)` (feature
`offload`) runs a function of the planner's in the request thread, off the server's own (§6, the
request thread).

**Rules besides depth** (the planner's R4). Decision: the route check, not the planner, holds a
leg to what passes overhead and to the hard rules of the areas it crosses, so a planner's legs
keep their statuses from the check (its invariants 1 and 4). Each cell's `BRIDGE`, `CBLOHD`,
`PIPOHD`, `CONVYR` (conveyors and aerial cableways, from 2026-12-07), `RESARE` and `TSSLPT`
objects are read beside its depth features
(`src/ingest/rule-features.ts`) and kept apart from them, in the index's `rules.json` with a grid
lookup (`src/spatial/rules.ts`; 2 km cells, and from 2026-12-07 a feature meeting more than 64
of them is tested by its bounds on every lookup instead: filed under every cell, a 600 km
restricted area took 349 160 cells, 37 MB and 614 ms on the server's thread at each load),
through every build path the hazards take (survey, reuse, region
builds, the build process's hand-over). An index saved before `rules.json` is not current and is
rebuilt, never read as one with no bridges. `src/engine/rule-check.ts` judges every corridor a
route check, a box or a leg queries, and its status can only worsen the depth status:

**Decision (overhead span, 2026-12-07, the planner's invariant 4).** An overhead object is held
across the water it spans, for every chart source, at index build where land is known
(`src/spatial/overhead-span.ts`, `RULES_VERSION` 5): an overhead line (`BRIDGE`, `CBLOHD`,
`PIPOHD`, `CONVYR`) whose end lies in water is extended along its end segment until it reaches a
land tile or leaves the chart coverage, at most 2 km per end. A point in water, or a polygon whose
every vertex lies in water, becomes the water seen from its centre along 32 rays, each reaching
land, the coverage edge or 2 km, and none shorter than the object's own extent over
cos(π/32), so the chords between ray ends keep the object inside. A line end, a
point or a vertex on land or outside the coverage is left as drawn, so an ENC bridge that ends on
land is unchanged. Water past ±180° is read on the far side, and a spanned object is cut there as
at ingest. A spanned object keeps its charted geometry (`drawn`); a build that takes rules from
a saved index spans them again from it, so a line is never extended twice. Water is a pyramid tile with a finite depth and no `NO_COVERAGE`; a tile whose
block is not loaded is not water, so it stops a span. `checkRules` stays a plain geometry test.
Reason: the FTIA bridge is drawn as a 100 m stub across the navigation line under it, or a 50 m
disk off any line (`ingest/ftia-clearances.ts`, the contract both repositories test against), and
a leg more than 50 m off the line met no clearance: on the Helsinki Open Data Charts index
(`idx-odc-hel`) a 60 m-mast leg 60–150 m beside 4 of its 60 bridge lines met none. An unknown
span is taken wide, toward caution. Measured on four saved Open Data Charts indexes (Helsinki,
Turku, Nauvo, Pargas–Korpo; 113 overhead objects, duplicates included): 66 lines extended, by a
median of 109 m (Turku, Nauvo, Pargas–Korpo) and 194 m (Helsinki), at most 802 m, none to the
2 km limit; afterwards no leg beside a bridge line met no clearance, at a cross-track limit of 0
or 30 m, where 4, 1 and 2 bridges had such a leg before. A long span can hold a leg in a neighbouring
channel that the bridge does not cross; land between them stops it.

**Decision (a blank clearance gives way, 2027-01-01, issue #141).** A leg is held to every overhead
object over it, on any chart, so a bridge whose clearance only the harbour cell states left the leg
`unverified` by the smaller-scale cell's blank. At index build a blank gives way where a cell of a
larger band (an advisory cell ranks below all) draws the same class of object at every part of it,
its area included, within 1 mm at the smaller cell's compilation scale, at most 100 m
(`src/spatial/blank-clearance.ts`, `RULES_VERSION` 6). A stated clearance never gives way, so no
clearance is raised, and a blank that no more detailed cell draws stays. The object is kept in the
index, marked, since a later build may take it from there after the detailed cell is gone; each build
marks anew. Over NOAA's Detroit River cells, 178 of the 282 blanks in the 1:90 000 cells give way, the
Gordie Howe bridge (49.9 m) and the cable beside it (50.2 m) among them; 102 of the others no larger
cell draws. No smaller-scale cell states a clearance below the harbour cell's.

- **Clearance.** Only with an air height (the vessel's, or a request's or session's; the
  configured one holds when a request gives the draft of an otherwise unresolved vessel). A
  bridge's closed clearance (`VERCCL`) when it opens, else `VERCLR`; a cable's or pipe's safe
  clearance (`VERCSA`), which keeps clear of electrical discharge, else `VERCLR`. Less the water's
  rise above the clearance's datum, it must be at least the air height plus the air margin
  (`vessel.airMargin`, 0.5 m unless set, 0–10 m), else `fail`
  with `AIR_DRAFT`. The datum is the object's own `VERDAT`, else its cell's vertical datum; a
  cell with datum areas of its own gives none. The rise is 0 above HAT (VERDAT 30), 0.5 m above a
  high water datum (16, 17, 18, 20, 21, 28, 29), and on
  heights on the cell's sounding datum the highest water over the window above chart datum plus
  2σ (`highestWaterLevel`, each cell datum taken on its own, rounded up in the departure window).
  A clearance with no datum stated, the object's or its cell's, is held to that same highest
  water plus 2σ (decision, 2026-12-03): charts give clearances from mean water or a high water
  and depths from mean water or a low water, so the clearance's datum lies no lower than the
  depths' and the water stands no higher above it than above chart datum. It passes marked
  `CLEARANCE_RISE_ASSUMED`, and one too low at that water is `unverified` with
  `CLEARANCE_UNKNOWN`, never `fail`, since its datum is assumed. Before, 2 m were taken whatever
  the level: the FTIA's bridge register states no datum, and on the Traficom WFS its 6 m bridge
  at Lillholmen, Pargas, closed the fairway to a boat 4 m high at a forecast of 0.1 m. Where the
  water stands more than 2 m above chart datum the rule takes more than before. With a stated
  datum the level cannot be related to, a fallback water level or no source at all, the rise is
  not known: it is taken as 2 m, so a clearance below the air height plus the margin plus 2 m is
  `unverified` with `CLEARANCE_UNKNOWN`, as is an object with no clearance, and a higher one
  passes marked `CLEARANCE_RISE_ASSUMED`, never silently.
  Decision (high water datums, 2026-12-07): the 0.5 m rise above a high water datum is an
  assumption no chart states, so a leg it passes is marked `CLEARANCE_RISE_ASSUMED` too (no
  status changes); before it was `ok` with no flag. In macrotidal water the highest tide stands
  more than 0.5 m above MHW. VERDAT 28 is S-57's higher high water large tide, a high water
  datum, not a highest one: it takes the 0.5 m rise and the flag, where it took 0 before. The
  0.5 m value stays: the cells carry nothing to bound it by.
- **Restricted areas.** `RESTRN` 7 (entry prohibited) fails with `ENTRY_PROHIBITED`; 8 and 14 are
  named (`ENTRY_RESTRICTED`, `AREA_TO_BE_AVOIDED`) and change nothing.
- **Traffic lanes.** A leg in a `TSSLPT` whose rhumb-line course, as the chart draws it, is within
  60° of its `ORIENT` follows it, and one within 20° of a right angle crosses it; any other fails
  with `TSS_WRONG_WAY`. A box has no course, so a lane
  is only named there (`TRAFFIC_LANE`), and a search that plans along a lane the wrong way is
  refused at its legs.

The departure window keys its memo on the high water too, since a higher tide gives depth and takes
clearance. A session takes `airHeight` and lists the objects in a box (`objects(sw, ne)`, feature
`objects`), in lon/lat with their clearance, restrictions or direction and the cell they are from;
a box over 40 000 km² throws RangeError, since the lookup walks the grid over the whole box. A
corridor across ±180° finds the objects on the far side too.

**What a planner keeps to** (the planner's R4c). The index keeps `NAVLNE` leading lines,
`RECTRC` recommended tracks (two-way where `TRAFIC` is 4) and `ACHARE` anchorage areas beside the
rules (`rules.json` version 2, version 3 adding the fairway gap strips, version 4 a line's swept
depth, name and boating route, §4.11; an index of an earlier version is rebuilt), and with the Traficom WFS the Finnish Transport Infrastructure
Agency's navigation lines (`vesivaylatiedot:navigointilinjat_uusi`, CC BY 4.0) as the WFS cell's
`NAVLINE` layer, two-way, each with the draft it is laid out for
(`mitoitussyvays`), read through Charts Provider's proxy when it runs one. No verdict reads them;
a session's `objects` lists them. A failed download of the lines writes the cell without them,
since they are a preference, never a depth, and a line the WFS sends broken is left out. The
boat's own passages are its logged soundings joined into tracks, a gap in time or a jump in
position starting a new one (`src/livechart/tracks.ts`), each with the highest water level it was
sailed at (depth below the surface less below datum); where the log is thinned at low speed
(`src/livechart/csb-thin.ts`), it still keeps a sounding taken at more water than the cell logged
since, so a track's highest level is kept. A track across ±180° is listed cut there. A session lists a
track as a `TRACK` object only where the window's lowest water is known and no lower than that
at every point the track keeps, so the planner is offered it only at water it has been sailed in.
No verdict reads a track: the route check still proves every leg (the planner's invariant 6).

**The FTIA's register on both sources** (decision, 2026-12-03). Open Data Charts now carries the
FTIA's fairway register in Finland (its `odc/ftia.py`): navigation lines as two-way `RECTRC` with
the depth swept (`DRVAL1`, its level last in `INFORM`) and, as attributes S-57 has none for, the
draught designed for (`DRAUGHT`) and the fairway classes (`FAIRWAY_CLASS`, VL1–VL6); leading lines
(`NAVLNE`); restriction areas (`RESARE`, speed and no wake as RESTRN 27 and 13, motor power as 8,
never 7); bridges at the lowest clearance the bridge register and the waterway signs state, drawn
across the line under them. The Traficom WFS cell reads the same layers and makes the same objects
(`ingest/ftia-contract.ts`): `fixtures/ftia-contract.json` is a copy of that repository's
`tests/data/ftia-contract.json`, input and objects, and both test against it, so a boat on either
source holds a leg to the same bridge at the same clearance. The WFS cell leaves out, before the
contract, a feature whose geometry the contract cannot read as it reads its layer
(`GEOMETRY_READ`): the whole geometry of a line, leading line, restriction or opening bridge,
which it writes, and only the first position of a bridge or clearance sign, which is all it reads
of one (2026-12-08). Before, a bridge or sign whose geometry the index could not read past its
first position was left out too, and a 3 m sign drawn as a one-position line left the 6 m bridge
at the same point at 6 m. Numbers are rounded halves up in both
(Python's `round` takes halves to even). The Open Data Charts cell now reads every rule and
preference class the tiles carry (`ODC_LAYERS`, `ODC_READING` 7): a track that states a draught or
a fairway class is a fairway's navigation line, written as `NAVLINE` like the WFS cell's, its tile
pieces joined again by their name, nearest ends first within 20 m, since tippecanoe simplifies each
tile apart and drops a piece across a tile's corner (in the Pargas charts a line's pieces ended up
to 8 m apart). Centre lines are derived only for the swept areas no navigation line runs through,
and a gap in a fairway's swept areas is bridged along its line at the depth the line states, as
the WFS cell's are (`ingest/odc-lines.ts`). A navigation line's design draft of 0 is none stated,
as the FTIA writes it: read as 0 m it had left the line out of every plan (198 lines, 438 km of
them nationwide). A line's swept depth, name and boating route (VL4–VL6) reach the planner as
`depth`, `name` and `boatRoute` (`rules.json` version 4); a line both cells hold is listed once,
from the first cell holding it (`objectKey`). Decision 2026-12-07: `FAIRWAY_CLASS` is read on the
FTIA's scale only on an object whose LNAM names it the register's (`ftia-`, `fromRegister`), the
same test that merges a line two cells hold. Before, any track or line of any chart with the
attribute was read on it, and European inland classes run the other way (IV and up the large
waterways). In Finland every object with the attribute is the register's, so nothing there
changes; the Open Data Charts reading 9 rebuilds the indexes that read it before. With an air height, a leg over data not for
navigation carries `OVERHEAD_ADVISORY_REASON`: neither source charts every bridge and cable, and a
flag would read as closed water to a planner that does not know it, while the leg is unverified
already. The depth survey reads the FTIA's navigation lines beside the depths as its fairway
network (`Survey.fairway`): per cell the greatest draft a line through it is laid out for, its
design draft else the depth it is swept to, NaN where none passes; the planner's coarse route
keeps to the cells that take its draft, as a long trip in the archipelago keeps to the fairways.
A read of the lines that fails leaves the depths standing alone.

**Planning boxes** (the planner's R2). `prepare(region, signal)` answers with an index over which a
box's or leg's corridor lying in `region` is judged on the charts, and `session` and `routeCheck`
over it (`features` lists `prepare`):

- the index in use when it is whole, or when its box (the box service's, else the `box.json`
  saved with it) less the widest chart position reach (`MAX_CHART_BUFFER`) holds the region; its
  sessions answer 503 once the box has moved off the region;
- otherwise a planning box (`src/planning-box.ts`): the region grown by `MAX_CHART_BUFFER`, built
  as a chart box is (`refreshJob`, ENC cells in the box, any Traficom WFS cell and any Open Data
  Charts cell, `src/planning-build.ts`) into
  `planning-index/`, in a build process at nice 19, from the same cell cache.

The box around the vessel comes first (invariant 3 needs it current): a planning build waits while
a chart box builds, is stopped when one starts (the chart box warmer's `beforeBuild`), and starts
again after it; two builds never run at once. One planning box is held at a time and released
after 10 minutes unused; its files stay, so the next build reuses their tiles. Each `prepare`
over a held box takes a handle on it; `Prepared.release`, and a `prepare` refused because its
request was aborted while the region's levels were fetched, give the handle back, and the box is
released when the last handle is back (2026-12-07): before, one plan's release, or one aborted
`prepare`, released the box another plan was using. A handle given back is released for its own
plan at once (`Claim.live`, 2026-12-08): its sessions and route checks, and its queued jobs at
their turn, answer 503 while another plan's handle keeps the box. Before, it went on working
until the last handle was back.

A planning index saved on disk is read back instead of built while it still serves
(`src/planning-restore.ts`). A build that commits records beside the index directory
(`planning-index.held.json`) the region and box it was built for, when, and a stamp of what it
read: every source's name, edition and update, the leaf zoom, the ENC source and the WFS depth
settings, and with Open Data Charts on, the key of the charts meeting the box and the CATZOC
assumed; a build records nothing while that key is not known, or when its charts were not read.
`prepare` for a region that record covers, with today's stamp the same, the record
at most 7 days old (`RESTORE_MAX_AGE_MS`) and the index in the directory written by this version
in the box recorded, loads the index (0.3 s for 1.8 M nodes on a Jetson Orin) where the build it
stands in for downloads and indexes the region again; so a planning box released after its 10
minutes, or lost to a restart, costs a second, not minutes. A build drops the record before it
replaces the files, so a failed one leaves none, and refuses to build (503) when it cannot. It
drops the record only once the index has been kept, after the wait for readers of the released
index (2026-12-07): dropped first, a build aborted or given way to the chart box during that wait
left the files unchanged but no longer readable back, and a WFS region could not be downloaded
again offline. An index that fails to load when read back loses its record (a read error that
may pass, such as EMFILE, keeps it), so it is neither tried again nor kept by the build that
follows. The
cells' stamps are taken as the build begins to read them; a build that finds them changed once it
has committed records nothing, so an index read back never holds a cell older than its stamp. Each
stamp lists the cells directory and reads every cell's header, on the server's thread. From
2026-12-07 one pass of `prepare` reads them once (`onePass`) for the saved index, the kept
ones it looks at and the index a build replaces, where it read them for each; the build's stamps
before it reads and after it commits are read afresh, the latter once for the record and its
change check (a `prepare` that builds lists the cells 4 times, was 6). The size check a
corridor's `prepare` repeats each second while it waits for the chart box lists the cells once
for the wait, and again before a build starts (`ListedCells`).
The WFS depths read back are those downloaded then: 7 days bounds their age, where the box around
the vessel is downloaded again as the boat moves. The index a build is about to replace is copied
first, with its record, to `planning-index.kept/<when it was built>` (`src/planning-kept.ts`): up
to four are kept, the ones built last, none older than 7 days and none a later one covers. A
region the index in the planning index directory does not serve is read back from the kept one
built last that serves it, under the same conditions, from its own directory; a plan in one
region, one in another and the first again then costs one build of each, where it built the first
twice (53 s in the running server, 2.8 s read back). The copy is flushed before its record is
written, so a record never describes a copy cut short, and a build that fails leaves the index
it was replacing among the kept ones. Decision 2026-12-07 (read back beside a chart box build; touches no
invariant): a read-back runs while the chart box builds, from `how.held` and from `prepare`
(once a call, before its wait); only a build waits for the chart box. A read-back uses no build
process, and before, a plan asked during the rebuild every few minutes under way got 404 from
`how.held`, then waited out the rebuild for a second's load. Its memory beside a build: the four
kept planning indexes on the test server (0.75 to 5.7 M nodes, 6 to 26 MB on disk) loaded with
3 to 8 MB of heap and 1 to 2 MB outside it live afterwards, and raised the server's RSS by 45 to
88 MB at its peak (verifying every block), on a Jetson Orin. A build process's old generation
alone is capped at 256 MB on a 1 GB machine, and the index read back would take the same memory
once the build ended; the box it replaces is released first. Judged acceptable on 1 GB. With `how.held` (feature `held`), `prepare` answers only with what serves without a
build, the index in use, the box held or the one read back, and 404 otherwise: a planner plans
on what is there before it asks for more. A planning box's download tries a layer the WFS broke off again
(`WfsDownload.retry`), as a corridor's groups are, the FTIA's lines and swept areas among them:
without it a plan was refused for one dropped response, or made on a cell with no swept fairways. Its area, with its
reach, is at most the chart box's at its cap, (2 · cap)², halved for the run after a build that
reached the heap limit (413 above it), and within the Traficom WFS's span when that source is on.
Each job on a planning box (session or route check), at its turn in the request queue and before
it reads, takes the living chart's adjustments as they are then, with each cell's own catalogue
reference (`carryAdjustments`); taking them only lowers a depth, so a planning box never reads
deeper than the index in use where the boat has sounded (invariant 5). The job is counted on the
box while it runs: a new build waits for it before replacing the files, and a job whose turn
comes after the box was released is refused (503). Its water level relates to the planning box's
own cells' vertical datums (`WaterLevelService.over` with `cells`), by the same rule as the index
in use: the lowest level and widest σ over the datums of its cells. Planning boxes are off when
their directories overlap the configured `indexDir`, and their directory is made at the first
build, so it cannot keep the plugin from starting.

**The session's raster** (feature `raster`, `src/planning-raster.ts`). A planner's shortening
passes test thousands of legs, and each `segment` is a corridor walk: 15 246 of them in a 13 nm
plan, most of its work. `session.raster(x0, y0, cols, rows)` gives instead the status of every
cell of a block of tiles at the pyramid's deepest zoom (`rasterZoom`, the zoom a swept area's
edge is split to, so no tile is finer than a cell), painted in one walk of the pyramid. A cell
is scored as `checkFootprint` scores a footprint that is the cell alone, at the lowest water of
the session's window over the block, with these bits beside its status:

- `RISKY`: its stated P(UKC < 0), to four decimals as a verdict states it, is at or above the
  accepted probability;
- `STUCK`: no water level in the window brings its P under that probability: land, no charted
  depth, or a depth whose P at the window's highest water, with no σ for the level, is still at
  or above it (with the mean UKC at or under zero P is at least 0.5 whatever σ). Without a
  highest water, only land and uncharted ground. At a fallback level the highest is the highest
  the verdicts read, the source's level or the fallback, so a shoal the fallback leaves closed
  is stuck;
- `ASK`: nothing here answers for a leg, which is asked of `segment`: a cell in the bounds of a
  rule object a verdict reads (a bridge, cable or pipe, a restricted area, a traffic lane, a
  fairway gap strip), under a living-chart sounding or in a block of the index not loaded.

At a fallback water level a cell is scored at that level as a verdict there reads (decision,
2026-12-04): one the level clears is `unverified`, never `ok`, and every cell's flags carry
`WATER_LEVEL_FALLBACK`. Before, every cell was `ASK`, so a plan where no level is known asked
the exact check for every box and leg and took about twice the work: the lowest-risk route from
GK Port to Stenskär, 5.5 M work units at a known level, reached the planner's 12 M limit. A
planner that does not plan through water of unknown level finds no such cell passing, as it
finds no such leg passing.

With each cell's flags and the raster's `reach`, the chart position reach of the index's widest
σ, a planner concludes of a leg what `segment` would say: it passes where every cell within its
corridor and that reach passes, since a verdict is the worst of the tiles it counts and a cell's
window holds any part of it; it does not where a `STUCK` cell lies in the corridor; else it asks.
The verdict of every leg offered is still the route check's. Painted blocks are kept per index
(160 of them and 32 MiB of cells, flags and the living-chart cells each met, least lately read
dropped) under the scoring's own values and the count of failed depth-block reads, each with the
living chart's cells that meet it, so a plan's sessions, which differ in their corridor alone,
paint a block once. The 32 MiB is a soft limit: the block kept last stays whatever it counts, so
one block alone can hold more, at most `KEPT_WORST_CASE_BYTES` (`planning-raster.ts`): its
`MAX_RASTER_CELLS` cells and flags, and a living-chart cell everywhere it meets one, edges
included. At a zoom 18 leaf a block 2^18 cells wide and 4 high meets 2^18 × 6 of them, 98 MiB
in all; a 1024 × 1024 block meets at most 1026², about 66 MiB (corrected 2026-12-08: the
66 MiB was stated as the most). A test checks the bound against every block shape at every leaf
zoom. A block costs its walk's visits and a query's fixed work, kept or painted, and the fixed
work alone when a session of the same scope read it before under the same scoring ("A kept block
and a plan's work", below).
Invariants: a raster changes no verdict (2, 4); a fallback level never reads as `ok` and a block not loaded never as passing (3).

**A kept block and the living chart** (decision, 2026-12-07; touches invariant 5). The key held
the adjustments' revision, so a sounding anywhere dropped every kept block of the index, while
a raster reads of the soundings only which cells of theirs meet the block (each asks the exact
check there; `planning-raster.ts` reads no value of them). A kept block now carries the cells
that met it and the revision it was checked at, and serves while the cells meeting it are the
same: by the keys written since that revision (`AdjustmentMap.changedSince`, a log of the
latest 2 048 to 4 096 writes, emptied by `clear`), else by comparing all of them. A test paints
each block served afresh and compares, under random writes, deletes and clears in and around it
(`planning-raster.test.ts`). The same log sends the request thread, and a planning box
(`carryAdjustments`), the keys written since the revision it took instead of every cell; a
thread or box that holds no revision the log reaches takes them all, in place of its own. The
cells a kept block met count against its index's 32 MiB at 64 bytes each (`MEET_BYTES`; a Set of
zoom 18 keys took 37–49 bytes an entry on Node 26), and a block comes off by the bytes counted when
it was kept (2026-12-08): before, they were not counted, and `keepRaster` under a key already held
counted both blocks.

**A kept block and the depth blocks loaded** (decision, 2026-12-06; touches invariants 1, 3 and
4). The key held the block cache's revision, which every depth block loaded or dropped bumps.
An index larger than the cache's 32 MiB then dropped its own kept blocks during a plan: the
planning index from GK Port to Stenskär inflates to 76 MB, a plan there loaded and dropped 86
to 100 depth blocks, and the same plan asked again cost 5.69 M work units; with the revision
out of the key it cost 4.66 M for the same route and loaded none. Now:

- a block painted while a query read a stand-in (`NodeStore.standInReads` changed) is not kept,
  so every kept block was painted from loaded depth blocks alone: it is the answer those blocks
  give whenever they are loaded again, which a stand-in never reads safer than;
- where every depth block is read on the spot when a query reaches it (the request thread, and
  an index with no block compressed to over 256 kB on the server's thread), the revision is not
  in the key. A verdict asked there reads the depth block from the file, so the kept block says
  what the verdict says while the file can be read;
- a failed depth-block read (`NodeStore.readFailures`) is in the key: a block whose bytes are
  bad or whose file was replaced reads as its stand-ins from then on, so every block kept
  before the failure is painted again, and over a stand-in it is not kept. The failure is
  counted when a query first reaches such a depth block: until then a kept block over it says
  what the file said when it was painted, where the revision in the key had it painted again
  as soon as the depth block was dropped. A leg passed on it is still held to the route check
  of the route offered, which reads the depth blocks themselves;
- where a depth block loads behind the query (one over 256 kB reached on the server's thread
  outside a planning session, whose queries read it on the spot: "A session's queries read
  their depth blocks on the spot", below), a verdict reads its stand-ins until it has loaded,
  and the revision stays in the key as before, so a raster there never passes a cell a verdict
  asked at that moment would not.

Tests (`planning-raster.test.ts`): a property over rasters asked with depth blocks loaded and
dropped between, in both ways of reading, holds every raster to the loaded one or a stand-in's
fill and every kept one to the loaded one.

**A kept block and a plan's work** (decision, 2026-12-09). A kept block cost a query's fixed
work (`QUERY_WORK`) and a block painted its walk's visits and that fixed work, so a plan's work
depended on which blocks earlier plans on the index had left kept, and on which of its own had
been dropped since it read them. The planner's work limit is its work: the same request near
the limit could be planned or refused at it by what ran before it in the process, on a
long-running server too. The planner's field trials showed it: `miami-fisher-island-basin` did
653 708 units in a process of its own and 611 742 after `miami-fisher-island-alternatives`, and
`miami-beach-marina` 5 374 877 alone and 5 332 911 after the Miami cases before it in the
trial. Now a block's work does not depend on the kept blocks:

- a kept block states the work its painting did (`keptRaster`);
- `session(params, signal, job, scope)` takes an object the caller keeps for one plan. A block a
  session of the scope read before on the same index, under the same `charge` key (the block
  and its scoring), is charged a query's fixed work, painted again or not; one no session of
  the scope read under that key, its painting's work, kept or not (`chargedFor` in
  `planning-raster.ts`). The charge key is the request's alone: the failed reads and the load
  revision, which say whether a kept block is still good, are left out. A painting loads the
  depth blocks it reaches, which moves the load revision, and the kept key holds that revision
  where a depth block loads behind (`loadsBehind`): with it in the charge, a block read twice by
  one plan was charged twice on an index nothing was read from and once after a plan that had
  loaded those depth blocks. A session without a scope is charged the painting every time. The
  request thread's sessions charge the same, the scope staying in the thread with the hosted
  job.

The kept blocks still save the time: a plan after another on the same index reads them instead
of painting. Under this decision alone, a plan on an index nothing was read from does the work
it did before, except where it painted a block twice under one charge key (the block dropped
from the kept ones, or kept under a load revision that has moved since): charged its painting
twice before, once now. The planner gives each plan one scope (its decision of 2026-12-09). A
planner that gives none is charged every read of a block at its painting: on five stored routes
over Open Data Charts indexes, each planned shortest and along the lines, the last plan of each
did 0 to 30 % more work than with a scope, for the same routes. Tests
(`planning-raster.test.ts`): a property over plans of sessions reading raster blocks at random,
some off the chart at 2 MiB each so the 32 MiB kept per index drops some, asks a plan after up
to three others on one index and on a copy nothing was read from, and requires the same work for
every read and every session; a second property, below, does the same where a depth block loads
behind. A hosted job's sessions of one scope are charged as the server's thread charges them
(`planning-offload.test.ts`).

**A session's queries read their depth blocks on the spot** (decision, 2026-12-09). With the
charge kept apart from the kept rasters, one dependence was left. On the server's thread a depth
block compressed to over 256 kB loads behind the query, which reads its stand-ins until it has
loaded. A raster, box or leg there visited the stand-in alone on an index nothing had loaded,
and the subtree once anything had loaded the block (an earlier plan, the vessel's look-ahead in
`block-keeper.ts`, another query): on the test fixture 40 against 82 units for a raster, 80
against 216 for a box and 93 against 154 for a leg. On the fixture its verdict differed too:
`unverified` on the stand-in, the chart's on the block.

A cost that does not read the block was looked at and not taken. A query's work counts the
nodes its walk visits, and which nodes a raster, a footprint or a leg reaches under a resident
tile (`DEFAULT_LAYOUT`, `pyramid-blocks.ts`) is in the block alone. The block table holds each
block's node count, so a cost from it, or from the cells a raster paints, would estimate a
query's visits rather than count them, and would change every work figure and the work limit's
calibration. Subtree counts per resident tile stored in the file would still be an estimate
where a query covers part of a tile, and would need every index rebuilt.

Instead a session's queries (`sessionFor`) read every depth block where they reach it, whatever
its size (`NodeStore.readingOnTheSpot`), as the request thread does (`THREAD_CACHE`). Which depth
blocks were loaded no longer changes their answers or visits, and a session counts the same work
on either thread where both read the same depth blocks. A block whose read failed still reads
as its stand-ins, and a walk descends it as before (`reachesUnloaded`, invariant 3). The cost is
the server's thread waiting while such a block is read, whenever a session reaches it unloaded,
as it is again once the 32 MiB block cache has dropped it. On the ARM host of the trials blocks
of 94 to 124 kB compressed read in 3.4 to 9.6 ms; none over 256 kB was measured. None of the
four Open Data Charts indexes of the stored routes has a block over 256 kB (the largest 124 kB),
so their plans read as before and do the same work. The route check of the route offered still
reads stand-ins where a block loads behind: never safer than the loaded answer (invariant 4),
and not in the planner's work. Tests: the second property above asks rasters, boxes and legs at
the centre of the fixture's depth blocks, its largest loading behind, with depth blocks loaded
behind between the plans before and the plan (`planning-raster.test.ts`); a walk reading on the
spot answers as the store held whole, and one over a block set aside reads its stand-ins
(`block-cache.test.ts`).

**Corridors and the depth survey** (features `corridor` and `survey`). A trip longer than a
planning box holds, 50 nm across the archipelago for one, is planned in a corridor. The planner
asks for a depth survey of the trip's region, `survey(region, cellMetres, signal)`
(`src/survey.ts`, `src/survey-worker.ts`): a grid of cells of the size asked for, at least 50 m,
coarser where that would pass a million cells. Each cell holds the deepest bound (`DRVAL2` of a
depth area, the dredged depth of a dredged area) and the least bound (`DRVAL1`) of the charted
areas touching it, NaN where none does. Both are bounds of those areas alone: a cell an area
touches at a corner may be land or uncharted elsewhere, and soundings are not read, so neither
proves a cell clear. It is made from the Traficom WFS (501 without it) in the build process, in
the same turn as planning builds, giving way to the chart box. Its memory is bounded whatever the
region (at most 25 000 km², 413 above it): the areas are read a part at a time and marked on the
grid, never held whole, and one request is in flight at a time, as the WFS stalls concurrent
requests at times (`src/survey-worker.ts`). The last survey is held, and reused for a region inside it whose cells are as fine or
coarser. It is optimistic by design: it only chooses where to look, never a verdict.

The planner finds a coarse route on the survey and asks `prepare(region, signal, corridor)` with
the corridor's boxes, at most 400 of them within `region`, none overlapping. The planning box
downloads the Traficom WFS for the boxes alone, nearby boxes together to keep the downloads few,
and writes one cell whose coverage and assumed quality are the boxes, its areas clipped to each.
Queries are judged on the charts in the boxes; past them, in `region`, the index reads no
coverage. Its area is the boxes' sum, not their box's, held to the same cap as a planning box,
so a corridor 3 km wide along a 50 nm trip fits a 2 GB machine. With S-57 cells in use the build
spans the whole box, which is then the area held to the cap. An index already held that covers
every box is given instead, and judges on the charts across all it holds.

**Swept fairways.** The Traficom WFS charts a fairway as part of the depth area
around it: Sattmarkssundet at Pargas is one 0–3 m area, read at 0 m, though the FTIA has swept its
boat route to 2.7 m. With the FTIA's lines the WFS cell takes the FTIA's fairway areas at their
swept depth as `DRGARE` (`ingest/wfs-ftia.ts`). An ENC's depth and dredged areas never overlap,
so where a cell's dredged areas cover a tile, alone or side by side, its `DEPARE` gives way to
them (`spatial/give-way.ts`), and the tile is `DREDGED`; soundings, rocks, land and other cells
stay. A tile across a dredged area's edge over its cell's depth area splits to `edgeZoomFor`
(leaf zoom + 2, at most 22): at the leaf zoom alone a 19 m tile across the edge keeps the bank's
0 m, and the fairway is 25–50 m wide. A route check's leg and a planning session's box are read
three ways where they apply, the lowest risk standing (`engine/route-check.ts` `heldSteps`,
`engine/held-box.ts`): through the index; in swept or dredged water all through, when the corridor
touches any (a query's `sweptOnly` descends split tiles carrying those flags, which are their
children's union, so a corridor inside the sweep reads it, not the bank a tile across its edge
holds); and held to a fairway gap strip where it lies inside one (below). Which readings apply
follows from the corridor alone, never the draft, so the risk stays monotonic in it (invariant 2).

Decided, replacing pilotage and every position buffer in a plan: a route check's corridor, and a
planning session's, is the cross-track limit and half the hull's beam (`model/vessel.ts`,
`hullBuffer`), the hull on any track within the limit, and nothing else. The chart's positions
carry their own σ, which every corridor query counts past the corridor (`chartPosition`); a GNSS
reading, live or past, is no property of the water. A plan is sailed later and elsewhere than it is
made: one HDOP reading of 0.6 for 0.5 had turned Pargas–Nagu from 13.96 into 19.96 nm, and the
fix's history did the same a day later. The GNSS is the look-ahead's, underway, where the least
position buffer and kp · σ of the fix hold (§4.7). On a leg of the active route in swept water
(`pilotage-watch.ts`; the course API's `activeRoute`, any route, planned or drawn), the leg's room,
how far the swept water reaches past the hull (`engine/room.ts`, found by halving to 0.25 m up to
the least position buffer), is held to the live fix: kp · σ of the fix wider than the room, or a
failing integrity check, raises `notifications.navigation.underKeel.pilotage` at `warn`: steer by
the marks and slow down.

Decision (pilotage measure, 2026-12-07): a leg's room is measured over the ticks after the boat
reaches it, each tick reading corridor pieces until `MEASURE_MS` has passed and going on from
where the last left off (a read under way when that time passes ends first: the limit is checked
between reads, 2026-12-08), and each swept test ends at the first corridor piece that is not
swept; through a fairway gap, at the first stretch or span held to the strip that is not
(2026-12-08: the read went on past an unswept held span). Until the room is measured the leg has
no verdict and the pilotage notification stays as it was. A measure belongs to one leg: on any
other leg it is dropped before that leg is read (2026-12-08), so a boat back on a leg measured
wide or not swept clears the notification; before, the other leg's measure stayed pending there
and kept an earlier warning up. Before, the first
tick on a leg measured all of it at once, inside the tick: about seven corridor reads per
kilometre of swept water, for an active route of any length (a hand-drawn route meets no route
check limit), and once more after every index swap. The room is the same; on a long swept leg its
warning comes some ticks later. The test fixture's first measure of a 280 m leg took 69 ms.

Decided, on the same ground: nothing a plan reads is a measurement of the moment. Its wave
allowance is the request's `waveHeight` or the configured **Planned significant wave height**,
never `environment.water.waves.significantHeight`, which the look-ahead and the UKC tiles of now
keep. Its water level is the forecast over the hours the boat is on each leg, its departure the
request's; the boat's own tracks only lower a route's cost and the living chart only adds
caution (invariant 6); mooring zones act on the look-ahead alone.

The FTIA leaves a fairway's areas off under a bridge: at Lillholmen its boat route 3530 is swept
to 2.7 m (MW2020) both sides and nothing is published for the 70 m between, where the Traficom WFS
charts the 0–3 m band of the banks. The FTIA's areas are written as `SWPARE` beside their `DRGARE`:
a tile the sweeps cover, alone or side by side, is `SWEPT`, and where the least of the sweeps
reaching it is its least depth, that depth's σ is the sweep's (`sweptDepth`). Through the gap only
the navigation line carries a guarantee: its safe clearance depth (`haraussyvyys`) is the depth
the fairway authority keeps the line clear to and answers for (Traficom's depth instructions,
2021), and a line that states none gives its design draft, the static draft of the vessel it is
laid out for, less than that depth by the gross under-keel clearance (0.2–0.6 m on a boat route).
No width around the line is guaranteed there, and none can be bounded: neither the FTIA's WFS
(lines, fairway areas) nor the Traficom WFS (depth areas, dredged areas, soundings) publishes the
fairway's extent inside the gap, so no polygon can hold a strip to the fairway. Where one
navigation line runs from a swept area into another within 150 m (`ingest/fairway-gaps.ts`), the
gap gets a strip along the line, each side the narrower of the two areas' widest cross-section
within 20 m of the gap and at most 10 m (an opening may be narrower than the fairway), at the
line's safe clearance depth or the least swept depth of the areas it reaches into, whichever is
less. A line along an area's edge has no width on the edge's side, so it gets no strip, and a line
that leaves an area and comes back into the same one (a hole in it, or one of its parts) gets none
either. A hole of an area the strip reaches into bounds its width on that side anywhere along it,
and a gap in such a hole gets no strip; nor does a strip whose ring holds part of a hole the
cross-sections pass by, as where the line turns. Every area the strip's ring meets, beside the line
or under it, touching included, counts for its depth and reference level. The FTIA gives each line's and area's depths from the
reference level it states (`vertaustaso`: the mean water of an epoch, MW1990 to MW2025 off Turku,
or N2000), and the cell keeps every depth as given, the Traficom WFS's stating none (§4.5: the
cell states no datum), so a strip is made only where the line and every area it reaches into state
the same one.

The strip is the line's guarantee, used only where a corridor lies inside it. The cell keeps it
apart from its depths, as `FAIRWAYGAP`, which the index keeps with its rules (`rules.json`) and
never builds into a tile: a corridor reaching past the strip reads the gap at its charted depth,
0 m at Lillholmen, as it would without the FTIA, and refuses the passage. A check holds the stretch
of a leg whose corridor (the cross-track limit and half the beam each side) lies inside the strip
to the strip's depth at the swept σ, `SWEPT`, and checks the corridor before and after that stretch
through the index, swept or dredged all through (`engine/gap-strips.ts`, `engine/leg-depth.ts`);
a box is held to it only when its footprint lies inside one strip. The leg must keep to the line:
its corridor is off the line by at most the strip's half-width less its own, so a hull and
cross-track limit as wide as the strip's half-width close the gap; the planner's narrows, at no
cross-track limit, keep to it with the hull alone. Such a leg is flagged `FAIRWAY_GAP`, the
skipper's cue to keep to the line between the marks. The corridor before the stretch reaches its half-width
past the point the stretch begins, itself at least that half-width inside the strip's end, so the
strip reaches 30 m back into each area while the line is in it: twice the widest corridor it can
hold (10 m), a tile of the edge zoom across the area's end (about 5 m at 60° N) and the sampling.
Past the 20 m its width is taken from, the strip is no wider than the areas holding the line. A
strip is not used where a charted sounding, rock, wreck or obstruction in it is shallower than its
depth, where the index has land, no coverage or drying water under the stretch, or where the
living chart adjusted a tile under it; past the narrow corridor the chart's position spread is not
counted inside the strip, whose width the hull and cross-track limit decide. Rules (bridges' clearances) hold over the
whole corridor as on any leg. Decided, beside invariant 1: `minDepthOver` is unchanged, since the
strip is none of its source features, but a verdict reads a strip's stretch at the line's safe
clearance depth where the chart reads shallower, on the FTIA's guarantee for the line, the live
fix held to the leg's room underway (tested in `__tests__/spatial/swept-fairway.test.ts`).

Later: a strip could be narrowed or confirmed by evidence of passages, vessels of known draft that
AIS shows have passed through the gap (draft and track from their static and position reports);
and the boat's own soundings could lower one, which they do not now: the living chart adjusts a
cell only where it reads shallower than the chart, and the gap is charted at 0 m.

Decided, against invariant 1 as written: within one cell, a depth area that the cell's own
dredged areas cover over a tile is not a source feature of that tile, so `minDepthOver` may
return the dredged depth there though the depth area reads shallower. An ENC never overlaps the
two, so its answers are unchanged; the Traficom WFS cell is the one that does, its depth area a
generalised band over the channel the FTIA swept. Every other source feature, soundings, rocks,
land and other cells' areas, still bounds the depth (`spatial/give-way.ts`, tested in
`__tests__/spatial/swept-fairway.test.ts`).

### 4.12 Mooring zones

A mooring zone, a silent area to the user, is a Signal K `regions` resource the skipper chose:
named in the configuration from the setup page's list, or drawn around the boat by `POST /berth`.
In one, `warn` and `alarm` are published as `alert` with the zone's name in the reason, never as
`normal`.

**As built (M4).** Suppression applies to the published state after hysteresis, because it changes
the state, not P. It never lowers a warn or alarm on a tick whose position buffer is capped
(`capped` on the result, §4.8), whether the chart or the cap raised it: the capped footprints
understate where the vessel can be, so the rings a zone is tested on do too. A zone matches the
footprint rings alone, so it applies without a fresh heading or COG, as at a berth. A region whose
ring is not closed is reported and not loaded: reading its last point as the closing repeat would
drop a vertex and could enlarge the zone. The regions are listed every minute, and a chosen one
that is not in the list at two reads in a row was deleted: the plugin forgets its id, without an
error, and the next save of the settings leaves it out. It saves none by itself, which could cross
a save of the user's. One miss is not enough, since at a server start the regions' storage can come
up after this plugin. A list that cannot be read is an error and drops nothing.

**Decision (moored in its zone, 2026-12-30, issue #137).** A mooring zone also covers a negative
mean UKC within `certainWithin`, charted land included, unless `navigation.state` says the boat is
not moored. It is published as `alert`, never `normal`. At a berth the chart draws as land the
alarm sounded for as long as the boat lay there, and an alarm that never ends hides the next one. A
boat under way can run aground inside its zone, so there the alarm sounds while the state says so.
The state alone silences nothing: signalk-autostate also says `moored` of a boat that drifts less
than 100 m in 10 minutes. Whether the boat lies still is that plugin's to tell and is not worked
out here. No zone counts while the state is anything but `moored`, nor while a fresh echo sounder
depth is less than the draft, the wave allowance and the margin take. Every risky footprint must
lie in the zone, so a boat that leaves it sounds at once. A capped tick (§4.8) is never lowered.
`POST /berth` (readwrite) draws the zone: a region 20 m past the hull around a moored boat, saved
in the settings without the restart that would sound the alarm again. The panel offers it only
while it would silence what sounds (`mooringZones.offer` in `GET /status`). `DELETE /berth` takes
the berth the boat lies in away again, region and setting (`mooringZones.berth`). It knows a region
it made by the description it wrote on it (`BERTH_TEXT`), so it never deletes one the skipper drew.

**Decision (two ways to silence, 2026-12-31).** Only an area the skipper chose silences a warning:
one the berth button draws, or a region of their own. Acknowledged passages are removed. They kept
a known shallow spot quiet while the heading, the level and the draft were as when acknowledged,
but only through `POST /acks`: no page had a button for it, and a third way made it hard to say
what silences the alarm. An `acks.json` left in the plugin data directory is not read. A zone
counts unless `navigation.state` says the boat is not moored (2027-01-01), charted land included.
Asking for `moored` itself sounded the alarm at the berth after each server start, until
signalk-autostate published a state. The price is that a zone is silent under way, too, where
nothing ever sets the state; its edge still ends the silence.

### 4.13 Living chart

**Inputs.** Any of these, configured per source:

- `environment.depth.belowTransducer`;
- `environment.depth.belowSurface`;
- the Wi-Fish sonar depth output.

**Each sample goes through these steps:**

1. **Quality gate.** Keep the sample only if fix type is 3D, HDOP < 2 and the depth is valid
   (no roll gate, §4.6).
2. **Datum reduction.** `z_datum = depth_belowSurface − waterLevel(t)`, using the
   observation, not the forecast.
3. **Position correction.** Correct for transducer lever arm and heading.
4. **Cell update.** Update the z18 cell's running posterior:
   - Normal–Normal conjugate update;
   - the prior comes from the chart (`dMin`, `sigmaD`);
   - measurement σ = 0.1 m + 1 % of depth + water-level σ.
5. **Discrepancy check.**
   - **Trigger:** after at least N = 5 samples, on at least 2 separate passes, the posterior
     mean is shallower than charted `dMin` by more than 2σ.
   - **Action:** create the note `/resources/notes/underkeel-shoal-<quadkey>` with the
     evidence.
   - **Effect on the model:** the cell gains the `LIVECHART_ADJUSTED` flag and its
     `dMin` is lowered (never raised).
6. **Export.** Optional IHO CSB GeoJSON, with a vessel identifier and sensor metadata. The
   user decides whether to submit it; nothing is uploaded automatically.

**As built (M5).** The living chart is off by default and reads one depth path
(`belowSurface`, or `belowTransducer` plus the configured transducer depth). The gate needs a
known HDOP below 2, a satellite `methodQuality`, a depth of 0.3–200 m, a
position measured within 2 s of the depth and a water level that is not a fallback. Cells are the pyramid's z18 tiles (z = leaf zoom when the
leaf is coarser); the prior is the cell's charted depth and σD without adjustments, and a pass
starts after a 10-minute gap. On an index read block by block the prior is read only from a
loaded block, never from a block's stand-ins (§4.3), which can put it metres too shallow or
leave the cell uncharted. A cell whose block is not loaded is left unsettled: one restored or
rebased while unsettled has no prior and is not judged, and one first sounded while unsettled
keeps the stand-ins' prior, which is never deeper than the chart's. A background settler loads
those blocks one at a time, rebases the cells onto their chart priors in slices of 1 000, gives
their adjustments the current cell reference and judges them again; a block that cannot be read
is tried again at the next save check, and a rebind or stop ends the run. Its first slice runs
in the next turn of the event loop, never in the start, rebind or sounding that asked for it. A
rebind prepared in slices waits for each cell's block. Until a cell is settled it has no prior
and no cell reference (−1), so its adjustment names no ENC cell rather than the cell that number
had in another catalogue; its suspected-shoal note waits, and once a cell with an adjustment is
settled its note is brought up to date, which after a start rewrites each note once.
`GET /status` counts the unsettled cells (`livechart.unsettled`). A confirmed discrepancy sets a
z18 adjustment that every query takes beside the chart, through `minDepthOver` and the UKC tiles,
so look-ahead, route check, `/query` and the overlay all see it. Adjustments only ever lower a
cell; later deeper readings leave it as it is. Notes are written with
`resourcesApi.setResource("notes", …)`. A note is rewritten when the cell's adjusted depth drops
to a lower 5 cm step or its σ rises to a higher 1 cm step, at most once per cell every 5 minutes:
a change inside the 5 minutes is
written with the latest values once they are over, and on stop. The note shows the depth
floored to 5 cm and σ raised to the next cm, so it never shows the cell deeper or surer than
the posterior; the adjustment itself keeps the exact values. Adjustments are kept in
`livechart.json` beside the index, the cell posteriors in `cells.ndjson` and the last 20 000
accepted soundings in `soundings.ndjson` (no database dependency). Decision (user, PL1): the
save schedule is no longer "at most once a minute" for one file holding everything, which
rewrote 3.2 MB per save once the soundings filled, 192 MB/h of SD-card writes. Soundings are
appended to `soundings.ndjson`, one per line, every minute; once the file would hold more than
40 000 lines it is rewritten with the newest 20 000. Cells and adjustments are saved every
10 minutes, and within 10 s of an adjustment being added or moving a 5 cm depth or 1 cm σ step;
everything is saved on stop.

Decision (PL1 amendment, 2026-10-27): the CSB export log is thinned at low speed. A 10 Hz
sounder on a moored boat logged 36 000 soundings an hour, so the 40 000-line file was rewritten
every 33 minutes. Below 1 kn SOG, or with no fresh SOG, `soundings.ndjson` keeps one sounding per
cell per minute (`src/livechart/csb-thin.ts`); at 1 kn and above it keeps every one. Every
accepted sounding still updates its cell posterior, so discrepancies and lowered depths are
unchanged (safety invariant 5; `__tests__/livechart/csb-thin.test.ts`). `GET /status` counts the
soundings left out of the log as `livechart.csbThinned`.

Decision (PL1 amendment, 2026-10-24): the cells are appended and bounded. With every cell
rewritten at each save and none ever dropped, a boat at anchor rewrote every cell it had ever
sounded every 10 minutes, and a start read a chart prior for each of them, which for a long
history blocked a Raspberry Pi 4 for seconds. One cell per line is appended to `cells.ndjson`
for each cell sounded since the last save, the last line for a cell holding it, and
`livechart.json` (zoom and adjustments) is rewritten only when those change, so a boat at
anchor writes about one line per 10 minutes. Once `cells.ndjson` would hold more than twice as
many lines as the larger of its cell count and 1 000, or after cells are dropped, it is
rewritten with the current cells. The posteriors are bounded: once more than 10 000 cells could
be dropped, the ones last sounded longest ago are dropped until 9 000 such cells remain, at the
10 s save check. A cell is never dropped while it has an adjustment or waits for its chart
block. A cell that has read 1σ or more shallower than a chart prior it was judged against
(`PROTECT_Z`) and has not yet had 5 samples over 2 passes is a shoal waiting for its evidence
(`gathering`). Such cells are bounded apart from the others, by the same 10 000 and 9 000, so
they are kept among ordinary cells even after the index box has moved away from them, and a
steady error that marks every cell of a passage still cannot grow them without end. A cell
with its evidence that is not a discrepancy is an ordinary cell. Dropping a posterior never makes a query deeper: the adjustment is kept on
its own and only ever lowers the cell, and a dropped cell sounded again starts from the chart
prior (invariant 5). The one cost is that a later, deeper chart edition is not compared with
soundings that were dropped for agreeing with the chart. `GET /status` counts the dropped cells
(`livechart.dropped`).

The saves run on a 10 s timer, not in the depth-delta callback. A power cut can lose up to
10 minutes of posterior evidence that is not yet a discrepancy and up to 1 minute of soundings,
and an adjustment's lowering within its 5 cm step, never an adjustment added or moved a step
more than 10 s before. Each write is fsynced, file then directory, and a rewrite goes through a
temporary file and a rename. At start the adjustments apply at once; the cells are read without
computing any chart prior and wait, like cells whose chart block is not loaded, for the
settler, which moves them onto the current chart and judges them. `livechart.json` stays
version 1, so an older version still loads its adjustments and starts its posteriors afresh. A
`livechart.json` that holds cells (from a version that kept them there, or written while
`cells.ndjson` could not be) still loads; for a cell in both files the copy with more samples
is kept, and the cells stay in `livechart.json` until `cells.ndjson` has been rewritten whole.
A `livechart.json` from a version that kept the soundings in it still loads; its soundings move
to `soundings.ndjson` at the next save, and are written back into `livechart.json` with the
state until a log save holds them, since that file is their only copy until then. A failed save
is reported and retried at the next scheduled one, and a malformed file is skipped entry by
entry rather than stopping the plugin; a file that did not load whole (bad JSON, another
version, malformed entries, cells at another zoom, malformed `soundings.ndjson` or
`cells.ndjson` lines) is first renamed to `<name>.bad-<ms>` and reported, so no save overwrites
it, and if it cannot be renamed it is not saved over at all: a `cells.ndjson` that cannot be
renamed has its cells saved in `livechart.json` instead, and if `livechart.json` cannot be
renamed neither file is saved. A last `soundings.ndjson` or `cells.ndjson` line cut short by a
power cut is skipped and reported, and the file is rewritten whole at the next save. An empty
rewrite writes an empty file, not a lone newline that would read back as a malformed line.
`livechart.json` and each `cells.ndjson` line record their living-chart zoom; after a leaf-zoom
change the adjustments are mapped onto the new zoom (a coarser cell takes the lowest `dMin` and
largest σ of the cells in it, a finer cell copies its parent's) and the posteriors are dropped.
`GET /livechart/discrepancies` gives `charted: null`, and the note reads "(not charted)", for a
cell the index in use gives no depth, as after a rebind onto an index that does not chart it;
the adjustment stays. A cell still waiting for its chart block is marked `pending: true`
instead, its `charted` null because the chart is not read yet. The CSB export
(`GET /livechart/csb.geojson`) is B-12 GeoJSON of depths below the transducer, with the
transducer depth as the sounder's `draft`; it is never uploaded.

**Rule:** own soundings may make the chart _shallower_. They make it _deeper_ only after the
user confirms, per cell group, in the UI. A faulty transducer must never be able to switch
off a hazard.

### 4.14 Plotter Extensions manifest contribution

The plugin contributes a `plotterExtensions` resource. Two parts of it already exist in the
API:

- an **`overlays.data`** layer for the UKC heat tiles, which needs nothing new in Freeboard;
- a **config panel** (iframe) for vessel model, water-level source and thresholds.

The plugin also declares the **new `services` section** described in §5.1.

```jsonc
{
  "signalk-underkeel": {
    "name": "Under-Keel Awareness",
    "version": "0.1.0",
    "apiVersion": "1",
    "requires": [],
    "optional": ["overlays.data", "panels.iframe", "x-freeboard.services.navigationSafety"],
    "panels": [
      {
        "id": "settings",
        "title": "Under-Keel Settings",
        "type": "iframe",
        "url": "/plotterext/signalk-underkeel/settings.html",
        "lifecycle": "onOpen"
      }
    ],
    "overlays": [
      {
        "id": "ukc",
        "title": "Under-keel risk",
        "type": "data",
        "band": "aboveCharts",
        "visible": false,
        "opacity": 0.6,
        "minZoom": 11,
        "configPanel": "settings",
        "style": "/plotterext/signalk-underkeel/ukc-style.json"
      }
    ],
    "services": {
      "navigationSafety": {
        "apiVersion": "1",
        "base": "/plugins/signalk-underkeel/v1",
        "provides": ["lookahead", "routeCheck", "routeRepair", "departureWindow", "query"],
        "statePath": "navigation.underKeel",
        "notificationPath": "notifications.navigation.underKeel"
      }
    }
  }
}
```

**As built (M3).** The overlay's `style` points at `/plugins/signalk-underkeel/v1/ukc-style.json`,
which the plugin serves; the `/plotterext/...` paths above are placeholders until the settings
panel exists. Tiles below zoom 11 are empty. Each tile is drawn from at most 64 × 64 pyramid
cells; a cell coarser than that is classed by its bound (shallowest depth, widest σ), so the
overlay never shows water safer than any point in it. A fallback water level draws no cell as
`clear`.

**As built (Phase 10).** The manifest declares the UI of the Phase 10 decision (§1). Its pages
are served from `public/` at `/plotterext/signalk-underkeel/`: the `/plugins/*` paths need an
admin login, and an extension page must load without one. A path that decodes to a NUL byte
names no page and goes on to the next handler, as any unknown path does. The bus client is
copied from `signalk-plotterext-bus` into `public/vendor/` at build time.

| Contribution                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| background `live` (runtime.html)   | fetches `/envelope` on each new `envelopeRev`, clears it after 15 s without one, on `off`/`unknown` or a failed fetch, and polls every 3 s without a Signal K stream or when subscribing to it fails; checks the routes on the chart on each `route.*` event (debounced 1 s), every 60 s and after a plugin restart, one route at a time with a 30 s timeout and again after `Retry-After` when the server answers 503 busy, drops the results of routes the host no longer lists and, for a hidden route, a re-check queued behind the running one, and writes the results to host state in compact form (per leg index, status, minimum UKC and P) once per re-check of all routes, the overlay still drawn when that write fails; refreshes the `ukc` tiles the plugin's change list names, polled every 15 s and after each 1 cm water-level move, all of them when the state enters or leaves `off`/`unknown` and after a restart, and while the list does not answer all of them on a 1 cm fall or 10 cm rise of the water level or a change of its source; fetches nothing while the page is hidden, and on return withdraws the envelope until a current one arrives and asks for tile changes and route checks at once |
| overlay `lookahead`                | envelope fill, outline, dashed central track and the worst footprint, coloured by state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| overlay `routecheck`               | route legs coloured `ok` / `marginal` / `fail` / `unverified`; every leg of a result older than 3 min, or without a receipt time, `unverified`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| overlay `ukc`                      | the M3 UKC tiles, off by default                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| widget `status` (2×1)              | state colour, minimum clearance in the host's depth unit, time to shoal and the reason, Unknown with no numbers 15 s after the last `state`; a tap opens the panel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| panel `details`                    | advisory note, state, water level, the WFS notice when that source is on, and a leg table per route with its age and re-check; a result older than 3 min reads "out of date"; **Open setup** loads `setup.html?from=details` in the same panel, with a link back (§4.15); the widget, the panel and setup show the day, dusk or night scheme of `theme.css`, night while the host's `nightMode` is on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| button `open-details` (mapToolbar) | toggles the panel                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

`requires` is empty: on a host without a capability, the page that needs it shows less and
says so.

**UKC tile refresh.** A tile's classes hold over a range of the threshold depth: each cell's
class changes only where P crosses the alert or warn level, and P rises with the threshold
(invariant 2). The tile route records, per tile served, the range over which every copy
served is right (to 1 µm short of each crossing). Each tile is drawn at one of two water levels,
inside the level source's reach or beyond it (§4.5). `GET /tiles/ukc/changes?epoch=&rev=` lists,
since the client's cursor:

- the tiles whose range the threshold of their own level has left;
- the tiles in which an own sounding changed a cell;
- the tiles that a moved forecast point carried across the reach edge;
- the tiles within the store's widest chart reach of a pyramid block loaded or dropped after
  the tile was drawn (a tile drawn while its block was out read the block's stand-ins, §4.3). A
  small block the tile's own drawing read on the spot loaded before the tile was served, so it
  does not list that tile; a large block read off the event loop finishes later and does.

Any other tile input changing answers `all`: σ, risk levels or the fallback flag of either
level, the reach appearing or going, or the index. A restarted server, or a cursor older than
the 4096 tiles kept, also answers `all`. The runtime refreshes exactly those tiles. A tile left
unlisted is byte for byte the tile the server draws now (`__tests__/ukc-tile-feed.test.ts`).

**UKC tile chart position.** A slot takes the class a query there would give it from the cells
around it: each cell's P weighted by Φ(−g/σP) for its gap g to the slot (§4.3), and an
unverified cell's flags within 2σ of its survey. Each cell beyond a slot's own is a source;
when a tile is drawn, a source of risk P raises to danger the slots where P·Φ(−g/σP) reaches
the warn level, and to caution where it reaches the alert level. Along a row the gap is the
larger of a rising and a falling term, so each such set is one run, found from its ends. A
slot raised above its own cell's class carries `reach`, and the style draws it fainter: the
solid classes are the chart's own, the faint ones its position uncertainty. The threshold
range of a drawn tile (below) also keeps each source's P between the levels that would move
a run end: at least level / Φ(−g_in/σ) for the widest gap raised, below level / Φ(−g_out/σ)
for the narrowest left.

Of nine or more sources of one kind, σ and scale, one whose ring of slots all round is covered
by the others of its group is left out, since it raises no slot they do not. That pass holds
only the slots within the group's chart reach of the tile, at most `EDGE_MARGIN` = 1024 slots
past each edge, so a coarse leaf beside fine ones costs no more than the tile's reach: held
whole, the slots of an unsplit z10 leaf beside a z18 tile would take about 300 MB. A source
whose ring leaves that window is kept, which never lowers a slot.

**UKC tile geometry cache.** The cells of a tile, its sources and the flag-reach slots of each
unverified cell do not depend on the water level, draft or σ, so the tile route keeps them per tile in
typed arrays (`UkcTileCache`, least recently used first out beyond 24 MiB, about 120 z14 tiles)
and a request only classes the tile's value kinds and draws. The columns are narrow: kinds and σ
are 16-bit indexes (32-bit past 65 536 entries), the scale is one number per tile, and a source's
edges are float32 rounded outward (west and north down, east and south up), so a slot is never
further from a source than the chart gives and no class falls (invariant 2; a tie that float
noise decided at a slot's edge may now read as the worse class). The encoded tile is kept as well
(`DRAWN_CACHE_BYTES` = 4 MiB with its gzip, same invalidation), for any threshold in the range
`ukcTileWithRange` returned when σ, the warn and alert levels and the fallback flag are equal. The cache holds for one `NodeStore`: another store
(a handover or a WFS rebuild) empties it. Every write to `NodeStore.adjustments` bumps its
`revision` in the same call; an entry whose revision is behind compares the living-chart
cells in its tile with those it was walked with and is walked again when they differ, so a
cached tile never shows water deeper than an own sounding (invariant 5). A block loaded or
dropped since the last request drops every entry within the store's widest chart reach of it.
A walk that itself reads small blocks on the spot keeps its own entry, which saw them loaded,
and drops the other entries over those blocks, which saw their stand-ins. Cached and uncached
tiles equal the walk they replaced byte for byte (`__tests__/engine/ukc-tile-cache.test.ts`).

**Decision (BR3a, approved).** When the change list does not answer, the runtime refreshes
every tile on a 1 cm fall of the water level but only on a 10 cm rise. A tile kept stale by a
rise was drawn for lower water, so it shows equal or more danger than the truth. The rule reads
`navigation.underKeel.waterLevel`, the level at the vessel, not the level beyond the source's
reach (§4.5).

---

### 4.15 Configuration

**Decision (configuration v2): the essentials first, presets for the rest.** The version 1
form showed 54 fields at once. Version 2 asks for the cells directory, draft, safety margin,
water-level source, warning style and the three optional features; the other fields follow
the warning style or keep their defaults, and are edited under **Show
expert settings**.

**Decision (configuration v3): ENC from a chart provider service only.** Version 3 replaces
the cells directory, **ENC from Charts Provider** and **Ask Charts Provider for the ENC around
the vessel** with one pulldown, **Charts provider**, that names a service rather than what it
holds: choosing signalk-charts-provider-simple reads every cell its ENC store shares
(`cellsDir` is derived from its `root`, `chartsProviderEnc` is `*`, neither a setting), and
every index box asks it for the area's cells (`requestArea`), its own **Download the ENC cells
around the vessel** deciding whether it downloads them. The plugin keeps no ENC of its own,
so the cells one boat reads come through the provider's checks and listener. The enum is
static, as the settings patch is checked against `SCHEMA`; the admin form marks a provider not
running and adds what it shares (`collectionsHint`). Where the vessel has no coverage and no
box edge explains it, the reason adds the provider's answer for the box (`areaNote` in
`src/wfs-wiring.ts`): downloading, no ENC for this area by `cellsIn` (with the provider's
reason), not running, or too old to be asked; the state is the same (invariant 3). The area
request is advisory: a failure is logged and never stops a box refresh. Traficom WFS
downloads do not wait for the provider, but keep an index of charted hazards whose cells are
gone (`cellsMissing`, §4.2). Migration from version 2 drops `cellsDir`, `chartsProviderEnc`
and `chartsProviderArea`, sets `chartsProvider` when a collection was named, and keeps the
version 2 configuration as `config-v2.json`.

- **One schema.** `adminSchema()` in `src/config-schema.ts` is written by hand with
  `dependencies`: expert fields behind `showExpert`, a source's fields behind `source`, a
  feature's behind `enabled`. `SCHEMA` is the same schema
  flattened, every field at once, and is served to admin UIs before Signal K 2.32, which drop
  `dependencies` (server commit 257ccf9, "forward a plugin's whole schema"); an unknown server
  version gets it too. The plugin's `schema()` builds the form when the admin page opens and
  adds the setup checks to its description, the Signal K draft to the draft field and the
  charts' datums to the water-level source; a failure there leaves the hints out, never the
  form, since the server's error schema would be saved over the configuration.
- **One range table** (decision 2026-12-07). `RANGES` in `src/config-ranges.ts` holds each
  numeric setting's range and the way it adds caution; `withRanges` writes it into the schema
  (`minimum`, `maximum`, `exclusiveMinimum`), so the admin form and `POST /settings` refuse
  what `parseConfig` would replace, and `parseConfig` reads every number through it. Before,
  the schema bounded a few fields and `parseConfig` replaced any out-of-range value by its
  default, silently, while the form showed the value as saved: a margin of 12 m ran at 0 m.
  A saved value out of range now takes the nearest value in range, or the default where that
  is more cautious (a risk level of 5 the style's, not 1); a value of another type takes the
  default. Each is named (`parseConfigNoted`) in the log, the setup check, `GET /settings` and
  `GET /status`, with the value the engine uses (2026-12-08): a level or window put in order
  against another (warn at least alert, certain within at most alarm within) is named after
  that step, which `Ranged.num` runs (`settle`), and a setting marked `integer` in the table
  (`leafZoom`) is rounded there, in range or replaced. Before, a warn level of 5 beside an alert
  level of 0.8 was named "0.05 used" while 0.8 ran. A property test sets up to eight settings at
  once and holds each note to the value parsed. The manual water height's range is ±20 m, from ±10 m, since spring tides at
  Saint-Malo pass 10 m above chart datum. A test walks `SCHEMA` and fails on a number field
  without a range.
- **No default on a preset field.** The admin form writes every default into the saved
  configuration, where it would override the preset. The style's fields have none.
- **Versioned configuration.** `configVersion` is saved outside the schema, which the form
  keeps as extra data. `migrateConfig()` runs one step per version at start (version 2 to 3
  above); version 1 to 2
  drops the look-ahead values equal to the version 1 form defaults, unless the configuration
  already names a style. Over generated version 1 configurations the
  parsed look-ahead and vessel options are identical before and after
  (`__tests__/config-migrate.test.ts`); the ENC source is not, since version 2 to 3 drops a
  cells directory, whose cells are read again once converted in the charts provider. The
  first migration from a version keeps the original as `config-v<version>.json` in the plugin
  data directory and
  saves the result with `savePluginOptions`, which writes without a restart; a backup that
  cannot be written leaves the saved configuration alone. A newer version is read as it is.
- **Setup lives in the details panel.** **Open setup** in the details panel loads
  `setup.html` in the same iframe, which links back to `panel.html`; the toolbar keeps one
  button for the plugin. The page needs no Plotter Extensions bus, so it also opens alone in a
  browser, without the link back.
- **The setup page saves through the server.** `POST /settings` is registered on the plain
  plugin router, which the server keeps admin-only, needs a JSON body, checks the patch
  against `SCHEMA` field by field and calls the `restart` callback `start()` receives, which
  saves the configuration and restarts the plugin. The plugin never writes its configuration
  file itself.
- **Suggestions, not choices.** The panel and the form mark the water-level source that fits
  the charts' datums, the same one the degraded reason names; no source is chosen by the
  plugin (§4.5).

## 5. Freeboard-SK core

Not started. The Phase 10 decision (§1) put the UI in the plugin first.

### 5.1 The provider-neutral contract (`x-freeboard.services.navigationSafety`)

This is a new idea for the Plotter Extensions API: **service contributions**. Every existing
section (`widgets`, `panels`, `overlays`) runs extension UI. A service contribution goes the
other way: it declares an **HTTP contract that the host calls itself**, so the host can build
native UX on top of it.

- **Experimental first.** It ships under the vendor prefix (`x-freeboard.…`), as the API doc
  allows.
- **Then upstream.** It is proposed for extension API v2 once a second provider exists, for
  example an OpenCPN-derived checker or a commercial provider.
- **What the host needs.** Freeboard depends on the _contract_ only. Any plugin that
  implements `/route-check` with the response schema in §4.11 lights up the same UI.
- **Selecting a provider.** If several providers are present, the user picks one in
  Settings, with the first provider found as the default.

The contract schemas (request/response JSON Schema) live in a small shared package,
`@signalk/navigation-safety-schema`, consumed by both sides. Contract tests run in both
repositories.

**As built (M6).** The schemas live in `schemas/navigation-safety/` as a private package
until the contract is accepted upstream. `__tests__/contract/` validates this plugin's
responses and a stub second provider's against them with a validator that refuses any
keyword it does not implement. The RFC drafts are in `docs/rfcs/`; opening them upstream is
the maintainers' step.

### 5.2 New module layout

```
src/app/modules/navsafety/
├── index.ts
├── navsafety.service.ts          # provider discovery from plotterExtensions, stream subs,
│                                 # envelope fetch on envelopeRev, REST client, health
├── navsafety.facade.ts           # signals for components (state, ukc, tts, explanation)
├── route-check.service.ts        # debounce + cancel; caches results keyed by route rev
├── components/
│   ├── ukc-status.component.ts   # status-bar readout (UKC ± σ, TTS) — like cursor-eta
│   ├── explanation.component.ts  # breakdown sentence + bar of terms
│   ├── route-check-panel.ts      # per-leg table, "Suggest fix", departure window
│   └── no-provider-hint.ts       # shown once if contract absent
src/app/modules/map/ol/lib/navsafety/
├── envelope-layer.component.ts   # fan, footprints (colour by P), hazard markers, escape arrow
├── leg-style.ts                  # style function for route legs by check status
└── hazard-popover.component.ts   # S-57 hazard + explanation (reuse s57-popover parts)
```

### 5.3 Integration points in existing code

| Existing file / area                                          | Change                                                                                                                                                                               |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `alarms/notification-manager.ts`                              | add `notifications.navigation.underKeel` and `…positionIntegrity` beside `closestApproach`; route to new popover                                                                     |
| `skstream/stream-api.ts`                                      | subscribe `navigation.underKeel.*` when provider present                                                                                                                             |
| `map/fb-map.component.*`                                      | add envelope layer; layer order: envelope `aboveCharts` under resources; alarm hazard highlight above AIS, same band as collision alarm display; extend `fb-map.layer-order.spec.ts` |
| `map/route-modify-leg.ts`, `route-extend.ts`, Modify flow     | on geometry change → `route-check.service` (debounced 250 ms, abort previous); colour legs via `leg-style.ts` while editing                                                          |
| `plotterext/route-methods.ts`                                 | apply repair suggestion via the same path as `route.replace` (draft becomes dirty, user saves)                                                                                       |
| `modules/course` (route following)                            | on route activation → full check at ETA; re-check when `waterLevel` forecast changes by > 5 cm                                                                                       |
| `modules/autopilot`                                           | in warn/alarm with escape heading → show one-tap "Dodge to 075°"; never auto-engage                                                                                                  |
| `settings/settings.facade.ts`                                 | `safetyDepth` / `shallowDepth` / `deepDepth`: when a provider is present, offer "Use server vessel model", deriving S-57 colouring from draft + margin so colouring and alarms agree |
| `modules/experiments`                                         | gate the whole feature behind an experiment flag for 3.5.x                                                                                                                           |
| `features/under-keel-awareness.md`, `features/changelog.json` | Feature Browser entry with screenshots, following repo conventions                                                                                                                   |
| `package.json` `signalk.recommends`                           | add `signalk-underkeel`                                                                                                                                                              |

### 5.4 UX specification

**Envelope layer.**

- The predicted fan is shown as thin translucent lines.
- Footprints are coloured green, amber or red by P.
- The worst hazard pulses.
- The escape heading is a green chevron from the bow.
- It is visible in `alert` and above; in `normal` it hides, unless the user pins it in
  Settings.

**Status bar.** Reads `UKC 1.4 m ±0.2 · TTS —`. In warn, it turns amber and shows
`TTS 84 s`.

**Alarm popover.**

1. A headline, for example "Shoal ahead in 84 s".
2. The breakdown sentence (§2.1), with a horizontal stacked bar showing which term dominates.
3. Buttons: **Dodge to 075°** (only if an autopilot is present), **Show on chart**.

**Route editor.**

- Legs are coloured live while dragging: green, amber, red, and a grey-hatched style for
  _unverified_.
- Tapping a red leg opens the hazard with its explanation.
- The **Suggest fix** button shows the repair as a dashed ghost route, with Accept and
  Dismiss.
- The **Departure window** strip appears above the route info, as a timeline of passable
  intervals.

**Cursor readout.** This extends the existing cursor bearing/distance/ETA readout with
"UKC at cursor 0.8 m (P 3 %)", using `/query` with a 200 ms debounce. Touch devices are
supported, as cursor-eta already is.

**Split view.** The second pane can permanently show the look-ahead zoomed to the horizon,
which is a natural use for the feature merged today.

**Night mode.** All colours come from the theme tokens, respecting `nightMode` and its red
palette. The plugin's own extension pages already do: `public/theme.css` holds their colours
in a day, a dusk and a night scheme, and `public/theme.js` shows night while the host's
`nightMode` is on (#67).

### 5.5 Failure presentation, so it is never silently off

| Condition                                   | Freeboard shows                                                                                    |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| No provider installed                       | one-time hint in Settings → Navigation with install link                                           |
| Provider present, `state: off` or `unknown` | grey "UKC monitoring off: <reason>" chip in status bar, always visible while underway (SOG > 1 kn) |
| Envelope fetch fails 3×                     | chip turns amber "UKC data stale"                                                                  |
| Route check unavailable                     | legs uncoloured + banner "Not checked", never green                                                |

---

## 6. Performance budgets

| Operation                       | Budget (Pi 4)      | Notes                                                                                                                                                 |
| ------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Look-ahead tick                 | < 20 ms            | 5 members × ~40 footprints; pyramid culling                                                                                                           |
| Envelope payload                | < 15 kB            | quantised coordinates, only on `rev` change                                                                                                           |
| Route check, 30 legs            | < 300 ms           | parallel legs in worker                                                                                                                               |
| Interactive leg re-check        | < 80 ms p95        | only the edited legs; abort on new input                                                                                                              |
| Repair, one leg                 | < 1.5 s            | bounded window; 600 000 work units per leg, 1 800 000 per request (§4.11); calibrate µs per unit on a Pi 4 with `npm run build`, then `npm run bench` |
| Index build, full Finnish coast | < 15 min, one-time | worker thread; incremental on ENC updates                                                                                                             |
| Index RAM                       | < 150 MB           | pyramid blocks read on demand, 32 MiB cache                                                                                                           |
| Living-chart start              | < 200 ms sync      | ≤ ~20 000 `cells.ndjson` lines; no chart prior; cells settled in slices (§4.13)                                                                       |

**A planning session's queries** (0.11.0). Measured on a Jetson Orin by replaying the chart
queries of the route planner's GK Port to Stenskär plan (72 940 boxes, 4 529 legs) against the
index they were asked of: a box takes 22 µs where it took 35–38 µs in 0.10.0, and a leg 247 µs
where it took 310–350 µs, with every answer and every work count the same. The walk leaves a
tile farther from the footprint's bounds than its widest reach unread, where it looked each one
up first (`Walk.farthest`); it reuses its footprint's layout and reads a tile's values into one
object; a box's three readings share one water level and scoring (`footprintLevel`). The walk's
state has every field from its making (`spatial/walk-for.ts`), so one object shape: with fields
added during the walk a box took 28 µs. The index is still verified whole at every region swap
(0.3–0.7 s), and the running server's time for one build still differs from one server process
to the next (signalk-route-planner's plan §6).

**The request thread** (decision, 2026-12-05; `src/request-thread.ts`). A route check, a repair,
a departure window and a planner's search block the thread they run on between their pauses. On
the server's thread that is every delta, every REST request and the look-ahead tick: the
planner's GK Port to Stenskär plan took 34.8 s in the running server where a separate process
took 13.9 s (its plan §6). The work now runs in one worker thread, started at the first request
that can use it and kept until the plugin stops: glibc keeps a thread's memory arenas after the
thread exits, so a thread per request would grow the server (§4.2, the build process).

- **What stays on the server's thread:** parsing and admission, the request queue (one heavy
  request at a time, four waiting), a planning box's reader count and its build, the FMI
  fetches, and everything written. A request holds its turn in the queue until the thread
  reports its work ended, so the order of requests is as before.
- **What the thread is given.** A route check, a repair and a departure window run on the
  chart index they were admitted with; a hosted job's session runs on the one in use when its
  turn came ("A hosted session's index", below). The water levels, the adjustments and the
  tracks are as they stood when the request's turn came.
  - the chart index (`spatial/index-mount.ts`): the catalogue, the hazards' body and the rule
    features copied; a pyramid read block by block named by its file and the file's identity
    (inode, size, mtime), which the thread opens with a 32 MiB block cache of its own; a
    pyramid held in memory copied as its columns. At most three indexes, the least recently
    used let go. The server's thread records an index as held, and another as let go, once
    the message saying so was posted: one that could not be posted changes nothing. An index
    its owner lets go (a chart box replaced in use, a planning box released once no job reads
    it) is dropped there at once (`RequestThread.forget`, a `drop` message), and one the
    server's side no longer holds at all (a `WeakRef` per index) goes with the next offer
    (2026-12-07): before, two of the three were often indexes no one could ask about again,
    each with its block cache and kept rasters;
  - the water levels as plans (`model/level-plan.ts`): the provider's data (the manual
    height, the Signal K tide readings, the FMI forecast and observation, a region's
    forecasts), the datum uses, and which of the lowest and the highest is asked. The thread
    answers with the functions the water-level service uses (`model/level-over.ts`);
  - the living chart's adjustments, sent again only when their revision changed, and then
    only the keys written since the revision the thread took (2026-12-07), or all of them where
    the map's log no longer reaches it;
  - for a hosted job's session, the boat's own tracks, sent again only when the list is not
    the array the thread took last (`LivechartService.ownTracks` makes a new one when a
    sounding is added).
- **Same answers.** The thread runs `checkRouteYielding`, `repairRoute`, `departureWindow` and
  `sessionFor`, the functions the server's thread runs. Tests compare every reply, verdict and
  work count of the two (`request-thread.test.ts`, `planning-offload.test.ts`, and with a real
  worker from `lib/`, `request-thread-worker.test.ts`). A planning raster kept for an index
  states the work its painting did, so the thread's index, which keeps its own, counts the same
  where both read the same depth blocks (2026-12-09; before, a kept one cost less the second
  time and the counts differed by what each side had kept). The thread reads every depth block
  on the spot, so the rasters it keeps outlast the depth blocks dropped from its cache ("A kept
  block and the depth blocks loaded", above).
- **Frozen at admission** (touches invariants 3 and 5). A request in the thread reads the level
  and the soundings of the instant its turn came; on the server's thread a forecast fetched or
  a sounding taken mid-request could reach what was checked after it (not a status a departure
  window's leg memo already held for the leg). The thread's clock runs on from that
  instant, the wait for the thread to take the job counted. Its copy of the level keeps the
  time of the source's newest data, so it goes stale when the source's data does, 30 minutes
  after that time (a manual level never), and then degrades with its reason, never silently.
  Soundings were already taken once a job for a planning box (`carryAdjustments`); the index
  in use is now the same.
- **Blocks read on the spot.** On the server's thread a block compressed to over 256 kB, reached
  outside a planning session, loads off the event loop and reads as its stand-ins meanwhile, which a
  leg cannot pass as `ok`. The thread may wait for the disk, so it reads every block where a query
  reaches it. Its answer is then the loaded one where the server's thread would once have said
  `unverified`; a stand-in never reads safer than the block (invariant 4).
- **A replaced index file.** The thread reads a file only while it is the one the index was
  loaded from. A mount of a replaced file is refused and the request runs on the server's
  thread; a block of an index already mounted reads as its stand-ins (`index-mount.test.ts`).
  A route check, repair or departure window whose index lost a block that way is done again on
  the server's thread, which may hold the block, and its answer from the thread is dropped
  (`mountLost`). A hosted job's session ends on the stand-ins, as one on the server's thread
  does. Either way the thread lets the index go. A hosted job's session over an index the
  thread cannot open answers 503. An index the thread let go or could not open is sent again
  with the next job over it, also when the thread says so after the session's job has ended.
  A block refused because the file was away at that moment counts as lost when the file is
  back too, as after a commit undone between its renames: the block stays refused, so the
  thread lets the index go and mounts it afresh.
- **Failure.** The thread dying fails the request in it, and it is not run again: a route
  check, repair or departure window answers 503 with `Retry-After`, a hosted job (`offload`) a
  result of status 503, which has no headers. The next request starts a new thread. After
  three deaths in a row the thread is left off until the plugin restarts: route work then runs
  on the server's thread, and `offload` answers 501, so the planner runs its job itself. Route
  work the thread cannot take (no compiled worker, as when run from `src/`; a water-level
  function with no plan; a message that cannot be copied) runs on the server's thread; a
  hosted job it cannot take answers 501. `routeCheck.ownThread: false` turns the thread off.
  The worker is unreferenced once its listeners are on (a "message" listener refs its port
  again), so an idle thread never keeps the server's process from ending.
- **Abort.** Each job has a shared flag the server's thread sets when the request is aborted
  or the plugin stops; the thread reads it at every pause, as the inline work read its signal.
  A message follows the flag, for a hosted job that waits on its signal without a pause. A
  signal of its own given to a hosted job's session or route check cancels that one and no
  other, on both threads; the request's abort and the job's end stop them all, whatever
  signal each was given. One whose signal is aborted before it is asked answers 503 in the
  thread and is not posted; one aborted as it is posted is told of after it. The thread reads a job's flag when it takes the job, too: a
  request aborted while its job was on the way has its signal aborted from the start, and a
  hosted job's function is not called. When a hosted job ends, its sessions
  still waiting in the queue leave it; those running give their turn back then and stop at
  their next pause, so the next request can start while such a session is in an await that
  is not a pause. Abort is cooperative, as on the server's thread: `offload` answers when the
  job's function settles. One that has not settled 30 s after its abort or stop
  (`STOP_GRACE_MS`) is given up with its worker (decision, 2026-12-07): the worker is
  terminated, every job in it ends as lost (503), its sessions give their turns back, and the
  next request starts a new worker. Before, a job that awaited neither its signal nor a pause
  kept its session's turn, and every route check and plan answered `busy`, until the plugin
  restarted. Such a loss is logged and not counted toward the three deaths that leave the
  thread off: counted, a job that never stops would, on the fourth try, run on the server's
  thread, which nothing could then free. 30 s is well over the longest step without a pause (a
  25 km² box query, a 2^20-cell raster) on a Raspberry Pi 4. The answer is 503 all the same,
  never 501. Every end of a job, one that could not be posted included, goes through its one
  `settle`, which clears the timer (2026-12-08): before, a request aborted while its job was
  copied, the copy then failing, left the timer to give up the worker and the jobs in it.
  `stop()` terminates the worker. An index, and the soundings, sent with a session's admission are
  taken by the thread also when the session was cancelled on the way, since the server's
  thread counts them as held there.
- **Planning API feature `offload`** (`planning-offload.ts`). `offload(job, signal)` requires
  a module of the planner's in the thread and calls its function with a planning API whose
  `session` is admitted and queued on the server's thread and run in the thread, whose
  `routeCheck` is this service, and which has no `prepare` or `survey`. The planner hands its
  whole plan over, so the search and the squares, rasters and legs it asks cross no thread
  boundary. Every offered leg is still proved by the route check (its invariant 1). A request
  aborted before it is asked answers 503 before any other check and is never posted: the
  thread would call the function before it heard of the abort, and 501 would have the planner
  run it itself. Session parameters or a route check body the thread cannot post (a function
  among the values) are refused there with 400, and nothing is left waiting for an answer;
  on the server's thread what cannot be cloned in them is never looked at. A job's value the
  thread cannot post is posted as the job's error (500): the throw at the post would
  otherwise be a rejection nothing handles, which ends a worker thread, and each of its jobs
  with 503.
- **A hosted session's index is the one in use at its turn.** A session on the server's thread
  and a route check run on the index of their admission, whatever replaced it while they
  waited in the queue: the object is still whole in memory there. The thread opens an index by
  its file, and a file replaced during the wait is not to be opened, so a hosted job's session
  reads what `deps` gives when its turn comes, index and input checked again: 503 when none is
  in use then, with the reason. A route check of the admission's index whose file was replaced
  runs on the server's thread, as above. A prepared region's levels need no second look: a
  region on the index in use relates its forecast to that index's datums each time it is
  asked (`WaterLevelService.area`, `setIndex`), and a planning box's index never changes.
  The coverage is looked at again: once another index than the one prepared on is in use, its
  box must hold the region, also where a whole index was prepared (`onIndexInUse`), on both
  threads. A hosted job asked of a prepared
  region (`Prepared.offload`) has that region's services, as `session` of it has: over a
  planning box its sessions run on the box's index and are counted on the box, and one
  whose box is released before its turn, or before it is asked, is refused with "the
  planning box was released; prepare it again" and runs on no other index
  (`planning-offload.test.ts`). What a planner prepared with the region, as a corridor, is
  therefore never used on an index that does not hold the region.
- **Nothing asked from within a session.** A session holds the queue's turn until its job ends,
  so a job that awaits a session or route check asked from within it waits for itself. In the
  thread such a request is refused with 409 and never reaches the queue; the thread knows the
  asking code by its async context (`AsyncLocalStorage`). On the server's thread the request
  waits for the turn, as before the thread: the async context that tells it costs every await
  of the thread it is used in (Node 22.23: 200 000 awaits took 13.5 ms before a thread's first
  `AsyncLocalStorage.run` and 42.9 ms after), and that thread would be the Signal K server's.
  The planner asks none.
- **Nothing asked after the job.** The server's thread forgets a hosted job at its `done` and
  drops what the thread posts for it after. A continuation the job left behind that asked a
  session or route check of its API would wait for ever, its resolver kept. The thread
  refuses both with 503 ("the job ended") from the job's end on, and posts nothing. The job
  counts as over before its `done` is posted and its signal aborted, so what a listener of
  that signal asks is refused too. What was asked before is answered as before: the job's
  end aborts it on the server's thread, which still replies.
- **A hosted session's tracks are read at its turn, and sent when they changed.** On the
  server's thread a session reads the tracks when it lists objects (`planning-session.ts`).
  The thread cannot ask for them, so the server's thread reads them when the session's turn
  comes, which makes them again when a sounding was added since (2.7 ms for the 20 000
  soundings the log holds at most, on an x86 container). They were posted with every
  admission, 0.3 ms to copy 2 200 points; they are now posted only when the list changed,
  the array's identity standing for its revision. The thread keeps the list the last
  admission brought, and takes it as the admission arrives, also when the session was
  cancelled on the way. A thread started anew is sent the list again.
- **501 is the only answer that says "run it yourself".** `offload` answers 501 in three
  cases, each before anything of the job ran: no request thread (the option off, the worker's
  file missing, or three deaths in a row), a water-level source with no plan, or a job the
  thread cannot be posted (its error says which). A job that threw answers 500 and one aborted
  or lost with its thread 503: part of it may have run, so neither tells the planner to run
  it again inline.
- **A thrown value with no text.** `String` of an object without a prototype throws. Thrown
  by a hosted job, that throw was inside the handler of the job's rejection: no `done` was
  posted, and the rejection nothing handled ended the worker. Both threads now make the text
  with one function (`message`, `request-thread-protocol.ts`), which gives such a value a
  text of its own. Two more of the kind: an error whose `message` is not a string, given as
  the reason of a signal aborted already, was posted as no reason at all, so the server's
  thread took the session or route check as not aborted and queued it behind the session
  that awaited it; `message` now always gives a string. And `instanceof` of a proxy runs the
  proxy's code, which may throw, so what was thrown is asked whether it is an error or an
  unmounted index through `isA`, which answers false then.
- **Aborted already: 503 in the thread, before anything is looked at.** A hosted job's session
  or route check under a signal aborted already was posted with the reason, and the server's
  thread answered it as any request: 400 for bad parameters or a body with no route, and 400
  from the thread where the parameters could not be posted, before the queue said 503. The
  thread now answers 503 itself, with the queue's text for the reason (`abortText`), and
  posts nothing, so the message field for the reason is gone. On the server's thread
  `session` and `routeCheck` are as on `main`: a bad request is refused before its signal is
  looked at.
- **An index sent again goes under a new number.** A session can outlive its job, in an await
  that is not a pause. If its index's file was replaced meanwhile, another session lost the
  mount and said so, and the index was mounted anew under the same number (a commit undone
  gives the file its identity back), the old session at its end found its own mount lost and
  told the server's thread the number was not held. The server's thread then counted one
  index fewer than the thread held, and the fourth was not let go. Asking the thread whether
  it held the number did not settle it: the index sent again could still be on its way. The
  number is now of the offer, not of the index: the server's thread gives an index it has
  to send a new one, so what the thread tells of a number is of that offer alone, however
  late it comes, and the same holds for a mount that failed.
- **A job's flag is listened for before the job is posted.** The server's thread posted a job
  and then listened to its request's signal. A signal aborted as the job was copied (reading
  its arguments can run the caller's code) set the flag only after the message had left, so
  the thread could take the job with the flag unset and call its function. The listener is
  now on before the post, and off again when the post fails. A hosted job that cannot be
  posted answers 503, not 501, when its request was aborted in the copy: 501 says "run it
  yourself", and nobody waits for the answer of a request given up.
- **A job is known before it is posted.** The job was recorded once its message had left. A
  plugin stop in the copy (the caller's code again) ended the jobs on record, this one not
  among them, and a terminated worker takes a message without an error: the job was then
  recorded on a thread that was gone, and its `offload` never answered. The job is now on
  record before the post, so the stop ends it as lost (503), copied or not. A job that
  cannot be copied to a thread still there is taken off the record and answers 501 as
  before.
- **A route check's chart box is read with its index.** `routeCheck` read the box after the
  check to explain a leg left unverified outside it, as on `main`. The index is the one
  taken when the request was prepared, so a box rebuilt around the vessel while the check
  waited or ran explained the leg by a box its index was not built in. The box is now taken
  with the index: at the start of the request, before a route given by reference is fetched,
  since the index is the one in use then.
- **A prepared region goes by its index, then by the box.** `onIndexInUse` asked only whether
  the box now named holds the region. The first box built after a start is named before its
  index is in use: `WfsService` keeps the new box from the end of the build, `view()` gives
  the box handed over last and, while none was, the one it keeps, and `useIndex` moves the
  living chart over in slices before it puts the index in. `box.json` in the index
  directory is the new one from the commit on. A region prepared on the index still in use
  was refused in between, a moment before its index was replaced. The region now remembers
  the index it was prepared on and is served while that index is the one in use; the box is
  asked only once another index is. `prepare` itself still reads the box named, as on
  `main`: in that window it can give the old index with the new box as its coverage, where
  the index reads no coverage past its own box, `unverified` and never `ok`.
  The region holds that index weakly (`WeakRef`): `Prepared` is the caller's to keep, a plan
  runs for minutes, and a region that held its index kept a replaced one in memory with it,
  pyramid, hazards and cached blocks. The request thread knows its indexes the same way.
- **A box is named with its index.** From the second handover of a run `view()` named the box
  handed over last, set a turn after `useIndex` put the new index in: the wiring's promise is
  answered first. A request whose turn came in between read the new index with the last box,
  and a prepared region the last box held was served on an index that does not cover it.
  `WfsService` now keeps the box of each index it hands over, set before the handover, and
  `view()` names the box of the index in use; where that is none of them, the box handed
  over last, and the saved one before any was.
- **`coverage()` is the box `prepare` goes by.** `main` taught `prepare` the box saved with
  the index (`indexBox`), known before the box service reports its own, and left `coverage()`
  on the service's box alone: in between it said a whole index, on the API and in a hosted
  job's copy of it, while the index was a clipped one. Both now read `boxOf`.
- **A cancellation follows its operation.** The thread listened to a session's or route
  check's signal before it posted the request. A signal aborted as the request was copied
  (reading a property of it can run the caller's code) was told of first, the server's
  thread dropped it as of an operation it had not heard of, and the request ran or waited
  in the queue under a live signal. The thread now posts the request first and tells of an
  abort from then on, one already there included.
- **The memory figures are stated twice.** The README gives the thread's memory cost to who
  runs it on a Pi, and this plan records it. The changelog names no figure. A test holds the
  README to `MAX_MOUNTS` and the block cache's budget (`contract/limits-doc.test.ts`).
- **Cost.** A second V8 isolate, and for each of at most three mounted indexes its hazards and
  rules a second time with either a block cache trimmed to 32 MiB (a pyramid read from its
  file) or the whole pyramid a second time (one held in memory, as a planning box held
  whole). The 32 MiB is a budget, not a ceiling: the thread reads every block where a query
  reaches it, and the cache is trimmed in the turn of the event loop a pause gives it, so it
  holds more by what was read since the last pause.
- **Measured** on an x86 container, not a Pi 4, with both plugins' compiled code and a
  synthetic archipelago index: a 9.2 km plan of 360 084 work units took 379–382 ms on the
  server's thread and 409–453 ms in the request thread, with the same reply. A 2 ms timer on
  the server's thread ran 100–103 times during the first and 181–210 times during the second,
  its worst lateness 29–31 ms against 1–5 ms. With other work holding the server's thread 6 ms
  in every 10, the plan took 665–725 ms on it and 408–461 ms in the request thread.
- **Not tested:** a Raspberry Pi 4; Windows, where a rename over the index directory waits
  for reads off the event loop to settle (`readsSettled`) and does not know of the thread's.

---

## 7. Testing and validation

**Unit and property tests (plugin: Jest + fast-check; Freeboard: vitest, per its repo).**

- Pyramid conservativeness invariant (§4.3).
- Monotonicity checks: deeper draft never lowers P; a lower water level never lowers P;
  a larger σ_pos never lowers P.
- CTRV trajectory against analytical arcs.
- Datum reduction tables.

**Test runtime (decision).** `npm test` stays hermetic and under 120 s, because the
Signal K plugin registry runs it with no network, `SIGNALK_REGISTRY_TEST=1` and a 240 s cap. No
safety test is skipped or given fewer fast-check runs for speed: every property test, the replay
and the invariant suites run at full depth in every run, the registry's included.

- The test files run side by side, as many as Jest chooses for the cores there are (three on
  GitHub's four), one at a time on a machine with one. Each has its own temporary directory and no
  fixed port, so none can disturb another: keep it that way. One at a time they took 55 to 140 s on
  GitHub, depending on the machine, and 14 of 62 runs on Node 22 broke the budget.
- Jest runs each test file in a vm context. The stock `jest-environment-node` builds that
  context from a Proxy, so every global lookup in the chart and engine hot paths (`Math`,
  `Number`, typed arrays) passes through an interceptor: the replay test took about 70 s for
  code that runs in about 4 s in plain Node, and the suite about 4.5 minutes. The tests run in
  `__tests__/helpers/node-realm-environment.js`, the same environment built on a
  `vm.constants.DONT_CONTEXTIFY` context (Node 22.8 or later; on an older Node it is the stock
  environment). It throws if Jest stops building its context with one `vm.createContext` call,
  and `__tests__/test-environment.test.ts` checks that it is active. `jest-environment-node` is
  a direct dev dependency. When it was added, the suite's 1087 tests took about 51 s on an
  i5-8350U laptop and the replay test about 3 s.
- A test may make at most 5 000 `expect()` calls (`__tests__/helpers/assertion-budget.ts`),
  since each costs about 30 µs. Per-element checks inside property loops are collected and
  asserted once, with the same predicate, so a violation still fails inside the property and
  shrinks.
- `__tests__/helpers/budget-reporter.js` prints the ten slowest files and the wall time. When
  `UNDERKEEL_TEST_BUDGET_S` is set it fails the run past that many seconds; CI sets 120 on
  `npm run verify`.
- A test's time limit only ends one that hangs: `testTimeout` in `package.json`, 120 s for all, so
  the emulated armv7 run (`test-armv7` in `plugin-test.yml`, by hand before a release) raises one
  number. A Jetson cannot stand in for that run: 32-bit Node ends with SIGILL there as it starts a
  worker thread. It uses an ARMv7 instruction that a Cerbo GX's processor has, and that a 64-bit
  machine's kernel must emulate: the Jetson's is built without (`CONFIG_ARMV8_DEPRECATED`).

**Synthetic ENC fixtures.** Generated cells covering these cases:

- a rock inside a swept fairway (must alarm);
- a CATZOC C bank;
- a coverage gap;
- overlapping usage bands.

**Replay.**

- Recorded Signal K delta logs from Arabella's passages are replayed through the plugin at
  10× speed, and the alarms are compared against annotated known shoals.
- Golden files of alarm timelines.
- **Target:** zero missed alarms on annotated hazards. False-positive rate is tracked per
  hour underway, with < 1 alert per hour inside swept fairways.

**Water-level tests.** A mocked FMI provider covers a stale feed, a datum mismatch, and
forecast lead-time σ growth.

**Contract tests.** The shared schema package is used to validate the plugin's responses and
Freeboard's parser in CI in both repositories.

**Freeboard tests.** Spec files follow repository conventions, for example
`fb-map.navsafety-layer.spec.ts`, `notification-manager.underkeel.spec.ts` and
`route-check.service.spec.ts`. They cover debounce and abort, the "never green when
unchecked" rule, and layer order.

**Field trial.** Arabella over one season, with a shadow mode at first: the plugin logs
alarms but raises no notifications. Promote to active alerts after the false-positive review.

---

## 8. Milestones

| M                              | Scope                                                                                                                                                                                                             | Exit criteria                                                              |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| **M0 Spike** (1–2 wk)          | ingest one Finnish ENC cell via GDAL container; build pyramid; benchmark queries; confirm FMI stored queries + datum mapping                                                                                      | query < 1 ms per footprint on Pi 4; datum table documented                 |
| **M1 Deterministic MVP**       | plugin: straight-line cone, deterministic UKC (draft + fixed margin), `notifications.navigation.underKeel`, `/status`, `/envelope`; Freeboard: notification path, envelope layer, status chip, behind Experiments | replay passes zero-miss on fixtures                                        |
| **M2 Route check**             | corridor check, `/route-check`, Freeboard leg colouring live in editor, route-activation check                                                                                                                    | interactive p95 < 80 ms                                                    |
| **M3 Probabilistic**           | CATZOC/SWPARE σ, water level (manual/tide/FMI), squat/heel/wave, explanation object + popover breakdown, UKC heat data overlay                                                                                    | explanation renders for every alarm; monotonicity tests green              |
| **M4 Dynamics**                | CTRV fan, TTS, escape fan + dodge action, integrity monitor, hysteresis, mooring zones                                                                                                                            | false positives < 1/h in swept fairways on replay                          |
| **M5 Living chart + planning** | soundings ingest (incl. Wi-Fish), posterior, suspected-shoal notes, CSB export, `/route-repair`, `/departure-window`                                                                                              | discrepancy detected on synthetic shoal after 2 passes                     |
| **M6 Upstream**                | propose `navigation.underKeel.*` + notification to Signal K spec; propose `services` section for Plotter Extensions API v2; publish schema package                                                                | RFCs opened; second provider prototype (even a stub) passes contract tests |

---

## 9. Safety, liability and data licensing

**Advisory only.** Show "Not for navigation; does not replace official charts" in:

- the plugin's About text;
- the Settings section;
- the first-run hint.

**Never silent.** Every degraded state is visible (§5.5). The rule "never green when
unchecked" is tested in CI.

**No automatic actuation.** Course changes go only through an explicit, one-tap user action
on the autopilot.

**Own soundings can only add caution without confirmation** (§4.13).

**Data licences.** Traficom open data is CC BY 4.0, so attribution must appear in the overlay
and in the About text. ENC licence terms must be checked per source. Only unencrypted ENCs are
supported; S-63 is out of scope, matching Freeboard's current stance.

**Chart edition provenance.** Every result carries the edition and update, so users can tell
when a check was made against out-of-date cells.

**CRA angle.** Under the EU Cyber Resilience Act this is a product with digital elements once
it is distributed. Needed from the start:

- an SBOM;
- a vulnerability disclosure contact;
- signed releases;
- authenticated write endpoints only.

---

## 10. Open questions

1. ~~Can the plugin read `signalk-charts-provider-simple`'s stored `.000` files directly, or is
   a small "export source cells" API needed from that plugin?~~ Both: that plugin (2.16.0 on)
   shares its cells in an ENC store, `enc-store/<collection>/<CELL>/<CELL>.000` with the
   updates beside it, one collection per chart set or converted chart, each cell renamed into
   place whole (work folders start with `.`, which the cell scan skips), and publishes
   `globalThis.__signalk_chartsProviderEnc` with the store's root and a change listener.
   **Charts provider** reads the whole store as the cells directory (`src/shared-enc.ts`,
   §4.15), and a change to it restarts the plugin, whose start rebuilds the index when the
   cells' stamps changed. From 2.18.0 it also tells a collection's `state`, the stored
   cells reaching an area (`cellsIn`) and downloads an area's free ENC on request
   (`requestArea`); the plugin uses each only when present.
2. What are the exact FMI WFS stored-query ids and station metadata for sea level? Does FMI
   publish forecast error statistics, or must we calibrate σ ourselves?
3. Finnish ENC vertical datum coding during the N2000 transition: is `M_VDAT` reliable
   per cell?
4. Should the envelope go over the WebSocket as a structured delta value instead of REST
   fetch-on-rev? Measure on a slow boat Wi-Fi link.
5. Is the `services` contribution better upstreamed as a Signal K **server API**, like the
   Course and Radar APIs (e.g. `/signalk/v2/api/navigation/safety`), than as a Plotter
   Extensions section? A server API would let KIP and others use it without the extension
   host. **Current leaning: start as a Plotter Extensions service for speed, migrate to a
   server API at M6.**
6. ~~Heel-to-draft curves for common keel types~~: no heel term (§4.6, decided).
7. Do the route repair work limits hold on a Raspberry Pi 4? `maxWork` 600 000 and
   `maxRequestWork` 1 800 000 (§4.11) come from laptop rates (0.34–0.66 µs per unit in plain
   Node on an i5-8350U) and an assumed 3–5× Pi 4 slowdown, so on a Pi 4 600 000 units may take
   0.6–2.0 s. `docs/release-checklist.md` runs `npm run build` and then `npm run bench` on a
   Pi 4 before a release that changes route repair, the pyramid or the corridor check, and
   lowers both limits together, in the same ratio, if the worst µs per unit × `maxWork` exceeds
   1.5 s. Its limit on a Jetson only guards against a slowdown, and does not answer this.
8. How should the living chart weigh soundings against the chart (§4.13)? Two faults found in
   review are not fixed yet:
   - The update treats each sample's error as its own. A sounding's σ is
     `0.1 + 0.01 · depth + σ_water level`, but the transducer offset, sound speed and water
     level errors are shared by a pass's samples. So the posterior σ shrinks as √N within a
     pass. A steady 0.1 m forecast error then marks every cell of a pass over a flat bottom at
     its charted depth as a shoal waiting for evidence. The separate bound on such cells keeps
     their number in check, but it then holds error rather than shoals. Over enough passes the
     error also raises a suspected-shoal note.
   - A tight chart prior swamps the soundings. Against an 8 m ± 0.1 m chart, six readings at
     6 m move the posterior only to 7.56 m. That is what an adjustment would apply, although
     the soundings say 6 m.
   - Candidate, to be decided here before any change: judge a cell by its soundings' own
     evidence against the chart, with the shared error not averaging below one sounding's σ
     over √passes. Adjust to the evidence, never deeper than the chart.

---

## 11. First tasks (ready to open as issues)

**Plugin**

- [ ] `signalk-underkeel`: scaffold the plugin and JSON-schema config. `/status` returns the
      engine state `off`.
- [x] S-57 ingest: `.000` and updates read in place with gdal3.js, with `cells.json` provenance.
- [ ] `pyramid.ts`: build and query, with the fast-check conservativeness property test.
- [ ] `lookahead.ts`: a straight cone with a deterministic margin; publish the
      `navigation.underKeel.*` deltas and the notification.
- [ ] `/envelope` GeoJSON, plus the `envelopeRev` delta.
- [ ] `plotterExtensions` manifest with the `services.navigationSafety` stub.

**Freeboard**

- [ ] `modules/navsafety`: provider discovery from manifests, behind the Experiments flag.
- [ ] `notification-manager.ts`: handle `notifications.navigation.underKeel`, with a spec.
- [ ] `envelope-layer.component.ts`, with a layer-order spec.
- [ ] Status chip, including the never-silent states.

**Shared**

- [ ] Draft `@signalk/navigation-safety-schema` v0 covering `route-check` and `envelope`.

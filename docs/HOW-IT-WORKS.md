# How signalk-underkeel works

This guide follows the plugin from chart files to an alarm on the plotter, with the numbers
it uses at each step. The [development plan](DEVELOPMENT-PLAN.md) holds the design and its
rationale; the [README](../README.md) lists the REST endpoints and how to prepare the charts.

> Advisory navigation aid, non-commercial. Not ECDIS, and not a replacement for official charts
> or a proper lookout: always carry and use an official nautical chart, paper or ENC.

## Contents

1. [About the screenshots](#1-about-the-screenshots)
2. [The whole picture](#2-the-whole-picture)
3. [Setting it up](#3-setting-it-up)
4. [From chart cells to a depth index](#4-from-chart-cells-to-a-depth-index)
5. [How deep is too shallow: the risk number](#5-how-deep-is-too-shallow-the-risk-number)
6. [Every second: the look-ahead](#6-every-second-the-look-ahead)
7. [States, alarms and what you see](#7-states-alarms-and-what-you-see)
8. [Water level](#8-water-level)
9. [The UKC overlay](#9-the-ukc-overlay)
10. [Checking a route](#10-checking-a-route)
11. [Asking about one spot](#11-asking-about-one-spot)
12. [Traficom WFS depths (optional)](#12-traficom-wfs-depths-optional)
13. [In Freeboard](#13-in-freeboard)
14. [What the plugin never does](#14-what-the-plugin-never-does)
15. [Known limits](#15-known-limits)

## 1. About the screenshots

The screenshots come from Signal K server 2.33.0 running this plugin with a simulated vessel
in the Nauvo (Nagu) archipelago, around N 60°04.5′ E 22°05.0′. The vessel has draft 2.2 m,
length 12 m and beam 4 m; the water level is set manually to +0.2 m.

- **Background chart:** the Traficom S-57 WMS (`https://julkinen.traficom.fi/s57/wms`, layer
  `cells`), CC BY 4.0. Source: Finnish Transport and Communications Agency. Not for navigational
  use. Does not meet the requirements for appropriate nautical charts.
- **Depths the plugin used:** contains information received from the Finnish Transport and
  Communications Agency's nautical chart data base 10/2026, under the
  [Traficom hydrographic data license](https://julkinen.traficom.fi/inspirepalvelu/rajoitettu/wfs?request=getcapabilities),
  which allows non-navigational use only. **The WFS data, and every screenshot drawn from it,
  is not for navigational purposes.** The plugin indexed the WFS layers `DepthArea_A` and
  `Sounding_P`, fetched 2026-10-18 for 22.02–22.15° E, 60.025–60.125° N, as one cell named
  `FI4WFS01`.
- **What the WFS lacks:** land, rocks, wrecks, obstructions and survey quality (`M_QUAL`). For
  these screenshots, land is every part of the box that no depth area covers, and the whole box
  is given CATZOC B. A real ENC cell carries these objects itself.
- **How the maps were drawn:** the map images draw the plugin's own outputs
  (`/ukc-style.json`, `/envelope`, `/route-check`) over the WMS with MapLibre GL. They were not
  taken in a chart plotter.

The chart data is not in this repository; only the screenshots are. Each map screenshot repeats
the attribution and the not-for-navigation notice in its footer.

The admin page and three of the Freeboard screenshots in §13 (Open setup, the setup steps in the
panel, the route-check legs) are newer: Signal K server 2.37.0 and
Freeboard-SK 3.5.0, with the Traficom WFS read through Charts Provider's WFS proxy and given
CATZOC A1, a vessel of draft 0.9 m and beam 2.5 m with a 0.1 m margin, and the water level set
manually to +0.2 m. Freeboard draws the same Traficom S-57 WMS as the background chart. The
setup steps in §3 are the page of version 0.19.0 drawn in a browser with example settings, without
a Signal K server.

## 2. The whole picture

```mermaid
flowchart LR
  ENC[S-57 and S-101 ENC cells<br/>.000 and updates] --> IDX[(Chart index<br/>built once,<br/>saved to disk)]
  NAV[Signal K navigation<br/>position, COG, SOG,<br/>heading, wave height] --> LA
  VES[Vessel<br/>draft, length, beam] --> Q
  WL[Water level<br/>none, manual,<br/>Signal K tide, FMI, S-104] --> Q
  IDX --> Q
  subgraph Q[Questions asked of the index]
    LA[Look-ahead<br/>every second]
    RC[Route check<br/>on request]
    TILES[UKC tiles<br/>on request]
    QRY[Point / area query<br/>on request]
  end
  LA --> OUT1[navigation.underKeel.*<br/>notifications.navigation.underKeel<br/>GET /envelope]
  RC --> OUT2[leg results]
  TILES --> OUT3[vector tiles + style]
  QRY --> OUT4[class, P and explanation]
```

The plugin reads the charts once and keeps a compact depth index. Everything else asks that
index one question: _what is the shallowest charted depth anywhere under this shape, and how
sure is the chart about it?_ The shape is the boat's predicted hull positions for the
look-ahead, a corridor around each leg for a route check, or a map tile for the overlay.

## 3. Setting it up

![Plugin configuration in the Signal K admin UI](images/how-it-works/config.png)

Here no chart provider is chosen and the depths come from the Traficom WFS feature, read
through Charts Provider's WFS proxy; the setup check at the top says what is still missing.

The setup steps, opened with **Open setup** in Freeboard's Under-keel details panel, ask for the
same essentials in three steps:
the boat on a side view whose keel, margin line and sounder can be dragged, with its air height
and air margin for bridges and overhead cables, the water-level
source with the one that fits the charts' datum marked, and a warning style, with a switch for
each optional feature. The admin page asks for them first too and shows the rest under **Show
expert settings**.

![The setup steps: boat, water level and warnings](images/how-it-works/setup-panel.png)

The plugin reads unencrypted S-57 cells as delivered, each `.000` with its updates, with GDAL
compiled to WebAssembly, from the chart provider service chosen in **Charts provider**:
every cell signalk-charts-provider-simple shares in its ENC store, where its ENC Charts sets
and the charts it converted keep their cells (the [README](../README.md#prepare-the-charts)
has the details). S-101 cells in that store, and those Charts Provider serves (2.37.0 or later),
are read beside them with `@dirkwa/s-100`. The plugin has no cells directory of its own. Each
index box asks that plugin for the ENC cells of its area: with its area downloads on, it downloads the free ENC
there, the cells are shared like any chart set's, and their arrival rebuilds the index. Where
the vessel has no coverage and the charts provider explains it, the reason adds what it
answered: downloading, no ENC for this area, not running, or too old to ask. Where it holds
cells reaching the box but none at the vessel, and is not downloading, the gap is the
charts' and the reason names no charts provider answer. The Traficom WFS depths do not depend
on it. At a server start that plugin shares its store only once its charts are loaded, after
this one has started and read the store where it keeps it; when the store it then shares holds
the same cells, nothing is rebuilt and only the note that it was not running goes. A charts
provider still starting, or one that does not download an area, is said in the reason and the
debug log; one too old to be asked, or one whose answer failed, goes to the error log.
The draft comes from **Boat**, or else from Signal K `design.draft.maximum`; length and beam fall back to `design.length.overall` and
`design.beam`. Without a draft the engine stays `unknown`. The water level comes from the
source picked under **Water level** (section 8).

The index is built at the first start, in a child process so the server keeps running, and
saved under the plugin data directory; until it is ready the engine is `off` with the reason
`building chart index`. Later starts load the saved index (a large one in the background,
`off` with `loading chart index` meanwhile) unless a cell was added or removed, or a cell's
`.000` or update files changed name, size or modification time; then the index is rebuilt and
the index reason in `/status` names the cells.
**Rebuild index at start** rebuilds it on every start. An index saved by an older plugin version
whose index format differs is rebuilt too, and so is one whose files cannot be read, as a power
cut during a save can leave them; the reason then names the read error.

A charts provider store that is gone, or holds no cell while the saved index holds cells read
from it, most likely sits on a drive that is not mounted: the saved index stays in use, and the
reason says so. A saved index of an older index version is not used then: the reason asks for
the charts to be mounted so it can be rebuilt. A Traficom WFS refresh then keeps that index too, rather than replace its
charted hazards with WFS depths alone; with an index of WFS depths alone, or none, it builds
without ENC. The index records the source it was built from (`source.json`: the charts
provider, wherever its store is), so this holds only for that source. A source chosen since that has no cells yet does not keep another source's index: the
engine reports that source's cells as not found until they arrive. An index saved without a
readable `source.json`, as plugin versions before 0.4.0 saved it, records no source and is taken
as the current source's.

Only the coarse part of the depth pyramid stays in memory; its fine tiles are read from the
saved file, a few kilometres square at a time, when the look-ahead, a route check, a query or
a map tile first reaches them, and the blocks around the boat and ahead on its course are read
before it gets there. Up to 32 MiB of them are kept. A block that is not read yet counts as an
area without chart coverage, never as clear water.

The status line at the top of the plugin's page shows the engine state and its reason, for
example `Monitoring: unknown — position stale`, or `Monitoring: warn — shoal ahead` without the
seconds to shoal, which `GET /status` gives. It changes when its words change; a change only in
its numbers, such as an HDOP, shows at most every 30 s.

## 4. From chart cells to a depth index

![Traficom chart of the area](images/how-it-works/chart.jpg)

![What the plugin indexed for the same area](images/how-it-works/indexed.jpg)

The first picture is the chart; the second is what the plugin indexed for the same box: depth
areas shaded by their shallowest depth (`DRVAL1`), soundings as red dots, and land where no depth
area exists.

### What is read

| S-57 object                  | Used as                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `M_COVR` (CATCOV 1)          | where the cell has data; outside every coverage is no data                       |
| `M_QUAL` (`CATZOC`)          | survey quality, which sets the depth and position σ                              |
| `DEPARE`, `DRGARE`           | area depth from `DRVAL1`; missing `DRVAL1` counts as 0 m                         |
| `SWPARE`                     | guaranteed depth, σ 0.1 m unless a shallower hazard inside sets the depth        |
| `SOUNDG`                     | point depths                                                                     |
| `UWTROC`, `WRECKS`, `OBSTRN` | point hazards at `VALSOU`; without it, land when `WATLEV` 1, 2, 4 or 6, else 0 m |
| `LNDARE`, `COALNE`, `SLCONS` | land                                                                             |
| `PONTON`, `FLODOC`, `HULKES` | land                                                                             |
| `UNSARE`                     | no depth: read as a coverage gap, never as water                                 |

The 0 m of an object without a charted depth is the plugin's own assumption. Where the chart
states a depth made for ships, that one counts instead: a pipeline across a dredged channel gives
way to the channel's dredged depth and marks the water there `DEPTH_UNKNOWN`. Such water is never
clear: a route over it is at best `unverified`, and the look-ahead at best gives the notice
"obstruction ahead, depth not charted". This holds for a line or an area that an official chart says
is always under water, over dredged water of the same chart. Anything else stays at 0 m, a rock or
wreck charted as a point too, as a boat can go round it.

An S-101 cell is read as the same objects: each feature type under the S-57 object the IHO's
S-101 feature catalogue names for it, such as `DepthArea` as `DEPARE` and `FoulGround` as
`OBSTRN`. Where it states the survey quality for several periods, the worst of them counts.

Inside a cell's coverage, a place that no depth area, land or unsurveyed area reaches has no
depth either; a sounding's burn disc does not make it water.

Where cells of different usage bands overlap, the larger-scale cell wins and the smaller one
only fills gaps. A cell's band is the third character of its name, else its `DSID_INTU`, else
its compilation scale: Inland ENC cells (purpose 7) at 1:2 000 count as berthing, band 6. An
S-101 cell's band comes from its optimum display scale.

### How the index is built

```mermaid
flowchart TD
  A[Read every cell's .000 and updates<br/>with GDAL] --> B[Sort features into coverage, quality,<br/>depth, swept, hazards, land]
  B --> C[Widen a point hazard or sounding in unassessed<br/>water to a disc of 2 × σP; elsewhere the query<br/>counts its chart position]
  C --> D[Start at zoom 10 tiles over all coverage]
  D --> E{Is the tile uniform?<br/>fully inside coverage, and no<br/>shallower depth, quality edge<br/>or swept edge crosses it}
  E -- yes --> F[Store the tile once:<br/>shallowest depth, widest σ, flags]
  E -- no, and not yet zoom 20 --> G[Split into 4 children] --> E
  E -- no, at zoom 20 --> H[Store the leaf with the shallowest depth<br/>of everything touching it]
  F & H --> I[(Saved index:<br/>pyramid + hazard list + cell catalogue)]
```

- A tile stores the shallowest depth of anything that touches it, so a query never gets a depth
  deeper than the chart shows anywhere in its shape.
- A point hazard or sounding in assessed water stays in the tile it falls in; the query spreads
  it by its survey's position uncertainty like a depth area (section 5). One in unassessed
  water, which spreads nothing, is burned into a disc of radius 2 × σP of the unassessed survey,
  1 km. Land and shoreline charted as a point, such as a boat hoist or a dock, is placed by the
  chart's drawing like a shore (below), where the chart states how accurate that is.
- Each tile also keeps what it spreads by its chart position: its survey's σP with the
  shallowest depth the survey places (soundings and point dangers), and the σ of the chart's
  drawing with the shallowest depth it places (land, shoreline and depth areas). The drawing
  is placed by the cell's compilation scale (1 mm on the chart, so 6 m at 1:12 000), or by an
  `M_CSCL` area's smaller scale where one reaches the tile, not by CATZOC; on an edge or node
  whose QUAPOS, read from GDAL's primitive layers, says it is not surveyed it is read as four
  times less accurate (24 m at 1:12 000).
- A leaf zoom of 20 makes the smallest tile about 19 m across at 60° N. The Nauvo box built
  158,784 tiles.
- Each stored tile also carries flags: `NO_COVERAGE`, `UNASSESSED` (no survey quality, or
  CATZOC U), `SWEPT`, `DREDGED`, `DEPTH_UNKNOWN`, `NO_DEPTH`.

### Learning from your own soundings

The living chart is off by default. When it is on, the plugin reads the boat's depth sounder
and keeps a running estimate of the depth in each cell of the index, about 76 m across at
60° N:

1. **Quality gate.** A sounding counts only with a satellite fix, HDOP below 2, a plausible
   depth, a position measured within 2 s of the depth and a measured, not fallback, water level.
   Roll is not read: a heeled transducer measures a slant, longer than the depth, and the living
   chart only ever marks water shallower than charted.
2. **Reduce to chart datum.** The water level at that moment is taken off the measured depth.
3. **Update the cell.** The chart's depth and σ are the starting point; each sounding moves
   the estimate and narrows its σ.
4. **Discrepancy.** After at least 5 soundings on at least 2 separate passes, a cell whose
   estimate is more than 2σ shallower than the chart is marked shallower. Every check then
   uses the shallower depth: look-ahead, route check, query and the UKC overlay. A Signal K
   note marks the place on the chart with the evidence, its depth rounded down to 5 cm; it is
   rewritten at most every 5 minutes as the estimate drops.

Own soundings only ever make the chart shallower. Deeper readings never raise a charted depth,
so a faulty transducer cannot switch off a hazard. The shallower cells survive a change of the
index's leaf zoom: each new cell takes the shallowest depth of the old cells it holds. The
shallower cells are saved to `livechart.json` within 10 s of being marked. Each cell's estimate
is appended to `cells.ndjson` every 10 minutes, but only for the cells sounded since the last
save, and the soundings are appended to `soundings.ndjson` every minute. Below 1 kn, or without
a fresh SOG, that file keeps one sounding per cell per minute, so a sounder on a moored boat
does not wear the storage; every sounding still updates its cell's estimate. The estimates are
capped: once more than 10 000 cells could be dropped, those sounded longest ago go first, down
to 9 000. A cell marked shallower, or one still waiting for its chart to be read, is never
dropped. A cell that has read 1σ shallower than the chart but has not yet had 5 samples over
2 passes is a shoal waiting for its evidence: such cells are capped on their own the same way,
so they are not crowded out by ordinary ones. At start the shallower cells apply at
once, and the estimates are checked against the chart in the background; meanwhile
`GET /livechart/discrepancies` marks a cell whose chart is not read yet `pending: true`. A file
that does not load whole is renamed to `<name>.bad-<time>` and reported, so it is never saved
over. The accepted soundings can be exported as
IHO crowd-sourced bathymetry (CSB) GeoJSON from `GET /livechart/csb.geojson`; nothing is
uploaded anywhere.

### Survey quality to uncertainty

The CATZOC accuracies are read as 95 % bounds, so σ is half the table value. `d` is the
charted depth.

| CATZOC   | Position ± | Depth ±        |
| -------- | ---------- | -------------- |
| A1       | 5 m        | 0.5 m + 1 % d  |
| A2       | 20 m       | 1.0 m + 2 % d  |
| B        | 50 m       | 1.0 m + 2 % d  |
| C        | 500 m      | 2.0 m + 5 % d  |
| D        | 1000 m     | 4.0 m + 10 % d |
| U / none | 1000 m     | 4.0 m + 10 % d |

## 5. How deep is too shallow: the risk number

For each spot the plugin estimates the under-keel clearance (UKC) and how uncertain it is:

```text
UKC = charted depth + water level − draft − wave allowance − margin
σ²  = σ_chart² + σ_water² + σ_draft² + σ_wave²
P(UKC < 0) = Φ(−UKC / σ)          Φ = standard normal distribution
```

| Term           | Source                                             | σ                     |
| -------------- | -------------------------------------------------- | --------------------- |
| charted depth  | the index (section 4)                              | CATZOC table          |
| water level    | the configured source (section 8)                  | from the source       |
| draft          | configuration or `design.draft.maximum`            | 0.05 m by default     |
| wave allowance | 0.4 · significant wave height                      | 50 % of the allowance |
| margin         | **Extra safety margin under keel**, 0 m by default | 0                     |

The look-ahead applies no wave allowance while no wave height has arrived, and none once the
last one is over 10 s old; in that second case a `normal` state says "wave height stale: no
wave allowance applied".

P is the probability that the keel touches. The plugin compares P with three levels:
**alert 1 %**, **warn 5 %**, **alarm 20 %** (configurable under **Look-ahead**).

Worked example: leg 2 of the route in section 10 passes a 3 m depth area at 2.5 m/s.

```text
charted 3 m (±0.53 m) + 0.2 m water level (manual) − draft 2.2 m − wave 0 m
  → μ = 1 m, σ = 0.54 m, P = 3.19 %
```

The mean clearance is 1 m. With σ 0.54 m that leaves a 3.19 % chance of touching, which is
above the route check's accepted 1 %. The notification message uses the same sentence, so the
plotter shows which term decides the result.

## 6. Every second: the look-ahead

![Look-ahead in clear water](images/how-it-works/lookahead-normal.jpg)

Once a second the plugin predicts where the hull will be over the next minutes and asks the
index about each predicted hull position (a "footprint").

```mermaid
flowchart TD
  T([every second]) --> I{Chart index loaded?}
  I -- no --> OFF[state off]
  I -- yes --> D{Draft known?}
  D -- no --> UNK1[state unknown:<br/>vessel draft not configured]
  D -- yes --> P{Position younger than 10 s<br/>and finite?}
  P -- no --> UNK2[state unknown:<br/>no position / position stale]
  P -- yes --> M{COG and SOG fresh?}
  M -- no --> ONE[check only the hull<br/>at the current position]
  M -- yes --> S{SOG ≥ 0.5 kn?}
  S -- no --> ONE
  S -- yes --> CONE[fan of five tracks from COG, SOG<br/>and rate of turn, for<br/>H = the longer of the minimum horizon,<br/>60 s by default, and<br/>look-ahead distance ÷ SOG]
  ONE & CONE --> Q[for each step: one footprint<br/>around the five hulls; shallowest depth<br/>+ σ from the index, P per index tile,<br/>keep the highest]
  Q --> ST[state table and hysteresis,<br/>section 7]
  ST --> Z{inside a<br/>silent area?}
  Z -- yes --> AL[warn and alarm published<br/>as alert with the reason]
  Z -- no --> PUB[publish values, envelope,<br/>escape heading and notification]
  AL --> PUB
```

The prediction is a fan of five tracks. The central track keeps the current speed and rate of
turn. The other four add or take 1σ of course (5°) and of rate of turn (0.1°/s), because the
course becomes less certain the further ahead it goes. A turn is held for at most 60 s; after
that the track runs straight.

At each step the plugin places the hull rectangle (length × beam) on each of the five tracks
and joins them into one footprint, the convex hull of the five. The index is asked about that
footprint, so the water between the tracks is checked too. The footprint gets a buffer for
position error, at least 10 m or 2σ of the position uncertainty, and grows fore and aft with
the speed uncertainty. The chart's own position error is not added to that buffer. A tile
beyond it counts with its P(UKC < 0) times Φ(−g/σP), the chance the chart is off by its
distance g in its direction: a drying area 50 m beyond the buffer counts with 2 % in CATZOC B
water (σP 25 m) and 42 % in C (σP 250 m), and the depth reported under the boat is the depth
charted there. Its flags (no coverage, unassessed) count within 2 × σP. Unassessed and Traficom
WFS water spreads no depth, since it never reads as `normal` anyway.

The water charted between counts too (survey shadow). A shoal lies under the boat only if the
water charted closer is off by as much, since its survey measured that water where the boat
is. So a tile counts with at most Φ(−r/σ) for any distance r up to its own, σ being the worst
survey σP within r of the buffer, the boat's own water included: a drying flat in CATZOC D
water (σP 500 m) 300 m beyond 250 m of CATZOC B water (σP 25 m) counts with Φ(−250/25), nothing,
and its flags do not reach the boat. A strip of B water only 30 m wide still lets it count
with Φ(−30/25) = 12 %, and the explanation says "behind 30 m of water placed ±50 m". Water
with no coverage, no assessed survey or no depth stops the shadow, as does a part of the index
not yet loaded. The position σ comes from the GNSS (HDOP × 3 m, 5 m without HDOP) and
is raised by the integrity check in section 7.

The warning window is set by the warning style: 120 s with Balanced, 180 s with Early, 90 s with
Late. Within it the steps are 3 s apart. Each footprint sweeps the hull from the step before, so
for a fast boat it is the hull drawn out along the track rather than one snapshot, and the
footprints cover the track with no buffer at all; the buffer is left for the position's
uncertainty, and no footprint moves when the buffer changes. At 5 kn (2.6 m/s) the Balanced
horizon is 214 s. Past the warning window, the widest window a state is raised in, only every
k-th step is scored, so that one footprint sweeps at most three hull lengths (every 3rd at 6 kn,
every 23rd at 1 kn, for a 12 m hull). A tick scores at most 400 footprints: a long horizon at
low speed spaces the footprints past the window wider still, up to three hull lengths, and only
beyond that is the horizon cut; within the window the steps stay 3 s apart. Where a footprint past the window is the
first to reach the warn or alert level or a coverage gap, the steps it skipped are scored too, so the time
to shoal and the time in the reason are those of the 3 s steps. The look-ahead distance is
at most 5 NM (9260 m) and the minimum horizon at most 600 s.

With fresh COG and SOG and SOG at least 0.5 kn, the horizon reaches the configured look-ahead
distance (555.6 m, 0.3 NM, with Balanced; below 18 kn), so slowing down does not shorten the
envelope. The same distance takes longer, though: 154 s at 7 kn, 270 s at 4 kn. Warn and alarm
count seconds to the shoal, so at lower speed they come closer to it. Below 0.5 kn, or when COG or
SOG is stale, only the hull at the current position is checked.

Speed adds no depth: there is no squat term, since a small boat at its speeds sinks only a few
centimetres, which the margin and the σ of the draft cover. Roll is not read: there is no heel
term, and the keel counts at full depth whatever the boat's heel.

## 7. States, alarms and what you see

| State     | When                                                                                    | Notification                       |
| --------- | --------------------------------------------------------------------------------------- | ---------------------------------- |
| `alarm`   | P ≥ 20 % within 60 s, or mean UKC < 0 within 30 s                                       | `alarm`, visual + sound            |
| `warn`    | P ≥ 5 % first reached within 120 s, or part of a footprint has no chart coverage        | `warn`, visual + sound             |
| `alert`   | P ≥ 1 % anywhere in the horizon, including a P ≥ 5 % more than 120 s away               | `alert`, visual                    |
| `normal`  | none of the above, with fresh position, course and speed                                | `normal`                           |
| `unknown` | no draft, no or stale position, stale course/speed, non-finite input, an internal error | `alert`: "UKC monitoring degraded" |
| `off`     | no chart index, or the plugin is stopped                                                | `alert`, or `normal` when stopped  |

The rows are checked top to bottom; the first match wins. A clean `normal` is then downgraded
when it rests on less than full input:

- course or speed stale: `unknown` ("only the current position is checked");
- something of unknown depth across a dredged channel (`DEPTH_UNKNOWN`, section 4): `alert` with the
  reason.
- water level is a fallback: `alert` with the fallback's reason.

A state is raised after 2 consecutive seconds at its level and lowered after 5 consecutive seconds
below 80 % of its threshold, so a footprint that touches a shoal edge now and then does not toggle
the alarm. Only footprints inside the state's own window count for lowering: 60 s for `alarm`, 120
s for `warn`. `unknown` and `off` apply at once: missing input is never held as an earlier state.
The state before them is remembered, so when input returns it still takes 5 clear seconds to lower
it, and a higher state is taken at once. A tick that checked nothing, as with the position lost,
leaves the notification of a `warn` or `alarm` sounding, its own reason first, until a tick checks
the chart again. An `alert` in a silent area stays silent while the area counts (below).

### The approach, step by step

The simulated vessel runs west at 5 kn along 60.0814° N toward an island. The envelope is
coloured per footprint class (green clear, amber caution, red danger) over the UKC overlay.

|                                                     |                                                   |
| --------------------------------------------------- | ------------------------------------------------- |
| ![normal](images/how-it-works/lookahead-normal.jpg) | ![alert](images/how-it-works/lookahead-alert.jpg) |
| ![warn](images/how-it-works/lookahead-warn.jpg)     | ![alarm](images/how-it-works/lookahead-alarm.jpg) |

| State    | Vessel at | Reason published            | Why                                                           |
| -------- | --------- | --------------------------- | ------------------------------------------------------------- |
| `normal` | 22.0790 E | none                        | no footprint in the 214 s horizon reaches P 1 %               |
| `alert`  | 22.0750 E | `shoal risk ahead in 168 s` | the island is in the horizon, but more than 120 s ahead       |
| `warn`   | 22.0710 E | `shoal ahead in 90 s`       | P ≥ 5 % reached within 120 s                                  |
| `alarm`  | 22.0670 E | `shoal ahead in 18 s`       | P ≥ 20 % within 60 s, and the mean UKC is below 0 within 30 s |

In `alert`, `warn` and `alarm` the deciding point is the island itself, with P > 99 %. What
changes is how soon the boat gets there. The white ring is the centre of the index tile that set
the highest P; in clear water that can be a large tile whose centre lies off the track.

The escape heading published at the same points is 255° in `alert`, 245° in `warn` and 220° in
`alarm`: a turn to port that passes south of the island, growing as the island gets closer.

The thresholds and time windows come from the warning style, Early, Balanced or Late (the
[README](../README.md#settings) has the table); the values above are Balanced. Under **Show
expert settings**, **Look-ahead** overrides any of them:

![Look-ahead and route check settings](images/how-it-works/config-lookahead.png)

### Signal K values

![navigation.underKeel in the Data Browser](images/how-it-works/databrowser.png)

Computed once a second and sent when they change: `state` and `envelopeRev` also every 5 s
while unchanged, the other values every 10 s. At the dock that is a `state` and an
`envelopeRev` point every 5 s for a history logger, not every second.

**Liveness.** A client that shows these values treats `state` (or `envelopeRev`) not received
for 15 s, three missed keep-alives, as stale: it shows the state as unknown and drops the
numbers, never the last `normal`. A value counts from its own timestamp, so the copy Signal K
replays on subscribe is stale on arrival once it is over 15 s old. The plugin's status widget
and its chart runtime do this (`STALE_MS` in `public/ukc-shared.js`); the runtime withdraws
the look-ahead envelope 15 s after the last `envelopeRev`. When the plugin stops it publishes
`state` `off`. `notifications.navigation.underKeel` is not a liveness signal: it is sent on a
change of state, kind of reason or hazard, and its countdown at most every 30 s.

| Path                                         | Unit  | Meaning                                                                                                                                                                                                           |
| -------------------------------------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `navigation.underKeel.state`                 |       | `normal`, `alert`, `warn`, `alarm`, `unknown`, `off`                                                                                                                                                              |
| `navigation.underKeel.clearance`             | m     | lowest mean UKC over the horizon                                                                                                                                                                                  |
| `navigation.underKeel.clearanceSigma`        | m     | σ of that clearance, from the same footprint                                                                                                                                                                      |
| `navigation.underKeel.risk`                  | ratio | highest P(UKC < 0) over the horizon                                                                                                                                                                               |
| `navigation.underKeel.timeToShoal`           | s     | seconds until P first reaches the warn level; null if it does not                                                                                                                                                 |
| `navigation.underKeel.escapeHeading`         | rad   | true heading to turn to, below; null in `normal` or no way out                                                                                                                                                    |
| `navigation.underKeel.envelopeRev`           |       | increments when `GET /envelope` changes; starts at the start time in ms, so no rev repeats after a restart. Below the low speed it stays put while the drawing moves less than 5 m and no class or number changes |
| `navigation.underKeel.waterLevel`            | m     | water level applied above chart datum                                                                                                                                                                             |
| `notifications.navigation.underKeel`         |       | state, message and the explanation of every term                                                                                                                                                                  |
| `notifications.navigation.positionIntegrity` |       | GNSS fix doubtful, below                                                                                                                                                                                          |

`clearance` is `null` when nothing is charted, and also when a footprint reaches land, as in the
Data Browser picture: the lowest UKC is then −∞, which JSON cannot carry. `state` and `risk`
still say what is ahead.

When the plugin stops it publishes `state` `off` and every other `navigation.underKeel` value as
`null`, so no reading outlives the monitoring.

The notification is sent at once when its state, the kind of reason or the named hazard
changes. While those hold, a new countdown or term in its message goes out at most every 30 s;
`navigation.underKeel.timeToShoal` carries the current countdown. Its `data.explanation`
carries each term of the sentence as a number, plus the deciding chart cell and its edition,
and the named hazard when one set the depth. Its fields are in
[`schemas/navigation-safety/notification.json`](../schemas/navigation-safety/notification.json).
The server adds `id` and `status` for acknowledging and silencing.

### Escape heading

In `alert`, `warn` and `alarm` the plugin also looks for a way out. It tries headings in 5°
steps out to 90° either side, smallest change first, each reached by a turn at the boat's
maximum rate of turn (3°/s by default) and scored with the same spread as the look-ahead's
five tracks: course ± 5° and rate of turn ± 0.1°/s. The first heading that stays clear over the
whole horizon wins; if none does, the one with the most time before shoal water. The footprint
at the vessel is the same on every heading and is not counted. When no heading does better
than holding a steady course, or none stays clear past the first step, the escape heading is
null: there is no heading to recommend. If you are turning toward a shoal and simply stopping
the turn clears it, the escape heading is your current heading. The result is published as
`navigation.underKeel.escapeHeading`. It is searched at most every 3 s and held in between,
once the second's other values are out. A state held by hysteresis publishes the latest
search's heading, or null once the look-ahead itself reads `normal`, never the heading found
when the state was raised. After a tick that takes over 250 ms (slow hardware or a long
horizon), the next search is skipped, the heading is null and the plugin status says why until
a search runs again, at the earliest 3 s after the skip. A search that takes over 250 ms keeps
the heading it found, the next search waits 3 s from the tick after it, and the plugin status
says the searches are slow until one is fast again. The plugin only publishes it; it never steers.

### Position integrity

The look-ahead is only as good as the position. Each second the plugin compares the GNSS fix
with a dead-reckoning track from heading, speed through water and a current learned while the
boat holds its course. When the fix moves further from that track than their combined
uncertainty allows, as when GNSS is jammed or spoofed:

- the position σ is raised to the distance between them, so every footprint grows;
- `notifications.navigation.positionIntegrity` is raised as `warn` with the reason.

A footprint grows by at most 500 m. When 2 × σ is more than that, the chart beyond 500 m is not
read, and the look-ahead state is at least `warn` with the reason, for example "position
uncertainty 1996 m: GNSS and dead reckoning differ by 1996 m"; no escape heading is searched.

A fix that is not a satellite fix sets the position σ to at least 50 m, and an HDOP above 4 is
reported the same way. Without speed through water the check cannot run; the notification and
`/status` say so.

### Silent areas

Many charts draw a berth as land, so the alarm would sound for as long as the boat lies there. A
silent area (`mooringZones` in the settings) is a Signal K region the skipper chose. **This is my
berth: silence it here** in the under-keel details draws one around the boat, and the setup page
lists every region drawn on the server to choose from. Nothing else in the plugin silences a
warning.

![The berth button in the under-keel details, and the same place once the berth is marked](images/how-it-works/silent-berth-button.png)

![The setup page: a region drawn by hand chosen as a silent area](images/how-it-works/silent-own-area.png)

In an area `warn` and `alarm` are published as `alert` with its name, never as `normal`, while all
of these hold:

- every risky footprint lies in the region, and in none of its holes, such as water cut out around
  a rock;
- `navigation.state`, as signalk-autostate sets it, says nothing but `moored`. Where nothing sets
  it, or not yet after a server start, the area counts;
- the echo sounder, where there is one, shows at least the water the draft, the waves and the
  margin take;
- the position uncertainty does not outgrow the 500 m buffer (above).

The reason says whether the depth is measured. The regions are read every minute. One deleted on
the plotter brings the alarm back at the next read, and the plugin forgets it. **Remove my berth**
in the under-keel details deletes the one the button made, and the alarm is back at once.

### Grounding detector

The optional grounding detector, off by default, is the only part of the plugin that writes
`notifications.grounding`, the Signal K emergency that means "aground". It fires when all of
these hold:

- SOG falls by more than 70 % within 5 s, from at least 0.5 m/s;
- there was no gear change in the last 10 s;
- the measured depth is within 0.3 m of the draft, or the look-ahead puts P ≥ 80 % under the
  boat;
- when an acceleration path is configured, a deceleration of at least 2 m/s² in the last 5 s.

It holds until SOG stays above 0.5 m/s for 10 s.

## 8. Water level

| Source         | What it reads                                                                                                                                                                                                                                                        | σ                                                                     |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `none`         | chart datum (0 m); a guess (at least `alert`, legs at best `unverified`) on a chart whose datum is not low water, and the reason names the source to set, below                                                                                                      | 0.3 m                                                                 |
| `manual`       | the height you enter above chart datum                                                                                                                                                                                                                               | the σ you enter                                                       |
| `signalk-tide` | `environment.tide.heightNow`; from 5 min after the reading the lower of it and `heightLow`, until 6 h past `timeLow` (or the `heightLow` reading); for bridges and cables the higher of it and `heightHigh`, until 6 h past `timeHigh` (or the `heightHigh` reading) | the σ you enter                                                       |
| `fmi`          | Finnish Meteorological Institute sea-level forecast, anchored to the nearest gauge                                                                                                                                                                                   | grows with lead time and gauge distance, plus the datum σ             |
| `s104`         | IHO S-104 level from signalk-tidal-currents (`tidalCurrentsS100`), only on charts on the level's own vertical datum; chart datum, marked, on any other                                                                                                               | the source's, else 0.15 m + 0.02 m/h (forecast) or 0.3 m (prediction) |

```mermaid
flowchart TD
  S[configured source] --> F{data newer<br/>than 30 min?}
  F -- yes --> OK[use it, with its σ]
  F -- no --> FB[chart datum, or the last level<br/>when lower, σ 0.3 m,<br/>marked as fallback]
  FB --> AL[look-ahead: at least alert, with the reason<br/>overlay: nothing drawn as clear<br/>route check: no leg is ok]
```

With `none`, chart datum stands in for the level only on charts referred to a low-water datum
(LAT, MLLW and the like, the Inland ENC low-water references 31, 36 and 38, approximate LAT, 42,
and the Great Lakes' Low Water Datum, 25), where the tide seldom leaves less water than charted. On a chart whose
`VERDAT` is mean water (3, 19 and 26, as on the Finnish ENCs), high water or a local datum, the
Baltic is often 0.3–0.8 m below chart datum, so the level is degraded and treated as a
fallback, as above, until a source is configured. The reason names the datums and the source
to set, for example "no water-level source, and chart datum is not low water (VERDAT 3,
VERDAT 26); set Water level source to fmi in Finnish waters, or to signalk-tide or manual";
`fmi` is named only when one of those datums maps to an FMI series. No source is chosen
automatically. Own soundings are not used then either.

FMI reports above theoretical mean water and above N2000. Each cell's S-57 vertical datum
(`VERDAT`) is mapped to one of them: codes 3, 19 and 26 map to mean water by default, cells on
N2000 need an entry under **Chart datum mappings**, and an unmapped datum is matched with
σ 0.5 m. A cell whose `M_SDAT` or `M_VDAT` areas use another `VERDAT` than its `DSID` is
matched as unknown too, with those codes listed as `datumAreas`. The plugin fetches FMI every
600 s by default, after the vessel moves 10 km from the forecast point, and each minute from
when the held forecast is 25 minutes old until a fetch succeeds; the 1 Hz loop never waits on
the network.

The forecast holds within 30 km of the point it was fetched for. The look-ahead and
`navigation.underKeel.waterLevel` use it at the vessel. A route leg, a UKC tile or a
`POST /query` area takes the level where it is: a tile with every corner within 30 km of the
forecast point is drawn at the forecast, and any other tile at the lower of the forecast and
the fallback, marked degraded, with nothing `clear`.

A route planned by signalk-route-planner takes the water level of the region it is planned in,
not the vessel's: the forecast is fetched at points across the region, and the plan is held to
the lowest of them for depth and the highest for bridges. A trip at Helsinki planned from a boat
at Pargas reads Helsinki's water. Where FMI has no forecast the plan is made at chart datum and
its legs say so (`WATER_LEVEL_FALLBACK`). A point of the region with no forecast because FMI did
not answer it (a timeout, an error status other than "No data available", a response with no
sea-level values), or with a stale forecast, puts the region's level on the fallback, marked the
same way: only a point FMI says it has no data for is left out of the region.

A forecast or tide feed gives the level for a time on the system clock. A Raspberry Pi without
a real-time clock or time sync can boot hours off, so the plugin compares the system clock with
GNSS time (`navigation.datetime`, taken once two values advance with the time between them, so
a stopped receiver's last value is not GNSS time): while they differ by more than 60 s, an `fmi`,
`s104` or `signalk-tide` level is the fallback above, with the reason "system clock N s ahead of GNSS
time". Stored data dated more than 5 s after the system clock, as after the clock is set back,
is stale until the clock passes its time again. An incoming Signal K value stamped more than 5 s
ahead is taken with its time of receipt.

`GET /plugins/signalk-underkeel/v1/status` shows the source, the level applied, the source's
health and the datum mapping per cell.

## 9. The UKC overlay

![UKC overlay for draft 2.2 m at +0.2 m water level](images/how-it-works/ukc-overlay.jpg)

`GET /plugins/signalk-underkeel/v1/tiles/ukc/{z}/{x}/{y}.pbf` serves vector tiles from zoom 11,
one layer `ukc`, every index cell classed for the current draft and the water level valid at
that tile (section 8):

| Class        | Colour | Rule                                                             |
| ------------ | ------ | ---------------------------------------------------------------- |
| `danger`     | red    | P ≥ warn level (5 %)                                             |
| `unverified` | purple | no coverage, unassessed survey, no depth data, or unknown depth  |
| `caution`    | amber  | P ≥ alert level (1 %)                                            |
| `clear`      | green  | everything else; never drawn while the water level is a fallback |
| `land`       | none   | left to the chart                                                |

A cell is also drawn at least as bad as a route check or `POST /query` there would read it from
the cells around it: each one's P times Φ(−g/σP) for its distance g, and an unverified cell's
flags within 2 × σP. The overlay leaves out the survey shadow (section 6), so beside poorly
surveyed water it can draw a margin the look-ahead and a query no longer count. Water 30 m from a drying area in CATZOC B water (Φ(−30/25) ≈ 12 %) is
therefore `danger`, and so is water up to about 400 m from a 0 m area in C water; unassessed
and Traficom WFS water spreads no depth and is `unverified` anyway. A part of a cell raised
only so carries `reach`.

The style draws `clear` and every `reach` part at 25 % opacity and the other classes at 55 %,
so the solid colours are the chart's own depth areas and the faint margin around them is its
position uncertainty. Over the chart's blue water `danger` looks purple-red and `caution`
looks grey-tan.

A tile's classes stay the same while the threshold depth moves within a range: each cell
changes class only where its P crosses the alert or warn level. The plugin records that range
for every tile it serves, and `GET /tiles/ukc/changes` lists the tiles whose range the water
level at that tile, the draft and the wave allowance have left, that a moved FMI forecast point
carries across its 30 km reach, in which an own sounding changed a cell, or near a block of the
index that was read in or dropped since the tile was drawn. When the index or the draft goes
away, and again when it comes back, it answers `all`, so a host without the Signal K stream
drops every tile it holds.
The background runtime asks every 15 s and after each 1 cm water-level move, and Freeboard
fetches only the tiles listed. With the tide rising 2 mm/s that is 2 tile fetches a minute in
a z14 view instead of 108. The cells of each tile and the reach of their neighbours are kept
between requests, in a cache bounded in bytes (`TILE_CACHE_BYTES`), and walked again when the
index changes or an own sounding changes a cell in the tile, so a fetch after a water-level move
only re-classes the cells. The encoded tile is kept too, with its gzip, in a second byte-bounded
cache (`DRAWN_CACHE_BYTES`, both in `ukc-tile-cache.ts`), and served again while the
water level stays within the tile's range and the σ, risk levels and fallback flag are the same;
a tile is compressed off the event loop.

`GET /ukc-style.json` is a MapLibre style for these tiles. The plugin also registers a
`plotterExtensions` resource that declares the overlay, so a plotter that supports the Plotter
Extensions API can offer it as a layer.

![UKC overlay close up](images/how-it-works/ukc-overlay-close.jpg)

Closer in, each drawn cell is one index leaf:

- `danger` rings the islands where the depth areas start at 0 m;
- `caution` follows the 3 m depth areas: mean UKC 1.0 m at zero speed, σ 0.54 m, P about 3 %;
- 6 m and deeper water is `clear`;
- the chart's land and the leaves the index counts as land are left undrawn. Where the WFS
  depth areas stop short of the WMS shoreline, that strip is land to the plugin, so blue chart
  water shows through without an overlay colour.

Where a map tile is drawn coarser than the index, as in the first picture, each drawn cell
takes the shallowest depth and widest σ of the index cells under it. A coarse cell that holds
both land and water is therefore `danger`, and the overlay never shows a cell safer than any
part of it.

## 10. Checking a route

![Route check result](images/how-it-works/route-check.jpg)

A route check takes a route, either as geometry or as a Signal K route resource, and checks
each leg at the time the boat would be on it. The request fields are listed in the
[README](../README.md).

From 0.14.0 a route check, a route repair and a departure window run in a worker thread of the
plugin's own, and the Signal K server keeps handling deltas and requests while one runs. The
thread is on unless **Run route work in a thread of its own**, under Route check in the
settings, is cleared. A request the thread cannot take runs on the server's thread, as every
request does once the thread has died three times in a row, until the plugin restarts; the
server answers late while such a request runs.

The thread is given the water level and the living chart's soundings as they stood when the
request's turn came. On the server's thread a forecast fetched or a sounding taken while a
request runs can reach what the request checks after it, but not a result it already holds: a
departure window reuses a leg's status from an earlier departure, whatever was sounded since.
From the same level and soundings the two threads give the same answer, with one exception.
Where a route reaches a depth block compressed to over 256 kB that is not loaded, the server's
thread reads no chart coverage there until the block has loaded, and a leg over it is
`unverified` or worse. The thread reads the block on the spot and, when the read succeeds,
answers from it. A block that cannot be read (a damaged one) stays without coverage.

```mermaid
flowchart TD
  R[route] --> L[for each leg]
  L --> C["corridor = leg ± cross-track limit 30 m<br/>+ half the beam (no position buffer);<br/>tiles beyond count by P × Φ(−g/σP)"]
  C --> W[lowest water level between<br/>arrival at the leg's start and end]
  W --> Q["highest P(UKC &lt; 0) in the corridor"]
  Q --> F{"corridor touches land, or<br/>P ≥ 5 × accepted P<br/>(at most 50 %, at least accepted P)?"}
  F -- yes --> FAIL[fail]
  F -- no --> U{"no coverage, unassessed<br/>survey or no depth data?"}
  U -- yes --> UNV[unverified]
  U -- no --> M{"P ≥ accepted P<br/>(1 % by default)?"}
  M -- yes --> MAR[marginal]
  M -- no --> OK[ok]
```

The corridor follows the leg as the chart draws it, the rhumb line, and on a long leg also
the great circle a course computer may steer instead. A fallback water level then turns an `ok`
leg into `unverified`. The route in the picture runs
from east to west at 2.5 m/s:

| Leg | Status       | P(UKC < 0) | Shallowest charted | Why                                              |
| --- | ------------ | ---------- | ------------------ | ------------------------------------------------ |
| 1   | `unverified` | 0          | 10 m               | starts east of 22.15° E, outside the indexed box |
| 2   | `marginal`   | 0.0319     | 3 m                | passes a 3 m depth area (section 5)              |
| 3   | `ok`         | 0          | 10 m               | open water                                       |
| 4   | `ok`         | 0          | 15 m               | open water                                       |
| 5   | `ok`         | 0          | 6 m                | past a 6 m depth area, mean UKC 4 m              |
| 6   | `fail`       | 1          | land               | the corridor crosses an island                   |

Each leg also returns its length, ETA at both ends, minimum UKC, σ, flags, the deciding position
and hazard, the explanation, and the response lists the cell editions used. A hazard's `valsou` is
the depth the chart states for it, and null where it states none: it then counts at 0 m, or as land
if it dries.

Depth is not all a leg is held to. With the boat's air height set (**Air height**, or Signal K
`design.airHeight`), a bridge or an overhead cable the corridor passes under must clear it by
the air margin (**Air margin** in the setup steps and under the expert boat settings, 0.5 m
unless you set another) at the highest water while the boat is there: a 17 m mast passes
under an 18 m bridge at mean water and fails it (`AIR_DRAFT`) when the sea stands 1 m above.
Some sources draw a bridge shorter than the water under it: the FTIA's are 100 m lines across the
navigation line, or 50 m disks. When the index is built, an end of an overhead line that lies
in water is extended to the land or the edge of the chart, at most 2 km, and a point or disk in
open water grows to the water around it, so a leg beside the drawn line is still held to the
clearance. An index saved before 0.15.0 is rebuilt once for it, or not loaded while its charts
are away (section 3). A small-scale chart often draws a bridge without the clearance the harbour chart
states: its blank gives way to the harbour chart's bridge, while a clearance it does state still
counts. A clearance no chart gives leaves the leg `unverified`. One that states no datum, as the FTIA's bridge register
on the Traficom WFS and Open Data Charts, is held to the highest water above chart datum: a
6 m bridge passes a boat 4 m high while the forecast with its uncertainty stays under 1.5 m.
One whose stated datum the water level cannot be related to, or measured against no
water-level source, is held to 2 m of rise. Too low at that, each leaves the leg `unverified`;
a higher one passes, marked
`CLEARANCE_RISE_ASSUMED`. One above a high water datum (MHW, MHWS and the like) is held to a
rise of 0.5 m and passes marked the same. A restricted area with entry prohibited fails the leg, and so does a traffic
separation lane sailed against its direction or crossed at a shallow angle. Over the Traficom
WFS or Open Data Charts a leg is `unverified` already, and with an air height its reason adds
"air height checked only against the bridges and overhead cables these charts show, which may
not be all there are".

### Suggesting a way round

`POST /route-repair` takes the same body as the route check. For every leg that is `fail` or
`marginal`, it searches for a path around the shoal:

1. A grid of cells is laid around the leg, reaching half the leg's length beyond it on every
   side, and at least 300 m and twice the corridor's half-width; each cell is at least half the
   corridor's half-width. A cell is blocked when its corridor would fail, or when it touches
   water the plugin cannot check: no coverage, unassessed survey or no depth. A repair never
   routes through unchecked water.
2. The cheapest any-angle path through the open cells is found. Water with a higher grounding
   probability costs more, so the path keeps away from the margin.
3. Waypoints are dropped wherever the straight line between their neighbours still passes the
   check, so the result has as few turns as it can.

The answer lists the waypoints to insert into each failing leg and the legs they make, checked
like any route. Legs are repaired in order, each checked at the time the detours before it bring
the boat there, and the answer also holds the whole route with every waypoint inserted, checked
again, so a leg a detour makes late shows its status at the new time. It never moves an
existing point. When no path is found, the leg says why and gets no waypoints. Each leg's search
and checks have a fixed amount of work, counted in chart tiles read rather than in time, so the
same request gives the same answer on any machine. A leg that needs more is refused with no
waypoints and a reason that names where to add a waypoint to split it. One request repairs a
bounded number of legs within a bounded total of work, and any further ones are listed as not
searched; the limits are in [plan §4.11](DEVELOPMENT-PLAN.md). A plotter shows the answer as a
suggestion; the skipper decides whether to use it.

### Choosing when to leave

`POST /departure-window` also takes the route-check body, plus a horizon and a step: by default
every 15 minutes over the next 48 hours. It checks the route for each departure with the water
level the forecast gives for the time each leg is sailed, up to one step later so a departure
between two samples is covered too, and returns the intervals in which
every leg is `ok`, with the worst status of each departure. A leg is checked again only when
its water level changes. With an accepted P of at least 0.1 %, a leg that passed at one level
is not checked at a higher level, and a leg that failed at one level is not checked at a lower
level, since more water never makes its depth worse; below 0.1 % every level is checked. That
holds for depth alone: more water takes room under a bridge, so with an air height set a leg's
results are kept apart for each high water it is held to, and a leg is checked again whenever
that changes. A window over a long route or one of many legs is refused when it
would cost one request too much work; a longer step or a shorter horizon fits it. The limits
are in [plan §4.11](DEVELOPMENT-PLAN.md). In Finnish waters this matters during low-water spells; in tidal waters it works as a tide-gate
planner.

## 11. Asking about one spot

The query endpoint answers the same question for one point or area at the water level there,
using the draft in the request when one is given and the configured vessel draft otherwise: the class, P(UKC < 0), the deciding hazard, the explanation and the same sentence
as the notification. With FMI, a point or area that reaches, with its buffer, more than 30 km
from the forecast point gets the lower of the forecast and the fallback level, as a route leg
does, and is never `clear`. A plotter can use it for a cursor readout.

## 12. Traficom WFS depths (optional)

With **Traficom WFS depths** enabled, the plugin downloads Traficom's INSPIRE WFS depth areas
and soundings for a box around the vessel and adds them to the index as one more cell. **The
data is not for navigational purposes**: Traficom licenses it for non-navigational use only.

```mermaid
flowchart TD
  P[vessel position, checked periodically] --> D{more than half the box radius from<br/>the box centre, or the edge ahead<br/>closer than a rebuild's run?}
  D -- no --> KEEP[keep the current index]
  D -- yes --> W[in a child process: download the WFS<br/>depth layers for a box ahead along the course]
  W --> B[rebuild the index in the same process, copying from the saved index<br/>the tiles whose chart features and box state are unchanged]
  B --> S[swap the new index in;<br/>the look-ahead keeps running]
  W -- fails --> E[keep the old index, report the error,<br/>retry after a longer back-off]
```

- **Box:** radius 10 km by default (2–25 km). With the default, a new box is fetched once the
  vessel is 5 km from the centre, or earlier at speed: once the edge ahead is closer than 1.5
  times the distance the vessel covered during the last download and rebuild, plus the
  look-ahead distance and the band inside the edge where the look-ahead can read no coverage
  (the 500 m position buffer cap plus 1.86 km of chart position reach, counted up to half the
  radius). The new box is centred where the vessel will be when it is ready, at
  most 8 km ahead, so a slow Raspberry Pi at planing speed is not left at the old box's edge.
- **Box size at speed:** a box must hold 1.5 times the distance run during a build plus the
  look-ahead and that band. The build time is the last measured one, grown with the build area
  for a larger box. A box too small for the speed is rebuilt at once at the smallest size that
  holds the speed with some headroom, up to **Largest index box at speed**, which by default
  grows with the RAM the system reports (WFS boxes 25 km at most). A grown box is kept until
  the speed needs clearly less of it, and shrinks only at a rebuild due anyway. When no box up
  to the cap holds the speed, the status says so, for example "chart box 10 km is too small
  for 15.0 kn with 12 min builds: no box size keeps up". A larger box whose build hits the heap
  limit lowers the cap for the run. The steps, headroom and caps are in `src/box-sizing.ts`.
- **Outside the box:** the state is what no coverage gives anywhere (`warn`), and the reason
  names the box, for example "no chart coverage at the vessel: outside the chart box, the box
  is rebuilding around the vessel (last build took 5 min)", or "at the chart box edge", or "a
  box rebuild is due", or "the box rebuild failed and is retried". No coverage inside the box,
  more than the 1.86 km chart reach from its edge, keeps the plain reason. A route leg that is
  `unverified` for no coverage and whose corridor reaches past the box gets a `reason` saying
  it is outside the chart box; the details panel lists it under the leg table.
- **Rebuild:** a new box copies from the saved index every tile down to z15 (0.6 km across at
  53° N) that lies inside both the old and the new box, or in both boxes' 2 km build-area band
  outside them, and is built from the same chart features: the same cells, compared by their
  files or bytes, and the same features of them. Tiles a changed cell reaches are built again,
  so with the WFS on, whose cell is downloaded anew for each box, the tiles its features reach
  are. The index is byte for byte the one a fresh build makes. A 5 km move of the 10 km
  Waddenzee box of ENC cells copied 66 % of the tiles' nodes and took 7 s instead of 12 s
  (x86). With `boxRadiusKm` 0 and the WFS on, a refresh copies the z10 roots (about 20 km
  square) that neither the old nor the new WFS box reaches.
- **Priority:** the WFS cell is named as usage band 1 but ranks below every ENC band, so any ENC
  cell, a band-1 overview cell included, wins on a tile its coverage holds whole, even where
  another ENC cell's edge crosses that tile. Only on a leaf tile that no ENC coverage holds whole,
  where an ENC coverage edge crosses it, do both cells' depths count: the shallower one sets the
  depth and the tile is not for navigation. The Open Data Charts cell shares the WFS cell's rank;
  where both cover, the shallower depth counts.
- **Land:** the WFS has no land objects. Water that no depth area reaches is land, so a gap in
  the data never reads as open water.
- **Survey quality:** the WFS has none. The plugin assumes the CATZOC set under **Survey quality
  to assume** (default B). It sets each sounding's danger radius: B 50 m, C 500 m, U 1000 m.
- **Rocks, wrecks and obstructions** are not in the WFS, so they are missing wherever it is the
  only source.
- **The FTIA's fairway register** (Finnish Transport Infrastructure Agency, CC BY 4.0) is read
  beside the depths: fairway areas at the depth each is swept to, navigation lines with the
  draft each is laid out for and the depth it is swept to (a design draft the FTIA writes as 0
  is none stated), leading lines, speed, wake, anchoring and motor-power restriction areas, and
  bridges at the lowest clearance the bridge register and the waterway signs state. A route
  check holds a leg to the bridges and areas, and signalk-route-planner keeps to the lines. A
  layer that fails to download is left out and named with the feature counts of `GET /status`'s
  `wfs` section (`failed`). A feature or object with no readable geometry (a bridge or clearance
  sign: no readable first position, the only part of it read) is left out and counted there (`malformed`: the count and the first reason), and the rest of the register is
  read. Open Data Charts carries the same register in Finland, and both
  sources make the same objects from it.
- **Never safe:** every index cell from the WFS carries `NOT_FOR_NAVIGATION`. Where the
  look-ahead would otherwise say `normal`, it says `alert` with the reason "depths from the
  Traficom WFS: not for navigational purposes; no rocks, wrecks or survey quality". Route legs
  over it are `unverified`, and the overlay draws it `unverified`, never `clear`. Warnings and
  alarms over WFS water are raised as usual.
- **Status:** `GET /status` has a `wfs` section with the box, its fetch time, the feature counts
  and the notice; the plugin status line repeats the notice while the source is on. Its
  `chartBox` section (also for a box of ENC cells alone) has `rebuild` while a build runs:
  `startedAt`, `elapsedMs`, `radiusKm`, the build process's last `phase` (`download`, `cells`,
  `roots`, `save`) with `done`/`total`, and `estimateMs` from the last build; `sizing` with the
  next box's `radiusKm`, `enough`, `neededKm`, `capKm` and `sog`; and `summary`, the line the
  plugin status and the details panel show, such as "chart box rebuilding (10 km): building
  roots 12/40, started 2 min ago, last build took 5 min". The build process posts progress at
  each phase's start and end and at most every 2 s between; the cells phase counts each cell as
  it is read or taken from the cell cache. While the first box builds, the engine's reason says
  so with the phase, for example "building the chart box around the vessel: reading cells 3/7".
- **Cell cache warming:** once a box of ENC cells is in use, a child process at the lowest CPU
  priority reads into the cell cache every cell within 1.8 box radii of it, as far as the next
  box can reach (centred inside this one, at most 0.8 of its radius ahead), keeping the
  entries of the box in use. A rebuild ends it first and it never runs beside one; an entry it
  leaves half-written is a temporary file that the next build removes.

## 13. In Freeboard

The plugin serves its own Freeboard UI through the Plotter Extensions API, so Freeboard itself
needs no change. The chart-list, look-ahead and risk screenshots use a Freeboard-SK
3.4.0-beta.1 build with the Traficom WMS chart, on a route from the Nauvo fairway west to
Stenskär harbour at 7 kn, with a 1.8 m draft. The panel and setup screenshots use Freeboard-SK
3.5.0 with the same chart, on the route signalk-route-planner plans from the 272° leading line
east of Gullkrona to Stenskär harbour, sailed at 6 kn with a 0.9 m draft (§1).

| Where in Freeboard                     | What the plugin adds                                                                                                                                                                                                  |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Layers → Charts → Plugin layers        | Under-keel look-ahead (on), Under-keel route check (on), Under-keel risk (off)                                                                                                                                        |
| Widget grid                            | Under-keel status: state colour, minimum clearance, time to shoal and the reason                                                                                                                                      |
| Toolbar button (boat icon), the widget | Under-keel details panel: state, water level, a leg table per route on the chart, and **Open setup**                                                                                                                  |
| Hidden background page                 | refetches the envelope on each new revision (every 3 s without a Signal K stream), checks the routes on the chart 1 s after each change and every minute, and passes the under-keel notification to the details panel |

### Setting it up in Freeboard

The plugin appears in Freeboard without any Freeboard setting. What can be set:

- **Which layers draw.** Layers → Charts lists the plugin's three layers under **Plugin
  layers**, above the charts, each with its own tick box and opacity.
- **The chart under them.** These screenshots add the Traficom S-57 WMS of section 1 as a
  chart, with the server's paper-chart symbol style (`STYLES=style-id-245` when written);
  without a style the server draws its default one.
- **The plugin's own settings.** **Open setup** at the bottom of the details panel.

![Freeboard: the plugin layers in the chart list](images/how-it-works/freeboard-layers.jpg)

_Layers → Charts: the look-ahead and the route check are on, the risk overlay is off, over the
Traficom chart with paper-chart symbols._

![Freeboard: Open setup at the bottom of the Under-keel details panel](images/how-it-works/freeboard-open-setup.jpg)

_South of Gullkrona on the 272° leading line, heading west at 6 kn with a 0.9 m draft, the
look-ahead warns of the 0 m area at the Korsskär beacon ahead of the turn. The depths come from
the plugin's Traficom WFS feature, not from an ENC cell, so water only the WFS covers is never
`normal`. The details panel ends with **Open setup**._

![Freeboard: the three setup steps in the details panel](images/how-it-works/freeboard-setup-steps.jpg)

_**Open setup** loads the three steps into the same panel; the link at the top goes back to the
details. The draft and margin come from the plugin settings, 0.9 m and 0.1 m; the hint under the
draft says what Signal K's `design.draft.maximum` holds._

### What it shows

![Freeboard: the look-ahead envelope ahead of the vessel and the status widget](images/how-it-works/freeboard-lookahead.jpg)

_Heading west at 7 kn, the envelope reaches the islet ahead and is coloured by state, here
warn. The widget at the top shows the state, the minimum clearance and the time to shoal. The
route legs are coloured by the route check._

![Freeboard: the UKC risk overlay switched on from the chart list](images/how-it-works/freeboard-risk.jpg)

_Under-keel risk is off by default. Ticked in the chart list, it draws the UKC tiles of §9 over
the chart._

![Freeboard: the details panel with the route-check legs](images/how-it-works/freeboard-panel.jpg)

_The boat 50 m before the route's turn south into the Stenskär channel, heading along the leg.
The details panel lists every leg of each route on the chart. Every leg fails at the route
check's 30 m cross-track corridor: the WFS lines these narrow channels with 0–3 m depth areas,
which count as 0 m, and with gaps no depth area covers, which count as land.
signalk-route-planner plans such passages at the harbour corridor, the hull on its line, so
the same legs passed there. In the channel the look-ahead reaches the land beside the boat and
raises `alarm`._

The widget and the panel use Freeboard's depth unit. On a host that lacks a capability, the
page says what is missing: no Signal K stream on the widget, or no shared routes in the panel.

### Day, dusk and night

The widget, the details panel and the setup steps share one set of colours (`public/theme.css`)
in three schemes. **Day** is light. **Dusk** is dark and follows the device's dark-mode
setting. **Night** follows Freeboard's night mode: a black page on which nothing is brighter
than a dim grey (relative luminance at most 0.3, under a third of the day page's white), so a
look at the panel does not spoil the eyes' adaptation to the dark. Every text colour reads at
WCAG AA, 4.5:1, on the surfaces it is drawn on, in each scheme; a test holds every colour to
that. Setup opened from the panel keeps the panel's scheme.

![The details panel and the status widget in the day, dusk and night schemes](images/how-it-works/panel-themes.jpg)

## 14. What the plugin never does

- It never reports `normal` on stale position, missing draft, missing index, missing chart
  coverage or a fallback water level. Each gives `unknown`, `off`, `warn` or `alert` with a
  reason.
- It never marks a route leg `ok` when the corridor lacks coverage or survey quality, or when
  something of unknown depth crosses it in a dredged channel; such legs are at best `unverified`.
- It never sends autopilot or steering commands.
- Only the optional grounding detector writes `notifications.grounding`; look-ahead warnings
  use `notifications.navigation.underKeel`.
- A silent area never turns a warning into `normal`.
- Its own soundings never make the chart deeper, and it never uploads them.
- A suggested repair never moves an existing route point and never routes through unchecked
  water.

## 15. Known limits

- The index resolves about 19 m at 60° N. A leaf that touches land counts as land, so up to one
  leaf width of water along a shore is drawn as land or danger.
- Burn discs are as wide as the survey's position uncertainty: a CATZOC C sounding blocks a
  disc 1 km across, and since each C tile also counts 500 m beyond a footprint, the sounding
  reaches a footprint up to 1 km away.
- An index leaf that straddles two survey zones takes the worse zone's σ when the zones
  together cover it, their boundaries split differently or overlapping, or apart by up to
  0.5 m. A wider gap leaves the leaf unassessed. The same holds for two cells of one usage band
  meeting along an edge: covered across a seam up to 0.5 m wide, no coverage across a wider one.
- The UKC overlay does not apply the survey shadow, so it can draw a margin beside CATZOC C or
  D water that the look-ahead, a route check and a query leave out.
- Only unencrypted S-57 and S-101 cells are read: S-63 encrypted cells must be decrypted first.
- The look-ahead follows course and turn rate, not the route. In a winding fairway it sees the
  shore ahead before each bend and raises warn or alarm until the boat turns.
- Freeboard shows the envelope and leg colours through the Plotter Extensions API. It cannot
  colour legs while they are dragged in its route editor; the check runs 1 s after the change.
  Other plotters get the same data as GeoJSON and vector tiles.

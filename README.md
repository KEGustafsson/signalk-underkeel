# signalk-underkeel

A [Signal K](https://signalk.org/) server plugin that warns before a boat runs into water too
shallow for its keel. It reads S-57 and S-101 electronic nautical charts (ENC), combines the
charted depth and the survey quality behind it with the vessel's draft, motion and the current
water level, and publishes the risk of grounding ahead, route checks and a depth overlay for chart
plotters such as [Freeboard-SK](https://github.com/SignalK/freeboard-sk).

> Advisory navigation aid, non-commercial. Not ECDIS, and not a replacement for official
> charts or a proper lookout: always carry and use an official nautical chart, paper or ENC.

- [For users](#for-users): what the plugin does, installing it, preparing charts, settings,
  what you see, optional features, limits and troubleshooting.
- [For developers](#for-developers): architecture, repository layout, building and testing,
  the REST API and Signal K data model, contributing and releasing.
- [Documentation map](#documentation-map) and [licence](#license).

![Underkeel in Freeboard-SK](docs/images/how-it-works/combo-pic.jpg)

# For users

## What it does

Every second the plugin predicts where the boat will be over the next minutes, from its
position, course and speed over ground and rate of turn, as a fan of five tracks. Along each
track it lays the hull footprint, widened by the position uncertainty, and looks up the
shallowest charted depth under it. From that depth, the chart's survey quality (CATZOC), the
draft, a wave allowance and the water level it computes the probability that the
under-keel clearance (UKC) falls below zero, written P(UKC < 0), and sets a state:

| State     | When                                                                                          | Notification                       |
| --------- | --------------------------------------------------------------------------------------------- | ---------------------------------- |
| `alarm`   | P ≥ 20 % within 60 s, or the mean UKC below zero within 30 s                                  | `alarm`, visual and sound          |
| `warn`    | P ≥ 5 % first reached within 120 s, or part of a footprint has no chart coverage              | `warn`, visual and sound           |
| `alert`   | P ≥ 1 % anywhere in the horizon                                                               | `alert`, visual                    |
| `normal`  | none of the above, with fresh position, course and speed                                      | `normal`                           |
| `unknown` | no draft, no or stale position, stale course or speed, non-finite input, or an internal error | `alert`: "UKC monitoring degraded" |
| `off`     | no chart index, or the plugin is stopped                                                      | `alert`, or `normal` when stopped  |

The percentages and times in the table are the Balanced warning style; Early and Late use other
values (Settings), and an expert value overrides its own. A state rises after 2 s at its level and
falls after 5 s below 80 % of its threshold, so a footprint grazing a shoal edge does not toggle
the alarm. A `warn` or `alarm` sounds on while the position is lost, until the chart can be checked
again. Every notification carries the reason and the terms behind the number: the deciding depth,
its uncertainty, the water level and waves.

Besides the look-ahead the plugin:

- checks a planned route leg by leg at the water level expected when the boat gets there,
  suggests waypoints that route around a failing leg, and finds departure times in which every
  leg passes;
- serves a UKC overlay as vector tiles, classing chart areas `clear`, `caution`, `danger`,
  `unverified` or `land` for the current draft and water level;
- answers point and area queries for cursor readouts;
- adds its own pages to Freeboard-SK: the look-ahead envelope, route leg colours, the overlay,
  a status widget and a details panel.

It never reports `normal` on stale or missing input, never marks an unchecked route leg `ok`
and never steers the boat. The full list is under [Guarantees](#guarantees).

## Requirements

- A Signal K server on Node.js 22 or newer; S-101 cells need Node.js 22.18 or newer.
- Unencrypted S-57 or S-101 ENC cells for your area. The plugin brings its own readers; nothing
  needs installing. Encrypted S-63 cells are not supported.
- The vessel's draft, set in the plugin or in Signal K `design.draft.maximum`.
- GNSS position, course and speed over ground. Heading, rate of turn, speed through water,
  significant wave height and depth are used when present; roll (attitude) is not read.
- Optional: a Freeboard-SK build with the Plotter Extensions API to see the plugin on the chart;
  internet access for the FMI water level and the Traficom WFS depths.

Reference hardware is a Raspberry Pi 4.

## Install

Install **Under-Keel Awareness** from the Signal K App Store, or run `npm install
signalk-underkeel` in the server's configuration directory (usually `~/.signalk`). To run code
that is not released yet, run `npm install` and then `npm pack` in a clone of this repository:
`npm pack` builds `lib/` and writes the package as a `.tgz` file, which `npm install` with that
file's path then installs in the server's configuration directory.

Restart the server, then enable **Under-Keel Awareness** under _Server → Plugin Config_ in the
Signal K admin UI. Its runtime dependencies are gdal3.js (about 40 MB), which reads the S-57
cells, and `@dirkwa/s-100` (about 28 MB installed, most of it WebAssembly the plugin does not
load), which reads the S-101 cells.

**Victron Venus OS (Cerbo GX).** `package.json` asks for Node.js 22 or newer (`engines`), and CI
tests Node 22 and 24 only. Venus OS runs Signal K on the Node.js it ships, and this repository
does not record which version that is: check with `node --version` over SSH on the device before
installing. On an older Node, npm prints an `EBADENGINE` warning and installs anyway unless
`engine-strict` is set, and the plugin runs untested.

On a 1 GB machine such as a Raspberry Pi 3 or a Cerbo GX, keep the index box (the default
10 km) rather than indexing every cell, and consider **Index leaf zoom** 19. The setup check
shows the RAM and CPUs it finds and says the same; it never changes a setting.

## Prepare the charts

The plugin reads unencrypted S-57 ENC cells as they are delivered: each `.000` base cell with
its `.001`, `.002`, … updates beside it. It reads them from a chart provider service, chosen in
**Charts provider**: signalk-charts-provider-simple, which keeps the cells behind its ENC
charts in its ENC store (2.16.0 or later; 2.18.0 or later for the area requests below). Every
cell it shares is read: its ENC Charts sets, and the charts it converted from an upload or a
folder on the server while its **Keep the ENC cells of converted charts** is on, so an
exchange set or an Inland ENC download goes in by converting it there. The plugin keeps no
cells directory of its own. The pulldown marks a provider that is not running and says what
it shares now. When the charts provider writes new editions or updates of those cells, the
plugin restarts itself and rebuilds the index from them.

S-101 cells are read too: an S-101 cell in the ENC store, and the S-101 cells the charts
provider serves (2.37.0 or later), from its exchange sets and its Open Data Charts (S-100)
sets. Each is read in place with `@dirkwa/s-100`, its updates applied, and ranks by its band
as an S-57 cell does. Open Data Charts S-101 cells are read only with **Open Data Charts
depths** on, and are advisory as those depths are (below). When the charts provider's S-101
cells change, the plugin restarts itself and rebuilds the index from them.

Each new index box asks the charts provider for the ENC cells of its area. With its
**Download the ENC cells around the vessel** on, it downloads the free ENC cells there into its
chart set "Around the vessel" and the index is rebuilt with them. Where the vessel has no
chart coverage, the reason says what the charts provider answered: it is downloading the
area, it has no ENC for this area (with its reason, such as no free ENC covering it), it is
not running, or it is too old to be asked. Traficom WFS depths (below) are downloaded
whatever ENC the charts provider has, and with none at all; Open Data Charts depths (below)
are read from the sets downloaded in its Open Data Charts tab, also with no ENC.
S-57 cells are read in place with GDAL compiled to WebAssembly (gdal3.js), which the plugin
installs with it, and the updates are applied as they are read.
Nothing is converted or written next to the cells. A cell without an `M_COVR` coverage layer
is rejected, unless it is an overlay that charts nothing the plugin reads, such as the US Army Corps
of Engineers' buoys: that one is passed over and named in the status and the setup check. A cell's usage band comes from the third character of its name, else from its
`DSID_INTU`, else from its compilation scale by the IHO ranges: Inland ENC cells, purpose 7 in
both, at 1:2 000 are berthing (6). An S-101 cell's comes from its optimum display scale by the
same ranges. Depths in feet or fathoms and heights in feet, as the cell's
DSID states them, are read in metres; a cell in fathoms and feet, in units S-57 does not list,
or with `M_UNIT` areas in other units than its DSID is refused with the reason.

Land, shoreline and depth areas are placed by the cell's compilation scale (6 m at 1:12 000,
or inside an `M_CSCL` area that area's smaller scale) rather than by the survey's CATZOC (500 m
in zone C), so a jetty, a beach or a drying contour does not spread across navigable water;
soundings and point dangers keep the survey's CATZOC. Where the cell marks an edge or node as
not surveyed (QUAPOS) the drawing there is read as four times less accurate (24 m at 1:12 000),
and where it states a POSACC, half of it.

The index covers a box around the vessel, **Index box around the vessel (km)** (default 10 km
each way), and is rebuilt off the event loop as the vessel moves, so a large exchange set such
as NOAA's 698 East and Gulf coast cells is never indexed whole: only the cells reaching the box
are read (21 of them around Miami, 22 s at leaf zoom 20 on x86). Outside the box the plugin
reports no coverage, never clear water, and the reason says the vessel is outside the chart box
and whether it is being rebuilt; the plugin status and the details panel show the rebuild's
phase, start and the last build's duration. At speed the box grows past its radius, up to
**Largest index box at speed** (0 sizes it from the RAM), so the vessel cannot reach the edge
before the next box is built (docs/HOW-IT-WORKS.md §12). A radius under 2 km is raised to 2.
Until the first position arrives the engine is `off`
with the reason `waiting for the vessel position to build the chart box`; the box is built
as soon as one does, and meanwhile the reason says how far it has come, for example
`building the chart box around the vessel: reading cells 3/7`. Set the box to 0 to index every
cell.

At the first start the plugin builds a chart index from the cells in a child process and saves
it under the plugin data directory, `~/.signalk/plugin-config-data/signalk-underkeel/index`
unless **Chart index directory** says otherwise. Until the index is ready the engine is `off`
with the reason `building chart index`. The 12 NOAA cells around Miami (6.8 MB of `.000` and
updates) build in 19 s at leaf zoom 18 on x86. Later starts load the saved index, 0.1 s for
those cells, and rebuild it when a cell was added or removed, or a cell's `.000` or update files
changed; `GET /status` names the cells that caused the rebuild. **Rebuild index at start**
forces a rebuild on every start. A cell folder may be a symbolic link. What the build read
from each cell is kept, compressed, in `cell-cache` in the plugin data directory (at most 512 MB), so a
chart box refresh reads again only the cells whose files changed: the 10 km Waddenzee box
rebuilds in 12–15 s instead of 30–34 s on x86. Once a box is in use, a child process at the
lowest CPU priority reads into it the cells the next box can reach, so a box moved over cells it
had not met reads none during the rebuild: after a 6 km move the Waddenzee box was rebuilt in
8.6 s against 34 s for its first build (x86). A rebuild ends that process first. Deleting the
folder is safe; the cells are then read again.

Folders of GeoJSON layers exported by `scripts/enc-to-geojson.sh` for earlier versions are no
longer read: convert the original `.000` cells in the charts provider instead. Such a folder
named like a cell is listed in `GET /status` as skipped.

## Settings

There are two places to set the plugin up, and both write the same configuration:

- **Open setup** at the bottom of Freeboard's _Under-keel details_ panel (toolbar button with the
  boat icon), or `/plotterext/signalk-underkeel/setup.html` in a browser: three steps, boat, water
  level and warnings, in the same panel with a link back to the details. Drag the keel, the margin
  line and the sounder on a side view of the hull, or type the numbers. The boat step also takes
  the **Air height** and the **Air margin** that hold route checks and planned routes to bridges
  and overhead cables, and says what a bridge must clear with them, or that none is checked
  while no air height is set here or in Signal K. The page shows the draft and the air height
  Signal K already states, the vertical datum of your charts with the water-level source that fits
  it, and a setup check, which also lists the machine's RAM and CPUs with advice on the index
  settings. The warnings step has a switch for each optional feature. **Save and restart** needs
  a Signal K admin login.
- The plugin's page in the admin UI. It asks for the same essentials first; **Show expert
  settings** opens the rest, and an optional feature's fields appear once it is enabled. Admin
  UIs older than Signal K 2.32 show every field at once.

Every number has a range (`src/config-ranges.ts`), which both forms and `POST /settings` hold
to. A saved value outside it (a configuration edited by hand, or saved before the range) is
replaced toward caution: by the nearest value in range, or by the default where that is more
cautious, so a safety margin of 12 m is read as 10 m and an alert level typed as 5 as the
style's. Each replacement is logged and named in the setup check, `GET /settings`
(`replaced`) and `GET /status` (`settings.replaced`).

![The setup steps: boat, water level and warnings](docs/images/how-it-works/setup-panel.png)

| Setting           | What it does                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Charts provider   | the chart provider service whose ENC cells are read: signalk-charts-provider-simple; empty: no ENC                                                                 |
| Boat              | draft (empty uses Signal K `design.draft.maximum`) and safety margin under the keel (0 m); only the keel's lowest point counts, and waves are added on top (below) |
| Water level       | source (`none`, `manual`, `signalk-tide`, `fmi`, `s104`, see below); only the chosen source's fields are shown                                                     |
| Warnings          | Early, Balanced or Late, in the table below                                                                                                                        |
| Optional features | living chart (own soundings), Traficom WFS depths, Open Data Charts depths, grounding detector; all off until enabled                                              |

| Warning style      | Looks ahead | Alert at | Warn at, within | Alarm at, within | Alarm on negative mean UKC |
| ------------------ | ----------- | -------- | --------------- | ---------------- | -------------------------- |
| Early              | 0.5 NM      | 0.5 %    | 2 %, 180 s      | 10 %, 90 s       | within 30 s                |
| Balanced (default) | 0.3 NM      | 1 %      | 5 %, 120 s      | 20 %, 60 s       | within 30 s                |
| Late               | 0.2 NM      | 2 %      | 10 %, 90 s      | 30 %, 45 s       | within 30 s                |

Early is at least as cautious as Balanced in every column, and Balanced as Late.

The boat is its keel's lowest point, the draft, plus the safety margin. One correction that
only adds depth is applied on top; speed adds none: a small boat at its speeds sinks only a few
centimetres, which the margin and the draft's σ cover, so there is no squat term. **Waves**:
0.4 × the significant wave height: underway the look-ahead takes Signal K's
`environment.water.waves.significantHeight`, and none once it is over 10 s old (a `normal`
state then says "wave height stale: no wave allowance applied"); a route check or planning
session takes the request's `waveHeight`, else the **Planned significant wave height** (0 m by
default), never the sensor of the moment, since the route is sailed later and elsewhere.

There is no **heel** term: upright the keel is at its lowest, and a boat leaning over is put back
upright by a tack, a bear-away or dropping the sails within the look-ahead, so the keel counts at
full depth whatever the roll.

Expert settings, with their defaults:

| Group        | Settings                                                                                                                                                                                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chart index  | index directory, rebuild at start, index leaf zoom (20), box around the vessel (10 km)                                                                                                                                                                                       |
| Boat         | length, beam, air height (fallback: Signal K `design.*`); air margin under bridges and overhead cables (0.5 m); draft σ (0.05 m); wave allowance factor (0.4 × Hs)                                                                                                           |
| Look-ahead   | minimum horizon (60 s); position buffer (10 m, 2σ); fan spread (COG 5°, rate of turn 0.1°/s); escape-heading rate of turn (3°/s); and the distance, probabilities and windows of the warning style, each overriding the style when set                                       |
| Water level  | manual height and σ; FMI refresh (600 s); chart-datum mappings for FMI                                                                                                                                                                                                       |
| Route check  | planning speed (2.5 m/s), cross-track limit (30 m), accepted P(UKC < 0) (1 %); route work in a thread of its own (on)                                                                                                                                                        |
| Living chart | depth path and transducer offsets; Signal K notes for suspected shoals; CSB export metadata                                                                                                                                                                                  |
| Other        | silent areas (`mooringZones`, Signal K region ids); grounding detector acceleration path and threshold (2 m/s²); Traficom WFS survey quality (B) and box half-width (10 km); Open Data Charts survey quality (C) and dredged areas read as dredged (all with a stated depth) |

The saved configuration carries a version, `configVersion`. At the first start after an update
from a configuration without one, the plugin keeps a copy as `config-v1.json` in its data
directory, removes the look-ahead values the old admin form had filled in with their
defaults, so the warning style can set them, and saves the result. The warnings then
behave exactly as before; a value that differed from its default stays and overrides the
style. A configuration of version 2 is kept as `config-v2.json` and loses its ENC settings:
one that named a Charts Provider collection reads the whole charts provider from then on,
and one with an ENC cells directory reads no ENC until its cells are converted in the
charts provider and **Charts provider** is chosen, which the setup check asks for.

## Water level

The chart gives depths below chart datum; the water level is how far the sea stands above it.

- `none`: chart datum, with σ 0.3 m for the unknown tide. Low-water datums include the Inland
  ENC low-water references (VERDAT 31, 36, 38), approximate LAT (42, Rijkswaterstaat's
  Waddenzee cells) and the Great Lakes' Low Water Datum (25, as NOAA's cells state it). Wind can
  take the water further below it than σ allows for: 2.3 m at Toledo in the west of Lake Erie, in
  NOAA's levels for 2000–2025. On a chart whose datum is not a
  low-water datum, such as the Finnish mean-water ENCs (VERDAT 3, 19 and 26), this is a degraded
  level: the state is at best `alert`, route legs at best `unverified`, nothing `clear`, and
  own soundings are not used until a source is configured. The reason names
  the source to set: `fmi` in Finnish waters, otherwise `signalk-tide` or `manual`.
- `manual`: a fixed height above chart datum with its σ. It bounds the water from above too, for
  bridges: at 0 m with σ 0.3 m it says the water stands at most 0.6 m above chart datum, while the
  Great Lakes stood 1.7 m above theirs in the summer of 2019. Enter the gauge's level.
- `signalk-tide`: for 5 minutes after each reading, `environment.tide.heightNow` alone, for
  depth and for bridges and cables. After that, depth takes the lower of `heightNow` and
  `heightLow` until 6 h past `timeLow`, and bridges and cables the higher of `heightNow` and
  `heightHigh` until 6 h past `timeHigh`. Without `timeLow` or `timeHigh` the bound ends 6 h
  after `heightLow` or `heightHigh` was read. Without `heightHigh` the rise above a clearance is
  not known (2 m, `CLEARANCE_RISE_ASSUMED` or `CLEARANCE_UNKNOWN`). Two datums take their own
  rule whatever the tide feed sends: a clearance above a high water datum (MHW, MHWS and the
  like) a rise of 0.5 m, marked `CLEARANCE_RISE_ASSUMED`, and one above HAT no rise and no flag.
- `fmi`: the Finnish Meteorological Institute sea-level forecast at the vessel, anchored to the
  nearest tide gauge. FMI reports above theoretical mean water and above N2000. S-57 vertical
  datum codes 3, 19 and 26 map to mean water by default; cells on N2000 need an entry under
  _Chart datum mappings_. An unmapped datum widens σ to 0.5 m. The forecast applies within 30 km
  of the point it was fetched for, near the vessel; a UKC tile or query area reaching farther
  takes the lower of the forecast and the fallback below, and shows no clear water. A route
  planned through the planning API takes the forecast of its own region, wherever the vessel is:
  the lowest level across the region for depth and the highest for bridges, and chart datum,
  marked, where FMI has no forecast.
- `s104`: an IHO S-104 water level from signalk-tidal-currents, read in the server through its
  `tidalCurrentsS100` offer (`s104Levels`, proposed in issue #124): the level and its forecast
  at the vessel, asked every refresh interval and when the vessel is 5 km from where it was
  asked, and at points about 11 km apart across a planned region, all in one request. The level
  is above the vertical datum the source states (LAT, MLLW, …) and applies only to charts on that
  same datum. On any other chart, mean sea level included, the level is not used at all: chart
  datum, marked, with a reason naming both datums, since a level above mean sea level added to
  depths on LAT would claim metres of water that are not there. σ is the source's own where it
  states one, else 0.15 m for a forecast, growing 0.02 m an hour ahead, and 0.3 m for an
  astronomical prediction, which leaves out surge; _Least S-104 level uncertainty_ raises it.
  A level applies within 10 km of where it was asked, and a forecast issued over 36 h ago is
  stale. Where signalk-tidal-currents (0.7.1 or later) states each source's model run, a forecast
  is aged from that run, and a forecast that states none is taken as old: no level, and the level
  falls back as a stale source's does (below), marked. A level is read at a grid node of the
  source: a point whose node is over 5 km away has none, with the reason (2 km for a planned region's point), and a level the source converted to
  the charts' datum through a separation grid adds 0.1 m to σ in quadrature. Where the offer announces the
  options, the level is asked on the charts' datum, and a request given up is cancelled. When
  signalk-tidal-currents reports that its levels changed (a download, a delete, a priority change
  or a restart), the vessel's level is asked again without waiting for the next interval: at least 10 s after the last answer,
  and 60 s apart while such requests fail. An answer the charts cannot use when it arrives (no
  datum, a forecast too old, no level at that time, or another datum than the charts' while the level
  held is on theirs) does not replace the level held.

A source that stops updating falls back to chart datum, or to its last level when that was
lower, with a wider σ. So does `fmi`, `s104` or `signalk-tide` while the system clock differs from GNSS
time (`navigation.datetime`) by more than 60 s, since its level would be for another time.
While the level is a fallback the state is at least `alert` with the reason, and route legs are
`unverified`.

## What you see

### In Freeboard-SK

The plugin registers a `plotterExtensions` resource, so a Freeboard-SK build with the Plotter
Extensions API shows it without any change to Freeboard:

| Where in Freeboard              | What the plugin adds                                                                                                                       |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Layers → Charts → Plugin layers | Under-keel look-ahead (on), Under-keel route check (on), Under-keel risk (off)                                                             |
| Widget grid                     | Under-keel status: state colour, minimum clearance, time to shoal and the reason                                                           |
| Toolbar button (boat icon)      | details panel: state, water level and source, a leg table per route, and **Open setup** for boat, water level and warning style (Settings) |

The widget, the panel and the setup steps follow Freeboard's look: light by day, dark when the
device is in dark mode, and a dim night scheme, black with nothing brighter than a dim grey,
while Freeboard's night mode is on, so a glance at the panel keeps the eyes adapted to the
dark. Every text colour reads at WCAG AA in each scheme.

Routes shown on the chart are checked 1 s after each edit and every minute; the panel shows
each result's age and marks it "out of date" after 3 minutes, when the chart draws its legs
`unverified`. Stale status is shown as Unknown,
never as the last green state. [How it works §13](docs/HOW-IT-WORKS.md#13-in-freeboard) has
screenshots, including the plugin layers in the chart list and the setup steps in the panel.

![Freeboard: Open setup at the bottom of the Under-keel details panel](docs/images/how-it-works/freeboard-open-setup.jpg)

### In Signal K

| Path                                         | Content                                                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `navigation.underKeel.state`                 | `normal`, `alert`, `warn`, `alarm`, `unknown` or `off`                                          |
| `navigation.underKeel.clearance`             | predicted minimum UKC (m), and `.clearanceSigma` its σ                                          |
| `navigation.underKeel.risk`                  | highest P(UKC < 0) over the horizon                                                             |
| `navigation.underKeel.timeToShoal`           | seconds until the deciding footprint                                                            |
| `navigation.underKeel.escapeHeading`         | the heading with the longest time to shoal, when not `normal` (rad)                             |
| `navigation.underKeel.waterLevel`            | the level applied above chart datum (m)                                                         |
| `navigation.underKeel.envelopeRev`           | revision of the look-ahead geometry served at `GET /envelope`                                   |
| `notifications.navigation.underKeel`         | the state as a notification, with the reason and the explanation                                |
| `notifications.navigation.positionIntegrity` | `warn` when GNSS and dead reckoning disagree, the fix is not a satellite fix, or HDOP exceeds 4 |
| `notifications.grounding`                    | only from the optional grounding detector, when the boat has gone aground                       |

Any Signal K app can show these; the status line on the plugin's admin page reads, for
example, `Monitoring: unknown — position stale`. Each value is sent when it changes; `state` and
`envelopeRev` at least every 5 s, the others every 10 s. A display that shows them should read a
`state` older than 15 s as unknown, as the plugin's own widget does.

## Optional features

- **Silent areas.** Many charts draw a berth as land, and the alarm then sounds for as long as the
  boat lies there. In a silent area it is shown without sound. There are two ways to make one:
  - tap **This is my berth: silence it here** in the under-keel details while the alarm sounds. It
    marks an area 20 m past the hull, which Freeboard 3.5.0 or later shows on the chart;
  - draw a region on the plotter, then choose it under **Silent areas while moored** in the setup
    page.

  The alarm sounds again when any of these holds: part of the risk is outside the area,
  `navigation.state` says anything but `moored`, an echo sounder shows less water than the boat
  needs, or the position is too uncertain. Install
  [signalk-autostate](https://github.com/meri-imperiumi/signalk-autostate) to have that state set:
  without it an area is silent under way, too. Keep an area to the berth, since real shoals in it
  are silent too. To drop one, untick it in the setup page and save, or delete it on the plotter.
  **Remove my berth** in the under-keel details deletes the one the button made, where the boat
  lies in it.

- **Living chart** (off by default). Depth readings that pass a quality gate (good fix, HDOP
  under 2, a real water level) are reduced to chart datum per ~76 m cell. After five
  readings on two passes 10 minutes apart put a cell more than 2σ shallower than charted, the
  cell is lowered for every check and a Signal K note marks it. Own soundings never make a cell
  deeper. `GET /livechart/csb.geojson` exports them in the IHO crowd-sourced bathymetry format
  for you to submit; the plugin uploads nothing.
- **Grounding detector** (off by default). A sudden stop in water as shallow as the keel raises
  `notifications.grounding`.
- **Traficom WFS depths** (off by default, needs internet). Depth areas and soundings from
  Traficom's INSPIRE WFS for a box around the vessel fill gaps between ENC cells in Finnish waters.
  The data is licensed **not for navigational purposes** and has no rocks, wrecks or survey quality:
  water only it covers is at most `alert`, never `ok` in a route check and never `clear` on the
  overlay. Every ENC cell, band-1 overview cells included, takes precedence wherever it covers the
  water; the WFS ranks below every ENC band and fills only what they leave. With
  signalk-charts-provider-simple's local WFS proxy (its release after 2.24.0) the WFS, and the
  FTIA's fairway lines, are read through the proxy (**Via Charts Provider's WFS proxy**, on by
  default), which keeps each area downloaded and serves it again. Charts Provider offers the proxy
  as its `chartsProviderWfs` PropertyValue, and keeps only the WFS servers added in its WFS Data
  tab: the setup panel's Charts line names those this plugin reads that it does not keep, and how to
  add them. The WFS is read directly, bypassing that store, when the setting is off, Charts Provider
  runs no proxy or does not keep that WFS, or asking it for the proxy fails. Beside the depths
  the box reads the FTIA's fairway register (CC BY 4.0): navigation lines with the draft each is
  laid out for and the depth it is swept to, leading lines, speed, wake, anchoring and motor-power
  restriction areas, and bridges at the lowest clearance the bridge register and the waterway
  signs state, the same objects Open Data Charts carries in Finland.
- **Open Data Charts depths** (off by default). The
  [Open Data Charts](https://github.com/dirkwa/open-data-charts) sets downloaded in
  signalk-charts-provider-simple's Open Data Charts tab (2.26.0 or later) are read for the box
  around the vessel: depth areas, soundings, rocks, wrecks, obstructions and land, built from open
  data for waters without free official ENC, and the bridges, overhead cables, restricted areas,
  traffic lanes, anchorages, leading lines and fairway navigation lines the charts carry (in
  Finland the FTIA's, with the draft each line is laid out for). They are **not for navigation**: water only they cover
  is at most `alert`, never `ok` in a route check and never `clear` on the overlay. Every ENC cell,
  band-1 overview cells included, takes precedence wherever it covers the water; the charts rank
  below every ENC band, level with the Traficom WFS, and fill only what ENC leaves. Where both they
  and the WFS cover, the shallower depth counts. Their survey quality is an assumed CATZOC (C by
  default). Nothing is downloaded by the plugin and no token is needed: Charts Provider hands the
  tiles over in the server. They are read for the box around the vessel and each planning box
  (below), so not with **Index box around the vessel** at 0 and the Traficom WFS off.

## Guarantees

- Stale position, a missing draft, a missing index, missing chart coverage or a fallback water
  level never give `normal`; each gives `unknown`, `off`, `warn` or `alert` with a reason.
- A route leg without chart coverage, with unassessed survey quality or over something of unknown
  depth in a dredged channel is `unverified`, never `ok`.
- The plugin never sends autopilot or steering commands.
- Only the optional grounding detector writes `notifications.grounding`.
- A silent area never turns a warning into `normal`.
- A suggested route repair never moves an existing route point and never routes through
  unchecked water.

## Known limits

- The index resolves about 19 m at 60° N, and an index leaf that touches land counts as land,
  so up to one leaf width of water along a shore reads as land or danger.
- The look-ahead follows course and rate of turn, not the route: in a winding fairway it sees
  the shore ahead before each bend until the boat turns.
- Poor surveys widen hazards a lot: a CATZOC C sounding blocks a disc 1 km across.
- The UKC overlay does not look across the ±180° meridian, and wave height alone does not
  refresh it.
- No land-uplift correction is applied to old charts on mean-water datums.

[How it works §15](docs/HOW-IT-WORKS.md#15-known-limits) has the full list.

## Troubleshooting

`GET /plugins/signalk-underkeel/v1/status` on the server (for example
`http://localhost:3000/plugins/signalk-underkeel/v1/status`) reports the engine state, the
chart index and its cell editions, the look-ahead summary, the water-level source and the
datum mapping. Absolute paths in its reasons, replaced settings and silent area errors, in 5xx
replies and in notification messages show
as `<path>` (a cell file keeps its name); the plugin status line and the server log keep
them whole.

| Reason shown                                                  | Cause and fix                                                                                |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `vessel draft not configured`                                 | set **Draft** under Boat, or `design.draft.maximum` in Signal K                              |
| `position stale`                                              | no recent `navigation.position`; check the GNSS source                                       |
| `course or speed stale: only the current position is checked` | no recent COG or SOG                                                                         |
| `no chart index loaded`                                       | choose the charts provider; an index error is shown as the plugin's error                    |
| `no chart coverage`                                           | the boat or its footprints are outside every ENC cell                                        |
| `obstruction ahead, depth not charted`                        | something crosses the dredged channel and the chart gives no depth for it; look at the chart |
| `GDAL cannot read …` or `S-101 cell … cannot be read`         | damaged cell file; no index is built until it is replaced or deleted                         |

# For developers

## Architecture

```mermaid
flowchart LR
  ENC[S-57 and S-101<br/>ENC cells] --> IDX[(chart index:<br/>min-depth pyramid<br/>and hazard tree)]
  NAV[Signal K position,<br/>course, heading] --> LA
  WL[water level] --> LA
  IDX --> LA[look-ahead, 1 Hz]
  IDX --> RC[route check,<br/>repair, window]
  IDX --> T[UKC tiles, query]
  LA --> OUT[Signal K deltas<br/>and notifications]
  RC --> REST[REST API]
  T --> REST
  REST --> FB[Freeboard pages<br/>in public/]
```

The index is a min-depth pyramid over Web Mercator tiles: each node stores the shallowest
charted depth under it, the survey's position σ and coverage flags, so "how shallow is it
anywhere under this polygon" costs a few node visits. Point hazards (rocks, wrecks,
obstructions) sit in an R-tree. Every question the plugin answers, from the 1 Hz look-ahead
to a map tile, is that query against a different polygon. The design, risk model and budgets
are in the [development plan](docs/DEVELOPMENT-PLAN.md).

Source modules are layered, lowest first; a module imports only its own layer or a lower one,
and ESLint (`no-restricted-imports`) enforces it:

| Layer      | Directory         | Responsibility                                                 |
| ---------- | ----------------- | -------------------------------------------------------------- |
| foundation | `src/foundation/` | shared types, Signal K paths, geodesy and geometry             |
| ingest     | `src/ingest/`     | S-57 and S-101 reading, coverage mosaic, vertical datums, WFS  |
| spatial    | `src/spatial/`    | min-depth pyramid, hazard R-tree, index storage, build worker  |
| model      | `src/model/`      | vessel, water level providers, uncertainty, position integrity |
| engine     | `src/engine/`     | look-ahead, hysteresis, route check, repair, departure window  |
| livechart  | `src/livechart/`  | own soundings, posterior, discrepancy notes, CSB export        |
| api        | `src/api/`        | REST routes, request parsers, vector tiles, manifest           |
| entry      | `src/*.ts`        | plugin lifecycle, configuration, services and wiring           |

## Repository layout

| Path                         | Content                                                                                        |
| ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/`                       | the plugin, in TypeScript                                                                      |
| `lib/`                       | compiled output of `npm run build`; never edited, not in git                                   |
| `public/`                    | Freeboard pages: background runtime, status widget, details panel, setup steps, shared helpers |
| `schemas/navigation-safety/` | JSON Schemas of the provider-neutral navigation-safety contract (Apache-2.0)                   |
| `scripts/`                   | synthetic fixture generator, bus vendoring, release and audit checks                           |
| `fixtures/enc/`              | small synthetic cells used by the tests                                                        |
| `fixtures/s57/`              | the same synthetic cells as S-57 `.000` files, and the script that writes them                 |
| `__tests__/`                 | Jest tests, property tests, contract tests and benchmarks                                      |
| `docs/`                      | user guide, development plan, release checklist, RFC drafts                                    |

## Build and test

Node.js 22 or newer.

```sh
npm install
npm run build             # tsc → lib/, and vendors the Plotter Extensions bus client into public/
npm test                  # Jest, hermetic, no network
npm run verify            # type-check src and tests, lint, test
npm run verify:ci-local   # what CI gates: also format check, build, coverage and the release check
npm run bench             # pyramid build and query cost on a synthetic archipelago
```

`npm test` must stay hermetic and under 120 s, since the Signal K plugin registry runs it with
no network. The compiled-worker tests need `lib/`, so run `npm run build` first. A pre-commit
hook formats and lints staged files.

Tests are behaviour tests under `__tests__/`, mirroring `src/`. Property tests use fast-check;
the conservative-depth query, monotonic risk and the coverage mosaic have them. Contract
tests check the REST responses and request parsers against the schemas in
`schemas/navigation-safety/`. `scripts/make-synthetic-enc.js` regenerates the GeoJSON fixtures
in `fixtures/enc/`, and `fixtures/s57/generate.js` writes the same scenario as S-57 cells from
them. Real chart data and built indexes stay under `data/`; git ignores it, and `*.000` and
`*.fgb` files outside `fixtures/s57/`.

To run a working copy in a local Signal K server, build it and install the folder, which npm
links instead of copying:

```sh
npm run build
cd ~/.signalk && npm install /path/to/signalk-underkeel
```

Rebuild and restart the server after each change.

## REST API

Base path `/plugins/signalk-underkeel/v1`. Reads are open to readonly users but the CSB export,
the boat's own time-stamped track, which needs a readwrite user, as marking and removing a
berth do; the settings routes need an admin. Errors are `{ "errors": [string, …] }`; a 5xx
error names no file path and no nested error text, which the server log keeps. One route check,
repair, departure window or query runs at a time. REST callers wait in three places of their
own, at most two of them per client address, beside the four of in-process callers (the
planning API); a request past them is refused with 503 `busy` and `Retry-After: 2`.

| Route                                | Purpose                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /status`                        | engine state, index and cell editions, look-ahead summary, water-level health, datum mapping                                                                                                                                                                                                                                                      |
| `GET /status?summary`                | the same without the per-cell lists (`index.cells`, `waterLevel.datums`), for frequent polls                                                                                                                                                                                                                                                      |
| `GET /envelope?rev=`                 | the look-ahead as GeoJSON; 304 when the client already has that revision                                                                                                                                                                                                                                                                          |
| `POST /route-check`                  | each leg `ok`, `marginal`, `fail` or `unverified`, with P(UKC < 0), explanation and cell editions                                                                                                                                                                                                                                                 |
| `POST /route-repair`                 | waypoints to insert around failing legs, and the whole route re-checked with them                                                                                                                                                                                                                                                                 |
| `POST /departure-window`             | departure intervals within `horizon` in which every leg is `ok`                                                                                                                                                                                                                                                                                   |
| `POST /query`                        | class, P(UKC < 0), deciding hazard and explanation for a Point or Polygon; a ring that crosses, touches or runs back along itself is refused (400)                                                                                                                                                                                                |
| `POST /berth`                        | marks the place the boat is moored at: draws a Signal K region around it and makes it a silent area; needs `Content-Type: application/json` or another `+json` type (415 otherwise); 201 with its `id` and `name`, 409 with no position, while `navigation.state` is not `moored`, or in a silent area already                                    |
| `DELETE /berth`                      | removes the berth `POST /berth` marked where the boat lies: its region and the silent area; 200 with its `name`, 409 where there is none. A region the skipper drew is never deleted                                                                                                                                                              |
| `GET /livechart/discrepancies`       | living-chart cells shallower than charted; `pending: true` while a cell's chart is not read yet                                                                                                                                                                                                                                                   |
| `GET /livechart/csb.geojson`         | own soundings in the IHO CSB format                                                                                                                                                                                                                                                                                                               |
| `GET /tiles/ukc/{z}/{x}/{y}.pbf`     | Mapbox vector tiles from zoom 11, one `ukc` layer, `Cache-Control: no-cache`, gzipped on request                                                                                                                                                                                                                                                  |
| `GET /settings`, `POST /settings`    | admin only: the configuration, what the plugin sees (`design.*`, depth paths, chart datums) and the setup check; `POST` takes a patch (`null` removes a field) with `Content-Type: application/json`, checks it against the schema (400 naming each bad field) and restarts the plugin with it (202); both answer 503 while the plugin is stopped |
| `GET /tiles/ukc/changes?epoch=&rev=` | the tiles served since that cursor whose classes changed, or `all`; a new cursor                                                                                                                                                                                                                                                                  |
| `GET /ukc-style.json`                | a MapLibre style for the tiles                                                                                                                                                                                                                                                                                                                    |

A route-check body carries `route` (a GeoJSON LineString) or `routeRef`
(`/resources/routes/<id>`), and optionally `departure` (ISO 8601), `speed` (m/s: one value,
one per leg, `{ "default": … }` or `{ "legs": […] }`), `xteLimit` (m), `probability` and
`vessel.draft` and `vessel.airHeight` (m). Each leg is checked over a corridor of the
cross-track limit plus half the boat's beam, the hull on any track within the limit, at the lowest
water level expected while on it. No position buffer: a plan reads no GNSS, which is the
look-ahead's, underway. A charted depth or rock just outside the corridor still counts, weighted by
how well the chart places it.

A leg is also held to what the charts say besides depth. With an air height (`vessel.airHeight`,
**Air height** in the setup steps and under the expert boat settings, or Signal K
`design.airHeight`), a bridge or an
overhead cable, pipe, conveyor or cableway whose clearance, less the water's rise above its datum at the highest
water while the boat is there, is below the air height plus the air margin (**Air margin** in the
setup steps and under the expert boat settings, 0.5 m unless set) fails the leg (`AIR_DRAFT`).
With no air height set in either place no bridge or cable is checked; the setup check says so.
A bridge or cable the chart draws shorter than the water under it, as the FTIA's 100 m bridge
lines and 50 m disks, is held across that water: its ends in water are extended to land or the
chart's edge, at most 2 km. Where a small-scale chart leaves a clearance blank and a more detailed
one draws the same bridge or cable, the detailed one's clearance counts. A clearance that states
no datum is held to the highest water above chart datum, and one whose stated datum the water
level cannot be related to, or with no water level known, to a rise of 2 m: too low at that, or
not charted at all, it leaves the leg `unverified` (`CLEARANCE_UNKNOWN`); a higher one
passes marked `CLEARANCE_RISE_ASSUMED`. A clearance above a high water datum (MHW, MHWS and
the like) is held to a rise of 0.5 m and also passes marked `CLEARANCE_RISE_ASSUMED`. A restricted area with entry
prohibited fails it (`ENTRY_PROHIBITED`), and a traffic separation lane fails a leg that runs
against its direction or crosses it more than 20° from a right angle (`TSS_WRONG_WAY`). Areas
with entry restricted or to be avoided, and lanes, are named in the flags. The request and response
schemas are in [`schemas/navigation-safety/`](schemas/navigation-safety/README.md), which also
lists the size limits that can refuse a valid request (for example route length times corridor
width at most 200 km²). Route checks, repairs, departure windows and queries run one at a time
with at most four more waiting; beyond that a request gets 503 with `Retry-After`. A query runs
at once while the request ahead of it works in the plugin's request thread. A request
whose client disconnects, or that is running when the plugin stops, is abandoned between two of
its steps.

Route checks, repairs and departure windows run in a worker thread of the plugin's own, so the
Signal K server keeps handling deltas and requests while one runs. The thread starts at the
first such request and stops with the plugin; `GET /status` reports it as `requestThread`
(`running`, `idle` or `off`). A request in it reads the water level and the living chart's
soundings as they stood when its turn came. The thread holds a second copy of part of each
chart index it works on, three at most: the hazards and rules, and for an index read from its
file a cache of depth blocks trimmed to 32 MiB. The cache passes that while one step of a
request reads more, and is trimmed when the step ends. A planning box held in memory is held
whole a second time. An index the plugin lets go (a chart box replaced, a planning box
released) is dropped from the thread at once. A planner's job that has not stopped 30 s after
its request was aborted is given up with the thread, which starts again at the next request.
Clearing **Run route work in a thread of its own** under Route check
(`routeCheck.ownThread: false`) turns it off, and the work then runs on the server's thread.

### Planning API for signalk-route-planner

When [signalk-navwarnings](https://github.com/KEGustafsson/signalk-navwarnings) runs in the same
server, a route check also lists the navigational warnings in force over each leg's corridor while
the boat is on that leg: `navWarnings` in the response holds each warning in its own words, with
its authority, validity, how its position was got and where to read it, and the warning sources
serving the route's waters with their state. Each leg names the keys of its warnings. A warning
never changes a leg's status. Without that plugin, or when its answer cannot be read,
`navWarnings` says they were not checked, and why. No warning listed is not clear water. See
[docs/rfcs/navigational-warnings.md](docs/rfcs/navigational-warnings.md).

While it runs, the plugin also publishes an in-process planning API (version 1) under
`globalThis[Symbol.for("signalk-underkeel.planning")]`, for
[signalk-route-planner](https://github.com/KEGustafsson/signalk-route-planner) in the same Signal
K server. A planner session checks a box or a single leg against this index, water level and
vessel with the route check's own scoring, inside the same request queue, and the API serves
`/route-check` itself for the planner's final check. It is removed when the plugin stops. A
session refused for a full queue says when to ask again (`retryAfter`, seconds), as the REST
services' `Retry-After` does. A session's `box` and `segment` throw RangeError for a `window`
that is not finite, ends before it starts or reaches outside the session's departure..until.

With `offload(job, signal)` (feature `offload`) a planner runs a function of its own in the
plugin's request thread: `job.module` is required there and its export called with a planning
API whose sessions run in the thread. The planner's search then leaves the server's thread. Each
session is still admitted and queued on the server's thread, and the route check is the same
service. A session of the job runs on the chart index in use when its turn in the queue comes.
`offload` answers 501 when the job cannot run there and nothing of it ran. That is one of three
cases: there is no request thread (`routeCheck.ownThread` is false, the thread's file is
missing, or the thread died three times in a row and is left off until the plugin restarts),
the water-level source cannot be handed to the thread, or the job cannot be copied to it (a
function among its arguments). Only 501 tells the planner to run the job itself. 503 means the
request was aborted or the thread stopped under the job, and 500 that the job threw: part of
the job may have run by then, and neither tells the planner to run it itself.

A session holds the queue's turn until its job ends, so a session or route check asked from
within a session's job is refused with 409 in the thread. Asked there on the server's thread it
waits for that turn. One asked of the job's API under a signal aborted already answers 503 in
the thread before its parameters or body are looked at, within a session's job or not; on the
server's thread a bad request is refused first (400). One asked after the job has ended is
refused with 503. Session parameters or a route check body that cannot be copied between the
threads (a function among the values) are refused with 400, and a value of the job that cannot
be copied back makes `offload` answer 500. A request aborted before the thread has taken its
job answers 503 and the job's function is not called. Later the abort is the function's to
heed: `offload` answers when the function settles, so one that awaits neither its signal nor a
session's `pause()` keeps the answer, and its session the queue's turn, until then. A session
the function does not await gives its turn back when the function settles, and ends at its
next pause.

A prepared region is held to the water level of the region itself, not the vessel's (see
[Water level](#water-level)): with FMI its sessions and its route check read the forecast
across the region, the lowest for depth and the highest for bridges, and chart datum, marked
`WATER_LEVEL_FALLBACK`, where FMI has none there. A source whose level is the same everywhere
serves the region as it is.

A planner asks for a region past the chart box with `prepare(region)`. The index in use serves it
when the index is whole, or when the region lies inside the chart box less the widest chart
position reach (1.86 km) inside its edge, where tiles still read past it. Any other region, one
inside the chart box but within that band included, gets a planning box: the plugin builds one for
it, in `planning-index/` under its data directory, from the same cells and cell cache, with the
Traficom WFS and Open Data Charts depths of its box when those sources are on, and the
planner waits for that build or its error. The build runs at the lowest CPU priority and always
gives way to the chart box around the vessel; a planning box is at most the chart box's area at its
cap (`boxMaxRadiusKm`, or the automatic cap for the machine's memory), within the Traficom WFS's
span when that source is on, and is released after 10 minutes unused. Its files stay: for up to
7 days, while the charts and settings it was built from, the Open Data Charts in its box
included, are unchanged, a region it covers is
served by reading it back, in about a second, also after a restart and while the chart box
around the vessel is being built. The indexes of up to four
regions built before it are kept beside it and read back the same way, so a plan back in an
earlier region builds nothing. Planning boxes are off when
their directories overlap the configured `indexDir`.

A session also serves a raster of the chart (`raster`, feature `raster`): the status each of
the index's finest tiles has for the session's vessel and window, a block at a time, so a
planner settles most legs on the tiles near them and asks for a leg's own check only where
they do not say. With `prepare(region, signal, undefined, { held: true })` (feature `held`) a
planner gets an index that already serves the region, or 404, and no build is started.

A raster block's work counts in its session's `work()`. `session(params, signal, job, scope)`
takes an object the planner keeps for one plan: a raster block that a session of that scope read
before on the same index, under the same `charge` key (`src/planning-raster.ts`: the block and
its scoring; the living chart's soundings are not in it), costs a query's fixed work, and any
other read costs its painting's work, whether the block was kept from an earlier plan or not. A
session's queries read every depth block where they reach it, however large, so which blocks
were loaded before does not change their answers or work. The exception is a block whose read
failed: a session reads its stand-ins there, which answer conservatively. A read that failed with
an error that can pass (`transientReadError`, `src/spatial/block-reader.ts`) is tried again by
the next read that reaches the block after a short delay, and not before; after any other
failure, bad bytes or a file gone or replaced among them, the block is refused for good while
that index stays loaded. A planner that passes no scope (signalk-route-planner before 0.8.0)
pays the painting on every read, so its plans can do more work and reach their work limit sooner.
Run signalk-route-planner 0.10.0 or later with this version: older ones take the flag
`DEPTH_UNKNOWN` for closed water, and so plan no route over an obstruction whose depth is not charted.

A session also lists the chart objects in a box (`objects(sw, ne)`, feature `objects`): bridges
and overhead cables and pipes with their clearance, restricted areas with their restrictions and
traffic lanes with their direction, and the lines a planner keeps to: leading lines, recommended
tracks, anchorages, with the Traficom WFS or Open Data Charts in Finland the FTIA's fairway
navigation lines (CC BY 4.0), and the boat's own tracks where the water is no lower than when it
sailed them. A navigation line states the draft it is laid out for (`designDraft`, absent where
the FTIA states none), the depth it is swept to (`depth`), its fairway's `name` and whether it is
of a boating route (`boatRoute`, the FTIA's classes VL4–VL6, read only on the FTIA register's
own objects: another chart's `FAIRWAY_CLASS` leaves it absent); a line both the WFS cell and the
charts hold is listed once. A session's `airHeight` holds its boxes and legs to the bridges at
the window's highest water; `defaults()` gives the `airHeight` a session without one takes, absent
while the vessel has none, and the `airMargin` kept above it, so a planner can show both; a route check with an air height says, on each leg over data not for
navigation, that the charts there may not show every bridge and overhead cable.

With the FTIA's lines, the Traficom WFS cell also takes the FTIA's fairway areas
(`vesivaylatiedot:vaylaalueet_uusi`, CC BY 4.0) at the depth each is swept to (`haraussyvyys`), as dredged areas: the
WFS charts a fairway as part of the depth area around it, a 0–3 m area over a channel swept to
2.7 m, and where a cell's dredged areas cover a tile, alone or side by side, its depth area gives
way to them. Tiles across their edges split two zooms finer than the leaf zoom (at most 22, about
5 m at 60° N). Soundings and rocks inside them still count. They are written as swept areas too,
so where the sweeps cover a tile, alone or side by side, the swept depth's small uncertainty
applies. Where the FTIA leaves a fairway's areas off under a bridge and its navigation line runs on
from one swept area into the next, the gap gets a strip along the line, at most 10 m each side, at
the line's safe clearance depth (its design draft where it states none) and never deeper than the
sweeps on either side. The FTIA's guarantee is the line's, and no FTIA or Traficom layer publishes
the fairway inside the gap, so the strip is none of the index's depths: the cell keeps it apart
(`FAIRWAYGAP`): a corridor reaching past the strip reads the gap at its charted depth, and a leg
or box whose corridor lies inside it is held to it, flagged `FAIRWAY_GAP`
(`docs/DEVELOPMENT-PLAN.md` §4.11, swept fairways).

A route check's leg and a planning session's box are read through the index and, where they apply,
in swept water all through and held to a gap strip, the lowest risk standing: a corridor inside a
sweep reads the sweep, not the bank a tile across its edge holds.

The Traficom WFS cell has no land objects: its land is what its depth areas leave open. A tile its
depth areas reach and leave part open splits to the same finer zoom, and a tile there that they do
not cover is land, so a breakwater or a skerry narrower than a 19 m tile is land and not water at
the depth beside it. A route check flags a leg whose corridor reaches land `LAND`, and one whose own
line crosses land `LAND_CROSSED` as well; land at the leg's own end, a quay the boat lies alongside
or the shore a point was put on, is not crossed while the leg leaves it about the nearest way.

Underway, on a leg of the active route in swept water, the live fix is held to the leg's room, how
far the swept water reaches past the hull: kp times its σ (2σ by default) wider than the room, or
a failing integrity check, raises `notifications.navigation.underKeel.pilotage` at `warn`, to steer by the marks and
slow down. A leg's room is measured when the boat first reaches the leg, a few corridor reads at
each look-ahead tick, the tick going on to the next read until a set time has passed, so on a
long swept leg the verdict comes some ticks after the boat reaches it; meanwhile the
notification stays as it was.

A trip longer than a planning box holds is planned in a corridor. With the Traficom WFS depth
source on, a planner first asks for a coarse depth survey of the trip's region, downloaded tile by
tile so its memory stays small however large the region. The survey also carries the FTIA's
fairway network (`fairway`): per cell, the greatest draft a navigation line through it is laid
out for, so the planner's coarse route can keep to the fairways; when the lines cannot be read,
the survey has its depths alone. The planner finds a corridor a few kilometres wide on the
survey, and asks `prepare` for the corridor's boxes alone, so the planning box's memory goes with
the corridor's area. Past the corridor the planning box reads no coverage.

## Plotter Extensions

`src/api/manifest.ts` registers the `plotterExtensions` resource: three data overlays (the
look-ahead envelope, route-check leg colours and the UKC tiles), the status widget, the details
panel with its toolbar button, a hidden background page and the experimental
`navigationSafety` service. The pages are plain browser modules in `public/`, served from
`/plotterext/signalk-underkeel/`:

- `runtime.js`, the background page, keeps the envelope, route results and tiles current;
- `widget.js` and `panel.js` render the status and the route legs;
- `ukc-shared.js` holds their pure logic (freshness, badges, labels), the part the Jest tests
  cover;
- `theme.css` holds every colour of the pages in the day, dusk and night schemes, and
  `theme.js` picks the scheme from Freeboard's night mode (`nightMode`) or the device's dark
  mode; a test holds each text colour to WCAG AA contrast in every scheme.

The pages talk to the host through the vendored `signalk-plotterext-bus` client, copied into
`public/vendor/` by the build. The [Plotter Extensions services RFC](docs/rfcs/plotter-extensions-services.md)
proposes the `services` field the manifest uses.

## Contributing

[AGENTS.md](AGENTS.md) is the contributor guide for people and AI agents: the layering rules,
coding guidelines, validation per change area and pull-request expectations. Its seven safety
invariants hold in every change; a change that weakens one needs a recorded decision in the
development plan first:

1. A spatial query never returns a depth deeper than any the charts state under the polygon plus
   its position-uncertainty buffer.
2. A deeper draft, a lower water level or a larger position uncertainty never lowers
   P(UKC < 0).
3. Stale or missing input never produces `normal`.
4. Route legs without coverage, with unassessed survey quality or over something whose depth is not
   known are `unverified`, never `ok`.
5. Own soundings may make a cell shallower, never deeper.
6. The plugin never sends autopilot or steering commands.
7. `notifications.grounding` means aground; look-ahead warnings use
   `notifications.navigation.underKeel`.

Commits and pull-request titles follow `type(scope): subject`. CI runs lint, type checks,
format, coverage, the build, a shipped-dependency audit and the Signal K plugin CI matrix
(Linux, macOS, Windows, arm64 and a Signal K server integration run).

## Releasing

Versions and releases are the maintainer's. [docs/release-checklist.md](docs/release-checklist.md)
lists the commands; `npm publish` runs a release check that refuses an undated changelog
heading. [CHANGELOG.md](CHANGELOG.md) records user-visible changes.

## Documentation map

- [How it works](docs/HOW-IT-WORKS.md): the plugin step by step for users, with flowcharts and
  screenshots.
- [Development plan](docs/DEVELOPMENT-PLAN.md): architecture, risk model, APIs, Freeboard
  integration, performance budgets and milestones.
- [Release checklist](docs/release-checklist.md): commands to run before publishing.
- [Navigation-safety schemas](schemas/navigation-safety/README.md): the provider-neutral
  contract and its limits.
- RFC drafts: [`navigation.underKeel.*` paths](docs/rfcs/signalk-navigation-underkeel.md),
  [Plotter Extensions `services`](docs/rfcs/plotter-extensions-services.md) and
  [crowdsourced depth cells](docs/rfcs/crowdsourced-depth-cells.md).
- [AGENTS.md](AGENTS.md): contributor and AI-agent guide.

## License

Copyright (c) 2026 Karl-Erik Gustafsson. Licensed under the
[European Union Public Licence v. 1.2](LICENSE) (EUPL-1.2), except the navigation-safety
contract schemas in [`schemas/navigation-safety/`](schemas/navigation-safety/), which are
licensed under the [Apache License 2.0](schemas/navigation-safety/LICENSE) so that other
plotters and providers can adopt the contract.

# Changelog

All notable changes to signalk-underkeel are documented here.

## [0.19.0] - 2027-01-02

### Compatibility

- Update signalk-route-planner to 0.10.0 or later first. 0.9.0 and older take a flag they do not know
  for closed water, so they plan no route over an obstruction of unknown depth in a dredged channel,
  which this version marks `DEPTH_UNKNOWN`, as in the ship channels of the Detroit River.
- `GET /acks`, `POST /acks` and `DELETE /acks/:id` are gone (see Removed).

### Added

- Two ways to silence the alarm at a berth the chart draws as land (#137). It is then shown without
  sound, with the reason:
  - **This is my berth: silence it here** in the under-keel details marks an area around the boat as
    a Signal K region and shows it on the chart (`POST /berth`). **Remove my berth** in the same
    place takes it away again (`DELETE /berth`);
  - **Silent areas while moored** in the setup page lists the regions drawn on the server, nearest
    first, each with a switch. An id is no longer to be found and typed.

### Changed

- A silent area (`mooringZones`, a mooring zone before) also covers charted land and water charted
  too shallow for the keel.
- The alarm sounds in a silent area while `navigation.state` says anything but `moored`, as
  signalk-autostate sets it, and while an echo sounder shows less water than the boat needs. Where
  nothing sets the state, an area is silent under way, too.
- A pipeline or other obstruction across a dredged channel, whose depth an official chart does not
  state, no longer counts as 0 m there: the dredged depth counts, and the water is marked
  `DEPTH_UNKNOWN`. A route over it is `unverified` with the reason instead of `fail`, and the
  look-ahead gives a notice without sound instead of the alarm. A rock or wreck charted as a point,
  and anything outside a dredged channel, stays at 0 m (#141).
- The regions of the silent areas are read every minute, so one moved on the plotter counts without
  a restart. One deleted there is forgotten. It used to stay in the settings, and was logged as an
  error at every start.

### Removed

- Acknowledged passages: `GET /acks`, `POST /acks`, `DELETE /acks/:id`, the `acks` capability of
  `services.navigationSafety` and its two schemas. Only an area chosen for it silences a warning
  now: the berth button's, or a region of your own. A passage acknowledged before sounds again, and
  its `acks.json` in the plugin data directory is not read and can be deleted.

### Fixed

- An alarm or warning no longer goes quiet when the position is lost. It sounds on, with the reason,
  until the chart can be checked again. Before, the sound stopped 10 s after the GPS did.
- NOAA's Great Lakes charts no longer count as off low water with no water-level source, which left
  every leg `unverified`. Their datum, VERDAT 25, is the lakes' Low Water Datum (#141). Wind can take
  the water below it, 2.3 m at Toledo: see [Water level](README.md#water-level).
- A buoy overlay without coverage among the charts, such as the US Army Corps of Engineers'
  `3UABUOYS`, no longer stops the whole index from being built. It is passed over and named in the
  status and the setup check (#141). A chart with depths but no coverage is still refused.
- A bridge or cable whose clearance the harbour chart states no longer leaves a leg `unverified`
  because a small-scale chart draws it without one (`CLEARANCE_UNKNOWN`), as at the Gordie Howe
  bridge over the Detroit River (#141). A clearance any chart states still counts.
- A boat hoist, dock or islet charted as a point no longer reads as land for 1 km around it where it
  stands outside the survey zones, as one ashore does. Those along the Detroit River closed its ship
  channels to every route and sounded the alarm in them (#141). The saved index is rebuilt once.
- A wreck, rock or obstruction always under water whose depth the chart does not state is no longer
  reported as charted at 0 m, as 868 of 879 such on NOAA's Detroit charts were. It still counts at
  0 m, but `POST /route-check` and `POST /query` give `valsou: null` for it, and the sentences say
  "depth not charted, taken as 0 m".

## [0.18.0] - 2026-12-30

### Added

- S-101 ENC cells are read beside S-57 cells: those in the ENC store, and those Charts Provider
  2.37.0 or later serves from its exchange sets and its Open Data Charts (S-100) sets. Each is
  read in place with `@dirkwa/s-100`, a new runtime dependency (about 28 MB installed), its
  updates applied, and ranks by its band as an S-57 cell does. Open Data Charts S-101 cells are
  read only with **Open Data Charts depths** on, and are advisory. The plugin restarts and
  rebuilds the index when the served cells change. S-101 cells need Node.js 22.18 or newer; on an
  older one they are left out, with the reason, and S-57 cells are read as before (#134). A cell
  file that cannot be read fails the index build and is named, as an S-57 one is. To go back to
  0.17.0 from an index of S-101 cells alone, delete the index directory: 0.17.0 would keep it and
  build no other.

### Changed

- The setup page's extras offer **Open Data Charts** beside the Traficom WFS, so the source can be
  turned on from Freeboard and not only on the admin page.
- The `s104` water-level source reads each source's model run where signalk-tidal-currents
  announces it (`sources[].issued`, its 0.7.1; signalk-tidal-currents#42). A forecast's lead time
  and its 36 h age count from that run instead of the newest file time of the answer, which a
  copied or restored file made look fresh. A forecast that states no run there is taken as old: it
  serves no level, with the reason "S-104 forecast of … states no model run", and the level falls
  back, marked, to chart datum or lower: to that forecast's level when it is the first answer, or
  to the lowest level of the series held before, which it does not replace. An astronomical
  prediction is not aged. With an older signalk-tidal-currents nothing changes.

## [0.17.0] - 2026-12-20

### Added

- The `s104` water-level source follows signalk-tidal-currents' change events. Once the water
  levels it serves change (a download, a delete, a priority change or a restart), the vessel's
  level is asked again without waiting for the next interval: at least 10 s after its last
  request was answered, and 60 s apart while such requests fail. An S-104 answer that would not
  be served when it arrives (no vertical datum, or a forecast issued too long ago), with no level
  then, or on another datum than the charts in use then while the level held is on theirs, is
  taken as a refusal of the point when a level is already held, so the held level stays the
  fallback's floor instead of being replaced by a series the charts cannot use then.

- The `s104` water-level source asks signalk-tidal-currents for the level on the datum the charts
  in use are on, and tells it to stop a request it has given up, where the offer announces these
  options. A level is served only within 10 km of the grid node it is read at, and a point whose
  node is over 5 km away has none, with the reason (2 km for a planned region's lattice point, whose
  level is taken up to a cell's corner); a level converted through a separation grid
  adds a 0.1 m uncertainty component in quadrature.

- A route check lists the navigational warnings that
  [signalk-navwarnings](https://github.com/KEGustafsson/signalk-navwarnings) gives for each leg's
  corridor between its arrival times, when that plugin runs in the same server: `navWarnings` in
  the response holds each warning in its own words with its provenance and source links, and the
  warning sources serving the route's waters with their state; each leg's `navWarnings` names
  the keys of its warnings. A warning never changes a leg's status
  (`docs/rfcs/navigational-warnings.md`). Without that plugin, or when its answer cannot be
  read, or when its queries for one route use up their time budget with legs still to ask, the
  response says the warnings were not checked and why. The schemas
  (`route-check-response.json`, `defs.json`) describe the new fields.
- An `s104` water-level source: the IHO S-104 level from signalk-tidal-currents, read in the
  server through its `tidalCurrentsS100` offer (issue #124). The vessel's level is asked every
  refresh interval and when the vessel moves 5 km; a planned region's at points about 11 km
  apart, in one request, for a region of at most 400 such points (a larger region asks nothing
  and is on chart datum, marked). A level applies only to charts on the vertical datum it is
  above (LAT, MLLW, …): on any other chart it is not used, and the level is chart datum, marked,
  with both datums named. σ is the source's own, else 0.15 m for a forecast plus 0.02 m an hour
  after its issue (after it was asked when it states no issue), at most 1 m, and 0.3 m for an
  astronomical prediction, never under the new _Least S-104 level uncertainty_ setting. It needs signalk-tidal-currents to offer `s104Levels`; until then the source says so
  and the level is chart datum, marked. An answer that refuses the vessel's point is not served the level held before:
  the level falls back, marked, with the reason, never above the lowest level of the series held, at any of its times; a
  request that fails keeps it until it is 30 minutes old. The vessel's request, when it is due,
  goes before a planned region's waiting on the same offer; one made only because the levels
  changed is made when the offer is free and no other waits, and gives way to one that comes to
  wait. A planning handle prepared on a source with no
  levels by area (manual, Signal K tide, none) is at chart datum, marked, once that source is
  stopped or changed, until it is prepared again; a planning box released while a region's
  levels are fetched, or charts in use that moved off the region meanwhile, refuse the prepare.

## [0.16.0] - 2026-12-11

### Changed

- A WFS layer of two or more features is no longer read from a server that sends one feature to
  a page that asks for more: its download fails, since each page after the first now repeats the
  feature read before it (below) and has no room for another. A layer of one feature is still
  read. A server that sends 50 or fewer features a page is read only while a layer's page
  requests stay within 8 plus one for every 50 features read; past that its downloads fail
  instead of asking a page for every few features (at two a page, a layer of 50 000 features
  would take 50 000 requests).

### Fixed

- A planned region's forecast point with no forecast because FMI answered it with an error status
  other than its "No data available" answer (a busy or rate-limiting server, an error page from a
  proxy), or with a response holding no sea-level values, puts the region at the marked fallback
  level (a leg it clears is `unverified`), as a point FMI did not answer at all does. Before, such
  a point was left out of the region, as one FMI says it has no data for still is.
- A Traficom or FTIA WFS layer that changes during its download no longer loses a feature it
  held throughout the download under one identifier, the value its pages are sorted by: where it
  would, the download fails, and a later try can succeed. A feature added, removed or given
  another identifier during the download may or may not be in it, as in a download just before
  or after the change. Before, a feature added could push another out of the download
  while the features read still made the layer's count, and a layer read page by page, as the
  depth survey reads them, could skip a feature after one was removed. A layer read page by page
  is also read until a page holds nothing new; before, it ended once the features read made a
  count a page reported, dropping any feature past it. A page that reports a count other than
  the layer's count from its hits request fails the download, and a feature on two pages fails
  it with an error a later try can get past, where before it was refused.

## [0.15.0] - 2026-12-09

### Changed

- After the upgrade every saved chart index is rebuilt once, its charts read again, so that it holds
  conveyors and the overhead objects held across the water under them (below) and reads depths and
  heights stated in feet or fathoms in metres. The chart box around the vessel, or the whole index
  with `boxRadiusKm` 0, is built again at the first start. The first plan in each region builds its
  planning box again, which can take minutes where reading a saved one back takes seconds. Open Data
  Charts boxes are written again from their tiles. While the charts are away (an unmounted drive, no
  S-57 cell found) or no source is set, the older index is not loaded at all, and the reason asks
  for the charts to be mounted or for the charts provider to be chosen. Acknowledged passages saved
  before 0.15.0 are dropped at start; acknowledge them again.
- `GET /livechart/csb.geojson`, the boat's own time-stamped soundings with its identifier, needs a
  readwrite user; before, any readonly client could download it.
- One client looping route checks or queries can no longer fill the request queue: REST callers wait
  in places of their own, with a cap per client address, apart from the planning API's.
  `POST /query` no longer waits for a route check, repair, departure window or planner session whose
  work runs in the request thread: it runs beside it. Behind work on the server's thread it still
  waits its turn.
- A planning session refused for a full queue says when to ask again (`retryAfter`, seconds), as the
  REST services' `Retry-After` does.
- A saved setting out of its range is no longer replaced by its default in silence while the form
  shows it saved: it takes the nearest value in range, or the default where that is more cautious.
  Each replacement is logged and named in the setup check, `GET /settings` (`replaced`) and
  `GET /status` (`settings.replaced`), with the value used after the levels and windows are put in
  order. The admin form and `POST /settings` refuse such values. The manual water height takes a
  wider range than before; a draft, length, beam or air height of 0 is refused. `GET /status` shows
  an absolute file path in a replaced setting, or in a mooring zone error, as `<path>`; the server
  log keeps it.
- The pilotage watch measures a leg's room over as many look-ahead ticks as it takes instead of
  within one: a tick measures part of a long leg and the next goes on from there, and the pilotage
  notification stays as it was while the leg the boat is on is measured. The room is the same; on a
  long swept leg its verdict comes some ticks after the boat reaches the leg.

### Fixed

- A planner's work no longer depends on which planning raster blocks earlier plans in the process
  left kept: the same plan could be planned or refused at its work limit by what ran before it
  (signalk-route-planner's field trial `miami-beach-marina`: 5 374 877 units alone, 5 332 911 after
  the Miami cases before it in the trial). A planning session now takes a scope the planner keeps
  for one plan (README, "Planning API for signalk-route-planner"). Within a scope, a raster block
  read again on the same index and scored the same way costs a query's fixed work; any other read
  costs the work of painting the block, whether it was kept or not. A block read again in the same
  plan costs the fixed work even if a living-chart sounding in it changed meanwhile. Kept blocks
  still save time. Sessions in the request thread are charged the same way, so their work equals the
  server's thread's where both read the same depth blocks.
- A planning session's queries read every depth block where they reach it, whatever its size, as the
  request thread does. On the server's thread a large block loaded in the background while the query
  read its stand-ins, so the same query could answer and cost differently on an index nothing had
  loaded and once the block had loaded. The server's thread now waits while such a block is read. A
  block whose read failed still reads as its stand-ins, which answer conservatively.
- A planner that passes no scope (signalk-route-planner before 0.8.0) is charged each raster block's
  painting on every read, kept or not, where a kept block cost it a query's fixed work before. Its
  plans can do more work and reach their work limit sooner: upgrade signalk-route-planner to 0.8.0
  together with this one.
- `POST /query` with a footprint ring that overlaps itself (a ring traced twice, a lasso) no longer
  reads the part wound twice as outside, where it answered `clear` over a shoal: a footprint holds a
  point by the non-zero winding rule, and `POST /query` and acknowledged polygons refuse a ring that
  crosses, touches or runs back along itself.
- A NaN risk, threshold or probability is never `ok`, `clear` or `normal`: every status and class
  test reads it as reaching every level, P(UKC < 0) of a NaN mean or σ is 1, and a non-finite
  threshold depth or σ is refused where scoring is set up.
- A cell whose DSID states depths in feet or fathoms, or heights in feet, is read in metres; before,
  a cell in feet read 3.3 times too deep. A cell in fathoms and feet, or in units S-57 does not
  list, is refused with the reason, as is a cell whose `M_UNIT` areas state other units than its
  DSID. A sounding accuracy (`SOUACC`) in fathoms is read in metres; one in feet is left as given,
  which reads it wider than stated.
- A bridge, overhead cable, pipe or conveyor drawn shorter than the water it crosses is held across
  it: at index build, a line end in water is extended, within a limit, to land or the chart's edge,
  and a point or disk in open water grows to the water around it. Before, an FTIA bridge, drawn as a
  100 m stub across the navigation line, let a leg 60 m beside the line pass a mast taller than its
  clearance. A span is read and cut across ±180°.
- Conveyors and aerial cableways (`CONVYR`) are held to the boat's air height like bridges and
  overhead cables.
- With the Signal K tide source, bridges and other overhead objects are held to `heightNow` shortly
  after each reading, as depth is, and after that to the higher of `heightNow` and the next high
  water (`environment.tide.heightHigh` and `timeHigh`, now subscribed); then, without a high water,
  the rise above a clearance is not known and the leg is marked so. Before, the "highest water"
  after that was the lower of `heightNow` and `heightLow`. Without `timeLow` or `timeHigh`, the next
  low or high water bounds the level for a set time after it was read (README, "Water level");
  before, each new `heightNow` extended the bound of a `heightLow` that was no longer sent.
- A clearance above a high water datum (VERDAT 16, 17, 18, 20, 21, 28, 29) that passes is marked
  `CLEARANCE_RISE_ASSUMED`, since the water's rise above that datum is assumed, not charted; before
  it passed with no flag. VERDAT 28 (higher high water large tide) takes that rise; before it took
  none.
- A planned region with a forecast point FMI did not answer (a timeout or a dropped connection) or
  whose forecast went stale is at the marked fallback level (a leg it clears is `unverified`), not
  at the level of the region's other points. Only a point FMI answered without a forecast (an HTTP
  error status, or no sea-level values) is left out.
- Planning API: a session's `box` and `segment` refuse with RangeError a `window` that is not
  finite, ends before it starts or reaches outside the session's departure..until. A reversed window
  was scored at the lower of its two ends and missed a low tide between them.
- An acknowledged passage no longer covers shallower water or a higher threshold depth than the ones
  acknowledged: an acknowledgement records the threshold depth and the shallowest charted depth, and
  covers a warn or alarm only while neither is more than 5 cm worse. Before, an acknowledgement of a
  3 m spot covered a 1 m spot in the same polygon, a shallower living-chart sounding or a later wave
  allowance. `POST /acks` answers 409 while the look-ahead has no scored tick to record.
- A measured wave height older than the look-ahead's stale limit is no longer applied: no wave
  allowance is added, as when none has arrived, and a normal state then says "wave height stale: no
  wave allowance applied" (with no wave height received it carries no such reason). Before, the last
  wave height held for ever.
- After the system clock steps back, a fix, wave height, tide reading or FMI forecast dated ahead of
  it, past a small tolerance, is stale instead of fresh for the size of the step. Keep-alives,
  notification repeats, FMI fetches, read retries and the grounding detector's gear-change quiet
  period are timed on a monotonic clock, so a step back no longer holds them up and a step forward
  no longer ends the quiet period at once. `navigation.datetime` is subscribed: while the system
  clock differs from GNSS time by more than a minute, an FMI or Signal K tide level is the marked
  fallback with the reason, since it would be the level of another time. GNSS time is taken from two
  deliveries of `navigation.datetime` that advance with the time between them, so the last value of
  a receiver that has stopped, replayed on subscribe, is no clock fault.
- A look-ahead tick that throws while deciding its state publishes state `unknown` with the reason
  "internal error: …" and the notification as `alert`, clears the escape heading, and the next tick
  runs; before, the state and notification kept their last values. A throw while the index is handed
  over at start reports the chart index as "chart index failed: …" instead of an unhandled
  rejection.
- A chart cell with a very large number of features of one class (soundings, depth areas), a box
  with as many named hazards, or a large fairway grid is read and built; before, the build failed
  with "Maximum call stack size exceeded".
- A depth block whose read in the background fails at its last step is set aside, as a block read at
  once is, instead of an unhandled rejection. A read or inflate short of memory (`ENOMEM`,
  `Z_MEM_ERROR`) sets the block aside for a short time; it is read again when next asked for after
  that. Before, the block was refused, read as its stand-ins, until the index was loaded again.
- A planning box build aborted, or given way to the chart box, while a plan still read the box it
  replaces no longer loses the saved index: its record stays until the build goes on to replace the
  index. A saved planning index that fails to load loses its record and is not kept, unless the read
  error may pass (such as `EMFILE` or `ENOMEM`).
- `Prepared.release` releases a planning box only when the last plan that prepared it lets go, and a
  `prepare` aborted while its region's water levels were fetched no longer releases the box another
  plan is using. A released handle's sessions and route checks answer 503 at once, also while
  another plan still holds the box.
- The request thread drops its copy of a chart index the plugin let go: a chart box replaced at
  once, a planning box released once no job reads it. Before, it held up to two such indexes until a
  fourth index came.
- A planner's job in the request thread that has not stopped some time after its request was aborted
  is given up with the thread, so it no longer holds up the requests behind it, and the next request
  starts a new thread. Before, every later route check, query and plan waited behind it, or answered
  `busy` once four waited, until the plugin restarted.
- A planner's job running in the request thread (`offload`) is no longer refused `busy` on a later
  session because four other requests queued meanwhile: once one of its sessions had a turn, the
  next ones wait in places of their own.
- A Traficom WFS layer whose pages do not add up is refused with the reason instead of being read
  with features repeated or missing: one whose server returns the same feature on two pages, or
  whose pages hold fewer features than the count. A layer read page by page is held to the last
  count a page reported, and is refused with fewer or more features than that; a page that reports
  none, the empty last page included, no longer drops it. A refused depth layer fails the download;
  a refused FTIA layer is left out as when the FTIA's server fails: the cell is written without its
  navigation lines or swept areas, and a register layer is named in `failed`.
- A Traficom WFS download or box build no longer fails on one malformed FTIA register feature (a
  geometry the index cannot read, such as one missing, empty or of NaN positions): the feature is
  left out and counted with the first reason (for the chart box, `GET /status`'s
  `wfs.box.features.malformed`), and the rest of the register is read. When making the register's
  objects fails all the same, the register is left out, named in `failed`, and the depths stand.
  Otherwise a bridge of the bridge register or a clearance sign is left out only when its first
  position, all that is read of it, is not two finite numbers: a 3 m clearance sign drawn as a
  one-position line holds the 6 m bridge at the same point to 3 m.
- An Open Data Charts tile is left out of the box, counted in its status with the reason of the
  first tile left out, when a layer the index reads is of version 1, is drawn on too coarse a grid
  or has a polygon that begins with an interior ring, or when the tile unzips past its size limit;
  before, a version 1 tile's rings could be read inside out and a large tile could exhaust memory.
- A point on a tile's east or north edge is kept when the tile beside it is not read; before, it was
  dropped as the neighbour's.
- An object Open Data Charts writes as several records (the same LNAM, attributes and geometry under
  another record id) is read once. Before, each record was a feature of its own: 492 of the 14 007
  features of a Helsinki box and 463 of the 43 728 of a Turku box were such repeats. Two records are
  the same object whatever order their tiles list the attributes in. A sounding group two tiles cut
  keeps the point on their shared edge once.
- A track or navigation line is read as a boating route by `FAIRWAY_CLASS` only when it is the FTIA
  register's own object (LNAM `ftia-…`); another chart's `FAIRWAY_CLASS`, on its own scale, leaves
  `boatRoute` absent. The FTIA register's own objects, in the Traficom WFS cell and on Open Data
  Charts, are read as before.
- A chart scan that finds no cell (the store not mounted yet) no longer empties the cell layer
  cache; before, the next box build read every cell from its chart file again.
- A REST handler that throws before it replies answers 500 `internal error` and logs the reason (a
  request body too large or not JSON still answers 400); before, a GET or DELETE handler's throw
  went to Express, which answers with the stack outside production.
- A start that throws part-way releases what it had made (timers, subscriptions, the living chart's
  saving); before, they ran on beside the next start's.
- After `stop`, `GET /settings` and `POST /settings` answer 503 `plugin not started`; before, a save
  restarted the stopped plugin and a read gave the values from before the stop.
- The look-ahead envelope is withdrawn from the chart when the engine goes unknown or off while the
  chart host is still taking it, and a withdrawal the host refuses is tried again; before, the
  envelope could stay drawn until the next refresh.
- `GET /tiles/ukc/changes` answers `all: true` when the chart index or the draft goes away, and
  again when it comes back, so a host without the Signal K stream drops tiles classed before;
  before, it kept them, "clear" ones too.
- The details panel clears the notification's message while the status is unknown, and shows it only
  beside a current status with a known engine state: after a failed status read, or one answering
  `unknown`, a notification no longer brings the message back until a known status is read. Without
  the Signal K stream, the background page clears a message kept from an earlier session at start.
- The setup page refuses a typed value that is not a number ("2.3 m", "0.8m", "0x10", "1e2") with
  the reason and keeps the setting as it was; before, "2.3 m" and "0.8m" deleted the saved draft,
  margin, air height, air margin or water level, and "0x10" and "1e2" were read as 16 m and 100 m. A
  minus typed as U+2212 is read as one, and the water height field asks for a text keyboard, which
  has a minus. A number too large to hold (309 nines) is refused too, and only emptying a field
  removes its setting. A draft or margin the drawing writes into its field clears the field's
  invalid state.

### Performance

- Chart position walks (route checks, planning sessions, the look-ahead) are faster, for the same
  answers and the same work: on 3 000 corridor footprints over a synthetic chart on a Jetson Orin a
  walk takes 40–44 µs where it took 58–60 µs.
- An index whose rules hold a wide area (a restricted area of an overview cell) loads faster and in
  less memory: such an area is tested by its bounds at each lookup instead of being filed piece by
  piece across the ground it covers.
- `POST /route-repair` lets other work in between the corridor queries of each leg's first check,
  where it checked each leg without a pause. The legs before the first leg it gives waypoints keep
  that check, and the repaired route is checked again from the first leg not kept, so a route given
  no waypoints is read once instead of twice when every leg keeps its check. A leg ends the keeping
  when it read a depth block that was still loading, or when a water level it read (the low water,
  or the high water a clearance is held to) reads otherwise at the end of the repair; no leg keeps
  its check when the living chart was written or a depth block read failed during the repair.
- A planning raster kept for later sessions is no longer painted again each time the living chart is
  written anywhere on the index: a write to living-chart cells that do not meet its block leaves it
  kept. The request thread and a planning box take only the living-chart cells written since they
  last took them, where they took every cell each time one changed; they take every cell again after
  the living chart is cleared or thousands of writes in between.
- A saved planning index is read back while the chart box around the vessel is being built:
  `prepare` with `how.held` answers with it then instead of 404, and `prepare` reads it back before
  it waits for the build, where it waited out the build first. A planning build still waits for the
  chart box.
- A planner's `prepare` reads the chart cells' headers once each time it looks at the saved planning
  indexes, instead of once for each index, and a corridor waiting for the chart box lists the cells
  directory once for its wait instead of every second.
- Repeated Open Data Charts records are found faster: 125 000 soundings of one depth took 0.46 s on
  a Jetson Orin, where 50 000 took 14.5 s.
- Staging Open Data Charts tiles yields to the event loop by the time it has held it, not every so
  many tiles, so a run of large tiles no longer holds Signal K's deltas back; one tile that is slow
  to read still holds them while it is read.
- A cell's positional quality layer (QUAPOS) is parsed once per read, not twice.

## [0.14.0] - 2026-12-07

### Added

- Route checks, route repairs and departure windows run in a worker thread of the plugin's own
  (the request thread), not on the Signal K server's thread: the server keeps handling deltas
  and requests while one runs. The thread is started at the first request and kept until the
  plugin stops. It opens the same index file with a block cache of its own, bounded in size
  and in the indexes it holds (the README gives the figures), and is given the water level
  and the living chart's soundings as they stood when the request's turn came. From that level
  and those soundings the answers are those of the same check on the server's thread, with
  one exception: where a route reaches a depth block compressed to over 256 kB that is not
  loaded, the server's thread reads no chart coverage there until the block has loaded, so a
  leg over it is `unverified` or worse, and the request thread reads the block and, when the
  read succeeds, answers from it.
  `GET /status` reports `requestThread`: `running`, `idle` or `off`.
- Planning API feature `offload`: `offload(job, signal)` runs a planner's function in the
  request thread with a planning API whose sessions run there. Admission, the request queue
  and planning boxes stay on the server's thread; a route check the job asks is admitted there
  and runs in the request thread as any other. It answers 501 when the job cannot run there
  and nothing of it ran: there is no request thread, the water-level source cannot be handed
  to the thread, or the job cannot be copied to it. Only 501 tells the planner to run the job
  itself; a job that threw (500), or whose request was aborted or whose thread stopped (503),
  is not run a second time by that answer. A request aborted before it was asked answers 503
  without running. A session of the job runs on the chart index in use when its
  turn in the queue comes, so a session that waited while a new index replaced the old one
  runs on the new one. A session or route check the job asks from within one of its sessions
  is refused with 409: the session holds the queue's turn until its job ends, so the job
  would wait for itself. One asked of the job's API under a signal aborted already answers
  503 before its parameters or body are looked at, and one asked after the job has ended is
  refused with 503. One whose signal aborts as it is asked ends as one aborted later does. A
  job whose request is aborted before the thread takes it is not called, and one aborted as
  its job is copied to the thread answers 503 also when the job cannot be copied. A job
  answers once its function settles, also after an abort: one that awaits neither its signal
  nor a session's `pause()` keeps its answer, and its session the queue's turn, until then.
  A session the function leaves running gives its turn back when the function settles.
  Session parameters or a route check body that cannot be copied between the threads, as
  with a function among the values, are refused with 400. A job whose value cannot be copied
  back answers 500, as does one that throws a value with no text, and the thread runs on.
  The boat's own tracks are sent to the thread with a session only when they changed.
- **Run route work in a thread of its own** (`routeCheck.ownThread`, on unless set to false)
  under Route check. Off, the work runs on the server's thread as in 0.13.0.
- The setup steps in Freeboard take the **Air height** and the **Air margin** on the boat step,
  beside the draft and the safety margin. Both were only under the admin page's expert
  settings. The step says where the air height comes from (set here, or Signal K
  `design.airHeight`) and what a bridge or an overhead cable must clear with the margin; with
  no air height in either place it says that bridges and overhead cables are not checked.
- The setup check has an air height line: the height in force and the clearance asked of a
  bridge, or a warning that none is set and nothing overhead is checked.
- Planning API `defaults()` gives `airHeight`, the air height a session without one takes
  (absent while the vessel has none), and `airMargin`, so a planner can show what its routes
  are held to under bridges. `GET /settings` gives Signal K's `design.airHeight` in
  `facts.signalk` and the default air margin in `defaults`.

### Changed

- A region prepared on a whole chart index is no longer served once a chart box that does not
  hold the region is in use: its sessions and route check answer 503 and the planner prepares
  it again, as when a chart box moves off a region prepared in it. Before, they ran on the
  box and read no coverage across the region. A prepared region is served for as long as the
  index it was prepared on is the one in use: the first box built after a start is named
  before its index is in use, and no longer ends the region that moment early. A region kept
  after its index was replaced does not keep that index in memory.
- A request in the thread reads the water level as it stood when its turn in the queue came. A
  forecast fetched while it runs reaches the next request, not the rest of this one. The copy
  keeps the time of its source's newest data and goes stale 30 minutes after that, as on the
  server's thread; a manual level never goes stale.
- A request the thread cannot take runs on the server's thread: no compiled worker beside the
  plugin, a water-level function it cannot be given, an index file replaced since it was
  loaded or while the request ran in the thread. When the thread dies the request in it
  answers 503 with `Retry-After` and the next request starts a new one; after three deaths in
  a row requests run on the server's thread until the plugin restarts, and the reason is
  logged. A planner's job in the thread (`offload`) answers 503 without the header when the
  thread dies, and 501 once the thread is left off.
- A plan over a chart index larger than the 32 MB depth-block cache costs less work and time
  when asked again. A planning raster kept for the index was dropped whenever a depth block was
  loaded or dropped, 86 to 100 times in one plan from GK Port to Stenskär; it is now kept until
  the scoring, the soundings or a failed block read changes it, wherever every depth block is
  read on the spot (the request thread, and the server's thread when no block is compressed to
  over 256 kB). That plan asked again: 5.69 M work units before, 4.66 M now, the same route. A
  raster painted while a depth block was not loaded is no longer kept.

### Fixed

- A route or planning request whose client is gone before it reaches the request queue answers
  503 there at once. It waited for a turn in the queue before, and one asked by the session
  that held the turn never got it. A request refused before the queue is refused as before: a
  bad one asked on the server's thread answers 400 whether its client is gone or not.
- A route check's leg outside the chart box is explained by the box its chart index was taken
  with, before a route given by reference is fetched. The box was read after the check, so a
  box rebuilt around the vessel meanwhile could leave the leg without the reason that applied
  to it.
- The chart box named is the box of the chart index in use from the turn that index is put in
  use. From the second box of a run it was the previous box for one more turn, and a request
  whose turn came then read the new index as covering the previous box.
- The planning API's `coverage()` gives the box saved with the chart index while the chart box
  service has not reported one yet, as `prepare` does. It gave none then, which says a whole
  index.
- A plan at a fallback water level costs the work of one at a known level. The planning raster
  scores its cells at the fallback (chart datum, or the source's last level when that is
  lower), marked `WATER_LEVEL_FALLBACK` and never `ok`, where it sent every box and leg to the
  exact check before: the lowest-risk route from GK Port to Stenskär then reached the planner's
  work limit and was refused. With no source on a chart whose datum is a low water, chart datum
  is the level and no fallback, as before.
- A water-level forecast request for a planned region that FMI does not answer is made once
  more. The first request after a start could time out while the server was busy, and plans in
  that region were then at chart datum for a minute.

## [0.13.0] - 2026-12-04

### Added

- **Air margin** under the expert boat settings (`vessel.airMargin`, 0–10 m): the room kept
  between the boat's air height and a bridge or an overhead cable. 0.5 m unless set, as before.

### Changed

- A route planned through the planning API takes the water level of the region it is planned
  in, not the vessel's. With FMI the forecast is fetched at points across the region; the plan is
  held to the lowest of them for depth and the highest for bridges. A plan more than 30 km from
  the vessel read the chart-datum fallback on every leg before, and the route planner found no
  route there. Where FMI has no forecast the region is planned at chart datum, marked
  `WATER_LEVEL_FALLBACK`.
- A bridge or cable clearance that states no datum is held to the highest water expected while
  the boat is there, above chart datum, where a water level is known, in place of a fixed 2 m of
  rise. The FTIA's bridge register states none, so with 0.12.0 a boat 4 m high was routed round
  the 6 m bridge at Lillholmen, Pargas, on the Traficom WFS. The leg stays marked
  `CLEARANCE_RISE_ASSUMED`. Where the water stands more than 2 m above chart datum the rule takes
  more than before; with no water level known it takes the 2 m.

## [0.12.0] - 2026-12-03

### Added

- Open Data Charts: the bridges and overhead cables (with their clearances), restricted areas,
  traffic lanes, anchorages, leading lines and recommended tracks the charts carry are read, so a
  route check holds a leg to them and the planner keeps to them, as on an ENC. In Finland the
  charts carry the FTIA's navigation lines: each is read whole, with the draft it is laid out for,
  the depth it is swept to, its fairway's name and whether it is a boating route, and a gap in a
  fairway's swept areas under a bridge is held to the depth its line states. Centre lines are
  derived only for swept areas no navigation line runs through.
- Traficom WFS: the box also reads the FTIA's leading lines, restriction areas and bridge
  clearances, and its navigation lines' names and classes, making the same objects as Open Data
  Charts (a fixture shared with it keeps the two alike). A layer that fails is left out and named.
- The planning API's objects state a line's swept `depth`, `name` and `boatRoute`; a line both the
  WFS cell and the charts hold is listed once.
- A route check with an air height says, on each leg over data not for navigation, that the
  charts there may not show every bridge and overhead cable.
- The depth survey carries the FTIA's fairway network: per cell, the greatest draft a navigation
  line through it is laid out for, so the route planner's coarse route for a long trip can keep
  to the fairways.

### Fixed

- A FTIA navigation line with no design draught (the FTIA writes 0) is no longer read as laid out
  for 0 m: the planner left such lines out for any draft, 438 km of fairway lines nationwide.

## [0.11.0] - 2026-12-03

### Changed

- A planning session is faster, for the same answers and the same work. A walk over the index
  leaves a tile farther from the footprint than any node reaches unread, where it looked each
  one up first, reuses the footprint's layout and its scratch values between walks, and keeps
  its state in one object shape. A box's three readings share one water level, a leg's check
  keeps its corridor rings, and a leg in a fairway gap strip measures only the samples its
  neighbours do not settle. On the queries of a GK Port–Stenskär plan, replayed on a Jetson
  Orin, a box takes 22 µs where it took 35–38 µs and a leg 247 µs where it took 310–350 µs.

## [0.10.0] - 2026-12-02

### Fixed

- Open Data Charts: the edges between the charts' z15 tiles no longer read as land. Each tile's
  depth areas were cut exactly at the tile, and leaves along one side of the edge two tiles share
  read as land, in lines across open water; in the Turku archipelago they closed the passages
  from Parainen to Nauvo and to GK Port for the route planner. A tile's lines
  and areas now reach about 0.1 m past it, so neighbouring tiles' areas overlap.
- Open Data Charts: a dredged or swept area with a stated depth is read as a dredged area, as on
  an ENC, in any country's charts: the depth area under it gives way to its depth. Which areas
  are read so follows the charts' own S-57 classes and depths, not a list of publishers, so the
  rule is the same in Finland, Sweden, Germany or any other waters the charts cover. They keep
  the charts' assumed survey quality, not a sweep's; one with no depth stays a plain depth area.
  The 0 m area the charts lay over Stenskär's channel had left GK Port–Stenskär with no route.
- Open Data Charts cells carry the centre lines of their dredged and swept areas as recommended
  tracks, marked derived, since the charts have no navigation lines: the route planner threads a
  fairway a few tens of metres wide, such as the 22.6 m Haverö–Högen strait west of Parainen,
  only along a line. Every leg along them is still checked against the depths.
- Open Data Charts: a gap of up to 150 m between two areas of one swept fairway (under a bridge)
  is bridged along the centre line with a strip at the shallower swept depth, as the Traficom WFS
  cell bridges the FTIA's gaps. Parainen–Nauvo now plans through the Lillholmen bridge on the
  charts alone, 12.88 nm, the same route as on the Traficom WFS with the FTIA's lines.
- Open Data Charts: hairlines a few centimetres wide between the charts' areas, where each tile's
  areas are simplified apart, no longer read as land. One closed the swept fairway into Stenskär.
  The charts draw their land, so a gap of up to five steps of a z15 tile's 4096-unit grid between
  their areas, 1.49 Mercator metres (about 0.75 m on the ground at 60° N), is read as a seam; ENC
  and Traficom WFS cells keep their 0.5 Mercator metre tolerance, as before. A gap takes the seam
  of an area that bounds it only: an Open Data Charts cell's seam never closes a gap between ENC
  areas.
- **Dredged and swept areas read as dredged** (Open Data Charts settings): all with a stated
  depth (default) or none. Changing it builds the boxes again. A setting saved as the former
  "fairway authorities'" reads as the default.
- A box or planning index built from Open Data Charts before these fixes is built again on the
  first start, though its charts have not changed.

## [0.9.0] - 2026-11-30

### Added

- Open Data Charts depths (off by default): the Open Data Charts sets downloaded in
  signalk-charts-provider-simple (2.26.0 or later) are read for the box around the vessel through
  its `chartTiles` PropertyValue, in the server and with no token, and built as a cell ranked
  below every ENC band, level with the Traficom WFS. They are not for navigation: water only
  they cover is at most `alert` with their notice, never `ok` in a route check and never `clear`
  on the overlay.
  Survey quality is an assumed CATZOC, C by default (**Open Data Charts depths** in the
  settings). The box is built again when the charts meeting it change.
- Planning boxes read the Open Data Charts depths of their box too, as the box around the vessel
  does. A planning index saved on disk is read back only while the charts in its box are those it
  was built with; one built while the charts could not be read is not read back.

### Fixed

- A band-1 overview ENC cell now takes precedence over the Traficom WFS cell where both cover.
  The two tied, so that ENC water was flagged not for navigation: the look-ahead there was never
  `normal` and route legs never `ok`. The advisory cells now rank below every ENC band.

## [0.8.0] - 2026-11-25

### Added

- Swept fairways: with the FTIA's lines, the Traficom WFS cell takes the FTIA's fairway areas at
  their swept depth as dredged areas, and a cell's depth areas give way to its dredged areas where
  they cover a tile; tiles across their edges split two zooms finer than the leaf zoom. The
  index is rebuilt once (pyramid version 13, with the shore fix below).
- Gaps a swept fairway leaves under a bridge get a strip along its navigation line, at most 10 m
  each side, at the line's safe clearance depth (`haraussyvyys`; its design draft where it states
  none), never deeper than the sweeps it reaches into, where the line and those sweeps state one
  reference level (`vertaustaso`), and never across a hole in them (plan §4.11, swept fairways). The FTIA's areas are swept areas too, so a tile the sweeps cover side by side
  keeps the swept σ.
- The planning API's `defaults()` states the vessel's `draft`, the configured one else Signal K
  `design.draft.maximum`, while one is known, so a planner shows what a plan assumes.
- A route check's corridor, and a planning session's, is the cross-track limit and half the boat's
  beam: no position buffer, and no GNSS reading, live or past, in a plan. A leg or box is read
  through the index and, where they apply, in swept water all through and held to a fairway gap's
  strip, the lowest risk standing; a strip-held one is flagged `FAIRWAY_GAP`. The strips are kept
  as `FAIRWAYGAP`, in `rules.json` (version 3: an index saved before it is rebuilt once).
- No heel: roll never lifts or deepens the keel, which counts at full depth upright and heeled.
  The **Heel effect on draft** and **Heel table** settings are gone (saved values are ignored),
  and the explanation and its sentence no longer name heel. Roll (`navigation.attitude`) is no
  longer read, and the living chart's quality gate no longer drops soundings above 15° of roll:
  it only ever marks water shallower than charted, and a heeled transducer reads deeper.
- No squat: the keel is no deeper under way. Barrass's ship formula overstated a small boat's
  sinkage and grew without bound toward planing speed; the margin and the draft's σ cover the few
  centimetres there are. The **Block coefficient Cb** and **Double squat** settings are gone (saved
  values are ignored), the explanation and its sentence no longer name squat, and `POST /query`
  ignores `speed`.
- A route check or planning session allows for the request's `waveHeight`, else the new
  **Planned significant wave height** (0 m), never the wave sensor of the moment; the
  look-ahead keeps the measured waves.
- Underway, on a swept leg of the active route, a live fix wider than the leg's room (how far the
  swept water reaches past the hull), or a failing integrity check, raises
  `notifications.navigation.underKeel.pilotage` at `warn`.

- The navigation-safety service schema accepts `routePlan` in `provides`; a provider that only
  plans routes, as signalk-route-planner does, may leave out `statePath` and `notificationPath`.
- What a planner keeps to: leading lines, recommended tracks and anchorage areas from the charts,
  the Finnish Transport Infrastructure Agency's fairway navigation lines with the Traficom WFS
  (CC BY 4.0), and the boat's own passages from its soundings, each only at water no lower than it
  was sailed at, listed by a planning session's `objects`.
- Bridges, overhead cables and pipes, restricted areas and traffic separation lanes. The index
  reads `BRIDGE`, `CBLOHD`, `PIPOHD`, `RESARE` and `TSSLPT` from each cell and keeps them in
  `rules.json` (an index saved before it is rebuilt once). With the boat's air height (**Air
  height**, Signal K `design.airHeight` or `vessel.airHeight` in a request), a clearance less the
  water's rise above its datum at the highest water fails the leg (`AIR_DRAFT`) or, where the
  clearance or its datum is not known, leaves it `unverified` (`CLEARANCE_UNKNOWN`). Entry-prohibited
  areas fail a leg (`ENTRY_PROHIBITED`), and so does running against a lane or crossing it at a
  shallow angle (`TSS_WRONG_WAY`). The planning API's boxes and legs are held to the same, a
  session takes an `airHeight`, and `objects(sw, ne)` lists the objects in a box.
- Corridors for long trips in the planning API. A depth survey (`survey`) gives a planner a
  coarse grid of the deepest charted depth across a region far larger than a planning box,
  downloaded from the Traficom WFS tile by tile in the build process, so its memory stays that of
  one tile. `prepare` takes a corridor's boxes, and the planning box is built of them alone, its
  memory going with their area: a 50 nm trip fits a 2 GB Raspberry Pi 4.
- The Traficom WFS, and the FTIA's fairway lines and swept areas, are read through
  signalk-charts-provider-simple's local WFS proxy when it runs one and keeps them (its
  `chartsProviderWfs` PropertyValue, from its release after 2.24.0): it keeps each area downloaded
  and serves it again, so the chart box, a survey or a planning box over water downloaded before
  reads from its store. The servers it keeps are added in its WFS Data tab; the setup panel's
  Charts line names those this plugin reads that it does not keep. **Via Charts Provider's WFS
  proxy** is on by default; turned off, the WFS is read directly.
- A planning session's `raster` (planning API feature `raster`): the status of every cell of a
  block of the index's finest tiles for the session's vessel and window, painted in one walk,
  with bits for a risk at or over the accepted probability, a cell no water level in the window
  opens and a cell only `segment` answers for. A planner settles a leg on the cells near it and
  asks `segment` where they do not say: signalk-route-planner asked 1 072 legs where it asked
  15 246, for the same route.
- A planning index is read back from disk instead of built again, for up to 7 days while its
  cells, leaf zoom and WFS settings are unchanged: a planning box released after 10 minutes
  unused, or lost to a restart, serves its region again in about a second where the build took
  minutes. `prepare` with `{ held: true }` (feature `held`) gives an index that already serves
  a region, or 404, and starts no build.
- The planning index a build replaces is kept on disk, up to four of them
  (`<planning index>.kept/`), and read back when its region is asked for again while it is what
  a build now would make. One index was held on disk, so a plan in one region, a plan in
  another, then the first again built the first index twice: 53 s in the running server for a
  region built the evening before, 2.8 s read back. A build that fails leaves the index it was
  replacing to be read back.
- A planning box's download tries a layer again when the WFS breaks a response off, as a
  corridor's does: a depth layer, for which a plan was refused, and the FTIA's lines and swept
  areas, without which the cell was written with no swept fairways and a plan that needs one
  found no way.
- The App Store lists signalk-charts-provider-simple as recommended (`signalk.recommends` in
  `package.json`): the ENC cells and the local WFS proxy come from it; the Traficom WFS depths
  work without it. Its App Store icon (`signalk.appIcon`) is a hull and keel over the seabed, the water
  under the keel marked green (`public/icon.svg`).

### Changed

- A route check flags a leg whose own line crosses land `LAND_CROSSED`, beside the `LAND` of a
  corridor that reaches land. Land at the leg's own end is not crossed: the land tiles the line
  runs over from that end without a gap, each within twice its width of the end. A planner that
  lets a short leg from a berth carry `LAND` can so refuse the same leg through a breakwater.
- The index's blocks are the tiles under one z13 tile, not one z12 tile. With the shore drawn at
  the edge zoom, 25 of the 63 z12 blocks of the Pargas–Nauvo region compressed past the 256 kB a
  query reads on the spot (the largest to 436 kB), and a plan's first queries there read
  stand-ins, land with no coverage; none of its 203 z13 blocks does (the largest 146 kB).
- A planning session with the FMI water level is faster, for the same answers. The lowest and
  the highest level over an interval are found once and kept while the forecast stands: each box
  and leg a planner asked about sampled the forecast across the trip's window again, at each of
  its corners. In the running server that was 12.4 s of a 30.5 s plan from Turku to Nauvo (CPU
  profile of the server), and 18.1 s of 48.2 s with fairway lines kept to. A new forecast is
  read at once, and data gone stale is never answered from what was kept.
- Index builds are faster, for the same index byte for byte. A depth area's small rings, its
  islets and holes under 64 vertices, were walked edge by edge for every tile near the area;
  a ring whose box the tile misses is now passed over, as an indexed ring was. A point is
  found in a ring from the edges of a band about eight edges high, where it read every edge
  across a grid row, 400 and more for a coast of 20 000 vertices. A build with fewer columns of
  root tiles than threads gives each root its own thread. The 830 km² box of a 13 nm trip
  (8 109 depth areas, 1.34 M vertices, leaf zoom 20, Jetson Orin, 4 threads): 21 s where it took
  62 s; one thread, 40 s where it took 89 s.
- A Traficom WFS download is faster, for the same cell byte for byte. The strips under bridges
  (`FAIRWAYGAP`) sampled every navigation line each 2 m and tested each sample against every
  swept area of the box: 24.6 s of the 33.2 s a 30 km by 25 km box took. A sample is now tested
  against the areas whose box its segment meets. The FTIA's lines and swept areas are read
  beside the Traficom depths, not after them. That box (4 017 depth areas, 480 lines, 199 swept
  areas, Jetson Orin): 7.1 s where it took 33.2 s, of which the network is about 6 s. The box
  around the vessel is downloaded the same way. With the build, signalk-route-planner's first
  plan of a 13 nm trip's region took 25 s where it took 52 s.
- A corridor or box query visits fewer tiles for the same answer: a split tile that can add
  nothing to what the walk has found (no shallower depth, no higher P, no wider σ, no flag or
  cell not yet seen) is not descended, unless a block of the index under it is not loaded, where
  the walk reads `NO_COVERAGE` as before. On Traficom WFS depths, where every tile carries
  `NOT_FOR_NAVIGATION` and no split tile could answer for its children, a 13 nm plan's work fell
  from 5.23 M units to 3.67 M before any change to the planner. A query's result is unchanged
  but for its work.

### Fixed

- A leg from a point put on land to the water, the nearest way, was flagged `LAND_CROSSED` when
  the point lay more than two tiles in from the shore (about 10 m on the Traficom WFS cell): a
  destination clicked 30–40 m inside Stenskär's shore had no berth leg and no plan. The land at
  a leg's end is now its own as far as 1.5 times the way from the end to the nearest water and
  one tile more; the same leg through a breakwater from beside it is still flagged.

- Land narrower than a tile was water in the Traficom WFS cell. The cell has no land objects, so
  its land is what the depth areas leave open, and a tile is one value: a leaf the areas reached
  and left part open read at their depth. A harbour breakwater at Pargas (60.2785° N 22.2868° E), 8–10 m wide, read 0 m, and a route planned at the lowest risk left the harbour through it. A leaf its
  depth areas reach and leave part open now splits to the edge zoom (22, about 5 m at 60° N),
  and a tile there that they do not cover is land: every point no depth area holds lies in a
  land tile, and water is lost only within one such tile of the shore (plan §4.3). The index is
  rebuilt once (pyramid version 13). It holds more tiles: the Pargas–Nauvo region builds in
  18.3 s where it took 11.6 s (3.22 M nodes where it had 1.77 M, 14 MB where it was 7.3 MB;
  Jetson Orin, 4 threads).
- A Traficom WFS download whose layer failed while another layer's request still waited its turn
  could end the build process, or the server for an in-process build, with an unhandled
  rejection; the request's own failure is now handled.
- Traficom WFS layers with few features in the box downloaded as several tiny pages, and the WFS
  sends nothing at all for a page of 60 or fewer: the box's download stalled until the idle
  timeout, every time. A page now asks for at least 100, and a layer that fits one page is one.

## [0.7.0]

### Added

- A planning API for signalk-route-planner, published in-process while the plugin runs. A
  planner checks boxes and legs against this plugin's chart index, water level and vessel with
  the route check's scoring, in the same request queue, and proves its final route with
  `/route-check` itself. No second chart index is built.
- Planning boxes: `prepare(region)` in the planning API gives a planner an index for a region
  the chart box around the vessel does not reach. The index in use serves it when the index is
  whole, or when the region lies inside the chart box less the widest chart position reach
  (1.86 km) inside its edge; otherwise, even for a region inside the chart box but within that
  band, a planning box is built for it from the same cells, cell cache and Traficom WFS source,
  in its own directory and build process at the lowest CPU priority. A chart box build always
  comes first: a planning build stops for it and starts again after it. One planning box is held
  at a time, released after 10 minutes unused, at most the chart box's area at its cap (and the
  Traficom WFS's span). Each planning session takes the living chart's soundings as they are when
  its turn in the request queue comes, so a planning box never reads deeper than the index in use
  where the boat has sounded; its water level relates to its own cells' datums.

## [0.6.2] - 2026-11-13

### Fixed

- Closing the details panel no longer logs an error in the Signal K server log. The panel
  subscribed to `notifications.navigation.underKeel` itself, and on close Freeboard sent
  Signal K an unsubscribe for that one path, which Signal K refuses (it takes only an
  unsubscribe of everything). The background page, which never closes, now holds that
  subscription and passes the message to the panel.

## [0.6.1] - 2026-11-13

### Fixed

- The details panel reads in dark mode (#67): it had fixed light-theme colours and no
  background of its own, so on Freeboard's dark background most of its text was dark grey on
  dark. The status chip and widget also put white on amber (Alert, 2.4:1) and on green
  (Normal, 3.7:1), below the 4.5:1 that small text needs.
- The SignalK plugin CI workflow is pinned to a commit again. Without the `@ref`, GitHub could
  not read the workflow file, so no plugin CI ran for 0.6.0 and the plugin registry took 10
  points from its score.

### Changed

- The widget, the details panel and the setup steps share one set of colours in three
  schemes: day, dusk (the device's dark mode) and night (Freeboard's night mode: black, and
  nothing brighter than a dim grey). Every text colour reads at WCAG AA in each scheme.

## [0.6.0] - 2026-11-10

### Changed

- Charts Provider sharing its store after this plugin started, as it does at every server
  start once its charts are loaded, no longer restarts the plugin when the store holds the
  cells read at start; only the note that it was not running goes.
- The first chart box is built as soon as the first position arrives, not at the next 10 s
  check. Until it is in use the reason says the box is being built and how far it has come,
  for example `building the chart box around the vessel: reading cells 3/7`, and the cells
  phase counts each cell as it is read instead of jumping from 0 to all.
- A charts provider still starting, or one that does not download an area, goes to the debug
  log instead of the error log; one too old to be asked, or whose answer failed, stays an
  error.
- Once a chart box is in use, the cells the next box can reach are read into the cell cache by
  a child process at the lowest CPU priority, so moving the box over them reads none during the
  rebuild: after a 6 km move the Waddenzee box rebuilt in 8.6 s against 34 s for its first
  build (x86).

## [0.5.1] - 2026-11-10

### Changed

- The package is listed in the Signal K plugin registry's **Plotter Extensions** category
  (keyword `signalk-category-plotter-extensions`).

## [0.5.0] - 2026-11-09

### Changed

- **Breaking:** ENC cells come only from a chart provider service. **ENC cells directory**,
  **ENC from Charts Provider** and **Ask Charts Provider for the ENC around the vessel** are
  replaced by one pulldown, **Charts provider**, which chooses the service:
  signalk-charts-provider-simple. Every ENC cell it shares is read, and the pulldown marks it
  when it is not running and says what it shares. Cells of your own reach the index by
  converting them in the charts provider with its **Keep the ENC cells of converted charts**
  on.
- Each new index box asks the chosen charts provider for the ENC cells of its area, without a
  setting of its own; its **Download the ENC cells around the vessel** decides whether it
  downloads them (signalk-charts-provider-simple 2.18.0 or later).
- Where the vessel has no chart coverage, the reason adds what the charts provider answered
  for the box: it is downloading the area, it has no ENC for this area (by the cells it has
  stored there, with its reason), it is not running, or it is too old to be asked.
- The configuration moves to version 3. The migration drops the cells directory and the two
  Charts Provider settings, chooses the charts provider when a collection was named, and
  keeps the version 2 configuration as `config-v2.json` in the plugin data directory. When it
  drops a cells directory and no charts provider takes its place, the server log says so, and
  the setup check says no ENC is read until one is chosen.

- Of a cell two charts provider collections hold, the index reads the copy of the newest
  edition and update, as the cell's DSID and its update files give them, rather than the first
  in path order. A copy counts only the updates GDAL applies to it, and a copy GDAL cannot
  read ranks below every copy it can.
- An index saved from one Charts Provider collection is the whole charts provider's, so it
  stays in use after the upgrade while the charts provider's store is away.
- With no index yet, a failed box build's reason adds what the charts provider said of the
  box, such as that it is downloading the area.

### Fixed

- A failing area request to the charts provider is logged and no longer fails the box
  refresh that made it, and is asked again after 5 minutes rather than when the box moves.
  An area request that fails in the plugin itself is asked again after 5 minutes too.
- The no-coverage reason says the charts provider is not running once it stops, rather than
  repeating its last answer; and with no index, the reason says so when it was not running at
  start.

## [0.4.0] - 2026-11-02

### Added

- **ENC from Charts Provider** reads the ENC cells signalk-charts-provider-simple (2.16.0 or
  later) shares in its ENC store: one chart set's or converted chart's cells by name, or all
  of them with `*`, in place of **ENC cells directory**. The plugin restarts itself and
  rebuilds the index when the charts provider writes new editions or updates of those cells,
  and the admin form names the collections shared at the moment.
- When the Charts Provider collection in use has no cells, the reason says why, as
  signalk-charts-provider-simple tells it: a chart set not downloaded yet or downloading, its
  cells being written, or no such collection.
- **Ask Charts Provider for the ENC around the vessel** (expert, off by default): while all
  of the charts provider's shared ENC is read, each new index box asks it to download the free
  ENC cells of that area, when the charts provider allows such downloads. The cells arrive in
  a chart set of their own and the index is rebuilt with them. An answer that may change
  without the box changing is asked again later.

### Changed

- The index records the ENC source it was built from: the cells directory, or the Charts
  Provider collection by its id. A cells directory that is gone or empty keeps the saved index
  only when that index was built from it, as an unmounted drive leaves it; switching to a
  source with no cells yet no longer keeps using the previous source's index, and the reason
  says why. Clearing the ENC source leaves no index in use rather than the previous source's,
  again with the reason. An index saved by an earlier version, which records no source, is
  kept as before.

## [0.3.0] - 2026-10-28

### Changed

- Index builds run in a child process (Node `fork`, `MALLOC_ARENA_MAX=2`) instead of a worker
  thread, and S-57 cells are read with GDAL in a short-lived reader process of their own, so
  the memory a build used is returned when it ends. After the whole 20-cell Waddenzee build the
  server held 1.07–1.42 GB; it now holds about 100 MB (x86). A build that crashes or passes its
  heap limit fails with the reason and keeps the index in use. Region threads default to 1 on
  machines with up to 4 GB of RAM.
- Named hazards are saved in `hazards.bin` (CRC-checked columns, depths exact in centimetres)
  instead of `hazards.json`: 11 MB instead of 89 MB for the Waddenzee set. Loading the saved
  index takes 0.31–0.35 s instead of 1.5–1.7 s, blocks the event loop for 5–7 ms instead of
  1.1–1.3 s, and leaves 97–101 MB resident instead of 282–292 MB. A damaged file rebuilds the
  index; an index saved with `hazards.json` is rebuilt once.
- Index builds test soundings against survey zones through a zone grid, and coverage through
  the edge grids, with results identical to before: the 10 km Waddenzee box built in 31.6 s
  instead of 57.2 s, the whole set in 147 s instead of 216 s (x86, one thread).
- The look-ahead's chart walk measures footprint-to-tile distances with exact pre-checks and
  allocates less: ticks on the Waddenzee index take 13–18 ms instead of 22–28 ms (median, x86),
  with every result byte-identical.
- UKC overlay tiles are kept encoded (4 MiB) beside their geometry (24 MiB, about 41 % of its
  former size, source edges stored as float32 rounded outward), and gzipped off the event
  loop. A 40-tile viewport redrawn unchanged takes about 0 ms instead of 1.4–2.1 s (x86).
- While the chart box is rebuilding, or the vessel is outside it, the no-coverage reason says
  so ("outside the chart box, the box is rebuilding around the vessel (last build took 5
  min)"); the state stays `warn`. `GET /status` `chartBox` reports the rebuild's phase,
  progress and estimate, and the panel shows it. The box grows with speed and the measured
  build time up to `boxMaxRadiusKm` (by default from the build heap: 10 km on 1 GB, about 19 km on a
  4 GB Raspberry Pi 4) and says when no size keeps up. Route legs left unverified past the box say why.
- `navigation.underKeel.state` and `.envelopeRev` are sent when they change and at least every
  5 s, no longer every second: at the dock a history logger stored two points a second. Over
  240 stationary ticks the plugin sent 626 values in 242 deltas, now 242 in 74. A display should
  read a `state` not received for 15 s as unknown; the status widget does, and only a fresh
  `state` keeps it current, and the chart runtime withdraws the envelope 15 s after the last
  `envelopeRev` (it was 10 s). Notifications are unchanged.
- The plugin status no longer carries the seconds to shoal (`GET /status` still has them), and a
  status that differs only in its numbers is set at most every 30 s: through the warn zone of a
  240 s approach the status was set 67 times, now 5.
- Below 1 kn, or without a fresh SOG, the living chart's CSB export log (`soundings.ndjson`)
  keeps one sounding per cell per minute. A 10 Hz sounder on a moored boat rewrote the
  40 000-line file every 33 minutes. Every accepted sounding still updates its cell, so
  discrepancies are found as before. `GET /status` counts the left-out soundings as
  `livechart.csbThinned`.

- An index build keeps each S-57 cell's read layers and extent in `cell-cache` in the plugin
  data directory (at most 512 MB) and reads with GDAL only the cells it holds no valid entry
  for: changed cells, and cells whose entry is missing or was evicted. The
  10 km Waddenzee chart box rebuilt in 12–15 s instead of 30–34 s, with no 300–370 MB reader
  process; the whole 20-cell set in 78–90 s instead of 141 s on one thread (x86). A torn or
  damaged entry is read from the cell again. The built index is byte for byte the same.
- A chart box refresh copies from the saved box index each tile down to z15 that lies inside
  both boxes, or in both boxes' build-area band outside them, and is evaluated from the same
  cell inputs in both builds; `tiles.json` beside the index holds
  the digests. On the 10 km Waddenzee box (x86, warm cell cache) a 5 km move copied 66 % of
  the nodes and built in 6.9–7.2 s instead of 11.6–11.7 s, an 8 km move 54 % in 6.4–6.9 s
  instead of 10.4–11.6 s. The index is byte for byte the one a fresh build of the new box
  makes; a changed cell's tiles, another leaf zoom or plugin version, or a missing or foreign
  `tiles.json` are built afresh. `cells.json` is written in the field order it is read back.

### Added

- A hardware line in the setup check: CPUs, RAM and free RAM, with advice on 1 GB machines
  (keep the index box, consider leaf zoom 19), on little free RAM, and on large ones (box 0
  avoids rebuilds for a small chart set). It changes no setting.
- Descriptions on **Index leaf zoom**, **Rebuild index at start**, **Look-ahead distance** and
  **Minimum horizon** saying what each costs in CPU or memory.
- README: what to check before installing on Victron Venus OS, whose Node.js version the
  repository does not record.

### Fixed

- A larger least position buffer could lower the look-ahead's P: the buffer also set how far
  apart the footprints were scored, so changing it moved the samples even where the footprints
  kept the same buffer, and one set of samples could read a shoal up to 1e-4 higher (safety
  invariant 2). Each footprint now sweeps the hull since the step before, at hull positions that
  touch with no buffer, so no footprint time or shape depends on the buffer or the position's
  uncertainty. The step stays 3 s at any speed; a fast boat scores fewer, longer footprints.
  Beyond the warn window a footprint sweeps at most three hull lengths.

## [0.2.1] - 2026-10-27

### Fixed

- The tests pass in the Signal K plugin registry, which runs them with a read-only home
  directory. There npm could not write its cache, so the published-package test's
  `npm pack --dry-run` failed and the plugin lost its "tested" mark. The test now gives npm a
  cache under the temp directory. The plugin itself is unchanged.

## [0.2.0] - 2026-10-27

### Added

- Inland ENC cells (issue #50). A cell whose name and `DSID_INTU` give no usage band 1–6, as
  Inland ENC cells give 7, takes its band from its compilation scale by the IHO S-65 ranges:
  Rijkswaterstaat's Waddenzee cells, 1:2 000, are berthing. Before they were rejected ("usage
  band unknown"). The Inland ENC low-water references (VERDAT 31, 36, 38) and approximate LAT
  (42) count as low-water datums, so with no water-level source chart datum applies on them as
  on LAT. Cells are found down to six folders below a folder holding the exchange set's
  `CATALOG.031`, so an unzipped Inland ENC download (`ENC_ROOT/1R/7/<cell>/<cell>.000`) can be
  set as the cells directory as it is.

### Changed

- Survey shadow: a charted shoal beyond the boat's buffer counts by the chance the chart is off
  by its distance, and now also by the chance that the water charted closer is off as far: what
  that water's survey measured lies under the boat unless it is. A CATZOC D drying flat 300 m
  beyond 250 m of CATZOC B water no longer counts, nor do its no-coverage or unassessed flags;
  in D water alone nothing changes. The explanation names the water that bounded it ("behind
  30 m of water placed ±50 m"), and the navigation-safety schema carries it as
  `chartPosition.shadow`. The UKC overlay does not apply it yet and stays at least as severe.
- Two cells, or two survey-quality zones, that meet along one line with their vertices split
  differently, overlapping or up to 0.5 m apart now cover the leaves on that seam. Before,
  every such leaf read no coverage or unassessed. The index is rebuilt once (pyramid version 11).

## [0.1.0] - 2026-10-25

### Added

- Setup steps in Freeboard, opened with **Open setup** in the Under-keel details panel (also
  `/plotterext/signalk-underkeel/setup.html`): the boat on a side view whose keel, safety margin and
  sounder can be dragged, with what the plugin adds on its own (squat, waves), the water-level
  source with the one fitting the charts' vertical datum marked, a warning style and the optional
  features, with a setup check. It reads and saves through the admin-only `GET` and
  `POST /settings`; a save is a patch checked against the schema, and the server's restart
  callback writes it and restarts the plugin.
- Warning styles Early, Balanced and Late set the look-ahead thresholds, windows and distance;
  Balanced is the earlier default. An expert value overrides its field.
- The admin form asks for the cells directory, draft, margin, water-level source, warning style
  and optional features; **Show expert settings** opens 29 more fields and a
  feature's fields appear once it is enabled. Its description lists the setup check, and the
  draft and water-level fields say what Signal K and the charts state. Admin UIs before Signal
  K 2.32 get every field at once.
- The configuration is versioned (`configVersion: 2`). The first start after an update keeps
  the old configuration as `config-v1.json` in the plugin data directory and removes the
  look-ahead values the old form filled in with their defaults; the plugin behaves as before.
- Depth areas and contours are placed by the chart's own drawing (0.5 mm at the cell's
  compilation scale, 6 m at 1:12 000), as land already was, instead of by the survey's CATZOC
  position accuracy; soundings and point dangers keep CATZOC. A record NOAA marks approximate
  (QUAPOS 4) widens the drawing to four times its σ, not to the survey's. Over the 1939 CATZOC C
  water at Bakers Haulover Inlet every cell within about 300 m of the shore or a drying contour
  had read `danger` for a 0.9 m draft; now only those within reach of the zone's charted
  obstructions do. An `M_CSCL` area compiled at a smaller scale widens the drawing only on the
  index leaves it reaches: a 1:80 000 area in a 1:12 000 cell spreads the contours and shoreline
  inside it by 40 m, and a record not surveyed there by 160 m, while the rest of the cell keeps
  6 m. A sounding inside a shallower drawn area keeps its survey spread when its tile splits.
  The saved index is rebuilt (pyramid version 10).
- The index is built around the vessel: **Index box around the vessel (km)** (`boxRadiusKm`,
  default 10) builds only the S-57 cells reaching a box around the vessel and rebuilds it as
  the vessel moves, as the Traficom WFS box does. Outside the box the plugin reports no
  coverage. Cells are picked by their extent, read from the `.000` without GDAL. The 698-cell
  NOAA set no longer builds whole at start (over 15 minutes); a 10 km box takes 22 s on x86.
  Tiles are built 2 km past the box, flagged no coverage but keeping their depth, so a hazard
  just outside still counts for a footprint just inside; cells are read to 6 km past the box.
  A start loads the saved box index while its cells, box and leaf zoom match and otherwise
  rebuilds it in its box, never from every cell. A missing cells directory, or one that holds no
  cell while the saved index holds S-57 cells, as an unmounted drive leaves it, keeps the saved
  index at start and the index in use at a refresh, instead of rebuilding from Traficom WFS
  depths alone or dropping the index. A torn or missing saved WFS cell is left out of the start
  and downloaded again at the first check, and the saved box index stays in use meanwhile. A
  box whose index could not be put in use is built and handed over again after 5 minutes.
  `GET /status` reports the box under `chartBox`. `boxRadiusKm: 0` indexes every cell; a radius
  under 2 km is raised to 2.
- `indexDir` is owned by the plugin: a directory holding anything but an index is refused
  rather than replaced, before any build starts and with the foreign entry named, and the box
  service then downloads and builds nothing until it is set right. A trailing separator is
  accepted, and staging or backup copies left by a failed save or a restart are removed.
- S-57 ENC cells are read as delivered: **ENC cells directory** takes `.000` files with their
  `.001`, `.002` … updates, also inside an exchange set's `ENC_ROOT` folders, read in the index
  worker with gdal3.js (GDAL compiled to WebAssembly), now a runtime dependency. No export step
  and no intermediate files. A saved
  index is kept while each cell's files keep their names, sizes and modification times. The
  edition comes from the base cell's DSID, since GDAL reports 0 once NOAA updates are applied.
  The 12 NOAA cells around Miami build in 19 s at leaf zoom 18 on x86.
- App Store screenshots: `package.json` lists six of the docs images under
  `signalk.screenshots`, and the package ships them and the README illustration.
- `GET /status?summary` leaves out `index.cells` and `waterLevel.datums`, which grow with the
  cells: 22.7 kB with 300 cells against 237 B. It keeps every field the Freeboard panel and
  runtime read.
- Freeboard UI as Plotter Extensions contributions, served from `/plotterext/signalk-underkeel/`:
  a background runtime, look-ahead and route-check data overlays, a status widget, a details
  panel and a toolbar button. Freeboard core is unchanged.
- Traficom WFS depths (off by default): depth areas and soundings for a box around the vessel,
  re-downloaded as it moves and indexed in a worker thread, as a band-1 cell flagged
  `NOT_FOR_NAVIGATION`; water it alone covers is never `normal`, `ok` or `clear`.
- Survey quality at zone boundaries: a leaf across the shared edge of two assessed `M_QUAL`
  zones takes the worse zone's σ instead of the unassessed σ and flag, when the zones share
  the edge vertex for vertex. Gaps, overlaps and differently split edges stay `UNASSESSED`.
- Proposal: JSON Schemas `csb-cell.json` and `csb-cell-set.json` and an RFC draft for
  aggregated crowdsourced depth cells. This release adds no crowdsourced-depth ingest.
- Contract (M6): JSON Schemas of the navigation-safety contract in `schemas/navigation-safety/`,
  contract tests for this plugin and a stub second provider, and RFC drafts for the Signal K
  paths and the Plotter Extensions `services` section.
- Route repair and departure window (M5): `POST /route-repair` suggests waypoints around
  failing legs (Theta\* on a lazy cost grid, simplified only where legs still pass);
  `POST /departure-window` returns the departures over the horizon in which every leg is ok.
- Living chart (M5, off by default): own soundings through a quality gate and datum reduction
  update per-cell posteriors; two-pass discrepancies lower the cell for every query and
  become Signal K notes; `GET /livechart/discrepancies` and an IHO CSB export.
- Dynamics (M4): CTRV fan of five members scored as one hull per step, GNSS-based position
  σ, along-track footprint growth, escape heading (`navigation.underKeel.escapeHeading`) and
  state hysteresis.
- Position integrity (M4): dead reckoning from heading, speed through water and a learned
  current against GNSS; divergence, a poor fix or HDOP above 4 inflate σ_pos and raise
  `notifications.navigation.positionIntegrity`.
- Acknowledged passages (`GET/POST/DELETE /acks`) and mooring zones from Signal K regions,
  which publish warn and alarm as alert with the reason (M4).
- Optional grounding detector, off by default, the only writer of `notifications.grounding`
  (M4).
- Probabilistic UKC (M3): P(UKC < 0) per footprint from CATZOC σ, draft, Barrass squat, heel,
  wave allowance and water level; risk thresholds for alert / warn / alarm; an explanation
  object on every notification and route-check leg; `clearanceSigma` and `risk` deltas.
- Water-level sources (M3): manual, Signal K tide and FMI forecast with tide-gauge blending;
  per-cell vertical datum mapping; chart-datum fallback with a reason after 30 minutes stale.
- `POST /query` for point and polygon UKC, and UKC vector tiles with a MapLibre style,
  declared as a `plotterExtensions` data overlay (M3).
- Deterministic look-ahead (M1): straight cone along COG, chart-datum UKC with a fixed margin,
  `navigation.underKeel.*` deltas, `notifications.navigation.underKeel`, `GET /status`,
  `GET /envelope`, and a `plotterExtensions` manifest resource.
- Corridor route check (M2): `POST /route-check` with per-leg `ok` / `marginal` / `fail` /
  `unverified`, ETAs, the shallowest charted depth and hazard, and chart-edition provenance.
- Development plan in `docs/DEVELOPMENT-PLAN.md`.
- Chart index library: S-57 GeoJSON ingest with cell provenance, CATZOC → σ table,
  min-depth pyramid with a fast-check conservativeness property test, hazard R-tree, and
  on-disk index format.

### Changed

- `scripts/enc-to-geojson.sh` is removed and **ENC cells directory** no longer reads its GeoJSON
  folders: it reads the original `.000` cells. A folder named like a cell without one is
  reported as skipped. The plugin test fixtures are now S-57 cells written by
  `fixtures/s57/generate.js`.
- Chart position is graded (plan §4.3). A charted object beyond a footprint and its buffer
  counts with its P(UKC < 0) times Φ(−g/σP), the chance the chart is off by its distance g,
  instead of in full within 2σP. The depth reported under a footprint is the depth charted
  there, so a route leg no longer fails on land within 500 m of a CATZOC C shore, and points in
  assessed water are no longer burned as discs. Flags still count within 2σP.
- Land and shoreline objects are placed by their own accuracy: the cell's compilation scale,
  or the survey's σP on edges and nodes whose QUAPOS says they are not surveyed.
  The reader takes those records from GDAL's primitive layers (Edge, ConnectedNode,
  IsolatedNode).
- UKC tiles mark cells raised only by a nearby cell's chart position with `reach`, which the
  style draws fainter, so the solid classes follow the chart's own depth areas.
- Explanations of a deciding tile beyond the footprint give its distance, its position σ and
  the chance it lies under the keel.
- A look-ahead footprint scored beyond the warn window covers the hulls of the steps it skips,
  also where the 400-footprint budget places it off the step grid, so in a turn its P is never
  below scoring every step.
- The index splits tiles no finer than 1 mm at each cell's compilation scale: an overview
  cell's coastline stops at z14 instead of z20. The 25 NOAA cells around Miami build in 94 s
  instead of over 15 minutes; a stopped tile takes the shallowest depth it holds.
- Pyramid format version 8: an index built by an earlier version is rebuilt at start.
- A Traficom WFS refresh builds only the z10 index roots that the old or new box reaches, or a
  cell with a new DSID, and copies the other roots from the saved index, which now keeps each
  cell's reach in `reach.json`; the result is byte-identical to a full build. With 16 copies of
  the Nauvo pair (32 cells) and the real 10 km box moved 5 km, the refresh built 4 of 12 roots:
  30.8 → 11.8 s of worker time at leaf zoom 20 and 5.6 → 2.7 s at 18 on x86. Where both boxes
  reach every ENC root, as with the Nauvo pair alone, every root is still built.
- The Traficom WFS download asks each layer's count first (`resultType=hits`), then reads its
  pages sorted by `IDENTIFIER`, up to 4 requests at once across the three layers. A box whose
  count is over 50 000 features is refused before any page is fetched, and a layer whose pages
  hold more or fewer features than the count, or the same feature twice, fails the download.
  Against the live server the same features came in 5.6 s instead of 8.6 s for a 10 km box off
  Helsinki, 13.1 s instead of 19.3 s for 10 km at Nauvo and 30.4 s instead of 81.7 s for 25 km
  at Nauvo.
- The gdal3.js ENC reader converts only the layers the index
  reads, one `ogr2ogr` to in-memory GeoJSON each, with the unsurveyed-edge filter run in GDAL,
  instead of one `ogrinfo -json -features` of every layer: 2.0–2.9× faster on 12 NOAA cells
  with the same features (US5FL61M 4.2 → 1.6 s, 510 → 270 MB RSS). It finds its WebAssembly
  files from the package location rather than the working directory, and a cell GDAL cannot
  open rejects with an `Error`.
- The index built in a worker, at start or for a WFS box, is posted to the main thread with its
  pyramid columns moved, not copied, instead of being read back from disk: the longest
  event-loop block at the handover fell from 52–61 to 21–23 ms for the Nauvo pair and a 10 km
  box at leaf zoom 20, and from 258–292 to 68–97 ms with 32 cells, on x86.
- UKC tiles keep each tile's cells and neighbour reach between requests, in typed arrays up to
  8 MiB, and re-class only the few value kinds of a tile after a water-level move; the cache
  is emptied by a new index and a tile is walked again when an own sounding changes a cell in
  it. A 40-tile z14 view over the Nauvo cells refreshes in 29 ms instead of 86 ms on x86, and
  a tile the change feed lists after a 1 cm fall takes 0.74 ms instead of 2.35 ms (p50).
- `pyramid.bin` (format version 6, rebuilt once) holds the zooms to 15 in one gzip member and the
  finer nodes in one member per z12 tile, and a loaded index reads those blocks when a query
  first reaches them, keeping up to 32 MB of them and those around the vessel and 300 s ahead
  on its course. A block not loaded reads as no coverage with bounds no loaded tile exceeds, so
  no answer is ever safer than with it loaded. 64 copies of the Nauvo pair (13.5 M nodes) on
  x86: RSS after start 579 → 94 MB, a 150 km passage at 10 m/s peaks at 154 MB instead of
  602 MB with identical states on all 15 000 ticks; the first tick reading a block takes 13.5 ms
  (8.5 ms held whole), steady ticks are unchanged.
- The index build in the worker builds the pyramid one z10 root at a time, from only the cells
  reaching it, on up to four threads, with output byte-identical to a build of all cells at
  once. Sixteen copies of the Nauvo pair (3.3 M nodes) on x86: peak RSS 817 → 481 MB on one
  thread; 27.6 → 13.4 s on three threads (974 MB). The default is one thread per core but one,
  at most four and at most one per GiB of RAM.
- The hazard R-tree is packed in typed arrays: 1 M soundings take 47 MB of tree instead of
  289 MB and build in 1.3 s instead of 3.1 s on x86. Hazards at the same depth and distance from
  a query are listed in catalogue order.
- The pyramid's node store is a sorted tile-key column per zoom level instead of a `Map`, and
  `pyramid.bin` is written in that order, so loading uses the inflated
  columns in place. Two Nauvo cells: load 101 → 22 ms, resident +43 → +16 MB; the same 16
  times over (3.3 M nodes): load 2.4 s → 0.24 s, +490 → +148 MB, lookup 524 → 135 ns. A store
  is no longer limited to the 16.7 M nodes of a V8 `Map`.
- `pyramid.bin` stores its columns gzip-compressed, 13× fewer bytes written to the SD card per
  rebuild (7.5 MB → 0.56 MB for two Nauvo cells at leaf zoom 20); an index saved by an earlier
  version of the plugin is rebuilt once at start.
- The index build tests each area against a tile through a per-polygon box and edge grid and
  decides "reaches" and "contains" in one boundary pass, with the same nodes byte for byte:
  two Nauvo cells at leaf zoom 20 build in 1.9 s instead of 23.4 s on x86.
- The living chart moves onto a rebuilt WFS index in slices of 1 000 cells, one turn of the
  event loop each, with the index swapped in during the turn that finishes the move; when only
  the WFS cell changed, only the cells near the old and new box are re-judged. With 19 574
  cells the handover blocked the event loop for 123–153 ms on x86 at leaf zoom 18; the longest
  block is now 53–71 ms.
- The next Traficom WFS box is fetched once the edge ahead is closer than SOG × 1.5 × the last
  download-and-build time plus the look-ahead's reach and the band inside the edge where a
  footprint can read no coverage (the 500 m position buffer cap plus 1 860 m of chart reach,
  counted up to half the radius), as well as at half the radius, and is centred that far ahead
  along COG (at most 0.8 × the radius). With 10-minute rebuilds at 25 kn the vessel was 5.4 km
  past the old box when the new one was handed over; with the look-ahead's reach alone it was
  2.3 km inside it, and the band starts the refresh up to 2.36 km earlier. Without the band, in
  CATZOC C or D water the look-ahead read no chart coverage for the last 0.5–1.5 km before each
  handover. The last refresh time is saved in `box.json`.
- The Traficom WFS download, parse, clip and cell write run in the index build worker with the
  build, so the main thread only moves the staged index into place and loads it. With the
  10 km box (one 22 MB page) the server's event loop was blocked for 336–420 ms and 209–277 ms
  per refresh on x86; now the longest block is the 67–83 ms handover.
- Living-chart saves: the accepted soundings are appended to `soundings.ndjson` every minute
  (rewritten with the newest 20 000 when it reaches twice that). The cells are saved every
  10 minutes, and within 10 s of an adjustment being added or moving a 5 cm or 1 cm σ step:
  those sounded since the last save are appended to `cells.ndjson`, one line each, and the file
  is rewritten with the current cells once it would hold more than twice as many lines as the
  larger of its cell count and 1 000, or after cells are dropped. `livechart.json` holds the
  zoom and the adjustments and is rewritten only when they change. Saves run on a timer instead
  of inside the depth-delta callback. Before, `livechart.json` with
  all 20 000 soundings was rewritten every minute: 192 MB/h of SD-card writes and a 20–46 ms
  save in the delta callback; and at anchor every cell ever sounded was rewritten every
  10 minutes. A `livechart.json` that still holds soundings or cells loads, and they move to
  `soundings.ndjson` and `cells.ndjson` at the next save.
- The living chart keeps at most 10 000 cells it may drop: past that, those sounded longest ago
  are dropped until 9 000 remain. A cell is never dropped while it has an adjustment or waits
  for its chart block. A cell that has read 1σ or more shallower than the chart and has not yet
  had 5 samples over 2 passes is capped on its own the same way, so a shoal waiting for its
  second pass is not crowded out by ordinary cells, and a steady error that marks every cell of
  a passage cannot grow them without end. A dropped cell sounded again starts from the chart. `GET /status` counts the dropped cells as
  `livechart.dropped`.
- Living-chart notes are rewritten when the cell's adjusted depth drops a 5 cm step or its σ
  rises a 1 cm step, at most once per cell every 5 minutes (the latest values after that, and
  on stop), and show the depth floored to 5 cm and σ raised to the next cm. Before, every
  change of the adjustment rewrote the note: 6 240 note writes in a 2 h simulated run.
- UKC vector tiles of 1 kB or more are sent gzipped with `Content-Encoding: gzip` when the client
  accepts it, and every tile carries `Vary: Accept-Encoding`; Signal K's compression skips the
  vector-tile type. A 40-tile z14 viewport over the Nauvo cells went from 279 kB to 52 kB, at
  0.19 ms of gzip per tile on a laptop.
- Route checks, repairs, departure windows and `POST /query` run one at a time, with at most four
  waiting and 503 with `Retry-After` beyond that; a request whose client disconnects, or that is
  running when the plugin stops, is abandoned at its next pause. Ten concurrent repairs of a
  100-leg route over the Nauvo cells delayed the event loop by up to 264 ms on a laptop (about
  1 s on a Raspberry Pi 4) and now by at most 28 ms; abandoned requests ran to the end, holding
  the old chart index after a stop.
- Route repair yields to the event loop every 256 cells its search expands, after each
  simplification check and between the corridor pieces of each check, not only between legs. A
  search that exhausts its grid around an enclosed goal blocked the server for 105–109 ms on a
  laptop (about 0.4 s on a Raspberry Pi 4); its longest slice is now 3.4–5.2 ms.
- Route checks split a leg into pieces of max(1 km, 4 × corridor half-width) instead of 1 km,
  and check the great circle separately only where it strays more than max(10 m, r/4) from the
  rhumb line. A 12 km leg at xteLimit 2000 took 129 ms on a laptop and takes 39 ms; four such
  legs 402 → 115 ms. Corridors at the default width are unchanged in number.
- The departure window stops checking a departure at its first failing leg, whose status the
  remaining legs cannot change. On a 100-leg route over the Nauvo cells that fails early,
  9 991 leg checks and 1.9 s became 91 checks and 54 ms on a laptop, with the same steps.
- The departure window reuses a leg's `ok` at any higher water level and its `fail` at any lower
  one, with the same σ, when `probability` is at least 1e-3; below that each level is checked
  directly. A 60-leg route over a 24 h ramp went from 3 793 leg checks and 347 ms to 2 219 and
  212 ms on a laptop, with the same steps.
- The navigation-safety contract schemas in `schemas/navigation-safety/` are licensed under
  Apache-2.0, so other plotters and providers can adopt the contract; the plugin stays EUPL-1.2.
- The request schemas bound `sector` (1..90°), `ttl` (1 s..30 days), `notificationId` (200
  characters), speeds, drafts, `bufferMetres`, `xteLimit` and `probability` as the plugin
  does, so a request that validates is no longer refused for those fields; size budgets are
  listed in `schemas/navigation-safety/README.md`.
- Look-ahead and query tile walks measure distances with `Math.sqrt` instead of `Math.hypot`,
  widen every reach by 1e-12 so a 1-ulp rounding can only add a tile, and reuse one tile
  rectangle and result per walk. On the Nauvo test route at 6 kn the tick median fell from
  2.6 to 1.7 ms and p95 from 7 to 3.9 ms (x86), with the same states, risks and footprints on
  all 2296 ticks.
- A look-ahead footprint stops reading the chart once it finds charted land at P = 1, and is
  read again in full only where the state turns on its coverage. Alarm ticks on the Nauvo route fell from 2.6
  to 2.2 ms median, and a tick after a 2 km GNSS jump from 770 to 270 ms (x86).
- Look-ahead hull rectangles compute each point's ellipsoid scale and each bearing's sine and
  cosine once instead of in six `project()` calls, with the same coordinates: footprint geometry
  0.25 → 0.21 ms per 6 kn tick (x86).
- Beyond the 120 s warn window the look-ahead scores only every k-th step, the most that still
  leaves neighbouring footprints touching (every 3rd at 6 kn, every 20th at 1 kn), and scores the
  skipped steps where one of those footprints is the first to reach P 5 %, P 1 % or a coverage
  gap, so `timeToShoal` and the reason keep the 3 s time. On the Nauvo route at 1 kn a tick
  scores 57 footprints instead of 361, the median fell from 30 to 2.7 ms and the envelope from
  17 to 5 kB (x86); states, risks, clearances, times to shoal, reasons and escape headings were
  the same on every tick at 1 kn, 6 kn and with a 5 NM horizon (90 → 20 ms).
- `GET /envelope` drops outline vertices within 1 cm of the line through their neighbours. With
  a 5 NM horizon (400 footprints) the envelope fell from 19.5 to 3.5 kB median and 21.4 to
  5.6 kB at most, back within the 15 kB budget; at 6 kn from 4.1 to 2.5 kB.
- The escape heading is searched after the tick's deltas are published, so a tick blocks the
  server in two shorter pieces; after a tick over 250 ms the next search is skipped, after a
  search over 250 ms the next one waits 3 s, and the plugin status says so. With a 5 NM horizon
  the longest tick fell from 264 to 185 ms (x86), the search following in up to 27 ms.
- `notifications.navigation.underKeel` is sent at once when its state, the kind of reason or the
  named hazard changes, and while those hold its message with a new countdown at most every 30 s.
  The countdown in the message made it go out every 3 s: on the Nauvo route at 6 kn 365
  notifications in 2296 ticks with 28 state changes, now 77.
- `navigation.underKeel.*` values other than `state` and `envelopeRev` are sent when they change
  and at least every 10 s, and the plugin status only when its text changes. On the Nauvo route
  at 6 kn the values sent fell from 18 733 to 7 063 in 2296 ticks (507 → 203 B per tick), and
  `setPluginStatus` calls from 2297 to 329.
- Below the low speed `navigation.underKeel.envelopeRev` no longer bumps while GPS noise moves
  the drawn envelope less than 5 m and no class or number in it changes. At rest with 1 m of
  position noise it bumped on 599 of 600 ticks, so every Freeboard fetched the envelope and
  redrew its overlay once a second; now 0 (153 with 2 m of white noise).
- The look-ahead buffer k_p · σ_pos stops at 500 m. Beyond that the state is at least `warn`
  with the reason "position uncertainty N m" and the integrity monitor's reasons, and no escape
  heading is searched. After a 2 km GNSS jump in water without land a tick took 0.4 to 3.2 s
  (x86) and could still read `normal`; it now takes 3 to 27 ms and reads `warn`.
- A depth query no longer tests the tiles under a tile that lies wholly within its buffer of
  the footprint or polygon. A 499-vertex `POST /query` polygon of 500 m radius with a 2 km
  buffer took 198 ms, now 48 ms (x86); jagged polygons gain nothing (124 → 128 ms).
- The status widget changes the page only when a value it shows changes. With three Signal K
  values a second and steady readings it made 549 DOM changes and 99 layouts a minute; now
  none.
- The extension pages, scripts and styles under `/plotterext/signalk-underkeel/` carry an ETag
  and are answered 304 when the browser holds them, still with `Cache-Control: no-cache`. A
  Freeboard reload fetched 56.2 kB of them and now 12.7 kB; a first load 57.5 kB and now
  36.3 kB, since the three pages share four scripts.
- `npm test` runs its 1087 tests in about 51 s instead of about 4.5 minutes on a laptop, with
  every property test, the replay and the safety-invariant suites at full depth, also in the
  Signal K registry's sandboxed run. Jest's stock Node environment builds each test file's
  context from a proxy, so every lookup of `Math`, `Number` and typed arrays in the chart and
  engine code went through an interceptor: the replay test took about 70 s for code that runs
  in about 4 s in plain Node, and now takes about 3 s. The tests run in
  `__tests__/helpers/node-realm-environment.js`, the same environment on a plain vm context
  (`vm.constants.DONT_CONTEXTIFY`, Node 22.8 or later; older Node runs the stock one), and
  property tests assert once per run instead of once per element. A test may make at most
  20 000 `expect()` calls, and CI fails `npm run verify` when the test run takes over 120 s
  (`UNDERKEEL_TEST_BUDGET_S`). `jest-environment-node` is a direct dev dependency.

### Fixed

- The chart index is built in a worker thread at start too, as it already was for Traficom
  WFS boxes; meanwhile the engine is `off` with the reason `building chart index`. `start()`
  built it on the main thread, which froze the whole Signal K server for 24 s with two Nauvo
  cells at leaf zoom 20 on x86 (about 1.5 min on a Raspberry Pi 4) on the first start, after a
  cell or format change and when the WFS source was toggled. A saved index over 1 MB is read
  and inflated off the event loop too (`off` with `loading chart index`): 3.3 M nodes blocked
  `start()` for 2.2 s, now 6 ms and at most 50 ms per event-loop turn.
- A saved chart index whose files cannot be read or parsed is rebuilt from the configured
  cells at start, with the read error in the index reason. An index left empty by a power cut
  during a save kept the engine `off` with "chart index failed: Unexpected end of JSON input"
  on every later start until **Rebuild index at start** was set. Index files and their
  directories are now fsynced before and after the rename that commits them.
- The index build worker runs with a heap limit of a quarter of the RAM (256 MB to 2 GB);
  its root threads, on machines with 2 GiB or more, share a second limit of the same size.
  An oversized build fails with "index build stopped at the N MB worker heap limit" in the
  WFS status and the previous index stays in use; before, it could grow until the kernel ended
  the Signal K server on a 1 GB Pi 3 or Cerbo GX. A worker that exits without a result now
  fails the build instead of leaving the WFS refresh busy for good.
- `acks.json` and `livechart.json` are flushed to the disk before the rename that replaces
  them, and their directory after it. Without the fsync a power cut could leave an empty
  `livechart.json` on filesystems that do not flush on rename, and the plugin then started
  without its confirmed shoals.
- Route-check corridors contain every point within the corridor half-width of the leg. They
  were drawn with a spherical bearing in the ellipsoid's tangent plane and missed points at the
  edge by up to 0.3 % of the width (0.12 m at the default ±40 m at the equator); they are now
  drawn on the ellipsoid's bearing and 1/256 wider. Over the Nauvo cells 1 of 609 legs at the
  default width went from `marginal` to `fail` (a 0 m depth area now in reach).
- `POST /query` is also refused when the polygon's vertices times its box widened by the buffer
  exceed 150 km². A 499-vertex ring with a 2 km buffer fitted the 25 km² limit and blocked the
  server for 0.47 s on a laptop (about 2 s on a Raspberry Pi 4); within both limits the slowest
  query measured over the Nauvo cells took 16 ms.
- An index build stopped mid-write, by an abort or a crash, no longer leaves its half-written
  staging directory beside the chart index for good: an aborted WFS build removes its own once
  the worker has exited, and loading an index removes any staging directory left by a
  process that has exited.
- Route check: long legs are checked along the rhumb line as the chart draws it, and along
  the great circle where that strays more than 10 m from it. Pieces were stepped on a fixed
  flat-earth bearing, which drifted 75 m off the drawn line on a 78 km leg at 60° N and left a
  12.9 km last piece on a 485 km leg.
- The look-ahead, route check, route repair and `POST /query` count each index tile within
  their buffer plus k·σP of that tile's assessed survey (k = k_p for the look-ahead, 2 for the
  rest, at most 1 km), since depth areas and lines are not widened when the index is built;
  unassessed and not-for-navigation water adds none and stays `unverified`. A drying area 60 m
  off a leg or a footprint in CATZOC B or C water returned `ok` or `normal` with P = 0, and a
  poor survey anywhere in reach no longer widens the buffer for a well-surveyed rock. A leaf
  only partly in an assessed survey, at a coverage edge or between a B and a U zone, keeps the
  reach of its assessed part.
- UKC tiles draw each cell at least as bad as any cell within 2·σP of its assessed survey, the
  reach a route check counts: water 60 m from a drying area in CATZOC B or C water was drawn
  `clear` while a route check there failed.
- `GET /envelope` and own soundings keep longitudes in [-180, 180]: near the antimeridian the
  look-ahead track and segments ran past 180° and are now cut there into features with the same
  properties (RFC 7946), and a transducer lever arm across 180° stored 180.00004° E, which the
  living chart counted in the cell west of 180° instead of the one east of it.
- Route legs take the water level at their own ends: with FMI, a leg more than 30 km from the
  forecast point gets the fallback level (chart datum, or the last level when lower) and is
  never `ok`, instead of taking the level forecast at the vessel.
- Departure window: each leg takes the lowest water level until one step after it is sailed,
  so a coarse step no longer reports a window across a low water it did not sample (a 12 h
  step over a semidiurnal tide returned a 24 h window in which a +6 h departure failed).
- Route repair checks each leg at the time the detours before it bring the boat there, and
  returns the whole repaired route re-checked as `route`. A detour delays the later legs, which
  were reported with their old status although a falling tide could make them fail.
- Route checks yield to the event loop after each corridor query and are refused above 200 km²
  of corridor (route length × 2 × (xteLimit + planning buffer)); the departure window budgets
  departures × corridor area (1600 km²) instead of departures × length; `POST /query` is refused
  above 25 km² of box and buffer. A 1000-point, 490 km route at xteLimit 2000 blocked the
  server for 2.8 s, and a 500-vertex query with a 2 km buffer for about 1 s.
- A route request's `departure` must be within a year of now; a far-future time such as
  `+275760-09-13T00:00:00.000Z` parsed and then failed with a `RangeError` message.
- `navigation.underKeel.clearance` is published as `null` when the look-ahead reaches land,
  never `-Infinity`. In-process subscribers such as signalk-to-influxdb received the raw
  value and the database refused the write; no published number is now NaN or infinite.
- Two cells meeting at ±180° now cover the index leaves on that edge; read as a shared edge,
  every leaf there was `NO_COVERAGE` and `UNASSESSED`, so any leg or footprint touching 180° was
  `unverified` and a repair across it found no path. A cell ending at 180° with nothing past it
  still leaves a gap. Route repair also takes longitudes the short way round, so its search grid
  across 180° covers the leg instead of the whole world, and `POST /route-check`,
  `/route-repair` and `/departure-window` accept legs across ±180° instead of refusing them.
- Depth queries near the antimeridian also read the tiles at the other end of the world: a
  footprint or position buffer reaching past ±180° used to miss a rock a few hundred metres
  away on the other side, and a footprint drawn wholly past 180° returned no depth and no flag.
- A rock or sounding charted inside a swept area keeps its survey's depth σ. The swept σ of
  0.1 m applied to every tile in the area, so a CATZOC C rock 4 m deep in an 8 m swept fairway
  read P(UKC < 0) = 0.08 % instead of 19 % for a 3 m threshold.
- A footprint on the shared edge of two adjacent cells of one usage band is covered. Each cell's
  `M_COVR` alone held only part of the index tile on the edge, so the tile read `NO_COVERAGE`
  and route legs along every seam came back unverified.
- Position buffers, burn discs and footprint offsets reach their full distance on the WGS84
  ellipsoid. They were sized on a sphere and fell short north–south below about 55° latitude,
  by up to 0.7 % at the equator (a 100 m buffer reached 99.3 m).
- Pontoons, floating docks and hulks (`PONTON`, `FLODOC`, `HULKES`) are read as land, and
  unsurveyed areas (`UNSARE`) as having no depth, so a route leg there is unverified and the
  look-ahead is never normal. `scripts/enc-to-geojson.sh` exports these layers. Before, such an
  area inside a cell's coverage took the depth of any nearby sounding's burn disc; now any
  covered place no depth area reaches has no depth.
- The saved pyramid format is now version 3, with a column for each node's assessed survey σP,
  and a saved index of an older version is rebuilt at start when cells are configured, so an
  index built before the fixes above is not reused.
- A rock, wreck or obstruction without `VALSOU` that covers and uncovers (`WATLEV` 4) or is
  subject to inundation (`WATLEV` 6) counts as land, like `WATLEV` 1 and 2. It was taken as
  0 m at chart datum, deeper than a hazard that dries at low water.
- A cell directory that is a symbolic link is indexed; it was skipped without a word, at start
  and in Traficom WFS rebuilds. Entries in the cells directory named like a cell that are not a
  directory, such as an unexported `.000` file or a dangling link, are named in the index reason
  in `/status`.
- A saved index is rebuilt at start when a cell in the cells directory was added, removed or
  given a new edition or update, with the cells named in the index reason. It was reused until
  **Rebuild index at start** was ticked, so an added cell's rocks were missing from it.
- `M_SDAT` and `M_VDAT` datum areas are read. A cell with an area on another `VERDAT` than its
  `DSID` datum is matched as an unknown datum (σ 0.5 m), listed with `datumAreas` in the
  `/status` datum mapping. Only the `DSID` datum was read, so such a cell's water level could
  be applied on the wrong datum.
- `scripts/enc-to-geojson.sh` exits non-zero when the source is unreadable, GDAL is missing or
  cannot open the source, or the export has no `M_COVR`. Each of these ended in an empty or
  unusable directory with exit status 0.
- Saving the index names its staging and backup directories by process, thread and a random
  suffix. A WFS rebuild in the worker thread and a save on the main thread shared the process
  id, so one save could delete the other's staging directory or its backup of the last index.
- The published package includes `scripts/enc-to-geojson.sh`, which the README and the
  configuration tell users to run; it was left out of `files`.
- The `signalk-tide` source applies `heightNow` only for 5 minutes after the reading; after that
  it takes the lower of `heightNow` and `heightLow` until 6 h past `environment.tide.timeLow`
  (6 h past the reading without it), then falls back. It held `heightNow` for 30 minutes on a
  falling tide and answered `heightLow` for any time past the next low water.
- A water-level fallback uses the source's last level when that is below chart datum, instead
  of chart datum: in the Baltic the level is often negative, and a stale feed lowered P(UKC < 0).
- FMI is refetched once the held forecast is 25 minutes old, and retried each minute until a
  fetch succeeds. With a 30-minute interval the level was a fallback for a few seconds every
  30 minutes, and one failed refetch made it a fallback for a whole interval.
- The lowest water level over a leg's ETA interval is also sampled at every FMI forecast point
  inside it. Samples every 10 minutes from the start could miss a forecast trough by up to
  half a sample step of its slope (−0.375 m for a −0.40 m trough at 30 cm/h).
- A Traficom WFS response or page body that sends nothing for 30 s fails the download with
  that reason in `GET /status`, and the download is retried as after any failure. A stalled
  server left the download busy for good, with no error. A slow link that keeps sending is read
  to the end; a page over 64 MB fails the download.
- A WFS index build aborted by plugin stop no longer overlaps the next build: the next worker
  starts only after the aborted one has exited. Stop still returns at once.
- The WFS build worker only stages its index; the main thread moves it into the index
  directory, and never for an aborted build. A worker still exiting after stop could otherwise
  replace the index the next start had just saved, or move it away while that start read it.
- After the plugin is stopped every REST route answers 503 `plugin not started`. Before,
  `/query`, `/route-check`, `/route-repair`, `/departure-window` and the UKC tiles kept
  answering on the old index at chart datum, so a rock could read `clear` and a route `ok`.
- The notification published when the plugin stops carries `data` with `engineState: "off"`
  and null values, as `schemas/navigation-safety/notification.json` requires.
- Stopping the plugin publishes `navigation.underKeel.waterLevel` and `.envelopeRev` as `null`
  as well; they kept their last values before.
- A mooring-zone load still running from an earlier start no longer writes its zones or
  errors into the current start's status.
- A null or invalid navigation value from one `$source` clears the input only when that
  source set it. With two GNSS receivers, one without a fix sending a null position every
  second kept every tick `unknown` although the other had a good fix.
- A failed chart-index load stays shown as the plugin error in the server's plugin list; the
  first look-ahead tick replaced it with an ordinary status line.
- Acknowledged passages are not honoured while the water level is a fallback, and `POST /acks`
  answers 409 then. A stale tide feed fell back to 0 m, which compared as more water than an
  acknowledgement made at −0.4 m and turned a warn into "acknowledged passage".
- `POST /acks` checks its polygon like `POST /query`: the ring must be closed, have no holes and
  fit in 50 km without crossing ±180°. An unclosed ring lost a vertex, a hole was dropped so
  the acknowledgement covered it, and a ring across ±180° became a band around the world.
- An acknowledgement that cannot be saved answers 500 `could not save acknowledgements` and is
  logged to the server log. `DELETE /acks/:id` threw into express, which answered with an HTML
  stack trace, and `POST /acks` answered 400 with the raw file-system error and its absolute
  path. Other REST failures that are not a bad request body are a generic 500 as well.
- The envelope `rev` starts at the plugin's start time in ms instead of 0, so after a restart
  `GET /envelope?rev=N` no longer answers 304 to a client holding a rev from the earlier run.
- UKC tiles are sent with `Cache-Control: no-cache`, as the Plotter Extensions spec asks for
  tiles that change, so a browser revalidates them when the water level or draft changes.
- Holes in a mooring-zone region are kept: a footprint reaching into a hole, such as water cut
  out around a rock, is outside the zone and its alarm is no longer demoted to alert. Only the
  outer ring was read before.
- The living-chart quality gate drops a sounding whose position was measured more than 2 s
  from the depth. Any fresh position counted before, up to 10 s old: about 30 m at 6 kn on
  76 m cells.
- Living-chart shoals survive a change of leaf zoom: saved adjustments are mapped onto the new
  zoom instead of being dropped, which let the next save overwrite them. A `livechart.json`
  that is unreadable, of another version or partly malformed is renamed to
  `livechart.json.bad-<ms>` and reported instead of being overwritten at the next save.
- The grounding detector no longer treats a repeated, unchanged
  `propulsion.*.transmission.gear` value as a gear change. Servers that publish the gear every
  second vetoed every grounding.
- Hysteresis lowers a held `alarm` or `warn` once P inside that state's window (60 s, 120 s)
  is clear. Risk further ahead held the state and its reason indefinitely, for example after
  the vessel slowed.
- After `unknown` or `off`, a held risk state is lowered by the usual 5 clear ticks; before, the
  first `normal` after the gap was published at once.
- The escape heading no longer recommends holding course when the vessel's own footprint is
  already over shoal water. The footprint at the vessel is common to every heading and is not
  scored; when no heading does better, `escapeHeading` is null.
- Heel no longer trusts one roll sample. A fin keel is lifted only by the least roll of the last
  10 s, and roll above 60° counts as no roll; before, a roll past 90° made a deeper draft
  safer, and a boat rolling on alternate ticks never reached alarm.
- A `table` heel model without a fresh roll applies the table's largest draft change instead of
  its smallest, and takes the largest change over the rolls seen; route checks, which have no
  roll, use the largest change too.
- Look-ahead cost is bounded: the distance is capped at 5 NM and the minimum horizon at 600 s,
  and a tick scores at most 400 footprints, spacing those beyond the warn window wider while
  footprints still touch.
  A 10 NM distance at 0.3 m/s took about 20 000 footprints and 10 s per 1 Hz tick.
- Squat uses the higher of SOG and STW, and is applied when COG is stale; before, it used SOG
  only and was 0 whenever course or speed was stale.
- The look-ahead envelope draws water from an advisory (WFS) source, with unassessed survey
  quality or against a fallback water level as `unverified`, never `clear`, as the README
  states; before, those footprints were green while the state was `alert`.
- Route-check results reach the details panel on a chart host without data overlays, or while
  the host is still loading the overlay style; the runtime stored them only after the overlay
  call, which failed there. A visible route without a result reads "not checked yet" instead of
  "No route on the chart."
- The runtime clears the stored route-check results when it starts. The host keeps extension
  state across sessions, so the panel listed results from an earlier session as current.
- The status widget judges a value by its timestamp. Signal K replays its cached values on
  every subscribe, so after a reconnect a normal state from a stalled plugin showed green for
  up to 10 s. While stale, the widget shows no clearance or time to shoal under Unknown.
- The look-ahead overlay is withdrawn when the plugin goes quiet: after 10 s without an
  `envelopeRev` delta, when the state is `off` or `unknown`, and when the envelope fetch fails.
  Without a Signal K stream the runtime polls `/envelope` every 3 s; it fetched it once before.
- Route checks are re-run every 60 s and after a plugin restart, not only after a route edit,
  so an ok leg no longer stays ok after the tide falls, the draft changes or the water-level
  source falls back. The panel shows the age of each result and reads "out of date" past 3 min.
- The runtime refreshes the UKC tiles when the water level moves over 1 cm, the applied
  water-level source or its degraded reason changes, the state enters or leaves `off` or
  `unknown`, and after a plugin restart. Tiles stayed classed for the conditions at fetch time.
- The details panel shows Unknown when `/status` does not answer within 8 s or no answer has
  arrived for 20 s. A request that hung left the chip on its last state, such as Normal.
- The details panel names the water-level source the engine applies and the reason it is
  degraded, such as an FMI fallback, instead of the configured source.
- "Check routes again" is hidden on a chart host without `events.publish`, `routes` or
  `background.iframe`, where pressing it did nothing.
- The background runtime writes route-check results to host state in a compact form (per leg
  only index, status, minimum UKC and P), once per re-check of all routes instead of once per
  route. Freeboard keeps that state in localStorage: one 30-leg route wrote 17.6 kB a minute
  and three routes 158 kB; one route now writes 1.9 kB.
- A route check from the background runtime times out after 30 s and reads "not checked",
  and a route is checked once at a time: a re-check asked for meanwhile runs after it. A hung
  reply had no timeout, and each re-check opened another connection beside it.
- The runtime checks the visible routes one after another and, when the server answers 503
  busy with `Retry-After`, checks again after it (at most five times). With six routes it
  sent six checks at once, and those the server queue refused showed "busy" as the result.
- The details panel and the runtime poll `GET /status?summary`, which leaves out the cell
  catalogue and datum mappings.
- The extension pages fetch nothing while Freeboard is in a hidden tab or minimised window.
  On return the runtime withdraws the look-ahead envelope until a current one arrives and
  asks for tile changes and route checks at once; the widget reads Unknown if its data aged
  out meanwhile, even when its timer fired late. With the panel open they made 139 requests
  in 65 s hidden.
- UKC tiles follow the wave allowance and the water level also without a Signal K stream: the
  runtime asks the new `GET /tiles/ukc/changes` which tiles changed class, every 15 s and
  after each 1 cm water-level move. A wave height change left tiles drawn for calmer water,
  and without a stream the tiles never followed the tide. Freeboard now fetches only the tiles
  whose classes changed: 2 tile fetches a minute instead of 108 with the tide rising 2 mm/s.
  When that list does not answer, every tile is fetched again on a 1 cm fall or a 10 cm rise.
- A UKC tile beside a coarse index leaf, such as an unsplit z10 leaf next to a shoal, no longer
  allocates a grid the size of that leaf. The tile route took about 300 MB and 150 ms per tile
  at z18 and 4.3 GB at z20, and failed to allocate from z21. Its edge test now holds only the
  slots within chart reach of the tile, at most 1024 slots past each edge: the z18 tile takes
  6 ms, and tiles are drawn as before.
- UKC tiles and `POST /query` take the water level valid where they are, not the vessel's. FMI's
  forecast holds within 30 km of the point it was fetched for: a tile with every corner within
  that reach is drawn at the forecast, and any other tile at the lower of the forecast and the
  chart-datum fallback, marked degraded and with nothing `clear`. A query takes the same test
  over its polygon's box widened by its buffer, so an area the reach cuts between two vertices,
  or reaches only through the buffer, counts too, and beyond the reach it reports
  `waterLevelDegraded` and is never `clear`. The degraded reason there, as on a route leg, says
  the position is more than 30 km from where the forecast was fetched; it had said FMI held no
  value for the time. A cursor readout off Vaasa took the surge forecast
  for Kemi, +0.62 m, as measured, and wherever the index reached more than 30 km from the
  forecast point the tiles there could read `clear` over water that may not be there. The tile
  change list re-sends only the tiles that a new forecast point moves across the 30 km edge.
  The look-ahead, notifications and `navigation.underKeel.waterLevel` keep the level at the
  vessel.
- `GET /tiles/ukc/changes` lists the served tiles within chart reach of an index block that was
  read in or dropped after the tile was drawn. A tile drawn from a block's coarse stand-ins
  before the block loaded stayed on the plotter until the threshold left its range or the page
  was reloaded. A small block a tile's own drawing reads on the spot no longer lists that tile
  and its neighbours at the next poll, and the tile cache keeps that tile's cells instead of
  walking it again at the next request.
- Position integrity no longer stays failed in a current. Starting underway in a stream, or
  crossing into one, of about 0.6 m/s or more froze the current estimate: σ_pos grew to
  kilometres within the hour, and the look-ahead was held at `warn` with no escape heading
  although GNSS was right. The current is learned during a divergence too, and the warning
  clears once it is learned, in about 2 minutes for 1 m/s. A position jump stays flagged as
  before. A difference above 3 m/s (`maxCurrent`) is never taken as a current, and a failed run
  clears only once both the low-passed and the latest difference are within that bound.
- A route leg whose ETA interval runs past the forecast, or whose far end lies beyond the
  forecast's 30 km reach, no longer drops a lower forecast level. With FMI fetched at −0.10 m and forecasting −0.60 m,
  such a leg was checked at −0.10 m. The leg is still degraded, `unverified` at best, but at the
  lowest level found over its interval and ends.
- With no water-level source (`none`, the default), a chart whose sounding datum is not a
  low-water datum gets a degraded level instead of chart datum taken as measured. This covers
  the Finnish mean-water ENCs (VERDAT 3, 19 and 26), where the Baltic is often 0.3–0.8 m below
  chart datum and a 1.8 m draft over a charted 2.6 m read `normal` and `ok`, as well as
  high-water and local datums. On such charts the look-ahead is at best `alert`, route legs,
  queries and tiles are at best `unverified`, and acknowledged passages and own soundings are
  not used until a source is configured. The reason names the datums and the source to set, for
  example "no water-level source, and chart datum is not low water (VERDAT 3, VERDAT 26); set
  Water level source to fmi in Finnish waters, or to signalk-tide or manual"; `fmi` is named
  only when one of those datums maps to an FMI series. Charts on low-water datums (LAT, MLLW and
  the like) are unchanged. The setting is titled **Source** under **Water level**, and its
  default stays `none`: no source is chosen automatically.
- A state held by hysteresis no longer republishes the escape heading of the tick that raised
  it. That heading came from a position and course tens to hundreds of metres back and could
  point at the shoal. A held tick publishes its own heading, null when the search found none,
  was skipped or the tick itself reads `normal`.
- With a long look-ahead distance at low speed, the alarm and warn windows are scored at the
  plan step again. With a 5 NM look-ahead at 0.3 m/s the footprints fell at 0 s and 77 s, so a
  rock about 30 s ahead was reported as a warn 77 s ahead and never as an alarm, and at 1–2 kn
  the time to shoal came 23–46 s late; the default 0.3 NM stretched the step to up to 5.4 s
  between 0.5 and 0.9 kn. Only the spacing of the footprints beyond the warn window grows to fit
  the 400-footprint budget.
- Escape headings are scored with the fan's spread, COG ± σ and rate of turn ± σ, as the state
  is. Holding course was scored on one track, so when that track passed a shoal the COG + σ
  track hit, the plotter offered "Dodge to" the course already steered during a `warn` or
  `alarm`. When no heading does better than holding a steady course, `escapeHeading` is null; a
  boat turning faster than the fan's rate-of-turn σ gets its current heading instead, since
  stopping the turn is then the way out. The search now scores more headings where holding
  course ended it at once: the look-ahead benchmark's p95
  with the escape fan rose from about 46 ms to 74–105 ms under Jest, the median unchanged.
- Look-ahead footprints are placed from now, not from the position fix. A fix up to 10 s old
  (`staleAfter`) is accepted, and every footprint, the time to shoal and the alarm and warn
  windows lagged by SOG × its age: with a fix 5 s old at 8 m/s a rock under the bow read as
  ahead. Escape turns start from now as well. The first footprint also covers the hull from the
  fix to now: the age counts any skew between the GNSS clock and the server's, so the boat may
  still be at the fix, and with a server clock 8 s ahead at 8 m/s a rock just ahead of the bow
  was never scored.
- An acknowledged passage or mooring zone no longer turns into `alert` a `warn` or `alarm` on a
  tick whose position uncertainty outgrew the 500 m buffer, whether the chart or the capped
  buffer raised it, also when hysteresis holds a state with the chart's reason: an
  acknowledgement covers an uncertain chart, not an untrusted position.
- Route repair no longer gives up on legs it can repair. On a 30 km leg the search cells are
  500 m, and a shoal a few hundred metres from a waypoint, outside its corridor, blocked the
  end's cell and gave "no passable path in the search window"; the start and goal cells are now
  scored at the leg's own ends with the corridor alone. Lines out of the start cell and into the
  goal cell are checked as corridors from the waypoints themselves, over 1.5 cells: a rock
  150–400 m from a long leg's waypoint, inside its 500 m cell, made every repair fail with "the
  path found does not pass the corridor check" although a small detour passed. Simplification
  checks each chord at the time the boat reaches it: on a falling tide a chord could pass at the
  leg's start time and fail at its own, and the repair was refused with the same reason. The
  search grid takes the lowest water level until the boat could have sailed the grid's width
  plus its height, not only over the straight leg's own times, so on a falling tide it no longer
  plans over a bank that the final check, reading the detour's later pieces, finds too shallow.
- Route repair has a work limit per leg and per request, counted rather than timed, so a request
  gives the same answer on any machine. The unit is a chart tile a depth query examines, plus 32
  per query and one per 5 line-of-sight samples. A leg may do 600 000 units: its search stops at
  80 % of them and the leg gets no waypoints and the reason "the repair search reached the work
  limit for one leg; add a waypoint near [lon, lat] (lon, lat) to split the leg, or use a
  smaller xteLimit". The final check of the path counts too. Once a request's repairs have done
  1 800 000 units, later legs are listed as not searched. Nothing bounded a repair but its grid:
  a 47 km leg at ±2 km over 135 000 near-threshold soundings took 2.2–3.4 s on a laptop, over
  the 1.5 s Raspberry Pi 4 budget, while holding the single request slot. Repair grid cells are
  now at least half the corridor half-width, so a 10 km leg at ±2 km no longer reads the same
  water many times (2.5 s on a laptop with 167 m cells), and simplification no longer re-checks
  the failing leg itself.
- Mooring zones suppress look-ahead warnings also when neither heading nor COG is fresh, as at a
  berth, where every tick was published as `warn` or `alarm` with sound. Acknowledged passages
  still need a heading.
- A mooring-zone region whose ring is not closed is reported and not loaded. Its last vertex was
  dropped as if it repeated the first, which could enlarge the zone and demote warnings outside
  it to `alert`.
- After a slow tick the next escape search is skipped and the heading cleared; after a slow
  search the heading it found is kept and the next search waits the full 3 s. A search always
  slower than 250 ms ran every 2 s, and later had its heading cleared a tick after finding it, so
  the plotter showed the escape heading for 1 s in every 4; the plugin status now says the
  searches are slow until a fast one runs. A slow search just before the danger passed no
  longer holds back the first search when it returns.
- `notifications.navigation.positionIntegrity` is sent at once when its state or kind of reason
  changes, and at most every 30 s while only its divergence or HDOP numbers drift. A lasting
  warning went out again, with sound, about once a second.
- `POST /acks` answers 415 unless the `Content-Type` is `application/json` or another `+json`
  type, and reads a `+json` body such as `application/geo+json` itself. Signal K parses only
  `application/json` and leaves `{}` for any other body, so a form, a `text/plain` body, a
  request without the header or `{polygon, ttl: 600}` sent as geo+json stored a default
  acknowledgement over the current footprints with no expiry.
- `acks.json` keeps only unexpired acknowledgements: expired ones are dropped at the next add or
  delete. `POST /acks` answers 409 once 100 unexpired acknowledgements exist, and refuses a
  polygon of more than 64 vertices. Every `warn` and `alarm` tick tests the footprint against
  each acknowledgement, and a client posting in a loop could grow the file and that cost without
  end.
- Server file paths are kept out of what any client can read. `GET /status` no longer reports
  `index.dir`, and its reasons (`index.reason`, `engine.reason`, `wfs.lastError`,
  `chartBox.lastError`), the 5xx replies of the REST routes and UKC tiles, and every
  notification message pass through one sanitizer: it shows a POSIX, Windows (`C:\`, `C:/`) or
  UNC path as `<path>`, keeps URLs, numbers and an S-57 cell file's name (`<path>/US5MA22M.000`),
  and turns the text after `failed:` into `failed (see the server log)`. A path holding a space
  or an apostrophe (`/home/O'Reilly/…`), quoted or not, is hidden whole. With no index,
  "UKC monitoring off: no cells in /srv/charts" went out on
  `notifications.navigation.underKeel` as written, and the 503 of `/query` and the route
  requests repeated the index reason, such as a `scandir` error naming the charts mount. Why a
  saved index could not be read is still reported, with its paths hidden. The plugin status and
  the server log keep the full text.
- An extension page request that the file system refuses, such as a name over 255 characters
  (`ENAMETOOLONG`), a URL containing `%00`, or a page file that cannot be read, goes on to the
  next handler like any unknown path. It reached Express's error handler, which answered 500
  with a stack trace naming the install path outside production, on a route that needs no
  login.
- Route-check legs from a result older than 3 minutes are drawn `unverified` on the chart, as
  the panel's "out of date" badge says. After a tablet slept through a falling tide its legs
  stayed green from the old water level, and while `route.list` failed they stayed green for
  good. A route hidden while its check runs no longer comes back on the chart, and results for
  routes the host no longer lists are dropped.
- The background runtime still starts the look-ahead overlay when a host state write, such as
  one over the storage quota, or a subscription fails at load; such a failure ended it for the
  session. A failed Signal K stream subscription falls back to polling `/envelope` every 3 s.
- On an index read block by block, the living chart reads a cell's chart prior only from a
  loaded block. Priors read at start, at each rebind and at a cell's first sounding came from
  the blocks' stand-ins, metres too shallow or uncharted, which hid or missed discrepancies: a
  cell charted 18.2 m was rebased onto 5.4 m, and 12 m soundings there raised nothing. A cell
  whose block is not loaded is settled in the background once the block loads and is judged
  again; `GET /status` counts such cells as `livechart.unsettled`. Restored cells compute no
  chart prior during plugin start: saved adjustments apply at once, and every cell waits for the
  settler, which judges it against the current chart in slices of 1 000 from the next turn of
  the event loop. A long history blocked a Raspberry Pi 4 for seconds at start.
- `GET /livechart/discrepancies` returns `charted: null`, and the note reads "(not charted)",
  for a discrepancy cell the index in use gives no depth. The note read "charted NaN m". A cell
  whose chart block is not read yet is marked `pending: true` instead, and its note waits until
  the chart is read: a note written by a stop or a save in that state read "(not charted)" and
  stayed so. After a start each note is rewritten once its cell has been judged against the
  current chart.
- Until a living-chart cell is judged against the chart after a start or an index swap, its
  adjustment names no ENC cell. It carried the old catalogue's cell number, so `/query` results
  and explanation terms could name the wrong cell, edition and update.
- A rewrite of `soundings.ndjson` with no soundings, as after a log of only malformed lines was
  set aside, wrote a lone newline. At the next start it read back as a malformed line, and the
  log was set aside again.
- Soundings in a `livechart.json` from an older version stay in it until `soundings.ndjson`
  holds them. A failed log write followed by a state save lost them.
- A cell's file stamp covers the updates GDAL applies and is taken just before GDAL reads the
  cell. For a linked `.000` the updates beside the link's target and named after it were left
  out, so a saved index stayed in use without an update installed there, and an update added
  during a build was recorded as applied although it had not been read.
- The Traficom WFS cell is flushed to disk before it replaces the previous one, and the previous
  cell is kept when the swap fails. A power cut just after a refresh could leave an empty layer
  file, and a failed rename left no cell at all.
- After a power cut between the two renames of an index save, the box index the start recovers
  is no longer rebuilt at the berth right after it is handed over: the box service looked for
  the saved box before the start had moved the index back.

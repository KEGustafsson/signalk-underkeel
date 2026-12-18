# RFC: navigational warnings on a route check

Status: decided for the first version: a warning is listed beside a leg and never changes its
status. The question of a status that a warning makes worse stays open (below).

## Motivation

A route that clears every charted depth can still cross a buoy reported missing, a wreck not yet
charted, a firing area or a cable-laying ship. Those are in the navigational warnings, not the
chart. signalk-navwarnings reads them from the national warning services and NAVTEX text and
serves them to other plugins in the same server. A route check that names the warnings in force
over each leg while the boat is on it lets the user read them before the passage.

## Where the warnings come from

signalk-navwarnings publishes its warnings service, version 1, in the server's process while it
runs. signalk-underkeel looks it up for each check and uses only that version; the part of the
contract it reads is `NavWarningsServiceV1` in `src/nav-warnings.ts`. Nothing is imported from
that plugin, and neither plugin needs the other installed.

For each leg the check asks the service for an area and a time window:

- The area is one polygon, the convex hull of the corridor rectangles the depth check reads for
  that leg (its rhumb line's and, where they part, its great circle's). The hull holds every
  rectangle, so the service lists every warning a rectangle meets, and perhaps a few more
  near the leg, never fewer. Across ±180° the hull is taken on the leg's start side and put
  back in range.
- The window runs from the leg's arrival time at its start to that at its end.

The service lists the warnings in force whose shape meets the area during that time. It also
lists the warnings whose position it does not know in full when a source that reports one
serves water the area reaches. Such a warning may lie anywhere in those waters.

The queries run on the server's thread, after the depth check, and yield between legs as the
depth check does, so a long route does not hold the server. The service is in the same process
and answers synchronously, so a query already running cannot be cut short, and the worker that
runs the depth check does not run it. The check therefore bounds its own share: once its
queries have used up their time budget (`QUERY_BUDGET_MS` in `src/nav-warnings.ts`) it asks no
further leg and reports the warnings not checked, with the reason. A slow service then holds the
server for at most one query past the budget, and a route whose last query ends past it keeps
its warnings, since every leg was asked. How long one query takes is signalk-navwarnings' to
keep short.

## Response

The route check's response lists the warnings for the whole route, and each leg names the keys of
the warnings met on it. `routeWarnings` in `schemas/navigation-safety/defs.json` defines the
fields.

- **Checked:** the warnings hold each warning once, in the order the legs meet them, in its own
  words: authority, identifier, kind, hazard, text by language, validity, whether it is located,
  how its shapes were got (`source` as the service gave them, `parsed` from its text, `unknown`
  when the service names another way) and the link to read it at each source.
  The sources are the warning sources whose service area meets the route, with their state
  (`current`, `stale`, `failing` or `off`) and the reason when not current. A source one leg
  reports current and a later leg reports otherwise is listed with the later state, so a source
  that failed during the check is not shown as current. The service's notice
  says the warnings do not replace the official broadcast. A reason says when no source serving
  the route's waters is current.
- **Not checked:** a reason only, when signalk-navwarnings is not running, a query failed or its
  answer could not be read: a warning or source without its identity, or a time not written as
  the response writes one. The reason is underkeel's own: what the service throws is not passed
  to the client, as it may say more than a client of the server should read. The legs then name
  no warnings.

An empty list of warnings with current sources means the sources list none over the route at
those times. It does not mean the water is clear: a warning may be broadcast before a source
publishes it, and a source may not cover every hazard.

## Decision: a warning does not change a leg's status

A leg's status (`ok`, `marginal`, `fail`, `unverified`) is the depth check's answer: P(UKC < 0)
in the corridor and whether the corridor was checked. A warning is listed beside it and leaves
it as it is, for these reasons:

- **Different questions.** A missing buoy, a firing exercise and a light out of order are not a
  depth risk, and a status scored from both would no longer say which one it is.
- **Parsed shapes can be wrong.** Many warnings are located from their text. A status that a
  misread position turned `fail` would send the user away from water that is fine.
- **Never safer.** Listing leaves no path by which a warning makes a status safer. The
  invariants on `unverified` (AGENTS.md 3 and 4) are untouched.

The route planner, which chooses between routes, is where a warning area can cost a leg
(signalk-route-planner); the check names the warnings so the user and that planner can see them.

## Open question

Should a located warning of certain kinds (a wreck, an obstruction, a reported shoal) whose
area the corridor crosses make a leg's status at least `marginal`? That would need the kinds
agreed with signalk-navwarnings, a way to say why in the leg's explanation, and a test that it
never makes a status safer. Until then the user reads the listed warnings.

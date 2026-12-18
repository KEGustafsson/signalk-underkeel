import { maxOf, minOf } from "./foundation/arrays";
import type { LonLat } from "./foundation/geo";
import { legCorridors } from "./engine/route-check";
import type { LegResult, RouteCheckResult } from "./engine/route-check";

/**
 * Navigational warnings on a route check (plan §4.11, docs/rfcs/navigational-warnings.md).
 * signalk-navwarnings, when it runs in this server, publishes its warnings service v1 under
 * `globalThis[Symbol.for("signalk-navwarnings.warnings")]`. Each leg's corridor is asked for
 * the warnings in force while the boat is on that leg. The warnings are listed beside the leg;
 * they never change its status, and a check without them says why.
 */

export const NAV_WARNINGS_SERVICE = Symbol.for("signalk-navwarnings.warnings");

/** The plugin the warnings come from, named where they could not be checked. */
const PROVIDER = "signalk-navwarnings";

interface ServicePolygon {
  type: "Polygon";
  coordinates: LonLat[][];
}

/** The part of signalk-navwarnings' warnings service v1 used here. */
export interface NavWarningsServiceV1 {
  version: 1;
  /** Throws `TypeError` on an area or window it cannot read, `Error` once stopped. */
  query(area: ServicePolygon, from: Date, to: Date): unknown;
}

/** The warnings service, while signalk-navwarnings runs in this server and serves version 1. */
export function navWarningsService(scope: object = globalThis): NavWarningsServiceV1 | undefined {
  const api = (scope as Record<symbol, unknown>)[NAV_WARNINGS_SERVICE];
  if (typeof api !== "object" || api === null) {
    return undefined;
  }
  const a = api as Partial<NavWarningsServiceV1>;
  return a.version === 1 && typeof a.query === "function" ? (a as NavWarningsServiceV1) : undefined;
}

/** A source of warnings whose service area meets the route, as the service reports it. */
export interface WarningSource {
  sourceId: string;
  name: string;
  /** `current`, `stale`, `failing` or `off`, as signalk-navwarnings says. */
  state: string;
  reason?: string;
  lastCompleteRead?: string;
}

/** Where one source has the warning, to read it there. */
export interface WarningReportRef {
  sourceId: string;
  link: string;
  attribution: string;
}

/** A warning met on the route, with the words and provenance it came with. */
export interface RouteWarning {
  key: string;
  authority: string;
  identifier: string;
  kind: string;
  hazard?: string;
  hazardDetail?: string;
  /** The warning's own text by language. */
  text: Record<string, string>;
  validFrom?: string;
  validUntil?: string;
  /**
   * False when the warning gives no position, or not all of it: it is listed because a
   * source serving the leg's waters reports it, and may lie anywhere those waters reach.
   */
  located: boolean;
  unlocatedReason?: string;
  /** How each of its shapes was got: `source` as the service gave it, `parsed` from its text. */
  provenance: string[];
  reports: WarningReportRef[];
}

export type RouteWarnings =
  | {
      checked: true;
      /** Every warning a leg lists, by its key. */
      warnings: RouteWarning[];
      /** The sources whose service area meets the route, current or not. */
      sources: WarningSource[];
      notice: string;
      /** Set when no source serving the route's waters is current. */
      reason?: string;
    }
  | { checked: false; reason: string };

export type LegWithWarnings = LegResult & {
  /** Keys of the warnings in force over the leg's corridor while the boat is on it. */
  navWarnings?: string[];
};

export type CheckWithWarnings = Omit<RouteCheckResult, "legs"> & {
  legs: LegWithWarnings[];
  navWarnings: RouteWarnings;
};

type Box = [number, number, number, number];

function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

function cross(o: LonLat, a: LonLat, b: LonLat): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

/** The convex hull of `points`, counter-clockwise (Andrew's monotone chain). */
function hull(points: LonLat[]): LonLat[] {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: LonLat[]): LonLat[] => {
    const out: LonLat[] = [];
    for (const q of list) {
      while (out.length >= 2 && cross(out[out.length - 2]!, out[out.length - 1]!, q) <= 0) {
        out.pop();
      }
      out.push(q);
    }
    out.pop();
    return out;
  };
  return [...half(p), ...half([...p].reverse())];
}

/**
 * One polygon holding every ring the leg's check reads, its rhumb line's and its great
 * circle's: the hull of their corners, taken on `a`'s side of ±180° and put back in range, so
 * the service lists every warning a ring meets and maybe more, never fewer.
 */
export function legArea(a: LonLat, b: LonLat, halfWidth: number): ServicePolygon {
  const corners = legCorridors(a, b, halfWidth)
    .flat()
    .map((q): LonLat => [a[0] + wrapLon(q[0] - a[0]), Math.max(-90, Math.min(90, q[1]))]);
  const ring = hull(corners).map((q): LonLat => [wrapLon(q[0]), q[1]]);
  const first = ring[0];
  return { type: "Polygon", coordinates: [first ? [...ring, first] : ring] };
}

/** The leg's area's box, in degrees; west above east crosses ±180°. */
function boxOf(area: ServicePolygon, a: LonLat): Box {
  const ring = area.coordinates[0] ?? [];
  const lons = ring.map((q) => a[0] + wrapLon(q[0] - a[0]));
  const lats = ring.map((q) => q[1]);
  return [wrapLon(minOf(lons)), minOf(lats), wrapLon(maxOf(lons)), maxOf(lats)];
}

function lonSpans(box: Box): [number, number][] {
  return box[0] <= box[2]
    ? [[box[0], box[2]]]
    : [
        [box[0], 180],
        [-180, box[2]]
      ];
}

function boxesMeet(a: Box, b: Box): boolean {
  if (a[1] > b[3] || b[1] > a[3]) {
    return false;
  }
  return lonSpans(a).some(([w, e]) => lonSpans(b).some(([w2, e2]) => w <= e2 && w2 <= e));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function texts(v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [lang, t] of Object.entries(isRecord(v) ? v : {})) {
    if (typeof t === "string") {
      out[lang] = t;
    }
  }
  return out;
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, string>);
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** An answer this module cannot read; its message is written here, never by the service. */
class UnreadableAnswer extends Error {}

function unreadable(what: string): UnreadableAnswer {
  return new UnreadableAnswer(`${PROVIDER} answered with ${what}`);
}

/** `v` when it is absent or a time as the response writes one; a wrong time is not passed on. */
function time(v: unknown, what: string): string | undefined {
  if (v === undefined || (typeof v === "string" && ISO_TIME.test(v))) {
    return v;
  }
  throw unreadable(`${what} that is not a time`);
}

/** A shape's provenance the response can name; any other is `unknown`, not a reason to drop it. */
function provenanceOf(g: Record<string, unknown>): string {
  const p = str(g.provenance);
  return p === "source" || p === "parsed" ? p : "unknown";
}

function reportRef(r: unknown, key: string): WarningReportRef {
  if (!isRecord(r) || typeof r.sourceId !== "string") {
    throw unreadable(`a report of ${key} that names no source`);
  }
  return {
    sourceId: r.sourceId,
    link: str(isRecord(r.observation) ? r.observation.link : undefined) ?? "",
    attribution: str(r.attribution) ?? ""
  };
}

/**
 * The warning as listed here. Throws on a warning without its key, authority or identifier, or
 * with a time or report it cannot read, so the answer is not checked rather than misread.
 */
export function routeWarning(v: unknown): RouteWarning {
  const [key, authority, identifier] = isRecord(v) ? [v.key, v.authority, v.identifier] : [];
  if (
    !isRecord(v) ||
    typeof key !== "string" ||
    typeof authority !== "string" ||
    typeof identifier !== "string"
  ) {
    throw unreadable("a warning that has no key, authority or identifier");
  }
  const geometry = list(v.geometry).filter(isRecord);
  const unlocatedReason = str(v.unlocatedReason);
  return {
    key,
    authority,
    identifier,
    kind: str(v.kind) ?? "other",
    ...optional("hazard", str(v.hazard)),
    ...optional("hazardDetail", str(v.hazardDetail)),
    text: texts(v.text),
    ...optional("validFrom", time(v.validFrom, `${key}'s validFrom`)),
    ...optional("validUntil", time(v.validUntil, `${key}'s validUntil`)),
    located: geometry.length > 0 && unlocatedReason === undefined,
    ...optional("unlocatedReason", unlocatedReason),
    provenance: [...new Set(geometry.map(provenanceOf))],
    reports: list(v.reports).map((r) => reportRef(r, key))
  };
}

/** A source as listed; one without its id or state would hide whether it is current. */
function warningSource(v: unknown): WarningSource {
  if (!isRecord(v) || typeof v.sourceId !== "string" || typeof v.state !== "string") {
    throw unreadable("a source that has no id or state");
  }
  return {
    sourceId: v.sourceId,
    name: str(v.name) ?? v.sourceId,
    state: v.state,
    ...optional("reason", str(v.reason)),
    ...optional("lastCompleteRead", time(v.lastCompleteRead, `${v.sourceId}'s lastCompleteRead`))
  };
}

function serviceBox(v: unknown): Box | undefined {
  const b = list(v);
  return b.length === 4 && b.every((n) => typeof n === "number" && Number.isFinite(n))
    ? (b as Box)
    : undefined;
}

/** What one leg's query gave: its warnings, and the sources serving its waters. */
interface LegAnswer {
  warnings: RouteWarning[];
  sources: WarningSource[];
  notice: string;
}

function readAnswer(answer: unknown, box: Box): LegAnswer {
  if (!isRecord(answer) || !Array.isArray(answer.warnings) || !Array.isArray(answer.coverage)) {
    throw unreadable("no warnings and coverage");
  }
  const sources = answer.coverage
    .map((c) => ({
      source: warningSource(c),
      served: serviceBox(isRecord(c) ? c.serviceArea : undefined)
    }))
    .filter(({ served }) => served === undefined || boxesMeet(served, box))
    .map(({ source }) => source);
  return { warnings: answer.warnings.map(routeWarning), sources, notice: str(answer.notice) ?? "" };
}

/**
 * Why the warnings were not checked. What the service throws is its own and may say more than
 * a client of this server should read, so only this module's reasons are passed on.
 */
function reasonFor(e: unknown): string {
  const why = e instanceof UnreadableAnswer ? e.message : `${PROVIDER} could not answer`;
  return `warnings not checked: ${why}`;
}

const NOT_CURRENT = "no warning source serving these waters is current";

/**
 * The most time one check spends in the service's queries, in milliseconds. A query runs on
 * the server's thread and cannot be cut short; past this no further leg is asked, and the
 * warnings are not checked, so a slow service holds the server for one query more at most.
 * A route whose last query ends past it keeps its warnings, as every leg was asked.
 */
export const QUERY_BUDGET_MS = 2000;

/** A source as the route lists it: one leg reporting it not current outweighs one that does. */
function addSource(sources: Map<string, WarningSource>, s: WarningSource): void {
  const seen = sources.get(s.sourceId);
  if (seen === undefined || (seen.state === "current" && s.state !== "current")) {
    sources.set(s.sourceId, s);
  }
}

function notChecked(result: RouteCheckResult, reason: string): CheckWithWarnings {
  return { ...result, navWarnings: { checked: false, reason } };
}

/** The route's warnings from the answers of its legs, in the order the legs meet them. */
function routeWarnings(answers: LegAnswer[]): RouteWarnings {
  const warnings = new Map<string, RouteWarning>();
  const sources = new Map<string, WarningSource>();
  for (const a of answers) {
    a.warnings.forEach((w) => warnings.has(w.key) || warnings.set(w.key, w));
    a.sources.forEach((s) => addSource(sources, s));
  }
  const served = [...sources.values()];
  return {
    checked: true,
    warnings: [...warnings.values()],
    sources: served,
    notice: answers[0]?.notice ?? "",
    ...(served.some((s) => s.state === "current") ? {} : { reason: NOT_CURRENT })
  };
}

/**
 * `result` with the warnings in force over each leg's corridor while the boat is on it.
 * `pause` runs between legs, so a long route does not hold the server's thread. Without the
 * service, when a query fails or when the queries pass `QUERY_BUDGET_MS` (by `clock`) with a
 * leg still to ask, the result says the warnings were not checked and why; no leg's status
 * changes either way.
 */
export async function withNavWarnings(
  result: RouteCheckResult,
  halfWidth: number,
  service: NavWarningsServiceV1 | undefined,
  pause: () => Promise<void>,
  clock: () => number = () => performance.now()
): Promise<CheckWithWarnings> {
  if (!service) {
    return notChecked(result, `${PROVIDER} is not running in this server`);
  }
  const answers: LegAnswer[] = [];
  let spent = 0;
  for (const leg of result.legs) {
    // An aborted request rejects here and ends the check, as it ends the depth check.
    await pause();
    if (spent >= QUERY_BUDGET_MS) {
      return notChecked(
        result,
        `${PROVIDER} took ${QUERY_BUDGET_MS / 1000} s or more for this route`
      );
    }
    const started = clock();
    try {
      const area = legArea(leg.from, leg.to, halfWidth);
      const answer = service.query(area, new Date(leg.eta.start), new Date(leg.eta.end));
      answers.push(readAnswer(answer, boxOf(area, leg.from)));
    } catch (e) {
      return notChecked(result, reasonFor(e));
    }
    spent += clock() - started;
  }
  return {
    ...result,
    legs: result.legs.map((leg, i) => ({
      ...leg,
      navWarnings: (answers[i]?.warnings ?? []).map((w) => w.key)
    })),
    navWarnings: routeWarnings(answers)
  };
}

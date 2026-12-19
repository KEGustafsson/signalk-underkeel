import { LIMITS } from "./api/route-request";
import { MAX_BOX_KM } from "./box-sizing";
import { LOOKAHEAD_LIMITS } from "./engine/lookahead";
import { WFS_LIMITS } from "./ingest/wfs-fetch";

/**
 * The range of each numeric setting, the one table the configuration schema (`minimum`,
 * `maximum`, `exclusiveMinimum`), `parseConfig` and so the setup page and `POST /settings`
 * read. A saved value outside it is replaced toward caution and named (`Ranged.replaced`).
 */
export interface SettingRange {
  min: number;
  max: number;
  /** The minimum itself is out of range: a draft or length of 0. */
  aboveMin?: boolean;
  /** Read to the nearest whole number, in range or replaced: a zoom level. */
  integer?: boolean;
  /**
   * Which way the setting adds caution: "up" (a larger margin or σ), "down" (a lower risk
   * threshold), "none" where both ways are wrong (a measured position or height).
   */
  caution: "up" | "down" | "none";
}

const MAX_RISK = 1;
const MIN_RISK = 1e-6;

/** By the setting's path in the configuration; an array's items by the array's path. */
export const RANGES = {
  "vessel.draft": { min: 0, max: Infinity, aboveMin: true, caution: "up" },
  "vessel.margin": { min: 0, max: 10, caution: "up" },
  "vessel.length": { min: 0, max: Infinity, aboveMin: true, caution: "up" },
  "vessel.beam": { min: 0, max: Infinity, aboveMin: true, caution: "up" },
  "vessel.airHeight": { min: 0, max: Infinity, aboveMin: true, caution: "up" },
  "vessel.airMargin": { min: 0, max: 10, caution: "up" },
  "vessel.draftSigma": { min: 0, max: 5, caution: "up" },
  "vessel.waveFactor": { min: 0, max: 2, caution: "up" },
  // Spring tides at Saint-Malo or in the Bay of Fundy rise past 10 m above chart datum.
  "waterLevel.height": { min: -20, max: 20, caution: "none" },
  "waterLevel.sigma": { min: 0, max: 5, caution: "up" },
  "waterLevel.updateInterval": { min: 60, max: 1800, caution: "down" },
  "waterLevel.s104Sigma": { min: 0, max: 5, caution: "up" },
  "waterLevel.datums.sigma": { min: 0, max: 2, caution: "up" },
  "lookahead.distance": { min: 0, max: LOOKAHEAD_LIMITS.distance, caution: "up" },
  "lookahead.minHorizon": { min: 0, max: LOOKAHEAD_LIMITS.minHorizon, caution: "up" },
  "lookahead.positionBuffer": { min: 0, max: Infinity, caution: "up" },
  "lookahead.kp": { min: 0, max: 5, caution: "up" },
  "lookahead.sigmaCog": { min: 0, max: 45, caution: "up" },
  "lookahead.sigmaRot": { min: 0, max: 10, caution: "up" },
  // A faster turn assumed makes an escape heading look easier.
  "lookahead.maxTurnRate": { min: 0.1, max: 30, caution: "down" },
  "lookahead.alertRisk": { min: MIN_RISK, max: MAX_RISK, caution: "down" },
  "lookahead.warnRisk": { min: MIN_RISK, max: MAX_RISK, caution: "down" },
  "lookahead.alarmRisk": { min: MIN_RISK, max: MAX_RISK, caution: "down" },
  "lookahead.warnWithin": { min: 0, max: Infinity, caution: "up" },
  "lookahead.alarmWithin": { min: 0, max: Infinity, caution: "up" },
  "lookahead.certainWithin": { min: 0, max: Infinity, caution: "up" },
  "livechart.transducerDepth": { min: 0, max: 10, caution: "none" },
  "livechart.forward": { min: -100, max: 100, caution: "none" },
  "livechart.starboard": { min: -50, max: 50, caution: "none" },
  "wfs.radiusKm": { min: WFS_LIMITS.minRadiusKm, max: WFS_LIMITS.maxRadiusKm, caution: "none" },
  "groundingDetector.decelThreshold": { min: 0.1, max: 50, caution: "down" },
  // A coarser index keeps the shallowest depth of larger tiles: it warns more.
  leafZoom: { min: 14, max: 22, integer: true, caution: "down" },
  // A box reaches farther from the vessel; below the range is not 0, which builds every cell.
  boxRadiusKm: { min: 0, max: MAX_BOX_KM, caution: "up" },
  boxMaxRadiusKm: { min: 0, max: MAX_BOX_KM, caution: "none" },
  "routeCheck.speed": { min: LIMITS.minSpeed, max: LIMITS.maxSpeed, caution: "none" },
  "routeCheck.xteLimit": { min: 0, max: LIMITS.maxXte, caution: "up" },
  "routeCheck.probability": {
    min: LIMITS.minProbability,
    max: LIMITS.maxProbability,
    caution: "down"
  },
  "routeCheck.waveHeight": { min: 0, max: LIMITS.maxWaveHeight, caution: "up" }
} as const satisfies Record<string, SettingRange>;

export type RangedPath = keyof typeof RANGES;

/** Numeric settings with no range: identifiers, not quantities. */
export const UNRANGED: readonly string[] = ["waterLevel.datums.verdat"];

function inRange(v: number, r: SettingRange): boolean {
  return (r.aboveMin ? v > r.min : v >= r.min) && v <= r.max;
}

/**
 * The value a number outside `r` is replaced by: the nearest in range, or the default where
 * that is more cautious (a 5 typed as a risk threshold reads as the preset, not as 1). A value
 * at an exclusive minimum has no nearest: the default stands.
 */
function cautious(v: number, r: SettingRange, fallback: number | undefined): number | undefined {
  const nearest = Math.min(r.max, Math.max(r.min, v));
  if (r.aboveMin && nearest <= r.min) {
    return fallback;
  }
  if (fallback === undefined || r.caution === "none") {
    return nearest;
  }
  return r.caution === "up" ? Math.max(nearest, fallback) : Math.min(nearest, fallback);
}

/** The range in words: "0–10", "above 0". */
export function rangeText(r: SettingRange): string {
  if (r.max === Infinity) {
    return r.aboveMin ? `above ${r.min}` : `at least ${r.min}`;
  }
  return r.aboveMin ? `above ${r.min} and at most ${r.max}` : `${r.min}–${r.max}`;
}

/** The ranged numbers of one raw configuration, each replacement named. */
export class Ranged {
  readonly replaced: string[] = [];

  constructor(private readonly raw: Record<string, unknown>) {}

  /**
   * The number at `path`, `fallback` when unset, replaced toward caution when out of range.
   * `settle` is what the value becomes beside the other settings (a warn level held at or
   * above the alert level); a replacement is named with the value after it, the one used.
   */
  num(path: RangedPath, fallback: number, settle?: (v: number) => number): number;
  num(path: RangedPath, fallback: number | undefined): number | undefined;
  num(
    path: RangedPath,
    fallback: number | undefined,
    settle?: (v: number) => number
  ): number | undefined {
    return this.of(at(this.raw, path), path, fallback, path, settle);
  }

  /** As `num`, for the value `v` of an array item at `where` (`waterLevel.datums[2].sigma`). */
  of(
    v: unknown,
    path: RangedPath,
    fallback: number,
    where: string,
    settle?: (v: number) => number
  ): number;
  of(
    v: unknown,
    path: RangedPath,
    fallback: number | undefined,
    where: string,
    settle?: (v: number) => number
  ): number | undefined;
  of(
    v: unknown,
    path: RangedPath,
    fallback: number | undefined,
    where: string,
    settle: (v: number) => number = (x) => x
  ): number | undefined {
    const r: SettingRange = RANGES[path];
    const final = (x: number | undefined): number | undefined =>
      x === undefined ? undefined : settle(r.integer ? Math.round(x) : x);
    if (v === undefined || v === null || v === "") {
      return final(fallback);
    }
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return this.note(where, JSON.stringify(v), "is not a number", final(fallback));
    }
    if (inRange(v, r)) {
      return final(v);
    }
    return this.note(
      where,
      String(v),
      `is out of range (${rangeText(r)})`,
      final(cautious(v, r, fallback))
    );
  }

  /** Names the replacement of `value` by `used`, the value in use, and returns `used`. */
  private note(
    where: string,
    value: string,
    why: string,
    used: number | undefined
  ): number | undefined {
    const instead = used === undefined ? "left unset" : `${used} used`;
    this.replaced.push(`${where} ${value} ${why}: ${instead}`);
    return used;
  }
}

function at(raw: Record<string, unknown>, path: string): unknown {
  return path
    .split(".")
    .reduce<unknown>(
      (o, k) =>
        typeof o === "object" && o !== null ? (o as Record<string, unknown>)[k] : undefined,
      raw
    );
}

type Json = Record<string, unknown>;

/**
 * `node`, a schema at the setting `path`, with every number field's range from RANGES:
 * through its properties, the branches of its dependencies and an array's items. A number
 * field written without one is caught by its test (`config-schema.test.ts`).
 */
export function withRanges(node: Json, path = ""): Json {
  const out: Json = { ...node };
  const r = (RANGES as Record<string, SettingRange | undefined>)[path];
  if (node.type === "number" && r && !UNRANGED.includes(path)) {
    delete out.minimum;
    delete out.maximum;
    delete out.exclusiveMinimum;
    Object.assign(
      out,
      r.aboveMin ? { exclusiveMinimum: r.min } : { minimum: r.min },
      r.max === Infinity ? {} : { maximum: r.max }
    );
  }
  const join = (key: string): string => (path ? `${path}.${key}` : key);
  if (isJson(node.properties)) {
    out.properties = Object.fromEntries(
      Object.entries(node.properties).map(([k, v]) => [k, isJson(v) ? withRanges(v, join(k)) : v])
    );
  }
  if (isJson(node.items)) {
    out.items = withRanges(node.items, path);
  }
  if (isJson(node.dependencies)) {
    out.dependencies = Object.fromEntries(
      Object.entries(node.dependencies).map(([k, dep]) => [
        k,
        isJson(dep) && Array.isArray(dep.oneOf)
          ? { ...dep, oneOf: dep.oneOf.map((b: unknown) => (isJson(b) ? withRanges(b, path) : b)) }
          : dep
      ])
    );
  }
  return out;
}

const isJson = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

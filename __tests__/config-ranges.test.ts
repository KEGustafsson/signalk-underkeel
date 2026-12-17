import fc from "fast-check";
import { parseConfig, parseConfigNoted } from "../src/config";
import type { RangedPath, SettingRange } from "../src/config-ranges";
import { RANGES, UNRANGED } from "../src/config-ranges";
import { SCHEMA } from "../src/config-schema";
import { patchErrors } from "../src/settings-service";

/** One range table: the schema, parseConfig and POST /settings agree on every numeric setting. */

type Json = Record<string, unknown>;

/** Every number field of `node` with its path, through properties and array items. */
function numberFields(node: Json, path = ""): [string, Json][] {
  const props = (node.properties ?? {}) as Record<string, Json>;
  const items = node.items as Json | undefined;
  return [
    ...(node.type === "number" ? [[path, node] as [string, Json]] : []),
    ...Object.entries(props).flatMap(([k, v]) => numberFields(v, path ? `${path}.${k}` : k)),
    ...(items ? numberFields(items, path) : [])
  ];
}

const paths = Object.keys(RANGES) as RangedPath[];

/**
 * Settings set beside one so that it is read as it is: the risk levels and time windows are
 * ordered against each other (`parseLookahead`), so the others are set out of its way.
 */
const BESIDE: Partial<Record<RangedPath, Json>> = {
  "lookahead.warnRisk": { alertRisk: 1e-6 },
  "lookahead.alarmRisk": { alertRisk: 1e-6, warnRisk: 1e-6 },
  "lookahead.warnWithin": { alarmWithin: 0 },
  "lookahead.certainWithin": { alarmWithin: 1e7 }
};

/** `value` set at `path` in an otherwise empty configuration, with the features it needs on. */
function configWith(path: RangedPath, value: unknown): Json {
  const keys = path.split(".");
  const top = keys[0] as string;
  const on = ["livechart", "wfs", "groundingDetector"].includes(top) ? { enabled: true } : {};
  if (path === "waterLevel.datums.sigma") {
    return { waterLevel: { datums: [{ verdat: 26, series: "mw", sigma: value }] } };
  }
  const out: Json = BESIDE[path] ? { lookahead: { ...BESIDE[path] } } : {};
  let node = out;
  keys.forEach((k, i) => {
    if (i === keys.length - 1) {
      node[k] = value;
    } else {
      node[k] = { ...(node[k] as Json | undefined), ...(i === 0 ? on : {}) };
      node = node[k] as Json;
    }
  });
  return out;
}

/** The value `parseConfig` uses for the setting at `path`, in the setting's own unit. */
function used(path: RangedPath, raw: Json): number | undefined {
  return usedIn(path, parseConfig(raw));
}

/** The value of the setting at `path` in the parsed configuration `c`, in its own unit. */
function usedIn(path: RangedPath, c: ReturnType<typeof parseConfig>): number | undefined {
  const deg = 180 / Math.PI;
  const read: Record<RangedPath, () => number | undefined> = {
    "vessel.draft": () => c.vessel.draft,
    "vessel.margin": () => c.dynamics.margin,
    "vessel.length": () => c.vessel.length,
    "vessel.beam": () => c.vessel.beam,
    "vessel.airHeight": () => c.vessel.airHeight,
    "vessel.airMargin": () => c.dynamics.airMargin,
    "vessel.draftSigma": () => c.dynamics.draftSigma,
    "vessel.waveFactor": () => c.dynamics.waveFactor,
    "waterLevel.height": () => c.waterLevel.height,
    "waterLevel.sigma": () => c.waterLevel.sigma,
    "waterLevel.updateInterval": () => c.waterLevel.updateInterval,
    "waterLevel.s104Sigma": () => c.waterLevel.s104Sigma,
    "waterLevel.datums.sigma": () => c.waterLevel.datums.find((d) => d.verdat === 26)?.sigma,
    "lookahead.distance": () => c.lookahead.distance,
    "lookahead.minHorizon": () => c.lookahead.minHorizon,
    "lookahead.positionBuffer": () => c.lookahead.positionBuffer,
    "lookahead.kp": () => c.lookahead.kp,
    "lookahead.sigmaCog": () => c.lookahead.sigmaCog * deg,
    "lookahead.sigmaRot": () => c.lookahead.sigmaRot * deg,
    "lookahead.maxTurnRate": () => c.lookahead.maxTurnRate * deg,
    "lookahead.alertRisk": () => c.lookahead.thresholds.alert,
    "lookahead.warnRisk": () => c.lookahead.thresholds.warn,
    "lookahead.alarmRisk": () => c.lookahead.thresholds.alarm,
    "lookahead.warnWithin": () => c.lookahead.warnWithin,
    "lookahead.alarmWithin": () => c.lookahead.alarmWithin,
    "lookahead.certainWithin": () => c.lookahead.certainWithin,
    "livechart.transducerDepth": () => c.livechart?.source.transducerDepth,
    "livechart.forward": () => c.livechart?.source.forward,
    "livechart.starboard": () => c.livechart?.source.starboard,
    "wfs.radiusKm": () => c.wfs?.radiusKm,
    "groundingDetector.decelThreshold": () => c.groundingDetector?.decelThreshold,
    leafZoom: () => c.leafZoom,
    boxRadiusKm: () => c.boxRadiusKm,
    boxMaxRadiusKm: () => c.boxMaxRadiusKm,
    "routeCheck.speed": () => c.routeCheck.speed,
    "routeCheck.xteLimit": () => c.routeCheck.xteLimit,
    "routeCheck.probability": () => c.routeCheck.probability,
    "routeCheck.waveHeight": () => c.routeCheck.waveHeight
  };
  return read[path]();
}

const inRange = (v: number, r: SettingRange): boolean =>
  (r.aboveMin ? v > r.min : v >= r.min) && v <= r.max;

describe("setting ranges", () => {
  test("every number field of the schema carries its range from the table, and only those", () => {
    const fields = numberFields(SCHEMA as Json);
    const wrong = fields
      .filter(([p]) => !UNRANGED.includes(p))
      .filter(([p, f]) => {
        const r = (RANGES as Record<string, SettingRange | undefined>)[p];
        return (
          !r ||
          f.minimum !== (r.aboveMin ? undefined : r.min) ||
          f.exclusiveMinimum !== (r.aboveMin ? r.min : undefined) ||
          f.maximum !== (r.max === Infinity ? undefined : r.max)
        );
      })
      .map(([p]) => p);
    expect(wrong).toEqual([]);
    expect(paths.filter((p) => !fields.some(([f]) => f === p))).toEqual([]);
  });

  test("a value out of range is refused by POST /settings, replaced toward caution and named", () => {
    const wrong: unknown[] = [];
    let checked = 0;
    fc.assert(
      fc.property(
        fc.constantFrom(...paths),
        fc.double({ min: -1e6, max: 1e6, noNaN: true }),
        (path, v) => {
          const r: SettingRange = RANGES[path];
          const raw = configWith(path, v);
          const { replaced } = parseConfigNoted(raw);
          const got = used(path, raw);
          const fallback = used(path, configWith(path, undefined));
          const posted = patchErrors(raw, SCHEMA as Json).length > 0;
          if (inRange(v, r)) {
            // In range: kept as saved, no note, accepted.
            // Angles go through radians and back.
            const same = (a: number | undefined, b: number) =>
              a !== undefined && Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b));
            // The table says which settings are whole numbers; a box under 2 km is raised to 2.
            const saved = r.integer ? Math.round(v) : v;
            const kept = path === "boxRadiusKm" && v > 0 && v < 2 ? got === 2 : same(got, saved);
            if (!kept || replaced.length > 0 || posted) {
              wrong.push({ path, v, got, replaced, posted });
            }
            return;
          }
          checked++;
          const where = path === "waterLevel.datums.sigma" ? "waterLevel.datums[0].sigma" : path;
          const named = replaced.some((m) => m.startsWith(`${where} ${v} is out of range`));
          const legal = got === undefined || inRange(got, r);
          // Never less cautious than the default the field had before.
          const careful =
            fallback === undefined ||
            got === undefined ||
            r.caution === "none" ||
            (r.caution === "up" ? got >= fallback : got <= fallback);
          if (!named || !legal || !careful || !posted) {
            wrong.push({ path, v, got, fallback, replaced, posted });
          }
        }
      ),
      // A fractional zoom in range is read rounded, whatever the seed.
      { numRuns: 2000, examples: [["leafZoom", 14.5]] }
    );
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(100);
  });

  test("the review's cases: a margin of 12 m is 10, a risk typed as 5 is the preset, 0 is the least", () => {
    const { config, replaced } = parseConfigNoted({
      vessel: { margin: 12, draft: 0 },
      waterLevel: { source: "manual", height: 11.5 },
      routeCheck: { probability: 0, xteLimit: 2500 },
      lookahead: { alertRisk: 5, kp: 6, sigmaCog: 60 }
    });
    expect(config.dynamics.margin).toBe(10);
    expect(config.vessel.draft).toBeUndefined();
    // Spring tides above 10 m are a height, not an error.
    expect(config.waterLevel.height).toBe(11.5);
    expect(config.routeCheck).toMatchObject({ probability: 1e-6, xteLimit: 2000 });
    expect(config.lookahead.thresholds.alert).toBe(parseConfig({}).lookahead.thresholds.alert);
    expect(config.lookahead.kp).toBe(5);
    expect(config.lookahead.sigmaCog).toBeCloseTo((45 * Math.PI) / 180, 12);
    expect(replaced).toEqual([
      "vessel.draft 0 is out of range (above 0): left unset",
      "vessel.margin 12 is out of range (0–10): 10 used",
      "lookahead.alertRisk 5 is out of range (0.000001–1): 0.01 used",
      "lookahead.kp 6 is out of range (0–5): 5 used",
      "lookahead.sigmaCog 60 is out of range (0–45): 45 used",
      "routeCheck.xteLimit 2500 is out of range (0–2000): 2000 used",
      "routeCheck.probability 0 is out of range (0.000001–0.5): 0.000001 used"
    ]);
  });

  test("every replacement names the value used, after the levels and windows are ordered", () => {
    const deep = (a: Json, b: Json): Json =>
      Object.fromEntries(
        [...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => {
          const [x, y] = [a[k], b[k]];
          const both = [x, y].every(
            (o) => typeof o === "object" && o !== null && !Array.isArray(o)
          );
          return [k, both ? deep(x as Json, y as Json) : (y ?? x)];
        })
      );
    const value = fc.oneof(
      fc.double({ min: -1e6, max: 1e6, noNaN: true }),
      fc.double({ min: -2, max: 2, noNaN: true }),
      fc.constantFrom<unknown>("x", true, Infinity)
    );
    const wrong: unknown[] = [];
    let notes = 0;
    fc.assert(
      fc.property(
        fc.array(fc.tuple(fc.constantFrom(...paths), value), { minLength: 1, maxLength: 8 }),
        (set) => {
          const raw = set.reduce<Json>((o, [p, v]) => deep(o, configWith(p, v)), {});
          const { config, replaced } = parseConfigNoted(raw);
          for (const note of replaced) {
            notes++;
            const m = /^(\S+) .*: (?:(\S+) used|left unset)$/.exec(note);
            const where = m?.[1]?.replace("datums[0]", "datums") as RangedPath | undefined;
            const got = where && usedIn(where, config);
            const named = m?.[2] === undefined ? undefined : Number(m[2]);
            const same =
              got === named ||
              (got !== undefined &&
                named !== undefined &&
                Math.abs(got - named) <= 1e-12 * Math.max(1, Math.abs(named)));
            if (!where || !same) {
              wrong.push({ note, got, raw });
            }
          }
        }
      ),
      { numRuns: 1000 }
    );
    expect(wrong).toEqual([]);
    expect(notes).toBeGreaterThan(500);
  });

  test("the review's cases: a replaced warn level or certain window is named as ordered", () => {
    const risk = parseConfigNoted({ lookahead: { alertRisk: 0.8, warnRisk: 5 } });
    expect(risk.config.lookahead.thresholds.warn).toBe(0.8);
    expect(risk.replaced).toEqual(["lookahead.warnRisk 5 is out of range (0.000001–1): 0.8 used"]);
    const within = parseConfigNoted({ lookahead: { alarmWithin: 1, certainWithin: -1 } });
    expect(within.config.lookahead.certainWithin).toBe(1);
    expect(within.replaced).toEqual([
      "lookahead.certainWithin -1 is out of range (at least 0): 1 used"
    ]);
  });

  test("a value of the wrong type is the default, named", () => {
    expect(parseConfigNoted({ vessel: { margin: "0.3" } }).replaced).toEqual([
      'vessel.margin "0.3" is not a number: 0 used'
    ]);
  });
});

import { splitLine, splitRing } from "../foundation/antimeridian";
import type { LonLat, XY } from "../foundation/geo";
import { fromMercator, toMercator, wrapLon } from "../foundation/geo";
import type { Geom, PolygonGeom } from "../foundation/geometry";
import type { GeoJsonFeatureCollection } from "./s57-geojson";
import { FIRST_BOATING_CLASS, fromRegister } from "./ftia-contract";
import { toParts } from "./s57-geojson";

/**
 * S-57 objects a leg is held to besides depth (plan §4.11): what passes overhead, with its
 * vertical clearance, and the areas with a hard rule; and the lines and areas a planner keeps
 * to or waits at. Kept apart from the depth features, in
 * Web Mercator metres like them, and saved with the index (`spatial/rules.ts`).
 */

/** Overhead objects with a vertical clearance: bridges, cables, pipes, conveyors and cableways. */
export const OVERHEAD_CLASSES = ["BRIDGE", "CBLOHD", "PIPOHD", "CONVYR"] as const;

/**
 * Objects a planner keeps to or waits at, which no verdict reads: leading lines, recommended
 * tracks, anchorage areas, and the fairway navigation lines of a WFS cell (`NAVLINE`).
 */
export const PREFERENCE_CLASSES = ["NAVLNE", "RECTRC", "ACHARE", "NAVLINE"] as const;

/**
 * A WFS cell's strips along a fairway's line through the gaps of its swept areas
 * (`ingest/fairway-gaps.ts`), which only a pilotage check reads (`engine/gap-strips.ts`).
 */
export const FAIRWAY_GAP = "FAIRWAYGAP";

/** The object layers read for rules, preferences and fairway gap strips. */
export const RULE_LAYERS = [
  ...OVERHEAD_CLASSES,
  "RESARE",
  "TSSLPT",
  ...PREFERENCE_CLASSES,
  FAIRWAY_GAP
] as const;

export type RuleClass = (typeof RULE_LAYERS)[number];

export interface RuleFeature {
  objectClass: RuleClass;
  geom: Geom;
  /** Index into the cell catalogue: the cell's vertical datum relates the clearance to the water. */
  cellRef: number;
  /**
   * Vertical clearance above its datum (`verdat`, else the cell's vertical datum), metres: a
   * bridge's closed clearance (VERCCL) when it opens, else VERCLR; a cable's or pipe's safe
   * clearance (VERCSA), else VERCLR. Absent when the object states none.
   */
  clearance?: number;
  /** RESARE's RESTRN codes: 7 entry prohibited, 8 entry restricted, 14 area to be avoided. */
  restrictions?: number[];
  /** TSSLPT's ORIENT: the lane's direction of traffic, degrees true. */
  orient?: number;
  /** The object's own VERDAT, the datum of its clearance, in place of its cell's. */
  verdat?: number;
  /** A line with traffic both ways along it: RECTRC with TRAFIC 4, a WFS navigation line. */
  twoWay?: boolean;
  /** The draft a fairway's navigation line is laid out for, metres. */
  designDraft?: number;
  /**
   * The depth a fairway gap strip holds a pilotage check to, metres (DRVAL1); of a line, the
   * depth it is swept or kept to (a navigation line's `haraussyvyys`, a track's DRVAL1).
   */
  depth?: number;
  /** The object's name (OBJNAM): a line's fairway, a bridge's own. */
  name?: string;
  /**
   * Whether a line is of a boating route: a fairway the FTIA classes VL4 to VL6 (`FAIRWAY_CLASS`),
   * laid out for boats; false for a line whose fairways are all classed for shipping (VL1–VL3);
   * absent where no class is stated or the line is not the FTIA register's (`fromRegister`).
   */
  boatRoute?: boolean;
  lnam?: string;
  /**
   * An overhead object's geometry as charted, where the index holds it across the water it
   * spans (`spatial/overhead-span.ts`); `geom` is then the spanned one.
   */
  drawn?: Geom;
  /** A part of a spanned object cut at ±180° after its first, which carries `drawn`. */
  spanPart?: true;
  /** A blank clearance a more detailed cell's object stands for (`spatial/blank-clearance.ts`): no verdict reads it. */
  gaveWay?: true;
}

function number(v: unknown): number | undefined {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/** A depth or draught a line states: the FTIA writes 0 where it states none. */
function stated(v: unknown): number | undefined {
  const n = number(v);
  return n !== undefined && n > 0 ? n : undefined;
}

/** A list attribute as GDAL writes it: an array, or the codes in a comma-separated string. */
function codes(v: unknown): number[] | undefined {
  const items = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [v];
  const out = items.map(number).filter((n): n is number => n !== undefined);
  return out.length > 0 ? out : undefined;
}

function clearanceOf(cls: RuleClass, props: Record<string, unknown>): number | undefined {
  if (!(OVERHEAD_CLASSES as readonly string[]).includes(cls)) {
    return undefined;
  }
  // An opening bridge is passed closed unless the boat waits for it to open; a cable at its safe
  // clearance, which keeps clear of electrical discharge.
  if (cls === "BRIDGE") {
    return number(props.VERCCL) ?? number(props.VERCLR);
  }
  return number(props.VERCSA) ?? number(props.VERCLR);
}

/** A feature's attributes as a rule feature keeps them, each only when the object states it. */
function attributesOf(
  cls: RuleClass,
  props: Record<string, unknown>
): Omit<RuleFeature, "objectClass" | "geom" | "cellRef"> {
  const clearance = clearanceOf(cls, props);
  const restrictions = cls === "RESARE" ? codes(props.RESTRN) : undefined;
  const lnam = typeof props.LNAM === "string" && props.LNAM !== "" ? props.LNAM : undefined;
  const verdat = clearance === undefined ? undefined : number(props.VERDAT);
  const depth = cls === FAIRWAY_GAP ? number(props.DRVAL1) : undefined;
  const name = typeof props.OBJNAM === "string" ? props.OBJNAM.trim() : "";
  return {
    ...(clearance !== undefined && { clearance }),
    ...(depth !== undefined && { depth }),
    ...(restrictions && { restrictions }),
    ...(verdat !== undefined && { verdat }),
    ...lineAttributes(cls, props),
    ...(name !== "" && { name }),
    ...(lnam && { lnam })
  };
}

/**
 * Whether `FAIRWAY_CLASS`, a list of the FTIA's classes, holds a boating route (VL4–VL6);
 * undefined when it states none, or when the object is not the FTIA register's: another chart's
 * FAIRWAY_CLASS is on a scale of its own (European inland classes run the other way).
 */
function boatRouteOf(props: Record<string, unknown>): boolean | undefined {
  return fromRegister(props.LNAM)
    ? codes(props.FAIRWAY_CLASS)?.some((c) => c >= FIRST_BOATING_CLASS)
    : undefined;
}

/** What a track or navigation line is laid out for: draft, swept depth, a boating route. */
function laidOut(
  cls: RuleClass,
  props: Record<string, unknown>
): { designDraft?: number; depth?: number; boatRoute?: boolean } {
  if (cls === "NAVLINE") {
    return {
      designDraft: stated(props.DRAUGHT ?? props.mitoitussyvays),
      depth: stated(props.DRVAL1 ?? props.haraussyvyys),
      boatRoute: boatRouteOf(props)
    };
  }
  if (cls === "RECTRC") {
    return { depth: stated(props.DRVAL1), boatRoute: boatRouteOf(props) };
  }
  return {};
}

/**
 * A line's direction, whether traffic runs both ways along it, its design draft, the depth it is
 * swept or kept to, and whether it is a boating route. A fairway's navigation line states them as
 * the FTIA's own fields (`mitoitussyvays`, `haraussyvyys`, a Traficom WFS cell written before)
 * or as the charts write them (DRAUGHT, DRVAL1, FAIRWAY_CLASS: `ingest/ftia-contract.ts`); a
 * design draft or depth of 0 is none stated, as the FTIA writes it.
 */
function lineAttributes(
  cls: RuleClass,
  props: Record<string, unknown>
): Pick<RuleFeature, "orient" | "twoWay" | "designDraft" | "depth" | "boatRoute"> {
  const orient = cls === "TSSLPT" || cls === "NAVLNE" ? number(props.ORIENT) : undefined;
  const twoWay = (cls === "RECTRC" && number(props.TRAFIC) === 4) || cls === "NAVLINE";
  const { designDraft, depth, boatRoute } = laidOut(cls, props);
  return {
    ...(orient !== undefined && { orient: ((orient % 360) + 360) % 360 }),
    ...(twoWay && { twoWay: true }),
    ...(designDraft !== undefined && { designDraft }),
    ...(depth !== undefined && { depth }),
    ...(boatRoute !== undefined && { boatRoute })
  };
}

/** The width of the world in Web Mercator metres: 360° of longitude. */
const WORLD = 2 * toMercator(180, 0)[0];

/**
 * Per point, the whole turns that make the line continuous across ±180°: each point within
 * 180° of the one before, the first within 180° of `ref` when given.
 */
function turnsOf(points: readonly XY[], ref?: number): number[] {
  const turns: number[] = [];
  let before = ref;
  for (const [x, y] of points) {
    const lon = fromMercator(x, y)[0];
    const at = before === undefined ? lon : before + wrapLon(lon - before);
    turns.push(Math.round((at - lon) / 360));
    before = at;
  }
  return turns;
}

const lonLatOf = (points: readonly XY[], turns: readonly number[]): LonLat[] =>
  points.map(([x, y], i) => {
    const [lon, lat] = fromMercator(x, y);
    return [lon + 360 * (turns[i] ?? 0), lat];
  });

const spansWorlds = (points: readonly LonLat[]): boolean =>
  points.some((p) => p[0] < -180 || p[0] > 180);

const mercator = (points: readonly LonLat[]): XY[] => points.map((p) => toMercator(p[0], p[1]));

/** `points` moved by their turns: exactly as they were when none is needed. */
function shifted(points: readonly XY[], turns: readonly number[]): readonly XY[] {
  return turns.every((k) => k === 0)
    ? points
    : points.map(([x, y], i): XY => [x + WORLD * (turns[i] ?? 0), y]);
}

/**
 * `geom` cut where it crosses ±180°, each part within [-180°, 180°], so its bounds stay local:
 * stored whole, a bridge across the meridian would span the world. A shape that only touches
 * the meridian, with a vertex at +180° where its others lie east of -180°, has that vertex
 * moved to its side. A polygon cut there keeps its outer ring alone: the area only grows, so
 * no rule is lost. Anything else is unchanged.
 */
export function cutAtAntimeridian(geom: Geom): Geom[] {
  if (geom.type === "point") {
    return [geom];
  }
  if (geom.type === "line") {
    const turns = turnsOf(geom.coords);
    const line = lonLatOf(geom.coords, turns);
    return spansWorlds(line)
      ? splitLine(line).map((part) => ({ type: "line", coords: mercator(part) }))
      : [
          turns.every((k) => k === 0) ? geom : { type: "line", coords: shifted(geom.coords, turns) }
        ];
  }
  const whole: PolygonGeom[] = [];
  const cut: Geom[] = [];
  for (const p of geom.polygons) {
    const turns = turnsOf(p.outer);
    const outer = lonLatOf(p.outer, turns);
    if (spansWorlds(outer)) {
      for (const ring of splitRing(outer)) {
        cut.push({ type: "polygon", polygons: [{ outer: mercator(ring), holes: [] }] });
      }
      continue;
    }
    const ref = outer[0]?.[0];
    whole.push({
      outer: shifted(p.outer, turns),
      holes: p.holes.map((h) => shifted(h, turnsOf(h, ref)))
    });
  }
  return whole.length > 0 ? [{ type: "polygon", polygons: whole }, ...cut] : cut;
}

/** The rule features of one layer of a cell. Malformed geometry throws with the feature index. */
export function parseRuleLayer(
  cls: RuleClass,
  collection: GeoJsonFeatureCollection,
  cellRef: number
): RuleFeature[] {
  const out: RuleFeature[] = [];
  collection.features.forEach((f, i) => {
    const props = f.properties ?? {};
    let parts;
    try {
      parts = toParts(f.geometry);
    } catch (err) {
      throw new Error(`${cls} feature ${i}: ${(err as Error).message}`, { cause: err });
    }
    const attributes = attributesOf(cls, props);
    for (const geom of parts.flatMap((part) => cutAtAntimeridian(part.geom))) {
      out.push({ objectClass: cls, geom, cellRef, ...attributes });
    }
  });
  return out;
}

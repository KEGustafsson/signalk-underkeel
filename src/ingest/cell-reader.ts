import { append } from "../foundation/arrays";
import fs from "fs";
import path from "path";
import type { CellInfo } from "./cells";
import { compilationSigma, usageBandOf } from "./cells";
import type { ChartFeature } from "./features";
import type { RuleFeature } from "./rule-features";
import { parseRuleLayer, RULE_LAYERS } from "./rule-features";
import type { GeoJsonFeatureCollection } from "./s57-geojson";
import { parseLayer, POSITION_LAYER, S57_LAYERS } from "./s57-geojson";
import { isAdvisorySource } from "./advisory";

/**
 * Reads one cell from its GeoJSON layers: a directory holding `<LAYER>.geojson` files
 * plus `DSID.geojson` (the dataset identification record) and the datum
 * areas `M_SDAT.geojson` / `M_VDAT.geojson` for provenance, and
 * `QUAPOS.geojson`, the spatial records whose position is not surveyed.
 * The gdal3.js reader yields the same layers from a `.000` cell; the plugin
 * keeps the Traficom WFS cell in this layout.
 */

export interface ReadCell {
  info: CellInfo;
  features: ChartFeature[];
  /** Overhead clearances and hard-rule areas (`rule-features.ts`); none for a WFS cell. */
  rules: RuleFeature[];
}

function readCollection(file: string): GeoJsonFeatureCollection | undefined {
  if (!fs.existsSync(file)) {
    return undefined;
  }
  const json = JSON.parse(fs.readFileSync(file, "utf8")) as GeoJsonFeatureCollection;
  if (json.type !== "FeatureCollection" || !Array.isArray(json.features)) {
    throw new Error(`${file} is not a GeoJSON FeatureCollection`);
  }
  return json;
}

function numeric(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

const positive = (n: number | undefined): number | undefined =>
  n !== undefined && n > 0 ? n : undefined;

/** Cell provenance from GDAL's DSID layer attributes. */
export function cellInfoFromDsid(
  props: Record<string, unknown>,
  fallbackName: string
): Omit<CellInfo, "band"> & { band?: number } {
  const dsnm = typeof props.DSID_DSNM === "string" ? props.DSID_DSNM : fallbackName;
  const name = dsnm.replace(/\.\d{3}$/, "");
  const compilationScale = positive(numeric(props.DSPM_CSCL));
  return {
    name,
    edition: numeric(props.DSID_EDTN) ?? 0,
    update: numeric(props.DSID_UPDN) ?? 0,
    issueDate: typeof props.DSID_ISDT === "string" ? props.DSID_ISDT : undefined,
    band: usageBandOf(name, numeric(props.DSID_INTU), compilationScale),
    verticalDatum: numeric(props.DSPM_VDAT),
    soundingDatum: numeric(props.DSPM_SDAT),
    source: typeof props.UK_SOURCE === "string" ? props.UK_SOURCE : undefined,
    seam: positive(numeric(props.UK_SEAM)),
    compilationScale
  };
}

/** A cell's layers by S-57 name: from exported files, or read from the .000 itself. */
export interface CellLayers {
  (layer: string): GeoJsonFeatureCollection | undefined;
  /** Whether the cell holds `layer`, told without parsing it (QUAPOS can be the largest). */
  has(layer: string): boolean;
}

/** The layers `read` gives, with `has` telling which the cell holds. */
export function cellLayers(
  read: (layer: string) => GeoJsonFeatureCollection | undefined,
  has: (layer: string) => boolean
): CellLayers {
  return Object.assign((layer: string) => read(layer), { has });
}

/** The layers of an exported cell directory, one `<LAYER>.geojson` each. */
export function directoryLayers(dir: string): CellLayers {
  const file = (layer: string): string => path.join(dir, `${layer}.geojson`);
  return cellLayers(
    (layer) => readCollection(file(layer)),
    (layer) => fs.existsSync(file(layer))
  );
}

/** VERDAT codes of the areas in `areas` that are not `datum`. */
function otherDatums(
  collection: GeoJsonFeatureCollection | undefined,
  datum: number | undefined
): number[] {
  const areas = collection?.features ?? [];
  return areas
    .map((f) => numeric(f.properties?.VERDAT))
    .filter((v): v is number => v !== undefined && v !== datum);
}

/**
 * Provenance of an exported cell from its DSID and datum areas, without
 * reading its depth layers.
 */
export function readCellInfo(dir: string): ReturnType<typeof cellInfoFromDsid> {
  return cellInfoFrom(directoryLayers(dir), path.basename(dir));
}

/** Provenance from a cell's DSID, datum areas and positional quality layer. */
export function cellInfoFrom(
  layers: CellLayers,
  fallbackName: string
): ReturnType<typeof cellInfoFromDsid> {
  const dsid = layers("DSID");
  const dsidInfo = cellInfoFromDsid(dsid?.features[0]?.properties ?? {}, fallbackName);
  const positioned = layers.has(POSITION_LAYER);
  const info = positioned ? { ...dsidInfo, positionQuality: true } : dsidInfo;
  const areas = new Set([
    ...otherDatums(layers("M_SDAT"), info.soundingDatum),
    ...otherDatums(layers("M_VDAT"), info.verticalDatum)
  ]);
  return areas.size > 0 ? { ...info, datumAreas: [...areas].sort((a, b) => a - b) } : info;
}

/**
 * Metres per unit of the cell's depths, by `DSPM_DUNI`: 1 metres, 3 feet, 4 fathoms and
 * fractions. 2, fathoms and feet in one value, is refused: read as fathoms it can be too deep
 * where the feet are written as tenths.
 */
const DEPTH_UNITS: ReadonlyMap<number, number> = new Map([
  [1, 1],
  [3, 0.3048],
  [4, 1.8288]
]);
/** Metres per unit of the cell's heights, by `DSPM_HUNI`: 1 metres, 2 feet. */
const HEIGHT_UNITS: ReadonlyMap<number, number> = new Map([
  [1, 1],
  [2, 0.3048]
]);
/** Attributes in the cell's depth units. */
const DEPTH_ATTRIBUTES = ["DRVAL1", "DRVAL2", "VALSOU", "DEPTH", "VALDCO"] as const;
/**
 * The sounding accuracy, also in depth units: converted from fathoms, and left as given in feet,
 * where read as metres it is wider than stated, never narrower.
 */
const ACCURACY_ATTRIBUTE = "SOUACC";
/** Attributes in the cell's height units: clearances and elevations. */
const HEIGHT_ATTRIBUTES = ["VERCLR", "VERCCL", "VERCSA", "VERCOP", "HEIGHT", "ELEVAT"] as const;

interface Units {
  depth: number;
  height: number;
}

/** Metres per depth and height unit the DSID states (absent: metres); unknown units throw. */
export function unitsOf(props: Record<string, unknown>, name: string): Units {
  const duni = numeric(props.DSPM_DUNI) ?? 1;
  const huni = numeric(props.DSPM_HUNI) ?? 1;
  const depth = DEPTH_UNITS.get(duni);
  const height = HEIGHT_UNITS.get(huni);
  if (depth === undefined || height === undefined) {
    throw new Error(
      `cell ${name}: depth units DSPM_DUNI ${duni} or height units DSPM_HUNI ${huni} are not read; only metres, feet and fathoms`
    );
  }
  return { depth, height };
}

/**
 * Throws when an `M_UNIT` area of the cell states depth or height units (`DUNITS`, `HUNITS`) other
 * than its DSID's: the cell-wide conversion would read that area's values in the wrong units.
 */
export function checkLocalUnits(
  areas: GeoJsonFeatureCollection | undefined,
  u: Units,
  name: string
): void {
  for (const f of areas?.features ?? []) {
    const duni = numeric(f.properties?.DUNITS);
    const huni = numeric(f.properties?.HUNITS);
    if (
      (duni !== undefined && DEPTH_UNITS.get(duni) !== u.depth) ||
      (huni !== undefined && HEIGHT_UNITS.get(huni) !== u.height)
    ) {
      throw new Error(
        `cell ${name}: an M_UNIT area states depth units DUNITS ${duni ?? "-"} or height units HUNITS ${huni ?? "-"} other than the DSID's; units by area are not read`
      );
    }
  }
}

function scaled(v: unknown, k: number): unknown {
  const n = numeric(v);
  return n === undefined ? v : n * k;
}

/** A position's third value, a sounding's depth, in metres. */
function scaledZ(c: unknown, k: number): unknown {
  if (!Array.isArray(c)) {
    return c;
  }
  if (typeof c[0] === "number") {
    return c.length > 2 ? [c[0], c[1], scaled(c[2], k), ...c.slice(3)] : c;
  }
  return c.map((x) => scaledZ(x, k));
}

/** `collection` with its depths and heights in metres; the same object when both units are. */
function inMetres(collection: GeoJsonFeatureCollection, u: Units): GeoJsonFeatureCollection {
  if (u.depth === 1 && u.height === 1) {
    return collection;
  }
  const features = collection.features.map((f) => {
    const props: Record<string, unknown> = { ...f.properties };
    for (const a of DEPTH_ATTRIBUTES) {
      props[a] = scaled(props[a], u.depth);
    }
    props[ACCURACY_ATTRIBUTE] = scaled(props[ACCURACY_ATTRIBUTE], Math.max(1, u.depth));
    for (const a of HEIGHT_ATTRIBUTES) {
      props[a] = scaled(props[a], u.height);
    }
    const g = f.geometry as { coordinates?: unknown } | null;
    const geometry =
      g?.coordinates === undefined
        ? f.geometry
        : { ...g, coordinates: scaledZ(g.coordinates, u.depth) };
    return { ...f, properties: props, geometry } as typeof f;
  });
  return { ...collection, features };
}

/** The meta layer of areas whose units differ from the DSID's. */
export const UNITS_LAYER = "M_UNIT";

/** A missing directory is an error, as is one without M_COVR coverage. */
export function readCellDirectory(dir: string, cellRef: number, bandOverride?: number): ReadCell {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`cell directory ${dir} does not exist`);
  }
  return readCellLayers(directoryLayers(dir), path.basename(dir), cellRef, bandOverride, dir);
}

/**
 * `cell` when it has coverage, and an overlay marked when it lacks none: its header states that it
 * holds no meta objects at all, which M_COVR is one of, and it charts nothing. A cell cut short
 * still states those it lost, and is refused like one that charts depths without coverage.
 */
function covered(cell: ReadCell, layers: CellLayers, where: string): ReadCell {
  const { info, features, rules } = cell;
  if (features.some((f) => f.role === "coverage")) {
    return cell;
  }
  const charts = rules.length > 0 || features.some((f) => f.role !== "position");
  if (!charts && layers("DSID")?.features[0]?.properties?.DSSI_NOMR === 0) {
    return { info: { ...info, overlay: true }, features: [], rules };
  }
  throw new Error(`cell ${info.name}: no M_COVR coverage in ${where}`);
}

/**
 * A cell from its layers, wherever they come from. One without M_COVR
 * coverage is an error: it would enter the catalogue while contributing no
 * data. An overlay has none to contribute, and enters it marked (`covered`).
 */
export function readCellLayers(
  layers: CellLayers,
  fallbackName: string,
  cellRef: number,
  bandOverride?: number,
  where = fallbackName
): ReadCell {
  const partial = cellInfoFrom(layers, fallbackName);
  const units = unitsOf(layers("DSID")?.features[0]?.properties ?? {}, partial.name);
  checkLocalUnits(layers(UNITS_LAYER), units, partial.name);
  // Every layer read below is in metres.
  const metric = (layer: string): GeoJsonFeatureCollection | undefined => {
    const read = layers(layer);
    return read && inMetres(read, units);
  };
  const band = bandOverride ?? partial.band;
  if (band === undefined) {
    throw new Error(
      `cell ${partial.name}: usage band unknown: no band 1–6 in its name or DSID_INTU, and no compilation scale`
    );
  }
  const info: CellInfo = { ...partial, band };
  const advisory = isAdvisorySource(info.source) ? true : undefined;
  const seam = info.seam;
  // Without the positional quality an approximate shoreline cannot be told
  // from a surveyed one, so the shoreline keeps the survey's σ.
  const topoSigma =
    info.positionQuality && info.compilationScale !== undefined
      ? compilationSigma(info.compilationScale)
      : undefined;
  const features: ChartFeature[] = [];
  for (const layer of S57_LAYERS) {
    const collection = metric(layer);
    if (collection) {
      const ctx = { cellRef, band, advisory, topoSigma, ...(seam !== undefined && { seam }) };
      const scale = info.compilationScale;
      append(
        features,
        parseLayer(layer, collection, scale === undefined ? ctx : { ...ctx, scale })
      );
    }
  }
  const rules = RULE_LAYERS.flatMap((layer) => {
    const collection = metric(layer);
    return collection ? parseRuleLayer(layer, collection, cellRef) : [];
  });
  return covered({ info, features, rules }, layers, where);
}

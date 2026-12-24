import { append, minOf } from "../foundation/arrays";
import fs from "fs";
import path from "path";
import type { AttrNode, InfoAssoc, S101Dataset, SpatialRef } from "@dirkwa/s-100/s101";
import type { ReadCell } from "./cell-reader";
import { cellLayers, readCellLayers } from "./cell-reader";
import { usageBandFromScale } from "./cells";
import { encFiles, encStamp } from "./enc-wasm";
import { ODC_SOURCE } from "./odc";
import type { GeoJsonFeature, GeoJsonFeatureCollection, GeoJsonGeometry } from "./s57-geojson";
import { POSITION_LAYER } from "./s57-geojson";
import type { Bbox } from "./wfs-fetch";

/**
 * Reads an S-101 ENC cell (`.000`, its updates beside it) with `@dirkwa/s-100` and gives its
 * features as the S-57 layers the cell reader parses (`readCellLayers`): each feature type the
 * index or the rule checks use, under its S-57 object class, with its attributes under their
 * S-57 acronyms. Depths and heights in S-101 are always metres.
 *
 * S-101 (Edition 2.1.0 feature catalogue) has no swept area: SWPARE has nothing to be read from.
 */

type S101Module = typeof import("@dirkwa/s-100/s101");
type GeometryModule = typeof import("@dirkwa/s-100/geometry");

/**
 * `@dirkwa/s-100` is an ES module, which Node's `require()` loads from 22.12 on. It is loaded at
 * the first S-101 cell read, so on an older Node the plugin still starts and refuses S-101
 * cells alone, with the reason.
 */
let s100: { s101: S101Module; geometry: GeometryModule } | undefined;
const s100Lib = (): { s101: S101Module; geometry: GeometryModule } =>
  (s100 ??= {
    s101: require("@dirkwa/s-100/s101") as S101Module,
    geometry: require("@dirkwa/s-100/geometry") as GeometryModule
  });

const lineCoords: GeometryModule["lineCoords"] = (ds, ref) =>
  s100Lib().geometry.lineCoords(ds, ref);

/** The S-100 record names (RCNM) of the records S-101 features and their geometry refer to. */
const RCNM = {
  information: 150,
  point: 110,
  multipoint: 115,
  curve: 120,
  composite: 125,
  surface: 130
} as const;

/** S-100 dataset names begin with the product, `101`, then the producer code. */
const S101_NAME = /^101[A-Z0-9]{4}/i;
/** An S-57 cell name is eight characters; an S-100 dataset name is longer. */
const S57_NAME_LENGTH = 8;

/** Whether `file` is an S-101 base cell, by its name. */
export function isS101File(file: string): boolean {
  const name = path.basename(file);
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  return /^\.000$/i.test(ext) && S101_NAME.test(stem) && stem.length > S57_NAME_LENGTH;
}

/**
 * Open Data Charts writes its S-101 cells under the producer code `ODCX`. They are not official
 * ENCs, so their cell is read as advisory like the Open Data Charts S-57 cell (`ODC_SOURCE`).
 */
export const ODC_S101_PRODUCER = "ODCX";

const producerOf = (name: string): string => name.slice(3, 7).toUpperCase();

/** An attribute of a feature or information record, read as a path of codes: `zoneOfConfidence.verticalUncertainty.uncertaintyFixed`. */
type AttrPath = string;

interface ClassMap {
  /** The S-57 object class the feature type is read as. */
  objectClass: string;
  /** S-57 attribute → the S-101 attribute path it is read from. */
  attrs?: Readonly<Record<string, AttrPath>>;
  /** S-57 attributes read as the list of every value of the path (RESTRN). */
  lists?: Readonly<Record<string, AttrPath>>;
  /** Attributes the S-57 class always carries here. */
  fixed?: Readonly<Record<string, number>>;
}

const DEPTH_RANGE = { DRVAL1: "depthRangeMinimumValue", DRVAL2: "depthRangeMaximumValue" };
const HAZARD = { VALSOU: "valueOfSounding", WATLEV: "waterLevelEffect" };
const CLEARANCE = { VERCLR: "verticalClearanceFixed.verticalClearanceValue" };
const RESTRICTIONS = { RESTRN: "restriction" };

/**
 * The S-101 feature types read, by code. Their S-57 equivalents are the aliases the IHO's feature
 * catalogue gives them; a bridge's clearances are on its spans in S-101, so the spans are read as
 * the bridge.
 */
export const S101_CLASSES: ReadonlyMap<string, ClassMap> = new Map<string, ClassMap>([
  ["DataCoverage", { objectClass: "M_COVR", fixed: { CATCOV: 1 } }],
  [
    "QualityOfBathymetricData",
    {
      objectClass: "M_QUAL",
      attrs: {
        CATZOC: "zoneOfConfidence.categoryOfZoneOfConfidenceInData",
        POSACC: "zoneOfConfidence.horizontalPositionUncertainty.uncertaintyFixed",
        SOUACC: "zoneOfConfidence.verticalUncertainty.uncertaintyFixed"
      }
    }
  ],
  ["SoundingDatum", { objectClass: "M_SDAT", attrs: { VERDAT: "verticalDatum" } }],
  ["VerticalDatumOfData", { objectClass: "M_VDAT", attrs: { VERDAT: "verticalDatum" } }],
  ["DepthArea", { objectClass: "DEPARE", attrs: DEPTH_RANGE }],
  ["DredgedArea", { objectClass: "DRGARE", attrs: DEPTH_RANGE }],
  ["Sounding", { objectClass: "SOUNDG" }],
  ["UnderwaterAwashRock", { objectClass: "UWTROC", attrs: HAZARD }],
  ["Wreck", { objectClass: "WRECKS", attrs: HAZARD }],
  ["Obstruction", { objectClass: "OBSTRN", attrs: HAZARD }],
  ["LandArea", { objectClass: "LNDARE" }],
  ["Coastline", { objectClass: "COALNE" }],
  ["ShorelineConstruction", { objectClass: "SLCONS", attrs: { WATLEV: "waterLevelEffect" } }],
  ["Pontoon", { objectClass: "PONTON" }],
  ["FloatingDock", { objectClass: "FLODOC" }],
  ["Hulk", { objectClass: "HULKES" }],
  ["UnsurveyedArea", { objectClass: "UNSARE" }],
  [
    "RecommendedTrack",
    {
      objectClass: "RECTRC",
      attrs: { TRAFIC: "trafficFlow", DRVAL1: "depthRangeMinimumValue", ORIENT: "orientationValue" }
    }
  ],
  ["NavigationLine", { objectClass: "NAVLNE", attrs: { ORIENT: "orientation.orientationValue" } }],
  [
    "TrafficSeparationSchemeLanePart",
    { objectClass: "TSSLPT", attrs: { ORIENT: "orientationValue" } }
  ],
  ["AnchorageArea", { objectClass: "ACHARE", lists: RESTRICTIONS }],
  ["RestrictedArea", { objectClass: "RESARE", lists: RESTRICTIONS }],
  ["SpanFixed", { objectClass: "BRIDGE", attrs: CLEARANCE }],
  [
    "SpanOpening",
    {
      objectClass: "BRIDGE",
      attrs: {
        VERCCL: "verticalClearanceClosed.verticalClearanceValue",
        VERCOP: "verticalClearanceOpen.verticalClearanceValue"
      }
    }
  ],
  [
    "CableOverhead",
    {
      objectClass: "CBLOHD",
      attrs: { ...CLEARANCE, VERCSA: "verticalClearanceSafe.verticalClearanceValue" }
    }
  ],
  ["PipelineOverhead", { objectClass: "PIPOHD", attrs: CLEARANCE }],
  ["Conveyor", { objectClass: "CONVYR", attrs: CLEARANCE }]
]);

/** S-101 `dataAssessment` 3: the bathymetry is not assessed. */
const DATA_UNASSESSED = 3;
/** S-57 CATZOC 6, zone of confidence U: data not assessed. */
const CATZOC_UNASSESSED = 6;

const unassessed = (nodes: readonly AttrNode[]): boolean =>
  numberOf(valuesAt(nodes, "dataAssessment")[0]) === DATA_UNASSESSED;

/** The values of the attribute at `p` among `nodes`, in order. */
function valuesAt(nodes: readonly AttrNode[], p: AttrPath): string[] {
  const [head, ...rest] = p.split(".");
  const matches = nodes.filter((n) => n.code === head);
  return rest.length === 0
    ? matches.map((n) => n.value).filter((v) => v !== "")
    : matches.flatMap((n) => valuesAt(n.children, rest.join(".")));
}

function numberOf(v: string | undefined): number | undefined {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** A feature's S-57 attributes, each only when the feature states it. */
function propertiesOf(f: { attrs: AttrNode[] }, map: ClassMap): Record<string, unknown> {
  const props: Record<string, unknown> = { ...map.fixed };
  for (const [acronym, p] of Object.entries(map.attrs ?? {})) {
    const n = numberOf(valuesAt(f.attrs, p)[0]);
    if (n !== undefined) {
      props[acronym] = n;
    }
  }
  for (const [acronym, p] of Object.entries(map.lists ?? {})) {
    const list = valuesAt(f.attrs, p)
      .map(numberOf)
      .filter((n): n is number => n !== undefined);
    if (list.length > 0) {
      props[acronym] = list;
    }
  }
  if (map.objectClass === "M_QUAL" && props.CATZOC === undefined && unassessed(f.attrs)) {
    props.CATZOC = CATZOC_UNASSESSED;
  }
  const name = valuesAt(f.attrs, "featureName.name")[0];
  if (name !== undefined) {
    props.OBJNAM = name;
  }
  return props;
}

type Position = [number, number] | [number, number, number];

function closed(ring: [number, number][]): [number, number][] | undefined {
  if (ring.length < 3) {
    return undefined;
  }
  const first = ring[0] as [number, number];
  const last = ring[ring.length - 1] as [number, number];
  const out = first[0] === last[0] && first[1] === last[1] ? ring : [...ring, first];
  return out.length >= 4 ? out : undefined;
}

/** A surface's polygons: each exterior ring, the interior rings with the first. */
function surfacePolygons(ds: S101Dataset, rrid: number): [number, number][][][] {
  const refs = ds.surfaces.get(rrid)?.refs ?? [];
  const ring = (r: SpatialRef): [number, number][] | undefined => closed(lineCoords(ds, r));
  const outers = refs.filter((r) => r.usag === 1).map(ring);
  const inners = refs.filter((r) => r.usag !== 1).map(ring);
  const holes = inners.filter((r): r is [number, number][] => r !== undefined);
  return outers
    .filter((r): r is [number, number][] => r !== undefined)
    .map((outer, i) => (i === 0 ? [outer, ...holes] : [outer]));
}

function pointsOf(ds: S101Dataset, ref: SpatialRef): Position[] {
  if (ref.rrnm === RCNM.point) {
    const p = ds.points.get(ref.rrid);
    return p ? [[p.x, p.y]] : [];
  }
  const m = ds.multipoints.get(ref.rrid);
  const out: Position[] = [];
  for (let i = 0; m && i + 2 < m.pts.length; i += 3) {
    out.push([m.pts[i] as number, m.pts[i + 1] as number, m.pts[i + 2] as number]);
  }
  return out;
}

interface Parts {
  points: Position[];
  lines: [number, number][][];
  polygons: [number, number][][][];
}

function partsOf(ds: S101Dataset, spas: readonly SpatialRef[]): Parts {
  const parts: Parts = { points: [], lines: [], polygons: [] };
  for (const ref of spas) {
    if (ref.rrnm === RCNM.point || ref.rrnm === RCNM.multipoint) {
      append(parts.points, pointsOf(ds, ref));
    } else if (ref.rrnm === RCNM.curve || ref.rrnm === RCNM.composite) {
      const line = lineCoords(ds, ref);
      if (line.length >= 2) {
        parts.lines.push(line);
      }
    } else if (ref.rrnm === RCNM.surface) {
      append(parts.polygons, surfacePolygons(ds, ref.rrid));
    }
  }
  return parts;
}

/** A feature's geometry in GeoJSON: its surfaces, else its curves, else its points. */
export function geometryOf(ds: S101Dataset, spas: readonly SpatialRef[]): GeoJsonGeometry | null {
  const { points, lines, polygons } = partsOf(ds, spas);
  if (polygons.length > 0) {
    return polygons.length === 1
      ? { type: "Polygon", coordinates: polygons[0] }
      : { type: "MultiPolygon", coordinates: polygons };
  }
  if (lines.length > 0) {
    return lines.length === 1
      ? { type: "LineString", coordinates: lines[0] }
      : { type: "MultiLineString", coordinates: lines };
  }
  if (points.length === 0) {
    return null;
  }
  return points.length === 1 && spas[0]?.rrnm === RCNM.point
    ? { type: "Point", coordinates: points[0] }
    : { type: "MultiPoint", coordinates: points };
}

const collection = (features: GeoJsonFeature[]): GeoJsonFeatureCollection => ({
  type: "FeatureCollection",
  features
});

/** The S-57 layers of `ds`'s features, by object class. */
function featureLayers(ds: S101Dataset): Map<string, GeoJsonFeature[]> {
  const layers = new Map<string, GeoJsonFeature[]>();
  for (const f of ds.features.values()) {
    const map = S101_CLASSES.get(f.code);
    if (!map) {
      continue;
    }
    const geometry = geometryOf(ds, f.spas);
    if (!geometry) {
      continue;
    }
    const list = layers.get(map.objectClass) ?? [];
    list.push({ type: "Feature", geometry, properties: propertiesOf(f, map) });
    layers.set(map.objectClass, list);
  }
  return layers;
}

/** The S-57 QUAPOS code and the positional accuracy a spatial record's SpatialQuality states. */
function spatialQuality(ds: S101Dataset, inas: readonly InfoAssoc[]): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  for (const a of inas) {
    const info = a.rrnm === RCNM.information ? ds.information.get(a.rrid) : undefined;
    if (info?.code !== "SpatialQuality") {
      continue;
    }
    const quapos = numberOf(valuesAt(info.attrs, "qualityOfHorizontalMeasurement")[0]);
    const posacc = numberOf(
      valuesAt(info.attrs, "spatialAccuracy.horizontalPositionUncertainty.uncertaintyFixed")[0]
    );
    if (quapos !== undefined) {
      props.QUAPOS = quapos;
    }
    if (posacc !== undefined) {
      props.POSACC = posacc;
    }
  }
  return props;
}

/**
 * The spatial records whose SpatialQuality says their position is not surveyed or states its
 * accuracy, as the QUAPOS layer the gdal3.js reader builds for an S-57 cell. Every S-101 cell has
 * it, empty or not: its positional quality is stated with its spatial records.
 */
function positionLayer(ds: S101Dataset): GeoJsonFeature[] {
  const out: GeoJsonFeature[] = [];
  const push = (geometry: GeoJsonGeometry | null, props: Record<string, unknown>): void => {
    if (geometry && Object.keys(props).length > 0) {
      out.push({ type: "Feature", geometry, properties: { PRIM: "vector", ...props } });
    }
  };
  for (const [rrid, p] of ds.points) {
    push(geometryOf(ds, [{ rrnm: RCNM.point, rrid, ornt: 1 }]), spatialQuality(ds, p.inas));
  }
  for (const [rrid, c] of ds.curves) {
    push(geometryOf(ds, [{ rrnm: RCNM.curve, rrid, ornt: 1 }]), spatialQuality(ds, c.inas));
  }
  for (const [rrid, c] of ds.composites) {
    push(geometryOf(ds, [{ rrnm: RCNM.composite, rrid, ornt: 1 }]), spatialQuality(ds, c.inas));
  }
  return out;
}

/** The S-100 vertical datum codes a meta layer's areas state, most common first. */
function datums(features: readonly GeoJsonFeature[] | undefined): number[] {
  const counts = new Map<number, number>();
  for (const f of features ?? []) {
    const v = f.properties?.VERDAT;
    if (typeof v === "number") {
      counts.set(v, (counts.get(v) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([v]) => v);
}

/** The smallest optimum display scale of the cell's data coverage, its largest scale. */
function optimumScale(ds: S101Dataset): number | undefined {
  const scales: number[] = [];
  for (const f of ds.features.values()) {
    if (f.code === "DataCoverage") {
      const s = numberOf(valuesAt(f.attrs, "optimumDisplayScale")[0]);
      if (s !== undefined && s > 0) {
        scales.push(s);
      }
    }
  }
  return scales.length > 0 ? minOf(scales) : undefined;
}

/**
 * The dataset identification of `ds` as the S-57 DSID fields the cell reader takes: name,
 * edition and update, its sounding and vertical datum (the one most of its meta areas state; an
 * area on another one makes it a cell on more than one datum, as in S-57), its compilation scale
 * (the optimum display scale of its data coverage) and, for an Open Data Charts cell, its source
 * and no compilation scale, as the Open Data Charts S-57 cell has none.
 */
function dsidOf(ds: S101Dataset, layers: Map<string, GeoJsonFeature[]>): Record<string, unknown> {
  const name = ds.name.replace(/\.\d{3}$/, "");
  const [edition, update] = ds.edition.split(".");
  const odc = producerOf(name) === ODC_S101_PRODUCER;
  const scale = odc ? undefined : optimumScale(ds);
  return {
    DSID_DSNM: `${name}.000`,
    DSID_EDTN: numberOf(edition) ?? 0,
    DSID_UPDN: numberOf(update) ?? ds.updates,
    DSPM_SDAT: datums(layers.get("M_SDAT"))[0],
    DSPM_VDAT: datums(layers.get("M_VDAT"))[0],
    DSPM_DUNI: 1,
    DSPM_HUNI: 1,
    ...(scale !== undefined && { DSPM_CSCL: scale }),
    ...(odc && { UK_SOURCE: ODC_SOURCE })
  };
}

/** The usage band of a cell by its largest display scale: S-101 names carry none. */
function bandOf(ds: S101Dataset): number | undefined {
  return usageBandFromScale(optimumScale(ds));
}

/** The S-57 layers of an S-101 dataset, as `readCellLayers` reads them. */
export function s101Layers(ds: S101Dataset): ReturnType<typeof cellLayers> {
  const layers = featureLayers(ds);
  const all = new Map<string, GeoJsonFeatureCollection>();
  for (const [name, features] of layers) {
    all.set(name, collection(features));
  }
  all.set(
    "DSID",
    collection([{ type: "Feature", geometry: null, properties: dsidOf(ds, layers) }])
  );
  all.set(POSITION_LAYER, collection(positionLayer(ds)));
  return cellLayers(
    (layer) => all.get(layer),
    (layer) => all.has(layer)
  );
}

/** The base cell at `file` with its updates beside it applied. */
export function readS101Dataset(file: string): S101Dataset {
  const [base, ...updates] = encFiles(file).map((f) => new Uint8Array(fs.readFileSync(f)));
  return s100Lib().s101.readS101(base as Uint8Array, updates);
}

/** The edition and update of the S-101 cell at `file` as one comparable number. */
export function s101VersionRank(file: string): number {
  try {
    const ds = readS101Dataset(file);
    const [edition, update] = ds.edition.split(".").map(Number);
    return ds.cancelled ? -1 : (edition ?? 0) * 100_000 + (update ?? ds.updates);
  } catch {
    return -1;
  }
}

/** The S-101 cell at `file`, parsed as an S-57 cell's layers are. */
export function readS101Cell(file: string, cellRef: number): ReadCell {
  // Stamped before the read, so a stamp never records an update the read did not see.
  const files = encStamp(file);
  const ds = readS101Dataset(file);
  const name = path.basename(file, path.extname(file));
  const band = bandOf(ds);
  if (band === undefined) {
    throw new Error(`S-101 cell ${name}: no optimum display scale in its data coverage`);
  }
  const cell = readCellLayers(s101Layers(ds), name, cellRef, band, file);
  return { ...cell, info: { ...cell.info, name, files } };
}

/** West, south, east, north of every point and curve of the S-101 cell at `file`; undefined when none or unreadable. */
export function s101Bounds(file: string): Bbox | undefined {
  const box = { w: Infinity, s: Infinity, e: -Infinity, n: -Infinity };
  const take = (x: number, y: number): void => {
    box.w = Math.min(box.w, x);
    box.e = Math.max(box.e, x);
    box.s = Math.min(box.s, y);
    box.n = Math.max(box.n, y);
  };
  try {
    const ds = readS101Dataset(file);
    for (const p of ds.points.values()) {
      take(p.x, p.y);
    }
    for (const m of ds.multipoints.values()) {
      for (let i = 0; i + 1 < m.pts.length; i += 3) {
        take(m.pts[i] as number, m.pts[i + 1] as number);
      }
    }
    for (const c of ds.curves.values()) {
      for (let i = 0; i + 1 < c.coords.length; i += 2) {
        take(c.coords[i] as number, c.coords[i + 1] as number);
      }
    }
  } catch {
    return undefined;
  }
  return box.w <= box.e && box.s <= box.n ? [box.w, box.s, box.e, box.n] : undefined;
}

/** Whether the S-101 cell at `file` is an Open Data Charts cell, by its producer code. */
export const isOdcS101Cell = (file: string): boolean =>
  producerOf(path.basename(file)) === ODC_S101_PRODUCER;

import { maxOf } from "../foundation/arrays";
import type { AttrNode } from "@dirkwa/s-100/s101";
import { POSITION_LAYER } from "./s57-geojson";

/**
 * The S-101 feature types an S-101 cell is read by (`s101-cell.ts`), each under its S-57 object
 * class, and a feature's attributes under their S-57 acronyms.
 */

/** An attribute of a feature or information record, read as a path of codes: `zoneOfConfidence.verticalUncertainty.uncertaintyFixed`. */
type AttrPath = string;

interface ClassMap {
  /** The S-57 object class the feature type is read as. */
  objectClass: string;
  /** S-57 attribute → the S-101 attribute path it is read from. */
  attrs?: Readonly<Record<string, AttrPath>>;
  /** S-57 attributes read as the largest value of the paths, over every instance of them. */
  largest?: Readonly<Record<string, readonly AttrPath[]>>;
  /** S-57 attributes read as the list of every value of the path (RESTRN). */
  lists?: Readonly<Record<string, AttrPath>>;
  /** Attributes the S-57 class always carries here. */
  fixed?: Readonly<Record<string, number>>;
  /**
   * The feature's clearance attributes in the order the rules choose a clearance; the first one
   * stated gives VERDAT, from the datum it is measured from.
   */
  clearances?: readonly string[];
}

const DEPTH_RANGE = { DRVAL1: "depthRangeMinimumValue", DRVAL2: "depthRangeMaximumValue" };
const HAZARD = { VALSOU: "valueOfSounding", WATLEV: "waterLevelEffect" };
const CLEARANCE = { VERCLR: "verticalClearanceFixed.verticalClearanceValue" };
const FIXED = ["verticalClearanceFixed"];
const RESTRICTIONS = { RESTRN: "restriction" };
const SWEPT: ClassMap = { objectClass: "SWPARE", attrs: { DRVAL1: "depthRangeMinimumValue" } };
const HORIZONTAL = "horizontalPositionUncertainty.uncertaintyFixed";
const VERTICAL = "verticalUncertainty.uncertaintyFixed";
const VERTICAL_FACTOR = "verticalUncertainty.uncertaintyVariableFactor";

/**
 * The S-101 feature types read, by code. Their S-57 equivalents are the aliases the IHO's feature
 * catalogue gives them. A bridge's clearances are on its spans in S-101, so the spans are read as
 * the bridge, and the `Bridge` itself only when none of them is (`spannedBridges`).
 *
 * A quality area states a zone of confidence per date range as its survey ages. The index keeps
 * no dates, so the worst of them holds: CATZOC runs from 1 (A1) to 6 (U), the largest the worst.
 * Its uncertainties are in its zones or in the SpatialQuality record it refers to.
 */
export const S101_CLASSES: ReadonlyMap<string, ClassMap> = new Map<string, ClassMap>([
  ["DataCoverage", { objectClass: "M_COVR", fixed: { CATCOV: 1 } }],
  [
    "QualityOfBathymetricData",
    {
      objectClass: "M_QUAL",
      largest: {
        CATZOC: ["zoneOfConfidence.categoryOfZoneOfConfidenceInData"],
        POSACC: [`zoneOfConfidence.${HORIZONTAL}`, `spatialAccuracy.${HORIZONTAL}`],
        SOUACC: [`zoneOfConfidence.${VERTICAL}`, `spatialAccuracy.${VERTICAL}`],
        UK_SOUACC_FACTOR: [
          `zoneOfConfidence.${VERTICAL_FACTOR}`,
          `spatialAccuracy.${VERTICAL_FACTOR}`
        ]
      }
    }
  ],
  ["SoundingDatum", { objectClass: "M_SDAT", attrs: { VERDAT: "verticalDatum" } }],
  ["VerticalDatumOfData", { objectClass: "M_VDAT", attrs: { VERDAT: "verticalDatum" } }],
  ["DepthArea", { objectClass: "DEPARE", attrs: DEPTH_RANGE }],
  ["DredgedArea", { objectClass: "DRGARE", attrs: DEPTH_RANGE }],
  ["HighConfidenceDepthArea", SWEPT],
  // The same area under its edition 2.0 name.
  ["SweptArea", SWEPT],
  ["Sounding", { objectClass: "SOUNDG" }],
  ["UnderwaterAwashRock", { objectClass: "UWTROC", attrs: HAZARD }],
  ["Wreck", { objectClass: "WRECKS", attrs: HAZARD }],
  ["Obstruction", { objectClass: "OBSTRN", attrs: HAZARD }],
  ["FoulGround", { objectClass: "OBSTRN", attrs: { VALSOU: "valueOfSounding" } }],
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
  ["Bridge", { objectClass: "BRIDGE" }],
  ["SpanFixed", { objectClass: "BRIDGE", attrs: CLEARANCE, clearances: FIXED }],
  [
    "SpanOpening",
    {
      objectClass: "BRIDGE",
      attrs: {
        VERCCL: "verticalClearanceClosed.verticalClearanceValue",
        VERCOP: "verticalClearanceOpen.verticalClearanceValue"
      },
      clearances: ["verticalClearanceClosed"]
    }
  ],
  [
    "CableOverhead",
    {
      objectClass: "CBLOHD",
      attrs: { ...CLEARANCE, VERCSA: "verticalClearanceSafe.verticalClearanceValue" },
      clearances: ["verticalClearanceSafe", ...FIXED]
    }
  ],
  ["PipelineOverhead", { objectClass: "PIPOHD", attrs: CLEARANCE, clearances: FIXED }],
  ["Conveyor", { objectClass: "CONVYR", attrs: CLEARANCE, clearances: FIXED }]
]);

/** A spatial record's SpatialQuality, read as the QUAPOS layer. */
export const SPATIAL_QUALITY: ClassMap = {
  objectClass: POSITION_LAYER,
  attrs: { QUAPOS: "qualityOfHorizontalMeasurement" },
  largest: { POSACC: [`spatialAccuracy.${HORIZONTAL}`] }
};

/** S-101 `dataAssessment` 3: the bathymetry is not assessed. */
const DATA_UNASSESSED = 3;
/** S-57 CATZOC 6, zone of confidence U: data not assessed. */
const CATZOC_UNASSESSED = 6;

/** Whether a quality area is not assessed, or states a zone of confidence without its category. */
const unassessed = (nodes: readonly AttrNode[]): boolean =>
  numberOf(valuesAt(nodes, "dataAssessment")[0]) === DATA_UNASSESSED ||
  nodes.some(
    (n) =>
      n.code === "zoneOfConfidence" &&
      numbersAt(n.children, "categoryOfZoneOfConfidenceInData").length === 0
  );

/** The values of the attribute at `p` among `nodes`, in order. */
export function valuesAt(nodes: readonly AttrNode[], p: AttrPath): string[] {
  const [head, ...rest] = p.split(".");
  const matches = nodes.filter((n) => n.code === head);
  return rest.length === 0
    ? matches.map((n) => n.value).filter((v) => v !== "")
    : matches.flatMap((n) => valuesAt(n.children, rest.join(".")));
}

export function numberOf(v: string | undefined): number | undefined {
  const n = v === undefined || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** The numbers among the values at `p`, in order. */
const numbersAt = (nodes: readonly AttrNode[], p: AttrPath): number[] =>
  valuesAt(nodes, p)
    .map(numberOf)
    .filter((n): n is number => n !== undefined);

/**
 * The vertical datum of the first of `clearances` the feature states a value for: stated with the
 * clearance in edition 2.1, on the feature itself in edition 2.0.
 */
function clearanceDatum(
  attrs: readonly AttrNode[],
  clearances: readonly string[]
): number | undefined {
  const stated = clearances.find((c) => valuesAt(attrs, `${c}.verticalClearanceValue`).length > 0);
  const paths = [`${stated}.datumDifferenceInformation.verticalDatum`, "verticalDatum"];
  return stated === undefined ? undefined : paths.flatMap((p) => numbersAt(attrs, p))[0];
}

/** A feature's S-57 attributes, each only when the feature states it. */
export function propertiesOf(f: { attrs: AttrNode[] }, map: ClassMap): Record<string, unknown> {
  const props: Record<string, unknown> = { ...map.fixed };
  for (const [acronym, p] of Object.entries(map.attrs ?? {})) {
    const n = numberOf(valuesAt(f.attrs, p)[0]);
    if (n !== undefined) {
      props[acronym] = n;
    }
  }
  for (const [acronym, paths] of Object.entries(map.largest ?? {})) {
    const all = paths.flatMap((p) => numbersAt(f.attrs, p));
    if (all.length > 0) {
      props[acronym] = maxOf(all);
    }
  }
  for (const [acronym, p] of Object.entries(map.lists ?? {})) {
    const list = numbersAt(f.attrs, p);
    if (list.length > 0) {
      props[acronym] = list;
    }
  }
  const verdat = clearanceDatum(f.attrs, map.clearances ?? []);
  if (verdat !== undefined) {
    props.VERDAT = verdat;
  }
  if (map.objectClass === "M_QUAL" && unassessed(f.attrs)) {
    props.CATZOC = CATZOC_UNASSESSED;
  }
  const name = valuesAt(f.attrs, "featureName.name")[0];
  if (name !== undefined) {
    props.OBJNAM = name;
  }
  return props;
}

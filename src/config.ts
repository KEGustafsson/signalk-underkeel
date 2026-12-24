import type { GroundingOptions } from "./engine/grounding-detect";
import type { OdcDredged } from "./ingest/odc";
import { DEFAULT_DREDGED } from "./ingest/odc";
import { DEFAULT_GROUNDING } from "./engine/grounding-detect";
import type { LookaheadOptions } from "./engine/lookahead";
import type { LivechartConfig } from "./livechart-service";
import { DEFAULT_LOOKAHEAD } from "./engine/lookahead";
import type { DatumMapping } from "./ingest/datum";
import { DEFAULT_DATUMS } from "./ingest/datum";
import type { DynamicsOptions, VesselModel } from "./model/vessel";
import { DEFAULT_DYNAMICS } from "./model/vessel";
import { DEFAULT_WFS_URL, WFS_LIMITS } from "./ingest/wfs";
import type { WarningStyle } from "./config-presets";
import { WARNING_PRESETS, warningStyle } from "./config-presets";
import { ALL_COLLECTIONS, CHARTS_PROVIDER_ID } from "./shared-enc";
import type { RangedPath } from "./config-ranges";
import { Ranged } from "./config-ranges";

export { SCHEMA } from "./config-schema";

/**
 * Plugin configuration parsed into typed options. Out-of-range or
 * malformed values fall back to the defaults. Distances are metres, times
 * seconds, angles in the configuration degrees.
 */

export interface PluginConfig {
  /** Directory holding a built index (cells.json, pyramid.bin, hazards.bin). */
  indexDir?: string;
  /**
   * Directory of S-57 cells (`.000` with updates, also in sub-folders) to build from: the
   * charts provider's collection `chartsProviderEnc` names (`withSharedCells`). Not a setting.
   */
  cellsDir?: string;
  /**
   * The ENC cells signalk-charts-provider-simple shares that the plugin reads: `*`, all of
   * them, when the `chartsProvider` setting chooses that service; the only ENC the plugin
   * reads (`shared-enc.ts`).
   */
  chartsProviderEnc?: string;
  /**
   * S-101 base cells to build from beside `cellsDir`: those signalk-charts-provider-simple
   * serves (`withS101Cells`). Not a setting.
   */
  s101Cells?: string[];
  /** Rebuild the index from the cells at start even when one exists. */
  rebuildIndex: boolean;
  /** Leaf zoom of the pyramid; z20 ≈ 19 m tiles at 60°N. */
  leafZoom: number;
  /**
   * Half-width of the box around the vessel the index is built in, km; rebuilt as the
   * vessel moves. 0 builds every cell. With the Traficom WFS on, its radius is used.
   */
  boxRadiusKm: number;
  /**
   * Largest half-width the box grows to at speed, km, never below the box's own radius; 0
   * sizes it from the RAM (`autoCapKm`).
   */
  boxMaxRadiusKm: number;
  /** Sets the look-ahead fields the configuration leaves empty. */
  warningStyle: WarningStyle;
  vessel: Partial<VesselModel>;
  dynamics: DynamicsOptions;
  waterLevel: WaterLevelConfig;
  lookahead: LookaheadOptions;
  /** Undefined when the living chart is off. */
  livechart?: LivechartConfig;
  /** Signal K region ids treated as mooring zones. */
  mooringZones: string[];
  /** Undefined when the detector is off. */
  groundingDetector?: GroundingOptions;
  /** Undefined when the Traficom WFS depth source is off. */
  wfs?: WfsConfig;
  /** Undefined when Open Data Charts depths are off (`ingest/odc.ts`). */
  openDataCharts?: OdcConfig;
  routeCheck: {
    /** Planning speed when a request gives none, m/s. */
    speed: number;
    /** Cross-track limit when a request gives none, metres. */
    xteLimit: number;
    /** A leg passes when P(UKC < 0) is below this. */
    probability: number;
    /**
     * Significant wave height a route check or planning session allows for when a request gives
     * none, metres: a planned value, never the wave sensor of the moment (`model/allowances.ts`).
     */
    waveHeight: number;
    /**
     * Route checks, repairs, departure windows and a planner's searches run in a worker thread
     * of their own rather than on the server's (`request-thread.ts`); undefined reads as true.
     */
    ownThread: boolean;
  };
}

export interface WfsConfig {
  url: string;
  /**
   * Read the WFS through signalk-charts-provider-simple's local WFS proxy when
   * it serves one (`charts-provider-wfs.ts`); undefined reads as true.
   */
  viaChartsProvider?: boolean;
  /** Half-width of the box downloaded around the vessel, km. */
  radiusKm: number;
  /** CATZOC assumed for WFS depths, 1–6; the WFS states none. */
  catzoc: number;
}

export interface OdcConfig {
  /** CATZOC assumed for Open Data Charts depths, 1–6; the charts state none. */
  catzoc: number;
  /** Which of the charts' dredged and swept areas are read as dredged (`ingest/odc.ts`). */
  dredged: OdcDredged;
}

export interface WaterLevelConfig {
  source: "none" | "manual" | "signalk-tide" | "fmi" | "s104";
  /** Manual height above chart datum, metres. */
  height: number;
  /** σ of the manual or Signal K tide height, metres. */
  sigma: number;
  /** FMI and S-104 refresh interval, seconds. */
  updateInterval: number;
  /** The least σ an S-104 level takes, metres; raises the source's own and the defaults. */
  s104Sigma: number;
  /** Defaults followed by the configured entries; a configured code replaces its default. */
  datums: DatumMapping[];
}

export const DEFAULT_ROUTE_CHECK = {
  speed: 2.5,
  xteLimit: 30,
  probability: 0.01,
  waveHeight: 0
} as const;

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
}

const DEG = Math.PI / 180;

/** A configured angle in degrees (or °/s) as radians; the radian fallback is kept exact. */
function degrees(n: Ranged, path: RangedPath, fallback: number): number {
  const d = n.num(path, fallback / DEG);
  return d === fallback / DEG ? fallback : d * DEG;
}

function parseDynamics(n: Ranged): DynamicsOptions {
  const d = DEFAULT_DYNAMICS;
  return {
    waveFactor: n.num("vessel.waveFactor", d.waveFactor),
    draftSigma: n.num("vessel.draftSigma", d.draftSigma),
    margin: n.num("vessel.margin", d.margin),
    airMargin: n.num("vessel.airMargin", d.airMargin)
  };
}

const SOURCES = ["none", "manual", "signalk-tide", "fmi", "s104"] as const;

function parseDatums(v: unknown, n: Ranged): DatumMapping[] {
  const configured = (Array.isArray(v) ? v : [])
    .map(record)
    .map((d, i) => ({ d, i }))
    .filter(
      ({ d }) =>
        typeof d.verdat === "number" &&
        Number.isInteger(d.verdat) &&
        (d.series === "mw" || d.series === "n2000")
    )
    .map(({ d, i }) => ({
      verdat: d.verdat as number,
      series: d.series as DatumMapping["series"],
      sigma: n.of(d.sigma, "waterLevel.datums.sigma", 0.05, `waterLevel.datums[${i}].sigma`)
    }));
  const codes = new Set(configured.map((d) => d.verdat));
  return [...DEFAULT_DATUMS.filter((d) => !codes.has(d.verdat)), ...configured];
}

function parseWaterLevel(w: Record<string, unknown>, n: Ranged): WaterLevelConfig {
  const source = SOURCES.find((s) => s === w.source) ?? "none";
  return {
    source,
    height: n.num("waterLevel.height", 0),
    sigma: n.num("waterLevel.sigma", 0.1),
    updateInterval: n.num("waterLevel.updateInterval", 600),
    s104Sigma: n.num("waterLevel.s104Sigma", 0),
    datums: parseDatums(w.datums, n)
  };
}

function parseLookahead(n: Ranged, style: WarningStyle): LookaheadOptions {
  const d = DEFAULT_LOOKAHEAD;
  const p = WARNING_PRESETS[style];
  // A replaced level or window is named with its value after this ordering (`settle`).
  const alert = n.num("lookahead.alertRisk", p.alertRisk);
  const warn = n.num("lookahead.warnRisk", p.warnRisk, (v) => Math.max(alert, v));
  const alarm = n.num("lookahead.alarmRisk", p.alarmRisk, (v) => Math.max(warn, v));
  const alarmWithin = n.num("lookahead.alarmWithin", p.alarmWithin);
  return {
    ...d,
    distance: n.num("lookahead.distance", p.distance),
    minHorizon: n.num("lookahead.minHorizon", d.minHorizon),
    positionBuffer: n.num("lookahead.positionBuffer", d.positionBuffer),
    kp: n.num("lookahead.kp", d.kp),
    sigmaCog: degrees(n, "lookahead.sigmaCog", d.sigmaCog),
    sigmaRot: degrees(n, "lookahead.sigmaRot", d.sigmaRot),
    maxTurnRate: degrees(n, "lookahead.maxTurnRate", d.maxTurnRate),
    thresholds: { alert, warn, alarm },
    // A window for a more severe state wider than a milder one's would skip the milder state.
    warnWithin: n.num("lookahead.warnWithin", p.warnWithin, (v) => Math.max(v, alarmWithin)),
    alarmWithin,
    certainWithin: n.num("lookahead.certainWithin", p.certainWithin, (v) =>
      Math.min(v, alarmWithin)
    )
  };
}

function parseLivechart(l: Record<string, unknown>, n: Ranged): LivechartConfig | undefined {
  if (l.enabled !== true) {
    return undefined;
  }
  const below = l.source === "belowTransducer";
  return {
    source: {
      path: below ? "environment.depth.belowTransducer" : "environment.depth.belowSurface",
      transducerDepth: n.num("livechart.transducerDepth", 0),
      forward: n.num("livechart.forward", 0),
      starboard: n.num("livechart.starboard", 0)
    },
    writeNotes: l.writeNotes !== false,
    csb: {
      id: str(l.vesselId) ?? "anonymous",
      idType: l.vesselIdType === "MMSI" || l.vesselIdType === "IMO" ? l.vesselIdType : "Other",
      sounderMake: str(l.sounderMake),
      sounderModel: str(l.sounderModel)
    }
  };
}

/** CATZOC letters as configured, to S-57 codes. */
const CATZOC_CODES: Record<string, number> = { A1: 1, A2: 2, B: 3, C: 4, D: 5, U: 6 };

function parseWfs(w: Record<string, unknown>, n: Ranged): WfsConfig | undefined {
  if (w.enabled !== true) {
    return undefined;
  }
  return {
    url: str(w.url) ?? DEFAULT_WFS_URL,
    viaChartsProvider: w.viaChartsProvider !== false,
    radiusKm: n.num("wfs.radiusKm", 10),
    catzoc: catzocCode(w.catzoc, 3)
  };
}

/** The CATZOC code of a setting's letter; `fallback` for none or an unknown one. */
function catzocCode(v: unknown, fallback: number): number {
  const key = str(v);
  return key !== undefined && Object.hasOwn(CATZOC_CODES, key)
    ? (CATZOC_CODES[key] ?? fallback)
    : fallback;
}

/** Off until turned on, as the Traficom WFS: the charts are not for navigation. */
function parseOdc(v: unknown): OdcConfig | undefined {
  const o = record(v);
  if (o.enabled !== true) {
    return undefined;
  }
  const dredged = (["all", "none"] as const).find((m) => m === o.dredgedAreas);
  return { catzoc: catzocCode(o.catzoc, 4), dredged: dredged ?? DEFAULT_DREDGED };
}

function parseGrounding(g: Record<string, unknown>, n: Ranged): GroundingOptions | undefined {
  if (g.enabled !== true) {
    return undefined;
  }
  return {
    imuPath: str(g.imuPath),
    decelThreshold: n.num("groundingDetector.decelThreshold", DEFAULT_GROUNDING.decelThreshold)
  };
}

/** 0 builds every cell; a box smaller than the WFS minimum is raised to it, not reset to 10 km. */
function boxRadius(n: Ranged): number {
  return n.num("boxRadiusKm", 10, (km) => (km === 0 ? 0 : Math.max(WFS_LIMITS.minRadiusKm, km)));
}

export function parseConfig(raw: unknown): PluginConfig {
  return parseConfigNoted(raw).config;
}

/**
 * The configuration, and each saved value it replaced: a number out of its range (`RANGES`),
 * toward caution, or a value of the wrong type, by its default.
 */
export function parseConfigNoted(raw: unknown): { config: PluginConfig; replaced: string[] } {
  const r = record(raw);
  const n = new Ranged(r);
  const rc = record(r.routeCheck);
  const style = warningStyle(r.warningStyle);
  const config: PluginConfig = {
    indexDir: str(r.indexDir),
    chartsProviderEnc: r.chartsProvider === CHARTS_PROVIDER_ID ? ALL_COLLECTIONS : undefined,
    rebuildIndex: r.rebuildIndex === true,
    leafZoom: n.num("leafZoom", 20),
    boxRadiusKm: boxRadius(n),
    boxMaxRadiusKm: n.num("boxMaxRadiusKm", 0),
    warningStyle: style,
    vessel: {
      draft: n.num("vessel.draft", undefined),
      length: n.num("vessel.length", undefined),
      beam: n.num("vessel.beam", undefined),
      airHeight: n.num("vessel.airHeight", undefined)
    },
    dynamics: parseDynamics(n),
    waterLevel: parseWaterLevel(record(r.waterLevel), n),
    lookahead: parseLookahead(n, style),
    livechart: parseLivechart(record(r.livechart), n),
    mooringZones: (Array.isArray(r.mooringZones) ? r.mooringZones : [])
      .map(str)
      .filter((id): id is string => id !== undefined),
    groundingDetector: parseGrounding(record(r.groundingDetector), n),
    wfs: parseWfs(record(r.wfs), n),
    openDataCharts: parseOdc(r.openDataCharts),
    routeCheck: {
      speed: n.num("routeCheck.speed", DEFAULT_ROUTE_CHECK.speed),
      xteLimit: n.num("routeCheck.xteLimit", DEFAULT_ROUTE_CHECK.xteLimit),
      probability: n.num("routeCheck.probability", DEFAULT_ROUTE_CHECK.probability),
      waveHeight: n.num("routeCheck.waveHeight", DEFAULT_ROUTE_CHECK.waveHeight),
      ownThread: rc.ownThread !== false
    }
  };
  return { config, replaced: n.replaced };
}

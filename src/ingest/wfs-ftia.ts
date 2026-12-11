import type { Bbox, WfsFeature } from "./wfs-fetch";
import { limiter, num, readableLine, retried } from "./wfs-fetch";
import { fetchLayer } from "./wfs-pages";
import type { WfsDownload } from "./wfs";
import { referenceOf } from "./fairway-gaps";
import type { FtiaLayers, FtiaObject } from "./ftia-contract";
import { contractObjects, firstPoint, FTIA_LAYERS, GEOMETRY_READ } from "./ftia-contract";
import type { GeoJsonFeatureCollection, GeoJsonGeometry } from "./s57-geojson";
import { toParts } from "./s57-geojson";

/**
 * What the cell takes from the Finnish Transport Infrastructure Agency's open WFS (CC BY 4.0)
 * besides the Traficom depths: the fairway areas swept to a depth, and the register's objects
 * Open Data Charts makes of the same layers (`ingest/ftia-contract.ts`): navigation lines, a
 * planner's preference, with the draft each is laid out for and the depth it is swept to;
 * leading lines; restriction areas; and bridges at the lowest clearance the bridge register and
 * the waterway signs state, drawn across the line under them.
 */

const FTIA_LINES = FTIA_LAYERS.lines[0];
/** The FTIA's fairway areas, each with the depth it is swept to (`haraussyvyys`). */
const FTIA_AREAS = "vesivaylatiedot:vaylaalueet_uusi";
/** The register's layers read besides the lines: a fairway's names and class, its rules, bridges. */
const REGISTER_LAYERS = [
  "register",
  "leading",
  "restrictions",
  "signs",
  "bridges",
  "opening"
] as const;

/**
 * `get`, tried again when it fails for a download that asks for it (`WfsDownload.retry`, a
 * planning box): without its swept areas a fairway reads at its charted depth and a plan that
 * needs it finds no way, with nothing to say a layer was dropped.
 */
const again = <T>(d: WfsDownload, get: () => Promise<T>): Promise<T> =>
  d.retry ? retried(get, d.signal) : get();

/**
 * The navigation lines meeting `bbox`, as the FTIA serves them, or undefined when its WFS fails:
 * they are a planner's preference, never a depth, so a cell is written without them rather than
 * not at all.
 */
export async function fetchLines(d: WfsDownload, bbox: Bbox): Promise<WfsFeature[] | undefined> {
  if (d.linesUrl === undefined) {
    return [];
  }
  const { linesUrl } = d;
  const get = (): Promise<WfsFeature[]> =>
    fetchLayer({
      fetch: d.fetch,
      base: linesUrl,
      typeName: FTIA_LINES,
      bbox,
      limit: limiter(1),
      sortBy: FTIA_LAYERS.lines[1],
      ...(d.signal && { signal: d.signal })
    });
  try {
    // A malformed line would fail the cell's whole index build: one that cannot be read is left out.
    return (await again(d, get)).filter(readableLine);
  } catch (err) {
    if (d.signal?.aborted) {
      throw err;
    }
    return undefined;
  }
}

/**
 * The register's other layers meeting `bbox` (`REGISTER_LAYERS`), one after the other; a layer
 * whose read fails is left empty and named in `failed`. Its objects then are not in the cell: a
 * leg over the cell is advisory whatever it holds, and says that the charts' bridges may not be
 * all there are (`engine/rule-check.ts`).
 */
export async function fetchRegister(
  d: WfsDownload,
  bbox: Bbox
): Promise<{ layers: FtiaLayers; failed: string[] }> {
  const layers: FtiaLayers = {};
  const failed: string[] = [];
  if (d.linesUrl === undefined) {
    return { layers, failed };
  }
  const { linesUrl } = d;
  for (const name of REGISTER_LAYERS) {
    const [typeName, sortBy] = FTIA_LAYERS[name];
    const get = (): Promise<WfsFeature[]> =>
      fetchLayer({
        fetch: d.fetch,
        base: linesUrl,
        typeName,
        bbox,
        limit: limiter(1),
        sortBy,
        ...(d.signal && { signal: d.signal })
      });
    try {
      layers[name] = await again(d, get);
    } catch (err) {
      if (d.signal?.aborted) {
        throw err;
      }
      layers[name] = [];
      failed.push(name);
    }
  }
  return { layers, failed };
}

/** Features the cell left out because their geometry cannot be read, with the first reason. */
export interface Malformed {
  count: number;
  first: string;
}

/** The register's objects written, its layers whose read failed, and its features left out. */
export interface RegisterCounts {
  objects: number;
  failed?: string[];
  malformed?: Malformed;
}

/** Why the index cannot read `geometry` (`toParts`), or undefined when it can. */
function unreadable(geometry: unknown): string | undefined {
  try {
    return toParts(geometry as GeoJsonGeometry | null).length > 0 ? undefined : "no geometry";
  } catch (err) {
    return (err as Error).message;
  }
}

/**
 * Why the contract cannot read what it reads of a feature of a layer (`GEOMETRY_READ`), or
 * undefined when it can: the whole geometry where it is written, else its first position.
 */
const unread = (layer: keyof typeof GEOMETRY_READ, geometry: unknown): string | undefined =>
  GEOMETRY_READ[layer] === "written"
    ? unreadable(geometry)
    : firstPoint(geometry as Parameters<typeof firstPoint>[0]) === undefined
      ? "no first position of two finite numbers"
      : undefined;

/**
 * The register's objects (`contractObjects`) the cell can hold. A feature whose geometry the
 * contract cannot read as it reads its layer (`GEOMETRY_READ`) is left out before the contract:
 * a line, leading line, restriction or opening bridge whose geometry the index cannot read (no
 * coordinates, an empty multi-geometry, a ring of three positions, a geometry collection), a
 * bridge or clearance sign with no first position. A bridge or sign is kept with any geometry
 * after its first position: that is all the contract reads of it, and a lower clearance it
 * states is never lost. An object the contract makes that the index cannot read is left out
 * after it. Each is counted in `malformed` with the first reason: written, it would fail the
 * cell's index build and with it the box, ENC cells included. `failed` names the layers whose
 * read failed (`failedReads`), and "objects" when the contract throws all the same: the
 * register is then left out.
 */
export function registerObjects(
  layers: FtiaLayers,
  failedReads: readonly string[] = []
): { objects: FtiaObject[]; counts: RegisterCounts } {
  const malformed: Malformed = { count: 0, first: "" };
  // Every return is made here, so none drops a count: `failed` and `malformed` each present
  // exactly when there is something in it.
  const result = (objects: FtiaObject[], failed: readonly string[]) => ({
    objects,
    counts: {
      objects: objects.length,
      ...(failed.length > 0 && { failed: [...failed] }),
      ...(malformed.count > 0 && { malformed })
    }
  });
  const keep = (where: string, why: string | undefined): boolean => {
    if (why !== undefined && malformed.count++ === 0) {
      malformed.first = `${where}: ${why}`;
    }
    return why === undefined;
  };
  const readable: FtiaLayers = { ...layers };
  for (const name of Object.keys(GEOMETRY_READ) as (keyof typeof GEOMETRY_READ)[]) {
    readable[name] = layers[name]?.filter((f, i) =>
      keep(`${name} ${String(f.id ?? i)}`, unread(name, f.geometry))
    );
  }
  let made: FtiaObject[];
  try {
    made = contractObjects(readable);
  } catch (err) {
    return result([], [...failedReads, `objects (${(err as Error).message})`]);
  }
  const objects = made.filter((o) => keep(`${o.class} ${o.id}`, unreadable(o.geometry)));
  return result(objects, failedReads);
}

/**
 * The cell's layers of the register's objects: navigation lines as `NAVLINE`, the lines a
 * planner keeps to, the rest by their S-57 class; each object's id is its LNAM, as on Open Data
 * Charts, so a line both hold is listed once (`planning-objects.ts`).
 */
export function registerLayers(
  objects: readonly FtiaObject[]
): Record<string, GeoJsonFeatureCollection> {
  const out: Record<string, GeoJsonFeatureCollection> = {};
  for (const o of objects) {
    const layer = o.class === "RECTRC" ? "NAVLINE" : o.class;
    const collection = (out[layer] ??= { type: "FeatureCollection", features: [] });
    collection.features.push({
      type: "Feature",
      geometry: o.geometry as GeoJsonFeatureCollection["features"][number]["geometry"],
      properties: { ...o.properties, LNAM: o.id }
    });
  }
  return out;
}

const isPosition = (p: unknown): boolean =>
  Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);

const isRing = (r: unknown): boolean => Array.isArray(r) && r.length >= 4 && r.every(isPosition);

const isPolygon = (rings: unknown): boolean =>
  Array.isArray(rings) && rings.length > 0 && rings.every(isRing);

/**
 * Whether `g` is a Polygon or MultiPolygon whose rings each hold four or more finite positions.
 * A swept area is optional, so a malformed one is left out rather than fail the clip, the fairway
 * gaps or the cell's index build; without it the depth area stands alone, which is never deeper.
 */
function readableArea(g: WfsFeature["geometry"]): boolean {
  if (g?.type === "Polygon") {
    return isPolygon(g.coordinates);
  }
  const c = g?.type === "MultiPolygon" ? g.coordinates : undefined;
  return Array.isArray(c) && c.length > 0 && c.every(isPolygon);
}

/**
 * A fairway area swept to a depth, as a dredged area of the cell at that depth. The Traficom
 * WFS charts a fairway as part of the depth area around it (one 0–3 m area over a channel
 * swept to 2.7 m): the area gives way to it (`spatial/pyramid-build.ts`), as an ENC's depth
 * areas and dredged areas never overlap. Soundings and rocks inside it still count.
 */
function sweptArea(f: WfsFeature): WfsFeature | undefined {
  const depth = num(f.properties?.haraussyvyys);
  if (depth === undefined || depth <= 0 || !readableArea(f.geometry)) {
    return undefined;
  }
  return {
    ...f,
    properties: {
      DRVAL1: depth,
      IDENTIFIER: `FTIA-VA-${String(f.properties?.id ?? "")}`,
      // The gaps compare it with the lines' (`fairway-gaps.ts`); the cell's DRGARE drops it.
      vertaustaso: referenceOf(f)
    }
  };
}

/**
 * The FTIA's fairway areas swept to a depth meeting `bbox`, or none when its WFS fails: the
 * depth areas then stand alone, which is never deeper.
 */
export async function fetchSweptAreas(d: WfsDownload, bbox: Bbox): Promise<WfsFeature[]> {
  if (d.linesUrl === undefined) {
    return [];
  }
  const { linesUrl } = d;
  const get = (): Promise<WfsFeature[]> =>
    fetchLayer({
      fetch: d.fetch,
      base: linesUrl,
      typeName: FTIA_AREAS,
      bbox,
      limit: limiter(1),
      sortBy: "id",
      ...(d.signal && { signal: d.signal })
    });
  try {
    const features = await again(d, get);
    return features.map(sweptArea).filter((f): f is WfsFeature => f !== undefined);
  } catch (err) {
    if (d.signal?.aborted) {
      throw err;
    }
    return [];
  }
}

/**
 * The FTIA's navigation lines, swept areas and register of the download's box, read from now on; `stop`
 * ends the reads when the depths fail, whose error is then the download's.
 */
export function fairwayLayers(d: WfsDownload): {
  read: Promise<[WfsFeature[] | undefined, WfsFeature[], { layers: FtiaLayers; failed: string[] }]>;
  stop: (reason: unknown) => void;
} {
  const failed = new AbortController();
  const signal = d.signal ? AbortSignal.any([d.signal, failed.signal]) : failed.signal;
  const own = { ...d, signal };
  const read = Promise.all([
    fetchLines(own, d.bbox),
    fetchSweptAreas(own, d.bbox),
    fetchRegister(own, d.bbox)
  ]);
  // Awaited after the depths: a rejection before that, or after `stop`, is not left unhandled.
  read.catch(() => undefined);
  return { read, stop: (reason) => failed.abort(reason) };
}

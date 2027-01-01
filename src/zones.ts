import { append } from "./foundation/arrays";
import type { Clock } from "./clock";
import type { Zone } from "./engine/mooring";
import type { LonLat } from "./foundation/geo";

/**
 * Mooring zones (plan §4.12), silent areas to the user, are Signal K `regions`
 * resources, drawn on the plotter like any region or around the boat by
 * `POST /berth`, and chosen in the configuration. A region that cannot be read
 * is reported, never silently skipped; one deleted on the plotter is forgotten.
 */

/**
 * What the berth button writes on its region, and knows it by: a region with another text is the
 * skipper's own, and the button never deletes it.
 */
export const BERTH_TEXT = "Under-keel alarms are silent here while the boat is moored";

function ringOf(coords: unknown): LonLat[] | undefined {
  if (!Array.isArray(coords) || coords.length < 4) {
    return undefined;
  }
  const ring: LonLat[] = [];
  for (const p of coords as unknown[]) {
    const [lon, lat] = Array.isArray(p) ? (p as unknown[]) : [];
    if (typeof lon !== "number" || typeof lat !== "number" || !Number.isFinite(lon + lat)) {
      return undefined;
    }
    ring.push([lon, lat]);
  }
  const [first, last] = [ring[0], ring[ring.length - 1]];
  // A ring that is not closed is not GeoJSON; dropping its last point would lose a vertex.
  if (first?.[0] !== last?.[0] || first?.[1] !== last?.[1]) {
    return undefined;
  }
  return ring.slice(0, -1);
}

/** One zone per Polygon of a region resource's Polygon or MultiPolygon, holes kept. */
export function zonesFromRegion(id: string, region: unknown): Zone[] {
  const r = region as {
    name?: unknown;
    description?: unknown;
    feature?: { geometry?: { type?: unknown; coordinates?: unknown } };
  } | null;
  const name = typeof r?.name === "string" && r.name !== "" ? r.name : id;
  const g = r?.feature?.geometry;
  const polygons =
    g?.type === "Polygon"
      ? [g.coordinates]
      : g?.type === "MultiPolygon"
        ? (g.coordinates as unknown[])
        : [];
  const parsed = (Array.isArray(polygons) ? polygons : []).map((p) =>
    Array.isArray(p) && p.length > 0 ? (p as unknown[]).map(ringOf) : [undefined]
  );
  if (parsed.length === 0 || parsed.some((rings) => rings.some((r) => r === undefined))) {
    throw new Error(`region ${id} has no valid Polygon or MultiPolygon geometry`);
  }
  return (parsed as LonLat[][][]).map(([polygon, ...holes]) => ({
    name,
    polygon: polygon as LonLat[],
    holes,
    ...(r?.description === BERTH_TEXT ? { berth: id } : {})
  }));
}

/** The zones of the regions `ids` names, and those of `ids` the server has no region for. */
export async function loadZones(
  ids: readonly string[],
  listRegions: () => Promise<Record<string, unknown>>
): Promise<{ zones: Zone[]; errors: string[]; missing: string[] }> {
  const zones: Zone[] = [];
  const errors: string[] = [];
  let regions: Record<string, unknown> = {};
  try {
    // With none chosen, a server that stores no regions is no error.
    regions = ids.length > 0 ? await listRegions() : {};
  } catch (err) {
    return { zones, errors: [`silent areas not read: ${(err as Error).message}`], missing: [] };
  }
  for (const id of ids.filter((id) => id in regions)) {
    try {
      append(zones, zonesFromRegion(id, regions[id]));
    } catch (err) {
      errors.push(`silent area ${id}: ${(err as Error).message}`);
    }
  }
  return { zones, errors, missing: ids.filter((id) => !(id in regions)) };
}

/** How often the zones are read, so a region moved or deleted on the plotter counts without a restart. */
export const READ_ZONES_MS = 60_000;

export interface ZoneWatch {
  /** Reads the zones now. */
  read(): Promise<void>;
  stop(): void;
}

/**
 * Gives the zones of the regions `ids` names to `use`, now and every READ_ZONES_MS. `deleted` are
 * those missing at two reads in a row: at one, as at a server start, their storage may be late.
 */
export function watchZones(
  ids: () => readonly string[],
  listRegions: () => Promise<Record<string, unknown>>,
  clock: Pick<Clock, "setInterval" | "clearInterval">,
  use: (found: { zones: Zone[]; errors: string[]; deleted: string[] }) => void
): ZoneWatch {
  let stopped = false;
  let reads = 0;
  let missed: readonly string[] = [];
  const read = async (): Promise<void> => {
    const turn = ++reads;
    const { missing, ...found } = await loadZones(ids(), listRegions);
    // A slow read must not undo a later one, nor reach a later start.
    if (!stopped && turn === reads) {
      const deleted = missing.filter((id) => missed.includes(id));
      missed = missing;
      use({ ...found, deleted });
    }
  };
  void read();
  const timer = clock.setInterval(() => void read(), READ_ZONES_MS);
  return {
    read,
    stop() {
      stopped = true;
      clock.clearInterval(timer);
    }
  };
}

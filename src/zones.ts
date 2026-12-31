import { append } from "./foundation/arrays";
import type { Clock } from "./clock";
import type { Zone } from "./engine/mooring";
import type { LonLat } from "./foundation/geo";

/**
 * Mooring zones (plan §4.8) are Signal K `regions` resources, drawn on the
 * plotter like any region or around the boat by `POST /berth`, and chosen in
 * the configuration. A region that cannot be read is reported, never silently
 * skipped.
 */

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
    holes
  }));
}

export async function loadZones(
  ids: readonly string[],
  getRegion: (id: string) => Promise<unknown>
): Promise<{ zones: Zone[]; errors: string[] }> {
  const zones: Zone[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    try {
      append(zones, zonesFromRegion(id, await getRegion(id)));
    } catch (err) {
      errors.push(`mooring zone ${id}: ${(err as Error).message}`);
    }
  }
  return { zones, errors };
}

/** How often the zones are read, so a region moved or deleted on the plotter counts without a restart. */
export const READ_ZONES_MS = 60_000;

export interface ZoneWatch {
  /** Reads the zones now. */
  read(): Promise<void>;
  stop(): void;
}

/** Gives the zones of the regions `ids` names to `use`, now and every READ_ZONES_MS. */
export function watchZones(
  ids: () => readonly string[],
  getRegion: (id: string) => Promise<unknown>,
  clock: Pick<Clock, "setInterval" | "clearInterval">,
  use: (found: { zones: Zone[]; errors: string[] }) => void
): ZoneWatch {
  let stopped = false;
  let reads = 0;
  const read = async (): Promise<void> => {
    const turn = ++reads;
    const found = await loadZones(ids(), getRegion);
    // A slow read must not undo a later one, nor reach a later start.
    if (!stopped && turn === reads) {
      use(found);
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

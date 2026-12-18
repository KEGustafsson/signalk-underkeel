import type { CellInfo } from "./ingest/cells";
import type { Bbox } from "./ingest/wfs";
import type { RouteServiceDeps } from "./route-service";

/**
 * `over`, its water levels those of `region` itself where the source has levels by area
 * (`RouteServiceDeps.areaLevels`, plan §4.5): a plan is held to the water it crosses, whatever
 * the level around the vessel. Waits for the source to hold them; with S-104, `signal` aborted,
 * it asks no more of them.
 */
export async function inRegion(
  over: () => RouteServiceDeps,
  region: Bbox,
  cells: readonly CellInfo[] | undefined,
  signal?: AbortSignal
): Promise<() => RouteServiceDeps> {
  const levels = await over().areaLevels?.(region, cells, signal);
  if (!levels) {
    return over;
  }
  return () => {
    const d = over();
    return {
      ...d,
      waterLevel: levels.waterLevel,
      ...(d.highWater && { highWater: levels.highWater })
    };
  };
}

import type { CellInfo } from "./ingest/cells";
import type { Bbox } from "./ingest/wfs";
import { planned } from "./model/level-plan";
import { CHART_DATUM } from "./model/water-level";
import type { RouteServiceDeps } from "./route-service";
import { STOPPED_PLAN } from "./water-level-service";

/**
 * `over`, its water levels those of `region` itself where the source has levels by area
 * (`RouteServiceDeps.areaLevels`, plan §4.5): a plan is held to the water it crosses, whatever
 * the level around the vessel. Waits for the source to hold them; with S-104, `signal` aborted,
 * it asks no more of them. From a source with none by area the plan follows the source's own
 * levels while that source runs (`levelSource`); after it is replaced the plan is at chart
 * datum, marked, as one with levels by area is (`WaterLevelService.regionLevels`): a successor's
 * source may have levels by area that this plan never asked for.
 */
export async function inRegion(
  over: () => RouteServiceDeps,
  region: Bbox,
  cells: readonly CellInfo[] | undefined,
  signal?: AbortSignal
): Promise<() => RouteServiceDeps> {
  const prepared = over();
  const source = prepared.levelSource?.();
  const levels = await prepared.areaLevels?.(region, cells, signal);
  if (levels) {
    return () => {
      const d = over();
      return {
        ...d,
        waterLevel: levels.waterLevel,
        ...(d.highWater && { highWater: levels.highWater })
      };
    };
  }
  if (!prepared.levelSource) {
    return over;
  }
  const replaced = { ...CHART_DATUM, degraded: STOPPED_PLAN };
  const fixed = (): RouteServiceDeps["waterLevel"] =>
    planned(
      () => replaced,
      () => ({ fixed: replaced })
    );
  return () => {
    const d = over();
    if (d.levelSource?.() === source) {
      return d;
    }
    return { ...d, waterLevel: fixed(), ...(d.highWater && { highWater: fixed() }) };
  };
}

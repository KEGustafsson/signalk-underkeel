import type { Bbox } from "./ingest/wfs";
import { holds } from "./planning-region";
import type { RouteServiceDeps } from "./route-service";
import type { ChartIndex } from "./spatial/chart-index";
import { growBbox } from "./spatial/build-box";
import { MAX_CHART_BUFFER } from "./spatial/chart-position";

/** Whether a region prepared on the index in use is still served by it (`planning-api.ts`). */

/** `box` less the band inside its edge where a query still reads past it. */
const inside = (box: Bbox): Bbox => growBbox(box, -MAX_CHART_BUFFER / 1000);

/** Whether the chart box `box` judges every query in `region` on the charts. */
export const boxHolds = (box: Bbox, region: Bbox): boolean => {
  const b = inside(box);
  return b[0] < b[2] && b[1] < b[3] && holds(b, region);
};

/** The box the index in use was built in: the box service's, else the one saved with it. */
export const boxOf = (d: RouteServiceDeps): Bbox | undefined => d.chartBox?.() ?? d.indexBox?.();

const OFF_REGION = "the chart box around the vessel no longer covers the region; prepare it again";

/**
 * The route services over the index in use, while it still covers `region`. `on` is what the
 * region was prepared on: the index, and the box it was built in, none for a whole index.
 * While that index is in use it serves the region whatever box is named: the box service
 * names a new box while the index built in it is not yet in use. Once another index is in
 * use, its box must hold the region, also when a whole index was prepared. The index is held
 * weakly: a region kept after its index was replaced does not keep that index in memory.
 */
export function onIndexInUse(
  deps: () => RouteServiceDeps,
  region: Bbox,
  on: { index: WeakRef<ChartIndex>; box: Bbox | undefined }
) {
  return (): RouteServiceDeps => {
    const d = deps();
    if (d.index !== undefined && d.index === on.index.deref()) {
      return d;
    }
    const now = boxOf(d);
    const held = now === undefined ? on.box === undefined : boxHolds(now, region);
    return held ? d : { ...d, index: undefined, indexReason: OFF_REGION };
  };
}

import path from "path";
import type { Clock } from "./clock";
import type { PluginConfig } from "./config";
import { encStamp } from "./ingest/enc-wasm";
import { isS101File, isOdcS101Cell } from "./ingest/s101-cell";

/**
 * The S-101 cells signalk-charts-provider-simple serves, read in place through its
 * `chartsProviderS100` PropertyValue (that plugin's docs/s100.md): each S-101 chart lists its
 * cells with the absolute paths of the base cell and its updates. Charts Provider offers it
 * once per server process; `charts()` answers for the charts served at the time of the call.
 */

/** The PropertyValue Charts Provider offers its S-100 charts as. */
export const S100_PROPERTY = "chartsProviderS100";
/** The version of that offer read here. */
export const S100_API_VERSION = 1;
const S101_PRODUCT = "S-101";

/** The part of Charts Provider's `ChartsProviderS100Api` used here. */
export interface ChartsProviderS100Api {
  apiVersion: number;
  charts: () => { product: string; cells?: { paths: string[] }[] }[];
  onChange: (listener: (chartId?: string) => void) => () => void;
}

/** The part of the server's PropertyValues API used here. */
interface PropertyValues {
  onPropertyValues?: (
    name: string,
    cb: (history: ({ value: unknown } | undefined)[]) => void
  ) => () => void;
}

let offered: ChartsProviderS100Api | undefined;
const listeners = new Set<() => void>();

function isOffer(v: unknown): v is ChartsProviderS100Api {
  const o = v as Partial<ChartsProviderS100Api> | null;
  return (
    typeof o === "object" &&
    o !== null &&
    o.apiVersion === S100_API_VERSION &&
    typeof o.charts === "function" &&
    typeof o.onChange === "function"
  );
}

/**
 * Follows the offer: its last value, when it has the shape and version read here, is the one
 * `s101Cells` asks. An offer that appears or goes counts as a change of the cells. Returns the
 * call that stops following it and forgets the offer.
 */
export function watchChartsProviderS100(app: PropertyValues): () => void {
  if (typeof app.onPropertyValues !== "function") {
    return () => undefined;
  }
  const unsubscribe = app.onPropertyValues(S100_PROPERTY, (history) => {
    const last = history[history.length - 1]?.value;
    const next = isOffer(last) ? last : undefined;
    if (next !== offered) {
      offered = next;
      listeners.forEach((l) => l());
    }
  });
  return () => {
    unsubscribe();
    offered = undefined;
  };
}

/** The offer followed now, if any. */
export const chartsProviderS100 = (): ChartsProviderS100Api | undefined => offered;

/**
 * The S-101 base cells Charts Provider serves, each name once, in path order: an official cell
 * always, an Open Data Charts cell (advisory) only with `odc`. None without an offer, or when
 * it cannot be read.
 */
export function s101Cells(odc: boolean, api = offered): string[] {
  if (!isOffer(api)) {
    return [];
  }
  let charts: ReturnType<ChartsProviderS100Api["charts"]>;
  try {
    charts = api.charts();
  } catch {
    return [];
  }
  const files = new Map<string, string>();
  for (const chart of Array.isArray(charts) ? charts : []) {
    if (chart.product !== S101_PRODUCT) {
      continue;
    }
    for (const cell of chart.cells ?? []) {
      const base = cell.paths[0];
      const name = typeof base === "string" ? path.basename(base).toUpperCase() : "";
      if (isS101File(name) && (odc || !isOdcS101Cell(name)) && !files.has(name)) {
        files.set(name, base as string);
      }
    }
  }
  return [...files.values()].sort();
}

/** Each cell with the stamp of its files, so a cell changed at the same path counts as changed. */
function generation(cells: readonly string[]): string {
  return cells
    .map((f) => {
      try {
        return `${f} ${encStamp(f)}`;
      } catch {
        return `${f} unreadable`;
      }
    })
    .join("\n");
}

/**
 * Calls `onChange` once the S-101 cells `s101Cells(odc)` gives, or their files, differ from
 * `started` as they are when the watch starts, read
 * `settleMs` after Charts Provider last told of a change: it tells of every chart it adds,
 * changes or removes, and of its charts read again. Returns the call that stops watching.
 */
export function watchS101Cells(
  started: readonly string[],
  odc: boolean,
  clock: Clock,
  onChange: () => void,
  settleMs = 5_000
): () => void {
  const was = generation(started);
  let changedAt: number | undefined;
  let timer: unknown;
  let unsubscribe: (() => void) | undefined;
  const stopTimer = (): void => {
    if (timer !== undefined) {
      clock.clearInterval(timer);
      timer = undefined;
    }
  };
  const stop = (): void => {
    listeners.delete(follow);
    unsubscribe?.();
    unsubscribe = undefined;
    stopTimer();
  };
  const tick = (): void => {
    if (changedAt === undefined || clock.monotonic() - changedAt < settleMs) {
      return;
    }
    changedAt = undefined;
    stopTimer();
    if (generation(s101Cells(odc)) !== was) {
      stop();
      onChange();
    }
  };
  const changed = (): void => {
    changedAt = clock.monotonic();
    timer ??= clock.setInterval(tick, Math.max(1, Math.floor(settleMs / 5)));
  };
  function follow(): void {
    unsubscribe?.();
    unsubscribe = undefined;
    try {
      unsubscribe = offered?.onChange(changed);
    } catch {
      // An offer that cannot be followed is followed again when it is offered anew.
    }
    changed();
  }
  listeners.add(follow);
  follow();
  return stop;
}

/**
 * `cfg` with the S-101 cells it reads (`s101Cells`): those Charts Provider serves when its ENC
 * is the chart source, Open Data Charts cells among them while Open Data Charts depths are on.
 */
export function withS101Cells(cfg: PluginConfig, api = offered): PluginConfig {
  const { s101Cells: _none, ...rest } = cfg;
  const cells =
    cfg.chartsProviderEnc === undefined ? [] : s101Cells(cfg.openDataCharts !== undefined, api);
  return cells.length === 0 ? rest : { ...rest, s101Cells: cells };
}

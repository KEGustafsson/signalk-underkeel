import type { PilotageService } from "./pilotage-watch";
import type { ServerAPI } from "@signalk/server-api";
import type { AckStore } from "./ack-store";
import type { AckServiceDeps } from "./ack-service";
import { addAck, deleteAck, listAcks } from "./ack-service";
import { ukcStyle } from "./api/manifest";
import type { ApiProvider, ApiReply } from "./api/routes";
import { UkcTileChanges } from "./api/ukc-tile-changes";
import { UkcTileCache } from "./engine/ukc-tile-cache";
import type { PluginConfig } from "./config";
import { parseConfig } from "./config";
import type { EngineStatus } from "./foundation/state";
import type { IndexLoad } from "./index-loader";
import type { Clock } from "./clock";
import type { Monitor } from "./monitor";
import type { CellInfo } from "./ingest/cells";
import type { LevelPlan } from "./model/level-plan";
import { planned } from "./model/level-plan";
import { airHeightOf } from "./model/vessel";
import { CHART_DATUM } from "./model/water-level";
import { asNumber, selfValue } from "./nav-inputs";
import type { QueryServiceDeps } from "./query-service";
import type { RequestThread } from "./request-thread";
import { query, ukcTileChangesReply, ukcTileReply } from "./query-service";
import type { RouteServiceDeps } from "./route-service";
import type { RequestQueue } from "./request-queue";
import { REST } from "./request-queue";
import { departureWindowReply, routeCheck, routeRepair } from "./route-service";
import { statusReport } from "./status-report";
import type { LivechartService } from "./livechart-service";
import type { PlanningBoxes } from "./planning-box";
import { readBox } from "./spatial/build-box";
import type { WfsService } from "./wfs-service";
import { markBerth } from "./berth-service";
import { chooseZone, saveSettings, settingsReply } from "./settings-service";
import type { ZoneWatch } from "./zones";

/** The REST handlers bound to the plugin's current state (plan §4.10). */

export interface PluginState {
  monitor?: Monitor;
  load?: IndexLoad;
  config?: PluginConfig;
  acks?: AckStore;
  /** Keeps the monitor's mooring zones as they are drawn. */
  zones?: ZoneWatch;
  zoneErrors: string[];
  livechart?: LivechartService;
  wfs?: WfsService;
  /** Indexes built on request for regions past the chart box (`planning-box.ts`). */
  planning?: PlanningBoxes;
  /** The live fix held to the active route's swept legs (`pilotage-watch.ts`). */
  pilotage?: PilotageService;
  stopped: EngineStatus;
  /** The heavy REST work, aborted when the plugin stops. */
  requests: RequestQueue;
  /** The thread that work runs in, off the server's own (`request-thread.ts`). */
  thread?: RequestThread;
  /** The saved configuration as started, migrated to the current version. */
  options?: Record<string, unknown>;
  /** The server's callback that saves a configuration and restarts the plugin with it. */
  restart?: (config: object) => void;
  /** Each saved value the running configuration replaced (`parseConfigNoted`). */
  replaced?: string[];
}

const NOT_STARTED: ApiReply = { status: 503, body: { errors: ["plugin not started"] } };

function livechartReply(s: PluginState, body: (l: LivechartService) => unknown): ApiReply {
  return s.livechart
    ? { status: 200, body: body(s.livechart) }
    : { status: 404, body: { errors: ["living chart is off"] } };
}

/** The route services' view of the plugin's current state: REST and the planning API. */
/**
 * With no monitor running the level is unknown: chart datum stands in, marked so nothing
 * takes it as measured (a clearance, an own track sailable at it).
 */
const NO_LOW_WATER = { ...CHART_DATUM, degraded: "plugin not started" };
const NO_HIGH_WATER = NO_LOW_WATER;

export function routeDepsFor(
  app: Pick<ServerAPI, "resourcesApi" | "getSelfPath">,
  clock: Clock,
  s: PluginState
): RouteServiceDeps {
  // Each level function with its plan, for the request thread (`model/level-plan.ts`).
  const plan = (pick: "low" | "high", cells?: readonly CellInfo[]) => (): LevelPlan | undefined =>
    s.monitor ? s.monitor.levels.plan(pick, cells) : { fixed: NO_LOW_WATER };
  return {
    index: s.load?.index,
    indexReason: s.load?.reason ?? "plugin not started",
    config: s.config ?? parseConfig({}),
    vessel: () => s.monitor?.vessel(),
    ownTracks: () => s.livechart?.ownTracks() ?? [],
    airHeight: () =>
      airHeightOf({
        config: (s.config ?? parseConfig({})).vessel,
        signalk: { airHeight: asNumber(selfValue(app, "design.airHeight")) }
      }),
    waterLevel: planned(
      (start, end, at, area) => s.monitor?.waterLevelOver(start, end, at, area) ?? NO_LOW_WATER,
      plan("low")
    ),
    waterLevelFor: (cells) =>
      planned(
        (start, end, at, area) =>
          s.monitor?.levels.over(start, end, at, clock.now(), area, cells) ?? NO_LOW_WATER,
        plan("low", cells)
      ),
    highWater: planned(
      (start, end, at, area) =>
        s.monitor?.levels.highest(start, end, at, clock.now(), area) ?? NO_HIGH_WATER,
      plan("high")
    ),
    highWaterFor: (cells) =>
      planned(
        (start, end, at, area) =>
          s.monitor?.levels.highest(start, end, at, clock.now(), area, cells) ?? NO_HIGH_WATER,
        plan("high", cells)
      ),
    levelSource: () => s.monitor?.levels,
    areaLevels: async (region, cells, signal) => {
      const levels = await s.monitor?.levels.area(region, clock.now(), signal, cells);
      return (
        levels && {
          waterLevel: planned(
            (start, end) => levels.over(start, end, clock.now(), cells),
            () => levels.plan("low", cells)
          ),
          highWater: planned(
            (start, end) => levels.highest(start, end, clock.now(), cells),
            () => levels.plan("high", cells)
          )
        }
      );
    },
    getRoute: (id) => app.resourcesApi.getResource("routes", id),
    now: () => clock.now(),
    queue: s.requests,
    chartBox: () => s.wfs?.view().bbox,
    thread: () => s.thread,
    indexBox: () => (s.load?.indexDir === undefined ? undefined : readBox(s.load.indexDir)?.bbox)
  };
}

type BerthApp = Pick<ServerAPI, "resourcesApi" | "savePluginOptions">;

/** `POST /berth` for the boat as the plugin has it now. */
function berthReply(app: BerthApp, clock: Clock, s: PluginState): Promise<ApiReply> {
  return s.monitor
    ? markBerth({
        monitor: s.monitor,
        length: s.monitor.vessel()?.length ?? 0,
        regions: app.resourcesApi,
        choose: (id) => chooseZone(app, s, id),
        now: () => clock.now()
      })
    : Promise.resolve(NOT_STARTED);
}

export function apiFor(
  app: Pick<ServerAPI, "error" | "getSelfPath"> & BerthApp,
  clock: Clock,
  s: PluginState
): ApiProvider {
  const tileChanges = new UkcTileChanges();
  const tileCache = new UkcTileCache();
  const queryDeps = (): QueryServiceDeps => ({
    index: s.load?.index,
    indexReason: s.load?.reason ?? "plugin not started",
    config: s.config ?? parseConfig({}),
    vessel: () => s.monitor?.vessel(),
    levelRegimes: () => s.monitor?.levelRegimes() ?? { inside: CHART_DATUM },
    // As the look-ahead takes it: a stale wave height counts as missing.
    waveHeight: () => s.monitor?.waveHeight(),
    tileChanges,
    tileCache
  });
  /** A REST caller's: its jobs wait in the REST share of the queue. */
  const restDeps = (client: string | undefined): RouteServiceDeps => ({
    ...routeDepsFor(app, clock, s),
    queue: s.requests.for(REST, client)
  });
  const withAcks = (fn: (deps: AckServiceDeps) => ApiReply): ApiReply => {
    const m = s.monitor;
    if (!s.acks || !m) {
      return NOT_STARTED;
    }
    return fn({
      store: s.acks,
      current: () => m.last,
      heading: () => m.heading(),
      waterLevel: () => m.waterLevel(),
      draft: () => m.vessel()?.draft,
      now: () => clock.now(),
      error: (message) => app.error(message)
    });
  };
  return {
    status: (summary) =>
      statusReport({
        summary,
        load: s.load,
        monitor: s.monitor,
        stopped: s.stopped,
        now: clock.now(),
        zoneErrors: s.zoneErrors,
        livechart: s.livechart,
        wfs: s.wfs,
        thread: s.thread,
        replaced: s.replaced
      }),
    envelope: () =>
      s.monitor
        ? { rev: s.monitor.envelope.rev, envelope: s.monitor.envelope.envelope }
        : { rev: 0, envelope: { type: "FeatureCollection", features: [] } },
    routeCheck: (body, signal, client) => routeCheck(body, restDeps(client), signal),
    routeRepair: (body, signal, client) => routeRepair(body, restDeps(client), signal),
    departureWindow: (body, signal, client) => departureWindowReply(body, restDeps(client), signal),
    query: (body, signal, client) => query(body, queryDeps(), s.requests.for(REST, client), signal),
    ukcTile: (z, x, y) => ukcTileReply(z, x, y, queryDeps()),
    ukcTileChanges: (q) => ukcTileChangesReply(q, queryDeps()),
    ukcStyle,
    acks: () => withAcks(listAcks),
    addAck: (body) => withAcks((deps) => addAck(body, deps)),
    deleteAck: (id) => withAcks((deps) => deleteAck(id, deps)),
    markBerth: () => berthReply(app, clock, s),
    discrepancies: () => livechartReply(s, (l) => l.discrepancies()),
    csb: () =>
      s.livechart
        ? { status: 200, body: undefined, json: s.livechart.csb() }
        : livechartReply(s, () => undefined),
    settings: () => settingsReply(app, s),
    saveSettings: (body) => saveSettings(body, s, (message) => app.error(message))
  };
}

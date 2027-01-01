import type { Path, Plugin, PluginRouter, ServerAPI } from "@signalk/server-api";
import { mountAssets } from "./api/assets";
import { manifestProvider, PLUGIN_ID } from "./api/manifest";
import { registerRoutes } from "./api/routes";
import { parseConfigNoted } from "./config";
import { migrateConfig } from "./config-migrate";
import { adminSchema, flatten, formsFollowDependencies, UI_SCHEMA } from "./config-schema";
import type { SchemaHints } from "./config-schema";
import { schemaHints } from "./setup-checks";
import { forgetZones, persistMigration } from "./settings-service";
import type { EngineStatus } from "./foundation/state";
import { createStatus, PATHS } from "./foundation/state";
import type { IndexPlan } from "./index-loader";
import { cellSources, planIndex, sourceKeys } from "./index-loader";
import { pendingLoad, settleAtStart } from "./index-startup";
import type { Clock } from "./clock";
import { SYSTEM_CLOCK } from "./clock";
import { Monitor } from "./monitor";
import type { FetchLike } from "./model/fmi";
import type { PluginConfig } from "./config";
import type { ChartIndex } from "./spatial/chart-index";
import { PilotageService } from "./pilotage-watch";
import type { PluginState } from "./api-wiring";
import { apiFor, routeDepsFor } from "./api-wiring";
import { planningApi, registerPlanningApi } from "./planning-api";
import { RequestThread, spawnRequestThread } from "./request-thread";
import { RequestQueue } from "./route-service";
import { stoppedNotification } from "./notifications";
import { watchZones } from "./zones";
import { keepBlocksNearVessel } from "./block-keeper";
import { startLivechart } from "./livechart-service";
import type { IndexBuilder } from "./wfs-service";
import { workerBuilder } from "./wfs-service";
import { startBox, startPlanningBoxes } from "./wfs-wiring";
import type { SharedEncWatch } from "./shared-enc";
import { Disposables } from "./foundation/disposables";
import {
  ALL_COLLECTIONS,
  noteSharedCells,
  runningProviders,
  sharedEncApi,
  watchSharedCells,
  withSharedCells
} from "./shared-enc";
import {
  s101Cells,
  watchChartsProviderS100,
  watchS101Cells,
  withS101Cells
} from "./charts-provider-s100";
import { s101Readable } from "./ingest/s101-files";
import { watchChartsProviderWfs } from "./charts-provider-wfs";
import { watchChartTiles } from "./charts-provider-tiles";
import { watchS104 } from "./s104-offer";
import fs from "fs";
import path from "path";

// lib/index.js and src/index.ts both sit one level below package.json.
const VERSION = (
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "package.json"), "utf8")) as {
    version: string;
  }
).version;

/** The planning API over the plugin's current state and planning boxes. */
function planningApiOf(app: ServerAPI, clock: Clock, state: PluginState) {
  const deps = () => routeDepsFor(app, clock, state);
  return planningApi(deps, `signalk-underkeel ${VERSION}`, () => state.planning);
}

/** The pilotage watch (`pilotage-watch.ts`), run at each position `monitor` takes in. */
function pilotageFor(
  c: { app: ServerAPI; clock: Clock; config: PluginConfig; monitor: Monitor },
  index: () => ChartIndex | undefined
): PilotageService {
  const { app, clock, config } = c;
  const p = new PilotageService(
    app,
    PLUGIN_ID,
    () => config.lookahead,
    (m) => app.error(m)
  );
  p.attach(c.monitor, index, clock);
  return p;
}

/** The request thread, when it is on: started at the first request it can take, not here. */
function requestThreadFor(app: ServerAPI, config: PluginConfig): RequestThread | undefined {
  return config.routeCheck.ownThread
    ? new RequestThread(spawnRequestThread, (m) => app.error(m))
    : undefined;
}

/**
 * Releases what the start made (`owned`), last made first; one release that throws is logged
 * and the rest still run, so a save that fails cannot leave the monitor running.
 */
function stopPlugin(
  app: ServerAPI,
  clock: Clock,
  state: PluginState,
  owned: Disposables | undefined
): void {
  state.requests.abortAll("plugin stopped");
  owned?.release((err) => app.error(`stopping: ${(err as Error).message}`));
  // Without these the REST handlers would keep answering on the old index at chart datum, and
  // `POST /settings` would restart a stopped plugin.
  Object.assign(state, {
    thread: undefined,
    planning: undefined,
    wfs: undefined,
    livechart: undefined,
    pilotage: undefined,
    monitor: undefined,
    load: undefined,
    config: undefined,
    options: undefined,
    restart: undefined,
    replaced: undefined
  });
  state.stopped = createStatus("off", "plugin stopped", new Date(clock.now()));
  app.handleMessage(PLUGIN_ID, {
    updates: [
      {
        values: [
          { path: PATHS.state as Path, value: "off" },
          { path: PATHS.clearance as Path, value: null },
          { path: PATHS.clearanceSigma as Path, value: null },
          { path: PATHS.risk as Path, value: null },
          { path: PATHS.timeToShoal as Path, value: null },
          { path: PATHS.escapeHeading as Path, value: null },
          { path: PATHS.envelopeRev as Path, value: null },
          { path: PATHS.waterLevel as Path, value: null },
          { path: PATHS.notification as Path, value: stoppedNotification() }
        ]
      }
    ]
  });
}

/**
 * Restarts the plugin once the shared ENC cells it reads changed: a start compares them with the
 * saved index and rebuilds it when they did. A server without a restart callback logs instead.
 */
function watchShared(
  app: ServerAPI,
  clock: Clock,
  collection: string,
  restart: (() => void) | undefined,
  sameCells: ((root: string) => boolean) | undefined
): SharedEncWatch {
  return watchSharedCells(
    collection,
    clock,
    () => {
      if (restart) {
        restart();
      } else {
        app.error("the shared ENC cells changed; restart the plugin to index them");
      }
    },
    sameCells ? { sameCells } : {}
  );
}

/** The stamps of the S-57 cells under `dir`, as one string; undefined when it cannot be read. */
function cellsStamp(dir: string): string | undefined {
  try {
    return sourceKeys(cellSources(dir)).join("\n");
  } catch {
    return undefined;
  }
}

/**
 * Watches the charts provider's cells in use (`watchShared`). A provider publishing later the
 * cells read at start restarts nothing: the reason shown loses its note that it had not started.
 */

function watchAtStart(
  app: ServerAPI,
  clock: Clock,
  state: PluginState,
  plan: IndexPlan,
  restart: (() => void) | undefined
): SharedEncWatch | undefined {
  const { config, load } = state;
  const collection = config?.chartsProviderEnc;
  if (!config || collection === undefined) {
    return undefined;
  }
  const same = sameCellsAsStart(config.cellsDir, collection);
  const renote = (): void => {
    if ("load" in plan && state.load === load && load?.reason !== undefined) {
      const fresh = noteSharedCells(plan.load, config);
      state.load = fresh;
      if (!fresh.index && fresh.reason !== undefined) {
        state.monitor?.noIndex(fresh.reason);
      }
    }
  };
  const quiet =
    same &&
    ((root: string): boolean => {
      const unchanged = same(root);
      if (unchanged) {
        renote();
      }
      return unchanged;
    });
  return watchShared(app, clock, collection, restart, quiet);
}

/**
 * Whether a charts provider that publishes its store later than this plugin starts, as it does
 * once its charts are loaded, publishes the cells read at start: the same directory, the same
 * cells. Undefined when the provider was there at start, or nothing was read.
 */
function sameCellsAsStart(
  cellsDir: string | undefined,
  collection: string
): ((root: string) => boolean) | undefined {
  if (sharedEncApi() !== undefined || cellsDir === undefined) {
    return undefined;
  }
  const stamp = cellsStamp(cellsDir);
  if (stamp === undefined) {
    return undefined;
  }
  return (root) => {
    const dir = collection === ALL_COLLECTIONS ? root : path.join(root, collection);
    return path.resolve(dir) === path.resolve(cellsDir) && cellsStamp(dir) === stamp;
  };
}

/**
 * The admin form for this server: the essentials with expert settings
 * behind a checkbox where the admin UI forwards `dependencies`, every field
 * at once where it does not. The setup checks are decoration: a failure
 * there leaves them out rather than replace the form with the server's
 * error schema, which saving would write over the configuration.
 */
function formSchema(app: ServerAPI, state: PluginState): object {
  let hints: SchemaHints = {};
  try {
    hints = state.monitor ? schemaHints(app, state) : {};
  } catch (err) {
    app.error(`setup checks failed: ${(err as Error).message}`);
  }
  // The chart pulldown lists what Charts Provider shares also while this plugin is off.
  hints.enc ??= runningProviders();
  const schema = adminSchema(hints);
  const version = (app as { config?: { version?: unknown } }).config?.version;
  return formsFollowDependencies(version) ? schema : flatten(schema);
}

/** What a start is wired to. */
interface Wiring {
  app: ServerAPI;
  clock: Clock;
  state: PluginState;
  fetch: FetchLike;
  build: IndexBuilder;
}

/**
 * `configured` with the S-101 cells Charts Provider serves, followed until they change, which
 * restarts the plugin to index them.
 */
function followS101Cells(
  c: Wiring,
  own: Disposables,
  configured: PluginConfig,
  restart: (() => void) | undefined
): PluginConfig {
  own.defer(watchChartsProviderS100(c.app));
  if (s101Cells(true).length > 0 && !s101Readable()) {
    c.app.error(`S-101 cells need Node 22.18 or newer (this is ${process.version}); left out`);
    return configured;
  }
  const config = withS101Cells(configured);
  if (config.chartsProviderEnc !== undefined) {
    const odc = config.openDataCharts !== undefined;
    own.defer(
      watchS101Cells(config.s101Cells ?? [], odc, c.clock, () => {
        if (restart) {
          restart();
        } else {
          c.app.error("Charts Provider's S-101 cells changed; restart the plugin to index them");
        }
      })
    );
  }
  return config;
}

/** Starts the plugin on `config`, each resource listed in `own` as it is made. */
function begin(
  c: Wiring,
  own: Disposables,
  configured: PluginConfig,
  options: object,
  restart: ((config: object) => void) | undefined
): void {
  const { app, clock, state, fetch, build } = c;
  own.defer(watchChartTiles(app));
  own.defer(watchChartsProviderWfs(app));
  const config = followS101Cells(
    c,
    own,
    configured,
    restart && (() => restart(state.options ?? options))
  );
  own.defer(watchS104(app));
  const wfs = own.own(startBox({ app, clock, state, config, fetch, build, own }), (w) => w.stop());
  const planning = own.own(
    startPlanningBoxes({ app, clock, state, config, fetch, build, own }, wfs),
    (p) => p.stop()
  );
  const plan = planIndex(config, app.getDataDirPath(), wfs?.savedCells() ?? []);
  const load = "load" in plan ? noteSharedCells(plan.load, config) : pendingLoad(plan);
  const monitor = own.own(
    new Monitor(app, PLUGIN_ID, config, load.index, load.reason, clock, fetch),
    (m) => m.stop()
  );
  const pilotage = own.own(
    pilotageFor({ app, clock, config, monitor }, () => state.load?.index),
    (p) => p.stop()
  );
  monitor.chartBox = wfs && (() => wfs.view());
  keepBlocksNearVessel(monitor, () => state.load?.index, clock, config.lookahead);
  const livechart = startLivechart(own, app, clock, config, load.index, monitor);
  monitor.start();
  Object.assign(state, { config, load, monitor, livechart, wfs, zoneErrors: [] });
  Object.assign(state, { planning, pilotage, options, restart });
  state.thread = own.own(requestThreadFor(app, config), (t) => t.stop());
  if ("load" in plan) {
    wfs?.start();
  } else {
    own.own(settleAtStart({ app, clock, state, config, monitor, wfs, own }, plan, build), (s) =>
      s.abort()
    );
  }
  state.zones = own.own(
    watchZones(
      () => config.mooringZones,
      () => app.resourcesApi.listResources("regions", {}),
      clock,
      ({ zones, errors, deleted }) => {
        monitor.setZones(zones);
        errors.filter((e) => !state.zoneErrors.includes(e)).forEach((e) => app.error(e));
        state.zoneErrors = errors;
        if (deleted.length > 0) {
          forgetZones(app, state, deleted).catch((e: Error) =>
            app.error(`deleted mooring zones not dropped from the settings: ${e.message}`)
          );
        }
      }
    ),
    (z) => z.stop()
  );
  own.own(
    watchAtStart(app, clock, state, plan, restart && (() => restart(state.options ?? options))),
    (w) => w.stop()
  );
  mountAssets(app);
  app.registerResourceProvider(manifestProvider(VERSION));
  own.defer(registerPlanningApi(planningApiOf(app, clock, state)));
}

export = function underkeel(
  app: ServerAPI,
  clock: Clock = SYSTEM_CLOCK,
  fetch: FetchLike = globalThis.fetch,
  build: IndexBuilder = workerBuilder
): Plugin {
  const state: PluginState = {
    zoneErrors: [],
    stopped: createStatus("off", "plugin not started", new Date(clock.now())),
    requests: new RequestQueue()
  };
  /** What the running start made, released by `stop`. */
  let owned: Disposables | undefined;

  return {
    id: PLUGIN_ID,
    name: "Under-Keel Awareness",
    description:
      "Look-ahead grounding risk, route checks and a living chart. Advisory only: not for navigation.",

    schema: () => formSchema(app, state),
    uiSchema: UI_SCHEMA,

    start(options: unknown, restart?: (config: object) => void): void {
      const migration = migrateConfig(options);
      persistMigration(app, options, migration);
      const parsed = parseConfigNoted(migration.config);
      const config = withSharedCells(parsed.config, app.getDataDirPath());
      parsed.replaced.forEach((r) => app.error(`setting replaced: ${r}`));
      // A start without a stop before it: what the last made goes first.
      owned?.release((err) => app.error(`stopping: ${(err as Error).message}`));
      const own = (owned = new Disposables());
      try {
        begin({ app, clock, state, fetch, build }, own, config, migration.config, restart);
        state.replaced = parsed.replaced;
      } catch (err) {
        stopPlugin(app, clock, state, own);
        owned = undefined;
        throw err;
      }
    },

    stop(): void {
      stopPlugin(app, clock, state, owned);
      owned = undefined;
    },

    registerWithRouter(router: PluginRouter): void {
      registerRoutes(router, apiFor(app, clock, state), (message) => app.error(message));
    }
  };
};

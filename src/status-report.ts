import { berthHere, offersBerth } from "./berth-service";
import { publicReason } from "./foundation/public-text";
import { overlayNote } from "./ingest/cells";
import type { EngineStatus } from "./foundation/state";
import type { IndexLoad } from "./index-loader";
import type { Monitor } from "./monitor";
import type { RequestThread } from "./request-thread";
import type { LivechartService } from "./livechart-service";
import type { WfsService } from "./wfs-service";

/** The silent areas, and what `/berth` can do where the boat lies. */
function areaSection(m: Monitor | undefined, errors: string[] | undefined): object {
  return {
    loaded: m?.zones.map((z) => z.name) ?? [],
    errors: publicTexts(errors),
    // Whether `POST` would silence what sounds now, and the marked berth `DELETE` removes.
    offer: m !== undefined && offersBerth(m),
    berth: (m && berthHere(m)?.name) ?? null
  };
}

/** Body of `GET /status`: engine state, index provenance and look-ahead summary; `?summary` without the per-cell lists. */

/** Why there is no index, or what there is to say of it: its notes and the overlays passed over. */
function indexReason(
  load: IndexLoad | undefined,
  monitor: Monitor | undefined
): string | undefined {
  const index = load?.index;
  if (index) {
    const notes = [publicReason(load.reason), overlayNote(index.catalogue.cells)];
    return notes.filter((n) => n !== undefined).join("; ") || undefined;
  }
  // The engine's reason is why, and follows a first box build as it runs.
  return publicReason(monitor?.last.state === "off" ? monitor.last.reason : load?.reason);
}

function indexSection(
  load: IndexLoad | undefined,
  monitor: Monitor | undefined,
  summary: boolean
): Record<string, unknown> {
  const index = load?.index;
  return {
    loaded: index !== undefined,
    built: load?.built ?? false,
    reason: indexReason(load, monitor),
    nodes: index?.pyramid.count ?? 0,
    hazards: index?.hazards.size ?? 0,
    ...(summary ? {} : { cells: index?.catalogue.cells ?? [] })
  };
}

function monitorSection(m: Monitor, summary: boolean): Record<string, unknown> {
  const { datums, ...waterLevel } = m.waterLevelStatus();
  return {
    engine: {
      state: m.last.state,
      reason: publicReason(m.last.reason),
      since: new Date(m.since).toISOString()
    },
    lookahead: {
      clearance: m.last.clearance,
      timeToShoal: m.last.timeToShoal,
      horizon: m.last.horizon,
      envelopeRev: m.envelope.rev
    },
    vessel: m.vesselNotes,
    waterLevel: summary ? waterLevel : { ...waterLevel, datums },
    integrity: m.integrityResult ?? null
  };
}

export function statusReport(s: {
  load: IndexLoad | undefined;
  monitor: Monitor | undefined;
  zoneErrors?: string[];
  livechart?: LivechartService;
  wfs?: WfsService;
  /** The request thread (`request-thread.ts`); none when the setting turns it off. */
  thread?: RequestThread;
  /** Each saved value the running configuration replaced (`parseConfigNoted`). */
  replaced?: string[];
  stopped: EngineStatus;
  now: number;
  /**
   * Leave out the lists that grow with the cells (`index.cells`,
   * `waterLevel.datums`), for a client that polls the status often.
   */
  summary?: boolean;
}): unknown {
  const summary = s.summary ?? false;
  const wfs = s.wfs?.status();
  return {
    ...(s.monitor ? monitorSection(s.monitor, summary) : { engine: s.stopped, vessel: [] }),
    ...settingsSection(s.replaced),
    index: indexSection(s.load, s.monitor, summary),
    livechart: s.livechart?.status() ?? null,
    wfs: wfs && s.wfs?.downloads ? { ...wfs, lastError: publicReason(wfs.lastError) } : null,
    chartBox: s.wfs ? boxSection(s.wfs) : null,
    mooringZones: areaSection(s.monitor, s.zoneErrors),
    // "running" once a request has used it, "idle" before, "off" when route work runs on the
    // server's thread: turned off, no worker to start, or stopped after it died three times.
    requestThread: s.thread?.state() ?? "off",
    checkedAt: new Date(s.now).toISOString()
  };
}

/**
 * Lines of server text as readonly users may read them (`publicReason`): a saved setting or a
 * resource provider's error can name a file. The server log keeps them whole.
 */
function publicTexts(lines: readonly string[] | undefined): string[] {
  return (lines ?? []).map((l) => publicReason(l));
}

/** The saved values the running configuration replaced; nothing when none was. */
function settingsSection(replaced: string[] | undefined): object {
  return replaced && replaced.length > 0 ? { settings: { replaced: publicTexts(replaced) } } : {};
}

/**
 * The box the index is built in around the vessel, as the box service keeps it: the build in
 * progress with its phase and estimate, the size the speed needs, and one line saying both.
 */
function boxSection(box: WfsService): unknown {
  const { busy, lastError, rebuild, sizing, summary } = box.status();
  return {
    box: box.current ?? null,
    busy,
    lastError: publicReason(lastError) ?? null,
    rebuild: rebuild ?? null,
    sizing,
    summary: summary ?? null
  };
}

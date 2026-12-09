import { heldBox } from "./engine/held-box";
import type { RouteCheckInput } from "./engine/route-check";
import { checkLeg } from "./engine/route-check";
import type { LonLat } from "./foundation/geo";
import { haversine } from "./foundation/geo";
import type { OwnTrack } from "./livechart/tracks";
import type { LevelFn } from "./model/level-plan";
import type { Session, SessionParams, Window } from "./planning-api";
import { areaKm2, grownBox } from "./planning-geometry";
import { sessionObjects } from "./planning-objects";
import { sessionRaster } from "./planning-raster";
import type { ChartIndex } from "./spatial/chart-index";

/**
 * A planning session's queries over one index (`planning-api.ts`, `Session`). The server's
 * thread and the request thread both make their sessions here, so a session answers the same
 * on either.
 */

/**
 * A box's area with its buffer, and a leg's corridor, may be at most this, km²: their
 * queries run without a pause and cost about their area.
 */
export const MAX_BOX_KM2 = 25;

/** What a session reads besides its index and input. */
export interface SessionSources {
  /** The lowest water level over an interval at positions (`RouteServiceDeps.waterLevel`). */
  waterLevel: LevelFn;
  /** The highest, for clearances; absent, a clearance that depends on the level is unverified. */
  highWater?: LevelFn;
  /**
   * The boat's own passages (`livechart/tracks.ts`). A changed list is a new array: the
   * request thread is sent a list only when it is not the array it took last.
   */
  ownTracks?(): readonly OwnTrack[];
}

/**
 * The window a query asked for, or the session's `whole` when it asked for none. A RangeError
 * when it is not finite, ends before it starts or reaches outside `whole`: over a reversed
 * window the lowest level is the lower of its two ends, and outside the session's window the
 * level was not planned for.
 */
export function windowIn(asked: Window | undefined, whole: Window): Window {
  if (asked === undefined) {
    return whole;
  }
  const { start, end } = asked;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
    throw new RangeError("window must be finite epoch ms, end not before start");
  }
  if (start < whole.start || end > whole.end) {
    throw new RangeError("window must lie within the session's departure..until");
  }
  return asked;
}

/**
 * A session over `index`; its verdicts hold for every instant in the window of `p`. `pause`
 * yields to the event loop and rejects once the request is aborted. `scope` is the caller's
 * (`PlanningApiV1.session`): a raster block a session of it read before under the same charge
 * is charged a query's fixed work (`chargedFor`, planning-raster.ts).
 */
export function sessionFor(
  src: SessionSources,
  index: ChartIndex,
  input: RouteCheckInput,
  p: SessionParams,
  pause: () => Promise<void>,
  scope?: object
): Session {
  const halfWidth = input.xteLimit + input.hullBuffer;
  const whole: Window = { start: p.departure, end: p.until };
  let work = 0;
  // Every depth block a query reaches is read there, however large, as the request thread reads
  // them: which blocks were loaded before does not change a query's answer or work. A block
  // whose read failed still reads as its stand-ins (decision, 2026-12-09).
  const now = <T>(read: () => T): T => index.pyramid.readingOnTheSpot(read);
  return {
    halfWidth,
    box(sw, ne, asked) {
      const window = windowIn(asked, whole);
      const ring = grownBox(sw, ne, halfWidth);
      if (areaKm2(ring) > MAX_BOX_KM2) {
        throw new RangeError(`box over ${MAX_BOX_KM2} km² with its buffer`);
      }
      const v = now(() => heldBox(index, input, ring, p.speed, window));
      work += v.work;
      return { status: v.status, risk: v.risk, flags: v.flags, worst: v.worst };
    },
    segment(a, b, asked) {
      const window = windowIn(asked, whole);
      // Its corridor queries run without a pause, so a leg is bounded as a box is.
      if (((haversine(a, b) + 2 * halfWidth) * 2 * halfWidth) / 1e6 > MAX_BOX_KM2) {
        throw new RangeError(`leg corridor over ${MAX_BOX_KM2} km²`);
      }
      // The leg's own level is the window's lowest, whatever its arrival time.
      const high = src.highWater;
      const leg = {
        ...input,
        coordinates: [a, b],
        waterLevel: () => level(window, [a, b]),
        // The leg's clearances at the window's highest water, whatever its arrival time.
        ...(high && { highWater: () => high(window.start, window.end, [a, b]) })
      };
      const c = now(() => checkLeg(index, leg, 0, window.start));
      work += c.work;
      return {
        status: c.leg.status,
        risk: c.leg.risk,
        flags: c.leg.flags,
        worst: c.leg.worst?.position
      };
    },
    objects: (sw, ne) =>
      now(() => sessionObjects(index, src.ownTracks?.() ?? [], sw, ne, (at) => level(whole, at))),
    rasterZoom: index.pyramid.leafZoom,
    raster(x0, y0, cols, rows) {
      const r = now(() => sessionRaster(index, input, whole, { x0, y0, cols, rows }, scope));
      work += r.work;
      return r;
    },
    work: () => work,
    pause
  };
  function level(window: Window, at: readonly LonLat[]) {
    return src.waterLevel(window.start, window.end, at);
  }
}

import type { LonLat } from "../foundation/geo";
import type { DatumUse } from "../ingest/datum";
import type { FmiState } from "./fmi";
import { FmiProvider } from "./fmi";
import type { RegionState } from "./fmi-area";
import { regionProvider } from "./fmi-area";
import { IntervalLevels } from "./interval-levels";
import type { S104State } from "./s104";
import { S104Provider } from "./s104";
import type { LevelSource } from "./level-over";
import { highestOver, lowestOver } from "./level-over";
import type { WaterLevel } from "./uncertainty";
import type { HeldState, TideState, WaterLevelProvider } from "./water-level";
import { heldBack, manualProvider, SignalKTideProvider } from "./water-level";

/**
 * A water-level function as plain values (plan §6, the request thread). A route check takes its
 * levels from a function of the interval and the positions; a function cannot be sent to another
 * thread, so the functions the plugin makes carry a plan: the provider's data, the datums the
 * levels relate to, and which of the lowest and the highest is asked. `levelOf` makes a
 * function of a plan that answers as the planned one did when the plan was made: the plan is
 * the source's data at that instant, and no later reading or forecast reaches it.
 */

export interface ManualState {
  kind: "manual";
  h: number;
  sigma: number;
}

/** A provider's data (`WaterLevelProvider.state`). */
export type ProviderState =
  ManualState | TideState | FmiState | S104State | RegionState | HeldState;

export type LevelFn = (
  start: number,
  end: number,
  at: readonly LonLat[],
  area?: boolean
) => WaterLevel;

export type LevelPlan =
  /** One level, whatever is asked. */
  | { fixed: WaterLevel }
  | {
      pick: "low" | "high";
      /** None for no source. */
      provider?: ProviderState;
      datums: readonly DatumUse[];
      /** False when the level is asked with no position, whatever `at` holds (a region's). */
      positional: boolean;
    };

const plans = new WeakMap<LevelFn, () => LevelPlan | undefined>();

/** `fn`, with the plan that describes it; `plan` answers undefined when it cannot. */
export function planned<F extends LevelFn>(fn: F, plan: () => LevelPlan | undefined): F {
  plans.set(fn, plan);
  return fn;
}

/** The plan of `fn` as it answers now; undefined for a function no plan describes. */
export function levelPlanOf(fn: LevelFn): LevelPlan | undefined {
  return plans.get(fn)?.();
}

/** A provider that answers as the one `state` was taken from did then. */
export function providerOf(state: ProviderState): WaterLevelProvider {
  switch (state.kind) {
    case "manual":
      return manualProvider(state.h, state.sigma);
    case "signalk-tide":
      return SignalKTideProvider.of(state);
    case "fmi":
      return FmiProvider.of(state);
    case "s104":
      return S104Provider.of(state);
    case "region":
      return regionProvider(
        state.points.map(providerOf),
        state.pick,
        state.why,
        state.id,
        state.reference
      );
    case "held":
      return heldBack(providerOf(state.of), state.reason);
  }
}

/** The level function of `plan`, asked at the times `now` gives. */
export function levelOf(plan: LevelPlan, now: () => number): LevelFn {
  if ("fixed" in plan) {
    return () => plan.fixed;
  }
  const src: LevelSource = {
    provider: plan.provider && providerOf(plan.provider),
    intervals: new IntervalLevels()
  };
  const find = plan.pick === "low" ? lowestOver : highestOver;
  const { datums, positional } = plan;
  return (start, end, at, area = false) =>
    find(src, datums, { start, end, at: positional ? at : [], now: now(), area });
}

import type { ApiReply } from "./api/routes";
import type { RouteCheckInput } from "./engine/route-check";
import type { OwnTrack } from "./livechart/tracks";
import type { LevelPlan } from "./model/level-plan";
import { levelPlanOf } from "./model/level-plan";
import { monotonic } from "./foundation/time";
import type { PlanningApiV1, SessionParams } from "./planning-api";
import type { IndexMount } from "./spatial/index-mount";
import type { NodeValues } from "./spatial/node-store";

/**
 * What the server's thread and the request thread post to each other (`request-thread.ts`,
 * `request-thread-runtime.ts`). Every value is one the structured clone copies: no function,
 * no object with methods.
 */

/** A chart index by the number the server's thread gave it, with what the thread still lacks. */
export interface MountRef {
  /** The number of the offer that brought `mount`: an index sent again goes under a new one. */
  id: number;
  /** The index itself, the first time the thread is to use it. */
  mount?: IndexMount;
  /** The living chart's adjustments, when they changed since the thread last took them. */
  adjust?: AdjustSend;
  /** Indexes the thread holds and is to let go. */
  drop?: number[];
}

/**
 * The living chart's adjustments sent: those set and those deleted since the revision the
 * thread last took, or, `full`, all of them in place of what it holds.
 */
export interface AdjustSend {
  full?: true;
  set: [key: number, values: NodeValues][];
  drop?: number[];
}

/** A route-check input less its water-level functions, which go as plans. */
export type PlainInput = Omit<RouteCheckInput, "waterLevel" | "highWater">;

/**
 * What was thrown, as text: always a string, also for an error whose `message` is none. A
 * value that cannot be made a string has a text of its own.
 */
export const message = (err: unknown): string => {
  try {
    return String(err instanceof Error ? err.message : err);
  } catch {
    return "a thrown value that has no text";
  }
};

/**
 * Whether what was thrown is a `type`. False for a value that cannot be asked: `instanceof`
 * of a proxy runs the proxy's own code, which may throw.
 */
export const isA = <T>(err: unknown, type: abstract new (...args: never[]) => T): err is T => {
  try {
    return err instanceof type;
  } catch {
    return false;
  }
};

/** Why `signal` was aborted, as the request queue says it of a request (`route-service.ts`). */
export const abortText = (signal: AbortSignal): string =>
  isA(signal.reason, Error) ? message(signal.reason) : "request aborted";

/** Milliseconds on a clock both threads read alike and that never steps back. */
export { monotonic };

/** A route check as values: what `checkRouteYielding` takes, at the instant `now`. */
export interface Described {
  input: PlainInput;
  low: LevelPlan;
  high?: LevelPlan;
  /** Epoch ms on the server's clock when this was made; the thread's clock runs on from it. */
  now: number;
  /**
   * `monotonic()` when this was made. The thread's clock is `now` plus the time since, so the
   * wait for the thread to take the message counts toward the age of a water level.
   */
  made: number;
}

/** A planning session as values: what `sessionFor` takes. */
export interface SessionDescribed extends Described {
  params: SessionParams;
  /**
   * The boat's own passages. Absent from an admission posted to the thread when they are the
   * list it took last (the same array): the session there runs on that list.
   */
  tracks?: readonly OwnTrack[];
}

/**
 * `input` as values, or undefined when one of its water-level functions has no plan
 * (`model/level-plan.ts`): the check then runs on the thread that holds them.
 */
export function describe(input: RouteCheckInput, now: number): Described | undefined {
  const { waterLevel, highWater, ...plain } = input;
  const low = levelPlanOf(waterLevel);
  const high = highWater && levelPlanOf(highWater);
  if (!low || (highWater && !high)) {
    return undefined;
  }
  return { input: plain, low, ...(high && { high }), now, made: monotonic() };
}

/** The work of the route services the thread does. */
export type Work =
  | { kind: "check" }
  | { kind: "repair" }
  | { kind: "window"; from: number; to: number; step: number };

/** A function of a module, run in the thread with a planning API (`PlanningApiV1.offload`). */
export interface HostedJob {
  /** Absolute path of a CommonJS module. */
  module: string;
  /** The export to call; "default" when absent. */
  name?: string;
  /** Its second argument; structured-cloned. */
  args: unknown;
}

/** What the planning API answers without work, as it stood when this was made. */
export interface ApiSnapshot {
  provider: string;
  features: readonly string[];
  unavailable: string | undefined;
  coverage: [number, number, number, number] | undefined;
  defaults: ReturnType<PlanningApiV1["defaults"]>;
}

export type ToThread =
  | {
      t: "run";
      id: number;
      /** One Int32: set to 1 when the request is aborted. */
      abort: SharedArrayBuffer;
      work: Work;
      index: MountRef;
      desc: Described;
    }
  | { t: "host"; id: number; abort: SharedArrayBuffer; job: HostedJob; api: ApiSnapshot }
  | {
      t: "session";
      sid: number;
      api: ApiSnapshot;
      admitted:
        | { ok: true; index: MountRef; desc: SessionDescribed }
        | { ok: false; status: number; error: string; retryAfter?: number };
    }
  | { t: "reply"; cid: number; api: ApiSnapshot; reply: ApiReply | { thrown: string } }
  /**
   * The request of job `id` was aborted. The flag is read at a pause; this reaches a job that
   * waits for its signal without one.
   */
  | { t: "stop"; id: number }
  /** The server's side let these indexes go (`RequestThread.forget`): their mounts are dropped. */
  | { t: "drop"; ids: number[] };

export type FromThread =
  | { t: "done"; id: number; ok: true; value: unknown }
  /**
   * `unmounted`: the thread could not open the index, or the index's file was replaced under
   * the work and blocks of it read as stand-ins. The server's thread does the work.
   */
  | { t: "done"; id: number; ok: false; error: string; unmounted?: boolean }
  | { t: "open"; id: number; sid: number; params: SessionParams }
  /**
   * `unmounted`: the index offered under this number could not be opened, or its file was
   * replaced under the session; it is to be sent again.
   */
  | { t: "close"; id: number; sid: number; unmounted?: number }
  | { t: "call"; id: number; cid: number; body: unknown }
  /** The signal of session or route check `op` of job `id` was aborted; the job goes on. */
  | { t: "cancel"; id: number; op: number; why: string };

/** The end of a channel either side holds: a worker, its `parentPort`, or a `MessagePort`. */
export interface Port<Out, In> {
  postMessage(message: Out): void;
  on(event: "message", listener: (message: In) => void): unknown;
}

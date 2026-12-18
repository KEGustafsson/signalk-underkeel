import type { LonLat } from "./foundation/geo";
import type { S104Answer, S104Client } from "./model/s104";
import { parseS104Answer } from "./model/s104";

/**
 * The S-104 water level another plugin offers in-process (plan §4.5, decision 2026-12-17):
 * signalk-tidal-currents publishes its S-100 calls as the PropertyValue `tidalCurrentsS100`
 * (`{ apiVersion, providerId, coverage(), … }`). The levels at points are asked with
 * `s104Levels(points, start, end)`, proposed in signalk-underkeel#124: the same resolver as its
 * `/s104` file, answered as a time series per point, in S-104 terms (the S-100 vertical datum,
 * the dataDynamicity, the source). An offer without it serves no level here, and the source says
 * so (`s104Client`).
 */

/** The PropertyValue the S-100 calls are offered as. */
export const S104_PROPERTY = "tidalCurrentsS100";

/** How long one ask may take before it counts as unanswered. */
const ASK_TIMEOUT_MS = 15000;

/**
 * How long a call that never settled still counts as running. The call takes no abort signal, so
 * one that timed out goes on in the other plugin; until it settles, or this long after it began,
 * no other call is made to that offer. A call hung forever then stops blocking the level, and the
 * calls left running number at most one per this long.
 */
export const ASK_ABANDON_MS = 5 * 60 * 1000;

/** When the call running on each offer began, until it settles or is abandoned. */
const running = new WeakMap<object, number>();

/** The part of the offer read here. */
interface S104Offer {
  apiVersion?: unknown;
  providerId?: unknown;
  s104Levels?: (
    points: [number, number][],
    start: string,
    end: string,
    opts?: Record<string, unknown>
  ) => Promise<unknown>;
}

/** The part of the server's PropertyValues API used here. */
export interface PropertyValues {
  onPropertyValues?: (
    name: string,
    cb: (history: ({ setter?: string; value: unknown } | undefined)[]) => void
  ) => () => void;
}

/** The offers taken last, one per setter. */
let offers: S104Offer[] = [];

const isOffer = (v: unknown): v is S104Offer => typeof v === "object" && v !== null;

/**
 * Follows the `tidalCurrentsS100` offers: the latest value of each setter. Returns the call that
 * stops following them and forgets them. A server with no PropertyValues offers none.
 */
export function watchS104(app: PropertyValues): () => void {
  if (typeof app.onPropertyValues !== "function") {
    return () => undefined;
  }
  const unsubscribe = app.onPropertyValues(S104_PROPERTY, (history) => {
    const latest = new Map<string, unknown>();
    for (const entry of history) {
      if (entry) {
        latest.set(entry.setter ?? "", entry.value);
      }
    }
    offers = [...latest.values()].filter(isOffer);
  });
  return () => {
    unsubscribe();
    offers = [];
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/**
 * The client over the first offer that has `s104Levels`, or why there is none. Its answers are
 * checked (`parseS104Answer`); one that is not usable rejects with the reason. One call runs on an
 * offer at a time (`ASK_ABANDON_MS`): an ask while one runs rejects without calling.
 */
export function clientOf(
  current: readonly unknown[],
  now: () => number = Date.now
): S104Client | string {
  if (current.length === 0) {
    return `no plugin offers ${S104_PROPERTY} (signalk-tidal-currents)`;
  }
  const offer = current.find(
    (o): o is S104Offer => isOffer(o) && typeof o.s104Levels === "function"
  );
  if (!offer) {
    const version = (current[0] as S104Offer).apiVersion;
    return `${S104_PROPERTY} (apiVersion ${String(version)}) offers no s104Levels`;
  }
  const ask = offer.s104Levels as NonNullable<S104Offer["s104Levels"]>;
  return async (points: readonly LonLat[], start: number, end: number): Promise<S104Answer> => {
    const began = running.get(offer);
    const t0 = now();
    if (began !== undefined && t0 - began < ASK_ABANDON_MS) {
      throw new Error(
        `the call made ${Math.round((t0 - began) / 1000)} s ago has not settled; asking again once it has, or ${ASK_ABANDON_MS / 60000} min after it began`
      );
    }
    running.set(offer, t0);
    const call = Promise.resolve()
      .then(() =>
        ask.call(
          offer,
          points.map((p): [number, number] => [p[0], p[1]]),
          new Date(start).toISOString(),
          new Date(end).toISOString()
        )
      )
      .finally(() => {
        if (running.get(offer) === t0) {
          running.delete(offer);
        }
      });
    const raw = await withTimeout(call, ASK_TIMEOUT_MS);
    const answer = parseS104Answer(raw, points, now());
    if (typeof answer === "string") {
      throw new Error(answer);
    }
    return answer;
  };
}

/** The client over the offers followed now (`watchS104`), or why there is none. */
export function s104Client(): S104Client | string {
  return clientOf(offers);
}

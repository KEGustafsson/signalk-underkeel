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
 * checked (`parseS104Answer`); one that is not usable rejects with the reason.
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
    const raw = await withTimeout(
      ask.call(
        offer,
        points.map((p): [number, number] => [p[0], p[1]]),
        new Date(start).toISOString(),
        new Date(end).toISOString()
      ),
      ASK_TIMEOUT_MS
    );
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

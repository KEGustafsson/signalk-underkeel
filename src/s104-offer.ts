import type { LonLat } from "./foundation/geo";
import type { S104Answer, S104Ask, S104Client } from "./model/s104";
import { parseS104Answer } from "./model/s104";

/**
 * The S-104 water level another plugin offers in-process (plan §4.5, decision 2026-12-17):
 * signalk-tidal-currents publishes its S-100 calls as the PropertyValue `tidalCurrentsS100`
 * (`{ apiVersion, providerId, coverage(), … }`). The levels at points are asked with
 * `s104Levels(points, start, end, opts?)`, proposed in signalk-underkeel#124: the same resolver as
 * its `/s104` file, answered as a time series per point, in S-104 terms (the S-100 vertical datum,
 * the dataDynamicity, the source). An offer without it serves no level here, and the source says
 * so (`s104Client`). The options an offer takes it announces in `capabilities.s104Levels.opts`;
 * only those are passed, so an offer from before them is asked as it was.
 */

/** The PropertyValue the S-100 calls are offered as. */
export const S104_PROPERTY = "tidalCurrentsS100";

/** How long one ask may take before it counts as unanswered. */
const ASK_TIMEOUT_MS = 15000;

/**
 * How long a call that never settled still counts as running. An offer that takes no `signal`
 * goes on with a call that timed out, and one that takes it may not stop at once; until the call
 * settles, or this long after it began on the monotonic clock, no other call is made to that
 * offer. A call hung forever then stops blocking the level, and the calls left running number at
 * most one per this long.
 */
export const ASK_ABANDON_MS = 5 * 60 * 1000;

/** The call running on an offer: when it began (monotonic) and its settling, never rejected. */
interface Running {
  began: number;
  settled: Promise<void>;
}

/** The call running on each offer, until it settles or is abandoned. */
const running = new WeakMap<object, Running>();

/**
 * The vessel's asks waiting on an offer, which go before a planned region's: `next` settles when
 * the count changes or a call takes the offer, so a region's ask waiting its turn looks again.
 */
interface Turns {
  first: number;
  next: Promise<void>;
  pass: () => void;
}

const turns = new WeakMap<object, Turns>();

function turnsOf(offer: object): Turns {
  let t = turns.get(offer);
  if (!t) {
    t = { first: 0, next: Promise.resolve(), pass: () => undefined };
    renew(t);
    turns.set(offer, t);
  }
  return t;
}

function renew(t: Turns): void {
  t.next = new Promise((resolve) => {
    t.pass = () => {
      renew(t);
      resolve();
    };
  });
}

/**
 * Counts the stops of `watchS104`. A client made before a stop makes no call after it: an ask
 * still waiting for the offer then would send the vessel's points for a plugin that has stopped,
 * and hold the offer from the one that replaced it.
 */
let generation = 0;

const STOPPED = "the S-104 request was stopped";

/** An `idle` ask found the offer busy and made no call. */
export class S104Busy extends Error {
  constructor() {
    super("the S-104 offer is busy with another call");
  }
}
const REPLACED = "the S-104 offer was replaced while it was asked";

/** The part of the offer read here. */
interface S104Offer {
  apiVersion?: unknown;
  providerId?: unknown;
  capabilities?: unknown;
  s104Levels?: (
    points: [number, number][],
    start: string,
    end: string,
    opts?: Record<string, unknown>
  ) => Promise<unknown>;
  onChange?: (
    listener: (event: unknown) => void,
    opts?: { onReady?: (info: unknown) => unknown }
  ) => unknown;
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

/** Whether `watchS104` follows the offers now; tests make clients over offers of their own. */
let watched = false;

/**
 * Ends the local waits of asks under way (`withTimeout`), by the offer they wait on: `watchS104`'s
 * stop ends them all at once, and an offer it no longer follows ends its own, so the call there is
 * told to stop without waiting out its timeout. A call already made in the other plugin still
 * counts as running (`running`).
 */
const waits = new Map<(why: string) => void, object>();

/**
 * Whether `offer` is still the one followed: a call is not made to, nor an answer taken from, an
 * offer its plugin has replaced since the ask began.
 */
const followed = (offer: S104Offer): boolean => !watched || offers.includes(offer);

const isOffer = (v: unknown): v is S104Offer => typeof v === "object" && v !== null;

/** The S-100 vertical datums `verticalDatum` may name (23 LAT, 12 MLLW, 3 MSL); others are refused. */
const ASKED_DATUMS: ReadonlySet<number> = new Set([23, 12, 3]);

/** The `s104Levels` options `offer` announces it takes. */
function optsOf(offer: S104Offer): ReadonlySet<string> {
  const caps = offer.capabilities;
  const levels = isOffer(caps) ? (caps as Record<string, unknown>).s104Levels : undefined;
  const opts = isOffer(levels) ? (levels as Record<string, unknown>).opts : undefined;
  return new Set(Array.isArray(opts) ? opts.filter((o) => typeof o === "string") : []);
}

/** Told when the S-104 levels the offers serve may have changed (`onS104Change`). */
const changeListeners = new Set<() => void>();

/**
 * The subscription to change events now: one record per subscription, so a callback of an earlier
 * one that the other plugin failed to unsubscribe never counts, even when its offer is followed
 * again.
 */
interface Following {
  offer: S104Offer | undefined;
  stop: () => void;
}

let following: Following = { offer: undefined, stop: () => undefined };

const hasLevels = (o: S104Offer): boolean => typeof o.s104Levels === "function";

function changed(): void {
  changeListeners.forEach((listener) => listener());
}

/**
 * Calls `listener` when the S-104 levels may have changed: the offer serving them sent a change
 * event that is not about currents alone, it holds its baseline again (`onReady`, also after a
 * restart), or another offer, or none, serves them now. The levels asked before are then asked
 * again (`WaterLevelService`). Returns the call that stops it.
 */
export function onS104Change(listener: () => void): () => void {
  const own = (): void => listener();
  changeListeners.add(own);
  return () => {
    changeListeners.delete(own);
  };
}

/**
 * Whether a change event may touch the water levels: a restart, or a change of an entry that is
 * not a current. An event that cannot be read counts, as does an entry with no quantity.
 */
function touchesLevels(event: unknown): boolean {
  if (!isOffer(event)) {
    return true;
  }
  const { reasons, changes } = event as { reasons?: unknown; changes?: unknown };
  if (Array.isArray(reasons) && reasons.includes("restart")) {
    return true;
  }
  if (!Array.isArray(changes)) {
    return true;
  }
  return changes.some(
    (c: unknown) => !isOffer(c) || (c as { quantity?: unknown }).quantity !== "current"
  );
}

/**
 * Follows the change events of `sub.offer`, the one the levels are asked of, where it has
 * `onChange`, and sets `sub.stop` to the call that stops it. A callback counts only while `sub` is
 * the subscription now. An `onChange` that throws, or gives no call back, follows none.
 */
function subscribe(sub: Following, offer: S104Offer): void {
  if (typeof offer.onChange !== "function") {
    return;
  }
  // Once subscribing failed, its callbacks never count, though the other plugin may keep them.
  let live = true;
  const mine = (): boolean => live && following === sub;
  try {
    const stop = offer.onChange.call(
      offer,
      (event) => {
        if (mine() && touchesLevels(event)) {
          changed();
        }
      },
      {
        onReady: () => {
          if (mine()) {
            changed();
          }
        }
      }
    );
    if (typeof stop === "function") {
      sub.stop = () => void (stop as () => unknown)();
    } else {
      live = false;
    }
  } catch {
    // Followed by no events, the offer is asked on the interval.
    live = false;
  }
}

/** Follows the change events of `offer` in place of the one followed, and says the levels moved. */
function follow(offer: S104Offer | undefined): void {
  if (following.offer === offer) {
    return;
  }
  const { stop } = following;
  const sub: Following = { offer, stop: () => undefined };
  following = sub;
  try {
    stop();
  } catch {
    // The other plugin's unsubscribe failing leaves its listener, which no longer counts (`mine`).
  }
  if (offer) {
    subscribe(sub, offer);
  }
  changed();
}

/**
 * Follows the `tidalCurrentsS100` offers: the latest value of each setter, and the change events
 * of the one the levels are asked of (`onS104Change`). Returns the call that stops following them
 * and forgets them. A server with no PropertyValues offers none.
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
    waits.forEach((offer, end) => {
      if (!offers.includes(offer)) {
        end(REPLACED);
      }
    });
    follow(offers.find(hasLevels));
  });
  watched = true;
  return () => {
    unsubscribe();
    follow(undefined);
    offers = [];
    watched = false;
    generation++;
    waits.forEach((_, end) => end(STOPPED));
    waits.clear();
  };
}

/** `p`, or a rejection after `ms`, or as soon as the wait on `offer` is ended (`waits`). */
function withTimeout<T>(p: Promise<T>, ms: number, offer: object): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let end = (_why: string): void => undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer in ${ms / 1000} s`)), ms);
    end = (why) => {
      clearTimeout(timer);
      reject(new Error(why));
    };
  });
  waits.set(end, offer);
  return Promise.race([p, late]).finally(() => {
    clearTimeout(timer);
    waits.delete(end);
  });
}

/** Whether a call runs on `offer` that has not been abandoned (`ASK_ABANDON_MS`). */
function busy(offer: object, mono: () => number): boolean {
  const r = running.get(offer);
  return r !== undefined && mono() - r.began < ASK_ABANDON_MS;
}

/**
 * Makes `call` on `offer` once no other call runs on it (`ASK_ABANDON_MS`). An ask waits for the
 * call running there up to `ASK_TIMEOUT_MS`, so the vessel's ask and a planned region's queue
 * rather than lose one; past that it rejects without calling. Taking the free offer is
 * synchronous, so two waiters woken together cannot both call. The vessel's ask (`first`) goes
 * before any planned region's waiting, so plans prepared one after another cannot keep the
 * vessel's level from its refresh. An `idle` ask makes its call only if it would not wait, and
 * rejects with `S104Busy` otherwise.
 */
async function callAlone(
  offer: object,
  call: () => Promise<unknown>,
  mono: () => number,
  refused: () => string | undefined,
  first = false,
  idle = false
): Promise<unknown> {
  const deadline = mono() + ASK_TIMEOUT_MS;
  const t = turnsOf(offer);
  if (idle && (busy(offer, mono) || (!first && t.first > 0))) {
    throw new S104Busy();
  }
  let waiting = first;
  // The vessel's ask stops waiting once it calls, or gives up.
  const leave = (): void => {
    if (waiting) {
      waiting = false;
      t.first--;
      t.pass();
    }
  };
  if (first) {
    t.first++;
  }
  try {
    return await claimed(offer, call, mono, refused, { first, deadline, t, leave });
  } finally {
    leave();
  }
}

async function claimed(
  offer: object,
  call: () => Promise<unknown>,
  mono: () => number,
  refused: () => string | undefined,
  turn: { first: boolean; deadline: number; t: Turns; leave: () => void }
): Promise<unknown> {
  const { first, deadline, t } = turn;
  for (;;) {
    const no = refused();
    if (no !== undefined) {
      throw new Error(no);
    }
    const r = running.get(offer);
    const free = !r || mono() - r.began >= ASK_ABANDON_MS;
    if (free && !first && t.first > 0) {
      const turned = await withTimeout(t.next, Math.max(0, deadline - mono()), offer).then(
        () => true,
        () => false
      );
      if (!turned) {
        const no = refused();
        if (no !== undefined) {
          throw new Error(no);
        }
        throw new Error("the vessel's S-104 level is asked first; asking again later");
      }
      continue;
    }
    if (free) {
      // Stopped in the same turn as the ask, the call is not made either.
      const result = Promise.resolve().then(() => {
        const late = refused();
        if (late !== undefined) {
          throw new Error(late);
        }
        return call();
      });
      const mine: Running = {
        began: mono(),
        settled: result.then(
          () => undefined,
          () => undefined
        )
      };
      running.set(offer, mine);
      turn.leave();
      void mine.settled.then(() => {
        if (running.get(offer) === mine) {
          running.delete(offer);
        }
      });
      return withTimeout(result, ASK_TIMEOUT_MS, offer);
    }
    const left = deadline - mono();
    const done = await withTimeout((r as Running).settled, Math.max(0, left), offer).then(
      () => true,
      () => false
    );
    if (!done) {
      const no = refused();
      if (no !== undefined) {
        throw new Error(no);
      }
      const ago = Math.round((mono() - (r as Running).began) / 1000);
      throw new Error(
        `the call made ${ago} s ago has not settled; asking again once it has, or ${ASK_ABANDON_MS / 60000} min after it began`
      );
    }
  }
}

/**
 * The client over the first offer that has `s104Levels`, or why there is none. Its answers are
 * checked (`parseS104Answer`); one that is not usable rejects with the reason. One call runs on an
 * offer at a time (`callAlone`). None is made, and no answer taken, once `watchS104` stops, the
 * ask's `signal` aborts or the offer is replaced; an offer that takes a `signal` is told to stop
 * then, and when the ask times out. The ask's `datum` is passed as `verticalDatum` where the offer
 * takes it and can name it. `now` is the wall clock the answer is dated by, `mono` the clock a
 * call's age is measured on.
 */
export function clientOf(
  current: readonly unknown[],
  now: () => number = Date.now,
  mono: () => number = () => performance.now()
): S104Client | string {
  if (current.length === 0) {
    return `no plugin offers ${S104_PROPERTY} (signalk-tidal-currents)`;
  }
  const offer = current.find((o): o is S104Offer => isOffer(o) && hasLevels(o));
  if (!offer) {
    const version = (current[0] as S104Offer).apiVersion;
    return `${S104_PROPERTY} (apiVersion ${String(version)}) offers no s104Levels`;
  }
  const levels = offer.s104Levels as NonNullable<S104Offer["s104Levels"]>;
  const takes = optsOf(offer);
  const made = generation;
  return async (
    points: readonly LonLat[],
    start: number,
    end: number,
    ask: S104Ask = {}
  ): Promise<S104Answer> => {
    const { signal, first, idle, datum, nodeMax } = ask;
    const refused = (): string | undefined =>
      generation !== made || signal?.aborted === true
        ? STOPPED
        : followed(offer)
          ? undefined
          : REPLACED;
    const stop = new AbortController();
    const abort = (): void => stop.abort();
    signal?.addEventListener("abort", abort, { once: true });
    const opts = {
      ...(datum !== undefined &&
        takes.has("verticalDatum") &&
        ASKED_DATUMS.has(datum) && { verticalDatum: datum }),
      ...(takes.has("signal") && { signal: stop.signal })
    };
    const pts = points.map((p): [number, number] => [p[0], p[1]]);
    const [from, to] = [new Date(start).toISOString(), new Date(end).toISOString()];
    let raw: unknown;
    try {
      raw = await callAlone(
        offer,
        () =>
          Object.keys(opts).length > 0
            ? levels.call(offer, pts, from, to, opts)
            : levels.call(offer, pts, from, to),
        mono,
        refused,
        first,
        idle
      );
    } catch (e: unknown) {
      // Given up on, the call is told to stop: an offer that takes a signal frees itself sooner.
      abort();
      throw e;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    const late = refused();
    if (late !== undefined) {
      throw new Error(late);
    }
    const answer = parseS104Answer(raw, points, now(), nodeMax);
    if (typeof answer === "string") {
      throw new Error(answer);
    }
    return answer;
  };
}

export function s104Client(): S104Client | string {
  return clientOf(offers);
}

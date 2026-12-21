import type { LonLat } from "./foundation/geo";
import type { S104Answer, S104Ask, S104Client } from "./model/s104";
import { parseS104Answer } from "./model/s104";
import { follow } from "./s104-changes";
import { kept, S104_REPLACED, S104Busy, s104Refusal } from "./s104-errors";

export { onS104Change } from "./s104-changes";
export { S104_REPLACED, S104Busy, S104Replaced, s104Refusal } from "./s104-errors";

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
  /** For an `idle` call: tells the offer to stop it and frees the offer, for an ask come to wait. */
  giveWay?: () => void;
}

/** The call running on each offer, until it settles or is abandoned. */
const running = new WeakMap<object, Running>();

/**
 * The idle call on each offer that gave way, until it settles or is abandoned: the offer was told
 * to stop it, but may still be at it. No idle call is made beside it, so at most one call given
 * way and not yet abandoned runs beside the one holding the offer.
 */
const displaced = new WeakMap<object, Running>();

/**
 * The vessel's asks waiting on an offer, which go before a planned region's: `next` settles when
 * the count changes or a call takes the offer, so a region's ask waiting its turn looks again.
 */
interface Turns {
  first: number;
  /** The asks waiting on the offer, the vessel's and the planned regions'. */
  waiting: number;
  next: Promise<void>;
  pass: () => void;
}

const turns = new WeakMap<object, Turns>();

function turnsOf(offer: object): Turns {
  let t = turns.get(offer);
  if (!t) {
    t = { first: 0, waiting: 0, next: Promise.resolve(), pass: () => undefined };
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

/** The offer the levels are asked of, and how many times that changed while followed. */
let selected: object | undefined;
let selections = 0;

const STOPPED = "the S-104 request was stopped";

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
 * Whether `offer` is still the one the levels are asked of: a call is not made to, nor an answer
 * taken from, an offer its plugin has replaced since the ask began, nor one another offer has
 * taken the levels from, still listed or not. Two offers' answers never write the same levels.
 */
const followed = (offer: S104Offer): boolean => !watched || offers.find(hasLevels) === offer;

const isOffer = (v: unknown): v is S104Offer => typeof v === "object" && v !== null;

/** The S-100 vertical datums `verticalDatum` may name (23 LAT, 12 MLLW, 3 MSL); others are refused. */
const ASKED_DATUMS: ReadonlySet<number> = new Set([23, 12, 3]);

/**
 * What `offer` announces of `s104Levels` under `key`: the options it takes (`opts`), or the fields
 * its answers carry (`fields`).
 */
function announced(offer: S104Offer, key: "opts" | "fields"): ReadonlySet<string> {
  const caps = offer.capabilities;
  const levels = isOffer(caps) ? (caps as Record<string, unknown>).s104Levels : undefined;
  const list = isOffer(levels) ? (levels as Record<string, unknown>)[key] : undefined;
  return new Set(Array.isArray(list) ? list.filter((o) => typeof o === "string") : []);
}

const hasLevels = (o: S104Offer): boolean => typeof o.s104Levels === "function";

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
      if (!followed(offer)) {
        end(S104_REPLACED);
      }
    });
    const now = offers.find(hasLevels);
    if (now !== selected) {
      selected = now;
      selections++;
    }
    follow(now);
  });
  watched = true;
  return () => {
    unsubscribe();
    follow(undefined);
    selected = undefined;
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
      reject(s104Refusal(why));
    };
  });
  waits.set(end, offer);
  return Promise.race([p, late]).finally(() => {
    clearTimeout(timer);
    waits.delete(end);
  });
}

/**
 * Whether `offer` is busy for an idle ask: a call runs there, or an idle one that gave way has not
 * settled, not yet abandoned. A call past `ASK_ABANDON_MS` no longer holds it for any ask
 * (`claimed`), so an idle one may call then too, unless asks wait.
 */
function busy(offer: object, mono: () => number): boolean {
  const holds = (r: Running | undefined): boolean =>
    r !== undefined && mono() - r.began < ASK_ABANDON_MS;
  return holds(running.get(offer)) || holds(displaced.get(offer));
}

/** How an ask takes its turn on the offer (`callAlone`). */
interface Turn {
  /** The vessel's ask, due: it goes before the planned regions waiting. */
  first?: boolean;
  /** Calls only on a free offer with no ask waiting, and gives way to one that comes to wait. */
  idle?: boolean;
  /** Tells the offer to stop the call: an idle one, before it gives way. */
  stop?: () => void;
}

/**
 * Makes `call` on `offer` once no other call runs on it (`ASK_ABANDON_MS`). An ask waits for the
 * call running there up to `ASK_TIMEOUT_MS`, so the vessel's ask and a planned region's queue
 * rather than lose one, and takes the offer as soon as that call is abandoned within the wait;
 * past that it rejects without calling. Taking the free offer is
 * synchronous, so two waiters woken together cannot both call. The vessel's ask (`first`) goes
 * before any planned region's waiting, so plans prepared one after another cannot keep the
 * vessel's level from its refresh. An `idle` ask never waits: it rejects with `S104Busy` where it
 * would, and its call, once made, gives way to an ask that comes to wait for it: the offer is
 * told to stop the call (`stop`), then freed, and the ask rejects with `S104Busy`; no idle call is
 * made until it settles or is abandoned (`displaced`). A call given up on gives way no more.
 */
async function callAlone(
  offer: object,
  call: () => Promise<unknown>,
  mono: () => number,
  refused: () => string | undefined,
  how: Turn = {}
): Promise<unknown> {
  const { first = false, idle = false } = how;
  const deadline = mono() + ASK_TIMEOUT_MS;
  const t = turnsOf(offer);
  if (idle && (busy(offer, mono) || t.waiting > 0)) {
    throw new S104Busy();
  }
  let queued = true;
  // The ask stops waiting once it calls, or gives up.
  const leave = (): void => {
    if (queued) {
      queued = false;
      t.waiting--;
      if (first) {
        t.first--;
        t.pass();
      }
    }
  };
  t.waiting++;
  if (first) {
    t.first++;
  }
  try {
    return await claimed(offer, call, mono, refused, { first, deadline, t, leave, how });
  } finally {
    leave();
  }
}

async function claimed(
  offer: object,
  call: () => Promise<unknown>,
  mono: () => number,
  refused: () => string | undefined,
  turn: { first: boolean; deadline: number; t: Turns; leave: () => void; how: Turn }
): Promise<unknown> {
  const { first, deadline, t } = turn;
  let waited = false;
  for (;;) {
    const no = refused();
    if (no !== undefined) {
      throw s104Refusal(no);
    }
    const r = running.get(offer);
    if (r?.giveWay) {
      r.giveWay();
      continue;
    }
    const free = !r || mono() - r.began >= ASK_ABANDON_MS;
    if (free && !first && t.first > 0) {
      const turned = await withTimeout(t.next, Math.max(0, deadline - mono()), offer).then(
        () => true,
        kept
      );
      waited = true;
      if (!turned) {
        const no = refused();
        if (no !== undefined) {
          throw s104Refusal(no);
        }
        throw new Error("the vessel's S-104 level is asked first; asking again later");
      }
      continue;
    }
    if (free && waited && mono() >= deadline) {
      // Woken past its deadline (a call settled, or its turn came, late): it calls no more.
      throw new Error(
        `no turn on the S-104 offer in ${ASK_TIMEOUT_MS / 1000} s; asking again later`
      );
    }
    if (free) {
      return start(offer, call, mono, refused, turn);
    }
    await outlast(offer, r as Running, deadline, mono, refused);
    waited = true;
  }
}

/**
 * Waits until `held` settles or is abandoned, within the ask's `deadline`: woken at abandonment
 * too, so the ask takes the offer then. Past the deadline it rejects without calling, even if the
 * call was abandoned by the time the timer ran; one that settled is left to `claimed`, which
 * checks the deadline as the offer is taken. A timer that ran early waits the rest; a wait ended by a stop or a replacement rejects at
 * once.
 */
async function outlast(
  offer: object,
  held: Running,
  deadline: number,
  mono: () => number,
  refused: () => string | undefined
): Promise<void> {
  const until = (): number => Math.ceil(Math.min(deadline, held.began + ASK_ABANDON_MS) - mono());
  let left = until();
  for (;;) {
    const done = await withTimeout(held.settled, Math.max(0, left), offer).then(() => true, kept);
    const no = refused();
    if (no !== undefined) {
      throw s104Refusal(no);
    }
    if (done) {
      return;
    }
    if (mono() >= deadline) {
      break;
    }
    if (mono() - held.began >= ASK_ABANDON_MS) {
      return;
    }
    // Re-armed only while the clock moves on, so one that stands still cannot keep it waiting.
    const rest = until();
    if (rest >= left) {
      break;
    }
    left = rest;
  }
  const ago = Math.round((mono() - held.began) / 1000);
  throw new Error(
    `the call made ${ago} s ago has not settled; asking again once it has, or ${ASK_ABANDON_MS / 60000} min after it began`
  );
}

/** Makes `call` on the free `offer`, which it holds until the call settles or gives way. */
function start(
  offer: object,
  call: () => Promise<unknown>,
  mono: () => number,
  refused: () => string | undefined,
  turn: { leave: () => void; how: Turn }
): Promise<unknown> {
  let gaveWay = false;
  // Stopped, or given way, in the same turn as the ask, the call is not made either.
  const result = Promise.resolve().then(() => {
    const late = refused();
    if (late !== undefined) {
      throw s104Refusal(late);
    }
    if (gaveWay) {
      throw new S104Busy("the S-104 call gave way to another ask");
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
  const free = (): void => {
    if (running.get(offer) === mine) {
      running.delete(offer);
    }
  };
  let answer = result;
  if (turn.how.idle) {
    answer = Promise.race([
      result,
      new Promise<never>((_, reject) => {
        mine.giveWay = () => {
          mine.giveWay = undefined;
          gaveWay = true;
          // Told to stop before the offer is free, so the next call never meets it running.
          turn.how.stop?.();
          free();
          displaced.set(offer, mine);
          reject(new S104Busy("the S-104 call gave way to another ask"));
        };
      })
    ]);
  }
  running.set(offer, mine);
  turn.leave();
  void mine.settled.then(() => {
    free();
    if (displaced.get(offer) === mine) {
      displaced.delete(offer);
    }
  });
  return withTimeout(answer, ASK_TIMEOUT_MS, offer).catch((e: unknown) => {
    // Given up on (timed out or stopped), it gives way no more: it counts as any call does until
    // it settles or is abandoned.
    mine.giveWay = undefined;
    throw e;
  });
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
  const takes = announced(offer, "opts");
  // Each source's model run (signalk-tidal-currents 0.7.1, #42): read only where announced.
  const perSource = announced(offer, "fields").has("issued");
  const made = generation;
  const chosen = selections;
  // An offer replaced and taken back is another selection: an answer asked of it before is not
  // taken, as the ask is made again of it (`S104Replaced`).
  const dropped = (): string | undefined =>
    generation !== made
      ? STOPPED
      : followed(offer) && selections === chosen
        ? undefined
        : S104_REPLACED;
  const client = async (
    points: readonly LonLat[],
    start: number,
    end: number,
    ask: S104Ask = {}
  ): Promise<S104Answer> => {
    const { signal, first, idle, datum, nodeMax } = ask;
    if (idle && !takes.has("signal")) {
      // A call that could not be told to stop could not give way to a planned region's ask.
      throw new S104Busy("the S-104 offer takes no signal, so it is asked only when due");
    }
    const refused = (): string | undefined => (signal?.aborted === true ? STOPPED : dropped());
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
        { first, idle, stop: abort }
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
      throw s104Refusal(late);
    }
    const answer = parseS104Answer(raw, points, now(), nodeMax, perSource);
    if (typeof answer === "string") {
      throw new Error(answer);
    }
    return answer;
  };
  return Object.assign(client, { dropped });
}

export function s104Client(): S104Client | string {
  return clientOf(offers);
}

import type { LonLat } from "../foundation/geo";

/**
 * Reading an S-104 answer (`s104.ts`) on the server's thread: its times, checked, and the bounds
 * on its size, applied before its content is read.
 */

export const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

export const finiteNumber = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/**
 * Whether the answer states `v`: the offer writes null for a field it has no value for (as JSON
 * would), so null is no statement, and only a stated value that is not of its kind is malformed.
 */
export const stated = (v: unknown): boolean => v !== undefined && v !== null;

/** `[lon, lat]` in degrees within their ranges, or undefined. */
export function lonLatOf(v: unknown): LonLat | undefined {
  if (!Array.isArray(v) || v.length !== 2) {
    return undefined;
  }
  const [lon, lat] = v.map(finiteNumber);
  return lon !== undefined && lat !== undefined && Math.abs(lon) <= 180 && Math.abs(lat) <= 90
    ? [lon, lat]
    : undefined;
}

/**
 * The most distinct times one answer may hold over all its points. A planned region's level is
 * taken at every time any of its points has (`regionProvider`), each over every point, so this
 * bounds that work at 400 points (`S104_LATTICE`); a 49 h window at this many is a value every
 * 3 minutes.
 */
export const S104_MAX_TIMES = 1000;

/**
 * The longest time read: a time to the nanosecond with an offset is 35 characters. Longer strings
 * are not times here, and are not scanned.
 */
const MAX_TIME_LENGTH = 40;

/**
 * The most distinct time strings one answer is read for: an instant may be spelled several ways
 * (`Z`, `+00:00`, fractions), so this is a few spellings of each of `S104_MAX_TIMES` instants.
 */
const MAX_TIME_STRINGS = 4 * S104_MAX_TIMES;

/** An ISO 8601 UTC or offset time: `Date.parse` alone takes 30 February as 2 March. */
const ISO_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The epoch ms of an ISO 8601 time; undefined for anything else, a date that is none included. */
export function timeOf(v: unknown): number | undefined {
  const m = typeof v === "string" && v.length <= MAX_TIME_LENGTH ? ISO_TIME.exec(v) : null;
  if (!m) {
    return undefined;
  }
  const n = (i: number): number => Number(m[i] ?? 0);
  const [year, month, day] = [n(1), n(2), n(3)];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > days || n(4) > 23 || n(5) > 59 || n(6) > 59) {
    return undefined;
  }
  const t = Date.parse(m[0]);
  return Number.isFinite(t) ? t : undefined;
}

/** Why an answer is too large to read: more sources than points, or a point with too many times. */
export function oversized(
  sources: readonly unknown[],
  points: readonly unknown[],
  asked: number
): string | undefined {
  if (sources.length > asked) {
    return `the S-104 answer describes ${sources.length} sources for ${asked} points`;
  }
  for (const p of points) {
    const t = record(p)?.times;
    if (Array.isArray(t) && t.length > S104_MAX_TIMES) {
      return `the S-104 answer holds ${t.length} times for one point, over ${S104_MAX_TIMES}`;
    }
  }
  return undefined;
}

/**
 * Reads each distinct time string once (`parse`), at most `MAX_TIME_STRINGS` of them, and counts
 * the distinct instants of the points it is given (`count`); past either bound it is `over`, with
 * why, and reads nothing more.
 */
export interface TimeReader {
  parse: (v: unknown) => number | undefined;
  count: (times: readonly number[]) => void;
  over?: string;
}

export function timeReader(): TimeReader {
  const seen = new Map<string, number | undefined>();
  const instants = new Set<number>();
  const r: TimeReader = {
    parse: (v) => {
      // A string too long to be a time is neither hashed nor kept.
      if (typeof v !== "string" || v.length > MAX_TIME_LENGTH || r.over !== undefined) {
        return undefined;
      }
      if (!seen.has(v)) {
        if (seen.size >= MAX_TIME_STRINGS) {
          r.over = `the S-104 answer spells its times over ${MAX_TIME_STRINGS} ways`;
          return undefined;
        }
        seen.set(v, timeOf(v));
      }
      return seen.get(v);
    },
    count: (times) => {
      for (const t of times) {
        instants.add(t);
      }
      if (instants.size > S104_MAX_TIMES) {
        r.over = `the S-104 answer holds over ${S104_MAX_TIMES} distinct times`;
      }
    }
  };
  return r;
}

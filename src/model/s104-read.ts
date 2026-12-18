/**
 * Reading an S-104 answer (`s104.ts`) on the server's thread: its times, checked, and the bounds
 * on its size, applied before its content is read.
 */

export const record = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * The most distinct times one answer may hold over all its points. A planned region's level is
 * taken at every time any of its points has (`regionProvider`), each over every point, so this
 * bounds that work at 400 points (`S104_LATTICE`); a 49 h window at this many is a value every
 * 3 minutes.
 */
export const S104_MAX_TIMES = 1000;

/** An ISO 8601 UTC or offset time: `Date.parse` alone takes 30 February as 2 March. */
const ISO_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The epoch ms of an ISO 8601 time; undefined for anything else, a date that is none included. */
export function timeOf(v: unknown): number | undefined {
  const m = typeof v === "string" ? ISO_TIME.exec(v) : null;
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

/** Reads each distinct time once; past `S104_MAX_TIMES` of them it reads none and is `over`. */
export function timeReader(): { read: (v: unknown) => number | undefined; over: boolean } {
  const seen = new Map<string, number | undefined>();
  const r = {
    over: false,
    read: (v: unknown): number | undefined => {
      if (typeof v !== "string" || r.over) {
        return undefined;
      }
      if (!seen.has(v)) {
        if (seen.size >= S104_MAX_TIMES) {
          r.over = true;
          return undefined;
        }
        seen.set(v, timeOf(v));
      }
      return seen.get(v);
    }
  };
  return r;
}

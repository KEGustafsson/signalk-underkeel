import fc from "fast-check";
import { classOf } from "../../src/engine/envelope";
import type { FootprintResult, Thresholds } from "../../src/engine/lookahead";
import { DEFAULT_LOOKAHEAD } from "../../src/engine/lookahead";
import { footprintStatus } from "../../src/engine/route-check";
import { classify as classifyCell } from "../../src/engine/ukc-tiles";
import { classify } from "../../src/engine/verdict";
import { probabilityBelowZero } from "../../src/foundation/stats";
import { sigmaExtra, thresholdDepth } from "../../src/model/uncertainty";

/**
 * A NaN risk, threshold or probability is never `ok`, `normal` or `clear` (review 2026-12-07,
 * uk-engine 9): every classifier reads risk through `reaches`, and scoring refuses a non-finite
 * threshold depth or σ.
 */

const level = fc.double({ min: 1e-6, max: 0.99, noNaN: true });
/** A risk or a level, NaN one draw in three. */
const maybeNaN = <T>(a: fc.Arbitrary<T>): fc.Arbitrary<T | number> =>
  fc.oneof(a, a, fc.constant(Number.NaN));
const thresholds = fc
  .tuple(maybeNaN(level), maybeNaN(level), maybeNaN(level))
  .map(([alert, warn, alarm]): Thresholds => ({ alert, warn, alarm }));

const footprint = (risk: number, mean: number | null): FootprintResult => ({
  t: 0,
  center: [22, 60],
  ring: [],
  buffer: 0,
  charted: 10,
  mean,
  sigma: 0.3,
  risk,
  uncovered: false,
  flags: 0,
  sigmaP: 0
});

describe("NaN fails closed", () => {
  test("no classifier calls a NaN risk or level safe", () => {
    let bad: unknown;
    fc.assert(
      fc.property(
        maybeNaN(fc.double({ min: 0, max: 1, noNaN: true })),
        maybeNaN(fc.oneof(fc.constant(null), fc.double({ min: -5, max: 5, noNaN: true }))),
        thresholds,
        maybeNaN(level),
        (risk, mean, th, p) => {
          const levels = Number.isNaN(th.alert) || Number.isNaN(th.warn);
          const opts = { ...DEFAULT_LOOKAHEAD, thresholds: th };
          const fp = footprint(risk, mean);
          const leg = footprintStatus(risk, 10, 0, false, p);
          const state = classify([fp], opts).state;
          const drawn = classOf(fp, th);
          // A cell's risk is NaN through its depth.
          const dMin = Number.isNaN(risk) ? Number.NaN : 10;
          const cell = classifyCell(
            { dMin, sigmaD: 0.3, sigmaP: 0, flags: 0, cellRef: 0 },
            { threshold: 1, sigmaExtra: 0.3, thresholds: th, degraded: false }
          );
          const nanRisk = Number.isNaN(risk);
          const safe =
            ((nanRisk || Number.isNaN(p)) && leg === "ok") ||
            ((nanRisk || levels) && (drawn === "clear" || cell === "clear")) ||
            ((nanRisk || levels || (mean !== null && Number.isNaN(mean))) && state === "normal");
          if (safe && bad === undefined) {
            bad = { risk, mean, th, p, leg, state, drawn, cell };
          }
        }
      ),
      { numRuns: 2000 }
    );
    expect(bad).toBeUndefined();
  });

  test("P(UKC < 0) of a NaN mean or σ is 1", () => {
    expect([
      probabilityBelowZero(Number.NaN, 0.3),
      probabilityBelowZero(Number.NaN, 0),
      probabilityBelowZero(1, Number.NaN)
    ]).toEqual([1, 1, 1]);
  });

  test("scoring refuses a non-finite threshold depth or σ", () => {
    const terms = {
      draft: { value: 2, sigma: 0.05 },
      wave: { value: Number.NaN, sigma: 0 },
      margin: 0
    };
    const wl = { h: 0, sigma: Number.POSITIVE_INFINITY, source: "test" };
    expect(() => thresholdDepth(terms, wl)).toThrow(RangeError);
    expect(() => sigmaExtra(terms, wl)).toThrow(RangeError);
  });
});

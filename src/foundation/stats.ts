/**
 * Standard normal CDF Φ(x), via the Abramowitz–Stegun 7.1.26 erf
 * approximation (absolute error < 1.5e-7). Exact at ±Infinity.
 */
export function normalCdf(x: number): number {
  if (x === Infinity) {
    return 1;
  }
  if (x === -Infinity) {
    return 0;
  }
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const poly =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-z * z);
  return x >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

/**
 * P(X < 0) for X ~ N(mean, sigma²). With sigma 0 the answer is 0 or 1;
 * mean −Infinity (land) and a NaN mean or σ are always 1.
 */
export function probabilityBelowZero(mean: number, sigma: number): number {
  if (mean === -Infinity || Number.isNaN(mean) || Number.isNaN(sigma)) {
    return 1;
  }
  if (!(sigma > 0)) {
    return mean < 0 ? 1 : 0;
  }
  return normalCdf(-mean / sigma);
}

/**
 * `risk` is at or above `level`. Written as `!(risk < level)` so a NaN risk or a NaN level
 * reaches every level: every status and class test reads risk through this, and NaN is never
 * `ok`, `normal` or `clear`.
 */
export function reaches(risk: number, level: number): boolean {
  return !(risk < level);
}

/** `v`, or a RangeError naming `what` when `v` is not a finite number. */
export function finite(v: number, what: string): number {
  if (!Number.isFinite(v)) {
    throw new RangeError(`${what} is not a finite number: ${v}`);
  }
  return v;
}

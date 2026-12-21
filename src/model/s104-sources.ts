import { finiteNumber, record, stated, timeOf } from "./s104-read";

/**
 * The sources an S-104 answer describes (`s104.ts`), read on the server's thread: each one's
 * dataDynamicity, datum, uncertainty, datum conversion and, where the offer announces it, the
 * model run its heights come from.
 */

/** S-100 dataDynamicity of a forecast (a hydrodynamic model run). */
export const DYNAMICITY_FORECAST = 5;
/** S-100 dataDynamicity of an astronomical prediction: the tide alone, no surge. */
export const DYNAMICITY_PREDICTION = 2;

/** What a source says of itself. */
export interface S104SourceInfo {
  id: string;
  /** S-100 dataDynamicity: 5 forecast, 2 astronomical prediction; others are taken as forecasts. */
  dataDynamicity: number;
  /** S-100 vertical datum code the heights are above; undefined when it states none. */
  datum: number | undefined;
  /** The source's own 1σ of a height, metres, when it states one. */
  uncertainty?: number;
  /** The separation grid the level is served through onto `datum`, when it is converted. */
  via?: { toDatum: string; grid: string };
  /**
   * The model run the heights come from, epoch ms (`sources[].issued`), read only where the offer
   * announces the field (`capabilities.s104Levels.fields`).
   */
  issued?: number;
  /**
   * Set where the offer announces `sources[].issued` and a forecast states none: its run is not
   * known, so it is taken as old, never as fresh (signalk-tidal-currents#42).
   */
  runUnknown?: true;
}

/**
 * The separation grid a source's level is served through, undefined when it states none, null
 * when it states one that cannot be read: a conversion may still have been made, so its σ is not
 * left out.
 */
function viaOf(v: unknown): S104SourceInfo["via"] | null {
  if (!stated(v)) {
    return undefined;
  }
  const via = record(v);
  return via && typeof via.toDatum === "string" && typeof via.grid === "string"
    ? { toDatum: via.toDatum, grid: via.grid }
    : null;
}

/**
 * The model run of a source (`perSource`: the offer announces `sources[].issued`): its time, that
 * a forecast's run is unknown, nothing where the offer does not announce the field or the source
 * is a prediction, or why it cannot be read.
 */
function runOf(
  s: Record<string, unknown>,
  id: string,
  prediction: boolean,
  perSource: boolean
): Pick<S104SourceInfo, "issued" | "runUnknown"> | string {
  if (!perSource) {
    return {};
  }
  if (!stated(s.issued)) {
    return prediction ? {} : { runUnknown: true };
  }
  const issued = timeOf(s.issued);
  return issued === undefined
    ? `the S-104 answer states an issue time of source ${id} that is not a time`
    : { issued };
}

/**
 * What a source says of itself, or why it cannot be read: a stated uncertainty, dataDynamicity
 * or issue time that is not of its kind is no reason to take the default, which may claim a
 * smaller σ, or a fresher forecast, than the source meant.
 */
function sourceOf(
  s: Record<string, unknown>,
  id: string,
  perSource: boolean
): S104SourceInfo | string {
  const datum = finiteNumber(s.s100VerticalDatum);
  const uncertainty = finiteNumber(s.uncertainty);
  const dynamicity = finiteNumber(s.dataDynamicity);
  if (stated(s.uncertainty) && !(uncertainty !== undefined && uncertainty >= 0)) {
    return `the S-104 answer states an uncertainty of source ${id} that is not a length`;
  }
  if (stated(s.dataDynamicity) && !(dynamicity !== undefined && Number.isInteger(dynamicity))) {
    return `the S-104 answer states a dataDynamicity of source ${id} that is not a code`;
  }
  const via = viaOf(s.via);
  if (via === null) {
    return `the S-104 answer states a datum conversion of source ${id} that cannot be read`;
  }
  const dataDynamicity = dynamicity ?? DYNAMICITY_FORECAST;
  const run = runOf(s, id, dataDynamicity === DYNAMICITY_PREDICTION, perSource);
  if (typeof run === "string") {
    return run;
  }
  return {
    id,
    dataDynamicity,
    datum: datum !== undefined && Number.isInteger(datum) ? datum : undefined,
    ...(uncertainty !== undefined && { uncertainty }),
    ...(via && { via }),
    ...run
  };
}

/**
 * The sources an answer describes, by id: each one's description, or why its points have no
 * level. A source described twice has no one datum to trust. `perSource`: the offer announces
 * each source's model run (`sources[].issued`).
 */
export function sourcesOf(
  list: readonly unknown[],
  perSource: boolean = false
): Map<string, S104SourceInfo | string> {
  const out = new Map<string, S104SourceInfo | string>();
  for (const v of list) {
    const s = record(v);
    if (s && typeof s.id === "string") {
      const id = s.id;
      out.set(
        id,
        out.has(id)
          ? `the S-104 answer describes source ${id} more than once`
          : sourceOf(s, id, perSource)
      );
    }
  }
  return out;
}

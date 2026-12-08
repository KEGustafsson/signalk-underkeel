import { isDeepStrictEqual } from "util";
import type { WaterLevel } from "../model/uncertainty";
import type { RouteCheckInput } from "./route-check";

/**
 * The water levels a leg's check read (`legSteps`, route-check.ts), so a verdict is kept only
 * while each reads the same again (`route-repair.ts`).
 */

/** The keys of RouteCheckInput whose values are functions. */
type InputFunction = {
  [K in keyof RouteCheckInput]-?: NonNullable<RouteCheckInput[K]> extends (
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof RouteCheckInput];

/** The signature every function of RouteCheckInput has: a water level over a window. */
type LevelFunction = RouteCheckInput["waterLevel"];

/** One call a leg's check made to a function of its input, and its answer. */
export interface LevelRead {
  fn: InputFunction;
  args: Parameters<LevelFunction>;
  level: WaterLevel;
}

/**
 * The functions of RouteCheckInput a check's reads are recorded from: every one, since its type
 * names each key. A function added to the input does not compile until it is listed here, so a
 * verdict kept by `readsSame` is never kept over an input it read and nobody compared.
 */
const RECORDED: Record<InputFunction, true> = { waterLevel: true, highWater: true };

/** `input`, each call to its functions appended to `reads`. */
export function recording(input: RouteCheckInput, reads: LevelRead[]): RouteCheckInput {
  const out = { ...input };
  for (const fn of Object.keys(RECORDED) as InputFunction[]) {
    const f: LevelFunction | undefined = input[fn];
    if (f) {
      out[fn] = (...args: Parameters<LevelFunction>): WaterLevel => {
        const level = f.apply(input, args);
        reads.push({ fn, args, level });
        return level;
      };
    }
  }
  return out;
}

/**
 * Whether each of `reads` answers the same from `input` now: a leg checked at the same time on
 * the same index then gets the same verdict (`route-repair.ts`).
 */
export function readsSame(input: RouteCheckInput, reads: readonly LevelRead[]): boolean {
  return reads.every(({ fn, args, level }) => {
    const f: LevelFunction | undefined = input[fn];
    return f !== undefined && isDeepStrictEqual(f.apply(input, args), level);
  });
}

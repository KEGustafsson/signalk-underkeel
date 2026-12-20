/**
 * How an S-104 ask is refused (`s104-offer`): busy for an idle ask, or its offer replaced, told
 * apart by class, never by an offer's error text.
 */

/** An `idle` ask made no call, or gave its call up, for another ask on the offer. */
export class S104Busy extends Error {
  constructor(why: string = "the S-104 offer is busy with another call") {
    super(why);
  }
}
/** Why an ask ended once its offer was replaced: an ask made again goes to the one that replaced it. */
export const S104_REPLACED = "the S-104 offer was replaced while it was asked";

/**
 * An ask ended, or its answer dropped, because another offer took the levels over: told by the
 * offer's selection (`s104-offer`), never by an offer's own error, whatever its text.
 */
export class S104Replaced extends Error {
  constructor() {
    super(S104_REPLACED);
  }
}

/**
 * Takes only the reasons `s104-offer` gives (`refused`, `dropped`, `waits`), so a text equal to
 * `S104_REPLACED` here is the selection's own word, never an offer's.
 */
export function s104Refusal(why: string): Error {
  return why === S104_REPLACED ? new S104Replaced() : new Error(why);
}

/**
 * How a wait on the offer ended short of its end: `false`, or the replacement that ended it, kept
 * though the selection may have turned back since, so the ask is made again of the offer selected.
 */
export const kept = (e: unknown): false => {
  if (e instanceof S104Replaced) {
    throw e;
  }
  return false;
};

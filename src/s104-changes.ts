/**
 * The change events of the tidalCurrentsS100 offer the S-104 levels are asked of
 * (signalk-tidal-currents#37): `watchS104` follows them through `follow`, and tells the
 * listeners of `onS104Change` when the levels may have changed.
 */

/** The part of the offer read here. */
interface ChangingOffer {
  onChange?: (
    listener: (event: unknown) => void,
    opts?: { onReady?: (info: unknown) => unknown }
  ) => unknown;
}

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null;

/** Told when the S-104 levels the offers serve may have changed (`onS104Change`). */
const changeListeners = new Set<() => void>();

/**
 * The subscription to change events now: one record per subscription, so a callback of an earlier
 * one that the other plugin failed to unsubscribe never counts, even when its offer is followed
 * again.
 */
interface Following {
  offer: ChangingOffer | undefined;
  stop: () => void;
}

let following: Following = { offer: undefined, stop: () => undefined };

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
 * not a current. An event that cannot be read counts, as does an entry with no quantity, and one
 * whose fields throw when read.
 */
function touchesLevels(event: unknown): boolean {
  try {
    return readsAsLevels(event);
  } catch {
    return true;
  }
}

function readsAsLevels(event: unknown): boolean {
  if (!isObject(event)) {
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
    (c: unknown) => !isObject(c) || (c as { quantity?: unknown }).quantity !== "current"
  );
}

/**
 * Follows the change events of `sub.offer`, the one the levels are asked of, where it has
 * `onChange`, and sets `sub.stop` to the call that stops it. A callback counts only while `sub` is
 * the subscription now. An `onChange` that throws, or gives no call back, follows none.
 */
function subscribe(sub: Following, offer: ChangingOffer): void {
  // Its callbacks count once `onChange` returned the call that ends them: one made while it runs
  // is dropped (`follow` says the levels moved anyway), and none counts if subscribing failed,
  // though the other plugin may keep them.
  let live = false;
  const mine = (): boolean => live && following === sub;
  try {
    // Read here too: a hook that throws when read leaves the offer asked on the interval.
    const on = offer.onChange;
    if (typeof on !== "function") {
      return;
    }
    const stop = on.call(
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
      live = true;
    }
  } catch {
    // Followed by no events, the offer is asked on the interval.
  }
}

/** Follows the change events of `offer` in place of the one followed, and says the levels moved. */
export function follow(offer: ChangingOffer | undefined): void {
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

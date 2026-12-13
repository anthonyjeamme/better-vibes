type Unlisten = () => void;

/**
 * Safe Tauri subscription, for direct use inside a `useEffect`.
 *
 * Tauri listeners are established asynchronously. Two traps follow, and both
 * happen as soon as an effect's dependencies change often:
 *
 *
 *  - the effect is cleaned up **before** the subscription exists — so we must
 *    unsubscribe as soon as it lands, or the listener stays behind as a ghost;
 *  - the unsubscribe is called twice, which throws inside Tauri
 *    (`Cannot read properties of undefined (reading 'handlerId')`).
 *
 * ```ts
 * useEffect(() => subscribe(agentIpc.onTurnEnd(handler)), [handler]);
 * ```
 */
export function subscribe(pending: Promise<Unlisten>): Unlisten {
  let stop: Unlisten | undefined;
  let dead = false;

  void pending
    .then((fn) => {
      if (dead) fn();
      else stop = fn;
    })
    .catch(() => {
      // A subscription that never lands must not surface as a rejected
      // promise: the caller has nothing to do with it.
    });

  return () => {
    dead = true;
    stop?.();
    stop = undefined;
  };
}

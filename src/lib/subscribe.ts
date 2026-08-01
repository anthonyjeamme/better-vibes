type Unlisten = () => void;

/**
 * Abonnement Tauri sûr, pour usage direct dans un `useEffect`.
 *
 * Les écoutes de Tauri s'établissent de façon asynchrone. Deux pièges en
 * découlent, et les deux se produisent dès que les dépendances d'un effet
 * changent souvent :
 *
 *  - l'effet est nettoyé **avant** que l'abonnement soit établi — il faut donc
 *    se désabonner dès qu'il arrive, sinon l'écoute reste fantôme ;
 *  - le désabonnement est appelé deux fois, ce qui plante à l'intérieur de
 *    Tauri (`Cannot read properties of undefined (reading 'handlerId')`).
 *
 * ```ts
 * useEffect(() => subscribe(acp.onTurnEnd(handler)), [handler]);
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
      // Un abonnement qui n'aboutit pas ne doit pas remonter en promesse
      // rejetée : l'appelant n'a rien à en faire.
    });

  return () => {
    dead = true;
    stop?.();
    stop = undefined;
  };
}

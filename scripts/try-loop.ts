/**
 * Le décompte de la boucle.
 *
 * `node --experimental-strip-types scripts/try-loop.ts`
 *
 * **Ce qu'on vérifie : le délai part de la fin du tour, et la boucle sait
 * s'arrêter.** Un tour qui finit avant le premier envoi n'est pas le nôtre ;
 * la phrase d'arrêt se lit sans casse ; le dernier tour permis arrête tout.
 */
import { loop } from "../src/store/loop.ts";

let bad = 0;
function check(name: string, ok: boolean, detail = "") {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || !detail ? "" : ` — ${detail}`}`);
}

const K = "c1";
const t0 = Date.now();
loop.start(K, { text: "vérifie la CI", minutes: 5, until: "Fini", max: 3 });
check("dû tout de suite", (loop.peek(K)?.due ?? Infinity) <= Date.now());

loop.handed(K, "un tour à la main");
check("un tour qui n'est pas le nôtre ne repousse pas le premier", (loop.peek(K)?.due ?? Infinity) <= Date.now());

loop.sent(K);
check("envoyé : en attente de la fin", loop.peek(K)?.due === null && loop.peek(K)?.n === 1);

check("la fin d'un tour ne l'arrête pas", loop.handed(K, "encore du travail") === false);
const due = loop.peek(K)?.due ?? 0;
check("prochain dans 5 min, depuis la fin", due >= t0 + 5 * 60_000 && due <= Date.now() + 5 * 60_000);

loop.start(K, { text: "vérifie la CI", minutes: 2, until: "Fini", max: 3 });
check("modifier garde les tours", loop.peek(K)?.n === 1);

loop.sent(K);
check("phrase d'arrêt, sans casse", loop.handed(K, "Tout est FINI.") === true && loop.peek(K) === null);

loop.start(K, { text: "x", minutes: 1, until: "", max: 2 });
loop.sent(K);
loop.handed(K, "a");
loop.sent(K);
check("au plus 2 tours", loop.handed(K, "b") === true && loop.peek(K) === null);

loop.start(K, { text: "x", minutes: 1, until: "", max: 0 });
for (let i = 0; i < 20; i++) {
  loop.sent(K);
  loop.handed(K, "");
}
check("sans limite", loop.peek(K)?.n === 20);
loop.stop(K);
check("arrêtée", loop.peek(K) === null);

// Surveillance : sans intervalle, seul le lien fait partir un tour.
loop.start(K, { text: "x", minutes: 0, until: "", max: 0 });
check("sans intervalle, rien au lancement", loop.peek(K)?.due === Infinity);
loop.handed(K, "un tour à la main");
check("un tour à la main ne programme rien", loop.peek(K)?.due === Infinity);
check("le lien fait partir", loop.fire(K) && (loop.peek(K)?.due ?? Infinity) <= Date.now());
loop.sent(K);
loop.fire(K);
loop.fire(K);
loop.fire(K);
check("trois appels pendant un tour : un seul en attente", loop.peek(K)?.again === true && loop.peek(K)?.due === null);
loop.handed(K, "");
check("le tour suivant part à la fin", (loop.peek(K)?.due ?? Infinity) <= Date.now() && loop.peek(K)?.again === false);
loop.sent(K);
loop.handed(K, "");
check("puis on attend de nouveau le lien", loop.peek(K)?.due === Infinity && loop.peek(K)?.n === 2);
loop.stop(K);
check("sans boucle, le lien ne lance rien", loop.fire(K) === false);

if (bad) process.exit(1);

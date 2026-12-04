import { LateLink, type TurnState } from "../src/lib/lateLink.ts";

/**
 * Un fil relié à sa ligne en plein tour : l'état « en cours » et le premier
 * message doivent partir au lien, pas à la fin du tour. On rejoue l'ordre du
 * pont (`bridge.ts`, `thread.ts`) : ce qui arrive sans ligne est confié à
 * `LateLink`, puis le lien relit le disque et republie.
 */

interface Item {
  k: "user" | "agent";
  t: string;
  phone?: boolean;
}

/** Le pont, réduit à ce qu'il publie : l'état et le fil de chaque ligne. */
function bridge() {
  const late = new LateLink<Item>();
  const linked = new Set<string>();
  const disk = new Map<string, Item[]>();
  const published = { state: new Map<string, TurnState>(), thread: new Map<string, Item[]>() };
  const threads = new Map<string, Item[]>();
  const setState = (c: string, s: TurnState) => {
    late.state(c, s);
    if (linked.has(c)) published.state.set(c, s);
  };
  return {
    published,
    disk,
    turnStart: (c: string) => setState(c, "running"),
    said(c: string, item: Item) {
      if (!linked.has(c)) return late.hold(c, item);
      threads.get(c)!.push(item);
      published.thread.set(c, [...threads.get(c)!]);
    },
    turnEnd(c: string, reply: string) {
      setState(c, "ready");
      if (!linked.has(c)) {
        // La fin de tour écrit le déroulé sur le disque (`persist`).
        late.ended(c);
        return;
      }
      threads.get(c)!.push({ k: "agent", t: reply });
      published.thread.set(c, [...threads.get(c)!]);
    },
    /** `onLinked` : le fil relu du disque (`seed`), et l'état republié. */
    link(c: string) {
      linked.add(c);
      const items = late.merge(c, [...(disk.get(c) ?? [])]);
      threads.set(c, items);
      published.thread.set(c, [...items]);
      const s = late.stateOf(c);
      if (s) setState(c, s);
    },
  };
}

let bad = 0;
function check(name: string, ok: boolean, got?: unknown) {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — ${JSON.stringify(got)}`}`);
}

{
  // Le cas du bug : le tour part, le premier message est dit, puis le lien.
  const b = bridge();
  b.turnStart("c1");
  b.said("c1", { k: "user", t: "Corrige les tests golden", phone: true });
  check("rien de publié avant le lien", !b.published.state.has("c1") && !b.published.thread.has("c1"));
  b.link("c1");
  check("« en cours » publié au lien", b.published.state.get("c1") === "running", b.published.state.get("c1"));
  const t = b.published.thread.get("c1") ?? [];
  check(
    "premier message publié au lien",
    t.length === 1 && t[0].k === "user" && t[0].t === "Corrige les tests golden" && !!t[0].phone,
    t
  );
  b.turnEnd("c1", "Fait.");
  check("prêt en fin de tour", b.published.state.get("c1") === "ready");
  check(
    "la réponse suit le premier message",
    JSON.stringify(b.published.thread.get("c1")?.map((i) => i.t)) === '["Corrige les tests golden","Fait."]',
    b.published.thread.get("c1")
  );
}

{
  // Un fil qui a déjà un passé sur le disque : le message s'ajoute à sa suite.
  const b = bridge();
  b.disk.set("c2", [
    { k: "user", t: "avant" },
    { k: "agent", t: "réponse d'avant" },
  ]);
  b.turnStart("c2");
  b.said("c2", { k: "user", t: "et maintenant ?" });
  b.link("c2");
  check(
    "le passé du disque, puis le message du tour",
    JSON.stringify(b.published.thread.get("c2")?.map((i) => i.t)) ===
      '["avant","réponse d\'avant","et maintenant ?"]',
    b.published.thread.get("c2")
  );
}

{
  // Relié après la fin du tour : rien à republier comme « en cours », et le
  // message, que le disque porte désormais, n'est pas mis deux fois.
  const b = bridge();
  b.turnStart("c3");
  b.said("c3", { k: "user", t: "bonjour" });
  b.turnEnd("c3", "salut");
  b.disk.set("c3", [
    { k: "user", t: "bonjour" },
    { k: "agent", t: "salut" },
  ]);
  b.link("c3");
  check("pas d'« en cours » après la fin du tour", !b.published.state.has("c3"), b.published.state.get("c3"));
  check("pas de doublon", b.published.thread.get("c3")?.length === 2, b.published.thread.get("c3"));
}

{
  // Le disque a déjà le message (fin de tour écrite juste avant le lien) :
  // la fusion ne le remet pas.
  const late = new LateLink<Item>();
  late.hold("c4", { k: "user", t: "x" });
  const got = late.merge("c4", [{ k: "user", t: "x" }]);
  check("fusion sans doublon", got.length === 1, got);
  check("rendu une fois, puis oublié", late.merge("c4", []).length === 0);
}

{
  // Aucun tour, aucun message : le lien ne publie aucun état.
  const b = bridge();
  b.link("c5");
  check("fil au repos : pas d'état republié", !b.published.state.has("c5"));
}

process.exit(bad ? 1 : 0);

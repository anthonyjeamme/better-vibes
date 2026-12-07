import { ALL, partsFor, patched, reloader, type Part } from "../mobile/src/live.ts";

/**
 * Le direct du téléphone : ce qu'un changement fait relire, la ligne posée
 * sans relire, et les relectures regroupées — sans jamais perdre la dernière.
 */

let failed = 0;
function check(name: string, ok: boolean) {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "RATÉ"} ${name}`);
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// --- Ce qu'un changement fait relire ---
check("un battement de poste ne relit que les machines", same(partsFor("machines", "UPDATE"), ["machines"]));
check("une conversation créée relit les conversations", same(partsFor("conversations", "INSERT"), ["conversations"]));
check("un projet mis à jour ne relit que les projets", same(partsFor("projects", "UPDATE"), ["projects"]));
check("un projet qui apparaît relit tout", same(partsFor("projects", "INSERT"), ALL));
check("un projet qui disparaît relit tout", same(partsFor("projects", "DELETE"), ALL));
for (const t of ["project_access", "project_shares", "org_members", "inconnue"])
  check(`${t} relit tout`, same(partsFor(t, "UPDATE"), ALL));

// --- La ligne posée sans relire ---
const rows = [
  { id: "a", title: "A", state: "ready", activity: null as unknown, last_reply: "long" },
  { id: "b", title: "B", state: "ready", activity: null as unknown, last_reply: "" },
];
const KEYS = ["id", "title", "state", "activity", "last_reply"];
const p1 = patched(rows, { id: "a", state: "running", activity: [{ title: "x" }], transcript: ["gros"] }, KEYS);
check("la ligne connue est mise à jour", p1?.[0].state === "running" && same(p1?.[0].activity, [{ title: "x" }]));
check("une colonne absente de la charge garde sa valeur", p1?.[0].last_reply === "long");
check("une colonne qu'on ne tient pas n'entre pas", !("transcript" in (p1?.[0] ?? {})));
check("les autres lignes et l'original ne bougent pas", p1?.[1] === rows[1] && rows[0].state === "ready");
check("ligne inconnue : il faut relire", patched(rows, { id: "z", state: "running" }, KEYS) === null);
check("charge amputée par le serveur : il faut relire", patched(rows, { id: "a" }, KEYS, ["Error 413"]) === null);
check("charge vide : il faut relire", patched(rows, null, KEYS) === null);
check("une valeur remise à rien est bien posée", patched(p1!, { id: "a", activity: null }, KEYS)?.[0].activity === null);

// --- Les relectures regroupées, sur une horloge qu'on avance à la main ---
function bench(gap = 2000) {
  let now = 0;
  let timers: { at: number; f: () => void }[] = [];
  const runs: { at: number; parts: Part[] }[] = [];
  let release: (() => void) | null = null;
  let hold = false;
  const r = reloader(
    async (parts) => {
      runs.push({ at: now, parts: [...parts].sort() });
      if (hold) await new Promise<void>((ok) => (release = ok));
    },
    gap,
    () => now,
    (f, ms) => {
      const t = { at: now + ms, f };
      timers.push(t);
      return t;
    },
    (h) => (timers = timers.filter((t) => t !== h))
  );
  const settle = async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  };
  return {
    r,
    runs,
    holding: (v: boolean) => (hold = v),
    finish: async () => {
      release?.();
      release = null;
      await settle();
    },
    advance: async (ms: number) => {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= end).sort((x, y) => x.at - y.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.f();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}

{
  const b = bench();
  void b.r.request(ALL, true);
  await b.advance(0);
  check("la première lecture part tout de suite, entière", b.runs.length === 1 && b.runs[0].parts.length === ALL.length);

  // Une rafale : cent changements en une seconde.
  for (let i = 0; i < 100; i++) void b.r.request(i % 2 ? ["machines"] : ["conversations"]);
  await b.advance(1000);
  check("rien ne repart avant deux secondes", b.runs.length === 1);
  await b.advance(1000);
  check("la rafale donne une seule relecture, des deux tables", b.runs.length === 2 && same(b.runs[1].parts, ["conversations", "machines"]));
  await b.advance(60_000);
  check("et rien d'autre ensuite", b.runs.length === 2 && !b.r.busy());
}

{
  // Un changement par 100 ms pendant une minute : la boucle d'hier.
  const b = bench();
  void b.r.request(ALL, true);
  await b.advance(0);
  for (let i = 0; i < 600; i++) {
    void b.r.request(["asks"]);
    await b.advance(100);
  }
  await b.advance(5000);
  check(`600 changements en une minute : ${b.runs.length} relectures, pas plus de 32`, b.runs.length <= 32);
}

{
  // Ce qui arrive pendant une relecture part dans la suivante.
  const b = bench();
  b.holding(true);
  void b.r.request(["machines"], true);
  await b.advance(0);
  let told = false;
  void b.r.request(["asks"]).then(() => (told = true));
  check("occupé pendant la relecture", b.r.busy());
  await b.advance(10_000);
  check("jamais deux relectures à la fois", b.runs.length === 1);
  b.holding(false);
  await b.finish();
  check("la demande n'est pas rendue par la relecture qui ne la couvrait pas", !told);
  await b.advance(2000);
  check("la dernière demande n'est pas perdue", b.runs.length === 2 && same(b.runs[1].parts, ["asks"]) && told);
}

{
  // Un geste de l'humain n'attend pas l'écart.
  const b = bench();
  void b.r.request(ALL, true);
  await b.advance(0);
  void b.r.request(["machines"]);
  let told = false;
  void b.r.request(ALL, true).then(() => (told = true));
  await b.advance(0);
  check("urgent : part tout de suite, avec ce qui attendait", b.runs.length === 2 && told);
  await b.advance(10_000);
  check("et le minuteur d'avant ne relance rien", b.runs.length === 2);
}

{
  // Arrêté : plus rien ne part, et personne ne reste suspendu.
  const b = bench();
  let told = false;
  void b.r.request(["machines"]).then(() => (told = true));
  b.r.stop();
  await b.advance(10_000);
  check("arrêté : rien ne part, la demande est rendue", b.runs.length === 0 && told);
}

if (failed) {
  console.log(`\n${failed} essai(s) raté(s)`);
  process.exit(1);
}
console.log("\ntout passe");

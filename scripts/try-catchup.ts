import { CatchUp } from "../src/lib/catchUp.ts";

/**
 * Une fenêtre qui se branche en plein tour : le tour que Rust dit en cours se
 * rouvre, sauf s'il a bougé pendant la question — un tour rouvert après sa fin
 * resterait ouvert pour toujours.
 */
let failed = 0;
function check(name: string, got: unknown, want: unknown) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` — ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`}`);
}

const idle = () => 0;

{
  const c = new CatchUp();
  c.begin();
  check("un tour manqué se rouvre", c.settle({ hotfix: 1 }, idle), [["hotfix", 1]]);
}
{
  const c = new CatchUp();
  c.begin();
  c.heard("hotfix"); // sa fin arrive pendant la question
  check("un tour fini pendant la question reste fini", c.settle({ hotfix: 1 }, idle), []);
}
{
  const c = new CatchUp();
  c.begin();
  check(
    "un tour déjà compté ici n'est pas compté deux fois",
    c.settle({ hotfix: 1 }, (k) => (k === "hotfix" ? 1 : 0)),
    []
  );
}
{
  const c = new CatchUp();
  c.begin();
  check("rien en cours, rien à rouvrir", c.settle({}, idle), []);
}
{
  const c = new CatchUp();
  c.heard("hotfix"); // entendu avant la question : ne compte pas
  c.begin();
  check("ce qu'on a entendu avant la question ne masque rien", c.settle({ hotfix: 2 }, idle), [["hotfix", 2]]);
}

process.exit(failed ? 1 : 0);

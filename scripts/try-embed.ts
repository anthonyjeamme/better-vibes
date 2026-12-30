import { readFileSync } from "node:fs";
import { isLocal, pageOf, readEmbed, type Embed, type NeedState } from "../src/lib/embed.ts";

/** Une page posée dans un fil : ce qu'on accepte de lire, et l'adresse qui en sort. */
let bad = 0;
function check(name: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) === JSON.stringify(want)) return;
  bad++;
  console.log(`✗ ${name}\n  attendu ${JSON.stringify(want)}\n  obtenu  ${JSON.stringify(got)}`);
}
const read = (o: unknown) => readEmbed(JSON.stringify(o));
const page = (o: unknown) => read(o) as Embed;
const up = (url: string | null, lan: string | null = null): NeedState => ({
  name: "web", state: "ready", foreign: false, url, lan, command: "", code: null, tail: [],
});

check("un bloc à moitié écrit", readEmbed('{"path": "/a", "nee'), "json");
check("une liste n'est pas un bloc", readEmbed("[1]"), "json");
check("rien à montrer", read({ title: "x" }), "empty");
check("une dépendance vide", read({ needs: [{}] }), "need");
check("un service par son nom", page({ needs: "web" }).needs, [{ service: "web" }]);
check(
  "un serveur de worktree",
  page({ needs: [{ command: "pnpm x", dir: "worktrees/a", port: 3105, name: "A" }] }).needs,
  [{ name: "A", port: 3105, command: "pnpm x", dir: "worktrees/a" }]
);
check("une tâche de process", page({ needs: [{ process: "bandit" }] }).needs, [{ process: "bandit" }]);
check("localhost seul : son port est la dépendance", [page({ url: "http://localhost:3000/a?b=1" }).needs, page({ url: "http://localhost:3000/a?b=1" }).path], [[{ port: 3000 }], "/a?b=1"]);
for (const url of ["javascript:alert(1)", "file:///c:/x", "http://exemple.fr", "tauri://localhost", "http://tauri.localhost/"])
  check(`refusé : ${url}`, read({ url }), "url");
check("une largeur en texte, bornée", [page({ needs: ["a"], width: "390" }).width, page({ needs: ["a"], width: 9 }).width, page({ needs: ["a"], width: "large" }).width], [390, 200, undefined]);

check("le chemin suit l'adresse réelle", pageOf(page({ needs: ["web"], path: "tarifs" }), [up("http://localhost:3001")]), "http://localhost:3001/tarifs");
check("un chemin ne change pas d'hôte", new URL(pageOf(page({ needs: ["web"], path: "//ailleurs.fr/x" }), [up("http://localhost:3001")])!).host, "localhost:3001");
check("sans port connu, pas d'adresse", pageOf(page({ needs: ["web"] }), [up(null)]), null);
check("au téléphone, l'adresse du réseau local", pageOf(page({ needs: ["web"] }), [up("http://localhost:1", "http://192.168.1.2:1")], true), "http://192.168.1.2:1/");
check("le compte à connecter", [page({ needs: ["web"], account: " Admin " }).account, page({ needs: ["web"] }).account], ["Admin", ""]);
check("l'identité où ouvrir", [page({ needs: ["web"], identity: " Office " }).identity, page({ needs: ["web"] }).identity], ["Office", ""]);
check("le profil préparé", [page({ needs: ["web"], profile: " 3fa9 " }).profile, page({ needs: ["web"] }).profile], ["3fa9", ""]);
check("en ligne ou ici", [isLocal(page({ url: "https://a.fr" })), isLocal(page({ needs: ["web"] })), isLocal(page({ url: "http://127.0.0.1:3/", needs: ["web"] }))], [false, true, true]);

check(
  "la copie du téléphone est la même",
  readFileSync("mobile/src/embed.ts", "utf8").replace(/\r/g, "") === readFileSync("src/lib/embed.ts", "utf8").replace(/\r/g, ""),
  true
);
if (bad) process.exit(1);
console.log("embed : tout passe");

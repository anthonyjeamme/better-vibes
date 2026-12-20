// Les identifiants de modèle, côté connecteur vocal. Sans dépendance : testé
// par `scripts/try-voice-models.ts`.

export interface Knob {
  id: string;
  name: string;
  currentValue?: string;
  options: { value: string; name: string }[];
}

// **Toujours avec le fournisseur devant** (`claude:default`,
// `codex:gpt-6.3-astra`). Le poste publie les modèles du fil sans préfixe et
// ceux de l'autre fournisseur avec (`crates/agents/src/catalog.rs`) : sans
// préfixe veut donc dire « celui de ce fil-là ». Repris pour un autre fil — un
// fil neuf démarre chez Claude —, « gpt-6.3-astra » partait chez Claude, qui ne
// le connaît pas ; et la liste changeait de forme selon le fil le plus récent.
// Le poste retire le préfixe quand il nomme le fournisseur en place
// (`catalog::own`).
const PROVIDERS = ["claude", "codex"];
const LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };

const prefixOf = (v: string) => {
  const i = v.indexOf(":");
  return i > 0 && PROVIDERS.includes(v.slice(0, i)) ? v.slice(0, i) : null;
};
const bare = (v: string) => (prefixOf(v) ? v.slice(v.indexOf(":") + 1) : v);

/** Le fournisseur du fil qui a publié ces modèles : le seul qui n'y a pas de
 *  préfixe, ou à défaut celui que nomme l'étiquette (« Claude · Opus »). */
function ownerOf(k: Knob): string | null {
  const foreign = new Set(k.options.map((o) => prefixOf(o.value)).filter(Boolean));
  const left = PROVIDERS.filter((p) => !foreign.has(p));
  if (foreign.size && left.length === 1) return left[0];
  const label = k.options.find((o) => !prefixOf(o.value))?.name.split(" · ")[0];
  return PROVIDERS.find((p) => LABELS[p] === label) ?? null;
}

/** Le sélecteur de modèle, ses identifiants préfixés de leur fournisseur. */
export function absolute(k: Knob): Knob {
  const owner = ownerOf(k);
  if (!owner) return k;
  const fix = (v: string) => (prefixOf(v) ? v : `${owner}:${v}`);
  return {
    ...k,
    ...(k.currentValue ? { currentValue: fix(k.currentValue) } : {}),
    options: k.options.map((o) => ({ ...o, value: fix(o.value) })),
  };
}

/**
 * La valeur telle qu'on l'envoie au fil visé : sans le préfixe s'il nomme le
 * fournisseur du fil. Le poste 0.7.1 accepte les deux formes
 * (`catalog::own`) ; les postes plus anciens ne comprennent que celle-ci.
 * `provider` : celui du fil, `null` si on ne le sait pas (la valeur part
 * préfixée).
 */
export function forTarget(value: string, provider: string | null): string {
  return provider && prefixOf(value) === provider ? bare(value) : value;
}

/** Le fournisseur d'un identifiant préfixé (`codex:…` → `codex`). */
export const providerOf = prefixOf;

/** « Claude Fable 5.2 », « fable 5-2 », « claude-fable-5-2 » : la même chose. */
const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/\bclaude\b/g, "")
    .replace(/[^a-z0-9]/g, "");

/** Les modèles qui répondent à ce qui est demandé : l'identifiant exact seul,
 *  sinon tous ceux qui s'en rapprochent — avec ou sans le fournisseur. */
export function matchModel<T extends { value: string; name: string }>(asked: string, options: T[]): T[] {
  const want = asked.trim();
  const exact = options.find((o) => o.value === want);
  if (exact) return [exact];
  const n = norm(want);
  return options.filter(
    (o) => norm(o.value) === n || norm(bare(o.value)) === n || norm(o.name) === n
  );
}

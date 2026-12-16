/**
 * Le nom d'un fournisseur d'agent, tel qu'on l'affiche.
 *
 * Des noms propres : ils ne se traduisent pas. Un fournisseur inconnu garde son
 * identifiant plutôt que de disparaître.
 */
export const providerName = (id: string): string =>
  ({ claude: "Claude", codex: "Codex" } as Record<string, string>)[id] ?? id;

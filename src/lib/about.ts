/**
 * Ce que la machine a de quoi faire tourner — la forme de `about` côté Rust
 * (`src-tauri/src/about.rs`), partagée par l'accueil et la fenêtre « À propos ».
 */

export interface Requirement {
  ok: boolean;
  detail: string;
  fix: string;
}

/** Un fournisseur d'agent : installé, puis connecté. */
export interface ProviderState {
  id: "claude" | "codex";
  name: string;
  installed: Requirement;
  /** Absent quand il n'est pas installé. */
  account: Requirement | null;
  /** Le forfait, quand le fournisseur le dit (« max », « plus »…). */
  plan: string | null;
  usable: boolean;
  /** La commande qui connecte, à taper dans un terminal. */
  loginCommand: string;
}

export interface About {
  version: string;
  node: Requirement;
  providers: ProviderState[];
  /** Node, et au moins un fournisseur installé et connecté. */
  usable: boolean;
}

# Essayer Claude (SDK) et Codex sans toucher à l'appli de tous les jours

La branche `codex-fournisseur` change la façon dont l'atelier parle aux agents :
Claude passe par le SDK Claude Agent (`sidecar/claude.mjs`), Codex par
`codex app-server`, et tout le reste de l'appli ne voit plus que la brique
`crates/agents`. Cette page dit comment l'essayer **à côté** de l'application
installée, sans abîmer ses sessions ni réveiller le pont du téléphone.

## Lancer la version d'essai

```
git switch codex-fournisseur
pnpm install
pnpm vendor
pnpm trial
```

`pnpm trial` lance l'appli en développement avec `src-tauri/tauri.trial.conf.json`,
qui change deux choses :

- **un autre identifiant** (`dev.bettervibes.trial`) : les réglages de
  l'application, la liste des projets, les pointeurs de session
  (`sessions.json`), le forfait gardé (`plan.json`) et les données de la
  fenêtre (connexion au téléphone comprise) sont rangés à part, dans
  `%APPDATA%\dev.bettervibes.trial`. L'appli installée ne voit rien de tout ça ;
- **le pont du téléphone reste éteint** : la fenêtre de service ne se connecte
  pas, ne suit aucun fil et ne répond à aucun message. C'est l'appli de tous les
  jours qui garde le téléphone.

Les deux peuvent tourner en même temps.

## Une précaution : un projet d'essai

Ce qui vit **dans le dossier d'un projet** (`.better-vibes/` : la liste des
conversations, les transcrits, les tâches, les réglages du projet) est commun aux
deux applis. Pour ne pas mélanger, ouvre dans la version d'essai **un dossier à
part** — un petit dépôt créé pour l'occasion — et pas `better-vibes` lui-même.

## Ce qu'il faut essayer

1. **La question d'ouverture** « l'agent demande-t-il ? » : réponds, puis vérifie
   dans les réglages du projet (onglet Agent) qu'il y a **une réponse par
   fournisseur** (Claude, Codex), modifiable séparément.
2. **Un fil Claude** : un message, une commande shell (autorisation demandée en
   mode « qu'il demande »), un fichier modifié (le diff s'affiche).
3. **Glisser un message pendant que Claude travaille** : il doit entrer dans le
   tour en cours (pas de tour à part, pas d'outil coupé).
4. **Arrêter** un tour en plein travail.
5. **`/compact`** sur un fil Claude puis sur un fil Codex : une ligne
   « compactage » s'ouvre puis se ferme.
6. **Passer à Codex** : dans le sélecteur de modèle, choisis un modèle
   « Codex · … ». Le fil repart sur une session neuve chez Codex (la mémoire de
   Claude ne le suit pas). Même chose dans l'autre sens.
7. **Un fil Codex** : un message, une commande (autorisation en mode « qu'il
   demande »), un fichier modifié (le patch s'affiche), un message glissé, un arrêt.
8. **Fermer et rouvrir l'appli d'essai** : chaque fil rouvre sa session chez son
   fournisseur et s'en souvient.
9. **Reprendre une session** depuis la liste des sessions : les sessions Codex y
   apparaissent avec leur badge.
10. **Le forfait** : le panneau montre les limites Claude et Codex. Le bouton
    « relire » interroge Codex (gratuit) et fait répondre « OK » à Claude sur
    Haiku (un tour minuscule).
11. **La consommation** du projet : Claude en dollars, Codex en jetons (pas de
    prix sur un forfait).
12. **Les serveurs MCP** (réglages du projet) : l'onglet des serveurs du moteur
    propose Claude ou Codex.

Les journaux de la version d'essai sont dans
`%LOCALAPPDATA%\dev.bettervibes.trial\logs\better-vibes essai.log` (ou la
console de `pnpm trial`). Au démarrage, on doit y lire « version d'essai : pont
du téléphone éteint ». La version d'essai lance son propre service (le moteur,
`--service`), avec son propre `service.json` : elle ne se branche jamais sur
celui de l'appli installée.
`BV_CODEX_TRACE=1` avant `pnpm trial` y écrit tout ce que Codex envoie.

## Les tests

`pnpm test` lance, en plus des tests habituels, ceux de la brique — dont 15
rejeux de sessions **réelles** enregistrées (`crates/agents/tests/tapes/`) :
tour simple, refus, message glissé pendant une autorisation, interruption,
plantage puis reprise, compactage, changement de modèle, limite atteinte (bande
retouchée à la main), pour Claude et pour Codex.

Réenregistrer une bande (de vrais tours, donc à faire avec parcimonie) :
`cargo run --manifest-path crates/agents/Cargo.toml --features testkit --example record -- <claude|codex> <scénario> crates/agents/tests/tapes`
avec `CLAUDE_BRIDGE`, `CLAUDE_EXE`, `CODEX_LAUNCH` et `RECORD_WORKDIR` (voir
l'en-tête de `examples/record.rs`).

# La structure d'un projet

Où vont le dépôt, ses worktrees et la config, et ce que Better Vibes en fait.

Code : `src-tauri/src/layout.rs` (reconnaître, fusionner), `worktrees.rs`
(lister, créer), `migrate.rs` (ranger un ancien projet),
`src/components/Worktrees.tsx`.

## La convention

```
workspace/<projet>/                 le projet : un conteneur, pas un dépôt
├── main/                           le dépôt git
│   └── .better-vibes/              config partagée, commitée
├── worktrees/<nom>/                un worktree par chantier
└── .better-vibes/                  config du poste, jamais commitée
```

**Partagé** (dans le dépôt) : `services.json`, `commands.json`, `deploys.json`,
`links.json`, `bookmarks.json`, `mcp.json`, `domains.json`, `sources.json`,
`tasks/`, `agents/`, `process/`, l'icône.

**Personnel** (dans le conteneur) : `notes.md`, `settings.json`, `captures/` et
`captures.md`, `attachments/`, `conversations.json`, `archived.json`, `logs/`,
`runs/`, `chantiers/`, `usage.jsonl`, `workspace.yaml`.

Les réglages ne se lisent **jamais** dans le dépôt : ils portent des
autorisations (pousser sans demander, par exemple), et un clone n'a pas à les
accorder.

## Comment la forme se reconnaît

1. Un `.git` à la racine : projet à l'ancienne. Tout est dans
   `<projet>/.better-vibes/`, comme avant.
2. Sinon, le dépôt que nomme `.better-vibes/workspace.yaml`.
3. Sinon `main/`, s'il contient un `.git`.
4. Sinon, un dossier ordinaire, lu comme un projet à l'ancienne. C'est le cas
   d'un dossier qui rassemble plusieurs dépôts.

Un dépôt qui ne s'appelle pas `main` se déclare :

```yaml
format: 1
kind: workspace

paths:
  main: better-vibes
  worktrees: worktrees
```

## Qui l'emporte

**Le personnel, champ par champ, pour un même identifiant.** Dans
`<projet>/.better-vibes/services.json` :

```json
{ "services": [
  { "id": "web", "port": 3100 },
  { "id": "storybook", "hidden": true }
] }
```

`web` garde la commande du dépôt et change de port sur ce poste ; `storybook`
ne s'y montre plus. Un identifiant que le dépôt ne connaît pas s'ajoute. Cela
vaut pour les services, les commandes, les déploiements, les liens et les
favoris (identifiés par leur adresse).

Deux exceptions :

- un **serveur MCP** du poste remplace en entier celui du même nom : mêler
  l'adresse de l'un et les clés de l'autre enverrait un secret au mauvais
  endroit ;
- `tasks/`, `agents/`, `domains.json` et `sources.json` ne se fusionnent pas :
  ceux du dépôt, ou ceux du conteneur si le dépôt n'en a pas.

**Un `dir` se lit depuis le dossier de la config qui l'écrit.** Dans le dépôt,
`"dir": ""` est le dépôt ; dans le conteneur, c'est le conteneur.

**Une modification retourne là où l'élément est défini.** S'il est dans les
deux, la différence va au personnel. Un nouvel élément va au dépôt, sauf si son
dossier en sort.

## Les worktrees

Leur place est `<projet>/worktrees/<nom>`, sur la branche du même nom. Les
agents les créent par l'outil `worktree_create`, les process par eux-mêmes.
Dans un projet à l'ancienne, `worktrees/` est noté dans `.git/info/exclude` :
git ne le montre pas comme du travail à commiter.

Le panneau, sous les services, montre chaque worktree que git connaît : sa
branche, ses fichiers modifiés ou nouveaux, ses commits qu'aucun dépôt distant
n'a, et s'il est **mal rangé** — ailleurs que dans `worktrees/`.

## Ranger un projet à l'ancienne

« Ranger ce projet… », dans ce même panneau, montre ce qui va bouger, puis :

1. déplace les worktrees dans `worktrees/` (`jeu-eau`, à côté de `jeu`, devient
   `worktrees/eau`) ;
2. déplace tout le reste dans `main/` ;
3. remonte la config personnelle dans le conteneur ;
4. redit à git où sont les worktrees ;
5. compare l'état git d'avant et d'après : branches, remises, et l'état de
   chaque fichier dans chaque worktree.

Tout est **renommé** sur place, rien n'est cloné : le travail non commité et les
fichiers ignorés suivent. Chaque geste est noté avant d'être fait. Un refus ou
un écart remet tout comme avant ; après un arrêt brutal, le panneau propose de
revenir en arrière.

Le dossier du projet ne change pas de chemin : ses secrets et ses conversations
lui restent attachés.

Ce que ça ne fait pas, à savoir :

- **aucun commit.** Un fichier personnel que le dépôt versionne y reste ; les
  notes et les réglages sont copiés dans le conteneur, et c'est cette copie qui
  compte. Les retirer du dépôt est un commit à faire ensuite ;
- `node_modules` est souvent à réinstaller, un `target/` Rust à refaire : ils
  gardent des chemins entiers ;
- une conversation ouverte dans un **sous-dossier** du dépôt ne retrouve pas sa
  session : ce sous-dossier a changé de place ;
- Claude Code, lancé dans le conteneur, ne charge pas de lui-même le
  `CLAUDE.md` ni le `.claude/` du dépôt. L'agent reçoit la consigne de lire le
  premier ; les hooks et permissions du second ne s'appliquent pas.

Refusé : sous-modules, opération git en cours, service ou agent au travail dans
le projet, autre projet déclaré à l'intérieur.

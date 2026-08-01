# better-vibes

Une tour de contrôle pour piloter des agents. Pas un IDE — voir
[`docs/CHARTE.md`](docs/CHARTE.md), le document de référence : on tranche les
décisions contre ce texte.

Tu ne pilotes pas, tu autorises et tu sépares. La ressource rare n'est pas le
calcul, c'est ton attention.

> L'attention humaine est la seule ressource rare.

## État : squelette

Ce qui existe vraiment :

- **une fenêtre OS par projet** — le point de départ de tout le projet, pouvoir
  mettre un projet par bureau virtuel ;
- **un registre de projets** persistant : actifs / archivés / épinglés, détection
  des dossiers disparus, suggestions d'archivage que l'humain promeut d'un clic
  (jamais automatiques — charte §1) ;
- **la coquille de l'atelier** (charte §7) : les trois voies *Ton tour · En cours ·
  En attente*, les postes d'exécution, les domaines, le plafond en vol.

Ce qui n'existe pas encore, et qu'il ne faut pas croire en regardant l'écran :
l'atelier tourne sur des **données de démonstration** (`src/demo.ts`, désactivable
par la case en haut à droite). Il n'y a ni agent, ni ordonnanceur, ni empreintes,
ni superviseur, ni ACP.

## Lancer

```sh
pnpm install
pnpm tauri dev
```

Prérequis : Node, pnpm, Rust, et WebView2 (fourni avec Windows 11).

## Où est quoi

```
docs/CHARTE.md         le document de référence
docs/consommation.md   ce que l'outil dépense, et comment on le sait
docs/hermes.md         ce qu'on retient de Hermes Agent, et ce qu'on écarte
src/
  windows/Launcher.tsx l'accueil : la liste des projets
  windows/Workspace.tsx la coquille de l'atelier
  demo.ts              données de démo — à supprimer dès que le modèle existe
  ipc.ts               la frontière avec Rust, typée
src-tauri/src/
  projects.rs          registre des projets (état de l'app)
  windows.rs           une fenêtre = un projet
```

Le label de la fenêtre Tauri porte la route : `launcher`, ou `project:<id>`. Pas
de routeur, pas d'état partagé entre fenêtres.

## Une distinction à ne pas perdre

Le registre des projets vit dans le dossier de config de l'application — c'est
l'état *de l'app*, la liste des dossiers qu'elle connaît.

L'état du **travail** — domaines, tâches, décisions, empreintes — vivra dans des
fichiers **dans le repo de chaque projet**, versionnés par git (charte §6). Ce
n'est pas la même chose et ça ne doit jamais se mélanger.

## Prochaines étapes

1. **Spiker l'adaptateur ACP** (`@zed-industries/claude-code-acp`) : savoir ce qui
   traverse réellement — permissions, diffs, plan mode, skills. Tant qu'on ne sait
   pas, la couche compréhension est de la spéculation. C'est le point le plus
   dérisquant.
2. Le modèle de travail sur disque : domaines, tâches, décisions.
3. L'écran de **compréhension** — le seul qui a le droit d'être léché.

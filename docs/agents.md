# Agents autonomes

Un agent autonome part seul quand une source surveillée a du nouveau. Il ouvre
une conversation Better Vibes ordinaire, visible au PC et au téléphone.

Au PC, elle ne se pose pas parmi les autres : un seul indicateur, dans la barre
de titre, dit combien travaillent et les ouvre. Elle ne prend une carte que si
l'agent attend une réponse. Au téléphone, elle est dans la liste.

Finie proprement, elle part seule aux archives, où elle reste lisible. Restent
visibles : un échec, une conversation où l'humain a écrit, une fin que l'agent
n'a pas déclarée. L'indicateur signale les échecs et sait archiver le reste.

Rien ne se règle par l'interface, sauf les clés : Claude écrit les fichiers à la
demande de l'humain, puis appelle l'outil `agent_submit`, et l'humain valide.

## La fiche : `.better-vibes/agents/<nom>.md`

```markdown
---
name: Agent tâches V3
model: claude-opus-5-6
sources: [v3-tasks]
tools: [Read, Grep, Glob, mcp__v3-tasks]
maxParallel: 1
maxPerDay: 30
enabled: false
---
Les instructions, en texte libre.
```

- `model` : un modèle Claude. Vide, celui par défaut. Codex est refusé : il ne
  sait pas limiter ses outils.
- `tools` : tout ce qui n'y est pas est refusé, sans demander. `mcp__serveur`
  donne tous ses outils, `mcp__serveur__outil` un seul. Les sous-agents cachés de
  Claude Code (`Agent`, `Task`) sont interdits.
- `maxParallel` (2) et `maxPerDay` (30) : au-delà, les items attendent.
- `enabled` : faux par défaut. Validée mais désactivée, la fiche ne part pas.

Un champ inconnu est refusé.

## Les sources : `.better-vibes/sources.json`

```json
{ "sources": [{ "name": "v3-tasks", "url": "https://exemple.fr/api", "key": "v3-admin", "everyMinutes": 5 }] }
```

`key` est le **nom** de la clé. Sa valeur se saisit au PC, dans les réglages du
projet, et reste dans le coffre du système. La même clé peut servir à un serveur
MCP de `.better-vibes/mcp.json`, dans un en-tête seulement :
`"Authorization": "Bearer ${secret:v3-admin}"`. Un tel serveur n'est donné qu'aux
agents autonomes qui le nomment, pas aux conversations ordinaires.

Une source ne réveille qu'un agent : le premier par nom de fichier.

## Le contrat d'une source

`Authorization: Bearer <clé>` à chaque appel ; https, ou ce PC.

- `GET <url>/inbox?since=<date ISO>` →
  `{ "hasNew": true, "items": [{ "id", "type", "title", "url", "createdAt", "summary"? }] }`.
  Une réponse peut être coupée, les plus anciens d'abord.
- `POST <url>/claim` avec `{ "id" }` → `{ "claimed": true }`. Déjà pris :
  `{ "claimed": false }`, 404, 409 ou 410.

Un même `id` peut revenir avec un `createdAt` plus récent : c'est un nouveau
travail. En panne, les essais s'espacent jusqu'à 30 minutes ; au bout de
30 minutes, une conversation prévient l'humain.

### Ce que l'humain en lit

Better Vibes ne sait pas ce qu'une source surveille : les mots viennent d'elle.
Tous ces champs sont facultatifs ; ce qui manque ne s'affiche pas.

| Champ | Ce que c'est | Tâches | Mail | Panne |
|---|---|---|---|---|
| `typeLabel` | le type, pour une personne | Mention | Mail | Panne |
| `author` | qui, par son nom ; absent si inconnu | Boris | Anna | |
| `action` | ce qu'il a fait, suivi du titre | a mentionné l'agent dans | a écrit | |
| `place` | ce qui le contient : tableau, canal, boîte, serveur | Produit | contact@ | Production |
| `excerpt` | l'extrait, lisible, sans marqueur ni balise ; à défaut, `summary` | | | |

La conversation s'appelle `<typeLabel> · <title>`. Son premier message :

```
Boris a mentionné l'agent dans « Outils d'accueil » (Produit)

« Peut-on déjà trier les fiches par date ? »

https://exemple.fr/tableau?task=12
```

Sans `author` ou sans `action`, la première ligne devient
`Panne : « API » (Production)`. Tout est du texte : ni Markdown ni HTML. Le lien
ne s'affiche qu'en http ou https. Les longueurs sont coupées : 60 caractères
pour le titre dans l'onglet, 600 pour l'extrait.

L'agent, lui, reçoit l'item entier, champs inconnus compris, après ses
instructions. Elles ne s'affichent pas dans le fil.

## L'accord

Il porte sur l'empreinte de la fiche, des adresses et des noms de clés de ses
sources, et de ses serveurs MCP. Un mot changé, et l'agent ne part plus tant
qu'il n'est pas revalidé. Seule la cadence se change librement. Un fil déjà
ouvert garde les droits du jour où il est parti.

Valider une fiche activée met aussi Better Vibes en arrière-plan.

## Ce qu'un agent ne peut pas faire

Lire ou écrire hors du projet, lire un `.env`, se servir des connecteurs de la
personne, obtenir un oui en direct, ou recevoir les outils de l'atelier que sa
fiche ne nomme pas. **`Bash` dans une fiche lève ces limites** : un terminal lit
et écrit partout.

`conversation_start` lui ouvre une sous-conversation visible : trois à la fois,
jamais plus d'outils que lui, et elle n'en ouvre pas d'autre. Son dernier message
revient à l'agent.

## Finir

Le résultat d'un agent est ce qu'il produit avec ses outils : un commentaire, un
fichier. Il n'écrit pas de résumé, seulement « Terminé. » (sans aucun texte, le
moteur lui réclamerait une réponse). Il appelle `conversation_done`, ou
`conversation_done` avec `failed` après une phrase sur ce qui a bloqué. Better
Vibes le lui dit à chaque tour : rien à mettre dans la fiche. Une
sous-conversation, elle, finit par le texte rendu à l'agent.

Une conversation rangée compte toujours dans `maxPerDay`.

## Rester debout

En arrière-plan, Better Vibes démarre avec la session, et une tâche planifiée
Windows (« Better Vibes », toutes les cinq minutes) le relance s'il est tombé.
« Quitter », dans l'icône près de l'horloge, retire cette tâche jusqu'au
prochain lancement.

Un agent coupé en plein travail est relancé une fois ; coupé deux fois de suite,
il demande à l'humain.

Après une coupure de courant, Windows doit ouvrir la session seul (outil
Autologon de Sysinternals, à régler une fois). Better Vibes verrouille alors
l'écran dès qu'il démarre.

## Essayer

`node scripts/e2e/crew.e2e.cjs`, après le build d'essai (`desktop.e2e.mjs`). Le
suivi en direct : l'outil `agents_status`.

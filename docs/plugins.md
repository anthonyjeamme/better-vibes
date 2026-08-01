# Plugins

**Rien de ceci n'est construit.** Note de conception du 1er août 2026, écrite
pendant qu'on regardait un deuxième projet — `frameandflow/design` — et qu'on y
reconnaissait la moitié de celui-ci. Elle fixe la forme retenue et les raisons,
pour que la prochaine session parte de là plutôt que de rejouer le débat.

## D'où vient la question

FF Design est une application Tauri + React qui pilote le Claude Code local par
ACP, héberge un serveur MCP par lequel l'agent la rappelle, garde son travail
sur disque, et pose à côté une barre latérale de conversation. On y entoure une
région d'une page rendue, on décrit le changement, l'agent le fait.

Ce n'est pas une ressemblance de famille, c'est la même coquille. Son README
documente **les mêmes leçons que celles payées ici, séparément** :

- `CLAUDE_CODE_EXECUTABLE` doit être un chemin absolu, sinon le SDK repart sur
  sa propre copie de Claude Code ;
- une session Claude Code coûte plusieurs milliers de jetons à ouvrir : un
  processus par session, jamais un par message ;
- le serveur d'outils répond à chaque appel **sur son propre fil** — ici on l'a
  découvert en ajoutant l'attente sur `service_start`, là-bas en mesurant un
  PDF.

Deux fois le même bug, deux fois la même correction, sans se parler. C'est la
meilleure preuve qu'il y a une coquille, et qu'elle est réutilisable.

Ce qui diffère est le **métier** : chez lui un DSL de document, pdfium, la
mesure d'un PDF de référence au point près, un diff de pixels. Chez nous des
projets, des services, des tâches, des notes, git, un navigateur.

**Coquille d'un côté, métier de l'autre.** Toute la note tient dans cette
couture.

## Pourquoi hors processus

Quatre voies existaient. Trois sont écartées, et pour des raisons qu'il ne faut
pas réexaminer sans élément neuf.

**Bibliothèque dynamique** (`cdylib` + `libloading`). Rust **n'a pas d'ABI
stable**. Un plugin compilé avec un autre rustc, ou d'autres options, ne casse
pas franchement : il corrompt la mémoire en silence. Réduire la frontière à de
l'`extern "C"` est possible, et se paie à chaque type qui la traverse.

**`abi_stable` / `stabby`.** Faites exactement pour ça, et elles marchent. Mais
toute l'interface s'écrit dans leurs types, et l'on distribue quand même un
binaire par version. C'est la solution de ceux qui ont réellement besoin de
charger du natif à chaud. Ce n'est pas notre cas.

**WASM** (`wasmtime`, `extism`). La réponse moderne, et le choix de Zed pour ses
extensions — le cousin le plus proche de ce qu'on fait. Plus de problème d'ABI,
isolation réelle, n'importe quel langage. Mais c'est un bac à sable : pas de
pdfium, pas de fenêtre native, pas de processus enfant. **La moitié précieuse de
FF Design n'y entre pas**, et c'est rédhibitoire.

**Hors processus, par protocole.** LSP, DAP, MCP. Aucun problème d'ABI,
n'importe quel langage, et un plugin qui plante ne tue pas l'application. C'est
ce que fait VS Code depuis toujours.

Retenu : **hors processus.** Et l'argument décisif n'est pas dans cette liste —
c'est qu'**on a déjà écrit l'hôte sans le nommer ainsi.**

## La forme

> Un plugin est **un service qui déclare en plus des outils et un écran.**

```
better-vibes
├── superviseur ──lance / surveille / tue──▶  plugin.exe     (existe)
├── serveur MCP ◀──outils fédérés──────────   plugin          (à écrire)
└── webview     ◀──http://127.0.0.1:PORT───   plugin          (existe)
```

**Le cycle de vie est celui d'un service.** Démarrer, surveiller, journaliser,
tuer l'arbre : tout est là. Et la règle « l'agent ne lance jamais un service
lui-même » s'y applique sans un mot de plus.

**L'écran est celui de l'aperçu.** Le plugin sert une page, on la pose dans une
webview native. La contrainte qui gênait là-bas devient ici un cadeau : une
origine distante ne peut pas parler à notre IPC, donc l'écran d'un plugin parle
à **son** processus et jamais au nôtre. La frontière est étanche sans qu'on ait
rien à défendre.

**La fédération d'outils est la seule vraie nouveauté.** Notre serveur MCP reste
le **seul** interlocuteur de l'agent — surtout ne pas lui brancher un second
serveur. On relaie : `tools/list` concatène les nôtres et ceux du plugin,
`tools/call` route selon un préfixe (`ffdesign.measure_reference`). Un seul
endroit où passent tous les outils, donc un seul endroit où tenir nos règles.

## La décision qui compte : le plugin abandonne la coquille

C'est elle qui sépare une bonne idée d'une idée bancale.

FF Design pilote aujourd'hui sa propre session Claude Code. S'il la garde en
devenant plugin, on a deux agents, deux coûts, deux modèles de permission — et
l'on perd exactement ce qu'on cherchait : **un seul endroit où le travail
attend**. C'est la thèse de l'outil ; un plugin qui la casse ne vaut pas d'être
hébergé.

Donc : **le plugin ne fournit pas un assistant, il fournit des outils et un
établi.** FF Design supprimerait son `agent.rs` (un millier de lignes) et son
transport MCP, et garderait `pdf.rs`, `diff.rs`, `toolkit.rs`, `documents.rs` —
c'est-à-dire ce qui a de la valeur et que personne d'autre ne sait faire. C'est
**notre** agent qui appelle `measure_reference`, dans **notre** conversation,
avec notre plafond et notre trace de coût.

Ce qui retombe pile sur la couture du début.

## Pourquoi ça vaut le coup

Pas pour l'économie de code — ce serait un mauvais motif, et deux exemplaires
d'une coquille ne coûtent pas si cher.

Pour §11. Un IDE est générique et c'est l'humain qui s'y adapte ; **un atelier,
on l'aménage.** La charte le dit depuis le début et n'en avait tiré aucune
conséquence mécanique. Des plugins, c'est cette phrase qui devient du code :
l'établi du typographe n'est pas celui du menuisier, et aucun des deux n'a envie
de l'outil de l'autre sous la main.

Et accessoirement, FF Design n'a pas d'écran « ce qui est bloqué sur moi ». Il en
gagnerait un.

## Le risque, nommé

**Une abstraction dessinée à partir de deux cas ne va bien à aucun des deux.**
On a FF Design et better-vibes. Deux points suffisent à nommer une couture,
jamais à figer un contrat.

Deux façons prudentes d'avancer, au choix : attendre un troisième cas avant de
figer quoi que ce soit ; ou construire pour FF Design **seul**, en assumant que
c'est un cas particulier, et regarder ensuite ce qui résiste. La seconde est
plus rapide et se corrige ; la première évite un contrat qu'on traînerait.

## Ce qui reste entièrement à faire

- **Explorer les cas d'usage.** C'est le premier travail, avant toute ligne de
  code : à quoi ressemble un atelier aménagé ? Quels métiers ? Qu'est-ce qui
  serait un plugin plutôt qu'une fonctionnalité de l'outil ?
- Le **manifeste** : où il vit, ce qu'il déclare (outils, écran, fichiers).
- La **fédération MCP** : préfixes, collisions, ce qu'on fait d'un plugin muet
  ou lent — un outil qui ne répond pas ne doit pas figer les autres, on connaît
  déjà cette leçon.
- La **surface** : un panneau, un mode de fenêtre, un onglet ? Et qui décide.
- Les **fichiers** : un plugin écrit-il dans `.better-vibes/` du projet, chez
  lui, ou les deux ? La règle « le travail vit dans des fichiers du dépôt » vaut
  aussi pour lui.
- La **distribution** : pour un usage personnel, un chemin suffit. Pour
  quelqu'un d'autre, il faut une histoire — et elle n'est pas écrite.
- Les **permissions** : un plugin apporte des outils que l'agent appellera. Qui
  les autorise, et comment on le voit.

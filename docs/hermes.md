# Ce qu'on retient de Hermes Agent

Notes prises le 30 juillet 2026, à partir de la documentation de
[Hermes Agent](https://hermes-agent.nousresearch.com/docs/) (Nous Research, MIT)
et de Lightpanda.

On n'en a rien copié. Mais leur conception a forcé à nommer notre propre
différence, et cinq de leurs choix sont directement transposables.

---

## 1. La mémoire est bornée et **refuse** plutôt que de dégrader

`MEMORY.md` ~800 tokens, plafond dur à 2 200 caractères. `USER.md` ~500 tokens.
Et surtout :

> La mémoire ne se compacte pas automatiquement : quand une écriture dépasserait
> la limite, l'outil renvoie une **erreur** au lieu de supprimer silencieusement
> des entrées.

L'agent doit consolider ou retirer avant d'ajouter. **La curation devient
obligatoire au lieu d'être optionnelle.**

**Ce qu'on en fait** — le budget par niveau, et le refus d'écrire. Avec une
vertu qu'ils n'exploitent pas : quand un fait ne rentre plus dans un domaine, la
question n'est pas « que supprimer ? » mais **« à quel niveau ce fait est-il
vrai ? »**. Un fait qui déborde est souvent un fait de projet mal rangé.

Voir charte §3, *Décision*.

---

## 2. L'instantané figé — la mémoire ne bouge pas en cours de session

Les entrées sont rendues dans le prompt système **au démarrage**, en bloc figé.
Les écritures partent sur disque immédiatement mais n'apparaissent qu'à la
session suivante. Raison affichée : préserver le cache de préfixe.

Deux leçons. **L'économie du cache dicte une décision d'architecture.** Et plus
profondément : **la stabilité du contexte a une valeur en soi** — un contexte
qui mute en cours de route rend le comportement irreproductible.

**Ce qu'on en fait** — mémoire dans le prompt système, figée ; **Situation** en
tête de tour, fraîche. La tension se résout d'elle-même une fois la distinction
posée.

---

## 3. « Qui possède » contre « qui observe »

> Un moteur de contexte **possède** la politique de compaction de la session ;
> un fournisseur de mémoire **observe** les tours sans rien posséder.

**Ce qu'on en fait** — la même règle, généralisée : **pour chaque ressource,
exactement un propriétaire ; tous les autres sont des observateurs.** C'est
déjà la forme de notre invariant 6 (le superviseur possède les processus).

---

## 4. Un mécanisme fin, plus un garde-fou grossier plus loin

Deux seuils de compression : l'agent compacte à **50 %** avec des comptes de
tokens exacts venus de l'API ; une passerelle en amont compacte à **85 %** comme
filet, pour ce que l'agent ne peut pas voir — une session gonflée pendant la
nuit, par exemple.

**Ce qu'on en fait** — ne jamais dépendre du seul chemin intelligent. Un
garde-fou bête, plus loin, qui rattrape ce que le mécanisme fin ne voit pas.

---

## 5. Ce qu'ils protègent, et ce qu'ils jettent en premier

Algorithme en quatre phases :

1. **élaguer d'abord les résultats d'outils** de plus de 200 caractères ;
2. **aligner les coupes** pour ne jamais séparer un appel d'outil de son
   résultat ;
3. **résumer le milieu** avec un modèle auxiliaire ;
4. **réassembler** tête protégée + résumé + queue protégée.

Sont protégés : le prompt système et le premier échange, les ~20 derniers
messages, et un minimum garanti de vrais messages utilisateur non compressés.

**Ce qu'on en fait** — deux choses. **La sortie d'outil est le premier gras à
couper** : la plus volumineuse, la moins précieuse. Et le contenu de leur résumé
structuré — **objectif, progression, décisions, fichiers concernés** — est la
meilleure liste de champs qu'on ait pour la fiche de re-entrée.

---

## 6. Le travail de mémoire se fait en arrière-plan

> Une revue en arrière-plan peut périodiquement forker un agent pour enregistrer
> mémoires et compétences après un tour, sans bloquer la réponse.

Avec un réglage `write_approval` qui soumet ces écritures à validation.

**Ce qu'on en fait** — c'est le bon poste d'observation, et pas seulement pour
le non-blocage : un agent de fond travaille sur **l'accumulation** de plusieurs
tâches, or c'est la seule échelle où la répétition est visible. Un agent qui ne
voit qu'un tour ne peut pas distinguer une règle d'une coïncidence ; un agent
qui en voit vingt le peut.

Il **propose**, il n'écrit pas. Trois conditions, déjà écrites en charte §3 pour
les domaines et valables telles quelles pour la mémoire :

1. il travaille sur des **mesures**, pas sur du sens ;
2. il **propose**, il n'applique jamais ;
3. il se déclenche sur des **indices**, pas sur une horloge — un détecteur qui
   parle tous les jours apprend à être ignoré.

---

## 7. SQLite et recherche plein texte, pas de vecteurs

Choix assumé : FTS5 sur les transcriptions plutôt qu'une base vectorielle.

**Ce qu'on en fait** — confirmation de notre choix des fichiers dans le repo, où
l'agent a déjà `grep`. Le jour où le volume gênera, leur réponse dit : indexer
en plein texte, pas embarquer un moteur sémantique.

---

## Ce qu'on ne prend pas

**Leur compression de contexte.** On ne possède pas la boucle de l'agent —
Claude Code la possède. On observe, on ne compacte pas. Cohérent avec leur
propre distinction propriétaire/observateur.

**Leur granularité de mémoire.** La leur porte sur l'utilisateur et
l'environnement, globale à la machine. La nôtre est **par projet et par
domaine**, dans le repo. C'est ce qui permet une injection *portée* : les
conventions d'un domaine ne polluent pas le contexte d'un autre, donc le total
peut croître sans qu'aucun contexte ne gonfle. Eux doivent arbitrer entre
mémoire riche et prompt léger ; nous pas.

---

## La différence de fond

Hermes gère de la **mémoire** : ce qui reste vrai. Il ne peut pas gérer de
**situation** — ce qui est vrai maintenant — parce qu'un agent conversationnel
n'a pas d'état du monde hors de son fil.

Nous possédons les tâches, les processus, les ports, les captures. Nous sommes
les seuls à pouvoir dire à l'agent ce qui se passe.

> **Un agent conversationnel se souvient. Cet outil sait où on en est.**

---

## Annexe — Lightpanda, et le motif qu'on en tire

Navigateur sans interface écrit en Zig pour les agents : 9 à 11× plus rapide que
Chrome, ~10-30 Mo, **aucun rendu graphique**. Hermes l'utilise comme moteur avec
**repli automatique sur Chrome** pour ce qu'il ne sait pas faire — les captures
d'écran notamment.

Quatre idées transposables :

- **Chemin rapide plus repli.** Capacité peu chère par défaut, escalade
  uniquement pour ce qu'elle ne sait pas faire. On le fait déjà sans l'avoir
  formulé : Haiku pour extraire les services, Sonnet pour découper.
- **Couper plutôt qu'optimiser.** Ils n'ont pas accéléré le rendu, ils l'ont
  supprimé. Même mouvement que nos renoncements du §8.
- **Ne jamais inventer une interface là où un standard existe.** Ils
  implémentent CDP et l'API Puppeteer. On a fait pareil avec ACP et MCP.
- **Le démarrage à froid est un sujet.** Leur argument de vente. Chez nous, les
  agents jetables paient un démarrage complet à chaque analyse et chaque
  découpe — jamais mesuré.

Licence AGPL-3.0, contagieuse pour un usage réseau : à regarder de près si
better-vibes devait un jour l'embarquer.

# Services et tâches

Ce qu'on peut lancer, qui a le droit de tourner, et pourquoi certaines choses
ne tournent jamais ensemble.

Code : `src-tauri/src/services.rs` (le superviseur), `src-tauri/src/mcp.rs`
(l'accès de l'agent), `src-tauri/src/acp.rs` (la digue),
`src/components/Services.tsx`. Définitions dans
`<projet>/.better-vibes/services.json`, versionnées avec le projet (§6).

---

## 1. Trois natures, pas une

Une seule forme servait aux trois, et ça produisait une information **fausse**.

| | `service` | `build` | `check` |
|---|---|---|---|
| ce que c'est | serveur de dev, application, worker | compilation, bundle, installation | tests, typecheck, lint |
| ça finit ? | non | oui | oui |
| réussir, c'est | **un port qui répond** | **un code de sortie nul** | **un code de sortie nul** |
| ça laisse | un processus vivant | **un artefact** qu'on utilise ensuite | **une réponse**, rien d'autre |
| sa mort est | un échec | le résultat | le résultat |
| on le regarde | en permanence | de temps en temps | presque jamais |

`build` et `check` partagent toute leur mécanique — d'où `Kind::finishes()`, la
seule question que le superviseur ait à poser. Ce qui les sépare n'est pas
technique : **un build produit quelque chose qu'on veut, une vérification rend
un verdict qu'on consulte.** C'est ce qui leur donne des places très
différentes dans une journée, et c'est aussi ce qui range l'installation des
dépendances du côté des builds — elle produit `node_modules`.

### Ce que ça change à l'écran

Une bande de trois boutons — **Dev · Build · Check** — et on ne regarde qu'une
nature à la fois. Empilées, elles se noyaient : ce qu'on ouvre vingt fois par
jour se retrouvait au même rang que ce qu'on ne consulte qu'en cas de doute.

Même forme que le sélecteur de mode, volontairement : c'est un changement de
point de vue sur la même colonne, pas une navigation, et le geste s'apprend une
seule fois.

**Filtrer n'est pas cacher.** Le §4 interdit de raccourcir une liste à la place
de l'humain ; ce qui est interdit, c'est de retirer l'accès. Les trois natures
restent visibles en permanence, à la même place, à un clic. Une nature vide
garde son bouton, éteint — sa place ne bouge donc jamais, et l'absence se lit
sans qu'on ait à la chiffrer. Le choix se retient par projet : on rouvre là où
on s'était arrêté (§7).

Pas de compteur sur les boutons : un nombre qui ne change presque jamais
n'apprend rien et se relit à chaque coup d'œil.

Le défaut que ça répare : `wait_ready` testait « le processus est-il encore
vivant ? » en premier. Un build qui se termine bien est un processus qui meurt —
il était donc rapporté *« s'est arrêté avant d'être prêt (code 0) »*. Un succès
annoncé comme une panne.

> **Une chose qui finit n'est pas une chose qui est tombée.**

Conséquences dans le code : `Ready::Done(code)` pour les tâches, où `0` est une
réussite ; `wait_ready` ne regarde jamais le port d'une tâche ; la situation
injectée dit « tâche réussie » et non « service arrêté ».

---

## 2. « Ça build déjà » — un état, pas une erreur

`start_of` rendait `Err("« X » is already running")`. Un refus remontait donc
comme une panne, dans le bandeau rouge, à côté des vraies.

Il rend maintenant un `Start` :

| | ce que ça veut dire |
|---|---|
| `Started` | c'est parti |
| `AlreadyRunning` | cette chose-là tourne déjà. Rien n'a été relancé. |
| `Blocked { lock, byId, byName, since }` | **une autre** tient une ressource dont celle-ci a besoin |

Ce ne sont pas des échecs, ce sont des états du monde — et ils s'affichent là où
on a cliqué, en jaune, la couleur de *ton tour*. Rien n'est cassé : quelque
chose attend.

L'agent reçoit la même chose en clair : *« X n'a PAS été lancé : Y retient la
ressource Z depuis 2 min. Attends qu'elle se libère, ou arrête Y d'abord. »*
Qui bloque, depuis quand, et les deux issues possibles.

---

## 3. Les verrous — la réponse déclarative à « ensemble ou pas »

Un service déclare `locks: []`, une liste de noms libres. **Deux choses qui
partagent un nom ne tournent jamais en même temps ; deux choses qui n'en
partagent aucun tournent en parallèle sans qu'on y pense.**

```json
{ "id": "build", "command": "cargo build", "kind": "build", "locks": ["target"] }
{ "id": "test",  "command": "cargo test",  "kind": "check", "locks": ["target"] }
{ "id": "web",   "command": "pnpm dev",    "kind": "service", "locks": [] }
```

Ici les deux commandes cargo se sérialisent — le §10 dit que cargo pose de toute
façon son propre verrou sur `target/`, mais *nous* ne le savions pas, donc
l'interface montrait deux builds « en cours » dont un attendait sans le dire. Le
serveur web, lui, part quand il veut.

**On ne devine jamais un verrou.** Le §10 décrit les conflits réels de *ce*
projet ; un autre en aura d'autres. Un verrou inventé sérialise du travail qui
pouvait aller en parallèle, et personne ne comprend pourquoi. L'analyse ne
propose un verrou que si le conflit est vérifiable dans les fichiers, et laisse
`[]` sinon.

Les verrous sont **affichés** sur chaque service, en pastille. Sans ça, une
sérialisation ressemble à une lenteur inexpliquée.

### Ils ne peuvent pas fuir

Un verrou n'a pas de registre à lui : il est porté par l'entrée du processus
dans la carte des choses qui tournent. Il est donc relâché exactement quand elle
disparaît — arrêt demandé, mort constatée, fermeture de l'application. Un
registre séparé se désynchroniserait à la première mort qu'on n'a pas prévue.

`reap()` constate les morts avant toute décision : sans ça, un verrou tenu par
un processus déjà mort bloquerait tout le monde jusqu'au prochain sondage de
l'interface.

### Constat et réservation sont indivisibles

Deux départs simultanés — un clic humain et un appel de l'agent — passaient tous
les deux : chacun constatait la ressource libre avant que l'autre ne la prenne.

Le départ se fait donc en deux examens. Le premier, avant de lancer, évite un
processus créé pour rien dans le cas courant. Le second a lieu **sous le même
verrou que l'inscription**, donc rien ne peut s'intercaler. Si on perd la course
à ce moment-là, l'enfant nous est **rendu** pour qu'on le tue — aller le
rechercher dans la carte par sa clé tuerait celui qui tient déjà la place.

Le prix est un processus lancé puis tué dans un cas rare. `kill_tree` a lieu
hors du verrou : il attend `taskkill`, et le §10 interdit de tenir un verrou
partagé pendant une opération longue.

---

## 4. Le port observé prime sur le port déclaré

C'était l'inverse, et c'était faux. Le port déclaré est une **intention**, le
port lu dans la sortie du service est un **fait**.

Quand Vite ou Next se rabat sur 3001 parce que 3000 est pris, sonder 3000 fait
répondre *quelqu'un d'autre* : on annonçait « prêt » et on donnait l'adresse du
voisin. Même ordre pour `url_of` — l'adresse qu'on transmet doit être celle où
le service écoute vraiment.

---

## 5. Une installation appartient au dossier, pas au service

`service_install_plan` nommait l'installation d'après son appelant. Trois
services dans `app/` produisaient trois installations pour un seul
`node_modules` — et le §10 dit qu'elles se corrompent l'une l'autre.

L'identité vient maintenant du dossier (`install--app`), et un verrou
`node_modules:app` couvre ce que l'identité ne couvre pas.

---

## 6. La digue, et sa porosité

`declared_service_in` refuse qu'un agent lance à la main une commande déclarée.
Le tort à prévenir n'est pas le même selon la nature :

- **un service se reconnaît en sous-chaîne.** `pnpm dev --host` squatte le même
  port que `pnpm dev` : il doit passer par le superviseur lui aussi ;
- **une tâche se reconnaît à l'identique.** Il n'y a pas de port à squatter, et
  une variante est une autre commande — intercepter `cargo build --release`
  pour le rediriger vers `cargo build` lançait *autre chose* que ce qui était
  demandé.

Un `cd quelque/part &&` de tête est retiré avant comparaison : c'est du
positionnement, pas la commande.

**Ce qui reste ouvert, et qu'il faut savoir :** le refus ne se déclenche que sur
`session/request_permission`. Si la permission est déjà acquise ou n'est pas
demandée, la commande part sans passer par nous. La digue tient par le prompt de
permission, pas par le système de fichiers.

---

## 7. Éditer, et le clic droit

Rien ne permettait d'écrire une définition à la main : tout venait de l'analyse,
et corriger une commande demandait d'ouvrir `services.json` dans un éditeur. Or
`kind` et `locks` sont précisément ce que l'analyse ne peut que **proposer** —
le §1 dit que l'humain promeut, encore faut-il qu'il puisse corriger.

Clic droit sur un bloc : lancer ou arrêter, relancer, voir la sortie, ouvrir
l'adresse, copier la commande, dupliquer, éditer, supprimer. Trois d'entre elles
n'existaient nulle part ailleurs :

- **relancer** n'était offert qu'à l'agent, par MCP ;
- **copier la commande** couvre le seul cas qu'on ne saura jamais faire à sa
  place — la coller dans un terminal ;
- **dupliquer** rend une variante déclarable sans ressaisir nature, dossier et
  verrous : `cargo build --release` à côté de `cargo build`.

Deux règles dans le formulaire :

- **l'identifiant ne s'édite pas.** C'est lui qui relie une définition à ce qui
  tourne, à ses logs et à son état ; le changer sous un processus vivant
  l'orphelinerait. Il se dérive du nom à la création, et ne bouge plus ;
- **le port disparaît dès que la nature n'est pas `service`.** Un port sur un
  build ferait sonder une adresse que personne n'écoutera.

Et **supprimer arrête d'abord**. Retirer la définition d'une chose qui tourne
laisserait un processus vivant que plus rien ne nomme — ni l'interface ni le
superviseur ne sauraient l'arrêter, et il squatterait son port jusqu'à la
fermeture de l'application. C'est l'orphelin du §10, par une autre porte.

---

## 8. Ce qui manque encore

Le **poste d'exécution** de la charte §3 n'existe pas. Les verrous en sont la
version pauvre : ils empêchent deux choses de tourner ensemble, mais ils ne
savent pas *attendre*.

- **pas de file d'attente.** Un refus renvoie la charge à l'appelant : c'est à
  l'humain ou à l'agent de réessayer. Le §3 dit que l'état *en attente d'un
  poste* tombe gratuitement une fois les pools là — il n'est pas là ;
- **pas de pool de checkouts**, donc pas de worktrees, donc deux tâches du même
  domaine ne peuvent pas travailler côte à côte ;
- **pas de plage de ports injectée.** Chaque service porte son port en dur dans
  sa commande ou sa config ; le §6 veut qu'un poste en reçoive une plage par
  variables d'environnement ;
- **les verrous sont saisis à la main.** L'analyse en propose, l'humain promeut
  — c'est conforme au §1, mais rien ne détecte une dérive : deux services qui se
  mettent à se marcher dessus après un changement de code ne le diront pas.

Tout ça se posera **sur** les verrous plutôt qu'à leur place : un poste est un
détenteur de ressources, et c'est déjà ce que le superviseur sait exprimer.

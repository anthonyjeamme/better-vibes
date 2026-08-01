# L'ordonnanceur

**Rien de ceci n'est construit.** Note de conception du 1er août 2026. Elle fixe
la répartition des rôles entre le code et le modèle, parce que se tromper là
coûte cher et ne se voit pas tout de suite.

## L'état des lieux

Le domaine est, dans la charte (§3), « le pivot de tout le système » : c'est
l'empreinte qui décide de ce qui peut tourner en parallèle. Aujourd'hui il
n'existe qu'à moitié : `domains.json` est lu par `domains_read` et affiché dans
la modale Technique. **La tâche n'a pas de champ domaine**, rien ne route, et
l'application n'écrit jamais ce fichier.

Et surtout, il n'y a **pas d'ordonnanceur** — `jobs.rs` est l'affaire des Job
Objects de Windows, pas de l'allocation. Le mode séance exécute les tâches
strictement une à une. Le « poste d'exécution » n'existe pas non plus.

Autrement dit : construire les domaines aujourd'hui, ce serait tailler la clé
d'une porte qui n'est pas posée.

## Ce qu'un ordonnanceur est, et n'est pas

L'image naturelle est celle d'**une conversation de fond qui répartit les
tâches**. Elle est à moitié juste, et la moitié fausse est celle qui coûte.

**Répartir n'est pas un problème de jugement, c'est un problème de
comptabilité.** Qui tient quel verrou, qui a le port, qui est le prochain dans
la file : ça se calcule. Le confier à un modèle, c'est payer des jetons à chaque
décision, obtenir deux réponses différentes pour un même état, ne rien pouvoir
tester — et surtout se tromper d'une façon qui **corrompt** : deux agents dans
les mêmes fichiers.

La charte le dit déjà, à propos du poste d'exécution : *« installer des
dépendances, construire, lancer, allouer un port : c'est mécanique et
déterministe, donc ça n'a rien à faire dans une conversation. »* C'était écrit
pour un `npm install`. C'est plus vrai encore pour l'allocation.

**Mais il y a bien un modèle dans la boucle, en amont, et il fait autre chose.**
Il ne répartit pas, il **qualifie** : de quel domaine relève cette tâche ?
quelle empreinte va-t-elle toucher ? est-ce une tâche ou deux ? est-elle prête à
partir, ou faut-il d'abord la cadrer ? Ça, aucun code ne le fera.

D'où la règle qui tient tout le reste :

> **Le modèle propose, le code alloue. Le modèle ne tient jamais un verrou.**

## La primitive existe déjà — dans les services

`services.rs` porte un champ `locks` : des noms de ressources exclusives,
déclarés à la main. Deux choses qui partagent un nom se sérialisent ; deux
choses qui n'en partagent aucun tournent en parallèle. `refusal()` l'applique
pour de bon — un lancement qui heurte un verrou tenu est refusé, en nommant le
coupable.

C'est **exactement** la primitive dont les tâches ont besoin. La version tâche,
c'est la même forme, où le nom du verrou est le domaine.

Une nuance à ne pas rater : pour un service, la contention se **refuse** (« ce
dossier est pris »). Pour une tâche, elle doit se **mettre en file** — ce qui
donne gratuitement l'état que la charte annonçait, *en attente d'un poste*. Même
primitive, réponse opposée à la collision.

## Qui qualifie une tâche, et quand

C'est la question qui décide de la forme du reste. Deux chemins de création
existent aujourd'hui : la conversation, et le navigateur — où l'on pointe un
élément, on parle, et la tâche part sans qu'on ait rien cliqué.

**Pas l'humain, pas à la capture.** Le premier état du cycle de vie est
« capturée — gribouillis accepté tel quel ». Demander une catégorie à ce
moment-là détruit le seul geste vraiment rapide de l'outil, et fait payer un
classement à quelque chose qui sera peut-être jeté.

**Pas un modèle à la capture non plus**, et c'est moins évident. Une tâche qui
dort dans la file n'a besoin d'aucun domaine : personne n'alloue rien pour elle.
Qualifier tôt, c'est décider avec le moins d'information qu'on aura jamais — une
phrase — puis laisser la réponse dormir trois semaines dans un fichier sans que
personne ne la confronte à quoi que ce soit.

**Donc : à la sortie de file, au moment où l'on demande « est-ce que ça peut
tourner maintenant ? ».** Trois raisons, et elles vont ensemble :

1. **c'est le moment où l'on en sait le plus.** Entre-temps la tâche a pu être
   cadrée, discutée, scindée ;
2. **c'est un moment qui coûte déjà.** Démarrer une tâche ouvre un tour d'agent ;
   une qualification là-dedans est invisible, alors qu'une à chaque capture
   taxerait le geste le plus rapide de l'application ;
3. **c'est le seul moment où se tromper se voit.** L'allocateur confronte
   immédiatement la réponse à ce qui tourne réellement.

**Mais on enregistre à la capture tout ce qui serait perdu.** Le navigateur sait
des choses que la prose ne rattrapera pas : l'adresse, le sélecteur, le libellé
de l'élément, la photo. C'est déjà écrit dans la capture (`url`, `spot`,
`data`). La qualification les lira. **La capture consigne les indices, la sortie
de file décide.**

## Une tâche tient plusieurs domaines

L'objection qui tue la version simple : **une même page impacte souvent
plusieurs choses.** Sur Frame & Flow, une retouche ajoute en même temps dans le
resolver et dans l'éditeur. Un domaine par tâche demanderait de tout prévoir à
l'avance, ce qui est exactement ce qu'on ne peut pas faire.

La primitive n'a jamais dit ça : `locks` est un `Vec<String>`, un service en
tient déjà plusieurs. Une tâche tient `{resolver, editor}`, et l'arithmétique
reste juste — contre `{hud}` elle est parallèle, contre `{resolver}` elle est
sérialisée.

D'où le principe :

> **La tâche est l'unité d'intention, pas l'unité d'empreinte.** On la scinde
> parce que ce sont deux intentions, jamais parce que l'ordonnanceur préférerait.

Laisser la comptabilité dicter le découpage du travail humain, c'est
l'abstraction inventée que la charte s'interdit (§3).

### Le verrou n'est pas une barrière de sécurité

C'est le point qu'il ne faut pas se rater, parce qu'il décide de tout le niveau
d'exigence.

La charte prévoit **un checkout par tâche** — « des checkouts, nombreux et bon
marché » (§3). Deux agents qui écrivent le même fichier dans deux worktrees ne
se corrompent pas : ils produisent un **conflit de merge**, c'est-à-dire un
événement normal, visible et rattrapable. Git est déjà l'arbitre.

Le verrou de domaine n'empêche donc pas une corruption : il **évite un merge
coûteux**. C'est une heuristique, pas une garantie — et une heuristique a le
droit de se tromper. C'est précisément ce qui achète la souplesse : si le verrou
protégeait, il faudrait prédire juste, donc tout prévoir à l'avance.

### L'allocateur décide avant, et n'intervient plus

Un agent qui découvre en cours de route qu'il touche un autre domaine **ne se
fait pas arrêter**. On élargit en silence si c'est libre, on note sinon, et le
commit dira la vérité à la fin.

Interrompre un tour déjà payé est le pire moment possible : une session Claude
Code coûte plusieurs milliers de jetons rien qu'à s'ouvrir. Le seul vrai point
de décision est **avant** le démarrage ; après, l'allocateur observe, il ne
police pas.

### Le mode séance est le mauvais endroit où chercher du parallélisme

Deux raisons, et la seconde est la vraie.

Les remarques d'une séance sont **corrélées par construction** — même page,
souvent même code. Elles se sérialiseraient de toute façon.

Et surtout : **on regarde la page.** Une séance est une conversation avec
l'écran. Si trois corrections atterrissent en même temps, on ne peut plus
attribuer ce qu'on voit, et le commit par remarque — posé exprès pour avoir un
retour arrière par remarque — perd son sens. La sérialisation en séance n'est
pas une contrainte d'ordonnancement, c'est une **exigence d'attention**. Elle
resterait même si la machine disait que c'est sûr.

Le gain de l'ordonnanceur est **entre les sources** : une séance sur une page,
une tâche née d'une conversation, une remarque sur une autre page. Jamais à
l'intérieur d'une séance.

## La boucle se referme toute seule

L'empreinte est une **prédiction** quand on ordonnance, mais c'est un **fait**
une fois la tâche close : le commit dit exactement quels fichiers ont été
touchés, et `Task.commit` l'enregistre déjà.

On prédit, on alloue, on observe, on corrige. Sans modèle pour la partie
mesurable — la charte l'a déjà écrit dans « les domaines dérivent » : *« les
fichiers touchés par chaque tâche close sont connus […] la dérive est un fait,
calculable sans modèle. »* Posé là pour surveiller le découpage, ça sert aussi à
noter la qualité des prédictions.

## Le cas nul est le cas normal

**Zéro domaine déclaré doit marcher.** Un projet sans `domains.json` a un seul
domaine implicite : tout se sérialise, rien ne casse, et l'on n'a rien perdu
qu'un parallélisme qu'on n'avait pas. La charte dit qu'« un domaine se gagne » ;
le code doit donc traiter l'absence comme l'état par défaut, jamais comme une
configuration manquante.

## Le voir à l'écran : une étiquette, pas un groupe

La question se pose vite — regrouper la liste des tâches par domaine, ou les
étiqueter ? **Étiqueter.** Et pour une raison structurelle, pas de goût.

**Une tâche tient plusieurs domaines.** Un groupe demande que chaque élément
appartienne à exactement un groupe ; `{resolver, editor}` n'a pas de place. Il
faudrait le dupliquer dans deux groupes, ou élire un domaine principal qui
n'existe pas. La question est réglée avant même de parler d'ergonomie.

**Et l'écran a déjà un axe.** Sa question est « qu'est-ce qui m'attend »,
triée par qui est bloqué (§7). Regrouper par domaine éparpille l'urgence sur
cinq groupes, et l'écran cesse de répondre à sa propre question.

La charte avait d'ailleurs déjà tranché, dans la maquette du §7 — le domaine y
est un **préfixe de ligne**, jamais un groupe :

```
◆ cadrage à valider   HUD · barre de vie clignote
◆ à tester            LEVEL · snap sur la grille
```

Et le texte dit « voir tout, **ou ne voir qu'un module** » : c'est un filtre.

Donc : **un axe (l'urgence), une lentille (le domaine).** Une étiquette discrète
sur chaque ligne, qui suffit à regrouper mentalement à l'intérieur d'un état, et
un filtre pour ne plus voir que le HUD quand on travaille sur le HUD.

Deux détails qui en découlent :

- **une couleur stable par domaine.** La charte le dit déjà ailleurs — « des
  noms et couleurs stables, parce que c'est ce qui rend douze choses
  reconnaissables d'un coup d'œil ». Une étiquette de plus à lire ne vaut rien ;
  une couleur qu'on reconnaît sans lire vaut beaucoup ;
- **au-delà de deux domaines**, on montre le premier et un compte. Une ligne de
  tâche qui porte quatre étiquettes ne se lit plus, et c'est de toute façon le
  signe d'une tâche à scinder — pour de bonnes raisons, cette fois.

C'est la moitié du domaine qui **ne demande aucun ordonnanceur** : un champ, une
étiquette, un filtre. Faisable bien avant le reste, et utile tout de suite.

État actuel : la liste des tâches est plate, triée par état (`ORDER` dans
`Workspace.tsx`). Aucun domaine nulle part.

## Ce qui reste ouvert

- **Qui écrit `domains.json`** ? Aujourd'hui personne, et le module dit « on lit,
  on n'écrit jamais : les domaines se décident à la main ». Est-ce que ça tient
  quand un projet en gagne un cinquième ?
- **Qu'est-ce qui prend un verrou** : le domaine seul, ou le domaine plus des
  ressources nommées comme pour les services (le verrou de cargo, un dossier
  d'installation) ? Les deux se ressemblent assez pour être le même mécanisme.
- **Le poste d'exécution** — la seconde moitié, « qui a le droit de *tourner*
  maintenant ». Distincte du domaine, qui répond à « qui a le droit d'*écrire*
  ici ». Rien n'est écrit là-dessus au-delà de la charte.
- **Une tâche qualifiée à tort** : on la corrige, on la rejoue, on la signale ?
- **Qui pose l'étiquette sur une tâche existante ?** La qualification arrive à
  la sortie de file, donc une tâche en attente n'a pas encore de domaine — et
  c'est justement à l'écran qu'on voudrait le voir. Soit on qualifie plus tôt
  pour l'affichage seulement, soit on assume des lignes sans étiquette tant que
  rien n'a démarré. Non tranché.

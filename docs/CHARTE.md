# Charte

Document de référence du projet. On tranche les décisions contre ce texte.
Il n'est pas figé : on l'amende explicitement, on ne le contourne pas en silence.

Dernière révision : 31 juillet 2026.

---

## 0. Contexte

Projet d'exploration. Objectif assumé : innover sur la forme que doit prendre un
poste de travail de développement à l'ère des agents, pas livrer un produit.

Le déclencheur concret : sur un éditeur de jeu complexe (Tauri/React), le travail
se fait aujourd'hui dans trois chats parallèles — *HUD editor*, *level editor*,
*petits bugs / QoL*. Le temps ne se perd pas dans le code. Il se perd à décider
**dans quel chat écrire la prochaine tâche**, à se rappeler où on en était, et à
craindre que deux chats éditent la même chose.

Un fichier texte de notes en vrac sert de file d'attente. C'est le composant le
plus efficace du système actuel, parce qu'il ne coûte rien.

---

## 1. Thèse

> **L'attention humaine est la seule ressource rare.**
>
> Elle se dépense en amont, sur l'intention, et sur ce qui n'est pas
> automatisable. Jamais sur du transport d'information, jamais sur du routage.

Trois corollaires, dont tout le reste découle.

**On valide l'intention, pas le diff.** Relire cinq lignes d'intention *avant*
coûte cent fois moins cher que relire quatre cents lignes de diff *après*. Le
point de contrôle humain se déplace en amont. C'est la sortie du goulot de
vérification — pas en relisant plus vite, en relisant plus tôt.

**On demande des tâches, pas des conversations.** Le routage entre chats existe
uniquement parce que le contexte est enfermé dans les chats, ce qui les rend
non-fongibles. Le contexte remonte au projet ; les exécutants redeviennent
interchangeables ; la question « lequel connaît le mieux ? » n'a plus d'objet.
Un chat long n'est pas plus compétent, il est plus contaminé.

**La machine propose, l'humain promeut.** Geste unique, répété partout : mémoire,
domaines, empreintes, cadrage de tâches. Rien de structurant ne s'auto-installe.
C'est la digue contre la dérive — une taxonomie auto-maintenue devient de la
bouillie en trois semaines.

Avec son critère d'application, qui dit *quand* la machine a le droit d'agir
seule :

> **On automatise ce qui se rattrape d'un clic, jamais ce qui se paie en travail
> perdu.**

C'est une asymétrie de coût, pas un principe de précaution. Une suggestion
manquée coûte un clic ; une action erronée coûte du travail réel et la confiance
dans l'outil. Trois cas déjà tranchés par cette seule règle : ne pas archiver un
projet tout seul, ne pas lancer une installation de dépendances tout seul, ne
jamais annuler tout seul une tâche en cours.

Et une précision qui empêche d'en faire une ascèse :

> **Notre affaire est de gérer l'attention, pas de la réduire.**

Une longue liste qu'on parcourt avec plaisir est de l'attention **choisie** ; un
bouton rafraîchir est de l'attention **volée**. Le test n'est jamais la quantité
affichée, c'est de savoir qui a décidé de la dépenser. Corollaire, à opposer à
nos propres principes quand ils dérapent : **une règle qui retire un plaisir est
une mauvaise règle**, même parfaitement cohérente.

---

## 2. Deux modes, un seul flux

**Mode conversation** — penser. Brainstorm, questions, exploration d'archi,
« pourquoi ça marche comme ça ». La sortie d'une conversation, ce sont des
**tâches**. C'est le geste central du produit.

**Mode atelier** — exécuter. Une file, des états, des exécutants anonymes. On ne
parle pas à un agent : on pose du travail.

La liaison va dans les deux sens. Une tâche ambiguë **remonte en question** et
atterrit comme une demande d'arbitrage, jamais comme un diff hors sujet.

L'erreur des outils actuels est d'écraser les deux modes dans une seule boîte de
chat. Les deux en sortent médiocres.

### Celui qui a compris rédige, un autre exécute

Aujourd'hui, l'agent avec qui on vient de réfléchir se met immédiatement à
éditer. On perd deux choses d'un coup : **l'interlocuteur** — il est parti
travailler, on ne peut plus penser à voix haute — et **la trace**, puisque ce
qu'on a compris reste dans le fil et s'évapore. Tout est maintenant-ou-jamais.
C'est une cause directe des trois chats parallèles du §0.

La séparation n'est donc pas une contrainte à supprimer, c'est le moment utile :
**devoir passer la main force à articuler.** Si le même agent enchaîne, rien
n'est jamais écrit, l'accord reste implicite, invérifiable, et perdu demain.

> **La tâche est le compte-rendu de la conversation.**

Raison plus terre-à-terre : une longue discussion est pleine d'options
abandonnées et de pistes rejetées. Un agent qui exécute en lisant tout ça rouvre
des choses tranchées ou implémente une variante qu'on a écartée. **Le contexte
qui sert à explorer nuit à exécuter.**

Ce n'est pas « l'agent qui converse ne fait rien » : c'est lui qui a compris,
donc c'est lui qui **rédige** les tâches — il est le seul à pouvoir le faire
bien. Il les propose, l'humain enlève, ajuste, valide. Si transformer une
discussion en cinq tâches demandait cinq briefs écrits à la main, personne ne le
ferait : l'invariant 4 s'applique ici aussi.

**Fork ou nouvelle session ?** Les deux, mais pas au même titre. Une conversation
produit deux choses de nature différente : du **savoir** — ce qu'on a appris du
code, les fichiers déjà lus — et des **décisions**. Le savoir peut s'hériter, un
fork démarre à chaud et réutilise le cache de préfixe. Les décisions, elles,
s'écrivent.

> **Le brief écrit dans la tâche est la vérité ; le fork n'est qu'un confort.**

Si une tâche ne fonctionne qu'après un fork, ce n'est pas une tâche, c'est une
continuation : ni rejouable demain, ni reprenable après un redémarrage, ni
lisible par un humain.

Une échappatoire, sinon la règle devient une cérémonie : **si ça prend plus
longtemps que la conversation, c'est une tâche.** Une correction d'une ligne se
fait sur place.

**Les tâches issues du fil restent visibles à côté du fil.** Passer la main n'est
supportable que si l'on voit ce qu'on a passé. La conversation garde donc en
marge la liste des tâches qu'elle a produites, avec leur état. Ce n'est pas un
tableau de bord : c'est **le référent partagé qui rend le raccourci possible**.
« Et celle du HUD, ça donne quoi ? » n'est compréhensible que si la chose est là,
sous les yeux des deux — même exigence que le focus au §3. Une référence insérée
dans le fil porte la tâche elle-même — son brief, son état, son résultat — jamais
son titre recopié en texte.

Le retour se tire, il ne se pousse pas : une tâche qui se termine change d'état
dans la marge, elle ne s'invite pas dans la conversation en cours (§7).

### La conversation a plusieurs portes

Ce qui précède décrit la **sortie** d'une conversation. Il lui faut aussi une
entrée, sinon elle reste un lieu où l'on se rend — et c'est l'humain qui porte le
contexte jusqu'à elle : « à propos du commit 4780425… ». C'est la taxe de
re-entrée du §8, payée chez nous.

Donc **tout élément affiché peut ouvrir une conversation** : un commit, un
fichier, une capture, une tâche, un avertissement, un log. Avec deux niveaux, et
le second se gagne :

- **la question** — un coup, posée sur l'objet, répondue sur place. Pas de
  session, pas de fil, ça ne laisse rien. C'est ce dont on a besoin la plupart
  du temps ;
- **la conversation** — quand la réponse ouvre quelque chose, on **promeut**
  l'échange, en emportant l'objet et les questions déjà posées.

Encore le geste unique du §1 : la machine propose, l'humain promeut. Capture →
tâche, mémoire locale → mémoire globale, question → conversation.

**L'objet voyage, jamais son titre.** Une question sur un commit emporte son
diff ; sur un fichier, son chemin et son volume ; sur un avertissement, le
fichier qu'il nomme. Sinon on recopie du contexte à la main, c'est-à-dire qu'on
revient au point de départ.

#### Pourquoi plusieurs conversations ne nous ramènent pas au §0

Le mal des trois chats parallèles n'a jamais été leur **nombre**, c'était leur
**non-fongibilité** : chacun détenait ce que les autres n'avaient pas, donc il
fallait choisir où écrire. Le §1 le dit déjà — le routage n'existe que parce que
le contexte est enfermé dans les chats.

Or ce motif est démonté : la situation est injectée, les notes sont injectées,
les mémoires et le travail vivent dans des fichiers du dépôt. D'où l'invariant
qui remplace toute limite de nombre :

> **Une conversation ne détient jamais rien en exclusivité.**

Tant qu'il tient, les conversations peuvent être aussi nombreuses et aussi
localisées qu'on veut. Tout ce qu'on a construit — situation, notes, domaines,
fichiers — n'a d'ailleurs de sens que pour les rendre **jetables**.

Et ça règle la friction fondatrice mieux qu'un fil unique : on ne demande plus
jamais « dans quelle conversation j'écris ça ? », puisque la réponse est toujours
« ici, là où je suis ». **La localité est la règle de routage**, et elle ne coûte
aucune décision.

D'où la forme :

- **une conversation est éphémère par défaut** — on parle là où on est, ça ne
  laisse rien, et c'est très bien ;
- **ce qui mérite de survivre est promu** — en tâche, en décision, en mémoire.
  Ça monte d'un cran et quitte l'endroit où c'était dit.

Le risque change alors de nature, et il faut le nommer : ce n'est plus le
routage, c'est la **perte** — quelque chose de dit dans une conversation locale,
qui comptait, et que personne n'a promu. Le remède est déjà écrit : la récolte de
fin de conversation. Elle cesse simplement d'être un confort.

---

## 3. Les sept objets

### Domaine

Une zone du produit. *HUD editor*, *level editor*, et une voie de débordement
pour le divers — reproduction fidèle de l'organisation réelle, pas une
abstraction inventée.

Porte : ses fichiers, sa mémoire et ses décisions, ses tests, ses tâches.

**Le domaine est l'empreinte.** C'est le pivot de tout le système : deux tâches
de domaines différents tournent en parallèle sans qu'on y pense, deux tâches du
même domaine se sérialisent. L'organisation humaine et la sécurité technique
sont le même découpage — on n'a pas à choisir.

Le domaine sert aussi à **se concentrer** : voir tout, ou ne voir qu'un module.
Ces deux usages — l'attention et le conflit — sont arrivés séparément et
désignent le même objet. D'où le critère de légitimité :

> **Une catégorie n'est légitime que si elle est à la fois un lieu de l'attention
> et un lieu du code.**

Ce test élimine des découpages qui semblent naturels et ruineraient le système.
*Bugs / features / dette* est un lieu de l'attention mais ne correspond à aucune
zone de fichiers : inutilisable comme empreinte, donc aucun parallélisme
possible. *HUD editor / level editor* passe les deux.

#### Les domaines dérivent, donc ils s'entretiennent

Un découpage juste aujourd'hui devient faux à mesure que le code bouge. Une revue
de fond surveille cette dérive, à **trois conditions** — sans elles, c'est la
taxonomie auto-maintenue qu'on s'interdit :

1. **elle travaille sur des mesures, pas sur du sens.** Les fichiers touchés par
   chaque tâche close sont connus : si les tâches d'un domaine touchent
   régulièrement les fichiers d'un autre, la dérive est un **fait**, calculable
   sans modèle. Le modèle n'intervient que pour nommer et formuler ;
2. **elle propose, elle n'applique jamais** — scinder, fusionner, déplacer une
   tâche : en signal, comme le reste ;
3. **elle se déclenche sur des indices, pas sur une horloge.** Un détecteur qui
   parle tous les jours apprend à être ignoré. Après une tâche close, s'il y a
   matière.

Corollaire à assumer : **une mémoire par domaine ne vaut que si les domaines sont
stables.** Redécouper oblige à déplacer les mémoires — coût réel, et argument de
plus pour que la création d'un domaine soit un acte délibéré.

### Tâche

Unité de travail. Peut avoir des sous-tâches. Appartient à un domaine, porte une
empreinte, et **porte obligatoirement sa méthode de preuve**.

La capture d'une tâche est gratuite : une ligne mal écrite, sans domaine, sans
rien, est acceptée telle quelle. Le raffinage vient après. Toute friction à la
capture ramène l'utilisateur à son fichier texte dans la semaine.

**La décomposition est le point le plus critique du système.** C'est le seul
endroit où une intention floue devient des unités exécutables, et tout ce qui
suit en hérite : l'empreinte donc le parallélisme, la progression donc la
clôture, le cadrage donc la qualité. Une mauvaise découpe empoisonne la chaîne
entière et aucun mécanisme en aval ne la rattrape.

**Frontière des sous-tâches**, à tenir strictement :

- *légitime* — le parent est un **objectif** dont la progression doit être
  lisible : « refonte de l'inspector, 3 sur 7 » ;
- *illégitime* — ce sont les étapes internes d'exécution de l'agent : lire le
  fichier, modifier le composant, lancer les tests. C'est son plan, pas ton
  travail.

Le test : **une sous-tâche doit pouvoir être close indépendamment et vouloir dire
quelque chose pour l'humain.** Si on ne saurait pas quoi vérifier à sa fin, c'est
une étape, pas une tâche. Sans cette règle, la décomposition déverse le plan
interne de l'agent sur le tableau — quarante lignes à suivre, et retour au
babysitting qu'on voulait supprimer.

### Compréhension

Le rituel formalisé — ce qui se fait aujourd'hui à la main dans chaque chat :
contextualiser, vérifier que l'agent a compris, vérifier que sa proposition n'est
pas à côté de la plaque, lâcher.

Avant toute exécution, l'agent rend, en lecture seule : ce que j'ai compris, ce
que je vais toucher, comment je prouverai que c'est bon, ce dont je ne suis pas
sûr. L'humain valide ou corrige **en un geste**.

C'est le seul écran qui a le droit d'être léché. Tout le reste est de la
plomberie. C'est là qu'est la valeur ajoutée humaine, donc c'est là qu'il faut
mettre le soin.

### Preuve

Une tâche ne se termine pas sans preuve. Deux natures, toutes deux légitimes :

- **Automatique** — test, build, lint, repro d'un bug, absence d'erreur dans les
  logs. Règle dure : **l'agent ne remonte pas avant que ce soit vert.** Il boucle
  seul. C'est ce qui retire l'humain du chemin critique.
- **Humaine** — le ressenti, le visuel, le game feel. Irréductible sur un éditeur
  de jeu. Ce n'est pas un échec du système : `validation humaine requise` est un
  état permanent et légitime.

Conséquence contre-intuitive mais réaliste : **le harnais de validation compte
plus que la couverture de tests.** Les tests couvrent la surface de régression ;
ils ne diront jamais si un HUD est lisible en combat. Donc quand une tâche passe
en validation humaine, le système lance ce qu'il faut, met l'humain devant le bon
écran, indique quoi regarder et montre l'avant/après. Un clic, on tranche, ça
repart. On ne relit pas du code : on regarde le jeu.

#### La restitution est structurée, jamais de la prose

Défaut majeur de l'existant, et c'est ce qui fait le plus mal au quotidien :
l'agent s'arrête, il y a bien quelque chose à tester, mais c'est **noyé dans un
message long, dense et illisible**. L'information la plus importante du cycle est
enfouie dans un paragraphe. Il faut la relire trois fois pour en extraire une
liste que l'agent aurait dû produire directement.

Donc une tâche ne rend jamais un texte. Elle rend des **champs** :

- ce qui a changé — fichiers touchés, une phrase ;
- preuve automatique — commandes lancées, résultat, vert ou rouge ;
- **à tester par toi** — une liste ordonnée, une ligne = une action + un résultat
  attendu, cochable. Vide si rien à tester, et le dire explicitement ;
- ce dont je ne suis pas sûr ;
- questions bloquantes.

« Y a-t-il quelque chose à tester ? » doit être répondu par **un champ**, pas par
une lecture attentive. Un champ vide est une réponse, une prose ambiguë n'en est
pas une.

D'où le principe général, qui vaut pour toute l'application :

> **Le modèle produit des données. Le client produit l'affichage.**

Pas de markdown déversé dans une bulle. Des composants : une liste de tests
cochable, un diff, un tableau de fichiers, un état de build. C'est ce qui rend
l'information scannable au lieu d'illisible — et c'est possible précisément parce
qu'on impose un schéma en sortie.

### Décision

Mémoire de projet. Une session *propose* une entrée (« on utilise X parce que
Y »), l'humain la **promeut** de locale à globale, et elle est ensuite injectée
dans le contexte de son domaine.

C'est la fin du « je réexplique la même contrainte pour la cinquième fois ». Et
c'est l'étape de validation qui fait la différence : la mémoire automatique est
précisément ce qui échoue partout ailleurs.

#### Quatre couches, et une injection portée

| niveau | contenu | injecté |
|---|---|---|
| **utilisateur** | comment on veut qu'on travaille — rare, très stable | toujours |
| **projet** | conventions transverses, décisions d'architecture | toujours |
| **domaine** | ce qui n'est vrai qu'ici | seulement si la tâche y est |
| **traces** | tâches, captures, logs | jamais en entier, cherchables |

L'injection **portée par le domaine** est ce qui distingue ce modèle des mémoires
d'agent classiques, toujours globales et toujours présentes. Les conventions d'un
domaine n'ont rien à faire dans le contexte d'une tâche d'un autre. Conséquence :
le total peut croître avec le nombre de domaines **sans jamais gonfler un seul
contexte** — le découpage fait le tri à notre place, exactement comme il le fait
pour le parallélisme.

#### Bornée, et qui refuse plutôt que de dégrader

Chaque niveau a un budget. Quand une écriture le dépasserait, on **renvoie une
erreur** au lieu de supprimer silencieusement des entrées : il faut consolider ou
retirer avant d'ajouter.

Une mémoire non bornée n'est pas une mémoire, **c'est un journal** — plus rien n'y
est saillant, donc plus rien n'y sert. Et une mémoire bornée rend la promotion
*rare*, donc signifiante ; une mémoire infinie la rend gratuite, donc sans valeur.

Le refus a une seconde vertu, inattendue : quand un fait ne rentre plus dans un
domaine, la question n'est pas « que supprimer ? » mais **« à quel niveau ce fait
est-il vrai ? »**. Un fait qui déborde est souvent un fait de projet mal rangé. Et
un fait vrai dans deux domaines **monte au projet, il ne se duplique pas** — sinon
on réintroduit la taxe de double représentation du §8.

### Situation

Ce qui est vrai **maintenant** : deux tâches en cours, une qui attend validation,
le site qui répond sur 3000, l'API arrêtée, trois captures non triées, et le
domaine sur lequel l'humain est concentré.

**La situation n'est pas de la mémoire, et la distinction est notre différence la
plus nette avec les agents conversationnels.** Un agent de conversation n'a pas
d'état du monde hors de son fil. Nous possédons les tâches, les processus, les
ports, les captures — nous sommes les seuls à pouvoir dire à l'agent ce qui se
passe.

Propriété qui change tout : **la situation ne se stocke pas, elle se dérive.** Elle
se recalcule depuis les fichiers de tâches et le superviseur. Elle ne peut donc
jamais être périmée, ni contredire la réalité, ni avoir besoin d'être curée. Une
mémoire ment quand on oublie de la mettre à jour ; une situation, jamais.

**Où l'injecter.** La mémoire va dans le prompt système, figée au démarrage de
session — ce qui préserve le cache de préfixe. La situation, elle, doit être
fraîche à chaque tour : elle va donc **en tête du tour**, dans le message, où la
mise en cache n'a de toute façon pas lieu. Quinze lignes suffisent, et l'agent
cesse de demander « quel service ? », « quelle page ? », « c'est lancé ? ».

> **Un agent conversationnel se souvient. Cet outil sait où on en est.**

#### Le focus n'est pas l'état de la machine

Ce qui précède décrit l'état du poste : ce qui tourne, ce qui attend. Ça ne dit
pas **sur quoi l'attention est réellement posée**. Le focus, lui, se dérive des
actions réelles — densité et récence des commits, tâches ouvertes, captures
écrites — et répond à trois questions : sur quoi on travaille, à quel stade (le
rapport entre commits de fonctionnalité et commits de correction le dit assez
bien), et ce qui est resté ouvert.

Le test n'est pas « l'information est-elle affichée » mais :

> **Est-ce que je peux parler par raccourcis et être compris ?**

*Ça*, *là*, *on*, *ce truc*. Le bloc injecté doit se lire comme ce que sait un
collègue présent dans la pièce, jamais comme un tableau de bord. Un agent qui
perd ses réflexes de chat hermétique — « de quel projet parlez-vous ? » — est le
seul résultat qui compte ici.

**Les faits sont toujours vrais et gratuits ; la prose est générée.** On affiche
donc la description à côté des faits dont elle sort, jamais à leur place. Une
prose qui déraille se rattrape en regardant la colonne d'à côté.

#### Ce que l'agent sait doit être visible

Une ligne discrète au-dessus du champ de saisie, qui énumère ce que l'agent a en
tête. À une condition stricte : **elle ne liste que ce qui est réellement
injecté.** Une ligne qui promet plus que ce qui part est pire que pas de ligne du
tout — on parlerait par raccourcis en se croyant compris.

### Poste d'exécution

Porte un checkout, un cache de build, une plage de ports, des process supervisés,
et le droit d'occuper l'écran de l'humain. **Rare, et alloué.**

Distinction fondatrice : **écrire est presque gratuit, exécuter est cher.** Un
agent qui édite du texte n'a besoin de rien — on peut en avoir six. Mais un build
Rust prend un verrou, un serveur de dev prend un port, l'éditeur prend le GPU, et
une validation humaine prend l'écran et les yeux.

Donc l'ordonnanceur gère **deux pools distincts** : des checkouts, nombreux et
bon marché ; des postes d'exécution, rares. D'où un état de tâche qui tombe
gratuitement : *en attente d'un poste*.

Le **domaine** répond à « qui a le droit d'écrire ici ». Le **poste** répond à
« qui a le droit de tourner maintenant ». Deux questions, deux mécanismes, un
seul ordonnanceur.

**L'agent ne prépare pas l'environnement, le poste le fait.** Installer des
dépendances, construire, lancer, allouer un port : c'est mécanique et
déterministe, donc ça n'a rien à faire dans une conversation — on paierait des
tokens pour un `npm install` et on perdrait la trace de qui a fait quoi. L'agent
écrit du code et rend des preuves ; le poste fournit un terrain qui marche.

---

## 4. Cycle de vie, clôture et seuils

```
   capturée
      │            (gribouillis accepté tel quel)
      ▼
   cadrée ─────────────────► question ──┐
      │   compréhension          ▲      │  (ambiguë : remonte en
      │   à valider              └──────┘   mode conversation)
      ▼
   prête ──► en attente de poste ──► en cours
                                        │
                                        ├──► bloquée
                                        ▼
                                     prouvée
                                        │
                     ┌──────────────────┴──────────────────┐
                     ▼                                     ▼
            preuve automatique                  validation humaine requise
                     │                                     │
                     └──────────────────┬──────────────────┘
                                        ▼
                                    intégrée
```

L'intégration est un acte humain. Toujours.

**La validation n'est pas binaire.** Le moment où l'on valide est le plus fertile
du cycle : on est devant le produit, en train de le regarder pour de vrai. Il en
sort trois choses à la fois — ça va, ça ne va pas, *et j'ai remarqué huit autres
trucs au passage*. L'écran de validation doit donc offrir, à côté de « terminé » :
**rouvrir**, et **verser ce qu'on a vu d'autre**, qui repart en capture puis en
décomposition. Une validation qui ne sait dire que oui ou non fait perdre la
récolte la plus riche.

### Clôture et progression

En jonglant, **rien ne finit visiblement**. Les choses se dissolvent : on passe
au sujet suivant et le précédent s'évapore sans qu'aucun moment ne marque « c'est
terminé ». D'où la sensation de patauger même quand on avance réellement, et la
difficulté à répondre à « où j'en suis ? ».

Il ne manque pas une couche de jeu. Il manque **la ponctuation**. La machine à
états a un état terminal ; on ne le célèbre jamais. Quatre éléments, par ordre de
rapport valeur/effort :

- **Le journal du jour** — la liste de ce qui a réellement été clos, en ajout
  seul, déduite des transitions d'état, donc sans aucune saisie. Une liste de
  **choses**, jamais un nombre : « 4 tâches closes aujourd'hui » est déjà une
  mesure. Et ces entrées restent **consultables** — pouvoir rouvrir ce que
  c'était, ce qui a changé, la preuve qui l'a close. Une case cochée ne procure
  rien ; un travail qu'on peut reregarder, si.
- **Le geste de clôture** — une marque brève et délibérée à la validation. Une
  seconde. Aujourd'hui une tâche terminée *disparaît* d'une colonne, ce qui est
  l'inverse d'un accomplissement.
- **La progression d'un objectif** — une grande tâche et ses sous-tâches, dont
  l'avancement est **déduit** de ce qui est clos, jamais auto-déclaré. « Il reste
  4 sous-tâches sur 7 » décrit l'état du *travail*, pas une performance : c'est
  une orientation, pas un score.
- **Le bilan de fin de session** — à la fermeture : ce qui a bougé pendant que tu
  étais là, énuméré. Ça ferme la boucle au lieu de la laisser pendre.

La règle qui les tient ensemble :

> **On ne mesure pas la personne. On montre le travail fini.**

Le raisonnement est celui de la motivation : dès qu'un chiffre apparaît, il
devient l'objet du désir à la place du travail — motivation extrinsèque. On
optimise le nombre, pas la chose. Et le jour où le nombre stagne (période
difficile, tâche longue, semaine coupée), la mesure devient punitive alors
qu'elle prétendait encourager. La satisfaction doit venir de la chose finie
elle-même.

D'où la ligne de partage :

- **jamais de mesure de la personne** — score, vélocité, total du jour, série,
  niveaux, badges, classements. Une série punit l'absence et transforme l'outil
  en obligation ;
- **description de l'état du travail autorisée** — ce qu'il reste à faire sur un
  objectif répond à « où j'en suis », pas à « combien j'ai produit ».

Et surtout : **ne jamais mesurer l'activité** — messages envoyés, tâches lancées,
agents occupés. C'est le piège de l'outillage agentique, chiffré au §1 : +98 % de
PR produites pour environ +12 % de valeur livrée. Un outil qui félicite d'avoir
lancé beaucoup entraîne à lancer beaucoup. Un outil qui ne compte que les
clôtures entraîne à finir.

### Les trois seuils

La clôture d'une tâche n'est qu'un cas particulier. Il y a trois moments où
l'humain lève la tête :

| seuil | déclenché par | question | registre |
|---|---|---|---|
| **reprise** | l'écart depuis la dernière activité | je reprends quoi ? | état |
| **bascule** | la fin d'une tâche | je continue ou je change ? | arbitrage |
| **arrêt** | un geste — fermer, ou le demander | qu'est-ce qui a fait la journée ? | récit |

Ce ne sont pas trois fonctionnalités : **c'est un seul état, lu trois fois.** La
matière est la même — tâches à valider, modifications non commitées, commits non
poussés, captures non triées, commits récents, tâche en cours. Seul le cadrage
change. La convergence est d'ailleurs le signe que l'objet est juste : la fiche
de reprise, la situation et le journal du jour avaient été pensés séparément et
désignent la même chose.

D'où la règle générale :

> **On parle sur les seuils, jamais pendant le flux.**

**Le moment ne se déduit pas de l'horloge.** « Matin » ne veut pas dire huit
heures : une reprise se reconnaît à l'interruption qui l'a précédée, à deux
heures du matin comme à neuf. Et l'arrêt ne se devine pas du tout — c'est un
geste. On n'a pas le droit de demander « tu t'arrêtes ? ».

Le registre commande la forme, et l'ignorer rendrait la même donnée nuisible aux
deux bouts. À la reprise on cherche de **l'envie** : donc le fil de la veille, pas
la dette de la veille, et surtout pas un tri par urgence. À l'arrêt on cherche un
**sentiment** : donc pas l'inventaire de ce qui traîne, mais **une chose closable,
ou rien** — avec le droit explicite de dire *la journée est déjà bonne, voilà ce
que tu as fait*. À vingt-deux heures, inventer une tâche pour finir en beauté est
l'inverse d'un service rendu.

**La bascule se règle, elle ne s'infère pas.** Un projet — ou une tâche — est en
*exploration* ou en *consolidation*, et c'est **déclaré**. En exploration, la fin
d'une tâche propose les ouvertures voisines : s'éloigner du sujet est une
méthode, faire autre chose donne des idées, et l'outil doit la servir au lieu de
ramener au rang. En consolidation, elle propose ce qui reste pour clore ce
sujet-là, et rien d'autre. Deviner à la place de l'humain ferait de l'outil un
juge de sa façon de travailler.

Ce qui referme une boucle : les ouvertures qu'on laisse volontairement derrière
soi **sont des captures**. Le geste de clôture demande donc « qu'est-ce que ça a
ouvert ? » — déjà prévu au titre de la validation non binaire — et ce qu'on sème
en finissant devient le carburant horizontal de la fois suivante.

Enfin, **la fin d'une conversation est un seuil aussi** : elle produit des tâches
(§2). Chaque unité de travail se termine par une récolte. C'est la même forme
partout.

### Désir et entretien

Deux choses sans rapport se confondent facilement sous le mot « reste à faire » :

- **ce qui attire** — la longue liste de features et d'idées. C'est un horizon,
  ça donne des buts, et la voir se raccourcir est un plaisir en soi ;
- **ce qui réclame** — non commité, non poussé, non trié, à valider. De
  l'entretien, pas des buts.

Les confondre mène à cacher la liste pour « protéger l'attention », ce qui
retirerait précisément ce qui donne envie d'ouvrir l'outil. Donc :

> **La liste n'est jamais masquée, jamais raccourcie, jamais triée à la place de
> l'humain.**

Elle est entière et disponible aux trois seuils. Le moment ne change que **la
ligne dite au-dessus**, jamais ce qui est accessible en dessous.

Et puisque le plaisir vient de la voir se vider, **il faut voir ce qui en est
sorti** : les tâches closes restent visibles, groupées par jour, en bas de la
même liste. Le journal du jour n'est donc pas une vue séparée — **c'est le bas de
la liste.**

---

## 5. Les invariants

C'est ce qui fait un système plutôt qu'une todo-list.

1. **Aucune tâche ne s'exécute sans compréhension validée.**
2. **Aucune tâche ne se termine sans preuve.**
3. **Deux tâches d'empreintes qui se recoupent ne tournent jamais en parallèle.**
   On n'arbitre pas les conflits : on les empêche. Les branches sont le filet de
   sécurité (annuler, relire isolément, rejouer), pas la solution au conflit.
4. **La capture ne coûte rien.**
5. **Plafond dur de tâches en vol.** Sans ça, on remplace « jongler avec trois
   chats » par « crouler sous quinze diffs à valider ». Ce serait une régression.
6. **Rien ne s'exécute hors d'un poste.** Aucun agent ne lance de process en
   direct — il demande au superviseur. Sinon : process orphelins, ports squattés
   par des serveurs morts, et un agent incapable de savoir si ce qui tourne est
   le sien.
7. **Rien n'arrive en prose libre.** Toute restitution est structurée et rendue
   par le client. Ce qu'il y a à tester est un champ, jamais un paragraphe à
   déchiffrer.
8. **Celui qui a compris rédige, un autre exécute.** Une conversation ne se met
   pas au travail : elle produit des tâches qui portent leur brief. Ce qui n'est
   pas écrit dans la tâche n'existe pas.

---

## 6. Le travail vit dans des fichiers

**Décision d'architecture, prise, contraignante :** l'état du travail — domaines,
tâches, décisions, empreintes — vit dans des fichiers **dans le repo**,
versionnés par git, lisibles et éditables à la main.

Pas dans une base planquée dans un dossier d'application.

Conséquences voulues :

- l'historique des décisions suit les branches ;
- n'importe quel agent peut participer sans passer par notre UI ;
- aucune prison dans notre propre outil ;
- le fichier texte de notes en vrac est littéralement la version 0 du format.

C'est ce qui mérite le nom de protocole. Et il faut être précis sur le mot : ce
n'est pas un protocole réseau, c'est **un modèle de données, une machine à états
et des invariants**. ACP standardise déjà *client ↔ agent* ; ce qui manque, et
qui est notre couche, c'est *client ↔ travail*.

### Le superviseur

Autorité unique sur tout ce qui tourne. Possède les process, leur cycle de vie,
leurs ports, leurs logs, leur santé, et le worktree d'où ils tournent.

Exposé à l'agent par des outils explicites : lister les services et leur état
**réel**, démarrer sur un poste donné, arrêter, redémarrer, lire les logs depuis
un instant T, interroger la santé.

Deux bénéfices non anticipés, à exploiter :

- **les logs sont une source de preuve** — « le serveur a démarré, aucune erreur
  pendant le parcours » est vérifiable par l'agent seul ;
- **les crashs se rebouclent** — le serveur meurt après un changement, la preuve
  échoue, l'agent repart au travail sans avoir dérangé personne.

Aucun port en dur, nulle part. Chaque poste reçoit une plage, injectée par
variables d'environnement.

---

## 7. Ce que la philosophie impose à l'interface

Elle n'est pas libre : elle découle. Quatre surfaces, et une seule par défaut.

**L'écran par défaut n'est pas une conversation, c'est ce qui attend l'humain.**
Trié par « qui est bloqué sur moi ». On ne choisit plus où regarder — le système
le dit.

```
┌─ better-vibes ─────────────────────── éditeur de jeu ─┐
│                                                       │
│  TON TOUR  (3)                                        │
│  ◆ cadrage à valider   HUD · barre de vie clignote    │
│  ◆ à tester            LEVEL · snap sur la grille     │
│  ◆ question            HUD · quel comportement si… ?   │
│                                                       │
│  EN COURS  (2)                    ── postes ──────    │
│  ▸ HUD    refonte inspector    ▓  1 · build (LEVEL)   │
│  ▸ LEVEL  undo/redo            ░  2 · libre           │
│                                                       │
│  EN ATTENTE  (4)          plafond en vol : 5 / 6      │
│  ○ QoL   raccourci dupliquer     ⚠ empreinte HUD      │
│  ○ QoL   tooltip tronqué                              │
│                                                       │
│  [ + capture ]                          [ conversation ]
└───────────────────────────────────────────────────────┘
```

Les trois autres surfaces :

- **la compréhension** — l'écran soigné. Cinq lignes, deux touches : valider,
  corriger ;
- **le harnais de validation** — écran scindé : à gauche la liste des tests à
  réaliser, cochable, une ligne par action attendue ; à droite la chose elle-même,
  lancée et prête (l'éditeur, la page, l'écran concerné). On coche en regardant.
  Verdict au bout. Jamais un pavé de texte à décoder avant de savoir quoi faire ;
- **la conversation** — accessible, jamais par défaut. On y pense, on en sort des
  tâches, et celles-ci restent visibles en marge du fil (§2).

### Un résultat asynchrone ne confisque jamais l'écran

Conséquence directe du parallélisme : les résultats arrivent quand ils arrivent,
presque toujours pendant qu'on fait autre chose. Une interface qui se réécrit
sous les yeux décide à la place de l'humain du moment où il doit s'en occuper —
exactement le défaut qu'on reproche aux outils actuels.

La forme est donc **en deux temps**, toujours :

1. **un signal discret qui attend** — en jaune, la couleur de *ton tour*, à
   l'endroit concerné, sans rien déplacer ;
2. **une surface dédiée quand l'humain choisit d'y aller** — une modale, qui met
   en mono-tâche pour l'arbitrage.

La modale n'est pas un pis-aller : le moment de l'arbitrage est précisément celui
où l'attention vaut quelque chose, et il mérite qu'on isole tout le reste.

Corollaire : **rien ne s'ouvre tout seul.** Une analyse qui se termine, une tâche
qui se conclut, un agent qui pose une question — tous produisent un marqueur,
jamais une fenêtre surgissante.

Et les deux anti-règles, qui valent mieux que dix maquettes :

**On ne déverse jamais des logs bruts à l'écran en appelant ça de
l'observabilité.** Ce qui compte est toujours : ce qui a changé, ce qui tourne,
ce qui casse, ce qui attend un arbitrage.

**On ne déverse jamais un message d'agent tel quel.** Chaque champ du rendu a son
composant. Une liste de tests est une liste de cases à cocher, pas un paragraphe
en markdown. Si on se retrouve à lire pour trouver l'information, c'est que le
client n'a pas fait son travail.

Une fenêtre OS = un projet. Position, layout, fichiers ouverts appartiennent au
projet : on rouvre et on est physiquement là où on s'était arrêté. Les humains
naviguent par lieu. Et des noms et couleurs stables par tâche, parce que c'est ce
qui rend douze choses reconnaissables d'un coup d'œil.

### Aucun geste n'attend le disque

Un demi-quart de seconde entre un clic et son effet ne se lit pas comme une
lenteur : ça se lit comme un doute. On regarde si le clic a été pris, on
recommence parfois, et pendant ce temps on a lâché ce qu'on était en train de
penser. C'est le même vol d'attention que la fenêtre qui s'ouvre toute seule,
en plus insidieux parce qu'il est trop court pour qu'on sache le nommer. Toute
la thèse de cet outil est de protéger l'attention ; la micro-attente la ronge
là où on ne la surveille pas.

Donc : **l'écran change au geste, le disque suit après.** On écrit l'état
localement, on lance l'appel sans l'attendre, et on ne se sert pas de ce qu'il
renvoie.

Ça ne vaut que pour les gestes **qui ne peuvent pas être refusés** — fermer,
renommer, colorer, réordonner, ouvrir un onglet : au bout il n'y a qu'une
écriture de fichier, pas un arbitrage. Un geste qui peut échouer d'une façon
qui nous regarde — pousser sur un dépôt, démarrer un service, lire une session
qu'on n'a pas encore — garde son attente, et cette attente-là se montre.

Le prix est explicite : le client doit connaître la règle que le serveur
applique, puisqu'il en affiche le résultat avant de l'avoir demandé. Une règle
en deux exemplaires est une dette ; on la paie ici volontiers, et on la marque
dans le code des deux côtés.

Corollaire côté Rust : une commande qui bloque son fil est une micro-attente en
puissance. Voir §10.

### Une attente ne se cache jamais dans une autre fenêtre

L'inverse exact de la micro-attente, et pire : l'attente qu'on ne voit pas.
Zed, une fenêtre qui ne répond plus, dix minutes perdues — la cause était un
sélecteur de fichiers ouvert **dans une autre fenêtre Zed**, hors du champ de
vision. Rien n'était cassé, rien ne le disait.

Nos sélecteurs natifs sont hors de cause : ils tournent hors du fil principal et
sans fenêtre parente, donc ils ne bloquent personne. Mais la forme du piège nous
guette ailleurs, car nous avons exactement ce qu'il faut pour le reproduire :
**une fenêtre par projet**, et des choses qui attendent une réponse humaine —
une permission d'agent, une modale de poussée, un `ask`.

La règle est donc : **ce qui attend une réponse doit être visible depuis
l'endroit où l'on constate le blocage.** Deux façons de la tenir, dans cet
ordre : ne pas bloquer (c'est presque toujours possible — §7, un résultat
asynchrone ne confisque jamais l'écran) ; et à défaut, dire *où* est l'attente,
depuis la fenêtre qui la subit. Un logiciel figé sans explication est le seul
état qu'on ne s'autorise pas.

---

## 8. Renoncements

Assumés. Les rouvrir demande d'amender ce document.

- **Pas d'éditeur de code.** Des années de travail (LSP, tree-sitter, debugger,
  extensions) sur un terrain déjà gagné par Zed, JetBrains et VS Code. « Ouvrir
  ce fichier dans mon éditeur » est une feature d'une heure. On construit le
  poste de pilotage, pas l'atelier.
- **Pas de gestion de projet.** Ni sprints, ni estimations, ni assignation, ni
  burndown. Priorité, dépendance, empreinte. Rien d'autre. Au-delà on construit
  Jira, et c'est la mort du projet.

  La formulation exacte du partage : **planifier n'est pas exécuter.** Un outil
  de gestion sert à planifier et à rendre des comptes à d'autres. Celui-ci sert à
  exécuter. La friction ressentie ne vient pas de ce que les deux existent, elle
  vient de la traduction faite à la main entre les deux.

  D'où la tentation de la « one app », et ses deux lectures. **Le piège** : une
  application qui possède tout — tâches, éditeur, navigateur, terminal, suivi.
  On y réécrit médiocrement ce qui existe ailleurs et l'ordonnanceur ne voit
  jamais le jour. **La bonne lecture** : posséder la *colonne vertébrale* — le
  modèle du travail — et laisser le reste s'y brancher. C'est déjà la décision
  du §6 : le travail vit dans des fichiers du repo, lisibles par quiconque.

  > **Une seule source de vérité, plusieurs vues, jamais de double saisie.**

  Le jour où un tiers devra voir le travail, on produira une vue pour son outil.
  Elle sera une **projection** générée depuis la colonne vertébrale, jamais une
  seconde source tenue à jour à la main.

  Les trois taxes que ça supprime, et qu'aucune fusion d'applications ne
  supprime : le **routage** (décider où va une chose), la **double
  représentation** (être soi-même le mécanisme de synchronisation), la
  **re-entrée** (recharger le contexte à chaque frontière).
- **Pas de taxonomie automatique non validée.**
- **Pas de chat comme écran principal.**
- **Pas de lock-in modèle.** ACP, donc l'agent est remplaçable.

---

## 9. Tensions non résolues

À garder ouvertes et visibles, pas à maquiller.

**Le coût de validation contre la motivation d'origine.** L'invariant 1 dit qu'on
valide chaque compréhension. Avec vingt tâches, on valide vingt compréhensions —
on a remplacé une corvée par une autre. Piste : un seuil de risque. Empreinte
petite, preuve automatique, domaine bien connu → auto-cadrage, ça part seul. Large
ou sensible → passage devant l'humain. Reste à définir « faible risque » sans
pifomètre. **Pas de réponse solide à ce jour ; c'est probablement la prochaine
vraie question.**

**Domaines longs contre tâches jetables.** Les domaines accumulent de la mémoire
et connaissent leur terrain, mais une mémoire longue dérive et se heurte aux
limites de contexte. Testable : est-ce que « compaction + décisions promues » tient
sur trois semaines ?

**Le plafond réel de parallélisme.** Sur ce projet, un seul serveur de dev peut
tenir un port donné et les builds Rust se sérialisent sur le verrou de `target`.
Le vrai plafond est probablement de 1 à 2 postes d'exécution, pour 3 à 6
checkouts. À mesurer, pas à supposer — ça change le centre de gravité du produit.

---

## 10. Notes techniques à ne pas réapprendre

**Worktrees.** `git worktree add` duplique réellement les fichiers de travail sur
le disque, mais **pas** l'historique git (un seul object database, partagé) et
**pas** les fichiers ignorés. Le coût n'est donc pas les sources — quelques Mo —
mais `node_modules` et `src-tauri/target` (2 à 5 Go en debug, plusieurs minutes à
froid). Une branche ne peut être checkoutée que dans un seul worktree : une
branche = un poste.

Parades : `CARGO_TARGET_DIR` partagé en absolu (cargo pose un verrou fichier, donc
sûr — les builds concurrents se mettent en file, ce qui est exactement le
comportement voulu), ou `target/` par worktree plus **sccache**. Pour le JS,
**pnpm** et son store global en hardlinks. **Ne jamais symlinker un `node_modules`
entre worktrees** : deux installs concurrents le corrompent.

Préférer un **pool de worktrees persistants** qui font tourner les branches à des
worktrees jetables — changer de branche est instantané quelle que soit la taille
du repo, et les caches de build survivent d'une tâche à l'autre.

**Windows.** Tuer un process laisse vivre ses enfants : il faut des Job Objects,
sinon les process fantômes seront le bug numéro 1 du superviseur. Et exclure le
dossier des worktrees de Defender — trois copies de `target/` analysées à chaque
écriture, ça se voit énormément sur des builds Rust.

**Le fil principal de Tauri.** Une commande `#[tauri::command]` déclarée sans
`async` s'exécute sur le fil principal, qui est la boucle d'événements de la
fenêtre : tout ce qu'elle attend, la fenêtre entière l'attend avec elle. Le
piège n'est pas théorique, il a été payé deux fois. La deuxième : `kill_tree`
lance `taskkill /T /F` et l'attend — une demi-seconde — dans `acp_stop`, non
`async` ; fermer un onglet gelait donc toute l'application. Personne n'attend un
cadavre : on retire l'agent de la carte et on détache la mise à mort.

Corollaire moins visible : ne jamais tenir un verrou partagé pendant une
opération longue. Le `Mutex` de la carte des agents est celui de *toutes* les
conversations ; tuer un process en le tenant fait attendre les autres pour
quelqu'un qui n'existe déjà plus.

**ACP.** JSON-RPC 2.0 en line-delimited JSON sur stdio, le client spawn l'agent
en sous-processus ; le client fournit FS, terminal, diffs et permissions. Claude
Code n'est **pas** natif ACP : il passe par l'adaptateur
`@zed-industries/claude-code-acp`. **À spiker avant toute UI** : ce qui traverse
réellement l'adaptateur (permissions, diffs, plan mode, skills, slash commands).
Le support des agents distants est WIP dans la spec.

---

## 11. Le mot juste

Ce n'est pas un IDE. Le nom est un piège de cadrage.

C'est un **atelier** : des établis anonymes sur lesquels on pose du travail, un
ordonnanceur qui empêche deux ouvriers de raboter la même planche, et un contrôle
qualité où l'humain ne vient que pour ce que la machine ne peut pas juger.

On ne parle pas à des agents. On tient un atelier.

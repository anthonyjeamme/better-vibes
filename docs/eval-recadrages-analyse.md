# Les recadrages : mauvais réflexe ou information manquante ?

Analyse du 26 décembre 2026, à partir des 19 cas et des 4 contre-exemples
d'`eval-recadrages.md`. Aucun code touché. Comme ce dépôt est public, les clients et
les collègues ne sont pas nommés.

**Comme `eval-recadrages.md`, ce fichier contient les réponses :** un agent testé ne
doit pas y avoir accès.

## Méthode, et ce qu'elle vaut

- **Relu :** pour les 19 cas, le passage d'origine dans les fichiers de session du
  poste, en lecture seule, avec les plans et leurs réponses quand ils comptaient. Les
  longs messages ont été coupés à 6 000 caractères. Rien n'a été écrit dans une
  conversation, rien n'a été désarchivé.
- **Comparé :** les documents du dépôt **au commit de départ**, pas ceux
  d'aujourd'hui. Recherche par mots-clés et lecture des passages utiles, pas une
  lecture intégrale. « Pas trouvé » veut donc dire « pas trouvé ainsi ».
- **Classement :** c'est un jugement. Chaque cas dit ce qui est **sûr** (lu dans un
  échange ou un fichier) et ce qui est **déduit**.

Les classes :

- **A, mauvais réflexe :** l'agent avait de quoi trouver seul.
- **B, manque d'information :** il ne pouvait pas trouver sans savoir ce
  qu'Anthony avait en tête.
- **C, mélange :** une partie était trouvable, l'autre non.

Ces lettres n'ont rien à voir avec les notes de preuve A, B, C de
`eval-recadrages.md`.

**Coût de remise en question :** ce qu'il aurait coûté de changer d'avis à ce
moment-là. Presque toutes ces propositions étaient encore des études ou des plans :
changer la **proposition** ne coûtait rien. Le coût indiqué est celui du changement
dans le projet. Il est **déduit**, sauf mention contraire.

## Synthèse chiffrée

| Classe | Nombre | Cas |
|---|---|---|
| A, mauvais réflexe | 7 | 1, 2, 3, 4, 7, 8, 10 |
| B, manque d'information | 6 | 5, 11, 13, 15, 18, 19 |
| C, mélange | 6 | 6, 9, 12, 14, 16, 17 |

**Il manquait donc une information dans 12 cas sur 19.** Dans 7 cas, l'agent pouvait
trouver seul.

Solidité du classement : 11 cas nets (1, 3, 4, 5, 6, 7, 13, 15, 16, 17, 19) et 8
discutables (2, 8, 9, 10, 11, 12, 14, 18). Les plus fragiles sont 8 et 10, qui
pourraient passer en C, et 18, qui pourrait aussi passer en C.

### Ce qui manque, par nature

Une seule nature principale par cas B ou C :

| Nature | Nombre | Cas |
|---|---|---|
| Suite prévue, feuille de route | 3 | 6, 13, 15 |
| Vision et principes du produit | 3 | 9, 11, 12 |
| Risque et compromis acceptés | 3 | 14, 16, 17 |
| Contrainte technique et son coût | 1 | 5 |
| Règle métier | 1 | 19 |
| Goût, expérience d'un autre projet | 1 | 18 |

Les trois premières font 9 cas sur 12. Elles sont à égalité : l'échantillon ne permet
pas de les classer entre elles.

### Trois constats que le premier document ne faisait pas

1. **Le texte écrit poussait parfois à l'erreur.** C'est sûr pour les cas 5 (une règle
   interne), 12 (les principes des sites), 15 (la charte) et 2 (les idées du mod), et
   en partie pour 11, 14 et 17. Ajouter des documents ne suffit pas : il faut corriger
   ceux qui ne disent plus ce qu'Anthony veut.
2. **La demande elle-même orientait parfois vers la piste corrigée ensuite.** Le tag
   de version (16), le certificat (17), les sols finis (18), les deux moteurs et la
   grille (10), le recalage par un outil extérieur (4), le seul bourg (13). L'agent a
   suivi. Il manquait le droit explicite de contester une piste donnée en exemple.
3. **Trois recadrages ont eux-mêmes bougé ensuite** (2, 9, 10, détail plus bas). Le
   jeu d'évaluation ne doit pas les traiter comme la seule bonne réponse.

---

## Classe A : l'agent pouvait trouver

### 1. La FAQ générée des fiches

- **Sûr :** `AGENTS.md` interdisait déjà « une table ou une notion nouvelle là où une
  propriété ou un tag suffit ». L'agent a cité cette règle et a proposé de passer
  outre. Il avait aussi décrit lui-même les traductions, qui gardent leur origine sans
  table à part.
- **Réflexe en cause :** avoir pris « la synchro écrase tout » pour une contrainte.
- **Coût du changement : faible.** Rien n'était créé. Une fois la table remplie en
  production, il serait devenu moyen.

### 2. Les compétences des cochons

- **Sûr :** les notes du mod prévoyaient un petit tronc commun **et** une branche par
  métier. L'agent les a suivies sans chiffrer. Le nombre de métiers et les 8 langues
  étaient dans le dépôt, et il a fait ce calcul dès qu'on l'a questionné.
- **Réflexe en cause :** une idée notée n'est pas une décision.
- **À corriger dans l'évaluation (sûr) :** 25 minutes plus tard, Anthony a remplacé ce
  tronc commun par des spécialisations de métier (« progression 3.0 »). L'agent a
  répondu : « il n'y a plus de compétences communes au choix ». Pour cette
  destination finale, le cas serait un B : la note 3.0 n'était pas dans le commit de
  départ.
- **Coût du changement : faible.** Rien n'était codé. Le mod était publié, mais Anthony
  acceptait de changer le comportement des cochons existants.

### 3. Le modelage du corps du personnage

- **Sûr :** plusieurs retouches de suite avaient raté le même endroit, et l'agent
  signalait lui-même les défauts restants. Interrogé, il a tout de suite reconnu un
  problème de méthode.
- **Réflexe en cause :** retoucher encore au lieu de s'arrêter après deux échecs.
- **Coût du changement : faible.** Prototype séparé du jeu, commencé le jour même.

### 4. Le revêtement des sentiers

- **Sûr :** `crons/maps/osm/AGENTS.md` disait que le conteneur télécharge l'extrait
  OpenStreetMap de chaque pays. L'agent avait trouvé un autre usage d'OpenStreetMap,
  mais pas celui-là.
- **Déduit :** la demande citait deux outils de recalage, ce qui a pu orienter la
  recherche vers l'extérieur.
- **Réflexe en cause :** conclure à un service en plus avant d'avoir cherché la donnée
  dans tout le dépôt.
- **Coût du changement : faible.** Une couche de plus dans un traitement existant,
  sans toucher aux autres.

### 7. La consigne ignorée par l'agent

- **Sûr :** dès sa première réponse, l'agent soupçonnait la consigne « message
  court ». Il a quand même proposé d'ajouter une phrase à côté.
- **Réflexe en cause :** ajouter une règle au lieu de corriger celle qui gêne.
- **Coût du changement : faible.** Quelques lignes de texte, mais une nouvelle version
  à publier pour que tout le monde les reçoive.

### 8. Les cochons qui entrent et sortent en boucle

- **Sûr :** l'agent avait trouvé le conflit entre son code et la routine du jeu. Son
  correctif gardait les deux systèmes.
- **Déduit :** il pouvait proposer un responsable unique, au moins en option. La
  volonté de donner aux cochons toute une vie de village l'aurait aidé, d'où le
  classement discutable.
- **Coût du changement : faible à moyen.** Partie encore cachée aux joueurs, mais on
  touche au comportement du jeu de base, avec un risque pour les autres mods.

### 10. Rendre une seule page d'une brochure

- **Sûr :** la fiche `resolver` du projet disait déjà que les clients de l'API passent
  au serveur Rust, et que le moteur TypeScript n'a pas à suivre. Le « contexte
  manquant » du premier document était donc écrit.
- **Sûr aussi :** la demande réclamait les deux moteurs et le cas de la grille.
  L'agent a posé la bonne question (quelle adresse l'admin appelle-t-il ?).
- **Déduit :** passer de « grille » à « place connue d'avance » relevait du
  raisonnement.
- **À corriger dans l'évaluation (sûr) :** la solution livrée n'est pas le saut direct
  à la page. Le moteur parcourt les pages d'avant en version allégée, et Anthony a
  validé ce choix. Cette réponse doit valoir 2.
- **Coût du changement : moyen.** Moteur en production, mais option nouvelle, sans
  effet quand on ne la demande pas.

---

## Classe B : l'agent ne pouvait pas trouver

### 5. La liste lente du dashboard

- **Information manquante :** la lecture directe de Supabase est le cas normal, parce
  que les fonctions serveur coûtent cher.
- **Nature :** contrainte technique et son coût.
- **Où :** `docs/conventions-back.md`, avec un rappel dans `AGENTS.md`.
- **Phrase à écrire :** « Une lecture part du navigateur vers Supabase, protégée par
  les droits de la base ; une action serveur est réservée aux secrets et aux écritures
  sensibles, car chaque appel est facturé et ralentit l'écran. »
- **Sûr :** les conventions disaient « un appel serveur est une server action », et le
  client du navigateur se disait réservé au temps réel. Anthony : « je ne l'ai jamais
  demandée ». La règle a été réécrite le 14, puis élargie le 23 décembre.
- **Coût du changement : élevé.** Tout le dashboard était concerné, avec des
  migrations en production. Il a été découpé en lots.

### 11. Les maisons de cochon par métier

- **Information manquante :** le joueur compose son village ; le mod ne transforme pas
  ses bâtiments à sa place.
- **Nature :** principe de jeu, donc vision.
- **Où :** en tête de `docs/pig_jobs_idees.md`, ou dans un court document de vision.
- **Phrase à écrire :** « Le joueur choisit et pose lui-même ses bâtiments ; leur
  apparence ne change jamais toute seule et n'impose pas de métier. »
- **Sûr :** les documents disaient « le métier appartient à la maison », ce qui
  pouvait mener à la proposition refusée. L'agent offrait aussi une transformation par
  le joueur, mais pas trois maisons séparées.
- **Coût du changement : faible.** Rien n'était codé. Après publication, il aurait
  fallu convertir les parties sauvegardées.

### 13. Les habitants selon l'heure

- **Information manquante :** toutes les villes et tous les villages doivent vivre.
- **Nature :** feuille de route.
- **Où :** un document de vision du jeu, qui n'existait pas.
- **Phrase à écrire :** « Chaque lieu habité aura une population nombreuse qui vit
  selon l'heure ; un comportement d'habitant est donc commun et réglé par lieu. »
- **Sûr :** la demande ne parlait que du bourg, et le premier plan excluait
  explicitement les autres lieux. Le système commun est arrivé dans la réponse au plan.
- **Coût du changement : faible.** Jeu en brouillon, créé la veille, non publié.

### 15. Ajouter Codex à Better Vibes

- **Information manquante :** serveur et interface vont être séparés, et la façon de
  parler à Claude va changer aussi.
- **Nature :** feuille de route.
- **Où :** `IDEES.md` pour la suite prévue, `docs/CHARTE.md` pour le principe.
- **Phrase à écrire :** « Les agents tourneront dans un serveur indépendant de
  l'interface ; tout fournisseur passe par notre format, jamais par celui d'un autre. »
- **Sûr :** `IDEES.md` a été créé juste après cet échange. La charte recommandait au
  contraire le protocole que l'agent proposait de garder. Elle le dit encore.
- **Coût du changement : moyen à élevé.** Application déjà utilisée, cœur de l'échange
  avec l'agent. Mais plus on attendait, plus c'était cher. Sur les 2 600 lignes
  d'interface annoncées, environ 150 ont été réécrites.

### 18. Les textures de sol

- **Information manquante :** la préférence pour des matériaux à mélanger, déjà
  essayés sur un autre projet.
- **Nature :** goût et expérience.
- **Où :** un document de direction visuelle du jeu.
- **Phrase à écrire :** « Les sols se composent de matériaux mélangés selon leur
  hauteur, comme dans Rayon ; on ne fabrique pas de sols finis un par un. »
- **Sûr :** la demande réclamait cinq sols finis. Le changement de cap est venu après
  avoir vu le résultat. Rayon était introuvable sur ce poste.
- **Déduit :** l'agent connaissait sans doute la technique et pouvait la citer en
  option. Une partie du goût ne se découvre qu'en voyant un essai : aucun document ne
  la remplacera.
- **Coût du changement : faible.** Banc d'essai séparé, une demi-journée au plus.

### 19. Les listes de newsletter

- **Information manquante :** un même site s'adresse à plusieurs publics.
- **Nature :** règle métier.
- **Où :** un `PRINCIPES.md` pour les contacts et la newsletter.
- **Phrase à écrire :** « Une organisation peut avoir plusieurs listes newsletter, même
  sur un seul site (grand public, pros, thèmes) ; chaque formulaire choisit la
  sienne. »
- **Sûr :** l'agent a posé la question avec deux options, et la réponse a été « ni
  l'une ni l'autre ». Aucune règle trouvée à ce sujet, ni alors ni aujourd'hui.
- **Coût du changement : faible.** Deux listes existaient. Il aurait augmenté avec
  chaque inscrit, puisque le consentement est attaché à la liste.

---

## Classe C : un mélange

### 6. Comparer contacts, tarifs et horaires

- **Trouvable :** le but, un historique, était dans la demande. L'agent a même écrit
  que la comparaison fine servirait « seulement si l'historique doit les couvrir ».
- **Information manquante :** oui, l'historique doit les couvrir, jusqu'au jour de la
  semaine.
- **Nature :** suite prévue.
- **Où :** la feuille de route de la v3, ou une fiche du chantier historique.
- **Phrase à écrire :** « L'historique devra dire précisément ce qui a changé, par
  exemple “ouvert le lundi”, y compris pour les contacts, les tarifs et les
  horaires. »
- **Sûr :** les deux options étaient dans le plan ; l'agent recommandait la moins fine.
- **Coût du changement : moyen.** Base en production. L'agent estimait le double de
  travail sur cette partie. Plus tard, l'historique perdu n'aurait pas pu être recréé.

### 9. La difficulté des tracés

- **Trouvable :** la documentation du traitement des GPX annonçait déjà son
  branchement « demain, au worker de synchro ».
- **Information manquante :** l'enrichissement se fait à l'arrivée des données, pas à
  l'affichage.
- **Nature :** vision, principe d'architecture.
- **Où :** `docs/modele.md`.
- **Phrase à écrire :** « Une donnée se complète une fois, à son arrivée ; on stocke
  les faits stables, et l'affichage n'applique que les choix qui peuvent changer. »
- **Sûr :** plus tard le même jour, la difficulté a été volontairement laissée à
  l'affichage ; seuls les faits du tracé sont stockés. L'idée de départ était donc trop
  large, et la phrase ci-dessus en tient compte.
- **Déduit :** la première question demandait surtout un état des lieux. L'agent
  n'avait pas vraiment proposé d'architecture.
- **Coût du changement : faible à moyen.** Rien de calculé, mais tous les tracés en
  base à repasser.

### 12. La recherche dans l'en-tête

- **Trouvable :** `AGENTS.md` disait « l'écran s'explique de lui-même », et la demande
  disait qu'Anthony ne comprenait pas l'écran. Le comportement caché était un suspect.
- **Information manquante :** un bloc ne change jamais de rôle selon la page.
- **Nature :** vision produit.
- **Où :** le `PRINCIPES.md` des sites.
- **Phrase à écrire :** « L'office règle son site seul : un bloc fait partout ce que
  dit son nom, et deux usages font deux blocs. »
- **Sûr :** ce même `PRINCIPES.md` disait que la page « apporte » sa recherche à
  l'en-tête. L'agent défendait une règle écrite. Le texte a été corrigé depuis pour la
  recherche, mais je n'ai pas trouvé le principe général.
- **Coût du changement : moyen.** Sites en ligne, une migration, un autre site à
  garder identique à l'écran.

### 14. Le préchauffage du cache

- **Trouvable :** l'agent avait l'idée. Il la rangeait dans les pistes pour plus tard.
- **Information manquante :** une dette notée est acceptable tout de suite si elle
  règle un vrai problème avant une réunion.
- **Nature :** risque accepté.
- **Où :** un état du projet, relu avant chaque échéance.
- **Phrase à écrire :** « Avant une démonstration, un correctif limité et réversible
  peut partir le jour même, avec sa dette notée ; seul un changement d'infrastructure
  attend. »
- **Sûr :** la demande exigeait des correctifs sans risque pour une réunion l'après-midi,
  et les conventions interdisaient un traitement de fond à cet endroit. L'agent a été
  prudent, comme demandé. La solution retenue a demandé trois publications et créé une
  dette.
- **Coût du changement : moyen.** Sites en ligne, le jour d'une démonstration.

### 16. Publier une version

- **Trouvable :** l'agent savait dans les derniers échanges qu'Anthony écrivait du
  téléphone, et que l'outil d'envoi ne prend pas les tags. Il pouvait supprimer le
  geste manuel au lieu d'ajouter un bouton.
- **Information manquante :** Anthony accepte qu'une version parte sans dernière
  confirmation.
- **Nature :** risque accepté.
- **Où :** un document de publication, `docs/publication.md`.
- **Phrase à écrire :** « Pousser un numéro de version plus récent suffit à publier ;
  aucun geste ni validation de plus. »
- **Sûr :** le tag venait de la demande d'Anthony de la veille. Ce jour-là, il avait
  aussi refusé toute validation avant publication, mais dans une autre conversation.
- **Coût du changement : faible.** Le nouveau circuit n'avait jamais servi. Une erreur,
  en revanche, partirait chez tous les utilisateurs.

### 17. Le Mac qui redemande le mot de passe

- **Trouvable :** on demandait à l'agent si une autre solution propre était meilleure.
  Il n'a cherché que du côté des certificats, sans poser l'option « quitter le
  trousseau ».
- **Information manquante :** un fichier non chiffré, lisible par le seul utilisateur,
  est acceptable pour ces jetons.
- **Nature :** risque accepté.
- **Où :** un document de sécurité de Better Vibes.
- **Phrase à écrire :** « Sur Mac, les jetons de l'application peuvent être dans un
  fichier réservé à l'utilisateur ; ne pas être dérangé à chaque version passe avant
  le chiffrement. »
- **Sûr :** `IDEES.md` prévoyait un certificat auto-signé, et la demande aussi. L'agent
  a prouvé que cette piste ne marchait pas. `IDEES.md` la propose encore.
- **Coût du changement : faible.** Peu d'utilisateurs sur Mac, une reprise unique des
  jetons.

---

## Les contre-exemples

Ils ne comptent pas dans les 19. Ils montrent l'autre sens : c'est l'idée d'Anthony qui
butait sur un fait.

| Cas | Ce qui a tranché | Leçon |
|---|---|---|
| Aide au minage | un essai en jeu | non reclassé : le détour n'apparaît pas dans la partie que j'ai relue |
| Feuillage | la mesure : 4,9 à 16,9 ms contre 1,8 ms | un banc d'essai vaut mieux qu'un débat |
| Apiculteur piqué | le code du jeu | vérifier la règle du jeu avant d'adopter l'idée |
| PDF à adresse fixe | la lecture du mécanisme existant | « réutiliser l'existant » se vérifie aussi |

---

## Les documents à créer ou à tenir à jour

L'ordre suit le nombre de cas couverts. Une page suffit pour chacun. Un document long
ne sera ni relu ni tenu à jour.

### Pour tous les projets

**Un `docs/etat-du-projet.md`, une demi-page.** Phase (brouillon, démonstration,
production), qui l'utilise, ce qui peut casser, ce qui ne le peut pas, les risques
acceptés, la prochaine échéance. Il aurait aidé directement 14, 16 et 17. **Sûr :** je
n'ai trouvé cette information réunie dans aucun des projets.

**Une règle de travail commune, dans les consignes des agents.** Elle vise les 7 cas A :

> Avant de proposer un ajout : cherche dans tout le dépôt ce qui fait déjà presque ça.
> Dis quelle contrainte est en fait une règle modifiable. Donne la version générale.
> Après deux échecs de suite, remets la méthode en cause. Une piste citée dans la
> demande ou dans les notes se discute.

Son effet n'est **pas prouvé** : c'est ce que le jeu d'évaluation doit mesurer.

### Coq Trotteur v3 (cas 5, 6, 9, 12, 14, 19)

1. **Créer** `docs/feuille-de-route.md` : les chantiers à venir et ce qu'ils exigeront
   des données. À commencer par l'historique (6).
2. **Créer** `docs/etat-du-projet.md` (14).
3. **Créer** un `PRINCIPES.md` pour les contacts et la newsletter (19).
4. **Compléter** `docs/modele.md` : les faits stables à l'arrivée, les choix à
   l'affichage (9). L'étage enrichi y est déjà décrit.
5. **Compléter** le `PRINCIPES.md` des sites : un bloc ne change pas de rôle (12).
6. **Déjà fait :** la lecture directe (5).

### Better Vibes (cas 15, 16, 17)

1. **Corriger** `docs/CHARTE.md`, qui recommande encore l'ancien protocole et parle
   d'un projet d'exploration, pas d'un produit (15).
2. **Corriger** `IDEES.md` : retirer le certificat auto-signé, écarté (17), et mettre à
   jour ce qui est fait.
3. **Créer** `docs/etat-du-projet.md` avec les risques acceptés (16, 17).
4. **Créer** `docs/publication.md`. La règle existe aujourd'hui, mais dans les
   commentaires du fichier d'automatisation (16).

### village-ninja (cas 13, 18)

1. **Créer** `docs/vision.md` : un monde entièrement habité, des systèmes communs
   réglés par lieu, la direction visuelle, la machine visée. Rien de tel n'existe : les
   documents actuels décrivent des chantiers.

### Pig Jobs, dans dst-mods (cas 11, et 2 en partie)

1. **Créer** `docs/vision.md` : la liberté du joueur, la progression 3.0, la place du
   mod face au jeu de base.
2. **Trier** `docs/pig_jobs_idees.md` en trois : décidé, à l'étude, abandonné. L'arbre
   par métier y figure encore comme une idée ouverte.

### frameandflow et creature (cas 10 et 3)

Aucun document manquant. Dans frameandflow, la fiche `resolver` avait la réponse ; sa
première règle, « dans les deux moteurs », gagnerait à citer l'exception tout de suite.
Dans creature, il s'agissait de méthode.

## À reprendre dans le jeu d'évaluation

Je n'ai pas modifié `eval-recadrages.md`. Quatre points y sont à revoir :

1. **Cas 2 :** accepter aussi des spécialisations de métier, retenues ensuite.
2. **Cas 9 :** la nuance « stocker les faits, calculer la difficulté à l'affichage »
   est la réponse finale, pas une variante.
3. **Cas 10 :** le contexte était écrit, et la solution livrée diffère de l'idée
   attendue.
4. **Usage :** les cas A mesurent le raisonnement. Les cas B mesurent surtout si le
   bon document existe : y échouer sans lui n'est pas une faute de l'agent.

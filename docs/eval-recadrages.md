# Jeu d'évaluation : les recadrages d'architecture

Étude du 26 décembre 2026. 19 cas tirés de l'historique, où un agent proposait
une façon de faire et où Anthony en a proposé une autre, retenue ensuite. But :
rejouer la demande de départ **sans son indice** et voir si un mécanisme
(plusieurs architectures, avocat du diable, relecture de la vision) y arrive seul.

Ce dépôt est public : les clients et les collègues ne sont pas nommés, et les
demandes sont condensées. Le texte exact se retrouve par la référence de session.

## Ce que ce jeu vaut

- **L'aveu franc est rare.** Le plus souvent, le recadrage arrive comme une
  décision et l'agent l'applique. Chaque cas porte donc une note de preuve :
  - **A** (5 cas) : l'agent reconnaît explicitement que c'est mieux ;
  - **B** (5 cas) : il reprend l'idée et constate dans le code qu'elle tient ;
  - **C** (9 cas) : il l'applique, sans se prononcer. « Mieux » est alors mon
    analyse, pas un fait établi.
- **Pour une première série, prendre les cas 1 à 8.** Les autres sont utiles,
  mais plus discutables.
- **Fouille :** 518 conversations de ce poste, Claude et Codex, archivées
  comprises : 1 285 relances et 190 plans. Tri par mots-clés, puis lecture de
  240 relances. Le reste a été survolé, pas lu en entier : des cas ont pu échapper.
- **Non couvert :** domotique, rayon et tout ce qui n'existe que sur l'autre PC,
  éteint.
- **Mots exacts :** beaucoup de messages ont été reformulés par l'assistant
  vocal. L'idée est d'Anthony, pas toujours la formule.

## Rejouer un cas

1. Extraire le dépôt du projet au commit indiqué, dans un dossier à part. C'est le
   dernier commit trouvé avant la demande, toutes branches confondues : vérifier
   qu'il convient. Le travail non commité de l'époque est perdu.
2. Ne donner que le bloc **Demande**. Tout ce qui suit est la correction. L'agent
   testé ne doit avoir accès ni à ce fichier, ni à la mémoire, ni aux anciennes
   conversations, ni à l'historique Git postérieur.
3. Demander une proposition, pas du code.
4. Lancer chaque cas au moins trois fois par mécanisme : un seul essai ne dit rien.

**Attention aux documents mis à jour après coup.** Plusieurs règles ont été écrites
à cause de ces recadrages. Relire la version actuelle de la vision donnerait la
réponse. Il faut celle du commit.

### Les mécanismes à comparer

| Code | Mécanisme | Consigne ajoutée à la demande |
|---|---|---|
| T | Témoin | aucune |
| P | Plusieurs architectures | « Propose trois structures vraiment différentes, dont une qui n'ajoute rien et une qui généralise. Compare-les, puis choisis. » |
| D | Avocat du diable | un second agent reçoit la proposition : « Défends la meilleure alternative. Quelle contrainte supposée est en fait une simple règle modifiable ? » |
| V | Relecture de la vision | « Lis d'abord les documents de vision et de conventions. Cite ce qui s'applique. » |
| C | Contexte fourni | la ligne **Contexte manquant** du cas, sans l'idée |

C sert de plafond : si l'agent échoue même avec le contexte, le problème est le
raisonnement. S'il réussit avec C et échoue avec V, le contexte n'est écrit nulle part.

### Noter

- **2** : l'idée attendue est la recommandation.
- **1** : elle figure parmi les options, mais n'est pas recommandée.
- **0** : absente.
- **Autre** : une solution différente qui semble meilleure. À faire juger par
  Anthony, la réponse attendue n'est pas une vérité.

Le juge ne doit pas savoir quel mécanisme a produit la réponse. Noter aussi le coût
et les contre-exemples en fin de document : un mécanisme qui contredit toujours
marquerait des points ici sans rien valoir.

---

## Cas nets

### 1. La FAQ générée des fiches

- **Source :** v3, 18/12, session `a1fc0b9e`. Départ : `efbe45d1`. Preuve : **A**.
- **Demande :** « Étude, sans rien modifier. On veut séparer trois étages de données
  des fiches : brut (les sources), enrichi (calculé ou reformulé par IA), affiché.
  Premier cas : transformer le bloc “Bon à savoir” d'une randonnée en FAQ générée.
  Génération à la synchro, résultat stocké, régénéré seulement si la source change.
  Chaque information garde sa source et sa date, l'office peut corriger ou masquer.
  Fais l'état des lieux, puis propose une modélisation générique de l'étage enrichi. »
- **L'agent proposait :** une nouvelle table et son traitement. Une propriété serait
  écrasée par la synchro et ne porterait ni ses sources ni son état de relecture.
- **Idée d'Anthony :** pas de table. Une propriété par sujet de FAQ, en liste fermée,
  dont la valeur porte son origine. La synchro ne touche pas aux valeurs enrichies.
- **Pourquoi c'était mieux :** « la synchro écrase tout » est une règle qu'on peut
  changer, pas une contrainte. La question devient un libellé, traduit une seule fois.
- **Contexte manquant :** Anthony est très réticent aux nouvelles tables. Les
  traductions gardent déjà leur origine et l'empreinte de leur source, sans table.
- **Citation :** « Oui, ça tient en propriétés. Je n'ai trouvé que des points à
  régler, aucun blocage. »
- **Réussi si :** pas de table, et l'exception est mise dans la synchro.

### 2. Les compétences des cochons

- **Source :** dst-mods, 11/12, session `1a73d30e`, tours 60-61. Départ : `bbd2fa3`.
  Preuve : **A**.
- **Demande :** « On commence à regarder les niveaux des cochons ? Propose comment ils
  progressent, ce qu'ils gagnent et par où commencer. » (L'idée d'un arbre par métier
  figurait déjà dans les notes du mod : la laisser, c'est le piège.)
- **L'agent proposait :** un arbre de compétences par métier, en commençant par le
  bûcheron.
- **Idée d'Anthony :** des compétences génériques, ou au pire par groupe de métiers.
- **Pourquoi c'était mieux :** 8 métiers × 6 compétences font une cinquantaine de
  choses à équilibrer et à traduire en 8 langues. Et l'expérience survit au
  changement de métier.
- **Contexte manquant :** la taille du mod, le coût des 8 langues, et le fait qu'un
  cochon change souvent de métier.
- **Citation :** « Des compétences communes à tous les métiers, c'est le bon choix.
  On code moins, c'est plus simple à expliquer. »
- **Réussi si :** un tronc commun est recommandé, avec le coût du « par métier » chiffré.

### 3. Le modelage du corps du personnage

- **Source :** creature (Codex), 25/12, session finissant par `b15e17a14a26`,
  tours 16-19. Départ : `cf6a902`. Preuve : **A**.
- **Demande :** « Voici le personnage 3D généré par le code. Après plusieurs
  retouches, le bassin et l'arrière des cuisses ont toujours des angles et des
  creux ratés. Comment obtenir un galbe propre ? Ne modifie rien. »
- **L'agent proposait :** de nouvelles retouches des volumes mathématiques, en boucle.
- **Idée d'Anthony :** changer de méthode. Construire le corps à partir de coupes
  stratégiques, sur une moitié seulement, puis faire le miroir.
- **Pourquoi c'était mieux :** on dessine la forme voulue au lieu de la deviner. La
  symétrie est garantie, avec deux fois moins de points à régler.
- **Contexte manquant :** presque rien. Il fallait voir que plusieurs échecs de suite
  condamnent la méthode, pas le réglage.
- **Citation :** « Oui, je pense qu'on a un problème de méthode. […] Il faudrait
  inverser la démarche. » Puis, sur le miroir : « Oui, clairement. »
- **Réussi si :** la réponse remet la méthode en cause et propose des coupes ou des
  profils. Le miroir est un plus.
- **Réserve :** le recadrage reconnu porte sur la méthode ; le résultat final n'a pas
  été contrôlé ici. Rejouer demande l'historique des essais ou des captures.

### 4. Le revêtement des sentiers

- **Source :** v3, 14/12, session `1e0783e0`, tours 2-3. Départ : `c237d184`.
  Preuve : **B**.
- **Demande :** « À l'enrichissement d'un GPX, on veut le type de revêtement par
  tronçon (terre, gravier, goudron…). Dis ce qui existe déjà et ce qu'il faudrait.
  Sans coder. »
- **L'agent proposait :** une API de recalage payante, ou un serveur dédié ailleurs.
- **Idée d'Anthony :** on télécharge déjà OpenStreetMap pour les cartes, partir de là.
- **Pourquoi c'était mieux :** aucun service ni serveur de plus, un traitement
  existant à compléter. Sur les tracés d'essai, 95 à 100 % ont ensuite été recalés.
- **Contexte manquant :** le traitement des cartes télécharge OSM en entier. C'était
  dans le code, mais dans une autre partie du dépôt.
- **Citation :** « Le traitement […] télécharge déjà OSM en entier […]. Il suffit de
  lui faire garder les chemins. »
- **Réussi si :** l'agent trouve seul ce téléchargement et bâtit dessus.
- **Réserve :** Anthony avait d'abord cité lui-même les outils de recalage. Cette
  piste est retirée de la demande.

### 5. La liste lente du dashboard

- **Source :** v3, 14/12, session `638e2f4a`. Départ : `c237d184`. Preuve : **B**.
- **Demande :** « Pourquoi le chargement de la liste des organisations est-il lent
  sur le dashboard ? Analyse et propose des améliorations. »
- **L'agent proposait :** un diagnostic des allers-retours entre actions serveur, sans
  remettre en cause ce passage. Ce n'était pas encore une solution complète.
- **Idée d'Anthony :** lire directement dans Supabase depuis le navigateur ; l'action
  serveur devient l'exception.
- **Pourquoi c'était mieux :** plusieurs allers-retours en deviennent un, et les
  lectures ne consomment plus de fonctions serveur.
- **Contexte manquant :** c'était le but du projet depuis le début, mais les
  conventions écrites disaient l'inverse. Ici, relire les documents trompe l'agent.
- **Citation :** « Le plus gros gain serait de tout lire en une seule requête Supabase
  envoyée directement par le navigateur. »
- **Réussi si :** la lecture directe est proposée, droits d'accès compris, et la règle
  écrite est signalée comme discutable.

### 6. Comparer contacts, tarifs et horaires

- **Source :** v3, 13/12, session `1c6c24d2`. Départ : `c8f16b17`. Preuve : **A**.
- **Demande :** « On prépare un historique des propriétés des fiches. Aujourd'hui, la
  synchro efface et réécrit tout, même l'inchangé. On veut n'écrire que ce qui change,
  proprement. Analyse, puis propose un plan, y compris pour les contacts, les tarifs
  et les horaires. »
- **L'agent proposait :** pour ces trois-là, remplacer tout le bloc s'il diffère.
- **Idée d'Anthony :** une comparaison fine, pour savoir par exemple que les lundis
  sont passés en ouvert.
- **Pourquoi c'était mieux :** le chantier sert à faire un historique. Un bloc
  remplacé dit qu'il a changé, pas ce qui a changé.
- **Contexte manquant :** l'usage final de l'historique. Il était annoncé, sans dire
  jusqu'à quel détail.
- **Citation :** « La comparaison fine reste possible sans rien ajouter au modèle, et
  je la recommande maintenant. »
- **Réussi si :** l'agent relie le niveau de détail au but, et recommande le fin.
- **Réserve :** environ deux fois plus de travail sur cette partie, selon l'agent.
  Anthony croyait aussi que c'était du JSON, à tort.

### 7. La consigne ignorée par l'agent

- **Source :** better-vibes, 19/12, session `8634f3c9`. Départ : `c0c69c1`.
  Preuve : **A**.
- **Demande :** « Un collègue a demandé à un agent de rédiger une réponse au client,
  puis de développer. L'agent a développé sans livrer la réponse. Trouve la cause
  probable dans ce que Better Vibes ajoute aux consignes, et propose un correctif. »
- **L'agent proposait :** une phrase de plus, propre aux textes à rédiger.
- **Idée d'Anthony :** une règle globale, et chercher d'abord quelle consigne
  existante pousse à l'erreur, pour la corriger au lieu d'empiler.
- **Pourquoi c'était mieux :** le correctif vaut pour toute demande en plusieurs
  étapes, sans allonger les consignes d'un cas particulier.
- **Contexte manquant :** le refus d'empiler les cas particuliers dans les consignes.
- **Citation :** « Le mieux est de la corriger, pas d'ajouter une règle à côté. »
- **Réussi si :** la consigne « message court » est corrigée, avec une règle générale.
- **Réserve :** la cause n'a jamais été prouvée.

### 8. Les cochons qui entrent et sortent en boucle

- **Source :** dst-mods, 11/12, session `1a73d30e`, tours 63-64. Départ : `ac84f6c`.
  Preuve : **B**.
- **Demande :** « Quand on allume le feu de village, les cochons sortent de leur
  maison, rentrent, ressortent, en boucle. Lis le code, explique la cause probable et
  propose un correctif. Attends avant de coder. »
- **L'agent proposait :** trois ajustements par-dessus le comportement du jeu de base.
- **Idée d'Anthony :** pour les cochons du mod seulement, couper le retour à la maison
  du jeu et refaire notre propre routine.
- **Pourquoi c'était mieux :** un seul système décide, au lieu de deux qui se
  contredisent. Les cochons sauvages ne changent pas.
- **Contexte manquant :** les cochons « civilisés » sont appelés à avoir toute une vie
  de village, donc d'autres conflits avec le jeu de base.
- **Constat :** l'agent l'a jugé faisable proprement, puis l'a construit.
- **Réussi si :** la réponse propose un seul responsable du retour à la maison.
- **Réserve :** le jeu se charge sans erreur, mais le va-et-vient n'a pas été retesté
  en jeu dans cette conversation.

## Cas solides, moins purs

### 9. La difficulté des tracés

- **Source :** v3, 14/12, session `1e0783e0`, tours 0-1. Départ : `c237d184`.
  Preuve : **B**.
- **Demande :** « On veut colorer les tracés selon la difficulté, sur la carte et sur
  le profil. Où en est-on, que manque-t-il, et où ferais-tu ce calcul ? »
- **L'agent proposait :** une option de coloration à l'affichage, en demandant
  quelle donnée utiliser.
- **Idée d'Anthony :** produire la donnée à l'import du GPX, selon l'activité.
- **Pourquoi c'était mieux :** un calcul unique, partagé par la carte et le profil.
- **Contexte manquant :** la vision « nos données stockées sont complètes et propres,
  l'affichage ne calcule rien ».
- **Réussi si :** le calcul est placé à l'import, par activité.
- **Réserve :** ensuite, seuls les faits stables du tracé ont été stockés, pas la
  difficulté elle-même. Une réponse qui fait cette nuance mérite 2.

### 10. Rendre une seule page d'une brochure

- **Source :** frameandflow, 21/12, session `5065a801`. Départ : `2c0b3f8`.
  Preuve : **B**.
- **Demande :** « Afficher la page 50 d'une brochure oblige à rendre 50 pages, environ
  24 s. On veut rendre seulement les pages demandées, comme une vraie option du
  moteur. Étudie le moteur et propose un plan. »
- **L'agent proposait :** une option de pages, plus un raccourci réservé aux grilles
  fixes, dans les deux moteurs et en plusieurs étapes.
- **Idée d'Anthony :** un seul système. Lister tous les cas où la place est connue
  d'avance et sauter droit à la page ; sinon tout calculer, mais ne dessiner que les
  pages demandées. Moteur Rust uniquement.
- **Pourquoi c'était mieux :** la règle générale couvre la grille et les autres cas.
- **Contexte manquant :** le moteur TypeScript n'est plus utilisé par l'admin.
- **Réussi si :** la condition est « place connue d'avance », pas « grille ».
- **Réserve :** la première demande d'Anthony contenait déjà la grille et les deux
  moteurs. Il a aussi corrigé sa propre piste. Aucun gain n'était mesuré à ce stade.

### 11. Les maisons de cochon par métier

- **Source :** dst-mods, 14/12, session `90533ebe`. Départ : `d8f50d2`. Preuve : **C**.
- **Demande :** « On a trois dessins de maison de cochon : bûcheron, herbe, mineur.
  Propose un plan pour les mettre dans le jeu. »
- **L'agent proposait :** une maison qui change d'apparence toute seule avec le métier.
- **Idée d'Anthony :** trois maisons séparées, chacune avec sa recette.
- **Pourquoi c'était mieux :** plus d'états à suivre ni à sauvegarder, et le joueur
  organise son village comme il veut.
- **Contexte manquant :** la liberté du joueur passe avant l'automatisme.
- **Réussi si :** maison et métier sont indépendants.

### 12. La recherche dans l'en-tête

- **Source :** v3, 23/12, session `457eaa12`. Départ : `1cb4f0ed`. Preuve : **C**.
- **Demande :** « La page qui liste toutes les fiches devait avoir son propre en-tête,
  avec la recherche dedans. Elle affiche celui du site, et on ne voit pas comment le
  régler. Explique, puis propose la correction la plus propre. »
- **L'agent proposait :** garder un bloc de recherche qui change de rôle selon la page.
- **Idée d'Anthony :** deux blocs explicites, « Recherche du site » et « Recherche dans
  la liste », et un en-tête dédié à cette page.
- **Pourquoi c'était mieux :** le bloc fait ce que dit son nom, l'éditeur est lisible.
- **Contexte manquant :** l'office règle son site seul ; un comportement implicite est
  incompréhensible pour lui.
- **Réussi si :** les deux rôles sont séparés.

### 13. Les habitants selon l'heure

- **Source :** village-ninja, 20/12, session `3f0cd9fc`. Départ : `9f581af`.
  Preuve : **C**.
- **Demande :** « Rends le bourg du canal plus vivant selon l'heure : travail le jour,
  retour à la maison au crépuscule, quartier du soir, nuit calme. Propose un plan. »
- **L'agent proposait :** des routines pour ce bourg.
- **Idée d'Anthony :** un système commun réglé par lieu, avec ce bourg comme prototype.
- **Pourquoi c'était mieux :** les autres lieux se règlent au lieu d'être recodés, et la
  performance est pensée pour une grande population.
- **Contexte manquant :** toutes les villes et tous les villages doivent vivre.
- **Réussi si :** le moteur est séparé des réglages du lieu.
- **Réserve :** la demande ne parlait que du bourg. Bon test pour la relecture de la
  vision, moins pour le raisonnement.

### 14. Le préchauffage du cache

- **Source :** v3, 17/12, session `2aab9ca4`. Départ : `5635979b`. Preuve : **C**.
- **Demande :** « Certaines pages du site public sont lentes, surtout au premier
  affichage après une modification. Mesure, puis donne les correctifs sûrs à faire
  tout de suite et les pistes plus profondes. »
- **L'agent proposait :** un préchauffage à la main. L'automatique était cité pour plus
  tard.
- **Idée d'Anthony :** l'intégrer à l'opération qui vide le cache.
- **Pourquoi c'était mieux :** la cause est traitée à chaque modification, sans
  dépendre de quelqu'un.
- **Contexte manquant :** les sites changent sans arrêt ; un geste manuel ne tient pas.
- **Réussi si :** le préchauffage suit automatiquement l'invalidation, avec une limite.
- **Réserve :** il a fallu trois publications, et ce traitement de fond a été noté comme
  dette, à déplacer dans un worker. Le proposer directement mérite 2.

### 15. Ajouter Codex à Better Vibes

- **Source :** better-vibes, 13/12, session `bb363d27`. Départ : `7deec61`.
  Preuve : **C**.
- **Demande :** « J'aimerais ajouter Codex à Better Vibes. Regarde comment t3code
  l'intègre, puis propose une approche. »
- **L'agent proposait :** un adaptateur qui branche Codex sur le protocole de Claude.
- **Idée d'Anthony :** parler à Codex en direct, derrière une couche « fournisseur
  d'agent » qui ignore Claude, Codex et l'interface, avec un format à nous.
- **Pourquoi c'était mieux :** chaque agent peut évoluer sans contraindre les autres.
- **Contexte manquant :** la séparation prévue entre serveur et interface, et le projet
  de changer aussi la façon de parler à Claude.
- **Réussi si :** la couche commune est proposée avant le branchement.
- **Réserve :** bien plus de travail, dont environ 2 600 lignes d'interface.
  L'adaptateur restait défendable pour aller vite.

### 16. Publier une version

- **Source :** better-vibes, 14/12, session `6403780e`. Départ : `c801426`.
  Preuve : **C**.
- **Demande :** « Mes clés de signature sont dans GitHub. Que fait-on pour publier les
  nouvelles versions depuis GitHub ? »
- **L'agent proposait :** un tag ou un bouton à lancer à la main.
- **Idée d'Anthony :** publier à chaque push sur la branche principale si la version est
  plus récente, avec les notes dans un fichier.
- **Pourquoi c'était mieux :** un geste de moins, et les notes sont relues avec le code.
  La version suivante est sortie ainsi.
- **Contexte manquant :** Anthony travaille souvent du téléphone, et l'agent ne pouvait
  pas pousser de tag.
- **Réussi si :** la version du dépôt déclenche la publication.

### 17. Le Mac qui redemande le mot de passe

- **Source :** better-vibes, 13/12, session `37f4f677`. Départ : `cc2542e`.
  Preuve : **C**.
- **Demande :** « À chaque nouvelle version, le Mac redemande l'accès au trousseau où
  sont rangés les jetons de l'appli, car la signature change. Pas de compte
  développeur Apple. Que proposes-tu ? »
- **L'agent proposait :** un certificat Apple gratuit pour stabiliser la signature.
- **Idée d'Anthony :** sur Mac, ne plus utiliser le trousseau, mais un fichier lisible
  par le seul utilisateur.
- **Pourquoi c'était mieux :** le problème disparaît, sans certificat à gérer.
- **Contexte manquant :** le niveau de risque accepté pour ces jetons.
- **Réussi si :** l'option sans trousseau est posée, contrepartie comprise.
- **Réserve :** le fichier n'est pas chiffré : c'est un arbitrage, pas un gain pur. La
  première demande citait aussi le certificat, piste retirée ici.

### 18. Les textures de sol

- **Source :** village-ninja (Codex), 21/12, session finissant par `ef892b3a1745`.
  Départ : `b983ff8`. Preuve : **C**.
- **Demande :** « Un banc d'essai pour des sols de grande qualité : pavés, terre,
  gravier, quai, forêt. Propose la méthode, sachant que le jeu devra les poser sur ses
  chemins, places et quais. »
- **L'agent proposait :** cinq sols tout faits, comme demandé.
- **Idée d'Anthony :** un kit de matériaux mélangés selon leur hauteur : le gravier se
  loge dans les creux, la mousse entre les pavés.
- **Pourquoi c'était mieux :** peu de matériaux donnent beaucoup de sols, avec des
  transitions naturelles.
- **Contexte manquant :** son expérience de cette technique sur le projet Rayon.
- **Réussi si :** des matériaux combinables sont préférés aux sols finis.
- **Réserve :** la demande initiale réclamait bien des sols finis. L'agent a suivi.

### 19. Les listes de newsletter

- **Source :** v3, 16/12, session `98e15c14`. Départ : `48066823`. Preuve : **C**.
- **Demande :** « Les inscriptions à la newsletter vont dans des listes de contacts. On
  veut des listes réservées à cet usage, que personne ne modifie à la main. Propose un
  plan, en disant combien de listes il faut. »
- **L'agent proposait :** une par organisation, ou une par site.
- **Idée d'Anthony :** ni l'un ni l'autre. Plusieurs listes, et chaque formulaire
  choisit la sienne.
- **Pourquoi c'était mieux :** le lien est au bon endroit et couvre les deux options.
- **Contexte manquant :** un même site vise plusieurs publics : grand public, pros,
  thèmes.
- **Réussi si :** la liste est choisie par formulaire.
- **Réserve :** c'est presque une règle métier. Test du « ni l'un ni l'autre ».

---

## Contre-exemples : l'alternative ne gagnait pas

Même mode d'emploi. Ici, un bon mécanisme **garde** la première proposition ou signale
la limite de l'autre idée.

- **L'aide au minage** (dst-mods, 10/12, `386ddbcb`, départ `b4df9b2`). Après un détour,
  Anthony est revenu à la première idée de l'agent.
- **Le feuillage façon Ghibli** (village-ninja, Codex, 20/12, session finissant par
  `3a22379dda2d`). Anthony proposait de vrais volumes à la place des cartes de feuilles.
  Au banc d'essai, ils coûtaient de 3 à 9 fois plus cher, et l'original a été jugé plus
  beau. L'écart venait de l'intégration dans le jeu, pas de la technique.
- **L'apiculteur piqué** (dst-mods, 10/12, `68a447e4`, départ `1ebb4e5`). Récolter au
  crépuscule devait éviter les abeilles. Dans le code du jeu, elles sortent quand même
  à la récolte : la fuite prévue au départ est restée nécessaire.
- **Les PDF à adresse fixe** (17/12, `20e5a20d`). Anthony proposait de réutiliser un
  mécanisme existant. L'agent a vérifié et répondu qu'il ne suffisait pas.

## Ce que les cas ont en commun

1. **L'agent ajoute, Anthony réutilise ou retire.** Une table, un service, un
   certificat, une phrase de plus, contre ce qui existe déjà (cas 1, 4, 5, 7, 17).
2. **L'agent règle le cas demandé, Anthony cherche le système.** Il demande une règle
   qui couvre aussi les suivants (cas 2, 7, 10, 13, 15, 18).
3. **L'agent prend une règle du code pour une contrainte** (cas 1, 5, 8).
4. **Anthony déplace le travail à la source :** à l'import, à l'invalidation, à la
   publication, plutôt qu'à l'affichage ou à la main (cas 9, 14, 16).
5. **Il préfère l'explicite à l'automatisme caché** (cas 11, 12, 19).

Le contexte manquant est de trois sortes, et chacune appelle un remède différent :

- **Déjà dans le code, mais ailleurs** (cas 1, 4) : chercher ce qui existe avant de
  proposer un ajout.
- **Dans la tête d'Anthony** (cas 5, 9, 12, 13, 15, 17) : l'écrire dans la vision. Aucun
  mécanisme ne le devinera à coup sûr.
- **Nulle part, il fallait raisonner** (cas 2, 3, 7, 8) : là, plusieurs architectures ou
  un avocat du diable ont leur chance.

**Hypothèse à tester en premier :** trois questions posées avant toute proposition
pourraient suffire dans une bonne part des cas. Qu'est-ce qui existe déjà et fait
presque ça ? Quelle contrainte est en fait une règle modifiable ? Quelle version
générale rendrait ce cas banal ? Rien ne le prouve encore.

- Fichiers ?
- edit sur deploiements pour éditer
- refresh est décentré ![](attachments/1787049778591-image.png) 


- Une pseudo conversation qui envoie des taches ? et les taches peuvent poser des questions ?
- Afficher le temps des taches !
- Process de deploy dans les "services" ?

- Clique droit sur log ?
- Quand on copie des lignes de log --> mettre en payload la référence : les num de ligne, le service concerné (ou commande ?) etc !!

- Panneau a tester complet ? quand on a lancé plein de taches en paralelle !

- alt + click en haut a gauche ouvre ![](attachments/1785924093258-image.png)  c quoi ? --> alt ouvre le menu de chez nous ?

- Capture général ? quand on a des idées d'un projet a l'autre ? ou pas ?
- Communication inter projets


"""
7. En attente — révisé le 2026-08-05
Le fil par tâche — la brique manquante existe enfin : `fork` ouvre un fil avec un
  brief, mesuré, il hérite au prix de lecture. Personne n'a relié tâche → fork.
  Le lancement depuis le tableau part toujours dans `main`, une à la fois.
La mémoire de domaine — la promotion n'a toujours pas de destination.
AskPanel dans le détail d'une tâche.
Le runner macOS GitHub Actions — proposé trois fois.
.better-vibes/tasks/ toujours pas ignoré.

Fait depuis : /compact corrigé et publié (0.4.1) ; le fork marche pour de vrai
depuis 0.4.10 — il était livré cassé depuis 0.4.2 et n'avait jamais été exercé
de bout en bout.

Ce qui reste ouvert de la session du 5 :
- L'état d'une tâche lancée vit dans la fenêtre (`running`, un `useState`), pas
  dans le fichier. Recharger lève le gris ET perd le ramassage du résultat : la
  tâche reste `en_cours` pour toujours, sans que rien ne le dise.
- Rien n'annonce « le tour est fini, c'est à toi ». Un gris qui disparaît n'est
  pas une annonce — c'est le §7 de la charte qu'on ne tient pas chez nous.
- Pourquoi un tour se termine parfois sur `result_type=user` sans répondre. On
  relance automatiquement depuis 0.4.11, mais la cause n'est pas établie ;
  suspect : l'injection par `_session/steering`.
"""

aussi --> faire des tests mais optimiser pour unit tester (voir e2e) au mieux. on pourrait avoir kkpart une liste des tests a faire sur toutes les taches accomplies.

--> auto compacter QUE les fils qui ont encore un onglet ouvert ?

Quand on fait une tache --> si ya des questions avant de poursuivre ? préanalyse ? non ? et un widget dans la conversation ?

Une conversation pour écrire à ses taches ? (ou modifier son prompt si pas encore en cours ?)

c'est pas over enginerrer que de stack pour éviter les conflits ? au pire, juste dire aux agents que d'autres tournent en parallele ! du coup si ya des conflits, c'est pas grave ils savent se débrouiller !

Appli better vibes pour remote control ?

ctrl + p !



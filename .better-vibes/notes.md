

- Rechercher dans les conversations
- Faire des groupes de conversations



------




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



"""
Ce qui reste ouvert de la session du 10 — le tour sans fin
Le plafond de trente minutes par tour est parti : on abandonne maintenant sur
  trente minutes de silence (`MUTE`, `acp.rs`), et une attente `run_start` compte
  comme signe de vie puisque la sortie d'une commande ne passe pas par le tuyau
  ACP.
- Si l'abandon tombe quand même, la réponse tardive est toujours jetée : le
  lecteur ne trouve plus d'attente pour cet identifiant, et aucun `turn-end`
  n'arrive jamais pour ce tour. Le fil reste sur « prêt » pour de bon. Il
  faudrait émettre la fin à l'arrivée de la réponse, même sans personne qui
  l'attende.
- `reclaim` lit « occupé » dans `pending`. Après un abandon, un agent qui
  travaille encore n'y figure plus : il redevient candidat au recyclage, et à
  l'étroit il peut être fermé en pleine course.
- Non vérifié : si l'adaptateur ou le moteur imposent, de leur côté, une durée
  maximale de tour. Si oui, c'est elle qu'il faudrait recopier plutôt que de
  choisir un chiffre — l'ancien trente minutes était arrivé avec le fichier au
  premier commit, sans un mot pour le justifier.
"""


"""
Le gel de la fenêtre — la cause, session du 14 septembre
Trois des quatre vidages écrits par `watch` ont la même pile, et elle nomme la
cause : le fil de l'interface attend `tao::platform_impl::platform::keyboard::
KEY_EVENT_BUILDERS`, un `parking_lot::Mutex` que **lui-même** tient déjà.

Le chemin : tao prend ce verrou global pour tout message clavier, puis appelle
`process_message`, qui appelle `PeekMessageW`. `PeekMessageW` délivre les
messages *envoyés* en attente — ici depuis `msctf` / `textinputframework`, par
COM — et la fenêtre est rappelée d'un cran plus bas, sur le même fil. Le verrou
n'est pas réentrant : l'attente ne finit jamais. Il faut tuer l'application.

Réparé en amont : `tao` 0.36 a supprimé le global, le constructeur d'événement
clavier vit maintenant dans les données de la fenêtre, sans verrou. Mais
`tauri-runtime-wry` 2.11.4 demande toujours `tao ^0.35` — la correction n'est
pas atteignable par une montée de version. Il faudrait un fork de tao 0.35.3
avec un `try_lock` à la place du `lock`, et un `[patch.crates-io]`. Décision non
prise.

Le quatrième vidage (12 sept, 21:03) est un autre animal : bloqué dans
`win32u`, dans la boucle d'événements, et il s'est **débloqué** au bout de
1551 s. Rien ne dit encore de quoi.

Pour relire tout ça : `node scripts/lire-gel.mjs`.
"""


"""
Déclarer un service — ce qui manque, session du 15 septembre
Le panneau relit maintenant `services.json` à chaque tour (2,5 s), donc un
service ajouté par l'agent finit par apparaître. Mais l'agent n'a aucun outil
pour le déclarer : `services_list`, `service_start/stop/restart/logs`, et c'est
tout. Il écrit le fichier à la main — sans validation, sans identifiant garanti
unique, et sans que personne prévienne l'interface.

Ce qu'il faudrait : un `service_add` côté Rust, qui écrive et émette un
`services://changed` comme `tasks.rs` le fait déjà pour `tasks://changed`.
L'apparition serait immédiate, et la déclaration passerait par un chemin qui
peut refuser. Non fait.
"""


"""
Le compactage automatique sur un cache mort — session du 20 septembre
La règle du silence n'avait qu'un bord. « Au moins cinquante minutes sans
parler » restait vrai six heures plus tard, alors que le cache de prompt est
mort au bout d'une heure : passé ce délai, compacter relit le fil entier au prix
plein pour produire un résumé que personne n'a demandé. Trois conversations de
335 000 à 895 000 jetons y sont passées, à 2 h du matin, après qu'un Mac en
veille s'est réveillé seul pour sa maintenance.

La décision vit maintenant dans `src/lib/compactRule.ts`, avec ses deux bords,
et `scripts/try-compactrule.ts` tient les cas — dont la moitié sont des cas où
il ne faut rien faire. `COLD_TTL` y est écrit une seule fois : il l'était trois
fois, et le panneau des fils affichait « froid » pendant que le balayage
compactait les mêmes fils.

La taille, elle, ne regarde toujours pas l'heure : un fil trop gros sera réécrit
au prochain message de toute façon, le couper ne fait qu'avancer une dépense due.

Le cas de la réouverture, trouvé en vérifiant : l'horodatage du dernier tour est
relu depuis le stockage local (`usage:<clé>`), donc il vaut hier et non zéro. Dès
que le moteur d'un fil repasse à « prêt », l'ancienne règle voyait un silence
d'un jour et coupait dans la minute. C'est le bord du haut qui l'arrête.

Non vérifié : rien de tout ça n'a été observé dans l'application, seulement lu
dans le code et exercé par le banc.

`compactIdle` a été retiré de `.better-vibes/settings.json` pendant la session :
la règle de silence est éteinte sur ce projet. À rallumer par les réglages.

Lié, toujours ouvert : la note « auto compacter QUE les fils qui ont encore un
onglet ouvert ». C'est déjà à peu près le cas sans l'avoir décidé — le balayage
exige un moteur vivant, et un moteur ne démarre que sur un fil affiché.
"""


"""
Le gel de la fenêtre — la décision prise, session du 21 septembre
Huitième vidage à 14h37, et le premier qu'on ait pu lire depuis le 14 : même
pile que les trois de l'époque. `tao` tient `KEY_EVENT_BUILDERS`, appelle
`process_message` → `PeekMessageW`, `msctf` / `textinputframework` renvoient un
message, la fenêtre est rappelée sur le même fil et redemande le verrou.
L'interface n'a plus répondu de 14:35:37 à 15:04 — c'est l'humain qui a tué le
processus, le `vigil` le dit au redémarrage.

La montée de version est toujours hors d'atteinte : `tauri-runtime-wry` en est
resté à 2.11.4 (30 juin) et demande `tao ^0.35` ; la seule suite publiée est une
3.0.0-alpha. Vérifié sur crates.io ce jour.

Le fork est donc fait : `patches/tao-0.35.3/`, copie de la caisse d'enregistrement,
branchée par `[patch.crates-io]` dans `src-tauri/Cargo.toml`. **Une seule ligne
change** — `event_loop.rs`, le verrou se prend en `try_lock`, et un verrou déjà
pris veut dire « pris par nous un cran plus haut » : on abandonne la frappe
réentrante plutôt que de l'attendre. Le pourquoi est écrit au-dessus de la ligne,
avec la consigne de jeter le tout dès que tao 0.36 devient atteignable.

Ce que ça coûte : une frappe perdue quand l'IME se réveille au milieu d'une
autre, et une copie de tao à reporter à chaque montée de Tauri.

Non vérifié, et ça compte : `cargo build --release` passe, mais le gel est
sporadique — personne n'a vu la correction empêcher un gel. On ne le saura qu'en
ne voyant plus rien pendant plusieurs semaines.

Rien n'est publié. Le poste tourne toujours sur l'exécutable installé, qui n'a
pas le correctif.

Au passage : le bug est dans `platform_impl/windows/`. Un poste macOS ne peut pas
l'avoir.
"""

À terme : nettoyer proprement les images envoyées dans Supabase Storage pour l'app mobile (purge des images anciennes ou des conversations supprimées), pour ne pas accumuler.

_— depuis le téléphone_

Perf : les fenêtres/viewers de Better Vibes consomment environ 2 Go de RAM chacun (constaté le 03/12 avec ~13 conversations actives). Pas normal pour une interface texte : vérifier fuite mémoire, historiques complets gardés en mémoire, rendu de longues conversations (virtualisation de la liste), images, etc.

_— depuis le téléphone_

Idée à rediscuter : formaliser les « listes de la nuit » dans Better Vibes. Une liste de chantiers par projet, alimentée dans la journée (y compris à la voix), lancée le soir en boucle automatique, avec cases à cocher au fil du travail et un résumé le matin (fait, captures, chiffres, ce qui a bloqué). Modèle actuel : docs/chantiers-nuit.md dans rayon.

_— depuis le téléphone_

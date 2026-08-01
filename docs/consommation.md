# Consommation

Ce que l'outil dépense, et comment on le sait.

Écran : menu en haut à gauche → **Consommation**. Code : `src-tauri/src/usage.rs`,
`src-tauri/src/plan.rs`, `src/components/Consumption.tsx`.

La modale porte **deux choses de nature différente**, séparées par un trait, et
les confondre serait la pire lecture possible :

- en haut, **ce qu'il reste du forfait Claude** — le compte entier, tous projets
  et terminal compris, demandé au réseau (§9) ;
- en dessous, **ce que ce projet a coûté** — un fait local, lu sur le disque,
  définitif (§2 à §8).

---

## 1. Pourquoi cet écran a le droit d'exister

La charte §4 interdit de mesurer l'activité — « messages envoyés, tâches
lancées, agents occupés » — parce qu'un outil qui félicite d'avoir beaucoup
lancé entraîne à lancer beaucoup. La règle qui rend cet écran légitime tient en
une ligne, et il faut la tenir strictement :

> **On mesure la machine, jamais la personne.**

Des tokens et des dollars sont des propriétés de l'**outil**, pas des
performances de quelqu'un. Et le §9 réclame déjà explicitement de mesurer
plutôt que de supposer. La frontière opérationnelle :

- **autorisé** — ce qui a été *consommé* : tokens, cache, coût, part par
  provenance ;
- **interdit** — ce qui a été *produit* : un total par jour, une série, une
  comparaison d'une semaine à l'autre, un « tu as fait mieux que la dernière
  fois ». Un chiffre qui monte redevient un score.

Corollaire de forme : **le coût ne s'affiche nulle part ailleurs.** Pas de
compteur dans la barre de titre, pas de badge, pas de notification. On y va
quand on veut savoir, jamais parce que ça nous interpelle.

### Le quota est une exception, et voici pourquoi

Le quota du forfait (§9) est affiché **en permanence**, dans le panneau latéral
sous les notes. Ce n'est pas un accroc à la règle du dessus, c'est qu'il ne
relève pas de la même catégorie :

> **Le coût est une mesure. Le quota est une situation.**

Le coût dit ce qu'on a *dépensé* — un cumul qui monte, donc un score en
puissance. Le quota dit ce qu'il *reste avant de ne plus pouvoir travailler* :
un état du monde, exactement comme « l'API est arrêtée » ou « le port 3000 est
pris », et la charte §3 place ces faits-là sous les yeux. La question à laquelle
il répond — *est-ce que je peux continuer ?* — se pose en travaillant, pas
après coup.

Le test qui sépare les deux : **on ne gagne rien à faire baisser un quota.** On
ne l'optimise pas, on s'y cogne. Un chiffre qu'on ne peut pas chercher à battre
n'est pas un score.

Les garde-fous qui vont avec, et qui font que ça reste tenable :

- **aucune couleur tant que le service ne le dit pas.** L'alerte vient de
  `severity`, jamais d'un seuil qu'on aurait inventé ;
- **rien ne s'affiche s'il n'y a rien de sûr à dire.** Pas de cadre vide, pas
  de message d'échec en permanence — le panneau disparaît, l'explication est
  dans la modale pour qui va la chercher ;
- **aucun sondage.** Pas de minuterie : on relit quand quelqu'un regarde, avec
  un cache d'une minute. Un panneau qui s'agite tous les jours apprend à être
  ignoré (§3).

**Connu, à améliorer : la relecture est manuelle.** Rien ne se rafraîchit tout
seul — ouvrir la fenêtre, changer de mode, ouvrir la modale, ou le bouton du
panneau. Une fenêtre laissée ouverte trois heures affiche donc la valeur d'il y
a trois heures, pendant que les agents consomment. C'est la limite la plus
gênante du panneau, puisqu'il est affiché en permanence.

Le remède ne sera **pas** une minuterie — *le moment ne se déduit pas de
l'horloge* (§4). Deux déclencheurs suffisent, et les deux existent déjà :

- **la fin d'un tour d'agent** (`acp.onTurnEnd`) — le seul instant où le quota
  a réellement bougé ;
- **le retour du focus sur la fenêtre** — le seuil de reprise, celui où la
  valeur affichée risque le plus d'être périmée.

Le cache d'une minute reste utile derrière : il absorbe une rafale de tours.

*Ce paragraphe est proposé pour amendement de la charte §4 ; il n'y est pas
encore intégré.*

---

## 2. Les quatre provenances

Un token n'a pas le même sens selon qui l'a demandé. Et la distinction ne se lit
pas au même endroit pour chacune — c'est le piège central de ce module.

| provenance | ce que c'est | où ça se décide |
|---|---|---|
| `terminal` | Claude Code en ligne de commande, hors de cet outil | `entrypoint` de la **ligne** |
| `conversation` | une colonne — un échange, quelqu'un est en face | `entrypoint` + registre des sessions |
| `exécution` | le fil `MAIN` : résolution de tâche, séance, question posée sur un log. Personne n'y répond, on n'y revient pas | idem, entrée `kind: work` |
| `outil` | les agents jetables — découpe, titrage, analyse de services, regroupement de commits, résolution de captures | **notre registre à nous** (§4) |

La ligne de partage que demandait l'usage réel : **`conversation` d'un côté,
tout le reste du travail de fond de l'autre.** `exécution` et `outil` sont deux
fonds de nature différente — l'un est du travail qu'on a demandé, l'autre est ce
que l'outil consomme pour se tenir debout.

---

## 3. La provenance se lit ligne par ligne, jamais fichier par fichier

**C'est le bug qu'on a payé, et il coûtait mille dollars de faux.**

Un fil adopté depuis le sélecteur de reprise (`acp_adopt`) continue un fichier de
session existant. Le fichier contient donc les deux : trois mille réponses tapées
au terminal, puis les nôtres à la suite. Mesuré sur ce dépôt :

```
en attribuant le fichier à son propriétaire actuel
   conversation        3 448 réponses    1 030,58 $     ← faux
   hors better-vibes     168 réponses       36,54 $

en attribuant chaque ligne à son entrypoint
   terminal            3 596 réponses    1 053,64 $
   conversation           20 réponses       13,49 $     ← vrai
```

Le registre des sessions dit à quoi sert **notre part** d'un fil ; il ne dit rien
de ce qui s'y trouvait avant nous.

---

## 4. Les agents jetables effacent leur trace — on récolte avant

`acp::oneshot` lance un agent, pose une question, tue le processus, **puis
supprime le fichier de session**. C'est délibéré : une analyse ponctuelle n'a
rien à faire dans la liste de ce qu'on propose de reprendre.

Conséquence non voulue : leur coût était **définitivement invisible**. On
supprimait la preuve. Or ce sont exactement les dépenses que personne ne voit
passer, puisqu'elles n'ont pas d'interlocuteur.

`oneshot` prend donc un `label` — le seul renseignement que l'appelant possède et
qu'on ne peut pas deviner — et relève la consommation juste avant d'effacer, dans
`.better-vibes/usage.jsonl`. Un fichier du dépôt, comme le reste de l'état de
travail (§6), en ajout seul, une ligne par modèle et par agent :

```json
{"at":"…","label":"découpe","model":"claude-sonnet-5","messages":3,
 "input":12,"write_5m":0,"write_1h":39346,"read":0,"output":415}
```

Étiquettes en place : `découpe` (tasks.rs), `captures` (tasks.rs), `titre`
(conversations.rs), `services` (services.rs), `commits` (git.rs).

> **En ajoutant un appel à `oneshot`, donne-lui son étiquette.** Sans elle la
> dépense existe, part au comptant, et personne ne saura jamais d'où elle vient.

---

## 5. Les tarifs

Table en dur dans `usage.rs` (`price_of`), en dollars par million de tokens.
C'est une dette assumée : les prix changent sans nous prévenir. On la paie plutôt
que d'afficher des tokens bruts, parce que *« faire mieux avec moins cher »* est
la thèse du projet et qu'une thèse ne se vérifie pas dans une unité qu'on ne
paie pas.

| famille | entrée | sortie |
|---|---|---|
| `claude-fable-*`, `claude-mythos-*` | 10 | 50 |
| `claude-opus-*` | 5 | 25 |
| `claude-sonnet-*` | 3 | 15 |
| `claude-haiku-*` | 1 | 5 |

Le cache se facture en multiple du tarif d'**entrée** du modèle :

| | multiplicateur |
|---|---|
| lecture | ×0,1 |
| écriture, cache 5 min | ×1,25 |
| écriture, cache 1 h | ×2 |

Les deux durées sont distinguées quand le fichier les donne
(`usage.cache_creation.ephemeral_{5m,1h}_input_tokens`), sinon le total part au
tarif court — sous-estimer une dépense vaut mieux que l'inventer.

**Un modèle absent de la table est compté et nommé, jamais estimé au tarif du
voisin** : un chiffre faux coûte plus cher qu'un chiffre manquant, parce qu'on ne
sait pas qu'il est faux. L'écran le signale par une astérisque et une ligne.

Le calcul se fait **par modèle avant d'être sommé**. Additionner les tokens de
plusieurs modèles puis appliquer un tarif donnerait un prix moyen qui n'est celui
de personne.

---

## 6. Le chiffre qui porte la thèse

Le coût seul ne dit rien. À côté, l'écran affiche **ce que les mêmes tokens
auraient coûté sans cache** — tout en entrée fraîche. C'est le seul nombre qui
dise ce que le cache rapporte, et c'est pour lui que l'écran existe.

Sur ce dépôt, au 1ᵉʳ août 2026 : 1 045 $ réels contre 7 773 $ sans cache, soit
**86,6 % évités**, avec 98,8 % de l'entrée servie depuis le cache.

---

## 7. Lecture incrémentale

Les fichiers de session ne grandissent que par la fin. On garde en mémoire, par
fichier, l'octet où l'on s'était arrêté et le cumul déjà calculé ; une réouverture
ne relit donc pas les vingt-huit mégaoctets déjà comptés.

Deux règles qui vont avec :

- **on ne consomme que des lignes entières.** Le fichier est peut-être en cours
  d'écriture ; ce qu'on laisse derrière sera relu au passage suivant ;
- **un fichier plus court qu'à la dernière lecture n'est plus le même** — on
  repart de zéro plutôt que d'additionner deux vies différentes.

La commande est `async` et le parcours dans `spawn_blocking` : une commande
synchrone tourne sur le fil principal, qui est la boucle d'événements de la
fenêtre (charte §10).

---

## 8. Ce qui n'est pas mesuré

À dire, parce qu'un tableau de bord muet sur ses angles morts se lit comme
exhaustif :

- **les agents jetables d'avant cette version.** Leurs fichiers sont supprimés,
  sans retour possible. Le registre commence le jour où il a été écrit ;
- **le coût de développement de better-vibes lui-même** est compté comme
  `terminal` — c'est du Claude Code en ligne de commande sur ce dépôt. Ce n'est
  pas ce que l'outil coûte à faire tourner, c'est ce qu'il a coûté à écrire ;
- **les sous-agents** sont bien dans les totaux (leurs lignes sont dans le même
  fichier), simplement recomptés à part pour information ;
- **aucune dimension temporelle.** Ni par jour, ni par semaine, ni de tendance —
  c'est un refus, pas un manque : voir §1.

---

## 9. Le forfait Claude

`src-tauri/src/plan.rs`. Ce que Claude Code affiche sous `/usage` : jauge de
session, jauges hebdomadaires, palier du forfait.

**Ça ne se calcule pas, ça se demande.** Rien de tout ça n'est sur le disque —
seuls `subscriptionType` et `rateLimitTier` le sont, dans
`~/.claude/.credentials.json`, d'où le « Max (20x) » qui s'affiche même quand le
reste échoue. Les pourcentages viennent de :

```
GET https://api.anthropic.com/api/oauth/usage
    Authorization: Bearer <claudeAiOauth.accessToken>
    anthropic-beta: oauth-2025-04-20
```

C'est exactement l'appel que fait Claude Code, sur le compte de l'utilisateur,
depuis sa machine. On lit son jeton dans le stockage de Claude Code ; rien ne
part ailleurs, rien n'est journalisé.

**On ne rafraîchit jamais le jeton.** Le jeton de rafraîchissement est pourtant
là, à côté. S'en servir voudrait dire réécrire les identifiants de Claude Code,
et la règle du dépôt est sans exception : *on lit son stockage, on n'y écrit
jamais*. Périmé, on le dit — « relance Claude Code » — et ça repart.

**L'adresse n'est pas publiée**, donc elle peut changer sans prévenir. D'où la
règle qui gouverne tout ce fichier :

> **En cas de doute, on n'affiche rien, et on dit pourquoi.**

Un quota faux est pire qu'un quota absent : il répond « oui » à *est-ce que je
peux continuer à travailler ?*. Chaque échec possible — pas de compte, jeton
périmé, Anthropic injoignable, réponse d'une forme inattendue — rend un message
à sa place, jamais un zéro ni une jauge vide.

Deux choix de lecture qui suivent de là :

- **on lit le tableau `limits`**, pas les champs nommés à côté (`five_hour`,
  `seven_day`…). Il se décrit lui-même — `kind`, `group`, `percent`,
  `severity`, `scope` — donc une limite qui apparaîtra demain s'affichera sans
  qu'on touche au code, et un `kind` inconnu se rend sous son nom brut plutôt
  que de disparaître ;
- **la couleur d'alerte vient de `severity`**, jamais d'un seuil qu'on
  inventerait. C'est le service qui sait quand une limite devient une affaire
  humaine.

Enfin, **deux commandes séparées** : `usage_read` et `plan_read`, deux appels,
deux sections. Si le réseau tombe, la mesure locale reste entière — et
réciproquement.

### Deux vues, une source

Le quota est lu à deux endroits — le panneau latéral (`Quota.tsx`) et la modale
— mais **demandé une seule fois**, par le magasin `src/store/plan.ts` : cache
d'une minute, appel partagé, abonnés notifiés. Une même chose ne se demande pas
deux fois parce qu'on l'affiche deux fois.

Le même fait n'a pas la même forme selon l'endroit : « Tous les modèles » dans
la modale, « Semaine » dans un panneau de trois cents pixels. Les deux libellés
vivent côte à côte dans `LIMIT_LABELS`, pour qu'ils ne divergent pas.

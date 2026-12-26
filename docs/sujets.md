# Les sujets : des agents durables, des conversations jetables

Étude du 26 décembre 2026. Rien n'est construit. Les constats viennent du code,
des transcriptions de ce poste et des sources citées en bas ; ce qui est une
proposition est écrit comme telle.

## En bref

- **Le sujet est un fichier, pas un processus.** L'agent « Forge » n'existe
  qu'au moment où une conversation neuve lit le fichier de la Forge.
- **Une seule conversation ouverte par sujet**, et elle seule écrit son fichier.
- **Responsable ne veut pas dire propriétaire.** Un sujet est celui qu'on
  prévient, pas celui qui verrouille. Git reste l'arbitre.
- **Une information ne réveille personne.** Seule une demande peut le faire, et
  dans la première version c'est l'humain qui appuie.
- **C'est le poste qui compte**, jamais l'agent : budget de messages, clôture,
  commits passés sur les fichiers d'un autre.
- **À essayer d'abord sans code**, une semaine, sur trois sujets de `creature`.

## 1. Ce qui se passe aujourd'hui

### Les échanges existent, et ils sont utiles

Dans les 153 transcriptions du projet `creature`, on compte **29 envois** d'une
conversation vers une autre, partis de 13 conversations. Le même texte est parti
trois fois, vers plusieurs destinataires ; il reste 27 messages différents, de 350
à 1 500 caractères. On y trouve :

- **des annonces** : « c'est commité, voici les fichiers touchés, relis-les » ;
- **des partages de travail** : « la brûlure est entièrement à toi, je n'en écris
  pas une seconde » ;
- **des accords** : « d'accord avec ton découpage », suivi de qui livre quoi ;
- **des gestes demandés** : « ces deux lignes sont à prendre dans ton commit ».

Ce n'est pas entièrement spontané : au moins sept messages disent que l'humain
avait demandé cette coordination. Les autres ne le précisent pas.

**Ce qui marche.** « Compétences par élément » a attendu le commit de
« Progression : armes et agilité » avant d'étendre `src/skills`, et a repris son
code sans le dupliquer.

**Ce qui coince.** L'étude « Guerre et batailles » attendait celle des régions,
qui lisait celle de la guerre. La seconde a vu l'attente croisée et s'en est
sortie seule : « attendre davantage bloquerait les deux ». Rien dans l'outil ne
l'aurait fait à sa place.

### Trois défauts du canal actuel

1. **Le message d'un agent arrive comme un message de l'humain.** Le connecteur
   marque tout ce qu'il dépose `source: "voice"`. Le destinataire lit donc
   « Message reformulé par l'assistant vocal », et `lire_conversation` l'affiche
   sous « Lui ». Seule la politesse de l'expéditeur, qui signe dans son texte,
   dit la vérité. Un agent peut ainsi en commander un autre avec l'autorité de
   l'humain, sans le vouloir.
2. **Écrire dans une conversation archivée la désarchive** (`bridge.ts`,
   `handle`), et rien n'empêche d'écrire dans une froide. C'est l'inverse de la
   règle voulue. Une conversation est froide après une heure : le message
   suivant réécrit tout le fil, à vingt fois le prix chaud (mesure notée dans
   `Threads.tsx`).
3. **Aucune limite.** Deux agents peuvent se répondre indéfiniment. On ne l'a
   pas observé ; rien ne l'interdit.

### Le fichier que tout le monde touche

Dans `creature`, depuis le 23 décembre : 223 commits, dont **103 touchent
`src/main.ts`**, soit près d'un sur deux. Un partage strict « un fichier, un
propriétaire » échouerait dès le premier jour.

### Les sujets ont déjà existé

Livrés le 6 août (`c7c7304`), retirés le 4 novembre (`ae65d62`). Le jour du
retrait, `subjects.json` était vide dans ce dépôt. Le commit ne donne pas la
raison. Ce que le code montre :

- un sujet n'avait qu'un nom et un cadrage écrits à la main ;
- il servait à empêcher un fil de dériver, pas à se souvenir ;
- il fallait le créer et y rattacher un fil soi-même.

Un agent avait signalé le manque : « le préambule me donne le cap, mais pas
l'état du sujet » (`1a36a84`). La nouvelle idée part de ce manque. Mais la
leçon tient : **un sujet qu'il faut entretenir à la main reste vide.**

## 2. Le modèle

| Objet | Durée | Où | Qui l'écrit |
|---|---|---|---|
| **Sujet** | des mois | `.better-vibes/subjects/<nom>.md`, versionné | sa conversation, et l'humain |
| **Boîte aux lettres** | jusqu'à lecture | `.better-vibes/mail/<nom>.json`, hors git | le poste, sur demande d'un agent |
| **Conversation** | une demande et ses suites | comme aujourd'hui, avec un champ `subject` | — |

Le courrier reste hors de git : il est local, change sans cesse, et ce qui
mérite de durer doit passer dans le fichier du sujet.

### Le fichier d'un sujet

```markdown
---
name: Forge
paths: [src/forge/**, docs/forge.md]
updated: 2026-12-26 à a75b926
---
# Rôle
Fabriquer et améliorer les armes. Pas les dégâts en combat : c'est Combat.

# État
Réécrit à chaque fois. Ce qui marche, ce qui est en chantier.

# Décisions
- 2026-12-26 · humain · Un objet qu'on a fait grandir ne se vend pas. Pourquoi : …
- 2026-12-26 · agent · Les recettes vivent dans forge.json. Pourquoi : …

# Questions ouvertes
- Pour l'humain : …

# Pièges
- Ce qui a déjà fait perdre du temps, et comment l'éviter.
```

- **Court : 150 lignes au plus.** Claude Code s'arrête à 200 lignes ou 25 Ko
  pour ce qu'il charge d'une mémoire [1]. Le surplus va dans un fichier à côté,
  lu à la demande.
- **L'état se remplace, les décisions s'ajoutent.** Chacune dit qui l'a prise.
  Un agent ne revient pas sur une décision de l'humain : il pose une question.
- **Rien de calculable.** Les derniers commits et les fichiers modifiés viennent
  de git à l'ouverture. Les recopier, c'est fabriquer du périmé.
- **En cas de désaccord, le code a raison**, et le fichier se corrige.

**Une tension avec la charte.** Elle dit que ce qui est injecté passe d'abord par
l'humain, parce qu'une ligne fausse contamine toute la suite. Or l'agent écrit
ici un fichier que le suivant lira d'office. Compromis proposé : l'agent écrit
librement l'état et les pièges ; ses décisions restent marquées « agent », donc
révisables, jusqu'à ce que l'humain les confirme. Et le fichier est lu une fois,
à l'ouverture, pas réinjecté à chaque tour.

### La vie d'une conversation

1. **Ouverture.** Le poste crée une conversation neuve et place en tête le
   fichier du sujet, son courrier non lu, et les commits faits par d'autres sur
   ses `paths` depuis `updated`.
2. **Travail.** Comme aujourd'hui.
3. **Clôture.** Si le tour a modifié des fichiers mais pas celui du sujet, le
   poste relance l'agent **une fois** : « mets ton fichier à jour ». Pas deux.
4. **Suite.** Tant qu'elle est chaude, on continue dedans. Froide, le prochain
   message en ouvre une autre.
5. **Coupure.** Si la clôture n'a pas eu lieu, l'ouverture suivante le dit et
   donne la dernière réponse de la précédente.

La mise à jour se fait à chaque tour qui a changé quelque chose, et non « avant
de s'arrêter » : une conversation ne sait pas qu'elle vit son dernier tour.

### À qui part un message

| La conversation du sujet est… | Message de l'humain | Message d'un sujet |
|---|---|---|
| en cours | se glisse dans le tour | attend dans la boîte |
| en attente d'une réponse (question, plan) | rien ne part, on lui rend la question | attend dans la boîte |
| prête et chaude | y va | attend dans la boîte |
| froide, archivée ou absente | **en ouvre une neuve** | attend dans la boîte |

Un agent n'écrit qu'à un **sujet**, jamais à une conversation. La règle « on ne
réveille pas une froide » ne dépend alors plus de sa bonne volonté.

## 3. Les fichiers et les conflits

`docs/ordonnanceur.md` l'a déjà tranché pour les tâches : un verrou « évite une
fusion coûteuse », il ne protège pas. La même règle vaut ici.

- **Un responsable au plus par chemin.** Si deux motifs couvrent un fichier, le
  plus précis gagne. À égalité, le poste le signale.
- **Les fichiers communs n'ont pas de responsable** (`src/main.ts`,
  `index.html`, `README.md`). On y fait de petites retouches, commitées aussitôt.
- **Chez un autre, une retouche est permise.** Changer la structure ou le
  comportement passe par une demande.
- **On ne commite que ses lignes.** C'est ce que les agents de `creature` font
  déjà, souvent en vérifiant dans une copie à part.
- **Deux décisions contraires remontent à l'humain.** Les agents ne votent pas.

**Le poste peut remplacer une partie des annonces.** « C'est commité, voici les
fichiers » : git le sait déjà, et c'est le rôle des commits donnés à l'ouverture.
Les messages gardent ce que git ignore : le travail en cours, les intentions, et
qui fait quoi.

Plus tard, une copie de travail git par conversation supprimerait les mélanges
de lignes non commitées. Elle coûte des dépendances et des serveurs en double ;
elle ne se justifie que si les mélanges restent gênants.

## 4. Éviter le bruit et les boucles

Trois natures de message, déclarées à l'envoi :

| Nature | Effet | Réponse |
|---|---|---|
| **information** | lue à la prochaine ouverture | interdite |
| **demande** (un geste, ou un partage à accepter) | signalée à l'humain ; plus tard, peut ouvrir une conversation | une seule |
| **réponse** | rangée avec sa demande | interdite |

Les garde-fous, **tenus par le poste** :

- **Un budget par demande de l'humain.** Proposition de départ : trois
  ouvertures et six messages, tous sujets confondus. Au-delà, tout s'arrête et
  l'humain est prévenu. Chaque message porte l'identifiant de la demande
  d'origine ; c'est ce qui rend le compte possible.
- **Deux étages au plus.** A demande à B, B peut demander à C, C ne demande plus.
- **Personne n'attend.** Envoyer rend la main tout de suite. L'agent finit ce
  qu'il peut, note ce qui manque, et s'arrête. L'attente croisée des deux études
  devient impossible à l'intérieur d'un tour.
- **Trois destinataires au plus, nommés.** Pas de message à tous.
- **1 500 caractères au plus**, la taille des plus longs observés. Le détail va
  dans un fichier qu'on cite.
- **Le regroupement.** Trois informations du même sujet se lisent d'un bloc.

**L'autorité ne se transmet pas.** Un message d'agent arrive marqué « de la part
du sujet Forge ». Il ne valide pas un plan, n'autorise pas une publication et ne
change pas une décision de l'humain.

## 5. Ce que voit l'humain

### Dans l'app

- **La liste des sujets**, une ligne chacun : le nom, une phrase d'état, et un
  repère seulement si quelque chose l'attend.
- **La page d'un sujet** : son fichier, ses questions ouvertes, son courrier,
  ses conversations passées. Un champ pour écrire.
- **Le courrier est visible, jamais notifié**, sauf une demande ou un budget
  épuisé.
- Les conversations sans sujet restent possibles. Une question rapide n'a pas à
  être rangée.

### À la voix

| Il dit | Il se passe |
|---|---|
| « Demande à la Forge de… » | la bonne conversation, ou une neuve ; il n'a pas à choisir |
| « Où en est la Neige ? » | le fichier est lu ; **aucun agent ne démarre** |
| « Qu'est-ce qui m'attend ? » | les questions ouvertes de tous les sujets |
| « Ils se sont dit quoi ? » | le courrier du jour, en deux phrases |

C'est sans doute le gain le plus net : aujourd'hui, l'assistant vocal cherche la
bonne conversation parmi des dizaines de titres (`creature` en a 45 archivées).
Un sujet a un nom stable.

### Comment naît un sujet

Pas par un formulaire : c'est ce qui a laissé la première version vide. L'humain
dit « fais-en un sujet » dans une conversation, et l'agent écrit le fichier à
partir de ce qu'il vient de faire. L'agent peut le proposer, jamais le créer seul.

## 6. Ce qui existe ailleurs

| Approche | Ce qu'elle fait | Ce qu'on en garde |
|---|---|---|
| **Sous-agents Claude Code** [1] | Un spécialiste peut avoir un dossier de mémoire dans le dépôt, avec un `MEMORY.md` chargé au départ. | Très proche d'un sujet. Mais il est appelé par une conversation ; l'humain ne lui parle pas dans l'app ou à la voix. |
| **Équipes d'agents Claude Code** [2] | Boîtes aux lettres et liste de tâches communes. Expérimental ; une équipe par session. | « Two teammates editing the same file leads to overwrites » : aucun verrou non plus. 3 à 5 équipiers conseillés. |
| **Gas Town** [3] | « Persistent identity but ephemeral sessions », et un rôle dédié aux fusions. | **C'est notre idée, déjà pratiquée.** Mais sept rôles et plus, et sous Windows il faut WSL pour l'usage complet. Trop lourd ici. |
| **MCP Agent Mail** [4] | Courrier entre agents, réservations de fichiers indicatives et temporaires. | Les réservations informent, elles ne bloquent pas. |
| **Agents longue durée, Anthropic** [5] | Chaque session neuve lit un fichier de progression et l'historique git, puis laisse un commit et une mise à jour. | Le rituel d'ouverture et de clôture. |
| **Letta (ex-MemGPT)** [6] | Des blocs de mémoire partagés entre agents. | Réécrire un bloc entier : le dernier gagne. D'où un seul rédacteur par fichier. |
| **OpenAI Swarm** [7] | Un agent passe la main à un autre ; rien n'est gardé entre deux appels. | Remplacé par l'Agents SDK. Pas de mémoire : pas notre problème. |

### Les arguments contre

- **Cognition** [8] : « Actions carry implicit decisions, and conflicting
  decisions carry bad results. » Deux agents qui se parlent par petits messages
  ne partagent pas les raisons. La réponse proposée est d'écrire les décisions
  *avec leur pourquoi*. Elle atténue le problème, elle ne le supprime pas.
- **Le coût.** Anthropic mesure environ 15 fois plus de jetons pour un système
  multi-agents que pour une discussion, et juge le code moins propice que la
  recherche [9]. D'où des réveils rares et un budget.
- **Les pannes sont surtout d'organisation.** Une étude de plus de 1 600 traces
  classe les échecs : environ 44 % de conception, 32 % de désaccord entre
  agents, 24 % de vérification (sommes faites ici à partir du détail) [10].
- **Repartir de zéro n'est pas toujours mieux.** Anthropic a retiré les remises
  à zéro d'un de ses montages quand un modèle plus récent n'en avait plus besoin
  [11]. Notre raison est différente (le prix d'un fil froid, et retrouver le
  travail), mais un fichier de 150 lignes oubliera des détails.

## 7. La première version

### Étape 0 : l'essai sans code

Trois sujets dans `creature` : Forge, Neige, Carte du monde. On écrit leurs
fichiers, et une consigne dans `CLAUDE.md` et `AGENTS.md` : « si on te nomme un
sujet, lis son fichier d'abord, mets-le à jour ensuite ». On ouvre chaque fois
une conversation neuve.

Au bout d'une semaine, trois questions :

1. Le fichier est-il à jour sans qu'on l'ait réclamé ?
2. L'humain a-t-il dû réexpliquer une chose déjà décidée ?
3. A-t-il parlé aux sujets par leur nom, de lui-même ?

Si la troisième réponse est non, on s'arrête là. C'est ainsi que la première
version est morte.

### Étape 1 : le minimum dans Better Vibes

- Les fichiers de sujets, et le champ `subject` d'une conversation.
- Écrire à un sujet : la conversation chaude, ou une neuve.
- L'ouverture (fichier, courrier, commits des autres) et la clôture vérifiée.
- Un outil `subject_send` pour les agents : information ou demande, **sans aucun
  réveil automatique**. L'humain voit la demande et appuie.
- La liste des sujets dans l'app ; `voir_sujets`, `lire_sujet` et l'envoi à un
  sujet dans le connecteur vocal.
- La provenance : un message d'agent n'arrive plus comme celui de l'humain.

**Déjà là :** `situation.rs` compose le début de chaque tour et connaît la
conversation ; `bridge.ts` sait ouvrir un fil neuf et glisser un message dans un
tour ; `threadGit.ts` sait quels fichiers un fil a écrits ; `footprint.ts`
compare des empreintes ; `jsonfile.rs` verrouille un fichier. L'ancien
`subjects.rs` se relit dans `ae65d62^`.

### Étape 2 : les réveils automatiques

Une demande ouvre seule la conversation du destinataire, sous budget. Seulement
si, à l'étape 1, l'humain a presque toujours appuyé sans rien changer.

### Pas maintenant

Copie de travail par conversation, sujets communs à plusieurs projets, agent
chef d'orchestre, messages à tous.

### À corriger même sans les sujets

La provenance des messages d'agents, et la conversation archivée qui se rouvre
quand un agent lui écrit. Ces deux défauts existent aujourd'hui.

## 8. À trancher

1. **La règle du froid vaut-elle aussi pour l'humain ?** Proposition : oui quand
   il parle à un sujet ; non s'il ouvre lui-même une vieille conversation et y
   écrit, avec l'avertissement actuel.
2. **Les réveils automatiques dès le début ?** Proposition : non.
3. **Les fichiers de sujets dans git ?** Proposition : oui. Ils suivent le
   projet et leur histoire se relit. Contrepartie : ils sont lisibles par tous
   ceux qui ont le dépôt.
4. **Sujets et domaines.** `domains.json` décrit déjà des zones avec leurs
   chemins, et la charte prévoit une mémoire par domaine. Deux listes de chemins
   finiraient par se contredire. Proposition : essayer les sujets dans
   `creature`, puis fusionner les deux s'ils tiennent.

## Limites de cette étude

- Les échanges n'ont été comptés que dans `creature`. D'autres projets en ont
  (`kidgame`, `village-ninja`), non comptés.
- Les seuils (150 lignes, trois ouvertures, six messages) sont des points de
  départ, pas des mesures.
- Pour les sources 1, 3, 4 et 10, une partie des pages longues a été lue en
  résumé automatique. À vérifier avant de s'appuyer sur un détail.

## Sources

1. [Claude Code, sous-agents](https://code.claude.com/docs/en/sub-agents) et [mémoire](https://code.claude.com/docs/en/memory)
2. [Claude Code, équipes d'agents](https://code.claude.com/docs/en/agent-teams)
3. [Gas Town](https://github.com/gastownhall/gastown)
4. [MCP Agent Mail](https://github.com/Dicklesworthstone/mcp_agent_mail)
5. [Anthropic, Effective harnesses for long-running agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)
6. [Letta, mémoire partagée](https://docs.letta.com/guides/agents/multi-agent-shared-memory)
7. [OpenAI Swarm](https://github.com/openai/swarm)
8. [Cognition, Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents)
9. [Anthropic, How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
10. [Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657)
11. [Anthropic, Harness design for long-running apps](https://www.anthropic.com/engineering/harness-design-long-running-apps)

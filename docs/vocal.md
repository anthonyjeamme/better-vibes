# Piloter better-vibes à la voix

L'app Claude, en mode vocal sur le téléphone, peut envoyer des demandes aux
conversations de better-vibes, en ouvrir et en renommer, lire où elles en sont,
répondre à ce qu'un agent attend (plan, question, permission, publication) et
ajouter des notes. Elle passe par un connecteur : la fonction Supabase `voice`
(`supabase/functions/voice`), qui fait comme l'app mobile — elle lit ce que les
postes publient et dépose des demandes que le poste exécute.

Adresse du connecteur :

    https://slznvxjozohgifivctmm.supabase.co/functions/v1/voice

## Une fois, côté Supabase

Dans le tableau de bord du projet :

1. **Authentication › URL Configuration** : le *Site URL* est l'adresse de
   l'app mobile (celle déployée sur Vercel).
2. **Authentication › OAuth Server** : activer le serveur OAuth 2.1, mettre le
   chemin d'autorisation à `/oauth/consent`, et activer l'enregistrement
   dynamique des clients (l'app Claude s'enregistre seule).

La page `/oauth/consent` est dans l'app mobile (`mobile/src/Consent.tsx`) : elle
doit être déployée avant de brancher le connecteur.

## Une fois, côté Claude

1. Sur claude.ai (navigateur ou app de bureau) : **Réglages › Connecteurs ›
   Ajouter un connecteur personnalisé**. Nom « Better Vibes », l'adresse
   ci-dessus.
2. **Se connecter** : on arrive sur l'app mobile, connecté avec son compte
   Better Vibes, et on clique « Autoriser ».
3. Dans le connecteur, mettre les outils sur **Toujours autoriser** :
   sinon, en vocal, Claude demande la permission à voix haute à chaque appel.
   `repondre` peut rester sur **Demander** : chaque validation passe alors
   par une confirmation dans l'app Claude.

Le connecteur suit le compte Claude : il apparaît dans l'app du téléphone.

## Qui voit quoi

Chacun branche le connecteur sur **son** compte. Le connecteur lit la base
comme celui qui parle : il n'annonce que les projets qui lui sont ouverts, et
ne laisse partir que ce que son niveau permet — voir `docs/droits.md`.

## À l'usage

Dans l'app Claude, ouvrir le mode vocal et parler : « Sur Better Vibes,
dis à la conversation sur le login de… », « Où en est le build ? », « Note
que… ». Claude annonce où il envoie avant d'envoyer.

Le PC doit être allumé avec better-vibes ouvert : sinon la demande attend sa
réouverture, et Claude le dit.

Renommer, et le titre choisi à la création, demandent un better-vibes publié
après 0.4.88 sur le PC : un poste plus ancien laisse le renommage en attente,
et titre la nouvelle conversation avec le début du message.

Quand un agent attend, `lire_conversation` rend le plan en entier (étapes, ce
qu'il ne fait pas, chaque décision et ses options numérotées), ou la question
et ses options. `repondre` y répond comme l'app mobile : il remplit `answer`
dans `asks`, le poste l'applique et efface la ligne. Rien de neuf côté PC.

`envoyer` dans une conversation qui attend un plan, une question ou une
publication **n'envoie rien** : il rend ce qui attend, pour que l'assistant
le lise à l'humain et tranche avec `repondre`. Un plan n'est validé que par
`repondre`. (Un temps, le texte valait réponse, comme dans l'app ; mais un
plan apparu entre la lecture et l'envoi se trouvait validé sans que l'humain
l'ait entendu.) Quand l'agent travaille, même s'il prépare un plan, le texte
se glisse dans son tour, et la réponse de l'outil dit qu'aucun plan n'a été
validé. Une permission en attente ne bloque pas un message.

## Le modèle

`voir_conversations` dit le modèle de chaque conversation et, par projet, les
modèles disponibles avec leur identifiant exact (`claude-fable-5-2`…). La
liste vient de l'agent : le poste la publie dans `conversations.config` dès
qu'une conversation s'ouvre — tant qu'aucune ne l'a fait, elle est inconnue.

`envoyer` prend un `modele` facultatif : pour une nouvelle conversation, ou
pour changer celui d'une conversation existante. Sans `texte`, dans une
conversation existante, il change seulement le modèle. Le connecteur
reconnaît « Claude Fable 5.2 » comme `claude-fable-5-2`, et refuse un modèle
qui n'est pas dans la liste : rien ne part. Le poste le pose avant le message
(`bridge.ts`, `applyKnobs`), comme un choix fait sur l'app mobile ; le
changement sans message demande better-vibes 0.4.92.

## Les commandes d'un projet

Un projet peut déclarer de petites commandes — des gestes qui s'exécutent sur
le PC et rendent un résultat, sans agent : « mets le volet de la porte à
40 % », « où en sont les volets ». `voir_commandes` les liste avec leurs
paramètres, `lancer_commande` en exécute une, attend la fin et rend la sortie
et le code de retour.

Elles se déclarent dans `.better-vibes/commands.json` :

```json
{
  "commands": [
    {
      "id": "volet",
      "name": "Volet",
      "description": "…",
      "run": ["python", "scripts/volets.py", "aller", "{volet}", "{position}"],
      "params": [
        { "name": "volet", "type": "enum", "values": ["porte", "fenetre"] },
        { "name": "position", "type": "int", "min": 0, "max": 100 }
      ],
      "timeoutSecs": 15
    }
  ]
}
```

- `run` est le programme et ses arguments, lancé **sans shell** depuis la
  racine du projet (ou `dir`). Un `{nom}` dans un argument reçoit la valeur du
  paramètre ; le programme lui-même n'en prend pas. Un `.cmd` ou `.bat`
  passe par `cmd` sous Windows : préférer un vrai exécutable (`python`,
  `node`, `powershell`).
- Types : `enum` (`values`), `int` (`min`, `max`), `text` (`maxLength`, 200
  par défaut, sans caractère de contrôle). `default` rend un paramètre
  facultatif.
- `timeoutSecs` : 20 par défaut, 120 au plus ; au-delà, l'arbre est tué.

Ce qui passe par Supabase n'est qu'un identifiant et des valeurs. Le
connecteur les vérifie contre la liste publiée ; le PC relit son fichier et
revalide avant de lancer (`src-tauri/src/commands.rs`). Une commande non
déclarée, un paramètre inconnu, manquant ou hors bornes : rien ne part.

PC éteint, rien n'est lancé ni mis en attente : le connecteur le dit. Une
demande que le PC n'a pas prise dans la minute n'est plus exécutée.

## Les process d'un projet

`voir_process` liste les process d'un projet, leurs entrées et leurs tâches ;
`lancer_process` en démarre un ; `lire_tache` dit où en est une tâche, avec des
liens vers les images des derniers rendus ; `repondre_tache` tranche une porte.

L'agent d'une conversation a les trois premiers gestes (`process_list`,
`process_start`, `process_read`), pas le dernier : une porte est à l'humain. La
tâche garde la conversation qui l'a lancée, et lui écrit une fois finie.

Les deux passent par le même code (`src/store/processTools.ts`), appelé par
`process::act`.

- **Par la porte du poste ou pas du tout** (`docs/porte.md`) : l'état d'une
  tâche est un fichier du PC. Rien n'est mis en attente dans la base — une porte
  tranchée des heures après serait une autre question. PC éteint ou tunnel
  coupé : l'outil le dit, et rien n'est fait.
- **Au PC, elle se voit comme les autres** : la vue Process (barre de titre, à
  côté des chantiers) liste toutes les tâches du projet, d'où qu'elles viennent,
  avec la mention « Lancée par l'assistant ». Le chiffre sur son icône compte
  celles qui attendent l'humain ; la fenêtre du projet sonne quand une de plus
  attend, même sans onglet. Banc : `scripts/e2e/process.e2e.cjs`.
- **`porte`** : le repère de la question lue. Si la tâche a avancé depuis, la
  réponse est refusée.
- **Une tâche avance sans la fenêtre de son projet** : le service en
  mène le moteur tant qu'elle travaille. Il faut que better-vibes tourne : une
  autre fenêtre ouverte, ou le réglage « rester en arrière-plan ». Coupée en
  plein travail, elle se dit bloquée à la réouverture, et `refaire` recommence
  l'étape. Coupée entre deux étapes depuis moins d'un quart d'heure, elle repart
  seule.
- Les images sont des copies réduites, dans le seau `attachments` ; les liens
  durent une heure et ne s'ouvrent que pour le compte du PC.

Demande better-vibes 0.7.8.

Ce que le connecteur ne fait pas : prévenir quand c'est terminé.

## Limites connues de l'app Claude

- En vocal, un appel d'outil est abandonné au bout d'environ 30 s : `envoyer`
  attend au plus 10 s que le PC prenne la demande.
- Bugs ouverts chez Anthropic : un connecteur personnalisé absent du vocal sur
  iOS ([#1368](https://github.com/anthropics/claude-ai-mcp/issues/1368)),
  seulement une partie des outils visibles en vocal
  ([#1370](https://github.com/anthropics/claude-ai-mcp/issues/1370)).

## Déployer

    supabase functions deploy voice --no-verify-jwt --use-api

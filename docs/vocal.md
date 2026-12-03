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

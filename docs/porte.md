# La porte du poste

Un second chemin du téléphone et du connecteur vocal jusqu'au poste, **sans
Supabase sur le trajet de chaque demande**. La porte écoute sur `127.0.0.1` ;
un tunnel Cloudflare la rend joignable de dehors, sans ouvrir de port.

- Le service : `src-tauri/src/gate.rs` (la porte), `src-tauri/src/tunnel.rs`
  (cloudflared)
- Le pont : `src/store/gate.ts`, et `succeed` / `fail` dans `src/store/bridge.ts`
- Le téléphone : `mobile/src/direct.ts`
- Le connecteur vocal : `supabase/functions/voice/relay.ts`
- La création des tunnels : `supabase/functions/tunnel`
- La base : `supabase/devices.sql`, `supabase/tunnels.sql`
- Les essais : `cargo test gate::`, `cargo test tunnel::`,
  `scripts/try-access.ts` (section des clés), `scripts/e2e/gate.e2e.mjs`
  (`--base https://…` pour passer par le tunnel)

## Ce que la porte n'est pas

Le port du lien (`link.rs`) exécute n'importe quelle commande du moteur pour
qui a le jeton de `service.json`. Il est fait pour les fenêtres de cette
machine et **ne doit jamais être exposé**. La porte est un port à part, qui ne
connaît que les gestes déjà permis depuis la base :

| Geste (`kind`) | Niveau exigé |
|---|---|
| `message` (dont un fil neuf, `fresh`), `note`, `rename`, `chain` | écrire (2) |
| `archive`, `unarchive` | écrire (2) |
| `embed` (l'état des serveurs d'une page, `docs/embeds.md`) | écrire (2) |
| `search` | lire (1) |
| `chain` avec `action: approve`, `answer` | décider (3) |
| `command` | le droit « commandes », à part |
| `process` : `list`, `read` / `start` / `answer` | lire (1) / écrire (2) / décider (3) |

Tout autre geste répond 400. Toute autre route répond 404.

## Qui a le droit

**Une clé par appareil.** L'appareil tire une paire ECDSA P-256 (WebCrypto,
clé privée non exportable) et dépose la clé publique sous son compte, dans
`device_keys`. Révoquer une clé, c'est `revoke_device(id)` ou effacer la ligne.

**Le poste décide seul.** Chaque minute, le pont lit `machine_rights(machine)`
— pour chaque projet du poste, qui y a accès, à quel niveau, avec ou sans les
commandes, calculés par `access_level` et `access_commands`, la même règle que
pour les demandes passées par la base — et `machine_keys(machine)`, les clés
en cours de ces comptes et celles des relais.

**Un relais** (le connecteur vocal) a une clé sans compte (`relay_keys`). Il
nomme dans `x-bv-actor` la personne qu'il a authentifiée (son jeton OAuth) ;
l'auteur fait partie de ce qui est signé, et le poste applique **les droits de
cet auteur**. Un appareil, lui, ne peut nommer que son propre compte. La clé
privée du relais est le secret `VOICE_RELAY_JWK` de la fonction `voice`.

La liste est donnée à la porte et gardée sur le disque (`gate-trust.json`, dossier
de réglages). Une liste relue au démarrage ne sert que si elle a moins de
24 heures.

**Délai de révocation : une minute au plus**, le temps de la relecture
suivante — tant que la base répond. Si elle ne répond plus, la porte garde la
dernière liste.

## Une requête

    POST /v1/requests
    x-bv-device: <id de la clé dans device_keys>
    x-bv-time: <heure en ms depuis 1970>
    x-bv-nonce: <16 à 64 caractères [A-Za-z0-9_-], jamais réutilisé>
    x-bv-signature: <signature ECDSA P-256 SHA-256, r‖s, base64url>
    x-bv-actor: <relais seulement : le compte au nom de qui il parle>

    {"kind":"message","project_id":"<ligne projects>","conversation_id":"<ligne conversations>","payload":{"text":"…"}}

Ce qui est signé, une ligne par élément :

    bv1
    <id de la machine dans la base>
    POST
    /v1/requests
    <x-bv-time>
    <x-bv-nonce>
    <x-bv-actor, ou rien>
    <sha256 du corps, en hexadécimal>

La porte refuse (401, sans dire pourquoi ; le détail va au journal du poste) :
une clé inconnue ou révoquée, une signature fausse, une heure à plus d'une
minute de la sienne, un aléa déjà vu. Puis (403) un niveau insuffisant sur le
projet nommé. Le pont refuse enfin une conversation qui n'est pas de ce projet.

Réponses : 200 `{status: "done", result}` ; 422 `{status: "failed", error}` ;
202 `{status: "accepted"}` si le pont n'a pas fini en 20 secondes (la demande
continue).

`GET /v1/ping` répond `{"ok": true}` sans authentification, et rien d'autre.

## Le tunnel

Le pont demande à la fonction `tunnel` le tunnel de son poste : la première
fois, elle crée chez Cloudflare un tunnel « géré localement » et l'adresse
`tunnel-<id>.bettervibes.app` (`<id>` : dix caractères au hasard, stables
tant que la machine existe) ; ensuite elle rend le même. Le poste télécharge
cloudflared à la version fixée dans `tunnel.rs`, vérifie son empreinte, et le
lance vers la porte seulement (`--url http://127.0.0.1:<port>`), le jeton par
l'environnement. Relié, il publie l'adresse dans `machines.tunnel_host` ;
tombé, il l'efface.

Réglage `tunnelMode` (prefs) : vide, le tunnel nommé ; `quick`, un tunnel
éphémère `*.trycloudflare.com` pour les essais (son adresse met **une dizaine
de minutes** à exister dans le DNS : inutilisable en vrai) ; `off`, rien.

## Archiver, chercher

Une conversation archivée quitte les onglets et part dans
`.better-vibes/archived.json` ; rien n'est supprimé (son déroulé est gardé
par le ménage comme celui d'un onglet). Le poste publie la marque
(`conversations.archived_at`, `supabase/archive.sql`) : la liste reste juste
PC éteint.

- **PC** : « Archiver » dans le menu d'un onglet ; l'icône d'archive de la
  barre des onglets ouvre les archivées, avec la recherche.
- **Téléphone** : « Archiver » / « Désarchiver » sous le titre d'une
  conversation ; une section « Archivées » dans le menu.
- **Vocal** : `archiver`, `desarchiver` ; `voir_conversations` cache les
  archivées (`archivees` pour les voir) et cherche (`recherche`).

Refusé si la conversation travaille ou attend une réponse. Écrire dans une
archivée la ressort. Qui peut écrire peut archiver. PC éteint : la demande
attend dans la base.

**La recherche** (geste `search`, niveau lire) passe par la porte et parcourt
les déroulés entiers sur le poste (`conversations_search`). Sans porte, le
connecteur vocal cherche dans ce que la base en a — titres, dernières
réponses, derniers messages — et le dit.

## Les replis

Le téléphone et le connecteur vocal passent par la porte quand le poste a
publié une adresse, et **retombent sur la base** sinon : pas d'adresse, 401
(clé pas encore relue par le poste), 404, 5xx (tunnel sans poste derrière),
ou coupure immédiate. Un refus du poste (403, 422) est dit tel quel, sans
repli. Une coupure tardive n'est pas redéposée : la demande a pu arriver, la
refaire la doublerait.

## Mettre en place

1. Coller `supabase/devices.sql` puis `supabase/tunnels.sql` (rejouables).
2. La clé du relais : une paire P-256, la moitié publique dans `relay_keys`,
   la privée en secret `VOICE_RELAY_JWK` (JWK), son id en `VOICE_RELAY_ID`.
3. Le compte Cloudflare qui tient `bettervibes.app` : un jeton d'API avec
   **Account › Cloudflare Tunnel › Edit** et **Zone › DNS › Edit** (zone
   bettervibes.app), en secrets `CF_API_TOKEN`, `CF_ACCOUNT_ID`, `CF_ZONE_ID`.
4. Déployer `tunnel` et `voice` (`--no-verify-jwt`), publier l'app mobile et
   l'application.

Sans l'étape 3, la fonction `tunnel` répond 503 : aucun poste n'a d'adresse,
tout passe par la base comme avant.

## Ce qui reste à faire

- Les lectures (liste des fils, déroulé, questions en attente) passent encore
  par la base, et le temps réel aussi.
- Le connecteur vocal ne relaie pas encore les commandes ni les réponses aux
  questions : elles passent par la base.
- Un tunnel dont la machine est révoquée reste chez Cloudflare (sans adresse
  publiée, et la porte n'admet plus personne pour elle) : à balayer.
- Révoquer une clé (app mobile, « Mes appareils ») coupe le direct, pas la
  session Supabase de l'appareil : s'il est encore connecté, il en tirera une
  autre. Pour un appareil perdu, changer aussi le mot de passe.
- Pas de limite de débit sur les refus : à poser côté Cloudflare.

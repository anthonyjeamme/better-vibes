# La porte du poste

Un second chemin du téléphone (et plus tard du connecteur vocal) jusqu'au
poste, **sans Supabase sur le trajet de chaque demande**. Aujourd'hui la porte
n'écoute que sur `127.0.0.1` ; le tunnel Cloudflare la rendra joignable de
dehors (lot 3 du chantier « Tunnel Cloudflare »).

- Le service : `src-tauri/src/gate.rs`
- Le pont : `src/store/gate.ts`, et `succeed` / `fail` dans `src/store/bridge.ts`
- La base : `supabase/devices.sql`
- Les essais : `cargo test gate::`, `scripts/try-access.ts` (section des clés),
  `scripts/e2e/gate.e2e.mjs`

## Ce que la porte n'est pas

Le port du lien (`link.rs`) exécute n'importe quelle commande du moteur pour
qui a le jeton de `service.json`. Il est fait pour les fenêtres de cette
machine et **ne doit jamais être exposé**. La porte est un port à part, qui ne
connaît que les gestes déjà permis depuis la base :

| Geste (`kind`) | Niveau exigé |
|---|---|
| `message` (dont un fil neuf, `fresh`), `note`, `rename`, `chain` | écrire (2) |
| `chain` avec `action: approve`, `answer` | décider (3) |
| `command` | le droit « commandes », à part |

Tout autre geste répond 400. Toute autre route répond 404.

## Qui a le droit

**Une clé par appareil.** L'appareil tire une paire ECDSA P-256 (WebCrypto,
clé privée non exportable) et dépose la clé publique sous son compte, dans
`device_keys`. Révoquer une clé, c'est `revoke_device(id)` ou effacer la ligne.

**Le poste décide seul.** Chaque minute, le pont lit `machine_trust(machine)` :
pour chaque projet du poste, les clés en cours de ceux qui y ont accès, avec
leur niveau et leur droit aux commandes — calculés par `access_level` et
`access_commands`, la même règle que pour les demandes passées par la base. La
liste est donnée à la porte et gardée sur le disque (`gate-trust.json`, dossier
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

    {"kind":"message","project_id":"<ligne projects>","conversation_id":"<ligne conversations>","payload":{"text":"…"}}

Ce qui est signé, une ligne par élément :

    bv1
    <id de la machine dans la base>
    POST
    /v1/requests
    <x-bv-time>
    <x-bv-nonce>
    <sha256 du corps, en hexadécimal>

La porte refuse (401, sans dire pourquoi ; le détail va au journal du poste) :
une clé inconnue ou révoquée, une signature fausse, une heure à plus d'une
minute de la sienne, un aléa déjà vu. Puis (403) un niveau insuffisant sur le
projet nommé. Le pont refuse enfin une conversation qui n'est pas de ce projet.

Réponses : 200 `{status: "done", result}` ; 422 `{status: "failed", error}` ;
202 `{status: "accepted"}` si le pont n'a pas fini en 20 secondes (la demande
continue).

`GET /v1/ping` répond `{"ok": true}` sans authentification, et rien d'autre.

## Mettre en place

1. Coller `supabase/devices.sql` dans le SQL Editor (après `access.sql` ;
   rejouable).
2. Publier l'application : la porte s'ouvre seule là où tourne le moteur.

Tant qu'aucun appareil n'a déposé de clé, la porte n'admet personne.

## Ce qui reste à faire

- Le téléphone tire et dépose sa clé, puis signe (lot 4).
- Le connecteur vocal relaie vers la porte (lot 5).
- Les lectures (liste des fils, déroulé) passent encore par la base.
- Pas de limite de débit sur les refus : à poser devant la porte, côté
  Cloudflare, au lot 3.

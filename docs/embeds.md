# Les pages vivantes dans une conversation

Un agent peut poser une vraie page dans son message, au lieu d'une capture :
on s'en sert sur place, ou en plein écran. Avant de la montrer, l'app vérifie
que les serveurs dont elle dépend tournent. S'il en manque un, elle le nomme et
propose de le lancer.

**Ce n'est plus la façon habituelle de faire essayer une page** : dans le fil, elle
est petite. Les agents posent un bouton qui ouvre le navigateur intégré (bloc
`tester`, `docs/navigateur.md`), et n'écrivent un bloc `embed` que si l'humain
le demande.

Code : `src/lib/embed.ts` (lire le bloc), `src/store/embed.ts` (état, lancement),
`src/components/Embed.tsx` (l'écran), `src-tauri/src/embed.rs` (sonder),
`mobile/src/EmbedView.tsx` (le téléphone). Essais : `scripts/try-embed.ts`,
`scripts/e2e/embed.e2e.cjs`.

## Ce que l'agent écrit

Un bloc de code de langue `embed`, en JSON, dans son dernier message :

    ```embed
    {"title": "Tarifs, en mobile", "path": "/tarifs", "width": 390, "needs": ["web", "api"]}
    ```

| Champ | |
|---|---|
| `needs` | Ce qui doit tourner. **Le premier sert la page.** |
| `path` | S'ajoute à l'adresse réelle du premier (`/` par défaut). |
| `url` | Une adresse entière, à la place : `https`, ou `http://localhost:…`. |
| `title` | Le nom affiché. |
| `width` | La largeur que la page croit avoir, en pixels. Plus large que la colonne, elle est réduite, pas coupée. |
| `height` | La hauteur, en pixels (460 par défaut). |

Une dépendance prend une de ces formes :

| Forme | Ce que c'est |
|---|---|
| `"web"` | un service de `services.json`, par son identifiant |
| `{"process": "bandit"}` | le serveur du worktree d'une tâche de process |
| `{"command": "pnpm dev --port 3105", "dir": "worktrees/x", "port": 3105, "name": "Site X"}` | un autre serveur, lancé par `run_start` : celui d'un worktree, par exemple |
| `{"port": 3000}` | un serveur qu'on ne sait pas lancer : on dit seulement s'il répond |

Pas de port à recopier pour les deux premières : l'adresse est celle où le
serveur écoute vraiment, même s'il a changé de port depuis le message.

La consigne donnée aux agents à chaque tour est dans `situation.rs` (`TEST`).

## Ce que l'humain voit au PC

- **Arrêté** : le nom de chaque serveur, la commande, un bouton « Lancer » qui
  lance tout ce qui manque. Échoué : le code et les dernières lignes.
- **Prêt** : la page. Recharger, ouvrir dans le navigateur intégré, plein écran
  (sans rechargement : ce qu'on y a tapé reste).
- **« Pas lancé d'ici »** : le port répond, mais ce n'est pas Better Vibes qui a
  lancé ce serveur. C'est peut-être un autre programme.

Un site en ligne peut refuser d'être affiché dans une autre page
(`X-Frame-Options`). Le cadre reste alors vide, et rien ne permet de le savoir :
le navigateur intégré, lui, l'ouvre.

## Au téléphone

| La page | Ce qui se passe |
|---|---|
| `url` en https | affichée dans le fil |
| servie par le PC, ouverte sur le réseau local (`--host`) | un lien « Ouvrir la page », qui marche sur le même Wi-Fi |
| servie par le PC, sur `localhost` seulement | la raison est dite |
| serveur arrêté | son nom est dit ; il se lance du PC, ou en le demandant à l'agent |
| PC injoignable en direct (pas de tunnel) | c'est dit |

**Pourquoi un lien et pas la page.** L'app du téléphone est servie en https, et
un navigateur interdit à une page https d'en afficher une en http. Servir l'app
en http n'aiderait pas : sans https, le navigateur ne donne pas de quoi signer
les demandes à la porte.

**Pourquoi pas par le tunnel.** Il ne mène qu'à la porte du poste
(`docs/porte.md`), qui n'accepte que des demandes signées. Y faire passer un
serveur de développement le rendrait public. Un projet qui a sa propre adresse
https (aperçu en ligne, tunnel à lui) la donne en `url`.

Le téléphone demande l'état par la porte (geste `embed`, niveau écrire). Il ne
peut rien lancer par là.

Si le pare-feu de Windows bloque le port, l'adresse est donnée quand même : le
poste se joint lui-même et ne voit pas le blocage.

## La page n'a aucun droit sur l'app

- `frame-src` (`tauri.conf.json`) n'admet que `localhost`, `127.0.0.1` et https.
  L'adresse de l'app elle-même n'y est pas.
- `sandbox` sans `allow-top-navigation` : la page ne peut pas remplacer l'app.
- Tauri refuse ses commandes à toute autre origine que l'app. Le banc le vérifie
  depuis une page posée.
- Seul ce qu'écrit un agent (réponse, rendu d'une tâche) affiche des pages. Un
  document ou un message reçu garde le bloc en code.
- Un bloc ne lance jamais rien seul : la commande est écrite, l'humain clique.

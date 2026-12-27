# Le navigateur des agents, le coffre, le bouton d'essai

Trois choses qui partagent un même navigateur, celui du projet :

- les agents ouvrent et manipulent de vraies pages (`browser_*`) ;
- un coffre garde les comptes avec lesquels Better Vibes se connecte à leur place ;
- un bouton dans la conversation ouvre la bonne page, prête à essayer.

Code : `src-tauri/src/browser.rs` (les gestes, la connexion), `cdp.rs` (parler à
la page), `vault.rs` (le coffre), `quiet.rs` (ne pas abîmer les sites visités),
`preview.rs` (`browser_test`), `src/components/TestButton.tsx`,
`src/components/Vault.tsx`. Essai : `scripts/e2e/browser.e2e.cjs`.

**Windows seulement** pour piloter, se connecter et effacer. Ailleurs, les outils
ne sont pas annoncés, et le bouton ouvre la page sans se connecter.

## Les outils

| Outil | |
|---|---|
| `browser_open` | ouvre une adresse, rend ce que la page montre |
| `browser_read` | relit la page ; `find`, `actions_only`, `wait_for` |
| `browser_act` | `click`, `type`, `select`, `scroll`, `press` |
| `browser_screenshot` | l'image, et son fichier à citer dans un message |
| `browser_console` | erreurs de console, exceptions, dialogues |
| `browser_login` | connecte la page avec un compte du coffre |

Une page se lit par son arbre d'accessibilité : du texte, et une référence
(`e12`) sur ce qui se manipule. Plus court et plus sûr qu'une image.

**Une page par conversation, hors de l'écran**, dans le profil du projet : les
cookies sont ceux de l'humain, mais ni son onglet ni son clavier ne sont pris.
Une page inutilisée dix minutes se ferme ; cinq ouvertes au plus.

Pas d'outil pour exécuter du JavaScript : il suffirait à lire un mot de passe.
Une demande de confirmation reçoit « non », sauf `accept_dialog`. Rien ne se
télécharge. Le contenu d'une page est rendu entre deux balises, comme des données.

## Le coffre

Réglages du projet > Aperçu > Comptes de connexion. L'identifiant et le mot de
passe vont dans le Gestionnaire d'identification de Windows, chiffré par la
session. Le nom, l'adresse et la consigne vont dans `vault.json`, dans les
réglages de l'application. Rien dans le dépôt.

- Aucune commande ne rend un secret, ni à l'écran ni à un agent.
- Un compte ne se tape que sur l'origine de sa page de connexion. Sur ce poste
  (`localhost`), n'importe quel port : un worktree sert le même site ailleurs.
- Session déjà ouverte : rien n'est tapé.
- Compte refusé : une seule tentative, champs vidés.
- La consigne est rendue à chaque lecture d'une page du site, connexion ou pas.
- Un secret affiché par le site est masqué du texte ; s'il est visible en clair,
  la capture est refusée.

**Ce que ça ne protège pas.** Un programme lancé par la même personne sur le même
PC peut interroger le magasin de Windows. Le coffre évite qu'un mot de passe passe
par une conversation ; il n'enferme pas un agent hostile qui a un shell.

Un site qui demande un code ou un captcha n'est pas passé : l'humain se connecte
une fois dans le navigateur intégré, et la session sert à l'agent.

## Le bouton d'essai

L'agent écrit un bloc de langue `tester`, de la même forme qu'une page vivante
(`docs/embeds.md`), plus `account` :

    ```tester
    {"title": "La page Clients", "path": "/clients", "needs": ["web"], "account": "Admin"}
    ```

Un clic lance les serveurs arrêtés, attend qu'ils répondent (trois minutes au
plus), ouvre le navigateur intégré sur la page, et connecte si besoin. Un onglet
déjà sur cette page est repris. Au téléphone, c'est un lien : la page doit être
en ligne, ou servie sur le même Wi-Fi.

## Effacer les données de navigation

Même écran. Cookies, sessions, stockage et cache du projet, pour l'humain et
l'agent. Ni le coffre, ni les favoris, ni les autres projets.

## Pour toucher à ce code

- Le client et le service ouvrent le même dossier de navigateur. WebView2 refuse
  si leurs arguments diffèrent : dans un banc, le même port de débogage (`0`) des
  deux côtés.
- `quiet.rs` écarte des sites visités ce que les greffons de Tauri y injectent.
  Sans lui, `confirm()` y vaut toujours « oui ».

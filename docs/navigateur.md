# Le navigateur des agents, le coffre, le bouton d'essai

Trois choses qui partagent un même navigateur, celui du projet :

- les agents ouvrent et manipulent de vraies pages (`browser_*`) ;
- un coffre garde les comptes avec lesquels Better Vibes se connecte à leur place ;
- un bouton dans la conversation ouvre la bonne page, prête à essayer.

Code : `src-tauri/src/browser.rs` (les gestes, la connexion), `cdp.rs` (parler à
la page), `vault.rs` (le coffre), `quiet.rs` (ne pas abîmer les sites visités),
`preview.rs` (les onglets de l'humain, `browser_test`), `device.rs` (les
appareils), `scripts/annotate.js` (notre script dans ses pages),
`src/components/TestButton.tsx`, `src/components/Vault.tsx`. Essais :
`scripts/e2e/browser.e2e.cjs` et `scripts/e2e/tabs.e2e.cjs`.

**Windows seulement** pour piloter, se connecter et effacer. Ailleurs, les outils
ne sont pas annoncés, et le bouton ouvre la page sans se connecter.

## Les outils

| Outil | |
|---|---|
| `browser_open` | ouvre une adresse, rend ce que la page montre ; `device` : `ordinateur`, `iphone`, `android`, `tablette` |
| `browser_read` | relit la page ; `find`, `actions_only`, `wait_for` |
| `browser_act` | `click`, `type`, `select`, `scroll`, `press` ; rend ce que le geste a changé |
| `browser_screenshot` | l'image, et son fichier à citer dans un message |
| `browser_console` | erreurs de console, exceptions, dialogues |
| `browser_login` | connecte la page avec un compte du coffre |
| `browser_profile` | crée un profil temporaire, vide, et rend son identifiant |

Une page se lit par son arbre d'accessibilité : du texte, et une référence
(`e12`) sur ce qui se manipule. Plus court et plus sûr qu'une image.

**Une page par conversation, invisible**, dans le profil du projet : les
cookies sont ceux de l'humain, mais ni son onglet ni son clavier ne sont pris.
Elle se ferme vingt secondes après la fin du tour de l'agent, ou au bout de dix
minutes sans servir ; cinq ouvertes au plus.

**La voir** : menu de la fenêtre du projet > « Voir le navigateur de l'agent ». Coupé
par défaut et à chaque redémarrage. La croix de la fenêtre la recache ; l'agent
continue dedans. « Fermer les navigateurs des agents », dans le même menu et à
l'accueil, les ferme toutes, tous projets confondus.

**Invisible, pas cachée** (`browser.rs::show`). La fenêtre reste affichée pour
Windows, voilée (`DWMWA_CLOAK`) et posée hors des moniteurs après sa création.
Jusqu'à la 0.7.14 elle était demandée hors écran **à** la création : `tao` ignore
une telle position, et elle apparaissait au milieu de l'écran, impossible à
déplacer. Mesuré le 29/12/2026, médiane et extrêmes sur dix gestes, en ms :

| | clic | saisie | capture |
|---|---|---|---|
| visible | 205 (194-241) | 478 | 621 (603-648) |
| voilée, hors écran | 208 (194-218) | 479 | 625 (610-656) |
| `SW_HIDE` | 205 (190-624) | 478 | 635 (621-917) |

Partout 60 images par seconde, minuteurs non bridés, captures à jour.

Pas d'outil pour exécuter du JavaScript : il suffirait à lire un mot de passe.
Une demande de confirmation reçoit « non », sauf `accept_dialog`. Rien ne se
télécharge. Le contenu d'une page est rendu entre deux balises, comme des données.

**Rien n'est annoncé fait qui ne l'est pas.** Un champ de fichier, figé ou
désactivé est refusé ; un champ rempli est relu. Une adresse qui ne rend aucune
page (204, téléchargement, serveur muet) est une erreur, qui rappelle que
l'ancienne page est toujours là. Un cadre d'un autre site (paiement, captcha) ne
se lit pas : la lecture commence par le dire.

**Attendre, mais pas une animation.** Après un geste, on guette les changements
de la page ; le même changement qui se répète ne compte plus. Une réponse du
serveur attendue par la page est attendue aussi, quatre secondes au plus.

**Un appareil**, c'est quatre choses ensemble : la taille, le tactile, la densité
et le nom du navigateur. Le moteur reste celui de Windows : un défaut propre à
Safari ne s'y verra pas.

## Les onglets de l'humain

- **Raccourcis** : Ctrl+T, Ctrl+W, Ctrl+Maj+T, Ctrl+Tab, Ctrl+1 à 9, Ctrl+L. Le
  moteur garde les siens : F5, Ctrl+F, zoom, F12. Dans la page, c'est
  `preview.rs::shortcut` ; dans notre barre, `previewShortcut`.
- **Restauration** : `preview-tabs.json`, dans les réglages de l'application, par
  projet. Un onglet retrouvé dort : sa page ne se charge que quand on y va.
- **Une fenêtre par projet**, et chacune n'entend que ses onglets. `emit_to` ne
  suffit pas : un `listen` sans cible reçoit tout. Passer par `src/lib/here.ts`.
- **Bureaux virtuels** (`desk.rs`) : la fenêtre naît sur le bureau de celle du
  projet. Déjà ouverte sur un autre, elle reçoit l'onglet et clignote dans la barre
  des tâches ; l'humain n'est pas emmené.
- **Popups** : demandée avec une taille (« Se connecter avec Google »), c'est la
  petite fenêtre du moteur ; sans taille, un onglet. Les deux gardent le lien avec
  la page qui les ouvre. Sans geste de l'humain, elle est refusée.
- **Sur Mac**, ni annotation vocale, ni appareils, ni outils de développement :
  notre script n'y a pas de monde à part, donc il n'y est pas posé.

### Notre script dans la page

Il vit dans un **monde isolé** : le même document que la page, d'autres variables.
Il nous parle par une fonction (`__bv`) qui n'existe que là. La page ne peut ni la
voir, ni remplacer un `fetch` dont il se servirait. Et il n'écoute que les gestes
`isTrusted` : elle ne peut pas non plus les imiter.

Le canal est reposé à chaque page, parce que changer de site change de processus.
`Runtime.enable` l'éviterait, mais une page sait le détecter.

## Les identités

Plusieurs comptes d'un même site, ouverts en même temps. Une identité est une
session à part : son dossier de navigateur, donc ses cookies, son stockage, son
cache. Celle par défaut (`id` vide) garde le dossier que le projet a toujours eu.
Code : `src-tauri/src/identity.rs`, `src/components/Identities.tsx`. Essai :
`scripts/e2e/identity.e2e.cjs`.

- **Un onglet a l'identité de sa naissance.** Changer d'identité ferme sa page et
  en ouvre une autre à la même place : ce qui y était saisi est perdu. Un lien, un
  nouvel onglet et « Dupliquer » restent dans la même.
- **Les agents** passent `identity` à n'importe quel outil `browser_*`. Une page
  par identité et par conversation ; sans rien dire, ils restent dans la dernière.
- **Le bloc `tester`** accepte `identity`. Un `account` seul s'ouvre dans
  l'identité qui lui est liée, s'il y en a une.
- **Effacer et supprimer** se font par identité. Supprimer ferme ses onglets.

**Liée à un compte du coffre, elle se reconnecte seule** (`browser::reopen`), et
revient à la page voulue. Les règles :

- seulement quand la page est celle de connexion du compte. Un champ « mot de
  passe » ailleurs (« changer mon mot de passe ») ne déclenche rien ;
- un compte refusé n'est plus retenté, jusqu'à ce que l'humain réenregistre le
  compte ou l'identité (`vault-refused.json`) ;
- un autre compte que le sien ne s'y tape pas ;
- passer par une adresse de déconnexion n'est pas une session qui expire. Un site
  qui déconnecte sans changer d'adresse ne se distingue pas : là, on reconnecte.

Le prix : un navigateur de plus en mémoire par identité ouverte. Windows seulement :
ailleurs, les dossiers ne séparent pas les sessions.

## Les profils temporaires

Une identité que l'agent crée pour un essai, et prépare lui-même : connexion,
compte, organisation, réglages, page. Le lien (`profile` du bloc `tester`) rouvre
ce profil, dans cet état. Better Vibes ne garde que son identifiant et ne sait pas
comment il a été préparé : rien de propre à un projet ici.
Essai : `scripts/e2e/profile.e2e.cjs`.

- **Les cookies de session** reçoivent une date de fin, dans le navigateur
  (`browser::outlive`), après chaque geste de l'agent : sinon ils se perdent quand
  sa page se ferme. Rien n'en sort.
- **Pas gardés** : une saisie non envoyée, et `sessionStorage`.
- **Effacé après 24 h sans servir** (`identity::sweep`), jamais tant qu'un onglet
  l'utilise. La date vit à côté du dossier (`<dossier>.used`).
- **Un lien dont le profil n'existe plus**, ou dont la page demande de se
  connecter, le dit et propose de demander à l'agent de la préparer.
- **Un `account` seul** s'ouvre dans l'identité liée, sinon dans un profil
  temporaire à lui ; jamais dans la session de l'humain.
- Absent des menus d'identité : il ne sert que par son identifiant.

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
(`docs/embeds.md`), plus `profile`, `identity` ou `account` :

    ```tester
    {"title": "La page Clients", "path": "/clients", "needs": ["web"], "account": "Admin"}
    ```

Un clic lance les serveurs arrêtés, attend qu'ils répondent (trois minutes au
plus), ouvre le navigateur intégré sur la page, et connecte si besoin. Un onglet
déjà sur cette page est repris. Au téléphone, c'est un lien : la page doit être
en ligne, ou servie sur le même Wi-Fi, et elle s'ouvre dans le navigateur du
téléphone, sans la préparation.

## Effacer les données de navigation

Même écran, sur la ligne de chaque identité. Ses cookies, sessions, stockage et
cache, pour l'humain et l'agent. Ni le coffre, ni les favoris, ni les autres
identités, ni les autres projets.

## Pour toucher à ce code

- Le client et le service ouvrent le même dossier de navigateur. WebView2 refuse
  si leurs arguments diffèrent : dans un banc, le même port de débogage (`0`) des
  deux côtés.
- `quiet.rs` écarte des sites visités ce que les greffons de Tauri y injectent.
  Sans lui, `confirm()` y vaut toujours « oui ».

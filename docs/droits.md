# Organisations, machines et droits

Qui voit quel projet, sur quelle machine, et ce qu'il peut y faire. Les règles
vivent dans la base (`supabase/access.sql`) : c'est elle le relais, et rien ne
passe d'un téléphone à un poste sans qu'elle l'ait laissé passer. Les postes
n'ont aucune liste à tenir.

## Le modèle

**Une organisation** a un propriétaire, des admins et des membres. Le
propriétaire nomme les admins ; un admin invite et retire les membres.

**Une machine** appartient à une personne (son PC : elle s'y connecte avec son
compte) ou à une organisation (elle s'appaire, et tourne sous une identité à
elle — voir plus bas).

**Un projet n'est ouvert à personne.** Celui qui tient la machine l'ouvre à une
organisation, avec un **plafond** : le niveau le plus haut qu'elle pourra
distribuer, et si les commandes peuvent l'être. Un admin de l'organisation
donne ensuite à chaque membre son **droit**, sous ce plafond.

| Niveau | Ce qu'il permet |
|---|---|
| lire | voir le projet, ses conversations, leurs images |
| écrire | envoyer une demande, ouvrir une conversation, noter, renommer |
| décider | répondre à un plan, une question, une permission, une publication |
| commandes | lancer les commandes déclarées — **à part**, jamais donné par un niveau |

Un admin voit tout ce qui est ouvert à son organisation et peut y écrire ;
« décider » et les commandes se donnent à la main, à lui comme aux autres.

Une machine peut ouvrir des projets à plusieurs organisations : aucune ne voit
ce qui est ouvert aux autres.

**Chaque demande est signée par la base** : qui l'a faite, et ses droits à cet
instant. Le poste affiche le nom dans le fil et le dit à l'agent. L'agent, lui,
tourne avec le compte Claude et l'identité git de la machine — c'est voulu.

## Où ça se règle

- **Sur le PC** (Ton compte) : rendre un projet accessible, puis l'ouvrir à une
  organisation et fixer son plafond. Rôles et invitations.
- **Dans l'app web** (celle du téléphone, qui s'ouvre aussi dans un navigateur),
  *Organisations* : membres et rôles, machines (appairage, révocation), et le
  droit de chaque membre sur chaque projet ouvert. *Mes projets* : les
  ouvertures et leurs plafonds, comme sur le PC.

## Une machine d'organisation

1. Un admin : *Organisations → Machines → Appairer une machine*. Le code vaut
   un quart d'heure et sert une fois.
2. Sur la machine : *Se connecter → Machine d'organisation*, taper le code. Ou,
   sans écran :

       better-vibes.exe --service --pair A1B2C-3D4E5

3. Cocher les projets accessibles ; un admin les ouvre à l'organisation dans
   *Mes projets*.

La machine reçoit un compte à elle. Révoquée, elle ne lit ni n'écrit plus rien,
tout de suite, et ce qu'elle publiait disparaît.

## Le service et ses fenêtres

Better Vibes tourne en deux programmes, le même exécutable sous deux rôles
(`src-tauri/src/link.rs`) :

- **le service** (`better-vibes.exe --service`) : le moteur — agents, git,
  commandes, serveur MCP — et le pont vers l'extérieur. Jamais de fenêtre ;
- **le client** (lancement normal) : les fenêtres. Il lance le service s'il ne
  tourne pas, et lui parle sans passer par internet : deux ports sur
  `127.0.0.1`, et un jeton écrit dans `service.json`, dans le dossier de
  réglages de la personne. Sans le jeton, le service ne répond pas.

Un mini PC qui sert, c'est le service sans client.

*Ton compte → Ce poste → Rester joignable sans fenêtre* : le service survit à
la fermeture des fenêtres, reste dans la zone de notification, démarre avec la
session et se met à jour seul quand personne ne travaille dessus. Sans ce
réglage, fermer la dernière fenêtre arrête tout, comme avant.

**Sans fenêtre, le travail continue.** Les demandes du téléphone et du vocal,
les commandes, les réponses aux plans. Et ce que menait la fenêtre d'un projet
— lancer une tâche, démarrer un fork, faire avancer un enchaînement,
compacter — le service le fait dans un atelier caché, monté à la demande.

**Ouvrir le projet reprend la main.** Dès qu'une fenêtre montre un projet,
l'atelier caché du service se retire. Ce qu'il menait à cet instant est repris
comme à la réouverture d'une fenêtre : une tâche en cours passe « à valider ».

**La session du compte** est tenue et renouvelée par le service ; les fenêtres
en reçoivent une copie (`src/store/remote.ts`). Se connecter ou se déconnecter
dans une fenêtre vaut pour le service.

**Le réglage de secours** : `"serviceSplit": "off"` dans `prefs.json` remet
tout dans un seul programme, comme avant. C'est aussi ce qui arrive tout seul
si le service ne démarre pas.

## Mettre en place

Dans l'ordre, sur le projet Supabase :

1. Coller `supabase/access.sql` dans le SQL Editor (après `orgs.sql` ;
   rejouable). Les comptes existants ne perdent rien : chacun voit toujours ses
   lignes, et rien n'est ouvert à personne.
2. Coller `supabase/devices.sql` (après `access.sql` ; rejouable) : les clés
   des appareils, pour la porte du poste (`docs/porte.md`).
3. Déployer les fonctions :

       supabase functions deploy voice --no-verify-jwt
       supabase functions deploy pair --no-verify-jwt

   `voice` ne lit plus avec la clé de service : elle voit la base comme celui
   qui parle. **Elle a besoin de `access.sql`** (`my_level`, `my_commands`) —
   déployer la base d'abord.
4. Publier l'app web (`mobile/`), puis l'application.

Un poste pas encore mis à jour continue de marcher : il ignore l'auteur des
demandes et les traite comme les siennes — la base, elle, a déjà vérifié.

## Sortir d'un compte partagé

Quand quelqu'un pilotait la machine d'un autre avec son compte :

1. La personne crée son compte (se connecte une fois dans l'app web).
2. Le propriétaire l'invite dans son organisation, ouvre les projets voulus et
   lui donne ses droits.
3. Elle rebranche le connecteur Claude sur **son** compte (Réglages →
   Connecteurs → Better Vibes → se déconnecter, se reconnecter).
4. Le propriétaire change son mot de passe, pour que l'ancien accès ne serve
   plus. À vérifier après coup : que le connecteur de l'autre personne, s'il
   était resté branché sur l'ancien compte, ne répond plus.

## Vérifier

    node scripts/try-all.mjs                 # dont try-access : les règles, dans un Postgres embarqué
    supabase start
    node scripts/e2e/apply-sql.mjs
    node scripts/e2e/access.e2e.mjs          # API, direct, images, vocal, appairage — vrai Supabase local
    pnpm tauri build --debug --no-bundle --config scripts/e2e/tauri.e2e.conf.json
    node scripts/e2e/desktop.e2e.mjs --agent # le service seul, appairé, piloté par une invitée
    # Avec playwright-core installé hors du dépôt (PW = son chemin) :
    node scripts/e2e/windows.e2e.cjs         # deux programmes : appels, événements, jeton, arrêt, reprise, secours
    node scripts/e2e/split.e2e.cjs           # un tour d'agent à travers le lien ; l'atelier caché prend une tâche
    node scripts/e2e/account.e2e.cjs         # « Ton compte » : la session passe au service ; ouvertures, rôles
    node scripts/e2e/session.e2e.cjs         # jeton renouvelé par le service seul ; reprise d'une session d'avant

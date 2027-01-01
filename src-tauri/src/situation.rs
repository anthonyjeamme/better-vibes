//! The **Situation**: what is true now.
//!
//! Charter §3. This is not memory — it isn't stored, it's derived from the task
//! files and the supervisor. So never stale, never to be weeded, never in
//! contradiction with reality.
//!
//! One builder, two uses: showing it in the technical panel, and injecting it
//! at the head of a turn. **It is the same text** — what you read on screen is
//! exactly what the agent will receive.

use tauri::{AppHandle, Manager};

use crate::projects::SharedStore;
use crate::services::Supervisor;
use crate::held::held;

/// Le début du contexte, et ce qui permet de le reconnaître à la relecture
/// d'un fil (`sessions::spoken`).
pub const OPENING: &str = "Tu réponds depuis better-vibes,";

/// How many open tasks we name before pointing at the folder.
///
/// The block goes out in **every** turn: past that it would cost more than it
/// returns, and a list nobody reads any more serves no one.
const MAX_TASKS: usize = 12;

/// Comment donner à l'humain de quoi essayer ce qui vient d'être fait.
const TEST: &str = r#"
Quand l'humain doit ESSAYER une page (tu viens de la changer, il doit juger),
mets dans ton dernier message un bloc de code de langue `tester`, en JSON :
```tester
{"title": "La page Tarifs", "path": "/tarifs", "needs": ["web"], "profile": "<identifiant>"}
```
Il devient un bouton « Ouvrir dans le navigateur pour tester » : un clic lance
les serveurs arrêtés et ouvre le navigateur intégré sur la page.
Une page qui demande d'être connecté, ou un état particulier, se PRÉPARE : crée un
profil avec browser_profile, amène-le toi-même au point voulu (connexion, bon
compte, bonne organisation, bons réglages), vérifie la page, et mets son
identifiant dans `profile` : le lien rouvre ce profil tel que tu l'as laissé. Sans
`profile`, la page s'ouvre dans le navigateur de l'humain, sans rien préparer.
Plus simples, si une connexion suffit : `account`, un compte du coffre, ou
`identity`, le nom d'une identité du navigateur.
`needs` : ce qui doit tourner. Le premier sert la page, `path` s'ajoute à son
adresse. Chacun est l'identifiant d'un service déclaré, ou
{"process": "<tâche>"} pour le serveur d'une tâche de process, ou
{"command": "pnpm dev --port 3105", "dir": "worktrees/x", "port": 3105} pour un
autre serveur, celui d'un worktree par exemple. Une page en ligne se donne par
"url" (https), sans `needs`. `title`, `width` et `height` sont facultatifs. Si un
serveur est arrêté, le clic le lance. Au téléphone, une page servie par ce PC
ne s'ouvre que sur le même Wi-Fi : joins aussi une capture.
Le même bloc en langue `embed` affiche la page dans le fil, en petit : seulement
si l'humain le demande.
"#;

/// A blank line **before** a block, and only if something precedes it.
///
/// The separator used to be a `\n` prefixed to the block that wanted it. When
/// the block above was absent — a project that doesn't open its tasks — the
/// separator had nothing left to separate, and `Situation :` was followed by an
/// empty line. It reads as a slot someone forgot to fill, and an agent said so.
///
/// A separator belongs to the gap, so it is the one arriving that asks for it.
fn gap(state: &mut String) {
    if !state.is_empty() {
        state.push('\n');
    }
}

/// Cut on a space, and say that it is cut.
///
/// Chopped mid-word with nothing to mark it, a description reads as a whole
/// one: `“…le contexte qu'on lui donne, ce qu'il ”` looked like a finished
/// sentence, and the agent worked from a definition that stopped in the middle
/// of a clause. The ellipsis costs one character and turns a lie into a summary.
/// The first sentence, whole.
///
/// **Better than the first ninety characters, and the difference isn't
/// cosmetic**: a sentence is a unit *someone chose*, a character count is a
/// unit we impose. Cutting by length landed on “Double implémentation ASSUMÉE
/// et tenue en parité : TypeScript dans…” — one word before the payload. A
/// short line written on purpose beats a long one cut.
///
/// Takes the first line that isn't a heading, and skips front-matter: `note` is
/// written by hand in `domains.json`, and nothing stops it from being pasted in
/// with the shape of a document.
fn lead(text: &str) -> String {
    // Front-matter is metadata, not prose, and skipping only its fences isn't
    // enough: the first “line that isn't a heading” came out as `titre: api`.
    // The whole block goes.
    let text = text.trim_start();
    let text = text
        .strip_prefix("---")
        .and_then(|rest| rest.split_once("\n---"))
        .map_or(text, |(_, after)| after);

    let body = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .unwrap_or("");

    // Sentences, until there is enough of them to mean something.
    //
    // One sentence can be four words — “The language documents are written in.”
    // — and stopping there hands over a definition with its point cut off. So
    // we keep going to the next full stop until the line carries its weight.
    const ENOUGH: usize = 60;
    let mut end = 0;
    for (i, c) in body.char_indices() {
        // A full stop **followed by a space, or ending the line**. On the stop
        // alone, `.better-vibes` and `v1.2` get cut in half.
        let after = i + c.len_utf8();
        let stops = matches!(c, '.' | '!' | '?')
            && (after == body.len() || body[after..].starts_with(' '));
        if stops {
            end = after;
            if end >= ENOUGH {
                break;
            }
        }
    }
    if end == 0 {
        end = body.len();
    }

    // A backstop, not a policy: a sentence running over three lines is still
    // better cut than let through whole, in every single turn.
    clip(&body[..end], 160)
}

fn clip(text: &str, max: usize) -> String {
    let text = text.trim();
    if text.chars().count() <= max {
        return text.to_string();
    }
    let head: String = text.chars().take(max).collect();
    let at = head.rfind(' ').unwrap_or(head.len());
    format!("{}…", head[..at].trim_end_matches([',', ';', ':', '.', ' ']))
}

/// Assembles the situation block. Short by construction: it goes out in every
/// turn, not in a report.
///
/// `conversation` : le fil pour lequel on prépare le tour. Le bloc est presque
/// entièrement commun au projet ; seul ce qui touche aux onglets de tâche en dépend.
pub fn build(app: &AppHandle, project_id: &str, conversation: &str) -> String {
    if let Ok(Some(m)) = crate::crew::member(app, conversation) {
        return crate::crew::situation(&m);
    }
    let store = app.state::<SharedStore>();
    let mut out = String::new();

    // --- where we are
    //
    // Without this marker, the agent answers like a hermetic chat: it asks
    // again which project we're talking about and ignores the vocabulary of the
    // tool it runs in. Four lines are enough to bring it in.
    if let Some(p) = held(&store).get(project_id) {
        out.push_str(&format!(
            "{OPENING} le poste de travail du projet « {} » ({}).\n\
             better-vibes tient les tâches, les captures, les services, les notes et les\n\
             domaines de ce projet : quand on dit « la tâche », « le service » ou « les\n\
             notes », c'est de ça qu'il s'agit. Le travail vit dans des fichiers du dépôt,\n\
             sous .better-vibes/.\n\n",
            p.name,
            p.path.display()
        ));
        let at = crate::layout::Layout::of(&p.path);
        if at.split() {
            let repo = &at.repo;
            // L'agent est lancé dans le conteneur : il ne lit pas de lui-même
            // les consignes que le dépôt porte.
            let rules: Vec<String> = ["CLAUDE.md", "AGENTS.md"]
                .iter()
                .filter(|f| at.repo_dir().join(f).is_file())
                .map(|f| format!("{repo}/{f}"))
                .collect();
            out.push_str(&format!(
                "Ce dossier n'est pas un dépôt : il contient le dépôt git, {repo}/, et ses\n\
                 worktrees, {}/. La config partagée avec l'équipe (services, commandes,\n\
                 tâches, agents) est dans {repo}/.better-vibes/ ; celle de l'humain (notes,\n\
                 captures, réglages) est dans .better-vibes/, hors de git, et l'emporte.\n",
                at.worktrees
            ));
            if !rules.is_empty() {
                out.push_str(&format!("Les consignes du dépôt sont à lire avant d'y travailler : {}.\n", rules.join(", ")));
            }
            out.push('\n');
        }
        if at.repo_dir().join(".git").exists() {
            out.push_str(
                "Un worktree se crée par l'outil `worktree_create`, jamais par `git worktree\n\
                 add` ni par l'outil du moteur : il irait se poser ailleurs.\n\n",
            );
        }
    }

    // --- the vocabulary
    //
    // **Above “Situation :”, and that is the point.** Zones don't change from
    // one turn to the next: they are how the project is cut up, not what is
    // happening in it. Filed under a heading that promises a current state,
    // they promised something they don't deliver — an agent read the heading,
    // found a permanent list under it, and concluded the slot hadn't been
    // filled.
    //
    // Two phrasings, because there are two situations. Where tasks are closed
    // to the agent, the list used to say “give it in `domain` when you create a
    // task” — an instruction about a tool it doesn't have, the same fault as
    // announcing tasks without their tools. But the list itself stays in both
    // cases: a taxonomy isn't something you touch, it's something you speak,
    // and knowing the project is cut into a browser, a workshop and a shell
    // serves whoever only ever talks.
    if let Ok(domains) = crate::domains::domains_read(store.clone(), project_id.to_string()) {
        if !domains.is_empty() {
            let tasks = crate::mcp::tasks_enabled(app, project_id);
            out.push_str(if tasks {
                "Zones de ce projet, à donner en `domain` quand tu crées une tâche :\n"
            } else {
                "Zones de ce projet — le vocabulaire pour dire de quoi on parle :\n"
            });
            for d in &domains {
                // `note` is written for this line. Failing that, the name,
                // which is never empty — a zone always has something to say
                // about itself, even if nobody has written the sentence yet.
                let says = [lead(&d.note), d.name.clone()]
                    .into_iter()
                    .find(|s| !s.is_empty())
                    .unwrap_or_default();
                out.push_str(&format!("  {:<12} {}\n", d.id, says));
            }
            if tasks {
                out.push_str(
                    "Plusieurs zones sur une même tâche sont normales : ce n'est pas une\n\
                     raison de la scinder. Aucune si tu ne sais pas — mieux vaut vide que faux.\n",
                );
            }
            out.push('\n');
        }
    }

    // What is true now, derived on the spot. Kept apart from the marker above so
    // we can honestly say “nothing in progress” when that's the case.
    let mut state = String::new();

    // --- tasks
    //
    // **Identifiers, not counters.** “Waiting: 3” doesn't say which: to act you
    // have to go and read `tasks/` yourself, which is one more round trip every
    // turn. One line per open task costs less than the search it avoids.
    {
        use crate::tasks::TaskState::*;

        let tasks = crate::tasks::list_of(&store, project_id);
        // Closed tasks have no business here: they ask for nothing. The order is
        // urgency's, not the file's.
        let rank = |t: &crate::tasks::Task| match t.state {
            EnCours => 0,
            Bloquee => 1,
            // Un cadrage attend un geste, et il l'attend **avant** qu'une ligne
            // soit écrite : il passe devant ce qui est déjà fait et n'attend
            // qu'un regard.
            Cadrage => 2,
            AValider => 3,
            EnAttente => 4,
            // Coupée en route : à regarder, comme un rendu, mais après lui —
            // elle n'a rien rendu du tout.
            Interrompue => 5,
            Terminee | Echouee | Annulee => 9,
        };
        let mut open: Vec<&crate::tasks::Task> = tasks.iter().filter(|t| rank(t) < 9).collect();
        open.sort_by_key(|t| rank(t));

        // The project doesn't open its tasks: we don't mention them. Announcing
        // them without giving the tools would be the worst of both — the agent
        // would know they exist and have no way to touch them.
        if crate::mcp::tasks_enabled(app, project_id) {
            gap(&mut state);
            // **La mise en garde contre les tâches du moteur est partie, et le
            // renommage qui devait la remplacer n'a pas eu lieu.**
            //
            // On voulait rendre la confusion impossible plutôt que de la
            // déconseiller : `task_create` ressemble à `TaskCreate`, donc on
            // renomme les nôtres et le problème n'existe plus. Deux faits ont
            // enterré le plan.
            //
            // D'abord, **les noms ne se ressemblent pas là où le modèle les
            // lit** : le nôtre lui arrive comme `mcp__better-vibes__task_create`,
            // déjà préfixé par le serveur. Il n'y a pas d'homonymie à casser.
            //
            // Ensuite, **la faute n'a jamais eu lieu** : zéro appel à
            // `TaskCreate`, `TaskUpdate` ou `TodoWrite` sur tous les projets de
            // cette machine et toute leur histoire. On payait cinq lignes à
            // chaque tour contre un accident que rien n'atteste.
            //
            // Et renommer aurait coûté ce qu'on refuse ailleurs : l'écran dit
            // « tâche », le dépôt dit `tasks/`, la charte dit « tâche ». Un
            // outil appelé autrement obligerait à traduire entre ce qu'on voit
            // et ce qu'on dit à l'agent — exactement ce que le vocabulaire du
            // projet existe pour éviter.
            //
            // Reste la moitié qui portait un fait plutôt qu'une peur : les
            // fichiers de tâche ne s'écrivent pas à la main.
            state.push_str(
                "Les tâches de ce projet passent par les outils `task_*` — jamais par un\n\
                 fichier écrit à la main, ils tiennent le format et le vocabulaire d'états.\n",
            );

            /* --- une tâche n'est pas du travail pour maintenant
             *
             * **Le vocabulaire des outils a été écrit pour le fil d'une tâche, et
             * il est servi à tout le monde.** Là-bas, « en_cours : tu y
             * travailles » est exact — l'agent EST l'exécutant, c'est l'objet du
             * fil. Ici, la même phrase dit le contraire de ce qu'on veut, et
             * elle est lue par quelqu'un qui vient d'écrire une tâche.
             *
             * Le résultat se voyait tous les jours : l'agent crée la tâche, la
             * passe en `en_cours`, et la fait dans la conversation. Il obéit à la
             * lettre à ce qu'il a lu — le défaut est dans ce qu'on lui a dit, pas
             * dans ce qu'il en a fait. Et `en_cours` est en trop deux fois :
             * c'est l'atelier qui l'y met en lançant (voir `run`, côté tableau).
             *
             * **Seulement hors d'un fil de tâche.** Dans `task:<id>`, l'agent est
             * bien l'exécutant, et lui dire de ne pas faire le travail serait la
             * faute exactement inverse. On sait lequel on est : le fil le dit.
             */
            if !conversation.starts_with("task:") {
                state.push_str(
                    "Une tâche que tu crées est du travail POUR PLUS TARD, pas pour ce tour-ci :\n\
                     elle attend dans le dépôt, et elle partira dans son propre fil le jour où\n\
                     on la lancera. Tu l'écris, tu ne la fais pas — et tu ne la passes pas en\n\
                     `en_cours`, c'est l'atelier qui l'y met en la lançant. Si le travail est à\n\
                     faire maintenant, ici, ne crée pas de tâche : fais-le.\n",
                );
            }
        }

        if !open.is_empty() && crate::mcp::tasks_enabled(app, project_id) {
            state.push_str("Tâches ouvertes :\n");
            for t in open.iter().take(MAX_TASKS) {
                state.push_str(&format!(
                    "  {:<10} {}  {}\n",
                    t.state.as_str(),
                    t.id,
                    clip(&t.title, 70)
                ));
            }
            if open.len() > MAX_TASKS {
                state.push_str(&format!(
                    "  … et {} autres — la liste complète est dans .better-vibes/tasks/\n",
                    open.len() - MAX_TASKS
                ));
            }
        }

        /* --- qui d'autre écrit, en ce moment même
         *
         * **La liste au-dessus ne suffit pas.** Elle porte déjà `en_cours`, mais
         * elle se lit comme un inventaire : ce qui existe dans le projet. Ce qui
         * manque est un fait sur *maintenant* — quelqu'un d'autre a les mains
         * dans le même dépôt pendant que tu travailles.
         *
         * Rapporté du terrain, et c'est ce qui a ouvert la tâche `20260805200018`
         * : « un typecheck partagé cesse d'être un signal quand un autre agent
         * écrit. En plein milieu, il m'a rendu 5 erreurs dans un fichier auquel
         * je n'avais pas touché. J'ai dû vérifier que mon propre travail n'était
         * pas en cause avant de continuer. » Le coût n'est pas l'erreur, c'est le
         * détour pour prouver son innocence — et il se paie à chaque
         * vérification.
         *
         * **On le dit, on ne l'empêche pas.** C'était le niveau 2 des trois
         * possibles : le préambule informe (ici), le résultat d'une vérification
         * pourrait s'annoter, ou la vérification pourrait attendre. Le troisième
         * rendrait la vérification fiable en faisant patienter, ce qui va contre
         * tout le reste de ce qu'on construit ; le premier ne demande aucune
         * discipline nouvelle et suffit à répondre à la seule question que
         * l'agent se posait : « est-ce que ça vient de moi ? »
         *
         * **Rien à déclarer, rien à collecter** : l'atelier sait déjà quelles
         * tâches sont `en_cours`, puisque c'est lui qui les y met. Aucun agent
         * n'a à annoncer ses chemins.
         */
        if crate::mcp::tasks_enabled(app, project_id) {
            let busy: Vec<&crate::tasks::Task> =
                tasks.iter().filter(|t| matches!(t.state, EnCours)).collect();

            // Le fil d'une tâche s'appelle `task:<id>` (voir `taskThread`, côté
            // atelier). C'est ce qui permet de dire « les autres » plutôt que
            // « celles-ci » — un agent qui se lit lui-même dans la liste des
            // voisins irait chercher un conflit avec lui-même.
            let me = conversation.strip_prefix("task:").unwrap_or_default();
            let others: Vec<&&crate::tasks::Task> =
                busy.iter().filter(|t| t.id != me).collect();

            if !others.is_empty() {
                gap(&mut state);
                state.push_str(if others.len() == 1 {
                    "Une autre tâche tourne en même temps que toi, dans le même dépôt :\n"
                } else {
                    "D'autres tâches tournent en même temps que toi, dans le même dépôt :\n"
                });
                for t in others.iter().take(MAX_TASKS) {
                    let zones = t.domain.join(", ");
                    state.push_str(&format!(
                        "  {}  {}{}\n",
                        t.id,
                        clip(&t.title, 70),
                        if zones.is_empty() {
                            String::new()
                        } else {
                            format!("  [{zones}]")
                        }
                    ));
                }
                state.push_str(
                    "\nCe n'est pas un obstacle : personne ne se verrouille, et deux agents qui\n\
                     écrivent dans des fichiers différents ne se gênent pas. Mais une\n\
                     vérification partagée — typecheck, build, tests — peut te rendre des\n\
                     erreurs qui ne sont pas les tiennes. Regarde le fichier avant de te\n\
                     croire responsable, et n'entreprends pas de réparer ce que tu n'as pas\n\
                     touché : c'est du travail en vol, pas une panne.\n",
                );
            }
        }
    }

    // --- services
    if let Ok(services) = crate::services::read(&store, project_id) {
        if !services.is_empty() {
            let sup = app.state::<Supervisor>();
            let status = crate::services::status_of(&sup, project_id, services.clone());
            let line: Vec<String> = services
                .iter()
                .zip(status.iter())
                .map(|(s, st)| {
                    // A task doesn't describe itself like a server: it isn't
                    // “stopped”, it has finished — and its code says whether
                    // that ended well or badly.
                    let task = s.kind.finishes();
                    let state = if st.running {
                        if task {
                            "en cours".to_string()
                        } else if st.ready == Some(false) {
                            "démarrage".to_string()
                        } else {
                            match st.detected_port.or(s.port) {
                                Some(p) => format!("prêt :{p}"),
                                None => "lancé".to_string(),
                            }
                        }
                    } else if task {
                        match st.last_exit {
                            Some(0) => "réussie".to_string(),
                            Some(c) => format!("échouée ({c})"),
                            None => "jamais lancée".to_string(),
                        }
                    } else {
                        "arrêté".to_string()
                    };
                    // The identifier is here because it's what `service_start`
                    // is called with: without it, the agent has to list again
                    // to find it.
                    // **« Tâche » disait deux choses dans le même préambule**, et
                    // ça s'est payé : au-dessus, une tâche est une unité de
                    // travail, un fichier avec un état, que `task_create` ouvre
                    // et que `task_set_state` fait avancer. Ici, c'était un
                    // build ou un test déclaré, qu'on lance par
                    // `service_start`. Un agent à qui l'on demande « lance les
                    // tâches » cherche donc une primitive qui n'existe pas —
                    // rapporté tel quel : « soit ça existe, soit le vocabulaire
                    // ne devrait pas l'appeler ainsi ». Il ne manquait pas
                    // d'outil, il manquait un mot libre.
                    let what = if task { "commande" } else { "service" };
                    // **La commande d'une tâche, parce que sans elle la règle
                    // est intenable.** Un service se reconnaît par sous-chaîne :
                    // `pnpm dev --host` tombe sur `pnpm dev` et part au
                    // superviseur. Une tâche se reconnaît **exactement** — et
                    // c'est le bon choix, rediriger `cargo build --release`
                    // vers `cargo build` lancerait autre chose que ce qu'on
                    // demande. Mais alors, un agent qui ne connaît que le nom
                    // `front-api-test` tape `npx jest`, rien ne l'arrête, et la
                    // tâche déclarée reste « jamais lancée » toute la session.
                    // On lui donne donc de quoi obéir : la commande, pour les
                    // tâches seulement, là où elle décide de tout.
                    if task && !s.command.trim().is_empty() {
                        format!(
                            "{} [{}] {what} {state} — {}",
                            s.name,
                            s.id,
                            clip(s.command.trim(), 60)
                        )
                    } else {
                        format!("{} [{}] {what} {state}", s.name, s.id)
                    }
                })
                .collect();
            gap(&mut state);
            state.push_str(&format!(
                "Services et commandes déclarés : {}\n",
                line.join(" · ")
            ));
            // The rule, stated where it will be read. The tool's description
            // isn't enough: it only comes into view once the tool is being
            // considered, whereas the “pnpm dev in a shell” reflex fires well
            // before that.
            // **The forbidden thing is the shell, not the launching.** It read
            // “you don't start any of these yourself”, then “use service_start”
            // — which does start them. An agent contradicts itself trying to
            // obey, or picks the half it prefers.
            state.push_str(
                "Ne lance jamais rien de déclaré depuis le shell : passe par service_start,\n\
                 avec l'identifiant entre crochets — services ET commandes, la commande\n\
                 écrite ci-dessus est exactement celle qu'il lancera. C'est le seul endroit\n\
                 qui sache ce qui tourne déjà, et une commande shell qui reprend une\n\
                 déclaration est refusée.\n",
            );
        }
    }

    // --- le shell n'est pas une salle d'attente
    //
    // **The other half of the rule above, and the half that was missing.** That
    // block forbids the shell for what is *declared* — which reads, in hollow,
    // as “anything else is fair game”. It isn't, and it cost a real release: an
    // agent ran `release.ps1` in a background shell, minutes of build and an
    // upload to R2 that nobody could see, follow or stop, *while obeying* the
    // line above to the letter. `release.ps1` isn't declared, so nothing in
    // what it read pointed at `run_start`.
    //
    // `run_start` does say it, in its own description. That isn't enough, and
    // for a sharper reason than the one stated above: tool schemas can be
    // **deferred**, and a deferred tool is a name in a list until something
    // loads it. The description then arrives after the decision it was meant to
    // inform — or never. The preamble is the only text guaranteed to be read.
    //
    // Unconditional, therefore: outside the `services` block, because a project
    // that declares nothing is exactly the one where this is easiest to get
    // wrong.
    gap(&mut state);
    state.push_str(
        "Toute commande qui dure plus de quelques secondes passe par run_start, même —\n\
         et surtout — quand rien ne la déclare : build, publication, installation,\n\
         migration. Lancée depuis le shell elle n'existe pour personne : l'appel rend\n\
         la main avant la fin, l'humain lit « terminé » alors que rien ne l'est, et il\n\
         n'a ni la sortie ni le bouton pour l'arrêter. Par run_start elle apparaît dans\n\
         le fil, avec sa sortie en direct. Mets wait à vrai quand la suite dépend du\n\
         résultat.\n",
    );

    // Dit ici et pas seulement dans la description de l'outil, pour la raison
    // ci-dessus : elle peut n'arriver qu'une fois le travail fait à la main.
    if crate::mcp::processes_enabled(app, project_id) {
        gap(&mut state);
        state.push_str(
            "Ce projet a des process : des enchaînements d'étapes déjà réglés, menés par\n\
             leurs propres agents. Quand on te demande un travail qu'un process pourrait\n\
             couvrir (un nouvel asset, par exemple), regarde process_list avant de le faire\n\
             toi-même, et s'il y en a un, lance-le avec process_start.\n",
        );
    }

    // --- le push
    //
    // **Said in the preamble for the same reason as above**: the refusal of
    // `git push` in the shell can't carry a message (see `agent::refuse`), and
    // the `push` tool may be deferred. Without this line, an agent refused
    // twice concludes that pushing is impossible and says so.
    state.push_str(
        "Pour pousser, appelle l'outil `push` : `git push` est refusé depuis le shell.\n\
         L'humain voit ce qui part, avec une relecture, et décide ; seule une réponse\n\
         qui commence par « Poussé » veut dire que c'est parti. Si l'humain t'a dit\n\
         de pousser sans lui demander, passe `autonome` à vrai : ça part seul si la\n\
         relecture ne relève rien de bloquant, sinon tu reçois quoi corriger.\n",
    );

    // --- les commandes lancées
    //
    // **C'est le filet de sécurité de tout le dispositif.** Une commande
    // détachée annonce sa fin en se glissant dans le tour en cours — mais un
    // tour se termine, souvent quelques secondes après le lancement, et il n'y a
    // alors plus rien où se glisser. Le préambule, lui, part à chaque tour :
    // ce qui est arrivé trop tard pour être dit est ici, et n'a réveillé
    // personne pour autant. Ni tiré, ni poussé.
    //
    // Séparé des services parce que ce n'en sont pas : rien ne les déclare, ils
    // n'ont pas de port, et on ne les relance pas. Les confondre ferait chercher
    // dans `services.json` un identifiant qui n'y sera jamais.
    {
        let sup = app.state::<Supervisor>();
        let runs = crate::runs::recent(&sup, project_id);
        if !runs.is_empty() {
            let line: Vec<String> = runs
                .iter()
                .map(|(id, name, code)| {
                    let state = match code {
                        None => "en cours".to_string(),
                        Some(0) => "terminée (0)".to_string(),
                        Some(c) => format!("ÉCHOUÉE ({c})"),
                    };
                    format!("{name} [{id}] {state}")
                })
                .collect();
            gap(&mut state);
            state.push_str(&format!("Commandes lancées : {}\n", line.join(" · ")));
            state.push_str(
                "Leur sortie se lit avec service_logs et cet identifiant.\n",
            );
        }
    }

    // --- ce qui se livre
    //
    // **Rien n'est interrogé ici, et c'est la contrainte qui dessine le bloc.**
    // Ce texte part à chaque tour : un appel au fournisseur ferait payer un
    // aller-retour réseau à chaque message, et un Vercel lent retarderait la
    // conversation elle-même. On ne lit donc que ce qui est gratuit — le fichier
    // des cibles, et ce que le guetteur a laissé en mémoire.
    //
    // Conséquence assumée : on ne dit jamais « où en est main » de nous-mêmes.
    // C'est `deploy_watch` qui va regarder, et lui seul.
    {
        let targets = crate::deploys::load(&store, project_id);
        if !targets.is_empty() {
            gap(&mut state);
            let line: Vec<String> = targets
                .iter()
                .map(|t| {
                    // L'identifiant parce que c'est ce que `deploy_watch`
                    // demande quand il y a plusieurs cibles — même raison
                    // qu'au-dessus pour les services. Le nom porte déjà le flux
                    // suivi : une cible **est** un flux, il n'y a rien à
                    // détailler à côté.
                    format!("{} [{}]", t.name, t.id)
                })
                .collect();
            state.push_str(&format!("Cibles de déploiement : {}\n", line.join(" · ")));
            // **Dit ici et pas seulement dans la description de l'outil.** Un
            // schéma d'outil peut être différé — il n'arrive alors qu'une fois
            // l'outil envisagé, donc après la décision qu'il devait éclairer.
            // Le réflexe à prendre est au moment du push, pas après.
            state.push_str(
                "Après un push, appelle `deploy_watch` avec la cible : le push rend la\n\
                 main tout de suite, le build dure des minutes et finit chez le fournisseur.\n\
                 Sans ça, personne ne t'annoncera qu'il a cassé — et « poussé » n'est pas\n\
                 « livré ».\n",
            );

            let watched = crate::deploys::recent(project_id);
            if !watched.is_empty() {
                let line: Vec<String> = watched
                    .iter()
                    .map(|w| {
                        let said = match w.outcome.as_str() {
                            "" if w.deployment.is_empty() => "j'attends".to_string(),
                            "" => "en cours".to_string(),
                            "ready" => "réussi".to_string(),
                            "error" => "ÉCHOUÉ".to_string(),
                            "canceled" => "annulé".to_string(),
                            "none" => "rien n'est parti".to_string(),
                            "timeout" => "toujours en cours, délai dépassé".to_string(),
                            "unreachable" => "illisible — le fournisseur n'a pas répondu".to_string(),
                            other => other.to_string(),
                        };
                        format!("« {} » {said}", w.name)
                    })
                    .collect();
                state.push_str(&format!("Déploiements surveillés : {}\n", line.join(" · ")));
                // Le journal d'un échec se relit tant que le guet est là : c'est
                // exactement le cas où le verdict est tombé hors de tout tour, et
                // où l'agent l'apprend ici plutôt qu'en direct.
                if watched.iter().any(|w| w.outcome == "error") {
                    state.push_str(
                        "Le journal d'un build cassé se lit avec `deploy_log` et l'identifiant du\n\
                         déploiement.\n",
                    );
                }
            }
        }
    }

    // --- unsorted captures
    //
    // **The word was never explained**, and an agent said so: of everything in
    // this block it was the only term it couldn't guess the referent of. A bare
    // count named nothing and offered nothing.
    //
    // There is no capture tool, so we do what we do for the notes: say what it
    // is and where it lives, and let it go and read if the question calls for
    // it. Announcing a number it can neither open nor sort would be the fault
    // we've just fixed twice.
    if let Ok(captures) = crate::captures::captures_list(store.clone(), project_id.to_string()) {
        if !captures.is_empty() {
            gap(&mut state);
            // **`captures.md`, not `captures/`.** The folder holds the images;
            // the file is the readable index, append-only. Pointed at the
            // folder, the agent finds PNGs and nothing to read — which is what
            // the first version of this line did.
            state.push_str(&format!(
                "Captures non triées : {} — une remarque et le contexte attrapé avec elle\n\
                 (l'endroit visé, une photo). Le fil lisible est .better-vibes/captures.md,\n\
                 les photos à côté. Elles attendent un humain : va les lire si la question\n\
                 s'y rapporte, ne les devine pas.\n",
                captures.len()
            ));
        }
    }

    // --- the arbiter
    //
    // Some decisions aren't taken in front of the screen where they come up. A
    // two-person project often has **one** technical arbiter, and someone else —
    // a product owner, say — can perfectly well drive an agent all day without
    // ever having to settle a data schema or a library choice.
    //
    // The instruction already existed, but only in the touch-up prompt
    // (`fixPrompt`): it said to stop at architecture. What was missing is **who
    // it is addressed to** — the agent stopped and asked the person present, who
    // isn't necessarily the one who decides.
    //
    // Declared at project level, so versioned: the rule is the same for
    // everyone, including the arbiter themselves, for whom it simply has no
    // effect. We don't try to know who is typing.
    {
        let settings = crate::settings::settings_read(store.clone(), project_id.to_string());
        if let Some(who) = settings.get("arbiter").map(|s| s.trim()).filter(|s| !s.is_empty()) {
            // The channel depends on what's open. Asking an agent without the
            // tool for a task would be an impossible instruction — and nothing
            // wears trust down faster than an order you can't follow.
            let how = if crate::mcp::tasks_enabled(app, project_id) {
                "Tu t'arrêtes, et tu ouvres une tâche en `bloquee` avec `task_create` puis\n\
                 `task_set_state`, contenant ce qui coince et ce que tu ferais. Elle vit\n\
                 dans le dépôt : c'est par là qu'elle arrivera sous ses yeux."
            } else {
                "Tu t'arrêtes, et tu écris ce qui coince et ce que tu ferais, pour que ce\n\
                 soit transmissible tel quel."
            };
            gap(&mut state);
            state.push_str(&format!(
                "Arbitre technique de ce projet : {who}.\n\
                 Les décisions structurelles — architecture, dépendances, schéma de\n\
                 données, choix de bibliothèque, découpage des domaines — ne se prennent\n\
                 pas dans cette conversation. {how}\n\
                 Ce n'est pas un échec et ce n'est pas une permission qu'on te retire :\n\
                 c'est la bonne réponse quand la question dépasse ce qu'on t'a demandé.\n"
            ));
        }
    }

    if state.is_empty() {
        state.push_str("Rien en cours.\n");
    }
    out.push_str("Situation :\n");
    out.push_str(&state);

    // --- project notes
    //
    // We give **the path, not the content**. Injecting the file every turn
    // truncated it as soon as it grew, cost tokens even when it wasn't useful,
    // and froze it at the moment of sending. An agent can read a file: better to
    // tell it where the file is.
    if let Ok(notes) = crate::notes::read_notes(store.clone(), project_id.to_string()) {
        if !notes.trim().is_empty() {
            out.push_str(
                "\nNotes en vrac de l'utilisateur : .better-vibes/notes.md — idées, bugs,\n\
                 envies. Va les lire quand la question s'y rapporte, ne les devine pas.\n",
            );
        }
    }

    // --- le plan
    //
    // **Dit ici, pas seulement dans l'outil.** `ask` a été retiré faute
    // d'appels : zéro sur 93 460 réponses. Une description d'outil se perd
    // dans la liste ; une ligne de situation se lit à chaque tour. Le plan est
    // le geste qu'on veut voir revenir, alors il a les deux.
    //
    // **Sauf quand le projet les a coupés** (`plans` = `off`) : la consigne
    // s'inverse, sans quoi l'agent continuerait d'en proposer pour rien.
    if crate::mcp::plans_off(&crate::settings::read(&store, project_id)) {
        out.push_str(
            "\nPas de plan à faire valider dans ce projet : l'humain les a désactivés.\n\
             N'appelle pas l'outil `plan` et n'attends aucun « validé » — enchaîne\n\
             directement. Quand tu dois choisir à sa place, prends l'option la plus\n\
             sûre et dis-la dans ton dernier message.\n",
        );
    } else {
        out.push_str(
            "\nUn plan se propose par l'outil `plan` de better-vibes, jamais dans ton\n\
             message : quand l'humain en demande un, et de toi-même avant un travail\n\
             qui touche plusieurs fichiers ou t'oblige à choisir à sa place. Il attend\n\
             sa réponse ; tu ne codes qu'après un « validé ».\n",
        );
    }

    // --- montrer une image
    //
    // Le fil reconnaît les chemins d'images qu'un agent écrit et les montre en
    // vignettes, au PC et au téléphone (`lib/agentImages`). Encore faut-il
    // qu'il les écrive : sans cette ligne, il décrit la capture qu'il vient de
    // prendre au lieu de la donner.
    out.push_str(
        "\nPour montrer une image à l'humain (capture, rendu), écris son chemin dans\n\
         ton message — entier et relatif à la racine du projet\n\
         (`.better-vibes/captures/x/apres.png`), jamais le nom seul ; absolu si le\n\
         fichier est hors du projet. Entre accents graves, ou\n\
         `![légende](chemin)`. Le fil l'affiche en vignette, au PC comme au\n\
         téléphone ; inutile de la décrire en plus.\n",
    );

    // --- montrer une page
    //
    // Même raison que l'image au-dessus : ce qui n'est pas dit ici, personne ne
    // l'écrit. Le format entier est dans `docs/embeds.md` ; ceci suffit à s'en
    // servir (`src/lib/embed.ts`).
    out.push_str(TEST);

    // --- le navigateur intégré
    //
    // Les comptes par leur nom, avec leur consigne : c'est avant d'agir qu'elle
    // sert, et la description d'un outil peut n'arriver qu'après.
    if crate::cdp::available() {
        out.push_str(
            "\nTu peux ouvrir et manipuler une page toi-même avec les outils `browser_*` :\n\
             browser_open, puis browser_read, browser_act, browser_screenshot,\n\
             browser_console. Vérifie ainsi ce que tu changes à l'écran avant de le dire\n\
             fait. Ta page partage les connexions de l'humain dans ce projet, et se ferme\n\
             à la fin de ton tour. Pour voir la version téléphone : browser_open avec\n\
             device \"iphone\" ou \"android\".\n",
        );
        let accounts = crate::vault::list(app, project_id);
        if !accounts.is_empty() {
            out.push_str("Comptes du coffre, pour browser_login quand la page demande de se connecter :\n");
            for a in &accounts {
                let note = if a.note.is_empty() { String::new() } else { format!(" — consigne : {}", a.note) };
                out.push_str(&format!("- « {} » ({}){note}\n", a.name, a.url));
            }
        }
        // Une seule identité ne se choisit pas : rien à dire.
        let (temps, who): (Vec<_>, Vec<_>) = crate::identity::list(app, project_id).unwrap_or_default().into_iter().partition(|i| i.temp);
        let mine: Vec<_> = temps.iter().filter(|i| !conversation.is_empty() && i.conversation == conversation).collect();
        if !mine.is_empty() {
            out.push_str("Profils temporaires que tu as préparés ici (`identity` des outils browser_*, `profile` du bloc `tester`) :\n");
            for i in &mine {
                out.push_str(&format!("- « {} » : {}\n", i.name, i.id));
            }
        }
        if who.len() > 1 {
            out.push_str(
                "Identités du navigateur : des sessions séparées, plusieurs comptes ouverts à la fois sur\n\
                 un même site. Paramètre `identity` des outils browser_*, champ `identity` du bloc `tester` :\n",
            );
            for i in &who {
                let link = accounts.iter().find(|a| a.id == i.account);
                let link = link.map(|a| format!(" — liée au compte « {} », sa session se rouvre seule", a.name)).unwrap_or_default();
                let first = if i.id.is_empty() { " (celle par défaut)" } else { "" };
                out.push_str(&format!("- « {} »{first}{link}\n", i.said()));
            }
        }
    }

    // --- comment on parle ici
    //
    // **Une contrainte d'affichage, dite comme telle.** Le fil replie tout ce
    // qu'un agent écrit entre deux outils et ne laisse ouvert que son dernier
    // message (`finalAgentAt`, côté rendu). Sans le savoir, il écrit chaque
    // paragraphe comme s'il allait être lu — et il annonce, il commente, il
    // récapitule, pour un lecteur qui ne verra qu'une ligne repliée. Lui dire
    // où va son texte suffit à ce qu'il arrête, et ça vaut mieux que de lui
    // interdire d'écrire : ce qui doit être dit reste dit, à un seul endroit.
    //
    // **« Court » sans dire comment, et l'agent tasse.** La consigne ne disait
    // que la longueur visée. Il y a deux façons de l'atteindre — enlever des
    // idées, ou en serrer plusieurs par phrase — et le modèle prend la seconde,
    // parce qu'elle ne lui fait rien perdre. Le message tient à l'écran et il
    // se relit trois fois. Rapporté tel quel : « je relis plusieurs fois et je
    // comprends pas trop, des choses semblent mélangées, on passe du coq à
    // l'âne » — avec la verbosité jugée correcte, ce qui désigne la densité et
    // pas la longueur.
    //
    // D'où les quatre règles de forme : elles disent comment raccourcir, et
    // elles ferment la porte au tassement. La plus utile est la dernière —
    // ajouter à la fin ce qu'on a trouvé à côté, sous son propre titre. C'est
    // là que naissait le coq-à-l'âne : une question posée, une réponse, puis un
    // second sujet collé dans le même paragraphe sans rien qui le signale.
    //
    // Le dernier paragraphe est le contrepoids, et il n'est pas décoratif : une
    // consigne de brièveté seule s'obtient en cachant les ennuis. On demande
    // court, pas lisse.
    //
    // **Ce qui est demandé passe avant « court ».** Boris a écrit « rédige moi
    // la réponse puis fait les dév 2 et 3 » : l'agent a fait les dév, et la
    // réponse au client n'est venue qu'à la troisième demande. « Enlève des
    // idées » et « sur une ligne » ne disaient pas ce qui ne s'enlève jamais ;
    // un texte à rédiger est long, il partait le premier. D'où la phrase de
    // tête : tout ce qui est demandé, dans l'ordre, et ce qui est destiné à
    // l'humain en entier dans le dernier message. « Court » ne vaut plus que
    // pour ce qu'il y a autour. Une règle corrigée plutôt qu'une ajoutée à côté,
    // qui l'aurait contredite.
    out.push_str(
        "\n---\n\n\
         Fais tout ce que l'humain demande, dans l'ordre demandé, sans sauter\n\
         d'étape. Ce qui lui est destiné — texte à rédiger, réponse, liste,\n\
         question — va en entier dans ton dernier message : c'est le seul qu'il\n\
         lit, et rien de ce qu'il a demandé n'est du bruit.\n\n\
         Ce que tu écris pendant que tu travailles est replié dans le fil : personne\n\
         ne le lit. Seul ton dernier message reste ouvert, et c'est le seul qu'on\n\
         lise. Alors n'annonce pas ce que tu vas faire, ne commente pas ce que tu\n\
         viens de faire, ne récapitule pas ce qui est déjà à l'écran — les commandes\n\
         lancées, les fichiers touchés et les tests passés sont déjà dans le fil, les\n\
         redire ne les rend pas plus vrais.\n\n\
         Autour de ça, ce dernier message est court, et court s'obtient en ENLEVANT\n\
         des idées, jamais en les tassant. Trois idées serrées dans un paragraphe se relisent\n\
         trois fois ; deux idées dans deux paragraphes se lisent une fois.\n\n\
         Commence par ce qu'il a demandé. Une idée par paragraphe.\n\
         Le fait avant l'interprétation. Aucun mot ni aucune image que l'humain ne\n\
         t'ait vu employer — s'il te faut une comparaison, nomme aussi la chose. Ce\n\
         que tu as trouvé à côté va à la fin, sous un titre qui le dit.\n\n\
         Pas de préambule, pas de plan, pas de récapitulatif de ce qu'on vient de\n\
         vivre ensemble.\n\n\
         Court ne veut pas dire lisse. Un test rouge, une hypothèse que tu n'as pas\n\
         vérifiée, une partie du travail que tu n'as pas faite, un choix qui engage la\n\
         suite : ça se dit, même si ça rallonge. Ce qu'on coupe, c'est le bruit, pas\n\
         la mauvaise nouvelle.\n",
    );

    out
}

/// **`async` is mandatory.** The situation queries the real state of services,
/// so it opens one connection per port. On the main thread, that's a freeze.
///
/// `conversation` est facultatif : le panneau Technique montre le bloc du
/// projet, hors de tout onglet.
#[tauri::command]
pub async fn situation(
    app: AppHandle,
    project_id: String,
    conversation: Option<String>,
) -> Result<String, String> {
    let conv = conversation.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || build(&app, &project_id, &conv))
        .await
        .map_err(|e| format!("situation interrompue : {e}"))
}

// La liste des outils (`mcp.rs`) est un seul `json!`, et il a grandi.
#![recursion_limit = "256"]

mod about;
mod agent;
mod agentfile;
mod attachments;
mod avatar;
mod bookmarks;
mod browser;
mod identity;
mod captures;
mod cdp;
mod crew;
mod claude;
mod commands;
mod conversations;
mod deploys;
mod desk;
mod device;
mod documents;
mod domains;
mod embed;
mod envfiles;
mod files;
mod fsx;
mod icon;
mod worktrees;
mod inboxes;
mod git;
mod gate;
mod tunnel;
mod held;
mod jobs;
mod jsonfile;
mod layout;
mod keepalive;
mod link;
mod links;
mod favicons;
mod mcp;
mod mcpconf;
mod mem;
mod migrate;
mod notes;
mod plan;
mod prefs;
mod preview;
mod process;
mod projects;
mod purge;
mod review;
mod runs;
mod scan;
mod quiet;
mod secrets;
mod service;
mod services;
mod sessions;
mod settings;
mod trust;
mod shellpath;
mod shots;
mod situation;
mod tasks;
mod usage;
mod vault;
mod vigil;
mod voice;
mod watch;
mod windows;

use std::sync::Mutex;
use tauri::Manager;

/// Nomme chaque commande au moment où elle prend le fil de l'interface.
///
/// **Un seul endroit plutôt que quatre-vingt-quinze.** Toutes les commandes
/// passent par ce goulot — c'est le propre du répartiteur que `generate_handler!`
/// fabrique — et on l'entoure au lieu d'aller poser un chronomètre dans chaque
/// fonction. Une instrumentation qu'il faut penser à ajouter est une
/// instrumentation qui manquera précisément là où personne n'a regardé.
///
/// Le garde vit le temps de l'appel : pour une commande synchrone, tout son
/// travail ; pour une `async`, le seul temps de la confier. Voir `watch::enter`,
/// qui explique pourquoi c'est la bonne mesure.
fn watched<R, F>(handler: F) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static
where
    R: tauri::Runtime,
    F: Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        let name = invoke.message.command().to_string();
        let _frame = watch::enter(&name);
        handler(invoke)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // **En tout premier, avant qu'aucun fil ne soit lancé.**
    //
    // Une application ouverte au Finder reçoit un `PATH` de quatre dossiers
    // système : ni `node`, ni `pnpm`, ni ce qu'un gestionnaire de versions a
    // installé. On l'a d'abord constaté sur Node, puis sur `pnpm` au démarrage
    // d'un service — c'est notre environnement qui est pauvre, pas nos
    // recherches qui sont mauvaises. Réparé ici, tout ce qui lance un processus
    // en hérite sans avoir à le savoir. Voir `shellpath.rs`.
    shellpath::repair();

    let builder = tauri::Builder::default();

    // Le rôle de ce processus (`link.rs`). `--service` se sait dès la ligne de
    // commande ; le reste — client d'un service, ou tout seul — se décide une
    // fois les réglages lisibles, dans `setup`.
    let as_service = link::wants_service(std::env::args().skip(1));
    if as_service {
        link::set_role(link::Role::Service);
    }
    // Pour les bancs d'essai seulement : regarder dans la fenêtre du service.
    // Il hérite de l'environnement du client qui le lance, donc du même port
    // de débogage — deux navigateurs sur un port, un seul répond.
    //
    // Rien de neuf pour qui voudrait s'en servir : WebView2 lit déjà cette
    // variable d'environnement tout seul. On ne fait que la séparer en deux.
    if as_service {
        if let Ok(port) = std::env::var("BV_SERVICE_DEBUG_PORT") {
            std::env::set_var(
                "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                format!("--remote-debugging-port={port}"),
            );
        }
    }

    /* **Un seul better-vibes, et le deuxième lancement ouvre une fenêtre.**
     *
     * Rien n'empêchait de lancer l'application deux fois, et le 28 août ça a
     * coûté une session : deux processus, deux plafonds d'agents au lieu d'un,
     * la mémoire de la machine demandée deux fois, et deux guetteurs écrivant
     * dans le même fichier de journal sans qu'on puisse les distinguer. La
     * réunion en un seul processus est ce qui rend le plafond de `agent::reclaim`
     * vrai — sinon il compte pour la moitié de ce qui tourne.
     *
     * On ne se contente pas de remonter la fenêtre existante : quelqu'un qui
     * relance l'application veut une fenêtre, et il l'obtient. Elle est
     * seulement dans le processus qui existe déjà.
     *
     * **En publié seulement.** Le verrou porte l'identifiant de l'application,
     * et il est le même en développement : branché partout, lancer
     * `tauri dev` sur better-vibes réveillerait la fenêtre de la version
     * installée et rendrait le projet impossible à travailler sur lui-même.
     * C'est le seul endroit du code où la version de développement se comporte
     * exprès autrement, et ça se paie : ce chemin-ci n'est jamais éprouvé
     * pendant qu'on développe.
     *
     * Premier greffon posé, comme la documentation l'exige : ce qui s'enregistre
     * avant lui tournerait dans le processus qu'on est en train de renvoyer. */
    //
    // **Pas pour le service.** Il porte le même identifiant que le client qui
    // le lance : sous ce verrou, il se rendrait à lui au lieu de démarrer. Il a
    // le sien — un seul service répond sur la carte (`link::serve`).
    #[cfg(not(debug_assertions))]
    let builder = if as_service {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        // Sur son propre fil : construire une webview depuis le fil qui appelle
        // est ce qui a donné des fenêtres blanches et figées ailleurs dans ce
        // fichier, et personne n'attend le retour de celui-ci.
        let app = app.clone();
        std::thread::spawn(move || {
            if let Err(e) = windows::another_launcher(&app) {
                log::error!("[coquille] second lancement, fenêtre refusée : {e}");
            }
        });
        }))
    };

    // Le démarrage avec la session, pour un poste qui reste joignable sans
    // fenêtre (`service`). Rien n'est inscrit tant qu'on ne l'a pas demandé.
    let builder = builder.plugin(tauri_plugin_autostart::init(
        tauri_plugin_autostart::MacosLauncher::LaunchAgent,
        Some(vec!["--service"]),
    ));

    // La mémoire des fenêtres n'a rien à garder d'un service qui n'en montre
    // aucune — et lui, qui vit plus longtemps que le client, réécrirait à son
    // arrêt un état périmé par-dessus celui des vraies fenêtres.
    let window_state = !as_service;

        // Position and size remembered per window label — so per project.
        // Above all NOT the VISIBLE flag: if the process is killed while the
        // window is closing, the “hidden” state gets saved and the window comes
        // back invisible on the next launch. We've lived it.
    let builder = if window_state {
        builder.plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .build(),
        )
    } else {
        builder
    };

    builder
        .plugin(quiet::Quiet(tauri_plugin_dialog::init()))
        // Updates: one address to know, one signed manifest. Without it, every
        // fix means sending an installer out by hand.
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(quiet::Quiet(tauri_plugin_opener::init()))
        .setup(move |app| {
            /* **Le service n'a pas sa place dans le Dock.**
             *
             * Sur Mac, le service est un second processus du même .app : sans
             * consigne, le Dock lui donne sa propre icône — better-vibes
             * apparaissait deux fois dans la barre, et une de plus parmi les
             * apps récentes. « Accessoire » : il tourne, il peut avoir son
             * icône de notification, mais ni Dock ni Cmd-Tab. Le client, lui,
             * reste l'application qu'on voit. */
            #[cfg(target_os = "macos")]
            if link::role() == link::Role::Service {
                let _ = app
                    .handle()
                    .set_activation_policy(tauri::ActivationPolicy::Accessory);
            }

            /* **Le journal existe aussi en version installée.**
             *
             * Il était réservé au développement, et c'est exactement l'inverse
             * de ce qu'il faut : en développement on a la console sous les
             * yeux. C'est l'application installée qui tombe sans témoin — on a
             * cherché la trace d'un plantage à quatre fenêtres et il n'y avait
             * rien à lire, parce qu'il n'y avait rien d'écrit.
             *
             * `Info` ici, `Warn` là-bas : le développement raconte tout, la
             * version publiée ne garde que ce qui compte le jour où quelque
             * chose ne va pas. Treize kilo-octets sur trois jours au niveau
             * `Info` — la retenue n'est pas une question de place, c'est qu'un
             * journal qu'on ne peut pas lire d'un coup d'œil ne se lit pas. */
            app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    .level(if cfg!(debug_assertions) {
                        log::LevelFilter::Info
                    } else {
                        log::LevelFilter::Warn
                    })
                    /* **L'heure de l'humain, pas celle de Greenwich.**
                     *
                     * Le greffon date en UTC par défaut, et on l'a payé : un
                     * gel signalé par Windows à 16 h 08 se cherchait à
                     * 14 h 08 dans le journal, deux heures plus tôt, dans des
                     * lignes qui parlaient d'autre chose. Un journal qu'on ne
                     * peut aligner ni sur l'observateur d'événements, ni sur
                     * la date des fichiers, ni sur le souvenir de celui qui
                     * était devant l'écran, ne sert qu'à moitié — et la
                     * moitié qui manque est celle du jour où ça casse. */
                    .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                    /* **Le journal s'effaçait lui-même, et il l'a fait le
                     * 9 septembre pendant le gel qu'on cherchait à lire.**
                     *
                     * Le greffon coupe à quarante kilo-octets et sa stratégie
                     * par défaut, `KeepOne`, ne renomme rien : elle **supprime**
                     * le fichier plein. Or un gel écrit tout seul : le guetteur
                     * répète toutes les quinze secondes, trente-quatre minutes
                     * de gel font vingt-cinq kilo-octets de la même phrase, et
                     * ça suffit à passer le seuil. Le fichier qu'on a ouvert
                     * commençait à 16 h 21, en plein gel commencé à 15 h 57 :
                     * les lignes d'avant — les seules qui pouvaient nommer la
                     * cause — avaient été détruites par le symptôme.
                     *
                     * `KeepSome(3)` renomme au lieu d'effacer, et deux cents
                     * kilo-octets laissent la place à un gel entier sans même
                     * couper. Le guetteur, de son côté, espace maintenant ses
                     * répétitions : voir `watch::AGAIN_MAX`. Les deux ensemble,
                     * parce qu'un seul des deux se ferait battre par un gel un
                     * peu plus long. */
                    .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(3))
                    .max_file_size(200_000)
                    .build(),
            )?;

            // Avant d'ouvrir la porte et le serveur MCP : un second service ne
            // doit rien écrire de ce que le premier tient.
            if as_service && link::already_serving(app.handle()) {
                std::process::exit(0);
            }

            let store = projects::Store::load(app.handle())?;
            app.manage(Mutex::new(store));
            app.manage(windows::WindowMap::default());
            let boot = service::Boot::from_args();
            let quiet = boot.background;
            app.manage(boot);

            /* **Seul, client, ou service.**
             *
             * Un lancement normal cherche le service et le lance s'il manque ;
             * joint, ce processus ne porte que des fenêtres. Injoignable — ou
             * écarté par le réglage de secours —, il fait tout lui-même, comme
             * l'application l'a toujours fait. Voir `link.rs`. */
            let mut welcome = None;
            if !as_service && prefs::get(app.handle(), link::SPLIT) != "off" {
                welcome = link::connect(app.handle());
                if welcome.is_some() {
                    link::set_role(link::Role::Client);
                } else {
                    log::warn!("[lien] pas de service : ce processus fait tout");
                }
            }
            let engine = link::engine_here();
            app.manage(agent::AgentState::default());
            app.manage(services::Supervisor::default());
            match welcome {
                // Le serveur MCP tourne dans le service ; d'ici on n'en garde
                // que l'adresse.
                Some(w) => app.manage(mcp::stub(w.mcp_port)),
                None => app.manage(mcp::start(app.handle().clone())?),
            };
            // La porte : là où tourne le moteur, et seulement là (`gate.rs`).
            if engine {
                if let Err(e) = gate::open(app.handle()) {
                    log::warn!("[porte] {e}");
                }
            }
            if as_service {
                let mcp = app.state::<mcp::McpServer>().port;
                if let Err(e) = link::serve(app.handle(), mcp) {
                    // Un service tourne déjà : celui-ci n'a rien à faire.
                    log::warn!("[lien] {e}");
                    std::process::exit(0);
                }
            }

            /* La session précédente est-elle partie proprement ?
             *
             * Posé **avant** l'ouverture de la fenêtre : c'est un fait sur le
             * lancement, pas sur ce qu'on affiche. Et lu avant d'être réécrit,
             * sinon on efface la preuve qu'on cherchait. */
            // Après le journal, jamais avant : un crochet qui écrit dans un
            // journal qui n'existe pas encore écrit dans le vide.
            vigil::watch_panics();

            // Une ligne par session morte : deux fenêtres peuvent être tombées
            // ensemble, et n'en nommer qu'une laisserait croire que l'autre va
            // bien. Sur une seule ligne chacune — le message d'avant traînait
            // des tunnels d'espaces hérités d'un littéral coupé en trois, qui
            // rendaient le journal illisible là où il compte le plus.
            for who in vigil::arm(app.handle()) {
                log::warn!(
                    "[vigil] la session précédente ({who}) ne s'est pas arrêtée normalement : \
                     plantage, arrêt forcé, ou mémoire épuisée. Ce qui suit est un nouveau départ."
                );
            }

            /* Le guetteur du fil de l'interface.
             *
             * Après le journal, comme le crochet de panique, et pour la même
             * raison : il n'a qu'un moyen de parler. Avant la fenêtre, parce
             * qu'une ouverture qui gèle est un gel comme un autre — et celui-là
             * n'a jamais eu de témoin. */
            watch::start(app.handle().clone());

            /* Les enfants que la session d'avant n'a pas pu tuer.
             *
             * Sous Windows le Job Object l'a déjà fait, avant même qu'on arrive
             * ici. Ailleurs il n'existe rien de tel, et un arrêt forcé laisse
             * derrière lui des agents et des serveurs que plus personne ne
             * réclame. Voir `jobs`. */
            if engine {
                jobs::reap();
            }

            /* Le recyclage des agents oubliés.
             *
             * Un agent est un cache, et il le disait depuis toujours — mais rien
             * ne les fermait jamais. Douze fils ouverts dans la journée, c'était
             * douze processus Node vivants jusqu'au soir, et deux better-vibes
             * ouverts ont fini par épuiser la mémoire de la machine : les deux
             * interfaces figées ensemble, dix-sept minutes. Voir `agent::reclaim`. */
            if engine {
                agent::sweep(app.handle().clone());
                // Les modèles de Codex, demandés en arrière-plan pour que le
                // sélecteur du premier fil les ait sans l'attendre.
                agent::warm_offers(app.handle());
            }

            /* Le ménage de `.better-vibes/` : journaux d'exécution, fils fermés,
             * images que plus rien ne cite. Au démarrage parce que rien ne
             * tourne encore — voir `purge`. */
            if engine {
                purge::sweep(app.handle());
                identity::sweep(app.handle().clone());
            }

            /* Le service d'abord : c'est lui qui doit porter le pont vers
             * l'extérieur, et le premier arrivé prend les verrous. Une erreur
             * ici n'empêche pas d'ouvrir l'application — une fenêtre visible
             * reprendra le pont, comme avant qu'il existe. */
            if engine {
                if let Err(e) = service::open(app.handle()) {
                    log::error!("[service] fenêtre de service refusée : {e}");
                }
                service::start(app.handle());
                // Après la fenêtre de service : c'est elle qui ouvre les fils.
                inboxes::start(app.handle().clone());
            }

            // `--background` : lancé avec la session, pour travailler, pas pour
            // être regardé. L'icône de notification ouvre une fenêtre.
            if !quiet && !as_service {
                windows::open_launcher_window(app.handle(), windows::LAUNCHER)?;
            }
            Ok(())
        })
        .invoke_handler(link::routed(watched(tauri::generate_handler![
            gate::gate_trust_set,
            gate::gate_reply,
            gate::gate_port,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tunnel::tunnel_status,
            projects::list_projects,
            projects::get_project,
            projects::add_project,
            projects::touch_project,
            projects::pick_project,
            projects::set_project_status,
            projects::rename_project,
            projects::set_project_group,
            projects::rename_project_group,
            projects::forget_project,
            projects::reveal_in_explorer,
            projects::reveal_file,
            projects::open_file,
            files::project_files,
            files::project_dir,
            projects::open_external,
            links::links_list,
            links::link_write,
            links::link_remove,
            links::links_reorder,
            favicons::link_favicon,
            attachments::attachment_write,
            attachments::pick_files,
            captures::capture_create,
            captures::captures_list,
            captures::capture_shot,
            captures::capture_delete,
            conversations::conversations_list,
            crew::crew_list,
            conversations::conversations_archived,
            conversations::conversation_archive,
            conversations::conversation_unarchive,
            conversations::conversations_search,
            conversations::conversation_create,
            conversations::conversation_rename,
            conversations::conversation_color,
            conversations::conversation_keep,
            conversations::conversation_move,
            conversations::conversation_regroup,
            conversations::conversation_detach,
            conversations::conversation_ready,
            conversations::conversation_delete,
            conversations::conversation_suggest_title,
            settings::settings_read,
            settings::settings_write,
            mcpconf::mcp_servers_read,
            mcpconf::mcp_engine_files,
            mcpconf::mcp_engine_list,
            mcpconf::mcp_engine_do,
            mcpconf::mcp_engine_add,
            mcpconf::codex_installed,
            mcpconf::mcp_servers_write,
            trust::trust_read,
            trust::trust_set,
            avatar::avatar_read,
            avatar::avatar_pick,
            avatar::avatar_clear,
            prefs::prefs_read,
            prefs::prefs_write,
            prefs::host_name,
            secrets::secret_set,
            secrets::secret_clear,
            secrets::secret_present,
            deploys::deploys_read,
            deploys::deploys_write,
            deploys::deploys_fetch,
            deploys::deploys_watching,
            deploys::deploy_log,
            deploys::deploy_redeploy,
            deploys::deploy_keys_list,
            deploys::deploy_key_add,
            deploys::deploy_key_remove,
            deploys::deploy_projects,
            deploys::deploy_streams,
            voice::voice_transcribe,
            tasks::tasks_decompose,
            tasks::captures_resolve,
            notes::read_notes,
            notes::write_notes,
            commands::commands_read,
            commands::command_run,
            services::services_read,
            services::services_write,
            services::services_analyze,
            services::services_status,
            services::service_install_plans,
            services::service_start,
            services::service_stop,
            services::service_logs,
            runs::run_start,
            runs::runs_list,
            embed::embed_state,
            process::process_read,
            process::process_write,
            process::process_dirs,
            process::process_files,
            process::process_claim,
            process::process_worktree,
            worktrees::worktrees_list,
            migrate::migration_plan,
            migrate::migration_run,
            process::process_port,
            process::process_lease,
            process::process_release,
            process::process_act,
            process::process_take,
            documents::document_read,
            documents::document_image,
            documents::document_write,
            documents::document_create,
            documents::document_list,
            domains::domains_read,
            envfiles::env_files,
            envfiles::env_read,
            envfiles::env_write,
            situation::situation,
            usage::usage_read,
            plan::plan_read,
            plan::plan_cached,
            about::about,
            about::codex_login,
            mcp::ask_answer,
            mcp::mcp_reply,
            attachments::file_thumb,
            attachments::image_for_phone,
            icon::project_icon,
            icon::project_pick_icon,
            icon::project_clear_icon,
            tasks::tasks_list,
            tasks::task_create,
            tasks::task_set_state,
            tasks::task_set_result,
            tasks::task_toggle_check,
            tasks::task_set_commit,
            tasks::task_set_framing,
            tasks::task_set_frontier,
            tasks::task_set_nature,
            tasks::task_delete,
            git::git_repos,
            git::git_repos_cached,
            git::git_commit,
            git::git_fetch,
            git::git_incoming,
            git::git_pull,
            git::git_push,
            git::git_mark,
            git::git_moves,
            git::git_pushed,
            git::git_log,
            git::git_show,
            git::git_pending,
            git::git_pending_analysis,
            review::git_pending_review,
            windows::open_project,
            windows::release_project,
            windows::open_project_in_new_window,
            windows::new_window,
            preview::open_preview,
            preview::browser_test,
            browser::browser_clear,
            browser::browser_view,
            browser::browser_close_agents,
            identity::identity_list,
            identity::identity_save,
            identity::identity_delete,
            identity::identity_for_account,
            preview::preview_tab_identity,
            vault::vault_list,
            agentfile::source_keys,
            vault::vault_save,
            vault::vault_delete,
            preview::preview_tabs,
            preview::preview_tab_open,
            preview::preview_tab_select,
            preview::preview_tab_close,
            preview::preview_tab_rename,
            preview::preview_tab_move,
            preview::preview_bounds,
            preview::preview_navigate,
            preview::preview_active,
            preview::preview_do,
            preview::preview_device,
            preview::preview_annotate,
            preview::preview_focus,
            preview::preview_reveal,
            preview::preview_pins,
            preview::preview_shot,
            preview::preview_level,
            bookmarks::bookmarks_list,
            bookmarks::bookmark_add,
            bookmarks::bookmark_rename,
            bookmarks::bookmark_remove,
            windows::report_boot_error,
            service::service_boot,
            service::service_background,
            service::service_set_background,
            service::project_held,
            service::service_alone,
            service::service_mounted,
            link::link_role,
            link::link_before_install,
            keepalive::service_before_update,
            agent::agent_start,
            agent::transcript_read,
            agent::transcript_write,
            agent::agent_prompt,
            agent::agent_respond_permission,
            agent::agent_respond_elicitation,
            agent::agent_cancel,
            agent::agent_set_config,
            agent::agent_steer,
            agent::agent_turning,
            agent::agent_stop,
            agent::agent_reset,
            agent::agent_adopt,
            agent::agent_set_dir,
            agent::agent_models,
            sessions::sessions_list,
            sessions::threads_weigh,
            sessions::session_tail,
            sessions::session_delete,
            sessions::session_star,
            sessions::session_group,
            sessions::sessions_search,
        ])))
        .build(tauri::generate_context!())
        .expect("erreur au lancement de better-vibes")
        .run(|handle, event| {
            // La dernière fenêtre visible fermée : on quitte, sauf si le poste
            // doit rester joignable. La fenêtre de service, elle, ne compte pas.
            if let tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::Destroyed,
                ..
            } = &event
            {
                service::window_closed(handle, label);
            }
            // An agent must never outlive the application.
            if let tauri::RunEvent::Exit = event {
                link::retire(handle);
                // cloudflared ne survit pas au service.
                tunnel::stop();
                if let Some(state) = handle.try_state::<agent::AgentState>() {
                    agent::shutdown(&state);
                }
                if let Some(sup) = handle.try_state::<services::Supervisor>() {
                    services::shutdown(&sup);
                }
                // En dernier : la marque ne doit tomber qu'une fois le reste
                // rangé. Retirée trop tôt, une mort pendant l'arrêt passerait
                // pour un départ propre.
                vigil::disarm(handle);
                // Le registre des enfants, après eux : il ne décrit plus rien,
                // et laissé là il ferait lire au prochain démarrage une liste
                // de numéros que le système a pu rendre à quelqu'un d'autre.
                jobs::disarm();
            }
        });
}

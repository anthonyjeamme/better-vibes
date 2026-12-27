//! Une commande longue, lancée par l'agent, **que l'atelier possède**.
//!
//! Le trou qu'elle bouche : un `Read` ou un `Grep` vit et meurt dans son appel
//! d'outil, et le fil le montre très bien. Un `npm install`, un build, une
//! publication, non — ils durent des minutes et **survivent à l'appel qui les a
//! lancés**. L'agent détache, l'appel se termine, le fil affiche « terminé », et
//! le travail continue sans que rien à l'écran ne le dise. Si la connexion tombe
//! entre-temps, personne ne l'apprend jamais.
//!
//! **Ce n'est pas un service, et c'est presque un service.** Un service est
//! déclaré dans `services.json`, il tient un port, on le démarre et on l'arrête.
//! Une exécution est passagère, anonyme, et se termine d'elle-même. Mais tout ce
//! qu'il faut pour la tenir — un enfant, sa sortie gardée après la mort, son
//! code de retour, le Job Object qui l'empêche de survivre à l'application —
//! est déjà dans le superviseur.
//!
//! Alors on ne construit pas un second mécanisme : on lui donne un `Service`
//! **de circonstance**, qui n'est écrit nulle part. `Kind::Build` parce que la
//! seule question que la mécanique pose est « est-ce que ça se termine ? », et
//! la réponse est oui. Aucun verrou : ce que l'agent lance ad hoc ne prétend
//! posséder aucune ressource — il ne peut donc bloquer aucun service déclaré,
//! ce qui serait la pire des surprises.
//!
//! Conséquence heureuse : la sortie se relit par `service_logs`, la barre du bas
//! l'affiche sans une ligne de plus, et l'arrêt passe par `service_stop`. Une
//! exécution est un onglet comme les autres.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::held::held;
use crate::projects::SharedStore;
use crate::services::{start_of, wait_ready, Kind, Ready, Service, Start, Supervisor};

/// Le préfixe qui distingue une exécution d'un service déclaré.
///
/// Ils partagent l'espace de clés du superviseur — `projet:identifiant` — et
/// rien n'empêcherait un `services.json` d'appeler un service `build`. Le
/// préfixe garantit qu'une exécution ne prendra jamais la place d'un service,
/// ni l'inverse.
const MARK: &str = "run-";

/// Cet identifiant désigne-t-il une exécution plutôt qu'un service déclaré ?
///
/// La question se pose partout où un outil vérifie qu'un identifiant existe
/// avant d'agir : une exécution n'est écrite dans aucun `services.json`, donc
/// elle échoue à ce contrôle alors qu'elle est parfaitement vivante dans le
/// superviseur. Le préfixe est la seule chose qui les distingue — autant qu'il
/// se lise ici et pas dans trois `starts_with` recopiés.
pub fn is_run(id: &str) -> bool {
    id.starts_with(MARK)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Launched {
    /// À passer à `service_logs` et `service_stop` : c'est la même clé.
    pub id: String,
    pub name: String,
    /// A-t-elle fini avant qu'on rende la main ? Faux dès qu'on n'a pas attendu.
    pub finished: bool,
    /// Le code de sortie, quand on l'a attendu. `None` sinon — et `None` ne veut
    /// jamais dire zéro.
    pub code: Option<i32>,
    /// L'attente a été **coupée** au lieu d'expirer.
    ///
    /// La commande, elle, n'a rien vu passer : les deux gestes ne se
    /// distinguent que par ce mot, et l'appelant doit pouvoir le lire.
    pub interrupted: bool,
    /// Rien n'a été lancé — cette commande tournait déjà, et l'identifiant
    /// rendu est le sien.
    pub already_running: bool,
}

/// Ce qu'on garde d'une exécution une fois qu'elle est partie.
///
/// **Le superviseur ne peut pas le retenir**, et c'est normal : il oublie
/// l'entrée avec le processus, et un code de sortie n'a pas de nom. Or c'est
/// justement une fois finie qu'on veut la nommer — « Publication 0.4.5 a
/// échoué » se lit, « run-1785930197258 a échoué » ne se lit pas.
///
/// La ligne de commande vient avec, et pour une autre raison : c'est la seule
/// façon de reconnaître qu'on nous redemande **ce qui tourne déjà**. Voir
/// `already_running`.
struct Memo {
    name: String,
    command: String,
    dir: String,
}

/// Les exécutions dont on se souvient, par identifiant.
///
/// Une table qui ne grandit que d'une ligne par commande lancée, et qui meurt
/// avec l'application : ce n'est pas de l'état de travail, c'est un souvenir de
/// session.
fn memos() -> &'static std::sync::Mutex<std::collections::HashMap<String, Memo>> {
    static N: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Memo>>> =
        std::sync::OnceLock::new();
    N.get_or_init(Default::default)
}

/// Les attentes en cours, par fil de conversation.
///
/// **Interrompre le tour n'interrompt pas la commande**, et c'est le
/// malentendu que cette table existe pour lever. Quand l'humain coupe l'agent
/// pendant un `run_start` en attente, le moteur abandonne l'appel d'outil et
/// fabrique lui-même une erreur — « AbortError », sans identifiant, sans un mot
/// sur la commande. L'agent en conclut que rien n'a été lancé ; la publication,
/// elle, va jusqu'au bout. Vu pour de vrai sur la 0.4.19.
///
/// Alors on prend les devants : `cut_waits` lève le drapeau de chaque attente
/// de ce fil, l'attente rend la main **comme un dépassement de délai**, et
/// `agent_cancel` ne coupe le tour qu'après. Le drapeau ne touche jamais au
/// processus : c'est l'attente qu'on abrège, pas la commande.
fn waits() -> &'static std::sync::Mutex<Vec<(String, Arc<AtomicBool>)>> {
    static W: std::sync::OnceLock<std::sync::Mutex<Vec<(String, Arc<AtomicBool>)>>> =
        std::sync::OnceLock::new();
    W.get_or_init(Default::default)
}

/// La clé d'un fil, écrite comme `agent` l'écrit — les deux tables se répondent.
fn thread_key(project_id: &str, conversation: &str) -> String {
    format!("{project_id}/{conversation}")
}

/// Coupe **l'attente** de tout ce que ce fil attend, et rend combien.
///
/// Zéro veut dire « rien à ménager » : l'appelant peut annuler le tour tout de
/// suite. Au-dessus de zéro, il doit laisser ces attentes répondre d'abord.
pub fn cut_waits(project_id: &str, conversation: &str) -> usize {
    let key = thread_key(project_id, conversation);
    let mut cut = 0;
    for (k, flag) in held(&waits()).iter() {
        if *k == key {
            flag.store(true, Ordering::SeqCst);
            cut += 1;
        }
    }
    cut
}

/// Reste-t-il une attente de ce fil qui n'a pas encore rendu la main ?
///
/// L'entrée disparaît juste avant que la réponse ne parte : c'est le signal
/// qu'attend `agent_cancel` pour savoir que l'agent a bien reçu son identifiant.
pub fn still_waiting(project_id: &str, conversation: &str) -> bool {
    let key = thread_key(project_id, conversation);
    held(&waits()).iter().any(|(k, _)| *k == key)
}

/// Cette commande-là tourne-t-elle déjà dans ce projet ?
///
/// **Le second dégât de l'interruption, et le pire.** Un agent qui croit
/// n'avoir rien lancé relance — un deuxième `tauri build` sur le même dossier
/// `target`, et les deux se marchent dessus. Rendre l'identifiant ne suffisait
/// pas : encore faut-il que la relance, si elle vient quand même, ne parte pas.
///
/// Même commande et même dossier : c'est ce qui définit un doublon ici. Deux
/// exécutions du même build **l'une après l'autre** restent parfaitement
/// normales — c'est la simultanéité qu'on refuse, pas la répétition.
///
/// Garde-fou et non verrou : deux appels vraiment simultanés pourraient encore
/// passer tous les deux. Le cas qu'on traite est séquentiel — on relance parce
/// qu'on a cru à un échec — et il ne demande pas plus.
fn already_running(
    sup: &Supervisor,
    project_id: &str,
    command: &str,
    dir: &str,
) -> Option<(String, String)> {
    let mut live: Vec<String> = crate::services::known_of(sup, project_id)
        .into_iter()
        .filter(|(id, code)| code.is_none() && is_run(id))
        .map(|(id, _)| id)
        .collect();
    // La plus ancienne d'abord : s'il y en avait deux, c'est celle qui a
    // vraiment le dossier en main.
    live.sort();

    let memos = held(&memos());
    live.into_iter().find_map(|id| {
        memos
            .get(&id)
            .filter(|m| m.command == command && m.dir == dir)
            .map(|m| (id.clone(), m.name.clone()))
    })
}

/// La dernière exécution de cette commande dans ce dossier — vivante de
/// préférence. C'est ainsi qu'une page posée dans un fil (`embed`) retrouve le
/// serveur dont elle dépend, que ce soit l'agent ou son bouton qui l'ait lancé.
pub fn latest_of(sup: &Supervisor, project_id: &str, command: &str, dir: &str) -> Option<String> {
    let known = crate::services::known_of(sup, project_id);
    let memos = held(&memos());
    known
        .into_iter()
        .filter(|(id, _)| {
            memos
                .get(id)
                .is_some_and(|m| m.command == command.trim() && folder(&m.dir) == folder(dir))
        })
        .max_by_key(|(id, code)| (code.is_none(), id.clone()))
        .map(|(id, _)| id)
}

/// Même dossier, même écriture : `./a/b/` et `a\\b` ne font qu'un.
fn folder(dir: &str) -> String {
    let d = dir.trim().replace('\\', "/");
    d.trim_start_matches("./").trim_end_matches('/').to_string()
}

/// Les exécutions dont on peut encore dire quelque chose, pour ce projet.
///
/// **Les vivantes d'abord et toutes**, puis les dernières finies. La coupure
/// n'est pas une économie de place : le préambule part à chaque tour, et une
/// liste qui grandit toute la journée finit par ne plus être lue — exactement
/// le raisonnement de `MAX_TASKS` juste à côté.
///
/// L'ordre vient de l'identifiant, qui est un horodatage : le plus récent
/// d'abord, sans qu'on ait à retenir une date de plus.
pub fn recent(sup: &Supervisor, project_id: &str) -> Vec<(String, String, Option<i32>)> {
    const DONE_MAX: usize = 3;
    let known = crate::services::known_of(sup, project_id);
    let memos = held(&memos());
    let named = |id: &str| {
        memos
            .get(id)
            .map(|m| m.name.clone())
            .unwrap_or_else(|| id.to_string())
    };

    let mut live: Vec<(String, String, Option<i32>)> = known
        .iter()
        .filter(|(id, code)| code.is_none() && is_run(id))
        .map(|(id, _)| (id.clone(), named(id), None))
        .collect();
    let mut done: Vec<(String, String, Option<i32>)> = known
        .iter()
        .filter(|(id, code)| code.is_some() && is_run(id))
        .map(|(id, code)| (id.clone(), named(id), *code))
        .collect();

    live.sort_by(|a, b| b.0.cmp(&a.0));
    done.sort_by(|a, b| b.0.cmp(&a.0));
    done.truncate(DONE_MAX);
    live.extend(done);
    live
}

/// Une exécution, telle que la barre du bas la liste.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub id: String,
    pub name: String,
    pub running: bool,
    /// Le code de sortie, quand elle est finie. `None` sur une vivante, et
    /// `None` aussi sur une arrêtée à la main — jamais zéro par défaut.
    pub code: Option<i32>,
}

/// Ce que l'interface doit lister à côté des services.
///
/// Le pendant de `services_read` pour ce qui n'est déclaré nulle part : sans
/// cette porte, la barre du bas ne peut montrer que ce qu'on y a déjà ouvert, et
/// une commande jamais cliquée n'existe pour personne.
#[tauri::command]
pub fn runs_list(app: AppHandle, project_id: String) -> Vec<Row> {
    let sup = app.state::<Supervisor>();
    recent(&sup, &project_id)
        .into_iter()
        .map(|(id, name, code)| Row {
            id,
            name,
            running: code.is_none(),
            code,
        })
        .collect()
}

/// Combien de temps on accepte de guetter une exécution.
///
/// Une journée : au-delà, ce n'est plus une commande, c'est un service, et il
/// faut le déclarer. Le dépassement n'annonce **rien** — la commande tourne
/// encore, et dire « terminée » serait le seul mensonge qu'on ne peut pas se
/// permettre ici.
const WATCH_MAX: std::time::Duration = std::time::Duration::from_secs(86_400);

/// Le plus longtemps qu'un appelant peut nous demander de **le faire attendre**.
///
/// Rien à voir avec la durée d'une commande, qui n'a pas de limite ici : c'est
/// la durée pendant laquelle on tient son appel d'outil ouvert. Le moteur coupe
/// à soixante secondes par défaut ; on lui donne quinze minutes à l'ouverture de
/// la session (`agent::boot`, `MCP_TOOL_TIMEOUT`), et on se garde dix. L'écart
/// n'est pas de la prudence, c'est la règle : **c'est nous qui devons répondre
/// en premier**, toujours. Quand c'est le client qui tranche, l'appelant reçoit
/// une erreur anglaise qui n'est pas la nôtre, sans identifiant et sans rien
/// pour retrouver ce qu'il a lancé.
///
/// La même règle vaut pour l'interruption, qui coupe l'appel bien plus
/// brutalement qu'un délai : on répond avant elle aussi. Voir `waits`.
pub const WAIT_MAX: std::time::Duration = std::time::Duration::from_secs(600);

/// Attend la fin, et l'annonce **avec son verdict**.
///
/// Un fil séparé, parce qu'attendre est tout ce que ça fait. `service://ended`
/// existe déjà mais se déclenche à la fermeture du tuyau, sans code de sortie —
/// or entre un build réussi et un build raté, le code est la seule chose qui
/// compte, et c'est ce qu'on veut lire d'un coup d'œil sans ouvrir le journal.
///
/// `wait_ready` sait déjà le faire : une exécution est un `Kind::Build`, donc
/// elle se juge sur sa fin. On ne réécrit pas cette attente, on s'en sert.
/// Ce que rend une attente, dit une fois pour les deux qui s'en servent.
fn verdict_of(v: Ready) -> Option<Option<i32>> {
    match v {
        Ready::Done(code) => Some(Some(code)),
        // Arrêtée à la main : elle est bien finie, mais aucun code ne la décrit
        // honnêtement. `None` veut dire « on ne sait pas », jamais « zéro ».
        Ready::Failed(code) => Some(code),
        // Toujours vivante : on ne conclut pas.
        Ready::Timeout => None,
        Ready::Ready | Ready::Unverifiable => Some(None),
    }
}

/// Comment une attente s'est terminée.
///
/// Trois fins et non deux : le dépassement de délai et l'interruption laissent
/// exactement le même monde derrière eux — une commande vivante, un identifiant
/// bon — mais ne se racontent pas pareil. Les confondre, c'était laisser
/// l'agent annoncer un échec là où il y avait un succès en cours.
enum Waited {
    Done(Option<i32>),
    Timeout,
    Cut,
}

/// Attend la fin **en gardant une oreille sur l'interruption**.
///
/// `wait_ready` à délai nul ne fait que constater : on s'en sert comme d'un
/// coup d'œil, à la cadence de la maison — deux cents millisecondes, la sienne.
/// Le drapeau, lui, se relit bien plus souvent : c'est une course contre le
/// moteur, qui abandonne l'appel d'outil dès qu'il reçoit l'annulation. Voir
/// `agent_cancel`, qui nous laisse gagner.
fn wait_or_cut(
    sup: &Supervisor,
    project_id: &str,
    service: &Service,
    patience: std::time::Duration,
    cut: &AtomicBool,
) -> Waited {
    const PROBE: std::time::Duration = std::time::Duration::from_millis(200);
    const BEAT: std::time::Duration = std::time::Duration::from_millis(25);

    let start = std::time::Instant::now();
    let mut probed: Option<std::time::Instant> = None;
    loop {
        if probed.map_or(true, |t| t.elapsed() >= PROBE) {
            probed = Some(std::time::Instant::now());
            if let Some(code) = verdict_of(wait_ready(
                sup,
                project_id,
                service,
                std::time::Duration::ZERO,
            )) {
                return Waited::Done(code);
            }
        }
        // Le drapeau avant le délai : quand les deux tombent ensemble, c'est
        // l'interruption qu'il faut raconter, elle explique pourquoi on rend la
        // main maintenant.
        if cut.load(Ordering::SeqCst) {
            return Waited::Cut;
        }
        if start.elapsed() >= patience {
            return Waited::Timeout;
        }
        std::thread::sleep(BEAT);
    }
}

/// `notify` dit s'il faut aussi **prévenir l'agent**, ou seulement l'écran.
///
/// Faux quand l'appelant a attendu **et obtenu son verdict** : il l'a déjà lu
/// dans sa propre réponse, et le lui glisser une seconde fois dans le tour lui
/// ferait lire deux fois la même nouvelle.
///
/// D'où un drapeau partagé plutôt qu'un booléen figé : au moment où l'on part
/// guetter, on ne sait pas encore si l'attente aboutira. Elle peut expirer — et
/// alors l'appelant est reparti avec un identifiant et rien d'autre. C'était le
/// pire des deux mondes : il avait demandé à attendre, donc on s'était tu, et
/// l'attente n'avait rien rendu. Personne ne devait plus jamais lui parler de
/// cette commande. `run_start` lève le drapeau dans ce cas précis, et le
/// guetteur le relit à la fin.
fn watch(
    app: &AppHandle,
    project_id: &str,
    conversation: &str,
    service: Service,
    notify: Arc<AtomicBool>,
) {
    let app = app.clone();
    let project_id = project_id.to_string();
    let conversation = conversation.to_string();
    std::thread::spawn(move || {
        let sup = app.state::<Supervisor>();
        // Toujours vivante après une journée : on se retire sans rien dire.
        let Some(code) = verdict_of(wait_ready(&sup, &project_id, &service, WATCH_MAX)) else {
            return;
        };
        let _ = app.emit(
            "runs://ended",
            serde_json::json!({
                "projectId": project_id,
                "conversation": conversation,
                "id": service.id,
                "name": service.name,
                "code": code,
                // Relu **à la fin**, pas à l'ouverture : c'est tout l'intérêt.
                "notify": notify.load(Ordering::SeqCst),
            }),
        );
    });
}

/// Lance une commande et rend de quoi la suivre.
///
/// L'identifiant est horodaté plutôt que tiré au sort : deux exécutions du même
/// build doivent coexister, et un identifiant lisible se retrouve dans un
/// journal sans table de correspondance.
///
/// `conversation` est **le fil qui l'a demandée**. Sans lui, une exécution
/// n'appartient à personne : elle passe dans la barre du bas et nulle part
/// ailleurs, alors que ce qu'on veut relire six messages plus tard, c'est « à
/// ce moment-là, j'ai lancé ça ». Une conversation est le seul endroit qui
/// garde l'ordre des choses. Facultatif : l'interface peut lancer sans qu'aucun
/// fil ne l'ait demandé.
///
/// `wait` **tient le tour ouvert**, et ce n'est pas un confort. Un agent ne sait
/// pas patienter : son tour se termine quelques secondes après le lancement, et
/// une fin qui arrive deux minutes plus tard n'a plus aucun tour où se glisser.
/// Attendre est donc le seul moyen d'enchaîner sur un résultat — construire
/// puis publier, par exemple. Le prix est réel : pendant ce temps l'appelant ne
/// peut rien faire d'autre, un appel d'outil étant synchrone dans son tour.
///
/// D'où le défaut à **faux** : on détache, et la fin s'invite dans le tour si
/// elle le trouve encore ouvert. On n'attend que quand le résultat commande la
/// suite.
#[tauri::command]
pub async fn run_start(
    app: AppHandle,
    project_id: String,
    name: String,
    command: String,
    dir: Option<String>,
    conversation: Option<String>,
    wait: Option<bool>,
    timeout_ms: Option<u64>,
) -> Result<Launched, String> {
    let command = command.trim().to_string();
    if command.is_empty() {
        return Err("commande vide".into());
    }
    // Le nom est ce qu'on lira sur l'onglet : sans lui, une exécution s'annonce
    // par sa ligne de commande entière, et trois onglets se ressemblent.
    let name = if name.trim().is_empty() {
        command.split_whitespace().take(3).collect::<Vec<_>>().join(" ")
    } else {
        name.trim().to_string()
    };

    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let id = format!("{MARK}{stamp}");

    let service = Service {
        id: id.clone(),
        name: name.clone(),
        dir: dir.unwrap_or_default(),
        command,
        port: None,
        description: String::new(),
        // Elle se termine : c'est la seule chose que la mécanique demande.
        kind: Kind::Build,
        // **Aucun verrou.** Voir l'en-tête : une exécution ad hoc ne prétend
        // posséder aucune ressource, donc elle ne peut bloquer aucun service.
        locks: Vec::new(),
    };

    let handle = app.clone();
    let conversation = conversation.unwrap_or_default();
    let wait = wait.unwrap_or(false);
    // Plafonnée : au-delà, ce n'est plus nous qui répondrions mais le moteur,
    // et sa réponse à lui perd l'identifiant. Voir `WAIT_MAX`.
    let patience = std::time::Duration::from_millis(timeout_ms.unwrap_or(600_000)).min(WAIT_MAX);
    tauri::async_runtime::spawn_blocking(move || {
        let store = handle.state::<SharedStore>();
        let sup = handle.state::<Supervisor>();
        let watched = service.clone();

        // **On ne double pas une commande qui tourne encore.** Voir
        // `already_running` : c'est le garde-fou de l'agent qui a cru à un
        // échec là où il y avait un succès en cours.
        if let Some((live_id, live_name)) =
            already_running(&sup, &project_id, &watched.command, &watched.dir)
        {
            return Ok(Launched {
                id: live_id,
                name: live_name,
                finished: false,
                code: None,
                interrupted: false,
                already_running: true,
            });
        }

        held(&memos()).insert(
            id.clone(),
            Memo {
                name: name.clone(),
                command: watched.command.clone(),
                dir: watched.dir.clone(),
            },
        );

        match start_of(&handle, &store, &sup, &project_id, service) {
            Ok(Start::Started) => {
                // Le guetteur tourne dans les deux cas — l'écran a besoin de
                // l'événement pour retourner sa ligne — mais il ne parle à
                // l'agent que si l'agent n'a pas attendu. Ou si son attente a
                // expiré : le drapeau est levé plus bas, et le guetteur le relit
                // à la fin.
                let hanging = Arc::new(AtomicBool::new(!wait));
                watch(
                    &handle,
                    &project_id,
                    &conversation,
                    watched.clone(),
                    hanging.clone(),
                );
                /* **On prévient l'écran, on ne le laisse pas deviner.**
                 *
                 * C'est l'agent qui lance, pas l'humain : sans cet événement,
                 * la seule façon pour l'interface d'apprendre qu'une commande
                 * tourne serait de sonder le superviseur en boucle — pour un
                 * fait qui arrive trois fois par jour.
                 *
                 * Le projet voyage avec : une fenêtre n'ouvre l'onglet que si
                 * c'est **son** projet, sinon quatre fenêtres afficheraient la
                 * sortie d'un build qui ne les concerne pas. */
                let _ = handle.emit(
                    "runs://started",
                    serde_json::json!({
                        "projectId": project_id,
                        "conversation": conversation,
                        "id": id,
                        "name": name,
                    }),
                );
                if !wait {
                    return Ok(Launched {
                        id,
                        name,
                        finished: false,
                        code: None,
                        interrupted: false,
                        already_running: false,
                    });
                }
                // On attend ici, dans le fil de `spawn_blocking` — jamais sur
                // celui de l'interface. Ni le dépassement ni l'interruption ne
                // sont une erreur : la commande vit toujours, et son
                // identifiant reste bon.
                let cut = Arc::new(AtomicBool::new(false));
                held(&waits()).push((thread_key(&project_id, &conversation), cut.clone()));
                let waited = wait_or_cut(&sup, &project_id, &watched, patience, &cut);
                // Retirée **avant** de répondre : `agent_cancel` guette cette
                // disparition pour savoir qu'il peut couper le tour.
                held(&waits()).retain(|(_, flag)| !Arc::ptr_eq(flag, &cut));

                match waited {
                    Waited::Done(code) => Ok(Launched {
                        id,
                        name,
                        finished: true,
                        code,
                        interrupted: false,
                        already_running: false,
                    }),
                    // L'attente n'a rien rendu. Sans ça, l'appelant repartait
                    // avec un identifiant et le silence : il avait demandé à
                    // attendre, donc on s'était tu, et l'attente n'avait rien
                    // donné. Le guetteur, lui, vit encore.
                    other => {
                        hanging.store(true, Ordering::SeqCst);
                        Ok(Launched {
                            id,
                            name,
                            finished: false,
                            code: None,
                            interrupted: matches!(other, Waited::Cut),
                            already_running: false,
                        })
                    }
                }
            }
            Ok(other) => Err(format!("lancement refusé : {other:?}")),
            Err(e) => Err(e),
        }
    })
    .await
    .map_err(|e| format!("lancement interrompu : {e}"))?
}



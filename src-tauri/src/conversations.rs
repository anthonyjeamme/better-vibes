//! Les conversations d'un projet.
//!
//! `.better-vibes/conversations.json`, dans le repo (§6). On n'y garde que le
//! **nom** : le contenu vit dans le déroulé, la mémoire dans l'agent, et la
//! session dans la config. Une conversation ne détient rien en exclusivité
//! (§2), donc sa fiche tient en deux champs.
//!
//! C'est cette liste qui remplace le `claude --resume` : on rouvre le projet,
//! les colonnes sont là, chacune retrouve sa session toute seule.

use serde::{Deserialize, Serialize};

use crate::projects::SharedStore;

const DIR: &str = ".better-vibes";
const FILE: &str = "conversations.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Conversation {
    pub id: String,
    pub title: String,
    /// Le cadre auquel elle appartient.
    ///
    /// Plusieurs conversations partageant le même `pane` sont des onglets du
    /// même cadre. Vide = un cadre à elle seule — c'est le cas d'origine, donc
    /// les fichiers existants restent lisibles sans migration.
    #[serde(default)]
    pub pane: String,
    /// Onglet neuf : il attend qu'on choisisse quelle session ouvrir.
    ///
    /// Le drapeau vit dans le fichier et non dans l'écran : fermer
    /// l'application avant d'avoir choisi ne doit pas transformer le choix en
    /// session neuve décidée à ta place.
    #[serde(default)]
    pub pending: bool,
    /// Repère visuel choisi par l'humain. Vide = neutre.
    ///
    /// Il ne veut rien dire pour la machine, et c'est le but : c'est **sa**
    /// façon de retrouver un fil du regard, pas une catégorie qu'on lui impose.
    #[serde(default)]
    pub color: String,
    /// Ce que cet onglet **est**. Vide = un fil d'agent, le cas d'origine ;
    /// `notes` = le bloc-notes du projet.
    ///
    /// Un onglet n'a jamais eu qu'une nature possible, donc il n'avait pas à
    /// la dire. Les notes s'ouvrent maintenant comme une conversation — même
    /// cadre, même réordonnancement, même scission — et il faut donc savoir,
    /// au rechargement, lequel démarre un agent et lequel n'en démarre pas.
    #[serde(default)]
    pub kind: String,
}

fn path(store: &SharedStore, project_id: &str) -> Result<std::path::PathBuf, String> {
    let root = store
        .lock()
        .unwrap()
        .get(project_id)
        .map(|p| p.path)
        .ok_or_else(|| format!("unknown project: {project_id}"))?;
    Ok(root.join(DIR).join(FILE))
}

fn load(store: &SharedStore, project_id: &str) -> Vec<Conversation> {
    path(store, project_id)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|raw| serde_json::from_str::<Vec<Conversation>>(&raw).ok())
        .unwrap_or_default()
}

fn save(store: &SharedStore, project_id: &str, list: &[Conversation]) -> Result<(), String> {
    let p = path(store, project_id)?;
    if let Some(parent) = p.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&p, body).map_err(|e| format!("cannot write: {e}"))
}

#[tauri::command]
pub fn conversations_list(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
) -> Vec<Conversation> {
    load(&store, &project_id)
}

/// `after` : insérer juste après cette colonne. Scinder doit poser la nouvelle
/// à côté de celle qu'on scinde, pas au bout de la rangée.
#[tauri::command]
pub fn conversation_create(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    title: String,
    after: Option<String>,
    pane: Option<String>,
    pending: Option<bool>,
) -> Result<Vec<Conversation>, String> {
    let mut list = load(&store, &project_id);
    if list.iter().any(|c| c.id == id) {
        return Ok(list);
    }
    let fresh = Conversation {
        id: id.clone(),
        title: title.trim().to_string(),
        pane: pane.unwrap_or_else(|| id.clone()),
        pending: pending.unwrap_or(false),
        color: String::new(),
        // Indéterminée tant que l'humain n'a pas choisi : un onglet neuf est
        // en attente, et c'est le choix qui lui donne sa nature.
        kind: String::new(),
    };
    match after.and_then(|a| list.iter().position(|c| c.id == a)) {
        Some(n) => list.insert(n + 1, fresh),
        None => list.push(fresh),
    }
    save(&store, &project_id, &list)?;
    Ok(list)
}

/// Déplace une conversation à la position `to` **parmi les onglets de son
/// cadre**. L'ordre du fichier fait foi, ici comme partout.
#[tauri::command]
pub fn conversation_move(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    to: usize,
) -> Result<Vec<Conversation>, String> {
    let mut list = load(&store, &project_id);

    let Some(from) = list.iter().position(|c| c.id == id) else {
        return Ok(list);
    };
    let pane = if list[from].pane.is_empty() {
        list[from].id.clone()
    } else {
        list[from].pane.clone()
    };

    // Les positions globales des onglets de ce cadre, dans l'ordre.
    let slots: Vec<usize> = list
        .iter()
        .enumerate()
        .filter(|(_, c)| {
            let p = if c.pane.is_empty() { &c.id } else { &c.pane };
            *p == pane
        })
        .map(|(i, _)| i)
        .collect();

    let Some(&target) = slots.get(to.min(slots.len().saturating_sub(1))) else {
        return Ok(list);
    };
    if target == from {
        return Ok(list);
    }

    let moved = list.remove(from);
    // Retirer décale ce qui suit : la cible se corrige d'un cran.
    let at = if target > from { target } else { target };
    list.insert(at.min(list.len()), moved);

    save(&store, &project_id, &list)?;
    Ok(list)
}

/// Le choix est fait : cet onglet n'attend plus rien.
#[tauri::command]
pub fn conversation_ready(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    kind: Option<String>,
) -> Result<Vec<Conversation>, String> {
    let mut list = load(&store, &project_id);
    if let Some(c) = list.iter_mut().find(|c| c.id == id) {
        c.pending = false;
        // La nature se fixe au moment du choix, et une seule fois : c'est ce
        // choix-là qui décide si un agent démarre.
        if let Some(k) = kind {
            c.kind = k;
        }
    }
    save(&store, &project_id, &list)?;
    Ok(list)
}

#[tauri::command]
pub fn conversation_color(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    color: String,
) -> Result<Vec<Conversation>, String> {
    let mut list = load(&store, &project_id);
    if let Some(c) = list.iter_mut().find(|c| c.id == id) {
        c.color = color.trim().to_string();
    }
    save(&store, &project_id, &list)?;
    Ok(list)
}

#[tauri::command]
pub fn conversation_rename(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
    title: String,
) -> Result<Vec<Conversation>, String> {
    let mut list = load(&store, &project_id);
    if let Some(c) = list.iter_mut().find(|c| c.id == id) {
        c.title = title.trim().to_string();
    }
    save(&store, &project_id, &list)?;
    Ok(list)
}

/// Retire la colonne. L'agent, lui, est arrêté par l'appelant — le processus
/// n'est qu'un cache, mais autant ne pas le laisser tourner pour rien.
#[tauri::command]
pub fn conversation_delete(
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    id: String,
) -> Result<Vec<Conversation>, String> {
    let mut list = load(&store, &project_id);
    list.retain(|c| c.id != id);
    save(&store, &project_id, &list)?;
    Ok(list)
}

const TITLE_PROMPT: &str = r#"Voici le premier message d'un développeur dans une conversation avec un agent de code.

Donne un titre court qui nomme le sujet, dans la langue du message, quatre mots maximum. Aucun guillemet, aucune ponctuation finale, rien d'autre que le titre.

Le message :
"#;

/// Propose un titre à partir du premier message.
///
/// Une colonne appelée « Sans titre » ne sert à rien quand il y en a trois : le
/// nom est ce qui permet de retrouver son fil du regard. On le **propose**
/// plutôt que de l'imposer — `/rename` reste maître.
#[tauri::command]
pub async fn conversation_suggest_title(
    app: tauri::AppHandle,
    store: tauri::State<'_, SharedStore>,
    project_id: String,
    text: String,
) -> Result<String, String> {
    let cwd = {
        let guard = store.lock().unwrap();
        guard
            .get(&project_id)
            .ok_or_else(|| format!("unknown project: {project_id}"))?
            .path
            .to_string_lossy()
            .to_string()
    };
    let prompt = format!("{TITLE_PROMPT}{}", text.chars().take(1200).collect::<String>());

    let handle = app.clone();
    let said = tauri::async_runtime::spawn_blocking(move || {
        crate::acp::oneshot(
            &handle,
            &cwd,
            "titre",
            &prompt,
            Some("haiku"),
            std::time::Duration::from_secs(45),
        )
    })
    .await
    .map_err(|e| format!("titre interrompu : {e}"))??;

    let title = said
        .trim()
        .trim_matches('"')
        .lines()
        .next()
        .unwrap_or("")
        .trim()
        .to_string();

    if title.is_empty() || title.chars().count() > 60 {
        return Err("titre inexploitable".into());
    }
    Ok(title)
}

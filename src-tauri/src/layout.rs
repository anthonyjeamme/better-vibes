//! Où un projet range ses affaires.
//!
//! Deux formes, et tout le reste de l'application passe par ici pour ne pas
//! avoir à les distinguer (`docs/structure.md`) :
//!
//! - **le conteneur** : `<projet>/` n'est pas un dépôt. Il contient le dépôt
//!   (`main/`, ou celui que nomme `workspace.yaml`) et `worktrees/`. La config
//!   **partagée** vit dans le dépôt, la config **personnelle** dans le
//!   conteneur, hors de git ;
//! - **l'ancienne** : le dépôt est la racine. Une seule config, comme toujours.
//!
//! Un dossier qui n'est ni l'un ni l'autre se lit comme l'ancienne forme.
//!
//! **Le personnel l'emporte, champ par champ**, pour un même identifiant. Un
//! chemin se lit depuis le dossier de la config qui l'écrit : `dir: ""` dans le
//! dépôt désigne le dépôt, pas le conteneur. Ce qui sort d'ici est toujours
//! relatif à la racine du projet.

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::{Map, Value};

use crate::jsonfile::{self, DIR};

pub const WORKSPACE: &str = "workspace.yaml";

#[derive(Debug, Clone, PartialEq)]
pub struct Layout {
    pub root: PathBuf,
    /// Le dépôt, relatif à la racine. Vide : la racine elle-même.
    pub repo: String,
    /// Où vont les worktrees, relatif à la racine.
    pub worktrees: String,
}

impl Layout {
    pub fn of(root: &Path) -> Self {
        let text = std::fs::read_to_string(root.join(DIR).join(WORKSPACE)).unwrap_or_default();
        let said = |key: &str| path_in_yaml(&text, key);
        let worktrees = said("worktrees").unwrap_or_else(|| "worktrees".into());
        let repo = if root.join(".git").exists() {
            String::new()
        } else {
            said("main")
                .into_iter()
                .chain(["main".to_string()])
                .find(|r| root.join(r).join(".git").exists())
                .unwrap_or_default()
        };
        Self { root: root.to_path_buf(), repo, worktrees }
    }

    /// Le projet est-il un conteneur ?
    pub fn split(&self) -> bool {
        !self.repo.is_empty()
    }

    pub fn repo_dir(&self) -> PathBuf {
        if self.split() {
            self.root.join(&self.repo)
        } else {
            self.root.clone()
        }
    }

    pub fn worktrees_dir(&self) -> PathBuf {
        self.root.join(&self.worktrees)
    }

    pub fn shared_dir(&self) -> PathBuf {
        self.repo_dir().join(DIR)
    }

    pub fn personal_dir(&self) -> PathBuf {
        self.root.join(DIR)
    }

    /// Un fichier ou un dossier partagé qu'on ne sait pas fusionner : celui du
    /// dépôt, ou celui du conteneur s'il est le seul à exister.
    pub fn item(&self, name: &str) -> PathBuf {
        let shared = self.shared_dir().join(name);
        let mine = self.personal_dir().join(name);
        if !shared.exists() && mine.exists() {
            mine
        } else {
            shared
        }
    }
}

/// `paths.<key>` de `workspace.yaml`, s'il reste dans le projet.
///
/// Le fichier est compris en entier par `src/lib/process.ts` ; ici il ne faut
/// que deux chemins, écrits en bloc ou entre accolades.
fn path_in_yaml(text: &str, key: &str) -> Option<String> {
    let mut inside = false;
    for line in text.lines() {
        let line = line.split(" #").next().unwrap_or("").trim_end();
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if !line.starts_with([' ', '\t']) {
            let Some(rest) = line.strip_prefix("paths:") else {
                inside = false;
                continue;
            };
            inside = true;
            let inline = rest.trim().trim_start_matches('{').trim_end_matches('}');
            if let Some(v) = inline.split(',').find_map(|p| value_of(p, key)) {
                return clean(&v);
            }
        } else if inside {
            if let Some(v) = value_of(line, key) {
                return clean(&v);
            }
        }
    }
    None
}

fn value_of(line: &str, key: &str) -> Option<String> {
    let (k, v) = line.split_once(':')?;
    (k.trim() == key).then(|| v.trim().trim_matches(['"', '\'']).to_string())
}

fn clean(path: &str) -> Option<String> {
    let mut out = Vec::new();
    for c in Path::new(path).components() {
        match c {
            Component::Normal(p) => out.push(p.to_string_lossy().to_string()),
            Component::CurDir => {}
            _ => return None,
        }
    }
    (!out.is_empty()).then(|| out.join("/"))
}

// ------------------------------------------------------------- les listes

/// Une liste JSON de la config : où elle est, et ce qui nomme ses éléments.
pub struct List {
    pub file: &'static str,
    /// Le champ qui porte la liste, si le fichier est un objet.
    pub field: Option<&'static str>,
    pub key: &'static str,
    /// Ses éléments ont un `dir`, relatif au dossier de leur config.
    pub dirs: bool,
}

fn raw(path: &Path, field: Option<&str>) -> Result<Vec<Value>, String> {
    let said = |e: String| format!("{} illisible : {e}", path.display());
    let Some(text) = crate::fsx::read_text(path).map_err(|e| said(e.to_string()))? else {
        return Ok(Vec::new());
    };
    let doc: Value = serde_json::from_str(&text).map_err(|e| said(e.to_string()))?;
    let list = match field {
        Some(f) => doc.get(f).cloned().unwrap_or(Value::Array(vec![])),
        None => doc,
    };
    match list {
        Value::Array(l) => Ok(l),
        _ => Err(said("une liste était attendue".into())),
    }
}

fn save(path: &Path, field: Option<&str>, list: &[impl Serialize]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("cannot create: {e}"))?;
    }
    let body = match field {
        Some(f) => serde_json::to_string_pretty(&HashMap::from([(f, list)])),
        None => serde_json::to_string_pretty(list),
    }
    .map_err(|e| format!("cannot serialise: {e}"))?;
    crate::fsx::write_atomic(path, body).map_err(|e| format!("cannot write: {e}"))
}

fn id_of(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or("").to_string()
}

fn by_id(list: &[Value], key: &str) -> HashMap<String, Value> {
    list.iter().map(|v| (id_of(v, key), v.clone())).collect()
}

fn hidden(v: &Value) -> bool {
    v.get("hidden").and_then(Value::as_bool).unwrap_or(false)
}

fn over(base: &Value, top: &Value) -> Value {
    let mut out = base.clone();
    if let (Some(o), Some(t)) = (out.as_object_mut(), top.as_object()) {
        o.extend(t.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
    out
}

/// `dir` du dépôt → `dir` du projet.
fn outward(v: &Value, repo: &str) -> Value {
    let mut v = v.clone();
    if let Some(o) = v.as_object_mut() {
        let dir = o.get("dir").and_then(Value::as_str).unwrap_or("").trim().trim_matches(['/', '\\']);
        let dir = if dir.is_empty() { repo.to_string() } else { format!("{repo}/{dir}") };
        o.insert("dir".into(), dir.into());
    }
    v
}

/// Le chemin inverse. `None` : il sort du dépôt, qui ne peut pas le dire.
fn inward(v: &Value, repo: &str) -> Option<Value> {
    let mut v = v.clone();
    let o = v.as_object_mut()?;
    let dir = o.get("dir").and_then(Value::as_str).unwrap_or("").replace('\\', "/");
    let rest = match dir.trim().trim_matches('/').strip_prefix(repo)? {
        "" => String::new(),
        r => r.strip_prefix('/')?.to_string(),
    };
    o.insert("dir".into(), rest.into());
    Some(v)
}

/// Les deux couches, telles qu'écrites, la partagée déjà tournée vers le projet.
struct Layers {
    shared: Vec<Value>,
    mine: Vec<Value>,
}

impl Layers {
    fn merged(&self, key: &str) -> Vec<Value> {
        let mine = by_id(&self.mine, key);
        let known: HashSet<String> = self.shared.iter().map(|v| id_of(v, key)).collect();
        self.shared
            .iter()
            .map(|s| mine.get(&id_of(s, key)).map_or_else(|| s.clone(), |m| over(s, m)))
            .chain(self.mine.iter().filter(|m| !known.contains(&id_of(m, key))).cloned())
            .filter(|v| !hidden(v))
            .collect()
    }
}

fn layers(at: &Layout, l: &List) -> Result<Layers, String> {
    let shared = raw(&at.shared_dir().join(l.file), l.field)?;
    Ok(Layers {
        shared: if l.dirs { shared.iter().map(|v| outward(v, &at.repo)).collect() } else { shared },
        mine: raw(&at.personal_dir().join(l.file), l.field)?,
    })
}

/// Un élément personnel incomplet — la surcharge d'un partagé qui n'existe
/// plus — est passé sous silence : il ne doit pas éteindre les autres.
fn typed<T: DeserializeOwned>(v: &Value, l: &List, both: &Layers) -> Result<Option<T>, String> {
    match serde_json::from_value(v.clone()) {
        Ok(t) => Ok(Some(t)),
        Err(e) => {
            let id = id_of(v, l.key);
            if both.shared.iter().any(|s| id_of(s, l.key) == id) {
                return Err(format!("{} illisible, « {id} » : {e}", l.file));
            }
            log::warn!("{} : « {id} » ignoré ({e})", l.file);
            Ok(None)
        }
    }
}

fn read_split<T: DeserializeOwned>(l: &List, both: &Layers) -> Result<Vec<T>, String> {
    both.merged(l.key).iter().filter_map(|v| typed(v, l, both).transpose()).collect()
}

pub fn read<T: DeserializeOwned>(root: &Path, l: &List) -> Result<Vec<T>, String> {
    let at = Layout::of(root);
    if at.split() {
        return read_split(l, &layers(&at, l)?);
    }
    raw(&at.personal_dir().join(l.file), l.field)?
        .into_iter()
        .map(|v| serde_json::from_value(v).map_err(|e| format!("{} illisible : {e}", l.file)))
        .collect()
}

/// Réécrit la liste entière : chaque élément retourne là où il est défini.
///
/// - défini dans le dépôt : le dépôt est modifié ;
/// - dans les deux : la différence va au personnel, puisque c'est lui qui se voit ;
/// - nouveau : au dépôt, sauf si son dossier en sort.
pub fn write<T: Serialize + DeserializeOwned>(root: &Path, l: &List, list: &[T]) -> Result<(), String> {
    let at = Layout::of(root);
    let (shared, mine) = (at.shared_dir().join(l.file), at.personal_dir().join(l.file));
    let _one = jsonfile::hold(&mine);
    let _two = at.split().then(|| jsonfile::hold(&shared));
    write_held(&at, l, list)
}

/// Lire, modifier, réécrire — sous le verrou des deux fichiers.
pub fn update<T: Serialize + DeserializeOwned>(
    root: &Path,
    l: &List,
    f: impl FnOnce(&mut Vec<T>) -> bool,
) -> Result<Vec<T>, String> {
    let at = Layout::of(root);
    let (shared, mine) = (at.shared_dir().join(l.file), at.personal_dir().join(l.file));
    let _one = jsonfile::hold(&mine);
    let _two = at.split().then(|| jsonfile::hold(&shared));
    let mut list = read(root, l)?;
    if f(&mut list) {
        write_held(&at, l, &list)?;
    }
    Ok(list)
}

/// Un élément entier garde l'ordre des champs de son type ; une surcharge n'en
/// a que quelques-uns.
#[derive(Serialize)]
#[serde(untagged)]
enum Out<T> {
    Whole(T),
    Part(Value),
}

fn write_held<T: Serialize + DeserializeOwned>(at: &Layout, l: &List, list: &[T]) -> Result<(), String> {
    if !at.split() {
        return save(&at.personal_dir().join(l.file), l.field, list);
    }
    let both = layers(at, l)?;
    let before = raw(&at.shared_dir().join(l.file), l.field)?;
    let (shared, mine) = divide::<T>(at, l, &both, &before, list)?;
    let put = |path: PathBuf, before: &[Value], after: Vec<Value>| -> Result<(), String> {
        if before == after {
            return Ok(());
        }
        let out: Vec<Out<T>> = after
            .into_iter()
            .map(|v| match serde_json::from_value::<T>(v.clone()) {
                // Ce que le type ne connaît pas ne se perd pas.
                Ok(t) if serde_json::to_value(&t).is_ok_and(|w| over(&w, &v) == w) => Out::Whole(t),
                _ => Out::Part(v),
            })
            .collect();
        save(&path, l.field, &out)
    };
    put(at.shared_dir().join(l.file), &before, shared)?;
    put(at.personal_dir().join(l.file), &both.mine, mine)
}

fn divide<T: Serialize + DeserializeOwned>(
    at: &Layout,
    l: &List,
    both: &Layers,
    shared: &[Value],
    list: &[T],
) -> Result<(Vec<Value>, Vec<Value>), String> {
    let key = l.key;
    let values = |list: &[T]| -> Result<Vec<Value>, String> {
        list.iter().map(|t| serde_json::to_value(t).map_err(|e| e.to_string())).collect()
    };
    let old = by_id(&values(&read_split::<T>(l, both)?)?, key);
    let list = values(list)?;
    let theirs = by_id(shared, key);
    // Passé par le type : une valeur par défaut n'est pas une différence.
    let plain = |v: &Value| serde_json::from_value::<T>(v.clone()).and_then(serde_json::to_value).unwrap_or_else(|_| v.clone());
    let theirs_out: HashMap<String, Value> = both.shared.iter().map(|v| (id_of(v, key), plain(v))).collect();
    let mine = by_id(&both.mine, key);
    let back = |v: &Value| if l.dirs { inward(v, &at.repo) } else { Some(v.clone()) };

    let (mut a, mut b) = (Vec::new(), Vec::new());
    for v in &list {
        let id = id_of(v, key);
        let (base, top) = (theirs.get(&id), mine.get(&id));
        if old.get(&id) == Some(v) {
            a.extend(base.cloned());
            b.extend(top.cloned());
            continue;
        }
        match (base, top) {
            (None, Some(_)) => b.push(v.clone()),
            (Some(base), Some(_)) => {
                a.push(base.clone());
                b.push(part(v, &theirs_out[&id], top, key));
            }
            (base, None) => match (back(v), base) {
                (Some(v), _) => a.push(v),
                (None, None) => b.push(v.clone()),
                (None, Some(base)) => {
                    a.push(base.clone());
                    b.push(part(v, &theirs_out[&id], None, key));
                }
            },
        }
    }
    // Ce que l'écran ne montre pas n'a pas été retiré : masqué, ou incomplet.
    let listed: HashSet<String> = list.iter().map(|v| id_of(v, key)).collect();
    let unseen = |v: &&Value| {
        let id = id_of(v, key);
        !old.contains_key(&id) && !listed.contains(&id)
    };
    a.extend(shared.iter().filter(unseen).cloned());
    b.extend(both.mine.iter().filter(unseen).cloned());
    Ok((a, b))
}

/// Ce que `v` change à `base`, plus ce que la surcharge disait déjà.
fn part(v: &Value, base: &Value, top: Option<&Value>, key: &str) -> Value {
    let empty = Map::new();
    let (v, base) = (v.as_object().unwrap_or(&empty), base.as_object().unwrap_or(&empty));
    let said = top.and_then(Value::as_object);
    // Un champ absent du dépôt et vide ici n'est qu'une valeur par défaut.
    let blank = |x: &Value| match x {
        Value::Null => true,
        Value::String(s) => s.is_empty(),
        Value::Array(l) => l.is_empty(),
        _ => false,
    };
    Value::Object(
        v.iter()
            .filter(|(k, x)| {
                *k == key
                    || said.is_some_and(|s| s.contains_key(*k))
                    || base.get(*k).map_or(!blank(x), |b| b != *x)
            })
            .map(|(k, x)| (k.clone(), x.clone()))
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::{Service, SERVICES};

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bv-layout-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn put(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    fn container(name: &str) -> PathBuf {
        let root = scratch(name);
        std::fs::create_dir_all(root.join("main/.git")).unwrap();
        root
    }

    const MAIN: &str = "main/.better-vibes/services.json";
    const MINE: &str = ".better-vibes/services.json";
    const SHARED: &str = r#"{"services":[
        {"id":"web","name":"Web","dir":"","command":"serve","port":3000},
        {"id":"api","name":"API","dir":"api","command":"cargo run"}]}"#;

    fn services(root: &Path) -> Vec<Service> {
        read(root, &SERVICES).unwrap()
    }

    fn listed(root: &Path, rel: &str) -> Vec<Value> {
        raw(&root.join(rel), Some("services")).unwrap()
    }

    #[test]
    fn la_forme_se_reconnait() {
        let root = scratch("forme");
        assert!(!Layout::of(&root).split(), "un dossier ordinaire");
        std::fs::create_dir_all(root.join("v3/.git")).unwrap();
        assert!(!Layout::of(&root).split(), "un dépôt que rien ne désigne");
        put(&root, ".better-vibes/workspace.yaml", "format: 1\npaths:\n  # le dépôt\n  main: v3 # pas main\n  worktrees: arbres\n");
        let l = Layout::of(&root);
        assert_eq!((l.repo.as_str(), l.worktrees.as_str()), ("v3", "arbres"));
        std::fs::create_dir_all(root.join("main/.git")).unwrap();
        assert_eq!(Layout::of(&root).repo, "v3", "ce qui est dit passe avant `main`");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        assert!(!Layout::of(&root).split(), "un dépôt à la racine : l'ancienne forme");
    }

    #[test]
    fn un_chemin_ne_sort_pas_du_projet() {
        assert_eq!(path_in_yaml("paths: { main: './a/b', worktrees: w }", "main").as_deref(), Some("a/b"));
        assert_eq!(path_in_yaml("paths:\n  main: ../ailleurs\n", "main"), None);
        assert_eq!(path_in_yaml("autre:\n  main: x\n", "main"), None);
    }

    #[test]
    fn les_services_du_depot_se_lisent_depuis_le_conteneur() {
        let root = container("services");
        put(&root, MAIN, SHARED);
        let dirs: Vec<_> = services(&root).into_iter().map(|s| s.dir).collect();
        assert_eq!(dirs, ["main", "main/api"]);
    }

    #[test]
    fn le_personnel_l_emporte_champ_par_champ() {
        let root = container("fusion");
        put(&root, MAIN, SHARED);
        put(
            &root,
            MINE,
            r#"{"services":[
            {"id":"web","port":3100},{"id":"api","hidden":true},
            {"id":"moi","name":"Moi","command":"x","dir":"outils"},{"id":"orphelin","port":1}]}"#,
        );
        let all = services(&root);
        assert_eq!(all.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["web", "moi"]);
        assert_eq!((all[0].port, all[0].dir.as_str(), all[0].command.as_str()), (Some(3100), "main", "serve"));
        assert_eq!(all[1].dir, "outils");
    }

    #[test]
    fn une_ecriture_retourne_la_ou_l_element_est_defini() {
        let root = container("ecriture");
        put(&root, MAIN, SHARED);
        put(&root, MINE, r#"{"services":[{"id":"web","port":3100},{"id":"vieux","hidden":true}]}"#);
        let mut all = services(&root);
        all[0].name = "Site".into();
        all[1].command = "cargo run -r".into();
        let like = |id: &str, dir: &str| Service { id: id.into(), dir: dir.into(), ..all[1].clone() };
        let (docs, out) = (like("docs", "main/docs"), like("hors", "worktrees/x"));
        all.extend([docs, out]);
        write(&root, &SERVICES, &all).unwrap();

        let shared = listed(&root, MAIN);
        let seen: Vec<_> = shared.iter().map(|s| (id_of(s, "id"), id_of(s, "dir"))).collect();
        let want = [("web", ""), ("api", "api"), ("docs", "docs")].map(|(a, b)| (a.to_string(), b.to_string()));
        assert_eq!(seen, want);
        assert_eq!(shared[0]["name"], "Web", "surchargé : le dépôt ne bouge pas");
        assert_eq!(shared[1]["command"], "cargo run -r");
        let mine = listed(&root, MINE);
        assert_eq!(mine[0], serde_json::json!({"id":"web","name":"Site","port":3100}));
        assert_eq!(mine[1]["id"], "hors");
        assert_eq!(mine[2], serde_json::json!({"id":"vieux","hidden":true}), "le masqué reste");

        let back = services(&root);
        assert_eq!(serde_json::to_value(&back).unwrap(), serde_json::to_value(&all).unwrap());
        write(&root, &SERVICES, &back[1..]).unwrap();
        assert_eq!(services(&root).len(), 3, "retiré des deux");
    }

    #[test]
    fn sans_changement_le_depot_n_est_pas_touche() {
        let root = container("intact");
        put(&root, MAIN, SHARED);
        write(&root, &SERVICES, &services(&root)).unwrap();
        assert_eq!(std::fs::read_to_string(root.join(MAIN)).unwrap(), SHARED);
        assert!(!root.join(MINE).exists());
    }

    #[test]
    fn l_ancienne_forme_ne_change_pas() {
        let root = scratch("ancienne");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        put(&root, MINE, SHARED);
        let all = services(&root);
        assert_eq!(all[1].dir, "api");
        write(&root, &SERVICES, &all).unwrap();
        assert_eq!(services(&root).len(), 2);
    }

    #[test]
    fn illisible_ne_s_ecrase_pas() {
        let root = container("casse");
        put(&root, MAIN, "{ pas du json");
        assert!(read::<Service>(&root, &SERVICES).is_err());
        assert!(write::<Service>(&root, &SERVICES, &[]).is_err());
    }
}

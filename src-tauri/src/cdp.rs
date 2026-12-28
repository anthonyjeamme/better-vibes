//! Parler à une webview par le protocole de Chromium (CDP).
//!
//! Le transport seulement : envoyer un ordre, attendre sa réponse, noter ce que
//! la page raconte (navigations, erreurs de console, fenêtres de dialogue). Ce
//! qu'on en fait est dans `browser.rs`.
//!
//! **Windows seulement.** WebView2 sait parler CDP ; le moteur de macOS, non.
//! Ailleurs `available()` dit non, et les outils ne sont pas annoncés.
//!
//! Jamais depuis le fil de l'interface : les réponses y arrivent, l'attendre
//! dessus serait s'attendre soi-même.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tauri::webview::Webview;

use crate::held::held;

pub fn available() -> bool {
    cfg!(windows)
}

/// Combien de lignes de console on garde par page.
const LINES: usize = 200;

/// Ce que la page a raconté depuis qu'on l'écoute.
#[derive(Default)]
pub struct Watch {
    /// Une navigation est partie et n'a pas fini.
    pub loading: AtomicBool,
    /// La dernière navigation : `None` si elle a abouti, sinon pourquoi.
    pub failed: Mutex<Option<String>>,
    /// Le code HTTP de la dernière page.
    pub status: Mutex<i32>,
    pub console: Mutex<VecDeque<String>>,
    /// Répondre « oui » à la prochaine fenêtre de confirmation. Non par défaut :
    /// c'est la réponse qui ne supprime rien.
    pub accept: AtomicBool,
    /// Combien de navigations sont parties : dit si un geste en a lancé une.
    pub started: AtomicU64,
    /// La navigation en cours. La fin d'une plus ancienne ne compte pas.
    nav: AtomicU64,
    /// Un fichier proposé à la place d'une page. Rien n'est téléchargé.
    pub download: Mutex<Option<String>>,
    /// La dernière réponse d'un serveur à une navigation, même quand rien ne
    /// s'affiche : son code HTTP et son genre.
    pub answer: Mutex<Option<(i64, String)>>,
    /// Les requêtes en vol dont la page attend la réponse, et depuis quand.
    /// Ni flux ni WebSocket : ceux-là ne finissent pas.
    pending: Mutex<HashMap<String, Instant>>,
}

impl Watch {
    pub fn note(&self, line: String) {
        let mut c = held(&self.console);
        if c.len() == LINES {
            c.pop_front();
        }
        c.push_back(line);
    }

    pub fn is_loading(&self) -> bool {
        self.loading.load(Ordering::SeqCst)
    }

    /// Une requête partie depuis `since` attend-elle encore sa réponse ?
    pub fn busy(&self, since: Instant) -> bool {
        held(&self.pending).values().any(|t| *t >= since)
    }

    fn network(&self, event: &str, v: &Value) {
        let Some(id) = v.get("requestId").and_then(Value::as_str) else { return };
        if event == "Network.responseReceived" {
            if v.get("type").and_then(Value::as_str) == Some("Document") {
                let kind = v.pointer("/response/mimeType").and_then(Value::as_str).unwrap_or("").to_string();
                *held(&self.answer) = v.pointer("/response/status").and_then(Value::as_i64).map(|s| (s, kind));
            }
            return;
        }
        let mut p = held(&self.pending);
        if event != "Network.requestWillBeSent" {
            p.remove(id);
        } else if matches!(v.get("type").and_then(Value::as_str), Some("XHR" | "Fetch" | "Script")) && p.len() < 500 {
            p.insert(id.to_string(), Instant::now());
        }
    }
}

/// Une ligne lisible d'un événement de console, ou `None` s'il n'y a rien à dire.
fn say(event: &str, v: &Value) -> Option<String> {
    let s = |p: &str| v.pointer(p).and_then(Value::as_str).unwrap_or("").to_string();
    let line = match event {
        "Runtime.consoleAPICalled" => {
            let args: Vec<String> = v
                .get("args")
                .and_then(Value::as_array)?
                .iter()
                .map(|a| match a.get("value") {
                    Some(Value::String(s)) => s.clone(),
                    Some(other) => other.to_string(),
                    None => a.get("description").and_then(Value::as_str).unwrap_or("…").to_string(),
                })
                .collect();
            format!("[{}] {}", s("/type"), args.join(" "))
        }
        "Runtime.exceptionThrown" => {
            let d = s("/exceptionDetails/exception/description");
            let text = if d.is_empty() { s("/exceptionDetails/text") } else { d };
            format!("[error] {text}")
        }
        "Page.fileChooserOpened" => {
            "[dialog] la page demande de choisir un fichier : cet outil ne sait pas en envoyer, rien n'a été choisi".into()
        }
        "Log.entryAdded" => format!("[{}] {} {}", s("/entry/level"), s("/entry/text"), s("/entry/url")),
        _ => return None,
    };
    Some(line.trim_end().chars().take(1500).collect())
}

/// Est-ce une ligne d'erreur ? (`browser_console` ne montre qu'elles par défaut.)
pub fn is_error(line: &str) -> bool {
    line.starts_with("[error]") || line.starts_with("[assert]")
}

// ------------------------------------------------- les onglets de l'humain

/// Le monde à part où vit notre script dans une page visitée : le même document,
/// mais ni les mêmes variables ni les mêmes fonctions. La page ne peut ni le
/// lire, ni remplacer ce dont il se sert, ni parler à sa place.
pub const WORLD: &str = "better-vibes";
/// Ce que notre script appelle pour nous parler. N'existe que dans son monde.
const BINDING: &str = "__bv";

/// Ce qu'un onglet raconte. Dit sur le fil de l'interface : ne rien y attendre.
pub enum Told {
    /// Notre script, et le contexte d'où il parle.
    Message(i64, String),
    /// Une navigation part (avec son adresse) ou finit.
    Loading(Option<String>),
    /// L'adresse a changé, même sans rechargement.
    Source(String),
    Zoom(f64),
    /// Une touche. Rendre `true` la garde pour nous.
    Key { vk: u32, ctrl: bool, shift: bool, alt: bool },
    /// La page ouvre une fenêtre et veut garder le lien avec elle.
    Popup(Popup, String),
    /// La page a demandé à se fermer (`window.close`), et `wry` l'a déjà fait.
    Closed,
}

pub type Tell = Arc<dyn Fn(Told) -> bool + Send + Sync>;

/// Par quoi un onglet commence.
pub enum Start {
    Go(String),
    /// La fenêtre qu'une autre page vient de demander.
    Popup(Popup),
}

#[cfg(windows)]
mod os {
    use super::*;
    use std::sync::mpsc::sync_channel;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{
        ContentLoadingEventHandler, WindowCloseRequestedEventHandler,
        CallDevToolsProtocolMethodCompletedHandler, ClearBrowsingDataCompletedHandler,
        DevToolsProtocolEventReceivedEventHandler, NavigationCompletedEventHandler,
        AcceleratorKeyPressedEventHandler, DownloadStartingEventHandler, NavigationStartingEventHandler,
        NewWindowRequestedEventHandler, ScriptDialogOpeningEventHandler, SourceChangedEventHandler,
        ZoomFactorChangedEventHandler,
    };
    use windows_core::{Interface, BOOL, HSTRING, PWSTR};

    /// Ce que WebView2 rend et qu'il faut libérer : la crate le fait.
    fn text(p: PWSTR) -> String {
        webview2_com::take_pwstr(p)
    }

    fn on_view<T: Send + 'static>(
        wv: &Webview,
        wait: Duration,
        f: impl FnOnce(ICoreWebView2, std::sync::mpsc::SyncSender<Result<T, String>>) -> windows_core::Result<()>
            + Send
            + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = sync_channel(1);
        wv.with_webview(move |p| {
            let done = tx.clone();
            let run = unsafe { p.controller().CoreWebView2() }.and_then(|core| f(core, tx));
            if let Err(e) = run {
                let _ = done.try_send(Err(e.message().to_string()));
            }
        })
        .map_err(|e| e.to_string())?;
        rx.recv_timeout(wait)
            .map_err(|_| "la page n'a pas répondu à temps".to_string())?
    }

    pub fn call(wv: &Webview, method: &str, params: Value, wait: Duration) -> Result<Value, String> {
        let method = HSTRING::from(method);
        let params = HSTRING::from(params.to_string());
        let raw = on_view::<String>(wv, wait, move |core, tx| unsafe {
            core.CallDevToolsProtocolMethod(
                &method,
                &params,
                &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |code, json| {
                    // Sur un refus, le protocole met sa raison dans le corps.
                    let _ = tx.try_send(match code {
                        Ok(()) => Ok(json),
                        Err(e) => Err(serde_json::from_str::<Value>(&json)
                            .ok()
                            .and_then(|v| v.get("message").and_then(Value::as_str).map(str::to_string))
                            .unwrap_or_else(|| e.message().to_string())),
                    });
                    Ok(())
                })),
            )
        })?;
        Ok(serde_json::from_str(&raw).unwrap_or(Value::Null))
    }

    pub fn attach(wv: &Webview, agent: bool) -> Result<Arc<Watch>, String> {
        let watch = Arc::new(Watch::default());
        let w = watch.clone();
        on_view::<()>(wv, Duration::from_secs(20), move |core, tx| unsafe {
            let mut token = 0i64;
            let on = w.clone();
            core.add_NavigationStarting(
                &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                    let mut id = 0u64;
                    if let Some(args) = args {
                        args.NavigationId(&mut id)?;
                    }
                    on.nav.store(id, Ordering::SeqCst);
                    held(&on.pending).clear();
                    on.loading.store(true, Ordering::SeqCst);
                    on.started.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                })),
                &mut token,
            )?;
            let on = w.clone();
            core.add_NavigationCompleted(
                &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
                        let mut id = 0u64;
                        args.NavigationId(&mut id)?;
                        if id != on.nav.load(Ordering::SeqCst) {
                            return Ok(());
                        }
                        let mut ok = BOOL::default();
                        args.IsSuccess(&mut ok)?;
                        let mut why = COREWEBVIEW2_WEB_ERROR_STATUS::default();
                        args.WebErrorStatus(&mut why)?;
                        // Remplacée par une autre avant d'aboutir : pas un échec.
                        let aborted = why == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
                            || why == COREWEBVIEW2_WEB_ERROR_STATUS_CONNECTION_ABORTED;
                        let mut http = 0;
                        if let Ok(a2) = args.cast::<ICoreWebView2NavigationCompletedEventArgs2>() {
                            a2.HttpStatusCode(&mut http)?;
                        }
                        *held(&on.status) = http;
                        *held(&on.failed) = (!ok.as_bool() && !aborted && http == 0).then(|| match why {
                            COREWEBVIEW2_WEB_ERROR_STATUS_HOST_NAME_NOT_RESOLVED => "adresse introuvable".into(),
                            COREWEBVIEW2_WEB_ERROR_STATUS_CANNOT_CONNECT
                            | COREWEBVIEW2_WEB_ERROR_STATUS_SERVER_UNREACHABLE => "aucun serveur ne répond à cette adresse".into(),
                            COREWEBVIEW2_WEB_ERROR_STATUS_TIMEOUT => "le serveur n'a pas répondu à temps".into(),
                            // WebView2 ne dit pas toujours pourquoi : un port fermé sur
                            // ce poste arrive ici.
                            COREWEBVIEW2_WEB_ERROR_STATUS_UNKNOWN => "aucun serveur ne répond à cette adresse, ou il a coupé".into(),
                            other => format!("erreur {}", other.0),
                        });
                    }
                    on.loading.store(false, Ordering::SeqCst);
                    Ok(())
                })),
                &mut token,
            )?;

            if agent {
                // Personne ne voit cette page : une fenêtre de dialogue la
                // figerait pour toujours. On répond, et on le note.
                core.Settings()?.SetAreDefaultScriptDialogsEnabled(false)?;
                let on = w.clone();
                core.add_ScriptDialogOpening(
                    &ScriptDialogOpeningEventHandler::create(Box::new(move |_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let mut kind = COREWEBVIEW2_SCRIPT_DIALOG_KIND::default();
                        args.Kind(&mut kind)?;
                        let mut message = PWSTR::null();
                        args.Message(&mut message)?;
                        let message = text(message);
                        // Quitter la page n'est pas une question : la retenir
                        // bloquerait toute navigation.
                        let leave = kind == COREWEBVIEW2_SCRIPT_DIALOG_KIND_BEFOREUNLOAD;
                        let yes = leave || on.accept.swap(false, Ordering::SeqCst);
                        if yes {
                            args.Accept()?;
                        }
                        if !leave {
                            on.note(format!(
                                "[dialog] « {message} » — répondu {}",
                                if yes { "oui" } else { "non" }
                            ));
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
                let on = w.clone();
                core.cast::<ICoreWebView2_4>()?.add_DownloadStarting(
                    &DownloadStartingEventHandler::create(Box::new(move |_, args| {
                        if let Some(args) = args {
                            let mut url = PWSTR::null();
                            args.DownloadOperation()?.Uri(&mut url)?;
                            *held(&on.download) = Some(text(url));
                            // Ni fichier sur le disque, ni fenêtre que personne
                            // ne verrait.
                            args.SetCancel(true)?;
                            args.SetHandled(true)?;
                        }
                        Ok(())
                    })),
                    &mut token,
                )?;
                for name in [
                    "Runtime.consoleAPICalled",
                    "Runtime.exceptionThrown",
                    "Log.entryAdded",
                    "Page.fileChooserOpened",
                    "Network.requestWillBeSent",
                    "Network.responseReceived",
                    "Network.loadingFinished",
                    "Network.loadingFailed",
                ] {
                    let on = w.clone();
                    core.GetDevToolsProtocolEventReceiver(&HSTRING::from(name))?
                        .add_DevToolsProtocolEventReceived(
                            &DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                                let Some(args) = args else { return Ok(()) };
                                let mut raw = PWSTR::null();
                                args.ParameterObjectAsJson(&mut raw)?;
                                if let Ok(v) = serde_json::from_str(&text(raw)) {
                                    if name.starts_with("Network.") {
                                        on.network(name, &v);
                                    } else if let Some(line) = say(name, &v) {
                                        on.note(line);
                                    }
                                }
                                Ok(())
                            })),
                            &mut token,
                        )?;
                }
            }
            let _ = tx.try_send(Ok(()));
            Ok(())
        })?;
        if agent {
            for (m, params) in [
                ("Runtime.enable", json!({})),
                ("Log.enable", json!({})),
                ("Page.enable", json!({})),
                // Personne ne voit la fenêtre « choisir un fichier » : elle
                // resterait ouverte. On note qu'elle a été demandée.
                ("Page.setInterceptFileChooserDialog", json!({ "enabled": true })),
                // Pour savoir ce qui est en vol, pas pour garder les réponses.
                ("Network.enable", json!({ "maxTotalBufferSize": 100_000, "maxResourceBufferSize": 50_000 })),
            ] {
                call(wv, m, params, Duration::from_secs(10))?;
            }
        }
        Ok(watch)
    }

    /// Un ordre dont on n'attend pas la réponse : permis depuis le fil de
    /// l'interface.
    pub fn post(wv: &Webview, method: &str, params: Value) {
        let (method, params) = (HSTRING::from(method), HSTRING::from(params.to_string()));
        let _ = wv.with_webview(move |p| unsafe {
            if let Ok(core) = p.controller().CoreWebView2() {
                let _ = send(&core, &method, &params, || {});
            }
        });
    }

    unsafe fn send(core: &ICoreWebView2, method: &HSTRING, params: &HSTRING, then: impl FnOnce() + 'static) -> windows_core::Result<()> {
        let name = method.clone();
        core.CallDevToolsProtocolMethod(
            method,
            params,
            &CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |code, json| {
                if code.is_err() {
                    log::warn!("[navigateur] {name} refusé : {json}");
                }
                then();
                Ok(())
            })),
        )
    }

    /// Une fenêtre demandée par une page, en attente de l'onglet qui la prendra.
    /// Sans réponse, la page qui l'a demandée reste suspendue.
    pub struct Popup {
        args: ICoreWebView2NewWindowRequestedEventArgs,
        deferral: ICoreWebView2Deferral,
        env: ICoreWebView2Environment,
    }
    // Ces objets n'appartiennent qu'au fil de l'interface. On ne fait que les
    // porter d'un fil à l'autre : rien ne les appelle ailleurs que sur lui.
    unsafe impl Send for Popup {}

    impl Popup {
        /// Le navigateur dans lequel l'onglet doit naître pour pouvoir la prendre.
        pub fn environment(&self) -> ICoreWebView2Environment {
            self.env.clone()
        }
        /// Sur le fil de l'interface.
        pub fn refuse(self) {
            unsafe {
                let _ = self.deferral.Complete();
            }
        }
        unsafe fn give(self, core: &ICoreWebView2) {
            if let Err(e) = self.args.SetNewWindow(core) {
                log::warn!("[navigateur] fenêtre non reliée : {}", e.message());
            }
            let _ = self.deferral.Complete();
        }
    }

    /// Équipe un onglet neuf, **avant** sa première page : notre script dans son
    /// monde à part, l'appareil imité, et de quoi suivre ce qui s'y passe.
    pub fn equip(wv: &Webview, script: String, orders: Vec<(&'static str, Value)>, start: Start, tell: Tell) -> Result<(), String> {
        wv.with_webview(move |p| unsafe {
            let controller = p.controller();
            let Ok(core) = controller.CoreWebView2() else { return };
            if let Err(e) = listen(&controller, &core, &tell) {
                log::error!("[navigateur] onglet mal équipé : {}", e.message());
            }
            let mut all = vec![
                bind(),
                ("Page.enable", json!({})),
                ("Page.addScriptToEvaluateOnNewDocument", json!({ "source": script, "worldName": WORLD })),
            ];
            all.extend(orders);
            for (m, params) in &all {
                let _ = send(&core, &HSTRING::from(*m), &HSTRING::from(params.to_string()), || {});
            }
            // Les ordres s'exécutent dans l'ordre : quand celui-ci a répondu,
            // les autres sont en place.
            let go = core.clone();
            let _ = send(&core, &HSTRING::from("Page.getFrameTree"), &HSTRING::from("{}"), move || match start {
                Start::Go(url) => {
                    let _ = go.Navigate(&HSTRING::from(url));
                }
                Start::Popup(popup) => popup.give(&go),
            });
        })
        .map_err(|e| e.to_string())
    }

    /// Le canal de notre script, dans son monde et nulle part ailleurs.
    fn bind() -> (&'static str, Value) {
        ("Runtime.addBinding", json!({ "name": BINDING, "executionContextName": WORLD }))
    }

    unsafe fn listen(controller: &ICoreWebView2Controller, core: &ICoreWebView2, tell: &Tell) -> windows_core::Result<()> {
        let mut token = 0i64;
        let settings = core.Settings()?;
        settings.SetAreDevToolsEnabled(true)?;
        settings.SetIsZoomControlEnabled(true)?;

        let on = tell.clone();
        core.GetDevToolsProtocolEventReceiver(&HSTRING::from("Runtime.bindingCalled"))?
            .add_DevToolsProtocolEventReceived(
                &DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                    let Some(args) = args else { return Ok(()) };
                    let mut raw = PWSTR::null();
                    args.ParameterObjectAsJson(&mut raw)?;
                    let v: Value = serde_json::from_str(&text(raw)).unwrap_or(Value::Null);
                    if v.get("name").and_then(Value::as_str) == Some(BINDING) {
                        if let (Some(ctx), Some(said)) =
                            (v.get("executionContextId").and_then(Value::as_i64), v.get("payload").and_then(Value::as_str))
                        {
                            on(Told::Message(ctx, said.to_string()));
                        }
                    }
                    Ok(())
                })),
                &mut token,
            )?;

        let on = tell.clone();
        core.add_NavigationStarting(
            &NavigationStartingEventHandler::create(Box::new(move |_, args| {
                if let Some(args) = args {
                    let mut url = PWSTR::null();
                    args.Uri(&mut url)?;
                    on(Told::Loading(Some(text(url))));
                }
                Ok(())
            })),
            &mut token,
        )?;
        // Changer de site change de processus, et le nouveau ne connaît pas notre
        // canal. `Runtime.enable` l'y porterait tout seul, mais une page sait le
        // détecter, et des sites de connexion y voient un robot. On le repose
        // donc à chaque page ; le script attend de l'avoir (`annotate.js`).
        core.add_ContentLoading(
            &ContentLoadingEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    let (m, params) = bind();
                    let _ = send(&core, &HSTRING::from(m), &HSTRING::from(params.to_string()), || {});
                }
                Ok(())
            })),
            &mut token,
        )?;
        let on = tell.clone();
        // Un onglet naît sur une page vide : « Précédent » n'a pas à y ramener.
        let born = std::cell::Cell::new(false);
        core.add_NavigationCompleted(
            &NavigationCompletedEventHandler::create(Box::new(move |core, _| {
                if let (Some(core), false) = (core, born.get()) {
                    let mut url = PWSTR::null();
                    core.Source(&mut url)?;
                    if text(url) != "about:blank" {
                        born.set(true);
                        let _ = send(&core, &HSTRING::from("Page.resetNavigationHistory"), &HSTRING::from("{}"), || {});
                    }
                }
                on(Told::Loading(None));
                Ok(())
            })),
            &mut token,
        )?;
        let on = tell.clone();
        core.add_SourceChanged(
            &SourceChangedEventHandler::create(Box::new(move |core, _| {
                if let Some(core) = core {
                    let mut url = PWSTR::null();
                    core.Source(&mut url)?;
                    on(Told::Source(text(url)));
                }
                Ok(())
            })),
            &mut token,
        )?;
        let on = tell.clone();
        controller.add_ZoomFactorChanged(
            &ZoomFactorChangedEventHandler::create(Box::new(move |controller, _| {
                if let Some(c) = controller {
                    let mut z = 1.0;
                    c.ZoomFactor(&mut z)?;
                    on(Told::Zoom(z));
                }
                Ok(())
            })),
            &mut token,
        )?;
        let on = tell.clone();
        controller.add_AcceleratorKeyPressed(
            &AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                use windows::Win32::UI::Input::KeyboardAndMouse::GetKeyState;
                let Some(args) = args else { return Ok(()) };
                let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
                args.KeyEventKind(&mut kind)?;
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                    return Ok(());
                }
                let mut vk = 0u32;
                args.VirtualKey(&mut vk)?;
                let down = |k: i32| GetKeyState(k) < 0;
                // Majuscule, Contrôle, Alt.
                if on(Told::Key { vk, ctrl: down(0x11), shift: down(0x10), alt: down(0x12) }) {
                    args.SetHandled(true)?;
                }
                Ok(())
            })),
            &mut token,
        )?;

        let on = tell.clone();
        core.add_WindowCloseRequested(
            &WindowCloseRequestedEventHandler::create(Box::new(move |_, _| {
                on(Told::Closed);
                Ok(())
            })),
            &mut token,
        )?;

        let on = tell.clone();
        let env = core.cast::<ICoreWebView2_2>()?.Environment()?;
        core.add_NewWindowRequested(
            &NewWindowRequestedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                // `wry` a déjà répondu non, avant nous. On ne revient dessus que
                // pour une vraie page, demandée par un geste.
                let mut asked = BOOL::default();
                args.IsUserInitiated(&mut asked)?;
                let mut url = PWSTR::null();
                args.Uri(&mut url)?;
                let url = text(url);
                let page = url.is_empty() || url == "about:blank" || url.starts_with("http://") || url.starts_with("https://");
                if !asked.as_bool() || !page {
                    return Ok(());
                }
                let mut sized = BOOL::default();
                args.WindowFeatures()?.HasSize(&mut sized)?;
                if sized.as_bool() {
                    // Une petite fenêtre — « Se connecter avec Google ». Celle du
                    // navigateur montre son adresse, garde le lien avec la page
                    // qui l'ouvre, et se ferme quand elle le demande.
                    args.SetHandled(false)?;
                    return Ok(());
                }
                let popup = Popup { deferral: args.GetDeferral()?, args, env: env.clone() };
                on(Told::Popup(popup, url));
                Ok(())
            })),
            &mut token,
        )?;
        Ok(())
    }

    /// Les boutons du navigateur, sans passer par la page.
    pub fn button(wv: &Webview, what: &str) -> Result<(), String> {
        let what = what.to_string();
        wv.with_webview(move |p| unsafe {
            let Ok(core) = p.controller().CoreWebView2() else { return };
            let _ = match what.as_str() {
                "back" => core.GoBack(),
                "forward" => core.GoForward(),
                "reload" => core.Reload(),
                "stop" => core.Stop(),
                "devtools" => core.OpenDevToolsWindow(),
                _ => Ok(()),
            };
        })
        .map_err(|e| e.to_string())
    }

    pub fn clear(wv: &Webview) -> Result<(), String> {
        on_view::<()>(wv, Duration::from_secs(60), |core, tx| unsafe {
            core.cast::<ICoreWebView2_13>()?
                .Profile()?
                .cast::<ICoreWebView2Profile2>()?
                .ClearBrowsingDataAll(&ClearBrowsingDataCompletedHandler::create(Box::new(move |code| {
                    let _ = tx.try_send(code.map_err(|e| e.message().to_string()));
                    Ok(())
                })))
        })
    }
}

#[cfg(not(windows))]
mod os {
    use super::*;
    const NO: &str = "le navigateur intégré ne se pilote que sous Windows pour l'instant";

    pub fn call(_: &Webview, _: &str, _: Value, _: Duration) -> Result<Value, String> {
        Err(NO.into())
    }
    pub fn attach(_: &Webview, _: bool) -> Result<Arc<Watch>, String> {
        Err(NO.into())
    }
    pub fn post(_: &Webview, _: &str, _: Value) {}
    pub struct Popup;
    impl Popup {
        pub fn refuse(self) {}
    }
    pub fn equip(_: &Webview, _: String, _: Vec<(&'static str, Value)>, _: Start, _: Tell) -> Result<(), String> {
        Err(NO.into())
    }
    pub fn button(wv: &Webview, what: &str) -> Result<(), String> {
        let js = match what {
            "back" => "history.back()",
            "forward" => "history.forward()",
            "reload" => "location.reload()",
            "stop" => "window.stop()",
            _ => return Err(NO.into()),
        };
        wv.eval(js).map_err(|e| e.to_string())
    }
    /// Pas de repli : ailleurs que sous Windows, le profil n'est pas séparé, et
    /// tout effacer emporterait la session de l'application elle-même.
    pub fn clear(_: &Webview) -> Result<(), String> {
        Err(NO.into())
    }
}

pub use os::{attach, button, clear, equip, post, Popup};

pub fn call(wv: &Webview, method: &str, params: Value) -> Result<Value, String> {
    os::call(wv, method, params, Duration::from_secs(20))
}

/// L'état de la page, sans insister : tant qu'un serveur n'a pas répondu, le
/// navigateur garde nos questions pour lui.
pub fn ready_state(wv: &Webview) -> Option<String> {
    let v = os::call(wv, "Runtime.evaluate", json!({ "expression": "document.readyState" }), Duration::from_secs(1)).ok()?;
    v.pointer("/result/value").and_then(Value::as_str).map(str::to_string)
}

/// Évalue `js` dans la page et rend sa valeur, promesse comprise.
pub fn eval(wv: &Webview, js: &str) -> Result<Value, String> {
    eval_in(wv, None, js)
}

/// La même chose dans un monde donné (`Page.createIsolatedWorld`).
pub fn eval_in(wv: &Webview, world: Option<i64>, js: &str) -> Result<Value, String> {
    let mut params = json!({ "expression": js, "returnByValue": true, "awaitPromise": true });
    if let Some(id) = world {
        params["contextId"] = json!(id);
    }
    let out = call(wv, "Runtime.evaluate", params)?;
    if let Some(e) = out.get("exceptionDetails") {
        return Err(e
            .pointer("/exception/description")
            .or_else(|| e.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("erreur dans la page")
            .to_string());
    }
    Ok(out.pointer("/result/value").cloned().unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn la_console_se_lit() {
        let v = json!({ "type": "error", "args": [{ "value": "raté" }, { "value": 3 }, { "description": "Object" }] });
        let line = say("Runtime.consoleAPICalled", &v).unwrap();
        assert_eq!(line, "[error] raté 3 Object");
        assert!(is_error(&line));
        let v = json!({ "exceptionDetails": { "text": "Uncaught", "exception": { "description": "TypeError: x" } } });
        assert_eq!(say("Runtime.exceptionThrown", &v).unwrap(), "[error] TypeError: x");
        assert!(!is_error("[log] bonjour"));
    }

    #[test]
    fn une_requete_en_vol_se_sait() {
        let w = Watch::default();
        let t = Instant::now();
        w.network("Network.requestWillBeSent", &json!({ "requestId": "1", "type": "Fetch" }));
        w.network("Network.requestWillBeSent", &json!({ "requestId": "2", "type": "EventSource" }));
        assert!(w.busy(t) && !w.busy(Instant::now() + Duration::from_secs(1)));
        w.network("Network.loadingFinished", &json!({ "requestId": "1" }));
        assert!(!w.busy(t), "un flux ne retient personne");
    }

    #[test]
    fn la_console_ne_grossit_pas_sans_fin() {
        let w = Watch::default();
        for i in 0..LINES + 5 {
            w.note(i.to_string());
        }
        assert_eq!(held(&w.console).len(), LINES);
        assert_eq!(held(&w.console).front().unwrap(), "5");
    }
}

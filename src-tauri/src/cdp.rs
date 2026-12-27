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

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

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
        "Log.entryAdded" => format!("[{}] {} {}", s("/entry/level"), s("/entry/text"), s("/entry/url")),
        _ => return None,
    };
    Some(line.trim_end().chars().take(1500).collect())
}

/// Est-ce une ligne d'erreur ? (`browser_console` ne montre qu'elles par défaut.)
pub fn is_error(line: &str) -> bool {
    line.starts_with("[error]") || line.starts_with("[assert]")
}

#[cfg(windows)]
mod os {
    use super::*;
    use std::sync::mpsc::sync_channel;
    use webview2_com::Microsoft::Web::WebView2::Win32::*;
    use webview2_com::{
        CallDevToolsProtocolMethodCompletedHandler, ClearBrowsingDataCompletedHandler,
        DevToolsProtocolEventReceivedEventHandler, NavigationCompletedEventHandler,
        NavigationStartingEventHandler, ScriptDialogOpeningEventHandler,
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
                &NavigationStartingEventHandler::create(Box::new(move |_, _| {
                    on.loading.store(true, Ordering::SeqCst);
                    Ok(())
                })),
                &mut token,
            )?;
            let on = w.clone();
            core.add_NavigationCompleted(
                &NavigationCompletedEventHandler::create(Box::new(move |_, args| {
                    if let Some(args) = args {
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
                for name in ["Runtime.consoleAPICalled", "Runtime.exceptionThrown", "Log.entryAdded"] {
                    let on = w.clone();
                    core.GetDevToolsProtocolEventReceiver(&HSTRING::from(name))?
                        .add_DevToolsProtocolEventReceived(
                            &DevToolsProtocolEventReceivedEventHandler::create(Box::new(move |_, args| {
                                let Some(args) = args else { return Ok(()) };
                                let mut raw = PWSTR::null();
                                args.ParameterObjectAsJson(&mut raw)?;
                                if let Ok(v) = serde_json::from_str(&text(raw)) {
                                    if let Some(line) = say(name, &v) {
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
            for m in ["Runtime.enable", "Log.enable"] {
                call(wv, m, json!({}), Duration::from_secs(10))?;
            }
        }
        Ok(watch)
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
    /// Pas de repli : ailleurs que sous Windows, le profil n'est pas séparé, et
    /// tout effacer emporterait la session de l'application elle-même.
    pub fn clear(_: &Webview) -> Result<(), String> {
        Err(NO.into())
    }
}

pub use os::{attach, clear};

pub fn call(wv: &Webview, method: &str, params: Value) -> Result<Value, String> {
    os::call(wv, method, params, Duration::from_secs(20))
}

/// Évalue `js` dans la page et rend sa valeur, promesse comprise.
pub fn eval(wv: &Webview, js: &str) -> Result<Value, String> {
    let out = call(
        wv,
        "Runtime.evaluate",
        json!({ "expression": js, "returnByValue": true, "awaitPromise": true }),
    )?;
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
    fn la_console_ne_grossit_pas_sans_fin() {
        let w = Watch::default();
        for i in 0..LINES + 5 {
            w.note(i.to_string());
        }
        assert_eq!(held(&w.console).len(), LINES);
        assert_eq!(held(&w.console).front().unwrap(), "5");
    }
}

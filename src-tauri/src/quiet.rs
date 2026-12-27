//! Un greffon Tauri qui ne touche pas aux pages des autres.
//!
//! Deux greffons remplacent des fonctions du navigateur dans **toutes** les
//! webviews : `dialog` réécrit `alert` et `confirm`, `opener` détourne les liens
//! `target="_blank"`. Chez nous, c'est voulu. Dans un site visité, c'est un
//! dégât : ce `confirm` rend une promesse, et une promesse vaut « vrai ».
//! `if (confirm("Tout supprimer ?"))` supprimait donc, sans rien demander.

use tauri::plugin::Plugin;
use tauri::webview::PageLoadPayload;
use tauri::{AppHandle, RunEvent, Runtime, Url, Webview, Window};

/// Les webviews où un site s'affiche : les onglets de l'aperçu
/// (`preview::attach`) et les pages des agents (`browser::open_tab`).
const VISITED: &str = r"/^(preview-.*-tab\d+|agent-browser-.*)$/";

pub struct Quiet<P>(pub P);

impl<R: Runtime, P: Plugin<R>> Plugin<R> for Quiet<P> {
    fn name(&self) -> &'static str {
        self.0.name()
    }
    fn initialize(&mut self, app: &AppHandle<R>, config: serde_json::Value) -> Result<(), Box<dyn std::error::Error>> {
        self.0.initialize(app, config)
    }
    fn initialization_script(&self) -> Option<String> {
        let script = self.0.initialization_script_2()?.script;
        Some(format!(
            "if (!{VISITED}.test(window.__TAURI_INTERNALS__?.metadata?.currentWebview?.label ?? '')) {{ {script} }}"
        ))
    }
    fn window_created(&mut self, window: Window<R>) {
        self.0.window_created(window)
    }
    fn webview_created(&mut self, webview: Webview<R>) {
        self.0.webview_created(webview)
    }
    fn on_navigation(&mut self, webview: &Webview<R>, url: &Url) -> bool {
        self.0.on_navigation(webview, url)
    }
    fn on_page_load(&mut self, webview: &Webview<R>, payload: &PageLoadPayload<'_>) {
        self.0.on_page_load(webview, payload)
    }
    fn on_event(&mut self, app: &AppHandle<R>, event: &RunEvent) {
        self.0.on_event(app, event)
    }
    fn extend_api(&mut self, invoke: tauri::ipc::Invoke<R>) -> bool {
        self.0.extend_api(invoke)
    }
}

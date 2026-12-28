//! Se faire passer pour un téléphone.
//!
//! Une fenêtre étroite ne suffit pas : une page lit aussi le nom du navigateur,
//! le tactile, la densité de l'écran, et décide là-dessus. Un appareil donne les
//! quatre ensemble. Servi aux agents (`browser.rs`) et à l'humain (`preview.rs`).

use serde_json::{json, Value};

#[derive(Debug, Clone, PartialEq)]
pub struct Device {
    pub id: &'static str,
    pub name: &'static str,
    pub width: u32,
    pub height: u32,
    pub dpr: u32,
    pub mobile: bool,
}

pub const DESKTOP: Device = Device { id: "ordinateur", name: "Ordinateur", width: 1280, height: 800, dpr: 1, mobile: false };

/// Les mêmes identifiants que dans `src/windows/Preview.tsx` et `mcp.rs`.
const ALL: &[Device] = &[
    DESKTOP,
    Device { id: "iphone", name: "iPhone", width: 390, height: 844, dpr: 3, mobile: true },
    Device { id: "android", name: "Android", width: 360, height: 800, dpr: 3, mobile: true },
    Device { id: "tablette", name: "iPad", width: 820, height: 1180, dpr: 2, mobile: true },
];

pub fn find(id: &str) -> Option<Device> {
    ALL.iter().find(|d| d.id == id).cloned()
}

impl Device {
    /// Une largeur sans appareil : étroite, c'est un téléphone.
    pub fn of_width(width: u32) -> Device {
        let width = width.clamp(320, 1920);
        let base = if width < 600 { find("iphone").expect("dans la liste") } else { DESKTOP };
        Device { width, ..base }
    }

    /// Ce que la page lit de son navigateur. `None` : le vrai.
    fn agent(&self) -> Option<Value> {
        // L'iPad se présente comme un Mac : c'est ce que fait le vrai.
        match self.id {
            "iphone" => Some(json!({
                "userAgent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
                "platform": "iPhone",
            })),
            "tablette" => Some(json!({
                "userAgent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
                "platform": "MacIntel",
            })),
            "android" => {
                // La version du moteur installé : une vieille ferait dire à des
                // sites « mets ton navigateur à jour ».
                let full = tauri::webview_version().unwrap_or_default();
                let major = full.split('.').next().filter(|m| !m.is_empty()).unwrap_or("143").to_string();
                Some(json!({
                    "userAgent": format!("Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{major}.0.0.0 Mobile Safari/537.36"),
                    "platform": "Linux armv81",
                    "userAgentMetadata": {
                        "brands": [{ "brand": "Chromium", "version": major }, { "brand": "Google Chrome", "version": major }],
                        "platform": "Android", "platformVersion": "15.0.0", "architecture": "", "model": "Pixel 9", "mobile": true,
                    },
                }))
            }
            _ => None,
        }
    }

    /// Les ordres qui donnent cet appareil à une page. `scale` : la vue réduite
    /// pour tenir dans la fenêtre, sans que la page le sache.
    pub fn orders(&self, scale: f64) -> Vec<(&'static str, Value)> {
        vec![
            self.metrics(scale),
            ("Emulation.setTouchEmulationEnabled", json!({ "enabled": self.mobile, "maxTouchPoints": 5 })),
            ("Emulation.setUserAgentOverride", self.agent().unwrap_or_else(|| json!({ "userAgent": "" }))),
        ]
    }

    pub fn metrics(&self, scale: f64) -> (&'static str, Value) {
        (
            "Emulation.setDeviceMetricsOverride",
            json!({
                "width": self.width, "height": self.height, "deviceScaleFactor": self.dpr, "mobile": self.mobile,
                "screenWidth": self.width, "screenHeight": self.height, "scale": scale,
            }),
        )
    }

    /// Pour l'humain : sa souris devient un doigt.
    pub fn finger(&self) -> (&'static str, Value) {
        ("Emulation.setEmitTouchEventsForMouse", json!({ "enabled": self.mobile, "configuration": if self.mobile { "mobile" } else { "desktop" } }))
    }

    pub fn say(&self) -> String {
        format!("{} ({}×{}{})", self.name, self.width, self.height, if self.mobile { ", tactile" } else { "" })
    }
}

/// Rendre la page à la fenêtre telle qu'elle est.
pub fn release() -> Vec<(&'static str, Value)> {
    vec![
        ("Emulation.clearDeviceMetricsOverride", json!({})),
        ("Emulation.setTouchEmulationEnabled", json!({ "enabled": false })),
        DESKTOP.finger(),
        ("Emulation.setUserAgentOverride", json!({ "userAgent": "" })),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn une_largeur_de_telephone_donne_un_telephone() {
        let d = Device::of_width(390);
        assert!(d.mobile && d.dpr == 3 && d.width == 390);
        assert!(!Device::of_width(1024).mobile);
        assert_eq!(Device::of_width(10).width, 320);
    }

    #[test]
    fn un_telephone_change_les_quatre() {
        let o = find("iphone").unwrap().orders(1.0);
        assert_eq!(o[0].1["mobile"], true);
        assert_eq!(o[1].1["enabled"], true);
        assert!(o[2].1["userAgent"].as_str().unwrap().contains("iPhone"));
        assert_eq!(DESKTOP.orders(1.0)[2].1["userAgent"], "");
        assert!(find("minitel").is_none());
    }
}

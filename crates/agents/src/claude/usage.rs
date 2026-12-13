//! ⚠ EXPÉRIMENTAL — les pourcentages du forfait Claude, lus dans `/usage`.
//!
//! Le pont Node les demande au SDK (`planUsage` dans `sidecar/claude.mjs`,
//! méthode `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`) : c'est
//! le seul endroit de l'atelier qui s'appuie dessus, et ce module le seul qui
//! lit sa réponse. Si une version de Claude Code la retire ou change sa forme,
//! on rend une liste vide, et l'atelier garde ce que les tours rapportent
//! (`rate_limit_event` : un état, sans pourcentage).
//!
//! Forme lue : `{ five_hour: {utilization, utilization_precise, resets_at},
//! seven_day: {…}, seven_day_opus: {…}, seven_day_sonnet: {…}, … }`, chaque
//! fenêtre nulle quand elle ne s'applique pas.

use serde_json::Value;

use crate::event::Limit;

/// Les fenêtres qu'on sait montrer ; les autres (promotions, essais) restent
/// dans la réponse sans qu'on les affiche.
const WINDOWS: [(&str, &str); 4] = [
    ("five_hour", "session"),
    ("seven_day", "weekly"),
    ("seven_day_opus", "weekly"),
    ("seven_day_sonnet", "weekly"),
];

/// La réponse de `/usage`, en limites. Vide si elle ne dit rien d'utilisable.
pub fn limits_of(rate_limits: &Value) -> Vec<Limit> {
    WINDOWS
        .iter()
        .filter_map(|(kind, group)| {
            let w = rate_limits.get(*kind).filter(|w| w.is_object())?;
            let percent = w
                .get("utilization_precise")
                .and_then(Value::as_f64)
                .or_else(|| w.get("utilization").and_then(Value::as_f64))?;
            Some(Limit {
                kind: kind.to_string(),
                group: group.to_string(),
                percent: Some(percent),
                status: (percent >= 100.0).then(|| "rejected".to_string()),
                resets_at: w.get("resets_at").and_then(Value::as_str).and_then(epoch),
            })
        })
        .collect()
}

/// `2026-12-18T09:00:00.634037+00:00` → secondes depuis 1970. Assez pour les
/// dates que rend le service ; `None` pour le reste.
fn epoch(iso: &str) -> Option<i64> {
    let (date, rest) = iso.split_once('T')?;
    let mut d = date.split('-').map(|x| x.parse::<i64>().ok());
    let (y, m, day) = (d.next()??, d.next()??, d.next()??);
    let (clock, offset) = match rest.find(['Z', '+', '-']) {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "Z"),
    };
    let clock = clock.split('.').next()?;
    let mut t = clock.split(':').map(|x| x.parse::<i64>().ok());
    let (h, mi, s) = (t.next()??, t.next()??, t.next().flatten().unwrap_or(0));
    let shift = match offset {
        "Z" | "" => 0,
        o => {
            let sign = if o.starts_with('-') { -1 } else { 1 };
            let mut p = o[1..].split(':').map(|x| x.parse::<i64>().ok());
            sign * (p.next()?? * 3600 + p.next().flatten().unwrap_or(0) * 60)
        }
    };
    // Jours depuis 1970 (algorithme « days from civil » de H. Hinnant).
    let (y2, m2) = if m <= 2 { (y - 1, m + 12) } else { (y, m) };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * (m2 - 3) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + h * 3600 + mi * 60 + s - shift)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn la_semaine_avec_son_pourcentage() {
        let l = limits_of(&json!({
            "five_hour": null,
            "seven_day": { "utilization": 21, "utilization_precise": 20.8, "resets_at": "2026-12-18T09:00:00.634037+00:00" },
            "tangelo": { "utilization": 3 }
        }));
        assert_eq!(l.len(), 1);
        assert_eq!(l[0].kind, "seven_day");
        assert_eq!(l[0].percent, Some(20.8));
        assert_eq!(l[0].resets_at, Some(1_797_584_400));
        assert_eq!(l[0].status, None);
    }

    #[test]
    fn une_reponse_inattendue_ne_donne_rien() {
        assert!(limits_of(&json!(null)).is_empty());
        assert!(limits_of(&json!({ "seven_day": { "utilization": null } })).is_empty());
        assert_eq!(epoch("2026-12-18T10:00:00+01:00"), Some(1_797_584_400));
        assert_eq!(epoch("pas une date"), None);
    }
}

//! Parsing of the global-shortcut config: parseable, can be disabled (`null`), and every default must carry a real modifier.

use std::collections::BTreeMap;

/// The single source of truth: `packages/desktop/accels.json` (the JS-side conflict check reads the same file).
const ACCELS_JSON: &str = include_str!("../../accels.json");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Modifier {
    CommandOrCtrl,
    Ctrl,
    Alt,
    Shift,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Accel {
    pub modifiers: Vec<Modifier>,
    pub code: String,
}

impl Accel {
    /// Order-independent identity: `CmdOrCtrl+Shift+H` and `Shift+CmdOrCtrl+H` are the same key.
    fn signature(&self) -> String {
        let mut modifiers: Vec<&Modifier> = self.modifiers.iter().collect();
        modifiers.sort_by_key(|modifier| format!("{modifier:?}"));
        let names: Vec<String> = modifiers.iter().map(|item| format!("{item:?}")).collect();
        format!("{}|{}", names.join("+"), self.code.to_ascii_lowercase())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AccelError {
    Empty,
    MissingKey,
    UnknownModifier(String),
    /// Shift alone does not count: the reader's `Shift+D` is an in-app key, so a global key must carry a real modifier to avoid stealing it.
    MissingModifier,
    /// `Escape` is the reader's close-window/unfocus key; taking it means swallowing an app key.
    ReservedKey,
    /// Two aliases registering the same key: the later one fails as "already taken" — say so clearly at load time.
    DuplicateAccelerator {
        first: String,
        second: String,
    },
    InvalidConfig,
}

fn modifier_of(name: &str) -> Result<Modifier, AccelError> {
    match name {
        "CmdOrCtrl" | "CommandOrControl" => Ok(Modifier::CommandOrCtrl),
        "Ctrl" | "Control" => Ok(Modifier::Ctrl),
        "Alt" | "Option" => Ok(Modifier::Alt),
        "Shift" => Ok(Modifier::Shift),
        other => Err(AccelError::UnknownModifier(other.to_string())),
    }
}

pub fn parse_accel(text: &str) -> Result<Accel, AccelError> {
    if text.is_empty() {
        return Err(AccelError::Empty);
    }
    let parts: Vec<&str> = text.split('+').collect();
    let (code, modifier_names) = parts.split_last().ok_or(AccelError::Empty)?;
    if code.is_empty() {
        return Err(AccelError::MissingKey);
    }
    let mut modifiers = Vec::new();
    for name in modifier_names {
        modifiers.push(modifier_of(name)?);
    }
    let strong = modifiers.iter().any(|modifier| {
        matches!(
            modifier,
            Modifier::CommandOrCtrl | Modifier::Ctrl | Modifier::Alt
        )
    });
    if !strong {
        return Err(AccelError::MissingModifier);
    }
    if code.eq_ignore_ascii_case("escape") {
        return Err(AccelError::ReservedKey);
    }
    Ok(Accel {
        modifiers,
        code: (*code).to_string(),
    })
}

/// A `null` config = all global shortcuts off (returns an empty list — not an error, and must not block startup).
pub fn accels_from_json(text: &str) -> Result<Vec<(String, Accel)>, AccelError> {
    let entries: Option<BTreeMap<String, String>> =
        serde_json::from_str(text).map_err(|_| AccelError::InvalidConfig)?;
    let Some(entries) = entries else {
        return Ok(Vec::new());
    };
    let mut accels = Vec::with_capacity(entries.len());
    for (name, raw) in entries {
        accels.push((name, parse_accel(&raw)?));
    }
    reject_duplicates(&accels)?;
    Ok(accels)
}

/// Two aliases registering the same key: the system only honors the first and the second silently dies (harder to debug than an error), so reject it here.
fn reject_duplicates(accels: &[(String, Accel)]) -> Result<(), AccelError> {
    let mut seen: Vec<(String, String)> = Vec::new();
    for (name, accel) in accels {
        let signature = accel.signature();
        if let Some((first, _)) = seen.iter().find(|(_, known)| *known == signature) {
            return Err(AccelError::DuplicateAccelerator {
                first: first.clone(),
                second: name.clone(),
            });
        }
        seen.push((name.clone(), signature));
    }
    Ok(())
}

pub fn default_accels() -> Result<Vec<(String, Accel)>, AccelError> {
    accels_from_json(ACCELS_JSON)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_normal_accelerator() {
        assert_eq!(
            parse_accel("CmdOrCtrl+Shift+H"),
            Ok(Accel {
                modifiers: vec![Modifier::CommandOrCtrl, Modifier::Shift],
                code: "H".to_string(),
            })
        );
    }

    #[test]
    fn rejects_unmodified_keys() {
        assert_eq!(parse_accel("H"), Err(AccelError::MissingModifier));
        assert_eq!(parse_accel("Shift+H"), Err(AccelError::MissingModifier));
    }

    #[test]
    fn rejects_empty_and_dangling_plus() {
        assert_eq!(parse_accel(""), Err(AccelError::Empty));
        assert_eq!(parse_accel("CmdOrCtrl+"), Err(AccelError::MissingKey));
        assert_eq!(
            parse_accel("+H"),
            Err(AccelError::UnknownModifier("".to_string()))
        );
    }

    #[test]
    fn rejects_unknown_modifier_and_escape() {
        assert_eq!(
            parse_accel("Hyper+H"),
            Err(AccelError::UnknownModifier("Hyper".to_string()))
        );
        assert_eq!(
            parse_accel("CmdOrCtrl+Escape"),
            Err(AccelError::ReservedKey)
        );
    }

    #[test]
    fn null_config_means_no_shortcuts() {
        assert_eq!(accels_from_json("null"), Ok(Vec::new()));
    }

    #[test]
    fn bad_config_is_an_error_not_silence() {
        assert_eq!(accels_from_json("{"), Err(AccelError::InvalidConfig));
        assert_eq!(accels_from_json("[]"), Err(AccelError::InvalidConfig));
        assert_eq!(
            accels_from_json("{\"a\":1}"),
            Err(AccelError::InvalidConfig)
        );
        assert_eq!(
            accels_from_json("{\"a\":\"H\"}"),
            Err(AccelError::MissingModifier)
        );
    }

    #[test]
    fn duplicate_accelerator_is_rejected_with_both_aliases() {
        assert_eq!(
            accels_from_json(
                "{\"showWindow\":\"CmdOrCtrl+Shift+H\",\"showWindowAlt\":\"Shift+CmdOrCtrl+H\"}"
            ),
            Err(AccelError::DuplicateAccelerator {
                first: "showWindow".to_string(),
                second: "showWindowAlt".to_string(),
            })
        );
    }

    #[test]
    fn distinct_keys_are_not_duplicates() {
        let accels = accels_from_json(
            "{\"a\":\"CmdOrCtrl+Shift+H\",\"b\":\"CmdOrCtrl+Shift+K\",\"c\":\"Ctrl+Shift+H\"}",
        )
        .expect("all distinct keys must be kept");
        assert_eq!(accels.len(), 3);
    }

    #[test]
    fn default_accels_all_have_a_real_modifier() {
        let accels = default_accels().expect("accels.json must parse");
        assert!(!accels.is_empty());
        for (name, accel) in &accels {
            assert!(!name.is_empty());
            assert!(!accel.code.eq_ignore_ascii_case("escape"));
        }
    }
}

//! The window's own preferences.
//!
//! They live beside `projects.json` — `<config>/Oxide/desktop/prefs.json` — so
//! the folder list and the way the window behaves travel together, and a test
//! can point the store at a directory of its own. The file is read once at
//! launch and written when a control in the settings sheet changes something.
//!
//! A key this build does not know is kept as it is, so a preference written by
//! a newer window survives an older one saving; a known key holding a value the
//! window cannot use is refused, naming the key, rather than quietly replaced.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// How large the window draws itself. The webview's zoom factor, so this is the
/// scale rather than a point size: 1.0 is the window as it was drawn.
pub const MIN_FONT_SCALE: f64 = 0.7;
pub const MAX_FONT_SCALE: f64 = 1.6;
pub const MIN_TERMINAL_FONT_SIZE: f64 = 8.0;
pub const MAX_TERMINAL_FONT_SIZE: f64 = 28.0;

/// What a press of the send key does: `enter` sends on Enter,
/// `mod-enter-multiline` sends on Enter for one line and on the modifier chord
/// for a multiline prompt, and `mod-enter` sends only on the modifier chord.
pub const SEND_KEYS: [&str; 3] = ["enter", "mod-enter-multiline", "mod-enter"];

/// What a message sent while a turn is running does: wait for the next run, or
/// steer the one in flight.
pub const FOLLOW_UP_BEHAVIORS: [&str; 2] = ["queue", "steer"];

/// When the window raises a system notification: never, only while it is in the
/// background, or every time a turn finishes.
pub const NOTIFICATION_MODES: [&str; 3] = ["off", "background", "always"];

/// The action a shortcut is bound to, in the shape both halves of the app use.
/// The window's own table is the list of these; this side only carries the
/// reader's overrides, so a name that means nothing yet is still kept.
pub type Shortcuts = BTreeMap<String, String>;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Prefs {
    #[serde(default = "default_send_key")]
    pub send_key: String,
    #[serde(default = "default_follow_up")]
    pub follow_up: String,
    #[serde(default = "default_font_scale")]
    pub font_scale: f64,
    #[serde(default = "default_terminal_font")]
    pub terminal_font: String,
    #[serde(default = "default_terminal_font_size")]
    pub terminal_font_size: f64,
    #[serde(default = "default_true")]
    pub sidebar_visible: bool,
    /// Whether the composer offers the next message the reader is likely to send.
    /// Off by default: it is a model call after every turn.
    #[serde(default)]
    pub predictions: bool,
    /// When a finished turn reaches the reader through the system.
    #[serde(default = "default_notifications")]
    pub notifications: String,
    /// Whether a tool waiting for approval is announced, and a question with it.
    #[serde(default = "default_true")]
    pub notify_approvals: bool,
    #[serde(default = "default_true")]
    pub notify_questions: bool,
    /// Whether the machine may sleep while a turn is running.
    #[serde(default)]
    pub keep_awake: bool,
    /// Maximum number of turns this window starts at once. Further turns wait
    /// with their real queue and checkpoint state rather than disappearing.
    #[serde(default = "default_max_concurrent_runs")]
    pub max_concurrent_runs: u32,
    #[serde(default)]
    pub shortcuts: Shortcuts,
    /// Everything this build does not name — a preference a newer window wrote.
    #[serde(flatten, default)]
    pub extra: Map<String, Value>,
}

fn default_send_key() -> String {
    "enter".to_string()
}

fn default_follow_up() -> String {
    "steer".to_string()
}

fn default_font_scale() -> f64 {
    1.0
}

fn default_terminal_font() -> String {
    "Oxide Terminal".to_string()
}

fn default_terminal_font_size() -> f64 {
    12.5
}

fn default_max_concurrent_runs() -> u32 {
    3
}

fn default_notifications() -> String {
    "background".to_string()
}

fn default_true() -> bool {
    true
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            send_key: default_send_key(),
            follow_up: default_follow_up(),
            font_scale: default_font_scale(),
            terminal_font: default_terminal_font(),
            terminal_font_size: default_terminal_font_size(),
            sidebar_visible: true,
            predictions: false,
            notifications: default_notifications(),
            notify_approvals: true,
            notify_questions: true,
            keep_awake: false,
            max_concurrent_runs: default_max_concurrent_runs(),
            shortcuts: Shortcuts::new(),
            extra: Map::new(),
        }
    }
}

impl Prefs {
    /// `<config>/Oxide/desktop/prefs.json`, the directory the project registry
    /// already lives in.
    pub fn path() -> Result<PathBuf> {
        let registry = oxide_core::workspaces::registry_path();
        Ok(registry
            .parent()
            .map(|dir| dir.join("prefs.json"))
            .unwrap_or_else(|| PathBuf::from("prefs.json")))
    }

    pub fn load() -> Result<Self> {
        Self::load_from(&Self::path()?)
    }

    /// A store that is absent is a window nobody has configured yet, which is
    /// the defaults rather than an error.
    pub fn load_from(path: &Path) -> Result<Self> {
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Self::default())
            }
            Err(error) => return Err(error).with_context(|| format!("reading {}", path.display())),
        };
        let mut prefs: Prefs = serde_json::from_str(&text)
            .with_context(|| format!("parsing desktop preferences at {}", path.display()))?;
        prefs.settle();
        Ok(prefs)
    }

    pub fn save(&self) -> Result<()> {
        self.save_to(&Self::path()?)
    }

    pub fn save_to(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("creating {}", parent.display()))?;
        }
        let text = serde_json::to_string_pretty(self)?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, text).with_context(|| format!("writing {}", tmp.display()))?;
        std::fs::rename(&tmp, path).with_context(|| format!("replacing {}", path.display()))?;
        Ok(())
    }

    /// Takes a change from the window: the keys it names, in the order it names
    /// them, and nothing else. A shortcut set to `null` drops that override, so
    /// the action goes back to the binding it shipped with.
    pub fn apply(&mut self, patch: &Map<String, Value>) -> Result<()> {
        for (key, value) in patch {
            match key.as_str() {
                "send_key" => self.send_key = choice(key, value, &SEND_KEYS)?,
                "follow_up" => self.follow_up = choice(key, value, &FOLLOW_UP_BEHAVIORS)?,
                "font_scale" => self.font_scale = scale(value)?,
                "terminal_font" => {
                    self.terminal_font = terminal_font(value)?;
                }
                "terminal_font_size" => {
                    self.terminal_font_size = terminal_font_size(value)?;
                }
                "sidebar_visible" => self.sidebar_visible = boolean(key, value)?,
                "predictions" => self.predictions = boolean(key, value)?,
                "notifications" => self.notifications = choice(key, value, &NOTIFICATION_MODES)?,
                "notify_approvals" => self.notify_approvals = boolean(key, value)?,
                "notify_questions" => self.notify_questions = boolean(key, value)?,
                "keep_awake" => self.keep_awake = boolean(key, value)?,
                "max_concurrent_runs" => {
                    let Some(limit) = value.as_u64() else {
                        anyhow::bail!("invalid `{key}`: expected an integer from 1 through 16");
                    };
                    if !(1..=16).contains(&limit) {
                        anyhow::bail!("invalid `{key}`: expected an integer from 1 through 16");
                    }
                    self.max_concurrent_runs = limit as u32;
                }
                "shortcuts" => self.set_shortcuts(value)?,
                _ => {
                    self.extra.insert(key.clone(), value.clone());
                }
            }
        }
        self.settle();
        Ok(())
    }

    fn set_shortcuts(&mut self, value: &Value) -> Result<()> {
        let Some(entries) = value.as_object() else {
            anyhow::bail!("invalid `shortcuts`: expected an object of action names");
        };
        for (action, chord) in entries {
            if chord.is_null() {
                self.shortcuts.remove(action);
                continue;
            }
            let Some(chord) = chord.as_str() else {
                anyhow::bail!("invalid `shortcuts.{action}`: expected a binding or null");
            };
            let chord = chord.trim();
            if chord.is_empty() {
                anyhow::bail!("invalid `shortcuts.{action}`: expected a binding or null");
            }
            self.shortcuts.insert(action.clone(), chord.to_string());
        }
        Ok(())
    }

    /// What a file on disk may say without the window refusing to open: a scale
    /// outside the range a hand edit could reach, or a word from a newer build,
    /// falls back to the value the window shipped with.
    fn settle(&mut self) {
        if !SEND_KEYS.contains(&self.send_key.as_str()) {
            self.send_key = default_send_key();
        }
        if !FOLLOW_UP_BEHAVIORS.contains(&self.follow_up.as_str()) {
            self.follow_up = default_follow_up();
        }
        if !NOTIFICATION_MODES.contains(&self.notifications.as_str()) {
            self.notifications = default_notifications();
        }
        if !self.font_scale.is_finite() {
            self.font_scale = default_font_scale();
        }
        self.font_scale = self.font_scale.clamp(MIN_FONT_SCALE, MAX_FONT_SCALE);
        self.terminal_font = self.terminal_font.trim().to_string();
        if self.terminal_font.is_empty() {
            self.terminal_font = default_terminal_font();
        }
        if !self.terminal_font_size.is_finite() {
            self.terminal_font_size = default_terminal_font_size();
        }
        self.terminal_font_size = self
            .terminal_font_size
            .clamp(MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE);
        self.max_concurrent_runs = self.max_concurrent_runs.clamp(1, 16);
        self.shortcuts
            .retain(|action, chord| !action.trim().is_empty() && !chord.trim().is_empty());
    }
}

fn choice(key: &str, value: &Value, options: &[&str]) -> Result<String> {
    let Some(text) = value.as_str() else {
        anyhow::bail!("invalid `{key}`: expected one of {}", options.join(", "));
    };
    if !options.contains(&text) {
        anyhow::bail!("invalid `{key}`: expected one of {}", options.join(", "));
    }
    Ok(text.to_string())
}

fn scale(value: &Value) -> Result<f64> {
    let Some(number) = value.as_f64() else {
        anyhow::bail!("invalid `font_scale`: expected a number");
    };
    if !number.is_finite() {
        anyhow::bail!("invalid `font_scale`: expected a number");
    }
    Ok(number.clamp(MIN_FONT_SCALE, MAX_FONT_SCALE))
}

fn terminal_font(value: &Value) -> Result<String> {
    let Some(font) = value.as_str() else {
        anyhow::bail!("invalid `terminal_font`: expected a font family");
    };
    let font = font.trim();
    if font.is_empty() || font.len() > 200 {
        anyhow::bail!("invalid `terminal_font`: expected a font family");
    }
    Ok(font.to_string())
}

fn terminal_font_size(value: &Value) -> Result<f64> {
    let Some(size) = value.as_f64() else {
        anyhow::bail!("invalid `terminal_font_size`: expected a number");
    };
    if !size.is_finite() {
        anyhow::bail!("invalid `terminal_font_size`: expected a number");
    }
    Ok(size.clamp(MIN_TERMINAL_FONT_SIZE, MAX_TERMINAL_FONT_SIZE))
}

fn boolean(key: &str, value: &Value) -> Result<bool> {
    value
        .as_bool()
        .ok_or_else(|| anyhow::anyhow!("invalid `{key}`: expected true or false"))
}

/// The preferences as the window reads them, which is also what the settings
/// sheet is drawn from.
pub fn describe(prefs: &Prefs) -> Value {
    json!({
        "send_key": prefs.send_key,
        "follow_up": prefs.follow_up,
        "font_scale": prefs.font_scale,
        "terminal_font": prefs.terminal_font,
        "terminal_font_size": prefs.terminal_font_size,
        "sidebar_visible": prefs.sidebar_visible,
        "predictions": prefs.predictions,
        "notifications": prefs.notifications,
        "notify_approvals": prefs.notify_approvals,
        "notify_questions": prefs.notify_questions,
        "keep_awake": prefs.keep_awake,
        "max_concurrent_runs": prefs.max_concurrent_runs,
        "shortcuts": prefs.shortcuts,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_path(name: &str) -> PathBuf {
        static NEXT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let serial = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "oxide_prefs_{}_{serial}_{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("desktop/prefs.json")
    }

    #[test]
    fn a_window_nobody_has_configured_reads_the_defaults() {
        let path = temp_path("absent");
        let prefs = Prefs::load_from(&path).unwrap();
        assert_eq!(prefs, Prefs::default());
        assert_eq!(prefs.send_key, "enter");
        assert_eq!(prefs.follow_up, "steer");
        assert_eq!(prefs.font_scale, 1.0);
        assert_eq!(prefs.terminal_font, "Oxide Terminal");
        assert_eq!(prefs.terminal_font_size, 12.5);
        assert!(prefs.sidebar_visible);
        assert!(prefs.shortcuts.is_empty());
    }

    #[test]
    fn what_is_written_is_what_is_read_back() {
        let path = temp_path("roundtrip");
        let mut prefs = Prefs::default();
        prefs
            .apply(
                json!({
                    "send_key": "mod-enter-multiline",
                    "follow_up": "steer",
                    "font_scale": 1.25,
                    "terminal_font": "Berkeley Mono",
                    "terminal_font_size": 14.0,
                    "sidebar_visible": false,
                    "shortcuts": { "command-menu": "mod+shift+k" },
                })
                .as_object()
                .unwrap(),
            )
            .unwrap();
        prefs.save_to(&path).unwrap();
        assert_eq!(Prefs::load_from(&path).unwrap(), prefs);
        assert_eq!(prefs.send_key, "mod-enter-multiline");
        assert_eq!(prefs.shortcuts["command-menu"], "mod+shift+k");
        assert_eq!(prefs.terminal_font, "Berkeley Mono");
        assert_eq!(prefs.terminal_font_size, 14.0);
    }

    #[test]
    fn a_scale_outside_the_range_is_held_at_the_edge() {
        let mut prefs = Prefs::default();
        prefs
            .apply(json!({ "font_scale": 4.0 }).as_object().unwrap())
            .unwrap();
        assert_eq!(prefs.font_scale, MAX_FONT_SCALE);
        prefs
            .apply(json!({ "font_scale": 0.1 }).as_object().unwrap())
            .unwrap();
        assert_eq!(prefs.font_scale, MIN_FONT_SCALE);
        prefs
            .apply(json!({ "terminal_font_size": 40.0 }).as_object().unwrap())
            .unwrap();
        assert_eq!(prefs.terminal_font_size, MAX_TERMINAL_FONT_SIZE);
        prefs
            .apply(json!({ "terminal_font_size": 2.0 }).as_object().unwrap())
            .unwrap();
        assert_eq!(prefs.terminal_font_size, MIN_TERMINAL_FONT_SIZE);
    }

    #[test]
    fn a_value_the_window_cannot_use_is_refused_by_name() {
        let prefs = Prefs::default();
        let refused = |patch: Value| prefs.clone().apply(patch.as_object().unwrap());
        assert!(refused(json!({ "send_key": "sometimes" }))
            .unwrap_err()
            .to_string()
            .contains("send_key"));
        assert!(refused(json!({ "follow_up": 3 }))
            .unwrap_err()
            .to_string()
            .contains("follow_up"));
        assert!(refused(json!({ "sidebar_visible": "yes" }))
            .unwrap_err()
            .to_string()
            .contains("sidebar_visible"));
        assert!(refused(json!({ "terminal_font": "   " }))
            .unwrap_err()
            .to_string()
            .contains("terminal_font"));
        assert!(refused(json!({ "shortcuts": [1, 2] }))
            .unwrap_err()
            .to_string()
            .contains("shortcuts"));
        // Nothing was taken from a patch that was refused halfway.
        assert_eq!(prefs, Prefs::default());
    }

    #[test]
    fn a_hand_edited_file_falls_back_rather_than_refusing_to_open() {
        let path = temp_path("hand-edited");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            json!({
                "send_key": "whatever-a-newer-build-calls-it",
                "follow_up": "queue",
                "font_scale": 9.0,
                "shortcuts": { "": "mod+k", "command-menu": "  " },
            })
            .to_string(),
        )
        .unwrap();
        let prefs = Prefs::load_from(&path).unwrap();
        assert_eq!(prefs.send_key, "enter");
        assert_eq!(prefs.font_scale, MAX_FONT_SCALE);
        assert!(prefs.shortcuts.is_empty());
    }

    #[test]
    fn a_key_a_newer_window_wrote_survives_a_save_from_this_one() {
        let path = temp_path("newer-key");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(
            &path,
            json!({ "send_key": "enter", "notifications": "always" }).to_string(),
        )
        .unwrap();
        let mut prefs = Prefs::load_from(&path).unwrap();
        prefs
            .apply(json!({ "font_scale": 1.1 }).as_object().unwrap())
            .unwrap();
        prefs.save_to(&path).unwrap();
        let written: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(written["notifications"], "always");
        assert_eq!(written["font_scale"], 1.1);
    }

    #[test]
    fn a_shortcut_set_to_null_goes_back_to_the_binding_it_shipped_with() {
        let mut prefs = Prefs::default();
        prefs
            .apply(
                json!({ "shortcuts": { "command-menu": "mod+shift+k", "settings": "mod+," } })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();
        prefs
            .apply(
                json!({ "shortcuts": { "command-menu": null } })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();
        assert_eq!(prefs.shortcuts.keys().collect::<Vec<_>>(), vec!["settings"]);
    }
}

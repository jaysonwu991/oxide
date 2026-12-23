//! The native Rune application menu.
//!
//! Menu actions that belong to the page are announced on the same event channel
//! as engine packets. Labels and accelerators follow the language and shortcut
//! maps the page sends.

use std::collections::HashMap;

use rune::{AppHandle, MenuItem, Shortcut, Tx};
use serde_json::{json, Value};

use crate::HostState;

#[derive(Default)]
pub struct NativeMenu {
    strings: HashMap<String, String>,
    pub bindings: HashMap<String, String>,
}

impl NativeMenu {
    pub fn with_strings(strings: HashMap<String, String>) -> Self {
        Self {
            strings,
            bindings: HashMap::new(),
        }
    }

    pub fn text(&self, key: &str, fallback: &str) -> String {
        self.strings
            .get(key)
            .cloned()
            .unwrap_or_else(|| fallback.to_string())
    }

    fn accelerator(&self, action: &str, fallback: &str) -> String {
        let Some(chord) = self.bindings.get(action) else {
            return normalize_chord(fallback);
        };
        normalize_chord(chord)
    }

    fn shortcut(&self, action: &str, fallback: &str) -> Option<Shortcut> {
        self.accelerator(action, fallback).parse().ok()
    }
}

fn normalize_chord(chord: &str) -> String {
    chord
        .to_ascii_lowercase()
        .split('+')
        .map(|part| match part.trim() {
            "cmdorctrl" | "cmdor" | "ctrlcmd" => "mod",
            "command" => "cmd",
            "control" => "ctrl",
            "option" | "opt" => "alt",
            "esc" => "escape",
            part => part,
        })
        .collect::<Vec<_>>()
        .join("+")
}

fn page_action(id: &str) -> Option<(&'static str, Value)> {
    Some(match id {
        "check-updates" => ("check-updates", json!({})),
        "open-settings" => ("open-settings", json!({})),
        "command-menu" => ("command-menu", json!({})),
        "zoom-in" => ("zoom", json!({ "action": "in" })),
        "zoom-out" => ("zoom", json!({ "action": "out" })),
        "zoom-reset" => ("zoom", json!({ "action": "reset" })),
        "toggle-panel" => ("toggle-panel", json!({})),
        "open-terminal" => ("open-terminal", json!({})),
        "open-editor" => ("open-editor", json!({})),
        "toggle-sidebar" => ("toggle-sidebar", json!({})),
        "history-back" => ("history", json!({ "action": "back" })),
        "history-forward" => ("history", json!({ "action": "forward" })),
        "tab-new" => ("chat-tab", json!({ "action": "new" })),
        "tab-close" => ("chat-tab", json!({ "action": "close" })),
        _ => return None,
    })
}

fn item(
    state: &NativeMenu,
    id: &'static str,
    label_key: &str,
    fallback: &str,
    accelerator: Option<(&str, &str)>,
    menu: Option<&'static str>,
) -> MenuItem<HostState> {
    let title = state.text(label_key, fallback);
    let mut result = MenuItem::with_action(title, move |host: &mut HostState, tx: &mut Tx| {
        if id == "close-window" {
            tx.close_window();
        } else if let Some((event, payload)) = page_action(id) {
            host.announce_menu(event, payload);
        }
    })
    .id(id);
    if let Some(menu) = menu {
        result = result.menu(menu);
    }
    if let Some(shortcut) =
        accelerator.and_then(|(action, fallback)| state.shortcut(action, fallback))
    {
        result = result.key_equivalent(shortcut);
    }
    result
}

/// The source list attached to a running [`rune::App`].
pub fn items(state: &NativeMenu) -> Vec<MenuItem<HostState>> {
    vec![
        item(
            state,
            "check-updates",
            "ui.checkForUpdates",
            "Check for Updates…",
            None,
            None,
        ),
        item(
            state,
            "open-settings",
            "settings.title",
            "Settings…",
            Some(("settings", "CmdOrCtrl+,")),
            None,
        ),
        item(
            state,
            "tab-new",
            "ui.newTab",
            "New Tab",
            Some(("tab-new", "CmdOrCtrl+T")),
            Some("File"),
        ),
        item(
            state,
            "tab-close",
            "ui.closeTab",
            "Close Tab",
            Some(("tab-close", "CmdOrCtrl+W")),
            Some("File"),
        ),
        item(
            state,
            "command-menu",
            "settings.actionCommandMenu",
            "Command Menu…",
            Some(("command-menu", "CmdOrCtrl+K")),
            Some("View"),
        ),
        item(
            state,
            "zoom-in",
            "settings.actionLargerText",
            "Larger Text",
            Some(("font-larger", "CmdOrCtrl+Plus")),
            Some("View"),
        ),
        item(
            state,
            "zoom-out",
            "settings.actionSmallerText",
            "Smaller Text",
            Some(("font-smaller", "CmdOrCtrl+-")),
            Some("View"),
        ),
        item(
            state,
            "zoom-reset",
            "settings.actionResetText",
            "Actual Size",
            Some(("font-reset", "CmdOrCtrl+0")),
            Some("View"),
        ),
        item(
            state,
            "toggle-panel",
            "settings.actionTogglePanel",
            "Show or Hide Panel",
            Some(("toggle-panel", "CmdOrCtrl+J")),
            Some("View"),
        ),
        item(
            state,
            "open-terminal",
            "settings.actionTerminal",
            "Terminal",
            Some(("terminal", "Ctrl+`")),
            Some("View"),
        ),
        item(
            state,
            "open-editor",
            "menu.editor",
            "Editor",
            Some(("editor", "CmdOrCtrl+E")),
            Some("View"),
        ),
        item(
            state,
            "toggle-sidebar",
            "settings.actionToggleSidebar",
            "Show or Hide Sidebar",
            Some(("toggle-sidebar", "CmdOrCtrl+B")),
            Some("View"),
        ),
        item(
            state,
            "history-back",
            "settings.actionBack",
            "Back",
            Some(("back", "CmdOrCtrl+[")),
            Some("View"),
        ),
        item(
            state,
            "history-forward",
            "settings.actionForward",
            "Forward",
            Some(("forward", "CmdOrCtrl+]")),
            Some("View"),
        ),
        item(
            state,
            "close-window",
            "ui.closeWindow",
            "Close Window",
            Some(("close-window", "CmdOrCtrl+Shift+W")),
            Some("Window"),
        ),
        MenuItem::with_action(
            state.text("ui.toggleFullScreen", "Toggle Full Screen"),
            |_: &mut HostState, tx: &mut Tx| tx.toggle_full_screen(),
        )
        .id("toggle-full-screen")
        .menu("View")
        .key_equivalent("ctrl+cmd+f".parse().expect("valid full-screen shortcut")),
    ]
}

pub fn install(handle: &AppHandle<HostState>, state: &NativeMenu) -> Result<(), String> {
    handle
        .set_menu(items(state))
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_chord_becomes_a_rune_accelerator() {
        let menu = NativeMenu {
            strings: HashMap::new(),
            bindings: HashMap::from([("settings".to_string(), "mod+shift+s".to_string())]),
        };
        assert_eq!(menu.accelerator("settings", "CmdOrCtrl+,"), "mod+shift+s");
        assert_eq!(menu.accelerator("missing", "CmdOrCtrl+B"), "mod+b");
        assert!(menu.shortcut("settings", "CmdOrCtrl+,").is_some());
    }

    #[test]
    fn labels_come_from_the_shared_language_catalog() {
        let menu = NativeMenu {
            strings: HashMap::from([("ui.newTab".to_string(), "新标签页".to_string())]),
            bindings: HashMap::new(),
        };
        assert_eq!(menu.text("ui.newTab", "New Tab"), "新标签页");
        assert_eq!(menu.text("missing", "Fallback"), "Fallback");
    }

    #[test]
    fn every_menu_action_has_the_page_event_it_used_before() {
        for id in [
            "check-updates",
            "open-settings",
            "command-menu",
            "zoom-in",
            "zoom-out",
            "zoom-reset",
            "toggle-panel",
            "open-terminal",
            "open-editor",
            "toggle-sidebar",
            "history-back",
            "history-forward",
            "tab-new",
            "tab-close",
        ] {
            assert!(page_action(id).is_some(), "{id}");
        }
    }
}

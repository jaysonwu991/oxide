//! Oxide Desktop: the native Rune host for the shared desktop page.
//!
//! Rune owns the window, titlebar, menus and operating-system services. Its
//! hosted native view contains the same Codex-style page in `ui/`, while the
//! packet bridge dispatches every engine request into the in-process
//! `oxide-desktop` library.

mod engine;
mod menu;

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
#[cfg(target_os = "linux")]
use std::time::Duration;

use engine::Engine;
use rune::{
    el, App, AppHandle, AppSpec, Cx, El, FileDialogOptions, NativeView, Taskbar, Titlebar, Tx,
    WindowHandle,
};
use rune_notify::{Identity, Notification};
use serde::Deserialize;
use serde_json::{json, Value};
use wry::http::{
    header::{CACHE_CONTROL, CONTENT_TYPE},
    Request as HttpRequest, Response as HttpResponse,
};
use wry::{WebView, WebViewBuilder};

const NOTIFICATION_ID: &str = "dev.oxide.desktop";
const PAGE_SCHEME: &str = "oxide";

/// The page bridge: a small IPC-backed API in the same call shape the shared
/// page has always used.
const PAGE_BRIDGE: &str = r#"
(() => {
  const listeners = new Map();
  const pending = new Map();
  let next = 1;
  window.__oxideHost = {
    core: {
      invoke(command, args) {
        const id = next++;
        return new Promise((resolve, reject) => {
          pending.set(id, { resolve, reject });
          window.ipc.postMessage(JSON.stringify({
            id,
            command,
            args: args || {},
          }));
        });
      },
    },
    event: {
      listen(name, handler) {
        const handlers = listeners.get(name) || [];
        handlers.push(handler);
        listeners.set(name, handlers);
        return Promise.resolve(() => {
          const current = listeners.get(name) || [];
          listeners.set(name, current.filter((entry) => entry !== handler));
        });
      },
    },
  };
  window.__oxideHostReceive = (payload) => {
    for (const handler of [...(listeners.get("oxide:to-page") || [])]) {
      try {
        handler({ event: "oxide:to-page", id: "oxide:to-page", payload });
      } catch (error) {
        console.error(error);
      }
    }
  };
  window.__oxideHostResolve = (id, success, result) => {
    const waiting = pending.get(id);
    if (!waiting) return;
    pending.delete(id);
    if (success) waiting.resolve(result);
    else waiting.reject(new Error(String(result || "the command failed")));
  };
  document.addEventListener("mousedown", (event) => {
    if (event.button !== 0 || event.detail !== 1) return;
    if (event.target.closest("button, a, input, textarea, select, [role=button]")) return;
    if (!event.target.closest(".topbar")) return;
    event.preventDefault();
    window.ipc.postMessage(JSON.stringify({ command: "oxide_window_drag", args: {} }));
  }, true);
  document.addEventListener("dblclick", (event) => {
    if (event.target.closest("button, a, input, textarea, select, [role=button]")) return;
    if (!event.target.closest(".topbar")) return;
    event.preventDefault();
    window.ipc.postMessage(JSON.stringify({ command: "oxide_window_zoom", args: {} }));
  }, true);
})();
"#;

fn main() {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    if arguments
        .iter()
        .any(|argument| argument == "--version" || argument == "-V")
    {
        println!("oxide-desktop {}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if arguments.iter().any(|argument| argument == "--check") {
        std::process::exit(check());
    }
    if arguments
        .iter()
        .any(|argument| argument == "--help" || argument == "-h")
    {
        println!(
            "Oxide Desktop — the native Rune front-end.\n\n\
             Usage: oxide-desktop [--version] [--check]\n\n\
             Runs the shared desktop engine in this process and hosts the desktop page."
        );
        return;
    }

    if let Err(error) = run() {
        eprintln!("[oxide] {error:#}");
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    rune::prewarm_gpu();
    rune::set_app_id(NOTIFICATION_ID);
    #[cfg(target_os = "linux")]
    if std::env::var_os("RUNE_UNIX_BACKEND").is_none()
        && std::env::var_os("WINIT_UNIX_BACKEND").is_none()
        && std::env::var_os("DISPLAY").is_some()
    {
        // WebKitGTK opens its own Wayland connection; Rune's hosted native
        // view can only share an X11 child window with it today.
        std::env::set_var("RUNE_UNIX_BACKEND", "x11");
    }
    if !rune::is_headless() {
        let _ = rune_notify::register(&Identity::new(NOTIFICATION_ID, "Oxide"));
    }

    let (engine, packets) = Engine::start()?;
    let engine = Arc::new(engine);
    let native_view = NativeView::new();
    let spec = AppSpec {
        min_size: Some((820.0, 560.0)),
        poll: Some(poll),
        ..AppSpec::without_init("Oxide", (1200.0, 800.0), view)
    };
    let app = App::new(spec)
        .titlebar(
            Titlebar::new(46.0)
                .traffic_lights(14.0, 16.0)
                .own_frame(true),
        )
        .standard_menus()
        .maximized(true)
        .centered()
        .recover_panics(true);
    let initial_menu = menu::NativeMenu::default();
    let app = menu::items(&initial_menu)
        .into_iter()
        .fold(app, App::menu_item);
    let handle = app.handle();
    let init_handle = handle.clone();
    let app = app.init(move || HostState {
        engine: Some(engine),
        delivery: Delivery::default(),
        menu: initial_menu,
        native_view,
        webview: None,
        handle: Some(init_handle),
        window: None,
        zoom: 1.0,
    });
    let window_handle = handle.clone();
    let app = app.on_window(move |window: &WindowHandle| {
        let window = window.clone();
        window_handle.update(move |state, _| {
            state.window = Some(window.clone());
        });
    });
    forward_engine_packets(handle.clone(), packets);
    app.run();
    Ok(())
}

fn view(state: &HostState, _: &mut Cx<HostState>) -> El {
    el().key("webview-host")
        .w_full()
        .h_full()
        .native_view(&state.native_view)
}

pub(crate) struct HostState {
    engine: Option<Arc<Engine>>,
    delivery: Delivery,
    pub(crate) menu: menu::NativeMenu,
    native_view: NativeView,
    webview: Option<WebView>,
    handle: Option<AppHandle<HostState>>,
    window: Option<WindowHandle>,
    zoom: f64,
}

impl HostState {
    pub(crate) fn announce_menu(&mut self, event: &str, payload: Value) {
        self.emit_packet(json!({ "type": "message", "id": event, "payload": payload }).to_string());
    }

    fn emit_packet(&mut self, packet: String) {
        if serde_json::from_str::<Value>(&packet)
            .is_ok_and(|packet| packet["type"] == "message" && packet["id"] == "restart")
        {
            if let Some(handle) = self.handle.as_ref() {
                handle.relaunch();
            }
            return;
        }
        if let Some(packet) = self.delivery.accept(packet) {
            self.send_to_page(&packet);
        }
    }

    fn send_to_page(&self, packet: &str) {
        let Some(webview) = self.webview.as_ref() else {
            return;
        };
        if let Ok(payload) = serde_json::to_string(packet) {
            let _ = webview.evaluate_script(&format!("window.__oxideHostReceive({payload});"));
        }
    }

    fn resolve_invoke(&self, id: u64, answer: Result<Value, String>) {
        let Some(webview) = self.webview.as_ref() else {
            return;
        };
        let script = match answer {
            Ok(value) => format!("window.__oxideHostResolve({id}, true, {value});"),
            Err(error) => match serde_json::to_string(&error) {
                Ok(error) => format!("window.__oxideHostResolve({id}, false, {error});"),
                Err(_) => {
                    format!("window.__oxideHostResolve({id}, false, \"the command failed\");")
                }
            },
        };
        let _ = webview.evaluate_script(&script);
    }

    fn respond_ok(&mut self, id: u64, payload: Value) {
        self.emit_packet(
            json!({
                "type": "response",
                "id": id,
                "success": true,
                "payload": payload,
            })
            .to_string(),
        );
    }

    fn respond_err(&mut self, id: u64, error: impl Into<String>) {
        self.emit_packet(
            json!({
                "type": "response",
                "id": id,
                "success": false,
                "error": error.into(),
            })
            .to_string(),
        );
    }

    fn respond_result(&mut self, id: u64, result: Result<Value, String>) {
        match result {
            Ok(payload) => self.respond_ok(id, payload),
            Err(error) => self.respond_err(id, error),
        }
    }

    fn on_ipc(&mut self, raw: &str, tx: &mut Tx) {
        let Ok(call) = serde_json::from_str::<IpcCall>(raw) else {
            return;
        };
        match call.command.as_str() {
            "oxide_message" => {
                self.resolve_invoke(call.id, Ok(Value::Null));
                if let Some(message) = call.args.get("message").and_then(Value::as_str) {
                    self.handle_message(message, tx);
                }
            }
            "oxide_window_drag" => {
                tx.drag_window();
                self.resolve_invoke(call.id, Ok(Value::Null));
            }
            "oxide_window_zoom" => {
                tx.toggle_maximized();
                self.resolve_invoke(call.id, Ok(Value::Null));
            }
            _ => self.resolve_invoke(
                call.id,
                Err(format!("unknown desktop command `{}`", call.command)),
            ),
        }
    }

    fn handle_message(&mut self, message: &str, tx: &mut Tx) {
        let Some(request) = Request::parse(message) else {
            return;
        };
        let id = request.id;
        match request.command.as_str() {
            "native_ready" => {
                for packet in self.delivery.flush() {
                    self.send_to_page(&packet);
                }
                self.respond_ok(id, Value::Null);
            }
            "set_native_language" => {
                let strings = string_map(request.args.get("strings"));
                self.menu = menu::NativeMenu::with_strings(strings);
                match self
                    .handle
                    .as_ref()
                    .ok_or_else(|| "the window has not opened yet".to_string())
                    .and_then(|handle| menu::install(handle, &self.menu))
                {
                    Ok(()) => self.respond_ok(id, Value::Null),
                    Err(error) => self.respond_err(id, error),
                }
            }
            "set_native_shortcuts" => {
                self.menu.bindings = string_map(request.args.get("bindings"));
                match self
                    .handle
                    .as_ref()
                    .ok_or_else(|| "the window has not opened yet".to_string())
                    .and_then(|handle| menu::install(handle, &self.menu))
                {
                    Ok(()) => self.respond_ok(id, Value::Null),
                    Err(error) => self.respond_err(id, error),
                }
            }
            "pick_folder" => {
                let title = self
                    .menu
                    .text("ui.chooseAProjectFolder", "Choose a project folder");
                tx.open_folder(
                    FileDialogOptions {
                        title,
                        ..FileDialogOptions::default()
                    },
                    move |state: &mut HostState, result, _| match result {
                        Ok(path) => state.respond_ok(
                            id,
                            path.and_then(|path| path.to_str().map(str::to_string))
                                .map(Value::String)
                                .unwrap_or(Value::Null),
                        ),
                        Err(error) => state.respond_err(id, error.to_string()),
                    },
                );
            }
            "drawio_viewer" => {
                let Some(engine) = self.engine.clone() else {
                    self.respond_err(id, "the engine is unavailable");
                    return;
                };
                let Some(handle) = self.handle.clone() else {
                    self.respond_err(id, "the window has not opened yet");
                    return;
                };
                engine.spawn_then(oxide_core::mcp::drawio_viewer(), move |result| {
                    handle.update(move |state, tx| {
                        match result {
                            Ok(html) => state.respond_ok(id, Value::String(html)),
                            Err(error) => state.respond_err(id, error.to_string()),
                        }
                        tx.instant();
                    });
                });
            }
            "open_url" => {
                let url = request
                    .args
                    .get("url")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                if !is_openable_url(url) {
                    self.respond_err(id, "Only http(s) links can be opened");
                } else {
                    match tx.open_url(url) {
                        Ok(()) => self.respond_ok(id, Value::Null),
                        Err(error) => self.respond_err(id, error.to_string()),
                    }
                }
            }
            "set_zoom" => {
                let scale = request
                    .args
                    .get("scale")
                    .and_then(Value::as_f64)
                    .filter(|scale| scale.is_finite())
                    .map(|scale| scale.clamp(0.7, 1.6));
                if let Some(scale) = scale {
                    self.zoom = scale;
                    if let Some(webview) = &self.webview {
                        if let Err(error) = webview.zoom(scale) {
                            self.respond_err(id, error.to_string());
                            return;
                        }
                    }
                }
                self.respond_ok(id, Value::Null);
            }
            "notify" => {
                let title = request
                    .args
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim();
                let body = request
                    .args
                    .get("body")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !title.is_empty() {
                    let notification = Notification::new("oxide-desktop", title)
                        .body(body)
                        .sound(true);
                    let _ = std::thread::Builder::new()
                        .name("oxide-notification".into())
                        .spawn(move || {
                            let _ = rune_notify::post(&notification);
                        });
                }
                self.respond_ok(id, Value::Null);
            }
            "set_badge" => {
                let count = request
                    .args
                    .get("count")
                    .and_then(Value::as_f64)
                    .filter(|count| count.is_finite())
                    .map(|count| count.max(0.0).round() as u32)
                    .unwrap_or(0);
                if let Some(window) = &self.window {
                    let description = format!("{count} items need attention");
                    window.set_taskbar(Taskbar::new().badge(count, description));
                }
                self.respond_ok(id, Value::Null);
            }
            "set_awake" => {
                let wanted = request
                    .args
                    .get("on")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                tx.set_keep_awake(wanted);
                self.respond_ok(id, Value::Null);
            }
            _ => {
                let Some(engine) = self.engine.clone() else {
                    self.respond_err(id, "the engine is unavailable");
                    return;
                };
                let Some(handle) = self.handle.clone() else {
                    self.respond_err(id, "the window has not opened yet");
                    return;
                };
                let (command, args) = route_update_command(&request);
                engine.call_then(command, args, move |result| {
                    handle.update(move |state, tx| {
                        state.respond_result(id, result);
                        tx.instant();
                    });
                });
            }
        }
    }
}

#[derive(Deserialize)]
struct IpcCall {
    id: u64,
    command: String,
    #[serde(default)]
    args: Value,
}

fn string_map(value: Option<&Value>) -> HashMap<String, String> {
    value
        .and_then(Value::as_object)
        .map(|values| {
            values
                .iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|value| (key.clone(), value.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Default)]
struct Delivery {
    inner: Mutex<DeliveryInner>,
}

#[derive(Default)]
struct DeliveryInner {
    ready: bool,
    pending: Vec<String>,
}

impl Delivery {
    fn accept(&self, packet: String) -> Option<String> {
        let waits_for_page = waits_for_page(&packet);
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        if inner.ready || !waits_for_page {
            Some(packet)
        } else {
            inner.pending.push(packet);
            None
        }
    }

    fn flush(&self) -> Vec<String> {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        inner.ready = true;
        std::mem::take(&mut inner.pending)
    }
}

fn waits_for_page(packet: &str) -> bool {
    serde_json::from_str::<Value>(packet)
        .map(|packet| packet["type"] == "message")
        .unwrap_or(false)
}

fn forward_engine_packets(
    handle: AppHandle<HostState>,
    mut packets: tokio::sync::mpsc::UnboundedReceiver<Value>,
) {
    std::thread::Builder::new()
        .name("oxide-packets".into())
        .spawn(move || {
            while let Some(packet) = packets.blocking_recv() {
                let handle = handle.clone();
                handle.update(move |state, tx| {
                    state.emit_packet(packet.to_string());
                    tx.instant();
                });
            }
        })
        .expect("starting the desktop packet bridge");
}

fn poll(state: &mut HostState, _: f64, tx: &mut Tx) -> bool {
    #[cfg(target_os = "linux")]
    {
        let _ = gtk::main_iteration_do(false);
        tx.wake_after(Duration::from_millis(8));
    }
    #[cfg(not(target_os = "linux"))]
    let _ = tx;
    if state.webview.is_some() || !state.native_view.in_window() {
        return false;
    }
    let Some(handle) = state.handle.clone() else {
        return false;
    };
    match create_webview(&state.native_view, handle) {
        Ok(webview) => {
            if let Err(error) = webview.zoom(state.zoom) {
                eprintln!("[oxide] setting the initial page zoom: {error}");
            }
            state.webview = Some(webview);
            state.native_view.set_occupied(true);
            true
        }
        Err(error) => {
            eprintln!("[oxide] creating the desktop page: {error}");
            false
        }
    }
}

fn create_webview(native_view: &NativeView, handle: AppHandle<HostState>) -> wry::Result<WebView> {
    #[cfg(target_os = "linux")]
    let _ = gtk::init();

    let ipc_handle = handle.clone();
    let ui_root = ui_root();
    WebViewBuilder::new()
        .with_initialization_script(PAGE_BRIDGE)
        .with_ipc_handler(move |request: HttpRequest<String>| {
            let raw = request.body().clone();
            let handle = ipc_handle.clone();
            handle.update(move |state, tx| state.on_ipc(&raw, tx));
        })
        .with_custom_protocol(PAGE_SCHEME.into(), move |_, request| {
            serve_asset(&ui_root, request)
        })
        .with_navigation_handler(|url| {
            url.starts_with("oxide://")
                || url.starts_with("http://oxide.localhost/")
                || url == "about:blank"
        })
        .with_devtools(cfg!(debug_assertions))
        .with_url(page_url())
        .build_as_child(native_view)
}

fn page_url() -> &'static str {
    if cfg!(target_os = "windows") {
        "http://oxide.localhost/"
    } else {
        "oxide://localhost/"
    }
}

fn ui_root() -> PathBuf {
    if let Some(path) = std::env::var_os("OXIDE_DESKTOP_UI") {
        return PathBuf::from(path);
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(directory) = executable.parent() {
            for candidate in [
                directory.join("ui"),
                directory.join("..").join("Resources").join("ui"),
            ] {
                if candidate.is_dir() {
                    return candidate;
                }
            }
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR")).join("ui")
}

fn serve_asset(root: &Path, request: HttpRequest<Vec<u8>>) -> HttpResponse<Cow<'static, [u8]>> {
    let requested = request.uri().path().trim_start_matches('/');
    let requested = if requested.is_empty() {
        "index.html"
    } else {
        requested
    };
    if requested
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == ".." || part.contains('\\'))
    {
        return not_found();
    }
    let path = root.join(requested);
    match std::fs::read(&path) {
        Ok(bytes) => HttpResponse::builder()
            .header(CONTENT_TYPE, content_type(&path))
            .header(CACHE_CONTROL, "no-cache")
            .body(Cow::Owned(bytes))
            .unwrap_or_else(|_| not_found()),
        Err(_) => not_found(),
    }
}

fn content_type(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
        .as_str()
    {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "ttf" => "font/ttf",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "json" | "map" => "application/json",
        "wasm" => "application/wasm",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

fn not_found() -> HttpResponse<Cow<'static, [u8]>> {
    HttpResponse::builder()
        .status(404)
        .header(CONTENT_TYPE, "text/plain; charset=utf-8")
        .body(Cow::Borrowed(&b"not found"[..]))
        .expect("valid 404 response")
}

fn route_update_command(request: &Request) -> (String, Value) {
    let current = env!("CARGO_PKG_VERSION");
    let mut args = request.args.clone();
    match request.command.as_str() {
        "check_updates" | "install_update" | "download_update" => {
            args["current"] = json!(current);
            (request.command.clone(), args)
        }
        command => (command.to_string(), args),
    }
}

fn is_openable_url(url: &str) -> bool {
    let url = url.trim_start().to_ascii_lowercase();
    url.starts_with("http://") || url.starts_with("https://")
}

struct Request {
    id: u64,
    command: String,
    args: Value,
}

impl Request {
    fn parse(raw: &str) -> Option<Self> {
        let packet: Value = serde_json::from_str(raw).ok()?;
        if packet["type"] != "request" {
            return None;
        }
        Some(Self {
            id: packet["id"].as_u64()?,
            command: packet["params"]["command"].as_str()?.to_string(),
            args: packet["params"]["args"].clone(),
        })
    }
}

/// Answers the engine's command contract without opening a window, so a build
/// fails when the packaged host cannot reach the shared stores.
fn check() -> i32 {
    let (engine, _packets) = match Engine::start() {
        Ok(pair) => pair,
        Err(error) => {
            eprintln!("[oxide] could not start the desktop engine: {error:#}");
            return 1;
        }
    };
    let commands: Vec<(&str, Value)> = vec![
        ("list_projects", json!({})),
        ("all_sessions", json!({})),
        ("read_prefs", json!({})),
        ("language", json!({ "project": Value::Null })),
        ("list_themes", json!({ "project": "." })),
        ("list_approvals", json!({ "project": "." })),
        ("list_providers", json!({})),
        ("plugin_catalog", json!({})),
        ("launch_update", json!({})),
    ];
    let mut failed = false;
    let mut theme = "dark".to_string();
    for (command, args) in commands {
        match engine.call_blocking(command, args) {
            Ok(value) => {
                if command == "list_themes" {
                    if let Some(current) = value["current"].as_str() {
                        theme = current.to_string();
                    }
                }
                println!("ok   {command}");
            }
            Err(error) => {
                failed = true;
                println!("fail {command}: {error}");
            }
        }
    }
    match engine.call_blocking("theme_colors", json!({ "project": ".", "name": theme })) {
        Ok(_) => println!("ok   theme_colors"),
        Err(error) => {
            failed = true;
            println!("fail theme_colors: {error}");
        }
    }
    if failed {
        1
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_only_the_page_request_shape() {
        let request = Request::parse(
            &json!({
                "type": "request",
                "id": 7,
                "method": "oxide_invoke",
                "params": { "command": "list_projects", "args": {} },
            })
            .to_string(),
        )
        .unwrap();
        assert_eq!(request.id, 7);
        assert_eq!(request.command, "list_projects");
        assert_eq!(request.args, json!({}));
        assert!(Request::parse(r#"{"type":"message","id":"agent-end"}"#).is_none());
        assert!(Request::parse("not json").is_none());
    }

    #[test]
    fn accepts_only_web_links_for_the_platform_handler() {
        assert!(is_openable_url(" https://example.com/a"));
        assert!(is_openable_url("HTTP://example.com"));
        assert!(!is_openable_url("file:///etc/passwd"));
        assert!(!is_openable_url("javascript:alert(1)"));
        assert!(!is_openable_url(""));
    }

    #[test]
    fn gives_desktop_update_requests_this_builds_version() {
        let request = Request {
            id: 1,
            command: "check_updates".to_string(),
            args: json!({}),
        };
        assert_eq!(
            route_update_command(&request),
            (
                "check_updates".to_string(),
                json!({ "current": env!("CARGO_PKG_VERSION") }),
            )
        );

        let request = Request {
            id: 2,
            command: "install_update".to_string(),
            args: json!({ "token": "abc" }),
        };
        assert_eq!(
            route_update_command(&request),
            (
                "install_update".to_string(),
                json!({ "token": "abc", "current": env!("CARGO_PKG_VERSION") }),
            )
        );
    }

    #[test]
    fn buffers_events_until_the_page_has_installed_its_listener() {
        let delivery = Delivery::default();
        assert!(delivery
            .accept(json!({ "type": "message", "id": "agent-end" }).to_string())
            .is_none());
        assert_eq!(
            delivery.flush(),
            vec![r#"{"id":"agent-end","type":"message"}"#]
        );
        assert_eq!(
            delivery.accept(json!({ "type": "message", "id": "agent-end" }).to_string()),
            Some(r#"{"id":"agent-end","type":"message"}"#.to_string())
        );
    }

    #[test]
    fn command_responses_do_not_wait_for_the_page_to_report_ready() {
        let response = json!({
            "type": "response",
            "id": 1,
            "success": true,
            "payload": {},
        });
        assert!(!waits_for_page(&response.to_string()));
        assert!(waits_for_page(
            &json!({ "type": "message", "id": "agent-end", "payload": {} }).to_string()
        ));
    }

    #[test]
    fn serves_known_page_assets_and_refuses_traversal() {
        let root = std::env::temp_dir().join(format!("oxide-ui-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("index.html"), "ok").unwrap();
        let response = serve_asset(
            &root,
            HttpRequest::builder().uri("/").body(Vec::new()).unwrap(),
        );
        assert_eq!(response.status(), 200);
        assert_eq!(response.headers()[CONTENT_TYPE], "text/html; charset=utf-8");
        let refused = serve_asset(
            &root,
            HttpRequest::builder()
                .uri("/../secret")
                .body(Vec::new())
                .unwrap(),
        );
        assert_eq!(refused.status(), 404);
        let _ = std::fs::remove_dir_all(root);
    }
}

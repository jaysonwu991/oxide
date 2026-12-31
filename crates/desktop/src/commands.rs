//! Commands backing the desktop window.

use crate::approval::ApprovalBroker;
use crate::ask::AskBroker;
use crate::at::{AtAnswer, PathCache};
use crate::bridge::{EventSink, Host};
use crate::editor;
use crate::manager::{expand_project_path, DesktopManager, ProjectView, SessionView};
use crate::prefs::Prefs;
use crate::scheduler::RunScheduler;
use crate::turn::{notify_finished, open_session, start_turn, Turn};
use crate::update;
use anyhow::Context;
use oxide_core::agent::{AgentEvent, Cancel, Steering};
use oxide_core::auth::{self, AuthStore};
use oxide_core::catalog;
use oxide_core::cli::{event_json, session_header};
use oxide_core::config::{Config, Reasoning};
use oxide_core::diff::LineKind;
use oxide_core::llm::Message;
use oxide_core::llm::{ContentPart, MessageContent};
use oxide_core::session::SessionLog;
use oxide_core::snapshots::Snapshots;
use oxide_core::theme_view;
use oxide_core::update_notice;
use oxide_core::updates::Component;
use oxide_core::work_items::{self, ExecutionProfile, WorkItemStatus};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio::task::AbortHandle;

type CmdResult<T> = Result<T, String>;

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// A running turn, reachable by id from the cancel/steer commands.
struct RunHandle {
    abort: Option<AbortHandle>,
    steering: Steering,
    follow_ups: Steering,
    cancel: Cancel,
    /// The project the run was started in, so a message steered into it reads
    /// its own `@path` references against the same directory.
    cwd: PathBuf,
    profile: Option<ExecutionProfile>,
    work_item: Option<String>,
}

pub struct DesktopState {
    pub manager: Mutex<DesktopManager>,
    pub approvals: Arc<ApprovalBroker>,
    pub questions: Arc<AskBroker>,
    /// The `@path` completion's listing of the open project, walked once and
    /// dropped when a turn ends (see `crate::at`).
    pub at: PathCache,
    /// The newest word the launch's own install has for the window, as the event
    /// it would have heard. See `LaunchUpdate`.
    pub launch_update: std::sync::Mutex<Option<LaunchUpdate>>,
    runs: Arc<Mutex<HashMap<u64, RunHandle>>>,
    scheduler: Arc<RunScheduler>,
    /// The MCP servers and plugin host each project's last turn used, so the
    /// next turn reuses them instead of starting them again.
    environments: Arc<Mutex<HashMap<PathBuf, oxide_core::runner::TurnEnvironment>>>,
    /// The terminals the window has open, by the id it was given when it opened
    /// one. A terminal outlives the panel that shows it — closing the panel puts
    /// the shell away with it, through `terminal_close`.
    terminals: Arc<Mutex<HashMap<u64, crate::terminal::Terminal>>>,
    next_terminal: AtomicU64,
    next_run: AtomicU64,
    events: EventSink,
}

impl DesktopState {
    pub fn new(manager: DesktopManager, events: EventSink) -> Self {
        let max_runs = Prefs::load().unwrap_or_default().max_concurrent_runs as usize;
        Self {
            manager: Mutex::new(manager),
            approvals: Arc::new(ApprovalBroker::new(events.clone())),
            questions: Arc::new(AskBroker::new(events.clone())),
            at: PathCache::default(),
            launch_update: std::sync::Mutex::new(None),
            runs: Arc::new(Mutex::new(HashMap::new())),
            scheduler: RunScheduler::new(max_runs),
            environments: Arc::new(Mutex::new(HashMap::new())),
            terminals: Arc::new(Mutex::new(HashMap::new())),
            next_terminal: AtomicU64::new(1),
            next_run: AtomicU64::new(1),
            events,
        }
    }

    /// Keeps the newest word from the install this process is running and hands
    /// it to the window, which may not be listening for it yet.
    fn announce_launch_update(&self, event: &'static str, payload: Value) {
        let mut slot = self
            .launch_update
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *slot = Some(LaunchUpdate {
            event,
            payload: payload.clone(),
        });
        let _ = self.events.emit(event, payload);
    }
}

/// The newest thing the install this process is running has said, as the window
/// would have heard it.
///
/// The launch's own install starts from `setup`, before the page has loaded and
/// subscribed to the event channel, so its first events can be emitted into a
/// window that has nothing listening — and the one that must not be lost is the
/// report that a release is in place, since the restart that runs it is offered
/// nowhere else. Keeping the newest event beside the state lets a window that
/// has just started listening ask what it missed and paint exactly what it
/// would have heard. The dialog's own install travels the same way, so a window
/// never has two accounts of one install.
#[derive(Clone, Debug)]
pub struct LaunchUpdate {
    /// The event's own name: `update-available`, `update-progress`,
    /// `update-ready` or `update-failed`.
    pub event: &'static str,
    pub payload: Value,
}

fn message_view(message: &Message) -> Value {
    json!({
        "role": message.role,
        "content": message.display().unwrap_or_default(),
        "attachments": message_attachments(message),
        "thinking": "",
        "toolCalls": message
            .tool_calls
            .as_ref()
            .map(|calls| calls
                .iter()
                .map(|call| json!({
                    "id": call.id,
                    "name": call.function.name,
                    "arguments": call.function.arguments,
                }))
                .collect::<Vec<_>>())
            .unwrap_or_default(),
        "toolCallId": message.tool_call_id,
    })
}

/// Media the message carried, so a reopened thread can still preview it instead
/// of reducing it to the `[image]` marker in `content`.
fn message_attachments(message: &Message) -> Vec<Value> {
    let Some(MessageContent::Parts(parts)) = &message.content else {
        return Vec::new();
    };
    parts
        .iter()
        .filter_map(|part| match part {
            ContentPart::ImageUrl { image_url } => Some(json!({
                "name": "image",
                "dataUrl": image_url.url,
            })),
            ContentPart::File { file } => Some(json!({
                "name": file.filename.clone().unwrap_or_else(|| "document".into()),
                "dataUrl": file.file_data,
            })),
            ContentPart::Text { .. } => None,
        })
        .collect()
}

// ---------- projects ----------

/// A media or text file the desktop attached from the clipboard or a file
/// picker. A pasted image has no on-disk path in the webview, so the bytes
/// travel as a data URL.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentInput {
    pub data_url: String,
    #[serde(default)]
    pub name: Option<String>,
}

/// The system clipboard as an attachment for the page to add, in the shape of
/// the attachments it already sends back (a data URL and the name it is shown
/// by).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardAttachment {
    pub name: String,
    pub data_url: String,
}

/// The system clipboard as an attachment, for a paste the webview could not
/// read itself: macOS refuses a webview's read of a file in the Desktop,
/// Documents or Downloads folder, but the harness reads the pasteboard through
/// the same `media::clipboard` the terminal's Ctrl+V uses, so what the
/// pasteboard itself carries is attached instead. `None` for a text paste or an
/// empty clipboard.
pub fn read_clipboard() -> CmdResult<Option<ClipboardAttachment>> {
    Ok(oxide_core::media::clipboard_media()
        .map(|(name, data_url)| ClipboardAttachment { name, data_url }))
}

/// The clipboard as terminal input: copied paths one per line, an image's
/// scratch path, or plain text. This is the fallback for a webview that cannot
/// read the pasteboard through `navigator.clipboard`.
pub fn read_clipboard_text() -> CmdResult<Option<String>> {
    Ok(paste_text(oxide_core::media::clipboard_paste()))
}

fn paste_text(paste: oxide_core::media::Paste) -> Option<String> {
    match paste {
        oxide_core::media::Paste::Text(text) => Some(text),
        oxide_core::media::Paste::Paths(paths) => {
            let paths: Vec<_> = paths
                .iter()
                .map(|path| path.to_string_lossy().into_owned())
                .collect();
            (!paths.is_empty()).then(|| paths.join("\n"))
        }
        oxide_core::media::Paste::Empty { .. } => None,
    }
}

/// A desktop webview's native copy fallback. The page tries its clipboard API
/// and its own copy command first; this reaches the system pasteboard through
/// the same host that owns the terminal.
pub fn write_clipboard(text: String) -> CmdResult<bool> {
    oxide_core::clipboard::copy_system(&text).map_err(err)?;
    Ok(true)
}

/// A refused attachment fails the send instead of vanishing from the message:
/// a payload that is not base64, one past the limit the core enforces, or a
/// payload that is neither an image, a PDF nor text (a video, a tarball).
///
/// An `@path` reference to an image or a PDF that is in the project rides along
/// the same way, which is what the terminal does with one — the reference stays
/// in the text either way, so the model sees the path and, where the file is
/// media, the file itself.
fn attachment_parts(
    attachments: Option<Vec<AttachmentInput>>,
    message: &str,
    cwd: &Path,
) -> Result<Vec<ContentPart>, String> {
    let mut parts = Vec::new();
    for attachment in attachments.unwrap_or_default() {
        let name = attachment
            .name
            .clone()
            .unwrap_or_else(|| "attachment".to_string());
        let part =
            oxide_core::media::content_part_from_data_url(attachment.data_url, attachment.name)
                .ok_or_else(|| {
                    let limit = oxide_core::media::MAX_ATTACHMENT_BYTES / (1024 * 1024);
                    format!(
                        "{name} could not be attached: attach an image, a PDF or a text file of at most {limit} MB"
                    )
                })?;
        parts.push(part);
    }
    for path in oxide_core::media::referenced_attachments(message, cwd) {
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| path.display().to_string());
        let part = oxide_core::media::load_attachment(&path)
            .map_err(|error| format!("{name} could not be attached: {error}"))?;
        parts.push(part);
    }
    Ok(parts)
}

/// Every project: folders added here plus ones discovered from sessions.
pub async fn list_projects(state: &DesktopState) -> CmdResult<Vec<ProjectView>> {
    state.manager.lock().await.overview().map_err(err)
}

pub async fn add_project(path: String, state: &DesktopState) -> CmdResult<AddProjectResult> {
    let mut manager = state.manager.lock().await;
    let project = manager
        .add_project(&expand_project_path(&path))
        .map_err(err)?;
    let projects = manager.overview().map_err(err)?;
    Ok(AddProjectResult {
        projects,
        added: project.id,
    })
}

/// The refreshed project list plus the id of the folder that was added, so the
/// UI can select it without guessing from the typed path.
#[derive(serde::Serialize)]
pub struct AddProjectResult {
    pub projects: Vec<ProjectView>,
    pub added: String,
}

pub async fn remove_project(id: String, state: &DesktopState) -> CmdResult<Vec<ProjectView>> {
    let mut manager = state.manager.lock().await;
    manager.remove_project(&id).map_err(err)?;
    manager.overview().map_err(err)
}

pub async fn update_project(
    id: String,
    name: String,
    state: &DesktopState,
) -> CmdResult<Vec<ProjectView>> {
    let mut manager = state.manager.lock().await;
    manager.update_project(&id, &name).map_err(err)?;
    manager.overview().map_err(err)
}

pub async fn set_project_pinned(
    id: String,
    pinned: bool,
    state: &DesktopState,
) -> CmdResult<Vec<ProjectView>> {
    let mut manager = state.manager.lock().await;
    manager.set_project_pinned(&id, pinned).map_err(err)?;
    manager.overview().map_err(err)
}

/// Records the order the reader dragged the sidebar into, and answers with the
/// listing as it now stands — the same shape `remove_project` answers with, so
/// the sidebar is painted from what the app actually holds rather than from the
/// order the page guessed.
pub async fn reorder_projects(
    ids: Vec<String>,
    state: &DesktopState,
) -> CmdResult<Vec<ProjectView>> {
    let mut manager = state.manager.lock().await;
    manager.reorder(&ids).map_err(err)?;
    manager.overview().map_err(err)
}

/// Provider/model resolved from the same `config.json` the CLI uses, plus the
/// project's trust state so the UI can prompt before loading project resources.
pub async fn project_info(project: String, profile: Option<ExecutionProfile>) -> CmdResult<Value> {
    let path = PathBuf::from(&project);
    let config = crate::manager::load_project_config_selected(&path, &profile.unwrap_or_default())
        .map_err(err)?;
    Ok(project_info_value(&config, &path))
}

/// Saves a trust decision for a project (the desktop equivalent of the CLI's
/// `/trust`) and returns the refreshed project info.
pub async fn set_project_trust(
    project: String,
    trusted: bool,
    state: &DesktopState,
) -> CmdResult<Value> {
    let path = PathBuf::from(&project);
    crate::manager::set_project_trust(&path, trusted).map_err(err)?;
    let manager = state.manager.lock().await;
    let config = manager.config_for(&path).map_err(err)?;
    Ok(project_info_value(&config, &path))
}

/// Selectable levels: the provider's own effort metadata, else the levels the
/// remembered pi.dev catalog publishes for the model.
fn advertised_reasoning_levels(config: &Config) -> Value {
    json!(config
        .reasoning_levels()
        .iter()
        .map(|level| level.label())
        .collect::<Vec<_>>())
}

/// What the header's own line adds to the model chip: the window the model
/// resolves to, the trust state, and what the user has to act on.
fn project_info_value(config: &Config, project: &Path) -> Value {
    let trust = crate::manager::project_trust(config, project);
    json!({
        "provider": config.provider,
        "model": config.model,
        "reasoning": config.reasoning.label(),
        "reasoningLevels": advertised_reasoning_levels(config),
        "supportsReasoning": config.supports_reasoning(),
        "contextWindow": config.context_window(),
        // Whether the credential is a plan rather than a metered key: the usage
        // line marks the spend ` (sub)` the way the terminal footer does, and
        // that is a fact about the provider rather than about the number.
        "subscription": config.is_subscription(),
        "hasKey": !config.api_key.is_empty(),
        "trust": trust,
        "agents": config.ecosystem.agents.iter().map(|agent| json!({
            "name": agent.name, "description": agent.description,
        })).collect::<Vec<_>>(),
    })
}

/// The branch a turn in this folder runs on, for the composer's top row. Read
/// from the repository itself rather than by asking git, so a folder that is not
/// a clone answers with no repository at all instead of a failure — there is no
/// branch to name, which the row draws by leaving the fact out.
pub fn git_info(project: String) -> CmdResult<crate::GitView> {
    Ok(crate::git::view(&project_dir(&project)?))
}

/// The active model's reasoning levels, for the picker the thinking chip opens.
/// The model cache is warmed from the provider's listing when it is cold, so the
/// picker narrows the first time it is opened rather than only after a model
/// catalog was fetched.
pub async fn reasoning_levels(
    project: String,
    profile: Option<ExecutionProfile>,
) -> CmdResult<Value> {
    let path = PathBuf::from(&project);
    let mut config =
        crate::manager::load_project_config_selected(&path, &profile.unwrap_or_default())
            .map_err(err)?;
    config.ensure_reasoning_supported(Some(&path)).await;
    Ok(json!({
        "reasoning": config.reasoning.label(),
        "reasoningLevels": advertised_reasoning_levels(&config),
        "supportsReasoning": config.supports_reasoning(),
    }))
}

// ---------- mcp servers ----------

/// The MCP servers visible from `project` with their connection state: what
/// `/mcp` lists. The view is the same one the CLI prints and the VS Code
/// extension draws, so all three agree on names, transports and statuses.
pub async fn mcp_servers(project: String) -> CmdResult<Vec<oxide_core::mcp_config::ServerView>> {
    let cwd = project_dir(&project)?;
    Ok(oxide_core::mcp_config::server_views(&cwd).await)
}

/// Turns an MCP server off (or back on) in the file that defines it, then
/// returns the re-probed list so the modal can redraw from one round trip. A
/// `local` change writes an override in the project's own file instead, leaving
/// the user-level entry — and every other project — alone.
pub async fn set_mcp_server(
    project: String,
    name: String,
    enabled: bool,
    scope: Option<String>,
    local: bool,
) -> CmdResult<Vec<oxide_core::mcp_config::ServerView>> {
    let cwd = project_dir(&project)?;
    if local {
        oxide_core::mcp_config::set_enabled_local(&cwd, name, enabled).map_err(err)?;
    } else {
        oxide_core::mcp_config::set_enabled(&cwd, scope, name, enabled).map_err(err)?;
    }
    Ok(oxide_core::mcp_config::server_views(&cwd).await)
}

/// Changes how a server's tools reach the model — `deferred`, `direct`, or
/// `hidden` — in the file that defines it. The fresh listing is the answer so
/// the modal repaints from the same probe every other MCP action uses.
pub async fn set_mcp_exposure(
    project: String,
    name: String,
    exposure: String,
    scope: Option<String>,
) -> CmdResult<Vec<oxide_core::mcp_config::ServerView>> {
    let cwd = project_dir(&project)?;
    oxide_core::mcp_config::set_exposure(&cwd, scope, name, exposure).map_err(err)?;
    Ok(oxide_core::mcp_config::server_views(&cwd).await)
}

/// Opens the server's OAuth page in the machine's browser and waits for the
/// loopback callback the core owns. The fresh listing is the answer so the
/// dialog repaints from the same probe every other MCP action uses.
pub async fn authorize_mcp_server(
    project: String,
    name: String,
    scope: String,
) -> CmdResult<Vec<oxide_core::mcp_config::ServerView>> {
    let cwd = project_dir(&project)?;
    oxide_core::mcp_config::authorize(&cwd, Some(scope), name)
        .await
        .map_err(err)?;
    Ok(oxide_core::mcp_config::server_views(&cwd).await)
}

// ---------- plugins ----------

pub async fn plugin_catalog() -> CmdResult<serde_json::Value> {
    tokio::task::spawn_blocking(|| {
        let state = oxide_core::plugin_registry::load_state().map_err(err)?;
        let marketplaces = oxide_core::plugin_registry::marketplace_overview().map_err(err)?;
        Ok(json!({
            "installed": state.plugins.values().collect::<Vec<_>>(),
            "marketplaces": marketplaces.iter().map(|marketplace| json!({
                "name": marketplace.name,
                "source": marketplace.source,
                "error": marketplace.error,
                "plugins": marketplace.plugins.iter().map(|plugin| json!({
                    "name": plugin.name,
                    "description": plugin.description,
                    "version": plugin.version,
                    "installed": plugin.installed,
                    "enabled": plugin.enabled,
                })).collect::<Vec<_>>(),
            })).collect::<Vec<_>>(),
        }))
    })
    .await
    .map_err(err)?
}

pub async fn change_plugin(
    action: String,
    name: String,
    marketplace: Option<String>,
) -> CmdResult<String> {
    use oxide_core::plugin_registry as registry;
    match action.as_str() {
        "install" => registry::install(&name, marketplace.as_deref())
            .await
            .map_err(err),
        "add_marketplace" => registry::add_marketplace(&name).await.map_err(err),
        "update_marketplace" => registry::update_marketplace(&name).await.map_err(err),
        "enable" | "disable" | "uninstall" | "remove_marketplace" => {
            tokio::task::spawn_blocking(move || match action.as_str() {
                "enable" => registry::set_enabled(&name, true),
                "disable" => registry::set_enabled(&name, false),
                "uninstall" => registry::uninstall(&name),
                _ => registry::remove_marketplace(&name),
            })
            .await
            .map_err(err)?
            .map_err(err)
        }
        _ => Err(format!("unknown plugin action: {action}")),
    }
}

// ---------- slash commands ----------

/// The `/` palette: the built-in client commands plus the agents, commands and
/// skills this project loads. Draws the same catalog the CLI's autocomplete and
/// the extension's menu do, from the shared `oxide_core::commands`.
pub async fn list_commands(project: String) -> CmdResult<Vec<oxide_core::commands::CommandEntry>> {
    palette_entries(&project)
}

/// The rows for a project, or — with none open, which is where the window starts
/// — the built-ins alone. A command, a prompt template and a skill are read from
/// a folder, while the built-ins are what the app performs itself, so the home
/// state's `/` lists those instead of answering with nothing.
fn palette_entries(project: &str) -> Result<Vec<oxide_core::commands::CommandEntry>, String> {
    if project.trim().is_empty() {
        return Ok(oxide_core::commands::localized_builtin_entries(
            oxide_core::i18n::resolve(std::path::Path::new("")),
        ));
    }
    Ok(oxide_core::commands::palette(&project_dir(project)?))
}

/// A project root a command can read. An empty one has no folder behind it, and
/// `PathBuf::from("")` is the process's own working directory — a relative
/// path, so the listing (and a toggle) would land in whatever directory the app
/// was launched from instead of the project the window shows.
fn project_dir(project: &str) -> Result<PathBuf, String> {
    if project.trim().is_empty() {
        return Err("select a project first".to_string());
    }
    Ok(PathBuf::from(project))
}

// ---------- worktrees ----------

/// The worktrees this project has, newest first. A worktree is a checkout of
/// the project on its own branch, which a thread runs in while the folder the
/// reader has open stays as it was.
pub fn worktrees(project: String) -> CmdResult<Vec<oxide_core::worktree::Worktree>> {
    let root = project_dir(&project)?;
    Ok(oxide_core::worktree::Worktrees::open().list(&root))
}

/// Makes an isolated checkout at the requested commit. Desktop checkouts
/// default to detached HEAD; a named branch can be created when ready.
pub async fn create_worktree(
    project: String,
    name: Option<String>,
    base: Option<String>,
    detached: bool,
    copy_changes: bool,
    source: Option<String>,
) -> CmdResult<oxide_core::worktree::Worktree> {
    let root = project_dir(&project)?;
    let name = name.filter(|name| !name.trim().is_empty());
    tokio::task::spawn_blocking(move || {
        oxide_core::worktree::Worktrees::open().create_isolated(
            &root,
            name.as_deref(),
            base.as_deref(),
            detached,
            source.as_deref().map(std::path::Path::new),
            copy_changes,
        )
    })
    .await
    .map_err(err)?
    .map_err(err)
}

/// Removes a worktree's checkout and leaves its branch in the repository.
pub async fn remove_worktree(
    project: String,
    name: String,
) -> CmdResult<oxide_core::worktree::Worktree> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || {
        oxide_core::worktree::Worktrees::open().remove(&root, &name)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

pub async fn create_worktree_branch(
    project: String,
    name: String,
    branch: String,
) -> CmdResult<oxide_core::worktree::Worktree> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || {
        oxide_core::worktree::Worktrees::open().create_branch(&root, &name, &branch)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

pub async fn handoff_session(
    project: String,
    source: String,
    id: String,
    to_worktree: bool,
    state: &DesktopState,
) -> CmdResult<Value> {
    let runs = state.runs.lock().await;
    if !runs.is_empty() {
        return Err("Stop the running turn before handing off a chat.".to_string());
    }
    let root = project_dir(&project)?;
    let destination = tokio::task::spawn_blocking(move || {
        oxide_core::worktree::Worktrees::open().handoff(&root, Path::new(&source), &id, to_worktree)
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    Ok(json!({ "cwd": destination }))
}

// ---------- sessions ----------

pub async fn list_sessions(project: String, state: &DesktopState) -> CmdResult<Vec<SessionView>> {
    let (views, pulls) = {
        let manager = state.manager.lock().await;
        let sessions = manager.sessions_for(&PathBuf::from(project)).map_err(err)?;
        (
            manager.session_views(sessions).map_err(err)?,
            manager.pulls(),
        )
    };
    read_pull_states(state, pulls, &views);
    Ok(views)
}

/// Sessions across every project, newest first (the cross-repo view).
pub async fn all_sessions(state: &DesktopState) -> CmdResult<Vec<SessionView>> {
    let (views, pulls) = {
        let manager = state.manager.lock().await;
        let sessions = manager.all_sessions().map_err(err)?;
        (
            manager.session_views(sessions).map_err(err)?,
            manager.pulls(),
        )
    };
    read_pull_states(state, pulls, &views);
    Ok(views)
}

/// The threads the reader archived, which the sidebar leaves out and the listing
/// that puts one back draws.
pub async fn archived_sessions(state: &DesktopState) -> CmdResult<Vec<SessionView>> {
    let manager = state.manager.lock().await;
    let sessions = manager.all_sessions().map_err(err)?;
    manager.archived_views(sessions).map_err(err)
}

/// Searches every stored thread the sidebar lists — the name it was given, the
/// preview it shows and the messages it holds — and answers the threads that
/// carry the phrase with the line it was found on.
///
/// The scan reads each log, so it runs off the caller's wait: the window asks
/// once per phrase it settles on rather than once per keystroke.
pub async fn search_sessions(
    query: String,
    state: &DesktopState,
) -> CmdResult<Vec<crate::search::SearchHit>> {
    let views = {
        let manager = state.manager.lock().await;
        let sessions = manager.all_sessions().map_err(err)?;
        manager.session_views(sessions).map_err(err)?
    };
    search_in(&views, &query).await
}

/// The scan itself, over views the caller already has: the same code the command
/// runs, so a test can hold the threads it searches without a store on disk.
async fn search_in(views: &[SessionView], query: &str) -> CmdResult<Vec<crate::search::SearchHit>> {
    let views = views.to_vec();
    let query = query.to_string();
    let limit = SEARCH_LIMIT;
    tokio::task::spawn_blocking(move || crate::search::search(&views, &query, limit))
        .await
        .map_err(|error| format!("searching the stored threads failed: {error}"))
}

/// The rows a search answers with: enough to find the thread again without
/// turning the listing into a second store to page through.
const SEARCH_LIMIT: usize = 40;

/// Reads the state of the pull requests these threads named, off the command's
/// own thread: a forge CLI answers in hundreds of milliseconds, or not at all
/// when the machine is offline, and a listing the sidebar waits on must not wait
/// with it. The window is told when an answer lands, and asks for the listing
/// again.
fn read_pull_states(
    state: &DesktopState,
    pulls: Arc<crate::pulls::PullStore>,
    views: &[SessionView],
) {
    let urls: Vec<String> = views
        .iter()
        .flat_map(|view| view.pulls.iter().map(|pull| pull.url.clone()))
        .collect();
    let stale = pulls.stale(&urls);
    if stale.is_empty() || !pulls.begin_refresh() {
        return;
    }
    let events = state.events.clone();
    tokio::spawn(async move {
        let changed = tokio::task::spawn_blocking(move || {
            let changed = pulls.refresh(&stale);
            pulls.end_refresh();
            changed
        })
        .await
        .unwrap_or(false);
        if changed {
            let _ = events.emit("pulls-updated", json!({}));
        }
    });
}

pub async fn set_session_pinned(
    id: String,
    pinned: bool,
    state: &DesktopState,
) -> CmdResult<Vec<SessionView>> {
    let mut manager = state.manager.lock().await;
    manager.set_session_pinned(&id, pinned).map_err(err)?;
    let sessions = manager.all_sessions().map_err(err)?;
    manager.session_views(sessions).map_err(err)
}

pub async fn archive_session(id: String, state: &DesktopState) -> CmdResult<Vec<SessionView>> {
    let mut manager = state.manager.lock().await;
    manager.archive_session(&id).map_err(err)?;
    let sessions = manager.all_sessions().map_err(err)?;
    manager.session_views(sessions).map_err(err)
}

pub async fn unarchive_session(
    id: String,
    pinned: bool,
    state: &DesktopState,
) -> CmdResult<Vec<SessionView>> {
    let mut manager = state.manager.lock().await;
    manager.unarchive_session(&id, pinned).map_err(err)?;
    let sessions = manager.all_sessions().map_err(err)?;
    manager.session_views(sessions).map_err(err)
}

/// The stored transcript for one session.
pub async fn session_messages(project: String, id: String) -> CmdResult<Value> {
    let cwd = PathBuf::from(project);
    let log = SessionLog::open_ref(&cwd, &id).map_err(err)?;
    let messages = log.messages().map_err(err)?;
    let totals = log.usage_totals();
    Ok(json!({
        "header": session_header(&log),
        "contextLimits": log.context_limits(),
        "messages": messages
            .iter()
            .map(message_view)
            .collect::<Vec<_>>(),
        "usage": {
            "input": totals.input,
            "output": totals.output,
            "cacheRead": totals.cache_read,
            "cacheWrite": totals.cache_write,
            "cost": totals.cost,
            "cacheHitRate": totals.cache_hit_rate,
            "attribution": totals.attribution,
            "messageCount": messages.len(),
            // The prompt tokens of the newest recorded request, which is the
            // context the thread was last run with: a front-end that opens a
            // stored thread again draws its own gauge from this rather than
            // reading zero until the next turn (the same field `oxide session
            // show --json` reports to the one that cannot link the core).
            "contextTokens": log.context_tokens(),
        },
    }))
}

pub async fn rename_session(project: String, id: String, name: String) -> CmdResult<()> {
    SessionLog::rename(&PathBuf::from(project), &id, &name).map_err(err)
}

/// The exact execution route stored on a thread, or `None` for a thread that
/// predates execution profiles.
pub async fn thread_profile(project: String, id: String) -> CmdResult<Option<ExecutionProfile>> {
    let log = SessionLog::open_id(&PathBuf::from(project), &id).map_err(err)?;
    Ok(log.execution_profile())
}

/// Stores a thread-local route without changing the shared default in
/// `config.json`. The next run merges explicit fields from its composer over
/// this stored profile.
pub async fn set_thread_profile(
    project: String,
    id: String,
    profile: ExecutionProfile,
) -> CmdResult<ExecutionProfile> {
    let log = SessionLog::open_id(&PathBuf::from(project), &id).map_err(err)?;
    let merged = merge_execution_profile(log.execution_profile().unwrap_or_default(), profile);
    log.append_execution_profile(&merged).map_err(err)?;
    Ok(merged)
}

fn merge_execution_profile(
    stored: ExecutionProfile,
    requested: ExecutionProfile,
) -> ExecutionProfile {
    ExecutionProfile {
        provider: requested.provider.or(stored.provider),
        model: requested.model.or(stored.model),
        reasoning: requested.reasoning.or(stored.reasoning),
        agent: requested.agent.or(stored.agent),
    }
}

// ---------- work items ----------

pub fn list_work_items(project: Option<String>) -> CmdResult<Vec<work_items::WorkItem>> {
    match project {
        Some(project) => work_items::list(&PathBuf::from(project)).map_err(err),
        None => work_items::list_all().map_err(err),
    }
}

pub fn create_work_item(
    project: String,
    title: String,
    brief: Option<String>,
    acceptance: Option<Vec<String>>,
) -> CmdResult<work_items::WorkItem> {
    work_items::create(
        &PathBuf::from(project),
        &title,
        brief.as_deref().unwrap_or_default(),
        acceptance.unwrap_or_default(),
    )
    .map_err(err)
}

pub fn update_work_item(id: String, patch: Value) -> CmdResult<work_items::WorkItem> {
    work_items::update_item(&id, |item| {
        if let Some(value) = patch.get("title").and_then(Value::as_str) {
            item.title = value.trim().to_string();
        }
        if let Some(value) = patch.get("brief").and_then(Value::as_str) {
            item.brief = value.trim().to_string();
        }
        if let Some(values) = patch.get("acceptance") {
            item.acceptance = parse_string_list(values)?;
        }
        if let Some(values) = patch.get("dependencies") {
            item.dependencies = parse_string_list(values)?;
        }
        if let Some(value) = patch.get("status").and_then(Value::as_str) {
            item.status = WorkItemStatus::parse(value)
                .with_context(|| format!("unknown work item status `{value}`"))?;
        }
        if let Some(value) = patch.get("sessionId").and_then(Value::as_str) {
            item.session_id = Some(value.to_string());
        }
        if let Some(value) = patch.get("parentId").and_then(Value::as_str) {
            item.parent_id = Some(value.to_string());
        }
        if let Some(value) = patch.get("checkout").and_then(Value::as_str) {
            item.checkout = Some(PathBuf::from(value));
        }
        if let Some(value) = patch.get("branch").and_then(Value::as_str) {
            item.branch = Some(value.to_string());
        }
        if let Some(value) = patch.get("pullRequest").and_then(Value::as_str) {
            item.pull_request = Some(value.to_string());
        }
        item.touch();
        Ok(())
    })
    .map_err(err)
}

pub fn delete_work_item(id: String) -> CmdResult<bool> {
    work_items::remove(&id).map_err(err)
}

/// Starts a ready work item in an isolated managed checkout. The worktree is
/// created before the turn is reserved, so a git failure leaves the item ready
/// to retry rather than attaching a session to a checkout that does not exist.
pub async fn dispatch_work_item(
    project: String,
    id: String,
    state: Arc<DesktopState>,
) -> CmdResult<Value> {
    let root = PathBuf::from(&project);
    let items = work_items::list(&root).map_err(err)?;
    let item = items
        .iter()
        .find(|item| item.id == id)
        .cloned()
        .ok_or_else(|| format!("no work item `{id}` in {project}"))?;
    if item.session_id.is_some() {
        return Err("This work item already owns a worker session.".to_string());
    }
    if matches!(
        item.status,
        WorkItemStatus::Done | WorkItemStatus::Cancelled
    ) {
        return Err(format!(
            "Work item `{}` is already {}.",
            item.title,
            item.status.as_str()
        ));
    }
    for dependency in &item.dependencies {
        let done = items
            .iter()
            .find(|candidate| &candidate.id == dependency)
            .is_some_and(|candidate| candidate.status == WorkItemStatus::Done);
        if !done {
            return Err(format!(
                "Work item `{}` is waiting for dependency `{dependency}`.",
                item.title
            ));
        }
    }
    let name = oxide_core::worktree::slug(&item.title);
    let checkout_root = root.clone();
    let checkout = tokio::task::spawn_blocking(move || {
        oxide_core::worktree::Worktrees::open().ensure(&checkout_root, Some(&name), None)
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    let checkout_path = PathBuf::from(&checkout.path);
    work_items::update_item(&id, |item| {
        item.checkout = Some(checkout_path.clone());
        item.branch = Some(checkout.branch.clone());
        item.status = WorkItemStatus::Running;
        item.touch();
        Ok(())
    })
    .map_err(err)?;

    let mut prompt = format!(
        "Carry out this work item in the isolated checkout `{}`.\n\n# {}\n{}",
        checkout.path, item.title, item.brief
    );
    if !item.acceptance.is_empty() {
        prompt.push_str("\n\nBefore reporting completion, satisfy and verify:\n");
        for check in &item.acceptance {
            prompt.push_str(&format!("- {check}\n"));
        }
    }
    prompt.push_str(
        "\nUpdate the work item with `work_item` as the work changes state. Do not broaden the task beyond its brief and acceptance checks.",
    );
    let run_id = send_prompt(
        state,
        checkout.path.clone(),
        prompt,
        Some("new".to_string()),
        item.execution.clone(),
        Some(item.id.clone()),
        None,
        false,
    )
    .await?;
    Ok(json!({
        "runId": run_id,
        "workItem": item.id,
        "checkout": checkout.path,
        "branch": checkout.branch,
    }))
}

/// Claims worker requests created by an agent's `worker create` call and starts
/// each through the same bounded turn scheduler as a message from the composer.
pub async fn watch_worker_requests(state: Arc<DesktopState>) {
    loop {
        let requests = tokio::task::spawn_blocking(oxide_core::workers::claim_worker_requests)
            .await
            .unwrap_or_else(|_| Ok(Vec::new()))
            .unwrap_or_default();
        for request in requests {
            match dispatch_work_item(
                request.project.to_string_lossy().into_owned(),
                request.work_item_id.clone(),
                state.clone(),
            )
            .await
            {
                Ok(value) => {
                    let run_id = value.get("runId").and_then(Value::as_u64);
                    let _ = oxide_core::workers::finish_worker_request(&request.id, run_id, None);
                }
                Err(error) => {
                    let _ = work_items::set_status(&request.work_item_id, WorkItemStatus::Failed);
                    let _ =
                        oxide_core::workers::finish_worker_request(&request.id, None, Some(&error));
                }
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(750)).await;
    }
}

fn parse_string_list(value: &Value) -> anyhow::Result<Vec<String>> {
    match value {
        Value::Array(values) => Ok(values
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .collect()),
        Value::String(value) => Ok(value
            .lines()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .collect()),
        _ => anyhow::bail!("expected a string or a list of strings"),
    }
}

// ---------- workers and delivery ----------

pub fn list_workers(project: String) -> CmdResult<Vec<oxide_core::workers::WorkerView>> {
    oxide_core::workers::list(&PathBuf::from(project)).map_err(err)
}

pub fn worker_messages(
    session: String,
    limit: Option<usize>,
) -> CmdResult<Vec<oxide_core::workers::WorkerMessage>> {
    oxide_core::workers::messages_for(&session, limit.unwrap_or(30)).map_err(err)
}

pub async fn deliver_change(
    project: String,
    title: String,
    body: Option<String>,
    branch: Option<String>,
    draft: Option<bool>,
    work_item: Option<String>,
) -> CmdResult<crate::delivery::Delivery> {
    let root = project_dir(&project)?;
    let body = body.unwrap_or_default();
    let delivery = tokio::task::spawn_blocking(move || {
        crate::delivery::commit_push_and_open_draft(
            &root,
            &title,
            &body,
            branch.as_deref(),
            draft.unwrap_or(true),
        )
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    if let (Some(id), Some(url)) = (work_item.as_deref(), delivery.pull_request.as_deref()) {
        let _ = work_items::attach_pull_request(id, url);
    }
    Ok(delivery)
}

// ---------- providers ----------

/// Known providers with their stored-credential state, as the core's own
/// picker listing has it: the desktop app, the VS Code panel and the terminal's
/// `/connect` draw the same rows.
pub async fn list_providers() -> CmdResult<Vec<auth::ProviderView>> {
    Ok(auth::provider_views())
}

/// Stores (or reuses) a provider credential and persists the selection in the
/// same `auth.json` / `config.json` the CLI uses.
pub async fn login(
    provider: String,
    key: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
) -> CmdResult<auth::LoginOutcome> {
    auth::login_provider(
        &provider,
        key.as_deref().unwrap_or_default(),
        model.as_deref(),
        base_url.as_deref(),
        Path::new("."),
    )
    .await
    .map_err(err)
}

pub async fn logout(provider: String) -> CmdResult<bool> {
    let mut store = AuthStore::load().map_err(err)?;
    let removed = store.remove(&provider);
    store.save().map_err(err)?;
    Ok(removed)
}

// ---------- turns ----------

/// Starts a turn in the background and returns its run id immediately, so the
/// UI can cancel or steer it while it streams.
#[allow(clippy::too_many_arguments)]
pub async fn send_prompt(
    state: Arc<DesktopState>,
    project: String,
    prompt: String,
    session: Option<String>,
    profile: Option<ExecutionProfile>,
    work_item: Option<String>,
    attachments: Option<Vec<AttachmentInput>>,
    computer_use: bool,
) -> CmdResult<u64> {
    let run_id = state.next_run.fetch_add(1, Ordering::Relaxed);
    let attachments = attachment_parts(attachments, &prompt, Path::new(&project))?;
    // Reserve the run before returning its id: Stop also owns startup.
    state.runs.lock().await.insert(
        run_id,
        RunHandle {
            abort: None,
            cancel: Cancel::new(),
            steering: Steering::new(),
            follow_ups: Steering::new(),
            cwd: PathBuf::from(&project),
            profile,
            work_item,
        },
    );
    tokio::spawn(async move {
        let events = state.events.clone();
        let failed_project = project.clone();
        let run_state = state.clone();
        let (profile, work_item, cancel) = {
            let runs = state.runs.lock().await;
            let Some(run) = runs.get(&run_id) else {
                return;
            };
            (
                run.profile.clone(),
                run.work_item.clone(),
                run.cancel.clone(),
            )
        };
        let queued = state.scheduler.would_wait();
        if queued {
            let (active, waiting, limit) = state.scheduler.snapshot();
            let _ = events.emit(
                "run-queued",
                json!({
                    "runId": run_id,
                    "active": active,
                    "waiting": waiting + 1,
                    "limit": limit
                }),
            );
        }
        let Some((lease, waited)) = cancel.until(Arc::clone(&state.scheduler).acquire()).await
        else {
            if let Some(id) = work_item.as_deref() {
                let _ = work_items::set_status(id, WorkItemStatus::Cancelled);
            }
            let _ = events.emit(
                "agent-end",
                json!({ "runId": run_id, "project": failed_project }),
            );
            run_state.runs.lock().await.remove(&run_id);
            return;
        };
        if waited || queued {
            let (active, waiting, limit) = state.scheduler.snapshot();
            let _ = events.emit(
                "run-admitted",
                json!({
                    "runId": run_id,
                    "active": active,
                    "waiting": waiting,
                    "limit": limit
                }),
            );
        }
        if let Some(id) = work_item.as_deref() {
            let _ = work_items::set_status(id, WorkItemStatus::Running);
        }
        let outcome = drive_turn(
            state.clone(),
            run_id,
            project,
            prompt,
            session,
            profile,
            work_item.clone(),
            attachments,
            computer_use,
        )
        .await;
        drop(lease);
        if let Err(error) = outcome {
            let _ = events.emit(
                "agent-event",
                json!({
                    "runId": run_id, "type": "error", "message": format!("{error:#}")
                }),
            );
            let _ = events.emit(
                "agent-end",
                json!({
                    "runId": run_id, "project": failed_project
                }),
            );
            if let Some(id) = work_item.as_deref() {
                let _ = work_items::set_status(id, WorkItemStatus::Failed);
            }
        }
        run_state.runs.lock().await.remove(&run_id);
    });
    Ok(run_id)
}

#[allow(clippy::too_many_arguments)]
async fn drive_turn(
    state: Arc<DesktopState>,
    run_id: u64,
    project: String,
    prompt: String,
    session: Option<String>,
    profile: Option<ExecutionProfile>,
    work_item: Option<String>,
    attachments: Vec<ContentPart>,
    computer_use: bool,
) -> anyhow::Result<()> {
    let cwd = PathBuf::from(project);
    let (cancel, steering, follow_ups) = {
        let runs = state.runs.lock().await;
        let run = runs.get(&run_id).expect("run reserved before startup");
        (
            run.cancel.clone(),
            run.steering.clone(),
            run.follow_ups.clone(),
        )
    };
    let setup = cancel
        .until(async {
            let reference = session.as_deref().unwrap_or("latest");
            let log = open_session(&cwd, reference)?;
            // The state the run starts from, so the files it changes can be listed and
            // undone once it ends. `None` when the project must not be snapshotted — a
            // directory that holds everything (the home directory or an ancestor of it,
            // the config directory) or one too large to hash — in which case the window
            // shows no change card for the turn rather than failing to start it. A
            // project that is not a git clone is snapshotted all the same.
            let baseline = mark_baseline(&cwd).await;
            let approver = state.approvals.approver(cwd.clone());
            let asker = state.questions.asker_for(run_id);
            let environment_key = std::fs::canonicalize(&cwd).unwrap_or_else(|_| cwd.clone());
            let environment = state
                .environments
                .lock()
                .await
                .get(&environment_key)
                .cloned();
            let turn = start_turn(
                &cwd,
                &prompt,
                log,
                Some(approver),
                Some(asker),
                profile,
                attachments,
                environment,
                (cancel.clone(), steering, follow_ups),
                computer_use && work_item.is_none(),
            )
            .await?;
            Ok::<_, anyhow::Error>((turn, baseline, environment_key))
        })
        .await;
    let Some(setup) = setup else {
        let _ = state.events.emit(
            "agent-end",
            json!({ "runId": run_id, "project": cwd.to_string_lossy() }),
        );
        return Ok(());
    };
    let (turn, baseline, environment_key) = setup?;
    let Turn {
        session_id,
        title,
        profile: resolved_profile,
        environment,
        mut events,
        handle,
        cancel,
        ..
    } = turn;
    // Whatever this turn built or reused stays for the next one in the project.
    state
        .environments
        .lock()
        .await
        .insert(environment_key, environment);
    let stopped = cancel.clone();
    if let Some(run) = state.runs.lock().await.get_mut(&run_id) {
        run.abort = Some(handle.abort_handle());
    }
    let _ = state.events.emit(
        "agent-start",
        json!({
            "runId": run_id,
            "sessionId": session_id,
            "title": title,
            "profile": resolved_profile
        }),
    );
    if let (Some(id), Some(session_id)) = (work_item.as_deref(), session_id.as_deref()) {
        let _ = work_items::bind_session(id, &cwd, session_id);
        let _ = work_items::set_status(id, WorkItemStatus::Running);
    }

    while let Some(event) = events.recv().await {
        if matches!(
            &event,
            AgentEvent::ApprovalRequest { .. } | AgentEvent::QuestionRequest { .. }
        ) {
            if let Some(id) = work_item.as_deref() {
                let _ = work_items::set_status(id, WorkItemStatus::NeedsYou);
            }
        }
        if let Some(mut value) = event_json(&event) {
            if let AgentEvent::ToolResult {
                diff: Some(diff), ..
            } = &event
            {
                value["diff"] = serde_json::to_value(diff)?;
            }
            value["runId"] = json!(run_id);
            let _ = state.events.emit("agent-event", value);
        }
        if matches!(event, AgentEvent::Finished(_)) {
            break;
        }
    }

    if let Err(error) = handle.await {
        if !stopped.is_cancelled() {
            let _ = state.events.emit("agent-event", json!({
                "runId": run_id, "type": "error", "message": format!("Agent task failed: {error}")
            }));
        }
    }
    state.runs.lock().await.remove(&run_id);
    if let Some(id) = work_item.as_deref() {
        let status = if stopped.is_cancelled() {
            WorkItemStatus::Cancelled
        } else {
            WorkItemStatus::Verifying
        };
        let _ = work_items::set_status(id, status);
    }
    // The turn is over, so the files it wrote are on disk: drop the completion's
    // listing rather than offering paths from before the work. A question it
    // left waiting can never be answered either: drop it here rather than
    // letting it sit until its timeout, and before `agent-end` so the window is
    // never told a turn ended while a request of its own is still open.
    state.at.clear();
    state.questions.clear_run(run_id).await;
    // The listing, and the state the turn left behind: the project it belongs to
    // travels with both, so a window that switched projects mid-turn can tell
    // the card is not its own and an undo can check nothing came after it.
    let (baseline, after, changes) = match baseline {
        Some((snapshots, base)) => {
            let listed = tokio::task::spawn_blocking({
                let base = base.clone();
                let snapshots = snapshots.clone();
                move || snapshots.changes_since(&base).ok()
            })
            .await
            .ok()
            .flatten();
            let after = tokio::task::spawn_blocking(move || snapshots.mark_named("turn").ok())
                .await
                .ok()
                .flatten();
            (Some(base), after, listed)
        }
        None => (None, None, None),
    };
    let _ = state.events.emit(
        "agent-end",
        json!({
            "runId": run_id,
            "sessionId": session_id,
            "project": cwd.to_string_lossy(),
            "baseline": baseline,
            "after": after,
            "changes": changes,
        }),
    );
    notify_finished(&cwd, session_id.as_deref(), stopped.is_cancelled());
    Ok(())
}

/// The state a run starts from: the project's work tree as it stands, recorded
/// in the shadow snapshot repo `/undo` uses, so a front-end can list the files
/// the run changed — including ones no tool call named, like a formatter's or a
/// shell command's — and put them back. `None` when the snapshot cannot be
/// taken, which is a turn without a change card rather than a failed turn.
async fn mark_baseline(cwd: &Path) -> Option<(Snapshots, String)> {
    let cwd = cwd.to_path_buf();
    tokio::task::spawn_blocking(move || Snapshots::baseline(&cwd))
        .await
        .ok()
        .flatten()
}

/// Puts the project back to the state a run started from — the inverse of the
/// change card the run's end emitted — discarding what the run wrote. `after` is
/// the state that turn left behind (the `agent-end` payload's own revision): the
/// work tree still has to hold it, or the restore would also take a change made
/// after the turn — including one from a later turn whose own card is the one to
/// undo. An older card is refused with the reason rather than silently doing it.
pub async fn undo_turn(project: String, baseline: String, after: Option<String>) -> CmdResult<()> {
    let cwd = PathBuf::from(project);
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let snapshots = Snapshots::open(&cwd)?;
        // The restore itself, and the check an older card is refused by, are the
        // core's — a front-end that has no snapshot repo of its own (the CLI's
        // `changes undo`, which the VS Code extension runs) takes the same path.
        snapshots.restore_turn(&baseline, after.as_deref())
    })
    .await
    .map_err(err)?
    .map_err(err)
}

/// The two sides of one changed file at the baseline a card carries: what the run
/// found — read out of the project's shadow snapshot, since that state is nowhere
/// on disk — and what is on the disk now, as the aligned lines the review paints.
/// A card's rows carry the compact preview instead, so listing what a turn
/// touched never carries every file's whole diff; the review asks for the one file
/// it is showing.
pub async fn change_sides(project: String, baseline: String, path: String) -> CmdResult<Value> {
    let root = PathBuf::from(project);
    tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
        let snapshots = Snapshots::open(&root)?;
        read_sides(&snapshots, &root, &baseline, &path)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

pub async fn repository_changes(project: String) -> CmdResult<oxide_core::changes::TurnChanges> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || crate::repository::changes(&root))
        .await
        .map_err(err)?
        .map_err(err)
}

pub async fn repository_sides(project: String, path: String) -> CmdResult<Value> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
        let (old, new) = crate::repository::sides(&root, &path)?;
        let (Some(old), Some(new)) = (side_text(old), side_text(new)) else {
            return Ok(json!({ "binary": true, "omitted": false, "lines": [] }));
        };
        Ok(review_sides(&old, &new))
    })
    .await
    .map_err(err)?
    .map_err(err)
}

// ---------- shaping the change before a commit ----------

/// What the index holds for each file the working tree differs in, so the
/// review pane can offer the action that applies: a file with a working-tree
/// change can be staged, one with a staged change can have it taken back.
pub async fn repository_status(project: String) -> CmdResult<Vec<crate::staging::FileState>> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || crate::staging::states(&root))
        .await
        .map_err(err)?
        .map_err(err)
}

/// One staging action, named by the window. Each of these writes to the
/// repository, so each is a command of its own rather than a flag on a read.
pub async fn shape_change(
    project: String,
    path: Option<String>,
    hunk: Option<crate::staging::Hunk>,
    action: String,
    state: &DesktopState,
) -> CmdResult<()> {
    let root = project_dir(&project)?;
    // One file or hunk at a time is cheap; staging everything walks the tree, and
    // none of it belongs on a worker the window's other calls share.
    tokio::task::spawn_blocking(move || -> anyhow::Result<()> {
        let path = path.as_deref();
        match (action.as_str(), path, hunk.as_ref()) {
            ("stage", Some(path), _) => crate::staging::stage(&root, path),
            ("unstage", Some(path), _) => crate::staging::unstage(&root, path),
            ("revert", Some(path), _) => crate::staging::revert(&root, path),
            ("stage-hunk", Some(path), Some(hunk)) => crate::staging::stage_hunk(&root, path, hunk),
            ("unstage-hunk", Some(path), Some(hunk)) => {
                crate::staging::unstage_hunk(&root, path, hunk)
            }
            ("revert-hunk", Some(path), Some(hunk)) => {
                crate::staging::revert_hunk(&root, path, hunk)
            }
            ("stage-all", None, _) => crate::staging::stage_all(&root),
            ("unstage-all", None, _) => crate::staging::unstage_all(&root),
            ("revert-all", None, _) => crate::staging::revert_all(&root),
            ("stage", None, _) | ("unstage", None, _) | ("revert", None, _) => {
                Err(anyhow::anyhow!("`{action}` names no file to act on"))
            }
            (other, _, _) => Err(anyhow::anyhow!("`{other}` is not a staging action")),
        }
    })
    .await
    .map_err(err)?
    .map_err(err)?;
    // The pane paints what git now holds rather than what it hoped to do.
    let _ = state;
    Ok(())
}

// ---------- a file the conversation produced ----------

/// Reads one file of the project for the viewer: an image as a data URL the page
/// can paint, anything else as text it can draw or show as source.
pub async fn file_view(project: String, path: String) -> CmdResult<crate::preview::FileView> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || crate::preview::read(&root, &path))
        .await
        .map_err(err)?
        .map_err(err)
}

// ---------- the project editor ----------

/// Opens one UTF-8 file in the right-hand editor.
pub async fn editor_open(project: String, path: String) -> CmdResult<editor::EditorFile> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || editor::read(&root, &path))
        .await
        .map_err(err)?
        .map_err(err)
}

/// Saves the editor's text after checking that the file still holds the bytes
/// the editor opened, so an agent turn cannot be silently overwritten.
pub async fn editor_save(
    project: String,
    path: String,
    text: String,
    digest: String,
    state: &DesktopState,
) -> CmdResult<editor::SavedFile> {
    let root = project_dir(&project)?;
    let saved = tokio::task::spawn_blocking(move || editor::save(&root, &path, &text, &digest))
        .await
        .map_err(err)?
        .map_err(err)?;
    state.at.clear();
    Ok(saved)
}

/// The project's editable file names, from the same ignored-respecting walk the
/// composer uses for `@path`.
pub fn editor_files(project: String, state: &DesktopState) -> CmdResult<Vec<String>> {
    let root = project_dir(&project)?;
    Ok(state
        .at
        .paths(&root)
        .iter()
        .filter(|path| !path.ends_with('/'))
        .take(20_000)
        .cloned()
        .collect())
}

// ---------- the next message, and side chats ----------

/// Asks the configured model for the message the reader is likely to send next.
/// A suggestion is an offer: a provider that is not configured, or an answer that
/// says nothing, comes back as no suggestion rather than as a failed run.
pub async fn predict(project: String, id: String) -> CmdResult<Value> {
    let root = project_dir(&project)?;
    let config = crate::manager::load_project_config(&root).map_err(err)?;
    let log = SessionLog::open_ref(&root, &id).map_err(err)?;
    let messages = log.messages().map_err(err)?;
    let suggestion = oxide_core::predict::suggest(&config, &messages)
        .await
        .map_err(err)?;
    Ok(json!({ "suggestion": suggestion }))
}

/// Starts a side chat: the conversation so far in a thread of its own, so what is
/// asked beside a thread does not join it. The new thread is named, since a side
/// chat is one the reader will look for again.
pub async fn fork_session(project: String, id: String, name: Option<String>) -> CmdResult<Value> {
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || -> anyhow::Result<Value> {
        let log = SessionLog::open_ref(&root, &id)?;
        let messages = log.messages()?;
        let fork = SessionLog::fork(&root, &messages)?;
        let summary = fork.summary()?;
        if let Some(name) = name.filter(|name| !name.trim().is_empty()) {
            SessionLog::rename(&root, &summary.id, &name)?;
        }
        Ok(json!(summary))
    })
    .await
    .map_err(err)?
    .map_err(err)
}

// ---------- memories ----------

/// What the agent has been told to remember for this project and for this reader:
/// the entries the memories tool wrote, newest first, so a settings section can
/// show them and take one back.
pub async fn memories(project: Option<String>) -> CmdResult<Vec<oxide_core::memory::MemoryEntry>> {
    let cwd = oxide_core::memory::MemoryStore::load(&language_cwd(project));
    Ok(cwd.list(oxide_core::memory::QueryScope::All, 200))
}

/// Forgets one entry. A memory is the reader's, so this is the one thing a
/// settings section may do to it.
pub async fn forget_memory(id: String, project: Option<String>) -> CmdResult<bool> {
    let store = oxide_core::memory::MemoryStore::load(&language_cwd(project));
    store.forget(&id).map_err(err)
}

// ---------- the repository's pull requests ----------

/// The repository's requests, as the forge lists them. The CLI is shelled out to,
/// so the call comes off the worker the window's other commands share.
pub async fn pull_requests(
    project: String,
    state: &DesktopState,
) -> CmdResult<Vec<crate::review::PullRequest>> {
    let _ = state;
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || crate::review::list(&root, 20))
        .await
        .map_err(err)?
        .map_err(err)
}

/// One request with what a reviewer reads: its body, its checks, its comments and
/// the files it touches.
pub async fn pull_request(
    project: String,
    number: u64,
    state: &DesktopState,
) -> CmdResult<crate::review::PullDetail> {
    let _ = state;
    let root = project_dir(&project)?;
    tokio::task::spawn_blocking(move || crate::review::view(&root, number))
        .await
        .map_err(err)?
        .map_err(err)
}

// ---------- the terminal ----------

/// Starts a shell in the thread's folder and hands the window the id it writes
/// to. Output arrives on `terminal-output` from then on.
pub async fn terminal_open(
    project: String,
    cols: u16,
    rows: u16,
    state: &DesktopState,
) -> CmdResult<Value> {
    let cwd = project_dir(&project)?;
    let shell = crate::terminal::default_shell();
    let shell_name = Path::new(&shell)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&shell)
        .to_string();
    let id = state
        .next_terminal
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let (terminal, reader) = crate::terminal::Terminal::open(&cwd, cols, rows).map_err(err)?;
    let cwd = terminal.cwd.clone();
    state.terminals.lock().await.insert(id, terminal);
    pump_terminal(id, reader, state.events.clone());
    Ok(json!({ "id": id, "cwd": cwd, "shell": shell_name }))
}

/// Reads the shell's output on a thread of its own and announces it, so a
/// command that never returns does not hold a worker the window's calls share.
fn pump_terminal(id: u64, mut reader: Box<dyn std::io::Read + Send>, events: EventSink) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        // A read can end in the middle of a character, so the tail waits for the
        // bytes that complete it rather than being painted as a replacement.
        let mut carry: Vec<u8> = Vec::new();
        loop {
            let count = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(count) => count,
                Err(_) => break,
            };
            carry.extend_from_slice(&buf[..count]);
            let text = match std::str::from_utf8(&carry) {
                Ok(text) => {
                    let out = text.to_string();
                    carry.clear();
                    out
                }
                Err(error) => {
                    let at = error.valid_up_to();
                    if at == 0 {
                        // Nothing decodable yet: either a character still
                        // arriving, or a byte no character contains.
                        if carry.len() < 4 && error.error_len().is_none() {
                            continue;
                        }
                        carry.drain(..1);
                        "\u{fffd}".to_string()
                    } else {
                        let done = String::from_utf8_lossy(&carry[..at]).into_owned();
                        carry.drain(..at);
                        done
                    }
                }
            };
            if text.is_empty() {
                continue;
            }
            if events
                .emit("terminal-output", json!({ "terminal": id, "data": text }))
                .is_err()
            {
                break;
            }
        }
        let _ = events.emit("terminal-exit", json!({ "terminal": id }));
    });
}

pub async fn terminal_write(id: u64, data: String, state: &DesktopState) -> CmdResult<()> {
    let mut terminals = state.terminals.lock().await;
    let terminal = terminals
        .get_mut(&id)
        .ok_or_else(|| format!("no terminal `{id}`"))?;
    terminal.write(data.as_bytes()).map_err(err)
}

pub async fn terminal_resize(id: u64, cols: u16, rows: u16, state: &DesktopState) -> CmdResult<()> {
    let mut terminals = state.terminals.lock().await;
    let terminal = terminals
        .get_mut(&id)
        .ok_or_else(|| format!("no terminal `{id}`"))?;
    terminal.resize(cols, rows).map_err(err)
}

/// Ends a terminal and the shell with it. A window that has already closed the
/// panel asks again — a terminal that is not there was closed once already.
pub async fn terminal_close(id: u64, state: &DesktopState) -> CmdResult<()> {
    if let Some(mut terminal) = state.terminals.lock().await.remove(&id) {
        terminal.close();
    }
    Ok(())
}

/// Both sides of one file: what the baseline recorded, read out of the snapshot
/// repo, and what is on the disk now. A side that is not there — a file the run
/// added or deleted — reads as empty; a side that is not text makes the whole
/// file binary, which is the one answer that cannot be painted line by line. A
/// side that could not be read at all is an error rather than an empty one, so a
/// baseline the snapshot no longer holds is reported instead of the review
/// painting an unchanged file.
fn read_sides(
    snapshots: &Snapshots,
    work_tree: &Path,
    baseline: &str,
    path: &str,
) -> anyhow::Result<Value> {
    let old = snapshots
        .content_at_opt(baseline, path)
        .with_context(|| format!("reading {path} as the baseline recorded it"))?;
    let new = match std::fs::read(work_tree.join(path)) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err).with_context(|| format!("reading {path}")),
    };
    let (Some(old), Some(new)) = (side_text(old), side_text(new)) else {
        return Ok(json!({ "binary": true, "omitted": false, "lines": [] }));
    };
    Ok(review_sides(&old, &new))
}

/// One side as text, or `None` for one that cannot be painted line by line:
/// bytes that are not UTF-8, or that hold a NUL — the same reading
/// [`changes::file_change`](oxide_core::changes::file_change) takes, so a file a
/// card's row calls binary is not diffed here as text. An absent side (`None`) is
/// empty text, so an added file reads as all additions and a deleted one as all
/// removals.
fn side_text(side: Option<Vec<u8>>) -> Option<String> {
    let bytes = match side {
        None => return Some(String::new()),
        Some(bytes) => bytes,
    };
    if oxide_core::changes::is_binary(&bytes) {
        return None;
    }
    String::from_utf8(bytes).ok()
}

/// The shape the window paints a review's diff from: one entry per aligned line,
/// each naming the number it holds on each side (the side it is missing from
/// carries none), or why there is nothing to paint.
fn review_sides(old: &str, new: &str) -> Value {
    json!({
        "binary": false,
        "omitted": false,
        "lines": oxide_core::diff::review_lines(old, new)
            .iter()
            .map(|line| json!({
                "kind": match line.kind {
                    LineKind::Context => "context",
                    LineKind::Add => "add",
                    LineKind::Remove => "remove",
                },
                "old": line.old,
                "new": line.new,
                "text": line.text,
            }))
            .collect::<Vec<_>>(),
    })
}

/// Interrupts startup, model streams and tool waits. A stuck task is aborted
/// after a grace period; its entry stays registered until cleanup finishes.
pub async fn cancel_run(run_id: u64, state: &DesktopState) -> CmdResult<()> {
    let runs = state.runs.clone();
    if let Some(run) = runs.lock().await.get(&run_id) {
        run.cancel.cancel();
        if let Some(abort) = run.abort.clone() {
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                abort.abort();
            });
        }
    }
    Ok(())
}

/// Queues a message into a running turn: interleaved guidance, or a follow-up
/// for after the current turn finishes.
///
/// A run is steerable from the moment it is reserved, not only once its agent
/// exists: the queue is the one the runner is handed when it starts, so a
/// message typed while a cold start is still loading servers waits there for
/// the first step rather than being turned away. Only a run that has been
/// cancelled — or one this window no longer has — answers `false`, which is what
/// a front-end reads as "the response finished".
pub async fn steer_run(
    run_id: u64,
    message: String,
    follow_up: Option<bool>,
    attachments: Option<Vec<AttachmentInput>>,
    state: &DesktopState,
) -> CmdResult<bool> {
    let (queue, cwd) = {
        let runs = state.runs.lock().await;
        let Some(run) = runs.get(&run_id) else {
            return Ok(false);
        };
        if run.cancel.is_cancelled() {
            return Ok(false);
        }
        let queue = if follow_up.unwrap_or(false) {
            run.follow_ups.clone()
        } else {
            run.steering.clone()
        };
        (queue, run.cwd.clone())
    };
    let parts = attachment_parts(attachments, &message, &cwd)?;
    Ok(queue.push(if parts.is_empty() {
        Message::user(message)
    } else {
        Message::user_parts(message, parts)
    }))
}

/// Answers the composer's `@path` completion: the project's own files and
/// folders for the reference at the caret. `text` and `caret` are the message
/// box's value and caret as the webview counts them, and the returned range is
/// in those same indices, so the view only ever splices a row in.
///
/// An empty answer (`rows` with nothing in it) means there is no reference under
/// the caret, which is how the composer closes its list.
pub async fn at_suggestions(
    project: String,
    text: String,
    caret: usize,
    state: &DesktopState,
) -> CmdResult<AtAnswer> {
    let cwd = project_dir(&project)?;
    Ok(crate::at::suggestions(&cwd, &state.at, &text, caret))
}

/// Answers a pending `approval-request`.
pub async fn resolve_approval(id: u64, decision: String, state: &DesktopState) -> CmdResult<()> {
    let approvals = state.approvals.clone();
    approvals.resolve(id, &decision).await;
    Ok(())
}

/// Answers a pending `question-request`. An empty `answers` list is a dismissed
/// dialog, which the agent reports to the model as unanswered.
pub async fn resolve_question(
    id: u64,
    answers: Vec<oxide_core::ask::Answer>,
    state: &DesktopState,
) -> CmdResult<()> {
    let questions = state.questions.clone();
    questions.resolve(id, answers).await;
    Ok(())
}

/// Tools that will be auto-approved for a project without prompting again.
pub async fn list_approvals(project: String, state: &DesktopState) -> CmdResult<Vec<String>> {
    let approvals = state.approvals.clone();
    Ok(approvals.list(Path::new(&project)).await)
}

/// Forgets the saved approval rules for a project.
pub async fn clear_approvals(project: String, state: &DesktopState) -> CmdResult<()> {
    let approvals = state.approvals.clone();
    approvals.clear(Path::new(&project)).await
}

// ---------- models ----------

/// Model catalogs for every logged-in provider, plus the active selection.
/// Providers are fetched concurrently and time-capped by the shared core helper.
pub async fn list_models(
    project: String,
    refresh: bool,
    cached: bool,
    state: &DesktopState,
) -> CmdResult<Value> {
    let config = {
        let manager = state.manager.lock().await;
        manager.config_for(&PathBuf::from(&project)).map_err(err)?
    };
    let active = auth::canonical_provider(&config.provider);
    let providers = oxide_core::config::provider_configs(&config);
    if providers.is_empty() {
        return Err("no provider connected — use Connect to add an API key".to_string());
    }
    let catalogs = if cached {
        providers
            .into_iter()
            .map(|(provider, config)| {
                let current = config.model.clone();
                let models = oxide_core::llm::LlmClient::new(config).remembered_models();
                oxide_core::config::ProviderCatalog {
                    provider,
                    current,
                    models,
                    error: None,
                }
            })
            .collect()
    } else {
        oxide_core::config::provider_catalogs(providers, refresh).await
    };
    let result: Vec<Value> = catalogs
        .into_iter()
        .map(|catalog| {
            json!({
                "active": catalog.provider == active,
                "provider": catalog.provider,
                "current": catalog.current,
                "models": catalog.models,
                "error": catalog.error,
            })
        })
        .collect();
    Ok(json!({ "active": active, "current": config.model, "providers": result }))
}

/// Switches the active model (and provider, if needed) in `config.json`.
pub async fn set_model(provider: String, model: String) -> CmdResult<()> {
    let mut config = Config::load(Path::new("."), None, None, None, None).map_err(err)?;
    let name = auth::canonical_provider(&provider);
    if name != auth::canonical_provider(&config.provider) {
        let key = AuthStore::load()
            .ok()
            .and_then(|store| store.key(&name).map(str::to_string))
            .unwrap_or_default();
        config.apply_provider(&name, &key);
    }
    config.apply_login_options(&model, "", "");
    config
        .persist_selection_at(&Config::config_path())
        .map_err(err)?;
    Ok(())
}

pub async fn set_reasoning(reasoning: String) -> CmdResult<()> {
    let level = Reasoning::parse(&reasoning)
        .ok_or_else(|| format!("unknown reasoning level `{reasoning}`"))?;
    Config::set_reasoning_at(&Config::config_path(), level).map_err(err)
}

// ---------- themes ----------

/// Theme names available for a project, plus the selected one from `config.json`.
pub async fn list_themes(project: String) -> CmdResult<Value> {
    Ok(json!({
        "current": current_theme_name(),
        "names": theme_view::names(Path::new(&project)),
    }))
}

/// Resolves a theme to CSS-ready colors (the same files the CLI reads).
pub async fn theme_colors(project: String, name: String) -> CmdResult<Value> {
    let theme = theme_view::load(Path::new(&project), &name);
    Ok(json!({ "name": theme.name, "colors": theme.colors }))
}

/// Persists a theme choice and returns its colors.
pub async fn set_theme(project: String, name: String) -> CmdResult<Value> {
    Config::set_theme_at(&Config::config_path(), &name).map_err(err)?;
    let theme = theme_view::load(Path::new(&project), &name);
    Ok(json!({ "name": theme.name, "colors": theme.colors }))
}

// ---------- updates ----------

/// Checks Oxide Desktop's own release train (`desktop-v*`). The rules that
/// resolve a release — which tag belongs to the app, which artifact this
/// platform installs, whether it is newer — are `oxide_core::updates`, shared
/// with the terminal's `oxide update` and the VS Code panel.
pub async fn check_updates(current: String) -> CmdResult<Value> {
    let check = update::check_component(Component::Desktop, &current)
        .await
        .map_err(err)?;
    serde_json::to_value(check).map_err(err)
}

/// Installs the newest release of the app from its own train: the artifact this
/// platform installs is downloaded, verified against the digest its release
/// published, and put in this installation's place, so the window offers the
/// update the app itself would run.
///
/// The install reports itself as it goes, the same events the launch's own
/// install emits, because the window paints one progress bar for whichever of
/// them is running — and a reader who put the dialog away is still waiting on
/// the answer below. A cancel the window asked for is an answer of its own
/// rather than a failure: nothing went wrong, and the release is where it was.
///
/// `token` is the install's own name, which the window mints so that a cancel it
/// asks for before this task has been polled still addresses this install — and
/// every event carries it back, so the window can cancel an install it did not
/// start by the same name.
pub async fn install_update(
    state: &DesktopState,
    current: String,
    token: Option<String>,
) -> CmdResult<Value> {
    let token = token.unwrap_or_else(update::new_token);
    let named = token.clone();
    let answer = update::install_component_reporting(
        Component::Desktop,
        &current,
        &token,
        move |progress| {
            state.announce_launch_update(
                "update-progress",
                json!({
                    "stage": progress.stage,
                    "version": progress.version,
                    "received": progress.received,
                    "total": progress.total,
                    "token": named,
                }),
            );
        },
    )
    .await;
    match answer {
        Ok(answer) => {
            state.announce_launch_update("update-ready", answer.clone());
            Ok(answer)
        }
        // The dialog the reader cancelled in is already gone, so this is not
        // news to the window that asked — but it is what the install last said,
        // and a window that starts listening afterwards would otherwise read a
        // download that stopped as one still going.
        Err(error) if update::was_cancelled(&error) => {
            state.announce_launch_update("update-failed", json!({ "cancelled": true }));
            Ok(json!({ "ok": false, "cancelled": true }))
        }
        Err(error) => Err(error.to_string()),
    }
}

/// Downloads the newest release's artifact into the reader's Downloads folder,
/// for a copy the app cannot replace in place: a distribution's package, a
/// checkout's build, or an installation an administrator owns. The window calls
/// this from the dialog's Download button, so such a copy still has a way to
/// reach the newest release without leaving the app.
///
/// The progress is reported the way an install reports it — the window paints
/// one download bar for both — but it is not remembered as the launch's own
/// install: nothing is put in place here, so there is no restart for a window
/// that starts later to be offered.
pub async fn download_update(
    state: &DesktopState,
    current: String,
    token: Option<String>,
) -> CmdResult<Value> {
    let token = token.unwrap_or_else(update::new_token);
    let named = token.clone();
    let answer = update::download_component_reporting(
        Component::Desktop,
        &current,
        &token,
        move |progress| {
            let _ = state.events.emit(
                "update-progress",
                json!({
                    "stage": progress.stage,
                    "version": progress.version,
                    "received": progress.received,
                    "total": progress.total,
                    "token": named,
                }),
            );
        },
    )
    .await;
    match answer {
        Ok(answer) => Ok(answer),
        Err(error) if update::was_cancelled(&error) => {
            let _ = state
                .events
                .emit("update-failed", json!({ "cancelled": true }));
            Ok(json!({ "ok": false, "cancelled": true }))
        }
        Err(error) => Err(error.to_string()),
    }
}

/// Stops the install running under `token`, which is what the dialog's Cancel
/// asks for: the download stops where it is, nothing is put in place, and the
/// release is offered again by the next check. The token is the install's own,
/// so a cancel cannot reach an install the reader was not watching — and one
/// asked for before the install had started is still that install's.
pub fn cancel_update(token: String) -> CmdResult<Value> {
    update::cancel(&token);
    Ok(json!({}))
}

/// The update a launch installs on its own, the way a desktop app that keeps
/// itself current does. The caller names the build it is running. A release this
/// copy cannot replace in place is left to the dialog.
///
/// The newest release of this app's own train is looked up in the background —
/// through the answer the shared store remembered, so a launch costs at most one
/// request every six hours, and only where `checkForUpdates` allows it — and when
/// it is newer than this build and this copy is one the app replaces in place, it
/// is downloaded, verified and put there without being asked. The window hears
/// every step rather than asking, so what has landed is the restart the dialog
/// offers rather than a promise the app cannot keep: the process running is still
/// the build that started, whatever is on disk.
///
/// A copy the app does not replace in place — a Windows setup, a distribution's
/// package, a checkout's build — is left to the dialog's own check, since only
/// the reader can decide to install one of those.
pub async fn auto_update(state: Arc<DesktopState>, current: String) {
    if !update_notice::enabled_in(None) {
        return;
    }
    // A launch is not the place to report a check that could not be made — the
    // window's own Check for Updates… is — so a lookup that fails is left to the
    // next launch and to that button.
    let Ok(notice) = update_notice::latest_notice(Component::Desktop).await else {
        return;
    };
    let installation = update::installation();
    if !update::launch_installs(&notice, &current, &installation) {
        return;
    }
    // A release the app is about to put in place is one the reader is told
    // about: the dialog opens on what is running, and its first step is either
    // the release with its notes or — while the install below is already
    // working — the download it is watching.
    state.announce_launch_update(
        "update-available",
        json!({ "version": notice.version, "tag": notice.tag, "url": notice.url }),
    );
    // The token is this install's own name, and it goes out with every stage so
    // the window can stop an install nobody in the window asked for.
    let token = update::new_token();
    let steps = state.clone();
    let named = token.clone();
    let answer = update::install_component_reporting(
        Component::Desktop,
        &current,
        &token,
        move |progress| {
            steps.announce_launch_update(
                "update-progress",
                json!({
                    "stage": progress.stage,
                    "version": progress.version,
                    "received": progress.received,
                    "total": progress.total,
                    "token": named,
                }),
            );
        },
    )
    .await;
    match answer {
        Ok(answer) => state.announce_launch_update("update-ready", answer),
        // A cancel is the reader's own doing, and the dialog it came from has
        // already closed — but what the install last said has to be the cancel,
        // since a window that starts listening later would otherwise read a
        // download that stopped as one still going.
        Err(error) if update::was_cancelled(&error) => {
            state.announce_launch_update("update-failed", json!({ "cancelled": true }))
        }
        Err(error) => {
            state.announce_launch_update("update-failed", json!({ "message": error.to_string() }))
        }
    }
}

/// Starts the background look for the model catalogs a launch makes when the
/// lookups are on: every provider this machine holds a credential for, so a
/// model gets the window its provider published rather than the built-in
/// table's conservative one. A window that is already open is told when the
/// answer changed, since the model chip it draws carries that window and a
/// reader keeps the app open for hours over one folder.
pub async fn auto_catalog(state: Arc<DesktopState>) {
    let providers = catalog::launch_providers(&active_provider());
    if catalog::refresh_launch(&providers, None).await.is_some() {
        let _ = state.events.emit("model-catalog", json!({}));
    }
}

/// What the install this process is running has said so far, for a window that
/// started listening after it began: the newest event it would have heard, or
/// nothing when no install has run at all.
pub fn launch_update(state: &DesktopState) -> CmdResult<Option<Value>> {
    let slot = state
        .launch_update
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Ok(slot
        .as_ref()
        .map(|heard| json!({ "event": heard.event, "payload": heard.payload })))
}

/// Restarts the app, which is what runs a release an install has put in place:
/// the process running is still the build that started, so only a new one is the
/// new version.
///
/// A turn is work this process owns — its tools write files and its stream is
/// read here — so a restart is refused while one runs, the way the window refuses
/// to replace the thread on screen mid-turn. What the window is asked for is the
/// restart itself (the `restart` event), because a process cannot replace the
/// app it was started from: the window's own process is the one that comes back.
pub async fn restart_app(host: &Host, state: &DesktopState) -> CmdResult<()> {
    if !state.runs.lock().await.is_empty() {
        return Err("A turn is running; stop it before restarting Oxide.".to_string());
    }
    host.emit("restart", json!({}))?;
    Ok(())
}

/// Creates a new project with the given name and adds it to the registry.
/// Optionally accepts source folders to add.
pub async fn create_project(
    name: String,
    folders: Option<Vec<String>>,
    state: &DesktopState,
) -> CmdResult<AddProjectResult> {
    if name.trim().is_empty() {
        return Err("Project name cannot be empty".to_string());
    }

    let mut manager = state.manager.lock().await;
    let mut project_added = None;

    // Add each source folder as a project. The dialog's name labels the first
    // folder; any extra folders keep their own basename so one name is never
    // applied to unrelated folders.
    if let Some(folder_list) = folders {
        let mut first = true;
        for folder in folder_list {
            if !folder.is_empty() {
                let custom = if first { Some(name.as_str()) } else { None };
                first = false;
                match manager.add_project_with_name(&expand_project_path(&folder), custom) {
                    Ok(project) => {
                        if project_added.is_none() {
                            project_added = Some(project.id);
                        }
                    }
                    Err(e) => return Err(format!("Failed to add folder {}: {}", folder, e)),
                }
            }
        }
    }

    // If no folders were provided or all failed, create an empty project entry
    let projects = manager.overview().map_err(err)?;
    let added = project_added.unwrap_or(name);

    Ok(AddProjectResult { projects, added })
}

fn current_theme_name() -> String {
    std::fs::read_to_string(Config::config_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| {
            value
                .get("theme")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "dark".to_string())
}

/// The provider this launch runs on, by the same precedence `Config::load`
/// applies: `OXIDE_PROVIDER` when it names one, else the one `config.json`
/// selects. A launch's catalog look covers it as well as every stored
/// credential, since the two providers that sign with a credential the machine
/// already holds — Bedrock and Vertex — hold no key here and are the ones a
/// catalog answers for most usefully.
fn active_provider() -> String {
    if let Some(provider) = std::env::var("OXIDE_PROVIDER")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        return provider;
    }
    std::fs::read_to_string(Config::config_path())
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| {
            value
                .get("provider")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| "openai".to_string())
}

fn arg<T: DeserializeOwned>(args: &Value, name: &str) -> CmdResult<T> {
    let value = args
        .get(name)
        .cloned()
        .ok_or_else(|| format!("missing `{name}`"))?;
    serde_json::from_value(value).map_err(|error| format!("invalid `{name}`: {error}"))
}

fn optional_arg<T: DeserializeOwned>(args: &Value, name: &str) -> CmdResult<Option<T>> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => serde_json::from_value(value.clone())
            .map(Some)
            .map_err(|error| format!("invalid `{name}`: {error}")),
    }
}

fn command_value<T: Serialize>(result: CmdResult<T>) -> CmdResult<Value> {
    result.and_then(|value| serde_json::to_value(value).map_err(err))
}

#[cfg(any(target_os = "macos", test))]
fn skydive_candidates(home: Option<PathBuf>) -> impl Iterator<Item = PathBuf> {
    std::iter::once(PathBuf::from("/Applications"))
        .chain(home.map(|h| h.join("Applications")))
        .flat_map(|root| {
            ["ChatGPT.app", "Codex.app"]
                .into_iter()
                .map(move |host| root.join(host))
        })
}

#[cfg(target_os = "macos")]
async fn open_skydive() -> CmdResult<Value> {
    let mut found = false;
    for app in skydive_candidates(dirs::home_dir())
        .filter(|app| app.join("Contents/Resources/Skydive.app").is_dir())
    {
        found = true;
        // A user-writable Applications folder can contain a lookalike bundle.
        let verified = tokio::process::Command::new("/usr/bin/codesign")
            .args(["--verify", r#"-R=anchor apple generic and identifier "com.openai.codex" and certificate leaf[subject.OU] = "2DC432GLL2""#])
            .arg(&app)
            .output()
            .await
            .map_err(err)?;
        if !verified.status.success() {
            continue;
        }
        // The nested app exits on a direct launch. Let the host start its companion.
        let output = tokio::process::Command::new("/usr/bin/open")
            .arg("-a")
            .arg(app)
            .arg("codex://skydive")
            .output()
            .await
            .map_err(err)?;
        if output.status.success() {
            // Launch Services acknowledges the URL even when the host ignores it.
            for delay in [700, 800, 1500, 2000, 3000] {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                let status = tokio::process::Command::new("/usr/bin/lsappinfo")
                    .args(["find", "bundleID=com.openai.sky.dive"])
                    .output()
                    .await
                    .map_err(err)?;
                if status.status.success() && status.stdout.starts_with(b"ASN:") {
                    return Ok(Value::Null);
                }
            }
            return Err("Couldn’t confirm Skydive started. Select Skydive in the ChatGPT sidebar to check availability and finish setup.".into());
        }
        return Err(format!(
            "Could not open Skydive: {}",
            String::from_utf8_lossy(&output.stderr)
        ));
    }
    Err(if found {
        "Could not verify the signature of the app hosting Skydive. Update ChatGPT and try again."
    } else {
        "Skydive is unavailable. Install or update ChatGPT in Applications, then select Skydive in its sidebar to finish setup."
    }.into())
}

/// Dispatches the stable command contract used by the window. The window's own
/// calls — `pick_folder` and `open_url` — never arrive here, since the operating
/// system is what carries them out; the launch behind `restart_app` is announced
/// from the arm that can tell whether the app is in a state to make it; and every
/// command that touches Oxide state is here.
pub async fn dispatch(
    state: Arc<DesktopState>,
    host: &Host,
    command: &str,
    args: Value,
) -> CmdResult<Value> {
    match command {
        // This launcher accepts no path or conversation data from the page.
        #[cfg(target_os = "macos")]
        "open_skydive" => open_skydive().await,
        "list_projects" => command_value(list_projects(&state).await),
        "add_project" => command_value(add_project(arg(&args, "path")?, &state).await),
        "create_project" => command_value(
            create_project(arg(&args, "name")?, optional_arg(&args, "folders")?, &state).await,
        ),
        "remove_project" => command_value(remove_project(arg(&args, "id")?, &state).await),
        "update_project" => {
            command_value(update_project(arg(&args, "id")?, arg(&args, "name")?, &state).await)
        }
        "set_project_pinned" => command_value(
            set_project_pinned(arg(&args, "id")?, arg(&args, "pinned")?, &state).await,
        ),
        "reorder_projects" => command_value(reorder_projects(arg(&args, "ids")?, &state).await),
        "list_sessions" => command_value(list_sessions(arg(&args, "project")?, &state).await),
        "all_sessions" => command_value(all_sessions(&state).await),
        "archived_sessions" => command_value(archived_sessions(&state).await),
        "search_sessions" => command_value(search_sessions(arg(&args, "query")?, &state).await),
        "set_session_pinned" => command_value(
            set_session_pinned(arg(&args, "id")?, arg(&args, "pinned")?, &state).await,
        ),
        "archive_session" => command_value(archive_session(arg(&args, "id")?, &state).await),
        "unarchive_session" => {
            command_value(unarchive_session(arg(&args, "id")?, arg(&args, "pinned")?, &state).await)
        }
        "project_info" => command_value(
            project_info(arg(&args, "project")?, optional_arg(&args, "profile")?).await,
        ),
        "git_info" => command_value(git_info(arg(&args, "project")?)),
        "worktrees" => command_value(worktrees(arg(&args, "project")?)),
        "create_worktree" => command_value(
            create_worktree(
                arg(&args, "project")?,
                optional_arg(&args, "name")?,
                optional_arg(&args, "base")?,
                optional_arg(&args, "detached")?.unwrap_or(true),
                optional_arg(&args, "copyChanges")?.unwrap_or(false),
                optional_arg(&args, "source")?,
            )
            .await,
        ),
        "remove_worktree" => {
            command_value(remove_worktree(arg(&args, "project")?, arg(&args, "name")?).await)
        }
        "create_worktree_branch" => command_value(
            create_worktree_branch(
                arg(&args, "project")?,
                arg(&args, "name")?,
                arg(&args, "branch")?,
            )
            .await,
        ),
        "handoff_session" => command_value(
            handoff_session(
                arg(&args, "project")?,
                arg(&args, "source")?,
                arg(&args, "id")?,
                arg(&args, "toWorktree")?,
                &state,
            )
            .await,
        ),
        "reasoning_levels" => command_value(
            reasoning_levels(arg(&args, "project")?, optional_arg(&args, "profile")?).await,
        ),
        "set_project_trust" => command_value(
            set_project_trust(arg(&args, "project")?, arg(&args, "trusted")?, &state).await,
        ),
        "plugin_catalog" => command_value(plugin_catalog().await),
        "change_plugin" => command_value(
            change_plugin(
                arg(&args, "action")?,
                arg(&args, "name")?,
                optional_arg(&args, "marketplace")?,
            )
            .await,
        ),
        "mcp_servers" => command_value(mcp_servers(arg(&args, "project")?).await),
        "set_mcp_server" => command_value(
            set_mcp_server(
                arg(&args, "project")?,
                arg(&args, "name")?,
                arg(&args, "enabled")?,
                optional_arg(&args, "scope")?,
                optional_arg(&args, "local")?.unwrap_or(false),
            )
            .await,
        ),
        "set_mcp_exposure" => command_value(
            set_mcp_exposure(
                arg(&args, "project")?,
                arg(&args, "name")?,
                arg(&args, "exposure")?,
                optional_arg(&args, "scope")?,
            )
            .await,
        ),
        "authorize_mcp_server" => command_value(
            authorize_mcp_server(
                arg(&args, "project")?,
                arg(&args, "name")?,
                arg(&args, "scope")?,
            )
            .await,
        ),
        "list_commands" => command_value(list_commands(arg(&args, "project")?).await),
        "read_clipboard" => command_value(read_clipboard()),
        "read_clipboard_text" => command_value(read_clipboard_text()),
        "write_clipboard" => command_value(write_clipboard(arg(&args, "text")?)),
        "at_suggestions" => command_value(
            at_suggestions(
                arg(&args, "project")?,
                arg(&args, "text")?,
                arg(&args, "caret")?,
                &state,
            )
            .await,
        ),
        "session_messages" => {
            command_value(session_messages(arg(&args, "project")?, arg(&args, "id")?).await)
        }
        "rename_session" => command_value(
            rename_session(
                arg(&args, "project")?,
                arg(&args, "id")?,
                arg(&args, "name")?,
            )
            .await,
        ),
        "thread_profile" => {
            command_value(thread_profile(arg(&args, "project")?, arg(&args, "id")?).await)
        }
        "set_thread_profile" => command_value(
            set_thread_profile(
                arg(&args, "project")?,
                arg(&args, "id")?,
                arg(&args, "profile")?,
            )
            .await,
        ),
        "list_work_items" => command_value(list_work_items(optional_arg(&args, "project")?)),
        "create_work_item" => command_value(create_work_item(
            arg(&args, "project")?,
            arg(&args, "title")?,
            optional_arg(&args, "brief")?,
            optional_arg(&args, "acceptance")?,
        )),
        "update_work_item" => command_value(update_work_item(
            arg(&args, "id")?,
            optional_arg(&args, "patch")?.unwrap_or_else(|| json!({})),
        )),
        "delete_work_item" => command_value(delete_work_item(arg(&args, "id")?)),
        "dispatch_work_item" => command_value(
            dispatch_work_item(arg(&args, "project")?, arg(&args, "id")?, state.clone()).await,
        ),
        "list_workers" => command_value(list_workers(arg(&args, "project")?)),
        "worker_messages" => command_value(worker_messages(
            arg(&args, "session")?,
            optional_arg(&args, "limit")?,
        )),
        "deliver_change" => command_value(
            deliver_change(
                arg(&args, "project")?,
                arg(&args, "title")?,
                optional_arg(&args, "body")?,
                optional_arg(&args, "branch")?,
                optional_arg(&args, "draft")?,
                optional_arg(&args, "workItem")?,
            )
            .await,
        ),
        "list_providers" => command_value(list_providers().await),
        "login" => command_value(
            login(
                arg(&args, "provider")?,
                optional_arg(&args, "key")?,
                optional_arg(&args, "model")?,
                optional_arg(&args, "baseUrl")?,
            )
            .await,
        ),
        "logout" => command_value(logout(arg(&args, "provider")?).await),
        "send_prompt" => command_value(
            send_prompt(
                state,
                arg(&args, "project")?,
                arg(&args, "prompt")?,
                optional_arg(&args, "session")?,
                optional_arg(&args, "profile")?,
                optional_arg(&args, "workItem")?,
                optional_arg(&args, "attachments")?,
                optional_arg(&args, "computerUse")?.unwrap_or(false),
            )
            .await,
        ),
        "cancel_run" => command_value(cancel_run(arg(&args, "runId")?, &state).await),
        "steer_run" => command_value(
            steer_run(
                arg(&args, "runId")?,
                arg(&args, "message")?,
                optional_arg(&args, "followUp")?,
                optional_arg(&args, "attachments")?,
                &state,
            )
            .await,
        ),
        "undo_turn" => command_value(
            undo_turn(
                arg(&args, "project")?,
                arg(&args, "baseline")?,
                optional_arg(&args, "after")?,
            )
            .await,
        ),
        "repository_changes" => command_value(repository_changes(arg(&args, "project")?).await),
        "repository_status" => command_value(repository_status(arg(&args, "project")?).await),
        "shape_change" => command_value(
            shape_change(
                arg(&args, "project")?,
                optional_arg(&args, "path")?,
                optional_arg(&args, "hunk")?,
                arg(&args, "action")?,
                &state,
            )
            .await,
        ),
        "file_view" => command_value(file_view(arg(&args, "project")?, arg(&args, "path")?).await),
        "editor_open" => {
            command_value(editor_open(arg(&args, "project")?, arg(&args, "path")?).await)
        }
        "editor_save" => command_value(
            editor_save(
                arg(&args, "project")?,
                arg(&args, "path")?,
                arg(&args, "text")?,
                arg(&args, "digest")?,
                &state,
            )
            .await,
        ),
        "editor_files" => command_value(editor_files(arg(&args, "project")?, &state)),
        "predict" => command_value(predict(arg(&args, "project")?, arg(&args, "id")?).await),
        "fork_session" => command_value(
            fork_session(
                arg(&args, "project")?,
                arg(&args, "id")?,
                optional_arg(&args, "name")?,
            )
            .await,
        ),
        "memories" => command_value(memories(optional_arg(&args, "project")?).await),
        "forget_memory" => {
            command_value(forget_memory(arg(&args, "id")?, optional_arg(&args, "project")?).await)
        }
        "pull_requests" => command_value(pull_requests(arg(&args, "project")?, &state).await),
        "review_inbox" => command_value(
            tokio::task::spawn_blocking(crate::review::inbox)
                .await
                .map_err(err),
        ),
        "review_pull" => {
            let url: String = arg(&args, "url")?;
            command_value(
                tokio::task::spawn_blocking(move || crate::review::view_url(&url))
                    .await
                    .map_err(err)?
                    .map_err(err),
            )
        }
        "review_diff" => {
            let url: String = arg(&args, "url")?;
            command_value(
                tokio::task::spawn_blocking(move || crate::review::diff_url(&url))
                    .await
                    .map_err(err)?
                    .map_err(err),
            )
        }
        "pull_request" => {
            command_value(pull_request(arg(&args, "project")?, arg(&args, "number")?, &state).await)
        }
        "terminal_open" => command_value(
            terminal_open(
                arg(&args, "project")?,
                optional_arg(&args, "cols")?.unwrap_or(100),
                optional_arg(&args, "rows")?.unwrap_or(24),
                &state,
            )
            .await,
        ),
        "terminal_write" => {
            command_value(terminal_write(arg(&args, "id")?, arg(&args, "data")?, &state).await)
        }
        "terminal_resize" => command_value(
            terminal_resize(
                arg(&args, "id")?,
                arg(&args, "cols")?,
                arg(&args, "rows")?,
                &state,
            )
            .await,
        ),
        "terminal_close" => command_value(terminal_close(arg(&args, "id")?, &state).await),
        "repository_sides" => {
            command_value(repository_sides(arg(&args, "project")?, arg(&args, "path")?).await)
        }
        "change_sides" => command_value(
            change_sides(
                arg(&args, "project")?,
                arg(&args, "baseline")?,
                arg(&args, "path")?,
            )
            .await,
        ),
        "resolve_approval" => command_value(
            resolve_approval(arg(&args, "id")?, arg(&args, "decision")?, &state).await,
        ),
        "resolve_question" => {
            command_value(resolve_question(arg(&args, "id")?, arg(&args, "answers")?, &state).await)
        }
        "list_approvals" => command_value(list_approvals(arg(&args, "project")?, &state).await),
        "clear_approvals" => command_value(clear_approvals(arg(&args, "project")?, &state).await),
        "list_models" => command_value(
            list_models(
                arg(&args, "project")?,
                args["refresh"].as_bool().unwrap_or(false),
                args["cached"].as_bool().unwrap_or(false),
                &state,
            )
            .await,
        ),
        "set_reasoning" => command_value(set_reasoning(arg(&args, "reasoning")?).await),
        "set_model" => {
            command_value(set_model(arg(&args, "provider")?, arg(&args, "model")?).await)
        }
        "list_themes" => command_value(list_themes(arg(&args, "project")?).await),
        "theme_colors" => {
            command_value(theme_colors(arg(&args, "project")?, arg(&args, "name")?).await)
        }
        "set_theme" => command_value(set_theme(arg(&args, "project")?, arg(&args, "name")?).await),
        "check_updates" => command_value(check_updates(arg(&args, "current")?).await),
        "install_update" => command_value(
            install_update(
                &state,
                arg(&args, "current")?,
                optional_arg(&args, "token")?,
            )
            .await,
        ),
        "download_update" => command_value(
            download_update(
                &state,
                arg(&args, "current")?,
                optional_arg(&args, "token")?,
            )
            .await,
        ),
        "cancel_update" => command_value(cancel_update(arg(&args, "token")?)),
        "launch_update" => command_value(launch_update(&state)),
        "restart_app" => command_value(restart_app(host, &state).await),
        // The language the window draws: the core resolves it from the shared
        // settings and hands over the strings, so the page keeps no catalog of
        // its own and a switch reaches the terminal and the panel too.
        "language" => command_value(Ok::<Value, String>(language(optional_arg(
            &args, "project",
        )?))),
        "read_prefs" => command_value(read_prefs()),
        "write_prefs" => command_value(write_prefs(arg(&args, "patch")?, &state)),
        "set_language" => command_value(set_language(
            optional_arg(&args, "project")?,
            arg(&args, "tag")?,
        )),
        _ => Err(format!("unknown desktop command `{command}`")),
    }
}

/// The folder a language read or write is resolved against: the one on screen
/// when the window sent it, else this process's own, so a window that has not
/// opened a folder yet still draws the language `settings.json` names.
fn language_cwd(project: Option<String>) -> PathBuf {
    project
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok())
        .unwrap_or_default()
}

/// The language the window draws and the strings it draws it with.
fn language(project: Option<String>) -> Value {
    oxide_core::i18n::describe(&language_cwd(project))
}

/// Switches the language every front-end reads, answering with the listing the
/// window then paints — so the page repaints from the core's own catalog rather
/// than from a choice it kept.
fn set_language(project: Option<String>, tag: String) -> CmdResult<Value> {
    let cwd = language_cwd(project);
    let choice = oxide_core::i18n::Language::parse(&tag).ok_or_else(|| {
        let options = oxide_core::i18n::Language::ALL
            .iter()
            .map(|language| language.tag())
            .collect::<Vec<_>>()
            .join(", ");
        format!("unknown language `{tag}`; use {options}")
    })?;
    oxide_core::i18n::save(choice).map_err(err)?;
    Ok(oxide_core::i18n::describe(&cwd))
}

/// The window's own preferences, in the shape the settings sheet paints. A file
/// that cannot be read is the window's defaults rather than a launch that fails:
/// the sheet's next save writes the file whole.
fn read_prefs() -> CmdResult<Value> {
    Ok(crate::prefs::describe(&Prefs::load().unwrap_or_default()))
}

/// Takes the change a control in the settings sheet made and answers with the
/// preferences as they now stand, so the window paints what was stored rather
/// than the value it hoped to store.
fn write_prefs(patch: Value, state: &DesktopState) -> CmdResult<Value> {
    let mut prefs = Prefs::load().unwrap_or_default();
    let patch = patch
        .as_object()
        .ok_or_else(|| "invalid `patch`: expected an object".to_string())?;
    prefs.apply(patch).map_err(err)?;
    prefs.save().map_err(err)?;
    state
        .scheduler
        .set_limit(prefs.max_concurrent_runs as usize);
    Ok(crate::prefs::describe(&prefs))
}

#[cfg(test)]
mod tests {
    use super::*;
    use oxide_core::llm::{FunctionCall, ToolCall};

    #[cfg(target_os = "macos")]
    #[tokio::test]
    #[ignore = "opens the installed Skydive app, which may use the screen or microphone"]
    async fn launch_installed_skydive() {
        open_skydive().await.unwrap();
    }

    #[test]
    fn skydive_search_prefers_system_bundles_and_requires_no_home() {
        let system: Vec<_> = skydive_candidates(None).collect();
        assert_eq!(system.len(), 2);
        let paths: Vec<_> = skydive_candidates(Some(PathBuf::from("/Users/test"))).collect();
        assert_eq!(paths[..2], system);
        assert_eq!(paths[0], Path::new("/Applications/ChatGPT.app"));
        assert_eq!(paths[2], Path::new("/Users/test/Applications/ChatGPT.app"));
        assert_eq!(paths[3], Path::new("/Users/test/Applications/Codex.app"));
    }

    #[test]
    fn clipboard_paste_text_keeps_copied_paths_and_plain_text() {
        let paths = vec![
            std::path::PathBuf::from("/tmp/first file.txt"),
            std::path::PathBuf::from("/tmp/second.png"),
        ];
        assert_eq!(
            paste_text(oxide_core::media::Paste::Paths(paths)),
            Some("/tmp/first file.txt\n/tmp/second.png".to_string())
        );
        assert_eq!(
            paste_text(oxide_core::media::Paste::Text("echo ready".into())),
            Some("echo ready".into())
        );
        assert_eq!(
            paste_text(oxide_core::media::Paste::Empty {
                types: "public.utf8-plain-text".into()
            }),
            None
        );
    }

    #[tokio::test]
    async fn plugin_actions_reject_unknown_operations_before_accessing_the_registry() {
        let error = change_plugin("erase".into(), "example".into(), None)
            .await
            .unwrap_err();
        assert_eq!(error, "unknown plugin action: erase");
    }

    #[tokio::test]
    async fn a_turn_that_cannot_start_reports_its_error_and_ends() {
        #[derive(Clone, Default)]
        struct Output(Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Output {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let dir = std::env::temp_dir().join(format!("oxide_failed_start_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let output = Output::default();
        let state = Arc::new(DesktopState::new(
            DesktopManager::load_from(dir.join("projects.json")).unwrap(),
            EventSink::new(Arc::new(Host::new(output.clone()))),
        ));
        let run_id = send_prompt(
            state.clone(),
            dir.to_string_lossy().into_owned(),
            "hello".into(),
            Some(
                dir.join("missing-session.jsonl")
                    .to_string_lossy()
                    .into_owned(),
            ),
            None,
            None,
            None,
            false,
        )
        .await
        .unwrap();
        let packets = tokio::time::timeout(std::time::Duration::from_secs(2), async {
            loop {
                let text = String::from_utf8(output.0.lock().unwrap().clone()).unwrap();
                let packets: Vec<Value> = text
                    .lines()
                    .map(|line| serde_json::from_str(line).unwrap())
                    .collect();
                if packets.len() == 2 {
                    break packets;
                }
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("a failed start must end instead of leaving the composer busy");
        assert_eq!(packets[0]["id"], "agent-event");
        assert_eq!(packets[0]["payload"]["type"], "error");
        assert!(!packets[0]["payload"]["message"]
            .as_str()
            .unwrap()
            .is_empty());
        assert_eq!(packets[1]["id"], "agent-end");
        assert_eq!(packets[1]["payload"]["runId"], run_id);
        assert!(state.runs.lock().await.is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    #[tokio::test]
    async fn stop_owns_the_run_before_startup_and_keeps_it_registered() {
        #[derive(Clone, Default)]
        struct Output(Arc<std::sync::Mutex<Vec<u8>>>);
        impl std::io::Write for Output {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let dir = std::env::temp_dir().join(format!("oxide_stop_startup_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let output = Output::default();
        let state = Arc::new(DesktopState::new(
            DesktopManager::load_from(dir.join("projects.json")).unwrap(),
            EventSink::new(Arc::new(Host::new(output.clone()))),
        ));
        let id = send_prompt(
            state.clone(),
            dir.to_string_lossy().into_owned(),
            "hello".into(),
            Some("new".into()),
            None,
            None,
            None,
            false,
        )
        .await
        .unwrap();
        assert!(state.runs.lock().await.contains_key(&id));
        // A run that has not spawned its agent yet still takes the message:
        // it waits in the queue the runner is handed when it starts.
        assert!(steer_run(id, "later".into(), None, None, &state)
            .await
            .unwrap());
        cancel_run(id, &state).await.unwrap();
        assert!(!steer_run(id, "too late".into(), None, None, &state)
            .await
            .unwrap());
        {
            let runs = state.runs.lock().await;
            assert!(runs.get(&id).unwrap().cancel.is_cancelled());
        }
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            while state.runs.lock().await.contains_key(&id) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("startup cancellation must finish promptly");
        let text = String::from_utf8(output.0.lock().unwrap().clone()).unwrap();
        let packets: Vec<Value> = text
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(packets.len(), 1, "{text}");
        assert_eq!(packets[0]["id"], "agent-end");
        assert_eq!(packets[0]["payload"]["runId"], id);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_plan_provider_says_so_where_the_usage_line_reads_it() {
        let plan: Config =
            serde_json::from_value(json!({ "provider": "github-copilot" })).expect("a config");
        assert!(project_info_value(&plan, Path::new("."))["subscription"]
            .as_bool()
            .expect("the flag travels"));
        let metered: Config =
            serde_json::from_value(json!({ "provider": "openai" })).expect("a config");
        assert!(
            !project_info_value(&metered, Path::new("."))["subscription"]
                .as_bool()
                .expect("the flag travels")
        );
    }

    /// The window's language switch writes the shared `settings.json`, so a tag
    /// this build does not have is refused with the ones it does rather than
    /// written through and read back as the default.
    #[test]
    fn refuses_a_language_this_build_does_not_have() {
        let refused = set_language(None, "fr".to_string()).unwrap_err();
        assert!(refused.contains("en-GB"), "{refused}");
        assert!(refused.contains("zh-CN"), "{refused}");
    }

    /// The language the window draws is the core's answer: the tag in use, the
    /// ones a picker offers, and the strings to paint — the same catalog the
    /// terminal reads, so a word cannot differ between the two front-ends.
    #[test]
    fn hands_the_window_the_languages_and_their_strings() {
        let described = language(None);
        // The machine's own settings decide which language that is, so the test
        // holds the answer against the language it names rather than against
        // one this machine happens to read.
        let tag = described["language"].as_str().expect("a language tag");
        let in_use = oxide_core::i18n::Language::parse(tag).expect("a language this build has");
        assert_eq!(
            described["languages"].as_array().map(Vec::len),
            Some(oxide_core::i18n::Language::ALL.len())
        );
        assert_eq!(
            described["strings"]["composer.send"],
            oxide_core::i18n::t(in_use, "composer.send")
        );
    }

    #[test]
    fn a_refused_attachment_names_the_types_and_the_limit() {
        let refused = attachment_parts(
            Some(vec![AttachmentInput {
                data_url: "data:application/octet-stream;base64,AAAA".to_string(),
                name: Some("archive.bin".to_string()),
            }]),
            "look at archive.bin",
            Path::new("."),
        )
        .expect_err("a binary payload is not attachable");
        assert_eq!(
            refused,
            "archive.bin could not be attached: attach an image, a PDF or a text file of at most \
             20 MB"
        );
    }

    #[test]
    fn a_text_payload_travels_as_its_own_text() {
        let parts = attachment_parts(
            Some(vec![AttachmentInput {
                data_url: "data:text/plain;base64,aGVsbG8=".to_string(),
                name: Some("notes.txt".to_string()),
            }]),
            "see the notes",
            Path::new("."),
        )
        .expect("a text file is attachable");
        match parts.as_slice() {
            [ContentPart::Text { text }] => {
                assert!(text.contains("<file name=\"notes.txt\">"), "{text}");
                assert!(text.contains("hello"), "{text}");
            }
            other => panic!("expected one text part, got {other:?}"),
        }
    }

    #[test]
    fn an_undo_holds_until_the_work_tree_still_has_that_turn() {
        let root = std::env::temp_dir().join(format!("oxide_undo_{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let work = root.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let snapshots = Snapshots::at(root.join("shadow"), work.clone()).unwrap();

        std::fs::write(work.join("a.txt"), "one\n").unwrap();
        let baseline = snapshots.mark().unwrap();
        std::fs::write(work.join("a.txt"), "two\n").unwrap();
        let after = snapshots.mark_named("turn").unwrap();

        // A change made after the turn — a later turn's work, or the user's own
        // edit — is not this card's to take with it, so the undo is refused and
        // the file is left alone.
        std::fs::write(work.join("a.txt"), "three\n").unwrap();
        let refused = snapshots.restore_turn(&baseline, Some(&after)).unwrap_err();
        assert_eq!(
            refused.to_string(),
            "the project has changed since that turn — undo the newest turn first"
        );
        assert_eq!(
            std::fs::read_to_string(work.join("a.txt")).unwrap(),
            "three\n"
        );

        // With the state the turn left still on disk it puts the baseline back,
        // and a card that carries no marker is taken at its word.
        std::fs::write(work.join("a.txt"), "two\n").unwrap();
        snapshots.restore_turn(&baseline, Some(&after)).unwrap();
        assert_eq!(
            std::fs::read_to_string(work.join("a.txt")).unwrap(),
            "one\n"
        );
        std::fs::write(work.join("a.txt"), "two\n").unwrap();
        snapshots.restore_turn(&baseline, None).unwrap();
        assert_eq!(
            std::fs::read_to_string(work.join("a.txt")).unwrap(),
            "one\n"
        );

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn the_review_reads_both_sides_out_of_the_snapshot() {
        let root = std::env::temp_dir().join(format!("oxide_sides_{}", std::process::id()));
        std::fs::remove_dir_all(&root).ok();
        let work = root.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let snapshots = Snapshots::at(root.join("shadow"), work.clone()).unwrap();

        std::fs::write(work.join("a.txt"), "one\ntwo\n").unwrap();
        // A file git calls binary — valid UTF-8, with a NUL in it — so the side
        // the review reads has to be refused lines the same way the row is. The
        // name may not be a Windows device name (`nul`, whatever its extension),
        // which git refuses to add at all.
        std::fs::write(work.join("zeroed.txt"), "a\u{0}b\n").unwrap();
        let baseline = snapshots.mark().unwrap();
        std::fs::write(work.join("a.txt"), "one\nthree\n").unwrap();
        std::fs::write(work.join("zeroed.txt"), "a\u{0}c\n").unwrap();
        // A file the run added has nothing behind it, and one that is not text
        // has nothing to align either.
        std::fs::write(work.join("b.txt"), "new\n").unwrap();
        std::fs::write(work.join("png"), [0x89, 0xff, 0xfe, 0x00]).unwrap();

        let changed = read_sides(&snapshots, &work, &baseline, "a.txt").unwrap();
        let kinds: Vec<&str> = changed["lines"]
            .as_array()
            .unwrap()
            .iter()
            .map(|line| line["kind"].as_str().unwrap())
            .collect();
        assert_eq!(kinds, ["context", "remove", "add"]);
        // The side a line is missing from carries no number, and the numbers
        // come from the side it sits on.
        assert_eq!(changed["lines"][1]["old"], json!(2));
        assert_eq!(changed["lines"][1]["new"], Value::Null);
        assert_eq!(changed["lines"][2]["text"], json!("three"));

        let added = read_sides(&snapshots, &work, &baseline, "b.txt").unwrap();
        assert_eq!(added["lines"][0]["kind"], json!("add"));
        assert_eq!(added["lines"][0]["old"], Value::Null);
        assert_eq!(added["lines"][0]["new"], json!(1));

        let binary = read_sides(&snapshots, &work, &baseline, "png").unwrap();
        assert_eq!(binary["binary"], json!(true));
        assert!(binary["lines"].as_array().unwrap().is_empty());
        assert_eq!(
            read_sides(&snapshots, &work, &baseline, "zeroed.txt").unwrap()["binary"],
            json!(true)
        );

        // A baseline the snapshot no longer holds is reported rather than read
        // as a file with nothing on either side.
        let gone = read_sides(&snapshots, &work, "0000000", "a.txt").unwrap_err();
        assert!(gone.to_string().contains("reading a.txt"), "{gone}");

        std::fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn the_home_screen_palette_is_the_builtins() {
        // The window opens on no project and the composer is ready to type in, so
        // `/` there lists what the app performs itself rather than failing into
        // an empty menu. A folder is what the configured commands, prompt
        // templates and skills are read from, and there is none to read.
        let home = palette_entries("").unwrap();
        let names: Vec<&str> = home.iter().map(|entry| entry.name.as_str()).collect();
        assert_eq!(
            names,
            oxide_core::commands::BUILTINS
                .iter()
                .map(|command| command.name)
                .collect::<Vec<_>>()
        );
        assert!(names.contains(&"help") && names.contains(&"new") && names.contains(&"session"));
        // Whitespace is no folder either, and the other commands keep refusing it
        // rather than resolving it to the directory the app was launched in.
        assert_eq!(palette_entries("   ").unwrap().len(), home.len());
        assert!(project_dir("  ").is_err());
    }

    #[test]
    fn the_top_row_reads_a_branch_from_the_folder_and_refuses_nothing_but_no_folder() {
        let root = std::env::temp_dir().join(format!("oxide_git_info_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".git")).expect("creating the fixture");
        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").expect("writing HEAD");
        let view = git_info(root.display().to_string()).expect("a repository answers");
        assert_eq!(view.branch, "main");
        // A folder that is no repository is an answer with nothing in it rather
        // than a failure: the row leaves the fact out instead.
        let plain =
            std::env::temp_dir().join(format!("oxide_git_info_plain_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&plain);
        std::fs::create_dir_all(&plain).expect("creating the plain folder");
        let view = git_info(plain.display().to_string()).expect("a plain folder answers");
        assert!(!view.repo && view.branch.is_empty());
        // No folder at all is refused rather than resolved to the directory the
        // app was launched in.
        assert_eq!(
            git_info("   ".to_string()).unwrap_err(),
            "select a project first"
        );
        let _ = std::fs::remove_dir_all(&plain);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_launchs_lookup_covers_the_provider_the_environment_names() {
        // The launch reads the provider the same way a turn does, so a provider
        // named in the environment is the one its lookup covers rather than the
        // one the stored configuration happens to select.
        static ENV: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = ENV.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let previous = std::env::var("OXIDE_PROVIDER").ok();
        std::env::set_var("OXIDE_PROVIDER", " bedrock ");
        assert_eq!(active_provider(), "bedrock");
        // A name of nothing but whitespace names no provider, so the stored
        // selection stands.
        std::env::set_var("OXIDE_PROVIDER", "  ");
        assert_ne!(active_provider(), "  ");
        assert!(!active_provider().trim().is_empty());
        match previous {
            Some(value) => std::env::set_var("OXIDE_PROVIDER", value),
            None => std::env::remove_var("OXIDE_PROVIDER"),
        }
    }

    #[test]
    fn message_view_exposes_tool_calls_without_internal_reasoning() {
        let call = ToolCall {
            id: "call_1".into(),
            kind: "function".into(),
            signature: None,
            function: FunctionCall {
                name: "bash".into(),
                arguments: "{\"command\":\"ls\"}".into(),
            },
        };
        let message = Message::assistant("checking", vec![call]).with_thinking(vec![json!({
            "type": "thinking",
            "thinking": "inspect the checkout first"
        })]);
        let view = message_view(&message);
        assert_eq!(view["role"], "assistant");
        assert_eq!(view["content"], "checking");
        assert_eq!(view["thinking"], "");
        assert_eq!(view["toolCalls"][0]["id"], "call_1");
        assert_eq!(view["toolCalls"][0]["name"], "bash");
        assert_eq!(view["toolCalls"][0]["arguments"], "{\"command\":\"ls\"}");

        let result = Message::tool("call_1", "file-a\nfile-b");
        let view = message_view(&result);
        assert_eq!(view["role"], "tool");
        assert_eq!(view["toolCallId"], "call_1");
        assert_eq!(view["content"], "file-a\nfile-b");
    }

    #[tokio::test]
    async fn reopening_a_session_hides_internal_reasoning() {
        let root =
            std::env::temp_dir().join(format!("oxide_reasoning_replay_{}", std::process::id()));
        let sessions = root.join("sessions");
        let cwd = root.join("project");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        let log = SessionLog::create_in(&sessions, &cwd).unwrap();
        log.append(
            &Message::assistant("The manifest has two members.", vec![]).with_thinking(vec![
                json!({"type": "thinking", "thinking": "Hmm, let me check again."}),
            ]),
        )
        .unwrap();
        let path = log.summary().unwrap().path;

        let answer = session_messages(
            cwd.to_string_lossy().into_owned(),
            path.to_string_lossy().into_owned(),
        )
        .await
        .unwrap();

        assert_eq!(answer["messages"][0]["thinking"], "");
        assert_eq!(
            answer["messages"][0]["content"],
            "The manifest has two members."
        );
        std::fs::remove_dir_all(root).ok();
    }

    /// The search command's answer is the rows the window paints: the phrase the
    /// thread carries, the line it was found on, and how many the thread holds.
    #[tokio::test]
    async fn the_search_answers_with_the_line_the_phrase_is_on() {
        let dir = std::env::temp_dir().join(format!("oxide_search_cmd_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let log = SessionLog::create_in(&dir.join("sessions"), &dir).unwrap();
        log.append(&Message {
            role: "user".into(),
            content: Some(MessageContent::Text("the login redirect loops".into())),
            tool_calls: None,
            tool_call_id: None,
            thinking: None,
        })
        .unwrap();
        let summary = log.summary().unwrap();
        assert!(
            summary.path.starts_with(&dir),
            "the test holds its own store: {}",
            summary.path.display()
        );
        let views = vec![SessionView {
            summary,
            pinned: false,
            worktree: None,
            project: None,
            pulls: Vec::new(),
            execution: None,
        }];

        let hits = search_in(&views, "redirect").await.unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].matches, 1);
        assert!(hits[0].snippet.contains("the login redirect loops"));
        let painted = serde_json::to_value(&hits[0]).unwrap();
        // The row carries what opening the thread needs, flattened beside the
        // match: the id, the folder it ran in and the line.
        assert!(painted.get("id").is_some() && painted.get("cwd").is_some());
        assert_eq!(painted["snippet"], hits[0].snippet);

        assert!(search_in(&views, "nothing like it")
            .await
            .unwrap()
            .is_empty());
        assert!(search_in(&views, "   ").await.unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}

pub mod app;
mod markdown;
mod rows;
mod text;
pub mod ui;

use crate::agent::{self, AgentEvent, Runtime};
use crate::approval::{ApprovalBroker, Decision};
use crate::catalog;
use crate::config::{Config, Reasoning};
use crate::ecosystem::{AgentMode, McpExposure};
use crate::install::InstallMethod;
use crate::llm::{ContentPart, LlmClient, Message};
use crate::mcp::{McpRegistry, McpStatus, McpStatusRow};
use crate::media;
use crate::notice::{self, Level, Notice};
use crate::plugin::PluginHost;
use crate::session::SessionLog;
use crate::snapshots::Snapshots;
use crate::tui::app::{
    App, Attachment, Authorization, ChatItem, CommandHint, ConnectField, ConnectState, ConnectStep,
    ListRow, MarketplacePane, MarketplacesState, ModelChoice, ModelsState, PendingApproval,
    Selection, SessionsState, SubagentState, Tone, TrustState, UsageField, UsageState,
};
use crate::tui::ui::relative_time;
use crate::update_notice;
use anyhow::{Context, Result};
use crossterm::event::{
    DisableBracketedPaste, DisableMouseCapture, EnableBracketedPaste, EnableMouseCapture, Event,
    EventStream, KeyCode, KeyEvent, KeyModifiers, KeyboardEnhancementFlags, MouseButton,
    MouseEvent, MouseEventKind, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
};
use crossterm::execute;
use crossterm::terminal::{
    disable_raw_mode, enable_raw_mode, supports_keyboard_enhancement, EnterAlternateScreen,
    LeaveAlternateScreen,
};
use futures::StreamExt;
use oxide_core::updates::Component;
use ratatui::backend::CrosstermBackend;
use ratatui::layout::Rect;
use ratatui::Terminal;
use std::io::IsTerminal;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver, UnboundedSender};

const MAX_TOOL_PROGRESS_BYTES: usize = 6_000;

type ClipboardResult = (u64, Result<media::Paste, String>);

/// The result of an async marketplace action (add or install), delivered back
/// to the event loop so the overlay can refresh and show the outcome.
enum MarketplaceOutcome {
    Message(String),
    Error(String),
}

pub async fn run(
    config: Config,
    cwd: PathBuf,
    session: Option<SessionLog>,
    open_sessions_picker: bool,
    theme_name: String,
    prompt_for_trust: bool,
    trust_cwd: PathBuf,
) -> Result<()> {
    // Refuse before touching the terminal: with stdin or stdout redirected (a
    // test, a pipe, a CI runner) raw mode has no console to drive and the event
    // loop would block on input that never arrives.
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        anyhow::bail!(
            "the interactive TUI requires a terminal; use -p or --mode rpc when input or output is redirected"
        );
    }
    // Claim the core's notice channel before anything that might report:
    // the core has no screen of its own, and a raw write onto the alternate
    // screen lands as garbled text ratatui will not repaint (it only touches
    // cells whose style changed). The channel buffers, so a notice from the
    // plugin host below still reaches the transcript once the loop runs.
    let (notices_tx, notices_rx) = unbounded_channel::<Notice>();
    notice::set_sink(Arc::new(move |notice| {
        let _ = notices_tx.send(notice);
    }));
    let mcp = Arc::new(McpRegistry::new(&config.ecosystem.mcp));
    let plugins = Arc::new(PluginHost::spawn(&config.ecosystem.hooks, &cwd).await);
    let snapshots = Snapshots::open(&cwd).ok().map(Arc::new);
    enable_raw_mode()?;
    let mut stdout = std::io::stdout();
    let keyboard_enhancement = matches!(supports_keyboard_enhancement(), Ok(true));
    if keyboard_enhancement {
        execute!(
            stdout,
            PushKeyboardEnhancementFlags(KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES)
        )?;
    }
    execute!(
        stdout,
        EnterAlternateScreen,
        EnableBracketedPaste,
        EnableMouseCapture
    )?;
    let mut terminal = Terminal::new(CrosstermBackend::new(stdout))?;

    let result = event_loop(
        &mut terminal,
        config,
        cwd,
        mcp,
        plugins,
        snapshots,
        session,
        open_sessions_picker,
        theme_name,
        prompt_for_trust,
        trust_cwd,
        notices_rx,
    )
    .await;

    if keyboard_enhancement {
        execute!(terminal.backend_mut(), PopKeyboardEnhancementFlags)?;
    }
    disable_raw_mode()?;
    execute!(
        terminal.backend_mut(),
        DisableBracketedPaste,
        DisableMouseCapture,
        LeaveAlternateScreen
    )?;
    terminal.show_cursor()?;
    result
}

#[allow(clippy::too_many_arguments)]
async fn event_loop(
    terminal: &mut Terminal<CrosstermBackend<std::io::Stdout>>,
    mut config: Config,
    cwd: PathBuf,
    mcp: Arc<McpRegistry>,
    plugins: Arc<PluginHost>,
    snapshots: Option<Arc<Snapshots>>,
    mut session: Option<SessionLog>,
    open_sessions_picker: bool,
    theme_name: String,
    prompt_for_trust: bool,
    trust_cwd: PathBuf,
    mut notices_rx: UnboundedReceiver<Notice>,
) -> Result<()> {
    refresh_reasoning(&mut config);
    let mut app = App::new(
        config.model.clone(),
        cwd.display().to_string(),
        config.reasoning,
    );
    app.context_limit = context_limit(&config);
    app.provider = config.provider.clone();
    app.subscription = config.is_subscription();
    app.auto_compact = config.compaction.enabled;
    app.available_providers = available_providers(&config);
    app.session_name = session.as_ref().and_then(|log| log.name());
    if let Some(log) = &session {
        let totals = log.usage_totals();
        app.tokens_in = totals.input;
        app.tokens_out = totals.output;
        app.tokens_cache_read = totals.cache_read;
        app.tokens_cache_write = totals.cache_write;
        app.cost = totals.cost;
        app.cache_hit_rate = totals.cache_hit_rate;
        app.context_used = log.context_tokens();
    }
    app.show_thinking = config.supports_reasoning();
    app.show_thinking_blocks = !crate::config::load_hide_thinking_block();
    app.theme = crate::theme::load(&cwd, &theme_name);
    app.lang = crate::i18n::resolve(&cwd);
    app.status = app.t("tui.status.Ready").to_string();
    app.usage_settings = crate::portkey_usage::UsageSettings::load().unwrap_or_default();
    if app.usage_settings.enabled && app.usage_settings.available(&config) {
        app.usage = Some(crate::portkey_usage::UsageBar::new(&app.usage_settings));
    }

    let trust_store = crate::trust::TrustStore::load().unwrap_or_default();
    if prompt_for_trust
        && crate::trust::needs_prompt(&trust_store, &trust_cwd, config.default_project_trust)
    {
        app.trust = Some(TrustState::new(
            trust_cwd.display().to_string(),
            crate::trust::project_resources(&trust_cwd),
        ));
    }
    if !config.trusted {
        config.reload_ecosystem(&cwd);
    }

    let mut banner = vec![
        app.t("terminal.message.CodeResearchAutomateAndMore")
            .to_string(),
        config.ecosystem.localized_summary(app.lang),
        app.tf(
            "terminal.startupResources",
            &[
                ("configured", &mcp.configured_count().to_string()),
                ("loaded", &mcp.server_count().to_string()),
                ("tools", &mcp.tool_count().to_string()),
                ("hooks", &plugins.hook_count().to_string()),
                (
                    "unavailable",
                    if plugins.is_active() {
                        ""
                    } else {
                        app.t("terminal.unavailableSuffix")
                    },
                ),
                ("memory", &config.memory.len().to_string()),
            ],
        ),
    ];
    if !config.ecosystem.context_files.is_empty() {
        let files: Vec<String> = config
            .ecosystem
            .context_files
            .iter()
            .map(|path| {
                path.file_name()
                    .map(|name| name.to_string_lossy().to_string())
                    .unwrap_or_else(|| path.display().to_string())
            })
            .collect();
        banner.push(app.tf(
            "terminal.message.ContextFilesFiles",
            &[("files", &files.join(", "))],
        ));
    }
    app.items.push(ChatItem::Banner { info: banner });
    if config.api_key.trim().is_empty() {
        app.items.push(ChatItem::Info(
            app.t("terminal.message.WelcomeConnectAModelProviderToSendYourFirstMessage")
                .to_string(),
        ));
        app.connect = Some(ConnectState::new());
        app.status = app.t("terminal.message.SetupRequired").to_string();
    }

    if let Some(log) = &session {
        match log.messages() {
            Ok(messages) => {
                let count = messages.len();
                restore_history(
                    &mut app,
                    messages,
                    format!(
                        "resumed session {} ({} message{})",
                        log.id(),
                        count,
                        if count == 1 { "" } else { "s" }
                    ),
                );
            }
            Err(err) => app.items.push(ChatItem::Error(format!("session: {err:#}"))),
        }
    }

    if open_sessions_picker {
        match SessionLog::list(&cwd) {
            Ok(sessions) => {
                let count = sessions.len();
                app.sessions = Some(SessionsState::ready(sessions));
                app.status = app.tf(
                    "terminal.notice.CountSessionSPickOne",
                    &[("count", &count.to_string())],
                );
            }
            Err(err) => app.items.push(ChatItem::Error(format!("session: {err:#}"))),
        }
    }

    let mut reader = EventStream::new();
    let mut rx: Option<UnboundedReceiver<AgentEvent>> = None;
    let (paste_tx, mut paste_rx) = unbounded_channel::<ClipboardResult>();
    let (models_tx, mut models_rx) = unbounded_channel::<ModelCatalogs>();
    let (mcps_tx, mut mcps_rx) = unbounded_channel::<Vec<McpStatusRow>>();
    let (plugins_tx, mut plugins_rx) = unbounded_channel::<String>();
    let (listings_tx, mut listings_rx) = unbounded_channel::<Result<ChatItem, String>>();
    let (marketplaces_tx, mut marketplaces_rx) = unbounded_channel::<MarketplaceOutcome>();
    let (usage_tx, mut usage_rx) =
        unbounded_channel::<Result<crate::portkey_usage::Snapshot, String>>();
    let (update_tx, mut update_rx) = unbounded_channel::<update_notice::Notice>();
    let (catalog_tx, mut catalog_rx) = unbounded_channel::<catalog::ModelsByProvider>();
    let (adopted_tx, mut adopted_rx) = unbounded_channel::<AdoptedCatalog>();
    let (login_tx, login_rx) = unbounded_channel::<LoginEvent>();
    let mut login_rx = Some(login_rx);
    spawn_update_notice(&update_tx, &cwd);
    spawn_model_catalog(&catalog_tx, &cwd, &config.provider);
    if config.model_catalog.is_empty() {
        let warmups: Vec<Config> = model_providers(&config)
            .into_iter()
            .map(|(_, provider_config)| provider_config)
            .collect();
        if !warmups.is_empty() {
            tokio::spawn(async move {
                futures::future::join_all(warmups.into_iter().map(|provider_config| async move {
                    let _ = LlmClient::new(provider_config).list_models().await;
                }))
                .await;
            });
        }
    }
    let mut tick = tokio::time::interval(std::time::Duration::from_millis(500));
    let mut progress_tick = tokio::time::interval(std::time::Duration::from_millis(120));
    let mut branch_tick = tokio::time::interval(std::time::Duration::from_secs(2));
    let mut shared_selection = saved_selection(&Config::config_path());
    let mut usage_tick = tokio::time::interval(std::time::Duration::from_secs(60));
    let mut usage_inflight = false;

    // Every front-end asks through the same broker, so a rule saved with
    // "always allow" is remembered in the shared `approvals.json` and a denial's
    // text reaches the agent as guidance. The question arrives on the run's own
    // event stream, ordered after the tool call it belongs to.
    let approvals = ApprovalBroker::new();

    loop {
        if !app.busy {
            app.context_limit = session_context_limit(&config, session.as_ref());
        }
        let terminal_area = terminal.draw(|frame| ui::draw(frame, &mut app))?.area;

        let mut got_agent_event = false;
        tokio::select! {
            maybe_event = reader.next() => {
                match maybe_event {
                    Some(Ok(Event::Key(key))) => {
                        handle_key(
                            key, &mut app, &mut config, &cwd, &trust_cwd, &mut rx, &mcp, &plugins,
                            snapshots.as_ref(), &mut session, &approvals, &models_tx, &mcps_tx,
                            &plugins_tx, &listings_tx, &marketplaces_tx, &usage_tx, &update_tx, &paste_tx,
                        );
                        if let Some(provider) = app.pending_login.take() {
                            app.login_attempt += 1;
                            start_device_login(provider, app.login_attempt, &login_tx);
                        }
                        if let Some(provider) = app.pending_catalog.take() {
                            start_catalog_lookup(&adopted_tx, &config, &provider);
                        }
                    }
                    Some(Ok(Event::Paste(text))) => handle_paste(text, &mut app, &config),
                    Some(Ok(Event::Mouse(mouse))) => handle_mouse(mouse, &mut app, &config, terminal_area),
                    _ => {}
                }
            }
            agent_event = recv_opt(&mut rx) => {
                if let Some(event) = agent_event {
                    let finished = matches!(event, AgentEvent::Finished(_));
                    let branch = matches!(event, AgentEvent::Branch { .. });
                    let awaiting_approval = app.pending_approval.is_some();
                    let notify = finished && app.notify_on_finish && config.notify.on_complete;
                    handle_agent_event(event, &mut app);
                    if finished || branch || awaiting_approval != app.pending_approval.is_some() {
                        refresh_suggestions(&mut app, &config);
                    }
                    if finished {
                        app.notify_on_finish = false;
                    }
                    if notify {
                        crate::notify::send("Oxide", &app.completion_summary(), config.notify.sound);
                    }
                    if finished && plugins.is_active() {
                        app.extension_statuses = plugins.statuses().await;
                    }
                    if finished && app.usage.is_some() && !usage_inflight {
                        usage_inflight = spawn_usage_refresh(&config, &app.usage_settings, &usage_tx);
                    }
                    got_agent_event = true;
                }
            }
            pasted = paste_rx.recv() => {
                if let Some((generation, result)) = pasted {
                    apply_clipboard_paste(&mut app, generation, result);
                    refresh_suggestions(&mut app, &config);
                }
            }
            result = models_rx.recv() => {
                if let Some(result) = result {
                    handle_model_result(result, &mut app);
                }
            }
            statuses = mcps_rx.recv() => {
                if let Some(statuses) = statuses {
                    app.clear_progress();
                    app.items.push(mcp_listing(&statuses, app.lang));
                    app.auto_scroll = true;
                    app.status = app.t("tui.status.Ready").to_string();
                }
            }
            listing = listings_rx.recv() => {
                if let Some(result) = listing {
                    app.clear_progress();
                    match result {
                        Ok(item) => {
                            app.items.push(item);
                            app.auto_scroll = true;
                        }
                        Err(err) => app.items.push(ChatItem::Error(format!("plugins: {err}"))),
                    }
                    app.status = app.t("tui.status.Ready").to_string();
                }
            }
            plugin_result = plugins_rx.recv() => {
                if let Some(text) = plugin_result {
                    app.items.push(ChatItem::Info(text));
                    app.auto_scroll = true;
                    app.status = app.t("tui.status.Ready").to_string();
                }
            }
            marketplace_result = marketplaces_rx.recv() => {
                if let Some(outcome) = marketplace_result {
                    handle_marketplace_outcome(outcome, &mut app);
                }
            }
            usage_result = usage_rx.recv() => {
                if let Some(result) = usage_result {
                    usage_inflight = false;
                    if let Some(bar) = app.usage.as_mut() {
                        bar.apply(result);
                    }
                }
            }
            notice = notices_rx.recv() => {
                if let Some(notice) = notice {
                    app.items.push(match notice.level {
                        Level::Warn => ChatItem::Error(notice.text),
                        Level::Info => ChatItem::Info(notice.text),
                    });
                    app.auto_scroll = true;
                }
            }
            update_result = update_rx.recv() => {
                if let Some(notice) = update_result {
                    // Only a release newer than this binary is offered, and only
                    // where `oxide update` could install it.
                    if let Some(item) = update_item(&notice, update_notice_command()) {
                        app.items.push(item);
                        app.auto_scroll = true;
                    }
                }
            }
            login_event = recv_opt(&mut login_rx) => {
                if let Some(event) = login_event {
                    handle_login_event(event, &mut app, &mut config);
                }
            }
            refreshed = catalog_rx.recv() => {
                if let Some(windows) = refreshed {
                    // A model the built-in table does not know gets its window
                    // from the catalog the provider published, so the footer's
                    // gauge is repainted with the window this run resolves —
                    // and a catalog that has just learned a model's reasoning
                    // metadata puts its thinking level back in the footer.
                    config.catalog_windows = windows;
                    refresh_reasoning(&mut config);
                    apply_model_state(&mut app, &mut config);
                }
            }
            adopted = adopted_rx.recv() => {
                if let Some(adopted) = adopted {
                    apply_adopted_catalog(&mut app, &mut config, adopted, &Config::config_path());
                }
            }
            _ = tick.tick(), if app.busy => {
                app.mark_running_tool_dirty();
            }
            _ = progress_tick.tick(), if app.has_progress() => {
                app.mark_progress_dirty();
            }
            _ = branch_tick.tick(), if !app.busy => {
                app.refresh_git_branch();
                let latest = saved_selection(&Config::config_path());
                if latest.is_some() && latest != shared_selection {
                    if let Ok(saved) = Config::load(&cwd, None, None, None, None) {
                        config.apply_provider(&saved.provider, &saved.api_key);
                        config.apply_login_options(&saved.model, &saved.base_url, &saved.portkey_config);
                        config.reasoning = saved.reasoning;
                        config.reasoning_supported = saved.reasoning_supported;
                        config.context_window = saved.context_window;
                        apply_model_state(&mut app, &mut config);
                        shared_selection = latest;
                    }
                }
            }
            _ = usage_tick.tick(), if app.usage.is_some() && !usage_inflight => {
                usage_inflight = spawn_usage_refresh(&config, &app.usage_settings, &usage_tx);
            }
        }

        if got_agent_event && !app.busy {
            rx = None;
        }
        if app.should_quit {
            break;
        }
    }
    Ok(())
}

async fn recv_opt<T>(rx: &mut Option<UnboundedReceiver<T>>) -> Option<T> {
    match rx {
        Some(receiver) => receiver.recv().await,
        None => futures::future::pending().await,
    }
}

#[allow(clippy::too_many_arguments)]
/// Ctrl+C is a global quit shortcut, honored even while a dialog is open.
fn is_quit_shortcut(key: &KeyEvent) -> bool {
    key.code == KeyCode::Char('c') && key.modifiers.contains(KeyModifiers::CONTROL)
}

fn is_newline_shortcut(key: &KeyEvent) -> bool {
    key.code == KeyCode::Enter && key.modifiers.contains(KeyModifiers::SHIFT)
}

/// Whether a composer Enter sent while the agent is busy names a follow-up
/// rather than a steering message. `Alt+Enter` is Pi's `app.message.followUp`;
/// a plain `Enter` steers the response being written.
fn is_follow_up_enter(key: &KeyEvent) -> bool {
    key.modifiers.contains(KeyModifiers::ALT)
}

/// Pi's `useWindowsKeybindings`: Windows itself, or Linux under WSL, where the
/// terminal claims `Alt+Up` for its own scrollback.
fn use_windows_keybindings() -> bool {
    use_windows_keybindings_for(
        cfg!(windows),
        cfg!(target_os = "linux"),
        std::env::var_os("WSL_DISTRO_NAME").is_some() || std::env::var_os("WSL_INTEROP").is_some(),
    )
}

fn use_windows_keybindings_for(windows: bool, linux: bool, wsl: bool) -> bool {
    windows || (linux && wsl)
}

/// The dequeue shortcut as Pi spells it: `Alt+Up`, `Alt+Q` where the terminal
/// owns `Alt+Up`, and `Option+Up` on macOS, where `Alt` is the Option key.
pub(crate) fn dequeue_key_label() -> &'static str {
    dequeue_key_label_for(use_windows_keybindings(), cfg!(target_os = "macos"))
}

fn dequeue_key_label_for(windows: bool, macos: bool) -> &'static str {
    match (windows, macos) {
        (true, _) => "Alt+Q",
        (false, true) => "Option+Up",
        (false, false) => "Alt+Up",
    }
}

/// `Alt+Up`, plus `Alt+Q` where the terminal owns `Alt+Up`.
fn is_dequeue_shortcut(key: &KeyEvent) -> bool {
    if !key.modifiers.contains(KeyModifiers::ALT) {
        return false;
    }
    match key.code {
        KeyCode::Up => true,
        KeyCode::Char('q') | KeyCode::Char('Q') => use_windows_keybindings(),
        _ => false,
    }
}

/// Whether the input names `command` as a whole word: the name alone, or the
/// name followed by whitespace and its arguments.
///
/// A dispatch arm matches its command this way rather than with a bare prefix,
/// so a longer word is not silently taken for it — `/attachments` is not
/// `/attach` with arguments, and `/plugin` is not `/plugins`: the catalog holds
/// one name per command, so anything else is a message (or a configured
/// command of that name) rather than a second spelling.
fn names_command(raw: &str, command: &str) -> bool {
    match raw.strip_prefix(command) {
        Some("") => true,
        Some(rest) => rest.starts_with(char::is_whitespace),
        None => false,
    }
}

fn saved_selection(path: &Path) -> Option<serde_json::Value> {
    let value: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    value.as_object()?;
    Some(serde_json::json!({
        "provider": value.get("provider"),
        "model": value.get("model"),
        "reasoning": value.get("reasoning"),
    }))
}

fn refresh_reasoning(config: &mut Config) {
    config.refresh_reasoning_supported();
}

fn cycle_reasoning(app: &mut App, config: &mut Config, session: &mut Option<SessionLog>) {
    refresh_reasoning(config);
    apply_model_state(app, config);
    if !config.supports_reasoning() {
        return;
    }
    let level = config.reasoning.next_in(&config.reasoning_levels());
    if let Err(error) = Config::set_reasoning_at(&Config::config_path(), level) {
        app.items.push(ChatItem::Error(format!(
            "Could not save reasoning: {error:#}"
        )));
        return;
    }
    config.reasoning = level;
    app.reasoning = config.reasoning;
    if let Some(log) = session.as_ref() {
        let _ = log.append_thinking_level(config.reasoning.label());
    }
    app.show_status(if app.reasoning == Reasoning::Auto {
        app.t("terminal.message.ReasoningAutoProviderNative")
            .to_string()
    } else {
        app.tf(
            "terminal.message.ReasoningLevel",
            &[("level", app.reasoning.label())],
        )
    });
}

/// Inserts the paths a paste named the way Pi does: one per line, with a space
/// on either side when the cursor is against a word, so a path does not run
/// into the text around it.
fn insert_pasted_paths(app: &mut App, paths: &[PathBuf]) {
    let text = paths
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>()
        .join("\n");
    let before = app.input[..app.input_cursor].chars().next_back();
    let after = app.input[app.input_cursor..].chars().next();
    let leading = if before.is_some_and(|ch| !ch.is_whitespace()) {
        " "
    } else {
        ""
    };
    let trailing = if after.is_some_and(|ch| !ch.is_whitespace()) {
        " "
    } else {
        ""
    };
    app.insert_input(&format!("{leading}{text}{trailing}"));
    app.auto_scroll = true;
}

/// What a paste says when the clipboard held nothing it could attach: the types
/// the pasteboard does hold, since that is the one thing that tells a copy this
/// read could not take from a clipboard that was empty.
fn nothing_to_attach(types: &str, lang: crate::i18n::Language) -> String {
    if types.is_empty() {
        crate::i18n::t(lang, "terminal.clipboardEmpty").to_string()
    } else {
        crate::i18n::tf(lang, "terminal.clipboardUnsupported", &[("types", types)])
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_key(
    key: KeyEvent,
    app: &mut App,
    config: &mut Config,
    cwd: &Path,
    trust_cwd: &Path,
    rx: &mut Option<UnboundedReceiver<AgentEvent>>,
    mcp: &Arc<McpRegistry>,
    plugins: &Arc<PluginHost>,
    snapshots: Option<&Arc<Snapshots>>,
    session: &mut Option<SessionLog>,
    approvals: &Arc<ApprovalBroker>,
    models_tx: &UnboundedSender<ModelCatalogs>,
    mcps_tx: &UnboundedSender<Vec<McpStatusRow>>,
    plugins_tx: &UnboundedSender<String>,
    listings_tx: &UnboundedSender<Result<ChatItem, String>>,
    marketplaces_tx: &UnboundedSender<MarketplaceOutcome>,
    usage_tx: &UnboundedSender<Result<crate::portkey_usage::Snapshot, String>>,
    update_tx: &UnboundedSender<update_notice::Notice>,
    paste_tx: &UnboundedSender<ClipboardResult>,
) {
    // Ctrl+C copies an active mouse selection, otherwise quits. It still quits
    // while a dialog or the trust prompt is open (those never hold a selection).
    if is_quit_shortcut(&key) {
        if !copy_selection(app) {
            app.should_quit = true;
        }
        return;
    }

    if is_dequeue_shortcut(&key) {
        dequeue_messages(app);
        refresh_suggestions(app, config);
        return;
    }

    if app.connect.is_some() {
        handle_connect_key(key, app, config);
        sync_usage_bar(app, config, usage_tx);
        return;
    }

    if app.usage_modal.is_some() {
        handle_usage_key(key, app, config, usage_tx);
        return;
    }

    if app.trust.is_some() {
        handle_trust_key(key, app, config, cwd);
        return;
    }

    if app.models.is_some() {
        let previous = (config.provider.clone(), config.model.clone());
        handle_models_key(key, app, config);
        if previous != (config.provider.clone(), config.model.clone()) {
            if let Some(log) = session.as_ref() {
                let _ = log.append_model_change(&config.provider, &config.model);
                let _ = log.append_thinking_level(config.reasoning.label());
            }
        }
        sync_usage_bar(app, config, usage_tx);
        return;
    }

    if app.sessions.is_some() {
        handle_sessions_key(key, app, config, cwd, session);
        return;
    }

    if app.marketplaces.is_some() {
        handle_marketplaces_key(key, app, marketplaces_tx);
        return;
    }

    match key.code {
        KeyCode::Esc => {
            // Esc refuses the tool while one is waiting: the composer is the
            // answer field then, so clearing it would leave the request open.
            if app.pending_approval.is_some() {
                answer_approval(app, approvals, Decision::Deny { message: None });
                refresh_suggestions(app, config);
                return;
            }
            escape_action(app);
            refresh_suggestions(app, config);
        }
        KeyCode::BackTab => {
            cycle_reasoning(app, config, session);
        }
        KeyCode::Char('r') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            cycle_reasoning(app, config, session);
        }
        KeyCode::Char('o') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.toggle_tool_output();
            app.show_status(if app.expand_tools {
                app.t("ui.toolOutputExpanded").to_string()
            } else {
                app.t("ui.toolOutputCollapsed").to_string()
            });
        }
        KeyCode::Char('t') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            app.toggle_thinking_blocks();
            app.show_status(if app.show_thinking_blocks {
                app.t("terminal.message.ThinkingBlocksVisible").to_string()
            } else {
                app.t("terminal.message.ThinkingBlocksHidden").to_string()
            });
        }
        KeyCode::Enter if is_newline_shortcut(&key) => {
            app.insert_input("\n");
            app.auto_scroll = true;
            refresh_suggestions(app, config);
        }
        KeyCode::Enter => {
            if app.input.trim() == "/exit" {
                app.clear_input();
                refresh_suggestions(app, config);
                app.should_quit = true;
                return;
            }
            let command = app.input.trim().to_string();
            if handle_attach_command(app, &command) {
                app.clear_input();
                refresh_suggestions(app, config);
                return;
            }
            // While a tool waits for an answer, what is typed is the answer:
            // `y`/`a` allow it, `n` refuses it, and any other text refuses it
            // with that text as guidance for the agent. A leading `/` is left
            // to the commands above so `/exit` still quits.
            if app.pending_approval.is_some() && !command.starts_with('/') {
                answer_approval_input(app, approvals, &command);
                refresh_suggestions(app, config);
                return;
            }
            let follow_up = app.busy && is_follow_up_enter(&key);
            if !follow_up && complete_suggestion(app) {
                refresh_suggestions(app, config);
                return;
            }
            if app.busy {
                // Pi's mapping: Enter steers the response being written, and
                // Alt+Enter queues a follow-up for after the run finishes.
                queue_while_busy(app, &command, cwd, follow_up);
                refresh_suggestions(app, config);
                return;
            }
            let raw = command;
            if raw.is_empty() && app.attachments.is_empty() {
                return;
            }
            app.remember_input(&raw);
            // The shared catalog holds one spelling per built-in, so this
            // normalizes the case of a name a front-end typed rather than
            // translating a second spelling of it: a word the catalog does not
            // declare falls through to the prompt path below.
            let raw = crate::commands::canonical_slash(&raw);
            if raw == "/undo" || raw == "/redo" {
                app.clear_input();
                refresh_suggestions(app, config);
                let result = match snapshots {
                    Some(snapshots) => {
                        if raw == "/undo" {
                            snapshots.undo()
                        } else {
                            snapshots.redo()
                        }
                    }
                    None => {
                        app.items.push(ChatItem::Error(
                            app.t("terminal.message.SnapshotsUnavailableThisDirectoryIsNotSnapshotted").to_string(),
                        ));
                        return;
                    }
                };
                match result {
                    Ok(true) => app.items.push(ChatItem::Info(format!("{raw}: restored"))),
                    Ok(false) => app
                        .items
                        .push(ChatItem::Info(format!("{raw}: nothing to restore"))),
                    Err(err) => app.items.push(ChatItem::Error(format!("{raw}: {err:#}"))),
                }
                return;
            }
            if raw == "/copy" || raw == "/copy all" {
                app.clear_input();
                refresh_suggestions(app, config);
                copy_command(app, raw.ends_with(" all"));
                return;
            }
            if raw == "/compact" || raw.starts_with("/compact ") {
                app.clear_input();
                refresh_suggestions(app, config);
                if app.busy {
                    return;
                }
                let instructions = raw
                    .strip_prefix("/compact")
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let config = config.clone();
                let history = app.history.clone();
                let log = session.clone();
                let (tx, new_rx) = unbounded_channel();
                *rx = Some(new_rx);
                app.busy = true;
                app.busy_since = Some(std::time::Instant::now());
                app.status = app.t("tui.status.Compacting").to_string();
                let lang = app.lang;
                tokio::spawn(async move {
                    let Some(log) = log else {
                        let fallback = history.clone();
                        match crate::compact::compact_messages(
                            &config,
                            history,
                            Some(&instructions),
                        )
                        .await
                        {
                            Ok(messages) => {
                                let _ = tx.send(AgentEvent::Finished(messages));
                            }
                            Err(err) => {
                                let _ = tx.send(AgentEvent::Error(format!("compact: {err:#}")));
                                let _ = tx.send(AgentEvent::Finished(fallback));
                            }
                        }
                        return;
                    };
                    let budget = config.compaction.resolve(&config.provider, &config.model);
                    let tokens = crate::compact::estimate_tokens(&history) as u64;
                    match crate::compact::generate(
                        &config,
                        &history,
                        &[],
                        budget,
                        tokens,
                        Some(&instructions),
                    )
                    .await
                    {
                        Ok(Some(compaction)) => {
                            let first_kept = log
                                .context_ids()
                                .get(compaction.first_kept)
                                .cloned()
                                .unwrap_or_else(|| compaction.first_kept.to_string());
                            let _ = log.append_compaction(
                                compaction.summary.clone(),
                                first_kept,
                                compaction.tokens_before,
                                Some(compaction.details.clone()),
                                compaction.usage,
                            );
                            let refreshed = log.messages().unwrap_or(history);
                            if let Some(usage) = compaction.usage {
                                let _ = tx.send(AgentEvent::Usage {
                                    model_calls: usage.model_calls.max(1),
                                    source: oxide_core::agent::UsageSource::Compaction,
                                    input: usage.input,
                                    output: usage.output,
                                    cache_read: usage.cache_read,
                                    cache_write: usage.cache_write,
                                    cost: usage.cost,
                                    context_tokens: None,
                                });
                            }
                            let _ = tx.send(AgentEvent::Compaction {
                                summary: compaction.summary.clone(),
                                summarized: compaction.summarized,
                                tokens_before: compaction.tokens_before,
                                read_files: compaction.details.read_files.clone(),
                                modified_files: compaction.details.modified_files.clone(),
                            });
                            let _ = tx.send(AgentEvent::Finished(refreshed));
                        }
                        Ok(None) => {
                            let _ = tx.send(AgentEvent::Error(
                                crate::i18n::t(lang, "terminal.message.CompactNothingToCompactYet")
                                    .to_string(),
                            ));
                            let _ = tx.send(AgentEvent::Finished(history));
                        }
                        Err(err) => {
                            let _ = tx.send(AgentEvent::Error(format!("compact: {err:#}")));
                            let _ = tx.send(AgentEvent::Finished(history));
                        }
                    }
                });
                return;
            }
            if raw == "/connect" || raw.starts_with("/connect ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let rest = raw.strip_prefix("/connect").unwrap_or_default();
                let provider = rest.trim().to_string();
                let mut state = ConnectState::new();
                if !provider.is_empty() {
                    let name = resolve_provider_choice(&provider);
                    // A stored credential turns a login into a switch, so
                    // moving between logged-in providers never asks for the
                    // key again.
                    if state.is_connected(&name) {
                        match switch_provider(app, config, &name) {
                            Ok(name) => {
                                sync_usage_bar(app, config, usage_tx);
                                app.items.push(ChatItem::Info(format!(
                                    "logged in to {} · model {}",
                                    crate::auth::provider_label(&name),
                                    config.model
                                )));
                                app.status = app.t("tui.status.Ready").to_string();
                            }
                            Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
                        }
                        return;
                    }
                    state.step = ConnectStep::Key { provider: name };
                }
                app.connect = Some(state);
                app.status = app.t("tui.status.Connecting").to_string();
                return;
            }
            if raw == "/logout" || raw.starts_with("/logout ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let requested = raw.strip_prefix("/logout").unwrap_or_default().trim();
                let provider = if requested.is_empty() {
                    config.provider.clone()
                } else {
                    crate::auth::canonical_provider(requested)
                };
                if provider.is_empty() {
                    app.items.push(ChatItem::Info(
                        app.t("terminal.message.NoProviderConnectedRunConnectToAddOne")
                            .to_string(),
                    ));
                    return;
                }
                let active = crate::auth::canonical_provider(&config.provider) == provider;
                match logout_provider(&provider) {
                    Ok(true) => {
                        if active {
                            let message = logout_active_provider(app, config, &provider);
                            app.items.push(ChatItem::Info(message));
                        } else {
                            app.items.push(ChatItem::Info(format!(
                                "logged out of {provider} — still using {}",
                                config.provider
                            )));
                        }
                        app.available_providers = available_providers(config);
                        app.status = app.t("tui.status.Ready").to_string();
                        sync_usage_bar(app, config, usage_tx);
                    }
                    Ok(false) => app.items.push(ChatItem::Info(format!(
                        "no stored credentials for {provider}"
                    ))),
                    Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
                }
                return;
            }
            if raw == "/mcp" {
                app.clear_input();
                refresh_suggestions(app, config);
                app.status = app.t("tui.status.CheckingMcpServers").to_string();
                app.show_progress(app.t("ui.checkingMCPServers"));
                let mcp = Arc::clone(mcp);
                let tx = mcps_tx.clone();
                tokio::spawn(async move {
                    let _ = tx.send(mcp.statuses().await);
                });
                return;
            }
            if raw == "/marketplaces" {
                app.clear_input();
                refresh_suggestions(app, config);
                match crate::plugin_registry::marketplace_overview() {
                    Ok(all) => {
                        app.marketplaces = Some(MarketplacesState::ready(all));
                        app.status = app.t("tui.status.Marketplaces").to_string();
                    }
                    Err(err) => app
                        .items
                        .push(ChatItem::Error(format!("marketplaces: {err:#}"))),
                }
                return;
            }
            if names_command(&raw, "/plugins") {
                app.clear_input();
                refresh_suggestions(app, config);
                let args = raw.strip_prefix("/plugins").unwrap_or_default().trim();
                let (verb, rest) = match args.split_once(char::is_whitespace) {
                    Some((verb, rest)) => (verb, rest.trim()),
                    None => (args, ""),
                };
                match verb {
                    "" | "list" => {
                        app.status = app.t("tui.status.LoadingPlugins").to_string();
                        app.show_progress(app.t("ui.loadingPlugins"));
                        let tx = listings_tx.clone();
                        tokio::task::spawn_blocking(move || {
                            let result = plugins_listing().map_err(|err| format!("{err:#}"));
                            let _ = tx.send(result);
                        });
                    }
                    "install" => {
                        if rest.is_empty() {
                            app.items.push(ChatItem::Error(
                                "usage: /plugins install <name>[@marketplace]".to_string(),
                            ));
                            return;
                        }
                        let (name, marketplace) = crate::plugin_registry::split_ref(rest);
                        app.status = app.tf("terminal.notice.InstallingPluginName", &[("name", &name)]);
                        let tx = plugins_tx.clone();
                        tokio::spawn(async move {
                            let result = crate::plugin_registry::install(
                                &name,
                                marketplace.as_deref(),
                            )
                            .await
                            .map_err(|err| format!("{err:#}"));
                            let _ = tx.send(match result {
                                Ok(text) => text,
                                Err(err) => format!("plugin install failed: {err}"),
                            });
                        });
                    }
                    "uninstall" => {
                        if rest.is_empty() {
                            app.items.push(ChatItem::Error(
                                "usage: /plugins uninstall <name>".to_string(),
                            ));
                            return;
                        }
                        match crate::plugin_registry::uninstall(rest) {
                            Ok(text) => app.items.push(ChatItem::Info(text)),
                            Err(err) => app.items.push(ChatItem::Error(format!("plugin: {err:#}"))),
                        }
                    }
                    "enable" | "disable" => {
                        if rest.is_empty() {
                            app.items
                                .push(ChatItem::Error(format!("usage: /plugins {verb} <name>")));
                            return;
                        }
                        match crate::plugin_registry::set_enabled(rest, verb == "enable") {
                            Ok(text) => app.items.push(ChatItem::Info(text)),
                            Err(err) => app.items.push(ChatItem::Error(format!("plugin: {err:#}"))),
                        }
                    }
                    "marketplace" => {
                        let (sub, sub_rest) = match rest.split_once(char::is_whitespace) {
                            Some((sub, rest)) => (sub, rest.trim()),
                            None => (rest, ""),
                        };
                        match sub {
                            "list" => match crate::plugin_registry::list_marketplaces() {
                                Ok(text) => app.items.push(ChatItem::Info(text)),
                                Err(err) => {
                                    app.items.push(ChatItem::Error(format!("plugin: {err:#}")))
                                }
                            },
                            "add" => {
                                if sub_rest.is_empty() {
                                    app.items.push(ChatItem::Error(
                                        "usage: /plugins marketplace add <url|path>".to_string(),
                                    ));
                                    return;
                                }
                                app.status = app.tf("terminal.notice.AddingMarketplaceSubRest", &[("sub_rest", sub_rest)]);
                                let source = sub_rest.to_string();
                                let tx = plugins_tx.clone();
                                tokio::spawn(async move {
                                    let result = crate::plugin_registry::add_marketplace(&source)
                                        .await
                                        .map_err(|err| format!("{err:#}"));
                                    let _ = tx.send(match result {
                                        Ok(text) => text,
                                        Err(err) => format!("marketplace add failed: {err}"),
                                    });
                                });
                            }
                            "update" => {
                                if sub_rest.is_empty() {
                                    app.items.push(ChatItem::Error(
                                        "usage: /plugins marketplace update <name>".to_string(),
                                    ));
                                    return;
                                }
                                app.status = app.tf("terminal.notice.UpdatingMarketplaceSubRest", &[("sub_rest", sub_rest)]);
                                let name = sub_rest.to_string();
                                let tx = plugins_tx.clone();
                                tokio::spawn(async move {
                                    let result = crate::plugin_registry::update_marketplace(&name)
                                        .await
                                        .map_err(|err| format!("{err:#}"));
                                    let _ = tx.send(match result {
                                        Ok(text) => text,
                                        Err(err) => format!("marketplace update failed: {err}"),
                                    });
                                });
                            }
                            "remove" => {
                                if sub_rest.is_empty() {
                                    app.items.push(ChatItem::Error(
                                        "usage: /plugins marketplace remove <name>".to_string(),
                                    ));
                                    return;
                                }
                                match crate::plugin_registry::remove_marketplace(sub_rest) {
                                    Ok(text) => app.items.push(ChatItem::Info(text)),
                                    Err(err) => {
                                        app.items.push(ChatItem::Error(format!("plugin: {err:#}")))
                                    }
                                }
                            }
                            _ => app.items.push(ChatItem::Error(
                                "usage: /plugins marketplace <list|add <url|path>|update <name>|remove <name>>"
                                    .to_string(),
                            )),
                        }
                    }
                    _ => app.items.push(ChatItem::Error(
                        "usage: /plugins [list] · install <name>[@mp] · uninstall <name> · enable|disable <name> · marketplace <list|add|update|remove>"
                            .to_string(),
                    )),
                }
                return;
            }
            if raw == "/notify" || raw.starts_with("/notify ") {
                app.clear_input();
                refresh_suggestions(app, config);
                handle_notify_command(app, config, &raw);
                return;
            }
            if raw == "/permissions" || raw.starts_with("/permissions ") {
                app.clear_input();
                refresh_suggestions(app, config);
                handle_permissions_command(
                    app,
                    config,
                    approvals,
                    cwd,
                    &raw,
                    &Config::config_path(),
                );
                return;
            }
            if raw == "/usage" || raw.starts_with("/usage ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let rest = raw.strip_prefix("/usage").unwrap_or_default().trim();
                app.items.push(ChatItem::Info(usage_summary(app)));
                if !rest.is_empty() {
                    // `/usage` reports rather than configures, so the spelling that
                    // used to configure the bar is named instead of guessed at.
                    app.items.push(ChatItem::Info(
                        "usage: /usage takes no arguments — the Portkey spend bar is /spend"
                            .to_string(),
                    ));
                }
                return;
            }
            if raw == "/spend" {
                app.clear_input();
                refresh_suggestions(app, config);
                app.usage_modal = Some(UsageState::new(app.usage_settings.clone()));
                return;
            }
            if raw.starts_with("/spend ") {
                app.clear_input();
                refresh_suggestions(app, config);
                handle_spend_command(app, config, &raw, usage_tx);
                return;
            }
            if raw == "/updates" || raw.starts_with("/updates ") {
                app.clear_input();
                refresh_suggestions(app, config);
                handle_updates_command(app, cwd, &raw, update_tx);
                return;
            }
            if raw == "/models" || raw.starts_with("/models ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let providers = model_providers(config);
                if providers.is_empty() {
                    app.items.push(ChatItem::Error(
                        app.t("terminal.message.NoProviderConnectedRunConnectToAddAnApiKey")
                            .to_string(),
                    ));
                    return;
                }
                let filter = raw
                    .strip_prefix("/models")
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                let provider = crate::auth::canonical_provider(&config.provider);
                let mut state = ModelsState::loading(
                    provider,
                    config.model.clone(),
                    config.default_model.clone(),
                );
                state.filter = filter;
                app.models = Some(state);
                app.status = app.t("tui.status.LoadingModels").to_string();
                let tx = models_tx.clone();
                tokio::spawn(async move {
                    let fetched = futures::future::join_all(providers.into_iter().map(
                        |(name, provider_config)| async move {
                            let models = LlmClient::new(provider_config)
                                .refresh_models()
                                .await
                                .map_err(|err| format!("{err:#}"));
                            (name, models)
                        },
                    ))
                    .await;
                    let mut catalogs = ModelCatalogs::default();
                    for (name, models) in fetched {
                        match models {
                            Ok(models) => catalogs.choices.extend(
                                models
                                    .into_iter()
                                    .map(|model| ModelChoice::new(name.clone(), model)),
                            ),
                            Err(err) => catalogs.errors.push(format!("{name}: {err}")),
                        }
                    }
                    let _ = tx.send(catalogs);
                });
                return;
            }
            if raw == "/help" {
                app.clear_input();
                refresh_suggestions(app, config);
                app.items.push(ChatItem::Info(help_text(config, app.lang)));
                return;
            }
            if raw == "/clone" {
                app.clear_input();
                refresh_suggestions(app, config);
                if app.busy {
                    return;
                }
                match session.as_ref().map_or_else(
                    || SessionLog::fork(cwd, &app.history),
                    |source| source.fork_context(cwd, app.history.len()),
                ) {
                    Ok(log) => {
                        app.items.push(ChatItem::Info(format!(
                            "cloned session into {} ({} messages)",
                            log.id(),
                            app.history.len()
                        )));
                        *session = Some(log);
                    }
                    Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
                }
                return;
            }
            if raw == "/fork" || raw.starts_with("/fork ") {
                app.clear_input();
                refresh_suggestions(app, config);
                if app.busy {
                    return;
                }
                let requested = raw
                    .strip_prefix("/fork")
                    .unwrap_or_default()
                    .trim()
                    .parse::<usize>()
                    .ok();
                match requested {
                    Some(index) => fork_session(app, config, cwd, session, rx, index),
                    None => {
                        for (position, message) in user_messages(&app.history) {
                            let preview: String = message.chars().take(72).collect();
                            app.items
                                .push(ChatItem::Info(format!("{position}. {preview}")));
                        }
                        app.items.push(ChatItem::Info(
                            "use /fork <n> to branch from a user message".to_string(),
                        ));
                    }
                }
                return;
            }
            if raw == "/tree" || raw.starts_with("/tree ") {
                app.clear_input();
                refresh_suggestions(app, config);
                if app.busy {
                    return;
                }
                let requested = raw
                    .strip_prefix("/tree")
                    .unwrap_or_default()
                    .trim()
                    .parse::<usize>()
                    .ok();
                match requested {
                    Some(index) => branch_in_place(app, config, session, rx, index),
                    None => {
                        for (position, message) in user_messages(&app.history) {
                            let preview: String = message.chars().take(72).collect();
                            app.items
                                .push(ChatItem::Info(format!("{position}. {preview}")));
                        }
                        app.items.push(ChatItem::Info(
                            "use /tree <n> to branch there (the abandoned path is summarized) \
                             or /clone to duplicate"
                                .to_string(),
                        ));
                    }
                }
                return;
            }
            if raw == "/new" {
                app.clear_input();
                refresh_suggestions(app, config);
                if app.busy {
                    return;
                }
                app.history.clear();
                app.items.clear();
                app.tokens_in = 0;
                app.tokens_out = 0;
                app.tokens_cache_read = 0;
                app.tokens_cache_write = 0;
                app.cost = 0.0;
                app.cache_hit_rate = None;
                app.context_used = 0;
                app.invalidate_render_cache();
                app.steering = crate::agent::Steering::new();
                app.follow_ups = crate::agent::Steering::new();
                app.queued_attachments.clear();
                // The log is written when the first message is (see
                // `ensure_session`), so a session opened and left without one
                // never becomes a row in the picker with nothing to resume.
                *session = None;
                app.session_name = None;
                app.items.push(ChatItem::Info(
                    app.t("terminal.message.NewSessionTheNextMessageStartsIt")
                        .to_string(),
                ));
                return;
            }
            if raw == "/session" {
                app.clear_input();
                refresh_suggestions(app, config);
                if app.busy {
                    return;
                }
                match SessionLog::list(cwd) {
                    Ok(sessions) if sessions.is_empty() => {
                        app.items.push(ChatItem::Info(
                            app.t("terminal.message.NoSessionsForThisProjectYet")
                                .to_string(),
                        ));
                    }
                    Ok(sessions) => {
                        let count = sessions.len();
                        app.sessions = Some(SessionsState::ready(sessions));
                        app.status = app.tf(
                            "terminal.notice.CountSessionSPickOne",
                            &[("count", &count.to_string())],
                        );
                    }
                    Err(err) => app.items.push(ChatItem::Error(format!("session: {err:#}"))),
                }
                return;
            }
            if raw == "/status" {
                app.clear_input();
                refresh_suggestions(app, config);
                app.items
                    .push(ChatItem::Info(session_info(session, &app.history)));
                return;
            }
            if raw == "/name" || raw.starts_with("/name ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let name = raw.strip_prefix("/name").unwrap_or_default().trim();
                if name.is_empty() {
                    app.items
                        .push(ChatItem::Error("usage: /name <name>".into()));
                    return;
                }
                let log = match ensure_session(session, cwd) {
                    Ok(log) => log,
                    Err(err) => {
                        app.items.push(ChatItem::Error(format!("session: {err:#}")));
                        return;
                    }
                };
                match log.set_name(name) {
                    Ok(()) => app.items.push(ChatItem::Info(
                        app.tf("terminal.notice.SessionNamedName", &[("name", name)]),
                    )),
                    Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
                }
                return;
            }
            if raw == "/model" || raw.starts_with("/model ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let requested = raw.strip_prefix("/model").unwrap_or_default().trim();
                if requested.is_empty() {
                    app.items.push(ChatItem::Info(format!(
                        "model: {} ({}); usage: /model <id>",
                        config.model, config.provider
                    )));
                    return;
                }
                let mut selected = config.clone();
                selected.apply_login_options(requested, "", "");
                if let Err(err) = selected.persist_selection_at(&Config::config_path()) {
                    app.items.push(ChatItem::Error(format!("{err:#}")));
                    return;
                }
                *config = selected;
                apply_model_state(app, config);
                if let Some(log) = session.as_ref() {
                    let _ = log.append_model_change(&config.provider, &config.model);
                    let _ = log.append_thinking_level(config.reasoning.label());
                }
                app.items.push(ChatItem::Info(app.tf(
                    "terminal.notice.ModelSetToRequested",
                    &[("requested", requested)],
                )));
                return;
            }
            if raw == "/reasoning" || raw.starts_with("/reasoning ") {
                app.clear_input();
                refresh_reasoning(config);
                apply_model_state(app, config);
                refresh_suggestions(app, config);
                let requested = raw.strip_prefix("/reasoning").unwrap_or_default().trim();
                if !config.supports_reasoning() && requested != "auto" {
                    app.items.push(ChatItem::Info(
                        "No configurable effort metadata advertised for this model.".into(),
                    ));
                    return;
                }
                if requested.is_empty() {
                    let mut names = vec!["auto".to_string()];
                    names.extend(
                        config
                            .reasoning_levels()
                            .iter()
                            .map(|level| level.label().to_string()),
                    );
                    app.items.push(ChatItem::Info(format!(
                        "thinking: {}; usage: /reasoning <{}>",
                        config.reasoning.label(),
                        names.join("|")
                    )));
                    return;
                }
                match crate::config::Reasoning::parse(requested) {
                    Some(level) if level != Reasoning::Auto && !config.supports_reasoning() => {
                        app.items.push(ChatItem::Error(
                            app.t("terminal.message.ThisModelHasNoConfigurableReasoningEffort")
                                .into(),
                        ));
                    }
                    Some(level) => {
                        if let Err(error) = Config::set_reasoning_at(&Config::config_path(), level)
                        {
                            app.items.push(ChatItem::Error(format!(
                                "Could not save reasoning: {error:#}"
                            )));
                            return;
                        }
                        config.reasoning = level;
                        if let Some(log) = session.as_ref() {
                            let _ = log.append_thinking_level(level.label());
                        }
                        let effective = config.effective_reasoning();
                        let note = if effective != level {
                            format!(" (model uses {})", effective.label())
                        } else {
                            String::new()
                        };
                        app.items.push(ChatItem::Info(format!(
                            "thinking set to {}{note}",
                            level.label()
                        )));
                    }
                    None => app.items.push(ChatItem::Error(format!(
                        "unknown thinking level `{requested}`",
                    ))),
                }
                return;
            }
            if raw == "/theme" || raw.starts_with("/theme ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let requested = raw.strip_prefix("/theme").unwrap_or_default().trim();
                if requested.is_empty() {
                    let names = crate::theme::names(cwd);
                    app.items.push(ChatItem::Info(format!(
                        "theme: {}; available: {}",
                        app.theme.name,
                        names.join(", ")
                    )));
                    return;
                }
                let theme = crate::theme::load(cwd, requested);
                if !crate::theme::names(cwd).iter().any(|n| n == requested) {
                    app.items.push(ChatItem::Error(app.tf(
                        "terminal.notice.UnknownThemeRequested",
                        &[("requested", requested)],
                    )));
                    return;
                }
                app.theme = theme;
                app.invalidate_render_cache();
                app.items.push(ChatItem::Info(app.tf(
                    "terminal.notice.ThemeSetToRequested",
                    &[("requested", requested)],
                )));
                return;
            }
            if raw == "/language" || raw.starts_with("/language ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let requested = raw.strip_prefix("/language").unwrap_or_default().trim();
                handle_language_command(app, requested);
                return;
            }
            if raw == "/trust" || raw.starts_with("/trust ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let requested = raw.strip_prefix("/trust").unwrap_or_default().trim();
                let mut store = crate::trust::TrustStore::load().unwrap_or_default();
                if requested == "show" {
                    let decision = store.decision(trust_cwd);
                    app.items.push(ChatItem::Info(format!(
                        "project trust: {}\ndefault: {}",
                        match decision {
                            Some(true) => "trusted".to_string(),
                            Some(false) => "declined".to_string(),
                            None => app.t("terminal.message.NoSavedDecision").to_string(),
                        },
                        config.default_project_trust.label()
                    )));
                    return;
                }
                let trusted = !matches!(requested, "off" | "no" | "deny" | "never");
                store.set(trust_cwd, trusted);
                match store.save() {
                    Ok(()) => {
                        config.trusted = trusted;
                        config.reload_ecosystem(cwd);
                        app.items.push(ChatItem::Info(if trusted {
                            app.t("terminal.message.SavedTrustDecisionTrusted")
                                .to_string()
                        } else {
                            app.t("terminal.message.SavedTrustDecisionDeclined")
                                .to_string()
                        }));
                    }
                    Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
                }
                return;
            }
            if raw == "/reload" {
                app.clear_input();
                match Config::load(
                    cwd,
                    None,
                    None,
                    None,
                    Some(config.reasoning.label().to_string()),
                ) {
                    Ok(mut reloaded) => {
                        reloaded.trusted = config.trusted;
                        reloaded.load_context_files = config.load_context_files;
                        reloaded.reload_ecosystem(cwd);
                        *config = reloaded;
                        refresh_suggestions(app, config);
                        app.items.push(ChatItem::Info(
                            app.t("terminal.message.ReloadedConfigCommandsAndSkills")
                                .into(),
                        ));
                    }
                    Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
                }
                return;
            }
            if raw == "/hotkeys" {
                app.clear_input();
                refresh_suggestions(app, config);
                app.items.push(ChatItem::Info(hotkeys_text(app.lang)));
                return;
            }
            if raw == "/export" || raw.starts_with("/export ") {
                app.clear_input();
                refresh_suggestions(app, config);
                let target = raw.strip_prefix("/export").unwrap_or_default().trim();
                match export_session(session, &app.history, cwd, target) {
                    Ok(path) => app
                        .items
                        .push(ChatItem::Info(format!("exported to {}", path.display()))),
                    Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
                }
                return;
            }
            let init = raw == "/init";
            if let Some(unknown) = crate::commands::unknown_slash(config, &raw) {
                app.clear_input();
                refresh_suggestions(app, config);
                app.items
                    .push(ChatItem::Error(crate::commands::unknown_slash_notice(
                        app.lang, &unknown,
                    )));
                return;
            }
            app.clear_input();
            refresh_suggestions(app, config);
            if config.api_key.trim().is_empty() {
                app.items.push(ChatItem::Error(
                    app.t("terminal.message.NoProviderConnectedRunConnectToAddAnApiKey")
                        .to_string(),
                ));
                return;
            }
            let resolved = if init {
                None
            } else {
                config.resolve_command(&raw)
            };
            let prompt = if init {
                init_prompt()
            } else {
                resolved
                    .as_ref()
                    .map(|command| command.prompt.clone())
                    .unwrap_or_else(|| raw.clone())
            };
            let command_agent = resolved.as_ref().and_then(|command| command.agent.clone());
            let subtask = resolved.as_ref().is_some_and(|command| command.subtask);

            if subtask && command_agent.is_none() {
                app.items.push(ChatItem::Error(
                    app.t("terminal.message.SubtaskCommandRequiresAnAgentInItsFrontmatter")
                        .to_string(),
                ));
                return;
            }
            if let Some(name) = &command_agent {
                match config.ecosystem.agent(name) {
                    None => {
                        app.items.push(ChatItem::Error(
                            app.tf("terminal.notice.UnknownAgentName", &[("name", name)]),
                        ));
                        return;
                    }
                    Some(agent) if subtask && agent.mode == AgentMode::Primary => {
                        app.items.push(ChatItem::Error(format!(
                            "agent `{name}` is primary and cannot run as a subagent"
                        )));
                        return;
                    }
                    Some(_) => {}
                }
            }

            let attachments = app.take_attachments();
            let mut names: Vec<String> = attachments.iter().map(Attachment::display).collect();
            let mut parts: Vec<ContentPart> = attachments
                .into_iter()
                .map(|attachment| attachment.part)
                .collect();
            for path in media::referenced_attachments(&raw, cwd) {
                match media::load_attachment(&path) {
                    Ok(part) => {
                        names.push(path.display().to_string());
                        parts.push(part);
                    }
                    Err(err) => app
                        .items
                        .push(ChatItem::Error(format!("attachment: {err:#}"))),
                }
            }
            let user = if parts.is_empty() {
                Message::user(prompt.clone())
            } else {
                Message::user_parts(prompt.clone(), parts)
            };

            let log = match ensure_session(session, cwd) {
                Ok(log) => log,
                Err(err) => {
                    app.items.push(ChatItem::Error(format!("session: {err:#}")));
                    return;
                }
            };
            if let Err(err) = log.append(&user) {
                app.items.push(ChatItem::Error(format!("session: {err:#}")));
                return;
            }
            app.items.push(ChatItem::User(sent_message(&raw, &names)));
            app.history.push(user);
            app.busy = true;
            app.busy_since = Some(std::time::Instant::now());
            app.auto_scroll = true;
            app.close_assistant();
            app.notify_on_finish = true;
            app.status = app.t("tui.status.Thinking").to_string();

            let (tx, new_rx) = unbounded_channel();
            *rx = Some(new_rx);
            refresh_reasoning(config);
            let config = config.clone();
            let cwd = cwd.to_path_buf();
            let history = app.history.clone();
            let approve = approvals.approver(&cwd, tx.clone(), app.steering.clone());
            let runtime = Runtime {
                mcp: Arc::clone(mcp),
                selected_mcp_tools: Default::default(),
                plugins: Arc::clone(plugins),
                session: session.clone().map(Arc::new),
                snapshots: snapshots.cloned(),
                approve,
                // The terminal answers approvals but not questions, so `ask` is
                // left out of its tool list rather than offered and then
                // answered by nobody.
                ask: None,
                steering: app.steering.clone(),
                follow_ups: app.follow_ups.clone(),
                steering_mode: config.steering_mode,
                follow_up_mode: config.follow_up_mode,
                cancel: crate::agent::Cancel::new(),
                cache_warm: None,
            };
            tokio::spawn(async move {
                if subtask {
                    let agent_name = command_agent.unwrap_or_default();
                    agent::run_subagent(config, cwd, history, agent_name, prompt, tx, runtime)
                        .await;
                } else {
                    let mut config = config;
                    if let Some(name) = command_agent {
                        config.active_agent = config.ecosystem.agent(&name).cloned();
                    }
                    let mut runtime = runtime;
                    // Keep this conversation's prompt cache warm between turns,
                    // the way the desktop harness and rpc mode do.
                    runtime.cache_warm = Some(crate::agent::WarmContext {
                        config: config.clone(),
                        cwd: cwd.clone(),
                        session: runtime
                            .session
                            .as_ref()
                            .map(|session| session.id().to_string()),
                    });
                    agent::run(config, cwd, history, tx, runtime).await;
                }
            });
        }
        KeyCode::Char('v') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            start_clipboard_paste(app, paste_tx, media::clipboard_paste);
        }
        KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            let half = (app.view_height / 2).max(1);
            app.scroll_up(half);
        }
        KeyCode::Char('d') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            let half = (app.view_height / 2).max(1);
            app.scroll_down(half);
        }
        KeyCode::Char('a') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if !app.input.is_empty() {
                app.input_home();
                refresh_suggestions(app, config);
            }
        }
        KeyCode::Char('y') if key.modifiers.contains(KeyModifiers::CONTROL) => app.scroll_up(1),
        KeyCode::Char('e') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if app.input.is_empty() {
                app.scroll_down(1);
            } else {
                app.input_end();
                refresh_suggestions(app, config);
            }
        }
        KeyCode::Char('g') if key.modifiers.contains(KeyModifiers::CONTROL) => app.scroll_to_top(),
        KeyCode::Char(ch) => {
            app.insert_input(&ch.to_string());
            app.history_index = None;
            app.auto_scroll = true;
            refresh_suggestions(app, config);
        }
        KeyCode::Backspace => {
            app.input_backspace();
            app.history_index = None;
            refresh_suggestions(app, config);
        }
        KeyCode::Left => {
            app.input_cursor_left();
            refresh_suggestions(app, config);
        }
        KeyCode::Right => {
            app.input_cursor_right();
            refresh_suggestions(app, config);
        }
        KeyCode::Tab if !app.suggestions.is_empty() => {
            if complete_suggestion(app) {
                refresh_suggestions(app, config);
            }
        }
        KeyCode::Up => {
            if !app.suggestions.is_empty() {
                app.suggestion_index = app.suggestion_index.saturating_sub(1);
            } else if !app.input_history.is_empty() {
                app.history_prev();
                refresh_suggestions(app, config);
            }
        }
        KeyCode::Down => {
            if !app.suggestions.is_empty() {
                let last = app.suggestions.len().saturating_sub(1);
                app.suggestion_index = (app.suggestion_index + 1).min(last);
            } else if app.history_index.is_some() {
                app.history_next();
                refresh_suggestions(app, config);
            }
        }
        KeyCode::PageUp => app.scroll_up(app.page_step()),
        KeyCode::PageDown => app.scroll_down(app.page_step()),
        KeyCode::Home => app.scroll_to_top(),
        KeyCode::End => app.scroll_to_bottom(),
        _ => {}
    }
}

fn escape_action(app: &mut App) {
    app.clear_input();
}

/// What the typed answer to a tool approval accepts, in the language the run
/// draws.
fn approval_hint(app: &App) -> &'static str {
    app.t("tui.approvalHint")
}

/// Maps what the user typed into the answer field to a decision: `y`/`a`/`n`
/// (or the words) answer it, and any other text refuses the tool with that text
/// as guidance for the agent. `None` means nothing to answer with — an empty
/// line keeps the request open.
fn parse_approval_answer(input: &str) -> Option<Decision> {
    let text = input.trim();
    if text.is_empty() {
        return None;
    }
    let lowered = text.to_ascii_lowercase();
    let word = match lowered.as_str() {
        "y" => "yes",
        "a" => "always",
        "n" => "no",
        other => other,
    };
    Some(
        Decision::parse(word, None).unwrap_or_else(|| Decision::Deny {
            message: Some(text.to_string()),
        }),
    )
}

/// Answers the waiting tool with what was typed. An empty line is not an
/// answer, so the request stays open with the hint.
fn answer_approval_input(app: &mut App, approvals: &ApprovalBroker, typed: &str) {
    match parse_approval_answer(typed) {
        Some(decision) => answer_approval(app, approvals, decision),
        None => {
            let hint = format!("approve: {}", approval_hint(app));
            app.show_status(hint)
        }
    }
}

/// Sends the answer for the tool that is waiting and records it in the
/// transcript. The broker routes the id back to the request that emitted it, so
/// an answer for a request that already timed out is dropped rather than applied
/// to the next one.
fn answer_approval(app: &mut App, approvals: &ApprovalBroker, decision: Decision) {
    let Some(pending) = app.pending_approval.take() else {
        return;
    };
    app.clear_input();
    app.auto_scroll = true;
    let outcome = match &decision {
        Decision::Once => format!("allowed `{}` once", pending.tool),
        Decision::Always => format!("always allowed `{}` in this project", pending.tool),
        Decision::Deny {
            message: Some(reason),
        } => format!("denied `{}` — told the agent: {reason}", pending.tool),
        Decision::Deny { message: None } => format!("denied `{}`", pending.tool),
    };
    app.status = match &decision {
        Decision::Deny { .. } => app.t("terminal.message.Denied").to_string(),
        _ => app.t("tui.status.Thinking").to_string(),
    };
    if approvals.answer(pending.id, decision) {
        app.items.push(ChatItem::Info(outcome));
    } else {
        app.items.push(ChatItem::Error(format!(
            "`{}` was no longer waiting for an answer; it was denied when the prompt timed out",
            pending.tool
        )));
    }
}

/// The instruction sent to the agent by the `/init` command.
fn init_prompt() -> String {
    "Initialize this project's AGENTS.md file.\n\n\
     Analyze the repository to understand its structure, build/lint/test commands and \
     conventions. Then create AGENTS.md at the project root, or update it in place if it \
     already exists — never blindly replace existing content.\n\n\
     Read key files first (README, manifests, CI config, and any existing AGENTS.md or \
     CLAUDE.md), then cover the things future agent sessions need most:\n\
     - build, lint and test commands\n\
     - command order and focused verification steps when they matter\n\
     - architecture and repo structure that is not obvious from filenames alone\n\
     - project-specific conventions, setup quirks and operational gotchas\n\
     - references to existing instruction sources such as Cursor or Copilot rules\n\n\
     Keep it concise and specific to this project. When done, report what you wrote."
        .to_string()
}

/// The model's context window, used to show a Pi-style context percentage.
fn context_limit(config: &Config) -> u64 {
    config.context_window()
}

fn session_context_limit(config: &Config, log: Option<&SessionLog>) -> u64 {
    let configured = context_limit(config);
    log.and_then(|log| log.context_window(&config.provider, &config.model))
        .map_or(configured, |learned| configured.min(learned))
}

/// Providers with a stored credential plus the active one. Pi shows the provider
/// in the footer only when more than one is available.
fn available_providers(config: &Config) -> usize {
    let mut names: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    if let Ok(store) = crate::auth::AuthStore::load() {
        names.extend(store.entries.keys().cloned());
    }
    if !config.api_key.trim().is_empty() {
        names.insert(config.provider.clone());
    }
    names.len().max(1)
}

/// The `/help` rows for the commands only the terminal has: the left cell as it
/// is shown and the description beside it. Nothing here is shared with the other
/// front-ends, so nothing here can drift out of the catalog.
const TERMINAL_HELP_ROWS: &[(&str, &str, &str)] = &[
    (
        "/hotkeys",
        "terminal.help.hotkeys",
        "Show the keyboard shortcuts",
    ),
    ("/exit", "terminal.help.exit", "Quit Oxide"),
    (
        "/<skill>",
        "terminal.help.skill",
        "Load a skill by name (also written /skill:<name>)",
    ),
    (
        "/name <name>",
        "terminal.help.name",
        "Name the current session",
    ),
    (
        "/status",
        "terminal.help.status",
        "Show this session's file, id, name, and stats",
    ),
    (
        "/tree [n]",
        "terminal.help.tree",
        "List branch points, or branch at message n",
    ),
    (
        "/fork [n]",
        "terminal.help.fork",
        "Branch a new session from message n",
    ),
    (
        "/clone",
        "terminal.help.clone",
        "Duplicate the current session",
    ),
    (
        "/export [file]",
        "terminal.help.export",
        "Export the session to HTML",
    ),
    (
        "/reload",
        "terminal.help.reload",
        "Reload config, commands, and skills",
    ),
    (
        "/models [filter]",
        "terminal.help.models",
        "List models from every logged-in provider",
    ),
    (
        "/plugins [list|install|uninstall|enable|disable|marketplace]",
        "terminal.help.plugins",
        "Manage plugins and marketplaces",
    ),
    (
        "/marketplaces [list|add|update|remove]",
        "terminal.help.marketplaces",
        "Browse, add, and remove plugin marketplaces",
    ),
    (
        "/notify [on|off]",
        "terminal.help.notify",
        "Show or set completion notifications (sound too)",
    ),
    (
        "/spend [on|off]",
        "terminal.help.spend",
        "Configure the Portkey spend bar (dialog)",
    ),
    (
        "/updates [on|off]",
        "terminal.help.updates",
        "Check for a newer release at launch; show the last one seen",
    ),
    (
        "/undo, /redo",
        "terminal.help.undo",
        "Revert or reapply the agent's file changes",
    ),
    (
        "/compact [focus]",
        "terminal.help.compact",
        "Summarize older context, optionally with a focus",
    ),
    (
        "/copy [all]",
        "terminal.help.copy",
        "Copy the last assistant message, or the whole transcript",
    ),
];

fn help_text(config: &Config, lang: crate::i18n::Language) -> String {
    // The catalog's rows first — the names, argument hints and descriptions the
    // desktop app's palette and the panel's menu show too — then the commands
    // only the terminal has. One spelling per command, the catalog's.
    let mut rows: Vec<(String, String)> = crate::commands::localized_builtin_entries(lang)
        .into_iter()
        .filter(|entry| entry.front_ends.contains(&"terminal"))
        .collect::<Vec<_>>()
        .into_iter()
        .map(|entry| {
            let left = match &entry.arguments {
                Some(arguments) => format!("/{} <{}>", entry.name, arguments),
                None => format!("/{}", entry.name),
            };
            (left, entry.description)
        })
        .collect();
    rows.extend(TERMINAL_HELP_ROWS.iter().map(|(left, key, _description)| {
        (left.to_string(), crate::i18n::t(lang, key).to_string())
    }));
    let width = rows
        .iter()
        .map(|(left, _)| left.chars().count())
        .max()
        .unwrap_or(0)
        .max(22);
    let mut lines = vec![crate::i18n::t(lang, "tui.helpTitle").to_string()];
    lines.extend(
        rows.iter()
            .map(|(left, description)| format!("  {left:<width$}  {description}")),
    );
    lines.push(crate::i18n::tf(
        lang,
        "tui.helpKeys",
        &[("key", dequeue_key_label())],
    ));
    if !config.ecosystem.commands.is_empty() {
        let names: Vec<String> = config
            .ecosystem
            .commands
            .iter()
            .map(|command| format!("/{}", command.name))
            .collect();
        lines.push(format!("commands: {}", names.join(", ")));
    }
    if !config.ecosystem.agents.is_empty() {
        let names: Vec<&str> = config
            .ecosystem
            .agents
            .iter()
            .map(|agent| agent.name.as_str())
            .collect();
        lines.push(format!("agents: {}", names.join(", ")));
    }
    if !config.ecosystem.skills.is_empty() {
        let names: Vec<&str> = config
            .ecosystem
            .skills
            .iter()
            .map(|skill| skill.name.as_str())
            .collect();
        lines.push(format!("skills: {}", names.join(", ")));
    }
    lines.join("\n")
}

/// Removes a stored credential, returning whether one existed.
fn logout_provider(provider: &str) -> Result<bool> {
    let mut store = crate::auth::AuthStore::load()?;
    if store.remove(provider) {
        store.save()?;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// The command that installs a newer release of the CLI for this
/// installation, or `None` when there is nothing to install into: a
/// `target/debug` build or a distribution package is not a released install,
/// and a notice telling it to update would be wrong.
fn update_notice_command() -> Option<&'static str> {
    let executable = std::env::current_exe().ok()?;
    match crate::install::detect_install_method(&executable) {
        InstallMethod::Cargo | InstallMethod::Prebuilt => Some("oxide update"),
        // `oxide update` hands a Homebrew install to the package manager.
        InstallMethod::Homebrew => Some("brew upgrade oxide"),
        InstallMethod::Unknown => None,
    }
}

/// The transcript's row for a remembered release this installation can act on:
/// nothing when the version is not newer than this binary, or when `command` is
/// `None` because oxide cannot replace this installation (a `target/debug`
/// build, a distribution package, a binary someone moved).
fn update_item(notice: &update_notice::Notice, command: Option<&'static str>) -> Option<ChatItem> {
    let command = command?;
    notice
        .is_update_for(crate::update::current_version())
        .then(|| ChatItem::Update {
            version: notice.version.clone(),
            command: command.to_string(),
            url: notice.url.clone(),
        })
}

/// Starts the background look for a newer CLI release that a launch makes when
/// the check is on, handing the transcript the answer when it lands. The look
/// never blocks the launch: the release the last one found is sent at once, and
/// a fresh lookup only runs once that answer is old. Returns whether a look was
/// started, which `/updates on` reports.
fn spawn_update_notice(update_tx: &UnboundedSender<update_notice::Notice>, cwd: &Path) -> bool {
    if update_notice_command().is_none() || !update_notice::enabled(cwd) {
        return false;
    }
    let tx = update_tx.clone();
    tokio::spawn(async move {
        let remembered = update_notice::cached(Component::Cli);
        let stale = remembered
            .as_ref()
            .is_none_or(update_notice::Notice::is_stale);
        if let Some(notice) = remembered.clone() {
            let _ = tx.send(notice);
        }
        if !stale {
            return;
        }
        if let Ok(notice) = update_notice::refresh(Component::Cli).await {
            if remembered.as_ref() != Some(&notice) {
                let _ = tx.send(notice);
            }
        }
    });
    true
}

/// Starts the background look for the model catalogs a launch makes when the
/// lookups are on: every provider this machine holds a credential for, so a
/// model gets the window its provider published rather than the built-in
/// table's conservative one, and so switching provider mid-session needs no
/// lookup of its own. Only an answer that changed is handed back, since the
/// remembered windows already reached this run through `Config::load`.
fn spawn_model_catalog(
    catalog_tx: &UnboundedSender<catalog::ModelsByProvider>,
    cwd: &Path,
    provider: &str,
) {
    let tx = catalog_tx.clone();
    let cwd = cwd.to_path_buf();
    let providers = catalog::launch_providers(provider);
    tokio::spawn(async move {
        if let Some(windows) = catalog::refresh_launch(&providers, Some(&cwd)).await {
            let _ = tx.send(windows);
        }
    });
}

/// `/updates [on|off]`: whether a launch looks for a newer release of the CLI,
/// and what the last look found. The notice itself is a line in the transcript
/// (`ChatItem::Update`), which is what the launch's own look paints when it
/// finds one.
fn handle_updates_command(
    app: &mut App,
    cwd: &Path,
    raw: &str,
    update_tx: &UnboundedSender<update_notice::Notice>,
) {
    const HINT: &str = "usage: /updates [on|off]";
    let args = raw.strip_prefix("/updates").unwrap_or_default().trim();
    let notice = update_notice::cached(Component::Cli);

    if args.is_empty() {
        let state = on_off(update_notice::enabled(cwd));
        let seen = match &notice {
            Some(notice) => format!(
                "newest seen {} ({})",
                notice.version,
                relative_time(ui::now_secs(), notice.checked_at)
            ),
            None => app.t("ui.noReleaseSeenYet").to_string(),
        };
        let command = update_notice_command();
        let installable = if command.is_none() {
            "; this installation is not one a release replaces"
        } else {
            ""
        };
        app.items.push(ChatItem::Info(format!(
            "update check: {state}; {seen}{installable}\n{HINT}"
        )));
        if let Some(notice) = notice.as_ref() {
            if let Some(item) = update_item(notice, command) {
                app.items.push(item);
            }
        }
        return;
    }

    match args {
        "on" | "off" => {
            let enabled = args == "on";
            match update_notice::save(enabled) {
                Ok(path) => {
                    let checked = enabled && spawn_update_notice(update_tx, cwd);
                    let tail = match (enabled, checked) {
                        (false, _) => String::new(),
                        (true, true) => "; looking for a newer release…".to_string(),
                        // Nothing to look at: the binary is not one a release
                        // replaces, or the environment turned the check off.
                        (true, false) => {
                            if update_notice_command().is_none() {
                                "; this installation is not one a release replaces".to_string()
                            } else {
                                "; OXIDE_CHECK_FOR_UPDATES turns the check off".to_string()
                            }
                        }
                    };
                    app.items.push(ChatItem::Info(format!(
                        "update check {} (saved to {}){tail}",
                        on_off(enabled),
                        path.display()
                    )));
                }
                Err(err) => app.items.push(ChatItem::Error(format!(
                    "could not save the setting: {err:#}"
                ))),
            }
        }
        _ => app.items.push(ChatItem::Error(format!(
            "unknown /updates option `{args}`\n{HINT}"
        ))),
    }
    app.auto_scroll = true;
}

/// Starts a background fetch of today's and the month's Portkey spend for the
/// configured user. Returns whether a request was started.
fn spawn_usage_refresh(
    config: &Config,
    settings: &crate::portkey_usage::UsageSettings,
    usage_tx: &UnboundedSender<Result<crate::portkey_usage::Snapshot, String>>,
) -> bool {
    let Some(key) = settings.effective_key(config) else {
        return false;
    };
    let settings = settings.clone();
    let key = key.to_string();
    let tx = usage_tx.clone();
    tokio::spawn(async move {
        let result = crate::portkey_usage::spend(&settings, &key)
            .await
            .map_err(|err| format!("{err:#}"));
        let _ = tx.send(result);
    });
    true
}

/// Shows or hides the bar to match the settings and the logged-in provider, and
/// starts a fetch when it first appears. A login (or a provider change) can make
/// an already-enabled bar usable, so this runs after the connect dialog too.
fn sync_usage_bar(
    app: &mut App,
    config: &Config,
    usage_tx: &UnboundedSender<Result<crate::portkey_usage::Snapshot, String>>,
) {
    let wanted = app.usage_settings.enabled && app.usage_settings.available(config);
    match (wanted, app.usage.is_some()) {
        (true, false) => {
            app.usage = Some(crate::portkey_usage::UsageBar::new(&app.usage_settings));
            spawn_usage_refresh(config, &app.usage_settings, usage_tx);
        }
        (false, true) => app.usage = None,
        _ => {}
    }
}

fn handle_language_command(app: &mut App, requested: &str) {
    if requested.is_empty() || requested == "show" {
        let names: Vec<&str> = crate::i18n::Language::ALL
            .iter()
            .map(|language| language.tag())
            .collect();
        app.items.push(ChatItem::Info(app.tf(
            "language.available",
            &[
                (
                    "current",
                    &app.tf("language.current", &[("language", app.lang.tag())]),
                ),
                ("languages", &names.join(", ")),
            ],
        )));
        return;
    }
    match crate::i18n::Language::parse(requested) {
        Some(language) => match crate::i18n::save(language) {
            Ok(()) => {
                app.lang = language;
                app.invalidate_render_cache();
                app.items.push(ChatItem::Info(
                    app.tf("language.changed", &[("language", language.native_label())]),
                ));
            }
            Err(error) => app.items.push(ChatItem::Error(
                app.tf("language.saveError", &[("error", &format!("{error:#}"))]),
            )),
        },
        None => {
            let names: Vec<&str> = crate::i18n::Language::ALL
                .iter()
                .map(|language| language.tag())
                .collect();
            let names = names.join(", ");
            app.items.push(ChatItem::Error(app.tf(
                "language.unknown",
                &[("tag", requested), ("options", &names)],
            )));
        }
    }
}

/// Handles `/notify [on|off]`, `/notify sound [on|off]`, and `/notify test`,
/// persisting the two completion-notification flags to `settings.json`.
fn handle_notify_command(app: &mut App, config: &mut Config, raw: &str) {
    const HINT: &str = "usage: /notify [on|off] · /notify sound [on|off] · /notify test";
    let args = raw.strip_prefix("/notify").unwrap_or_default().trim();
    let mut settings = config.notify;

    if args.is_empty() || args == "status" {
        app.items.push(ChatItem::Info(format!(
            "notifications: {}; sound: {}\n{HINT}",
            on_off(settings.on_complete),
            on_off(settings.sound),
        )));
        return;
    }

    let (verb, rest) = match args.split_once(char::is_whitespace) {
        Some((verb, rest)) => (verb, rest.trim()),
        None => (args, ""),
    };

    let (key, enabled) = match verb {
        "test" => {
            crate::notify::send(
                "Oxide",
                "Test notification — all tasks completed.",
                settings.sound,
            );
            app.items.push(ChatItem::Info(
                app.t("ui.sentATestNotification").to_string(),
            ));
            return;
        }
        "sound" => {
            if rest.is_empty() {
                app.items.push(ChatItem::Info(format!(
                    "notification sound: {}",
                    on_off(settings.sound)
                )));
                return;
            }
            let Some(enabled) = parse_toggle(rest) else {
                app.items.push(ChatItem::Error(format!(
                    "usage: /notify sound <on|off>\n{HINT}"
                )));
                return;
            };
            settings.sound = enabled;
            (crate::notify::NotifyKey::Sound, enabled)
        }
        _ => {
            let Some(enabled) = parse_toggle(verb) else {
                app.items.push(ChatItem::Error(format!(
                    "unknown /notify option `{verb}`\n{HINT}"
                )));
                return;
            };
            settings.on_complete = enabled;
            (crate::notify::NotifyKey::OnComplete, enabled)
        }
    };

    config.notify = settings;
    match crate::notify::save(key, enabled) {
        Ok(path) => app.items.push(ChatItem::Info(format!(
            "notifications: {}; sound: {} ({})",
            on_off(settings.on_complete),
            on_off(settings.sound),
            path.display()
        ))),
        Err(err) => app.items.push(ChatItem::Error(format!("notify: {err:#}"))),
    }
}

fn on_off(value: bool) -> &'static str {
    if value {
        "on"
    } else {
        "off"
    }
}

/// `/permissions`: whether a permission-gated tool is asked about, plus the
/// rules this project has already answered with "always allow".
fn handle_permissions_command(
    app: &mut App,
    config: &mut Config,
    approvals: &ApprovalBroker,
    cwd: &Path,
    raw: &str,
    path: &Path,
) {
    const HINT: &str = "usage: /permissions [on|off] · /permissions list · /permissions clear";
    let args = raw.strip_prefix("/permissions").unwrap_or_default().trim();
    let verb = args.split_whitespace().next().unwrap_or_default();

    match verb {
        "list" | "" => {
            let allowed = approvals.list(cwd);
            let rules = if allowed.is_empty() {
                "none".to_string()
            } else {
                allowed.join(", ")
            };
            app.items.push(ChatItem::Info(format!(
                "tool approvals: {} ({}); always allowed here: {rules}\n{HINT}",
                if config.auto_approve { "off" } else { "on" },
                if config.auto_approve {
                    app.t("ui.gatedToolsRunWithoutAsking")
                } else {
                    app.t("ui.askedBeforeAGatedToolRuns")
                },
            )));
        }
        "clear" => match approvals.clear(cwd) {
            Ok(()) => app.items.push(ChatItem::Info(
                app.t("terminal.message.ClearedThisProjectSApprovals")
                    .to_string(),
            )),
            Err(err) => app
                .items
                .push(ChatItem::Error(format!("approvals: {err:#}"))),
        },
        other => {
            let Some(asking) = parse_toggle(other) else {
                app.items.push(ChatItem::Error(format!(
                    "unknown /permissions option `{other}`\n{HINT}"
                )));
                return;
            };
            // Asking is the inverse of the stored auto-approval, and it is a
            // `config.json` key, so `/permissions` writes the same field the
            // `--ask-approvals` flag overrides for a single run.
            config.auto_approve = !asking;
            match Config::set_auto_approve_at(path, config.auto_approve) {
                Ok(()) => app.items.push(ChatItem::Info(format!(
                    "tool approvals: {} ({})",
                    on_off(asking),
                    path.display()
                ))),
                Err(err) => app
                    .items
                    .push(ChatItem::Error(format!("approvals: {err:#}"))),
            }
        }
    }
}

fn parse_toggle(value: &str) -> Option<bool> {
    match value.to_ascii_lowercase().as_str() {
        "on" | "true" | "yes" | "enable" | "enabled" | "1" => Some(true),
        "off" | "false" | "no" | "disable" | "disabled" | "0" => Some(false),
        _ => None,
    }
}

/// `/usage`: this chat's own tokens, cost and context — the same numbers the
/// footer carries, written out. The Portkey account's spend is `/spend`.
fn usage_summary(app: &App) -> String {
    use crate::tui::ui::{context_percent, format_tokens};
    let mut parts: Vec<String> = Vec::new();
    if app.tokens_in > 0 {
        parts.push(app.tf("usage.input", &[("count", &format_tokens(app.tokens_in))]));
    }
    if app.tokens_out > 0 {
        parts.push(app.tf("usage.output", &[("count", &format_tokens(app.tokens_out))]));
    }
    if app.tokens_cache_read > 0 {
        parts.push(format!("R{}", format_tokens(app.tokens_cache_read)));
    }
    if app.tokens_cache_write > 0 {
        parts.push(format!("W{}", format_tokens(app.tokens_cache_write)));
    }
    if app.tokens_cache_read + app.tokens_cache_write > 0 {
        if let Some(hit) = app.cache_hit_rate {
            parts.push(format!("CH{hit:.1}%"));
        }
    }
    if app.cost > 0.0 {
        parts.push(format!("${:.3}", app.cost));
    }
    let usage = if parts.is_empty() {
        app.t("ui.noTokensReportedYet").to_string()
    } else {
        parts.join(" ")
    };
    let mut lines = vec![app.tf("usage.thisChat", &[("usage", &usage)])];
    if app.context_limit > 0 {
        let auto = app.t(if app.auto_compact {
            "usage.automatic"
        } else {
            "usage.manual"
        });
        lines.push(if app.context_used > 0 {
            app.tf(
                "usage.context",
                &[
                    (
                        "percent",
                        &context_percent(app.context_used, app.context_limit).to_string(),
                    ),
                    ("limit", &format_tokens(app.context_limit)),
                    ("mode", auto),
                ],
            )
        } else {
            app.tf(
                "usage.contextEmpty",
                &[("limit", &format_tokens(app.context_limit)), ("mode", auto)],
            )
        });
    }
    lines.push(app.t("usage.portkeyHint").to_string());
    lines.join("\n")
}

/// `/spend`: the Portkey account's own spend — the settings dialog and the typed
/// forms that configure the footer's spend bar. This chat's own tokens are
/// `/usage`.
fn handle_spend_command(
    app: &mut App,
    config: &Config,
    raw: &str,
    usage_tx: &UnboundedSender<Result<crate::portkey_usage::Snapshot, String>>,
) {
    const HINT: &str = "usage: /spend on|off · /spend user <firstname.lastname> · /spend budget <amount|off> · /spend currency <usd|cny> · /spend key <pk-...> · /spend metadata <key>";
    let args = raw.strip_prefix("/spend").unwrap_or_default().trim();
    let (verb, rest) = match args.split_once(char::is_whitespace) {
        Some((verb, rest)) => (verb, rest.trim()),
        None => (args, ""),
    };
    let mut settings = app.usage_settings.clone();

    let (changed, note, refresh) = match verb {
        "" | "status" => {
            app.items
                .push(ChatItem::Info(crate::portkey_usage::status_text(
                    &settings, config,
                )));
            if settings.available(config) {
                spawn_usage_refresh(config, &settings, usage_tx);
            }
            return;
        }
        "on" => {
            if !config.is_portkey() {
                app.items.push(ChatItem::Error(
                    "the Portkey spend bar needs a Portkey login — run /connect portkey"
                        .to_string(),
                ));
                return;
            }
            if settings.user.trim().is_empty() {
                app.items.push(ChatItem::Error(
                    "set the Portkey username first: /spend user <firstname.lastname>".to_string(),
                ));
                return;
            }
            if settings.effective_key(config).is_none() {
                app.items.push(ChatItem::Error(
                    "no Portkey API key — run /connect portkey or set one with /spend key <pk-...>"
                        .to_string(),
                ));
                return;
            }
            settings.enabled = true;
            (
                true,
                Some(format!("portkey usage bar on ({})", settings.user.trim())),
                true,
            )
        }
        "off" => {
            settings.enabled = false;
            (
                true,
                Some(app.t("ui.portkeyUsageBarOff").to_string()),
                false,
            )
        }
        "user" => {
            if rest.is_empty() || rest.split_whitespace().count() > 1 {
                app.items.push(ChatItem::Error(
                    "usage: /spend user <firstname.lastname> (one word)".to_string(),
                ));
                return;
            }
            settings.user = rest.to_string();
            let enabled = settings.enabled && settings.available(config);
            if settings.enabled && !enabled {
                app.items.push(ChatItem::Error(
                    "the Portkey spend bar needs a Portkey login — run /connect portkey"
                        .to_string(),
                ));
            }
            (true, Some(format!("portkey user set to {rest}")), enabled)
        }
        "key" => {
            if rest.is_empty() {
                app.items.push(ChatItem::Error(
                    "usage: /spend key <pk-...> (or `off` to use the provider key)".to_string(),
                ));
                return;
            }
            settings.api_key = if matches!(rest, "off" | "none" | "default") {
                String::new()
            } else {
                rest.to_string()
            };
            let note = if settings.api_key.is_empty() {
                app.t("terminal.message.PortkeyUsageKeyClearedUsingTheProviderCredential")
                    .to_string()
            } else {
                format!("portkey usage key set ({})", mask(&settings.api_key))
            };
            (true, Some(note), settings.enabled)
        }
        "budget" => {
            let amount = rest.trim();
            match amount.chars().next() {
                Some('$') => settings.currency = crate::portkey_usage::Currency::Usd,
                Some('¥' | '￥') => settings.currency = crate::portkey_usage::Currency::Cny,
                _ => {}
            }
            settings.budget = amount
                .trim_start_matches(['$', '¥', '￥'])
                .parse::<f64>()
                .ok()
                .filter(|value| *value > 0.0 && value.is_finite());
            let note = match settings.budget {
                Some(budget) => format!(
                    "portkey month budget set to {}",
                    settings.currency.format(budget)
                ),
                None => app.t("ui.portkeyMonthBudgetCleared").to_string(),
            };
            (true, Some(note), false)
        }
        "currency" => {
            let Some(currency) = crate::portkey_usage::Currency::parse(rest) else {
                app.items.push(ChatItem::Error(
                    "usage: /spend currency <usd|cny> (also `$` or `¥`)".to_string(),
                ));
                return;
            };
            settings.currency = currency;
            let note = match settings.budget {
                Some(budget) => format!(
                    "portkey budget currency set to {} ({})",
                    currency.name(),
                    currency.format(budget)
                ),
                None => format!("portkey budget currency set to {}", currency.name()),
            };
            (true, Some(note), false)
        }
        "metadata" => {
            if rest.is_empty() {
                app.items.push(ChatItem::Error(
                    "usage: /spend metadata <key> (e.g. `_user` or `email`)".to_string(),
                ));
                return;
            }
            settings.metadata_key = rest.to_string();
            (
                true,
                Some(format!("portkey user metadata key set to {rest}")),
                settings.enabled,
            )
        }
        other => {
            app.items.push(ChatItem::Error(format!(
                "unknown /spend option `{other}`\n{HINT}"
            )));
            return;
        }
    };

    if changed {
        if let Err(err) = settings.save() {
            app.items.push(ChatItem::Error(format!("usage: {err:#}")));
            return;
        }
    }
    apply_usage_settings(app, config, settings, refresh, usage_tx);
    if let Some(note) = note {
        app.items.push(ChatItem::Info(note));
    }
}

/// Applies Portkey usage settings to the running app: stores them, shows or
/// hides the bar, and starts a fetch when it first appears.
fn apply_usage_settings(
    app: &mut App,
    config: &Config,
    settings: crate::portkey_usage::UsageSettings,
    refresh: bool,
    usage_tx: &UnboundedSender<Result<crate::portkey_usage::Snapshot, String>>,
) {
    app.usage_settings = settings.clone();
    if !settings.enabled || !settings.available(config) {
        app.usage = None;
    } else if let Some(bar) = app.usage.as_mut() {
        bar.update(&settings);
    } else {
        app.usage = Some(crate::portkey_usage::UsageBar::new(&settings));
    }
    if refresh {
        spawn_usage_refresh(config, &settings, usage_tx);
    }
}

/// Routes keys while the `/spend` settings dialog is open. Text fields are
/// edited in place; `Esc` commits and closes the dialog.
fn handle_usage_key(
    key: KeyEvent,
    app: &mut App,
    config: &Config,
    usage_tx: &UnboundedSender<Result<crate::portkey_usage::Snapshot, String>>,
) {
    let Some(mut state) = app.usage_modal.take() else {
        return;
    };
    if state.editing {
        match key.code {
            KeyCode::Esc => {
                state.editing = false;
                state.input.clear();
                state.error = None;
            }
            KeyCode::Enter => {
                if commit_usage_field(&mut state, app.lang) {
                    state.editing = false;
                    state.input.clear();
                    state.error = None;
                }
            }
            KeyCode::Backspace => {
                state.input.pop();
                state.error = None;
            }
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                state.input.push(c);
                state.error = None;
            }
            _ => {}
        }
        app.usage_modal = Some(state);
        return;
    }

    match key.code {
        KeyCode::Esc => {
            let settings = state.settings.clone();
            if let Err(err) = settings.save() {
                app.items.push(ChatItem::Error(format!("usage: {err:#}")));
            } else {
                app.show_status(app.t("ui.portkeyUsageSettingsSaved"));
            }
            if settings.enabled && !settings.available(config) {
                app.items.push(ChatItem::Error(
                    "the Portkey spend bar needs a Portkey login — run /connect portkey"
                        .to_string(),
                ));
            }
            apply_usage_settings(app, config, settings, true, usage_tx);
        }
        KeyCode::Up => {
            state.selected = state.selected.saturating_sub(1);
            state.error = None;
            app.usage_modal = Some(state);
        }
        KeyCode::Down => {
            state.selected = (state.selected + 1).min(UsageField::ALL.len() - 1);
            state.error = None;
            app.usage_modal = Some(state);
        }
        KeyCode::Enter | KeyCode::Char(' ') => {
            match state.field() {
                UsageField::Enabled => {
                    state.settings.enabled = !state.settings.enabled;
                    state.error = if state.settings.enabled && !state.settings.available(config) {
                        Some(
                            app.t("terminal.message.NeedsAPortkeyLoginRunConnectPortkey")
                                .to_string(),
                        )
                    } else {
                        None
                    };
                }
                UsageField::Currency => {
                    state.settings.currency = match state.settings.currency {
                        crate::portkey_usage::Currency::Usd => crate::portkey_usage::Currency::Cny,
                        crate::portkey_usage::Currency::Cny => crate::portkey_usage::Currency::Usd,
                    };
                    state.error = None;
                }
                field => {
                    state.editing = true;
                    // A stored key is masked, so editing starts from a blank
                    // field instead of an unreadable prefilled value.
                    state.input = if field == UsageField::ApiKey {
                        String::new()
                    } else {
                        usage_field_value(&state.settings, field)
                    };
                    state.error = None;
                }
            }
            app.usage_modal = Some(state);
        }
        _ => {
            app.usage_modal = Some(state);
        }
    }
}

/// The current text of an editable usage field, used to seed the editor.
fn usage_field_value(settings: &crate::portkey_usage::UsageSettings, field: UsageField) -> String {
    match field {
        UsageField::User => settings.user.clone(),
        UsageField::Metadata => settings.metadata_key.clone(),
        UsageField::Budget => settings
            .budget
            .map(|budget| format!("{budget:.2}"))
            .unwrap_or_default(),
        UsageField::ApiKey => settings.api_key.clone(),
        UsageField::Endpoint => settings.base_url.clone(),
        UsageField::Enabled | UsageField::Currency => String::new(),
    }
}

/// Applies the dialog's edited text to the selected field. Returns `false` and
/// records an error when the value does not parse, so the editor stays open.
fn commit_usage_field(state: &mut UsageState, lang: crate::i18n::Language) -> bool {
    let raw = state.input.trim().to_string();
    match state.field() {
        UsageField::User => {
            if raw.contains(char::is_whitespace) {
                state.error = Some(
                    crate::i18n::t(lang, "terminal.message.EnterOneWordEGFirstnameLastname")
                        .to_string(),
                );
                return false;
            }
            state.settings.user = raw;
        }
        UsageField::Metadata => {
            state.settings.metadata_key = if raw.is_empty() {
                "_user".to_string()
            } else {
                raw
            };
        }
        UsageField::Budget => {
            match raw.chars().next() {
                Some('$') => state.settings.currency = crate::portkey_usage::Currency::Usd,
                Some('¥' | '￥') => state.settings.currency = crate::portkey_usage::Currency::Cny,
                _ => {}
            }
            let amount = raw.trim_start_matches(['$', '¥', '￥']).trim();
            if amount.is_empty() || matches!(amount, "off" | "none") {
                state.settings.budget = None;
            } else {
                match amount.parse::<f64>() {
                    Ok(value) if value > 0.0 && value.is_finite() => {
                        state.settings.budget = Some(value);
                    }
                    _ => {
                        state.error = Some(
                            crate::i18n::t(lang, "terminal.message.BudgetMustBeAPositiveNumber")
                                .to_string(),
                        );
                        return false;
                    }
                }
            }
        }
        UsageField::ApiKey => {
            state.settings.api_key = if matches!(raw.as_str(), "off" | "none" | "default") {
                String::new()
            } else {
                raw
            };
        }
        UsageField::Endpoint => {
            state.settings.base_url = if raw.is_empty() {
                "https://api.portkey.ai/v1".to_string()
            } else {
                raw
            };
        }
        UsageField::Enabled | UsageField::Currency => {}
    }
    true
}

/// Masks a credential for display (`pk-test-1234` -> `pk-te...1234`).
fn mask(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        return "…".to_string();
    }
    format!(
        "{}...{}",
        chars[..4].iter().collect::<String>(),
        chars[chars.len() - 4..].iter().collect::<String>()
    )
}

/// Keyboard shortcuts shown by `/hotkeys`.
fn hotkeys_text(lang: crate::i18n::Language) -> String {
    crate::i18n::tf(
        lang,
        "tui.hotkeys",
        &[("dequeue", &format!("{:<22}", dequeue_key_label()))],
    )
}

/// 1-based positions and text of user messages, for `/tree` and `/fork`.
fn user_messages(history: &[Message]) -> Vec<(usize, String)> {
    let mut out = Vec::new();
    let mut position = 0;
    for message in history {
        if message.role == "user" {
            position += 1;
            out.push((position, message.display().unwrap_or_default()));
        }
    }
    out
}

/// Finds the history index just before the `index`-th user message and the
/// message text, so `/fork` can branch there.
fn fork_point(history: &[Message], index: usize) -> Option<(usize, String)> {
    if index == 0 {
        return None;
    }
    let mut seen = 0;
    for (position, message) in history.iter().enumerate() {
        if message.role == "user" {
            seen += 1;
            if seen == index {
                return Some((position, message.display().unwrap_or_default()));
            }
        }
    }
    None
}

/// Branches the conversation at the `index`-th user message (1-based). When the
/// abandoned tail is non-empty it is summarized into the new branch (Pi-style
/// branch summarization), which runs asynchronously while the TUI stays busy.
fn fork_session(
    app: &mut App,
    config: &Config,
    cwd: &Path,
    session: &mut Option<SessionLog>,
    rx: &mut Option<UnboundedReceiver<AgentEvent>>,
    index: usize,
) {
    let Some((cut, prompt)) = fork_point(&app.history, index) else {
        app.items.push(ChatItem::Error(format!(
            "no user message at index {index} (1-based)"
        )));
        return;
    };
    let abandoned = app.history[cut..].to_vec();
    match session.as_ref().map_or_else(
        || SessionLog::fork(cwd, &app.history[..cut]),
        |source| source.fork_context(cwd, cut),
    ) {
        Ok(log) => {
            app.history.truncate(cut);
            *session = Some(log);
            app.set_input(prompt);
            app.items.push(ChatItem::Info(format!(
                "forked at message {index} — edit and resend"
            )));
            if abandoned.is_empty() {
                return;
            }
            let config = config.clone();
            let log = session.clone();
            let base = app.history.clone();
            let (tx, new_rx) = unbounded_channel();
            *rx = Some(new_rx);
            app.busy = true;
            app.busy_since = Some(std::time::Instant::now());
            app.status = app.t("tui.status.SummarizingBranch").to_string();
            tokio::spawn(async move {
                match crate::compact::summarize_branch(&config, &abandoned, None).await {
                    Ok((summary, usage)) => {
                        let history = if let Some(log) = &log {
                            let leaf = log.leaf_id();
                            let _ = log.branch_with_summary(
                                leaf.as_deref(),
                                summary,
                                None,
                                Some(usage.into()),
                            );
                            log.messages().unwrap_or(base)
                        } else {
                            let mut history = base;
                            history.push(Message::user(format!("[branch summary]\n{summary}")));
                            history
                        };
                        let _ = tx.send(AgentEvent::Usage {
                            model_calls: 1,
                            source: oxide_core::agent::UsageSource::Compaction,
                            input: usage.input,
                            output: usage.output,
                            cache_read: usage.cache_read,
                            cache_write: usage.cache_write,
                            cost: usage.cost,
                            context_tokens: None,
                        });
                        let _ = tx.send(AgentEvent::Finished(history));
                    }
                    Err(err) => {
                        let _ = tx.send(AgentEvent::Error(format!("branch summary: {err:#}")));
                        let _ = tx.send(AgentEvent::Finished(base));
                    }
                }
            });
        }
        Err(err) => app.items.push(ChatItem::Error(format!("{err:#}"))),
    }
}

/// Navigates the current session tree to the `index`-th user message and
/// continues there, summarizing the abandoned path as a Pi-style
/// `branch_summary` entry.
fn branch_in_place(
    app: &mut App,
    config: &Config,
    session: &mut Option<SessionLog>,
    rx: &mut Option<UnboundedReceiver<AgentEvent>>,
    index: usize,
) {
    let Some(log) = session.as_ref() else {
        app.items.push(ChatItem::Error(
            app.t("terminal.message.NoSessionToBranchSendAMessageFirst")
                .to_string(),
        ));
        return;
    };
    let entries = log.context();
    let mut seen = 0usize;
    let mut found = false;
    let mut branch_from: Option<String> = None;
    let mut prompt = String::new();
    let mut abandoned: Vec<Message> = Vec::new();
    for entry in &entries {
        if let crate::session::Entry::Message(message) = entry {
            if message.message.role == "user" {
                seen += 1;
                if seen == index {
                    found = true;
                    branch_from = entry.parent_id().map(str::to_string);
                    prompt = message.message.display().unwrap_or_default();
                }
            }
        }
        if found {
            abandoned.extend(entry.context_messages());
        }
    }
    if !found {
        app.items.push(ChatItem::Error(format!(
            "no user message at index {index} (1-based)"
        )));
        return;
    }
    let log = log.clone();
    let config = config.clone();
    let (tx, new_rx) = unbounded_channel();
    *rx = Some(new_rx);
    app.busy = true;
    app.busy_since = Some(std::time::Instant::now());
    app.status = app.t("tui.status.SummarizingBranch").to_string();
    let lang = app.lang;
    tokio::spawn(async move {
        match crate::compact::summarize_branch(&config, &abandoned, None).await {
            Ok((summary, usage)) => {
                let _ = log.branch_with_summary(
                    branch_from.as_deref(),
                    summary.clone(),
                    None,
                    Some(usage.into()),
                );
                let history = log.messages().unwrap_or_default();
                let _ = tx.send(AgentEvent::Usage {
                    model_calls: 1,
                    source: oxide_core::agent::UsageSource::Compaction,
                    input: usage.input,
                    output: usage.output,
                    cache_read: usage.cache_read,
                    cache_write: usage.cache_write,
                    cost: usage.cost,
                    context_tokens: None,
                });
                let _ = tx.send(AgentEvent::Branch {
                    history,
                    prompt,
                    message: format!("branched at message {index} — edit and resend"),
                    summary: Some(summary),
                });
            }
            Err(err) => {
                let _ = tx.send(AgentEvent::Error(format!("branch summary: {err:#}")));
                let history = log.messages().unwrap_or_default();
                let _ = tx.send(AgentEvent::Branch {
                    history,
                    prompt,
                    message: crate::i18n::t(lang, "ui.branchSummaryFailed").to_string(),
                    summary: None,
                });
            }
        }
    });
}

/// Human-readable session summary shown by `/session`.
fn session_info(session: &Option<SessionLog>, history: &[Message]) -> String {
    match session {
        Some(log) => {
            let name = log.name().unwrap_or_else(|| "(unnamed)".to_string());
            let user = history.iter().filter(|m| m.role == "user").count();
            let assistant = history.iter().filter(|m| m.role == "assistant").count();
            let tools = history.iter().filter(|m| m.role == "tool").count();
            let compactions = log
                .entries()
                .iter()
                .filter(|entry| matches!(entry, crate::session::Entry::Compaction(_)))
                .count();
            format!(
                "session {}\nname: {}\nfile: {}\nentries: {}\ncompactions: {}\nmessages: {} user · {} assistant · {} tool",
                log.id(),
                name,
                log.cwd(),
                log.entries().len(),
                compactions,
                user,
                assistant,
                tools
            )
        }
        None => "no session yet (send a message to create one)".to_string(),
    }
}

/// Writes the session transcript to an HTML file. Returns the written path.
fn export_session(
    session: &Option<SessionLog>,
    history: &[Message],
    cwd: &Path,
    target: &str,
) -> Result<PathBuf> {
    let path = if target.is_empty() {
        let id = session
            .as_ref()
            .map(|log| log.id().to_string())
            .unwrap_or_else(|| "session".to_string());
        cwd.join(format!("Oxide-{id}.html"))
    } else {
        let path = PathBuf::from(target);
        if path.is_absolute() {
            path
        } else {
            cwd.join(path)
        }
    };
    let mut body = String::from(
        "<!doctype html>\n<meta charset=\"utf-8\">\n<title>Oxide session</title>\n\
         <style>body{font-family:ui-monospace,monospace;max-width:48rem;margin:2rem auto;padding:0 1rem}\
         .user{color:#0a7}.assistant{color:#333}.tool{color:#888}pre{white-space:pre-wrap}</style>\n",
    );
    for message in history {
        let class = match message.role.as_str() {
            "user" => "user",
            "assistant" => "assistant",
            _ => "tool",
        };
        body.push_str(&format!(
            "<pre class=\"{class}\">{}: {}</pre>\n",
            html_escape(&message.role),
            html_escape(&message.display().unwrap_or_default())
        ));
    }
    std::fs::write(&path, body).with_context(|| format!("writing {}", path.display()))?;
    Ok(path)
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn resolve_provider_choice(value: &str) -> String {
    let value = value.trim();
    if let Ok(index) = value.parse::<usize>() {
        if let Some(option) = index
            .checked_sub(1)
            .and_then(|index| crate::auth::known_providers().get(index))
        {
            return option.name.to_string();
        }
    }
    crate::auth::canonical_provider(value)
}

/// The built-in slash commands surfaced in the input autocomplete.
/// Handles `/attach [list|remove <id|n>|clear]`, editing the pending composer
/// attachments. Returns whether the input was an attach command.
fn handle_attach_command(app: &mut App, raw: &str) -> bool {
    if !names_command(raw, "/attach") {
        return false;
    }
    let rest = raw.strip_prefix("/attach").unwrap_or_default().trim();
    match rest {
        "" | "list" => app.items.push(ChatItem::Info(app.attachment_listing())),
        "clear" => {
            let removed = app.attachments.len();
            app.attachments.clear();
            app.items.push(ChatItem::Info(if removed == 0 {
                app.t("ui.noAttachments").to_string()
            } else {
                format!(
                    "cleared {removed} attachment{}",
                    if removed == 1 { "" } else { "s" }
                )
            }));
        }
        other => {
            let key = other
                .strip_prefix("remove")
                .or_else(|| other.strip_prefix("rm"))
                .map(str::trim)
                .filter(|key| !key.is_empty());
            match key {
                Some(key) => match app.remove_attachment(key) {
                    Some(label) => app
                        .items
                        .push(ChatItem::Info(format!("removed attachment {label}"))),
                    None => app
                        .items
                        .push(ChatItem::Error(format!("no attachment matching `{key}`"))),
                },
                None => app.items.push(ChatItem::Info(
                    "usage: /attach · /attach remove <id|n> · /attach clear".to_string(),
                )),
            }
        }
    }
    true
}

/// What the `/` completion offers: the shared catalog's commands the terminal
/// performs, then the ones only the terminal has. A shared command is named and
/// described in the catalog, so `/mcp` completes as `/mcp` everywhere and a
/// spelling is written down once.
fn builtin_commands(lang: crate::i18n::Language) -> Vec<CommandHint> {
    let mut hints: Vec<CommandHint> = crate::commands::localized_builtin_entries(lang)
        .into_iter()
        .filter(|entry| entry.front_ends.contains(&"terminal"))
        .collect::<Vec<_>>()
        .into_iter()
        .map(|entry| CommandHint {
            insert: None,
            name: entry.name,
            description: entry.description,
        })
        .collect();
    hints.extend(terminal_only_commands(lang));
    hints
}

/// The commands only the terminal performs — session branching, attachment
/// editing, the spend bar, the transcript and its tools. They are described here
/// because no other front-end offers them.
fn terminal_only_commands(lang: crate::i18n::Language) -> Vec<CommandHint> {
    let hint = |name: &str, description: &str| CommandHint {
        insert: None,
        name: name.to_string(),
        description: {
            let text = crate::i18n::t(lang, &format!("terminal.command.{name}"));
            if text.is_empty() {
                description.to_string()
            } else {
                text.to_string()
            }
        },
    };
    vec![
        hint("hotkeys", "Show keyboard shortcuts"),
        hint("exit", "Quit Oxide"),
        hint("copy", "Copy the transcript to the clipboard"),
        hint("tree", "List user messages for branching"),
        hint("fork", "Branch a new session from a message"),
        hint("clone", "Duplicate the session"),
        hint("name", "Name the session"),
        hint("status", "Show this session's file and id"),
        hint("export", "Export the session to HTML"),
        hint("reload", "Reload config and skills"),
        hint("models", "Choose a model from any connected provider"),
        hint("plugins", "Manage plugins and marketplaces"),
        hint("marketplaces", "Browse and manage plugin marketplaces"),
        hint("notify", "Toggle completion notifications and sound"),
        hint("spend", "Configure the Portkey spend bar"),
        hint("updates", "Check for a newer release at launch"),
        hint("compact", "Summarize the conversation"),
        hint("undo", "Revert file changes"),
        hint("redo", "Reapply file changes"),
    ]
}

/// One node in a built-in command's argument grammar, used for completion.
struct ArgSpec {
    value: &'static str,
    description: &'static str,
    children: &'static [ArgSpec],
}

const ON_OFF_ARGS: &[ArgSpec] = &[
    ArgSpec {
        value: "on",
        description: "terminal.argument.Enable",
        children: &[],
    },
    ArgSpec {
        value: "off",
        description: "terminal.argument.Disable",
        children: &[],
    },
];

const UPDATES_ARGS: &[ArgSpec] = &[
    ArgSpec {
        value: "on",
        description: "terminal.argument.LookForANewerReleaseAtLaunch",
        children: &[],
    },
    ArgSpec {
        value: "off",
        description: "terminal.argument.StopLookingAtLaunch",
        children: &[],
    },
];

const MARKETPLACE_ARGS: &[ArgSpec] = &[
    ArgSpec {
        value: "list",
        description: "terminal.argument.ListMarketplaces",
        children: &[],
    },
    ArgSpec {
        value: "add",
        description: "terminal.argument.AddAMarketplace",
        children: &[],
    },
    ArgSpec {
        value: "update",
        description: "terminal.argument.FetchAMarketplaceSLatestManifest",
        children: &[],
    },
    ArgSpec {
        value: "remove",
        description: "terminal.argument.RemoveAMarketplace",
        children: &[],
    },
];

const PLUGINS_ARGS: &[ArgSpec] = &[
    ArgSpec {
        value: "list",
        description: "terminal.argument.ListInstalledPlugins",
        children: &[],
    },
    ArgSpec {
        value: "install",
        description: "terminal.argument.InstallAPlugin",
        children: &[],
    },
    ArgSpec {
        value: "uninstall",
        description: "terminal.argument.RemoveAPlugin",
        children: &[],
    },
    ArgSpec {
        value: "enable",
        description: "terminal.argument.EnableAPlugin",
        children: &[],
    },
    ArgSpec {
        value: "disable",
        description: "terminal.argument.DisableAPlugin",
        children: &[],
    },
    ArgSpec {
        value: "marketplace",
        description: "terminal.argument.ManageMarketplaces",
        children: MARKETPLACE_ARGS,
    },
];

/// Argument completions for the built-in commands with a fixed grammar, keyed by
/// the catalog's own name for a shared command so every spelling reaches it.
const COMMAND_ARGS: &[(&str, &[ArgSpec])] = &[
    (
        "attach",
        &[
            ArgSpec {
                value: "list",
                description: "terminal.argument.ListPendingAttachments",
                children: &[],
            },
            ArgSpec {
                value: "remove",
                description: "terminal.argument.RemoveOneByIdOrNumber",
                children: &[],
            },
            ArgSpec {
                value: "clear",
                description: "terminal.argument.RemoveEveryAttachment",
                children: &[],
            },
        ],
    ),
    (
        "copy",
        &[ArgSpec {
            value: "all",
            description: "terminal.argument.CopyTheWholeTranscript",
            children: &[],
        }],
    ),
    (
        "notify",
        &[
            ArgSpec {
                value: "on",
                description: "terminal.argument.EnableTheCompletionToast",
                children: &[],
            },
            ArgSpec {
                value: "off",
                description: "terminal.argument.DisableTheCompletionToast",
                children: &[],
            },
            ArgSpec {
                value: "sound",
                description: "terminal.argument.ToggleTheAlertSound",
                children: ON_OFF_ARGS,
            },
            ArgSpec {
                value: "test",
                description: "terminal.argument.SendASampleNotification",
                children: &[],
            },
        ],
    ),
    (
        "permissions",
        &[
            ArgSpec {
                value: "on",
                description: "terminal.argument.AskBeforeAGatedToolRuns",
                children: &[],
            },
            ArgSpec {
                value: "off",
                description: "terminal.argument.RunGatedToolsWithoutAsking",
                children: &[],
            },
            ArgSpec {
                value: "list",
                description: "terminal.argument.ShowTheStateAndThisProjectSRules",
                children: &[],
            },
            ArgSpec {
                value: "clear",
                description: "terminal.argument.ForgetThisProjectSAlwaysAllowRules",
                children: &[],
            },
        ],
    ),
    (
        "spend",
        &[
            ArgSpec {
                value: "status",
                description: "terminal.argument.ShowTheStatusAndSyntax",
                children: &[],
            },
            ArgSpec {
                value: "on",
                description: "terminal.argument.ShowTheBar",
                children: &[],
            },
            ArgSpec {
                value: "off",
                description: "terminal.argument.HideTheBar",
                children: &[],
            },
            ArgSpec {
                value: "user",
                description: "terminal.argument.UserWhoseSpendToShow",
                children: &[],
            },
            ArgSpec {
                value: "key",
                description: "terminal.argument.UsageApiKey",
                children: &[],
            },
            ArgSpec {
                value: "budget",
                description: "terminal.argument.MonthlyBudget",
                children: &[],
            },
            ArgSpec {
                value: "currency",
                description: "terminal.argument.BudgetCurrency",
                children: &[
                    ArgSpec {
                        value: "usd",
                        description: "terminal.argument.UsDollars",
                        children: &[],
                    },
                    ArgSpec {
                        value: "cny",
                        description: "terminal.argument.ChineseYuan",
                        children: &[],
                    },
                ],
            },
            ArgSpec {
                value: "metadata",
                description: "terminal.argument.MetadataKeyHoldingTheUser",
                children: &[],
            },
        ],
    ),
    ("plugins", PLUGINS_ARGS),
    ("plugin", PLUGINS_ARGS),
    ("updates", UPDATES_ARGS),
    (
        "reasoning",
        &[
            ArgSpec {
                value: "auto",
                description: "terminal.argument.LetTheModelDecide",
                children: &[],
            },
            ArgSpec {
                value: "off",
                description: "terminal.argument.DisableReasoning",
                children: &[],
            },
            ArgSpec {
                value: "minimal",
                description: "terminal.argument.MinimalEffort",
                children: &[],
            },
            ArgSpec {
                value: "low",
                description: "terminal.argument.LowEffort",
                children: &[],
            },
            ArgSpec {
                value: "medium",
                description: "terminal.argument.MediumEffort",
                children: &[],
            },
            ArgSpec {
                value: "high",
                description: "terminal.argument.HighEffort",
                children: &[],
            },
            ArgSpec {
                value: "xhigh",
                description: "terminal.argument.ExtraHighEffort",
                children: &[],
            },
            ArgSpec {
                value: "max",
                description: "terminal.argument.MaximumEffort",
                children: &[],
            },
        ],
    ),
    (
        "trust",
        &[
            ArgSpec {
                value: "show",
                description: "terminal.argument.ShowTheSavedDecision",
                children: &[],
            },
            ArgSpec {
                value: "on",
                description: "terminal.argument.TrustThisProject",
                children: &[],
            },
            ArgSpec {
                value: "off",
                description: "terminal.argument.DeclineThisProject",
                children: &[],
            },
        ],
    ),
    (
        "language",
        &[
            ArgSpec {
                value: "show",
                description: "terminal.argument.ReportTheLanguageInUse",
                children: &[],
            },
            ArgSpec {
                value: "en-GB",
                description: "terminal.argument.EnglishUnitedKingdom",
                children: &[],
            },
            ArgSpec {
                value: "zh-CN",
                description: "terminal.argument.Chinese",
                children: &[],
            },
        ],
    ),
];

fn command_args(name: &str) -> &'static [ArgSpec] {
    let name = crate::commands::builtin(name).map_or(name, |builtin| builtin.name);
    COMMAND_ARGS
        .iter()
        .find(|(command, _)| *command == name)
        .map(|(_, args)| *args)
        .unwrap_or(&[])
}

/// Candidates for the argument being typed after a slash command, walking the
/// fixed grammar for builtins and offering provider names for the login
/// commands. Empty when the command takes free text or has no completion.
fn argument_suggestions(
    command: &str,
    rest: &str,
    lang: crate::i18n::Language,
) -> Vec<CommandHint> {
    let mut tokens: Vec<&str> = rest.split_whitespace().collect();
    let starts_new_token = rest.chars().last().map(char::is_whitespace).unwrap_or(true);
    let prefix = if starts_new_token {
        ""
    } else {
        tokens.pop().unwrap_or("")
    };
    let prefix = prefix.to_ascii_lowercase();

    if tokens.is_empty() && matches!(command, "connect" | "logout") {
        return crate::auth::known_providers()
            .iter()
            .filter(|provider| provider.name.starts_with(&prefix))
            .map(|provider| CommandHint {
                insert: None,
                name: provider.name.to_string(),
                description: provider.label.to_string(),
            })
            .collect();
    }

    let mut node = command_args(command);
    for token in &tokens {
        let Some(child) = node
            .iter()
            .find(|spec| spec.value.eq_ignore_ascii_case(token))
        else {
            return Vec::new();
        };
        node = child.children;
    }
    node.iter()
        .filter(|spec| spec.value.starts_with(&prefix))
        .map(|spec| CommandHint {
            insert: None,
            name: spec.value.to_string(),
            description: crate::i18n::t(lang, spec.description).to_string(),
        })
        .collect()
}

/// The `start..end` byte range of the whitespace-delimited token at the cursor,
/// used to replace just that token when completing a command argument.
fn slash_arg_token_bounds(input: &str, cursor: usize) -> (usize, usize) {
    let before = &input[..cursor];
    let start = before
        .char_indices()
        .rev()
        .find_map(|(index, ch)| ch.is_whitespace().then_some(index + ch.len_utf8()))
        .unwrap_or(0);
    let tail = &input[cursor..];
    let end = tail
        .char_indices()
        .find_map(|(index, ch)| ch.is_whitespace().then_some(cursor + index))
        .unwrap_or(input.len());
    (start, end)
}

/// Recomputes slash-command or `@path` suggestions for the current input.
fn refresh_suggestions(app: &mut App, config: &Config) {
    app.suggestions.clear();
    app.suggestion_index = 0;
    if app.connect.is_some()
        || app.models.is_some()
        || app.sessions.is_some()
        || app.marketplaces.is_some()
        || app.trust.is_some()
        || app.usage_modal.is_some()
        || app.pending_approval.is_some()
    {
        return;
    }
    if let Some(token) = crate::at::token(&app.input, app.input_cursor) {
        let paths = app
            .workspace_paths
            .get_or_insert_with(|| crate::tools::workspace_paths(Path::new(&app.cwd)));
        app.suggestions =
            crate::at::suggestions(paths, Some(&token), crate::at::MAX_AT_SUGGESTIONS)
                .into_iter()
                .map(|row| CommandHint {
                    insert: Some(row.insert),
                    name: row.label,
                    description: String::new(),
                })
                .collect();
        return;
    }
    if app.busy {
        return;
    }
    let Some(query) = app.input[..app.input_cursor].strip_prefix('/') else {
        return;
    };
    if let Some((command, rest)) = query.split_once(char::is_whitespace) {
        app.suggestions = argument_suggestions(&command.to_ascii_lowercase(), rest, app.lang);
        return;
    }
    let query = query.to_ascii_lowercase();
    // `/skill:aud` narrows the same list: the prefix is the terminal's other way
    // of naming a skill, not part of its name.
    let query = query.strip_prefix("skill:").unwrap_or(&query).to_string();
    let mut hints = builtin_commands(app.lang);
    for command in &config.ecosystem.commands {
        hints.push(CommandHint {
            insert: None,
            name: command.name.clone(),
            description: command.description.clone().unwrap_or_default(),
        });
    }
    for template in &config.ecosystem.prompt_templates {
        if config.ecosystem.command(&template.name).is_some() {
            continue;
        }
        let mut description = template.description.clone().unwrap_or_default();
        if let Some(hint) = &template.argument_hint {
            if !description.is_empty() {
                description = format!("{hint} — {description}");
            } else {
                description = hint.clone();
            }
        }
        hints.push(CommandHint {
            insert: None,
            name: template.name.clone(),
            description,
        });
    }
    for skill in &config.ecosystem.skills {
        // Its own name is what the menu lists a skill under, the way the desktop
        // app and the extension list one from the shared catalog. The terminal's
        // `/skill:<name>` is stripped from the query above, so either spelling
        // narrows to this row and the CLI loads the skill from both. A built-in,
        // a command or a prompt template of the name is what `/name` runs — the
        // catalog drops the skill for one — so it cannot also be a skill row.
        if hints.iter().any(|hint| hint.name == skill.name) {
            continue;
        }
        hints.push(CommandHint {
            insert: None,
            name: skill.name.clone(),
            description: skill.description.clone().unwrap_or_default(),
        });
    }
    app.suggestions = hints
        .into_iter()
        .filter(|hint| row_matches(&hint.name, &query))
        .collect();
}

/// Whether a row answers to what was typed: a name that starts with the query,
/// so a row is offered by the spelling it will be written as.
fn row_matches(name: &str, query: &str) -> bool {
    name.to_ascii_lowercase().starts_with(query)
}

/// Applies the selected command or file suggestion to the input.
fn complete_suggestion(app: &mut App) -> bool {
    let Some(hint) = app.suggestions.get(app.suggestion_index).cloned() else {
        return false;
    };
    if let Some(mut completed) = hint.insert {
        let Some(token) = crate::at::token(&app.input, app.input_cursor) else {
            return false;
        };
        let tail = &app.input[token.end..];
        let folder = completed.ends_with('/');
        let cursor = token.start + completed.len();
        let replace_end = token.end + usize::from(!folder && tail.starts_with(' '));
        // Close a quoted folder before existing text, leaving the caret
        // inside the quotes so the next completion can still enter it.
        if folder && completed.starts_with("@\"") && !tail.is_empty() {
            completed.push('"');
        }
        app.input
            .replace_range(token.start..replace_end, &completed);
        app.input_cursor = cursor;
        return true;
    }
    let name = hint.name;
    if app.input.starts_with('/') {
        if app.input[..app.input_cursor].contains(char::is_whitespace) {
            let (start, end) = slash_arg_token_bounds(&app.input, app.input_cursor);
            let completed = format!("{name} ");
            let replace_end = if app.input[end..].starts_with(' ') {
                end + 1
            } else {
                end
            };
            if app.input.get(start..replace_end) == Some(completed.as_str()) {
                return false;
            }
            app.input.replace_range(start..replace_end, &completed);
            app.input_cursor = start + completed.len();
            return true;
        }
        let completed = format!("/{name}");
        let end = app
            .input
            .find(char::is_whitespace)
            .unwrap_or(app.input.len());
        if app.input.get(..end) == Some(completed.as_str()) {
            return false;
        }
        app.input.replace_range(..end, &completed);
        app.input_cursor = completed.len();
    } else {
        return false;
    }
    true
}

fn handle_models_key(key: KeyEvent, app: &mut App, config: &mut Config) {
    let Some(mut state) = app.models.take() else {
        return;
    };
    let mut keep = true;
    match key.code {
        KeyCode::Esc => {
            keep = false;
            app.show_status(app.t("ui.modelUnchanged"));
        }
        KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            keep = false;
            app.show_status(app.t("ui.modelUnchanged"));
        }
        KeyCode::Char('s') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if let Some(choice) = state.selected_model().cloned() {
                match select_model(app, config, &choice) {
                    Ok(()) => {
                        if let Err(err) =
                            Config::set_default_model_at(&Config::config_path(), &choice.model)
                        {
                            state.error = Some(format!("{err:#}"));
                        } else {
                            config.default_model = Some(choice.model.clone());
                            app.items
                                .push(ChatItem::Info(format!("default model: {}", choice.model)));
                            app.status = app.t("tui.status.Ready").to_string();
                            keep = false;
                        }
                    }
                    Err(err) => state.error = Some(format!("{err:#}")),
                }
            }
        }
        KeyCode::Up => {
            let len = state.filtered().len();
            if len > 0 {
                state.selected = if state.selected == 0 {
                    len - 1
                } else {
                    state.selected - 1
                };
            }
        }
        KeyCode::Down => {
            let len = state.filtered().len();
            if len > 0 {
                state.selected = if state.selected + 1 >= len {
                    0
                } else {
                    state.selected + 1
                };
            }
        }
        KeyCode::Backspace => {
            state.filter.pop();
            state.selected = 0;
        }
        KeyCode::Enter => {
            if let Some(choice) = state.selected_model().cloned() {
                match select_model(app, config, &choice) {
                    Ok(()) => {
                        app.items.push(ChatItem::Info(format!(
                            "model set to {} [{}]",
                            choice.model, choice.provider
                        )));
                        app.status = app.t("tui.status.Ready").to_string();
                        keep = false;
                    }
                    Err(err) => state.error = Some(format!("{err:#}")),
                }
            }
        }
        KeyCode::Char(c)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            state.filter.push(c);
            state.selected = 0;
        }
        _ => {}
    }
    if keep {
        app.models = Some(state);
    }
}

fn handle_sessions_key(
    key: KeyEvent,
    app: &mut App,
    config: &mut Config,
    cwd: &Path,
    session: &mut Option<SessionLog>,
) {
    let Some(mut state) = app.sessions.take() else {
        return;
    };
    let mut keep = true;

    if state.confirm_delete {
        match key.code {
            KeyCode::Char('y') | KeyCode::Char('Y') | KeyCode::Enter => {
                if let Some(summary) = state.selected_session() {
                    match SessionLog::delete(cwd, &summary.id) {
                        Ok(()) => {
                            app.items
                                .push(ChatItem::Info(format!("deleted session {}", summary.id)));
                            match SessionLog::list(cwd) {
                                Ok(sessions) => state = SessionsState::ready(sessions),
                                Err(err) => state.error = Some(format!("{err:#}")),
                            }
                            state.selected = 0;
                        }
                        Err(err) => state.error = Some(format!("{err:#}")),
                    }
                }
                state.confirm_delete = false;
            }
            KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => {
                state.confirm_delete = false;
            }
            _ => {}
        }
        if keep {
            app.sessions = Some(state);
        }
        return;
    }

    if state.renaming {
        match key.code {
            KeyCode::Esc => {
                state.renaming = false;
                state.rename_input.clear();
            }
            KeyCode::Enter => {
                let name = state.rename_input.trim().to_string();
                if !name.is_empty() {
                    if let Some(summary) = state.selected_session() {
                        match SessionLog::rename(cwd, &summary.id, &name) {
                            Ok(()) => {
                                app.items.push(ChatItem::Info(format!(
                                    "renamed session {} to `{name}`",
                                    summary.id
                                )));
                                match SessionLog::list(cwd) {
                                    Ok(sessions) => state = SessionsState::ready(sessions),
                                    Err(err) => state.error = Some(format!("{err:#}")),
                                }
                            }
                            Err(err) => state.error = Some(format!("{err:#}")),
                        }
                    }
                }
                state.renaming = false;
                state.rename_input.clear();
            }
            KeyCode::Backspace => {
                state.rename_input.pop();
            }
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                state.rename_input.push(c);
            }
            _ => {}
        }
        if keep {
            app.sessions = Some(state);
        }
        return;
    }

    match key.code {
        KeyCode::Esc => {
            keep = false;
            app.show_status(app.t("ui.sessionUnchanged"));
        }
        KeyCode::Up => {
            state.selected = state.selected.saturating_sub(1);
        }
        KeyCode::Down => {
            let last = state.filtered().len().saturating_sub(1);
            state.selected = (state.selected + 1).min(last);
        }
        KeyCode::Backspace => {
            state.filter.pop();
            state.selected = 0;
        }
        KeyCode::Char('p') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            state.show_paths = !state.show_paths;
        }
        KeyCode::Char('s') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            state.newest_first = !state.newest_first;
        }
        KeyCode::Char('n') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            state.named_only = !state.named_only;
            state.selected = 0;
        }
        KeyCode::Char('r') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if let Some(summary) = state.selected_session() {
                state.renaming = true;
                state.rename_input = summary.name.clone().unwrap_or_default();
            }
        }
        KeyCode::Char('d') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if state.selected_session().is_some() {
                state.confirm_delete = true;
            }
        }
        KeyCode::Enter => {
            if let Some(summary) = state.selected_session() {
                match SessionLog::open(summary.path.clone()) {
                    Ok(log) => switch_session(app, config, session, log),
                    Err(err) => {
                        app.items.push(ChatItem::Error(format!("session: {err:#}")));
                        app.status = app.t("tui.status.Ready").to_string();
                    }
                }
                keep = false;
            }
        }
        KeyCode::Char(c)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            state.filter.push(c);
            state.selected = 0;
        }
        _ => {}
    }
    if keep {
        app.sessions = Some(state);
    }
}

/// Reloads the marketplace list in place after an action changes the state on
/// disk, keeping the current selection where possible.
fn refresh_marketplace_state(state: &mut MarketplacesState) {
    match crate::plugin_registry::marketplace_overview() {
        Ok(all) => {
            state.all = all;
            state.clamp_selection();
        }
        Err(err) => state.error = Some(format!("{err:#}")),
    }
}

fn handle_marketplace_outcome(outcome: MarketplaceOutcome, app: &mut App) {
    let (text, is_error) = match outcome {
        MarketplaceOutcome::Message(text) => (text, false),
        MarketplaceOutcome::Error(text) => (text, true),
    };
    if let Some(state) = app.marketplaces.as_mut() {
        state.busy = false;
        if is_error {
            state.error = Some(text);
        } else {
            state.message = Some(text);
            state.error = None;
        }
        refresh_marketplace_state(state);
    } else if is_error {
        app.items.push(ChatItem::Error(text));
    } else {
        app.items.push(ChatItem::Info(text));
        app.auto_scroll = true;
    }
    app.status = app.t("tui.status.Ready").to_string();
}

type MarketplacesTx = UnboundedSender<MarketplaceOutcome>;

fn handle_marketplaces_key(key: KeyEvent, app: &mut App, marketplaces_tx: &MarketplacesTx) {
    let Some(mut state) = app.marketplaces.take() else {
        return;
    };
    let mut keep = true;

    if state.adding {
        match key.code {
            KeyCode::Esc => {
                state.adding = false;
                state.add_input.clear();
            }
            KeyCode::Enter => {
                let source = state.add_input.trim().to_string();
                state.adding = false;
                state.add_input.clear();
                if !source.is_empty() {
                    state.busy = true;
                    state.message = None;
                    state.error = None;
                    let tx = marketplaces_tx.clone();
                    tokio::spawn(async move {
                        let result = crate::plugin_registry::add_marketplace(&source).await;
                        let _ = tx.send(match result {
                            Ok(text) => MarketplaceOutcome::Message(text),
                            Err(err) => MarketplaceOutcome::Error(format!("{err:#}")),
                        });
                    });
                }
            }
            KeyCode::Backspace => {
                state.add_input.pop();
            }
            KeyCode::Char(c)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
            {
                state.add_input.push(c);
            }
            _ => {}
        }
        app.marketplaces = Some(state);
        return;
    }

    if state.confirm_remove {
        match key.code {
            KeyCode::Char('y') | KeyCode::Char('Y') | KeyCode::Enter => {
                if let Some(marketplace) = state.selected_marketplace().cloned() {
                    match crate::plugin_registry::remove_marketplace(&marketplace.name) {
                        Ok(text) => {
                            state.message = Some(text);
                            state.error = None;
                            state.busy = false;
                            refresh_marketplace_state(&mut state);
                        }
                        Err(err) => state.error = Some(format!("{err:#}")),
                    }
                }
                state.confirm_remove = false;
            }
            KeyCode::Esc | KeyCode::Char('n') | KeyCode::Char('N') => {
                state.confirm_remove = false;
            }
            _ => {}
        }
        app.marketplaces = Some(state);
        return;
    }

    match key.code {
        KeyCode::Esc => {
            keep = false;
            app.show_status(app.t("ui.marketplacesClosed"));
        }
        KeyCode::Up => match state.pane {
            MarketplacePane::Marketplaces => {
                let len = state.marketplaces().len();
                if len > 0 {
                    state.selected = if state.selected == 0 {
                        len - 1
                    } else {
                        state.selected - 1
                    };
                }
            }
            MarketplacePane::Plugins => {
                let len = state.plugins().len();
                if len > 0 {
                    state.plugin_selected = if state.plugin_selected == 0 {
                        len - 1
                    } else {
                        state.plugin_selected - 1
                    };
                }
            }
        },
        KeyCode::Down => match state.pane {
            MarketplacePane::Marketplaces => {
                let len = state.marketplaces().len();
                if len > 0 {
                    state.selected = (state.selected + 1) % len;
                }
            }
            MarketplacePane::Plugins => {
                let len = state.plugins().len();
                if len > 0 {
                    state.plugin_selected = (state.plugin_selected + 1) % len;
                }
            }
        },
        KeyCode::Tab | KeyCode::BackTab => {
            // The filter targets the active pane, so switching panes drops it.
            // Keep the selected marketplace stable across that reset.
            let selected = state.selected_marketplace().map(|mp| mp.name.clone());
            state.pane = match state.pane {
                MarketplacePane::Marketplaces => MarketplacePane::Plugins,
                MarketplacePane::Plugins => MarketplacePane::Marketplaces,
            };
            state.filter.clear();
            if let Some(name) = selected {
                if let Some(index) = state.all.iter().position(|mp| mp.name == name) {
                    state.selected = index;
                }
            }
            state.clamp_selection();
        }
        KeyCode::Backspace => {
            state.filter.pop();
            state.clamp_selection();
        }
        KeyCode::Char('a') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            state.adding = true;
            state.add_input.clear();
        }
        KeyCode::Char('x') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if state.selected_marketplace().is_some() {
                state.confirm_remove = true;
            }
        }
        KeyCode::Char('r') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            state.busy = false;
            state.message = None;
            state.error = None;
            refresh_marketplace_state(&mut state);
        }
        KeyCode::Char('u') if key.modifiers.contains(KeyModifiers::CONTROL) => {
            if let Some(marketplace) = state.selected_marketplace() {
                let name = marketplace.name.clone();
                state.busy = true;
                state.message = None;
                state.error = None;
                let tx = marketplaces_tx.clone();
                tokio::spawn(async move {
                    let result = crate::plugin_registry::update_marketplace(&name).await;
                    let _ = tx.send(match result {
                        Ok(text) => MarketplaceOutcome::Message(text),
                        Err(err) => MarketplaceOutcome::Error(format!("{err:#}")),
                    });
                });
            }
        }
        KeyCode::Enter => match state.pane {
            MarketplacePane::Marketplaces => {
                if !state.plugins().is_empty() {
                    state.pane = MarketplacePane::Plugins;
                    state.plugin_selected = 0;
                    state.filter.clear();
                }
            }
            MarketplacePane::Plugins => {
                if let Some(plugin) = state.selected_plugin() {
                    let marketplace = state.selected_marketplace().map(|mp| mp.name.clone());
                    if plugin.installed {
                        match crate::plugin_registry::set_enabled(&plugin.name, !plugin.enabled) {
                            Ok(text) => {
                                state.message = Some(text);
                                state.error = None;
                                state.busy = false;
                                refresh_marketplace_state(&mut state);
                            }
                            Err(err) => state.error = Some(format!("{err:#}")),
                        }
                    } else if let Some(marketplace) = marketplace {
                        state.busy = true;
                        state.message = None;
                        state.error = None;
                        let tx = marketplaces_tx.clone();
                        let name = plugin.name.clone();
                        tokio::spawn(async move {
                            let result =
                                crate::plugin_registry::install(&name, Some(&marketplace)).await;
                            let _ = tx.send(match result {
                                Ok(text) => MarketplaceOutcome::Message(text),
                                Err(err) => MarketplaceOutcome::Error(format!("{err:#}")),
                            });
                        });
                    }
                }
            }
        },
        KeyCode::Char(c)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            state.filter.push(c);
            state.clamp_selection();
        }
        _ => {}
    }
    if keep {
        app.marketplaces = Some(state);
    }
}

fn switch_session(
    app: &mut App,
    _config: &mut Config,
    session: &mut Option<SessionLog>,
    log: SessionLog,
) {
    match log.messages() {
        Ok(messages) => {
            let id = log.id().to_string();
            app.items.clear();
            app.input_history.clear();
            app.attachments.clear();
            app.queued_attachments.clear();
            app.steering = crate::agent::Steering::new();
            app.follow_ups = crate::agent::Steering::new();
            app.close_assistant();
            let count = messages.len();
            restore_history(
                app,
                messages,
                format!(
                    "resumed session {id} ({count} message{})",
                    if count == 1 { "" } else { "s" }
                ),
            );
            app.session_name = log.name();
            let totals = log.usage_totals();
            app.tokens_in = totals.input;
            app.tokens_out = totals.output;
            app.tokens_cache_read = totals.cache_read;
            app.tokens_cache_write = totals.cache_write;
            app.cost = totals.cost;
            app.cache_hit_rate = totals.cache_hit_rate;
            app.context_used = log.context_tokens();
            app.invalidate_render_cache();
            app.auto_scroll = true;
            *session = Some(log);
            app.show_status(app.tf("terminal.notice.ResumedId", &[("id", &id)]));
        }
        Err(err) => {
            app.items.push(ChatItem::Error(format!("session: {err:#}")));
            app.status = app.t("tui.status.Ready").to_string();
        }
    }
}

fn restore_history(app: &mut App, messages: Vec<Message>, resumed: String) {
    for message in &messages {
        match message.role.as_str() {
            "user" => {
                if let Some(content) = message.display() {
                    if !content.trim().is_empty() {
                        app.input_history.push(content.clone());
                    }
                    app.items.push(ChatItem::User(content));
                }
            }
            "assistant" => {
                if let Some(content) = message.display() {
                    let phase = if message
                        .tool_calls
                        .as_ref()
                        .is_some_and(|calls| !calls.is_empty())
                    {
                        crate::agent::MessagePhase::Commentary
                    } else {
                        crate::agent::MessagePhase::FinalAnswer
                    };
                    app.items.push(ChatItem::Assistant {
                        text: content,
                        phase,
                    });
                }
            }
            _ => {}
        }
    }
    app.history = messages;
    app.items.push(ChatItem::Info(resumed));
}

/// Tone for an MCP connection state, so the listing colors healthy servers,
/// caution states, and failures differently.
fn mcp_tone(status: &McpStatus) -> Tone {
    match status {
        McpStatus::Connected => Tone::Success,
        McpStatus::NeedsAuth | McpStatus::NeedsTrust => Tone::Warning,
        McpStatus::Disabled => Tone::Dim,
        McpStatus::Error(_) => Tone::Error,
    }
}

fn mcp_listing(statuses: &[McpStatusRow], lang: crate::i18n::Language) -> ChatItem {
    if statuses.is_empty() {
        return ChatItem::Info(crate::i18n::t(lang, "terminal.noMcpServers").to_string());
    }
    let rows = statuses
        .iter()
        .map(|row_data| {
            let name = &row_data.name;
            let status = &row_data.status;
            let tools = if row_data.tools > 0 {
                format!(
                    " \u{b7} {}",
                    crate::i18n::tf(
                        lang,
                        "ui.mcpTools",
                        &[("count", &row_data.tools.to_string())],
                    )
                )
            } else {
                String::new()
            };
            let detail = format!(
                "{} \u{b7} {}{tools}",
                row_data.source,
                mcp_exposure_label(row_data.exposure, lang)
            );
            let mut row = ListRow::new(name.clone())
                .status(
                    match status {
                        McpStatus::Connected => crate::i18n::t(lang, "ui.connected").to_string(),
                        McpStatus::NeedsAuth => crate::i18n::t(lang, "ui.needsAuth").to_string(),
                        McpStatus::NeedsTrust => crate::i18n::t(lang, "ui.needsTrust").to_string(),
                        McpStatus::Disabled => crate::i18n::t(lang, "ui.disabled").to_string(),
                        McpStatus::Error(error) => {
                            crate::i18n::tf(lang, "common.errorDetail", &[("value0", error)])
                        }
                    },
                    mcp_tone(status),
                )
                .detail(detail);
            // Authorization opens a browser and waits for the callback, so it
            // cannot run inside a turn. The listing is where the user finds out
            // how to do it themselves.
            if matches!(status, McpStatus::NeedsAuth) {
                row = row.note(crate::i18n::tf(
                    lang,
                    "terminal.authorizeMcp",
                    &[("name", name)],
                ));
            }
            row
        })
        .collect();
    ChatItem::Listing {
        title: crate::i18n::tf(
            lang,
            "terminal.mcpServerCount",
            &[("count", &statuses.len().to_string())],
        ),
        rows,
    }
}

/// How a server's tools reach the model, in the language on screen.
fn mcp_exposure_label(exposure: McpExposure, lang: crate::i18n::Language) -> String {
    let key = match exposure {
        McpExposure::Deferred => "ui.exposureDeferred",
        McpExposure::Direct => "ui.exposureDirect",
        McpExposure::Hidden => "ui.exposureHidden",
    };
    crate::i18n::t(lang, key).to_string()
}

/// Installed plugins as a structured listing for `/plugins`, including the
/// marketplace, version, description, and on-disk path of each entry.
fn plugins_listing() -> Result<ChatItem> {
    let state = crate::plugin_registry::load_state()?;
    if state.plugins.is_empty() {
        return Ok(ChatItem::Info(
            "no plugins installed — use /plugins install <name>@<marketplace>".to_string(),
        ));
    }
    let rows = state
        .plugins
        .values()
        .map(|plugin| {
            let marketplace = plugin
                .marketplace
                .as_deref()
                .map(|marketplace| format!("@{marketplace}"))
                .unwrap_or_default();
            let version = plugin
                .version
                .as_deref()
                .map(|version| format!(" v{version}"))
                .unwrap_or_default();
            let (label, tone) = if plugin.enabled {
                (format!("enabled{version}"), Tone::Success)
            } else {
                (format!("disabled{version}"), Tone::Dim)
            };
            let mut row = ListRow::new(format!("{}{marketplace}", plugin.name)).status(label, tone);
            if let Some(description) = &plugin.description {
                row = row.note(description.clone());
            }
            row.note(format!("path: {}", plugin.path.display()))
        })
        .collect();
    Ok(ChatItem::Listing {
        title: format!("Plugins ({})", state.plugins.len()),
        rows,
    })
}

fn handle_model_result(catalogs: ModelCatalogs, app: &mut App) {
    let Some(state) = app.models.as_ref() else {
        return;
    };
    let provider = state.provider.clone();
    let current = state.current.clone();
    let default = state.default.clone();
    if catalogs.choices.is_empty() {
        app.models = None;
        let message = if catalogs.errors.is_empty() {
            app.t("ui.providerReturnedNoModels").to_string()
        } else {
            format!("models: {}", catalogs.errors.join("; "))
        };
        app.items.push(ChatItem::Error(message));
        app.status = app.t("tui.status.Ready").to_string();
        return;
    }
    if !catalogs.errors.is_empty() {
        app.items.push(ChatItem::Info(format!(
            "some providers returned no models — {}",
            catalogs.errors.join("; ")
        )));
        app.auto_scroll = true;
    }
    let count = catalogs.choices.len();
    app.status = app.tf(
        "terminal.notice.CountModelSPickOne",
        &[("count", &count.to_string())],
    );
    app.models = Some(ModelsState::ready(
        catalogs.choices,
        provider,
        current,
        default,
    ));
}

fn start_clipboard_paste(
    app: &App,
    sender: &UnboundedSender<ClipboardResult>,
    read: impl FnOnce() -> media::Paste + Send + 'static,
) {
    let generation = app.input_generation;
    let sender = sender.clone();
    tokio::spawn(async move {
        let result = tokio::task::spawn_blocking(read)
            .await
            .map_err(|error| format!("clipboard: {error}"));
        let _ = sender.send((generation, result));
    });
}

fn apply_clipboard_paste(app: &mut App, generation: u64, result: Result<media::Paste, String>) {
    // A slow clipboard (including Universal Clipboard) belongs to the draft
    // that requested it, not a message composed after sending or clearing it.
    if generation != app.input_generation {
        return;
    }
    match result {
        Ok(media::Paste::Paths(paths)) => insert_pasted_paths(app, &paths),
        Ok(media::Paste::Text(text)) => {
            app.insert_input(&text);
            app.auto_scroll = true;
        }
        Ok(media::Paste::Empty { types }) => app.show_status(nothing_to_attach(&types, app.lang)),
        Err(error) => app.show_status(app.tf(
            "terminal.notice.FailedToPasteFromClipboardError",
            &[("error", &error.to_string())],
        )),
    }
}

fn handle_paste(text: String, app: &mut App, config: &Config) {
    let mut text = text;
    text.retain(|ch| ch != '\r' && ch != '\n');
    if let Some(state) = app.connect.as_mut() {
        state.input.push_str(&text);
    } else if let Some(state) = app.models.as_mut() {
        state.filter.push_str(&text);
        state.selected = 0;
    } else if let Some(state) = app.sessions.as_mut() {
        if state.renaming {
            state.rename_input.push_str(&text);
        } else {
            state.filter.push_str(&text);
            state.selected = 0;
        }
    } else {
        let text = repair_empty_pasted_image_name(&text).unwrap_or(text);
        app.insert_input(&text);
        app.auto_scroll = true;
        refresh_suggestions(app, config);
    }
}

/// JetBrains' terminal image paste occasionally sends an existing temporary
/// file named `pasted-image-.png`: the slot meant to distinguish the image is
/// empty. It reaches us as bracketed text paste rather than as Ctrl+V, so the
/// core's content-addressed clipboard path never gets a chance to name it.
/// Copy only that exact malformed shape beside itself and fill the slot with
/// the attachment's content id. Ordinary pasted paths and text are untouched.
fn repair_empty_pasted_image_name(text: &str) -> Option<String> {
    let path = PathBuf::from(text);
    let name = path.file_name()?.to_str()?;
    let extension = path.extension()?.to_str()?;
    if !name.eq_ignore_ascii_case(&format!("pasted-image-.{extension}")) {
        return None;
    }
    let part = media::load_attachment(&path).ok()?;
    if !matches!(part, crate::llm::ContentPart::ImageUrl { .. }) {
        return None;
    }
    let repaired = path.with_file_name(format!(
        "pasted-image-{}.{}",
        media::attachment_id(&part),
        extension
    ));
    if !repaired.exists() {
        std::fs::copy(&path, &repaired).ok()?;
    }
    Some(repaired.display().to_string())
}

/// Routes pointer interaction to suggestions, otherwise scrolling the chat or
/// starting a text selection.
fn handle_mouse(mouse: MouseEvent, app: &mut App, config: &Config, terminal_area: Rect) {
    match mouse.kind {
        MouseEventKind::ScrollUp => {
            if ui::suggestion_index_at(app, terminal_area, mouse.column, mouse.row).is_some() {
                app.suggestion_index = app.suggestion_index.saturating_sub(1);
            } else {
                app.scroll_up(3);
            }
        }
        MouseEventKind::ScrollDown => {
            if ui::suggestion_index_at(app, terminal_area, mouse.column, mouse.row).is_some() {
                app.suggestion_index =
                    (app.suggestion_index + 1).min(app.suggestions.len().saturating_sub(1));
            } else {
                app.scroll_down(3);
            }
        }
        MouseEventKind::Moved => {
            if let Some(index) =
                ui::suggestion_index_at(app, terminal_area, mouse.column, mouse.row)
            {
                app.suggestion_index = index;
            }
        }
        MouseEventKind::Down(MouseButton::Left) => {
            app.selection = None;
            if let Some(index) =
                ui::suggestion_index_at(app, terminal_area, mouse.column, mouse.row)
            {
                app.suggestion_index = index;
                let is_path = app.suggestions[index].insert.is_some();
                if complete_suggestion(app) {
                    if is_path {
                        refresh_suggestions(app, config);
                    } else {
                        app.suggestions.clear();
                        app.suggestion_index = 0;
                    }
                }
            } else if let Some((line, column)) =
                ui::message_position_at(app, terminal_area, mouse.column, mouse.row)
            {
                // A click on the jump row returns to the newest output; a click
                // on a link opens the browser; anything else starts a text
                // selection.
                let area = ui::transcript_area(terminal_area, app);
                if let Some(rect) = ui::jump_to_end_rect(app, area) {
                    if mouse.row == rect.y
                        && mouse.column >= rect.x
                        && mouse.column < rect.x.saturating_add(rect.width)
                    {
                        app.scroll_to_bottom();
                        return;
                    }
                }
                app.selection = Some(Selection::new(line, column));
            }
        }
        MouseEventKind::Drag(MouseButton::Left) => {
            if app.selection.is_some() {
                if let Some((line, column)) =
                    ui::message_position_at(app, terminal_area, mouse.column, mouse.row)
                {
                    if let Some(selection) = app.selection.as_mut() {
                        selection.cursor = (line, column);
                    }
                }
            }
        }
        MouseEventKind::Up(MouseButton::Left) => {
            // Copy-on-select: a drag copies the text and clears the highlight. A
            // plain click drops the one-cell selection, and opens the browser
            // when it landed on a link.
            if let Some(selection) = app.selection {
                if selection.anchor == selection.cursor {
                    let (line, column) = selection.anchor;
                    app.selection = None;
                    if let Some(url) = ui::link_at(app, line, column) {
                        open_url(app, &url);
                    }
                } else {
                    copy_selection(app);
                }
            }
        }
        _ => {}
    }
}

/// Opens a transcript link in the platform's browser, detached from the
/// terminal, and says so in the transcript's tip line.
fn open_url(app: &mut App, url: &str) {
    match oxide_core::mcp_oauth::open_browser(url) {
        Ok(_) => app.show_status(app.tf("terminal.notice.OpeningUrl", &[("url", url)])),
        Err(err) => app.show_status(app.tf(
            "terminal.notice.CouldNotOpenUrlErr",
            &[("url", url), ("err", &err.to_string())],
        )),
    }
}

/// Queues a message typed while the agent is busy. Attachments gathered with
/// `Ctrl+V` and `@path` image/pdf references travel with it, so a steer sent
/// mid-run contributes the same context the idle send path would.
fn queue_while_busy(app: &mut App, raw: &str, cwd: &Path, follow_up: bool) {
    // Keep the composer's own attachments separate from media discovered via
    // `@path`: on a rejected boundary send only the former belong back in the
    // composer, since the latter will be resolved from the still-present text
    // on the next Enter.
    let composer = app.take_attachments();
    let mut names: Vec<String> = composer.iter().map(Attachment::display).collect();
    let mut parts: Vec<ContentPart> = composer
        .iter()
        .map(|attachment| attachment.part.clone())
        .collect();
    for path in media::referenced_attachments(raw, cwd) {
        match media::load_attachment(&path) {
            Ok(part) => {
                names.push(path.display().to_string());
                parts.push(part);
            }
            Err(err) => app
                .items
                .push(ChatItem::Error(format!("attachment: {err:#}"))),
        }
    }
    if raw.is_empty() && parts.is_empty() {
        return;
    }
    let message = if parts.is_empty() {
        Message::user(raw)
    } else {
        Message::user_parts(raw, parts)
    };
    // The label the queue shows and the transcript paints at delivery names
    // each attachment by the file it was queued from, which the message's parts
    // do not carry.
    let label = sent_message(raw, &names);
    let accepted = if follow_up {
        app.follow_ups.push_labeled(message.clone(), label)
    } else {
        app.steering.push_labeled(message.clone(), label)
    };
    if !accepted {
        for attachment in composer {
            app.restore_attachment(attachment);
        }
        app.show_status(app.t("tui.status.ResponseFinishedPressEnterToSendAsTheNextTurn"));
        return;
    }
    // The message carries the attachment's bytes; the file name it was shown by
    // is the composer's own, so keep it beside the queue until `Alt+Up` puts the
    // attachment back.
    app.queued_attachments.extend(
        composer
            .into_iter()
            .map(|attachment| (attachment.id, attachment.path)),
    );
    app.remember_input(raw);
    app.clear_input();
    // The queued message is not a transcript turn yet: it waits in the
    // composer's `Steering:`/`Follow-up:` list (above the box) until the run
    // delivers it, when `AgentEvent::Steered` paints it as a turn, like Pi.
    if follow_up {
        app.status = app.t("tui.status.QueuedAsTheNextTurn").to_string();
    } else {
        app.status = app.t("tui.status.SteeringActiveResponse").to_string();
    }
}

/// Pulls every queued message back into the editor so it can be edited or
/// extended before it is sent, like Pi's `app.message.dequeue`. The queued text
/// leads and whatever is already in the editor follows, so typing while busy
/// then dequeuing reads as one message with the new text appended.
fn dequeue_messages(app: &mut App) {
    let mut queued = app.steering.drain_all();
    queued.extend(app.follow_ups.drain_all());
    if queued.is_empty() {
        // Nothing is waiting, so every recorded attachment belongs to a message
        // the run has already consumed.
        app.queued_attachments.clear();
        app.show_status(app.t("ui.noQueuedMessagesToRestore"));
        return;
    }

    // A queued message's attachments have no text form, so put them back with
    // the pending attachments rather than dropping them when the text is
    // edited, named by the file each was queued from.
    let (texts, restored_media) = restore_queued_messages(app, &queued);

    let current = app.input.trim_matches('\n');
    let combined = if current.trim().is_empty() {
        texts.join("\n\n")
    } else {
        format!("{}\n\n{current}", texts.join("\n\n"))
    };
    app.input = combined;
    app.input_cursor = app.input.len();

    // Queued messages are shown in the transcript as they are typed, so drop
    // those entries: they were never sent and are editable again. The entry may
    // name the files it was sent with under the message the text does not
    // carry.
    for text in texts.iter().rev() {
        let with_media = format!("{text}\n• ");
        if let Some(index) = app.items.iter().rposition(|item| {
            matches!(item, ChatItem::User(shown) if shown == text || shown.starts_with(&with_media))
        }) {
            app.items.remove(index);
            app.mark_render_dirty(index);
        }
    }

    let count = texts.len();
    let media = if restored_media > 0 {
        format!(
            " and {restored_media} attachment{}",
            if restored_media == 1 { "" } else { "s" }
        )
    } else {
        String::new()
    };
    app.show_status(format!(
        "restored {count} queued message{}{media} to the editor",
        if count == 1 { "" } else { "s" }
    ));
}

/// The transcript line for a message being sent: the text as typed, then one
/// row per attachment naming the file it carried, which is what the composer
/// showed it by — a `@path` reference the text already names is repeated here
/// as the file the reference resolved to.
fn sent_message(raw: &str, names: &[String]) -> String {
    if names.is_empty() {
        return raw.to_string();
    }
    let mut shown = raw.to_string();
    for name in names {
        shown.push_str("\n• ");
        shown.push_str(name);
    }
    shown
}

/// The text to put back for each queued message, with every attachment those
/// messages carried restored to the composer and named by the file it was queued
/// from — a part holds the bytes but not that name. Returns the texts in queue
/// order and how many attachments came back.
///
/// A file's own text is a part of the message like an image, so what was typed
/// is what the composer did not attach: the id of a part the composer queued as
/// an attachment is in the record whether that part is an image, a document or a
/// file's text, and the text parts left over are the message itself. An
/// attachment the run has already consumed matches no part the queue still
/// holds, so it is forgotten rather than landing on another message.
fn restore_queued_messages(app: &mut App, queued: &[Message]) -> (Vec<String>, usize) {
    let records = std::mem::take(&mut app.queued_attachments);
    let mut texts = Vec::with_capacity(queued.len());
    let mut restored = 0usize;
    for message in queued {
        let Some(crate::llm::MessageContent::Parts(parts)) = &message.content else {
            texts.push(match &message.content {
                Some(crate::llm::MessageContent::Text(text)) => text.clone(),
                _ => String::new(),
            });
            continue;
        };
        let mut typed: Vec<&str> = Vec::new();
        for part in parts {
            let Some(record) = records
                .iter()
                .find(|record| record.0 == media::attachment_id(part))
            else {
                if let crate::llm::ContentPart::Text { text } = part {
                    typed.push(text);
                }
                continue;
            };
            let before = app.attachments.len();
            match &record.1 {
                Some(path) => {
                    app.add_attachment_from(part.clone(), path.clone());
                }
                None => {
                    app.add_attachment(part.clone());
                }
            }
            if app.attachments.len() > before {
                restored += 1;
            }
        }
        texts.push(typed.join("\n"));
    }
    (texts, restored)
}

/// Copies the active mouse selection, if any, reporting the result. Returns
/// whether a selection was present.
fn copy_selection(app: &mut App) -> bool {
    let Some(selection) = app.selection.take() else {
        return false;
    };
    let text = selection.text(&app.lines, &app.line_joins);
    if text.trim().is_empty() {
        app.show_status(app.t("ui.nothingToCopy"));
        return true;
    }
    match crate::clipboard::copy(&text) {
        Ok(()) => app.show_status(app.tf(
            "terminal.message.CopiedCountChars",
            &[("count", &text.chars().count().to_string())],
        )),
        Err(err) => app.items.push(ChatItem::Error(format!("copy: {err:#}"))),
    }
    true
}

/// `/copy` copies the last assistant message; `/copy all` copies the whole
/// visible transcript.
fn copy_command(app: &mut App, all: bool) {
    let text = if all {
        app.transcript_text()
    } else {
        match app.items.iter().rev().find_map(|item| match item {
            ChatItem::Assistant { text, .. } if !text.trim().is_empty() => Some(text.clone()),
            _ => None,
        }) {
            Some(text) => text,
            None => {
                app.show_status(app.t("ui.nothingToCopy"));
                return;
            }
        }
    };
    if text.trim().is_empty() {
        app.show_status(app.t("ui.nothingToCopy"));
        return;
    }
    match crate::clipboard::copy(&text) {
        Ok(()) => app.show_status(app.tf(
            "terminal.message.CopiedCountChars",
            &[("count", &text.chars().count().to_string())],
        )),
        Err(err) => app.items.push(ChatItem::Error(format!("copy: {err:#}"))),
    }
}

fn handle_trust_key(key: KeyEvent, app: &mut App, config: &mut Config, cwd: &Path) {
    let Some(mut state) = app.trust.take() else {
        return;
    };
    let mut keep = true;
    match key.code {
        KeyCode::Left | KeyCode::Char('h') => state.selected = 0,
        KeyCode::Right | KeyCode::Char('l') | KeyCode::Tab => state.selected = 1,
        KeyCode::Char('t') | KeyCode::Char('T') | KeyCode::Char('y') => state.selected = 0,
        KeyCode::Char('n') | KeyCode::Char('N') => state.selected = 1,
        KeyCode::Esc => {
            // Escape declines for this session without saving a decision.
            config.trusted = false;
            config.reload_ecosystem(cwd);
            app.items.push(ChatItem::Info(
                app.t("ui.projectResourcesNotTrusted").to_string(),
            ));
            return;
        }
        KeyCode::Enter => {
            let trusted = state.selected == 0;
            let path = crate::trust::TrustStore::path();
            let mut store = crate::trust::TrustStore::load().unwrap_or_default();
            store.set(cwd, trusted);
            if let Err(err) = store.save_to(&path) {
                app.items.push(ChatItem::Error(format!("{err:#}")));
            }
            config.trusted = trusted;
            config.reload_ecosystem(cwd);
            app.items.push(ChatItem::Info(if trusted {
                format!("trusted {} — project resources loaded", cwd.display())
            } else {
                format!("declined trust for {}", cwd.display())
            }));
            keep = false;
        }
        _ => {}
    }
    if keep && app.trust.is_none() {
        app.trust = Some(state);
    }
}

/// The model catalogs fetched from every logged-in provider, plus the providers
/// that failed so one stale credential cannot hide the others.
#[derive(Debug, Default)]
struct ModelCatalogs {
    choices: Vec<ModelChoice>,
    errors: Vec<String>,
}

/// The providers to list models for: the active one first, then every other
/// provider with a stored credential, each with a config pointed at it. A
/// custom provider is only included when a remembered endpoint gives it a base
/// URL of its own, since otherwise its catalog would be queried against the
/// active provider's endpoint.
fn model_providers(config: &Config) -> Vec<(String, Config)> {
    crate::config::provider_configs(config)
}

/// Switches the running session to a provider that already has a stored
/// credential: its key, model, and endpoint are applied, the choice is saved
/// for the next launch, and the footer follows.
fn switch_provider(app: &mut App, config: &mut Config, provider: &str) -> Result<String> {
    let (name, key) = crate::auth::select_stored(provider)?;
    config.apply_provider(&name, &key);
    config.persist_selection_at(&Config::config_path())?;
    refresh_reasoning(config);
    apply_model_state(app, config);
    Ok(name)
}

/// Refreshes the footer and picker state after the active provider or model
/// changed.
fn apply_model_state(app: &mut App, config: &mut Config) {
    app.reasoning = config.reasoning;
    app.model = config.model.clone();
    app.provider = config.provider.clone();
    app.subscription = config.is_subscription();
    app.show_thinking = config.supports_reasoning();
    app.available_providers = available_providers(config);
}

/// Selects a model from the picker, switching providers first when the chosen
/// model belongs to another logged-in one, and remembers it for that provider.
fn select_model(app: &mut App, config: &mut Config, choice: &ModelChoice) -> Result<()> {
    let mut selected = config.clone();
    if crate::auth::canonical_provider(&selected.provider)
        != crate::auth::canonical_provider(&choice.provider)
    {
        let (name, key) = crate::auth::select_stored(&choice.provider)?;
        selected.apply_provider(&name, &key);
    }
    selected.apply_login_options(&choice.model, "", "");
    selected.persist_selection_at(&Config::config_path())?;
    refresh_reasoning(&mut selected);
    *config = selected;
    apply_model_state(app, config);
    Ok(())
}

/// Adopts another logged-in provider after the active one was logged out, or
/// clears the credential when none is left.
fn logout_active_provider(app: &mut App, config: &mut Config, provider: &str) -> String {
    let Some(next) = crate::auth::stored_providers().into_iter().next() else {
        config.api_key.clear();
        config.provider.clear();
        apply_model_state(app, config);
        return format!("logged out of {provider} — run /connect to reconnect");
    };
    match switch_provider(app, config, &next) {
        Ok(name) => format!(
            "logged out of {provider} — switched to {} · model {}",
            crate::auth::provider_label(&name),
            config.model
        ),
        Err(err) => format!("logged out of {provider}; {err:#}"),
    }
}

/// What a browser login in the background has to say: the code and URL to show
/// the reader, and then the credential it minted or the reason it could not.
enum LoginStep {
    Code { url: String, code: String },
    Token(String),
    Failed(String),
}

/// One of those, tagged with the attempt it belongs to. A login the reader
/// walked away from is still polling — the browser round trip cannot be called
/// off from here — so it names its attempt and an answer meant for a dialog that
/// has been replaced is dropped rather than painted into the one that replaced
/// it.
struct LoginEvent {
    attempt: u64,
    step: LoginStep,
}

/// A login's catalog response, including reasoning metadata when the model did
/// not move. Its original selection identifies which session can still use it.
struct AdoptedCatalog {
    provider: String,
    from: String,
    base_url: String,
    model: String,
    reasoning: Option<crate::config::ModelReasoning>,
}

/// Reads the provider's own listing after a login the dialog has already saved,
/// off the UI thread: a catalog lookup is a network round trip, and the reader
/// is back at the prompt. The model it lands on is handed to the event loop
/// rather than written here, since that loop is the one writer of `config.json`.
fn start_catalog_lookup(tx: &UnboundedSender<AdoptedCatalog>, config: &Config, provider: &str) {
    let tx = tx.clone();
    let mut adopted = config.clone();
    let provider = crate::auth::canonical_provider(provider);
    let from = config.model.clone();
    tokio::spawn(async move {
        adopted.adopt_provider_catalog().await;
        // The provider's pi.dev catalog is the fallback for a model whose
        // listing carries no effort metadata; a fresh login is the moment it
        // is worth warming, since the launch's look ran before this credential
        // existed.
        adopted.ensure_reasoning_supported(None).await;
        let _ = tx.send(AdoptedCatalog {
            provider,
            from,
            base_url: adopted.base_url,
            model: adopted.model,
            reasoning: adopted.reasoning_supported,
        });
    });
}

/// Takes the model a login's catalog lookup adopted, when the session is still
/// on the provider it was read for and still on the model it was read over: a
/// reader who moved on in the meantime is not dragged back by an answer about a
/// selection they have left.
fn apply_adopted_catalog(
    app: &mut App,
    config: &mut Config,
    adopted: AdoptedCatalog,
    selection_path: &Path,
) {
    if crate::auth::canonical_provider(&config.provider) != adopted.provider
        || config.model != adopted.from
        || config.base_url != adopted.base_url
    {
        return;
    }
    let changed = config.model != adopted.model;
    if changed {
        config.apply_login_options(&adopted.model, "", "");
    }
    config.reasoning_supported = adopted.reasoning;
    apply_model_state(app, config);
    app.context_limit = context_limit(config);
    if changed {
        if let Err(error) = config.persist_selection_at(selection_path) {
            app.items.push(ChatItem::Error(format!("{error:#}")));
        }
        app.items.push(ChatItem::Info(format!(
            "model set to {} — what {} serves",
            config.model, config.provider
        )));
        app.auto_scroll = true;
    }
}

/// Paints one step of a browser login. The code and URL land in the dialog it
/// belongs to (a dialog the reader closed is left alone, since nothing is
/// waiting on it any more), the minted credential moves it on to the settings
/// it can still edit, and a failure puts the choice back where it started with
/// the reason beside it. Anything from an attempt the dialog has moved past is
/// dropped here.
fn handle_login_event(event: LoginEvent, app: &mut App, config: &mut Config) {
    if event.attempt != app.login_attempt {
        return;
    }
    match event.step {
        LoginStep::Code { url, code } => {
            if let Some(state) = app.connect.as_mut() {
                if matches!(state.step, ConnectStep::Browser { .. }) {
                    // The code is short-lived and has to be typed into a browser
                    // window, so it goes to the clipboard beside the dialog.
                    let _ = crate::clipboard::copy(&code);
                    state.authorization = Some(Authorization { url, code });
                }
            }
        }
        LoginStep::Token(token) => {
            let Some(mut state) = app.connect.take() else {
                return;
            };
            let ConnectStep::Browser { provider } = state.step.clone() else {
                app.connect = Some(state);
                return;
            };
            let canonical = crate::auth::canonical_provider(&provider);
            state.key = token;
            open_connect_options(&mut state, &canonical, provider, config);
            app.connect = Some(state);
        }
        LoginStep::Failed(error) => {
            if let Some(state) = app.connect.as_mut() {
                if matches!(state.step, ConnectStep::Browser { .. }) {
                    state.step = ConnectStep::Provider;
                    state.authorization = None;
                    state.error = Some(error);
                }
            }
        }
    }
}

/// Runs a provider's browser login off the UI thread: the code and URL come back
/// for the dialog to show, and the credential it mints is what gets stored. Every
/// event it sends names `attempt`, so the dialog it was started for is the only
/// one it can answer.
fn start_device_login(provider: String, attempt: u64, tx: &UnboundedSender<LoginEvent>) {
    let tx = tx.clone();
    tokio::spawn(async move {
        let Some(client_id) = crate::auth::device_flow_client(&provider) else {
            let _ = tx.send(LoginEvent {
                attempt,
                step: LoginStep::Failed(format!("{provider} does not log in through the browser")),
            });
            return;
        };
        let http = oxide_core::network::client_builder()
            .timeout(std::time::Duration::from_secs(30))
            .build()
            .unwrap_or_else(|_| oxide_core::network::client());
        let codes = tx.clone();
        let result = crate::llm::copilot::login(&http, client_id, |login| {
            let _ = codes.send(LoginEvent {
                attempt,
                step: LoginStep::Code {
                    url: login.verification_uri.clone(),
                    code: login.user_code.clone(),
                },
            });
        })
        .await;
        let step = match result {
            Ok(token) => LoginStep::Token(token),
            Err(err) => LoginStep::Failed(format!("{err:#}")),
        };
        let _ = tx.send(LoginEvent { attempt, step });
    });
}

fn handle_connect_key(key: KeyEvent, app: &mut App, config: &mut Config) {
    let Some(mut state) = app.connect.take() else {
        return;
    };
    let mut keep = true;
    match key.code {
        KeyCode::Esc => {
            keep = false;
            app.show_status(app.t("ui.connectCancelled"));
        }
        KeyCode::Enter => {
            let value = state.input.trim().to_string();
            match state.step.clone() {
                ConnectStep::Provider => {
                    let provider = if value.is_empty() {
                        crate::auth::known_providers()[state.selected]
                            .name
                            .to_string()
                    } else {
                        resolve_provider_choice(&value)
                    };
                    state.input.clear();
                    state.error = None;
                    state.authorization = None;
                    let canonical = crate::auth::canonical_provider(&provider);
                    if crate::auth::device_flow_client(&provider).is_some() {
                        // A provider that logs in through the browser is waited
                        // on by the event loop rather than typed into here.
                        app.pending_login = Some(provider.clone());
                        state.step = ConnectStep::Browser { provider };
                    } else if crate::auth::is_local(&provider) {
                        // A model server on this machine has no credential to
                        // ask for, so the dialog goes straight to what can still
                        // be chosen: the model and the endpoint it answers at.
                        open_connect_options(&mut state, &canonical, provider, config);
                    } else {
                        state.step = ConnectStep::Key { provider };
                    }
                }
                ConnectStep::Browser { .. } => {}
                ConnectStep::Key { provider } => {
                    if value.is_empty() && !state.is_connected(&provider) {
                        state.error = Some(app.t("terminal.message.EnterAnApiKey").to_string());
                    } else {
                        let canonical = crate::auth::canonical_provider(&provider);
                        state.key = value;
                        open_connect_options(&mut state, &canonical, provider.clone(), config);
                    }
                }
                ConnectStep::Options { provider } => {
                    state.commit_focus();
                    let fields = ConnectState::option_fields(&provider);
                    let current = fields
                        .iter()
                        .position(|field| *field == state.focus)
                        .unwrap_or(0);
                    if current + 1 < fields.len() {
                        state.focus_field(fields[current + 1]);
                    } else {
                        match save_connect(app, config, &state, &provider) {
                            Ok(name) => {
                                app.items.push(ChatItem::Info(format!(
                                    "logged in to {} · model {}",
                                    crate::auth::provider_label(&name),
                                    config.model
                                )));
                                // What that account really serves is what the
                                // provider's own listing says, which the event
                                // loop reads while the reader is back at the
                                // prompt.
                                app.pending_catalog = Some(name);
                                app.status = app.t("tui.status.Ready").to_string();
                                keep = false;
                            }
                            Err(err) => state.error = Some(format!("{err:#}")),
                        }
                    }
                }
            }
        }
        KeyCode::Backspace => match state.step.clone() {
            ConnectStep::Provider => {
                state.input.pop();
                state.error = None;
            }
            // The browser login is not something Backspace walks out of: the
            // code it waits on is already with GitHub.
            ConnectStep::Browser { .. } => {}
            ConnectStep::Key { .. } => {
                if state.input.is_empty() {
                    state.step = ConnectStep::Provider;
                    state.error = None;
                } else {
                    state.input.pop();
                    state.error = None;
                }
            }
            ConnectStep::Options { provider } => {
                if state.input.is_empty() {
                    let fields = ConnectState::option_fields(&provider);
                    let current = fields
                        .iter()
                        .position(|field| *field == state.focus)
                        .unwrap_or(0);
                    if current == 0 {
                        state.step = ConnectStep::Key { provider };
                        state.input = state.key.clone();
                        state.error = None;
                    } else {
                        state.focus_field(fields[current - 1]);
                    }
                } else {
                    state.input.pop();
                    state.error = None;
                }
            }
        },
        KeyCode::Up => match state.step.clone() {
            ConnectStep::Provider if state.input.is_empty() => {
                state.selected = state.selected.saturating_sub(1);
            }
            ConnectStep::Options { provider } => {
                let fields = ConnectState::option_fields(&provider);
                let current = fields
                    .iter()
                    .position(|field| *field == state.focus)
                    .unwrap_or(0);
                if current > 0 {
                    state.focus_field(fields[current - 1]);
                }
            }
            _ => {}
        },
        KeyCode::Down => match state.step.clone() {
            ConnectStep::Provider if state.input.is_empty() => {
                state.selected = (state.selected + 1).min(crate::auth::known_providers().len() - 1);
            }
            ConnectStep::Options { provider } => {
                let fields = ConnectState::option_fields(&provider);
                let current = fields
                    .iter()
                    .position(|field| *field == state.focus)
                    .unwrap_or(0);
                if current + 1 < fields.len() {
                    state.focus_field(fields[current + 1]);
                }
            }
            _ => {}
        },
        KeyCode::Char(c)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT) =>
        {
            state.input.push(c);
            state.error = None;
        }
        _ => {}
    }
    if keep {
        app.connect = Some(state);
    }
}

/// Moves the dialog from the credential to the optional settings it can still
/// edit, seeded with what this provider is configured with now. The active
/// provider's live values win over its preset, which matters for an endpoint
/// set by hand in the file.
fn open_connect_options(
    state: &mut ConnectState,
    canonical: &str,
    provider: String,
    config: &Config,
) {
    if canonical == crate::auth::canonical_provider(&config.provider) {
        state.model = config.model.clone();
        state.base_url = config.base_url.clone();
    } else {
        state.model = config.model_for_provider(canonical);
        state.base_url = config.base_url_for_provider(canonical);
    }
    state.portkey_config = if canonical == "portkey" {
        config.portkey_config.clone()
    } else {
        String::new()
    };
    state.step = ConnectStep::Options { provider };
    state.focus = ConnectField::Model;
    state.input = state.model.clone();
    state.error = None;
    state.authorization = None;
}

/// Saves a login from the dialog: stores a new key (or reuses the stored one),
/// applies the optional model/endpoint/Config ID, and persists the selection. A
/// provider that needs no credential is applied as it stands rather than looked
/// up in the store, where it would have nothing to find.
fn save_connect(
    app: &mut App,
    config: &mut Config,
    state: &ConnectState,
    provider: &str,
) -> Result<String> {
    let (name, key) = crate::auth::resolve_login(provider, &state.key)?;
    config.apply_provider(&name, &key);
    config.apply_login_options(&state.model, &state.base_url, &state.portkey_config);
    config.persist_selection_at(&Config::config_path())?;
    apply_model_state(app, config);
    Ok(name)
}

fn ensure_session<'a>(session: &'a mut Option<SessionLog>, cwd: &Path) -> Result<&'a SessionLog> {
    if session.is_none() {
        *session = Some(SessionLog::create(cwd)?);
    }
    Ok(session.as_ref().expect("session was just created"))
}

fn handle_agent_event(event: AgentEvent, app: &mut App) {
    match event {
        AgentEvent::ApprovalRequest { id, tool, detail } => {
            app.status = app.t("tui.waitingApproval").to_string();
            let line = app.tf(
                "tui.approve",
                &[("tool", &tool), ("hint", approval_hint(app))],
            );
            app.items
                .push(ChatItem::Info(format!("{line}\n  {detail}")));
            app.pending_approval = Some(PendingApproval { id, tool });
        }
        // The terminal is not given an asker, so the model is never offered the
        // `ask` tool here: the questions are shown for a run that got one from
        // elsewhere (a client that drives the same loop), which nobody can
        // answer in this transcript.
        AgentEvent::QuestionRequest { .. } => {
            app.status = app.t("ui.waitingForAnAnswer").to_string();
            app.items.push(ChatItem::Info(
                app.t("ui.aQuestionArrivedThatThisTerminalCannotAnswer")
                    .to_string(),
            ));
        }
        // Nothing was painted for it here, so a request nobody answered is not
        // announced either: the tool result already says so in the transcript.
        AgentEvent::QuestionClosed { .. } => {}
        AgentEvent::SessionTitle { title } => {
            app.session_name = Some(title);
        }
        // A message typed while the run was busy has now been delivered. Until
        // this point it lived in the composer's queued list, not the transcript,
        // the way Pi holds pending messages above the editor.
        AgentEvent::Steered {
            message,
            label,
            follow_up,
        } => {
            app.status = if follow_up {
                app.t("tui.status.QueuedFollowUpSent").to_string()
            } else {
                app.t("ui.steeringMessageSent").to_string()
            };
            // The records for this message's attachments are consumed with it,
            // so a later dequeue does not try to restore them onto another
            // turn. The label already names the files it carried.
            if let Some(crate::llm::MessageContent::Parts(parts)) = &message.content {
                app.queued_attachments
                    .retain(|(id, _)| !parts.iter().any(|part| media::attachment_id(part) == *id));
            }
            let text = if label.is_empty() {
                message.display().unwrap_or_default()
            } else {
                label
            };
            app.items.push(ChatItem::User(text));
        }
        AgentEvent::Text(delta) => {
            // Clear any `retrying...` notice now that output is flowing again.
            app.status = app.t("tui.status.Thinking").to_string();
            app.push_assistant_delta(delta);
        }
        AgentEvent::MessagePhase(phase) => app.set_assistant_phase(phase),
        AgentEvent::ThinkingDelta(delta) => {
            app.close_assistant();
            app.push_thinking_delta(delta);
            app.status = app.t("tui.status.Thinking").to_string();
        }
        AgentEvent::Thought { millis } => app.finish_thinking(millis),
        AgentEvent::ThoughtDone { .. } => {
            // The step's text is committed: a later step (or a retry's discard)
            // must not merge into or remove this step's bubble.
            app.close_assistant();
        }
        AgentEvent::Retrying {
            attempt,
            max,
            delay_ms,
        } => {
            app.discard_thinking();
            app.discard_assistant();
            app.status = format!(
                "retrying ({attempt}/{max}) in {}s...",
                delay_ms.div_ceil(1000).max(1)
            );
        }
        AgentEvent::SubagentActivity { agent, tool, args } => {
            // A `task` call is opaque until it returns, so the subagent's latest
            // activity stands in for the result it has not produced yet.
            let tools = app.subagent.as_ref().map_or(0, |state| state.tools) + 1;
            app.status = format!("{agent} · {tool}");
            app.subagent = Some(SubagentState {
                agent,
                tool,
                args,
                tools,
            });
        }
        AgentEvent::ToolCall { name, args } => {
            app.close_assistant();
            app.running_tool = Some((name.clone(), std::time::Instant::now()));
            app.items.push(ChatItem::Tool { name, args });
            app.status = app.t("tui.status.RunningTool").to_string();
        }
        AgentEvent::ToolProgress { name, chunk } => {
            let append = matches!(
                app.items.last(),
                Some(ChatItem::ToolProgress { name: last, .. }) if last == &name
            );
            if append {
                let index = app.items.len() - 1;
                if let Some(ChatItem::ToolProgress { output, .. }) = app.items.last_mut() {
                    append_tool_progress(output, &chunk);
                }
                app.mark_render_dirty(index);
            } else {
                app.items.push(ChatItem::ToolProgress {
                    name,
                    output: trailing_text(&chunk, MAX_TOOL_PROGRESS_BYTES),
                });
            }
        }
        AgentEvent::ToolResult {
            name,
            args,
            output,
            is_error,
            diff,
            millis,
            ..
        } => {
            app.running_tool = None;
            app.subagent = None;
            // The tool this question was about has resolved (answered, or denied
            // when the prompt timed out), so the composer stops asking for it.
            if app
                .pending_approval
                .as_ref()
                .is_some_and(|pending| pending.tool == name)
            {
                app.pending_approval = None;
            }
            app.resolve_tool(name, args, output, is_error, diff, millis);
            app.status = app.t("tui.status.Thinking").to_string();
        }
        AgentEvent::Usage {
            source,
            model_calls: _,
            input,
            output,
            cache_read,
            cache_write,
            cost,
            context_tokens,
        } => {
            app.tokens_in = app.tokens_in.saturating_add(input);
            app.tokens_out = app.tokens_out.saturating_add(output);
            app.tokens_cache_read = app.tokens_cache_read.saturating_add(cache_read);
            app.tokens_cache_write = app.tokens_cache_write.saturating_add(cache_write);
            app.cost += cost;
            // `input` is the uncached prompt only; the cached prefix is still
            // part of the context that occupies the window.
            if !matches!(source, oxide_core::agent::UsageSource::Background) {
                app.context_used = context_tokens.unwrap_or_else(|| {
                    input.saturating_add(cache_read).saturating_add(cache_write)
                });
            }
            if cache_read + cache_write > 0 {
                let prompt = input + cache_read + cache_write;
                if prompt > 0 {
                    app.cache_hit_rate = Some(cache_read as f64 / prompt as f64 * 100.0);
                }
            }
        }
        AgentEvent::ContextWindow { tokens, .. } => app.context_limit = tokens,
        AgentEvent::Compaction {
            summary,
            summarized,
            tokens_before,
            read_files,
            modified_files,
        } => {
            app.items.push(ChatItem::Compaction {
                summary,
                summarized,
                tokens_before,
                read_files,
                modified_files,
            });
        }
        AgentEvent::Branch {
            history,
            prompt,
            message,
            summary,
        } => {
            app.running_tool = None;
            app.busy = false;
            app.busy_since = None;
            app.pending_approval = None;
            app.close_assistant();
            app.status = app.t("tui.status.Ready").to_string();
            app.auto_scroll = true;
            app.reset_history(history);
            app.set_input(prompt);
            if let Some(summary) = summary {
                app.items.push(ChatItem::Branch { summary });
            }
            app.items.push(ChatItem::Info(message));
        }
        AgentEvent::Error(message) => {
            // The turn produced nothing, so its partial reasoning goes with it.
            app.discard_thinking();
            app.items.push(ChatItem::Error(message));
        }
        AgentEvent::Finished(history) => {
            app.history = history;
            // A completed run closes its input queues so a sender racing the
            // boundary gets a reliable rejection. The next turn needs fresh
            // queues of its own, as the desktop and RPC hosts already create.
            app.steering = crate::agent::Steering::new();
            app.follow_ups = crate::agent::Steering::new();
            app.queued_attachments.clear();
            app.workspace_paths = None;
            app.running_tool = None;
            app.subagent = None;
            app.busy = false;
            app.busy_since = None;
            app.pending_approval = None;
            app.close_assistant();
            app.status = app.t("tui.status.Ready").to_string();
        }
    }
}

fn append_tool_progress(output: &mut String, chunk: &str) {
    if !output.is_empty() {
        output.push('\n');
    }
    output.push_str(chunk);
    if output.len() > MAX_TOOL_PROGRESS_BYTES {
        const MARKER: &str = "…\n";
        *output = format!(
            "{MARKER}{}",
            trailing_text(output, MAX_TOOL_PROGRESS_BYTES - MARKER.len())
        );
    }
}

fn trailing_text(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut start = text.len() - max_bytes;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::approvals::ApprovalStore;
    use crate::config::{Config, Reasoning};
    use std::path::Path;

    fn test_app() -> App {
        App::new(
            "test-model".to_string(),
            "/tmp".to_string(),
            Reasoning::Auto,
        )
    }

    #[tokio::test]
    async fn slow_clipboard_does_not_block_typing_and_inserts_paths_at_the_caret() {
        let mut app = test_app();
        let (sender, mut receiver) = unbounded_channel();
        let (release, gate) = std::sync::mpsc::channel();
        start_clipboard_paste(&app, &sender, move || {
            gate.recv().unwrap();
            media::Paste::Paths(vec![PathBuf::from("/tmp/screenshot.png")])
        });
        app.insert_input("explain this");
        app.input_cursor = "explain".len();
        assert!(receiver.try_recv().is_err());
        release.send(()).unwrap();
        let (generation, paste) =
            tokio::time::timeout(std::time::Duration::from_secs(2), receiver.recv())
                .await
                .unwrap()
                .unwrap();
        apply_clipboard_paste(&mut app, generation, paste);
        assert_eq!(app.input, "explain /tmp/screenshot.png this");
        assert!(app.attachments.is_empty());
    }

    #[test]
    fn late_clipboard_results_never_enter_a_cleared_or_replaced_draft() {
        let mut app = test_app();
        let original = app.input_generation;
        app.clear_input();
        app.insert_input("a new message");
        apply_clipboard_paste(
            &mut app,
            original,
            Ok(media::Paste::Text("old clipboard".into())),
        );
        assert_eq!(app.input, "a new message");
        let original = app.input_generation;
        app.set_input("recalled message".into());
        apply_clipboard_paste(
            &mut app,
            original,
            Ok(media::Paste::Paths(vec!["/tmp/old.png".into()])),
        );
        assert_eq!(app.input, "recalled message");
    }

    /// The tests that redirect `settings.json` through `OXIDE_SETTINGS_FILE`
    /// take turns: the variable is process-wide, so two of them running at the
    /// same time would write into each other's file.
    fn settings_env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// What a paste reports: the clipboard's own types are the one thing that
    /// tells a copy this read could not take from a clipboard that was empty.
    #[test]
    fn a_paste_that_found_nothing_says_what_the_clipboard_held() {
        assert_eq!(
            nothing_to_attach("", crate::i18n::Language::EnGb),
            "nothing to attach from the clipboard"
        );
        assert_eq!(
            nothing_to_attach(
                "public.tiff, NSStringPboardType",
                crate::i18n::Language::EnGb
            ),
            "nothing to attach from the clipboard (it holds public.tiff, NSStringPboardType)"
        );
    }

    #[test]
    fn approval_answers_parse_from_the_composer() {
        assert_eq!(parse_approval_answer("y"), Some(Decision::Once));
        assert_eq!(parse_approval_answer(" Yes "), Some(Decision::Once));
        assert_eq!(parse_approval_answer("a"), Some(Decision::Always));
        assert_eq!(parse_approval_answer("ALWAYS"), Some(Decision::Always));
        assert_eq!(
            parse_approval_answer("n"),
            Some(Decision::Deny { message: None })
        );
        assert_eq!(
            parse_approval_answer("deny"),
            Some(Decision::Deny { message: None })
        );
        // Anything else refuses the tool and reaches the agent as guidance.
        assert_eq!(
            parse_approval_answer("use a narrower command"),
            Some(Decision::Deny {
                message: Some("use a narrower command".to_string())
            })
        );
        assert_eq!(parse_approval_answer("   "), None);
    }

    fn approval_broker(dir: &Path) -> ApprovalBroker {
        ApprovalBroker::from_store(
            ApprovalStore::load_from(dir.join("approvals.json")),
            crate::approval::APPROVAL_TIMEOUT,
        )
    }

    fn approval_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("oxide_{name}_{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn a_typed_always_is_remembered_for_the_project() {
        let dir = approval_dir("tui_approval_always");
        let broker = Arc::new(approval_broker(&dir));
        let (tx, mut rx) = unbounded_channel();
        let approve = broker.approver(&dir, tx, crate::agent::Steering::new());
        let answered = tokio::spawn(approve("bash".into(), "rm -rf /tmp/x".into()));

        let mut app = test_app();
        handle_agent_event(rx.recv().await.unwrap(), &mut app);
        let pending = app.pending_approval.as_ref().expect("a waiting approval");
        assert_eq!(pending.tool, "bash");
        assert!(app.items.iter().any(|item| matches!(
            item,
            ChatItem::Info(text) if text.contains("approve `bash`?") && text.contains("rm -rf /tmp/x")
        )));

        app.set_input("a".to_string());
        let decision = parse_approval_answer(&app.input).unwrap();
        answer_approval(&mut app, &broker, decision);

        assert!(answered.await.unwrap(), "always allow runs the tool");
        assert!(app.pending_approval.is_none());
        assert!(app.input.is_empty(), "the answer clears the composer");
        assert_eq!(broker.list(&dir), vec!["bash".to_string()]);
        assert!(app.items.iter().any(|item| matches!(
            item,
            ChatItem::Info(text) if text.contains("always allowed `bash`")
        )));

        // The stored rule answers the next request for the same tool without a
        // prompt, which is what keeps the three front-ends in step.
        let (tx, mut rx) = unbounded_channel();
        let approve = broker.approver(&dir, tx, crate::agent::Steering::new());
        assert!(approve("bash".into(), "ls".into()).await);
        assert!(rx.try_recv().is_err(), "no question the second time");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn a_typed_denial_reaches_the_agent_as_guidance() {
        let dir = approval_dir("tui_approval_deny");
        let broker = Arc::new(approval_broker(&dir));
        let steering = crate::agent::Steering::new();
        let (tx, mut rx) = unbounded_channel();
        let approve = broker.approver(&dir, tx, steering.clone());
        let answered = tokio::spawn(approve("bash".into(), "rm -rf /".into()));

        let mut app = test_app();
        handle_agent_event(rx.recv().await.unwrap(), &mut app);
        app.set_input("target just that directory".to_string());
        answer_approval_input(&mut app, &broker, "target just that directory");

        assert!(!answered.await.unwrap(), "a denial refuses the tool");
        let messages = steering.drain_all();
        assert_eq!(messages.len(), 1);
        assert_eq!(
            messages[0].display().as_deref(),
            Some("target just that directory")
        );

        // Esc denies without a message, and an empty line keeps the request
        // open with the hint.
        let broker = Arc::new(approval_broker(&dir));
        let (tx, mut rx) = unbounded_channel();
        let approve = broker.approver(&dir, tx, crate::agent::Steering::new());
        let answered = tokio::spawn(approve("bash".into(), "ls".into()));
        let mut app = test_app();
        handle_agent_event(rx.recv().await.unwrap(), &mut app);
        answer_approval_input(&mut app, &broker, "   ");
        assert!(
            app.pending_approval.is_some(),
            "an empty line answers nothing"
        );
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Status(text)) if text.contains("a = always")
        ));
        answer_approval(&mut app, &broker, Decision::Deny { message: None });
        assert!(!answered.await.unwrap());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn approvals_command_toggles_lists_and_clears() {
        let dir = approval_dir("tui_approvals_cmd");
        let path = dir.join("config.json");
        let store_path = dir.join("approvals.json");
        let mut store = ApprovalStore::load_from(store_path);
        store.allow(&dir, "bash").unwrap();
        let broker = ApprovalBroker::from_store(store, crate::approval::APPROVAL_TIMEOUT);

        let mut app = test_app();
        let mut config = Config::default();
        assert!(
            config.auto_approve,
            "gated tools run without asking by default"
        );

        handle_permissions_command(
            &mut app,
            &mut config,
            &broker,
            &dir,
            "/permissions on",
            &path,
        );
        assert!(!config.auto_approve);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["auto_approve"], serde_json::json!(false));

        handle_permissions_command(&mut app, &mut config, &broker, &dir, "/permissions", &path);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text))
                if text.contains("tool approvals: on") && text.contains("always allowed here: bash")
        ));

        handle_permissions_command(
            &mut app,
            &mut config,
            &broker,
            &dir,
            "/permissions off",
            &path,
        );
        assert!(config.auto_approve);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["auto_approve"], serde_json::json!(true));

        handle_permissions_command(
            &mut app,
            &mut config,
            &broker,
            &dir,
            "/permissions clear",
            &path,
        );
        assert!(broker.list(&dir).is_empty());
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("cleared this project's approvals")
        ));

        handle_permissions_command(
            &mut app,
            &mut config,
            &broker,
            &dir,
            "/permissions maybe",
            &path,
        );
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(text)) if text.contains("unknown /permissions option `maybe`")
        ));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn a_question_stops_when_its_tool_resolves_or_the_turn_ends() {
        let dir = approval_dir("tui_approval_stale");
        let broker = Arc::new(approval_broker(&dir));
        let (tx, mut rx) = unbounded_channel();
        let approve = broker.approver(&dir, tx, crate::agent::Steering::new());
        let answered = tokio::spawn(approve("bash".into(), "ls".into()));

        let mut app = test_app();
        handle_agent_event(rx.recv().await.unwrap(), &mut app);
        assert!(app.pending_approval.is_some());

        // The tool resolving without an answer (the prompt timed out) ends the
        // question, so the composer is a prompt again rather than a stale one.
        handle_agent_event(
            AgentEvent::ToolResult {
                name: "bash".into(),
                args: "{}".into(),
                output: app.t("terminal.message.Denied").into(),
                is_error: true,
                diff: None,
                media: Vec::new(),
                millis: 1,
            },
            &mut app,
        );
        assert!(app.pending_approval.is_none());

        // A turn that ends while the question is up (an abort) drops it too.
        let (tx, mut rx) = unbounded_channel();
        let approve = broker.approver(&dir, tx, crate::agent::Steering::new());
        let _unanswered = tokio::spawn(approve("write".into(), "file.txt".into()));
        handle_agent_event(rx.recv().await.unwrap(), &mut app);
        assert!(app.pending_approval.is_some());
        handle_agent_event(AgentEvent::Finished(Vec::new()), &mut app);
        assert!(app.pending_approval.is_none());
        assert!(app.steering.push(Message::user("next turn")));
        assert!(app.follow_ups.push(Message::user("after that")));

        answered.abort();
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn resumed_context_uses_the_backend_limit_for_the_selected_model() {
        let dir = approval_dir("tui_context_limit");
        let path = dir.join("session.jsonl");
        let header = serde_json::json!({
            "type": "session",
            "version": crate::session::SESSION_VERSION,
            "id": "context-limit-test",
            "timestamp": "2026-01-01T00:00:00Z",
            "cwd": dir,
        });
        std::fs::write(&path, format!("{header}\n")).unwrap();
        let log = SessionLog::open(path).unwrap();
        let kept = log.append(&Message::user("first request")).unwrap();
        log.append_compaction(
            "summary",
            kept,
            197007,
            Some(crate::compact::CompactionDetails {
                context_limit: Some(crate::compact::ModelContextLimit {
                    provider: "portkey".into(),
                    model: "gpt-5.6-sol".into(),
                    window: 200000,
                }),
                ..Default::default()
            }),
            None,
        )
        .unwrap();
        let mut config = Config {
            provider: "portkey".into(),
            model: "gpt-5.6-sol".into(),
            context_window: 1050000,
            ..Default::default()
        };
        assert_eq!(session_context_limit(&config, Some(&log)), 200000);
        config.model = "another-model".into();
        assert_eq!(session_context_limit(&config, Some(&log)), 1050000);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_failed_turn_keeps_its_error_after_completion() {
        let mut app = test_app();
        app.busy = true;
        handle_agent_event(
            AgentEvent::Error("the model returned an empty response".into()),
            &mut app,
        );
        handle_agent_event(AgentEvent::Finished(Vec::new()), &mut app);
        assert!(!app.busy);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(message)) if message == "the model returned an empty response"
        ));
    }

    #[test]
    fn merged_billing_does_not_inflate_the_terminal_context_reading() {
        let mut app = test_app();
        handle_agent_event(
            AgentEvent::Usage {
                model_calls: 1,
                source: oxide_core::agent::UsageSource::Main,
                input: 221000,
                output: 300,
                cache_read: 0,
                cache_write: 0,
                cost: 0.0,
                context_tokens: Some(111000),
            },
            &mut app,
        );
        assert_eq!(app.tokens_in, 221000);
        assert_eq!(app.context_used, 111000);
    }

    #[test]
    fn a_backend_context_window_updates_the_terminal_gauge() {
        let mut app = test_app();
        app.context_limit = 1_050_000;
        handle_agent_event(
            AgentEvent::ContextWindow {
                tokens: 200_000,
                provider: "deepseek".into(),
                model: "deepseek-flash".into(),
            },
            &mut app,
        );
        assert_eq!(app.context_limit, 200_000);
    }

    #[test]
    fn a_finished_step_survives_a_later_retry() {
        let mut app = test_app();
        handle_agent_event(AgentEvent::Text("summary".into()), &mut app);
        // The step commits (`ThoughtDone`), so a later step that fails before
        // emitting anything and retries must not discard this reply.
        handle_agent_event(AgentEvent::ThoughtDone { millis: 5 }, &mut app);
        assert!(!app.assistant_open);
        handle_agent_event(
            AgentEvent::Retrying {
                attempt: 1,
                max: 3,
                delay_ms: 500,
            },
            &mut app,
        );
        assert_eq!(app.items.len(), 1);
        assert!(matches!(
            &app.items[0],
            ChatItem::Assistant { text, .. } if text == "summary"
        ));
    }

    #[test]
    fn assistant_text_keeps_codexs_commentary_and_final_answer_phases() {
        let mut app = test_app();
        handle_agent_event(AgentEvent::Text("I'll inspect it.".into()), &mut app);
        handle_agent_event(
            AgentEvent::MessagePhase(crate::agent::MessagePhase::Commentary),
            &mut app,
        );
        assert!(matches!(
            &app.items[0],
            ChatItem::Assistant {
                phase: crate::agent::MessagePhase::Commentary,
                ..
            }
        ));

        handle_agent_event(AgentEvent::ThoughtDone { millis: 1 }, &mut app);
        handle_agent_event(AgentEvent::Text("It is fixed.".into()), &mut app);
        handle_agent_event(
            AgentEvent::MessagePhase(crate::agent::MessagePhase::FinalAnswer),
            &mut app,
        );
        assert!(matches!(
            &app.items[1],
            ChatItem::Assistant {
                phase: crate::agent::MessagePhase::FinalAnswer,
                ..
            }
        ));
    }

    #[test]
    fn generated_session_title_replaces_the_provisional_name() {
        let mut app = test_app();
        app.session_name = Some("/tmp/screenshot.png can you".into());
        handle_agent_event(
            AgentEvent::SessionTitle {
                title: "Improve session title generation".into(),
            },
            &mut app,
        );
        assert_eq!(
            app.session_name.as_deref(),
            Some("Improve session title generation")
        );
    }

    #[test]
    fn a_retry_discards_the_step_in_progress() {
        let mut app = test_app();
        handle_agent_event(AgentEvent::Text("partial".into()), &mut app);
        handle_agent_event(
            AgentEvent::Retrying {
                attempt: 1,
                max: 3,
                delay_ms: 500,
            },
            &mut app,
        );
        assert!(app.items.is_empty());
    }

    #[test]
    fn subagent_activity_reports_progress_and_clears_on_result() {
        let mut app = test_app();
        handle_agent_event(
            AgentEvent::ToolCall {
                name: "task".into(),
                args: r#"{"prompt":"review","subagent_type":"rust-reviewer"}"#.into(),
            },
            &mut app,
        );
        assert_eq!(app.status, "running tool...");
        assert!(app.subagent.is_none());

        for (tool, args) in [
            ("grep", r#"{"pattern":"resolve_tool"}"#),
            ("read", r#"{"path":"src/tui/ui.rs"}"#),
        ] {
            handle_agent_event(
                AgentEvent::SubagentActivity {
                    agent: "rust-reviewer".into(),
                    tool: tool.into(),
                    args: args.into(),
                },
                &mut app,
            );
        }
        let state = app.subagent.as_ref().expect("activity tracked");
        assert_eq!(state.agent, "rust-reviewer");
        assert_eq!(state.tool, "read");
        assert_eq!(state.tools, 2);
        assert_eq!(app.status, "rust-reviewer · read");

        handle_agent_event(
            AgentEvent::ToolResult {
                name: "task".into(),
                args: "{}".into(),
                output: "the report".into(),
                is_error: false,
                diff: None,
                media: Vec::new(),
                millis: 500,
            },
            &mut app,
        );
        assert!(app.subagent.is_none());
        assert!(app.running_tool.is_none());

        handle_agent_event(
            AgentEvent::SubagentActivity {
                agent: "rust-reviewer".into(),
                tool: "grep".into(),
                args: "{}".into(),
            },
            &mut app,
        );
        handle_agent_event(AgentEvent::Finished(vec![]), &mut app);
        assert!(app.subagent.is_none());
    }

    #[test]
    fn dequeue_returns_queued_messages_to_the_editor() {
        let mut app = test_app();
        app.busy = true;
        app.items.push(ChatItem::User("first".into()));
        app.items.push(ChatItem::User("second".into()));
        app.steering.push(Message::user("first"));
        app.follow_ups.push(Message::user("second"));
        app.input = "my extra context".into();
        assert_eq!(app.queued_count(), 2);

        dequeue_messages(&mut app);

        assert_eq!(app.queued_count(), 0);
        // Queued text leads so the typed text reads as appended context.
        assert_eq!(
            app.input, "first\n\nsecond\n\nmy extra context",
            "queued text should precede what was already typed"
        );
        assert_eq!(app.input_cursor, app.input.len());
        // The transcript entries were never sent, so they are gone.
        assert!(
            !app.items
                .iter()
                .any(|item| matches!(item, ChatItem::User(_))),
            "queued turns should be removed from the transcript"
        );
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Status(text)) if text == "restored 2 queued messages to the editor"
        ));
    }

    #[test]
    fn queued_steering_while_busy_keeps_attachments() {
        let mut app = test_app();
        app.busy = true;
        app.add_attachment(crate::llm::ContentPart::ImageUrl {
            image_url: crate::llm::ImageUrl {
                url: "data:image/png;base64,AAAA".into(),
                detail: None,
            },
        });

        queue_while_busy(&mut app, "look at this", Path::new("."), false);

        assert_eq!(app.queued_count(), 1);
        assert!(app.attachments.is_empty(), "attachments are consumed");
        let mut queued = app.steering.drain_all();
        let has_image = matches!(
            queued[0].content,
            Some(crate::llm::MessageContent::Parts(ref parts))
                if parts.iter().any(|part| matches!(part, crate::llm::ContentPart::ImageUrl { .. }))
        );
        assert!(has_image, "the queued message carries the image");
        assert!(
            !app.items
                .iter()
                .any(|item| matches!(item, ChatItem::User(_))),
            "the queued message is not a transcript turn until the run delivers it"
        );

        // Reading the queue above took the message out of it, so put it back:
        // pulling it back in is what the dequeue below tests.
        app.steering.push(queued.remove(0));
        dequeue_messages(&mut app);
        assert_eq!(app.input, "look at this");
        assert_eq!(app.attachments.len(), 1, "the attachment came back");
        assert!(
            !app.items
                .iter()
                .any(|item| matches!(item, ChatItem::User(_))),
            "the queued line goes with the message: {:?}",
            app.items
        );
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Status(text))
                if text == "restored 1 queued message and 1 attachment to the editor"
        ));
    }

    #[test]
    fn a_delivered_queued_message_paints_the_label_it_was_queued_with() {
        let mut app = test_app();
        app.busy = true;
        app.add_attachment_from(
            crate::llm::ContentPart::ImageUrl {
                image_url: crate::llm::ImageUrl {
                    url: "data:image/png;base64,AAAA".into(),
                    detail: None,
                },
            },
            PathBuf::from("/tmp/shot.png"),
        );
        queue_while_busy(&mut app, "look", Path::new("."), false);
        // The queue keeps the label naming the file, not just `[image]`.
        assert_eq!(
            app.steering.labels(),
            vec!["look\n• /tmp/shot.png".to_string()]
        );
        let label = app.steering.labels().remove(0);
        let message = app.steering.drain_all().remove(0);

        handle_agent_event(
            AgentEvent::Steered {
                message,
                label,
                follow_up: false,
            },
            &mut app,
        );

        assert!(matches!(
            app.items.last(),
            Some(ChatItem::User(text)) if text == "look\n• /tmp/shot.png"
        ));
        assert!(
            app.queued_attachments.is_empty(),
            "the delivered message consumes its records"
        );
    }

    #[test]
    fn a_rejected_busy_message_restores_only_composer_attachments() {
        let dir = std::env::temp_dir().join(format!(
            "oxide_tui_rejected_attachment_{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("reference.pdf"), b"%PDF-1.4\n").unwrap();
        let mut app = test_app();
        app.busy = true;
        app.input = "review @reference.pdf".into();
        app.input_cursor = app.input.len();
        app.add_attachment(crate::llm::ContentPart::ImageUrl {
            image_url: crate::llm::ImageUrl {
                url: "data:image/png;base64,AAAA".into(),
                detail: None,
            },
        });
        app.follow_ups.close();

        queue_while_busy(&mut app, "review @reference.pdf", &dir, true);

        assert_eq!(app.input, "review @reference.pdf");
        assert_eq!(app.attachments.len(), 1);
        assert!(matches!(
            app.attachments[0].part,
            crate::llm::ContentPart::ImageUrl { .. }
        ));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn attach_command_lists_removes_and_clears() {
        let mut app = test_app();
        let image = |data: &str| crate::llm::ContentPart::ImageUrl {
            image_url: crate::llm::ImageUrl {
                url: format!("data:image/png;base64,{data}"),
                detail: None,
            },
        };
        app.add_attachment(image("AAAA"));
        app.add_attachment(image("BBBB"));
        // A text attachment is listed by the name its own wrapper carries.
        app.add_attachment(crate::llm::ContentPart::Text {
            text: "<file name=\"notes.csv\">\na,b\n</file>".to_string(),
        });

        assert!(!handle_attach_command(&mut app, "hello"));
        assert!(handle_attach_command(&mut app, "/attach"));
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text))
                if text.contains("pending attachments")
                    && text.contains("3.")
                    && text.contains("notes.csv")
        ));

        assert!(handle_attach_command(&mut app, "/attach remove 1"));
        assert_eq!(app.attachments.len(), 2);

        assert!(handle_attach_command(&mut app, "/attach remove zzzz"));
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(text)) if text.contains("no attachment")
        ));

        assert!(handle_attach_command(&mut app, "/attach clear"));
        assert!(app.attachments.is_empty());
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("cleared 2")
        ));
    }

    #[test]
    fn a_command_is_matched_as_a_whole_word() {
        assert!(names_command("/attach", "/attach"));
        assert!(names_command("/attach remove 1", "/attach"));
        assert!(names_command("/plugins marketplace update", "/plugins"));
        // A longer word is another name, not this command with an argument:
        // `/attachments` and `/plugin` are what the catalog retired, and a
        // configured command of either name has to reach the agent.
        assert!(!names_command("/attachments", "/attach"));
        assert!(!names_command("/attachments remove 1", "/attach"));
        assert!(!names_command("/attachfoo", "/attach"));
        assert!(!names_command("/plugin", "/plugins"));
        assert!(!names_command("/pluginsfoo", "/plugins"));
    }

    #[test]
    fn a_retired_attach_spelling_is_left_to_the_prompt() {
        let mut app = test_app();
        app.add_attachment(crate::llm::ContentPart::Text {
            text: "<file name=\"notes.csv\">\na,b\n</file>".to_string(),
        });

        for retired in ["/attachments", "/attachments remove 1", "/attachfoo"] {
            assert!(!handle_attach_command(&mut app, retired), "{retired}");
        }
        // Nothing was listed, removed or complained about: the message is the
        // agent's, so the composer's attachments are exactly as they were.
        assert_eq!(app.attachments.len(), 1);
        assert!(app.items.is_empty());

        assert!(handle_attach_command(&mut app, "/attach list"));
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("notes.csv")
        ));
    }

    #[test]
    fn dequeuing_a_queued_attachment_restores_it() {
        let mut app = test_app();
        app.busy = true;
        app.add_attachment_from(
            crate::llm::ContentPart::ImageUrl {
                image_url: crate::llm::ImageUrl {
                    url: "data:image/png;base64,AAAA".into(),
                    detail: None,
                },
            },
            PathBuf::from("/tmp/shot.png"),
        );
        queue_while_busy(&mut app, "look", Path::new("."), false);
        assert!(app.attachments.is_empty());
        assert!(
            !app.items
                .iter()
                .any(|item| matches!(item, ChatItem::User(_))),
            "the queued message is not a transcript turn until the run delivers it"
        );

        dequeue_messages(&mut app);

        assert_eq!(app.input, "look");
        assert_eq!(
            app.attachments.len(),
            1,
            "the image returns as a pending attachment"
        );
        assert_eq!(
            app.attachments[0].display(),
            "/tmp/shot.png",
            "named by the file it was queued from, not by what it is"
        );
        assert!(
            !app.items
                .iter()
                .any(|item| matches!(item, ChatItem::User(_))),
            "the queued transcript entry is removed"
        );
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Status(text))
                if text == "restored 1 queued message and 1 attachment to the editor"
        ));
    }

    /// A file's own text is attached as a part of the message like an image, so
    /// pulling the message back must not take it for the text that was typed —
    /// the composer had it as an attachment and gets it back as one.
    #[test]
    fn dequeuing_returns_a_queued_text_attachment() {
        let mut app = test_app();
        app.busy = true;
        app.add_attachment_from(
            crate::llm::ContentPart::Text {
                text: "<file name=\"notes.csv\">\na,b\n</file>".to_string(),
            },
            PathBuf::from("/tmp/notes.csv"),
        );
        queue_while_busy(&mut app, "look", Path::new("."), false);
        assert!(app.attachments.is_empty());

        dequeue_messages(&mut app);

        assert_eq!(
            app.input, "look",
            "only what was typed goes back in the box"
        );
        assert_eq!(app.attachments.len(), 1, "the text file comes back");
        assert_eq!(app.attachments[0].display(), "/tmp/notes.csv");
    }

    /// An attachment belongs to the message that carried it: once the run has
    /// taken that message, the next `Alt+Up` must not put its file on a message
    /// that never held it.
    #[test]
    fn an_attachment_the_run_took_is_not_restored_onto_another_message() {
        let mut app = test_app();
        app.busy = true;
        app.add_attachment_from(
            crate::llm::ContentPart::ImageUrl {
                image_url: crate::llm::ImageUrl {
                    url: "data:image/png;base64,AAAA".into(),
                    detail: None,
                },
            },
            PathBuf::from("/tmp/shot.png"),
        );
        queue_while_busy(&mut app, "steer this", Path::new("."), false);

        // The run takes the steering message and its turn goes on.
        app.steering.drain_all();
        queue_while_busy(&mut app, "and then this", Path::new("."), false);

        dequeue_messages(&mut app);

        assert_eq!(app.input, "and then this");
        assert!(
            app.attachments.is_empty(),
            "the file went with the message the run took: {:?}",
            app.attachments
        );
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Status(text)) if text == "restored 1 queued message to the editor"
        ));
    }

    #[test]
    fn dequeue_with_nothing_queued_keeps_the_editor_and_says_so() {
        let mut app = test_app();
        app.input = "half a thought".into();
        dequeue_messages(&mut app);
        assert_eq!(app.input, "half a thought");
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Status(text)) if text == "no queued messages to restore"
        ));
    }

    #[test]
    fn dequeue_leaves_already_consumed_messages_alone() {
        let mut app = test_app();
        app.items.push(ChatItem::User("sent already".into()));
        app.follow_ups.push(Message::user("still waiting"));
        dequeue_messages(&mut app);
        assert_eq!(app.input, "still waiting");
        let users: Vec<&String> = app
            .items
            .iter()
            .filter_map(|item| match item {
                ChatItem::User(text) => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(
            users,
            ["sent already"],
            "the sent turn stays in the transcript"
        );
    }

    #[test]
    fn dequeue_shortcut_matches_pi() {
        let alt_up = KeyEvent::new(KeyCode::Up, KeyModifiers::ALT);
        assert!(is_dequeue_shortcut(&alt_up));
        assert!(!is_dequeue_shortcut(&KeyEvent::new(
            KeyCode::Up,
            KeyModifiers::NONE
        )));
        assert!(!use_windows_keybindings_for(false, false, false));
        assert!(use_windows_keybindings_for(true, false, false));
        assert!(use_windows_keybindings_for(false, true, true));
        assert!(!use_windows_keybindings_for(false, true, false));
        assert_eq!(dequeue_key_label_for(false, true), "Option+Up");
        assert_eq!(dequeue_key_label_for(false, false), "Alt+Up");
        assert_eq!(dequeue_key_label_for(true, false), "Alt+Q");
    }

    #[test]
    fn idle_tips_are_visible_in_the_transcript() {
        let mut app = test_app();
        // The busy-phase label is invisible when idle, so a tip must become a
        // transcript item for the user to see it.
        app.show_status("copied 12 chars");
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Status(text)) if text == "copied 12 chars"
        ));
        app.show_status("copied 34 chars");
        assert_eq!(
            app.items
                .iter()
                .filter(|item| matches!(item, ChatItem::Status(_)))
                .count(),
            1,
            "a repeated tip replaces the previous line"
        );
        app.items.push(ChatItem::Assistant {
            text: "an answer".into(),
            phase: crate::agent::MessagePhase::FinalAnswer,
        });
        app.show_status("copied 56 chars");
        assert_eq!(
            app.items
                .iter()
                .filter(|item| matches!(item, ChatItem::Status(_)))
                .count(),
            2,
            "a tip after other output starts a new line"
        );
    }

    #[test]
    fn restored_sessions_keep_internal_reasoning_private() {
        let mut app = test_app();
        let message = Message::assistant("the fix is in the loader", vec![]).with_thinking(vec![
            serde_json::json!({"type": "thinking", "thinking": "the test moved"}),
            serde_json::json!({"type": "redacted_thinking", "data": "x"}),
        ]);
        restore_history(&mut app, vec![message], "resumed".to_string());
        assert!(matches!(&app.items[0], ChatItem::Assistant { .. }));
        assert_eq!(
            app.history[0].reasoning_content().as_deref(),
            Some("the test moved")
        );
    }

    #[test]
    fn tool_progress_keeps_a_bounded_utf8_tail() {
        let mut output = "old".repeat(MAX_TOOL_PROGRESS_BYTES);
        append_tool_progress(&mut output, "latest 🚀");
        assert!(output.len() <= MAX_TOOL_PROGRESS_BYTES);
        assert!(output.starts_with("…\n"));
        assert!(output.ends_with("latest 🚀"));
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    #[test]
    fn user_messages_and_fork_points_are_one_based() {
        let history = vec![
            Message::user("first"),
            Message::assistant("reply", vec![]),
            Message::user("second"),
        ];
        let messages = user_messages(&history);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].0, 1);
        assert_eq!(messages[1].0, 2);
        assert_eq!(messages[1].1, "second");

        assert_eq!(fork_point(&history, 1).unwrap().0, 0);
        assert_eq!(fork_point(&history, 2).unwrap().0, 2);
        assert!(fork_point(&history, 3).is_none());
        assert!(fork_point(&history, 0).is_none());
    }

    #[test]
    fn provider_choice_maps_numbers_and_aliases() {
        let providers = crate::auth::known_providers();
        for (index, option) in providers.iter().enumerate() {
            assert_eq!(
                resolve_provider_choice(&(index + 1).to_string()),
                option.name,
                "{index}"
            );
        }
        assert_eq!(resolve_provider_choice("1"), "openai");
        assert_eq!(resolve_provider_choice("2"), "anthropic");
        assert_eq!(resolve_provider_choice("DeepSeek"), "deepseek");
        assert_eq!(resolve_provider_choice("Port-Key"), "portkey");
        assert_eq!(resolve_provider_choice("glm"), "zai");
        assert_eq!(resolve_provider_choice("gpt-4o"), "openai");
        assert_eq!(resolve_provider_choice("my-endpoint"), "my-endpoint");
        assert_eq!(
            resolve_provider_choice(&(providers.len() + 1).to_string()),
            (providers.len() + 1).to_string()
        );
    }

    #[test]
    fn paste_appends_to_input_and_connect_prompt() {
        let mut app = test_app();
        let config = Config::default();
        handle_paste("sk-abc\ndef".to_string(), &mut app, &config);
        assert_eq!(app.input, "sk-abcdef");

        app.connect = Some(ConnectState::new());
        handle_paste("deepseek".to_string(), &mut app, &config);
        assert_eq!(app.connect.as_ref().unwrap().input, "deepseek");
    }

    #[test]
    fn repairs_jetbrains_empty_pasted_image_name() {
        const PNG: &[u8] = &[
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48,
            0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00,
            0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78,
            0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
            0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ];
        let dir = std::env::temp_dir().join(format!(
            "oxide_empty_pasted_image_name_{}",
            std::process::id()
        ));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let malformed = dir.join("pasted-image-.png");
        std::fs::write(&malformed, PNG).unwrap();

        let mut app = test_app();
        handle_paste(
            malformed.display().to_string(),
            &mut app,
            &Config::default(),
        );

        let repaired = PathBuf::from(&app.input);
        assert_ne!(repaired, malformed);
        assert!(repaired
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("pasted-image-"));
        assert_ne!(repaired.file_name().unwrap(), "pasted-image-.png");
        assert_eq!(std::fs::read(repaired).unwrap(), PNG);
        assert_eq!(repair_empty_pasted_image_name("ordinary text"), None);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_effort_metadata_hides_controls_without_losing_explicit_effort() {
        let mut config = Config {
            provider: "test-explicit-effort".into(),
            model: "uncached-model".into(),
            reasoning: Reasoning::High,
            ..Config::default()
        };
        let mut app = test_app();
        refresh_reasoning(&mut config);
        apply_model_state(&mut app, &mut config);
        assert!(!app.show_thinking);
        assert_eq!(app.reasoning, Reasoning::High);
        assert_eq!(config.effective_reasoning(), Reasoning::High);
        cycle_reasoning(&mut app, &mut config, &mut None);
        assert_eq!(config.reasoning, Reasoning::High);
        assert!(!app.show_thinking);
    }

    #[test]
    fn login_catalog_refreshes_reasoning_without_changing_the_model() {
        let mut app = test_app();
        let mut config = Config::default();
        config.apply_provider("deepseek", "test-key");
        config.model = "account-model".into();
        let reasoning = crate::config::ModelReasoning {
            supported: vec![Reasoning::Low, Reasoning::High],
            default: Some(Reasoning::High),
        };
        let adopted = AdoptedCatalog {
            provider: config.provider.clone(),
            from: config.model.clone(),
            base_url: config.base_url.clone(),
            model: config.model.clone(),
            reasoning: Some(reasoning.clone()),
        };
        let path = approval_dir("catalog-unchanged").join("config.json");
        apply_adopted_catalog(&mut app, &mut config, adopted, &path);
        assert_eq!(config.reasoning_supported, Some(reasoning));
        assert!(app.show_thinking);
        assert!(!path.exists(), "unchanged selections need no config write");
    }

    #[test]
    fn login_catalog_remembers_the_adopted_model_and_resets_effort() {
        let mut app = test_app();
        let mut config = Config::default();
        config.apply_provider("deepseek", "test-key");
        config.reasoning = Reasoning::Medium;
        let adopted = AdoptedCatalog {
            provider: config.provider.clone(),
            from: config.model.clone(),
            base_url: config.base_url.clone(),
            model: "account-model".into(),
            reasoning: None,
        };
        let path = approval_dir("catalog-adopted").join("config.json");
        apply_adopted_catalog(&mut app, &mut config, adopted, &path);
        assert_eq!(config.model_for_provider("deepseek"), "account-model");
        assert_eq!(config.reasoning, Reasoning::Auto);
        assert_eq!(app.model, "account-model");
        assert_eq!(app.context_limit, context_limit(&config));
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(saved["provider_models"]["deepseek"], "account-model");
    }

    #[test]
    fn login_catalog_does_not_apply_after_the_endpoint_changes() {
        let mut app = test_app();
        let mut config = Config::default();
        let adopted = AdoptedCatalog {
            provider: config.provider.clone(),
            from: config.model.clone(),
            base_url: "https://previous.example/v1".into(),
            model: "previous-account-model".into(),
            reasoning: None,
        };
        let previous = config.model.clone();
        let path = approval_dir("catalog-stale").join("config.json");
        apply_adopted_catalog(&mut app, &mut config, adopted, &path);
        assert_eq!(config.model, previous);
        assert!(!path.exists());
    }

    #[test]
    fn connect_state_tracks_providers_that_are_already_logged_in() {
        let state = ConnectState {
            connected: vec!["openai".to_string(), "anthropic".to_string()],
            ..ConnectState::new()
        };

        assert!(state.is_connected("openai"));
        assert!(state.is_connected("OpenAI"));
        assert!(
            state.is_connected("gpt-4o"),
            "aliases resolve to their provider"
        );
        assert!(!state.is_connected("portkey"));
    }

    #[test]
    fn connect_selects_provider_then_waits_for_key() {
        let mut app = test_app();
        let mut config = Config::default();
        app.connect = Some(ConnectState::new());

        handle_connect_key(key(KeyCode::Char('2')), &mut app, &mut config);
        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);

        let state = app.connect.as_ref().unwrap();
        assert!(matches!(
            &state.step,
            ConnectStep::Key { provider } if provider == "anthropic"
        ));
        assert!(state.input.is_empty());
        assert!(state.error.is_none());
    }

    #[test]
    fn connect_enter_accepts_highlighted_provider() {
        let mut app = test_app();
        let mut config = Config::default();
        app.connect = Some(ConnectState::new());

        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);

        assert!(matches!(
            &app.connect.as_ref().unwrap().step,
            ConnectStep::Key { provider } if provider == "openai"
        ));
    }

    #[test]
    fn connect_arrows_select_provider_and_backspace_returns() {
        let mut app = test_app();
        let mut config = Config::default();
        app.connect = Some(ConnectState::new());

        handle_connect_key(key(KeyCode::Down), &mut app, &mut config);
        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);
        assert!(matches!(
            &app.connect.as_ref().unwrap().step,
            ConnectStep::Key { provider } if provider == "anthropic"
        ));

        handle_connect_key(key(KeyCode::Backspace), &mut app, &mut config);
        assert!(matches!(
            app.connect.as_ref().unwrap().step,
            ConnectStep::Provider
        ));
    }

    #[test]
    fn connect_starts_a_browser_login_for_a_provider_that_needs_one() {
        let mut app = test_app();
        let mut config = Config::default();
        app.connect = Some(ConnectState::new());

        for ch in "github-copilot".chars() {
            handle_connect_key(key(KeyCode::Char(ch)), &mut app, &mut config);
        }
        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);

        assert!(matches!(
            &app.connect.as_ref().unwrap().step,
            ConnectStep::Browser { provider } if provider == "github-copilot"
        ));
        assert_eq!(app.pending_login.as_deref(), Some("github-copilot"));

        // A provider whose credential is a pasted key is not sent to a browser.
        let mut app = test_app();
        app.connect = Some(ConnectState::new());
        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);
        assert!(matches!(
            &app.connect.as_ref().unwrap().step,
            ConnectStep::Key { provider } if provider == "openai"
        ));
        assert!(app.pending_login.is_none());
    }

    /// A model server on this machine asks for no credential, so choosing one is
    /// the whole login and the dialog moves on to what it can still choose.
    #[test]
    fn connect_goes_straight_to_the_settings_for_a_local_provider() {
        let mut app = test_app();
        let mut config = Config::default();
        app.connect = Some(ConnectState::new());

        for ch in "ollama".chars() {
            handle_connect_key(key(KeyCode::Char(ch)), &mut app, &mut config);
        }
        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);

        assert!(app.pending_login.is_none());
        let state = app.connect.as_ref().unwrap();
        assert!(
            matches!(&state.step, ConnectStep::Options { provider } if provider == "ollama"),
            "a local server has no key to ask for"
        );
        assert_eq!(state.model, config.model_for_provider("ollama"));
        assert_eq!(state.base_url, config.base_url_for_provider("ollama"));
        assert!(state.key.is_empty());
    }

    /// A login the reader walked away from is still polling, so its late answer
    /// has to be dropped rather than painted into the dialog that replaced it.
    #[test]
    fn an_answer_from_a_superseded_login_is_dropped() {
        let mut app = test_app();
        let mut config = Config::default();
        let mut state = ConnectState::new();
        state.step = ConnectStep::Browser {
            provider: "github-copilot".to_string(),
        };
        app.connect = Some(state);
        // A second login was started after that dialog was left behind, so the
        // event loop is no longer waiting on the first attempt.
        app.login_attempt = 2;

        handle_login_event(
            LoginEvent {
                attempt: 1,
                step: LoginStep::Code {
                    url: "https://github.com/login/device".to_string(),
                    code: "WDJB-MJHT".to_string(),
                },
            },
            &mut app,
            &mut config,
        );
        assert!(
            app.connect.as_ref().unwrap().authorization.is_none(),
            "the code of a login nobody is waiting on is not shown"
        );

        handle_login_event(
            LoginEvent {
                attempt: 1,
                step: LoginStep::Token("ghu_stale".to_string()),
            },
            &mut app,
            &mut config,
        );
        let state = app.connect.as_ref().unwrap();
        assert!(state.key.is_empty());
        assert!(matches!(state.step, ConnectStep::Browser { .. }));

        handle_login_event(
            LoginEvent {
                attempt: 1,
                step: LoginStep::Failed("the device flow was refused".to_string()),
            },
            &mut app,
            &mut config,
        );
        assert!(app.connect.as_ref().unwrap().error.is_none());

        // The attempt the dialog is on is the one that answers it.
        handle_login_event(
            LoginEvent {
                attempt: 2,
                step: LoginStep::Token("ghu_new".to_string()),
            },
            &mut app,
            &mut config,
        );
        let state = app.connect.as_ref().unwrap();
        assert_eq!(state.key, "ghu_new");
        assert!(matches!(state.step, ConnectStep::Options { .. }));
    }

    #[test]
    fn a_browser_login_shows_its_code_and_lands_on_the_settings() {
        let mut app = test_app();
        let mut config = Config::default();
        let mut state = ConnectState::new();
        state.step = ConnectStep::Browser {
            provider: "github-copilot".to_string(),
        };
        app.connect = Some(state);

        handle_login_event(
            LoginEvent {
                attempt: app.login_attempt,
                step: LoginStep::Code {
                    url: "https://github.com/login/device".to_string(),
                    code: "WDJB-MJHT".to_string(),
                },
            },
            &mut app,
            &mut config,
        );
        let state = app.connect.as_ref().unwrap();
        assert_eq!(
            state.authorization,
            Some(Authorization {
                url: "https://github.com/login/device".to_string(),
                code: "WDJB-MJHT".to_string(),
            })
        );
        assert!(matches!(state.step, ConnectStep::Browser { .. }));

        handle_login_event(
            LoginEvent {
                attempt: app.login_attempt,
                step: LoginStep::Token("ghu_abc".to_string()),
            },
            &mut app,
            &mut config,
        );
        let state = app.connect.as_ref().unwrap();
        assert_eq!(state.key, "ghu_abc");
        assert_eq!(state.model, config.model_for_provider("github-copilot"));
        assert!(
            matches!(&state.step, ConnectStep::Options { provider } if provider == "github-copilot")
        );
        assert!(state.authorization.is_none());
    }

    #[test]
    fn a_browser_login_that_failed_puts_the_choice_back() {
        let mut app = test_app();
        let mut config = Config::default();
        let mut state = ConnectState::new();
        state.step = ConnectStep::Browser {
            provider: "github-copilot".to_string(),
        };
        app.connect = Some(state);

        handle_login_event(
            LoginEvent {
                attempt: app.login_attempt,
                step: LoginStep::Failed("GitHub refused the device flow".to_string()),
            },
            &mut app,
            &mut config,
        );
        let state = app.connect.as_ref().unwrap();
        assert!(matches!(state.step, ConnectStep::Provider));
        assert_eq!(
            state.error.as_deref(),
            Some("GitHub refused the device flow")
        );

        // An answer for a dialog the reader closed is dropped rather than
        // reopening it.
        app.connect = None;
        handle_login_event(
            LoginEvent {
                attempt: app.login_attempt,
                step: LoginStep::Token("ghu_abc".to_string()),
            },
            &mut app,
            &mut config,
        );
        assert!(app.connect.is_none());
    }

    #[test]
    fn connect_key_step_opens_optional_settings() {
        let mut app = test_app();
        let mut config = Config::default();
        app.connect = Some(ConnectState::new());

        // Pick Portkey so the Config ID row is offered.
        handle_connect_key(key(KeyCode::Char('5')), &mut app, &mut config);
        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);
        handle_connect_key(key(KeyCode::Char('k')), &mut app, &mut config);
        handle_connect_key(key(KeyCode::Enter), &mut app, &mut config);

        let state = app.connect.as_ref().unwrap();
        assert!(matches!(&state.step, ConnectStep::Options { provider } if provider == "portkey"));
        assert_eq!(state.focus, ConnectField::Model);
        assert_eq!(state.key, "k");
        assert_eq!(state.model, config.model_for_provider("portkey"));
        assert_eq!(state.base_url, "https://api.portkey.ai/v1");
        assert!(ConnectState::option_fields("portkey").contains(&ConnectField::PortkeyConfig));
        assert!(!ConnectState::option_fields("openai").contains(&ConnectField::PortkeyConfig));

        handle_connect_key(key(KeyCode::Down), &mut app, &mut config);
        assert_eq!(app.connect.as_ref().unwrap().focus, ConnectField::BaseUrl);
        handle_connect_key(key(KeyCode::Down), &mut app, &mut config);
        assert_eq!(
            app.connect.as_ref().unwrap().focus,
            ConnectField::PortkeyConfig
        );
        handle_connect_key(key(KeyCode::Down), &mut app, &mut config);
        assert_eq!(
            app.connect.as_ref().unwrap().focus,
            ConnectField::PortkeyConfig,
            "the last row is a boundary"
        );
        handle_connect_key(key(KeyCode::Up), &mut app, &mut config);
        assert_eq!(app.connect.as_ref().unwrap().focus, ConnectField::BaseUrl);
    }

    #[test]
    fn connect_escape_cancels() {
        let mut app = test_app();
        let mut config = Config::default();
        app.connect = Some(ConnectState::new());

        handle_connect_key(key(KeyCode::Esc), &mut app, &mut config);

        assert!(app.connect.is_none());
    }

    #[test]
    fn ctrl_c_is_a_global_quit_shortcut() {
        assert!(is_quit_shortcut(&KeyEvent::new(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL
        )));
        assert!(!is_quit_shortcut(&key(KeyCode::Char('c'))));
        assert!(!is_quit_shortcut(&key(KeyCode::Char('d'))));
    }

    #[test]
    fn shift_enter_is_a_newline_shortcut() {
        assert!(is_newline_shortcut(&KeyEvent::new(
            KeyCode::Enter,
            KeyModifiers::SHIFT
        )));
        assert!(!is_newline_shortcut(&key(KeyCode::Enter)));
    }

    #[test]
    fn enter_steers_and_alt_enter_queues_a_follow_up() {
        assert!(!is_follow_up_enter(&key(KeyCode::Enter)));
        assert!(is_follow_up_enter(&KeyEvent::new(
            KeyCode::Enter,
            KeyModifiers::ALT
        )));
    }

    #[test]
    fn escape_clears_input_without_quitting() {
        let mut app = test_app();
        app.set_input("draft".to_string());

        escape_action(&mut app);
        assert!(app.input.is_empty());
        assert!(!app.should_quit);

        escape_action(&mut app);
        assert!(!app.should_quit);
    }

    #[test]
    fn help_lists_builtins_and_discovered_commands() {
        let mut config = Config::default();
        config
            .ecosystem
            .commands
            .push(crate::ecosystem::CommandDef {
                name: "review".to_string(),
                description: None,
                template: String::new(),
                agent: None,
                subtask: false,
            });

        let help = help_text(&config, crate::i18n::Language::DEFAULT);
        assert!(help.contains("built-in commands"));
        assert!(help.contains("/connect"));
        assert!(help.contains("/mcp"));
        assert!(help.contains("/notify"));
        assert!(help.contains("/plugins"));
        assert!(help.contains("/review"));
        // The shared rows spell the command the way the catalog does and say
        // what it takes there, so the help cannot name one the app cannot run.
        for builtin in crate::commands::builtin_entries_for(crate::commands::FrontEnd::Terminal) {
            assert!(
                help.contains(&format!("/{}", builtin.name)),
                "{}",
                builtin.name
            );
            assert!(help.contains(&builtin.description), "{}", builtin.name);
            match &builtin.arguments {
                Some(arguments) => assert!(
                    help.contains(&format!("/{} <{}>", builtin.name, arguments)),
                    "{}",
                    builtin.name
                ),
                None => assert!(help.contains(&format!("/{}  ", builtin.name))),
            }
        }
        // One spelling per command: no alias line, and no retired spelling
        // printed as though the terminal still took it.
        assert!(!help.contains("aliases:"));
        for retired in ["/mcps", "/approvals", "/access", "/thinking", "/sessions"] {
            assert!(!help.contains(retired), "{retired}");
        }
    }

    #[test]
    fn suggestions_show_for_slash_and_filter() {
        let config = Config::default();
        let mut app = test_app();

        app.set_input("/".to_string());
        refresh_suggestions(&mut app, &config);
        let names: Vec<&str> = app.suggestions.iter().map(|h| h.name.as_str()).collect();
        // The shared catalog's rows and the terminal's own alike.
        assert!(names.contains(&"mcp"));
        assert!(names.contains(&"model"));
        assert!(names.contains(&"permissions"));
        assert!(names.contains(&"spend"));
        assert!(names.contains(&"models"));
        assert!(names.contains(&"plugins"));
        // The terminal-only list and the catalog's overlap in neither direction.
        assert_eq!(
            names
                .iter()
                .filter(|name| crate::commands::builtin(name).is_some())
                .count(),
            crate::commands::builtin_entries_for(crate::commands::FrontEnd::Terminal).len()
        );

        app.set_input("/models".to_string());
        refresh_suggestions(&mut app, &config);
        assert!(app.suggestions.iter().any(|hint| hint.name == "models"));

        app.set_input("/mc".to_string());
        refresh_suggestions(&mut app, &config);
        // A row is offered by the spelling it will be written as, so `/mc`
        // narrows to `/mcp` alone.
        let narrowed: Vec<&str> = app
            .suggestions
            .iter()
            .map(|hint| hint.name.as_str())
            .collect();
        assert_eq!(narrowed, ["mcp"]);
        // A retired spelling is not a row and not a narrowing: the completion
        // offers the one name the catalog holds.
        for retired in ["/mcps", "/think", "/approvals"] {
            app.set_input(retired.to_string());
            refresh_suggestions(&mut app, &config);
            assert!(app.suggestions.is_empty(), "{retired}");
        }

        app.set_input("/re".to_string());
        refresh_suggestions(&mut app, &config);
        assert!(app.suggestions.iter().any(|hint| hint.name == "reasoning"));

        app.set_input("hello".to_string());
        refresh_suggestions(&mut app, &config);
        assert!(app.suggestions.is_empty());

        app.set_input("/models foo".to_string());
        refresh_suggestions(&mut app, &config);
        assert!(app.suggestions.is_empty());
    }

    #[test]
    fn suggestions_include_ecosystem_commands() {
        let mut config = Config::default();
        config
            .ecosystem
            .commands
            .push(crate::ecosystem::CommandDef {
                name: "review".to_string(),
                description: Some("review the diff".to_string()),
                template: String::new(),
                agent: None,
                subtask: false,
            });
        let mut app = test_app();
        app.set_input("/rev".to_string());
        refresh_suggestions(&mut app, &config);
        assert_eq!(app.suggestions.len(), 1);
        assert_eq!(app.suggestions[0].name, "review");
    }

    #[test]
    fn suggestions_include_skills() {
        let mut config = Config::default();
        config.ecosystem.skills.push(crate::ecosystem::Skill {
            name: "audit".to_string(),
            description: Some("audit dependencies".to_string()),
            content: String::new(),
        });
        let mut app = test_app();
        app.set_input("/aud".to_string());
        refresh_suggestions(&mut app, &config);
        assert_eq!(app.suggestions.len(), 1);
        assert_eq!(app.suggestions[0].name, "audit");

        app.set_input("/skill:aud".to_string());
        refresh_suggestions(&mut app, &config);
        assert_eq!(app.suggestions.len(), 1);
        assert_eq!(app.suggestions[0].name, "audit");
    }

    #[test]
    fn suggestions_offer_one_row_for_a_name_a_command_and_a_skill_share() {
        let mut config = Config::default();
        config.ecosystem.skills.push(crate::ecosystem::Skill {
            name: "audit".to_string(),
            description: Some("audit dependencies".to_string()),
            content: String::new(),
        });
        config
            .ecosystem
            .commands
            .push(crate::ecosystem::CommandDef {
                name: "audit".to_string(),
                description: Some("audit from the project".to_string()),
                template: String::new(),
                agent: None,
                subtask: false,
            });
        let mut app = test_app();
        app.set_input("/aud".to_string());
        refresh_suggestions(&mut app, &config);
        // `/audit` runs the command, as the catalog says it does, so the menu
        // lists the command once rather than a skill row that resolves elsewhere.
        assert_eq!(app.suggestions.len(), 1);
        assert_eq!(app.suggestions[0].name, "audit");
        assert_eq!(app.suggestions[0].description, "audit from the project");
    }

    #[test]
    fn suggestions_complete_command_arguments() {
        let config = Config::default();
        let mut app = test_app();

        app.set_input("/notify ".to_string());
        refresh_suggestions(&mut app, &config);
        let names: Vec<&str> = app.suggestions.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["on", "off", "sound", "test"]);

        app.set_input("/notify s".to_string());
        refresh_suggestions(&mut app, &config);
        assert_eq!(app.suggestions.len(), 1);
        assert_eq!(app.suggestions[0].name, "sound");

        app.set_input("/notify sound ".to_string());
        refresh_suggestions(&mut app, &config);
        let names: Vec<&str> = app.suggestions.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["on", "off"]);

        app.set_input("/spend currency ".to_string());
        refresh_suggestions(&mut app, &config);
        let names: Vec<&str> = app.suggestions.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["usd", "cny"]);

        // Provider names for the login commands.
        app.set_input("/connect d".to_string());
        refresh_suggestions(&mut app, &config);
        let names: Vec<&str> = app.suggestions.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["deepseek", "deepinfra"]);

        app.set_input("/connect de".to_string());
        refresh_suggestions(&mut app, &config);
        let names: Vec<&str> = app.suggestions.iter().map(|h| h.name.as_str()).collect();
        assert_eq!(names, vec!["deepseek", "deepinfra"]);

        // Free-text commands and unknown arguments offer nothing.
        app.set_input("/models foo".to_string());
        refresh_suggestions(&mut app, &config);
        assert!(app.suggestions.is_empty());
        app.set_input("/notify bogus ".to_string());
        refresh_suggestions(&mut app, &config);
        assert!(app.suggestions.is_empty());
    }

    #[test]
    fn completing_an_argument_replaces_only_that_token() {
        let config = Config::default();
        let mut app = test_app();
        app.set_input("/notify s".to_string());
        app.input_cursor = app.input.len();
        refresh_suggestions(&mut app, &config);
        assert!(complete_suggestion(&mut app));
        assert_eq!(app.input, "/notify sound ");

        refresh_suggestions(&mut app, &config);
        assert!(complete_suggestion(&mut app));
        assert_eq!(app.input, "/notify sound on ");
        assert_eq!(app.input_cursor, app.input.len());
    }

    #[test]
    fn completing_an_argument_reuses_the_existing_separator() {
        let config = Config::default();
        let mut app = test_app();
        app.set_input("/notify s foo".to_string());
        app.input_cursor = "/notify s".len();
        refresh_suggestions(&mut app, &config);
        assert!(complete_suggestion(&mut app));
        assert_eq!(app.input, "/notify sound foo");
        assert_eq!(app.input_cursor, "/notify sound ".len());
    }

    #[test]
    fn terminal_completion_keeps_spaced_folder_and_file_insertions() {
        let config = Config::default();
        for prefix in ["review ", "/audit "] {
            let mut app = test_app();
            app.workspace_paths = Some(vec![
                "reviewed copy/".into(),
                "reviewed copy/first entity.xlsx".into(),
            ]);
            app.set_input(format!("{prefix}@reviewed"));
            app.input_cursor = prefix.len() + "@reviewed".len();
            refresh_suggestions(&mut app, &config);
            assert_eq!(app.suggestions[0].name, "reviewed copy/");
            assert_eq!(
                app.suggestions[0].insert.as_deref(),
                Some("@\"reviewed copy/")
            );
            assert!(complete_suggestion(&mut app));
            assert_eq!(app.input, format!("{prefix}@\"reviewed copy/"));
            refresh_suggestions(&mut app, &config);
            assert_eq!(app.suggestions.len(), 1);
            assert_eq!(app.suggestions[0].name, "reviewed copy/first entity.xlsx");
            assert!(complete_suggestion(&mut app));
            assert_eq!(
                app.input,
                format!("{prefix}@\"reviewed copy/first entity.xlsx\" ")
            );
            assert!(crate::at::token(&app.input, app.input_cursor).is_none());
        }
    }

    #[test]
    fn suggestions_show_project_files_for_at_path() {
        let dir =
            std::env::temp_dir().join(format!("oxide_file_suggestions_{}", std::process::id()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/main.rs"), "fn main() {}").unwrap();
        std::fs::write(dir.join("README.md"), "oxide").unwrap();

        let config = Config::default();
        let mut app = App::new(
            "test-model".to_string(),
            dir.display().to_string(),
            crate::config::Reasoning::Auto,
        );
        app.set_input("review @main".to_string());
        refresh_suggestions(&mut app, &config);

        assert_eq!(app.suggestions.len(), 1);
        assert_eq!(app.suggestions[0].name, "src/main.rs");
        assert!(complete_suggestion(&mut app));
        assert_eq!(app.input, "review @src/main.rs ");
        assert!(crate::at::token(&app.input, app.input_cursor).is_none());

        app.set_input("review @sr".to_string());
        refresh_suggestions(&mut app, &config);
        assert_eq!(app.suggestions[0].name, "src/");
        assert!(complete_suggestion(&mut app));
        // A folder keeps its own token open, so the reference is not closed
        // with a space and the list that follows offers what is inside it.
        assert_eq!(app.input, "review @src/");
        assert_eq!(app.input_cursor, app.input.len());
        refresh_suggestions(&mut app, &config);
        // The folder the reference already spells is left out, so the row taken
        // next walks inside it.
        assert_eq!(app.suggestions[0].name, "src/main.rs");
        assert!(complete_suggestion(&mut app));
        assert_eq!(app.input, "review @src/main.rs ");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn pasted_at_query_and_folder_click_keep_completing_while_busy() {
        let config = Config::default();
        let mut app = test_app();
        app.busy = true;
        app.workspace_paths = Some(vec![
            "reviewed copy/".into(),
            "reviewed copy/first entity.xlsx".into(),
        ]);
        app.set_input("open later".into());
        app.input_cursor = "open".len();
        handle_paste(" @reviewed".into(), &mut app, &config);
        assert_eq!(app.suggestions[0].name, "reviewed copy/");

        let area = Rect::new(0, 0, 80, 24);
        for expected in [
            "open @\"reviewed copy/\" later",
            "open @\"reviewed copy/first entity.xlsx\" later",
        ] {
            let row = (0..area.height)
                .find(|&row| ui::suggestion_index_at(&app, area, 4, row) == Some(0))
                .expect("first path suggestion is clickable");
            handle_mouse(
                MouseEvent {
                    kind: MouseEventKind::Down(MouseButton::Left),
                    column: 4,
                    row,
                    modifiers: KeyModifiers::NONE,
                },
                &mut app,
                &config,
                area,
            );
            assert_eq!(app.input, expected);
        }
        assert!(app.suggestions.is_empty());
        assert_eq!(&app.input[app.input_cursor..], "later");
    }

    #[test]
    fn models_state_filters_and_selects() {
        let mut state = ModelsState::ready(
            vec![
                ModelChoice::new("deepseek", "deepseek-chat"),
                ModelChoice::new("deepseek", "deepseek-reasoner"),
            ],
            "deepseek".to_string(),
            "deepseek-chat".to_string(),
            Some("deepseek-reasoner".to_string()),
        );
        assert_eq!(state.filtered().len(), 2);
        assert_eq!(
            state.filtered(),
            vec![
                &ModelChoice::new("deepseek", "deepseek-chat"),
                &ModelChoice::new("deepseek", "deepseek-reasoner"),
            ]
        );
        assert_eq!(
            state.selected_model(),
            Some(&ModelChoice::new("deepseek", "deepseek-chat"))
        );

        state.filter = "reason".to_string();
        assert_eq!(
            state.filtered(),
            vec![&ModelChoice::new("deepseek", "deepseek-reasoner")]
        );

        state = ModelsState::ready(
            vec![ModelChoice::new("anthropic", "claude-sonnet-5")],
            "anthropic".to_string(),
            "claude-sonnet-5".to_string(),
            None,
        );
        state.filter = "Claude Sonnet 5".to_string();
        assert_eq!(
            state.selected_model(),
            Some(&ModelChoice::new("anthropic", "claude-sonnet-5"))
        );

        state.filter = "missing".to_string();
        assert!(state.selected_model().is_none());
    }

    #[test]
    fn models_state_lists_the_same_model_from_every_provider() {
        let mut state = ModelsState::ready(
            vec![
                ModelChoice::new("openai", "gpt-5.4"),
                ModelChoice::new("portkey", "gpt-5.4"),
                ModelChoice::new("openai", "gpt-5.6-sol"),
            ],
            "portkey".to_string(),
            "gpt-5.4".to_string(),
            None,
        );

        // The active provider's copy of the current model sorts first, and both
        // providers stay visible.
        assert_eq!(
            state.filtered()[0],
            &ModelChoice::new("portkey", "gpt-5.4"),
            "the active provider's model comes first"
        );
        state.filter = "gpt-5.4".to_string();
        assert_eq!(state.filtered().len(), 2);
    }

    #[test]
    fn input_cursor_edits_unicode_text() {
        let mut app = test_app();
        app.set_input("a界c".to_string());

        app.input_cursor_left();
        app.input_cursor_left();
        app.insert_input("b");
        assert_eq!(app.input, "ab界c");

        app.input_cursor_right();
        app.input_backspace();
        assert_eq!(app.input, "abc");
        assert!(app.input.is_char_boundary(app.input_cursor));
    }

    #[test]
    fn input_home_and_end_jump_to_the_edges() {
        let mut app = test_app();
        app.set_input("hello world".to_string());
        app.input_cursor = 5;

        app.input_home();
        assert_eq!(app.input_cursor, 0);

        app.input_end();
        assert_eq!(app.input_cursor, app.input.len());
    }

    #[test]
    fn argument_descriptions_translate_without_changing_values() {
        fn check(specs: &[ArgSpec]) {
            for spec in specs {
                assert!(
                    !crate::i18n::t(crate::i18n::Language::ZhCn, spec.description).is_empty(),
                    "{}",
                    spec.description
                );
                check(spec.children);
            }
        }
        for (_, specs) in COMMAND_ARGS {
            check(specs);
        }
        let suggestions = argument_suggestions("permissions", "", crate::i18n::Language::ZhCn);
        assert_eq!(suggestions[0].name, "on");
        assert_eq!(suggestions[0].description, "运行受限工具前询问");
        let ChatItem::Listing { title, rows } = mcp_listing(
            &[status_row(
                "original-server",
                "project",
                McpStatus::NeedsAuth,
            )],
            crate::i18n::Language::ZhCn,
        ) else {
            panic!("listing");
        };
        assert_eq!(title, "MCP 服务器（1）");
        assert_eq!(rows[0].name, "original-server");
        assert_eq!(rows[0].status.as_deref(), Some("需要授权"));
    }

    fn status_row(name: &str, source: &str, status: McpStatus) -> McpStatusRow {
        McpStatusRow {
            name: name.to_string(),
            source: source.to_string(),
            status,
            exposure: McpExposure::Deferred,
            tools: 0,
        }
    }

    #[test]
    fn formats_mcp_statuses() {
        let ChatItem::Listing { title, rows } = mcp_listing(
            &[
                McpStatusRow {
                    tools: 12,
                    ..status_row(
                        "context7",
                        "remote: https://mcp.context7.com/mcp/oauth",
                        McpStatus::Connected,
                    )
                },
                status_row(
                    "newrelic",
                    "remote: https://mcp.newrelic.com/mcp/",
                    McpStatus::NeedsAuth,
                ),
            ],
            crate::i18n::Language::EnGb,
        ) else {
            panic!("expected a listing");
        };
        assert_eq!(title, "MCP servers (2)");
        assert_eq!(rows[0].name, "context7");
        assert_eq!(rows[0].status.as_deref(), Some("Connected"));
        assert_eq!(rows[0].tone, Tone::Success);
        assert_eq!(
            rows[0].detail.as_deref(),
            Some("remote: https://mcp.context7.com/mcp/oauth · deferred · 12 tools")
        );
        assert_eq!(rows[1].status.as_deref(), Some("Needs Auth"));
        assert_eq!(rows[1].tone, Tone::Warning);
        assert!(matches!(
            mcp_listing(&[], crate::i18n::Language::EnGb),
            ChatItem::Info(ref text) if text == "no MCP servers configured"
        ));
    }

    #[test]
    fn up_recalls_submitted_input() {
        let mut app = test_app();
        app.remember_input("first");
        app.remember_input("second");

        app.history_prev();
        assert_eq!(app.input, "second");
        app.history_prev();
        assert_eq!(app.input, "first");
        app.history_prev();
        assert_eq!(app.input, "first");

        app.history_next();
        assert_eq!(app.input, "second");
        app.history_next();
        assert!(app.input.is_empty());
    }

    #[test]
    fn scroll_helpers_adjust_offset_and_follow_state() {
        let mut app = test_app();
        app.lines = vec![ratatui::text::Line::from("line"); 100];
        app.view_height = 10;
        app.scroll = 30;

        app.scroll_up(5);
        assert_eq!(app.scroll, 25);
        assert!(!app.auto_scroll);

        app.scroll_down(10);
        assert_eq!(app.scroll, 35);
        assert!(!app.auto_scroll);

        app.scroll_to_top();
        assert_eq!(app.scroll, 0);
        assert!(!app.auto_scroll);

        app.scroll_to_bottom();
        assert!(app.auto_scroll);
    }

    #[test]
    fn scrolling_back_to_the_end_resumes_following() {
        let mut app = test_app();
        app.lines = vec![ratatui::text::Line::from("line"); 100];
        app.view_height = 10;
        app.scroll = 80;
        app.auto_scroll = false;
        app.scroll_down(10);
        assert_eq!(app.scroll, 90);
        assert!(app.auto_scroll);
    }

    #[test]
    fn tool_events_preserve_the_readers_follow_choice() {
        let mut app = test_app();
        for following in [false, true] {
            app.auto_scroll = following;
            for event in [
                AgentEvent::ToolCall {
                    name: "bash".into(),
                    args: r#"{"command":"cargo test"}"#.into(),
                },
                AgentEvent::ToolProgress {
                    name: "bash".into(),
                    chunk: "running\n".into(),
                },
                AgentEvent::ToolResult {
                    name: "bash".into(),
                    args: r#"{"command":"cargo test"}"#.into(),
                    output: "done".into(),
                    is_error: false,
                    diff: None,
                    media: Vec::new(),
                    millis: 1000,
                },
                AgentEvent::Text("Next step".into()),
            ] {
                handle_agent_event(event, &mut app);
                assert_eq!(app.auto_scroll, following);
            }
        }
    }

    #[test]
    fn page_step_uses_viewport_height() {
        let mut app = test_app();
        assert_eq!(app.page_step(), 1);
        app.view_height = 24;
        assert_eq!(app.page_step(), 24);
    }

    #[test]
    fn mouse_wheel_scrolls_without_touching_history() {
        let mut app = test_app();
        app.remember_input("prompt");
        app.scroll = 30;

        handle_mouse(
            MouseEvent {
                kind: MouseEventKind::ScrollUp,
                column: 0,
                row: 0,
                modifiers: KeyModifiers::NONE,
            },
            &mut app,
            &Config::default(),
            Rect::new(0, 0, 80, 24),
        );
        assert_eq!(app.scroll, 27);
        assert_eq!(app.input_history, vec!["prompt".to_string()]);
        assert!(app.input.is_empty());
    }

    #[test]
    fn mouse_hover_and_click_complete_a_suggestion() {
        let mut app = test_app();
        app.set_input("/s".to_string());
        app.suggestions = vec![
            CommandHint {
                insert: None,
                name: "session".to_string(),
                description: "show session info".to_string(),
            },
            CommandHint {
                insert: None,
                name: "share".to_string(),
                description: "share this session".to_string(),
            },
        ];
        let area = Rect::new(0, 0, 80, 24);

        handle_mouse(
            MouseEvent {
                kind: MouseEventKind::Moved,
                column: 4,
                row: 16,
                modifiers: KeyModifiers::NONE,
            },
            &mut app,
            &Config::default(),
            area,
        );
        assert_eq!(app.suggestion_index, 1);

        handle_mouse(
            MouseEvent {
                kind: MouseEventKind::Down(MouseButton::Left),
                column: 4,
                row: 16,
                modifiers: KeyModifiers::NONE,
            },
            &mut app,
            &Config::default(),
            area,
        );
        assert_eq!(app.input, "/share");
        assert_eq!(app.input_cursor, app.input.len());
        assert!(app.suggestions.is_empty());
    }

    #[test]
    fn remember_input_dedupes_consecutive_and_ignores_blank() {
        let mut app = test_app();
        app.remember_input("same");
        app.remember_input("same");
        app.remember_input("   ");
        assert_eq!(app.input_history, vec!["same".to_string()]);
    }

    #[test]
    fn init_is_a_builtin_command() {
        let config = Config::default();
        let mut app = test_app();
        app.set_input("/ini".to_string());
        refresh_suggestions(&mut app, &config);
        assert_eq!(app.suggestions.len(), 1);
        assert_eq!(app.suggestions[0].name, "init");
        assert!(help_text(&config, crate::i18n::Language::DEFAULT).contains("/init"));
        assert!(init_prompt().contains("AGENTS.md"));
    }

    #[test]
    fn sessions_state_filters_sorts_and_selects() {
        use crate::session::SessionSummary;

        let summary = |id: &str, name: Option<&str>, modified: u64| SessionSummary {
            id: id.to_string(),
            name: name.map(str::to_string),
            cwd: "/tmp/proj".to_string(),
            created_at: 0,
            modified_at: modified,
            message_count: 1,
            preview: format!("preview {id}"),
            path: std::path::PathBuf::from(id),
        };
        let mut state = SessionsState::ready(vec![
            summary("aaa", Some("alpha"), 100),
            summary("bbb", None, 200),
            summary("ccc", Some("gamma"), 300),
        ]);

        assert_eq!(state.filtered()[0].id, "ccc");

        state.named_only = true;
        assert_eq!(state.filtered().len(), 2);

        state.filter = "alpha".to_string();
        assert_eq!(state.selected_session().unwrap().id, "aaa");
    }

    #[test]
    fn language_show_reports_the_current_language_without_switching() {
        for language in crate::i18n::Language::ALL {
            for requested in ["", "show"] {
                let mut app = test_app();
                app.lang = *language;
                handle_language_command(&mut app, requested);
                assert_eq!(app.lang, *language);
                assert!(matches!(app.items.last(), Some(ChatItem::Info(text))
                    if text.contains(language.tag()) && text.contains("en-GB, zh-CN") && (language == &crate::i18n::Language::EnGb || text.contains("可选"))));
            }
        }
    }

    #[test]
    fn chinese_help_and_usage_preserve_command_names() {
        let config = crate::config::Config::default();
        let help = help_text(&config, crate::i18n::Language::ZhCn);
        assert!(help.contains("内置命令："));
        assert!(help.contains("/mcp") && help.contains("列出 MCP 服务器"));
        assert!(help.contains("/copy") && help.contains("复制上一条助手消息"));
        let keys = hotkeys_text(crate::i18n::Language::ZhCn);
        assert!(keys.contains("键盘快捷键") && keys.contains("Shift+Enter"));
        let mut app = test_app();
        app.lang = crate::i18n::Language::ZhCn;
        assert!(usage_summary(&app).contains("尚未报告词元用量"));
    }

    #[test]
    fn usage_reports_this_chat() {
        let mut app = test_app();
        assert!(usage_summary(&app).contains("no tokens reported yet"));

        app.tokens_in = 12_500;
        app.tokens_out = 800;
        app.tokens_cache_read = 9_000;
        app.tokens_cache_write = 1_500;
        app.cache_hit_rate = Some(75.0);
        app.cost = 0.4321;
        app.context_used = 12_500;
        app.context_limit = 200_000;
        let report = usage_summary(&app);
        assert!(
            report.contains("this chat: ↑13k in ↓800 out R9.0k W1.5k CH75.0% $0.432"),
            "{report}"
        );
        assert!(
            report.contains("context: 6% of 200k (auto compaction)"),
            "{report}"
        );
        assert!(report.contains("/spend"), "{report}");

        // A cost nothing reported and no window are left out rather than shown
        // as zero, the way the footer omits them.
        app.cache_hit_rate = None;
        app.cost = 0.0;
        app.context_limit = 0;
        app.auto_compact = false;
        let report = usage_summary(&app);
        assert!(!report.contains('$'), "{report}");
        assert!(!report.contains("context:"), "{report}");
    }

    #[tokio::test]
    async fn usage_command_configures_and_toggles_the_bar() {
        let dir = std::env::temp_dir().join(format!("oxide_usage_cmd_{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("portkey-usage.json");
        std::env::set_var("OXIDE_USAGE_FILE", &path);

        let mut app = test_app();
        // Point the bar at a closed port so a refresh cannot reach the network.
        app.usage_settings.base_url = "http://127.0.0.1:9".to_string();
        let mut config = Config::default();
        let (tx, _rx) = unbounded_channel();

        handle_spend_command(&mut app, &config, "/spend", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("bar: off")
        ));

        handle_spend_command(&mut app, &config, "/spend on", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(text)) if text.contains("needs a Portkey login")
        ));
        assert!(app.usage.is_none());

        handle_spend_command(&mut app, &config, "/spend user firstname.lastname", &tx);
        handle_spend_command(&mut app, &config, "/spend budget 600", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("budget set to $600.00")
        ));
        handle_spend_command(&mut app, &config, "/spend currency ¥", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("currency set to cny (¥600.00)")
        ));
        handle_spend_command(&mut app, &config, "/spend budget ¥601", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("budget set to ¥601.00")
        ));
        handle_spend_command(&mut app, &config, "/spend budget 600", &tx);
        handle_spend_command(&mut app, &config, "/spend currency eur", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(text)) if text.contains("currency <usd|cny>")
        ));

        handle_spend_command(&mut app, &config, "/spend on", &tx);
        assert!(app.usage.is_none(), "a Portkey login is still missing");

        config.apply_provider("portkey", "pk-test");
        handle_spend_command(&mut app, &config, "/spend on", &tx);
        assert!(app.usage.is_some());
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("bar on")
        ));
        assert_eq!(
            app.usage.as_ref().unwrap().columns(0.0),
            "Session: $0.00 | Today: … | Month: … / ¥600.00"
        );

        let saved = crate::portkey_usage::UsageSettings::load_from(&path).unwrap();
        assert!(saved.enabled);
        assert_eq!(saved.user, "firstname.lastname");
        assert_eq!(saved.budget, Some(600.0));
        assert_eq!(saved.currency, crate::portkey_usage::Currency::Cny);
        handle_spend_command(&mut app, &config, "/spend budget $600", &tx);
        assert_eq!(
            crate::portkey_usage::UsageSettings::load_from(&path)
                .unwrap()
                .currency,
            crate::portkey_usage::Currency::Usd,
            "a `$` amount switches the currency back"
        );

        handle_spend_command(&mut app, &config, "/spend key pk-usage-key", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text)) if text.contains("pk-u...-key")
        ));

        handle_spend_command(&mut app, &config, "/spend off", &tx);
        assert!(app.usage.is_none());
        sync_usage_bar(&mut app, &config, &tx);
        assert!(app.usage.is_none(), "off stays off");
        assert!(
            !crate::portkey_usage::UsageSettings::load_from(&path)
                .unwrap()
                .enabled
        );

        handle_spend_command(&mut app, &config, "/spend bogus", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(text)) if text.contains("unknown /spend option")
        ));

        std::env::remove_var("OXIDE_USAGE_FILE");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn notify_command_toggles_and_persists() {
        let _guard = settings_env_lock();
        let dir = std::env::temp_dir().join(format!("oxide_notify_cmd_{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("settings.json");
        std::env::set_var("OXIDE_SETTINGS_FILE", &path);

        let mut app = test_app();
        let mut config = Config::default();

        handle_notify_command(&mut app, &mut config, "/notify");
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Info(text))
                if text.contains("notifications: on; sound: on")
        ));

        // The toast is on through a project/env override while the global file
        // is empty, so `/notify sound off` must persist only the sound key.
        config.notify.on_complete = true;
        handle_notify_command(&mut app, &mut config, "/notify sound off");
        assert!(!config.notify.sound);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert!(
            saved.get("notifyOnComplete").is_none(),
            "the untouched key is not persisted"
        );
        assert_eq!(saved["notifySound"], serde_json::json!(false));

        handle_notify_command(&mut app, &mut config, "/notify off");
        assert!(!config.notify.on_complete);
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["notifyOnComplete"], serde_json::json!(false));
        assert_eq!(saved["notifySound"], serde_json::json!(false));

        handle_notify_command(&mut app, &mut config, "/notify bogus");
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(text)) if text.contains("unknown /notify option")
        ));

        std::env::remove_var("OXIDE_SETTINGS_FILE");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn updates_command_shows_the_remembered_release_and_turns_the_check_off() {
        let _guard = settings_env_lock();
        let dir = std::env::temp_dir().join(format!("oxide_updates_cmd_{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let settings = dir.join("settings.json");
        std::env::set_var("OXIDE_SETTINGS_FILE", &settings);
        std::env::set_var("OXIDE_UPDATES_FILE", dir.join("updates.json"));

        // What a launch that found a newer release remembers.
        let release = oxide_core::updates::Release::new(Component::Cli, "v99.9.9", None, "");
        let notice = update_notice::remember(Component::Cli, &release, "acme/oxide").unwrap();

        // The row itself names the version, the command that installs it and
        // where its notes are; nothing is offered without a command to run.
        let row = update_item(&notice, Some("oxide update"));
        assert!(
            matches!(
                row,
                Some(ChatItem::Update { ref version, ref command, ref url })
                    if version == "99.9.9"
                        && command == "oxide update"
                        && url == "https://github.com/acme/oxide/releases/tag/v99.9.9"
            ),
            "{row:?}"
        );
        assert!(update_item(&notice, None).is_none());

        let mut app = test_app();
        let (tx, _rx) = unbounded_channel();
        let cwd = Path::new("/tmp/oxide-updates-cwd");
        handle_updates_command(&mut app, cwd, "/updates", &tx);

        // The status line names the state, what was seen and the syntax.
        let info = app
            .items
            .iter()
            .find_map(|item| match item {
                ChatItem::Info(text) => Some(text.clone()),
                _ => None,
            })
            .expect("the status line");
        assert!(info.contains("update check: on"), "{info}");
        assert!(info.contains("newest seen 99.9.9"), "{info}");
        assert!(info.contains("usage: /updates [on|off]"), "{info}");
        // `cargo test` runs out of `target/`, which no release replaces: the
        // notice says so instead of offering an install that would not work.
        assert!(info.contains("not one a release replaces"), "{info}");
        assert!(!app
            .items
            .iter()
            .any(|item| matches!(item, ChatItem::Update { .. })));

        handle_updates_command(&mut app, cwd, "/updates off", &tx);
        assert!(
            matches!(app.items.last(), Some(ChatItem::Info(text)) if text.contains("update check off")),
            "{:?}",
            app.items.last()
        );
        let saved: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&settings).unwrap()).unwrap();
        assert_eq!(saved["checkForUpdates"], serde_json::json!(false));

        handle_updates_command(&mut app, cwd, "/updates bogus", &tx);
        assert!(matches!(
            app.items.last(),
            Some(ChatItem::Error(text)) if text.contains("usage: /updates [on|off]")
        ));

        std::env::remove_var("OXIDE_SETTINGS_FILE");
        std::env::remove_var("OXIDE_UPDATES_FILE");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn usage_dialog_edits_fields_in_place() {
        let mut app = test_app();
        let config = Config::default();
        let (tx, _rx) = unbounded_channel();
        app.usage_modal = Some(UsageState::new(app.usage_settings.clone()));

        // Move to User, open the editor, type, and apply.
        handle_usage_key(key(KeyCode::Down), &mut app, &config, &tx);
        assert_eq!(app.usage_modal.as_ref().unwrap().field(), UsageField::User);
        handle_usage_key(key(KeyCode::Enter), &mut app, &config, &tx);
        assert!(app.usage_modal.as_ref().unwrap().editing);
        for ch in "firstname.lastname".chars() {
            handle_usage_key(key(KeyCode::Char(ch)), &mut app, &config, &tx);
        }
        handle_usage_key(key(KeyCode::Enter), &mut app, &config, &tx);
        let state = app.usage_modal.as_ref().unwrap();
        assert!(!state.editing);
        assert_eq!(state.settings.user, "firstname.lastname");

        // Budget accepts a currency prefix and parses it.
        handle_usage_key(key(KeyCode::Down), &mut app, &config, &tx);
        handle_usage_key(key(KeyCode::Down), &mut app, &config, &tx);
        assert_eq!(
            app.usage_modal.as_ref().unwrap().field(),
            UsageField::Budget
        );
        handle_usage_key(key(KeyCode::Enter), &mut app, &config, &tx);
        for ch in "¥600".chars() {
            handle_usage_key(key(KeyCode::Char(ch)), &mut app, &config, &tx);
        }
        handle_usage_key(key(KeyCode::Enter), &mut app, &config, &tx);
        let state = app.usage_modal.as_ref().unwrap();
        assert_eq!(state.settings.budget, Some(600.0));
        assert_eq!(state.settings.currency, crate::portkey_usage::Currency::Cny);

        // A bad value keeps the editor open with an error.
        handle_usage_key(key(KeyCode::Enter), &mut app, &config, &tx);
        handle_usage_key(key(KeyCode::Char('x')), &mut app, &config, &tx);
        handle_usage_key(key(KeyCode::Enter), &mut app, &config, &tx);
        let state = app.usage_modal.as_ref().unwrap();
        assert!(state.editing);
        assert!(state.error.is_some());
    }

    #[tokio::test]
    async fn a_portkey_login_shows_an_enabled_bar() {
        let mut app = test_app();
        app.usage_settings = crate::portkey_usage::UsageSettings {
            enabled: true,
            user: "firstname.lastname".to_string(),
            base_url: "http://127.0.0.1:9".to_string(),
            ..Default::default()
        };
        let mut config = Config::default();
        let (tx, _rx) = unbounded_channel();

        sync_usage_bar(&mut app, &config, &tx);
        assert!(app.usage.is_none(), "no Portkey login yet");

        config.apply_provider("portkey", "pk-test");
        sync_usage_bar(&mut app, &config, &tx);
        assert!(app.usage.is_some(), "the login makes the bar usable");

        config.apply_provider("openai", "sk-test");
        sync_usage_bar(&mut app, &config, &tx);
        assert!(app.usage.is_none(), "another provider hides it again");
    }
}

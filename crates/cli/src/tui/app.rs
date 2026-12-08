use crate::agent::{MessagePhase, Steering};
use crate::config::Reasoning;
use crate::llm::{ContentPart, Message};
use crate::media;
use crate::plugin_registry::{MarketplaceOverview, MarketplacePluginOverview};
use crate::session::SessionSummary;
use crate::tools::DiffPreview;
use crate::tui::rows::{self, Join, RowLink};
use ratatui::text::Line;
use std::path::PathBuf;
use std::process::Command;
use std::time::Instant;

/// A mouse text selection over the rendered conversation, in absolute line and
/// column coordinates. Display columns index characters because the renderer
/// wraps by character width.
#[derive(Debug, Clone, Copy)]
pub struct Selection {
    pub anchor: (usize, usize),
    pub cursor: (usize, usize),
}

impl Selection {
    pub fn new(line: usize, column: usize) -> Self {
        Self {
            anchor: (line, column),
            cursor: (line, column),
        }
    }

    /// The selection endpoints ordered so the start precedes the end. Both are
    /// inclusive.
    pub fn range(&self) -> ((usize, usize), (usize, usize)) {
        if self.anchor <= self.cursor {
            (self.anchor, self.cursor)
        } else {
            (self.cursor, self.anchor)
        }
    }

    /// Whether the cell at `line`/`column` falls inside the selection.
    pub fn contains(&self, line: usize, column: usize) -> bool {
        let (start, end) = self.range();
        let position = (line, column);
        position >= start && position <= end
    }

    /// The selected text extracted from the rendered lines, with trailing
    /// whitespace trimmed from each line and each row the pane wrapped joined
    /// back onto the one above it, so the copy carries the text's own line
    /// breaks rather than the ones the viewport gave it.
    pub fn text(&self, lines: &[Line<'static>], joins: &[Join]) -> String {
        if lines.is_empty() {
            return String::new();
        }
        let last = lines.len() - 1;
        let (start, end) = self.range();
        let stop = end.0.min(last);
        rows::text(
            lines
                .iter()
                .enumerate()
                .take(stop + 1)
                .skip(start.0)
                .map(|(index, line)| {
                    let chars: Vec<char> = line
                        .spans
                        .iter()
                        .flat_map(|span| span.content.chars())
                        .collect();
                    let from = if index == start.0 { start.1 } else { 0 }.min(chars.len());
                    let to = if index == end.0 {
                        end.1.saturating_add(1)
                    } else {
                        chars.len()
                    }
                    .clamp(from, chars.len());
                    let text: String = chars[from..to].iter().collect();
                    // The row the selection starts on is read from where the
                    // caret landed, so it starts a line of its own whatever
                    // the pane did above it.
                    let join = if index == start.0 {
                        Join::Line
                    } else {
                        joins.get(index).copied().unwrap_or(Join::Line)
                    };
                    (text, join)
                }),
        )
    }
}

/// A running `task` subagent: what it is doing and how much it has done.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubagentState {
    pub agent: String,
    pub tool: String,
    pub args: String,
    pub tools: usize,
}

#[derive(Debug, Clone)]
pub enum ChatItem {
    Banner {
        info: Vec<String>,
    },
    User(String),
    Assistant {
        text: String,
        phase: MessagePhase,
    },
    /// The model's reasoning for one step. `millis` is set once the reasoning
    /// ends, which turns the streaming label into a duration.
    Thinking {
        text: String,
        millis: Option<u64>,
    },
    Tool {
        name: String,
        args: String,
    },
    ToolProgress {
        name: String,
        output: String,
    },
    ToolResult {
        name: String,
        args: String,
        output: String,
        is_error: bool,
        diff: Option<DiffPreview>,
        millis: u64,
    },
    Compaction {
        summary: String,
        summarized: usize,
        tokens_before: u64,
        read_files: Vec<String>,
        modified_files: Vec<String>,
    },
    /// Summary of the branch left behind by `/tree` or `/fork`, rendered like
    /// Pi's `[branch]` block.
    Branch {
        summary: String,
    },
    Error(String),
    Info(String),
    /// A titled list rendered as aligned rows with per-row status colors,
    /// instead of one plain wrapped paragraph (`/mcp`, `/plugins`).
    Listing {
        title: String,
        rows: Vec<ListRow>,
    },
    /// A one-off tip about something that just happened (`/copy`, a toggle, a
    /// theme change). Only the newest one is kept so repeated actions do not
    /// stack up lines, matching Pi's `showStatus`.
    Status(String),
    /// A newer release of this binary than the one running, noticed at launch:
    /// Pi's "Update Available" surface, with the command that installs it and
    /// where its notes are.
    Update {
        version: String,
        command: String,
        url: String,
    },
    /// A background command still running, rendered as an animated progress bar
    /// until its result replaces it (`/mcp`, `/plugins list`).
    Progress {
        label: String,
        since: Instant,
    },
}

/// Semantic color for a [`ListRow`], resolved against the active theme so the
/// data model stays independent of the theme.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Plain,
    Success,
    Warning,
    Error,
    Dim,
}

/// One item in a [`ChatItem::Listing`]: a name, an optional status tag, an
/// optional detail shown beside the status when it fits, and dim notes printed
/// underneath. Details and notes wrap with a hanging indent so a long URL or
/// path stays attached to its row.
#[derive(Debug, Clone)]
pub struct ListRow {
    pub name: String,
    pub status: Option<String>,
    pub tone: Tone,
    pub detail: Option<String>,
    pub notes: Vec<String>,
}

impl ListRow {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            status: None,
            tone: Tone::Plain,
            detail: None,
            notes: Vec::new(),
        }
    }

    pub fn status(mut self, status: impl Into<String>, tone: Tone) -> Self {
        self.status = Some(status.into());
        self.tone = tone;
        self
    }

    pub fn detail(mut self, detail: impl Into<String>) -> Self {
        self.detail = Some(detail.into());
        self
    }

    pub fn note(mut self, note: impl Into<String>) -> Self {
        self.notes.push(note.into());
        self
    }
}

#[derive(Debug, Clone)]
pub enum ConnectStep {
    Provider,
    /// A provider that logs in through the browser: the dialog waits on the
    /// flow while the code and URL it asked GitHub for are shown.
    Browser {
        provider: String,
    },
    Key {
        provider: String,
    },
    Options {
        provider: String,
    },
}

/// The code and URL a browser login is waiting on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Authorization {
    pub url: String,
    pub code: String,
}

/// One editable row of the login dialog's optional settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectField {
    Model,
    BaseUrl,
    PortkeyConfig,
}

impl ConnectField {
    pub fn label(self, lang: crate::i18n::Language) -> &'static str {
        match self {
            ConnectField::Model => crate::i18n::t(lang, "composer.model"),
            ConnectField::BaseUrl => crate::i18n::t(lang, "ui.baseURL"),
            ConnectField::PortkeyConfig => crate::i18n::t(lang, "ui.portkeyConfig"),
        }
    }
}

#[derive(Debug, Clone)]
pub struct ConnectState {
    pub step: ConnectStep,
    pub input: String,
    pub selected: usize,
    pub error: Option<String>,
    /// Providers that already have a stored credential, so the dialog can mark
    /// them and switch to one without asking for the key again.
    pub connected: Vec<String>,
    /// The API key entered in the key step, kept until the settings are saved.
    /// Empty means the stored credential is reused.
    pub key: String,
    /// Optional settings edited after the key; blank keeps the provider default.
    pub model: String,
    pub base_url: String,
    pub portkey_config: String,
    pub focus: ConnectField,
    /// The browser login this dialog is waiting on, once GitHub has answered
    /// with a code to approve.
    pub authorization: Option<Authorization>,
}

impl ConnectState {
    pub fn new() -> Self {
        Self {
            step: ConnectStep::Provider,
            input: String::new(),
            selected: 0,
            error: None,
            connected: crate::auth::stored_providers(),
            key: String::new(),
            model: String::new(),
            base_url: String::new(),
            portkey_config: String::new(),
            focus: ConnectField::Model,
            authorization: None,
        }
    }

    /// Whether a provider already has a credential to reuse.
    pub fn is_connected(&self, provider: &str) -> bool {
        let provider = crate::auth::canonical_provider(provider);
        self.connected.iter().any(|name| name == &provider)
    }

    /// The optional-setting rows for a provider. The Portkey Config ID only
    /// applies to Portkey, so it is hidden elsewhere.
    pub fn option_fields(provider: &str) -> Vec<ConnectField> {
        let mut fields = vec![ConnectField::Model, ConnectField::BaseUrl];
        if crate::auth::canonical_provider(provider) == "portkey" {
            fields.push(ConnectField::PortkeyConfig);
        }
        fields
    }

    /// The stored value of a row, used to render the rows that are not focused.
    pub fn value_for(&self, field: ConnectField) -> String {
        match field {
            ConnectField::Model => self.model.clone(),
            ConnectField::BaseUrl => self.base_url.clone(),
            ConnectField::PortkeyConfig => self.portkey_config.clone(),
        }
    }

    /// Stores the focused row's edit buffer into its value.
    pub fn commit_focus(&mut self) {
        match self.focus {
            ConnectField::Model => self.model = self.input.clone(),
            ConnectField::BaseUrl => self.base_url = self.input.clone(),
            ConnectField::PortkeyConfig => self.portkey_config = self.input.clone(),
        }
    }

    /// Commits the current row and starts editing another one.
    pub fn focus_field(&mut self, field: ConnectField) {
        self.commit_focus();
        self.focus = field;
        self.input = self.value_for(field);
        self.error = None;
    }
}

impl Default for ConnectState {
    fn default() -> Self {
        Self::new()
    }
}

/// One editable row of the `/spend` dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UsageField {
    Enabled,
    User,
    Metadata,
    Budget,
    Currency,
    ApiKey,
    Endpoint,
}

impl UsageField {
    pub const ALL: [UsageField; 7] = [
        UsageField::Enabled,
        UsageField::User,
        UsageField::Metadata,
        UsageField::Budget,
        UsageField::Currency,
        UsageField::ApiKey,
        UsageField::Endpoint,
    ];

    pub fn label(self, lang: crate::i18n::Language) -> &'static str {
        match self {
            UsageField::Enabled => crate::i18n::t(lang, "ui.enabled"),
            UsageField::User => crate::i18n::t(lang, "ui.user"),
            UsageField::Metadata => crate::i18n::t(lang, "ui.metadata"),
            UsageField::Budget => crate::i18n::t(lang, "ui.budget"),
            UsageField::Currency => crate::i18n::t(lang, "ui.currency"),
            UsageField::ApiKey => crate::i18n::t(lang, "dialog.connect.key"),
            UsageField::Endpoint => crate::i18n::t(lang, "ui.endpoint"),
        }
    }

    /// Whether Enter flips the value instead of opening the text editor.
    pub fn is_toggle(self) -> bool {
        matches!(self, UsageField::Enabled | UsageField::Currency)
    }
}

/// The `/spend` dialog: a form over a working copy of the Portkey spend-bar
/// settings that is committed when the dialog closes.
#[derive(Debug, Clone)]
pub struct UsageState {
    pub settings: crate::portkey_usage::UsageSettings,
    pub selected: usize,
    pub editing: bool,
    pub input: String,
    pub error: Option<String>,
}

impl UsageState {
    pub fn new(settings: crate::portkey_usage::UsageSettings) -> Self {
        Self {
            settings,
            selected: 0,
            editing: false,
            input: String::new(),
            error: None,
        }
    }

    pub fn field(&self) -> UsageField {
        UsageField::ALL[self.selected.min(UsageField::ALL.len() - 1)]
    }
}

/// One selectable model, tagged with the provider that exposes it. Several
/// logged-in providers can offer the same model id, so the pair is the answer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelChoice {
    pub provider: String,
    pub model: String,
}

impl ModelChoice {
    pub fn new(provider: impl Into<String>, model: impl Into<String>) -> Self {
        Self {
            provider: provider.into(),
            model: model.into(),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct ModelsState {
    pub loading: bool,
    pub all: Vec<ModelChoice>,
    pub filter: String,
    pub selected: usize,
    pub error: Option<String>,
    pub provider: String,
    pub current: String,
    pub default: Option<String>,
    pub refreshed: bool,
}

impl ModelsState {
    pub fn loading(provider: String, current: String, default: Option<String>) -> Self {
        Self {
            loading: true,
            provider,
            current,
            default,
            ..Self::default()
        }
    }

    pub fn ready(
        models: Vec<ModelChoice>,
        provider: String,
        current: String,
        default: Option<String>,
    ) -> Self {
        Self {
            all: models,
            provider,
            current,
            default,
            refreshed: true,
            ..Self::default()
        }
    }

    /// Models matching the current filter, ordered current first, then the
    /// persisted default, then the provider's natural order.
    pub fn filtered(&self) -> Vec<&ModelChoice> {
        let filter = self.filter.to_ascii_lowercase();
        let mut models: Vec<&ModelChoice> = self
            .all
            .iter()
            .filter(|choice| {
                filter.is_empty()
                    || choice.model.to_ascii_lowercase().contains(&filter)
                    || crate::config::model_label(&choice.model)
                        .to_ascii_lowercase()
                        .contains(&filter)
            })
            .collect();
        let current = self.current.as_str();
        let provider = self.provider.as_str();
        let default = self.default.as_deref();
        models.sort_by_key(|choice| {
            if choice.model == current && choice.provider == provider {
                0
            } else if Some(choice.model.as_str()) == default {
                1
            } else {
                2
            }
        });
        models
    }

    pub fn selected_model(&self) -> Option<&ModelChoice> {
        self.filtered().get(self.selected).copied()
    }
}

/// A command or path entry shown in the input autocomplete.
#[derive(Debug, Clone)]
pub struct CommandHint {
    pub insert: Option<String>,
    pub name: String,
    pub description: String,
}

/// Interactive session picker shown by `/session` and `oxide -r`.
#[derive(Debug, Clone, Default)]
pub struct SessionsState {
    pub all: Vec<SessionSummary>,
    pub filter: String,
    pub selected: usize,
    pub show_paths: bool,
    pub newest_first: bool,
    pub named_only: bool,
    pub confirm_delete: bool,
    pub renaming: bool,
    pub rename_input: String,
    pub error: Option<String>,
}

impl SessionsState {
    pub fn ready(sessions: Vec<SessionSummary>) -> Self {
        Self {
            all: sessions,
            newest_first: true,
            ..Self::default()
        }
    }

    /// Sessions matching the current filter and sort, in display order.
    pub fn filtered(&self) -> Vec<SessionSummary> {
        let filter = self.filter.to_ascii_lowercase();
        let mut sessions: Vec<SessionSummary> = self
            .all
            .iter()
            .filter(|session| {
                (!self.named_only || session.name.is_some())
                    && (filter.is_empty()
                        || session
                            .name
                            .as_deref()
                            .unwrap_or_default()
                            .to_ascii_lowercase()
                            .contains(&filter)
                        || session.id.to_ascii_lowercase().starts_with(&filter)
                        || session.cwd.to_ascii_lowercase().contains(&filter))
            })
            .cloned()
            .collect();
        sessions.sort_by(|a, b| {
            if self.newest_first {
                b.modified_at.cmp(&a.modified_at)
            } else {
                a.modified_at.cmp(&b.modified_at)
            }
        });
        sessions
    }

    pub fn selected_session(&self) -> Option<SessionSummary> {
        self.filtered().get(self.selected).cloned()
    }
}

#[derive(Debug, Clone)]
pub struct TrustState {
    pub dir: String,
    pub resources: Vec<String>,
    pub selected: usize,
}

impl TrustState {
    pub fn new(dir: String, resources: Vec<String>) -> Self {
        Self {
            dir,
            resources,
            selected: 0,
        }
    }
}

/// Which list the `/marketplaces` overlay is driving.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum MarketplacePane {
    #[default]
    Marketplaces,
    Plugins,
}

/// Interactive marketplace browser shown by `/marketplaces`.
#[derive(Debug, Clone, Default)]
pub struct MarketplacesState {
    pub all: Vec<MarketplaceOverview>,
    pub filter: String,
    pub selected: usize,
    pub plugin_selected: usize,
    pub pane: MarketplacePane,
    pub adding: bool,
    pub add_input: String,
    pub confirm_remove: bool,
    pub busy: bool,
    pub message: Option<String>,
    pub error: Option<String>,
}

impl MarketplacesState {
    pub fn ready(all: Vec<MarketplaceOverview>) -> Self {
        Self {
            all,
            ..Self::default()
        }
    }

    /// Marketplaces matching the filter while that pane is active.
    pub fn marketplaces(&self) -> Vec<&MarketplaceOverview> {
        let filter = if self.pane == MarketplacePane::Marketplaces {
            self.filter.to_ascii_lowercase()
        } else {
            String::new()
        };
        self.all
            .iter()
            .filter(|marketplace| {
                filter.is_empty()
                    || marketplace.name.to_ascii_lowercase().contains(&filter)
                    || marketplace.source.to_ascii_lowercase().contains(&filter)
            })
            .collect()
    }

    pub fn selected_marketplace(&self) -> Option<&MarketplaceOverview> {
        self.marketplaces().get(self.selected).copied()
    }

    /// Plugins of the selected marketplace matching the filter while that pane
    /// is active. A name match wins outright, so a query like `doc` stays on
    /// `doc-mcp` instead of also surfacing every plugin whose description
    /// happens to mention "documentation"; descriptions are only searched as a
    /// fallback when no name matches.
    pub fn plugins(&self) -> Vec<&MarketplacePluginOverview> {
        let Some(marketplace) = self.selected_marketplace() else {
            return Vec::new();
        };
        let filter = if self.pane == MarketplacePane::Plugins {
            self.filter.to_ascii_lowercase()
        } else {
            String::new()
        };
        if filter.is_empty() {
            return marketplace.plugins.iter().collect();
        }
        let by_name: Vec<&MarketplacePluginOverview> = marketplace
            .plugins
            .iter()
            .filter(|plugin| plugin.name.to_ascii_lowercase().contains(&filter))
            .collect();
        if !by_name.is_empty() {
            return by_name;
        }
        marketplace
            .plugins
            .iter()
            .filter(|plugin| {
                plugin
                    .description
                    .as_deref()
                    .unwrap_or_default()
                    .to_ascii_lowercase()
                    .contains(&filter)
            })
            .collect()
    }

    pub fn selected_plugin(&self) -> Option<MarketplacePluginOverview> {
        self.plugins().get(self.plugin_selected).copied().cloned()
    }

    /// Number of distinct installed plugins across every marketplace. Plugins
    /// are keyed globally by name, so a name listed by several marketplaces is
    /// counted once.
    pub fn installed_count(&self) -> usize {
        self.all
            .iter()
            .flat_map(|marketplace| &marketplace.plugins)
            .filter(|plugin| plugin.installed)
            .map(|plugin| plugin.name.as_str())
            .collect::<std::collections::BTreeSet<_>>()
            .len()
    }

    /// Clamps the selection indices after a reload or a filter change.
    pub fn clamp_selection(&mut self) {
        let marketplaces = self.marketplaces().len();
        self.selected = self.selected.min(marketplaces.saturating_sub(1));
        let plugins = self.plugins().len();
        self.plugin_selected = self.plugin_selected.min(plugins.saturating_sub(1));
    }
}

/// One pending attachment on the next message: an image, a PDF, or a text file
/// the run carries as its own text. The id is content addressed, so pasting the
/// same image twice replaces rather than duplicates, and the path is the file a
/// paste read it from, which is the name the composer shows it by.
#[derive(Clone, Debug)]
pub struct Attachment {
    pub id: String,
    pub label: String,
    pub path: Option<PathBuf>,
    pub part: ContentPart,
}

impl Attachment {
    /// The name this attachment is shown by: the file it was read from when a
    /// paste named one, else what it is (`image (png)`, `spec.pdf`).
    pub fn display(&self) -> String {
        match &self.path {
            Some(path) => path.display().to_string(),
            None => self.label.clone(),
        }
    }
}

/// A tool call waiting for the user's answer. The question is asked in the
/// transcript and answered through the shared `ApprovalBroker`, so `always` is
/// remembered and a denial's text reaches the agent as guidance.
#[derive(Clone, Debug)]
pub struct PendingApproval {
    pub id: u64,
    pub tool: String,
}

pub struct App {
    pub input: String,
    pub input_cursor: usize,
    pub input_generation: u64,
    pub input_history: Vec<String>,
    pub history_index: Option<usize>,
    pub items: Vec<ChatItem>,
    pub history: Vec<Message>,
    pub attachments: Vec<Attachment>,
    /// The file each queued message's attachment came from, by the id the
    /// composer shows that attachment by — a part carries the bytes but not the
    /// file they were read from, so pulling a queued message back with `Alt+Up`
    /// would name a paste by what it is (`image (png)`) rather than by the file
    /// it was, and would take a file's own text for the message text and drop
    /// it. Matched back against the parts of the messages the queue still holds,
    /// so an attachment whose message the run has already taken is dropped with
    /// it instead of landing on a message that never carried it.
    pub queued_attachments: Vec<(String, Option<PathBuf>)>,
    pub scroll: usize,
    pub auto_scroll: bool,
    pub view_height: u16,
    pub busy: bool,
    pub busy_since: Option<Instant>,
    pub status: String,
    pub should_quit: bool,
    pub model: String,
    pub provider: String,
    pub available_providers: usize,
    pub auto_compact: bool,
    pub cwd: String,
    pub git_branch: Option<String>,
    pub assistant_open: bool,
    assistant_phase: MessagePhase,
    pub pending_approval: Option<PendingApproval>,
    pub connect: Option<ConnectState>,
    /// A browser login the key handler asked for, started by the event loop
    /// that owns the channel its progress arrives on.
    pub pending_login: Option<String>,
    /// Which browser login that is: an attempt the dialog has moved past cannot
    /// answer a later one, since both may be polling at once.
    pub login_attempt: u64,
    pub models: Option<ModelsState>,
    /// A login the key handler saved, whose provider's own catalog the event loop
    /// then reads: what that account really serves is a network round trip, and
    /// the dialog that stored the credential is already closed.
    pub pending_catalog: Option<String>,
    pub sessions: Option<SessionsState>,
    pub marketplaces: Option<MarketplacesState>,
    pub trust: Option<TrustState>,
    pub suggestions: Vec<CommandHint>,
    pub suggestion_index: usize,
    pub workspace_paths: Option<Vec<String>>,
    pub reasoning: Reasoning,
    pub tokens_in: u64,
    pub tokens_out: u64,
    pub tokens_cache_read: u64,
    pub tokens_cache_write: u64,
    pub cost: f64,
    pub cache_hit_rate: Option<f64>,
    pub context_used: u64,
    pub context_limit: u64,
    pub show_thinking: bool,
    /// Whether the active provider is reached through a subscription, so the
    /// footer marks its cost estimate `(sub)` the way Pi does.
    pub subscription: bool,
    /// Whether experimental features are on (`OXIDE_EXPERIMENTAL=1`), so the
    /// footer carries Pi's `xp` marker.
    pub experimental: bool,
    pub extension_statuses: std::collections::BTreeMap<String, String>,
    /// Settings for the Portkey spend bar, and the bar itself when enabled.
    pub usage_settings: crate::portkey_usage::UsageSettings,
    pub usage: Option<crate::portkey_usage::UsageBar>,
    /// The `/spend` settings dialog, open while some field is being edited.
    pub usage_modal: Option<UsageState>,
    pub session_name: Option<String>,
    pub theme: crate::theme::Theme,
    /// The language the interface is drawn in: `language` in `settings.json`,
    /// with `OXIDE_LANG` (or the `--language` flag that writes it) overriding it
    /// for this run and `/language` switching it as it goes.
    pub lang: crate::i18n::Language,
    pub steering: Steering,
    pub follow_ups: Steering,
    pub expand_tools: bool,
    /// Whether compatibility reasoning blocks are shown in full or collapsed.
    pub show_thinking_blocks: bool,
    pub lines: Vec<Line<'static>>,
    /// How each rendered line attaches to the one above it, so a copy knows
    /// which line breaks the pane drew and which the text has. Parallel to
    /// [`App::lines`]: every row pushed there is pushed here too.
    pub line_joins: Vec<Join>,
    /// The links each rendered line draws, by the span of the line they are
    /// drawn as. A labelled link reads as its label, so a click is answered
    /// from here. Parallel to [`App::lines`] like [`App::line_joins`].
    pub line_links: Vec<Vec<RowLink>>,
    pub line_offsets: Vec<usize>,
    pub render_dirty_from: Option<usize>,
    pub render_width: usize,
    pub selection: Option<Selection>,
    /// Name and start time of the tool currently running, for a live `Elapsed`.
    pub running_tool: Option<(String, Instant)>,
    /// The subagent a running `task` call spawned, if any.
    pub subagent: Option<SubagentState>,
    /// Whether the in-flight run is an agent turn whose completion should raise
    /// a toast. Internal runs (`/compact`, branch summaries) leave it false.
    pub notify_on_finish: bool,
}

impl App {
    /// The whole rendered transcript as text: the pane's own line breaks are
    /// joined back into the lines the text has, so a copy carries the text and
    /// not the width the pane drew it at.
    pub fn transcript_text(&self) -> String {
        let rows = self.lines.iter().enumerate().map(|(index, line)| {
            let text: String = line
                .spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect();
            let join = self.line_joins.get(index).copied().unwrap_or(Join::Line);
            (text, join)
        });
        rows::text(rows).trim_matches('\n').to_string()
    }

    /// Adds a pending attachment, de-duplicating by content id. Returns whether
    /// it was added; a part with no file to name it by is shown as what it is.
    pub fn add_attachment(&mut self, part: ContentPart) -> bool {
        self.attach(part, None).is_some()
    }

    /// Adds a pending attachment read from `path`, returning the name it is
    /// shown by, or `None` when the same part is already attached.
    pub fn add_attachment_from(&mut self, part: ContentPart, path: PathBuf) -> Option<String> {
        self.attach(part, Some(path))
    }

    /// Puts an attachment back in the composer with the file it was read from:
    /// a queued message the run refused returns what it was sent with.
    pub fn restore_attachment(&mut self, attachment: Attachment) {
        if !self
            .attachments
            .iter()
            .any(|existing| existing.id == attachment.id)
        {
            self.attachments.push(attachment);
        }
    }

    /// One word of the interface in the language this run draws, so a label is
    /// asked for by its key rather than written into the panel.
    pub fn t(&self, key: &str) -> &'static str {
        crate::i18n::t(self.lang, key)
    }

    /// [`App::t`] with the sentence's own placeholders filled.
    pub fn tf(&self, key: &str, vars: &[(&str, &str)]) -> String {
        crate::i18n::tf(self.lang, key, vars)
    }

    fn attach(&mut self, part: ContentPart, path: Option<PathBuf>) -> Option<String> {
        let id = media::attachment_id(&part);
        if self.attachments.iter().any(|existing| existing.id == id) {
            return None;
        }
        let label = media::attachment_label(&part);
        let attachment = Attachment {
            id,
            label,
            path,
            part,
        };
        let name = attachment.display();
        self.attachments.push(attachment);
        Some(name)
    }

    /// Removes a pending attachment by exact id, a unique id prefix, or a 1-based
    /// index. Returns the name it was shown by when something matched.
    pub fn remove_attachment(&mut self, key: &str) -> Option<String> {
        let key = key.trim();
        if key.is_empty() {
            return None;
        }
        if let Ok(index) = key.parse::<usize>() {
            if (1..=self.attachments.len()).contains(&index) {
                return Some(self.attachments.remove(index - 1).display());
            }
        }
        let matches: Vec<usize> = self
            .attachments
            .iter()
            .enumerate()
            .filter(|(_, attachment)| attachment.id.starts_with(key))
            .map(|(index, _)| index)
            .collect();
        match matches.as_slice() {
            [index] => Some(self.attachments.remove(*index).display()),
            _ => None,
        }
    }

    /// Takes every pending attachment, leaving the list empty.
    pub fn take_attachments(&mut self) -> Vec<Attachment> {
        std::mem::take(&mut self.attachments)
    }

    /// A one-line listing of the pending attachments for `/attach`.
    pub fn attachment_listing(&self) -> String {
        if self.attachments.is_empty() {
            return "no attachments".to_string();
        }
        let mut out = String::from("pending attachments:\n");
        for (index, attachment) in self.attachments.iter().enumerate() {
            out.push_str(&format!(
                "  {}. {}  {}\n",
                index + 1,
                attachment.id,
                attachment.display()
            ));
        }
        out.push_str("remove one with /attach remove <id|n>, or clear with /attach clear");
        out
    }

    pub fn refresh_git_branch(&mut self) {
        self.git_branch = current_git_branch(&self.cwd);
    }

    pub fn new(model: String, cwd: String, reasoning: Reasoning) -> Self {
        let git_branch = current_git_branch(&cwd);
        Self {
            input: String::new(),
            input_cursor: 0,
            input_generation: 0,
            input_history: Vec::new(),
            history_index: None,
            items: Vec::new(),
            history: Vec::new(),
            attachments: Vec::new(),
            queued_attachments: Vec::new(),
            scroll: 0,
            auto_scroll: true,
            view_height: 0,
            busy: false,
            busy_since: None,
            status: "ready".to_string(),
            should_quit: false,
            model,
            provider: String::new(),
            available_providers: 0,
            auto_compact: true,
            cwd,
            git_branch,
            assistant_open: false,
            assistant_phase: MessagePhase::Commentary,
            pending_approval: None,
            connect: None,
            pending_login: None,
            login_attempt: 0,
            models: None,
            pending_catalog: None,
            sessions: None,
            marketplaces: None,
            trust: None,
            suggestions: Vec::new(),
            suggestion_index: 0,
            workspace_paths: None,
            reasoning,
            tokens_in: 0,
            tokens_out: 0,
            tokens_cache_read: 0,
            tokens_cache_write: 0,
            cost: 0.0,
            cache_hit_rate: None,
            context_used: 0,
            context_limit: 0,
            show_thinking: true,
            subscription: false,
            experimental: std::env::var("OXIDE_EXPERIMENTAL").as_deref() == Ok("1"),
            extension_statuses: std::collections::BTreeMap::new(),
            usage_settings: crate::portkey_usage::UsageSettings::default(),
            usage: None,
            usage_modal: None,
            session_name: None,
            theme: crate::theme::Theme::default(),
            lang: crate::i18n::Language::DEFAULT,
            steering: Steering::new(),
            follow_ups: Steering::new(),
            expand_tools: false,
            show_thinking_blocks: true,
            lines: Vec::new(),
            line_joins: Vec::new(),
            line_links: Vec::new(),
            line_offsets: Vec::new(),
            render_dirty_from: Some(0),
            render_width: 0,
            selection: None,
            running_tool: None,
            subagent: None,
            notify_on_finish: false,
        }
    }

    /// A short title for the newest assistant reply, used as the body of the
    /// completion toast. Only the reply's first non-empty line is used, so a
    /// long final summary does not fill the notification.
    pub fn completion_summary(&self) -> String {
        let Some(message) = self.history.iter().rev().find(|m| m.role == "assistant") else {
            return "Turn complete".to_string();
        };
        let Some(text) = message.display() else {
            return "Turn complete".to_string();
        };
        let title = oxide_core::title::first_line(&text, oxide_core::title::TITLE_LIMIT);
        if title.is_empty() {
            "Turn complete".to_string()
        } else {
            title
        }
    }

    /// Replaces the conversation with new context (used after in-file branch
    /// navigation) and rebuilds the transcript from the messages.
    pub fn reset_history(&mut self, messages: Vec<Message>) {
        self.history = messages;
        let banner = self
            .items
            .first()
            .filter(|item| matches!(item, ChatItem::Banner { .. }))
            .cloned();
        self.items.clear();
        if let Some(banner) = banner {
            self.items.push(banner);
        }
        self.close_assistant();
        let calls: std::collections::BTreeMap<_, _> = self
            .history
            .iter()
            .flat_map(|message| message.tool_calls.iter().flatten())
            .map(|call| (call.id.as_str(), &call.function))
            .collect();
        for message in &self.history {
            match message.role.as_str() {
                "user" => {
                    if let Some(text) = message.display() {
                        self.items.push(ChatItem::User(text));
                    }
                }
                "assistant" => {
                    if let Some(text) = message.display() {
                        if !text.trim().is_empty() {
                            let phase = if message
                                .tool_calls
                                .as_ref()
                                .is_some_and(|calls| !calls.is_empty())
                            {
                                MessagePhase::Commentary
                            } else {
                                MessagePhase::FinalAnswer
                            };
                            self.items.push(ChatItem::Assistant { text, phase });
                        }
                    }
                }
                "tool" => {
                    let output = message.display().unwrap_or_default();
                    let is_error = output.starts_with("error:");
                    let call = message.tool_call_id.as_deref().and_then(|id| calls.get(id));
                    self.items.push(ChatItem::ToolResult {
                        name: call.map_or("tool", |call| call.name.as_str()).to_string(),
                        args: call
                            .map_or("{}", |call| call.arguments.as_str())
                            .to_string(),
                        output: output
                            .strip_prefix("error:")
                            .map(str::trim_start)
                            .unwrap_or(&output)
                            .to_string(),
                        is_error,
                        diff: None,
                        millis: 0,
                    });
                }
                _ => {}
            }
        }
        self.invalidate_render_cache();
    }

    /// Rebuild styled conversation lines after a visual setting changes.
    pub fn invalidate_render_cache(&mut self) {
        self.lines.clear();
        self.line_joins.clear();
        self.line_links.clear();
        self.line_offsets.clear();
        self.render_dirty_from = Some(0);
        self.render_width = 0;
    }

    /// Records a submitted input so it can be recalled with the Up key.
    pub fn remember_input(&mut self, raw: &str) {
        if raw.trim().is_empty() {
            self.history_index = None;
            return;
        }
        if self.input_history.last().map(String::as_str) != Some(raw) {
            self.input_history.push(raw.to_string());
        }
        self.history_index = None;
    }

    pub fn clear_input(&mut self) {
        self.input_generation = self.input_generation.wrapping_add(1);
        self.input.clear();
        self.input_cursor = 0;
    }

    pub fn set_input(&mut self, input: String) {
        self.input_generation = self.input_generation.wrapping_add(1);
        self.input = input;
        self.input_cursor = self.input.len();
    }

    pub fn insert_input(&mut self, text: &str) {
        self.input.insert_str(self.input_cursor, text);
        self.input_cursor += text.len();
    }

    pub fn input_cursor_left(&mut self) {
        if let Some((index, _)) = self.input[..self.input_cursor].char_indices().next_back() {
            self.input_cursor = index;
        }
    }

    pub fn input_cursor_right(&mut self) {
        if let Some(ch) = self.input[self.input_cursor..].chars().next() {
            self.input_cursor += ch.len_utf8();
        }
    }

    /// Moves the composer cursor to the start of the input.
    pub fn input_home(&mut self) {
        self.input_cursor = 0;
    }

    /// Moves the composer cursor to the end of the input.
    pub fn input_end(&mut self) {
        self.input_cursor = self.input.len();
    }

    pub fn input_backspace(&mut self) {
        let previous = self.input[..self.input_cursor]
            .char_indices()
            .next_back()
            .map(|(index, _)| index);
        if let Some(previous) = previous {
            self.input.drain(previous..self.input_cursor);
            self.input_cursor = previous;
        }
    }

    /// Recalls the previous input, walking backwards through history.
    pub fn history_prev(&mut self) {
        if self.input_history.is_empty() {
            return;
        }
        let index = match self.history_index {
            Some(0) => 0,
            Some(index) => index - 1,
            None => self.input_history.len() - 1,
        };
        self.history_index = Some(index);
        let input = self.input_history[index].clone();
        self.set_input(input);
    }

    /// Recalls the next input, clearing the box past the newest entry.
    pub fn history_next(&mut self) {
        match self.history_index {
            Some(index) if index + 1 < self.input_history.len() => {
                self.history_index = Some(index + 1);
                let input = self.input_history[index + 1].clone();
                self.set_input(input);
            }
            Some(_) => {
                self.history_index = None;
                self.clear_input();
            }
            None => {}
        }
    }

    /// The number of lines in one page, based on the last rendered viewport.
    pub fn page_step(&self) -> u16 {
        self.view_height.max(1)
    }

    /// Scrolls the conversation up by `lines` and stops following new output.
    pub fn scroll_up(&mut self, lines: u16) {
        self.scroll = self.scroll.saturating_sub(usize::from(lines));
        self.auto_scroll = false;
    }

    /// Scrolls down, resuming follow when the newest output is reached.
    pub fn scroll_down(&mut self, lines: u16) {
        let end = self
            .lines
            .len()
            .saturating_sub(usize::from(self.view_height));
        self.scroll = self.scroll.saturating_add(usize::from(lines)).min(end);
        self.auto_scroll = self.scroll == end;
    }

    /// Jumps to the oldest visible output and stops following new output.
    pub fn scroll_to_top(&mut self) {
        self.scroll = 0;
        self.auto_scroll = false;
    }

    /// Jumps back to the newest output and resumes following it.
    pub fn scroll_to_bottom(&mut self) {
        self.auto_scroll = true;
    }

    pub fn push_assistant_delta(&mut self, delta: String) {
        if !self.assistant_open {
            self.items.push(ChatItem::Assistant {
                text: String::new(),
                phase: self.assistant_phase,
            });
            self.assistant_open = true;
        }
        let index = self.items.len() - 1;
        if let Some(ChatItem::Assistant { text, .. }) = self.items.last_mut() {
            text.push_str(&delta);
        }
        self.mark_render_dirty(index);
    }

    pub fn set_assistant_phase(&mut self, phase: MessagePhase) {
        self.assistant_phase = phase;
        if !self.assistant_open {
            return;
        }
        let index = self.items.len().saturating_sub(1);
        if let Some(ChatItem::Assistant { phase: current, .. }) = self.items.last_mut() {
            *current = phase;
            self.mark_render_dirty(index);
        }
    }

    pub fn close_assistant(&mut self) {
        self.assistant_open = false;
        self.assistant_phase = MessagePhase::Commentary;
    }

    /// Toggle whether long tool output is shown in full or collapsed, and
    /// invalidate the rendered-line cache so the change takes effect.
    pub fn toggle_tool_output(&mut self) {
        self.expand_tools = !self.expand_tools;
        self.lines.clear();
        self.line_links.clear();
        self.line_offsets.clear();
        self.render_dirty_from = Some(0);
    }

    /// Toggle whether compatibility reasoning blocks are expanded or collapsed,
    /// like Pi's `app.thinking.toggle`.
    pub fn toggle_thinking_blocks(&mut self) {
        self.show_thinking_blocks = !self.show_thinking_blocks;
        self.lines.clear();
        self.line_links.clear();
        self.line_offsets.clear();
        self.render_dirty_from = Some(0);
    }

    /// Appends a compatibility reasoning fragment to the block in progress,
    /// opening a new one when the previous block already has a duration.
    pub fn push_thinking_delta(&mut self, delta: String) {
        if !matches!(
            self.items.last(),
            Some(ChatItem::Thinking { millis: None, .. })
        ) {
            self.items.push(ChatItem::Thinking {
                text: String::new(),
                millis: None,
            });
        }
        let index = self.items.len() - 1;
        if let Some(ChatItem::Thinking { text, .. }) = self.items.last_mut() {
            text.push_str(&delta);
        }
        self.mark_render_dirty(index);
    }

    /// Closes the reasoning block in progress with the time it took.
    pub fn finish_thinking(&mut self, millis: u64) {
        let Some(index) = self.items.len().checked_sub(1) else {
            return;
        };
        if let Some(ChatItem::Thinking { millis: taken, .. }) = self.items.last_mut() {
            if taken.is_none() {
                *taken = Some(millis);
                self.mark_render_dirty(index);
            }
        }
    }

    /// Whether a reasoning block is currently streaming.
    pub fn thinking_open(&self) -> bool {
        matches!(
            self.items.last(),
            Some(ChatItem::Thinking { millis: None, .. })
        )
    }

    /// Drops a reasoning block that is still streaming. A failed attempt is
    /// retried from scratch, so its partial reasoning is discarded rather than
    /// left to be extended by the new attempt.
    pub fn discard_thinking(&mut self) {
        if self.thinking_open() {
            self.items.pop();
            self.mark_render_dirty(self.items.len());
        }
    }

    /// Drops the assistant bubble a failed attempt was still streaming into.
    /// The retry re-sends the response from the start, so keeping the partial
    /// text would duplicate it.
    pub fn discard_assistant(&mut self) {
        if self.assistant_open {
            self.items.pop();
            self.mark_render_dirty(self.items.len());
        }
        self.close_assistant();
    }

    pub fn mark_render_dirty(&mut self, index: usize) {
        self.render_dirty_from = Some(
            self.render_dirty_from
                .map(|current| current.min(index))
                .unwrap_or(index),
        );
    }

    /// Shows a one-off tip in the transcript, so feedback for an action taken
    /// while idle (a copy, a toggle) is actually visible — the busy-phase
    /// `status` only renders in the composer rule. Replaces the previous tip
    /// when it is still the newest item, like Pi's `showStatus`.
    pub fn show_status(&mut self, message: impl Into<String>) {
        let message = message.into();
        if let Some(ChatItem::Status(previous)) = self.items.last_mut() {
            *previous = message;
            let index = self.items.len() - 1;
            self.mark_render_dirty(index);
            return;
        }
        self.items.push(ChatItem::Status(message));
        self.auto_scroll = true;
    }

    /// Shows an animated progress bar for a background command, replacing any
    /// previous one. The transcript redraws on the tick while it is present.
    pub fn show_progress(&mut self, label: impl Into<String>) {
        self.clear_progress();
        self.items.push(ChatItem::Progress {
            label: label.into(),
            since: Instant::now(),
        });
        self.auto_scroll = true;
    }

    /// Removes the progress bar once the command's result is available.
    pub fn clear_progress(&mut self) {
        if let Some(index) = self
            .items
            .iter()
            .position(|item| matches!(item, ChatItem::Progress { .. }))
        {
            self.items.remove(index);
            self.mark_render_dirty(index);
        }
    }

    /// Whether a background command is still running.
    pub fn has_progress(&self) -> bool {
        self.items
            .iter()
            .any(|item| matches!(item, ChatItem::Progress { .. }))
    }

    /// Marks the progress bar dirty so it advances on each tick.
    pub fn mark_progress_dirty(&mut self) {
        if let Some(index) = self
            .items
            .iter()
            .rposition(|item| matches!(item, ChatItem::Progress { .. }))
        {
            self.mark_render_dirty(index);
        }
    }

    /// Messages queued for the running turn, steering plus follow-ups.
    pub fn queued_count(&self) -> usize {
        self.steering.len() + self.follow_ups.len()
    }

    /// Marks the item rendering the running tool dirty so a live `Elapsed`
    /// updates on each tick without rebuilding the whole transcript.
    pub fn mark_running_tool_dirty(&mut self) {
        if self.running_tool.is_none() {
            return;
        }
        if let Some(index) = self
            .items
            .iter()
            .rposition(|item| matches!(item, ChatItem::Tool { .. } | ChatItem::ToolProgress { .. }))
        {
            self.mark_render_dirty(index);
        }
    }

    /// Fold a tool result into the pending call it belongs to, so the
    /// conversation shows one entry per call (like the opencode reference)
    /// rather than a call line followed by a separate result line. Falls back
    /// to appending when no matching pending call is found.
    pub fn resolve_tool(
        &mut self,
        name: String,
        args: String,
        output: String,
        is_error: bool,
        diff: Option<DiffPreview>,
        millis: u64,
    ) {
        let mut progress = Vec::new();
        let mut index = self.items.len();
        let mut tool = None;
        while index > 0 {
            match &self.items[index - 1] {
                ChatItem::ToolProgress { name: pending, .. } if pending == &name => {
                    index -= 1;
                    progress.push(index);
                }
                ChatItem::Tool { name: pending, .. } if pending == &name => {
                    tool = Some(index - 1);
                    break;
                }
                _ => break,
            }
        }
        match tool {
            Some(tool) => {
                for index in progress {
                    self.items.remove(index);
                }
                self.items[tool] = ChatItem::ToolResult {
                    name,
                    args,
                    output,
                    is_error,
                    diff,
                    millis,
                };
                self.mark_render_dirty(tool);
            }
            None => self.items.push(ChatItem::ToolResult {
                name,
                args,
                output,
                is_error,
                diff,
                millis,
            }),
        }
    }
}

fn current_git_branch(cwd: &str) -> Option<String> {
    let output = Command::new("git")
        .args(["-C", cwd, "branch", "--show-current"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let branch = String::from_utf8(output.stdout).ok()?;
    let branch = branch.trim();
    (!branch.is_empty()).then(|| branch.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_output_is_previewed_by_default() {
        let app = App::new("gpt-4o".into(), ".".into(), Reasoning::Auto);
        assert!(!app.expand_tools);
        assert!(app.show_thinking_blocks);
    }

    fn test_app() -> App {
        App::new("gpt-4o".into(), ".".into(), Reasoning::Auto)
    }

    #[test]
    fn phases_can_arrive_before_text_without_relabeling_a_committed_reply() {
        let mut app = test_app();
        app.push_assistant_delta("progress".into());
        app.close_assistant();
        app.set_assistant_phase(MessagePhase::FinalAnswer);
        assert_eq!(app.items.len(), 1);
        assert!(matches!(
            app.items[0],
            ChatItem::Assistant {
                phase: MessagePhase::Commentary,
                ..
            }
        ));
        app.push_assistant_delta("answer".into());
        assert!(matches!(
            app.items[1],
            ChatItem::Assistant {
                phase: MessagePhase::FinalAnswer,
                ..
            }
        ));
        app.close_assistant();
        app.push_assistant_delta("next step".into());
        assert!(matches!(
            app.items[2],
            ChatItem::Assistant {
                phase: MessagePhase::Commentary,
                ..
            }
        ));
        app.set_assistant_phase(MessagePhase::FinalAnswer);
        app.discard_assistant();
        app.push_assistant_delta("retry".into());
        assert!(matches!(
            app.items[2],
            ChatItem::Assistant {
                phase: MessagePhase::Commentary,
                ..
            }
        ));
    }

    #[test]
    fn reopened_tool_results_keep_call_names_arguments_and_failures() {
        let mut app = test_app();
        let calls = serde_json::from_value(serde_json::json!([
            {"id":"read-id","type":"function","function":{"name":"read","arguments":"{\"path\":\"a.rs\"}"}},
            {"id":"edit-id","type":"function","function":{"name":"edit","arguments":"{\"path\":\"b.rs\"}"}}
        ])).unwrap();
        app.reset_history(vec![
            Message::assistant("Inspecting the target", calls),
            Message::tool("edit-id", "error: ambiguous edit"),
            Message::tool("read-id", "source"),
        ]);
        let results: Vec<_> = app
            .items
            .iter()
            .filter_map(|item| match item {
                ChatItem::ToolResult {
                    name,
                    args,
                    is_error,
                    ..
                } => Some((name.as_str(), args.as_str(), *is_error)),
                _ => None,
            })
            .collect();
        assert_eq!(
            results,
            vec![
                ("edit", r#"{"path":"b.rs"}"#, true),
                ("read", r#"{"path":"a.rs"}"#, false),
            ]
        );
    }

    #[test]
    fn a_retry_discards_the_partial_assistant_and_thinking_items() {
        let mut app = test_app();
        app.push_assistant_delta("partial reply".into());
        assert!(app.assistant_open);
        app.discard_assistant();
        assert!(!app.assistant_open);
        assert!(app.items.is_empty());

        app.push_thinking_delta("partial reasoning".into());
        assert!(app.thinking_open());
        app.discard_thinking();
        assert!(!app.thinking_open());
        assert!(app.items.is_empty());
    }

    #[test]
    fn attachments_dedupe_by_content_and_remove_by_id_or_index() {
        let mut app = test_app();
        let image = |data: &str| ContentPart::ImageUrl {
            image_url: crate::llm::ImageUrl {
                url: format!("data:image/png;base64,{data}"),
                detail: None,
            },
        };

        assert!(app.add_attachment(image("AAAA")));
        assert!(
            !app.add_attachment(image("AAAA")),
            "the same image is not attached twice"
        );
        assert!(app.add_attachment(image("BBBB")));
        assert_eq!(app.attachments.len(), 2);

        // A unique id prefix removes one, and the remaining index is 1-based.
        let id = app.attachments[0].id.clone();
        assert_eq!(
            app.remove_attachment(&id[..6]).as_deref(),
            Some("image (png)")
        );
        assert_eq!(app.attachments.len(), 1);
        assert_eq!(app.remove_attachment("1").as_deref(), Some("image (png)"));
        assert!(app.attachments.is_empty());
        assert_eq!(app.remove_attachment("1"), None);
        assert_eq!(app.remove_attachment("zzzz"), None);

        app.add_attachment(image("CCCC"));
        let parts = app.take_attachments();
        assert_eq!(parts.len(), 1);
        assert!(app.attachments.is_empty());
    }

    #[test]
    fn a_file_paste_is_named_by_its_path_and_a_pathless_part_by_its_kind() {
        let mut app = test_app();
        let image = |data: &str| ContentPart::ImageUrl {
            image_url: crate::llm::ImageUrl {
                url: format!("data:image/png;base64,{data}"),
                detail: None,
            },
        };

        assert_eq!(
            app.add_attachment_from(image("AAAA"), PathBuf::from("/tmp/shot.png"))
                .as_deref(),
            Some("/tmp/shot.png")
        );
        // A paste that named no file, and one whose part came back from a
        // queue, fall back to what the attachment is.
        assert!(app.add_attachment(image("BBBB")));
        assert_eq!(app.attachments[1].display(), "image (png)");
        assert_eq!(
            app.add_attachment_from(image("AAAA"), PathBuf::from("/tmp/other.png")),
            None,
            "the same picture pasted twice stays one attachment"
        );

        let restored = app.take_attachments();
        assert_eq!(restored.len(), 2);
        app.restore_attachment(restored[0].clone());
        app.restore_attachment(restored[0].clone());
        assert_eq!(app.attachments.len(), 1, "a restore does not duplicate");
        assert_eq!(app.attachments[0].display(), "/tmp/shot.png");
    }

    #[test]
    fn completion_summary_uses_the_last_assistant_reply_title() {
        let mut app = test_app();
        app.history = vec![
            Message::user("do the thing"),
            Message::assistant("first", vec![]),
            Message::assistant("all  done\n\non two lines", vec![]),
        ];
        assert_eq!(app.completion_summary(), "all done");
    }

    #[test]
    fn completion_summary_strips_markdown_and_ignores_the_body() {
        let mut app = test_app();
        app.history = vec![Message::assistant(
            "\n\n## \u{2705} Create Project Feature - Complete\n\n**Implementation:** lots of detail",
            vec![],
        )];
        assert_eq!(
            app.completion_summary(),
            "\u{2705} Create Project Feature - Complete"
        );
    }

    #[test]
    fn completion_summary_ignores_older_replies_after_a_tool_call_only_turn() {
        let mut app = test_app();
        app.history = vec![
            Message::assistant("the earlier answer", vec![]),
            Message::assistant("", vec![]),
        ];
        assert_eq!(app.completion_summary(), "Turn complete");
    }

    #[test]
    fn completion_summary_truncates_and_falls_back() {
        let mut app = test_app();
        assert_eq!(app.completion_summary(), "Turn complete");
        app.history = vec![Message::assistant("x".repeat(400), vec![])];
        let summary = app.completion_summary();
        assert_eq!(summary.chars().count(), 64);
        assert!(summary.ends_with('…'));
    }

    #[test]
    fn progress_replaces_itself_and_clears() {
        let mut app = test_app();
        app.show_progress("Loading plugins");
        assert!(app.has_progress());
        assert_eq!(app.items.len(), 1);

        app.show_progress("Checking MCP servers");
        assert_eq!(app.items.len(), 1);
        if let ChatItem::Progress { label, .. } = &app.items[0] {
            assert_eq!(label, "Checking MCP servers");
        } else {
            panic!("expected a progress item");
        }

        app.clear_progress();
        assert!(!app.has_progress());
        assert!(app.items.is_empty());
    }

    #[test]
    fn thinking_deltas_accumulate_into_one_block() {
        let mut app = test_app();
        app.push_thinking_delta("weighing ".into());
        app.push_thinking_delta("options".into());
        assert!(app.thinking_open());
        assert_eq!(app.items.len(), 1);
        match &app.items[0] {
            ChatItem::Thinking { text, millis } => {
                assert_eq!(text, "weighing options");
                assert_eq!(*millis, None);
            }
            other => panic!("unexpected item: {other:?}"),
        }
        app.finish_thinking(1200);
        assert!(!app.thinking_open());
        assert!(matches!(
            app.items[0],
            ChatItem::Thinking {
                millis: Some(1200),
                ..
            }
        ));
    }

    #[test]
    fn a_finished_block_is_not_extended_by_later_fragments() {
        let mut app = test_app();
        app.push_thinking_delta("first".into());
        app.finish_thinking(400);
        app.push_thinking_delta("second".into());
        assert_eq!(app.items.len(), 2);
        assert!(app.thinking_open());
    }

    #[test]
    fn discarding_thinking_drops_only_a_streaming_block() {
        let mut app = test_app();
        app.items.push(ChatItem::User("hi".into()));
        app.push_thinking_delta("partial".into());
        app.discard_thinking();
        assert_eq!(app.items.len(), 1);
        assert!(!app.thinking_open());

        app.push_thinking_delta("kept".into());
        app.finish_thinking(300);
        app.discard_thinking();
        assert_eq!(app.items.len(), 2);
        assert!(matches!(app.items[1], ChatItem::Thinking { .. }));
    }

    #[test]
    fn toggling_thinking_blocks_rerenders_the_transcript() {
        let mut app = test_app();
        app.lines = lines(&["stale"]);
        app.render_dirty_from = None;
        app.toggle_thinking_blocks();
        assert!(!app.show_thinking_blocks);
        assert!(app.lines.is_empty());
        assert_eq!(app.render_dirty_from, Some(0));
    }

    fn lines(texts: &[&str]) -> Vec<Line<'static>> {
        texts
            .iter()
            .map(|text| Line::from(text.to_string()))
            .collect()
    }

    #[test]
    fn selection_text_extracts_inclusive_character_range() {
        let lines = lines(&["hello world", "second line"]);
        let mut selection = Selection::new(0, 6);
        selection.cursor = (1, 5);
        assert_eq!(selection.text(&lines, &[]), "world\nsecond");
    }

    #[test]
    fn selection_text_orders_reversed_drag_and_trims_trailing_space() {
        let lines = lines(&["alpha  ", "beta"]);
        let mut selection = Selection::new(1, 3);
        selection.cursor = (0, 0);
        assert_eq!(selection.text(&lines, &[]), "alpha\nbeta");
    }

    #[test]
    fn selection_text_joins_the_line_breaks_the_pane_drew() {
        let lines = lines(&[
            "◆ Oxide Security is a thing that",
            "  spans two lines here",
            "And a line of its own",
            "that goes on",
        ]);
        let joins = [
            Join::Line,
            Join::Space { prefix: 0 },
            Join::Line,
            Join::Space { prefix: 0 },
        ];
        let mut selection = Selection::new(0, 8);
        selection.cursor = (3, 12);
        assert_eq!(
            selection.text(&lines, &joins),
            "Security is a thing that spans two lines here\nAnd a line of its own that goes on"
        );
    }

    #[test]
    fn selection_text_joins_a_word_the_pane_broke_in_two() {
        let lines = lines(&["a-long-identif", "  ier-name"]);
        let joins = [Join::Line, Join::Word { prefix: 0 }];
        let mut selection = Selection::new(0, 0);
        selection.cursor = (1, 11);
        assert_eq!(selection.text(&lines, &joins), "a-long-identifier-name");
    }

    #[test]
    fn selection_contains_uses_ordered_range() {
        let mut selection = Selection::new(2, 4);
        selection.cursor = (1, 1);
        assert!(selection.contains(1, 5));
        assert!(selection.contains(2, 4));
        assert!(!selection.contains(0, 9));
        assert!(!selection.contains(3, 0));
    }

    fn marketplace(name: &str, plugins: &[(&str, bool)]) -> MarketplaceOverview {
        MarketplaceOverview {
            name: name.into(),
            source: format!("https://example.com/{name}"),
            path: format!("/tmp/{name}").into(),
            owner: None,
            plugins: plugins
                .iter()
                .map(|(plugin, installed)| MarketplacePluginOverview {
                    name: (*plugin).into(),
                    description: None,
                    version: None,
                    installed: *installed,
                    enabled: *installed,
                })
                .collect(),
            error: None,
        }
    }

    #[test]
    fn marketplace_filter_applies_to_the_active_pane_only() {
        let mut state = MarketplacesState::ready(vec![
            marketplace("alpha", &[("one", true), ("two", false)]),
            marketplace("beta", &[("three", false)]),
        ]);

        state.filter = "alp".into();
        assert_eq!(state.marketplaces().len(), 1);
        assert_eq!(state.plugins().len(), 2);

        state.pane = MarketplacePane::Plugins;
        state.filter = "tw".into();
        assert_eq!(state.marketplaces().len(), 2);
        assert_eq!(state.plugins().len(), 1);
        assert_eq!(state.selected_plugin().unwrap().name, "two");
        assert_eq!(state.installed_count(), 1);
    }

    #[test]
    fn marketplace_filter_prefers_plugin_names_over_descriptions() {
        let mut state = MarketplacesState::ready(vec![MarketplaceOverview {
            name: "shop".into(),
            source: "https://example.com/shop".into(),
            path: "/tmp/shop".into(),
            owner: None,
            plugins: vec![
                MarketplacePluginOverview {
                    name: "doc-mcp".into(),
                    description: Some("Retrieve documentation".into()),
                    version: None,
                    installed: false,
                    enabled: false,
                },
                MarketplacePluginOverview {
                    name: "content-review".into(),
                    description: Some("Review written documentation".into()),
                    version: None,
                    installed: false,
                    enabled: false,
                },
                MarketplacePluginOverview {
                    name: "onboarding".into(),
                    description: Some("Generate onboarding guides".into()),
                    version: None,
                    installed: false,
                    enabled: false,
                },
            ],
            error: None,
        }]);
        state.pane = MarketplacePane::Plugins;

        state.filter = "doc".into();
        let names: Vec<&str> = state.plugins().iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, vec!["doc-mcp"]);

        // With no name match, the description is still searched.
        state.filter = "written".into();
        let names: Vec<&str> = state.plugins().iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, vec!["content-review"]);
    }

    #[test]
    fn marketplace_selection_clamps_after_filtering() {
        let mut state = MarketplacesState::ready(vec![
            marketplace("alpha", &[("one", true)]),
            marketplace("beta", &[]),
        ]);
        state.selected = 1;
        state.filter = "alpha".into();
        state.clamp_selection();
        assert_eq!(state.selected, 0);
        assert_eq!(state.selected_marketplace().unwrap().name, "alpha");
    }
}

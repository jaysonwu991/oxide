//! Discovery and loading of the configuration ecosystem: instructions,
//! commands, agents, skills, MCP servers and plugins. The native Oxide layout
//! (`.oxide/`, `AGENTS.md`) and the Claude Code layout (`.claude/`, `CLAUDE.md`,
//! `.mcp.json`) are read from the project scope and the user's global scope.
//! Claude-compatible entries load first so native Oxide entries override them;
//! project entries override global entries with the same name.

mod bundled;
mod frontmatter;

use serde_json::Value as Json;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Default)]
pub struct Ecosystem {
    pub rules: Vec<Rule>,
    pub memory: Vec<Rule>,
    pub commands: Vec<CommandDef>,
    pub prompt_templates: Vec<PromptTemplate>,
    pub agents: Vec<AgentDef>,
    pub skills: Vec<Skill>,
    pub mcp: Vec<McpServer>,
    /// Single-file JS/TS hook plugins (`.oxide/plugins/*.ts`) and generated
    /// hook shims, run by the hook host.
    pub hooks: Vec<PathBuf>,
    /// Every plugin the run knows about: each installed package that was loaded
    /// and each one installed but disabled (see `plugin_registry`).
    pub plugins: Vec<PluginSummary>,
    /// Context files that were loaded (`AGENTS.md`/`CLAUDE.md`/overrides),
    /// kept so the TUI can show them in the startup welcome area.
    pub context_files: Vec<PathBuf>,
    /// Replaces the default system prompt (`.oxide/SYSTEM.md`).
    pub system_prompt: Option<String>,
    /// Appended to the default system prompt (`.oxide/APPEND_SYSTEM.md`).
    pub append_system_prompt: Vec<String>,
}

/// A plugin the run knows about, described by what the plugin itself says: an
/// installed package that was loaded, with the capabilities it contributes, or
/// one installed but disabled. Both reach the model, so a request that matches
/// a plugin is answered with what it provides rather than something built by
/// hand — and a disabled one is not mistaken for something to install.
#[derive(Debug, Clone, Default)]
pub struct PluginSummary {
    pub name: String,
    pub description: Option<String>,
    pub version: Option<String>,
    pub enabled: bool,
    pub agents: usize,
    pub commands: usize,
    pub skills: usize,
    pub mcp: usize,
    pub hooks: usize,
}

/// What one plugin directory contributed, counted as it was loaded.
#[derive(Debug, Clone, Default)]
struct Contribution {
    agents: usize,
    commands: usize,
    skills: usize,
    mcp: usize,
    hooks: usize,
}

impl PluginSummary {
    /// The capability kinds the plugin brings (`2 agents, 1 skill`), empty when
    /// it brings nothing and is listed only for its disabled state.
    pub fn capabilities(&self) -> String {
        [
            (self.agents, "agent"),
            (self.commands, "command"),
            (self.skills, "skill"),
            (self.mcp, "MCP server"),
            (self.hooks, "hook"),
        ]
        .into_iter()
        .filter(|(count, _)| *count > 0)
        .map(|(count, noun)| counted(count, noun))
        .collect::<Vec<_>>()
        .join(", ")
    }
}

#[derive(Debug, Clone)]
pub struct Rule {
    pub name: String,
    pub content: String,
}

#[derive(Debug, Clone)]
pub struct CommandDef {
    pub name: String,
    pub description: Option<String>,
    pub template: String,
    pub agent: Option<String>,
    pub subtask: bool,
}

/// A reusable prompt snippet invoked as `/<name>`, loaded from `prompts/*.md`
/// (Pi's prompt templates). Frontmatter supplies `description` and an optional
/// `argument-hint` shown in autocomplete.
#[derive(Debug, Clone)]
pub struct PromptTemplate {
    pub name: String,
    pub description: Option<String>,
    pub argument_hint: Option<String>,
    pub body: String,
}

impl PromptTemplate {
    /// Expands positional arguments, `$@`/`$ARGUMENTS`, `${N:-default}` and
    /// `${@:N}`/`${@:N:L}` slices, matching Pi's prompt-template semantics.
    pub fn expand(&self, arguments: &str) -> String {
        crate::ecosystem::expand_prompt_template(&self.body, arguments)
    }
}

impl CommandDef {
    pub fn expand(&self, arguments: &str) -> String {
        let mut output = self.template.replace("$ARGUMENTS", arguments);
        for (index, part) in arguments.split_whitespace().enumerate() {
            output = output.replace(&format!("${}", index + 1), part);
        }
        output
    }
}

/// A leading `/command` resolved against the ecosystem: the expanded prompt
/// plus the agent routing requested by the command's frontmatter.
#[derive(Debug, Clone)]
pub struct ResolvedCommand {
    pub prompt: String,
    pub agent: Option<String>,
    pub subtask: bool,
}

#[derive(Debug, Clone)]
pub struct AgentDef {
    pub name: String,
    pub description: Option<String>,
    pub mode: AgentMode,
    pub tools: Option<Vec<String>>,
    pub permission: Option<Json>,
    pub prompt: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum AgentMode {
    Primary,
    #[default]
    Subagent,
    All,
}

#[derive(Debug, Clone)]
pub struct Skill {
    pub name: String,
    pub description: Option<String>,
    pub content: String,
}

/// How a server's tools reach the model. Pi's `codemode` and its alias
/// `codemode-deferred` are read as `deferred`: Oxide has no codemode tool, so
/// discovery through `tool_search` is what those entries mean here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum McpExposure {
    /// Not declared until `tool_search` loads the tool on this branch.
    #[default]
    Deferred,
    /// Declared on every request, like a built-in tool.
    Direct,
    /// Registered but unreachable: never declared and never searched.
    Hidden,
}

impl McpExposure {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "deferred" | "codemode" | "codemode-deferred" => Some(Self::Deferred),
            "direct" => Some(Self::Direct),
            "hidden" => Some(Self::Hidden),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Deferred => "deferred",
            Self::Direct => "direct",
            Self::Hidden => "hidden",
        }
    }
}

#[derive(Debug, Clone)]
pub struct McpServer {
    pub name: String,
    pub enabled: bool,
    pub kind: McpKind,
    /// Hostnames (optionally `*.`-prefixed) this server owns. Used to route
    /// pasted URLs to the right MCP server before falling back to webfetch.
    pub domains: Vec<String>,
    /// What the server offers, in its author's words: listed in the system
    /// prompt and weighed when `tool_search` ranks the server's tools.
    pub description: Option<String>,
    /// Exposure of every tool without a matching `tool_exposure` entry.
    pub exposure: McpExposure,
    /// Per-tool exposure, keyed by the tool name the server offers or a `*`
    /// pattern. An exact name wins; then the first matching pattern in name
    /// order.
    pub tool_exposure: BTreeMap<String, McpExposure>,
    /// Per-request budget. `None` keeps the client default.
    pub timeout: Option<std::time::Duration>,
}

impl McpServer {
    /// Exposure of one tool, as the server lists it.
    pub fn tool_exposure(&self, tool: &str) -> McpExposure {
        if let Some(exposure) = self.tool_exposure.get(tool) {
            return *exposure;
        }
        for (pattern, exposure) in &self.tool_exposure {
            if pattern.contains('*') && tool_pattern_matches(pattern, tool) {
                return *exposure;
            }
        }
        self.exposure
    }

    /// Whether a run has to wait for this server before composing its first
    /// request: a directly declared tool has to be in the tool list the model
    /// sees, so the server must be loaded first.
    pub fn declares_direct_tools(&self) -> bool {
        self.enabled
            && (self.exposure == McpExposure::Direct
                || self
                    .tool_exposure
                    .values()
                    .any(|exposure| *exposure == McpExposure::Direct))
    }

    /// Effective routing domains: the explicit `domains` config when present,
    /// otherwise the well-known service the server's own name or its endpoint
    /// belongs to, so a server registered under a name of its own still owns the
    /// URLs of the service it points at.
    pub fn domains(&self) -> Vec<String> {
        if !self.domains.is_empty() {
            return self.domains.clone();
        }
        let mut domains = default_domains(&self.name);
        for service in services_in_endpoint(&self.endpoint_text()) {
            for domain in default_domains(&service) {
                if !domains.contains(&domain) {
                    domains.push(domain);
                }
            }
        }
        domains
    }

    /// Every name a user may type for this server: its own name, the service its
    /// name belongs to, and the services its URL or command points at — so a
    /// server registered as `company-tools` at an Atlassian endpoint answers to
    /// `confluence` and `jira` as well.
    pub fn service_names(&self) -> Vec<String> {
        let mut names = vec![self.name.clone()];
        for alias in service_aliases(&self.name) {
            push_service_name(&mut names, alias);
        }
        for service in services_in_endpoint(&self.endpoint_text()) {
            for alias in service_aliases(&service) {
                push_service_name(&mut names, alias);
            }
        }
        names
    }

    /// The configured URL or command line, as the text that names the endpoint.
    pub(crate) fn endpoint_text(&self) -> String {
        match &self.kind {
            McpKind::Local { command, .. } => command.join(" "),
            McpKind::Remote { url, .. } => url.clone(),
        }
    }
}

/// Appends a service name unless the list already carries it either way round.
fn push_service_name(names: &mut Vec<String>, alias: String) {
    if !names.iter().any(|name| name.eq_ignore_ascii_case(&alias)) {
        names.push(alias);
    }
}

#[derive(Debug, Clone)]
pub enum McpKind {
    Local {
        command: Vec<String>,
        environment: BTreeMap<String, String>,
        cwd: Option<String>,
    },
    Remote {
        url: String,
        headers: BTreeMap<String, String>,
        oauth: Option<McpOAuth>,
    },
}

/// OAuth settings for a remote MCP server, mirroring the Claude Code `oauth`
/// block (`clientId`, `callbackPort`) plus optional secret, scopes and redirect.
#[derive(Debug, Clone, Default)]
pub struct McpOAuth {
    pub client_id: Option<String>,
    pub client_secret: Option<String>,
    pub callback_port: Option<u16>,
    pub scopes: Vec<String>,
    pub redirect_uri: Option<String>,
    pub scope_param: Option<String>,
}

impl Ecosystem {
    pub fn summary(&self) -> String {
        [
            counted(self.agents.len(), "agent"),
            counted(self.commands.len(), "command"),
            counted(self.skills.len(), "skill"),
            counted(self.mcp.len(), "MCP server"),
            counted(self.hooks.len(), "hook"),
            counted(
                self.plugins.iter().filter(|plugin| plugin.enabled).count(),
                "plugin",
            ),
        ]
        .join(" · ")
    }

    /// Resource counts in the interface language; configured names remain untouched.
    pub fn localized_summary(&self, lang: crate::i18n::Language) -> String {
        if lang == crate::i18n::Language::EnGb {
            return self.summary();
        }
        crate::i18n::tf(
            lang,
            "ecosystem.resourceCounts",
            &[
                ("agents", &self.agents.len().to_string()),
                ("commands", &self.commands.len().to_string()),
                ("skills", &self.skills.len().to_string()),
                ("servers", &self.mcp.len().to_string()),
                ("hooks", &self.hooks.len().to_string()),
                (
                    "plugins",
                    &self
                        .plugins
                        .iter()
                        .filter(|plugin| plugin.enabled)
                        .count()
                        .to_string(),
                ),
            ],
        )
    }

    pub fn agent(&self, name: &str) -> Option<&AgentDef> {
        self.agents.iter().find(|agent| agent.name == name)
    }

    pub fn command(&self, name: &str) -> Option<&CommandDef> {
        self.commands.iter().find(|command| command.name == name)
    }

    pub fn prompt_template(&self, name: &str) -> Option<&PromptTemplate> {
        self.prompt_templates
            .iter()
            .find(|template| template.name == name)
    }

    /// Resolves a leading `/command` into its expanded prompt and the agent
    /// routing (`agent`, `subtask`) declared in the command's frontmatter.
    /// Prompt templates are expanded as plain prompts (no routing), and a skill
    /// is loaded by its own name.
    pub fn resolve_command(&self, input: &str) -> Option<ResolvedCommand> {
        let trimmed = input.trim();
        let rest = trimmed.strip_prefix('/')?;
        let mut parts = rest.splitn(2, char::is_whitespace);
        let name = parts.next()?;
        let arguments = parts.next().unwrap_or("").trim();
        if let Some(command) = self.command(name) {
            return Some(ResolvedCommand {
                prompt: command.expand(arguments),
                agent: command.agent.clone(),
                subtask: command.subtask,
            });
        }
        if let Some(template) = self.prompt_template(name) {
            return Some(ResolvedCommand {
                prompt: template.expand(arguments),
                agent: None,
                subtask: false,
            });
        }
        let skill = self.skill(name)?;
        let mut prompt = format!(
            "Execute the `{}` skill for this request. Follow its instructions below, including any user questions and confirmation gates. Begin the workflow now; do not merely summarize the skill or offer to implement it.\n\n<skill_instructions>\n{}\n</skill_instructions>",
            skill.name, skill.content
        );
        if !arguments.is_empty() {
            prompt.push_str("\n\nUser: ");
            prompt.push_str(arguments);
        }
        Some(ResolvedCommand {
            prompt,
            agent: None,
            subtask: false,
        })
    }

    /// The skill a name refers to. A skill is a slash command of its own — the
    /// spelling a client's `/` menu lists it under — and `/skill:<name>` stays
    /// the terminal's spelling; both resolve to the same skill. A command or
    /// prompt template of the same name wins over it, matching the order in
    /// which [`crate::commands`] lists the two, so the menu and the resolution
    /// agree on what `/name` runs.
    fn skill(&self, name: &str) -> Option<&Skill> {
        let wanted = name.strip_prefix("skill:").unwrap_or(name);
        self.skills.iter().find(|skill| skill.name == wanted)
    }
}

/// Loads the ecosystem visible from `cwd`, merging global scope first and
/// project scope second (project wins). Within a scope the Oxide layout is
/// loaded after the Claude Code layout so it takes precedence. Context files
/// (`AGENTS.md`/`CLAUDE.md`, with `AGENTS.override.md` winning per directory)
/// are collected by walking from the filesystem root down to `cwd`, matching
/// Pi's layering.
pub fn load(cwd: &Path) -> Ecosystem {
    load_with(cwd, true)
}

/// Like [`load`], but `load_context` controls whether `AGENTS.md`/
/// `CLAUDE.md` context files are collected (the `--no-context-files` flag).
pub fn load_with(cwd: &Path, load_context: bool) -> Ecosystem {
    load_opts(
        cwd,
        LoadOptions {
            context_files: load_context,
            project_resources: true,
        },
    )
}

/// Which scopes to load. Global resources are always trusted; project resources
/// are gated behind the project trust decision.
#[derive(Debug, Clone, Copy)]
pub struct LoadOptions {
    pub context_files: bool,
    pub project_resources: bool,
}

impl Default for LoadOptions {
    fn default() -> Self {
        Self {
            context_files: true,
            project_resources: true,
        }
    }
}

/// Loads the ecosystem honoring explicit scope options.
pub fn load_opts(cwd: &Path, options: LoadOptions) -> Ecosystem {
    let mut ecosystem = Ecosystem::default();
    bundled::load(&mut ecosystem);

    if options.context_files {
        load_context_files(&mut ecosystem, cwd);
    }

    if let Some(home) = dirs::home_dir() {
        load_claude_dir(&mut ecosystem, &home.join(".claude"));
        load_mcp(&mut ecosystem, &home.join(".claude.json"), false);
        load_oxide_dir(&mut ecosystem, &home.join(".oxide"), false);
    }
    if let Some(config) = crate::config::config_dir() {
        load_oxide_dir(&mut ecosystem, &config, false);
    }

    load_enabled_plugins(&mut ecosystem);

    if options.project_resources {
        if let Some(root) = project_root(cwd) {
            load_claude_dir(&mut ecosystem, &root.join(".claude"));
            load_mcp(&mut ecosystem, &root.join(".mcp.json"), true);
            load_oxide_dir(&mut ecosystem, &root.join(".oxide"), true);
        }
    }

    let base = project_root(cwd).unwrap_or_else(|| cwd.to_path_buf());
    for server in &mut ecosystem.mcp {
        resolve_mcp_cwd(server, &base);
    }
    ecosystem
}

/// Walks from the filesystem root down to `cwd`, collecting the nearest
/// context file in each directory. `AGENTS.override.md` in a directory replaces
/// `AGENTS.md`/`CLAUDE.md` for that directory only; other directories still
/// layer normally. The global `~/.oxide/AGENTS.md` is loaded first (lowest
/// precedence) so project instructions can override it.
pub fn load_context_files(ecosystem: &mut Ecosystem, cwd: &Path) {
    if let Some(home) = dirs::home_dir() {
        push_context(ecosystem, &home.join(".oxide").join("AGENTS.md"));
    }

    let mut ancestors: Vec<PathBuf> = cwd.ancestors().map(Path::to_path_buf).collect::<Vec<_>>();
    ancestors.reverse();
    for dir in ancestors {
        let override_path = dir.join("AGENTS.override.md");
        if override_path.is_file() {
            push_context(ecosystem, &override_path);
            continue;
        }
        for name in ["AGENTS.md", "CLAUDE.md"] {
            push_context(ecosystem, &dir.join(name));
        }
    }
}

fn push_context(ecosystem: &mut Ecosystem, path: &Path) {
    if let Some(content) = read(path) {
        ecosystem.context_files.push(path.to_path_buf());
        ecosystem.memory.push(Rule {
            name: path.display().to_string(),
            content,
        });
    }
}

pub fn project_root(cwd: &Path) -> Option<PathBuf> {
    let mut current = Some(cwd.to_path_buf());
    while let Some(dir) = current {
        if dir.join(".git").exists() || dir.join(".oxide").exists() || dir.join(".claude").exists()
        {
            return Some(dir);
        }
        current = dir.parent().map(Path::to_path_buf);
    }
    None
}

// ---------------------------------------------------------------------------
// Oxide layout
// ---------------------------------------------------------------------------

fn load_oxide_dir(ecosystem: &mut Ecosystem, dir: &Path, project: bool) {
    load_layout(ecosystem, dir, "AGENTS.md");
    load_mcp(ecosystem, &dir.join("mcp.json"), project);
    if let Some(content) = read(&dir.join("SYSTEM.md")) {
        ecosystem.system_prompt = Some(content);
    }
    if let Some(content) = read(&dir.join("APPEND_SYSTEM.md")) {
        ecosystem.append_system_prompt.push(content);
    }
}

// ---------------------------------------------------------------------------
// Claude Code layout
// ---------------------------------------------------------------------------

fn load_claude_dir(ecosystem: &mut Ecosystem, dir: &Path) {
    load_layout(ecosystem, dir, "CLAUDE.md");
}

/// Loads Claude Code-style plugin packages installed under the oxide config
/// directory. Each enabled plugin bundles commands, agents, skills, MCP servers
/// and manifest-declared hooks, and is loaded before project resources so
/// project-local entries still override plugins with the same name.
fn load_enabled_plugins(ecosystem: &mut Ecosystem) {
    load_plugins(
        ecosystem,
        crate::plugin_registry::enabled_plugins(),
        crate::plugin_registry::installed_plugins(),
    );
}

/// Loads the enabled plugins' resources and records every plugin the run knows
/// about. A plugin is described by what it shipped rather than by its name
/// alone, so the model can meet a request that belongs to it with the plugin's
/// own capabilities instead of asking the user for what it already provides;
/// a plugin that is installed but disabled is named too, so a request is not
/// answered with an install the user has already done.
fn load_plugins(
    ecosystem: &mut Ecosystem,
    enabled: Vec<crate::plugin_registry::EnabledPlugin>,
    installed: Vec<crate::plugin_registry::InstalledPluginInfo>,
) {
    let mut summaries = Vec::new();
    for plugin in enabled {
        let contribution = load_plugin_dir(ecosystem, &plugin.name, &plugin.path, &plugin.manifest);
        summaries.push(PluginSummary {
            name: plugin.name,
            description: plugin.manifest.description,
            version: plugin.manifest.version,
            enabled: true,
            agents: contribution.agents,
            commands: contribution.commands,
            skills: contribution.skills,
            mcp: contribution.mcp,
            hooks: contribution.hooks,
        });
    }
    for plugin in installed.into_iter().filter(|plugin| !plugin.enabled) {
        summaries.push(PluginSummary {
            name: plugin.name,
            description: plugin.description,
            version: plugin.version,
            enabled: false,
            ..Default::default()
        });
    }
    summaries.sort_by(|a, b| a.name.cmp(&b.name));
    ecosystem.plugins = summaries;
}

/// Formats a count with its noun, singular for one entry (`1 agent`) and
/// plural otherwise (`2 agents`).
fn counted(count: usize, noun: &str) -> String {
    if count == 1 {
        format!("{count} {noun}")
    } else {
        format!("{count} {noun}s")
    }
}

/// The single-file hook plugins in a `plugins` directory. The global
/// `<config>/Oxide/plugins` directory doubles as the install root for plugin
/// packages, so directories and the plugin state file are skipped; only JS/TS
/// modules are run by the hook host.
fn hook_files(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && matches!(
                    path.extension().and_then(|ext| ext.to_str()),
                    Some("js" | "ts" | "mjs" | "cjs" | "mts" | "cts")
                )
        })
        .collect();
    files.sort();
    files
}

fn load_plugin_dir(
    ecosystem: &mut Ecosystem,
    name: &str,
    dir: &Path,
    manifest: &crate::plugin_registry::PluginManifest,
) -> Contribution {
    let mut contribution = Contribution::default();
    for file in markdown_files(&dir.join("commands")) {
        if let Some(command) = command_from_markdown(&file) {
            upsert_command(ecosystem, command);
            contribution.commands += 1;
        }
    }
    for file in markdown_files(&dir.join("agents")) {
        if let Some(agent) = agent_from_markdown(&file) {
            upsert_agent(ecosystem, agent);
            contribution.agents += 1;
        }
    }
    contribution.skills = scan_skills(ecosystem, &dir.join("skills"));

    if let Some(servers) = manifest.mcp_servers.as_ref().and_then(Json::as_object) {
        for (server_name, config) in servers {
            if let Some(mut server) = mcp_from_claude(server_name, config) {
                resolve_mcp_cwd(&mut server, dir);
                contribution.mcp += add_plugin_mcp(ecosystem, server);
            }
        }
    }
    // Claude Code plugins may also ship MCP servers as a `.mcp.json` at the
    // plugin root instead of listing them in the manifest.
    contribution.mcp += load_plugin_mcp_file(ecosystem, &dir.join(".mcp.json"));

    // JS/TS hook files shipped inside the plugin package.
    let hooks = hook_files(&dir.join("plugins"));
    contribution.hooks += hooks.len();
    ecosystem.hooks.extend(hooks);
    // Claude Code command hooks declared in the plugin manifest are translated
    // into a generated JS shim run by the existing hook host.
    if let Some(path) = crate::plugin_registry::hook_shim_path(name, manifest) {
        ecosystem.hooks.push(path);
        contribution.hooks += 1;
    }
    contribution
}

fn load_layout(ecosystem: &mut Ecosystem, dir: &Path, memory_file: &str) {
    // `memory_file` (AGENTS.md/CLAUDE.md) placed directly in a layout directory
    // such as `.claude/` is still honored; top-level context files are collected
    // separately by `load_context_files`.
    push_memory(ecosystem, &dir.join(memory_file));

    for file in markdown_files(&dir.join("agents")) {
        if let Some(agent) = agent_from_markdown(&file) {
            upsert_agent(ecosystem, agent);
        }
    }
    for file in markdown_files(&dir.join("commands")) {
        if let Some(command) = command_from_markdown(&file) {
            upsert_command(ecosystem, command);
        }
    }
    scan_skills(ecosystem, &dir.join("skills"));
    for file in markdown_files(&dir.join("prompts")) {
        if let Some(template) = prompt_template_from_markdown(&file) {
            upsert_prompt_template(ecosystem, template);
        }
    }

    ecosystem.hooks.extend(hook_files(&dir.join("plugins")));
}

fn load_mcp(ecosystem: &mut Ecosystem, path: &Path, project: bool) -> usize {
    let Some(json) = read_json(path) else {
        return 0;
    };
    let servers = json
        .get("mcpServers")
        .and_then(Json::as_object)
        .or_else(|| bare_mcp_servers(&json));
    let Some(servers) = servers else { return 0 };
    let mut loaded = 0;
    for (name, config) in servers {
        if project && is_mcp_override(config) {
            apply_mcp_override(ecosystem, name, config);
            continue;
        }
        if let Some(mut server) = mcp_from_claude(name, config) {
            if path.file_name().is_some_and(|name| name == ".mcp.json") {
                if let Some(dir) = path.parent() {
                    resolve_mcp_cwd(&mut server, dir);
                }
            }
            upsert_mcp(ecosystem, server);
            loaded += 1;
        }
    }
    loaded
}

/// Applies a project entry that only turns the user-level server of that name
/// on or off, or changes its exposure. An override with nothing to override is
/// ignored: it has no transport of its own to connect.
fn apply_mcp_override(ecosystem: &mut Ecosystem, name: &str, config: &Json) {
    let Some(server) = ecosystem.mcp.iter_mut().find(|server| server.name == name) else {
        return;
    };
    if config.get("enabled").is_some() || config.get("disabled").is_some() {
        server.enabled = mcp_enabled(config);
    }
    if let Some(exposure) = config
        .get("exposure")
        .and_then(Json::as_str)
        .and_then(McpExposure::parse)
    {
        server.exposure = exposure;
    }
    if config.get("toolExposure").is_some() || config.get("tool_exposure").is_some() {
        server.tool_exposure = parse_tool_exposure(config);
    }
}

/// A plugin `.mcp.json` may list servers directly at the root
/// (`{"server": {...}}`) rather than under an `mcpServers` key. Treat the root
/// as a server map only when every value looks like a server config, so an
/// unrelated or malformed file is ignored instead of parsed as servers.
fn bare_mcp_servers(json: &Json) -> Option<&serde_json::Map<String, Json>> {
    let object = json.as_object()?;
    if object.is_empty() {
        return None;
    }
    let looks_like_server = |value: &Json| {
        value
            .as_object()
            .map(|config| config.contains_key("url") || config.contains_key("command"))
            .unwrap_or(false)
    };
    if object.values().all(looks_like_server) {
        Some(object)
    } else {
        None
    }
}

fn resolve_mcp_cwd(server: &mut McpServer, base: &Path) {
    if let McpKind::Local { cwd, .. } = &mut server.kind {
        let base = if base.is_absolute() {
            base.to_path_buf()
        } else {
            std::env::current_dir()
                .map(|root| root.join(base))
                .unwrap_or_else(|_| base.to_path_buf())
        };
        let directory = cwd.as_deref().map(Path::new).unwrap_or(&base);
        let directory = if directory.is_absolute() {
            directory.to_path_buf()
        } else if cwd.is_some() {
            base.join(directory)
        } else {
            base.to_path_buf()
        };
        *cwd = Some(directory.to_string_lossy().into_owned());
    }
}

pub(crate) fn mcp_from_claude(name: &str, config: &Json) -> Option<McpServer> {
    let enabled = mcp_enabled(config);
    let domains = json_string_list(config.get("domains"))
        .map(|domains| domains.into_iter().map(|d| normalize_domain(&d)).collect())
        .unwrap_or_default();
    let description = config
        .get("description")
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|description| !description.is_empty())
        .map(str::to_string);
    let exposure = config
        .get("exposure")
        .and_then(Json::as_str)
        .and_then(McpExposure::parse)
        .unwrap_or_default();
    let tool_exposure = parse_tool_exposure(config);
    let timeout = config
        .get("timeout")
        .and_then(Json::as_u64)
        .filter(|seconds| *seconds > 0)
        .map(std::time::Duration::from_secs);
    if let Some(url) = config.get("url").and_then(Json::as_str) {
        return Some(McpServer {
            name: name.to_string(),
            enabled,
            kind: McpKind::Remote {
                url: url.to_string(),
                headers: string_map(config.get("headers")),
                oauth: parse_oauth(config.get("oauth")),
            },
            domains,
            description,
            exposure,
            tool_exposure,
            timeout,
        });
    }

    let mut command = vec![config.get("command").and_then(Json::as_str)?.to_string()];
    command.extend(json_string_list(config.get("args")).unwrap_or_default());
    Some(McpServer {
        name: name.to_string(),
        enabled,
        kind: McpKind::Local {
            command,
            environment: string_map(config.get("env")),
            cwd: config.get("cwd").and_then(Json::as_str).map(str::to_string),
        },
        domains,
        description,
        exposure,
        tool_exposure,
        timeout,
    })
}

/// Whether an entry turns a server on. `enabled` wins over the Claude Code
/// `disabled` spelling; an entry that names neither is on.
pub fn mcp_enabled(config: &Json) -> bool {
    config
        .get("enabled")
        .and_then(Json::as_bool)
        .unwrap_or_else(|| {
            !config
                .get("disabled")
                .and_then(Json::as_bool)
                .unwrap_or(false)
        })
}

/// `toolExposure`, or its snake_case spelling.
pub fn parse_tool_exposure(config: &Json) -> BTreeMap<String, McpExposure> {
    config
        .get("toolExposure")
        .or_else(|| config.get("tool_exposure"))
        .and_then(Json::as_object)
        .map(|entries| {
            entries
                .iter()
                .filter(|(tool, _)| !tool.trim().is_empty())
                .filter_map(|(tool, exposure)| {
                    let exposure = exposure.as_str().and_then(McpExposure::parse)?;
                    Some((tool.clone(), exposure))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// A project entry with no transport of its own. Pi reads one as a change to
/// the user-level server of that name, so a project can turn a shared server
/// off — or narrow what it exposes — without copying its credentials.
pub fn is_mcp_override(config: &Json) -> bool {
    if config.get("command").is_some()
        || config.get("url").is_some()
        || config.get("type").is_some()
    {
        return false;
    }
    [
        "enabled",
        "disabled",
        "exposure",
        "toolExposure",
        "tool_exposure",
    ]
    .iter()
    .any(|key| config.get(*key).is_some())
}

/// The base entry with the override's fields applied. Anything the override
/// does not name is kept, including the command, URL, headers and OAuth.
pub fn merge_mcp_override(base: &Json, over: &Json) -> Json {
    let mut merged = base.as_object().cloned().unwrap_or_default();
    for key in [
        "enabled",
        "disabled",
        "exposure",
        "toolExposure",
        "tool_exposure",
    ] {
        if let Some(value) = over.get(key) {
            merged.insert(key.to_string(), value.clone());
        }
    }
    Json::Object(merged)
}

/// Whether a tool name matches a `toolExposure` pattern, where `*` stands for
/// any run of characters and every other character is literal.
pub fn tool_pattern_matches(pattern: &str, name: &str) -> bool {
    let pattern: Vec<char> = pattern.chars().collect();
    let name: Vec<char> = name.chars().collect();
    let (mut p, mut n) = (0, 0);
    let mut star = None;
    let mut mark = 0;
    while n < name.len() {
        if p < pattern.len() && pattern[p] != '*' && pattern[p] == name[n] {
            p += 1;
            n += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star = Some(p);
            mark = n;
            p += 1;
        } else if let Some(index) = star {
            p = index + 1;
            mark += 1;
            n = mark;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }
    p == pattern.len()
}

/// Lowercases a domain and strips any scheme/path so only the host (or a
/// `*.`-prefixed wildcard) remains.
fn normalize_domain(domain: &str) -> String {
    let mut host = domain.trim().to_ascii_lowercase();
    if let Some(rest) = host.strip_prefix("http://") {
        host = rest.to_string();
    } else if let Some(rest) = host.strip_prefix("https://") {
        host = rest.to_string();
    }
    let host = host
        .split(['/', ':', '?', '#'])
        .next()
        .unwrap_or("")
        .to_string();
    host
}

/// Well-known services: the names a user may type for a service, and the routing
/// domains that identify it. A server is recognised by any of its names, so a
/// server named `atlassian` also answers to `confluence` and `jira`.
const SERVICES: &[(&[&str], &[&str])] = &[
    (
        &["atlassian", "confluence", "jira"],
        &[
            "atlassian.net",
            "*.atlassian.net",
            "jira.com",
            "*.jira.com",
            "atlassian.com",
            "*.atlassian.com",
        ],
    ),
    (
        &["newrelic", "newrelicone", "nr"],
        &[
            "newrelic.com",
            "*.newrelic.com",
            "one.newrelic.com",
            "nr-assets.net",
            "*.nr-assets.net",
        ],
    ),
    (&["context7"], &["context7.com", "*.context7.com"]),
    (
        &["contentful"],
        &[
            "contentful.com",
            "*.contentful.com",
            "ctfassets.net",
            "*.ctfassets.net",
        ],
    ),
    (&["figma"], &["figma.com", "*.figma.com"]),
    (
        &["github"],
        &[
            "github.com",
            "*.github.com",
            "githubusercontent.com",
            "*.githubusercontent.com",
        ],
    ),
    (&["gitlab"], &["gitlab.com", "*.gitlab.com"]),
    (&["notion"], &["notion.so", "*.notion.so"]),
    (&["linear"], &["linear.app", "*.linear.app"]),
    (&["sentry"], &["sentry.io", "*.sentry.io"]),
];

/// The service a configured server name belongs to, matched with the same
/// normalization used for its routing domains.
fn service_entry(name: &str) -> Option<(&'static [&'static str], &'static [&'static str])> {
    let key = name
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    SERVICES
        .iter()
        .find(|(aliases, _)| aliases.contains(&key.as_str()))
        .copied()
}

/// Well-known routing domains for popular MCP servers. Users can override these
/// with the `domains` key in their server config; this map only fills the gap so
/// pasted URLs (Confluence pages, tickets, ...) route without setup.
pub fn default_domains(name: &str) -> Vec<String> {
    service_entry(name)
        .map(|(_, domains)| domains.iter().map(|domain| (*domain).to_string()).collect())
        .unwrap_or_default()
}

/// Every name a user may type for the service a configured server belongs to.
pub fn service_aliases(name: &str) -> Vec<String> {
    service_entry(name)
        .map(|(aliases, _)| aliases.iter().map(|alias| (*alias).to_string()).collect())
        .unwrap_or_default()
}

/// The well-known services a URL or command line points at: `mcp.atlassian.com`
/// is `atlassian`, `confluence` and `jira`, while `npx -y no-such-service`
/// names none. A server configured under a name of its own is still recognised
/// by the service its endpoint belongs to.
pub fn services_in_endpoint(text: &str) -> Vec<String> {
    let text = text.to_ascii_lowercase();
    let mut services: Vec<String> = Vec::new();
    for (aliases, domains) in SERVICES {
        let known = domains.iter().any(|domain| {
            let stem = domain.trim_start_matches("*.").trim_start_matches('.');
            !stem.is_empty() && text.contains(stem)
        });
        if !known {
            continue;
        }
        for alias in aliases.iter() {
            let alias = (*alias).to_string();
            if !services.contains(&alias) {
                services.push(alias);
            }
        }
    }
    services
}

pub(crate) fn parse_oauth(value: Option<&Json>) -> Option<McpOAuth> {
    let object = value?.as_object()?;
    let callback_port = object
        .get("callbackPort")
        .or_else(|| object.get("callback_port"))
        .and_then(Json::as_u64)
        .and_then(|port| u16::try_from(port).ok());
    let scopes = json_string_list(object.get("scopes")).unwrap_or_else(|| {
        object
            .get("scope")
            .and_then(Json::as_str)
            .map(|scope| {
                scope
                    .split([',', ' '])
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    });
    Some(McpOAuth {
        client_id: object
            .get("clientId")
            .or_else(|| object.get("client_id"))
            .and_then(Json::as_str)
            .map(str::to_string),
        client_secret: object
            .get("clientSecret")
            .or_else(|| object.get("client_secret"))
            .and_then(Json::as_str)
            .map(str::to_string),
        callback_port,
        scopes,
        redirect_uri: object
            .get("redirectUri")
            .or_else(|| object.get("redirect_uri"))
            .and_then(Json::as_str)
            .map(str::to_string),
        scope_param: object
            .get("scopeParam")
            .or_else(|| object.get("scope_param"))
            .and_then(Json::as_str)
            .map(str::to_string),
    })
}

// ---------------------------------------------------------------------------
// Markdown frontmatter loaders
// ---------------------------------------------------------------------------

fn agent_from_markdown(path: &Path) -> Option<AgentDef> {
    let raw = read(path)?;
    let front = frontmatter::parse(&raw);
    Some(AgentDef {
        name: front.get_str("name").unwrap_or_else(|| file_stem(path)),
        description: front.get_str("description"),
        mode: parse_mode(front.get_str("mode").as_deref()),
        tools: parse_agent_tools(front.get("tools")),
        permission: front
            .get("permission")
            .and_then(|value| serde_json::to_value(value).ok()),
        prompt: front.body,
    })
}

fn parse_agent_tools(value: Option<&serde_yaml::Value>) -> Option<Vec<String>> {
    let value = value?;
    let tools = match value {
        serde_yaml::Value::String(list) => list
            .split(',')
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .collect(),
        serde_yaml::Value::Sequence(items) => items
            .iter()
            .filter_map(serde_yaml::Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_string)
            .collect(),
        _ => return None,
    };
    Some(tools)
}

fn command_from_markdown(path: &Path) -> Option<CommandDef> {
    let raw = read(path)?;
    let front = frontmatter::parse(&raw);
    let agent = front.get_str("agent");
    let subtask = front.get_bool("subtask").unwrap_or(false);
    Some(CommandDef {
        name: file_stem(path),
        description: front.get_str("description"),
        template: front.body,
        agent,
        subtask,
    })
}

fn prompt_template_from_markdown(path: &Path) -> Option<PromptTemplate> {
    let raw = read(path)?;
    let front = frontmatter::parse(&raw);
    // `description` is optional; fall back to the first non-empty body line.
    let description = front.get_str("description").or_else(|| {
        front
            .body
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .map(str::to_string)
    });
    Some(PromptTemplate {
        name: file_stem(path),
        description,
        argument_hint: front.get_str("argument-hint"),
        body: front.body,
    })
}

/// Expands a prompt template body Pi-style: `$1`, `$2`, … positional args,
/// `$@`/`$ARGUMENTS`, `${N:-default}`, and `${@:N}`/`${@:N:L}` slices.
pub fn expand_prompt_template(body: &str, arguments: &str) -> String {
    let args: Vec<&str> = arguments.split_whitespace().collect();
    let joined = args.join(" ");
    let mut out = String::with_capacity(body.len());
    let chars: Vec<char> = body.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '$' && i + 1 < chars.len() {
            let next = chars[i + 1];
            let (value, consumed) = if next == '{' {
                expand_braced(&chars[i..], &args, &joined)
            } else if next == '@' {
                (joined.clone(), 2)
            } else if chars[i + 1..].starts_with(&['A', 'R', 'G', 'U', 'M', 'E', 'N', 'T', 'S']) {
                (joined.clone(), 1 + "ARGUMENTS".len())
            } else if next.is_ascii_digit() {
                let mut end = i + 1;
                while end < chars.len() && chars[end].is_ascii_digit() {
                    end += 1;
                }
                let index: usize = chars[i + 1..end]
                    .iter()
                    .collect::<String>()
                    .parse()
                    .unwrap_or(0);
                (
                    index
                        .checked_sub(1)
                        .and_then(|i| args.get(i))
                        .map(|s| s.to_string())
                        .unwrap_or_default(),
                    end - i,
                )
            } else {
                (String::from("$"), 1)
            };
            out.push_str(&value);
            i += consumed;
            continue;
        }
        out.push(ch);
        i += 1;
    }
    out
}

/// Handles a `${...}` expression starting at `chars[0] == '$'`. Returns the
/// replacement and how many characters were consumed.
fn expand_braced(chars: &[char], args: &[&str], joined: &str) -> (String, usize) {
    let Some(close) = chars.iter().position(|c| *c == '}') else {
        return (String::from("$"), 1);
    };
    let inner: String = chars[2..close].iter().collect();
    let consumed = close + 1;
    let (expr, default) = match inner.split_once(":-") {
        Some((expr, default)) => (expr.trim(), Some(default)),
        None => (inner.trim(), None),
    };
    let value = if expr == "@" || expr.eq_ignore_ascii_case("ARGUMENTS") {
        Some(joined.to_string())
    } else if let Some(slice) = expr.strip_prefix('@') {
        // `${@:N}` or `${@:N:L}` — `slice` starts with `:`.
        let slice = slice.trim_start_matches(':');
        let parts: Vec<&str> = slice.split(':').collect();
        let start = parts
            .first()
            .and_then(|s| s.trim().parse::<usize>().ok())
            .unwrap_or(1);
        let count = parts.get(1).and_then(|s| s.trim().parse::<usize>().ok());
        let selected: Vec<&str> = args
            .iter()
            .skip(start.saturating_sub(1))
            .take(count.unwrap_or(usize::MAX))
            .copied()
            .collect();
        Some(selected.join(" "))
    } else if let Ok(index) = expr.parse::<usize>() {
        index
            .checked_sub(1)
            .and_then(|i| args.get(i))
            .map(|s| s.to_string())
    } else {
        None
    };
    let value = value.filter(|v| !v.is_empty());
    match (value, default) {
        (Some(value), _) => (value, consumed),
        (None, Some(default)) => (default.to_string(), consumed),
        (None, None) => (String::new(), consumed),
    }
}

fn push_skill(ecosystem: &mut Ecosystem, path: &Path) -> bool {
    let Some(raw) = read(path) else { return false };
    let front = frontmatter::parse(&raw);
    let name = front
        .get_str("name")
        .unwrap_or_else(|| file_stem(path.parent().unwrap_or(path)));
    ecosystem.skills.retain(|skill| skill.name != name);
    ecosystem.skills.push(Skill {
        name,
        description: front.get_str("description"),
        content: format!(
            "Skill source: {}\nResolve relative scripts and resources from: {}\n\n{}",
            path.display(),
            path.parent().unwrap_or(path).display(),
            front.body
        ),
    });
    true
}

fn push_memory(ecosystem: &mut Ecosystem, path: &Path) {
    if let Some(content) = read(path) {
        ecosystem.memory.push(Rule {
            name: file_stem(path),
            content,
        });
    }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn upsert_agent(ecosystem: &mut Ecosystem, agent: AgentDef) {
    ecosystem
        .agents
        .retain(|existing| existing.name != agent.name);
    ecosystem.agents.push(agent);
}

fn upsert_command(ecosystem: &mut Ecosystem, command: CommandDef) {
    ecosystem
        .commands
        .retain(|existing| existing.name != command.name);
    ecosystem.commands.push(command);
}

fn upsert_prompt_template(ecosystem: &mut Ecosystem, template: PromptTemplate) {
    ecosystem
        .prompt_templates
        .retain(|existing| existing.name != template.name);
    ecosystem.prompt_templates.push(template);
}

/// A plugin's server never replaces one the user configured under the same
/// name; the user's URL and credentials win.
fn add_plugin_mcp(ecosystem: &mut Ecosystem, server: McpServer) -> usize {
    if ecosystem
        .mcp
        .iter()
        .any(|existing| existing.name == server.name)
    {
        return 0;
    }
    ecosystem.mcp.push(server);
    1
}

fn load_plugin_mcp_file(ecosystem: &mut Ecosystem, path: &Path) -> usize {
    let mut scratch = Ecosystem::default();
    load_mcp(&mut scratch, path, false);
    scratch
        .mcp
        .into_iter()
        .map(|server| add_plugin_mcp(ecosystem, server))
        .sum()
}

fn upsert_mcp(ecosystem: &mut Ecosystem, server: McpServer) {
    ecosystem
        .mcp
        .retain(|existing| existing.name != server.name);
    ecosystem.mcp.push(server);
}

fn scan_skills(ecosystem: &mut Ecosystem, dir: &Path) -> usize {
    let mut loaded = 0;
    if push_skill(ecosystem, &dir.join("SKILL.md")) {
        loaded += 1;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return loaded;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() && push_skill(ecosystem, &path.join("SKILL.md")) {
            loaded += 1;
        }
    }
    loaded
}

fn markdown_files(dir: &Path) -> Vec<PathBuf> {
    files_with_extension(dir, &["md"])
}

fn files_with_extension(dir: &Path, extensions: &[&str]) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| extensions.contains(&ext))
                .unwrap_or(false)
        })
        .collect();
    files.sort();
    files
}

fn parse_mode(value: Option<&str>) -> AgentMode {
    match value {
        Some("primary") => AgentMode::Primary,
        Some("all") => AgentMode::All,
        _ => AgentMode::Subagent,
    }
}

fn json_string_list(value: Option<&Json>) -> Option<Vec<String>> {
    match value? {
        Json::Array(items) => Some(
            items
                .iter()
                .filter_map(Json::as_str)
                .map(str::to_string)
                .collect(),
        ),
        Json::String(text) => Some(
            text.split_whitespace()
                .map(str::to_string)
                .filter(|part| !part.is_empty())
                .collect(),
        ),
        _ => None,
    }
}

fn string_map(value: Option<&Json>) -> BTreeMap<String, String> {
    value
        .and_then(Json::as_object)
        .map(|object| {
            object
                .iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|value| (key.clone(), value.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn read(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

fn read_json(path: &Path) -> Option<Json> {
    let raw = read(path)?;
    serde_json::from_str(&raw).ok()
}

fn file_stem(path: &Path) -> String {
    path.file_stem()
        .map(|stem| stem.to_string_lossy().to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("oxide_eco_{tag}_{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn normalizes_and_defaults_domains() {
        assert_eq!(
            normalize_domain("https://Acme.Atlassian.Net/wiki"),
            "acme.atlassian.net"
        );
        assert_eq!(normalize_domain("*.Example.com"), "*.example.com");
        assert!(default_domains("atlassian").contains(&"*.atlassian.net".to_string()));
        assert!(default_domains("unknown-service").is_empty());
    }

    #[test]
    fn reads_the_service_a_configured_endpoint_belongs_to() {
        assert!(
            services_in_endpoint("https://mcp.atlassian.com/v1/mcp").contains(&"confluence".into())
        );
        assert!(
            services_in_endpoint("mcp-remote https://api.linear.app/mcp")
                .contains(&"linear".into())
        );
        assert!(services_in_endpoint("npx -y no-such-service").is_empty());
        assert!(services_in_endpoint("https://example.com/mcp").is_empty());

        let server = mcp_from_claude(
            "company-tools",
            &serde_json::from_str(r#"{"url":"https://mcp.atlassian.com/v1/mcp"}"#).unwrap(),
        )
        .unwrap();
        // The name belongs to no service, but the endpoint does -- so the URLs of
        // that service route to this server and its aliases load it.
        assert!(server.domains().contains(&"*.atlassian.net".to_string()));
        let mut names = server.service_names();
        names.sort();
        assert_eq!(
            names,
            vec!["atlassian", "company-tools", "confluence", "jira"]
        );
    }

    #[test]
    fn parses_explicit_mcp_domains() {
        let json: Json = serde_json::from_str(
            r#"{"url":"https://mcp.example.com","domains":["docs.example.com","*.example.com"]}"#,
        )
        .unwrap();
        let server = mcp_from_claude("docs", &json).unwrap();
        assert_eq!(server.domains, vec!["docs.example.com", "*.example.com"]);
        assert_eq!(server.domains(), vec!["docs.example.com", "*.example.com"]);
    }

    #[test]
    fn loads_claude_layout() {
        let dir = temp_dir("claude");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join(".claude/agents")).unwrap();
        std::fs::create_dir_all(dir.join(".claude/commands")).unwrap();
        std::fs::create_dir_all(dir.join(".claude/skills/audit")).unwrap();

        std::fs::write(
            dir.join(".claude/agents/planner.md"),
            "---\nname: planner\ndescription: plans work\n---\nPlan the work.",
        )
        .unwrap();
        std::fs::write(
            dir.join(".claude/commands/build.md"),
            "---\ndescription: build it\n---\nRun cargo build $ARGUMENTS",
        )
        .unwrap();
        std::fs::write(
            dir.join(".claude/skills/audit/SKILL.md"),
            "---\nname: audit\ndescription: audits deps\n---\nAudit the deps.",
        )
        .unwrap();
        std::fs::write(dir.join("CLAUDE.md"), "Project memory.").unwrap();
        std::fs::write(
            dir.join(".mcp.json"),
            r#"{"mcpServers":{
                "fs":{"command":"npx","args":["-y","server-fs"]},
                "remote":{"url":"https://example.com/mcp"}
            }}"#,
        )
        .unwrap();

        let ecosystem = load(&dir);

        assert!(ecosystem.agent("planner").is_some());
        assert!(ecosystem.command("build").is_some());
        assert!(ecosystem.skills.iter().any(|skill| skill.name == "audit"));
        assert!(ecosystem.mcp.iter().any(|server| server.name == "fs"));
        assert!(ecosystem.mcp.iter().any(|server| server.name == "remote"));
        assert!(!ecosystem.memory.is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_plugin_server_does_not_replace_a_user_server_of_the_same_name() {
        let mut ecosystem = Ecosystem::default();
        let user = mcp_from_claude(
            "atlassian",
            &serde_json::json!({"url": "https://x.test/v2/mcp"}),
        )
        .unwrap();
        let plugin = mcp_from_claude(
            "atlassian",
            &serde_json::json!({"url": "https://x.test/v1/mcp"}),
        )
        .unwrap();
        upsert_mcp(&mut ecosystem, user);
        assert_eq!(add_plugin_mcp(&mut ecosystem, plugin), 0);
        assert_eq!(ecosystem.mcp.len(), 1);
        assert!(
            matches!(&ecosystem.mcp[0].kind, McpKind::Remote { url, .. } if url.ends_with("/v2/mcp"))
        );
    }

    #[test]
    fn plugin_ships_mcp_servers_via_mcp_json() {
        let dir = temp_dir("plugin_mcp");
        std::fs::create_dir_all(dir.join(".claude-plugin")).unwrap();
        // A plugin `.mcp.json` lists servers at the root instead of wrapping
        // them in `mcpServers`, unlike a project `.mcp.json`.
        std::fs::write(
            dir.join(".mcp.json"),
            r#"{"doc-mcp":{"url":"https://doc-mcp.example.com/mcp","type":"http"}}"#,
        )
        .unwrap();
        let manifest = crate::plugin_registry::PluginManifest {
            mcp_servers: Some(serde_json::json!({
                "manifest-server": { "command": "npx", "args": ["-y", "server-fs"] }
            })),
            ..Default::default()
        };

        let mut ecosystem = Ecosystem::default();
        load_plugin_dir(&mut ecosystem, "doc-mcp", &dir, &manifest);

        let server = ecosystem.mcp.iter().find(|s| s.name == "doc-mcp").unwrap();
        match &server.kind {
            McpKind::Remote { url, .. } => assert_eq!(url, "https://doc-mcp.example.com/mcp"),
            other => panic!("expected a remote server, got {other:?}"),
        }
        assert!(ecosystem.mcp.iter().any(|s| s.name == "manifest-server"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn loads_oxide_layout_and_overrides_claude() {
        let dir = temp_dir("oxide");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join(".oxide/agents")).unwrap();
        std::fs::create_dir_all(dir.join(".oxide/commands")).unwrap();
        std::fs::create_dir_all(dir.join(".oxide/skills/audit")).unwrap();
        std::fs::create_dir_all(dir.join(".claude/agents")).unwrap();

        std::fs::write(dir.join("AGENTS.md"), "Project rules.").unwrap();
        std::fs::write(
            dir.join(".oxide/agents/planner.md"),
            "---\nname: planner\ndescription: oxide planner\ntools: read, grep, find, ls\n---\nPlan.",
        )
        .unwrap();
        std::fs::write(
            dir.join(".oxide/commands/build.md"),
            "---\ndescription: build it\n---\nRun cargo build $ARGUMENTS",
        )
        .unwrap();
        std::fs::write(
            dir.join(".oxide/skills/audit/SKILL.md"),
            "---\nname: audit\ndescription: audits deps\n---\nAudit.",
        )
        .unwrap();
        std::fs::write(
            dir.join(".claude/agents/planner.md"),
            "---\nname: planner\ndescription: claude planner\n---\nPlan.",
        )
        .unwrap();

        let ecosystem = load(&dir);

        assert_eq!(
            ecosystem.agent("planner").unwrap().description.as_deref(),
            Some("oxide planner")
        );
        assert_eq!(
            ecosystem.agent("planner").unwrap().tools,
            Some(vec![
                "read".into(),
                "grep".into(),
                "find".into(),
                "ls".into()
            ])
        );
        assert!(ecosystem.command("build").is_some());
        assert!(ecosystem.skills.iter().any(|skill| skill.name == "audit"));
        assert!(ecosystem
            .context_files
            .iter()
            .any(|path| path == &dir.join("AGENTS.md")));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn override_file_replaces_context_in_its_directory() {
        let dir = temp_dir("ctx_override");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("AGENTS.md"), "root rules").unwrap();
        std::fs::write(dir.join("sub/AGENTS.md"), "sub rules").unwrap();
        std::fs::write(dir.join("sub/AGENTS.override.md"), "override rules").unwrap();

        let ecosystem = load(&dir.join("sub"));

        let joined: String = ecosystem
            .memory
            .iter()
            .map(|entry| entry.content.clone())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(joined.contains("root rules"));
        assert!(!joined.contains("sub rules"));
        assert!(joined.contains("override rules"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn system_and_append_prompt_files_load() {
        let dir = temp_dir("sysprompt");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join(".oxide")).unwrap();
        std::fs::write(dir.join(".oxide/SYSTEM.md"), "replacement prompt").unwrap();
        std::fs::write(dir.join(".oxide/APPEND_SYSTEM.md"), "extra guidance").unwrap();

        let ecosystem = load(&dir);

        assert_eq!(
            ecosystem.system_prompt.as_deref(),
            Some("replacement prompt")
        );
        assert_eq!(ecosystem.append_system_prompt, vec!["extra guidance"]);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn loads_oxide_mcp_servers_and_overrides_mcp_json() {
        let dir = temp_dir("oxide_mcp");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join(".oxide")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(
            dir.join(".mcp.json"),
            r#"{"mcpServers":{"shared":{"url":"https://example.com/mcp"},"claude":{"command":"npx"},"scoped":{"command":"uv","cwd":"tools"}}}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join(".oxide/mcp.json"),
            r#"{"mcpServers":{"shared":{"command":"npx","args":["-y","server-fs"]}}}"#,
        )
        .unwrap();

        let ecosystem = load(&dir.join("src"));

        let shared = ecosystem.mcp.iter().find(|s| s.name == "shared").unwrap();
        assert!(matches!(shared.kind, McpKind::Local { .. }));
        for (name, directory) in [
            ("shared", dir.clone()),
            ("claude", dir.clone()),
            ("scoped", dir.join("tools")),
        ] {
            let server = ecosystem
                .mcp
                .iter()
                .find(|server| server.name == name)
                .unwrap();
            let McpKind::Local { cwd, .. } = &server.kind else {
                panic!("expected a local server")
            };
            assert_eq!(cwd.as_deref(), directory.to_str());
        }
        assert!(ecosystem.mcp.iter().any(|s| s.name == "claude"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn project_overrides_global_name() {
        let mut ecosystem = Ecosystem::default();
        upsert_agent(
            &mut ecosystem,
            AgentDef {
                name: "x".into(),
                description: Some("global".into()),
                mode: AgentMode::Subagent,
                tools: None,
                permission: None,
                prompt: String::new(),
            },
        );
        upsert_agent(
            &mut ecosystem,
            AgentDef {
                name: "x".into(),
                description: Some("project".into()),
                mode: AgentMode::Subagent,
                tools: None,
                permission: None,
                prompt: String::new(),
            },
        );
        assert_eq!(ecosystem.agents.len(), 1);
        assert_eq!(
            ecosystem.agent("x").unwrap().description.as_deref(),
            Some("project")
        );
    }

    #[test]
    fn expands_command_arguments() {
        let command = CommandDef {
            name: "greet".into(),
            description: None,
            template: "Hello $1 from $ARGUMENTS".into(),
            agent: None,
            subtask: false,
        };
        assert_eq!(command.expand("world"), "Hello world from world");
    }

    #[test]
    fn resolves_command_agent_and_subtask() {
        let dir = temp_dir("command_meta");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join(".oxide/commands")).unwrap();
        std::fs::write(
            dir.join(".oxide/commands/review.md"),
            "---\ndescription: review\nagent: rust-reviewer\nsubtask: true\n---\nReview $ARGUMENTS",
        )
        .unwrap();

        let ecosystem = load(&dir);
        let resolved = ecosystem.resolve_command("/review the diff").unwrap();
        assert_eq!(resolved.prompt, "Review the diff");
        assert_eq!(resolved.agent.as_deref(), Some("rust-reviewer"));
        assert!(resolved.subtask);
        assert!(ecosystem.resolve_command("plain text").is_none());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn prompt_template_expansion_matches_pi() {
        assert_eq!(expand_prompt_template("Hi $1", "world"), "Hi world");
        assert_eq!(expand_prompt_template("$@", "a b c"), "a b c");
        assert_eq!(expand_prompt_template("$ARGUMENTS", "a b"), "a b");
        assert_eq!(expand_prompt_template("${1:-7} bullets", ""), "7 bullets");
        assert_eq!(expand_prompt_template("${1:-7} bullets", "3"), "3 bullets");
        assert_eq!(expand_prompt_template("${@:-none}", ""), "none");
        assert_eq!(expand_prompt_template("${@:2}", "a b c"), "b c");
        assert_eq!(expand_prompt_template("${@:2:1}", "a b c"), "b");
        assert_eq!(expand_prompt_template("${@:2:3}", "a b c d e"), "b c d");
        assert_eq!(expand_prompt_template("${@:2:3}", "a"), "");
        assert_eq!(expand_prompt_template("cost is $5", "a"), "cost is ");
        assert_eq!(expand_prompt_template("literal ${x}", "a"), "literal ");
    }

    #[test]
    fn loads_prompt_templates_from_prompts_dir() {
        let dir = temp_dir("prompts");
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join(".oxide/prompts")).unwrap();
        std::fs::write(
            dir.join(".oxide/prompts/review.md"),
            "---\ndescription: review staged changes\nargument-hint: <focus>\n---\nReview $1 focus: ${2:-all}",
        )
        .unwrap();

        let ecosystem = load(&dir);
        let template = ecosystem.prompt_template("review").unwrap();
        assert_eq!(
            template.description.as_deref(),
            Some("review staged changes")
        );
        assert_eq!(template.argument_hint.as_deref(), Some("<focus>"));

        // Prompt templates resolve through the same path as commands.
        let resolved = ecosystem.resolve_command("/review security").unwrap();
        assert_eq!(resolved.prompt, "Review security focus: all");
        assert!(resolved.agent.is_none());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn configured_skill_replaces_bundled_skill() {
        let dir = temp_dir("skill_override");
        let path = dir.join("SKILL.md");
        std::fs::write(&path, "---\nname: pdf\n---\nCustom PDF workflow").unwrap();
        let mut ecosystem = Ecosystem::default();
        bundled::load(&mut ecosystem);
        assert!(ecosystem.skill("pdf").is_some());
        let count = ecosystem.skills.len();
        assert!(push_skill(&mut ecosystem, &path));
        assert_eq!(ecosystem.skills.len(), count);
        let prompt = ecosystem.resolve_command("/pdf").unwrap().prompt;
        assert!(prompt.contains("Custom PDF workflow"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn discovered_skills_keep_their_source_and_resource_directory() {
        let dir = temp_dir("skill_source");
        let source = dir.join("audit/SKILL.md");
        std::fs::create_dir_all(source.parent().unwrap()).unwrap();
        std::fs::write(&source, "---\nname: audit\n---\nRun scripts/audit.py").unwrap();
        let mut ecosystem = Ecosystem::default();
        assert!(push_skill(&mut ecosystem, &source));
        let prompt = ecosystem
            .resolve_command("/audit inspect the first entity")
            .unwrap()
            .prompt;
        assert!(prompt.contains(&format!("Skill source: {}", source.display())));
        assert!(prompt.contains(&format!(
            "Resolve relative scripts and resources from: {}",
            source.parent().unwrap().display()
        )));
        assert!(prompt.ends_with("User: inspect the first entity"));
        assert!(prompt.contains("confirmation gates"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn skill_commands_load_skill_content_with_arguments() {
        let mut ecosystem = Ecosystem::default();
        ecosystem.skills.push(Skill {
            name: "audit".into(),
            description: Some("audits deps".into()),
            content: "Audit the deps.".into(),
        });

        // `/name` is the spelling a client's `/` menu lists a skill under, and
        // `/skill:<name>` is the terminal's: both load the same skill.
        for spelling in ["/audit the lockfile", "/skill:audit the lockfile"] {
            let resolved = ecosystem.resolve_command(spelling).unwrap();
            assert!(resolved.prompt.contains("Execute the `audit` skill"));
            assert!(resolved
                .prompt
                .contains("<skill_instructions>\nAudit the deps.\n</skill_instructions>"));
            assert!(resolved.prompt.ends_with("User: the lockfile"));
            assert!(resolved.agent.is_none());
            assert!(!resolved.subtask);
        }
        assert!(ecosystem
            .resolve_command("/audit")
            .unwrap()
            .prompt
            .contains("Audit the deps."));
        assert!(ecosystem.resolve_command("/skill:missing").is_none());
        assert!(ecosystem.resolve_command("/missing").is_none());
    }

    #[test]
    fn a_command_of_the_same_name_wins_over_a_skill() {
        let mut ecosystem = Ecosystem::default();
        ecosystem.skills.push(Skill {
            name: "audit".into(),
            description: None,
            content: "Audit the deps.".into(),
        });
        ecosystem.commands.push(CommandDef {
            name: "audit".into(),
            description: None,
            template: "Audit with the project's own command.".into(),
            agent: None,
            subtask: false,
        });

        // The catalog drops the skill for a name a command claims, so `/audit`
        // has to run the command rather than load the skill the menu would
        // then be hiding.
        assert_eq!(
            ecosystem.resolve_command("/audit").unwrap().prompt,
            "Audit with the project's own command."
        );
        // The prefixed spelling still reaches the skill itself.
        assert!(ecosystem
            .resolve_command("/skill:audit")
            .unwrap()
            .prompt
            .contains("Audit the deps."));

        // A prompt template of the name wins the same way.
        let mut templated = Ecosystem {
            skills: ecosystem.skills,
            ..Default::default()
        };
        templated.prompt_templates.push(PromptTemplate {
            name: "audit".into(),
            description: None,
            argument_hint: None,
            body: "Audit from the template.".into(),
        });
        assert_eq!(
            templated.resolve_command("/audit").unwrap().prompt,
            "Audit from the template."
        );
    }

    #[test]
    fn loads_plugin_package_resources() {
        let dir = temp_dir("plugin_pkg");
        let pkg = dir.join("pkg");
        std::fs::create_dir_all(pkg.join("commands")).unwrap();
        std::fs::create_dir_all(pkg.join("agents")).unwrap();
        std::fs::create_dir_all(pkg.join("skills/audit")).unwrap();
        std::fs::create_dir_all(pkg.join(".claude-plugin")).unwrap();
        std::fs::write(
            pkg.join("commands/build.md"),
            "---\ndescription: build it\n---\nRun cargo build",
        )
        .unwrap();
        std::fs::write(
            pkg.join("agents/planner.md"),
            "---\nname: planner\n---\nPlan.",
        )
        .unwrap();
        std::fs::write(
            pkg.join("skills/audit/SKILL.md"),
            "---\nname: audit\n---\nAudit.",
        )
        .unwrap();
        std::fs::write(
            pkg.join(".claude-plugin/plugin.json"),
            r#"{"name":"pkg","mcpServers":{"fs":{"command":"npx"}}}"#,
        )
        .unwrap();

        let manifest = crate::plugin_registry::plugin_manifest(&pkg).unwrap();
        let mut ecosystem = Ecosystem::default();
        let contribution = load_plugin_dir(&mut ecosystem, "pkg", &pkg, &manifest);

        assert_eq!(contribution.commands, 1);
        assert_eq!(contribution.agents, 1);
        assert_eq!(contribution.skills, 1);
        assert_eq!(contribution.mcp, 1);
        assert_eq!(contribution.hooks, 0);
        assert!(ecosystem.command("build").is_some());
        assert!(ecosystem.agent("planner").is_some());
        assert!(ecosystem.skills.iter().any(|skill| skill.name == "audit"));
        assert!(ecosystem.mcp.iter().any(|server| server.name == "fs"));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn records_what_each_plugin_brings_and_names_the_disabled_ones() {
        let dir = temp_dir("plugin_summary");
        let pkg = dir.join("pkg");
        std::fs::create_dir_all(pkg.join("commands")).unwrap();
        std::fs::create_dir_all(pkg.join("skills/audit")).unwrap();
        std::fs::create_dir_all(pkg.join(".claude-plugin")).unwrap();
        std::fs::write(
            pkg.join("commands/build.md"),
            "---\ndescription: build it\n---\nRun cargo build",
        )
        .unwrap();
        std::fs::write(
            pkg.join("skills/audit/SKILL.md"),
            "---\nname: audit\n---\nAudit.",
        )
        .unwrap();
        std::fs::write(
            pkg.join(".claude-plugin/plugin.json"),
            r#"{"name":"pkg","version":"1.0.0","description":"builds things","mcpServers":{"fs":{"command":"npx"}}}"#,
        )
        .unwrap();

        let manifest = crate::plugin_registry::plugin_manifest(&pkg).unwrap();
        let installed = |name: &str, enabled: bool| crate::plugin_registry::InstalledPluginInfo {
            name: name.to_string(),
            description: Some("builds things".to_string()),
            version: Some("1.0.0".to_string()),
            enabled,
        };
        let mut ecosystem = Ecosystem::default();
        load_plugins(
            &mut ecosystem,
            vec![crate::plugin_registry::EnabledPlugin {
                name: "pkg".to_string(),
                path: pkg.clone(),
                manifest,
            }],
            // The enabled plugin is also installed; it must not be listed twice.
            vec![installed("off-tool", false), installed("pkg", true)],
        );

        let names: Vec<&str> = ecosystem
            .plugins
            .iter()
            .map(|plugin| plugin.name.as_str())
            .collect();
        assert_eq!(names, vec!["off-tool", "pkg"]);
        let loaded = &ecosystem.plugins[1];
        assert!(loaded.enabled);
        assert_eq!(loaded.description.as_deref(), Some("builds things"));
        assert_eq!(loaded.capabilities(), "1 command, 1 skill, 1 MCP server");
        // A disabled plugin is named for the user's benefit but loads nothing.
        assert!(!ecosystem.plugins[0].enabled);
        assert_eq!(ecosystem.plugins[0].capabilities(), "");
        assert!(ecosystem.command("build").is_some());
        assert_eq!(
            ecosystem.summary(),
            "0 agents · 1 command · 1 skill · 1 MCP server · 0 hooks · 1 plugin"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn summary_pluralizes_counts() {
        let mut ecosystem = Ecosystem::default();
        assert_eq!(
            ecosystem.summary(),
            "0 agents · 0 commands · 0 skills · 0 MCP servers · 0 hooks · 0 plugins"
        );

        ecosystem.hooks.push(PathBuf::from("hook.ts"));
        ecosystem.plugins.push(PluginSummary {
            name: "demo".to_string(),
            enabled: true,
            ..Default::default()
        });
        assert_eq!(
            ecosystem.summary(),
            "0 agents · 0 commands · 0 skills · 0 MCP servers · 1 hook · 1 plugin"
        );

        // A disabled plugin is not loaded, so it is not counted as one.
        ecosystem.plugins.push(PluginSummary {
            name: "off".to_string(),
            enabled: false,
            ..Default::default()
        });
        assert_eq!(
            ecosystem.summary(),
            "0 agents · 0 commands · 0 skills · 0 MCP servers · 1 hook · 1 plugin"
        );
    }

    #[test]
    fn hook_files_skip_plugin_packages_and_state() {
        let dir = temp_dir("hook_files");
        std::fs::create_dir_all(dir.join("demo")).unwrap();
        std::fs::write(dir.join("hook.ts"), "export default 1").unwrap();
        std::fs::write(dir.join("extra.js"), "export default 1").unwrap();
        std::fs::write(dir.join("config.json"), "{}").unwrap();
        std::fs::write(dir.join("notes.md"), "not a hook").unwrap();

        assert_eq!(
            hook_files(&dir),
            vec![dir.join("extra.js"), dir.join("hook.ts")]
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_entry_reads_its_description_exposure_patterns_and_timeout() {
        let config = serde_json::json!({
            "url": "https://example.com/mcp",
            "description": "  Issues and pull requests  ",
            "exposure": "direct",
            "toolExposure": {
                "delete_*": "hidden",
                "read_issue": "deferred",
                "broken": "sometimes"
            },
            "timeout": 120
        });
        let server = mcp_from_claude("github", &config).unwrap();
        assert_eq!(
            server.description.as_deref(),
            Some("Issues and pull requests")
        );
        assert_eq!(server.exposure, McpExposure::Direct);
        assert_eq!(server.tool_exposure("read_issue"), McpExposure::Deferred);
        assert_eq!(server.tool_exposure("delete_repo"), McpExposure::Hidden);
        assert_eq!(server.tool_exposure("create_issue"), McpExposure::Direct);
        assert_eq!(server.timeout, Some(std::time::Duration::from_secs(120)));
        assert!(!server.tool_exposure.contains_key("broken"));
        assert!(server.declares_direct_tools());

        let plain = mcp_from_claude("files", &serde_json::json!({"command": "npx"})).unwrap();
        assert_eq!(plain.exposure, McpExposure::Deferred);
        assert_eq!(plain.description, None);
        assert_eq!(plain.timeout, None);
        assert!(!plain.declares_direct_tools());
    }

    #[test]
    fn codemode_reads_as_deferred_because_oxide_has_no_codemode_tool() {
        for spelling in ["codemode", "codemode-deferred", " Deferred ", "deferred"] {
            assert_eq!(
                McpExposure::parse(spelling),
                Some(McpExposure::Deferred),
                "{spelling}"
            );
        }
        assert_eq!(McpExposure::parse("direct"), Some(McpExposure::Direct));
        assert_eq!(McpExposure::parse("hidden"), Some(McpExposure::Hidden));
        assert_eq!(McpExposure::parse("later"), None);
    }

    #[test]
    fn tool_patterns_match_any_run_of_characters_literally() {
        assert!(tool_pattern_matches("read_*", "read_issue"));
        assert!(tool_pattern_matches("*_issue", "read_issue"));
        assert!(tool_pattern_matches("*", "anything"));
        assert!(tool_pattern_matches("read_*_body", "read_issue_body"));
        assert!(tool_pattern_matches("read_issue", "read_issue"));
        assert!(!tool_pattern_matches("read_*", "write_issue"));
        assert!(!tool_pattern_matches("read.issue", "read_issue"));
        assert!(!tool_pattern_matches("*_body", "read_body_extra"));
    }

    #[test]
    fn a_project_entry_without_a_transport_changes_the_user_level_server() {
        let dir = temp_dir("mcp_override");
        std::fs::create_dir_all(&dir).unwrap();
        let global = dir.join("global-mcp.json");
        std::fs::write(
            &global,
            r#"{"mcpServers":{"shared":{"command":"npx","args":["server"],"env":{"TOKEN":"secret"}}}}"#,
        )
        .unwrap();
        let project = dir.join("project-mcp.json");
        std::fs::write(
            &project,
            r#"{"mcpServers":{"shared":{"enabled":false,"exposure":"hidden"}}}"#,
        )
        .unwrap();

        let mut ecosystem = Ecosystem::default();
        assert_eq!(load_mcp(&mut ecosystem, &global, false), 1);
        assert_eq!(load_mcp(&mut ecosystem, &project, true), 0);
        let server = ecosystem
            .mcp
            .iter()
            .find(|server| server.name == "shared")
            .unwrap();
        assert!(!server.enabled);
        assert_eq!(server.exposure, McpExposure::Hidden);
        match &server.kind {
            McpKind::Local {
                command,
                environment,
                ..
            } => {
                assert_eq!(command, &["npx".to_string(), "server".to_string()]);
                assert_eq!(environment.get("TOKEN").map(String::as_str), Some("secret"));
            }
            other => panic!("the user-level transport is kept: {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_project_entry_with_its_own_transport_still_replaces_the_user_level_server() {
        let dir = temp_dir("mcp_replace");
        std::fs::create_dir_all(&dir).unwrap();
        let global = dir.join("global-mcp.json");
        std::fs::write(
            &global,
            r#"{"mcpServers":{"shared":{"command":"npx","args":["old"],"env":{"TOKEN":"secret"}}}}"#,
        )
        .unwrap();
        let project = dir.join("project-mcp.json");
        std::fs::write(
            &project,
            r#"{"mcpServers":{"shared":{"command":"uvx","exposure":"direct"}}}"#,
        )
        .unwrap();

        let mut ecosystem = Ecosystem::default();
        load_mcp(&mut ecosystem, &global, false);
        assert_eq!(load_mcp(&mut ecosystem, &project, true), 1);
        let server = ecosystem
            .mcp
            .iter()
            .find(|server| server.name == "shared")
            .unwrap();
        assert!(server.enabled);
        assert_eq!(server.exposure, McpExposure::Direct);
        match &server.kind {
            McpKind::Local {
                command,
                environment,
                ..
            } => {
                assert_eq!(command, &["uvx".to_string()]);
                assert!(environment.is_empty(), "the old entry is replaced");
            }
            other => panic!("the project transport wins: {other:?}"),
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_override_changes_only_the_fields_it_names() {
        let dir = temp_dir("mcp_override_fields");
        std::fs::create_dir_all(&dir).unwrap();
        let global = dir.join("global-mcp.json");
        std::fs::write(
            &global,
            r#"{"mcpServers":{"shared":{"command":"npx","enabled":false}}}"#,
        )
        .unwrap();
        let project = dir.join("project-mcp.json");
        std::fs::write(
            &project,
            r#"{"mcpServers":{"shared":{"exposure":"direct"}}}"#,
        )
        .unwrap();

        let mut ecosystem = Ecosystem::default();
        load_mcp(&mut ecosystem, &global, false);
        load_mcp(&mut ecosystem, &project, true);
        let server = ecosystem
            .mcp
            .iter()
            .find(|server| server.name == "shared")
            .unwrap();
        assert!(!server.enabled, "the user-level switch is kept");
        assert_eq!(server.exposure, McpExposure::Direct);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn an_override_with_nothing_to_override_is_ignored() {
        let dir = temp_dir("mcp_override_orphan");
        std::fs::create_dir_all(&dir).unwrap();
        let project = dir.join("project-mcp.json");
        std::fs::write(&project, r#"{"mcpServers":{"ghost":{"enabled":false}}}"#).unwrap();

        let mut ecosystem = Ecosystem::default();
        assert_eq!(load_mcp(&mut ecosystem, &project, true), 0);
        assert!(ecosystem.mcp.is_empty());

        // A global file has no base above it, so the same entry is not read as
        // an override there either.
        load_mcp(&mut ecosystem, &project, false);
        assert!(ecosystem.mcp.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }
}

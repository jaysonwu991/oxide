//! Multi-project state for the desktop app.
//!
//! The desktop shows every project the user has touched — both folders they
//! explicitly added and projects discovered from the shared session store — and
//! lists each project's sessions. It reuses the CLI's on-disk configuration
//! (`config.json`, `auth.json`, `settings.json`) and session tree, so the two
//! front-ends see the same data.

use anyhow::{Context, Result};
use oxide_core::config::Config;
use oxide_core::session::{SessionLog, SessionSummary};
use oxide_core::trust::TrustStore;
use oxide_core::worktree::Worktrees;
use serde::{Deserialize, Serialize};
use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// A folder the user added to the desktop, persisted across launches.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Project {
    /// Stable identity: the canonical project path.
    pub id: String,
    pub path: PathBuf,
    pub name: String,
    #[serde(default)]
    pub added_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_opened_at: Option<u64>,
}

/// A project as rendered in the sidebar: registered folders plus folders
/// discovered from sessions, annotated with activity.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectView {
    /// Stable identity for the row: the canonical path for a registered folder,
    /// the session `cwd` for a discovered one. The UI needs it to remove a
    /// project and to select the one that was just added.
    pub id: String,
    pub path: String,
    /// The same path shortened against this machine's actual home directory.
    pub display_path: String,
    pub name: String,
    /// Whether the folder was explicitly added (vs. only seen in a session).
    pub registered: bool,
    pub exists: bool,
    pub session_count: usize,
    pub last_session_at: u64,
    pub last_opened_at: Option<u64>,
    /// Pinned folders stay ahead of the ordinary project order.
    pub pinned: bool,
}

/// A stored thread annotated with the shared pin/archive preferences.
#[derive(Debug, Clone, Serialize)]
pub struct SessionView {
    #[serde(flatten)]
    pub summary: SessionSummary,
    pub pinned: bool,
    /// The worktree the thread runs in, when it runs in one: the sidebar names
    /// the checkout beside the thread, since the same project can hold several.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree: Option<String>,
    /// The project a worktree thread belongs to. A thread in a worktree is the
    /// project's own — it is the same repository — so the sidebar lists it under
    /// that project rather than as a folder of its own, which is what a row per
    /// checkout would otherwise become. `None` means the `cwd` is the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The pull requests this thread reported, in the order its log first named
    /// them: the sidebar draws the newest of them beside the thread and the
    /// project card opens it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pulls: Vec<crate::pulls::PullView>,
    /// The provider/model/reasoning/agent route stored on this thread. A window
    /// opening the thread restores this instead of borrowing another thread's
    /// picker state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<oxide_core::work_items::ExecutionProfile>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ProjectRegistry {
    pub projects: Vec<Project>,
    /// Folders explicitly removed from the desktop, even when sessions remain.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed_projects: Vec<String>,
    /// The order the reader dragged the sidebar into, by [`ProjectView::id`], —
    /// a registered folder's canonical path or a discovered one's session `cwd`.
    /// A folder this does not name is one the reader has not placed — a newly
    /// added or newly discovered one — and is listed after the ones that are,
    /// by the same rules the whole list used before anything was dragged, so a
    /// registry that has never been arranged behaves exactly as it always did.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub order: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_projects: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pinned_sessions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub archived_sessions: Vec<String>,
}

/// How a project's local resources (agents, commands, skills, plugins, MCP)
/// are treated, mirroring the CLI's `trust.json` resolution.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectTrust {
    /// The project has resources that can execute or reshape the agent.
    pub required: bool,
    /// Those resources are currently loaded.
    pub trusted: bool,
    /// Nothing is saved and the default is `ask`, so the desktop should prompt
    /// before loading project resources.
    pub awaiting: bool,
    /// The configured fallback (`ask` / `always` / `never`).
    pub default: String,
    /// The gated resources, for the prompt.
    pub resources: Vec<String>,
}

impl ProjectRegistry {
    pub fn load_from(path: &Path) -> Result<Self> {
        match std::fs::read_to_string(path) {
            Ok(text) => serde_json::from_str(&text)
                .with_context(|| format!("parsing desktop projects at {}", path.display())),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Self::default()),
            Err(err) => Err(err).with_context(|| format!("reading {}", path.display())),
        }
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
}

/// Owns the persisted project registry and derives the sidebar overview from
/// the shared session store.
#[derive(Debug, Clone)]
pub struct DesktopManager {
    registry: ProjectRegistry,
    store: PathBuf,
    pulls: std::sync::Arc<crate::pulls::PullStore>,
}

impl DesktopManager {
    /// Loads the registry from `<config>/Oxide/desktop/projects.json`, sharing
    /// the Oxide config directory with the CLI.
    pub fn load() -> Result<Self> {
        Self::load_from(default_store_path()?)
    }

    pub fn load_from(store: PathBuf) -> Result<Self> {
        let registry = ProjectRegistry::load_from(&store)?;
        Ok(Self::with_registry(registry, store))
    }

    fn with_registry(registry: ProjectRegistry, store: PathBuf) -> Self {
        let pulls = std::sync::Arc::new(crate::pulls::PullStore::open_at(
            store.with_file_name("pulls.json"),
        ));
        Self {
            registry,
            store,
            pulls,
        }
    }

    /// The pull requests the listed threads reported, shared with the reads
    /// that happen off a command's own thread.
    pub fn pulls(&self) -> std::sync::Arc<crate::pulls::PullStore> {
        self.pulls.clone()
    }

    /// Loads the registry the way the app starts: a `projects.json` that cannot
    /// be read or parsed must not take the window down with it. The unreadable
    /// file is kept beside itself as `projects.json.bak` for inspection and an
    /// empty registry is used, so the window opens and the user can add the
    /// projects again. Only a missing config directory leaves the manager
    /// unable to persist, which surfaces as an error on the add itself.
    pub fn load_lossy() -> Self {
        Self::load_lossy_from(default_store_path().unwrap_or_default())
    }

    pub fn load_lossy_from(store: PathBuf) -> Self {
        match ProjectRegistry::load_from(&store) {
            Ok(registry) => Self::with_registry(registry, store),
            Err(error) => {
                eprintln!("oxide: {error:#}");
                let backup = store.with_extension("json.bak");
                if std::fs::rename(&store, &backup).is_ok() {
                    eprintln!("oxide: kept the unreadable file at {}", backup.display());
                }
                Self::with_registry(ProjectRegistry::default(), store)
            }
        }
    }

    pub fn store_path(&self) -> &Path {
        &self.store
    }

    pub fn registered(&self) -> &[Project] {
        &self.registry.projects
    }

    fn persist(&self) -> Result<()> {
        self.registry.save_to(&self.store)
    }

    /// Adds a folder, canonicalizing it so the same project added twice (or via
    /// a symlink) resolves to one entry. The display name defaults to the
    /// folder's basename; [`add_project_with_name`] overrides it.
    pub fn add_project(&mut self, path: &Path) -> Result<Project> {
        self.add_project_with_name(path, None)
    }

    /// Like [`add_project`], but stores a caller-supplied display name (the
    /// Create project dialog's field). A blank name keeps the folder basename.
    pub fn add_project_with_name(&mut self, path: &Path, name: Option<&str>) -> Result<Project> {
        let custom = name.map(str::trim).filter(|name| !name.is_empty());
        let canonical = path
            .canonicalize()
            .with_context(|| format!("resolving {}", path.display()))?;
        if !canonical.is_dir() {
            anyhow::bail!("{} is not a directory", canonical.display());
        }
        self.registry
            .removed_projects
            .retain(|path| Path::new(path) != canonical.as_path());
        if let Some(existing) = self
            .registry
            .projects
            .iter_mut()
            .find(|project| project.path == canonical)
        {
            if let Some(name) = custom {
                existing.name = name.to_string();
            }
            existing.last_opened_at = Some(now_secs());
            let found = existing.clone();
            self.persist()?;
            return Ok(found);
        }
        let project = Project {
            id: canonical.to_string_lossy().to_string(),
            name: custom
                .map(str::to_string)
                .unwrap_or_else(|| display_name(&canonical)),
            path: canonical,
            added_at: now_secs(),
            last_opened_at: Some(now_secs()),
        };
        self.registry.projects.push(project.clone());
        self.registry.order.retain(|each| each != &project.id);
        self.registry.order.insert(0, project.id.clone());
        self.persist()?;
        Ok(project)
    }

    /// Removes a folder from the sidebar. Sessions on disk are left
    /// untouched, but any saved trust decision for it is forgotten: a project
    /// no longer in the list should not keep holding a trust decision
    /// nobody can review or revoke through it.
    pub fn remove_project(&mut self, id: &str) -> Result<bool> {
        let before = self.registry.clone();
        self.registry
            .projects
            .retain(|project| project.id != id && project.path.to_string_lossy() != id);
        let removed = self.registry.projects.len() != before.projects.len();
        // Discovered rows use their cwd as their id and have no registry entry.
        if !removed && !Path::new(id).is_absolute() {
            return Ok(false);
        }
        let newly_hidden = !self.registry.removed_projects.iter().any(|path| path == id);
        if newly_hidden {
            self.registry.removed_projects.push(id.to_string());
        }
        self.registry.pinned_projects.retain(|each| each != id);
        self.registry.order.retain(|each| each != id);
        if let Err(error) = self.persist() {
            self.registry = before;
            return Err(error);
        }
        if let Ok(mut store) = TrustStore::load() {
            if forget_project_trust(&mut store, Path::new(id)) {
                let _ = store.save();
            }
        }
        Ok(removed || newly_hidden)
    }

    pub fn update_project(&mut self, id: &str, name: &str) -> Result<bool> {
        let name = name.trim();
        if name.is_empty() {
            anyhow::bail!("project name cannot be empty");
        }
        let Some(project) = self
            .registry
            .projects
            .iter_mut()
            .find(|project| project.id == id)
        else {
            anyhow::bail!("project is not registered");
        };
        let changed = project.name != name;
        project.name = name.to_string();
        if changed {
            self.persist()?;
        }
        Ok(changed)
    }

    pub fn set_project_pinned(&mut self, id: &str, pinned: bool) -> Result<()> {
        set_membership(&mut self.registry.pinned_projects, id, pinned);
        self.persist()
    }

    pub fn set_session_pinned(&mut self, id: &str, pinned: bool) -> Result<()> {
        oxide_core::session_state::SessionState::update_at(
            &self.store.with_file_name("sessions.json"),
            |state| state.set_pinned(id, pinned),
        )
    }

    pub fn archive_session(&mut self, id: &str) -> Result<()> {
        oxide_core::session_state::SessionState::update_at(
            &self.store.with_file_name("sessions.json"),
            |state| {
                state.set_archived(id, true);
                Ok(())
            },
        )
    }

    pub fn unarchive_session(&mut self, id: &str, pinned: bool) -> Result<()> {
        oxide_core::session_state::SessionState::update_at(
            &self.store.with_file_name("sessions.json"),
            |state| {
                state.set_archived(id, false);
                state.set_pinned(id, pinned)
            },
        )
    }

    /// Records the order the reader dragged the sidebar into: the ids exactly as
    /// the sidebar listed them, top to bottom. Ids are kept as given — a
    /// discovered folder is not in `projects` and still has a place to keep — and
    /// return whether the order changed.
    pub fn reorder(&mut self, ids: &[String]) -> Result<bool> {
        let mut order: Vec<String> = Vec::new();
        for id in ids {
            if !id.is_empty() && !order.iter().any(|each| each == id) {
                order.push(id.clone());
            }
        }
        if order == self.registry.order {
            return Ok(false);
        }
        self.registry.order = order;
        self.persist()?;
        Ok(true)
    }

    /// Records that a project was just opened.
    pub fn touch(&mut self, id: &str) -> Result<()> {
        if let Some(project) = self
            .registry
            .projects
            .iter_mut()
            .find(|project| project.id == id)
        {
            project.last_opened_at = Some(now_secs());
            self.persist()?;
        }
        Ok(())
    }

    /// Sessions for one project, newest first. A worktree of the project keeps
    /// its own store only when the repository has no remote to key the shared
    /// one by, so its threads are read as well and merged by id — the same
    /// thread is never listed twice.
    pub fn sessions_for(&self, project: &Path) -> Result<Vec<SessionSummary>> {
        let mut sessions = SessionLog::list(project)?;
        let mut seen: HashSet<String> = sessions.iter().map(|summary| summary.id.clone()).collect();
        for entry in oxide_core::worktree::Worktrees::open().list(project) {
            let Ok(more) = SessionLog::list(Path::new(&entry.path)) else {
                continue;
            };
            for summary in more {
                if seen.insert(summary.id.clone()) {
                    sessions.push(summary);
                }
            }
        }
        sessions.sort_by_key(|summary| std::cmp::Reverse(summary.modified_at));
        Ok(sessions)
    }

    /// Every session across every project, newest first.
    pub fn all_sessions(&self) -> Result<Vec<SessionSummary>> {
        SessionLog::list_all()
    }

    pub fn session_views(&self, sessions: Vec<SessionSummary>) -> Result<Vec<SessionView>> {
        self.session_views_with(sessions, &Worktrees::open())
    }

    /// The threads the reader has archived: the same views, over the sessions
    /// the sidebar leaves out, so the listing that puts one back draws the row it
    /// took away — its name, its folder and when it last ran.
    pub fn archived_views(&self, sessions: Vec<SessionSummary>) -> Result<Vec<SessionView>> {
        self.views_with(sessions, &Worktrees::open(), true)
    }

    /// The same views over an explicit worktree store, so the checkout a thread
    /// is listed under can be held by a test with its own.
    pub(crate) fn session_views_with(
        &self,
        sessions: Vec<SessionSummary>,
        worktrees: &Worktrees,
    ) -> Result<Vec<SessionView>> {
        self.views_with(sessions, worktrees, false)
    }

    fn views_with(
        &self,
        sessions: Vec<SessionSummary>,
        worktrees: &Worktrees,
        archived: bool,
    ) -> Result<Vec<SessionView>> {
        let state = oxide_core::session_state::SessionState::load_from(
            &self.store.with_file_name("sessions.json"),
        )?;
        let mut views: Vec<_> = sessions
            .into_iter()
            .filter(|summary| {
                state.archived(&summary.id) == archived
                    && !self.registry.removed_projects.contains(&summary.cwd)
            })
            .map(|summary| {
                let worktree = worktrees.view(Path::new(&summary.cwd));
                let execution = SessionLog::open(summary.path.clone())
                    .ok()
                    .and_then(|log| log.execution_profile());
                SessionView {
                    pinned: state.pinned(&summary.id),
                    worktree: worktree.as_ref().map(|entry| entry.name.clone()),
                    project: worktree.map(|entry| entry.project),
                    pulls: Vec::new(),
                    execution,
                    summary,
                }
            })
            .collect();
        let summaries: Vec<_> = views.iter().map(|view| view.summary.clone()).collect();
        let reported = self.pulls.annotate(&summaries);
        for view in &mut views {
            view.pulls = reported.get(&view.summary.id).cloned().unwrap_or_default();
        }
        views.sort_by_cached_key(|view| (Reverse(view.pinned), Reverse(view.summary.modified_at)));
        Ok(views)
    }

    /// The CLI configuration for a project: the same global `config.json` and
    /// `auth.json`, with that project's ecosystem loaded and project trust
    /// resolved exactly as the CLI does before running.
    pub fn config_for(&self, project: &Path) -> Result<Config> {
        load_project_config(project)
    }

    /// Reads the shared session store and merges it with the registry.
    pub fn overview(&self) -> Result<Vec<ProjectView>> {
        let state = oxide_core::session_state::SessionState::load_from(
            &self.store.with_file_name("sessions.json"),
        )?;
        let sessions: Vec<_> = self
            .all_sessions()?
            .into_iter()
            .filter(|session| !state.archived(&session.id))
            .collect();
        Ok(self.overview_with(&sessions))
    }

    /// Pure merge of registered projects and session-derived projects. Kept
    /// separate from disk I/O so it can be tested directly.
    pub fn overview_with(&self, sessions: &[SessionSummary]) -> Vec<ProjectView> {
        self.overview_with_worktrees(sessions, &Worktrees::open())
    }

    /// The same merge over an explicit worktree store, so the grouping a
    /// worktree thread gets can be held by a test with its own checkouts.
    pub(crate) fn overview_with_worktrees(
        &self,
        sessions: &[SessionSummary],
        worktrees: &Worktrees,
    ) -> Vec<ProjectView> {
        let mut views: Vec<ProjectView> = Vec::new();
        // Which project each session belongs to: its own checkout, or the
        // project a worktree thread was made from — a thread in a worktree is
        // that project's thread, and a row per checkout would list one project
        // twice under two names.
        let owners = owners_of(sessions, worktrees);
        let stats = session_stats(sessions, &owners);
        let mut included = HashSet::new();

        for project in &self.registry.projects {
            let path = project.path.to_string_lossy().to_string();
            let key = canonical_string(&project.path);
            let (count, last) = stats.get(&key).copied().unwrap_or_default();
            included.insert(key);
            views.push(ProjectView {
                id: project.id.clone(),
                exists: project.path.is_dir(),
                display_path: compact_home_path(&project.path),
                path,
                name: project.name.clone(),
                registered: true,
                session_count: count,
                last_session_at: last,
                last_opened_at: project.last_opened_at,
                pinned: self.registry.pinned_projects.contains(&project.id),
            });
        }

        for summary in sessions {
            let Some(owner) = owners.get(&summary.id) else {
                continue;
            };
            if self.registry.removed_projects.contains(&summary.cwd)
                || self.registry.removed_projects.contains(owner)
                || !included.insert(owner.clone())
            {
                continue;
            }
            // One row per distinct session cwd not already registered. A
            // worktree thread lists the repository it was made from rather than
            // the checkout, which is where its work will be merged.
            let path = PathBuf::from(owner);
            let (count, last) = stats.get(owner).copied().unwrap_or_default();
            views.push(ProjectView {
                id: owner.clone(),
                exists: path.is_dir(),
                name: display_name(&path),
                display_path: compact_home_path(&path),
                path: owner.clone(),
                registered: false,
                session_count: count,
                last_session_at: last,
                last_opened_at: None,
                pinned: self.registry.pinned_projects.contains(owner),
            });
        }

        // The order the reader arranged, then — for everything they have not
        // placed — registered projects first (by last opened), then discovered
        // ones by most recent activity. A row's place in that order is a scan of
        // the names the reader dragged rather than a field on the row, so the
        // whole key is read once per row (`sort_by_cached_key`) instead of on
        // every comparison. A folder the reader has not placed has no rank at all,
        // which is the first component of the key rather than the second, so an
        // unplaced row is listed after the placed ones rather than before them.
        let rank = |id: &str| self.registry.order.iter().position(|each| each == id);
        views.sort_by_cached_key(|view| {
            let placed = rank(&view.id);
            (
                Reverse(view.pinned),
                placed.is_none(),
                placed,
                Reverse(view.registered),
                Reverse(view.last_opened_at.unwrap_or(0)),
                Reverse(view.last_session_at),
                view.name.to_lowercase(),
            )
        });
        views
    }
}

fn forget_project_trust(store: &mut TrustStore, project: &Path) -> bool {
    store.forget(&oxide_core::worktree::Worktrees::trust_root(project))
}

fn set_membership(values: &mut Vec<String>, id: &str, present: bool) {
    values.retain(|each| each != id);
    if present {
        values.push(id.to_string());
    }
}

/// Loads the CLI configuration for a project, applying the same project-trust
/// resolution as the CLI before the agent runs.
pub fn load_project_config(project: &Path) -> Result<Config> {
    load_project_config_with(project, None)
}

/// Like [`load_project_config`], with an optional per-run `reasoning` override
/// (the same value `oxide --reasoning` accepts).
pub fn load_project_config_with(project: &Path, reasoning: Option<String>) -> Result<Config> {
    load_project_config_selected(
        project,
        &oxide_core::work_items::ExecutionProfile {
            reasoning,
            ..Default::default()
        },
    )
}

/// Loads the configuration for one thread's explicit execution route while
/// retaining the same project-trust rules as every other front-end.
pub fn load_project_config_selected(
    project: &Path,
    profile: &oxide_core::work_items::ExecutionProfile,
) -> Result<Config> {
    let mut config = Config::load(
        project,
        profile.model.clone(),
        profile.provider.clone(),
        profile.agent.clone(),
        profile.reasoning.clone(),
    )?;
    let store = oxide_core::trust::TrustStore::load().unwrap_or_default();
    // A worktree is a copy of a project rather than a project of its own: the
    // decision to trust the folder's own resources was made for the project, so
    // it is that decision the copy runs under.
    let trust_root = oxide_core::worktree::Worktrees::trust_root(project);
    config.trusted =
        oxide_core::trust::resolve(&store, &trust_root, None, config.default_project_trust)
            .is_trusted();
    if !config.trusted {
        config.reload_ecosystem(project);
    }
    Ok(config)
}

/// Resolves a project's trust state from the shared `trust.json`, the same
/// source the CLI reads. `config` must already be loaded for the project.
pub fn project_trust(config: &Config, project: &Path) -> ProjectTrust {
    project_trust_with(&TrustStore::load().unwrap_or_default(), config, project)
}

/// Resolves a project's trust state against an explicit store, so the decision
/// can be tested without touching the real `trust.json`.
pub(crate) fn project_trust_with(
    store: &TrustStore,
    config: &Config,
    project: &Path,
) -> ProjectTrust {
    let trust_root = oxide_core::worktree::Worktrees::trust_root(project);
    let required = oxide_core::trust::requires_trust(&trust_root);
    let awaiting =
        oxide_core::trust::needs_prompt(store, &trust_root, config.default_project_trust);
    ProjectTrust {
        required,
        trusted: config.trusted,
        awaiting,
        default: config.default_project_trust.label().to_string(),
        resources: if required {
            oxide_core::trust::project_resources(&trust_root)
        } else {
            Vec::new()
        },
    }
}

/// Saves a trust decision for `project`, exactly like the CLI's `/trust`.
pub fn set_project_trust(project: &Path, trusted: bool) -> Result<()> {
    let mut store = TrustStore::load().unwrap_or_default();
    // A worktree's decision is the project's: the copy exists for the length of
    // a thread, and a decision recorded against it would be lost with it.
    store.set(
        &oxide_core::worktree::Worktrees::trust_root(project),
        trusted,
    );
    store.save()
}

/// The project each session belongs to, keyed by session id: its own folder,
/// or the project a worktree thread was made from. Canonical, so a project
/// reached through a symlinked path is the same project.
fn owners_of(sessions: &[SessionSummary], worktrees: &Worktrees) -> HashMap<String, String> {
    let mut checkouts = HashMap::new();
    sessions
        .iter()
        .map(|summary| {
            let owner = checkouts.entry(&summary.cwd).or_insert_with(|| {
                let owner = worktrees
                    .project_of(Path::new(&summary.cwd))
                    .unwrap_or_else(|| PathBuf::from(&summary.cwd));
                canonical_string(&owner)
            });
            (summary.id.clone(), owner.clone())
        })
        .collect()
}

fn canonical_string(path: &Path) -> String {
    path.canonicalize()
        .unwrap_or_else(|_| path.to_path_buf())
        .to_string_lossy()
        .to_string()
}

fn session_stats(
    sessions: &[SessionSummary],
    owners: &HashMap<String, String>,
) -> HashMap<String, (usize, u64)> {
    let mut stats = HashMap::new();
    for summary in sessions {
        if let Some(owner) = owners.get(&summary.id) {
            let (count, last) = stats.entry(owner.clone()).or_insert((0, 0));
            *count += 1;
            *last = (*last).max(summary.modified_at);
        }
    }
    stats
}

/// Resolves a path typed into the desktop's "Add a folder" field. Expands a
/// leading `~`, strips surrounding quotes, and resolves a relative path against
/// the home directory (a GUI has no meaningful working directory, so a bare
/// `Projects/app` should not depend on how the app was launched).
pub fn expand_project_path(input: &str) -> PathBuf {
    let trimmed = input.trim().trim_matches(['"', '\'']);
    if trimmed.is_empty() {
        return PathBuf::from(trimmed);
    }
    let expanded = if trimmed == "~" {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from(trimmed))
    } else if let Some(rest) = trimmed.strip_prefix("~/") {
        dirs::home_dir()
            .map(|home| home.join(rest))
            .unwrap_or_else(|| PathBuf::from(trimmed))
    } else {
        PathBuf::from(trimmed)
    };
    if expanded.is_absolute() {
        expanded
    } else {
        dirs::home_dir()
            .map(|home| home.join(&expanded))
            .unwrap_or(expanded)
    }
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| path.to_string_lossy().to_string())
}

fn compact_home_path(path: &Path) -> String {
    if let Some(home) = dirs::home_dir() {
        if let Ok(relative) = path.strip_prefix(home) {
            if relative.as_os_str().is_empty() {
                return "~".to_string();
            }
            return Path::new("~").join(relative).to_string_lossy().to_string();
        }
    }
    path.to_string_lossy().to_string()
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// `<config>/Oxide/desktop/projects.json`, alongside the CLI's `config.json`.
/// The path comes from `oxide_core::workspaces` — the same module that reads
/// this registry into a run's `# Workspaces` section — so the file the sidebar
/// writes cannot drift from the file a run reads.
pub fn default_store_path() -> Result<PathBuf> {
    Ok(oxide_core::workspaces::registry_path())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_store() -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oxide_desktop_{}_{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("desktop/projects.json")
    }

    fn summary(cwd: &str, modified: u64) -> SessionSummary {
        SessionSummary {
            id: format!("s{modified}"),
            name: None,
            cwd: cwd.to_string(),
            created_at: modified,
            modified_at: modified,
            message_count: 1,
            preview: "hi".to_string(),
            path: PathBuf::from(format!("/tmp/{modified}.jsonl")),
        }
    }

    #[test]
    fn add_is_stable_and_deduped() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store.clone()).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_proj_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let first = manager.add_project(&dir).unwrap();
        let second = manager.add_project(&dir).unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(manager.registered().len(), 1);

        // Persisted across reloads.
        let reloaded = DesktopManager::load_from(store).unwrap();
        assert_eq!(reloaded.registered().len(), 1);

        std::fs::remove_dir_all(&dir).ok();
        let _ = std::fs::remove_dir_all(manager.store_path().parent().unwrap());
    }

    /// A thread is listed with the pull requests its own log named, in the
    /// state the cache beside the registry holds — never by asking a forge the
    /// sidebar would have to wait for.
    #[test]
    fn a_thread_carries_the_request_its_log_named() {
        let store = temp_store();
        std::fs::create_dir_all(store.parent().unwrap()).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_pulls_proj_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let log = store.with_file_name("thread.jsonl");
        let call = serde_json::json!({"message": {"role": "assistant", "tool_calls": [{
            "id": "c1", "type": "function",
            "function": {"name": "bash", "arguments": "{\"command\":\"gh pr create --fill\"}"}
        }]}});
        let result = serde_json::json!({"message": {"role": "tool", "tool_call_id": "c1", "content": "https://github.com/owner/repo/pull/42"}});
        std::fs::write(&log, format!("{call}\n{result}\n")).unwrap();
        let thread = SessionSummary {
            id: "pull-thread".to_string(),
            name: None,
            cwd: dir.to_string_lossy().to_string(),
            created_at: 5,
            modified_at: 5,
            message_count: 2,
            preview: "opened".to_string(),
            path: log.clone(),
        };

        let mut manager = DesktopManager::load_from(store.clone()).unwrap();
        manager.add_project(&dir).unwrap();
        let views = manager.session_views(vec![thread.clone()]).unwrap();
        assert_eq!(
            views[0].pulls,
            vec![crate::pulls::PullView {
                url: "https://github.com/owner/repo/pull/42".to_string(),
                label: "#42".to_string(),
                state: String::new(),
            }]
        );

        // The state a refresh read is what the next listing shows, and the link
        // is not read from the log again: the cache has it against the log's own
        // timestamp.
        std::fs::write(
            store.with_file_name("pulls.json"),
            serde_json::json!({
                "version": 2,
                "sessions": {
                    "pull-thread": {
                        "modified_at": 5,
                        "urls": ["https://github.com/owner/repo/pull/42"]
                    }
                },
                "states": {
                    "https://github.com/owner/repo/pull/42": {
                        "state": "merged",
                        "checked_at": now_secs()
                    }
                }
            })
            .to_string(),
        )
        .unwrap();
        std::fs::remove_file(&log).unwrap();
        let viewed = DesktopManager::load_from(store)
            .unwrap()
            .session_views(vec![thread])
            .unwrap();
        assert_eq!(viewed[0].pulls[0].state, "merged");

        std::fs::remove_dir_all(&dir).ok();
        let _ = std::fs::remove_dir_all(manager.store_path().parent().unwrap());
    }

    #[test]
    fn an_unreadable_registry_does_not_stop_the_app() {
        let store = temp_store();
        std::fs::create_dir_all(store.parent().unwrap()).unwrap();
        std::fs::write(&store, "{ this is not json").unwrap();

        let manager = DesktopManager::load_lossy_from(store.clone());
        assert!(manager.registered().is_empty());
        // The original bytes are kept for inspection rather than overwritten.
        let backup = store.with_extension("json.bak");
        assert_eq!(
            std::fs::read_to_string(&backup).unwrap(),
            "{ this is not json"
        );
        assert!(!store.exists());

        // A missing file is not a failure either, and the empty manager still
        // persists what it is given.
        let mut fresh = DesktopManager::load_lossy_from(store.clone());
        let dir = std::env::temp_dir().join(format!("oxide_proj_lossy_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        fresh.add_project(&dir).unwrap();
        assert_eq!(
            DesktopManager::load_from(store).unwrap().registered().len(),
            1
        );

        std::fs::remove_dir_all(&dir).ok();
        let _ = std::fs::remove_dir_all(backup.parent().unwrap());
    }

    #[test]
    fn add_with_name_overrides_the_folder_basename() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_proj_named_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        let project = manager
            .add_project_with_name(&dir, Some("My Blog"))
            .unwrap();
        assert_eq!(project.name, "My Blog");
        assert_eq!(manager.registered()[0].name, "My Blog");

        // A blank name falls back to the folder basename.
        let id = project.id.clone();
        assert!(manager.remove_project(&id).unwrap());
        let unnamed = manager.add_project_with_name(&dir, Some("   ")).unwrap();
        assert_ne!(unnamed.name, "   ");

        // Re-adding an existing entry with a name renames it.
        let renamed = manager
            .add_project_with_name(&dir, Some("Renamed"))
            .unwrap();
        assert_eq!(renamed.name, "Renamed");

        std::fs::remove_dir_all(&dir).ok();
        let _ = std::fs::remove_dir_all(manager.store_path().parent().unwrap());
    }

    #[test]
    fn sidebar_pin_archive_and_edit_state_persists() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store.clone()).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_proj_sidebar_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let project = manager.add_project(&dir).unwrap();
        let session = summary(project.path.to_string_lossy().as_ref(), 42);

        manager
            .update_project(&project.id, "Pinned project")
            .unwrap();
        manager.set_project_pinned(&project.id, true).unwrap();
        manager.set_session_pinned(&session.id, true).unwrap();

        let reloaded = DesktopManager::load_from(store.clone()).unwrap();
        let project_view = reloaded.overview_with(std::slice::from_ref(&session));
        assert_eq!(project_view[0].name, "Pinned project");
        assert!(project_view[0].pinned);
        let session_view = reloaded.session_views(vec![session.clone()]).unwrap();
        assert_eq!(session_view.len(), 1);
        assert!(session_view[0].pinned);

        let mut reloaded = reloaded;
        reloaded.archive_session(&session.id).unwrap();
        assert!(reloaded
            .session_views(vec![session.clone()])
            .unwrap()
            .is_empty());
        let persisted = DesktopManager::load_from(store).unwrap();
        let state = oxide_core::session_state::SessionState::load_from(
            &persisted.store.with_file_name("sessions.json"),
        )
        .unwrap();
        assert!(state.archived("s42"));
        assert!(!state.pinned("s42"));

        reloaded.unarchive_session(&session.id, true).unwrap();
        let restored = DesktopManager::load_from(reloaded.store.clone()).unwrap();
        let views = restored.session_views(vec![session]).unwrap();
        assert_eq!(views.len(), 1);
        assert!(views[0].pinned);

        std::fs::remove_dir_all(&dir).ok();
        let _ = std::fs::remove_dir_all(persisted.store_path().parent().unwrap());
    }

    /// A repository with one commit, so a worktree has something to branch
    /// from.
    fn repo(name: &str) -> PathBuf {
        let root =
            std::env::temp_dir().join(format!("oxide_desktop_wt_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        for args in [
            vec!["init", "--quiet"],
            vec!["config", "user.email", "oxide@example.com"],
            vec!["config", "user.name", "Oxide"],
            vec!["config", "commit.gpgsign", "false"],
        ] {
            std::process::Command::new("git")
                .current_dir(&root)
                .args(&args)
                .output()
                .unwrap();
        }
        std::fs::write(root.join("README.md"), "hi\n").unwrap();
        std::process::Command::new("git")
            .current_dir(&root)
            .args(["add", "README.md"])
            .output()
            .unwrap();
        std::process::Command::new("git")
            .current_dir(&root)
            .args(["commit", "-m", "first", "--quiet"])
            .output()
            .unwrap();
        root
    }

    /// A thread that runs in a worktree is the project's thread: it is counted
    /// under that project and listed there, rather than becoming a folder of its
    /// own in the sidebar.
    #[test]
    fn a_worktree_thread_is_counted_under_its_project() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store).unwrap();
        let project = repo("group");
        let registered = manager.add_project(&project).unwrap();
        let worktrees = Worktrees::at(
            std::env::temp_dir().join(format!("oxide_desktop_wt_root_{}", std::process::id())),
        );
        let entry = worktrees.create(&project, Some("topic"), None).unwrap();

        let sessions = vec![
            summary(registered.path.to_string_lossy().as_ref(), 10),
            summary(&entry.path, 20),
        ];
        let views = manager.overview_with_worktrees(&sessions, &worktrees);
        assert_eq!(views.len(), 1, "{views:?}");
        assert_eq!(views[0].id, registered.id);
        assert_eq!(views[0].session_count, 2);
        assert_eq!(views[0].last_session_at, 20);

        // And the thread itself says which checkout it is in, so the sidebar can
        // mark its row and the window can send its next message there.
        let views = manager.session_views_with(sessions, &worktrees).unwrap();
        let worktree_thread = views.iter().find(|view| view.summary.id == "s20").unwrap();
        assert_eq!(worktree_thread.worktree.as_deref(), Some("topic"));
        assert_eq!(
            worktree_thread.project.as_deref(),
            Some(project.canonicalize().unwrap().to_string_lossy().as_ref())
        );
        let own_thread = views.iter().find(|view| view.summary.id == "s10").unwrap();
        assert!(own_thread.worktree.is_none());
        assert!(own_thread.project.is_none());
        let _ = worktrees.remove(&project, "topic");
        std::fs::remove_dir_all(&project).ok();
        let _ = std::fs::remove_dir_all(worktrees.root());
        let _ = std::fs::remove_dir_all(manager.store_path().parent().unwrap());
    }

    #[test]
    fn archived_views_list_the_threads_the_sidebar_leaves_out() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store).unwrap();
        let kept = summary("/tmp/oxide-archived", 10);
        let taken = summary("/tmp/oxide-archived", 20);
        manager.archive_session(&taken.id).unwrap();

        let listed = manager
            .session_views(vec![kept.clone(), taken.clone()])
            .unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].summary.id, kept.id);

        let archived = manager
            .archived_views(vec![kept.clone(), taken.clone()])
            .unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].summary.id, taken.id);
        // The row has what putting the thread back needs: where it ran and when.
        assert_eq!(archived[0].summary.cwd, taken.cwd);
        assert_eq!(archived[0].summary.modified_at, taken.modified_at);

        manager.unarchive_session(&taken.id, false).unwrap();
        assert!(manager.archived_views(vec![taken]).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(manager.store_path().parent().unwrap());
    }

    #[test]
    fn remove_drops_the_entry() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_proj_rm_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let project = manager.add_project(&dir).unwrap();
        assert!(manager.remove_project(&project.id).unwrap());
        assert!(manager.registered().is_empty());
        assert!(!manager.remove_project("nothing").unwrap());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn removing_a_project_forgets_its_saved_trust() {
        let dir = std::env::temp_dir().join(format!("oxide_proj_rm_trust_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut trust = TrustStore::default();
        trust.set(&dir, true);

        assert!(forget_project_trust(&mut trust, &dir));
        assert_eq!(trust.decision(&dir), None);
        assert!(!forget_project_trust(&mut trust, &dir));

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn removed_projects_stay_hidden_until_added_again() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store.clone()).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_proj_hide_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let project = manager.add_project(&dir).unwrap();
        let discovered = dir.join("discovered").to_string_lossy().to_string();
        let sessions = vec![summary(&project.id, 10), summary(&discovered, 20)];
        manager.set_project_pinned(&project.id, true).unwrap();
        manager.reorder(std::slice::from_ref(&project.id)).unwrap();
        assert!(manager.remove_project(&project.id).unwrap());
        assert!(manager.remove_project(&discovered).unwrap());

        let mut reloaded = DesktopManager::load_from(store).unwrap();
        assert!(reloaded.overview_with(&sessions).is_empty());
        assert!(reloaded.session_views(sessions.clone()).unwrap().is_empty());
        assert!(!reloaded.registry.pinned_projects.contains(&project.id));
        assert!(!reloaded.registry.order.contains(&project.id));
        reloaded.add_project(&dir).unwrap();
        let restored = reloaded.overview_with(&sessions);
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[0].session_count, 1);
        assert_eq!(reloaded.session_views(sessions).unwrap().len(), 1);
        let persisted = DesktopManager::load_from(reloaded.store_path().to_path_buf()).unwrap();
        assert!(!persisted.registry.removed_projects.contains(&project.id));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(persisted.store_path().parent().unwrap()).ok();
    }

    #[test]
    fn reorder_holds_the_order_dragged_and_leaves_unplaced_folders_after_it() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store.clone()).unwrap();
        let root = std::env::temp_dir().join(format!("oxide_proj_order_{}", std::process::id()));
        let (first, second, third) = (root.join("first"), root.join("second"), root.join("third"));
        for dir in [&first, &second, &third] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let a = manager.add_project(&first).unwrap();
        let b = manager.add_project(&second).unwrap();
        let listed = |manager: &DesktopManager| {
            manager
                .overview_with(&[])
                .into_iter()
                .map(|view| view.id)
                .collect::<Vec<_>>()
        };

        // The first drag writes the order the sidebar listed, whatever the rules
        // would have said, and dragging to the same place again is not a write.
        assert_eq!(listed(&manager), vec![b.id.clone(), a.id.clone()]);
        assert!(manager.reorder(&[a.id.clone(), b.id.clone()]).unwrap());
        assert_eq!(listed(&manager), vec![a.id.clone(), b.id.clone()]);
        assert!(!manager.reorder(&[a.id.clone(), b.id.clone()]).unwrap());

        // A folder just added is placed first, ahead of the arrangement.
        let c = manager.add_project(&third).unwrap();
        assert_eq!(
            listed(&manager),
            vec![c.id.clone(), a.id.clone(), b.id.clone()]
        );

        // The arrangement is the file's rather than the process's.
        let reloaded = DesktopManager::load_from(store.clone()).unwrap();
        assert_eq!(
            listed(&reloaded),
            vec![c.id.clone(), a.id.clone(), b.id.clone()]
        );

        // A discovered folder has a place to keep even though it is not in the
        // registry: ids are written exactly as the sidebar listed them.
        let elsewhere = "/tmp/from-terminal-order";
        assert!(manager
            .reorder(&[
                elsewhere.to_string(),
                c.id.clone(),
                b.id.clone(),
                a.id.clone()
            ])
            .unwrap());
        // The listing with that folder's session in it puts it where it was
        // dropped, ahead of the registered ones...
        let with_session: Vec<String> = manager
            .overview_with(&[summary(elsewhere, 5)])
            .into_iter()
            .map(|view| view.id)
            .collect();
        assert_eq!(
            with_session,
            vec![
                elsewhere.to_string(),
                c.id.clone(),
                b.id.clone(),
                a.id.clone()
            ]
        );
        // ...and they are still in the order the reader dragged without it.
        assert_eq!(
            listed(&manager),
            vec![c.id.clone(), b.id.clone(), a.id.clone()]
        );

        std::fs::remove_dir_all(&root).ok();
        let _ = std::fs::remove_dir_all(store.parent().unwrap());
    }

    #[test]
    fn overview_merges_registered_and_discovered_projects() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_proj_ov_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let project = manager.add_project(&dir).unwrap();

        let registered = project.path.to_string_lossy().to_string();
        let sessions = vec![
            summary(&registered, 10),
            summary(&registered, 30),
            summary("/tmp/from-terminal", 20),
        ];

        let views = manager.overview_with(&sessions);
        assert_eq!(views.len(), 2);
        let reg = views.iter().find(|view| view.registered).unwrap();
        assert_eq!(reg.session_count, 2);
        assert_eq!(reg.last_session_at, 30);
        assert_eq!(reg.id, registered);
        let disc = views.iter().find(|view| !view.registered).unwrap();
        assert_eq!(disc.name, "from-terminal");
        assert_eq!(disc.session_count, 1);
        assert_eq!(disc.id, "/tmp/from-terminal");

        // Registered projects sort ahead of discovered ones.
        assert!(views[0].registered);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn add_dedupes_and_reports_the_same_id() {
        let store = temp_store();
        let mut manager = DesktopManager::load_from(store.clone()).unwrap();
        let dir = std::env::temp_dir().join(format!("oxide_proj_id_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let first = manager.add_project(&dir).unwrap();
        let second = manager.add_project(&dir).unwrap();
        assert_eq!(first.id, second.id);
        assert!(manager
            .overview()
            .unwrap()
            .iter()
            .any(|view| view.id == first.id));
        std::fs::remove_dir_all(&dir).ok();
        let _ = std::fs::remove_dir_all(manager.store_path().parent().unwrap());
    }

    #[test]
    fn expand_project_path_handles_tilde_quotes_and_relative_paths() {
        let home = dirs::home_dir().expect("a home directory");
        assert_eq!(expand_project_path("~"), home);
        assert_eq!(
            expand_project_path("~/Projects/app"),
            home.join("Projects/app")
        );
        assert_eq!(
            expand_project_path("  \"~/Projects/app\"  "),
            home.join("Projects/app")
        );
        assert_eq!(
            expand_project_path("Projects/app"),
            home.join("Projects/app")
        );
        // An absolute path is returned unchanged on every platform.
        let absolute = std::env::temp_dir();
        assert_eq!(expand_project_path(absolute.to_str().unwrap()), absolute);
        assert_eq!(expand_project_path("   "), PathBuf::from(""));
    }

    #[test]
    fn compact_project_paths_only_shorten_the_actual_home() {
        let home = dirs::home_dir().expect("a home directory");
        assert_eq!(
            compact_home_path(&home.join("Projects/app")),
            Path::new("~").join("Projects/app").to_string_lossy()
        );

        let unrelated = std::env::temp_dir().join("someone-elses-home/Projects/app");
        assert_eq!(compact_home_path(&unrelated), unrelated.to_string_lossy());
    }

    fn project_with_agents(tag: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("oxide_proj_trust_{tag}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".oxide/agents")).unwrap();
        std::fs::write(dir.join(".oxide/agents/helper.md"), "body").unwrap();
        dir
    }

    #[test]
    fn trust_is_required_and_awaiting_without_a_decision() {
        let dir = project_with_agents("ask");
        let store = TrustStore::default();
        let config = Config::default();

        let trust = project_trust_with(&store, &config, &dir);
        assert!(trust.required);
        assert!(trust.awaiting);
        assert!(!trust.resources.is_empty());
        assert_eq!(trust.default, "ask");

        // A saved decision stops the prompt regardless of the default.
        let mut decided = store.clone();
        decided.set(&dir, true);
        let trust = project_trust_with(&decided, &config, &dir);
        assert!(!trust.awaiting);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn plain_projects_also_await_a_trust_decision() {
        let dir = std::env::temp_dir().join(format!("oxide_proj_plain_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let trust = project_trust_with(&TrustStore::default(), &Config::default(), &dir);
        assert!(!trust.required);
        assert!(trust.awaiting);
        assert!(trust.resources.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn trust_follows_a_non_ask_default() {
        let dir = project_with_agents("always");
        let config = Config {
            default_project_trust: oxide_core::trust::DefaultTrust::Always,
            ..Config::default()
        };
        let trust = project_trust_with(&TrustStore::default(), &config, &dir);
        assert!(trust.required);
        assert!(!trust.awaiting);
        assert_eq!(trust.default, "always");
        std::fs::remove_dir_all(&dir).ok();
    }
}

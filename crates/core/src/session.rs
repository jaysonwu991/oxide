//! Pi-compatible session storage.
//!
//! A session is an append-only JSONL file whose first line is a `session`
//! header and whose remaining lines are typed entries linked by
//! `id`/`parentId`. The entries form a tree: the last entry is the active leaf,
//! appending a message adds a child of the leaf, and branching moves the leaf
//! back to an earlier entry so the next append starts a new branch. Compaction
//! and branch-summary entries summarize older or abandoned context, and the
//! model sees the branch from the leaf to the root with the latest compaction
//! applied.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::compact::{CompactionDetails, UsageRecord};
use crate::llm::Message;

pub const SESSION_VERSION: u32 = 3;

/// Cap on the threads [`SessionLog::list_in`] fans session files across. Each
/// worker holds a whole parsed session in memory until its summary is built, so
/// the CPU count is not a safe bound: a high-core machine listing a store of
/// long threads would hold dozens of full JSONL parses resident at once.
const MAX_SESSION_LIST_THREADS: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionHeader {
    pub version: u32,
    pub id: String,
    pub timestamp: String,
    pub cwd: String,
    #[serde(
        default,
        rename = "parentSession",
        skip_serializing_if = "Option::is_none"
    )]
    pub parent_session: Option<String>,
}

/// Cumulative token and cost totals for the footer, matching Pi's aggregation.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct UsageTotals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cost: f64,
    pub cache_hit_rate: Option<f64>,
    pub attribution: UsageAttribution,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBucket {
    pub model_calls: u64,
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cost: f64,
}

impl UsageBucket {
    pub fn add(&mut self, usage: UsageRecord) {
        self.model_calls += usage.model_calls.max(1);
        self.input += usage.input;
        self.output += usage.output;
        self.cache_read += usage.cache_read;
        self.cache_write += usage.cache_write;
        self.cost += usage.cost;
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageAttribution {
    pub main: UsageBucket,
    pub compaction: UsageBucket,
    pub background: UsageBucket,
}

/// Lightweight metadata for one persisted session, used by the session picker.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionSummary {
    pub id: String,
    pub name: Option<String>,
    pub cwd: String,
    pub created_at: u64,
    pub modified_at: u64,
    pub message_count: usize,
    pub preview: String,
    pub path: PathBuf,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Entry {
    Session(SessionHeader),
    Message(MessageEntry),
    Compaction(CompactionEntry),
    BranchSummary(BranchSummaryEntry),
    SessionInfo(SessionInfoEntry),
    ModelChange(ModelChangeEntry),
    ThinkingLevelChange(ThinkingLevelEntry),
    ExecutionProfile(ExecutionProfileEntry),
    ToolSelection(ToolSelectionEntry),
    BackgroundUsage(BackgroundUsageEntry),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackgroundUsageEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    pub usage: UsageRecord,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MessageEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    pub message: Box<Message>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompactionEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    pub summary: String,
    #[serde(rename = "firstKeptEntryId")]
    pub first_kept_entry_id: String,
    #[serde(rename = "tokensBefore")]
    pub tokens_before: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<CompactionDetails>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchSummaryEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    #[serde(rename = "fromId", default, skip_serializing_if = "Option::is_none")]
    pub from_id: Option<String>,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<UsageRecord>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<CompactionDetails>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionInfoEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelChangeEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    pub provider: String,
    #[serde(rename = "modelId")]
    pub model_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThinkingLevelEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    #[serde(rename = "thinkingLevel")]
    pub thinking_level: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecutionProfileEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    #[serde(flatten)]
    pub profile: crate::work_items::ExecutionProfile,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolSelectionEntry {
    pub id: String,
    #[serde(rename = "parentId")]
    pub parent_id: Option<String>,
    pub timestamp: String,
    pub tools: Vec<String>,
}

impl Entry {
    pub fn id(&self) -> &str {
        match self {
            Entry::Session(header) => &header.id,
            Entry::Message(entry) => &entry.id,
            Entry::Compaction(entry) => &entry.id,
            Entry::BranchSummary(entry) => &entry.id,
            Entry::SessionInfo(entry) => &entry.id,
            Entry::ModelChange(entry) => &entry.id,
            Entry::ThinkingLevelChange(entry) => &entry.id,
            Entry::ExecutionProfile(entry) => &entry.id,
            Entry::ToolSelection(entry) => &entry.id,
            Entry::BackgroundUsage(entry) => &entry.id,
        }
    }

    pub fn parent_id(&self) -> Option<&str> {
        match self {
            Entry::Session(_) => None,
            Entry::Message(entry) => entry.parent_id.as_deref(),
            Entry::Compaction(entry) => entry.parent_id.as_deref(),
            Entry::BranchSummary(entry) => entry.parent_id.as_deref(),
            Entry::SessionInfo(entry) => entry.parent_id.as_deref(),
            Entry::ModelChange(entry) => entry.parent_id.as_deref(),
            Entry::ThinkingLevelChange(entry) => entry.parent_id.as_deref(),
            Entry::ExecutionProfile(entry) => entry.parent_id.as_deref(),
            Entry::ToolSelection(entry) => entry.parent_id.as_deref(),
            Entry::BackgroundUsage(entry) => entry.parent_id.as_deref(),
        }
    }

    /// Messages this entry contributes to the model context, in Pi's shape:
    /// stored messages pass through, compactions and branch summaries become
    /// prefixed user messages, and bookkeeping entries contribute nothing.
    pub fn context_messages(&self) -> Vec<Message> {
        match self {
            Entry::Message(entry) => vec![(*entry.message).clone()],
            Entry::Compaction(entry) => vec![Message::user(format!(
                "[conversation summary]\n{}",
                entry.summary
            ))],
            Entry::BranchSummary(entry) => vec![Message::user(format!(
                "[branch summary]\n{}",
                entry.summary
            ))],
            _ => Vec::new(),
        }
    }

    fn is_system_message(&self) -> bool {
        matches!(self, Entry::Message(entry) if entry.message.role == "system")
    }
}

#[derive(Debug, Default)]
struct SessionState {
    entries: Vec<Entry>,
    by_id: HashMap<String, usize>,
    leaf_id: Option<String>,
}

/// An append-only session tree.
#[derive(Debug, Clone)]
pub struct SessionLog {
    path: PathBuf,
    header: SessionHeader,
    state: Arc<Mutex<SessionState>>,
}

impl SessionLog {
    pub fn create(cwd: &Path) -> Result<Self> {
        Self::create_in(&project_dir(cwd), cwd)
    }

    /// Creates a log in an explicit directory rather than the shared session
    /// root, so a caller holding its own store — a test — writes there.
    pub fn create_in(dir: &Path, cwd: &Path) -> Result<Self> {
        let id = new_id();
        std::fs::create_dir_all(dir)
            .with_context(|| format!("creating session directory {}", dir.display()))?;
        let path = dir.join(format!("{}.jsonl", session_file_stem(&id)));
        let header = SessionHeader {
            version: SESSION_VERSION,
            id,
            timestamp: now_iso(),
            cwd: cwd.display().to_string(),
            parent_session: None,
        };
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .with_context(|| format!("creating session log {}", path.display()))?;
        writeln!(
            file,
            "{}",
            serde_json::to_string(&Entry::Session(header.clone()))?
        )?;
        file.sync_data()
            .with_context(|| format!("syncing session log {}", path.display()))?;
        Ok(Self {
            path,
            header,
            state: Arc::new(Mutex::new(SessionState::default())),
        })
    }

    pub fn open(path: PathBuf) -> Result<Self> {
        let (header, state) = read_session(&path)?;
        Ok(Self {
            path,
            header,
            state: Arc::new(Mutex::new(state)),
        })
    }

    /// Creates a new session seeded with a linear chain of `messages`. Used by
    /// `/fork` and `/clone` (Pi forks into a new session file).
    pub fn fork(cwd: &Path, messages: &[Message]) -> Result<Self> {
        Self::fork_in(&project_dir(cwd), cwd, messages)
    }

    pub(crate) fn fork_in(dir: &Path, cwd: &Path, messages: &[Message]) -> Result<Self> {
        let log = Self::create_in(dir, cwd)?;
        for message in messages {
            log.append(message)?;
        }
        Ok(log)
    }

    /// Fork a context prefix together with the tool declarations in effect at
    /// its boundary. Later tool searches on the abandoned path do not leak in.
    pub fn fork_context(&self, cwd: &Path, count: usize) -> Result<Self> {
        self.fork_context_in(&project_dir(cwd), cwd, count)
    }

    fn fork_context_in(&self, dir: &Path, cwd: &Path, count: usize) -> Result<Self> {
        let messages = self.messages()?;
        anyhow::ensure!(count <= messages.len(), "fork boundary exceeds the context");
        let selected = if count == messages.len() {
            self.selected_tools()
        } else if count == 0 {
            Vec::new()
        } else {
            let ids = self.context_ids();
            let state = self.state();
            let path = leaf_path_with(&state.entries, Some(&ids[count - 1]), &state.by_id);
            path.iter()
                .rev()
                .find_map(|entry| match entry {
                    Entry::ToolSelection(entry) => Some(entry.tools.clone()),
                    _ => None,
                })
                .unwrap_or_default()
        };
        let fork = Self::fork_in(dir, cwd, &messages[..count])?;
        if !selected.is_empty() {
            fork.append_tool_selection(selected)?;
        }
        Ok(fork)
    }

    pub fn open_id(cwd: &Path, id: &str) -> Result<Self> {
        Self::open_id_in(&project_dir(cwd), id)
    }

    pub(crate) fn open_id_in(dir: &Path, id: &str) -> Result<Self> {
        let direct = dir.join(format!("{id}.jsonl"));
        if direct.exists() {
            return Self::open(direct);
        }
        // A session file is named `<millis>_<id>.jsonl`, so the id names its own
        // file. Reading every other session in the project just to find this one
        // is what made resuming a thread slow once a project had a long history,
        // and it is the path every front-end takes: `--session <id>` for the CLI
        // and the extension, `open_ref` for the desktop's stored transcript.
        let suffixed = format!("_{id}");
        let mut by_suffix = None;
        let mut renamed = Vec::new();
        for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "jsonl") {
                continue;
            }
            let stem = path
                .file_stem()
                .map(|stem| stem.to_string_lossy().into_owned());
            match stem.as_deref() {
                // `<millis>_<id>.jsonl`, the name this crate writes.
                Some(stem) if stem == id => return Self::open(path),
                Some(stem) if stem.ends_with(&suffixed) => {
                    by_suffix.get_or_insert(path);
                }
                _ => renamed.push(path),
            }
        }
        if let Some(path) = by_suffix {
            return Self::open(path);
        }
        // A file that was renamed no longer carries the id in its name, so its
        // header line is read — one small line per file, and only once nothing
        // matched by name.
        for path in renamed {
            if read_header_id(&path).as_deref() == Some(id) {
                return Self::open(path);
            }
        }
        anyhow::bail!("no session `{id}` for this project")
    }

    pub fn latest(cwd: &Path) -> Option<Self> {
        let state =
            crate::session_state::SessionState::load_from(&crate::session_state::path()).ok()?;
        let summary = Self::list(cwd)
            .ok()?
            .into_iter()
            .filter(|session| !state.archived(&session.id))
            .max_by_key(|session| {
                std::fs::metadata(&session.path)
                    .and_then(|metadata| metadata.modified())
                    .ok()
            })?;
        Self::open(summary.path).ok()
    }

    #[cfg(test)]
    pub(crate) fn latest_in(dir: &Path) -> Option<Self> {
        let mut files: Vec<(SystemTime, PathBuf)> = std::fs::read_dir(dir)
            .ok()?
            .filter_map(Result::ok)
            .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "jsonl"))
            .filter_map(|entry| {
                let modified = entry.metadata().ok()?.modified().ok()?;
                Some((modified, entry.path()))
            })
            .collect();
        files.sort_by_key(|a| std::cmp::Reverse(a.0));
        let (_, path) = files.into_iter().next()?;
        Self::open(path).ok()
    }

    /// Lists persisted sessions for a project, newest first. A log that never
    /// carried a user message is not a session yet, so it is left out rather
    /// than listed under an empty title the reader cannot resume.
    pub fn list(cwd: &Path) -> Result<Vec<SessionSummary>> {
        Self::list_in(&project_dir(cwd))
    }

    /// Lists persisted sessions across every project, newest first.
    pub fn list_all() -> Result<Vec<SessionSummary>> {
        let mut out = Vec::new();
        if let Ok(entries) = std::fs::read_dir(sessions_root()) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    if let Ok(mut sessions) = Self::list_in(&entry.path()) {
                        out.append(&mut sessions);
                    }
                }
            }
        }
        out.sort_by_key(|summary| std::cmp::Reverse(summary.modified_at));
        Ok(out)
    }

    pub(crate) fn list_in(dir: &Path) -> Result<Vec<SessionSummary>> {
        let entries = match std::fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => {
                return Err(err).with_context(|| format!("listing sessions in {}", dir.display()))
            }
        };
        let files: Vec<(PathBuf, Option<u64>)> = entries
            .flatten()
            .filter_map(|entry| {
                let path = entry.path();
                if path.extension().is_none_or(|ext| ext != "jsonl") {
                    return None;
                }
                let modified_at = entry
                    .metadata()
                    .ok()
                    .and_then(|metadata| metadata.modified().ok())
                    .map(system_time_secs);
                Some((path, modified_at))
            })
            .collect();

        // A summary needs the whole file parsed — the leaf path is only known
        // once the last line is read — so a store with a long history made a
        // picker, the desktop sidebar or `/session` wait on the sum of every
        // session. Fan the files out across a bounded pool instead of one after
        // another, the way Pi loads session infos with bounded concurrency, and
        // sort once at the end.
        let threads = std::thread::available_parallelism()
            .map(|count| count.get())
            .unwrap_or(1)
            .min(MAX_SESSION_LIST_THREADS)
            .min(files.len());
        let next = AtomicUsize::new(0);
        let mut out: Vec<SessionSummary> = std::thread::scope(|scope| {
            let handles: Vec<_> = (0..threads)
                .map(|_| {
                    scope.spawn(|| {
                        let mut local = Vec::new();
                        loop {
                            let index = next.fetch_add(1, Ordering::Relaxed);
                            let Some((path, modified_at)) = files.get(index) else {
                                break;
                            };
                            if let Some(summary) = summarize_session(path, *modified_at) {
                                local.push(summary);
                            }
                        }
                        local
                    })
                })
                .collect();
            handles
                .into_iter()
                .flat_map(|handle| handle.join().unwrap_or_default())
                .collect()
        });
        out.sort_by_key(|summary| std::cmp::Reverse(summary.modified_at));
        Ok(out)
    }

    /// Deletes a session file for a project. Once the project's last session is
    /// gone its now-empty directory is removed too.
    pub fn delete(cwd: &Path, id: &str) -> Result<()> {
        let log = Self::open_id(cwd, id)?;
        Self::delete_path(&log.path)
    }

    /// Removes one session log, by the file it is rather than by an id that has
    /// to be resolved again. An id is not a unique key for a file: `open_id`
    /// trusts a file's name and falls back to the header of a renamed one, so a
    /// store holding a copy (two files, one id) resolves the same id to
    /// different files at different moments. Deleting by path makes `oxide
    /// sessions delete <id>` remove the file the id resolved to and nothing
    /// else — before this, a delete could remove a session the user never
    /// named.
    pub fn delete_path(path: &Path) -> Result<()> {
        let dir = path.parent().map(|parent| parent.to_path_buf());
        remove_file(path)?;
        if let Some(dir) = dir {
            if dir != sessions_root() {
                remove_project_dir_if_empty(&dir);
            }
        }
        Ok(())
    }

    /// Renames a session by appending a `session_info` entry.
    pub fn rename(cwd: &Path, id: &str, name: &str) -> Result<()> {
        Self::open_id(cwd, id)?.set_name(name)
    }

    pub fn id(&self) -> &str {
        &self.header.id
    }

    /// The recorded working directory for this session.
    pub fn cwd(&self) -> &str {
        &self.header.cwd
    }

    pub fn relocate(&mut self, cwd: &Path) -> Result<()> {
        self.relocate_in(&project_dir(cwd), cwd)
    }

    fn relocate_in(&mut self, directory: &Path, cwd: &Path) -> Result<()> {
        let bytes = std::fs::read(&self.path)?;
        let newline = bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .context("session header has no newline")?;
        let mut header = self.header.clone();
        header.cwd = cwd.display().to_string();
        std::fs::create_dir_all(directory)?;
        let destination = directory.join(self.path.file_name().context("session has no filename")?);
        let shared_store = destination == self.path;
        anyhow::ensure!(
            shared_store || !destination.exists(),
            "a session with this id already exists in the destination"
        );
        let temporary = directory.join(format!(".handoff-{}", new_id()));
        let result = (|| -> Result<()> {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temporary)?;
            writeln!(
                file,
                "{}",
                serde_json::to_string(&Entry::Session(header.clone()))?
            )?;
            file.write_all(&bytes[newline + 1..])?;
            file.sync_all()?;
            drop(file);
            if shared_store {
                std::fs::rename(&temporary, &destination)?;
                return Ok(());
            }
            // Linking publishes a complete log without overwriting another one.
            std::fs::hard_link(&temporary, &destination)?;
            if let Err(error) = std::fs::remove_file(&self.path) {
                let _ = std::fs::remove_file(&destination);
                return Err(error.into());
            }
            Ok(())
        })();
        let _ = std::fs::remove_file(temporary);
        result?;
        self.path = destination;
        self.header = header;
        Ok(())
    }

    /// Sets a human-readable display name via a `session_info` entry.
    pub fn set_name(&self, name: &str) -> Result<()> {
        let entry = Entry::SessionInfo(SessionInfoEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            name: name.to_string(),
        });
        self.append_entry(entry)?;
        Ok(())
    }

    /// The session display name from the latest `session_info` entry.
    pub fn name(&self) -> Option<String> {
        latest_name(&self.state().entries)
    }

    /// Lightweight picker metadata for this session.
    pub fn summary(&self) -> Result<SessionSummary> {
        let state = self.state();
        let modified_at = std::fs::metadata(&self.path)
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .map(system_time_secs)
            .unwrap_or_else(|| parse_iso(&self.header.timestamp).unwrap_or(0));
        let (message_count, _, preview) =
            leaf_digest(&state.entries, state.leaf_id.as_deref(), &state.by_id);
        Ok(SessionSummary {
            id: self.header.id.clone(),
            name: latest_name(&state.entries),
            cwd: self.header.cwd.clone(),
            created_at: parse_iso(&self.header.timestamp).unwrap_or(0),
            modified_at,
            message_count,
            preview,
            path: self.path.clone(),
        })
    }

    /// Opens a session log at an explicit path, accepting either a full path or
    /// an id resolved against the project's session directory.
    pub fn open_ref(cwd: &Path, reference: &str) -> Result<Self> {
        let path = Path::new(reference);
        if path.exists() {
            return Self::open(path.to_path_buf());
        }
        Self::open_id(cwd, reference)
    }

    #[cfg(test)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Appends a message as a child of the current leaf and returns its entry id.
    pub fn append(&self, message: &Message) -> Result<String> {
        self.append_with_usage(message, None)
    }

    /// Appends a message with the provider usage that produced it, so token
    /// totals survive a resume like Pi's per-message usage.
    pub fn append_with_usage(
        &self,
        message: &Message,
        usage: Option<UsageRecord>,
    ) -> Result<String> {
        let entry = Entry::Message(MessageEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            message: Box::new(message.clone()),
            usage,
        });
        self.append_entry(entry)
    }

    /// Cumulative usage across the whole session, including assistant turns and
    /// summary generation (Pi's footer totals), plus the latest request's cache
    /// hit rate.
    pub fn usage_totals(&self) -> UsageTotals {
        let mut totals = UsageTotals::default();
        let state = self.state();
        for entry in &state.entries {
            let usage = match entry {
                Entry::Message(entry) => entry.usage,
                Entry::Compaction(entry) => entry.usage,
                Entry::BranchSummary(entry) => entry.usage,
                Entry::BackgroundUsage(entry) => Some(entry.usage),
                _ => None,
            };
            if let Some(usage) = usage {
                let bucket = match entry {
                    Entry::Compaction(_) | Entry::BranchSummary(_) => {
                        &mut totals.attribution.compaction
                    }
                    Entry::BackgroundUsage(_) => &mut totals.attribution.background,
                    _ => &mut totals.attribution.main,
                };
                bucket.add(usage);
                totals.input += usage.input;
                totals.output += usage.output;
                totals.cache_read += usage.cache_read;
                totals.cache_write += usage.cache_write;
                totals.cost += usage.cost;
                let prompt = usage.input + usage.cache_read + usage.cache_write;
                if prompt > 0 && usage.cache_read + usage.cache_write > 0 {
                    totals.cache_hit_rate = Some(usage.cache_read as f64 / prompt as f64 * 100.0);
                }
            }
        }
        totals
    }

    pub fn append_background_usage(&self, usage: UsageRecord) -> Result<String> {
        self.append_entry(Entry::BackgroundUsage(BackgroundUsageEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            usage,
        }))
    }

    /// The prompt tokens of the newest recorded request: the context the thread
    /// was last run with. A client that reopens a stored thread shows it in its
    /// context gauge, which would otherwise read zero until the next turn.
    pub fn context_tokens(&self) -> u64 {
        self.context_measurement()
            .map_or(0, |(usage, _)| usage.prompt)
    }

    /// Latest active request and the message boundary its usage already covers.
    /// A compaction's summarizer usage is billing, not the new conversation size.
    pub fn context_measurement(&self) -> Option<(crate::llm::ContextUsage, usize)> {
        let state = self.state();
        let path = leaf_path_with(&state.entries, state.leaf_id.as_deref(), &state.by_id);
        let latest = path
            .iter()
            .rev()
            .take_while(|entry| !matches!(entry, Entry::Compaction(_) | Entry::BranchSummary(_)))
            .find_map(|entry| match entry {
                Entry::Message(entry) if entry.message.role == "assistant" => {
                    entry.usage.map(|usage| {
                        let context = usage.context.unwrap_or(crate::llm::ContextUsage {
                            prompt: usage.input + usage.cache_read + usage.cache_write,
                            output: usage.output,
                        });
                        (entry.id.as_str(), context)
                    })
                }
                _ => None,
            })?;
        let mut count = 0;
        for entry in context_entries(&state.entries, state.leaf_id.as_deref(), &state.by_id) {
            count += usize::from(matches!(
                entry,
                Entry::Message(_) | Entry::Compaction(_) | Entry::BranchSummary(_)
            ));
            if entry.id() == latest.0 {
                return Some((latest.1, count));
            }
        }
        None
    }

    /// Latest backend limits on the active branch, one per provider and model.
    pub fn context_limits(&self) -> Vec<crate::compact::ModelContextLimit> {
        let state = self.state();
        let path = leaf_path_with(&state.entries, state.leaf_id.as_deref(), &state.by_id);
        let mut limits: Vec<crate::compact::ModelContextLimit> = Vec::new();
        for entry in path.iter().rev() {
            let details = match entry {
                Entry::Compaction(entry) => entry.details.as_ref(),
                Entry::BranchSummary(entry) => entry.details.as_ref(),
                _ => None,
            };
            if let Some(limit) = details.and_then(|details| details.context_limit.as_ref()) {
                if limit.window > 0
                    && !limits
                        .iter()
                        .any(|known| known.provider == limit.provider && known.model == limit.model)
                {
                    limits.push(limit.clone());
                }
            }
        }
        limits
    }

    /// A backend limit learned on this branch, scoped to the selected model.
    pub fn context_window(&self, provider: &str, model: &str) -> Option<u64> {
        self.context_limits()
            .into_iter()
            .find(|limit| limit.provider == provider && limit.model == model)
            .map(|limit| limit.window)
    }

    /// Appends a compaction entry and returns its id.
    #[allow(clippy::too_many_arguments)]
    pub fn append_compaction(
        &self,
        summary: impl Into<String>,
        first_kept_entry_id: impl Into<String>,
        tokens_before: u64,
        details: Option<CompactionDetails>,
        usage: Option<UsageRecord>,
    ) -> Result<String> {
        let entry = Entry::Compaction(CompactionEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            summary: summary.into(),
            first_kept_entry_id: first_kept_entry_id.into(),
            tokens_before,
            usage,
            details,
        });
        self.append_entry(entry)
    }

    /// Appends a branch-summary entry after moving the leaf, capturing context
    /// from the abandoned path. Returns the new branch-summary entry id.
    pub fn branch_with_summary(
        &self,
        branch_from: Option<&str>,
        summary: impl Into<String>,
        details: Option<CompactionDetails>,
        usage: Option<UsageRecord>,
    ) -> Result<String> {
        let from_id = self.leaf_id();
        let entry = Entry::BranchSummary(BranchSummaryEntry {
            id: new_id(),
            parent_id: branch_from.map(str::to_string),
            timestamp: now_iso(),
            from_id,
            summary: summary.into(),
            usage,
            details,
        });
        self.append_entry(entry)
    }

    /// Records a model switch on the active path.
    pub fn append_model_change(&self, provider: &str, model_id: &str) -> Result<String> {
        let entry = Entry::ModelChange(ModelChangeEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            provider: provider.to_string(),
            model_id: model_id.to_string(),
        });
        self.append_entry(entry)
    }

    /// Records a thinking-level change on the active path.
    pub fn append_thinking_level(&self, level: &str) -> Result<String> {
        let entry = Entry::ThinkingLevelChange(ThinkingLevelEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            thinking_level: level.to_string(),
        });
        self.append_entry(entry)
    }

    /// Records the exact execution route for the turns that follow this entry.
    /// Model and thinking-level entries retain their Pi-compatible meaning; this
    /// profile additionally carries the selected agent so a desktop thread can
    /// remain independent of another thread's model picker.
    pub fn append_execution_profile(
        &self,
        profile: &crate::work_items::ExecutionProfile,
    ) -> Result<String> {
        if profile.is_empty() || self.execution_profile().as_ref() == Some(profile) {
            return Ok(String::new());
        }
        self.append_entry(Entry::ExecutionProfile(ExecutionProfileEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            profile: profile.clone(),
        }))
    }

    /// The newest execution profile on the active path.
    pub fn execution_profile(&self) -> Option<crate::work_items::ExecutionProfile> {
        let state = self.state();
        let path = leaf_path_with(&state.entries, state.leaf_id.as_deref(), &state.by_id);
        path.iter().rev().find_map(|entry| match entry {
            Entry::ExecutionProfile(entry) => Some(entry.profile.clone()),
            _ => None,
        })
    }

    /// The newest thinking level recorded on the active path, if any. Resuming
    /// a session restores it, so a level chosen with Shift+Tab or `/reasoning`
    /// outlives the process rather than reverting to `auto`. The raw leaf path
    /// is walked (not [`Self::context`], which drops entries before the latest
    /// compaction) since a level change is not a message the compaction
    /// summarizes away.
    pub fn thinking_level(&self) -> Option<String> {
        let state = self.state();
        let path = leaf_path_with(&state.entries, state.leaf_id.as_deref(), &state.by_id);
        path.iter().rev().find_map(|entry| match entry {
            Entry::ThinkingLevelChange(entry) => Some(entry.thinking_level.clone()),
            _ => None,
        })
    }

    pub fn append_tool_selection(&self, tools: Vec<String>) -> Result<String> {
        self.append_entry(Entry::ToolSelection(ToolSelectionEntry {
            id: new_id(),
            parent_id: self.leaf_id(),
            timestamp: now_iso(),
            tools,
        }))
    }

    /// Tool declarations belong to the branch, including across compaction.
    pub fn selected_tools(&self) -> Vec<String> {
        self.selected_tools_snapshot().unwrap_or_default()
    }

    pub fn selected_tools_snapshot(&self) -> Option<Vec<String>> {
        let state = self.state();
        let path = leaf_path_with(&state.entries, state.leaf_id.as_deref(), &state.by_id);
        path.iter().rev().find_map(|entry| match entry {
            Entry::ToolSelection(entry) => Some(entry.tools.clone()),
            _ => None,
        })
    }

    /// The messages the model sees: the leaf path with the latest compaction
    /// applied.
    pub fn messages(&self) -> Result<Vec<Message>> {
        Ok(self
            .context()
            .iter()
            .flat_map(Entry::context_messages)
            .collect())
    }

    /// Context entries (the leaf path with compaction applied).
    pub fn context(&self) -> Vec<Entry> {
        let state = self.state();
        context_entries(&state.entries, state.leaf_id.as_deref(), &state.by_id)
    }

    /// Entry ids aligned with [`Self::messages`], used to anchor compaction.
    /// Bookkeeping entries (a name, a model or thinking-level change) carry no
    /// message, so they are left out: including them would shift every id after
    /// them, and a compaction boundary resolved through a shifted index can land
    /// on the wrong entry, splitting a tool call from its results — the shape a
    /// provider rejects.
    pub fn context_ids(&self) -> Vec<String> {
        self.context()
            .iter()
            .filter(|entry| {
                matches!(
                    entry,
                    Entry::Message(_) | Entry::Compaction(_) | Entry::BranchSummary(_)
                )
            })
            .map(|entry| entry.id().to_string())
            .collect()
    }

    /// Every entry in append order (excluding the header).
    pub fn entries(&self) -> Vec<Entry> {
        self.state()
            .entries
            .iter()
            .filter(|entry| !matches!(entry, Entry::Session(_)))
            .cloned()
            .collect()
    }

    /// The current leaf entry id.
    pub fn leaf_id(&self) -> Option<String> {
        self.state().leaf_id.clone()
    }

    /// Replaces the on-disk entry list with a linear sequence of messages. Used
    /// by `oxide session compact` after summarizing a session in place.
    pub fn rewrite(&self, messages: &[Message]) -> Result<()> {
        let selected_tools = self.selected_tools();
        let dir = self.path.parent().unwrap_or_else(|| Path::new("."));
        let tmp = dir.join(format!(".{}.tmp", self.header.id));
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&tmp)
            .with_context(|| format!("writing session log {}", tmp.display()))?;
        writeln!(
            file,
            "{}",
            serde_json::to_string(&Entry::Session(self.header.clone()))?
        )?;
        let mut parent: Option<String> = None;
        let mut entries = Vec::new();
        for message in messages {
            let id = new_id();
            let entry = Entry::Message(MessageEntry {
                id: id.clone(),
                parent_id: parent.clone(),
                timestamp: now_iso(),
                message: Box::new(message.clone()),
                usage: None,
            });
            writeln!(file, "{}", serde_json::to_string(&entry)?)?;
            parent = Some(id);
            entries.push(entry);
        }
        file.sync_data()
            .with_context(|| format!("syncing session log {}", tmp.display()))?;
        drop(file);
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("replacing {}", self.path.display()))?;

        let mut state = self.state();
        state.by_id.clear();
        state.leaf_id = parent;
        for (index, entry) in entries.iter().enumerate() {
            state.by_id.insert(entry.id().to_string(), index);
        }
        state.entries = entries;
        drop(state);
        if !selected_tools.is_empty() {
            self.append_tool_selection(selected_tools)?;
        }
        Ok(())
    }

    fn append_entry(&self, entry: Entry) -> Result<String> {
        let id = entry.id().to_string();
        let line = serde_json::to_string(&entry)?;
        // Another front-end can delete a thread while this one still has it
        // open, and every later append would then fail with `No such file or
        // directory`. The whole log is rewritten from memory first, so the live
        // conversation is not lost to a store that no longer has the file.
        if !self.path.exists() {
            self.restore_file()?;
        }
        append_line(&self.path, &line)?;
        let mut state = self.state();
        let index = state.entries.len();
        state.by_id.insert(id.clone(), index);
        state.leaf_id = Some(id.clone());
        state.entries.push(entry);
        Ok(id)
    }

    fn state(&self) -> MutexGuard<'_, SessionState> {
        self.state.lock().unwrap_or_else(|err| err.into_inner())
    }

    /// Writes the header and every entry held in memory back to `self.path`.
    /// Used when the file is gone at append time; it is the same shape the file
    /// had before it was removed, so reopening the session reads the whole
    /// conversation rather than a headless fragment.
    fn restore_file(&self) -> Result<()> {
        let mut file = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&self.path)
            .with_context(|| format!("recreating session log {}", self.path.display()))?;
        writeln!(
            file,
            "{}",
            serde_json::to_string(&Entry::Session(self.header.clone()))?
        )?;
        for entry in &self.state().entries {
            writeln!(file, "{}", serde_json::to_string(entry)?)?;
        }
        file.sync_data()
            .with_context(|| format!("syncing session log {}", self.path.display()))?;
        Ok(())
    }
}

/// The leaf path (last entry is the leaf) with the latest compaction applied.
fn context_entries(
    entries: &[Entry],
    leaf_id: Option<&str>,
    by_id: &HashMap<String, usize>,
) -> Vec<Entry> {
    let path = leaf_path_with(entries, leaf_id, by_id);
    let Some(compaction_pos) = path
        .iter()
        .rposition(|entry| matches!(entry, Entry::Compaction(_)))
    else {
        return path;
    };
    let Some(Entry::Compaction(compaction)) = path.get(compaction_pos) else {
        return path;
    };
    let mut out = vec![path[compaction_pos].clone()];
    let mut found_first_kept = false;
    for entry in &path[..compaction_pos] {
        if entry.id() == compaction.first_kept_entry_id {
            found_first_kept = true;
        }
        if found_first_kept && !entry.is_system_message() {
            out.push(entry.clone());
        }
    }
    out.extend_from_slice(&path[compaction_pos + 1..]);
    out
}

fn leaf_path_with(
    entries: &[Entry],
    leaf_id: Option<&str>,
    by_id: &HashMap<String, usize>,
) -> Vec<Entry> {
    leaf_indices_with(entries, leaf_id, by_id)
        .into_iter()
        .map(|index| entries[index].clone())
        .collect()
}

/// The indices of the leaf path (last one is the leaf), oldest first.
///
/// The walk follows parent links, so a file whose entries point at each other
/// in a cycle would otherwise never finish — appending a fresh clone at every
/// step until the process is out of memory. Each index is followed at most
/// once, which bounds the walk by the file itself.
fn leaf_indices_with(
    entries: &[Entry],
    leaf_id: Option<&str>,
    by_id: &HashMap<String, usize>,
) -> Vec<usize> {
    let leaf = leaf_id
        .and_then(|id| by_id.get(id).copied())
        .or_else(|| entries.len().checked_sub(1));
    let Some(leaf) = leaf.filter(|index| *index < entries.len()) else {
        return Vec::new();
    };
    let mut seen = vec![false; entries.len()];
    let mut chain = Vec::new();
    let mut current = leaf;
    while !seen[current] {
        seen[current] = true;
        chain.push(current);
        match entries[current]
            .parent_id()
            .and_then(|id| by_id.get(id).copied())
            .filter(|index| *index < entries.len())
        {
            Some(parent) => current = parent,
            None => break,
        }
    }
    chain.reverse();
    chain
}

/// The message count and preview of a leaf path without cloning the entries
/// themselves, which is what a picker needs and all it should pay for. The flag
/// says whether the conversation ever took a user message: a log that holds
/// none is one a run was opened for and nothing was ever sent in.
fn leaf_digest(
    entries: &[Entry],
    leaf_id: Option<&str>,
    by_id: &HashMap<String, usize>,
) -> (usize, bool, String) {
    let mut count = 0;
    let mut asked = false;
    let mut preview = String::new();
    for index in leaf_indices_with(entries, leaf_id, by_id) {
        let Entry::Message(message) = &entries[index] else {
            continue;
        };
        count += 1;
        if message.message.role != "user" {
            continue;
        }
        if !asked {
            asked = true;
            if let Some(text) = message.message.display() {
                preview = preview_text(&text);
            }
        }
    }
    (count, asked, preview)
}

fn latest_name(entries: &[Entry]) -> Option<String> {
    entries.iter().rev().find_map(|entry| match entry {
        Entry::SessionInfo(info) => Some(info.name.clone()),
        _ => None,
    })
}

fn sessions_root() -> PathBuf {
    crate::config::config_dir_or_default().join("sessions")
}

pub(crate) fn project_dir(cwd: &Path) -> PathBuf {
    sessions_root().join(crate::memory::project_id(cwd))
}

/// The session id in a log's header, read from its first line alone. A log this
/// crate wrote always starts with the header entry, and only a file that was
/// renamed needs this at all (`SessionLog::open_id`).
fn read_header_id(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let mut line = String::new();
    BufReader::new(file).read_line(&mut line).ok()?;
    match serde_json::from_str::<Entry>(line.trim()) {
        Ok(Entry::Session(header)) => Some(header.id),
        _ => None,
    }
}

fn read_session(path: &Path) -> Result<(SessionHeader, SessionState)> {
    let file = std::fs::File::open(path)
        .with_context(|| format!("reading session log {}", path.display()))?;
    let mut header = None;
    let mut state = SessionState::default();
    for line in BufReader::new(file).lines() {
        let line = line.with_context(|| format!("reading session log {}", path.display()))?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Entry>(&line) else {
            continue;
        };
        match entry {
            Entry::Session(value) => header = Some(value),
            other => {
                // A repeated id would repoint an existing parent link at the
                // newer entry, which can fold the tree back on itself. The
                // first entry under an id keeps it and the duplicate is
                // dropped: a file this broken is already lossy, and one node
                // per id is what the walk relies on.
                if state.by_id.contains_key(other.id()) {
                    continue;
                }
                state
                    .by_id
                    .insert(other.id().to_string(), state.entries.len());
                state.leaf_id = Some(other.id().to_string());
                state.entries.push(other);
            }
        }
    }
    let header = header.with_context(|| format!("session log {} has no header", path.display()))?;
    Ok((header, state))
}

/// The picker metadata for one session file, or `None` when it cannot be read
/// as a session (a corrupt file, a partial write) or never carried a user
/// message: a log a front-end opened and nothing was sent in is not a thread,
/// and listing it would offer a row with no title and nothing to resume. The
/// preview and the message count need the entries, so this parses the whole
/// file; `list_in` runs these across cores rather than one after another.
/// `modified_at` is the mtime the caller already stat'd, falling back to the
/// header's timestamp so a file whose metadata is unreadable is still ordered
/// and listed.
fn summarize_session(path: &Path, modified_at: Option<u64>) -> Option<SessionSummary> {
    let (header, state) = read_session(path).ok()?;
    let modified_at = modified_at.unwrap_or_else(|| parse_iso(&header.timestamp).unwrap_or(0));
    let name = latest_name(&state.entries);
    let (message_count, asked, preview) =
        leaf_digest(&state.entries, state.leaf_id.as_deref(), &state.by_id);
    if !asked {
        return None;
    }
    Some(SessionSummary {
        id: header.id,
        name,
        cwd: header.cwd,
        created_at: parse_iso(&header.timestamp).unwrap_or(0),
        modified_at,
        message_count,
        preview,
        path: path.to_path_buf(),
    })
}

/// What a session is listed under when it was never named: the summarized
/// first message, by the same rules every front-end titles a thread with
/// ([`crate::title`]), so the picker, the desktop's sidebar and the VS Code
/// panel's header name a conversation the same way.
fn preview_text(text: &str) -> String {
    crate::title::summarize(text, crate::title::TITLE_LIMIT)
}

fn system_time_secs(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn remove_file(path: &Path) -> Result<()> {
    if !path.exists() {
        return Ok(());
    }
    if let Ok(status) = std::process::Command::new("trash").arg(path).status() {
        if status.success() {
            return Ok(());
        }
    }
    std::fs::remove_file(path).with_context(|| format!("deleting {}", path.display()))
}

/// Removes a project's session directory once its last session is gone, so the
/// sessions tree does not keep empty per-project folders. A stray Finder
/// `.DS_Store` does not count as content.
fn remove_project_dir_if_empty(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut artifacts = Vec::new();
    for entry in entries.flatten() {
        if entry.file_name() != ".DS_Store" {
            return;
        }
        artifacts.push(entry.path());
    }
    for path in artifacts {
        let _ = std::fs::remove_file(path);
    }
    let _ = std::fs::remove_dir(dir);
}

/// Appends one JSONL record and flushes it to disk. A partial trailing line
/// from an interrupted write is terminated first so the record starts fresh.
fn append_line(path: &Path, line: &str) -> Result<()> {
    let mut file = std::fs::OpenOptions::new()
        .read(true)
        .append(true)
        .open(path)
        .with_context(|| format!("opening session log {}", path.display()))?;

    ensure_terminated_line(&mut file)?;
    writeln!(file, "{line}")
        .with_context(|| format!("appending to session log {}", path.display()))?;
    file.sync_data()
        .with_context(|| format!("syncing session log {}", path.display()))?;
    Ok(())
}

fn ensure_terminated_line(file: &mut std::fs::File) -> Result<()> {
    let len = file.metadata().map(|metadata| metadata.len()).unwrap_or(0);
    if len == 0 {
        return Ok(());
    }
    file.seek(SeekFrom::Start(len - 1))?;
    let mut last = [0u8; 1];
    file.read_exact(&mut last)?;
    if last[0] != b'\n' {
        file.write_all(b"\n")?;
    }
    Ok(())
}

/// A 64-bit entry id: the current time in nanoseconds mixed with a
/// per-process counter.
///
/// Ids are the parent links of the session tree, so two entries sharing one is
/// not a cosmetic clash — the reader maps the id to a single node, and if the
/// duplicates sit on each other's path the tree becomes a cycle that no walk
/// can leave. The previous 32-bit value made that collision reachable in a
/// session of a few thousand entries.
fn new_id() -> String {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    let ticks = COUNTER
        .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        .wrapping_mul(0x9E37_79B9_7F4A_7C15);
    format!("{:016x}", nanos ^ ticks)
}

fn session_file_stem(id: &str) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    format!("{millis}_{id}")
}

fn now_iso() -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0);
    format_iso(millis)
}

fn format_iso(millis: u64) -> String {
    let secs = (millis / 1000) as i64;
    let ms = (millis % 1000) as u32;
    let days = secs.div_euclid(86_400);
    let rem = secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = rem / 3600;
    let minute = (rem % 3600) / 60;
    let second = rem % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z")
}

/// Howard Hinnant's `civil_from_days`, for a dependency-free UTC timestamp.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// Parses our own ISO-8601 output back to Unix seconds (used for sorting).
fn parse_iso(text: &str) -> Option<u64> {
    let (date, rest) = text.split_once('T')?;
    let mut date_parts = date.split('-');
    let year: i64 = date_parts.next()?.parse().ok()?;
    let month: i64 = date_parts.next()?.parse().ok()?;
    let day: i64 = date_parts.next()?.parse().ok()?;
    let time = rest.trim_end_matches('Z');
    let (clock, _frac) = time.split_once('.').unwrap_or((time, ""));
    let mut clock_parts = clock.split(':');
    let hour: i64 = clock_parts.next()?.parse().ok()?;
    let minute: i64 = clock_parts.next()?.parse().ok()?;
    let second: i64 = clock_parts.next()?.parse().ok()?;
    let days = days_from_civil(year, month, day);
    Some((days * 86_400 + hour * 3600 + minute * 60 + second) as u64)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let yoe = year - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn background_usage_survives_resume_without_entering_model_context() {
        let dir = temp_dir("background_usage");
        let log = SessionLog::create_in(&dir, &dir).unwrap();
        log.append_with_usage(
            &Message::assistant("answer", vec![]),
            Some(UsageRecord {
                model_calls: 2,
                input: 10,
                context: Some(crate::llm::ContextUsage {
                    prompt: 100,
                    output: 5,
                }),
                ..Default::default()
            }),
        )
        .unwrap();
        let messages = log.messages().unwrap();
        log.append_background_usage(UsageRecord {
            model_calls: 3,
            input: 20,
            output: 5,
            cache_read: 30,
            cost: 0.25,
            ..Default::default()
        })
        .unwrap();
        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        let totals = reopened.usage_totals();
        assert_eq!(totals.input, 30);
        assert_eq!(totals.attribution.main.model_calls, 2);
        assert_eq!(totals.attribution.background.model_calls, 3);
        assert_eq!(totals.attribution.background.cache_read, 30);
        assert_eq!(totals.attribution.background.cost, 0.25);
        assert_eq!(reopened.context_tokens(), 100);
        assert_eq!(reopened.messages().unwrap().len(), messages.len());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn relocating_preserves_the_id_history_and_name_without_leaving_a_duplicate() {
        let root = temp_dir("relocate");
        let mut log = SessionLog::create_in(&root.join("source"), Path::new("/local")).unwrap();
        log.append(&Message::user("keep my history")).unwrap();
        log.set_name("My chat").unwrap();
        let id = log.id().to_string();
        let old = log.path.clone();
        let original = std::fs::read_to_string(&old).unwrap();
        log.relocate_in(&root.join("target"), Path::new("/worktree"))
            .unwrap();
        assert_eq!(log.id(), id);
        assert_eq!(log.cwd(), "/worktree");
        assert!(!old.exists());
        assert_eq!(log.name().as_deref(), Some("My chat"));
        let moved = std::fs::read_to_string(&log.path).unwrap();
        assert_eq!(
            moved.split_once('\n').unwrap().1,
            original.split_once('\n').unwrap().1
        );
        let reopened = SessionLog::open(log.path.clone()).unwrap();
        assert_eq!(reopened.messages().unwrap().len(), 1);
        assert_eq!(reopened.id(), id);
        let shared_path = log.path.clone();
        log.relocate_in(&root.join("target"), Path::new("/local"))
            .unwrap();
        assert_eq!(log.path, shared_path);
        assert_eq!(SessionLog::open(shared_path).unwrap().cwd(), "/local");
        assert_eq!(log.messages().unwrap().len(), 1);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("oxide_sess_{tag}_{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn emptied_project_dir_is_removed() {
        let dir = temp_dir("empty_project");
        let project = dir.join("project");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join("session.jsonl"), "{}").unwrap();

        remove_project_dir_if_empty(&project);
        assert!(project.exists(), "a project with sessions must stay");

        std::fs::remove_file(project.join("session.jsonl")).unwrap();
        remove_project_dir_if_empty(&project);
        assert!(!project.exists(), "an emptied project directory is removed");

        // A stray Finder `.DS_Store` does not keep the folder alive.
        let project = dir.join("project_ds");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(project.join(".DS_Store"), "").unwrap();
        remove_project_dir_if_empty(&project);
        assert!(!project.exists());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn finds_a_session_by_id_without_reading_the_others() {
        let dir = temp_dir("open_id");
        let cwd = temp_dir("open_id_proj");
        let wanted = SessionLog::create_in(&dir, &cwd).unwrap();
        wanted.append(&Message::user("hello")).unwrap();
        let other = SessionLog::create_in(&dir, &cwd).unwrap();
        other.append(&Message::user("other")).unwrap();
        // An unreadable file stands in for every other session in the project:
        // the lookup must not need to parse one to find the session it names.
        std::fs::write(dir.join("1790346365204_00000000.jsonl"), "not a session\n").unwrap();

        let found = SessionLog::open_id_in(&dir, wanted.id()).unwrap();
        assert_eq!(found.id(), wanted.id());
        assert_eq!(found.messages().unwrap().len(), 1);
        assert!(SessionLog::open_id_in(&dir, "deadbeef").is_err());

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn finds_a_session_whose_file_was_renamed() {
        let dir = temp_dir("open_id_renamed");
        let cwd = temp_dir("open_id_renamed_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("hello")).unwrap();
        let id = log.id().to_string();
        std::fs::rename(log.path(), dir.join("notes.jsonl")).unwrap();

        // The name no longer carries the id, so the header decides.
        assert_eq!(SessionLog::open_id_in(&dir, &id).unwrap().id(), id);

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn append_and_reload_round_trip() {
        let dir = temp_dir("round");
        let cwd = temp_dir("round_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("hello")).unwrap();
        log.append(&Message::assistant("hi there", vec![])).unwrap();

        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        assert_eq!(reopened.id(), log.id());
        let messages = reopened.messages().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].role, "user");
        assert_eq!(messages[0].display().as_deref(), Some("hello"));
        assert_eq!(messages[1].display().as_deref(), Some("hi there"));

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn a_session_survives_its_file_being_removed() {
        // Deleting a thread from one front-end must not brick a turn that has
        // the same session open in another: the next append rebuilds the file
        // from memory instead of failing with `No such file or directory`.
        let dir = temp_dir("removed");
        let cwd = temp_dir("removed_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("one")).unwrap();
        log.append(&Message::assistant("two", vec![])).unwrap();
        std::fs::remove_file(log.path()).unwrap();
        assert!(!log.path().exists());

        log.append(&Message::user("three")).unwrap();
        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        assert_eq!(reopened.id(), log.id());
        let texts: Vec<String> = reopened
            .messages()
            .unwrap()
            .iter()
            .filter_map(Message::display)
            .collect();
        assert_eq!(texts, vec!["one", "two", "three"]);

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn entries_form_a_tree_with_parent_links() {
        let dir = temp_dir("tree");
        let cwd = temp_dir("tree_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        let first = log.append(&Message::user("one")).unwrap();
        let second = log.append(&Message::assistant("two", vec![])).unwrap();
        let entries = log.entries();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].parent_id(), None);
        assert_eq!(entries[1].parent_id(), Some(first.as_str()));
        assert_eq!(log.leaf_id().as_deref(), Some(second.as_str()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn compaction_replaces_older_entries() {
        let dir = temp_dir("compact");
        let cwd = temp_dir("compact_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("one")).unwrap();
        log.append(&Message::assistant("two", vec![])).unwrap();
        let kept = log.append(&Message::user("three")).unwrap();
        log.append_compaction("summary", kept.clone(), 10, None, None)
            .unwrap();
        log.append(&Message::user("four")).unwrap();

        let messages = log.messages().unwrap();
        let texts: Vec<String> = messages.iter().filter_map(Message::display).collect();
        assert_eq!(texts[0], "[conversation summary]\nsummary");
        assert!(texts.contains(&"three".to_string()));
        assert!(texts.contains(&"four".to_string()));
        assert!(!texts.contains(&"one".to_string()));

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn tool_selection_survives_compaction_reopen_and_rewrite_but_follows_the_branch() {
        let dir = temp_dir("tool_selection");
        let cwd = temp_dir("tool_selection_project");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("First request")).unwrap();
        let selected = log
            .append_tool_selection(vec!["company__read".into()])
            .unwrap();
        let kept = log.append(&Message::user("Second request")).unwrap();
        log.append_tool_selection(vec!["company__read".into(), "company__search".into()])
            .unwrap();
        let full_fork = log.fork_context_in(&dir, &cwd, 2).unwrap();
        assert_eq!(full_fork.selected_tools(), log.selected_tools());
        let earlier_fork = log.fork_context_in(&dir, &cwd, 1).unwrap();
        assert!(earlier_fork.selected_tools().is_empty());
        assert_eq!(log.context_ids().len(), log.messages().unwrap().len());
        log.append_compaction("checkpoint", kept, 100, None, None)
            .unwrap();
        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        assert_eq!(
            reopened.selected_tools(),
            vec!["company__read", "company__search"]
        );
        reopened
            .branch_with_summary(Some(&selected), "Different approach", None, None)
            .unwrap();
        assert_eq!(reopened.selected_tools(), vec!["company__read"]);
        reopened.rewrite(&reopened.messages().unwrap()).unwrap();
        assert_eq!(reopened.selected_tools(), vec!["company__read"]);
        assert_eq!(
            reopened.context_ids().len(),
            reopened.messages().unwrap().len()
        );
        std::fs::remove_dir_all(dir).ok();
        std::fs::remove_dir_all(cwd).ok();
    }

    #[test]
    fn the_newest_thinking_level_on_the_path_is_reported() {
        let dir = temp_dir("thinking_level");
        let cwd = temp_dir("thinking_level_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        assert_eq!(log.thinking_level(), None);
        log.append(&Message::user("one")).unwrap();
        log.append_thinking_level("low").unwrap();
        log.append(&Message::assistant("two", vec![])).unwrap();
        log.append_thinking_level("high").unwrap();
        assert_eq!(log.thinking_level().as_deref(), Some("high"));

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn context_ids_line_up_with_the_messages() {
        // A `/name`, a `/model` and a thinking-level change add entries that
        // carry no message. They must not appear in `context_ids`, or a
        // compaction boundary named by an index into `messages` resolves to a
        // different entry and can keep a tool call while dropping its result.
        let dir = temp_dir("context_ids");
        let cwd = temp_dir("context_ids_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        let first = log.append(&Message::user("one")).unwrap();
        log.set_name("a thread").unwrap();
        log.append_model_change("deepseek", "deepseek-chat")
            .unwrap();
        let call = log
            .append(&Message::assistant(
                "",
                vec![crate::llm::ToolCall {
                    id: "call_1".into(),
                    kind: "function".into(),
                    signature: None,
                    function: crate::llm::FunctionCall {
                        name: "read".into(),
                        arguments: "{}".into(),
                    },
                }],
            ))
            .unwrap();
        log.append(&Message::tool("call_1", "contents")).unwrap();
        log.append_thinking_level("high").unwrap();
        log.append(&Message::user("two")).unwrap();

        let ids = log.context_ids();
        let messages = log.messages().unwrap();
        assert_eq!(ids.len(), messages.len());
        assert_eq!(ids[0], first);

        // The boundary the agent would store for the tool-call step is the
        // call's own entry, so the result stays with it.
        let boundary = ids.iter().position(|id| id == &call).unwrap();
        assert_eq!(
            messages[boundary].tool_calls.as_ref().unwrap()[0].id,
            "call_1"
        );
        assert_eq!(messages[boundary + 1].role, "tool");

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn branch_with_summary_starts_a_new_branch() {
        let dir = temp_dir("branch");
        let cwd = temp_dir("branch_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        let first = log.append(&Message::user("one")).unwrap();
        log.append(&Message::assistant("two", vec![])).unwrap();
        log.branch_with_summary(Some(&first), "abandoned", None, None)
            .unwrap();
        log.append(&Message::user("redo")).unwrap();

        let messages = log.messages().unwrap();
        let texts: Vec<String> = messages.iter().filter_map(Message::display).collect();
        assert_eq!(
            texts,
            vec![
                "one".to_string(),
                "[branch summary]\nabandoned".to_string(),
                "redo".to_string()
            ]
        );

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn learned_windows_survive_other_models_compacting_the_active_branch() {
        let dir = temp_dir("model_limits");
        let log = SessionLog::create_in(&dir, &dir).unwrap();
        let root = log.append(&Message::user("first request")).unwrap();
        let details = |model: &str, window| {
            Some(CompactionDetails {
                context_limit: Some(crate::compact::ModelContextLimit {
                    provider: "gateway".into(),
                    model: model.into(),
                    window,
                }),
                ..Default::default()
            })
        };
        log.append_compaction(
            "model A summary",
            root.clone(),
            100,
            details("A", 200000),
            None,
        )
        .unwrap();
        let kept = log.append(&Message::user("model B request")).unwrap();
        log.append_compaction("model B summary", kept, 100, details("B", 128000), None)
            .unwrap();
        assert_eq!(log.context_window("gateway", "A"), Some(200000));
        assert_eq!(log.context_window("gateway", "B"), Some(128000));
        assert_eq!(log.context_window("other-gateway", "A"), None);
        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        assert_eq!(reopened.context_limits().len(), 2);
        assert_eq!(reopened.context_limits()[0].model, "B");
        assert_eq!(reopened.context_limits()[1].window, 200000);
        log.branch_with_summary(Some(&root), "another branch", None, None)
            .unwrap();
        assert_eq!(
            log.context_window("gateway", "A"),
            None,
            "an unrelated branch must not inherit the limit"
        );
        assert!(log.context_limits().is_empty());
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn usage_totals_sum_assistant_and_summary_usage() {
        let dir = temp_dir("usage");
        let cwd = temp_dir("usage_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append_with_usage(
            &Message::assistant("hi", vec![]),
            Some(UsageRecord {
                model_calls: 1,
                input: 100,
                output: 20,
                cache_read: 40,
                cache_write: 10,
                cost: 0.5,
                context: None,
            }),
        )
        .unwrap();
        let kept = log.leaf_id().unwrap();
        log.append_compaction(
            "summary",
            kept,
            10,
            None,
            Some(UsageRecord {
                input: 30,
                output: 5,
                ..Default::default()
            }),
        )
        .unwrap();
        log.branch_with_summary(
            None,
            "branch",
            None,
            Some(UsageRecord {
                input: 7,
                output: 3,
                ..Default::default()
            }),
        )
        .unwrap();
        let totals = log.usage_totals();
        assert_eq!((totals.input, totals.output), (137, 28));
        assert_eq!(totals.cache_read, 40);
        assert_eq!(totals.cache_write, 10);
        assert!((totals.cost - 0.5).abs() < 1e-9);
        let hit = totals.cache_hit_rate.unwrap();
        assert!((hit - 40.0 / 150.0 * 100.0).abs() < 1e-9);

        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        let totals = reopened.usage_totals();
        assert_eq!((totals.input, totals.output), (137, 28));
        assert_eq!(totals.cache_read, 40);

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn a_duplicate_entry_id_does_not_fold_the_session_tree() {
        let dir = temp_dir("dup_id");
        let cwd = temp_dir("dup_id_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        let first = log.append(&Message::user("one")).unwrap();
        let second = log.append(&Message::assistant("two", Vec::new())).unwrap();
        log.append(&Message::user("three")).unwrap();

        // A further entry reusing the first message's id: with the id pointing
        // at the newer entry, the chain the third message's parent link enters
        // leads back through itself and the walk never ends.
        let duplicate = serde_json::json!({
            "type": "message",
            "id": first,
            "parentId": second,
            "timestamp": "2026-01-01T00:00:00.000Z",
            "message": { "role": "user", "content": "four" },
        });
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(log.path())
            .unwrap();
        writeln!(file, "{duplicate}").unwrap();
        drop(file);

        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        let messages = reopened.messages().unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0].display().as_deref(), Some("one"));
        assert_eq!(reopened.summary().unwrap().message_count, 3);

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn a_parent_cycle_terminates_the_leaf_walk() {
        let mut state = SessionState::default();
        for (id, parent, text) in [("aa", "bb", "one"), ("bb", "aa", "two")] {
            state.by_id.insert(id.to_string(), state.entries.len());
            state.entries.push(Entry::Message(MessageEntry {
                id: id.to_string(),
                parent_id: Some(parent.to_string()),
                timestamp: String::new(),
                message: Box::new(Message::user(text)),
                usage: None,
            }));
            state.leaf_id = Some(id.to_string());
        }

        let indices = leaf_indices_with(&state.entries, state.leaf_id.as_deref(), &state.by_id);
        assert_eq!(indices, vec![0, 1]);
        assert_eq!(
            context_entries(&state.entries, state.leaf_id.as_deref(), &state.by_id).len(),
            2
        );
    }

    #[test]
    fn session_name_round_trips_as_entry() {
        let dir = temp_dir("name");
        let cwd = temp_dir("name_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("hi")).unwrap();
        log.set_name("my task").unwrap();
        assert_eq!(log.name().as_deref(), Some("my task"));
        let reopened = SessionLog::open(log.path().to_path_buf()).unwrap();
        assert_eq!(reopened.name().as_deref(), Some("my task"));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn latest_picks_most_recent() {
        let dir = temp_dir("latest");
        let cwd = temp_dir("latest_proj");
        let first = SessionLog::create_in(&dir, &cwd).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        let second = SessionLog::create_in(&dir, &cwd).unwrap();

        let latest = SessionLog::latest_in(&dir).unwrap();
        assert_eq!(latest.id(), second.id());
        assert_ne!(first.id(), second.id());

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn fork_copies_messages_into_a_new_session() {
        let dir = temp_dir("fork");
        let cwd = temp_dir("fork_proj");
        let parent = SessionLog::create_in(&dir, &cwd).unwrap();
        parent.append(&Message::user("one")).unwrap();
        parent.append(&Message::assistant("two", vec![])).unwrap();
        parent.append(&Message::user("three")).unwrap();

        let messages = parent.messages().unwrap();
        let fork = SessionLog::fork_in(&dir, &cwd, &messages[..2]).unwrap();
        assert_ne!(fork.id(), parent.id());
        let copied = fork.messages().unwrap();
        assert_eq!(copied.len(), 2);
        assert_eq!(copied[0].display().as_deref(), Some("one"));
        assert_eq!(copied[1].display().as_deref(), Some("two"));

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn list_summarizes_messages_and_preview() {
        let dir = temp_dir("list");
        let cwd = temp_dir("list_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("first user message")).unwrap();
        log.append(&Message::assistant("reply", vec![])).unwrap();

        let sessions = SessionLog::list_in(&dir).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, log.id());
        assert_eq!(sessions[0].message_count, 2);
        assert_eq!(sessions[0].preview, "first user message");

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn a_session_nothing_was_sent_in_is_not_listed() {
        let dir = temp_dir("list_empty");
        let cwd = temp_dir("list_empty_proj");
        let empty = SessionLog::create_in(&dir, &cwd).unwrap();
        let used = SessionLog::create_in(&dir, &cwd).unwrap();
        used.append(&Message::user("say hi")).unwrap();

        // A log a front-end opened and left is not a thread: it has no title and
        // nothing to resume, so every listing (and `--continue`) leaves it out.
        let sessions = SessionLog::list_in(&dir).unwrap();
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].id, used.id());
        assert!(empty.path().exists());

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn list_returns_every_session_in_the_store() {
        let dir = temp_dir("list_many");
        let cwd = temp_dir("list_many_proj");
        let mut ids = Vec::new();
        for index in 0..8 {
            let log = SessionLog::create_in(&dir, &cwd).unwrap();
            log.append(&Message::user(format!("session {index}")))
                .unwrap();
            ids.push(log.id().to_string());
        }

        // Every file is summarized, whichever worker picked it up.
        let sessions = SessionLog::list_in(&dir).unwrap();
        assert_eq!(sessions.len(), ids.len());
        let mut listed: Vec<&str> = sessions.iter().map(|s| s.id.as_str()).collect();
        listed.sort_unstable();
        ids.sort_unstable();
        assert_eq!(listed, ids);
        for session in &sessions {
            assert_eq!(session.message_count, 1);
            assert!(session.preview.starts_with("session "), "{session:?}");
        }

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn a_preview_reads_as_a_title_rather_than_raw_markdown() {
        let dir = temp_dir("preview_title");
        let cwd = temp_dir("preview_title_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("### Fix the **flaky** test"))
            .unwrap();
        let sessions = SessionLog::list_in(&dir).unwrap();
        // The name a picker row, the desktop's sidebar and the panel's header
        // all show for the first message of the conversation.
        assert_eq!(sessions[0].preview, "Fix the flaky test");

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn append_recovers_from_partial_trailing_line() {
        let dir = temp_dir("partial");
        let cwd = temp_dir("partial_proj");
        let log = SessionLog::create_in(&dir, &cwd).unwrap();
        log.append(&Message::user("one")).unwrap();

        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(log.path())
            .unwrap();
        write!(
            file,
            "{{\"type\":\"message\",\"id\":\"deadbeef\",\"parentId\":null,\"timestamp\":\"x\",\"message\":"
        )
        .unwrap();

        log.append(&Message::assistant("two", vec![])).unwrap();

        let messages = log.messages().unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0].display().as_deref(), Some("one"));
        assert_eq!(messages[1].display().as_deref(), Some("two"));

        std::fs::remove_dir_all(&dir).ok();
        std::fs::remove_dir_all(&cwd).ok();
    }

    #[test]
    fn iso_round_trips_through_parse() {
        let iso = format_iso(1_733_234_400_000);
        assert_eq!(iso, "2024-12-03T14:00:00.000Z");
        assert_eq!(parse_iso(&iso), Some(1_733_234_400));
    }
}

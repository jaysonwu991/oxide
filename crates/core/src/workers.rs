//! Durable messages between persisted Oxide sessions.
//!
//! A subagent is useful for a short, isolated question. A worker is a real
//! session that may outlive the turn which started it, so coordination between
//! workers needs a durable mailbox rather than a channel owned by one process.
//! Messages are local, bounded and addressed to a session id.

use crate::session::{SessionLog, SessionSummary};
use crate::work_items::ExecutionProfile;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_MESSAGES: usize = 2_000;
const MAX_BODY_BYTES: usize = 8 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerMessage {
    pub id: String,
    pub from: String,
    pub to: String,
    pub project: PathBuf,
    pub body: String,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerRequest {
    pub id: String,
    pub project: PathBuf,
    pub work_item_id: String,
    pub title: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<ExecutionProfile>,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claimed_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkerView {
    #[serde(flatten)]
    pub session: SessionSummary,
    pub status: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct State {
    version: u32,
    messages: Vec<WorkerMessage>,
    requests: Vec<WorkerRequest>,
}

/// `<config>/Oxide/workers/messages.json`.
pub fn path() -> PathBuf {
    crate::config::config_dir_or_default().join("workers/messages.json")
}

pub fn list(project: &Path) -> Result<Vec<WorkerView>> {
    let mut sessions = SessionLog::list(project)?;
    let mut seen: std::collections::HashSet<String> =
        sessions.iter().map(|session| session.id.clone()).collect();
    for worktree in crate::worktree::Worktrees::open().list(project) {
        let Ok(more) = SessionLog::list(Path::new(&worktree.path)) else {
            continue;
        };
        for session in more {
            if seen.insert(session.id.clone()) {
                sessions.push(session);
            }
        }
    }
    let mut workers: Vec<WorkerView> = sessions
        .into_iter()
        .map(|session| WorkerView {
            status: worker_status(session.modified_at),
            session,
        })
        .collect();
    workers.sort_by_key(|worker| std::cmp::Reverse(worker.session.modified_at));
    Ok(workers)
}

pub fn read(project: &Path, session: &str, limit: usize) -> Result<(SessionSummary, Vec<String>)> {
    let log = open_session(project, session)?;
    let summary = log.summary()?;
    let mut messages: Vec<String> = log
        .messages()?
        .iter()
        .filter_map(|message| {
            let text = message.display()?;
            let text = text.trim();
            (!text.is_empty()).then(|| format!("{}: {}", message.role, truncate(text, 4_000)))
        })
        .collect();
    let keep = limit.clamp(1, 40);
    if messages.len() > keep {
        messages.drain(..messages.len() - keep);
    }
    Ok((summary, messages))
}

pub fn send(from: &str, to: &str, project: &Path, body: &str) -> Result<WorkerMessage> {
    anyhow::ensure!(!from.trim().is_empty(), "sender session id is required");
    anyhow::ensure!(!to.trim().is_empty(), "target session id is required");
    anyhow::ensure!(
        from != to,
        "a session cannot send a worker message to itself"
    );
    let body = body.trim();
    anyhow::ensure!(!body.is_empty(), "worker message must not be empty");
    anyhow::ensure!(
        body.len() <= MAX_BODY_BYTES,
        "worker message exceeds the {MAX_BODY_BYTES}-byte limit"
    );
    // Resolve the target before writing: a durable message to a typo would sit
    // forever and look like a delivery failure.
    let _ = open_session(project, to)
        .with_context(|| format!("no worker session `{to}` in {}", project.display()))?;
    let now = now_secs();
    let message = WorkerMessage {
        id: new_id(),
        from: from.to_string(),
        to: to.to_string(),
        project: std::fs::canonicalize(project).unwrap_or_else(|_| project.to_path_buf()),
        body: body.to_string(),
        created_at: now,
        delivered_at: None,
    };
    update_at(&path(), |state| {
        state.messages.push(message.clone());
        if state.messages.len() > MAX_MESSAGES {
            let remove = state.messages.len() - MAX_MESSAGES;
            state.messages.drain(..remove);
        }
        Ok(message.clone())
    })?;
    Ok(message)
}

pub fn open_session(project: &Path, id: &str) -> Result<SessionLog> {
    if let Ok(log) = SessionLog::open_id(project, id) {
        return Ok(log);
    }
    for worktree in crate::worktree::Worktrees::open().list(project) {
        if let Ok(log) = SessionLog::open_id(Path::new(&worktree.path), id) {
            return Ok(log);
        }
    }
    anyhow::bail!("no worker session `{id}` for {}", project.display())
}

/// Takes and marks messages not yet delivered to a running session. Delivery is
/// at-most-once across processes: a process that crashes after marking may lose
/// one message, while retrying blindly would execute the same instruction twice.
pub fn take_unread(session: &str) -> Result<Vec<WorkerMessage>> {
    update_at(&path(), |state| {
        let now = now_secs();
        let mut taken = Vec::new();
        for message in &mut state.messages {
            if message.to == session && message.delivered_at.is_none() {
                message.delivered_at = Some(now);
                taken.push(message.clone());
            }
        }
        Ok(taken)
    })
}

pub fn messages_for(session: &str, limit: usize) -> Result<Vec<WorkerMessage>> {
    let keep = limit.clamp(1, 100);
    let state = State::load(&path())?;
    let mut messages: Vec<WorkerMessage> = state
        .messages
        .into_iter()
        .filter(|message| message.from == session || message.to == session)
        .collect();
    if messages.len() > keep {
        messages.drain(..messages.len() - keep);
    }
    Ok(messages)
}

pub fn request_worker(
    project: &Path,
    work_item_id: &str,
    title: &str,
    prompt: &str,
    profile: Option<ExecutionProfile>,
) -> Result<WorkerRequest> {
    anyhow::ensure!(!work_item_id.trim().is_empty(), "work item id is required");
    anyhow::ensure!(!title.trim().is_empty(), "worker title is required");
    anyhow::ensure!(!prompt.trim().is_empty(), "worker prompt is required");
    let request = WorkerRequest {
        id: new_id(),
        project: std::fs::canonicalize(project).unwrap_or_else(|_| project.to_path_buf()),
        work_item_id: work_item_id.to_string(),
        title: title.trim().to_string(),
        prompt: prompt.trim().to_string(),
        profile,
        created_at: now_secs(),
        claimed_at: None,
        run_id: None,
        error: None,
    };
    update_at(&path(), |state| {
        state.requests.push(request.clone());
        if state.requests.len() > 256 {
            let finished = state
                .requests
                .iter()
                .position(|request| request.claimed_at.is_some())
                .unwrap_or(0);
            state.requests.remove(finished);
        }
        Ok(request.clone())
    })
}

/// Claims unstarted requests for one dispatcher. A request is claimed in the
/// same locked write that reads it, so two desktop windows cannot start the
/// same worker.
pub fn claim_worker_requests() -> Result<Vec<WorkerRequest>> {
    update_at(&path(), |state| {
        let now = now_secs();
        let mut claimed = Vec::new();
        for request in &mut state.requests {
            if request.claimed_at.is_none() {
                request.claimed_at = Some(now);
                claimed.push(request.clone());
            }
        }
        Ok(claimed)
    })
}

pub fn finish_worker_request(id: &str, run_id: Option<u64>, error: Option<&str>) -> Result<()> {
    update_at(&path(), |state| {
        if let Some(request) = state.requests.iter_mut().find(|request| request.id == id) {
            request.run_id = run_id;
            request.error = error.map(str::to_string);
            request.claimed_at.get_or_insert_with(now_secs);
        }
        Ok(())
    })
}

fn worker_status(modified_at: u64) -> String {
    let age = now_secs().saturating_sub(modified_at);
    if age < 90 {
        "active".to_string()
    } else if age < 3_600 {
        "recent".to_string()
    } else {
        "idle".to_string()
    }
}

impl State {
    fn load(path: &Path) -> Result<Self> {
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .with_context(|| format!("parsing worker messages at {}", path.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self {
                version: 1,
                messages: Vec::new(),
                requests: Vec::new(),
            }),
            Err(error) => Err(error).with_context(|| format!("reading {}", path.display())),
        }
    }
}

fn update_at<T>(path: &Path, update: impl FnOnce(&mut State) -> Result<T>) -> Result<T> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))?;
    lock.lock()?;
    let mut state = State::load(path)?;
    state.version = 1;
    let answer = update(&mut state)?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, serde_json::to_vec_pretty(&state)?)?;
    fs::rename(&temp, path)?;
    Ok(answer)
}

fn truncate(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let end = text
        .char_indices()
        .take_while(|(index, _)| *index < max)
        .map(|(index, ch)| index + ch.len_utf8())
        .last()
        .unwrap_or(0);
    format!("{}…", &text[..end])
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn new_id() -> String {
    let mut bytes = [0u8; 8];
    let _ = getrandom::getrandom(&mut bytes);
    format!(
        "{:x}-{}",
        now_secs(),
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "oxide-workers-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_message_is_delivered_once_and_then_kept_in_history() {
        let dir = temp("messages");
        let store = dir.join("messages.json");
        let message = WorkerMessage {
            id: "m1".into(),
            from: "a".into(),
            to: "b".into(),
            project: dir.clone(),
            body: "please verify".into(),
            created_at: 1,
            delivered_at: None,
        };
        update_at(&store, |state| {
            state.messages.push(message.clone());
            Ok(())
        })
        .unwrap();
        let taken = update_at(&store, |state| {
            let now = 2;
            let mut out = Vec::new();
            for message in &mut state.messages {
                if message.to == "b" && message.delivered_at.is_none() {
                    message.delivered_at = Some(now);
                    out.push(message.clone());
                }
            }
            Ok(out)
        })
        .unwrap();
        assert_eq!(taken.len(), 1);
        let again = update_at(&store, |state| {
            Ok(state
                .messages
                .iter()
                .filter(|message| message.to == "b" && message.delivered_at.is_none())
                .cloned()
                .collect::<Vec<_>>())
        })
        .unwrap();
        assert!(again.is_empty());
        fs::remove_dir_all(dir).unwrap();
    }
}

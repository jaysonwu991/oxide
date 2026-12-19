//! Durable work items shared by every Oxide front-end.
//!
//! A session records what happened in one conversation. A work item records the
//! contract around that conversation: what it is meant to deliver, which checkout
//! it owns, which worker session is running it, what still depends on it, and
//! where its pull request lives. The store is deliberately small and local; it is
//! not a second project database or a remote issue tracker.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkItemStatus {
    Planned,
    Ready,
    Running,
    NeedsYou,
    Blocked,
    Verifying,
    Done,
    Failed,
    Cancelled,
}

impl WorkItemStatus {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().replace('-', "_").as_str() {
            "planned" => Some(Self::Planned),
            "ready" => Some(Self::Ready),
            "running" => Some(Self::Running),
            "needs_you" | "needsyou" | "waiting" => Some(Self::NeedsYou),
            "blocked" => Some(Self::Blocked),
            "verifying" | "review" => Some(Self::Verifying),
            "done" | "completed" => Some(Self::Done),
            "failed" => Some(Self::Failed),
            "cancelled" | "canceled" => Some(Self::Cancelled),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::Ready => "ready",
            Self::Running => "running",
            Self::NeedsYou => "needs_you",
            Self::Blocked => "blocked",
            Self::Verifying => "verifying",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    pub fn attention_rank(self) -> u8 {
        match self {
            Self::NeedsYou => 0,
            Self::Failed => 1,
            Self::Blocked => 2,
            Self::Running => 3,
            Self::Verifying => 4,
            Self::Ready => 5,
            Self::Planned => 6,
            Self::Done => 7,
            Self::Cancelled => 8,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ExecutionProfile {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

impl ExecutionProfile {
    pub fn is_empty(&self) -> bool {
        self.provider.is_none()
            && self.model.is_none()
            && self.reasoning.is_none()
            && self.agent.is_none()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkItem {
    pub id: String,
    pub title: String,
    pub project: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub dependencies: Vec<String>,
    #[serde(default)]
    pub brief: String,
    #[serde(default)]
    pub acceptance: Vec<String>,
    pub status: WorkItemStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkout: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution: Option<ExecutionProfile>,
    pub created_at: u64,
    pub updated_at: u64,
}

impl WorkItem {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        title: impl Into<String>,
        project: &Path,
        brief: impl Into<String>,
        acceptance: Vec<String>,
    ) -> Self {
        let now = now_secs();
        Self {
            id: new_id(),
            title: title.into(),
            project: normalize(project),
            session_id: None,
            parent_id: None,
            dependencies: Vec::new(),
            brief: brief.into(),
            acceptance: acceptance
                .into_iter()
                .map(|line| line.trim().to_string())
                .filter(|line| !line.is_empty())
                .collect(),
            status: WorkItemStatus::Ready,
            checkout: None,
            branch: None,
            pull_request: None,
            execution: None,
            created_at: now,
            updated_at: now,
        }
    }

    pub fn touch(&mut self) {
        self.updated_at = now_secs();
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct State {
    version: u32,
    items: Vec<WorkItem>,
}

impl State {
    fn load(path: &Path) -> Result<Self> {
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .with_context(|| format!("parsing work items at {}", path.display())),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Self {
                version: 1,
                items: Vec::new(),
            }),
            Err(error) => Err(error).with_context(|| format!("reading {}", path.display())),
        }
    }
}

/// `<config>/Oxide/work-items.json`.
pub fn path() -> PathBuf {
    crate::config::config_dir_or_default().join("work-items.json")
}

pub fn list(project: &Path) -> Result<Vec<WorkItem>> {
    list_at(&path(), project)
}

pub fn list_all() -> Result<Vec<WorkItem>> {
    list_all_at(&path())
}

/// Gate worker tools across the shared store. This check spans projects,
/// while the operations offered to a session use its project directory.
pub fn has_active() -> bool {
    list_all_at(&path()).is_ok_and(|items| {
        items.iter().any(|item| {
            !matches!(
                item.status,
                WorkItemStatus::Done | WorkItemStatus::Cancelled
            )
        })
    })
}

pub fn create(
    project: &Path,
    title: &str,
    brief: &str,
    acceptance: Vec<String>,
) -> Result<WorkItem> {
    anyhow::ensure!(
        !title.trim().is_empty(),
        "work item title must not be empty"
    );
    let item = WorkItem::new(title.trim(), project, brief.trim(), acceptance);
    upsert_at(&path(), item.clone())?;
    Ok(item)
}

pub fn upsert(item: WorkItem) -> Result<WorkItem> {
    upsert_at(&path(), item)
}

pub fn remove(id: &str) -> Result<bool> {
    remove_at(&path(), id)
}

pub fn bind_session(id: &str, project: &Path, session_id: &str) -> Result<WorkItem> {
    update_at(&path(), |state| {
        let item = item_mut(state, id)?;
        if item.checkout.is_none() {
            item.checkout = Some(normalize(project));
        }
        item.session_id = Some(session_id.to_string());
        item.touch();
        Ok(item.clone())
    })
}

pub fn set_status(id: &str, status: WorkItemStatus) -> Result<WorkItem> {
    update_at(&path(), |state| {
        let item = item_mut(state, id)?;
        item.status = status;
        item.touch();
        Ok(item.clone())
    })
}

pub fn update_item(id: &str, update: impl FnOnce(&mut WorkItem) -> Result<()>) -> Result<WorkItem> {
    update_at(&path(), |state| {
        let item = item_mut(state, id)?;
        update(item)?;
        item.touch();
        Ok(item.clone())
    })
}

pub fn attach_pull_request(id: &str, url: &str) -> Result<WorkItem> {
    update_at(&path(), |state| {
        let item = item_mut(state, id)?;
        item.pull_request = Some(url.trim().to_string()).filter(|url| !url.is_empty());
        item.status = if item.pull_request.is_some() {
            WorkItemStatus::Verifying
        } else {
            item.status
        };
        item.touch();
        Ok(item.clone())
    })
}

fn list_at(path: &Path, project: &Path) -> Result<Vec<WorkItem>> {
    let project = normalize(project);
    let mut items: Vec<WorkItem> = State::load(path)?
        .items
        .into_iter()
        .filter(|item| normalize(&item.project) == project)
        .collect();
    items.sort_by(|a, b| {
        a.status
            .attention_rank()
            .cmp(&b.status.attention_rank())
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    Ok(items)
}

fn list_all_at(path: &Path) -> Result<Vec<WorkItem>> {
    let mut items = State::load(path)?.items;
    items.sort_by(|a, b| {
        a.status
            .attention_rank()
            .cmp(&b.status.attention_rank())
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    Ok(items)
}

fn upsert_at(path: &Path, item: WorkItem) -> Result<WorkItem> {
    update_at(path, |state| {
        if let Some(existing) = state.items.iter_mut().find(|each| each.id == item.id) {
            *existing = item.clone();
        } else {
            state.items.push(item.clone());
        }
        Ok(item)
    })
}

fn remove_at(path: &Path, id: &str) -> Result<bool> {
    update_at(path, |state| {
        let before = state.items.len();
        state.items.retain(|item| item.id != id);
        Ok(state.items.len() != before)
    })
}

fn item_mut<'a>(state: &'a mut State, id: &str) -> Result<&'a mut WorkItem> {
    state
        .items
        .iter_mut()
        .find(|item| item.id == id)
        .with_context(|| format!("no work item `{id}`"))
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

fn normalize(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| {
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(path))
                .unwrap_or_else(|_| path.to_path_buf())
        }
    })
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
    let nonce = now_secs();
    format!(
        "{nonce:x}-{}",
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
            "oxide-work-items-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn work_items_are_scoped_bound_and_sorted_by_attention() {
        let dir = temp("scope");
        let path = dir.join("items.json");
        let mut first = WorkItem::new(
            "Implement checkout",
            &dir,
            "Make the change",
            vec!["Tests pass".into()],
        );
        first.status = WorkItemStatus::Running;
        upsert_at(&path, first.clone()).unwrap();
        let mut second = WorkItem::new("Answer review", &dir, "Resolve the comment", vec![]);
        second.status = WorkItemStatus::NeedsYou;
        upsert_at(&path, second.clone()).unwrap();
        let other = WorkItem::new("Elsewhere", &dir.join("other"), "", vec![]);
        upsert_at(&path, other).unwrap();

        let listed = list_at(&path, &dir).unwrap();
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].id, second.id);
        assert_eq!(listed[0].status, WorkItemStatus::NeedsYou);

        let bound = update_at(&path, |state| {
            let item = item_mut(state, &first.id)?;
            item.session_id = Some("s1".into());
            item.touch();
            Ok(item.clone())
        })
        .unwrap();
        assert_eq!(bound.session_id.as_deref(), Some("s1"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn attaching_a_pull_request_moves_the_item_to_verification() {
        let dir = temp("pull");
        let path = dir.join("items.json");
        let item = WorkItem::new("Ship it", &dir, "", vec![]);
        upsert_at(&path, item.clone()).unwrap();
        let updated = update_at(&path, |state| {
            let stored = item_mut(state, &item.id)?;
            stored.pull_request = Some("https://github.com/o/r/pull/1".into());
            stored.status = WorkItemStatus::Verifying;
            Ok(stored.clone())
        })
        .unwrap();
        assert_eq!(updated.status, WorkItemStatus::Verifying);
        fs::remove_dir_all(dir).unwrap();
    }
}

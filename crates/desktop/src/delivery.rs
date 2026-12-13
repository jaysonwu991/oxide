//! The final delivery step after review: commit the staged change, push its
//! branch and open a draft pull request.
//!
//! This deliberately operates only on what the user staged. Oxide's review pane
//! owns path and hunk staging; delivery must not broaden that choice with a
//! blanket `git add`.

use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::path::Path;
use std::process::{Command, Output};

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Delivery {
    pub branch: String,
    pub commit: String,
    pub pull_request: Option<String>,
    pub pushed: bool,
}

pub fn commit_push_and_open_draft(
    project: &Path,
    title: &str,
    body: &str,
    branch: Option<&str>,
    draft: bool,
) -> Result<Delivery> {
    let title = title.trim();
    if title.is_empty() {
        bail!("a commit and pull request title is required");
    }
    ensure_staged(project)?;
    let current = git_text(project, &["branch", "--show-current"])?;
    if current.is_empty() {
        bail!("the checkout has a detached HEAD; create or switch to a branch before delivery");
    }
    if let Some(requested) = branch.map(str::trim).filter(|branch| !branch.is_empty()) {
        if requested != current {
            bail!(
                "the delivery branch `{requested}` is not checked out; switch to that branch first (current: `{current}`)"
            );
        }
    }
    if Some(current.as_str()) == default_branch(project).as_deref() {
        bail!(
            "refusing to deliver from the default branch `{current}`; use a task worktree or create a feature branch first"
        );
    }

    run(project, &["commit", "-m", title])?;
    let commit = git_text(project, &["rev-parse", "--short", "HEAD"])?;
    run(project, &["push", "-u", "origin", "HEAD"])?;

    let existing = command_text(
        project,
        "gh",
        &["pr", "view", "--json", "url", "--jq", ".url"],
    );
    let pull_request = if existing
        .as_deref()
        .is_some_and(|url| !url.trim().is_empty())
    {
        existing
    } else {
        let mut args = vec![
            "pr",
            "create",
            "--head",
            current.as_str(),
            "--title",
            title,
            "--body",
            body,
        ];
        if draft {
            args.push("--draft");
        }
        Some(
            command_text(project, "gh", &args)
                .and_then(|text| last_url(&text))
                .context(
                    "the change is committed and pushed, but `gh pr create` did not return a pull request URL",
                )?,
        )
    };
    Ok(Delivery {
        branch: current,
        commit,
        pull_request,
        pushed: true,
    })
}

pub fn staged_ready(project: &Path) -> Result<bool> {
    let output = Command::new("git")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(project)
        .args(["diff", "--cached", "--quiet"])
        .status()
        .context("checking staged changes")?;
    Ok(!output.success())
}

fn ensure_staged(project: &Path) -> Result<()> {
    if !staged_ready(project)? {
        bail!("there are no staged changes to commit");
    }
    Ok(())
}

fn default_branch(project: &Path) -> Option<String> {
    git_text(
        project,
        &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    )
    .ok()
    .and_then(|branch| branch.rsplit('/').next().map(str::to_string))
}

fn git_text(project: &Path, args: &[&str]) -> Result<String> {
    succeed(
        Command::new("git")
            .arg("--no-optional-locks")
            .arg("-C")
            .arg(project)
            .args(args)
            .output()
            .context("running git")?,
    )
}

fn run(project: &Path, args: &[&str]) -> Result<String> {
    succeed(
        Command::new("git")
            .arg("--no-optional-locks")
            .arg("-C")
            .arg(project)
            .args(args)
            .output()
            .context("running git")?,
    )
}

fn command_text(project: &Path, program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program)
        .current_dir(project)
        .args(args)
        .output()
        .ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn succeed(output: Output) -> Result<String> {
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).trim().to_string());
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    bail!(if stderr.is_empty() { stdout } else { stderr })
}

fn last_url(text: &str) -> Option<String> {
    text.split_whitespace()
        .rev()
        .find(|word| word.starts_with("https://") || word.starts_with("http://"))
        .map(|word| {
            word.trim_matches(|ch: char| matches!(ch, '(' | ')' | '[' | ']' | '<' | '>' | '.'))
                .to_string()
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_last_request_url_wins_the_trailing_sentence_punctuation() {
        assert_eq!(
            last_url("Created PR https://github.com/o/r/pull/9.").as_deref(),
            Some("https://github.com/o/r/pull/9")
        );
    }
}

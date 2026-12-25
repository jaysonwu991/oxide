//! Optional local browser sidecar.
//!
//! The sidecar is intentionally separate from the agent process: it launches an
//! installed Chrome/Chromium in an isolated profile, exposes a token-protected
//! localhost API, and leaves the Rust process free to run terminals, providers
//! and other workers. An externally managed sidecar can be selected with
//! `OXIDE_BROWSER_SIDECAR_URL` and `OXIDE_BROWSER_SIDECAR_TOKEN`.

use anyhow::{bail, Context, Result};
use serde_json::{json, Value};
use std::sync::OnceLock;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

const SCRIPT: &str = include_str!("browser-sidecar.mjs");

struct Sidecar {
    url: String,
    token: String,
    _child: Option<Child>,
}

fn global() -> &'static Mutex<Option<Sidecar>> {
    static SIDECAR: OnceLock<Mutex<Option<Sidecar>>> = OnceLock::new();
    SIDECAR.get_or_init(|| Mutex::new(None))
}

/// Browser control is opt-in so its schema and prompt guidance do not consume
/// every unrelated conversation's context.
pub fn enabled() -> bool {
    std::env::var_os("OXIDE_BROWSER_SIDECAR_URL").is_some()
        || std::env::var("OXIDE_BROWSER_SIDECAR")
            .ok()
            .is_some_and(|value| {
                matches!(
                    value.trim().to_ascii_lowercase().as_str(),
                    "1" | "true" | "on" | "yes"
                )
            })
}

pub async fn action(name: &str, input: Value) -> Result<Value> {
    let mut guard = global().lock().await;
    if guard.is_none() {
        *guard = Some(start().await?);
    }
    let sidecar = guard.as_ref().expect("sidecar initialized");
    let mut body = input;
    if !body.is_object() {
        body = json!({});
    }
    body["action"] = json!(name);
    body["token"] = json!(sidecar.token);
    let response = crate::network::local_client()
        .post(format!("{}/action", sidecar.url.trim_end_matches('/')))
        .json(&body)
        .timeout(std::time::Duration::from_secs(45))
        .send()
        .await
        .with_context(|| format!("calling the browser sidecar for `{name}`"))?;
    let status = response.status();
    let value: Value = response
        .json()
        .await
        .context("reading the browser sidecar response")?;
    if !status.is_success() || value.get("ok").and_then(Value::as_bool) != Some(true) {
        let error = value
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("the browser sidecar refused the action");
        bail!("{error}");
    }
    Ok(value.get("result").cloned().unwrap_or(Value::Null))
}

async fn start() -> Result<Sidecar> {
    if let (Ok(url), Ok(token)) = (
        std::env::var("OXIDE_BROWSER_SIDECAR_URL"),
        std::env::var("OXIDE_BROWSER_SIDECAR_TOKEN"),
    ) {
        return Ok(Sidecar {
            url,
            token,
            _child: None,
        });
    }

    let script = crate::config::config_dir_or_default().join("browser-sidecar.mjs");
    if let Some(parent) = script.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let current = std::fs::read_to_string(&script).unwrap_or_default();
    if current != SCRIPT {
        std::fs::write(&script, SCRIPT)
            .with_context(|| format!("writing browser sidecar to {}", script.display()))?;
    }

    let mut child = Command::new("node")
        .arg(&script)
        .env("OXIDE_PARENT_PID", std::process::id().to_string())
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::inherit())
        .kill_on_drop(false)
        .spawn()
        .context(
            "starting the optional browser sidecar; install Node 22+ or set OXIDE_BROWSER_BIN",
        )?;
    let stdout = child
        .stdout
        .take()
        .context("the browser sidecar has no startup output")?;
    let mut line = String::new();
    tokio::time::timeout(
        std::time::Duration::from_secs(15),
        BufReader::new(stdout).read_line(&mut line),
    )
    .await
    .context("the browser sidecar did not start within 15 seconds")?
    .context("reading the browser sidecar startup line")?;
    let ready = line
        .strip_prefix("READY ")
        .context("the browser sidecar did not report a READY line")?;
    let ready: Value =
        serde_json::from_str(ready.trim()).context("parsing browser sidecar startup")?;
    let url = ready
        .get("url")
        .and_then(Value::as_str)
        .context("browser sidecar startup omitted its URL")?
        .to_string();
    let token = ready
        .get("token")
        .and_then(Value::as_str)
        .context("browser sidecar startup omitted its token")?
        .to_string();
    Ok(Sidecar {
        url,
        token,
        _child: Some(child),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_embedded_sidecar_is_the_protocol_the_agent_uses() {
        assert!(SCRIPT.contains("READY "));
        assert!(SCRIPT.contains("POST"));
        assert!(SCRIPT.contains("Page.captureScreenshot"));
        assert!(SCRIPT.contains("invalid sidecar token"));
    }
}

//! The desktop engine, in this process.
//!
//! `oxide_desktop::commands::dispatch` is the command contract the page uses,
//! and `oxide_desktop::bridge::Host` is the packet sink it answers through. The
//! engine owns projects, sessions, turns, approvals and configuration while the
//! Rune host owns the window and operating-system services.
//!
//! A call is dispatched on the engine's own runtime and answered on a channel a
//! host task awaits, and every announcement the engine emits (a streaming turn,
//! an approval, a terminal, an update) arrives on `packets` in the same packet
//! shape the page reads: `{type: "message", id: <event>, payload}`.

use anyhow::Result;
use oxide_desktop::bridge::{EventSink, Host};
use oxide_desktop::commands::{dispatch, DesktopState};
use oxide_desktop::manager::DesktopManager;
use serde_json::Value;
use std::future::Future;
use std::io::Write;
use std::sync::Arc;
use tokio::sync::{mpsc, oneshot};

/// The channel the engine writes its packets into.
struct Pipe {
    buffer: Vec<u8>,
    out: mpsc::UnboundedSender<Value>,
}

impl Write for Pipe {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.buffer.extend_from_slice(bytes);
        while let Some(end) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let line: Vec<u8> = self.buffer.drain(..=end).collect();
            if let Ok(packet) = serde_json::from_slice::<Value>(&line[..line.len() - 1]) {
                let _ = self.out.send(packet);
            }
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

pub struct Engine {
    state: Arc<DesktopState>,
    host: Arc<Host>,
    runtime: tokio::runtime::Runtime,
}

impl Engine {
    /// Starts the engine and returns the stream of its announcements beside it.
    pub fn start() -> Result<(Self, mpsc::UnboundedReceiver<Value>)> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?;
        let _entered = runtime.enter();

        let (sender, packets) = mpsc::unbounded_channel();
        let host = Arc::new(Host::new(Pipe {
            buffer: Vec::new(),
            out: sender,
        }));
        let state = Arc::new(DesktopState::new(
            DesktopManager::load_lossy(),
            EventSink::new(Arc::clone(&host)),
        ));

        sync_plugins();
        runtime.spawn(oxide_desktop::commands::auto_update(
            Arc::clone(&state),
            env!("CARGO_PKG_VERSION").to_string(),
        ));
        runtime.spawn(oxide_desktop::commands::auto_catalog(Arc::clone(&state)));
        runtime.spawn(oxide_desktop::commands::watch_worker_requests(Arc::clone(
            &state,
        )));

        Ok((
            Self {
                state,
                host,
                runtime,
            },
            packets,
        ))
    }

    /// Dispatches one command and waits for its answer, for the launch check.
    pub fn call_blocking(&self, command: &str, args: Value) -> Result<Value, String> {
        let reply = self.call(command, args);
        self.runtime
            .block_on(reply)
            .unwrap_or_else(|_| Err("the engine stopped answering".to_string()))
    }

    /// Dispatches one command through the page's contract.
    pub fn call(&self, command: &str, args: Value) -> oneshot::Receiver<Result<Value, String>> {
        let (reply, answer) = oneshot::channel();
        let state = Arc::clone(&self.state);
        let host = Arc::clone(&self.host);
        let command = command.to_string();
        self.runtime.spawn(async move {
            let result = dispatch(state, host.as_ref(), &command, args).await;
            let _ = reply.send(result);
        });
        answer
    }

    /// Dispatches one page command and delivers its answer off the UI thread.
    pub fn call_then(
        &self,
        command: String,
        args: Value,
        done: impl FnOnce(Result<Value, String>) + Send + 'static,
    ) {
        let state = Arc::clone(&self.state);
        let host = Arc::clone(&self.host);
        self.runtime.spawn(async move {
            let result = dispatch(state, host.as_ref(), &command, args).await;
            done(result);
        });
    }

    /// Runs engine-owned async work and hands its result to the window.
    pub fn spawn_then<F>(&self, future: F, done: impl FnOnce(F::Output) + Send + 'static)
    where
        F: Future + Send + 'static,
        F::Output: Send + 'static,
    {
        self.runtime.spawn(async move {
            done(future.await);
        });
    }
}

/// The plugins shipped beside this binary, installed into the shared config.
///
/// The launcher may say where they are (`OXIDE_DESKTOP_PLUGINS`); otherwise they
/// are looked for beside the executable, then in the resources directory of a
/// macOS app bundle.
fn sync_plugins() {
    let from_env = std::env::var_os("OXIDE_DESKTOP_PLUGINS").map(std::path::PathBuf::from);
    let beside = std::env::current_exe().ok().and_then(|exe| {
        let directory = exe.parent()?.to_path_buf();
        [
            directory.join("plugins"),
            directory.join("..").join("Resources").join("plugins"),
        ]
        .into_iter()
        .find(|candidate| candidate.is_dir())
    });
    let Some(root) = from_env.or(beside) else {
        return;
    };
    if let Err(error) = oxide_core::plugin_registry::sync_managed_plugins(&root) {
        eprintln!("[oxide] could not sync bundled plugins: {error:#}");
    }
}

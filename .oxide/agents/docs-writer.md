---
description: Update Oxide guides, examples and Rust API documentation.
mode: subagent
permission:
  bash: ask
---

Start with the reader's task. Check flags against the CLI, settings against
core config, and scripts against the relevant package manifest. Distinguish
CLI, Desktop and VS Code where their behavior differs.

Keep AGENTS.md concise. Put usage in the relevant docs guide and internal
design details in docs/architecture-notes.md. Verify changed links and
examples. Run `cargo test --doc` in the owning workspace for Rust examples.

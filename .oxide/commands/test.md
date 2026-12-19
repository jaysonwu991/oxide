---
description: Run scoped Rust, Desktop UI or VS Code tests and explain failures.
agent: build
---

Default to `cargo test` at the root. For Desktop Rust tests, use
`cargo test` in `crates/desktop`. Apply requested Cargo filters once.
For Desktop UI, run `node crates/desktop/check-app.mjs` and any relevant
specialized checks from the root. For VS Code, run `pnpm test` in
`editors/vscode`.

Report counts where available. Distinguish setup failures from failed
assertions and identify the smallest reproduction for each distinct failure.

User scope and options: $ARGUMENTS

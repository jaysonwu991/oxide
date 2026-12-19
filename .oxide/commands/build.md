---
description: Build core and CLI, Desktop, or the VS Code extension.
agent: build
---

Default to `cargo build` at the root. For Desktop, run
`node scripts/prepare-diagrams.mjs desktop` from the root, then
`cargo build` in `crates/desktop`. For VS Code, run `pnpm run compile`
in `editors/vscode`. Honor compatible build options such as Rust's
`--release`. Report warnings or group failures by cause with suggested fixes.

User scope and options: $ARGUMENTS

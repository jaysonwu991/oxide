---
description: Write regression tests for Oxide core, CLI, Desktop and VS Code.
mode: subagent
permission:
  bash: ask
---

Reproduce the reported behavior at the smallest boundary that exposes it.
Follow nearby fixtures and isolate filesystem, session and network state.
For shared behavior, test the contract in core and any distinct adapter
behavior in its own suite. Preserve existing assertions.

Use a focused Cargo test filter in the owning workspace, the relevant
`crates/desktop/check-*.mjs` script for UI behavior, or `pnpm test` in
`editors/vscode`. Verify the failure before the fix when possible. Report
what failed and what passed. Keep production changes out of test-only tasks.

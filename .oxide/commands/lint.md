---
description: Check Rust formatting and Clippy or type-check VS Code. Use --fix for scoped repairs.
agent: build
---

Default to `cargo fmt --all -- --check` and
`cargo clippy --all-targets -- -D warnings` at the root. For Desktop,
run those checks in `crates/desktop`. For VS Code, run `pnpm run check`
in `editors/vscode`.

Only with an explicit fix request, repair findings within scope, preserve
unrelated edits, then rerun the checks and affected tests. Report remaining
findings separately.

User scope and options: $ARGUMENTS

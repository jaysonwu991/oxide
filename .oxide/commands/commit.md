---
description: Commit staged changes or a clearly scoped selection.
agent: build
---

Inspect `git status --short`, `git diff --cached` and `git diff`. Default to
the staged changes. If the index is empty, inspect relevant untracked files
and stage only the requested paths or hunks. If scope is ambiguous or the
index includes unrelated work, pause for clarification. Preserve other edits.

Check the final staged diff for secrets and build output. Stop if either
is present or if the diff is empty. Run `git diff --cached --check`, then
commit on success using a concise conventional message consistent with
recent history. Show `git log -1 --stat` and remaining changes. Do not push.

User scope and options: $ARGUMENTS

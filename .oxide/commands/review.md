---
description: Review local changes or use /review staged for the index alone.
---

Review without editing. For a leading `staged` option, use
`git diff --cached` and read the index version of partially staged files
with `git show :path`. Stop if nothing is staged. Otherwise inspect
`git status --short`, staged and unstaged diffs, and relevant new files.
When paths are specified, scope the initial diffs to those paths. Follow
references outside that scope when needed to verify a finding.

Apply any requested focus. Check correctness, security, error handling and
regression coverage. Rank actionable findings by severity. Include a path,
line and concrete failure scenario for each. If none, say so. State any
validation gaps.

User scope and options: $ARGUMENTS

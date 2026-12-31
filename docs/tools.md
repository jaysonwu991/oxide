# Tools

The tools the agent can call, their parameters, and the limits their results are
subject to.

Built-in file and shell tools are `read`, `write`, `edit`, `bash`, `grep`,
`find`, `ls`, and `webfetch`. [Agent tools](#agent-tools) depend on the
session, loaded resources and front-end capabilities.

Enabled MCP servers connect in the background. `tool_search` discovers
matching `<server>__<tool>` schemas for the next model call. `mcp_load` connects or
retries a particular server while keeping its catalog deferred. `tool_search` is
declared only while an enabled server has a deferred tool to find. A server's
`exposure` (or a tool's `toolExposure` entry) can declare tools directly instead,
or hide them from the model entirely — see
[MCP servers](cli.md#tool-exposure).

A remote MCP request rejected with HTTP 404 while carrying a session ID clears
that ID, initializes a new session, and retries the request once. A second
rejection is reported. A transient status (408, 429, 5xx) is replayed twice for
other requests, but never for `tools/call`, whose side effects may already have
happened. Tool calls are also not replayed on connection errors or timeouts.
Failures retain the underlying diagnostic and advise inspecting target state
before a manual retry;
a JSON-RPC request ID is not an idempotency guarantee. Timeouts are not replayed
for other methods either, because they cannot say whether the server acted.
A server's `timeout` (seconds, default 60) bounds one request.

| Tool | Parameters |
| --- | --- |
| `read` | `path`, `offset?` (1-based), `limit?` (default 500 display lines, maximum 2,000), `fresh?` (force full content for a repeated range) |
| `write` | `path`, `content` |
| `edit` | `path`, `edits: [{ oldText, newText }]` |
| `bash` | `command`, `timeout?` in milliseconds (default 120000, or 600000 for recognized build, test and lint commands) |
| `grep` | `pattern` (regex or literal), `path?`, `glob?`, `ignoreCase?`, `literal?`, `context?`, `limit?` |
| `find` | `pattern`, `path?`, `limit?` |
| `ls` | `path?`, `limit?` |
| `webfetch` | `url`, `format?` (`markdown` default, `text`, or raw `html`) |
| `tool_search` | `query`, `limit?` (default 8, maximum 64), `replace?` (default false) |
| `mcp_load` | `server` |
| `list_mcp_resources` | `server?`, `cursor?` |
| `list_mcp_resource_templates` | `server?`, `cursor?` |
| `read_mcp_resource` | `server`, `uri` |

The shell rounds `timeout` up to whole seconds, with a minimum of one second.
MCP server timeouts use seconds directly.

`tool_search` normally adds matches to the current selection, subject to
`maxDeclaredMcpTools`. With `replace: true`, only the new matches remain.
An empty replacement clears the selection. The primary session saves that
choice across restarts.

## Agent tools

Tool filters and the active agent's allowlist can further restrict these tools.

| Tool | When Oxide offers it |
| --- | --- |
| `task` | A subagent is available and the current depth is below two. The main conversation starts at depth zero. |
| `skill` | At least one [skill](ecosystem.md#built-in-work-skills) is loaded in the catalog. |
| `command` | A command or prompt template is available. |
| `memory` | Available by default for cross-session notes. |
| `ask` | The front-end can [answer questions](cli.md#questions-a-skill-asks-the-user), for example an RPC client using `--ask-questions`. |
| `work_item`, `worker` | A top-level run has a session and the shared store has an item whose status is neither `done` nor `cancelled`. |
| `computer_use` | A primary [macOS Desktop turn](desktop.md#computer-use-and-skydive-on-macos) starts with `@computer-use`. |
| `browser` | [Browser control](#work-items-workers-and-the-browser) is enabled. |

### Computer Use actions

See [Try Computer Use in TextEdit](desktop.md#try-computer-use-in-textedit)
for setup and a first test. The tool runs one action per call.

| Action | Arguments and effect |
| --- | --- |
| `apps` | Lists running GUI apps and their process IDs. Refresh after a restart. |
| `screenshot` | Pass `pid`. Returns a JPEG of the app’s top on-screen, normal-layer window at least 100 × 60 logical points, plus its `window` ID. No full-display fallback. |
| `move` | Pass `pid`, `window`, `x` and `y`. Positions this turn’s pointer. With event posting permission it also sends a mouse move to the target PID. |
| `click` | Presses a control or focuses a field. Optional `button` is `left` or `right` and `count` is 1–3. A right click can open an accessible context menu. |
| `drag` | Drag from the starting point to `to_x`, `to_y` within the same window. Requires event posting access, as do repeated clicks. |
| `scroll` | Use the same coordinates and signed `lines` from 1 to 40 in magnitude. Positive steps scroll down on an accessible vertical scrollbar. |
| `type` | Pass `pid` and nonempty `text` of up to 1,000 UTF-16 code units. Replaces the selection in the focused editable field. |
| `key` | Pass `pid` and `key`. Background shortcuts match a Command-letter menu item, including optional `shift+`, `ctrl+` and `alt+` modifiers. |

For `click`, `drag` and `scroll`, pass `pid` and `window` plus both `x` and `y`,
or omit both coordinates to reuse the last successful pointer position in
that window during this turn. A drag leaves the pointer at its destination.

Use the latest screenshot’s `window` for typing and shortcuts too. Oxide checks
that the same window is still on top for that app. Coordinates start at the
top left of the window. Take another screenshot after changing windows.

Background input uses macOS accessibility controls or process-targeted events. With the user's agreement,
`foreground: true` brings the target forward for input. If event posting is
allowed, this mode also supports direct mouse events, keyboard letters,
`return`, `tab`, `space`, `delete`, `escape` and arrows. Per-app permission
alone still uses accessible controls. Verify the result before retrying any
action, especially after a timeout. A request can succeed without the intended
change appearing.

## MCP resources

The three resource tools reach every connected server that advertised the
`resources` capability and is not `hidden`; they are declared only while such a
server is connected, so a session whose servers offer none pays no schemas for
them. `list_mcp_resources` and `list_mcp_resource_templates` return JSON: with a
`server`, one page plus `nextCursor`; without, every page of every server, with
per-server failures in `errors` rather than failing the whole listing. Items are
tagged with the `server` they came from; icons, `_meta` and MCP App pages
(`ui://` URIs, `profile=mcp-app`) are left out because they are a host's UI, not
data. `read_mcp_resource` returns text as text and images as images; other binary
contents are written to a temp file and the path is reported, so `read` can open
them. Resources follow their server's `exposure`: a `hidden` server is not
reached.

## Behavior

`edit` performs targeted text replacement: each `oldText` is matched against the
original file (never incrementally) and must be unique, so a non-unique or
missing match is rejected rather than silently corrupting a file. Matching is
byte-exact first, then tolerates trailing whitespace and the `N|` / `N+|` line numbers
`read` prints. Leading indentation remains significant. Continuation chunks are joined back into their original line in both
the target and replacement. When text has genuinely changed, a closest-region hint
is offered only when it shares meaningful content or a substantial source prefix; blank lines and punctuation
alone do not identify a region. Read the current target before retrying. Line
endings and a leading BOM are preserved.

Each `edit` call changes one file. Send separate calls for different files, omit
replacements whose `oldText` equals `newText`, and merge overlapping changes. A
no-op that is supplied is still validated. If any replacement fails, the entire
batch is rejected without writing anything, including the replacements that
matched. The error names the failures and tells the agent to re-read the correct
file and resend the corrected batch. CLI, Extension and Desktop share these rules.
Pass `edits` as an array of objects, rather than a JSON string. For compatibility,
stringified arrays tolerate trailing commas outside quoted strings; code and
escapes inside `oldText` and `newText` are preserved. A `"key">value`
separator, which models write when they mix this tool's JSON with another
harness's tag syntax, is repaired to `"key":value` outside quoted strings, so
replacement text keeps every character it was given. A stringified batch that
stops before its JSON closes is reported as arguments cut off mid-value, with
the advice to send fewer or smaller replacements (or to use `write` for a
whole-file rewrite), since resending the same call would be cut off at the same
place. `old_text`/`new_text` and
`oldString`/`new_string` are accepted as spellings of the two fields. A
replacement that carries only one of them is rejected naming the missing half:
`oldText` is the exact text to replace (an insertion repeats a unique
neighboring block around the new text), and an empty `newText` deletes the
match. Missing or ambiguous targets
still reject the whole batch after this syntax repair.

A `write` or `edit` that increases the count of U+FFFD replacement characters
is refused as likely encoding corruption. A write compares the full file; an
edit compares each replaced block. Existing characters may be preserved or
removed. Validation happens before creating directories or writing files, and
one refused edit rejects the entire batch. Resend the real characters; deliberate
U+FFFD content can be written with `bash`.

`read`, `ls`, `find`, and `grep` accept absolute paths, so they can inspect files
outside the project without a shell; `ls` marks directories with a trailing `/`
and renders symlink targets as `name -> target`.

A path none of them can find is diagnosed rather than reported as a bare
`No such file or directory`, so the retry has somewhere to go instead of another
blind search. A URL (any `scheme://` address) is named as one and steered to
`webfetch` or to the service's own MCP server or CLI, instead of being joined
onto the project root — whatever the platform made of the address, since Windows
rejects it as a malformed filename rather than as an absent file. Otherwise the
error names the nearest existing paths —
the same name as a directory (`crates/core/src/llm.rs` against the `llm/`
module), the same stem under another extension, or the same name in another
case — from one bounded listing of the parent directory, and falls back to the
deepest directory that does exist when the parent is missing too. `edit` adds
the same hint to the read it failed, alongside its existing pointer to `write`
for new files.

`grep` follows Pi Coding Agent's current tool contract. It searches one file or
directory (`path`, default `.`) and returns matching lines as
`path:line: text`; context rows use `path-line- text`. `glob` is anchored at the
search path (including after a leading `./` is removed), `ignoreCase` changes
case sensitivity, `literal: true` disables regular-expression syntax, and
`context` adds the same number of lines before and after each match. Patterns
are regular expressions by default, and invalid expressions are errors rather
than being silently searched as text.

The default limit is 100 matches. Context rows do not consume that match budget,
and the trailing context after the final allowed match is retained. Only a
further match proves that the result was cut, so a search with exactly the limit
does not emit a limit notice. Long lines are cut to 500 UTF-16 units. Output is
capped at 50 KB like Pi's own tool, with `50.0KB limit reached` appended when
complete rows no longer fit. Results honor ripgrep's `.gitignore` and
hidden-file behavior; ripgrep runs with `--no-config` so a user's global
ripgrep configuration cannot change the tool contract. Base64 path/text fields
and BOM-marked UTF-16 files are decoded as they are in Pi. When ripgrep is
absent, a parallel built-in walker provides the same matching and truncation
semantics and skips binary files. A standalone
shell grep whose pattern, one path, file filters, case mode and context can be
represented faithfully is rewritten to the typed `grep` call
before permissions, events and execution see it, so the transcript paints
`Search` rather than a failed `Command`. Grep's `-A`, `-B`, `-C`,
`--after-context`, `--before-context` and `--context` windows map to the tool's
symmetric `context` argument; a search of one named file is converted too.
Pipes, mutations, expansions and shell-dependent behavior are never discarded:
those commands retain their real shell semantics. A `grep -l` remains a shell
command because Pi's typed `grep` has no filename-only mode. A recursive grep that cannot be
converted (a pipe or script) is not refused: on Unix it runs with `grep` redefined to
skip `node_modules`, `target`, `.git`, `.venv`, `venv`, `dist`, `build` and `vendor`,
and the output notes this. A command that explicitly names one of those
directories runs as written, so its requested scope is not narrowed.

A `read` the platform refuses — macOS keeps the
Desktop, Documents and Downloads folders behind a per-app grant — is reported
with the reason and the grant to give, naming the app the run was started from
and the name that app's own bundle carries (so VS Code, whose bundle is
`Visual Studio Code.app`, is named `Code`), since that is the app the settings
pane lists and not `oxide` itself.

`webfetch` converts HTML to Markdown (`format: "markdown"`, the default),
readable plain text (`format: "text"`), or returns the raw body
(`format: "html"`); the converter is dependency-free and handles headings,
paragraphs, lists, tables, links, images, inline and fenced code, blockquotes,
and HTML entities. A 401 reports that authentication is required; a 403 reports
access denied, which may reflect authentication, permissions or automated-fetch
restrictions. Both point at the service's authenticated CLI or a configured MCP
server. A 429 reports rate limiting and asks the caller to wait before retrying.

`bash` runs the command through a shell with stdin closed and its output
captured, in a terminal of its own rather than the front-end's — a session on
Unix, a console without a window of its own on Windows — so a command that asks
the reader's terminal for an answer of its own — zsh's `compinit` asking whether
to keep an insecure directory, a credential or passphrase prompt, a pager — fails
with the reason in its own output (`compinit: initialization aborted`) instead of
painting its prompt over the interface that started it and reading the keys typed
there. The children that are not commands get the same treatment: an MCP server
and the plugin host.

On Unix, a shell search whose only unsuccessful stages are
`grep`/`rg` returning 1 is a normal empty result. The output retains `[exit: 1]`
and adds `search returned no matches`, while the tool's error flag stays clear.
That holds when the search is the last command of a `;`- or newline-separated
script too, since a shell reports its last command's status: `git status; grep
-q TODO notes.md` is an empty search rather than a failed command, and so is
`node check.mjs >/tmp/s.log 2>&1; echo shell=$?; grep -E '^  fail' /tmp/s.log |
head` — an expansion in an argument and a `&&` half of an earlier command only
decide that command's own word, not which command the status belongs to. An
unsuccessful producer, invalid regex, a failed leading `cd`, or an earlier
command that could hide the last one (a comment, a heredoc, a background `&`, a
`&&`/`||` half that ends the shell with `exit`/`exec`/`set -e`, or a command
word that is itself an expansion) still fails.
An unpiped `git rev-parse --verify <ref>` or `git show-ref --verify <ref>` probe
is a neutral result when the ref is absent: its nonzero exit is kept, the result
is labelled `Git ref not found`, and the frontend does not paint a task failure.
Chained Git commands and other nonzero statuses remain failures.
Condition-style commands likewise keep exit 1 as their answer: `git diff
--quiet`/`--exit-code` (differences present), `git merge-base --is-ancestor`
(not an ancestor), `git check-ignore -q` (not ignored), `test`/`[`, `cmp -s`
(files differ), and `jq -e` (false or null) are neutral and say what the exit
means. Their syntax errors and higher exits remain failures.

The same script reader decides the pending `gh` exits below, so a wait written as
`sleep 270; cd . && gh pr checks 260 2>&1 | tail -12` is still read through the
`gh` command that produced the status.

After the shell exits, stdout and stderr drain concurrently for up to one second.
A background descendant holding either pipe open cannot double that grace period.
On expiry the readers are cancelled and awaited before recovering their spool
files, so buffered output is flushed before its preview is read.

A command's two streams are shown in order under one `[stderr]` marker, and only
when both have content: the marker is the boundary between them, so a command
that wrote nothing to stdout — a failing script whose whole result is its
traceback — is shown without one.

`gh pr checks` exits 8 while its checks are still running, which is a documented
state rather than a failure: no check has reported a failure yet (that is its
exit 1). A `gh pr checks` run — on its own, piped through text filters, or the
last command of a `sleep …; cd … &&` script — that
exits 8 keeps `[exit: 8]`, adds `pull request checks are still pending, not
failed`, and leaves the tool's error flag clear, so the transcript shows a result
instead of a red tool call while CI runs. `gh run view` asked for the logs of a
run that has not finished exits 1 with `is still in progress; logs will be
available`; that is a result too, marked `the run is still in progress, not
failed`. On Unix the pipeline's own stage
statuses have to agree, so an unrelated failing command or a filter that exited 8
is still a failure; Windows has neither `pipefail` nor `PIPESTATUS`, so only an
unpiped run is read this way. Because such a read confirms no outcome, it does
not clear the pull-request entry in the run's Definition-of-Done tracking: the
reminder still asks for the checks to be read again until they report.

Corepack download failures point to installed package managers such as Volta or
local test executables before another download, a version-pin change, or a hook
bypass. Obsolete Jest flags, missing Nx targets and unsupported JSON fields
carry recovery hints that ask for the installed command or project configuration.
When GitHub CLI rejects `--comments` with `--json`, the hint shows how to
include comments in the requested fields, as in `gh pr view 42 --json title,comments`.
The agent saves verified, reusable environment fixes and test commands in memory
with their project and version context.

Shell failures caused by missing `nvm` or `timeout`, absent Git tracking refs,
unsupported grep repetition counts, unclosed quotes,
or selecting a package outside the current Cargo workspace carry a specific
recovery hint, as does a command whose request never completed over the network
— `gh`, `curl` and `git` report a TLS handshake timeout, a reset or a DNS
failure that way, and the hint asks for the same command again rather than for a
repository, authentication or syntax fix. A command that only reads over the
network is also retried once on its own before that hint is returned: `gh` read
commands (`api` without a method or field, `pr view`, `search`, and the like), a
GET-shaped `curl`, and `git ls-remote`, optionally piped through a text filter,
so a transport failure does not cost the run a step, while anything that could
change something is left alone. A standalone compatible recursive `grep` that can
be represented by the search tool runs through its bounded, ignore-aware search
without a failed call and model retry. The result names the substitution, and
the requested path still passes the front-end's project boundary check. A literal
leading `cd` joined by `&&` or a newline and a trailing `2>/dev/null` are also
recognized; the search retains that directory. The pattern is translated out of
grep's own dialect: a basic pattern's `\|`, `\(`, `\)`, `\{`, `\}`, `\+` and
`\?` become the tool's bare operators while its bare `|`, `(`, `)`, `+` and `?`
are escaped back to the literals grep matched, an extended (`-E`) pattern is
already in agreement, GNU's `\<`/`\>` become `\b`, and dots keep their regex
meaning. A translated pattern must still compile, and a back-reference, a group
flag, a bracket expression holding a backslash, or an anchor grep would have
matched literally abandons the restatement rather than searching for something
else. Shell operators are judged outside quotes, so a pattern that contains
`|`, `;` or `#` no longer reads as a pipeline.
Other shell pipelines, redirections, expansions, multiple paths and unsupported options are
never dropped to make a call fit. A recursive `grep` that cannot be converted
runs as written, with generated trees excluded only when the command did not
name one of them itself. Quoted spaces and glob filters are decoded, and `-F` maps to
`literal: true`. `-i` maps to `ignoreCase`, `-l` to the default filename output
mode, `-w` to a pattern wrapped in `\b` boundaries (which turns `-F` text into
an escaped regex instead), `-E`/`-G` select the pattern's dialect, `-I` is a
no-op the tool already applies, and several `--include` filters
that each name an extension become one brace glob (`--include=*.ts
--include=*.tsx` is `*.{ts,tsx}`). A trailing `| head -N` is the search's
`limit`, so a bounded sweep written as a pipeline converts instead of being
run as a shell command; any other downstream command still keeps the pipeline as written.
A grep pointed at several paths is not converted — the tool searches one path
per call and dropping an operand would change the search — so it runs as a
shell command. Several patterns, unsupported matching options, shell
expansions, untranslatable patterns and preceding commands likewise keep their
real shell semantics. A
recursive search scoped to files named one by one
(`grep -rn needle README.md docs/guide.md`) is not a directory sweep and runs
as written. Simple unquoted globs such as `docs/*.md` and
`apps/*/package.json` also run when at least one file matches and every final
match is a regular file. A matched directory (including a symlink to one) keeps
the guard active. Relative globs are checked against the directory reached by
literal preceding `cd` commands; an unknown working directory keeps the guard.
Verification visits at most 4096 directory entries. Recursive `**` globs,
unsupported glob syntax and shell expansions remain guarded. Wildcard matching
uses an iterative scan to avoid exponential recursion on repeated `*` patterns.
It also recognizes option arguments, so a pattern such as
`grep -e -retry file` is not mistaken for a recursive flag.
Repeated-build reminders are conditional: shell commands and other tools may
have changed the inputs since the previous check.

## Output limits

The default preview budget is 2,000 lines or 50 KiB (51,200 bytes), whichever
comes first. MCP tools use the same budget. Some tools have specific limits.

- `read` defaults to 500 display lines. Use the returned `offset` for the next
  page or set `limit: 2000`. The line budget allows an extra continuation hint.
- `write` and `edit` confirmations use 120 lines or 3,000 bytes.
- `grep` applies its own match and byte limits. Context can exceed 2,000 lines,
  and the final byte limit allows another 1 KiB for notices.

`read` splits a line longer than 1 000 characters into continuation chunks
(`offset`/`limit` count those display lines), so an over-long line can be paged
through instead of being cut off.

`bash` keeps the tail so recent errors and the exit status survive. Ordinary
file and directory previews keep the head. Oxide aligns these cuts to a
newline when doing so costs at most half the budget. For a very long line
it can cut at a character boundary instead. A shell search routed through
the bounded `grep` tool uses the search limits.

For an oversized MCP result, Oxide tries to preserve usable JSON first.

1. If the document has a nonempty array, Oxide tries compact JSON. If that
   fits, the full document survives without a truncation marker.
2. Otherwise, Oxide tries to shorten the largest array while preserving
   its surrounding fields. About three quarters of the retained records
   come from the start, rounded up. A marker such as
   `… 659 of 800 records omitted …` identifies the gap.
3. If record elision is unavailable, Oxide keeps both ends of the text.
   A byte-only cut splits the budget evenly. A line cut keeps half the
   lines from each end. If those lines also exceed the byte limit, the
   head gets three quarters of the byte budget and the tail gets the rest.

When output is dropped, the full text is written under `truncated/` in the Oxide
config directory and the result is headed `[truncated: N lines, M bytes; full:
<path>]` (`full:` is left out when nothing could be saved), so the model can
recover the dropped detail without re-running the tool. Set
`OXIDE_TRUNCATION_DIR` to change where those files go; they are retained for
7 days.

The agent applies these limits again after plugin hooks and agent-level tools
(such as `task`), preserving an existing full-output pointer
when the result is already bounded. This prevents those paths from bypassing
the context budget.

A typed MCP authorization failure blocks subsequent calls to every tool on that
connection before making another request. A newly stored, unexpired OAuth token
for the same resource releases the guard without restarting the app. Otherwise,
authorize out of band and reconnect after changing server configuration.

Within a run, three identical failures from the same tool and JSON arguments
stop the run with an error. Changed failures restart the count; successful
state-changing tools clear the history, and successful reads clear their own
failure. Successful polling (including pending CI and empty searches) is not a
failure. This guard does not replace transport retry/backoff for transient errors.

`read` can return a reference to an unchanged earlier read instead of repeating
its contents. Set `fresh: true` to force the full result. Content hashes, read
ranges and retained context determine whether reuse is safe; mutable remote
queries are never cached. This memory lives for one run, but the conversation
outlives it, so a run starts by seeding it from the `read` results the
conversation still holds (the 64 most recent, excluding compacted, failed and
pointer results): a follow-up turn that reads the same unchanged file answers
with the pointer instead of the file again. A candidate is kept only when the
recorded call renders exactly the text the conversation shows, so a file edited
since that read is read again. See [token efficiency settings](configuration.md#token-efficiency-and-run-budgets)
for selective stale-output shortening and active MCP schema limits.

## Concurrency and steering

When the model requests several tools at once, the ones with no side effects
(`read`, `ls`, `find`, `grep`, `webfetch`, `memory`, `skill`) run
concurrently; anything that writes to the workspace, spawns a subagent, or has
unknown remote effects stays sequential. Results are recorded in the model's
original call order. `bash` streams stdout and stderr line by line into the TUI
(and to stderr in `-p` mode) before the final combined output.

While the agent is busy, pressing Enter steers the response being written,
injecting the message before the agent's next model step. Alt+Enter queues the
current input as the next turn after the current response finishes instead. A
`tool.execute.after` plugin can also request termination for the batch
with `output.terminate = true`.

Cancellation interrupts asynchronous tool waits. A cancelled call reports that
its effects may be partial, so inspect the target before retrying; it does not
undo edits. Shell cancellation terminates the process tree. Preview alignment
searches newline bytes before slicing UTF-8, including when the budget falls
inside a Chinese character or emoji.

## Work items, workers and the browser

`work_item` creates, lists and updates durable delivery contracts for the
current project. A record carries its brief, acceptance checks, dependencies,
worker session, checkout, branch, status and pull request. Active records also
appear in the primary session's project context.

`worker` coordinates other persisted sessions in the same project. `create`
adds a child work item and a durable dispatcher request; the desktop claims it,
creates an isolated worktree and starts a persisted worker through the normal
turn scheduler. `list` returns the project's sessions, `read` returns a bounded
transcript excerpt, `send` writes an at-most-8-KiB message to the local mailbox,
`history` reads the message ledger, and `wait` polls for up to 30 seconds for a
worker log to change. A running primary session checks its mailbox between model
steps. Messages are delivered at most once and are marked as coordination input
rather than user-authored text.

For local browser control, install Node.js 22 or later and Chrome or Chromium.
On first use, `browser` runs the sidecar with `node` from `PATH`. To connect
to an existing sidecar, set both `OXIDE_BROWSER_SIDECAR_URL` and
`OXIDE_BROWSER_SIDECAR_TOKEN`.

The actions are `status`, `navigate`, `snapshot`, `click`, `type` and `screenshot`.
The local sidecar uses an isolated temporary profile and a token-protected loopback
endpoint. Browser actions ask for approval by default because they can submit
forms or change remote state. Enable local control with `OXIDE_BROWSER_SIDECAR=1` to keep other tools
available. Using `--tools browser` limits the run to the browser.

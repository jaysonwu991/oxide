# Features

The full feature list. The [README](../README.md) keeps a short summary; this
page is the detail behind it, and the task-by-task guides live in
[cli.md](cli.md), [desktop.md](desktop.md),
and [vscode.md](vscode.md).

## Interfaces

- Interactive TUI (ratatui) plus non-interactive `-p/--print`, `--mode json`
  (JSONL event stream), and `--mode rpc` (JSONL over stdin/stdout) modes. In the
  TUI, `/connect` and `/logout` manage provider credentials.
- **Oxide Desktop** (`crates/desktop`) is the native Rune app: it links the
  desktop engine in-process, manages multiple projects, and shares the CLI's
  configuration and session store. It includes chat tabs, independent drafts
  and runs, streamed Markdown, a Monaco project editor, reviews, worktrees,
  terminals, MCP servers, plugins, and the platform webview's accessibility (see
  [desktop.md](desktop.md)).
- [Computer Use on macOS](desktop.md#computer-use-and-skydive-on-macos)
  lets a Desktop turn inspect the main display and send clicks, scrolls, text
  and shortcuts to a running app. The same menu can open ChatGPT’s Skydive.
- VS Code extension (`editors/vscode`) that drives the same `oxide` binary from
  a chat panel in the activity bar, with editor actions for the selection and
  the CLI's own sessions and configuration (see [vscode.md](vscode.md)).
- Native editing in rendered surfaces: the desktop terminal and both Markdown
  composers handle Edit-menu copy, cut, paste, undo and redo directly. Copying
  from a composer yields Markdown source, terminal copy is selection-only, and
  a selection that crosses between the terminal and transcript remains the
  window's copy.
- Interface language: British English (the default) or Simplified Chinese, chosen
  once for the terminal, desktop app and panel through the shared
  `language` setting, `--language`, `OXIDE_LANG`, `oxide language` or
  `/language` (see [Language](configuration.md#language)).
- Mermaid diagrams: a fenced `mermaid` block in a reply renders as a diagram in
  the desktop app and VS Code panel, following the theme, with its
  source one click away. The terminal keeps the fence as readable code. The repository's
  `atlassian` skill routes Confluence diagrams through native Mermaid or the
  deferred draw.io MCP server, where Mermaid can open as an editable draw.io
  diagram.

## Models and providers

- 35 built-in providers, one table deep: OpenAI-compatible endpoints (OpenAI,
  DeepSeek, Groq, Mistral, xAI, OpenRouter, Together, Fireworks, NVIDIA,
  Perplexity, Z.AI/GLM, Moonshot, Qwen, and more), the Anthropic Messages API
  (Anthropic, MiniMax), Gemini and Vertex AI, Amazon Bedrock, Azure OpenAI,
  GitHub Copilot, GitLab Duo and the Portkey gateway — plus any custom
  OpenAI-compatible endpoint. See [Providers](configuration.md#providers).
- Reasoning effort: `auto` (default), `off`, `minimal`, `low`, `medium`, `high`,
  `xhigh` or `max` — `off` is always accepted as a mode, then the levels the
  active model's own listing advertises (`effort.supported_levels`, as DeepSeek
  returns them), else the levels the remembered pi.dev catalog publishes for it,
  under Pi's rules; a model neither source says reasons offers no selector and is
  left on the provider's own behavior. Cycled in the TUI with Shift+Tab or
  set with `--reasoning` / `OXIDE_REASONING`.
  `auto` uses the provider/model's native behavior; explicit levels map to
  OpenAI-compatible effort, Anthropic adaptive thinking, or legacy extended
  thinking as appropriate.
- Resilient streaming: transient failures (network errors, truncated streams,
  429, and 5xx responses) and a turn that comes back with neither text nor tool
  calls are retried with backoff. A stream that drops after it has already
  emitted part of the reply is retried too — the failed attempt is discarded so
  the retry streams fresh instead of extending the partial text — and only
  after that budget is exhausted do empty or truncated responses and in-band
  stream errors surface as errors instead of silently ending the turn. Text the
  last attempt streamed is kept in the session, so the next message can continue
  from what you already saw.
- Multimodal prompts: attach images, PDFs and text files with `--image` or
  `@path` references, and pass prompt files as `oxide @file "message"`. An image
  no provider takes is converted rather than refused.

## Tools and the agent loop

- Built-in tools under Pi-style names: `read`, `write`, `edit`, `bash`, `grep`,
  `find`, `ls`, `webfetch`. See [tools.md](tools.md).
- Agent-level tools: `task` (subagents), `skill` (on-demand skill loading),
  `command` (model-invoked commands), `memory` (cross-session notes),
  `ask` (a question put to the user by a front-end that can answer it),
  `work_item` (durable scope, acceptance checks, checkout and delivery state),
  and `worker` (queue a worker, list sessions, read transcripts and message
  history, send messages and wait for updates). See [tool availability](tools.md#agent-tools).
- MCP servers over stdio or Streamable HTTP, loaded on demand with automatic
  tool selection, OAuth discovery, and session handling, exposed as
  `<server>__<tool>`. `exposure` and `toolExposure` choose between deferred
  (`tool_search`), directly declared and hidden tools; a project entry with no
  transport turns a user-level server off or narrows it for that project only; a
  server's description and tool count are listed in the system prompt; and
  `timeout` plus replay of transient HTTP statuses keeps a long call from
  failing on a blip. Servers that offer resources are read with
  `list_mcp_resources`, `list_mcp_resource_templates` and `read_mcp_resource`:
  text and images come back as content, other binary data as a temp file path.
- Agent-harness niceties: read-only tool calls in a batch run in parallel while
  preserving model order, `bash` output streams into the UI as it arrives, and
  typing while the agent works can queue or steer it between steps. Enter steers
  the active response while busy; Alt+Enter queues a follow-up for after it.
  A shell grep that the typed search can represent faithfully is routed to
  `grep` before permissions and events, including `-A`/`-B`/`-C` context and
  searches of one named file, so every front-end paints `Search` instead of a
  failed `Command`.
  The shared prompt treats a multi-item request as one change set, so the CLI,
  VS Code extension and desktop app inspect all related code before
  applying independent fixes and reserve broad build/test passes for after the
  last related edit.
- Read-only runs via the tool allowlist, e.g.
  `oxide -t read,grep,find,ls -p "review this"`.
- Tool selection: `--tools`/`-t` allowlists and `--exclude-tools`/`-x` disables
  tools; disabled tools are hidden from the model and refused if requested.

## Coordinated work

- Durable work items bind a title and brief to acceptance checks, dependencies,
  a worker session, checkout, branch, status and pull request. They are stored
  in the shared local config and exposed to the agent through `work_item`, so a
  task keeps its delivery contract across turns and front-ends.
- Persisted sessions can coordinate through a local mailbox. The `worker` tool
  can queue a child work item for an isolated desktop worker, list sibling
  sessions, read their recent turns, send a message and wait for a worker log to
  change. A message sent to a running session is injected between model steps;
  otherwise it waits durably for the next turn.
- Desktop turns are bounded by a configurable concurrency limit. A turn over the
  limit keeps its queue and checkpoint state and reports that it is waiting for
  an execution slot instead of starting every provider stream and shell at once.
- The optional `browser` tool starts a local Chrome/Chromium sidecar on demand,
  using an isolated profile. It supports navigation, page snapshots, selector
  clicks and typing, and screenshots. It is opt-in: set
  `OXIDE_BROWSER_SIDECAR=1`, or name `browser` in `--tools`. An external sidecar can be used with
  `OXIDE_BROWSER_SIDECAR_URL` and `OXIDE_BROWSER_SIDECAR_TOKEN`; `OXIDE_BROWSER_BIN`
  selects a non-standard Chrome executable.
## Evidence-based completion

The system prompt's Definition of Done requires the model to confirm the outcome
of any state-changing action before claiming success — edits on disk and
builds/tests, a raised pull request's own link, posted comments and reviews,
releases, and deployments. Every planned action and check is completed before the
final Summary. A pull request is finished by handing over the URL the forge
printed when it created it, not by a later commit or CI check: its checks can
take a long time to finish, so neither they nor its mergeability are polled or
waited for unless the user asks for the outcome, and no tool call follows that
handoff merely to reconfirm it. A code change made in response to a pull
request or review is not delivered until it is committed and pushed to the branch under
review, so a review reply is held until the fix is pushed and an uncommitted fix
is never reported as an addressed review. A reply goes into the review comment's
own thread (`gh api -X POST
repos/{owner}/{repo}/pulls/<n>/comments/<comment_id>/replies`) rather than as one
general comment on the pull request; `gh pr comment` is for a new top-level
comment. A summary about a pull or merge request names it with a link the user
can click — `[#123](https://github.com/owner/repo/pull/123)`, the URL the forge
CLI printed, not a bare `#123` — beside its state, since the desktop app and the
VS Code panel open a Markdown link in the browser and a terminal links the URL
printed after the label. A commit is named that way too — `[<short sha>](<url>)`
in a report, a reply to a review comment or any other summary — with the URL
the forge reports for that commit rather than a template filled in by hand:
`gh api repos/{owner}/{repo}/commits/<sha> --jq .html_url` answers GitHub's
`https://github.com/owner/repo/commit/<sha>`, and a GitLab project answers its
own `https://gitlab.com/owner/repo/-/commit/<sha>` on whatever domain it lives
on, since a hash on its own is not turned into a link by the forge: a reply
that says which commit addressed a comment carries the link rather than the
hash alone. A run that tries to finish
with unconfirmed edits or unchecked side effects gets one hidden reminder to verify
before it can summarize; a reminder the provider answers with nothing ends the
run with the summary the model already wrote, rather than reporting an empty
response on top of a finished answer. An explicit instruction from the user
outranks those checks: ask for a branch and a patch instead of a pull request and
no link is expected, and the reply says plainly what was left unverified instead.

A separate Scope rule keeps commits limited to the task: blanket staging
(`git add -A`, `git commit -a`) is held until the model reviews the staged files,
so local-only files like `.claude/settings.local.json` stay out of the PR.

## Project configuration and ecosystem

- Project + global ecosystem discovery: instructions, commands, prompt
  templates, agents, skills, MCP servers, and plugins from `.oxide/` (plus the
  Claude Code layout).
- Repository skills include `atlassian` for field-safe Jira edits, incremental
  Confluence updates, full-width pages, and Mermaid-to-draw.io diagrams. Its
  Confluence and Jira references load only for the matching task.
- Plugin hooks (`tool.execute.before` / `tool.execute.after`, plus `status` for
  a footer status row) run under bun/node, and an `after` hook can end the turn
  by setting `output.terminate = true`.
- Claude Code-style plugin packages and marketplaces: install plugins that
  bundle commands, agents, skills, MCP servers, and command hooks behind a
  `.oxide/plugin.json` (or `.claude-plugin/plugin.json`) manifest, from a
  marketplace declared by `.oxide/marketplace.json` (or
  `.claude-plugin/marketplace.json`). MCP servers can come from the manifest's
  `mcpServers` or a plugin-root `.mcp.json`. Manage them with `oxide plugin` and
  `/plugins`, or browse marketplaces and their plugins interactively with
  `/marketplaces`.
- Project trust: project-local resources (agents, commands, prompts, skills,
  plugins, `SYSTEM.md`) load only after the project is trusted; decisions are
  saved per directory in `trust.json`, `defaultProjectTrust` sets the fallback,
  `--approve`/`-a` and `--no-approve` override for one run, and `/trust` saves a
  decision.
- Themes: built-in `dark` and `light` plus custom `.oxide/themes/<name>.json`,
  selected with `--use-theme` or `/theme`. The built-in palettes are shared with
  the desktop app, so the CLI and desktop render the same colors.

## Sessions and context

- Pi-compatible sessions stored as JSONL trees (`id`/`parentId` entries with
  in-file compaction and branch summaries), shadow-git snapshots (`/undo`,
  `/redo`), Pi-style context compaction that runs automatically near the model
  window (`/compact`), and branch summarization when branching (`/tree <n>`,
  `/fork <n>`).
- Pi-style session flags: `--session <path|id>`, `--no-session`, `--name`,
  `-c`/`--continue`, `-r`/`--resume` (browse past sessions), and
  `--fork <path|id>`, plus TUI commands `/new`, `/session`, `/name`, `/model`,
  `/reasoning`, `/export`, `/reload`, and `/hotkeys`.
- Git worktrees: a conversation can run in its own `git worktree` — made by
  `--worktree`, `oxide worktree create`, a desktop checkout picker or the
  panel's **Worktrees** listing — so a task edits a copy of the project on an
  `oxide/<name>` branch while the folder you have open stays as it was, and the
  chat can be handed between the local folder and its checkout without losing its
  history (see [Git worktrees](cli.md#git-worktrees)).
- Session branching: `/tree` lists user messages and `/tree <n>` branches the
  current session in place (summarizing the abandoned path), `/fork <n>`
  branches a new session from one, and `/clone` duplicates the current session.

## Terminal experience

- Compact, bounded output: tool bodies render as background-filled panels with
  a short, readable preview by default (compact JSON is expanded, and long
  output is cut to a per-tool budget: shell tail 5 lines, `read` 10, `grep` 15,
  `find`/`ls` 20 — a shell keeps its tail and every other tool its head, the way
  Pi's renderers keep them), colored by state (pending, success, or error), with
  long action lines and wrapped output continuations aligned so the full text
  stays readable, and tool results are capped by lines and bytes before they
  enter the model's context. Capped output is saved to disk with a pointer so it
  stays recoverable.
- Compact agent transcript: shell calls render as `→ Run <command>` and finish
  as `→ Ran <command> · exit <code>` (`→ Run failed …` on a non-zero exit), with
  a `(timeout Ns)` hint when the call sets one, a live `Elapsed Ns` while it
  runs, and a `Took Nms` duration afterwards (any other tool that runs for at
  least 500 ms is timed too). Long output is previewed with Pi's own
  `... (<lines> more lines, Ctrl+O to expand)` affordance below a head preview
  and a `... (<lines> earlier lines, Ctrl+O to expand)` one above a shell
  result's tail, `read` results preview the file contents, file edits show a
  colored line-numbered diff, user and assistant turns are named by a mark alone
  (`❯` and `◆` in the speaker's color, drawn inline before the text, since Pi's
  transcript names no speaker), and the system prompt nudges the model to batch
  independent reads, complete a multi-item change set, and reserve broad
  verification for after the last related edit.
- Valuable work in progress: the agent puts useful evidence, decisions and next
  actions into short commentary as it works, rather than exposing a provider's
  internal reasoning stream. That keeps the transcript readable whether the
  provider returns a summary, raw chain-of-thought or no reasoning text. Reopening
  a saved thread shows the same commentary, tool steps and answers without
  replaying internal reasoning. Codex-style commentary and final-answer phases
  are carried separately: commentary has no speaker label, while the final
  answer does. Multi-step tool work opens with a short, specific preamble when
  it helps explain the approach or first check; quick lookups may go straight
  to the call. The turn closes with a separate summary. A candidate final
  summary is held back while required edits, tests, review reads or external
  side effects remain unchecked; users see it only after the verification
  result is in. A running
  `task` subagent reports its own
  progress — a live `Elapsed` on any tool panel, a
  `↳ <agent> · <activity> · <n> call(s)` line, and a status row naming the
  subagent and its current tool. The status row also reports the phase of the
  current step (`thinking...`, `running tool...`, `compacting...`,
  `summarizing branch...`) and surfaces stream retries as
  `retrying (n/3) in Ns...`.
- Focused terminal layout: the welcome banner stacks the block-letter `OXIDE`
  wordmark above a short summary of the loaded ecosystem, context files, and
  MCP/plugin/memory state; current activity and elapsed time live in the status
  row, and the footer shows the abbreviated working directory with the git
  branch and session name, cumulative usage (`↑`/`↓`, `R`/`W` cache tokens and
  `CH` hit rate when reported, `$cost` from the model price table, including
  summary generation), context usage as `%`/window with an `(auto)` marker, and
  the right-aligned model and thinking level; plugins can add a third status
  row, and the Portkey spend bar adds a final one when it is enabled. The editor
  matches Pi: full-width top and bottom rules colored by the thinking level that
  grow to 12 rows, and semantic colors keep dark, light, and custom themes
  consistent. See [tui.md](tui.md).
- Portkey spend bar: with a Portkey login, `/spend` opens a settings dialog that
  adds a full-width bar at the bottom of the screen showing the user, this
  session's cost, and today's and the month's spend from the Portkey analytics
  API against an optional monthly budget in `$` or `¥`.
- Desktop notifications: a finished agent turn raises a system toast with a
  short snippet of the reply and plays the platform alert sound (Notification
  Center on macOS, `notify-send` plus the freedesktop `complete` sound on Linux,
  a Windows toast), so long runs can finish while you are in another window;
  internal work like `/compact` stays silent. Enabled by default and tuned with
  `/notify [on|off]` and `/notify sound [on|off]` in the TUI, the
  `notifyOnComplete` / `notifySound` keys in `settings.json`, or
  `OXIDE_NOTIFY_ON_COMPLETE` / `OXIDE_NOTIFY_SOUND`.

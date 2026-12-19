---
name: oxide-architecture
description: Use when navigating or modifying the oxide internals — the agent loop, LLM streaming client, tool dispatch, config loading, or TUI. Explains how a request flows through the crate.
---

# oxide architecture

## Request flow

1. `crates/cli/src/main.rs` parses flags and subcommands. Provider credentials
   can be managed with `oxide login` and `oxide logout` or the TUI commands
   `/connect` and `/logout`.
2. `--mode rpc` enters `run_rpc_mode`. Otherwise `-p` or a positional prompt
   selects `run_print` (text or JSON events). With neither, `tui::run` starts.
3. `agent::run(config, cwd, history, tx, runtime)` drives a turn:
   - Prepends `Message::system(config.compose_system_prompt())`.
   - `history` is the session context (`SessionLog::messages`, the leaf path
     with the latest compaction applied). Auto-compaction runs when the context
     approaches the model window, appending a `compaction` entry to the session
     branch and refreshing `history`.
   - Calls `LlmClient::stream_chat` with `StreamHooks`, forwarding text as
     `AgentEvent::Text`, reasoning as `ThinkingDelta`, and retry notices as
     `Retrying` through an unbounded mpsc channel. The client retries transient
     failures and turns with neither text nor tool calls with backoff, including
     an attempt that already streamed text: the view drops the failed attempt's
     partial item when `Retrying` arrives and the retry streams fresh.
   - Pushes the assistant message (with any tool calls and thinking blocks) onto
     history.
   - If there are no tool calls, drains the steering and follow-up queues and
     continues if either produced a message; otherwise emits
     `AgentEvent::Finished(messages)`.
   - Checks permissions and routes calls through `dispatch`. See
     `build_tool_specs` for the session and depth checks that determine which
     tools are offered. Built-in and MCP calls fall through to `tools::execute`.
     The loop emits `ToolCall` and `ToolResult` events and appends a
     `Message::tool` to the session. A nested `task` forwards its own `SubagentActivity` so the parent
     view is not silent.
   - Loops until the model stops calling tools; a batch whose results all set
     `output.terminate` ends the turn. There is no fixed step cap.
4. A leading `/command` is resolved by `Config::resolve_command` into an expanded
   prompt plus optional `agent`/`subtask` routing. Commands with `subtask: true`
   run through `agent::run_subagent` in an isolated context and report their
   final text back to the main conversation.

## Modules

- `crates/core/src/llm/client.rs` — `LlmClient::stream_chat` and the
  OpenAI-compatible / Anthropic stream paths; `StreamHooks` (text/thinking/retry),
  the retry budget (transient failures plus empty turns), and
  `read_sse`/`drain_lines` live here.
- `crates/core/src/llm/types.rs` — OpenAI-compatible request/response,
  `Message`, and `Usage` (input/output plus cache tokens and cost).
- `crates/core/src/llm/mod.rs` — module re-exports (`LlmClient`, `Message`,
  `ToolSpec`, ...).
- `crates/core/src/auth.rs` — multi-provider credential store in `auth.json`,
  shared by the CLI and TUI; the provider list
  and each provider's key URL come from `config::PROVIDERS`, and a provider with
  a browser login (`AuthStyle::Copilot`) is run through `device_flow_client`
  (`crates/core/src/llm/copilot.rs`) instead of being asked for a key. GitLab
  Duo is not one: its login is a personal access token, and the exchange that
  turns it into a gateway token happens per turn
  (`crates/core/src/llm/gitlab.rs`).
- `crates/core/src/llm/{gemini,bedrock,aws,vertex,copilot,gitlab}.rs` — the
  non-OpenAI dialects: Gemini `generateContent` (key or Vertex OAuth), Bedrock
  Converse signed with SigV4, GitHub Copilot's device-flow login plus its
  session-named endpoint, and GitLab Duo's gateway token, minted from the stored
  personal access token and sent to the AI gateway's proxy.
- `crates/core/src/work_items.rs` stores work items. `workers.rs` handles
  inter-session messages. `browser.rs` manages the optional browser sidecar.
- `crates/core/src/agent.rs` — the agent loop (`run`, `run_loop`, `dispatch`)
  and `run_subagent` for `subtask` commands.
- `crates/core/src/tools.rs` — built-in/MCP `specs()` and `execute()`; `grep`
  prefers `ripgrep` (`rg`) when present and otherwise uses a parallel built-in
  walker that sniffs binary files; `edit` matches a unique `oldText` byte-exact
  first, then tolerating trailing whitespace and the `N|`/`N+|` line numbers a
  `read` result prints, and reports every failing edit with the closest region to
  copy; agent-level tools are wired in `crates/core/src/agent.rs`.
- `crates/core/src/ecosystem/mod.rs` — Oxide (`.oxide/`, `AGENTS.md`) and Claude
  Code (`.claude/`, `CLAUDE.md`, `.mcp.json`) layout discovery;
  `frontmatter.rs` parses Markdown frontmatter; `resolve_command` returns command
  prompt + `agent`/`subtask` routing.
- `crates/core/src/config.rs` — `Config`, `load`, `activate_agent`,
  `resolve_command`, `config_path`, `require_api_key`, `context_window`,
  `supports_reasoning`, and the `compaction`/`prices` settings.
- `crates/core/src/diff.rs` — `preview(old, new)` LCS line diff with context
  windows and gap markers, used for the TUI's colored edit previews.
- `crates/core/src/session.rs` — Pi-compatible JSONL session trees: typed entries
  with `id`/`parentId`, compaction and branch-summary entries, leaf-path context
  building (`messages`, `context_ids`), per-entry usage, forking, and picker
  metadata.
- `crates/core/src/pricing.rs` — `modelPrices` lookup for the footer's `$cost`
  segment.
- `crates/core/src/compact.rs` — Pi-style compaction: `prepare`, `generate`,
  `summarize_branch`, `needs_compaction`, and token estimation.
- `crates/core/src/mcp.rs` / `crates/core/src/mcp_config.rs` /
  `crates/core/src/mcp_oauth.rs` — MCP runtime (`McpRegistry`, stdio/HTTP), the
  `oxide mcp` CLI that reads/writes `.oxide/mcp.json`, and the OAuth
  authorization-code + PKCE flow for remote servers.
- `crates/cli/src/tui/` — `run` entry plus `app`/`ui` for rendering and input;
  renders the welcome banner as the block-letter `OXIDE` wordmark stacked above
  the ecosystem summary (falling back to plain `oxide` text on narrow
  terminals), renders each tool call as one background-filled panel (header,
  blank line, body, and `Took` footer) colored by state, shows bodies by default
  and `read` file contents (Ctrl+O collapses), wraps long actions and tool output
  with a hanging indent, times slow non-shell tools, renders concise `Run`/`Ran`
  shell actions, shows inline user/assistant labels and colored edit diffs, and
  draws the Pi-style footer (path/branch/session, cumulative tokens with cache
  and cost, context `%`/window, model/thinking, and plugin statuses).

## Adding a model provider

Every provider is one entry in the `PROVIDERS` table of `ProviderPreset` in
`crates/core/src/config.rs`: name, label, aliases, `ProviderKind` (the wire
dialect), `AuthStyle`, `base_url`, default `model`, key env var(s), a `local`
flag and any bundled catalog. Nothing else lists providers — the login picker
(`auth::known_providers()`), `canonical_provider`'s aliases, the key lookup and
the client dispatch all read that entry, so a new OpenAI-compatible provider is
one entry and nothing more. A different API needs a `ProviderKind` variant, its
client beside `crates/core/src/llm/{anthropic,gemini,bedrock}.rs`, and its URL
shape in `Config::endpoint_url` / `AuthStyle` (Azure OpenAI and GitHub Copilot
are `OpenAi` with their own style, host and URL shape; GitLab Duo is a style
whose host is the AI gateway's proxy and whose credential is minted per turn).

Override the active provider with `OXIDE_PROVIDER`, `OXIDE_MODEL`,
`OXIDE_BASE_URL`, or `OXIDE_API_KEY`, or the provider's own variables
(`OPENAI_*`, `DEEPSEEK_*`, `ANTHROPIC_*`, `PORTKEY_*`, `GEMINI_*`, `GITHUB_TOKEN`,
… — see [docs/configuration.md](../../../docs/configuration.md#providers)).
Portkey additionally supports `PORTKEY_CONFIG` and `PORTKEY_MODELS`, and a
custom provider reads `<NAME>_API_KEY`. Config on disk lives in the oxide config
dir (`dirs::config_dir()/Oxide/config.json`; e.g. `~/.config/Oxide` on Linux,
`~/Library/Application Support/Oxide` on macOS; see `Config::config_path`).

## Invariants

- Streaming stays linear: accumulated text is appended to a `String` (or mutated
  in place when it lives in a `serde_json::Value`), and `read_sse` drains whole
  lines once per network chunk instead of after every line.
- The system prompt is always index 0 of the request, never stored in history.
- History is the single source of truth passed to `Finished`.
- Sessions are append-only trees; `messages` returns the leaf path with the
  latest compaction applied, and appending always adds a child of the leaf.
- Check `tools::output_limits` before changing truncation. The default is
  2,000 lines or 50 KiB. Shell output keeps the tail. MCP results can elide
  records or keep both ends. See [output limits](../../../docs/tools.md#output-limits)
  for paging, tool-specific budgets and saved output.

# Ecosystem layout

What Oxide discovers from a project and from your global scope, and the Claude
Code layout it also reads. For step-by-step instructions on adding each kind of
resource, see [cli.md](cli.md).

Oxide discovers configuration from the project root (the nearest ancestor
containing `.git`, `.oxide`, or `.claude`) and the user's global scope. Project
entries override global entries with the same name, and the Oxide layout overrides
the Claude Code layout.

## Built-in work skills

The CLI, Desktop and VS Code share these workflows through Oxide core.
Try `/meeting-notes turn notes.md into an action list` or
`/spreadsheets audit the formulas in budget.xlsx`. Oxide can also select a
skill from its description. Only the selected instructions enter the conversation.

| Skill | Use it to |
| --- | --- |
| [`/charts`](../crates/core/src/ecosystem/skills/charts/SKILL.md) | Visualize numeric data with accurate labelled charts. |
| [`/data-analysis`](../crates/core/src/ecosystem/skills/data-analysis/SKILL.md) | Analyze datasets, compare cohorts and explain trends. |
| [`/diagrams`](../crates/core/src/ecosystem/skills/diagrams/SKILL.md) | Diagram processes, architecture and event sequences. |
| [`/documents`](../crates/core/src/ecosystem/skills/documents/SKILL.md) | Create or revise Word documents, briefs and reports. |
| [`/interactive-preview`](../crates/core/src/ecosystem/skills/interactive-preview/SKILL.md) | Build local interactive HTML demos and dashboards. |
| [`/meeting-notes`](../crates/core/src/ecosystem/skills/meeting-notes/SKILL.md) | Turn transcripts into decisions, actions and follow-ups. |
| [`/pdf`](../crates/core/src/ecosystem/skills/pdf/SKILL.md) | Extract, compare, assemble or produce PDF files. |
| [`/presentations`](../crates/core/src/ecosystem/skills/presentations/SKILL.md) | Create or edit slide decks and speaker notes. |
| [`/research`](../crates/core/src/ecosystem/skills/research/SKILL.md) | Research questions across sources and cite evidence. |
| [`/spreadsheets`](../crates/core/src/ecosystem/skills/spreadsheets/SKILL.md) | Build, audit or repair Excel workbooks and formulas. |
| [`/status-report`](../crates/core/src/ecosystem/skills/status-report/SKILL.md) | Summarize project progress, risks and next steps. |
| [`/writing`](../crates/core/src/ecosystem/skills/writing/SKILL.md) | Draft or revise emails, announcements and other prose. |

These instructions use available local tools and connected services. They
do not install office software, supply accounts or change permissions.
For example, creating a DOCX needs a compatible writer, and checking its
page layout needs a renderer.

Global, enabled plugin and trusted project skills with the same name replace
a built-in. If a command or prompt claims the short name, use
`/skill:pdf` to invoke the active PDF skill directly.

## Oxide layout

- `AGENTS.md` — project memory and instructions
- `.oxide/AGENTS.md` — additional layout-scoped instructions
- `.oxide/agents/*.md` — subagents (frontmatter: `name`, `description`, `mode`,
  `tools`, `permission`); subagents may spawn subagents one level deep
- `.oxide/commands/*.md` — slash commands (`$ARGUMENTS`, `$1`, `$2`, …; optional
  `agent` and `subtask` frontmatter)
- `.oxide/prompts/*.md` — prompt templates (Pi-style; frontmatter `description`
  and `argument-hint`, arguments `$1`, `$@`, `${1:-default}`, `${@:2:3}`)
- `.oxide/skills/*/SKILL.md` — on-demand skills
- `.oxide/themes/*.json` — TUI color themes (built-in `dark`/`light` plus custom)
- `.oxide/plugins/` — JS/TS plugin hooks
- `.oxide/SYSTEM.md`, `.oxide/APPEND_SYSTEM.md` — replace or extend the system
  prompt
- `.oxide/mcp.json` — MCP servers (same schema as `.mcp.json`; manage with
  `oxide mcp`)
- Global scope: `~/.oxide/` and the platform Oxide config directory (the latter
  has higher precedence)

This repository ships agents, commands and skills in `.oxide/`. Commands take
precedence over same-named prompt templates. Use `/review` for local changes
or `/review staged` for the index alone. By default `/lint` checks Rust
formatting and runs Clippy. Use `/lint vscode` for TypeScript checks or
`/lint --fix` to request repairs.

Local MCP servers run from the project root, including when the app was launched
from another directory or the CLI is in a project subdirectory. Plugin servers
use their plugin directory. An optional `cwd` overrides that default (relative
to the project or plugin directory). Local servers use the same conventional
user command directories as shell tools, so Desktop can find tools such as `uv`
and `npx`; a server's explicit `env.PATH` is preserved.

## Command routing

A command's frontmatter can route it: `agent: <name>` runs the command with that
agent's prompt and permissions, and `subtask: true` runs it in an isolated
subagent context (the command's output is reported back to the main
conversation). For example:

```markdown
---
description: Check the crate for warnings.
agent: build
---

Run `cargo clippy --all-targets -- -D warnings` and report any findings.
```

## Claude Code compatibility

Oxide also reads the Claude Code layout, so existing configurations work as-is:

- `CLAUDE.md` — project memory and instructions
- `.claude/CLAUDE.md` — additional layout-scoped instructions
- `.claude/agents/`, `.claude/commands/`, `.claude/skills/`, `.claude/plugins/`
- `.mcp.json` — MCP servers
- Global scope: `~/.claude/`, `~/.claude.json`

## Slash commands

Slash commands are expanded from the ecosystem and also include built-ins:
`/help`, `/hotkeys`, `/exit`, `/new`, `/session`, `/tree`, `/fork`, `/clone`,
`/name`, `/status`, `/model`, `/reasoning`, `/theme`, `/language`, `/trust`,
`/export`, `/reload`, `/init`, `/connect`, `/logout`, `/models`, `/mcp`,
`/plugins`, `/marketplaces`, `/notify`, `/permissions`, `/usage`, `/spend`,
`/updates`, `/undo`, `/redo`, `/compact`, `/attach`, `/copy [all]`, and a skill
by its own name (`/rust-conventions`, whose other spelling is `/skill:<name>`).
The names the desktop app and the VS Code panel also perform (`/mcp`, `/model`,
`/reasoning`, `/permissions`, `/trust`, `/session`, `/new`, `/usage`, `/attach`,
`/language`, `/connect` and `/logout` — `/theme` in the desktop app, `/agent` in
the panel)
are declared once in `crate::commands`, so each front-end lists the commands it
actually answers.
Each command has exactly one spelling: a name the catalog does not declare is a
plain message rather than a second way to reach a command.
Discovered commands and prompt templates can also be invoked by the agent
through the `command` tool, and skills load on demand with `skill` or via
`/skill:<name>`. A slash skill invocation starts its workflow immediately, including
its questions and confirmation gates. Loaded instructions name the source file
and directory used to resolve supporting scripts and resources.

Skills use progressive disclosure: the system prompt lists only names and
descriptions, and invoking a skill loads its instructions. Supporting references
are read only when needed; bundled scripts should return concise results rather
than their implementation or full logs. The `skill` tool reuses identical full
instructions already present in the current conversation, including slash
invocations, instead of returning a second copy. Pass `fresh: true` to request
the full instructions again. Skill instructions are retained through tool-log
pruning; after conversation compaction removes the full text, the next
invocation returns it normally.

## Plugin packages

Installed via `oxide plugin` (or `/plugins`), plugin packages bundle commands,
agents, skills, MCP servers, and command hooks behind a `.oxide/plugin.json` or
`.claude-plugin/plugin.json` manifest, discovered from marketplaces declared by
`.oxide/marketplace.json` or `.claude-plugin/marketplace.json`. They load at
startup before project resources, so project entries still override plugins with
the same name. Use `/marketplaces` to browse marketplaces and install, enable, or
remove their plugins interactively. See
[Plugins and hooks](cli.md#plugins-and-hooks).

The desktop app also ship managed plugin packages under
`crates/desktop/plugins/`. Desktop refreshes these packages from its installed
resources and records them as built-in plugins. A managed plugin can be enabled
or disabled like any other plugin, but it cannot be uninstalled from the plugin
manager because the next app launch restores it.

# Oxide Desktop

`crates/desktop` is the native desktop app. It uses Tauri 2.12.7 for the window
host and loads the page from `crates/desktop/ui`. The host links the desktop
engine in-process, so projects, sessions, turns, approvals, preferences, themes,
plugins and configuration are the same stores the terminal and editor extension
use.

Attach files from the paperclip or Sources menu, paste copied files, or drop
files onto the composer. Images, PDFs and text/source files use the shared core
attachment loader, with up to eight files and 20 MiB per file. File cards remain
visible in sent messages; image thumbnails open a larger preview. Text paste
keeps its normal editing behaviour. Switching drafts or sending while a file is
being read cancels that pending read rather than attaching it to another draft.

Use the composer's **Work item** chip to create the first item in a project.
The [worker tools](tools.md#work-items-workers-and-the-browser) require an
active item in the shared store and a top-level session. An item
records the brief, acceptance checks, dependencies, worker session, checkout,
branch, status and pull request; selecting one binds it to the thread. Activity
promotes `needs_you`, blocked and failed items beside queued, running and failed
threads. The Changes pane's **Commit & Draft PR** action commits only changes the
reader already staged, pushes the current non-default branch, and asks `gh` to
open a draft pull request. Its URL is linked back to the active work item.
**Dispatch isolated worker** creates a managed worktree for a ready item and
starts its persisted worker through the same bounded scheduler. A `worker
create` request from an agent enters the same dispatcher, so a coordinator can
queue child work without bypassing concurrency or checkout isolation.

Provider, model, reasoning and agent choices are stored on each thread. Opening
or queueing a turn restores that thread's profile rather than borrowing the last
picker state from another conversation. A desktop-wide concurrency limit makes
later turns wait for a slot and report their queue position.

Tauri supplies the packet bridge, native folder picker, external links,
notifications, badge, zoom, sleep blocker, menus and relaunch. The page remains
one shared implementation with the VS Code transcript behavior where the same
rules apply.

The shared page owns native editing. Tauri's Edit-menu roles reach the focused
webview editing host, so the Markdown composer maps copy, cut, undo and redo to
its source model, while the terminal exposes itself as an editing host but
routes the native paste event to the PTY, copies only terminal selections and
refuses native DOM edits. Terminal paste deliberately avoids
`navigator.clipboard.readText()`, which WebKit presents as another Paste
permission callout rather than a direct paste.

The right-hand dock also carries a project editor. It uses VS Code's Monaco
engine, loaded from `node_modules/monaco-editor` into the ignored
`ui/vendor/monaco` directory by `scripts/prepare-editor.mjs`, so the release
stays offline and the launch does not pay for the loader, stylesheet or language
runtime until the editor is opened. Open it from the code control in the title
bar, **View > Editor**, or `⌘E` / `Ctrl+E`; `⌘S` / `Ctrl+S` saves. The picker
uses the same ignore-aware project file walk as composer `@path` completion.
Any UTF-8 file up to 8 MiB is editable; unknown extensions fall back to plain
text rather than being refused. Saves carry the digest read when the file was
opened and are refused if an agent turn changed the file in the meantime. Use
**Revert** to reload the disk copy after a refused save.

Changes, Editor and Terminal each have an **Enter fullscreen view** control in
their header. It hides the conversation while that body fills the workspace;
the same control restores the dock, and `Esc` does the same before closing the
panel.

```mermaid
graph TD
    Tauri["Tauri window<br/>crates/desktop"] --> Page["Desktop page<br/>crates/desktop/ui"]
    Page -->|oxide_message| Host["Tauri Rust host"]
    Host -->|dispatch in-process| Lib["oxide-desktop library"]
    Lib --> Engine
```

## Running and checking

```sh
cd crates/desktop
pnpm install --frozen-lockfile  # installs Mermaid and prepares Monaco
node ../../scripts/prepare-diagrams.mjs desktop
cargo run
```

`cargo run -- --check` starts the shared engine without a window and dispatches
the commands the page needs at launch. The release workflow runs this against
the packaged binary on every platform.

The crate is its own Cargo workspace. Its focused checks are:

```sh
cd crates/desktop
cargo test
cargo clippy --all-targets -- -D warnings
node check-shell.mjs
```

The page's behavior is covered by `node crates/desktop/check-app.mjs`.

## Interaction state

Sidebar project names switch the composer to that project; the separate arrow
folds its chats without switching. Right-click a project or saved chat to open
its actions, including pin and archive. Pin/Unpin and Archive appear directly on hovered or keyboard-focused chat rows
in both project groups and Recents. Right-click also offers these actions. The details preview is separate,
appears after a short hover delay, and never opens when an action button receives
focus. Using these controls does not select the chat. Pinning keeps a chat ahead of
unpinned chats in date order (manual ordering remains explicit); archiving removes
it without deleting its session file, and Undo restores its previous pin. Concurrent
mutations merge only their own chat, and invalidate older session listings.

Project folding, the Projects section, and Show more/Show less survive relaunches.
Chat rows support keyboard activation; changed listings retain the focused row or
action and the sidebar scroll position. Temporarily narrowing the window clamps
the sidebar without losing its preferred width. The project disclosure button
resets generic icon padding so its SVG retains its full width.

The navigation and project tree share one sidebar. New Chat, Projects (the local
project directory), Code Review, Plugins and More have labeled icon rows. The
Oxide heading returns Home to the project-independent welcome, preserving the
conversation and composer draft being left. Settings and update access sit at
the foot. Settings has its own navigation and a **Back to app** action. Projects
and Plugins retain the chat sidebar; Plugins, Skills and MCP servers use
horizontal navigation and fill the available content width, with installed
plugins and marketplace controls under **Manage**. The All plugin view lists an
installed plugin once. More opens beside its row without leaving the current
destination; Escape dismisses it and returns keyboard focus to More.

Navigation selection follows the visible page. Reading a chat does not select
New Chat; closing a destination clears its selection. Back returns from Projects
when no chat history exists. Pointer activation suppresses focus outlines left
by scripted focus returns; keyboard input restores the normal focus indicators.

Code Review is an account-wide GitHub inbox, separate from local Changes. It
uses the authenticated `gh` account to list up to 100 open requests in each of
Authored by me, Needs my review and Needs my team's review. Team discovery uses
the account's team memberships; denied scopes or unavailable searches are shown
as group errors, with successful groups still usable. Search filters the loaded
requests, and pressing Enter on a PR URL loads it directly, including requests
outside the listing. GitLab merge request URLs use `glab`.
Both CLIs use the shared command PATH, including Homebrew and user tool
directories, so launching Desktop from Finder can find installed forge tools.
The right pane reads the request's description, checks, changed files, diff and
comments. Reads that finish after selecting another request or leaving the page
are discarded. Back and Escape return to the mounted conversation and its draft.

Streaming events do not rebuild unchanged chat tabs or scroll their strip.
Actual title/status changes retain the focused control and horizontal position.
The sidebar uses sentence-case section labels, a borderless New Chat action,
and neutral filled selection. Project folders reveal their disclosure arrow on
hover or keyboard focus inside the same button, keeping the hit target stable.
Scheduled threads show a static waiting clock in both project groups and Recents;
admission replaces it with the running spinner. Sidebar refreshes index live run
states once and reuse the same session listing for both views.

Unchanged sidebar refreshes retain their nodes and open menus. Overlapping
session listings accept only the latest response, preventing an older result
from rolling the sidebar back.

Asynchronous dialogs open before loading and bind their responses to the current
project and opening. Dismissal or a newer dialog invalidates pending reads, so
late provider/Agent replies cannot reopen a dismissed view. Loading dialogs take
keyboard focus immediately; connection submission is single-flight, and a late
login response cannot close a newly opened dialog or clear its new key draft. Theme colors,
approvals, command catalogs, project facts and memories retain their request's
project; newer reads and explicit theme choices take precedence. Pending clear
operations do not reopen approvals after dismissal, and memory actions reject
rows from an obsolete project. Confirm and rename promises resolve as cancelled
when replaced or closed, allowing the awaiting operation to finish. Activity
rows retain their nodes and keyboard focus while their displayed content is
unchanged. Background configuration reads also preserve reasoning choices made
after the read started, and context-window refreshes cannot roll back a newer
model selection. Shift+Tab cycles reasoning only inside the composer; other
fields and dialogs retain native backward focus navigation. Hover over the
current model in the effort popover to open the model list, or activate its
button to open the list immediately. A slow slash command
consumes only its original draft, preserving text or attachments added while it
was waiting and avoiding writes into a different chat's composer.

## Tauri bridge

`tauri.conf.json` enables the global Tauri API only so the local page can install
its `__electrobunHostBridge` compatibility interface. The page sends request
packets through `oxide_message`; responses and engine events return on
`oxide:to-page`.

The page registers its event handlers before it sends `native_ready`. The host
holds launch events until then, which preserves update and catalog events that
otherwise happen before the webview's JavaScript is listening.

Host-owned requests are handled in Rust rather than sent to the engine:

| Request | Tauri service |
| --- | --- |
| `pick_folder` | `tauri-plugin-dialog` native folder chooser |
| `open_url` | `tauri-plugin-opener`, limited to HTTP(S) |
| `notify` | `tauri-plugin-notification` |
| `set_badge` | `WebviewWindow::set_badge_count` |
| `set_zoom` | `WebviewWindow::set_zoom` |
| `set_awake` | `keepawake`, preventing idle system sleep |
| `set_native_language` | rebuilds the macOS menu with shared translated labels |
| `set_native_shortcuts` | rebuilds menu accelerators from saved page bindings |

Other requests dispatch through `oxide_desktop::commands::dispatch`. The host
adds this build's version to `check_updates`, `install_update` and
`download_update`; they resolve the single `desktop-v*` train. The window is
created maximized while hidden and is only revealed after the page is ready, so
startup does not resize a visible window. On macOS, an update restart waits for
the replaced process to exit before opening the bundle in front through
LaunchServices. Tauri's default `open -n` relaunch briefly creates a second
application instance, which leaves two Oxide Dock icons during an update.

The macOS window accepts the first mouse press, and a local `NSEvent` monitor
activates Oxide and keys the window under the pointer before AppKit dispatches
that press. Without that ordering, the first click into a background window is
spent on activation and a button needs a second click.

## Packaging

`package.sh` builds the release binary and produces:

| Platform | Artifact |
| --- | --- |
| macOS arm64 / x64 | `Oxide-macos-<arch>.dmg` containing `Oxide.app` |
| Linux x64 / arm64 | `Oxide-linux-x86_64-Setup.AppImage` / `Oxide-linux-arm64-Setup.AppImage`, and `Oxide-linux-<arch>-Setup.tar.gz` |
| Windows x64 | `Oxide-win-x64-Setup.exe` (per-user NSIS installer; `/S` installs silently) |

The product name, identifier, icon and platform packages are defined by this
package.
macOS signing and notarization use the imported Developer ID and App Store
Connect credentials when configured; otherwise the bundle is signed ad-hoc.

The macOS x64 bundle is cross-compiled with the `x86_64-apple-darwin` Rust
target on an Apple Silicon runner. It keeps the same Intel artifact name and is
smoke-tested through Rosetta before upload. `macos-x64-release-cache.yml` seeds
the shared Cargo cache from the default branch whenever a lockfile changes,
because GitHub does not share caches between different release tags.

Linux needs WebKitGTK 4.1 and GTK 3 at runtime. Windows uses the system WebView2
runtime. On macOS Tauri uses the system WKWebView.

The versioned release train is `desktop-v*`. The permanent `desktop-latest`
alias points at the newest desktop downloads.

## Host boundary

The host check compares the page's host-owned calls, packet names, update
arguments and release naming so a host service cannot silently disappear during
maintenance. Platform-specific webview rendering still needs packaged smoke
tests on macOS, Windows and Linux; that is a rendering verification boundary.

## draw.io previews

In a trusted checkout, ask Oxide to draw a flowchart with draw.io. The project
skill uses the existing deferred drawio server. A successful XML, Mermaid or
CSV call adds a **Preview** button below the activity, including on replay.
The card also handles `create_diagram` and `create_semantic_diagram` results
from the draw.io MCP App Server.

**Preview** loads the official viewer from `https://mcp.draw.io/mcp` on demand.
The resource request carries no diagram or project credentials. The sandboxed
viewer receives the diagram source and can fetch online assets from the
allowed draw.io and font hosts. The preview uses the diagram and layout returned
by the app server when available and falls back to the original input.
**Open in draw.io** uses the returned editor link when available.

The Desktop host only supports the draw.io viewer. It does not run arbitrary
MCP resources or relay tool requests from the viewer. Use the project skill
for editable files and exports. PNG, SVG and PDF export requires draw.io Desktop.

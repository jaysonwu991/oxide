# Oxide Desktop

`crates/desktop` is the native desktop app. Rune owns the window, overlay
titlebar, native menus, focus routing and operating-system services. A hosted
Rune native view contains the Codex-style page from `crates/desktop/ui` in the
platform webview through Wry. The host links the desktop engine in-process, so
projects, sessions, turns, approvals, preferences, themes, plugins and
configuration are the same stores the terminal and editor extension use.

In chats with multiple prompts, Tab reaches the current message marker. Use
Up and Down to preview nearby turns, Home and End to reach the first and last
prompts, and Enter or Space to jump. New replies leave keyboard focus in place.

Attach files from the paperclip or Sources menu, paste copied files, or drop
files onto the composer. Images, PDFs and text/source files use the shared core
attachment loader, with up to eight files and 20 MiB per file. File cards remain
visible in sent messages; image thumbnails open a larger preview. Text paste
keeps its normal editing behaviour. Switching drafts or sending while a file is
being read cancels that pending read rather than attaching it to another draft.

Use **Work item** in the new-chat composer's project details menu to create the
first item in a project.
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

Rune supplies the packet bridge, native folder picker, external links,
notifications, badge, zoom, sleep blocker, menus and relaunch. The page remains
the same full Codex Desktop implementation, including its editor, reviews,
worktrees, terminals, plugins, MCP servers, attachments and host-owned dialogs.

The shared page owns native editing. Rune's standard Edit menu reaches the
focused webview editing host, so the Markdown composer maps copy, cut, undo and redo to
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
    Rune["Rune window and native view<br/>crates/desktop"] --> Page["Codex Desktop page<br/>crates/desktop/ui"]
    Page -->|oxide_message| Host["Rune Rust host"]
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

## Computer Use and Skydive on macOS

### Try Computer Use in TextEdit

1. Open **TextEdit**, press **⌘N** and click inside the blank document. Leave
   the window open on the current desktop. It can sit behind Oxide.
2. In **Oxide Desktop**, select a project and a model that accepts images.
   Click **… (More tools) → Computer Use** beside the message box.
   Select **Setup** in the notification for a walkthrough. With an empty draft,
   **Insert TextEdit example** fills in a request for you to review.
3. Send the example below. You can also paste it directly into a new message
   without using the menu.

   > @computer-use In the blank TextEdit document, type Hello once and verify with a screenshot. Do not save.

4. Choose **Allow once** when Oxide asks to run an action. If macOS asks for
   access, follow [the steps below](#allow-oxide-to-use-a-mac-app).
5. Look for one line containing `Hello` in TextEdit and a matching confirmation
   in Oxide. If verification fails, check the document before retrying.
   To check without typing twice, send this follow-up.

   > @computer-use Take a screenshot of TextEdit and report what it says. Do not change anything.

**Computer Use applies to one message.** Include `@computer-use` followed by a
space on each request that needs it. Remove the prefix before sending to opt out.
Use **Stop** to interrupt a run. Stopping cannot undo input already sent.

### Allow Oxide to use a Mac app

Open **System Settings → Privacy & Security**. Give access to the copy you
actually launched. For example, **Oxide Test.app** and **Oxide.app** can have
separate permissions. Use **+** if the app is missing. In the file picker,
press **⇧⌘G** to enter the path to a development build.

| What you want | Where to go | What to do |
| --- | --- | --- |
| See a window | **Screen & System Audio Recording** | Add or enable Oxide under screen recording. Choose **Quit & Reopen** if prompted. |
| Control an app on macOS 27.3 or later | **System & App Protection Override** | Add Oxide, then **Choose Apps**. For an existing entry, click **ⓘ**. Add **TextEdit** as the target and start with **Ask First**. |
| Control an app on macOS 27.0–27.2 | **Device Control and Data Access** | Review and enable access for Oxide. |
| Control an app on earlier versions | **Accessibility** | Add or enable Oxide. |

On macOS 27.3 or later, an empty **Accessibility** list is expected. If **Ask
First** never prompts, review the menu next to **TextEdit**. **Always** allows
Oxide to control that app without another macOS prompt. Choose it only if you
want that ongoing access. You can change it back or remove the app later.
You can run the TextEdit example without granting control of your entire Mac.

Oxide's own approval is separate. **Always allow** in Oxide covers all Computer
Use actions, including screenshots and typing, on future opted-in turns in that
project. General auto-approval does not skip these prompts. See
[permission rules](configuration.md#auto_approve).

### What Computer Use can see and do

Oxide can list running apps and send a screenshot of the target app's top
eligible window to your configured model. Check the window for private
information first. Avoid passwords and other secrets. If multiple documents
are open, bring the intended document to the front of that app before starting.
Leave that app alone while Oxide is editing it.

By default Oxide works in the background. It can press accessible buttons,
focus fields, replace selected text, use supported menu shortcuts and scroll
accessible panes. Some apps raise their windows or expose only some controls.
If a background action fails, inspect the result before asking Oxide to bring
the app forward. Direct keyboard and mouse events require macOS event posting
access. See [supported actions](tools.md#computer-use-actions).

### Use two apps in parallel

Start a separate chat for each app and include `@computer-use` in both
messages. For example, ask one chat to inspect a Preview window while another
edits a blank TextEdit document. Each chat asks for its own approvals and
receives its own results. **Stop** affects the current run. Background calls to
different apps can overlap. Calls to the same app take turns, even when they
target different documents. Avoid concurrent edits to the same document.
Actions that switch focus run exclusively.

Each message gets an independent virtual pointer for each window. Try this
without changing a document.

> @computer-use Capture the TextEdit window, move your pointer over the document and take another screenshot. Do not click or type.

Expand the screenshot step to see the pointer marker. The original image stays
unchanged. The pointer does not move your physical mouse. A new message starts
with no saved position. If a window changes size, take a fresh screenshot and
choose a new point. With per-app access, moving identifies an accessible
control without triggering hover effects. Hover events, double or triple clicks
and dragging require macOS event posting access and support from the target app.

### Troubleshooting Computer Use

| Symptom | What to try |
| --- | --- |
| The tool does not appear | Use the macOS desktop app. Select a project, include the prefix and check that the active agent allows `computer_use`. Workers and subagents cannot use it. |
| No window or a stale window | Restore the app on the current desktop. Ask Oxide to refresh the app list and take a new screenshot. |
| Input works but screenshots fail | Check screen recording for the running copy. After replacing a locally signed build, remove and re-add that copy in the recording pane, then relaunch it. |
| Screenshots work but typing fails | Check the target app's control permission. Click inside an editable field and verify that the intended selection is active. |
| A shortcut or click does nothing | Ask Oxide to inspect the window again and use a visible accessible control. Custom controls may require manual interaction. |

### Skydive

1. In ChatGPT for Mac, select **Skydive** at the bottom of the sidebar. Follow
   the prompts for screen access and app control. You can skip the microphone
   if you prefer typing. These permissions belong to Skydive, separately from Oxide.
2. In Oxide, select **Skydive** above Settings or **More tools → Open Skydive**.
   After setup, you can also use Skydive’s own shortcut (Control + Space by default).
3. Type a request in the Skydive panel, such as “Show me where to change the font
   in TextEdit.” With microphone access, press Command + D in Skydive to switch
   between typing and voice.
4. Use **Stop** in Skydive to end a task. The X minimizes the panel. To stop
   listening, mute the microphone or quit Skydive from the Dock.

Oxide opens the [installed Skydive app](install.md#oxide-desktop) without sending
your draft, chat or project. Skydive uses your ChatGPT account and can see
on-screen content, including visible drafts. Its actions run outside Oxide’s
approval flow. Oxide’s Stop button only stops Oxide tasks.

If Oxide cannot confirm Skydive started after eight seconds, choose **Setup guide**
in the error message. If the panel is still missing, update ChatGPT,
reopen it and check that Skydive is available in its sidebar. See
[OpenAI’s Skydive guide](https://help.openai.com/en/articles/20001745-using-skydive-on-mac-and-windows)
for account availability, shortcuts and permissions.

## Interaction state

Sidebar project names switch the composer to that project; the separate arrow
folds its chats without switching. Right-click a project or saved chat to open
its actions, including pin and archive. Idle Pin/Unpin and Archive controls
appear directly on hovered or keyboard-focused chat rows in both project groups
and Recents, with circular hover targets. A running row gives that trailing slot
to its spinner instead, even when the row is selected or pointed at. Right-click
also offers these actions. The details preview is separate,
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
The resized-width preference uses the alignment release's versioned key, so a
width saved against the old narrower gutter cannot override Codex's 320px
default.

The navigation and project tree share one sidebar. New Chat, Plugins and More
have labeled icon rows, matching Codex Desktop; the local project directory and
Code Review inbox remain available from More's command menu. The Oxide heading
returns Home to the project-independent welcome, preserving the conversation
and composer draft being left. Settings is a labeled row at the foot, with
update access above it. Settings has its own navigation and a **Back to app**
action. Projects and Plugins retain the chat sidebar; Plugins, Skills and MCP servers use
horizontal navigation and fill the available content width, with installed
plugins and marketplace controls under **Manage**. The All plugin view lists an
installed plugin once. More opens beside its row without leaving the current
destination; Escape dismisses it and returns keyboard focus to More.

The transcript follows Codex Desktop's 736px conversation column, with the
right-hand project summary 310px wide. On a new chat, the narrower 710px context
row is centered above it and sits on the composer's top edge. It names **This
computer** and the project selector; once a project is chosen, an overflow
control holds the work item, branch and worktree facts. Opening or resuming a
conversation removes the row, and the composer takes all four rounded corners
back. The conversation column stays centered between the sidebar and the summary
without an extra rail-width gutter.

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
The sidebar uses sentence-case section labels without a visible Projects
disclosure glyph, a borderless New Chat action, and neutral filled selection.
The selected project keeps its filled row even when the pointer is elsewhere.
Project folders reveal their disclosure arrow on hover or keyboard focus inside
the same button, keeping the hit target stable.
Scheduled threads show a static waiting clock in both project groups and Recents;
admission replaces it with the running spinner. Sidebar refreshes index live run
states once and reuse the same session listing for both views.

Transcript messages use DeepSeek Harness's interaction grammar. User messages
are right-aligned 20px-radius bubbles capped at 70.2% of the reading column with
Copy in a compact row under the latest message or revealed on hover; assistant
prose is unsigned 14/24 text with 16px block gaps. Consecutive process rows sit
4px apart and keep their 24px disclosure line quiet until hover, when the tool
glyph becomes a chevron. Running rows and the running status use the DSH shimmer
treatment; the status disappears when the turn finishes. The 34px
back-to-bottom control floats centered above the composer and returns only the
transcript to following mode. The gutter message navigator follows the latest
prompt while the thread is at the bottom and switches to the viewport midpoint
while reading history.

The composer keeps Codex Desktop's single rendered Markdown surface inside the
28px-radius input card. Headings, lists, emphasis, links, code and tables paint
as they are typed, `@path` mentions remain atomic, and list indentation,
checkboxes and delimiter-aware movement operate on that same surface. It opens
at one 14/24 line, grows to a 200px cap and then scrolls. Sending and recalling
still carry the exact Markdown source. The input card keeps all four rounded
corners whether the new-chat context row is visible or an opened conversation
has removed it.

Consecutive tool calls between assistant updates share one expandable process
row. It shows the first call's business icon and compact action counts in
first-use order (`Read 2 · Searched 1`); opening it reveals each call in place.
A single call keeps its title and subject. The icon becomes a disclosure chevron
on hover. Running rows shimmer across the summary, failed groups retain their
failure count and error tone, and cancelled calls show Stopped instead of being
reported as execution failures.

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
fields and dialogs retain native backward focus navigation. The effort popover
changes to the model list only when its model button is activated; moving the
pointer over it never changes pages, Back returns to effort without dismissing
the popover, and Tab stays inside the open dialog. A slow slash command
consumes only its original draft, preserving text or attachments added while it
was waiting and avoiding writes into a different chat's composer.

## Native bridge

The Rune host injects a small compatibility object at `window.__oxideHost`
before the page runs. It keeps the page's existing `core.invoke` and
`event.listen` shape, but carries calls over Wry IPC into Rune's UI thread. The page sends
request packets through `oxide_message`; responses and engine events return
through `window.__oxideHostReceive` on `oxide:to-page`. Rune's accessibility
tree is left off for the host window so the native webview remains the
accessibility element and exposes its complete Codex Desktop tree.

The page registers its event handlers before it sends `native_ready`. The host
holds launch events until then, which preserves update and catalog events that
otherwise happen before the webview's JavaScript is listening.

Host-owned requests are handled in Rust rather than sent to the engine:

| Request | Rune service |
| --- | --- |
| `pick_folder` | `Tx::open_folder` native folder chooser |
| `open_url` | `Tx::open_url`, after the host limits it to HTTP(S) |
| `notify` | `rune-notify` |
| `set_badge` | `WindowHandle::set_taskbar` |
| `set_zoom` | the hosted webview's zoom factor |
| `set_awake` | `Tx::set_keep_awake`, preventing idle system sleep |
| `set_native_language` | rebuilds the native Rune menu with shared translated labels |
| `set_native_shortcuts` | rebuilds Rune menu key equivalents from saved page bindings |

Other requests dispatch through `oxide_desktop::commands::dispatch`. The host
adds this build's version to `check_updates`, `install_update` and
`download_update`; they resolve the single `desktop-v*` train. The Rune window
is centered and maximized before its first frame. Update restarts use Rune's
single-instance relaunch path, so the replacement process does not open a
second Dock tile. Rune accepts the first mouse press into the window and draws
the 46-point titlebar overlay with Oxide's traffic-light position.

## Packaging

`package.sh` builds the release binary and produces:

| Platform | Artifact |
| --- | --- |
| macOS arm64 / x64 | `Oxide-macos-<arch>.dmg` containing `Oxide.app` |
| Linux x64 / arm64 | `Oxide-linux-x86_64-Setup.AppImage` / `Oxide-linux-arm64-Setup.AppImage`, and `Oxide-linux-<arch>-Setup.tar.gz` |
| Windows x64 | `Oxide-win-x64-Setup.exe` (per-user NSIS installer; `/S` installs silently) |

The product name, identifier, icon and platform packages are defined by this
package. The browser bridge, prepared diagrams/editor assets and fonts are
copied with the binary: under `Contents/Resources/ui` on macOS, `ui/` beside
the executable on Windows and Linux, and `usr/bin/ui` in the AppImage.
macOS signing and notarization use the imported Developer ID and App Store
Connect credentials when configured; otherwise the bundle is signed ad-hoc.

The macOS x64 bundle is cross-compiled with the `x86_64-apple-darwin` Rust
target on an Apple Silicon runner. It keeps the same Intel artifact name and is
smoke-tested through Rosetta before upload. `macos-x64-release-cache.yml` seeds
the shared Cargo cache from the default branch whenever a lockfile changes,
because GitHub does not share caches between different release tags.

Linux needs WebKitGTK 4.1, GTK 3 and Rune's xkbcommon/Wayland graphics runtime.
Rune hosts the page through X11 there because WebKitGTK's Wayland connection
cannot share Rune's Wayland subsurface. Windows uses the system WebView2
runtime. On macOS Rune hosts the system WKWebView.

The versioned release train is `desktop-v*`. The permanent `desktop-latest`
alias points at the newest desktop downloads.

## Host boundary

The host check compares the page's host-owned calls, packet names, update
arguments, native menu bindings and packaged UI resources so a host service
cannot silently disappear during maintenance. The Rune host is exercised
headlessly in Rust, and platform-specific webview rendering still needs
packaged smoke tests on macOS, Windows and Linux; that is a rendering
verification boundary.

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

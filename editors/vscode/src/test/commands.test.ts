// The manifest and the extension host have to agree: a contributed command with
// no handler, or a footer chip whose click the controller ignores, fails
// silently at the moment a user picks it.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";

import { footerState } from "../core/footer";
import { emptyUsage } from "../core/protocol";

/// The package root: this file compiles to `out/test/`.
const root = path.join(__dirname, "..", "..");

/// A source file as its own lines, whatever the checkout spells a line ending
/// as: a Windows checkout turns every `\n` into `\r\n`, and these tests compare
/// source text across several lines.
function readSource(file: string): string {
  return fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
}

interface Manifest {
  contributes: {
    commands: { command: string; title: string; category?: string; icon?: string }[];
    menus: Record<string, { command: string; when?: string; group?: string }[]>;
    keybindings: { command: string; key: string; mac?: string; when?: string }[];
    configuration: { properties: Record<string, { default?: unknown }> };
  };
}

const manifestStrings = JSON.parse(fs.readFileSync(path.join(root, "package.nls.json"), "utf8")) as Record<string, string>;
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"), (_key, value: unknown) => typeof value === "string" && /^%.*%$/.test(value) ? manifestStrings[value.slice(1, -1)] : value) as Manifest;
const extension = readSource(path.join(root, "src", "extension.ts"));
const chat = readSource(path.join(root, "src", "chat.ts"));
const cli = readSource(path.join(root, "src", "cli.ts"));
const chatView = readSource(path.join(root, "src", "chatView.ts"));
const renderer = readSource(path.join(root, "media", "main.js"));
const dialogs = readSource(path.join(root, "src", "core", "dialogs.ts"));

describe("command contributions", () => {
  it("registers every command it contributes", () => {
    assert.ok(manifest.contributes.commands.length > 0);
    for (const { command, title, category } of manifest.contributes.commands) {
      assert.ok(title, `${command} has a title`);
      assert.equal(category, "Oxide", `${command} is grouped under Oxide`);
      // The registration may wrap onto its own line, so only the argument is
      // matched.
      const registered = new RegExp(`registerCommand\\(\\s*"${command.replace(/\./g, "\\.")}"`);
      assert.ok(registered.test(extension), `${command} has a registered handler`);
    }
  });

  it("handles every footer chip the controller paints", () => {
    const state = footerState({
      model: "",
      provider: "",
      contextWindow: 0,
      reasoning: "auto",
      agent: "",
      agentCount: 0,
      access: "untrusted",
      trustSetting: "default",
      defaultTrust: "ask",
      savedTrust: undefined,
      branch: "",
      autoCompact: true,
      subscription: false,
      usage: emptyUsage(),
    });
    for (const chip of state.chips) {
      assert.ok(chat.includes(`case "${chip.id}":`), `the ${chip.id} chip is handled`);
    }
  });

  it("asks the CLI for the context window rather than working it out", () => {
    // The window composes the shared settings overrides and the provider's
    // published catalog, which only the CLI reads; keeping a table here is what
    // made the model chip report 128k for a model whose window is 1M.
    assert.ok(
      chat.includes("contextArgs(this.project?.model ?? \"\")"),
      "the probe asks for the window of the model a turn would run with",
    );
    assert.ok(chat.includes("parseContextWindow(result.stdout)"), "and reads the CLI's answer");
    const probe = chat.slice(
      chat.indexOf("private async refreshContextWindow("),
      chat.indexOf("private threadTitle("),
    );
    assert.ok(probe.includes("const probe = ++this.contextProbe;"), "a stale answer is dropped");
    assert.ok(
      probe.includes("if (!info || probe !== this.contextProbe) return;"),
      "by the read that superseded it",
    );
    const refresh = chat.slice(
      chat.indexOf("private refreshProject("),
      chat.indexOf("configurationChanged("),
    );
    // A closed folder leaves nothing behind: the home state is not the folder
    // it left, and reopening the same path reads for itself.
    const closedFolder = refresh.slice(refresh.indexOf("if (!folder) {"), refresh.indexOf("    this.project = projectInfo("));
    assert.ok(closedFolder.includes("this.contextWindow = null;"), "a closed folder drops the window");
    assert.ok(closedFolder.includes('this.reasoningIdentity = "";'), "and the identity it was read for");
    assert.ok(closedFolder.includes("this.contextProbe += 1;"), "and any answer still coming");
    assert.ok(refresh.includes("this.contextWindow = null;"), "the old model's window is dropped");
    assert.ok(
      refresh.includes("if (moved || recheckWindow) void this.refreshContextWindow();"),
      "and the new one is read",
    );
    // The window composes a `modelContextWindows` override and the provider's
    // catalog window, neither of which a read here can see change, so the paths
    // that know the shared configuration may have moved ask for it again.
    for (const call of [
      'this.dropProjectCaches();\n    // A `modelContextWindows` override is one of those settings',
      'changed a setting since the panel was painted.',
      'written `.oxide/` files.\n    this.refreshProject(true);',
      'A login also changes which catalog the window is resolved against.',
    ]) {
      assert.ok(chat.includes(call), `the recheck is asked for here: ${call.slice(0, 40)}`);
    }
    assert.ok(
      (chat.match(/this\.refreshProject\(true\);/g) ?? []).length >= 4,
      "and on every path that says the shared configuration moved",
    );
    assert.ok(
      chat.includes('const configuredWindow = this.contextWindow ?? project?.contextWindow ?? 0') &&
        chat.includes('this.transcript.correctedContextWindow(project?.provider ?? "", project?.model ?? "")') &&
        chat.includes('Math.min(learnedWindow, configuredWindow || learnedWindow)'),
      "the footer uses the CLI's window capped by the matching session's backend-reported limit",
    );
  });

  it("checks for the extension's own release through the installed CLI", () => {
    // The release the panel offers is the one the shared resolution in the CLI
    // picked, asked about this extension rather than about the CLI: the check is
    // `oxide update --check --json --component extension` and the version it
    // compares against is the one this window runs.
    const command = manifest.contributes.commands.find(
      (entry) => entry.command === "oxide.checkForUpdates",
    );
    assert.ok(command);
    assert.equal(command.category, "Oxide");
    // It is reached from the panel's title beside the other pane-level commands,
    // since it is about the extension rather than the conversation.
    const title = manifest.contributes.menus["view/title"] ?? [];
    assert.ok(
      title.some((entry) => entry.command === "oxide.checkForUpdates"),
      "the panel offers it beside New Chat and Session History",
    );
    assert.ok(
      /registerCommand\(\s*"oxide\.checkForUpdates",\s*guard\(\(\) => controller\.checkForUpdates\(\)\)\)/.test(
        extension,
      ),
      "the command is the controller's own check",
    );
    assert.ok(chat.includes("updateCheckArgs(this.version)"), "the check is the CLI's, about this panel");
    assert.ok(
      chat.includes("parseUpdateCheck(result.stdout, UPDATE_COMPONENT)"),
      "reading the answer rather than scraping the prose, and only for this extension's own train",
    );
    // The CLI is the other half of the installation and the binary the panel
    // reads GitHub through, so the same dialog says when it is behind too — and
    // its row is `oxide update`, the command that replaces it.
    assert.ok(chat.includes("cliCheckArgs()"), "the CLI's own train is asked about");
    assert.ok(
      chat.includes('parseUpdateCheck(result.stdout, "cli")'),
      "by the component the answer names",
    );
    // What is installed is the VSIX the check resolved — downloaded here and
    // handed to VS Code — rather than a release archive installed by a process
    // the panel started.
    assert.ok(chat.includes("updateVsix(check)"), "the row is for the file that release carries");
    assert.ok(chat.includes("await downloadUpdate(vsix)"), "which the panel fetches itself");
    assert.ok(
      chat.includes('"workbench.extensions.installExtension"') &&
        chat.includes("vscode.Uri.file(download.file)"),
      "and hands to VS Code, which owns what installing an extension means",
    );
    assert.ok(
      chat.includes('updateDialog({ k: "installed", check }, this.languageInfo)'),
      "the install reports the release it put in VS Code",
    );
    assert.ok(
      chat.includes('"workbench.action.reloadWindow"') && chat.includes("case UPDATE_RELOAD:"),
      "with the restart that puts the new version in charge",
    );
    // Nothing is installed that the check did not offer as a VSIX, and never a
    // second install while the first is in flight.
    assert.ok(
      chat.includes("if (!check || !vsix) return;"),
      "only a release the check resolved as a VSIX is installed",
    );
    assert.ok(
      chat.includes("if (this.installing) return;"),
      "and never a second install over the first",
    );
    // A CLI older than the panel cannot answer the check at all, and the one row
    // it is offered is the plain `oxide update` that replaces that binary — so
    // the refusal is a state the install runs from, not a dead end.
    assert.ok(
      chat.includes("rejectsCheck(result.stderr)") && chat.includes('k: "legacy"'),
      "a CLI too old to know the check's flags is offered the update that works anyway",
    );
    assert.ok(
      chat.includes("this.installLegacyCli()") && chat.includes("updateInstallArgs()"),
      "and that one row is the CLI's own update rather than a release install",
    );
    // The re-check after such an install reports that install's own output rather
    // than asking the same older CLI again and printing its refusal.
    assert.ok(
      chat.includes('if (painted.k === "legacy")') &&
        chat.includes('headline: "Ran oxide update"'),
      "an install a checked CLI cannot confirm is reported by what it printed",
    );
    // A check is a palette entry, so it can be asked for again while the first
    // request is still waiting on GitHub: the answer for the probe that has been
    // superseded is dropped rather than replacing the state the newer one set.
    assert.ok(
      chat.includes("const probe = ++this.updateProbe;") &&
        chat.includes('if (probe !== this.updateProbe) return { k: "superseded" };'),
      "a check an earlier one has superseded is dropped, not painted",
    );
    // The install answers the same question, and it is the answer that stands: a
    // check asked for while the install runs asked about the version that was
    // running when it started, and a check made after the install resolves the
    // release now on disk, which is the one this window put there — so the
    // release is reported as installed rather than offered a second time. The
    // line breaks are collapsed first, the way the session listing's assertions
    // do, since a checkout on Windows is CRLF.
    const install = chat
      .slice(chat.indexOf("private async installUpdate("), chat.indexOf("private async installLegacyCli("))
      .replace(/\s+/g, " ");
    assert.ok(
      install.includes("const probe = ++this.updateProbe;") &&
        install.includes("this.installedUpdate = check;") &&
        install.includes('this.showNotice(this.t("surface.installedOxideValue", "Installed Oxide {value}.", { value: check.latest }))') &&
        install.includes('updateDialog({ k: "installed", check }, this.languageInfo)'),
      "the install reports itself whether or not a check is in flight behind it",
    );
    // What is on disk is the release waiting for a reload, and the window that
    // did not install it — this one before its reload, or another one still
    // running the old code — is the one that would offer it again: the install is
    // what a window remembers, whichever row ran it. The check time it already
    // had is kept, since a check that did not run is not a check that did.
    assert.ok(
      install.includes("await this.updateMemory.write({") &&
        install.includes("checkedAt: this.updateMemory.read()?.checkedAt ?? Date.now()") &&
        install.includes("installedVersion: check.latest,"),
      "the install is remembered whichever row ran it, so a window that did not run it offers nothing",
    );
    assert.ok(
      !install.includes("this.checkForUpdates("),
      "and the one that stands reports what it put in VS Code rather than reading the version still running",
    );
    assert.ok(
      install.includes("if (probe === this.updateProbe) {") &&
        install.includes('stage: "install", message: messageOf(error)'),
      "while a failure is reported only to the dialog that is still up",
    );
    // A check made after an install cannot see it — the panel still runs the
    // version that started, which is what the check compares — so the release
    // the install put in VS Code is reported again as installed, and the row
    // that installs it is not offered a second time.
    const check = chat
      .slice(chat.indexOf("async checkForUpdates("), chat.indexOf("private async installUpdate("))
      .replace(/\s+/g, " ");
    assert.ok(
      check.includes("const installed = this.installedUpdate;") &&
        check.includes("if (installed && check.latest === installed.latest) {") &&
        check.includes('return { k: "installed", check: installed };'),
      "a check made after an install reports that install rather than offering it again",
    );
    // The temporary directory a download landed in does not outlive the install
    // that used it, whether it worked or not.
    assert.ok(
      install.includes("finally { this.installing = false; if (download) removeDownload(download); }"),
      "the download is cleaned up on every path out",
    );
  });

  it("notices a newer release on activation, without waiting to be asked", () => {
    // VS Code updates what it installed from the Marketplace, and this
    // extension is a `.vsix` from the release page: nothing but the panel will
    // ever notice its own newer release, so the launch asks rather than the
    // user. It asks in the background — activation does not wait on GitHub, and
    // the panel's own dialog is not opened at a user who did not ask for it —
    // and the answer is a VS Code notification carrying the action that
    // finishes the job.
    const launch = extension.slice(extension.lastIndexOf("controller.syncActiveEditor()"));
    assert.ok(
      launch.includes("controller.checkForUpdatesInBackground()"),
      "the launch asks the controller for its own check",
    );
    assert.ok(
      launch.includes(".catch(") && launch.includes("output.appendLine"),
      "and a check that could not run is the output channel's, not an unhandled rejection",
    );
    assert.ok(
      extension.includes('const UPDATE_STATE_KEY = "oxide.update";') &&
        extension.includes("context.globalState"),
      "what a launch remembers is the window's own state, since the check is about the extension",
    );
    assert.ok(
      extension.includes("updateMemory(context)"),
      "and that memory is what the controller is built with",
    );

    const background = chat.slice(
      chat.indexOf("async checkForUpdatesInBackground("),
      chat.indexOf("private announceInstalled("),
    );
    assert.ok(
      background
        .replace(/\s+/g, " ")
        .includes("if (!sharedSettingsFor(folder, this.deps).checkForUpdates) return;"),
      "the shared checkForUpdates key gates it, the way the terminal's /updates does",
    );
    assert.ok(
      background.includes("this.updateMemory.read()") &&
        background.includes("shouldBackgroundCheck(memory, this.version, now)"),
      "and a launch inside the interval asks again only when it is due",
    );
    assert.ok(
      background.includes("this.updateMemory.write({") &&
        background.includes("checkedAt: now, installedVersion: memory?.installedVersion ?? \"\""),
      "the answer is remembered whether or not it resolved anything",
    );
    assert.ok(
      !background.includes("this.showDialog(") &&
        !background.includes("this.closeDialog()") &&
        !background.includes("this.showNotice("),
      "nothing is painted or closed over whatever the window is showing",
    );
    assert.ok(
      background.includes("backgroundAction(check)"),
      "what to do with the release is the shared core's decision",
    );
    // The release that carries the file this editor installs is offered with
    // the row that starts it, as the check a marketplace extension gets would
    // be: the file is fetched when that row is pressed rather than written into
    // the editor unasked, and the install itself is the dialog's own machinery
    // run without the dialog. It is remembered as this window's install so the
    // dialog reports it rather than offering it again, and announced with the
    // restart once VS Code holds the release.
    assert.ok(
      background.includes("vscode.window.showInformationMessage(") &&
        background.includes("installChoice,") &&
        background.includes("if (choice !== installChoice) return;") &&
        background.includes("if (this.installing) return;"),
      "the install is the notification's own row, and a second one is never run over the first",
    );
    assert.ok(
      background.includes("await this.runInstall(check, action.vsix, false)") &&
        !background.includes("installedVersion: check.latest"),
      "and that row runs the dialog's own download, checksum and hand-over without its dialog, remembering it through the install alone",
    );
    assert.ok(
      background.includes("this.announceInstalled(check)"),
      "and it is announced only once VS Code holds the release",
    );
    const install = chat.slice(
      chat.indexOf("private async runInstall("),
      chat.indexOf("private async installLegacyCli("),
    );
    assert.ok(
      install.includes('if (report) this.showDialog(updateDialog({ k: "installing"'),
      "the panel's dialog follows a click, and a launch's own install paints none of it",
    );
    assert.ok(
      install.includes("if (!report) return false;") && install.includes("if (report) this.showDialog("),
      "a launch's install fails into the output channel rather than a dialog nobody opened",
    );
    // The transcript and the dialog are one report of a click and one of a
    // launch, and which one a window gets is not the install's to guess: a
    // launch's own install says so through the notification its caller raises,
    // never by writing into whatever conversation was on screen when it started.
    assert.ok(
      install
        .replace(/\s+/g, " ")
        .includes(
          'if (report) { this.showNotice(this.t("surface.installedOxideValue", "Installed Oxide {value}.", { value: check.latest })); this.showDialog(updateDialog({ k: "installed", check }, this.languageInfo)); }',
        ),
      "so the launch's own install reports itself to the panel nowhere at all",
    );
    assert.ok(
      background.includes("this.openRelease(check.releaseUrl)") &&
        chat.includes('const notesChoice = this.t("dialog.update.notes", "Release notes");'),
      "a release with no file to install is pointed at, not offered an install nothing could run",
    );

    // The notification is the whole report, and it carries the action that
    // finishes the job: VS Code holds the new version, and the code running here
    // is the one it replaced until the window is reloaded.
    const announce = chat.slice(chat.indexOf("private announceInstalled("));
    assert.ok(
      announce.includes('"Oxide {value0} was installed. Restart the window to run it."'),
      "the installed release is named with what is left to do",
    );
    assert.ok(
      chat.includes('const restartChoice = this.t("extension.restartWindow", "Restart Window");') &&
        dialogs.includes('row("", t("ui.restartWindow", "Restart Window")'),
      "the restart is the same control the panel's dialog offers, named the same way",
    );
    assert.ok(
      announce.includes("if (choice === restartChoice) this.reloadWindow();"),
      "and its click goes through the reload that puts the new version in charge",
    );
    assert.ok(
      chat.includes('this.t("extension.later", "Later")') &&
        chat.includes('const installChoice = this.t("ui.install", "Install {value0}", { value0: check.latest });'),
      "with the way out of the notification, and the row that starts the install",
    );
    assert.ok(
      background.includes('"Oxide {value0} is available (installed: {value1})."'),
      "a release the panel cannot install is offered, naming what is running now",
    );
  });

  it("handles every message the webview sends", () => {
    // The webview is plain JavaScript with no type checking of its own, so a
    // mistyped `k` would silently do nothing: every kind it posts has to have a
    // case in the view's message switch.
    const kinds = new Set<string>();
    for (const match of renderer.matchAll(/postMessage\(\s*\{\s*k:\s*"([A-Za-z]+)"/g)) {
      kinds.add(match[1]);
    }
    assert.ok(kinds.size >= 8, `found the webview's messages (${[...kinds].join(", ")})`);
    for (const kind of kinds) {
      assert.ok(chatView.includes(`case "${kind}":`), `the host handles "${kind}"`);
    }
  });

  it("handles every message the host sends into the composer", () => {
    // The other direction of the same bargain: a host message with no case in
    // the renderer is an insert that silently never happens.
    for (const kind of ["insert", "focusComposer"]) {
      assert.ok(renderer.includes(`case "${kind}":`), `the view handles "${kind}"`);
    }
  });

  it("offers the editor's own chrome: the toolbar, the caret toggle and the insert key", () => {
    // Claude Code's editor chrome, in oxide's own words: the panel's icon on
    // the editor toolbar, a key that toggles the caret between the editor and
    // the composer, and a key that writes the file and the selection into the
    // composer as the `@path` reference the CLI expands.
    const open = manifest.contributes.commands.find((entry) => entry.command === "oxide.openChat");
    assert.ok(open?.icon, "Open Chat carries the icon a toolbar draws");
    const toolbar = manifest.contributes.menus["editor/title"] ?? [];
    assert.ok(
      toolbar.some(
        (entry) => entry.command === "oxide.openChat" && entry.when === "resourceScheme == file",
      ),
      "the editor toolbar offers it",
    );

    const bindings = new Map(
      manifest.contributes.keybindings.map((entry) => [entry.command, entry] as const),
    );
    assert.deepEqual(
      { key: bindings.get("oxide.focusInput")?.key, mac: bindings.get("oxide.focusInput")?.mac },
      { key: "ctrl+escape", mac: "cmd+escape" },
    );
    assert.deepEqual(
      {
        key: bindings.get("oxide.insertReference")?.key,
        when: bindings.get("oxide.insertReference")?.when,
      },
      { key: "alt+k", when: "editorTextFocus" },
    );
  });

  it("leaves the caret in the composer when the panel is brought forward", () => {
    // The toolbar mark, the status bar and the palette are one command, and a
    // click to chat is a click to type: focusing a webview view does not focus
    // its own DOM, so the caret has to be sent separately.
    const open = extension.slice(extension.indexOf('"oxide.openChat",'));
    assert.ok(
      open.slice(0, open.indexOf("oxide.newSession")).includes("controller.focusComposer()"),
      "raising the panel puts the caret in the message box",
    );
  });

  it("toggles the caret from what the pane reported, not from what is on screen", () => {
    // The composer's own text belongs to the pane, and there is a pane in the
    // activity bar and one in the secondary side bar: `Cmd+Esc` has to know
    // which side the caret is on, and the panel is the only thing that knows.
    const toggle = extension.slice(
      extension.indexOf('"oxide.focusInput"'),
      extension.indexOf('"oxide.insertReference"'),
    );
    assert.ok(toggle.includes("controller.chatFocused"), "it asks the controller");
    assert.ok(toggle.includes('"workbench.action.focusActiveEditorGroup"'), "and hands the caret back");
    assert.ok(toggle.includes("controller.focusComposer()"), "and puts it in the box");
    assert.ok(
      chat.includes('{ k: "focusComposer" }'),
      "the controller asks the pane it belongs to, since focusing a pane is not focusing its box",
    );
    // A pane that is still being built has no listener yet, so what was asked
    // for waits for the `ready` that says one is there.
    assert.ok(chat.includes("noteReady"), "the request is kept until a pane is listening");
    assert.ok(chatView.includes("this.controller.noteReady(view)"), "and applied then");
    assert.ok(
      /readyViews\.has\(view\)/.test(chat),
      "and only a pane that has said so is posted into at all",
    );
    assert.ok(chat.includes("this.pendingComposer.push(message)"), "the insert waits with it");
    assert.ok(chatView.includes('this.controller.noteViewFocus(view, true)'), "the pane reports `focus`");
    assert.ok(chatView.includes('this.controller.noteViewFocus(view, false)'), "and `blur`");
  });

  it("reads the file and the selection in the host, and only splices in the view", () => {
    const insert = extension.slice(
      extension.indexOf('"oxide.insertReference"'),
      extension.indexOf('"oxide.newSession"'),
    );
    assert.ok(insert.includes("vscode.window.activeTextEditor"), "the host reads the editor");
    assert.ok(insert.includes("fileReference("), "and builds the reference");
    assert.ok(insert.includes("controller.insertReference(reference)"), "and hands it over");
    assert.ok(
      chat.includes('{ k: "insert", text: reference }'),
      "the controller sends the reference, not the file's text",
    );
  });

  it("keeps a chat in the checkout it was started in", () => {
    // A worktree is another checkout of the project on its own branch, so the
    // folder a turn runs in is the checkout rather than the folder on screen:
    // every path that asks the controller where a turn goes reads `cwd()`, so
    // that is where the choice has to be honoured for the CLI to be spawned
    // there — sessions, snapshots and the change card all follow it.
    assert.ok(
      chat.includes("return this.worktree ?? this.activeFolder;"),
      "the run's folder is the checkout when one is picked",
    );
    // The listing and its changes come from the CLI's own store, so a worktree
    // made in the terminal or the desktop app is listed here too.
    assert.ok(chat.includes("worktreeListArgs(folder)"), "the listing is the CLI's");
    assert.ok(chat.includes("parseWorktrees(result.stdout)"), "the rows are the CLI's answer");
    // A resumed thread continues in the folder its own header recorded, which is
    // how a worktree thread opened from the history runs there rather than in
    // the folder the reader happens to have open.
    assert.ok(
      chat.includes("this.worktree = sessionWorktree(folder, history.cwd)"),
      "a resumed thread keeps its own checkout",
    );
    // The checkout belongs to the task: picking one starts a chat rather than
    // moving the one on screen, and a running turn refuses the switch outright —
    // its tools are writing in the checkout it began in.
    const select = chat.slice(chat.indexOf("private selectWorktree(value: string)"));
    const body = select.slice(0, select.indexOf("private async createWorktree"));
    assert.ok(body.includes("this.turn"), "a running turn refuses the switch");
    assert.ok(body.includes("this.newSession()"), "a picked checkout starts a chat");
    assert.ok(body.includes("this.worktree = entry ? entry.path : null"));
  });

  it("handles every action a dialog row can post", () => {
    // A row carries the action the panel performs for it, and the webview posts
    // that action back verbatim. An action with no case in the controller is a
    // button that silently does nothing — which is what a delete that never
    // deletes, or a session row that never opens, looks like.
    const actions = new Set<string>();
    for (const match of dialogs.matchAll(/(?:buttonAction|refreshAction|action): ([A-Z_]+)/g)) {
      actions.add(match[1]);
    }
    assert.ok(actions.size >= 5, `found the dialog actions (${[...actions].join(", ")})`);
    for (const action of actions) {
      assert.ok(chat.includes(`case ${action}:`), `${action} is handled by the controller`);
    }
    // The confirm row a delete opens has to lead somewhere, too.
    assert.ok(actions.has("SESSION_PIN") && actions.has("SESSION_ARCHIVE"));
  });

  it("routes a question answer to the running turn", () => {
    // A question card that settled without a frame would leave the `ask` call
    // waiting for the answer until the broker's timeout, so the panel shows an
    // answered card while the agent sits there. The card lives in the run's own
    // transcript — the panel's only while the reader is still in its thread — so
    // an answer written from another thread settles the card where it was
    // painted rather than in a conversation that never asked.
    const answer = chat.slice(
      chat.indexOf("answerQuestion(requestId"),
      chat.indexOf("stop():"),
    );
    assert.ok(
      answer.includes("(this.runTranscript ?? this.transcript).answerQuestion(requestId, answers)"),
    );
    assert.ok(answer.includes("turn.answer(requestId, answers)"), "the frame is written too");
  });

  it("names the header's new-chat button the way the command is named", () => {
    // One action, two places that say its name: the palette entry and the
    // button's tooltip, which is also the name a screen reader reads out. The
    // palette keeps the title case VS Code expects and the panel's own labels
    // are sentence case, so the two agree on the words rather than the caps —
    // what must not happen is the button going on offering the old action.
    const command = manifest.contributes.commands.find(
      (entry) => entry.command === "oxide.newSession",
    );
    assert.equal(command?.title, "New Chat");
    const at = chatView.indexOf('id="new-session"');
    const button = chatView.slice(at, chatView.indexOf("</button>", at));
    for (const attribute of ["title", "aria-label"]) {
      const value = new RegExp(`${attribute}="([^"]+)"`).exec(button)?.[1];
      assert.equal(value?.toLowerCase(), command!.title.toLowerCase(), `${attribute} agrees`);
    }
    assert.ok(!chatView.includes("New session"), "the old name is gone from the header");
  });

  it("marks the open thread wherever the session listing is rebuilt", () => {
    // The listing says which thread you are in and offers to close it, so a
    // rebuild that composes it without that id — the one after a failed delete
    // did — drops the mark and turns the first row into one that promises a
    // fresh thread instead. It is composed in exactly one place, which supplies
    // it, and every redraw goes through that place.
    assert.equal(
      (chat.match(/showDialog\(\s*sessionDialog\(/g) ?? []).length,
      1,
      "the session listing is composed in one place",
    );
    const helper = chat.slice(
      chat.indexOf("private showSessions("),
      chat.indexOf("async resumeSession("),
    );
    assert.ok(
      helper.replace(/\s+/g, " ").includes(
        "sessionDialog( this.sessions, this.transcript.sessionId, note, this.liveSession(), this.sessionQuery, this.liveRun(), this.languageInfo )",
      ),
      "and that place passes the open thread's id, its live stand-in, the filter and the turn's own thread",
    );
    // The sites that repaint it: the load, its failure, the listing itself, a
    // row while a turn runs, a delete while a turn runs, a failed delete and a
    // keystroke in the search box.
    assert.ok(
      (chat.match(/this\.showSessions\(/g) ?? []).length >= 6,
      "every redraw uses it rather than composing the dialog again",
    );
  });

  it("toggles the session history from the header", () => {
    // One button for the listing the command names: the click that opens it is
    // the click that closes it, which is the one thing the header can offer
    // without a state for the button to contradict — so the panel's own history
    // control is a toggle rather than a button that reopens what is already up.
    const command = manifest.contributes.commands.find(
      (entry) => entry.command === "oxide.resumeSession",
    );
    assert.equal(command?.title, "Session History");
    const at = chatView.indexOf('id="resume-session"');
    const button = chatView.slice(at, chatView.indexOf("</button>", at));
    const label = "Session history";
    for (const attribute of ["title", "aria-label"]) {
      const value = new RegExp(`${attribute}="([^"]+)"`).exec(button)?.[1];
      assert.equal(value, label, `${attribute} names the button`);
    }
    // The panel and the palette name it with the same words — the palette title
    // case like the manifest's other entries, the panel sentence case like its
    // own chrome — so a reader who asked for one finds the other.
    assert.equal(label.toLowerCase(), command!.title.toLowerCase());
    // The state lives in the markup, and the element it acts on is named, so a
    // screen reader reads the same toggle the panel paints.
    assert.ok(button.includes('aria-expanded="false"'), "it says whether the listing is up");
    assert.ok(button.includes('aria-controls="dialog"'), "and which element it shows");
    assert.ok(
      renderer.includes(
        'historyButton.setAttribute("aria-expanded", dialog && dialog.kind === "sessions"',
      ),
      "the renderer keeps that state in step with what it paints",
    );

    const toggle = chat.slice(
      chat.indexOf("async resumeSession("),
      chat.indexOf("async openSessions("),
    );
    assert.ok(
      toggle.includes('if (this.dialog?.kind === "sessions")'),
      "a listing already up is what the click closes",
    );
    assert.ok(toggle.includes("this.closeDialog()"));
    assert.ok(toggle.includes("await this.openSessions()"), "and otherwise it opens");
    // Reading the store is all opening does: the rows refuse to switch threads
    // while a turn owns the session file, so the listing itself can be read
    // mid-turn rather than being a button that answers with a notice.
    const open = chat.slice(chat.indexOf("async openSessions("), chat.indexOf("searchSessions("));
    assert.equal(open.includes("this.turn"), false, "a listing is readable while a turn runs");
    assert.ok(
      open.includes('if (this.dialog?.kind !== "sessions") return;'),
      "and an answer to a listing closed while it was read is dropped",
    );
    // `/session` asks for the listing rather than toggling it: a command that
    // names the history should not answer by closing it, whether it was typed in
    // the composer or taken from the `/` menu.
    assert.equal(
      /case "session":[\s\S]*?return this\.openSessions\(\)/.test(chat),
      true,
      "the command opens the history",
    );
    assert.equal(
      /case "session":[\s\S]*?return this\.resumeSession\(\)/.test(chat),
      false,
      "and never the toggle",
    );
    const panel = chat.slice(
      chat.indexOf("private async runPanelCommand("),
      chat.indexOf('case "new":'),
    );
    assert.ok(
      panel.includes("return this.openSessions();"),
      "the palette's own `/session` row opens it too",
    );
  });

  it("filters the session listing in the host rather than the webview", () => {
    // The rows are the store's own answer, so the query is applied where they
    // are: the view asks, the host composes the narrowed listing — count and
    // note together — and the renderer never decides which thread matches.
    assert.ok(renderer.includes('vscode.postMessage({ k: "dialogSearch"'), "the box asks");
    assert.ok(
      chatView.includes('case "dialogSearch":'),
      "and the question reaches the controller",
    );
    const search = chat.slice(
      chat.indexOf("searchSessions(text: string)"),
      chat.indexOf("private async continueSession("),
    );
    assert.ok(search.includes("this.sessionQuery = text"), "the filter is the controller's");
    assert.ok(search.includes("this.showSessions()"), "and the redraw goes through one place");
    assert.ok(
      search.includes('this.dialog?.kind !== "sessions"'),
      "a keystroke that outlived its listing does nothing",
    );
    assert.ok(dialogs.includes("filterSessions(named, query)"), "filtered where the rows are");
    assert.equal(
      renderer.includes("filterSessions"),
      false,
      "the renderer never filters rows of its own",
    );
  });

  it("keeps an open session listing in step with the store it lists", () => {
    // The store catches up to a thread while its turn runs, so a listing left
    // open has to be read again: without it the thread on screen is missing
    // from the list of threads until the listing is closed and opened again.
    const sync = chat.slice(
      chat.indexOf("private async syncSessions("),
      chat.indexOf("async resumeSession("),
    );
    assert.ok(
      sync.includes('this.dialog?.kind !== "sessions"'),
      "only a session listing is repainted",
    );
    assert.ok(
      sync.includes("parseSessionList(result.stdout)"),
      "and it is read the way the listing opened with it",
    );
    assert.ok(sync.includes("this.showSessions()"), "through the one place that composes it");
    assert.equal(
      (sync.match(/this\.dialog\?\.kind !== "sessions"/g) ?? []).length,
      2,
      "and a listing closed while the read was in flight is left closed",
    );

    // The two reads overlap — the header's, taken before the store has the
    // thread, and the exit's, taken after — so each takes the next token and
    // only the newest, for the folder it was taken in, is applied. Without it
    // the older answer can land last and hide the row again.
    assert.ok(
      sync.includes("const sync = ++this.sessionsSync"),
      "a refresh takes the next token",
    );
    assert.ok(
      sync.includes("if (sync !== this.sessionsSync || cwd !== this.cwd()) return;"),
      "and a superseded answer is dropped",
    );

    // The two moments a session is written: the header naming the thread, and
    // the turn ending. The id compared is the one the run's own transcript
    // reports — the thread being written is the run's, which is not the one on
    // screen once the reader has opened another conversation.
    const events = chat.slice(
      chat.indexOf("private handleEvent("),
      chat.indexOf("private handleExit("),
    );
    assert.ok(
      events.includes("const run = this.runTranscript ?? this.transcript;"),
      "a streamed event is applied to the run's own thread",
    );
    assert.ok(
      events.includes("const id = run.sessionId;") &&
        events.includes("if (run.sessionId !== id) void this.syncSessions()"),
      "and the listing is refreshed for the thread it names",
    );
    const exit = chat.slice(chat.indexOf("private handleExit("), chat.indexOf("async resumeSession("));
    assert.ok(exit.includes("void this.syncSessions()"), "and so does a finished turn");

    // Opening the listing is the same read, so it takes the next token too: one
    // still in flight from a turn that just ended is dropped instead of painting
    // over the rows the reader asked for.
    const opened = chat.slice(
      chat.indexOf("async resumeSession("),
      chat.indexOf("continueSession("),
    );
    assert.ok(opened.includes("++this.sessionsSync"), "the listing supersedes an older read");
    assert.ok(
      opened.includes("sync !== this.sessionsSync || cwd !== this.cwd()"),
      "and is dropped when it is superseded itself",
    );
  });

  it("offers pin and archive while reserving deletion for the CLI", () => {
    const actions = chat.slice(chat.indexOf("private async changeSession("), chat.indexOf("// ---------- dialogs ----------"));
    assert.ok(actions.includes('action === "archive" && running'));
    assert.ok(actions.includes('sessionActionArgs(id, operation)'));
    assert.ok(actions.includes("oxide session delete {value0}"));
    assert.ok(!chat.includes("sessionDeleteArgs") && !chat.includes("confirmDeleteSession"));
  });

  it("tracks the file being edited, and reads it when the message goes", () => {
    // The chip belongs to the editor, so the editor is what keeps it in step: a
    // subscription that is dropped, or an activation that never syncs, leaves
    // the panel attributing a file nobody is editing to the next message.
    const subscription = extension.slice(extension.indexOf("onDidChangeActiveTextEditor"));
    assert.ok(subscription.includes("controller.syncActiveEditor()"), "the editor keeps it in step");
    assert.ok(
      extension
        .slice(extension.lastIndexOf("refreshStatus();"))
        .includes("controller.syncActiveEditor()"),
      "a file already open at activation is tracked too",
    );
    assert.ok(chat.includes("this.syncActiveEditor()"), "a setting change re-reads the setting");
    assert.equal(
      manifest.contributes.configuration.properties["oxide.autoContext"]?.default,
      true,
      "and the setting is the one it reads",
    );

    // The text is read when the message goes rather than painted into the chip,
    // so the run receives the buffer, unsaved edits included.
    const prepare = chat.slice(
      chat.indexOf("private prepareSend("),
      chat.indexOf("private ", chat.indexOf("private prepareSend(") + 1),
    );
    assert.ok(prepare.includes("this.autoBlock()"), "the tracked file is read at send time");
    assert.ok(
      prepare.includes("carried.has(tracked.path)"),
      "and a file already carried is not sent twice",
    );

    // The ✕ takes it out of the message without forgetting the file, so the
    // next one opened brings the chip back...
    const remove = chat.slice(chat.indexOf("removeChip(id: number)"), chat.indexOf("clearChips(): void"));
    assert.ok(remove.includes("this.autoHidden = true"), "the ✕ hides the tracked chip");
    const sync = chat.slice(chat.indexOf("syncActiveEditor()"), chat.indexOf("private autoChip()"));
    assert.ok(sync.includes("this.autoHidden = false"), "and another file brings it back");
    // ...while Clear takes it with the rest, and a new or resumed thread keeps
    // it, since it is not a chip attached to the conversation on screen.
    assert.ok(chat.includes("this.autoHidden = this.auto !== null;"), "Clear takes it with the rest");
    // A new or resumed thread sets the chips the user attached aside for the
    // thread they were attached in, as a desktop tab keeps its own composer, and
    // hands the thread opened the ones it was left with.
    assert.ok(
      (chat.match(/this\.parkChips\(\);/g) ?? []).length >= 3 &&
        (chat.match(/this\.restoreChips\(\);/g) ?? []).length >= 3,
      "switching threads parks the attached chips rather than dropping them",
    );
    const park = chat.slice(chat.indexOf("private parkChips("), chat.indexOf("private restoreChips("));
    assert.ok(!park.includes("autoHidden"), "the tracked file's chip is the editor's, so it is not parked");
  });

  it("narrows the tracked chip to a selection, and sends those lines", () => {
    // A selection is context the reader made, so the same chip follows it —
    // which needs the selection subscription, or the panel would go on holding
    // a whole file after the reader had selected three lines of it.
    assert.ok(
      extension
        .slice(extension.indexOf("onDidChangeTextEditorSelection"))
        .includes("controller.syncActiveEditor()"),
      "the selection keeps the chip in step too",
    );
    const sync = chat.slice(chat.indexOf("syncActiveEditor()"), chat.indexOf("private autoChip()"));
    assert.ok(sync.includes("selectionLines("), "the tracked state carries the lines");
    assert.ok(
      sync.includes("sameRange("),
      "and moving the caret inside them is not a change worth repainting for",
    );
    // The reference the insert shortcut writes is read by the same rule, so a
    // drag that stopped where a line starts does not name that line in either.
    const insert = extension.slice(
      extension.indexOf('"oxide.insertReference",'),
      extension.indexOf("oxide.newSession"),
    );
    assert.ok(insert.includes("selectionLines("), "the shortcut reads a selection the same way");

    // A chip removed for the file already tracked stays out: narrowing to a new
    // selection in it is the same chip following the reader, not the next file
    // the ✕ did not answer for, so it keeps its id and its hidden state.
    const same = sync.slice(sync.indexOf("this.auto?.file !== wanted"));
    assert.ok(
      same.indexOf("this.autoHidden = false") < same.indexOf("} else {"),
      "only another file brings the removed chip back",
    );
    assert.ok(same.includes("this.auto.selection = selection"), "and the chip keeps its id");

    // The chip is the only place the reader can see what the next message will
    // carry, so it names the lines and says them in words as well.
    const chip = chat.slice(chat.indexOf("private autoChip()"), chat.indexOf("private autoBlock()"));
    assert.ok(chip.includes("contextLabel("), "the label is the same path:5-10 spelling");
    assert.ok(chip.includes("selected — sent with the next message"), "with the words behind it");

    // And what goes is the slice the label named — the same rule a ranged `@`
    // reference inlines — not the whole file the lines came out of.
    const block = chat.slice(chat.indexOf("private autoBlock()"));
    assert.ok(block.includes("sliceLines(text, start, end)"), "the block is the selection");
    assert.ok(
      block.includes("startLine: start, endLine: end"),
      "under the range's own header, so the model is told which lines it read",
    );
  });

  it("completes an @path from the project's own files, in the shared core", () => {
    // The token and the rows come from `core/at.ts` — the rules the terminal
    // filters its own list by — so a reference is completed from what the CLI
    // would offer, and the view only splices in the row it was handed.
    const complete = chat.slice(
      chat.indexOf("async completeAt("),
      chat.indexOf("private async readWorkspacePaths("),
    );
    assert.ok(complete.includes("atToken("), "the host reads the token, not the view");
    assert.ok(complete.includes("atSuggestions("), "and ranks the rows in the shared core");
    assert.ok(
      complete.includes("this.workspacePathList()"),
      "from the project's paths, the one part the view cannot know",
    );
    assert.ok(
      complete.includes('{ k: "atSuggestions", seq,'),
      "and labels the answer, so a list for a moved caret is dropped",
    );
    assert.equal(
      renderer.includes("atToken"),
      false,
      "the renderer never decides what a token is",
    );

    // The listing is the search provider's, so the exclude settings decide what
    // is offered, and it is read once per folder rather than per keystroke.
    const walk = chat.slice(chat.indexOf("private async readWorkspacePaths("));
    assert.ok(walk.includes("vscode.workspace.findFiles("), "the listing is the workspace's");
    assert.ok(walk.includes("this.pathCache = { root, paths"), "and is remembered per folder");
    assert.equal(
      (walk.match(/this\.folder\(\)\?\.uri\.fsPath !== root/g) ?? []).length,
      1,
      "a walk is not answered after the folder it started in has moved on",
    );
    assert.equal(
      (chat.match(/this\.pathCache = null;/g) ?? []).length,
      2,
      "the project caches' one reset (settings, window focus) and a finished turn are what re-read it",
    );
    assert.ok(
      chatView.includes('case "completeAt":'),
      "the webview's question reaches the controller",
    );
  });

  it("lists the project's commands and skills from the CLI's own catalog", () => {
    // The `/` palette is the CLI's listing — the one the terminal's menu and the
    // desktop app's palette draw — so a skill a project defines is offered with
    // its description and, once taken, is a message the CLI expands. The panel
    // does not walk the discovery directories itself.
    const complete = chat.slice(
      chat.indexOf("async completePalette("),
      chat.indexOf("private async readCommands("),
    );
    assert.ok(
      complete.includes("if (atToken(value, caret)) return this.completeAt(value, caret, seq);") &&
      complete.indexOf("atToken(value, caret)") < complete.indexOf("await this.commands()"),
      "an @path under the caret in skill arguments takes priority over the slash palette",
    );
    assert.ok(complete.includes("this.commands()"), "the rows come from the catalog");
    assert.ok(complete.includes("commandRows("), "and are ranked in the shared module");
    assert.ok(complete.includes('k: "paletteRows"'), "labelled with the question it answers");

    const load = chat.slice(
      chat.indexOf("private async commands("),
      chat.indexOf("private async readCommands("),
    );
    assert.ok(load.includes("this.readCommands(root)"), "the palette's read is shared");
    assert.ok(
      load.includes("if (this.commandCache?.root === root) return this.commandCache.entries;"),
      "an answer is kept with the folder it came from, so another one cannot borrow it",
    );

    const read = chat.slice(
      chat.indexOf("private async readCommands("),
      chat.indexOf("private async workspacePathList("),
    );
    assert.ok(read.includes('["command", "--json"]'), "the catalog is the CLI's own answer");
    assert.ok(read.includes("parseCommandList("), "parsed into the panel's shape");
    assert.ok(read.includes("this.commandCache = { root, entries }"), "and remembered per project");
    assert.ok(
      read.includes("this.commandCache = { root, entries: [] }"),
      "a failed read is remembered too, so a broken CLI is spawned once",
    );
    assert.equal(
      (read.match(/this\.folder\(\)\?\.uri\.fsPath !== root/g) ?? []).length,
      2,
      "and an answer that outlived its folder is neither returned nor kept",
    );
    assert.equal(
      (chat.match(/this\.commandCache = null;/g) ?? []).length,
      2,
      "the project caches' one reset (settings, window focus) and a finished turn are what re-read it",
    );

    // The view draws the rows it is handed: it cannot know what the project
    // holds, and a second copy of the rules there would drift.
    assert.equal(
      renderer.includes("parseCommandList"),
      false,
      "the renderer never reads the catalog",
    );
    assert.ok(
      renderer.includes('{ k: "completePalette"'),
      "the view asks for the rows rather than listing its own",
    );
    assert.ok(
      chatView.includes('case "completePalette":'),
      "the webview's question reaches the controller",
    );

    // Taking a row is what activates a skill: `/name` is the message the CLI
    // expands, while a built-in is one the panel performs itself, and one it has
    // no action for is answered rather than shipped to the model as a prompt.
    const send = chat.slice(
      chat.indexOf("async send("),
      chat.indexOf("private ", chat.indexOf("async send(")),
    );
    assert.ok(
      send.includes("routeCommand(await this.commands(), message)"),
      "send routes a slash command",
    );
    assert.ok(send.includes("runPanelCommand("), "performing a built-in the panel owns");
    assert.ok(send.includes("is not one this panel runs"), "and saying so for one it cannot");
    assert.ok(
      send.indexOf("routeCommand(") < send.indexOf("this.turn.steer"),
      "a built-in is not queued or steered as a prompt either",
    );
  });

  it("answers the client commands in the panel instead of prompting them", () => {
    // `/mcp` and `/session` are the commands a front-end performs itself, so a
    // message that reaches the prompt path would ask the model what a server
    // list is rather than showing it. Which names those are is the catalog's own
    // list (`palette.test.ts` routes them), so the panel keeps none here.
    const send = chat.slice(chat.indexOf("async send("), chat.indexOf("private ", chat.indexOf("async send(")));
    assert.equal(
      /isMcpCommand|isSessionCommand/.test(send),
      false,
      "send keeps no list of names of its own",
    );
    assert.ok(send.includes("routeCommand(await this.commands(), message)"), "the catalog decides");
    assert.ok(
      send.indexOf("routeCommand(") < send.indexOf("this.turn.steer"),
      "a built-in is answered before a message is queued, steered or prompted",
    );
  });

  it("sends an image on its own, and a busy message keeps its own chips", () => {
    // An image with no question is still a message the CLI accepts (`@shot.png`
    // with nothing typed is media, not an empty prompt), so the host must not
    // refuse it; it is only empty when there is neither text nor media.
    const prepare = chat.slice(
      chat.indexOf("private prepareSend("),
      chat.indexOf("private ", chat.indexOf("private prepareSend(") + 1),
    );
    assert.ok(
      prepare.includes("buildPrompt(expanded.inlined, carriedBlocks)"),
      "@path blocks land where they were typed, not above the message",
    );
    assert.equal(
      prepare.includes("isAttachmentPath"),
      false,
      "and a block stays prompt text whatever its name says — the CLI reads the bytes",
    );
    assert.ok(
      prepare.includes("if (!prompt && images.length === 0)"),
      "a message is only empty when it has neither prompt text nor media",
    );

    // Queue stays in the controller so it can be edited, deleted and reordered;
    // Steer is handed to the active RPC process before clearing the composer.
    const send = chat.slice(
      chat.indexOf("async send("),
      chat.indexOf("private ", chat.indexOf("async send(")),
    );
    const steer = send.indexOf("this.turn.steer(prepared.prompt, prepared.images, false)");
    assert.ok(
      steer >= 0 && steer < send.indexOf("this.dropComposerChips()", steer),
      "a steering message is handed to the active turn before the composer is cleared",
    );
    assert.ok(
      send.includes("const accepted = await this.turn.steer") &&
        send.includes("if (!accepted)") &&
        send.includes("this.queue.push(prepared)"),
      "a busy message is retained when the active process cannot acknowledge delivery",
    );
    assert.ok(send.includes("this.startTurn(prepared, true)"), "an idle send starts its own turn");
    assert.ok(
      send.includes('this.t("ui.queued", "Queued: {value0}"') &&
        send.includes('"Steering: {value0}"'),
      "the selected busy behavior is announced",
    );
    assert.ok(
      send.includes("broadcastItem((this.runTranscript ?? this.transcript).pushUser(prepared.message"),
      "and its bubble appears in the thread the turn is in",
    );

    assert.ok(send.includes('if (mode === "queue")'));
    assert.ok(
      chat.includes('if (draft.length > 0 || this.contextCount > 0)') &&
        chat.includes('Send or clear the current draft before editing a queued message.'),
      "editing a queued item refuses to overwrite an unsent draft",
    );
  });

  it("shows a provisional title immediately and replaces it with the generated title", () => {
    // The first-message summary prevents a blank header while the provider is
    // working. The shared core then emits the generated title, which names both
    // the open thread and a run parked while another thread is being read.
    const status = chat.slice(chat.indexOf("private broadcastStatus()"), chat.indexOf("get running"));
    assert.ok(status.includes("title: this.threadTitle()"), "the status carries the title");
    assert.ok(
      renderer.includes('titleLabel.textContent = message.title || t("panel.newChat", "New chat")'),
      "and the webview paints it over the placeholder",
    );
    const events = chat.slice(chat.indexOf("private handleEvent("), chat.indexOf("private handleExit("));
    assert.ok(events.includes('event.type === "session_title"'));
    assert.ok(events.includes("this.runTitle = title"));
    assert.ok(events.includes("this.sessionTitle = title"));
    assert.ok(events.includes("void this.syncSessions()"));
  });

  it("keeps a run's output in the thread it was started in", () => {
    // A turn owns the conversation it began in: the reader may open another
    // thread while it runs, and everything the CLI streams still belongs to the
    // thread the prompt was typed into — a delta, a tool card and the turn's
    // change card are the reply to that message, not to whatever is on screen.
    const events = chat.slice(
      chat.indexOf("private handleEvent("),
      chat.indexOf("private handleExit("),
    );
    assert.ok(events.includes("const run = this.runTranscript ?? this.transcript;"));
    assert.ok(
      events.includes("const messages = run.apply(event);") &&
        events.includes("if (run === this.transcript) this.broadcastItem(messages);"),
      "applied there, painted only when that thread is the one being read",
    );

    // The two events that hold the turn are answered in the transcript they were
    // painted into, which is the one thing the reader away from it cannot see:
    // the turn would sit on the request until the broker's five-minute timeout,
    // so the notice says which thread is waiting and where its answer goes.
    assert.ok(
      events.includes("if (run !== this.transcript) {") &&
        events.includes('if (event.type === "approval_request") {') &&
        events.includes('} else if (event.type === "question_request") {'),
      "only while the run is in another thread, and only for those two events",
    );
    assert.ok(
      events.includes('"“{value0}” is waiting for approval — open it in the strip above to answer."') &&
        events.includes('"“{value0}” is waiting for your answer — open it in the strip above to answer."'),
      "a held turn says so where the reader is",
    );
    for (const [method, call] of [
      ["approve", "answerApproval"],
      ["answerQuestion", "answerQuestion"],
    ]) {
      const body = chat.slice(
        chat.indexOf(`${method}(requestId`),
        chat.indexOf("private broadcastItem("),
      );
      assert.ok(
        body.includes(`(this.runTranscript ?? this.transcript).${call}(requestId`),
        `${method} settles the card where it was painted`,
      );
      assert.ok(
        body.includes("if (this.viewingRun()) this.broadcastItem(messages);"),
        `${method} paints it only in the thread on screen`,
      );
    }

    // A queued message continues the thread whose turn it followed, and the
    // bubble for one is pushed into that thread rather than the panel's.
    assert.ok(
      chat
        .slice(chat.indexOf("private drainQueue()"), chat.indexOf("stop():"))
        .includes("this.startTurn(next, true, this.runTranscript ?? this.transcript)"),
      "a queued message continues its own thread",
    );
    assert.ok(
      chat.includes("if (target === this.transcript) this.broadcastItem(messages);"),
      "and its bubble is painted only where that thread is",
    );

    // Stopping reaches the run wherever the reader is, and says so in the run's
    // own transcript rather than in the one on screen.
    const stop = chat.slice(chat.indexOf("stop(): void"), chat.indexOf("private broadcastItem("));
    assert.ok(stop.includes('(this.runTranscript ?? this.transcript).status = this.t("composer.stopping", "Stopping…")'));
  });

  it("says which thread a turn is in, and offers the way back to it", () => {
    // One state message per painting, so the strip lives in the same one the
    // transcript does: the run's own thread travels with every `state` and
    // `status`, and the view paints the strip from it.
    assert.ok(
      chat.includes("run: this.runThread(),") &&
        chat.includes("sendKey: this.sendKey(),") &&
        chat.includes("title: this.threadTitle(),") &&
        chat.includes("run: this.runThread(),"),
      "the run's own thread rides on the state and the status",
    );
    const thread = chat.slice(
      chat.indexOf("private runThread()"),
      chat.indexOf("private viewingRun()"),
    );
    assert.ok(
      thread.includes("if (!run || run === this.transcript) return null;") &&
        thread.includes("running: this.turn !== null"),
      "null while it is the thread on screen, and it says whether it is still going",
    );

    // The strip is markup of the panel's own column, under the header that names
    // the thread it is about, and its control is the icon-first one a listing
    // gets rather than a second place to type.
    const strip = chatView.slice(
      chatView.indexOf('id="run-strip"'),
      chatView.indexOf('id="dialog"'),
    );
    assert.ok(
      strip.includes('id="run-strip-text"') && strip.includes('id="run-open"'),
      "the strip names the thread and offers the way in",
    );
    assert.ok(
      chatView.indexOf('id="run-strip"') > chatView.indexOf("</header>"),
      "and drops from the header's own edge",
    );
    assert.ok(
      renderer.includes('runOpenButton.addEventListener("click", () => vscode.postMessage({ k: "control", control: "openRun" }))'),
      "whose click is the control the host already routes",
    );
    assert.ok(
      chat.includes('case "openRun":'),
      "a control id the controller answers",
    );

    // Opening it is a swap, not a replay: the transcript the run was writing
    // into is the one put back on screen, so the reply, the tool cards and the
    // change card are all still there and a stored history is not read again.
    const open = chat.slice(chat.indexOf("openRun(): void"), chat.indexOf("private async loadHistory("));
    assert.ok(
      open.includes("const run = this.parkedRun();") &&
        open.includes("this.transcript = run;") &&
        open.includes("this.runTranscript = null;") &&
        open.includes("this.broadcast(this.stateMessage());"),
      "Open puts the run's own transcript back on screen",
    );
    assert.ok(!open.includes("loadHistory"), "without reading the store for it");

    // The listing's row for that thread is the same door, so a reader who is in
    // the history rather than looking at the strip gets the same swap.
    const listing = chat.slice(
      chat.indexOf("private async openSession("),
      chat.indexOf("openRun(): void"),
    );
    assert.ok(
      listing.includes("if (this.parkedRun()?.sessionId === value) {") &&
        listing.includes("this.openRun();"),
      "the run's row in the listing opens the run's thread",
    );
    // The row of a run the store has not written has no entry to find — the
    // dialog adds it when the id is nowhere in `this.sessions` — so the swap is
    // asked for before the lookup, which would otherwise return on the one row
    // that is the way back into a thread with no file yet.
    assert.ok(
      listing.indexOf("this.openRun();") <
        listing.indexOf("this.sessions.find((entry) => entry.id === value)"),
      "and that row is answered before the store's listing is read",
    );
  });

  it("parks the thread a reader leaves, and refuses to type into another one", () => {
    const opening = chat.slice(
      chat.indexOf("private async openSession("),
      chat.indexOf("openRun(): void"),
    );
    // Opening a thread other than the run's takes the title before the swap —
    // the strip names the conversation the reader is leaving — and the thread
    // being left keeps its own transcript, so the stream goes on painting there.
    assert.ok(
      opening.includes("\n    this.parkRun();") &&
        opening.indexOf("this.parkRun();") < opening.indexOf("this.transcript = this.newTranscript();"),
      "the thread being left is parked before the new one is built",
    );
    assert.ok(
      chat
        .slice(chat.indexOf("private parkRun()"), chat.indexOf("private parkedRun()"))
        .includes("if (!this.runTranscript || this.runTranscript !== this.transcript) return;"),
      "and only a run whose thread is on screen has anything to park",
    );

    // The two rows that start something new are refused mid-turn rather than
    // parking: a fresh chat and the most recent thread both write into the
    // session the run is appending to.
    assert.ok(
      opening.includes('this.showSessions("A turn is running; stop it before starting a new chat.")') &&
        opening.includes('this.showSessions(this.t("surface.aTurnIsRunningStopItBeforeSwitchingSessions", "A turn is running; stop it before switching sessions."))'),
      "the rows that start a thread wait for the run",
    );

    // A message typed here is held rather than steered into the other thread's
    // run: the panel says where it would have gone and keeps the box as it is.
    const send = chat.slice(chat.indexOf("async send("), chat.indexOf("private prepareSend("));
    assert.ok(
      send.includes("if (!this.viewingRun()) {") &&
        send.includes('this.t("ui.aTurnIsRunningInOpenItToQueueOrSteerOrStopIt"'),
      "the send says which thread the turn is in",
    );
    assert.ok(
      send.indexOf("if (!this.viewingRun()) {") < send.indexOf("this.turn.steer("),
      "and is refused before anything is steered",
    );
    assert.ok(
      renderer.includes("if (busy && runAway()) return;"),
      "while the view keeps the text rather than sending it",
    );

    // Every read that can land after the reader moved on is dropped: a history
    // painted into whatever transcript is on screen would show one conversation's
    // messages as another's.
    const history = chat.slice(chat.indexOf("private async loadHistory("), chat.indexOf("private async changeSession("));
    assert.ok(
      history.includes("const target = this.transcript;") &&
        history.includes("if (this.transcript !== target) return;") &&
        history.includes("target.replay(history.entries);"),
      "a history lands in the thread it was read for",
    );
  });

  it("sends the picture an attachment was sent with to the transcript", () => {
    // The composer's own chip holds a copy small enough to paint; the bubble
    // under the sent message takes it with the label, so what was sent is what
    // the reader scrolls back to rather than its file name.
    assert.ok(
      chat.includes("...attached.map((chip) => ({ label: chip.label, preview: chip.preview })),"),
      "the labels carry the attachment's own picture",
    );
    assert.ok(
      renderer.includes("openImage(chip.preview, chip.label)"),
      "and the thumbnail opens it full size, the way the composer's chip does",
    );
    assert.ok(
      renderer.includes("image.draggable = false;"),
      "a picture whose drag would swallow the click says not to be dragged",
    );
  });

  it("tells the home state whether there is a folder to run in", () => {
    // Without one a send is refused, so the page says which of the two it is
    // instead of inviting a message that cannot be sent.
    assert.ok(
      chat.includes("folder: this.folder()?.uri.fsPath ?? null,"),
      "the state carries the folder a turn would run in",
    );
    const home = renderer.slice(renderer.indexOf("function paintHome("), renderer.indexOf("function apply("));
    assert.ok(home.includes("suggestions.hidden = !open;"), "and the suggestions need one");
    assert.ok(
      home.includes('"Open a folder to run Oxide: sessions and context are per project."'),
      "with the same words the refused send uses",
    );
  });

  it("saves every model choice through the shared CLI selection command", () => {
    const apply = chat.slice(
      chat.indexOf("private async applyModel("),
      chat.indexOf("private async applyTrust("),
    );
    assert.ok(apply.includes('["select", "--model", picked,'));
    assert.ok(apply.includes('["--provider", provider]'));
    assert.ok(apply.includes("parseModelChoice(this.modelCatalog, choice)"));
    assert.ok(!apply.includes('applyDialogSetting("model"'));
    assert.ok(apply.includes("this.refreshProject(true)"));
    const update = chat.slice(chat.indexOf("private async updateSetting("), chat.indexOf("private currentReasoning("));
    assert.ok(update.includes('["select", `--${key}`, value]'));
    assert.ok(chat.includes('const selected = this.project?.reasoning ?? "auto"'));
    assert.ok(extension.includes('new vscode.RelativePattern(configFile(), "config.json")'));
  });

  it("saves the trust decision where every front-end reads it", () => {
    // The panel writes `trust.json` through the CLI and leaves its own setting
    // unset: a decision is one decision rather than a second opinion beside the
    // terminal's.
    const apply = chat.slice(
      chat.indexOf("private async applyTrust("),
      chat.indexOf("private showNotice("),
    );
    assert.ok(
      apply.includes("trustSetArgs(decision, folder)"),
      "the decision is written through `oxide trust set`",
    );
    assert.ok(
      apply.includes('await this.updateSetting("projectTrust", "default")'),
      "and the panel follows the store rather than forcing it",
    );
    assert.ok(
      apply.includes('this.applyDialogSetting("projectTrust", "default")'),
      "while the row that says so writes nothing else",
    );
  });

  it("reviews the saved rules and signs providers out through the CLI", () => {
    // Both listings are the CLI's own answers, read and written where every
    // front-end reads them, so a rule or a credential given anywhere is visible
    // and revocable here.
    const approvals = chat.slice(
      chat.indexOf("async showApprovals("),
      chat.indexOf("private async clearApprovals("),
    );
    assert.ok(approvals.length > 0, "the listing is a section of the controller");
    assert.ok(approvals.includes("approvalsArgs(cwd)") && approvals.includes("parseApprovals("), "the listing is read");
    assert.ok(
      approvals.includes('if (this.dialog?.kind !== "permissions") return;'),
      "and a read superseded by a closed listing paints nothing",
    );
    const clear = chat.slice(
      chat.indexOf("private async clearApprovals("),
      chat.indexOf("private async connectProvider("),
    );
    assert.ok(clear.length > 0, "clearing is a section of the controller");
    assert.ok(clear.includes("approvalsClearArgs(cwd)"), "the Clear row runs the CLI's own clear");
    const logout = chat.slice(
      chat.indexOf("private async logoutProvider("),
      chat.indexOf("async showApprovals("),
    );
    assert.ok(logout.length > 0, "signing out is a section of the controller");
    assert.ok(logout.includes("providerLogoutArgs(name)"), "a row signs the provider out");
    assert.ok(
      logout.includes("this.refreshProject(true)"),
      "and the selection the CLI may have moved is read again",
    );
  });

  it("says so before the send when the provider has no key", () => {
    // The desktop app carries a `no API key` line; here it is a transcript note,
    // said once per folder and provider — a repaint or a second turn must not
    // repeat it — and cleared as soon as the CLI finds a credential, so
    // reconnecting says it afresh rather than never again.
    const report = chat.slice(
      chat.indexOf("private reportMissingKey("),
      chat.indexOf("private threadTitle("),
    );
    assert.ok(report.length > 0, "the note is a section of the controller");
    assert.ok(
      report.includes("if (info.hasKey !== false) {") && report.includes("this.missingKey = null;"),
      "a credential clears the note, and an older CLI that cannot answer one says nothing",
    );
    assert.ok(
      report.includes("const key = `${cwd}|${info.provider}`;") &&
        report.includes("if (this.missingKey === key) return;"),
      "and it is said once per folder and provider",
    );
    assert.ok(
      report.includes("info.keyEnv.join(\" or \")"),
      "naming the variables the CLI's own refusal names",
    );
    assert.ok(
      report.includes('this.showNotice(') && report.includes('"warn"'),
      "as a warning the reader can scroll back to",
    );
  });

  it("pins the folder a running turn began in", () => {
    const cwd = chat.slice(chat.indexOf("private cwd()"), chat.indexOf("relativeTo(file"));
    assert.ok(
      cwd.includes("if (this.turn) return this.activeFolder;"),
      "the folder a run began in is the one it keeps",
    );
    // A folder switch clears a finished run's park with it: the transcript behind
    // the strip belongs to the folder being left, and Open would put another
    // project's conversation on screen.
    const cleared = cwd.slice(cwd.indexOf("const previous = path.basename"));
    assert.ok(
      cleared.indexOf("this.runTranscript = null;") > 0 &&
        cleared.indexOf("this.runTranscript = null;") < cleared.indexOf("this.broadcast(this.stateMessage());"),
      "and a parked thread goes with the folder it belongs to",
    );
  });

  it("reuses a thread's rpc process and stops it with abort", () => {
    assert.ok(cli.includes("export function openSession"), "the process is a session, not a turn");
    assert.ok(
      cli.includes('event.type === "agent_end"') && cli.includes("callbacks.onTurnEnd()"),
      "a turn ends while the process stays open",
    );
    assert.ok(
      cli.includes("child.stdin.write(abortFrame())"),
      "Stop asks the CLI to abort the turn instead of killing the process",
    );
    assert.ok(!cli.includes("function startTurn("), "the per-turn spawn is gone");

    assert.ok(
      chat.includes("private cliSessions = new Map<string, CliSession>()"),
      "the controller keeps the process a thread can continue",
    );
    assert.ok(
      chat.includes("this.cliSessions.get(key)") &&
        chat.includes("this.cliSessions.set(key, session)"),
      "a message in the same thread reuses it",
    );
    assert.ok(
      chat.includes("if (this.activeCliSession === session) this.handleTurnEnd()"),
      "and a finished turn settles without a process exit",
    );
    // The flags are part of the process identity, so changing model or agent
    // starts a fresh one rather than running the turn on the old configuration.
    assert.ok(chat.includes("const signature = buildTurnArgs("), "the started flags key the session");
  });
});

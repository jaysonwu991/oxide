// The chat controller: it owns the transcript, the running turn and the editor
// context, and broadcasts view updates to every
// attached webview. All CLI contact goes through here.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";

import {
  buildTurnArgs,
  parsePrediction,
  sessionActionArgs,
  sessionPredictArgs,
  sessionShowArgs,
  sessionsListArgs,
  splitList,
  type TrustSetting,
  type TurnOptions,
} from "./core/args";
import {
  attachmentFileName,
  attachmentId,
  attachmentKind,
  attachmentMimeForPath,
  attachmentRejection,
  decodeDataUrl,
  formatBytes,
  isPaintableImage,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  sniffMediaMime,
  type AttachmentKind,
} from "./core/attachments";
import { AttachmentStore, previewForDataUrl, previewForFile } from "./attachments";
import { atSuggestions, atToken } from "./core/at";
import { isApprovalDecision, type ApprovalDecision } from "./core/approvals";
import { needsTrustPrompt, trustSetArgs } from "./core/trust";
import { modelsForProvider } from "./core/config";
import type { QuestionAnswer } from "./core/questions";
import {
  agentDialog,
  APPLY_AGENT,
  APPLY_MODEL,
  APPLY_REASONING,
  APPLY_TRUST,
  APPROVALS_CLEAR,
  CHANGES_UNDO_CONFIRM,
  CLOSE_DIALOG,
  CONTINUE_SESSION,
  LANGUAGE_SELECT,
  languageDialog,
  logoutDialog,
  MCP_AUTHORIZE,
  MCP_EXPOSURE_SET,
  MCP_REFRESH,
  MCP_TOGGLE,
  MCP_TOGGLE_LOCAL,
  NEW_SESSION,
  mcpDialog,
  modelDialog,
  OPEN_SESSION,
  permissionsDialog,
  providerDialog,
  PROVIDER_LOGOUT,
  PROVIDER_SELECT,
  SESSION_PIN,
  SESSION_ARCHIVE,
  sessionDialog,
  WORKTREE_BRANCH,
  WORKTREE_HANDOFF,
  WORKTREE_CREATE,
  WORKTREE_REFRESH,
  WORKTREE_REMOVE,
  WORKTREE_SELECT,
  worktreeDialog,
  reasoningDialog,
  trustDialog,
  undoChangesDialog,
  UPDATE_INSTALL,
  UPDATE_CLI,
  UPDATE_NOTES,
  UPDATE_RELOAD,
  updateDialog,
  type DialogState,
  type LiveSession,
  type ModelChoice,
} from "./core/dialogs";
import { clipboardArgs, parseClipboardMedia } from "./core/clipboard";
import { approvalsArgs, approvalsClearArgs, parseApprovals } from "./core/permissions";
import {
  mcpAuthArgs,
  mcpExposureArgs,
  mcpExposureLabel,
  mcpListArgs,
  mcpLocalToggleArgs,
  mcpToggleArgs,
  nextMcpExposure,
  parseMcpList,
  type McpServerView,
} from "./core/mcps";
import {
  parseWorktree,
  parseWorktrees,
  sessionWorktree,
  worktreeAt,
  worktreeCreateArgs,
  worktreeBranchArgs,
  worktreeHandoffArgs,
  worktreeListArgs,
  worktreeRemoveArgs,
  type Worktree,
} from "./core/worktrees";
import {
  needsKey,
  parseLoginOutcome,
  parseLogoutOutcome,
  parseProviders,
  providerLoginArgs,
  providerLogoutArgs,
  providersListArgs,
  type ProviderView,
} from "./core/providers";
import {
  backgroundAction,
  cliCheckArgs,
  parseUpdateCheck,
  rejectsCheck,
  shouldBackgroundCheck,
  UPDATE_COMPONENT,
  updateCheckArgs,
  updateInstallArgs,
  updateVsix,
  type UpdateAsset,
  type UpdateCheck,
  type UpdateMemory,
} from "./core/updates";
import { downloadUpdate, removeDownload, type Download } from "./updates";
import { modelsListArgs, parseModelCatalog, parseModelChoice } from "./core/models";
import { parseReasoning, reasoningArgs } from "./core/reasoning";
import { changeArgs, diffPlan, undoArgs, type DiffPlan } from "./core/changes";
import {
  commandRows,
  parseCommandList,
  routeCommand,
  type CommandEntry,
  type PanelAction,
} from "./core/palette";
import { footerState, reasoningChoices, type FooterState } from "./core/footer";
import { contextArgs, parseContextWindow, type ContextWindowInfo } from "./core/context";
import {
  languageArgs,
  languageSetArgs,
  parseLanguageInfo,
  translate,
  type LanguageInfo,
} from "./core/i18n";
import { projectInfo, projectRoot, sharedSettingsFor, type ProjectDeps, type ProjectInfo } from "./core/project";
import { filesStamp, sharedFiles, type FileStamp } from "./core/stamp";
import {
  buildPrompt,
  contextLabel,
  expandAtReferences,
  relativePath,
  selectionLines,
  sliceLines,
  type ContextBlock,
  type LineRange,
} from "./core/prompt";
import { HISTORY_MESSAGES, parseSessionHistory } from "./core/history";
import { parseSessionList, type SessionEntry } from "./core/sessions";
import { toolDiff } from "./core/preview";
import {
  Transcript,
  type AttachmentChip,
  type ChangesItem,
  type ContextChip,
  type QueuedMessage,
  type RunThread,
  type SendKey,
  type SentChip,
  type ViewMessage,
  type WireEvent,
} from "./core/protocol";
import {
  isFile,
  readFileHead,
  readTextFile,
  openSession as openCliSession,
  resolveBinary,
  runCapture,
  type CliSession,
  type Turn,
} from "./cli";

/// A whole-file context block is inlined into the prompt, so anything larger
/// than this is trimmed rather than shipped to the model in full.
const MAX_CONTEXT_LINES = 2_000;

/// How many paths the composer's completion walks before it gives up. A very
/// large project is offered what the search provider returns first rather than
/// holding the list until the whole tree has been read.
const MAX_WORKSPACE_PATHS = 10_000;

/// The update check is one HTTPS request to GitHub, made by the CLI rather than
/// by the extension host: short enough that an answer is expected, long enough
/// that a slow link is not read as a failure. The install the panel runs for a
/// CLI too old to answer the check downloads a release archive and replaces the
/// installed binary, so its budget is minutes.
const UPDATE_CHECK_TIMEOUT = 60_000;
const UPDATE_INSTALL_TIMEOUT = 600_000;

/// Connecting a provider stores a credential and writes the selection, which is
/// one file write; the CLI also probes nothing, so a login answers at once. The
/// budget is still generous, because the first login in a fresh config directory
/// loads the whole configuration first.
const LOGIN_TIMEOUT = 60_000;

/// What `/help` says in the panel: the commands it answers itself, since every
/// other command and skill is one the CLI expands. The terminal and the desktop
/// app list the whole catalog, which is why this is not built from it.
const PANEL_HELP =
  "Panel commands: /model /reasoning /agent /trust (the footer's chips), /connect, /mcp, /session, /new, /attach, /usage. " +
  "A project's commands and skills are completed from `/` and run by the CLI — pick a skill to load its instructions.";

/// What an update check left on the panel, for the one caller that has something
/// to add to it: the release it read, `legacy` for a CLI too old to answer, or
/// `failed` for one that did not — `installed` for a release this window's own
/// install has already put in VS Code, so a check made after the install reports
/// what happened rather than offering it again — and `superseded` when a check
/// asked for later had already taken the dialog over, in which case this one
/// painted nothing and its caller has nothing to say about an installation it no
/// longer describes.
type CheckOutcome =
  | { k: "release"; check: UpdateCheck }
  | { k: "installed"; check: UpdateCheck }
  | { k: "legacy" }
  | { k: "failed" }
  | { k: "superseded" };

/// What one run of the check produced. A refused invocation and a failure are
/// told apart — a CLI older than this panel is offered the update that replaces
/// it, which is what makes the check itself reachable again — and a body that is
/// not a check is a failure with the CLI's own words in it, since a report with
/// nothing in it is exactly what a caller cannot act on.
type UpdateRead =
  | { k: "check"; check: UpdateCheck }
  | { k: "legacy"; text: string }
  | { k: "failed"; message: string };

/// Where the panel remembers its own update state between launches. It is
/// injected rather than read from a fixed place because only the extension host
/// knows what a window keeps (`extension.ts` backs it with `globalState`), and a
/// controller built without one remembers nothing — which is what every test
/// wants, since a launch that remembers nothing checks, and a check that never
/// ran has nothing to skip.
export interface UpdateStore {
  read(): UpdateMemory | null;
  write(state: UpdateMemory): Promise<void>;
}

const NO_UPDATE_STORE: UpdateStore = { read: () => null, write: async () => {} };

interface Chip extends ContextChip {
  block: ContextBlock;
}

/// The file the editor has open, tracked as a path rather than as a copy of its
/// text: a chip that has been sitting in the composer since before the last
/// save has to send what the buffer says when the message goes, not what it
/// said when the panel first looked at it.
interface AutoContext {
  id: number;
  /// The absolute path of the file being edited.
  file: string;
  /// The lines selected in it, when the reader has some: what is attached is
  /// the selection rather than the whole file, and the chip says which lines.
  selection: LineRange | null;
}

/// Whether two tracked selections are the same lines: the caret moving inside
/// one is not something the composer has to repaint for.
function sameRange(a: LineRange | null, b: LineRange | null): boolean {
  if (!a || !b) return a === b;
  return a.start === b.start && a.end === b.end;
}

/// An image or PDF the composer is holding. A pasted blob has no path of its
/// own, so it is written to a temporary file the CLI can read.
interface Attachment {
  /// The chip id, shared with the context chips so one removal message
  /// addresses either list.
  id: number;
  /// The name shown on the chip.
  label: string;
  /// The absolute path passed to `--image`.
  path: string;
  kind: AttachmentKind;
  /// A content address, so the same screenshot pasted twice stays one chip.
  key: string;
  /// A data URL for the chip's thumbnail, when the picture is small enough.
  preview: string | null;
  /// The size and origin, for the chip's tooltip.
  detail: string;
}

interface RunState {
  cancelled: boolean;
  sawEvent: boolean;
  stderr: string[];
  context: Chip[];
  attachments: Attachment[];
  provider?: string;
  model?: string;
}

/// One message assembled from the composer, ready to run: the prompt text, the
/// media paths, the chips that name what it carries, and the raw chips a failed
/// start restores. A message queued or steered while a turn runs keeps its own
/// assembled copy, so clearing the composer cannot change the context/media
/// already handed to the active RPC process.
interface PreparedSend {
  /// The trimmed message text, for the transcript bubble.
  message: string;
  /// The full prompt, context blocks included.
  prompt: string;
  /// Absolute image/PDF paths carried in the RPC frame.
  images: string[];
  /// The chips the user bubble names under the message, with the picture of any
  /// attachment that has one.
  labels: SentChip[];
  /// The raw context chips and attachments, restored if the turn fails to start.
  context: Chip[];
  attachments: Attachment[];
  cwd: string;
}

export class ChatController {
  /// The transcript on screen. It is replaced rather than only reset when the
  /// reader opens another thread while a turn runs: the running turn keeps the
  /// one it started in (`runTranscript`), and this becomes the thread being
  /// read. One process, one conversation's output — nothing a run streams is
  /// applied to a transcript that is not its own.
  private transcript: Transcript;
  /// The transcript the running turn writes into, set when it starts and held
  /// until the reader opens it again. `null` means the panel's own transcript
  /// is the run's (which is the state every run starts in), so the two are
  /// compared rather than a flag kept beside them.
  private runTranscript: Transcript | null = null;
  /// The checkout the parked thread runs in: a worktree belongs to the chat that
  /// picked it, so the strip's way back to a thread it left returns the panel to
  /// the folder that thread's next message belongs to.
  private runWorktree: string | null = null;
  /// What the strip names a left-behind run's thread by: the title the header
  /// showed when the reader moved on (`threadTitle()`), so a thread the store
  /// has not named yet is not the one row written as a bare id.
  private runTitle = "";
  private readonly views = new Set<vscode.WebviewView>();
  private readonly store = new AttachmentStore();
  private context: Chip[] = [];
  private attachments: Attachment[] = [];
  /// The chips of the conversations the panel has left, keyed by folder and
  /// thread (one slot per folder for a chat not yet sent), so coming back finds
  /// what was attached there, as a desktop tab keeps its own composer.
  private parkedChips = new Map<string, { context: Chip[]; attachments: Attachment[] }>();
  /// Which ask for a suggestion is the newest, so an older answer is dropped.
  private predictionProbe = 0;
  /// Messages whose active-turn delivery lost a race with process completion.
  /// They start normally once that process exits, preserving the composed copy.
  private queue: PreparedSend[] = [];
  /// The editor's own file chip, and whether the user removed it: a file they
  /// took out stays out until they open another one.
  private auto: AutoContext | null = null;
  private autoHidden = false;
  /// The project's own paths, for the composer's `@path` completion: every file
  /// with each directory above it (`oxide_core::tools::workspace_paths`, which
  /// is what the terminal completes from). Read once per folder and reused,
  /// because walking a project is not something to repeat per keystroke.
  private pathCache: { root: string; paths: string[] } | null = null;
  /// A read already in flight, so a burst of keystrokes shares one walk.
  private pathLoad: Promise<string[]> | null = null;
  /// The CLI's own catalog for this project (`oxide command --json`) — the
  /// built-in commands and the project's own commands, prompt templates and
  /// skills. It is what the terminal's `/` menu and the desktop app's palette
  /// are built from, so the panel's palette offers what the CLI resolves, and a
  /// row that is taken is a message the CLI expands rather than a prompt the
  /// model has to make sense of. `null` before the first read, and keyed by the
  /// folder it was read in, because the active editor decides which project the
  /// panel is on and one window can hold more than one.
  private commandCache: { root: string; entries: CommandEntry[] } | null = null;
  private commandLoad: Promise<CommandEntry[]> | null = null;
  /// The shared files as the last full configuration read saw them, so a
  /// window that regains focus re-reads only when a terminal changed one.
  private sharedStamp = "";
  private nextChipId = 1;
  private turn: Turn | null = null;
  /// The rpc process a thread's next turn reuses. Keyed by the folder and the
  /// flags a session was started with, and checked against the thread id, so a
  /// process is never handed a message for another conversation or a different
  /// model.
  private cliSessions = new Map<string, CliSession>();
  private lastSessionKey: string | null = null;
  private activeCliSession: CliSession | null = null;
  private run: RunState | null = null;
  private continueLast = false;
  /// The dialog the panel paints over the transcript — the MCP server list or
  /// the session history — and the rows it was composed from. Held here rather
  /// than in a view: both panes show the same dialog, and a re-listing repaints
  /// whichever ones are attached.
  private dialog: DialogState | null = null;
  private trustPrompted = new Set<string>();
  private trustDialogFolder: string | null = null;
  private servers: McpServerView[] = [];
  /// The newest `/mcp` probe. A listing opened while an earlier probe is still
  /// running supersedes it, so an answer that arrives afterwards is dropped
  /// instead of painting a list the newer probe has already replaced.
  private mcpProbe = 0;
  /// The active provider's complete catalog, read through the CLI so endpoint,
  /// authentication and provider-specific fallbacks stay shared with `/models`.
  private modelCatalog: ModelChoice[] = [];
  private modelQuery = "";
  private modelNote = "";
  private modelProbe = 0;
  /// The active model's advertised reasoning levels, read through the CLI.
  /// Empty until the answer arrives, when the chip offers `auto` alone.
  private reasoningLevels: string[] = [];
  private supportsReasoning: boolean | undefined;
  /// The folder, model and provider those levels belong to. `refreshProject`
  /// compares it so every path that repaints the footer — a setting, a folder,
  /// a login — re-reads them rather than only the attach and the model pick.
  private reasoningIdentity = "";
  /// The newest read of them, so a stale answer is dropped rather than
  /// repainting the chip with a model the panel has moved off.
  private reasoningProbe = 0;
  /// The context window the CLI resolved for the model those levels belong to,
  /// and the newest read of it. `null` until the answer arrives (or for a CLI
  /// too old to know `oxide context`), when the window the shared files give
  /// stands in. The CLI composes it from the shared settings overrides and the
  /// provider's published catalog as well, which is why it is asked rather than
  /// worked out here.
  private contextWindow: number | null = null;
  private contextProbe = 0;
  /// The language the panel draws and the strings it draws it with, read from
  /// the CLI — the core's own catalog, so this window and the terminal say the
  /// same thing — and the newest read of it, so a stale answer cannot repaint
  /// the panel in a language the reader has already left.
  private languageInfo: LanguageInfo | null = null;
  private languageProbe = 0;
  private languageDirectory: string | null = null;
  /// Whether the credential this folder runs with is a plan rather than a
  /// metered key, which is what the usage line marks ` (sub)`. Read with the
  /// window, since the CLI resolves both from the same config.
  private subscription = false;
  /// The folder and provider the missing-key note was last said for, so a
  /// repaint or a second turn does not repeat it, and `null` while the run has
  /// a key to sign with.
  private missingKey: string | null = null;
  /// The provider table as the CLI last answered it, the search over it, and the
  /// newest read of it. Held rather than re-read per keystroke: a login changes
  /// what the rows say, so the table is read again when the dialog opens and
  /// after one, never while the reader types in it.
  private providers: ProviderView[] = [];
  private providerQuery = "";
  private providerNote = "";
  private providerProbe = 0;
  /// The `/logout` listing: its own filter and note, and the newest read of the
  /// table behind it. Separate from the login table's so closing one dialog and
  /// opening the other does not carry a query into rows it was not typed for.
  private logoutQuery = "";
  private logoutNote = "";
  private logoutProbe = 0;
  /// The saved approvals `/permissions` last read: the tools this project runs
  /// without asking, as the CLI answered them.
  private approvals: string[] = [];
  private approvalsNote = "";
  private approvalsProbe = 0;
  private sessions: SessionEntry[] = [];
  /// The worktrees of the folder on screen, and the checkout this chat runs in.
  /// A worktree is another checkout of the project on its own branch
  /// (`oxide/<name>`), so a conversation's work stays out of the folder the
  /// reader has open; `null` is that folder itself. At most one thread runs in a
  /// checkout at a time, which is why the choice belongs to the chat on screen
  /// rather than to the folder.
  private worktrees: Worktree[] = [];
  private worktree: string | null = null;
  /// The newest worktree listing asked for: the row's own Recheck and the
  /// command can both read while the other is in flight.
  private worktreeProbe = 0;
  private handingOff = false;
  /// The filter the open session listing is showing. The rows are the store's
  /// own answer, so the search box only decides which of them are painted —
  /// typing never spawns the CLI again — and the value is held here so a redraw
  /// under the reader (a store resync while a turn runs) keeps their filter.
  private sessionQuery = "";
  /// The newest session listing asked for. The store gains a thread as the turn
  /// it belongs to runs, so the same listing is read twice — once when the run
  /// names its session, again when it ends — and the two reads overlap. The
  /// earlier one can answer last (it started before the file was written), so it
  /// is dropped rather than repainting the rows the newer read has replaced.
  private sessionsSync = 0;
  /// The check the update dialog is showing, held so its rows act on what was
  /// reported: the install row installs the release the check resolved — and
  /// the file that release published — rather than whatever is newest by the
  /// time it is clicked.
  private update: UpdateCheck | null = null;
  /// The release an install this window ran put in VS Code. The code still
  /// running is the version that started, since the new one needs the reload, so
  /// a check resolves the release now on disk and would offer it a second time;
  /// while it is remembered, that check reports the install instead. A reload
  /// starts a fresh window, so nothing clears it.
  private installedUpdate: UpdateCheck | null = null;
  /// Whether the CLI answered that it does not know a flag the check asks with
  /// (`rejectsCheck`) — `--json` for a binary older than the check at all, or
  /// `--component`/`--current` for one older than the extension's own train —
  /// which is the one case with no check to hold and an install still worth
  /// offering: `oxide update` is the command that replaces that older binary.
  private legacyCli = false;
  /// Whether an install is in flight. The install takes as long as a download,
  /// so the command can be asked again while one runs.
  private installing = false;
  /// The newest check asked for. The command is a palette entry, so it can be
  /// run again while the first request is still waiting on GitHub, and the
  /// re-check a finished install runs is a check of its own: an answer for a
  /// probe that has been superseded is dropped rather than replacing the state
  /// the newer one set, which is where the dialog's version, its install row and
  /// the legacy wording all come from. An install that finished is the one
  /// answer this does not apply to, since it reports a file VS Code now holds
  /// rather than a reading of the version running here.
  private updateProbe = 0;
  /// The name of the thread when the CLI knows one (a resumed session keeps its
  /// picker label); otherwise the header falls back to the first message.
  private sessionTitle: string | null = null;
  private activeFolder: string | null = null;
  /// The pane the caret is in, if any. The chat has a pane in the activity bar
  /// and one in the secondary side bar, and each holds its own composer — the
  /// text in the box belongs to the view, not to the controller — so a message
  /// that is about the composer goes only to the pane being typed in.
  private focusedView: vscode.WebviewView | null = null;
  /// A pane that has asked for state, so its listener is up. A webview is built
  /// asynchronously, and a message posted into one still being built is dropped.
  private readonly readyViews = new Set<vscode.WebviewView>();
  /// Messages about the composer that arrived before any pane was listening.
  private pendingComposer: ViewMessage[] = [];
  /// The shared on-disk state the footer reports. Re-read when something the
  /// user or the agent could have changed it happens — not per stream event,
  /// which would stat a dozen files for every token.
  private project: ProjectInfo | null = null;

  readonly onDidChange = new vscode.EventEmitter<void>();

  constructor(
    private readonly output: vscode.OutputChannel,
    private readonly deps: ProjectDeps,
    /// The version this extension reports, which is what the update check
    /// compares a release against. Empty when it cannot be read, which leaves
    /// the newest release offered rather than skipped.
    private readonly version: string = "",
    /// What a launch remembers about this extension's own updates (`UpdateStore`):
    /// when it last checked, and the release an install put in VS Code that this
    /// window has yet to load. A controller built without one is a window that
    /// has never checked.
    private readonly updateMemory: UpdateStore = NO_UPDATE_STORE,
  ) {
    this.transcript = this.newTranscript();
  }

  /// A transcript bound to this window's diff previews. Opening another thread
  /// while a turn runs builds one for the thread being opened, so the run keeps
  /// writing into the transcript that belongs to it.
  private newTranscript(): Transcript {
    return new Transcript((name, args) => {
      const preview = toolDiff(name, args, (file) => this.readForPreview(file));
      return preview ? preview.diff : null;
    }, (key, fallback, vars) => this.t(key, fallback, vars));
  }

  dispose(): void {
    this.turn?.cancel();
    for (const session of this.cliSessions.values()) session.close();
    this.cliSessions.clear();
    this.store.dispose();
    this.onDidChange.dispose();
  }

  // ---------- views ----------

  attach(view: vscode.WebviewView): void {
    this.views.add(view);
    // The webview asks for state once its script is listening (`ready`), so a
    // repainted panel always restores the whole transcript.
    view.onDidDispose(() => {
      this.views.delete(view);
      this.readyViews.delete(view);
      if (this.focusedView === view) this.focusedView = null;
    });
  }

  /// Whether the caret is in the chat. The editor's focus shortcut toggles
  /// between the editor and the composer, so it has to know which side it is
  /// on: the panel reports its own window focus either way.
  get chatFocused(): boolean {
    return this.focusedView !== null;
  }

  /// The pane with `focus` took the keyboard, or the one with `blur` gave it
  /// up — which is also what clicking back into the editor does.
  noteViewFocus(view: vscode.WebviewView, focused: boolean): void {
    if (focused) this.focusedView = view;
    else if (this.focusedView === view) this.focusedView = null;
  }

  /// Puts the caret in the composer of the pane being looked at, which is what
  /// bringing the chat forward should leave behind.
  focusComposer(): void {
    this.postToPanel({ k: "focusComposer" });
  }

  /// Writes an `@path` reference into the composer at the caret — the file and
  /// selection the editor's insert shortcut read, in the shape `core/prompt.ts`
  /// resolves back into a context block.
  insertReference(reference: string): void {
    if (!reference) return;
    this.postToPanel({ k: "insert", text: reference });
  }

  /// The type of the chat view the user is looking at, if any. The chat has a
  /// pane in the activity bar and one in the secondary side bar, so "open the
  /// chat" should bring forward the one already on screen.
  visibleViewType(): string | null {
    for (const view of this.views) {
      if (view.visible) return view.viewType;
    }
    return null;
  }

  private broadcast(message: ViewMessage): void {
    for (const view of this.views) void this.push(view, message);
  }

  /// A message about the composer rather than the transcript: the pane with the
  /// caret, else the pane on screen — and only one that is listening, since what
  /// is posted into a webview still being built is dropped (a shortcut can open
  /// the chat and post into it in the same breath). Anything else waits for the
  /// first pane to say it is ready. The transcript itself is broadcast, since
  /// both panes show the same thread.
  private postToPanel(message: ViewMessage): void {
    const listening = (view: vscode.WebviewView) => this.readyViews.has(view);
    const target =
      this.focusedView && listening(this.focusedView)
        ? this.focusedView
        : [...this.views].find((view) => view.visible && listening(view));
    if (!target) {
      this.pendingComposer.push(message);
      return;
    }
    void this.push(target, message);
  }

  /// A pane is listening: what was asked for while the panel was still being
  /// built goes to it now, in the order it was asked for.
  noteReady(view: vscode.WebviewView): void {
    this.readyViews.add(view);
    // The language is the window's rather than a thread's, so the first pane to
    // listen is what asks for it, and the answer repaints every pane. A pane
    // opened later reads what that answer left, and the picker re-reads it when
    // it is opened, since a switch may have been made elsewhere.
    if (this.languageDirectory === null) void this.refreshLanguage(true);
    const pending = this.pendingComposer;
    this.pendingComposer = [];
    for (const message of pending) void this.push(view, message);
  }

  private async push(view: vscode.WebviewView, message: ViewMessage): Promise<void> {
    try {
      await view.webview.postMessage(message);
    } catch {
      this.views.delete(view);
    }
  }

  stateMessage(): ViewMessage {
    this.refreshProject();
    this.promptProjectTrust();
    return {
      k: "state",
      ...this.transcript.state({
        queued: this.queue.length,
        queue: this.queuedMessages(),
        followUpBehavior: this.followUpBehavior(),
        sendKey: this.sendKey(),
        context: this.chips(),
        attachments: this.attachmentChips(),
        title: this.threadTitle(),
        folder: this.folder()?.uri.fsPath ?? null,
        binary: this.binary(),
        showThinking: this.setting<boolean>("showThinking", true),
        footer: this.footer(),
        run: this.runThread(),
      }),
      language: this.languageInfo,
    };
  }

  /// The dialog the open panes are showing, for one that has just been created:
  /// a `state` message paints the transcript, this paints the list over it.
  /// `null` when no dialog is open.
  dialogMessage(): ViewMessage | null {
    return this.dialog ? { k: "dialog", dialog: this.dialog } : null;
  }

  // ---------- footer ----------

  /// Re-reads the shared configuration the footer reports. Called when the
  /// panel is painted, when a turn starts or ends (the agent may have created a
  /// branch or written `.oxide/` files) and when a setting changes.
  ///
  /// `recheckWindow` re-reads the context window even when the model identity
  /// has not moved. The window also composes a `modelContextWindows` override in
  /// the shared settings and the window the provider's catalog published, and no
  /// read here can see either change, so the paths that know the shared
  /// configuration may have moved say so. The reasoning levels are not re-read
  /// on that path: only the model's own identity decides them.
  private refreshProject(recheckWindow = false): void {
    const languageDirectory = this.languageCwd();
    if (languageDirectory !== this.languageDirectory || recheckWindow) {
      this.languageInfo = null;
      void this.refreshLanguage(true);
    }
    const folder = this.folder();
    if (!folder) {
      // Nothing is open, so nothing of the folder just closed belongs on the
      // home state, and reopening it has to read for itself rather than be
      // answered out of what the last one left behind.
      this.project = null;
      this.reasoningIdentity = "";
      this.reasoningLevels = [];
      this.supportsReasoning = undefined;
      this.contextWindow = null;
      this.reasoningProbe += 1;
      this.contextProbe += 1;
      return;
    }
    this.project = projectInfo(
      folder.uri.fsPath,
      this.trust(),
      this.deps,
    );
    // The reasoning levels belong to the active model. When the identity
    // moves, the old model's levels are dropped before the new ones are read,
    // so a failed read keeps effort hidden rather than offering the previous model's levels.
    const identity = `${folder.uri.fsPath}\n${this.project.model}\n${this.project.provider}`;
    const moved = identity !== this.reasoningIdentity;
    if (moved) {
      this.reasoningIdentity = identity;
      this.reasoningLevels = [];
      this.supportsReasoning = undefined;
      this.contextWindow = null;
      this.reasoningProbe += 1;
      void this.refreshReasoning(true);
    }
    if (moved || recheckWindow) void this.refreshContextWindow();
  }

  /// A setting or the workspace changed: the chips are stale until the shared
  /// configuration is re-read, which `stateMessage` does. `autoContext` is the
  /// one setting that changes the composer's own chips (it decides whether the
  /// editor's file is tracked at all), so the chip is brought back in step
  /// before the state is painted. The completion's own paths follow the
  /// exclude settings, so the walk is dropped and taken again.
  configurationChanged(): void {
    this.sharedStamp = this.sharedFilesStamp();
    this.dropProjectCaches();
    // A `modelContextWindows` override is one of those settings, and only the
    // CLI can see it, so the window is read again here rather than only when
    // the model moves.
    this.refreshProject(true);
    this.syncActiveEditor();
    this.broadcast(this.stateMessage());
  }

  /// The completion's paths follow the exclude settings, and the catalog
  /// follows the project: a setting change or a window coming back is the one
  /// signal there is that the trust decision, the CLI's configuration or a
  /// skill the menu lists may have moved. Both are read again lazily, on the
  /// next `@` or `/`, so dropping them costs nothing until then.
  private dropProjectCaches(): void {
    this.pathCache = null;
    this.commandCache = null;
  }

  /// The window came back from another app. A terminal may have switched the
  /// branch, added a skill or changed the shared configuration there. The
  /// branch and the lazy caches are refreshed every time (both are cheap until
  /// used); the CLI probes and the full transcript repaint run only when a
  /// shared file actually changed, as the desktop app's focus handler does.
  /// Returns whether the full re-read ran, so the caller knows the status bar
  /// needs it too.
  windowFocused(): boolean {
    if (this.sharedFilesStamp() !== this.sharedStamp) {
      this.configurationChanged();
      return true;
    }
    this.dropProjectCaches();
    this.refreshProject();
    this.broadcastStatus();
    return false;
  }

  private sharedFilesStamp(): string {
    const folder = this.folder()?.uri.fsPath ?? null;
    const root = folder ? (projectRoot(folder, this.deps) ?? folder) : null;
    return filesStamp(sharedFiles(this.deps.configDir, root), statStamp);
  }

  private footer(): FooterState {
    const project = this.project;
    const agent = this.setting<string>("agent", "").trim();
    const configuredWindow = this.contextWindow ?? project?.contextWindow ?? 0;
    const learnedWindow = this.transcript.correctedContextWindow(project?.provider ?? "", project?.model ?? "");
    const contextWindow = learnedWindow == null ? configuredWindow : Math.min(learnedWindow, configuredWindow || learnedWindow);
    return footerState({
      language: this.languageInfo,
      model: project?.model || "",
      provider: project?.provider ?? "",
      contextWindow,
      reasoning: this.currentReasoning(),
      reasoningLevels: this.reasoningLevels.length ? this.reasoningLevels : undefined,
      supportsReasoning: this.supportsReasoning,
      agent,
      agentCount: project?.agents.length ?? 0,
      access: project?.access ?? "untrusted",
      trustSetting: this.trust(),
      defaultTrust: project?.defaultTrust ?? "ask",
      savedTrust: project?.savedTrust,
      branch: project?.branch ?? "",
      // The checkout this chat runs in, when it is not the folder on screen: a
      // chat in a worktree writes to a copy of the project, and the footer is
      // where the panel says which copy.
      worktree: this.worktree ? this.worktreeName() : null,
      autoCompact: project?.autoCompact ?? true,
      subscription: this.subscription,
      usage: this.transcript.usage,
    });
  }

  /// Reads the active model's own reasoning levels through the CLI. Called in
  /// the background when a pane attaches. Read remembered levels first so a
  /// model switch never waits on the network when its metadata is already on
  /// disk; `refresh` warms missing metadata only. Stale answers are dropped.
  private async refreshReasoning(refresh: boolean): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) return;
    const probe = ++this.reasoningProbe;
    const model = this.project?.model ?? "";
    try {
      for (const warm of refresh ? [false, true] : [false]) {
        const result = await runCapture(
          this.binary(),
          reasoningArgs(warm, model),
          cwd,
          30_000,
        );
        if (probe !== this.reasoningProbe) return;
        if (result.error || result.code !== 0) return;
        const info = parseReasoning(result.stdout);
        if (!info) return;
        this.reasoningLevels = info.levels;
        this.supportsReasoning = info.supportsReasoning;
        this.broadcast(this.stateMessage());
        if (info.supportsReasoning) return;
      }
    } catch {
      // Effort stays hidden without advertised levels.
    }
  }

  /// Reads the context window the CLI resolves for the active model. Called
  /// beside the reasoning read, so the model chip and the context gauge follow
  /// the model the way the terminal's footer does. A stale answer is dropped,
  /// and a CLI too old to know the command keeps the window the shared files
  /// give.
  ///
  /// The same answer carries the credential and plan facts — whether a turn
  /// would find a key at all, and whether the credential is a plan the spend
  /// line should mark ` (sub)` — so the panel says what the desktop app says
  /// before a send rather than after a failed turn, and one read stays right
  /// rather than two drifting.
  private async refreshContextWindow(): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) return;
    const probe = ++this.contextProbe;
    try {
      const result = await runCapture(
        this.binary(),
        contextArgs(this.project?.model ?? ""),
        cwd,
        30_000,
      );
      if (result.error || result.code !== 0) return;
      const info = parseContextWindow(result.stdout);
      if (!info || probe !== this.contextProbe) return;
      this.contextWindow = info.window;
      this.subscription = info.subscription;
      this.reportMissingKey(cwd, info);
      this.broadcast(this.stateMessage());
    } catch {
      // The window the shared files give stands.
    }
  }

  /// Says so, in the transcript, when the provider this folder runs against has
  /// no credential: the desktop app's own note, and the one thing a reader
  /// would otherwise learn by sending a message and waiting for the CLI to
  /// refuse it. Said once per folder and provider — a repaint, a settings change
  /// or a second turn must not repeat it — and `null` again as soon as a key is
  /// found, so reconnecting says it afresh.
  private reportMissingKey(cwd: string, info: ContextWindowInfo): void {
    if (info.hasKey !== false) {
      this.missingKey = null;
      return;
    }
    const key = `${cwd}|${info.provider}`;
    if (this.missingKey === key) return;
    this.missingKey = key;
    const provider = info.provider || "the active provider";
    const env = info.keyEnv.length ? info.keyEnv.join(" or ") : "its API key variable";
    this.showNotice(
      `No API key for ${provider}: run /connect ${provider} to store one, or set ${env}.`,
      "warn",
    );
  }

  /// The thread's generated session name, with a one-line summary of its first
  /// message as the provisional fallback while the first response is in flight
  /// or when an older CLI does not emit title metadata. Empty for a thread that
  /// has not started, so the view can show a neutral placeholder.
  private threadTitle(): string {
    return this.sessionTitle || this.transcript.title();
  }

  // ---------- settings ----------

  private setting<T>(key: string, fallback: T): T {
    return vscode.workspace.getConfiguration("oxide").get<T>(key, fallback);
  }

  private followUpBehavior(): "queue" | "steer" {
    return this.setting<"queue" | "steer">("followUpBehavior", "steer") === "steer"
      ? "steer"
      : "queue";
  }

  private sendKey(): SendKey {
    const value = this.setting<string>("sendKey", "enter");
    return value === "mod-enter-multiline" || value === "mod-enter" ? value : "enter";
  }

  private queuedMessages(): QueuedMessage[] {
    return this.queue.map((message, index) => ({
      index,
      text: firstLine(message.message) || this.t("composer.attachment", "Attachment"),
      attachmentCount: message.attachments.length,
    }));
  }

  private binary(): string {
    return resolveBinary(this.setting<string>("binaryPath", "oxide"), {
      env: process.env,
      platform: process.platform,
      exists: isFile,
    });
  }

  private trust(): TrustSetting {
    return this.setting<TrustSetting>("projectTrust", "default");
  }

  /// Writes a setting where a workspace is available, and to the user's own
  /// settings when there is none (a `.vscode/settings.json` needs a folder).
  private async updateSetting(key: string, value: string): Promise<void> {
    if (key === "reasoning" || key === "model") {
      if (!value.trim()) return;
      const cwd = this.cwd();
      if (!cwd) throw new Error("Open a folder before choosing a model or reasoning level.");
      const result = await runCapture(this.binary(), ["select", `--${key}`, value], cwd);
      if (result.error || result.code !== 0) {
        throw new Error(result.error || firstLine(result.stderr) || `exit ${result.code}`);
      }
      this.refreshProject(true);
      this.broadcast(this.stateMessage());
      return;
    }
    const target = vscode.workspace.workspaceFolders?.length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    const settings = vscode.workspace.getConfiguration("oxide");
    await settings.update(key, value, target);
  }

  private currentReasoning(): string {
    const selected = this.project?.reasoning ?? "auto";
    const levels = reasoningChoices({
      reasoningLevels: this.reasoningLevels,
      supportsReasoning: this.supportsReasoning,
    });
    return levels.includes(selected) ? selected : "auto";
  }

  private turnOptions(): TurnOptions {
    return {
      model: this.project?.model ?? "",
      agent: this.setting<string>("agent", "").trim(),
      reasoning: this.currentReasoning(),
      trust: this.trust(),
      tools: splitList(this.setting<string>("tools", "")),
      excludeTools: splitList(this.setting<string>("excludeTools", "")),
      askApprovals: this.setting<boolean>("askApprovals", true),
      extra: this.setting<string[]>("additionalArguments", []),
    };
  }

  // ---------- workspace ----------

  private folder(): vscode.WorkspaceFolder | undefined {
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active) {
      const folder = vscode.workspace.getWorkspaceFolder(active);
      if (folder) return folder;
    }
    return vscode.workspace.workspaceFolders?.[0];
  }

  private cwd(): string | null {
    const folder = this.folder();
    if (!folder) return null;
    if (this.activeFolder && this.activeFolder !== folder.uri.fsPath) {
      // A turn that is still running pins the folder it began in: its own events
      // are still being applied to the transcript on screen, and the folder its
      // session belongs to is the one it started in. Moving the editor to a file
      // in another folder waits until the run is over — the desktop app refuses
      // the switch outright while a turn runs, for the same reason.
      if (this.turn) return this.activeFolder;
      // Sessions are per project, so a conversation does not follow the user
      // across folders.
      const previous = path.basename(this.activeFolder);
      this.transcript.reset();
      // A finished run's thread was parked from the folder being left, and the
      // strip's `Open` would put a conversation from another project back on
      // screen: the park goes with the folder, and the thread stays where the
      // store keeps it.
      this.runTranscript = null;
      this.runTitle = "";
      this.nextChipId = 1;
      this.context = [];
      // The checkouts belonged to the folder being left: a worktree of one
      // project is not a folder of another, so the next chat starts in this
      // project's own tree.
      this.worktree = null;
      this.worktrees = [];
      this.broadcast(this.stateMessage());
      this.showNotice(
        `Switched to ${folder.name}: the conversation in ${previous} keeps its own session.`,
      );
    }
    this.activeFolder = folder.uri.fsPath;
    return this.worktree ?? this.activeFolder;
  }

  /// The workspace-relative path the model sees for a file in this workspace.
  relativeTo(file: string): string {
    const folder = this.folder();
    return folder ? relativePath(folder.uri.fsPath, file) : file;
  }

  /// The model sees project-relative paths inside the folder and absolute
  /// paths elsewhere, matching the CLI tools.
  projectRelative(file: string): string | null {
    const folder = this.folder();
    if (!folder) return null;
    return relativePath(folder.uri.fsPath, file);
  }

  /// The folder a turn runs in. The change card carries the folder its own run
  /// started in (see `ChangesItem.project`), so this is the fallback: the active
  /// editor's folder, else the first one.
  workspaceRoot(): string | null {
    return this.folder()?.uri.fsPath ?? null;
  }

  /// The worktree this chat runs in, by the name the CLI gave it. A checkout a
  /// listing has not named — the panel resumed a thread in one before the
  /// listing was read — is named by its folder, which is what the reader would
  /// call it too.
  private worktreeName(): string {
    const path_ = this.worktree;
    if (!path_) return "";
    return worktreeAt(this.worktrees, path_)?.name ?? path.basename(path_);
  }

  /// The worktrees of this project, in the panel: the checkouts a chat can run
  /// in, beside the folder itself. Picking one starts a chat there — the
  /// checkout belongs to the task — and removing one leaves its branch in the
  /// repository.
  async showWorktrees(): Promise<void> {
    const folder = this.folder()?.uri.fsPath;
    if (!folder) {
      this.showNotice(this.t("ui.openAFolderFirst", "Open a folder first."), "error");
      return;
    }
    const name = path.basename(folder);
    const epoch = ++this.worktreeProbe;
    this.showDialog(worktreeDialog(this.worktrees, this.worktree, name, this.t("surface.checkingCheckouts", "Checking checkouts…"), undefined, this.languageInfo));
    const result = await runCapture(this.binary(), worktreeListArgs(folder), folder);
    // A read a newer one has superseded paints nothing, and a folder that moved
    // under it is no longer the one it was about.
    if (epoch !== this.worktreeProbe || folder !== this.folder()?.uri.fsPath) return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = this.t("surface.couldNotReadThisProjectSWorktreesValue", "Could not read this project's worktrees: {value}", { value: detail });
      this.showNotice(failed, "error");
      this.showDialog(worktreeDialog(this.worktrees, this.worktree, name, failed, undefined, this.languageInfo));
      return;
    }
    this.worktrees = parseWorktrees(result.stdout);
    // Keep the thread's checkout even when it is absent from the listing:
    // falling back would send its next edits into the workspace folder.
    this.showDialog(worktreeDialog(this.worktrees, this.worktree, name, "", this.transcript.sessionId, this.languageInfo));
    this.broadcastStatus();
  }

  /// Runs the next chat in a checkout, or in the folder itself. A turn owns the
  /// thread it is in, so switching is refused while one runs — the same refusal
  /// a new chat and a folder switch get.
  private selectWorktree(value: string): void {
    if (this.handingOff) return;
    const folder = this.folder()?.uri.fsPath;
    if (!folder) return;
    if (this.turn) {
      this.showDialog(
        worktreeDialog(this.worktrees, this.worktree, path.basename(folder),
          this.t("extension.ATurnIsRunningStopItBeforeSwitchingCheckouts", "A turn is running; stop it before switching checkouts."), undefined, this.languageInfo),
      );
      return;
    }
    const entry = value ? worktreeAt(this.worktrees, value) : null;
    if (value && !entry) {
      this.showNotice(this.t("surface.thatWorktreeIsNoLongerThere", "That worktree is no longer there."), "warn");
      return;
    }
    this.worktree = entry ? entry.path : null;
    this.closeDialog();
    this.newSession();
    this.showNotice(
      entry
        ? `New chat in the worktree ${entry.name} on ${entry.branch}.`
        : `New chat in ${path.basename(folder)}'s own folder.`,
    );
    this.refreshProject();
  }

  /// Makes a worktree and starts a chat in it. The name is typed into VS Code's
  /// own input box: a listing row is a button, and a name is not something a
  /// button can carry.
  private async createWorktree(): Promise<void> {
    const folder = this.folder()?.uri.fsPath;
    if (!folder) {
      this.showNotice(this.t("ui.openAFolderFirst", "Open a folder first."), "error");
      return;
    }
    if (this.turn) {
      this.showDialog(
        worktreeDialog(this.worktrees, this.worktree, path.basename(folder),
          this.t("extension.ATurnIsRunningStopItBeforeMakingAWorktree", "A turn is running; stop it before making a worktree."), undefined, this.languageInfo),
      );
      return;
    }
    const name = await vscode.window.showInputBox({
      title: this.t("extension.newWorktree", "New worktree"),
      prompt: this.t("extension.worktreeNameHint", "Name this isolated checkout. Leave blank to generate a name."),
      placeHolder: "fix-login-bug",
      ignoreFocusOut: true,
    });
    if (name === undefined) return;
    const base = await vscode.window.showInputBox({ title: this.t("ui.startingBranchOrCommit", "Starting branch or commit"), value: "HEAD", ignoreFocusOut: true });
    if (base === undefined) return;
    const mode = await vscode.window.showQuickPick([{ label: this.t("extension.detachedHead", "Detached HEAD"), detached: true }, { label: this.t("extension.newWorktreeBranch", "New oxide/<name> branch"), detached: false }], { title: this.t("extension.worktreeMode", "Worktree mode"), ignoreFocusOut: true });
    if (!mode) return;
    const copy = await vscode.window.showQuickPick([{ label: this.t("extension.committedFiles", "Start from committed files"), copyChanges: false }, { label: this.t("extension.includeChanges", "Include uncommitted changes"), copyChanges: true }], { title: this.t("extension.localChanges", "Local changes"), ignoreFocusOut: true });
    if (!copy || this.turn || this.handingOff || folder !== this.folder()?.uri.fsPath) return;
    const result = await runCapture(this.binary(), worktreeCreateArgs(folder, name, {
      base, source: this.cwd() || folder, detached: mode.detached, copyChanges: copy.copyChanges,
    }), folder);
    if (folder !== this.folder()?.uri.fsPath) return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = this.t("ui.couldNotCreateTheWorktree", "Could not create the worktree: {value0}", { value0: String(detail) });
      this.showNotice(failed, "error");
      this.showDialog(worktreeDialog(this.worktrees, this.worktree, path.basename(folder), failed, undefined, this.languageInfo));
      return;
    }
    const entry = parseWorktree(result.stdout);
    if (!entry) {
      const failed = this.t("surface.theWorktreeWasMadeButTheCliDidNotNameIt", "The worktree was made, but the CLI did not name it.");
      this.showNotice(failed, "warn");
      this.showDialog(worktreeDialog(this.worktrees, this.worktree, path.basename(folder), failed, undefined, this.languageInfo));
      return;
    }
    this.worktrees = [entry, ...this.worktrees.filter((each) => each.path !== entry.path)];
    this.selectWorktree(entry.path);
    this.showNotice(this.t("extension.CreatedTheWorktreeValue0OnValue1", "Created the worktree {value0} on {value1}.", { value0: entry.name, value1: entry.branch }));
  }

  /// Removes a checkout, leaving its branch in the repository: the commits are
  /// the work that was started there, and making a worktree of that name again
  /// resumes it.
  private async removeWorktree(value: string): Promise<void> {
    const folder = this.folder()?.uri.fsPath;
    const entry = worktreeAt(this.worktrees, value);
    if (!folder || !entry) return;
    const name = entry.name;
    if (this.turn) {
      this.showDialog(
        worktreeDialog(this.worktrees, this.worktree, path.basename(folder),
          this.t("extension.ATurnIsRunningStopItBeforeRemovingAWorktree", "A turn is running; stop it before removing a worktree."), undefined, this.languageInfo),
      );
      return;
    }
    const answer = await vscode.window.showWarningMessage(
      this.t("ui.removeTheWorktreeAt", "Remove the worktree {value0} at {value1}?", { value0: String(entry.name), value1: String(entry.path) }),
      { modal: true },
      { title: this.t("ui.removeWorktree", "Remove worktree"), action: "remove-worktree" },
    );
    if (answer?.action !== "remove-worktree") return;
    const result = await runCapture(this.binary(), worktreeRemoveArgs(folder, name), folder);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = this.t("ui.couldNotRemoveTheWorktree", "Could not remove the worktree: {value0}", { value0: String(detail) });
      this.showNotice(failed, "error");
      this.showDialog(worktreeDialog(this.worktrees, this.worktree, path.basename(folder), failed, undefined, this.languageInfo));
      return;
    }
    this.worktrees = this.worktrees.filter((each) => each.name !== name);
    if (this.worktree === entry.path) {
      this.worktree = null;
      this.newSession();
    }
    this.showNotice(this.t("ui.removedItsBranchIsStillInTheRepository", "Removed {value0}. Its branch {value1} is still in the repository.", { value0: String(entry.name), value1: String(entry.branch) }));
    await this.showWorktrees();
    this.refreshProject();
  }

  private async createWorktreeBranch(): Promise<void> {
    const folder = this.folder()?.uri.fsPath;
    const entry = worktreeAt(this.worktrees, this.worktree);
    if (!folder || !entry || this.turn || this.handingOff) return;
    const branch = await vscode.window.showInputBox({ title: this.t("dialog.worktrees.createBranch", "Create branch here"), value: `oxide/${entry.name}`, ignoreFocusOut: true });
    if (!branch || this.turn || folder !== this.folder()?.uri.fsPath) return;
    const result = await runCapture(this.binary(), worktreeBranchArgs(folder, entry.name, branch), folder);
    if (result.error || result.code !== 0) {
      this.showNotice(this.t("ui.couldNotCreateBranch", "Could not create branch: {value0}", { value0: String(result.error || firstLine(result.stderr)) }), "error");
      return;
    }
    await this.showWorktrees();
    this.refreshProject();
  }

  private async handoffSession(): Promise<void> {
    const folder = this.folder()?.uri.fsPath;
    const source = this.cwd();
    const id = this.transcript.sessionId;
    if (!folder || !source || !id || this.turn || this.handingOff) return;
    const toWorktree = !this.worktree;
    const target = this.transcript;
    const answer = await vscode.window.showWarningMessage(
      this.t("ui.moveThisChatAndItsChangesToTheDestinationMustHaveNoUncommittedChanges", "Move this chat and its changes to {value0}? The destination must have no uncommitted changes.", { value0: String(toWorktree ? "Worktree" : "Local") }),
      { modal: true }, { title: this.t("ui.handOff", "Hand off"), action: "handoff" },
    );
    if (answer?.action !== "handoff" || this.turn || target !== this.transcript || folder !== this.folder()?.uri.fsPath) return;
    this.handingOff = true;
    this.showNotice(this.t("ui.movingChatAndChanges", "Moving chat and changes…"));
    try {
      const result = await runCapture(this.binary(), worktreeHandoffArgs(folder, source, id, toWorktree), folder);
      if (result.error || result.code !== 0) throw new Error(result.error || firstLine(result.stderr));
      const moved = JSON.parse(result.stdout) as { cwd?: string };
      if (!moved.cwd) throw new Error("The CLI did not name the destination checkout.");
      if (target !== this.transcript || folder !== this.folder()?.uri.fsPath) return;
      this.worktree = sessionWorktree(folder, moved.cwd);
      this.runTranscript = null;
      this.runWorktree = null;
      const title = this.threadTitle() || "Chat";
      this.transcript = this.newTranscript();
      this.transcript.sessionId = id;
      await this.loadHistory(id, title);
      await this.showWorktrees();
      this.refreshProject();
      this.showNotice(this.t("ui.chatMovedTo", "Chat moved to {value0}.", { value0: String(toWorktree ? "Worktree" : "Local") }));
    } catch (error) {
      this.showNotice(this.t("ui.couldNotHandOffChat", "Could not hand off chat: {value0}", { value0: String(String(error)) }), "error");
    } finally {
      this.handingOff = false;
      this.broadcastStatus();
    }
  }

  /// A file read for a diff preview: inside the workspace, text, and small.
  private readForPreview(file: string): string | null {
    const folder = this.folder();
    if (!folder) return null;
    const resolved = path.isAbsolute(file) ? file : path.join(folder.uri.fsPath, file);
    const root = folder.uri.fsPath.endsWith(path.sep)
      ? folder.uri.fsPath
      : folder.uri.fsPath + path.sep;
    if (!resolved.startsWith(root) && resolved !== folder.uri.fsPath) return null;
    return readTextFile(resolved);
  }

  // ---------- `@path` completion ----------

  /// The rows of the composer's `@path` completion for a value and a caret.
  ///
  /// Returned rather than broadcast: the rows replace the token in the box the
  /// caret was read from, so a second pane must not be handed another pane's
  /// token and splice it into a value of its own. `core/at.ts` decides the token
  /// and the rows; this supplies the project's paths, which is the one part the
  /// view cannot know. `seq` comes back with the answer, so a list that arrives
  /// after the reader has typed on is dropped instead of replacing the rows
  /// under a caret that has moved.
  async completeAt(value: string, caret: number, seq: number): Promise<ViewMessage> {
    const token = atToken(value, caret);
    if (!token) return { k: "atSuggestions", seq, kind: "path", start: 0, end: 0, rows: [] };
    const rows = atSuggestions(await this.workspacePathList(), token);
    return { k: "atSuggestions", seq, kind: "path", start: token.start, end: token.end, rows };
  }

  /// The rows of the composer's `/` palette for a value: the commands, prompt
  /// templates and skills the CLI lists for this project, matched the way the
  /// terminal and the desktop app match them. Returned rather than broadcast,
  /// for the same reason as the `@path` rows — a palette row replaces the value
  /// in the box that asked.
  async completePalette(value: string, seq: number, caret = value.length): Promise<ViewMessage> {
    // A skill's arguments can contain a reference even though the message starts with `/`.
    if (atToken(value, caret)) return this.completeAt(value, caret, seq);
    const answer = commandRows(await this.commands(), value);
    return {
      k: "paletteRows",
      seq,
      kind: "command",
      start: answer?.start ?? 0,
      end: answer?.end ?? 0,
      rows: answer?.rows ?? [],
    };
  }

  /// The CLI's catalog for this project's folder, read once and reused: it is
  /// the listing a palette row is taken from, so it is the CLI's own answer
  /// rather than the extension's guess at what the project holds. A failed read
  /// is remembered as an empty catalog, so a broken CLI spawns once rather than
  /// on every keystroke; the next setting change or finished turn tries again,
  /// and so does a move to another folder — which is why the answer is kept
  /// with the root it came from rather than on its own.
  private async commands(): Promise<CommandEntry[]> {
    const root = this.folder()?.uri.fsPath ?? "";
    if (!root) return [];
    if (this.commandCache?.root === root) return this.commandCache.entries;
    if (!this.commandLoad) {
      this.commandLoad = this.readCommands(root).finally(() => {
        this.commandLoad = null;
      });
    }
    return this.commandLoad;
  }

  private async readCommands(root: string): Promise<CommandEntry[]> {
    if (this.folder()?.uri.fsPath !== root) return [];
    const result = await runCapture(this.binary(), ["command", "--json"], root);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.output.appendLine(`commands --json failed: ${detail}`);
      // The empty catalog is this folder's answer, not a miss: a CLI that cannot
      // answer is asked once, not on every keystroke of `/`.
      this.commandCache = { root, entries: [] };
      return [];
    }
    const entries = parseCommandList(result.stdout);
    // The folder can move while the CLI runs: an answer for the project the user
    // has left is not this one's, so it is not returned or kept for it either.
    if (this.folder()?.uri.fsPath !== root) return [];
    this.commandCache = { root, entries };
    return entries;
  }

  /// The project's paths as the terminal lists them for its own `@` completion:
  /// every file, plus each directory above it with a trailing `/`, so a folder
  /// can be completed and the query narrowed inside it. The folders' own files
  /// come from the search provider, so the exclude settings (and the ignored
  /// files it knows about) leave build output out.
  private async workspacePathList(): Promise<string[]> {
    const root = this.folder()?.uri.fsPath ?? "";
    if (!root) return [];
    if (this.pathCache?.root === root) return this.pathCache.paths;
    if (!this.pathLoad) {
      this.pathLoad = this.readWorkspacePaths(root).finally(() => {
        this.pathLoad = null;
      });
    }
    return this.pathLoad;
  }

  private async readWorkspacePaths(root: string): Promise<string[]> {
    const folder = this.folder();
    if (!folder || folder.uri.fsPath !== root) return [];
    const found = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, "**/*"),
      "**/{node_modules,.git}/**",
      MAX_WORKSPACE_PATHS,
    );
    const paths = new Set<string>();
    for (const uri of found) {
      if (uri.scheme !== "file") continue;
      const relative = relativePath(root, uri.fsPath);
      if (!relative || relative.startsWith("..") || relative.startsWith("/")) continue;
      paths.add(relative);
      let slash = relative.lastIndexOf("/");
      while (slash > 0) {
        paths.add(relative.slice(0, slash + 1));
        slash = relative.slice(0, slash).lastIndexOf("/");
      }
    }
    // A walk that outlived the folder it started in answers nothing: the list is
    // the project's, and the panel is no longer on that project.
    if (this.folder()?.uri.fsPath !== root) return [];
    this.pathCache = { root, paths: [...paths] };
    return this.pathCache.paths;
  }

  // ---------- context and attachments ----------

  /// Keeps the composer's chip for the file the editor has open in step with
  /// the editor — the file and the lines selected in it. It is the only place
  /// the tracked file is set — called when the active editor changes, when the
  /// selection does, when a setting changes and once at activation — so nothing
  /// else has to remember to keep it current.
  syncActiveEditor(): void {
    const editor = vscode.window.activeTextEditor;
    const document = editor?.document;
    const file = document && document.uri.scheme === "file" ? document.uri.fsPath : null;
    const wanted =
      file && this.projectRelative(file) !== null && this.setting<boolean>("autoContext", true)
        ? file
        : null;
    if (!wanted) {
      if (!this.auto) return;
      this.auto = null;
      this.autoHidden = false;
      this.broadcastChips();
      return;
    }
    const selection = editor ? selectionLines(editor.selection) : null;
    if (this.auto?.file === wanted && sameRange(this.auto.selection, selection)) return;
    // A chip is for one file: the next one opened brings the chip back, under an
    // id of its own, since the ✕ that took the last one out answered for it.
    if (this.auto?.file !== wanted) {
      this.autoHidden = false;
      this.auto = { id: this.nextChipId++, file: wanted, selection };
    } else {
      // The file already tracked, narrowed to different lines: the same chip
      // following the reader's selection, and one that was taken out of the
      // message stays out — moving the caret is not opening another file.
      this.auto.selection = selection;
    }
    this.broadcastChips();
  }

  /// The chip for the file the editor has open, painted after the ones the user
  /// attached: it is context they did not ask for, and its ✕ takes it out for
  /// as long as that file is the one being edited. A selection is named by the
  /// lines it covers — the chip is the only place the reader can see what the
  /// next message will carry — and the tooltip it carries says the same thing
  /// in words, since a hyphenated range is not what a screen reader reads out.
  private autoChip(): ContextChip | null {
    if (!this.auto || this.autoHidden) return null;
    const path = this.relativeTo(this.auto.file);
    if (!this.auto.selection) return { id: this.auto.id, label: path, auto: true };
    const { start, end } = this.auto.selection;
    const lines = end > start ? `${end - start + 1} lines` : "1 line";
    return {
      id: this.auto.id,
      label: contextLabel({ path, text: "", startLine: start, endLine: end }),
      auto: true,
      detail: `${lines} selected — sent with the next message`,
    };
  }

  /// The block the tracked chip stands for. The text is read here rather than
  /// when the chip was painted, so an unsaved edit is still what the run
  /// receives; a file too long for a prompt is trimmed like any other block,
  /// silently, since nothing was attached by hand to report on. A selection is
  /// sent as the lines it names and nothing else, the same slice a ranged `@`
  /// reference inlines.
  private autoBlock(): ContextBlock | null {
    const auto = this.auto;
    if (!auto || this.autoHidden) return null;
    const document = vscode.window.activeTextEditor?.document;
    const text =
      document && document.uri.scheme === "file" && document.uri.fsPath === auto.file
        ? document.getText()
        : readTextFile(auto.file);
    if (text === null || text.includes("\u0000")) return null;
    const path = this.relativeTo(auto.file);
    if (!auto.selection) return trimLines({ path, text }).block;
    const { start, end } = auto.selection;
    const slice = sliceLines(text, start, end);
    // A file that no longer holds those lines sends nothing rather than sending
    // something other than what the chip says it will.
    if (slice === null) return null;
    return trimLines({ path, text: slice, startLine: start, endLine: end }).block;
  }

  /// A file's text or an editor selection the message carries.
  addContext(block: ContextBlock): ContextChip {
    const { block: trimmed, cut } = trimLines(block);
    if (cut) {
      this.showNotice(this.t("extension.AttachedTheFirstValue0LinesOfValue1", "Attached the first {value0} lines of {value1}.", { value0: MAX_CONTEXT_LINES, value1: trimmed.path }), "warn");
    }
    return this.pushContext(trimmed);
  }

  /// A file the user attached — from the explorer, a drop or the picker. An
  /// image or PDF travels as media, a text file is inlined as context, and
  /// anything else is refused rather than shipped as mojibake.
  addFile(file: string): ContextChip | null {
    const projectPath = this.projectRelative(file);
    if (projectPath === null) {
      this.showNotice(this.t("surface.onlyFilesInsideTheCurrentProjectCanBeAttached", "Only files inside the current project can be attached."), "warn");
      return null;
    }
    const mime = this.mediaMimeFor(file);
    if (mime) return this.addAttachmentFile(file, mime);
    const label = projectPath;
    const text = readTextFile(file);
    if (text === null || text.includes("\u0000")) {
      this.showNotice(this.t("extension.Value0IsNotATextFileAnImageOrAPdf", "{value0} is not a text file, an image or a PDF.", { value0: label }), "warn");
      return null;
    }
    return this.addContext({ path: label, text });
  }

  /// The media type of a file the CLI can be handed, or `null` when it is not
  /// media at all. The bytes decide what a file is — a text file called `.tif`
  /// is not an image and a screenshot saved without an extension is one — and
  /// the name is the hint for a file whose head cannot be read.
  private mediaMimeFor(file: string): string | null {
    const head = readFileHead(file);
    return (head ? sniffMediaMime(head) : null) ?? attachmentMimeForPath(file);
  }

  /// A pasted or dropped blob. The bytes are written to a temporary file
  /// because the CLI takes attachment paths (`--image`), not data URLs.
  addAttachment(dataUrl: string, name = ""): ContextChip | null {
    const decoded = decodeDataUrl(dataUrl);
    if (!decoded) {
      this.showNotice(this.t("surface.onlyImagesPdfsAndTextFilesCanBeAttached", "Only images, PDFs and text files can be attached."), "warn");
      return null;
    }
    const key = attachmentId(decoded.bytes);
    const label = attachmentFileName(name, decoded.mime);
    if (decoded.bytes.length > MAX_ATTACHMENT_BYTES) {
      this.showNotice(
        this.t("extension.Value0IsValue1TheAttachmentLimitIsValue2", "{value0} is {value1}; the attachment limit is {value2}.", { value0: label, value1: formatBytes(decoded.bytes.length), value2: formatBytes(MAX_ATTACHMENT_BYTES) }),
        "warn",
      );
      return null;
    }
    // Check the cap and the duplicate before the blob is written, so a
    // rejected paste never leaves a temp file behind.
    if (!this.canAddAttachment(key, label)) return null;
    const written = this.store.write(name, dataUrl);
    if (!written) {
      this.showNotice(this.t("extension.CouldNotWriteValue0ToAFile", "Could not write {value0} to a file.", { value0: name || this.t("composer.attachment", "Attachment") }), "error");
      return null;
    }
    return this.pushAttachment({
      key,
      label,
      path: written.path,
      kind: decoded.kind,
      // Only a picture this webview can draw gets a thumbnail: a PDF would
      // echo its whole data URL back for nothing, and a TIFF or a HEIC has
      // nothing the browser can paint.
      preview:
        decoded.kind === "image" && isPaintableImage(decoded.mime)
          ? previewForDataUrl(dataUrl)
          : null,
      detail: `${written.detail} · pasted`,
    });
  }

  /// The system clipboard read through the CLI, for a paste the webview could
  /// not read itself. macOS refuses a webview's read of a copied file in the
  /// Desktop, Documents or Downloads folder, and the webview cannot reach the
  /// pasteboard's own picture; the CLI reads it the way its own Ctrl+V does, so
  /// the same attachment lands here.
  async attachClipboard(): Promise<void> {
    const cwd = this.cwd() ?? os.homedir();
    const result = await runCapture(this.binary(), clipboardArgs(), cwd);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("surface.couldNotReadTheClipboardValue", "Could not read the clipboard: {value}", { value: detail }), "warn");
      return;
    }
    const media = parseClipboardMedia(result.stdout);
    if (!media) {
      this.showNotice(this.t("surface.theClipboardHoldsNoImageOrPdfToAttach", "The clipboard holds no image or PDF to attach."), "warn");
      return;
    }
    this.addAttachment(media.dataUrl, media.name);
  }

  /// Media that is already on disk, addressed by an absolute path passed
  /// straight to `--image`: an image (including one the CLI converts) or a PDF.
  private addAttachmentFile(file: string, mime: string): ContextChip | null {
    const kind = attachmentKind(mime);
    if (!kind) return null;
    const label = path.basename(file);
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      this.showNotice(this.t("surface.valueCouldNotBeRead", "{value} could not be read.", { value: label }), "warn");
      return null;
    }
    // The CLI refuses one past the limit too, but a turn that fails halfway
    // says less than a chip that never appeared.
    if (size > MAX_ATTACHMENT_BYTES) {
      this.showNotice(
        this.t("extension.attachmentSizeLimit", "{name} is {size}; the attachment limit is {limit}.", { name: label, size: formatBytes(size), limit: formatBytes(MAX_ATTACHMENT_BYTES) }),
        "warn",
      );
      return null;
    }
    return this.pushAttachment({
      key: `file:${file}`,
      label,
      path: file,
      kind,
      preview: kind === "image" && isPaintableImage(mime) ? previewForFile(file, mime) : null,
      detail: `${formatBytes(size)} · ${this.relativeTo(file)}`,
    });
  }

  /// The file picker behind the composer's attach button. An image or PDF
  /// becomes media and anything else is inlined as context, so a picked file
  /// reads the same as one attached from the editor.
  async pickFiles(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: "Attach",
      title: this.t("extension.attachFiles", "Oxide: attach files"),
    });
    if (!picked?.length) return;
    for (const uri of picked) {
      if (uri.scheme === "file") this.addFile(uri.fsPath);
    }
  }

  /// Removes one pending chip, whichever list it is in. Removing the tracked
  /// file's chip hides it rather than forgetting it, so it is painted again
  /// when another file is opened.
  removeChip(id: number): void {
    if (this.auto?.id === id) {
      this.autoHidden = true;
      this.broadcastChips();
      return;
    }
    const before = this.context.length + this.attachments.length;
    this.context = this.context.filter((chip) => chip.id !== id);
    this.attachments = this.attachments.filter((chip) => chip.id !== id);
    if (this.context.length + this.attachments.length !== before) this.broadcastChips();
  }

  /// A message from the webview that is worth showing in the transcript: a
  /// paste the view could not read, for instance.
  warn(text: string): void {
    if (text) this.notice(text, "warn");
  }

  /// Empties the composer. The tracked file goes with the rest — "remove
  /// everything pending" — and comes back when another file is opened.
  clearChips(): void {
    this.autoHidden = this.auto !== null;
    this.dropChips();
  }

  /// Drops the chips the user attached without touching the one for the file
  /// the editor has open: a new thread or a resumed one is about the
  /// conversation, not about what is being edited.
  private dropChips(): void {
    const tracked = this.auto !== null && !this.autoHidden;
    if (!this.context.length && !this.attachments.length && !tracked) return;
    this.context = [];
    this.attachments = [];
    this.broadcastChips();
  }

  private chipKey(): string {
    return `${this.folder()?.uri.fsPath ?? ""}\n${this.transcript.sessionId ?? ""}`;
  }

  /// Puts the chips of the conversation being left aside, under its own key.
  /// Called before the panel's transcript is replaced.
  private parkChips(): void {
    const key = this.chipKey();
    this.parkedChips.delete(key);
    if (this.context.length || this.attachments.length) {
      this.parkedChips.set(key, { context: this.context, attachments: this.attachments });
      // A panel that visits many threads keeps the newest few, not all of them.
      while (this.parkedChips.size > 20) this.parkedChips.delete(this.parkedChips.keys().next().value!);
    }
    this.context = [];
    this.attachments = [];
  }

  /// Hands the conversation now on screen the chips it was left with. The
  /// caller paints the state that follows, which carries them.
  private restoreChips(): void {
    const key = this.chipKey();
    const saved = this.parkedChips.get(key);
    this.parkedChips.delete(key);
    this.context = saved?.context ?? [];
    this.attachments = saved?.attachments ?? [];
  }

  /// What the composer is holding of its own. The file the editor has open is
  /// not counted: a run that carries only that has nothing asked of it, so an
  /// empty message stays empty.
  get contextCount(): number {
    return this.context.length + this.attachments.length;
  }

  private pushContext(block: ContextBlock): ContextChip {
    const chip: Chip = { id: this.nextChipId++, label: contextLabel(block), block };
    this.context.push(chip);
    this.broadcastChips();
    return { id: chip.id, label: chip.label };
  }

  /// The cap and dedup guard both attachment paths share, checked before a
  /// pasted blob is written so a rejected paste leaves no temp file behind.
  private canAddAttachment(key: string, label: string): boolean {
    const rejection = attachmentRejection(this.attachments, key);
    if (rejection === "cap") {
      this.showNotice(this.t("surface.atMostValueAttachmentsPerMessage", "At most {value} attachments per message.", { value: MAX_ATTACHMENTS }), "warn");
      return false;
    }
    if (rejection === "duplicate") {
      this.showNotice(this.t("surface.valueIsAlreadyAttached", "{value} is already attached.", { value: label }));
      return false;
    }
    return true;
  }

  private pushAttachment(attachment: Omit<Attachment, "id">): ContextChip | null {
    if (!this.canAddAttachment(attachment.key, attachment.label)) return null;
    const chip: Attachment = { id: this.nextChipId++, ...attachment };
    this.attachments.push(chip);
    this.broadcastChips();
    return { id: chip.id, label: chip.label };
  }

  /// Every list the composer paints changes together: they share one id space,
  /// so the view always receives both and can tell a removal where to land.
  private broadcastChips(): void {
    this.broadcast({ k: "context", context: this.chips(), attachments: this.attachmentChips() });
  }

  private chips(): ContextChip[] {
    const tracked = this.autoChip();
    return [
      ...this.context.map((chip) => ({ id: chip.id, label: chip.label })),
      ...(tracked ? [tracked] : []),
    ];
  }

  private attachmentChips(): AttachmentChip[] {
    return this.attachments.map((chip) => ({
      id: chip.id,
      label: chip.label,
      kind: chip.kind,
      preview: chip.preview,
      detail: chip.detail,
    }));
  }

  // ---------- turns ----------

  /// Sends a message, starting a turn or choosing how it joins a running one.
  async send(text: string, busyMode?: "queue" | "steer"): Promise<void> {
    if (this.handingOff) { this.showNotice(this.t("surface.waitForTheChatHandoffToFinish", "Wait for the chat handoff to finish."), "warn"); return; }
    const message = text.trim();
    if (!message && !this.contextCount) return;
    // The built-ins are the panel's own draws — the footer's chips under another
    // name, and `/mcp` and `/session` beside them — and the catalog is what says
    // so: `oxide command --json` declares each one's name and the front-ends
    // that perform it, so the panel keeps no list of its own. A
    // client command it has no action for is answered here rather than shipped
    // to the model as a prompt, while a configured command or a skill is
    // deliberately left alone: the CLI expands it, which is what loads the
    // skill.
    if (this.contextCount === 0) {
      const route = routeCommand(await this.commands(), message);
      if (route?.kind === "action") {
        await this.runPanelCommand(route.action);
        return;
      }
      if (route?.kind === "refused") {
        this.showNotice(this.t("extension.Value0IsNotOneThisPanelRunsUseTheTerminal", "/{value0} is not one this panel runs — use the terminal.", { value0: route.name }));
        return;
      }
      if (route?.kind === "unknown") {
        this.showNotice(
          route.closest
            ? this.t("commands.unknownDidYouMean", "unknown command `{name}`. Did you mean `{closest}`?", { name: `/${route.name}`, closest: `/${route.closest}` })
            : this.t("commands.unknown", "unknown command `{name}`. Type `/help` to see the commands here", { name: `/${route.name}` }),
          "error",
        );
        return;
      }
    }

    const prepared = this.prepareSend(message);
    if (!prepared) return;
    if (this.turn) {
      // The run owns the thread it is in: a message typed into another thread's
      // transcript would be steered into that run while its reply has nowhere
      // here to land. The strip names the thread it is in, and opening it is
      // where a Queue or a Steer belongs — the same refusal, in the same words,
      // the desktop app and the terminal make.
      if (!this.viewingRun()) {
        this.showNotice(
          this.t("ui.aTurnIsRunningInOpenItToQueueOrSteerOrStopIt", "A turn is running in “{value0}”; open it to queue or steer, or stop it.", { value0: String(this.runLabel()) }),
          "warn",
        );
        return;
      }
      const mode = busyMode ?? this.followUpBehavior();
      if (mode === "queue") {
        this.queue.push(prepared);
        this.dropComposerChips();
        this.showNotice(this.t("ui.queued", "Queued: {value0}", { value0: String(firstLine(prepared.message) || this.t("composer.attachment", "Attachment")) }));
        this.broadcastStatus();
        return;
      }
      // Steering is handed to the active RPC process before its next model
      // step. Queueing stays in the controller so the user can see, edit,
      // delete and reorder the pending turns, as in Codex Desktop.
      const accepted = await this.turn.steer(prepared.prompt, prepared.images, false);
      if (!accepted) {
        this.queue.push(prepared);
        this.dropComposerChips();
        this.showNotice(this.t("surface.theActiveResponseFinishedQueuedThisMessageForTheNextTurn", "The active response finished; queued this message for the next turn."));
        this.broadcastStatus();
        return;
      }
      this.dropComposerChips();
      this.broadcastItem((this.runTranscript ?? this.transcript).pushUser(prepared.message, prepared.labels));
      this.showNotice(
        this.t("extension.SteeringValue0", "Steering: {value0}", { value0: firstLine(prepared.message) || this.t("composer.attachment", "Attachment") }),
      );
      this.broadcastStatus();
      return;
    }
    this.dropComposerChips();
    this.startTurn(prepared, true);
  }

  /// Operations exposed by each row in Codex Desktop's queued-message tray.
  async queueAction(action: string, index: number, direction = 0, draft = ""): Promise<void> {
    if (action === "behavior") {
      await this.updateSetting(
        "followUpBehavior",
        this.followUpBehavior() === "queue" ? "steer" : "queue",
      );
      this.broadcastStatus();
      return;
    }
    if (index < 0 || index >= this.queue.length) return;
    if (action === "delete") {
      this.queue.splice(index, 1);
    } else if (action === "move") {
      const target = Math.max(0, Math.min(this.queue.length - 1, index + direction));
      if (target !== index) {
        const [message] = this.queue.splice(index, 1);
        if (message) this.queue.splice(target, 0, message);
        this.showNotice(this.t("ui.movedQueuedMessageToPositionOf", "Moved queued message to position {value0} of {value1}.", { value0: String(target + 1), value1: String(this.queue.length) }));
      }
    } else if (action === "edit") {
      if (draft.length > 0 || this.contextCount > 0) {
        this.showNotice(this.t("ui.sendOrClearTheCurrentDraftBeforeEditingAQueuedMessage", "Send or clear the current draft before editing a queued message."), "warn");
        return;
      }
      const [message] = this.queue.splice(index, 1);
      if (!message) return;
      this.context = message.context;
      this.attachments = message.attachments;
      this.broadcastChips();
      this.broadcast({ k: "composer", text: message.message });
    } else if (action === "steer") {
      const message = this.queue[index];
      if (!message || !this.turn || !this.viewingRun()) return;
      if (!(await this.turn.steer(message.prompt, message.images, false))) return;
      this.queue.splice(index, 1);
      this.broadcastItem(
        (this.runTranscript ?? this.transcript).pushUser(message.message, message.labels),
      );
      this.showNotice(this.t("extension.SteeringValue0", "Steering: {value0}", { value0: firstLine(message.message) || this.t("composer.attachment", "Attachment") }));
    }
    this.broadcastStatus();
  }

  /// Assembles one message from the composer into everything the turn needs.
  /// Returns `null` after reporting when there is no folder, or when there is
  /// neither prompt text nor media to send — a truly empty message — so an
  /// empty send is refused here rather than queued and then refused later.
  private prepareSend(message: string): PreparedSend | null {
    const cwd = this.cwd();
    if (!cwd) {
      this.showNotice(this.t("home.openFolder", "Open a folder to run Oxide: sessions and context are per project."), "error");
      return null;
    }
    // The agent may have written `.oxide/` files, committed, or the user may
    // have changed a setting since the panel was painted. `.oxide/settings.json`
    // is where a `modelContextWindows` override would go, so the window is read
    // again before the turn resolves its own.
    this.refreshProject(true);

    // A prompt sent on stdin skips the CLI's own `@file` expansion, so the
    // references are resolved here and become ordinary context blocks.
    const expanded = expandAtReferences(message, {
      resolve: (reference) => {
        const absolute = path.resolve(cwd, reference);
        return this.projectRelative(absolute) !== null && isFile(absolute) ? absolute : null;
      },
      read: (absolute) => readTextFile(absolute),
      label: (absolute) => relativePath(cwd, absolute),
      // The bytes decide, the same way they do for the CLI that is handed the
      // path. Other binary files keep their references for tools to read.
      media: (absolute) => {
        const head = readFileHead(absolute);
        if (!head) return null;
        if (sniffMediaMime(head)) return "media";
        return head.includes(0) ? "binary" : "text";
      },
    });

    // Snapshot the composer: the running turn (or a failure restoring it)
    // owns these arrays, so chips added afterwards cannot leak into it.
    const chips = [...this.context];
    const attached = [...this.attachments];
    const blocks = chips.map((chip) => chip.block);
    // The tracked file is read now rather than from the copy its chip was
    // painted with, so the run receives the buffer as it stands — unsaved edits
    // included. A file the message already carries, attached by hand or named
    // with `@path`, is not sent twice.
    const tracked = this.autoBlock();
    const carried = new Set([...blocks, ...expanded.blocks].map((block) => block.path));
    const active = tracked && !message.trimStart().startsWith("/") && !carried.has(tracked.path) ? tracked : null;
    const carriedBlocks = active ? [active, ...blocks] : blocks;
    // A context chip is text by construction — a file the CLI would take as
    // media becomes an attachment chip instead — so every block goes into the
    // prompt and only the resolved `@` references travel as attachments.
    const referenced = expanded.attachments;
    const prompt = buildPrompt(expanded.inlined, carriedBlocks);
    const images = [...attached.map((chip) => chip.path), ...referenced];
    if (!prompt && images.length === 0) {
      this.showNotice(
        "The message is empty once its references are attached; add a question next to them.",
        "warn",
      );
      return null;
    }
    return {
      message,
      prompt,
      images,
      labels: [
        ...(active ? [{ label: contextLabel(active) }] : []),
        ...chips.map((chip) => ({ label: chip.label })),
        // An attachment's picture rides with its label: the bubble under a sent
        // message shows the screenshot that was sent rather than its file name.
        ...attached.map((chip) => ({ label: chip.label, preview: chip.preview })),
        ...expanded.blocks.map((block) => ({ label: contextLabel(block) })),
      ],
      context: chips,
      attachments: attached,
      cwd,
    };
  }

  /// Starts the CLI turn for an assembled message. `target` is the transcript
  /// the turn belongs to: the panel's for a message the user just sent, and the
  /// run's own for a queued message that followed it — a queued message
  /// continues the thread it was composed in even when the reader has moved to
  /// another one. When the message was queued while a turn ran, its bubble is
  /// already in the transcript and the composer is already clear, so `showUser`
  /// is false and the composer is left alone.
  private startTurn(prepared: PreparedSend, showUser: boolean, target = this.transcript): void {
    const folder = this.folder();
    const options = this.turnOptions();
    const args = buildTurnArgs({
      ...options,
      session: target.sessionId,
      continueLast: this.continueLast && !target.sessionId,
    });
    this.continueLast = false;

    if (showUser) {
      const messages = target.pushUser(prepared.message, prepared.labels);
      // A message continuing a run whose thread is not on screen belongs to
      // that thread's transcript: painting it here would append it to the
      // conversation the reader is looking at.
      if (target === this.transcript) this.broadcastItem(messages);
    }

    const command = this.binary();
    // The session is the process's, not the turn's: the next message in this
    // thread reuses the warm config, ecosystem and toolchain instead of
    // spawning (and re-reading them) for every prompt. The flags are part of
    // its identity, so a model or agent change starts a fresh process; the
    // thread id is checked separately, so one process never receives a
    // message for another conversation.
    const signature = buildTurnArgs({ ...options, session: null, continueLast: false }).join("\u0000");
    const key = `${prepared.cwd}\u0000${command}\u0000${signature}`;
    let session = this.cliSessions.get(key);
    if (session && (!session.alive || session.sessionId !== (target.sessionId ?? null))) {
      session.close();
      this.cliSessions.delete(key);
      session = undefined;
    }
    if (!session) {
      this.output.appendLine(`\n$ ${command} ${args.join(" ")}`);
      session = openCliSession(command, args, prepared.cwd, {
        onEvent: (event) => {
          if (this.activeCliSession === session) this.handleEvent(event);
        },
        onStderr: (line) => {
          if (this.activeCliSession === session) this.run?.stderr.push(line.trim());
          this.output.appendLine(`[stderr] ${line}`);
        },
        onTurnEnd: () => {
          if (this.activeCliSession === session) this.handleTurnEnd();
        },
        onExit: (result) => {
          // A replaced or parked process may exit during another turn.
          if (this.cliSessions.get(key) === session) this.cliSessions.delete(key);
          if (this.activeCliSession === session) this.handleExit(result);
        },
      });
      this.cliSessions.set(key, session);
    } else {
      this.output.appendLine(`\n$ ${command} ${args.join(" ")}  (reusing this thread's process)`);
    }
    this.lastSessionKey = key;
    if (folder) this.output.appendLine(`  cwd ${folder.uri.fsPath}`);
    this.output.appendLine(`  prompt:\n${indent(prepared.prompt)}`);

    target.busy = true;
    target.status = "Thinking…";
    this.runTranscript = target;
    this.run = {
      provider: this.project?.provider,
      model: this.project?.model,
      cancelled: false,
      sawEvent: false,
      stderr: [],
      context: prepared.context,
      attachments: prepared.attachments,
    };
    this.activeCliSession = session;
    this.turn = session.start({
      prompt: prepared.prompt,
      // The paths travel with the prompt instead of in `--image` flags: in
      // rpc mode the prompt itself is a request frame.
      images: prepared.images,
    });
    this.broadcastStatus();
  }

  /// The turn ended and the process stayed open for the next one. The same
  /// settling the old per-turn process did on exit happens here instead.
  private handleTurnEnd(): void {
    this.finishRun({ code: 0, signal: null }, true);
    this.pruneSessions();
  }

  /// Keeps at most two idle processes: the thread that just ran and the one the
  /// reader may switch back to. A panel that opens many threads would otherwise
  /// leave a CLI alive for each.
  private pruneSessions(): void {
    const idle = [...this.cliSessions.entries()].filter(([key]) => key !== this.lastSessionKey);
    while (this.cliSessions.size > 2 && idle.length > 0) {
      const [key, session] = idle.shift()!;
      session.close();
      this.cliSessions.delete(key);
    }
  }

  /// Clears the chips the user attached from the composer. The tracked file's
  /// chip stays: it is the editor's, not something the message consumed.
  private dropComposerChips(): void {
    this.context = [];
    this.attachments = [];
    this.broadcastChips();
  }

  /// Answers the tool approval waiting behind `requestId`. The CLI holds the
  /// turn until it arrives, so this is the only way a gated tool ever runs.
  /// An `always` answer is remembered by the CLI's own broker, in the shared
  /// `approvals.json` the terminal and the desktop app read too.
  approve(requestId: number, decision: ApprovalDecision): void {
    if (!isApprovalDecision(decision)) return;
    const turn = this.turn;
    if (!turn) {
      this.showNotice(this.t("surface.thatApprovalRequestIsNoLongerWaiting", "That approval request is no longer waiting."), "warn");
      return;
    }
    // The card lives in the run's own transcript, which the panel's is only
    // while the reader is still in its thread; a request answered from another
    // thread settles the card where it was painted.
    const messages = (this.runTranscript ?? this.transcript).answerApproval(requestId, decision);
    if (!messages) return;
    turn.approve(requestId, decision);
    if (this.viewingRun()) this.broadcastItem(messages);
    this.broadcastStatus();
  }

  /// Answers the question waiting behind `requestId`. The CLI holds the turn
  /// until it arrives, so this is how an `ask` call finishes; an empty `answers`
  /// list is a dismissal, which the model is told about rather than being left
  /// to wait out the timeout.
  answerQuestion(requestId: number, answers: readonly QuestionAnswer[]): void {
    const turn = this.turn;
    if (!turn) {
      this.showNotice(this.t("surface.thatQuestionIsNoLongerWaiting", "That question is no longer waiting."), "warn");
      return;
    }
    const messages = (this.runTranscript ?? this.transcript).answerQuestion(requestId, answers);
    if (!messages) return;
    turn.answer(requestId, answers);
    if (this.viewingRun()) this.broadcastItem(messages);
    this.broadcastStatus();
  }

  /// Starts a message whose active-turn delivery was rejected because that
  /// process had already finished. Its prompt/media were snapshotted before the
  /// composer cleared, so the retry is the exact message the user submitted.
  private drainQueue(): void {
    const next = this.queue.shift();
    if (!next || this.turn) return;
    // The queued message continues the thread whose turn it followed — the run's
    // own, which need not be the one on screen.
    this.startTurn(next, true, this.runTranscript ?? this.transcript);
    this.broadcastStatus();
  }

  stop(): void {
    if (!this.turn) {
      this.showNotice(this.t("surface.nothingIsRunning", "Nothing is running."));
      return;
    }
    if (this.run) this.run.cancelled = true;
    this.turn.cancel();
    // The turn's own transcript carries the phase: the thread on screen is not
    // the one being stopped, so its status stays what it is.
    (this.runTranscript ?? this.transcript).status = this.t("composer.stopping", "Stopping…");
    this.broadcastStatus();
  }

  private broadcastItem(messages: ViewMessage[]): void {
    for (const message of messages) {
      // A usage message is the one the transcript cannot complete on its own:
      // the usage line is composed by the controller, which knows the context
      // window and the settings the CLI resolved.
      this.broadcast(message.k === "usage" ? { ...message, footer: this.footer() } : message);
    }
  }

  private handleEvent(event: WireEvent): void {
    if (!this.run) return;
    this.run.sawEvent = true;
    // The run's own transcript, which is the panel's only while the reader is
    // still in its thread: a delta, a tool card and a change card are applied to
    // the conversation they belong to, never to the one on screen.
    const run = this.runTranscript ?? this.transcript;
    const id = run.sessionId;
    if (event.type === "session_title" && typeof event.title === "string" && event.title.trim()) {
      const title = event.title.trim();
      this.runTitle = title;
      if (run === this.transcript) this.sessionTitle = title;
      void this.syncSessions();
    }
    if (event.type === "context_window") {
      event = { ...event,
        provider: event.provider ?? this.run.provider,
        model: event.model ?? this.run.model,
      };
    }
    const messages = run.apply(event);
    if (run === this.transcript) this.broadcastItem(messages);
    // A request that holds the turn is answered in the transcript it was painted
    // into, so while the reader is in another thread the card is the one thing
    // they cannot see: the turn waits on it (and denies after five minutes), and
    // this is what says so and where the answer goes. A tool approval and a
    // skill's question are the two events that stop the run for an answer.
    if (run !== this.transcript) {
      if (event.type === "approval_request") {
        this.showNotice(
          this.t("extension.Value0IsWaitingForApprovalOpenItInTheStripAboveToAnswer", "“{value0}” is waiting for approval — open it in the strip above to answer.", { value0: this.runLabel() }),
          "warn",
        );
      } else if (event.type === "question_request") {
        this.showNotice(
          this.t("extension.Value0IsWaitingForYourAnswerOpenItInTheStripAboveToAnswer", "“{value0}” is waiting for your answer — open it in the strip above to answer.", { value0: this.runLabel() }),
          "warn",
        );
      }
    }
    this.broadcastStatus();
    // A session is written as the turn it belongs to runs, so the listing gains
    // its row when the header arrives rather than when the turn ends: a reader
    // who opened it while the run was starting sees the thread it is about.
    if (run.sessionId !== id) void this.syncSessions();
    this.onDidChange.fire();
  }

  private handleExit(result: { code: number | null; signal: string | null; error?: string }): void {
    this.finishRun(result, false);
  }

  /// Settles a run. `turnEnded` says the CLI reported `agent_end` and the
  /// process is still open; otherwise the process exited while the turn was
  /// running (or could not start).
  private finishRun(
    result: { code: number | null; signal: string | null; error?: string },
    turnEnded: boolean,
  ): void {
    const run = this.run;
    if (!run) {
      // A process that was only parked between turns exited; there is no run
      // to settle, and the next message starts a fresh session.
      this.onDidChange.fire();
      return;
    }
    // Whether this process's thread is the one on screen, read before the run is
    // dropped: a turn that finished in a thread the reader moved away from is a
    // strip that says "finished" and a transcript nobody has repainted, so what
    // settles its cards goes into that transcript rather than being broadcast.
    const away = !this.viewingRun();
    const target = this.runTranscript ?? this.transcript;
    const title = away ? this.runLabel() : "";
    this.turn = null;
    this.run = null;
    this.activeCliSession = null;
    target.busy = false;
    target.status = "Idle";
    // A card still waiting belongs to a request whose process is gone (a stop,
    // or a crash): leaving its buttons live would offer an answer nobody reads.
    const settled = [...target.closeApprovals(), ...target.closeQuestions()];
    if (!away) this.broadcastItem(settled);

    if (run?.cancelled) {
      this.showNotice(this.t("surface.runStoppedTheNextMessageContinuesThisSession", "Run stopped. The next message continues this session."));
    } else if (!turnEnded && result.error) {
      // The turn never started, so hand the message's chips back to the
      // composer instead of losing them with the failed run.
      for (const chip of run?.context ?? []) this.context.push(chip);
      for (const chip of run?.attachments ?? []) this.attachments.push(chip);
      this.broadcastChips();
      this.showNotice(
        `Could not run ${this.binary()}: ${result.error}. Set "oxide.binaryPath" to the oxide binary, then use "Oxide: Open Terminal" to connect a provider.`,
        "error",
      );
    } else if (!turnEnded && result.code !== 0) {
      const detail = (run?.stderr ?? []).filter(Boolean).join(" ").trim();
      const hint = /no api key|not logged in|authenticate/i.test(detail)
        ? ' Run "Oxide: Open Terminal" and use /connect there to connect a provider.'
        : "";
      this.showNotice(
        detail
          ? `${detail}${hint}`
          : `oxide exited with code ${result.code ?? "?"}.${hint}`,
        "error",
      );
    } else if (!run?.sawEvent) {
      this.showNotice(this.t("surface.oxideProducedNoEventsSeeTheOxideOutputChannel", "oxide produced no events; see the Oxide output channel."), "warn");
    } else {
      this.notify(run);
      // The reader asked for suggestions: the thread on screen just finished, so
      // its next message is asked for, as the desktop app does after a turn.
      if (!away && turnEnded) void this.predictNext(target);
      // A turn that finished in a thread the reader moved away from is waiting
      // to be read: the strip names it, and this says where its reply and its
      // change card are — the door the desktop app's own strip offers.
      if (away) {
        this.showNotice(
          this.t("extension.Value0FinishedOpenItInTheStripAboveToReadTheReply", "{value0} finished. Open it in the strip above to read the reply.", { value0: title || this.t("extension.TheTurn", "The turn") }),
        );
      }
    }

    // The run may have created a branch, committed, or written `.oxide/` files.
    this.refreshProject(true);
    // A turn is where files appear, so the completion's list of them is taken
    // again rather than answering out of what the project held when it started —
    // and the same goes for a command or a skill the agent wrote into `.oxide/`.
    this.pathCache = null;
    this.commandCache = null;
    this.broadcastStatus();
    // The view's status-bar spinner is driven by this event, and `handleExit`
    // runs after the last stream event, so refresh it here too.
    this.onDidChange.fire();
    // The run's own session is now in the store (or has just grown a message),
    // so a listing left open is painted again from it.
    void this.syncSessions();
    this.drainQueue();
  }

  /// A turn that finishes while the chat view is hidden is worth a toast — the
  /// CLI, desktop and extension notify on completion too, and all three honor
  /// the same switch: the extension's own `oxide.notifyOnFinish` and the shared
  /// `notifyOnComplete` the terminal's `/notify` writes. The toast names the
  /// thread, the same summarized title the panel's header shows, so it says
  /// which conversation finished.
  private notify(run: RunState | null): void {
    if (!run || this.views.size === 0) return;
    if (!this.setting<boolean>("notifyOnFinish", true)) return;
    if (!(this.project?.notifyOnComplete ?? true)) return;
    if ([...this.views].some((view) => view.visible)) return;
    // A turn that finished in a thread the reader left is named by that
    // thread's own title rather than the one on screen: the toast says which
    // conversation finished, not which one is open.
    const title = this.parkedRun() ? this.runLabel() : this.threadTitle();
    void vscode.window.showInformationMessage(title ? `Oxide: ${title}` : this.t("extension.OxideFinished", "Oxide finished."));
  }

  // ---------- sessions ----------

  /// Leaves the thread the panel is showing and puts it back on the new-chat
  /// page: the transcript is cleared, the thread's id is dropped (so the next
  /// message starts a session of its own rather than appending to the one that
  /// was open), and the view paints the welcome page it starts on.
  newSession(): void {
    if (this.handingOff) return;
    if (this.turn) {
      // Resetting now would apply the running process's later events to the new
      // thread and drop the session id it is about to report.
      this.showNotice(this.t("surface.aTurnIsRunningStopItBeforeStartingANewSession", "A turn is running; stop it before starting a new session."), "warn");
      return;
    }
    this.closeDialog();
    this.parkChips();
    this.transcript = this.newTranscript();
    // The thread a finished run left parked goes with it: a new chat is the way
    // out of the strip, and the store still holds that thread for the listing.
    this.runTranscript = null;
    this.runTitle = "";
    this.runWorktree = null;
    this.queue = [];
    this.sessionTitle = null;
    this.continueLast = false;
    this.restoreChips();
    this.broadcast(this.stateMessage());
    this.showNotice(this.t("surface.newChatTheNextMessageStartsAThreadOfItsOwn", "New chat: the next message starts a thread of its own."));
  }

  /// The session listing, painted from the store's last answer with the thread
  /// the panel has open marked, and `note` over it where there is something to
  /// say (a load in progress, a listing that failed, a turn holding the switch
  /// off). Every redraw goes through here rather than composing the dialog at
  /// the point it is shown, so the mark and the "New chat" row cannot go
  /// missing from a rebuild — closing the open thread is only safe to offer
  /// while the listing knows which one that is.
  private showSessions(note = ""): void {
    this.showDialog(
      sessionDialog(
        this.sessions,
        this.transcript.sessionId,
        note,
        this.liveSession(),
        this.sessionQuery,
        this.liveRun(), this.languageInfo
      ),
    );
  }

  /// The thread the panel has open, as the listing needs it: the title the
  /// header shows, so a session the store has not named yet is not the one row
  /// written as a bare id.
  private liveSession(): LiveSession | null {
    const id = this.transcript.sessionId;
    return id ? { id, label: this.threadTitle() } : null;
  }

  /// The turn's own thread, as the listing needs it: the row of a conversation a
  /// turn is still writing into says so, so a listing opened while the reader is
  /// elsewhere names the one that is running.
  private liveRun(): LiveSession | null {
    const id = this.parkedRun()?.sessionId;
    return id ? { id, label: this.runLabel() } : null;
  }

  /// The session listing painted again from a fresh read, without the note a
  /// listing that was asked for carries. A turn is where a thread is written, so
  /// the list the reader is looking at when one ends is repainted from what the
  /// store now holds — otherwise the thread that just finished is missing from
  /// it until the listing is closed and opened again. Only the session listing is
  /// repainted: a confirmation or the MCP list is not about threads.
  private async syncSessions(): Promise<void> {
    if (this.dialog?.kind !== "sessions") return;
    const cwd = this.cwd();
    if (!cwd) return;
    const sync = ++this.sessionsSync;
    const result = await runCapture(this.binary(), sessionsListArgs(), cwd);
    if (result.error || result.code !== 0) return;
    // A read that started earlier can answer later — the header's, taken before
    // the store had the thread, against the exit's, taken after — and painting it
    // would put the just-created row back out of the listing. Only the newest
    // read is applied, and only for the folder it was taken in.
    if (sync !== this.sessionsSync || cwd !== this.cwd()) return;
    this.sessions = parseSessionList(result.stdout);
    if (this.dialog?.kind !== "sessions") return;
    this.showSessions();
  }

  /// The header's history button and the footer's session chip: one action that
  /// swaps rather than a second button beside the first. A listing already up is
  /// what it closes — the click that opened it closes it, which is what the
  /// button's own `aria-expanded` says — and otherwise it opens, so the panel's
  /// history control is a toggle that always has something to toggle.
  async resumeSession(): Promise<void> {
    if (this.dialog?.kind === "sessions") {
      this.closeDialog();
      return;
    }
    await this.openSessions();
  }

  /// Opens the session history in the panel, or paints it again from a fresh
  /// read if it is already up: the threads the CLI lists for this project, so the
  /// dialog and the terminal agree on what exists. The listing is shown as soon
  /// as it arrives; a row either resumes a session, leaves the current one for a
  /// fresh chat, or continues the newest thread. `/session` comes here rather
  /// than through the toggle above, because a command that *asks* for the
  /// listing should not answer by closing it.
  ///
  /// Reading the store is all this does — switching threads is the rows' own
  /// action, and each of those refuses while a turn runs — so a listing opened
  /// mid-turn is something to read rather than a switch waiting to be taken.
  async openSessions(): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) {
      this.showNotice(this.t("ui.openAFolderFirst", "Open a folder first."), "error");
      return;
    }
    // The listing being opened starts unfiltered: the query belongs to the one
    // that was on screen, not to the next one.
    this.sessionQuery = "";
    this.showSessions("Loading sessions…");
    const sync = ++this.sessionsSync;
    const result = await runCapture(this.binary(), sessionsListArgs(), cwd);
    // A read that started earlier — the refresh a turn's own start or end asked
    // for — is superseded by this one, and a project that changed under the read
    // is no longer the one it was about, so neither paints.
    if (sync !== this.sessionsSync || cwd !== this.cwd()) return;
    // Closed while the read was in flight: the button toggles, so the answer is
    // dropped rather than reopening the listing the reader put away.
    if (this.dialog?.kind !== "sessions") return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not list sessions: ${detail}`;
      this.showNotice(failed, "error");
      this.showSessions(failed);
      return;
    }
    this.sessions = parseSessionList(result.stdout);
    this.showSessions();
  }

  /// The listing's search box: the query narrows the rows the store has already
  /// answered, so typing filters the list without spawning the CLI again. The
  /// redraw goes through `showSessions` like every other, which is what keeps
  /// the count beside the title and the empty-list note in step with it.
  searchSessions(text: string): void {
    if (this.dialog?.kind !== "sessions" || text === this.sessionQuery) return;
    this.sessionQuery = text;
    this.showSessions();
  }

  continueSession(): void {
    if (this.turn) {
      this.showNotice(this.t("surface.aTurnIsRunningStopItBeforeSwitchingSessions", "A turn is running; stop it before switching sessions."), "warn");
      return;
    }
    if (!this.cwd()) {
      this.showNotice(this.t("ui.openAFolderFirst", "Open a folder first."), "error");
      return;
    }
    this.newSession();
    // `newSession` clears the flag, so set it afterwards.
    this.continueLast = true;
    this.showNotice(this.t("surface.theNextMessageContinuesTheMostRecentSession", "The next message continues the most recent session."));
  }

  /// A row of the session dialog: one of its own two entries, or the id of a
  /// session to resume from its stored context. Resuming paints the thread's
  /// stored conversation before anything is sent, so the panel shows what the
  /// next message continues from rather than an empty transcript.
  ///
  /// Opening a thread *other* than the running turn's is allowed and leaves that
  /// turn alone: its own transcript is parked with the stream, and the thread
  /// being read becomes the panel's. That is the read-only review the desktop app
  /// offers the same way — a turn owns the conversation it is writing into, and a
  /// message typed while it is elsewhere is refused rather than steered into it.
  private async openSession(value: string): Promise<void> {
    if (this.handingOff) return;
    if (value === NEW_SESSION) {
      if (this.turn) {
        this.showSessions("A turn is running; stop it before starting a new chat.");
        return;
      }
      this.closeDialog();
      this.newSession();
      return;
    }
    if (value === CONTINUE_SESSION) {
      if (this.turn) {
        this.showSessions(this.t("surface.aTurnIsRunningStopItBeforeSwitchingSessions", "A turn is running; stop it before switching sessions."));
        return;
      }
      this.closeDialog();
      this.continueSession();
      return;
    }
    // The run's own thread, taken from the listing instead of the strip: the
    // same door, so it is the same swap. It is asked before the listing is read,
    // because the row that stands in for a run the store has not written — the
    // one the dialog adds when the id is nowhere in `this.sessions` — is exactly
    // the row this opens, and a lookup that came first would return on it.
    if (this.parkedRun()?.sessionId === value) {
      this.closeDialog();
      this.openRun();
      return;
    }
    const session = this.sessions.find((entry) => entry.id === value);
    if (!session) return;
    // Already the thread on screen: nothing to rebuild, whether or not a turn is
    // running in it.
    if (this.transcript.sessionId === value) {
      this.closeDialog();
      return;
    }
    this.closeDialog();
    this.parkChips();
    // The thread being left keeps its own transcript when the running turn is in
    // it: the run goes on painting there rather than under the thread being
    // opened, and the strip names it.
    this.parkRun();
    const label = session.label || value;
    this.transcript = this.newTranscript();
    this.transcript.sessionId = value;
    this.sessionTitle = session.label || null;
    this.restoreChips();
    this.broadcast(this.stateMessage());
    await this.loadHistory(value, label);
  }

  /// The strip's own `Open`: the run's thread — or the one a finished turn left
  /// parked — brought back to the panel with everything it holds, so the reply,
  /// the tool cards and the turn's change card are what the reader returns to.
  /// The transcript is the very object the run was writing into, so nothing is
  /// replayed from the store and no message is lost.
  openRun(): void {
    const run = this.parkedRun();
    if (!run) return;
    this.parkChips();
    this.transcript = run;
    this.runTranscript = null;
    this.sessionTitle = this.runTitle || null;
    this.runTitle = "";
    // The thread is read, and continued, in the checkout it was written in:
    // the panel may have moved to another thread's checkout while it ran.
    this.worktree = this.runWorktree;
    this.runWorktree = null;
    this.restoreChips();
    this.broadcast(this.stateMessage());
  }

  /// Asks the CLI for the message the reader is likely to send next in the
  /// thread that just finished, when `oxide.predictions` is on. A suggestion is
  /// an offer: a failed read, a thread the panel has left or a turn that has
  /// already started again is simply no suggestion.
  private async predictNext(target: Transcript): Promise<void> {
    if (!this.setting<boolean>("predictions", false)) return;
    const id = target.sessionId;
    const cwd = this.cwd();
    if (!id || !cwd) return;
    const probe = ++this.predictionProbe;
    const result = await runCapture(this.binary(), sessionPredictArgs(id), cwd, 30_000);
    if (probe !== this.predictionProbe || result.error || result.code !== 0) return;
    if (this.turn || this.transcript !== target || target.sessionId !== id) return;
    const text = parsePrediction(result.stdout);
    if (text) this.broadcast({ k: "prediction", text, sessionId: id });
  }

  /// The stored conversation of the thread being resumed, read by the CLI from
  /// its own session file (`oxide session show --json`) and pushed into the
  /// transcript as finished items — what was said, and the calls the thread
  /// made with the results that answered them, so a thread that is mostly tool
  /// steps does not reopen as a bubble or two. The totals come with it, so the
  /// footer's usage line and context gauge describe the thread that was reopened
  /// instead of starting from zero; the thread is still resumable for sending
  /// when the history cannot be read, which is why a failure is a warning rather
  /// than a refused resume.
  private async loadHistory(id: string, label: string): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) return;
    // The thread this read is for, since the reader can open another one — or the
    // strip can bring a running thread back — while the store is being read: a
    // history that landed in whatever transcript is on screen then would paint
    // one conversation's messages into another's.
    const target = this.transcript;
    const result = await runCapture(this.binary(), sessionShowArgs(id, HISTORY_MESSAGES), cwd);
    if (this.transcript !== target) return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("extension.Value0IsResumedButItsHistoryCouldNotBeReadValue1", "{value0} is resumed, but its history could not be read: {value1}", { value0: label, value1: detail }), "warn");
      return;
    }
    const history = parseSessionHistory(result.stdout);
    if (!history) {
      this.showNotice(this.t("extension.Value0IsResumedButItsHistoryCouldNotBeRead", "{value0} is resumed, but its history could not be read.", { value0: label }), "warn");
      return;
    }
    // Pushed into the transcript without painting each one: the view rebuilds
    // the whole list from the one `state` message below, so sending a message
    // per stored turn would repaint the panel sixty times over.
    target.replay(history.entries);
    target.usage = history.usage;
    target.contextLimits = history.contextLimits;
    if (history.name) this.sessionTitle = history.name;
    // The thread runs where its own header says it did: a thread resumed from a
    // worktree continues in that checkout rather than in the folder the reader
    // has open, and a thread whose folder this panel cannot reach keeps the
    // folder it has — the answer names the folder, not a rebuild of it.
    const folder = this.folder()?.uri.fsPath ?? null;
    if (folder) this.worktree = sessionWorktree(folder, history.cwd);
    this.broadcast(this.stateMessage());
    const tail =
      history.shown < history.total
        ? this.t("extension.TheNewestValue0OfValue1Messages", " (the newest {value0} of {value1} messages)", { value0: history.shown, value1: history.total })
        : "";
    this.showNotice(
      this.t("extension.ResumedValue0Value1TheNextMessageContinuesThisThread", "Resumed {value0}{value1} — the next message continues this thread.", { value0: this.threadTitle() || label, value1: tail }),
    );
  }

  private async changeSession(id: string, action: "pin" | "archive"): Promise<void> {
    const session = this.sessions.find((entry) => entry.id === id);
    const cwd = this.cwd();
    if (!session || !cwd) return;
    const running = this.turn && (this.transcript.sessionId === id ||
      (this.runTranscript ?? this.transcript).sessionId === id);
    if (action === "archive" && running) {
      this.showSessions(this.t("ui.aTurnIsRunningStopItBeforeArchivingThisThread", "A turn is running; stop it before archiving this thread."));
      return;
    }
    const operation = action === "pin" && session.pinned ? "unpin" : action;
    const result = await runCapture(this.binary(), sessionActionArgs(id, operation), cwd);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("ui.couldNotThread", "Could not {value0} thread: {value1}", { value0: String(operation), value1: String(detail) }), "error");
      return;
    }
    if (action === "archive") {
      this.sessions = this.sessions.filter((entry) => entry.id !== id);
      if (this.transcript.sessionId === id) {
        this.transcript = this.newTranscript();
        this.sessionTitle = null;
        this.continueLast = false;
      }
      if (this.parkedRun()?.sessionId === id) {
        this.runTranscript = null;
        this.runTitle = "";
      }
      this.broadcast(this.stateMessage());
    }
    await this.syncSessions();
    const notice = action === "archive"
      ? this.t("extension.ThreadArchivedToPermanentlyDeleteItsLogRunOxideSessionsDeleteValue0FromItsProjectFolderToRestoreItRu", "Thread archived. To permanently delete its log, run oxide session delete {value0} from its project folder. To restore it, run oxide session unarchive {value1}.", { value0: id, value1: id })
      : this.t(operation === "pin" ? "extension.pinnedThread" : "extension.unpinnedThread", operation === "pin" ? "Pinned {name}." : "Unpinned {name}.", { name: session.label || id });
    this.showNotice(notice);
    if (this.dialog?.kind === "sessions") this.showSessions(notice);
  }

  // ---------- dialogs ----------

  /// Paints a dialog in every attached pane. The rows are composed by
  /// `core/dialogs.ts`, so the view paints them and posts back the action one
  /// carries; the dialog itself is the controller's.
  private showDialog(dialog: DialogState): void {
    this.dialog = dialog;
    this.broadcast({ k: "dialog", dialog });
  }

  private closeDialog(): void {
    if (!this.dialog) return;
    this.dialog = null;
    this.broadcast({ k: "dialog", dialog: null });
  }

  /// The `/mcp` listing: every configured server with the state the core
  /// probed, painted in the panel's own dialog rather than a QuickPick that
  /// takes over the window. A row's button turns the server off (or back on) in
  /// the file that defines it, and the list is painted again from a fresh probe
  /// — the same open, inspect, toggle flow the terminal's `/mcp` offers.
  async showMcps(): Promise<void> {
    const cwd = this.cwd();
    // The listing and a toggle act on the files that define a project's
    // servers, and an empty path would resolve to whatever directory the
    // extension host was launched from, so the workspace is required first.
    if (!cwd) {
      this.showNotice(this.t("ui.openAFolderFirst", "Open a folder first."), "error");
      return;
    }
    // Every server is started or reached to learn its state, which is quick
    // when they answer and up to the command timeout when they do not, so the
    // wait is shown rather than looking like nothing happened.
    const probe = ++this.mcpProbe;
    void vscode.window.setStatusBarMessage("Oxide: checking MCP servers…", 20_000);
    this.showDialog(mcpDialog(this.servers, "Checking servers…", this.languageInfo));
    const result = await runCapture(this.binary(), mcpListArgs(), cwd);
    // Recheck stays available while a probe runs, and a toggle re-lists when it
    // is done, so two probes can be in flight at once: the older answer is
    // dropped rather than replacing the state the newer one has already set.
    if (probe !== this.mcpProbe) return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not list MCP servers: ${detail}`;
      this.showNotice(failed, "error");
      this.showDialog(mcpDialog(this.servers, failed, this.languageInfo));
      return;
    }
    this.servers = parseMcpList(result.stdout);
    this.showDialog(mcpDialog(this.servers, undefined, this.languageInfo));
  }

  // ---------- providers ----------

  /// The provider table in the panel, read from the CLI's own listing so the
  /// panel, the desktop app and the terminal offer the same providers and the
  /// same state for each. `/connect`, the command and the palette entry all come
  /// here, so there is one implementation of what connecting one means.
  async openProviders(): Promise<void> {
    // A login writes the shared `auth.json` and `config.json`, which live with
    // the config directory rather than in the project, so no folder is needed:
    // a window with none open still has a CLI to ask.
    const cwd = this.cwd() ?? os.homedir();
    // The listing being opened starts unfiltered: the query belongs to the one
    // that was on screen, not to the next one.
    this.providerQuery = "";
    this.providerNote = "";
    // A table is a read of one file, but the read is shown rather than looking
    // like nothing happened on a slow machine.
    const probe = ++this.providerProbe;
    void vscode.window.setStatusBarMessage("Oxide: listing providers…", 20_000);
    this.showProviders("Listing providers…");
    const result = await runCapture(this.binary(), providersListArgs(), cwd);
    // A listing opened while an earlier read is in flight supersedes it, and one
    // closed while the read was in flight stays closed.
    if (probe !== this.providerProbe) return;
    if (this.dialog?.kind !== "provider") return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not list providers: ${detail}`;
      this.showNotice(failed, "error");
      this.showProviders(failed);
      return;
    }
    this.providers = parseProviders(result.stdout);
    this.showProviders();
  }

  /// Paints the table again — after a read, after a login, or on a keystroke in
  /// its search box. The rows are composed by `core/dialogs.ts`, so the count
  /// beside the title and the empty-list note stay in step with the filter.
  private showProviders(note = ""): void {
    if (note) this.providerNote = note;
    this.showDialog(providerDialog(this.providers, this.providerQuery, this.providerNote, this.languageInfo));
  }

  /// The provider table's search box: the query narrows the rows the CLI has
  /// already answered, so typing filters the list without spawning it again.
  private searchProviders(text: string): void {
    if (this.dialog?.kind !== "provider" || text === this.providerQuery) return;
    this.providerQuery = text;
    this.showProviders();
  }

  /// `/logout`: the providers this machine holds a credential for, read from the
  /// same listing `/connect` draws, and signed out by `oxide logout` — the CLI
  /// call the terminal's own `/logout` makes, so the panel can take back a
  /// connection it made (or one the terminal did).
  async openLogout(): Promise<void> {
    const cwd = this.cwd() ?? os.homedir();
    this.logoutQuery = "";
    this.logoutNote = "";
    const probe = ++this.logoutProbe;
    void vscode.window.setStatusBarMessage("Oxide: listing providers…", 20_000);
    this.showLogout("Listing providers…");
    const result = await runCapture(this.binary(), providersListArgs(), cwd);
    if (probe !== this.logoutProbe) return;
    if (this.dialog?.kind !== "logout") return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not list providers: ${detail}`;
      this.showNotice(failed, "error");
      this.showLogout(failed);
      return;
    }
    this.providers = parseProviders(result.stdout);
    this.showLogout();
  }

  private showLogout(note = ""): void {
    if (note) this.logoutNote = note;
    this.showDialog(logoutDialog(this.providers, this.logoutQuery, this.logoutNote, this.languageInfo));
  }

  private searchLogout(text: string): void {
    if (this.dialog?.kind !== "logout" || text === this.logoutQuery) return;
    this.logoutQuery = text;
    this.showLogout();
  }

  /// A stored provider, taken: its credential is forgotten. A provider the panel
  /// is running on switches to another logged-in one inside the CLI, so the next
  /// turn is not left signing with a provider that has nothing to sign with.
  private async logoutProvider(name: string): Promise<void> {
    const cwd = this.cwd() ?? os.homedir();
    const result = await runCapture(this.binary(), providerLogoutArgs(name), cwd);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("extension.CouldNotSignOutOfValue0Value1", "Could not sign out of {value0}: {value1}", { value0: name, value1: detail }), "error");
      return;
    }
    // What `config.json` selects may have moved, so the footer's chips and the
    // model's window are read again rather than left naming the provider that
    // just went away.
    this.refreshProject(true);
    this.showNotice(logoutNotice(name, result.stdout));
    this.onDidChange.fire();
    this.broadcast(this.stateMessage());
    return this.openLogout();
  }

  /// `/permissions`: the tools this project allows without prompting, listed
  /// from the shared `approvals.json` through `oxide approval`. The rules are
  /// the ones an `Always allow` answer saved, wherever that answer was given.
  async showApprovals(): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) {
      this.showNotice(this.t("ui.openAFolderFirst", "Open a folder first."), "error");
      return;
    }
    const probe = ++this.approvalsProbe;
    this.approvalsNote = "";
    this.showDialog(permissionsDialog(cwd, this.approvals, "Reading saved approvals…", this.languageInfo));
    const result = await runCapture(this.binary(), approvalsArgs(cwd), cwd);
    if (probe !== this.approvalsProbe) return;
    if (this.dialog?.kind !== "permissions") return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.approvals = [];
      this.approvalsNote = this.t("extension.CouldNotReadTheSavedApprovalsValue0", "Could not read the saved approvals: {value0}", { value0: detail });
      this.showDialog(permissionsDialog(cwd, [], this.approvalsNote, this.languageInfo));
      return;
    }
    this.approvals = parseApprovals(result.stdout).tools;
    this.showDialog(permissionsDialog(cwd, this.approvals, this.approvalsNote, this.languageInfo));
  }

  /// The listing's own row: forget every rule this project has, which is the one
  /// thing the panel's copy of the store can do that the terminal's `/permissions
  /// clear` cannot do more locally.
  private async clearApprovals(): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) {
      this.showNotice(this.t("surface.openAFolderBeforeClearingApprovals", "Open a folder before clearing approvals."), "error");
      return;
    }
    const result = await runCapture(this.binary(), approvalsClearArgs(cwd), cwd);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("surface.couldNotClearTheSavedApprovalsValue", "Could not clear the saved approvals: {value}", { value: detail }), "error");
      return;
    }
    this.approvals = [];
    this.showNotice(this.t("surface.forgotEveryToolThisProjectAllowedWithoutPrompting", "Forgot every tool this project allowed without prompting."));
    return this.showApprovals();
  }

  /// A row of the provider table, taken: sign in to the provider it names. A
  /// provider with a stored credential and one that is a server on this machine
  /// are connected as they are — the key is asked for only where one is needed —
  /// and the key itself is typed into VS Code's own password box rather than into
  /// the panel, so a secret never reaches a document (or a transcript) this
  /// extension keeps.
  private async connectProvider(name: string): Promise<void> {
    const provider = this.providers.find((entry) => entry.name === name);
    if (!provider) return;
    const cwd = this.cwd() ?? os.homedir();
    let key = "";
    if (needsKey(provider) && !provider.stored) {
      const answer = await vscode.window.showInputBox({
        title: this.t("extension.OxideConnectValue0", "Oxide: connect {value0}", { value0: provider.label }),
        prompt: provider.keyUrl
          ? this.t("extension.PasteTheApiKeyForValue0IssuedAtValue1", "Paste the API key for {value0} — issued at {value1}", { value0: provider.label, value1: provider.keyUrl })
          : this.t("extension.PasteTheApiKeyForValue0", "Paste the API key for {value0}", { value0: provider.label }),
        placeHolder: this.t("dialog.connect.key", "API key"),
        password: true,
        ignoreFocusOut: true,
      });
      // Dismissed: nothing is connected and the table stays where it was.
      if (answer === undefined) {
        this.showProviders();
        return;
      }
      key = answer.trim();
      if (!key) {
        this.showNotice(this.t("surface.valueNeedsAKey", "{value} needs a key.", { value: provider.label }), "warn");
        this.showProviders();
        return;
      }
    }
    this.closeDialog();
    void vscode.window.setStatusBarMessage(`Oxide: connecting ${provider.label}…`, 20_000);
    const result = await runCapture(
      this.binary(),
      providerLoginArgs(provider.name, Boolean(key)),
      cwd,
      LOGIN_TIMEOUT,
      key ? `${key}\n` : undefined,
    );
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not connect ${provider.label}: ${detail}`;
      this.showNotice(failed, "error");
      // The table is read again rather than painted from what is here: a login
      // that failed may still have changed which provider is stored or in use.
      this.providerNote = failed;
      return this.openProviders();
    }
    const outcome = parseLoginOutcome(result.stdout);
    const label = outcome?.label || provider.label;
    // The provider, its default model and its endpoint are what `config.json`
    // now selects, and the next turn reads that file: the footer's chips are
    // repainted from it so the panel says what the next message will run on.
    // A login also changes which catalog the window is resolved against.
    const notice = this.t("surface.connectedValue", "Connected {value}.", { value: label });
    this.refreshProject(true);
    this.showNotice(notice);
    this.onDidChange.fire();
    this.broadcast(this.stateMessage());
  }

  // ---------- updates ----------

  /// One run of the check: the installed CLI asked which release of this
  /// extension is newest, and what it answered.
  ///
  /// The resolution is the CLI's — `oxide update --check --json --component
  /// extension --current <this version>` reads the `extension-v*` train through
  /// the shared `oxide_core::updates` rules — so the release a caller offers is
  /// the one it would install, with the artifact and checksum that release
  /// published. Every caller reaches the CLI through here: whether a launch
  /// asks on its own or the user runs Check for Updates, the question is built
  /// and the answer read in one place.
  private async readUpdateCheck(): Promise<UpdateRead> {
    // A check is one request to GitHub, and it runs about the extension rather
    // than about the project, so no folder is required; a window with none open
    // still has a CLI to ask.
    const cwd = this.cwd() ?? os.homedir();
    const result = await runCapture(
      this.binary(),
      updateCheckArgs(this.version),
      cwd,
      UPDATE_CHECK_TIMEOUT,
    );
    if (result.error || result.code !== 0) {
      // A CLI older than this panel does not know the flags the check asks
      // with — `--json`, or the `--component`/`--current` that followed it.
      // There is no release to report — the extension's own train is resolved
      // through that binary — but there is still something to do about it:
      // updating the CLI is what makes the check, and with it the extension's
      // own update, reachable from here.
      if (rejectsCheck(result.stderr)) {
        return { k: "legacy", text: result.stderr.trim() || `exit ${result.code}` };
      }
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      return { k: "failed", message: detail };
    }
    const check = parseUpdateCheck(result.stdout, UPDATE_COMPONENT);
    if (!check) {
      return {
        k: "failed",
        message: `The CLI did not answer with a check: ${firstLine(result.stdout) || "no output"}`,
      };
    }
    return { k: "check", check };
  }

  /// The same check asked about the CLI's own train. It is the binary every turn
  /// runs through and the one this panel reads GitHub through, so a release of it
  /// newer than the installation is worth knowing; a check that cannot answer — a
  /// CLI too old for `--component`, a network that is down — leaves the dialog as
  /// it was rather than reporting a failure the reader did not ask about.
  private async readCliCheck(): Promise<UpdateCheck | null> {
    const cwd = this.cwd() ?? os.homedir();
    const result = await runCapture(this.binary(), cliCheckArgs(), cwd, UPDATE_CHECK_TIMEOUT);
    if (result.error || result.code !== 0) return null;
    return parseUpdateCheck(result.stdout, "cli");
  }

  /// Asks the installed CLI which release of this extension is newest, and
  /// paints what it answered.
  ///
  /// `headline` names what a state other than the check is about — the report a
  /// CLI too old to answer it left behind. What the check left on the panel is
  /// returned, so the one caller with something to add (an install that just
  /// ran) can tell its own answer from an answer a newer check has already
  /// replaced.
  async checkForUpdates(headline = ""): Promise<CheckOutcome> {
    const probe = ++this.updateProbe;
    this.showDialog(updateDialog({ k: "checking" }, this.languageInfo));
    const read = await this.readUpdateCheck();
    // A check asked for after this one — the command is a palette entry — owns
    // the dialog now, and its answer is the newer look at the same installation.
    if (probe !== this.updateProbe) return { k: "superseded" };
    this.update = null;
    this.legacyCli = false;
    if (read.k === "legacy") {
      this.legacyCli = true;
      this.showDialog(
        updateDialog({
          k: "legacy",
          text: read.text,
          path: this.binary(),
          // A headline composed from the check has no check to compose here.
          headline: typeof headline === "string" ? headline : "",
        }, this.languageInfo),
      );
      return { k: "legacy" };
    }
    if (read.k === "failed") {
      this.showDialog(updateDialog({ k: "failed", stage: "check", message: read.message }, this.languageInfo));
      return { k: "failed" };
    }
    const check = read.check;
    this.update = check;
    if (check.updateAvailable) {
      // An install this window has already run is the newest word on this
      // installation, and a check cannot see it: the code running here is still
      // the version that started, which is what the check compares. Reporting
      // the release again would offer an install that has happened.
      const installed = this.installedUpdate;
      if (installed && check.latest === installed.latest) {
        this.update = null;
        this.showDialog(updateDialog({ k: "installed", check: installed }, this.languageInfo));
        return { k: "installed", check: installed };
      }
      this.showNotice(
        this.t("extension.OxideValue0IsAvailableInstalledValue1", "Oxide {value0} is available (installed: {value1}).", { value0: check.latest, value1: check.current }),
        "info",
      );
    }
    // Asked for by hand: the CLI's own train is read in the same breath, so the
    // dialog that reports versions reports the one every turn runs through. A
    // check a launch makes by itself does not do this — it is about this
    // extension, and its answer raises a notification rather than a dialog.
    const cli = await this.readCliCheck();
    if (probe !== this.updateProbe) return { k: "superseded" };
    this.showDialog(updateDialog({ k: "ready", check, cli }, this.languageInfo));
    return { k: "release", check };
  }

  /// The install row: this extension's own release, as a `.vsix` downloaded,
  /// checked against the checksum the release published and handed to VS Code.
  /// A check that could not be run, a release with no VSIX on it, and a second
  /// click while one is running all do nothing, so the only way in is a row that
  /// was offered — which includes the one row a CLI too old to answer the check
  /// is offered, since `oxide update` is what replaces that binary.
  private async installUpdate(): Promise<void> {
    const check = this.update;
    if (this.installing) return;
    if (this.legacyCli) return this.installLegacyCli();
    const vsix = check ? updateVsix(check) : null;
    if (!check || !vsix) return;
    await this.runInstall(check, vsix);
  }

  /// Downloads the release's `.vsix`, checks it against the checksum the release
  /// published, hands it to VS Code and remembers it as this window's install.
  /// The return says whether VS Code holds the release now.
  ///
  /// `report` says whether the panel's own dialog follows it: a click is the
  /// user's and reports itself there, while the install a launch runs by itself
  /// must leave whatever dialog the window is showing alone — its report is the
  /// VS Code notification that carries the restart, raised by its caller.
  private async runInstall(
    check: UpdateCheck,
    vsix: UpdateAsset,
    report = true,
  ): Promise<boolean> {
    // The install owns what the panel says about this release from here, and it
    // is the newest word on it: a check started while it ran asked about the code
    // that was running when it started, so its answer is the release already on
    // disk rather than a newer look at the installation.
    const probe = ++this.updateProbe;
    this.installing = true;
    if (report) this.showDialog(updateDialog({ k: "installing", what: `Oxide ${check.latest}` }, this.languageInfo));
    let download: Download | null = null;
    try {
      download = await downloadUpdate(vsix);
      // The file is handed over rather than installed from here: VS Code owns
      // what an extension install means, including refusing a package that is
      // not this extension at all.
      await vscode.commands.executeCommand(
        "workbench.extensions.installExtension",
        vscode.Uri.file(download.file),
      );
    } catch (error) {
      // Nothing is painted for a launch's own install: it has no dialog of its
      // own to fail in, and the notification it would have raised hangs on this
      // `false` instead.
      if (!report) return false;
      if (probe === this.updateProbe) {
        this.showDialog(
          updateDialog({ k: "failed", stage: "install", message: messageOf(error) }, this.languageInfo),
        );
      }
      return false;
    } finally {
      this.installing = false;
      if (download) removeDownload(download);
    }
    // The row that was clicked is spent: the release it named is the one VS Code
    // now holds, so the check behind it describes a window that is on its way
    // out. A check run from here on reads the version this panel still runs —
    // the new one needs the reload — which is why the install reports itself
    // rather than asking again, and why it is the install that keeps the dialog
    // even if a check started while it worked is the newer request: that check
    // asked about the code that was running when it started.
    this.installedUpdate = check;
    this.update = null;
    // Remembered whichever row ran the install: what is on disk is the release
    // now waiting for a reload, and a window that did not install it — this one
    // before its reload, or another one still running the old code — asks nothing
    // and offers nothing while the version it remembers is newer than the one it
    // runs. A click is therefore remembered where a launch's own install is.
    await this.updateMemory.write({
      checkedAt: this.updateMemory.read()?.checkedAt ?? Date.now(),
      installedVersion: check.latest,
    });
    if (report) {
      this.showNotice(this.t("surface.installedOxideValue", "Installed Oxide {value}.", { value: check.latest }));
      this.showDialog(updateDialog({ k: "installed", check }, this.languageInfo));
    }
    return true;
  }

  /// The one row a CLI too old to answer the check is offered: `oxide update`,
  /// which replaces that binary on any version. Without it there is no check at
  /// all, so this is an install of the CLI rather than of the extension, and the
  /// dialog says so.
  private async installLegacyCli(): Promise<void> {
    if (this.installing) return;
    const probe = ++this.updateProbe;
    this.installing = true;
    this.showDialog(updateDialog({ k: "installing", what: "the newest CLI" }, this.languageInfo));
    const cwd = this.cwd() ?? os.homedir();
    const result = await runCapture(this.binary(), updateInstallArgs(), cwd, UPDATE_INSTALL_TIMEOUT);
    this.installing = false;
    if (probe !== this.updateProbe) return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showDialog(updateDialog({ k: "failed", stage: "install", message: detail }, this.languageInfo));
      return;
    }
    this.showNotice(
      // The CLI's own outcome line rather than a claim this side makes: an
      // installation that is already current answers an `oxide update` with
      // `Already up to date`, and the last line it printed is what happened.
      lastLine(result.stdout) || "Ran oxide update.",
    );
    const painted = await this.checkForUpdates("Ran oxide update");
    // The re-check came back with the same older CLI, so the report of the
    // install itself is the answer: what it printed is the only thing that can
    // say whether a release went on, since an installation already current
    // answers `Already up to date` rather than installing anything. A re-check
    // a newer one replaced (or a CLI that now answers the check, because the
    // install replaced it) is already showing the state on disk.
    if (painted.k === "legacy") {
      const report = result.stdout.trim() || lastLine(result.stderr) || "Ran oxide update.";
      this.showDialog(
        updateDialog({
          k: "legacy",
          text: report,
          path: this.binary(),
          headline: "Ran oxide update",
          subtitle:
            "The report above is the CLI's own: an install that landed is the version this panel, the terminal and the desktop app run now, while a machine that was already current answered that there was nothing to install.",
        }, this.languageInfo),
      );
    }
  }

  /// The look a launch takes at this extension's own releases, on its own.
  ///
  /// VS Code updates what it installed from the Marketplace, and a `.vsix`
  /// installed from the release page is not one of those: nothing but this panel
  /// will ever notice its own newer release, so the check runs here rather than
  /// waiting to be asked — the way every other extension in the editor is kept
  /// current. It runs beside the window rather than over it: the panel's own
  /// dialog is nobody's business at launch, so nothing here paints or closes
  /// one, and what the user gets instead is a VS Code notification carrying the
  /// action that finishes the job — the file is fetched when that row is
  /// pressed, as the marketplace would have fetched it, rather than written into
  /// the editor unasked.
  ///
  /// A window that has nothing to do stays silent — a release already current, a
  /// check that failed, a machine with no `oxide` on it, and a CLI too old to
  /// know the check's flags are all reported by Check for Updates… alone, since a
  /// notification about an update this panel cannot install is only noise. The
  /// same bargain the terminal's launch notice makes.
  async checkForUpdatesInBackground(): Promise<void> {
    // `checkForUpdates` in a `settings.json` decides whether a launch looks at
    // all — the project's file winning over the global one, as
    // `oxide_core::update_notice::enabled` resolves it — and the folder may be
    // absent, since a check is about the extension rather than the project.
    const folder = this.folder()?.uri.fsPath ?? null;
    if (!sharedSettingsFor(folder, this.deps).checkForUpdates) return;
    // Nothing is done twice: a check asked for within the interval is still an
    // answer, and a release an install left in VS Code is waiting on the reload
    // that would make it the version running here rather than on a look at the
    // release it already put there.
    const memory = this.updateMemory.read();
    const now = Date.now();
    if (!shouldBackgroundCheck(memory, this.version, now)) return;
    const read = await this.readUpdateCheck();
    // Remembered whatever it was, the failed check included: a window that
    // cannot reach GitHub this morning is not one to ask again on every launch,
    // which is the interval's whole point.
    await this.updateMemory.write({ checkedAt: now, installedVersion: memory?.installedVersion ?? "" });
    if (read.k !== "check") {
      this.output.appendLine(
        read.k === "legacy"
          ? "Oxide: the installed CLI is older than this panel; run Check for Updates… to replace it."
          : `Oxide: the update check did not answer: ${read.message}`,
      );
      return;
    }
    const check = read.check;
    // The CLI answered the check, so what a manual check may have left behind is
    // stale: the row this launch's notification offers is the panel's own
    // install rather than an update of that binary.
    this.legacyCli = false;
    const action = backgroundAction(check);
    if (action.k === "none") return;
    this.output.appendLine(this.t("extension.OxideValue0IsAvailableInstalledValue1", "Oxide {value0} is available (installed: {value1}).", { value0: check.latest, value1: check.current }));
    if (action.k === "install") {
      // The release carries the file this editor installs, so the row that
      // finishes the job is the install itself: a `.vsix` that did not come
      // from the Marketplace is never fetched by VS Code, so this is the only
      // route there is to it.
      const installChoice = this.t("ui.install", "Install {value0}", { value0: check.latest });
      const choice = await vscode.window.showInformationMessage(
        this.t("extension.OxideValue0IsAvailableInstalledValue1", "Oxide {value0} is available (installed: {value1}).", { value0: check.latest, value1: check.current }),
        installChoice,
        this.t("extension.later", "Later"),
      );
      if (choice !== installChoice) return;
      // A second install over the first is refused, the way the dialog's own row
      // refuses one: an install already running is working towards this same
      // release, and two writes into VS Code for one extension is not a race to
      // run.
      if (this.installing) return;
      // The click is the user's and the install reports itself where a
      // notification can be seen: the dialog's own machinery without the
      // dialog, remembered as this window's install so a check reports what
      // happened instead of offering it again, and announced with the restart
      // once VS Code holds the release — a download that did not finish is an
      // output line rather than a notification promising a restart with nothing
      // behind it.
      if (!(await this.runInstall(check, action.vsix, false))) {
        this.output.appendLine(
          `Oxide: installing ${check.latest} did not finish; Check for Updates… offers it by hand.`,
        );
        return;
      }
      this.announceInstalled(check);
      return;
    }
    // No artifact this panel can hand over — no build for this platform, or a
    // CLI that answered without one — so the release is pointed at rather than
    // installed: the file is on the release page, and a row that installed what
    // it does not have would be a click that does nothing.
    const notesChoice = this.t("dialog.update.notes", "Release notes");
    const choice = await vscode.window.showInformationMessage(
      this.t("extension.OxideValue0IsAvailableInstalledValue1", "Oxide {value0} is available (installed: {value1}).", { value0: check.latest, value1: check.current }),
      notesChoice,
      this.t("extension.later", "Later"),
    );
    if (choice === notesChoice) this.openRelease(check.releaseUrl);
  }

  /// The notification a launch's own install raises: the release is in VS Code
  /// and the code running here is the one it replaced, so the one thing left is
  /// the reload — which is offered rather than taken, since it is the user's
  /// window.
  private announceInstalled(check: UpdateCheck): void {
    const restartChoice = this.t("extension.restartWindow", "Restart Window");
    void vscode.window
      .showInformationMessage(
        this.t("extension.OxideValue0WasInstalledRestartTheWindowToRunIt", "Oxide {value0} was installed. Restart the window to run it.", { value0: check.latest }),
        restartChoice,
        this.t("extension.later", "Later"),
      )
      .then((choice) => {
        if (choice === restartChoice) this.reloadWindow();
      });
  }

  /// Restarts the window, which is what puts the extension that was just
  /// installed in charge: VS Code holds the new version, and the code running
  /// here is the one that was there when it was replaced.
  private reloadWindow(): void {
    void vscode.commands.executeCommand("workbench.action.reloadWindow");
  }

  /// The release page, in the user's browser: a webview cannot navigate, and the
  /// URL is the CLI's own, so it is checked rather than trusted blindly.
  private openRelease(url: string): void {
    if (!url) return;
    let parsed: vscode.Uri;
    try {
      parsed = vscode.Uri.parse(url, true);
    } catch {
      return;
    }
    if (parsed.scheme !== "http" && parsed.scheme !== "https") return;
    void vscode.env.openExternal(parsed);
  }

  // ---------- changes ----------

  /// One row of a turn's change card, as VS Code's diff editor needs it: the
  /// file in the project and the revision its left side is read from. `null`
  /// for a card or a row the transcript no longer holds, so a stale click from
  /// the other pane opens nothing.
  changeTarget(id: number, index: number): DiffPlan | null {
    const card = this.transcript.changes(id);
    const row = card?.rows[index];
    return card && row ? diffPlan(card.baseline, row) : null;
  }

  /// The whole card, for the multi-file diff VS Code draws from the turn.
  changeCard(id: number): ChangesItem | null {
    return this.transcript.changes(id);
  }

  /// The Undo under a card: it asks first, since what it takes away is the
  /// turn's own work, and the dialog names what the turn wrote. The restore
  /// itself is the confirmation's row, so nothing is put back by a stray click.
  undoChanges(id: number): void {
    const card = this.transcript.changes(id);
    if (!card || card.undone || !card.undoable) return;
    // A running turn owns the files an undo would move under it — the same
    // reason a thread cannot be deleted mid-turn — so it is refused rather than
    // racing the run's own writes.
    if (this.turn) {
      this.showNotice(this.t("surface.stopTheRunningTurnBeforeUndoingATurn", "Stop the running turn before undoing a turn."), "warn");
      return;
    }
    if (!card.baseline) return;
    this.showDialog(
      undoChangesDialog({
        id,
        detail: [card.title, card.totals].filter(Boolean).join(" · "),
      }, this.languageInfo),
    );
  }

  /// Puts a turn back through the CLI's own restore (`changes undo`), which is
  /// the snapshot the desktop app's Undo and the terminal's `/undo` use, and
  /// reports the card as undone. A refusal — a change made after the turn — is
  /// the CLI's answer rather than a silent no-op, so it is shown.
  private async restoreTurn(id: string): Promise<void> {
    const card = this.transcript.changes(Number(id));
    if (!card || card.undone) return;
    if (this.turn) {
      this.closeDialog();
      this.showNotice(this.t("surface.stopTheRunningTurnBeforeUndoingATurn", "Stop the running turn before undoing a turn."), "warn");
      return;
    }
    const root = card.project || this.folder()?.uri.fsPath;
    const cwd = this.cwd();
    if (!root || !cwd) {
      this.closeDialog();
      this.showNotice(this.t("surface.openAFolderBeforeUndoingATurn", "Open a folder before undoing a turn."), "error");
      return;
    }
    const result = await runCapture(
      this.binary(),
      undoArgs(root, card.baseline, card.after),
      cwd,
    );
    if (result.error || result.code !== 0) {
      const detail = firstLine(result.stderr) || result.error || `exit ${result.code}`;
      this.closeDialog();
      this.showNotice(this.t("surface.couldNotUndoTheTurnValue", "Could not undo the turn: {value}", { value: detail }), "error");
      return;
    }
    this.closeDialog();
    this.settleUndone(Number(id));
  }

  /// Marks one card undone and says so, which is what a click on its Undo does
  /// once the restore has landed: the card stays as the listing of what the turn
  /// did, with the action it already paid spent.
  private settleUndone(id: number): void {
    const messages = this.transcript.markUndone(id);
    if (!messages) return;
    for (const message of messages) this.broadcast(message);
    this.showNotice(this.t("surface.putTheTurnSFilesBack", "Put the turn's files back."));
  }

  /// One file as the run's baseline recorded it, read by the CLI out of the
  /// project's shadow snapshot — the left side of a diff, which is the one side
  /// that is nowhere on disk. `project` is the folder the card's run started in
  /// (the frame names it), so a window that has moved the active editor to
  /// another root since still reads the snapshot the card belongs to. `null`
  /// when there is no project, no baseline, or the read fails, which leaves the
  /// diff editor's side empty rather than failing the open.
  async baselineText(
    file: string,
    baseline: string,
    project?: string | null,
  ): Promise<string | null> {
    const root = project ?? this.folder()?.uri.fsPath;
    if (!root || !file || !baseline) return null;
    const result = await runCapture(this.binary(), changeArgs(file, baseline, root), root);
    if (result.error || result.code !== 0) return null;
    return result.stdout;
  }

  /// A click inside a dialog: the action a row or its trailing button carries.
  async dialogAction(action: string, value: string): Promise<void> {
    switch (action) {
      case WORKTREE_REFRESH:
        return this.showWorktrees();
      case WORKTREE_SELECT:
        return this.selectWorktree(value);
      case WORKTREE_CREATE:
        return this.createWorktree();
      case WORKTREE_REMOVE:
        return this.removeWorktree(value);
      case WORKTREE_BRANCH:
        return this.createWorktreeBranch();
      case WORKTREE_HANDOFF:
        return this.handoffSession();
      case MCP_REFRESH:
        return this.showMcps();
      case MCP_AUTHORIZE:
        return this.authorizeMcp(value);
      case MCP_TOGGLE:
        return this.toggleMcp(value);
      case MCP_TOGGLE_LOCAL:
        return this.toggleMcpLocal(value);
      case MCP_EXPOSURE_SET:
        return this.cycleMcpExposure(value);
      case UPDATE_INSTALL:
        return this.installUpdate();
      case UPDATE_CLI:
        // The same call the row a CLI too old to be checked is offered: this is
        // `oxide update`, which is what replaces the binary either way.
        return this.installLegacyCli();
      case UPDATE_RELOAD:
        return this.reloadWindow();
      case UPDATE_NOTES:
        return this.openRelease(value);
      case OPEN_SESSION:
        return this.openSession(value);
      case SESSION_PIN:
        return this.changeSession(value, "pin");
      case SESSION_ARCHIVE:
        return this.changeSession(value, "archive");
      case PROVIDER_SELECT:
        return this.connectProvider(value);
      case PROVIDER_LOGOUT:
        return this.logoutProvider(value);
      case APPROVALS_CLEAR:
        return this.clearApprovals();
      case CHANGES_UNDO_CONFIRM:
        return this.restoreTurn(value);
      case APPLY_MODEL:
        return this.applyModel(value);
      case APPLY_AGENT:
        return this.applyDialogSetting("agent", value);
      case APPLY_REASONING:
        return this.applyDialogSetting("reasoning", value);
      case APPLY_TRUST:
        return this.applyTrust(value);
      case LANGUAGE_SELECT:
        return this.selectLanguage(value);
      case CLOSE_DIALOG:
        return this.closeDialog();
      default:
        return;
    }
  }

  /// Opens the language listing: the languages the CLI offers, with the one in
  /// use marked. The answer is re-read first, so a switch made in the terminal
  /// or the desktop app since this window opened is what the rows say.
  async showLanguage(): Promise<void> {
    await this.refreshLanguage(false);
    this.showDialog(languageDialog(this.languageInfo));
  }

  /// Switches the language every front-end draws. The CLI writes the shared
  /// `settings.json` key and answers with the catalog, which is what the panel
  /// then paints — the panel keeps no table of its own.
  private async selectLanguage(tag: string): Promise<void> {
    const cwd = this.languageCwd();
    this.languageDirectory = cwd;
    const probe = ++this.languageProbe;
    const result = await runCapture(this.binary(), languageSetArgs(tag), cwd, 20_000);
    if (probe !== this.languageProbe || cwd !== this.languageCwd()) return;
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("surface.couldNotSwitchLanguageValue", "Could not switch language: {value}", { value: detail }), "error");
      return;
    }
    const info = parseLanguageInfo(result.stdout);
    if (info) this.languageInfo = info;
    else await this.refreshLanguage(false);
    this.showDialog(languageDialog(this.languageInfo));
    this.broadcast(this.stateMessage());
  }

  /// The folder a language read or write runs against. The language is the
  /// window's rather than a thread's, so this answers even with no folder
  /// open — the composer works then too, and it is drawn in this language.
  private languageCwd(): string {
    const folder = this.folder()?.uri.fsPath;
    if (!folder) return os.homedir();
    // Resolving a catalog must not switch threads: cwd() can broadcast state
    // during a folder switch, and stateMessage() resolves the language itself.
    if (this.activeFolder === folder || this.turn) {
      return this.worktree ?? this.activeFolder ?? folder;
    }
    return folder;
  }

  /// Reads the language the panel draws and the strings to draw it with. A CLI
  /// too old to know `oxide language` leaves the English the shell was written
  /// in, which is what `null` paints.
  private async refreshLanguage(report: boolean): Promise<void> {
    const probe = ++this.languageProbe;
    const cwd = this.languageCwd();
    this.languageDirectory = cwd;
    try {
      const result = await runCapture(this.binary(), languageArgs(), cwd, 10_000);
      if (result.error || result.code !== 0) return;
      const info = parseLanguageInfo(result.stdout);
      if (!info || probe !== this.languageProbe || cwd !== this.languageCwd()) return;
      this.languageInfo = info;
      if (report) this.broadcast(this.stateMessage());
      this.onDidChange.fire();
    } catch {
      // The English the shell was authored in stands.
    }
  }

  /// A reading of the catalog for a caller that draws a line of its own — the
  /// header's title, a notice — so one word of the interface is asked for by
  /// its key rather than written into this file twice.
  t(key: string, fallback: string, vars?: Record<string, unknown>): string {
    return translate(this.languageInfo, key, fallback, vars);
  }

  /// Turns one server off (or back on) in the file that defines it, then paints
  /// the list again. A server that cannot be reached is still worth turning
  /// over: an unanswered probe may be exactly why the list was opened.
  private async toggleMcp(name: string): Promise<void> {
    const cwd = this.cwd();
    const server = this.servers.find((entry) => entry.name === name);
    if (!cwd || !server) return;
    const enabling = !server.enabled;
    const result = await runCapture(this.binary(), mcpToggleArgs(server, enabling), cwd);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not ${enabling ? "enable" : "disable"} ${server.name}: ${detail}`;
      this.showNotice(failed, "error");
      this.showDialog(mcpDialog(this.servers, failed, this.languageInfo));
      return;
    }
    this.showNotice(
      `${server.name} ${enabling ? "enabled" : "disabled"} in its ${server.source} config.`,
    );
    await this.showMcps();
  }

  /// Sets how a server's tools reach the model, moving to the next of the three
  /// modes, then paints the list again from the CLI's own answer.
  private async cycleMcpExposure(name: string): Promise<void> {
    const cwd = this.cwd();
    const server = this.servers.find((entry) => entry.name === name);
    if (!cwd || !server) return;
    const exposure = nextMcpExposure(server.exposure);
    const result = await runCapture(this.binary(), mcpExposureArgs(server, exposure), cwd);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not change the exposure of ${server.name}: ${detail}`;
      this.showNotice(failed, "error");
      this.showDialog(mcpDialog(this.servers, failed, this.languageInfo));
      return;
    }
    this.showNotice(`${server.name} is now ${mcpExposureLabel(exposure, this.languageInfo)}.`);
    await this.showMcps();
  }

  /// Turns one server over for this project alone, through an override in the
  /// project's own config, then paints the list again. The shared entry and
  /// every other project keep their configuration.
  private async toggleMcpLocal(name: string): Promise<void> {
    const cwd = this.cwd();
    const server = this.servers.find((entry) => entry.name === name);
    if (!cwd || !server) return;
    const enabling = !server.enabled;
    const result = await runCapture(this.binary(), mcpLocalToggleArgs(server, enabling), cwd);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not change ${server.name} for this project: ${detail}`;
      this.showNotice(failed, "error");
      this.showDialog(mcpDialog(this.servers, failed, this.languageInfo));
      return;
    }
    this.showNotice(`${server.name} ${enabling ? "enabled" : "disabled"} in this project.`);
    await this.showMcps();
  }

  /// Opens the authorization page in the machine's browser through the same
  /// CLI flow the terminal runs, then reads the server list again when the
  /// loopback callback has stored the token.
  private async authorizeMcp(name: string): Promise<void> {
    const cwd = this.cwd();
    const server = this.servers.find((entry) => entry.name === name);
    if (!cwd || !server) return;
    this.showDialog(mcpDialog(this.servers, "Waiting for authorization in the browser…", this.languageInfo));
    void vscode.window.setStatusBarMessage("Oxide: waiting for MCP authorization…", 5 * 60_000);
    const result = await runCapture(this.binary(), mcpAuthArgs(server), cwd, 6 * 60_000);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      const failed = `Could not authorize ${server.name}: ${detail}`;
      this.showNotice(failed, "error");
      this.showDialog(mcpDialog(this.servers, failed, this.languageInfo));
      return;
    }
    this.showNotice(`${server.name} authorized in the browser.`);
    await this.showMcps();
  }

  // ---------- settings commands ----------

  /// A click on a footer chip, or the command that names the same action. Both
  /// entry points share one implementation, so a chip and its command cannot
  /// drift apart.
  async control(id: string): Promise<void> {
    switch (id) {
      case "model":
        return this.setModel();
      case "reasoning":
        return this.setReasoning();
      case "agent":
        return this.setAgent();
      case "access":
        return this.setProjectTrust();
      case "permissions":
        return this.showApprovals();
      case "worktree":
        return this.showWorktrees();
      case "language":
        return this.showLanguage();
      case "shortcuts":
        this.showDialog({
          kind: "shortcuts", pin: "footer", title: this.t("dialog.help.title", "Keyboard shortcuts"),
          subtitle: this.t("extension.composer", "Composer"), note: this.t("extension.shortcutsNote", "Enter behavior: oxide.sendKey · Shift+Enter: newline · Cmd/Ctrl+Enter: alternate Queue/Steer mode · Cmd/Ctrl+Shift+Enter: the same alternate in modifier-send modes · Escape: close a dialog or stop"),
          rows: [], count: 0, search: false, query: "", refreshLabel: "", refreshAction: "",
        });
        return;
      case "openRun":
        // The strip's own control: the thread a turn is writing into — or the
        // one a finished turn left parked — brought back to the panel with the
        // reply, the tool cards and the change card it holds.
        this.openRun();
        return;
      default:
        return;
    }
  }

  /// A built-in command the panel answers itself: `/model` and `/trust` are the
  /// footer's chips, `/mcp`, `/session`, `/new`, `/permissions` and `/logout`
  /// are the panel's own dialogs and pickers, and `/help` and `/usage` are what
  /// it can say about itself. Anything the panel has no action for (the desktop
  /// app's own `/theme`, the terminal's `/spend`) is refused in `send` rather
  /// than sent on.
  private async runPanelCommand(action: PanelAction): Promise<void> {
    switch (action) {
      case "help":
        this.showNotice(this.t("extension.panelHelp", PANEL_HELP));
        return;
      case "mcp":
        return this.showMcps();
      case "provider":
        return this.openProviders();
      case "logout":
        return this.openLogout();
      case "permissions":
        return this.showApprovals();
      case "session":
        // Opens rather than toggles: the header's button is the control that
        // swaps, and a command that names the history should not answer by
        // taking it away.
        return this.openSessions();
      case "new":
        return this.newSession();
      case "attach":
        return this.pickFiles();
      case "language":
        return this.showLanguage();
      case "usage": {
        const usage = this.footer().usage;
        this.showNotice(usage || this.t("surface.noUsageReportedYetTheFooterFillsInPerTurn", "No usage reported yet — the footer fills in per turn."));
        return;
      }
      case "model":
      case "reasoning":
      case "agent":
        return this.control(action);
      case "trust":
        return this.control("access");
    }
  }

  /// The model picker lives in the panel. Its search box also accepts a custom
  /// model id, so no part of the flow escapes into VS Code's command palette.
  async setModel(): Promise<void> {
    this.refreshProject();
    this.modelQuery = "";
    this.modelCatalog = modelsForProvider(this.project, this.project?.provider ?? "");
    const cwd = this.cwd();
    if (!cwd) {
      this.modelNote = "Open a folder to load the provider's model catalog.";
      this.showModelDialog();
      return;
    }
    const probe = ++this.modelProbe;
    this.modelNote = "Loading the full model catalog…";
    this.showModelDialog();
    const result = await runCapture(this.binary(), modelsListArgs(), cwd, 30_000);
    if (probe !== this.modelProbe) return;
    const catalog = result.code === 0 && !result.error ? parseModelCatalog(result.stdout) : null;
    if (catalog) {
      const unavailable = new Set(catalog.errors.map((entry) => entry.provider));
      this.modelCatalog = mergeModels(
        catalog.models,
        this.modelCatalog.filter((entry) => unavailable.has(entry.provider)),
      );
      // One provider whose catalog could not be listed is said, since the rows
      // for it are the ones missing rather than the whole listing having failed.
      const failed = catalog.errors.map((entry) => `${entry.provider}: ${firstLine(entry.error)}`);
      this.modelNote = failed.length
        ? `Could not list ${failed.join("; ")}`
        : this.modelCatalog.length
          ? ""
          : "No provider returned models; enter a model ID below.";
    } else {
      const detail = result.error || firstLine(result.stderr) || "the CLI returned no catalog";
      this.modelNote = `Could not load the full catalog: ${detail}. Remembered models are still available.`;
    }
    if (this.dialog?.kind === "model") this.showModelDialog();
  }

  private showModelDialog(): void {
    const current = this.project?.model ?? "";
    const configured = this.project?.model ?? "";
    const provider = this.project?.provider ?? "";
    this.showDialog(
      modelDialog(configured, provider, current, this.modelCatalog, this.modelQuery, this.modelNote, this.languageInfo),
    );
  }

  /// Picks the agent inside the panel from the same set `--agent` resolves.
  async setAgent(): Promise<void> {
    this.refreshProject();
    this.showAgentDialog("");
  }

  private showAgentDialog(query: string): void {
    const current = this.setting<string>("agent", "").trim();
    const agents = this.project?.agents ?? [];
    this.showDialog(agentDialog(agents, current, query, this.languageInfo));
  }

  async setReasoning(): Promise<void> {
    if (!this.reasoningLevels.length) await this.refreshReasoning(true);
    const choices = reasoningChoices({ reasoningLevels: this.reasoningLevels, supportsReasoning: this.supportsReasoning });
    if (choices.length <= 1) return;
    this.showDialog(
      reasoningDialog(
        this.currentReasoning(),
        choices, this.languageInfo
      ),
    );
  }

  private promptProjectTrust(): void {
    const folder = this.folder()?.uri.fsPath;
    if (this.dialog?.kind === "trust" && folder !== this.trustDialogFolder) this.closeDialog();
    if (!folder || !this.project || this.dialog || this.trustPrompted.has(folder)) return;
    if (!needsTrustPrompt({
      setting: this.trust(),
      saved: this.project.savedTrust,
      defaultTrust: this.project.defaultTrust,
    })) return;
    this.trustPrompted.add(folder);
    this.trustDialogFolder = folder;
    this.showDialog(trustDialog({ setting: this.trust(), saved: this.project.savedTrust }, this.languageInfo));
  }

  /// The folder's own access as the panel last read it, for the trust dialog's
  /// marker and the footer's chip.
  async setProjectTrust(): Promise<void> {
    this.refreshProject();
    this.trustDialogFolder = this.folder()?.uri.fsPath ?? null;
    this.showDialog(
      trustDialog({ setting: this.trust(), saved: this.project?.savedTrust }, this.languageInfo),
    );
  }

  /// Search belongs to whichever in-panel listing is open. For model and agent
  /// it both filters known rows and offers the typed value as a custom choice.
  searchDialog(text: string): void {
    switch (this.dialog?.kind) {
      case "sessions":
        return this.searchSessions(text);
      case "provider":
        return this.searchProviders(text);
      case "logout":
        return this.searchLogout(text);
      case "model":
        this.modelQuery = text;
        return this.showModelDialog();
      case "agent":
        return this.showAgentDialog(text);
    }
  }

  private async applyDialogSetting(key: string, value: string): Promise<void> {
    this.closeDialog();
    await this.updateSetting(key, value.trim());
  }

  /// Persist provider-qualified picks through the same selection command as the CLI.
  private async applyModel(choice: string): Promise<void> {
    // The row's value is the provider-qualified choice, so the pick resolves to
    // the provider it was listed under even where two of them serve the same id.
    // A model typed into the search box belongs to no provider in the listing and
    // uses the provider in use.
    const selected = parseModelChoice(this.modelCatalog, choice);
    const picked = selected?.model ?? choice.trim();
    const provider = selected?.provider ?? "";
    if (!picked) return;
    this.closeDialog();
    const cwd = this.cwd();
    if (!cwd) {
      this.showNotice(this.t("surface.openAFolderBeforeSwitchingProviders", "Open a folder before switching providers."), "error");
      return;
    }
    const result = await runCapture(
      this.binary(),
      ["select", "--model", picked, ...(provider ? ["--provider", provider] : [])],
      cwd,
      30_000,
    );
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("surface.couldNotSelectModelValue", "Could not select model: {value}", { value: detail }), "error");
      return;
    }
    const notice = this.t("surface.modelSetToValue", "Model set to {value}.", { value: picked });
    this.refreshProject(true);
    this.showNotice(notice);
    this.onDidChange.fire();
    this.broadcast(this.stateMessage());
  }

  /// The trust dialog's answer. `default` is the panel following whatever the
  /// store says; the other two are a decision, which is written to the shared
  /// `trust.json` — the file the terminal's `/trust` and the desktop app read —
  /// so one front-end's answer is not a second opinion. The panel's own override
  /// is left unset either way, since a saved decision is the one every reader
  /// shares and a forced setting is exactly what let the two disagree.
  private async applyTrust(value: string): Promise<void> {
    const decision = value.trim();
    if (decision !== "trusted" && decision !== "untrusted") {
      return this.applyDialogSetting("projectTrust", "default");
    }
    const folder = this.folder()?.uri.fsPath;
    if (!folder) {
      this.closeDialog();
      this.showNotice(this.t("surface.openAFolderBeforeDecidingItsAccess", "Open a folder before deciding its access."), "error");
      return;
    }
    this.closeDialog();
    const result = await runCapture(this.binary(), trustSetArgs(decision, folder), folder);
    if (result.error || result.code !== 0) {
      const detail = result.error || firstLine(result.stderr) || `exit ${result.code}`;
      this.showNotice(this.t("surface.couldNotSaveTheTrustDecisionValue", "Could not save the trust decision: {value}", { value: detail }), "error");
      return;
    }
    await this.updateSetting("projectTrust", "default");
    this.refreshProject();
    this.showNotice(
      decision === "trusted"
        ? "This folder is trusted: its .oxide agents, commands, skills and plugins load everywhere."
        : "This folder is declined: its own resources stay unloaded everywhere.",
    );
  }

  // ---------- notices ----------

  /// A line in the transcript. Used instead of a toast for anything the user
  /// should be able to read back later.
  notice(text: string, tone: "info" | "warn" | "error" = "info"): void {
    this.broadcastItem(this.transcript.notice(text, tone));
  }

  private showNotice(text: string, tone: "info" | "warn" | "error" = "info"): void {
    this.notice(text, tone);
    this.onDidChange.fire();
  }

  private broadcastStatus(): void {
    const status = this.transcript.statusMessage(
      this.queuedMessages(),
      this.followUpBehavior(),
      this.footer(),
    ) as Extract<ViewMessage, { k: "status" }>;
    this.broadcast({
      ...status,
      sendKey: this.sendKey(),
      title: this.threadTitle(),
      run: this.runThread(),
    });
  }

  /// The running turn's own thread, when it is not the one on screen: the
  /// reader opened another thread while it ran, or a finished turn's thread is
  /// still parked behind the strip. `null` while the panel's own transcript is
  /// the run's, which is the state a run starts in — so the strip is nothing but
  /// the answer to "is the thing writing this window somewhere else?".
  private runThread(): RunThread | null {
    const run = this.runTranscript;
    if (!run || run === this.transcript) return null;
    return { sessionId: run.sessionId, title: this.runLabel(), running: this.turn !== null };
  }

  /// Whether the run's own thread is the one being read. Everything the turn
  /// streams is applied to the run's transcript either way; this only decides
  /// whether the panel paints it as it arrives.
  private viewingRun(): boolean {
    return this.runTranscript === null || this.runTranscript === this.transcript;
  }

  /// Parks the thread the panel is showing, so the reader can open another one
  /// without the running turn's output following them there. Only a run whose
  /// own thread is on screen has anything to park — a reader already away from it
  /// keeps the title that names it — and the title is taken now, while the header
  /// still shows it. It is the same moment the desktop app's park takes its own.
  private parkRun(): void {
    if (!this.runTranscript || this.runTranscript !== this.transcript) return;
    this.runTitle = this.threadTitle();
    this.runWorktree = this.worktree;
  }

  /// The thread the strip names and its `Open` opens: the run's while one is in
  /// flight, the parked one once it is over. `null` when the panel's own thread
  /// is the run's.
  private parkedRun(): Transcript | null {
    const run = this.runTranscript;
    return run && run !== this.transcript ? run : null;
  }

  /// What a left-behind run's thread is called in the strip and in the notice
  /// that refuses a message typed in another thread: the title the header showed
  /// when the reader left it, else the thread's own summarized title, else
  /// whatever it is at worst — a thread the CLI has not named yet. It is the
  /// desktop app's own `runThreadLabel`, said the same way, so the two front-ends
  /// name the same conversation identically.
  private runLabel(): string {
    return this.runTitle || this.runTranscript?.title() || this.t("ui.anotherThread", "another thread");
  }

  get running(): boolean {
    return this.turn !== null;
  }
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((line) => `  | ${line}`)
    .join("\n");
}

/// A context block capped at `MAX_CONTEXT_LINES`, so a huge file cannot fill the
/// prompt on its own. The flag lets the caller say it was cut.
function trimLines(block: ContextBlock): { block: ContextBlock; cut: boolean } {
  const lines = block.text.split("\n");
  if (lines.length <= MAX_CONTEXT_LINES) return { block, cut: false };
  return {
    block: {
      ...block,
      endLine: undefined,
      text: `${lines.slice(0, MAX_CONTEXT_LINES).join("\n")}\n… (truncated)`,
    },
    cut: true,
  };
}

function firstLine(text: string): string {
  const line = text.split("\n").find((entry) => entry.trim());
  return line ? line.trim() : "";
}

/// What a logout is reported as: the provider it forgot, and the one the CLI
/// switched to when the provider in use was the one signed out. The CLI's own
/// answer is what says which, so a provider that had no stored credential is
/// reported as that rather than as a successful sign-out.
function logoutNotice(name: string, stdout: string): string {
  const outcome = parseLogoutOutcome(stdout);
  const label = outcome?.label || name;
  if (outcome && !outcome.removed) return `No stored credential for ${label}.`;
  return outcome?.switchedTo
    ? `Signed out of ${label} — now using ${outcome.switchedTo}.`
    : `Signed out of ${label}.`;
}

/// The CLI's report ends with its outcome (`Already up to date; rerun with
/// --force…`, `Installed v0.34.0.`), which is the line worth repeating.
function lastLine(text: string): string {
  const lines = text.split("\n").filter((entry) => entry.trim());
  return lines.length ? lines[lines.length - 1].trim() : "";
}

/// What a thrown failure says, for a dialog that reports one: the download and
/// the install both fail with an `Error` carrying what went wrong, and anything
/// else is reported as it is rather than swallowed.
function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  const text = String(error).trim();
  return text || "The install failed.";
}

function mergeModels(primary: readonly ModelChoice[], fallback: readonly ModelChoice[]): ModelChoice[] {
  const seen = new Set<string>();
  return [...primary, ...fallback].filter((entry) => {
    const key = `${entry.provider.toLowerCase()}\0${entry.model}`;
    if (!entry.model || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function statStamp(file: string): FileStamp | null {
  try {
    const info = fs.statSync(file);
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  }
}

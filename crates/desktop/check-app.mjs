// Checks the desktop front-end without a window: `ui/app.js` is loaded against
// a stubbed DOM and the bridge the window is reached through, then driven the
// way the composer drives it.
//
//   node crates/desktop/check-app.mjs
//
// It covers what `cargo test` cannot reach — the `/mcp` dialog (its listing,
// the toggle, and the no-project and failure paths), the Add-project dialog's
// call into the core, the attachment chips (an image's thumbnail and the
// full-size preview it opens), the question dialog (its title, what a blank
// form sends, and the two ways a request goes away — the run ending, and the CLI
// giving up on it), the reasoning picker (its rows, the level a row applies, and
// the Escape and Close that put it away), the right-hand Monaco editor (project
// file search, dirty/save state, external-change refusal and dock switching),
// and the `/` menu's dispatch of every built-in the shared catalog offers —
// since a Rust test never runs the app's own
// JavaScript. Every command it performs goes through the one command the app
// answers on its bridge, so a check in this file that reaches a command by name is
// reaching the same entry point the window does. The
// catalog is read from the built CLI (`target/debug/oxide command --json`)
// when that binary is present, so a client command the palette offers but the
// app cannot answer is caught here rather than in the window.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = fileURLToPath(new URL("ui/", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const cli = [`${root}target/debug/oxide`, `${root}target/debug/oxide.exe`].find((path) =>
  existsSync(path),
);

const failures = [];
const check = (name, condition, detail = "") => {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  failures.push(name);
};

// The catalog the app's `/` menu draws, read from the CLI itself: without it the
// fallback for a command the app cannot perform has nothing to look up. The
// project's own commands, prompt templates and skills load only while it is
// trusted, and a machine that has never answered the trust prompt (a fresh CI
// runner) would list the built-ins alone — the skill checks below would then
// fail for a reason that has nothing to do with the app. The decision is handed
// to the child in a settings file of its own, so the machine's real one stays
// as it was.
let catalog = [];
let catalogSkipped = !cli;
if (cli) {
  const scratch = mkdtempSync(join(tmpdir(), "oxide-check-"));
  const settings = join(scratch, "settings.json");
  writeFileSync(settings, JSON.stringify({ defaultProjectTrust: "always" }));
  try {
    catalog = JSON.parse(
      execFileSync(cli, ["command", "--json"], {
        cwd: root,
        env: { ...process.env, OXIDE_SETTINGS_FILE: settings },
        encoding: "utf8",
      }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

// ---------- the stubbed page ----------

class StubElement {
  constructor(tag = "div", id = "") {
    this.tagName = tag.toUpperCase();
    this.id = id;
    this.isContentEditable = id === "prompt";
    this.children = [];
    this.style = {
      setProperty(name, value) { this[name] = value; },
      getPropertyValue(name) { return this[name] || ""; },
      removeProperty(name) { delete this[name]; },
    };
    this.dataset = {};
    this.hidden = true;
    this.value = "";
    this.textContent = "";
    this.className = "";
    // Classes are kept on `className`, so a state the app toggles (a collapsed
    // listing, the active row of a review) is what the checks read back.
    const classes = () => String(this.className).split(/\s+/).filter(Boolean);
    this.classList = {
      add: (token) => {
        if (!classes().includes(token)) this.className = `${this.className} ${token}`.trim();
      },
      remove: (token) => {
        this.className = classes().filter((name) => name !== token).join(" ");
      },
      toggle: (token, force) => {
        const on = force === undefined ? !classes().includes(token) : Boolean(force);
        if (on) this.classList.add(token);
        else this.classList.remove(token);
        return on;
      },
      contains: (token) => classes().includes(token),
    };
    this.disabled = false;
    this.checked = false;
    this.offsetParent = {};
    this.scrollHeight = 10;
    this.clientHeight = 10;
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.listeners = {};
    this._innerHTML = "";
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(value) {
    this._innerHTML = String(value);
    this.children = [];
  }

  getBoundingClientRect() {
    return { left: 0, top: 0, right: 300, width: 300, height: 40, bottom: 40 };
  }

  append(...nodes) {
    for (const node of nodes) this.appendChild(node);
  }

  select() {}

  get lastElementChild() {
    return this.children.at(-1) ?? null;
  }

  get nextElementSibling() {
    const siblings = this.parentNode?.children;
    return siblings?.[siblings.indexOf(this) + 1] ?? null;
  }

  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }

  appendChild(node) {
    if (node.parentNode) node.remove();
    this.children.push(node);
    node.parentNode = this;
    // Browsers expose the form control wrapped by a label through `.control`.
    // Keep that relationship so activation checks can follow the label exactly
    // as the desktop webview does.
    if (this.tagName === "LABEL" && ["INPUT", "BUTTON", "SELECT", "TEXTAREA"].includes(node.tagName)) {
      this.control = node;
    }
    return node;
  }

  // A change row puts its diff directly beneath itself, and takes it out again.
  after(node) {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    parent.children.splice(index + 1, 0, node);
    node.parentNode = parent;
  }

  // Listeners are kept so a check can drive the events the app listens for
  // itself — the document's own click, a row's `mousedown` — which a control's
  // own handler cannot stand in for.
  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler);
  }
  removeEventListener(type, handler) {
    const list = this.listeners[type];
    if (list) this.listeners[type] = list.filter((each) => each !== handler);
  }
  fire(type, event) {
    for (const handler of this.listeners[type] || []) handler(event);
  }
  dispatchEvent(event) {
    this.fire(event.type, event);
    return !event.defaultPrevented;
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  setAttribute(name, value) {
    if (name === "aria-expanded") this.expansionWrites = (this.expansionWrites || 0) + 1;
    (this.attributes ||= {})[name] = String(value);
    if (name === "type") this.type = String(value);
    if (name === "contenteditable") this.isContentEditable = String(value) !== "false";
  }
  removeAttribute(name) {
    if (this.attributes) delete this.attributes[name];
    if (name === "contenteditable" && this.id !== "prompt") this.isContentEditable = false;
  }
  getAttribute(name) {
    return (this.attributes || {})[name] ?? null;
  }
  focus() {
    this.focused = true;
    document.activeElement = this;
  }
  // A box that is blurred is the box the caret was in giving it up, which the
  // page does itself when a press lands on a control somewhere else.
  blur() {
    if (document.activeElement !== this) return;
    this.focused = false;
    document.activeElement = null;
  }
  click() {
    this.onclick?.(press({ target: this, detail: 0 }));
  }
  scrollTo() {}
  // The message box is the one element whose caret the app reads and moves, so
  // the stub keeps one the way a text field does.
  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  /// The subset of CSS selectors `app.js` asks for: a class, a
  /// `[data-<key>="value"]` attribute and a `:checked` state, in any order.
  matchesSelector(selector) {
    let rest = String(selector);
    const checked = rest.endsWith(":checked");
    if (checked) {
      if (!this.checked) return false;
      rest = rest.slice(0, -":checked".length);
    }
    const attribute = rest.match(/\[data-([a-z-]+)="([^"]*)"\]/);
    if (attribute) {
      const key = attribute[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      if (String(this.dataset[key]) !== attribute[2]) return false;
      rest = rest.replace(attribute[0], "");
    }
    const classes = String(this.className).split(/\s+/).filter(Boolean);
    for (const token of rest.match(/\.[A-Za-z0-9_-]+/g) || []) {
      if (!classes.includes(token.slice(1))) return false;
    }
    // A `[name]` reads as "this attribute is set", and a leading tag name as the
    // tag itself, which is what `closest("a[href]")` asks for.
    const present = rest.match(/\[([a-zA-Z-]+)\]/);
    if (present) {
      if (this.getAttribute(present[1]) == null) return false;
      rest = rest.replace(present[0], "");
    }
    const tag = rest.match(/^[a-z]+/);
    if (tag && this.tagName !== tag[0].toUpperCase()) return false;
    return true;
  }

  matches(selector) {
    return String(selector)
      .split(",")
      .some((part) => this.matchesSelector(part.trim()));
  }

  descendants() {
    const found = [];
    for (const child of this.children) found.push(child, ...child.descendants());
    return found;
  }

  querySelector(selector) {
    return this.descendants().find((node) => node.matchesSelector(selector)) || null;
  }
  querySelectorAll(selector) {
    return this.descendants().filter((node) => node.matchesSelector(selector));
  }
  closest(selector) {
    for (let node = this; node; node = node.parentNode) {
      if (node.matches(selector)) return node;
    }
    return null;
  }

  remove() {
    const parent = this.parentNode;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index >= 0) parent.children.splice(index, 1);
    this.parentNode = null;
  }

  // Whether a node sits inside this one, which is what tells a press that left a
  // listing from a press inside it.
  contains(node) {
    for (let each = node; each; each = each.parentNode) {
      if (each === this) return true;
    }
    return false;
  }

  /// The element's own text and markup, then its children, one line each, so a
  /// failure names what was painted.
  outline() {
    const own = [this.className, this.textContent].filter(Boolean).join(": ");
    const lines = [];
    if (this._innerHTML) lines.push(this._innerHTML.replace(/\s+/g, " ").trim());
    if (own) lines.push(`<${this.tagName.toLowerCase()}> ${own}`);
    for (const child of this.children) lines.push(...child.outline().split("\n"));
    return lines.join("\n");
  }
}

// The element kind the page's own markup gives these ids: the page reads a tag
// when it decides what a press is for — a button, a link or a row — so a stub
// standing in for an element `index.html` defines has to be the element the page
// makes it. Everything else the app asks for is a stub of its own.
const pageIds = [...readFileSync(`${here}index.html`, "utf8").matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
check("every page control has a unique id", new Set(pageIds).size === pageIds.length,
  pageIds.filter((id, index) => pageIds.indexOf(id) !== index).join(", "));
const pageTags = new Map();
for (const [, tag, id] of readFileSync(`${here}index.html`, "utf8").matchAll(
  /<(input|textarea|select|button)\b[^>]*\bid="([^"]+)"/g,
)) {
  pageTags.set(id, tag);
}
const elements = new Map();
const elementFor = (id) => {
  if (!elements.has(id)) elements.set(id, new StubElement(pageTags.get(id) || "div", id));
  return elements.get(id);
};
/// A click as the browser delivers it to the control it landed on, which a
/// check hands to that control's own handler.
const press = (over = {}) => ({
  button: 0,
  pointerId: 1,
  clientX: 10,
  clientY: 10,
  // A control inside another one stops the click there, as the browser would
  // have delivered it to the inner one alone.
  stopPropagation() {},
  stopImmediatePropagation() {
    this.stopped = true;
  },
  // A check that cares whether the page refused a default action reads this
  // back: a row of the `@` list refuses the press so the caret stays put.
  preventDefault() {
    this.refused = true;
  },
  ...over,
});
const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---------- the fixture the bridge answers with ----------

const servers = [
  {
    name: "filesystem",
    transport: "stdio",
    detail: "npx -y @modelcontextprotocol/server-filesystem /tmp",
    source: "global",
    scope: "global",
    enabled: true,
    exposure: "deferred",
    description: "Read and write files under a directory",
    tools: 11,
    state: "connected",
    status: "Connected",
  },
  {
    name: "context7",
    transport: "http",
    detail: "https://mcp.context7.com/mcp/oauth (oauth)",
    source: "global",
    scope: "global",
    enabled: true,
    exposure: "direct",
    description: "Up-to-date library documentation",
    tools: 2,
    state: "needs-auth",
    status: "Needs Auth",
  },
  {
    name: "docs",
    transport: "stdio",
    detail: "npx docs-server",
    source: "project",
    scope: "project",
    enabled: false,
    exposure: "hidden",
    description: null,
    tools: 0,
    state: "disabled",
    status: "Disabled",
  },
];

let sessionReadGate = null;
const archivedThreads = new Map();
const calls = [];
// The window's own preferences, as `read_prefs`/`write_prefs` answer with them,
// and the scale the page asked the window to draw at.
let storedPrefs = {
  send_key: "enter",
  follow_up: "steer",
  font_scale: 1,
  terminal_font: "Oxide Terminal",
  terminal_font_size: 12.5,
  sidebar_visible: true,
  shortcuts: {},
};
let prefsError = null;
const zoomCalls = [];
// What the window asked of the shell: the terminal is a process, so the command
// side of it is recorded here the way the page called it.
const terminalOpened = [];
const terminalWrites = [];
let nextTerminalId = 7;
const terminalResizes = [];
const terminalClosed = [];
const shaped = [];
// The forge's answers, as the pane reads them.
let pullsList = [];
let pullsDetail = {};
let pullsError = null;
let reviewPullGate = null;
const pullAsked = [];
// The memories the agent wrote, as the settings section lists them.
let memoryRows = [];
let memoriesError = null;
const forgotten = [];
// The suggestion the model would give, and what the window asked about.
let predictAnswer = "Run the tests again";
let predictError = null;
const predictedFor = [];
const forked = [];
// What the window asked the system to say or do.
const notified = [];
// What a file the conversation produced reads as.
let fileAnswer = { path: "notes.md", kind: "markdown", text: "# Title\n\nBody", data_url: "", truncated: false };
let fileError = null;
let editorAnswer = { path: "src/main.rs", text: "fn main() {}\n", digest: "digest-one" };
let editorError = null;
let editorSaveError = null;
let editorFilesAnswer = ["src/main.rs", "src/lib.rs", "README.md"];
const editorSaves = [];
const badges = [];
const awakeCalls = [];
let repositoryStates = [];
// What `search_sessions` and `archived_sessions` answer with, and the phrases the
// window asked about.
let searchAnswer = [];
let searchError = null;
let searchGate = null;
const searchedFor = [];
let archivedAnswer = null;
let archivedError = null;
let selectedTheme = "dark";
let pluginsError = null;
const pluginsFixture = {
  installed: [
    { name: "helper", description: "Useful commands", enabled: true, version: "1.0" },
    { name: "builtin-helper", description: "Bundled with the app", enabled: true, version: "0.1.0", managed: true },
  ],
  marketplaces: [{ name: "team", source: "/tmp/team", error: null, plugins: [
    { name: "helper", description: "Useful commands", installed: true, enabled: true },
    { name: "search-tools", description: "Search tools", installed: false, enabled: false },
  ] }],
};
let mcpsError = null;
let createError = null;

// What `check_updates` answers with: the desktop app's own release train, the
// way `oxide_core::updates` resolves it — a `desktop-v*` tag, and the artifact
// this machine would replace this copy with.
let updateAnswer = {
  component: "desktop",
  current: "0.33.0",
  latest: "0.34.0",
  tag: "desktop-v0.34.0",
  pinned: false,
  updateAvailable: true,
  installation: "app bundle",
  installable: true,
  path: "/Applications/Oxide.app",
  advice: null,
  releaseUrl: "https://github.com/jaysonwu991/oxide/releases/tag/desktop-v0.34.0",
  asset: {
    name: "Oxide-macos-arm64.dmg",
    url: "https://github.com/jaysonwu991/oxide/releases/download/desktop-v0.34.0/Oxide-macos-arm64.dmg",
    digest: "sha256:86966d1b137203c9ed7366329eb708d02896abce279c3ef33a80d8257a1d68b7",
  },
  // The release's own notes, as the API holds them: the changelog the dialog
  // paints instead of sending the reader to the release page for it.
  notes:
    "## What's changed\n\n- **Fixed** the sidebar squashing a long thread title\n- Added `oxide context`\n\nSee [#174](https://github.com/jaysonwu991/oxide/pull/174).",
  releasedAt: "2026-10-06",
};
let updateError = null;
// The check's answer as a fresh machine gives it. A test that leaves one behind
// puts this copy back rather than whatever it left.
const OFFERED_UPDATE = { ...updateAnswer };
// An install that could not finish is a rejected `install_update`, which is what
// the app's own download, check or replacement reports.
let installError = null;
// A cancel the shell could not take, which is the one failure the dialog has no
// step for: it is the reader's own request going nowhere.
let cancelError = null;
// Whether an install in flight has been asked to stop, which is what the shell
// answers it with when it lands: a cancelled install put nothing in place.
let installCancelled = false;
// The names the window gave the installs it asked for, and the names a cancel
// addressed. A cancel only reaches an install that answers to its own name, so
// a test can tell whether the two halves agree on which install is which.
const installTokens = [];
const cancelledTokens = [];
// The version a successful install leaves behind, when a test wants one other
// than the release the check resolved: the app resolves the release again as it
// installs, so one published between the check and the click is what lands.
let installedVersion = null;
// What a successful install reports. A Windows installer is started rather than
// run to completion — it asks for elevation and waits for the app to be closed
// — so a test of that machine answers with the release still pending.
let installPending = false;
// What the launch's own install is kept as having said, for a window that
// subscribed to the event channel after it started. The app keeps the newest
// event beside its state and the page asks for it once it is listening; a test
// that wants the page to have missed one sets it here.
let launchHeard = null;
// Installs a test holds in flight, so a check that overlaps one can be measured
// instead of raced.
let installsHeld = 0;
let heldInstalls = [];
const holdNextInstall = () => {
  installsHeld += 1;
};
const releaseHeldInstalls = () => {
  const waiting = heldInstalls;
  heldInstalls = [];
  for (const go of waiting) go();
};
// Checks a test holds in flight, so a reply that arrives after a newer check has
// painted can be measured instead of raced. Each held reply carries the answer
// it would have given at the time it was asked for.
let checksHeld = 0;
let heldChecks = [];
const holdNextCheck = () => {
  checksHeld += 1;
};
const releaseHeldChecks = () => {
  const waiting = heldChecks;
  heldChecks = [];
  for (const go of waiting) go();
};

// What the bridge answers `at_suggestions` with. The token and the rows are the
// core's own rules (`oxide_core::at`, checked by `cargo test`); this only has to
// say what the view does with an answer, so it answers the way the app would
// for the references the checks type — the two rows of a project with one
// folder in it, in the order the core ranks them.
let atError = null;
const atWorkspace = [
  { label: "src/", kind: "folder", insert: "@src/" },
  { label: "src/main.rs", kind: "file", insert: "@src/main.rs " },
];
let answerAt = (text) => defaultAtAnswer(text);
function defaultAtAnswer(text) {
  const start = text.lastIndexOf("@");
  if (start === -1) return { start: 0, end: 0, rows: [] };
  const query = text.slice(start + 1).toLowerCase();
  // A reference that is done (or a word with an `@` in it) has no token open.
  if (!query || /\s/.test(query)) return { start, end: text.length, rows: [] };
  return {
    start,
    end: text.length,
    rows: atWorkspace.filter(
      (row) =>
        row.label.toLowerCase().includes(query) &&
        // The app leaves out a folder the reference already spells, so the row
        // taken next walks into it.
        !(query.endsWith("/") && row.label.toLowerCase() === query),
    ),
  };
}

// The threads the sidebar groups by project and `/session` lists for the one
// that is selected, newest first, the way the core orders them.
const existing = [
  {
    id: "fe0031b1",
    name: "Fix the flaky test",
    cwd: "/home/dev/Projects/oxide",
    created_at: 1,
    modified_at: Math.floor(Date.now() / 1000) - 7 * 60,
    message_count: 195,
    preview: "the CI job fails one run in ten",
  },
  {
    id: "7c8031b1",
    name: null,
    cwd: "/home/dev/Projects/oxide",
    created_at: 1,
    modified_at: Math.floor(Date.now() / 1000) - 3 * 86400,
    message_count: 1,
    preview: "say hi",
  },
  {
    id: "a23031b1",
    name: "Other project",
    cwd: "/tmp/elsewhere",
    created_at: 1,
    modified_at: Math.floor(Date.now() / 1000),
    message_count: 4,
    preview: "a thread in another project",
  },
];

// What the bridge answers `all_sessions` with; the empty case is one assignment
// away from the project that has threads, and `threadsError` is the store
// answering nothing at all.
let threads = existing;
let threadsError = null;
const threadReplyGates = [];

const providerRows = [
  {
    name: "openai",
    label: "OpenAI",
    description: "GPT models",
    keyUrl: "https://platform.openai.com/api-keys",
    local: false,
    stored: true,
    active: true,
    credential: "key",
  },
  {
    name: "anthropic",
    label: "Anthropic",
    description: "Claude models",
    keyUrl: "https://console.anthropic.com/settings/keys",
    local: false,
    stored: false,
    active: false,
    credential: "key",
  },
  {
    name: "bedrock",
    label: "Amazon Bedrock",
    description: "Claude and Nova models on AWS",
    keyUrl: "https://docs.aws.amazon.com/bedrock/",
    local: false,
    stored: false,
    active: false,
    credential: "external",
  },
  {
    name: "ollama",
    label: "Ollama",
    description: "Local models served by Ollama",
    keyUrl: "",
    local: true,
    stored: false,
    active: false,
    credential: "none",
  },
];
// The providers the core's own listing hands the dialog (`oxide provider
// --json`): a name to search on, a label, a description, the state the row
// shows beside it, and where its credential comes from — a key kept here, one
// the machine already has, or none at all. The table holds every provider a
// client can connect — one of them a server on this machine with no key at all
// — which is why the dialog searches it rather than listing it. Nothing is
// connected on the way in: a window that never opened the dialog has no
// providers, which is what the sections above expect of `/logout`.
let providersAnswer = [];
// What the harness' `read_clipboard` answers, for the paste a webview could not
// read itself.
let clipboardAnswer = null;
let clipboardTextAnswer = null;
let nativeClipboardReads = 0;
// What the harness' `reasoning_levels` answers, which is the active model's own
// levels read from the model cache. The full set stands in for a model whose
// listing advertised nothing; a check below narrows it.
let reasoningReplyGate = null;
let reasoningAnswer = {
  reasoning: "auto",
  reasoningLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  supportsReasoning: true,
};

// The sidebar's rows as `list_projects` answers them: registered folders first
// (most recently opened first), then projects discovered from sessions. Nothing
// is selected on the way in, so the stub carries two for the picker to offer.
let projectRows = [
  {
    id: "/home/dev/Projects/oxide",
    path: "/home/dev/Projects/oxide",
    display_path: "~/Projects/oxide",
    name: "oxide",
    registered: true,
    exists: true,
    session_count: 2,
    last_session_at: 1,
    last_opened_at: 9,
  },
  {
    id: "/tmp/elsewhere",
    path: "/tmp/elsewhere",
    name: "elsewhere",
    registered: false,
    exists: true,
    session_count: 1,
    last_session_at: 2,
    last_opened_at: null,
  },
];

// What the bridge answers `change_sides` with: the two sides of one changed
// file as the core aligns them — each line with the number it holds on the side
// it sits on — or a refusal. The checks read what the view paints from an
// answer, so every file the card below lists is given the answer its own check
// needs, and one of them is a file the app can no longer read.
const changeSides = new Map([
  [
    "src/agent.rs",
    {
      lines: [
        { kind: "context", old: 1, new: 1, text: "fn main() {" },
        { kind: "remove", old: 2, new: null, text: "    old();" },
        { kind: "add", old: null, new: 2, text: "    new();" },
      ],
    },
  ],
  [
    "src/tools.rs",
    {
      lines: [
        { kind: "context", old: 1, new: 1, text: "use std::io;" },
        { kind: "context", old: 2, new: 2, text: "use std::path;" },
        { kind: "context", old: 3, new: 3, text: "use std::fs;" },
        // Nine lines neither side touched: longer than the reach the review
        // keeps, so the middle of the stretch folds behind its count.
        ...[4, 5, 6, 7, 8, 9, 10, 11, 12].map((line) => ({
          kind: "context",
          old: line,
          new: line,
          text: `    step_${line}();`,
        })),
        { kind: "remove", old: 13, new: null, text: "    gone();" },
        { kind: "add", old: null, new: 13, text: "    here();" },
        { kind: "context", old: 14, new: 14, text: "}" },
      ],
    },
  ],
  ["assets/logo.png", { binary: true, omitted: false, lines: [] }],
  ["notes.md", {
    binary: false,
    omitted: false,
    lines: [
      { kind: "remove", old: 1, new: null, text: "# old heading" },
      { kind: "add", old: null, new: 1, text: "# new heading" },
    ],
  }],
  ["docs/guide.md", { binary: false, omitted: false, lines: [] }],
]);
const changeSidesError = new Map([
  ["design.md", "the file is no longer in the snapshot"],
]);
let steerAccepted = true;
// What the bridge answers `language`/`set_language` with: the two languages a
// picker offers and the strings the window paints. Only the keys a check reads
// are carried — the real catalog is the core's, and a page with no entry falls
// back to the English it was authored in.
let languageRead = null;
const languageAnswer = {
  language: "en-GB",
  languages: [
    { tag: "en-GB", label: "English (United Kingdom)", nativeLabel: "English (United Kingdom)" },
    { tag: "zh-CN", label: "Simplified Chinese", nativeLabel: "简体中文" },
  ],
  strings: {
    "en-GB": {},
    "zh-CN": {
      "composer.ready": "就绪",
      "home.title": "我们要构建什么？",
      "sidebar.newChat": "新建对话",
    },
  },
};
// What `project_info` answers while a check asks for the folder's own facts,
// and nothing everywhere else.
let projectInfo = null;
let modelCatalog = { providers: [] };
let modelCatalogReplyGate = null;
// What `git_info` answers for the folder's repository: the bar's own read, so a
// check can drive a branch, a worktree or a folder that is no repository.
let gitAnswer = {
  repo: true,
  root: "/home/dev/Projects/oxide",
  branch: "main",
  detached: "",
};
let gitError = null;
// The worktrees of the folder on screen: what `worktrees` answers, and what
// `create_worktree`/`remove_worktree` change it to.
let worktrees = [
  {
    name: "fix-login-bug",
    branch: "oxide/fix-login-bug",
    path: "/home/dev/Oxide/worktrees/9c1f/fix-login-bug",
    project: "/home/dev/Projects/oxide",
    created_at: 1700000100,
  },
];
let worktreesError = null;
let worktreeCreateError = null;
let handoffError = null;
let repositoryChanges = { files: [], added: 0, removed: 0 };
let repositoryError = null;
// What `session_messages` answers for a stored thread's own totals, and nothing
// everywhere else.
let sessionUsage = null;
let sessionContextLimits = [];
let workItemRows = [];
let deliveryError = null;
// What a real `project_info` answers for a folder, for the sections that need the
// window a turn would resolve rather than the stub's silence.
const projectFacts = (contextWindow) => ({
  provider: "openai",
  model: "gpt-4.1",
  reasoning: "auto",
  reasoningLevels: null,
  supportsReasoning: false,
  contextWindow,
  hasKey: true,
  trust: { required: false, trusted: false, awaiting: false },
});

let sendPromptGate = null;
const delayedInvokes = new Map();
function delayInvoke(command) {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  const queue = delayedInvokes.get(command) || [];
  queue.push(promise);
  delayedInvokes.set(command, queue);
  return { resolve, reject };
}
const invoke = async (command, args = {}) => {
  calls.push([command, args]);
  if (delayedInvokes.get(command)?.length) return delayedInvokes.get(command).shift();
  switch (command) {
    case "list_projects":
      return projectRows.map((row) => ({ ...row }));
    case "plugin_catalog":
      if (pluginsError) throw pluginsError;
      return structuredClone(pluginsFixture);
    case "change_plugin": {
      if (pluginsError) throw pluginsError;
      const plugin = pluginsFixture.installed.find((entry) => entry.name === args.name);
      if (args.action === "install") pluginsFixture.installed.push({ name: args.name, description: "Installed test plugin", enabled: true });
      if (args.action === "disable" || args.action === "enable") plugin.enabled = args.action === "enable";
      if (args.action === "uninstall") pluginsFixture.installed = pluginsFixture.installed.filter((entry) => entry.name !== args.name);
      return "Plugin updated";
    }
    case "mcp_servers":
      if (mcpsError) throw mcpsError;
      if (!String(args.project || "").trim()) throw "select a project first";
      return servers.map((server) => ({ ...server }));
    case "set_mcp_server": {
      if (mcpsError) throw mcpsError;
      const target = servers.find((server) => server.name === args.name);
      if (!target) throw `no MCP server named \`${args.name}\``;
      target.enabled = args.enabled;
      target.state = args.enabled ? "connected" : "disabled";
      target.status = args.enabled ? "Connected" : "Disabled";
      return servers.map((server) => ({ ...server }));
    }
    case "set_mcp_exposure": {
      if (mcpsError) throw mcpsError;
      const target = servers.find((server) => server.name === args.name);
      if (!target) throw `no MCP server named \`${args.name}\``;
      target.exposure = args.exposure;
      return servers.map((server) => ({ ...server }));
    }
    case "authorize_mcp_server": {
      if (mcpsError) throw mcpsError;
      const target = servers.find((server) => server.name === args.name);
      if (!target) throw `no MCP server named \`${args.name}\``;
      if (target.state !== "needs-auth") throw `${target.name} is not waiting for authorization`;
      target.state = "connected";
      target.status = "Connected";
      return servers.map((server) => ({ ...server }));
    }
    case "create_project":
      if (createError) throw createError;
      return {
        projects: [{ id: "/tmp/oxide", name: args.name, path: "/tmp/oxide", sessions: 0 }],
        added: "/tmp/oxide",
      };
    case "all_sessions":
      if (threadReplyGates.length) return threadReplyGates.shift();
      if (threadsError) throw threadsError;
      return threads.map((session) => ({ ...session }));
    case "send_prompt":
      if (sendPromptGate) await sendPromptGate;
      // The backend answers with the run's id, which the window holds while the
      // turn is starting — before `agent-start` says which thread it is in.
      return 62;
    case "list_work_items":
      return structuredClone(workItemRows.filter((item) => item.project === args.project));
    case "create_work_item": {
      const item = {
        id: `work-${workItemRows.length + 1}`,
        title: args.title,
        project: args.project,
        brief: args.brief || "",
        acceptance: args.acceptance || [],
        dependencies: [],
        status: "ready",
        session_id: null,
        created_at: 1,
        updated_at: 1,
      };
      workItemRows.unshift(item);
      return structuredClone(item);
    }
    case "update_work_item": {
      const item = workItemRows.find((entry) => entry.id === args.id);
      if (item) Object.assign(item, args.patch, { updated_at: 2 });
      return item ? structuredClone(item) : null;
    }
    case "set_thread_profile":
      return structuredClone(args.profile);
    case "dispatch_work_item": {
      const item = workItemRows.find((entry) => entry.id === args.id);
      if (item) {
        item.status = "running";
        item.checkout = "/home/dev/Oxide/worktrees/oxide/fix-checkout-retries";
      }
      return { runId: 77, workItem: args.id, checkout: item?.checkout, branch: "oxide/fix-checkout-retries" };
    }
    case "deliver_change":
      if (deliveryError) throw deliveryError;
      return {
        branch: "oxide/checkout-retry",
        commit: "abc1234",
        pull_request: "https://github.com/acme/oxide/pull/18",
        pushed: true,
      };
    case "remove_project":
      projectRows = projectRows.filter((row) => row.id !== args.id);
      return projectRows.map((row) => ({ ...row }));
    case "update_project":
      projectRows = projectRows.map((row) =>
        row.id === args.id ? { ...row, name: args.name } : row,
      );
      return projectRows.map((row) => ({ ...row }));
    case "set_project_pinned":
      projectRows = projectRows.map((row) =>
        row.id === args.id ? { ...row, pinned: args.pinned } : row,
      );
      return projectRows.map((row) => ({ ...row }));
    case "set_session_pinned":
      threads = threads.map((row) =>
        row.id === args.id ? { ...row, pinned: args.pinned } : row,
      );
      return threads.map((row) => ({ ...row }));
    case "unarchive_session":
      threads.push({ ...archivedThreads.get(args.id), pinned: args.pinned });
      return threads.map((row) => ({ ...row }));
    case "archive_session":
      archivedThreads.set(args.id, threads.find((row) => row.id === args.id));
      threads = threads.filter((row) => row.id !== args.id);
      return threads.map((row) => ({ ...row }));
    case "reorder_projects": {
      if (reorderError) throw reorderError;
      // The app keeps the order it was given and answers with the listing as it
      // now stands, which is what the sidebar is painted from.
      const byId = new Map(projectRows.map((row) => [row.id, row]));
      const ordered = (args.ids || []).map((id) => byId.get(id)).filter(Boolean);
      const rest = projectRows.filter((row) => !(args.ids || []).includes(row.id));
      projectRows = [...ordered, ...rest];
      return projectRows.map((row) => ({ ...row }));
    }
    case "session_messages": {
      if (sessionReadGate) {
        const gate = sessionReadGate;
        sessionReadGate = null;
        await new Promise((resolve) => { gate.release = resolve; });
      }
      const target = (threads || []).find((session) => session.id === args.id);
      return {
        header: { id: args.id, name: target?.name || null },
        messages: [],
        usage: sessionUsage,
        contextLimits: sessionContextLimits,
      };
    }
    case "repository_changes":
      if (repositoryError) throw repositoryError;
      return repositoryChanges;
    case "repository_sides":
    case "change_sides": {
      const failure = changeSidesError.get(args.path);
      if (failure) throw failure;
      return changeSides.get(args.path) || { binary: false, omitted: false, lines: [] };
    }
    case "at_suggestions":
      if (atError) throw atError;
      if (!String(args.project || "").trim()) throw "select a project first";
      return answerAt(args.text);
    case "steer_run":
      return steerAccepted;
    case "check_updates": {
      if (updateError) throw updateError;
      const answer = { ...updateAnswer };
      if (checksHeld > 0) {
        checksHeld -= 1;
        await new Promise((resolve) => heldChecks.push(resolve));
      }
      return answer;
    }
    case "install_update": {
      installTokens.push(String((args && args.token) || ""));
      if (installsHeld > 0) {
        installsHeld -= 1;
        await new Promise((resolve) => heldInstalls.push(resolve));
      }
      // A release that cannot be fetched, verified or put in place is reported
      // once the install is under way, which is where a real one fails.
      if (installError) throw installError;
      // A cancel the window asked for while this was in flight: the app answers
      // with the cancel rather than a release, since nothing was put in place.
      if (installCancelled) {
        installCancelled = false;
        return { ok: false, cancelled: true };
      }
      const version = installedVersion || updateAnswer.latest;
      const tag = `desktop-v${version}`;
      const path = updateAnswer.path;
      const pending = installPending;
      // The check keeps answering with the release it resolves: the install put
      // it on disk, but the build that asks is still the one that started, and
      // only a restart changes that. A window learns the new version by being
      // opened again, never by a check.
      return {
        ok: true,
        pending,
        version,
        tag,
        asset: updateAnswer.asset ? updateAnswer.asset.name : "",
        path,
        text: pending
          ? `The Oxide ${version} installer is running. Finish it, then open Oxide again to run the new version.`
          : `Oxide ${version} is in ${path}. Quit Oxide and open it again to run the new version.`,
      };
    }
    case "download_update": {
      if (installError) throw installError;
      if (installCancelled) {
        installCancelled = false;
        return { ok: false, cancelled: true };
      }
      const name = updateAnswer.asset ? updateAnswer.asset.name : "Oxide.dmg";
      return {
        ok: true,
        version: updateAnswer.latest,
        tag: updateAnswer.tag,
        asset: name,
        bytes: 1024,
        path: `/Users/me/Downloads/${name}`,
        text: `Oxide ${updateAnswer.latest} is in /Users/me/Downloads/${name}. Open it to install or unpack the update.`,
      };
    }
    case "cancel_update": {
      if (cancelError) throw cancelError;
      const token = String((args && args.token) || "");
      cancelledTokens.push(token);
      // A cancel addresses one install: the one that answers to that name, and
      // no other.
      if (token !== "" && installTokens.includes(token)) installCancelled = true;
      return {};
    }
    case "launch_update":
      return launchHeard;
    // Everything the rest of `init`/selection asks for; none of it is what this
    // check is about, and all of it stays inside the stub.
    case "list_providers":
      return providersAnswer;
    case "list_models":
      return args?.cached ? modelCatalog : modelCatalogReplyGate || modelCatalog;
    case "list_themes":
      return { current: selectedTheme, names: ["dark", "light", "ocean"] };
    case "theme_colors":
      return { colors: { background: args.name === "light" ? "#fafafa" : "#282c34", panel: "#21252b", accent: "#61afef", text: "#abb2bf", success: "#98c379", tool: "#e5c07b" } };
    case "set_theme":
      selectedTheme = args.name;
      return { colors: { background: args.name === "light" ? "#fafafa" : "#282c34" } };
    case "list_sessions":
    case "list_approvals":
      return [];
    case "language":
      if (languageRead) return languageRead;
      // The language the core resolves, with the shared catalog's strings. The
      // fixture answers in English so every other check reads the words the page
      // was authored in; a switch below answers in the other language.
      return {
        language: languageAnswer.language,
        languages: languageAnswer.languages.map((entry) => ({ ...entry })),
        strings: { ...languageAnswer.strings[languageAnswer.language] },
      };
    case "set_language": {
      languageAnswer.language = String(args.tag || languageAnswer.language);
      return {
        language: languageAnswer.language,
        languages: languageAnswer.languages.map((entry) => ({ ...entry })),
        strings: { ...languageAnswer.strings[languageAnswer.language] },
      };
    }
    case "list_commands":
      // The core answers a projectless ask with the built-ins alone (see
      // `palette_entries`): a command, a prompt template and a skill are read
      // from a folder, and the home state has none to read.
      return String(args.project || "").trim()
        ? catalog
        : catalog.filter((entry) => entry.source === "builtin");
    case "login":
      // The core answers with the provider's own catalog already read: the model
      // it names is one that account serves, which is not always the one the
      // dialog asked for.
      return {
        provider: args.provider,
        label: "Anthropic",
        model: args.model || "claude-sonnet-4-5",
        local: false,
      };
    case "read_clipboard":
      return clipboardAnswer;
    case "read_clipboard_text":
      return clipboardTextAnswer;
    case "write_clipboard":
      copiedTexts.push(String(args.text));
      return true;
    case "reasoning_levels":
      return reasoningReplyGate || { ...reasoningAnswer, reasoningLevels: [...reasoningAnswer.reasoningLevels] };
    case "set_project_trust":
      return { ...projectInfo, trust: { required: true, trusted: args.trusted } };
    case "project_info":
      // A folder's own facts are answered only where a check needs what a real
      // answer sets — the sections above set that state themselves, since the
      // stub is what the window must not depend on.
      return projectInfo;
    case "git_info":
      if (gitError) throw gitError;
      if (!String(args.project || "").trim()) throw "select a project first";
      return { ...gitAnswer };
    case "worktrees":
      if (worktreesError) throw worktreesError;
      if (!String(args.project || "").trim()) throw "select a project first";
      return worktrees.map((entry) => ({ ...entry }));
    case "create_worktree": {
      if (worktreeCreateError) throw worktreeCreateError;
      // The core owns the naming: a worktree is named the way a branch can be
      // spelled, so the picker's rows say what the checkout is really called.
      const name =
        String(args.name || "")
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-+|-+$/g, "") || "worktree";
      const entry = {
        name,
        branch: `oxide/${name}`,
        path: `/home/dev/Oxide/worktrees/9c1f/${name}`,
        project: args.project,
        created_at: 1700000200,
      };
      worktrees.push(entry);
      return { ...entry };
    }
    case "handoff_session": {
      if (handoffError) throw handoffError;
      return { cwd: args.toWorktree ? worktrees[0].path : args.project };
    }
    case "create_worktree_branch": {
      const entry = worktrees.find((item) => item.name === args.name);
      if (!entry) throw "worktree is gone";
      entry.branch = args.branch;
      return { ...entry };
    }
    case "remove_worktree": {
      const target = worktrees.find((entry) => entry.name === args.name);
      if (!target) throw `no worktree named \`${args.name}\``;
      worktrees = worktrees.filter((entry) => entry.name !== args.name);
      return { ...target };
    }
    case "file_view":
      if (fileError) throw fileError;
      return { ...fileAnswer };
    case "editor_open":
      if (editorError) throw editorError;
      return { ...editorAnswer, path: args.path };
    case "editor_save":
      if (editorSaveError) throw editorSaveError;
      editorSaves.push({ ...args });
      return { digest: `digest-${editorSaves.length + 1}`, bytes: args.text.length };
    case "editor_files":
      return [...editorFilesAnswer];
    case "notify":
      notified.push({ ...args });
      return null;
    case "set_badge":
      badges.push(args.count);
      return null;
    case "set_awake":
      awakeCalls.push(args.on);
      return null;
    case "predict":
      predictedFor.push({ ...args });
      if (predictError) throw predictError;
      return { suggestion: predictAnswer };
    case "fork_session":
      forked.push({ ...args });
      return {
        id: "s-fork",
        name: args.name || null,
        cwd: args.project,
        created_at: 1700000400,
        modified_at: 1700000400,
        message_count: 2,
        preview: "side",
        path: "/tmp/oxide/.oxide/sessions/s-fork.jsonl",
      };
    case "memories":
      if (memoriesError) throw memoriesError;
      return memoryRows.map((row) => ({ ...row }));
    case "forget_memory": {
      forgotten.push(args.id);
      memoryRows = memoryRows.filter((row) => row.id !== args.id);
      return true;
    }
    case "review_inbox":
      if (pullsError) throw pullsError;
      return [
        { title: "Authored by me", pulls: pullsList.filter((pull) => !pull.requested), error: null },
        { title: "Needs my review", pulls: pullsList.filter((pull) => pull.requested), error: null },
        { title: "Needs my team's review", pulls: [], error: null },
      ];
    case "review_pull": {
      if (pullsError) throw pullsError;
      const found = pullsList.find((pull) => pull.url === args.url);
      if (!found) throw "request not found";
      if (reviewPullGate) await reviewPullGate;
      return { ...found, ...pullsDetail };
    }
    case "review_diff":
      return "@@ -1 +1 @@\n-old\n+new\n";
    case "pull_requests":
      if (pullsError) throw pullsError;
      return pullsList.map((pull) => ({ ...pull }));
    case "pull_request": {
      if (pullsError) throw pullsError;
      const found = pullsList.find((pull) => pull.number === args.number);
      if (!found) throw `no request #${args.number}`;
      pullAsked.push(args.number);
      return { ...found, ...pullsDetail };
    }
    case "shape_change":
      shaped.push({ ...args });
      return null;
    case "repository_status":
      return [...repositoryStates].map((entry) => ({ ...entry }));
    case "terminal_open":
      terminalOpened.push({ ...args });
      return { id: nextTerminalId++, cwd: args.project, shell: "zsh" };
    case "terminal_write":
      terminalWrites.push(args.data);
      return null;
    case "terminal_resize":
      terminalResizes.push(args);
      return null;
    case "terminal_close":
      terminalClosed.push(args.id);
      return null;
    case "search_sessions":
      if (searchGate) return searchGate(args.query);
      if (searchError) throw searchError;
      searchedFor.push(args.query);
      return searchAnswer.map((hit) => ({ ...hit }));
    case "archived_sessions":
      if (archivedError) throw archivedError;
      return (archivedAnswer ?? []).map((row) => ({ ...row }));
    case "read_prefs":
      if (prefsError) throw prefsError;
      return { ...storedPrefs, shortcuts: { ...storedPrefs.shortcuts } };
    case "write_prefs": {
      if (prefsError) throw prefsError;
      const patch = args.patch || {};
      for (const [key, value] of Object.entries(patch)) {
        if (key !== "shortcuts") storedPrefs[key] = value;
      }
      // The store drops a shortcut the window sends as null, the way the Rust
      // side does, so a reset is the action's own binding again.
      for (const [action, chord] of Object.entries(patch.shortcuts || {})) {
        if (chord === null) delete storedPrefs.shortcuts[action];
        else storedPrefs.shortcuts[action] = chord;
      }
      return { ...storedPrefs, shortcuts: { ...storedPrefs.shortcuts } };
    }
    case "set_zoom":
      zoomCalls.push(args.scale);
      return null;
    default:
      return null;
  }
};

const document = {
  getElementById: elementFor,
  createElement: (tag) => new StubElement(tag),
  querySelector: () => null,
  querySelectorAll: () => [],
  activeElement: null,
  // The page closes over the document, so the listeners it puts there are kept
  // too: a link answers a press the way a control answers for itself.
  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler);
  },
  fire(type, event) {
    for (const handler of this.listeners[type] || []) handler(event);
  },
  listeners: {},
  body: new StubElement("body"),
  documentElement: new StubElement("html"),
};

globalThis.document = document;
const invokes = [];
/// A reorder the app refuses, so the sidebar's own answer to a failed write is
/// assertable.
let reorderError = null;
globalThis.window = {
  // The page speaks the host bridge's own envelope rather than a generated one,
  // so the stub is that bridge: a request the page hands to the host is
  // recorded — the checks below reach the fixture by the name in the page's own
  // call — answered the way `oxide_invoke` answers it, and the answer handed
  // back the way the host hands one over. The user bridge is the one the page
  // posts on; the event bridge is left out, as a webview that has one has the
  // other, and the fallback is what the page reaches for without it.
  __electrobun: {},
  __electrobunHostBridge: {
    postMessage(packet) {
      packet = JSON.parse(packet);
      invokes.push([packet.method, packet.params]);
      const answer = invoke(packet.params.command, packet.params.args || {});
      Promise.resolve(answer).then(
        (payload) => receive({ type: "response", id: packet.id, success: true, payload }),
        (error) =>
          receive({
            type: "response",
            id: packet.id,
            success: false,
            error: String(error?.message || error),
          }),
      );
    },
  },
  innerWidth: 1600,
  innerHeight: 900,
  // The window keeps the listeners the page puts on it, so a check can fire the
  // one event only the reader can cause — coming back to the window.
  listeners: {},
  addEventListener(type, handler) {
    (this.listeners[type] ||= []).push(handler);
  },
  fire(type, event) {
    for (const handler of this.listeners[type] || []) handler(event);
  },
  history: { replaceState: () => {} },
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
};
const copiedTexts = [];
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    clipboard: {
      writeText: async (text) => copiedTexts.push(String(text)),
      readText: async () => {
        nativeClipboardReads += 1;
        return clipboardTextAnswer ?? "";
      },
    },
  },
});
/// Hands a packet to the page the way the host's own `evaluate_javascript` does.
const receive = (packet) => globalThis.window.__electrobun.receiveMessageFromHost(packet);
globalThis.localStorage = globalThis.window.localStorage;
globalThis.requestAnimationFrame = globalThis.window.requestAnimationFrame;
globalThis.matchMedia = globalThis.window.matchMedia;
globalThis.addEventListener = () => {};

/// `readFileAsDataUrl` resolves `reader.result`, so the stub fills that in from
/// the file's own data URL.
let attachmentFileReads = 0;
globalThis.FileReader = class {
  readAsDataURL(file) {
    attachmentFileReads += 1;
    setTimeout(() => {
      if (!file.dataUrl) {
        this.error = new Error("read failed");
        this.onerror?.();
        return;
      }
      this.result = file.dataUrl;
      this.onload?.();
    }, 0);
  }
};

/// The markup ships the composer ready to type in — a project is not chosen for
/// the reader on the way in, so the box is not gated behind one — and what a
/// message with nowhere to run is answered by is the picker the chip opens.

vm.runInThisContext(readFileSync(`${here}drawio.js`, "utf8"));
const source = readFileSync(`${here}app.js`, "utf8");
vm.runInThisContext(
  source +
    "\nglobalThis.__app = { send, stop, startPrompt, firstPressControl, runSlashCommand, state, createProjectState, ICONS, GLYPHS," +
    " paintChatTabs, paintNavigation, openProjectDirectory, closeProjectDirectory, newChatFromSidebar, openProjects, closeOverlays, renderProjects, pickProject, updateProjectChip, renderWelcome, recentThreads, loadProjects," +
    " openEditProject, projectActivity, formatTime, openCreateProject, addCreateProjectTypedPath, saveCreateProject, openModels," +
    " openAgents, openThemes, selectTheme, loadTheme, openPermissions, clearApprovals, loadCommands, openConnect, renderProviders, saveConnect, renderLoginFields," +
    " refreshPaletteEntries, paletteMatches, renderPalette, runPaletteEntry," +
    " addAttachment, addAttachmentFiles, openPulls, closePulls, selectPull, openRepositoryChanges, el, showQuestion, showQuestionStep, questionNext," +
    " answerQuestion, collectAnswers, requestAt, acceptAt, moveAt, closeAt, atKey," +
    " showApproval, loadLanguage, openLanguage, switchLanguage, renderLanguageRows," +
    " resetTranscript, renderChanges, closeReview, undoChanges," +
    " updateRunBanner, openRun, handleEvent, removeProject, clearSelectedProject, selectProject, readProjectChanges," +
    " loadSessions, renderProjectsTree, renderSessions, renderMcps, openSession, renderProjectMeta, updateSendState, setFollowUpBehavior, paintQueue, queueAction, setBusy, setIdle," +
    " loadGit, openProjectDetails, refreshProjectDetails, openRepositoryChanges, changeReviewScope," +
    " loadMcps, openSessions, openCustomize, closeCustomize, mutatePlugin, renderPlugins," +
    " openWorktrees, renderWorktrees, selectWorktree, createWorktree, removeWorktree, createWorktreeBranch, handoffSession, loadWorktrees, runFolder, chatSources, paintProjectSources," +
    " listedSessions, selectSessionFromTree, archiveSession, pinSession, savedSidebarSet, arrangedSessions, setProjectsCollapsed," +
    " updateChips, openReasoning, loadInfo, refreshContextWindow, applyContextInfo, parkThread, restoreThread, captureChatTab, threads, visibleThread, withThread, turnInThread, backgroundRun, openThreadRecord, threadForRunId," +
    " startTool, finishTool, toggleTool, renderStoredTranscript, openUpdate, installUpdate, cancelUpdate," +
    " installedUpdate, catchUpOnLaunchUpdate, handleUpdateProgress, handleUpdateReady, handleUpdateFailed," +
    " paintJumpLatest, scrollDown, chatTabs, activeChatTab, newChatTab, activateChatTab, closeChatTab, renderMessageNavigator, paintDockToggles," +
    " bubble, renderMarkdown, markdownToText, readMarkdown, SCROLLBAR_LINGER, setUsage, setReasoning, setStatus, showToast, answerTrust, paintStatus, confirmDialog, promptDialog," +
    " openSettings, closeSettings, showSettingsSection, paintSettingsControls, renderShortcuts," +
    " filterSettingsSections," +
    " openCommandMenu, closeCommandMenu, renderCommandMenu, runCommand, commandMatches, commandActions," +
    " loadPrefs, savePrefs, resizeText, toggleSidebar, announceShortcuts, formatChord, matchShortcut," +
    " openSearch, closeSearch, requestSearch, renderSearchResults, openSearchRow," +
    " openActivity, closeActivity, renderActivity, paintActivityDot, activityGroups," +
    " openArchived, closeArchived, renderArchived, openFind, closeFind, stepFind, findHits," +
    " openPanel, hidePanel, togglePanel, syncPanel, panelFullscreen, setPanelFullscreen, togglePanelFullscreen," +
    " openTerminal, startTerminal, stopTerminal, restartTerminal," +
    " clearTerminal, setTerminalMaximized, toggleTerminalMaximized, terminalPane, focusedTerminalPane," +
    " openTerminalPane, splitTerminal, closeTerminalPane, renderTerminalPanes, focusTerminalPane," +
    " terminalFeed, paintTerminal, terminalKey, terminalColor, newTerminalScreen, fitTerminal," +
    " pasteTerminalText, pasteTerminalClipboard, terminalSelection," +
    " terminalStartingView, clearTerminalStarting, initTerminalResize," +
    " initSidebarResize," +
    " PANEL_BODIES, changeActions, shapeChange, readRepositoryIndex, renderMemories," +
    " maybePredict, showPrediction, clearPrediction, acceptPrediction, runSlashCommand," +
    " notifyFinished, notifyWaiting, notificationsAllowed, paintBadge, paintAwake," +
    " openFile, closeFile, paintFile, csvTable, toolDisplayIcon, isMcpTool," +
    " editorLanguage, openEditorFile, saveEditorFile, closeEditorFile, openEditorPanel, toggleEditorFiles, renderEditorFiles, editorState," +
    " openWorkItems, closeWorkItems, renderWorkItems, createWorkItemFromForm, dispatchCurrentWorkItem, loadWorkItems, paintWorkItemChip," +
    " openDeliver, submitDelivery," +
    " threads, SHORTCUTS, SETTINGS_SECTIONS, DEFAULT_PREFS, pushNav, navBack, navForward, reopenClosedTab, closeOtherTabs, clearUnread };\n",
);

const app = globalThis.__app;
const toastText = () => elementFor("toast-list").children.at(-1)?.children[0]?.textContent;
const status = () => String(elementFor("status-text").textContent);
const projectCalls = (command) => calls.filter(([name]) => name === command);
/// Delivers an event to the app the way the host does (`event.payload`).
const emit = async (name, payload) => {
  await receive({ type: "message", id: name, payload });
};

// ---------- what the window opens on ----------

console.log("launch");
// `init()` ran as the source loaded; its project list arrives on a promise, so
// let the startup chain settle before reading what it opened — which is a window
// with no project in it. A folder is not chosen for the reader on the way in:
// the home state is shown, the composer is ready, and the chip under it takes a
// folder when they pick one.
await nextTick();
check("opened on no project", app.state.project === null, String(app.state.project));
check(
  "left the welcome header without an orphaned folder marker",
  elementFor("topbar-folder").hidden === true &&
    elementFor("topbar-home").hidden === false &&
    elementFor("topbar-home").textContent === "Home" &&
    elementFor("topbar-project").hidden === true,
  `${elementFor("topbar-folder").hidden} / ${elementFor("topbar-home").textContent}`,
);
check("left the project summary off for a window with no run", elementFor("details-panel").hidden);
check(
  "marked no project as the active one",
  elementFor("projects-tree").children.every(
    (group) => !String(group.children[0]?.className).includes("active"),
  ),
  elementFor("projects-tree").outline(),
);
check("left the composer ready to type in", elementFor("prompt").disabled === false);
// What the sidebar draws for a folder is the app's own drawing, on the same grid
// and at the same weight as the composer's controls under it — not an emoji,
// whose shape and size belong to whatever font the machine has.
const firstProjectRow = elementFor("projects-tree").children[0].children[0];
const projectChats = elementFor("projects-tree").children[0].children[1];
const beforeFoldProject = app.state.project;
check(
  "gave project switching and disclosure separate controls",
  firstProjectRow.querySelector(".project-collapse")?.getAttribute("aria-controls") === projectChats.id &&
    firstProjectRow.getAttribute("role") === "button" &&
    firstProjectRow.getAttribute("tabindex") === "0" &&
    firstProjectRow.getAttribute("aria-controls") === projectChats.id,
  firstProjectRow.outline(),
);
firstProjectRow.querySelector(".project-collapse").onclick(press());
check("folded project chats without selecting another project",
  projectChats.hidden && firstProjectRow.getAttribute("aria-expanded") === "false" && app.state.project === beforeFoldProject);
await app.renderProjectsTree();
const restoredProject = elementFor("projects-tree").children[0].children[0];
check("kept the project folded when sessions repaint",
  elementFor("projects-tree").children[0].children[1].hidden && restoredProject.getAttribute("aria-expanded") === "false");
let disclosurePrevented = false;
restoredProject.onkeydown({
  key: "ArrowRight",
  target: restoredProject,
  preventDefault() { disclosurePrevented = true; },
});
check("expanded the same project again",
  disclosurePrevented && !elementFor("projects-tree").children[0].children[1].hidden && restoredProject.getAttribute("aria-expanded") === "true");
check(
  "drew the folder and disclosure inside the same stable control",
  firstProjectRow.querySelector(".project-folder")?.innerHTML === app.ICONS.projectFolder &&
    firstProjectRow.querySelector(".project-caret")?.innerHTML === app.ICONS.caret &&
    firstProjectRow.querySelector(".project-folder")?.getAttribute("aria-hidden") === "true" &&
    firstProjectRow.querySelector(".project-caret")?.getAttribute("aria-hidden") === "true",
  firstProjectRow.outline(),
);
// Both of the row's Codex-style controls are drawings too: project options and
// starting a new task each have their own stable target.
check(
  "drew a row's controls from the app's own set",
  String(firstProjectRow.querySelector(".row-more").innerHTML) === app.ICONS.more &&
    String(firstProjectRow.querySelector(".row-add").innerHTML) === app.ICONS.compose,
  firstProjectRow.outline(),
);
// The home state carries the same mark as the transcript speaker and the dock,
// so the launch surface and the conversation wear one app identity.
check(
  "led the home state with the app's mark",
  elementFor("transcript").querySelector(".welcome-mark")?.innerHTML === app.ICONS.mark,
  elementFor("transcript").outline(),
);
check(
  "kept the home introduction to a compact centred empty state",
  elementFor("transcript").querySelector(".welcome-kicker") === null &&
    elementFor("transcript").querySelector(".welcome-stage")?.children[0]?.children[0]?.className ===
      "welcome-mark",
  elementFor("transcript").querySelector(".welcome-stage")?.outline() || "",
);
const welcomeAction = elementFor("transcript").querySelector(".welcome-primary");
check(
  "made the home state name its next action",
  welcomeAction?.tagName === "BUTTON" &&
    welcomeAction.type === "button" &&
    welcomeAction.outline().includes("Open a project") &&
    welcomeAction.outline().includes("Choose an existing folder"),
  welcomeAction?.outline() || "",
);
const homeDashboard = elementFor("transcript").querySelector(".welcome-dashboard");
check(
  "laid the home state out as a project panel beside recent work",
  homeDashboard?.querySelector(".welcome-start") &&
    homeDashboard.querySelector(".recent")?.querySelector(".recent-label")?.textContent ===
      "Recent threads",
  homeDashboard?.outline() || "",
);
check(
  "made every folder in the home panel a direct way into it",
  homeDashboard?.querySelectorAll(".welcome-project-link").length === Math.min(app.state.projects.length, 3) &&
    [...homeDashboard.querySelectorAll(".welcome-project-link")].every(
      (row) =>
        row.tagName === "BUTTON" &&
        row.type === "button" &&
        row.classList.contains("welcome-project-link") &&
        !row.classList.contains("welcome-project"),
    ),
  homeDashboard?.querySelector(".welcome-project-list")?.outline() || "",
);
check(
  "named the composer's chip as the way to pick a folder",
  elementFor("project-name").textContent === "Choose a project" &&
    elementFor("project").classList.contains("unset") &&
    /Pick the folder/.test(String(elementFor("project").title)),
  `${elementFor("project-name").textContent} / ${elementFor("project").title}`,
);

// Codex keeps a chronological way back to work below the project tree. It is
// deliberately a second view of the same chats, ordered by activity rather
// than grouped by folder.
const sidebarRecentRows = () => elementFor("projects-tree").querySelectorAll(".recent-session-item");
check(
  "listed recent chats below the project tree",
  elementFor("projects-tree").querySelector(".sidebar-section-title")?.textContent === "Recents" &&
    sidebarRecentRows().length === existing.length &&
    sidebarRecentRows().every((row) => row.getAttribute("role") === "button" && row.getAttribute("tabindex") === "0"),
  elementFor("projects-tree").outline(),
);
check(
  "ordered sidebar recents by their latest activity",
  sidebarRecentRows().map((row) => row.children[0].textContent).join(" / ") ===
    "Other project / Fix the flaky test / say hi",
  sidebarRecentRows().map((row) => row.outline()).join(" / "),
);

// The home state is where a thread is picked up again — the newest threads across
// every folder the sidebar lists, nearest first — since a window that opens on no
// project should open on something to do rather than on an empty box.
const recentRows = () => elementFor("transcript").querySelectorAll(".recent-thread");
const recentText = (index) => recentRows().map((row) => row.children[index].textContent).join(" / ");
const recentRow = (title) =>
  recentRows().find((row) => row.children[0].textContent === title);
check(
  "offered the newest threads across every project",
  recentText(0) === "Fix the flaky test / say hi / Other project",
  recentText(0),
);
check(
  "named the folder each of them is in",
  recentText(1) === "oxide · 7m ago / oxide · 3d ago / elsewhere · just now",
  recentText(1),
);
// Resuming from the home state points the composer at the thread's own project
// first, which is the folder its rows and its next message belong to.
calls.length = 0;
recentRow("Fix the flaky test").onclick();
await nextTick();
await nextTick();
check(
  "opened the thread a home row named, in its own project",
  app.state.project === "/home/dev/Projects/oxide" &&
    app.state.session === "fe0031b1" &&
    projectCalls("session_messages")[0]?.[1]?.project === "/home/dev/Projects/oxide",
  `${app.state.project} / ${app.state.session} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
// A listing that arrives while a thread is on screen belongs to the sidebar, not
// to the transcript: only a transcript holding nothing but the welcome is
// repainted, so the `all_sessions` every turn ends with cannot clear the thread
// it just finished.
const sent = document.createElement("div");
sent.className = "sent-message";
elementFor("transcript").appendChild(sent);
await app.loadSessions();
check(
  "left a thread on screen alone when the listing arrived",
  elementFor("transcript").querySelectorAll(".sent-message").length === 1,
  elementFor("transcript").outline(),
);
// The home state is painted before either listing answers, so a store that cannot
// be read still lets the folders that did arrive repaint it — otherwise the
// welcome keeps saying to add a folder that the sidebar is already showing.
app.state.project = null;
app.state.projects = [];
app.resetTranscript();
const blankHome = elementFor("transcript").outline();
threadsError = "permission denied";
app.state.projects = projectRows.map((row) => ({ ...row }));
app.state.sessions = existing;
await app.loadSessions();
check(
  "repainted the home state when the threads could not be read",
  blankHome.includes("Add a folder") &&
    !elementFor("transcript").outline().includes("Add a folder") &&
    elementFor("transcript").querySelectorAll(".recent-thread").length > 0 &&
    /Failed to load threads/.test(toastText()),
  `${blankHome} / ${elementFor("transcript").outline()} / ${status()}`,
);
threadsError = null;
await app.loadSessions();
// The picker the chip opens carries the same folders the sidebar draws, and
// picking one opens that project — which is also how a thread starts in it,
// since selecting a project clears the transcript for the next message.
app.state.session = null;
app.state.project = null;
app.resetTranscript();
el("projects-modal").hidden = true;
calls.length = 0;
el("project").onclick();
check(
  "opened the folder picker from the composer's chip",
  elementFor("projects-modal").hidden === false &&
    elementFor("project-list").children.length === projectRows.length &&
    calls.length === 0,
  `${elementFor("projects-modal").hidden} / ${elementFor("project-list").outline()}`,
);
check(
  "listed each folder by its name and its path",
  elementFor("project-list").outline().includes("oxide") &&
    elementFor("project-list").outline().includes("/tmp/elsewhere") &&
    elementFor("project-list").outline().includes("elsewhere"),
  elementFor("project-list").outline(),
);
// Escape puts it away like the app's other panels, which is where the picker's
// own id in the overlay list has to be.
document.fire("keydown", { key: "Escape" });
check("closed the picker on Escape", elementFor("projects-modal").hidden === true);
el("project").onclick();
elementFor("project-list").children[1].onclick();
await nextTick();
check(
  "opened the folder the picker named",
  app.state.project === projectRows[1].path &&
    elementFor("projects-modal").hidden === true &&
    elementFor("project-name").textContent === "elsewhere" &&
    !elementFor("project").classList.contains("unset"),
  `${app.state.project} / ${elementFor("project-name").textContent}`,
);
// Picking the project already open only puts the picker away: selecting it again
// would clear a transcript the reader did not ask to leave.
app.state.session = "6f3031b2beef";
calls.length = 0;
el("project").onclick();
elementFor("project-list").children[1].onclick();
await nextTick();
check(
  "left a folder that was already open alone",
  app.state.project === projectRows[1].path &&
    app.state.session === "6f3031b2beef" &&
    elementFor("projects-modal").hidden === true &&
    calls.length === 0,
  `${app.state.session} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
// The chip can be clicked before `list_projects` has answered, when there is
// still nothing to offer: the picker is repainted with the folders that arrive
// rather than left saying there are none until it is closed and opened again.
app.state.projects = [];
el("projects-modal").hidden = true;
el("project").onclick();
check(
  "offered no folders before the list had arrived",
  elementFor("project-list").outline().includes("No projects yet"),
  elementFor("project-list").outline(),
);
await app.loadProjects();
check(
  "filled the picker that was already open",
  elementFor("projects-modal").hidden === false &&
    elementFor("project-list").children.length === projectRows.length,
  `${elementFor("projects-modal").hidden} / ${elementFor("project-list").outline()}`,
);
el("projects-modal").hidden = true;
// A turn belongs to the thread it started in, and the window may move to another
// folder while it works: that conversation keeps its own record and its own
// transcript, which it goes on painting into, while the reader gets the folder
// they picked with a composer and a queue of its own.
app.state.project = projectRows[1].path;
app.state.session = "6f3031b2beef";
const folderRun = app.visibleThread();
folderRun.runProject = projectRows[1].path;
folderRun.runTitle = "Fix the sidebar";
folderRun.busy = true;
folderRun.runId = 91;
folderRun.elapsed = 0;
folderRun.pendingSends = [{
  prompt: "queued while running",
  attachments: [],
  showBubble: true,
}];
app.setBusy();
await emit("run-queued", { runId: folderRun.runId, waiting: 1, limit: 3 });
const queuedRows = () => [...elementFor("projects-tree").querySelectorAll(".session-item"),
  ...elementFor("projects-tree").querySelectorAll(".recent-session-item")]
  .filter((row) => row.dataset.session === folderRun.session);
check("marked a scheduled thread as waiting in both sidebar views",
  queuedRows().length === 2 && queuedRows().every((row) =>
    row.querySelector(".session-queued")?.getAttribute("aria-label") === "Waiting for an execution slot" &&
    !row.querySelector(".spinner")));
const waitingRow = queuedRows()[0];
await app.renderProjectsTree();
check("retained queued sidebar nodes on unchanged refresh", queuedRows()[0] === waitingRow);
await emit("run-admitted", { runId: folderRun.runId });
check("replaced the queue mark when the scheduler admitted a thread",
  queuedRows().length === 2 && queuedRows().every((row) =>
    row.querySelector(".spinner") && !row.querySelector(".session-queued")));
calls.length = 0;
el("project").onclick();
elementFor("project-list").children[0].onclick();
await nextTick();
check(
  "opened another folder under a running turn without losing its thread",
  app.state.project === projectRows[0].path &&
    app.state.session === null &&
    app.state.busy === false &&
    app.turnInThread("6f3031b2beef") === true &&
    app.state.pendingSends.length === 0 &&
    elementFor("details-panel").hidden === true &&
    elementFor("queue-list").hidden === true &&
    elementFor("run-banner").hidden === false &&
    elementFor("run-banner-text").textContent === "A turn is running in “Fix the sidebar”",
  `${app.state.project} / ${app.state.session} / ${app.state.busy} / ${app.turnInThread("6f3031b2beef")} / ${app.state.pendingSends.length} / ${elementFor("details-panel").hidden} / ${elementFor("queue-list").hidden} / ${elementFor("run-banner").hidden} / ${elementFor("run-banner-text").textContent}`,
);
// The composer in the new folder is idle, so it sends rather than offering the
// other thread's Stop: one corner per session, and this one has nothing running.
check(
  "offered Send in the folder whose own thread had no turn",
  elementFor("send").hidden === false &&
    elementFor("stop").hidden === true &&
    !document.body.classList.contains("running"),
  `${elementFor("send").hidden} / ${elementFor("stop").hidden} / ${document.body.className}`,
);
// A thread in another folder is the same switch by another door: opening it
// leaves the running thread alone, with the strip still saying which one it is.
calls.length = 0;
await app.selectSessionFromTree({ id: "fe0031b1", cwd: projectRows[0].path });
check(
  "resumed another folder's thread under it too",
  app.state.project === projectRows[0].path &&
    app.state.session === "fe0031b1" &&
    app.turnInThread("6f3031b2beef") === true &&
    calls.some(([name]) => name === "session_messages") &&
    /A turn is running in “Fix the sidebar”/.test(elementFor("run-banner-text").textContent),
  `${app.state.project} / ${app.state.session} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
// The strip is the way back to it, folder and all: the run's thread lives in the
// folder the window has left, so opening it goes there first and hands the
// transcript the run has been painting on the whole time back to the reader.
calls.length = 0;
el("run-banner").click();
await nextTick();
check(
  "went back to the run's own folder and thread from the strip",
  app.state.project === projectRows[1].path &&
    app.state.session === "6f3031b2beef" &&
    app.state.busy === true &&
    elementFor("run-banner").hidden === true &&
    elementFor("details-panel").hidden === false &&
    !calls.some(([name]) => name === "session_messages"),
  `${app.state.project} / ${app.state.session} / ${elementFor("run-banner").hidden} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
// A turn that ends while the reader is elsewhere leaves its thread held with the
// folder its work is in, and the strip keeps saying so — as one whose turn has
// finished — so the reply that arrived in the meantime is not something the
// reader has to notice on their own.
await app.selectProject({ name: "oxide", path: projectRows[0].path });
folderRun.pendingSends = [];
await emit("agent-end", { runId: 91, sessionId: "6f3031b2beef", project: projectRows[1].path });
await nextTick();
check(
  "offered a finished run's thread while the reader was in another folder",
  app.turnInThread("6f3031b2beef") === false &&
    elementFor("run-banner").hidden === false &&
    elementFor("run-banner-text").textContent === "A turn finished in “Fix the sidebar”",
  `${app.turnInThread("6f3031b2beef")} / ${elementFor("run-banner").hidden} / ${elementFor("run-banner-text").textContent}`,
);
// The thread is still one the window knows about, and one it knows the folder of:
// a row standing in for it carries that folder rather than the one on screen, so
// the store is never asked for a thread it has not got.
check(
  "listed a finished run's thread under the folder it belongs to",
  app
    .listedSessions()
    .some((session) => session.id === "6f3031b2beef" && session.cwd === projectRows[1].path),
  JSON.stringify(app.listedSessions().map((session) => `${session.id}@${session.cwd}`)),
);
calls.length = 0;
el("run-banner").click();
await nextTick();
check(
  "went back to a finished run's own folder from the strip",
  app.state.project === projectRows[1].path &&
    app.state.session === "6f3031b2beef" &&
    elementFor("run-banner").hidden === true,
  `${app.state.project} / ${app.state.session} / ${elementFor("run-banner").hidden}`,
);
// A run still in flight is left alone by a thread opened in another folder: the
// store is read for the thread the reader asked for, and the run's own goes on.
app.state.session = null;
folderRun.busy = true;
folderRun.runId = 92;
folderRun.unread = false;
await app.selectProject({ name: "oxide", path: projectRows[0].path });
calls.length = 0;
await app.selectSessionFromTree({ id: "fe0031b1", cwd: projectRows[0].path });
check(
  "resumed another folder's thread under it too",
  app.state.project === projectRows[0].path &&
    app.state.session === "fe0031b1" &&
    app.turnInThread("6f3031b2beef") === true &&
    calls.some(([name]) => name === "session_messages") &&
    /A turn is running in “Fix the sidebar”/.test(elementFor("run-banner-text").textContent),
  `${app.state.project} / ${app.state.session} / ${app.turnInThread("6f3031b2beef")} / ${elementFor("run-banner-text").textContent} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
folderRun.busy = false;
folderRun.runId = null;
folderRun.runTitle = "";
folderRun.runProject = null;
app.updateRunBanner();

// The sidebar's head is the way into a thread, and it never picks a folder for
// the reader: with nothing open it asks which one, with one open it starts the
// thread there, and a running turn owns the thread it is on.
app.state.project = null;
app.state.session = null;
el("projects-modal").hidden = true;
calls.length = 0;
await app.newChatFromSidebar();
check(
  "asked which folder to start in rather than choosing one",
  app.state.project === null &&
    elementFor("projects-modal").hidden === false &&
    calls.length === 0,
  `${app.state.project} / ${elementFor("projects-modal").hidden} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
check(
  "left `/new` to ask for a folder too",
  (await app.runSlashCommand("/new")) === true &&
    app.state.project === null &&
    elementFor("projects-modal").hidden === false,
  `${app.state.project} / ${elementFor("projects-modal").hidden}`,
);
el("projects-modal").hidden = true;
app.state.session = "6f3031b2beef";
app.state.project = projectRows[1].path;
calls.length = 0;
await app.newChatFromSidebar();
check(
  "started it in the folder on screen without re-selecting one",
  app.state.project === projectRows[1].path &&
    app.state.session === null &&
    !calls.some(([name]) => name === "project_info"),
  `${app.state.project} / ${app.state.session} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
app.state.session = "6f3031b2beef";
app.setBusy();
calls.length = 0;
await app.newChatFromSidebar();
check(
  "started a new thread while keeping the previous turn running",
  app.state.session === null &&
    app.state.project === projectRows[1].path &&
    app.threads.get("s:6f3031b2beef")?.busy === true,
  `${app.state.session} / ${JSON.stringify(calls.map(([name]) => name))} / ${status()}`,
);
app.setIdle();
const openedWith = app.state.projects;
app.state.projects = [];
app.state.project = null;
el("create-project-modal").hidden = true;
await app.newChatFromSidebar();
check(
  "offered to add a project when there is none to run in",
  elementFor("create-project-modal").hidden === false,
  String(elementFor("create-project-modal").hidden),
);
// Nothing to pick at all is the one case that cannot be answered by the picker,
// and every control that wants a folder gets the same dialog for it.
el("create-project-modal").hidden = true;
calls.length = 0;
await app.openModels();
check(
  "offered to add one from the model chip too",
  elementFor("create-project-modal").hidden === false &&
    elementFor("projects-modal").hidden === true &&
    calls.length === 0,
  `${elementFor("create-project-modal").hidden} / ${elementFor("projects-modal").hidden} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
el("create-project-modal").hidden = true;
app.state.projects = openedWith;

// A message with nowhere to run is answered by the picker rather than sent
// against the directory the app was launched in, and what was typed stays in the
// box while the folder is chosen. The model catalog is read from a project's own
// config, so it asks the same way.
el("prompt").value = "hello";
calls.length = 0;
await app.send();
check(
  "asked for a folder before sending a message",
  calls.length === 0 &&
    el("prompt").value === "hello" &&
    elementFor("projects-modal").hidden === false &&
    status() === "Select a project first.",
  `${status()} / ${el("prompt").value} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
// The folder is picked as the last step of that message rather than in place of
// it: what was typed and what was attached to it are still there to send, and
// only the transcript is the new project's. The model catalog is read from a
// project's own config, so its chip asks for the folder the same way.
calls.length = 0;
el("projects-modal").hidden = true;
await app.openModels();
check(
  "told the reader a model needs a folder first, and asked for one",
  calls.length === 0 &&
    elementFor("model-menu").hidden === true &&
    elementFor("projects-modal").hidden === false &&
    status() === "Select a project first.",
  `${status()} / ${elementFor("projects-modal").hidden} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
app.addAttachment("shot.png", "data:image/png;base64,iVBORw0KGgo=");
elementFor("project-list").children[0].onclick();
await nextTick();
check(
  "kept the message that was waiting for a folder",
  app.state.project === projectRows[0].path &&
    el("prompt").value === "hello" &&
    app.state.attachments.length === 1,
  `${app.state.project} / ${el("prompt").value} / ${app.state.attachments.length}`,
);
// Each folder keeps the text and attachments composed for it.
el("project").onclick();
elementFor("project-list").children[1].onclick();
await nextTick();
check(
  "gave another folder its own empty composer",
  app.state.project === projectRows[1].path &&
    app.visibleThread().project === projectRows[1].path &&
    el("prompt").value === "" &&
    app.state.attachments.length === 0,
  `${app.state.project} / ${app.state.attachments.length}`,
);
el("prompt").value = "";

// Back to what the sections below expect to start from — a project open on
// screen — rather than from a window that has just opened.
await app.pickProject(app.state.projects[0]);
check("restored a project's draft and attachments after switching back",
  el("prompt").value === "hello" && app.state.attachments.length === 1);
check(
  "opened the folder the picker named after that",
  app.state.project === projectRows[0].path &&
    elementFor("project-name").textContent === "oxide",
  `${app.state.project} / ${elementFor("project-name").textContent}`,
);

// The launch looks a provider's catalog up beside the window, so the answer
// lands after a folder has been opened and the window the model chip carries
// has already been read once. Only that window is read again: a full load of
// the folder's facts would hand back the level the folder remembers, which is
// the reader's own choice from the moment they pick one.
console.log("the window the launch's catalog answered with");
app.setIdle();
// What the section above left the composer on, put back at the end of this one:
// the level here is the check's own, not the composer's.
const catalogLevel = {
  reasoning: app.state.reasoning,
  picked: app.state.reasoningPicked,
};
app.state.reasoningPicked = false;
app.state.reasoning = "low";
projectInfo = {
  model: "deepseek-flash",
  contextWindow: 2000000,
  reasoning: "low",
  reasoningLevels: [],
  hasKey: true,
  trust: null,
};
app.state.contextWindow = 128000;
calls.length = 0;
await emit("model-catalog", {});
await nextTick();
check(
  "repainted the model chip with the window the catalog answered with",
  app.state.contextWindow === 2000000 &&
    elementFor("model").title === "model: deepseek-flash · 2.0M\nSwitch model",
  `${app.state.contextWindow} / ${elementFor("model").title}`,
);
// The level picked while that lookup was in flight is the one the next turn is
// sent with, so a background answer cannot take it back.
app.state.reasoningPicked = true;
app.state.reasoning = "high";
await emit("model-catalog", {});
await nextTick();
check(
  "left the level the reader picked while the lookup was in flight",
  app.state.reasoning === "high" && app.state.reasoningPicked === true,
  `${app.state.reasoning} / ${app.state.reasoningPicked}`,
);
projectInfo = null;
el("prompt").value = "carry on";
el("prompt").style.height = "200px";
calls.length = 0;
await app.send(false);
check("reset the expanded composer after sending", el("prompt").value === "" && el("prompt").style.height === "auto");
const carried = projectCalls("send_prompt");
check(
  "sent the next turn with that level rather than the folder's own",
  carried.length === 1 && carried[0][1].profile?.reasoning === "high",
  JSON.stringify(carried.map(([, args]) => args.profile)),
);
app.setIdle();
el("prompt").value = "";
app.state.reasoning = catalogLevel.reasoning;
app.state.reasoningPicked = catalogLevel.picked;

// ---------- worktrees ----------

// A worktree is another checkout of the project on its own branch. The picker
// lists the checkouts a task can happen in beside the folder itself, makes one
// from the name the reader types, and starts a thread there — so the checkout
// belongs to the task rather than being switched under a thread already open.
console.log("worktrees");
app.setIdle();
await app.selectProject({ name: "oxide", path: projectRows[0].path, id: projectRows[0].id });
await nextTick();
check(
  "listed the project's worktrees with the folder it runs in",
  app.state.worktrees.length === 1 &&
    app.state.worktrees[0].name === "fix-login-bug" &&
    app.state.worktree === null &&
    projectCalls("worktrees").some(([, args]) => args.project === projectRows[0].path),
  `${JSON.stringify(app.state.worktrees.map((entry) => entry.name))} / ${app.state.worktree}`,
);
check(
  "named the checkout inside the project details, and its own name when it is one",
  elementFor("worktree").title ===
    "Worktree\nRun a thread in a copy of the project on its own branch" &&
    elementFor("worktree").getAttribute("aria-label") === "Worktree" &&
    elementFor("worktree").classList.contains("active") === false &&
    elementFor("worktree").hidden === false &&
    elementFor("worktree-label").hidden === false &&
    elementFor("worktree-label").textContent === "Worktree",
  `${elementFor("worktree").title} / ${elementFor("worktree").getAttribute("aria-label")}`,
);
app.openWorktrees();
await nextTick();
check(
  "opened the picker on the folder and every worktree",
  elementFor("worktrees-modal").hidden === false &&
    elementFor("worktree-list").children.length === 2 &&
    elementFor("worktree-list").children[0].classList.contains("local") &&
    /Local checkout/.test(elementFor("worktree-list").children[0].outline()) &&
    /oxide\/fix-login-bug/.test(elementFor("worktree-list").children[1].outline()),
  elementFor("worktree-list").outline(),
);
// The row's remove control sits inside the row that selects the checkout, so a
// press on it removes the worktree rather than selecting what it was drawn on.
check(
  "kept the row's own remove control inside it",
  elementFor("worktree-list").children[1].querySelector(".worktree-remove") !== null,
  elementFor("worktree-list").children[1].outline(),
);
calls.length = 0;
app.selectWorktree(worktrees[0].path);
await nextTick();
const linkedGit = projectCalls("git_info");
check(
  "made the worktree the folder the next turn runs in",
  app.state.worktree === worktrees[0].path &&
    app.runFolder() === worktrees[0].path &&
    elementFor("worktrees-modal").hidden === true &&
    elementFor("worktree").classList.contains("active") === true &&
    elementFor("worktree").getAttribute("aria-label") === "worktree: fix-login-bug" &&
    elementFor("worktree-label").hidden === false &&
    elementFor("worktree-label").textContent === "fix-login-bug" &&
    linkedGit.length === 1 &&
    linkedGit[0][1].project === worktrees[0].path,
  `${app.state.worktree} / ${JSON.stringify(linkedGit.map(([, args]) => args.project))}`,
);
check(
  "named the checkout beside the thread's title",
  elementFor("thread-worktree").hidden === false &&
    /fix-login-bug/.test(elementFor("thread-worktree").outline()) &&
    /worktree fix-login-bug/i.test(String(elementFor("thread-worktree").title)),
  `${elementFor("thread-worktree").outline()} / ${elementFor("thread-worktree").title}`,
);
el("prompt").value = "fix the login form";
calls.length = 0;
await app.send(false);
const inWorktree = projectCalls("send_prompt");
check(
  "started the thread in that checkout rather than in the folder",
  inWorktree.length === 1 && inWorktree[0][1].project === worktrees[0].path,
  JSON.stringify(inWorktree.map(([, args]) => args.project)),
);
app.setIdle();

// A thread's own folder is where it is read back from and continued in, so a
// thread in a worktree takes the window's next message with it.
app.threads.delete("s:worktree-thread");
calls.length = 0;
await app.openSession({
  id: "worktree-thread",
  cwd: worktrees[0].path,
  project: projectRows[0].path,
  worktree: "fix-login-bug",
});
const readBack = projectCalls("session_messages");
check(
  "read a worktree thread out of the checkout it ran in",
  readBack.length === 1 &&
    readBack[0][1].project === worktrees[0].path &&
    app.state.worktree === worktrees[0].path,
  `${JSON.stringify(readBack.map(([, args]) => args.project))} / ${app.state.worktree}`,
);

const handoffId = app.state.session;
const moveLocal = app.handoffSession();
await nextTick();
elementFor("confirm-ok").click();
await moveLocal;
check("handed the same chat to Local", app.state.session === handoffId && app.state.worktree === null);
const moveBack = app.handoffSession();
await nextTick();
elementFor("confirm-ok").click();
await moveBack;
check("handed the same chat back to Worktree", app.state.session === handoffId && app.state.worktree === worktrees[0].path);
const giveBranch = app.createWorktreeBranch();
await nextTick();
elementFor("rename-input").value = "oxide/reviewed";
elementFor("rename-save").click();
await giveBranch;
check("created a branch without changing the chat", app.state.session === handoffId && app.state.worktrees[0].branch === "oxide/reviewed");
handoffError = "destination has uncommitted changes";
const refusedHandoff = app.handoffSession();
await nextTick();
elementFor("confirm-ok").click();
await refusedHandoff;
check("kept the chat in place when handoff was refused", app.state.session === handoffId && app.state.worktree === worktrees[0].path && /uncommitted changes/.test(toastText()));
handoffError = null;

// Making one from the reader's own name starts a thread in it.
app.selectWorktree(null);
await nextTick();
elementFor("worktree-name").value = "cache the tokens";
elementFor("worktree-base").value = "main";
elementFor("worktree-detached").checked = true;
elementFor("worktree-copy").checked = true;
calls.length = 0;
await app.createWorktree();
await nextTick();
const madeWorktree = projectCalls("create_worktree");
check(
  "made a worktree from the name that was typed",
  madeWorktree.length === 1 &&
    madeWorktree[0][1].name === "cache the tokens" &&
    madeWorktree[0][1].base === "main" &&
    madeWorktree[0][1].detached === true &&
    madeWorktree[0][1].copyChanges === true &&
    madeWorktree[0][1].source === projectRows[0].path &&
    madeWorktree[0][1].project === projectRows[0].path &&
    app.state.worktrees.some((entry) => entry.name === "cache-the-tokens") &&
    app.state.worktree === "/home/dev/Oxide/worktrees/9c1f/cache-the-tokens" &&
    elementFor("worktree-name").value === "",
  `${JSON.stringify(madeWorktree.map(([, args]) => args))} / ${app.state.worktree}`,
);
// A worktree that cannot be made is said where the reader asked for it, and the
// thread on screen keeps the checkout it was already running in.
worktreeCreateError = "not in a git repository";
elementFor("worktree-name").value = "nope";
calls.length = 0;
await app.createWorktree();
check(
  "reported a worktree it could not make without moving the thread",
  /Could not create the worktree: .*not in a git repository/.test(toastText()) &&
    app.state.worktree === "/home/dev/Oxide/worktrees/9c1f/cache-the-tokens",
  `${status()} / ${app.state.worktree}`,
);
worktreeCreateError = null;
elementFor("worktree-name").value = "";

// Removing one takes the checkout and leaves the branch, which is the work that
// was started there.
app.state.session = null;
app.state.worktree = worktrees[1].path;
app.state.session = "thread-in-removed-worktree";
const worktreeRemoval = app.removeWorktree(worktrees[1]);
await nextTick();
elementFor("confirm-ok").click();
await worktreeRemoval;
await nextTick();
check(
  "removed a worktree after asking, and left the checkout alone",
  projectCalls("remove_worktree").some(([, args]) => args.name === "cache-the-tokens") &&
    app.state.worktree === null &&
    app.state.session === null &&
    !app.state.worktrees.some((entry) => entry.name === "cache-the-tokens"),
  `${JSON.stringify(projectCalls("remove_worktree").map(([, args]) => args))} / ${app.state.worktree}`,
);
// A thread in a worktree is the project's thread: the sidebar lists it under
// that project, with the checkout on its row, rather than under a folder of its
// own named after the checkout.
threads = [
  ...threads,
  {
    id: "6f3031b2cafe",
    name: "Fix the login form",
    cwd: "/home/dev/Oxide/worktrees/9c1f/fix-login-bug",
    project: projectRows[0].path,
    worktree: "fix-login-bug",
    created_at: 1700000300,
    modified_at: 1700000300,
    message_count: 2,
    preview: "fix the login form",
    path: "/home/dev/Oxide/sessions/wt.jsonl",
  },
];
await app.loadSessions();
const wtRow = elementFor("projects-tree")
  .querySelectorAll(".session-item")
  .find((row) => /Fix the login form/.test(row.outline()));
check(
  "listed a worktree thread under its project with its checkout on the row",
  Boolean(wtRow) &&
    wtRow.querySelector(".session-worktree") !== null &&
    /worktree fix-login-bug/.test(String(wtRow.getAttribute("aria-description"))),
  wtRow ? `${wtRow.outline()} / ${wtRow.getAttribute("aria-description")}` : elementFor("projects-tree").outline(),
);
threads = threads.filter((thread) => thread.id !== "6f3031b2cafe");
await app.loadSessions();

// A missing listing must not redirect a worktree thread into the local tree.
const selectedWorktree = worktrees[0].path;
app.state.worktree = selectedWorktree;
worktrees = [];
calls.length = 0;
await app.loadWorktrees();
check(
  "kept the thread's checkout when the listing no longer names it",
  app.runFolder() === selectedWorktree && app.state.worktrees.length === 0,
  `${app.state.worktree} / ${app.state.worktrees.length}`,
);
await app.openSession({
  id: "missing-worktree-thread",
  cwd: selectedWorktree,
  project: projectRows[0].path,
  name: "Work in a missing checkout",
});
check(
  "resumed a worktree thread in its recorded checkout without a listing",
  app.runFolder() === selectedWorktree,
  app.runFolder(),
);
await nextTick();
check("read the changes dock from the resumed thread's checkout",
  projectCalls("repository_changes").at(-1)?.[1].project === selectedWorktree &&
    projectCalls("mcp_servers").at(-1)?.[1].project === selectedWorktree);
el("prompt").value = "keep working in that checkout";
calls.length = 0;
await app.send(false);
check(
  "sent the resumed thread to its checkout rather than the local folder",
  projectCalls("send_prompt")[0]?.[1].project === selectedWorktree,
  JSON.stringify(projectCalls("send_prompt")),
);
app.setIdle();
app.selectWorktree(null);
worktrees = [
  {
    name: "fix-login-bug",
    branch: "oxide/fix-login-bug",
    path: "/home/dev/Oxide/worktrees/9c1f/fix-login-bug",
    project: projectRows[0].path,
    created_at: 1700000100,
  },
];
await app.loadWorktrees();

// ---------- the composer's popovers ----------

// The listings are part of the composer rather than windows over the app: each
// is a sibling above `.composer` inside `.composer-wrap`, so it grows out of the
// composer's top edge and stays stuck to it.
console.log("popovers");
const shell = readFileSync(`${here}index.html`, "utf8");
// Comments come off the stylesheet before anything reads it: the checks below
// parse rules out of it, and a `{` or a `}` written in a comment shifts what the
// parse pairs up.
const sheet = readFileSync(`${here}style.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const shellAt = (needle) => shell.indexOf(needle);
const mainContent = shell.slice(shell.indexOf('<div class="main-content">'), shell.indexOf("</main>"));
check(
  "kept the conversation, summary and Changes under one header",
  mainContent.includes('class="conversation-pane"') &&
    mainContent.includes('id="transcript"') &&
    mainContent.includes('id="details-panel"') &&
    mainContent.includes('id="review-modal"') &&
    !mainContent.includes('class="topbar"') &&
    /\.main-content \{[^}]*display: flex;[^}]*min-height: 0;/.test(sheet),
);
const buttonFor = (id) => {
  const at = shell.indexOf(`id="${id}"`);
  if (at < 0) return "";
  return shell.slice(shell.lastIndexOf("<button", at), shell.indexOf("</button>", at));
};
check(
  "kept project and session pickers at the composer and MCP on its page",
  shellAt('class="composer-wrap"') < shellAt('id="projects-modal"') &&
    shellAt('id="customize-page"') < shellAt('id="mcps-modal"') &&
    shellAt('id="mcps-modal"') < shellAt('class="main"') &&
    shellAt('id="projects-modal"') < shellAt('id="sessions-modal"') &&
    shellAt('id="sessions-modal"') < shellAt('class="composer-strip"') &&
    shellAt('class="composer-strip"') < shellAt('id="composer"'),
  `${shellAt('id="projects-modal"')} / ${shellAt('id="mcps-modal"')} / ${shellAt('id="sessions-modal"')} / ${shellAt('class="composer-strip"')}`,
);
// The composer's own top row is a bar of its own — the strip — sitting on the
// box's own top edge the way Codex's composer carries its own row: it names
// where the turn runs, the folder the message goes to and the branch that folder
// is on, with the context reading that spend is measured against at the end of
// the row. It is read before anything is
// typed below it, and the folder carries words rather than a glyph, since with
// nothing open it is how a first thread starts. The app claims no machine: a
// folder on this computer is the one environment it has, so a readout saying so
// is a constant rather than a fact.
const strip = shell.slice(
  shell.indexOf('<div class="composer-strip">'),
  shell.indexOf('<div id="composer"'),
);
check(
  "put Codex's computer and project on the composer's own top row",
  !shell.includes('class="composer-head"') &&
    strip.includes('id="computer"') &&
    strip.includes("This computer") &&
    shell.indexOf('<button id="live-changes"') < shell.indexOf('<div class="composer-strip">') &&
    /<\/div>\s*<\/div>\s*$/.test(strip) &&
    strip.includes('id="project"') &&
    /<span id="project-name"[^>]*>[^<]+<\/span>/.test(strip) &&
    strip.includes('id="git-branch"') &&
    strip.includes('id="composer-facts"') &&
    !strip.includes('id="context-ring"') &&
    !strip.includes('id="settings"') &&
    shell.indexOf('<div class="composer-strip">') < shell.indexOf('<div id="composer"') &&
    shell.indexOf('<div id="composer"') < shell.indexOf('<div id="prompt"') &&
    shell.indexOf('id="project"') < shell.indexOf('id="attach"'),
  strip.slice(0, 420),
);
// The row's own facts are readouts rather than controls — the branch is a fact
// about the folder and the context reading is a reading — each with its words in a
// tooltip rather than a handler; the folder chip beside them is the row's one
// control, and the checkout the thread runs in is the other: the one fact about
// the folder that opens a picker, drawn as a fact rather than as a chip so it
// does not read as one of the message's own settings.
const facts = strip.slice(
  strip.indexOf('<div class="strip-facts">'),
  strip.lastIndexOf('        </div>'),
);
check(
  "put Codex's queued-message tray inside the composer",
  shell.includes('id="queue-list"') &&
    shellAt('id="composer"') < shellAt('id="queue-list"') &&
    shellAt('id="queue-list"') < shellAt('id="prompt"') &&
    !shell.includes('id="mode-bar"') &&
    /\.queued-messages \{/.test(sheet) &&
    /\.queued-message \{/.test(sheet),
  shell.slice(shellAt('id="composer"'), shellAt('id="prompt"') + 80),
);
// The box opens on two lines, so it reads as somewhere to write a message rather
// than as a one-line field, and it grows from there up to its own cap. The
// height of an empty box is the sheet's to give, since the page measures only
// what has been typed.
check(
  "gave the empty composer two lines to open in",
  /\.composer \.markdown-input \{[^}]*min-height: calc\(2lh \+ 12px\);[^}]*max-height: 220px;/.test(
    sheet,
  ),
  String(sheet.indexOf(".composer .markdown-input")),
);
check(
  "gave inline code Codex's highlighted pill",
  /:is\(\.msg \.body, \.markdown-input\) code \{[^}]*background: color-mix\(in srgb, var\(--text\) 12%, transparent\);[^}]*padding: 2px 4px;[^}]*border-radius: 4px;[^}]*font-size: inherit;/.test(
    sheet,
  ),
  String(sheet.indexOf(":is(.msg .body, .markdown-input) code")),
);
check(
  "kept the composer's Markdown selection and heading scale explicit",
  /\.markdown-input::selection,[^{]*\.markdown-input \*::selection \{[^}]*background: color-mix\(in srgb, var\(--accent\) 28%, transparent\);[^}]*color: inherit;/.test(sheet) &&
    /:is\(\.msg \.body, \.markdown-input\) h1 \{ font-size: 2em; \}/.test(sheet) &&
    /:is\(\.msg \.body, \.markdown-input\) h6 \{ font-size: 0\.67em; \}/.test(sheet),
  String(sheet.indexOf(".markdown-input::selection")),
);
check(
  "left the row's own readouts without handlers",
  facts.includes('<span id="git"') &&
    !/id="(git|context-ring)"[^>]*onclick/.test(facts) &&
    /id="git"[^>]*hidden/.test(facts) &&
    /id="context-ring"[^>]*hidden/.test(shell) &&
    /<button[^>]*id="project"/.test(facts) &&
    /<button[^>]*id="work-item"/.test(facts) &&
    /id="work-item"[^>]*aria-haspopup="dialog"/.test(facts) &&
    /id="work-item"[^>]*aria-controls="work-item-modal"/.test(facts) &&
    /<button[^>]*id="worktree"/.test(facts) &&
    /id="worktree"[^>]*aria-haspopup="dialog"/.test(facts) &&
    /id="worktree"[^>]*aria-controls="worktrees-modal"/.test(facts) &&
    !/id="worktree"/.test(
      shell.slice(shellAt('class="composer-left"'), shellAt('class="composer-right"')),
    ) &&
    (facts.match(/<button/g) || []).length === 3 &&
    (strip.match(/<button/g) || []).length === 3,
  facts.slice(0, 420),
);
// The work-item and checkout controls remain available without crowding
// Codex's new-chat row: they sit inside the project details popup and keep
// their existing semantics while the trigger stays in the strip.
check(
  "kept the checkout and work item inside the project details menu",
  /\.composer-facts \{[^}]*position: relative/s.test(sheet) &&
    /\.composer-facts-menu \{[^}]*bottom: calc\(100% \+ 10px\);[^}]*width: 230px/s.test(sheet) &&
    /\.composer-facts-menu \.fact-button \{[^}]*width: 100%;[^}]*margin: 0;/s.test(sheet) &&
    /#worktree-label \{[^}]*text-overflow: ellipsis;/s.test(sheet) &&
    source.includes('name.textContent = entry ? entry.name : t("composer.worktree", "Worktree")'),
  sheet.slice(sheet.indexOf(".composer-facts {"), sheet.indexOf(".composer-facts {") + 260),
);
// The context reading ends the row, held there by the totals that share it: what
// the chat has spent takes the row's own auto margin and the reading rides after
// it, which is the group the reader compares. The arc escalates through the same
// two thresholds the terminal's footer colors its own percentage by: dim on its
// own, the theme's amber past 70% and its error color past 90%. The percent beside
// the arc is part of that one reading rather than a second one, so the totals do
// not spell it out as well.
check(
  "kept the context reading at the row's end, in the color of the level",
  /\n\.context-ring \{[^}]*display: inline-flex;/.test(sheet) &&
    !/\n\.context-ring \{[^}]*margin-left: auto;/.test(sheet) &&
    !/\.composer-strip #usage/.test(sheet) &&
    !/\.strip-end/.test(`${shell}\n${sheet}`) &&
    shellAt('id="usage"') < shellAt('id="context-percent"') &&
    !strip.includes('id="usage"') &&
    shellAt('id="reasoning-value"') < shellAt('id="usage"') &&
    !strip.includes('id="context-percent"') &&
    shellAt('id="reasoning-value"') < shellAt('id="context-ring"') &&
    shellAt('id="context-percent"') < shellAt('id="stop"') &&
    !/bits\.push\(`ctx \$\{/.test(source) &&
    /\.context-ring\[data-level="warn"\] \{ color: var\(--tool\); \}/.test(sheet) &&
    /\.context-ring\[data-level="high"\] \{ color: var\(--error\); \}/.test(sheet),
  sheet.slice(sheet.indexOf("\n.context-ring {"), sheet.indexOf("\n.context-ring {") + 200),
);
// The window's own status is a badge at the end of the composer's own row: an
// icon for the state, with the words beside it only when there are words to read
// — `Ready` is the icon's tooltip. What the chat has spent is not this row's any
// more: the row belongs to the turn and its controls, while the totals read out
// the chat and sit beside the context reading they are measured against.
const badgeRow = shell.slice(shellAt('id="status"'), shellAt('id="send"'));
check(
  "shipped the status badge in the composer's own row",
  shellAt('class="composer-strip"') < shellAt('id="status"') &&
    badgeRow.includes('id="usage"') &&
    shellAt('id="status"') < shellAt('id="send"') &&
    !shell.includes('id="status-icon"') &&
    /id="status"[^>]*role="status"/.test(badgeRow),
  badgeRow.slice(0, 320),
);
// Idle notices use the badge; Stop stays a square icon during a turn.
check(
  "drew the badge's states in the window's own chrome",
  /\.status \{[^}]*color: var\(--faint\);[^}]*font-size: 11.5px;/.test(sheet) &&
    /\.status\[data-level="error"\] \{ color: var\(--error\); \}/.test(sheet) &&
    /#stop\.run-control \{[^}]*width: 30px;/.test(sheet) &&
    /#usage \{[^}]*color: var\(--faint\); font-size: 11.5px;/.test(sheet),
  sheet.slice(sheet.indexOf(".status {"), sheet.indexOf(".status {") + 220),
);
// The row is one line of facts and readings, however long the folder's own names
// are: each fact keeps the room it needs and none of them wraps, while the branch
// — the name that can be arbitrarily long — is the one that gives way, cut with an
// ellipsis and clipped with its glyph when there is nothing left for it, so a
// squeezed row leaves neither a second line nor a stray mark.
check(
  "held the row to one line, with the branch the fact that gives way",
  /\.fact \{[^}]*flex: none;[^}]*white-space: nowrap;/.test(sheet) &&
    /#usage \{[^}]*white-space: nowrap;/.test(sheet) &&
    /#status-text \{[^}]*max-width: 180px;[^}]*text-overflow: ellipsis;/.test(sheet) &&
    /#git \{ flex: 0 3 auto; overflow: hidden; \}/.test(sheet) &&
    /#git-branch \{[^}]*min-width: 0;[^}]*text-overflow: ellipsis;/.test(sheet),
  sheet.slice(sheet.indexOf("#git {"), sheet.indexOf("#git {") + 200),
);
// The row is chrome about the turn rather than a word from the conversation, so it
// wears the window's dim tone and its small size — the tone the status line it
// replaced carried, which the row would otherwise inherit from the box as a
// message's own text, leaving `Ready` and the totals reading as something the
// reply said.
check(
  "kept the row in the window's own dim text",
  /\.composer-strip \{[^}]*color: var\(--faint\);[^}]*font-size: 11.5px;/.test(sheet) &&
    /\.fact \{[^}]*color: var\(--faint\);[^}]*font-size: 11.5px;/.test(sheet),
  sheet.slice(sheet.indexOf(".composer-strip {"), sheet.indexOf(".composer-strip {") + 200),
);
// The row and the input share the card's full width and outer radius: the row
// rounds the top, the input squares its own top while the row is present, and
// the shared edge between them is the only seam. Its separate surface still
// makes it read as a bar rather than a line of the message.
check(
  "joined the top row and input into one continuous rounded outline",
  /\.composer-strip \{[^}]*width: 100%;[^}]*max-width: 780px;[^}]*margin: 0 auto;[^}]*background: var\(--panel-2\);[^}]*border: 1px solid var\(--border\);[^}]*border-bottom: none;[^}]*border-radius: 20px 20px 0 0;/.test(
    sheet,
  ) &&
    /\.composer \{[^}]*max-width: 780px;[^}]*margin: 0 auto;[^}]*border-radius: 0 0 20px 20px;/.test(sheet),
  sheet.slice(sheet.indexOf(".composer-strip {"), sheet.indexOf(".composer-strip {") + 260),
);
// The bar carries no control of its own: the window's settings live in the
// settings sheet the navigation rail opens, so the bar is the folder's chip and
// the folder's facts, and nothing else to press. What is pinned is the bar
// itself — the sheet is a surface of its own, reached from the foot and from
// `⌘,`, and none of its controls belong in this row.
const composerStrip = shell.slice(
  shell.indexOf('class="composer-strip"'),
  shell.indexOf('class="composer"'),
);
const stripButtons = [...composerStrip.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
check(
  "kept the new-chat row down to the project selector and its overflow",
  stripButtons.join(",") === "project,work-item,worktree" &&
    !/settings-/.test(composerStrip) &&
    !/SETTINGS_ROWS|toggleSettings/.test(source),
  stripButtons.join(",") || composerStrip.slice(0, 120),
);
check(
  "gave the project selector a marker of its own rather than the app's empty state",
  source.includes('el("project").classList.toggle("unset", !open)') &&
    !/el\("project"\)\.classList\.toggle\("empty"/.test(source) &&
    /\.project-selector\.unset \{/.test(sheet) &&
    /\.empty \{[^}]*margin: auto;/.test(sheet),
  `${source.indexOf('classList.toggle("unset", !open)')} / ${sheet.indexOf(".project-selector.unset")}`,
);
// A project is not selected for the reader on the way in, so the box a message
// is typed into is not gated behind one in the markup either.
check(
  "shipped the composer ready to type in",
  /<div id="prompt"/.test(shell) && /<div id="prompt"[^>]*contenteditable="true"/.test(shell),
  shell.slice(shell.indexOf('<div id="prompt"'), shell.indexOf('<div id="prompt"') + 120),
);
check(
  "left the popovers out of the overlays",
  !/<div id="(projects|mcps|sessions)-modal" class="overlay"/.test(shell),
);
for (const [id, label] of [
  ["projects-add", "New project"],
  ["projects-close", "Close"],
  ["mcps-refresh", "Recheck the servers"],
  ["mcps-close", "Close"],
  ["sessions-new", "New thread"],
  ["sessions-close", "Close"],
]) {
  const button = buttonFor(id);
  check(
    `kept ${id} labelled and accessible`,
    // The words are in the tooltip rather than the button: the label exactly,
    // then either the line break a second hint follows or the closing quote.
    new RegExp(`title="${label}(&#10;|")`).test(button) &&
      button.includes(`aria-label="${label}"`) &&
      button.includes("<svg"),
    button,
  );
}
// The review's head carries glyphs like the rest of the chrome: the two that
// walk the turn's files, and the one that closes it — the extension's own close
// in its own class, drawn from the same path.
check(
  "drew the review's head as glyphs",
  ["review-refresh", "review-close"].every(
    (id) => buttonFor(id).includes("<svg") && /<\/svg>$/.test(buttonFor(id)),
  ),
  `${buttonFor("review-refresh")} / ${buttonFor("review-close")}`,
);

const railUtilities = shell.slice(shellAt('class="rail-utilities"'), shellAt('id="sidebar-resizer"'));
const composerLeft = shell.slice(shellAt('class="composer-left"'), shellAt('class="composer-right"'));
const idsIn = (markup) => (markup.match(/id="[a-z-]+"/g) || []).join(" ");
check(
  "kept settings in the rail and message controls in the composer",
  railUtilities.includes('id="settings"') &&
    !/id="(connect|trust|permissions|help)"/.test(railUtilities) &&
    ["connect", "trust", "permissions", "help"].every((id) =>
      composerLeft.includes(`id="${id}"`),
    ) &&
    shellAt('id="model"') > shellAt('id="connect"'),
  `rail: ${idsIn(railUtilities)} · composer: ${idsIn(composerLeft)}`,
);
const railNavigation = shell.slice(shellAt('class="navigation-rail"'), shellAt('class="rail-utilities"'));
check(
  "placed Codex's labeled destinations in one sidebar",
  ["new-chat", "rail-plugins", "rail-more"].every((id, index, ids) =>
    index === 0 ||
    railNavigation.indexOf(`id="${ids[index - 1]}"`) < railNavigation.indexOf(`id="${id}"`),
  ) &&
    !/id="rail-(projects|review|worktrees|customize)"|class="rail-divider"/.test(railNavigation),
  idsIn(railNavigation),
);
check(
  "matched Codex's sidebar width, row gutter, selected project and footer label",
  /\.topbar-leading \{ flex-basis: calc\(var\(--sidebar-width, 320px\)/.test(sheet) &&
    /\.sidebar \{\s*width: 320px;/.test(sheet) &&
    /\.projects-tree \{ padding: 0 8px 12px 8px; \}/.test(sheet) &&
    /\.project-item\.active \{ background: var\(--panel-3\); \}/.test(sheet) &&
    /\.project-item\.active \.name \{ font-weight: 500; \}/.test(sheet) &&
    railUtilities.includes('data-i18n="settings.title">Settings</span>') &&
    /\.rail-utilities \.rail-button \{[^}]*width: 100%;/.test(sheet) &&
    sheet.slice(sheet.lastIndexOf(".topbar {")).includes("border-bottom: 0;") &&
    /:root \{ --rail-width: 0px; \}/.test(sheet) &&
    /\.topbar-leading \{ flex-basis: calc\(var\(--sidebar-width, 320px\) \+ var\(--rail-width\) \+ 6px\)/.test(sheet) &&
    /body \{ grid-template-columns: var\(--rail-width\) auto 7px minmax\(0, 1fr\); \}/.test(sheet),
  sheet.slice(sheet.lastIndexOf(".sidebar {"), sheet.lastIndexOf(".sidebar {") + 80),
);
check(
  "drew Codex's activity bell and Plugins mark",
  buttonFor("filter-chats").includes("M5 17V10a7 7 0 0 1 14 0v7l2 2H3ZM10 22h4") &&
    buttonFor("rail-plugins").includes("M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"),
);
check(
  "kept Code Review, Projects and Plugins in the command menu",
  ["code-review", "projects", "plugins"].every((id) => app.commandActions().some((action) => action.id === id)),
  app.commandActions().map((action) => action.id).join(" "),
);
check(
  "pinned Settings to the rail footer without duplicate chat exits",
  /\.rail-utilities \{[^}]*margin-top: auto;/.test(sheet) &&
    shellAt('<aside class="sidebar">') < shellAt('class="navigation-rail"') &&
    !shell.includes('id="customize-chat"') &&
    !shell.includes('id="settings-close"') &&
    !shell.includes("Back to chat"),
);
check(
  "removed the separate icon rail and its divider",
  /\.sidebar-resizer \{[^}]*border: 0;/.test(sheet) &&
    /\.navigation-rail \{[^}]*border-right: 0;/.test(
      sheet.slice(sheet.lastIndexOf(".navigation-rail {")),
    ) &&
    /\.topbar-content \{[^}]*border-left: 0;/.test(sheet),
);
check(
  "kept update access above Settings in the rail utilities",
  ["theme", "language", "update"].every((id) => !railUtilities.includes(`id="${id}"`)) &&
    railUtilities.includes('id="rail-update"') &&
    railUtilities.indexOf('id="rail-update"') < railUtilities.indexOf('id="settings"') &&
    buttonFor("rail-update").includes("hidden") &&
    buttonFor("rail-update").includes('aria-haspopup="dialog"') &&
    buttonFor("rail-update").includes('class="rail-update-dot"') &&
    !buttonFor("rail-update").includes("rail-update-icon") &&
    railUtilities.includes('id="settings"') && buttonFor("settings").includes('class="rail-button"') && !shell.includes('class="sidebar-foot"') && !shell.includes('id="rail-settings"'),
  idsIn(railUtilities),
);
check(
  "kept tools together before the visible approvals control",
  ["attach", "composer-tools", "connect", "trust", "agents", "help", "permissions"].every((id, index, ids) =>
    index === 0 || composerLeft.indexOf(`id="${ids[index - 1]}"`) < composerLeft.indexOf(`id="${id}"`),
  ),
  idsIn(composerLeft),
);
// Utility controls stay icon-only; model and reasoning expose their values.
for (const [id, title, label] of [
  ["attach", "Attach files (images, PDFs, text or code; drop or paste files here)", "Attach files"],
  ["connect", "Connect a provider", "Connect a provider"],
  ["trust", "Project access", "Project access"],
  ["permissions", "Tool approvals", "Tool approvals"],
  ["help", "Keyboard shortcuts", "Keyboard shortcuts"],
]) {
  const button = buttonFor(id);
  check(
    `kept ${id} labelled and accessible`,
    button.includes('class="chip chip-icon"') &&
      button.includes(`title="${title}"`) &&
      button.includes(`aria-label="${label}"`) &&
      button.includes("<svg") &&
      (id === "attach" ? /<\/svg>$/.test(button) : button.includes("<span")),
    button,
  );
}
const footerSource = readFileSync(
  new URL("../../editors/vscode/src/core/footer.ts", import.meta.url),
  "utf8",
);

check(
  "showed the current model and effort in one capsule beside the action",
  buttonFor("model").includes('id="model-value"') &&
    buttonFor("model").includes('id="reasoning-value"') &&
    !buttonFor("model").includes("selector-caret") && !shell.includes('id="effort"') &&
    !shell.includes('id="reasoning"') &&
    shellAt('id="model"') > shellAt('class="composer-right"') &&
    shellAt('id="model"') < shellAt('id="stop"') &&
    elementFor("model-value").textContent === "DeepSeek Flash" &&
    elementFor("reasoning-value").textContent === "Auto",
  `${elementFor("model-value").textContent} · ${elementFor("reasoning-value").textContent}`,
);
check(
  "sized an icon chip a circle of the row's own height, its glyph centered",
  /\.chip-icon \{[^}]*display: inline-flex;[^}]*align-items: center;[^}]*justify-content: center;[^}]*\}/.test(
    sheet,
  ),
  String(sheet.indexOf(".chip-icon")),
);
// The trust control is a glyph now, so the color is the only thing that can say
// which decision is saved for this project.
check(
  "wore the accent on the trusted project's control",
  /\.chip\.active \{[^}]*color: var\(--accent\);[^}]*\}/.test(sheet),
  String(sheet.indexOf(".chip.active")),
);
// A glyph a control wears in both this window and the VS Code panel is the
// same path in both, held verbatim here beside the extension's own sources: a
// control drawn one way in the panel and another in this window fails the check
// instead of drifting quietly. The rest of the window's drawings come from the
// shared `crates/desktop/ui/app.js` table.
const extensionIcons = [
  readFileSync(new URL("../../editors/vscode/src/chatView.ts", import.meta.url), "utf8"),
  readFileSync(new URL("../../editors/vscode/media/main.js", import.meta.url), "utf8"),
].join("\n");
const sharedGlyphs = {
  attach:
    "M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48",
  refresh: "M20.49 15a9 9 0 1 1-2.12-9.36L23 10",
  close: "M18 6 6 18M6 6l12 12",
  power: "M18.36 6.64a9 9 0 1 1-12.73 0",
};
const windowSources = `${shell}\n${source}`;
for (const [name, path] of Object.entries(sharedGlyphs)) {
  const inExtension = extensionIcons.includes(path);
  const inWindow = windowSources.includes(path);
  check(
    `drew ${name} the way the VS Code extension does`,
    inExtension && inWindow,
    `extension: ${inExtension} · window: ${inWindow}`,
  );
}
// The shell's controls are held to the page's one table by name: a button that
// keeps a look-alike after the table moves on fails here rather than in a
// screenshot.
check("kept the disabled Send button visible as a circle",
  /\.send:disabled\s*\{[^}]*opacity:\s*1;[^}]*border-radius:\s*50%;[^}]*background:\s*var\(--panel-3\)/.test(sheet));
const shellGlyphs = {
  "nav-back": "back",
  "nav-forward": "forward",
  "sidebar-toggle": "sidebar",
  "rail-update": "update",
  settings: "settings",
  "window-commands": "more",
  "changes-toggle": "changes",
  "editor-toggle": "code",
  "details-toggle": "details",
  "new-tab": "plus",
  "search-chats": "search",
  "new-chat": "pencil",
  "create-project-btn-tree": "plus",
  "find-prev": "arrow-up",
  "find-next": "arrow-down",
  "find-close": "close",
  "jump-latest": "arrow-down",
  project: "folder",
  git: "branch",
  worktree: "worktree",
  attach: "paperclip",
  connect: "globe",
  trust: "lock",
  agents: "chat",
  help: "keyboard",
  permissions: "lock",
  stop: "square",
  send: "arrow-up",
  "review-close": "close",
  "review-fullscreen": "fullscreen",
  "review-refresh": "activity",
  "editor-files-toggle": "folder",
  "editor-fullscreen": "fullscreen",
  "editor-close": "close",
  "details-more": "more",
  "details-add-source": "plus",
  "sources-close": "close",
  "projects-add": "plus",
  "projects-close": "close",
  "sessions-new": "plus",
  "sessions-close": "close",
  "create-project-close": "close",
  "settings-tab-general": "settings",
  "settings-tab-appearance": "image",
  "settings-tab-notifications": "bell",
  "settings-open-mcps": "globe",
  "settings-open-plugins": "customize",
  "settings-open-skills": "chat",
  "settings-tab-keyboard": "keyboard",
};
const shellGlyph = (id) => {
  const at = shell.indexOf(`id="${id}"`);
  const open = at < 0 ? -1 : shell.indexOf("<svg", at);
  const shut = open < 0 ? -1 : shell.indexOf("</svg>", open);
  if (shut < 0) return null;
  const tag = shell.slice(open, shell.indexOf(">", open) + 1);
  return { tag, body: shell.slice(shell.indexOf(">", open) + 1, shut) };
};
for (const [id, name] of Object.entries(shellGlyphs)) {
  const glyph = shellGlyph(id);
  check(
    `drew ${id} from the shared glyph table`,
    glyph !== null &&
      glyph.body === app.GLYPHS[name] &&
      /viewBox="0 0 24 24"/.test(glyph.tag) &&
      /fill="none" stroke="currentColor" stroke-width="1.6"/.test(glyph.tag) &&
      /stroke-linecap="round" stroke-linejoin="round"/.test(glyph.tag),
    glyph === null ? "no glyph" : glyph.tag,
  );
}
// The rest of the window's own art — the drawings that belong to this app rather
// than to both front-ends: the mark the app signs an answer with, the status
// badge, and the refresh, trash, Undo and Power the native table has no mark
// for. Each is held in `ICONS` and sized by the sheet, and each of the two
// `sharedGlyphs` it also uses is the panel's own path rather than a look-alike.
//
// The home state's four suggestions are the page a new window opens on, so the
// panel's own copy of them is held beside this one: the same words in both
// front-ends, checked rather than trusted to stay in step.
for (const suggestion of SUGGESTIONS) {
  check(
    `offered the panel “${suggestion}” to start from`,
    extensionIcons.includes(suggestion),
    suggestion,
  );
}
const windowGlyphs = {
  folder:
    "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
  file: "M14 3H7a2 2 0 0 0-2 2v14",
  caret: "m6 9 6 6 6-6",
  check: "m5.5 12.5 4.2 4.2 8.8-9",
  plus: "M12 5v14M5 12h14",
  close: sharedGlyphs.close,
  power: sharedGlyphs.power,
};
for (const [name, path] of Object.entries(windowGlyphs)) {
  check(
    `drew ${name} from the app's own set`,
    String(app.ICONS[name]).includes(path),
    String(app.ICONS[name]),
  );
}
// The mark is one drawing in every place it is worn: the same four polygons the
// extension's glyph carries, at the same three colours, so the dock icon, the
// home state and the panel cannot drift apart. Both coloured halves are pinned
// beside the rim, since merging them back into one diamond would keep every
// colour and lose the split that is the mark's whole idea.
const brandMarkSvg = readFileSync(
  new URL("../../editors/vscode/media/oxide.svg", import.meta.url),
  "utf8",
);
const polygonsOf = (markup) =>
  [...String(markup).matchAll(/<polygon points="([^"]+)" fill="([^"]+)"/g)]
    .map((match) => `${(match[1].match(/-?[\d.]+/g) || []).map(Number).join(",")}|${match[2]}`)
    .sort();
const windowMark = polygonsOf(app.ICONS.mark);
check(
  "drew the app's mark the way the icons and the extension draw it",
  windowMark.length === 4 && windowMark.join(" ") === polygonsOf(brandMarkSvg).join(" "),
  `${windowMark.join(" ")} · ${polygonsOf(brandMarkSvg).join(" ")}`,
);
check(
  "wore the mark's own colours rather than the accent",
  ["#cb7c5e", "#7775e0", "#1b1b1b"].every((colour) => String(app.ICONS.mark).includes(colour)) &&
    !/fill="currentColor"/.test(String(app.ICONS.mark)),
  String(app.ICONS.mark),
);
// Both home layouts follow the composer's reading column, and the
// selected-project prompts are two rows of two rather than filling three then one.
check(
  "matched the welcome and composer widths",
  /\.welcome \{[^}]*max-width: 750px;/.test(sheet) &&
    /\.welcome-project \{ max-width: 750px; \}/.test(sheet) &&
    /\.composer \{[^}]*max-width: 750px;/.test(sheet) &&
    /\.composer-strip \{[^}]*max-width: 750px;/.test(sheet) &&
    /\.details-pane \{ position: relative; flex: 0 0 310px;/.test(sheet),
  sheet.slice(sheet.lastIndexOf(".welcome {"), sheet.lastIndexOf(".welcome {") + 160),
);
check(
  "kept the welcome introduction compact and centred",
  /\.welcome-stage \{[^}]*flex-direction: column;[^}]*align-items: center;[^}]*text-align: center;/.test(
    sheet,
  ) &&
    /\.welcome h1 \{[^}]*font-size: clamp\(26px, 3vw, 34px\);/.test(sheet),
  sheet.slice(sheet.indexOf(".welcome-stage {"), sheet.indexOf(".welcome-stage {") + 260),
);
check(
  "laid the selected-project suggestions out two to a line",
  /\.welcome-project \.suggestions \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/.test(
    sheet,
  ),
  sheet.slice(sheet.indexOf(".welcome-project .suggestions {"), sheet.indexOf(".welcome-project .suggestions {") + 220),
);
check(
  "kept the selected-project welcome separate from its shortcut rows",
  /\.welcome-project-link \{[^}]*display: grid;/.test(sheet) &&
    !/\.welcome-project\s*\{[^}]*display:\s*grid/.test(sheet),
  sheet.slice(sheet.indexOf(".welcome-project-link {"), sheet.indexOf(".welcome-project-link {") + 180),
);
// A control wears a drawing, never a character. These are the characters the
// window's controls used to be typed as — a `✕` for a row's delete, a `📁` for a
// project, a `✓` for a check — and a character is whatever shape and size the
// machine's own font gives it, which is how an emoji folder ended up beside the
// composer's stroked paperclip. Each is a path in `ICONS` instead, and one
// coming back is what this fails on.
const typedGlyphs = ["📁", "📄", "＋", "✕", "×", "◆", "✓", "▾", "▸"];
// Two marks in this window are still typed, and are meant to be: both are text
// in the panel's own webview, so drawing them here would make the two front-ends
// read the same state two ways — the divergence this check exists to catch
// rather than an instance of it. `✔`/`✖` is what a tool card's state reads as,
// and `media/main.js` picks between those same two characters. The rest are text
// for the same reason: `☐`/`☑` are an assistant's task markers in this window's
// Markdown and in the panel's, `✦` marks a thinking block the way the terminal's
// renderer does, and `·` is the separator a line of derived facts is joined
// with. A mark in a line of text is not a control's drawing. The four modifier
// symbols belong here too, and only here: a shortcut is named in a line of text
// — `⌘⇧T`, the hint beside a command — exactly as the terminal names it, and a
// binding is whatever the reader recorded, so the letter beside it comes from
// the machine's font either way.
const textCharacters = ["·", "⇧", "⌃", "⌘", "⌥", "☐", "☑", "✔", "✖", "✦"];
const sharedCharacters = ["✔", "✖", "☐", "☑"];
// So the characters the window's own strings wear are pinned rather than
// sampled: a control wearing a character is caught whichever one it is, not only
// the nine this pass replaced. What counts is a character written as a string
// of its own (a `"✖"` or a `"⌘"`), since that is a mark standing in for a
// drawing; the same character inside a longer string is prose, an em dash or an
// ellipsis in a sentence. Successful tool rows are quiet, so check marks stay a
// shared text character rather than being forced into every renderer.
const standaloneCharacters = [
  ...new Set(
    [...source.matchAll(/"([^"\n]{1,3})"/g)]
      .flatMap((match) => [...match[1]])
      .filter((character) => character.codePointAt(0) > 126),
  ),
].sort();
check(
  "left no control wearing a character where a glyph belongs",
  typedGlyphs.every((character) => !source.includes(`"${character}"`)),
  typedGlyphs.filter((character) => source.includes(`"${character}"`)).join(" "),
);
check(
  "typed only the characters the panel types",
  standaloneCharacters.every((character) => textCharacters.includes(character)) &&
    sharedCharacters
      .filter((character) => standaloneCharacters.includes(character))
      .every((character) => extensionIcons.includes(`"${character}"`)),
  `${standaloneCharacters.join("")} / panel ${
    sharedCharacters.filter((character) => extensionIcons.includes(`"${character}"`)).length
  }/${sharedCharacters.length}`,
);
// A clickable control is visible and accepts the pointer before the reader
// moves over it. Revealing a control on hover makes the first press feel like
// it only revealed the thing whose click was meant to answer it.
const sheetRules = [...sheet.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selectors, body]) => [
  selectors.trim(),
  body,
]);
const sidebarActionRule = (selectors) =>
  /\.row-(?:add|more|thread-action|thread-more)|\.session-pull|\.recent-pull|\.projects-actions/.test(selectors);
const runningActionRule = (selectors) =>
  /\.(?:session-actions\.has-run|recent-session-item\.running) \.row-thread-action/.test(selectors);
const inertSidebarActionSurface = (selectors, body) =>
  selectors.includes(".project-item::after") &&
  selectors.includes(".session-item::after") &&
  /pointer-events:\s*none/.test(body);
const hidesPullStatusForRowActions = (selectors, body) =>
  selectors.includes(".session-item:hover .session-pull") &&
  /(^|[;\s])opacity:\s*0(?:[;\s]|$)/.test(body) &&
  /pointer-events:\s*none/.test(body);
const hidesEarlierMessageActions = (selectors, body) =>
  /\.message-actions/.test(selectors) &&
  /opacity:\s*0/.test(body) &&
  /pointer-events:\s*none/.test(body);
const hiddenAtRest = (body) =>
  /(^|[;\s])opacity:\s*0(?:[;\s]|$)/.test(body) ||
  /display:\s*none/.test(body) ||
  /visibility:\s*hidden/.test(body);
const restingBody = (selectors) =>
  sheetRules
    .filter(([each]) => each === selectors.replace(/:hover|:focus(-within|-visible)?/g, "").trim())
    .map(([, body]) => body)
    .join(";");
const hiddenUntilPointedAt = sheetRules
  .filter(([selectors]) => /:hover|:focus/.test(selectors))
  .filter(([selectors]) => !runningActionRule(selectors))
  .filter(([selectors]) => hiddenAtRest(restingBody(selectors)))
  .map(([selectors]) => selectors);
check(
  "left nothing waiting for hover or keyboard focus before it can be pressed",
  hiddenUntilPointedAt.length === 0,
  hiddenUntilPointedAt.join(" | "),
);
// A hover is a highlight, never the reason for a press: a rule that changes
// where a thing is while the pointer is on it moves that thing out from under
// the click the reader is already making. So what a hovered or keyboard-held
// rule may change is how the element looks — its paint, never its box.
const cosmeticOnHover = [
  "animation",
  "background",
  "background-color",
  "background-image",
  "--session-control-bg",
  "border-color",
  "box-shadow",
  "color",
  "cursor",
  "fill",
  "filter",
  "opacity",
  "outline",
  "outline-color",
  "outline-offset",
  "pointer-events",
  "stroke",
  "text-decoration",
  "text-decoration-color",
];
const movedOnHover = sheetRules
  .filter(([selectors]) => /:hover|:focus/.test(selectors))
  .flatMap(([selectors, body]) =>
    body
      .split(";")
      .map((declaration) => declaration.split(":")[0].trim())
      .filter((property) => property && !property.startsWith("/*"))
      .filter((property) => !cosmeticOnHover.includes(property))
      .map((property) => `${selectors} { ${property} }`),
  );
check(
  "made a hover a highlight rather than a press's reason",
  movedOnHover.length === 0,
  movedOnHover.join(" | "),
);
// Nothing invisible stands where a press lands. An element at `opacity: 0` is
// drawn as nothing and still answers the click — a control hidden that way is
// the reader's first press spent on a thing they cannot see; `pointer-events`
// is how a press is let through what is drawn; and the `[hidden]` an overlay
// carries is only what hides it while no later rule can outrank it, since a
// dialog the app has put away must not be painted over the window again.
const decorativeProjectGlyph = (selectors) =>
  /^\.tool-activity \.tahead:is\([^)]*\) \.ta-icon$/.test(selectors.trim()) ||
  selectors.split(",").every((selector) =>
    /^\.project-(?:collapse > span|collapse \.project-caret|item:.* \.project-(?:folder|caret))$/.test(selector.trim()) ||
    /^\.tool-activity (?:\.ta-caret|\.tahead:.* \.ta-icon)$/.test(selector.trim()) ||
    /^\.(?:composer-wrap::before|composer-strip::after)$/.test(selector.trim()));
const invisibleRules = [
  ...sheetRules
    .filter(([, body]) => /(^|[;\s])opacity:\s*0(?:[;\s]|$)/.test(body))
    .filter(([selectors, body]) => !inertSidebarActionSurface(selectors, body))
    .filter(([selectors, body]) => !hidesEarlierMessageActions(selectors, body))
    .filter(([selectors]) => !sidebarActionRule(selectors) && !decorativeProjectGlyph(selectors))
    .map(([selectors]) => `${selectors} { opacity: 0 }`),
  ...sheetRules
    .filter(([, body]) => /pointer-events:\s*none/.test(body))
    .filter(([selectors, body]) => !inertSidebarActionSurface(selectors, body))
    .filter(([selectors]) => !runningActionRule(selectors))
    .filter(([selectors, body]) => !hidesPullStatusForRowActions(selectors, body))
    .filter(([selectors, body]) => !hidesEarlierMessageActions(selectors, body))
    .filter(([selectors]) => !decorativeProjectGlyph(selectors))
    .map(([selectors]) => `${selectors} { pointer-events }`),
];
check(
  "left nothing invisible where a press lands",
  invisibleRules.length === 0 && /\[hidden\][^{]*\{[^}]*display:\s*none\s*!important/.test(sheet),
  invisibleRules.join(" | ") ||
    (/\[hidden\]/.test(sheet) ? "the [hidden] guard lost its !important" : "the [hidden] guard is gone"),
);
// Sidebar row actions follow Codex: drawn only while their own row is pointed
// at or holds focus. They fade rather than leave the layout, so Tab still
// reaches them, and the row is the hover target, so no press lands on a
// control that is not drawn.
const hiddenSidebarControls = sheetRules
  .filter(([selectors, body]) => sidebarActionRule(selectors) && /pointer-events|display:\s*none|visibility:\s*hidden/.test(body))
  .filter(([selectors]) => !runningActionRule(selectors))
  .filter(([selectors, body]) => !hidesPullStatusForRowActions(selectors, body))
  .map(([selectors, body]) => `${selectors} { ${body.trim()} }`);
const revealRule = sheetRules.find(([selectors, body]) =>
  /opacity:\s*1/.test(body) &&
  [
    ".project-item:hover .row-add",
    ".project-item:hover .row-more",
    ".project-item:focus-visible .row-add",
    ".project-item:focus-visible .row-more",
    ".project-item:has(.row-add:focus-visible) .row-add",
    ".project-item:has(.row-more:focus-visible) .row-more",
    ".session-item:hover .row-thread-action",
    ".session-item:focus-visible .row-thread-action",
    ".session-item:has(.row-thread-action:focus-visible) .row-thread-action",
  ].every((selector) => selectors.split(",").some((each) => each.trim() === selector)));
const restRule = sheetRules.find(([selectors, body]) =>
  /(^|[;\s])opacity:\s*0(?:[;\s]|$)/.test(body) &&
  [".row-add", ".row-more", ".row-thread-action"]
    .every((selector) => selectors.split(",").some((each) => each.trim() === selector)));
check(
  "revealed idle row actions on hover or keyboard focus without letting a pointer click pin them open",
  hiddenSidebarControls.length === 0 && Boolean(revealRule) && Boolean(restRule) &&
    !/\.session-item:focus-within \.row-thread-action/.test(sheet) &&
    !/\.recent-session-item:focus-within \.row-thread-action/.test(sheet),
  hiddenSidebarControls.join(" | ") || `reveal ${Boolean(revealRule)} / rest ${Boolean(restRule)}`,
);
// The reveal is paint only: the row's hover changes nothing but opacity, so
// the control is already under the pointer, live, when the press begins and the
// first click acts rather than revealing.
check(
  "made the row's reveal paint only, so one click acts",
  Boolean(revealRule) && revealRule[1].split(";").map((part) => part.split(":")[0].trim()).filter(Boolean)
    .every((property) => property === "opacity"),
  revealRule?.[1] || "(no reveal rule)",
);
// What a row carries stands in the room reserved for it. The title does not
// move between states, and the row's inert fade only supplies contrast beneath
// controls that are already there.
const rowRule = (selector) => {
  const start = sheet.indexOf(`${selector} {`);
  return start < 0 ? "" : sheet.slice(start, sheet.indexOf("}", start));
};
const drawnOnTheRow = [".row-add", ".row-more", ".row-thread-action"];
check(
  drawnOnTheRow.every((selector) => {
    const rule = rowRule(selector);
    return rule.includes("color:") && !hiddenAtRest(rule) && !/pointer-events/.test(rule);
  }),
  drawnOnTheRow.map((selector) => rowRule(selector).replace(/\s+/g, " ")).join(" | "),
);
// The row the arrangement is dragged by says so: the whole row takes the grab
// cursor, the row in the air is dimmed, and the row under the pointer wears the
// line the project would land on — drawn inside its own box, so nothing in the
// list moves as the mark does.
check(
  "drew the arrangement's own mark on the row it would land on",
  /\.project-item \{[^}]*cursor: grab;/.test(sheet) &&
    /\.project-item\.dragging \{ opacity: 0\.5; \}/.test(sheet) &&
    /\.project-item\.drop-before \{ box-shadow: inset 0 2px 0 var\(--accent\); \}/.test(sheet) &&
    /\.project-item\.drop-after \{ box-shadow: inset 0 -2px 0 var\(--accent\); \}/.test(sheet),
  sheet.slice(sheet.indexOf(".project-item {"), sheet.indexOf(".project-item {") + 240),
);
// A thread's row carries its title and Codex's single actions menu: the `⌘1`…`⌘9`
// badge it used to wear named a key the row does not have to list — the
// shortcuts dialog is where that list is written down — and a badge beside the
// ✕ was a second thing the title had to make room for. The title is the
// flexible cell either way, so the ✕ keeps the row's own right-hand room.
check(
  "kept a thread's row down to its title and one actions menu",
  !/"shortcut"/.test(source) &&
    !/\.session-item \.shortcut/.test(sheet) &&
    /\.session-item \.name \{ flex: 1/.test(sheet) &&
    /position: absolute/.test(rowRule(".session-item .session-actions")) &&
    !/position: absolute/.test(rowRule(".session-item .row-thread-action")),
  `badge ${/"shortcut"/.test(source)} / rule ${
    /\.session-item \.shortcut/.test(sheet)
  } / ${rowRule(".session-item .name").replace(/\s+/g, " ")}`,
);
// An inert surface supplies contrast for the controls on hover and focus.
const rowBodies = (selector) =>
  sheetRules
    .filter(([selectors]) =>
      selectors.split(",").some((each) => each.trim() === selector),
    )
    .map(([, body]) => body)
    .join(";");
const lastPixels = (text, property) => {
  const match = [
    ...text.matchAll(new RegExp(`(?:^|[;\\s])${property}:\\s*([\\d.]+)px`, "g")),
  ].pop();
  return match ? Number(match[1]) : NaN;
};
const rightPadding = (row) => {
  const text = rowBodies(row);
  const explicit = lastPixels(text, "padding-right");
  if (!Number.isNaN(explicit)) return explicit;
  const shorthand = [...text.matchAll(/(?:^|[;\s])padding:\s*([^;]+)/g)].pop();
  const values = shorthand
    ? [...shorthand[1].matchAll(/([\d.]+)px/g)].map(([, value]) => Number(value))
    : [];
  if (!values.length) return NaN;
  return values.length === 1 ? values[0] : values[1];
};
check(
  "let titles run to the row's end at rest and drew the actions over them on hover without moving the title",
  rightPadding(".project-item") === 8 &&
    rightPadding(".session-item") === 8 &&
    !/\.session-item\.(?:has-pull|running)[^{]*\{[^}]*padding-right/.test(sheet) &&
    /\.project-item::after,[\s\S]*?\.session-item::after \{[^}]*width: 54px;[^}]*pointer-events: none;/.test(sheet) &&
    !/\.session-item\.has-pull::after/.test(sheet) &&
    /\.session-item\.running::after \{ width: 44px; \}/.test(sheet) &&
    /\.project-item:hover::after,[\s\S]*?\.session-item:has\(\.row-thread-action:focus-visible\)::after \{ opacity: 1; \}/.test(sheet) &&
    /z-index: 1/.test(rowRule(".row-more")) &&
    /z-index: 1/.test(rowRule(".session-item .session-actions")),
  `${rightPadding(".project-item")}px / ${rightPadding(".session-item")}px / ${rightPadding(".session-item.has-pull")}px`,
);
check(
  "aligned project names with the session titles beneath them",
  /--sidebar-title-indent:\s*32px;/.test(sheet) &&
    /\.project-item \{\s*padding:\s*5px 8px 5px calc\(var\(--sidebar-title-indent\) - 22px\);/.test(
      sheet,
    ) &&
    /\.session-item \{ min-height: 32px; padding: 5px 8px 5px var\(--sidebar-title-indent\); \}/.test(sheet),
  rowRule(".project-item"),
);
check(
  "gave Pin and Archive separate cells while Archive overlays the resting pull status",
  /min-width: 0/.test(rowRule(".session-item .name")) &&
    lastPixels(rowBodies(".session-item .session-actions"), "right") === 6 &&
    /grid-column: 2/.test(rowBodies(".session-actions .row-pin")) &&
    /grid-column: 3/.test(rowBodies(".session-actions .row-archive")) &&
    /grid-column: 3/.test(rowBodies(".session-actions .session-pull")) &&
    !/position:|right:/.test(rowRule(".session-pull")) &&
    !/\.session-item\.has-pull \.row-(?:pin|archive)/.test(sheet) &&
    /outline: 2px/.test(rowBodies(".session-item .session-pull:focus-visible")),
);
check(
  "hid the pull request mark while the row actions are hovered",
  /\.session-item:hover \.session-pull \{[^}]*opacity: 0;[^}]*pointer-events: none;/.test(sheet) &&
    /\.recent-session-item:hover \.recent-pull \{[^}]*opacity: 0;/.test(sheet),
  rowRule(".session-item:hover .session-pull"),
);
check(
  "kept the running row to its trailing spinner and suppressed Pin and Archive until keyboard focus",
  lastPixels(rowBodies(".session-item .session-run"), "width") === 12 &&
    /position: relative/.test(rowBodies(".session-item .session-actions.has-run")) &&
    /position: absolute/.test(rowBodies(".session-item .has-run .row-pin")) &&
    /right: calc\(100% \+ 2px\)/.test(rowBodies(".session-item .has-run .row-pin")) &&
    /display: none/.test(rowBodies(".session-item .has-run .row-archive:disabled")) &&
    /\.session-item \.session-actions\.has-run \.row-thread-action,\s*\.recent-session-item\.running \.row-thread-action \{[^}]*opacity: 0;[^}]*pointer-events: none/.test(sheet) &&
    /\.session-item \.row-thread-action:hover,\s*\.recent-session-item \.row-thread-action:hover \{[^}]*background: color-mix\(in srgb, var\(--panel-3\) 90%, var\(--text\)\)/.test(sheet) &&
    /\.row-thread-action \{ border-radius: 50%; \}/.test(sheet),
);
check(
  "covered sidebar titles with opaque request and row-action backgrounds",
  [".session-item .session-pull", ".session-item .row-thread-action"]
    .every((selector) => /background: var\(--session-control-bg\)/.test(rowBodies(selector))) &&
    /--session-control-bg: var\(--sidebar\)/.test(rowBodies(".session-item")) &&
    /--session-control-bg: var\(--panel-2\)/.test(rowBodies(".session-item:hover")) &&
    /--session-control-bg: var\(--panel-3\)/.test(rowBodies(".session-item.active")),
);
// The shortcut is a reference to a key, so the list itself is written down in
// the shortcuts dialog, and the handler takes either platform's modifier. The
// numbers still walk the tree and the help dialog still says so, while the key
// that opens the pickers moved: `⌘K` is the command menu now, and the model and
// reasoning pickers are rows in it and in the composer. The digits are the one
// shortcut that is not in the table — they follow the sidebar's order — so the
// handler has to take either platform's modifier.
check(
  "named the shortcut's list in the help dialog and its keys in the handler",
  /<tr><td>⌘1…⌘9 \/ Ctrl\+1…9<\/td><td[^>]*>Open the thread at that place in the sidebar<\/td><\/tr>/.test(
    shell,
  ) && /\(event\.metaKey \|\| event\.ctrlKey\) && event\.key >= "1"/.test(source),
  shell.slice(shell.indexOf("⌘1…⌘9"), shell.indexOf("⌘1…⌘9") + 120),
);
const terminalShortcut = app.SHORTCUTS.find((entry) => entry.id === "terminal");
const splitRightShortcut = app.SHORTCUTS.find((entry) => entry.id === "split-terminal-right");
const splitDownShortcut = app.SHORTCUTS.find((entry) => entry.id === "split-terminal-down");
check(
  "offered Ctrl+~ and the terminal split chords in Shortcuts",
  terminalShortcut?.chords.includes("ctrl+~") &&
    splitRightShortcut?.chords.includes("mod+d") &&
    splitDownShortcut?.chords.includes("mod+shift+d"),
  `${terminalShortcut?.chords} / ${splitRightShortcut?.chords} / ${splitDownShortcut?.chords}`,
);
check(
  "matched Ctrl+~ even though the shifted key carries Shift",
  app.matchShortcut({ key: "~", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })?.id === "terminal" &&
    app.matchShortcut({ key: "d", ctrlKey: false, shiftKey: false, altKey: false, metaKey: true })?.id === "split-terminal-right",
);
// Codex's sidebar pairs the activity filter with search. Activity itself stays
// in the command menu; the filter carries the attention mark and the Projects
// section keeps its actions available without a reveal gesture.
const newChatButton = buttonFor("new-chat");
check(
  "placed the title, activity filter and search above the New Chat action",
  shellAt('id="new-chat"') > 0 &&
    shellAt('id="new-chat"') < shellAt('class="projects-section"') &&
    shellAt('class="sidebar-brand"') < shellAt('id="filter-chats"') &&
    shellAt('id="filter-chats"') < shellAt('id="search-chats"') &&
    shellAt('id="search-chats"') < shellAt('id="new-chat"') &&
    shell.includes('id="rail-home" class="sidebar-brand"') &&
    !shell.includes('id="activity"') &&
    /id="filter-chats"[\s\S]*?id="activity-dot"/.test(shell) &&
    !shell.includes('id="rail-activity"') && !source.includes('"rail-activity"') &&
    !shell.includes('id="sidebar-add"') && !shell.includes('id="add-menu"') &&
    newChatButton.includes(`title="New Chat&#10;`) &&
    newChatButton.includes('aria-label="New Chat"') &&
    newChatButton.includes('<svg') &&
    /<\/svg>\s*<span[^>]*>New Chat<\/span>/.test(newChatButton),
  newChatButton,
);
const newProjectButton = buttonFor("create-project-btn-tree");
check(
  "left the Projects header one glyph and its tooltip",
  newProjectButton.includes('class="icon"') &&
    newProjectButton.includes(`title="New project&#10;`) &&
    newProjectButton.includes('aria-label="New project"') &&
    newProjectButton.includes(`<path d="${windowGlyphs.plus}"`) &&
    /<\/svg>$/.test(newProjectButton),
  newProjectButton,
);
check(
  "revealed the Projects actions when the header is pointed at or focused",
  /(^|[;\s])opacity:\s*0(?:[;\s]|$)/.test(rowBodies(".projects-actions")) &&
    /opacity:\s*1/.test(rowBodies(".projects-header:hover .projects-actions")) &&
    /opacity:\s*1/.test(rowBodies(".projects-header:focus-visible .projects-actions")) &&
    /opacity:\s*1/.test(rowBodies(".projects-header:has(button:focus-visible) .projects-actions")) &&
    !/pointer-events/.test(rowBodies(".projects-actions")),
);
check(
  "kept the Projects heading clean while retaining its fold control",
  !shell.includes('id="projects-collapse-icon"') &&
    !/\.projects-title svg/.test(sheet) &&
    /id="projects-collapse"[^>]*aria-expanded="true"/.test(shell),
);

// A scrollbar is painted over the last pixels of the box it scrolls, so every
// list that scrolls keeps that lane clear with its own right padding: a row ends
// beside the bar rather than under it, an overlay bar (which takes no lane of its
// own) lands in the padding instead of on the row, and the buttons a row carries
// stay clickable. The width is read out of the sheet's own scrollbar rule, so a
// list that loses its padding — or a lane made wider than the padding that was
// left for it — fails here instead of only in a screenshot.
const scrolledRows = [
  ".conversation",
  ".question-body",
  ".update-changelog",
  ".projects-tree",
  ".mcp-list",
  ".session-list",
  ".project-list",
  ".palette-list",
  ".model-list",
  ".provider-list",
  ".review-files",
  ".queued-messages",
];
const globalLaneWidth = Number(
  (sheet.match(/::-webkit-scrollbar\s*\{\s*width:\s*([\d.]+)px/) || [])[1],
);
const laneWidthOf = (selector) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const own = sheet.match(new RegExp(`${escaped}::-webkit-scrollbar\\s*\\{\\s*width:\\s*([\\d.]+)px`));
  return Number(own?.[1] ?? globalLaneWidth);
};
const rightPaddingOf = (selector) => {
  let value = null;
  for (const [, selectors, body] of sheet.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const applies = selectors
      .split(",")
      .some((one) => one.trim() === selector || one.trim().endsWith(` ${selector}`));
    if (!applies) continue;
    const padding = /(?:^|;)\s*padding:\s*([^;]+)/.exec(body);
    if (padding) {
      const parts = padding[1].trim().split(/\s+/);
      value = parseFloat(parts.length > 1 ? parts[1] : parts[0]);
    }
    const right = /(?:^|;)\s*padding-right:\s*([^;]+)/.exec(body);
    if (right) value = parseFloat(right[1]);
  }
  return value;
};
for (const selector of scrolledRows) {
  const padding = rightPaddingOf(selector);
  const laneWidth = laneWidthOf(selector);
  check(
    `kept ${selector}'s rows clear of the scrollbar's lane`,
    Number.isFinite(padding) && Number.isFinite(laneWidth) &&
      padding >= laneWidth + 2,
    `lane ${laneWidth} · padding-right ${padding}`,
  );
}

// The bar is an overlay bar: drawn while its box is scrolled and taken away
// again once it stops, so it is never a seam down the side of what it scrolls.
// The lane above stays reserved either way, which is what keeps the thumb
// unpainted at rest rather than the scrollbar absent. Only the mark `app.js`
// puts on the element that scrolled paints it.
const ruleFor = (selector) => {
  for (const [, selectors, body] of sheet.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (selectors.trim() === selector) return body.trim();
  }
  return "";
};
check("kept dialog titles and close controls on one row with Close at the right",
  /display:\s*flex/.test(ruleFor(".dialog-head")) &&
    /justify-content:\s*space-between/.test(ruleFor(".dialog-head")) &&
    /margin-left:\s*auto/.test(ruleFor(".dialog-head .icon")) &&
    /margin:\s*0/.test(ruleFor(".dialog-head h2")));
const restingThumb = ruleFor("::-webkit-scrollbar-thumb");
const shownThumb = ruleFor(".scrolling::-webkit-scrollbar-thumb");
// The transcript is a vertical log. A tool card streaming a long path or a fenced
// block must not give it a sideways scrollbar — the one that used to appear over
// the composer whenever a call ran — so the log clips horizontally and each of
// its rows may shrink below what it holds, leaving the scroll to the block that
// holds the wide content.
const transcriptRule = ruleFor(".conversation");
check(
  "kept the transcript from scrolling sideways",
  /overflow-x:\s*hidden/.test(transcriptRule) && /overflow-y:\s*auto/.test(transcriptRule),
  transcriptRule,
);
check(
  "let every row of the log shrink below what it holds",
  /\.conversation > \* \{[^}]*min-width:\s*0/.test(sheet),
  String(sheet.indexOf(".conversation > *")),
);
check(
  "kept the transcript's reading column at the shared 750px width",
  /\.msg,[^}]*\.run-error \{\s*max-width:\s*750px;/.test(sheet) &&
    /\.composer \{[^}]*max-width: 750px;/.test(sheet) &&
    /\.details-pane \{ position: relative; flex: 0 0 310px;/.test(sheet),
  String(sheet.indexOf(".run-error {")),
);
check(
  "matched DeepSeek Harness's adaptive transcript axis and tight flow rhythm",
  /\.conversation-pane \{[^}]*--dsh-chat-width: 736px;[^}]*container-type: inline-size;/.test(sheet) &&
    /\.conversation \{ gap: 4px; padding: 16px 32px 24px; \}/.test(sheet) &&
    /\.composer-wrap \{ position: relative; padding: 16px 16px 14px; \}/.test(sheet) &&
    /\.composer \{ max-width: var\(--dsh-chat-width\); \}/.test(sheet) &&
    /\.composer-strip \{[^}]*width: calc\(100% - 26px\);[^}]*max-width: 710px;[^}]*border-radius: 28px 28px 0 0;/.test(sheet) &&
    /\.composer \{[^}]*border-radius: 28px;/.test(sheet),
);
check(
  "matched DeepSeek Harness's user bubble and assistant prose",
  /\.msg\.user \{[^}]*width: 100%;[^}]*max-width: var\(--dsh-chat-width\);/.test(sheet) &&
    /\.msg\.user \.bubble \{[^}]*width: max-content;[^}]*max-width: 70\.2%;[^}]*padding: 10px 16px;[^}]*border-radius: 20px;[^}]*background: var\(--dsh-bubble\)/.test(sheet) &&
    /\.msg\.assistant \.body \{[^}]*display: flex;[^}]*flex-direction: column;[^}]*gap: 16px;[^}]*font-size: 14px;[^}]*line-height: 24px;/.test(sheet) &&
    /\.msg\.assistant \.label,[\s\S]*?display: none;/.test(sheet) &&
    app.bubble("user", "copy me").querySelector(".message-copy")?.getAttribute("aria-label") === "Copy",
);
check(
  "kept transcript copy controls compact beneath their message",
  /\.message-actions \{[^}]*gap: 4px;[^}]*height: 22px;[^}]*margin-top: 2px;/.test(sheet) &&
    /\.message-action \{[^}]*width: 22px;[^}]*height: 22px;[^}]*padding: 4px;[^}]*border-radius: 6px;/.test(sheet) &&
    /\.message-action svg \{[^}]*width: 14px;[^}]*height: 14px;/.test(sheet),
);
check(
  "matched Codex Desktop's rendered composer styling",
  /\.composer \{\s*z-index: 1;\s*padding: 8px 0 0;\s*border-color: transparent;\s*border-radius: 28px;\s*background: var\(--dsh-bubble\)/.test(sheet) &&
    /\.composer \.markdown-input \{[^}]*min-height: 36px;[^}]*padding: 4px 8px 0 14px;[^}]*font-size: 14px;[^}]*line-height: 24px;[^}]*white-space: pre-wrap;[^}]*caret-color: var\(--dsh-business\)/.test(sheet) &&
    /\.markdown-input \.file-reference \{[^}]*border-radius: 4px;[^}]*padding: 1px 3px;[^}]*font-weight: 600;/.test(sheet),
);
check(
  "kept Codex's compact context row for new chats and a full composer for conversations",
  /\.composer-strip \{[^}]*width: calc\(100% - 26px\);[^}]*max-width: 710px;[^}]*background: var\(--dsh-bubble\);/s.test(sheet) &&
    /\.composer-strip::after \{[^}]*top: 100%;[^}]*height: 28px;[^}]*background: inherit;/s.test(sheet) &&
    /\.project-selector \{[^}]*border: 0;[^}]*background: none;/s.test(sheet) &&
    /\.project-selector\.unset \{ color: var\(--dsh-label-tertiary\); \}/.test(sheet) &&
    /body\.chat-open \.composer-strip \{ display: none; \}/.test(sheet) &&
    /\.composer \{\s*z-index: 1;\s*padding: 8px 0 0;\s*border-color: transparent;\s*border-radius: 28px;/.test(sheet) &&
    /body\.chat-open \.composer,\s*body\.running \.composer \{ border-radius: 28px; \}/.test(sheet),
  sheet.slice(sheet.lastIndexOf(".composer-strip {"), sheet.lastIndexOf(".composer-strip {") + 360),
);
check(
  "matched DeepSeek Harness's process-row disclosure and running shimmer",
  /\.tool-activity \.tahead \{[^}]*height: 24px;[^}]*min-height: 24px;[^}]*gap: 6px;[^}]*color: var\(--dsh-label-tertiary\);[^}]*font-size: 13px;/.test(sheet) &&
    /\.tool-activity \.tahead:is\(:hover, :focus-visible, \[aria-expanded="true"\]\) \.ta-icon \{ opacity: 0; \}/.test(sheet) &&
    /\.tool-activity \.ta-caret \{[^}]*left: 0;[^}]*opacity: 0;/.test(sheet) &&
    /\.tool-activity\.multi \.ta-label \{[^}]*text-overflow: ellipsis;/.test(sheet) &&
    /\.tool-activity \.ta-summary \{[^}]*flex: 1 1 auto;[^}]*text-overflow: ellipsis;/.test(sheet) &&
    /\.tool-activity \.tahead\.running \.ta-label,\s*\.tool-activity \.tahead\.running \.ta-summary \{[\s\S]*?animation: dsh-text-shimmer/.test(sheet) &&
    /\.run-time\.active \.run-clock-text \{[\s\S]*?animation: dsh-text-shimmer/.test(sheet),
);
check(
  "centered the back-to-bottom control above the composer",
  /\.jump-latest \{\s*right: auto;\s*left: 50%;[^}]*width: 34px;[^}]*height: 34px;[^}]*transform: translateX\(-50%\);/.test(sheet),
);
check(
  "broke a long token inside a tool's output rather than widening the card",
  /\.tool pre \{[^}]*overflow-wrap:\s*anywhere/.test(sheet),
  String(sheet.indexOf(".tool pre")),
);
const paints = (body) => /(^|;)\s*background(?:-color)?:\s*(?!transparent)\S/.test(body);
check(
  "drew a scrollbar only while its box was being scrolled",
  /(^|;)\s*background(?:-color)?:\s*transparent\s*(;|$)/.test(restingThumb) && paints(shownThumb),
  `${restingThumb} | ${shownThumb}`,
);
// And the bar it paints is the thumb the lane was drawn for: a `background`
// shorthand in the rule that paints it would reset the `background-clip` the
// resting thumb is inset by, and the bar would come back the full width of its
// lane — a slab down the side of the list again, at the moment it is shown.
check(
  "kept the bar the mark paints inset inside its lane",
  !/(^|;)\s*background\s*:/.test(shownThumb) || /background-clip\s*:/.test(shownThumb),
  shownThumb,
);
// And the mark itself: put on the element that scrolled — a scrollbar belongs to
// the element it scrolls, and a scroll does not bubble, so the listener is the
// capture-phase one rather than a listener per list — and taken off again once
// that box has stopped. The stub fires the listener the page registered.
const scrolledBox = elementFor("projects-tree");
document.fire("scroll", { target: scrolledBox });
check(
  "marked the box that scrolled while it was scrolled",
  scrolledBox.classList.contains("scrolling"),
  scrolledBox.className,
);
await new Promise((resolve) => setTimeout(resolve, app.SCROLLBAR_LINGER + 80));
check(
  "took the scrollbar away again once the box stopped",
  !scrolledBox.classList.contains("scrolling"),
  scrolledBox.className,
);

const appearanceSettings = shell.slice(shellAt('id="settings-page-appearance"'), shellAt('id="settings-page-notifications"'));
const generalSettings = shell.slice(shellAt('id="settings-page-general"'), shellAt('id="settings-page-appearance"'));
check("showed theme choices and language directly in Appearance",
  appearanceSettings.includes('id="settings-theme-list"') &&
  appearanceSettings.includes('<select id="settings-language"') &&
  !appearanceSettings.includes('aria-controls="themes-modal"'));
check("kept update checks out of General settings", !generalSettings.includes('id="update"'));
check(
  "stacked settings copy above its controls in a narrow pane",
  /@container \(max-width: 680px\) \{\s*\.settings-page \.settings-field:has\(> \.settings-copy\) \{ grid-template-columns: minmax\(0, 1fr\);/.test(
    sheet,
  ),
);
check(
  "put the dialog among the overlays Escape closes",
  /<div id="update-modal" class="overlay" role="dialog" aria-modal="true" aria-labelledby="update-title" hidden>/.test(
    shell,
  ) && source.includes('"update-modal",'),
  String(shellAt('id="update-modal"')),
);
check(
  "gave the dialog a title, a note, a body, the release's notes and its own actions",
  /<p class="dialog-sub" id="update-note">/.test(shell) &&
    shellAt('id="update-note"') < shellAt('id="update-body"') &&
    shellAt('id="update-body"') < shellAt('id="update-changelog"') &&
    shellAt('id="update-changelog"') < shellAt('id="update-progress"') &&
    shellAt('id="update-progress"') < shellAt('id="update-page"') &&
    shellAt('id="update-page"') < shellAt('id="update-close"') &&
    shellAt('id="update-close"') < shellAt('id="update-install"'),
  `${shellAt('id="update-body"')} / ${shellAt('id="update-close"')}`,
);
check(
  "offered nothing before the check has answered",
  /id="update-page" class="ghost" hidden/.test(shell) &&
    /id="update-install" class="primary" hidden/.test(shell) &&
    /id="update-changelog" class="update-changelog" hidden/.test(shell) &&
    /id="update-progress" class="update-progress" hidden/.test(shell),
  shell.slice(shellAt('id="update-changelog"') - 20, shellAt('id="update-install"') + 40),
);
// One dialog holds the three steps of one install, so each step's own actions
// are in it: the release that is out (Dismiss and Update), the download as it
// happens (Cancel and Download in background), and the restart that runs what
// landed (Later and Restart). Only one step is ever on screen, which is what
// `app.js` shows and hides by id.
check(
  "carried every step's own way out of the one dialog",
  ["update-later", "update-cancel", "update-background"].every((id) =>
    new RegExp(`id="${id}" class="ghost" hidden`).test(shell),
  ) &&
    /id="update-restart" class="primary" hidden/.test(shell) &&
    shellAt('id="update-later"') < shellAt('id="update-install"') &&
    shellAt('id="update-install"') < shellAt('id="update-restart"'),
  shell.slice(shellAt('id="update-later"'), shellAt('id="update-restart"') + 40),
);
// The bar's own fill is what moves, so the box that holds it is the piece of
// chrome the app repaints rather than the whole dialog: a stage reported while
// the reader is elsewhere must not rebuild the buttons under their pointer.
check(
  "drew the update's progress bar inside the dialog",
  /<div id="update-progress" class="update-progress" hidden>\s*<div id="update-progress-fill" class="update-progress-fill">/.test(
    shell,
  ),
  String(shellAt('id="update-progress-fill"')),
);

// ---------- `@path` completion ----------

console.log("@path completion");
const atBox = elementFor("at-list");
const atRows = elementFor("at-rows");
const composer = elementFor("prompt");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
/// Types a value into the composer and asks the app about it the way the input
/// handler does, with the caret where the text field would have it.
const typeAt = async (value, caret = null) => {
  composer.value = value;
  composer.selectionStart = caret ?? value.length;
  await app.requestAt();
};

check(
  "hung the list off the composer as the palette's own box",
  /<div id="at-list" class="palette" hidden>/.test(shell) &&
    /id="at-rows" class="palette-list" role="listbox"/.test(shell),
  "",
);

app.state.project = "/home/dev/Projects/oxide";
calls.length = 0;
await typeAt("review @sr");
check(
  "offered the project's own files for the reference",
  atBox.hidden === false && atRows.children.length === 2,
  atRows.outline(),
);
check(
  "marked the first row as the one Enter takes",
  String(atRows.children[0].className).includes("active"),
  String(atRows.children[0].className),
);
check(
  "drew a folder as a folder and a file as a file",
  String(atRows.children[0].innerHTML).includes("\u25b8") &&
    String(atRows.children[1].innerHTML).includes("\u00b7") &&
    String(atRows.children[1].innerHTML).includes("src/main.rs"),
  atRows.outline(),
);
check(
  "told the app where the caret is",
  projectCalls("at_suggestions").at(-1)?.[1]?.caret === 10 &&
    projectCalls("at_suggestions").at(-1)?.[1]?.text === "review @sr",
  JSON.stringify(projectCalls("at_suggestions").at(-1)),
);

app.moveAt(1);
check(
  "walked the list with the arrows",
  String(atRows.children[1].className).includes("active"),
  String(atRows.children[1].className),
);
app.moveAt(-1);
app.atKey({ key: "Enter" });
check(
  "spliced the folder in and left its reference open",
  composer.value === "review @src/" && composer.selectionStart === 12,
  `${composer.value} @ ${composer.selectionStart}`,
);
await tick();
check(
  "offered what is inside the folder next",
  atBox.hidden === false &&
    atRows.children.length === 1 &&
    String(atRows.children[0].innerHTML).includes("src/main.rs"),
  atRows.outline(),
);
app.atKey({ key: "Tab" });
check(
  "spliced the file in with a space after it",
  composer.value === "review @src/main.rs " && composer.selectionStart === 20,
  `${composer.value} @ ${composer.selectionStart}`,
);
await tick();
check("closed the list once the reference was done", atBox.hidden === true);

// A row of the list is clicked like anything else, while the press is refused
// so the caret stays in the message box it is completing into: that list is the
// box's own, and taking a row finishes the text in it rather than leaving it.
await typeAt("review @sr");
const atPress = press();
atRows.children[0].fire("mousedown", atPress);
check(
  "kept the caret in the message box when a row is clicked",
  atPress.refused === true,
  String(atPress.refused),
);
document.activeElement = elementFor("prompt");
const atDocumentPress = press({ target: atRows.children[0] });
document.fire("mousedown", atDocumentPress);
check(
  "left the caret in the box a completion row belongs to",
  atDocumentPress.refused === true && document.activeElement === elementFor("prompt"),
  `${atDocumentPress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
atRows.children[0].onclick(atPress);
check(
  "took the row a click landed on",
  composer.value === "review @src/" && composer.selectionStart === 12,
  `${composer.value} @ ${composer.selectionStart}`,
);

// WebKit may spend the first press after editing only moving focus to a button,
// withholding the click until the next press. The page keeps that focus default
// off the press and leaves the one native click in charge — and the box the
// reader has moved on from gives up the caret with it, so the next thing typed
// goes where they clicked. If a WebKit version withholds the click anyway, the
// page supplies the single one that was withheld.
const composerButton = new StubElement("button", "composer-button");
let composerButtonClicks = 0;
composerButton.onclick = () => composerButtonClicks++;
const composerRow = new StubElement("div", "composer-row");
const composerLink = new StubElement("a", "composer-link");
composerLink.setAttribute("href", "https://example.com/docs");
document.activeElement = elementFor("prompt");
const buttonPress = press({ target: composerButton });
document.fire("mousedown", buttonPress);
check(
  "kept the press off the focus default that spends its click",
  buttonPress.refused === true,
  String(buttonPress.refused),
);
check(
  "took the caret out of the box a button press landed away from",
  document.activeElement === null,
  document.activeElement?.id ?? "(none)",
);
// The browser delivers the press's own click after mouseup: the page must not
// add a second.
document.fire("mouseup", press({ target: composerButton }));
document.fire("click", press({ target: composerButton }));
composerButton.onclick(buttonPress);
await nextTick();
check(
  "handled one native click exactly once",
  composerButtonClicks === 1,
  String(composerButtonClicks),
);

// A press the browser released somewhere other than the control it began on is
// cancelled: the fallback must not turn a drag-off into a click.
document.activeElement = elementFor("prompt");
const draggedPress = press({ target: composerButton });
document.fire("mousedown", draggedPress);
document.fire("mouseup", press({ target: composerRow }));
await nextTick();
check(
  "supplied nothing for a press released away from its control",
  composerButtonClicks === 1,
  String(composerButtonClicks),
);

// A disabled control never answers a click, and the fallback must not force one.
const disabledButton = new StubElement("button", "disabled-button");
disabledButton.disabled = true;
let disabledClicks = 0;
disabledButton.onclick = () => disabledClicks++;
document.activeElement = elementFor("prompt");
document.fire("mousedown", press({ target: disabledButton }));
document.fire("mouseup", press({ target: disabledButton }));
await nextTick();
check("supplied nothing for a disabled control", disabledClicks === 0, String(disabledClicks));

// A release from another button while the primary press is still held must not
// run the fallback early; the primary release is the one that finishes it.
document.activeElement = elementFor("prompt");
const chordedPress = press({ target: composerButton });
document.fire("mousedown", chordedPress);
document.fire("mouseup", press({ target: composerButton, button: 2 }));
await nextTick();
check(
  "left a primary press open through a secondary release",
  composerButtonClicks === 1,
  String(composerButtonClicks),
);
document.fire("mouseup", press({ target: composerButton }));
await nextTick();
check(
  "supplied the primary press's click once on its own release",
  composerButtonClicks === 2,
  String(composerButtonClicks),
);

// Older WebKit ends the editor before it dispatches mousedown, so
// `activeElement` is already empty when the page first sees the press. The
// preceding `focusout` keeps that press associated with the editor, and the
// click the webview omitted is supplied once the press is over.
document.activeElement = elementFor("prompt");
document.fire("focusout", press({ target: elementFor("prompt") }));
document.activeElement = null;
const preBlurredButtonPress = press({ target: composerButton });
document.fire("mousedown", preBlurredButtonPress);
check(
  "kept a press WebKit dispatched after it had already blurred the editor",
  preBlurredButtonPress.refused === true,
  String(preBlurredButtonPress.refused),
);
document.fire("mouseup", press({ target: composerButton }));
await nextTick();
check(
  "supplied the click the pre-blurred press never produced",
  composerButtonClicks === 3,
  String(composerButtonClicks),
);

// A control's one-press path does not depend on remembering which editor was
// focused before: the press itself is enough.
document.activeElement = elementFor("prompt");
document.fire("focusout", press({ target: elementFor("prompt") }));
document.activeElement = null;
await nextTick();
const laterButtonPress = press({ target: composerButton });
document.fire("mousedown", laterButtonPress);
check(
  "kept a later button press on the one-click path",
  laterButtonPress.refused === true,
  String(laterButtonPress.refused),
);
document.fire("mouseup", laterButtonPress);
await nextTick();
check(
  "supplied that later press exactly once",
  composerButtonClicks === 4,
  String(composerButtonClicks),
);

// A dialog's box is the same case as the message box: a press on a control
// elsewhere in the window leaves it, and it still answers one click.
const dialogBox = elementFor("model-filter");
document.activeElement = dialogBox;
const filterButtonPress = press({ target: composerButton });
document.fire("mousedown", filterButtonPress);
check(
  "took the caret out of a dialog's box when a button was pressed",
  filterButtonPress.refused === true && document.activeElement !== dialogBox,
  `${filterButtonPress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
document.fire("mouseup", press({ target: composerButton }));
document.fire("click", press({ target: composerButton }));
await nextTick();

// Every activation control uses the same one-press path, even with no editing
// session: WebKit's focus default is kept off the press and the omitted click
// is supplied once.
document.activeElement = null;
const ordinaryButtonPress = press({ target: composerButton });
document.fire("mousedown", ordinaryButtonPress);
check(
  "kept a button's focus default off the press with no editor active",
  ordinaryButtonPress.refused === true,
  String(ordinaryButtonPress.refused),
);
document.fire("mouseup", ordinaryButtonPress);
await nextTick();
check(
  "supplied a button's first click with no editing session",
  composerButtonClicks === 5,
  String(composerButtonClicks),
);

// A composer control answers its first press even when the editing session
// ended in an earlier task than that press: its focus default is kept off the
// press, and the click WebKit withholds is supplied once.
const composerHost = elementFor("composer");
const composerOwnButton = new StubElement("button", "composer-own-button");
let composerOwnClicks = 0;
composerOwnButton.onclick = () => composerOwnClicks++;
composerHost.appendChild(composerOwnButton);
document.activeElement = null;
const composerOwnPress = press({ target: composerOwnButton });
document.fire("mousedown", composerOwnPress);
document.fire("mouseup", press({ target: composerOwnButton }));
await nextTick();
check(
  "answered a composer control's first press with no editor focused",
  composerOwnPress.refused === true && composerOwnClicks === 1,
  `${composerOwnPress.refused} / ${composerOwnClicks}`,
);
// The native click arriving after the supplied one is the same press, late: a
// menu toggled by it would otherwise open and shut on one press.
const lateClick = press({ target: composerOwnButton });
document.fire("click", lateClick);
if (!lateClick.stopped) composerOwnButton.onclick(lateClick);
check(
  "swallowed a native click that followed the supplied one",
  composerOwnClicks === 1 && lateClick.stopped === true,
  `${composerOwnClicks} / ${lateClick.stopped}`,
);
// The next press is a press of its own and is answered.
document.fire("mousedown", press({ target: composerOwnButton }));
document.fire("mouseup", press({ target: composerOwnButton }));
const nextClick = press({ target: composerOwnButton });
document.fire("click", nextClick);
if (!nextClick.stopped) composerOwnButton.onclick(nextClick);
await nextTick();
check(
  "answered the next composer press exactly once",
  composerOwnClicks === 2,
  String(composerOwnClicks),
);
composerOwnButton.remove();

// A link in the transcript answers its first press too, with the editor focused or not.
const transcriptLink = new StubElement("a", "transcript-link");
transcriptLink.setAttribute("href", "https://example.com/pr");
let transcriptLinkClicks = 0;
transcriptLink.onclick = () => transcriptLinkClicks++;
document.activeElement = null;
const linkPress = press({ target: transcriptLink });
document.fire("mousedown", linkPress);
document.fire("mouseup", press({ target: transcriptLink }));
await nextTick();
check(
  "answered a transcript link's first press once",
  linkPress.refused === true && transcriptLinkClicks === 1,
  `${linkPress.refused} / ${transcriptLinkClicks}`,
);

// A press into another text field is the browser's to place the caret with.
const otherField = new StubElement("input", "other-field");
document.activeElement = elementFor("prompt");
const fieldPress = press({ target: otherField });
document.fire("mousedown", fieldPress);
check(
  "left another text field's focus behavior to the browser",
  fieldPress.refused !== true,
  String(fieldPress.refused),
);
document.fire("mouseup", fieldPress);

// A non-editor input holding focus is not an editing session.
const checkbox = new StubElement("input", "checkbox");
checkbox.setAttribute("type", "checkbox");
document.activeElement = checkbox;
const checkboxButtonPress = press({ target: composerButton });
document.fire("mousedown", checkboxButtonPress);
check(
  "kept a button on the one-click path while a non-editor input held focus",
  checkboxButtonPress.refused === true,
  String(checkboxButtonPress.refused),
);
document.fire("mouseup", checkboxButtonPress);
await nextTick();

// A row the page wires a click to is a control, so a press on it leaves the box
// the reader was typing in too; a row with no click of its own is left native.
const composerRowControl = new StubElement("div", "composer-row-control");
composerRowControl.onclick = () => {};
document.activeElement = elementFor("prompt");
const rowControlPress = press({ target: composerRowControl });
document.fire("mousedown", rowControlPress);
check(
  "took the caret out of the box a clickable row's press left",
  rowControlPress.refused === true && document.activeElement === null,
  `${rowControlPress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
document.fire("click", press({ target: composerRowControl }));
document.fire("mouseup", rowControlPress);

const composerRowPress = press({ target: composerRow });
document.fire("mousedown", composerRowPress);
check(
  "left a row with no click of its own native while the editor had the caret",
  composerRowPress.refused !== true,
  String(composerRowPress.refused),
);
document.fire("mouseup", composerRowPress);

document.activeElement = elementFor("prompt");
const composerLinkPress = press({ target: composerLink });
document.fire("mousedown", composerLinkPress);
check(
  "took the caret out of the box a link's press left",
  composerLinkPress.refused === true && document.activeElement === null,
  `${composerLinkPress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
document.fire("click", press({ target: composerLink }));
document.fire("mouseup", composerLinkPress);
document.activeElement = null;

// Native disclosures and selects supply their own focus activation. Ending the
// editor before their press leaves that one press native rather than spending
// it on the editing session.
const disclosure = new StubElement("summary", "composer-disclosure");
document.activeElement = elementFor("prompt");
const disclosurePress = press({ target: disclosure });
document.fire("mousedown", disclosurePress);
check(
  "left a disclosure's opening press to the browser after ending the editor",
  disclosurePress.refused !== true && document.activeElement === null,
  `${disclosurePress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
document.fire("mouseup", disclosurePress);

const scope = new StubElement("select", "panel-scope");
document.activeElement = elementFor("prompt");
const scopePress = press({ target: scope });
document.fire("mousedown", scopePress);
check(
  "left a select's opening press to the browser after ending the editor",
  scopePress.refused !== true && document.activeElement === null,
  `${scopePress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
document.fire("mouseup", scopePress);
document.activeElement = null;

// A failed read is painted into the list instead of becoming an empty result.
for (const [name, listId, breakRead, read] of [
  [
    "MCP",
    "mcp-list",
    () => {
      mcpsError = "connection refused";
    },
    app.loadMcps,
  ],
  [
    "sessions",
    "sessions-list",
    () => {
      threadsError = "permission denied";
    },
    app.openSessions,
  ],
]) {
  const page = elementFor(listId);
  const list = new StubElement("div", listId);
  elements.set(listId, list);
  list.innerHTML = "";
  breakRead();
  await read();
  check(
    `painted the ${name} failure`,
    list.outline().includes("Could not"),
    list.outline() || "painted no failure",
  );
  elements.set(listId, page);
}
mcpsError = null;
threadsError = null;
elementFor("mcps-modal").hidden = true;
elementFor("sessions-modal").hidden = true;
await app.loadMcps();
await app.loadSessions();

document.activeElement = null;
elementFor("create-project-modal").hidden = true;

await typeAt("review @sr");
app.atKey({ key: "Escape" });
check("closed the list on Escape", atBox.hidden === true);
check("left a key the list does not own alone", app.atKey({ key: "a" }) === false);

// The caret moves without the value changing, so the ask carries wherever it
// landed rather than the end of the message.
await typeAt("review @src/main.rs more", 18);
check(
  "asked about the caret the reader moved into a reference",
  projectCalls("at_suggestions").at(-1)?.[1]?.caret === 18,
  JSON.stringify(projectCalls("at_suggestions").at(-1)),
);

// An answer that arrives after the value has moved on must not paint its rows
// under a caret they no longer belong to.
const held = [];
answerAt = (text) =>
  new Promise((resolve) =>
    held.push(() =>
      resolve({
        start: 0,
        end: 0,
        rows: [{ label: `from:${text}`, kind: "file", insert: `@${text} ` }],
      }),
    ),
  );
const firstAsk = app.requestAt();
composer.value = "review @sr/docs";
composer.selectionStart = 16;
const secondAsk = app.requestAt();
held[1]();
await secondAsk;
held[0]();
await firstAsk;
check(
  "painted the answer for the value that is there",
  String(atRows.children[0]?.innerHTML).includes("from:review @sr/docs"),
  atRows.outline(),
);
answerAt = (text) => defaultAtAnswer(text);

// An app that cannot answer leaves the list closed rather than throwing into
// the window, and a project that is not selected is not asked about at all.
atError = "could not read the project";
await typeAt("review @sr");
check("closed the list when the app refused", atBox.hidden === true);
atError = null;
calls.length = 0;
const project = app.state.project;
app.state.project = null;
await typeAt("review @sr");
check(
  "asked for nothing without a project",
  projectCalls("at_suggestions").length === 0 && atBox.hidden === true,
);
app.state.project = project;

navigator.platform = "MacIntel";
await typeAt("");
const beforeExample = projectCalls("send_prompt").length;
elementFor("computer-use").onclick();
const insertExample = elementFor("toast-list").children.at(-1).children[1].onclick();
elementFor("confirm-ok").click();
await insertExample;
check("inserted the TextEdit example for review without sending",
  composer.value.startsWith("@computer-use In the blank TextEdit document") &&
  projectCalls("send_prompt").length === beforeExample);

// The message is on its way, so the list has nothing left to complete.
await typeAt("review @sr");
app.state.agent = "review";
const skydiveLaunch = delayInvoke("open_skydive");
const pendingSkydive = elementFor("rail-skydive").onclick();
await elementFor("skydive").onclick();
check("both Skydive buttons share one pending launch", projectCalls("open_skydive").length === 1);
skydiveLaunch.reject("Skydive unavailable");
await pendingSkydive;
const guide = elementFor("toast-list").children.at(-1).children[1];
check("offered Skydive setup on launch failure", guide.textContent === "Setup guide");
await guide.onclick();
check("linked the official Skydive guide", projectCalls("open_url").at(-1)?.[1]?.url?.startsWith("https://help.openai.com/en/articles/20001745-"));
await elementFor("skydive").onclick();
check("allowed retry and preserved the draft", projectCalls("open_skydive").length === 2 && composer.value === "review @sr");
check("opened Skydive without forwarding the draft", JSON.stringify(projectCalls("open_skydive").at(-1)?.[1]) === "{}");
elementFor("computer-use").onclick();
elementFor("computer-use").onclick();
check("marked only this draft for Computer Use", composer.value === "@computer-use review @sr", composer.value);
const setup = elementFor("toast-list").children.at(-1).children[1].onclick();
check("explained app-specific Computer Use setup", elementFor("confirm-message").textContent.includes("System & App Protection Override"));
elementFor("confirm-ok").click();
await setup;
check("kept the existing draft through setup", composer.value === "@computer-use review @sr");
await app.send(false);
check("requested Computer Use on the marked turn", projectCalls("send_prompt").at(-1)?.[1].computerUse === true);
delete navigator.platform;
check("sent the selected agent through the turn bridge", projectCalls("send_prompt").at(-1)?.[1].profile?.agent === "review");
app.state.agent = "";
check(
  "closed the list when the message went out",
  atBox.hidden === true && composer.value === "",
  `${atBox.hidden} / ${composer.value}`,
);
app.state.busy = false;
app.state.runId = null;

// ---------- customization pages ----------
console.log("customization pages");
app.state.project = null;
calls.length = 0;
app.openProjectDirectory();
await elementFor("rail-plugins").onclick();
check("Plugins replaced Space without leaving a second destination open", elementFor("projects-page").hidden);
check("opened Customize without a project", !elementFor("customize-page").hidden && !elementFor("customize-sidebar").hidden);
check(
  "marked Plugins active on the Customize page",
  elementFor("rail-plugins").getAttribute("aria-current") === "page",
);
check("focused the Plugins title for the new page", document.activeElement === elementFor("plugins-title"));
check(
  "used the full content width for Plugins, Skills and MCP servers",
  /\.customize-content\s*\{\s*width:\s*100%;\s*min-width:\s*0;\s*\}/.test(sheet) &&
    !/\.customize-content\s*\{[^}]*max-width:/.test(sheet),
);
check(
  "drew skills as separate rows rather than one unbroken panel",
  shell.includes('id="skills-list" class="skill-list"') &&
    source.includes('row.className = "skill-card"') &&
    /\.skill-list\s*\{\s*display:\s*grid;\s*gap:\s*10px;\s*\}/.test(sheet) &&
    /\.skill-card\s*\{[^}]*border:\s*1px solid var\(--border\);[^}]*border-radius:\s*13px;/.test(sheet),
);
check("listed installed plugins in the sidebar", elementFor("customize-installed").outline().includes("helper"));
check("marked the app-managed plugin as built in", elementFor("plugin-list").outline().includes("Built in"));
check(
  "did not offer uninstall for the app-managed plugin",
  ![...elementFor("plugin-list").querySelectorAll("button")].some(
    (button) => button.title === "Uninstall builtin-helper",
  ),
);
check("showed available marketplace plugins", elementFor("plugin-list").outline().includes("search-tools"));
elementFor("customize-page").appendChild(elementFor("plugins-refresh"));
calls.length = 0;
document.fire("pointerdown", press({ target: elementFor("plugins-refresh") }));
await nextTick();
check(
  "refreshed Customize content on its first press",
  calls.some(([name]) => name === "plugin_catalog"),
  JSON.stringify(calls.map(([name]) => name)),
);
app.openSettings("appearance");
check("gave Settings its own page and selected rail icon", document.body.classList.contains("settings-open") && elementFor("customize-page").hidden && elementFor("settings").getAttribute("aria-current") === "page");
elementFor("settings-back").onclick();
check("returned from Settings with Back to app", elementFor("settings-modal").hidden && !document.body.classList.contains("settings-open"));
await app.openCustomize();
check("switched from Settings to Customize without overlapping pages", elementFor("settings-modal").hidden && !document.body.classList.contains("settings-open") && !elementFor("customize-page").hidden);
await app.mutatePlugin("install", "search-tools", "team");
check("installed through the shared plugin command", projectCalls("change_plugin").at(-1)?.[1]?.marketplace === "team" && elementFor("customize-installed").outline().includes("search-tools"));
await app.mutatePlugin("disable", "helper");
check("refreshed disabled state", elementFor("plugin-list").outline().includes("Disabled"));
await app.mutatePlugin("uninstall", "search-tools");
check("removed an uninstalled plugin from the sidebar", !elementFor("customize-installed").outline().includes("search-tools"));
elementFor("plugin-search").value = "no-such-plugin";
app.renderPlugins();
check("filtered plugin search", !elementFor("plugin-list").outline().includes("plugin-card"));
elementFor("plugin-search").value = "";
pluginsError = "registry unavailable";
await app.openCustomize();
check("reported plugin failures", elementFor("plugin-message").textContent.includes("registry unavailable"));
pluginsError = null;
await app.openCustomize("mcps");
check("offered a project choice instead of probing no project", projectCalls("mcp_servers").length === 0 && elementFor("mcp-list").outline().includes("Choose a project"));
document.fire("mousedown", press({ target: elementFor("customize-mcps") }));
check("kept the MCP page open when navigating in the sidebar", !elementFor("mcps-modal").hidden);
await app.openCustomize("skills");
check("gave skills a full page and project prompt", !elementFor("skills-page").hidden && elementFor("skills-list").outline().includes("Choose a project"));
document.fire("pointerdown", press({ target: elementFor("customize-plugins") }));
check(
  "switched from Skills to Plugins on the first press",
  !elementFor("plugins-page").hidden && elementFor("skills-page").hidden,
);
const lateCustomizeClick = press({ target: elementFor("customize-plugins"), isTrusted: true });
document.fire("click", lateCustomizeClick);
if (!lateCustomizeClick.stopped) elementFor("customize-plugins").onclick(lateCustomizeClick);
check(
  "consumed the native click paired with a Customize press",
  lateCustomizeClick.stopped === true && !elementFor("plugins-page").hidden,
);
app.navBack();
check("returned to the chat with Back", elementFor("customize-page").hidden && !document.body.classList.contains("customizing"));
elementFor("mcp-list").innerHTML = "";

// ---------- /mcp ----------

const driveMcps = async () => {
  elementFor("mcp-list").children = [];
  elementFor("prompt").value = "/mcp";
  await app.send(false);
  return elementFor("mcp-list").outline();
};

console.log("/mcp");
app.state.project = null;
calls.length = 0;
let opened = await driveMcps();
check("consumed the composer line instead of prompting", projectCalls("send_prompt").length === 0);
check("did not ask the core for a project it has", projectCalls("mcp_servers").length === 0);
check("said a project is needed", status() === "Select a project first.", status());
check("left the dialog closed", elementFor("mcps-modal").hidden === true);
check("painted nothing", opened.trim() === "", opened);

app.state.project = "/home/dev/Projects/oxide";
calls.length = 0;
opened = await driveMcps();
check("asked for this project's servers", projectCalls("mcp_servers")[0]?.[1]?.project === app.state.project);
check("opened the dialog", elementFor("mcps-modal").hidden === false);
check("cleared the composer", elementFor("prompt").value === "");
for (const [name, state, text] of [
  ["filesystem", "connected", "Connected"],
  ["context7", "needs-auth", "Needs Auth"],
  ["docs", "disabled", "Disabled"],
]) {
  check(`listed ${name} as ${state}`, opened.includes(`mcp-name: ${name}`) && opened.includes(`mcp-status state-${state}: ${text}`), opened);
}
check(
  "showed the transport, detail and source of a server",
  opened.includes("stdio · npx -y @modelcontextprotocol/server-filesystem /tmp") &&
    opened.includes("source: global") &&
    opened.includes("http · https://mcp.context7.com/mcp/oauth (oauth)"),
  opened,
);
// The toggle writes through the core and redraws from its answer.
const rowFor = (name) =>
  elementFor("mcp-list").children.find((row) =>
    row.children[0].children[0].textContent === name,
  );
check("a row exposes its name, status and toggle", Boolean(rowFor("filesystem")));
check(
  "showed the exposure, tool count and description of a server",
  opened.includes("mcp-exposure exposure-deferred: deferred") &&
    opened.includes("mcp-detail: stdio · npx -y @modelcontextprotocol/server-filesystem /tmp · 11 tools") &&
    opened.includes("mcp-description: Read and write files under a directory") &&
    opened.includes("mcp-exposure exposure-hidden: hidden"),
  opened,
);
check(
  "offered a power switch for a running server and for a stopped one",
  String(rowFor("filesystem").children[0].children[2].children[1].title).startsWith("Disable filesystem") &&
    String(rowFor("docs").children[0].children[2].children[1].title).startsWith("Enable docs"),
  elementFor("mcp-list").outline(),
);
check(
  "painted each switch as an icon, sized to the row",
  rowFor("filesystem").children[0].children[2].children[1].className === "icon mcp-toggle on" &&
    rowFor("docs").children[0].children[2].children[1].className === "icon mcp-toggle" &&
    rowFor("filesystem").children[0].children[2].children[1].innerHTML.includes("<svg"),
  elementFor("mcp-list").outline(),
);
check(
  "offered browser authorization only for a server that needs it",
  rowFor("context7").children[0].children[2].children.length === 4 &&
    rowFor("context7").children[0].children[2].children[1].className === "mcp-authorize" &&
    rowFor("filesystem").children[0].children[2].children.length === 3,
  elementFor("mcp-list").outline(),
);
check(
  "offered a project-only switch only for a server defined outside the project",
  rowFor("filesystem").children[0].children[2].children[2].className === "mcp-local" &&
    rowFor("filesystem").children[0].children[2].children[2].textContent === "Off only in this project" &&
    !rowFor("docs").children[0].children[2].children.some((child) => child.className === "mcp-local"),
  elementFor("mcp-list").outline(),
);
const authorize = rowFor("context7").children[0].children[2].children[1];
calls.length = 0;
await authorize.onclick();
check(
  "asked the core to open the browser with the server's scope",
  JSON.stringify(projectCalls("authorize_mcp_server")[0]?.[1]) ===
    JSON.stringify({ project: app.state.project, name: "context7", scope: "global" }),
  JSON.stringify(projectCalls("authorize_mcp_server")),
);
check(
  "redrew the authorized server from the core's answer",
  rowFor("context7").children[0].children[1].textContent === "Connected" &&
    rowFor("context7").children[0].children[2].children.length === 3,
  elementFor("mcp-list").outline(),
);
check("reported authorization outside the composer", toastText() === "context7 authorized", toastText());

// The exposure chip cycles deferred → direct → hidden in the file that defines
// the server, and the dialog redraws from the core's answer.
const exposure = rowFor("filesystem").children[0].children[2].children[0];
check(
  "labelled the chip with how the server's tools reach the model",
  exposure.textContent === "deferred" && exposure.title.includes("Exposure of filesystem: deferred"),
  exposure.title,
);
calls.length = 0;
await exposure.onclick();
check(
  "asked the core for the next exposure in the server's own scope",
  JSON.stringify(projectCalls("set_mcp_exposure")[0]?.[1]) ===
    JSON.stringify({ project: app.state.project, name: "filesystem", exposure: "direct", scope: "global" }),
  JSON.stringify(projectCalls("set_mcp_exposure")),
);
check(
  "redrew the new exposure and reported it",
  rowFor("filesystem").children[0].children[2].children[0].textContent === "direct" &&
    rowFor("filesystem").children[0].children[2].children[0].className === "mcp-exposure exposure-direct" &&
    toastText() === "filesystem is now direct",
  elementFor("mcp-list").outline() + " / " + toastText(),
);

const toggle = rowFor("filesystem").children[0].children[2].children[1];
calls.length = 0;
await toggle.onclick();
check(
  "asked the core to turn the server off in this project",
  JSON.stringify(projectCalls("set_mcp_server")[0]?.[1]) ===
    JSON.stringify({ project: app.state.project, name: "filesystem", enabled: false, scope: "global" }),
  JSON.stringify(projectCalls("set_mcp_server")),
);
const after = elementFor("mcp-list").outline();
check(
  "redrew from the core's answer",
  rowFor("filesystem").children[0].children[1].textContent === "Disabled" &&
    String(rowFor("filesystem").children[0].children[2].children[1].title).startsWith("Enable filesystem") &&
    rowFor("filesystem").children[0].children[2].children[1].className === "icon mcp-toggle",
  after,
);
check("reported the toggle outside the composer", toastText() === "filesystem disabled", toastText());

// The project-only switch writes an override for this project, not the global
// entry, and the row then offers to turn it back on here.
const local = rowFor("filesystem").children[0].children[2].children[2];
check(
  "relabelled the project-only switch once the server was off",
  local.textContent === "On only in this project",
  elementFor("mcp-list").outline(),
);
calls.length = 0;
await local.onclick();
check(
  "asked the core to turn it back on for this project alone",
  JSON.stringify(projectCalls("set_mcp_server")[0]?.[1]) ===
    JSON.stringify({ project: app.state.project, name: "filesystem", enabled: true, scope: "project", local: true }),
  JSON.stringify(projectCalls("set_mcp_server")),
);
check(
  "reported the project-only change from the core's answer",
  rowFor("filesystem").children[0].children[1].textContent === "Connected" &&
    toastText() === "filesystem enabled in this project",
  elementFor("mcp-list").outline() + " / " + toastText(),
);

// A failing core call is shown, not swallowed into an empty dialog.
mcpsError = "connection refused";
await driveMcps();
const failed = elementFor("mcp-list").innerHTML;
check("showed why the listing failed", String(failed).includes("connection refused"), String(failed));
mcpsError = null;

// Only the bare command is the app's own; an argument is the agent's.
calls.length = 0;
elementFor("mcp-list").children = [];
elementFor("mcps-modal").hidden = true;
elementFor("prompt").value = "/mcp list";
await app.send(false);
check(
  "sent `/mcp list` on as a prompt",
  projectCalls("send_prompt")[0]?.[1]?.prompt === "/mcp list",
  JSON.stringify(projectCalls("send_prompt")),
);
check(
  "left the dialog closed and asked for nothing",
  elementFor("mcps-modal").hidden === true && projectCalls("mcp_servers").length === 0,
);
app.state.busy = false;
app.state.runId = null;

// ---------- /session ----------

console.log("/session");
// A command the app performs itself never reaches the model, and the list is
// drawn in the app rather than handed to the window as a native picker.
app.state.project = "/home/dev/Projects/oxide";
app.state.projects = [
  { id: "/home/dev/Projects/oxide", name: "oxide", path: "/home/dev/Projects/oxide" },
];
elementFor("sessions-modal").hidden = true;
calls.length = 0;
const handled = await app.runSlashCommand("/session");
check("consumed the command instead of prompting", handled === true && projectCalls("send_prompt").length === 0);
check("asked the core for the project's threads", projectCalls("all_sessions").length === 1, JSON.stringify(projectCalls("all_sessions")));
check("opened the dialog", elementFor("sessions-modal").hidden === false);

const listed = elementFor("sessions-list").children;
check("listed this project's threads only", listed.length === 2, String(listed.length));
check(
  "named a thread by its name, and an unnamed one by what was sent",
  listed[0]?.children[0]?.children[0]?.textContent === "Fix the flaky test" &&
    listed[1]?.children[0]?.children[0]?.textContent === "say hi",
  elementFor("sessions-list").outline(),
);
check(
  "said how long ago it was used and how much is in it",
  listed[0]?.children[0]?.children[1]?.textContent === "7m ago · 195 messages" &&
    listed[1]?.children[0]?.children[1]?.textContent === "3d ago · 1 message",
  elementFor("sessions-list").outline(),
);
check(
  "titled a row with the words it shows rather than its own elements",
  listed[0]?.title === "Fix the flaky test — 7m ago · 195 messages" &&
    listed[1]?.title === "say hi — 3d ago · 1 message",
  String(listed[0]?.title),
);

// Picking a row opens that thread and closes the dialog; the row is a button so
// the keyboard reaches it too.
calls.length = 0;
check("made each row a button", listed[0]?.tagName.toLowerCase() === "button");
await listed[0].onclick();
check("closed the dialog on the pick", elementFor("sessions-modal").hidden === true);
check(
  "loaded the thread that was picked",
  projectCalls("session_messages")[0]?.[1]?.id === "fe0031b1",
  JSON.stringify(projectCalls("session_messages")),
);
check("left `/session <id>` to the agent", (await app.runSlashCommand("/session fe0031b1")) === false);

threads = [];
// With no thread open either: the thread the window is in is listed even when
// the store has none, so an empty listing is the case with nothing open at all.
const openThread = app.state.session;
app.state.session = null;
await app.runSlashCommand("/session");
check(
  "said so when the project has no threads",
  elementFor("sessions-list").innerHTML.includes("No threads for this project yet"),
  elementFor("sessions-list").innerHTML,
);
app.state.session = openThread;

// A store that cannot be read is not the same as a project with no threads, and
// saying so is the whole point of a listing opened where it was asked.
threadsError = "permission denied";
await app.runSlashCommand("/session");
check(
  "showed why the thread listing failed instead of an empty one",
  elementFor("sessions-list").innerHTML.includes("permission denied") &&
    !elementFor("sessions-list").innerHTML.includes("No threads for this project yet"),
  elementFor("sessions-list").innerHTML,
);
threadsError = null;

threads = existing;
app.state.sessions = existing;
elementFor("sessions-modal").hidden = true;

// ---------- the Add-project dialog ----------

console.log("create project");
app.state.project = null;
app.openCreateProject();
check("opened the dialog with empty fields", elementFor("create-project-name").value === "" && elementFor("create-project-path").value === "");
check("kept the dialog open until it is saved", elementFor("create-project-modal").hidden === false);
check("focused the name and kept manual path entry folded initially", document.activeElement === elementFor("create-project-name") && elementFor("create-project-source-options").open === false);
elementFor("create-project-source-options").open = true;
elementFor("create-project-close").click();
check("cancelled the project from the header close button", elementFor("create-project-modal").hidden === true);
app.openCreateProject();
check("reset manual path entry when the dialog reopened", elementFor("create-project-source-options").open === false);

elementFor("create-project-path").value = "~/Projects/oxide";
app.addCreateProjectTypedPath();
check("took the typed path as a folder", app.createProjectState.folders.length === 1, JSON.stringify(app.createProjectState.folders));
check("named the project after the folder", elementFor("create-project-name").value === "oxide", elementFor("create-project-name").value);
check("listed the folder as removable", elementFor("create-project-folders").outline().includes("oxide"), elementFor("create-project-folders").outline());

calls.length = 0;
await app.saveCreateProject();
const created = projectCalls("create_project")[0]?.[1];
check(
  "asked the core to create it from the folder",
  JSON.stringify(created) === JSON.stringify({ name: "oxide", folders: ["~/Projects/oxide"] }),
  JSON.stringify(created),
);
check("closed the dialog", elementFor("create-project-modal").hidden === true);
check("selected the new project", app.state.project === "/tmp/oxide", String(app.state.project));

createError = "Failed to add folder /tmp/oxide: No such file or directory";
app.state.project = null;
app.openCreateProject();
elementFor("create-project-path").value = "/tmp/oxide";
app.addCreateProjectTypedPath();
await app.saveCreateProject();
const message = elementFor("create-project-error").textContent;
check("reported why the project could not be added", String(message).includes("No such file or directory"), String(message));
check("left the dialog open to correct it", elementFor("create-project-modal").hidden === false);
createError = null;

// ---------- attachment previews ----------

console.log("attachments");
const shot = "data:image/png;base64,iVBORw0KGgo=";
check("kept an image attachment", app.addAttachment("shot.png", shot) === true);
const chips = () => elementFor("attachments").children;
const chip = chips()[0];
// The chip is [thumbnail, name, remove]; the thumbnail is the button that opens
// the full-size preview, which is what makes the image inspectable before it is
// sent to a model that may be looking at a downscaled copy.
const opener = chip && chip.children[0];
check(
  "showed a thumbnail that opens the full image",
  opener?.tagName.toLowerCase() === "button" && opener.children[0]?.src === shot,
  elementFor("attachments").outline(),
);
check("named the attachment", chip?.children[1]?.textContent === "shot.png", chip?.children[1]?.textContent);
// WebKit drags a picture out of the page by default, and a drag started on the
// thumbnail is the one gesture whose click is withheld, so the picture is not
// allowed to become one in the first place.
check(
  "let a thumbnail not be dragged out of the composer",
  opener?.children[0]?.draggable === false &&
    /\.att-open img \{ -webkit-user-drag: none;[^}]*\}/.test(sheet),
  String(opener?.children[0]?.draggable),
);
document.activeElement = opener;
opener.focused = false;
elementFor("image-view-close").focused = false;
opener.onclick();
check(
  "opened the full-size preview",
  elementFor("image-view-img").src === shot && elementFor("image-modal").hidden === false,
  String(elementFor("image-modal").hidden),
);
check(
  "moved focus into the full-size preview",
  document.activeElement === elementFor("image-view-close"),
  document.activeElement?.id,
);
let trappedPreviewTab = false;
elementFor("image-modal").fire("keydown", {
  key: "Tab",
  preventDefault() { trappedPreviewTab = true; },
});
check(
  "kept keyboard focus inside the full-size preview",
  trappedPreviewTab && document.activeElement === elementFor("image-view-close"),
  `${trappedPreviewTab} / ${document.activeElement?.id}`,
);
elementFor("image-view-close").onclick();
check(
  "closed it again and returned focus to its thumbnail",
  elementFor("image-modal").hidden === true && document.activeElement === opener,
  `${elementFor("image-modal").hidden} / ${document.activeElement?.id}`,
);
check(
  "gave the preview an icon to close it with",
  /id="image-view-close"[^>]*aria-label="Close"[^>]*>✕$/.test(buttonFor("image-view-close")),
  buttonFor("image-view-close"),
);
check(
  "put that icon outside the picture, in the preview's own head row",
  /class="image-head"[\s\S]*id="image-view-close"[\s\S]*id="image-view-img"/.test(shell) &&
    /\.image-view \{[^}]*flex-direction: column;[^}]*\}/.test(sheet) &&
    !/class="image-frame"/.test(shell) &&
    !/#image-view-close \{[^}]*position: absolute;[^}]*\}/.test(sheet) &&
    /#image-view-close \{ color: var\(--error\); \}/.test(sheet),
  `${shellAt("class=\"image-head\"")} / ${sheet.indexOf("#image-view-close {")}`,
);
// Every button the shell declares is wired to an action of its own.
const shellButtons = [...shell.matchAll(/<button[^>]*\bid="([^"]+)"/g)].map((m) => m[1]);
const unwiredButtons = shellButtons.filter((id) => typeof elementFor(id).onclick !== "function");
check(
  "wired every button the shell declares to an action",
  shellButtons.length > 0 && unwiredButtons.length === 0,
  unwiredButtons.join(", "),
);
// The thumbnail is an ordinary button, so a keyboard activation fires the same
// click a mouse does: the picture never becomes a drag instead.
elementFor("image-modal").hidden = true;
opener.onclick({ detail: 0 });
check(
  "opened the preview from the thumbnail's click",
  elementFor("image-view-img").src === shot && elementFor("image-modal").hidden === false,
  String(elementFor("image-modal").hidden),
);
elementFor("image-view-close").onclick();

check("kept a PDF attachment", app.addAttachment("report.pdf", "data:application/pdf;base64,AA") === true);
const pdf = chips()[1];
check(
  "gave a PDF the app's own file glyph instead of a thumbnail",
  pdf?.children[0]?.className === "att-file" && pdf.children[0].innerHTML === app.ICONS.file,
  elementFor("attachments").outline(),
);
// Its ✕ is a drawing too, the same one a row's delete wears.
check(
  "drew the chip's remove as the app's own glyph",
  pdf?.children[2]?.className === "att-remove" && pdf.children[2].innerHTML === app.ICONS.close,
  elementFor("attachments").outline(),
);
// A text file rides along as its own text and a TIFF is an image the core
// converts, so neither is turned away for its type; both wear the file glyph,
// since there is no picture to draw for either.
check(
  "kept a text attachment",
  app.addAttachment("notes.txt", "data:text/plain;base64,YQ==") === true,
  status(),
);
const notes = chips()[2];
check(
  "gave a text file the app's own file glyph instead of a thumbnail",
  notes?.children[0]?.className === "att-file",
  elementFor("attachments").outline(),
);
check(
  "kept an image the core converts",
  app.addAttachment("scan.tif", "data:image/tiff;base64,AA") === true,
  status(),
);
app.state.attachments = [];

// A paste or a pick reads the file into a data URL before anything else, so
// the size is checked first: an over-large file never becomes a string in the
// webview, and the core would refuse it at the far end anyway.
await app.addAttachmentFiles([
  { name: "huge.pdf", size: 26 * 1024 * 1024, type: "application/pdf", dataUrl: "data:application/pdf;base64,AA" },
]);
check(
  "refused a file past the attachment limit without reading it",
  app.state.attachments.length === 0 && status().includes("the attachment limit is 20.0 MB"),
  status(),
);
await app.addAttachmentFiles([
  { name: "small.pdf", size: 1024, type: "application/pdf", dataUrl: "data:application/pdf;base64,AA" },
]);
check(
  "attached the file that was within the limit",
  app.state.attachments.length === 1 && app.state.attachments[0].name === "small.pdf",
  JSON.stringify(app.state.attachments),
);
app.state.attachments = [];

// The type a browser declared is no gate: the core reads the bytes a data URL
// carries, and a picked source file can arrive typed
// `application/octet-stream`, so refusing on the declared type is how a valid
// attachment never reaches it. The size is the one thing decided before the
// read, which the file past the limit above shows.
await app.addAttachmentFiles([
  {
    name: "notes.md",
    size: 1024,
    type: "application/octet-stream",
    dataUrl: "data:application/octet-stream;base64,IyBub3Rlcwo=",
  },
]);
check(
  "attached a text file the browser typed as a generic blob",
  app.state.attachments.length === 1 && app.state.attachments[0].name === "notes.md",
  JSON.stringify(app.state.attachments),
);
app.state.attachments = [];
// A blob the browser did not type is decided by the data URL it becomes.
await app.addAttachmentFiles([
  { name: "shot.png", size: 1024, type: "", dataUrl: "data:image/png;base64,AA" },
]);
check(
  "attached an untyped blob that reads as an image",
  app.state.attachments.length === 1 && app.state.attachments[0].name === "shot.png",
  JSON.stringify(app.state.attachments),
);
app.state.attachments = [];

// macOS refuses a webview's read of a copied file in the Desktop, Documents or
// Downloads folder. A paste asks the harness, which reads the pasteboard the
// way the terminal's Ctrl+V does; the picker never falls back, since a file the
// reader chose is not the clipboard.
clipboardAnswer = { name: "clipboard-icon.png", dataUrl: "data:image/png;base64,AA" };
await app.addAttachmentFiles([{ name: "Earlier Lines.png", size: 1024, type: "image/png" }], {
  fallbackToClipboard: true,
});
check(
  "attached the pasteboard picture when a pasted file could not be read",
  app.state.attachments.length === 1 && app.state.attachments[0].name === "clipboard-icon.png",
  JSON.stringify(app.state.attachments),
);
app.state.attachments = [];
await app.addAttachmentFiles([{ name: "Earlier Lines.png", size: 1024, type: "image/png" }]);
check(
  "did not reach for the clipboard for a file the reader picked",
  app.state.attachments.length === 0,
  JSON.stringify(app.state.attachments),
);
clipboardAnswer = null;

check("opened the picker to core-supported text and source files",
  !/<input\b[^>]*id="attach-input"[^>]*\baccept=/.test(shell));
const pastedDocument = { name: "pasted.pdf", size: 12, dataUrl: "data:application/pdf;base64,cGRm" };
let filePastePrevented = false;
elementFor("prompt").fire("paste", {
  clipboardData: { files: [pastedDocument], items: [] },
  preventDefault() { filePastePrevented = true; },
});
await nextTick();
check("pasted a PDF file without inserting it as text",
  filePastePrevented && app.state.attachments[0]?.name === "pasted.pdf");
app.state.attachments = [];

const dragTransfer = { types: ["Files"], files: [
  { name: "dropped.rs", size: 10, dataUrl: "data:text/plain;base64,Zm4gbWFpbigpe30=" },
] };
let fileDragPrevented = false;
elementFor("composer").fire("dragover", {
  dataTransfer: dragTransfer,
  preventDefault() { fileDragPrevented = true; },
});
check("showed a copy target while dragging files over the composer",
  fileDragPrevented && dragTransfer.dropEffect === "copy" &&
  elementFor("composer").classList.contains("file-drag-over"));
let fileDropPrevented = false;
elementFor("composer").fire("drop", {
  dataTransfer: dragTransfer,
  preventDefault() { fileDropPrevented = true; },
});
await nextTick();
check("attached dropped source files and cleared the drop target",
  fileDropPrevented && app.state.attachments[0]?.name === "dropped.rs" &&
  !elementFor("composer").classList.contains("file-drag-over"));
const documentBubble = app.bubble("user", "Review this", app.state.attachments);
check("kept source file cards visible after sending",
  documentBubble.querySelector(".att-name")?.textContent === "dropped.rs");
let textDragPrevented = false;
elementFor("composer").fire("dragover", {
  dataTransfer: { types: ["text/plain"] },
  preventDefault() { textDragPrevented = true; },
});
check("left text dragging to the editor", !textDragPrevented);
app.state.attachments = [];

const pendingFileRead = app.addAttachmentFiles([pastedDocument]);
app.state.attachments = [];
await pendingFileRead;
check("did not attach a late file read to a different draft", app.state.attachments.length === 0);
app.state.attachments = Array.from({ length: 8 }, (_, index) => ({
  name: `file-${index}.txt`, dataUrl: `data:text/plain;base64,${index}`,
}));
const readsBeforeLimit = attachmentFileReads;
await app.addAttachmentFiles([pastedDocument]);
check("stopped at eight attachments before reading another file",
  attachmentFileReads === readsBeforeLimit && app.state.attachments.length === 8);
app.state.attachments = [];

// A chip is [thumbnail, name, remove]: each button is clicked on its own, and
// the browser delivers the click to the one under the pointer rather than to
// the chip around it.
app.addAttachment("shot.png", shot);
const chipRemove = chips()[0].querySelector(".att-remove");
chipRemove.onclick(press({ target: chipRemove }));
check(
  "removed the chip from its own ✕, without opening the picture beside it",
  app.state.attachments.length === 0 && elementFor("image-modal").hidden === true,
  `${app.state.attachments.length} / ${elementFor("image-modal").hidden}`,
);
elementFor("help-modal").hidden = false;
elementFor("help-close").onclick(press());
check(
  "closed a dialog from its own button",
  elementFor("help-modal").hidden === true,
  String(elementFor("help-modal").hidden),
);

// A dialog goes away from the room around it as well as from its own button: the
// backdrop is the app, and a press there means "not this". The press answers
// through the button the dialog already has, so its own teardown runs either way.
elementFor("help-modal").hidden = false;
document.fire("click", press({ target: elementFor("help-modal") }));
check(
  "closed a dialog from the room around it",
  elementFor("help-modal").hidden === true,
  String(elementFor("help-modal").hidden),
);
elementFor("help-modal").hidden = false;
const inTheDialog = new StubElement("div");
inTheDialog.parentNode = elementFor("help-modal");
document.fire("click", press({ target: inTheDialog }));
check(
  "kept a dialog a press landed inside",
  elementFor("help-modal").hidden === false,
  String(elementFor("help-modal").hidden),
);
elementFor("help-modal").hidden = true;

// The buttons a dialog exists to offer are not a backdrop's to press: a tool
// waiting on an approval is answered by one of its three, and a press outside it
// answers nothing.
elementFor("approval").hidden = false;
document.fire("click", press({ target: elementFor("approval") }));
check(
  "answered nothing for a press outside the approval",
  elementFor("approval").hidden === false,
  String(elementFor("approval").hidden),
);
elementFor("approval").hidden = true;

// The confirm dialog's Cancel is what the backdrop presses, so the promise the
// caller is waiting on settles as cancelled instead of hanging.
const confirmed = app.confirmDialog("Delete thread", "This cannot be undone.");
document.fire("click", press({ target: elementFor("confirm-modal") }));
check(
  "cancelled the confirm dialog from the room around it",
  (await confirmed) === false && elementFor("confirm-modal").hidden === true,
  `${elementFor("confirm-modal").hidden}`,
);

// The listings above the composer have no backdrop: the rest of the window is
// what is outside them. The press is taken on the mousedown, since the click of
// the control that opens one is still to come — closing there would shut the
// listing in the same breath it was asked for.
elementFor("mcps-modal").hidden = false;
const inTheListing = new StubElement("button");
inTheListing.parentNode = elementFor("mcps-modal");
document.fire("mousedown", press({ target: inTheListing }));
check(
  "kept a listing a press landed inside",
  elementFor("mcps-modal").hidden === false,
  String(elementFor("mcps-modal").hidden),
);
document.fire("mousedown", press({ target: elementFor("transcript") }));
check(
  "kept the MCP page open on a press outside its listing",
  elementFor("mcps-modal").hidden === false,
  String(elementFor("mcps-modal").hidden),
);
elementFor("sessions-modal").hidden = false;
document.fire("mousedown", press({ target: elementFor("prompt") }));
check(
  "closed the session listing the same way",
  elementFor("sessions-modal").hidden === true,
  String(elementFor("sessions-modal").hidden),
);

// A link opens once per click, and through the app, because the webview cannot
// navigate to a remote page itself.
const link = new StubElement("a");
link.setAttribute("href", "https://example.com/docs");
elementFor("transcript").appendChild(link);
const openedLinks = () => calls.filter(([name]) => name === "open_url");
calls.length = 0;
document.fire("click", press({ target: link }));
check(
  "opened a link from a click, through the app",
  openedLinks().length === 1 && openedLinks()[0][1]?.url === "https://example.com/docs",
  JSON.stringify(calls),
);
calls.length = 0;
document.fire("click", press({ target: elementFor("transcript") }));
check(
  "left a click that landed on no link alone",
  openedLinks().length === 0,
  JSON.stringify(calls),
);
link.draggable = true;
calls.length = 0;
document.fire("pointerdown", press({ target: link }));
await nextTick();
check(
  "treated a link, draggable by default, as a control on its first press",
  app.firstPressControl?.(press({ target: link })) === link,
  JSON.stringify(calls),
);
link.remove();
calls.length = 0;
{
  const sendButton = elementFor("send");
  const wasDisabled = sendButton.disabled;
  const wasClick = sendButton.onclick;
  let sent = 0;
  sendButton.disabled = false;
  sendButton.className = `${sendButton.className} composer-action`.trim();
  await new Promise((resolve) => setTimeout(resolve, 150));
  sendButton.onclick = () => { sent += 1; };
  document.fire("mousedown", press({ target: sendButton }));
  check("acted on Send's mouse press when no pointer press arrived", sent === 1, String(sent));
  document.fire("pointerdown", press({ target: sendButton }));
  document.fire("mousedown", press({ target: sendButton }));
  check("acted once when the pointer press and the mouse press both arrived", sent === 2, String(sent));
  sendButton.disabled = wasDisabled;
  sendButton.onclick = wasClick;
}
{
  const dialogField = document.createElement("input");
  const dialogActions = document.createElement("div");
  dialogActions.className = "dialog-actions";
  const dialogSubmit = document.createElement("button");
  let submitted = 0;
  dialogSubmit.onclick = () => { submitted += 1; };
  dialogActions.appendChild(dialogSubmit);
  document.body.append(dialogField, dialogActions);
  document.activeElement = dialogField;
  await new Promise((resolve) => setTimeout(resolve, 150));
  document.fire("mousedown", press({ target: dialogSubmit }));
  document.fire("mouseup", press({ target: dialogSubmit }));
  document.fire("click", press({ target: dialogSubmit }));
  check(
    "acted once on a dialog button's mouse press while its answer field had the caret",
    submitted === 1,
    String(submitted),
  );
  dialogField.remove();
  dialogActions.remove();
  document.activeElement = null;
}

console.log("questions");
app.state.project = "/home/dev/Projects/oxide";
app.state.pendingQuestion = null;
calls.length = 0;
app.showQuestion({
  id: 42,
  questions: [
    {
      header: "Database",
      question: "Which database should the migration target?",
      options: [
        { label: "Postgres", description: "The production store" },
        { label: "SQLite", description: "Local development" },
      ],
    },
    {
      question: "Which extras?",
      multiSelect: true,
      options: [{ label: "Indexes" }, { label: "Fixtures" }],
    },
  ],
});
const dialog = elementFor("question-body");
const blocks = dialog.children;
/// The dash per question, which says where in the list the reader is.
const dashes = () => elementFor("question-progress").children;
check("opened the question dialog", elementFor("question").hidden === false);
check(
  "asked the question it opens on, with that question's own header above it",
  elementFor("question-title").textContent === "Which database should the migration target?" &&
    elementFor("question-header").textContent === "Database" &&
    elementFor("question-header").hidden === false,
  `${elementFor("question-header").textContent} / ${elementFor("question-title").textContent}`,
);
check(
  "counted the questions and marked the one being asked",
  elementFor("question-step").textContent === "1 of 2 questions" &&
    elementFor("question-step-row").hidden === false &&
    dashes().length === 2 &&
    dashes()[0].className.includes("current") &&
    dashes()[1].className.includes("todo"),
  `${elementFor("question-step").textContent} ${dashes().map((dash) => dash.className).join(",")}`,
);
check(
  "asked one question at a time",
  blocks.length === 2 && blocks[0].hidden === false && blocks[1].hidden === true,
  blocks.map((block) => block.hidden).join(","),
);
check(
  "named the single question's hint",
  elementFor("question-hint").textContent === "Select one answer" &&
    elementFor("question-hint").hidden === false,
  elementFor("question-hint").textContent,
);
const firstBlock = blocks[0];
const optionRows = firstBlock.children.filter((row) => row.tagName === "LABEL");
check(
  "offered a single answer's options as radios",
  optionRows.length === 3 && optionRows.every((row) => row.children[0].type === "radio"),
  dialog.outline(),
);
check(
  "preselected a single-answer question's first option",
  optionRows[0].children[0].checked === true && optionRows[1].children[0].checked === false,
  dialog.outline(),
);
check(
  "painted each option's description under its label",
  firstBlock.outline().includes("The production store"),
  firstBlock.outline(),
);
// The user's own wording is one of the choices, the way the dialog it follows
// offers it, with the field to type it in under the row.
check(
  "offered the user's own answer as a choice with a field under it",
  optionRows[2].children[1].textContent === "Type your own answer" &&
    optionRows[2].children[0].value === "" &&
    firstBlock.querySelector(".question-free").placeholder === "Type your answer…",
  firstBlock.outline(),
);

// A choice row keeps the editor focused through mousedown for the same WebKit
// reason as a button, then its one native click activates the input it labels.
const secondRadio = optionRows[1].control;
let radioActivations = 0;
secondRadio.click = () => {
  radioActivations++;
  secondRadio.checked = true;
};
document.activeElement = firstBlock.querySelector(".question-free");
const radioLabelPress = press({ target: optionRows[1] });
document.fire("mousedown", radioLabelPress);
check(
  "kept the question editor focused while a radio row was pressed",
  radioLabelPress.refused === true,
  String(radioLabelPress.refused),
);
// The row's one browser click activates the input it labels after mouseup; the
// page must not supply a second.
document.fire("mouseup", radioLabelPress);
document.fire("click", press({ target: optionRows[1] }));
secondRadio.click();
await nextTick();
check(
  "handled the radio row's native activation once",
  radioActivations === 1 && secondRadio.checked === true,
  `${radioActivations} / ${secondRadio.checked}`,
);
check(
  "left the counter and Back out of the first step",
  elementFor("question-back").hidden === true &&
    elementFor("question-submit").textContent === "Next",
  elementFor("question-submit").textContent,
);

// `Next` walks on, keeping every question's fields built, so stepping back
// finds what was answered still there.
optionRows[0].children[0].checked = false;
optionRows[1].children[0].checked = true;
// Text left under a picked option is not an answer: only the row asking for the
// user's own words lets it speak.
firstBlock.querySelector(".question-free").value = "temporary";
app.questionNext();
check(
  "stepped to the question after it",
  elementFor("question-step").textContent === "2 of 2 questions" &&
    elementFor("question-title").textContent === "Which extras?" &&
    blocks[0].hidden === true &&
    blocks[1].hidden === false,
  `${elementFor("question-step").textContent} / ${elementFor("question-title").textContent}`,
);
check(
  "left the header out for a question that has none",
  elementFor("question-header").hidden === true &&
    elementFor("question-header").textContent === "",
  elementFor("question-header").textContent,
);
check(
  "marked the first question as answered and offered to go back",
  dashes()[0].className.includes("done") &&
    dashes()[1].className.includes("current") &&
    elementFor("question-back").hidden === false,
  dashes().map((dash) => dash.className).join(","),
);
check(
  "named the last step Submit",
  elementFor("question-submit").textContent === "Submit",
  elementFor("question-submit").textContent,
);
const secondBlock = blocks[1];
check(
  "offered a multi-select question's options as checkboxes",
  secondBlock.querySelectorAll(".question-choice").every((input) => input.type === "checkbox"),
  secondBlock.outline(),
);
const firstCheckbox = secondBlock.querySelectorAll(".question-choice")[0];
let checkboxActivations = 0;
firstCheckbox.click = () => {
  checkboxActivations++;
  firstCheckbox.checked = !firstCheckbox.checked;
};
document.activeElement = secondBlock.querySelector(".question-free");
const checkboxPress = press({ target: firstCheckbox });
document.fire("mousedown", checkboxPress);
check(
  "kept the question editor focused while a checkbox was pressed",
  checkboxPress.refused === true,
  String(checkboxPress.refused),
);
document.fire("mouseup", checkboxPress);
document.fire("click", press({ target: firstCheckbox }));
firstCheckbox.click();
await nextTick();
check(
  "handled the checkbox's native activation once",
  checkboxActivations === 1 && firstCheckbox.checked === true,
  `${checkboxActivations} / ${firstCheckbox.checked}`,
);
firstCheckbox.checked = false;
check(
  "named a multi-select question's hint",
  elementFor("question-hint").textContent === "Select all that apply",
  elementFor("question-hint").textContent,
);
check(
  "kept the free-text field part of every question",
  dialog.querySelectorAll(".question-free").length === 2,
  dialog.outline(),
);

// Walking back finds the first question's own answer still painted.
app.showQuestionStep(0);
check(
  "brought back what the first question was answered with",
  optionRows[1].children[0].checked === true &&
    optionRows[0].children[0].checked === false &&
    firstBlock.querySelector(".question-free").value === "temporary",
  firstBlock.outline(),
);

// The last step's Submit sends the whole set at once, with the answer the first
// question kept while its step was away.
app.questionNext();
secondBlock.querySelectorAll(".question-choice")[1].checked = true;
secondBlock.querySelector(".question-free").value = "and a third";
app.questionNext();
const answered = calls.find(([name]) => name === "resolve_question");
check("answered the question over the bridge", Boolean(answered), JSON.stringify(calls));
check(
  "sent what was picked and typed against the question it belongs to",
  answered &&
    answered[1].id === 42 &&
    answered[1].answers[0].question === "Which database should the migration target?" &&
    JSON.stringify(answered[1].answers[0].values) === '["SQLite"]' &&
    JSON.stringify(answered[1].answers[1].values) === '["Fixtures","and a third"]',
  JSON.stringify(answered && answered[1]),
);
check("closed the dialog once it was answered", elementFor("question").hidden === true);

// The row asking for the user's own words answers in place of the option that
// was picked, so the label that only means "typing" is never sent as an answer.
calls.length = 0;
app.showQuestion({
  id: 50,
  questions: [
    { question: "Which one?", options: [{ label: "Alpha" }, { label: "Beta" }] },
  ],
});
const ownBlock = elementFor("question-body").children[0];
const ownRows = ownBlock.children.filter((row) => row.tagName === "LABEL");
ownRows[0].children[0].checked = false;
ownRows[2].children[0].checked = true;
ownBlock.querySelector(".question-free").value = "Gamma";
app.answerQuestion(false);
const own = calls.find(([name]) => name === "resolve_question");
check(
  "sent the typed answer instead of the picked option",
  own &&
    own[1].id === 50 &&
    JSON.stringify(own[1].answers[0].values) === '["Gamma"]',
  JSON.stringify(own && own[1]),
);

// A single question is a dialog of its own: no counter, no dashes, no Back.
calls.length = 0;
app.showQuestion({
  id: 51,
  questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
});
check(
  "left out the counter for a single question",
  elementFor("question-step-row").hidden === true && dashes().length === 0,
  `${elementFor("question-step-row").hidden} ${dashes().length}`,
);
check(
  "offered no Back and named the only step Submit",
  elementFor("question-back").hidden === true &&
    elementFor("question-submit").textContent === "Submit",
  elementFor("question-submit").textContent,
);

// Dismiss answers with nothing, which is how the model is told the question was
// dismissed instead of never asked.
calls.length = 0;
app.showQuestion({
  id: 43,
  questions: [{ question: "Proceed?", options: [{ label: "Yes" }, { label: "No" }] }],
});
await app.answerQuestion(true);
const dismissed = calls.find(([name]) => name === "resolve_question");
check(
  "dismissed with no answers at all",
  dismissed && dismissed[1].id === 43 && dismissed[1].answers.length === 0,
  JSON.stringify(dismissed && dismissed[1]),
);

// A request with no questions is nothing to paint, and a dialog the app never
// opened is not answered twice.
calls.length = 0;
app.state.pendingQuestion = null;
app.showQuestion({ id: 44, questions: [] });
await app.answerQuestion(false);
check(
  "ignored a question with nothing in it",
  elementFor("question").hidden === true && calls.length === 0,
  JSON.stringify(calls),
);

// Every step carries its own question's header, which is what the dialog it
// follows reads as the question being asked.
calls.length = 0;
app.showQuestion({
  id: 45,
  questions: [
    { question: "Proceed?", options: [{ label: "Yes" }] },
    { header: "Details", question: "Which ones?" },
  ],
});
check(
  "headed the first step with the first question, not the first header it finds",
  elementFor("question-title").textContent === "Proceed?" &&
    elementFor("question-header").hidden === true,
  `${elementFor("question-title").textContent} / ${elementFor("question-header").textContent}`,
);
app.questionNext();
check(
  "headed the second step with its own question and header",
  elementFor("question-title").textContent === "Which ones?" &&
    elementFor("question-header").textContent === "Details" &&
    elementFor("question-header").hidden === false,
  `${elementFor("question-header").textContent} / ${elementFor("question-title").textContent}`,
);
await app.answerQuestion(true);

// Answering an empty form is the same dismissal as pressing Dismiss, so the agent
// hears one thing rather than a set of blank answers.
calls.length = 0;
app.showQuestion({ id: 46, questions: [{ question: "Anything to add?" }] });
await app.answerQuestion(false);
const blank = calls.find(([name]) => name === "resolve_question");
check(
  "sent an empty form as a dismissal",
  blank && blank[1].id === 46 && blank[1].answers.length === 0,
  JSON.stringify(blank && blank[1]),
);

// A request that times out while the turn keeps running closes its own dialog,
// and leaves a dialog for another request alone.
calls.length = 0;
app.showQuestion({ id: 47, questions: [{ question: "Still there?" }] });
await emit("question-closed", { id: 48 });
check(
  "left a dialog open when another request closed",
  elementFor("question").hidden === false,
  String(elementFor("question").hidden),
);
await emit("question-closed", { id: 47 });
check(
  "hid the dialog when its request timed out",
  elementFor("question").hidden === true && app.state.pendingQuestion === null,
  JSON.stringify(app.state.pendingQuestion),
);
await app.answerQuestion(false);
check(
  "sent nothing for a request that timed out",
  !calls.some(([name]) => name === "resolve_question"),
  JSON.stringify(calls),
);

// A run that ends takes a question it left waiting with it, so the dialog does
// not offer an answer the finished turn can never read.
calls.length = 0;
app.showQuestion({ id: 49, questions: [{ question: "One more thing?" }] });
await emit("agent-end", { runId: 1 });
check(
  "hid the dialog when the run ended",
  elementFor("question").hidden === true && app.state.pendingQuestion === null,
  JSON.stringify(app.state.pendingQuestion),
);
await app.answerQuestion(false);
check(
  "sent nothing for a question a finished run left waiting",
  !calls.some(([name]) => name === "resolve_question"),
  JSON.stringify(calls),
);

// The body scrolls between the question's head and its actions, and WebKit draws
// that scrollbar over the right edge of what it scrolls: the option card beside
// it lost the border that says how far it reaches. Styling the scrollbar gives
// the track a lane of a known width, and the body's own right padding has to
// clear it, or the cards are back under it.
const questionSteps = sheet.slice(sheet.indexOf(".question-body {"), sheet.indexOf(".question {"));
const questionLane = /::-webkit-scrollbar \{ width: (\d+)px; \}/.exec(questionSteps);
const questionGutter = /padding-right: (\d+)px;/.exec(questionSteps);
check(
  "kept the question body's scrollbar off the option cards",
  questionLane !== null &&
    questionGutter !== null &&
    Number(questionGutter[1]) > Number(questionLane[1]) &&
    /\.question-body::-webkit-scrollbar-thumb \{[^}]*background-clip: padding-box;[^}]*\}/.test(
      sheet,
    ),
  `${questionGutter && questionGutter[1]}px inset beside a ${questionLane && questionLane[1]}px track`,
);

const toolShot = "data:image/png;base64,iVBORw0KGgo=";
const screenCard = app.startTool("notes__screenshot", '{}');
app.handleEvent({ type: "tool_execution_end", toolName: "notes__screenshot",
  result: "Captured screenshot", attachments: [{ name: "Edge", dataUrl: toolShot }] });
const screenButton = screenCard.block.querySelector(".att-open");
check("rendered a live MCP screenshot as a preview button", screenButton?.tagName === "BUTTON");
screenButton?.onclick();
check("opened the tool screenshot at full size", !app.el("image-modal").hidden);
app.closeOverlays();
const replayScreen = document.createElement("div");
app.renderStoredTranscript(replayScreen, [
  { role: "assistant", thinking: "Capture the app before deciding.",
    toolCalls: [{ id: "shot", name: "notes__screenshot", arguments: "{}" }] },
  { role: "tool", toolCallId: "shot", content: "Captured screenshot",
    attachments: [{ name: "Edge", dataUrl: toolShot }] },
]);
check("kept provider reasoning out of reopened transcripts as in live turns",
  replayScreen.querySelector(".thinking") === null);
check("restored MCP screenshot previews from session history", Boolean(replayScreen.querySelector(".att-open")));
const pointerPreview = document.createElement("div");
app.renderStoredTranscript(pointerPreview, [
  { role: "assistant", toolCalls: [{ id: "pointer", name: "computer_use", arguments: '{"action":"screenshot","pid":7}' }] },
  { role: "tool", toolCallId: "pointer", content: "Window 42, 600 × 400, origin top left, pointer at (150, 200)",
    attachments: [{ name: "Window", dataUrl: toolShot }] },
]);
const marker = pointerPreview.querySelector(".computer-pointer");
check("placed the turn's virtual pointer on its window preview",
  marker?.style.left === "25%" && marker?.style.top === "50%" && !screenButton.querySelector(".computer-pointer"));
const drawName = "drawio__open_drawio_xml";
const drawArgs = JSON.stringify({ content: "<mxGraphModel/>" });
const drawResult = "Draw.io Editor URL:\nhttps://app.diagrams.net/?grid=0#Rtest";
const drawTool = app.startTool(drawName, drawArgs);
app.handleEvent({ type: "tool_execution_end", toolName: drawName, result: drawResult });
check("offered draw.io outside collapsed activity without loading a remote viewer",
  drawTool.activity.block.querySelector(".drawio-card") === drawTool.preview &&
  !drawTool.activity.body.querySelector(".drawio-card") && !drawTool.preview.querySelector("iframe"));
const drawHistory = document.createElement("div");
app.renderStoredTranscript(drawHistory, [
  { role: "assistant", toolCalls: [{ id: "draw", name: drawName, arguments: drawArgs }] },
  { role: "tool", toolCallId: "draw", content: drawResult },
]);
check("restored draw.io actions on replay", Boolean(drawHistory.querySelector(".drawio-card")));
const semanticDraw = app.startTool("drawio__create_semantic_diagram", "{}");
app.finishTool(semanticDraw, '{"xml":"<mxGraphModel/>"}\nLayout complete.');
check("offered a draw.io preview from a server-generated diagram", Boolean(semanticDraw.preview));
const failedDraw = app.startTool(drawName, drawArgs);
app.finishTool(failedDraw, "failed", { isError: true });
check("skipped failed diagrams and unrelated tools", !failedDraw.preview &&
  !globalThis.OxideDrawio.card("other__create_diagram", { xml: "x" }, "done"));
const replayActivity = document.createElement("div");
app.renderStoredTranscript(replayActivity, [
  { role: "assistant", content: "", toolCalls: [
    { id: "read-one", name: "read", arguments: '{"path":"src/one.rs"}' },
    { id: "read-two", name: "read", arguments: '{"path":"src/two.rs"}' },
  ] },
  { role: "tool", toolCallId: "read-one", content: "one" },
  { role: "tool", toolCallId: "read-two", content: "two" },
  { role: "assistant", content: "The first files point to a third.", toolCalls: [] },
  { role: "assistant", content: "", toolCalls: [
    { id: "read-three", name: "read", arguments: '{"path":"src/three.rs"}' },
  ] },
  { role: "tool", toolCallId: "read-three", content: "three" },
]);
const replayActivities = replayActivity.querySelectorAll(".tool-activity");
check(
  "grouped adjacent stored calls and kept commentary-separated steps apart",
  replayActivities.length === 2 &&
    String(replayActivities[0].className).includes("multi") &&
    replayActivities[0].querySelector(".ta-label").textContent === "Read 2" &&
    replayActivities[0].querySelector(".ta-summary").hidden === true &&
    replayActivities[0].querySelector(".tabody").hidden === true &&
    String(replayActivities[1].className).includes("single") &&
    replayActivities[1].querySelector(".ta-label").textContent === "Reading three.rs" &&
    replayActivities[1].querySelector(".ta-summary").textContent === "src/three.rs",
  String(replayActivities.length),
);
const replayBatch = document.createElement("div");
const storedCalls = Array.from({ length: 100 }, (_, id) => ({ id: String(id), name: "read", arguments: "{}" }));
app.renderStoredTranscript(replayBatch, [
  { role: "assistant", toolCalls: storedCalls },
  ...storedCalls.map(({ id }) => ({ role: "tool", toolCallId: id, content: id === "33" ? "error: failed" : "ok" })),
]);
check("summarized a hundred stored calls once and kept the failure visible",
  replayBatch.querySelector(".tahead").expansionWrites === 1 &&
  replayBatch.querySelector(".ta-label").textContent === "Read 100" &&
  replayBatch.querySelector(".ta-state").textContent === "1 failed");
const replayProgress = document.createElement("div");
app.renderStoredTranscript(replayProgress, [
  { role: "assistant", content: "Checking the implementation.", toolCalls: [{ id: "a", name: "grep", arguments: '{"pattern":"firstLine"}' }] },
  { role: "tool", toolCallId: "a", content: "file" },
  { role: "assistant", content: "Checking the fix.", toolCalls: [{ id: "b", name: "bash", arguments: '{"command":"~/.volta/bin/pnpm test 2>&1 | tail -30"}' }] },
  { role: "tool", toolCallId: "b", content: "error: no match" },
  { role: "assistant", content: "Final answer." },
]);
const steps = replayProgress.querySelectorAll(".tool-activity");
check("kept each update next to its plain-language step and the answer separate",
  replayProgress.children.length === 5 && replayProgress.children[1] === steps[0] && replayProgress.children[3] === steps[1] &&
  steps[0].querySelector(".ta-label").textContent === "Searching the project" &&
  steps[1].querySelector(".ta-label").textContent === "Running tests" &&
  steps[1].querySelector(".ta-state").textContent === "Failed" &&
  steps[1].querySelector(".tabody").hidden && steps[1].querySelector(".tabody").outline().includes("no match") &&
  replayProgress.children[4].classList.contains("final_answer"), replayProgress.outline());

const unsafeCard = app.startTool("notes__screenshot", '{}');
app.finishTool(unsafeCard, "image", { attachments: [{ dataUrl: "https://example.com/track.png" }] });
check("refused remote tool images in previews", !unsafeCard.block.querySelector(".att-open"));

// ---------- a run of tool calls ----------

// Group consecutive calls beside one expandable activity row.
console.log("a run of tool calls");
app.state.currentActivity = null;
elementFor("transcript").replaceChildren();
const discovery = app.startTool("tool_search", '{"query":"docs"}');
const remote = app.startTool("gateway__docs-v2_getContentFormatGuide", "{}");
app.startTool("metrics__execute_nrql_query", "{}");
check("summarized grouped searches and MCP calls without wire identifiers",
  discovery.activity === remote.activity &&
    discovery.activity.tools.length === 3 &&
    discovery.activity.label.textContent === "Searched tools 1 · MCP calls 2" &&
    discovery.activity.summary.hidden === true &&
    !discovery.activity.head.title.includes("gateway__") &&
    !discovery.activity.head.title.includes("metrics__") &&
    remote.block.querySelector(".tname").children[1].textContent === "Docs v2 get Content Format Guide" &&
    remote.block.querySelector(".tname").children[1].title === "gateway__docs-v2_getContentFormatGuide");
app.state.currentActivity = null;
elementFor("transcript").replaceChildren();
const activityRead = app.startTool("read", JSON.stringify({ path: "src/one.rs" }));
const activitySearch = app.startTool("grep", JSON.stringify({ pattern: "needle", path: "src" }));
const activity = activityRead.activity;
check(
  "grouped two adjacent calls into one activity row",
  activity === activitySearch.activity &&
    activity.tools.length === 2 &&
    activityRead.block.parentNode === activity.body &&
    activitySearch.block.parentNode === activity.body,
);
check(
  "showed the group as ordered action counts without leaking a command or query",
  activity.head.hidden === false &&
    activity.body.hidden === true &&
    activity.label.textContent === "Read 1 · Searched 1" &&
    activity.summary.hidden === true &&
    activity.head.getAttribute("aria-label").includes("Running") &&
    activity.head.getAttribute("aria-label").includes("2 tool calls") &&
    activity.head.getAttribute("role") === "button" &&
    activity.head.getAttribute("aria-expanded") === "false",
  `${activity.label.textContent} / ${activity.status.textContent}`,
);
check(
  "kept a running call's output box hidden until it has output",
  activitySearch.pre.hidden === true,
);
app.finishTool(activityRead, "one", { elapsed: 4 });
app.finishTool(activitySearch, "two", { elapsed: 7 });
check(
  "settled the group without changing its action counts",
  activity.head.hidden === false &&
    activity.body.hidden === true &&
    activity.head.classList.contains("running") === false &&
    activity.label.textContent === "Read 1 · Searched 1",
);
app.state.currentActivity = null;
const activityFailure = app.startTool("edit", JSON.stringify({ path: "src/two.rs" }));
app.finishTool(activityFailure, "oldText matched twice", { isError: true });
check(
  "marked a failed call with DSH's explicit failure state",
  activityFailure.activity.status.textContent === "Failed" &&
    String(activityFailure.activity.block.className).includes("failed") &&
    activityFailure.activity.head.classList.contains("error"),
  activityFailure.activity.head.getAttribute("aria-label"),
);
app.state.currentActivity = null;
const stoppedCall = app.startTool("bash", JSON.stringify({ command: "sleep 30" }));
app.finishTool(stoppedCall, "cancelled by the user", { isError: true });
check(
  "showed a cancelled call as Stopped rather than an execution failure",
  stoppedCall.stopped === true &&
    stoppedCall.activity.status.textContent === "Stopped" &&
    String(stoppedCall.activity.block.className).includes("stopped") &&
    stoppedCall.activity.head.classList.contains("stopped") &&
    !stoppedCall.activity.head.classList.contains("error"),
  stoppedCall.activity.head.getAttribute("aria-label"),
);
app.state.currentActivity = null;
const activityRecovery = app.startTool("read", JSON.stringify({ path: "src/two.rs" }));
app.finishTool(activityRecovery, "corrected", { elapsed: 3 });
check(
  "kept a failed call visible without contaminating the next call",
  String(activityFailure.activity.block.className).includes("failed") &&
    activityRecovery.activity.label.textContent === "Reading two.rs" &&
    !String(activityRecovery.activity.block.className).includes("failed") &&
    activityRecovery.activity.status.textContent === "",
  `${activityFailure.activity.head.getAttribute("aria-label")} / ${activityRecovery.activity.head.getAttribute("aria-label")}`,
);
activity.head.onclick();
check(
  "opened the grouped calls in place",
  activity.expanded === true &&
    activity.body.hidden === false &&
    activity.head.getAttribute("aria-expanded") === "true" &&
    activity.body.contains(activityRead.block) &&
    activity.body.contains(activitySearch.block) &&
    activitySearch.pre.hidden === false,
);
activity.head.onkeydown?.({ key: " ", preventDefault() {} });
check(
  "closed the grouped calls from the keyboard",
  activity.expanded === false && activity.body.hidden === true,
);
app.handleEvent({
  type: "message_update",
  assistantMessageEvent: { type: "text_delta", delta: "The search found the next file." },
});
const afterCommentary = app.startTool("read", JSON.stringify({ path: "src/three.rs" }));
check(
  "started a new activity after progress commentary",
  app.state.currentActivity !== activity &&
    afterCommentary.activity !== activity &&
    !afterCommentary.activity.head.hidden && afterCommentary.activity.body.hidden &&
    afterCommentary.activity.label.textContent === "Reading three.rs",
);
activity.head.onclick();
afterCommentary.activity.head.onkeydown({ key: "Enter", preventDefault() {} });
check("opened a single tool with the keyboard", !afterCommentary.activity.body.hidden);
app.finishTool(afterCommentary, "three");
app.state.currentActivity = null;

// ---------- an edited file's own card ----------

// A call that changed a file reads as one line — the path, and how many lines
// moved — because the turn's changes are listed together by the card above; the
// diff it kept is there for the reader who clicks the card.
console.log("an edit tool's card");
app.state.session = "changes-chat";
repositoryChanges = {
  project: app.runFolder(),
  files: [{ path: "src/main.rs", added: 7, removed: 3 }],
  added: 7,
  removed: 3,
};
app.setBusy();
await nextTick();
const editCard = app.startTool(
  "edit",
  JSON.stringify({ path: "src/main.rs", edits: [{ oldText: "a", newText: "b" }] }),
);
app.finishTool(editCard, "Successfully replaced 1 block(s) in src/main.rs.", {
  diff: { path: "src/main.rs", text: "-  1      a\n+      1  b" },
  elapsed: 12,
});
await app.readProjectChanges(app.runFolder());
check(
  "counted the lines the call moved beside its state",
  editCard.tstate.textContent.includes("+1 −1"),
  editCard.tstate.textContent,
);
check(
  "kept the card to a single line",
  editCard.pre.hidden === true && editCard.hint.hidden === true,
  `body hidden: ${editCard.pre.hidden}, hint hidden: ${editCard.hint.hidden}`,
);
check(
  "held the diff back until it is asked for",
  Boolean(editCard.diffEl) && editCard.diffEl.hidden === true,
  String(editCard.diffEl && editCard.diffEl.hidden),
);
check(
  "painted the diff under the file it changed",
  editCard.diffEl.innerHTML.includes("src/main.rs") &&
    editCard.diffEl.innerHTML.includes("dline add"),
  editCard.diffEl.innerHTML,
);
check(
  "used repository totals rather than the tool diff above the running composer",
  elementFor("live-changes").hidden === false &&
    elementFor("live-changes").innerHTML.includes("1 file changed") &&
    elementFor("live-changes").innerHTML.includes("+7") &&
    elementFor("live-changes").innerHTML.includes("−3") &&
    elementFor("details-stats").innerHTML === elementFor("live-changes").innerHTML.slice(elementFor("live-changes").innerHTML.indexOf("</span>") + 7),
  `hidden=${elementFor("live-changes").hidden}; folder=${app.runFolder()}; ` +
    `live=${elementFor("live-changes").innerHTML}; details=${elementFor("details-stats").innerHTML}`,
);
check(
  "centered the live file summary over the composer",
  /\.live-changes \{[^}]*display: flex;[^}]*width: max-content;[^}]*margin: 0 auto 8px;/.test(sheet),
  sheet.slice(sheet.indexOf(".live-changes {"), sheet.indexOf(".live-changes {") + 220),
);
app.toggleTool(editCard);
check(
  "showed the call's own diff when the card is expanded",
  editCard.diffEl.hidden === false &&
    editCard.pre.hidden === false &&
    editCard.pre.textContent.includes("Successfully replaced 1 block(s)"),
  `diff hidden: ${editCard.diffEl.hidden}, body hidden: ${editCard.pre.hidden}`,
);
app.toggleTool(editCard);
check(
  "folded it away again",
  editCard.diffEl.hidden === true && editCard.pre.hidden === true,
  `diff hidden: ${editCard.diffEl.hidden}, body hidden: ${editCard.pre.hidden}`,
);
// Its diff is what it folds, so it is a fold even though no lines were held
// back: the two handles are buttons a keyboard can reach.
check(
  "made the diff card a fold a keyboard can work",
  editCard.head.tabIndex === 0 && editCard.hint.tabIndex === 0,
  `head tabIndex: ${editCard.head.tabIndex}, hint tabIndex: ${editCard.hint.tabIndex}`,
);
const secondEditCard = app.startTool("edit", JSON.stringify({ path: "src/other.rs" }));
app.finishTool(secondEditCard, "Updated src/other.rs.", {
  diff: { path: "src/other.rs", text: "+      1  other" },
});
const latestEditCard = app.startTool("edit", JSON.stringify({ path: "src/main.rs" }));
app.finishTool(latestEditCard, "Updated src/main.rs again.", {
  diff: { path: "src/main.rs", text: "+      2  latest" },
});
elementFor("live-changes").click();
await nextTick();
check(
  "opened the same repository review from the composer summary",
  !elementFor("review-modal").hidden && elementFor("review-scope").value === "repository" &&
    elementFor("review-total").innerHTML.includes("+7"),
);
app.closeReview();
app.setIdle();
check(
  "kept the change summary when the turn ended",
  elementFor("live-changes").hidden === false,
  String(elementFor("live-changes").hidden),
);
// A card for a call that changed no file is not the one-line form: it keeps the
// preview of what it printed, so the treatment above is only for a diff.
const warningCard = app.startTool("bash", JSON.stringify({ command: "python submit.py" }));
const warningOutput = "POST http://service/v1/copy\nCreated: 6\nFailed: 0\n[stderr]\nRequestsDependencyWarning: unsupported dependency\n  warnings.warn(\n[exit: 0]";
app.finishTool(warningCard, warningOutput);
check("preferred command results over dependency warnings in a successful shell preview",
  warningCard.pre.textContent === "Created: 6\nFailed: 0\n[exit: 0]" && !warningCard.hint.hidden,
  warningCard.pre.textContent);
warningCard.hint.onclick?.();
check("kept all stderr diagnostics when the shell card expanded", warningCard.pre.textContent === warningOutput, warningCard.pre.textContent);
const proseCard = app.startTool("bash", JSON.stringify({ command: "legacy summary" }));
const proseOutput = "Result: complete\nFiles: 5\nTests: passed\n════════════════\n\n[exit: 0]";
app.finishTool(proseCard, proseOutput);
check("kept useful shell results above a decorative footer", proseCard.pre.textContent === "Files: 5\nTests: passed\n[exit: 0]", proseCard.pre.textContent);
proseCard.hint.onclick?.();
check("preserved the full shell output when expanded", proseCard.pre.textContent === proseOutput, proseCard.pre.textContent);
const pullCard = app.startTool("bash", JSON.stringify({ command: "gh pr create --fill" }));
app.finishTool(pullCard, "https://github.com/jaysonwu991/oxide/pull/352\n[exit: 0]");
check(
  "kept the request a forge command raised as a direct link",
  pullCard.pull.hidden === false &&
    pullCard.pull.getAttribute("href") === "https://github.com/jaysonwu991/oxide/pull/352" &&
    pullCard.pull.innerHTML.includes("Pull request #352") &&
    pullCard.pull.innerHTML.includes(app.ICONS.pull),
  pullCard.pull.outline(),
);
calls.length = 0;
pullCard.pull.onclick(press({ target: pullCard.pull }));
await nextTick();
check(
  "opened the raised request from its result",
  projectCalls("open_url").length === 1 &&
    projectCalls("open_url")[0][1]?.url === "https://github.com/jaysonwu991/oxide/pull/352",
  JSON.stringify(calls),
);
const plainCard = app.startTool("bash", JSON.stringify({ command: "cargo test" }));
app.finishTool(plainCard, "ok\nline two\nline three\nline four\n", { elapsed: 30 });
check(
  "left a call that changed nothing reading as before",
  plainCard.pre.hidden === false &&
    !plainCard.diffEl &&
    plainCard.hint.hidden === false &&
    plainCard.tstate.textContent === "" &&
    plainCard.tstate.getAttribute("aria-label") === "Completed" &&
    plainCard.head.children[1].children[1].textContent === "Command",
  `body hidden: ${plainCard.pre.hidden}, diff: ${Boolean(plainCard.diffEl)}, hint hidden: ${
    plainCard.hint.hidden
  }, state: ${plainCard.tstate.textContent}`,
);
// Every tool row wears the mark its call deserves rather than a generic one:
// a shell command is a terminal, an MCP call a plug, and the rest a wrench.
check(
  "marked a command call with the terminal glyph",
  String(plainCard.head.children[1].children[0].innerHTML) === app.ICONS.terminal,
  String(plainCard.head.children[1].children[0].innerHTML),
);
copiedTexts.length = 0;
await plainCard.actions.children[0].onclick({ stopPropagation() {} });
await plainCard.actions.children[1].onclick({ stopPropagation() {} });
check(
  "copied the command exactly and the result from the tool row",
  copiedTexts[0] === "cargo test" &&
    copiedTexts[1] === "ok\nline two\nline three\nline four\n" &&
    !plainCard.actions.children[1].hidden &&
    plainCard.actions.children[0].title === "Copied",
  JSON.stringify(copiedTexts),
);
for (const [name, mark] of [
  ["bash", "terminal"],
  ["read", "file"],
  ["write", "compose"],
  ["edit", "compose"],
  ["find", "search"],
  ["grep", "search"],
  ["ls", "folder"],
  ["web_search", "globe"],
  ["web_fetch", "globe"],
  ["webfetch", "globe"],
  ["tool_search", "search"],
  ["mock__echo", "plug"],
  ["read_mcp_resource", "plug"],
  ["task", "tool"],
]) {
  check(
    `marked a ${name} call with the ${mark} glyph`,
    app.toolDisplayIcon(name) === app.ICONS[mark],
    app.toolDisplayIcon(name),
  );
}
check(
  "kept the shell result at the tail with the rest behind the hint",
  plainCard.pre.textContent === "line two\nline three\nline four" &&
    plainCard.hint.textContent === "Show 1 earlier lines",
  JSON.stringify([plainCard.pre.textContent, plainCard.hint.textContent]),
);
// The hint reads "click to expand", so that click is the one a reader makes:
// it has to be the card's other handle on the output, not a label that ignores
// the pointer over it.
plainCard.hint.onclick?.();
check(
  "expanded the output from the hint that offers it",
  plainCard.pre.hidden === false &&
    plainCard.hint.hidden === true &&
    plainCard.pre.textContent.includes("line four") &&
    String(plainCard.block.className).includes("expanded"),
  `body: ${JSON.stringify(plainCard.pre.textContent)}, hint hidden: ${plainCard.hint.hidden}`,
);
plainCard.hint.onclick?.();
check(
  "folded it away again from the same hint",
  plainCard.hint.hidden === false &&
    !plainCard.pre.textContent.includes("ok") &&
    !String(plainCard.block.className).includes("expanded"),
  `hint hidden: ${plainCard.hint.hidden}, body: ${JSON.stringify(plainCard.pre.textContent)}`,
);
// What folds wears the caret and the pointer; a card showing everything it has
// is text, so its header does not offer a fold that does nothing. The sheet
// draws the caret for `.foldable` alone — the rule the panel's own card
// follows — and reserves its width either way, so a card's name does not jump
// when it finishes and the caret appears.
// "Click to expand" is one way in, not the only one: the card is a fold, so
// both of its handles take Enter and Space, and a key the card does not own is
// left to whatever else is listening.
plainCard.hint.onkeydown?.({ key: "Enter", preventDefault() {} });
check(
  "expanded the output with Enter on the hint",
  plainCard.pre.textContent.includes("line four") &&
    plainCard.hint.tabIndex === 0 &&
    String(plainCard.block.className).includes("expanded"),
  `body: ${JSON.stringify(plainCard.pre.textContent)}, tabIndex: ${plainCard.hint.tabIndex}`,
);
plainCard.head.onkeydown?.({ key: " ", preventDefault() {} });
check(
  "folded it away again with Space on the head row",
  plainCard.hint.hidden === false &&
    !String(plainCard.block.className).includes("expanded"),
  `hint hidden: ${plainCard.hint.hidden}`,
);
let cardPrevented = false;
plainCard.head.onkeydown?.({ key: "a", preventDefault: () => (cardPrevented = true) });
check(
  "left a key the card does not own alone",
  !cardPrevented && plainCard.hint.hidden === false,
  `prevented: ${cardPrevented}, hint hidden: ${plainCard.hint.hidden}`,
);
const shortCard = app.startTool("bash", JSON.stringify({ command: "true" }));
app.finishTool(shortCard, "one line\n", { elapsed: 4 });
check(
  "left a card with nothing behind it as text, not a button",
  shortCard.hint.tabIndex === -1 && shortCard.head.tabIndex === -1,
  `hint tabIndex: ${shortCard.hint.tabIndex}, head tabIndex: ${shortCard.head.tabIndex}`,
);
// A run may probe several related names in one batch. Empty searches still
// matter to the investigation, but repeating a path-only header followed by a
// separate "No matches found" line made every distinct probe look identical
// and doubled the height of the log. Keep each probe as one meaningful line.
const emptySearch = app.startTool(
  "grep",
  JSON.stringify({
    path: "/home/dev/Projects/falcon",
    pattern: "generateUrl|ums-generation",
    ignoreCase: true,
  }),
);
app.finishTool(emptySearch, "No matches found", { elapsed: 569 });
check(
  "named an empty search by its pattern rather than its shared path",
  emptySearch.head.children[2].textContent.startsWith('"generateUrl|ums-generation"') &&
    emptySearch.head.title.includes("/home/dev/Projects/falcon"),
  `${emptySearch.head.children[2].textContent} / ${emptySearch.head.title}`,
);
check(
  "kept an empty search to one compact transcript line",
  emptySearch.pre.hidden === true &&
    emptySearch.hint.hidden === true &&
    emptySearch.tstate.textContent === "0 matches · 569ms" &&
    String(emptySearch.block.className).includes("quiet") &&
    /\.tool\.quiet \{ padding-top: 2px; padding-bottom: 2px; \}/.test(sheet),
  `body hidden: ${emptySearch.pre.hidden}, state: ${emptySearch.tstate.textContent}, class: ${emptySearch.block.className}`,
);
check(
  "named and marked a search the way Codex does",
  emptySearch.head.children[1].children[1].textContent === "Search" &&
    emptySearch.head.children[1].children[0].innerHTML === app.ICONS.search,
  emptySearch.head.children[1].innerHTML,
);
emptySearch.head.onclick();
emptySearch.head.onkeydown?.({ key: "Enter", preventDefault() {} });
check(
  "left a quiet search inert when its header was pressed",
  emptySearch.expanded === false &&
    emptySearch.pre.hidden === true &&
    emptySearch.head.tabIndex === -1 &&
    emptySearch.head.getAttribute("role") === null &&
    !String(emptySearch.block.className).includes("foldable"),
  `expanded: ${emptySearch.expanded}, body hidden: ${emptySearch.pre.hidden}, class: ${emptySearch.block.className}`,
);
check(
  "offered the caret and the pointer only on a card that folds",
  String(editCard.block.className).includes("foldable") &&
    String(plainCard.block.className).includes("foldable") &&
    !String(shortCard.block.className).includes("foldable") &&
    editCard.head.children[0].innerHTML === app.ICONS.caret &&
    /\.tool \.tool-caret \{[^}]*visibility: hidden;/.test(sheet) &&
    /\.tool\.foldable \.tool-caret \{ visibility: visible; \}/.test(sheet) &&
    /\.tool\.foldable \.thead \{ cursor: pointer; \}/.test(sheet) &&
    /\.tool\.expanded \.tool-caret \{ transform: rotate\(0deg\); \}/.test(sheet) &&
    !/\.tool \.thead \{[^}]*cursor: pointer/.test(sheet) &&
    !/\.tool .thead::before/.test(sheet),
  `${editCard.block.className} / ${plainCard.block.className} / ${shortCard.block.className} / ${editCard.head.children[0].innerHTML}`,
);
// A finished call is a line of the transcript rather than a box around it, so a
// long run reads as a log of what happened: the surface is kept for the card
// still being written and the one that failed, each with its state on the left
// edge, and a card's output sits below the reply's own text rather than
// competing with it.
const errorCard = app.startTool("bash", JSON.stringify({ command: "false" }));
app.finishTool(errorCard, "boom\n", { isError: true });
const editFailure = app.startTool("edit", JSON.stringify({ path: "SKILL.md" }));
const fullFailure = `No changes were written to ${"long/path/".repeat(20)}SKILL.md.\n\nedits[5].oldText did not match anything.\n\nRead the current file and resend the entire batch.`;
app.finishTool(editFailure, fullFailure, { isError: true });
check(
  "kept the complete failed-edit diagnostic accessible despite wrapped paths",
  editFailure.pre.textContent === fullFailure && !editFailure.pre.hidden && editFailure.hint.hidden &&
    /\.tool\.error pre \{ max-height: 460px; overflow: auto; \}/.test(sheet),
  editFailure.pre.textContent,
);
const shellFailure = app.startTool("bash", JSON.stringify({ command: "gh api x && gh pr view 1 --comments --json body" }));
const shellOutput = `${Array.from({ length: 12 }, (_, i) => `out-${i}`).join("\n")}\n[stderr]\nspecify only one of --comments or --json\n\nUsage: gh pr view\n[exit: 1]`;
app.finishTool(shellFailure, shellOutput, { isError: true });
check(
  "folded a failed command to its diagnostic and exit line, the rest one click away",
  shellFailure.pre.textContent === "specify only one of --comments or --json\nUsage: gh pr view\n[exit: 1]" &&
    !shellFailure.hint.hidden &&
    String(shellFailure.block.className).includes("foldable") &&
    String(shellFailure.block.className).includes("error"),
  `${shellFailure.pre.textContent} / ${shellFailure.block.className}`,
);
shellFailure.head.onclick();
check(
  "expanded a failed command to its full output",
  shellFailure.pre.textContent === shellOutput,
  shellFailure.pre.textContent,
);
const runningCard = app.startTool("bash", JSON.stringify({ command: "sleep 1" }));
check(
  "kept a surface for the card being written and the one that failed",
  /\.tool \{[^}]*background: none;[^}]*border: none;/.test(sheet) &&
    /\.tool\.running, \.tool\.error \{ padding: 9px 12px; background: var\(--tool-bg\); \}/.test(sheet) &&
    /\.tool\.running \{ box-shadow: inset 2px 0 0 var\(--accent\); \}/.test(sheet) &&
    /\.tool\.error \{ box-shadow: inset 2px 0 0 var\(--error\); \}/.test(sheet) &&
    /\.tool pre \{\s*color: var\(--dim\);/.test(sheet) &&
    String(errorCard.block.className).includes("error") &&
    String(runningCard.block.className).includes("running") &&
    !/running|error/.test(String(editCard.block.className)),
  `${errorCard.block.className} / ${runningCard.block.className} / ${editCard.block.className}`,
);
// Everything in the conversation sits in one measured column — the reply, a card
// a call or a turn left, the thinking block, the composer's box and its status
// line — so the window's edges line up rather than each row picking its own.
const columnCarriers = [".msg {", ".tool {", ".changes {", ".thinking {", ".composer {", ".popover {"];
const columnWidth = (selector) => {
  const at = sheet.indexOf(selector);
  if (at < 0) return "";
  return (sheet.slice(at, sheet.indexOf("}", at)).match(/max-width: (\d+)px/) || [])[1] || "";
};
const columnWidths = columnCarriers.map(columnWidth);
check(
  "kept the conversation and the composer in one column",
  columnWidths.every((width) => width === "780"),
  columnCarriers.map((selector, index) => `${selector} ${columnWidths[index]}`).join(" · "),
);
check(
  "made a user message hug its content and end on that same column",
  /\.msg\.user \{[^}]*width: fit-content;[^}]*max-width: min\(78%, 780px\);[^}]*margin-left: auto;[^}]*margin-right: max\(0px, calc\(\(100% - 780px\) \/ 2\)\);/.test(sheet),
);

// ---------- a finished turn's changes ----------

console.log("turn changes");
app.state.project = "/home/dev/Projects/oxide";
const transcriptCards = () =>
  elementFor("transcript").children.filter((node) => String(node.className).includes("changes"));
const file = (path, status, added, removed, diff = null, binary = false) => ({
  path,
  status,
  added,
  removed,
  binary,
  diff: diff || `${status === "added" ? "+" : "-"}     1  ${path}`,
});

// The card a run leaves when it ends: the files the turn's snapshot lists, with
// the totals its header shows. A file a shell command wrote rides along because
// the listing is the work tree's diff rather than the tools' arguments.
await emit("agent-end", {
  runId: 1,
  project: app.state.project,
  baseline: "9f1c0d2",
  after: "5e0aa91",
  changes: {
    added: 12,
    removed: 3,
    files: [
      file("src/agent.rs", "modified", 8, 2, "-  1  1  old\n+     1  new"),
      file("src/tools.rs", "modified", 3, 1, "-  4  4  gone\n+     4  here"),
      file("assets/logo.png", "modified", 0, 0, null, true),
      file("notes.md", "added", 1, 0),
      file("docs/guide.md", "modified", 0, 0),
      file("design.md", "modified", 2, 2),
    ],
  },
});
const cards = transcriptCards();
check("left a card for the files the turn changed", cards.length === 1, String(cards.length));
const card = cards[0];
const head = card.children[0];
const list = card.children[1];
check(
  "led with a file tile, and offered Undo before Review",
  String(head.children[0].className) === "changes-icon" &&
    head.children[0].innerHTML === app.ICONS.changes &&
    head.querySelector(".changes-actions").children[0].innerHTML.startsWith(app.ICONS.undo) &&
    head.querySelector(".changes-actions").children[0].textContent === "Undo" &&
    head.querySelector(".changes-actions").children[1].textContent === "View changes",
  `${head.children[0].className} / ${head.querySelector(".changes-actions").children.map((b) => b.textContent).join(", ")}`,
);
check("kept the header as a summary rather than a collapse control", !head.onclick && !head.querySelector(".changes-caret"));
check("stacked the title and totals together", head.querySelector(".changes-summary").children.length === 2 &&
  /\.changes-summary \{[^}]*flex-direction: column/.test(sheet));
// The transcript is a flex column and the card hides its own overflow, which
// together let a flex item shrink below the rows it holds: without its own
// height the card collapses to nothing in a long conversation, leaving no card
// on screen while the node is still in the transcript.
check(
  "kept the card's own height so a busy transcript cannot squeeze it away",
  /\.changes \{[^}]*flex: none;[^}]*\}/.test(sheet),
  `${sheet.indexOf(".changes {")}`,
);
check(
  "named the card after what it lists",
  head.querySelector(".changes-title").textContent === "Edited 6 files",
  head.querySelector(".changes-title").textContent,
);
check(
  "counted the turn's additions and deletions",
  head.querySelector(".changes-total").innerHTML.includes("+12") && head.querySelector(".changes-total").innerHTML.includes("−3"),
  head.querySelector(".changes-total").innerHTML,
);
check("listed one row per changed file", list.children.length === 6, String(list.children.length));
check(
  "folded the rows past what the card shows behind their count",
  card.children[2].hidden === false && card.children[2].children[0].textContent === "Show 3 more files",
  card.children[2].children[0].textContent,
);
const extensionChangesSource = readFileSync(
  new URL("../../editors/vscode/src/core/changes.ts", import.meta.url),
  "utf8",
);
const extensionTranscriptSource = readFileSync(
  new URL("../../editors/vscode/media/main.js", import.meta.url),
  "utf8",
);
check(
  "kept the VS Code card on the same three-file fold and wording",
  /export const CHANGES_VISIBLE = 3;/.test(extensionChangesSource) &&
    /Show \$\{hidden\} more file/.test(extensionChangesSource) &&
    /changes\.moreFile/.test(extensionTranscriptSource) &&
    /t\("topbar\.viewChanges", "View changes"\)/.test(extensionTranscriptSource),
);
const changedRow = list.children[0];
check(
  "showed the path and counts without status badges or fold carets",
  !changedRow.innerHTML.includes("change-status") &&
    !changedRow.innerHTML.includes("change-chev") &&
    changedRow.innerHTML.includes('class="change-directory">src/') &&
    changedRow.innerHTML.includes('class="change-filename">agent.rs') &&
    changedRow.innerHTML.includes("+8") && changedRow.innerHTML.includes("−2"),
  changedRow.innerHTML,
);
check(
  "said a binary file has no lines to count",
  list.children[2].innerHTML.includes("binary"),
  list.children[2].innerHTML,
);

// A compact row opens that file in Changes, keeping the transcript card compact.
list.children[1].onclick();
await nextTick();
check("opened the selected file in Changes", !elementFor("review-modal").hidden &&
  elementFor("review-files").children.some((row) => row.classList.contains("active") && row.innerHTML.includes("src/tools.rs")) &&
  !changedRow.diffPanel && list.children.length === 6);
app.closeReview();
calls.length = 0;

// The review is the card's own listing beside whichever file is selected, whose
// two sides — what the run found, out of the project's shadow snapshot, and what
// is on disk now — the app hands over one file at a time.
const reviewTick = () => new Promise((resolve) => setTimeout(resolve, 0));
const reviewFileRows = () => elementFor("review-files").children.filter((row) => row.classList.contains("change-row"));
const reviewParts = () => {
  const children = elementFor("review-files").children;
  const index = children.findIndex((row) => row.classList.contains("active"));
  return [children[index], children[index + 1]?.children[0]];
};
const reviewRows = () => reviewParts()[1]?.children || [];
const splitCells = (row) => row.children.map((cell) => cell.textContent);
head.querySelector(".changes-actions").children[1].onclick({ stopPropagation() {} });
check("opened the review", elementFor("review-modal").hidden === false);
check(
  "headed it with the card's own title and totals",
  elementFor("review-title").textContent === "Changes" &&
    elementFor("review-total").innerHTML.includes("+12"),
  `${elementFor("review-title").textContent} / ${elementFor("review-total").innerHTML}`,
);
check(
  "listed every file the card lists, the rows its own listing folds included",
  reviewFileRows().length === 6,
  String(elementFor("review-files").children.length),
);
check(
  "named the file it was opened on",
  reviewParts()[0].innerHTML.includes("src/agent.rs") &&
    reviewParts()[0].innerHTML.includes("change-status modified"),
  reviewParts()[0].innerHTML,
);
check(
  "asked the app for that file's sides at the turn's own baseline",
  calls.some(
    ([name, args]) =>
      name === "change_sides" &&
      args.path === "src/agent.rs" &&
      args.baseline === "9f1c0d2" &&
      args.project === app.state.project,
  ),
  JSON.stringify(calls.at(-1)),
);
await reviewTick();
check(
  "painted both sides, each line with the number it holds there",
  reviewRows().length === 3 &&
    reviewRows()[0].className.includes("split-row context") &&
    JSON.stringify(splitCells(reviewRows()[0])) ===
      JSON.stringify(["1", "fn main() {", "1", "fn main() {"]),
  JSON.stringify(reviewRows().map(splitCells)),
);
check(
  "left the side a line is missing from empty",
  reviewRows()[1].className.includes("remove") &&
    JSON.stringify(splitCells(reviewRows()[1])) === JSON.stringify(["2", "    old();", "", ""]) &&
    reviewRows()[2].className.includes("add") &&
    JSON.stringify(splitCells(reviewRows()[2])) === JSON.stringify(["", "", "2", "    new();"]),
  JSON.stringify(reviewRows().map(splitCells)),
);
reviewFileRows()[1].onclick();
await reviewTick();
check(
  "showed the file that was clicked",
  reviewParts()[0].innerHTML.includes("src/tools.rs"),
  reviewParts()[0].innerHTML,
);
check(
  "read only the file it is showing",
  calls.filter(([name, args]) => name === "change_sides" && args.path === "src/tools.rs").length ===
    1,
  JSON.stringify(calls.map(([name, args]) => [name, args.path])),
);
const gap = reviewRows().find((row) => row.classList.contains("unmodified"));
check(
  "folded the stretch neither side changed behind its count",
  Boolean(gap) && gap.textContent === "6 unmodified lines",
  gap ? gap.textContent : "no fold",
);
const folded = reviewRows().length;
gap.onclick({ stopPropagation() {} });
check(
  "opened the folded stretch where it sits",
  reviewRows().length > folded &&
    !reviewRows().some((row) => row.classList.contains("unmodified")),
  `${folded} -> ${reviewRows().length}`,
);
const reviewKey = (key) => elementFor("review-modal").onkeydown({ key, preventDefault() {} });
reviewKey("ArrowDown");
await reviewTick();
check(
  "walked on with the arrow keys, naming a file with no text to show",
  reviewParts()[0].innerHTML.includes("assets/logo.png") &&
    reviewParts()[1].textContent.includes("Binary file"),
  reviewParts()[1].textContent,
);
reviewKey("ArrowDown");
await reviewTick();
check(
  "painted the changed lines of a large review instead of refusing the file",
  reviewParts()[0].innerHTML.includes("notes.md") &&
    reviewRows()
      .map((row) => row.children.map((cell) => cell.textContent).join(" "))
      .join(" ")
      .includes("# old heading") &&
    reviewRows()
      .map((row) => row.children.map((cell) => cell.textContent).join(" "))
      .join(" ")
      .includes("# new heading"),
  reviewRows().map((row) => row.children.map((cell) => cell.textContent).join(" ")).join(" "),
);
check(
  "marked the row the review is showing",
  reviewFileRows()[3].classList.contains("active") &&
    !reviewFileRows()[0].classList.contains("active"),
  String(reviewFileRows()[3].className),
);
reviewKey("ArrowDown");
await reviewTick();
check(
  "said a file with nothing textual in it has nothing to paint",
  reviewParts()[1].textContent.includes("No textual changes"),
  reviewParts()[1].textContent,
);
reviewKey("ArrowDown");
await reviewTick();
check(
  "reported a file it could not read instead of showing an empty one",
  reviewParts()[1].textContent.includes("no longer in the snapshot"),
  reviewParts()[1].textContent,
);
reviewFileRows()[0].onclick();
await reviewTick();
reviewKey("ArrowUp");
await reviewTick();
check(
  "wrapped around from the first file",
  reviewParts()[0].innerHTML.includes("design.md"),
  reviewParts()[0].innerHTML,
);

// Multiple files stay expanded, and the reader can collapse a file independently.
const secondRow = reviewFileRows()[1];
secondRow.onclick();
check("collapsed a file in place", reviewFileRows()[1].getAttribute("aria-expanded") === "false");
secondRow.onclick();
await reviewTick();
check("expanded it again", reviewFileRows()[1].getAttribute("aria-expanded") === "true");
check(
  "docked Changes beside the conversation without a modal veil",
  /<aside id="review-modal" class="changes-pane"/.test(shell) &&
    !/<aside id="review-modal"[^>]*aria-modal/.test(shell) &&
    /grid-template-columns: max-content minmax\(max-content, 1fr\)/.test(sheet),
);
repositoryChanges = { files: [file("src/agent.rs", "modified", 4, 1)], added: 4, removed: 1 };
calls.length = 0;
// A chat keeps its dock when idle, running, and reopened from the store.
app.state.session = "changes-chat";
app.closeReview();
check("kept the summary for the idle chat", !elementFor("details-panel").hidden);
elementFor("prompt").focus();
const detailsTogglePress = press({ target: elementFor("details-toggle") });
document.fire("mousedown", detailsTogglePress);
document.fire("mouseup", detailsTogglePress);
await nextTick();
check(
  "hid the project card on the first press of its header control",
  detailsTogglePress.refused === true && elementFor("details-panel").hidden,
  `${detailsTogglePress.refused} / ${elementFor("details-panel").hidden}`,
);
elementFor("details-toggle").click();
check("restored the project card from its header control", !elementFor("details-panel").hidden);

app.setBusy();
await reviewTick();
check(
  "raised the summary with the run it belongs to",
  !elementFor("details-panel").hidden && elementFor("review-modal").hidden &&
    elementFor("details-stats").innerHTML.includes("+4") &&
    elementFor("details-sources").children.length === servers.length &&
    elementFor("details-toggle").getAttribute("aria-expanded") === "true",
);
const dockSession = app.state.session;
app.state.runSession = "dock-running";
app.state.session = "another-thread";
await app.openProjectDetails();
check("showed the dock while reading another thread in the same project", !elementFor("details-panel").hidden);
app.state.session = "dock-running";
await app.openProjectDetails();
check("restored the dock on returning to the running thread", !elementFor("details-panel").hidden);
app.state.session = dockSession;
app.state.runSession = null;
// The row is read out of the repository, so a run writing files after the dock
// came up is read again as its calls land, rather than left saying what the tree
// held before the turn started.
const dockSpacing = Number(/const DOCK_CHANGES_SPACING = (\d+);/.exec(source)?.[1] || 2000);
const dockReads = projectCalls("repository_changes").length;
repositoryChanges = { files: [file("src/agent.rs", "modified", 9, 2)], added: 9, removed: 2 };
const dockEdit = app.startTool("edit", JSON.stringify({ path: "src/agent.rs", edits: [{ oldText: "a", newText: "b" }] }));
app.finishTool(dockEdit, "Successfully replaced 1 block(s) in src/agent.rs.", {
  diff: { path: "src/agent.rs", text: "+  a\n-  b" },
});
// A call inside the spacing is answered by the paced read, so wait past it
// rather than the one tick a call outside it is read on.
await new Promise((resolve) => setTimeout(resolve, dockSpacing + 200));
check(
  "read the Changes row again as the run wrote a file",
  projectCalls("repository_changes").length > dockReads &&
    elementFor("details-stats").innerHTML.includes("+9") &&
    elementFor("details-stats").innerHTML.includes("−2"),
  `${projectCalls("repository_changes").length} reads / ${elementFor("details-stats").innerHTML}`,
);
repositoryChanges = { files: [file("src/agent.rs", "modified", 4, 1)], added: 4, removed: 1 };
const sourceMessage = document.createElement("div");
sourceMessage.chatAttachments = [{ name: "reference.png", dataUrl: "data:image/png;base64,iVBORw0KGgo=" }];
const sourceCall = document.createElement("div");
sourceCall.chatTool = { name: "webfetch", args: '{"url":"https://example.com"}' };
elementFor("transcript").append(sourceMessage, sourceCall);
app.paintProjectSources();
check("listed the chat's attachment and web source", app.chatSources().some((source) => source.name === "reference.png") && app.chatSources().some((source) => source.name === "Web search"));
let scrolledToWebSource = false;
sourceCall.scrollIntoView = () => { scrolledToWebSource = true; };
elementFor("details-add-source").click();
check("opened source actions from Add sources", !elementFor("sources-modal").hidden && typeof elementFor("sources-attach").onclick === "function");
elementFor("sources-list").children.find((row) => row.title === "Web search").click();
check("returned to the web result from its source row", scrolledToWebSource && elementFor("sources-modal").hidden);
const imageSource = elementFor("details-sources").children.find((row) => row.title === "reference.png");
check("gave source names and icons independent inline layout",
  elementFor("details-sources").children.find((row) => row.title === "Web search").children[0].className === "source-icon" && imageSource.children[1].className === "source-name");
imageSource.click();
check("opened the attachment source preview", !elementFor("image-modal").hidden);
elementFor("image-modal").hidden = true;
elementFor("details-view-sources").click();
await reviewTick();
check("opened all chat sources without replacing the project panel", !elementFor("sources-modal").hidden && !elementFor("details-panel").hidden);
document.fire("keydown", { key: "Escape" });
check("dismissed chat sources before the dock behind it", elementFor("sources-modal").hidden && !elementFor("details-panel").hidden);
check("kept the project panel at a fixed width without a resize handle", !shell.includes('id="details-resizer"') && !source.includes("function initDockResize"));
const previousQuerySelector = document.querySelector;
document.querySelector = (selector) => selector === ".sidebar" ? { getBoundingClientRect: () => ({ width: 620 }) } : previousQuerySelector(selector);
app.paintDockToggles();
check("hid the project summary when the sidebar took the reading room", elementFor("details-panel").hidden);
document.querySelector = previousQuerySelector;
app.paintDockToggles();
check("restored the project summary when the sidebar narrowed", !elementFor("details-panel").hidden);
await app.openRepositoryChanges();
await reviewTick();
check(
  "opened Uncommitted changes from the project card",
  elementFor("details-panel").hidden && !elementFor("review-modal").hidden &&
    elementFor("review-scope").value === "repository" &&
    calls.some(([name]) => name === "repository_changes") &&
    calls.some(([name]) => name === "repository_sides"),
);
elementFor("review-fullscreen").click();
check(
  "expanded Changes over the conversation from its own header",
  document.body.classList.contains("panel-fullscreen") &&
    elementFor("review-fullscreen").getAttribute("aria-pressed") === "true" &&
    elementFor("review-fullscreen").getAttribute("aria-label") === "Exit fullscreen view" &&
    /body\.panel-fullscreen \.center-column > \.conversation-pane \{ display: none; \}/.test(sheet) &&
    /body\.panel-fullscreen \.bottom-panel:not\(\.terminal-mode\)/.test(sheet),
  `${document.body.className} / ${elementFor("review-fullscreen").getAttribute("aria-label")}`,
);
document.fire("keydown", { key: "Escape", preventDefault() {} });
check(
  "restored the conversation on Escape before closing Changes",
  !document.body.classList.contains("panel-fullscreen") &&
    !elementFor("review-modal").hidden &&
    elementFor("review-fullscreen").getAttribute("aria-pressed") === "false",
  `${document.body.className} / ${elementFor("review-modal").hidden}`,
);
check(
  "kept staging controls to the expanded file instead of repeating them for every row",
  elementFor("review-files").children.filter((row) => row.className === "change-actions").length === 1,
  elementFor("review-files").children.map((row) => row.className).join(" / "),
);
const reviewProjectBefore = app.state.project;
app.state.project = null;
pullsList = [
  { number: 18, title: "Account PR", author: "author", url: "https://github.com/acme/one/pull/18", head: "feature", base: "main", state: "open" },
  { number: 18, title: "Requested PR", author: "reviewer", requested: true, url: "https://github.com/acme/two/pull/18", head: "fix", base: "main", state: "open" },
];
pullsDetail = {
  body: "A description", checks: [{ name: "CI", state: "pending" }],
  files: [{ path: "src/new.rs", additions: 1, deletions: 1 }],
  comments: [{ author: "teammate", body: "Please review", review: "COMMENTED" }],
};
await app.openPulls();
check("opened a project-independent PR inbox instead of local Changes",
  !elementFor("pulls-page").hidden && elementFor("review-modal").hidden &&
  ["rail-home", "rail-plugins", "settings"].every((id) =>
    elementFor(id).getAttribute("aria-current") === null) &&
  elementFor("pulls-detail").outline().includes("Select a pull request"));
check("grouped authored, requested and team reviews", elementFor("pulls-list").querySelectorAll("section").length === 3);
await elementFor("pulls-list").querySelectorAll(".pulls-row")[1].onclick();
check("selected requests by URL across repositories with the same PR number",
  elementFor("pulls-detail").outline().includes("Requested PR") &&
  !elementFor("pulls-detail").outline().includes("Account PR"));
check("loaded description, pending checks, comments, files and the diff",
  ["A description", "pending", "src/new.rs", "teammate", "dline add"].every((text) => elementFor("pulls-detail").outline().includes(text)));
elementFor("pulls-search").value = "Account PR";
elementFor("pulls-search").oninput();
check("filtered the PR inbox", elementFor("pulls-list").querySelectorAll(".pulls-row").length === 1);
elementFor("pulls-search").value = pullsList[0].url;
elementFor("pulls-search").fire("keydown", { key: "Enter", preventDefault() {} });
await nextTick();
check("opened a pasted PR URL", elementFor("pulls-detail").outline().includes("Account PR"));
let releaseReviewPull;
reviewPullGate = new Promise((resolve) => { releaseReviewPull = resolve; });
const lateReviewPull = app.selectPull(pullsList[1].url);
app.closePulls();
const closedReviewDetail = elementFor("pulls-detail").outline();
releaseReviewPull();
await lateReviewPull;
reviewPullGate = null;
check("discarded a PR response after leaving Code Review",
  elementFor("pulls-page").hidden && elementFor("pulls-detail").outline() === closedReviewDetail);
pullsError = "GitHub authentication required";
await app.openPulls();
check("reported an inbox failure instead of an empty result", elementFor("pulls-message").textContent.includes("authentication required"));
pullsError = null;
app.closePulls();
app.state.project = reviewProjectBefore;
await app.openRepositoryChanges();
repositoryChanges = { files: [file("src/agent.rs", "modified", 11, 5)], added: 11, removed: 5 };
const openReviewEdit = app.startTool("bash", JSON.stringify({ command: "format" }));
app.finishTool(openReviewEdit, "Formatted files.");
await new Promise((resolve) => setTimeout(resolve, dockSpacing + 200));
check("refreshed every count while the repository Changes view was open",
  elementFor("details-panel").hidden && !elementFor("review-modal").hidden &&
  elementFor("details-stats").innerHTML.includes("+11") &&
  elementFor("live-changes").innerHTML.includes("+11") &&
  elementFor("review-total").innerHTML.includes("+11") &&
  elementFor("review-total").innerHTML.includes("−5"));
repositoryChanges = { files: [file("src/agent.rs", "modified", 4, 1)], added: 4, removed: 1 };
elementFor("review-scope").value = "turn";
app.changeReviewScope();
await reviewTick();
check("switched back to the turn's own snapshot", elementFor("review-total").innerHTML.includes("+12"));
repositoryError = "This project is not in a Git repository.";
await app.openRepositoryChanges();
check("reported a repository read failure", elementFor("review-files").children[0].textContent.includes("not in a Git repository"));
check("cleared stale counts after a repository read failed", elementFor("live-changes").hidden && !elementFor("details-stats").textContent);
repositoryError = null;
app.closeReview();
check(
  "brought the summary back with its own run when Changes closed",
  !elementFor("details-panel").hidden,
);
app.setIdle();
check("kept the summary when the chat completed", !elementFor("details-panel").hidden);
await app.openRepositoryChanges();
check(
  "kept an idle window free of the summary while Changes stood",
  elementFor("details-panel").hidden && !elementFor("review-modal").hidden,
);
app.setBusy();
check(
  "kept the summary hidden as a run started with Changes open",
  elementFor("details-panel").hidden && !elementFor("review-modal").hidden,
);
app.closeReview();
check("restored the summary during a run when Changes closed", !elementFor("details-panel").hidden);
await app.openRepositoryChanges();
check(
  "hid the running summary when Changes opened",
  elementFor("details-panel").hidden && !elementFor("review-modal").hidden,
);
await app.openProjectDetails();
check(
  "traded Changes for the summary on its own header button",
  !elementFor("details-panel").hidden && elementFor("review-modal").hidden &&
    elementFor("details-toggle").getAttribute("aria-expanded") === "true",
);
app.setIdle();
check("kept the summary when the run ended", !elementFor("details-panel").hidden);
document.fire("keydown", { key: "Escape" });
check(
  "kept the completed chat summary after Escape",
  !elementFor("details-panel").hidden &&
    elementFor("details-toggle").getAttribute("aria-expanded") === "true",
);

const completedChat = app.state.session;
const completedCards = app.state.changes;
const completedNodes = [...el("transcript").children];
await app.openSession({ id: "old-changes-chat", cwd: app.state.project, name: "Old changes" });
await nextTick();
check("showed matching counts when reopening an old chat",
  !elementFor("details-panel").hidden && !elementFor("live-changes").hidden &&
  elementFor("details-stats").innerHTML.includes("+4") &&
  elementFor("live-changes").innerHTML.includes("+4"));
app.resetTranscript();
check("hid both panels and summaries on the welcome page",
  elementFor("details-panel").hidden && elementFor("review-modal").hidden &&
  elementFor("live-changes").hidden && elementFor("changes-toggle").hidden &&
  elementFor("details-toggle").hidden);
app.state.session = completedChat;
app.state.changes = completedCards;
el("transcript").replaceChildren(...completedNodes);
await app.openProjectDetails();
await nextTick();

// Undo puts the project back to the run's own baseline, which the payload
// carried, rather than to the repository's last commit.
calls.length = 0;
head.querySelector(".changes-actions").children[0].onclick({ stopPropagation() {} });
elementFor("confirm-ok").onclick();
await new Promise((resolve) => setTimeout(resolve, 0));
const undone = calls.find(([name]) => name === "undo_turn");
check(
  "put the files back through the turn's own baseline and project",
  undone &&
    undone[1].baseline === "9f1c0d2" &&
    undone[1].project === app.state.project &&
    // The state the turn left, which the restore checks the work tree still has.
    undone[1].after === "5e0aa91",
  JSON.stringify(undone),
);
check(
  "said the card was undone",
  head.querySelector(".changes-note").textContent === "Undone" &&
    head.querySelector(".changes-note").hidden === false &&
    head.querySelector(".changes-actions").children[0].hidden === true,
  `${head.querySelector(".changes-note").textContent} / ${head.querySelector(".changes-note").hidden}`,
);

// A listing longer than the card shows folds the rest behind a button rather
// than pushing the transcript away.
await emit("agent-end", {
  runId: 2,
  project: app.state.project,
  baseline: "aa11bb2",
  after: "b3c4d5e",
  changes: {
    added: 7,
    removed: 0,
    files: ["a.js", "b.js", "c.js", "d.js", "e.js", "f.js", "g.js"].map((path) =>
      file(path, "modified", 1, 0),
    ),
  },
});
const longCard = transcriptCards().at(-1);
const longList = longCard.children[1];
const more = longCard.children[2];
check(
  "showed the first rows and folded the rest",
  longList.children.filter((row) => !row.hidden).length === 3 &&
    more.hidden === false &&
    more.children[0].textContent === "Show 4 more files",
  `${longList.children.filter((row) => !row.hidden).length} rows / ${more.children[0].textContent}`,
);
more.onclick({ stopPropagation() {} });
check(
  "revealed the rest when asked",
  longList.children.every((row) => !row.hidden) && more.children[0].textContent === "Show less",
  `${more.children[0].textContent}`,
);
more.onclick({ stopPropagation() {} });
check("folded back to three rows from Show less", longList.children.filter((row) => !row.hidden).length === 3 &&
  more.children[0].textContent === "Show 4 more files" && more.getAttribute("aria-expanded") === "false");
check("kept both line counts including an unchanged side", longCard.querySelector(".changes-total").innerHTML.includes("+7") &&
  longCard.querySelector(".changes-total").innerHTML.includes("−0"));

// Only the newest turn can be put back: an older card's baseline is the state
// before that turn, so its own Undo would take every change made since with it.
await emit("agent-end", {
  runId: 5,
  project: app.state.project,
  baseline: "77aa44c",
  after: "1c9f2ee",
  changes: {
    added: 2,
    removed: 1,
    files: [
      file("src/main.rs", "modified", 2, 1),
      // A rename or a mode change moves no lines, which its row says rather
      // than counting zero to zero.
      file("docs/moved.md", "modified", 0, 0, "-  1  1  old\n+     1  new"),
    ],
  },
});
const newest = transcriptCards().at(-1);
check(
  "offered Undo on the newest turn alone",
  newest.querySelector(".changes-actions").children[0].hidden === false &&
    longCard.querySelector(".changes-actions").children[0].hidden === true,
  `${newest.querySelector(".changes-actions").children[0].hidden} / ${longCard.querySelector(".changes-actions").children[0].hidden}`,
);
check(
  "said a row with no lines moved has none to count",
  newest.children[1].children[1].innerHTML.includes("+0") && newest.children[1].children[1].innerHTML.includes("−0"),
  newest.children[1].children[1].innerHTML,
);

// A turn that ran in another project — the window switched while it was still
// going — leaves no card here: it would sit under the wrong transcript, and its
// Undo would reach into the wrong work tree.
await emit("agent-end", {
  runId: 6,
  project: "/home/dev/other-project",
  baseline: "0123abc",
  after: "456def0",
  changes: { added: 1, removed: 0, files: [file("other.rs", "added", 1, 0)] },
});
check(
  "dropped a card for a turn in another project",
  transcriptCards().length === 3 &&
    !transcriptCards().some((node) => String(node.innerHTML).includes("other.rs")),
  String(transcriptCards().length),
);
check(
  "kept the newest card's Undo when that turn was dropped",
  newest.querySelector(".changes-actions").children[0].hidden === false,
  `${newest.querySelector(".changes-actions").children[0].hidden}`,
);

// A turn that moved no lines at all — a binary file rewritten, a mode change —
// leaves its rows to say so and a header with no total, rather than a `+0 −0`
// beside them.
await emit("agent-end", {
  runId: 7,
  project: app.state.project,
  baseline: "beef123",
  after: "cafe456",
  changes: {
    added: 0,
    removed: 0,
    files: [file("assets/logo.png", "modified", 0, 0, null, true)],
  },
});
const quiet = transcriptCards().at(-1);
check(
  "left a turn that moved no lines with no total to show",
  quiet.querySelector(".changes-total").innerHTML === "" &&
    quiet.children[1].children[0].innerHTML.includes("binary"),
  `${quiet.querySelector(".changes-total").innerHTML} / ${quiet.children[1].children[0].innerHTML}`,
);

// A turn that changed nothing — or a backend that could not take a baseline —
// leaves no card rather than an empty one.
await emit("agent-end", { runId: 3, baseline: "cc22dd3", changes: { files: [], added: 0, removed: 0 } });
await emit("agent-end", { runId: 4 });
check(
  "left no card for a turn that changed nothing",
  transcriptCards().length === 4,
  String(transcriptCards().length),
);

// A new chat drops the transcript's cards along with it, and the review it may
// have open with them.
app.resetTranscript();
check(
  "dropped the cards when the thread was reset",
  transcriptCards().length === 0 &&
    app.state.changes.length === 0 &&
    elementFor("review-modal").hidden === true,
  `${transcriptCards().length} cards / ${app.state.changes.length} kept`,
);

// ---------- the / menu ----------

console.log("slash commands");
if (catalogSkipped) {
  // Worth saying out loud rather than passing silently.
  console.log("  skip the catalog check: target/debug/oxide is not built");
} else {
  const client = catalog.filter((entry) => entry.kind === "client");
  check("the catalog offers client commands", client.length > 0);
  app.state.project = "/home/dev/Projects/oxide";
  // The `/` menu loads the catalog as it opens; a command the app cannot
  // perform is named from it rather than sent on to the model.
  await app.refreshPaletteEntries();
  check(
    "the palette loaded the catalog",
    app.state.palette.length === catalog.length,
    `${app.state.palette.length} of ${catalog.length}`,
  );
  // A client command belongs to the app, not to the model: a name the app does
  // not answer is sent on as a prompt, which is the failure this catches.
  const unperformed = [];
  for (const entry of client) {
    elementFor("status-text").textContent = "";
    const handled = await app.runSlashCommand(`/${entry.name}`);
    const said = status();
    check(`/${entry.name} is answered by the app`, handled === true, `handled=${handled}`);
    if (said.includes("is not available in the desktop app yet")) unperformed.push(`/${entry.name}`);
  }
  if (unperformed.length) {
    console.log(`  note the app answers these with a "not available" note: ${unperformed.join(", ")}`);
  }
  // One spelling per command: the catalog carries a name and no second spelling
  // for it — not even an empty list of them — and the page resolves nothing
  // beyond the name it was given.
  const aliased = client.filter((entry) => "aliases" in entry);
  check(
    "the catalog declares no alias for a client command",
    aliased.length === 0,
    aliased.map((entry) => entry.name).join(", "),
  );
  // A retired spelling is not the app's: it has no arm to reach, so it stays a
  // prompt for the CLI rather than being answered here.
  elementFor("status-text").textContent = "";
  for (const retired of ["/mcps", "/approvals", "/access", "/thinking", "/sessions", "/login"]) {
    check(`${retired} is not the app's own command`, (await app.runSlashCommand(retired)) === false);
  }

  // The catalog's other half is the project's own commands, prompt templates and
  // skills. A skill is listed under its own name — the spelling that loads it —
  // so taking the row is what activates it: the composer is completed with
  // `/name`, and sending that is the prompt the CLI expands rather than
  // something the app answers itself.
  const skills = catalog.filter((entry) => entry.kind === "skill");
  check(
    "the catalog offers the project's skills",
    skills.length > 0,
    `${catalog.length} entries, none a skill`,
  );
  if (skills.length) {
    const skill = skills[0];
    elementFor("prompt").value = `/${skill.name.slice(0, 3)}`;
    const rows = app.paletteMatches() || [];
    check(
      `the palette offers /${skill.name} under its own name`,
      rows.some((entry) => entry.name === skill.name && entry.kind === "skill"),
      JSON.stringify(rows.map((entry) => entry.name)),
    );

    // The painted row names the skill, its arguments and what it does, and says
    // it is a skill rather than where the file came from.
    app.renderPalette();
    const painted = elementFor("palette-list").children.find((row) =>
      String(row.innerHTML).includes(`>/${skill.name}<`),
    );
    const markup = String(painted && painted.innerHTML);
    check(
      "the row carries the skill's own name, arguments and description",
      Boolean(painted) &&
        markup.includes(skill.arguments || "[arguments]") &&
        markup.includes(skill.description),
      elementFor("palette-list").outline(),
    );
    check("the row says it is a skill", markup.includes('class="source">skill<'), markup);

    // The palette is the box's own list too, so a press on a row leaves the
    // caret where the row is about to complete into rather than taking it.
    document.activeElement = elementFor("prompt");
    const paletteRowPress = press({ target: painted });
    document.fire("mousedown", paletteRowPress);
    check(
      "left the caret in the box a command row belongs to",
      paletteRowPress.refused === true && document.activeElement === elementFor("prompt"),
      `${paletteRowPress.refused} / ${document.activeElement?.id ?? "(none)"}`,
    );

    // Taking the row completes it, since a skill takes arguments and is the
    // message the CLI expands rather than a client command.
    elementFor("prompt").value = `/${skill.name}`;
    app.runPaletteEntry(skill);
    check(
      "taking a skill's row completes it rather than running it",
      elementFor("prompt").value === `/${skill.name} `,
      elementFor("prompt").value,
    );

    // Sending it is a prompt: the CLI resolves the name and loads the skill, so
    // the agent reads its instructions for this turn.
    app.state.busy = false;
    app.state.runId = null;
    calls.length = 0;
    await app.send(false);
    const sent = projectCalls("send_prompt");
    check(
      "sending a skill goes to the agent as the prompt the CLI expands",
      sent.length === 1 && sent[0][1].prompt === `/${skill.name}`,
      JSON.stringify(sent),
    );
    app.state.busy = false;
    app.state.runId = null;
  }

  // The window opens on no project and the composer is ready to type in, so `/`
  // is asked for there too: a command, a prompt template and a skill are read
  // from a folder and the built-ins are what the app performs itself, so the
  // core answers a projectless ask with those rather than leaving the menu empty.
  // The built-ins the core names this app for: a command another front-end
  // performs (`/init` is the terminal's) is not a row here, since taking
  // it would reach the app's "not available" note rather than doing anything.
  const builtinRows = catalog.filter(
    (entry) =>
      entry.source === "builtin" &&
      (!(entry.front_ends || []).length || entry.front_ends.includes("desktop")),
  );
  const elsewhereRows = client.filter(
    (entry) => (entry.front_ends || []).length && !entry.front_ends.includes("desktop"),
  );
  check(
    "the catalog names commands for other front-ends",
    elsewhereRows.length > 0,
    "no client command is another front-end's, so the rows could not be held",
  );
  app.state.project = null;
  elementFor("prompt").value = "/";
  calls.length = 0;
  await app.refreshPaletteEntries();
  app.renderPalette();
  const homeRows = app.paletteMatches() || [];
  check(
    "asked the core for the palette of no project",
    projectCalls("list_commands").at(-1)?.[1]?.project === "",
    JSON.stringify(projectCalls("list_commands").at(-1)),
  );
  check(
    "listed the built-ins on the home state's `/` menu",
    builtinRows.length > 0 &&
      homeRows.map((entry) => entry.name).join(" ") === builtinRows.map((entry) => entry.name).join(" ") &&
      elementFor("palette-list").children.length === builtinRows.length,
    `${JSON.stringify(homeRows.map((entry) => entry.name))} / ${elementFor("palette-list").outline()}`,
  );
  check(
    "left out the built-ins the catalog gives to another front-end",
    elsewhereRows.every(
      (entry) => !homeRows.some((row) => row.name === entry.name),
    ),
    `${JSON.stringify(elsewhereRows.map((entry) => entry.name))} / ${JSON.stringify(homeRows.map((entry) => entry.name))}`,
  );
  // Typed rather than taken from the menu, one of them names the front-end that
  // performs it instead of promising it here later.
  const elsewhere = elsewhereRows[0];
  elementFor("status-text").textContent = "";
  await app.runSlashCommand(`/${elsewhere.name}`);
  const note = status();
  check(
    `named the front-end that performs /${elsewhere.name}`,
    new RegExp(`/${elsewhere.name} is the (terminal|desktop app|VS Code panel)`).test(note),
    note,
  );
  // A client command belongs to the app wherever the window is, so taking `/new`
  // at home is performed rather than sent to the model: with no folder open it
  // asks for one, which is the picker.
  elementFor("projects-modal").hidden = true;
  elementFor("prompt").value = "/new";
  calls.length = 0;
  await app.runPaletteEntry(homeRows.find((entry) => entry.name === "new"));
  check(
    "performed /new at home rather than sending it to the model",
    elementFor("projects-modal").hidden === false &&
      !calls.some(([name]) => name === "send_prompt"),
    `${elementFor("projects-modal").hidden} / ${JSON.stringify(calls.map(([name]) => name))}`,
  );
  elementFor("projects-modal").hidden = true;
  elementFor("prompt").value = "";
  app.state.project = "/home/dev/Projects/oxide";
  await app.refreshPaletteEntries();
}

// ---------- the thread on screen has a name ----------

console.log("thread title");
// The shell ships the header empty: a thread has no title until a turn has one,
// and "New task" was a name the sidebar never used for it.
check(
  "shipped the header with no placeholder title",
  /id="thread-title"[^>]*>\s*<\/div>/.test(shell),
  shell.slice(Math.max(0, shellAt('id="thread-title"') - 60), shellAt('id="thread-title"') + 60),
);

// The provider is the composer's own chip, so the header carries only what the
// user has to act on.
const windowBefore = app.state.contextWindow;
app.state.contextWindow = 128000;
app.renderProjectMeta({
  model: "deepseek-flash",
  provider: "deepseek",
  hasKey: true,
  trust: null,
});
check(
  "left the provider out of the header",
  elementFor("project-meta").textContent === "" && elementFor("project-meta").hidden === true,
  elementFor("project-meta").textContent,
);
check(
  "named the composer's chip for the model it would run",
  elementFor("model").getAttribute("aria-label") === "model: deepseek-flash · 128k" &&
    elementFor("model").title === "model: deepseek-flash · 128k\nSwitch model" &&
    elementFor("model-value").textContent === "DeepSeek Flash",
  `${elementFor("model").getAttribute("aria-label")} / ${JSON.stringify(elementFor("model").title)}`,
);
app.state.reasoning = "high";
app.updateChips();
check(
  "included the active effort in the model button label",
  elementFor("model").getAttribute("aria-label") === "model: deepseek-flash · 128k · thinking: High" &&
    elementFor("reasoning-value").textContent === "High" &&
    elementFor("reasoning-value").hidden === false,
  `${elementFor("model").getAttribute("aria-label")} / ${elementFor("reasoning-value").textContent}`,
);
app.state.reasoning = "auto";
app.updateChips();

const extensionLevels = [
  ...((footerSource.match(/REASONING_LEVELS = \[([^\]]*)\]/) || [])[1] || "").matchAll(/"([a-z]+)"/g),
].map((match) => match[1]);
const stops = () => elementFor("effort-slider").children.filter((node) => node.className.includes("effort-stop"));
const stopNames = () => stops().map((stop) => stop.dataset.level);
const activeStop = () => stops().filter((stop) => stop.classList.contains("active")).map((stop) => stop.dataset.level).join(" ");
const menuOpen = () => elementFor("model-menu").hidden === false;
const reasoningPickedBeforeOpening = app.state.reasoningPicked;
elementFor("model").focus();
elementFor("model").click();
await nextTick();
check(
  "opened one menu for the level and the model",
  menuOpen() && elementFor("model-summary").hidden === false && elementFor("model-picker").hidden === true &&
    stopNames().join(" ") === extensionLevels.filter(level => level !== "auto").join(" ") && !activeStop() &&
    elementFor("effort-name").textContent === "Auto" &&
    elementFor("model-page-name").textContent === "DeepSeek Flash" &&
    elementFor("model").getAttribute("aria-expanded") === "true",
  `${menuOpen()} / ${stopNames().join(" ")} / ${extensionLevels.join(" ")} / ${activeStop()}`,
);
check(
  "did not promise an answer without any thinking",
  /^Off \u2014 Turn thinking off where the model allows it$/.test(stops().find((s) => s.dataset.level === "off")?.title),
  stops().find((s) => s.dataset.level === "off")?.title,
);
check("put the keyboard on the slider", document.activeElement === elementFor("effort-slider"), String(document.activeElement?.id));
check(
  "left the effort override unchanged until a level was chosen",
  app.state.reasoningPicked === reasoningPickedBeforeOpening,
  String(app.state.reasoningPicked),
);
elementFor("effort-slider").fire("keydown", { key: "ArrowRight", preventDefault() {} });
check(
  "stepped one level on the arrow key and kept the menu up",
  app.state.reasoning === "off" && app.state.reasoningPicked === true && menuOpen() && activeStop() === "off" &&
    elementFor("effort-name").textContent === "Off",
  `${app.state.reasoning} / ${menuOpen()} / ${activeStop()}`,
);
elementFor("effort-slider").fire("keydown", { key: "End", preventDefault() {} });
elementFor("effort-slider").fire("keydown", { key: "ArrowRight", preventDefault() {} });
check("stopped at the last level rather than wrapping", app.state.reasoning === "max", app.state.reasoning);
elementFor("effort-slider").fire("keydown", { key: "Home", preventDefault() {} });
check("went to the first level on Home", app.state.reasoning === "auto", app.state.reasoning);
const heldLevel = app.state.reasoning;
document.fire("keydown", { key: "Tab", shiftKey: true, preventDefault() {} });
check("left the level alone while Shift+Tab was in the menu", app.state.reasoning === heldLevel && menuOpen(), `${app.state.reasoning} / ${menuOpen()}`);
document.fire("keydown", { key: "r", ctrlKey: true, preventDefault() {} });
check(
  "moved the slider when a shortcut changed the level under it",
  app.state.reasoning === "off" && activeStop() === "off" && menuOpen(),
  `${app.state.reasoning} / ${activeStop()}`,
);
stops().find((s) => s.dataset.level === "medium").click();
check(
  "took the level a stop named and kept the menu up",
  app.state.reasoning === "medium" && activeStop() === "medium" && menuOpen() &&
    elementFor("model").getAttribute("aria-label").endsWith("thinking: Medium") &&
    elementFor("reasoning-value").textContent === "Medium",
  `${app.state.reasoning} / ${activeStop()}`,
);
const effortSlider = elementFor("effort-slider");
effortSlider.fire("pointerdown", { button: 0, pointerId: 1, clientX: 25, currentTarget: effortSlider, preventDefault() {} });
check("selected the nearest effort from the track between stops", app.state.reasoning === "off");
effortSlider.fire("pointermove", { clientX: 287 });
check("dragged the effort knob across the track", app.state.reasoning === "max" && activeStop() === "max");
document.fire("pointercancel", {});
effortSlider.fire("pointermove", { clientX: 13 });
check("stopped changing effort after a cancelled drag", app.state.reasoning === "max");
elementFor("effort-reset").click();
check("reset the level to Auto", app.state.reasoning === "auto" && !activeStop() && !effortSlider.querySelector(".effort-knob") && elementFor("effort-reset").disabled === true, app.state.reasoning);
const switchModelButton = elementFor("model-page");
const beforeHover = projectCalls("list_models").length;
const moveOverModel = (pointerType = "mouse", buttons = 0) =>
  switchModelButton.fire("pointermove", { pointerType, buttons });
const waitForModelHover = () => new Promise((resolve) => setTimeout(resolve, 270));
moveOverModel();
moveOverModel("touch");
moveOverModel("mouse", 1);
await waitForModelHover();
check("kept the effort page open while the pointer moved over the model name",
  !elementFor("model-summary").hidden && projectCalls("list_models").length === beforeHover &&
  stops().every((stop) => !stop.textContent && stop.title));
switchModelButton.click();
await nextTick();
check("opened model search on activation rather than hover",
  menuOpen() && !elementFor("model-picker").hidden && document.activeElement === elementFor("model-filter") &&
  elementFor("model").getAttribute("aria-expanded") === "true");
document.fire("keydown", { key: "Escape", preventDefault() {} });
check("returned to the slider without changing effort",
  menuOpen() && !elementFor("model-summary").hidden && document.activeElement === switchModelButton && app.state.reasoning === "auto");
switchModelButton.fire("pointerenter", { pointerType: "mouse", buttons: 0 });
await waitForModelHover();
check("kept the effort page open when Back puts the model under the stationary pointer",
  !elementFor("model-summary").hidden && elementFor("model-picker").hidden);
switchModelButton.click();
await nextTick();
let backStopped = false;
elementFor("models-back").onclick({ stopPropagation() { backStopped = true; } });
await nextTick();
check("returned to effort on Back without dismissing the popover",
  backStopped && menuOpen() && !elementFor("model-summary").hidden &&
  document.activeElement === switchModelButton);
document.fire("keydown", { key: "Escape", preventDefault() {} });
check(
  "closed the menu on Escape and gave the keyboard back",
  !menuOpen() && document.activeElement === elementFor("model") && elementFor("model").getAttribute("aria-expanded") === "false",
  `${menuOpen()} / ${document.activeElement?.id}`,
);
elementFor("model").click();
await waitForModelHover();
check("reopened on the effort page without a hover-driven transition",
  !elementFor("model-summary").hidden && elementFor("model-picker").hidden);
check("put the menu keyboard on the slider", document.activeElement === effortSlider);
elementFor("model-menu").fire("keydown", { key: "Tab", shiftKey: false, preventDefault() {} });
check(
  "wrapped Tab from the slider to the model action",
  document.activeElement === switchModelButton && menuOpen(),
  document.activeElement?.id,
);
elementFor("model-menu").fire("keydown", { key: "Tab", shiftKey: false, preventDefault() {} });
check("kept Tab inside the open model menu", document.activeElement === effortSlider && menuOpen());
document.fire("keydown", { key: "Escape", preventDefault() {} });

const beforeReferenceModel = app.state.currentModel;
app.state.currentModel = "gpt-6.3-astra";
app.state.reasoningLevels = ["auto", "low", "medium", "high", "xhigh", "max"];
app.state.reasoning = "medium";
app.updateChips();
elementFor("model").click();
await nextTick();
check("aligned Medium with the second of five visible stops on the compact slider",
  elementFor("model-value").textContent === "GPT-6.3 Astra" &&
  elementFor("model-page-name").textContent === "GPT-6.3 Astra" &&
  elementFor("model-menu").style.width.includes("256px") &&
  stops().length === 5 && stops()[1].dataset.level === "medium" && activeStop() === "medium" &&
  effortSlider.querySelector(".effort-knob") &&
  effortSlider.style.getPropertyValue("--at") === stops()[1].style.getPropertyValue("--position"));
elementFor("model").click();
app.state.currentModel = beforeReferenceModel;
app.state.reasoning = "auto";
reasoningAnswer.reasoningLevels = ["off", "low", "high", "max"];
app.state.reasoningLevels = null;
await app.openReasoning();
check("narrowed the slider to the levels the model advertised", stopNames().join(" ") === "off low high max", stopNames().join(" "));
document.fire("keydown", { key: "Escape", preventDefault() {} });
reasoningAnswer.reasoningLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
app.state.reasoningLevels = null;
const savedReasoningAnswer = { ...reasoningAnswer };
reasoningAnswer.supportsReasoning = false;
reasoningAnswer.reasoningLevels = [];
app.state.reasoning = "high";
await app.openReasoning();
check("offered Auto without clearing an explicit effort when reasoning is unsupported",
  menuOpen() && app.state.reasoning === "high" && effortSlider.hidden && !elementFor("effort-reset").disabled && elementFor("reasoning-value").hidden === false,
  `${app.state.reasoning} / ${stopNames()}`);
await app.runSlashCommand("/reasoning high");
check("refused a hidden selector without changing the explicit effort", app.state.reasoning === "high", app.state.reasoning);
document.fire("keydown", { key: "Escape", preventDefault() {} });
reasoningAnswer.supportsReasoning = true;
reasoningAnswer.reasoningLevels = [];
app.state.reasoningLevels = null;
await app.openReasoning();
const effortWritesBefore = projectCalls("set_reasoning").length;
await nextTick();
check("offered only Auto when a support flag had no effort metadata",
  menuOpen() && effortSlider.hidden && !elementFor("effort-reset").disabled && app.state.reasoning === "high" &&
    projectCalls("set_reasoning").length === effortWritesBefore);
document.fire("keydown", { key: "Escape", preventDefault() {} });
Object.assign(reasoningAnswer, savedReasoningAnswer);
app.state.reasoningLevels = null;
await app.openReasoning();
check("restored the new model's own reasoning choices", stopNames().includes("high"), stopNames().join(" "));
document.fire("keydown", { key: "Escape", preventDefault() {} });
app.state.reasoningLevels = null;
const holdingProject = app.state.project;
app.state.project = null;
elementFor("model").click();
await nextTick();
check(
  "gave the app's own answer when no project is open",
  !menuOpen() && status() === "Select a project first.",
  `${menuOpen()} / ${status()}`,
);
app.state.project = holdingProject;
await app.runSlashCommand("/reasoning");
check("opened the menu from the bare command", menuOpen(), String(menuOpen()));
await app.runSlashCommand("/reasoning low");
check(
  "took a level typed after the command",
  app.state.reasoning === "low" && !menuOpen() &&
    elementFor("model").getAttribute("aria-label").endsWith("thinking: Low"),
  `${app.state.reasoning} / ${menuOpen()}`,
);
await app.runSlashCommand("/reasoning nope");
check(
  "named the levels when the argument is not one",
  status() === "Reasoning must be one of auto, off, minimal, low, medium, high, xhigh, max.",
  status(),
);
app.state.reasoning = "medium";
app.updateChips();
document.fire("keydown", { key: "Tab", shiftKey: true, target: elementFor("prompt"), preventDefault() {} });
check(
  "walked the levels on Shift+Tab in the composer when no menu is up",
  app.state.reasoning === "high" && elementFor("model").getAttribute("aria-label").endsWith("thinking: High"),
  `${app.state.reasoning} / ${elementFor("model").getAttribute("aria-label")}`,
);
check(
  "shipped one named menu without a modal backdrop",
  /id="model-menu"[^>]*role="dialog"[^>]*aria-label="Model and effort"/.test(shell) &&
    !/id="model-menu"[^>]*aria-modal="true"/.test(shell) &&
    !/id="(reasoning-modal|models-modal|reasoning-list)"/.test(shell) &&
    shellAt('id="effort-slider"') > shellAt('id="model-menu"') &&
    shellAt('id="model-filter"') > shellAt('id="model-picker"') &&
    /\.effort-slider \{[^}]*\}/.test(sheet),
  shellAt('id="model-menu"'),
);
app.state.reasoning = "auto";
app.updateChips();
app.state.contextWindow = windowBefore;
app.renderProjectMeta({
  model: "deepseek-flash",
  provider: "deepseek",
  hasKey: false,
  trust: { required: true, trusted: false },
});
check(
  "named what the user has to fix instead",
  elementFor("project-meta").textContent === "no API key · project resources off" &&
    elementFor("project-meta").hidden === false,
  elementFor("project-meta").textContent,
);

// A turn titles its thread while it runs: the sidebar lists it then, and the
// header names it by the label that row shows.
threadsError = null;
app.resetTranscript();
check(
  "left a new task without a title",
  elementFor("thread-title").textContent === "",
  elementFor("thread-title").textContent,
);
const running = {
  id: "bb22cc33",
  name: null,
  // The project the app has open, since the sidebar groups a thread under it.
  cwd: (app.state.projects[0] || projectRows[0]).path,
  created_at: 2,
  modified_at: Math.floor(Date.now() / 1000),
  message_count: 1,
  preview: "rename the update command",
};
threads = [running, ...existing];
await emit("agent-start", {
  runId: 41,
  sessionId: running.id,
  title: "rename the update command",
});
check(
  "listed the running thread in the sidebar",
  elementFor("projects-tree").outline().includes("rename the update command"),
  elementFor("projects-tree").outline(),
);
check(
  "named the header after the same label the sidebar row shows",
  elementFor("thread-title").textContent === "rename the update command",
  elementFor("thread-title").textContent,
);
check(
  "brought the folder marker back with the thread it belongs to",
  elementFor("topbar-folder").hidden === false &&
    elementFor("topbar-home").hidden === true &&
    elementFor("topbar-project").hidden === false &&
    elementFor("topbar-project").textContent === app.state.projectName,
  `${elementFor("topbar-project").textContent} / ${app.state.projectName}`,
);
check(
  "took the session the turn is writing to",
  app.state.session === running.id,
  String(app.state.session),
);

// A thread the user named is listed under that name in both places, and a
// resumed thread is named from the row that was opened.
threads = [{ ...running, name: "Rename oxide update" }, ...existing];
await app.loadSessions();
check(
  "named a renamed thread the same way in both places",
  elementFor("thread-title").textContent === "Rename oxide update",
  elementFor("thread-title").textContent,
);
await app.openSession(existing[0]);
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "named a resumed thread the way its sidebar row does",
  elementFor("thread-title").textContent === "Fix the flaky test",
  elementFor("thread-title").textContent,
);

// A thread with nothing to be named after — no stored name, and a first message
// the title rules make no prose of — is listed under its id, so the header says
// the same thing rather than going blank the moment the listing arrives.
const untitled = { ...running, id: "0f1e2d3c", name: null, preview: "" };
threads = [untitled, ...existing];
await app.loadSessions();
await app.openSession(untitled);
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "named a thread the sidebar calls by its id the same way",
  elementFor("thread-title").textContent === "0f1e2d3c" &&
    elementFor("projects-tree").outline().includes("0f1e2d3c"),
  `${elementFor("thread-title").textContent} / ${elementFor("projects-tree").outline()}`,
);

// ---------- markdown ----------

console.log("markdown");

for (const [mark, tag] of [["**", "strong"], ["*", "em"], ["~~", "del"]]) {
  const url = "https://example.com/storybook/refs/pull/11699/merge/index.html";
  const html = app.renderMarkdown(`${mark}${url}${mark}.`);
  check("rendered emphasized bare URLs without linking their delimiters: " + mark,
    html === `<p><${tag}><a href="${url}" target="_blank" rel="noreferrer">${url}</a></${tag}>.</p>`, html);
}
check("kept a URL next to inline code from consuming its placeholder",
  app.renderMarkdown("https://example.com`code`") === '<p><a href="https://example.com" target="_blank" rel="noreferrer">https://example.com</a><code>code</code></p>');

for (const [source, expected] of [
  ["[outer [inner [key]] title](https://example.com)", '<a href="https://example.com" target="_blank" rel="noreferrer">outer [inner [key]] title</a>'],
  ["[<img src=x> [key]](https://example.com)", '<a href="https://example.com" target="_blank" rel="noreferrer">&lt;img src=x&gt; [key]</a>'],
  ["`[title [key]](https://example.com)`", '<code>[title [key]](https://example.com)</code>'],
  ["[unfinished [key] title", '[unfinished [key] title'],
]) {
  const html = app.renderMarkdown(source);
  check("kept nested link labels safe and incomplete links readable: " + source,
    html === `<p>${expected}</p>`, html);
}
for (const [source, expected] of [
  ["✅ Committed  \n✅ Verified  \n✅ Ready", "<p>✅ Committed<br>✅ Verified<br>✅ Ready</p>"],
  ["First\\\nSecond", "<p>First<br>Second</p>"],
  ["Wrapped\nprose", "<p>Wrapped prose</p>"],
  ["**Bold**  \n`code`", "<p><strong>Bold</strong><br><code>code</code></p>"],
]) {
  const html = app.renderMarkdown(source);
  check("preserved explicit Markdown line breaks: " + source, html === expected, html);
}
for (const [source, expected] of [
  ["**first  \nsecond**", "<p><strong>first<br>second</strong></p>"],
  ["*first  \nsecond*", "<p><em>first<br>second</em></p>"],
  ["~~first  \nsecond~~", "<p><del>first<br>second</del></p>"],
  ["`first  \nsecond`", "<p><code>first   second</code></p>"],
  ["``first `code`  \nsecond``", "<p><code>first `code`   second</code></p>"],
]) {
  const html = app.renderMarkdown(source);
  check("kept inline spans whole across hard breaks: " + source, html === expected, html);
}
const completeDiagram = app.renderMarkdown("```mermaid\nflowchart LR\n A --> B\n```");
check("marked only a closed Mermaid fence for diagram rendering", completeDiagram.includes('data-lang="mermaid" data-complete="true"'), completeDiagram);
check("left streaming Mermaid source as code until its closing fence", !app.renderMarkdown("```mermaid\nflowchart LR\n A -->").includes("data-complete"));
check("left the editable composer's Mermaid source alone", !app.renderMarkdown("```mermaid\nflowchart LR; A --> B\n```", true).includes("data-complete"));
check("kept ordinary code blocks as code", !app.renderMarkdown("```js\nconst x = 1;\n```").includes("data-complete"));
const bracketLink = app.renderMarkdown(
  "PR [#11519 [CYB-5757] feat: allow indexing](https://github.com/Skyscanner/falcon/pull/11519) is open.",
);
check(
  "rendered a PR link whose title contains an issue key in brackets",
  bracketLink === '<p>PR <a href="https://github.com/Skyscanner/falcon/pull/11519" target="_blank" rel="noreferrer">#11519 [CYB-5757] feat: allow indexing</a> is open.</p>',
  bracketLink,
);
const nestedDestination = app.renderMarkdown(
  '[Wiki](https://example.com/a_(b) "Nested target")',
  true,
);
check(
  "kept a link destination's balanced parentheses and title in the composer",
  nestedDestination.includes('href="https://example.com/a_(b)"') &&
    nestedDestination.includes('title="Nested target"') &&
    nestedDestination.includes(">Wiki</a>"),
  nestedDestination,
);
check(
  "put a link glyph ahead of every link in the composer and in sent and received messages",
  /:is\(\.msg \.body, \.markdown-input\) a::before \{[^}]*width: 0\.85em;[^}]*mask: url\("data:image\/svg\+xml/.test(sheet),
  sheet.slice(sheet.indexOf(" a::before") - 40, sheet.indexOf(" a::before") + 180),
);

// A Markdown table is rendered from `splitRow`, a string splitter. The review's
// diff row builder once shared the name and shadowed it through hoisting, so a
// transcript holding a table threw `header.map is not a function` — the table's
// "header" was the DOM row the diff builder returns. A table must render both on
// its own and beside a line whose inline code holds a pipe.
const soloTable = app.renderMarkdown("| a | b |\n|---|---|\n| 1 | 2 |");
check(
  "rendered a Markdown table's header and rows",
  soloTable.includes("<table>") &&
    soloTable.includes("<th>a</th>") &&
    soloTable.includes("<td>1</td>"),
  soloTable,
);
const tableByPipe = app.renderMarkdown(
  "A line with `a|b` code.\n\n| x | y |\n|---|---|\n| 1 | 2 |",
);
check(
  "rendered a table beside an inline pipe in code",
  tableByPipe.includes("<table>") && tableByPipe.includes("<code>a|b</code>"),
  tableByPipe,
);

// ---------- running-turn context in the composer's corner ----------

console.log("composer action");
// Stop and Send swap as the box gains text, and both are glyphs — the send
// arrow and the stop square the extension's own composer wears.
check(
  "drew the composer's corner as glyphs",
  ["send", "stop"].every((id) => buttonFor(id).includes("<svg")) &&
    !buttonFor("stop").includes('id="stop-label"') &&
    !buttonFor("stop").includes('class="spinner"'),
  `${buttonFor("send")} / ${buttonFor("stop")}`,
);
// Stop and Send swap as the box gains text. New context steers the running turn
// by default, matching Codex Desktop; Queue is the alternate behavior.
app.state.attachments = [];
app.setIdle();
elementFor("prompt").value = "";
app.updateSendState();
check(
  "offered Send with nothing typed",
  elementFor("send").hidden === false && elementFor("stop").hidden === true,
  `send ${elementFor("send").hidden} / stop ${elementFor("stop").hidden}`,
);
// A box does not paint on focus: no input changes its border when the caret
// moves into it, so every box looks the same whether the caret is in it or not.
// `outline: none` stays to suppress WebKit's own focus ring. The rule is read
// out of the sheet rather than a selector hardcoded here: every `:focus` rule
// that names a box must declare nothing but `outline: none`.
const boxNames = new Set(["composer", "question-free", "question-choice"]);
for (const [, attrs] of shell.matchAll(/<(?:input|textarea)\b([^>]*)>/g)) {
  for (const [, id] of attrs.matchAll(/\bid="([^"]+)"/g)) boxNames.add(id);
  for (const [, cls] of attrs.matchAll(/\bclass="([^"]+)"/g)) {
    cls.split(/\s+/).forEach((name) => name && boxNames.add(name));
  }
}
const focusPaints = [];
for (const [, selector, body] of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
  const within = selector.trim();
  if (!/:focus(-visible|-within)?\b/.test(within)) continue;
  const namesBox =
    /\binput\b|\btextarea\b/.test(within) ||
    [...boxNames].some((name) => new RegExp(`[.#]${name}(?![\\w-])`).test(within));
  if (!namesBox) continue;
  // A `:focus-visible` rule is the keyboard's own indicator and may draw an
  // outline — that is what keeps a radio/checkbox a Tab reaches visible. Every
  // other focus rule must be inert but for suppressing WebKit's own ring.
  const keyboardOnly = within.includes(":focus-visible");
  const paints = body
    .split(";")
    .map((decl) => decl.trim())
    .filter(Boolean)
    .filter((decl) =>
      keyboardOnly ? !/^(?:outline(-offset)?:|box-shadow:\s*none\b)/.test(decl) : !/^outline:\s*none\b/.test(decl),
    );
  const composerHighlight =
    within === ".composer:focus-within" &&
    paints.every((decl) => /^(?:border-color|box-shadow):/.test(decl));
  if (paints.length && !composerHighlight) focusPaints.push(`${within} => ${paints.join("; ")}`);
}
check(
  "kept input focus inert except for the composer's own highlight",
  focusPaints.length === 0,
  focusPaints.join(" | "),
);
check(
  "left programmatic page headings without a native focus ring",
  /\[tabindex="-1"\]:focus,\s*\[tabindex="-1"\]:focus-visible\s*\{\s*outline:\s*none;\s*\}/.test(sheet),
);
check(
  "left search fields without a focus ring",
  !/button:focus-visible,\s*input:focus-visible/.test(sheet) &&
    !/\.projects-filter:has\(input:focus-visible\)/.test(sheet),
);
check(
  "kept generic button focus inside its control rather than drawing a browser ring",
  /button:focus-visible,\s*select:focus-visible\s*\{\s*outline:\s*none;\s*box-shadow:\s*inset/.test(sheet),
);
check(
  "kept a keyboard-only outline on the question choice",
  /\.question-choice:focus-visible \{[^}]*outline: 2px solid var\(--accent\)/.test(sheet),
  sheet.match(/\.question-choice:focus-visible \{[^}]*\}/)?.[0] || "",
);
const restingClass = elementFor("composer").className;
elementFor("prompt").fire("focus");
check(
  "painted nothing on the composer for the caret in it",
  elementFor("composer").className === restingClass,
  `${restingClass} -> ${elementFor("composer").className}`,
);
elementFor("prompt").fire("blur");
elementFor("prompt").value = "a message";
app.updateSendState();
check(
  "lifted it once the box had something in it",
  elementFor("composer").classList.contains("filled") === true,
  elementFor("composer").className,
);
elementFor("prompt").value = "";
app.updateSendState();
check(
  "set it back down when the box was emptied",
  elementFor("composer").classList.contains("filled") === false,
  elementFor("composer").className,
);
app.setBusy();
check(
  "offered Stop alone until new follow-up context was typed",
  elementFor("stop").hidden === false &&
    elementFor("send").hidden === true &&
    document.body.classList.contains("running") &&
    /body\.running \.composer-strip \{ display: none; \}/.test(sheet) &&
    /body\.running \.composer \{ border-radius: 20px; \}/.test(sheet),
  `send ${elementFor("send").hidden} / stop ${elementFor("stop").hidden}`,
);
check(
  "kept the running phase in the Stop tooltip",
  elementFor("status").hidden === true &&
    elementFor("stop").title.startsWith("Stop the running turn") &&
    buttonFor("stop").includes('class="stop-icon"'),
  `${elementFor("status").hidden} / ${elementFor("stop").title}`,
);
const runClockNode = () => elementFor("transcript").querySelector(".run-time");
const runClockText = () => runClockNode()?.querySelector(".run-clock-text")?.textContent || "";
check(
  "showed the turn's total working time after its output",
  runClockNode()?.hidden === false &&
    runClockNode().getAttribute("role") === "timer" &&
    elementFor("transcript").children.at(-1) === runClockNode() &&
    /^Working for \d+s$/.test(runClockText()) &&
    /\.run-time \{[^}]*max-width: 780px;[^}]*font-variant-numeric: tabular-nums;/.test(sheet),
  `${runClockNode()?.hidden} / ${runClockText()} / ${[...elementFor("transcript").children].map((node) => node.className).join(",")} / ${app.state.runStartedAt} / ${app.visibleThread().runStartedAt} / ${app.visibleThread().clock ? "clock" : "noclock"}`,
);
elementFor("prompt").value = "keep going";
app.updateSendState();
check(
  "offered Steer from the corner once there was new context",
  elementFor("send").hidden === false &&
    elementFor("send").disabled === false &&
    elementFor("stop").hidden === true &&
    elementFor("send").title === "Steer",
  `${app.state.followUpBehavior} / ${elementFor("send").title}`,
);
app.setFollowUpBehavior("queue");
check(
  "used Queue for ordinary Enter when that behavior was chosen",
  app.state.followUpBehavior === "queue" && elementFor("send").title === "Queue",
  `${app.state.followUpBehavior} / ${elementFor("send").title}`,
);
elementFor("prompt").value = "";
app.updateSendState();
check(
  "kept Stop up while the turn ran and the box was empty",
  elementFor("stop").hidden === false && elementFor("send").hidden === true,
  `send ${elementFor("send").hidden} / stop ${elementFor("stop").hidden}`,
);
app.setIdle();
check(
  "gave Send back, alone, when the turn ended",
  elementFor("send").hidden === false &&
    elementFor("stop").hidden === true &&
    !document.body.classList.contains("running") &&
    elementFor("send").title === "Send",
  `${elementFor("send").title} / stop ${elementFor("stop").hidden}`,
);
check(
  "dropped the completed turn's running status like DeepSeek Harness",
  runClockNode()?.hidden === true,
  `${runClockNode()?.hidden} / ${runClockText()}`,
);
app.setBusy();
check(
  "counted a second turn in the same thread from its own start",
  runClockNode()?.hidden === false && /^Working for 0s$/.test(runClockText()) &&
    runClockNode().classList.contains("active"),
  runClockText(),
);
app.setIdle();
app.setBusy();
await emit("agent-event", { type: "error", message: "the model returned an empty response" });
const failedTurnNotice = elementFor("transcript").querySelector(".run-error");
await emit("agent-end", {});
check(
  "kept a failed turn's error in the transcript and status after completion",
  failedTurnNotice?.textContent === "Error: the model returned an empty response" &&
    failedTurnNotice.getAttribute("role") === "alert" &&
    elementFor("transcript").children.includes(failedTurnNotice) &&
    app.state.statusLevel === "error" &&
    status() === failedTurnNotice.textContent &&
    elementFor("transcript").children.at(-1) === runClockNode(),
  `${failedTurnNotice?.textContent} / ${status()}`,
);
app.setBusy();
check("cleared the previous failure for a new turn", app.state.runError === "");
app.setIdle();
// The accessible name follows the action the button performs, so a screen
// reader hears what the click will do rather than the label it was built with.
const cornerLabel = () => elementFor("send").getAttribute("aria-label");
app.setBusy();
elementFor("prompt").value = "keep going";
app.updateSendState();
app.setFollowUpBehavior("steer");
app.updateSendState();
const steeredLabel = cornerLabel();
app.setFollowUpBehavior("queue");
const queuedLabel = cornerLabel();
app.setIdle();
elementFor("prompt").value = "";
app.updateSendState();
check(
  "named the corner's action for a screen reader",
  queuedLabel === "Queue" && steeredLabel === "Steer" && cornerLabel() === "Send",
  `${queuedLabel} / ${steeredLabel} / ${cornerLabel()}`,
);

calls.length = 0;
app.setBusy();
app.state.runId = 42;
elementFor("prompt").value = "run this after your current answer";
app.updateSendState();
elementFor("prompt").style.height = "200px";
elementFor("send").onclick({ detail: 1 });
await nextTick();
check("reset the expanded composer after queueing", el("prompt").value === "" && el("prompt").style.height === "auto");
check(
  "queued new context under the saved Queue preference",
  projectCalls("steer_run").length === 0 &&
    app.state.pendingSends[0]?.prompt === "run this after your current answer" &&
    elementFor("queue-list").hidden === false,
  JSON.stringify({ pending: app.state.pendingSends, calls }),
);
const queuedRow = elementFor("queue-list").children[0];
const queuedMore = queuedRow.children[2].children[2];
const queuedMenu = elementFor("queue-menu");
check(
  "drew a queued follow-up as Codex's compact row",
  queuedRow.children[0].classList.contains("queued-message-mark") &&
    queuedRow.children[1].textContent === "run this after your current answer" &&
    queuedRow.children[2].children.length === 3 &&
    queuedRow.children[2].children[0].getAttribute("aria-label") === "Steer" &&
    queuedRow.children[2].children[1].getAttribute("aria-label") === "Delete" &&
    queuedRow.children[2].children[2].getAttribute("aria-label") === "More queued-message actions" &&
    queuedRow.children.length === 3 &&
    queuedMore.getAttribute("aria-haspopup") === "menu" &&
    queuedMore.getAttribute("aria-expanded") === "false" &&
    queuedMore.getAttribute("aria-controls") === "queue-menu" &&
    queuedMenu.hidden === true,
  queuedRow.innerHTML,
);
elementFor("queue-list").onclick({ target: queuedMore });
check(
  "opened the queued message's actions as an unclipped accessible popup",
  queuedMenu.hidden === false &&
    queuedMore.getAttribute("aria-expanded") === "true" &&
    /id="queue-menu"[^>]*role="menu"/.test(shell) &&
    queuedMenu.children.every((button) => button.getAttribute("role") === "menuitem") &&
    queuedMenu.children.map((button) => button.textContent).join(" / ") ===
      "Move up / Move down / Edit / Use Steer for new messages" &&
    /\.queued-messages \{[^}]*overflow: hidden auto;/s.test(sheet) &&
    /\.queued-message-menu \{[^}]*position: fixed;/s.test(sheet) &&
    !/:has\(\.menu-open\)/.test(sheet),
  `${queuedMenu.outline()} / ${queuedMore.getAttribute("aria-expanded")}`,
);
check(
  "kept the saved Queue preference after sending",
  app.state.followUpBehavior === "queue",
  app.state.followUpBehavior,
);

elementFor("prompt").value = "an unsent draft";
await app.queueAction("edit", 0);
check(
  "kept an unsent draft when a queued message was edited",
  elementFor("prompt").value === "an unsent draft" &&
    app.state.pendingSends[0]?.prompt === "run this after your current answer",
  `${elementFor("prompt").value} / ${app.state.pendingSends[0]?.prompt}`,
);
elementFor("prompt").value = "";

await app.queueAction("steer", 0);
let runningMessage = projectCalls("steer_run").at(-1);
check(
  "let a queued message steer the active response",
  runningMessage?.[1]?.followUp === false && app.state.pendingSends.length === 0,
  JSON.stringify(runningMessage),
);

calls.length = 0;
elementFor("prompt").value = "change direction now";
app.updateSendState();
app.setFollowUpBehavior("steer");
elementFor("send").onclick({ detail: 1 });
await nextTick();
runningMessage = projectCalls("steer_run").at(-1);
check(
  "steered the active response when that choice was selected",
  runningMessage?.[1]?.followUp === false,
  JSON.stringify(runningMessage),
);

// The key beside the mark sends the other way, which is the whole point of
// carrying both: a message can be steered without moving the mark first.
calls.length = 0;
elementFor("prompt").value = "steer this one";
app.updateSendState();
await app.send(true);
await nextTick();
check(
  "queued with the alternate action when Steer was saved",
  projectCalls("steer_run").length === 0 && app.state.pendingSends[0]?.prompt === "steer this one",
  JSON.stringify({ pending: app.state.pendingSends, calls }),
);
app.state.pendingSends = [];
app.paintQueue();
calls.length = 0;
elementFor("prompt").value = "queue this one";
app.updateSendState();
app.setFollowUpBehavior("queue");
await app.send(true);
await nextTick();
runningMessage = projectCalls("steer_run").at(-1);
check(
  "steered with the alternate action when Queue was saved",
  runningMessage?.[1]?.followUp === false,
  JSON.stringify(runningMessage),
);
app.state.pendingSends = [];
app.setBusy();
app.setFollowUpBehavior("steer");
calls.length = 0;
elementFor("prompt").value = "queue from the keyboard";
app.updateSendState();
elementFor("prompt").fire("keydown", {
  key: "Enter",
  metaKey: true,
  preventDefault() {},
});
await nextTick();
check(
  "queued with Cmd/Ctrl+Enter from Codex's default send mode",
  projectCalls("steer_run").length === 0 &&
    app.state.pendingSends.at(-1)?.prompt === "queue from the keyboard",
  JSON.stringify({ pending: app.state.pendingSends, calls }),
);
app.state.pendingSends = [];
app.paintQueue();
elementFor("prompt").value = "";

// A response can finish between drawing Send and the app receiving the
// message. Codex keeps that prompt and starts it as the next turn; it must not
// report a successful queue operation and silently lose it.
calls.length = 0;
steerAccepted = false;
app.setFollowUpBehavior("steer");
elementFor("prompt").value = "do this in the next turn";
app.updateSendState();
elementFor("send").onclick({ detail: 1 });
await nextTick();
check(
  "kept a message rejected at the completion boundary",
  app.state.pendingSends[0]?.prompt === "do this in the next turn" &&
    projectCalls("send_prompt").length === 0,
  JSON.stringify({ pending: app.state.pendingSends, calls }),
);
elementFor("prompt").value = "and this one after it";
app.updateSendState();
elementFor("send").onclick({ detail: 1 });
await nextTick();
check(
  "kept concurrent rejected messages in submission order",
  app.state.pendingSends.map((pending) => pending.prompt).join(" | ") ===
    "do this in the next turn | and this one after it",
  JSON.stringify(app.state.pendingSends),
);
await emit("agent-end", { runId: 42 });
check(
  "started the first raced message as Codex's next turn",
  projectCalls("send_prompt").at(-1)?.[1]?.prompt === "do this in the next turn" &&
    app.state.pendingSends[0]?.prompt === "and this one after it",
  JSON.stringify(calls),
);
await emit("agent-end", { runId: 43 });
check(
  "started the next raced message only after the preceding turn",
  projectCalls("send_prompt").at(-1)?.[1]?.prompt === "and this one after it" &&
    app.state.pendingSends.length === 0,
  JSON.stringify(calls),
);
steerAccepted = true;
app.setIdle();
app.state.runId = null;

// The corner action is an ordinary button: the click it gets, whether the
// browser calls it a mouse click or a keyboard activation, sends the message.
calls.length = 0;
elementFor("prompt").value = "keep going";
app.setIdle();
app.updateSendState();
elementFor("send").onclick({ detail: 0 });
await nextTick();
const keyboardSend = calls.map(([name]) => name);
check("sent from a keyboard activation", keyboardSend.length > 0, JSON.stringify(calls));

calls.length = 0;
elementFor("prompt").value = "keep going";
app.setIdle();
app.updateSendState();
elementFor("send").onclick({ detail: 1 });
await nextTick();
check(
  "sent on the click a mouse produces as well",
  JSON.stringify(calls.map(([name]) => name)) === JSON.stringify(keyboardSend),
  JSON.stringify(calls),
);

calls.length = 0;
app.state.session = null;
elementFor("prompt").value = "send with one press";
app.setIdle();
app.updateSendState();
document.activeElement = elementFor("prompt");
const sendPress = press({ target: elementFor("send") });
document.fire("mousedown", sendPress);
document.fire("mouseup", press({ target: elementFor("send") }));
await nextTick();
check(
  "sent from one pointer press while the composer held focus",
  sendPress.refused === true &&
    projectCalls("send_prompt").length === 1 &&
    elementFor("prompt").value === "",
  `${sendPress.refused} / ${JSON.stringify(calls)}`,
);

calls.length = 0;
app.state.session = null;
elementFor("prompt").value = "just the once";
app.setIdle();
app.updateSendState();
elementFor("send").onclick({ detail: 1 });
await nextTick();
const sends = () => calls.filter(([name]) => name === "send_prompt");
check("sent once from one click", sends().length === 1, JSON.stringify(calls));
// A window with no thread on screen is starting one: sending `latest` would
// append this message to whichever thread was used last, which is not the
// thread the reader is looking at and not one the sidebar would gain.
check(
  "opened a thread of its own when the window had none",
  sends()[0]?.[1]?.session === "new",
  JSON.stringify(sends()[0]?.[1]),
);
app.state.session = "cafe0000cafe0000";
calls.length = 0;
elementFor("prompt").value = "carry on";
app.setIdle();
app.updateSendState();
elementFor("send").onclick({ detail: 0 });
await nextTick();
check(
  "kept sending into the thread on screen",
  sends()[0]?.[1]?.session === "cafe0000cafe0000",
  JSON.stringify(sends()[0]?.[1]),
);
app.state.session = null;

// ---------- the composer's own top row ----------

console.log("the composer's top row");
// What the row says about the folder a turn runs in: the branch it is on, where
// that was read from, and the window the thread's own tokens are counted against.
// None of it is a control — the branch is a fact about the folder — so what a
// check can drive is the read behind it and the ring's own painting.
const barProject = "/home/dev/Projects/oxide";
app.state.projects = [{ name: "oxide", path: barProject, registered: true }];
app.state.project = null;
app.state.session = null;
app.state.runSession = null;
app.state.sendView = null;
app.state.parked = null;
app.resetTranscript();
calls.length = 0;
await app.selectProject({ name: "oxide", path: barProject });
check(
  "named the branch of the folder that was opened",
  app.state.git?.branch === "main" &&
    el("git").hidden === false &&
    el("git-branch").textContent === "main" &&
    el("git").title === `On branch main\n${gitAnswer.root}` &&
    projectCalls("git_info").length > 0,
  `${JSON.stringify(app.state.git)} / ${el("git-branch").textContent} / ${el("git").title}`,
);
// A folder that is in no repository has no branch to name: the fact goes away
// rather than saying nothing, and the rest of the row — the folder and the ring —
// stays.
gitAnswer = { repo: false, root: "", branch: "", detached: "" };
await app.loadGit();
check(
  "hid the branch in a folder that is no repository",
  el("git").hidden === true &&
    el("git-branch").textContent === "" &&
    el("project-name").textContent === "oxide",
  `${el("git").hidden} / ${el("git-branch").textContent} / ${el("project-name").textContent}`,
);
// A read that failed leaves no chip behind either, rather than naming the branch
// the folder had a moment ago: the row says what it knows, and about this folder's
// repository it knows nothing.
gitError = "permission denied";
await app.loadGit();
check(
  "left no branch behind when the read failed",
  app.state.git === null && el("git").hidden === true && el("git-branch").textContent === "",
  `${JSON.stringify(app.state.git)} / ${el("git").hidden} / ${el("git-branch").textContent}`,
);
gitError = null;
// A detached HEAD has no branch at all: it is named by the commit it is on, and
// the tooltip says which of the two the chip is showing.
gitAnswer = { repo: true, root: barProject, branch: "", detached: "9cdea1c" };
await app.loadGit();
check(
  "named a detached HEAD by its commit",
  el("git").hidden === false &&
    el("git-branch").textContent === "9cdea1c" &&
    el("git").title === `HEAD is detached at 9cdea1c\n${barProject}`,
  `${el("git-branch").textContent} / ${el("git").title}`,
);
// A branch switched in a terminal reaches this window through nothing but the
// reader coming back to it, which is where the banner's own facts are read again.
gitAnswer = { repo: true, root: barProject, branch: "feat/desktop-bar", detached: "" };
calls.length = 0;
window.fire("focus");
await nextTick();
check(
  "read the branch again when the reader came back to the window",
  el("git-branch").textContent === "feat/desktop-bar" &&
    projectCalls("git_info").length === 1 &&
    projectCalls("git_info")[0][1].project === barProject,
  `${el("git-branch").textContent} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
// A turn is where the branch can change — the model runs git like any other
// command — so the bar is read again as the turn ends rather than left saying
// where the folder stood before it.
gitAnswer = { repo: true, root: barProject, branch: "fix/a-turn-switched-it", detached: "" };
calls.length = 0;
await emit("agent-end", { runId: 72, project: barProject });
await nextTick();
check(
  "read the branch again when a turn ended",
  el("git-branch").textContent === "fix/a-turn-switched-it" &&
    projectCalls("git_info").length === 1,
  `${el("git-branch").textContent} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
// The context reading: the arc is filled to the percent the totals are measured
// from — the newest request's own prompt over the window in force — the percent
// is spelled out beside it, and the tokens behind both are in its tooltip.
const beforeWindowCorrection = Object.fromEntries(["session", "contextWindow", "contextCorrection", "catalogWindow", "currentProvider", "currentModel", "changes"].map(key => [key, app.state[key]]));
const beforeWindowInfo = projectInfo;
projectInfo = { ...projectFacts(1050000), provider: "gateway", model: "A" };
app.state.session = "backend-window-test";
app.state.contextCorrection = null;
app.applyContextInfo(projectInfo);
app.setUsage({ input: 190000, output: 0, cost: 0, prompt: 190000 });
app.handleEvent({ type: "context_window", tokens: 200000, provider: "gateway", model: "A" });
check(
  "applied the backend's smaller window to the active context gauge",
  app.state.contextWindow === 200000 && el("context-percent").textContent === "95%" && el("context-ring").dataset.level === "high",
  `${app.state.contextWindow} / ${el("context-percent").textContent}`,
);
app.parkThread();
const parkedWindow = app.threads.get("s:backend-window-test");
check("kept the thread's corrected context window with its transcript",
  parkedWindow.contextWindow === 200000 && parkedWindow.contextCorrection.model === "A",
  JSON.stringify(parkedWindow.contextCorrection));
app.state.session = "another-thread";
app.state.contextCorrection = null;
app.state.contextWindow = 0;
app.applyContextInfo({ ...projectInfo, contextWindow: 128000 });
app.handleEvent({ type: "context_window", tokens: 200000, provider: "gateway", model: "A" });
check(
  "kept another thread's corrected window off the thread being read",
  app.state.contextWindow === 128000 && parkedWindow.contextWindow === 200000,
  `${app.state.contextWindow} / ${parkedWindow.contextWindow}`,
);
app.state.session = "backend-window-test";
app.restoreThread(parkedWindow);
await app.loadInfo();
await app.refreshContextWindow();
check("preserved the restored correction through full and background info refreshes",
  app.state.contextWindow === 200000 && el("context-percent").textContent === "95%",
  `${app.state.contextWindow} / ${el("context-percent").textContent}`);
const correctedTab = app.activeChatTab();
const beforeCorrectedTab = { snapshot: correctedTab.snapshot, title: correctedTab.title, session: correctedTab.session };
app.captureChatTab();
await app.newChatTab();
const otherWindowTab = app.activeChatTab();
await app.activateChatTab(correctedTab.id);
check("kept a corrected window through real tab navigation and its info reload",
  app.state.contextWindow === 200000 && el("context-percent").textContent === "95%",
  `${app.state.contextWindow} / ${el("context-percent").textContent}`);
await app.closeChatTab(otherWindowTab.id);
app.parkThread();
app.state.session = "model-change-test";
projectInfo = { ...projectInfo, model: "B", contextWindow: 128000 };
await app.loadInfo();
app.state.session = "backend-window-test";
app.restoreThread(parkedWindow);
await app.loadInfo();
check("ignored a parked correction after the selected model changed",
  app.state.contextWindow === 128000, String(app.state.contextWindow));
projectInfo = { ...projectInfo, model: "A", provider: "other-gateway", contextWindow: 256000 };
await app.loadInfo();
check("ignored a correction from another provider even with the same model name",
  app.state.contextWindow === 256000, String(app.state.contextWindow));
projectInfo = { ...projectInfo, provider: "gateway", contextWindow: 1050000 };
await app.loadInfo();
check("reused the thread's correction when its originating model returned",
  app.state.contextWindow === 200000, String(app.state.contextWindow));
const billedBefore = app.state.usage;
app.handleEvent({ type: "usage", usage: { input: 221000, output: 300, contextTokens: 111000 } });
check("kept cumulative billing distinct from the live request's context reading",
  app.state.usage.prompt === 111000 && app.state.usage.input === (billedBefore?.input || 0) + 221000,
  JSON.stringify(app.state.usage));
Object.assign(correctedTab, beforeCorrectedTab);
projectInfo = beforeWindowInfo;
Object.assign(app.state, beforeWindowCorrection);
app.state.contextWindow = app.state.catalogWindow = 128000;
const ringFill = () => {
  const [filled, whole] = String(el("context-ring-fill").getAttribute("stroke-dasharray"))
    .split(" ")
    .map(Number);
  return (filled / whole) * 100;
};
app.setUsage({ input: 30000, output: 40, cost: 0.01, prompt: 30000 });
check(
  "filled the ring to the percent it spells out inside the arc",
  el("usage").textContent === "↑30k ↓40 $0.010" &&
    el("context-ring").hidden === false &&
    Math.round(ringFill()) === 23 &&
    el("context-percent").textContent === "23%" &&
    el("context-ring").title === "23% · 30k/128k" &&
    el("context-ring").dataset.level === "ok" &&
    el("context-ring").getAttribute("aria-label") === "context window: 23% · 30k/128k",
  `${el("usage").textContent} / ${el("context-percent").textContent} / ${el("context-ring-fill").getAttribute("stroke-dasharray")} / ${el("context-ring").title}`,
);
// The arc escalates through the same two thresholds the terminal's footer and
// the panel's own gauge color by, so the color reads the same in all three.
app.setUsage({ input: 130000, output: 40, prompt: 100000 });
const warned = el("context-ring").dataset.level;
app.setUsage({ input: 250000, output: 40, prompt: 120000 });
const high = el("context-ring").dataset.level;
check(
  "escalated the ring at the same two thresholds as the other front-ends",
  warned === "warn" && high === "high" && Math.round(ringFill()) === 94,
  `${warned} / ${high} / ${ringFill().toFixed(1)}`,
);
// A thread that has spent nothing yet has no percentage: the ring is drawn empty,
// nothing is spelled out beside it, and the tooltip names the window it would be
// measured against.
app.setUsage({});
check(
  "drew an empty ring for a window nothing has been counted against",
  el("context-ring").hidden === false &&
    Math.round(ringFill()) === 0 &&
    el("context-percent").textContent === "" &&
    el("context-ring").dataset.level === "ok" &&
    el("context-ring").title === "No request yet · 128k window",
  `${ringFill()} / ${el("context-percent").textContent} / ${el("context-ring").title}`,
);
// A thread opened again draws its ring from the request it was last run with,
// which the core hands over beside the thread's totals: an empty ring would say
// the conversation had spent nothing when it had spent most of its window.
sessionUsage = {
  input: 120,
  output: 30,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0.01,
  cacheHitRate: null,
  messageCount: 2,
  contextTokens: 64000,
};
app.state.session = null;
await app.openSession({ id: "a1b2c3d4", cwd: barProject, name: "the bar" });
check(
  "drew the context reading from what the thread was last run with",
  el("context-ring").hidden === false &&
    Math.round(ringFill()) === 50 &&
    el("usage").textContent === "↑120 ↓30 $0.010" &&
    el("context-percent").textContent === "50%" &&
    el("context-ring").title === "50% · 64k/128k",
  `${el("usage").textContent} / ${el("context-percent").textContent} / ${el("context-ring-fill").getAttribute("stroke-dasharray")} / ${el("context-ring").title}`,
);
sessionUsage.contextTokens = 178439;
sessionContextLimits = [{ provider: "gateway", model: "A", window: 200000 }];
app.applyContextInfo({ provider: "gateway", model: "A", contextWindow: 1050000 });
app.state.session = null;
await app.openSession({ id: "stored-backend-limit", cwd: barProject, name: "saved limit" });
check("restored the backend-reported window when reopening a stored thread",
  app.state.contextWindow === 200000 && el("context-percent").textContent === "89%",
  `${app.state.contextWindow} / ${el("context-percent").textContent}`);
app.applyContextInfo({ provider: "gateway", model: "A", contextWindow: 1050000 });
check("kept the saved backend limit after catalog refresh", app.state.contextWindow === 200000);
app.applyContextInfo({ provider: "other-gateway", model: "A", contextWindow: 1050000 });
check("scoped a saved backend limit to its provider", app.state.contextWindow === 1050000);
app.applyContextInfo({ provider: "gateway", model: "B", contextWindow: 1050000 });
check("scoped a saved backend limit to its model", app.state.contextWindow === 1050000);
sessionContextLimits = [];
app.state.contextLimits = [];
app.applyContextInfo(projectFacts(128000));
app.setUsage({ prompt: 128000 });
check("fit 100 percent inside the context ring",
  el("context-percent").textContent === "100%" && Math.round(ringFill()) === 100 &&
    /#context-percent \{[^}]*position: absolute;[^}]*inset: 0;[^}]*font-size: 8px;/s.test(sheet),
  el("context-percent").textContent);
sessionUsage = null;
// The line counts the chat, the way the terminal footer counts it: each step is
// added to the last rather than replacing it, so a long run reads as one
// conversation. The prompt stays the step's own — that is the context the request
// was sent with, and the one number a total cannot carry — and a step that read
// no cache keeps the rate the warm one reported, the same rule
// `UsageTotals::cache_hit_rate` follows.
app.setUsage({});
app.handleEvent({
  type: "usage",
  usage: { input: 1000, output: 20, cacheRead: 3000, cacheWrite: 0, cost: 0.001 },
});
app.handleEvent({ type: "usage", usage: { input: 500, output: 10, cost: 0.002 } });
check(
  "counted the chat the way the terminal footer counts it",
  app.state.usage.input === 1500 &&
    app.state.usage.output === 30 &&
    app.state.usage.cacheRead === 3000 &&
    app.state.usage.cacheWrite === 0 &&
    Math.abs(app.state.usage.cost - 0.003) < 1e-9 &&
    app.state.usage.prompt === 500 &&
    app.state.usage.cacheHitRate === 75 &&
    el("usage").textContent === "↑1.5k ↓30 R3.0k CH75.0% $0.003",
  `${JSON.stringify(app.state.usage)} / ${el("usage").textContent}`,
);
// The tokens are abbreviated the way the CLI's own footer abbreviates them — 999
// stays itself, then `1.2k`, `123k`, `1.2M`, `66M` — so a number reads the same
// here as it does in the terminal.
app.setUsage({
  input: 999,
  output: 164817,
  cacheRead: 66249728,
  cacheWrite: 1234,
  cost: 0,
  prompt: 96,
  cacheHitRate: 45.04,
});
check(
  "shortened the numbers the way the terminal's own footer does",
  el("usage").textContent === "↑999 ↓165k R66M W1.2k CH45.0%",
  el("usage").textContent,
);
// A plan rather than a metered key: the spend is what the plan would have
// billed, which the terminal footer marks ` (sub)`.
app.state.subscription = true;
app.setUsage({ input: 10, cost: 0, prompt: 10 });
check(
  "marked the spend of a plan the way the terminal footer does",
  el("usage").textContent === "↑10 $0.000 (sub)",
  el("usage").textContent,
);
app.state.subscription = false;
// The window a ring measures against belongs to the folder on screen: switching
// folders drops it, so the thread the new folder opens is not labeled with the
// window of the folder just left — and shows no window at all until that folder's
// own facts arrive.
app.state.contextWindow = 128000;
app.state.session = null;
projectInfo = null;
await app.selectProject({ name: "elsewhere", path: "/tmp/elsewhere" });
check(
  "dropped the window of the folder being left",
  app.state.contextWindow === 0 &&
    el("context-ring").title === "No request yet" &&
    el("context-percent").textContent === "" &&
    Math.round(ringFill()) === 0,
  `${app.state.contextWindow} / ${el("context-percent").textContent} / ${el("context-ring").title}`,
);
// Nothing is open, so there is no branch to name, no turn to place and no window
// to measure a request against: the chip that takes a folder is the whole row, and
// it is the reader's to act on rather than a value among others.
app.clearSelectedProject();
check(
  "left the folder chip alone on the row with nothing open",
  el("context-ring").hidden === true &&
    el("context-percent").textContent === "" &&
    el("git").hidden === true &&
    el("project-name").textContent === "Choose a project" &&
    el("project").classList.contains("unset") &&
    !el("project").classList.contains("empty"),
  `${el("context-ring").hidden} / ${el("git").hidden} / ${el("project-name").textContent} / ${el("project").className}`,
);

// ---------- the window's own status ----------

console.log("the status badge");
// The status is a badge rather than a sentence: an icon for the state with the
// words beside it when there are words to read. The idle placeholder is the icon
// alone, with the word in its tooltip — which is what the terminal's footer says
// by saying nothing while nothing is happening — a turn running is the spinner,
// and a failure wears the triangle in the error color with its words still there
// to read.
app.setStatus("Ready");
check(
  "consolidated the idle status into the action without a separate dot",
  el("status").dataset.level === "info" &&
    el("send").dataset.level === "info" &&
    el("status").hidden === true &&
    el("status-text").hidden === true &&
    el("status-text").textContent === "Ready" &&
    el("status").title === "Ready" &&
    el("status").getAttribute("aria-label") === "Ready",
  `${el("status").dataset.level} / ${el("status-text").hidden} / ${el("status").title}`,
);
app.setBusy();
check(
  "kept Stop icon-only while running",
  el("status").dataset.level === "busy" &&
    el("stop").dataset.level === "busy" &&
    el("status").hidden === true &&
    el("stop").title.startsWith("Stop the running turn"),
  `${el("status").dataset.level} / ${el("status").hidden} / ${el("stop").title}`,
);
app.setIdle();
// The transcript's clock is where a running turn is read, with the total it has
// taken; the composer saying `Working…` beside it would be the same fact twice,
// so the word is silence here even when it is left over from another thread.
app.setStatus("Working\u2026");
check(
  "left the running turn's word to the transcript clock",
  el("status").hidden === true &&
    el("status-text").hidden === true &&
    el("stop").title === "Stop the running turn",
  `${el("status").hidden} / ${el("status-text").hidden} / ${el("stop").title}`,
);
app.setStatus("Queued as the next turn.");
check(
  "kept the words of a status that has them",
  el("status").dataset.level === "info" &&
    el("send").dataset.level === "info" &&
    el("status-text").hidden === false &&
    el("status-text").textContent === "Queued as the next turn.",
  `${el("status").dataset.level} / ${el("status-text").hidden} / ${el("status-text").textContent}`,
);
const heldThreads = threads;
threadsError = "permission denied";
await app.loadSessions();
check(
  "reported a listing failure without changing the send status",
  el("status").dataset.level === "info" &&
    el("send").dataset.level === "info" &&
    toastText() === "Failed to load threads: Error: permission denied" &&
    status() === "Queued as the next turn.",
  `${el("status").dataset.level} / ${el("status-text").textContent}`,
);
threadsError = null;
threads = heldThreads;
await app.loadSessions();
app.setStatus("Ready");

// The desktop links the same core directly. When that core rejects an
// output-limited response, its retry event removes every live fragment before
// the replacement response starts; a partial answer cannot remain beside the
// fresh one, and a partial tool call is never emitted by the core at all.
console.log("streaming response redraws");
el("transcript").innerHTML = "";
app.state.currentAssistant = null;
const streamDelta = (delta) => app.handleEvent({
  type: "message_update", assistantMessageEvent: { type: "text_delta", delta },
});
streamDelta("First");
const streamingBody = app.state.currentAssistant.body;
streamDelta(" second");
streamDelta(" third");
check("coalesced text fragments until the next frame", streamingBody.innerHTML === "<p>First</p>");
await nextTick();
check("painted all coalesced fragments", streamingBody.innerHTML === "<p>First second third</p>");
streamDelta(" before tool");
const streamTool = app.startTool("read", '{"path":"file"}');
check("flushed commentary before its tool", streamingBody.innerHTML === "<p>First second third before tool</p>");
app.finishTool(streamTool, "done");
app.handleEvent({ type: "thinking_done" });
el("transcript").innerHTML = "";

const liveCommand = app.startTool("bash", '{"command":"cargo test"}');
const liveChunk = (partialResult) => app.handleEvent({ type: "tool_execution_update", toolName: "bash", partialResult });
liveChunk("one");
check("buffered output while a running group was closed", !liveCommand.pre.textContent);
liveCommand.activity.head.onclick();
check("exposed buffered command output on expansion", !liveCommand.pre.hidden && liveCommand.pre.textContent === "one");
liveChunk(" two");
liveChunk(" three");
check("held command fragments until the frame", liveCommand.pre.textContent === "one");
await nextTick();
check("painted all buffered command fragments", liveCommand.pre.textContent === "one two three");
liveChunk(" pending");
app.handleEvent({ type: "tool_execution_end", toolName: "bash", result: "complete" });
await nextTick();
check("kept the final command output over a pending paint", liveCommand.pre.textContent === "complete");

console.log("an output-limited desktop response");
el("transcript").innerHTML = "";
app.state.session = "retry-thread";
app.state.runSession = "retry-thread";
app.state.runId = 61;
app.setBusy();
app.handleEvent({
  type: "message_update",
  runId: 61,
  assistantMessageEvent: { type: "thinking_delta", delta: "unfinished reasoning" },
});
app.handleEvent({
  type: "message_update",
  runId: 61,
  assistantMessageEvent: { type: "text_delta", delta: "unfinished answer" },
});
check(
  "painted the attempt while it was streaming",
  /unfinished reasoning/.test(el("transcript").outline()) &&
    /unfinished answer/.test(el("transcript").outline()),
  el("transcript").outline(),
);
app.handleEvent({
  type: "message_update",
  runId: 61,
  assistantMessageEvent: { type: "text_delta", delta: " pending redraw" },
});
app.handleEvent({ type: "auto_retry_start", runId: 61, attempt: 1, maxAttempts: 3, delayMs: 500 });
await nextTick();
check(
  "discarded the output-limited desktop attempt before retrying",
  !/unfinished/.test(el("transcript").outline()) &&
    app.state.currentAssistant === null &&
    app.state.currentThinking === null &&
    status() === "Retrying (1/3)…",
  `${el("transcript").outline()} / ${status()}`,
);
app.handleEvent({
  type: "message_update",
  runId: 61,
  assistantMessageEvent: { type: "text_delta", delta: "complete replacement" },
});
check(
  "painted only the desktop retry's complete replacement",
  el("transcript").querySelectorAll(".assistant").length === 1 &&
    /complete replacement/.test(el("transcript").outline()) &&
    !/unfinished/.test(el("transcript").outline()),
  el("transcript").outline(),
);
app.handleEvent({ type: "message_phase", runId: 61, phase: "final_answer" });
check(
  "marked the replacement as Codex's final answer",
  app.state.currentAssistant?.phase === "final_answer" &&
    app.state.currentAssistant?.wrap.classList.contains("final_answer"),
  el("transcript").outline(),
);
app.handleEvent({ type: "thinking_done", runId: 61 });
const phaseChildren = el("transcript").children.length;
app.handleEvent({ type: "message_phase", runId: 61, phase: "final_answer" });
check("held an early phase without an empty assistant bubble",
  app.state.currentAssistant === null && el("transcript").children.length === phaseChildren);
app.handleEvent({ type: "message_update", runId: 61,
  assistantMessageEvent: { type: "text_delta", delta: "A buffered final answer." } });
check("applied a phase received before the first text delta",
  app.state.currentAssistant?.phase === "final_answer" &&
  app.state.currentAssistant?.wrap.classList.contains("final_answer"));
app.handleEvent({ type: "thinking_done", runId: 61 });
app.handleEvent({ type: "message_update", runId: 61,
  assistantMessageEvent: { type: "text_delta", delta: "A new step's progress." } });
check("reset the phase at the next step boundary",
  app.state.currentAssistant?.phase === "commentary");
app.handleEvent({ type: "thinking_done", runId: 61 });
app.setIdle();
app.setStatus("Ready");
app.state.session = null;
el("transcript").innerHTML = "";

// ---------- a turn running in another thread ----------

console.log("reading another thread while a turn runs");
// A turn belongs to the thread it started in, and the reader may open another
// conversation — or send in it — while that one works: each thread keeps its own
// run, queue, transcript and totals, so the corner button always acts on the
// conversation in the composer rather than on whichever turn the window holds.
check(
  "shipped the header's strip inside the topbar, over the thread's own title",
  shellAt('id="thread-title"') < shellAt('id="run-banner"') &&
    shellAt('id="run-banner"') < shellAt('id="transcript"') &&
    /id="run-banner"[^>]*hidden/.test(shell) &&
    /id="run-banner-text"/.test(shell),
  shell.slice(shellAt('class="topbar"'), shellAt('id="transcript"')),
);
const runningThread = {
  id: "bb22cc33",
  name: "Rename oxide update",
  cwd: "/home/dev/Projects/oxide",
  created_at: 2,
  modified_at: Math.floor(Date.now() / 1000),
  message_count: 1,
  preview: "rename the update command",
};
// The thread the reader moves to: a stored one in the same folder, so opening it
// is the read-only review a run in another thread has to allow.
const readThread = existing[0];
app.state.projects = [{ name: "oxide", path: "/home/dev/Projects/oxide", registered: true }];
app.state.project = "/home/dev/Projects/oxide";
app.state.projectName = "oxide";
threads = [runningThread, readThread];
await app.loadSessions();
app.setIdle();
// A clean slate for the scenario: every thread a previous check held is idle, so
// the run ids and events below name this one thread and nothing else.
for (const record of app.threads.values()) {
  record.runId = null;
  record.busy = false;
  record.unread = false;
}
app.state.changes = [];
app.state.session = runningThread.id;
app.threads.delete(`s:${runningThread.id}`);
el("transcript").innerHTML = "";
const runA = app.visibleThread();
runA.runProject = "/home/dev/Projects/oxide";
runA.runTitle = "Rename oxide update";
runA.busy = true;
runA.runId = 962;
app.setBusy();
await emit("agent-start", { runId: 962, sessionId: runningThread.id, title: "Rename oxide update" });
const runningThreadEdit = app.startTool("edit", JSON.stringify({ path: "src/running.rs" }));
app.finishTool(runningThreadEdit, "Updated src/running.rs.", {
  diff: { path: "src/running.rs", text: "+      1  running" },
});
check(
  "used the compact running chrome in the thread that owns the turn",
  document.body.classList.contains("running") && elementFor("live-changes").hidden === false,
  `${document.body.className} / ${elementFor("live-changes").hidden}`,
);
await app.openSession(readThread);
check(
  "said where the running turn is while another thread was on screen",
  app.state.session === readThread.id &&
    app.state.busy === false &&
    app.turnInThread(runningThread.id) === true &&
    elementFor("run-banner").hidden === false &&
    elementFor("run-banner-text").textContent === "A turn is running in “Rename oxide update”" &&
    elementFor("run-banner").title === "Open “Rename oxide update”",
  `${app.state.session} / ${app.state.busy} / ${elementFor("run-banner").hidden} / ${elementFor("run-banner-text").textContent}`,
);
check(
  "restored the full composer and hid another thread's live changes",
  !document.body.classList.contains("running") && elementFor("live-changes").hidden === true,
  `${document.body.className} / ${elementFor("live-changes").hidden}`,
);
check(
  "left the transcript on the thread the reader had opened",
  elementFor("thread-title").textContent === "Fix the flaky test",
  elementFor("thread-title").textContent,
);
// The sidebar says which row is the one still being written, wherever the reader
// is: the transcript may be another conversation's, so this is what names the run.
await app.renderProjectsTree();
const runningRow = () =>
  elementFor("projects-tree")
    .querySelectorAll(".session-item")
    .find((row) => String(row.className).includes("running"));
check(
  "marked the running thread's row while another thread was on screen",
  Boolean(runningRow()) &&
    Boolean(runningRow().querySelector(".spinner")) &&
    String(runningRow().querySelector(".session-actions")?.className).includes("has-run") &&
    !String(runningRow().className).includes("active"),
  elementFor("projects-tree").outline(),
);
const runningTreeRow = runningRow();
const runningTreeName = runningTreeRow.querySelector(".name");
runningTreeName.clientWidth = 200;
runningTreeName.scrollWidth = 320;
runningTreeName.getBoundingClientRect = () => ({ right: 220 });
runningTreeRow.querySelector(".row-pin").getBoundingClientRect = () => ({ left: 204, width: 20 });
runningTreeRow.querySelector(".row-archive").getBoundingClientRect = () => ({ left: 0, width: 0 });
runningTreeRow.querySelector(".session-run").getBoundingClientRect = () => ({ left: 226, width: 12 });
runningTreeRow.querySelectorAll = (selector) =>
  runningTreeRow.descendants().filter((node) => node.matches(selector));
runningTreeRow.fire("mouseenter", {});
check(
  "scrolled the running title to its own spinner without reserving hidden action controls",
  runningTreeName.style.getPropertyValue("--title-shift") === "-120px",
  runningTreeName.style.getPropertyValue("--title-shift"),
);
runningTreeRow.fire("mouseleave", {});
delete runningTreeRow.querySelectorAll;
app.renderSessions();
check(
  "marked it in the project's own thread list too",
  elementFor("sessions-list")
    .querySelectorAll(".session-row")
    .some((row) => String(row.className).includes("running")),
  elementFor("sessions-list").outline(),
);
// A mark a stylesheet never styles is a row that says nothing, and the two
// listings put it in different places: in the tree's action strip, and on the
// line of the title it belongs to rather than at the row's far edge.
check(
  "styled the running-thread mark in both listings",
  /\.session-item \.session-run \{[^}]*display:\s*flex/.test(sheet) &&
    /\.session-row \.session-run \{[^}]*align-self:\s*flex-start/.test(sheet) &&
    /\.session-item \.session-run \.spinner \{ border-color: var\(--dim\); border-top-color: transparent; \}/.test(sheet) &&
    /\.session-row \.session-run \.spinner \{ border-color: var\(--accent\); border-top-color: transparent; \}/.test(sheet),
  (sheet.match(/\.session-(?:item|row) \.session-run \{[^}]*\}/g) || []).join(" "),
);
// One conversation's reply is not painted into another's transcript, which is
// what being able to read one while the other runs depends on.
await emit("agent-event", { type: "session_title", runId: 962, title: "Diagnose private GitHub links" });
check(
  "replaced the provisional title for a running thread",
  runA.runTitle === "Diagnose private GitHub links" &&
    elementFor("run-banner-text").textContent === "A turn is running in “Diagnose private GitHub links”",
  `${runA.runTitle} / ${elementFor("run-banner-text").textContent}`,
);
// The rest of this scenario asserts the fixture's original label in notices;
// put it back after isolating the metadata-event behavior above.
runA.runTitle = "Rename oxide update";
app.updateRunBanner();
await emit("agent-event", {
  type: "message_update",
  runId: 962,
  assistantMessageEvent: { type: "text_delta", delta: "half a reply" },
});
check(
  "painted nothing of the run's reply into the thread being read",
  el("transcript").outline() === "",
  el("transcript").outline(),
);
// A background run's own reading is its thread's, not the window's: the status
// line under the composer describes the conversation being read, so a step in
// another one is not written there.
await emit("agent-event", { type: "compaction", runId: 962, summarized: 12 });
check(
  "left the window's status on the thread being read",
  status() !== "Compacted 12 earlier messages",
  status(),
);
// This is the point of one run per conversation: the composer in the thread on
// screen sends, and that message is a turn of its own rather than a steer into
// the other thread's run.
elementFor("prompt").value = "carry on here";
app.updateSendState();
check(
  "offered Send in a thread the other turn was not running in",
  elementFor("send").hidden === false &&
    elementFor("stop").hidden === true &&
    elementFor("send").title === "Send",
  `send ${elementFor("send").hidden} / stop ${elementFor("stop").hidden} / ${elementFor("send").title}`,
);
calls.length = 0;
await app.stop();
check(
  "left the other thread's turn running when Stop was asked of this one",
  !calls.some(([name]) => name === "cancel_run") && app.turnInThread(runningThread.id) === true,
  JSON.stringify(calls.map(([name]) => name)),
);
const readRun = app.visibleThread();
calls.length = 0;
elementFor("send").onclick({ detail: 1 });
await nextTick();
const readRunId = readRun.runId;
check(
  "sent in the thread on screen while another thread was working",
  calls.some(([name]) => name === "send_prompt") &&
    !calls.some(([name]) => name === "steer_run") &&
    app.state.session === readThread.id &&
    app.turnInThread(runningThread.id) === true,
  `${JSON.stringify(calls.map(([name]) => name))} / ${app.state.session}`,
);
app.setIdle();
runA.busy = true;
runA.runId = 962;
await emit("agent-start", { runId: readRunId, sessionId: readThread.id });
await nextTick();
// The header's strip is the way back: it opens the thread the run is in and hands
// back the transcript it has been painting into all along, rather than reading a
// store that is a step behind a reply still streaming into it.
calls.length = 0;
el("run-banner").click();
await nextTick();
check(
  "opened the running thread from the header's own strip",
  app.state.session === runningThread.id &&
    !calls.some(([name]) => name === "session_messages") &&
    /half a reply/.test(el("transcript").outline()) &&
    elementFor("run-banner").hidden === true,
  `${app.state.session} / ${JSON.stringify(calls.map(([name]) => name))} / ${el("transcript").outline()}`,
);
check(
  "handed the composer back to the thread the turn is in",
  elementFor("send").hidden === true &&
    elementFor("stop").hidden === false &&
    document.body.classList.contains("running"),
  `send ${elementFor("send").hidden} / stop ${elementFor("stop").hidden} / ${document.body.className}`,
);
calls.length = 0;
await emit("agent-event", {
  type: "message_update",
  runId: 962,
  assistantMessageEvent: { type: "text_delta", delta: "the rest of the reply" },
});
await nextTick();
check(
  "painted the run's own output once the reader was back in its thread",
  /half a reply/.test(el("transcript").outline()) &&
    /the rest of the reply/.test(el("transcript").outline()),
  el("transcript").outline(),
);
// The run goes on counting its turn while the reader is elsewhere, and what it
// counts belongs to the thread it is in: the footer under another conversation
// keeps that conversation's own totals, and the run's wait with its thread.
await app.openSession(readThread);
await emit("agent-event", {
  type: "usage",
  runId: 962,
  usage: { input: 4000, output: 120, cacheRead: 0, cacheWrite: 0, cost: 0.02 },
});
check(
  "left the footer on the thread being read while the run counted its own",
  app.state.usage?.input !== 4000 &&
    runA.usage?.input === 4000 &&
    !/↑4k/.test(el("usage").textContent),
  `${app.state.usage?.input} / ${runA.usage?.input} / ${el("usage").textContent}`,
);
// A visit to a third thread mid-run drops the pointers into the transcript on
// screen, which is not the run's own: the bubble its next delta extends is the
// one in its own transcript, so the reply stays a single bubble there.
await app.openSession(existing[1]);
el("run-banner").click();
await nextTick();
await emit("agent-event", {
  type: "message_update",
  runId: 962,
  assistantMessageEvent: { type: "text_delta", delta: " and no more" },
});
await nextTick();
check(
  "kept the run's reply in the one bubble it was streaming into",
  el("transcript").querySelectorAll(".assistant").length === 1 &&
    (el("transcript").outline().match(/half a reply/g) || []).length === 1 &&
    /the rest of the reply and no more/.test(el("transcript").outline()),
  `${el("transcript").querySelectorAll(".assistant").length} / ${el("transcript").outline()}`,
);
check(
  "took the run's own totals back with its thread",
  app.state.usage?.input === 4000,
  String(app.state.usage?.input),
);
check(
  "left assistant prose unsigned the way DeepSeek Harness does",
  el("transcript").querySelectorAll(".assistant")[0].querySelector(".label") === null,
  el("transcript").querySelectorAll(".assistant")[0].outline(),
);
// A turn that ends while the reader is elsewhere really did change those files,
// so its card lands in the transcript the run has been painting into — kept for
// the thread that changed them rather than dropped or shown under another
// conversation's reply — and the strip names that thread, now as one whose turn
// has finished.
await app.openSession(readThread);
el("transcript").innerHTML = "";
app.visibleThread().clock = null;
await emit("agent-end", {
  runId: 962,
  sessionId: runningThread.id,
  project: "/home/dev/Projects/oxide",
  after: "turn-62",
  changes: {
    files: [{ path: "src/turn.rs", status: "modified", added: 4, removed: 1 }],
    added: 4,
    removed: 1,
  },
});
check(
  "kept a finished turn's card for the thread it was not shown on",
  el("transcript").outline() === "" &&
    runA.node?.querySelector(".turn-change-row")?.title.startsWith("src/turn.rs"),
  `${el("transcript").outline()} / ${runA.node?.outline()}`,
);
check(
  "said a finished turn was waiting in the thread it belonged to",
  elementFor("run-banner").hidden === false &&
    elementFor("run-banner-text").textContent === "A turn finished in “Rename oxide update”",
  `${elementFor("run-banner").hidden} / ${elementFor("run-banner-text").textContent}`,
);
await app.openSession(runningThread);
await nextTick();
check(
  "painted that card when the thread it belongs to was opened",
  el("transcript").querySelector(".turn-change-row")?.title.startsWith("src/turn.rs") &&
    /half a reply/.test(el("transcript").outline()),
  `${elementFor("run-banner").hidden} / ${el("transcript").outline()}`,
);
// The thread a turn is writing to is not one the ✕ may take away, even while the
// reader is looking at another conversation: the run appends to that file as it
// works, which is why the delete is refused wherever the reader is.
runA.busy = true;
runA.runId = 63;
app.state.session = readThread.id;
app.setIdle();
runA.busy = true;
runA.runId = 63;
calls.length = 0;
const removal = app.archiveSession({ ...runningThread });
await nextTick();
check(
  "refused to archive the thread the turn is running in from another thread",
  !calls.some(([name]) => name === "delete_session") &&
    /stop it before archiving/.test(toastText()) &&
    app.state.session === readThread.id &&
    elementFor("confirm-modal").hidden === true,
  `${JSON.stringify(calls.map(([name]) => name))} / ${status()} / ${elementFor("confirm-modal").hidden}`,
);
if (elementFor("confirm-modal").hidden === false) elementFor("confirm-cancel").onclick();
await removal;
runA.busy = false;
runA.runId = null;
// A run that starts while the reader is moving: the message is this thread's, so
// the turn it creates stays here even after the reader opens another
// conversation — the strip names it, and its reply waits in its own transcript.
app.state.changes = [];
app.state.session = readThread.id;
app.setIdle();
app.state.session = null;
app.activeChatTab().draftKey = undefined;
el("transcript").innerHTML = "";
elementFor("prompt").value = "start one here";
const startedThread = app.visibleThread();
await app.send(false);
const startedRunId = startedThread.runId;
await app.openSession(existing[1]);
await emit("agent-start", { runId: startedRunId, sessionId: "cc33dd44", title: "A thread of its own" });
check(
  "left the reader in the thread they had opened when a run started",
  app.state.session === existing[1].id &&
    startedThread.key.startsWith("draft:") === false &&
    startedThread.session === "cc33dd44" &&
    elementFor("run-banner-text").textContent === "A turn is running in “A thread of its own”",
  `${app.state.session} / ${elementFor("run-banner-text").textContent}`,
);
await emit("agent-event", {
  type: "message_update",
  runId: startedRunId,
  assistantMessageEvent: { type: "text_delta", delta: "a first step" },
});
check(
  "painted none of a run started elsewhere into the thread being read",
  el("transcript").outline() === "" &&
    /start one here/.test(startedThread.node?.outline() || "") &&
    /a first step/.test(startedThread.node?.outline() || ""),
  `${el("transcript").outline()} / ${startedThread.node?.outline()}`,
);
// The row standing in for that thread is a way back to it, the same as the
// header's strip: it was started in the reader's own thread, so the store has not
// listed it yet and the window switches to it itself.
await app.renderProjectsTree();
const standIn = elementFor("projects-tree")
  .querySelectorAll(".session-item")
  .find((row) => /A thread of its own/.test(row.outline()));
calls.length = 0;
standIn.onclick(press({ target: standIn }));
await nextTick();
check(
  "opened the running thread from its own row in the tree",
  !calls.some(([name]) => name === "session_messages") &&
    /a first step/.test(el("transcript").outline()) &&
    elementFor("run-banner").hidden === true,
  `${JSON.stringify(calls.map(([name]) => name))} / ${el("transcript").outline()}`,
);
app.setIdle();
app.state.changes = [];
app.state.session = null;
startedThread.busy = false;
startedThread.runId = null;
startedThread.unread = false;
projectInfo = null;
threads = existing;
el("transcript").innerHTML = "";

console.log("a thread that is not stored yet");
// `all_sessions` lists what is on disk, and a thread that was just started has
// not written its first entry: every listing — the sidebar's tree, its count for
// the project and the sessions list — stands it in until the store catches up.
app.setIdle();
app.state.projects = [{ name: "oxide", path: "/tmp/oxide", registered: false }];
app.state.project = "/tmp/oxide";
app.state.projectName = "oxide";
threads = [
  {
    id: "1111111111111111",
    name: "An older thread",
    cwd: "/tmp/oxide",
    created_at: 1,
    modified_at: 2,
    message_count: 4,
    preview: "",
    path: "/tmp/sessions/older.jsonl",
  },
];
app.state.session = "6f3031b2beef";
// The run's own thread and folder, held apart from the ones on screen — the two
// things `startPrompt` records before the turn reports itself.
app.state.sendView = { session: "6f3031b2beef" };
app.state.runProject = "/tmp/oxide";
// The turn that started this thread named it, which is where the window gets a
// title for a thread the store has not written yet.
await emit("agent-start", { runId: 70, sessionId: "6f3031b2beef", title: "Fix the sidebar" });
await app.renderProjectsTree();
const tree = elementFor("projects-tree").outline();
check(
  "listed the thread the window is in beside the stored ones",
  tree.includes("Fix the sidebar") && tree.includes("An older thread"),
  tree,
);
const group = elementFor("projects-tree").children[0];
check(
  "counted it for its project",
  group?.children[0]?.querySelector(".count")?.textContent === 2,
  String(group?.children[0]?.querySelector(".count")?.textContent),
);
check(
  "marked it as the thread on screen",
  String(group?.children[1]?.children[0]?.className).includes("active"),
  String(group?.children[1]?.children[0]?.className),
);
app.renderSessions();
const sessionRows = elementFor("sessions-list").outline();
check(
  "listed it in the project's session list too",
  sessionRows.includes("Fix the sidebar") && sessionRows.includes("An older thread"),
  sessionRows,
);
// It is the window's own row while the store has no file behind it, so it is
// stamped in the store's unit — Unix seconds, the number `sessionAge` subtracts
// from `Date.now() / 1000` — and neither listing routes it through the commands
// that read a session off disk.
const synthetic = app.listedSessions().find((session) => session.id === "6f3031b2beef");
check(
  "stamped it in the unit the store reports",
  Number.isInteger(synthetic.modified_at) &&
    synthetic.created_at === synthetic.modified_at &&
    synthetic.modified_at <= Date.now() / 1000 &&
    synthetic.modified_at > Date.now() / 1000 - 5,
  `${synthetic.created_at} / ${synthetic.modified_at}`,
);
const syntheticRow = group?.children[1]?.children[0];
calls.length = 0;
const selectPress = press({ target: syntheticRow });
syntheticRow.onclick(selectPress);
await nextTick();
check(
  "selected the thread already on screen without reading a file",
  calls.every(([name]) => name !== "session_messages") && app.state.runTitle === "Fix the sidebar",
  `${JSON.stringify(calls.map(([name]) => name))} / ${app.state.runTitle}`,
);
const listedRow = elementFor("sessions-list").children[0];
calls.length = 0;
const rowPress = press({ target: listedRow });
listedRow.onclick(rowPress);
await nextTick();
check(
  "opened that thread from the sessions list the same way",
  calls.every(([name]) => name !== "session_messages") && app.state.session === "6f3031b2beef",
  `${JSON.stringify(calls.map(([name]) => name))} / ${app.state.session}`,
);
check(
  "offered no ✕ on a thread with nothing stored",
  !syntheticRow.children.some((node) => String(node.className).includes("row-remove")),
  syntheticRow.children.map((node) => String(node.className)).join(","),
);
calls.length = 0;
await app.archiveSession(synthetic);
check(
  "archived nothing for a thread the store has not written",
  !calls.length && app.state.session === "6f3031b2beef",
  JSON.stringify(calls.map(([name]) => name)),
);
app.state.sessions.unshift({ ...app.state.sessions[0], id: "6f3031b2beef", name: "Fix the sidebar" });
await app.renderProjectsTree();
check(
  "stopped standing in once the store listed it",
  elementFor("projects-tree")
    .querySelectorAll(".session-item")
    .filter((row) => row.outline().includes("Fix the sidebar")).length === 1,
  elementFor("projects-tree").outline(),
);
app.setIdle();
app.state.sendView = null;
app.state.session = null;
app.state.parked = null;
threads = existing;

console.log("removing a project");
// Codex keeps removal inside Edit project rather than adding another row to the
// compact project card; opening it from the row must not select that row.
const removeTarget = {
  id: "/home/dev/Projects/oxide",
  path: "/home/dev/Projects/oxide",
  display_path: "~/Projects/oxide",
  name: "oxide",
  registered: true,
  exists: true,
  session_count: 2,
};
app.state.projects = [removeTarget];
app.state.sessions = [
  { id: "a1", cwd: removeTarget.path, name: "One" },
  { id: "a2", cwd: removeTarget.path, name: "Two" },
];
app.state.project = null;
await app.renderProjectsTree();
const removeRow = elementFor("projects-tree").children[0].children[0];
const optionsButton = removeRow.children.find((node) => String(node.className).includes("row-more"));
calls.length = 0;
let stoppedAtTheRow = false;
const removePress = press({
  target: optionsButton,
  stopPropagation() {
    stoppedAtTheRow = true;
  },
});
optionsButton.onclick(removePress);
const projectCard = document.body.children.at(-1);
projectCard.querySelector(".edit-project").onclick(press({ target: projectCard }));
elementFor("create-project-remove").click();
await nextTick();
check(
  "opened the removal confirm from Edit project, not the row",
  elementFor("confirm-modal").hidden === false && app.state.project === null,
  `${elementFor("confirm-modal").hidden} / ${app.state.project}`,
);
check(
  "kept that click from reaching the row around it",
  stoppedAtTheRow === true,
  String(stoppedAtTheRow),
);
check(
  "kept project removal non-destructive and explained CLI cleanup",
  elementFor("confirm-alt").hidden && /only removes the project from the app/.test(elementFor("confirm-message").textContent) && /existing chats won't be deleted/.test(elementFor("confirm-message").textContent),
);
calls.length = 0;
elementFor("confirm-ok").onclick(press({ target: elementFor("confirm-ok") }));
await nextTick();
check("never deleted session logs when removing a project", !calls.some(([name]) => name === "delete_session"));

// Removing a discovered folder has the same non-destructive default as an added one.
const discoveredTarget = { ...removeTarget, registered: false };
projectRows = [discoveredTarget];
threads = [{ id: "keep-me", cwd: removeTarget.path, name: "Preserved chat" }];
app.state.projects = [...projectRows];
app.state.sessions = [...threads];
app.state.project = removeTarget.path;
app.state.busy = false;
calls.length = 0;
const removeDiscovered = app.removeProject(discoveredTarget);
await nextTick();
check(
  "offered removal without deleting a discovered project's chats",
  /^Remove .+\?$/.test(elementFor("confirm-title").textContent) &&
    elementFor("confirm-ok").textContent === "Remove project",
  elementFor("confirm-title").textContent,
);
elementFor("confirm-ok").click();
await removeDiscovered;
check(
  "removed the discovered folder and refreshed chats without deleting them",
  calls.some(([name]) => name === "remove_project") &&
    calls.some(([name]) => name === "all_sessions") &&
    !calls.some(([name]) => name === "delete_session") &&
    app.state.project === null,
  JSON.stringify(calls.map(([name]) => name)),
);
app.state.busy = true;
app.state.runProject = removeTarget.path;
calls.length = 0;
await app.removeProject(removeTarget);
check(
  "refused to remove the folder of a running turn",
  calls.length === 0 && /stop it before removing/.test(toastText()),
  elementFor("status-text").textContent,
);
app.state.busy = false;
app.state.runProject = null;

console.log("project and thread actions");
projectRows = [
  { ...removeTarget, pinned: false },
  {
    ...removeTarget,
    id: "/tmp/other-project",
    path: "/tmp/other-project",
    name: "other-project",
    display_path: "/tmp/other-project",
    pinned: false,
  },
];
threads = [{ id: "pin-me", cwd: removeTarget.path, name: "Pinned work", modified_at: 10, pinned: false }];
app.state.projects = projectRows.map((row) => ({ ...row }));
app.state.sessions = threads.map((row) => ({ ...row }));
await app.renderProjectsTree();
const switchRow = elementFor("projects-tree").children[1].children[0];
await switchRow.onclick();
check("switched projects by clicking its name without folding chats",
  app.state.project === projectRows[1].path &&
  !elementFor("projects-tree").children[1].children[1].hidden);
let contextPrevented = false;
elementFor("projects-tree").children[0].children[0].oncontextmenu({ preventDefault() { contextPrevented = true; } });
check("opened project actions with a right click", contextPrevented && document.body.querySelector(".project-actions-card") !== null);
// Dismiss through the same trigger before exercising the normal click path.
elementFor("projects-tree").children[0].children[0].querySelector(".row-more").click();
let actionGroup = elementFor("projects-tree").children[0];
let actionProject = actionGroup.children[0];
let optionsTrigger = actionProject.querySelector(".row-more");
check(
  "named the project's icon-only row actions",
  optionsTrigger.getAttribute("aria-label") === "Project options for oxide" &&
    actionProject.querySelector(".row-add").getAttribute("aria-label") === "New task in oxide",
  actionProject.outline(),
);
elementFor("prompt").focus();
actionProject.fire("mouseenter", {});
await new Promise((resolve) => setTimeout(resolve, 300));
let hoverCard = document.body.children.at(-1);
check(
  "previewed the Codex project card from a deliberate hover without taking the caret",
  hoverCard.querySelector("strong")?.textContent === "oxide" &&
    optionsTrigger.getAttribute("aria-expanded") === "true" &&
    document.activeElement === elementFor("prompt"),
  `${hoverCard.outline()} / ${document.activeElement?.id}`,
);
actionProject.fire("mouseleave", { relatedTarget: null });
await new Promise((resolve) => setTimeout(resolve, 140));
check(
  "closed the project preview after leaving it without returning focus to a hover-only trigger",
  document.body.querySelector(".project-actions-card") === null &&
    optionsTrigger.getAttribute("aria-expanded") === "false" &&
    document.activeElement === elementFor("prompt"),
  `${optionsTrigger.getAttribute("aria-expanded")} / ${document.activeElement?.id}`,
);
optionsTrigger.click();
let actionCard = document.body.children.at(-1);
check(
  "summarized a project in its options card",
  actionCard.querySelector("strong").textContent === "oxide" &&
    actionCard.querySelector(".sidebar-card-meta").children[1].textContent.includes("1 task") &&
    actionCard.querySelector(".sidebar-card-path").children[1].textContent === "~/Projects/oxide" &&
    actionCard.querySelector(".remove-project") === null,
  actionCard.outline(),
);
const otherProjectRow = elementFor("projects-tree").children[1].children[0];
otherProjectRow.fire("mouseenter", {});
await new Promise((resolve) => setTimeout(resolve, 300));
check(
  "kept a click-opened project menu when another project was hovered",
  document.body.querySelector(".project-actions-card") === actionCard &&
    actionCard.querySelector("strong").textContent === "oxide" &&
    optionsTrigger.getAttribute("aria-expanded") === "true",
  `${document.body.querySelector(".project-actions-card")?.outline()} / ${optionsTrigger.getAttribute("aria-expanded")}`,
);
check(
  "opened the project actions as an accessible keyboard menu",
  optionsTrigger.getAttribute("aria-haspopup") === "menu" &&
    optionsTrigger.getAttribute("aria-expanded") === "true" &&
    actionCard.getAttribute("role") === "menu" &&
    actionCard.getAttribute("aria-label") === "oxide project actions" &&
    actionCard.querySelector(".sidebar-card-pin").getAttribute("role") === "menuitem" &&
    document.activeElement === actionCard.querySelector(".sidebar-card-pin"),
  actionCard.outline(),
);
let menuPrevented = false;
actionCard.fire("keydown", {
  key: "ArrowDown",
  preventDefault() { menuPrevented = true; },
  stopPropagation() {},
});
check(
  "walked the project menu with arrow keys",
  menuPrevented && document.activeElement === actionCard.querySelector(".edit-project"),
  actionCard.outline(),
);
actionCard.fire("keydown", {
  key: "Escape",
  preventDefault() {},
  stopPropagation() {},
});
check(
  "closed the project menu on Escape and returned focus to its trigger",
  optionsTrigger.getAttribute("aria-expanded") === "false" && document.activeElement === optionsTrigger,
  `${optionsTrigger.getAttribute("aria-expanded")} / ${document.activeElement?.className}`,
);
optionsTrigger.click();
actionCard = document.body.children.at(-1);
calls.length = 0;
actionCard.querySelector(".sidebar-card-pin").click();
await nextTick();
check(
  "persisted the project's pin from the card",
  calls.some(([name, args]) => name === "set_project_pinned" && args.pinned === true) &&
    app.state.projects[0].pinned === true,
  JSON.stringify(calls),
);

actionGroup = elementFor("projects-tree").children[0];
actionProject = actionGroup.children[0];
actionProject.querySelector(".row-more").click();
actionCard = document.body.children.at(-1);
actionCard.querySelector(".edit-project").click();
check(
  "made project editing name-only instead of offering discarded folder changes",
  elementFor("create-project-modal").hidden === false &&
    elementFor("create-project-sources").hidden === false &&
    elementFor("create-project-remove").textContent === "Remove local project" &&
    elementFor("create-project-title").textContent === "Edit project",
  `${elementFor("create-project-modal").hidden} / ${elementFor("create-project-sources").hidden}`,
);
elementFor("create-project-cancel").click();

app.state.projects = [{ ...app.state.projects[0], registered: false }];
await app.renderProjectsTree();
actionProject = elementFor("projects-tree").children[0].children[0];
actionProject.querySelector(".row-more").click();
actionCard = document.body.children.at(-1);
check(
  "hid Edit for a session-derived project that cannot persist a name",
  actionCard.querySelector(".edit-project") === null,
  actionCard.outline(),
);
app.state.projects = [{ ...app.state.projects[0], registered: true }];
await app.renderProjectsTree();

actionGroup = elementFor("projects-tree").children[0];
const threadRow = actionGroup.children[1].children[0];
check(
  "gave the thread inline Pin and Archive controls matching the reference",
  threadRow.querySelector(".row-pin").getAttribute("aria-label") === "Pin thread" &&
    threadRow.querySelector(".row-archive").getAttribute("aria-label") === "Archive thread" &&
    threadRow.querySelectorAll(".row-thread-action").length === 2,
  threadRow.outline(),
);
gitAnswer = { repo: true, root: removeTarget.path, branch: "main", detached: "" };
const threadName = threadRow.querySelector(".name");
threadName.clientWidth = 200;
threadName.scrollWidth = 320;
threadRow.fire("mouseenter", {});
check("deferred hover previews while the pointer crosses chat rows", !document.body.querySelector(".thread-details-card"));
document.body.classList.remove("pointer-input");
threadRow.fire("focusin", { target: threadRow });
await nextTick();
const detailCard = document.body.children.at(-1);
check(
  "left the thread row without a native tooltip that would cover its hover card",
  !threadRow.title && !threadRow.getAttribute("title") &&
    threadRow.getAttribute("aria-description") === "Pinned work",
  threadRow.outline(),
);
check(
  "slid a clipped thread title to reveal its end while the row is pointed at",
  threadName.classList.contains("marquee") &&
    threadName.style.getPropertyValue("--title-shift") === "-120px",
  `${threadName.className} ${threadName.style.getPropertyValue("--title-shift")}`,
);
check(
  "showed the Codex thread summary with title, device, age, project and branch",
  detailCard.querySelector(".thread-detail-title").textContent === "Pinned work" &&
    detailCard.querySelector(".thread-detail-computer") !== null &&
    detailCard.querySelector(".thread-detail-age").textContent.length > 0 &&
    detailCard.querySelector(".thread-detail-project").children[1].textContent === "oxide" &&
    detailCard.querySelector(".thread-detail-branch").children[1].textContent === "main",
  detailCard.outline(),
);
threadRow.fire("mouseleave", { relatedTarget: null });
check("snapped the thread title back after the pointer left", !threadName.classList.contains("marquee"), threadName.className);
calls.length = 0;
threadRow.oncontextmenu({ preventDefault() {} });
const threadActions = document.body.querySelector(".thread-actions-card");
check(
  "opened the thread's Pin and Archive operations from one menu",
  threadActions?.querySelector(".thread-action-pin")?.outline().includes("Pin") &&
    threadActions?.querySelector(".thread-action-archive")?.outline().includes("Archive"),
  threadActions?.outline() || "no thread menu",
);
check("used a compact actions-only thread menu without a covering native tooltip",
  !threadActions.querySelector(".sidebar-card-head") && !threadActions.querySelector(".sidebar-card-meta") &&
  !threadRow.querySelector(".row-thread-action").title &&
  threadActions.querySelector(".thread-action-pin").classList.contains("sidebar-menu-item"));
threadRow.fire("mouseenter", {});
threadRow.fire("focusin", {});
await nextTick();
check(
  "kept pin and archive reachable when the thread is hovered or focused",
  document.body.querySelector(".thread-actions-card") === threadActions,
);
threadRow.querySelector(".row-pin").click();
await nextTick();
check(
  "persisted a thread pin",
  calls.some(([name, args]) => name === "set_session_pinned" && args.id === "pin-me") &&
    app.state.sessions[0].pinned === true,
  JSON.stringify(calls),
);
const pinnedThread = elementFor("projects-tree").children[0].children[1].children[0];
check("marked pinned chats visibly in the sidebar", Boolean(pinnedThread.querySelector(".session-pin")));
calls.length = 0;
const archiveButton = pinnedThread.querySelector(".row-archive");
elementFor("prompt").focus();
const archivePress = press({ target: archiveButton });
document.fire("mousedown", archivePress);
check(
  "took the archive press while the composer held the caret",
  archivePress.refused === true && document.activeElement === null,
  `${archivePress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
document.fire("mouseup", press({ target: archiveButton }));
await nextTick();
check(
  "archived on the first press without deleting its session file",
  calls.filter(([name, args]) => name === "archive_session" && args.id === "pin-me").length === 1 &&
    !calls.some(([name]) => name === "delete_session") &&
    app.state.sessions.length === 0 &&
    elementFor("projects-tree").querySelector(".project-empty")?.textContent === "No chats" &&
    elementFor("projects-tree").querySelectorAll(".recent-session-item").length === 0,
  JSON.stringify(calls),
);

check(
  "reported archiving outside the composer with an undo action",
  toastText() === "Chat archived" && !status().includes("Thread archived"),
);
const archiveToast = elementFor("toast-list").children.at(-1);
await archiveToast.children[1].onclick();
check(
  "undo restored the archived thread and its pin without changing the open chat",
  calls.some(([name, args]) => name === "unarchive_session" && args.id === "pin-me" && args.pinned) &&
    app.state.sessions.some((session) => session.id === "pin-me" && session.pinned) &&
    !elementFor("toast-list").children.includes(archiveToast),
);
app.setStatus("Working…");
const dismissToast = app.showToast("Project trusted");
check("app feedback preserved the running turn's status", status() === "Working…" && toastText() === "Project trusted");
dismissToast();
const projectBeforeTrust = app.state.project;
app.state.project = removeTarget.path;
await app.answerTrust(true);
check("confirmed trust in a toast and on the shield", toastText() === "Project trusted" && el("trust").classList.contains("active") && el("trust-modal").hidden);
await app.answerTrust(false);
check("kept a trust refusal outside the composer", toastText() === "Project resources left untrusted" && !el("trust").classList.contains("active") && status() === "Working…");
app.state.project = projectBeforeTrust;
const toastCount = elementFor("toast-list").children.length;
app.showToast("Could not archive thread", "error");
const errorToast = elementFor("toast-list").children.at(-1);
check("announced app errors accessibly", errorToast.children[0].getAttribute("role") === "alert");
errorToast.children.at(-1).click();
check("dismissed the app notification", elementFor("toast-list").children.length === toastCount);

// ---------- check for updates ----------

// The dialog is the app's own and so is the release it offers: the desktop's
// `desktop-v*` train, resolved by the shared `oxide_core::updates`, with the
// artifact this machine installs — never the CLI's release list. One dialog
// holds the three steps of one install, and what a reader decides on is what the
// release changed, so the release's own notes are in it rather than on a page in
// a browser.
console.log("check for updates");
app.state.project = "/home/dev/Projects/oxide";
const updateTitle = () => String(elementFor("update-title").textContent);
const updateBody = () => String(elementFor("update-body").innerHTML);
const updateNote = () => String(elementFor("update-note").textContent);
const changelog = () => elementFor("update-changelog");
const changelogHtml = () => String(elementFor("update-changelog").innerHTML);
const installButton = elementFor("update-install");
const downloadButton = elementFor("update-download");
const restartButton = elementFor("update-restart");
const closeButton = elementFor("update-close");
const laterButton = elementFor("update-later");
const cancelButton = elementFor("update-cancel");
const backgroundButton = elementFor("update-background");
const pageButton = elementFor("update-page");
const progressBox = elementFor("update-progress");
const progressFill = elementFor("update-progress-fill");
const updateOpen = () => elementFor("update-modal").hidden === false;
const offered = (button) => button.hidden === false;

app.openSettings("general");
calls.length = 0;
await emit("check-updates", {});
check(
  "asked the app's own update check",
  projectCalls("check_updates").length === 1,
  JSON.stringify(calls.map(([name]) => name)),
);
check("opened the dialog from the native update menu", updateOpen(), String(elementFor("update-modal").hidden));
await nextTick();
check(
  "named the release the app's own train resolved",
  updateTitle() === "Update Available (v0.34.0)",
  updateTitle(),
);
check(
  "said what installing does and what picks the new version up",
  /this app's place/.test(updateNote()) && /restarted/.test(updateNote()),
  updateNote(),
);
check(
  "showed what this machine has and what the release is",
  updateBody().includes("Current <code>0.33.0</code>") &&
    updateBody().includes("Latest <code>0.34.0</code>") &&
    !updateBody().includes("desktop-v0.34.0"),
  updateBody(),
);
check(
  "showed the installation the app found itself and its path",
  updateBody().includes("app bundle") && updateBody().includes("/Applications/Oxide.app"),
  updateBody(),
);
check(
  "named the artifact this machine would download",
  updateBody().includes("Oxide-macos-arm64.dmg"),
  updateBody(),
);
check(
  "offered the release its own train resolved",
  offered(installButton) && installButton.textContent === "Update",
  `${installButton.hidden} / ${installButton.textContent}`,
);
// What the release changed is the thing a reader decides on, and the release job
// already wrote it as Markdown: the dialog draws it under the version and the day
// it went out rather than sending them to the release page for it.
check(
  "drew the release's own notes under the version and its date",
  offered(changelog()) &&
    changelogHtml().includes("Oxide 0.34.0") &&
    changelogHtml().includes("2026-10-06") &&
    changelogHtml().includes("<h2>What&#39;s changed</h2>") &&
    changelogHtml().includes("<li>") &&
    changelogHtml().includes("<code>oxide context</code>"),
  changelogHtml().slice(0, 200),
);
check(
  "made a link in the notes one the window's own click handling opens",
  /<a href="https:\/\/github.com\/jaysonwu991\/oxide\/pull\/174"[^>]*>#174<\/a>/.test(changelogHtml()),
  changelogHtml(),
);
check(
  "offered no release page for a release it can install and has read",
  offered(pageButton) === false,
  `${pageButton.hidden} / ${changelogHtml().slice(0, 80)}`,
);
check(
  "offered the release that is out and one way to leave it",
  closeButton.textContent === "Dismiss" && !offered(restartButton) && !offered(cancelButton),
  `${closeButton.textContent} / ${restartButton.hidden} / ${cancelButton.hidden}`,
);

// Installing is the app's own: it downloads the artifact its release train
// publishes for this machine, verifies it against the release's digest, and
// replaces this copy in place. The dialog turns into the download it started,
// with the progress bar a release of this size needs.
console.log("the download the dialog started");
calls.length = 0;
holdNextInstall();
const installing = installButton.onclick();
check(
  "turned the dialog into the download it started",
  updateTitle() === "Downloading update" && offered(cancelButton) && offered(backgroundButton),
  `${updateTitle()} / ${cancelButton.hidden} / ${backgroundButton.hidden}`,
);
check(
  "stopped offering the install it is already running",
  !offered(installButton) && !offered(closeButton),
  `${installButton.hidden} / ${closeButton.hidden}`,
);
// The step is one step to the reader, but the engine's own stage is what the
// line under it says: resolving the release and checking its checksum are not a
// download, and saying they are is a sentence the reader can watch be wrong.
check(
  "said what the engine is doing rather than calling every stage a download",
  /Oxide 0.34.0 is being looked up/.test(updateNote()) && /restarted/.test(updateNote()),
  updateNote(),
);
await emit("update-progress", {
  stage: "downloading",
  version: "0.34.0",
  received: 12 * 1024 * 1024,
  total: 48 * 1024 * 1024,
});
check(
  "followed the stage the download reached",
  /Oxide 0.34.0 is being downloaded and put in place/.test(updateNote()),
  updateNote(),
);
check(
  "filled the bar from the stage the app reported",
  offered(progressBox) &&
    progressBox.classList.contains("indeterminate") === false &&
    progressFill.style.width === "25%",
  `${progressBox.hidden} / ${progressFill.style.width}`,
);
check(
  "said how far the download has got",
  updateBody().includes("Oxide-macos-arm64.dmg") &&
    updateBody().includes("12.0 MB of 48.0 MB") &&
    updateBody().includes("25%"),
  updateBody(),
);
check(
  "ran the app's own install",
  projectCalls("install_update").length === 1,
  JSON.stringify(calls.map(([name]) => name)),
);
// A release whose size nobody announced has no fraction to draw, so the bar
// works and the line carries the bytes instead of an invented percentage.
await emit("update-progress", {
  stage: "downloading",
  version: "0.34.0",
  received: 3 * 1024 * 1024,
  total: null,
});
check(
  "showed a download of an unknown size working rather than a fraction of it",
  progressBox.classList.contains("indeterminate") === true &&
    updateBody().includes("3.0 MB downloaded") &&
    !updateBody().includes("%"),
  `${progressBox.classList.contains("indeterminate")} / ${updateBody()}`,
);
// The bar and the bytes are the transfer's. The stages on either side of it
// carry none, and painting their zeroes would replace a bar that had filled with
// one that has just started, over the words "0.0 MB downloaded" — a number going
// backwards in front of the reader.
await emit("update-progress", { stage: "verifying", version: "0.34.0" });
check(
  "took the finished bar away rather than starting it over",
  progressBox.hidden === true &&
    !updateBody().includes("0.0 MB") &&
    updateBody().includes("is being verified"),
  `${progressBox.hidden} / ${updateBody()}`,
);
check(
  "kept the cancel while the release can still be let go of",
  offered(cancelButton) && offered(backgroundButton),
  `${cancelButton.hidden} / ${backgroundButton.hidden}`,
);
// Once the release is being put in place the swap is under way, and an install
// stopped in the middle of it is an installation lost: the dialog stops offering
// to stop it rather than closing on an install that goes on without the reader.
await emit("update-progress", { stage: "installing", version: "0.34.0" });
check(
  "stopped offering to stop an install that can no longer be stopped",
  !offered(cancelButton) && offered(backgroundButton) && progressBox.hidden === true,
  `${cancelButton.hidden} / ${backgroundButton.hidden} / ${progressBox.hidden}`,
);
check(
  "named the step it had reached rather than the one it had finished",
  updateTitle() === "Installing update" && updateBody().includes("is being put in place"),
  `${updateTitle()} / ${updateBody()}`,
);

// Sending the download to the background is putting the dialog away rather than
// stopping the install: the reader is told where it got to when it lands, and
// nothing is asked of the app.
calls.length = 0;
backgroundButton.onclick();
check(
  "put the dialog away without stopping the install",
  elementFor("update-modal").hidden === true &&
    projectCalls("cancel_update").length === 0 &&
    projectCalls("install_update").length === 0,
  JSON.stringify(calls.map(([name]) => name)),
);
await emit("update-progress", {
  stage: "downloading",
  version: "0.34.0",
  received: 20 * 1024 * 1024,
  total: 48 * 1024 * 1024,
});
check(
  "left the dialog the reader put away away, whatever the install reports next",
  elementFor("update-modal").hidden === true,
  String(elementFor("update-modal").hidden),
);

// The release is on disk and the process is not, so what the dialog asks for is
// the restart that runs it — which is the step a download that finished in the
// background comes back as, since the window keeps no row of its own for it.
releaseHeldInstalls();
await installing;
check(
  "came back as the restart the install left to do",
  updateOpen() && updateTitle() === "Restart and install update",
  `${elementFor("update-modal").hidden} / ${updateTitle()}`,
);
check(
  "said what is left to do about it",
  updateNote() === "Update downloaded. You need to restart Oxide to install the update.",
  updateNote(),
);
check(
  "offered the restart beside the way to put it off",
  offered(restartButton) && offered(laterButton) && !offered(installButton) && !offered(cancelButton),
  `${restartButton.hidden} / ${laterButton.hidden} / ${installButton.hidden}`,
);
check(
  "reported the release the install put in place, by version and by file",
  updateBody().includes("Release <code>0.34.0</code>") &&
    updateBody().includes("Oxide-macos-arm64.dmg") &&
    updateBody().includes("/Applications/Oxide.app"),
  updateBody(),
);
check(
  "took the notes away with the decision they were for",
  offered(changelog()) === false && offered(progressBox) === false,
  `${changelog().hidden} / ${progressBox.hidden}`,
);
calls.length = 0;
await restartButton.onclick();
check(
  "restarted the app through the app's own command",
  projectCalls("restart_app").length === 1,
  JSON.stringify(calls.map(([name]) => name)),
);
// A turn owns the process — its tools write files and its stream is read here —
// so a restart is refused while one runs rather than killing a live run.
app.state.busy = true;
elementFor("status-text").textContent = "";
calls.length = 0;
await restartButton.onclick();
check(
  "refused a restart while a turn was running",
  projectCalls("restart_app").length === 0 && /A turn is running/.test(status()),
  `${JSON.stringify(calls.map(([name]) => name))} / ${status()}`,
);
app.state.busy = false;
// Putting it off is putting the dialog away, not forgetting the install: the
// next check reports what is left to do rather than offering it again, since the
// build running here is still the one that started.
laterButton.onclick();
check("put the restart away without forgetting it", elementFor("update-modal").hidden === true);
calls.length = 0;
await app.openUpdate();
check(
  "answered a later check with the install rather than the release",
  updateTitle() === "Restart and install update" &&
    projectCalls("check_updates").length === 1 &&
    !offered(installButton),
  `${updateTitle()} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
app.installedUpdate.answer = null;
closeButton.onclick();
check("closed it from its own button", elementFor("update-modal").hidden === true);

// A check that could not reach GitHub is a failure the app names, not an
// up-to-date machine.
updateAnswer = OFFERED_UPDATE;
updateError = "Error: requesting the release\n\nCaused by: connection reset by peer";
calls.length = 0;
await app.openUpdate();
check(
  "reported a check that failed as one",
  updateTitle() === "Could not check for updates",
  updateTitle(),
);
check(
  "showed the app's own words for it",
  updateBody().includes("connection reset by peer") && updateBody().includes("update-error"),
  updateBody(),
);
check(
  "offered no install and no stale release page for it",
  !offered(installButton) && !offered(pageButton),
  `${installButton.hidden} / ${pageButton.hidden}`,
);
updateError = "no <release> & no network";
await app.openUpdate();
check(
  "escaped what the release lookup said rather than trusting it as markup",
  updateBody().includes("&lt;release&gt; &amp;") && !updateBody().includes("<release>"),
  updateBody(),
);
updateError = null;

// An up-to-date app still reports the version it is on.
updateAnswer = { ...OFFERED_UPDATE, current: OFFERED_UPDATE.latest, updateAvailable: false };
await app.openUpdate();
check(
  "reported an up-to-date app by version",
  updateTitle() === "Oxide 0.34.0 is up to date",
  updateTitle(),
);
check(
  "kept the versions and the installation on screen",
  updateBody().includes("0.34.0") && updateBody().includes("/Applications/Oxide.app"),
  updateBody(),
);
check("offered no update for an app that has none", !offered(installButton));
check(
  "hid the rail notice when the app is current",
  elementFor("rail-update").hidden && elementFor("rail-update").dataset.state === "",
);
check("offered no advice it does not need", !updateBody().includes("update-advice"), updateBody());

// A copy the app may not write over — a checkout's build, a copy an
// administrator installed — gets the advice the app composed instead of an
// Update button, and the release page it is installed from.
updateAnswer = {
  ...OFFERED_UPDATE,
  installation: "source build",
  path: "",
  installable: false,
  advice:
    "Download Oxide-macos-arm64.dmg from the release page and install it the way this copy was installed.",
};
await app.openUpdate();
check(
  "let the app decide an installation it cannot replace",
  !offered(installButton) &&
    updateBody().includes("update-advice") &&
    elementFor("rail-update").dataset.state === "available",
  `${installButton.hidden} / ${updateBody()} / ${elementFor("rail-update").dataset.state}`,
);
check(
  "named the download to use instead",
  updateBody().includes("Oxide-macos-arm64.dmg") && updateBody().includes("source build"),
  updateBody(),
);
check("left the release page reachable for a copy that needs it", offered(pageButton));
calls.length = 0;
await pageButton.onclick();
check(
  "opened that release in the browser through the app",
  projectCalls("open_url")[0]?.[1]?.url === updateAnswer.releaseUrl &&
    updateAnswer.releaseUrl.includes("desktop-v0.34.0"),
  JSON.stringify(projectCalls("open_url")),
);
await app.openUpdate();
calls.length = 0;
check(
  "offered the download itself for a copy the app cannot replace",
  offered(downloadButton) && downloadButton.className === "primary",
  `${downloadButton.hidden} / ${downloadButton.className}`,
);
await downloadButton.onclick();
check(
  "downloaded the release file into the reader's Downloads folder",
  projectCalls("download_update").length === 1 &&
    updateTitle() === "Oxide 0.34.0 is downloaded",
  `${projectCalls("download_update").length} / ${updateTitle()}`,
);
check(
  "named where the release file landed",
  updateBody().includes("/Users/me/Downloads/Oxide-macos-arm64.dmg"),
  updateBody(),
);
check(
  "offered no restart for a release that was not put in place",
  !offered(restartButton) && !offered(installButton) && offered(closeButton),
  `${restartButton.hidden} / ${installButton.hidden} / ${closeButton.hidden}`,
);

// An install that fails reports the app's own error, and the dialog goes back
// to being a thing to retry rather than one that looks installed.
updateAnswer = OFFERED_UPDATE;
installError = "mounting the downloaded disk image: hdiutil failed with exit status: 1";
await app.openUpdate();
await installButton.onclick();
check(
  "reported an install that failed as one",
  updateTitle() === "Could not install the update",
  updateTitle(),
);
check("showed why the install failed", updateBody().includes("hdiutil failed"), updateBody());
check("left the release page reachable", offered(pageButton));
check(
  "offered the install again rather than a half-installed state",
  !offered(restartButton) && !offered(laterButton) && offered(closeButton),
  `${restartButton.hidden} / ${closeButton.hidden}`,
);
installError = null;

// The macOS menu item has no page of its own, so it asks the window for the
// dialog its button opens.
elementFor("update-modal").hidden = true;
calls.length = 0;
await emit("check-updates", {});
await nextTick();
check(
  "opened the same dialog from the menu item's own event",
  updateOpen() && projectCalls("check_updates").length === 1,
  JSON.stringify(calls.map(([name]) => name)),
);
// Escape closes every overlay, which is where the dialog's own id has to be.
document.fire("keydown", { key: "Escape" });
check("closed it on Escape", elementFor("update-modal").hidden === true);

// A second press must not start a second install over the same installation: the
// one already running is the one the click adopts, which is the download in
// front of the reader rather than a check about a build being replaced.
console.log("an install and the check that overlaps it");
updateAnswer = OFFERED_UPDATE;
app.installedUpdate.answer = null;
await app.openUpdate();
await nextTick();
check("offered the release before installing it", updateTitle() === "Update Available (v0.34.0)", updateTitle());
holdNextInstall();
const firstInstall = app.installUpdate();
await nextTick();
const afterFirst = projectCalls("install_update").length;
const secondInstall = app.installUpdate();
check(
  "adopted the install already running rather than starting a second",
  afterFirst === 1 &&
    projectCalls("install_update").length === 1 &&
    updateTitle() === "Downloading update" &&
    offered(backgroundButton),
  `${afterFirst} / ${projectCalls("install_update").length} / ${updateTitle()}`,
);
// A dialog asked for while an install works is about the build that started —
// the release it would resolve is the one being put in place — so what it paints
// is the install rather than a check nobody is waiting on.
calls.length = 0;
await app.openUpdate();
check(
  "answered the sidebar's own button with the install it is running",
  projectCalls("check_updates").length === 0 && updateTitle() === "Downloading update",
  `${JSON.stringify(calls.map(([name]) => name))} / ${updateTitle()}`,
);
releaseHeldInstalls();
await Promise.all([firstInstall, secondInstall]);
check(
  "reported the one install that ran",
  updateTitle() === "Restart and install update" && projectCalls("install_update").length === 0,
  `${updateTitle()} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
elementFor("update-modal").hidden = true;
app.installedUpdate.answer = null;

// The check is asked for from two places — the sidebar button and the macOS menu
// item — and either can be pressed again before the first answer arrives. The
// answer for the question nobody is waiting on is dropped rather than painted,
// which is what keeps a stale release (or a stale failure) from replacing what
// the newer check found.
updateAnswer = OFFERED_UPDATE;
holdNextCheck();
const stale = app.openUpdate();
updateAnswer = { ...OFFERED_UPDATE, current: OFFERED_UPDATE.latest, updateAvailable: false };
const fresh = app.openUpdate();
await nextTick();
check(
  "painted the newer check's answer",
  updateTitle() === "Oxide 0.34.0 is up to date",
  updateTitle(),
);
releaseHeldChecks();
await Promise.all([stale, fresh]);
check(
  "dropped the answer for the check it had already moved past",
  updateTitle() === "Oxide 0.34.0 is up to date" && !offered(installButton),
  `${updateTitle()} / ${installButton.hidden}`,
);

// The app resolves the release again as it installs, so a release published
// between the check and the click is the one that lands. What the dialog reports
// is the version the install itself resolved, not the one it offered.
installedVersion = "0.35.0";
updateAnswer = OFFERED_UPDATE;
await app.openUpdate();
await nextTick();
check("offered the release the check resolved", updateTitle() === "Update Available (v0.34.0)", updateTitle());
await installButton.onclick();
check(
  "reported the version that landed rather than the one it offered",
  updateBody().includes("Release <code>0.35.0</code>"),
  updateBody(),
);
installedVersion = null;
app.installedUpdate.answer = null;

// Cancel is the reader stopping the download: the app is told to stop, the
// dialog goes away with it, and nothing is reported as having gone wrong —
// since nothing did.
console.log("cancelling a download");
updateAnswer = OFFERED_UPDATE;
await app.openUpdate();
await nextTick();
holdNextInstall();
const cancelled = app.installUpdate();
await nextTick();
check(
  "turned the dialog into the download it started",
  updateTitle() === "Downloading update",
  updateTitle(),
);
calls.length = 0;
elementFor("status-text").textContent = "";
cancelButton.onclick();
check(
  "asked the app to stop the download",
  projectCalls("cancel_update").length === 1,
  JSON.stringify(calls.map(([name]) => name)),
);
// A cancel names the install it is about rather than "whatever is running": the
// window offers Cancel the moment it has asked for an install, so that request
// can reach the engine before the install it belongs to has been polled — and a
// name the engine can match is what keeps it from being lost to that ordering.
check(
  "named the install it is cancelling",
  installTokens[installTokens.length - 1] === cancelledTokens[cancelledTokens.length - 1] &&
    String(cancelledTokens[cancelledTokens.length - 1]).startsWith("ui-"),
  `${JSON.stringify(installTokens)} / ${JSON.stringify(cancelledTokens)}`,
);
check(
  "closed the dialog the reader stopped it in",
  elementFor("update-modal").hidden === true,
  String(elementFor("update-modal").hidden),
);
releaseHeldInstalls();
await cancelled;
await emit("update-failed", { cancelled: true });
await nextTick();
check(
  "reported no failure for a download the reader stopped",
  elementFor("update-modal").hidden === true && status() === "",
  `${elementFor("update-modal").hidden} / ${status()}`,
);
// A release that is still out is offered again by the next check, since nothing
// was put in place.
calls.length = 0;
await app.openUpdate();
check(
  "offered the release again after a cancel",
  updateTitle() === "Update Available (v0.34.0)" && offered(installButton),
  `${updateTitle()} / ${installButton.hidden}`,
);
closeButton.onclick();

// An install can go wrong once it is under way, and the engine says so through
// the dialog the reader is watching it in: the step it was on is not left
// standing over an install that has ended, and the failure is not dropped for
// having arrived after the install reported a stage of its own.
console.log("an install that goes wrong under the dialog");
updateAnswer = OFFERED_UPDATE;
await app.openUpdate();
await nextTick();
installError = "mounting the downloaded disk image: hdiutil failed with exit status: 1";
holdNextInstall();
const failing = installButton.onclick();
await nextTick();
await emit("update-progress", {
  stage: "downloading",
  version: "0.34.0",
  received: 4 * 1024 * 1024,
  total: 8 * 1024 * 1024,
});
check(
  "showed the download before it went wrong",
  updateTitle() === "Downloading update" && progressFill.style.width === "50%",
  `${updateTitle()} / ${progressFill.style.width}`,
);
releaseHeldInstalls();
await failing;
check(
  "reported the failure over the step it left behind",
  updateTitle() === "Could not install the update" &&
    updateBody().includes("hdiutil failed") &&
    !offered(cancelButton) &&
    !offered(backgroundButton),
  `${updateTitle()} / ${updateBody()} / ${cancelButton.hidden}`,
);
check(
  "offered no restart for an install that never landed",
  !offered(restartButton) && offered(closeButton),
  `${restartButton.hidden} / ${closeButton.hidden}`,
);
installError = null;
closeButton.onclick();
// And one that went wrong while the dialog was away is not silence: the reader
// is told the same way an install nobody is watching tells them, in a line under
// the composer.
console.log("an install that goes wrong while nobody is looking");
app.installedUpdate.answer = null;
elementFor("status-text").textContent = "";
updateAnswer = OFFERED_UPDATE;
await app.openUpdate();
await nextTick();
holdNextInstall();
const behind = app.installUpdate();
await nextTick();
backgroundButton.onclick();
installError = "the download did not verify against the release's checksum";
releaseHeldInstalls();
await behind;
check(
  "reported an install that failed behind a closed dialog as a toast",
  elementFor("update-modal").hidden === true &&
    /Could not install the update: .*the download did not verify/.test(toastText()),
  `${elementFor("update-modal").hidden} / ${status()}`,
);
installError = null;
elementFor("status-text").textContent = "";

// ---------- the update a launch installs on its own ----------

// The app keeps itself current the way its other front-ends check for one, so
// the window is told about an install rather than asking: the release it found
// opens the dialog, each step arrives as a stage, and what is left when a release
// lands is the restart that runs it.
console.log("the update a launch installs on its own");
app.installedUpdate.answer = null;
elementFor("update-modal").hidden = true;
elementFor("status-text").textContent = "";

// The launch's own event names the release rather than carrying its notes, since
// the notes are the release's and the window asks for what it draws.
calls.length = 0;
await emit("update-available", {
  version: "0.34.0",
  tag: "desktop-v0.34.0",
  url: "https://github.com/jaysonwu991/oxide/releases/tag/desktop-v0.34.0",
});
await nextTick();
check(
  "opened the dialog on the release the launch found",
  updateOpen() && projectCalls("check_updates").length === 1,
  `${elementFor("update-modal").hidden} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
check(
  "painted the release with what it changed",
  updateTitle() === "Update Available (v0.34.0)" && offered(changelog()) && offered(installButton),
  `${updateTitle()} / ${changelog().hidden} / ${installButton.hidden}`,
);

await emit("update-progress", {
  stage: "downloading",
  version: "0.34.0",
  received: 1024 * 1024,
  total: 4 * 1024 * 1024,
});
await nextTick();
check(
  "showed the download the launch started",
  updateTitle() === "Downloading update" && progressFill.style.width === "25%",
  `${updateTitle()} / ${progressFill.style.width}`,
);
check(
  "offered no restart for a release that is not in place yet",
  !offered(restartButton) && offered(cancelButton) && offered(backgroundButton),
  `${restartButton.hidden} / ${cancelButton.hidden}`,
);

await backgroundButton.onclick();
check("kept the update accessible while downloading in the background",
  elementFor("update-modal").hidden && !elementFor("rail-update").hidden &&
    elementFor("rail-update").getAttribute("aria-label") === "Downloading update" &&
    elementFor("rail-update").dataset.state === "downloading");
calls.length = 0;
await elementFor("rail-update").onclick();
check("reopened the running download without a second check or install",
  updateOpen() && updateTitle() === "Downloading update" &&
    projectCalls("check_updates").length === 0 && projectCalls("install_update").length === 0);

// The release is on disk and the process is not: what the dialog offers is the
// restart that runs it.
const launchAnswer = {
  ok: true,
  version: "0.34.0",
  tag: "desktop-v0.34.0",
  asset: "Oxide-macos-arm64.dmg",
  path: "/Applications/Oxide.app",
  text: "Oxide 0.34.0 is in /Applications/Oxide.app. Quit Oxide and open it again to run the new version.",
  pending: false,
};
await emit("update-ready", launchAnswer);
await nextTick();
check(
  "opened the restart for the release the launch put in place",
  updateTitle() === "Restart and install update" && offered(restartButton) && offered(laterButton),
  `${updateTitle()} / ${restartButton.hidden} / ${laterButton.hidden}`,
);
await laterButton.onclick();
check("kept the restart accessible after Later",
  elementFor("update-modal").hidden && !elementFor("rail-update").hidden &&
    elementFor("rail-update").getAttribute("aria-label") === "Restart and install update" &&
    elementFor("rail-update").dataset.state === "restart");
calls.length = 0;
await elementFor("rail-update").onclick();
check("reopened the restart without needing the network",
  updateOpen() && offered(restartButton) && projectCalls("check_updates").length === 0);
calls.length = 0;
await restartButton.onclick();
check(
  "restarted the app from the dialog the launch opened",
  projectCalls("restart_app").length === 1,
  JSON.stringify(calls.map(([name]) => name)),
);

// A window that opened after the install started heard none of it: the events
// were emitted into a page that was not listening, and the ones that must not be
// missed are the stage it is on and the report the restart hangs on. The shell
// keeps the newest of them beside its state, and the page asks for what it has
// already said as it starts, from the same channel every other command travels
// on.
app.installedUpdate.answer = null;
elementFor("update-modal").hidden = true;
check(
  "asked what the launch's install had already said as it started",
  invokes.some(([, payload]) => payload.command === "launch_update"),
  JSON.stringify(invokes.map(([, payload]) => payload.command).slice(0, 4)),
);
launchHeard = {
  event: "update-progress",
  payload: { stage: "downloading", version: "0.34.0", received: 0, total: 0 },
};
await app.catchUpOnLaunchUpdate();
check(
  "opened the dialog on the install a page that started late missed",
  updateOpen() && updateTitle() === "Downloading update",
  `${elementFor("update-modal").hidden} / ${updateTitle()}`,
);
elementFor("update-modal").hidden = true;
launchHeard = { event: "update-ready", payload: launchAnswer };
await app.catchUpOnLaunchUpdate();
check(
  "painted the install a page that started late would have missed",
  updateOpen() && updateTitle() === "Restart and install update" && offered(restartButton),
  `${elementFor("update-modal").hidden} / ${updateTitle()} / ${restartButton.hidden}`,
);
elementFor("update-modal").hidden = true;
// A launch's install that could not finish nobody asked for, so it is a line
// rather than a dialog nobody opened — and asking again is what the window's own
// Check for Updates… is for.
launchHeard = { event: "update-failed", payload: { message: "the download did not verify" } };
elementFor("status-text").textContent = "";
await app.catchUpOnLaunchUpdate();
check(
  "reported an install that failed as a toast",
  elementFor("update-modal").hidden === true && /did not verify/.test(toastText()),
  `${elementFor("update-modal").hidden} / ${status()}`,
);
launchHeard = null;
elementFor("status-text").textContent = "";
app.installedUpdate.answer = null;

// An install nobody in the window asked for is cancelled by the name the engine
// gave it, which the window learns from the stage that install reports: the two
// halves agree on which install a cancel is about without the window having had
// to ask for it.
console.log("the install the window was only told about");
elementFor("update-modal").hidden = true;
await emit("update-progress", {
  stage: "downloading",
  version: "0.34.0",
  received: 1024,
  total: 2048,
  token: "launch-1-1",
});
await nextTick();
calls.length = 0;
await app.openUpdate();
check(
  "answered the sidebar's own button with the install it was told about",
  projectCalls("check_updates").length === 0 &&
    updateTitle() === "Downloading update" &&
    offered(cancelButton),
  `${JSON.stringify(calls.map(([name]) => name))} / ${updateTitle()} / ${cancelButton.hidden}`,
);
calls.length = 0;
cancelButton.onclick();
check(
  "cancelled it by the name the engine gave it",
  cancelledTokens[cancelledTokens.length - 1] === "launch-1-1" &&
    projectCalls("cancel_update").length === 1,
  `${JSON.stringify(cancelledTokens)} / ${JSON.stringify(calls.map(([name]) => name))}`,
);

// ---------- the connect dialog ----------

// The provider table holds every provider a client can connect, so the dialog
// searches it instead of making the reader walk the whole list: the box filters
// the rows by name, label and description, the row it leaves selected is the one
// Save connects, and the fields under it say what that provider needs — a server
// on this machine is not asked for a key it has none of.
console.log("the connect dialog");
providersAnswer = providerRows;
const providerList = elementFor("provider-list");
const listedProviders = () => providerList.children;
const providedRow = (index) => String(listedProviders()[index].innerHTML);
const searchProviders = (query) => {
  el("provider-filter").value = query;
  el("provider-filter").fire("input");
};
calls.length = 0;
await app.openConnect();
check(
  "opened the dialog on the provider already in use",
  calls.some(([name]) => name === "list_providers") &&
    app.state.providerName === "openai" &&
    listedProviders().length === providerRows.length &&
    listedProviders()[0].className.includes("active") &&
    elementFor("connect-modal").hidden === false,
  `${app.state.providerName} / ${listedProviders().length} / ${providedRow(0)}`,
);
check(
  "named each provider by the name a login takes, and what state it is in",
  providedRow(0).includes("openai") &&
    providedRow(0).includes("in use") &&
    providedRow(0).includes("stored") &&
    providedRow(1).includes("anthropic") &&
    !providedRow(1).includes("badge"),
  `${providedRow(0)} | ${providedRow(1)}`,
);
check(
  "answered the key field for the provider in use",
  elementFor("login-key-field").hidden === false &&
    elementFor("login-key-note").hidden === true &&
    el("login-key").placeholder === "Leave empty to reuse the stored key",
  `${el("login-key").placeholder} / ${elementFor("login-key-note").hidden}`,
);
// A search that hides the selected provider cannot leave it selected: the row
// Save would connect is a row the reader can see.
searchProviders("aws");
check(
  "searched the provider table by name and description",
  listedProviders().length === 1 &&
    providedRow(0).includes("Amazon Bedrock") &&
    app.state.providerName === "bedrock",
  `${listedProviders().length} / ${app.state.providerName} / ${providedRow(0)}`,
);
searchProviders("claude models");
check(
  "matched a label and a description as well as a name",
  listedProviders().length === 1 &&
    providedRow(0).includes("Anthropic") &&
    app.state.providerName === "anthropic",
  `${listedProviders().length} / ${app.state.providerName} / ${providedRow(0)}`,
);
searchProviders("nothing here");
check(
  "said so when no provider matches, and selected none",
  listedProviders().length === 0 &&
    app.state.providerName === "" &&
    String(providerList.innerHTML).includes("No provider matches"),
  `${listedProviders().length} / ${app.state.providerName} / ${providerList.innerHTML}`,
);
// A provider the machine already has a credential for is asked for none either:
// an AWS signing identity is not something this box could collect, and pasting
// an OpenAI key into it would not be what the request signs with.
searchProviders("bedrock");
check(
  "asked a provider its machine credential authorizes for no key",
  app.state.providerName === "bedrock" &&
    elementFor("login-key-field").hidden === true &&
    elementFor("login-key-note").hidden === false &&
    String(elementFor("login-key-note").textContent).includes("no key needed"),
  `${elementFor("login-key-field").hidden} / ${elementFor("login-key-note").textContent}`,
);
// A server on this machine is asked for no credential either: the field goes
// and the sentence that says why takes its place.
searchProviders("ollama");
check(
  "asked a provider that needs no key for none",
  app.state.providerName === "ollama" &&
    elementFor("login-key-field").hidden === true &&
    elementFor("login-key-note").hidden === false &&
    String(elementFor("login-key-note").textContent).includes("no key needed"),
  `${elementFor("login-key-field").hidden} / ${elementFor("login-key-note").textContent}`,
);
// The row the reader clicks is the provider Save connects, with a key typed for
// the one before it dropped rather than sent to this one.
searchProviders("");
el("login-key").value = "sk-typed-for-openai";
listedProviders()[1].onclick();
check(
  "took the row the reader clicked and dropped the key typed for another",
  app.state.providerName === "anthropic" &&
    listedProviders()[1].className.includes("active") &&
    el("login-key").value === "" &&
    el("login-key").placeholder === "Paste your API key",
  `${app.state.providerName} / ${el("login-key").value} / ${el("login-key").placeholder}`,
);
calls.length = 0;
el("login-key").value = "sk-ant-test";
el("login-model").value = "claude-sonnet-4-5";
const connecting = app.saveConnect();
check(
  "said what the dialog was waiting on while the provider's catalog is read",
  toastText() === "Connecting Anthropic…",
  status(),
);
await connecting;
const loginCall = calls.find(([name]) => name === "login");
check(
  "connected the provider the search left selected",
  loginCall !== undefined &&
    loginCall[1].provider === "anthropic" &&
    loginCall[1].key === "sk-ant-test" &&
    loginCall[1].model === "claude-sonnet-4-5" &&
    elementFor("connect-modal").hidden === true &&
    el("login-key").value === "" &&
    toastText() === "Connected Anthropic",
  `${JSON.stringify(loginCall)} / ${status()}`,
);
// A window with no folder open has no window to read the chip's own line off,
// so the model the login landed on is what the chip names — the reader who
// connects before picking a folder is not left with the previous model on it.
const openProject = app.state.project;
app.state.project = null;
await app.openConnect();
searchProviders("claude models");
el("login-key").value = "sk-ant-test";
el("login-model").value = "";
await app.saveConnect();
check(
  "named the model a login landed on with no folder open",
  el("model-value").textContent === "Claude Sonnet 4 5" &&
    String(el("model").title).includes("model: claude-sonnet-4-5"),
  `${el("model-value").textContent} / ${el("model").title}`,
);
app.state.project = openProject;
// A filter that matches nothing leaves nothing to connect, and Save says so
// rather than connecting whatever was selected before the search.
calls.length = 0;
searchProviders("nothing here");
await app.saveConnect();
check(
  "refused to connect anything with no provider selected",
  calls.length === 0 && toastText() === "Choose a provider first.",
  `${JSON.stringify(calls.map(([name]) => name))} / ${status()}`,
);
searchProviders("");
el("connect-modal").hidden = true;
// The bridge section below has no provider table in front of it, the way a
// window that never opened this dialog has none.
providersAnswer = [];
app.state.providers = [];

// ---------- the bridge the window is reached through ----------

// Every command the page performs goes through the one command the app
// answers on its bridge, with the command's own name and arguments inside it:
// the page
// reaches nothing else directly, which is what keeps `pick_folder` and
// `open_url` answering with the state the other commands hold.
// ---------- Codex-style sidebar disclosure ----------

// The sidebar lists every registered project without a cap, but still caps
// each project's chats to five and makes a longer chat list an explicit
// operation instead of letting one folder consume the whole sidebar.
const beforeDisclosureProjects = app.state.projects;
const beforeDisclosureSessions = app.state.sessions;
const beforeDisclosureProject = app.state.project;
const beforeDisclosureProjectName = app.state.projectName;
const beforeDisclosureSession = app.state.session;
app.state.projects = Array.from({ length: 6 }, (_, index) => ({
  id: `/tmp/sidebar-${index}`,
  path: `/tmp/sidebar-${index}`,
  name: `sidebar-${index}`,
  registered: true,
}));
app.state.sessions = Array.from({ length: 7 }, (_, index) => ({
  id: `sidebar-thread-${index}`,
  name: `Sidebar thread ${index}`,
  cwd: "/tmp/sidebar-0",
  created_at: index + 1,
  modified_at: index + 1,
  message_count: 1,
  preview: "",
}));
app.state.expandedSidebarProjects.clear();
await app.renderProjectsTree();
const uncappedProjectCount = elementFor("projects-tree").querySelectorAll(".project-group").length;
const projectsMore = elementFor("projects-tree").querySelector(".projects-show-more");
check(
  "never caps the project list",
  uncappedProjectCount === 6 && !projectsMore,
  `${uncappedProjectCount} / ${Boolean(projectsMore)}`,
);
const cappedProjectSessions = elementFor("projects-tree").querySelector(".project-sessions");
check(
  "capped a project's chats and offered Show more",
  cappedProjectSessions.querySelectorAll(".session-item").length === 5 &&
    Boolean(cappedProjectSessions.querySelector(".project-show-more")),
  cappedProjectSessions.outline(),
);
cappedProjectSessions.querySelector(".project-show-more").onclick({ stopPropagation() {} });
check(
  "expanded a project's chats from Show more",
  elementFor("projects-tree").querySelector(".project-sessions").querySelectorAll(".session-item").length === 7,
  elementFor("projects-tree").outline(),
);

const expandedMore = elementFor("projects-tree").querySelector(".project-show-more");
expandedMore.focus();
expandedMore.onclick(press());
const foldedMore = elementFor("projects-tree").querySelector(".project-show-more");
check("collapsed an expanded chat list and kept keyboard focus on its disclosure",
  elementFor("projects-tree").querySelector(".project-sessions").querySelectorAll(".session-item").length === 5 &&
  foldedMore.getAttribute("aria-expanded") === "false" && document.activeElement === foldedMore);
const sidebarStorage = new Map();
const oldSidebarRead = localStorage.getItem;
const oldSidebarWrite = localStorage.setItem;
localStorage.getItem = (key) => sidebarStorage.get(key) ?? null;
localStorage.setItem = (key, value) => sidebarStorage.set(key, value);
foldedMore.onclick(press());
const savedDisclosureRow = elementFor("projects-tree").querySelector(".project-item");
savedDisclosureRow.querySelector(".project-collapse").onclick(press());
check("saved project folding and chat expansion for the next launch",
  app.savedSidebarSet("expandedSidebarProjects").has(app.state.projects[0].id) &&
  app.savedSidebarSet("collapsedSidebarProjects").has(app.state.projects[0].id));
savedDisclosureRow.querySelector(".project-collapse").onclick(press());
app.setProjectsCollapsed(true);
check("saved the Projects section disclosure", sidebarStorage.get("oxide.sidebar.projectsCollapsed") === "true");
app.setProjectsCollapsed(false);
sidebarStorage.set("oxide.sidebar.expandedSidebarProjects", "bad json");
check("recovered safely from a malformed saved disclosure", app.savedSidebarSet("expandedSidebarProjects").size === 0);
localStorage.getItem = oldSidebarRead;
localStorage.setItem = oldSidebarWrite;
const keyboardChat = elementFor("projects-tree").querySelector(".session-item");
check("made chat rows keyboard reachable", keyboardChat.getAttribute("tabindex") === "0" && keyboardChat.getAttribute("role") === "button");
keyboardChat.onkeydown({key: "ArrowLeft", target: keyboardChat, preventDefault() {}});
check("returned from a chat to its project with Left", document.activeElement === savedDisclosureRow);
const focusChat = elementFor("projects-tree").querySelectorAll(".session-item")[1];
focusChat.querySelector(".row-pin").focus();
elementFor("projects-tree").scrollTop = 137;
app.state.sessions[0].name = "Updated in background";
await app.renderProjectsTree();
check("retained the focused chat action and scroll when a background title changed",
  document.activeElement?.classList.contains("row-pin") &&
  document.activeElement?.closest(".session-item")?.dataset.session === focusChat.dataset.session &&
  elementFor("projects-tree").scrollTop === 137);
check("kept pinned chats ahead of newer unpinned chats",
  app.arrangedSessions([{id:"new", modified_at:20}, {id:"pin", pinned:true, modified_at:1}])[0].id === "pin");
app.state.chatFilter = "running";
await app.renderProjectsTree();
check("applied active focus to Recents as well as project chats",
  elementFor("projects-tree").querySelectorAll(".recent-session-item").length === 0 &&
  elementFor("projects-tree").querySelectorAll(".session-item").length === 0);
app.state.chatFilter = "all";

// Recents and the project use the displayed sort position, even when the
// source listing arrives in another order.
const hiddenProject = app.state.projects[5];
const hiddenProjectSessions = Array.from({ length: 6 }, (_, index) => ({
  id: `hidden-thread-${index}`,
  name: `Hidden thread ${index}`,
  cwd: hiddenProject.path,
  created_at: index + 10,
  modified_at: index === 5 ? 100 : index + 10,
  message_count: 1,
  preview: "",
}));
app.state.sessions = hiddenProjectSessions;
threads = hiddenProjectSessions;
app.state.project = app.state.projects[0].path;
app.state.projectName = app.state.projects[0].name;
app.state.session = null;
app.state.expandedSidebarProjects.clear();
await app.renderProjectsTree();
const hiddenRecent = elementFor("projects-tree")
  .querySelectorAll(".recent-session-item")
  .find((row) => row.children[0].textContent === "Hidden thread 5");
app.state.collapsedSidebarProjects.add(hiddenProject.id);
await hiddenRecent.onclick();
const revealedProject = elementFor("projects-tree")
  .querySelectorAll(".project-group")
  .find((group) => group.children[0].dataset.project === hiddenProject.id);
const revealedSession = revealedProject
  ?.querySelectorAll(".session-item")
  .find((row) => row.children[0].textContent === "Hidden thread 5");
check(
  "revealed a recent chat using its displayed sort position without needless expansion",
  !app.state.expandedSidebarProjects.has(hiddenProject.id) &&
    !app.state.collapsedSidebarProjects.has(hiddenProject.id) &&
    revealedProject?.children[0].classList.contains("active") === true &&
    revealedSession?.classList.contains("active") === true,
  `${app.state.project} / ${app.state.session} / ${elementFor("projects-tree").outline()}`,
);
app.state.projects = beforeDisclosureProjects;
app.state.sessions = beforeDisclosureSessions;
threads = existing;
app.state.project = beforeDisclosureProject;
app.state.projectName = beforeDisclosureProjectName;
app.state.session = beforeDisclosureSession;
app.state.expandedSidebarProjects.clear();
await app.renderProjectsTree();

// ---------- the Projects header's nested menus ----------

// Codex keeps the parent menu in place while a row opens its choices beside
// it. The two organizations and the manual order are the same controls in
// Tests the desktop page through its host bridge.
console.log("the Projects header menus");
const menuBefore = {
  projects: app.state.projects,
  sessions: app.state.sessions,
  project: app.state.project,
  projectName: app.state.projectName,
  session: app.state.session,
  chatSort: app.state.chatSort,
  sidebarView: app.state.sidebarView,
  manualChatOrder: app.state.manualChatOrder,
};
app.state.projects = [{ id: "/tmp/menu-project", path: "/tmp/menu-project", name: "menu-project", registered: true }];
app.state.sessions = [
  { id: "menu-old", name: "Older chat", cwd: "/tmp/menu-project", created_at: 1, modified_at: 1, message_count: 1, preview: "" },
  { id: "menu-new", name: "Newer chat", cwd: "/tmp/menu-project", created_at: 2, modified_at: 2, message_count: 1, preview: "" },
];
app.state.project = "/tmp/menu-project";
app.state.projectName = "menu-project";
app.state.session = null;
app.state.chatSort = "updated";
app.state.sidebarView = "project";
app.state.manualChatOrder = [];
await app.renderProjectsTree();
elementFor("projects-options").onclick();
const projectsMenu = document.body.querySelector(".sidebar-menu-card");
check(
  "opened Codex's two Projects menu choices",
  projectsMenu?.children.length === 2 &&
    projectsMenu.children[0].outline().includes("Organize sidebar") &&
    projectsMenu.children[1].outline().includes("Sort chats by"),
  projectsMenu?.outline() || "no menu",
);
document.fire("click", { target: elementFor("projects-options") });
check(
  "kept the Projects menu open when its trigger's click reached the document",
  Boolean(document.body.querySelector(".sidebar-menu-card")),
  document.body.outline(),
);
projectsMenu.children[0].click();
const organizeMenu = document.body.querySelector(".sidebar-submenu-card");
check(
  "opened the organization choices beside the parent menu",
  Boolean(document.body.querySelector(".sidebar-menu-card")) &&
    projectsMenu.children[0].getAttribute("aria-expanded") === "true" &&
    organizeMenu?.children.length === 4 &&
    organizeMenu.children[0].outline().includes("By project") &&
    organizeMenu.children[1].outline().includes("In one list"),
  document.body.outline(),
);
organizeMenu.children[1].click();
check(
  "switched the sidebar to one combined chat list and closed both menus",
  app.state.sidebarView === "list" &&
    !document.body.querySelector(".sidebar-menu-card") &&
    !document.body.querySelector(".sidebar-submenu-card") &&
    elementFor("projects-tree").querySelectorAll(".project-group").length === 0,
  document.body.outline(),
);
app.state.sidebarView = "project";
await app.renderProjectsTree();
elementFor("projects-options").onclick();
const sortRoot = document.body.querySelector(".sidebar-menu-card");
sortRoot.children[1].click();
const sortMenu = document.body.querySelector(".sidebar-submenu-card");
check(
  "offered Codex's updated and manual chat order",
  Boolean(document.body.querySelector(".sidebar-menu-card")) &&
    sortMenu?.children.length === 2 &&
    sortMenu.children[0].outline().includes("Last updated") &&
    sortMenu.children[1].outline().includes("Manual"),
  sortMenu?.outline() || "no sort submenu",
);
sortMenu.children[1].click();
check(
  "selected manual order and seeded it from the visible chat order",
  app.state.chatSort === "manual" &&
    app.state.manualChatOrder.join(" ") === "menu-new menu-old" &&
    !document.body.querySelector(".sidebar-submenu-card"),
  `${app.state.chatSort} / ${app.state.manualChatOrder.join(" ")}`,
);
app.state.manualChatOrder = ["menu-old", "menu-new"];
await app.renderProjectsTree();
const manualRows = () => [...elementFor("projects-tree").querySelectorAll(".session-item")];
const menuDrag = (clientY = 0) => ({
  clientY,
  dataTransfer: { setData() {}, effectAllowed: "", dropEffect: "" },
  preventDefault() {},
});
check(
  "painted chats in their saved manual order",
  manualRows().map((row) => row.dataset.session).join(" ") === "menu-old menu-new",
  manualRows().map((row) => row.dataset.session).join(" "),
);
app.state.sidebarView = "list";
await app.renderProjectsTree();
const combinedRows = () => [...elementFor("projects-tree").querySelectorAll(".recent-session-item")];
check(
  "kept manual order in the combined chat list",
  combinedRows().map((row) => row.dataset.session).join(" ") === "menu-old menu-new",
  combinedRows().map((row) => row.dataset.session).join(" "),
);
app.state.sidebarView = "project";
await app.renderProjectsTree();
const [manualFirst, manualSecond] = manualRows();
manualFirst.fire("dragstart", menuDrag());
manualSecond.fire("dragstart", menuDrag());
manualFirst.fire("dragover", menuDrag());
manualFirst.fire("drop", menuDrag());
await nextTick();
check(
  "moved a chat in manual order without asking the session store to sort it",
  app.state.manualChatOrder.join(" ") === "menu-new menu-old" &&
    manualRows().map((row) => row.dataset.session).join(" ") === "menu-new menu-old",
  `${app.state.manualChatOrder.join(" ")} / ${manualRows().map((row) => row.dataset.session).join(" ")}`,
);
manualFirst.fire("dragend", menuDrag());
app.state.projects = menuBefore.projects;
app.state.sessions = menuBefore.sessions;
app.state.project = menuBefore.project;
app.state.projectName = menuBefore.projectName;
app.state.session = menuBefore.session;
app.state.chatSort = menuBefore.chatSort;
app.state.sidebarView = menuBefore.sidebarView;
app.state.manualChatOrder = menuBefore.manualChatOrder;
await app.renderProjectsTree();

// ---------- a thread's pull request ----------

// A thread that opened a pull request carries its status at the row's end. The
// glyph yields that slot to the thread menu on hover, as Codex Desktop does.
console.log("a thread's pull request");
const pullThread = {
  id: "pull-thread",
  name: "Download links in root README",
  cwd: "/tmp/sidebar-0",
  created_at: 5,
  modified_at: 5,
  message_count: 2,
  preview: "",
  pulls: [
    { url: "https://github.com/jaysonwu991/oxide/pull/266", label: "#266", state: "merged" },
  ],
};
const beforePullState = {
  projects: app.state.projects,
  sessions: app.state.sessions,
  project: app.state.project,
  projectName: app.state.projectName,
  session: app.state.session,
  git: app.state.git,
};
app.state.projects = [{ id: "/tmp/sidebar-0", path: "/tmp/sidebar-0", name: "sidebar-0", registered: true }];
app.state.sessions = [pullThread];
threads = [pullThread];
app.state.project = "/tmp/sidebar-0";
app.state.projectName = "sidebar-0";
app.state.session = null;
app.state.expandedSidebarProjects.clear();
await app.renderProjectsTree();
const pullRow = elementFor("projects-tree").querySelectorAll(".session-item")[0];
const pullMark = pullRow?.querySelector(".session-pull");
check(
  "drew the request a thread reported on its row, in its state",
  pullMark?.classList.contains("state-merged") === true &&
    pullMark.title === "Pull request #266 · Merged" &&
    pullMark.innerHTML === app.ICONS.pull &&
    pullMark.children.length === 0 &&
    pullRow.classList.contains("has-pull") &&
    elementFor("projects-tree").querySelector(".recent-pull")?.innerHTML === app.ICONS.pull,
  `${pullMark?.className} / ${pullMark?.title}`,
);
const pullStrip = pullRow?.querySelector(".session-actions");
check(
  "put the request and the thread menu in one strip, sharing its cell",
  Boolean(pullStrip) &&
    pullStrip.children.map((child) => String(child.className).split(" ")[0]).join(",") ===
      "row-pin,row-archive,session-pull",
  pullStrip?.outline() || pullRow?.outline(),
);
calls.length = 0;
pullMark.onclick(press({ target: pullMark, stopPropagation() {} }));
check(
  "opened that request through the app rather than the thread",
  calls.length === 1 &&
    calls[0][0] === "open_url" &&
    calls[0][1]?.url === "https://github.com/jaysonwu991/oxide/pull/266" &&
    app.state.session === null,
  JSON.stringify(calls),
);
check(
  "left a thread that reported no request without a mark",
  [...elementFor("projects-tree").querySelectorAll(".session-item")].filter((row) =>
    row.classList.contains("has-pull"),
  ).length === 1,
  elementFor("projects-tree").outline(),
);
for (const state of ["closed", "open", null]) {
  const icon = app.ICONS.pull;
  app.state.sessions = [{ ...pullThread, pulls: [{ ...pullThread.pulls[0], state }] }];
  await app.renderProjectsTree();
  const badge = elementFor("projects-tree").querySelector(".session-pull");
  check(`distinguished a ${state || "unknown"} request on the sidebar`,
    badge?.innerHTML === icon && badge.classList.contains(`state-${state || "unknown"}`));
}
app.state.sessions = [pullThread];
await app.renderProjectsTree();

// The project card's branch row is where a thread's request is opened from: it
// names the branch and the request, and a thread with no request leaves the row
// as the branch readout it was.
app.state.session = "pull-thread";
app.state.git = { repo: true, branch: "release-versionless-installer-links", detached: "" };
calls.length = 0;
await app.refreshProjectDetails();
const branchRow = elementFor("details-branch");
check(
  "named the thread's request on the branch row it was opened from",
  branchRow.hidden === false &&
    branchRow.disabled === false &&
    branchRow.title === "Pull request #266 · Merged" &&
    branchRow.innerHTML.includes('class="details-pull state-merged"') &&
    branchRow.innerHTML.includes("#266"),
  `${branchRow.hidden} / ${branchRow.disabled} / ${branchRow.title} / ${branchRow.innerHTML}`,
);
branchRow.onclick(press({ target: branchRow }));
check(
  "opened that request from the card, through the app",
  projectCalls("open_url").length === 1 &&
    projectCalls("open_url")[0][1]?.url === "https://github.com/jaysonwu991/oxide/pull/266",
  JSON.stringify(calls),
);
app.state.session = null;
await app.refreshProjectDetails();
check(
  "kept the branch row a readout for a thread with no request",
  elementFor("details-branch").disabled === true &&
    !elementFor("details-branch").innerHTML.includes("details-pull") &&
    elementFor("details-branch").title === "Current branch: release-versionless-installer-links",
  `${elementFor("details-branch").disabled} / ${elementFor("details-branch").title}`,
);

// A state read from the forge lands after the sidebar was drawn, so the app is
// told and asks for the listing again.
app.state.git = beforePullState.git;
calls.length = 0;
await emit("pulls-updated", {});
check(
  "listed the threads again when a request's state arrived",
  projectCalls("all_sessions").length === 1,
  JSON.stringify(calls),
);
app.state.projects = beforePullState.projects;
app.state.sessions = beforePullState.sessions;
app.state.project = beforePullState.project;
app.state.projectName = beforePullState.projectName;
app.state.session = beforePullState.session;
threads = existing;
app.state.expandedSidebarProjects.clear();
await app.renderProjectsTree();

// ---------- the arrangement the sidebar is dragged into ----------

// A project's row is the handle for the order the sidebar lists its folders in:
// dragging it moves the row — and the threads under it — to where the pointer
// lets go, and the app writes that order down where the next launch reads it.
console.log("dragging a project into place");
// A known arrangement to drag in: the folder added here, another one, and a
// folder discovered from a session, in the order the fixture answers with.
projectRows = [
  { id: "/home/dev/Projects/oxide", path: "/home/dev/Projects/oxide", name: "oxide", registered: true, exists: true, session_count: 2, last_session_at: 1, last_opened_at: 9 },
  { id: "/tmp/elsewhere", path: "/tmp/elsewhere", name: "elsewhere", registered: false, exists: true, session_count: 1, last_session_at: 2, last_opened_at: null },
  { id: "/tmp/third", path: "/tmp/third", name: "third", registered: true, exists: true, session_count: 0, last_session_at: 0, last_opened_at: 3 },
];
await app.loadProjects();
const rowsOf = () =>
  elementFor("projects-tree")
    .querySelectorAll(".project-group")
    .map((group) => group.children[0]);
const listedIds = () => app.state.projects.map((project) => project.id);
const rowIds = () => rowsOf().map((row) => row.dataset.project).join("|");
await app.renderProjectsTree();
const startedWith = listedIds();
check(
  "made each project's row the handle for the arrangement",
  rowsOf().length === app.state.projects.length &&
    rowsOf().every((row) => row.draggable === true && Boolean(row.dataset.project)) &&
    rowIds() === startedWith.join("|"),
  `${rowIds()} / ${startedWith.join("|")}`,
);
// The pointer above a row's own middle lands above it; below lands below. The
// stub's rows are all the same box (0..40), so 5 is above and 35 is below.
const over = (y) => ({
  clientY: y,
  preventDefault() {
    this.refused = true;
  },
  dataTransfer: null,
});
const draggedRow = rowsOf()[1];
const targetRow = rowsOf()[0];
draggedRow.fire("dragstart", over(5));
check(
  "said which row is in the air",
  draggedRow.classList.contains("dragging") === true &&
    draggedRow.dataset.project === startedWith[1],
  `${draggedRow.className} / ${draggedRow.dataset.project}`,
);
const above = over(5);
targetRow.fire("dragover", above);
check(
  "drew the line the row would land on, above the row's own middle",
  targetRow.classList.contains("drop-before") === true &&
    targetRow.classList.contains("drop-after") === false &&
    above.refused === true,
  `${targetRow.className} / refused ${above.refused}`,
);
const below = over(35);
targetRow.fire("dragover", below);
check(
  "moved that line below the row once the pointer passed its middle",
  targetRow.classList.contains("drop-after") === true &&
    targetRow.classList.contains("drop-before") === false,
  targetRow.className,
);
calls.length = 0;
targetRow.fire("drop", over(5));
await nextTick();
await nextTick();
check(
  "moved the row to where it was dropped",
  listedIds()[0] === draggedRow.dataset.project,
  listedIds().join(" | "),
);
check(
  "wrote the whole order down where the next launch reads it",
  JSON.stringify(projectCalls("reorder_projects").at(-1)?.[1]?.ids) ===
    JSON.stringify(listedIds()),
  JSON.stringify(projectCalls("reorder_projects").at(-1)?.[1]),
);
check(
  "painted the tree in the order it now has",
  rowIds() === listedIds().join("|"),
  `${rowIds()} / ${listedIds().join("|")}`,
);
draggedRow.fire("dragend", over(5));
check(
  "took the mark off when the drag ended",
  rowsOf().every(
    (row) =>
      row.classList.contains("drop-before") === false &&
      row.classList.contains("drop-after") === false &&
      row.classList.contains("dragging") === false,
  ),
  rowIds(),
);
// Letting the row go without dropping it takes the mark off the row it was over.
const wander = rowsOf()[2];
const hovered = rowsOf()[0];
wander.fire("dragstart", over(5));
hovered.fire("dragover", over(5));
const marked = hovered.classList.contains("drop-before");
wander.fire("dragend", over(5));
check(
  "took the line off when the row was let go without a drop",
  marked === true &&
    rowsOf().every(
      (row) =>
        row.classList.contains("drop-before") === false &&
        row.classList.contains("drop-after") === false,
    ),
  rowIds(),
);
// A row is made of children, and crossing from one to the next is a `dragleave`
// of the row they belong to: the line comes off only when the pointer has really
// left the row, so it does not flicker as the pointer moves over the row's name.
const crossing = rowsOf()[1];
const over_ = rowsOf()[0];
crossing.fire("dragstart", over(5));
over_.fire("dragover", over(5));
const markedRow = over_.classList.contains("drop-before");
over_.fire("dragleave", { relatedTarget: over_.children[1] });
check(
  "kept the line while the pointer crossed the row's own children",
  markedRow === true && over_.classList.contains("drop-before") === true,
  `${markedRow} / ${over_.className}`,
);
over_.fire("dragleave", { relatedTarget: rowsOf()[2] });
check(
  "took the line off when the pointer left the row",
  over_.classList.contains("drop-before") === false,
  over_.className,
);
crossing.fire("dragend", over(5));
// A drop that would leave the order as it is writes nothing: the row is put back
// exactly where it came from, which is no reason to touch the file.
const above2 = rowsOf()[0];
const moved2 = rowsOf()[1];
calls.length = 0;
moved2.fire("dragstart", over(35));
above2.fire("dragover", over(35));
above2.fire("drop", over(35));
await nextTick();
check(
  "wrote nothing for a drop that leaves the order as it is",
  projectCalls("reorder_projects").length === 0 && rowIds() === listedIds().join("|"),
  `${projectCalls("reorder_projects").length} / ${rowIds()} / ${listedIds().join("|")}`,
);
moved2.fire("dragend", over(35));
// A write the app refuses puts the order it had back, and says why, rather than
// leaving the window showing an arrangement that was never saved.
const before = listedIds();
const first = rowsOf()[0];
const last = rowsOf()[rowsOf().length - 1];
reorderError = "permission denied";
calls.length = 0;
first.fire("dragstart", over(35));
last.fire("dragover", over(35));
last.fire("drop", over(35));
await nextTick();
await nextTick();
check(
  "put the order back when the write failed, and said so",
  JSON.stringify(listedIds()) === JSON.stringify(before) &&
    toastText().includes("Could not reorder projects") &&
    elementFor("toast-list").children.at(-1).dataset.level === "error",
  `${listedIds().join(" | ")} / ${elementFor("status-text").textContent}`,
);
first.fire("dragend", over(35));
reorderError = null;
await app.renderProjectsTree();

console.log("model-specific reasoning");
app.state.project = "/work/oxide";
app.state.reasoningIdentity = "";
projectInfo = { ...projectFacts(128000), model: "gpt-5", reasoning: "high", supportsReasoning: true, reasoningLevels: ["low", "high"] };
await app.loadInfo();
check("kept the initial model's configured effort", app.state.reasoning === "high", app.state.reasoning);
check("loaded project details without a header error",
  elementFor("project-meta").hidden && elementFor("model-value").textContent === "GPT-5",
  `${elementFor("project-meta").textContent} / ${elementFor("model-value").textContent}`);
let releaseReasoningReply;
reasoningReplyGate = new Promise((resolve) => { releaseReasoningReply = resolve; });
projectInfo = { ...projectInfo, reasoning: "high", supportsReasoning: false, reasoningLevels: null };
await app.loadInfo();
check("kept saved effort while cold metadata was pending and exposed Auto recovery",
  app.state.reasoning === "high" && !app.state.reasoningPicked && !elementFor("reasoning-value").hidden);
releaseReasoningReply({ reasoning: "high", supportsReasoning: true, reasoningLevels: ["low", "high"] });
await nextTick();
await nextTick();
reasoningReplyGate = null;
check("restored the saved high effort after metadata confirmed it",
  app.state.reasoning === "high" && !app.state.reasoningPicked && !elementFor("reasoning-value").hidden);
reasoningReplyGate = new Promise((resolve) => { releaseReasoningReply = resolve; });
app.state.reasoningLevels = null;
const pendingReasoningOpen = app.openReasoning();
app.state.reasoningLevels = ["auto", "low", "high"];
app.state.supportsReasoning = true;
app.setReasoning("low");
releaseReasoningReply({ reasoning: "high", supportsReasoning: true, reasoningLevels: ["low", "high"] });
await pendingReasoningOpen;
reasoningReplyGate = null;
check("kept a newer explicit choice when metadata arrived late",
  app.state.reasoning === "low" && app.state.reasoningPicked);
document.fire("keydown", { key: "Escape", preventDefault() {} });
projectInfo = { ...projectInfo, supportsReasoning: true, reasoningLevels: null };
const levelsReadsBefore = projectCalls("reasoning_levels").length;
await app.loadInfo();
await nextTick();
check("loaded advertised reasoning levels for a cold project without opening the picker",
  projectCalls("reasoning_levels").length === levelsReadsBefore + 1 &&
    app.state.reasoningLevels?.join(" ") === `auto ${reasoningAnswer.reasoningLevels.join(" ")}` &&
    elementFor("model-menu").hidden && elementFor("project-meta").hidden,
  `${app.state.reasoningLevels} / ${elementFor("project-meta").textContent}`);
app.state.supportsReasoning = false;
app.state.reasoningLevels = ["auto"];
app.state.reasoning = "medium";
app.updateChips();
await app.openReasoning();
check("offered Auto to recover from a saved effort the backend rejects",
  !elementFor("reasoning-value").hidden && menuOpen() && effortSlider.hidden && !elementFor("effort-reset").disabled);
elementFor("effort-reset").click();
await nextTick();
check("saved Auto explicitly without silently disabling the selected effort",
  app.state.reasoning === "auto" && app.state.reasoningPicked &&
    app.visibleThread().turnOptions?.reasoning === "auto");
projectInfo = { ...projectInfo, model: "gpt-4o-mini", reasoning: "auto", supportsReasoning: false, reasoningLevels: [] };
await app.loadInfo();
check("reset effort after switching to a model without reasoning",
  app.state.reasoning === "auto" && app.state.reasoningPicked && elementFor("reasoning-value").hidden,
  `${app.state.reasoning} / ${app.state.reasoningPicked} / ${elementFor("reasoning-value").hidden}`);
projectInfo = { ...projectInfo, model: "deepseek-reasoner", reasoning: "high", supportsReasoning: true, reasoningLevels: ["low", "high", "max"] };
const cachedLevelsReadsBefore = projectCalls("reasoning_levels").length;
await app.loadInfo();
check("read the shared effort when the model changed elsewhere",
  app.state.reasoning === "high" && !elementFor("reasoning-value").hidden && app.state.reasoningLevels.join(" ") === "auto low high max",
  `${app.state.reasoning} / ${app.state.reasoningLevels.join(" ")}`);
await app.openReasoning();
check("showed cached effort levels after a model switch and opened its picker without a metadata request",
  projectCalls("reasoning_levels").length === cachedLevelsReadsBefore &&
    menuOpen() && stopNames().length === 3);
document.fire("keydown", { key: "Escape", preventDefault() {} });

calls.length = 0;
app.setReasoning("max");
await nextTick();
check("kept reasoning on the thread rather than another thread's shared default", app.visibleThread().turnOptions?.reasoning === "max");
projectInfo = { ...projectInfo, reasoning: "high" };
await app.loadInfo();
check("reloaded the saved effort instead of a window-local choice", app.state.reasoning === "high");

console.log("composer dropdowns");
modelCatalog = { providers: [{ provider: "openai", active: true, current: projectInfo.model, models: [projectInfo.model, "gpt-5"] }] };
await app.openModels();
check("opened a searchable model dropdown at the composer",
  menuOpen() && document.activeElement === elementFor("model-filter") &&
    elementFor("model").getAttribute("aria-expanded") === "true" &&
    /id="model-menu" class="settings-dropdown model-menu"/.test(shell) &&
    elementFor("model-menu").style.bottom.endsWith("px"));
const modelRows = elementFor("model-list").children.filter((row) => row.tagName === "BUTTON");
check("marked the model currently selected by the active provider",
  modelRows[0]?.getAttribute("aria-pressed") === "true" && modelRows[1]?.getAttribute("aria-pressed") === "false");
elementFor("model-menu").fire("keydown", { key: "ArrowDown", preventDefault() {} });
check("walked the model dropdown with the keyboard", document.activeElement === modelRows[0]);
elementFor("model-filter").focus();
elementFor("model-menu").fire("keydown", { key: "ArrowUp", preventDefault() {} });
check("reached the last model from search with ArrowUp", document.activeElement === modelRows.at(-1));
elementFor("model-filter").value = "gpt-5";
elementFor("model-filter").fire("input", {});
check("filtered the model dropdown", elementFor("model-list").children.filter((row) => row.tagName === "BUTTON").length === 1);
const draftModelDefault = projectInfo.model;
await elementFor("model-list").children.find((row) => row.dataset.model === "gpt-5").onclick();
check("selected a model and refreshed its visible name",
  !menuOpen() && elementFor("model-value").textContent === "GPT-5" &&
    app.visibleThread().turnOptions?.model === "gpt-5" &&
    app.state.currentModel === "gpt-5");
await app.refreshContextWindow();
await app.loadInfo();
await app.openModels();
check("kept the draft model and its checkmark across refreshes without changing project defaults",
  !app.visibleThread().session && projectInfo.model === draftModelDefault && draftModelDefault !== "gpt-5" &&
  projectCalls("project_info").at(-1)[1].profile?.model === "gpt-5" &&
  app.state.currentModel === "gpt-5" &&
  elementFor("model-list").children.find((row) => row.dataset.model === "gpt-5")?.getAttribute("aria-pressed") === "true");
await elementFor("models-refresh").onclick();
check("forced a fresh provider catalog from the model picker",
  projectCalls("list_models").at(-1)?.[1].refresh === true);
modelCatalog.providers[0].error = "provider unavailable";
await app.openModels();
check("showed catalog errors beside remembered model choices",
  elementFor("model-list").children.some((row) => row.textContent.includes("provider unavailable")));
delete modelCatalog.providers[0].error;
const freshCatalog = modelCatalog;
let releaseOldCatalog;
modelCatalogReplyGate = new Promise((resolve) => { releaseOldCatalog = resolve; });
const oldCatalogRead = app.openModels();
await nextTick();
check("showed remembered model choices while the provider is still loading",
  elementFor("model-list").children.some((row) => row.tagName === "BUTTON"));
modelCatalogReplyGate = null;
await app.openModels(true);
releaseOldCatalog({ providers: [{ provider: "openai", models: ["stale-model"] }] });
await oldCatalogRead;
check("kept the refreshed catalog when an older request arrived later", app.state.models === freshCatalog);
app.state.reasoningLevels = ["auto"];
app.state.supportsReasoning = false;
await app.openModels(true);
await nextTick();
check("retried missing effort metadata when refreshing the model catalog",
  projectCalls("reasoning_levels").at(-1)[1].profile?.model === "gpt-5" &&
  app.state.supportsReasoning && app.state.reasoningLevels.includes("high"));
elementFor("prompt").focus();
document.fire("pointerdown", { target: elementFor("prompt") });
check("dismissed the model dropdown outside without taking focus",
  !menuOpen() && document.activeElement === elementFor("prompt") &&
    elementFor("model").getAttribute("aria-expanded") === "false");
await app.openReasoning();
check("announced the menu as expanded from the model button", elementFor("model").getAttribute("aria-expanded") === "true");
const effortBeforeTab = app.state.reasoning;
elementFor("model-menu").fire("keydown", { key: "Tab", stopPropagation() {} });
check("kept model switching reachable with Tab without changing effort",
  menuOpen() && app.state.reasoning === effortBeforeTab &&
    elementFor("model").getAttribute("aria-expanded") === "true");
await app.openReasoning();
document.fire("pointerdown", { target: elementFor("prompt") });
check("dismissed the menu on an outside press", !menuOpen());

console.log("composer agents");
projectInfo = { ...projectFacts(128000), agents: [{ name: "review", description: "Review changes" }] };
calls.length = 0;
await app.runSlashCommand("/agent");
check("opened the existing agent picker through /agent without sending a prompt",
  !elementFor("agents-modal").hidden && elementFor("agents-list").children.length === 2 &&
    projectCalls("send_prompt").length === 0);
elementFor("agents-modal").hidden = true;
await elementFor("agents").onclick();
check("opened the agent picker from the composer", !elementFor("agents-modal").hidden && elementFor("agents-list").children.length === 2);
elementFor("agents-list").children[1].onclick();
check("selected the discovered agent for subsequent turns", app.state.agent === "review" && elementFor("agents-modal").hidden && document.activeElement === elementFor("agents"));
await elementFor("agents").onclick();
elementFor("agents-list").children[0].onclick();
check("returned to the default agent", app.state.agent === "");
const optionsSession = app.state.session;
const optionsReasoning = app.state.reasoning;
const optionsPicked = app.state.reasoningPicked;
app.state.session = "options-chat";
app.state.agent = "review";
app.state.reasoning = "high";
app.state.reasoningPicked = true;
await app.startPrompt("review this change", [], false);
const optionsThread = app.visibleThread();
app.state.session = "other-options-chat";
app.state.agent = "";
app.state.reasoning = "low";
app.state.reasoningPicked = true;
optionsThread.busy = false;
calls.length = 0;
await app.startPrompt("continue reviewing", [], false, optionsThread);
check("kept a background follow-up's agent and reasoning in its own conversation",
  projectCalls("send_prompt").at(-1)?.[1].profile.agent === "review" &&
    projectCalls("send_prompt").at(-1)?.[1].profile.reasoning === "high" &&
    projectCalls("send_prompt").at(-1)?.[1].session === "options-chat" &&
    app.state.session === "other-options-chat" && !app.state.busy,
  JSON.stringify(projectCalls("send_prompt").at(-1)));
app.withThread(optionsThread, () => app.setIdle());
app.threads.delete("s:options-chat");
app.threads.delete("s:other-options-chat");
app.state.session = optionsSession;
app.state.reasoning = optionsReasoning;
app.state.reasoningPicked = optionsPicked;
const agentProject = app.state.project;
app.state.project = null;
calls.length = 0;
await app.runSlashCommand("/agent");
check("asked for a project before opening its agents", projectCalls("project_info").length === 0 &&
  elementFor("projects-modal").hidden === false);
elementFor("projects-modal").hidden = true;
app.state.project = agentProject;
check("kept dock resizing quiet on hover", !/\.dock-resizer:hover/.test(sheet) && !/id="(?:details|changes)-resizer"[^>]*title=/.test(shell));

console.log("Markdown composer and prompt recall");
const renderedInputCode = (code) => {
  const start = code.indexOf("function installMarkdownInput");
  return code.slice(start, code.indexOf("\n}\n", start) + 3);
};
check("kept rendered input editing identical in Desktop and Extension",
  renderedInputCode(source) === renderedInputCode(extensionIcons));
// The composer paints with `renderMarkdown` and reads the rendered nodes back
// with `markdownToText`, so those two are one implementation in both front-ends
// as well: syntax that one learns and the other does not is a prompt that reads
// differently in the panel than in the window. The panel's copy sits one block
// deeper than the window's, so each piece is measured from its own first line's
// indentation before the two are compared.
const stripIndent = (text) =>
  text.replace(new RegExp(`^ {${/^ */.exec(text)[0].length}}`, "gm"), "");
const functionCode = (code, name) => {
  const start = new RegExp(`^ *function ${name}\\(`, "m").exec(code);
  if (!start) return "";
  let depth = 0;
  for (let i = code.indexOf("{", start.index); i < code.length; i += 1) {
    if (code[i] === "{") depth += 1;
    if (code[i] === "}") depth -= 1;
    if (!depth) return stripIndent(code.slice(start.index, i + 1));
  }
  return "";
};
check("kept Desktop and Extension activity summaries identical",
  functionCode(source, "toolActivitySummary") === functionCode(extensionIcons, "toolActivitySummary"));
const actionContract = readFileSync(join(root, "crates/core/src/tools.rs"), "utf8");
const actionKeys = [...actionContract.slice(actionContract.indexOf("pub fn activity_action("),
  actionContract.indexOf("pub fn search_tool_summary(")).matchAll(/"(ui\.toolAction\.[^"]+)"/g)].map((match) => match[1]);
check("used the shared terminal action vocabulary in both graphical transcripts",
  actionKeys.length === 9 && actionKeys.every((key) =>
    functionCode(source, "toolActivityAction").includes(`"${key}"`) &&
    functionCode(extensionIcons, "toolActivityAction").includes(`"${key}"`)));
const constCode = (code, name) => stripIndent((code.match(new RegExp(`^ *const ${name} = .*$`, "m")) || [""])[0]);
const markdownPieces = ["markdownToText", "readMarkdown", "anchor", "autolink", "inlineDestination", "inlineLinks", "decodeEntities", "inline",
  "splitRow", "isTableSeparator", "tableAligns", "tableHtml", "startsTable", "isFenceEnd", "listItem", "stripIndent", "renderList",
  "renderMarkdown"];
const markdownConstants = [
  "BLOCK_START",
  "RULE",
  "LIST_ITEM",
  "ENTITIES",
  "INLINE_SPECIAL",
  "INLINE_URL",
  "INLINE_DOMAIN",
  "CARET",
  "TAIL_NEWLINE",
];
check(
  "kept the Markdown the composer paints and reads back identical in Desktop and Extension",
  markdownPieces.every((name) => functionCode(source, name) && functionCode(source, name) === functionCode(extensionIcons, name)) &&
    markdownConstants.every((name) => constCode(source, name) && constCode(source, name) === constCode(extensionIcons, name)),
  [...markdownPieces.filter((name) => functionCode(source, name) !== functionCode(extensionIcons, name)),
    ...markdownConstants.filter((name) => constCode(source, name) !== constCode(extensionIcons, name))].join(", "),
);
const referenceCode = (code) => {
  const start = code.indexOf("function referenceRanges");
  return code.slice(start, code.indexOf("\n}\n", start) + 3);
};
check("kept file reference decoration identical in Desktop and Extension", referenceCode(source) === referenceCode(extensionIcons));

// The composer's send/follow-up contract comes from Codex Desktop: Steer is
// the default, and the same three send-key modes are offered in both UIs.
const desktopPrefs = readFileSync(new URL("src/prefs.rs", import.meta.url), "utf8");
const extensionPackage = JSON.parse(
  readFileSync(new URL("../../editors/vscode/package.json", import.meta.url), "utf8"),
);
const desktopSendKeys = [
  ...desktopPrefs
    .match(/pub const SEND_KEYS: \[&str; \d+\] = \[([^\]]+)\];/)?.[1]
    .matchAll(/"([^"]+)"/g) || [],
].map((match) => match[1]);
const extensionSendKeys = extensionPackage.contributes.configuration.properties["oxide.sendKey"].enum;
check(
  "kept Codex's three send-key modes identical in Desktop and Extension",
  desktopSendKeys.join(",") === extensionSendKeys.join(",") &&
    desktopSendKeys.join(",") === "enter,mod-enter-multiline,mod-enter",
  `${desktopSendKeys.join(",")} / ${extensionSendKeys.join(",")}`,
);
check(
  "defaulted new composers to Codex's Steer follow-up",
  /fn default_follow_up\(\) -> String \{\s*"steer"/.test(desktopPrefs) &&
    extensionPackage.contributes.configuration.properties["oxide.followUpBehavior"].default === "steer" &&
    extensionIcons.includes("let followUpBehavior = \"steer\";"),
  `${extensionPackage.contributes.configuration.properties["oxide.followUpBehavior"].default} / ${/fn default_follow_up\(\) -> String \{\s*"steer"/.test(desktopPrefs)}`,
);

// The composer draws what it is typed and reads the drawing back on the next
// keystroke, so every construct it can draw has to come back as the text that
// was typed. These read what `renderMarkdown` emits the way the browser holds
// it — including the trailing whitespace the composer keeps in its tail — and
// put it through `readMarkdown`, the inverse the composer itself runs.
const entities = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };
const decodeText = (value) => value.replace(/&(amp|lt|gt|quot|#39);/g, (all, name) => entities[name]);
const nodesFromHtml = (html) => {
  const element = (tagName, parent, attributes = {}) => ({
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    parentNode: parent,
    childNodes: [],
    attributes,
    get children() {
      return this.childNodes.filter((child) => child.nodeType === 1);
    },
    hasAttribute: (name) => name in attributes,
    getAttribute: (name) => (name in attributes ? attributes[name] : null),
  });
  const root = element("div", null);
  const open = [root];
  for (const [, close, tag, raw, body] of html.matchAll(/<\/([a-zA-Z0-9]+)>|<([a-zA-Z0-9]+)((?:\s+[^>]*?)?)\/?>|([^<]+)/g)) {
    if (close) {
      if (open.length > 1) open.pop();
      continue;
    }
    if (tag) {
      const attributes = {};
      for (const [, name, value] of raw.matchAll(/([a-zA-Z-]+)(?:="([^"]*)")?/g)) attributes[name] = decodeText(value || "");
      const node = element(tag, open.at(-1), attributes);
      open.at(-1).childNodes.push(node);
      if (!["br", "hr", "input"].includes(tag.toLowerCase())) open.push(node);
      continue;
    }
    if (body) open.at(-1).childNodes.push({ nodeType: 3, nodeValue: decodeText(body), parentNode: open.at(-1), childNodes: [] });
  }
  return root;
};
/// What `paint` leaves on screen for a value: the body drawn, and the spacing
/// after it kept in the tail of the last paragraph or of the surface itself.
const painted = (text) => {
  const whitespace = text.match(/\s*$/)[0];
  const surface = nodesFromHtml(app.renderMarkdown(text.slice(0, text.length - whitespace.length), true));
  if (text && surface.childNodes.length) {
    const tail = nodesFromHtml(`<span data-editor-tail="">${whitespace}</span>`).childNodes[0];
    const last = surface.childNodes.at(-1);
    (last.tagName === "P" ? last : surface).childNodes.push(tail);
  }
  return surface;
};
const listTail = nodesFromHtml(app.renderMarkdown("- one\n- two", true) + '<span data-editor-tail="" data-editor-list-tail=""></span><br data-editor-padding="">');
check("read an empty composer line directly after a list as one newline",
  app.readMarkdown(listTail) === "- one\n- two\n");
const roundTrip = (text) => app.readMarkdown(painted(text));
for (const [name, text, expected] of [
  ["a bulleted list", "- one\n- two", "- one\n- two"],
  ["a loose bulleted list", "- one\n\n- two", "- one\n\n- two"],
  ["a loose numbered list", "1. one\n\n2. two", "1. one\n\n2. two"],
  ["the markers a list was written with", "* one\n+ two", "* one\n+ two"],
  ["a numbered list's own numbers", "3. three\n4. four", "3. three\n4. four"],
  ["a numbered list's own delimiter", "1) one\n2) two", "1) one\n2) two"],
  ["a nested list", "- outer\n  - inner", "- outer\n  - inner"],
  ["a deeply nested mixed list", "- outer\n  1. ordered\n     - deep\n  2. second\n- next", "- outer\n  1. ordered\n     - deep\n  2. second\n- next"],
  ["a nested list returning to its parent", "1. first\n   - child\n   - child two\n2. second", "1. first\n   - child\n   - child two\n2. second"],
  ["nested task items", "- [ ] todo\n  - [x] nested\n- [ ] next", "- [ ] todo\n  - [x] nested\n- [ ] next"],
  ["a nested list after a blank line", "- outer\n\n  - inner", "- outer\n\n  - inner"],
  ["a list item continued under itself", "- an item\n  on two lines", "- an item\n  on two lines"],
  ["a list item with differently indented continuation lines", "- item\n  first\n    second", "- item\n  first\n    second"],
  ["a list item with a fenced code block", "- item\n  ```js\n  const x = 1;\n  ```\n- next", "- item\n  ```js\n  const x = 1;\n  ```\n- next"],
  ["a list item with a blockquote", "- item\n  > quoted\n- next", "- item\n  > quoted\n- next"],
  ["a list item with a heading and paragraph", "- item\n  # heading\n\n  paragraph\n- next", "- item\n  # heading\n\n  paragraph\n- next"],
  ["a list item with a table", "- item\n  | a | b |\n  | --- | --- |\n  | 1 | 2 |\n- next", "- item\n  | a | b |\n  | --- | --- |\n  | 1 | 2 |\n- next"],
  ["a loose list item with another paragraph", "- item\n\n  second paragraph\n\n- next", "- item\n\n  second paragraph\n\n- next"],
  ["a loose list item with a fenced code block", "- item\n\n  ```js\n  const x = 1;\n  ```\n\n- next", "- item\n\n  ```js\n  const x = 1;\n  ```\n\n- next"],
  ["a loose list item with a blockquote", "- item\n\n  > quoted\n\n- next", "- item\n\n  > quoted\n\n- next"],
  ["a task list", "- [ ] todo\n- [x] done", "- [ ] todo\n- [x] done"],
  ["a heading", "# Heading", "# Heading"],
  ["a quote", "> quoted", "> quoted"],
  ["a rule", "***", "***"],
  ["a fence", "```\ncode\n```", "```\ncode\n```"],
  ["a fence still being typed", "```\ncode", "```\ncode"],
  ["a tilde fence", "~~~\ncode\n~~~", "~~~\ncode\n~~~"],
  ["a fence with a longer closing run", "```\ncode\n`````", "```\ncode\n`````"],
  ["a fence with a multi-word info string", "```rust extra words\ncode\n````", "```rust extra words\ncode\n````"],
  ["an indented fence", "  ~~~js\n  code\n  ~~~", "  ~~~js\n  code\n  ~~~"],
  ["a table", "| a | b |\n| --- | --- |\n| 1 | 2 |", "| a | b |\n| --- | --- |\n| 1 | 2 |"],
  ["a table's alignment", "| a | b |\n| :-- | --: |\n| 1 | 2 |", "| a | b |\n| :-- | --: |\n| 1 | 2 |"],
  ["a table's pipes", "a | b\n--- | ---\n1 | 2", "| a | b |\n--- | ---\n| 1 | 2 |"],
  ["an escaped pipe in a table cell", "| a \\| b | c |\n| --- | --- |\n| 1 | 2 |", "| a \\| b | c |\n| --- | --- |\n| 1 | 2 |"],
  ["a pipe in inline code in a table cell", "| `a|b` | c |\n| --- | --- |\n| 1 | 2 |", "| `a|b` | c |\n| --- | --- |\n| 1 | 2 |"],
  ["an underlined heading", "Title\n=====", "Title\n====="],
  ["an underlined second-level heading", "Title\n---", "Title\n---"],
  ["an indented heading", "  ## Heading", "  ## Heading"],
  ["a link with a title", "[label](https://example.com \"a title\")", "[label](https://example.com \"a title\")"],
  ["a link with a spaced destination", "[label](<https://example.com/a b>)", "[label](<https://example.com/a b>)"],
  ["an escaped delimiter", "an \\*escaped\\* star", "an \\*escaped\\* star"],
  ["a hard break made with spaces", "first  \nsecond", "first  \nsecond"],
  ["a hard break made with a backslash", "first\\\nsecond", "first\\\nsecond"],
  ["a nested quote", "> > nested", "> > nested"],
  ["a list inside a quote", "> - one\n> - two", "> - one\n> - two"],
  ["a code span holding a backtick", "``a ` b``", "``a ` b``"],
  ["the delimiter an emphasis was written with", "_i_ and __b__", "_i_ and __b__"],
  ["triple emphasis with stars", "***bold italic***", "***bold italic***"],
  ["triple emphasis with underscores", "___bold italic___", "___bold italic___"],
  ["arithmetic rather than emphasis", "2 * 3 * 4", "2 * 3 * 4"],
  ["a name with underscores", "snake_case_name", "snake_case_name"],
  ["image syntax kept as its source", "![alt](https://example.com/a.png)", "![alt](https://example.com/a.png)"],
  ["a reference-style link kept as its source", "[label][id]\n\n[id]: https://example.com", "[label][id]\n\n[id]: https://example.com"],
  ["literal HTML kept as text", "<span>text</span>", "<span>text</span>"],
  ["the line a reader typed after a list", "- one\n- two\n", "- one\n- two\n"],
]) {
  const back = roundTrip(text);
  check(`read back ${name} as it was typed`, back === expected, JSON.stringify(back));
}
// A construct that is normalized (a block gets its own line) must settle after
// one read, never keep growing: a composer that adds a blank line every time it
// is read pushes the caret down the box as the reader types.
for (const text of ["- one\n- two", "# Heading", "text\n\nmore", "| a |\n| --- |\n| 1 |", "> quoted"]) {
  const once = roundTrip(text);
  check(`settled ${JSON.stringify(text)} after one read`, roundTrip(once) === once, JSON.stringify(roundTrip(once)));
}
check(
  "drew no editable markers into a transcript",
  !/data-editor-(?:prefix|pad|open|fence|close|info|marker|escape|list-block|gap|heading-indent|hard-break|triple|silent)/.test(
    app.renderMarkdown("- a\n  - b\n\n- item\n\n  # nested\n\n  ```js\n  x\n  ```\n\n---\n\n```\nx\n```\n\n| a |\n| :-- |\n| 1 |\n\n_em_ and \\*literal\\*"),
  ),
);
for (const prompt of [
  "Update @README using `cargo fmt` and Cargo.toml",
  'Update @"README" using `cargo fmt` and Cargo.toml',
  "Update @README using `cargo fmt` then `cargo test` and Cargo.toml",
]) {
  const html = app.renderMarkdown(prompt, true);
  check("preserved inline code beside references and later filenames", html.includes("<code>cargo fmt</code>") && !html.includes("\u0000") && (!prompt.includes("cargo test") || html.includes("<code>cargo test</code>")));
}
const spacedReference = "Use @Packages to Country - Things to do component - Reviewed.xlsx please";
check("decorated the whole spaced filename as one reference", app.renderMarkdown(spacedReference, true).includes('<span class="file-reference">@Packages to Country - Things to do component - Reviewed.xlsx</span>'));
check("left ordinary transcript references and email as prose", !app.renderMarkdown(spacedReference).includes('file-reference') && !app.renderMarkdown("mail@example.com", true).includes('file-reference'));
app.state.project = "/preview-test";
app.state.session = "preview-test";
app.closeAt();
const markdownComposer = elementFor("prompt");
const markdownSource = "# Plan\n\n**bold** and `code`\n\n<script>alert(1)</script>";
markdownComposer.value = markdownSource;
app.updateSendState();
const previewHtml = markdownComposer.innerHTML;
check("rendered Markdown in the only editable input",
  /id="prompt"[^>]*contenteditable="true"/.test(shell) && !shell.includes('id="markdown-preview"') &&
    previewHtml.includes("<h1>Plan</h1>") && previewHtml.includes("<strong>bold</strong>") &&
    previewHtml.includes("<code>code</code>") && !previewHtml.includes("<script>") &&
    markdownComposer.value === markdownSource);
// Stored and parked transcripts both retain the source on the user bubble.
const recalledUser = app.bubble("user", markdownSource);
check("rendered sent user Markdown and retained its source",
  recalledUser.children[0].querySelector(".body").innerHTML.includes("<strong>bold</strong>") &&
    recalledUser.dataset.prompt === markdownSource);
elementFor("transcript").appendChild(recalledUser);
const recalledCopy = recalledUser.querySelector(".message-copy");
recalledCopy.click();
await nextTick();
check("copied a transcript message's source from its action row",
  copiedTexts.at(-1) === markdownSource && recalledCopy.title === "Copied");
markdownComposer.value = "";
app.updateSendState();
check("cleared the rendered input", markdownComposer.innerHTML === "");
let recalledPrevented = false;
markdownComposer.fire("keydown", { key: "ArrowUp", preventDefault() { recalledPrevented = true; } });
check("Up recalled the original Markdown from the current transcript",
  recalledPrevented && markdownComposer.value === markdownSource && markdownComposer.selectionStart === markdownSource.length &&
  markdownComposer.innerHTML.includes("<h1>Plan</h1>"));
markdownComposer.value = "my draft";
markdownComposer.fire("keydown", { key: "ArrowUp", preventDefault() {} });
check("Up preserved an existing draft", markdownComposer.value === "my draft");
markdownComposer.value = "";
markdownComposer.fire("keydown", { key: "ArrowUp", altKey: true, preventDefault() {} });
check("modified Up did not recall a prompt", markdownComposer.value === "");

console.log("chat tabs and message navigation");
app.state.busy = false;
app.state.runSession = null;
app.state.sendView = null;
app.state.parked = null;
app.state.project = "/preview-test";
app.state.session = "tab-one";
const firstTab = app.activeChatTab().id;
const firstMessage = app.bubble("user", "Explain the architecture");
const reply = app.bubble("assistant", "The project has a shared core.");
reply.querySelector(".body").textContent = "The project has a shared core.";
const secondMessage = app.bubble("user", "Show the next step");
firstMessage.scrollIntoView = (options) => { firstMessage.jumped = options; };
secondMessage.scrollIntoView = (options) => { secondMessage.jumped = options; };
elementFor("transcript").replaceChildren(firstMessage, reply, secondMessage);
elementFor("transcript").scrollHeight = 600;
elementFor("transcript").scrollTop = 120;
elementFor("transcript").followLatest = false;
elementFor("prompt").value = "unfinished draft";
elementFor("prompt").setSelectionRange(2, 7);
elementFor("prompt").scrollTop = 18;
app.state.attachments = [{ name: "note.txt", dataUrl: "data:text/plain;base64,eA==" }];
await app.newChatTab();
check("opened a fresh tab without the previous draft", app.chatTabs.length === 2 && elementFor("prompt").value === "" && app.state.attachments.length === 0 && app.state.session === null);
elementFor("prompt").fire("keydown", { key: "z", metaKey: true, preventDefault() {} });
check("kept Undo in a new tab from recalling another tab's draft", elementFor("prompt").value === "");
const secondTab = app.activeChatTab().id;
elementFor("prompt").value = "another draft";
elementFor("prompt").value = "another draft revised";
await app.activateChatTab(firstTab);
check("restored the first tab's draft, attachments and reading position", elementFor("prompt").value === "unfinished draft" && app.state.attachments[0]?.name === "note.txt" && elementFor("transcript").children[0] === firstMessage && elementFor("transcript").scrollTop === 120);
app.scrollDown(elementFor("transcript"));
check("kept the restored reading position through the next paint",
  elementFor("transcript").scrollTop === 120 && !elementFor("transcript").followLatest);
check("restored the tab's composer selection and scroll", elementFor("prompt").selectionStart === 2 && elementFor("prompt").selectionEnd === 7 && elementFor("prompt").scrollTop === 18);
check("placed tabs in the header above the transcript", shell.indexOf('id="chat-tabs"') > shell.indexOf('<header class="topbar">') && shell.indexOf('id="chat-tabs"') < shell.indexOf('</header>'));
const stableTabList = elementFor("chat-tabs");
const stableTabNodes = [...stableTabList.children];
const focusedTabButton = stableTabList.querySelector(".chat-tab-select");
focusedTabButton.focus();
stableTabList.scrollLeft = 37;
for (let delta = 0; delta < 30; delta++) app.paintChatTabs();
check("kept tab nodes, keyboard focus and horizontal position through streaming refreshes",
  stableTabNodes.every((row, index) => row === stableTabList.children[index]) &&
  document.activeElement === focusedTabButton && stableTabList.scrollLeft === 37);
const focusedTabId = focusedTabButton.id;
const changingTab = app.chatTabs.find((tab) => `chat-tab-${tab.id}` === focusedTabId);
changingTab.title += " updated";
app.paintChatTabs();
check("restored keyboard focus after a real tab title change",
  document.activeElement?.id === focusedTabId && stableTabList.scrollLeft === 37);
app.renderMessageNavigator();
check("listed one jump marker per user message", elementFor("message-nav").children.length === 2 && !elementFor("message-nav").hidden);
elementFor("message-nav").children[0].onmouseenter();
check("previewed the target message without navigating", !elementFor("message-preview").hidden && elementFor("message-preview").children[0].textContent === "Explain the architecture" && !firstMessage.jumped);
check("previewed only the selected turn and its position",
  elementFor("message-preview").children[1].textContent === "1 / 2" &&
  elementFor("message-preview").children[2].textContent === "The project has a shared core.");
elementFor("message-nav").children[1].click();
check("jumped to the selected message", secondMessage.jumped?.block === "start" && elementFor("message-preview").hidden);
const markers = elementFor("message-nav").children;
const firstMarker = markers[0];
firstMarker.focus();
elementFor("transcript").appendChild(app.bubble("user", "Third question"));
app.renderMessageNavigator();
check("retained the focused marker when another turn arrived",
  elementFor("message-nav").children[0] === firstMarker && document.activeElement === firstMarker);
const navigateMarker = (key) => document.activeElement.onkeydown({ key, preventDefault() {}, stopPropagation() {} });
navigateMarker("End");
check("preview navigation reached the last prompt without jumping", document.activeElement === markers[2] && !firstMessage.jumped);
navigateMarker("ArrowUp");
check("moved up one prompt", document.activeElement === markers[1]);
navigateMarker("Home");
navigateMarker("ArrowDown");
check("moved down from the first prompt", document.activeElement === markers[1]);
markers[1].blur();
let positionReads = 0;
const manyMessages = Array.from({ length: 128 }, (_, index) => {
  const message = app.bubble("user", `Message ${index}`);
  message.getBoundingClientRect = () => { positionReads += 1; return { top: index * 2 }; };
  return message;
});
elementFor("transcript").replaceChildren(...manyMessages);
elementFor("transcript").scrollHeight = 256;
elementFor("transcript").followLatest = false;
app.renderMessageNavigator();
positionReads = 0;
elementFor("transcript").fire("scroll", {});
elementFor("transcript").fire("scroll", {});
await nextTick();
check("found the active message with a bounded number of measurements per frame",
  positionReads > 0 && positionReads <= 8 && elementFor("message-nav").children[10].getAttribute("aria-current") === "true",
  `${positionReads} measurements`);
elementFor("transcript").followLatest = true;
elementFor("transcript").fire("scroll", {});
await nextTick();
check("kept the latest jump marker active while following the newest reply",
  elementFor("message-nav").children[127].getAttribute("aria-current") === "true");
check("kept one tab stop in a long conversation", [...elementFor("message-nav").children].filter((mark) => mark.tabIndex === 0).length === 1);
elementFor("transcript").replaceChildren(firstMessage, reply, secondMessage);
elementFor("transcript").scrollHeight = 10;
app.renderMessageNavigator();
await app.activateChatTab(secondTab);
elementFor("prompt").fire("keydown", { key: "z", metaKey: true, preventDefault() {} });
check("restored each tab's own undo history", elementFor("prompt").value === "another draft");
await app.activateChatTab(firstTab);
const closeSecondTab = elementFor("chat-tabs").children.find((row) => row.children[0].id === `chat-tab-${secondTab}`).children[1];
let tabCloseStopped = false;
await closeSecondTab.onclick({ stopPropagation() { tabCloseStopped = true; } });
check("returned focus to the composer when the last extra tab closed", tabCloseStopped && document.activeElement === elementFor("prompt"));
check("closing another tab kept the active chat", app.chatTabs.length === 1 && app.activeChatTab().id === firstTab && elementFor("prompt").value === "unfinished draft");

// A response that started in a tab before its run named the thread is that
// tab's own draft: switching away parks its transcript, the tab's own spinner
// says it is still there, and the run goes on painting into it.
app.state.session = null;
app.activeChatTab().draftKey = undefined;
elementFor("transcript").followLatest = true;
elementFor("transcript").scrollTop = elementFor("transcript").scrollHeight;
const startingThread = app.visibleThread();
startingThread.project = app.state.project;
startingThread.busy = true;
startingThread.runId = 9001;
elementFor("transcript").replaceChildren(app.bubble("user", "A response starting in this tab"));
app.setBusy();
await app.newChatTab();
const awayTab = app.activeChatTab().id;
const pendingTabButton = elementFor("chat-tabs").children.find((row) => row.children[0].id === `chat-tab-${firstTab}`).children[0];
check("marked a running response on its own tab", pendingTabButton.querySelectorAll(".spinner").length === 1 && pendingTabButton.title.endsWith(" · Running"));
await app.newChatTab();
await app.activateChatTab(awayTab);
check("kept a pending new chat out of another blank tab", !elementFor("transcript").outline().includes("A response starting in this tab"));
await emit("agent-start", { runId: 9001, sessionId: "tab-live", title: "Running in the first tab" });
check(
  "kept a starting response in its original tab",
  app.state.session === null &&
    app.threads.get("s:tab-live")?.busy === true &&
    app.chatTabs.find((tab) => tab.id === firstTab)?.session === "tab-live",
  `${app.state.session} / ${app.chatTabs.find((tab) => tab.id === firstTab)?.session} / ${app.threadForRunId(9001)?.key} / ${[...app.threads].map(([key, record]) => `${key}:${record.runId}:${record.busy}`).join(" ")}`,
);
await emit("agent-event", { type: "message_update", runId: 9001, assistantMessageEvent: { type: "text_delta", delta: "Reply while this tab is away" } });
check(
  "painted the reply into the tab that started it",
  !elementFor("transcript").outline().includes("Reply while this tab is away") &&
    /Reply while this tab is away/.test(app.threads.get("s:tab-live").node.outline()),
  elementFor("transcript").outline(),
);
elementFor("transcript").scrollHeight = 900;
await app.activateChatTab(firstTab);
check("followed new background output when returning to a tab at the end",
  elementFor("transcript").scrollTop === 900 && elementFor("transcript").followLatest);
check("restored the response streamed into an inactive tab", app.state.session === "tab-live" && elementFor("transcript").outline().includes("Reply while this tab is away"));
await app.closeChatTab(firstTab);
check(
  "closing a running chat tab kept its response reachable",
  app.activeChatTab().id === awayTab &&
    app.turnInThread("tab-live") === true &&
    app.backgroundRun()?.session === "tab-live",
  `${app.activeChatTab().id} / ${app.backgroundRun()?.session}`,
);
await emit("agent-end", { runId: 9001, sessionId: "tab-live" });
check("removed running markers when the turn ended", elementFor("chat-tabs").querySelectorAll(".spinner").length === 0);

const readGate = {};
sessionReadGate = readGate;
const loadingTab = app.activeChatTab().id;
const lateRead = app.openSession({ id: "late-read", cwd: app.state.project, name: "A slow chat" });
await nextTick();
await app.newChatTab();
const newView = app.bubble("user", "Keep this new tab intact");
elementFor("transcript").replaceChildren(newView);
readGate.release();
await lateRead;
check("discarded a session read that arrived after switching tabs", app.state.session === null && elementFor("transcript").children[0] === newView);
await app.activateChatTab(loadingTab);
check("reloaded the interrupted chat when its tab reopened", app.state.session === "late-read" && projectCalls("session_messages").filter(([, args]) => args.id === "late-read").length === 2);

console.log("jump to latest");
const jumpTranscript = elementFor("transcript");
jumpTranscript.scrollHeight = 1000;
jumpTranscript.clientHeight = 400;
jumpTranscript.scrollTop = 600;
jumpTranscript.fire("scroll", {});
check("hid the down arrow at the latest message", elementFor("jump-latest").hidden && jumpTranscript.followLatest);
jumpTranscript.scrollTop = 100;
jumpTranscript.fire("scroll", {});
check("showed the down arrow while reading earlier messages", !elementFor("jump-latest").hidden && jumpTranscript.followLatest === false);
app.state.currentAssistant = null;
app.handleEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "More output while reading earlier messages" } });
check("kept streamed output from moving the reader", jumpTranscript.scrollTop === 100 && !elementFor("jump-latest").hidden);
elementFor("jump-latest").click();
check("jumped to the bottom and resumed following output", jumpTranscript.scrollTop === 1000 && jumpTranscript.followLatest && elementFor("jump-latest").hidden);
jumpTranscript.scrollHeight = 1100;
app.handleEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "The next update" } });
await nextTick();
check("followed the response again after jumping", jumpTranscript.scrollTop === 1100);
jumpTranscript.scrollHeight = 1300;
jumpTranscript.fire("oxide-diagram-layout", {});
check("followed an asynchronously loaded diagram", jumpTranscript.scrollTop === 1300);
jumpTranscript.scrollTop = 100;
jumpTranscript.fire("scroll", {});
jumpTranscript.scrollHeight = 1500;
jumpTranscript.fire("oxide-diagram-layout", {});
check("left a reader in place when a diagram changed height", jumpTranscript.scrollTop === 100 && jumpTranscript.followLatest === false);
jumpTranscript.scrollHeight = 1000;
jumpTranscript.scrollTop = 600;
jumpTranscript.fire("scroll", {});
jumpTranscript.fire("wheel", { deltaY: -1 });
app.handleEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "A chunk before the wheel's scroll event" } });
check("paused following before an upward wheel scroll lands", jumpTranscript.scrollTop === 600 && jumpTranscript.followLatest === false);
jumpTranscript.scrollTop = 590;
jumpTranscript.fire("scroll", {});
app.handleEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "A chunk just above the bottom" } });
check("kept a small upward scroll while output streams", jumpTranscript.scrollTop === 590 && jumpTranscript.followLatest === false && !elementFor("jump-latest").hidden);
jumpTranscript.scrollTop = 600;
jumpTranscript.fire("scroll", {});
check("resumed following when scrolled back to the bottom", jumpTranscript.followLatest);
jumpTranscript.scrollTop = 580;
app.handleEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "A chunk before a scrollbar scroll event" } });
check("noticed a scrollbar move before its scroll event", jumpTranscript.scrollTop === 580 && jumpTranscript.followLatest === false);
jumpTranscript.scrollHeight = 300;
jumpTranscript.clientHeight = 400;
jumpTranscript.scrollTop = 0;
jumpTranscript.fire("scroll", {});
check("resumed following once the whole chat fit", jumpTranscript.followLatest && elementFor("jump-latest").hidden);

console.log("the language");
const sharedCatalog = readFileSync(`${root}crates/core/src/i18n.rs`, "utf8");
const catalogRows = [...sharedCatalog.matchAll(/\(\s*("(?:[^"\\]|\\.)*")\s*,\s*("(?:[^"\\]|\\.)*")\s*,\s*("(?:[^"\\]|\\.)*")\s*,?\s*\)/g)]
  .map((row) => row.slice(1).map((value) => JSON.parse(value)));
languageAnswer.strings["zh-CN"] = Object.fromEntries(catalogRows.map(([key, _en, zh]) => [key, zh]));
// The window is drawn in the language the core resolves, and the switch is the
// core's to make: a row writes the shared `settings.json` key through
// `set_language`, and the page repaints itself in the answer — no table of its
// own, so the terminal and the panel cannot drift from this window.
const nativeHint = document.createElement("input");
nativeHint.dataset.i18nPlaceholder = "composer.placeholder";
nativeHint.placeholder = "Ask Oxide…";
const composerHint = document.createElement("div");
composerHint.dataset.i18nPlaceholder = "composer.placeholder";
composerHint.dataset.placeholder = "Ask Oxide…";
const originalQueries = document.querySelectorAll;
document.querySelectorAll = (selector) => selector === "[data-i18n-placeholder]"
  ? [nativeHint, composerHint] : originalQueries(selector);
languageAnswer.strings["zh-CN"]["composer.placeholder"] = "询问 Oxide…";
app.state.statusText = "Ready";
const previousProject = app.state.project;
let finishLanguageRead;
languageRead = new Promise((resolve) => { finishLanguageRead = resolve; });
const delayedLanguage = app.loadLanguage();
languageRead = null;
finishLanguageRead({ language: "zh-CN", strings: languageAnswer.strings["zh-CN"] });
await delayedLanguage;
check("repainted a saved language after the asynchronous startup read",
  elementFor("status-text").textContent === "就绪" && elementFor("status-text").hidden);
check("translated native and contenteditable placeholders through their own properties",
  nativeHint.placeholder === "询问 Oxide…" && composerHint.dataset.placeholder === "询问 Oxide…");
app.state.statusText = "Connection failed";
app.state.statusLevel = "error";
await app.loadLanguage();
check("kept an existing failure while repainting the language",
  elementFor("status-text").textContent === "Connection failed" && app.state.statusLevel === "error");
languageRead = new Promise((resolve) => { finishLanguageRead = resolve; });
const staleLanguage = app.loadLanguage();
app.state.project = "/different-project";
languageRead = null;
await app.loadLanguage();
finishLanguageRead({ language: "zh-CN", strings: languageAnswer.strings["zh-CN"] });
await staleLanguage;
check("discarded a language response for the project already left",
  document.documentElement.lang === "en-GB");
app.state.project = previousProject;
app.state.statusText = "Ready";
app.state.statusLevel = "info";
document.querySelectorAll = originalQueries;
await app.loadLanguage();
check(
  "read the language before it painted its own words",
  calls.some(([name, args]) => name === "language" && args.project === previousProject) && document.documentElement.lang === "en-GB",
  document.documentElement.lang,
);
app.openSettings("appearance");
check("kept Appearance open with an inline language selector",
  !elementFor("settings-modal").hidden && elementFor("language-modal").hidden);
const languageOptions = elementFor("settings-language").children;
check("named inline language options in their own language",
  languageOptions.length === 2 && languageOptions[1].textContent === "简体中文" &&
    elementFor("settings-language").value === "en-GB");
elementFor("settings-language").value = "zh-CN";
await elementFor("settings-language").onchange();
check("switched through the core and stayed in Appearance",
  calls.some(([name, args]) => name === "set_language" && args.tag === "zh-CN" && args.project === previousProject) &&
    document.documentElement.lang === "zh-CN" && !elementFor("settings-modal").hidden);
check(
  "repainted the words the page writes itself in the language it was given",
  elementFor("status-text").textContent === "就绪" &&
    elementFor("status-text").hidden,
  `${elementFor("status-text").textContent} / ${elementFor("status-text").hidden}`,
);
app.openEditProject({ name: "falcon", path: "/tmp/falcon" });
check("translated the edit dialog's dynamic heading and primary action",
  elementFor("create-project-title").textContent === "编辑项目" && elementFor("create-project-save").textContent === "保存");
check("translated task counts and relative dates without changing project content",
  app.projectActivity({ path: "/tmp/falcon" }, [{}, {}]) === "2 个任务" &&
  app.formatTime(Math.floor(Date.now() / 1000) - 7200) === "2 小时前" &&
  elementFor("create-project-name").value === "falcon");
app.updateChips();
check("translated the model fallback and reasoning label",
  elementFor("reasoning-value").textContent === languageAnswer.strings["zh-CN"][`reasoning.${app.state.reasoning}`]);
check("synchronised the native menu with the same resolved catalog",
  calls.some(([name, args]) => name === "set_native_language" && args.strings["ui.aboutOxide"] === "关于 Oxide"));
elementFor("create-project-modal").hidden = true;
// Back to English, so a page left on screen is the one this suite was written
// against.
app.state.language = "zh-CN";
elementFor("settings-language").value = "en-GB";
await elementFor("settings-language").onchange();
app.closeSettings();
await nextTick();
check(
  "switched back to the language the app is authored in",
  document.documentElement.lang === "en-GB" &&
    elementFor("status-text").textContent === "Ready" &&
    elementFor("status-text").hidden,
  `${document.documentElement.lang} / ${elementFor("status-text").textContent}`,
);

console.log("stopping during startup");
app.setIdle();
calls.length = 0;
let releasePrompt;
sendPromptGate = new Promise((resolve) => { releasePrompt = resolve; });
app.state.project = "/tmp/oxide";
const stopRunThread = app.visibleThread();
const startingPrompt = app.startPrompt("stop during setup", [], false, stopRunThread);
await nextTick();
await app.stop();
check(
  "remembered Stop before the host supplied a run id",
  app.state.stopRequested && app.state.busy && projectCalls("cancel_run").length === 0,
  `${app.state.stopRequested} / ${app.state.busy} / ${JSON.stringify(calls.map(([name]) => name))}`,
);
releasePrompt();
await startingPrompt;
check(
  "cancelled the reserved run as soon as its id arrived",
  stopRunThread.runId != null && projectCalls("cancel_run").at(-1)?.[1]?.runId === stopRunThread.runId,
  `${stopRunThread.runId} / ${JSON.stringify(projectCalls("cancel_run"))}`,
);
sendPromptGate = null;
await emit("agent-end", { runId: stopRunThread.runId, sessionId: stopRunThread.session });
await nextTick();
check("ended a run stopped during startup", !app.state.busy);

console.log("the bridge");
check(
  "reached the app through its own command, never a plugin's",
  invokes.length > 0 &&
    invokes.every(
      ([name, payload]) =>
        name === "oxide_invoke" &&
        typeof payload.command === "string" &&
        payload.command.length > 0 &&
        payload.args !== null &&
        typeof payload.args === "object",
    ),
  JSON.stringify(invokes.slice(0, 2)),
);


app.setUsage({ prompt: 123 });
app.handleEvent({ type: "usage", usage: { input: 10, output: 2, cacheRead: 90, modelCalls: 2, source: "main", contextTokens: 100 } });
app.handleEvent({ type: "usage", usage: { input: 50, output: 5, modelCalls: 1, source: "background", contextTokens: 9000 } });
check("background usage leaves the parent context reading intact", app.state.usage.prompt === 100, JSON.stringify(app.state.usage));
app.handleEvent({ type: "usage", usage: { input: 20, output: 3, modelCalls: 1, source: "compaction", contextTokens: 40 } });
check("usage attributes model calls and preserves parent context across background work",
  app.state.usage.attribution.main.modelCalls === 2 &&
  app.state.usage.attribution.background.modelCalls === 1 &&
  app.state.usage.attribution.compaction.modelCalls === 1 &&
  app.state.usage.prompt === 40 &&
  el("usage").title.includes("Session cache hit: 52.9%") &&
  el("usage").title.includes("Main agent: 2 model calls") &&
  el("usage").title.includes("Current/latest run: 4 model calls"),
  el("usage").title);

console.log("the settings sheet and the command menu");
// What the reader stored is what the window paints: the scale is asked of the
// window rather than written into the page, the sidebar is a class on the body,
// and the follow-up behavior is the same state the composer's badge reads.
storedPrefs = {
  send_key: "mod-enter",
  follow_up: "steer",
  font_scale: 1.2,
  sidebar_visible: false,
  shortcuts: { "command-menu": "mod+shift+k" },
};
await app.loadPrefs();
check(
  "painted the preferences the store answered with",
  zoomCalls.at(-1) === 1.2 &&
    document.body.classList.contains("sidebar-hidden") &&
    app.state.followUpBehavior === "steer" &&
    elementFor("settings-sidebar").checked === false,
  `${zoomCalls.at(-1)} / ${document.body.classList.contains("sidebar-hidden")} / ${app.state.followUpBehavior}`,
);
check(
  "put the reader's own binding in force",
  app.formatChord(app.SHORTCUTS.find((action) => action.id === "command-menu") && "mod+shift+k").length > 0 &&
    app.matchShortcut({ key: "k", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false })?.id === "command-menu" &&
    app.matchShortcut({ key: "k", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false }) === null,
  String(app.matchShortcut({ key: "k", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false })?.id),
);
// The gear opens the sheet on General, and each tab shows its own page: the
// sections are named by id, so a control the markup declares is a control the
// page wired.
elementFor("settings").onclick();
check(
  "opened the settings sheet on its first section",
  elementFor("settings-modal").hidden === false &&
    elementFor("settings-page-general").hidden === false &&
    elementFor("settings-page-keyboard").hidden === true &&
    elementFor("settings").getAttribute("aria-expanded") === "true",
  `${elementFor("settings-modal").hidden} / ${elementFor("settings-page-general").hidden}`,
);
check(
  "focused the selected settings page rather than drawing a ring around its tab",
  document.activeElement === elementFor("settings-page-general-title"),
);
document.fire("pointerdown", press({ target: elementFor("settings") }));
check("closed the settings sheet on the first press", elementFor("settings-modal").hidden === true);
const lateSettingsClick = press({ target: elementFor("settings"), isTrusted: true });
document.fire("click", lateSettingsClick);
if (!lateSettingsClick.stopped) elementFor("settings").onclick(lateSettingsClick);
check(
  "kept one press from reopening the settings sheet through its paired click",
  lateSettingsClick.stopped === true && elementFor("settings-modal").hidden === true,
);
elementFor("settings").onclick();
elementFor("settings-search").value = "mcp";
elementFor("settings-search").oninput();
check(
  "filtered settings navigation by the feature a reader names",
  elementFor("settings-group-personal").hidden &&
    !elementFor("settings-group-integrations").hidden &&
    !elementFor("settings-open-mcps").hidden &&
    elementFor("settings-open-plugins").hidden,
);
elementFor("settings-search").value = "no-such-setting";
elementFor("settings-search").oninput();
check("reported a settings search with no matches",
  elementFor("settings-search-empty").hidden === false &&
    elementFor("settings-group-integrations").hidden);
elementFor("settings-search").value = "";
elementFor("settings-search").oninput();
check("restored the grouped settings navigation",
  !elementFor("settings-group-personal").hidden &&
    !elementFor("settings-group-integrations").hidden &&
    !elementFor("settings-group-workspace").hidden &&
    elementFor("settings-search-empty").hidden);
elementFor("settings-tab-keyboard").onclick();
check(
  "showed one section at a time",
  elementFor("settings-page-keyboard").hidden === false &&
    elementFor("settings-page-general").hidden === true &&
    elementFor("settings-tab-keyboard").getAttribute("aria-selected") === "true" &&
    elementFor("shortcut-list").children.length === app.SHORTCUTS.length,
  `${elementFor("settings-page-keyboard").hidden} / ${elementFor("shortcut-list").children.length}`,
);
elementFor("settings-tab-keyboard").fire("keydown", {key:"Home", preventDefault() {}});
check("navigated settings sections with the keyboard", !elementFor("settings-page-general").hidden && document.activeElement === elementFor("settings-tab-general"));
elementFor("settings-tab-general").fire("keydown", {key:"End", preventDefault() {}});
check("kept settings keyboard focus on the selected tab", !elementFor("settings-page-keyboard").hidden && document.activeElement === elementFor("settings-tab-keyboard"));
// Every action the table names is a row, and the row shows the binding in force
// with a way back to the one it shipped with.
const shortcutRow = elementFor("shortcut-list").children.find(
  (row) => row.dataset?.action === "command-menu",
);
check(
  "listed each action with its binding and a way back",
  Boolean(shortcutRow) &&
    shortcutRow.children[0].textContent === "Command menu" &&
    /[⇧+]K$/.test(String(shortcutRow.children[1].textContent)) &&
    shortcutRow.children[2].hidden === false,
  shortcutRow ? shortcutRow.children.map((child) => child.textContent).join(" | ") : "no row",
);
storedPrefs.shortcuts = {};
app.state.prefs.shortcuts = {};
calls.length = 0;
elementFor("settings-tab-appearance").onclick();
await nextTick();
const themeCards = elementFor("settings-theme-list").children;
check("showed theme previews inline", themeCards.length === 3 && themeCards[0].getAttribute("aria-pressed") === "true");
check(
  "named the built-in themes for the palettes they now use",
  themeCards[0].querySelector(".theme-option-name").textContent === "Dark" &&
    themeCards[1].querySelector(".theme-option-name").textContent === "Light",
  `${themeCards[0].querySelector(".theme-option-name").textContent} / ${themeCards[1].querySelector(".theme-option-name").textContent}`,
);
await themeCards[1].onclick();
check("applied the selected theme without closing Settings",
  selectedTheme === "light" && !elementFor("settings-modal").hidden &&
  themeCards[1].getAttribute("aria-pressed") === "true" && themeCards[0].getAttribute("aria-pressed") === "false");
elementFor("settings-font-larger").onclick();
await new Promise((resolve) => setTimeout(resolve, 0));
const scaleCall = calls.find(([name]) => name === "write_prefs");
check(
  "asked the store for a larger scale and painted the answer",
  scaleCall?.[1]?.patch?.font_scale === 1.3 &&
    elementFor("settings-font-value").textContent === "130%" &&
    zoomCalls.at(-1) === 1.3,
  `${JSON.stringify(scaleCall?.[1]?.patch)} / ${elementFor("settings-font-value").textContent}`,
);
elementFor("settings-font-reset").onclick();
calls.length = 0;
elementFor("settings-terminal-font").value = "Berkeley Mono";
elementFor("settings-terminal-font").onchange();
await new Promise((resolve) => setTimeout(resolve, 0));
elementFor("settings-terminal-size").value = "15.5";
elementFor("settings-terminal-size").onchange();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "stored and applied the terminal font family and size",
  storedPrefs.terminal_font === "Berkeley Mono" &&
    storedPrefs.terminal_font_size === 15.5 &&
    document.body.style.getPropertyValue("--terminal-font").includes("Berkeley Mono") &&
    document.body.style.getPropertyValue("--terminal-font-size") === "15.5px",
  `${storedPrefs.terminal_font} / ${storedPrefs.terminal_font_size} / ${document.body.style.getPropertyValue("--terminal-font-size")}`,
);
elementFor("settings-sidebar").click();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "showed the sidebar's own switch on the first click",
  !document.body.classList.contains("sidebar-hidden") && storedPrefs.sidebar_visible === true,
  `${document.body.classList.contains("sidebar-hidden")} / ${storedPrefs.sidebar_visible}`,
);
elementFor("settings-sidebar").click();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "hid the sidebar's own switch on the next click",
  document.body.classList.contains("sidebar-hidden") && storedPrefs.sidebar_visible === false,
  `${document.body.classList.contains("sidebar-hidden")} / ${storedPrefs.sidebar_visible}`,
);
elementFor("settings-sidebar").click();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "restored the sidebar's own switch on the third click",
  !document.body.classList.contains("sidebar-hidden") && storedPrefs.sidebar_visible === true,
  `${document.body.classList.contains("sidebar-hidden")} / ${storedPrefs.sidebar_visible}`,
);
elementFor("settings-tab-general").onclick();
elementFor("settings-follow-steer").onclick();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "followed the sheet's choice in the composer's own state",
  app.state.followUpBehavior === "steer" && storedPrefs.follow_up === "steer",
  `${app.state.followUpBehavior} / ${storedPrefs.follow_up}`,
);
// The send key is the window's, so the box follows Codex's three modes: Enter
// always, Enter for one line, or the modifier chord always.
app.setIdle();
app.state.prefs.send_key = "mod-enter-multiline";
const prompt = elementFor("prompt");
prompt.value = "first line";
calls.length = 0;
prompt.fire("keydown", { key: "Enter", shiftKey: true, preventDefault() {} });
check(
  "kept Shift+Enter as a newline rather than a send",
  prompt.value === "first line\n" && !calls.some(([name]) => name === "send_prompt"),
);
prompt.value = "one line";
calls.length = 0;
prompt.fire("keydown", { key: "Enter", preventDefault() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "sent a one-line prompt on Enter in multiline mode",
  calls.some(([name]) => name === "send_prompt" || name === "steer_run"),
);
prompt.value = "first\nsecond";
calls.length = 0;
prompt.fire("keydown", { key: "Enter", preventDefault() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "left Enter to a multiline prompt in multiline mode",
  !calls.some(([name]) => name === "send_prompt"),
);
prompt.fire("keydown", { key: "Enter", ctrlKey: true, preventDefault() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "sent a multiline prompt on its modifier chord",
  calls.some(([name]) => name === "send_prompt" || name === "steer_run"),
);
app.state.prefs.send_key = "mod-enter";
prompt.value = "a message";
calls.length = 0;
prompt.fire("keydown", { key: "Enter", shiftKey: false, preventDefault() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
const sentOnEnter = calls.some(([name]) => name === "send_prompt");
prompt.fire("keydown", { key: "Enter", metaKey: true, preventDefault() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "sent on the key the sheet chose",
  sentOnEnter === false &&
    calls.some(([name]) => name === "send_prompt" || name === "steer_run"),
  `${sentOnEnter} / ${calls.map(([name]) => name).join(",")}`,
);
app.state.prefs.send_key = "enter";
prompt.value = "";
// A recorded binding is refused when another action already answers to it, so
// a key the reader records is always one the window can act on.
app.showSettingsSection("keyboard");
check(
  "offered the keyboard page for recording",
  elementFor("settings-page-keyboard").hidden === false,
  String(elementFor("settings-page-keyboard").hidden),
);
calls.length = 0;
app.state.shortcutRecording = "reopen-tab";
document.fire("keydown", { key: "k", metaKey: true, preventDefault() {}, stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "refused a binding another action already answers to",
  app.state.shortcutRecording === "reopen-tab" &&
    !calls.some(([name]) => name === "write_prefs") &&
    /K is already/.test(String(toastText() || "")),
  `${app.state.shortcutRecording} / ${toastText()}`,
);
calls.length = 0;
document.fire("keydown", { key: "u", metaKey: true, shiftKey: true, preventDefault() {}, stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "recorded a free binding in the store",
  app.state.shortcutRecording === null &&
    storedPrefs.shortcuts["reopen-tab"] === "mod+shift+u" &&
    calls.some(([name]) => name === "set_native_shortcuts"),
  `${storedPrefs.shortcuts["reopen-tab"]} / ${calls.map(([name]) => name).join(",")}`,
);
calls.length = 0;
app.renderShortcuts();
const resetRow = elementFor("shortcut-list").children.find((row) => row.dataset?.action === "reopen-tab");
resetRow.children[2].onclick();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "put a shortcut back to the binding it shipped with",
  storedPrefs.shortcuts["reopen-tab"] === undefined,
  JSON.stringify(storedPrefs.shortcuts),
);
app.closeSettings();
check(
  "closed the sheet and gave the gear its state back",
  elementFor("settings-modal").hidden === true &&
    elementFor("settings").getAttribute("aria-expanded") === "false",
  `${elementFor("settings-modal").hidden}`,
);
// The command menu is the window's own list of actions, filtered as the reader
// types, and running one row closes the menu and does what it says.
elementFor("prompt").aftercare = null;
app.openCommandMenu();
check(
  "opened the command menu with the window's actions",
  elementFor("command-menu").hidden === false &&
    elementFor("command-list").children.length === app.commandActions().length &&
    document.activeElement === elementFor("command-input"),
  `${elementFor("command-menu").hidden} / ${elementFor("command-list").children.length}`,
);
const commandLabels = () => elementFor("command-list").children.map((row) => row.children[0]?.textContent);
check(
  "named the settings among the actions",
  commandLabels().some((label) => /Settings/.test(String(label))),
  commandLabels().join(", "),
);
elementFor("command-input").value = "keyboard";
elementFor("command-input").fire("input", {});
check(
  "filtered the actions as the reader typed",
  elementFor("command-list").children.length === 1 &&
    /Keyboard shortcuts/.test(String(commandLabels()[0])),
  commandLabels().join(", "),
);
elementFor("command-input").value = "zzz";
elementFor("command-input").fire("input", {});
check(
  "said so rather than showing an empty list",
  elementFor("command-list").children[0]?.className === "command-empty",
  String(elementFor("command-list").children[0]?.className),
);
elementFor("command-input").value = "settings";
elementFor("command-input").fire("input", {});
document.fire("keydown", { key: "Enter", preventDefault() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "ran the row the reader chose",
  elementFor("command-menu").hidden === true && elementFor("settings-modal").hidden === false,
  `${elementFor("command-menu").hidden} / ${elementFor("settings-modal").hidden}`,
);
app.closeSettings();
document.fire("keydown", { key: "Escape", preventDefault() {} });
check("put the menu away on Escape", elementFor("command-menu").hidden === true);
// The menu bar asks the window for these by name, so the names have to be ones
// the page listens for: the scale it was asked for is the stored one.
await emit("open-settings");
check("opened the sheet from the window's own menu", elementFor("settings-modal").hidden === false);
await emit("zoom", { action: "reset" });
check("took the menu's text-size action", zoomCalls.at(-1) === 1, String(zoomCalls.at(-1)));
await emit("toggle-sidebar");
await emit("toggle-sidebar");
check(
  "took the menu's sidebar action",
  document.body.classList.contains("sidebar-hidden") === false,
  String(document.body.classList.contains("sidebar-hidden")),
);
app.closeSettings();
// Nothing about the window's own preferences is the composer's, so a store that
// cannot answer leaves the window on the values it ships with rather than an
// empty sheet.
prefsError = "the store could not be read";
await app.loadPrefs();
check(
  "fell back to the shipped preferences when the store failed",
  app.state.prefs.font_scale === 1 &&
    app.state.prefs.sidebar_visible === true &&
    document.body.classList.contains("sidebar-hidden") === false,
  JSON.stringify(app.state.prefs),
);
prefsError = null;
storedPrefs = { send_key: "enter", follow_up: "steer", font_scale: 1, sidebar_visible: true, shortcuts: {} };
await app.loadPrefs();

console.log("the sidebar's search, activity and the archive");
elementFor("rail-more").onclick();
check("the rail opens the existing command menu", elementFor("command-menu").hidden === false);
app.closeCommandMenu();
elementFor("settings").onclick();
check("the rail opens the existing settings sheet", elementFor("settings-modal").hidden === false);
elementFor("rail-more").onclick();
check("More opened over Settings without navigating away",
  !elementFor("settings-modal").hidden && !elementFor("command-menu").hidden);
document.fire("keydown", { key: "Escape", preventDefault() {} });
check("Escape dismissed only More and restored its keyboard focus",
  !elementFor("settings-modal").hidden && elementFor("command-menu").hidden &&
    document.activeElement === elementFor("rail-more"));
elementFor("window-commands").onclick();
check("reopened the global command menu without a stale sidebar position",
  !elementFor("command-menu").classList.contains("rail-panel") &&
    !elementFor("command-menu").style.getPropertyValue("left") &&
    !elementFor("command-menu").style.getPropertyValue("top"));
app.closeCommandMenu();
elementFor("settings").onclick();
check("the rail's Settings control closes the sheet", elementFor("settings-modal").hidden === true);
app.closeSettings();
check("removed the duplicate rail search", !shell.includes('id="rail-search"'));
elementFor("search-chats").focus();
elementFor("search-chats").onclick();
check("opened search as a centered dialog", !elementFor("search-modal").hidden && !elementFor("search-modal").classList.contains("rail-panel"));
document.fire("keydown", { key: "Escape" });
check("Escape returned search focus to its sidebar control", elementFor("search-modal").hidden && document.activeElement === elementFor("search-chats"));
const directoryProjects = app.state.projects;
app.state.projects = [
  { id: "older", name: "Older folder", path: "/tmp/older", last_session_at: 100 },
  { id: "newer", name: "Newer folder", path: "/tmp/newer", last_session_at: 200 },
];
app.openProjectDirectory();
check("opened a full-page project directory", !elementFor("projects-page").hidden && document.body.classList.contains("projects-open") && elementFor("projects-modal").hidden);
check("focused the directory title instead of painting its search field", document.activeElement === elementFor("projects-page-title"));
check("sorted the directory by newest activity", elementFor("projects-directory").children[0]?.dataset.project === "newer");
elementFor("projects-sort").onclick();
check("reversed the activity sort", elementFor("projects-directory").children[0]?.dataset.project === "older");
elementFor("projects-sort").onclick();
elementFor("projects-filter").value = "newer";
elementFor("projects-filter").oninput();
check("filtered projects by name", elementFor("projects-directory").children.length === 1 && elementFor("projects-directory").children[0]?.dataset.project === "newer");
elementFor("projects-filter").value = "no such folder";
elementFor("projects-filter").oninput();
check("reported a project search with no matches", elementFor("projects-directory").children[0]?.textContent === "No projects match your search.");
elementFor("projects-page-create").onclick();
check("opened the existing Create project dialog over the directory", !elementFor("create-project-modal").hidden && !elementFor("projects-page").hidden);
app.closeOverlays();
elementFor("settings").onclick();
check("switching destinations left the project directory", elementFor("projects-page").hidden && !document.body.classList.contains("projects-open"));
app.closeSettings();
app.state.projects = directoryProjects;
app.closeSearch();
const savedNavigation = { stack: app.state.navStack, index: app.state.navIndex };
app.state.navStack = [];
app.state.navIndex = -1;
app.pushNav({ id: "shell-history-first" });
check("history controls disable directions with no destination",
  elementFor("nav-back").disabled && elementFor("nav-forward").disabled);
app.pushNav({ id: "shell-history-second" });
check("history controls enable Back after visiting another chat",
  !elementFor("nav-back").disabled && elementFor("nav-forward").disabled);
app.state.navStack = savedNavigation.stack;
app.state.navIndex = savedNavigation.index;
check("the title bar reflects the saved sidebar visibility",
  elementFor("sidebar-toggle").getAttribute("aria-expanded") === String(app.state.prefs.sidebar_visible));
/// The search waits for the reader to settle before it reads the store, so a
/// fired phrase is followed by a pause longer than that wait.
const settleSearch = () => new Promise((resolve) => setTimeout(resolve, 200));
elementFor("search-chats").onclick();
check("opened search from the sidebar control", elementFor("search-modal").hidden === false);
check("offered quick actions before typing", elementFor("search-actions").children.length === 2);
elementFor("search-input").fire("keydown", { key: "ArrowDown", preventDefault() {} });
check("arrow keys selected the next palette action", app.state.searchIndex === 1 && elementFor("search-input").getAttribute("aria-activedescendant") === "search-choice-1");
elementFor("search-input").fire("keydown", { key: "Enter", preventDefault() {} });
check("Enter ran the selected Open folder action", elementFor("search-modal").hidden && !elementFor("projects-modal").hidden);
app.closeOverlays();
app.openSearch();
elementFor("search-category-actions").onclick();
check("Actions hides chat results", elementFor("search-results").hidden && !elementFor("search-actions").hidden);
elementFor("search-category-chats").onclick();
check("Chats hides quick actions", elementFor("search-actions").hidden && !elementFor("search-results").hidden);
elementFor("search-category-all").onclick();
searchAnswer = [
  {
    id: "s31",
    name: "Login redirect",
    cwd: "/tmp/oxide",
    preview: "the login redirect loops",
    modified_at: 1700000300,
    snippet: "the login redirect loops",
    matches: 2,
    in_title: true,
  },
];
elementFor("search-input").value = "redirect";
elementFor("search-input").fire("input", {});
await settleSearch();
const searchRow = elementFor("search-results").children[0];
check(
  "searched the store and listed the chat the phrase is in",
  searchedFor.join(",") === "redirect" &&
    searchRow?.className.includes("search-row") &&
    searchRow.children[0].children[0].textContent === "Login redirect" &&
    searchRow.children[0].children[1].textContent === "/tmp/oxide" &&
    searchRow.children[0].children[2].textContent === "the login redirect loops" &&
    searchRow.children[1].textContent === "2 matches",
  `${searchedFor.join(",")} / ${searchRow?.children.map((child) => child.textContent).join(" | ")}`,
);
searchAnswer = [];
elementFor("search-input").value = "zzzz";
elementFor("search-input").fire("input", {});
await settleSearch();
check(
  "said a phrase nothing carries found nothing",
  elementFor("search-results").children[0]?.textContent === "No chat carries that",
  String(elementFor("search-results").children[0]?.textContent),
);
searchError = "the store is unreadable";
elementFor("search-input").value = "redirect";
elementFor("search-input").fire("input", {});
await settleSearch();
check(
  "reported a search that failed rather than an empty list",
  /the store is unreadable/.test(String(elementFor("search-results").children[0]?.textContent)),
  String(elementFor("search-results").children[0]?.textContent),
);
searchError = null;
const pendingSearches = new Map();
searchGate = (query) => new Promise((resolve, reject) => pendingSearches.set(query, { resolve, reject }));
app.state.searchSeq += 1;
const staleSearch = app.requestSearch("old", app.state.searchSeq);
app.state.searchSeq += 1;
const freshSearch = app.requestSearch("new", app.state.searchSeq);
pendingSearches.get("new").resolve([{ id: "fresh", name: "Newest answer", cwd: "/tmp/new" }]);
await freshSearch;
pendingSearches.get("old").reject("stale failure");
await staleSearch;
app.renderSearchResults();
check("an older search failure cannot replace a newer result or its error state",
  app.state.searchError === "" && app.state.searchRows[0]?.id === "fresh" &&
    elementFor("search-results").children[0]?.className.includes("search-row"));
app.state.searchSeq += 1;
const oldSuccess = app.requestSearch("older success", app.state.searchSeq);
app.state.searchSeq += 1;
const newFailure = app.requestSearch("newer failure", app.state.searchSeq);
pendingSearches.get("newer failure").reject("current failure");
await newFailure;
pendingSearches.get("older success").resolve([]);
await oldSuccess;
check("an older successful search cannot erase the current failure",
  app.state.searchError.includes("current failure"));
searchGate = null;
const searchesBeforeClose = searchedFor.length;
elementFor("search-input").value = "cancelled before scanning";
elementFor("search-input").fire("input", {});
app.closeSearch();
await settleSearch();
check("closing search cancels its pending scan", searchedFor.length === searchesBeforeClose);
app.openSearch();
document.fire("keydown", { key: "Escape", preventDefault() {} });
check("put the search away on Escape", elementFor("search-modal").hidden === true);
// Activity is what is asking for the reader: the dialog the window holds for
// them, a thread still writing, and one that finished while they were elsewhere.
// The threads this check has been driving are held aside first, so the quiet
// state is the state being read rather than whatever an earlier check left
// running.
const heldRecords = [...app.threads.entries()];
const heldActivitySessions = app.state.sessions;
const heldActivitySession = app.state.session;
app.state.sessions = [];
app.state.session = null;
app.threads.clear();
app.state.pendingApproval = null;
app.paintActivityDot();
app.openActivity();
check(
  "switched the sidebar to activity without opening an overlay",
  elementFor("sidebar-projects").hidden &&
    !elementFor("activity-panel").hidden &&
    !elementFor("activity-panel").classList.contains("overlay"),
);
check(
  "opened activity quiet when nothing is waiting",
  elementFor("activity-panel").hidden === false &&
    elementFor("activity-body").children[0]?.textContent === "Nothing is waiting on you." &&
    elementFor("activity-dot").hidden === true,
  String(elementFor("activity-body").children[0]?.textContent),
);
app.state.pendingApproval = 17;
app.paintActivityDot();
const activityBody = elementFor("activity-body");
const activityHeading = (index) => activityBody.children[index]?.textContent;
const activityRowTitle = (index) => activityBody.children[index]?.querySelector(".activity-row-title")?.textContent;
check(
  "marked the activity filter and listed the approval the window is holding",
  elementFor("activity-dot").hidden === false &&
    elementFor("filter-chats").className.includes("asking") &&
    activityHeading(0) === "Priority" &&
    activityRowTitle(1) === "A tool is waiting for your approval",
  `${elementFor("activity-dot").hidden} / ${activityHeading(0)} / ${activityRowTitle(1)}`,
);
app.state.pendingApproval = null;
app.paintActivityDot();
check(
  "let go of the filter's asking state with the approval",
  elementFor("filter-chats").className.includes("asking") === false &&
    elementFor("activity-dot").hidden === true,
  `${elementFor("filter-chats").className} / ${elementFor("activity-dot").hidden}`,
);
const activityToday = new Date();
activityToday.setHours(12, 0, 0, 0);
const activityYesterday = new Date(activityToday);
activityYesterday.setDate(activityYesterday.getDate() - 1);
const activityEarlier = new Date(activityToday);
activityEarlier.setDate(activityEarlier.getDate() - 3);
app.state.sessions = [
  { id: "feed-today", name: "Today's chat", cwd: "/tmp/oxide", preview: "A two-line preview", modified_at: activityToday.getTime() / 1000 },
  { id: "feed-pinned", name: "Pinned chat", cwd: "/tmp/oxide", pinned: true, modified_at: activityEarlier.getTime() / 1000 },
  { id: "feed-yesterday", name: "Yesterday's chat", cwd: "/tmp/oxide", modified_at: activityYesterday.getTime() / 1000 },
  { id: "feed-earlier", name: "Older chat", cwd: "/tmp/oxide", modified_at: activityEarlier.getTime() / 1000 },
];
app.state.session = "feed-today";
app.renderActivity();
check(
  "grouped activity by priority and local calendar dates without duplicating chats",
  app.activityGroups().map((group) => group.title).join(",") === "Priority,Today,Yesterday,Earlier" &&
    activityBody.querySelectorAll(".activity-row").length === 4,
);
const feedToday = activityBody.querySelectorAll(".activity-row").find((row) => row.dataset.activityRow === "feed-today");
check(
  "showed the active chat with its title, project and preview",
  feedToday?.classList.contains("active") &&
    feedToday.querySelector(".activity-row-title")?.textContent === "Today's chat" &&
    feedToday.querySelector(".activity-row-project")?.textContent === "oxide" &&
    feedToday.querySelector(".activity-row-detail")?.textContent === "A two-line preview",
);
app.threads.set("feed-today", { session: "feed-today", busy: true, unread: true });
app.paintActivityDot();
check(
  "promoted a running unread chat to priority once and drew its spinner",
  app.activityGroups()[0].rows.filter((row) => row.id === "feed-today").length === 1 &&
    activityBody.querySelectorAll(".activity-row").find((row) => row.dataset.activityRow === "feed-today")?.querySelector(".spinner"),
);
app.threads.delete("feed-today");
for (const [key, record] of heldRecords) app.threads.set(key, record);
app.state.sessions = heldActivitySessions;
app.state.session = heldActivitySession;
app.closeActivity();
check(
  "closed activity and returned the sidebar to projects",
  elementFor("activity-panel").hidden === true &&
    elementFor("sidebar-projects").hidden === false,
  String(elementFor("activity-panel").hidden),
);
// The archive lists what the sidebar leaves out, and puts one back through the
// same command the sidebar's own toast offers.
archivedAnswer = [
  { id: "s41", name: "Old login", cwd: "/tmp/oxide", preview: "old", modified_at: 1700000000 },
];
app.openArchived();
await new Promise((resolve) => setTimeout(resolve, 0));
const archivedRow = elementFor("archived-list").children[0];
check(
  "listed the archived chat with where it ran and when",
  archivedRow?.className.includes("archived-row") &&
    archivedRow.children[0].children[0].textContent === "Old login" &&
    /ago|just now/.test(String(archivedRow.children[0].children[1].textContent)) &&
    archivedRow.children[1].textContent === "Unarchive",
  archivedRow ? archivedRow.children.map((child) => child.textContent).join(" | ") : "no row",
);
calls.length = 0;
archivedRow.children[1].onclick();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "put the chat back through the command the sidebar uses",
  calls.some(([name]) => name === "unarchive_session"),
  calls.map(([name]) => name).join(","),
);
archivedAnswer = [];
await app.renderArchived();
check(
  "said the archive is empty rather than listing nothing",
  elementFor("archived-list").children[0]?.textContent === "Nothing archived in this window yet.",
  String(elementFor("archived-list").children[0]?.textContent),
);
archivedError = "the archive is unreadable";
await app.renderArchived();
check(
  "reported an archive it could not read",
  /the archive is unreadable/.test(String(elementFor("archived-list").children[0]?.textContent)),
  String(elementFor("archived-list").children[0]?.textContent),
);
archivedError = null;
archivedAnswer = null;
app.closeArchived();
// Find walks the conversation's own text: the count is what was found, and a
// transcript with no walker says so rather than counting nothing.
app.openFind();
check(
  "opened the find bar on the conversation",
  elementFor("find-bar").hidden === false && document.activeElement === elementFor("find-input"),
  String(elementFor("find-bar").hidden),
);
elementFor("find-input").value = "redirect";
elementFor("find-input").fire("input", {});
check(
  "said a transcript it cannot walk has no matches",
  elementFor("find-count").textContent === "No matches",
  String(elementFor("find-count").textContent),
);
// A DOM that can walk its text is what a real window has: the same bar counts the
// hits, walks them, and says which one is on screen.
const fakeNodes = ["the login redirect loops", "redirect again"].map((nodeValue) => ({
  nodeValue,
  parentElement: null,
}));
document.createTreeWalker = () => {
  let index = -1;
  return {
    get currentNode() {
      return fakeNodes[index];
    },
    nextNode: () => {
      if (index + 1 >= fakeNodes.length) return false;
      index += 1;
      return true;
    },
  };
};
elementFor("find-input").fire("input", {});
check(
  "counted every match the walk found",
  elementFor("find-count").textContent === "1 of 2",
  String(elementFor("find-count").textContent),
);
elementFor("find-next").onclick();
check(
  "walked to the next match and wrapped back",
  elementFor("find-count").textContent === "2 of 2",
  String(elementFor("find-count").textContent),
);
elementFor("find-prev").onclick();
elementFor("find-prev").onclick();
check(
  "walked back past the first match to the last",
  elementFor("find-count").textContent === "2 of 2",
  String(elementFor("find-count").textContent),
);
check(
  "found the phrase in the nodes it walked",
  app.findHits("redirect").length === 2 && app.findHits("").length === 0,
  String(app.findHits("redirect").length),
);
app.state.findIndex = -1;
app.openFind();
check("opening find starts at the first match", app.state.findIndex === 0);
fakeNodes.splice(0, fakeNodes.length, { nodeValue: "İİ redirect 😀", parentElement: null });
const unicodeHit = app.findHits("REDIRECT")[0];
check("find highlights original text after expanding Unicode lowercase characters",
  fakeNodes[0].nodeValue.slice(unicodeHit.start, unicodeHit.end) === "redirect");
const expandedHit = app.findHits("i")[0];
check("a match within a lowercase expansion selects the whole original character",
  fakeNodes[0].nodeValue.slice(expandedHit.start, expandedHit.end) === "İ");
let visitedFindNodes = 0;
document.createTreeWalker = () => ({
  currentNode: { nodeValue: "redirect", parentElement: null },
  nextNode: () => ++visitedFindNodes <= 1000,
});
check("find stops walking once its result limit is reached",
  app.findHits("redirect").length === 500 && visitedFindNodes === 500);
elementFor("search-input").value = "redirect";
app.state.searchPhrase = "redirect";
elementFor("search-input").value = "a newer query still waiting";
await app.openSearchRow({ id: app.state.session, cwd: app.state.project, matches: 1 });
check("a search result opens find on its phrase at the first match",
  elementFor("find-bar").hidden === false && elementFor("find-input").value === "redirect" &&
    app.state.findIndex === 0);
elementFor("find-close").onclick();
check(
  "put the bar away and forgot the matches",
  elementFor("find-bar").hidden === true && elementFor("find-count").textContent === "",
  `${elementFor("find-bar").hidden} / ${elementFor("find-count").textContent}`,
);
delete document.createTreeWalker;

const originalReviewStorageWrite = localStorage.setItem;
let savedReviewLayout = null;
localStorage.setItem = (key, value) => {
  if (key === "oxide.reviewUnified") savedReviewLayout = value;
  originalReviewStorageWrite(key, value);
};
elementFor("prompt").focus();
const reviewLayoutPress = press({ target: elementFor("review-layout") });
document.fire("mousedown", reviewLayoutPress);
document.fire("mouseup", reviewLayoutPress);
await nextTick();
check("switched the review to unified diff on its first press without replacing its content",
  reviewLayoutPress.refused === true &&
  elementFor("review-modal").classList.contains("unified") &&
    elementFor("review-layout").getAttribute("aria-pressed") === "true" &&
    savedReviewLayout === "true");
elementFor("review-layout").onclick();
check("returned the review to old/new columns", !elementFor("review-modal").classList.contains("unified"));
localStorage.setItem = originalReviewStorageWrite;
const reviewDivider = elementFor("panel-resizer");
reviewDivider.fire("keydown", { key: "ArrowLeft", preventDefault() {} });
check("resized the side panel with the keyboard", reviewDivider.getAttribute("aria-valuenow") === "376");
reviewDivider.fire("keydown", { key: "Home", preventDefault() {} });
check("clamped the side panel to its minimum", reviewDivider.getAttribute("aria-valuenow") === "300");
reviewDivider.fire("keydown", { key: "End", preventDefault() {} });
check("clamped the side panel to its maximum", reviewDivider.getAttribute("aria-valuenow") === "560");
reviewDivider.fire("dblclick", {});
check("reset the side panel width", reviewDivider.getAttribute("aria-valuenow") === "360");
console.log("the panel and its terminal");
// Changes and Editor share the right-hand body. Terminal is a separate bottom dock.
app.openPanel("review");
check(
  "opened the workspace on Changes",
  elementFor("bottom-panel").hidden === false &&
    elementFor("review-modal").hidden === false &&
    elementFor("panel-terminal").hidden === true,
  `${elementFor("bottom-panel").hidden} / ${elementFor("review-modal").hidden} / ${elementFor("panel-terminal").hidden}`,
);
const startingTerminal = app.terminalStartingView("/tmp/oxide");
check(
  "painted a terminal-shaped shell item while the shell starts",
  startingTerminal.className.includes("terminal-pane-starting") &&
    startingTerminal.querySelector(".terminal-pane-head") !== null &&
    startingTerminal.querySelector(".terminal-pane-title").textContent === "starting…" &&
    startingTerminal.querySelector(".terminal-boot-line").children[1].className === "spinner" &&
    startingTerminal.querySelector(".terminal-boot-path").textContent === "/tmp/oxide" &&
    elementFor("terminal-panes").children[0] === startingTerminal &&
    elementFor("panel-terminal").getAttribute("aria-busy") === "true",
  `${startingTerminal.className} / ${elementFor("panel-terminal").getAttribute("aria-busy")}`,
);
app.clearTerminalStarting();
await app.openTerminal();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "opened the default shell in the bottom Terminal dock",
  terminalOpened.length === 1 &&
    terminalOpened[0].project === "/tmp/oxide" &&
    app.state.terminal.focused === 7 &&
    elementFor("panel-terminal").hidden === false &&
    elementFor("review-modal").hidden === true &&
    document.activeElement === app.focusedTerminalPane().surface,
  `${JSON.stringify(terminalOpened[0])} / ${app.state.terminal.focused}`,
);
check(
  "docked Terminal below the conversation with its shell item",
  elementFor("bottom-panel").classList.contains("terminal-mode") &&
    elementFor("terminal-resizer").hidden === false &&
    app.focusedTerminalPane().section.children[0].className === "terminal-pane-head" &&
    app.focusedTerminalPane().section.querySelector(".terminal-pane-title").textContent === "zsh" &&
    app.focusedTerminalPane().section.querySelector(".terminal-pane-cwd").textContent === "/tmp/oxide",
  `${elementFor("bottom-panel").className} / ${app.focusedTerminalPane()?.section.outline()}`,
);
const terminalResizer = elementFor("terminal-resizer");
const startingHeight = Number(terminalResizer.getAttribute("aria-valuenow"));
terminalResizer.fire("keydown", { key: "ArrowUp", preventDefault() {} });
check(
  "resized the conversation and terminal together",
  Number(terminalResizer.getAttribute("aria-valuenow")) === startingHeight + 16 &&
    document.body.style.getPropertyValue("--terminal-height") === `${startingHeight + 16}px`,
  `${startingHeight} / ${terminalResizer.getAttribute("aria-valuenow")}`,
);
check(
  "moved every terminal action into the shell item",
  sheet.includes(".terminal-panes {") &&
    sheet.includes("--terminal-bg:") &&
    sheet.includes(".terminal-pane-head {") &&
    !sheet.includes(".terminal-bar {") &&
    !shell.includes('class="terminal-bar"') &&
    app.focusedTerminalPane().newTerminal.getAttribute("aria-label") === "New terminal" &&
    app.focusedTerminalPane().splitRight.getAttribute("aria-label") === "Split terminal right" &&
    app.focusedTerminalPane().splitDown.getAttribute("aria-label") === "Split terminal down" &&
    app.focusedTerminalPane().clear.getAttribute("aria-label") === "Clear terminal" &&
    app.focusedTerminalPane().maximize.getAttribute("aria-label") === "Enter fullscreen view" &&
    app.focusedTerminalPane().close.getAttribute("aria-label") === "Hide the panel" &&
    !hiddenAtRest(rowBodies(".terminal-pane-controls")) &&
    !/pointer-events/.test(rowBodies(".terminal-pane-controls")),
);
const terminalToolbarPointerPress = {
  button: 0,
  target: app.focusedTerminalPane().maximize,
  preventDefault() {
    this.defaultPrevented = true;
  },
};
app.focusedTerminalPane().surface.focus();
const terminalToolbarPointerEvent = {
  type: "pointerdown",
  ...terminalToolbarPointerPress,
};
document.fire("pointerdown", terminalToolbarPointerEvent);
check(
  "kept a terminal toolbar pointer press from spending its first click on focus",
  terminalToolbarPointerEvent.defaultPrevented === true,
  String(terminalToolbarPointerEvent.defaultPrevented),
);
check(
  "answered that pointer press without waiting for a second click",
  document.body.classList.contains("panel-fullscreen") &&
    document.body.classList.contains("terminal-maximized") &&
    app.focusedTerminalPane().maximize.getAttribute("aria-pressed") === "true",
);
const lateTerminalClick = press({ target: app.focusedTerminalPane().maximize, isTrusted: true });
document.fire("click", lateTerminalClick);
if (!lateTerminalClick.stopped) app.focusedTerminalPane().maximize.onclick(lateTerminalClick);
check(
  "consumed the native click paired with a terminal toolbar press",
  lateTerminalClick.stopped === true &&
    document.body.classList.contains("panel-fullscreen") &&
    document.body.classList.contains("terminal-maximized"),
);
app.toggleTerminalMaximized();
check(
  "drew the shell's cursor as its own terminal cell",
  app.focusedTerminalPane().surface.children[0]?.querySelector(".terminal-cursor")?.textContent === "\u00a0",
);
await app.splitTerminal("row");
check(
  "split Terminal right with independent focused panes",
  app.state.terminal.panes.length === 2 &&
    app.state.terminal.layout === "row" &&
    app.state.terminal.focused === 8 &&
    elementFor("terminal-panes").dataset.layout === "row" &&
    elementFor("terminal-panes").children.length === 3 &&
    elementFor("terminal-panes").children[1].className === "terminal-divider",
  `${app.state.terminal.panes.length} / ${elementFor("terminal-panes").dataset.layout}`,
);
check(
  "gave both shell items their own controls",
  app.state.terminal.panes.every((pane) =>
    pane.section.querySelector(".terminal-pane-controls").children.length === 6 &&
      pane.splitRight.disabled &&
      pane.splitDown.disabled &&
      pane.close.getAttribute("aria-label") === "Close terminal pane"
  ),
);
await app.closeTerminalPane(8);
check("closed the split pane and returned to one shell", app.state.terminal.panes.length === 1 &&
  app.state.terminal.focused === 7 && elementFor("terminal-panes").dataset.layout === "single");
await app.splitTerminal("column");
check(
  "split Terminal down when requested",
  app.state.terminal.panes.length === 2 &&
    app.state.terminal.layout === "column" &&
    elementFor("terminal-panes").dataset.layout === "column",
);
await app.closeTerminalPane(9);
check(
  "kept Terminal and Pull requests out of the project summary and workspace tabs",
  !shell.includes('id="details-terminal"') &&
    !shell.includes('id="details-pull-requests"') &&
    !shell.includes('id="panel-tab-terminal"') &&
    !shell.includes('id="panel-tab-pulls"') &&
    !shell.includes('id="panel-pulls"'),
);
await app.openTerminal();
terminalWrites.length = 0;
app.clearTerminal();
check(
  "cleared the surface and asked the shell for a fresh prompt",
  app.focusedTerminalPane().surface.children.length === 1 &&
    app.focusedTerminalPane().surface.children[0].children.length === 1 &&
    app.focusedTerminalPane().surface.children[0].children[0].className === "terminal-cursor" &&
    terminalWrites.join("|") === "\x0c",
  terminalWrites.join("|"),
);
const terminalSurfaceBeforeMaximize = app.focusedTerminalPane().surface;
terminalSurfaceBeforeMaximize.focus();
const maximizePress = press({ target: app.focusedTerminalPane().maximize });
document.fire("mousedown", maximizePress);
check(
  "took a Terminal toolbar press while the shell held focus",
  maximizePress.refused === true && document.activeElement === null,
  `${maximizePress.refused} / ${document.activeElement?.id ?? "(none)"}`,
);
document.fire("mouseup", maximizePress);
await nextTick();
check(
  "gave Terminal a one-press fullscreen and restore control",
  document.body.classList.contains("panel-fullscreen") &&
    document.body.classList.contains("terminal-maximized") &&
    app.focusedTerminalPane().maximize.getAttribute("aria-pressed") === "true" &&
    app.focusedTerminalPane().maximize.getAttribute("aria-label") === "Exit fullscreen view",
);
app.toggleTerminalMaximized();
check(
  "restored the conversation above Terminal",
  !document.body.classList.contains("panel-fullscreen") &&
    !document.body.classList.contains("terminal-maximized") &&
    app.focusedTerminalPane().maximize.getAttribute("aria-pressed") === "false",
);
// What the shell writes is drawn: colours are runs, a carriage return goes back
// to the start of the line, and a line feed starts the next one.
app.terminalFeed("\x1b[31mred\x1b[0m plain\r\nsecond");
await new Promise((resolve) => setTimeout(resolve, 30));
const termLines = app.focusedTerminalPane().surface.children;
const terminalLineText = (row) => row.children
  .map((child) => child.textContent)
  .map((text) => (text === "\u00a0" ? "" : text))
  .join("");
const firstLine = termLines[0]?.children ?? [];
check(
  "drew the shell's colours as runs of a line",
  termLines.length === 2 &&
    firstLine.length === 2 &&
    firstLine[0].textContent === "red" &&
    firstLine[0].style.color === app.terminalColor("31") &&
    firstLine[1].textContent === " plain" &&
    !firstLine[1].style.color &&
    termLines[1].children[0].textContent === "second",
  `${termLines.length} lines / ${firstLine.map((span) => span.textContent).join("|")}`,
);
check(
  "named the colours a shell asks for",
  app.terminalColor("31") === "#e06c75" &&
    /^rgb\(/.test(app.terminalColor(String(256 + 196))) &&
    app.terminalColor("") === "",
  `${app.terminalColor("31")} / ${app.terminalColor("452")}`,
);
// A carriage return on a line whose text is longer than what follows overwrites
// from the start rather than appending, which is what a progress line does.
app.terminalFeed("\rX");
await new Promise((resolve) => setTimeout(resolve, 30));
check(
  "wrote over the line a carriage return went back to",
  terminalLineText(app.focusedTerminalPane().surface.children[1]) === "Xecond",
  terminalLineText(app.focusedTerminalPane().surface.children[1]),
);
// A sequence that arrives in two chunks waits for the rest rather than painting
// half of itself as text.
app.terminalFeed("\x1b[3");
app.terminalFeed("2mgreen");
await new Promise((resolve) => setTimeout(resolve, 30));
const lastLine = app.focusedTerminalPane().surface.children.at(-1).children;
const colored = lastLine.find((span) => span.textContent === "green");
check(
  "waited for the rest of a split sequence",
  colored?.textContent === "green" && colored?.style.color === app.terminalColor("32"),
  `${lastLine.map((span) => span.textContent).join("|")} / ${colored?.style.color}`,
);
// A long sequence can be cut anywhere, and a private one is a mode, not text.
app.terminalFeed("\r\n\x1b[38;5;");
app.terminalFeed("7;49mgrey\x1b[>4;2m\x1b[?1u plain\x1b[0m");
await new Promise((resolve) => setTimeout(resolve, 30));
const splitLine = app.focusedTerminalPane().surface.children.at(-1);
check(
  "read a long split sequence and private modes without painting their bytes",
  terminalLineText(splitLine) === "grey plain" &&
    splitLine.children.find((span) => span.textContent.startsWith("grey"))?.style.color === app.terminalColor("263") &&
    !splitLine.children.some((span) => span.style.textDecoration === "underline"),
  `${terminalLineText(splitLine)} / ${splitLine.outline()}`,
);
// A full-screen program positions its cursor on the screen it can see and
// leaves the shell's output as it found it.
const beforeAlternate = app.focusedTerminalPane().surface.children.map(terminalLineText).join("\n");
app.terminalFeed("\x1b[?1049h\x1b[1;1HNx view\x1b[3;2Hrow three");
await new Promise((resolve) => setTimeout(resolve, 30));
const alternate = app.focusedTerminalPane().surface.children.map(terminalLineText);
app.terminalFeed("\x1b[?1049l");
await new Promise((resolve) => setTimeout(resolve, 30));
check(
  "drew a full-screen program on its own screen and restored the shell's output after it",
  alternate[0] === "Nx view" && alternate[2] === " row three" &&
    app.focusedTerminalPane().surface.children.map(terminalLineText).join("\n") === beforeAlternate,
  `${JSON.stringify(alternate)}`,
);
// The shell does its own line editing, so the window sends the keys rather than
// keeping a buffer of its own.
terminalWrites.length = 0;
const sendKey = (key, extra = {}) => app.terminalKey({ key, preventDefault() {}, ...extra });
// The native Edit menu reaches the focused editing host, not `terminalKey`.
// Exercise paste, copy, cut and input from that path as the host would.
const terminalSurface = app.focusedTerminalPane().surface;
check(
  "made the terminal an editing host for native copy and paste",
  terminalSurface.getAttribute("contenteditable") === "true" &&
    terminalSurface.getAttribute("autocapitalize") === "off" &&
    terminalSurface.getAttribute("autocorrect") === "off" &&
    terminalSurface.spellcheck === false,
  terminalSurface.outline(),
);
// Focusing a terminal pane by clicking it changes only which shell owns the
// keyboard. Rebuilding the pane here replaced the surface and reset the output
// the reader had scrolled to.
terminalSurface.scrollTop = 42;
const terminalSection = app.focusedTerminalPane().section;
terminalSurface.dispatchEvent({ type: "click" });
check(
  "kept a clicked terminal's surface and scroll position in place",
  app.focusedTerminalPane().surface === terminalSurface &&
    app.focusedTerminalPane().section === terminalSection &&
    terminalSurface.scrollTop === 42,
  `${app.focusedTerminalPane().surface === terminalSurface} / ${terminalSurface.scrollTop}`,
);
let nativePastePrevented = false;
terminalSurface.dispatchEvent({
  type: "paste",
  clipboardData: { getData: () => "echo native paste" },
  preventDefault() {
    nativePastePrevented = true;
  },
});
check(
  "sent a native Edit-menu paste to the shell",
  nativePastePrevented && terminalWrites.join("|") === "echo native paste",
  JSON.stringify(terminalWrites),
);
let emptyCopyPrevented = false;
terminalSurface.dispatchEvent({
  type: "copy",
  preventDefault() {
    emptyCopyPrevented = true;
  },
});
check("kept a native copy from taking the whole terminal", emptyCopyPrevented);
const originalMixedSelection = globalThis.window.getSelection;
globalThis.window.getSelection = () => ({
  isCollapsed: false,
  rangeCount: 1,
  getRangeAt: () => ({
    startContainer: app.focusedTerminalPane().surface,
    endContainer: elementFor("transcript"),
  }),
  toString: () => "half a shell and half a chat",
});
let mixedCopyPrevented = false;
terminalSurface.dispatchEvent({
  type: "copy",
  preventDefault() {
    mixedCopyPrevented = true;
  },
});
check("left a copy that crossed into the conversation to the window", !mixedCopyPrevented);
check("left the mixed-selection copy chord to the window", sendKey("c", { metaKey: true }) === false);
globalThis.window.getSelection = originalMixedSelection;
let terminalCutPrevented = false;
terminalSurface.dispatchEvent({
  type: "cut",
  preventDefault() {
    terminalCutPrevented = true;
  },
});
check("kept a native cut from editing terminal output", terminalCutPrevented);
let nativeInputPrevented = false;
terminalSurface.dispatchEvent({
  type: "beforeinput",
  preventDefault() {
    nativeInputPrevented = true;
  },
});
check("kept the editing host from changing terminal output", nativeInputPrevented);
terminalWrites.length = 0;
clipboardTextAnswer = "/tmp/native-paste.png";
nativeClipboardReads = 0;
terminalSurface.dispatchEvent({
  type: "paste",
  clipboardData: { getData: () => "" },
  preventDefault() {},
});
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "read a native non-text paste through the host without asking WebKit",
  terminalWrites.join("|") === "/tmp/native-paste.png" && nativeClipboardReads === 0,
  `${JSON.stringify(terminalWrites)} / ${nativeClipboardReads} webview reads`,
);
terminalWrites.length = 0;
app.focusedTerminalPane().screen.bracketedPaste = true;
app.pasteTerminalText("echo one\r\necho two");
app.focusedTerminalPane().screen.bracketedPaste = false;
app.pasteTerminalText("echo three\necho four");
check(
  "kept a bracketed paste intact and sent plain line feeds as Enter",
  terminalWrites.join("|") ===
    "\x1b[200~echo one\necho two\x1b[201~|echo three\recho four",
  JSON.stringify(terminalWrites),
);
terminalWrites.length = 0;
clipboardTextAnswer = "echo pasted";
check("left the native terminal paste chord to the editing host", sendKey("v", { metaKey: true }) === false);
await new Promise((resolve) => setTimeout(resolve, 0));
check("did not paste twice from the terminal key handler", terminalWrites.length === 0);
terminalWrites.length = 0;
check(
  "kept the terminal's explicit paste fallback",
  sendKey("v", { ctrlKey: true, shiftKey: true }),
);
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "pasted the clipboard through the explicit fallback",
  terminalWrites.join("|") === "echo pasted",
  JSON.stringify(terminalWrites),
);
terminalWrites.length = 0;
const originalTerminalSelection = globalThis.window.getSelection;
globalThis.window.getSelection = () => ({
  isCollapsed: false,
  rangeCount: 1,
  getRangeAt: () => ({
    startContainer: app.focusedTerminalPane().surface,
    endContainer: app.focusedTerminalPane().surface,
  }),
  toString: () => "selected shell output",
});
copiedTexts.length = 0;
check("claimed the terminal copy shortcut", sendKey("c", { metaKey: true }));
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "copied the terminal's selected output",
  copiedTexts.at(-1) === "selected shell output",
  copiedTexts.join("|"),
);
globalThis.window.getSelection = originalTerminalSelection;
terminalWrites.length = 0;
check(
  "sent the keys a shell reads",
  sendKey("Enter") &&
    sendKey("Backspace") &&
    sendKey("ArrowUp") &&
    sendKey("a") &&
    sendKey("c", { ctrlKey: true }) &&
    sendKey("k", { metaKey: true }) === false,
  terminalWrites.join("|"),
);
check(
  "sent them as the bytes a terminal expects",
  terminalWrites.join("|") === "\r|\x7f|\x1b[A|a|\u0003",
  JSON.stringify(terminalWrites),
);
// Closing the panel ends the shell: a terminal nobody can see must not keep a
// process alive.
app.hidePanel();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "put the shell away with the panel",
  elementFor("bottom-panel").hidden === true &&
    elementFor("terminal-resizer").hidden === true &&
    elementFor("review-modal").hidden === true &&
    !elementFor("bottom-panel").classList.contains("terminal-mode") &&
    !document.body.classList.contains("terminal-maximized") &&
    app.state.terminal.panes.length === 0 &&
    app.state.terminal.focused === null &&
    terminalClosed.includes(7),
  `${elementFor("bottom-panel").hidden} / ${terminalClosed.join(",")}`,
);
app.togglePanel("review");
check("brought the panel back", elementFor("bottom-panel").hidden === false);
app.hidePanel();
check("put it away again", elementFor("bottom-panel").hidden === true);

console.log("the next message, and side chats");
app.state.project = "/tmp/oxide";
app.state.session = "s31";
app.state.prefs.predictions = false;
predictedFor.length = 0;
await app.maybePredict();
check(
  "asked for nothing while the reader has not asked for suggestions",
  predictedFor.length === 0 && elementFor("prediction").hidden === true,
  `${predictedFor.length} / ${elementFor("prediction").hidden}`,
);
app.state.prefs.predictions = true;
predictedFor.length = 0;
await app.maybePredict();
check(
  "offered the next message the model suggested",
  predictedFor.length === 1 &&
    predictedFor[0].project === "/tmp/oxide" &&
    predictedFor[0].id === "s31" &&
    elementFor("prediction").hidden === false &&
    elementFor("prediction-text").textContent === "Run the tests again",
  `${JSON.stringify(predictedFor[0])} / ${elementFor("prediction-text").textContent}`,
);
const predictionComposer = elementFor("prompt");
predictionComposer.value = "";
predictionComposer.fire("keydown", { key: "Tab", shiftKey: false, preventDefault() {}, stopPropagation() {} });
check(
  "took Tab as the suggestion, as a draft rather than a message",
  predictionComposer.value === "Run the tests again" &&
    elementFor("prediction").hidden === true &&
    !calls.some(([name]) => name === "send_prompt"),
  `${predictionComposer.value} / ${elementFor("prediction").hidden}`,
);
app.showPrediction("and then push");
predictionComposer.fire("input", {});
check(
  "put the suggestion away as soon as the reader typed",
  elementFor("prediction").hidden === true,
  String(elementFor("prediction").hidden),
);
predictionComposer.value = "";
app.showPrediction("one thing");
predictError = "no credential";
await app.maybePredict();
check(
  "said nothing when the model could not answer",
  elementFor("prediction").hidden === true,
  String(elementFor("prediction").hidden),
);
predictError = null;
// A side chat starts from the conversation on screen and is a thread of its own.
forked.length = 0;
const tabsBefore = app.chatTabs.length;
await app.runSlashCommand("/side");
check(
  "started a side chat from the chat on screen",
  forked.length === 1 &&
    forked[0].project === "/tmp/oxide" &&
    forked[0].id === "s31" &&
    forked[0].name === "Side chat" &&
    app.chatTabs.length === tabsBefore + 1 &&
    app.state.session === "s-fork",
  `${JSON.stringify(forked[0])} / ${app.chatTabs.length} / ${app.state.session}`,
);
app.state.session = "s31";

console.log("a file the conversation produced");
await app.openFile("notes.md");
check(
  "opened a file the conversation produced",
  elementFor("file-modal").hidden === false &&
    elementFor("file-title").textContent === "notes.md" &&
    elementFor("file-body").children[0].className === "file-rendered" &&
    elementFor("file-body").children[0].innerHTML.includes("Title"),
  `${elementFor("file-modal").hidden} / ${elementFor("file-body").children[0]?.className}`,
);
check(
  "offered the source of a file it renders",
  elementFor("file-mode").hidden === false && elementFor("file-mode").textContent === "Source",
  String(elementFor("file-mode").textContent),
);
elementFor("file-mode").onclick();
check(
  "showed the text when the reader asked for it",
  elementFor("file-body").children[0].className === "file-source" &&
    elementFor("file-body").children[0].textContent.includes("Body") &&
    elementFor("file-mode").textContent === "Preview",
  `${elementFor("file-body").children[0]?.className} / ${elementFor("file-mode").textContent}`,
);
fileAnswer = { path: "shot.png", kind: "image", text: "", data_url: "data:image/png;base64,AAA", truncated: false };
await app.openFile("shot.png");
check(
  "painted an image as a picture and offered no source of it",
  elementFor("file-body").children[0].tagName === "IMG" &&
    elementFor("file-body").children[0].src === "data:image/png;base64,AAA" &&
    elementFor("file-mode").hidden === true,
  `${elementFor("file-body").children[0]?.tagName} / ${elementFor("file-mode").hidden}`,
);
const table = app.csvTable("name,count\nalpha,2\nbeta,3");
check(
  "read a CSV as a table with its first row in the head",
  table.children.length === 3 &&
    table.children[0].children[0].tagName === "TH" &&
    table.children[1].children[1].textContent === "2",
  `${table.children.length} / ${table.children[0].children[0]?.tagName}`,
);
fileAnswer = { path: "big.log", kind: "text", text: "a line", data_url: "", truncated: true };
await app.openFile("big.log");
check(
  "said a file was cut where the viewer stops",
  elementFor("file-body").children.length === 2 &&
    /cut here/.test(String(elementFor("file-body").children[1].textContent)),
  String(elementFor("file-body").children[1]?.textContent),
);
fileError = "the file is gone";
await app.openFile("missing.md");
check(
  "reported a file it could not read",
  /the file is gone/.test(String(elementFor("file-body").children[0].textContent)),
  String(elementFor("file-body").children[0].textContent),
);
fileError = null;
document.fire("keydown", { key: "Escape", preventDefault() {} });
check("put the viewer away on Escape", elementFor("file-modal").hidden === true);

console.log("the right-hand editor");
check(
  "named the language from the file rather than a fixed editor",
  app.editorLanguage("src/main.rs").id === "rust" &&
    app.editorLanguage("src/main.tsx").id === "typescript" &&
    app.editorLanguage("Dockerfile").id === "dockerfile" &&
    app.editorLanguage("notes.unknown").id === "plaintext",
  `${app.editorLanguage("src/main.rs").id} / ${app.editorLanguage("notes.unknown").id}`,
);
await app.openEditorFile("src/main.rs");
check(
  "opened a project file in the dock beside the conversation",
  !elementFor("bottom-panel").hidden &&
    !elementFor("editor-modal").hidden &&
    elementFor("review-modal").hidden &&
    elementFor("editor-title").textContent === "main.rs" &&
    elementFor("editor-language").textContent === "Rust" &&
    elementFor("editor-fallback").value === "fn main() {}\n" &&
    elementFor("editor-toggle").getAttribute("aria-expanded") === "true",
  `${elementFor("bottom-panel").hidden} / ${elementFor("editor-title").textContent}`,
);
check(
  "opened a clean file without an enabled save",
  app.editorState.dirty === false && elementFor("editor-save").disabled === true,
  `${app.editorState.dirty} / ${elementFor("editor-save").disabled}`,
);
elementFor("editor-fallback").value = "fn main() {\n    println!(\"hi\");\n}\n";
elementFor("editor-fallback").fire("input", {});
check(
  "marked the file modified as the reader typed",
  app.editorState.dirty &&
    elementFor("editor-save").disabled === false &&
    elementFor("editor-save-state").textContent === "Modified" &&
    elementFor("editor-revert").hidden === false,
  `${elementFor("editor-save-state").textContent} / ${elementFor("editor-save").disabled}`,
);
await app.saveEditorFile();
await nextTick();
check(
  "saved the exact text against the version it opened",
  editorSaves.length === 1 &&
    editorSaves[0].path === "src/main.rs" &&
    editorSaves[0].digest === "digest-one" &&
    editorSaves[0].text.includes("println!") &&
    app.editorState.dirty === false &&
    app.editorState.digest === "digest-2" &&
    elementFor("editor-save").disabled === true,
  `${JSON.stringify(editorSaves[0])} / ${app.editorState.digest}`,
);
editorSaveError = "main.rs changed on disk; reopen it before saving.";
elementFor("editor-fallback").value += "// local\n";
elementFor("editor-fallback").fire("input", {});
await app.saveEditorFile();
check(
  "kept the edit when a turn had changed the file on disk",
  app.editorState.dirty &&
    elementFor("editor-fallback").value.endsWith("// local\n") &&
    String(elementFor("editor-message").textContent).includes("changed on disk"),
  `${app.editorState.dirty} / ${elementFor("editor-message").textContent}`,
);
editorSaveError = null;
await app.openEditorFile("src/main.rs", null, true);
check(
  "reopened the file and took the new disk version as its baseline",
  app.editorState.dirty === false && elementFor("editor-fallback").value === "fn main() {}\n",
);
await app.closeEditorFile();
check(
  "closed a clean editor and the dock with it",
  app.editorState.path === null &&
    elementFor("editor-modal").hidden &&
    elementFor("bottom-panel").hidden,
);
await app.openEditorPanel();
check(
  "listed the project files from the editor's own picker",
  !elementFor("editor-modal").hidden &&
    !elementFor("editor-file-picker").hidden &&
    elementFor("editor-file-list").children.length === 3 &&
    elementFor("editor-file-list").children.every((row) => row.tagName === "BUTTON"),
  elementFor("editor-file-list").children.map((row) => row.textContent).join(" / "),
);
elementFor("editor-file-search").value = "lib";
elementFor("editor-file-search").fire("input", {});
check(
  "narrowed the project files as the reader searched",
  elementFor("editor-file-list").children.length === 1 &&
    elementFor("editor-file-list").children[0].outline().includes("src/lib.rs"),
  elementFor("editor-file-list").children.map((row) => row.outline()).join(" / "),
);
document.fire("keydown", { key: "Escape", preventDefault() {} });
check(
  "put the file picker away before the dock",
  elementFor("editor-file-picker").hidden && !elementFor("editor-modal").hidden,
);
elementFor("editor-fullscreen").click();
check(
  "expanded the editor over the conversation from its own header",
  document.body.classList.contains("panel-fullscreen") &&
    elementFor("editor-fullscreen").getAttribute("aria-pressed") === "true" &&
    elementFor("editor-fullscreen").getAttribute("aria-label") === "Exit fullscreen view",
  `${document.body.className} / ${elementFor("editor-fullscreen").getAttribute("aria-label")}`,
);
document.fire("keydown", { key: "Escape", preventDefault() {} });
check(
  "returned the editor to the dock without closing it",
  !document.body.classList.contains("panel-fullscreen") &&
    !elementFor("editor-modal").hidden,
  `${document.body.className} / ${elementFor("editor-modal").hidden}`,
);

console.log("the system's own notifications");
notified.length = 0;
document.hasFocus = () => true;
app.state.prefs.notifications = "background";
app.notifyFinished("the login fix");
check(
  "left a turn in the background unannounced while the window is in front",
  notified.length === 0,
  JSON.stringify(notified),
);
document.hasFocus = () => false;
app.notifyFinished("the login fix");
check(
  "announced a finished turn while the window was behind something",
  notified.length === 1 && notified[0].body === "the login fix is ready.",
  JSON.stringify(notified),
);
notified.length = 0;
document.hasFocus = () => true;
app.state.prefs.notifications = "always";
app.notifyFinished("the login fix");
check(
  "announced every turn when that is what the reader chose",
  notified.length === 1,
  JSON.stringify(notified),
);
notified.length = 0;
app.state.prefs.notifications = "off";
document.hasFocus = () => false;
app.notifyFinished("the login fix");
check("never announced a turn when the reader said never", notified.length === 0, JSON.stringify(notified));
// A tool waiting for approval and a question waiting for an answer have their own
// switches, and are announced even with turn notifications off.
notified.length = 0;
app.state.prefs.notify_approvals = true;
app.showApproval({ id: 1, tool: "bash", detail: "rm -rf" });
check(
  "announced the tool the window is holding for an answer",
  notified.length === 1 && notified[0].title === "A tool is waiting for approval" && notified[0].body === "bash",
  JSON.stringify(notified),
);
notified.length = 0;
app.state.prefs.notify_approvals = false;
app.showApproval({ id: 2, tool: "bash" });
check("kept quiet about an approval when that switch is off", notified.length === 0, JSON.stringify(notified));
elementFor("approval").hidden = true;
app.state.pendingApproval = null;
app.state.prefs.notify_approvals = true;
// The badge is the threads that finished unread, and the same number is not sent
// twice.
badges.length = 0;
app.state.badge = -1;
for (const record of app.threads.values()) record.unread = false;
app.paintBadge();
badges.length = 0;
const unreadRecord = app.threads.get([...app.threads.keys()][0]);
if (unreadRecord) unreadRecord.unread = true;
app.paintBadge();
app.paintBadge();
check(
  "put the unread count on the dock once",
  badges.length === 1 && badges[0] === 1,
  JSON.stringify(badges),
);
if (unreadRecord) unreadRecord.unread = false;
app.paintBadge();
check("cleared it when nothing was unread", badges.at(-1) === 0, JSON.stringify(badges));
// A turn keeps the machine awake only if the reader asked, and only while it runs.
awakeCalls.length = 0;
app.state.prefs.keep_awake = false;
app.state.busy = true;
app.paintAwake();
check("let the machine sleep when the reader did not ask", awakeCalls.length === 0, JSON.stringify(awakeCalls));
app.state.prefs.keep_awake = true;
app.paintAwake();
app.state.busy = false;
app.paintAwake();
check(
  "held the machine awake for the turn and let go after it",
  awakeCalls.join(",") === "true,false",
  JSON.stringify(awakeCalls),
);
app.state.prefs.notifications = "background";

console.log("memories");
memoryRows = [
  { id: "m1", content: "Prefers small, focused commits", tags: ["style"], scope: "Project", created_at: 1 },
  { id: "m2", content: "Runs tests before pushing", tags: [], scope: "User", created_at: 2 },
];
app.openSettings("memories");
await new Promise((resolve) => setTimeout(resolve, 0));
const memoryList = elementFor("memory-list");
check(
  "listed what the agent was asked to remember",
  elementFor("settings-page-memories").hidden === false &&
    memoryList.children.length === 2 &&
    memoryList.children[0].children[0].textContent === "Prefers small, focused commits" &&
    memoryList.children[0].children[1].textContent === "project · #style",
  `${elementFor("settings-page-memories").hidden} / ${memoryList.children.length}`,
);
forgotten.length = 0;
memoryList.children[1].children[2].onclick();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "forgot one, and repainted without it",
  forgotten.join(",") === "m2" && elementFor("memory-list").children.length === 1,
  `${forgotten.join(",")} / ${elementFor("memory-list").children.length}`,
);
memoryRows = [];
await app.renderMemories();
check(
  "said nothing has been remembered rather than showing an empty list",
  elementFor("memory-list").children[0].textContent === "Nothing has been remembered yet.",
  String(elementFor("memory-list").children[0].textContent),
);
memoriesError = "the memory store is unreadable";
await app.renderMemories();
check(
  "reported memories it could not read",
  /the memory store is unreadable/.test(String(elementFor("memory-list").children[0].textContent)),
  String(elementFor("memory-list").children[0].textContent),
);
memoriesError = null;
app.closeSettings();

console.log("work items and delivery");
{
  const project = app.state.project;
  const worktree = app.state.worktree;
  const session = app.state.session;
  workItemRows = [];
  app.state.project = "/work/oxide";
  app.state.worktree = null;
  app.state.session = "work-thread";
  app.state.git = { repo: true, branch: "oxide/checkout-retry" };
  elementFor("work-item-name").value = "Fix checkout retries";
  elementFor("work-item-brief").value = "Retry transient checkout failures once.";
  elementFor("work-item-acceptance").value = "Focused tests pass\nDraft PR is linked";
  calls.length = 0;
  await app.createWorkItemFromForm({ preventDefault() {} });
  await nextTick();
  check(
    "created a durable work item and bound it to the thread",
    workItemRows[0]?.title === "Fix checkout retries" &&
      workItemRows[0]?.acceptance.length === 2 &&
      app.visibleThread().workItem === workItemRows[0].id &&
      elementFor("work-item-label").textContent === "Fix checkout retries",
    JSON.stringify(workItemRows[0]),
  );
  calls.length = 0;
  await app.dispatchCurrentWorkItem();
  check(
    "dispatched the work item in an isolated worker checkout",
    projectCalls("dispatch_work_item").at(-1)?.[1].id === workItemRows[0].id &&
      projectCalls("dispatch_work_item").at(-1)?.[1].project === "/work/oxide",
    JSON.stringify(projectCalls("dispatch_work_item").at(-1)),
  );

  calls.length = 0;
  app.openDeliver();
  check(
    "prefilled delivery from the work item contract",
    !elementFor("deliver-modal").hidden &&
      elementFor("deliver-name").value === "Fix checkout retries" &&
      elementFor("deliver-body").value.includes("Focused tests pass"),
  );
  await app.submitDelivery();
  check(
    "committed only through the delivery bridge and linked its draft PR",
    projectCalls("deliver_change").at(-1)?.[1].workItem === workItemRows[0].id &&
      projectCalls("deliver_change").at(-1)?.[1].draft === true &&
      projectCalls("deliver_change").at(-1)?.[1].project === "/work/oxide",
    JSON.stringify(projectCalls("deliver_change").at(-1)),
  );
  app.state.project = project;
  app.state.worktree = worktree;
  app.state.session = session;
  workItemRows = [];
}

console.log("staging a change from the review");
// The action a row offers is the one that applies: a staged change can be taken
// back, a working-tree change can be staged, and a tracked file can be reverted.
repositoryStates = [
  { path: "src/agent.rs", staged: true, worktree: true, untracked: false },
  { path: "fresh.md", staged: false, worktree: true, untracked: true },
];
await app.readRepositoryIndex("/tmp/oxide");
const stagedActions = app.changeActions({ path: "src/agent.rs" });
const freshActions = app.changeActions({ path: "fresh.md" });
const labelsOf = (node) => node.children.map((child) => child.textContent).join(",");
check(
  "offered the action each file's state allows",
  labelsOf(stagedActions) === "Stage,Unstage,Revert,Open" &&
    labelsOf(freshActions) === "Stage,Open",
  `${labelsOf(stagedActions)} / ${labelsOf(freshActions)}`,
);
shaped.length = 0;
stagedActions.children[0].onclick({ stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "asked git to stage the file the row names",
  shaped.length === 1 &&
    shaped[0].action === "stage" &&
    shaped[0].path === "src/agent.rs" &&
    shaped[0].project === "/tmp/oxide",
  JSON.stringify(shaped),
);
// Reverting throws work away, so it asks first and does nothing when the answer
// is no.
shaped.length = 0;
stagedActions.children[2].onclick({ stopPropagation() {} });
await new Promise((resolve) => setTimeout(resolve, 0));
const asked = elementFor("confirm-modal").hidden === false;
elementFor("confirm-cancel").onclick();
await new Promise((resolve) => setTimeout(resolve, 0));
check(
  "asked before reverting, and did nothing when told no",
  asked && shaped.length === 0,
  `${asked} / ${JSON.stringify(shaped)}`,
);

console.log("sidebar resizing");
await app.openCustomize();
const chatSidebar = document.createElement("aside");
const originalQuerySelector = document.querySelector;
document.querySelector = (selector) =>
  selector === ".sidebar:not(.customize-sidebar)" ? chatSidebar : originalQuerySelector(selector);
const sidebarWidthStorage = new Map([["oxide.sidebarWidth", "268"]]);
const originalSidebarWidthRead = localStorage.getItem;
localStorage.getItem = (key) => sidebarWidthStorage.get(key) ?? null;
app.initSidebarResize();
check(
  "ignored the pre-alignment saved sidebar width",
  chatSidebar.style.width === "300px" && elementFor("sidebar-resizer").getAttribute("aria-valuenow") === "300",
  `${chatSidebar.style.width} / ${elementFor("sidebar-resizer").getAttribute("aria-valuenow")}`,
);
elementFor("sidebar-resizer").fire("pointerdown", {
  preventDefault() {},
  pointerId: 1,
  clientX: 40,
});
elementFor("sidebar-resizer").fire("pointermove", { clientX: 64 });
check(
  "resized the shared navigation sidebar on the Plugins page",
  elementFor("sidebar-resizer").getAttribute("aria-valuenow") === "324",
  String(elementFor("sidebar-resizer").getAttribute("aria-valuenow")),
);
elementFor("sidebar-resizer").fire("pointerup", { pointerId: 1 });
const preferredSidebarWidth = elementFor("sidebar-resizer").getAttribute("aria-valuenow");
const wideWindow = window.innerWidth;
window.innerWidth = 600;
window.fire("resize", {});
check("clamped the sidebar in a narrow window", elementFor("sidebar-resizer").getAttribute("aria-valuenow") === "160");
window.innerWidth = wideWindow;
window.fire("resize", {});
check("restored the preferred sidebar width when the window grew again",
  elementFor("sidebar-resizer").getAttribute("aria-valuenow") === preferredSidebarWidth);
localStorage.getItem = originalSidebarWidthRead;
document.querySelector = originalQuerySelector;

document.fire("pointerdown", press({target: elementFor("settings")}));
check("tracked pointer activation separately from a selected page",
  document.body.classList.contains("pointer-input") &&
  /body\.pointer-input :focus-visible \{ outline: none; box-shadow: none; \}/.test(sheet));
document.fire("keydown", {key: "Tab"});
check("restored keyboard focus indicators on Tab",
  !document.body.classList.contains("pointer-input"));
console.log("stable desktop navigation and refreshes");
app.closeCustomize();
app.state.project = "/tmp/sidebar-0";
app.state.session = "interaction-chat";
app.state.busy = false;
app.state.navStack = [];
app.state.navIndex = -1;
app.paintNavigation();
check("did not mark New Chat selected while reading a conversation",
  elementFor("rail-home").getAttribute("aria-current") === null);
app.openProjectDirectory();
check("left primary destinations unselected in Projects and enabled Back without chat history",
  elementFor("rail-home").getAttribute("aria-current") === null &&
  elementFor("rail-plugins").getAttribute("aria-current") === null &&
  !elementFor("nav-back").disabled);
app.openSettings();
check("selected Settings without leaving Projects selected",
  elementFor("settings").getAttribute("aria-current") === "page" &&
  elementFor("rail-home").getAttribute("aria-current") === null);
app.closeSettings();
check("returned to the chat without a stale rail highlight",
  ["rail-home", "rail-plugins", "settings"].every((id) =>
    elementFor(id).getAttribute("aria-current") === null));
app.state.sessions = [];
threads = [];
elementFor("prompt").value = "Keep my unfinished draft";
const homeLeavingThread = app.visibleThread();
homeLeavingThread.busy = true;
homeLeavingThread.runId = 777001;
await elementFor("rail-home").onclick();
check("Home returned to the project list without starting a chat or losing its thread",
  app.state.project === null && app.state.session === null &&
    homeLeavingThread.session === "interaction-chat" &&
    homeLeavingThread.project === "/tmp/sidebar-0" &&
    homeLeavingThread.busy && homeLeavingThread.runId === 777001 &&
    elementFor("projects-modal").hidden &&
    elementFor("rail-home").getAttribute("aria-current") === "page");
homeLeavingThread.busy = false;
homeLeavingThread.runId = null;
await app.selectProject({ path: "/tmp/sidebar-0", name: "stable" });
await app.openSession({ id: "interaction-chat", cwd: "/tmp/sidebar-0" });
check("restored the conversation draft after returning from Home",
  elementFor("prompt").value === "Keep my unfinished draft");
app.state.session = null;
app.paintNavigation();
check("selected Home only on the welcome view",
  elementFor("rail-home").getAttribute("aria-current") === "page");
app.state.projects = [{ id: "/tmp/sidebar-0", path: "/tmp/sidebar-0", name: "stable", registered: true }];
app.state.sessions = [];
await app.renderProjectsTree();
const stableSidebar = elementFor("projects-tree");
const stableProjectNode = stableSidebar.children[0];
const stableProjectMore = stableSidebar.querySelector(".row-more");
stableProjectMore.onclick({stopPropagation() {}});
const stableMenu = document.body.querySelector(".sidebar-floating-card");
await app.renderProjectsTree();
check("kept a sidebar menu and its trigger alive through an unchanged refresh",
  Boolean(stableMenu) && stableSidebar.children[0] === stableProjectNode &&
  document.body.querySelector(".sidebar-floating-card") === stableMenu &&
  stableProjectMore.getAttribute("aria-expanded") === "true");
app.closeOverlays();
let releaseOldListing;
let releaseNewListing;
threadReplyGates.push(new Promise((resolve) => { releaseOldListing = resolve; }),
  new Promise((resolve) => { releaseNewListing = resolve; }));
const oldListing = app.loadSessions();
const newListing = app.loadSessions();
releaseNewListing([{ id: "fresh-listing", cwd: "/tmp/sidebar-0", name: "Latest" }]);
await newListing;
releaseOldListing([{ id: "old-listing", cwd: "/tmp/sidebar-0", name: "Stale" }]);
await oldListing;
check("ignored an older session response that finished after the newer one",
  app.state.sessions[0]?.id === "fresh-listing");

console.log("late responses and project ownership");
app.closeCustomize();
app.state.project = "/audit/a";
app.state.session = null;
const lateProviders = delayInvoke("list_providers");
const pendingConnect = app.openConnect();
check("showed the connection dialog immediately while its catalog loads",
  !elementFor("connect-modal").hidden && elementFor("provider-list").textContent === "Loading…" &&
  document.activeElement === elementFor("provider-filter"));
app.openProjects();
lateProviders.resolve(providerRows);
await pendingConnect;
check("did not resurrect a dismissed connection dialog over a newer picker",
  elementFor("connect-modal").hidden && !elementFor("projects-modal").hidden);
const failedProviders = delayInvoke("list_providers");
const failingConnect = app.openConnect();
failedProviders.reject(new Error("catalog unavailable"));
await failingConnect;
check("reported a provider catalog failure inside its dialog",
  elementFor("provider-list").textContent.includes("catalog unavailable"));
const lateAgents = delayInvoke("project_info");
const pendingAgents = app.openAgents();
app.closeOverlays();
lateAgents.resolve({...projectFacts(128000), agents:[{name:"stale"}]});
await pendingAgents;
check("did not reopen Agents or steal focus after dismissal", elementFor("agents-modal").hidden);
const infoOld = delayInvoke("project_info");
const infoNew = delayInvoke("project_info");
const oldInfoRead = app.loadInfo();
const newInfoRead = app.loadInfo();
infoNew.resolve({...projectFacts(128000), model:"new-model"});
await newInfoRead;
infoOld.resolve({...projectFacts(32000), model:"old-model", trust:{awaiting:true}});
await oldInfoRead;
check("kept the latest model and trust state when same-project reads arrived out of order",
  app.state.currentModel === "new-model" && !app.state.trust?.awaiting);
app.closeOverlays();
const lateThemeNames = delayInvoke("list_themes");
const pendingThemes = app.openThemes();
app.state.project = "/audit/b";
const beforeColorReads = calls.filter(([name])=> name === "theme_colors").length;
lateThemeNames.resolve({current:"dark",names:["dark"]});
await pendingThemes;
check("did not fetch another project's colors for an obsolete theme picker",
  calls.filter(([name])=> name === "theme_colors").length === beforeColorReads);
const oldThemeColors = delayInvoke("theme_colors");
const oldThemeLoad = app.loadTheme();
await nextTick();
await app.openThemes();
const lightOption = elementFor("theme-list").querySelectorAll(".theme-option").find((row)=>row.dataset.theme === "light");
await app.selectTheme("light",lightOption);
oldThemeColors.resolve({colors:{background:"#ff0000"}});
await oldThemeLoad;
check("kept an explicit theme selection when an older background theme read finished",
  document.documentElement.style.getPropertyValue("--bg") === "#fafafa");
const approvalsOld = delayInvoke("list_approvals");
const oldApprovalsRead = app.openPermissions();
app.state.project = "/audit/c";
await app.openPermissions();
const newestApprovals = elementFor("approval-list").outline();
approvalsOld.resolve(["stale-approval"]);
await oldApprovalsRead;
check("did not mix approval listings from different projects",
  elementFor("approval-list").outline() === newestApprovals);
const delayedClear = delayInvoke("clear_approvals");
const pendingClear = app.clearApprovals();
app.closeOverlays();
delayedClear.resolve({});
await pendingClear;
check("did not reopen approvals after a dismissed clear operation",
  elementFor("permissions-modal").hidden);
const commandsOld = delayInvoke("list_commands");
const oldCommandsRead = app.loadCommands();
app.state.project = "/audit/d";
const commandsNew = delayInvoke("list_commands");
const newCommandsRead = app.loadCommands();
commandsNew.resolve([{name:"new-command"}]);
await newCommandsRead;
commandsOld.resolve([{name:"old-command"}]);
await oldCommandsRead;
check("kept the current project's command catalog",
  app.state.palette[0]?.name === "new-command");
memoryRows = [{id:"scoped-memory",scope:"project",content:"Remember A",tags:[]}];
await app.renderMemories();
const staleForget = elementFor("memory-list").querySelector(".memory-forget");
app.state.project = "/audit/e";
const beforeForget = calls.filter(([name])=>name === "forget_memory").length;
await staleForget.onclick();
check("never applied a stale memory action to the newly selected project",
  calls.filter(([name])=>name === "forget_memory").length === beforeForget);
const memoryOld = delayInvoke("memories");
const oldMemoriesRead = app.renderMemories();
const memoryNew = delayInvoke("memories");
const newMemoriesRead = app.renderMemories();
memoryNew.resolve([{id:"new-memory",scope:"project",content:"Latest evidence",tags:[]}]);
await newMemoriesRead;
memoryOld.resolve([{id:"old-memory",scope:"project",content:"Old evidence",tags:[]}]);
await oldMemoriesRead;
check("kept only the latest memory listing",
  elementFor("memory-list").outline().includes("Latest evidence") &&
  !elementFor("memory-list").outline().includes("Old evidence"));
app.state.sessions=[{id:"activity-stable",cwd:"/audit/e",name:"Stable activity",preview:"unchanged"}];
app.renderActivity();
const activityNodes = [...elementFor("activity-body").children];
const activityButton = elementFor("activity-body").querySelector("button");
activityButton.focus();
for(let frame=0;frame<30;frame++) app.paintActivityDot();
app.renderActivity();
check("kept activity rows and focus stable during repeated streaming updates",
  activityNodes.every((node,index)=>elementFor("activity-body").children[index]===node) &&
  document.activeElement===activityButton);

console.log("dialog cancellation boundaries");
const settledDialog = (promise) => Promise.race([promise,
  new Promise((resolve)=>setTimeout(()=>resolve("still pending"),50))]);
const firstConfirmation = app.confirmDialog("First", "Old question");
const replacementConfirmation = app.confirmDialog("Second", "New question", "Continue", {label:"Alternative",value:"alternate"});
check("cancelled a replaced confirmation instead of orphaning its awaiting operation",
  await settledDialog(firstConfirmation) === false && !elementFor("confirm-alt").hidden);
elementFor("confirm-alt").onclick();
check("kept the replacement confirmation's own alternative",
  await settledDialog(replacementConfirmation) === "alternate");
const dismissedConfirmation = app.confirmDialog("Dismiss", "Cancelled by another view");
app.openProjects();
check("settled a confirmation as cancelled when another dialog took its place",
  await settledDialog(dismissedConfirmation) === false);
const firstRename = app.promptDialog("old");
const replacementRename = app.promptDialog("new");
check("cancelled a replaced rename without leaving its first operation pending",
  await settledDialog(firstRename) === null);
elementFor("rename-input").value = "chosen";
elementFor("rename-save").onclick();
check("resolved the new rename independently",
  await settledDialog(replacementRename) === "chosen");
const dismissedRename = app.promptDialog("cancel me");
app.closeOverlays();
check("settled rename cancellation through the common close path",
  await settledDialog(dismissedRename) === null);

console.log("keyboard scope and explicit choices");
app.closeOverlays();
const previousEffort = app.state.reasoning;
let trappedBackTab = false;
document.fire("keydown", {key:"Tab",shiftKey:true,target:elementFor("rename-input"),
  preventDefault(){trappedBackTab=true;}});
check("left Shift+Tab native outside the composer instead of changing reasoning",
  !trappedBackTab && app.state.reasoning===previousEffort);
app.state.project="/audit/reasoning";
projectInfo={...projectFacts(128000),model:"same-model",reasoning:"high",supportsReasoning:true,reasoningLevels:["low","high"]};
await app.loadInfo();
const delayedReasoningConfig=delayInvoke("project_info");
const pendingReasoningConfig=app.loadInfo();
app.setReasoning("low");
delayedReasoningConfig.resolve({...projectInfo});
await pendingReasoningConfig;
check("kept a reasoning choice made after a background config read started",
  app.state.reasoning==="low" && app.state.reasoningPicked);
const cancelledNamedProvider=delayInvoke("list_providers");
const pendingNamedProvider=app.runSlashCommand("/connect missing-provider");
app.closeOverlays();
elementFor("prompt").focus();
cancelledNamedProvider.resolve(providerRows);
await pendingNamedProvider;
check("did not focus a hidden key field after a named connect command was dismissed",
  document.activeElement===elementFor("prompt") && elementFor("connect-modal").hidden);

const staleContextInfo=delayInvoke("project_info");
const pendingContextInfo=app.refreshContextWindow();
projectInfo={...projectInfo,model:"selected-after-refresh",contextWindow:256000};
await app.loadInfo();
staleContextInfo.resolve({...projectInfo,model:"previous-model",contextWindow:32000});
await pendingContextInfo;
check("did not roll the selected model back through an old context-window refresh",
  app.state.currentModel==="selected-after-refresh" && app.state.catalogWindow===256000);

const pendingComposerCatalog=delayInvoke("list_providers");
el("prompt").value="/connect";
const pendingComposerCommand=app.send();
app.closeOverlays();
el("prompt").value="My next message must stay here";
pendingComposerCatalog.resolve(providerRows);
await pendingComposerCommand;
check("kept a new draft typed while a slash command was still awaiting its catalog",
  el("prompt").value==="My next message must stay here");
const ordinaryComposerCatalog=delayInvoke("list_providers");
el("prompt").value="/connect";
const ordinaryComposerCommand=app.send();
ordinaryComposerCatalog.resolve(providerRows);
await ordinaryComposerCommand;
check("still consumed the original slash command when its composer was unchanged",
  el("prompt").value==="");
app.closeOverlays();

providersAnswer=providerRows;
await app.openConnect();
el("login-key").value="first-attempt";
const delayedLogin=delayInvoke("login");
const beforeLogin=calls.filter(([name])=>name==="login").length;
const pendingLogin=app.saveConnect();
await app.saveConnect();
check("submitted a pending connection only once and disabled Save",
  calls.filter(([name])=>name==="login").length===beforeLogin+1 && elementFor("login-save").disabled);
app.closeOverlays();
await app.openConnect();
el("login-key").value="new-dialog-draft";
delayedLogin.resolve({model:"previous-request-model"});
await pendingLogin;
check("did not close a reopened connection dialog or clear its new key draft",
  !elementFor("connect-modal").hidden && el("login-key").value==="new-dialog-draft" &&
  !elementFor("login-save").disabled);
app.closeOverlays();

console.log("sidebar mutation ordering and action focus");
app.closeOverlays();
app.state.session = null;
app.state.projects = [{id:"/audit/sidebar",path:"/audit/sidebar",name:"sidebar",registered:true}];
const mutationA = {id:"mutation-a",cwd:"/audit/sidebar",name:"A",modified_at:2};
const mutationB = {id:"mutation-b",cwd:"/audit/sidebar",name:"B",modified_at:1};
app.state.sessions = [mutationA, mutationB];
const delayedPinA = delayInvoke("set_session_pinned");
const pendingPinA = app.pinSession(mutationA);
const delayedPinB = delayInvoke("set_session_pinned");
const pendingPinB = app.pinSession(mutationB);
delayedPinB.resolve([mutationA, {...mutationB,pinned:true}]);
await pendingPinB;
delayedPinA.resolve([{...mutationA,pinned:true}, mutationB]);
await pendingPinA;
check("kept independent pins when mutation replies completed out of order",
  app.state.sessions.length === 2 && app.state.sessions.every((row) => row.pinned));
const staleBeforeArchive = delayInvoke("all_sessions");
const pendingStaleArchive = app.loadSessions();
const delayedArchive = delayInvoke("archive_session");
const pendingArchive = app.archiveSession({...mutationA,pinned:true});
const archiveCount = calls.filter(([name]) => name === "archive_session").length;
await app.archiveSession({...mutationA,pinned:true});
check("submitted an archive only once while it was pending",
  calls.filter(([name]) => name === "archive_session").length === archiveCount);
delayedArchive.resolve([{...mutationB,pinned:true}]);
await pendingArchive;
staleBeforeArchive.resolve([mutationA,mutationB]);
await pendingStaleArchive;
check("did not resurrect an archived chat from a pre-archive listing",
  !app.state.sessions.some((row) => row.id === mutationA.id));
await app.renderProjectsTree();
const activeTestRow = elementFor("projects-tree").querySelector(".session-item");
const activeTestMore = activeTestRow.querySelector(".row-pin");
activeTestRow.fire("focusin", {target:activeTestMore});
check("did not open a details preview when an inline action received focus",
  !document.body.querySelector(".thread-details-card"));
threads = app.state.sessions.map((session) => ({...session}));
await activeTestMore.onclick(press());
check("pinning inline left the chat selection unchanged and opened no menu",
  app.state.session === null && !activeTestRow.classList.contains("active") &&
  document.body.querySelector(".thread-actions-card") === null);
app.closeOverlays();
const recentActionRow = elementFor("projects-tree").querySelectorAll(".recent-session-item").find((row) => row.dataset.session === mutationB.id);
check("exposed inline Pin and Archive controls in Recents",
  recentActionRow.querySelector(".row-pin") && recentActionRow.querySelector(".row-archive"));
app.closeOverlays();

console.log(failures.length ? `\n${failures.length} failed` : "\nall checks passed");
process.exit(failures.length ? 1 : 0);

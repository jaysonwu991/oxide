// `media/main.js` is plain JavaScript with no type checking, and the footer and
// composer are the parts of it the host hands the most data to. Running the file
// against a small DOM stub makes the painting assertable under node: which chips
// appear, whether a label is split into a dim key and a value, whether an
// attachment renders a thumbnail or a glyph, when Send is enabled, and what a
// paste or a drop sends back to the host.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as vm from "node:vm";

import { modelDialog, reasoningDialog, trustDialog, updateDialog } from "../core/dialogs";

const root = path.join(__dirname, "..", "..");
const renderer = fs.readFileSync(path.join(root, "media", "main.js"), "utf8");
const shell = fs.readFileSync(path.join(root, "src", "chatView.ts"), "utf8");
const style = fs.readFileSync(path.join(root, "media", "style.css"), "utf8");

/// The markup between two markers, the markers left out — with both asserted to
/// be there, so a renamed element fails as the marker it moved away from rather
/// than as a substring of whatever part of the shell the slice landed on.
function between(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start + 1);
  assert.ok(start >= 0, `the shell still declares ${from}`);
  assert.ok(end > start, `the shell still declares ${to} after ${from}`);
  return text.slice(start, end);
}

/// Every element the HTML shell declares, with the `hidden` attribute it starts
/// with, so the stubbed document matches the real one and a renamed id fails
/// here.
function shellElements(): { id: string; hidden: boolean }[] {
  const elements = new Map<string, boolean>();
  for (const match of shell.matchAll(/<[a-z][a-z0-9]*[^>]*\bid="([^"]+)"[^>]*>/g)) {
    elements.set(match[1], /\shidden[\s>/]/.test(match[0]));
  }
  return [...elements].map(([id, hidden]) => ({ id, hidden }));
}

class StubClassList {
  private readonly names = new Set<string>();

  add(...names: string[]): void {
    for (const name of names) this.names.add(name);
  }

  remove(...names: string[]): void {
    for (const name of names) this.names.delete(name);
  }

  toggle(name: string, force?: boolean): boolean {
    const on = force ?? !this.names.has(name);
    if (on) this.names.add(name);
    else this.names.delete(name);
    return on;
  }

  contains(name: string): boolean {
    return this.names.has(name);
  }

  /// In source order, which is what the class attribute holds.
  list(): string[] {
    return [...this.names];
  }

  replace(value: string): void {
    this.names.clear();
    for (const name of value.split(/\s+/)) if (name) this.names.add(name);
  }
}

/// The element the document reports as `document.activeElement`. The renderer
/// asks for it once — whether the caret is in the session listing's search box,
/// since a repaint that took the text away mid-word would be the listing typing
/// over the reader. A real webview's focus is whatever the browser moved it to;
/// here it is what a test focused last, and `blur` takes it away.
let activeElement: StubElement | null = null;

class StubElement {
  readonly children: StubElement[] = [];
  readonly classList = new StubClassList();
  readonly dataset: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  readonly attributes: Record<string, string> = {};
  parent: StubElement | null = null;
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  /// What the DOM reports for an element that is not focusable, which is what
  /// the renderer's own handles are before they are made buttons.
  tabIndex = -1;
  title = "";
  type = "";
  src = "";
  alt = "";
  /// What the DOM defaults to: an image is draggable unless it says otherwise.
  draggable = true;
  placeholder = "";
  spellcheck = false;
  rows = 0;
  clientHeight = 0;
  /// A textarea reports where its caret is; the completion asks for it, so the
  /// stub tracks it with the value and the selection a row's insert sets.
  selectionStart = 0;
  selectionEnd = 0;
  private offset = 0;
  private text = "";
  private inputValue = "";

  constructor(readonly tagName: string, readonly id = "") {}

  getBoundingClientRect() {
    return {
      left: 0,
      top: 0,
      right: 300,
      bottom: 40,
      width: 300,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    };
  }

  get offsetWidth(): number {
    return 220;
  }

  get offsetHeight(): number {
    return 140;
  }

  /// A scroll reports itself to the element's own listeners, which is how the
  /// renderer learns that the reader left the bottom.
  get scrollTop(): number {
    return this.offset;
  }

  set scrollTop(value: number) {
    this.offset = value;
    for (const handler of this.listeners.get("scroll") ?? []) handler({ type: "scroll" });
  }

  /// Assigning the class attribute replaces the list, as it does in the DOM:
  /// the renderer sets `className = "chip attachment"` and matches on it later.
  get className(): string {
    return this.classList.list().join(" ");
  }

  set className(value: string) {
    this.classList.replace(value);
  }

  /// What the renderer reads back: with no layout engine, a height is modelled
  /// from the content — 40 characters to the line, 20px to the line — which is
  /// enough for the follow arithmetic to be asserted without a browser.
  get scrollHeight(): number {
    const own = Math.ceil(this.text.length / 40) * 20;
    const inner = this.children.reduce(
      (sum, child) => sum + (child.hidden ? 0 : child.scrollHeight),
      0,
    );
    return Math.max(this.clientHeight, own + inner);
  }

  get textContent(): string {
    return this.text;
  }

  /// Like the DOM: writing text replaces whatever was there.
  set textContent(value: string) {
    this.text = value;
    this.children.length = 0;
  }

  /// The renderer clears a container with `innerHTML = ""` and only ever sets
  /// HTML it builds itself, so a stub that keeps it as text is faithful enough.
  set innerHTML(html: string) {
    this.textContent = html;
  }

  get innerHTML(): string {
    return this.text;
  }

  append(...nodes: StubElement[]): void {
    for (const node of nodes) this.appendChild(node);
  }

  appendChild(node: StubElement): StubElement {
    node.parent = this;
    this.children.push(node);
    return node;
  }

  remove(): void {
    if (!this.parent) return;
    const at = this.parent.children.indexOf(this);
    if (at >= 0) this.parent.children.splice(at, 1);
    this.parent = null;
  }

  /// Whether a node sits inside this one, which is what tells a press that left
  /// a dialog from a press inside it.
  contains(node: StubElement | null): boolean {
    for (let each = node; each; each = each.parent) {
      if (each === this) return true;
    }
    return false;
  }

  addEventListener(kind: string, handler: (event: unknown) => void): void {
    const list = this.listeners.get(kind) ?? [];
    list.push(handler);
    this.listeners.set(kind, list);
  }

  dispatchEvent(event: { type: string; defaultPrevented?: boolean }): boolean {
    for (const handler of this.listeners.get(event.type) ?? []) handler(event);
    return !event.defaultPrevented;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  /// What `removeAttribute` leaves behind: no attribute at all, so a card that
  /// turned its header back into plain text reports no role and no state.
  removeAttribute(name: string): void {
    delete this.attributes[name];
  }

  /// A textarea's value: writing it moves the caret to the end, as it does in
  /// the DOM, which is where the completion asks for it.
  get value(): string {
    return this.inputValue;
  }

  set value(next: string) {
    this.inputValue = next;
    this.selectionStart = next.length;
    this.selectionEnd = next.length;
  }

  /// The renderer puts the caret after the row it took; writing the value moves
  /// the caret to the end, as it does in the DOM.
  setSelectionRange(start: number, end: number): void {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  hasAttribute(name: string): boolean {
    return name in this.attributes;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  /// Enough of `matches` for the renderer's own selectors: it walks up from a
  /// click target to find `[data-control]`, `[data-path]`, `a[href]`, `.thead`
  /// or the card a tool row belongs to, and the question card reads back the
  /// answers it painted with a compound of a class, a data attribute with a
  /// value and `:checked`. A selector list (`.change-row, .changes-open`) asks
  /// for whichever of its parts matches.
  matches(selector: string): boolean {
    if (selector.includes(",")) {
      return selector.split(",").some((part) => this.matches(part));
    }
    let rest = selector.trim();
    const tag = /^[a-z]+/.exec(rest);
    if (tag) {
      if (this.tagName !== tag[0]) return false;
      rest = rest.slice(tag[0].length);
    }
    const parts = rest.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? [];
    // Anything the loop does not consume (a combinator, an unknown part) is not
    // a selector the renderer uses.
    if (parts.join("") !== rest) return false;
    for (const part of parts) {
      if (part.startsWith(".")) {
        if (!this.classList.contains(part.slice(1))) return false;
      } else if (part === ":checked") {
        if (!this.checked) return false;
      } else if (part === "[href]") {
        if (this.getAttribute("href") === null) return false;
      } else {
        const attribute = /^\[data-([a-z-]+)(?:="([^"]*)")?\]$/.exec(part);
        if (!attribute) return false;
        const key = attribute[1].replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
        const value = this.dataset[key];
        if (attribute[2] === undefined ? value === undefined : value !== attribute[2]) return false;
      }
    }
    return true;
  }

  /// The renderer's one descendant lookup, over the selectors `matches` knows.
  querySelectorAll(selector: string): StubElement[] {
    const found: StubElement[] = [];
    for (const child of this.children) {
      if (child.matches(selector)) found.push(child);
      found.push(...child.querySelectorAll(selector));
    }
    return found;
  }

  querySelector(selector: string): StubElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  closest(selector: string): StubElement | null {
    let node: StubElement | null = this;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parent;
    }
    return null;
  }

  focus(): void {
    activeElement = this;
  }

  fire(kind: string, event: unknown = {}): void {
    // Losing the caret is what a blur is, and the document reports it: an
    // element that is blurred is no longer the one being typed into.
    if (kind === "blur" && activeElement === this) activeElement = null;
    for (const handler of this.listeners.get(kind) ?? []) handler(event);
  }
}

/// A canvas the renderer can draw on: `toDataURL` reports the type it asked for,
/// which is how the downscale path is asserted.
class StubCanvas extends StubElement {
  width = 0;
  height = 0;
  drawn = 0;

  constructor() {
    super("canvas");
  }

  getContext(): { drawImage: () => void } {
    return {
      drawImage: () => {
        this.drawn += 1;
      },
    };
  }

  toDataURL(type: string): string {
    return `data:${type};base64,QUJD`;
  }
}

/// A clipboard image is a `data:` URL, which is what the CLI cannot take — the
/// host writes it to a file instead.
class StubFileReader {
  result = "";
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(file: { type: string; unreadable?: boolean }): void {
    // A file macOS refuses a webview access to has no bytes to hand over.
    if (file.unreadable) {
      this.onerror?.();
      return;
    }
    this.result = `data:${file.type};base64,QUJD`;
    this.onload?.();
  }
}

/// An image reports its natural size once its `src` is set; the renderer only
/// downscales one whose longest edge is over 1568px.
class StubImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  width = 10;
  height = 10;

  set src(value: string) {
    this.loads += 1;
    this.loaded = value;
    setTimeout(() => this.onload?.(), 0);
  }

  loaded = "";
  /// How many sources this image was told to load, so a test can see that a
  /// repaint reused the decode already in flight.
  loads = 0;
}

/// The renderer re-follows the bottom when the pane it paints into changes size.
class StubResizeObserver {
  static readonly observers: StubResizeObserver[] = [];

  constructor(readonly callback: () => void) {
    StubResizeObserver.observers.push(this);
  }

  observe(): void {}

  resize(): void {
    this.callback();
  }
}

interface Harness {
  byId: Map<string, StubElement>;
  body: StubElement;
  posted: Record<string, unknown>[];
  send(message: unknown): void;
  fireDocument(kind: string, event?: unknown): void;
  /// The element the document reports as focused, which is what the host's own
  /// focus is told apart from by.
  active(): StubElement | null;
  /// The canvas the last downscale drew on, if any.
  readable(): { image: StubImage; canvas: StubCanvas | null };
  /// A change to the pane's own size, which the renderer observes.
  resize(): void;
  /// What the renderer last handed `vscode.setState`.
  saved(): Record<string, unknown> | undefined;
}

/// The first descendant with the given class, which is how the tests reach the
/// nodes the renderer builds itself (a tool card's body, for one).
function find(node: StubElement, className: string): StubElement | null {
  if (node.classList.contains(className)) return node;
  for (const child of node.children) {
    const hit = find(child, className);
    if (hit) return hit;
  }
  return null;
}

function loadRenderer(
  options: { image?: StubImage; now?: () => number; width?: number; state?: Record<string, unknown> } = {},
): Harness {
  activeElement = null;
  let webviewState = options.state;
  const byId = new Map<string, StubElement>();
  for (const { id, hidden } of shellElements()) {
    const element = new StubElement("div", id);
    element.hidden = hidden;
    byId.set(id, element);
  }
  const localizedNodes: StubElement[] = [];
  for (const match of shell.matchAll(/<([a-z][a-z0-9]*)\b([^<>]*\bdata-i18n(?:-[a-z]+)?="[^<>]*)>/g)) {
    const id = /\bid="([^"]+)"/.exec(match[2])?.[1];
    const element = (id && byId.get(id)) || new StubElement(match[1]);
    for (const [, name, value] of match[2].matchAll(/([\w-]+)="([^"]*)"/g)) {
      element.setAttribute(name, value);
      if (name.startsWith("data-")) {
        const property = name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
        element.dataset[property] = value;
      }
      if (name === "title") element.title = value;
      if (name === "alt") element.alt = value;
    }
    const text = shell.slice(match.index! + match[0].length).split("<", 1)[0];
    if (!text.includes("${")) element.textContent = text.replace(/\\`/g, "`");
    if (element.dataset.i18nCode) byId.set("shared-runtime-hint", element);
    localizedNodes.push(element);
  }
  const posted: Record<string, unknown>[] = [];
  const documentListeners = new Map<string, ((event: unknown) => void)[]>();
  const image = options.image ?? new StubImage();
  let canvas: StubCanvas | null = null;

  const body = new StubElement("body");
  const document = {
    getElementById: (id: string) => byId.get(id) ?? null,
    querySelectorAll: (selector: string) => localizedNodes.filter((node) => node.hasAttribute(selector.slice(1, -1))),
    get activeElement(): StubElement | null {
      return activeElement;
    },
    createElement: (tagName: string) => {
      if (tagName === "canvas") {
        canvas = new StubCanvas();
        return canvas;
      }
      return new StubElement(tagName);
    },
    addEventListener: (kind: string, handler: (event: unknown) => void) => {
      const list = documentListeners.get(kind) ?? [];
      list.push(handler);
      documentListeners.set(kind, list);
    },
    body,
  };

  const context = vm.createContext({
    document,
    window: {
      addEventListener: document.addEventListener,
      matchMedia: () => ({ matches: false }),
      innerWidth: options.width ?? 1280,
      innerHeight: 800,
      setTimeout,
      clearTimeout,
    },
    acquireVsCodeApi: () => ({
      postMessage: (message: unknown) => posted.push(message as never),
      getState: () => webviewState,
      setState: (next: Record<string, unknown>) => {
        webviewState = next;
      },
    }),
    requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    Date: { now: options.now ?? Date.now },
    Element: StubElement,
    Event: class {
      constructor(readonly type: string) {}
    },
    Image: function Image() {
      return image;
    },
    FileReader: StubFileReader,
    ResizeObserver: StubResizeObserver,
    console,
  });
  vm.runInContext(renderer, context, { filename: "main.js" });

  return {
    byId,
    body,
    posted,
    send: (message) => {
      for (const handler of documentListeners.get("message") ?? []) handler({ data: message });
    },
    fireDocument: (kind, event) => {
      for (const handler of documentListeners.get(kind) ?? []) handler(event);
    },
    active: () => activeElement,
    readable: () => ({ image, canvas }),
    resize: () => {
      for (const observer of StubResizeObserver.observers) observer.resize();
    },
    saved: () => webviewState,
  };
}

const footer = {
  chips: [
    { id: "model", label: "model: glm-5 · 128.0k", title: "Switch the model" },
    { id: "reasoning", label: "thinking: auto" },
    { id: "access", label: "access: trusted" },
    { id: "agent", label: "agent: review" },
  ],
  info: "main",
  worktree: {
    name: "",
    title: "This chat runs in the folder you have open. Click to run it in a worktree of the project instead.",
  },
  usage: "↑1.2k · ↓340 · $0.01 · ctx 12%/128.0k (auto)",
  percent: 12,
  level: "ok",
};

function stateMessage(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    k: "state",
    items: [],
    context: [],
    attachments: [],
    showThinking: true,
    title: "oxide",
    status: "Idle",
    busy: false,
    queued: 0,
    footer,
    ...extra,
  };
}

/// The host's wait for a `postMessage` that follows an asynchronous read, and
/// for the frame that paints a deferred render (the stub runs one on a timer).
function nextTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 5));
}
/// A message that crossed the webview boundary, in this realm: the renderer runs
/// in its own context, so its objects are not reference-equal to a test's.
function shape<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/// The last message the renderer posted, ready to compare.
function last(posted: Record<string, unknown>[]): Record<string, unknown> {
  return shape(posted[posted.length - 1]);
}

/// The sequence number of the newest completion the renderer asked for, so a
/// test answers the question that is live rather than one it guessed the number
/// of.
function asked(posted: Record<string, unknown>[]): number {
  const questions = posted.filter((message) => message.k === "completeAt");
  return Number(questions[questions.length - 1]?.seq ?? 0);
}

/// The same, for the `/` palette the renderer asked the host to fill.
function paletteAsked(posted: Record<string, unknown>[]): number {
  const questions = posted.filter((message) => message.k === "completePalette");
  return Number(questions[questions.length - 1]?.seq ?? 0);
}

describe("webview footer", () => {
  it("shows model and reasoning beside the action while other settings use the tools menu", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const chips = byId.get("model-settings")!.children;
    assert.equal(chips.length, 1);
    assert.deepEqual(byId.get("meta")!.children.map((chip) => chip.dataset.control),
      ["access", "agent"]);
    assert.equal(chips[0].dataset.control, "reasoning");
    assert.equal(chips[0].children[0].textContent, "glm-5 · Auto");
    assert.equal(chips[0].children[0].className, "setting-value");
    assert.equal(chips[0].children[1].className, "control-icon selector-caret");
    assert.equal(chips[0].getAttribute("aria-label"), "model: glm-5 · 128.0k · Auto");
    assert.equal(chips[0].title, "model: glm-5 · 128.0k · Auto\nSwitch the model");
    assert.equal(byId.get("meta")!.children[0].children[1].textContent, "Project access");
    assert.equal(byId.get("meta")!.children[1].children[1].textContent, "Agents");
    assert.ok(shell.indexOf('id="model-settings"') < shell.indexOf('id="stop"'));
    send(stateMessage({ footer: { ...footer, chips: [
      { id: "model", label: "model: another-model · 200k" },
      { id: "reasoning", label: "thinking: high" },
    ] } }));
    assert.equal(byId.get("model-settings")!.children[0].children[0].textContent, "another-model · High");
  });

  it("accents the trust shield only while the project is trusted", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const access = byId.get("meta")!.children.find((chip) => chip.dataset.control === "access")!;
    assert.equal(access.classList.contains("active"), true);
    assert.equal(access.getAttribute("aria-pressed"), "true");
    send(stateMessage({ footer: { ...footer, chips: [{ id: "access", label: "access: untrusted" }] } }));
    const declined = byId.get("meta")!.children.find((chip) => chip.dataset.control === "access")!;
    assert.equal(declined.classList.contains("active"), false);
    assert.equal(declined.getAttribute("aria-pressed"), "false");
  });

  it("keeps a model label with no prefix visible and accessible", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ footer: { ...footer, chips: [{ id: "model", label: "glm-5" }] } }));
    const chip = byId.get("model-settings")!.children[0];
    assert.equal(chip.children[0].textContent, "glm-5");
    assert.equal(chip.getAttribute("aria-label"), "glm-5");
    assert.equal(chip.title, "glm-5 — click to change");
  });

  it("posts the chip's control id when its visible value is clicked", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const value = byId.get("model-settings")!.children[0].children[0];
    byId.get("model-settings")!.fire("click", { target: value });
    const message = last(posted);
    assert.equal(message.k, "control");
    assert.equal(message.control, "reasoning");
  });

  it("anchors the model dropdown to the selector and preserves search across updates", () => {
    const { byId, send, active, fireDocument, posted } = loadRenderer();
    send(stateMessage());
    const dialog = modelDialog("glm-5", "zai", "", [{ provider: "zai", model: "glm-5" }]);
    send({ k: "dialog", dialog });
    const box = byId.get("dialog")!;
    const search = byId.get("dialog-search-input")!;
    assert.equal(box.classList.contains("settings-dropdown"), true);
    assert.equal(box.getAttribute("role"), "dialog");
    assert.equal(box.getAttribute("aria-modal"), null);
    assert.equal(byId.get("model-settings")!.children[0].getAttribute("aria-expanded"), "true");
    assert.ok(box.style.bottom.endsWith("px"));
    assert.equal(active(), search);
    search.value = "glm";
    send({ k: "dialog", dialog: { ...dialog, query: "glm" } });
    assert.equal(active(), search);
    assert.equal(search.value, "glm");
    box.fire("keydown", { key: "ArrowDown", preventDefault() {} });
    assert.equal(active(), byId.get("dialog-list")!.children[0]);
    const outside = byId.get("input")!;
    outside.focus();
    fireDocument("click", { target: outside });
    assert.equal(box.hidden, true);
    assert.equal(active(), outside);
    assert.equal(last(posted).action, "dialogClose");
    assert.equal(byId.get("model-settings")!.children[0].getAttribute("aria-expanded"), "false");
    assert.match(style, /#dialog\.settings-dropdown\s*\{\s*position: fixed;/);
  });

  it("draws Send and Stop as circles, as the desktop app does", () => {
    assert.match(style, /#send\.composer-action,\s*#stop\.composer-action \{ border-radius: 50%; \}/);
    assert.match(style, /button\.icon \{[^}]*border-radius: 8px;/);
  });

  it("keeps model and reasoning dropdowns inside a narrow panel", () => {
    const { byId, send, fireDocument } = loadRenderer({ width: 360 });
    send(stateMessage());
    const model = modelDialog("glm-5", "zai", "", [{ provider: "zai", model: "glm-5" }]);
    for (const kind of ["model", "reasoning"]) {
      send({ k: "dialog", dialog: { ...model, kind } });
      const box = byId.get("dialog")!;
      const right = Number.parseFloat(box.style.right);
      const width = box.getBoundingClientRect().width;
      assert.ok(360 - right - width >= 12, `${kind} left edge stays inside the panel`);
      assert.ok(right >= 12, `${kind} right edge stays inside the panel`);
      const control = byId.get("model-settings")!.children[0];
      const anchor = control.getBoundingClientRect();
      control.getBoundingClientRect = () => ({ ...anchor, right: 348 });
      fireDocument("resize", {});
      assert.equal(box.style.right, "12px", `${kind} follows its selector after resizing`);
    }
  });

  /// A listing is dismissed by a press anywhere outside it, the way its Close
  /// button dismisses it: nothing dims the panel behind it, so a press there
  /// means the reader has moved on. A press inside it — a row, its search box —
  /// leaves it alone, and so does a press on a control that opens a picker,
  /// since closing there would undo what that press just asked for.
  it("closes a listing on a press outside it, not on the one that opens one", () => {
    const { byId, send, fireDocument, posted } = loadRenderer();
    send(stateMessage());
    send({
      k: "dialog",
      dialog: {
        kind: "sessions",
        pin: "footer",
        title: "Sessions",
        subtitle: "",
        note: "",
        count: 0,
        search: true,
        query: "",
        rows: [],
        refreshLabel: "",
        refreshAction: "",
      },
    });
    const box = byId.get("dialog")!;
    assert.equal(box.hidden, false);
    // The stub reads ids out of the shell rather than parsing it, so the nesting
    // the markup gives the listing's own box is declared here.
    byId.get("dialog-list")!.parent = box;
    fireDocument("click", { target: byId.get("dialog-list")! });
    assert.equal(box.hidden, false, "a press inside the listing keeps it");
    fireDocument("click", { target: byId.get("model-settings")!.children[0] });
    assert.equal(box.hidden, false, "a press on a control that opens a picker keeps it");
    const count = posted.filter((message) => message.k === "dialogAction").length;
    fireDocument("click", { target: byId.get("transcript")! });
    assert.equal(box.hidden, true);
    assert.equal(last(posted).action, "dialogClose");
    assert.equal(posted.filter((message) => message.k === "dialogAction").length, count + 1);
    // Nothing left open takes nothing with it.
    fireDocument("click", { target: byId.get("transcript")! });
    assert.equal(posted.filter((message) => message.k === "dialogAction").length, count + 1);
  });

  it("focuses the selected reasoning, walks choices and restores the selector on Escape", () => {
    const { byId, send, active, fireDocument, posted } = loadRenderer();
    send(stateMessage());
    send({ k: "dialog", dialog: reasoningDialog("high", ["auto", "low", "high"]) });
    const box = byId.get("dialog")!;
    const slider = byId.get("dialog-list")!.querySelector(".effort-slider")!;
    assert.equal(active(), slider);
    assert.equal(slider.getAttribute("aria-valuetext"), "high");
    assert.equal(byId.get("model-settings")!.children[0].getAttribute("aria-expanded"), "true");
    slider.fire("keydown", { key: "ArrowDown", preventDefault() {}, stopPropagation() {} });
    assert.equal(slider.getAttribute("aria-valuetext"), "low");
    assert.equal(last(posted).value, "low");
    slider.fire("pointerdown", { button: 0, pointerId: 1, clientX: 150, preventDefault() {} });
    slider.fire("pointermove", { clientX: 286 });
    slider.fire("pointerup", {});
    assert.equal(slider.getAttribute("aria-valuetext"), "high");
    assert.equal(last(posted).value, "high");
    assert.equal(box.hidden, false);
    slider.fire("pointerdown", { button: 0, pointerId: 2, clientX: 14, preventDefault() {} });
    slider.fire("pointercancel", {});
    assert.equal(slider.getAttribute("aria-valuetext"), "high");
    assert.equal(last(posted).value, "high");
    byId.get("dialog-list")!.querySelector(".effort-reset")!.fire("click");
    assert.equal(slider.getAttribute("aria-valuetext"), "auto");
    assert.equal(last(posted).value, "auto");
    byId.get("dialog-list")!.querySelector(".effort-model")!.fire("click");
    assert.equal(last(posted).control, "model");
    fireDocument("keydown", { key: "Escape" });
    assert.equal(box.hidden, true);
    assert.equal(active(), byId.get("model-settings")!.children[0]);
    send({ k: "dialog", dialog: reasoningDialog("auto", ["auto", "low"]) });
    box.fire("keydown", { key: "Tab" });
    assert.equal(box.hidden, true);
  });

  /// The composer's own top row is a bar of its own on the box's top edge, the
  /// way the desktop app carries it: the branch the folder is on, with the
  /// checkout the chat runs in at the row's other end, while what the thread has
  /// spent of its window and the gauge that draws the same reading stay beside the
  /// action that sends. The bar's one control is that checkout — a worktree is
  /// picked rather than read — so every other setting the panel holds stays in the
  /// toolbar below. Nothing is left under the box — the readout that line carried
  /// is the bar's own now, next to the gauge it belongs with.
  it("keeps branch above the box and pins context beside the send controls", () => {
    const strip = between(shell, '<div id="strip"', '<div id="composer">');
    assert.ok(shell.indexOf('id="live-changes"') < shell.indexOf('id="strip"'));
    assert.match(strip, /<\/div>\s*<\/div>\s*$/);
    assert.match(strip, /class="composer-strip"/);
    for (const id of ["branch-wrap", "worktree", "worktree-name"]) {
      assert.match(strip, new RegExp(`id="${id}"`), id);
    }
    assert.doesNotMatch(strip, /id="mode-bar"|id="mode-queue"|id="mode-steer"/);
    assert.doesNotMatch(strip, /id="usage"|id="gauge"/);
    const bar = between(shell, '<div id="bar">', '<div id="dropzone"');
    assert.ok(bar.indexOf('id="model-settings"') < bar.indexOf('id="usage"'));
    assert.ok(bar.indexOf('id="gauge"') < bar.indexOf('id="stop"'));
    // The row of facts carries one control: the checkout, which opens the
    // worktree listing. The branch beside it stays a readout.
    const factsRow = between(strip, '<div class="strip-facts">', '</div>');
    assert.equal((factsRow.match(/<button/g) ?? []).length, 1, "the row's one control");
    const control = between(factsRow, '<button id="worktree"', '</button>');
    assert.match(control, /data-control="worktree"/);
    assert.match(control, /aria-haspopup="dialog"/);
    assert.match(control, /aria-controls="dialog"/);
    assert.match(control, /id="worktree-name"[^>]*hidden/);
    assert.equal((strip.match(/<button/g) ?? []).length, 1);
    assert.doesNotMatch(shell, /id="footline"/, "nothing is left under the box");
    // The checkout is drawn as a fact rather than as a box on the row inside the
    // box: no border, no surface, held at the row's other end by an auto margin,
    // and the theme's link color while a thread writes to a copy of the project.
    assert.match(style, /\.fact-button \{[^}]*margin-left: auto;[^}]*border: 0;[^}]*background: none;/s);
    assert.match(style, /\.fact-button\.active \{ color: var\(--vscode-textLink-foreground\); \}/);
    assert.match(style, /#worktree-name \{[^}]*text-overflow: ellipsis;/s);
    assert.match(style, /#worktree\[hidden\],/);
    // The bar and the box share one outer width and rounded outline: the bar owns
    // the top corners, while the box squares its own top edge and rounds the bottom.
    assert.match(style, /\.composer-strip \{[^}]*width: 100%;/s);
    assert.match(style, /\.composer-strip \{[^}]*max-width: 780px;/s);
    assert.match(style, /#composer \{[^}]*max-width: 780px;/s);
    assert.match(style, /\.composer-strip \{[^}]*border-radius: 28px 28px 0 0;/s);
    assert.match(style, /#composer \{[^}]*border-radius: 0 0 28px 28px;/s);
    assert.match(style, /body\.chat-open \.composer-strip \{ display: none; \}/);
    assert.match(style, /body\.chat-open #composer \{ border-radius: 28px; \}/);
    assert.match(style, /#composer \{ z-index: 1; max-width: 736px; border-radius: 28px; \}/);
    assert.match(style, /\.composer-strip \{[^}]*width: calc\(100% - 26px\);[^}]*max-width: 710px;/s);
    assert.match(style, /\.composer-strip::after \{[^}]*top: 100%;[^}]*height: 28px;[^}]*background: inherit;/s);
    // The readout takes the row's own auto margin, so the gauge rides at the end
    // after it and the branch takes whatever room is left.
    assert.match(style, /\.composer-strip \.usage \{ margin-left: auto; \}/);
    assert.doesNotMatch(style, /#footline/);
    // The docked composer uses DSH's one-line 36px floor and grows from there.
    const input = [...style.matchAll(/#input \{[^}]*\}/gs)].at(-1)?.[0] ?? "";
    assert.match(input, /min-height: 36px;/);
    assert.match(input, /padding: 4px 8px 0 14px;/);
  });

  it("keeps the context row for a new chat and removes it once a thread is open", () => {
    const { body, send } = loadRenderer();
    send(stateMessage());
    assert.equal(body.classList.contains("chat-open"), false);
    send(stateMessage({ sessionId: "thread-1" }));
    assert.equal(body.classList.contains("chat-open"), true);
    send(stateMessage({ items: [{ kind: "notice", id: "notice-1", text: "No folder" }] }));
    assert.equal(body.classList.contains("chat-open"), false);
  });

  it("paints the branch, the usage line and the gauge the host hands it", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    assert.equal(byId.get("branch")!.textContent, "main");
    assert.equal(byId.get("branch")!.title, "Current branch: main");
    assert.equal(byId.get("usage-text")!.textContent, "12%");
    assert.equal(byId.get("usage-text")!.getAttribute("aria-label"), `Usage: ${footer.usage}`);
    assert.equal(byId.get("usage-text")!.getAttribute("tabindex"), "0");
    assert.equal(byId.get("usage")!.title, footer.usage);
    assert.equal(byId.get("usage")!.hidden, true);
    assert.equal(byId.get("gauge")!.title, footer.usage);
    assert.equal(byId.get("gauge")!.getAttribute("aria-label"), `Usage: ${footer.usage}`);
    assert.equal(byId.get("gauge")!.hidden, false);
    assert.equal(byId.get("gauge")!.dataset.level, "ok");
    assert.equal(byId.get("context-percent")!.textContent, "12%");
    assert.equal(byId.get("context-percent")!.hidden, false);
    assert.equal(byId.get("gauge-fill")!.getAttribute("stroke-dasharray"), "9.24 76.97");
  });

  /// The checkout is the one fact on the bar above the box that is a control: it
  /// names the worktree only while a chat writes to a copy of the project, wears
  /// the accent then, and posts the control that opens the worktree listing.
  it("paints the checkout on the bar above the box and posts its control", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ folder: "/w/app" }));
    const control = byId.get("worktree")!;
    assert.equal(control.hidden, false, "a folder is open, so the checkout is read");
    assert.equal(control.classList.contains("active"), false);
    assert.equal(control.getAttribute("aria-label"), "Worktree");
    assert.equal(control.title, `Worktree\n${footer.worktree.title}`);
    assert.equal(byId.get("worktree-name")!.hidden, true);
    assert.equal(byId.get("worktree-name")!.textContent, "");
    send(
      stateMessage({
        folder: "/w/app",
        footer: {
          ...footer,
          worktree: { name: "fix-login-bug", title: "This chat runs in the worktree fix-login-bug…" },
        },
      }),
    );
    assert.equal(control.classList.contains("active"), true);
    assert.equal(byId.get("worktree-name")!.hidden, false);
    assert.equal(byId.get("worktree-name")!.textContent, "fix-login-bug");
    assert.equal(control.getAttribute("aria-label"), "worktree: fix-login-bug");
    assert.equal(control.title, "worktree: fix-login-bug\nThis chat runs in the worktree fix-login-bug…");
    // The shell's own `data-control` is asserted above; the stub builds the shell
    // flat, so what the renderer reads off the button is put here.
    control.dataset.control = "worktree";
    byId.get("strip")!.fire("click", { target: control });
    const message = posted.filter((entry) => entry.k === "control").at(-1)!;
    assert.equal(message.control, "worktree");
    // No folder open is no checkout to read: the bar keeps the branch alone.
    send(stateMessage({ folder: null }));
    assert.equal(control.hidden, true);
  });

  /// The branch is clamped so a long one cannot push the usage line out of the
  /// row, but the clamp has to hang off the footer line: a percentage on the
  /// label resolves against `.branch-wrap`, whose width is its own content, so
  /// `main` was cut down to `m…` on a pane wide enough for it.
  it("clamps the branch against the footer row rather than its own text", () => {
    const wrap = /\.branch-wrap \{[^}]*\}/.exec(style)?.[0] ?? "";
    const label = /#branch \{[^}]*\}/.exec(style)?.[0] ?? "";
    assert.match(wrap, /max-width:/, "the wrap carries the clamp");
    assert.doesNotMatch(label, /max-width:/, "the label does not clamp itself");
    assert.match(label, /min-width: 0/, "the label can shrink inside the clamped wrap");
  });

  it("centers 100 percent inside the ring without a second label beside it", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ footer: { ...footer, percent: 100, level: "high" } }));
    assert.equal(byId.get("context-percent")!.textContent, "100%");
    assert.equal(byId.get("gauge-fill")!.getAttribute("stroke-dasharray"), "76.97 76.97");
    assert.match(shell, /id="gauge"[^>]*>[\s\S]*?<span id="context-percent" hidden><\/span><\/span>/);
    assert.match(style, /#context-percent \{[^}]*position: absolute;[^}]*inset: 0;[^}]*font-size: 8px;/);
    send(stateMessage({ footer: { ...footer, percent: 120, level: "high" } }));
    assert.equal(byId.get("context-percent")!.textContent, "100%");
  });

  it("hides the gauge and the usage line when there is nothing to show", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ footer }));
    assert.equal(byId.get("gauge")!.hidden, false);
    send(stateMessage({ footer: { chips: [], info: "", percent: null } }));
    assert.equal(byId.get("gauge")!.hidden, true);
    // The DOM stub cannot apply CSS; the layout rule must exclude hidden gauges.
    assert.match(style, /\.context-status \.gauge:not\(\[hidden\]\)\s*\{[^}]*display: flex;/);
    assert.doesNotMatch(style, /\.context-status \.gauge\s*\{[^}]*display:/);
    assert.equal(byId.get("usage")!.hidden, true);
    assert.equal(byId.get("context-percent")!.hidden, true);
    assert.equal(byId.get("branch")!.textContent, "");
    // Nothing is left in the bar that is not a setting the host handed over: the
    // two app-level controls are the header's, so an empty footer empties it.
    assert.equal(byId.get("meta")!.children.length, 0);
  });

  it("escalates the gauge color at the terminal's thresholds", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ footer: { ...footer, percent: 75, level: "warn" } }));
    assert.equal(byId.get("gauge")!.dataset.level, "warn");
    send(stateMessage({ footer: { ...footer, percent: 95, level: "high" } }));
    assert.equal(byId.get("gauge")!.dataset.level, "high");
  });

  it("uses the desktop's circle geometry and the busy indicator's diameter", () => {
    const desktop = fs.readFileSync(path.join(root, "../../crates/desktop/ui/index.html"), "utf8");
    const desktopStyle = fs.readFileSync(path.join(root, "../../crates/desktop/ui/style.css"), "utf8");
    const panelStyle = fs.readFileSync(path.join(root, "media/style.css"), "utf8");
    const panelSvg = shell.match(/id="gauge"[^>]*>(<svg[\s\S]*?<\/svg>)/)![1];
    const desktopSvg = desktop.match(/id="context-ring"[\s\S]*?>(<svg[\s\S]*?<\/svg>)/)![1];
    assert.equal(panelSvg.replace('id="gauge-fill"', 'id="context-ring-fill"').replace(/\s+\/>/g, "/>"), desktopSvg.replace(/\s+\/>/g, "/>"));
    const radius = Number(panelSvg.match(/r="([\d.]+)"/)![1]);
    const stroke = Number(panelSvg.match(/stroke-width="([\d.]+)"/)![1]);
    assert.equal(2 * radius + stroke, 26, "the SVG's painted diameter matches the progress border box");
    assert.equal(stroke, 1.5, "both outlines have the same painted thickness");
    for (const css of [panelStyle, desktopStyle]) {
      assert.match(css, /--composer-ring-size: 26px;/);
      assert.match(css, /--composer-ring-stroke: 1.5px;/);
      assert.match(css, /width: var\(--composer-ring-size\); height: var\(--composer-ring-size\)/);
      const busy = css.match(/\.composer-action\[data-level="busy"\]::after \{([^}]*)\}/)![1];
      assert.match(busy, /inset: 0;/);
      assert.match(busy, /margin: auto;/);
      assert.match(busy, /box-sizing: border-box;/);
      assert.match(busy, /width: var\(--composer-ring-size\);/);
      assert.match(busy, /height: var\(--composer-ring-size\);/);
      assert.match(busy, /border: var\(--composer-ring-stroke\) solid transparent;/);
    }
  });

  it("never paints a gauge past its track", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ footer: { ...footer, percent: 140 } }));
    assert.equal(byId.get("gauge-fill")!.getAttribute("stroke-dasharray"), "76.97 76.97");
  });
});

describe("webview composer", () => {
  it("offers a single rendered editable input", () => {
    assert.match(shell, /id="input"[^>]*contenteditable="true"/);
    assert.ok(!shell.includes("<textarea"));
  });

  it("draws inline code as Codex's highlighted pill", () => {
    const rule = style.match(
      /:is\(\.assistant \.body, \.user \.body, \.markdown-input\) code \{([^}]*)\}/,
    )?.[1];
    assert.match(rule ?? "", /var\(--vscode-textPreformat-background/);
    assert.match(rule ?? "", /padding: 2px 4px;/);
    assert.match(rule ?? "", /border-radius: 4px;/);
    assert.match(rule ?? "", /font-size: inherit;/);
  });

  it("renders the header and composer actions as icon buttons", () => {
    for (const id of ["new-session", "resume-session", "approvals", "attach", "send", "stop"]) {
      assert.match(shell, new RegExp(`id="${id}" class="icon`), id);
    }
    // Stop is the one icon that turns red: it ends the turn rather than
    // opening something.
    assert.match(shell, /id="stop" class="icon danger run-control composer-action"/);
  });

  /// The same controls as Desktop, with less frequent settings behind More Tools.
  it("keeps approvals and additional tools in the composer and posts what they name", () => {
    const header = between(shell, '<div id="actions">', "</header>");
    for (const id of ["approvals", "shortcuts"]) {
      assert.doesNotMatch(header, new RegExp(`id="${id}"`), id);
    }
    const bar = between(shell, '<div id="bar">', '<div id="dropzone"');
    assert.match(bar, /id="approvals"/);
    assert.match(bar, /id="composer-tools"/);
    assert.match(bar, /id="shortcuts"/);
    const { byId, posted } = loadRenderer();
    // The stub reads ids out of the shell rather than parsing it, so the data
    // attribute the markup carries is what this sets by hand.
    const approvals = byId.get("approvals")!;
    approvals.dataset.control = "permissions";
    const shortcuts = byId.get("shortcuts")!;
    shortcuts.dataset.control = "shortcuts";
    const tools = byId.get("composer-tools")!;
    tools.open = true;
    approvals.fire("click", { target: approvals });
    assert.equal(last(posted).control, "permissions");
    assert.equal(tools.open, false);
    tools.open = true;
    shortcuts.fire("click", { target: shortcuts });
    assert.equal(last(posted).control, "shortcuts");
    assert.equal(tools.open, false);
  });

  it("dismisses additional tools without losing the draft", () => {
    const { byId, fireDocument, send, active } = loadRenderer();
    send(stateMessage({ folder: "/work/oxide", sessionId: "one" }));
    const input = byId.get("input")!;
    input.value = "Keep my draft";
    const tools = byId.get("composer-tools")!;
    tools.open = true;
    fireDocument("keydown", { key: "Escape", preventDefault() {} });
    assert.equal(tools.open, false);
    assert.equal(active(), byId.get("composer-tools-toggle"));
    assert.equal(input.value, "Keep my draft");
    tools.open = true;
    byId.get("meta")!.children[0].focus();
    send(stateMessage({ folder: "/work/oxide", sessionId: "one" }));
    assert.equal(tools.open, true, "updates to this conversation leave the menu open");
    assert.equal(active(), byId.get("meta")!.children[0], "updates preserve keyboard focus in the menu");
    fireDocument("click", { target: input });
    assert.equal(tools.open, false);
    tools.open = true;
    send(stateMessage({ folder: "/work/oxide", sessionId: "two" }));
    assert.equal(tools.open, false, "a different conversation closes its menu");
  });

  /// The full-size preview is the desktop app's: a ✕ in a head row above the
  /// picture rather than a text button under it, so the way out sits outside
  /// the image it closes and in the error color either way.
  it("puts the image preview's ✕ above the picture it closes", () => {
    assert.match(shell, /<div class="image-head">/);
    assert.match(shell, /id="image-view-close" class="icon danger"/);
    assert.match(shell, /id="image-view-close"[^>]*>✕</);
    const close = shell.slice(shell.indexOf('id="image-view-close"'));
    const image = shell.indexOf('id="image-view-img"');
    assert.ok(
      close.indexOf("</div>") < image,
      "the close button is in a head row of its own, not beside the image",
    );
    assert.match(style, /#image-view-close \{[^}]*--vscode-errorForeground/s);
  });

  it("opens changes in VS Code without a review overlay", () => {
    assert.doesNotMatch(shell, /id="review(?:-[^"]*)?"/);
  });

  it("enables Send only when there is something to send", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const sendButton = byId.get("send")!;
    assert.equal(sendButton.disabled, true, "an empty composer cannot send");

    byId.get("input")!.value = "hello";
    byId.get("input")!.fire("input");
    assert.equal(sendButton.disabled, false);

    byId.get("input")!.value = "   ";
    byId.get("input")!.fire("input");
    assert.equal(sendButton.disabled, true, "whitespace is not a message");

    // A pending attachment is enough on its own, like the terminal's chips.
    send(
      stateMessage({
        attachments: [{ id: 7, label: "shot.png", kind: "image", preview: null, detail: "2 KB" }],
      }),
    );
    assert.equal(sendButton.disabled, false);

    // The file the editor has open is context rather than a message: on its own
    // it leaves the box empty and the button disabled.
    send(stateMessage({ context: [{ id: 8, label: "src/main.rs", auto: true }] }));
    assert.equal(sendButton.disabled, true, "a tracked file is not something to send");
  });

  it("shows the thread title in the header", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ title: "Fix the flaky test" }));
    assert.equal(byId.get("title")!.textContent, "Fix the flaky test");
    // A thread with no message yet falls back to a neutral placeholder.
    send(stateMessage({ title: "" }));
    assert.equal(byId.get("title")!.textContent, "New chat");
  });

  it("swaps Send for Stop while a turn runs with nothing to say", () => {
    // The corner holds one action rather than two buttons beside each other: a
    // running turn with an empty box offers Stop, and the moment there is
    // something to say the same corner becomes Send, which follows the saved
    // Steer/Queue choice. The desktop app swaps them the same way, so the
    // button does not move as the box is typed into.
    let now = 1_000;
    const { byId, send } = loadRenderer({ now: () => now });
    send(stateMessage({ busy: true, status: "Thinking…", queued: 2 }));
    assert.equal(byId.get("status")!.textContent, "Thinking… · 2 queued");
    assert.equal(byId.get("status")!.classList.contains("busy"), true);
    assert.equal(byId.get("status")!.hidden, true, "the phase is part of the Stop control");
    assert.equal(byId.get("stop")!.hidden, false, "a running turn offers Stop");
    assert.match(byId.get("stop")!.title, /Thinking… · 2 queued/);
    const stopMarkup = /<button id="stop"[^>]*>([\s\S]*?)<\/button>/.exec(shell)![1];
    assert.doesNotMatch(stopMarkup, /spinner|stop-label|Working|Thinking|Running/);
    assert.match(stopMarkup, /stop-icon/);
    assert.equal(byId.get("stop")!.dataset.level, "busy");
    assert.equal(byId.get("stop")!.getAttribute("aria-description"), "Thinking… · 2 queued");
    assert.doesNotMatch(style, /#status::before/);
    assert.match(style, /\.composer-action\[data-level="busy"\]::after/);
    assert.equal(byId.get("send")!.hidden, true, "and nothing to send hides Send");
    assert.equal(byId.get("run-time")!.hidden, false);
    assert.match(shell, /id="run-time"[^>]*role="timer"/);
    assert.equal(byId.get("run-time-text")!.textContent, "Working for 0s");
    assert.equal(byId.get("transcript")!.children.at(-1), byId.get("run-time"));

    // An idle turn has no phase to report, so the label (and its dot) goes
    // rather than sitting there reading like a control.
    now = 6_500;
    send(stateMessage());
    assert.equal(byId.get("status")!.hidden, true);
    assert.equal(byId.get("stop")!.hidden, true);
    assert.equal(byId.get("send")!.dataset.level, "info");
    assert.equal(byId.get("run-time")!.hidden, true, "completion removes the running status");
    now = 66_500;
    send(stateMessage());
    assert.equal(byId.get("run-time")!.hidden, true);
    send(stateMessage({ sessionId: "another-thread", folder: "/repo" }));
    assert.equal(byId.get("run-time")!.hidden, true, "another thread does not inherit the total");
    assert.equal(byId.get("send")!.hidden, false);
    assert.equal(byId.get("send")!.getAttribute("aria-label"), "Send");
    assert.equal(byId.get("send")!.disabled, true);

    // Typing turns the corner into Send, which steers the running turn by
    // default.
    send(stateMessage({ busy: true, status: "Thinking…", queued: 2 }));
    byId.get("input")!.value = "one more thing";
    byId.get("input")!.fire("input");
    assert.equal(byId.get("stop")!.hidden, true, "Stop gives the corner up");
    assert.equal(byId.get("send")!.hidden, false);
    assert.equal(byId.get("send")!.disabled, false);
    assert.equal(byId.get("send")!.getAttribute("aria-label"), "Steer");
    byId.get("input")!.value = "";
    byId.get("input")!.fire("input");
    assert.equal(byId.get("send")!.hidden, true, "and the empty box offers Stop again");
    assert.equal(byId.get("stop")!.hidden, false);

    // A pending attachment is something to send too, so it swaps the corner
    // back even with an empty box.
    send(
      stateMessage({
        busy: true,
        attachments: [{ id: 7, label: "shot.png", kind: "image", preview: null, detail: "2 KB" }],
      }),
    );
    assert.equal(byId.get("send")!.hidden, false);
    assert.equal(byId.get("stop")!.hidden, true);

    // Hiding one of them is only half of the swap: the icon buttons are laid
    // out as inline-flex, which the UA's `[hidden]` rule cannot beat, so both
    // actions would sit in the corner at once.
    assert.match(style, /button\.icon\[hidden\],[\s\S]*?\{[^}]*display: none/s);
  });

  it("names the lines a tracked selection holds, in the label and in words", () => {
    // The chip is the only place the reader can see what the next message will
    // carry, so a selection is spelled out where it sits — and the tooltip says
    // the same thing in words, since `src/app.ts:12-15` is not what a screen
    // reader reads out.
    const { byId, send } = loadRenderer();
    send(
      stateMessage({
        context: [
          {
            id: 4,
            label: "src/app.ts:12-15",
            auto: true,
            detail: "4 lines selected — sent with the next message",
          },
          { id: 5, label: "src/other.rs", auto: true },
        ],
      }),
    );
    const chips = byId.get("chips")!;
    const selected = chips.children[0];
    assert.equal(selected.className, "chip context auto", "still the tracked chip");
    assert.equal(selected.children[1].textContent, "src/app.ts:12-15");
    assert.equal(
      selected.title,
      "src/app.ts:12-15 — 4 lines selected — sent with the next message",
    );
    assert.equal(
      selected.getAttribute("aria-label"),
      selected.title,
      "the tooltip and the name a screen reader reads agree word for word",
    );
    // A whole file says what it always did.
    const whole = chips.children[1];
    assert.equal(whole.title, "src/other.rs — the file you are editing, sent with the next message");
  });

  it("renders a thumbnail for an image and a glyph for a PDF", () => {
    const { byId, send } = loadRenderer();
    send(
      stateMessage({
        context: [{ id: 1, label: "src/main.rs" }],
        attachments: [
          {
            id: 2,
            label: "shot.png",
            kind: "image",
            preview: "data:image/png;base64,QUJD",
            detail: "12 KB · pasted",
          },
          { id: 3, label: "spec.pdf", kind: "pdf", preview: null, detail: "1.4 MB" },
        ],
      }),
    );
    const chips = byId.get("chips")!;
    assert.equal(chips.hidden, false);
    // The attachments come first: they are what the message carries.
    assert.deepEqual(
      chips.children.map((chip) => chip.className),
      ["chip attachment", "chip attachment", "chip context", "chip-clear"],
    );
    // An image's thumbnail sits in a button: a chip has room for a 96px copy,
    // so a click opens the full-size image.
    const open = chips.children[0].children[0];
    assert.equal(open.tagName, "button");
    assert.equal(open.className, "chip-open");
    assert.equal(open.children[0].tagName, "img");
    assert.equal(open.children[0].src, "data:image/png;base64,QUJD");
    assert.equal(chips.children[0].children[1].children[0].textContent, "shot.png");
    assert.equal(chips.children[0].children[1].children[1].textContent, "12 KB · pasted");
    // A PDF has no thumbnail, so it falls back to its glyph and name.
    assert.equal(chips.children[1].children[0].className, "chip-glyph");
    assert.equal(chips.children[1].children[0].textContent, "▤");
    assert.equal(chips.children[2].children[1].textContent, "src/main.rs");
  });

  it("opens the full-size image from a thumbnail, and closes it again", () => {
    const { active, byId, fireDocument, send } = loadRenderer();
    const preview = "data:image/png;base64,QUJDRA==";
    send(
      stateMessage({
        attachments: [{ id: 2, label: "shot.png", kind: "image", preview, detail: "12 KB" }],
      }),
    );
    assert.equal(byId.get("image-view")!.hidden, true);
    const open = byId.get("chips")!.children[0].children[0];
    assert.equal(open.title, "Open the full-size image");
    assert.equal(open.getAttribute("aria-label"), "Open shot.png");
    open.focus();
    open.fire("click");
    assert.equal(byId.get("image-view")!.hidden, false);
    assert.equal(byId.get("image-view-img")!.src, preview);
    assert.equal(byId.get("image-view-img")!.alt, "shot.png");
    assert.equal(active(), byId.get("image-view-close"));

    let trapped = false;
    byId.get("image-view")!.fire("keydown", {
      key: "Tab",
      preventDefault: () => { trapped = true; },
    });
    assert.equal(trapped, true);
    assert.equal(active(), byId.get("image-view-close"));

    // Clicking the backdrop, then Escape, closes it; the thumbnail itself only
    // opens it, so a click there while it is open leaves it open.
    byId.get("image-view")!.fire("click", { target: byId.get("image-view") });
    assert.equal(byId.get("image-view")!.hidden, true);
    assert.equal(active(), open);
    open.fire("click");
    fireDocument("keydown", { key: "Escape" });
    assert.equal(byId.get("image-view")!.hidden, true);
    // ...and the ✕ in the head row does too.
    open.fire("click");
    byId.get("image-view-close")!.fire("click");
    assert.equal(byId.get("image-view")!.hidden, true);
  });

  it("keeps the chip-sized copy of a thumbnail for the repaints", async () => {
    const { byId, send } = loadRenderer();
    const attachment = {
      id: 2,
      label: "photo.jpg",
      kind: "image",
      preview: "data:image/png;base64,U0hPVC1ZT1VH",
      detail: "4.2 MB · pasted",
    };
    send(stateMessage({ attachments: [attachment] }));
    // The first paint shows what the host sent, so the chip is never empty...
    const first = byId.get("chips")!.children[0].children[0].children[0];
    assert.equal(first.src, attachment.preview);
    // ...and the canvas copy it drew in the background replaces it.
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(first.src, "data:image/png;base64,QUJD");
    // Every later repaint starts from the small copy instead of decoding the
    // photo-sized one again.
    send(stateMessage({ attachments: [attachment] }));
    assert.equal(
      byId.get("chips")!.children[0].children[0].children[0].src,
      "data:image/png;base64,QUJD",
    );
  });

  it("starts one decode when a repaint arrives before the thumbnail is ready", async () => {
    const { send, readable } = loadRenderer();
    const attachment = {
      id: 3,
      label: "big.png",
      kind: "image",
      preview: "data:image/png;base64,QUJDRA==",
      detail: "9.1 MB · pasted",
    };
    // Both paints land in the same tick, before the first decode can finish.
    send(stateMessage({ attachments: [attachment] }));
    send(stateMessage({ attachments: [attachment] }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(readable().image.loads, 1, "the repaint reused the decode in flight");
  });

  it("refuses a paste past the attachment limit before reading it", async () => {
    const { byId, posted } = loadRenderer();
    const file = { name: "huge.png", type: "image/png", size: 30 * 1024 * 1024 };
    byId.get("input")!.fire("paste", {
      clipboardData: { items: [{ kind: "file", getAsFile: () => file }] },
      preventDefault: () => {},
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(last(posted), {
      k: "notice",
      text: "huge.png is past the 20 MB attachment limit.",
    });
    assert.ok(!posted.some((message) => message.k === "attach"), "the blob was never read");
  });

  it("hides the strip when nothing is pending", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    assert.equal(byId.get("chips")!.hidden, true);
  });

  it("removes one chip by id, and clears them all", () => {
    const { byId, posted, send } = loadRenderer();
    send(
      stateMessage({
        context: [{ id: 1, label: "src/main.rs" }],
        attachments: [{ id: 2, label: "shot.png", kind: "image", preview: null, detail: "2 KB" }],
      }),
    );
    const chips = byId.get("chips")!;
    chips.children[0].children[2].fire("click");
    assert.deepEqual(last(posted), { k: "removeChip", id: 2 });
    // The context chip is removed the same way: one id space, one message.
    chips.children[1].children[2].fire("click");
    assert.deepEqual(last(posted), { k: "removeChip", id: 1 });
    chips.children[2].fire("click");
    assert.deepEqual(last(posted), { k: "clearChips" });
  });

  it("offers Clear only once there is more than one chip", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ context: [{ id: 1, label: "src/main.rs" }] }));
    assert.deepEqual(
      byId.get("chips")!.children.map((chip) => chip.className),
      ["chip context"],
    );
  });

  it("paints the file the editor has open as a tracked chip", () => {
    const { byId, posted, send } = loadRenderer();
    send(
      stateMessage({
        context: [
          { id: 1, label: "src/main.rs" },
          { id: 2, label: "docs/cli.md", auto: true },
        ],
      }),
    );
    const chips = byId.get("chips")!;
    // The tracked chip is painted after the ones the user attached, and reads
    // as tracked rather than attached: dashed, its own glyph, and a tooltip
    // that says where it comes from and what takes it away.
    assert.deepEqual(
      chips.children.map((chip) => chip.className),
      ["chip context", "chip context auto", "chip-clear"],
    );
    assert.equal(chips.children[0].children[0].textContent, "❮❯");
    assert.match(chips.children[0].title, /inlined into the next message/);
    assert.equal(chips.children[1].children[0].textContent, "✎");
    assert.equal(chips.children[1].children[1].textContent, "docs/cli.md");
    assert.match(chips.children[1].title, /the file you are editing/);
    assert.match(chips.children[1].children[2].title, /Take this file out/);

    // Its ✕ is the same message as any other chip's: one id space, one handler.
    chips.children[1].children[2].fire("click");
    assert.deepEqual(last(posted), { k: "removeChip", id: 2 });
  });

  it("keeps the tracked file out of an empty box's send", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ context: [{ id: 3, label: "src/main.rs", auto: true }] }));
    // The chip is on show in the strip...
    assert.equal(byId.get("chips")!.hidden, false);
    assert.equal(byId.get("chips")!.children.length, 1, "a lone chip brings no Clear");
    // ...but an empty box still submits nothing: Enter posts no message (the
    // renderer has already announced it is ready, which is the only thing on
    // the wire), and the host would have nothing to send either.
    byId.get("input")!.fire("keydown", { key: "Enter", shiftKey: false, preventDefault: () => {} });
    assert.deepEqual(last(posted), { k: "ready" });

    // A chip of the user's own is what turns the box live, and what Clear's
    // count includes.
    send(
      stateMessage({
        context: [
          { id: 4, label: "notes.md" },
          { id: 3, label: "src/main.rs", auto: true },
        ],
      }),
    );
    assert.equal(byId.get("send")!.disabled, false);
    assert.deepEqual(
      byId.get("chips")!.children.map((chip) => chip.className),
      ["chip context", "chip context auto", "chip-clear"],
    );
  });

  it("sends the message and empties the box", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "explain this repo";
    input.fire("input");
    input.style.height = "200px";
    byId.get("send")!.fire("click");
    assert.notEqual(input.style.height, "200px");
    assert.deepEqual(last(posted), { k: "send", text: "explain this repo" });
    assert.equal(input.value, "");
    assert.equal(byId.get("send")!.disabled, true);
  });

  it("decorates complete file references while preserving the prompt sent to the host", () => {
    const { byId, posted } = loadRenderer();
    const input = byId.get("input")!;
    const prompt = 'Use @Packages to Country - Things to do component - Reviewed.xlsx and @"src/my_file.ts"#2-5 please';
    input.value = prompt;
    input.fire("input");
    assert.match(input.innerHTML, /class="file-reference">@Packages to Country - Things to do component - Reviewed\.xlsx<\/span>/);
    assert.match(input.innerHTML, /class="file-reference">@&quot;src\/my_file\.ts&quot;#2-5<\/span>/);
    assert.equal(input.value, prompt);
    input.fire("keydown", { key: "Enter", shiftKey: false, preventDefault() {} });
    const sent = posted.filter((message) => message.k === "send").at(-1);
    assert.equal(sent?.text, prompt);
  });

  it("preserves inline code mixed with references and a later filename", () => {
    const { byId } = loadRenderer();
    const input = byId.get("input")!;
    for (const prompt of [
      "Update @README using `cargo fmt` and Cargo.toml",
      'Update @"README" using `cargo fmt` and Cargo.toml',
      "Update @README using `cargo fmt` then `cargo test` and Cargo.toml",
    ]) {
      input.value = prompt;
      assert.match(input.innerHTML, /<code>cargo fmt<\/code>/);
      if (prompt.includes("cargo test")) assert.match(input.innerHTML, /<code>cargo test<\/code>/);
      assert.doesNotMatch(input.innerHTML, /\u0000/);
      assert.equal(input.value, prompt);
    }
  });

  it("edits rendered Markdown in one input, sends its source, and recalls it with Up", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    const source = "# Plan\n\n**bold** and `code`\n\n<script>alert(1)</script>";
    input.value = source;
    input.fire("input");
    assert.ok(/id="input"[^>]*contenteditable="true"/.test(shell));
    assert.ok(!shell.includes('id="markdown-preview"'));
    const html = input.innerHTML;
    assert.ok(html.includes("<h1>Plan</h1>"));
    assert.ok(html.includes("<strong>bold</strong>"));
    assert.ok(html.includes("<code>code</code>"));
    assert.ok(!html.includes("<script>"));
    byId.get("send")!.fire("click");
    assert.deepEqual(last(posted), { k: "send", text: source });
    assert.equal(input.innerHTML, "");
    input.fire("keydown", { key: "ArrowUp", preventDefault() {} });
    assert.equal(input.value, source);
    assert.equal(input.selectionStart, source.length);
    assert.ok(input.innerHTML.includes("<h1>Plan</h1>"));
    input.value = "my draft";
    input.fire("keydown", { key: "ArrowUp", preventDefault() {} });
    assert.equal(input.value, "my draft");
  });

  it("renders the DSH transcript grammar with unsigned prose and message copy actions", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({
      items: [
        { id: 1, kind: "user", text: "Explain **this**" },
        { id: 2, kind: "assistant", text: "The **plain** reply.", phase: "final_answer" },
      ],
    }));
    const transcript = byId.get("transcript")!;
    const user = transcript.querySelector(".msg.user")!;
    const assistant = transcript.querySelector(".msg.assistant")!;
    assert.ok(user.querySelector(".bubble"));
    assert.equal(assistant.querySelector(".assistant-name"), null);
    const copy = assistant.querySelector(".message-copy")!;
    assert.equal(copy.getAttribute("aria-label"), "Copy");
    assert.match(
      style,
      /\.message-action svg \{[^}]*fill: none;[^}]*stroke: currentColor;[^}]*stroke-width: 1.7;/s,
    );
    assert.match(style, /\.message-actions \{[^}]*height: 22px;[^}]*margin-top: 2px;/s);
    assert.match(style, /\.message-action \{[^}]*width: 22px;[^}]*height: 22px;[^}]*padding: 4px;/s);
    copy.fire("click", { stopPropagation() {} });
    assert.deepEqual(last(posted), { k: "copyText", text: "The **plain** reply." });
    assert.match(style, /#transcript \{ padding: 16px 32px 24px; \}/);
    assert.match(style, /\.msg\.user \.bubble \{[^}]*width: max-content;[^}]*max-width: 70\.2%;/s);
    assert.match(style, /\.msg\.user \.bubble \{[^}]*border-radius: 20px;/s);
    assert.match(style, /\.msg\.assistant \.body \{[^}]*gap: 16px;[^}]*font-size: 14px;[^}]*line-height: 24px;/s);
    assert.match(style, /\.jump-latest \{\s*right: auto;\s*left: 50%;[\s\S]*?transform: translateX\(-50%\);/);
  });

  it("recalls the raw last user message from a resumed chat and isolates chats", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ items: [{ id: 1, kind: "user", text: "**original**" }] }));
    const input = byId.get("input")!;
    input.fire("keydown", { key: "ArrowUp", preventDefault() {} });
    assert.equal(input.value, "**original**");
    const user = byId.get("transcript")!.querySelector(".msg.user")!;
    assert.ok(user.children[0].innerHTML.includes("<strong>original</strong>"));
    input.value = "";
    send(stateMessage({ sessionId: "other", items: [] }));
    input.fire("keydown", { key: "ArrowUp", preventDefault() {} });
    assert.equal(input.value, "");
  });

  it("sends the configured busy behavior", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ busy: true, status: "Thinking…", followUpBehavior: "steer" }));
    const input = byId.get("input")!;
    input.value = "use the new API";
    input.fire("input");
    assert.equal(byId.get("send")!.dataset.level, "busy");
    assert.equal(byId.get("send")!.hidden, false);
    assert.equal(byId.get("stop")!.hidden, true);
    assert.equal(byId.get("send")!.getAttribute("aria-description"), "Thinking…");
    byId.get("send")!.fire("click");
    assert.deepEqual(last(posted), { k: "send", text: "use the new API", mode: "steer" });
  });

  it("sends the opposite behavior with Cmd/Ctrl+Enter", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ busy: true, status: "Thinking…" }));
    const input = byId.get("input")!;
    input.value = "queue this";
    input.fire("input");
    input.fire("keydown", { key: "Enter", metaKey: true, preventDefault: () => {} });
    assert.deepEqual(last(posted), { k: "send", text: "queue this", mode: "queue" });

    send(stateMessage({ busy: true, status: "Thinking…", followUpBehavior: "queue" }));
    input.value = "steer this";
    input.fire("input");
    input.fire("keydown", { key: "Enter", ctrlKey: true, preventDefault: () => {} });
    assert.deepEqual(last(posted), { k: "send", text: "steer this", mode: "steer" });
  });

  it("follows Codex's three send-key modes", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ sendKey: "mod-enter-multiline" }));
    const input = byId.get("input")!;
    input.value = "one line";
    input.fire("input");
    let prevented = false;
    input.fire("keydown", { key: "Enter", preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal((last(posted) as { text?: string }).text, "one line");

    input.value = "two\nlines";
    input.fire("input");
    prevented = false;
    input.fire("keydown", { key: "Enter", preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);

    input.fire("keydown", { key: "Enter", metaKey: true, preventDefault: () => {} });
    assert.equal((last(posted) as { text?: string }).text, "two\nlines");

    send(stateMessage({ busy: true, sendKey: "mod-enter" }));
    input.value = "modifier only";
    input.fire("input");
    prevented = false;
    input.fire("keydown", { key: "Enter", preventDefault: () => { prevented = true; } });
    assert.equal(prevented, false);
    input.fire("keydown", { key: "Enter", ctrlKey: true, preventDefault: () => {} });
    assert.equal((last(posted) as { mode?: string }).mode, "steer");
  });

  it("shows Codex-style queued messages and exposes their operations", () => {
    const { byId, body, posted, send } = loadRenderer();
    send(
      stateMessage({
        busy: true,
        status: "Thinking…",
        queued: 2,
        queue: [
          { index: 0, text: "first follow-up", attachmentCount: 0 },
          { index: 1, text: "second follow-up", attachmentCount: 1 },
        ],
        followUpBehavior: "queue",
      }),
    );
    const queue = byId.get("queue")!;
    assert.equal(queue.hidden, false);
    assert.equal(body.classList.contains("running"), true);
    assert.match(style, /body\.running \.composer-strip \{ display: none; \}/);
    assert.match(style, /body\.running #composer \{ border-radius: 28px; \}/);
    assert.deepEqual(queue.children.slice(0, 2).map((row) => row.children[1].textContent), [
      "first follow-up",
      "second follow-up",
    ]);
    const actions = queue.children[0].children[2];
    assert.deepEqual(
      actions.children.map((button) => button.getAttribute("aria-label")),
      ["Steer", "Delete", "More queued-message actions"],
    );
    const more = actions.children[2];
    const menu = byId.get("queue-menu")!;
    assert.equal(queue.children[0].children.length, 3, "the popup is not clipped by the queue row");
    assert.equal(more.getAttribute("aria-haspopup"), "menu");
    assert.equal(more.getAttribute("aria-expanded"), "false");
    assert.equal(more.getAttribute("aria-controls"), "queue-menu");
    assert.equal(menu.hidden, true);

    queue.fire("click", { target: more });
    assert.equal(menu.hidden, false);
    assert.equal(more.getAttribute("aria-expanded"), "true");
    assert.deepEqual(menu.children.map((button) => button.textContent), [
      "Move up",
      "Move down",
      "Edit",
      "Use Steer for new messages",
    ]);
    assert.match(shell, /id="queue-menu"[^>]*role="menu"/);
    assert.ok(menu.children.every((button) => button.getAttribute("role") === "menuitem"));
    assert.equal(menu.children[0].disabled, true);
    assert.equal(menu.children[1].disabled, false);
    assert.match(style, /\.queued-messages \{[^}]*max-height: min\(180px, 28vh\);/s);
    assert.match(style, /\.queued-messages \{[^}]*overflow: hidden auto;/s);
    assert.match(style, /\.queued-message-menu \{[^}]*position: fixed;/s);
    assert.match(style, /\.queued-message-menu\[hidden\] \{ display: none; \}/s);
    assert.doesNotMatch(style, /:has\(\.menu-open\)/);

    const edit = menu.children[2];
    byId.get("input")!.value = "an unsent draft";
    menu.fire("click", { target: edit });
    assert.deepEqual(last(posted), {
      k: "queueAction",
      action: "edit",
      index: 0,
      direction: 0,
      text: "an unsent draft",
    });
    queue.fire("click", { target: more });
    const moveDown = menu.children[1];
    menu.fire("click", { target: moveDown });
    assert.deepEqual(last(posted), {
      k: "queueAction",
      action: "move",
      index: 0,
      direction: 1,
      text: "an unsent draft",
    });
    queue.fire("click", { target: more });
    menu.fire("click", { target: menu.children[3] });
    assert.deepEqual(last(posted), {
      k: "queueAction",
      action: "behavior",
      index: -1,
      direction: 0,
      text: "an unsent draft",
    });

    send(stateMessage({ busy: false, status: "Ready" }));
    assert.equal(body.classList.contains("running"), false);
  });

  it("asks the host what the caret is in once an @ is typed", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    // Nothing is asked of a value with no reference in it, which is most of
    // them: `input` already fired once for `hello` and posted nothing.
    input.value = "hello";
    input.fire("input");
    assert.equal(posted.some((message) => message.k === "completeAt"), false);

    input.value = "look at @sr";
    input.fire("input");
    // Every settling of the list takes a number with it — closing it here for
    // the value with no reference in it — so this is the second question the
    // renderer has asked. What matters is that each answer says which one it is
    // answering.
    assert.deepEqual(last(posted), { k: "completeAt", text: "look at @sr", caret: 11, seq: 2 });
    assert.equal(byId.get("at")!.hidden, true, "nothing is up until the host answers");

    // A click moves the caret into another token, which is asked about again —
    // and the answer to the first question is numbered, so it is dropped rather
    // than painted under a caret that has moved.
    input.selectionStart = 3;
    input.fire("click");
    assert.equal(last(posted).seq, 3);
    send({ k: "atSuggestions", seq: asked(posted) - 1, start: 0, end: 7, rows: [
      { label: "src/main.rs", kind: "file", insert: "@src/main.rs " },
    ] });
    assert.equal(byId.get("at")!.hidden, true);
  });

  it("paints the rows the host offered, and takes the one that was clicked", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "see @src";
    input.fire("input");
    send({ k: "atSuggestions", seq: asked(posted), start: 4, end: 8, rows: [
      { label: "src/", kind: "folder", insert: "@src/" },
      { label: "src/main.rs", kind: "file", insert: "@src/main.rs " },
    ] });

    const at = byId.get("at")!;
    assert.equal(at.hidden, false);
    // The first row is the one a keystroke would take, and the glyph says which
    // rows are folders.
    assert.deepEqual(
      at.children.map((row) => row.className),
      ["at-row selected", "at-row"],
    );
    assert.deepEqual(
      at.children.map((row) => row.children[1].textContent),
      ["src/", "src/main.rs"],
    );
    assert.deepEqual(
      at.children.map((row) => row.children[0].textContent),
      ["▸", "·"],
    );
    assert.equal(at.children[0].title, "src/ — a folder in this project");
    assert.equal(at.children[1].title, "src/main.rs — inlined into the next message");
    assert.deepEqual(
      at.children.map((row) => row.getAttribute("role")),
      ["option", "option"],
    );

    // A click takes the row's own insert: the whole token goes, and a file is
    // left with a space so the next word can be typed.
    at.children[1].fire("click");
    assert.equal(input.value, "see @src/main.rs ");
    assert.equal(input.selectionStart, input.value.length);
    assert.equal(at.hidden, true);
  });

  it("walks the rows with the arrows and takes one with Tab or Enter", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "@src";
    input.fire("input");
    send({ k: "atSuggestions", seq: asked(posted), start: 0, end: 4, rows: [
      { label: "src/", kind: "folder", insert: "@src/" },
      { label: "src/main.rs", kind: "file", insert: "@src/main.rs " },
    ] });
    const at = byId.get("at")!;
    const press = (key: string, shiftKey = false) => {
      let prevented = false;
      input.fire("keydown", { key, shiftKey, preventDefault: () => { prevented = true; } });
      return prevented;
    };

    assert.equal(press("ArrowDown"), true, "the arrow walks the list, not the caret");
    assert.deepEqual(
      at.children.map((row) => row.className),
      ["at-row", "at-row selected"],
    );
    assert.equal(at.children[1].getAttribute("aria-selected"), "true");
    press("ArrowDown");
    assert.deepEqual(at.children.map((row) => row.className), ["at-row selected", "at-row"]);
    press("ArrowUp");
    assert.deepEqual(at.children.map((row) => row.className), ["at-row", "at-row selected"]);

    // Tab and Enter both take the highlighted row rather than sending: a
    // reference midway through a message is not the message.
    assert.equal(press("Enter"), true);
    assert.equal(input.value, "@src/main.rs ");
    assert.equal(at.hidden, true);

    input.value = "@docs";
    input.fire("input");
    send({ k: "atSuggestions", seq: asked(posted), start: 0, end: 5, rows: [
      { label: "docs/", kind: "folder", insert: "@docs/" },
    ] });
    assert.equal(press("Tab"), true);
    assert.equal(input.value, "@docs/");
  });

  it("closes the list on Escape, and leaves the next Escape to the turn", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ busy: true }));
    const input = byId.get("input")!;
    input.value = "@src";
    input.fire("input");
    send({ k: "atSuggestions", seq: asked(posted), start: 0, end: 4, rows: [
      { label: "src/", kind: "folder", insert: "@src/" },
    ] });
    const at = byId.get("at")!;

    input.fire("keydown", { key: "Escape", shiftKey: false, preventDefault: () => {} });
    assert.equal(at.hidden, true);
    assert.equal(posted.some((message) => message.k === "stop"), false, "a turn goes on running");

    // An answer that was still on its way — a walk of the project is not
    // instant — cannot pop the list back up after it was dismissed.
    send({ k: "atSuggestions", seq: asked(posted), start: 0, end: 4, rows: [
      { label: "src/", kind: "folder", insert: "@src/" },
    ] });
    assert.equal(at.hidden, true);

    input.fire("keydown", { key: "Escape", shiftKey: false, preventDefault: () => {} });
    assert.deepEqual(last(posted), { k: "stop" });
  });

  it("hides the list when nothing answers the token", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "@src";
    input.fire("input");
    const at = byId.get("at")!;
    send({ k: "atSuggestions", seq: asked(posted), start: 0, end: 4, rows: [
      { label: "src/", kind: "folder", insert: "@src/" },
    ] });
    assert.equal(at.hidden, false);
    // The answer for the request that is live: nothing matches the token, so the
    // list goes away rather than standing there offering nothing.
    send({ k: "atSuggestions", seq: asked(posted), start: 0, end: 9, rows: [] });
    assert.equal(at.hidden, true);
    assert.equal(at.children.length, 0);
  });

  it("sends what the box holds with the list out of the way", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "read @src/main.rs";
    input.fire("input");
    assert.deepEqual(
      posted.filter((message) => message.k === "send"),
      [],
      "a reference is not a send",
    );
    byId.get("send")!.fire("click");
    assert.deepEqual(last(posted), { k: "send", text: "read @src/main.rs" });
    assert.equal(byId.get("at")!.hidden, true);
  });

  it("floats the list off the composer like the desktop palette", () => {
    // The rows belong to the message box, so the shell keeps them in that
    // subtree; the floating card is anchored to the composer rather than
    // taking room from the transcript.
    const composer = shell.slice(shell.indexOf('<div id="composer">'));
    const at = composer.indexOf('id="at"');
    const chips = composer.indexOf('id="chips"');
    assert.ok(at > 0, "the list is in the composer");
    assert.match(composer.slice(at, chips), /class="at-list"[^>]*hidden/);
    assert.ok(chips > at, "the list remains anchored in the composer subtree");
    assert.match(composer.slice(at, chips), /role="listbox"/);
    assert.match(style, /\.at-list\[hidden\]/);
    assert.match(
      style,
      /\.at-list \{[^}]*position: absolute;[^}]*bottom: calc\(100% \+ 8px\);[^}]*max-height: min\(296px, 40vh\);/s,
    );
    assert.match(style, /\.at-row \{\s*display: flex;[^}]*gap: 8px;[^}]*padding: 6px 10px;/s);
    assert.match(style, /\.at-row \.at-path \{[^}]*font-size: 12\.5px;/s);
  });

  it("completes paths inside a skill's arguments and keeps walking folders", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    const prefix = "/submit-copy Submit strings from ";
    input.value = prefix + "@Pack";
    input.fire("input");
    assert.equal(last(posted).caret, input.value.length);
    send({ k: "atSuggestions", kind: "path", seq: paletteAsked(posted), start: prefix.length, end: input.value.length, rows: [
      { label: "Package/", kind: "folder", insert: "@Package/" },
    ] });
    byId.get("at")!.children[0].fire("click");
    assert.equal(input.value, prefix + "@Package/");
    assert.equal(last(posted).caret, input.value.length);
    send({ k: "atSuggestions", kind: "path", seq: paletteAsked(posted), start: prefix.length, end: input.value.length, rows: [
      { label: "Package/copy.json", kind: "file", insert: "@Package/copy.json " },
    ] });
    input.fire("keydown", { key: "Tab", preventDefault() {} });
    assert.equal(input.value, prefix + "@Package/copy.json ");
    assert.equal(byId.get("at")!.hidden, true);
    assert.equal(posted.some((message) => message.k === "send"), false);
  });

  it("offers the project's commands and skills for a slash command being typed", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "/ox";
    input.fire("input");
    const at = byId.get("at")!;
    // The catalog is the host's — the CLI's own — so the view asks for the rows
    // rather than listing anything of its own.
    assert.deepEqual(last(posted), {
      k: "completePalette",
      text: "/ox",
      caret: 3,
      seq: paletteAsked(posted),
    });

    send({ k: "paletteRows", kind: "command", seq: paletteAsked(posted), start: 0, end: 3, rows: [
      { name: "oxide-architecture", insert: "/oxide-architecture ", arguments: "[arguments]", description: "Use when navigating the internals", kind: "skill", source: "project" },
      { name: "build", insert: "/build ", arguments: "arguments", description: "Build the project", kind: "prompt", source: "project" },
    ] });

    assert.equal(at.hidden, false);
    assert.deepEqual(
      at.children.map((row) => row.className),
      ["cmd-row selected", "cmd-row"],
    );
    // A row says the name it inserts, the arguments it takes, what it does and
    // where it came from — a skill's own kind rather than the scope.
    assert.deepEqual(
      at.children.map((row) => row.children.map((child) => child.textContent)),
      [
        ["/oxide-architecture", "[arguments]", "Use when navigating the internals", "skill"],
        ["/build", "arguments", "Build the project", "project"],
      ],
    );
    assert.equal(at.children[0].title, "/oxide-architecture — Use when navigating the internals");
    assert.equal(at.getAttribute("aria-label"), "Commands and skills");

    // A row is completed rather than run: what goes in the box is the message
    // the CLI expands, which may take arguments after it.
    at.children[0].fire("click");
    assert.equal(input.value, "/oxide-architecture ");
    assert.equal(input.selectionStart, input.value.length);
    assert.equal(at.hidden, true);
    assert.equal(
      posted.filter((message) => message.k === "completePalette").length,
      1,
      "a command is left in the box rather than re-completing",
    );

    // Enter then sends it, so taking a skill's row is what activates it.
    input.fire("keydown", { key: "Enter", shiftKey: false, preventDefault: () => {} });
    assert.deepEqual(last(posted), { k: "send", text: "/oxide-architecture " });
  });

  it("walks the palette with the arrows and takes a row with Tab", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "/";
    input.fire("input");
    send({ k: "paletteRows", kind: "command", seq: paletteAsked(posted), start: 0, end: 1, rows: [
      { name: "help", insert: "/help", arguments: "", description: "List the commands", kind: "client", source: "builtin" },
      { name: "ship", insert: "/ship ", arguments: "arguments", description: "Open a pull request", kind: "prompt", source: "project" },
    ] });
    const at = byId.get("at")!;
    const press = (key: string) => {
      let prevented = false;
      input.fire("keydown", { key, shiftKey: false, preventDefault: () => { prevented = true; } });
      return prevented;
    };

    assert.equal(press("ArrowDown"), true, "the arrow walks the palette, not the caret");
    assert.deepEqual(at.children.map((row) => row.className), ["cmd-row", "cmd-row selected"]);
    assert.equal(at.children[1].getAttribute("aria-selected"), "true");

    // Tab takes the row and leaves the command in the box: a palette is one
    // word, so there is no caret inside it to keep completing.
    assert.equal(press("Tab"), true);
    assert.equal(input.value, "/ship ");
    assert.equal(at.hidden, true);
    assert.equal(posted.some((message) => message.k === "send"), false);

    // Arguments after the name are the message, not a name to complete, and the
    // host is the one that says so.
    input.value = "/ship main";
    input.fire("input");
    send({ k: "paletteRows", kind: "command", seq: paletteAsked(posted), start: 0, end: 10, rows: [] });
    assert.equal(at.hidden, true);
    assert.equal(at.children.length, 0);
  });

  it("closes the palette on Escape and drops an answer that arrived late", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "/si";
    input.fire("input");
    send({ k: "paletteRows", kind: "command", seq: paletteAsked(posted), start: 0, end: 3, rows: [
      { name: "ship", insert: "/ship ", arguments: "arguments", description: "Open a pull request", kind: "prompt", source: "project" },
    ] });
    const at = byId.get("at")!;
    assert.equal(at.hidden, false);

    input.fire("keydown", { key: "Escape", shiftKey: false, preventDefault: () => {} });
    assert.equal(at.hidden, true);
    // The catalog crossed the host boundary: an answer for the question that was
    // cancelled cannot pop the list back up over a box the user moved on from.
    send({ k: "paletteRows", kind: "command", seq: paletteAsked(posted), start: 0, end: 3, rows: [
      { name: "ship", insert: "/ship ", arguments: "arguments", description: "Open a pull request", kind: "prompt", source: "project" },
    ] });
    assert.equal(at.hidden, true);
  });

  it("sends with Enter and keeps the newline with Shift+Enter", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "first";
    input.fire("input");

    let prevented = false;
    const preventDefault = () => {
      prevented = true;
    };
    input.fire("keydown", { key: "Enter", shiftKey: true, preventDefault });
    assert.equal(prevented, true, "the composer owns Shift+Enter");
    assert.equal(input.value, "first\n", "Shift+Enter inserts the newline");
    assert.equal(
      posted.some((message) => message.k === "send"),
      false,
    );

    input.value = "first\nsecond";
    input.fire("input");
    input.fire("keydown", { key: "Enter", shiftKey: false, preventDefault });
    assert.equal(prevented, true);
    assert.equal(last(posted).k, "send");
    assert.equal(last(posted).text, "first\nsecond");
  });

  it("moves recall with a newly named session and leaves the next new chat empty", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "first turn";
    byId.get("send")!.fire("click");
    send({ k: "session", sessionId: "named" });
    input.fire("keydown", { key: "ArrowUp", preventDefault() {} });
    assert.equal(input.value, "first turn");
    send(stateMessage());
    input.fire("keydown", { key: "ArrowUp", preventDefault() {} });
    assert.equal(input.value, "");
  });

  it("walks prompts in both directions and leaves edits and selections alone", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ items: [
      { id: 1, kind: "user", text: "older" },
      { id: 2, kind: "assistant", text: "response" },
      { id: 3, kind: "user", text: "newer" },
    ] }));
    const input = byId.get("input")!;
    const press = (key: string) => input.fire("keydown", { key, preventDefault() {} });
    press("ArrowUp");
    assert.equal(input.value, "newer");
    press("ArrowUp");
    assert.equal(input.value, "older");
    press("ArrowUp");
    assert.equal(input.value, "older");
    press("ArrowDown");
    assert.equal(input.value, "newer");
    press("ArrowDown");
    assert.equal(input.value, "");
    press("ArrowUp");
    input.setSelectionRange(0, 2);
    press("ArrowUp");
    assert.equal(input.value, "newer");
    assert.equal(input.selectionEnd, 2);
    input.value = "edited";
    input.fire("input");
    press("ArrowDown");
    assert.equal(input.value, "edited");
  });

  it("keeps queue menu focus across status updates and dismisses with Escape or an outside click", () => {
    const { byId, send, active, fireDocument } = loadRenderer();
    const state = stateMessage({ busy: true, queued: 1, queue: [{ index: 0, text: "next" }] });
    send(state);
    const queue = byId.get("queue")!;
    const more = queue.querySelector(".queued-more")!;
    const menu = byId.get("queue-menu")!;
    const press = (key: string) => menu.fire("keydown", { key, preventDefault() {} });
    queue.fire("click", { target: more });
    assert.equal(active(), menu.children[2]);
    press("ArrowUp");
    assert.equal(active(), menu.children[3]);
    press("ArrowDown");
    assert.equal(active(), menu.children[2]);
    press("End");
    assert.equal(active(), menu.children[3]);
    press("Home");
    assert.equal(active(), menu.children[2]);
    send({ ...state, k: "status", status: "Writing…" });
    assert.equal(menu.hidden, false);
    assert.equal(active(), menu.children[2]);
    fireDocument("keydown", { key: "Escape", preventDefault() {}, stopImmediatePropagation() {} });
    assert.equal(menu.hidden, true);
    assert.equal(active(), more);
    queue.fire("click", { target: more });
    fireDocument("click", { target: byId.get("input") });
    assert.equal(menu.hidden, true);
    queue.fire("click", { target: more });
    send({ ...state, k: "status", queue: [], queued: 0 });
    assert.equal(menu.hidden, true);
    assert.equal(queue.hidden, true);
  });

  it("does not stop on Escape from a dialog or image preview or on repeated Escape", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ busy: true }));
    const input = byId.get("input")!;
    const count = posted.length;
    for (const id of ["dialog", "image-view"]) {
      const overlay = byId.get(id)!;
      overlay.hidden = false;
      input.fire("keydown", { key: "Escape", preventDefault() {} });
      overlay.hidden = true;
    }
    input.fire("keydown", { key: "Escape", repeat: true, preventDefault() {} });
    assert.equal(posted.length, count);
  });

  it("stops the run on Escape while busy", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ busy: true }));
    byId.get("input")!.fire("keydown", { key: "Escape", preventDefault: () => {} });
    assert.equal(last(posted).k, "stop");
  });

  it("leaves a modified Escape to the host's own keybinding", () => {
    // The editor's focus shortcut is Cmd/Ctrl+Esc, which the browser delivers
    // to the box as an Escape: swallowing it would take the caret out of the
    // panel's hands and never bring it back.
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ busy: true }));
    const input = byId.get("input")!;
    let prevented = false;
    input.fire("keydown", {
      key: "Escape",
      metaKey: true,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, false);
    assert.equal(posted.some((message) => message.k === "stop"), false);

    input.fire("keydown", { key: "Escape", preventDefault: () => {} });
    assert.equal(last(posted).k, "stop");
  });

  it("writes the host's reference into the box at the caret", () => {
    // The editor's insert shortcut: the host reads the file and the selection
    // and hands over the reference, and the view splices it where the caret is
    // — kept off the words around it the way a typed reference sits, with the
    // caret left after it so the question goes on.
    const { byId, send, active } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "why does this loop spin";
    input.setSelectionRange(9, 9);

    send({ k: "insert", text: "@src/app.ts#5-10" });
    assert.equal(input.value, "why does @src/app.ts#5-10 this loop spin");
    assert.equal(input.selectionStart, 26);
    assert.equal(input.selectionEnd, 26);
    assert.equal(active(), input, "the caret is in the box to go on typing");
  });

  it("replaces what was selected with the host's reference, as a paste would", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "check @old.rs please";
    input.setSelectionRange(6, 13);

    send({ k: "insert", text: "@src/new.rs" });
    assert.equal(input.value, "check @src/new.rs please");
  });

  it("puts the caret in the box when the host brings the chat forward", () => {
    const { byId, send, active } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "half a question";
    input.setSelectionRange(0, 0);

    send({ k: "focusComposer" });
    assert.equal(active(), input);
    assert.equal(input.selectionStart, input.value.length);
  });

  it("tells the host when the pane takes the keyboard, and when it gives it up", () => {
    // The host toggles the caret between the editor and the composer, so it has
    // to know which side it is on.
    const { posted, fireDocument } = loadRenderer();
    fireDocument("focus");
    assert.deepEqual(last(posted), { k: "focus" });
    fireDocument("blur");
    assert.deepEqual(last(posted), { k: "blur" });
  });

  it("asks for the file picker from the Attach button", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    byId.get("attach")!.fire("click");
    assert.deepEqual(last(posted), { k: "pickFiles" });
  });

  it("turns a pasted image into an attachment and leaves a text paste alone", async () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;

    // A text paste is the message itself, so the renderer must not touch it.
    input.fire("paste", { clipboardData: { items: [{ kind: "string" }] }, preventDefault: () => {} });
    assert.equal(posted.some((message) => message.k === "attach"), false);

    input.fire("paste", {
      clipboardData: { items: [{ kind: "file", getAsFile: () => ({ type: "image/png", name: "shot.png" }) }] },
      preventDefault: () => {},
    });
    await nextTick();
    const attach = posted.find((message) => message.k === "attach");
    assert.ok(attach, "the pasted image is sent to the host");
    assert.equal(attach.name, "shot.png");
    assert.equal(attach.data, "data:image/png;base64,QUJD");
  });

  it("asks the host to read the clipboard when a pasted file cannot be read", async () => {
    // macOS refuses a webview's read of a copied file in the Desktop, Documents
    // or Downloads folder; the host's read through the CLI reaches the
    // pasteboard itself, so the paste attaches rather than failing.
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    byId.get("input")!.fire("paste", {
      clipboardData: {
        items: [
          {
            kind: "file",
            getAsFile: () => ({ type: "image/png", name: "Earlier Lines.png", unreadable: true }),
          },
        ],
      },
      preventDefault: () => {},
    });
    await nextTick();
    assert.equal(posted.some((message) => message.k === "attach"), false);
    assert.deepEqual(last(posted), { k: "attachClipboard" });
  });

  it("downscales a pasted screenshot before sending it on", async () => {
    const image = new StubImage();
    image.width = 2400;
    image.height = 1200;
    const { byId, posted, readable, send } = loadRenderer({ image });
    send(stateMessage());
    byId.get("input")!.fire("paste", {
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => ({ type: "image/png", name: "retina.png" }) }],
      },
      preventDefault: () => {},
    });
    await nextTick();
    const canvas = readable().canvas;
    assert.ok(canvas, "the image was drawn on a canvas");
    assert.equal(canvas.width, 1568);
    assert.equal(canvas.height, 784);
    assert.equal(canvas.drawn, 1);
    const attach = posted.find((message) => message.k === "attach");
    assert.equal(attach?.data, "data:image/png;base64,QUJD");
  });

  it("sends an image it cannot decode as it is, rather than dropping it", async () => {
    // A `src` the webview cannot load leaves the image's size unknown.
    const unreadable = new StubImage();
    unreadable.width = 0;
    unreadable.height = 0;
    const { byId, posted, readable, send } = loadRenderer({ image: unreadable });
    send(stateMessage());
    byId.get("input")!.fire("paste", {
      clipboardData: {
        items: [{ kind: "file", getAsFile: () => ({ type: "image/png", name: "big.png" }) }],
      },
      preventDefault: () => {},
    });
    await nextTick();
    assert.equal(readable().canvas, null);
    assert.equal(posted.find((message) => message.k === "attach")?.data, "data:image/png;base64,QUJD");
  });

  it("refuses a paste it cannot attach, and says so", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    byId.get("input")!.fire("paste", {
      clipboardData: { items: [{ kind: "file", getAsFile: () => ({ type: "text/plain", name: "a.txt" }) }] },
      preventDefault: () => {},
    });
    assert.equal(posted.some((message) => message.k === "attach"), false);
    assert.deepEqual(last(posted), {
      k: "notice",
      text: "Only images and PDFs can be attached from a paste or a drop.",
    });
  });

  it("shows the drop overlay while files are dragged over it", () => {
    const { byId, fireDocument, send } = loadRenderer();
    send(stateMessage());
    const composer = byId.get("composer")!;
    assert.equal(byId.get("dropzone")!.hidden, true);

    fireDocument("dragenter", { dataTransfer: { types: ["Files"] } });
    assert.equal(composer.classList.contains("dragging"), true);
    assert.equal(byId.get("dropzone")!.hidden, false);

    // Crossing a child element does not drop the overlay...
    fireDocument("dragleave", { relatedTarget: byId.get("input") });
    assert.equal(composer.classList.contains("dragging"), true);
    // ...leaving the view does.
    fireDocument("dragleave", { relatedTarget: null });
    assert.equal(composer.classList.contains("dragging"), false);
    assert.equal(byId.get("dropzone")!.hidden, true);
  });

  it("ignores a drag that carries no files", () => {
    const { byId, fireDocument, send } = loadRenderer();
    send(stateMessage());
    fireDocument("dragenter", { dataTransfer: { types: ["text/plain"] } });
    assert.equal(byId.get("composer")!.classList.contains("dragging"), false);
  });

  it("attaches dropped paths as paths, and a pathless blob as a data URL", async () => {
    const { byId, fireDocument, posted, send } = loadRenderer();
    send(stateMessage());
    fireDocument("dragenter", { dataTransfer: { types: ["Files"] } });
    fireDocument("drop", {
      dataTransfer: {
        files: [
          { type: "text/plain", name: "notes.txt", path: "/tmp/notes.txt" },
          { type: "image/png", name: "shot.png" },
        ],
      },
      preventDefault: () => {},
    });
    await nextTick();
    assert.deepEqual(shape(posted.find((message) => message.k === "attachFiles")), {
      k: "attachFiles",
      paths: ["/tmp/notes.txt"],
    });
    const attach = posted.find((message) => message.k === "attach");
    assert.equal(attach?.name, "shot.png");
    assert.equal(attach?.data, "data:image/png;base64,QUJD");
    // The drop ends the drag, so the overlay does not stick.
    assert.equal(byId.get("dropzone")!.hidden, true);
    assert.equal(byId.get("composer")!.classList.contains("dragging"), false);
  });
});

describe("webview run strip", () => {
  const run = { sessionId: "s2", title: "Fix the build", running: true };

  it("hides the strip while the run is the thread on screen", () => {
    const { byId, body, send } = loadRenderer();
    send(stateMessage());
    assert.equal(byId.get("run-strip")!.hidden, true, "nothing to say about another thread");
    assert.equal(
      byId.get("run-strip")!.getAttribute("aria-label"),
      null,
      "and nothing for a screen reader either",
    );

    send(stateMessage({ busy: true, status: "Editing…" }));
    send({
      k: "push",
      item: {
        id: 91,
        kind: "tool",
        name: "edit",
        args: JSON.stringify({ path: "src/main.rs" }),
        output: "Updated src/main.rs.",
        diff: "+latest",
        running: false,
      },
    });
    assert.equal(body.classList.contains("running"), true);
    assert.equal(byId.get("live-changes")!.hidden, false);

    // The reader opened another thread while the turn went on: the strip names
    // the conversation the running turn owns and is the way back to it.
    send(stateMessage({ busy: true, status: "Thinking…", run }));
    assert.equal(body.classList.contains("running"), false);
    assert.equal(byId.get("live-changes")!.hidden, true);
    assert.equal(byId.get("run-strip")!.hidden, false);
    assert.equal(byId.get("run-strip-text")!.textContent, "A turn is running in “Fix the build”");
    assert.equal(byId.get("run-open")!.title, "Open “Fix the build”");
    assert.equal(byId.get("run-open")!.getAttribute("aria-label"), "Open “Fix the build”");
    assert.equal(
      byId.get("run-strip")!.getAttribute("aria-label"),
      "A turn is running in “Fix the build”. Open it.",
    );

    // The same thread once its turn is over: it is still not the one on screen,
    // so the strip stays — the reply is there to be read.
    send(stateMessage({ run: { ...run, running: false } }));
    assert.equal(byId.get("run-strip")!.hidden, false);
    assert.equal(
      byId.get("run-strip-text")!.textContent,
      "A turn finished in “Fix the build”",
    );

    // Opening it clears the strip with the state the host sends alongside.
    send(stateMessage());
    assert.equal(byId.get("run-strip")!.hidden, true);
  });

  it("asks the host for the run's own thread from the strip", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage({ busy: true, status: "Thinking…", run }));
    byId.get("run-open")!.fire("click");
    assert.deepEqual(last(posted), { k: "control", control: "openRun" });
  });

  it("offers Stop alone while the run is in another thread", () => {
    const { byId, send } = loadRenderer();
    // A message typed here would be steered into the other thread's run and its
    // answer would land in a conversation nobody is looking at, so the corner
    // keeps nothing to send: the strip above is where the reader goes instead.
    send(stateMessage({ busy: true, status: "Thinking…", run }));
    byId.get("input")!.value = "and also…";
    byId.get("input")!.fire("input");
    assert.equal(byId.get("send")!.hidden, true, "nothing typed here is sent");
    assert.equal(byId.get("stop")!.hidden, false, "Stop is still reachable");

    // Back in the run's own thread — the strip is gone with it — the corner is
    // the configured Steer/Queue action again.
    send(stateMessage({ busy: true, status: "Thinking…" }));
    assert.equal(byId.get("send")!.hidden, false);
    assert.equal(byId.get("send")!.getAttribute("aria-label"), "Steer");
    assert.equal(byId.get("stop")!.hidden, true);
  });
});

describe("webview dialogs", () => {
  /// The two listings the host composes (`src/core/dialogs.ts`): the MCP servers
  /// with the button that turns each one over, and the session history with the
  /// rows that resume one. A row arrives with the action it posts.
  const mcp = {
    k: "dialog",
    dialog: {
      kind: "mcp",
      pin: "footer",
      title: "MCP servers",
      subtitle: "The servers this project loads, and whether Oxide can reach them.",
      note: "",
      count: 2,
      search: false,
      query: "",
      rows: [
        {
          value: "context7",
          label: "context7",
          detail: "http · source: claude (global)",
          status: "Connected",
          tone: "ok",
          action: "",
          button: "Disable context7",
          buttonAction: "mcpToggle",
          icon: "power",
          kind: "",
        },
        {
          value: "sentry",
          label: "sentry",
          detail: "stdio · source: project",
          status: "Disabled",
          tone: "muted",
          action: "",
          button: "Enable sentry",
          buttonAction: "mcpToggle",
          icon: "power",
          kind: "",
        },
      ],
      refreshLabel: "Recheck",
      refreshAction: "mcpRefresh",
    },
  };
  const sessions = {
    k: "dialog",
    dialog: {
      kind: "sessions",
      pin: "footer",
      title: "Sessions",
      subtitle: "",
      note: "",
      count: 1,
      search: true,
      query: "",
      rows: [
        {
          value: "new",
          label: "New chat",
          detail: "Close this thread and start a fresh one",
          status: "",
          tone: "",
          action: "openSession",
          button: "",
          buttonAction: "",
          icon: "",
          kind: "action",
        },
        {
          value: "fe0031b1",
          label: "Fix the flaky test",
          detail: "195 messages",
          status: "Current",
          tone: "muted",
          action: "openSession",
          buttons: [
            { label: "Pin thread", action: "sessionPin", icon: "pin" },
            { label: "Archive thread", action: "sessionArchive", icon: "archive" },
          ],
          kind: "thread",
          current: true,
        },
      ],
      refreshLabel: "",
      refreshAction: "",
    },
  };

  it("paints the rows the host composed", () => {
    const { byId, send } = loadRenderer();
    assert.equal(byId.get("dialog")!.hidden, true);
    send(mcp);
    assert.equal(byId.get("dialog")!.hidden, false);    assert.equal(byId.get("dialog-title")!.textContent, "MCP servers");
    assert.equal(
      byId.get("dialog-sub")!.textContent,
      "The servers this project loads, and whether Oxide can reach them.",
    );
    assert.equal(byId.get("dialog-note")!.hidden, true);

    const rows = byId.get("dialog-list")!.children;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].className, "dialog-row");
    // The name, what it resolves to, and the state it is in.
    assert.equal(rows[0].children[0].children[0].textContent, "context7");
    assert.equal(rows[0].children[0].children[1].textContent, "http · source: claude (global)");
    assert.equal(rows[0].children[1].className, "dialog-status tone-ok");
    assert.equal(rows[0].children[1].textContent, "Connected");
    // The `Recheck` button is an icon the shell carries, so what the host sent
    // is its tooltip and its name for a screen reader.
    assert.equal(byId.get("dialog-refresh")!.textContent, "");
    assert.equal(byId.get("dialog-refresh")!.title, "Recheck");
    assert.equal(byId.get("dialog-refresh")!.dataset.action, "mcpRefresh");
    assert.equal(byId.get("dialog-refresh")!.hidden, false);
  });

  /// The head carries how many rows the listing holds — a number a narrow pane
  /// cannot read off a scrollbar — and a listing long enough to need one carries
  /// a box to filter it. Both are the host's: only it knows how many threads the
  /// store gave it and which of them the query left.
  it("counts the listing, and offers the box the host asked for", () => {
    const { byId, posted, send } = loadRenderer();
    send(mcp);
    assert.equal(byId.get("dialog-count")!.hidden, false);
    assert.equal(byId.get("dialog-count")!.textContent, "2");
    assert.equal(byId.get("dialog-search")!.hidden, true, "a server list is not searched");

    send(sessions);
    assert.ok(byId.get("dialog")!.classList.contains("pin-footer"));
    assert.equal(byId.get("dialog")!.dataset.kind, "sessions");
    assert.equal(byId.get("dialog-count")!.textContent, "1", "the threads, not the ways out of them");
    assert.equal(byId.get("dialog-search")!.hidden, false);
    assert.equal(byId.get("dialog-search-clear")!.hidden, true, "nothing to clear yet");

    // Typing asks the host rather than hiding rows here: the rows, the count and
    // the note a search with no matches carries are all composed where they are.
    const input = byId.get("dialog-search-input")!;
    input.value = "flaky";
    input.fire("input");
    assert.deepEqual(last(posted), { k: "dialogSearch", text: "flaky" });
    assert.equal(byId.get("dialog-search-clear")!.hidden, false);

    // The host echoes the filter back with the narrowed rows, so a repaint keeps
    // the reader's text in the box.
    send({ k: "dialog", dialog: { ...sessions.dialog, query: "flaky" } });
    assert.equal(input.value, "flaky");
    assert.equal(byId.get("dialog-search-clear")!.hidden, false);

    // The box's own ✕ clears it in one click, and says so to the host.
    byId.get("dialog-search-clear")!.fire("click");
    assert.equal(input.value, "");
    assert.equal(byId.get("dialog-search-clear")!.hidden, true);
    assert.deepEqual(last(posted), { k: "dialogSearch", text: "" });

    // A listing with no count hides it rather than showing a zero, and closing
    // the listing takes the box — and what was typed in it — with it.
    send({ k: "dialog", dialog: { ...mcp.dialog, rows: [{ ...mcp.dialog.rows[0], kind: "" }], count: 0, search: false } });
    assert.equal(byId.get("dialog-count")!.hidden, true);
    assert.equal(byId.get("dialog-search")!.hidden, true);
    send(sessions);
    input.value = "flaky";
    send({ k: "dialog", dialog: null });
    assert.equal(input.value, "", "the filter belongs to the listing, not the panel");
    assert.equal(byId.get("dialog-search-clear")!.hidden, true);
  });

  it("uses the setting dialog's own search prompt", () => {
    const { byId, send } = loadRenderer();
    send({
      k: "dialog",
      dialog: {
        ...sessions.dialog,
        kind: "model",
        pin: "footer",
        title: "Model",
        searchPlaceholder: "Filter or enter a model ID…",
      },
    });
    assert.equal(byId.get("dialog-search-input")!.placeholder, "Filter or enter a model ID…");

    send(sessions);
    assert.equal(byId.get("dialog-search-input")!.placeholder, "Search sessions…");
  });

  /// A repaint under a reader who is mid-word must not take the box away from
  /// them: the answer in flight was composed with the filter the host had when
  /// the keystroke arrived, so painting it back would undo the last one.
  it("leaves the search box alone while it is being typed in", () => {
    const { byId, posted, send } = loadRenderer();
    send(sessions);
    const input = byId.get("dialog-search-input")!;
    input.focus();
    input.value = "flak";
    input.fire("input");
    assert.deepEqual(last(posted), { k: "dialogSearch", text: "flak" });

    // The store catches up — the read a turn's own end asks for — and its answer
    // carries no filter, which is not the answer to paint into a box being typed
    // in.
    send({ k: "dialog", dialog: { ...sessions.dialog, query: "" } });
    assert.equal(input.value, "flak", "the half-typed filter is not thrown away");

    // With the caret elsewhere the host's listing is painted as it was composed.
    input.fire("blur");
    send({ k: "dialog", dialog: { ...sessions.dialog, query: "" } });
    assert.equal(input.value, "");
  });

  /// The listing is made of two kinds of row, and the host says which is which:
  /// a way out of the listing, or one of the threads it lists. The view paints
  /// the difference rather than reading the labels to guess it.
  it("paints a way out of the listing apart from the threads it lists", () => {
    const { byId, send } = loadRenderer();
    send(sessions);
    const rows = byId.get("dialog-list")!.children;
    assert.equal(rows[0].className, "dialog-row action");
    assert.equal(rows[1].className, "dialog-row thread current", "the open thread is marked");
    // The mark is the host's own flag rather than a word it painted, so a row
    // that is not the open thread carries none of it — and a row of a listing
    // that is not a list of threads (a confirmation's) is neither.
    send({
      k: "dialog",
      dialog: {
        ...sessions.dialog,
        rows: [{ ...sessions.dialog.rows[1], status: "7m ago", current: false }],
      },
    });
    assert.equal(byId.get("dialog-list")!.children[0].className, "dialog-row thread");
    send({ k: "dialog", dialog: { ...mcp.dialog, rows: [{ ...mcp.dialog.rows[0], kind: "" }], count: 0, search: false } });
    assert.equal(byId.get("dialog-list")!.children[0].className, "dialog-row");
  });

  /// The header's history button is the listing's own state: it says whether the
  /// history is on screen, so the click that opened it is the one that closes it
  /// and the button never offers an action it has no state for.
  it("says on the header's button whether the history is up", () => {
    const { byId, send } = loadRenderer();
    // The shell carries the resting state (`aria-expanded="false"` in the
    // markup, which the host's own test pins), and the renderer keeps it in step
    // with what it paints from here.
    send(mcp);
    assert.equal(byId.get("resume-session")!.getAttribute("aria-expanded"), "false");
    send(sessions);
    assert.equal(byId.get("resume-session")!.getAttribute("aria-expanded"), "true");
    // Whatever else the panel is showing, only the history is what that button
    // is about.
    send(mcp);
    assert.equal(byId.get("resume-session")!.getAttribute("aria-expanded"), "false");
    send(sessions);
    send({ k: "dialog", dialog: null });
    assert.equal(byId.get("resume-session")!.getAttribute("aria-expanded"), "false");
  });

  /// A row's own button carries a switch rather than a word, so it is one glyph
  /// wide and says what it does in its tooltip — the panel is a narrow side bar,
  /// and `Disable` on every row is a column of text where a switch will do.
  it("paints each listing near the end its host selected", () => {
    const { byId, send } = loadRenderer();
    // The host decides — `dialogs.ts` pins both project listings to the
    // composer, matching Desktop — and the renderer only carries it: the class
    // is what the stylesheet moves. Read the name from
    // the stylesheet rather than spelling it a second time here, since a class
    // the two sides disagree about would leave the listing under the header.
    const pinned = /#dialog\.([\w-]+) \{/.exec(style)?.[1];
    assert.equal(pinned, "pin-footer");
    send(mcp);
    assert.equal(byId.get("dialog")!.classList.contains(pinned!), true);
    send(sessions);
    assert.equal(byId.get("dialog")!.classList.contains(pinned!), true);
    // And back, since both panes paint whichever listing the controller holds.
    send(mcp);
    assert.equal(byId.get("dialog")!.classList.contains(pinned!), true);
    // Closing one takes the pin with it: the element is hidden, but its siblings
    // are still ordered around it until the next listing says where it goes.
    send({ k: "dialog", dialog: null });
    assert.equal(byId.get("dialog")!.hidden, true);
    assert.equal(byId.get("dialog")!.classList.contains(pinned!), false);
  });

  it("paints a row's button as an icon with the host's label on it", () => {
    const { byId, send } = loadRenderer();
    send(mcp);

    const button = byId.get("dialog-list")!.children[0].children[2];
    assert.equal(button.className, "dialog-button icon-power tone-ok");
    // The stub keeps markup as text, so the SVG it was painted with is what its
    // content reads as; the words the host sent are on the button, not in it.
    assert.ok(button.innerHTML.includes("<svg"), button.innerHTML);
    assert.equal(button.title, "Disable context7");
    assert.equal(button.dataset.action, "mcpToggle");
    assert.equal(button.dataset.value, "context7");

    // A server that is off carries the same switch in the muted tone.
    const off = byId.get("dialog-list")!.children[1].children[2];
    assert.equal(off.className, "dialog-button icon-power tone-muted");
    assert.equal(off.title, "Enable sentry");
  });

  it("posts the toggle a row's button carries", () => {
    const { byId, posted, send } = loadRenderer();
    send(mcp);
    // A click on the button bubbles to the dialog the handler is on, which reads
    // the action off the element around the target.
    const button = byId.get("dialog-list")!.children[1].children[2];
    assert.equal(button.dataset.action, "mcpToggle");
    byId.get("dialog")!.fire("click", { target: button });
    assert.deepEqual(last(posted), {
      k: "dialogAction",
      action: "mcpToggle",
      value: "sentry",
    });
  });

  it("posts authorization and power as separate actions on a server that needs auth", () => {
    const { byId, posted, send } = loadRenderer();
    send({
      k: "dialog",
      dialog: {
        ...mcp.dialog,
        rows: [{
          ...mcp.dialog.rows[0],
          status: "Needs auth",
          tone: "warn",
          buttons: [
            { label: "Authorize context7", action: "mcpAuthorize", icon: "" },
            { label: "Disable context7", action: "mcpToggle", icon: "power" },
          ],
        }],
      },
    });
    const row = byId.get("dialog-list")!.children[0];
    const authorize = row.children[2];
    const power = row.children[3];
    assert.equal(authorize.textContent, "Authorize context7");
    assert.equal(authorize.dataset.action, "mcpAuthorize");
    assert.equal(power.className, "dialog-button icon-power tone-warn");
    byId.get("dialog")!.fire("click", { target: authorize });
    assert.deepEqual(last(posted), {
      k: "dialogAction",
      action: "mcpAuthorize",
      value: "context7",
    });
  });

  it("posts the action of the row a click lands in", () => {
    const { byId, posted, send } = loadRenderer();
    send(sessions);
    const rows = byId.get("dialog-list")!.children;
    // A click inside a row walks up to it, the way an event bubbles.
    assert.equal(rows[1].tagName, "button");
    byId.get("dialog")!.fire("click", { target: rows[1].children[0].children[0] });
    assert.deepEqual(last(posted), {
      k: "dialogAction",
      action: "openSession",
      value: "fe0031b1",
    });
    // The two rows the host adds itself post their own values.
    byId.get("dialog")!.fire("click", { target: rows[0] });
    assert.deepEqual(last(posted), { k: "dialogAction", action: "openSession", value: "new" });
    // A session listing has nothing to recheck, so the button is left off.
    assert.equal(byId.get("dialog-refresh")!.hidden, true);
  });

  it("paints Pin and Archive on a session row, and posts their actions", () => {
    const { byId, posted, send } = loadRenderer();
    send(sessions);
    const row = byId.get("dialog-list")!.children[1];
    const button = row.children[2];
    assert.equal(button.className, "dialog-button icon-pin tone-muted");
    assert.ok(button.innerHTML.includes("<svg"), button.innerHTML);
    assert.equal(button.title, "Pin thread");
    assert.equal(button.dataset.action, "sessionPin");
    assert.equal(button.dataset.value, "fe0031b1");
    // The row itself still resumes the thread; the trash is what deletes it.
    assert.equal(row.dataset.action, "openSession");
    const archive = row.children[3];
    assert.equal(archive.className, "dialog-button icon-archive tone-muted");
    assert.equal(archive.title, "Archive thread");
    byId.get("dialog")!.fire("click", { target: archive });
    assert.deepEqual(last(posted), { k: "dialogAction", action: "sessionArchive", value: "fe0031b1" });

    byId.get("dialog")!.fire("click", { target: button });
    assert.deepEqual(last(posted), {
      k: "dialogAction",
      action: "sessionPin",
      value: "fe0031b1",
    });
  });

  it("paints the update the CLI's check resolved, and posts its rows", () => {
    // The dialog is composed by `dialogs.ts` (which its own test pins), so what
    // is asserted here is that the renderer paints whatever the host hands it
    // and posts the action a row carries — the check itself is the command's.
    const offered = updateDialog({
      k: "ready",
      cli: null,
      check: {
        component: "extension",
        current: "0.32.0",
        latest: "0.33.0",
        tag: "extension-v0.33.0",
        pinned: false,
        updateAvailable: true,
        installation: "",
        installable: false,
        path: "",
        advice: "",
        releaseUrl: "https://github.com/jaysonwu991/oxide/releases/tag/extension-v0.33.0",
        asset: {
          name: "oxide-vscode.vsix",
          url: "https://github.com/jaysonwu991/oxide/releases/download/extension-v0.33.0/oxide-vscode.vsix",
          digest: "sha256:e02cf08397c21fc2b6f35e1d1220ac1e68bc056dbdef2ae7eb181308146fc101",
        },
      },
    });
    const { byId, posted, send } = loadRenderer();
    send({ k: "dialog", dialog: offered });
    assert.equal(byId.get("dialog-title")!.textContent, "Oxide 0.33.0 is available");
    const rows = byId.get("dialog-list")!.children;
    assert.deepEqual(
      rows.map((row) => row.dataset.action),
      ["updateInstall", "updateNotes", "dialogClose"],
    );
    byId.get("dialog")!.fire("click", { target: rows[0] });
    assert.deepEqual(last(posted), {
      k: "dialogAction",
      action: "updateInstall",
      value: "oxide-vscode.vsix",
    });
    byId.get("dialog")!.fire("click", { target: rows[1] });
    assert.deepEqual(last(posted), {
      k: "dialogAction",
      action: "updateNotes",
      value: "https://github.com/jaysonwu991/oxide/releases/tag/extension-v0.33.0",
    });

    // A release with nothing this panel installs has no install row to press —
    // the only way an install is started is a row the check offered.
    send({
      k: "dialog",
      dialog: updateDialog({
        k: "ready",
        cli: null,
        check: {
          component: "extension",
          current: "0.32.0",
          latest: "0.33.0",
          tag: "extension-v0.33.0",
          pinned: false,
          updateAvailable: true,
          installation: "",
          installable: false,
          path: "",
          advice: "Update available: oxide-vscode.vsix is on the release page.",
          releaseUrl: "https://github.com/jaysonwu991/oxide/releases/tag/extension-v0.33.0",
          asset: null,
        },
      }),
    });
    assert.deepEqual(
      byId.get("dialog-list")!.children.map((row) => row.dataset.action),
      ["updateNotes", "dialogClose"],
    );

    // A finished install offers the restart that puts the new version in charge,
    // and the row carries the action for it.
    send({
      k: "dialog",
      dialog: updateDialog({
        k: "installed",
        check: {
          component: "extension",
          current: "0.32.0",
          latest: "0.33.0",
          tag: "extension-v0.33.0",
          pinned: false,
          updateAvailable: true,
          installation: "",
          installable: false,
          path: "",
          advice: "",
          releaseUrl: "https://github.com/jaysonwu991/oxide/releases/tag/extension-v0.33.0",
          asset: null,
        },
      }),
    });
    assert.equal(byId.get("dialog-title")!.textContent, "Oxide 0.33.0 is installed");
    const installed = byId.get("dialog-list")!.children;
    assert.deepEqual(
      installed.map((row) => row.dataset.action),
      ["updateReload", "dialogClose"],
    );
    byId.get("dialog")!.fire("click", { target: installed[0] });
    assert.deepEqual(last(posted), { k: "dialogAction", action: "updateReload", value: "" });

    // The states with nothing to press paint their words and no rows at all.
    send({ k: "dialog", dialog: updateDialog({ k: "checking" }) });
    assert.equal(byId.get("dialog-title")!.textContent, "Checking for updates");
    assert.equal(byId.get("dialog-list")!.children.length, 0);
  });

  it("closes on the Close button and on Escape", () => {
    const { byId, fireDocument, posted, send } = loadRenderer();
    send(sessions);
    byId.get("dialog-close")!.fire("click");
    assert.equal(byId.get("dialog")!.hidden, true);
    assert.deepEqual(last(posted), { k: "dialogAction", action: "dialogClose", value: "" });

    // The listing hangs from the header rather than covering the panel, so a
    // click inside it — or on the padding around its rows — keeps it up: closing
    // it is the Close button, Escape, or picking a row.
    send(sessions);
    byId.get("dialog")!.fire("click", { target: byId.get("dialog-list") });
    assert.equal(byId.get("dialog")!.hidden, false);
    byId.get("dialog")!.fire("click", { target: byId.get("dialog") });
    assert.equal(byId.get("dialog")!.hidden, false);
    assert.deepEqual(last(posted), { k: "dialogAction", action: "dialogClose", value: "" });

    send(sessions);
    fireDocument("keydown", { key: "Escape" });
    assert.equal(byId.get("dialog")!.hidden, true);
    // The host is told, so the pane that attaches next does not paint it again.
    assert.equal(last(posted).action, "dialogClose");
  });

  it("leaves Escape to the composer when no dialog is up", () => {
    const { byId, fireDocument, posted, send } = loadRenderer();
    send(stateMessage({ busy: true }));
    byId.get("input")!.fire("keydown", { key: "Escape", preventDefault: () => {} });
    fireDocument("keydown", { key: "Escape" });
    // The turn is stopped once, and nothing is posted about a dialog.
    assert.deepEqual(last(posted), { k: "stop" });
  });

  it("clears the dialog when the host closes it", () => {
    const { byId, send } = loadRenderer();
    send(mcp);
    send({ k: "dialog", dialog: null });
    assert.equal(byId.get("dialog")!.hidden, true);
    assert.equal(byId.get("dialog-list")!.children.length, 0);
  });

  it("shows a note where the list has nothing to show", () => {
    const { byId, send } = loadRenderer();
    send({ k: "dialog", dialog: { ...mcp.dialog, rows: [], note: "Could not list MCP servers: exit 1" } });
    assert.equal(byId.get("dialog-note")!.hidden, false);
    assert.equal(byId.get("dialog-note")!.textContent, "Could not list MCP servers: exit 1");
    assert.equal(byId.get("dialog-list")!.children.length, 0);
    assert.equal(byId.get("dialog")!.hidden, false, "the dialog still says what happened");
  });

  /// The listing is part of the panel's own column rather than a window over it:
  /// it sits between the header and the transcript as a complete card with a
  /// row list that scrolls. It
  /// is also the one part of the column that never gives up height — a dialog
  /// squeezed down to a sliver of scrolling rows is what the flex there was for.
  it("positions the dialog near the header and gives its buttons icons", () => {
    const at = (needle: string) => shell.indexOf(needle);
    assert.ok(at("</header>") < at('id="dialog"'), "the dialog comes after the header");
    assert.ok(at('id="dialog"') < at('id="transcript"'), "and before the transcript");
    assert.ok(
      shell.includes('<section id="dialog" class="popover"'),
      "it is a popover, not an overlay",
    );
    // The transcript below is a scroll container whose content is thousands of
    // pixels tall and whose base size is that content: a dialog that may shrink
    // loses that contest and opens a couple of rows tall, which is the bug this
    // pins. The cap carries a px floor so the footer stays on screen too.
    const rule = /#dialog \{[^}]*\}/.exec(style)?.[0] ?? "";
    assert.match(rule, /flex: 0 0 auto;/, "the dialog does not shrink");
    assert.match(rule, /max-height: min\([^)]*\d+px[^)]*\)/, "its cap leaves room for the footer");
    assert.match(rule, /width: calc\(100% - 20px\);/, "it shares the composer's inset");
    assert.match(rule, /max-width: 780px;/, "it shares the composer's width cap");
    assert.match(rule, /margin: 10px auto 0;/, "the header dialog is centered with breathing room");
    assert.match(rule, /border: var\(--dialog-edge\);/, "the card has a complete outline");
    assert.match(rule, /border-radius: var\(--surface-radius\);/, "all four corners use the same radius");
    // Icon-only, with the words as the tooltip and the accessible name: the
    // shell paints each one from its own `ICONS` map.
    for (const [id, label, icon] of [
      ["dialog-refresh", "Recheck", "refresh"],
      ["dialog-close", "Close", "close"],
    ]) {
      const start = at(`id="${id}"`);
      const button = shell.slice(shell.lastIndexOf("<button", start), shell.indexOf("</button>", start));
      assert.ok(button.includes(`title="${label}"`), button);
      assert.ok(button.includes(`aria-label="${label}"`), button);
      assert.ok(button.includes(`\${ICONS.${icon}}`), button);
      assert.match(shell, new RegExp(`${icon}: ` + "`<svg"), `${icon} is drawn in ICONS`);
    }
  });

  /// One card, two positions: the markup keeps the position under the header,
  /// and `.pin-footer` moves the same complete card above the footer with
  /// `order`. The transcript is ordered between them so the listing takes its
  /// room from the transcript in either position.
  it("moves the complete dialog card to the composer when the host asks", () => {
    const pinned = /#dialog\.pin-footer \{[^}]*\}/.exec(style)?.[0] ?? "";
    assert.match(pinned, /order: 2;/, "it is placed after the transcript");
    assert.match(pinned, /box-shadow: 0 -10px/, "the shadow is cast upward");
    assert.match(pinned, /margin: 0 auto;/, "it centers on the composer without fusing to it");

    const order = (selector: string) =>
      new RegExp(`#dialog\\.pin-footer ~ ${selector} \\{\\s*order: (\\d)`).exec(style)?.[1];
    assert.equal(order("#transcript"), "1", "the transcript keeps its place");
    assert.equal(order("footer"), "3", "so does the footer, after both");
  });
});

describe("translated picker selection", () => {
  it("marks translated reasoning and trust choices by their explicit selection state", () => {
    const { byId, send } = loadRenderer();
    const info = { language: "zh-CN", languages: [], strings: { "ui.current": "当前", "reasoning.high": "高" } };
    send(stateMessage({ language: info }));
    send({ k: "dialog", dialog: reasoningDialog("high", ["auto", "high"], info) });
    const slider = byId.get("dialog-list")!.querySelector(".effort-slider")!;
    assert.equal(slider.getAttribute("aria-valuetext"), "高");
    assert.equal(slider.getAttribute("aria-valuenow"), "1");
    send({ k: "dialog", dialog: trustDialog({ setting: "default", saved: true }, info) });
    const choices = byId.get("dialog-list")!.children;
    assert.equal(choices[1].dataset.value, "trusted");
    assert.equal(choices[1].classList.contains("current"), true);
    assert.equal(choices[0].classList.contains("current"), false);
  });
});

describe("webview approvals", () => {
  /// The card the CLI's `approval_request` becomes: the tool, what it would do,
  /// the command or path it would touch, and the three answers.
  const pending = {
    id: 9,
    kind: "approval",
    requestId: 12,
    tool: "bash",
    title: "Run a shell command",
    detail: "rm -rf build",
    state: "pending",
    label: "",
  };

  it("resolves approval labels after a delayed language load and keeps decision IDs", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage({ items: [pending] }));
    const language = { language: "zh-CN", strings: {
      "dialog.approval.deny": "拒绝", "dialog.approval.once": "允许一次",
      "dialog.approval.always": "始终允许", "ui.waitingForYourAnswer": "正在等待你的回答…",
      "dialog.approval.onceHint": "仅此次运行此工具",
    } };
    send(stateMessage({ items: [pending], language }));
    const actions = find(byId.get("transcript")!, "aactions")!;
    assert.deepEqual(actions.children.slice(0, 3).map((child) => child.textContent), ["拒绝", "允许一次", "始终允许"]);
    assert.equal(actions.children[1].title, "仅此次运行此工具");
    for (const [index, decision] of ["deny", "once", "always"].entries()) {
      actions.children[index].fire("click");
      assert.deepEqual(shape(posted.at(-1)), { k: "approval", requestId: pending.requestId, decision });
    }
    send(stateMessage({ items: [pending] }));
    assert.equal(find(byId.get("transcript")!, "aactions")!.children[0].textContent, "Deny");
  });

  it("localizes completed approval labels and the tool description after a language switch", () => {
    const { byId, send } = loadRenderer();
    const language = { language: "zh-CN", strings: {
      "approval.runCommand": "运行 shell 命令", "approval.result.always": "已在此项目中始终允许",
    } };
    send(stateMessage({ items: [{ ...pending, state: "always", label: "Always allowed in this project" }] }));
    send(stateMessage({ items: [{ ...pending, state: "always", label: "Always allowed in this project" }], language }));
    assert.equal(find(byId.get("transcript")!, "asub")!.textContent, "运行 shell 命令");
    assert.equal(find(byId.get("transcript")!, "adone")!.textContent, "已在此项目中始终允许");
    assert.equal(find(byId.get("transcript")!, "adetail")!.textContent, "rm -rf build");
  });

  it("offers the three answers for a waiting request", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });

    assert.equal(find(transcript, "atool")!.textContent, "bash");
    assert.equal(find(transcript, "asub")!.textContent, "Run a shell command");
    assert.equal(find(transcript, "adetail")!.textContent, "rm -rf build");
    const actions = find(transcript, "aactions")!;
    assert.deepEqual(
      actions.children.map((child) => child.textContent),
      ["Deny", "Allow once", "Always allow", "Waiting for your answer…"],
    );
  });

  it("hides an empty detail rather than leaving a blank block", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: { ...pending, detail: "" } });
    assert.equal(find(transcript, "adetail")!.hidden, true);
  });

  /// The answer itself is the host's to send: the webview only names the
  /// request and the decision it was answered with.
  it("posts the request id and the decision a button was clicked with", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });

    const buttons = find(transcript, "aactions")!.children;
    buttons[2].fire("click");
    assert.deepEqual(shape(posted[posted.length - 1]), {
      k: "approval",
      requestId: 12,
      decision: "always",
    });

    buttons[0].fire("click");
    assert.deepEqual(shape(posted[posted.length - 1]), {
      k: "approval",
      requestId: 12,
      decision: "deny",
    });
  });

  /// An answered card keeps only what it was answered with, so a stale button
  /// can never send a second answer for a request the CLI has moved past.
  it("replaces the buttons with the answer, and repaints it from a state replay", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });
    send({ k: "approval", id: 9, state: "always", label: "Always allowed in this project" });

    const actions = find(transcript, "aactions")!;
    assert.deepEqual(
      actions.children.map((child) => child.textContent),
      ["Always allowed in this project"],
    );

    // A view that attaches later is painted from the transcript state.
    const second = loadRenderer();
    second.send(stateMessage({ items: [{ ...pending, state: "always", label: "Always allowed in this project" }] }));
    const replayed = find(second.byId.get("transcript")!, "aactions")!;
    assert.deepEqual(
      replayed.children.map((child) => child.textContent),
      ["Always allowed in this project"],
    );
  });

  it("settles a card whose run ended without an answer", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });
    send({ k: "approval", id: 9, state: "closed", label: "Not answered" });
    assert.deepEqual(
      find(transcript, "aactions")!.children.map((child) => child.textContent),
      ["Not answered"],
    );
  });
});

describe("webview questions", () => {
  /// The card the CLI's `question_request` becomes: the questions are asked one
  /// at a time, each with its options and a field for an answer of the user's
  /// own wording.
  const pending = {
    id: 4,
    kind: "question",
    requestId: 21,
    title: "Database",
    questions: [
      {
        question: "Which database?",
        header: "Database",
        options: [
          { label: "Postgres", description: "Relational" },
          { label: "SQLite", description: "Embedded" },
        ],
        multiSelect: false,
      },
    ],
    state: "pending",
    label: "",
  };

  /// The card and every answer field in it, in the order they were painted. A
  /// single choice's last one is the row asking for the user's own wording,
  /// whose value is empty so its label is never an answer.
  const fields = (card: StubElement) => card.querySelectorAll(".qchoice");
  /// Every question's own block of fields, whether or not it is the one shown.
  const blocks = (card: StubElement) => card.querySelectorAll(".qblock");
  /// The buttons the card offers, in the order they were painted.
  const actions = (card: StubElement) =>
    find(card, "qactions")!.children.map((child) => child.textContent);
  /// The button the card names on this step, which is how a click is delivered.
  const button = (card: StubElement, label: string) =>
    find(card, "qactions")!.children.find((child) => child.textContent === label)!;
  /// What each dash says about where in the questions the reader is.
  const dashes = (card: StubElement) =>
    card.querySelectorAll(".qdash").map((dash) => dash.className);

  it("keeps a partially typed file list and its caret through a state refresh", () => {
    const { byId, send, active, posted } = loadRenderer();
    const item = {
      ...pending,
      questions: [{ question: "Which two files?", header: "Files", options: [], multiSelect: false }],
    };
    const snapshot = () => stateMessage({ sessionId: "files-chat", folder: "/project", items: [item] });
    send(snapshot());
    const transcript = byId.get("transcript")!;
    const field = find(find(transcript, "question")!, "qfree")!;
    field.value = "first-file.md";
    field.setSelectionRange(5, 9);
    field.focus();

    send(snapshot());
    const card = find(transcript, "question")!;
    assert.equal(find(card, "qfree"), field);
    assert.equal(field.value, "first-file.md");
    assert.equal(active(), field);
    assert.equal(field.selectionStart, 5);
    assert.equal(field.selectionEnd, 9);
    const composer = byId.get("input")!;
    composer.focus();
    send(snapshot());
    assert.equal(active(), composer);
    assert.equal(field.value, "first-file.md");
    field.value += ", second-file.md";
    button(card, "Submit").fire("click");
    assert.deepEqual(shape(posted[posted.length - 1]), {
      k: "question",
      requestId: item.requestId,
      answers: [{ question: "Which two files?", values: ["first-file.md, second-file.md"] }],
    });
  });

  it("retains selected options, free text and the current step on repeated pending updates", () => {
    const { byId, send } = loadRenderer();
    const item = {
      ...pending,
      questions: [
        { ...pending.questions[0], multiSelect: true },
        { question: "Anything else?", header: "Notes", options: [], multiSelect: false },
      ],
    };
    const snapshot = () => stateMessage({ sessionId: "options-chat", folder: "/project", items: [item] });
    send(snapshot());
    const transcript = byId.get("transcript")!;
    const card = find(transcript, "question")!;
    fields(card)[1].checked = true;
    card.querySelectorAll(".qfree")[0].value = "keep this note";
    button(card, "Next").fire("click");
    card.querySelectorAll(".qfree")[1].value = "and this one";
    send(snapshot());
    send({ k: "question", id: item.id, state: "pending", label: "" });
    assert.equal(find(transcript, "question"), card);
    assert.equal(find(card, "qsteplabel")!.textContent, "2 of 2 questions");
    assert.equal(fields(card)[1].checked, true);
    assert.deepEqual(card.querySelectorAll(".qfree").map((field) => field.value), ["keep this note", "and this one"]);
  });

  it("does not carry a question draft into another conversation or a replacement request", () => {
    const { byId, send } = loadRenderer();
    const item = {
      ...pending,
      questions: [{ question: "Which files?", header: "Files", options: [], multiSelect: false }],
    };
    const transcript = byId.get("transcript")!;
    send(stateMessage({ sessionId: "first", folder: "/project", items: [item] }));
    find(find(transcript, "question")!, "qfree")!.value = "private-file.md";
    send(stateMessage({ sessionId: "second", folder: "/project", items: [item] }));
    assert.equal(find(find(transcript, "question")!, "qfree")!.value, "");
    find(find(transcript, "question")!, "qfree")!.value = "second-file.md";
    send(stateMessage({ sessionId: "second", folder: "/project", items: [{ ...item, requestId: 22 }] }));
    assert.equal(find(find(transcript, "question")!, "qfree")!.value, "");
  });

  /// A skill run in a new chat: the panel was painted before the CLI named the
  /// thread, the card arrived by push, and the window regaining focus repaints
  /// from a `state` that now carries the id. The draft belongs to this thread.
  it("keeps a draft when a new chat is named mid-run and the window refocuses", () => {
    const { byId, send } = loadRenderer();
    const item = {
      ...pending,
      questions: [{ question: "Which files?", header: "Files", options: [], multiSelect: false }],
    };
    const transcript = byId.get("transcript")!;
    send(stateMessage({ sessionId: null, folder: "/project", items: [] }));
    send({ k: "session", sessionId: "fresh" });
    send({ k: "push", item });
    const field = find(find(transcript, "question")!, "qfree")!;
    field.value = "half-typed.md";
    send(stateMessage({ sessionId: "fresh", folder: "/project", items: [item] }));
    assert.equal(find(find(transcript, "question")!, "qfree"), field);
    assert.equal(field.value, "half-typed.md");
  });

  it("paints a radio group and a field for the user's own answer", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });

    const card = find(transcript, "question")!;
    assert.equal(find(card, "qtitle")!.textContent, "Database");
    assert.equal(find(card, "qtext")!.textContent, "Which database?");
    const choices = fields(card);
    assert.deepEqual(
      choices.map((choice) => [choice.type, choice.value]),
      [
        ["radio", "Postgres"],
        ["radio", "SQLite"],
        ["radio", ""],
      ],
    );
    assert.deepEqual(
      card.querySelectorAll(".qdetail").map((detail) => detail.textContent),
      ["Relational", "Embedded"],
    );
    // A single-select question preselects its first option, so an answer can
    // never be blank by accident.
    assert.deepEqual(
      choices.map((choice) => choice.checked),
      [true, false, false],
    );
    assert.equal(find(card, "qfree")!.placeholder, "Type your answer…");
    assert.equal(find(card, "qhint")!.textContent, "Select one answer");
    assert.deepEqual(actions(card), ["Dismiss", "Submit", "Waiting for your answer…"]);
  });

  it("paints boxes and a hint that there is more than one answer", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        ...pending,
        questions: [{ ...pending.questions[0], multiSelect: true }],
      },
    });
    const card = find(transcript, "question")!;
    assert.deepEqual(
      fields(card).map((choice) => choice.type),
      ["checkbox", "checkbox"],
    );
    // A multi-select question starts with nothing ticked, and offers the user's
    // own wording beside the labels rather than as a row of its own.
    assert.deepEqual(
      fields(card).map((choice) => choice.checked),
      [false, false],
    );
    assert.equal(find(card, "qhint")!.textContent, "Select all that apply");
    assert.equal(find(card, "qfree")!.placeholder, "Or type your own answer…");
  });

  it("asks for free text where no options are offered", () => {
    const { active, byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        ...pending,
        title: "What should it be called?",
        questions: [
          { question: "What should it be called?", header: "", options: [], multiSelect: false },
        ],
      },
    });
    const card = find(transcript, "question")!;
    assert.deepEqual(fields(card), []);
    assert.equal(find(card, "qfree")!.placeholder, "Type your answer…");
    // Nothing to pick, so the caret is where the answer goes rather than
    // waiting to be clicked into.
    assert.equal(active(), find(card, "qfree"));
    // Nothing to hint at, and the card's own title already asks the question.
    assert.equal(find(card, "qhint")!.hidden, true);
    assert.equal(find(card, "qtext")!.hidden, true);
    assert.equal(find(card, "qtitle")!.textContent, "What should it be called?");
  });

  /// A call that asks several things shows one of them at a time, counts them
  /// and marks the one being asked, so the card never reads as one long form.
  const twoQuestions = {
    ...pending,
    questions: [
      pending.questions[0],
      { question: "Anything else?", header: "Notes", options: [], multiSelect: false },
    ],
  };

  it("asks one question at a time, counting them", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: twoQuestions });

    const card = find(transcript, "question")!;
    assert.equal(find(card, "qsteplabel")!.textContent, "1 of 2 questions");
    assert.deepEqual(dashes(card), ["qdash current", "qdash todo"]);
    assert.deepEqual(
      blocks(card).map((block) => block.hidden),
      [false, true],
    );
    assert.equal(find(card, "qtext")!.textContent, "Which database?");
    assert.deepEqual(actions(card), ["Dismiss", "Next", "Waiting for your answer…"]);

    // Walking on marks the question answered and leaves it behind.
    const first = blocks(card)[0];
    first.querySelectorAll(".qchoice")[0].checked = false;
    first.querySelectorAll(".qchoice")[1].checked = true;
    button(card, "Next").fire("click");
    assert.equal(find(card, "qsteplabel")!.textContent, "2 of 2 questions");
    assert.deepEqual(dashes(card), ["qdash done", "qdash current"]);
    assert.deepEqual(
      blocks(card).map((block) => block.hidden),
      [true, false],
    );
    assert.equal(find(card, "qtext")!.textContent, "Anything else?");
    assert.equal(find(card, "qheader")!.textContent, "Notes");
    assert.deepEqual(actions(card), ["Dismiss", "Back", "Submit", "Waiting for your answer…"]);

    // Walking back finds the question that was left still answered.
    button(card, "Back").fire("click");
    assert.equal(find(card, "qsteplabel")!.textContent, "1 of 2 questions");
    assert.deepEqual(dashes(card), ["qdash current", "qdash todo"]);
    assert.deepEqual(
      blocks(card).map((block) => block.hidden),
      [false, true],
    );
    assert.deepEqual(
      fields(card).map((choice) => choice.checked),
      [false, true, false],
    );
  });

  /// The answers are the host's to send: the view names the request and what
  /// was ticked and typed, and the question each answer belongs to. The last
  /// question's Submit sends the whole set, including what earlier steps kept.
  it("posts the ticks and the typed text as the answers", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        ...pending,
        questions: [
          { ...pending.questions[0], multiSelect: true },
          { question: "Anything else?", header: "", options: [], multiSelect: false },
        ],
      },
    });
    const card = find(transcript, "question")!;
    const [first, second] = blocks(card);
    first.querySelectorAll(".qchoice")[1].checked = true;
    first.querySelector(".qfree")!.value = "  and fast  ";
    button(card, "Next").fire("click");
    second.querySelector(".qfree")!.value = "ship it";
    button(card, "Submit").fire("click");

    assert.deepEqual(shape(posted[posted.length - 1]), {
      k: "question",
      requestId: 21,
      answers: [
        { question: "Which database?", values: ["SQLite", "and fast"] },
        { question: "Anything else?", values: ["ship it"] },
      ],
    });
  });

  /// A single choice offers the user's own wording as one of its choices, so
  /// picking it is what makes the typed text answer — the row's empty value is
  /// never sent, and neither is the label it replaced.
  it("sends the user's own answer in place of the picked label", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });

    const card = find(transcript, "question")!;
    const choices = fields(card);
    choices[0].checked = false;
    choices[2].checked = true;
    find(card, "qfree")!.value = "  DuckDB  ";
    button(card, "Submit").fire("click");

    assert.deepEqual(shape(posted[posted.length - 1]), {
      k: "question",
      requestId: 21,
      answers: [{ question: "Which database?", values: ["DuckDB"] }],
    });
  });

  it("leaves text typed under a picked label out of the answer", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });

    const card = find(transcript, "question")!;
    fields(card)[0].checked = false;
    fields(card)[1].checked = true;
    find(card, "qfree")!.value = "a note the row never asked for";
    button(card, "Submit").fire("click");

    assert.deepEqual(shape(posted[posted.length - 1]), {
      k: "question",
      requestId: 21,
      answers: [{ question: "Which database?", values: ["SQLite"] }],
    });
  });

  it("sends an empty answer list for Dismiss, which is a dismissal", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });
    button(find(transcript, "question")!, "Dismiss").fire("click");
    assert.deepEqual(shape(posted[posted.length - 1]), {
      k: "question",
      requestId: 21,
      answers: [],
    });
  });

  it("replaces the fields with the answers, and repaints it from a state replay", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: pending });
    send({ k: "question", id: 4, state: "answered", label: "Postgres" });

    const card = find(transcript, "question")!;
    assert.deepEqual(fields(card), []);
    assert.deepEqual(actions(card), ["Postgres"]);

    const second = loadRenderer();
    second.send(stateMessage({ items: [{ ...pending, state: "closed", label: "Not answered" }] }));
    assert.deepEqual(
      find(second.byId.get("transcript")!, "qactions")!.children.map((child) => child.textContent),
      ["Not answered"],
    );
  });
});

describe("webview links", () => {

  it("preserves Markdown hard breaks while joining soft wraps", () => {
    const { byId, send } = loadRenderer();
    const text = "✅ Committed  \n✅ Verified  \n✅ Ready\n\nWrapped\nprose\n\nFirst\\\nSecond";
    send(stateMessage({ items: [{ id: 1, kind: "assistant", text }] }));
    const assistant = byId.get("transcript")!.querySelector(".msg.assistant")!;
    const html = assistant.querySelector(".body")!.innerHTML;
    assert.equal(html, "<p>✅ Committed<br>✅ Verified<br>✅ Ready</p><p>Wrapped prose</p><p>First<br>Second</p>");
  });

  it("keeps inline formatting across hard breaks and protects multiline code", () => {
    const { byId, send } = loadRenderer();
    for (const [text, expected] of [
      ["**first  \nsecond**", "<p><strong>first<br>second</strong></p>"],
      ["*first  \nsecond*", "<p><em>first<br>second</em></p>"],
      ["~~first  \nsecond~~", "<p><del>first<br>second</del></p>"],
      ["`first  \nsecond`", "<p><code>first   second</code></p>"],
      ["``first `code`  \nsecond``", "<p><code>first `code`   second</code></p>"],
    ]) {
      send(stateMessage({ items: [{ id: 1, kind: "assistant", text }] }));
      const assistant = byId.get("transcript")!.querySelector(".msg.assistant")!;
      const html = assistant.querySelector(".body")!.innerHTML;
      assert.equal(html, expected);
    }
  });

  it("marks complete Mermaid fences while leaving streamed and ordinary code alone", () => {
    const { byId, send } = loadRenderer();
    for (const [text, complete] of [
      ["```mermaid\nflowchart LR; A --> B\n```", true],
      ["```mermaid\nflowchart LR; A -->", false],
      ["```js\nconst x = 1;\n```", false],
    ] as const) {
      send(stateMessage({ items: [{ id: 1, kind: "assistant", text }] }));
      const assistant = byId.get("transcript")!.querySelector(".msg.assistant")!;
      const html = assistant.querySelector(".body")!.innerHTML;
      assert.equal(html.includes('data-complete="true"'), complete);
    }
  });

  it("renders balanced brackets in link labels without leaking Markdown", () => {
    const { byId, send } = loadRenderer();
    const text = "PR [#11519 [CYB-5757] feat: allow indexing](https://github.com/Skyscanner/falcon/pull/11519) is open.";
    send(stateMessage({ items: [{ id: 1, kind: "assistant", text }] }));
    const assistant = byId.get("transcript")!.querySelector(".msg.assistant")!;
    const html = assistant.querySelector(".body")!.innerHTML;
    assert.equal(html, '<p>PR <a href="https://github.com/Skyscanner/falcon/pull/11519" target="_blank" rel="noreferrer">#11519 [CYB-5757] feat: allow indexing</a> is open.</p>');
  });


  /// A reply's link is an anchor, and VS Code's own webview host opens every
  /// http(s) anchor it sees clicked: its `handleInnerClick` posts
  /// `did-click-link` to the workbench, which hands the URL to the opener
  /// service, and it does not ask whether the page has already dealt with that
  /// click. The panel asks the host to open the link itself, so a click left to
  /// reach the host's own listener would be two browser tabs for one click.
  it("opens the link a click landed on, and stops the click there", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    const anchor = new StubElement("a");
    anchor.setAttribute("href", "https://github.com/jaysonwu991/oxide/pull/176");
    transcript.appendChild(anchor);

    let stopped = 0;
    let prevented = 0;
    const before = posted.length;
    transcript.fire("click", {
      target: anchor,
      preventDefault: () => {
        prevented += 1;
      },
      stopPropagation: () => {
        stopped += 1;
      },
    });

    assert.deepEqual(shape(posted.slice(before)), [
      { k: "openUrl", url: "https://github.com/jaysonwu991/oxide/pull/176" },
    ]);
    assert.equal(prevented, 1, "the webview is told not to navigate");
    assert.equal(stopped, 1, "and the host's own link handler never sees the click");
  });

  it("leaves a click that is not a link to the rest of the panel", () => {
    const { byId, posted, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;

    let stopped = 0;
    const before = posted.length;
    transcript.fire("click", {
      target: transcript,
      preventDefault: () => {},
      stopPropagation: () => {
        stopped += 1;
      },
    });

    assert.equal(stopped, 0);
    assert.equal(posted.length, before);
  });
});

describe("webview change cards", () => {
  /// The card a turn's `turn_changes` frame becomes: what the run changed, the
  /// rows the host composed, and the baseline every diff is drawn against. The
  /// view paints it and nothing else — a click only names the card and the row.
  const card = {
    id: 4,
    kind: "changes",
    title: "Edited 2 files",
    totals: "+2 −9",
    added: 2,
    removed: 9,
    baseline: "abc123",
    after: "def456",
    project: "/w",
    more: null,
    undoable: true,
    undone: false,
    rows: [
      {
        path: "src/main.rs",
        status: "modified",
        letter: "M",
        detail: "+2 −1",
        added: 2,
        removed: 1,
        binary: false,
        title: "Show src/main.rs in VS Code's diff editor",
        index: 0,
      },
      {
        path: "docs/old.md",
        status: "deleted",
        letter: "D",
        detail: "−8",
        added: 0,
        removed: 8,
        binary: false,
        title: "Show docs/old.md in VS Code's diff editor",
        index: 1,
      },
    ],
  };

  it("lists the turn's files with the path and detail the host sent", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: card });

    const box = find(transcript, "changes")!;
    assert.equal(find(box, "changes-title")!.textContent, "Edited 2 files");
    assert.deepEqual(
      find(box, "changes-total")!.children
        .filter((child) => !child.classList.contains("stats-gap"))
        .map((child) => child.textContent),
      ["+2", "−9"],
    );
    const rows = box.querySelectorAll(".change-row");
    assert.equal(rows.length, 2);
    assert.deepEqual(
      rows.map((row) => [
        row.children[0].children.map((child) => child.textContent).join(""),
        row.children[1].children
          .filter((child) => !child.classList.contains("stats-gap"))
          .map((child) => child.textContent)
          .join(" "),
      ]),
      [
        ["src/main.rs", "+2 −1"],
        ["docs/old.md", "−8"],
      ],
    );
    // The directory is quieter than the filename, and each row says what it opens.
    assert.equal(rows[0].children[0].children[0].className, "change-directory");
    assert.equal(rows[0].children[0].children[1].className, "change-filename");
    assert.equal(rows[1].children[1].children[0].className, "stats-del");
    assert.equal(rows[0].title, "Show src/main.rs in VS Code's diff editor · modified");
  });

  it("opens VS Code's diff editor for the row that was clicked", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: card });

    const rows = find(transcript, "changes")!.querySelectorAll(".change-row");
    // A click that lands on the path still belongs to the row it sits in.
    transcript.fire("click", { target: rows[1].children[0] });
    assert.deepEqual(last(posted), { k: "openChangeDiff", id: 4, index: 1 });
    transcript.fire("click", { target: rows[0] });
    assert.deepEqual(last(posted), { k: "openChangeDiff", id: 4, index: 0 });
    assert.equal(byId.has("review"), false);
    assert.equal(byId.get("dialog")!.hidden, true);
    assert.equal(posted.filter((message) => message.k === "openChangeDiff").length, 2);
  });

  it("opens the whole turn from the card's own icon", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: card });

    const open = find(transcript, "changes-open")!;
    assert.equal(open.title, "Open every file in VS Code's diff editor");
    assert.equal(open.getAttribute("aria-label"), open.title);
    transcript.fire("click", { target: open });
    assert.deepEqual(last(posted), { k: "openAllChanges", id: 4 });

    // The header itself is words, so a click beside the icon is not a click on
    // it: nothing is opened by reading the listing.
    const before = posted.length;
    transcript.fire("click", { target: find(transcript, "changes-title")! });
    assert.equal(posted.length, before);
  });

  it("paints the card a pane that attaches later replays", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ items: [card] }));
    const box = find(byId.get("transcript")!, "changes")!;
    assert.equal(box.querySelectorAll(".change-row").length, 2);
    // The card is a reply, so it takes the welcome page down with it.
    assert.equal(byId.get("empty")!.hidden, true);
  });

  it("leaves the total out when the turn changed no lines", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: { ...card, totals: "", added: 0, removed: 0, rows: [{ ...card.rows[1], detail: "binary", binary: true, added: 0, removed: 0 }] },
    });
    assert.equal(find(transcript, "changes-total"), null);
    assert.equal(find(transcript, "change-detail")!.textContent, "binary");
  });

  it("offers Undo, which is the host's to confirm and the CLI's to do", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: card });

    const undo = find(transcript, "changes-undo")!;
    assert.equal(undo.textContent, "Undo");
    const actions = find(transcript, "changes-actions")!;
    assert.equal(actions.children[0].className, "changes-undo");
    assert.equal(actions.children[1].className, "changes-review");
    assert.equal(actions.children[1].textContent, "View changes");
    assert.equal(undo.hidden, false, "the newest turn's card offers it");
    assert.equal(find(transcript, "changes-note")!.hidden, true);
    undo.fire("click");
    // Names the card rather than restoring: the host asks first, and the
    // restore itself is the confirmation's row.
    assert.deepEqual(last(posted), { k: "undoChanges", id: 4 });
  });

  it("takes the Undo away from a card a newer turn came after", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: card });
    send({ k: "changes", id: 4, undoable: false, undone: false });
    assert.equal(find(transcript, "changes-undo")!.hidden, true);
    assert.equal(find(transcript, "changes-note")!.hidden, true);

    // A pane that attaches later replays the same state, so the card it paints
    // offers nothing even though its listing is the same.
    const replayed = loadRenderer();
    replayed.send(stateMessage({ items: [{ ...card, undoable: false }] }));
    assert.equal(find(replayed.byId.get("transcript")!, "changes-undo")!.hidden, true);
  });

  it("says Undone once the turn has been put back", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: card });
    send({ k: "changes", id: 4, undoable: false, undone: true });

    const note = find(transcript, "changes-note")!;
    assert.equal(note.textContent, "Undone");
    assert.equal(note.hidden, false);
    assert.equal(find(transcript, "changes-undo")!.hidden, true);
    // The listing stays: what the turn did is still what it did.
    assert.equal(find(transcript, "changes")!.querySelectorAll(".change-row").length, 2);
  });

  it("folds a listing longer than the card shows behind one row", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    const rows = Array.from({ length: 7 }, (_, index) => ({
      path: `src/file${index}.rs`,
      status: "modified",
      letter: "M",
      detail: "+1 −1",
      added: 1,
      removed: 1,
      binary: false,
      title: `Show src/file${index}.rs in VS Code's diff editor`,
      index,
    }));
    send({
      k: "push",
      item: {
        ...card,
        title: "Edited 7 files",
        more: { visible: 3, closed: "Show 4 more files", open: "Show less" },
        rows,
      },
    });

    const listing = find(transcript, "changes")!.querySelectorAll(".change-row");
    assert.deepEqual(
      listing.map((row) => row.hidden),
      [false, false, false, true, true, true, true],
    );
    const more = find(transcript, "changes-more")!;
    const label = find(more, "changes-more-label")!;
    assert.equal(label.textContent, "Show 4 more files");
    more.fire("click");
    assert.deepEqual(listing.map((row) => row.hidden).every((hidden) => !hidden), true);
    assert.equal(label.textContent, "Show less");
    more.fire("click");
    assert.equal(listing[6].hidden, true);
    assert.equal(label.textContent, "Show 4 more files");

    // A card whose listing fits has no such row at all.
    const small = loadRenderer();
    small.send(stateMessage({ items: [card] }));
    assert.equal(find(small.byId.get("transcript")!, "changes-more"), null);
  });
});

describe("webview native changes review", () => {
  const card = {
    id: 4,
    kind: "changes",
    title: "Edited 2 files",
    totals: "+3 −9",
    baseline: "abc123",
    rows: [
      {
        path: "src/main.rs",
        status: "modified",
        letter: "M",
        detail: "+3 −1",
        added: 3,
        removed: 1,
        binary: false,
        title: "Show src/main.rs in VS Code's diff editor",
        index: 0,
      },
      {
        path: "docs/old.md",
        status: "deleted",
        letter: "D",
        detail: "−8",
        added: 0,
        removed: 8,
        binary: false,
        title: "Show docs/old.md in VS Code's diff editor",
        index: 1,
      },
    ],
  };

  it("opens Review directly in VS Code's Changes editor", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage({ items: [card] }));
    find(byId.get("transcript")!, "changes-review")!.fire("click");
    assert.deepEqual(last(posted), { k: "openAllChanges", id: 4 });
    assert.equal(byId.has("review"), false);
    assert.equal(byId.get("dialog")!.hidden, true);
  });

  it("offers no Review button for an empty change card", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ items: [{ ...card, rows: [], totals: "" }] }));
    assert.equal(find(byId.get("transcript")!, "changes-review"), null);
  });
});

describe("webview scrolling", () => {
  /// A reply arrives as a delta per model chunk and is painted on the next
  /// animation frame, so the view has to follow the height the paint adds rather
  /// than the one it had when the delta arrived.
  it("follows diagram layout changes only while following output", async () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ items: [{ id: 1, kind: "assistant", text: "a line. ".repeat(200) }] }));
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    byId.get("jump-latest")!.fire("click");
    const image = new StubElement("img");
    image.textContent = "diagram grows. ".repeat(100);
    transcript.appendChild(image);
    transcript.fire("oxide-diagram-layout");
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
    transcript.scrollTop = 0;
    transcript.fire("scroll");
    image.textContent += "more output. ".repeat(100);
    transcript.fire("oxide-diagram-layout");
    assert.equal(transcript.scrollTop, 0);
  });

  it("follows a streamed reply to its last line", async () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;

    send({ k: "push", item: { id: 1, kind: "assistant", text: "" } });
    for (let chunk = 0; chunk < 4; chunk += 1) {
      send({ k: "append", id: 1, field: "text", delta: "a line of the reply. ".repeat(20) });
      await nextTick();
    }
    assert.ok(transcript.scrollHeight > transcript.clientHeight, "the reply outgrows the pane");
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
  });

  it("stays put for a reader who scrolled away, and follows again from the bottom", async () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    send({ k: "push", item: { id: 1, kind: "assistant", text: "" } });
    send({ k: "append", id: 1, field: "text", delta: "a line of the reply. ".repeat(20) });
    await nextTick();

    // Reading something further up: the output must not pull the view back.
    transcript.scrollTop = 0;
    send({ k: "append", id: 1, field: "text", delta: "another line. ".repeat(20) });
    await nextTick();
    assert.equal(transcript.scrollTop, 0);

    // Back at the bottom, the view follows once more.
    transcript.scrollTop = transcript.scrollHeight;
    send({ k: "append", id: 1, field: "text", delta: "one line more. ".repeat(20) });
    await nextTick();
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
  });

  it("pauses on an upward wheel before its scroll event or a pending paint", async () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    send({ k: "push", item: { id: 1, kind: "assistant", text: "a line. ".repeat(100) } });
    const top = transcript.scrollTop;
    send({ k: "append", id: 1, field: "text", delta: "pending output. ".repeat(20) });
    transcript.fire("wheel", { deltaY: -1 });
    send({ k: "append", id: 1, field: "text", delta: "more output. ".repeat(20) });
    await nextTick();
    assert.equal(transcript.scrollTop, top);
    assert.equal(byId.get("jump-latest")!.hidden, false);
    byId.get("jump-latest")!.fire("click");
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
    assert.equal(byId.get("jump-latest")!.hidden, true);
    send({ k: "append", id: 1, field: "text", delta: "follow again. ".repeat(20) });
    await nextTick();
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
  });

  it("positions the jump button once while reading and resumes when the whole chat fits", () => {
    const { byId, send, resize } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    send({ k: "push", item: { id: 1, kind: "assistant", text: "a line. ".repeat(100) } });
    const bounds = transcript.getBoundingClientRect.bind(transcript);
    let reads = 0;
    transcript.getBoundingClientRect = () => { reads++; return bounds(); };
    for (const top of [80, 60, 40]) {
      transcript.scrollTop = top;
      transcript.fire("scroll", {});
    }
    assert.equal(reads, 1);
    transcript.fire("load", {});
    assert.equal(transcript.scrollTop, 40);
    transcript.scrollTop = 0;
    transcript.clientHeight = transcript.scrollHeight;
    resize();
    transcript.clientHeight = 100;
    resize();
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
  });

  it("keeps a small scroll above the bottom while streaming", async () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    send({ k: "push", item: { id: 1, kind: "assistant", text: "a line. ".repeat(100) } });
    const top = transcript.scrollHeight - transcript.clientHeight - 10;
    transcript.scrollTop = top;
    send({ k: "append", id: 1, field: "text", delta: "more output. ".repeat(20) });
    await nextTick();
    assert.equal(transcript.scrollTop, top);
    transcript.scrollTop = transcript.scrollHeight;
    send({ k: "append", id: 1, field: "text", delta: "follow again. ".repeat(20) });
    await nextTick();
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
  });

  /// A running command's body is its own scroll container capped at 40vh, and
  /// writing its text back resets it to the top: a long build would sit showing
  /// its first line while the output it is producing goes past below.
  it("keeps a running command's output on its newest line", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;

    send({
      k: "push",
      item: { id: 4, kind: "tool", name: "bash", args: { command: "cargo test" }, running: true, output: "" },
    });
    const body = find(transcript, "tbody")!;
    body.clientHeight = 60;
    send({ k: "append", id: 4, field: "output", delta: "test result: ok. ".repeat(40) });
    assert.ok(body.scrollHeight > body.clientHeight, "the output outgrows the body");
    assert.equal(body.scrollTop, body.scrollHeight);
  });

  it("leaves a finished card's expanded output at the top", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    send({
      k: "push",
      item: {
        id: 4,
        kind: "tool",
        name: "edit",
        args: { filePath: "src/main.rs" },
        output: "line\n".repeat(200),
        diff: "--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-old\n+new",
        running: false,
      },
    });
    // An edit card is the one line it reads as until it is asked for, so it is
    // clicked before its output is on screen at all.
    transcript.fire("click", { target: find(transcript, "thead")! });
    const body = find(transcript, "tbody")!;
    body.clientHeight = 60;
    // Expanding a card is a request to read it from the beginning.
    assert.equal(body.scrollTop, 0);
  });

  it("keeps the pull request a command raised as a direct link", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    send({
      k: "push",
      item: {
        id: 12,
        kind: "tool",
        name: "bash",
        args: { command: "gh pr create --fill" },
        output: "https://github.com/jaysonwu991/oxide/pull/352\n[exit: 0]",
        running: false,
      },
    });
    const link = find(byId.get("transcript")!, "tool-pull-link")!;
    assert.equal(link.hidden, false);
    assert.equal(link.getAttribute("href"), "https://github.com/jaysonwu991/oxide/pull/352");
    assert.match(link.innerHTML, /Pull request #352/);
    byId.get("transcript")!.fire("click", {
      target: link,
      preventDefault() {},
      stopPropagation() {},
    });
    const opened = posted.filter((message) => message.k === "openUrl").at(-1);
    assert.equal(opened?.k, "openUrl");
    assert.equal(opened?.url, "https://github.com/jaysonwu991/oxide/pull/352");
  });

  it("puts a link glyph ahead of every composer link", () => {
    assert.match(style, /\.markdown-input a::before \{[^}]*width: 0\.85em;[^}]*mask: url\("data:image\/svg\+xml/);
  });

  it("re-follows the bottom when the pane itself shrinks", async () => {
    const { byId, resize, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    send({ k: "push", item: { id: 1, kind: "assistant", text: "a line of the reply. ".repeat(20) } });
    await nextTick();
    assert.equal(transcript.scrollTop, transcript.scrollHeight);

    // An attachment chip or a taller message box takes a bite out of the pane,
    // which would leave the newest line just under the fold.
    transcript.clientHeight = 60;
    resize();
    assert.equal(transcript.scrollTop, transcript.scrollHeight);
  });

  it("leaves a reader who scrolled away alone when the pane shrinks", async () => {
    const { byId, resize, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    transcript.clientHeight = 100;
    send({ k: "push", item: { id: 1, kind: "assistant", text: "a line of the reply. ".repeat(20) } });
    await nextTick();
    transcript.scrollTop = 0;

    transcript.clientHeight = 60;
    resize();
    assert.equal(transcript.scrollTop, 0);
  });
});

/// The call that changed a file reads as one line — the path in its header, the
/// counts beside it — because the turn's changes are listed together by the
/// change card at the end of the run. Its own diff is kept for the reader who
/// clicks the card, and never painted twice.
describe("webview tool card", () => {
  const editCard = (over: Record<string, unknown> = {}) => ({
    k: "push",
    item: {
      id: 4,
      kind: "tool",
      name: "edit",
      args: JSON.stringify({ path: "src/main.rs" }),
      output: "Successfully replaced 1 block(s) in src/main.rs.",
      diff: "@@ -1 +1 @@\n-old\n+new\n+another",
      running: false,
      ...over,
    },
  });

  it("groups adjacent tool calls into one expandable Codex-style activity row", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({ k: "push", item: { id: 2, kind: "tool", name: "read", args: '{"path":"src/one.rs"}', output: "one", running: false } });
    send({ k: "push", item: { id: 3, kind: "tool", name: "grep", args: '{"pattern":"needle"}', output: "two", running: false } });
    send({ k: "push", item: { id: 4, kind: "tool", name: "edit", args: '{"path":"src/two.rs"}', output: "oldText matched twice", running: false, isError: true } });

    const activities = transcript.querySelectorAll(".tool-activity");
    const activity = activities[0];
    const head = activity.querySelector(".tahead")!;
    assert.equal(activities.length, 1);
    assert.equal(activity.classList.contains("multi"), true);
    assert.equal(activity.classList.contains("failed"), true);
    assert.equal(head.hidden, false);
    assert.equal(activity.querySelector(".tabody")!.hidden, true);
    assert.equal(
      activity.querySelector(".ta-label")!.textContent,
      "Read 1 · Searched 1 · Edited 1",
    );
    assert.equal(activity.querySelector(".ta-detail")!.hidden, true);
    assert.equal(activity.querySelector(".ta-state")!.textContent, "1 failed");
    assert.equal(head.getAttribute("role"), "button");
    assert.equal(head.getAttribute("aria-expanded"), "false");
    assert.match(head.getAttribute("aria-label")!, /3 tool calls/);
    assert.doesNotMatch(head.getAttribute("aria-label")!, /oldText matched twice/);

    send({ k: "push", item: { id: 5, kind: "tool", name: "read", args: '{"path":"src/two.rs"}', output: "corrected", running: false } });
    assert.equal(transcript.querySelectorAll(".tool-activity").length, 1);
    assert.equal(
      activity.querySelector(".ta-label")!.textContent,
      "Read 2 · Searched 1 · Edited 1",
    );
    assert.equal(activity.classList.contains("failed"), true);

    head.fire("click");
    assert.equal(activity.querySelector(".tabody")!.hidden, false);
    assert.equal(head.getAttribute("aria-expanded"), "true");
    head.fire("keydown", { key: " ", preventDefault() {} });
    assert.equal(activity.querySelector(".tabody")!.hidden, true);

    send({ k: "push", item: { id: 6, kind: "assistant", text: "The search found the next file." } });
    send({ k: "push", item: { id: 7, kind: "tool", name: "read", args: '{"path":"src/three.rs"}', output: "three", running: false } });
    const after = transcript.querySelectorAll(".tool-activity");
    assert.equal(after.length, 2);
    assert.equal(after[1].classList.contains("single"), true);
    assert.equal(after[1].querySelector(".tahead")!.hidden, false);
    assert.equal(after[1].querySelector(".ta-label")!.textContent, "Reading three.rs");
    assert.equal(after[1].querySelector(".ta-detail")!.textContent, "src/three.rs");
    assert.equal(after[1].querySelector(".tabody")!.hidden, true);
    assert.match(style, /\.tool-activity\.failed \.ta-label,/);
    assert.match(style, /\.tool-activity \.tahead\.running \.ta-label,/);
    assert.match(style, /\.tool-activity\.multi \.ta-label/);
  });

  it("replays adjacent stored calls as one group and keeps later steps apart", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({
      items: [
        { id: 1, kind: "tool", name: "read", args: '{"path":"src/one.rs"}', output: "one", running: false },
        { id: 2, kind: "tool", name: "read", args: '{"path":"src/two.rs"}', output: "two", running: false },
        { id: 3, kind: "assistant", text: "The next file differs." },
        { id: 4, kind: "tool", name: "read", args: '{"path":"src/three.rs"}', output: "three", running: false },
      ],
    }));
    const activities = byId.get("transcript")!.querySelectorAll(".tool-activity");
    assert.equal(activities.length, 2);
    assert.equal(activities[0].classList.contains("multi"), true);
    assert.equal(activities[0].querySelector(".ta-label")!.textContent, "Read 2");
    assert.equal(activities[0].querySelector(".ta-detail")!.hidden, true);
    assert.equal(activities[0].querySelector(".tabody")!.hidden, true);
    assert.equal(activities[1].classList.contains("single"), true);
    assert.equal(activities[1].querySelector(".ta-label")!.textContent, "Reading three.rs");
  });

  it("summarizes the active turn's file changes above the compact composer", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ busy: true, status: "Editing…" }));
    send({ k: "push", item: { id: 3, kind: "user", text: "make the change" } });
    send(editCard());
    const pill = byId.get("live-changes")!;
    assert.equal(pill.hidden, false);
    assert.match(pill.innerHTML, /1 file changed/);
    assert.match(pill.innerHTML, /\+2/);
    assert.match(pill.innerHTML, /−1/);
    assert.match(style, /\.live-changes \{[^}]*border-radius: 14px;/s);
    assert.match(
      style,
      /\.live-changes \{[^}]*display: flex;[^}]*width: max-content;[^}]*margin: 0 auto 8px;/s,
      "the shrink-wrapped summary is centered on the composer",
    );

    pill.fire("click");
    assert.equal(find(byId.get("transcript")!, "tool")!.classList.contains("expanded"), true);

    send(editCard({ id: 5, args: JSON.stringify({ path: "src/other.rs" }), diff: "+other" }));
    send(editCard({ id: 6, diff: "+latest" }));
    const toolCards = byId.get("transcript")!.querySelectorAll(".tool");
    pill.fire("click");
    assert.equal(toolCards[2].classList.contains("expanded"), true);
    assert.equal(toolCards[1].classList.contains("expanded"), false);

    send({ k: "status", status: "Ready", busy: false, queued: 0, queue: [] });
    assert.equal(pill.hidden, true);
  });

  it("keeps snapshot totals after completion and opens native Changes", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    send({ k: "push", item: { id: 3, kind: "user", text: "edit using a shell" } });
    send({ k: "push", item: {
      id: 4, kind: "changes", title: "Edited 1 file", totals: "+7 −2", added: 7, removed: 2,
      baseline: "abc", after: "def", project: "/w/app", more: null, undoable: true, undone: false,
      rows: [{
        path: "README.md",
        status: "modified",
        letter: "M",
        detail: "+7 −2",
        added: 7,
        removed: 2,
        binary: false,
        title: "README.md",
        index: 0,
      }],
    } });
    const pill = byId.get("live-changes")!;
    assert.equal(pill.hidden, false);
    assert.match(pill.innerHTML, /1 file changed/);
    assert.match(pill.innerHTML, /\+7/);
    assert.match(pill.innerHTML, /−2/);
    pill.fire("click");
    assert.deepEqual(last(posted), { k: "openAllChanges", id: 4 });
    assert.equal(byId.has("review"), false);
    assert.equal(byId.get("dialog")!.hidden, true);
    send({ k: "changes", id: 4, undone: true, undoable: false });
    assert.equal(pill.hidden, true);
  });

  it("distinguishes search patterns and collapses an empty result to one line", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        id: 8,
        kind: "tool",
        name: "grep",
        args: JSON.stringify({
          path: "/home/dev/Projects/falcon",
          pattern: "generateUrl|ums-generation",
        }),
        output: "No matches found",
        elapsed: 569,
        running: false,
        isError: false,
      },
    });

    const card = find(transcript, "tool")!;
    assert.equal(card.classList.contains("quiet"), true);
    assert.equal(card.querySelector(".targ")!.textContent, '"generateUrl|ums-generation"');
    assert.match(String((card.querySelector(".thead") as unknown as { title: string }).title), /falcon/);
    assert.equal(card.querySelector(".tstate")!.textContent, "0 matches · 569ms");
    assert.equal(card.querySelector(".tbody")!.hidden, true);
    assert.equal(card.querySelector(".thint")!.hidden, true);
    assert.equal(card.querySelector(".thead")!.getAttribute("role"), null);
  });

  it("keeps dependency warnings behind the successful shell result without losing output", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const output = "POST http://service/v1/copy\nCreated: 6\nFailed: 0\n[stderr]\nRequestsDependencyWarning: unsupported dependency\n  warnings.warn(\n[exit: 0]";
    send({ k: "push", item: { id: 41, kind: "tool", name: "bash", args: '{"command":"python submit.py"}', output, running: false, isError: false } });
    const card = find(byId.get("transcript")!, "tool")!;
    assert.equal(card.querySelector(".tbody")!.textContent, "Created: 6\nFailed: 0\n[exit: 0]");
    assert.equal(card.querySelector(".thint")!.textContent, "Show 4 more lines");
    byId.get("transcript")!.fire("click", { target: card.querySelector(".thint")! });
    assert.equal(card.querySelector(".tbody")!.textContent, output);
  });

  it("copies the complete command and result from a tool row", () => {
    const { byId, send, posted } = loadRenderer();
    send(stateMessage());
    const command = 'export PATH="$PATH:/opt/bin"; cargo test --all';
    send({
      k: "push",
      item: {
        id: 42,
        kind: "tool",
        name: "bash",
        args: JSON.stringify({ command }),
        output: "all tests passed\n",
        running: false,
        isError: false,
      },
    });
    const card = find(byId.get("transcript")!, "tool")!;
    const buttons = card.querySelectorAll(".tool-copy");
    assert.equal(card.querySelector(".tname")!.children[1]!.textContent, "Command");
    assert.equal(buttons.length, 2);
    assert.equal(buttons[1].hidden, false);

    buttons[0].fire("click", { stopPropagation() {} });
    assert.deepEqual(last(posted), { k: "copyText", text: command });
    buttons[1].fire("click", { stopPropagation() {} });
    assert.deepEqual(last(posted), { k: "copyText", text: "all tests passed\n" });
    assert.equal(buttons[1].classList.contains("copied"), true);
    assert.match(shell, /case "copyText":\s*await vscode\.env\.clipboard\.writeText\(message\.text \?\? ""\);/);
  });

  it("shows the entire failed edit diagnostic even when its first lines wrap", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const output = `No changes were written to ${"long/project/path/".repeat(12)}SKILL.md; the entire edit batch was rejected.\n\nedits[5].oldText did not match anything.\n\nRead the target again and resend the entire batch.`;
    send({ k: "push", item: { id: 40, kind: "tool", name: "edit", args: '{"path":"SKILL.md"}', output, running: false, isError: true } });
    const card = find(byId.get("transcript")!, "tool")!;
    assert.equal(card.querySelector(".tbody")!.textContent, output);
    assert.equal(card.querySelector(".tbody")!.hidden, false);
    assert.equal(card.querySelector(".thint")!.hidden, true);
    assert.match(style, /\.tool\.error \.tbody\s*\{[^}]*max-height: 42vh;/);
  });

  it("shows an edited file as one line with its counts", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send(editCard());

    const card = find(transcript, "tool")!;
    assert.equal(card.querySelector(".targ")!.textContent, "src/main.rs");
    assert.equal(card.querySelector(".tstate")!.textContent, "✔ +2 −1");
    assert.equal(card.querySelector(".tbody")!.hidden, true, "the body stays folded");
    assert.equal(card.querySelector(".thint")!.hidden, true, "there is nothing hidden but the diff");
    const diff = card.children[card.children.length - 1]!;
    assert.equal(diff.hidden, true, "the diff is held back");
    assert.match(diff.textContent, /src\/main\.rs/);
  });

  it("shows the call's own diff when the card is clicked, and folds it again", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send(editCard());
    const card = find(transcript, "tool")!;
    const diff = card.children[card.children.length - 1]!;
    const head = card.querySelector(".thead")!;
    // A card with a diff has one line to unfold, so its header is the control
    // that opens it.
    assert.equal(head.getAttribute("role"), "button");
    assert.equal(head.tabIndex, 0);

    transcript.fire("click", { target: head });
    assert.equal(diff.hidden, false, "the diff is what the card was asked for");
    assert.equal(card.querySelector(".tbody")!.hidden, false, "and the result comes back with it");
    assert.equal(head.getAttribute("aria-expanded"), "true");

    transcript.fire("click", { target: head });
    assert.equal(diff.hidden, true, "clicking again folds it away");
    assert.equal(card.querySelector(".tbody")!.hidden, true);
  });

  it("shows shell results above blank and decorative footer lines", () => {
    const { byId, send } = loadRenderer();
    const output = "Result: complete\nFiles: 5\nTests: passed\n════════════════\n\n[exit: 0]";
    send(stateMessage({ items: [{ id: 6, kind: "tool", name: "bash", args: "{}", output, running: false }] }));
    const transcript = byId.get("transcript")!;
    const card = find(transcript, "tool")!;
    assert.equal(card.querySelector(".tbody")!.textContent, "Files: 5\nTests: passed\n[exit: 0]");
    transcript.fire("click", { target: card.querySelector(".thint")! });
    assert.equal(card.querySelector(".tbody")!.textContent, output);
  });

  it("opens a folded result from the row that offers it, and folds it back", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        id: 6,
        kind: "tool",
        name: "bash",
        args: JSON.stringify({ command: "cargo test" }),
        output: Array.from({ length: 40 }, (_, line) => `line ${line}`).join("\n"),
        running: false,
      },
    });

    const card = find(transcript, "tool")!;
    const body = card.querySelector(".tbody")!;
    const hint = card.querySelector(".thint")!;
    const preview = body.textContent;
    assert.equal(hint.textContent, "Show 37 earlier lines");
    assert.equal(hint.getAttribute("aria-expanded"), "false");

    // The words offering the rest of the command are the same handle as the
    // header's caret, so clicking them is what opens the card.
    transcript.fire("click", { target: hint });
    assert.equal(hint.textContent, "Show less", "the row offers the fold back where the output ends");
    assert.equal(hint.getAttribute("aria-expanded"), "true");
    assert.equal(card.classList.contains("expanded"), true);
    assert.match(body.textContent, /^line 0/, "the whole result, from its first line");
    assert.ok(body.textContent.length > preview.length);

    transcript.fire("click", { target: hint });
    assert.equal(hint.textContent, "Show 37 earlier lines", "the same row folds it away again");
    assert.equal(card.classList.contains("expanded"), false);
    assert.equal(body.textContent, preview);

    // The body is the output itself, selected and copied rather than clicked.
    transcript.fire("click", { target: body });
    assert.equal(body.textContent, preview, "a click in the output folds nothing");
  });

  it("toggles a folded card from its handle with the keyboard", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        id: 7,
        kind: "tool",
        name: "read",
        args: JSON.stringify({ path: "src/main.rs" }),
        output: Array.from({ length: 30 }, (_, line) => `line ${line}`).join("\n"),
        running: false,
      },
    });

    const card = find(transcript, "tool")!;
    const hint = card.querySelector(".thint")!;
    assert.equal(hint.textContent, "Show 26 more lines");
    assert.equal(hint.getAttribute("role"), "button", "the handle is reachable with Tab");
    assert.equal(hint.tabIndex, 0);

    let prevented = false;
    transcript.fire("keydown", { key: "Enter", target: hint, preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, "a handled key does not also act on the page");
    assert.equal(hint.textContent, "Show less");
    transcript.fire("keydown", { key: " ", target: hint, preventDefault: () => { prevented = true; } });
    assert.equal(hint.textContent, "Show 26 more lines");
    // Any other key is left alone, so the panel keeps its own shortcuts.
    transcript.fire("keydown", { key: "a", target: hint, preventDefault: () => { prevented = true; } });
    assert.equal(hint.textContent, "Show 26 more lines");
  });

  it("leaves a call that changed nothing reading as before", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        id: 5,
        kind: "tool",
        name: "read",
        args: JSON.stringify({ path: "src/main.rs" }),
        output: Array.from({ length: 30 }, (_, line) => `line ${line}`).join("\n"),
        running: false,
      },
    });

    const card = find(transcript, "tool")!;
    const body = card.querySelector(".tbody")!;
    assert.equal(body.hidden, false, "a plain result keeps its preview");
    assert.match(body.textContent, /line 0/);
    assert.equal(card.querySelector(".thint")!.hidden, false);
    assert.equal(card.querySelector(".tstate")!.textContent, "✔");
    assert.equal(card.classList.contains("foldable"), true, "there is a rest to open");
  });

  it("keeps what the call took beside what it changed", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    // The start travels in the item rather than being stamped when the card was
    // built, and the runtime is the host's own measurement: the card paints what
    // it is handed, so two panes and a repaint cannot disagree about a call that
    // ran for a while.
    const startedAt = Date.now() - 2_400;
    send({
      k: "push",
      item: {
        id: 9,
        kind: "tool",
        name: "edit",
        args: JSON.stringify({ path: "src/main.rs" }),
        output: "",
        running: true,
        startedAt,
      },
    });
    const card = find(transcript, "tool")!;
    const state = card.querySelector(".tstate")!;
    assert.match(state.innerHTML, /spinner/, "a running card shows the spinner, not a result");
    // The live counter appears past a second, and counts from the call: the
    // card was painted now, and the call began 2.4s ago.
    assert.equal(state.innerHTML, '<span class="spinner"></span>2.4s', "counting from the call");

    send({
      k: "patch",
      id: 9,
      patch: {
        output: "done",
        running: false,
        isError: false,
        diff: "@@ -1 +1 @@\n-a\n+b",
        startedAt: null,
        elapsed: 240,
      },
    });
    // The finished card paints the number it was handed, not a second reading of
    // the clock: this call is measured at 240ms where it began.
    assert.match(state.textContent, /^✔ \+1 −1 240ms$/, state.textContent);

    // Unfolding the card repaints it: the runtime it took is the one the call
    // was measured for, not the time since the card was painted.
    transcript.fire("click", { target: card.querySelector(".thead")! });
    assert.equal(state.textContent, "✔ +1 −1 240ms", "a repaint does not age the number");
  });

  it("carries the runtime it was handed through a rebuilt transcript", () => {
    // A pane that attaches mid-thread is painted from one `state` message, and a
    // thread switch rebuilds the list: the runtime is the item's, so the card
    // that comes back says what the call took rather than starting again.
    const { byId, send } = loadRenderer();
    send(stateMessage());
    send({
      k: "state",
      items: [
        {
          id: 9,
          kind: "tool",
          name: "edit",
          args: "{}",
          output: "done",
          running: false,
          isError: false,
          elapsed: 1_400,
        },
      ],
    });
    const state = find(byId.get("transcript")!, "tool")!.querySelector(".tstate")!;
    assert.equal(state.textContent, "✔ 1.4s");
    // ...and a stored card, which took no time here, carries none.
    send({
      k: "state",
      items: [{ id: 10, kind: "tool", name: "read", args: "{}", output: "x", running: false, unknown: true }],
    });
    const stored = find(byId.get("transcript")!, "tool")!.querySelector(".tstate")!;
    assert.equal(stored.textContent, "•");
  });

  it("draws no fold on a card that already shows everything it has", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send({
      k: "push",
      item: {
        id: 8,
        kind: "tool",
        name: "bash",
        args: JSON.stringify({ command: "git status --short" }),
        output: " M src/main.rs",
        running: false,
      },
    });

    const card = find(transcript, "tool")!;
    const head = card.querySelector(".thead")!;
    assert.equal(card.querySelector(".tbody")!.textContent, " M src/main.rs");
    assert.equal(card.querySelector(".thint")!.hidden, true);
    // Nothing behind the header, so it is not a control at all: no caret, no tab
    // stop, and no button for a screen reader to be told about.
    assert.equal(card.classList.contains("foldable"), false);
    assert.equal(head.getAttribute("role"), null);
    assert.equal(head.getAttribute("aria-expanded"), null);
    assert.equal(head.tabIndex, -1);
    transcript.fire("click", { target: head });
    assert.equal(card.classList.contains("foldable"), false);
    assert.equal(card.classList.contains("expanded"), false, "nothing to open");
    assert.equal(card.querySelector(".tbody")!.textContent, " M src/main.rs");
  });

  it("marks a card replayed from a stored thread as unrecorded, not successful", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const transcript = byId.get("transcript")!;
    send(editCard({ unknown: true, output: "oldText not found in src/main.rs" }));

    const card = find(transcript, "tool")!;
    const state = card.querySelector(".tstate")!;
    // A stored thread records neither the file the call found nor whether it
    // applied, so the card claims no state: not the green of one that landed.
    assert.equal(state.textContent, "• +2 −1");
    assert.equal(card.classList.contains("done"), false);
    assert.equal(card.classList.contains("error"), false, "a failure reads the same as a success");
    assert.equal(card.classList.contains("unknown"), true);
    assert.match(state.title, /not recorded/);
    // The change it asked for is still what the card unfolds.
    assert.equal(card.classList.contains("foldable"), true);
  });
});

describe("webview sent messages", () => {
  it("shows a picture a message carried, not only its file name", () => {
    const { byId, send } = loadRenderer();
    const preview = "data:image/png;base64,QUJD";
    send({
      k: "push",
      item: {
        id: 1,
        kind: "user",
        text: "what is this?",
        context: [
          { label: "src/main.rs", preview: null },
          { label: "screenshot.png", preview },
        ],
      },
    });
    const list = find(byId.get("transcript")!, "ctx")!;
    // A file the message carried is still its name.
    assert.equal(list.children[0].tagName, "span");
    assert.equal(list.children[0].textContent, "src/main.rs");
    // An image is the picture: the name is the chip's tooltip rather than what
    // it is painted as.
    const picture = list.children[1];
    assert.equal(picture.tagName, "button");
    assert.equal(picture.className, "chip pic");
    assert.equal(picture.textContent, "");
    assert.equal(picture.children[0].tagName, "img");
    assert.equal(picture.children[0].src, preview);
    assert.equal(picture.children[0].alt, "screenshot.png");
    // WebKit drags a picture out of the page by default, and that drag is the
    // one gesture whose click it withholds.
    assert.equal(picture.children[0].draggable, false);
    assert.equal(picture.getAttribute("aria-label"), "Open screenshot.png");
  });

  it("opens a sent picture full size from its thumbnail", () => {
    const { byId, send } = loadRenderer();
    const preview = "data:image/png;base64,QUJDRA==";
    send({
      k: "push",
      item: { id: 1, kind: "user", text: "", context: [{ label: "shot.png", preview }] },
    });
    assert.equal(byId.get("image-view")!.hidden, true);
    find(byId.get("transcript")!, "pic")!.fire("click");
    assert.equal(byId.get("image-view")!.hidden, false);
    assert.equal(byId.get("image-view-img")!.src, preview);
    assert.equal(byId.get("image-view-img")!.alt, "shot.png");
    assert.equal(byId.get("image-view-name")!.textContent, "shot.png");
  });
});

/// The block the panel starts on, which is the page a closed thread returns
/// you to: `#empty` is the new-chat page, and a notice is painted on it rather
/// than instead of it.
describe("webview welcome page", () => {
  /// The home state the desktop app's own page paints, in the panel's own
  /// words: the suggestions are the four that app offers, and they fill the
  /// composer rather than sending anything.
  it("offers the same four things to start from, filling the composer", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ folder: "/work/oxide" }));
    const row = byId.get("empty-suggestions")!;
    assert.equal(row.hidden, false, "a folder is open, so there is somewhere to run");
    assert.equal(byId.get("empty-lead")!.textContent, "/work/oxide");
    const buttons = row.children;
    assert.equal(buttons.length, 4);
    const first = "Explain this codebase and its architecture.";
    assert.equal(buttons[0].textContent, first);

    // A suggestion goes into the box: taking one is not sending it.
    const input = byId.get("input")!;
    row.fire("click", { target: buttons[0] });
    assert.equal(input.value, first);
    assert.equal(byId.get("send")!.disabled, false, "the box now holds something to send");
    assert.equal(byId.get("transcript")!.scrollTop >= 0, true);
  });

  /// With no folder there is nowhere to run, so the page says what to do rather
  /// than inviting a message the send would refuse.
  it("repaints suggestions and send actions after a delayed language load", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ folder: "/work/oxide" }));
    const language = { language: "zh-CN", strings: {
      "home.suggestion1": "解释此代码库及其架构。",
      "composer.send": "发送",
      "composer.sendHint": "发送 (Enter)",
      "composer.queue": "排队",
      "composer.queueHint": "排队等待下一回合 (Enter)",
      "composer.steer": "引导",
      "composer.steerHint": "引导当前回复 (Enter)",
      "composer.stopHint": "停止当前回合",
    } };
    send(stateMessage({ folder: "/work/oxide", language }));
    const row = byId.get("empty-suggestions")!;
    assert.equal(row.children.length, 4);
    assert.equal(row.children[0].textContent, language.strings["home.suggestion1"]);
    row.fire("click", { target: row.children[0] });
    assert.equal(byId.get("input")!.value, language.strings["home.suggestion1"]);
    const button = byId.get("send")!;
    assert.equal(button.title, "发送");
    assert.equal(button.getAttribute("aria-label"), "发送");
    for (const [behavior, label, hint] of [
      ["queue", "排队", "排队"],
      ["steer", "引导", "引导"],
    ]) {
      send(stateMessage({ folder: "/work/oxide", language, busy: true, followUpBehavior: behavior }));
      assert.equal(button.title, hint);
      assert.equal(button.getAttribute("aria-label"), label);
      assert.match(byId.get("stop")!.title, /^停止当前回合 \(Esc\)/);
      byId.get("input")!.fire("input");
      assert.equal(button.getAttribute("aria-label"), label);
    }
    send(stateMessage({ folder: "/work/oxide" }));
    assert.equal(row.children[0].textContent, "Explain this codebase and its architecture.");
  });

  it("says a folder has to be open before anything can run", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ folder: null }));
    assert.equal(byId.get("empty-suggestions")!.hidden, true);
    assert.equal(
      byId.get("empty-lead")!.textContent,
      "Open a folder to run Oxide: sessions and context are per project.",
    );

    // Opening one puts the invitation and the suggestions back.
    send(stateMessage({ folder: "/work/oxide" }));
    assert.equal(byId.get("empty-suggestions")!.hidden, false);
    assert.equal(
      byId.get("empty-lead")!.textContent,
      "/work/oxide",
    );
  });

  it("shows the owning project without confusing it with the branch or worktree", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage({ folder: "/work/oxide/", footer: { ...footer, worktree: { name: "review", title: "/work/oxide-review" } } }));
    assert.equal(byId.get("project")!.hidden, false);
    assert.equal(byId.get("project-name")!.textContent, "oxide");
    assert.equal(byId.get("project")!.title, "/work/oxide/");
    assert.equal(byId.get("branch")!.textContent, "main");
    assert.equal(byId.get("worktree-name")!.textContent, "review");
    send(stateMessage({ folder: "C:\\work\\oxide" }));
    assert.equal(byId.get("project-name")!.textContent, "oxide");
    send(stateMessage({ folder: null }));
    assert.equal(byId.get("project")!.hidden, true);
    assert.equal(byId.get("project-name")!.textContent, "");
  });

  it("declares the home state's own parts", () => {
    for (const id of ["empty-lead", "empty-suggestions"]) {
      assert.match(shell, new RegExp(`id="${id}"`), id);
    }
    // Hidden in the markup and filled by the renderer, so a panel that has not
    // heard from the host yet offers nothing it cannot run.
    assert.match(shell, /id="empty-suggestions" class="suggestions" hidden/);
    assert.doesNotMatch(shell, /<button[^>]*data-prompt/);
    // The row is laid out as a responsive grid, and an author-level `display` beats
    // the browser's own rule for `hidden` — so the attribute has an explicit rule
    // of its own, or a folder that was closed again would leave the suggestions
    // it built on screen behind the ruled-out invitation.
    assert.match(style, /\.empty \.suggestions\[hidden\] \{[^}]*display: none;[^}]*\}/s);
  });

  it("stays up while the page only carries a line about it", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    assert.equal(byId.get("empty")!.hidden, false, "a fresh panel shows the welcome page");

    // What the host sends after New chat: the thread is closed, which is news,
    // and the page is still the page you can start typing on.
    send({
      k: "state",
      items: [
        {
          id: 1,
          kind: "notice",
          text: "New chat: the next message starts a thread of its own.",
          tone: "info",
        },
      ],
    });
    assert.equal(byId.get("empty")!.hidden, false, "a notice is not a message");
  });

  it("gives way to the first thing said in the thread", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    send({ k: "push", item: { id: 2, kind: "user", text: "say hi", context: [] } });
    assert.equal(byId.get("empty")!.hidden, true);
  });
});


describe("static shell localization", () => {
  it("repaints the welcome title and native placeholders when language arrives or changes", () => {
    const { send, byId } = loadRenderer();
    send(stateMessage({ language: { language: "zh-CN", strings: {
      "home.title": "我们要构建什么？",
      "surface.searchSessionsPlaceholder": "搜索会话…",
    } } }));
    assert.equal(byId.get("welcome-title")!.textContent, "我们要构建什么？");
    assert.equal(byId.get("dialog-search-input")!.getAttribute("placeholder"), "搜索会话…");
    send(stateMessage({ language: null }));
    assert.equal(byId.get("welcome-title")!.textContent, "What should we build?");
    assert.equal(byId.get("dialog-search-input")!.getAttribute("placeholder"), "Search sessions…");
  });

  it("renders welcome catalog text as text", () => {
    const { send, byId } = loadRenderer();
    send(stateMessage({ language: { language: "zh-CN", strings: {
      "home.title": '<img src=x> & text',
    } } }));
    assert.equal(byId.get("welcome-title")!.textContent, "<img src=x> & text");
  });

  it("translates running and retry statuses while preserving tool identifiers", () => {
    const { send, byId } = loadRenderer();
    send(stateMessage({ language: { language: "zh-CN", strings: {
      "extension.RunningTool": "正在运行 {tool}…",
      "extension.RetryingAttemptMaxInSecondsS": "将在 {seconds} 秒后重试（{attempt}/{max}）…",
    } } }));
    send({ k: "status", status: "Running read_file…", busy: true, queued: 0, queue: [], footer });
    assert.match(byId.get("stop")!.title, /正在运行 read_file…/);
    send({ k: "status", status: "Retrying (2/3) in 5s…", busy: true, queued: 0, queue: [], footer });
    assert.match(byId.get("stop")!.title, /将在 5 秒后重试（2\/3）…/);
  });
});

/// The composer and the transcript the way the desktop app's tabs keep them:
/// one draft per conversation, the place each was read to, nodes that a
/// repaint does not need to redraw, and the next message offered as a draft.
describe("webview conversations", () => {
  const thread = (sessionId: string | null, items: unknown[] = []) =>
    stateMessage({ sessionId, folder: "/project", items });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 350));

  it("keeps each conversation's own draft, caret and undo history", () => {
    const { byId, send } = loadRenderer();
    const input = byId.get("input")!;
    send(thread("a"));
    input.value = "draft for a";
    input.selectionStart = 2;
    input.selectionEnd = 5;
    send(thread("b"));
    assert.equal(input.value, "", "another conversation starts from its own empty box");
    input.value = "draft for b";
    send(thread("a"));
    assert.equal(input.value, "draft for a");
    assert.equal(input.selectionStart, 2);
    assert.equal(input.selectionEnd, 5);
    send(thread("b"));
    assert.equal(input.value, "draft for b");
  });

  it("keeps a new chat's draft through the id its first turn is given", () => {
    const { byId, send } = loadRenderer();
    const input = byId.get("input")!;
    send(thread(null));
    send({ k: "session", sessionId: "fresh" });
    input.value = "still typing";
    send(thread("fresh"));
    assert.equal(input.value, "still typing");
  });

  it("saves drafts with setState and restores them into a rebuilt webview", async () => {
    const first = loadRenderer();
    const input = first.byId.get("input")!;
    first.send(thread("a"));
    input.value = "half a thought";
    input.fire("input");
    first.send(thread("b"));
    input.value = "for b";
    input.fire("input");
    await settle();
    const saved = first.saved()!;
    assert.deepEqual(
      (JSON.parse(JSON.stringify(saved.drafts)) as [string, { text: string }][])
        .map(([key, draft]) => [key, draft.text])
        .sort(),
      [[JSON.stringify(["/project", "a"]), "half a thought"], [JSON.stringify(["/project", "b"]), "for b"]],
    );

    const rebuilt = loadRenderer({ state: saved });
    rebuilt.send(thread("b"));
    assert.equal(rebuilt.byId.get("input")!.value, "for b");
    rebuilt.send(thread("a"));
    assert.equal(rebuilt.byId.get("input")!.value, "half a thought");
  });

  it("forgets a sent draft rather than restoring it", async () => {
    const { byId, send, saved } = loadRenderer();
    const input = byId.get("input")!;
    send(thread("a"));
    input.value = "send me";
    input.fire("input");
    byId.get("send")!.fire("click");
    await settle();
    assert.deepEqual(JSON.parse(JSON.stringify(saved()!.drafts)), []);
  });

  it("keeps an unchanged message's node through a repaint and redraws a changed one", () => {
    const { byId, send } = loadRenderer();
    const transcript = byId.get("transcript")!;
    const said = { id: 1, kind: "user", text: "fix the build" };
    const reply = { id: 2, kind: "assistant", text: "Done: the **build** passes.", phase: "final_answer" };
    send(thread("a", [said, reply]));
    const bubble = find(transcript, "user")!;
    const answer = find(transcript, "final_answer")!;
    send(thread("a", [said, reply]));
    assert.equal(find(transcript, "user"), bubble, "the bubble is the same node");
    assert.equal(find(transcript, "final_answer"), answer, "and so is the reply");
    send(thread("a", [said, { ...reply, text: "Done: the tests pass too." }]));
    assert.notEqual(find(transcript, "final_answer"), answer, "an edited reply is drawn again");
    send(thread("b", [said, reply]));
    assert.notEqual(find(transcript, "user"), bubble, "another conversation draws its own nodes");
  });

  it("scrolls once for a complete history and ignores an obsolete queued paint", async () => {
    const { byId, send } = loadRenderer();
    const transcript = byId.get("transcript")!;
    send(thread("old", [{ id: 1, kind: "assistant", text: "old" }]));
    send({ k: "append", id: 1, field: "text", delta: " reply" });
    let scrolls = 0;
    transcript.addEventListener("scroll", () => { scrolls++; });
    const tools = Array.from({ length: 100 }, (_, i) => ({
      id: i + 2, kind: "tool", name: "read", args: { path: "file" }, output: "done", running: false,
    }));
    send(thread("new", [{ id: 1, kind: "user", text: "inspect" }, ...tools]));
    await nextTick();
    assert.equal(scrolls, 1);
    assert.equal(find(transcript, "ta-label")?.textContent, "Read 100");
  });

  it("keeps the reader's place through a repaint and returns each conversation to where it was read", () => {
    const { byId, send } = loadRenderer();
    const transcript = byId.get("transcript")!;
    const long = (id: number) => ({ id, kind: "assistant", text: "a line of the reply. ".repeat(60), phase: "final_answer" });
    transcript.clientHeight = 100;
    send(thread("a", [long(1), long(2)]));
    transcript.scrollTop = 40;
    send(thread("a", [long(1), long(2)]));
    assert.equal(transcript.scrollTop, 40, "a repaint of the same thread stays put");
    send(thread("b", [long(3)]));
    assert.equal(transcript.scrollTop, transcript.scrollHeight, "another thread opens at its latest message");
    send(thread("a", [long(1), long(2)]));
    assert.equal(transcript.scrollTop, 40, "and the first is back where it was left");
  });

});

describe("webview composer keys", () => {
  /// The editor that indents a list item with Tab is installed outside the
  /// renderer's closure, and the list helpers once lived inside it: every plain
  /// Tab in the composer threw instead of indenting.
  it("indents a list item with Tab, and leaves plain text to the next handler", () => {
    const { byId, send } = loadRenderer();
    send(stateMessage());
    const input = byId.get("input")!;
    input.value = "- one\n- two";
    input.setSelectionRange(input.value.length, input.value.length);
    let prevented = false;
    input.fire("keydown", { key: "Tab", shiftKey: false, preventDefault() { prevented = true; } });
    assert.equal(input.value, "- one\n  - two");
    assert.equal(prevented, true);

    input.value = "plain words";
    input.setSelectionRange(input.value.length, input.value.length);
    assert.doesNotThrow(() => input.fire("keydown", { key: "Tab", shiftKey: false, preventDefault() {} }));
    assert.equal(input.value, "plain words");
  });
});

// The chat webview renderer.
//
// It is deliberately dumb: the extension host owns the transcript and sends
// `state` / `push` / `append` / `patch` / `status` / `usage` / `context`
// messages (see src/core/protocol.ts), including the footer's own labels. Like
// the desktop app it decides nothing about the agent; even the `model:` and
// `thinking:` chips arrive as text, so the footer reads the same in both panes.
//
// The Markdown, syntax highlighting and diff renderers are adapted from the
// desktop app (crates/desktop/ui/app.js) so a reply reads the same in both
// front-ends.

// Tool previews can shrink and clamp/anchor scrollTop before a scroll event.
// Keep following when a shorter preview or taller viewport moves the end.
function updateTranscriptFollow(transcript) {
  const top = transcript.scrollTop;
  const previous = transcript.followScrollTop ?? top;
  const height = transcript.scrollHeight;
  const view = transcript.clientHeight;
  const shrank = height < (transcript.followScrollHeight ?? height)
    || view > (transcript.followClientHeight ?? view);
  if (view > 0 && height <= view) transcript.followLatest = true;
  else if (top < previous && !shrank) transcript.followLatest = false;
  else if (top > previous && height - view - top <= 2) transcript.followLatest = true;
  transcript.followScrollTop = top;
  transcript.followScrollHeight = height;
  transcript.followClientHeight = view;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Reference decoration is syntax only; sending still resolves against real files.
function referenceRanges(text) {
  const ranges = [];
  let cursor = 0;
  for (let start = text.indexOf("@"); start >= 0; start = text.indexOf("@", cursor)) {
    if ((start > 0 && !/\s/.test(text[start - 1])) || (ranges.length && start < ranges[ranges.length - 1][1])) {
      cursor = start + 1;
      continue;
    }
    const line = text.slice(start + 1).split("\n", 1)[0].slice(0, 4096);
    if (!line || /^\s/.test(line)) {
      cursor = start + 1;
      continue;
    }
    let length = 0;
    if (line[0] === '"' || line[0] === "'") {
      const close = line.indexOf(line[0], 1);
      length = close < 0 ? line.length : close + 1;
      const suffix = /^#\d+(?:-\d+)?/.exec(line.slice(length));
      if (suffix) length += suffix[0].length;
    } else {
      const words = [...line.matchAll(/\S+/g)].slice(0, 128);
      length = words[0]?.[0].replace(/[.,;!?)\]]+$/, "").length || 0;
      for (const word of words) {
        if (word.index > 0 && word[0].startsWith("@")) break;
        const candidate = word[0].replace(/[.,;!?)\]]+$/, "");
        if (/\.[a-zA-Z0-9]{1,12}(?:#\d+(?:-\d+)?)?$/.test(candidate)) {
          length = word.index + candidate.length;
          break;
        }
        if (word.index === 0 && word[0].endsWith("/")) break;
      }
    }
    if (length > 0) {
      const end = start + 1 + length;
      ranges.push([start, end]);
      cursor = end;
    } else {
      cursor = start + 1;
    }
  }
  return ranges;
}

// The caret a read of the rendered composer marks its position with, and the
// placeholder a typed newline in the editable tail is held behind so that
// trimming the wrappers a block adds cannot eat one the reader typed.
const CARET = "\uE000oxide-caret\uE001";
const TAIL_NEWLINE = "\uE002";
const QUOTE_TAIL = "\uE003";

// The Markdown a rendered editable surface stands for — the inverse of
// `renderMarkdown`, which is what the composer is: every keystroke paints the
// model, and the next one reads it back, so the two have to agree or the text
// under the caret changes by itself.
function markdownToText(node, point = null, root = node) {
  if (node.nodeType === 3) {
    const raw = node.nodeValue || "";
    // A typed newline waits behind a placeholder so the trim readMarkdown does
    // cannot eat one the reader wrote.
    const text = node.parentNode?.hasAttribute?.("data-editor-tail") ? raw.replace(/\n/g, TAIL_NEWLINE) : raw;
    return point?.node === node ? text.slice(0, point.offset) + CARET + text.slice(point.offset) : text;
  }
  if (node.hasAttribute?.("data-editor-quote-tail")) return QUOTE_TAIL;
  if (node.tagName === "INPUT" && node.hasAttribute("data-editor-task")) {
    const task = node.checked || node.hasAttribute("checked") ? "[x] " : "[ ] ";
    return point?.node === node ? CARET + task : task;
  }
  const children = Array.from(node.childNodes || []);
  const parts = children.map((child, i) =>
    (point?.node === node && point.offset === i ? CARET : "") + markdownToText(child, point, root),
  );
  let text = parts.reduce((all, part, index) => {
    // What the reader typed after the last block belongs under it, not after the
    // blank line that block wrote to separate itself from the next one.
    if (children[index]?.hasAttribute?.("data-editor-tail")) {
      const boundary = children[index].hasAttribute("data-editor-list-tail") ? TAIL_NEWLINE : "";
      return all.replace(/\n+$/, "") + boundary + part;
    }
    if ((node === root || node.tagName === "BLOCKQUOTE" || node.hasAttribute?.("data-editor-list-block"))
      && /\n$/.test(all) && /^\n/.test(part)) {
      return all.replace(/\n+$/, "") + "\n\n" + part.replace(/^\n+/, "");
    }
    return all + part;
  }, "");
  if (point?.node === node && point.offset === children.length) text += CARET;
  const tag = node.tagName;
  if (node.hasAttribute?.("data-editor-padding")) return "";
  if (tag === "BR") {
    const hardBreak = node.getAttribute?.("data-editor-hard-break");
    if (hardBreak != null) return `${hardBreak}\n`;
    const pad = node.getAttribute?.("data-editor-pad")
      ?? (node.parentNode?.hasAttribute?.("data-editor-pad") ? node.parentNode.getAttribute("data-editor-pad") : "");
    return `\n${pad}`;
  }
  if (tag === "STRONG" || tag === "B" || tag === "EM" || tag === "I") {
    // The delimiter the writer used, so `__bold__` is not rewritten to `**bold**`.
    if (node.hasAttribute?.("data-editor-silent")) return text;
    const triple = node.getAttribute?.("data-editor-triple");
    if (triple) return `${triple}${text}${triple}`;
    const bare = tag === "STRONG" || tag === "B";
    const marker = node.getAttribute("data-editor-marker");
    const delimiter = marker === "underscore" ? (bare ? "__" : "_") : marker || (bare ? "**" : "*");
    return `${delimiter}${text}${delimiter}`;
  }
  if (tag === "DEL" || tag === "S") return `~~${text}~~`;
  if (tag === "PRE") {
    const fence = node.getAttribute("data-editor-fence") || "```";
    const close = node.getAttribute("data-editor-close") || fence;
    const indent = node.getAttribute("data-editor-fence-indent") || "";
    const closeIndent = node.getAttribute("data-editor-close-indent") ?? indent;
    const info = node.getAttribute("data-editor-info") ?? node.getAttribute("data-lang") ?? "";
    const open = `${indent}${fence}${info}\n${text}`;
    return node.hasAttribute("data-editor-open") ? `\n\n${open}\n\n` : `\n\n${open}\n${closeIndent}${close}\n\n`;
  }
  if (tag === "CODE" && node.parentNode?.tagName !== "PRE") {
    const run = Math.max(1, ...(text.match(/`+/g) || []).map((ticks) => ticks.length + 1));
    return `${"`".repeat(run)}${text}${"`".repeat(run)}`;
  }
  if (tag === "A") {
    const url = node.getAttribute("href") || "";
    const title = node.getAttribute("title");
    if (node.hasAttribute("data-editor-angle")) return `<${text}>`;
    if (!node.hasAttribute("data-editor-autolink") && text.replace(CARET, "") !== url) {
      const destination = /\s/.test(url) ? `<${url}>` : url;
      return `[${text}](${destination}${title == null ? "" : ` "${title}"`})`;
    }
    return text;
  }
  if (node.hasAttribute?.("data-editor-escape")) return `\\${text}`;
  if (/^H[1-6]$/.test(tag)) {
    const underline = node.getAttribute("data-editor-marker");
    if (underline) return `\n\n${text}\n${underline}\n\n`;
    const indent = node.getAttribute("data-editor-heading-indent") || "";
    return `\n\n${indent}${"#".repeat(Number(tag[1]))} ${text}\n\n`;
  }
  if (tag === "BLOCKQUOTE") {
    const heldTail = text.includes(QUOTE_TAIL);
    const quote = text.replaceAll(QUOTE_TAIL, "").trim();
    const lines = quote === "" ? [""] : quote.split("\n");
    if (heldTail && quote !== "") lines.push("");
    const prefix = node.getAttribute("data-editor-prefix") || "> ";
    return `\n\n${lines.map((line) => `${prefix}${line}`).join("\n")}\n\n`;
  }
  if (tag === "LI") {
    const gap = node.getAttribute("data-editor-gap") || "";
    const prefix = node.getAttribute("data-editor-prefix") || "- ";
    const line = text.replace(/^☑ /, "[x] ").replace(/^☐ /, "[ ] ");
    return `${gap}${prefix}${line}${line.endsWith("\n") || line === "" ? "" : "\n"}`;
  }
  if (tag === "UL" || tag === "OL") {
    return node.parentNode?.tagName === "LI" ? `\n${text}` : `\n\n${text}\n`;
  }
  if (tag === "HR") return `\n\n${node.getAttribute("data-editor-marker") || "---"}\n\n`;
  if (tag === "TH" || tag === "TD") return text + " | ";
  if (tag === "TR") return `| ${text.replace(/ \| $/, "")} |\n`;
  if (tag === "THEAD") {
    const typed = node.parentNode?.getAttribute?.("data-editor-separator");
    const cells = Array.from(children[0]?.children || []);
    const align = (cell) => {
      const value = cell?.getAttribute?.("data-align");
      return value === "left" ? ":---" : value === "center" ? ":---:" : value === "right" ? "---:" : "---";
    };
    return `${text}${typed ? `${typed}\n` : `| ${cells.map(align).join(" | ")} |\n`}`;
  }
  if (tag === "TABLE") return `\n\n${text}\n\n`;
  if (tag === "P") return `\n\n${text}\n\n`;
  if (tag === "DIV" && node.hasAttribute?.("data-editor-list-block")) {
    const gap = node.getAttribute("data-editor-gap") || "";
    const pad = node.getAttribute("data-editor-pad") || "";
    const body = text.replace(/^\n+|\n+$/g, "");
    return `${gap}\n${body.split("\n").map((line) => (line ? `${pad}${line}` : "")).join("\n")}`;
  }
  if (tag === "DIV" && node !== root) return `\n${text || "\n"}`;
  return text;
}

// The Markdown a rendered surface stands for, with the caret marker where the
// point falls. A blank line a block writes around itself belongs to the
// renderer, not to the reader: what they typed waits in the tail behind its own
// placeholder, so trimming on either side of the marker is safe — a typed
// newline is not a `\n` yet, and one no block asked for never survives.
function readMarkdown(surface, point = null) {
  const marked = markdownToText(surface, point).replace(/\u00a0/g, " ");
  const caret = marked.indexOf(CARET);
  const body = caret < 0 ? marked : marked.slice(0, caret) + marked.slice(caret + CARET.length);
  const lead = /^\n+/.exec(body)?.[0].length || 0;
  const text = body.replace(/^\n+/, "").replace(/\n+$/, "");
  const at = caret < 0 ? -1 : Math.max(0, Math.min(text.length, caret - lead));
  const written = at < 0 ? text : text.slice(0, at) + CARET + text.slice(at);
  return written.replaceAll(TAIL_NEWLINE, "\n");
}

// One rendered, editable surface. The value/selection facade keeps completion,
// recall and sending on Markdown while the browser edits the rendered nodes.
// A list item's marker and content. These live outside the renderer's closure
// because the composer's editor, installed from out here, indents list items
// with Tab and takes a marker back with Backspace: inside the closure they
// were out of those handlers' reach, and every plain Tab in the composer threw.
const LIST_ITEM = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)(.*)$/;

function listItem(line) {
  const match = LIST_ITEM.exec(line);
  if (!match) return null;
  const prefix = match[1];
  const number = /(\d+)[.)][ \t]+$/.exec(prefix)?.[1];
  return {
    prefix,
    indent: /^[ \t]*/.exec(prefix)[0].length,
    number: number == null ? null : Number(number),
    content: match[2],
    task: /^\[([ xX])\][ \t]+(.*)$/.exec(match[2]),
  };
}

function installMarkdownInput(editor, render, handlesTab = () => true) {
  let source = "";
  let painted = "";
  let composing = false;
  let savedStart = 0;
  let savedEnd = 0;
  const history = [""];
  let historyIndex = 0;
  const marker = CARET;

  function read(point = null) {
    return readMarkdown(editor, point);
  }

  function selectionOffset(end) {
    const selection = window.getSelection?.();
    if (!selection?.rangeCount || !editor.contains(selection.anchorNode)) return end ? savedEnd : savedStart;
    const range = selection.getRangeAt(0);
    const node = end ? range.endContainer : range.startContainer;
    const offset = end ? range.endOffset : range.startOffset;
    if (node.nodeType === 3 && node.parentNode?.hasAttribute?.("data-editor-tail") && offset === node.nodeValue.length) {
      return source.length;
    }
    // At the end, retain the caller's exact Markdown (including its spacing).
    const marked = read({ node, offset });
    const at = marked.indexOf(marker);
    if (node === editor && offset === editor.childNodes.length) return source.length;
    return Math.max(0, at);
  }

  // Native copy and cut must carry the Markdown the reader typed, not the text
  // left after the renderer consumed its delimiters.
  function selectedMarkdown() {
    const selection = window.getSelection?.();
    if (!selection || selection.isCollapsed || !selection.rangeCount) return null;
    const range = selection.getRangeAt(0);
    if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return null;
    const start = selectionOffset(false);
    const end = selectionOffset(true);
    return { start, end, text: source.slice(start, end) };
  }

  function pointAt(offset) {
    if (offset >= source.length && editor.lastChild) {
      const tail = editor.querySelector?.("[data-editor-tail]");
      if (tail) return { node: tail.firstChild, offset: tail.firstChild.nodeValue.length };
      let container = editor.lastElementChild || editor;
      while (/^(UL|OL)$/.test(container.tagName) && container.lastElementChild) {
        container = container.lastElementChild;
      }
      if (container.lastChild?.nodeType === 3) {
        return { node: container.lastChild, offset: container.lastChild.nodeValue.length };
      }
      return { node: container, offset: container.childNodes.length };
    }
    const walker = document.createTreeWalker(editor, 5);
    let best = { node: editor, offset: 0 };
    let distance = Infinity;
    while (walker.nextNode()) {
      const node = walker.currentNode;
      const text = node.nodeType === 3;
      const count = text ? node.nodeValue.length : node.childNodes.length;
      const start = read({ node, offset: 0 }).indexOf(marker);
      const candidate = text ? Math.max(0, Math.min(count, offset - start)) : 0;
      for (const index of text ? [candidate] : Array.from({ length: count + 1 }, (_, i) => i)) {
        const at = read({ node, offset: index }).indexOf(marker);
        if (at < 0 || Math.abs(at - offset) >= distance) continue;
        best = { node, offset: index };
        distance = Math.abs(at - offset);
        if (distance === 0) return best;
      }
    }
    return best;
  }

  function select(start, end = start) {
    savedStart = start;
    savedEnd = end;
    if (!document.createRange) return;
    const a = pointAt(start);
    const b = pointAt(end);
    const range = document.createRange();
    range.setStart(a.node, a.offset);
    range.setEnd(b.node, b.offset);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }

  function paint(caret = null) {
    editor.style.height = "auto";
    // Markdown ignores trailing blank lines. Keep the editable suffix outside
    // its renderer, with a final caret stop outside any link or code span.
    const trailingWhitespace = source.match(/\s*$/)[0];
    const beforeTrailing = source.length - trailingWhitespace.length;
    const trailingLineStart = source.lastIndexOf("\n", beforeTrailing - 1) + 1;
    const trailingLine = source.slice(trailingLineStart, beforeTrailing);
    const trailing = trailingWhitespace.includes("\n")
      || (source && source.trim() === "")
      || /^[ \t]*>$/.test(trailingLine)
      ? trailingWhitespace
      : "";
    let split = source.length - trailing.length;
    const lineStart = source.lastIndexOf("\n", split - 1) + 1;
    const line = source.slice(lineStart, split);
    // A list or heading marker is a block only after its separator is typed.
    // That separator is whitespace, so it belongs to the rendered block rather
    // than the editable tail; otherwise "- " briefly paints as plain text.
    const markerOnly =
      /^[ \t]*(?:[-*+]|\d+[.)])(?:[ \t]+(?:\[[ xX]\])?[ \t]*)?$/.test(line) ||
      /^[ \t]*#{1,6}[ \t]*$/.test(line);
    if (markerOnly) split += /^[ \t]+/.exec(trailing)?.[0].length || 0;
    const body = source.slice(0, split);
    const whitespace = source.slice(split);
    editor.innerHTML = body ? render(body) : "";
    const afterList = ["UL", "OL"].includes(editor.lastChild?.tagName);
    const emptyList = afterList && !editor.lastChild.textContent;
    if ((whitespace || (source && !editor.textContent)) && !emptyList && document.createTextNode) {
      const tail = document.createElement("span");
      tail.setAttribute("data-editor-tail", "");
      tail.appendChild(document.createTextNode(afterList ? whitespace.slice(1) : whitespace));
      if (afterList) tail.setAttribute("data-editor-list-tail", "");
      const last = editor.lastChild;
      const container = last?.tagName === "P" ? last : editor;
      container.appendChild(tail);
      if (whitespace.includes("\n")) {
        const padding = document.createElement("br");
        padding.setAttribute("data-editor-padding", "");
        container.appendChild(padding);
      }
    }
    painted = editor.innerHTML;
    savedStart = savedEnd = caret ?? source.length;
    if (caret !== null) select(caret);
  }

  function remember() {
    if (history[historyIndex] === source) return;
    history.splice(historyIndex + 1);
    history.push(source);
    if (history.length > 100) history.shift();
    historyIndex = history.length - 1;
  }

  // One history step serves both page keydown and the native Edit menu's
  // `historyUndo`/`historyRedo` input events.
  function travelHistory(redo) {
    const next = Math.max(0, Math.min(history.length - 1, historyIndex + (redo ? 1 : -1)));
    if (next === historyIndex) return;
    historyIndex = next;
    source = history[historyIndex];
    paint(source.length);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function commit() {
    if (composing || editor.innerHTML === painted) return;
    const selection = window.getSelection?.();
    const point = selection?.rangeCount && editor.contains(selection.focusNode)
      ? { node: selection.focusNode, offset: selection.focusOffset } : null;
    const marked = read(point);
    const caret = marked.indexOf(marker);
    source = marked.replace(marker, "");
    remember();
    paint(caret < 0 ? null : caret);
  }

  Object.defineProperties(editor, {
    value: { configurable: true, get: () => source, set: (value) => {
      source = String(value);
      remember();
      paint();
    } },
    selectionStart: { configurable: true, get: () => selectionOffset(false), set: (value) => { savedStart = value; } },
    selectionEnd: { configurable: true, get: () => selectionOffset(true), set: (value) => { savedEnd = value; } },
  });
  editor.setSelectionRange = select;
  // A tab owns its undo stack as well as its text: restoring a draft must not
  // make Undo pull a message out of the tab the reader just left.
  editor.captureHistory = () => ({ entries: [...history], index: historyIndex });
  editor.restoreHistory = (saved) => {
    history.splice(0, history.length, ...(saved?.entries || [source]));
    historyIndex = saved?.index ?? 0;
  };
  function leaveInlineCode(direction) {
    const selection = window.getSelection?.();
    if (!selection?.rangeCount || !selection.isCollapsed || !editor.contains(selection.focusNode)) return false;
    const node = selection.focusNode;
    const code = (node.nodeType === 3 ? node.parentElement : node)?.closest?.("code");
    if (!code || code.parentElement?.tagName === "PRE") return false;
    const edge = document.createRange();
    edge.selectNodeContents(code);
    if (direction > 0) edge.setStart(node, selection.focusOffset);
    else edge.setEnd(node, selection.focusOffset);
    if (edge.toString() !== "") return false;
    // Place the caret outside the element, past the hidden Markdown delimiter.
    // A text offset at the same visible position still belongs to the code.
    if (direction > 0) edge.setStartAfter(code);
    else edge.setStartBefore(code);
    edge.collapse(true);
    selection.removeAllRanges();
    selection.addRange(edge);
    savedStart = savedEnd = selectionOffset(false);
    return true;
  }
  function lineBreakEdit(start, end) {
    if (start !== end) return { start, end, text: "\n" };
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = source.indexOf("\n", start);
    const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
    // A quote is a block in Markdown too. A soft break in one stays in the
    // quote, so the next line carries the same prefix into the renderer.
    const quote = /^([ \t]*>[ \t]?)/.exec(line);
    if (quote) return { start, end, text: `\n${quote[1]}` };
    if (source.slice(start).trim() !== "") return { start, end, text: "\n" };
    // A list item carries on into the next one, the way the native composer
    // does; an item with nothing in it is the way out. Leaving removes that
    // item's marker rather than leaving an orphan bullet behind the caret.
    const item = /^([ \t]*(?:[-*+]|(\d+)[.)])[ \t]+)(\[[ xX]\][ \t]+)?(.*)$/.exec(line);
    if (!item) return { start, end, text: "\n" };
    if (!item[4].trim()) return { start: lineStart, end, text: "" };
    const prefix = item[2] == null ? item[1] : item[1].replace(/\d+/, String(Number(item[2]) + 1));
    return { start, end, text: `\n${prefix}${item[3] ? "[ ] " : ""}` };
  }
  function insertLineBreak() {
    const start = selectionOffset(false);
    const end = selectionOffset(true);
    const edit = lineBreakEdit(start, end);
    source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
    remember();
    paint(edit.start + edit.text.length);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function indentList(direction) {
    const start = selectionOffset(false);
    const end = selectionOffset(true);
    if (start !== end) return false;
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = source.indexOf("\n", start);
    const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
    const item = listItem(line);
    if (!item) return false;
    if (direction > 0) {
      const previousEnd = lineStart - 1;
      const previousStart = source.lastIndexOf("\n", previousEnd - 1) + 1;
      const previous = previousEnd >= 0 ? listItem(source.slice(previousStart, previousEnd)) : null;
      if (!previous || previous.indent > item.indent) return true;
      source = source.slice(0, lineStart) + "  " + source.slice(lineStart);
      remember();
      paint(start + 2);
    } else {
      const indent = /^[ \t]*/.exec(line)[0];
      const remove = Math.min(2, indent.length);
      if (!remove) return true;
      source = source.slice(0, lineStart) + source.slice(lineStart + remove);
      remember();
      paint(Math.max(lineStart, start - remove));
    }
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }
  function adjustHeading(direction) {
    const start = selectionOffset(false);
    const end = selectionOffset(true);
    if (start !== end) return false;
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = source.indexOf("\n", start);
    const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
    const heading = /^([ \t]*)(#{1,6})[ \t]+/.exec(line);
    if (!heading) return false;
    const level = heading[2].length;
    const next = direction > 0 ? Math.min(6, level + 1) : level - 1;
    const prefix = heading[1] + "#".repeat(Math.max(0, next)) + (next > 0 ? " " : "");
    source = source.slice(0, lineStart) + prefix + source.slice(lineStart + heading[0].length);
    const delta = prefix.length - heading[0].length;
    remember();
    paint(Math.max(lineStart, start + delta));
    editor.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }
  function taskPrefix(start) {
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = source.indexOf("\n", start);
    const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
    const match = /^([ \t]*)\[([ xX]?)\]$/.exec(line);
    if (!match || (lineEnd >= 0 && start !== lineEnd)) return null;
    return { lineStart, indent: match[1], checked: match[2].toLowerCase() === "x" };
  }
  function emptyBlockAt(start) {
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const lineEnd = source.indexOf("\n", start);
    const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
    const atLineEnd = start === (lineEnd < 0 ? source.length : lineEnd);
    if (atLineEnd && /^[ \t]*(?:>[ \t]*|#{1,6}[ \t]*)$/.test(line)) {
      return { start: lineStart, end: lineEnd < 0 ? source.length : lineEnd + 1 };
    }
    const before = source.slice(0, start);
    const openEnd = before.endsWith("\n") ? before.length - 1 : before.length;
    const openStart = source.lastIndexOf("\n", openEnd - 1) + 1;
    const fence = /^\s*(`{3,}|~{3,})[ \t]*[\w+.#-]*\s*$/.exec(source.slice(openStart, openEnd));
    if (!fence || (start !== lineStart && start !== openEnd)) return null;
    const closeEnd = source.indexOf("\n", start);
    const next = source.slice(start, closeEnd < 0 ? source.length : closeEnd);
    const close = isFenceEnd(next, fence[1]) ? (closeEnd < 0 ? source.length : closeEnd + 1) : start;
    return { start: openStart, end: close };
  }
  editor.addEventListener("beforeinput", (event) => {
    if (composing || event.isComposing) return;
    // On macOS the native Undo/Redo menu roles can consume the chord before
    // keydown. Route the resulting input command through this tab's history.
    if (event.inputType === "historyUndo" || event.inputType === "historyRedo") {
      event.preventDefault();
      travelHistory(event.inputType === "historyRedo");
      return;
    }
    if (event.inputType.startsWith("delete")) {
      let start = selectionOffset(false);
      let end = selectionOffset(true);
      const target = event.getTargetRanges?.()[0];
      if (target && editor.contains(target.startContainer) && editor.contains(target.endContainer)) {
        const first = read({ node: target.startContainer, offset: target.startOffset }).indexOf(marker);
        const last = read({ node: target.endContainer, offset: target.endOffset }).indexOf(marker);
        if (first >= 0 && last >= first) { start = first; end = last; }
      }
      if (event.inputType === "deleteContentBackward" && start === end) {
        const empty = emptyBlockAt(start);
        if (empty) {
          event.preventDefault();
          source = source.slice(0, empty.start) + source.slice(empty.end);
          remember();
          paint(empty.start);
          editor.dispatchEvent(new Event("input", { bubbles: true }));
          return;
        }
        const lineStart = source.lastIndexOf("\n", start - 1) + 1;
        const lineEnd = source.indexOf("\n", start);
        const line = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
        const item = LIST_ITEM.exec(line);
        if (item && start === lineStart + item[1].length) {
          event.preventDefault();
          source = source.slice(0, lineStart) + source.slice(start);
          remember();
          paint(lineStart);
          editor.dispatchEvent(new Event("input", { bubbles: true }));
          return;
        }
      }
      if (start === end) {
        if (event.inputType.endsWith("Backward")) {
          const count = event.inputType === "deleteWordBackward"
            ? source.slice(0, start).match(/\S+\s*$/)?.[0].length || 1 : 1;
          start = Math.max(0, start - count);
        } else if (event.inputType.endsWith("Forward")) {
          const count = event.inputType === "deleteWordForward"
            ? source.slice(end).match(/^\s*\S+/)?.[0].length || 1 : 1;
          end = Math.min(source.length, end + count);
        }
      }
      let referenceDeleted = false;
      // Read rendered references so code spans and ordinary @ text stay editable.
      for (const reference of editor.querySelectorAll(".file-reference")) {
        const first = read({ node: reference, offset: 0 }).indexOf(marker);
        const last = read({ node: reference, offset: reference.childNodes.length }).indexOf(marker);
        if (first >= 0 && start < last && end > first) {
          start = Math.min(start, first);
          end = Math.max(end, last);
          referenceDeleted = true;
        }
      }
      if (!referenceDeleted) return;
      event.preventDefault();
      source = source.slice(0, start) + source.slice(end);
      remember();
      paint(start);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    if (!["insertText", "insertLineBreak", "insertParagraph"].includes(event.inputType)) return;
    if (event.inputType === "insertText" && event.data === " ") leaveInlineCode(1);
    if (event.inputType === "insertText" && event.data === " ") {
      const start = selectionOffset(false);
      const task = taskPrefix(start);
      if (task && start === selectionOffset(true)) {
        event.preventDefault();
        const prefix = `${task.indent}- [${task.checked ? "x" : " "}] `;
        const caret = task.lineStart + prefix.length;
        source = source.slice(0, task.lineStart) + prefix + source.slice(start);
        remember();
        paint(caret);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
        return;
      }
    }
    // Applying text to the Markdown model avoids inheriting a code/bold span
    // when the caret is immediately after its closing delimiter.
    event.preventDefault();
    if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph") {
      insertLineBreak();
      return;
    }
    const start = selectionOffset(false);
    const end = selectionOffset(true);
    const edit = { start, end, text: event.data || "" };
    source = source.slice(0, edit.start) + edit.text + source.slice(edit.end);
    remember();
    paint(edit.start + edit.text.length);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  editor.addEventListener("compositionstart", () => { composing = true; });
  editor.addEventListener("compositionend", () => { composing = false; commit(); editor.dispatchEvent(new Event("input", { bubbles: true })); });
  editor.addEventListener("input", commit);
  editor.addEventListener("keydown", (event) => {
    if (event.isComposing || composing) return;
    if (event.key === "Enter" && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      insertLineBreak();
      return;
    }
    if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey && handlesTab()) {
      const direction = event.shiftKey ? -1 : 1;
      if (indentList(direction) || adjustHeading(direction)) {
        event.preventDefault();
        return;
      }
    }
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
        ["ArrowLeft", "ArrowRight"].includes(event.key) && leaveInlineCode(event.key === "ArrowRight" ? 1 : -1)) {
      event.preventDefault();
      return;
    }
    if (!(event.metaKey || event.ctrlKey) || !["z", "y"].includes(event.key.toLowerCase())) return;
    event.preventDefault();
    travelHistory(event.key.toLowerCase() === "y" || event.shiftKey);
  });
  editor.addEventListener("click", (event) => {
    const box = event.target?.closest?.("input[data-editor-task]");
    if (!box || !editor.contains(box)) return;
    const marked = read({ node: box, offset: 0 }).indexOf(CARET);
    let at = -1;
    for (let distance = 0; marked >= 0 && distance <= 4 && at < 0; distance += 1) {
      at = [marked - distance, marked + distance].find(
        (index) => index >= 0 && /^\[[ xX]\]/.test(source.slice(index)),
      ) ?? -1;
    }
    if (at < 0 || source[at] !== "[") return;
    event.preventDefault();
    event.stopPropagation();
    const checked = source[at + 1].toLowerCase() !== "x";
    source = source.slice(0, at + 1) + (checked ? "x" : " ") + source.slice(at + 2);
    remember();
    paint();
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // Native Edit-menu clipboard events operate on the rendered DOM. Keep their
  // selection and deletion anchored to the Markdown model instead.
  editor.addEventListener("copy", (event) => {
    if (composing) return;
    const selected = selectedMarkdown();
    if (!selected?.text || !event.clipboardData?.setData) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", selected.text);
  });
  editor.addEventListener("cut", (event) => {
    if (composing) return;
    const selected = selectedMarkdown();
    if (!selected?.text || !event.clipboardData?.setData) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", selected.text);
    source = source.slice(0, selected.start) + source.slice(selected.end);
    remember();
    paint(selected.start);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
  editor.addEventListener("paste", (event) => {
    if (Array.from(event.clipboardData?.items || []).some((item) => item.kind === "file")) return;
    const text = event.clipboardData?.getData?.("text/plain");
    if (text === undefined) return;
    event.preventDefault();
    const start = selectionOffset(false);
    const end = selectionOffset(true);
    source = source.slice(0, start) + text + source.slice(end);
    remember();
    paint(start + text.length);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);

  // Inline, currentColor icons keep the composer independent of VS Code's icon
  // font while still following every light, dark and high-contrast theme.
  const CONTROL_ICONS = {
    model: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m8 1.8 5.5 3.1v6.2L8 14.2l-5.5-3.1V4.9L8 1.8Z"/><path d="m2.8 5 5.2 3 5.2-3M8 8v5.8"/></svg>',
    reasoning: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.7 9 5l3.3 1L9 7l-1 3.3L7 7 3.7 6 7 5l1-3.3ZM12.7 9.3l.6 1.8 1.7.6-1.7.6-.6 1.7-.6-1.7-1.8-.6 1.8-.6.6-1.8ZM3.5 10.2l.5 1.3 1.3.5-1.3.5-.5 1.3-.5-1.3-1.3-.5 1.3-.5.5-1.3Z"/></svg>',
    agent: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.2" r="2.5"/><path d="M3.2 13.8c.4-3 2-4.4 4.8-4.4s4.4 1.4 4.8 4.4"/></svg>',
    access: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.7c1.7 1.2 3.3 1.7 5 1.8v3.8c0 3.2-1.7 5.5-5 7-3.3-1.5-5-3.8-5-7V3.5c1.7-.1 3.3-.6 5-1.8Z"/><path d="m5.6 8 1.5 1.5 3.5-3.5"/></svg>',
  };

  const transcript = $("transcript");
  const empty = $("empty");
  const emptyLead = $("empty-lead");
  const suggestions = $("empty-suggestions");
  const input = $("input");
  installMarkdownInput(input, (text) => renderMarkdown(text, true), () => atBox.hidden);

  /// What the home state offers a reader with nothing to say yet, each filling
  /// the composer rather than sending: the desktop app's own four, in its own
  /// words, so a fresh panel reads the same in both front-ends.
  const SUGGESTIONS = [
    "Explain this codebase and its architecture.",
    "Find and fix the highest-priority bug in this repository.",
    "Add tests for the most important untested code path.",
    "Review the working tree changes and summarize the risks.",
  ];
  /// The catalog key each of those is drawn under, so the four are translated
  /// with the rest of the panel while the English above stays what a CLI with no
  /// answer paints.
  const SUGGESTION_KEYS = ["home.suggestion1", "home.suggestion2", "home.suggestion3", "home.suggestion4"];
  const sendButton = $("send");
  const stopButton = $("stop");
  const queueBox = $("queue");
  const statusLabel = $("status");
  const runTime = $("run-time");
  const runTimeText = $("run-time-text");
  const usageRow = $("usage");
  const usageText = $("usage-text");
  const gauge = $("gauge");
  const gaugeFill = $("gauge-fill");
  const metaBox = $("meta");
  const modelSettings = $("model-settings");
  const composerTools = $("composer-tools");
  const chipBox = $("chips");
  const atBox = $("at");
  const branchLabel = $("branch");
  const branchWrap = $("branch-wrap");
  const stripBox = $("strip");
  const worktreeButton = $("worktree");
  const worktreeName = $("worktree-name");
  const attachButton = $("attach");
  const composer = $("composer");
  const liveChangesPill = $("live-changes");
  const dropHint = $("dropzone");
  const titleLabel = $("title");

  /// The language the panel draws: the core's catalog, delivered with the
  /// state. The webview keeps no words of its own, so a label marked with a key
  /// is painted in the language the terminal is in, and one the catalog has no
  /// entry for keeps the English the shell was written in.
  let strings = {};
  const authored = new WeakMap();

  function t(key, fallback, vars) {
    let text = strings[key] || fallback || "";
    if (vars) {
      for (const [name, value] of Object.entries(vars)) text = text.split(`{${name}}`).join(value);
    }
    return text;
  }

  function remember(node, kind, value) {
    let entry = authored.get(node);
    if (!entry) {
      entry = {};
      authored.set(node, entry);
    }
    if (!(kind in entry)) entry[kind] = value;
    return entry[kind];
  }

  function applyLanguage(language) {
    strings = language?.strings || {};
    if (document.documentElement) document.documentElement.lang = language?.language || "en-GB";
    // A webview always has the DOM; a stub that paints no markup has neither, so
    // the catalog is still kept for the words this script writes itself.
    if (typeof document.querySelectorAll !== "function") return;
    for (const node of document.querySelectorAll("[data-i18n]")) {
      node.textContent = t(node.dataset.i18n, remember(node, "text", node.textContent));
    }
    for (const node of document.querySelectorAll("[data-i18n-code]")) {
      const text = t(node.dataset.i18nCode, remember(node, "code", node.textContent));
      // Catalog text is escaped before the only permitted markup: inline code.
      node.innerHTML = escapeHtml(text).replace(/`([^`]+)`/g, "<code>$1</code>");
    }
    for (const node of document.querySelectorAll("[data-i18n-alt]")) {
      node.alt = t(node.dataset.i18nAlt, remember(node, "alt", node.alt));
    }
    for (const node of document.querySelectorAll("[data-i18n-title]")) {
      node.title = t(node.dataset.i18nTitle, remember(node, "title", node.title));
    }
    for (const node of document.querySelectorAll("[data-i18n-aria]")) {
      node.setAttribute(
        "aria-label",
        t(node.dataset.i18nAria, remember(node, "aria", node.getAttribute("aria-label") || "")),
      );
    }
    for (const node of document.querySelectorAll("[data-i18n-placeholder]")) {
      const text = t(node.dataset.i18nPlaceholder,
        remember(node, "placeholder", node.getAttribute("placeholder") || node.dataset.placeholder || ""));
      if (node.hasAttribute("placeholder")) node.setAttribute("placeholder", text);
      else node.dataset.placeholder = text;
    }
  }
  const dialogBox = $("dialog");
  const dialogTitle = $("dialog-title");
  const dialogSub = $("dialog-sub");
  const dialogNote = $("dialog-note");
  const dialogList = $("dialog-list");
  const dialogCount = $("dialog-count");
  const dialogSearch = $("dialog-search");
  const dialogSearchInput = $("dialog-search-input");
  const dialogSearchClear = $("dialog-search-clear");
  const dialogRefresh = $("dialog-refresh");
  const dialogClose = $("dialog-close");
  const historyButton = $("resume-session");
  const imageView = $("image-view");
  const imageViewImage = $("image-view-img");
  const imageViewName = $("image-view-name");
  const imageViewClose = $("image-view-close");
  const runStrip = $("run-strip");
  const runStripText = $("run-strip-text");
  const runOpenButton = $("run-open");

  const entries = new Map();
  let chips = [];
  let attachments = [];
  /// Chip thumbnails by attachment id: the downscaled copy the view paints,
  /// and the `<img>` a pending downscale writes it into.
  const thumbnails = new Map();
  const thumbnailNodes = new Map();
  let busy = false;
  let followUpBehavior = "steer";
  let sendKey = "enter";
  let queued = 0;
  let queuedMessages = [];
  /// The turn's own thread when it is not the one on screen (`state.run`):
  /// `{ sessionId, title, running }`, or null while the panel's own transcript
  /// is the run's. It is what the strip paints and what stops the composer
  /// offering a Send whose answer would land in a conversation nobody is
  /// reading.
  let runThread = null;
  let currentSession = null;
  let currentFolder = null;
  /// Whether a `state` has been painted yet: the first one restores the draft
  /// the webview saved before it was rebuilt.
  let paintedOnce = false;
  /// The catalog the transcript's nodes were last labelled with.
  let paintedLanguage = null;
  /// The kinds a repaint keeps when their item is unchanged: their nodes are
  /// drawn from the item alone. The others hold state painted from elsewhere
  /// (a tool's place in its activity group, a change card's live totals).
  const REUSED_KINDS = new Set(["user", "assistant", "thinking"]);
  let clockSession = null;
  let clockFolder = null;
  let startedAt = 0;
  let finishedElapsed = 0;
  let elapsedTimer = 0;
  let dirty = new Set();
  let liveChanges = new Map();
  let liveChangesCard = null;
  let currentToolActivity = null;
  let frame = 0;
  let imageReturnFocus = null;

  // ---------- helpers ----------

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatDuration(ms) {
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const seconds = ms / 1000;
    if (seconds < 60) return `${seconds.toFixed(1)}s`;
    return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
  }

  function copyFromView(text, button, label) {
    vscode.postMessage({ k: "copyText", text: String(text ?? "") });
    button.innerHTML = TOOL_ICONS.check;
    button.classList.add("copied");
    button.title = t("ui.copied", "Copied");
    button.setAttribute("aria-label", button.title);
    clearTimeout(button.copyTimer);
    button.copyTimer = setTimeout(() => {
      button.innerHTML = TOOL_ICONS.copy;
      button.classList.remove("copied");
      button.title = label;
      button.setAttribute("aria-label", label);
    }, 1600);
  }

  transcript.followLatest = true;
  transcript.followScrollTop = transcript.scrollTop;

  function paintJumpLatest(reposition = false) {
    const button = $("jump-latest");
    const away = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight > 2;
    const changed = button.hidden !== !away;
    if (changed) button.hidden = !away;
    if (away && (changed || reposition)) button.style.top = `${Math.max(8, transcript.getBoundingClientRect().bottom - 48)}px`;
  }

  function scrollDown(force = false, reposition = false) {
    updateTranscriptFollow(transcript);
    if (force) transcript.followLatest = true;
    if (transcript.followLatest !== false) {
      transcript.scrollTop = transcript.scrollHeight;
      transcript.followScrollTop = transcript.scrollTop;
      transcript.followScrollHeight = transcript.scrollHeight;
      transcript.followClientHeight = transcript.clientHeight;
    }
    paintJumpLatest(reposition);
  }

  // ---------- inline markdown ----------

  function anchor(href, label, bare = false, angle = false, title = null) {
    const text = label == null ? escapeHtml(href) : label;
    const marker = bare ? ' data-editor-autolink=""' : angle ? ' data-editor-angle=""' : "";
    const held = title == null ? "" : ` title="${escapeHtml(title)}"`;
    return `<a href="${escapeHtml(href)}"${marker}${held} target="_blank" rel="noreferrer">${text}</a>`;
  }

  // A bare URL often ends a sentence, so trailing punctuation stays outside the
  // link and an unbalanced closing bracket is handed back to the text.
  function autolink(url, stash, bare = false) {
    let href = url.replace(/[.,;:!?]+$/, "");
    let trail = url.slice(href.length);
    while (href.endsWith(")") && href.split("(").length < href.split(")").length) {
      href = href.slice(0, -1);
      trail = ")" + trail;
    }
    return href ? stash(anchor(bare ? `https://${href}` : href, bare ? escapeHtml(href) : undefined, bare)) + trail : url;
  }

  // Link labels can contain balanced brackets, as issue keys in PR titles do.
  function inlineDestination(text, start) {
    let i = start + 1;
    while (/\s/.test(text[i] || "")) i += 1;
    let url = "";
    if (text[i] === "<") {
      const close = text.indexOf(">", i + 1);
      if (close < 0) return null;
      url = text.slice(i + 1, close);
      i = close + 1;
    } else {
      const begin = i;
      let depth = 0;
      while (i < text.length) {
        const ch = text[i];
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          if (depth === 0) break;
          depth -= 1;
        } else if (/\s/.test(ch) && depth === 0) break;
        i += 1;
      }
      url = text.slice(begin, i);
    }
    if (!url) return null;
    while (/\s/.test(text[i] || "")) i += 1;
    let title = null;
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i];
      const close = text.indexOf(quote, i + 1);
      if (close < 0) return null;
      title = text.slice(i + 1, close);
      i = close + 1;
      while (/\s/.test(text[i] || "")) i += 1;
    }
    if (text[i] !== ")") return null;
    return { url, title, length: i - start + 1 };
  }

  function inlineLinks(text, stash) {
    const starts = [];
    let output = "";
    let copied = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === "\\") {
        i += 1;
      } else if (text[i] === "[") {
        starts.push(i);
      } else if (text[i] === "]" && starts.length) {
        const start = starts.pop();
        // A link may be written `<destination>` and may carry a title, which is
        // kept on the anchor so a read gives the line back as it was written.
        const destination = text[i + 1] === "(" ? inlineDestination(text, i + 1) : null;
        if (!destination) continue;
        const { title, url } = destination;
        // A destination holding a stashed escape is not a URL any more, so the
        // line stays literal rather than building a link out of a placeholder.
        if (url.includes("\u0000")) continue;
        output += text.slice(copied, start) + stash(anchor(
          url, escapeHtml(text.slice(start + 1, i)), false, false, title,
        ));
        i += destination.length;
        copied = i + 1;
        starts.length = 0;
      }
    }
    return output + text.slice(copied);
  }

  // The named and numeric references a writer may hold: the character they stand
  // for is what the reader sees, so an entity in a prompt is not shown as `&amp;`.
  const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

  function decodeEntities(text) {
    return String(text).replace(/&(#[xX]?[0-9a-fA-F]+|[a-zA-Z]+);/g, (all, name) => {
      if (!name.startsWith("#")) return ENTITIES[name.toLowerCase()] ?? all;
      const code = /^#[xX]/.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (!Number.isFinite(code) || code < 32 || code > 0x10ffff) return all;
      return String.fromCodePoint(code);
    });
  }

  const INLINE_SPECIAL = /[\\`*_\[\]~<\n]/;
  const INLINE_URL = /https?:\/\//;
  const INLINE_DOMAIN = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?(?:[/?#]\S*)?/i;

  function inline(text, references = false, hardBreaks = false) {
    const original = String(text);
    if (!INLINE_SPECIAL.test(original) &&
        !INLINE_URL.test(original) &&
        (!references || (!original.includes("@") && !INLINE_DOMAIN.test(original)))) {
      return escapeHtml(decodeEntities(original));
    }
    const stashed = [];
    const stash = (html) => {
      stashed.push(html);
      return `\u0000${stashed.length - 1}\u0000`;
    };
    // Links and code spans are stashed on the raw text (before escaping), so a
    // URL is never folded into an HTML entity (`&lt;`, `&gt;`, `&amp;`) and an
    // entity is never read as part of the URL. Whatever is left is escaped once,
    // after the placeholders are in place.
    let s = original;
    s = s.replace(/(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g, (_, _ticks, code) => stash(`<code>${escapeHtml(code.replace(/\n/g, " "))}</code>`));
    // A backslash makes the next character literal, so an escaped delimiter never
    // opens a span — `\*stars\*` reads as the stars a writer meant, and the
    // editable surface keeps the backslash it takes to say so again.
    s = s.replace(/\\([\\`*_{}\[\]()#+\-.!~>|])/g, (_, char) =>
      stash(references ? `<span data-editor-escape="">${escapeHtml(char)}</span>` : escapeHtml(char)));
    if (references) {
      for (const [start, end] of referenceRanges(s).reverse()) {
        const reference = s.slice(start, end);
        if (reference.includes("\u0000")) continue;
        s = s.slice(0, start) + stash(`<span class="file-reference">${escapeHtml(reference)}</span>`) + s.slice(end);
      }
    }
    s = inlineLinks(s, stash);
    s = s.replace(/<(https?:\/\/[^\s<>]+)>/g, (_, url) => stash(anchor(url, null, false, true)));
    s = s.replace(/\bhttps?:\/\/[^\s<>"'`\u0000]+/g, (url, offset, input) => {
      const delimiter = /(\*\*|\*|~~)$/.exec(input.slice(0, offset))?.[1];
      const punctuation = /[.,;:!?]+$/.exec(url)?.[0] || "";
      const body = punctuation ? url.slice(0, -punctuation.length) : url;
      if (delimiter && body.endsWith(delimiter)) {
        return autolink(body.slice(0, -delimiter.length), stash) + delimiter + punctuation;
      }
      return autolink(url, stash);
    });
    if (references) {
      s = s.replace(/(^|[\s(])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:com|org|net|io|dev|app|co|edu|gov|ai|me|info|uk|cn|de|fr|jp)(?::\d{1,5})?(?:[/?#][^\s<>"'`\u0000]*)?)(?=$|[\s),.;:!?])/gi,
        (_, prefix, url) => prefix + autolink(url, stash, true));
    }
    if (hardBreaks) {
      s = s.replace(/ {2,}\n|\\\n/g, (breakMark) =>
        stash(references ? `<br data-editor-hard-break="${escapeHtml(breakMark.slice(0, -1))}">` : "<br>"),
      ).replace(/\n/g, " ");
    }
    s = escapeHtml(decodeEntities(s));
    // Emphasis needs a non-space on both sides of its delimiters, so `2 * 3 * 4`
    // stays arithmetic and `** spaced **` stays literal; `_` additionally may not
    // open or close inside a word, which keeps `snake_case_name` a name. Each pass
    // runs twice so a span wrapped in the other delimiter bolds its contents too.
    const triple = () => s
      .replace(/\*\*\*(\S(?:[^*]*?\S)?)\*\*\*/g, (_, body) =>
        stash(references
          ? `<em data-editor-triple="***"><strong data-editor-silent="">${body}</strong></em>`
          : `<em><strong>${body}</strong></em>`))
      .replace(/(^|[^\w_])___(\S(?:[^_]*?\S)?)___(?![\w_])/g, (_, before, body) =>
        `${before}${stash(references
          ? `<em data-editor-triple="___"><strong data-editor-silent="">${body}</strong></em>`
          : `<em><strong>${body}</strong></em>`)}`);
    const del = () => s.replace(/~~(\S(?:[^~]*?\S)?)~~/g, "<del>$1</del>");
    const strong = () => s.replace(/\*\*(\S(?:[^*]*?\S)?)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^\w_])__(\S(?:[^_]*?\S)?)__/g, (_, before, body) =>
        `${before}<strong${references ? ' data-editor-marker="underscore"' : ""}>${body}</strong>`);
    const em = () => s.replace(/(^|[^*\w])\*(\S(?:[^*\n]*?\S)?)\*(?![*\w])/g, "$1<em>$2</em>")
      .replace(/(^|[^\w_])_(\S(?:[^_\n]*?\S)?)_(?![\w_])/g, (_, before, body) =>
        `${before}<em${references ? ' data-editor-marker="underscore"' : ""}>${body}</em>`);
    s = del();
    s = triple();
    s = strong();
    s = em();
    s = strong();
    s = em();
    // A stashed span can hold another one — a code span inside a link's label —
    // so placeholders are restored until none is left.
    while (/\u0000\d+\u0000/.test(s)) s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => stashed[Number(i)]);
    return s;
  }

  const BLOCK_START = /^\s*(```|~~~|#{1,6}\s|[-*+]\s|\d+[.)]\s|>)/;

  // A line of nothing but `-`, `*` or `_` runs is a rule, which ends the block
  // beside it rather than continuing it.
  const RULE = /^\s*((?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;

  function ruleIsBlock(lines, index, softBreaks) {
    if (!RULE.test(lines[index] || "")) return false;
    if (!softBreaks) return true;
    return index === 0 || lines[index - 1].trim() === "" || Boolean(listItem(lines[index - 1]));
  }


  // ---------- syntax highlighting ----------

  const LANGS = {
    rust: {
      keywords:
        "as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while Box Option Result String Vec Some None Ok Err".split(
          " ",
        ),
      line: ["//"],
      block: ["/*", "*/"],
    },
    js: {
      keywords:
        "await async break case catch class const continue default delete do else export extends false finally for from function if import in instanceof let new null of return super switch this throw true try typeof undefined var void while yield".split(
          " ",
        ),
      line: ["//"],
      block: ["/*", "*/"],
    },
    python: {
      keywords:
        "and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return True try while with yield".split(
          " ",
        ),
      line: ["#"],
      block: null,
    },
    go: {
      keywords:
        "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false".split(
          " ",
        ),
      line: ["//"],
      block: ["/*", "*/"],
    },
    bash: {
      keywords:
        "if then else elif fi for while do done case esac function in return local export echo cd set source".split(
          " ",
        ),
      line: ["#"],
      block: null,
    },
    json: { keywords: [], line: ["//"], block: null },
  };

  function langOf(lang) {
    const value = String(lang || "").toLowerCase();
    const groups = [
      [["rs", "rust"], "rust"],
      [["js", "jsx", "ts", "tsx", "javascript", "typescript", "mjs", "cjs"], "js"],
      [["py", "python"], "python"],
      [["go", "golang"], "go"],
      [["sh", "bash", "shell", "zsh", "console"], "bash"],
      [["json", "jsonc"], "json"],
    ];
    for (const [names, key] of groups) {
      if (names.includes(value)) return key;
    }
    return null;
  }

  const IDENT_START = /[A-Za-z_$]/;
  const IDENT = /[A-Za-z0-9_$]/;
  const DIGIT = /[0-9]/;

  function tok(cls, text) {
    return `<span class="tok-${cls}">${escapeHtml(text)}</span>`;
  }

  function highlight(code, lang) {
    const spec = LANGS[langOf(lang)];
    if (!spec) return escapeHtml(code);
    const keywords = new Set(spec.keywords);
    const n = code.length;
    let out = "";
    let i = 0;
    while (i < n) {
      const c = code[i];
      if (spec.block && code.startsWith(spec.block[0], i)) {
        const end = code.indexOf(spec.block[1], i + spec.block[0].length);
        const stop = end === -1 ? n : end + spec.block[1].length;
        out += tok("comment", code.slice(i, stop));
        i = stop;
        continue;
      }
      const mark = spec.line.find((prefix) => code.startsWith(prefix, i));
      if (mark) {
        let end = code.indexOf("\n", i);
        if (end === -1) end = n;
        out += tok("comment", code.slice(i, end));
        i = end;
        continue;
      }
      if (c === '"' || c === "'" || c === "`") {
        let j = i + 1;
        while (j < n) {
          if (code[j] === "\\") {
            j += 2;
            continue;
          }
          if (code[j] === c) {
            j += 1;
            break;
          }
          if (c !== "`" && code[j] === "\n") break;
          j += 1;
        }
        const stop = Math.min(j, n);
        out += tok("string", code.slice(i, stop));
        i = stop;
        continue;
      }
      if (DIGIT.test(c) && (i === 0 || !IDENT.test(code[i - 1]))) {
        let j = i;
        while (j < n && /[0-9a-fA-FxX._]/.test(code[j])) j += 1;
        out += tok("number", code.slice(i, j));
        i = j;
        continue;
      }
      if (IDENT_START.test(c)) {
        let j = i;
        while (j < n && IDENT.test(code[j])) j += 1;
        const word = code.slice(i, j);
        out += keywords.has(word) ? tok("keyword", word) : escapeHtml(word);
        i = j;
        continue;
      }
      out += escapeHtml(c);
      i += 1;
    }
    return out;
  }

  // ---------- block markdown ----------

  function splitRow(line) {
    let row = line.trim();
    if (row.startsWith("|")) row = row.slice(1);
    let slashes = 0;
    while (row[row.length - 2 - slashes] === "\\") slashes += 1;
    if (row.endsWith("|") && slashes % 2 === 0) row = row.slice(0, -1);
    const cells = [];
    let cell = "";
    let ticks = 0;
    for (let index = 0; index < row.length; index += 1) {
      const char = row[index];
      if (char === "\\") {
        cell += char;
        if (index + 1 < row.length) cell += row[++index];
        continue;
      }
      if (char === "`") {
        let run = 1;
        while (row[index + run] === "`") run += 1;
        if (!ticks) ticks = run;
        else if (ticks === run) ticks = 0;
        cell += "`".repeat(run);
        index += run - 1;
        continue;
      }
      if (char === "|" && !ticks) {
        cells.push(cell.trim());
        cell = "";
        continue;
      }
      cell += char;
    }
    cells.push(cell.trim());
    return cells;
  }

  function isTableSeparator(line) {
    return /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(line) && line.includes("-");
  }

  // The alignment a separator row asks for, so the rendered cells line up the way
  // the source says and a read of the table can write the row back as it was.
  function tableAligns(separator) {
    return splitRow(separator).map((cell) => {
      const left = cell.startsWith(":");
      const right = cell.endsWith(":");
      return left && right ? "center" : left ? "left" : right ? "right" : "";
    });
  }

  function tableHtml(header, rows, references = false, aligns = [], separator = "") {
    const cell = (tag, text, index) => {
      const align = aligns[index] ? ` data-align="${aligns[index]}"` : "";
      return `<${tag}${align}>${inline(text, references)}</${tag}>`;
    };
    const head = header.map((text, index) => cell("th", text, index)).join("");
    const body = rows
      .map((row) => `<tr>${row.map((text, index) => cell("td", text, index)).join("")}</tr>`)
      .join("");
    // The separator row is drawn, not restated: it is the one line of a table that
    // says how its columns line up, and a read of the table has to give back the
    // row the reader typed rather than one inferred from the headers.
    const row = separator && references ? ` data-editor-separator="${escapeHtml(separator.trim())}"` : "";
    return `<table${row}><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
  }

  /// A closing fence is a run of the same character at least as long as the one
  /// that opened the block.
  function isFenceEnd(line, run) {
    const trimmed = line.trim();
    return trimmed.length >= run.length && trimmed === run[0].repeat(trimmed.length);
  }

  /// A line that opens a table: the row under it is the separator, so the two are
  /// one block rather than a paragraph — which is what keeps a table being typed
  /// row by row from being split by the blank line between two paragraphs.
  function startsTable(lines, index) {
    return Boolean(lines[index]?.includes("|") && index + 1 < lines.length && isTableSeparator(lines[index + 1]));
  }

  // A list item's prefix — the indentation, the bullet or number, and the space
  // after it — is what a rendered list has to give back, so it is carried on the
  // item itself: a composer that normalized `*` to `-`, or renumbered `3.` to
  // `1.`, would be editing the text under the reader's caret.
  // A list item's prefix — the indentation, the bullet or number, and the space
  // after it — is what a rendered list has to give back, so it is carried on the
  // item itself (`listItem`, above the closure): a composer that normalized `*`
  // to `-`, or renumbered `3.` to `1.`, would be editing the text under the
  // reader's caret.

  function stripIndent(line, width) {
    let consumed = 0;
    let index = 0;
    while (index < line.length && consumed < width && /[ \t]/.test(line[index])) {
      consumed += 1;
      index += 1;
    }
    return line.slice(index);
  }

  // One list run, item by item: an item indented past the one before it nests
  // inside it, so a nested list keeps its levels instead of being flattened into
  // its parent's, and a line under an item that is not a block of its own
  // continues the item rather than starting a paragraph beside it.
  function renderList(lines, start, softBreaks) {
    const out = [];
    const open = [];
    let i = start;
    let gap = "";
    while (i < lines.length) {
      if (lines[i].trim() === "") {
        let next = i;
        while (next < lines.length && lines[next].trim() === "") next += 1;
        const following = listItem(lines[next] || "");
        if (!open.length || !following || following.indent < open[0].indent) break;
        gap = "\n".repeat(next - i);
        i = next;
      }
      const item = listItem(lines[i]);
      if (!item) break;
      const tag = item.number == null ? "ul" : "ol";
      while (open.length && item.indent < open[open.length - 1].indent) out.push(`</li></${open.pop().tag}>`);
      if (open.length && open[open.length - 1].indent === item.indent && open[open.length - 1].tag !== tag) {
        out.push(`</li></${open.pop().tag}>`);
      }
      let level = open[open.length - 1];
      let opened = false;
      if (level && level.indent === item.indent) {
        out.push("</li>");
      } else {
        const begin = tag === "ol" && item.number !== 1 ? ` start="${item.number}"` : "";
        out.push(`<${tag}${begin}${item.task && tag === "ul" ? ' class="tasks"' : ""}>`);
        level = { tag, indent: item.indent, expected: item.number == null ? null : item.number + 1 };
        open.push(level);
        opened = true;
      }
      let attributes = "";
      if (tag === "ol") {
        // `start` numbers the first item; a number that does not continue the run
        // after it is written on the item itself.
        if (!opened && item.number !== level.expected) attributes += ` value="${item.number}"`;
        level.expected = item.number + 1;
      }
      if (item.task) attributes += ' class="task"';
      const listGap = softBreaks && gap ? ` data-editor-gap="${escapeHtml(gap)}"` : "";
      gap = "";
      const pieces = [];
      let run = [{ text: item.task ? item.task[2] : item.content, pad: "" }];
      const flushRun = () => {
        if (!run.length) return;
        const text = softBreaks
          ? run.map(({ text: line, pad }, index) =>
              `${index ? `<br data-editor-pad="${escapeHtml(pad)}">` : ""}${inline(line, true)}`,
            ).join("")
          : inline(run.map(({ text: line }) => line).join("\n"), false, true);
        pieces.push(text);
        run = [];
      };
      const contentIndent = item.prefix.length;
      let pendingGap = "";
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next.trim() === "") {
          let following = i + 1;
          while (following < lines.length && lines[following].trim() === "") following += 1;
          const child = lines[following] || "";
          const indent = /^[ \t]*/.exec(child)[0].length;
          if (listItem(child) || indent < contentIndent) break;
          pendingGap = "\n".repeat(following - i - 1);
          i = following - 1;
          continue;
        }
        if (listItem(next)) break;
        const indentText = /^[ \t]*/.exec(next)[0];
        if (indentText.length < contentIndent) break;
        const body = next.slice(indentText.length);
        const rest = [body];
        for (let lookahead = i + 2; lookahead < lines.length && rest.length < 2; lookahead += 1) {
          if (lines[lookahead].trim() === "") break;
          const lookIndent = /^[ \t]*/.exec(lines[lookahead])[0].length;
          if (lookIndent < contentIndent) break;
          rest.push(stripIndent(lines[lookahead], contentIndent));
        }
        if (pendingGap || BLOCK_START.test(body) || RULE.test(body) || startsTable(rest, 0)) {
          flushRun();
          const block = [];
          const pad = next.slice(0, contentIndent);
          while (i + 1 < lines.length) {
            const line = lines[i + 1];
            if (line.trim() === "") {
              let following = i + 1;
              while (following < lines.length && lines[following].trim() === "") following += 1;
              const child = lines[following] || "";
              const indent = /^[ \t]*/.exec(child)[0].length;
              if (listItem(child) || indent < contentIndent) break;
            }
            const child = listItem(line);
            if (child && child.indent > item.indent) break;
            if (line.trim() !== "" && /^[ \t]*/.exec(line)[0].length < contentIndent) break;
            block.push(stripIndent(line, contentIndent));
            i += 1;
          }
          pieces.push(
            softBreaks
              ? `<div data-editor-list-block=""${pendingGap ? ` data-editor-gap="${escapeHtml(pendingGap)}"` : ""} data-editor-pad="${escapeHtml(pad)}">${renderMarkdown(block.join("\n"), softBreaks)}</div>`
              : `<div>${renderMarkdown(block.join("\n"), softBreaks)}</div>`,
          );
          pendingGap = "";
          continue;
        }
        run.push({ text: body, pad: indentText });
        i += 1;
      }
      flushRun();
      const checked = item.task ? item.task[1].toLowerCase() === "x" : false;
      const mark = item.task
        ? softBreaks
          ? `<input type="checkbox" data-editor-task=""${checked ? " checked" : ""} contenteditable="false" tabindex="-1">`
          : `${checked ? "☑" : "☐"} `
        : "";
      const text = pieces.join("");
      const prefix = softBreaks ? ` data-editor-prefix="${escapeHtml(item.prefix)}"` : "";
      out.push(`<li${attributes}${listGap}${prefix}>${mark}${text}`);
      i += 1;
    }
    while (open.length) out.push(`</li></${open.pop().tag}>`);
    return { html: out.join(""), next: i };
  }

  function paintMarkdown(body, text) {
    const html = renderMarkdown(text);
    if (globalThis.OxideDiagrams) globalThis.OxideDiagrams.paint(body, html);
    else body.innerHTML = html;
  }

  /// Renders Markdown for the transcript. Unclosed delimiters stay literal, so
  /// a reply renders cleanly while it is still streaming.
  function renderMarkdown(text, softBreaks = false) {
    const lines = String(text).split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      const fence = line.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
      if (fence && !(fence[2][0] === "`" && fence[3].includes("`"))) {
        const indent = fence[1];
        const run = fence[2];
        const info = fence[3];
        const code = [];
        i += 1;
        while (i < lines.length && !isFenceEnd(lines[i], run)) {
          code.push(lines[i]);
          i += 1;
        }
        // A fence still being typed has no closing run yet, and reading one back
        // as closed would put a fence the reader never wrote under the caret.
        const closed = i < lines.length;
        const closing = closed ? lines[i] : null;
        const closingRun = closing?.trim() || "";
        const closingIndent = closing ? /^[ \t]*/.exec(closing)[0] : "";
        const language = info.trim().split(/\s+/, 1)[0];
        const complete = closed && language.toLowerCase() === "mermaid" && !softBreaks;
        i += 1;
        const lang = language ? ` data-lang="${escapeHtml(language.toLowerCase())}"` : "";
        const open = closed || !softBreaks ? "" : ' data-editor-open=""';
        const marker = run === "```" || !softBreaks ? "" : ` data-editor-fence="${escapeHtml(run)}"`;
        const editorInfo = softBreaks ? ` data-editor-info="${escapeHtml(info)}"` : "";
        const editorIndent = softBreaks && indent ? ` data-editor-fence-indent="${escapeHtml(indent)}"` : "";
        const editorClose = softBreaks && closed && closingRun !== run ? ` data-editor-close="${escapeHtml(closingRun)}"` : "";
        const editorCloseIndent = softBreaks && closed && closingIndent !== indent
          ? ` data-editor-close-indent="${escapeHtml(closingIndent)}"`
          : "";
        out.push(`<pre${lang}${complete ? ' data-complete="true"' : ""}${marker}${editorInfo}${editorIndent}${editorClose}${editorCloseIndent}${open}><code>${highlight(code.join("\n"), language)}</code></pre>`);
        continue;
      }

      const rule = line.match(RULE);
      if (rule && ruleIsBlock(lines, i, softBreaks)) {
        const marker = rule[1].trim();
        out.push(marker === "---" || !softBreaks ? "<hr />" : `<hr data-editor-marker="${escapeHtml(marker)}" />`);
        i += 1;
        continue;
      }

      const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.*)$/);
      if (heading) {
        const level = heading[1].length;
        const indent = softBreaks ? /^ {0,3}/.exec(line)[0] : "";
        const attribute = indent ? ` data-editor-heading-indent="${indent}"` : "";
        out.push(`<h${level}${attribute}>${inline(heading[2], softBreaks)}</h${level}>`);
        i += 1;
        continue;
      }

      if (/^\s*>\s?/.test(line)) {
        const quote = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ""));
          i += 1;
        }
        const openTail = softBreaks && quote.length > 0 && quote[quote.length - 1].trim() === "";
        const prefix = softBreaks ? /^\s*>\s?/.exec(line)?.[0] || "> " : "";
        out.push(
          `<blockquote${prefix ? ` data-editor-prefix="${escapeHtml(prefix)}"` : ""}>${renderMarkdown(quote.join("\n"), softBreaks)}` +
            `${openTail ? '<p data-editor-padding=""><br></p><span data-editor-quote-tail=""></span>' : ""}</blockquote>`,
        );
        continue;
      }

      if (listItem(line)) {
        const list = renderList(lines, i, softBreaks);
        out.push(list.html);
        i = list.next;
        continue;
      }

      // An underlined line is the other way a heading is written; the line that
      // underlines it is carried on the heading so a read gives it back. It comes
      // after the list and quote branches, so their own `-` markers win.
      const underline = !softBreaks && line.trim() && /^ {0,3}(=+|-+)[ \t]*$/.exec(lines[i + 1] || "");
      if (underline) {
        const level = underline[1][0] === "=" ? 1 : 2;
        const marker = softBreaks ? ` data-editor-marker="${escapeHtml(underline[1])}"` : "";
        out.push(`<h${level}${marker}>${inline(line, softBreaks)}</h${level}>`);
        i += 2;
        continue;
      }

      if (startsTable(lines, i)) {
        const header = splitRow(line);
        const separator = lines[i + 1];
        const aligns = tableAligns(separator);
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        out.push(tableHtml(header, rows, softBreaks, aligns, separator));
        continue;
      }

      if (line.trim() === "") {
        i += 1;
        continue;
      }

      const para = [line];
      i += 1;
      while (i < lines.length && lines[i].trim() !== "" && !BLOCK_START.test(lines[i]) && !ruleIsBlock(lines, i, softBreaks) && !startsTable(lines, i)) {
        para.push(lines[i]);
        i += 1;
      }
      out.push(`<p>${softBreaks ? para.map((line) => inline(line, true)).join("<br>") : inline(para.join("\n"), false, true)}</p>`);
    }
    return out.join("");
  }

  // ---------- tool cards ----------

  // Leading shell noise (`export PATH=…;`, `cd …;`) and label/utility statements
  // that would fill the card header without saying what the call does.
  const CMD_NOISE = /^(?:export\b|cd\b|date\b|pwd\b|true\b|:|echo\b|printf\b|set\b)/;
  const TOOL_ICONS = {
    terminal: '<svg viewBox="0 0 24 24"><rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15H17"/></svg>',
    file: '<svg viewBox="0 0 24 24"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/></svg>',
    edit: '<svg viewBox="0 0 24 24"><path d="M16.5 3.75 20.25 7.5M7.5 16.5 4.5 17.25 5.25 14.25 18 1.5 21.75 5.25ZM10.5 4.5H3v16.5h16.5V13.5"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.4 15.4 4.6 4.6"/></svg>',
    folder: '<svg viewBox="0 0 24 24"><path d="M3 6h7l2 3h9v11H3ZM3 9h18"/></svg>',
    globe: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c5 5 5 13 0 18-5-5-5-13 0-18Z"/></svg>',
    pull: '<svg viewBox="0 0 24 24"><circle cx="6" cy="5" r="2.4"/><circle cx="6" cy="19" r="2.4"/><circle cx="18" cy="19" r="2.4"/><path d="M6 7.4v9.2M18 16.6v-8a2 2 0 0 0-2-2H8"/></svg>',
    plug: '<svg viewBox="0 0 24 24"><path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/></svg>',
    tool: '<svg viewBox="0 0 24 24"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="11" height="11" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="m5.5 12.5 4.2 4.2 8.8-9"/></svg>',
  };

  function isMcpTool(name) {
    return name.includes("__") ||
      ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"].includes(name);
  }

  function toolDisplayName(name) {
    if (isMcpTool(name)) {
      const words = name.split("__").at(-1).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim();
      return words.charAt(0).toUpperCase() + words.slice(1) || "MCP";
    }
    return {
      tool: "Tool result",
      "": "Tool result",
      bash: "Command",
      read: "Read",
      write: "Write",
      edit: "Edit",
      find: "Find",
      grep: "Search",
      tool_search: "Search tools",
      ls: "List",
      web_search: "Web search",
      web_fetch: "Web fetch",
      webfetch: "Web fetch",
    }[name] || name;
  }

  function toolIcon(name) {
    if (isMcpTool(name)) return TOOL_ICONS.plug;
    if (name === "read") return TOOL_ICONS.file;
    if (name === "write" || name === "edit") return TOOL_ICONS.edit;
    if (name === "find" || name === "grep" || name === "tool_search") return TOOL_ICONS.search;
    if (name === "ls") return TOOL_ICONS.folder;
    if (name === "web_search" || name === "web_fetch" || name === "webfetch") return TOOL_ICONS.globe;
    if (name === "bash") return TOOL_ICONS.terminal;
    return TOOL_ICONS.tool;
  }

  function toolActivitySummary(names) {
    const grouped = new Map();
    for (const name of names) {
      const action = toolActivityAction(name).action;
      grouped.set(action, (grouped.get(action) || 0) + 1);
    }
    return [...grouped].map(([action, count]) => `${action} ${count}`).join(" · ");
  }

  function toolActivityAction(name) {
    if (isMcpTool(name)) {
      return { action: t("ui.toolAction.mcpCalls", "MCP calls"), icon: TOOL_ICONS.plug };
    }
    const action = {
      read: t("ui.toolAction.read", "Read"),
      bash: t("ui.toolAction.ran", "Ran"),
      write: t("ui.toolAction.edited", "Edited"),
      edit: t("ui.toolAction.edited", "Edited"),
      find: t("ui.toolAction.searched", "Searched"),
      grep: t("ui.toolAction.searched", "Searched"),
      tool_search: t("ui.toolAction.searchedTools", "Searched tools"),
      ls: t("ui.toolAction.listed", "Listed"),
      web_search: t("ui.toolAction.searchedWeb", "Searched web"),
      web_fetch: t("ui.toolAction.fetched", "Fetched"),
      webfetch: t("ui.toolAction.fetched", "Fetched"),
    }[name] || toolDisplayName(name);
    return { action, icon: toolIcon(name) };
  }

  const PULL_REQUEST_URL =
    /https?:\/\/(?:www\.)?(?:github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|gitlab\.com\/[^/\s]+\/[^/\s]+\/-\/merge_requests\/\d+)/i;

  function reportedPullRequest(name, rawArgs, output) {
    if (name !== "bash") return null;
    const command = String(parseArgs(rawArgs).command || "");
    const raises =
      /\bgh\s+pr\s+(?:create|edit|ready|merge|reopen|close)\b/.test(command) ||
      /\bglab\s+mr\s+(?:create|update|merge|reopen|close)\b/.test(command);
    if (!raises) return null;
    const url = String(output || "").match(PULL_REQUEST_URL)?.[0];
    if (!url) return null;
    const number = url.match(/\/(?:pull|merge_requests)\/(\d+)/)?.[1] || "";
    return { url, label: number ? `${url.includes("merge_requests") ? "!" : "#"}${number}` : "" };
  }

  function toolSummary(name, rawArgs) {
    let args = {};
    try {
      args = JSON.parse(rawArgs || "{}");
    } catch (error) {
      args = {};
    }
    const search = name === "grep" || name === "find";
    const subject = String(
      (search && args.pattern) ||
        args.command ||
        args.path ||
        args.pattern ||
        args.query ||
        args.url ||
        args.prompt ||
        args.agent ||
        args.name ||
        "",
    )
      .replace(/\s+/g, " ")
      .trim();
    let text = subject;
    if (search && subject) text = JSON.stringify(subject);
    if (name === "bash" && subject) {
      const parts = subject
        .split(/\s*(?:&&|\|\||;)\s*/)
        .map((part) => part.trim())
        .filter(Boolean);
      text = parts.find((part) => !CMD_NOISE.test(part)) || parts[parts.length - 1] || subject;
    }
    return {
      text,
      title: search && args.path ? `${JSON.stringify(subject)} · ${args.path}` : subject || text,
    };
  }

  function isQuietSearchResult(item) {
    const search = item.name === "grep" || item.name === "find";
    const output = String(item.output || "").trim();
    return Boolean(
      search &&
        !item.running &&
        !item.isError &&
        (output === "No matches found" || output === "No files found matching pattern"),
    );
  }

  function toolPath(args) {
    const subject = String(args.path || "").trim();
    return subject && !subject.includes("\0") ? subject : "";
  }

  // A side bar should summarize activity rather than turn every tool into a
  // terminal. Keep a small useful sample here; the fold still exposes the full
  // result. Shell keeps its tail (where the exit code is), readers keep the head.
  const PREVIEW_LINES = { bash: 3, read: 4, grep: 5, find: 5, ls: 5 };

  function previewLines(name) {
    return PREVIEW_LINES[name] || 5;
  }

  function previewText(text, lines) {
    const all = String(text || "").replace(/\s+$/, "");
    if (!all) return { text: "", more: 0 };
    const split = all.split("\n");
    if (split.length <= lines) return { text: all, more: 0 };
    return { text: split.slice(0, lines).join("\n"), more: split.length - lines };
  }

  function previewShell(text, limit) {
    const all = String(text || "").trimEnd().split("\n");
    const stderr = all.indexOf("[stderr]");
    const diagnostics = stderr < 0 ? [] : all.slice(stderr + 1, -1);
    const warningsOnly = diagnostics.some((line) => /Warning:|warnings\.warn\(/.test(line)) &&
      !diagnostics.some((line) => /\b(?:\w*error|\w*exception|fatal):|traceback\b/i.test(line));
    const preferred = all.at(-1) === "[exit: 0]" && stderr > 0 &&
      all.slice(0, stderr).some((line) => line.trim()) && warningsOnly
      ? [...all.slice(0, stderr), all.at(-1)] : all;
    // Blank lines and decorative rules at the tail should not displace results.
    const meaningful = preferred.filter((line) => line.trim() && !/^[\s═─━_=-]{3,}$/.test(line));
    const shown = (meaningful.length ? meaningful : preferred).slice(-limit);
    return { text: shown.join("\n"), more: all.length - shown.length, earlier: preferred === all && meaningful.length === preferred.length };
  }
  /// What a preview line's own marker means: an addition, a removal, a hunk
  /// header, or context. The CLI renders one file's preview as
  /// `+/-/  <old> <new>  <text>`, so the marker is the first character.
  function diffClass(line) {
    if (line.startsWith("@@")) return "hunk";
    if (line.startsWith("+")) return "add";
    if (line.startsWith("-")) return "del";
    return "";
  }

  /// One file's preview as the lines of a `.diff` block, which is what the tool
  /// cards paint: the CLI's own compact, line-numbered render of the call's
  /// change.
  function diffLines(diff) {
    return String(diff || "")
      .split("\n")
      .map((line) => `<span class="dline ${diffClass(line)}">${escapeHtml(line)}</span>`)
      .join("");
  }

  function renderDiff(target, diff) {
    return `<div class="diff"><div class="diff-path">${escapeHtml(target || "diff")}</div><pre>${diffLines(diff)}</pre></div>`;
  }

  function toolCopyButton(label, textFor) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tool-copy";
    button.innerHTML = TOOL_ICONS.copy;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.addEventListener("click", (event) => {
      event?.stopPropagation?.();
      copyFromView(textFor(), button, label);
    });
    button.addEventListener("keydown", (event) => event?.stopPropagation?.());
    return button;
  }

  function toolCard(item) {
    const wrap = document.createElement("div");
    wrap.className = `tool${item.name === "bash" ? " tool-command" : ""}`;
    const head = document.createElement("div");
    head.className = "thead";
    // Whether the header is a control is decided per paint, once the card knows
    // what it holds: only a card with something behind it is a button.
    const name = document.createElement("span");
    name.className = "tname";
    const nameIcon = document.createElement("span");
    nameIcon.className = "tname-icon";
    nameIcon.setAttribute("aria-hidden", "true");
    nameIcon.innerHTML = toolIcon(item.name);
    const nameText = document.createElement("span");
    nameText.textContent = toolDisplayName(String(item.name || "tool"));
    if (isMcpTool(item.name || "")) nameText.title = item.name;
    name.append(nameIcon, nameText);
    const arg = document.createElement("span");
    arg.className = "targ";
    const args = parseArgs(item.args);
    const summary = toolSummary(item.name, item.args);
    arg.textContent = summary.text;
    if (summary.title) head.title = summary.title;
    // The header doubles as a link to the file the call touched, but only when
    // the subject really is that path (`read`, `write`, `edit`, `ls`).
    const target = toolPath(args);
    if (target && target === summary.text) {
      arg.classList.add("pathlike");
      arg.dataset.path = target;
      arg.dataset.line = String(args.offset || 0);
      arg.title = t("common.openNamed", "Open {value0}", { value0: target });
    }
    const state = document.createElement("span");
    state.className = "tstate";
    const actions = document.createElement("span");
    actions.className = "tool-actions";
    const command = item.name === "bash" ? String(parseArgs(item.args).command || "") : "";
    if (command) {
      actions.appendChild(toolCopyButton(
        t("ui.copyCommand", "Copy command"),
        () => command,
      ));
    }
    const outputCopy = toolCopyButton(
      t("ui.copyOutput", "Copy output"),
      () => String(item.output || ""),
    );
    outputCopy.hidden = true;
    actions.appendChild(outputCopy);
    head.append(name, arg, actions, state);
    const pre = document.createElement("pre");
    pre.className = "tbody";
    // The card's second fold handle, under the output it kept: the words that
    // offer the rest of a command are the same gesture as the header's caret,
    // and after a long result they are the closer one to the reader.
    const hint = document.createElement("div");
    hint.className = "thint";
    hint.hidden = true;
    hint.setAttribute("role", "button");
    hint.tabIndex = 0;
    hint.setAttribute("aria-expanded", "false");
    const pull = document.createElement("a");
    pull.className = "tool-pull-link";
    pull.hidden = true;
    pull.target = "_blank";
    pull.rel = "noreferrer";
    wrap.append(head, pre, hint, pull);
    return { el: wrap, pre, hint, state, head, actions, outputCopy, pull, summary };
  }

  function parseArgs(raw) {
    if (raw && typeof raw === "object") return raw;
    try {
      const value = JSON.parse(raw || "{}");
      return value && typeof value === "object" ? value : {};
    } catch (error) {
      return {};
    }
  }

  function diffTarget(entry) {
    return String(parseArgs(entry.item.args).path || "");
  }

  /// The line counts a card's one-line header shows, counted from the `+`/`-`
  /// markers the way `oxide_core::changes` counts them, so a call's numbers
  /// agree with the change listing's.
  function diffCounts(diff) {
    let added = 0;
    let removed = 0;
    for (const line of String(diff || "").split("\n")) {
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) removed += 1;
    }
    if (!added && !removed) return "";
    return `+${added} −${removed}`;
  }

  function diffCountValues(diff) {
    let added = 0;
    let removed = 0;
    for (const line of String(diff || "").split("\n")) {
      if (line.startsWith("+")) added += 1;
      else if (line.startsWith("-")) removed += 1;
    }
    return { added, removed };
  }

  function paintLiveChanges() {
    liveChanges = new Map();
    liveChangesCard = null;
    for (const entry of entries.values()) {
      if (entry.item.kind === "user") liveChangesCard = null;
      if (entry.item.kind === "changes" && !entry.item.undone) liveChangesCard = entry.item;
    }
    if (liveChangesCard) {
      const card = liveChangesCard;
      liveChangesPill.hidden = !card.rows?.length;
      const count = card.rows?.length || 0;
      liveChangesPill.innerHTML = `<span>${count} file${count === 1 ? "" : "s"} changed</span>` +
        `${card.added ? `<span class="add">+${card.added}</span>` : ""}` +
        `${card.removed ? `<span class="del">−${card.removed}</span>` : ""}`;
      return;
    }
    if (busy && !runAway()) {
      for (const entry of entries.values()) {
        if (entry.item.kind === "user") liveChanges.clear();
        if (entry.item.kind !== "tool" || !entry.item.diff || entry.item.isError || entry.item.unknown) continue;
        const path = diffTarget(entry);
        if (path) {
          liveChanges.delete(path);
          liveChanges.set(path, { ...diffCountValues(entry.item.diff), entry });
        }
      }
    }
    liveChangesPill.hidden = liveChanges.size === 0;
    if (liveChangesPill.hidden) return;
    let added = 0;
    let removed = 0;
    for (const change of liveChanges.values()) {
      added += change.added;
      removed += change.removed;
    }
    const count = liveChanges.size;
    liveChangesPill.innerHTML = `<span>${count} file${count === 1 ? "" : "s"} changed</span>` +
      `${added ? `<span class="add">+${added}</span>` : ""}` +
      `${removed ? `<span class="del">−${removed}</span>` : ""}`;
  }

  /// Replace a streaming body without losing the reader's place: writing the
  /// text of a scroll container back resets it to the top, so a running command
  /// would keep showing its first line instead of its latest, and a body that
  /// was already at its bottom is put back there. Output that has finished is
  /// left at the top, since expanding a card is a request to read it from the
  /// beginning.
  function setOutput(el, text, running) {
    const follow = running && el.scrollHeight - el.scrollTop - el.clientHeight < 4;
    el.textContent = text;
    if (follow) el.scrollTop = el.scrollHeight;
  }

  /// Gives the header the fold's own semantics, or takes them away. A header is
  /// a button — a tab stop, a fold handle, something a screen reader announces —
  /// only while the card has a rest behind it: a card already showing everything
  /// it has is plain text, so a press on it would reveal nothing.
  function setFold(entry, foldable) {
    entry.el.classList.toggle("foldable", foldable);
    entry.head.tabIndex = foldable ? 0 : -1;
    if (foldable) {
      entry.head.setAttribute("role", "button");
      entry.head.setAttribute("aria-expanded", String(Boolean(entry.expanded)));
    } else {
      entry.head.removeAttribute("role");
      entry.head.removeAttribute("aria-expanded");
    }
  }

  /// Paints a tool card from its item. A call that changed a file reads as one
  /// line — the path, and how many lines moved — with its own diff kept for the
  /// reader who clicks the card, since the turn's changes are listed together by
  /// the change card at the end of the run. `running` cards show the live output.
  function paintTool(entry, replay = false) {
    const item = entry.item;
    const quietSearch = isQuietSearchResult(item);
    const request = item.running || item.isError
      ? null
      : reportedPullRequest(item.name, item.args, item.output);
    entry.pull.hidden = !request;
    if (request) {
      entry.pull.setAttribute("href", request.url);
      entry.pull.title = t("ui.pullRequest", "Pull request {value0}", { value0: request.label });
      entry.pull.setAttribute("aria-label", entry.pull.title);
      entry.pull.innerHTML = `${TOOL_ICONS.pull}<span>${escapeHtml(entry.pull.title)}</span>`;
    }
    entry.el.classList.toggle("running", Boolean(item.running));
    entry.el.classList.toggle("quiet", quietSearch);
    // Each state is named as a boolean: `classList.toggle` with an absent force
    // is a plain toggle, so an item that omits one would otherwise flip a class
    // on (`error`, for a replayed card, whose `isError` is not set).
    entry.el.classList.toggle("done", Boolean(!item.running && !item.isError && !item.unknown));
    entry.el.classList.toggle("error", Boolean(!item.running && item.isError));
    entry.el.classList.toggle("unknown", Boolean(!item.running && item.unknown));
    entry.el.classList.toggle("expanded", Boolean(entry.expanded));
    entry.outputCopy.hidden = Boolean(item.running) || !String(item.output || "");
    if (item.running) {
      setFold(entry, false);
      // The call's own start, carried in the item: a card rebuilt from a `state`
      // message counts from the call rather than from the moment it was painted.
      const elapsed = item.startedAt ? Date.now() - item.startedAt : 0;
      entry.state.innerHTML = `<span class="spinner"></span>${elapsed > 1000 ? formatDuration(elapsed) : ""}`;
      setOutput(entry.pre, item.output, true);
      entry.hint.hidden = true;
      return;
    }
    const counts = item.diff ? diffCounts(item.diff) : "";
    // A call replayed out of a stored thread has no state to paint: the store
    // did not record whether it landed, so the card marks the call as unrecorded
    // rather than claiming the success (`✔`) or the failure (`✖`) it cannot know.
    const mark = item.unknown ? "•" : item.isError ? "✖" : "✔";
    // What the call took, kept beside its counts — measured by the host where
    // the call began, so a repaint and the other pane agree. A stored call took
    // no time here and carries none.
    const spent = item.elapsed ? ` ${formatDuration(item.elapsed)}` : "";
    entry.state.textContent = quietSearch
      ? t("ui.0Matches", "0 matches{value0}", { value0: item.elapsed ? ` · ${formatDuration(item.elapsed)}` : "" })
      : `${mark}${counts ? ` ${counts}` : ""}${spent}`;
    entry.state.title = item.unknown ? t("ui.resumedThreadHowThisCallEndedWasNotRecorded", "Resumed thread: how this call ended was not recorded") : "";
    entry.inline = Boolean(item.diff);
    if (item.diff && !entry.diffEl) {
      entry.diffEl = document.createElement("div");
      entry.diffEl.innerHTML = renderDiff(diffTarget(entry), item.diff);
      entry.el.appendChild(entry.diffEl);
    }
    if (entry.diffEl) entry.diffEl.hidden = !entry.expanded;
    if (!replay) paintLiveChanges();
    if (item.isError) {
      entry.inline = false;
      entry.folded = false;
      entry.pre.hidden = false;
      setOutput(entry.pre, item.output, false);
      entry.hint.hidden = true;
      setFold(entry, false);
      return;
    }
    if (quietSearch) {
      entry.inline = false;
      entry.folded = false;
      entry.expanded = false;
      entry.pre.hidden = true;
      entry.hint.hidden = true;
      setFold(entry, false);
      return;
    } else if (entry.expanded) {
      entry.pre.hidden = false;
      setOutput(entry.pre, item.output, false);
      // A card with something folded offers the fold back where the output
      // ends, so a long result can be closed from under it as well.
      entry.hint.hidden = !entry.folded;
      entry.hint.textContent = t("sidebar.showLess", "Show less");
    } else if (entry.inline) {
      entry.folded = false;
      entry.pre.hidden = true;
      entry.hint.hidden = true;
    } else {
      const budget = previewLines(item.name);
      const useTail = item.name === "bash";
      const preview = useTail
        ? previewShell(item.output, budget)
        : previewText(item.output, budget);
      setOutput(entry.pre, preview.text, false);
      entry.folded = preview.more > 0;
      entry.hint.hidden = !entry.folded;
      // The line the card kept is counted where the reader would look for it,
      // rather than twice: as a marker in the body and again as this handle.
      const earlier = useTail && preview.earlier !== false;
      entry.hint.textContent = t(earlier ? "surface.EarlierLines" : "surface.MoreLines", earlier ? "Show {count} earlier lines" : "Show {count} more lines", { count: preview.more });
    }
    // The header is the card's fold handle only while something is behind it:
    // anything else is plain text, with no caret, no tab stop and no button.
    setFold(entry, Boolean(entry.inline || entry.folded));
  }

  function toggleTool(entry) {
    if (!entry.item || entry.item.running) return;
    // A card showing everything it has has no second state to move to, so a
    // press on it does nothing rather than opening a fold with nothing in it.
    if (!entry.inline && !entry.folded) return;
    entry.expanded = !entry.expanded;
    const expanded = String(entry.expanded);
    if (entry.head) entry.head.setAttribute("aria-expanded", expanded);
    if (entry.hint) entry.hint.setAttribute("aria-expanded", expanded);
    paintTool(entry);
  }

  function entryOf(node) {
    const row = node.closest("[data-id]");
    return row ? entries.get(Number(row.dataset.id)) : undefined;
  }

  // ---------- approvals ----------

  /// The three answers the CLI accepts, in the order the card offers them.
  const APPROVAL_ACTIONS = [
    { decision: "deny", label: "Deny", className: "ghost", title: "Refuse the tool and tell the agent to stop" },
    { decision: "once", label: "Allow once", className: "primary", title: "Run the tool this one time" },
    { decision: "always", label: "Always allow", className: "primary", title: "Run it, and stop asking about this tool in this project" },
  ];

  /// A tool the agent is holding until the user answers. The answer travels to
  /// the host, which forwards it over the CLI's request channel; the card is
  /// repainted from the `k: "approval"` update the host sends back.
  function approvalNode(item) {
    const wrap = document.createElement("div");
    wrap.className = "approval";
    const head = document.createElement("div");
    head.className = "ahead";
    const lock = document.createElement("span");
    lock.className = "alock";
    lock.textContent = "\u{1F512}";
    const title = document.createElement("span");
    title.className = "atitle";
    title.textContent = t("dialog.approval.title", "Permission required");
    head.append(lock, title);
    const what = document.createElement("div");
    what.className = "awhat";
    const tool = document.createElement("span");
    tool.className = "atool";
    tool.textContent = String(item.tool || "tool");
    const sub = document.createElement("span");
    sub.className = "asub";
    const keys = { bash: "approval.runCommand", write: "approval.writeFile", edit: "approval.editFile",
      read: "approval.readFile", ls: "approval.listDirectory", find: "approval.findFiles",
      grep: "approval.searchWorkspace", webfetch: "approval.fetchUrl", task: "approval.runSubagent" };
    const [server, remote] = String(item.tool || "").split("__");
    sub.textContent = keys[item.tool] ? t(keys[item.tool], item.title)
      : remote ? t("approval.remoteTool", item.title, { tool: remote, server })
      : t("approval.namedTool", item.title || "Run {tool}", { tool: item.tool || "tool" });
    what.append(tool, sub);
    const detail = document.createElement("pre");
    detail.className = "adetail";
    detail.textContent = String(item.detail || "");
    detail.hidden = !item.detail;
    const actions = document.createElement("div");
    actions.className = "aactions";
    wrap.append(head, what, detail, actions);
    return { el: wrap, actions, detail };
  }

  /// Paints a card from its item: the waiting state offers the three answers,
  /// and an answered one keeps only what it was answered with.
  function paintApproval(entry) {
    const item = entry.item;
    const waiting = item.state === "pending";
    entry.el.classList.toggle("waiting", waiting);
    entry.el.classList.toggle("allowed", item.state === "once" || item.state === "always");
    entry.el.classList.toggle("denied", item.state === "deny" || item.state === "closed");
    entry.actions.textContent = "";
    if (!waiting) {
      const done = document.createElement("span");
      done.className = "adone";
      done.textContent = t(`approval.result.${item.state}`, item.label || t("ui.answered", "Answered"));
      entry.actions.appendChild(done);
      return;
    }
    for (const action of APPROVAL_ACTIONS) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = action.className;
      button.textContent = t(`dialog.approval.${action.decision}`, action.label);
      button.title = t(`dialog.approval.${action.decision}Hint`, action.title);
      button.addEventListener("click", () =>
        vscode.postMessage({
          k: "approval",
          requestId: item.requestId,
          decision: action.decision,
        }),
      );
      entry.actions.appendChild(button);
    }
    const hint = document.createElement("span");
    hint.className = "awaiting";
    hint.textContent = t("ui.waitingForYourAnswer", "Waiting for your answer…");
    entry.actions.appendChild(hint);
  }

  // ---------- questions ----------

  /// A question the model asked through the `ask` tool: the agent is holding the
  /// turn until it is answered, which is what a skill does when it needs a
  /// choice only the user can make. The card asks one question at a time — its
  /// own wording, its options as rows (radios for one answer, boxes for several)
  /// with a row for an answer in the user's own words, and `Next` walking to the
  /// question after it — and says where in them the reader is with `N of M
  /// questions` and a dash per question, so a call that asks several things is
  /// never one card taller than the panel. Every question's fields stay built,
  /// so stepping back finds what was already answered still there. The answers
  /// travel to the host, which forwards them over the CLI's request channel; the
  /// card is repainted from the `k: "question"` update it sends back.
  function questionNode(item) {
    const wrap = document.createElement("div");
    wrap.className = "question";
    const head = document.createElement("div");
    head.className = "qhead";
    const mark = document.createElement("span");
    mark.className = "qmark";
    mark.textContent = "?";
    const title = document.createElement("span");
    title.className = "qtitle";
    title.textContent = String(item.title || t("dialog.question.title", "Question"));
    head.append(mark, title);
    const body = document.createElement("div");
    body.className = "qbody";
    const actions = document.createElement("div");
    actions.className = "qactions";
    wrap.append(head, body, actions);
    // The block of fields each question owns (kept, so an answer survives a walk
    // back to it) and which of them is on screen.
    return { el: wrap, body, actions, blocks: [], stepIndex: 0 };
  }

  /// What a question's hint reads: whether one label answers it or several. A
  /// question answered in the reader's own words has nothing to hint at.
  function questionHint(question) {
    const options = Array.isArray(question.options) ? question.options : [];
    if (!options.length) return "";
    return question.multiSelect ? t("ui.selectAllThatApply", "Select all that apply") : t("ui.selectOneAnswer", "Select one answer");
  }

  /// One question's own fields: its options, and the row that takes an answer in
  /// the user's own words. A single choice offers that row the way the dialog it
  /// follows does — as one of the choices, with the field under it — so the
  /// typed text is the answer instead of a second one beside the picked label.
  /// A single-select question preselects its first option, so an answer can
  /// never be blank by accident.
  function questionBlock(question, index) {
    const block = document.createElement("div");
    block.className = "qblock";
    block.hidden = true;
    const options = Array.isArray(question.options) ? question.options : [];
    options.forEach((option, position) => {
      const row = document.createElement("label");
      row.className = "qoption";
      const input = document.createElement("input");
      input.type = question.multiSelect ? "checkbox" : "radio";
      input.name = `question-${index}`;
      input.value = String(option.label || "");
      input.dataset.question = String(index);
      // One class for both widgets: the input's own type already says whether
      // the answer is the checked radio or the checked boxes.
      input.className = "qchoice";
      const label = document.createElement("span");
      label.className = "qlabel";
      label.textContent = String(option.label || "");
      row.append(input, label);
      if (option.description) {
        const description = document.createElement("span");
        description.className = "qdetail";
        description.textContent = option.description;
        row.appendChild(description);
      }
      if (!question.multiSelect && position === 0) input.checked = true;
      block.appendChild(row);
    });
    const free = document.createElement("input");
    free.className = "qfree";
    free.type = "text";
    free.dataset.question = String(index);
    if (options.length && !question.multiSelect) {
      const row = document.createElement("label");
      row.className = "qoption qown";
      const own = document.createElement("input");
      own.type = "radio";
      own.name = `question-${index}`;
      // The row's value is empty, so the collector never sends its label as an
      // answer: choosing it is what lets the typed text answer instead.
      own.value = "";
      own.dataset.question = String(index);
      own.className = "qchoice qownchoice";
      const label = document.createElement("span");
      label.className = "qlabel";
      label.textContent = t("ui.typeYourOwnAnswer", "Type your own answer");
      free.placeholder = t("ui.typeYourAnswer", "Type your answer…");
      own.addEventListener("change", () => {
        if (own.checked) free.focus();
      });
      free.addEventListener("input", () => {
        // Typing is what picks the row, so the caret never sits in a field whose
        // text the answer ignores.
        if (free.value.trim()) own.checked = true;
      });
      row.append(own, label);
      block.append(row, free);
    } else {
      free.placeholder = options.length ? t("ui.orTypeYourOwnAnswer", "Or type your own answer…") : t("ui.typeYourAnswer", "Type your answer…");
      block.appendChild(free);
    }
    return block;
  }

  /// What was ticked and typed, one entry per question, each echoing the
  /// question it belongs to so the model reads the answers in the terms it asked
  /// them in.
  function collectAnswers(entry) {
    return (entry.item.questions || []).map((question, index) => {
      const values = [];
      entry.body
        .querySelectorAll(`.qchoice[data-question="${index}"]:checked`)
        .forEach((input) => {
          const value = String(input.value || "").trim();
          if (value) values.push(value);
        });
      const field = entry.body.querySelector(`.qfree[data-question="${index}"]`);
      const typed = field ? String(field.value || "").trim() : "";
      // Only a single choice has a row asking for the user's own words, and its
      // text answers the question when that row is the chosen one.
      const own = entry.body.querySelector(`.qownchoice[data-question="${index}"]`);
      if (typed && (!own || own.checked)) values.push(typed);
      return { question: question.question, values };
    });
  }

  /// The buttons a step offers: the dismissal, `Back` while there is one to go
  /// back to, and `Next` — `Submit` on the last question, which is where the
  /// whole set is sent.
  function paintQuestionActions(entry) {
    const count = (entry.item.questions || []).length;
    const last = entry.stepIndex + 1 >= count;
    entry.actions.textContent = "";
    const dismiss = document.createElement("button");
    dismiss.type = "button";
    dismiss.className = "ghost";
    dismiss.textContent = t("common.dismiss", "Dismiss");
    dismiss.title = t("ui.answerNothingAndLetTheAgentContinueWithItsOwnDefault", "Answer nothing and let the agent continue with its own default");
    dismiss.addEventListener("click", () =>
      vscode.postMessage({ k: "question", requestId: entry.item.requestId, answers: [] }),
    );
    entry.actions.appendChild(dismiss);
    if (entry.stepIndex > 0) {
      const back = document.createElement("button");
      back.type = "button";
      // Whichever button leads the group on the right carries the margin that
      // pushes it there, since Back is only there once there is one.
      back.className = "ghost qback";
      back.textContent = t("common.back", "Back");
      back.title = t("ui.goBackToThePreviousQuestion", "Go back to the previous question");
      back.addEventListener("click", () => {
        entry.stepIndex -= 1;
        paintQuestionStep(entry);
      });
      entry.actions.appendChild(back);
    }
    const next = document.createElement("button");
    next.type = "button";
    next.className = entry.stepIndex > 0 ? "primary" : "primary qlead";
    next.textContent = last ? t("common.submit", "Submit") : t("common.next", "Next");
    next.title = last ? t("ui.sendTheseAnswersToTheAgent", "Send these answers to the agent") : t("ui.goToTheQuestionAfterThisOne", "Go to the question after this one");
    next.addEventListener("click", () => {
      if (!last) {
        entry.stepIndex += 1;
        paintQuestionStep(entry);
        return;
      }
      vscode.postMessage({
        k: "question",
        requestId: entry.item.requestId,
        answers: collectAnswers(entry),
      });
    });
    entry.actions.appendChild(next);
    const hint = document.createElement("span");
    hint.className = "awaiting";
    hint.textContent = t("ui.waitingForYourAnswer", "Waiting for your answer…");
    entry.actions.appendChild(hint);
  }

  /// Paints the step on screen: how many questions there are and which one this
  /// is, the question itself with its own header above it, and the buttons this
  /// position allows. Only the question being asked has its fields shown; the
  /// other blocks stay where they are, holding what was answered in them.
  function paintQuestionStep(entry, focus = true) {
    const questions = entry.item.questions || [];
    const count = questions.length;
    const index = Math.min(Math.max(entry.stepIndex || 0, 0), count - 1);
    entry.stepIndex = index;
    const question = questions[index] || {};
    // One question needs no counter: there is nothing to step through.
    entry.step.hidden = count < 2;
    entry.steplabel.textContent = count < 2 ? "" : t("ui.ofQuestions", "{value0} of {value1} questions", { value0: index + 1, value1: count });
    entry.dashes.textContent = "";
    for (let position = 0; count > 1 && position < count; position += 1) {
      const dash = document.createElement("span");
      dash.className = `qdash ${
        position < index ? "done" : position === index ? "current" : "todo"
      }`;
      entry.dashes.appendChild(dash);
    }
    // The card's own title already names a question that was asked on its own,
    // so a single question is not said twice.
    const title = String(entry.item.title || "");
    entry.kicker.textContent = question.header && question.header !== title ? question.header : "";
    entry.kicker.hidden = !entry.kicker.textContent;
    entry.text.textContent = String(question.question || "");
    entry.text.hidden = !entry.text.textContent || entry.text.textContent === title;
    entry.hint.textContent = questionHint(question);
    entry.hint.hidden = !entry.hint.textContent;
    for (const [position, block] of entry.blocks.entries()) {
      block.hidden = position !== index;
    }
    // A question with nothing to pick is answered in the reader's own words, so
    // the caret goes where the answer goes. One that offers options is left
    // alone, so a keystroke is not taken by a field nobody was asked to fill in,
    // and a repaint that finds the caret already in the field never interrupts
    // the answer being typed into it.
    const shown = entry.blocks[index];
    const free = shown ? shown.querySelector(".qfree") : null;
    const options = Array.isArray(question.options) ? question.options : [];
    if (focus && free && !options.length && document.activeElement !== free) free.focus();
    paintQuestionActions(entry);
  }

  /// Paints a card from its item: a waiting one is built question by question
  /// and painted on the first of them, and an answered one keeps only what it
  /// was answered with.
  function paintQuestion(entry) {
    const item = entry.item;
    const waiting = item.state === "pending";
    entry.el.classList.toggle("waiting", waiting);
    entry.el.classList.toggle("answered", item.state === "answered");
    const identity = JSON.stringify([item.requestId, item.title, item.questions]);
    if (waiting && entry.questionIdentity === identity && entry.blocks.length) {
      paintQuestionStep(entry, false);
      return;
    }
    entry.questionIdentity = waiting ? identity : null;
    entry.stepIndex = 0;
    entry.body.textContent = "";
    entry.actions.textContent = "";
    entry.blocks = [];
    if (!waiting) {
      const done = document.createElement("span");
      done.className = "qdone";
      done.textContent = item.state === "answered" ? (item.label || t("ui.answered", "Answered"))
        : t(`question.result.${item.state}`, item.label || t("ui.answered", "Answered"));
      entry.actions.appendChild(done);
      return;
    }
    const step = document.createElement("div");
    step.className = "qstep";
    const steplabel = document.createElement("span");
    steplabel.className = "qsteplabel";
    const dashes = document.createElement("span");
    dashes.className = "qdashes";
    step.append(steplabel, dashes);
    const heading = document.createElement("div");
    heading.className = "qheading";
    const kicker = document.createElement("div");
    kicker.className = "qheader";
    const text = document.createElement("p");
    text.className = "qtext";
    const hint = document.createElement("div");
    hint.className = "qhint";
    heading.append(kicker, text, hint);
    entry.body.append(step, heading);
    for (const [index, question] of (item.questions || []).entries()) {
      const block = questionBlock(question, index);
      entry.blocks.push(block);
      entry.body.appendChild(block);
    }
    entry.step = step;
    entry.steplabel = steplabel;
    entry.dashes = dashes;
    entry.kicker = kicker;
    entry.text = text;
    entry.hint = hint;
    paintQuestionStep(entry);
  }

  // ---------- transcript items ----------

  /// The files a finished turn changed, which the CLI reports from the run's own
  /// shadow snapshot — so a file a shell command or a formatter wrote is listed
  /// the same as an edited one. The card is a listing rather than a diff: a row
  /// opens VS Code's own diff editor for that file (the host serves the baseline
  /// side out of the snapshot) and the header opens the whole turn in the
  /// multi-file diff, so the panel carries no diff format of its own. What each
  /// row says is composed by the host.
  ///
  /// Review opens VS Code's Changes editor; file rows open their own diff directly.
  function changesCard(item) {
    const wrap = document.createElement("div");
    wrap.className = "changes";
    const head = document.createElement("div");
    head.className = "changes-head";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "changes-open";
    open.dataset.action = "openAllChanges";
    open.innerHTML = CHANGES_ICON;
    open.title = t("ui.openEveryFileInVSCodeSDiffEditor", "Open every file in VS Code's diff editor");
    open.setAttribute("aria-label", open.title);
    const summary = document.createElement("div");
    summary.className = "changes-summary";
    const label = document.createElement("span");
    label.className = "changes-title";
    const fileCount = (item.rows || []).length;
    label.textContent = t(fileCount === 1 ? "changes.editedFile" : "changes.editedFiles", item.title || `Edited ${fileCount} files`, { count: fileCount });
    summary.appendChild(label);
    if (item.totals || item.added || item.removed) {
      const total = document.createElement("span");
      total.className = "changes-total";
      if (Number.isFinite(item.added) || Number.isFinite(item.removed)) {
        if (item.added) {
          const add = document.createElement("span");
          add.className = "stats-add";
          add.textContent = `+${item.added}`;
          total.appendChild(add);
        }
        if (item.removed) {
          if (item.added) {
            const gap = document.createElement("span");
            gap.className = "stats-gap";
            gap.textContent = " ";
            total.appendChild(gap);
          }
          const del = document.createElement("span");
          del.className = "stats-del";
          del.textContent = `−${item.removed}`;
          total.appendChild(del);
        }
      } else {
        total.textContent = item.totals;
      }
      summary.appendChild(total);
    }
    // What a card says instead of its action once the turn has been put back,
    // and the action itself: both are painted from the item's own state, so a
    // card a newer turn took the Undo away from says nothing and offers nothing.
    const note = document.createElement("span");
    note.className = "changes-note";
    note.textContent = t("ui.undone", "Undone");
    note.hidden = true;
    const actions = document.createElement("div");
    actions.className = "changes-actions";
    const rows = item.rows || [];
    if (rows.length) {
      const review = document.createElement("button");
      review.type = "button";
      review.className = "changes-review";
      review.textContent = t("topbar.viewChanges", "View changes");
      review.title = t("ui.openEveryFileInVSCodeSDiffEditor", "Open every file in VS Code's diff editor");
      review.setAttribute("aria-label", review.title);
      review.addEventListener("click", () => vscode.postMessage({ k: "openAllChanges", id: item.id }));
      const undo = document.createElement("button");
      undo.type = "button";
      undo.className = "changes-undo";
      undo.textContent = t("ui.undo", "Undo");
      undo.title = t("ui.putThisTurnSFilesBackToHowTheRunFoundThem", "Put this turn's files back to how the run found them");
      undo.setAttribute("aria-label", undo.title);
      const undoIcon = document.createElement("span");
      undoIcon.className = "changes-undo-icon";
      undoIcon.innerHTML = UNDO_ICON;
      undo.appendChild(undoIcon);
      undo.addEventListener("click", () => {
        vscode.postMessage({ k: "undoChanges", id: item.id });
      });
      actions.append(undo, review);
    }
    head.append(open, summary, note, actions);
    wrap.appendChild(head);

    const list = document.createElement("div");
    list.className = "changes-list";
    for (const row of rows) {
      const el = document.createElement("button");
      el.type = "button";
      el.className = "change-row";
      el.dataset.index = String(row.index);
      el.dataset.action = "openChangeDiff";
      const name = document.createElement("span");
      name.className = "change-path";
      const split = Math.max(row.path.lastIndexOf("/"), row.path.lastIndexOf("\\")) + 1;
      const directory = document.createElement("span");
      directory.className = "change-directory";
      directory.textContent = row.path.slice(0, split);
      const filename = document.createElement("span");
      filename.className = "change-filename";
      filename.textContent = row.path.slice(split);
      name.append(directory, filename);
      const detail = document.createElement("span");
      detail.className = "change-detail";
      if (row.binary) {
        detail.textContent = t("changes.binary", "binary");
      } else if (row.added || row.removed) {
        if (row.added) {
          const add = document.createElement("span");
          add.className = "stats-add";
          add.textContent = `+${row.added}`;
          detail.appendChild(add);
        }
        if (row.removed) {
          if (row.added) {
            const gap = document.createElement("span");
            gap.className = "stats-gap";
            gap.textContent = " ";
            detail.appendChild(gap);
          }
          const del = document.createElement("span");
          del.className = "stats-del";
          del.textContent = `−${row.removed}`;
          detail.appendChild(del);
        }
      } else {
        detail.textContent = t("changes.noLines", "no line changes");
      }
      el.append(name, detail);
      el.title = `${row.title || row.path} · ${t(`changes.${row.status}`, row.status)}`;
      list.appendChild(el);
    }
    wrap.appendChild(list);
    // A long listing folds away behind one row, as the desktop app's card does:
    // the rows past it are the view's to hide, and the words the row reads with
    // — including the way back — are the host's.
    if (item.more) {
      const hiddenCount = rows.length - item.more.visible;
      const closed = t(hiddenCount === 1 ? "changes.moreFile" : "changes.moreFiles", item.more.closed, { count: hiddenCount });
      const open = t("sidebar.showLess", item.more.open);
      let all = false;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "changes-more";
      toggle.dataset.action = "changesMore";
      toggle.setAttribute("aria-expanded", "false");
      const toggleLabel = document.createElement("span");
      toggleLabel.className = "changes-more-label";
      toggleLabel.textContent = closed;
      const toggleCaret = document.createElement("span");
      toggleCaret.className = "changes-more-caret";
      toggleCaret.innerHTML = CARET_ICON;
      toggle.append(toggleLabel, toggleCaret);
      toggle.addEventListener("click", () => {
        all = !all;
        for (const [index, row] of [...list.children].entries()) {
          row.hidden = !all && index >= item.more.visible;
        }
        toggleLabel.textContent = all ? open : closed;
        toggle.setAttribute("aria-expanded", String(all));
        toggle.classList.toggle("expanded", all);
      });
      for (const [index, row] of [...list.children].entries()) {
        if (index >= item.more.visible) row.hidden = true;
      }
      wrap.appendChild(toggle);
    }
    return { el: wrap };
  }

  /// A change card's own state, from the item it was built with: its Undo is
  /// offered only while its turn is the newest one — an older restore would take
  /// the newer turn's work with it — and a card that has been put back says so
  /// instead of offering the same thing again.
  function paintChanges(entry) {
    const undo = entry.el.querySelector(".changes-undo");
    if (undo) undo.hidden = entry.item.undone || !entry.item.undoable;
    const note = entry.el.querySelector(".changes-note");
    if (note) note.hidden = !entry.item.undone;
  }

  /// A chip under a sent bubble: the file or attachment's name, and — for an
  /// image the composer had a thumbnail of — the picture itself, which opens the
  /// full-size one the way the composer's own chip does. What was sent is what
  /// the reader scrolls back to, rather than the name it was filed under.
  function sentChip(chip) {
    if (!chip.preview) {
      const named = document.createElement("span");
      named.className = "chip";
      named.textContent = chip.label;
      return named;
    }
    const el = document.createElement("button");
    el.type = "button";
    el.className = "chip pic";
    el.title = t("attachment.openFullImage", "{value0} · open the full-size image", { value0: chip.label });
    el.setAttribute("aria-label", t("common.openNamed", "Open {value0}", { value0: chip.label || "the image" }));
    const image = document.createElement("img");
    image.src = chip.preview;
    image.alt = chip.label || "";
    // WebKit drags a picture out of the page by default, and a drag that starts
    // on it is the one gesture whose click the webview withholds.
    image.draggable = false;
    el.appendChild(image);
    el.addEventListener("click", () => openImage(chip.preview, chip.label));
    return el;
  }

  function messageActions(kind, textFor) {
    const row = document.createElement("div");
    row.className = "message-actions";
    row.dataset.clock = kind === "user" ? "start" : "end";
    const copy = document.createElement("button");
    copy.type = "button";
    copy.className = "message-action message-copy";
    const label = t("ui.copy", "Copy");
    copy.title = label;
    copy.setAttribute("aria-label", label);
    copy.innerHTML = TOOL_ICONS.copy;
    copy.addEventListener("click", (event) => {
      event?.stopPropagation?.();
      const text = String(typeof textFor === "function" ? textFor() : textFor || "");
      if (!text.trim()) return;
      copyFromView(text, copy, label);
    });
    row.appendChild(copy);
    return row;
  }

  function itemNode(item) {
    if (item.kind === "user") {
      const wrap = document.createElement("div");
      wrap.className = "msg user";
      const bubble = document.createElement("div");
      bubble.className = "bubble body";
      bubble.innerHTML = renderMarkdown(item.text);
      wrap.appendChild(bubble);
      if (item.context && item.context.length) {
        const list = document.createElement("div");
        list.className = "ctx";
        for (const chip of item.context) {
          list.appendChild(sentChip(chip));
        }
        wrap.appendChild(list);
      }
      wrap.appendChild(messageActions("user", () => item.text));
      return { el: wrap };
    }
    if (item.kind === "assistant") {
      const wrap = document.createElement("div");
      wrap.className = `msg assistant ${item.phase || "commentary"}`;
      const body = document.createElement("div");
      body.className = "body";
      wrap.append(body, messageActions("assistant", () => item.text));
      return { el: wrap, body };
    }
    if (item.kind === "thinking") {
      const el = document.createElement("div");
      el.className = "thinking";
      return { el };
    }
    if (item.kind === "notice") {
      const el = document.createElement("div");
      el.className = `notice ${item.tone || "info"}`;
      el.textContent = item.text;
      return { el };
    }
    if (item.kind === "approval") return approvalNode(item);
    if (item.kind === "question") return questionNode(item);
    if (item.kind === "changes") return changesCard(item);
    return toolCard(item);
  }

  function renderAssistant(entry) {
    entry.el.classList.toggle("commentary", entry.item.phase !== "final_answer");
    entry.el.classList.toggle("final_answer", entry.item.phase === "final_answer");
    paintMarkdown(entry.body, entry.item.text);
  }

  function scheduleRender(entry) {
    dirty.add(entry);
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (!dirty.size) return;
      updateTranscriptFollow(transcript);
      for (const target of dirty) renderAssistant(target);
      // The scroll that came with this delta ran before this paint, so follow the
      // height it just added; without it the last line of a streamed reply stays
      // under the fold.
      scrollDown();
      dirty = new Set();
    });
  }

  function toolActivityTitle(name, args) {
    const command = toolSummary(name, args).text;
    if (name === "bash") {
      if (/^(?:\S*\/)?(?:(?:cargo|go|npm|yarn|pnpm|bun)\s+(?:run\s+)?test\b|pytest\b|node\s+--test\b)/.test(command)) {
        return t("ui.step.tests", "Running tests");
      }
      if (/^(?:\S*\/)?(?:cargo|npm|yarn|pnpm|bun)\s+(?:run\s+)?build\b/.test(command)) {
        return t("ui.step.build", "Building the project");
      }
      if (/^git\s+(?:diff|status|show)\b/.test(command)) return t("ui.step.changes", "Reviewing changes");
      return t("ui.step.command", "Running a command");
    }
    if (["read", "edit", "write"].includes(name)) {
      const file = String(parseArgs(args).path || "").split(/[\\/]/).pop();
      if (name === "read") return file ? t("ui.step.read", "Reading {file}", { file }) : t("ui.step.files", "Inspecting files");
      return file ? t("ui.step.edit", "Editing {file}", { file }) : t("ui.step.editFiles", "Editing files");
    }
    if (["find", "grep", "ls"].includes(name)) return t("ui.step.search", "Searching the project");
    if (name === "tool_search") return t("ui.step.tools", "Finding available tools");
    if (name === "web_search") return t("ui.step.web", "Searching the web");
    if (name === "webfetch" || name === "web_fetch") return t("ui.step.fetch", "Reading a web page");
    if (isMcpTool(name)) return toolDisplayName(name);
    return t("ui.toolActivity", "Tool activity");
  }

  function createToolActivity() {
    const wrap = document.createElement("div");
    wrap.className = "tool-activity single";
    const head = document.createElement("div");
    head.className = "tahead";
    head.hidden = true;
    const caret = document.createElement("span");
    caret.className = "ta-caret";
    caret.textContent = "\u203a";
    const mark = document.createElement("span");
    mark.className = "ta-icon";
    const label = document.createElement("span");
    label.className = "ta-label";
    const kinds = document.createElement("span");
    kinds.className = "ta-kinds";
    const detail = document.createElement("span");
    detail.className = "ta-detail";
    const state = document.createElement("span");
    state.className = "ta-state";
    head.append(caret, mark, label, kinds, detail, state);
    const body = document.createElement("div");
    body.className = "tabody";
    wrap.append(head, body);
    transcript.appendChild(wrap);
    const activity = { wrap, head, body, mark, label, kinds, detail, state, tools: [], expanded: false };
    head.addEventListener("click", () => toggleToolActivity(activity));
    head.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggleToolActivity(activity);
    });
    return activity;
  }

  function paintToolActivity(activity) {
    const count = activity.tools.length;
    const first = activity.tools[0];
    const active = activity.tools.findLast((entry) => entry.item?.running) || activity.tools.at(-1);
    const item = active?.item || {};
    const grouped = count > 1;
    const running = active?.item?.running === true;
    const cancelled = (entry) => !entry.item?.running && entry.item?.isError &&
      /^(?:error:\s*)?cancelled by the user\b/i.test(entry.item?.output || "");
    const stopped = activity.tools.filter(cancelled).length;
    const failed = activity.tools.filter((entry) => !entry.item?.running && entry.item?.isError && !cancelled(entry)).length;
    const failures = failed ? t("ui.failedToolCalls", "{count} failed", { count: failed }) : "";
    activity.wrap.classList.toggle("single", count === 1);
    activity.wrap.classList.toggle("multi", grouped);
    activity.wrap.classList.toggle("failed", failed > 0);
    activity.wrap.classList.toggle("stopped", stopped > 0);
    activity.wrap.classList.toggle("running", running);
    activity.head.hidden = false;
    activity.body.hidden = !activity.expanded;
    activity.head.tabIndex = 0;
    activity.head.setAttribute("role", "button");
    activity.head.setAttribute("aria-expanded", String(activity.expanded));
    activity.head.classList.toggle("running", running);
    activity.head.classList.toggle("error", failed > 0);
    activity.head.classList.toggle("stopped", stopped > 0);
    activity.label.hidden = false;
    const counts = toolActivitySummary(activity.tools.map((entry) => entry.item?.name || ""));
    activity.label.textContent = grouped ? counts : toolActivityTitle(item.name, item.args);
    activity.mark.setAttribute("aria-hidden", "true");
    const markName = (grouped ? first?.item?.name : item.name) || "";
    activity.mark.innerHTML = markName ? toolIcon(markName) : TOOL_ICONS.tool;
    activity.mark.hidden = false;
    activity.kinds.hidden = true;
    activity.kinds.textContent = "";
    activity.detail.textContent = !grouped && item.name ? toolSummary(item.name, item.args).text : "";
    activity.detail.hidden = !activity.detail.textContent;
    const quiet = isQuietSearchResult(item);
    const settlement = stopped
      ? t("ui.stopped", "Stopped")
      : failed
        ? count === 1 ? t("ui.failed", "Failed") : failures
        : !running && item.diff
          ? diffCounts(item.diff)
          : !running && quiet
            ? t("ui.0Matches", "0 matches")
            : "";
    activity.state.textContent = settlement;
    activity.state.hidden = !settlement;
    const summary = t("ui.toolCalls", "{count} tool calls", { count }) + (failures ? ` \u00b7 ${failures}` : "");
    activity.head.setAttribute(
      "aria-label",
      [summary, activity.label.textContent, activity.detail.textContent, running && t("ui.running", "Running"), settlement,
        activity.expanded ? t("ui.hideToolActivity", "Hide tool activity") : t("ui.showToolActivity", "Show tool activity")]
        .filter(Boolean).join(" \u00b7 "),
    );
    activity.head.title = [activity.label.textContent, activity.detail.textContent, settlement].filter(Boolean).join(" \u00b7 ");
  }

  function toggleToolActivity(activity) {
    activity.expanded = !activity.expanded;
    const entry = activity.tools[0];
    if (entry) {
      entry.expanded = activity.expanded;
      paintTool(entry);
    }
    paintToolActivity(activity);
    scrollDown(false);
  }

  function placeTool(entry) {
    // Consecutive calls share one Codex-style summary until narration starts a new step.
    if (!currentToolActivity) currentToolActivity = createToolActivity();
    const activity = currentToolActivity;
    entry.activity = activity;
    activity.tools.push(entry);
    activity.body.append(entry.el);
  }

  function appendItem(item, replayGroups = null, retained = null, unchanged = false) {
    const entry = retained || itemNode(item);
    entry.item = item;
    entry.el.dataset.id = String(item.id);
    entries.set(item.id, entry);
    if (item.kind === "tool") {
      placeTool(entry);
    } else {
      currentToolActivity = null;
      transcript.appendChild(entry.el);
    }
    if (isConversation(item)) empty.hidden = true;
    if (unchanged) {
      // The node already shows this item; it only had to be put back in place.
    } else if (item.kind === "assistant") renderAssistant(entry);
    else if (item.kind === "thinking") entry.el.textContent = item.text;
    else if (item.kind === "tool") {
      paintTool(entry, Boolean(replayGroups));
      if (replayGroups) replayGroups.add(entry.activity);
      else paintToolActivity(entry.activity);
    }
    else if (item.kind === "approval") paintApproval(entry);
    else if (item.kind === "question") paintQuestion(entry);
    else if (item.kind === "changes") paintChanges(entry);
    if (!replayGroups) {
      if (item.kind === "user" || item.kind === "changes") paintLiveChanges();
      if (startedAt) updateElapsed();
      scrollDown();
    }
    return entry;
  }

  /// Whether an item is a message rather than a line about the page. The
  /// welcome block is the new-chat page, and a notice (a closed thread, a
  /// folder that was not opened, a listing that failed) is painted on it: it is
  /// still the page until something is actually said in it.
  function isConversation(item) {
    return item.kind !== "notice";
  }

  /// The home state, which the folder open decides: with one it is the
  /// invitation and the suggestions, each filling the composer; without one
  /// there is nowhere to run, so the page says so instead of inviting a message
  /// the send would refuse.
  function paintHome(folder) {
    const open = Boolean(folder);
    emptyLead.textContent = open
      ? folder
      : t(
          "home.openFolder",
          "Open a folder to run Oxide: sessions and context are per project.",
        );
    if (open) {
      suggestions.innerHTML = "";
      for (const [index, text] of SUGGESTIONS.entries()) {
        const label = t(SUGGESTION_KEYS[index], text);
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.prompt = label;
        button.textContent = label;
        suggestions.appendChild(button);
      }
    }
    suggestions.hidden = !open;
    $("project").hidden = !open;
    const name = String(folder || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || folder || "";
    $("project-name").textContent = name;
    $("project").title = folder || "";
  }

  /// Fills the composer with a suggestion, which is where the reader then edits
  /// or sends it: the same four the desktop app offers, in the same words.
  function fillComposer(text) {
    recall = null;
    input.value = text;
    closeCompletion();
    resizeInput();
    updateSendState();
    input.focus();
  }

  function apply(message) {
    // Measured before anything grows, so it reflects the frame the reader is
    // looking at rather than the output that has just arrived, and so a scroll
    // whose event has not been dispatched yet is still seen in time.
    updateTranscriptFollow(transcript);
    switch (message.k) {
      case "state": {
        // The language first: everything painted below is a label the catalog
        // may carry, and the state is the one message that repaints from
        // scratch.
        applyLanguage(message.language);
        const sameConversation = currentSession === (message.sessionId ?? null) &&
          currentFolder === (message.folder ?? null);
        const firstState = !paintedOnce;
        paintedOnce = true;
        // A node that already shows exactly this item is kept as it is: a long
        // thread is otherwise re-parsed from its Markdown on every repaint. A
        // catalog that moved relabels everything, so then nothing is kept.
        const languageKey = `${message.language?.language ?? ""}:${Object.keys(message.language?.strings || {}).length}`;
        const relabel = languageKey !== paintedLanguage;
        paintedLanguage = languageKey;
        if (!sameConversation) composerTools.open = false;
        if (!sameConversation && !firstState) captureDraft(inputHistoryKey());
        const keptScroll = sameConversation && !firstState
          ? { top: transcript.scrollTop, follow: transcript.followLatest !== false }
          : null;
        const previous = sameConversation ? new Map(entries) : new Map();
        const focused = document.activeElement;
        const selection = focused ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
        entries.clear();
        transcript.innerHTML = "";
        currentToolActivity = null;
        transcript.appendChild(empty);
        empty.hidden = message.items.some(isConversation);
        transcript.classList.toggle("hide-thinking", message.showThinking === false);
        titleLabel.textContent = message.title || t("panel.newChat", "New chat");
        currentSession = message.sessionId ?? null;
        currentFolder = message.folder ?? null;
        document.body.classList.toggle(
          "chat-open",
          Boolean(currentSession) || message.items.some(isConversation),
        );
        if (message.busy && clockSession == null && clockFolder === currentFolder) {
          clockSession = currentSession;
        }
        paintHome(message.folder);
        let scroll = keptScroll;
        if (!sameConversation || firstState) {
          scroll = restoreDraft(inputHistoryKey());
          schedulePersist();
        }
        const replayGroups = new Set();
        let restoreFocus = false;
        for (const item of message.items) {
          const old = previous.get(item.id);
          const retain = item.kind === "question" && item.state === "pending" &&
            old?.item.kind === "question" && old.item.state === "pending" &&
            old.questionIdentity === JSON.stringify([item.requestId, item.title, item.questions]);
          if (retain && focused && old.el.contains(focused)) restoreFocus = true;
          const unchanged = !retain && !relabel && Boolean(old) && !dirty.has(old) && REUSED_KINDS.has(item.kind) &&
            old.item.kind === item.kind && JSON.stringify(old.item) === JSON.stringify(item);
          appendItem(item, replayGroups, retain || unchanged ? old : null, unchanged);
        }
        dirty.clear();
        for (const activity of replayGroups) paintToolActivity(activity);
        setStatus(
          message.status,
          message.busy,
          message.queued,
          message.queue,
          message.followUpBehavior,
          message.sendKey,
        );
        setRun(message.run);
        setFooter(message.footer);
        setChips(message.context, message.attachments);
        // The same conversation stays where the reader was reading it, and one
        // that is returned to is put back where it was left.
        if (scroll && !scroll.follow) {
          transcript.followLatest = false;
          transcript.scrollTop = scroll.top;
          transcript.followScrollTop = transcript.scrollTop;
          paintJumpLatest();
        } else {
          scrollDown(true);
        }
        if (restoreFocus) {
          focused.focus({ preventScroll: true });
          if (selection[0] != null && focused.setSelectionRange) focused.setSelectionRange(...selection);
        }
        return;
      }
      case "push":
        appendItem(message.item);
        return;
      case "remove": {
        const entry = entries.get(message.id);
        if (entry) {
          entry.el.remove();
          if (entry.activity) {
            entry.activity.tools = entry.activity.tools.filter((tool) => tool !== entry);
            if (entry.activity.tools.length) paintToolActivity(entry.activity);
            else {
              entry.activity.wrap.remove();
              if (currentToolActivity === entry.activity) currentToolActivity = null;
            }
          }
          dirty.delete(entry);
          entries.delete(message.id);
        }
        return;
      }
      case "append": {
        const entry = entries.get(message.id);
        if (!entry) return;
        if (message.field === "text") entry.item.text += message.delta;
        else entry.item.output += message.delta;
        if (entry.item.kind === "assistant") return scheduleRender(entry);
        else if (entry.item.kind === "thinking") entry.el.textContent = entry.item.text;
        else {
          paintTool(entry);
          if (entry.activity) paintToolActivity(entry.activity);
        }
        scrollDown(false);
        return;
      }
      case "phase": {
        const entry = entries.get(message.id);
        if (!entry || entry.item.kind !== "assistant") return;
        dirty.delete(entry);
        entry.item.phase = message.phase;
        renderAssistant(entry);
        scrollDown(false);
        return;
      }
      case "patch": {
        const entry = entries.get(message.id);
        if (!entry) return;
        Object.assign(entry.item, message.patch);
        paintTool(entry);
        if (entry.activity) paintToolActivity(entry.activity);
        scrollDown(false);
        return;
      }
      case "approval": {
        const entry = entries.get(message.id);
        if (!entry) return;
        entry.item.state = message.state;
        entry.item.label = message.label;
        paintApproval(entry);
        scrollDown(false);
        return;
      }
      case "question": {
        const entry = entries.get(message.id);
        if (!entry) return;
        entry.item.state = message.state;
        entry.item.label = message.label;
        paintQuestion(entry);
        scrollDown(false);
        return;
      }
      case "changes": {
        const entry = entries.get(message.id);
        if (!entry || entry.item.kind !== "changes") return;
        entry.item.undoable = message.undoable;
        entry.item.undone = message.undone;
        paintChanges(entry);
        paintLiveChanges();
        scrollDown(false);
        return;
      }
      case "status":
        setStatus(
          message.status,
          message.busy,
          message.queued,
          message.queue,
          message.followUpBehavior,
          message.sendKey,
        );
        setRun(message.run);
        setFooter(message.footer);
        // The title changes when the first message is sent, before the next
        // `state` message repaints the view, so the header follows the send.
        titleLabel.textContent = message.title || t("panel.newChat", "New chat");
        return;
      case "usage":
        if (message.footer) setFooter(message.footer);
        return;
      case "context":
        setChips(message.context, message.attachments);
        return;
      case "composer":
        fillComposer(message.text || "");
        return;
      case "dialog":
        setDialog(message.dialog);
        return;
      case "atSuggestions":
        applyCompletion(message);
        return;
      case "paletteRows":
        applyCompletion(message);
        return;
      case "insert":
        insertReference(message.text || "");
        return;
      case "focusComposer":
        focusComposer();
        return;
      case "session": {
        // The same conversation, now named: the clock and the cards it holds stay
        // this thread's through the next `state`.
        const id = message.sessionId ?? null;
        if (clockSession === currentSession && clockFolder === currentFolder) clockSession = id;
        const previousKey = inputHistoryKey();
        currentSession = id;
        const key = inputHistoryKey();
        if (previousKey !== key && lastInputs.has(previousKey)) {
          lastInputs.set(key, lastInputs.get(previousKey));
          lastInputs.delete(previousKey);
        }
        schedulePersist();
        return;
      }
      default:
        return;
    }
  }

  // ---------- footer ----------

  /// The turn's own thread, when it is not the one on screen. The label is the
  /// same one the desktop app's strip carries, because the two front-ends say
  /// the same thing about the same situation: the running turn owns the
  /// conversation it started in, and this is where that conversation is named
  /// and how the reader gets back to it.
  function setRun(run) {
    runThread = run || null;
    const away = Boolean(runThread);
    runStrip.hidden = !away;
    if (away) {
      const label = runThread.title || t("ui.anotherThread", "another thread");
      const text = runThread.running
        ? t("ui.aTurnIsRunningIn", "A turn is running in “{value0}”", { value0: label })
        : t("ui.aTurnFinishedIn", "A turn finished in “{value0}”", { value0: label });
      runStripText.textContent = text;
      runStrip.title = t("ui.open", "Open “{value0}”", { value0: label });
      runOpenButton.title = t("ui.open", "Open “{value0}”", { value0: label });
      runOpenButton.setAttribute("aria-label", t("ui.open", "Open “{value0}”", { value0: label }));
      runStrip.setAttribute("aria-label", t("ui.openIt", "{value0}. Open it.", { value0: text }));
    } else {
      runStrip.removeAttribute("aria-label");
      runStrip.title = "";
    }
    paintRunningChrome();
    paintQueue();
    paintLiveChanges();
    updateElapsed();
    // The corner follows: a message typed here while the run is in another
    // thread has nowhere on screen to be answered, so the panel offers Stop
    // alone — the host refuses the send in the same words the desktop app does.
    updateSendState();
  }

  /// Whether the run is writing into a thread other than the one on screen.
  function runAway() {
    return Boolean(runThread);
  }

  function setStatus(text, isBusy, queuedCount, queue, behavior, keyBehavior) {
    const wasBusy = busy;
    busy = Boolean(isBusy);
    paintRunningChrome();
    if (behavior === "steer" || behavior === "queue") followUpBehavior = behavior;
    if (keyBehavior === "enter" || keyBehavior === "mod-enter-multiline" || keyBehavior === "mod-enter") {
      sendKey = keyBehavior;
    }
    queued = queuedCount || 0;
    queuedMessages = Array.isArray(queue) ? queue : [];
    const phases = {
      "Idle": () => t("extension.Idle", "Idle"),
      "Thinking\u2026": () => t("extension.Thinking", "Thinking…"),
      "Writing\u2026": () => t("extension.Writing", "Writing…"),
      "Waiting for approval\u2026": () => t("extension.WaitingForApproval", "Waiting for approval…"),
      "Waiting for your answer\u2026": () => t("extension.WaitingForYourAnswer", "Waiting for your answer…"),
      "Done": () => t("extension.Done", "Done"),
    };
    if (phases[text]) text = phases[text]();
    const running = /^Running (.+)…$/.exec(text);
    if (running) text = t("extension.RunningTool", "Running {tool}…", { tool: running[1] });
    const retry = /^Retrying \((\d+)\/(\d+)\)(?: in (\d+)s)?…$/.exec(text);
    if (retry) text = retry[3]
      ? t("extension.RetryingAttemptMaxInSecondsS", "Retrying ({attempt}/{max}) in {seconds}s…", { attempt: retry[1], max: retry[2], seconds: retry[3] })
      : t("extension.RetryingAttemptMax", "Retrying ({attempt}/{max})…", { attempt: retry[1], max: retry[2] });
    const label = queued > 0 ? t("surface.QueuedCount", "{text} · {count} queued", { text, count: queued }) : text;
    // The phase is only worth a line while there is one: the TUI reserves its
    // status row for a running turn too, and an idle panel says nothing rather
    // than sitting on a dot that reads as a button.
    statusLabel.hidden = !busy && queued === 0;
    statusLabel.textContent = label;
    statusLabel.classList.toggle("busy", busy);
    statusLabel.title = busy ? t("ui.oxideIsWorking", "Oxide is working") : t("ui.readyForTheNextMessage", "Ready for the next message");
    if (busy) {
      statusLabel.hidden = true;
      stopButton.title = `${t("composer.stopHint", "Stop the running turn")} (Esc)${label ? ` · ${label}` : ""}`;
      stopButton.setAttribute("aria-label", stopButton.title);
    }
    updateElapsed(wasBusy && !busy);
    updateSendState();
    paintLiveChanges();
  }

  function paintRunningChrome() {
    document.body.classList.toggle("running", busy && !runAway());
  }

  /// A running turn reports its total after the latest output; completion
  /// removes the tail status, as DeepSeek Harness does.
  function updateElapsed(finished = false) {
    if (!busy) {
      clearInterval(elapsedTimer);
      elapsedTimer = 0;
      if (finished && startedAt) finishedElapsed = Math.max(0, Date.now() - startedAt);
      runTime.hidden = true;
      runTime.classList.remove("active");
      return;
    }
    if (!startedAt || finishedElapsed) {
      startedAt = Date.now();
      finishedElapsed = 0;
      clockSession = currentSession;
      clockFolder = currentFolder;
    }
    runTime.hidden = runAway();
    runTime.classList.toggle("active", !runTime.hidden);
    if (!runTime.hidden && transcript.lastElementChild !== runTime) {
      runTime.remove();
      transcript.appendChild(runTime);
    }
    runTimeText.textContent = t("ui.workingFor", "Working for {value0}", { value0: workingDuration(Date.now() - startedAt) });
    if (!elapsedTimer) elapsedTimer = setInterval(updateElapsed, 500);
  }

  function workingDuration(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  }

  /// The footer the extension host composes: compact controls in the composer's
  /// own toolbar, the checkout and the branch it is on the bar above the box, and
  /// the usage line and context gauge beside the action that sends. Everything is
  /// a string by the time it gets here, so this function only paints.
  function setFooter(footer) {
    if (!footer) return;
    const focusedTool = [...metaBox.children].find((chip) => chip.contains(document.activeElement))?.dataset.control;
    metaBox.innerHTML = "";
    modelSettings.innerHTML = "";
    const chips = footer.chips || [];
    const model = chips.find((chip) => chip.id === "model");
    const reasoning = chips.find((chip) => chip.id === "reasoning");
    if (model) {
      const effort = reasoning?.value || (reasoning ? String(reasoning.label).replace(/^thinking:\s*/, "").replace(/^./, (c) => c.toUpperCase()) : "");
      const value = [model.value || String(model.label).replace(/^model:\s*/, "").split(" · ")[0], effort].filter(Boolean).join(" · ");
      modelSettings.appendChild(chipNode(`${model.label}${effort ? ` · ${effort}` : ""}`, "reasoning", model.title, value));
    }
    for (const chip of chips.filter((entry) => entry.id !== "model" && entry.id !== "reasoning")) {
      metaBox.appendChild(chipNode(chip.label, chip.id, chip.title, chip.value, chip.active));
    }
    if (focusedTool && composerTools.open) [...metaBox.children].find((chip) => chip.dataset.control === focusedTool)?.focus();
    syncSettingDropdown();
    const info = footer.info || "";
    branchLabel.textContent = info;
    branchLabel.title = info ? t("ui.currentBranch", "Current branch: {value0}", { value0: info }) : "";
    branchWrap.hidden = !info;
    // The checkout the chat runs in is a fact of the folder like the branch, so
    // it is read on the bar above the box rather than as one of the message's
    // own controls: it names the worktree only while a thread writes to a copy,
    // and wears the accent then so the row says which copy at a glance.
    const worktree = footer.worktree || { name: "", title: "" };
    worktreeName.textContent = worktree.name || "";
    worktreeName.hidden = !worktree.name;
    worktreeButton.hidden = !currentFolder;
    worktreeButton.classList.toggle("active", Boolean(worktree.name));
    const worktreeLabel = worktree.name ? t("ui.worktree", "worktree: {value0}", { value0: worktree.name }) : t("composer.worktree", "Worktree");
    worktreeButton.setAttribute("aria-label", worktreeLabel);
    worktreeButton.title = worktree.title ? `${worktreeLabel}\n${worktree.title}` : worktreeLabel;
    const percent = typeof footer.percent === "number" ? footer.percent : null;
    usageText.textContent = percent === null ? "—" : `${percent}%`;
    usageText.title = footer.usageTitle || footer.usage || "";
    usageText.setAttribute("tabindex", "0");
    usageText.setAttribute("aria-label", footer.usage ? t("surface.UsageValue", "Usage: {value}", { value: footer.usage }) : t("ui.noUsageReported", "No usage reported"));
    usageRow.title = footer.usageTitle || footer.usage || "";
    usageRow.hidden = true;
    $("context-percent").textContent = percent === null ? "" : `${Math.round(Math.max(0, Math.min(100, percent)))}%`;
    $("context-percent").hidden = percent === null;
    gauge.hidden = !footer.usage && percent === null;
    gauge.dataset.level = footer.level || "ok";
    gauge.title = footer.usageTitle || footer.usage || (percent === null ? t("ui.noUsageReported", "No usage reported") : t("ui.ofTheContextWindowUsed", "{value0}% of the context window used", { value0: percent }));
    gauge.setAttribute("aria-label", t("surface.UsageValue", "Usage: {value}", { value: gauge.title }));
    const length = 2 * Math.PI * (Number(gaugeFill.getAttribute("r")) || 12.25);
    const spent = percent === null ? 0 : Math.max(0, Math.min(percent, 100));
    gaugeFill.setAttribute("stroke-dasharray", `${(length * spent / 100).toFixed(2)} ${length.toFixed(2)}`);
  }

  /// Model and reasoning keep visible values beside the action button.
  function chipNode(label, control, title, displayValue, active) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "meta-chip";
    el.dataset.control = control;
    if (control === "access") {
      const trusted = active ?? (label === "access: trusted");
      el.classList.toggle("active", trusted);
      el.setAttribute("aria-pressed", String(trusted));
    }
    el.setAttribute("aria-label", control === "access" ? t("composer.trust", "Project access") : control === "agent" ? t("dialog.agents.title", "Agents") : String(label));
    if (control === "model" || control === "reasoning") {
      el.classList.add("setting-chip");
      const value = document.createElement("span");
      value.className = "setting-value";
      const name = String(label).replace(/^(model|thinking):\s*/, "").split(" · ")[0];
      value.textContent = displayValue ?? (control === "reasoning" ? name.charAt(0).toUpperCase() + name.slice(1) : name);
      el.appendChild(value);
      const caret = document.createElement("span");
      caret.className = "control-icon selector-caret";
      caret.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4.5 6.5 3.5 3.5 3.5-3.5"/></svg>';
      el.appendChild(caret);
      el.setAttribute("aria-haspopup", "dialog");
      el.setAttribute("aria-controls", "dialog");
      el.setAttribute("aria-expanded", "false");
    } else {
      const icon = document.createElement("span");
      icon.className = "control-icon";
      icon.innerHTML = CONTROL_ICONS[control] || CONTROL_ICONS.model;
      el.appendChild(icon);
      const text = document.createElement("span");
      text.className = "tool-option-label";
      text.textContent = control === "access" ? t("composer.trust", "Project access") : control === "agent" ? t("dialog.agents.title", "Agents") : label;
      el.appendChild(text);
    }
    const name = control === "access" ? t("composer.trust", "Project access") : control === "agent" ? t("dialog.agents.title", "Agents") : label;
    el.title = title ? `${name === label ? label : `${name}\n${label}`}\n${title}` : t("surface.ClickToChange", "{name} — click to change", { name });
    return el;
  }

  function setChips(next, nextAttachments) {
    chips = next || [];
    attachments = nextAttachments || [];
    chipBox.innerHTML = "";
    chipBox.hidden = chips.length + attachments.length === 0;
    const live = new Set(attachments.map((attachment) => String(attachment.id)));
    for (const key of [...thumbnails.keys()]) {
      if (!live.has(key)) thumbnails.delete(key);
    }
    for (const key of [...thumbnailNodes.keys()]) {
      if (!live.has(key)) thumbnailNodes.delete(key);
    }
    for (const attachment of attachments) chipBox.appendChild(attachmentNode(attachment));
    for (const chip of chips) chipBox.appendChild(contextNode(chip));
    if (chips.length + attachments.length > 1) {
      const clear = document.createElement("button");
      clear.type = "button";
      clear.className = "chip-clear";
      clear.textContent = t("ui.clear", "Clear");
      clear.title = t("ui.removeEverythingPending", "Remove everything pending");
      clear.addEventListener("click", () => vscode.postMessage({ k: "clearChips" }));
      chipBox.appendChild(clear);
    }
    updateSendState();
  }

  /// Thumbnails already being drawn, by attachment id, so a burst of repaints
  /// is still one decode rather than one per paint.
  const pending = new Set();

  /// The thumbnail a chip paints, by attachment id. The box is rebuilt with
  /// every state message, and a photo-sized preview decoded over and over is
  /// what an out-of-memory crash looks like: the first paint shows what it was
  /// handed while a chip-sized copy is drawn in the background, and every paint
  /// after that uses the small copy.
  function thumbnailFor(attachment) {
    const key = String(attachment.id);
    const cached = thumbnails.get(key);
    if (cached) return cached;
    if (attachment.preview && !pending.has(key)) {
      pending.add(key);
      void downscaleThumbnail(key, attachment.preview);
    }
    return attachment.preview || "";
  }

  async function downscaleThumbnail(key, preview) {
    try {
      const image = await loadImage(preview);
      const longest = Math.max(image.width, image.height);
      if (!longest) return;
      const scale = longest > THUMBNAIL_EDGE ? THUMBNAIL_EDGE / longest : 1;
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      const small = canvas.toDataURL("image/png");
      if (!small || !small.startsWith("data:image/")) return;
      thumbnails.set(key, small);
      const node = thumbnailNodes.get(key);
      if (node) node.src = small;
    } catch (error) {
      // A preview the canvas cannot draw stays as it came.
    } finally {
      pending.delete(key);
    }
  }

  /// An image, a PDF or a text file the next message will carry: a thumbnail
  /// where the host could send one, a glyph and the size where it could not. An
  /// image's thumbnail opens the full-size one — the panel is narrow and the
  /// chip is small, so the copy on it is not much of a look at what is being
  /// sent.
  function attachmentNode(attachment) {
    const el = document.createElement("div");
    el.className = "chip attachment";
    if (attachment.kind === "image" && attachment.preview) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "chip-open";
      open.title = t("ui.openTheFullSizeImage", "Open the full-size image");
      open.setAttribute("aria-label", t("common.openNamed", "Open {value0}", { value0: attachment.label || "the image" }));
      const image = document.createElement("img");
      image.src = thumbnailFor(attachment);
      image.alt = attachment.label;
      thumbnailNodes.set(String(attachment.id), image);
      open.appendChild(image);
      open.addEventListener("click", () => openImage(attachment.preview, attachment.label));
      el.appendChild(open);
    } else {
      const glyph = document.createElement("span");
      glyph.className = "chip-glyph";
      glyph.textContent = attachment.kind === "image" ? "▣" : "▤";
      el.appendChild(glyph);
    }
    const text = document.createElement("span");
    text.className = "chip-text";
    const name = document.createElement("span");
    name.className = "chip-name";
    name.textContent = attachment.label;
    const detail = document.createElement("span");
    detail.className = "chip-detail";
    detail.textContent = attachment.detail || "";
    text.append(name, detail);
    el.append(text, removeNode(attachment));
    el.title = `${attachment.label}${attachment.detail ? ` · ${attachment.detail}` : ""}`;
    return el;
  }

  /// A chip in the strip above the composer. The file the editor has open is
  /// dashed rather than solid and carries its own glyph: it is tracked, not
  /// attached, and it comes back when another file is opened.
  function contextNode(chip) {
    const el = document.createElement("div");
    el.className = chip.auto ? "chip context auto" : "chip context";
    const glyph = document.createElement("span");
    glyph.className = "chip-glyph";
    glyph.textContent = chip.auto ? "✎" : "❮❯";
    const name = document.createElement("span");
    name.className = "chip-name";
    name.textContent = chip.label;
    el.append(glyph, name, removeNode(chip));
    // The label and the tooltip say the same thing: a chip that says which lines
    // it holds is only readable if the words around it say so too.
    const what = chip.detail
      ? chip.detail
      : chip.auto
        ? t("surface.theFileYouAreEditingSentWithTheNextMessage", "the file you are editing, sent with the next message")
        : t("surface.inlinedIntoTheNextMessage", "inlined into the next message");
    el.title = `${chip.label} — ${what}`;
    el.setAttribute("aria-label", el.title);
    return el;
  }

  function removeNode(chip) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "chip-remove";
    remove.textContent = "✕";
    remove.title = chip.auto
      ? t("surface.takeThisFileOutOfTheNextMessage", "Take this file out of the next message")
      : t("surface.removeFromTheNextMessage", "Remove from the next message");
    remove.addEventListener("click", () => vscode.postMessage({ k: "removeChip", id: chip.id }));
    return remove;
  }

  /// What the composer is holding of its own. The chip for the file the editor
  /// has open rides along with whatever is sent, but it is not something to
  /// send on its own, so an empty box that only carries it stays empty.
  function pendingCount() {
    return attachments.length + chips.filter((chip) => !chip.auto).length;
  }

  /// The corner of the composer holds one action rather than two buttons side by
  /// side: while a turn runs with nothing to say it is Stop, and the moment the
  /// box holds something it is Send — which the host queues for after the turn,
  /// since the CLI is asked for a follow-up turn rather than steering the one in
  /// flight. The desktop app swaps the same two the same way, so the button the
  /// reader is aiming at does not move as the box is typed into.
  /// The Queue/Steer choice: the way a message typed while a turn runs is
  /// delivered. It is the corner's own action rather than a bar over the
  /// composer — the queued messages themselves are the list above the box — and
  /// the choice is saved by the host, so the tooltip here always names what
  /// `Enter` will do. A run in another thread is reached by opening it; this
  /// corner refuses to send into it instead.
  const lastInputs = new Map();
  const inputHistoryKey = () => JSON.stringify([currentFolder, currentSession]);
  let recall = null;

  function recallPrompt(step) {
    if (!input.value && step === 1) {
      const prompts = [];
      for (const { item } of entries.values()) {
        if (item.kind === "user" && item.text?.trim()) prompts.push(item.text);
      }
      const latest = lastInputs.get(inputHistoryKey());
      if (latest?.trim() && latest !== prompts.at(-1)) prompts.push(latest);
      if (!prompts.length) return false;
      recall = { prompts: prompts.reverse(), index: -1 };
    }
    if (!recall) return false;
    const { prompts, index } = recall;
    if (index >= 0 && (input.value !== prompts[index] ||
        input.selectionStart !== input.value.length || input.selectionEnd !== input.value.length)) {
      recall = null;
      return false;
    }
    const next = Math.min(index + step, prompts.length - 1);
    if (next === index) return true;
    recall.index = next;
    input.value = prompts[next] ?? "";
    if (next < 0) recall = null;
    input.setSelectionRange(input.value.length, input.value.length);
    resizeInput();
    updateSendState();
    schedulePersist();
    return true;
  }

  /// Each conversation's composer, as the desktop app keeps one per tab: what
  /// was typed, where the caret was, its undo history and how far the
  /// transcript was read. The conversation on screen is the live box; the
  /// others wait here, and `setState` keeps their text through a webview that
  /// is rebuilt (moved to the other side bar, or reloaded).
  const DRAFT_LIMIT = 20;
  const drafts = new Map(
    (Array.isArray(vscode.getState?.()?.drafts) ? vscode.getState().drafts : []).filter(
      (entry) => Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1]?.text === "string",
    ),
  );

  function captureDraft(key) {
    const text = input.value;
    const scroll = { top: transcript.scrollTop, follow: transcript.followLatest !== false };
    drafts.delete(key);
    if (!text && scroll.follow) return;
    drafts.set(key, {
      text,
      start: input.selectionStart ?? text.length,
      end: input.selectionEnd ?? text.length,
      undo: input.captureHistory?.(),
      scroll,
    });
    while (drafts.size > DRAFT_LIMIT) drafts.delete(drafts.keys().next().value);
  }

  /// Puts the conversation's own draft in the box and answers where its
  /// transcript was left, or `null` to follow the latest message. The caret is
  /// recorded rather than placed, so a repaint never takes the selection away
  /// from wherever the reader is.
  function restoreDraft(key) {
    recall = null;
    const saved = drafts.get(key);
    drafts.delete(key);
    input.value = saved?.text || "";
    input.restoreHistory?.(saved?.undo);
    if (saved?.text) {
      input.selectionStart = saved.start;
      input.selectionEnd = saved.end;
    }
    resizeInput();
    updateSendState();
    return saved?.scroll || null;
  }

  let persistTimer = 0;
  function persistDrafts() {
    clearTimeout(persistTimer);
    persistTimer = 0;
    const all = new Map(drafts);
    const live = inputHistoryKey();
    if (input.value) all.set(live, { text: input.value, start: input.selectionStart, end: input.selectionEnd });
    else all.delete(live);
    vscode.setState?.({
      ...(vscode.getState?.() || {}),
      drafts: [...all]
        .filter(([, draft]) => draft.text)
        .map(([key, draft]) => [key, { text: draft.text, start: draft.start, end: draft.end }]),
    });
  }
  function schedulePersist() {
    if (!persistTimer) persistTimer = setTimeout(persistDrafts, 300);
  }

  function updateSendState() {
    const hasText = Boolean(input.value.trim()) || pendingCount() > 0;
    composer.classList.toggle("filled", hasText);
    // The corner's own actions belong to the thread this composer is showing. A
    // turn running in another thread is not this transcript's, so a message
    // typed here would be steered into that run and its reply would land in a
    // conversation that is not on screen: the corner offers Stop alone until the
    // reader is back in it (the strip above is the way there), and the typed text
    // is kept rather than sent. The host refuses the send in the same words.
    const here = !runAway();
    sendButton.disabled = !hasText;
    sendButton.hidden = busy && (!hasText || !here);
    stopButton.hidden = !busy || (hasText && here);
    sendButton.title = busy
      ? followUpBehavior === "steer"
        ? t("composer.steer", "Steer")
        : t("composer.queue", "Queue")
      : t("composer.send", "Send");
    sendButton.setAttribute("aria-label", busy
      ? followUpBehavior === "steer" ? t("composer.steer", "Steer") : t("composer.queue", "Queue")
      : t("composer.send", "Send"));
    for (const button of [sendButton, stopButton]) {
      button.dataset.level = busy ? "busy" : "info";
      button.setAttribute("aria-description", statusLabel.textContent || t("composer.ready", "Ready"));
    }
  }

  const queueMenu = $("queue-menu");
  let queueMenuTrigger = null;

  function closeQueueMenu() {
    if (queueMenuTrigger) queueMenuTrigger.setAttribute("aria-expanded", "false");
    queueMenuTrigger = null;
    queueMenu.hidden = true;
    queueMenu.innerHTML = "";
  }

  function openQueueMenu(trigger, index) {
    const menu = queueMenu;
    if (queueMenuTrigger === trigger && !menu.hidden) {
      closeQueueMenu();
      return;
    }
    closeQueueMenu();
    queueMenuTrigger = trigger;
    trigger.setAttribute("aria-expanded", "true");
    for (const [action, label, direction] of [
      ["move", t("composer.moveUp", "Move up"), -1],
      ["move", t("composer.moveDown", "Move down"), 1],
      ["edit", t("composer.edit", "Edit"), 0],
      ["behavior", followUpBehavior === "queue" ? t("composer.useSteer", "Use Steer for new messages") : t("composer.useQueue", "Use Queue for new messages"), 0],
    ]) {
      const button = document.createElement("button");
      button.type = "button";
      button.setAttribute("role", "menuitem");
      button.textContent = label;
      button.dataset.action = action;
      button.dataset.index = String(action === "behavior" ? -1 : index);
      button.dataset.direction = String(direction);
      button.disabled = action === "move" && (index + direction < 0 || index + direction >= queuedMessages.length);
      menu.appendChild(button);
    }
    menu.hidden = false;
    const rect = trigger.getBoundingClientRect();
    const width = menu.offsetWidth || 176;
    const height = menu.offsetHeight || 132;
    menu.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`;
    menu.style.top = `${rect.top - height >= 8 ? rect.top - height - 4 : rect.bottom + 4}px`;
    queueOptions()[0]?.focus();
  }

  function queueOptions() {
    return [...queueMenu.children].filter((button) => !button.disabled);
  }

  queueMenu.addEventListener("keydown", (event) => {
    if (!queueMenuTrigger || event.isComposing) return;
    if (event.key === "Tab") {
      queueMenuTrigger.focus();
      closeQueueMenu();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const options = queueOptions();
    const index = options.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % options.length,
      ArrowUp: index <= 0 ? options.length - 1 : index - 1,
      Home: 0,
      End: options.length - 1,
    }[event.key];
    event.preventDefault();
    options[next]?.focus();
  });

  document.addEventListener("keydown", (event) => {
    if (!queueMenuTrigger || event.key !== "Escape" || event.isComposing ||
        event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    queueMenuTrigger.focus();
    closeQueueMenu();
  }, true);
  document.addEventListener("click", (event) => {
    if (queueMenuTrigger && !queueMenuTrigger.contains(event.target) && !queueMenu.contains(event.target)) closeQueueMenu();
  });

  let draggedQueueIndex = -1;
  let paintedQueue = null;
  function paintQueue() {
    // Preserve the active menu or drag across status updates with the same queue.
    const key = JSON.stringify([currentFolder, currentSession, paintedLanguage, runAway(), followUpBehavior, queuedMessages]);
    if (key === paintedQueue) return;
    paintedQueue = key;
    draggedQueueIndex = -1;
    closeQueueMenu();
    queueBox.innerHTML = "";
    queueBox.hidden = queuedMessages.length === 0 || runAway();
    for (const message of queuedMessages) {
      const row = document.createElement("div");
      row.className = "queued-message";
      row.draggable = queuedMessages.length > 1;
      row.dataset.index = String(message.index);
      const mark = document.createElement("span");
      mark.className = "queued-message-mark";
      mark.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 7h10M7 12h7M7 17h5M3.5 6.5v11M1.5 15.5l2 2 2-2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      const text = document.createElement("span");
      text.className = "queued-message-text";
      text.textContent = message.text || t("composer.attachment", "Attachment");
      if (message.attachmentCount) text.title = t("ui.attachmentS", "{value0} attachment(s)", { value0: message.attachmentCount });
      const actions = document.createElement("span");
      actions.className = "queued-message-actions";
      for (const [action, label, direction, icon] of [
        ["steer", t("composer.steer", "Steer"), 0, '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4v2.5A3.5 3.5 0 0 0 5.5 10H14m-3-3 3 3-3 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>'],
        ["delete", t("common.delete", "Delete"), 0, TRASH_ICON],
      ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = `queued-${action}`;
        button.title = label;
        button.setAttribute("aria-label", label);
        button.innerHTML = action === "steer" ? `${icon}<span>${label}</span>` : icon;
        button.dataset.action = action;
        button.dataset.index = String(message.index);
        button.dataset.direction = String(direction);
        actions.appendChild(button);
      }
      const more = document.createElement("button");
      more.type = "button";
      more.className = "queued-more";
      more.dataset.menu = String(message.index);
      more.title = t("ui.moreQueuedMessageActions", "More queued-message actions");
      more.setAttribute("aria-label", more.title);
      more.setAttribute("aria-haspopup", "menu");
      more.setAttribute("aria-expanded", "false");
      more.setAttribute("aria-controls", "queue-menu");
      more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h.01M12 12h.01M19 12h.01" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
      actions.appendChild(more);
      row.append(mark, text, actions);
      queueBox.appendChild(row);
    }
  }

  // ---------- dialogs ----------

  /// The icons a dialog's own rows need: the power switch beside a server and
  /// the pin and archive actions on a thread, neither of which a character renders the
  /// same way everywhere. The header's Recheck and Close come from the shell,
  /// and every other row is words.
  const POWER_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M18.36 6.64a9 9 0 1 1-12.73 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M12 2v10" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const TRASH_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const PIN_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="m14 4 6 6-3 1-4 4-1 5-3-6-5-3 5-1 4-4Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const ARCHIVE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M4 8h16M5 8v11h14V8M3 4h18v4H3ZM9 12h6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const PLUS_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const CLOSE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const DIALOG_ICONS = { power: POWER_ICON, pin: PIN_ICON, archive: ARCHIVE_ICON, plus: PLUS_ICON, close: CLOSE_ICON };

  /// The change card's own glyph: a split view with a file on each side, which
  /// is what a click there opens. It is drawn in the card's header beside the
  /// listing's name, so the whole-turn action reads as the header itself.
  const CHANGES_ICON =
    '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.5 9.5h7M12 6v7M8.5 16.5h7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const UNDO_ICON =
    '<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path d="m9 4-5 5 5 5M4 9h10a6 6 0 0 1 0 12h-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CARET_ICON =
    '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true"><path d="M5.5 8.6 12 14.8l6.5-6.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  /// The box's own ✕ appears once there is something to clear: it is the field's
  /// affordance rather than the host's, so it is the field it reads.
  function syncSearchClear() {
    dialogSearchClear.hidden = !dialogSearchInput.value;
  }

  /// The dialog the host composes (`src/core/dialogs.ts`): the MCP server list
  /// and the session history, painted here rather than in a QuickPick — which
  /// takes over the window, hides the transcript the listing is about, and
  /// cannot be answered while a turn streams. It is one element either way
  /// (`#dialog` sits under the header, ahead of the transcript, in the panel's
  /// own flow) and the host says which end it belongs near: `.pin-footer` moves
  /// the same complete card above the footer with CSS `order`, so the MCP list
  /// grows near the composer block where `/mcp` was typed while session history
  /// remains near the header it describes. A row arrives with the action it
  /// posts, so the view decides nothing about what a click means.
  ///
  /// Two fields are the head's: the count beside the title — how many rows the
  /// listing holds, which is a number a narrow pane cannot read off a scrollbar
  /// and what a search narrows — and whether the listing carries a search box.
  /// Only the host knows whether filtering is worth offering, and only it has
  /// the rows the filter applies to, so the box asks it and the answer comes
  /// back as a whole new dialog.
  function setDialog(dialog) {
    const wasDropdown = dialogBox.classList.contains("settings-dropdown");
    const previousKind = dialogBox.dataset.kind;
    const opening = dialogBox.hidden || previousKind !== dialog?.kind;
    if (!dialog || (dialog.kind !== "model" && dialog.kind !== "reasoning")) {
      dialogBox.style.right = "";
      dialogBox.style.bottom = "";
      dialogBox.style.maxHeight = "";
    }
    dialogList.innerHTML = "";
    // The header's own button is the same state: it says whether the history is
    // on screen, so the two can never disagree about which click closes it.
    historyButton.setAttribute("aria-expanded", dialog && dialog.kind === "sessions" ? "true" : "false");
    $("approvals").setAttribute("aria-expanded", String(dialog?.kind === "permissions"));
    if (!dialog) {
      // The class is dropped with it: a hidden element's siblings would still be
      // ordered around it, and the next listing says which end it wants.
      dialogBox.classList.remove("pin-footer");
      dialogBox.hidden = true;
      dialogSearch.hidden = true;
      dialogSearchInput.value = "";
      syncSearchClear();
      dialogBox.classList.remove("settings-dropdown");
      syncSettingDropdown();
      if (wasDropdown) settingControl(previousKind)?.focus();
      return;
    }
    dialogBox.classList.toggle("pin-footer", dialog.pin === "footer");
    dialogBox.dataset.kind = dialog.kind || "";
    const dropdown = dialog.kind === "model" || dialog.kind === "reasoning";
    dialogBox.classList.toggle("settings-dropdown", dropdown);
    if (dropdown) dialogBox.setAttribute("role", "dialog");
    else dialogBox.removeAttribute("role");
    dialogTitle.textContent = dialog.title || "";
    const count = dialog.count || 0;
    dialogCount.textContent = count ? String(count) : "";
    dialogCount.hidden = !count;
    // The box is the host's, not a filter the view keeps: it is shown when the
    // host says the listing can be filtered, and put back to the filter that
    // listing was composed with — unless the caret is in it, since a repaint
    // under a reader who is typing would take the text away from them.
    dialogSearch.hidden = dialog.search !== true;
    dialogSearchInput.placeholder = dialog.searchPlaceholder || t("dialog.sessions.search", "Search sessions…");
    if (dialog.search === true && document.activeElement !== dialogSearchInput) {
      dialogSearchInput.value = dialog.query || "";
    }
    syncSearchClear();
    dialogSub.textContent = dialog.subtitle || "";
    dialogSub.hidden = dropdown || !dialog.subtitle;
    dialogNote.textContent = dialog.note || "";
    dialogNote.hidden = !dialog.note;
    if (dialog.kind === "reasoning") renderReasoningSlider(dialog);
    else for (const entry of dialog.rows || []) dialogList.appendChild(dialogRow(entry));
    // The button is an icon with the host's words for a tooltip and for a
    // screen reader, so the shell's own markup is left alone.
    dialogRefresh.hidden = !dialog.refreshLabel;
    dialogRefresh.title = dialog.refreshLabel || t("ui.recheck", "Recheck");
    dialogRefresh.setAttribute("aria-label", dialogRefresh.title);
    dialogRefresh.dataset.action = dialog.refreshAction || "";
    dialogBox.hidden = false;
    syncSettingDropdown();
    if (dropdown && opening) {
      const current = [...dialogList.children].find((row) => row.classList.contains("current"));
      (dialog.kind === "reasoning" ? dialogList.querySelector(".effort-slider") : dialog.search ? dialogSearchInput : current || dialogList.children[0] || dialogClose)?.focus();
    }
  }

  function renderReasoningSlider(dialog) {
    const rows = dialog.rows || [];
    if (!rows.length) return;
    let selected = Math.max(0, rows.findIndex((row) => row.current));
    let saved = selected;
    let dragging = false;
    const head = document.createElement("div");
    head.className = "effort-head";
    const icon = document.createElement("span");
    icon.className = "effort-icon";
    icon.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M13 2 5 13h6l-1 9 9-12h-6z" fill="currentColor"/></svg>';
    const title = document.createElement("div");
    title.className = "effort-title";
    const name = document.createElement("span");
    name.className = "effort-name";
    const model = document.createElement("button");
    model.type = "button";
    model.className = "effort-model";
    model.textContent = `${settingControl("reasoning")?.querySelector(".setting-value")?.textContent?.split(" · ")[0] || t("composer.model", "Model")} ›`;
    model.setAttribute("aria-label", t("ui.switchModel", "Switch model"));
    model.addEventListener("click", () => vscode.postMessage({ k: "control", control: "model" }));
    title.append(name, model);
    const reset = document.createElement("button");
    reset.type = "button";
    reset.className = "effort-reset";
    reset.title = t("dialog.modelMenu.reset", "Reset to Auto");
    reset.setAttribute("aria-label", reset.title);
    reset.innerHTML = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M4 5v5h5M4 10a8 8 0 1 1 1 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    head.append(icon, title, reset);
    const slider = document.createElement("div");
    slider.className = "effort-slider";
    slider.tabIndex = 0;
    slider.setAttribute("role", "slider");
    slider.setAttribute("aria-label", dialog.title);
    slider.setAttribute("aria-valuemin", "0");
    slider.setAttribute("aria-valuemax", String(rows.length - 1));
    const track = document.createElement("span");
    track.className = "effort-track";
    const fill = document.createElement("span");
    fill.className = "effort-fill";
    track.appendChild(fill);
    const knob = document.createElement("span");
    knob.className = "effort-knob";
    slider.append(track, knob);
    const stops = rows.map((row, index) => {
      const stop = document.createElement("span");
      stop.className = "effort-stop";
      stop.title = row.label;
      const fraction = rows.length > 1 ? index / (rows.length - 1) : 0;
      stop.style.left = `calc(14px + ${fraction * 100}% - ${fraction * 28}px)`;
      slider.appendChild(stop);
      return stop;
    });
    const paint = () => {
      const fraction = rows.length > 1 ? selected / (rows.length - 1) : 0;
      name.textContent = rows[selected].label;
      slider.setAttribute("aria-valuenow", String(selected));
      slider.setAttribute("aria-valuetext", rows[selected].label);
      knob.style.left = `calc(${fraction * 100}% - ${fraction * 28}px)`;
      fill.style.width = `calc(14px + ${fraction * 100}% - ${fraction * 28}px)`;
      stops.forEach((stop, index) => { stop.hidden = index === selected; });
      reset.disabled = rows[selected].value === "auto";
    };
    const commit = () => {
      if (selected === saved) return;
      saved = selected;
      vscode.postMessage({ k: "dialogAction", action: rows[selected].action, value: rows[selected].value });
    };
    const chooseAt = (x) => {
      const rect = slider.getBoundingClientRect();
      const fraction = Math.max(0, Math.min(1, (x - rect.left - 14) / Math.max(1, rect.width - 28)));
      selected = Math.round(fraction * (rows.length - 1));
      paint();
    };
    slider.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      slider.focus();
      dragging = true;
      slider.setPointerCapture?.(event.pointerId);
      chooseAt(event.clientX);
    });
    slider.addEventListener("pointermove", (event) => { if (dragging) chooseAt(event.clientX); });
    slider.addEventListener("pointerup", () => { if (dragging) { dragging = false; commit(); } });
    slider.addEventListener("pointercancel", () => { dragging = false; selected = saved; paint(); });
    slider.addEventListener("keydown", (event) => {
      const step = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[event.key];
      if (step) selected = Math.max(0, Math.min(rows.length - 1, selected + step));
      else if (event.key === "Home") selected = 0;
      else if (event.key === "End") selected = rows.length - 1;
      else return;
      event.preventDefault();
      event.stopPropagation();
      paint();
      commit();
    });
    reset.addEventListener("click", () => {
      const index = rows.findIndex((row) => row.value === "auto");
      if (index < 0) return;
      selected = index;
      paint();
      commit();
    });
    dialogList.append(head, slider);
    paint();
  }

  function settingControl(kind) {
    return (kind === "model" || kind === "reasoning") ? modelSettings.children[0] : undefined;
  }

  function syncSettingDropdown() {
    for (const chip of modelSettings.children) {
      chip.setAttribute("aria-expanded", String(!dialogBox.hidden && (dialogBox.dataset.kind === "model" || dialogBox.dataset.kind === "reasoning")));
    }
    if (dialogBox.hidden || !dialogBox.classList.contains("settings-dropdown")) return;
    const anchor = (settingControl(dialogBox.dataset.kind) || modelSettings).getBoundingClientRect();
    const width = dialogBox.getBoundingClientRect().width;
    const maxRight = Math.max(12, window.innerWidth - width - 12);
    dialogBox.style.right = `${Math.min(maxRight, Math.max(12, window.innerWidth - anchor.right))}px`;
    dialogBox.style.bottom = `${window.innerHeight - anchor.top + 8}px`;
    dialogBox.style.maxHeight = `${Math.max(80, Math.min(380, anchor.top - 20))}px`;
  }

  window.addEventListener("resize", syncSettingDropdown);
  // A dialog goes away when a reader presses anywhere else, the way its own
  // Close button does: nothing dims the panel behind it, so the press that
  // leaves it is the press that meant "not this". A press on a control that
  // opens one of these (`[data-control]`) is the control's own — it toggles the
  // picker, or replaces it with another — and closing here as well would undo
  // what the control just asked for.
  document.addEventListener("click", (event) => {
    if (dialogBox.hidden) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (dialogBox.contains(target) || target.closest("[data-control]")) return;
    closeDialog(false);
  });
  dialogBox.addEventListener("keydown", (event) => {
    if (!dialogBox.classList.contains("settings-dropdown")) return;
    if (event.key === "Tab") return closeDialog();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const rows = [...dialogList.children].filter((row) => row.dataset.action);
    const index = rows.indexOf(document.activeElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    rows[(index + step + rows.length) % rows.length]?.focus();
  });

  /// One row: what it is, what it resolves to underneath, a trailing status word
  /// where one applies, and a button for the rows that turn something over
  /// instead of opening it. The kind the host sent is the row's class, which is
  /// the only thing that tells a thread apart from a way out of the listing:
  /// both are buttons, and both say what they do in words.
  function dialogRow(entry) {
    const el = document.createElement(entry.action ? "button" : "div");
    el.className = entry.kind ? `dialog-row ${entry.kind}` : "dialog-row";
    // The thread the panel has open, marked by the host: the row keeps its place
    // in the list, and the mark is what says which one it is — so the listing
    // never loses the thread the header names.
    if (entry.current || entry.status === "Current") el.classList.add("current");
    if (entry.action) {
      el.type = "button";
      el.dataset.action = entry.action;
      el.dataset.value = entry.value;
      if (dialogBox.classList.contains("settings-dropdown")) {
        el.setAttribute("aria-pressed", String(entry.current || entry.status === "Current"));
      }
    }
    const main = document.createElement("div");
    main.className = "dialog-main";
    const label = document.createElement("div");
    label.className = "dialog-label";
    label.textContent = entry.label;
    main.appendChild(label);
    if (entry.detail) {
      const detail = document.createElement("div");
      detail.className = "dialog-detail";
      detail.textContent = entry.detail;
      main.appendChild(detail);
    }
    el.appendChild(main);
    if (entry.status) {
      const status = document.createElement("span");
      status.className = `dialog-status tone-${entry.tone || "muted"}`;
      status.textContent = entry.status;
      el.appendChild(status);
    }
    const actions = entry.buttons || (entry.button ? [{ label: entry.button, action: entry.buttonAction, icon: entry.icon }] : []);
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      // A button at the row's end is icon-only: it is sized for the glyph it
      // carries, and the words the host sent become its tooltip.
      button.className = action.icon ? `dialog-button icon-${action.icon}` : "dialog-button";
      button.dataset.action = action.action;
      button.dataset.value = entry.value;
      if (action.icon) {
        button.innerHTML = DIALOG_ICONS[action.icon] || "";
        button.classList.add(`tone-${entry.tone || "muted"}`);
      } else {
        button.textContent = action.label;
      }
      button.title = action.label;
      button.setAttribute("aria-label", action.label);
      el.appendChild(button);
    }
    el.title = entry.detail ? `${entry.label} — ${entry.detail}` : entry.label;
    return el;
  }

  /// Closing is the host's decision, so it hears about it too: the dialog is the
  /// controller's state, and whichever pane is attached next would otherwise
  /// paint it again.
  function closeDialog(restoreFocus = true) {
    // Outside clicks keep the keyboard where the reader moved it.
    if (!restoreFocus) dialogBox.classList.remove("settings-dropdown");
    setDialog(null);
    vscode.postMessage({ k: "dialogAction", action: "dialogClose", value: "" });
  }

  /// A click inside a dialog: the nearest element carrying an action posts it
  /// back — a row, or the power switch at its end. Nothing else dismisses the
  /// dialog, which is why the panel behind it stays readable: Close and Escape
  /// are how it goes away.
  dialogBox.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const action = target.closest("[data-action]");
    if (!action) return;
    vscode.postMessage({
      k: "dialogAction",
      action: action.dataset.action,
      value: action.dataset.value || "",
    });
  });

  dialogClose.addEventListener("click", () => closeDialog());

  /// The listing's search box. The rows are the host's, so every keystroke asks
  /// it for the listing that filter leaves rather than hiding rows here: the
  /// count beside the title and the note a search with no matches carries are
  /// the host's too, and a view that filtered its own rows would say something
  /// different from the one in the pane beside it.
  dialogSearchInput.addEventListener("input", () => {
    syncSearchClear();
    vscode.postMessage({ k: "dialogSearch", text: dialogSearchInput.value });
  });

  dialogSearchClear.addEventListener("click", () => {
    dialogSearchInput.value = "";
    syncSearchClear();
    dialogSearchInput.focus();
    vscode.postMessage({ k: "dialogSearch", text: "" });
  });

  // ---------- image preview ----------

  /// The full-size image behind a chip's thumbnail: a chip only has room for a
  /// 96px copy, so a click opens what the host actually sent.
  function openImage(preview, label) {
    if (!preview) return;
    imageReturnFocus = document.activeElement || null;
    imageViewImage.src = preview;
    imageViewImage.alt = label || t("ui.attachmentPreview", "Attachment preview");
    imageViewImage.title = label || t("ui.attachmentPreview", "Attachment preview");
    imageViewName.textContent = label || t("ui.attachmentPreview", "Attachment preview");
    imageView.hidden = false;
    imageViewClose.focus();
  }

  function closeImage() {
    if (imageView.hidden) return;
    imageView.hidden = true;
    const target = imageReturnFocus;
    imageReturnFocus = null;
    if (target && typeof target.focus === "function") target.focus();
  }

  imageViewClose.addEventListener("click", closeImage);

  imageView.addEventListener("click", (event) => {
    if (event.target === imageView) closeImage();
  });

  imageView.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    imageViewClose.focus();
  });

  // Escape closes the image, then the dialog.
  // The composer's own Escape (stop the running turn) is handled on the textarea.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!imageView.hidden) {
      closeImage();
      return;
    }
    if (!dialogBox.hidden) closeDialog();
  });

  // ---------- composer ----------

  /// The rendered composer starts one row tall and
  /// grows with the message, up to a point where scrolling takes over.
  const MAX_INPUT_HEIGHT = 200;

  function resizeInput() {
    input.style.height = "auto";
    input.style.height = `${Math.min(input.scrollHeight, MAX_INPUT_HEIGHT)}px`;
    input.style.overflowY = input.scrollHeight > MAX_INPUT_HEIGHT ? "auto" : "hidden";
  }

  function submit(opposite = false) {
    const text = input.value;
    if (!text.trim() && pendingCount() === 0) return;
    // The corner offers Stop alone while the run is in another thread, and Enter
    // is the same corner: the message stays in the box rather than being steered
    // into a run whose reply would land in a conversation that is not on screen.
    // It is not lost — the strip above is the way into that thread, and what is
    // typed here is still here when it is opened. The host refuses the same send
    // in the same words, for anything that reaches it another way.
    if (busy && runAway()) return;
    // Enter follows the saved behavior; Cmd/Ctrl+Enter inverts it for this
    // message without changing the preference, as Codex Desktop does.
    const defaultQueue = followUpBehavior === "queue";
    const queue = opposite ? !defaultQueue : defaultQueue;
    const mode = busy && !queue ? "steer" : "queue";
    recall = null;
    lastInputs.set(inputHistoryKey(), text);
    input.value = "";
    closeCompletion();
    resizeInput();
    updateSendState();
    schedulePersist();
    vscode.postMessage(busy ? { k: "send", text, mode } : { k: "send", text });
  }

  // ---------- `@path` completion and the `/` palette ----------

  /// The rows the host offered, the range of the value they replace, which row
  /// is highlighted, and the sequence number the answer belongs to. The host
  /// decides what is being completed and composes the rows (`core/at.ts` for a
  /// reference, `core/palette.ts` for a slash command); the view splices in the
  /// row that was taken and never reads a token itself, so a reference and a
  /// command both complete the way the terminal and the desktop app complete
  /// them. `kind` is what the answer was for: `path` rows replace an `@path`
  /// token, `command` rows replace the whole value with `/name`.
  let rows = [];
  let rowKind = "path";
  let rowStart = 0;
  let rowEnd = 0;
  let rowIndex = 0;
  let rowSeq = 0;

  function closeCompletion() {
    atBox.hidden = true;
    atBox.innerHTML = "";
    rows = [];
    rowIndex = 0;
    // Closing settles the question that was open, so an answer still on its way
    // (a walk of the project is not instant) cannot pop the list back up after
    // Escape, or over a box that has been sent and emptied.
    rowSeq += 1;
  }

  /// Asks the host what the composer is completing: a `/name` while a slash
  /// command is being typed, otherwise an `@path` the caret is sitting in.
  /// Nothing is asked of a value with neither, which is most of them.
  function requestCompletion() {
    if (input.value.startsWith("/")) {
      rowSeq += 1;
      vscode.postMessage({ k: "completePalette", text: input.value, caret: input.selectionStart || 0, seq: rowSeq });
      return;
    }
    if (input.value.indexOf("@") === -1) {
      closeCompletion();
      return;
    }
    rowSeq += 1;
    vscode.postMessage({
      k: "completeAt",
      text: input.value,
      caret: input.selectionStart || 0,
      seq: rowSeq,
    });
  }

  function rowNode(row, index) {
    return rowKind === "command" ? commandRowNode(row, index) : atRowNode(row, index);
  }

  function atRowNode(row, index) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = index === rowIndex ? "at-row selected" : "at-row";
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", index === rowIndex ? "true" : "false");
    el.title =
      row.kind === "folder"
        ? t("ui.aFolderInThisProject", "{value0} — a folder in this project", { value0: row.label })
        : t("surface.InlineFile", "{name} — inlined into the next message", { name: row.label });
    const glyph = document.createElement("span");
    glyph.className = "at-glyph";
    glyph.textContent = row.kind === "folder" ? "\u25b8" : "\u00b7";
    const name = document.createElement("span");
    name.className = "at-path";
    name.textContent = row.label;
    el.append(glyph, name);
    addRowHandlers(el, index);
    return el;
  }

  /// One row of the `/` palette: the name it inserts, the arguments it takes,
  /// what it does and where it came from. A skill is listed under its own name,
  /// with its description, so taking the row is what loads it.
  function commandRowNode(row, index) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = index === rowIndex ? "cmd-row selected" : "cmd-row";
    el.setAttribute("role", "option");
    el.setAttribute("aria-selected", index === rowIndex ? "true" : "false");
    el.title = `${row.insert.trim()} — ${row.description}`;
    const name = document.createElement("span");
    name.className = "cmd-name";
    name.textContent = `/${row.name}`;
    el.appendChild(name);
    if (row.arguments) {
      const args = document.createElement("span");
      args.className = "cmd-args";
      args.textContent = row.arguments;
      el.appendChild(args);
    }
    const description = document.createElement("span");
    description.className = "cmd-desc";
    description.textContent = row.description;
    el.appendChild(description);
    // A skill's own kind is worth saying: it is loaded as instructions rather
    // than run as a command, and the CLI keeps the two apart.
    const source = document.createElement("span");
    source.className = "cmd-source";
    source.textContent = row.kind === "skill" ? t("surface.Skill", "skill") : row.source;
    el.appendChild(source);
    addRowHandlers(el, index);
    return el;
  }

  /// The click would take the focus out of the message box and drop the caret
  /// the row is completing, so the press is swallowed and the click still
  /// arrives.
  function addRowHandlers(el, index) {
    el.addEventListener("mousedown", (event) => event.preventDefault());
    el.addEventListener("click", () => acceptRow(index));
  }

  function paintCompletion() {
    atBox.innerHTML = "";
    atBox.hidden = rows.length === 0;
    atBox.setAttribute(
      "aria-label",
      rowKind === "command" ? t("surface.commandsAndSkills", "Commands and skills") : t("ui.filesAndFolders", "Files and folders"),
    );
    rows.forEach((row, index) => atBox.appendChild(rowNode(row, index)));
  }

  /// Takes a row. An `@path` is replaced by what the host said it stands for —
  /// with a space after a file so the next word can be typed and without one
  /// after a folder, so the query goes on narrowing inside it — while a command
  /// replaces the whole value, since that is the message the CLI resolves.
  function acceptRow(index) {
    const row = rows[index];
    if (!row) return;
    const value = input.value;
    input.value = value.slice(0, rowStart) + row.insert + value.slice(rowEnd);
    const caret = rowStart + row.insert.length;
    input.setSelectionRange(caret, caret);
    const command = rowKind === "command";
    closeCompletion();
    resizeInput();
    updateSendState();
    // A folder opens its own list; a file's token is done, and the host answers
    // that with no rows. A command is left in the box to be sent — and to take
    // arguments, which is why its row is completed rather than run.
    if (!command) requestCompletion();
  }

  /// Writes a reference the host built — the editor's insert shortcut read the
  /// file and the selection — into the box at the caret, keeping it off the
  /// words around it the way a typed reference sits, and leaves the caret after
  /// it so the question goes on being typed. What is replaced is whatever was
  /// selected, as a paste would replace it.
  function insertReference(text) {
    const value = input.value;
    const start = input.selectionStart ?? value.length;
    const end = input.selectionEnd ?? start;
    const before = value.slice(0, start);
    const after = value.slice(end);
    const lead = before && !/\s$/.test(before) ? " " : "";
    const tail = after && !/^\s/.test(after) ? " " : "";
    const inserted = `${lead}${text}${tail}`;
    const caret = before.length + inserted.length;
    input.value = before + inserted + after;
    input.setSelectionRange(caret, caret);
    // The reference is complete as written, so a list left open belongs to a
    // value the caret has moved out of.
    closeCompletion();
    resizeInput();
    updateSendState();
    input.focus();
  }

  /// Where bringing the chat forward leaves the caret. Focusing the pane does
  /// not focus its message box, so the host asks for it.
  function focusComposer() {
    const end = input.value.length;
    input.focus();
    input.setSelectionRange(end, end);
  }

  function moveRow(step) {
    if (!rows.length) return;
    rowIndex = (rowIndex + step + rows.length) % rows.length;
    paintCompletion();
    // Only the row is brought into view, and only if it is not already: the
    // list is its own scroller, so walking it must not drag the transcript.
    const selected = atBox.children[rowIndex];
    if (selected && selected.scrollIntoView) {
      selected.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function applyCompletion(message) {
    // A list for a value the reader has already typed past would put its rows
    // under a caret that has moved, so the sequence number settles it.
    if (message.seq !== rowSeq) return;
    if (!message.rows || !message.rows.length) {
      closeCompletion();
      return;
    }
    rowKind = message.kind === "command" ? "command" : "path";
    rowStart = message.start;
    rowEnd = message.end;
    rows = message.rows;
    rowIndex = 0;
    paintCompletion();
  }

  /// The keys that move the caret without changing the value, so a token the
  /// caret has been moved into completes too.
  const CARET_KEYS = new Set([
    "ArrowLeft",
    "ArrowRight",
    "ArrowUp",
    "ArrowDown",
    "Home",
    "End",
    "PageUp",
    "PageDown",
  ]);

  input.addEventListener("input", (event) => {
    recall = null;
    if (event.isComposing) return;
    resizeInput();
    updateSendState();
    requestCompletion();
    schedulePersist();
  });

  // The caret moves without the value changing, which a token the caret has
  // been moved into needs. While the list is up the arrows walk it instead, so
  // the click is what re-asks from there.
  input.addEventListener("keyup", (event) => {
    if (!recall && atBox.hidden && CARET_KEYS.has(event.key)) requestCompletion();
  });
  input.addEventListener("click", () => {
    recall = null;
    requestCompletion();
  });

  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    if (!atBox.hidden) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        moveRow(1);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        moveRow(-1);
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && !event.shiftKey)) {
        event.preventDefault();
        acceptRow(rowIndex);
        return;
      }
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        closeCompletion();
        return;
      }
    }
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") &&
        !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey &&
        recallPrompt(event.key === "ArrowUp" ? 1 : -1)) {
      event.preventDefault();
      return;
    }
    if (CARET_KEYS.has(event.key)) recall = null;
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit(busy && (sendKey === "enter" || event.shiftKey));
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      const oneLine = !input.value.includes("\n");
      if (sendKey === "mod-enter" || (sendKey === "mod-enter-multiline" && !oneLine)) return;
      event.preventDefault();
      submit(false);
      return;
    }
    // A modified Escape is VS Code's (`Cmd+Esc` toggles the caret between the
    // editor and the panel), so only a plain one stops the turn.
    if (event.key === "Escape" && busy && dialogBox.hidden && imageView.hidden &&
        !event.repeat && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      vscode.postMessage({ k: "stop" });
    }
  });

  input.addEventListener("click", (event) => {
    const link = event.target?.closest?.("a[href]");
    if (!link) return;
    event.preventDefault();
    event.stopPropagation();
    vscode.postMessage({ k: "openUrl", url: link.getAttribute("href") || "" });
  });

  // ---------- attachments ----------

  /// The longest edge an image is downscaled to before it is sent on, matching
  /// `oxide_core::media` (and the desktop composer's canvas resize).
  const MAX_IMAGE_EDGE = 1568;
  /// What the host accepts, so a pasted blob is refused here rather than
  /// written to a file first.
  const ATTACHABLE = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "application/pdf"];
  /// The core's own limit (`oxide_core::media::MAX_ATTACHMENT_BYTES`), checked
  /// before the blob is read: a data URL for a 200 MB file is a 270 MB string
  /// in this document, and the CLI would refuse it at the far end anyway.
  const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
  /// How small a chip's thumbnail is drawn, and the size of the copy kept for
  /// the repaints that follow.
  const THUMBNAIL_EDGE = 96;

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("read failed"));
      reader.readAsDataURL(file);
    });
  }

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("could not decode image"));
      image.src = dataUrl;
    });
  }

  /// Downscales a pasted screenshot on a canvas, so a retina screenshot does not
  /// travel to the host at full resolution. The original is kept when it is
  /// already small, is a GIF (which would lose its animation) or cannot be
  /// decoded.
  async function resizeImageDataUrl(dataUrl, mime) {
    if (mime === "image/gif") return dataUrl;
    let image;
    try {
      image = await loadImage(dataUrl);
    } catch (error) {
      return dataUrl;
    }
    const longest = Math.max(image.width, image.height);
    if (!longest || longest <= MAX_IMAGE_EDGE) return dataUrl;
    const scale = MAX_IMAGE_EDGE / longest;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
      const type =
        mime === "image/jpeg" ? "image/jpeg" : mime === "image/webp" ? "image/webp" : "image/png";
      const resized = canvas.toDataURL(type, 0.9);
      return resized && resized.startsWith("data:image/") ? resized : dataUrl;
    } catch (error) {
      return dataUrl;
    }
  }

  /// A pasted or dropped blob. It is sent to the host as a data URL, which
  /// writes it to a file the CLI can read (`--image <path>`). A paste that
  /// cannot be read here — macOS refuses a webview's read of a copied file in
  /// the Desktop, Documents or Downloads folder — asks the host to read the
  /// clipboard through the CLI instead, which attaches what the pasteboard
  /// itself carries.
  async function attachBlob(file, { fallbackToClipboard = false } = {}) {
    const mime = file.type;
    if (!ATTACHABLE.includes(mime)) {
      vscode.postMessage({
        k: "notice",
        text: t("surface.onlyImagesAndPdfsCanBeAttachedFromAPasteOrADrop", "Only images and PDFs can be attached from a paste or a drop."),
      });
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      vscode.postMessage({
        k: "notice",
        text: t("surface.AttachmentLimit", "{name} is past the {size} MB attachment limit.", { name: file.name || t("composer.attachment", "Attachment"), size: MAX_ATTACHMENT_BYTES / (1024 * 1024) }),
      });
      return;
    }
    try {
      let dataUrl = await readAsDataUrl(file);
      if (mime.startsWith("image/")) dataUrl = await resizeImageDataUrl(dataUrl, mime);
      vscode.postMessage({ k: "attach", name: file.name, data: dataUrl });
    } catch (error) {
      if (fallbackToClipboard) {
        vscode.postMessage({ k: "attachClipboard" });
        return;
      }
      vscode.postMessage({
        k: "notice",
        text: t("surface.ReadAttachment", "Could not read {name}.", { name: file.name || t("composer.attachment", "Attachment") }),
      });
    }
  }

  /// A drop carries real paths when the webview can see them, which is what the
  /// host prefers: a file on disk needs no copy and its text can be inlined.
  /// A blob is the fallback, so an image dragged in from outside still lands.
  function attachDataTransfer(transfer) {
    const files = Array.from((transfer && transfer.files) || []);
    const paths = [];
    const blobs = [];
    for (const file of files) {
      if (file.path) paths.push(String(file.path));
      else blobs.push(file);
    }
    if (paths.length) vscode.postMessage({ k: "attachFiles", paths });
    for (const file of blobs) void attachBlob(file);
  }

  attachButton.addEventListener("click", () => vscode.postMessage({ k: "pickFiles" }));

  // A pasted screenshot becomes an attachment; a text paste keeps its default
  // behavior, because a message is usually what the clipboard holds.
  input.addEventListener("paste", (event) => {
    const items = Array.from((event.clipboardData && event.clipboardData.items) || []);
    const files = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    for (const file of files) void attachBlob(file, { fallbackToClipboard: true });
  });

  function endDrag() {
    composer.classList.remove("dragging");
    dropHint.hidden = true;
  }
  document.addEventListener("dragenter", (event) => {
    if (!event.dataTransfer || !Array.from(event.dataTransfer.types || []).includes("Files")) return;
    composer.classList.add("dragging");
    dropHint.hidden = false;
  });
  document.addEventListener("dragover", (event) => {
    if (composer.classList.contains("dragging")) event.preventDefault();
  });
  document.addEventListener("dragleave", (event) => {
    // A drag crossing a child element fires `dragleave` too, so the overlay is
    // only dropped once the pointer has left the document.
    if (!event.relatedTarget) endDrag();
  });
  document.addEventListener("dragend", endDrag);
  document.addEventListener("drop", (event) => {
    endDrag();
    if (!event.dataTransfer) return;
    event.preventDefault();
    attachDataTransfer(event.dataTransfer);
  });

  sendButton.addEventListener("click", () => submit());
  liveChangesPill.addEventListener("click", () => {
    if (liveChangesCard) { vscode.postMessage({ k: "openAllChanges", id: liveChangesCard.id }); return; }
    const latest = [...liveChanges.values()].at(-1)?.entry;
    if (!latest) return;
    latest.expanded = true;
    paintTool(latest);
    latest.el.scrollIntoView?.({ block: "nearest" });
  });
  // A suggestion is a message to start from rather than a message to send: it
  // goes into the box, where the reader names the file or narrows the question.
  suggestions.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const button = target.closest("[data-prompt]");
    if (button) fillComposer(button.dataset.prompt || "");
  });
  queueBox.addEventListener("click", (event) => {
    const menu = event.target instanceof Element ? event.target.closest(".queued-more") : null;
    if (menu) {
      openQueueMenu(menu, Number(menu.dataset.menu));
      return;
    }
    const button = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!button) return;
    vscode.postMessage({
      k: "queueAction",
      action: button.dataset.action,
      index: Number(button.dataset.index ?? -1),
      direction: Number(button.dataset.direction ?? 0),
      text: input.value,
    });
  });
  queueMenu.addEventListener("click", (event) => {
    const button = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!button) return;
    queueMenuTrigger?.focus();
    closeQueueMenu();
    vscode.postMessage({
      k: "queueAction",
      action: button.dataset.action,
      index: Number(button.dataset.index ?? -1),
      direction: Number(button.dataset.direction ?? 0),
      text: input.value,
    });
  });
  queueBox.addEventListener("dragstart", (event) => {
    const row = event.target instanceof Element ? event.target.closest(".queued-message") : null;
    draggedQueueIndex = row ? Number(row.dataset.index) : -1;
  });
  queueBox.addEventListener("dragend", () => { draggedQueueIndex = -1; });
  queueBox.addEventListener("dragover", (event) => event.preventDefault());
  queueBox.addEventListener("drop", (event) => {
    event.preventDefault();
    const row = event.target instanceof Element ? event.target.closest(".queued-message") : null;
    const target = row ? Number(row.dataset.index) : -1;
    if (draggedQueueIndex < 0 || target < 0 || target === draggedQueueIndex) return;
    vscode.postMessage({
      k: "queueAction",
      action: "move",
      index: draggedQueueIndex,
      direction: target - draggedQueueIndex,
    });
    draggedQueueIndex = -1;
  });
  stopButton.addEventListener("click", () => vscode.postMessage({ k: "stop" }));
  $("new-session").addEventListener("click", () => vscode.postMessage({ k: "newSession" }));
  historyButton.addEventListener("click", () => vscode.postMessage({ k: "resumeSession" }));
  // The strip's own control: the turn's thread is on another one, so this is the
  // way back to it — the same door the desktop app's strip offers, and the same
  // control id its view posts.
  runOpenButton.addEventListener("click", () => vscode.postMessage({ k: "control", control: "openRun" }));

  // The footer's chips are the extension's own commands: each one opens a picker
  // or cycles a setting, and the host re-sends the footer afterwards.
  function clickSetting(event) {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const chip = target.closest("[data-control]");
    if (!chip) return;
    if (!dialogBox.hidden && dialogBox.classList.contains("settings-dropdown") && (dialogBox.dataset.kind === "model" || dialogBox.dataset.kind === "reasoning")) {
      closeDialog();
      return;
    }
    vscode.postMessage({ k: "control", control: chip.dataset.control });
    composerTools.open = false;
  }
  metaBox.addEventListener("click", clickSetting);
  modelSettings.addEventListener("click", clickSetting);
  // The checkout's own control lives on the bar above the box: it opens the
  // panel's worktree listing, which is the same picker the footer chip opened.
  stripBox.addEventListener("click", clickSetting);
  $("approvals").addEventListener("click", clickSetting);
  $("shortcuts").addEventListener("click", clickSetting);
  document.addEventListener("click", (event) => {
    if (!composerTools.contains(event.target)) composerTools.open = false;
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !composerTools.open) return;
    composerTools.open = false;
    $("composer-tools-toggle").focus();
    event.preventDefault();
    event.stopImmediatePropagation?.();
  }, true);

  // Links open in the browser and paths open in the editor, because a webview
  // cannot navigate or read the workspace itself.
  transcript.addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const link = target.closest("a[href]");
    if (link) {
      event.preventDefault();
      // VS Code's own webview host opens every http(s) link it sees clicked —
      // its `handleInnerClick` posts `did-click-link` to the workbench, which
      // hands the URL to the opener service — and it does not ask whether the
      // page has already dealt with that click. A click let through to it as
      // well would open a second browser tab beside this one, so it stops at
      // this listener, short of the host's own (a bubble listener on the inner
      // frame's window, which stopping propagation never reaches).
      event.stopPropagation();
      vscode.postMessage({ k: "openUrl", url: link.getAttribute("href") || "" });
      return;
    }
    const pathEl = target.closest("[data-path]");
    if (pathEl) {
      vscode.postMessage({
        k: "reveal",
        path: pathEl.dataset.path,
        line: Number(pathEl.dataset.line) || 0,
      });
      return;
    }
    // A change card's row (or its header) asks the host for VS Code's own diff
    // editor; the view knows only which row was clicked, and the host looks the
    // turn's baseline up in the transcript it owns.
    const change = target.closest(".change-row, .changes-open");
    if (change) {
      const entry = entryOf(change);
      if (entry && entry.item.kind === "changes") {
        if (change.classList.contains("change-row")) {
          vscode.postMessage({
            k: "openChangeDiff",
            id: entry.item.id,
            index: Number(change.dataset.index) || 0,
          });
        } else {
          vscode.postMessage({ k: "openAllChanges", id: entry.item.id });
        }
        return;
      }
    }
    const entry = entryOf(target);
    if (entry && target.closest(".thead, .thint")) toggleTool(entry);
  });

  transcript.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target;
    if (!(target instanceof Element) || !target.closest(".thead, .thint")) return;
    const entry = entryOf(target);
    if (!entry) return;
    event.preventDefault();
    toggleTool(entry);
  });

  $("jump-latest").addEventListener("click", () => scrollDown(true));
  transcript.addEventListener("wheel", (event) => {
    updateTranscriptFollow(transcript);
    if (event.deltaY < 0 && transcript.scrollTop > 0) transcript.followLatest = false;
  }, { passive: true });
  transcript.addEventListener("load", () => scrollDown(), true);
  transcript.addEventListener("oxide-diagram-layout", () => scrollDown());
  transcript.addEventListener("scroll", () => {
    updateTranscriptFollow(transcript);
    paintJumpLatest();
  });

  // The pane gets shorter when the composer grows — an attachment chip arrives,
  // the message wraps to another line, the usage line below wraps — which pushes
  // the newest line under the fold with nothing left to bring it back. A reader
  // who was at the bottom is put back on it.
  if (typeof ResizeObserver === "function") {
    new ResizeObserver(() => {
      scrollDown(false, true);
    }).observe(transcript);
  }

  window.addEventListener("message", (event) => apply(event.data));
  // The host toggles the caret between the editor and the chat, so it has to
  // know which side it is on: the pane's own window focus follows the caret in
  // and out of it.
  window.addEventListener("focus", () => vscode.postMessage({ k: "focus" }));
  window.addEventListener("blur", () => vscode.postMessage({ k: "blur" }));
  resizeInput();
  updateSendState();
  vscode.postMessage({ k: "ready" });
})();

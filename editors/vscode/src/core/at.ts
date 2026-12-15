// The `@path` completion the composer offers while a reference is being typed.
//
// The terminal completes the same token from the same list —
// `oxide_core::tools::workspace_paths`, filtered by `active_file_query` in
// `crates/cli/src/tui/mod.rs` — so a reference is completed over the project's
// own files in either front-end. The paths are the one part the view cannot
// know; everything here is pure so what gets offered for a keystroke is
// assertable under node.
//
// Like the rest of `src/core/`, this imports nothing from `vscode`.

/// The `@path` token the caret sits in.
export interface AtToken {
  /// Where the `@` is in the composer's value.
  start: number;
  /// Just past the token: the caret, or the end of a token the caret is inside.
  end: number;
  /// What has been typed after the `@`.
  query: string;
}

/// One row the composer offers for a token.
export interface AtSuggestion {
  /// The workspace-relative path being offered, a folder ending in `/`.
  label: string;
  kind: "file" | "folder";
  /// What takes the token's place: `@path`, with a space after a file so the
  /// next word can be typed, and without one after a folder, so the query goes
  /// on narrowing inside it.
  insert: string;
}

/// The `@path` token the caret is in, or `null` when it is in none.
///
/// A reference starts at a word boundary and runs to the next whitespace (or
/// the closing quote for a quoted path), which
/// is how the CLI's own `@file` expansion and the terminal's completion both
/// read one: `mail me at a@b.com` names no file, and a caret parked inside a
/// half-typed `@src/ma|in.rs` completes the whole token rather than the part
/// behind it.
export function atToken(value: string, caret: number): AtToken | null {
  const at = Math.max(0, Math.min(caret, value.length));
  for (let start = value.lastIndexOf("@", at - 1); start >= 0; start = value.lastIndexOf("@", start - 1)) {
    if (start >= at || (start > 0 && !/\s/.test(value[start - 1]))) {
      if (start === 0) break;
      continue;
    }
    const rest = value.slice(start + 1);
    const quote = rest[0];
    let query: string;
    let end: number;
    if (quote === '"' || quote === "'") {
      const body = rest.slice(1);
      const closing = body.indexOf(quote);
      const newline = body.indexOf("\n");
      const length = closing >= 0 ? closing : newline >= 0 ? newline : body.length;
      query = body.slice(0, length);
      end = start + 2 + length + (closing >= 0 ? 1 : 0);
    } else {
      query = /^\S*/.exec(rest)![0];
      end = start + 1 + query.length;
    }
    if (at <= end) return { start, end, query };
    if (start === 0) break;
  }
  return null;
}

/// The rows to offer for a token, best first and capped at `limit` so a bare
/// `@` in a large project does not hand the view the whole tree.
export function atSuggestions(
  paths: readonly string[],
  token: AtToken | null,
  limit = 200,
): AtSuggestion[] {
  if (!token || limit <= 0) return [];
  const query = token.query.toLowerCase();
  // The workspace cache sorts once, so ties retain lexical order.
  const groups: string[][] = [[], [], [], [], []];
  for (const path of paths) {
    const rank = query ? rankOf(path, query) : 0;
    if (rank >= 0 && groups[rank].length < limit) groups[rank].push(path);
    if (groups[0].length === limit) break;
  }
  return groups.flat().slice(0, limit).map((path) => {
    const folder = path.endsWith("/");
    const reference = /\s/.test(path) ? `@"${path}${folder ? "" : '"'}` : `@${path}`;
    return {
      label: path,
      kind: folder ? "folder" : "file",
      insert: folder ? reference : `${reference} `,
    };
  });
}

/// Keep the rank order in sync with oxide_core::at.
function rankOf(path: string, query: string): number {
  const whole = path.toLowerCase();
  if (whole === query) return whole.endsWith("/") ? -1 : 0;
  if (!query.includes("/")) {
    const trimmed = whole.endsWith("/") ? whole.slice(0, -1) : whole;
    const name = trimmed.slice(trimmed.lastIndexOf("/") + 1);
    if (name === query) return 1;
    if (name.startsWith(query)) return 2;
  }
  if (whole.startsWith(query)) return 3;
  return whole.includes(query) ? 4 : -1;
}

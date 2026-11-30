// What the shared files the footer and the CLI probes read looked like the
// last time they were read. Coming back to the window from another app is the
// one moment a terminal may have changed them, and comparing these stamps is
// what lets the panel skip re-running the CLI and repainting the transcript
// when nothing did, as the desktop app's own focus handler does.

import * as path from "node:path";

export interface FileStamp {
  mtimeMs: number;
  size: number;
}

/// The files a terminal can change under the panel: the model and provider,
/// the language and shared settings, the trust store, the stored credentials
/// the missing-key note reads, and the project's own settings.
export function sharedFiles(configDir: string, root: string | null): string[] {
  const files = ["config.json", "settings.json", "trust.json", "auth.json"].map((name) =>
    path.join(configDir, name),
  );
  if (root) files.push(path.join(root, ".oxide", "settings.json"));
  return files;
}

/// One string for the set: a missing file is a stamp too, so creating or
/// deleting one counts as a change.
export function filesStamp(
  files: readonly string[],
  stat: (file: string) => FileStamp | null,
): string {
  return files
    .map((file) => {
      const info = stat(file);
      return info ? `${file}=${info.mtimeMs}:${info.size}` : `${file}=-`;
    })
    .join("\n");
}

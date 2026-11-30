// Coming back to the window must not re-run the CLI and repaint the whole
// transcript unless a shared file moved: the stamp is what decides that, and
// `windowFocused` is the controller's side of it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";

import { filesStamp, sharedFiles, type FileStamp } from "../core/stamp";

describe("shared file stamp", () => {
  it("names the shared files and the project's own settings", () => {
    assert.deepEqual(sharedFiles("/cfg", "/repo"), [
      path.join("/cfg", "config.json"),
      path.join("/cfg", "settings.json"),
      path.join("/cfg", "trust.json"),
      path.join("/cfg", "auth.json"),
      path.join("/repo", ".oxide", "settings.json"),
    ]);
    assert.equal(sharedFiles("/cfg", null).length, 4);
  });

  it("changes when a file is written, created or deleted, and only then", () => {
    const disk = new Map<string, FileStamp>([["a", { mtimeMs: 1, size: 10 }]]);
    const stamp = () => filesStamp(["a", "b"], (file) => disk.get(file) ?? null);
    const first = stamp();
    assert.equal(stamp(), first);
    disk.set("a", { mtimeMs: 2, size: 10 });
    const written = stamp();
    assert.notEqual(written, first);
    disk.set("b", { mtimeMs: 1, size: 0 });
    const created = stamp();
    assert.notEqual(created, written);
    disk.delete("b");
    assert.equal(stamp(), written);
  });
});

const source = ts.createSourceFile(
  "chat.ts",
  readFileSync(path.resolve(__dirname, "../../src/chat.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const declaration = source.statements.find(
  (node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "ChatController",
)!;
const method = declaration.members.find(
  (node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node) && node.name.getText(source) === "windowFocused",
)!;
const Controller = runInNewContext(
  ts.transpileModule(`class Controller { ${method.getText(source)} }\nController;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText,
  {},
);

describe("window focus", () => {
  const controller = (stamp: string) => {
    const calls: string[] = [];
    const fake = {
      sharedStamp: "seen",
      sharedFilesStamp: () => stamp,
      configurationChanged() { calls.push("configurationChanged"); },
      dropProjectCaches() { calls.push("dropProjectCaches"); },
      refreshProject(recheck?: boolean) { calls.push(recheck ? "refreshProject(recheck)" : "refreshProject"); },
      broadcastStatus() { calls.push("broadcastStatus"); },
    };
    return { fake, calls, focus: () => Controller.prototype.windowFocused.call(fake) as boolean };
  };

  it("refreshes the branch and drops the lazy caches when nothing shared changed", () => {
    const { calls, focus } = controller("seen");
    assert.equal(focus(), false);
    assert.deepEqual(calls, ["dropProjectCaches", "refreshProject", "broadcastStatus"]);
  });

  it("re-reads the whole configuration once a shared file moved", () => {
    const { calls, focus } = controller("moved");
    assert.equal(focus(), true);
    assert.deepEqual(calls, ["configurationChanged"]);
  });
});

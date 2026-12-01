// The host's half of the composer the desktop app keeps per tab: the chips a
// conversation was left with.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";

const source = ts.createSourceFile(
  "chat.ts",
  readFileSync(path.resolve(__dirname, "../../src/chat.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const declaration = source.statements.find(
  (node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "ChatController",
)!;
const methods = ["chipKey", "parkChips", "restoreChips"].map((name) =>
  declaration.members.find(
    (node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node) && node.name.getText(source) === name,
  )!.getText(source),
);

function controllerClass(context: Record<string, unknown> = {}) {
  return runInNewContext(
    ts.transpileModule(`class Controller { ${methods.join("\n")} }\nController;`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
    context,
  );
}

describe("parked chips", () => {
  it("keeps each conversation's attached chips for when it is opened again", () => {
    const Controller = controllerClass();
    const fake: Record<string, unknown> = {
      parkedChips: new Map(),
      context: [{ id: 1, label: "notes.md" }],
      attachments: [{ id: 2, label: "screenshot.png" }],
      transcript: { sessionId: "a" },
      folder: () => ({ uri: { fsPath: "/project" } }),
    };
    Object.setPrototypeOf(fake, Controller.prototype);
    const call = (name: string) => Controller.prototype[name].call(fake);
    call("parkChips");
    assert.equal((fake.context as unknown[]).length, 0);
    assert.equal((fake.attachments as unknown[]).length, 0);

    fake.transcript = { sessionId: null };
    call("restoreChips");
    assert.equal((fake.context as unknown[]).length, 0, "a new chat starts with nothing attached");
    fake.attachments = [{ id: 3, label: "draft.pdf" }];
    call("parkChips");

    fake.transcript = { sessionId: "a" };
    call("restoreChips");
    assert.deepEqual(JSON.parse(JSON.stringify(fake.context)), [{ id: 1, label: "notes.md" }]);
    assert.deepEqual(JSON.parse(JSON.stringify(fake.attachments)), [{ id: 2, label: "screenshot.png" }]);

    call("parkChips");
    fake.transcript = { sessionId: null };
    call("restoreChips");
    assert.deepEqual(JSON.parse(JSON.stringify(fake.attachments)), [{ id: 3, label: "draft.pdf" }], "the new chat's own slot");
  });

  it("keeps at most twenty parked conversations", () => {
    const Controller = controllerClass();
    const fake: Record<string, unknown> = {
      parkedChips: new Map(),
      folder: () => ({ uri: { fsPath: "/project" } }),
    };
    Object.setPrototypeOf(fake, Controller.prototype);
    for (let index = 0; index < 25; index += 1) {
      fake.transcript = { sessionId: `s${index}` };
      fake.context = [{ id: index, label: `file-${index}` }];
      fake.attachments = [];
      Controller.prototype.parkChips.call(fake);
    }
    const parked = fake.parkedChips as Map<string, unknown>;
    assert.equal(parked.size, 20);
    assert.ok(!parked.has("/project\ns0"), "the oldest are let go");
    assert.ok(parked.has("/project\ns24"));
  });
});

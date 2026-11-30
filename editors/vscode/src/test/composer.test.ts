// The host's half of the composer the desktop app keeps per tab: the chips a
// conversation was left with, and the next message the CLI suggests for it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import * as ts from "typescript";

import { parsePrediction, sessionPredictArgs } from "../core/args";

const source = ts.createSourceFile(
  "chat.ts",
  readFileSync(path.resolve(__dirname, "../../src/chat.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const declaration = source.statements.find(
  (node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "ChatController",
)!;
const methods = ["chipKey", "parkChips", "restoreChips", "predictNext"].map((name) =>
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

describe("predicted next message", () => {
  it("asks the CLI for the saved thread and reads its answer", () => {
    assert.deepEqual(sessionPredictArgs("abc"), ["session", "predict", "abc", "--json"]);
    assert.equal(parsePrediction('{"suggestion":"  Run the tests again  "}\n'), "Run the tests again");
    assert.equal(parsePrediction('{"suggestion":""}'), "");
    assert.equal(parsePrediction('{"suggestion":3}'), "");
    assert.equal(parsePrediction("not json"), "");
  });

  const fixture = (options: { enabled?: boolean; answer?: string; turnStarted?: boolean } = {}) => {
    const broadcast: unknown[] = [];
    const calls: string[][] = [];
    const target = { sessionId: "s1" };
    const fake: Record<string, unknown> = {
      predictionProbe: 0,
      transcript: target,
      turn: null,
      setting: (key: string, fallback: unknown) => (key === "predictions" ? options.enabled ?? true : fallback),
      cwd: () => "/project",
      binary: () => "oxide",
      broadcast: (message: unknown) => broadcast.push(message),
    };
    const Controller = controllerClass({
      sessionPredictArgs,
      parsePrediction,
      runCapture: async (_binary: string, args: string[]) => {
        calls.push(args);
        if (options.turnStarted) fake.turn = {};
        return { code: 0, stdout: options.answer ?? '{"suggestion":"Push it"}', stderr: "" };
      },
    });
    const predict = () => Controller.prototype.predictNext.call(fake, target) as Promise<void>;
    return { fake, broadcast, calls, predict, target };
  };

  it("offers the suggestion for the thread still on screen", async () => {
    const { broadcast, calls, predict } = fixture();
    await predict();
    assert.deepEqual(calls, [["session", "predict", "s1", "--json"]]);
    assert.deepEqual(JSON.parse(JSON.stringify(broadcast)), [{ k: "prediction", text: "Push it", sessionId: "s1" }]);
  });

  it("costs nothing while the setting is off", async () => {
    const { broadcast, calls, predict } = fixture({ enabled: false });
    await predict();
    assert.equal(calls.length, 0, "no model call is made");
    assert.equal(broadcast.length, 0);
  });

  it("drops an answer that arrives after the reader moved on", async () => {
    const started = fixture({ turnStarted: true });
    await started.predict();
    assert.equal(started.broadcast.length, 0, "a turn already started again");

    const left = fixture();
    const pending = left.predict();
    left.fake.transcript = { sessionId: "s2" };
    await pending;
    assert.equal(left.broadcast.length, 0, "the panel opened another thread");

    const empty = fixture({ answer: '{"suggestion":""}' });
    await empty.predict();
    assert.equal(empty.broadcast.length, 0, "an empty suggestion is no offer");
  });
});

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

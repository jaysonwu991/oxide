// node crates/desktop/check-drawio.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = (name) => readFileSync(new URL("ui/" + name, import.meta.url), "utf8");
const sandbox = read("drawio-sandbox.html");
assert.match(sandbox, /<iframe sandbox="allow-scripts"/);
assert.doesNotMatch(sandbox, /allow-same-origin|allow-popups|allow-top-navigation/);
const replies = [];
const actions = [];
const parent = {};
const frame = { contentWindow: { postMessage: (rpc) => replies.push(rpc) } };
let dispatch;
const lines = sandbox.split(/\r?\n/);
const scriptStart = lines.indexOf("<script>");
const scriptEnd = lines.indexOf("</script>", scriptStart + 1);
assert.ok(scriptStart >= 0 && scriptEnd > scriptStart, "expected the sandbox bridge inline");
vm.runInNewContext(lines.slice(scriptStart + 1, scriptEnd).join("\n"), {
  document: { querySelector: () => frame },
  window: { addEventListener: (_, handler) => { dispatch = handler; } },
  parent,
});
const input = { mermaid: "flowchart TD\nA-->B" };
const send = (method, params = {}, source = frame.contentWindow) =>
  dispatch({ source, data: { jsonrpc: "2.0", id: 1, method, params } });
dispatch({ source: parent, data: { input, html: "<p>viewer</p>", theme: "dark" },
  ports: [{ postMessage: (message) => actions.push(message) }] });
assert.equal(frame.srcdoc, "<p>viewer</p>");
send("ui/initialize", { protocolVersion: "2026-01-26" }, {});
assert.equal(replies.length, 0);
send("ui/initialize", { protocolVersion: "2026-01-26" });
assert.equal(replies.at(-1).result.hostContext.theme, "dark");
send("ui/notifications/initialized");
assert.equal(replies.at(-2).method, "ui/notifications/tool-input");
assert.deepEqual(replies.at(-2).params.arguments, input);
assert.deepEqual(JSON.parse(replies.at(-1).params.content[0].text), input);
send("tools/call", { name: "bash" });
assert.equal(replies.at(-1).error.code, -32601);
for (const url of ["javascript:alert(1)", "https://app.diagrams.net.example.org/#Runsafe", "file:///tmp/"]) {
  send("ui/open-link", { url });
  assert.equal(replies.at(-1).error.code, -32601);
}
assert.deepEqual(actions, ["ready"]);
send("ui/open-link", { url: "https://app.diagrams.net/#Rxml" });
assert.equal(actions.at(-1), "https://app.diagrams.net/#Rxml");
console.log("draw.io sandbox handshake, data delivery, source isolation and link checks passed");

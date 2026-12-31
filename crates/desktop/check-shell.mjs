// Checks the Rune host against the shared desktop page without opening a
// window. Rust tests cover the host's parsers and renderer; this joins the
// manifests, source and workflows that must name the same contract.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

const here = fileURLToPath(new URL(".", import.meta.url));
const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

const failures = [];
const check = (name, condition, detail = "") => {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  failures.push(name);
};

const manifest = read(`${here}Cargo.toml`);
const lock = read(`${here}Cargo.lock`);
const main = read(`${here}src/main.rs`);
const engine = read(`${here}src/engine.rs`);
const menu = read(`${here}src/menu.rs`);
const page = read(`${root}crates/desktop/ui/app.js`);
const html = read(`${root}crates/desktop/ui/index.html`);
const sheet = read(`${root}crates/desktop/ui/style.css`);
const updates = read(`${root}crates/core/src/updates.rs`);
const workflow = read(`${root}.github/workflows/desktop.yml`);
const releaseDrafter = read(`${root}.github/release-drafter.desktop.yml`);
const cliReleaseDrafter = read(`${root}.github/release-drafter.cli.yml`);
const vscodeReleaseDrafter = read(`${root}.github/release-drafter.vscode.yml`);
const packageScript = read(`${here}package.sh`);
const runeRev = "080b6271e3f0d3e15b2d7c0a718265217a6a8084";

console.log("the pinned native host");
check(
  "pinned Rune and rune-notify to one immutable dev revision",
  manifest.includes(
    `rune = { git = "https://github.com/anomalyco/rune", rev = "${runeRev}"`,
  ) &&
    manifest.includes(
      `rune-notify = { git = "https://github.com/anomalyco/rune", rev = "${runeRev}"`,
    ) &&
    lock.includes(runeRev),
);
check(
  "pinned the direct webview engine that Rune's native view hosts",
  /^wry = "=0\.57\.3"$/m.test(manifest) && lock.includes('name = "wry"'),
);
check(
  "removed Tauri from the app dependency graph",
  !/(?:^|\n)tauri(?:-build|-plugin[^ ]*)?\s*=/m.test(manifest) &&
    !lock.includes('name = "tauri"'),
);
check(
  "keeps the desktop page and full Codex Desktop feature surface",
  /const nativeHost = window\.__oxideHost/.test(page) &&
    /id="editor-toggle"/.test(html) &&
    /id="terminal-panes"/.test(html) &&
    /function openTerminal/.test(page) &&
    /function openReview/.test(page) &&
    /function renderProjectsTree/.test(page) &&
    /\.topbar \{[^}]*-webkit-app-region:\s*drag/.test(sheet),
);
check(
  "keeps Rune's accessibility override out of the hosted WKWebView path",
  /default-features = false/.test(manifest) &&
    !/features = \[[^\]]*"accessibility"/.test(
      manifest.match(/^rune = .*$/m)?.[0] || "",
    ) &&
    !/features = \[[^\]]*"a11y-tree"/.test(
      manifest.match(/^rune = .*$/m)?.[0] || "",
    ),
);
check(
  "keeps one maximized Oxide window with its minimum and overlay titlebar",
  /without_init\("Oxide", \(1200\.0, 800\.0\)/.test(main) &&
    /min_size: Some\(\(820\.0, 560\.0\)\)/.test(main) &&
    /\.maximized\(true\)/.test(main) &&
    /Titlebar::new\(46\.0\)/.test(main) &&
    /\.traffic_lights\(14\.0, 16\.0\)/.test(main),
);
check(
  "hosts the page in Rune's native view container",
  /NativeView::new\(\)/.test(main) &&
    /\.native_view\(&state\.native_view\)/.test(main) &&
    /\.build_as_child\(native_view\)/.test(main) &&
    /state\.native_view\.set_occupied\(true\)/.test(main),
);

console.log("the packet bridge");
check(
  "keeps the shared page's native bridge call shape",
  /const nativeHost = window\.__oxideHost/.test(page) &&
    /nativeHost\.core\.invoke\("oxide_message", \{ message: raw \}\)/.test(page) &&
    /nativeHost\.event\.listen\("oxide:to-page"/.test(page) &&
    /window\.__oxideHost =/.test(main) &&
    /window\.__oxideHostReceive/.test(main) &&
    /window\.__oxideHostResolve/.test(main),
);
check(
  "held launch packets until the page subscribed",
  /window\.__electrobunPendingHostMessages\.push\(raw\)/.test(page) &&
    /command: "native_ready"/.test(page) &&
    /pending: Vec<String>/.test(main) &&
    /fn waits_for_page/.test(main) &&
    /inner\.ready \|\| !waits_for_page/.test(main) &&
    /self\.delivery\.flush/.test(main),
);
check(
  "answered every shared-page request in the page's envelope",
  /"type": "response"/.test(main) &&
    /"id": id/.test(main) &&
    /"success": true/.test(main) &&
    /"success": false/.test(main),
);
check(
  "dispatches engine work and marshals answers back to Rune's UI thread",
  /use oxide_desktop::commands::\{dispatch/.test(engine) &&
    /dispatch\(state, host\.as_ref\(\), &command, args\)\.await/.test(engine) &&
    /pub fn call_then\(/.test(engine) &&
    /handle\.update\(/.test(main) &&
    /tx\.instant\(\)/.test(main),
);

console.log("the host-owned services");
const hostCalls = [
  "set_native_language",
  "set_native_shortcuts",
  "pick_folder",
  "open_url",
  "set_zoom",
  "notify",
  "set_badge",
  "set_awake",
];
for (const name of hostCalls) {
  check(
    `handled ${name} in the Rune host`,
    new RegExp(`"${name}"`).test(main),
  );
}
check(
  "limited external links to HTTP(S)",
  /fn is_openable_url/.test(main) &&
    /url\.starts_with\("http:\/\/"\)/.test(main) &&
    /url\.starts_with\("https:\/\/"\)/.test(main),
);
check(
  "rebuilt translated native menus with Rune shortcuts",
  /pub fn install\(handle: &AppHandle<HostState>/.test(menu) &&
    /"ui\.newTab"/.test(menu) &&
    /state\.text\(label_key, fallback\)/.test(menu) &&
    /state\.shortcut\(action, fallback\)/.test(menu) &&
    /\.key_equivalent\(shortcut\)/.test(menu) &&
    !/state\.text\("menu\.pulls"/.test(menu) &&
    !/"open-pulls" =>/.test(menu),
);
check(
  "relaunches through Rune only after the engine accepts the restart",
  /packet\["id"\] == "restart"/.test(main) &&
    /handle\.relaunch\(\)/.test(main) &&
    !/Command::new\("open"/.test(main),
);
check(
  "uses Rune's native folder, URL, badge, idle and notification services",
  /tx\.open_folder\(/.test(main) &&
    /tx\.open_url\(url\)/.test(main) &&
    /window\.set_taskbar\(Taskbar::new\(\)/.test(main) &&
    /tx\.set_keep_awake\(wanted\)/.test(main) &&
    /rune_notify::post/.test(main),
);
check(
  "packages the page beside the binary for every platform",
  /\$app\/Contents\/Resources\/ui/.test(packageScript) &&
    /\$stage\/ui/.test(packageScript) &&
    /\$appdir\/usr\/bin\/ui/.test(packageScript),
);

console.log("the release contract");
check(
  "gives desktop update requests this build's version",
  /"check_updates" \| "install_update" \| "download_update" => \{[\s\S]*?args\["current"\] = json!\(current\)/.test(
    main,
  ) && /Component::Desktop/.test(updates),
);
check(
  "published the desktop release train and stable alias",
  /desktop-v\*/.test(workflow) &&
    /desktop-latest/.test(workflow) &&
    /tag-template: 'desktop-v\$RESOLVED_VERSION'/.test(releaseDrafter),
);
check(
  "kept all three release notes free of duplicate changelog and contributor sections",
  [cliReleaseDrafter, releaseDrafter, vscodeReleaseDrafter].every(
    (notes) =>
      !/## Full Changelog|## New Contributors|## Contributors|NEW_CONTRIBUTORS|CONTRIBUTORS/.test(
        notes,
      ),
  ),
);
check(
  "kept each release draft out of the other components' logs",
  [
    [cliReleaseDrafter, ["desktop", "vscode"]],
    [releaseDrafter, ["cli", "vscode"]],
    [vscodeReleaseDrafter, ["cli", "desktop"]],
  ].every(([notes, excluded]) => {
    const section = notes.match(
      /-\s+type:\s*'pre-exclude'\s*\n\s+when:\s*\n\s+labels:\s*\n((?:\s+-\s+'[^']+'\s*\n)+)/,
    );
    return (
      !/(?:^|\n)exclude-labels:/.test(notes) &&
      excluded.every((label) => section?.[1].includes(`  - '${label}'`))
    );
  }),
);
check(
  "kept conventional-commit prefixes out of release note titles",
  [cliReleaseDrafter, releaseDrafter, vscodeReleaseDrafter].every(
    (notes) =>
      notes.includes("target: change-title") &&
      notes.includes("replace: '\\u$1'"),
  ),
);
check(
  "kept the CLI release notes on the install scripts",
  /raw\.githubusercontent\.com\/\$OWNER\/\$REPOSITORY\/main\/install\.sh/.test(cliReleaseDrafter) &&
    /raw\.githubusercontent\.com\/\$OWNER\/\$REPOSITORY\/main\/install\.ps1/.test(
      cliReleaseDrafter,
    ),
);
check(
  "kept the VS Code release notes on the VSIX",
  /Download `oxide-vscode\.vsix`/.test(vscodeReleaseDrafter) &&
    !/Setup\.tar\.gz/.test(vscodeReleaseDrafter),
);
check(
  "packaged the updater asset names",
  /Oxide-macos-\$arch\.dmg/.test(packageScript) &&
    /Oxide-linux-\$arch-Setup\.tar\.gz/.test(packageScript) &&
    /Oxide-win-\$arch-Setup\.exe/.test(packageScript),
);
check(
  "built the Intel bundle from the x86_64 target on Apple Silicon",
  /matrix\.platform == 'macos-latest' && matrix\.arch == 'x64' && 'x86_64-apple-darwin'/.test(
    workflow,
  ) &&
    /rust_target=x86_64-apple-darwin/.test(packageScript) &&
    /cargo build --release --target "\$rust_target"/.test(packageScript) &&
    /binary="target\/\$rust_target\/release\/oxide-desktop"/.test(packageScript) &&
    /binary=\.\/artifacts\/Oxide\.app\/Contents\/MacOS\/oxide-desktop/.test(workflow),
);

// Exercise the embedded JXA permission gate without posting real input.
{
  const script = read(`${root}crates/core/src/computer.js`);
  const version = { majorVersion: "27", minorVersion: "3" };
  const requests = [];
  let allowed = false;
  const $ = Object.assign(value => value, {
    NSProcessInfo: { processInfo: { operatingSystemVersion: version } },
    AXIsProcessTrustedWithOptions(options) {
      requests.push(options);
      return allowed;
    },
    CGPreflightPostEventAccess: () => false,
    CGRequestPostEventAccess: () => false,
    CGPreflightScreenCaptureAccess: () => true,
    CGRequestScreenCaptureAccess: () => false,
  });
  const { requireAccess, scopedInput, targetWindow, windowPoint, menuShortcut, pointerEvents } = runInNewContext(script + "\n({ requireAccess, scopedInput, targetWindow, windowPoint, menuShortcut, pointerEvents })", {
    $, delay() {}, Ref: () => [], ObjC: { import() {}, unwrap: value => value, deepUnwrap: value => value, castRefToObject: value => value },
  });
  function denial(bundleIdentifier, screenshot = false) {
    try {
      requireAccess({ bundleIdentifier }, screenshot);
      return "";
    } catch (error) {
      return error.message;
    }
  }
  check("kept screenshot access independent", !denial("a", true) && !requests.length);
  check("refused unscoped control", denial(null).includes("bundle identifier") && !requests.length);
  check("identified the app control pane", denial("a").includes("System & App Protection Override"));
  allowed = true;
  check("checked each target despite global input denial",
    !denial("b") && requests.length === 2 &&
    requests.every(r => r.AXTrustedCheckOptionPrompt === true) &&
    requests.map(r => r.AXTrustedCheckOptionTargetBundleIdentifier).join() === "a,b");
  version.minorVersion = "2";
  check("used the earlier macOS 27 pane", denial("a").includes("Device Control and Data Access"));
  version.majorVersion = "26";
  check("kept legacy input checks", denial("a").includes("Accessibility"));
  Object.assign(version, { majorVersion: "27", minorVersion: "3" });
  const visible = { kCGWindowOwnerPID: 7, kCGWindowNumber: 42, kCGWindowAlpha: 1,
    kCGWindowLayer: 0, kCGWindowBounds: { X: -600, Y: 40, Width: 500, Height: 400 } };
  $.CGWindowListCopyWindowInfo = () => [
    { ...visible, kCGWindowOwnerPID: 8, kCGWindowNumber: 17 },
    { ...visible, kCGWindowNumber: 33, kCGWindowBounds: { Width: 66, Height: 20 } },
    { ...visible, kCGWindowLayer: 10, kCGWindowNumber: 23 }, visible,
  ];
  const frame = targetWindow({ pid: 7 });
  const point = windowPoint({ window: 42, x: 12, y: 18 }, frame);
  check("targeted only the app window, including on a left-hand display",
    frame.window === 42 && point.x === -588 && point.y === 58);
  for (const [name, action] of [
    ["stale window", () => targetWindow({ pid: 7, window: 23 })],
    ["missing window", () => targetWindow({ pid: 8, window: 42 })],
    ["out-of-window click", () => windowPoint({ window: 42, x: 500, y: 0 }, frame)],
  ]) {
    let stopped = false;
    try { action(); } catch { stopped = true; }
    check("rejected " + name, stopped);
  }
  $.AXUIElementCopyAttributeValue = (item, key, out) => {
    out[0] = item[key];
    return key in item ? 0 : -1;
  };
  const command = { AXMenuItemCmdChar: "N", AXMenuItemCmdModifiers: 0 };
  const menu = { AXMenuBar: { AXChildren: [{}, { AXChildren: [{ AXChildren: [
    { ...command, AXMenuItemCmdModifiers: 1 }, command,
  ] }] }] } };
  check("matched the exact app menu shortcut", menuShortcut(menu, "cmd+n") === command);
  const events = [];
  Object.assign($, {
    CGPointMake: (x, y) => ({ x, y }),
    CGEventCreateMouseEvent: (_, kind, point, button) => ({ kind, point, button }),
    CGEventSetIntegerValueField: (event, _, count) => { event.count = count; },
  });
  const post = event => events.push(event);
  pointerEvents({ ...point, action: "click", count: 2 }, null, post, () => {});
  check("posted a double click at the app point", events.map(e => e.kind).join() === "5,1,2,1,2" &&
    events[4].count === 2 && events[4].point.x === point.x);
  events.length = 0;
  pointerEvents({ ...point, action: "click", button: "right" }, null, post, () => {});
  check("used the secondary button", events.map(e => e.kind).join() === "5,3,4" && events[1].button === 1);
  events.length = 0;
  pointerEvents({ ...point, action: "drag" }, { x: -500, y: 72 }, post, () => {});
  check("dragged to the exact endpoint", events.at(-1).kind === 2 && events.at(-1).point.x === -500 &&
    events.at(-1).point.y === 72 && events.slice(2, -1).every(event => event.kind === 6));
  events.length = 0;
  let interrupted = false;
  try {
    pointerEvents({ ...point, action: "drag" }, { x: -500, y: 72 }, post, () => {
      if (events.length > 2) throw Error("target changed");
    });
  } catch (error) { interrupted = error.message === "target changed"; }
  check("released the button when a drag was interrupted", interrupted &&
    events.at(-1).kind === 2 && events.at(-1).point.x === events.at(-2).point.x);
  const edits = [];
  Object.assign($, {
    AXUIElementCreateApplication: pid => pid,
    AXUIElementCopyAttributeValue(pid, key, out) {
      out[0] = pid;
      return key === "AXFocusedUIElement" ? 0 : -1;
    },
    AXUIElementGetPid(element, out) { out[0] = element; return 0; },
    AXUIElementSetAttributeValue(...args) { edits.push(args); return 0; },
  });
  const input = { pid: 7, action: "type", text: "Hello" };
  check("selected per-app input when global events are unavailable", requireAccess({ bundleIdentifier: "a" }, false));
  scopedInput(input, () => {});
  check("replaced only the selection once", JSON.stringify(edits) === '[[7,"AXSelectedText","Hello"]]');
  $.AXUIElementGetPid = (_, out) => { out[0] = 8; return 0; };
  let refused = false;
  try { scopedInput(input, () => {}); } catch (error) { refused = error.message.includes("different app"); }
  check("refused a field from another process", refused && edits.length === 1);
}

if (failures.length) {
  console.error(`\n${failures.length} Rune shell check(s) failed`);
  process.exit(1);
}
console.log("\nall Rune shell checks passed");

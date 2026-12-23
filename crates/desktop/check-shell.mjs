// Checks the Rune host against the shared desktop page without opening a
// window. Rust tests cover the host's parsers and renderer; this joins the
// manifests, source and workflows that must name the same contract.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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

if (failures.length) {
  console.error(`\n${failures.length} Rune shell check(s) failed`);
  process.exit(1);
}
console.log("\nall Rune shell checks passed");

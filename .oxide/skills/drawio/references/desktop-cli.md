# draw.io Desktop CLI

Read the platform instructions only when the CLI is needed and its executable is not already known. For an installed executable, inspect its help when an option is unavailable. Quote executable and file paths containing spaces.

### Locating the CLI

Detect the environment first, then locate the CLI. On Windows (native and WSL2) the installer does **not** put draw.io on PATH and the install directory is user-selectable, so work through the whole fallback chain before concluding the CLI is absent.

#### WSL2 (Windows Subsystem for Linux)

WSL2 is detected when `/proc/version` contains `microsoft` or `WSL`:

```bash
grep -qi microsoft /proc/version 2>/dev/null && echo "WSL2"
```

On WSL2, use the Windows draw.io Desktop executable via `/mnt/c/...`:

```bash
DRAWIO_CMD="/mnt/c/Program Files/draw.io/draw.io.exe"
```

Invoke the executable as `"$DRAWIO_CMD"` to preserve spaces in its path.

If the default path doesn't exist, try the per-user install `"/mnt/c/Users/$WIN_USER/AppData/Local/Programs/draw.io/draw.io.exe"`. If neither exists, the install is on another drive or in a custom directory:

```bash
# Program Files on the other drives (D:, E:, …)
ls /mnt/*/Program\ Files/draw.io/draw.io.exe 2>/dev/null | head -1

# Registry — the installer records the directory the user picked
for REG_PATH in 'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall' \
                'HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall' \
                'HKLM\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'; do
  WIN_DIR=$(reg.exe query "$REG_PATH" /s /v InstallLocation 2>/dev/null |
            grep -i 'REG_SZ.*draw\.io' | head -1 |
            sed 's/.*REG_SZ[[:space:]]*//' | tr -d '\r')
  [ -n "$WIN_DIR" ] && DRAWIO_CMD="$(wslpath -u "${WIN_DIR%\\}")/draw.io.exe" && break
done
```

#### macOS and Linux

- **Linux (native)**: `drawio`, typically on PATH via snap/apt/flatpak — confirm with `which drawio`
- **macOS**: this prints the first of `drawio` on PATH (Homebrew), `/Applications`, the per-user `~/Applications` and Spotlight, or nothing if draw.io is absent:

```bash
{ command -v drawio; ls /Applications/draw.io.app/Contents/MacOS/draw.io ~/Applications/draw.io.app/Contents/MacOS/draw.io
  mdfind "kMDItemCFBundleIdentifier == 'com.jgraph.drawio.desktop'" | sed 's|$|/Contents/MacOS/draw.io|'; } 2>/dev/null | head -1
```

Call the binary inside the `.app`: a copy or symlink outside it dies with `Unable to find helper app`.

#### Windows (native, non-WSL2)

Save the following as `find-drawio.ps1` to check PATH, standard install paths, registry entries and other drives for the executable.

```powershell
$c = @()
$c += (where.exe draw.io 2>$null)
$c += "$env:ProgramFiles\draw.io\draw.io.exe", "$env:LOCALAPPDATA\Programs\draw.io\draw.io.exe"
$c += Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                       'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                       'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
      Where-Object { $_.DisplayName -like '*draw.io*' } |
      ForEach-Object { if ($_.InstallLocation) { Join-Path $_.InstallLocation 'draw.io.exe' } else { ($_.DisplayIcon -split ',')[0] } }
$c += (Get-PSDrive -PSProvider FileSystem).Root | ForEach-Object { Join-Path $_ 'Program Files\draw.io\draw.io.exe' }
$c | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
```

From a bash or cmd shell, run it with:

```bash
powershell.exe -NoProfile -File find-drawio.ps1
```

Quote the resulting path on every call — it almost always contains spaces:

```
& "D:\Program Files\draw.io\draw.io.exe" -x -f xml -o diagram.drawio diagram.mmd
```

## Export options

```bash
drawio -x -f png -e -b 10 -o "diagram.drawio.png" "diagram.drawio"
```

Use `-f svg` or `-f pdf` for those formats and keep `-e` for embedded diagram data. JPEG has no embedded diagram support. Use `-a` for an all-pages PDF or `-p` with a one-based page index to select one page. For PNG, `-t` enables transparency and `-s` sets scale. If Electron reports `GPU process isn't usable`, retry with `--disable-gpu`.

## ELK layout for XML

The CLI's `--layout` step auto-positions XML-authored diagrams with the same ELK layouts as the editor's *Arrange ▸ Layout* menu. Use `verticalFlow` or `horizontalFlow` for flow diagrams and `organic` for networks. Apply layouts to XML pages intended for rearrangement. Converted Mermaid already has a layout.

Lay out in place after you write the file (reading and overwriting the same path is supported), or combine layout with export in one call:

```bash
drawio -x -f xml --layout verticalFlow -o diagram.drawio diagram.drawio
drawio -x -f png -e -b 10 --layout verticalFlow -o diagram.drawio.png diagram.drawio
```

### Layout presets

| Name | Layout |
|------|--------|
| `verticalFlow` | Layered, top-to-bottom — flowcharts, pipelines |
| `horizontalFlow` | Layered, left-to-right |
| `verticalTree` | Tree, top-down — hierarchies, org charts |
| `horizontalTree` | Tree, left-to-right |
| `radialTree` | Radial tree |
| `organic` | Force-directed — networks, mind-map-like graphs |

### Custom layout JSON

For finer control, pass a JSON **array** (starting with `[`) instead of a preset name — the format of the editor's custom-layout dialog:

```bash
drawio -x -f xml --layout '[{"layout":"elkLayered","config":{"elk.direction":"RIGHT"}}]' -o diagram.drawio diagram.drawio
```

Each entry is `{"layout": <algorithm>, "config": { … }}`. Available algorithms include `elkLayered`, `elkTree`, `elkRadial`, `elkOrganic`, `elkStress` and `elkBox`. Use `elk.direction` and `elk.spacing.nodeNode` for layout, and `edgeStyle` and `corners` for connector rendering.

### Orthogonal edge routing

`--layout libavoid` routes the **edges** orthogonally around the shapes (*Arrange ▸ Layout ▸ Orthogonal Routing*) without moving any vertex. Use it when connectors cross shapes in hand-positioned XML. Flow and tree presets already route their edges.

```bash
drawio -x -f xml --layout libavoid -o diagram.drawio diagram.drawio
```

## Browser URL output

For URL output, keep the local `.drawio` file and encode its XML with Node.js's built-in `zlib` into a `https://app.diagrams.net/#R...` link. Treat the URL as a copy of the diagram because the fragment contains its source.

### URL generation

Run this `node -e` command to read the `.drawio` file and print the URL (replace `DIAGRAM.drawio` with the actual filename):

```bash
node -e '
const fs = require("fs");
const zlib = require("zlib");
const xml = fs.readFileSync(process.argv[1], "utf8");
const compressed = zlib.deflateRawSync(encodeURIComponent(xml)).toString("base64");
console.log("https://app.diagrams.net/?grid=0&pv=0&border=10&edit=_blank#R" + encodeURIComponent(compressed));
' "DIAGRAM.drawio"
```

Use `#R` for native XML so the editor can open the encoded diagram directly.

Return the URL as a link. If the user asks to open it via Windows or WSL, pass it through a temporary `.url` shortcut when using `cmd.exe` to preserve the query and fragment. For a Mermaid-only input and explicit URL output, the helper's `--link` mode generates a Mermaid import URL. For diagrams that exceed the editor's URL length limit, deliver the local file.

Adapted from the Apache-2.0 [draw.io Codex skill](https://github.com/jgraph/drawio-mcp/tree/main/plugins/codex/drawio/skills/drawio). See [LICENSE](../LICENSE).

---
name: drawio
description: Create or edit native draw.io diagrams, show an interactive draw.io preview, or export a diagram with embedded editable data.
---

# Draw.io

Trace the requested actors, states and connections before choosing an output. Use Mermaid for standard flows and sequences that can be converted automatically. Use native XML for precise layout, custom shapes or a local file without a Mermaid converter. For an edit, preserve unaffected pages, cell IDs and layout.

- **Interactive preview:** When the user wants draw.io in the chat and diagram content is authorized for the configured service, discover tools with `tool_search`. Use `drawio__open_drawio_mermaid` or `drawio__open_drawio_xml` with the full source in `content`, or use the discovered schema for `drawio__create_diagram`. A successful supported call offers **Preview** in Oxide Desktop. Return the editor link if provided. If the tool is unavailable or the diagram must stay local, deliver a native file.
- **Editable file:** Write a `.drawio` file. With draw.io Desktop installed, convert Mermaid via `drawio -x -f xml -o diagram.drawio diagram.mmd`. Another option is `node scripts/mermaid-to-drawio.js diagram.mmd -o diagram.drawio` using the helper in this skill folder. It needs Node.js 18+, Chromium or a compatible browser and online viewer assets. If conversion is unavailable or the diagram must stay offline, use the [native XML example](references/native-xml.md).
- **Export or editor URL:** Build and validate the native file first. Follow [Desktop CLI and URL instructions](references/desktop-cli.md) for PNG, SVG or PDF with embedded diagram data, optional layout, or a URL requested by the user. Keep source files that existed before the task or are part of the deliverable. An editor URL contains recoverable diagram source and should follow the same sharing scope as the file.

Parse native XML and verify page count, connectors and changed labels. Inspect the actual output in a compatible renderer when available. For exports, check size and clipping and reopen in draw.io to verify editability if possible. Return the verified file or link and identify any rendering or editability checks that could not run.

Adapted and reorganized from the Apache-2.0 [draw.io Codex skill](https://github.com/jgraph/drawio-mcp/tree/main/plugins/codex/drawio/skills/drawio). See [LICENSE](LICENSE).

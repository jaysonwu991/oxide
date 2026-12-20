---
name: interactive-preview
description: Build a local interactive HTML demo, prototype or dashboard that readers can try in a browser.
---

Identify the primary action, the input that drives it and the visible result. For an existing app, follow its stack and normal entry points. For a standalone preview, prefer a self-contained HTML file with local styles, scripts and data. If a local server is needed, provide the launch command. Label sample data and keep private data and credentials out of browser code and remote requests.

Implement a working path from initial state through a meaningful change and back to reset where relevant. Keep controls semantic and keyboard-operable with visible focus. Show empty or invalid states when the controls can reach them. Insert untrusted content as text rather than HTML.

Open the preview and test a known input against its expected output. Exercise the main controls with keyboard and pointer, then check narrow and wide layouts, console errors and offline behavior if promised. Without a browser, run available syntax or logic checks and identify the interaction and layout checks that remain. Return the local entry path or preview.

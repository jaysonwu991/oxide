---
name: interactive-preview
description: Build local interactive HTML demos and dashboards.
---

Identify the main user action and what should visibly change. Use the project's existing UI stack for integrated work. For a standalone preview prefer a self-contained HTML file with local styles and scripts. Use supplied data within scope or label sample data clearly. Never embed credentials or send private data to third parties.

Build the smallest complete interaction. Include initial, empty, invalid and reset states where relevant. Use semantic controls, explicit labels, keyboard navigation, visible focus and a responsive layout. Insert untrusted content as text. Avoid remote dependencies for offline previews.

Open the result in an available browser, exercise the primary action and reset, check narrow and wide layouts, and inspect console errors. If no browser is available, run syntax and logic checks and state the remaining visual checks. Return the entry path and launch steps if needed. Keep the preview local unless publication was requested.

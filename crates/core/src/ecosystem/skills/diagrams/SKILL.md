---
name: diagrams
description: Explain system boundaries, processes or event sequences with Mermaid or a rendered technical diagram.
---

Choose one question the diagram should answer. Use a flowchart for boundaries or decision branches, a sequence diagram for messages over time, and a state diagram for event-driven transitions. For an editable draw.io file or a draw.io preview, use the draw.io workflow if available.

Trace the relevant behavior in code or source material before drawing. Include the failure path, retry limit or handoff when it changes the answer. Use directional edges with verbs and name what crosses a boundary. In sequences show asynchronous responses and conditional branches where they matter. In state diagrams put the trigger or guard on the transition. Mark inferred behavior explicitly.

Use stable IDs and short labels. Keep the overview readable and split dense detail into a second view only if needed. Deliver fenced Mermaid for inline use or editable source plus the requested export. Avoid secrets and executable links.

Check direction, branch labels and terminal states against the source. Parse or render with an available Mermaid renderer and inspect crossings and clipped labels at the intended size. Report which checks ran if rendering was unavailable.

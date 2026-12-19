---
name: diagrams
description: Diagram processes, architecture and event sequences.
---

Identify the boundary, actors and relationship to explain. Trace actual connections from the supplied specification or code, including error paths and asynchronous steps. Label uncertain edges or omit them and list the open question.

Choose a Mermaid flowchart for branches and dependencies, a sequence diagram for ordered interactions, or a state diagram for transitions. Use stable simple IDs, quoted labels where needed and short verb labels on edges. Split unrelated flows and keep the main path readable. Avoid embedding secrets or executable links.

Check every edge against the source, including direction, retries and terminal states. Validate with a local renderer when available. Return fenced Mermaid for inline viewing or the requested exported file with editable source. Note unverified rendering and explain any assumptions outside the diagram.

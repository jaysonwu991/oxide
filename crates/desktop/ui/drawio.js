(() => {
  let viewer;

  function diagram(name, args, output) {
    const format = {
      drawio__open_drawio_mermaid: "mermaid",
      drawio__open_drawio_xml: "xml",
      drawio__open_drawio_csv: "csv",
    }[name];
    if (format) return diagramPayload({ [format]: args.content });
    if (name !== "drawio__create_diagram" && name !== "drawio__create_semantic_diagram") return null;

    // Oxide joins MCP text blocks with newlines. The app server's first block
    // contains the rendered source and layout options as a single JSON line.
    let result;
    try {
      result = JSON.parse(output.split("\n", 1)[0]);
    } catch {
      // Older or tool-only servers can return just an editor link.
    }
    return diagramPayload(result) ?? diagramPayload(args);
  }

  function diagramPayload(source) {
    for (const key of ["xml", "mermaid", "csv", "plantuml"]) {
      const value = source?.[key];
      if (typeof value === "string" && value.trim() && value.length <= 2_000_000) {
        const payload = { [key]: value };
        for (const option of ["postLayout", "direction", "routing"]) {
          if (typeof source[option] === "string") payload[option] = source[option];
        }
        return payload;
      }
    }
    return null;
  }

  function editorLink(text) {
    const match = /https:\/\/app\.diagrams\.net\/(?:\?[^\s#]*)?(#(?:R|create=)[^\s"'<>]+)/.exec(text);
    // Drop server-provided query options, including plugins and redirects.
    return match && "https://app.diagrams.net/" + match[1];
  }

  function card(name, args, output, invoke, openExternal) {
    if (!output) return null;
    const input = diagram(name, args, output);
    if (!input) return null;
    const panel = document.createElement("section");
    panel.className = "drawio-card";
    const bar = document.createElement("div");
    const label = document.createElement("strong");
    label.textContent = "draw.io";
    bar.append(label);
    panel.append(bar);
    function action(title, click) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = title;
      button.onclick = click;
      bar.append(button);
      return button;
    }
    const status = document.createElement("span");
    status.setAttribute("role", "status");
    let link = editorLink(output);
    let frame, channel, timer;
    function close(message = "") {
      clearTimeout(timer);
      channel?.port1.close();
      frame?.remove();
      frame = null;
      expand.hidden = true;
      expand.textContent = "Full screen";
      toggle.textContent = "Preview";
      status.textContent = message;
      panel.classList.remove("drawio-expanded");
    }
    const toggle = action("Preview", async () => {
      if (frame) return close();
      status.textContent = "Loading viewer…";
      toggle.textContent = "Close preview";
      const target = document.createElement("iframe");
      frame = target;
      target.title = "Interactive draw.io diagram";
      target.setAttribute("sandbox", "allow-scripts");
      target.referrerPolicy = "no-referrer";
      timer = setTimeout(() => close("Viewer timed out. Try again."), 35000);
      try {
        viewer ??= invoke("drawio_viewer").catch((error) => {
          viewer = null;
          throw error;
        });
        const html = await viewer;
        if (target !== frame) return;
        const pipe = new MessageChannel();
        channel = pipe;
        pipe.port1.onmessage = ({ data }) => {
          if (frame !== target) return;
          if (data === "ready") {
            clearTimeout(timer);
            status.textContent = "";
            expand.hidden = false;
          } else if (typeof data === "string" && editorLink(data)) {
            link = editorLink(data);
            edit.hidden = false;
            status.textContent = "Select Open in draw.io to continue.";
          }
        };
        target.addEventListener("load", () => {
          if (frame !== target) return;
          target.contentWindow.postMessage({ html, input, theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light" }, "*", [pipe.port2]);
        }, { once: true });
        target.src = "drawio-sandbox.html";
        panel.append(target);
      } catch {
        if (target === frame) close("Viewer unavailable. Try again.");
      }
    });
    toggle.title = "Load the online draw.io viewer and its assets";
    const expand = action("Full screen", () => {
      const expanded = panel.classList.toggle("drawio-expanded");
      expand.textContent = expanded ? "Exit full screen" : "Full screen";
    });
    expand.hidden = true;
    const edit = action("Open in draw.io", () => link && openExternal(link));
    edit.hidden = !link;
    panel.append(status);
    return panel;
  }

  globalThis.OxideDrawio = { card };
})();

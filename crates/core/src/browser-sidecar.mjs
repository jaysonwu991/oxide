#!/usr/bin/env node
// Optional local browser sidecar for Oxide. It launches an existing Chrome or
// Chromium in an isolated profile, speaks CDP through the browser's built-in
// WebSocket, and exposes a small token-protected HTTP surface on localhost.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const token = randomBytes(24).toString("hex");
const ACTION_SETTLE_MS = 250;
let chrome = null;
let socket = null;
let sessionId = null;
let nextId = 1;
let connecting = null;
const pending = new Map();

function chromeCandidates() {
  if (process.env.OXIDE_BROWSER_BIN) return [process.env.OXIDE_BROWSER_BIN];
  if (process.platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    ];
  }
  if (process.platform === "win32") {
    return [
      path.join(process.env.PROGRAMFILES || "", "Google/Chrome/Application/chrome.exe"),
      path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft/Edge/Application/msedge.exe"),
    ];
  }
  return [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/microsoft-edge",
  ];
}

function existingChrome() {
  return chromeCandidates().find((candidate) => candidate && fs.existsSync(candidate));
}

async function startChrome() {
  if (socket?.readyState === WebSocket.OPEN) return;
  if (connecting) return connecting;
  connecting = (async () => {
    const executable = existingChrome();
    if (!executable) {
      throw new Error("Chrome or Chromium was not found; set OXIDE_BROWSER_BIN to its executable");
    }
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "oxide-browser-"));
    chrome = spawn(executable, [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    chrome.profile = profile;
    const child = chrome;
    const ws = await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error("Chrome did not expose a debugging endpoint")), 10000);
      child.stderr.on("data", (chunk) => {
        buffer += chunk.toString();
        const match = buffer.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Chrome exited before it was ready (${code})`));
      });
    });
    child.on("exit", () => {
      if (chrome === child) chrome = null;
      socket = null;
      sessionId = null;
    });
    await connect(ws);
  })();
  try {
    await connecting;
  } finally {
    connecting = null;
  }
}

async function connect(url) {
  socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("could not connect to Chrome DevTools")), { once: true });
  });
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (!message.id || !pending.has(message.id)) return;
    const entry = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message || "CDP command failed"));
    else entry.resolve(message.result || {});
  });
  const target = await cdp("Target.createTarget", { url: "about:blank" });
  const attached = await cdp("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  sessionId = attached.sessionId;
  await cdp("Page.enable");
  await cdp("Runtime.enable");
}

function cdp(method, params = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return Promise.reject(new Error("browser is not connected"));
  }
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({
      id,
      method,
      params,
      ...(sessionId && !method.startsWith("Target.") ? { sessionId } : {}),
    }));
  });
}

async function evaluate(expression) {
  const result = await cdp("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.text || result.exceptionDetails.exception?.description || "page evaluation failed");
  }
  return result.result?.value;
}

async function waitReady() {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await evaluate("document.readyState");
    if (state === "interactive" || state === "complete") return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function selector(input) {
  if (!input) throw new Error("selector is required");
  return JSON.stringify(String(input));
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, ACTION_SETTLE_MS));
}

async function action(name, input = {}) {
  await startChrome();
  switch (name) {
    case "status": {
      const value = await evaluate(`({title: document.title, url: location.href, readyState: document.readyState})`);
      return value;
    }
    case "navigate": {
      if (!input.url || !/^https?:\/\//i.test(input.url)) throw new Error("navigate requires an http(s) URL");
      const result = await cdp("Page.navigate", { url: input.url });
      if (result.errorText) throw new Error(result.errorText);
      await waitReady();
      return { url: input.url, title: await evaluate("document.title") };
    }
    case "snapshot": {
      const limit = Math.max(1000, Math.min(Number(input.limit) || 30000, 60000));
      return await evaluate(`(() => {
        const text = (document.body?.innerText || "").slice(0, ${limit});
        const links = [...document.querySelectorAll("a[href]")].slice(0, 100).map(a => ({
          text: (a.innerText || "").trim().slice(0, 200),
          href: a.href
        }));
        return { title: document.title, url: location.href, text, links };
      })()`);
    }
    case "click": {
      const result = await evaluate(`(() => {
        const el = document.querySelector(${selector(input.selector)});
        if (!el) return false;
        el.scrollIntoView({block: "center"});
        el.click();
        return true;
      })()`);
      if (!result) throw new Error(`no element matches ${input.selector}`);
      await settle();
      return { clicked: input.selector, url: await evaluate("location.href") };
    }
    case "type": {
      const result = await evaluate(`(() => {
        const el = document.querySelector(${selector(input.selector)});
        if (!el) return false;
        el.focus();
        if ("value" in el) el.value = ${JSON.stringify(String(input.text || ""))};
        else el.textContent = ${JSON.stringify(String(input.text || ""))};
        el.dispatchEvent(new Event("input", {bubbles: true, composed: true}));
        el.dispatchEvent(new Event("change", {bubbles: true}));
        if (${Boolean(input.submit)}) {
          if (el.form?.requestSubmit) el.form.requestSubmit();
          else el.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true}));
        }
        return true;
      })()`);
      if (!result) throw new Error(`no element matches ${input.selector}`);
      await settle();
      return { typed: input.selector, submitted: Boolean(input.submit), url: await evaluate("location.href") };
    }
    case "screenshot": {
      const params = {
        format: "png",
        captureBeyondViewport: Boolean(input.full_page),
      };
      if (input.full_page) {
        const metrics = await cdp("Page.getLayoutMetrics");
        const size = metrics.cssContentSize || metrics.contentSize;
        if (size) {
          params.clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 };
        }
      }
      const shot = await cdp("Page.captureScreenshot", params);
      const destination = path.resolve(
        input.path || path.join(os.tmpdir(), `oxide-browser-${Date.now()}.png`),
      );
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, Buffer.from(shot.data, "base64"));
      return { path: destination, url: await evaluate("location.href") };
    }
    default:
      throw new Error(`unknown browser action: ${name}`);
  }
}

const server = http.createServer(async (request, response) => {
  response.setHeader("content-type", "application/json");
  if (request.method === "GET" && request.url === "/health") {
    response.end(JSON.stringify({ ok: true }));
    return;
  }
  if (request.method !== "POST" || request.url !== "/action") {
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not found" }));
    return;
  }
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
    if (body.length > 1_000_000) request.destroy();
  });
  request.on("end", async () => {
    try {
      const input = JSON.parse(body || "{}");
      if (input.token !== token) throw new Error("invalid sidecar token");
      const result = await action(String(input.action || ""), input);
      response.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      response.statusCode = 400;
      console.error("[oxide-browser] action failed:", error?.stack || error);
      response.end(JSON.stringify({ ok: false, error: "browser action failed" }));
    }
  });
});

server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  process.stdout.write(`READY ${JSON.stringify({ url: `http://127.0.0.1:${address.port}`, token })}\n`);
});

function close() {
  try { socket?.close(); } catch {}
  try { chrome?.kill("SIGTERM"); } catch {}
  try { if (chrome?.profile) fs.rmSync(chrome.profile, { recursive: true, force: true }); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}

process.on("SIGINT", close);
process.on("SIGTERM", close);
const parentPid = Number(process.env.OXIDE_PARENT_PID || 0);
if (parentPid > 0) {
  setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      close();
    }
  }, 2000).unref();
}

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");
const { appDataHtml, artifactResponse, batchResponse, largeArtifact } = require("./fixtures/batchexecute.cjs");

const extractorSource = readFileSync("src/lib/extractor.js", "utf8");
const interceptorSource = readFileSync("src/content/network-interceptor.js", "utf8");
const contentSource = readFileSync("src/content/content.js", "utf8");
const popupSource = readFileSync("src/popup/popup.js", "utf8");
const channel = "notebooklm2anki";
const origin = "https://notebook.google.com";
const rpcUrl = origin + "/_/LabsTailwindUi/data/batchexecute?rpcids=v9rmvd&source-path=/notebook/notebook-a";
const turn = () => new Promise(resolve => setImmediate(resolve));
const never = () => new Promise(() => {});

function study(id) {
  return artifactResponse(appDataHtml({ flashcards: [{ f: id, b: "Answer" }] }), id, id);
}

function form(id) {
  return {
    body: new URLSearchParams({ "f.req": JSON.stringify([[["v9rmvd", JSON.stringify([id]), null, "generic"]]]) })
  };
}

function response(text) {
  const result = { ok: true, text: async () => text, clone: () => result };
  return result;
}

function element() {
  const classes = new Set();
  const children = new Map();
  return {
    dataset: {},
    listeners: {},
    value: "",
    classList: {
      add: name => classes.add(name),
      remove: name => classes.delete(name),
      contains: name => classes.has(name),
      toggle: (name, enabled) => enabled ? classes.add(name) : classes.delete(name)
    },
    setAttribute() {},
    removeAttribute() {},
    addEventListener(name, callback) { this.listeners[name] = callback; },
    querySelector(selector) {
      if (!children.has(selector)) children.set(selector, element());
      return children.get(selector);
    },
    getClientRects: () => [1]
  };
}

function mockDocument() {
  const elements = new Map();
  const frames = [];
  const listeners = {};
  const anchor = element();
  anchor.parentElement = { insertBefore: child => elements.set(child.id, child) };
  return {
    title: "Synthetic Notebook",
    scripts: [],
    frames,
    addEventListener: (name, listener) => { listeners[name] = listener; },
    frameLoaded: frame => listeners.load({ target: frame }),
    head: { append: node => elements.set(node.id, node) },
    documentElement: { append: node => elements.set(node.id, node) },
    body: {},
    createElement: element,
    getElementById: id => elements.get(id) ?? null,
    querySelector: () => null,
    querySelectorAll(selector) {
      if (selector === "iframe") return frames;
      return selector === 'button[aria-label="Download"]' ? [anchor] : [];
    }
  };
}

function createPage({ pathname = "/notebook/notebook-a", fetch = never, sendMessage = never } = {}) {
  const listeners = new Map();
  const messages = [];
  const timers = new Map();
  const document = mockDocument();
  const location = { origin, pathname, get href() { return origin + this.pathname; } };
  const window = {
    fetch,
    location,
    WIZ_global_data: { SNlM0e: "synthetic-session" },
    addEventListener(event, listener) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(listener);
    },
    postMessage(data) {
      messages.push(data);
      queueMicrotask(() => emitMessage(data, window));
    }
  };
  window.top = window;
  function emitMessage(data, source = window) {
    for (const listener of listeners.get("message") ?? []) listener({ data, source, origin });
  }
  class MockXhr {
    open() {}
    send() {}
    addEventListener(type, callback) { this[type] = callback; }
  }
  const context = vm.createContext({
    window, document, location, console, URL, URLSearchParams, AbortController,
    XMLHttpRequest: MockXhr,
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: queueMicrotask,
    setTimeout(callback, milliseconds) {
      const handle = Symbol();
      timers.set(handle, { callback, milliseconds });
      return handle;
    },
    clearTimeout: handle => timers.delete(handle),
    chrome: { runtime: { sendMessage } }
  });
  vm.runInContext(extractorSource, context);
  vm.runInContext(popupSource.slice(popupSource.indexOf("async function fetchGeminiNotebookPayloadsInPage")), context);
  return {
    window, document, location, messages, emitMessage, MockXhr,
    installInterceptor: () => vm.runInContext(interceptorSource, context),
    installContent: () => vm.runInContext(contentSource, context),
    lookup: () => context.fetchGeminiNotebookPayloadsInPage(),
    fireTimer(milliseconds) {
      const entry = [...timers.entries()].find(([, timer]) => timer.milliseconds === milliseconds);
      assert.ok(entry, `expected a ${milliseconds} ms timer`);
      const [handle, timer] = entry;
      timers.delete(handle);
      timer.callback();
    }
  };
}

test("intercepts the large fetch and uses compact MAIN output on a cache hit", async () => {
  let requests = 0;
  const raw = largeArtifact();
  const page = createPage({ fetch: async () => {
    requests += 1;
    return response(raw);
  } });
  page.installInterceptor();
  await page.window.fetch(rpcUrl, form("artifact-a"));
  await turn();

  const result = await page.lookup();
  assert.equal(requests, 1);
  assert.equal(result.source, "capture");
  assert.equal(result.items[0].flashcards.length, 68);
  assert.equal(result.items[0].quizzes.length, 1);
  const cache = JSON.stringify(page.window.__N2A_CAPTURED__.responses);
  const delivered = JSON.stringify(page.messages);
  assert.ok(Buffer.byteLength(cache) < 12_000);
  assert.ok(Buffer.byteLength(delivered) < 12_000);
  assert.doesNotMatch(cache + delivered, /data-app-data|topics|<script>|f\.req/);
});

test("XHR matches request identity on exact routes and ignores unknown captures", async () => {
  let directCalls = 0;
  const page = createPage({
    pathname: "/notebook/notebook-a/artifact/artifact-a",
    fetch: async (_url, { body }) => {
      directCalls += 1;
      const params = JSON.parse(new URLSearchParams(body).get("f.req"))[0][0][1];
      assert.deepEqual(JSON.parse(params), ["artifact-a"]);
      return response(study("artifact-a"));
    }
  });
  page.installInterceptor();
  for (const id of ["artifact-b", ""]) {
    const xhr = new page.MockXhr();
    xhr.open("POST", rpcUrl);
    xhr.send(id ? form(id).body : "");
    xhr.status = 200;
    xhr.responseText = study(id || "unknown");
    xhr.load();
  }
  assert.equal(page.window.__N2A_CAPTURED__.getCurrentCapture(), undefined);
  assert.equal(page.messages.length, 0);
  const result = await page.lookup();
  assert.equal(directCalls, 1);
  assert.equal(result.source, "direct");
  assert.equal(result.items[0].flashcards[0].front, "artifact-a");
  assert.equal(page.window.__N2A_CAPTURED__.responses.length, 2);
});

test("a delayed response is bound to the original notebook and artifact", async () => {
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  const page = createPage({ fetch: () => pending });
  page.installInterceptor();
  const request = page.window.fetch(rpcUrl, form("artifact-a"));
  page.location.pathname = "/notebook/notebook-b/artifact/artifact-b";
  finish(response(study("artifact-a")));
  await request;
  await turn();
  assert.equal(page.messages.length, 0);
  assert.equal(page.window.__N2A_CAPTURED__.getCurrentCapture(), undefined);
  page.location.pathname = "/notebook/notebook-a/artifact/artifact-a";
  assert.equal((await page.lookup()).items[0].flashcards[0].front, "artifact-a");
});

test("direct notebook fallback gives partial results when a detail body stalls", async () => {
  const requests = [];
  const page = createPage({ fetch: async (url, { body, signal }) => {
    const id = new URL(url).searchParams.get("rpcids");
    const params = JSON.parse(new URLSearchParams(body).get("f.req"))[0][0][1];
    requests.push({ id, signal });
    if (id === "gArtLc") {
      const rows = ["fast", "stalled", "failed"].map(name => [name, name, 4, null, 3]);
      return response(batchResponse("gArtLc", [rows]));
    }
    const [artifact] = JSON.parse(params);
    if (artifact === "stalled") return { ok: true, text: never };
    if (artifact === "failed") throw new Error("Synthetic request failure");
    return response(study(artifact));
  } });
  const lookup = page.lookup();
  await turn();
  assert.equal(requests.length, 4);
  assert.ok(requests.every(({ signal }) => signal === requests[0].signal));
  page.fireTimer(5000);
  const result = await lookup;
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(result.source, "timeout");
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].flashcards[0].front, "fast");
});

test("direct artifact completion for a previous route is discarded", async () => {
  let finish;
  const page = createPage({
    pathname: "/notebook/notebook-a/artifact/artifact-a",
    fetch: () => new Promise(resolve => { finish = resolve; })
  });
  const lookup = page.lookup();
  page.location.pathname = "/notebook/notebook-a/artifact/artifact-b";
  finish(response(study("artifact-a")));
  const result = await lookup;
  assert.equal(result.source, "route-changed");
  assert.equal(result.items.length, 0);
});

test("direct notebook lookup selects the open localized artifact beyond the first five rows", async () => {
  const activeTitle = "当前制品";
  const rows = Array.from({ length: 5 }, (_, index) => [`other-${index}`, "Other", 4, null, 3]);
  rows.push(["active", activeTitle, 4, null, 3]);
  const requested = [];
  const page = createPage({ fetch: async (url, { body }) => {
    if (new URL(url).searchParams.get("rpcids") === "gArtLc") {
      return response(batchResponse("gArtLc", [rows]));
    }
    const [artifact] = JSON.parse(JSON.parse(new URLSearchParams(body).get("f.req"))[0][0][1]);
    requested.push(artifact);
    return response(study(artifact));
  } });
  page.document.querySelector = selector => selector.includes('[aria-label="制品标题"]')
    ? { value: activeTitle } : null;
  const result = await page.lookup();
  assert.deepEqual(requested, ["active"]);
  assert.equal(result.items[0].flashcards[0].front, "active");
});

async function scanPopup(executeScript) {
  const nodes = new Map();
  const logs = [];
  const document = {
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, element());
      return nodes.get(id);
    }
  };
  const context = vm.createContext({
    document,
    URL,
    sanitizeDeckName: (value, fallback) => value || fallback,
    console: { debug: (...args) => logs.push(args) },
    chrome: { tabs: { query: async () => [{ id: 1, url: origin }] }, scripting: { executeScript } }
  });
  const popup = popupSource.slice(popupSource.indexOf("const elements"));
  vm.runInContext(popup.replace(/^bindEvents\(\);\s*initialize\(\);$/m, ""), context);
  await vm.runInContext("scanActiveTab()", context);
  assert.equal(nodes.get("btn-refresh").classList.contains("is-loading"), false);
  assert.equal(nodes.get("content-loading").classList.contains("hidden"), true);
  return { nodes, logs };
}

test("popup displays counts after allFrames fails and sends no payload back to the page", async () => {
  const page = createPage({ fetch: async () => response(largeArtifact()) });
  page.installInterceptor();
  await page.window.fetch(rpcUrl, form("artifact-a"));
  await turn();
  const { nodes } = await scanPopup(async call => {
    if (call.target.allFrames) throw new Error("Frame access denied");
    assert.equal(call.world, "MAIN");
    assert.equal(call.args, undefined);
    return [{ result: await page.lookup() }];
  });
  assert.equal(nodes.get("flashcard-count").textContent, 68);
  assert.equal(nodes.get("quiz-count").textContent, 1);
});

test("popup empty copy stays clean and the fallback status goes to console.debug", async () => {
  const { nodes, logs } = await scanPopup(async call => call.target.allFrames
    ? [{ result: null }] : [{ result: { source: "timeout", items: [] } }]);
  assert.equal(nodes.get("no-content").querySelector("strong").textContent, "No study content found");
  assert.match(nodes.get("no-content").querySelector("p").textContent, /Generate a quiz or flashcards/);
  assert.equal(logs[0][1].source, "timeout");
});

test("in-page button replays early capture, sends current artifact, and exits on Anki rejection", async () => {
  const sent = [];
  const page = createPage({
    pathname: "/notebook/notebook-a/artifact/artifact-a",
    fetch: async (_url, { body }) => {
      const [id] = JSON.parse(JSON.parse(body.get("f.req"))[0][0][1]);
      return response(study(id));
    },
    sendMessage: async request => {
      sent.push(request);
      return { success: false, error: "Anki rejected synthetic export" };
    }
  });
  page.installInterceptor();
  await page.window.fetch(rpcUrl, form("artifact-a"));
  await turn();
  const staleRequests = [];
  const oldFrame = { postMessage: request => staleRequests.push(request) };
  const lateFrame = { postMessage: request => staleRequests.push(request) };
  const unknownFrame = { postMessage: request => staleRequests.push(request) };
  page.document.frames.push({ contentWindow: oldFrame }, { contentWindow: lateFrame });
  page.installContent();
  await turn();
  const button = page.document.getElementById("notebooklm-to-anki-btn");
  assert.equal(button.dataset.state, "ready");
  const click = () => button.listeners.click({ preventDefault() {}, stopPropagation() {} });

  const readyFromA = { channel, action: "miner-ready", count: 100 };
  page.emitMessage(readyFromA, oldFrame);
  page.location.pathname = "/notebook/notebook-a/artifact/artifact-b";
  page.emitMessage(readyFromA, lateFrame);
  click();
  assert.equal(button.dataset.state, "preparing");
  await page.window.fetch(rpcUrl, form("artifact-b"));
  await turn();
  page.emitMessage(readyFromA, oldFrame);
  page.emitMessage(readyFromA, lateFrame);
  page.emitMessage(readyFromA, unknownFrame);
  click();
  await turn();
  assert.equal(staleRequests.length, 0);
  assert.equal(sent[0].data.flashcards[0].front, "artifact-b");
  assert.equal(button.dataset.state, "error");

  page.location.pathname = "/notebook/other-notebook";
  click();
  assert.equal(sent.length, 1);
  assert.equal(button.dataset.state, "preparing");
  const freshRequests = [];
  const newFrame = { postMessage: request => freshRequests.push(request) };
  page.document.frames.push({ contentWindow: newFrame });
  page.emitMessage({ ...readyFromA, count: 1 }, newFrame);
  click();
  assert.equal(freshRequests[0].action, "export-request");
  page.fireTimer(12000);
  assert.equal(button.dataset.state, "error");
});

test("a pending Anki call from a compact capture exits the loading state at the export deadline", async () => {
  const page = createPage();
  page.installContent();
  await turn();
  page.emitMessage({
    channel, action: "rpc-captured",
    capture: { notebookId: "notebook-a", data: { title: "Test", flashcards: [{ front: "Q", back: "A" }], quizzes: [] } }
  });
  const button = page.document.getElementById("notebooklm-to-anki-btn");
  button.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(button.dataset.state, "loading");
  page.fireTimer(12000);
  assert.equal(button.dataset.state, "error");
});

test("a reused iframe becomes ready only after its new document answers the route probe", async () => {
  const page = createPage({ pathname: "/notebook/notebook-a/artifact/artifact-a" });
  const sent = [];
  const child = createPage({ sendMessage: async request => {
    sent.push(request);
    return { success: true, count: 1 };
  } });
  child.window.top = { postMessage: message => queueMicrotask(() => page.emitMessage(message, source)) };
  const source = { postMessage: message => queueMicrotask(() => child.emitMessage(message, child.window.top)) };
  const frame = { tagName: "IFRAME", src: "https://frame.invalid/a", contentWindow: source };
  page.document.frames.push(frame);
  page.installContent();
  await turn();
  const button = page.document.getElementById("notebooklm-to-anki-btn");
  const click = () => button.listeners.click({ preventDefault() {}, stopPropagation() {} });
  const ready = { channel, action: "miner-ready", count: 1 };
  page.emitMessage(ready, source);
  assert.equal(button.dataset.state, "ready");

  page.location.pathname = "/notebook/notebook-a/artifact/artifact-b";
  frame.src = "https://frame.invalid/b";
  page.document.frameLoaded(frame);
  page.emitMessage(ready, source);
  assert.equal(button.dataset.state, "preparing");
  await turn();

  child.document.querySelectorAll = selector => selector === "[data-app-data]"
    ? [{ getAttribute: () => '{"flashcards":[{"f":"Current artifact","b":"B"}]}' }] : [];
  child.installContent();
  await turn();
  assert.equal(button.dataset.state, "ready");
  click();
  await turn();
  assert.equal(sent[0].data.flashcards[0].front, "Current artifact");
  assert.equal(button.dataset.state, "success");
});

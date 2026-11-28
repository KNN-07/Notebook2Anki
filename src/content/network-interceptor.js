// Notebook2Anki - MAIN-world network interceptor for Gemini Notebook / NotebookLM batchexecute RPCs

(function installNetworkInterceptor() {
  "use strict";

  if (window.__N2A_INTERCEPTOR_INSTALLED__) return;
  window.__N2A_INTERCEPTOR_INSTALLED__ = true;

  const CHANNEL = "notebooklm2anki";
  const MAX_CAPTURED = 12;
  const RPC_ID = "v9rmvd";
  const extractor = globalThis.NotebookLM2AnkiExtractor;
  const nativeFetch = window.fetch;
  let sequence = 0;

  const responses = [];
  window.__N2A_CAPTURED__ = {
    responses,
    getCurrentCapture,
    fetch: nativeFetch?.bind(window)
  };

  function requestScope(url, body) {
    const address = String(url || "");
    const form = typeof body === "string" || body instanceof URLSearchParams ? String(body) : "";
    if (!address.includes("batchexecute") || (!address.includes(RPC_ID) && !form.includes(RPC_ID))) {
      return null;
    }
    const requestUrl = new URL(address, location.href);
    const route = extractor.getNotebookRoute(requestUrl.searchParams.get("source-path")) ||
      extractor.getNotebookRoute(location.pathname);
    if (!route) return null;

    return {
      notebookId: route.notebookId,
      artifactId: requestArtifactId(form),
      sequence: ++sequence
    };
  }

  function requestArtifactId(form) {
    try {
      const calls = JSON.parse(new URLSearchParams(form).get("f.req"))?.[0];
      const matching = calls?.filter(call => call?.[0] === RPC_ID);
      if (matching?.length !== 1) return "";
      const params = JSON.parse(matching[0][1]);
      return Array.isArray(params) && typeof params[0] === "string" ? params[0] : "";
    } catch {
      return "";
    }
  }

  function getCurrentCapture() {
    const current = extractor.getNotebookRoute(location.pathname);
    return responses.find(capture => extractor.matchesNotebookRoute(capture, current));
  }

  function publishCapture(capture) {
    if (capture) window.postMessage({ channel: CHANNEL, action: "rpc-captured", capture }, location.origin);
  }

  function recordResponse(scope, text) {
    const data = extractor.extractFromBatchExecute(text, "", RPC_ID);
    if (!data) return;

    const capture = { ...scope, data };
    responses.push(capture);
    responses.sort((a, b) => b.sequence - a.sequence);
    if (responses.length > MAX_CAPTURED) responses.length = MAX_CAPTURED;
    if (getCurrentCapture() === capture) publishCapture(capture);
  }

  window.addEventListener("message", event => {
    if (event.source === window && event.origin === location.origin &&
        event.data?.channel === CHANNEL && event.data.action === "rpc-capture-request") {
      publishCapture(getCurrentCapture());
    }
  });

  // Wrap window.fetch
  if (typeof nativeFetch === "function") {
    window.fetch = function patchedFetch(input, init) {
      const url = typeof input === "string" ? input : input?.url || input?.href;
      const scope = requestScope(url, init?.body);
      const promise = nativeFetch.apply(this, arguments);
      if (scope) {
        promise
          .then(response => {
            if (!response || !response.ok) return;
            return response.clone().text().then(text => recordResponse(scope, text));
          })
          .catch(() => {});
      }
      return promise;
    };
  }

  // Wrap XMLHttpRequest
  const nativeOpen = XMLHttpRequest.prototype.open;
  const nativeSend = XMLHttpRequest.prototype.send;

  XMLHttpRequest.prototype.open = function patchedOpen(method, url) {
    this.__n2aUrl = typeof url === "string" ? url : String(url || "");
    return nativeOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function patchedSend(body) {
    const scope = requestScope(this.__n2aUrl, body);
    if (scope) {
      this.addEventListener("load", () => {
        try {
          if (this.status >= 200 && this.status < 300 && typeof this.responseText === "string") {
            recordResponse(scope, this.responseText);
          }
        } catch {
          // Ignore non-text XHR responses.
        }
      });
    }
    return nativeSend.apply(this, arguments);
  };
})();

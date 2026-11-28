// NotebookLM2Anki - Shared page extractor for classic content-script contexts

(function registerExtractor(global) {
  "use strict";

  if (global.NotebookLM2AnkiExtractor) return;

  const UNKNOWN_TITLE = "Unknown Notebook";
  const MAX_WALK_NODES = 10000;
  const MAX_WALK_DEPTH = 20;
  const STUDY_KEYS = new Set(["quiz", "quizzes", "flashcards", "studycards", "cards", "deck", "mostrecentquery"]);
  const TEXT_KEYS = [
    "text", "markdown", "content", "plainText", "value", "children", "parts", "runs", "flashcardContentBlock"
  ];

  function extractFromPage(doc = document) {
    const roots = collectDataAppRoots(doc);
    if (roots.length === 0) return null;

    const aggregate = newExtraction();
    for (const root of roots) {
      appendStudyData(parseAppData(root.getAttribute("data-app-data")), aggregate);
    }
    debugEmptyFlashcards(aggregate);
    return finalizeExtraction(aggregate, getNotebookTitle(doc));
  }

  function collectDataAppRoots(rootNode, visited = new Set()) {
    if (!rootNode || visited.has(rootNode)) return [];
    visited.add(rootNode);

    const found = [];
    if (typeof rootNode.querySelectorAll === "function") {
      found.push(...rootNode.querySelectorAll("[data-app-data]"));

      const allElements = rootNode.querySelectorAll("*");
      for (const el of allElements) {
        if (el.shadowRoot) {
          found.push(...collectDataAppRoots(el.shadowRoot, visited));
        }
        if (el.tagName === "IFRAME") {
          try {
            if (el.contentDocument) {
              found.push(...collectDataAppRoots(el.contentDocument, visited));
            }
          } catch {
            // Cross-origin iframe; handled separately via allFrames or RPC.
          }
        }
      }
    }
    return found;
  }

  function* readHtmlData(html) {
    if (typeof html !== "string") return;
    const attributes = /\sdata-app-data\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    for (const match of html.matchAll(attributes)) {
      const data = parseAppData(decodeHtml(match[1] ?? match[2]));
      if (data) yield data;
    }
  }

  function extractFromHtml(html, fallbackTitle = "") {
    const aggregate = newExtraction();
    for (const data of readHtmlData(html)) appendStudyData(data, aggregate);
    return finishRpcExtraction(aggregate, fallbackTitle);
  }

  function* readBatchExecutePayloads(rawText, rpcId) {
    if (typeof rawText !== "string") return;
    for (const line of rawText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("[")) continue;
      let chunk;
      try {
        chunk = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!Array.isArray(chunk)) continue;
      for (const entry of chunk) {
        if (!Array.isArray(entry) || entry[0] !== "wrb.fr" || (rpcId && entry[1] !== rpcId)) continue;
        if (typeof entry[2] === "string") {
          try {
            yield JSON.parse(entry[2]);
          } catch {
            yield entry[2];
          }
        } else if (entry[2]) {
          yield entry[2];
        }
      }
    }
  }

  function extractFromBatchExecute(rawText, fallbackTitle = "", rpcId) {
    const aggregate = newExtraction();
    for (const payload of readBatchExecutePayloads(rawText, rpcId)) {
      if (!aggregate.title && Array.isArray(payload?.[0])) {
        aggregate.title = firstText(payload[0][1]);
      }
      appendStudyData(payload, aggregate, true);
    }
    return finishRpcExtraction(aggregate, fallbackTitle);
  }

  function finishRpcExtraction(aggregate, fallbackTitle) {
    debugEmptyFlashcards(aggregate);
    if (!aggregate.quizzes.length && !aggregate.flashcards.length) return null;
    return finalizeExtraction(aggregate, fallbackTitle || getNotebookTitle(global.document));
  }

  function debugEmptyFlashcards(aggregate) {
    if (!aggregate.flashcards.length && aggregate.firstFlashcard) {
      const { f, b } = aggregate.firstFlashcard;
      console.debug("[Notebook2Anki] flashcards[0] field shapes", {
        f: describeShape(f),
        b: describeShape(b)
      });
    }
  }

  function describeShape(value, depth = 0) {
    if (value === null) return { type: "null" };
    if (Array.isArray(value)) {
      return {
        type: "array",
        items: depth < 3 ? value.slice(0, 3).map(item => describeShape(item, depth + 1)) : undefined
      };
    }
    if (typeof value === "object") {
      const keys = Object.keys(value).slice(0, 10);
      return {
        type: "object",
        keys,
        fields: depth < 3 ? keys.map(key => describeShape(value[key], depth + 1)) : undefined
      };
    }
    return { type: typeof value };
  }

  function newExtraction() {
    return { title: "", quizzes: [], flashcards: [], firstFlashcard: null };
  }

  function finalizeExtraction(aggregate, fallbackTitle) {
    return {
      title: sanitizeDeckName(aggregate.title || fallbackTitle || UNKNOWN_TITLE),
      ...deduplicateStudyData(aggregate),
      extractedAt: new Date().toISOString()
    };
  }

  function extractFromData(data) {
    const aggregate = newExtraction();
    appendStudyData(data, aggregate);
    return { title: aggregate.title, ...deduplicateStudyData(aggregate) };
  }

  function deduplicateStudyData({ quizzes, flashcards }) {
    return {
      quizzes: deduplicate(quizzes, quiz => JSON.stringify([quiz.question, quiz.options.map(option => option.text)])),
      flashcards: deduplicate(flashcards, card => JSON.stringify([card.front, card.back]))
    };
  }

  function appendStudyData(data, aggregate, fromRpc = false) {
    const stack = [];
    const push = (value, depth, cardCollection) => {
      if (value && (typeof value === "object" || (fromRpc && typeof value === "string"))) {
        stack.push({ value, depth, cardCollection });
      }
    };
    push(data, 0, false);

    let visited = 0;
    while (stack.length && visited < MAX_WALK_NODES) {
      const { value, depth, cardCollection } = stack.pop();
      if (depth > MAX_WALK_DEPTH) continue;

      if (typeof value === "string") {
        const first = value[0];
        if (first === "{" || first === "[") {
          const parsed = parseAppData(value);
          if (parsed) {
            push(parsed, depth + 1, cardCollection);
            continue;
          }
        }
        if (value.includes("data-app-data")) {
          const candidates = Array.from(readHtmlData(value));
          if (!aggregate.title) aggregate.title = candidates.map(readDataTitle).find(Boolean) || "";
          for (let index = candidates.length - 1; index >= 0; index -= 1) {
            push(candidates[index], depth + 1, cardCollection);
          }
        }
        continue;
      }

      visited += 1;
      if (Array.isArray(value)) {
        for (let index = value.length - 1; index >= 0; index -= 1) {
          push(value[index], depth + 1, cardCollection);
        }
        continue;
      }

      if (!aggregate.title && depth === 0) aggregate.title = readDataTitle(value);
      if (!aggregate.firstFlashcard && value.flashcards?.[0]) {
        aggregate.firstFlashcard = value.flashcards[0];
      }

      const quiz = normalizeQuiz(value);
      if (quiz) aggregate.quizzes.push(quiz);
      const flashcard = normalizeFlashcard(value, cardCollection);
      if (flashcard) aggregate.flashcards.push(flashcard);

      // Study collections take priority over unrelated objects in the same wrapper.
      const entries = Object.entries(value);
      for (const priority of [false, true]) {
        for (let index = entries.length - 1; index >= 0; index -= 1) {
          const [key, child] = entries[index];
          const name = key.toLowerCase();
          if (name === "topics" || STUDY_KEYS.has(name) !== priority) continue;
          push(child, depth + 1, cardCollection || /flashcard|studycard|cards|deck/.test(name));
        }
      }
    }
  }

  function normalizeQuiz(candidate) {
    const question = firstText(candidate.question, candidate.prompt, candidate.questionText);
    const rawOptions = candidate.answerOptions || candidate.options || candidate.answers;
    if (!question || !Array.isArray(rawOptions) || rawOptions.length < 2) return null;

    const options = rawOptions
      .map(option => {
        if (typeof option === "string") {
          return { text: option.trim(), isCorrect: false, rationale: "" };
        }
        if (!option || typeof option !== "object") return null;

        return {
          text: firstText(option.text, option.answer, option.content, option.label, option),
          isCorrect: Boolean(option.isCorrect ?? option.correct ?? option.isAnswer),
          rationale: firstText(option.rationale, option.explanation, option.reason)
        };
      })
      .filter(option => option?.text)
      .slice(0, 4);

    if (options.length < 2) return null;

    return {
      type: "quiz",
      question,
      hint: firstText(candidate.hint, candidate.clue),
      archDiagram: firstText(candidate.archDiagram, candidate.diagram, candidate.image),
      options
    };
  }

  function normalizeFlashcard(candidate, namedCollection) {
    const knownShape =
      ("f" in candidate && "b" in candidate) ||
      ("front" in candidate && "back" in candidate) ||
      ("frontText" in candidate && "backText" in candidate) ||
      ("term" in candidate && "definition" in candidate) ||
      ("q" in candidate && "a" in candidate);
    if (!knownShape && !namedCollection) return null;

    const front = firstText(
      candidate.f,
      candidate.front,
      candidate.frontText,
      candidate.frontContent,
      candidate.term,
      candidate.q,
      candidate.question,
      candidate.prompt
    );
    const back = firstText(
      candidate.b,
      candidate.back,
      candidate.backText,
      candidate.backContent,
      candidate.definition,
      candidate.a,
      candidate.answer,
      candidate.response
    );
    if (!front || !back) return null;

    return { type: "flashcard", front, back };
  }

  function getNotebookTitle(doc) {
    if (!doc) return UNKNOWN_TITLE;
    const selectors = [
      "artifact-content-header h1.title",
      'input[aria-label="制品标题"]',
      'input[aria-label*="artifact title" i]',
      "input.title-input",
      'input[placeholder*="notebook" i]',
      'textarea[placeholder*="notebook" i]',
      '[data-testid*="title" i]',
      ".title-label",
      "main h1",
      "h1"
    ];

    for (const selector of selectors) {
      const element = doc.querySelector(selector);
      const value = "value" in (element || {}) ? element.value : element?.textContent;
      if (typeof value === "string" && value.trim()) return value.trim();
    }

    const pageTitle = String(doc.title || "")
      .replace(/^Gemini Notebook\s*(?:-|–|\|)\s*/i, "")
      .replace(/\s*(?:-|–|\|)\s*(?:NotebookLM|Gemini Notebook)\s*$/i, "")
      .trim();
    return pageTitle || UNKNOWN_TITLE;
  }

  function readDataTitle(data) {
    if (!data || typeof data !== "object") return "";
    return firstText(
      data.title,
      data.notebookTitle,
      data.notebook?.title,
      data.project?.title
    );
  }

  function parseAppData(value) {
    const input = String(value ?? "");
    if (!input) return null;

    try {
      return JSON.parse(input);
    } catch {
      let decoded = input;
      for (let pass = 0; pass < 2; pass += 1) {
        const next = decodeHtml(decoded);
        if (next === decoded) break;
        decoded = next;
        try {
          return JSON.parse(decoded);
        } catch {
          // Some NotebookLM payloads are encoded more than once.
        }
      }
      return null;
    }
  }

  function decodeHtml(value) {
    return value.replace(
      /&(?:quot|apos|amp|lt|gt|nbsp|#39|#x27|#x2F|#(\d+)|#x([\da-f]+));/gi,
      (entity, decimal, hexadecimal) => {
        const codePoint = decimal
          ? Number(decimal)
          : hexadecimal
            ? Number.parseInt(hexadecimal, 16)
            : null;
        if (codePoint !== null) {
          return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10ffff
            ? String.fromCodePoint(codePoint)
            : entity;
        }
        return ({
          "&quot;": '"',
          "&apos;": "'",
          "&amp;": "&",
          "&lt;": "<",
          "&gt;": ">",
          "&nbsp;": "\u00a0",
          "&#39;": "'",
          "&#x27;": "'",
          "&#x2f;": "/"
        })[entity.toLowerCase()] ?? entity;
      }
    );
  }

  function sanitizeDeckName(value) {
    const name = String(value ?? "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/::/g, " - ")
      .replace(/\s+/g, " ")
      .trim();
    return name || UNKNOWN_TITLE;
  }

  function firstText(...values) {
    for (const value of values) {
      const text = readText(value, 0).trim();
      if (text) return text;
    }
    return "";
  }

  function readText(value, depth) {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object" || depth >= MAX_WALK_DEPTH) return "";
    if (Array.isArray(value)) return value.map(part => readText(part, depth + 1)).join("");

    for (const key of TEXT_KEYS) {
      const text = readText(value[key], depth + 1);
      if (text.trim()) return text;
    }
    return "";
  }

  function getNotebookRoute(pathname) {
    const match = /(?:^|\/)notebook\/([^/?#]+)(?:\/artifact\/([^/?#]+))?(?:\/|$)/.exec(pathname);
    return match ? { notebookId: match[1], artifactId: match[2] || "" } : null;
  }

  function matchesNotebookRoute(source, current) {
    return Boolean(source && current && source.notebookId === current.notebookId &&
      (!current.artifactId || source.artifactId === current.artifactId));
  }

  function deduplicate(items, createKey) {
    const seen = new Set();
    return items.filter(item => {
      const key = createKey(item);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  global.NotebookLM2AnkiExtractor = Object.freeze({
    extractFromPage,
    extractFromData,
    extractFromHtml,
    extractFromBatchExecute,
    readBatchExecutePayloads,
    getNotebookRoute,
    matchesNotebookRoute,
    getNotebookTitle,
    sanitizeDeckName
  });
})(globalThis);

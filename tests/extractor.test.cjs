const assert = require("node:assert/strict");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");
const { readFileSync } = require("node:fs");
const { appDataHtml, artifactResponse, largeArtifact } = require("./fixtures/batchexecute.cjs");

const script = readFileSync("src/lib/extractor.js", "utf8");

function loadExtractor(globals = {}) {
  const context = { console, ...globals };
  runInNewContext(script, context);
  return context.NotebookLM2AnkiExtractor;
}

test("extracts 68 ordered flashcards and a quiz from a 2.2 MB v9rmvd payload in under 50 ms", t => {
  let domParses = 0;
  const extractor = loadExtractor({
    DOMParser: class {
      parseFromString() {
        domParses += 1;
        return { querySelectorAll: () => [{ getAttribute: () => "{}" }] };
      }
    }
  });
  const raw = largeArtifact();
  const start = performance.now();
  const result = extractor.extractFromBatchExecute(raw, "Fallback title");
  const elapsed = performance.now() - start;
  t.diagnostic(`${Buffer.byteLength(raw)} bytes parsed in ${elapsed.toFixed(2)} ms`);
  assert.equal(result?.flashcards.length, 68);
  for (const [index, card] of result.flashcards.entries()) {
    assert.equal(card.front, `Question ${index} & detail?`);
    assert.equal(card.back, `**Answer ${index}**`);
  }
  assert.equal(result.title, "Synthetic Study");
  assert.equal(result.quizzes.length, 1);
  assert.equal(result.quizzes[0].question, "Which is correct?");
  assert.equal(result.quizzes[0].options[0].text, "First option");
  assert.equal(result.quizzes[0].options[0].isCorrect, true);
  assert.equal(result.quizzes[0].options[0].rationale, "Reason");
  assert.equal(domParses, 0);
  assert.ok(elapsed < 50, `extraction took ${elapsed.toFixed(2)} ms`);
});

test("scans every quoted study attribute and deduplicates equivalent flashcards", () => {
  const extractor = loadExtractor();
  const html = `<span data-app-data='{}'></span>
    <app-root data-app-data='{"flashcards":[{"f":"A &amp; B","b":"C"}]}'></app-root>
    ${appDataHtml({ flashcards: [{ front: "A & B", back: "C" }, { f: "Second", b: "Answer" }] })}`;
  const result = extractor.extractFromHtml(html, "Cards");
  assert.equal(result.flashcards.length, 2);
  assert.equal(result.flashcards[0].front, "A & B");
  assert.equal(result.flashcards[1].front, "Second");
});

test("extracts all 68 Gemini flashcards with the live content-block schema", () => {
  const extractor = loadExtractor({ console: { debug() {} } });
  const flashcards = Array.from({ length: 68 }, (_, index) => {
    const back = [{ type: "text", content: `**Answer ${index}**` }];
    if (index < 7) back.push({ type: "image", reference: `synthetic-${index}`, alt: "Image description" });
    return {
      f: { flashcardContentBlock: [{ type: "text", content: `Question ${index}?` }] },
      b: { flashcardContentBlock: back }
    };
  });
  const data = { flashcards, topics: [] };
  const result = extractor.extractFromBatchExecute(artifactResponse(appDataHtml(data)), "", "v9rmvd");
  const structured = extractor.extractFromData(data);

  for (const extraction of [result, structured]) {
    assert.equal(extraction?.flashcards.length, 68);
    for (const [index, card] of extraction.flashcards.entries()) {
      assert.equal(card.front, `Question ${index}?`);
      assert.equal(card.back, `**Answer ${index}**`);
    }
  }
});

test("keeps legacy structured quiz extraction through the DOM path", () => {
  const extractor = loadExtractor();
  const data = { mostRecentQuery: { quiz: [{ question: "Legacy?", answerOptions: ["Yes", "No"] }] } };
  const root = { getAttribute: () => JSON.stringify(data) };
  const doc = {
    title: "NotebookLM",
    querySelector: () => null,
    querySelectorAll: selector => selector === "[data-app-data]" ? [root] : []
  };
  assert.equal(extractor.extractFromPage(doc).quizzes[0].question, "Legacy?");
});

test("logs only f and b types and keys when the artifact contains no valid study items", () => {
  const diagnostics = [];
  const extractor = loadExtractor({ console: { debug: (...args) => diagnostics.push(args) } });
  const raw = artifactResponse(appDataHtml({
    flashcards: [{ f: [{ unsupported: "PRIVATE FRONT" }], b: { unsupported: "PRIVATE BACK" } }]
  }));
  assert.equal(extractor.extractFromBatchExecute(raw, "PRIVATE TITLE"), null);
  assert.equal(diagnostics.length, 1);
  const shape = JSON.stringify(diagnostics[0][1]);
  assert.match(shape, /"f":\{"type":"array"/);
  assert.match(shape, /"b":\{"type":"object"/);
  assert.match(shape, /"unsupported"/);
  assert.match(shape, /"string"/);
  assert.doesNotMatch(shape, /PRIVATE/);
});

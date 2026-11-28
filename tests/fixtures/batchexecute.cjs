function batchResponse(rpcId, payload) {
  const chunks = [
    JSON.stringify([["wrb.fr", rpcId, JSON.stringify(payload), null, null, null, "generic"]]),
    '[["di",2]]',
    '[["e",4,null,null,70]]'
  ];
  return ")]}'\n\n" + chunks.map(chunk => `${Buffer.byteLength(chunk)}\n${chunk}`).join("\n");
}

function appDataHtml(data) {
  const attribute = JSON.stringify(data).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  return `<app-root data-app-data="${attribute}"></app-root>`;
}

function artifactResponse(html, id = "artifact-a", title = "Synthetic Study") {
  return batchResponse("v9rmvd", [[id, title, 4, null, 3, null, null, null, null, [html]]]);
}

function largeArtifact() {
  const topics = Array.from({ length: 10_500 }, (_, i) => ({ title: `Topic ${i}` }));
  const flashcards = Array.from({ length: 68 }, (_, i) => ({
    f: [{ text: `Question ${i}` }, { text: " & detail?" }],
    b: { content: { markdown: `**Answer ${i}**` } }
  }));
  const quizzes = [{
    question: { content: ["Which is ", { text: "correct?" }] },
    answerOptions: [
      { text: ["First ", { text: "option" }], correct: true, rationale: { content: { text: "Reason" } } },
      { text: "Second option", correct: false }
    ]
  }];
  const content = '<span data-app-data="{}"></span>' + appDataHtml({ topics, flashcards, quizzes });
  const emptyScript = "<script></script>";
  const padding = 2_200_000 - Buffer.byteLength(artifactResponse(content + emptyScript));
  return artifactResponse(content + `<script>${"x".repeat(padding)}</script>`);
}

module.exports = { appDataHtml, artifactResponse, batchResponse, largeArtifact };

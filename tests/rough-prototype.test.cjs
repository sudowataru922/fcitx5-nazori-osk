"use strict";
// Offline rough-recognition prototype tests (docs/05). Synthetic traces
// only; real user traces are never committed.
const test = require("node:test");
const assert = require("node:assert");
const P = require("../tools/rough-prototype.cjs");
const { makeTrace } = require("./helpers/trace-fixture.cjs");

test("spelling variants cover romaji alternations", () => {
  assert.ok(P.spellingVariants("konnichiha").includes("konnitiha"));
  assert.ok(P.spellingVariants("shinbun").includes("sinbun"));
  assert.ok(P.spellingVariants("toukyou").includes("tookyou"));
  assert.ok(P.spellingVariants("jitensha").includes("zitensya"));
});

test("rough prototype ranks intended word first on synthetic traces", () => {
  for (const word of ["tesuto", "toukyou", "arigatou", "sumimasen", "gakkou"]) {
    for (const mode of ["dwell", "slow", "constant"]) {
      const trace = P.prepareTrace(makeTrace(word, { mode, speed: 10 }));
      const top = P.rankGeometryOnly(trace)[0];
      assert.strictEqual(top.word, word, `${word}/${mode} -> ${top.word}`);
    }
  }
});

test("corner-cut trace still finds the word in top 3", () => {
  // Trace the ti spelling of konnichiha at constant speed (no dwell).
  const trace = P.prepareTrace(makeTrace("konnitiha", { mode: "constant", speed: 14 }));
  const top3 = P.rankGeometryOnly(trace).slice(0, 3).map(c => c.word);
  assert.ok(top3.includes("konnichiha"), top3.join("/"));
});

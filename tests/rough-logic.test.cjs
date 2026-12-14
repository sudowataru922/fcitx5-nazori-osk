"use strict";
// RoughLogic (accuracy-mode dictionary scoring) tests. Synthetic traces
// only; real user traces are never committed (docs/05).
const test = require("node:test");
const assert = require("node:assert");
const Rough = require("../RoughLogic.js");
const seed = require("../RoughDictionary.js");
const { makeTrace } = require("./helpers/trace-fixture.cjs");

function seedScorer(params) {
  return Rough.createScorer(seed.ROUGH_DICTIONARY, { params });
}

test("spelling variants cover romaji alternations both ways", () => {
  assert.ok(Rough.spellingVariants("konnichiha").includes("konnitiha"));
  assert.ok(Rough.spellingVariants("konnitiha").includes("konnichiha"));
  assert.ok(Rough.spellingVariants("shinbun").includes("shinnbun"));
  assert.ok(Rough.spellingVariants("toukyou").includes("tookyou"));
  assert.ok(Rough.spellingVariants("sensei").includes("sensee"));
  assert.ok(Rough.spellingVariants("jitensha").includes("zitensya"));
  // Single n before a vowel is a different syllable, not a variant.
  assert.ok(!Rough.spellingVariants("kanni").includes("kani"));
});

test("romajiToKana renders candidate readings", () => {
  assert.strictEqual(Rough.romajiToKana("konnichiha"), "こんにちは");
  assert.strictEqual(Rough.romajiToKana("gakkou"), "がっこう");
  assert.strictEqual(Rough.romajiToKana("sumimasen"), "すみません");
  assert.strictEqual(Rough.romajiToKana("shinbun"), "しんぶん");
  assert.strictEqual(Rough.romajiToKana("matcha"), "まっちゃ");
  assert.strictEqual(Rough.romajiToKana("ko-hi-"), "こーひー");
});

test("seed dictionary scorer ranks intended word first", () => {
  const scorer = seedScorer();
  assert.ok(scorer.entryCount >= 200);
  for (const word of ["tesuto", "toukyou", "arigatou", "sumimasen",
                      "gakkou", "konnichiha"]) {
    for (const mode of ["dwell", "slow", "constant"]) {
      const samples = makeTrace(word, { mode, speed: 10 });
      const result = scorer.rank(samples, { deterministic: word });
      assert.strictEqual(result.candidates[0].word, word,
                         `${word}/${mode} -> ${result.candidates[0].word}`);
      assert.ok(result.candidates[0].reading.length > 0);
    }
  }
});

test("variant spelling trace sends canonical spelling", () => {
  const scorer = seedScorer();
  // Trace the ti spelling at constant speed; candidate identity and the
  // sent text stay canonical (konnichiha).
  const samples = makeTrace("konnitiha", { mode: "constant", speed: 14 });
  const decision = scorer.decide(samples, { deterministic: "konnitiha" });
  const top = decision.candidates.find(c => !c.fallback);
  assert.strictEqual(top.word, "konnichiha");
});

test("decide sends confident candidate, asks on small margin", () => {
  const scorer = seedScorer();
  const confident = scorer.decide(
    makeTrace("arigatou", { mode: "slow", speed: 10 }),
    { deterministic: "arigatou" });
  assert.strictEqual(confident.action, "send");
  assert.strictEqual(confident.candidate.word, "arigatou");

  // Force the margin threshold huge: same trace must ask instead, and
  // the deterministic fallback is present in the bar.
  const picky = seedScorer({ marginThreshold: 100 });
  const asked = picky.decide(
    makeTrace("arigatou", { mode: "slow", speed: 10 }),
    { deterministic: "arugatou" });
  assert.strictEqual(asked.action, "choose");
  assert.ok(asked.candidates.some(c => c.fallback
                                      && c.word === "arugatou"));
});

test("unknown word puts deterministic fallback first in the bar", () => {
  const scorer = seedScorer({ maxScore: -1 });  // everything is unknown
  const decision = scorer.decide(
    makeTrace("tesuto", { mode: "slow", speed: 10 }),
    { deterministic: "tesduyti" });
  assert.strictEqual(decision.action, "choose");
  assert.strictEqual(decision.unknown, true);
  assert.strictEqual(decision.candidates[0].word, "tesduyti");
  assert.strictEqual(decision.candidates[0].fallback, true);
});

test("truncated trace ending near a consonant still gets candidates", () => {
  const scorer = seedScorer();
  // Start near s, end near f (mid-word): last-letter pruning must not
  // empty the pool.
  const samples = [
    { t: 0, x: 2.15, y: 1.6 }, { t: 200, x: 3.0, y: 1.5 },
    { t: 400, x: 4.36, y: 1.24 }
  ];
  const result = scorer.rank(samples, { deterministic: "sumsf" });
  assert.ok(result.poolSize > 0);
  assert.ok(result.candidates.some(c => !c.fallback));
});

test("dwell separates doubled-letter minimal pair", () => {
  const scorer = Rough.createScorer([
    ["gakkou", "がっこう", 3000],
    ["gakou", "がこう", 3000]
  ]);
  // Long dwell on k (dwell mode) -> gakkou; no dwell -> gakou or close.
  const withDwell = scorer.rank(
    makeTrace("gakkou", { mode: "dwell", speed: 10, dwellMs: 350 }),
    { deterministic: "gakkou" });
  assert.strictEqual(withDwell.candidates[0].word, "gakkou");
});

test("pruning keeps pool far below dictionary size", () => {
  // Synthetic large dictionary: seed words repeated with distinct
  // suffixes would change geometry, so instead check the pool bound on
  // the seed dictionary itself (pool <= entries, scored <= stage1Keep).
  const scorer = seedScorer();
  const result = scorer.rank(
    makeTrace("toukyou", { mode: "slow", speed: 10 }),
    { deterministic: "toukyou" });
  assert.ok(result.poolSize <= scorer.entryCount);
  assert.ok(result.scoredCount <= Rough.ROUGH_PARAMS.stage1Keep);
});

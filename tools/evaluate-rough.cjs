#!/usr/bin/env node
// Evaluate RoughLogic against recorded traces (user data, never commit).
//
// Usage:
//   node tools/evaluate-rough.cjs <traces.jsonl> \
//       --labels tesuto:15,gakkou:14,konnichiha:8,toukyou:16,arigatou:9,sumimasen:7 \
//       [--dict generated|seed|PATH]
//
// Reports deterministic exact-match, dictionary top-1/top-3, decide()
// action distribution (send/choose/fallback), margin stats, and rank()
// timing per trace. Default dictionary: tools/generated/RoughDictionary.js
// when present, otherwise the bundled seed RoughDictionary.js.
"use strict";
const fs = require("fs");
const path = require("path");
const Rough = require(path.join(__dirname, "..", "RoughLogic.js"));

function loadDictionary(arg) {
  const root = path.join(__dirname, "..");
  let file;
  if (arg === "seed") file = path.join(root, "RoughDictionary.js");
  else if (arg && arg !== "generated") file = arg;
  else {
    const generated = path.join(__dirname, "generated", "RoughDictionary.js");
    file = fs.existsSync(generated)
      ? generated : path.join(root, "RoughDictionary.js");
  }
  const mod = require(path.resolve(file));
  return { entries: mod.ROUGH_DICTIONARY, info: mod.ROUGH_DICTIONARY_INFO,
           file };
}

function main(argv) {
  const file = argv[2];
  const get = name => {
    const hit = argv.find(a => a.startsWith("--" + name + "="));
    if (hit) return hit.slice(name.length + 3);
    const i = argv.indexOf("--" + name);
    return i >= 0 ? argv[i + 1] : null;
  };
  const labelArg = get("labels");
  if (!file || !labelArg) {
    console.error("usage: evaluate-rough.cjs <traces.jsonl> " +
                  "--labels word:count,... [--dict generated|seed|PATH]");
    process.exit(2);
  }
  const labels = [];
  for (const part of labelArg.split(",")) {
    const [word, count] = part.split(":");
    for (let i = 0; i < Number(count); i++) labels.push(word);
  }
  const rows = fs.readFileSync(file, "utf8").trim().split("\n")
    .map(l => JSON.parse(l));
  if (rows.length !== labels.length) {
    console.error(`label count ${labels.length} != trace count ${rows.length}`);
    process.exit(2);
  }
  const dict = loadDictionary(get("dict"));
  const t0 = Date.now();
  const scorer = Rough.createScorer(dict.entries);
  const createMs = Date.now() - t0;

  const stats = { det: 0, top1: 0, top3: 0, send: 0, sendCorrect: 0,
                  choose: 0, chooseHasLabel: 0, fallback: 0 };
  const perWord = {};
  const margins = [], times = [], pools = [];
  rows.forEach((row, i) => {
    const label = labels[i];
    const deterministic = row.result ? row.result.finalText : "";
    const start = process.hrtime.bigint();
    const decision = scorer.decide(row.samples,
                                   { deterministic, limit: 5 });
    times.push(Number(process.hrtime.bigint() - start) / 1e6);
    const dictCands = decision.candidates.filter(c => !c.fallback);
    const det = deterministic === label;
    const top1 = dictCands.length && dictCands[0].word === label;
    const top3 = dictCands.slice(0, 3).some(c => c.word === label);
    stats.det += det; stats.top1 += top1; stats.top3 += top3;
    stats[decision.action] += 1;
    if (decision.action === "send")
      stats.sendCorrect += decision.candidate.word === label;
    if (decision.action === "choose")
      stats.chooseHasLabel += decision.candidates
        .some(c => c.word === label);
    margins.push(decision.margin);
    pools.push(decision.poolSize);
    perWord[label] = perWord[label] || { n: 0, det: 0, top1: 0 };
    perWord[label].n++; perWord[label].det += det;
    perWord[label].top1 += top1;
    if (!top1)
      console.log(`miss #${i} label=${label} det=${deterministic} ` +
        `top=${dictCands.slice(0, 3).map(c => c.word).join("/")} ` +
        `action=${decision.action} margin=${decision.margin.toFixed(3)}`);
  });
  const n = rows.length;
  const pct = x => `${x}/${n} (${(100 * x / n).toFixed(1)}%)`;
  const quantile = (arr, q) => {
    const sorted = arr.slice().sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1,
                           Math.floor(q * sorted.length))];
  };
  console.log(`dictionary: ${dict.file}`);
  console.log(`  ${JSON.stringify(dict.info)} entries=${scorer.entryCount}` +
              ` scorer-create=${createMs}ms`);
  console.log(`deterministic exact : ${pct(stats.det)}`);
  console.log(`dictionary top1/top3: ${pct(stats.top1)} / ${pct(stats.top3)}`);
  console.log(`decide send         : ${stats.send} ` +
              `(correct ${stats.sendCorrect})`);
  console.log(`decide choose (bar) : ${stats.choose} ` +
              `(label in bar ${stats.chooseHasLabel})`);
  console.log(`decide fallback     : ${stats.fallback}`);
  console.log(`margin median=${quantile(margins, 0.5).toFixed(3)} ` +
              `p10=${quantile(margins, 0.1).toFixed(3)} ` +
              `min=${Math.min(...margins).toFixed(3)}`);
  console.log(`rank time ms/trace  : median=${quantile(times, 0.5).toFixed(1)} ` +
              `p90=${quantile(times, 0.9).toFixed(1)} ` +
              `max=${Math.max(...times).toFixed(1)}`);
  console.log(`pool size median=${quantile(pools, 0.5)} ` +
              `max=${Math.max(...pools)}`);
  for (const [w, s] of Object.entries(perWord))
    console.log(`  ${w}: n=${s.n} det=${s.det} top1=${s.top1}`);
}

if (require.main === module) main(process.argv);
